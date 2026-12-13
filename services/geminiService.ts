
import { GoogleGenAI, Type } from "@google/genai";
import { BankStatementRow, AiReportContent } from "../types";
import { v4 as uuidv4 } from 'uuid';
import { GEMINI_MODEL, OCR_MAX_RETRIES, AI_RATE_LIMIT_MAX_WAITS, AI_RATE_LIMIT_DEFAULT_WAIT_SECONDS } from '../config/aiSettings';

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// 碰到每分鐘次數限制、開始等待時通知畫面（秒數）
export type OnRateLimitWait = (seconds: number) => void;

// Gemini的錯誤訊息是一整包JSON，直接顯示出來看不懂（2026-12-13 Ivy實際遇到），這裡換成白話。
// retryAfterSeconds有值＝等一下就能繼續；沒有值＝等了也沒用（例如今天的額度用完）。
const explainGeminiError = (error: any): { message: string; retryAfterSeconds?: number; giveUp?: boolean } => {
  const raw = String(error?.message || '');
  const status = error?.status ?? Number(raw.match(/"code":\s*(\d+)/)?.[1]);
  if (status === 429) {
    if (/PerDay/i.test(raw)) return { message: 'Google AI 今天的免費次數用完了，台灣時間下午 4 點（夏季 3 點）恢復後再重試', giveUp: true };
    const delay = raw.match(/"retryDelay":\s*"([\d.]+)s"/)?.[1] ?? raw.match(/retry in ([\d.]+)s/i)?.[1];
    return {
      message: 'Google AI 每分鐘的使用次數到上限了，請等 1 分鐘再重試',
      retryAfterSeconds: (delay ? Math.ceil(Number(delay)) : AI_RATE_LIMIT_DEFAULT_WAIT_SECONDS) + 1,
    };
  }
  if (status === 500 || status === 503) return { message: 'Google AI 現在太忙，請稍後重試' };
  return { message: 'AI 沒有成功讀取，可能是網路問題，請稍後重試' };
};

// 共用的重試迴圈：呼叫Gemini、解析回應、失敗時指數退避重試。schema/systemInstruction/mapper
// 參數化後，銀行對帳單辨識(多筆交易)跟收據品項辨識(單筆交易內的品項)可以共用同一套
// 重試/錯誤處理邏輯，不用各寫一份。
const runExtraction = async <T>(parts: any[], schema: any, systemInstruction: string, mapper: (text: string) => T, onRateLimitWait?: OnRateLimitWait): Promise<T> => {
  const ai = new GoogleGenAI({ apiKey: process.env.API_KEY });
  const MAX_RETRIES = OCR_MAX_RETRIES;
  let lastError: any;

  let rateLimitWaits = 0;

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      const response = await ai.models.generateContent({
        model: GEMINI_MODEL,
        contents: { parts },
        config: {
          systemInstruction,
          responseMimeType: "application/json",
          responseSchema: schema
        }
      });

      const text = response.text;
      if (!text) throw new Error("Empty response from Gemini");
      return mapper(text);

    } catch (error) {
      console.warn(`Attempt ${attempt + 1} failed:`, error);
      const explained = explainGeminiError(error);
      lastError = new Error(explained.message);
      if (explained.giveUp) break;
      if (explained.retryAfterSeconds) {
        // 限制還沒解除前重試只會白白再撞一次，所以等足秒數；沒有給回呼的功能（收據、戰情報告）直接報錯，
        // 不然使用者會以為畫面當掉
        if (onRateLimitWait && rateLimitWaits < AI_RATE_LIMIT_MAX_WAITS) {
          rateLimitWaits += 1;
          attempt -= 1;
          onRateLimitWait(explained.retryAfterSeconds);
          await wait(explained.retryAfterSeconds * 1000);
          continue;
        }
        break;
      }
      if (attempt < MAX_RETRIES - 1) {
        // Exponential backoff: 1s, 2s, 4s
        await wait(1000 * Math.pow(2, attempt));
      }
    }
  }

  throw lastError || new Error("Failed to process statement after multiple attempts.");
};

// 收據/明細品項辨識用：跟下面「一份對帳單抓出好幾筆原始資料列」不同層級——這是「單一一筆
// 交易內部買了哪些品項」，給EditTransactionModal.tsx的「喵喵購物清單」上傳收據照片自動填用。
const RECEIPT_SYSTEM_INSTRUCTION = `
Role: Receipt Line-Item Extraction Specialist.
Task: Read a photo of a single receipt/itemized bill (convenience store receipt, restaurant bill, retail invoice, etc.) and extract line items.

**CRITICAL RULES:**

1. **unitPrice must be the PER-UNIT price, not the line subtotal.**
   - If the receipt shows "雞腿飯 x2 $160" (a line subtotal for multiple quantity), you MUST divide by
     quantity to report unitPrice=80, quantity=2. Do NOT put the line subtotal (160) into unitPrice.
   - If quantity is not shown, assume quantity=1 and unitPrice = the printed price.

2. **Discounts**: extract any visible discount lines (e.g. "會員折扣 -$20", "9折" converted to an amount)
   into the discounts array as {label, amount}. If there are no visible discounts, return an empty array.
   Do not invent discounts that aren't shown.

3. **mergedName**: write ONE short Traditional Chinese phrase summarizing all the items together
   (e.g. "早餐(蛋餅+豆漿)", "超商雜貨"), for a user who prefers not to itemize.

4. **Output language**: all text fields (item names, discount labels, mergedName) MUST be Traditional
   Chinese (繁體中文), never Simplified Chinese, regardless of what script appears on the receipt.

5. If the image contains multiple unrelated purchases or looks like a multi-transaction statement rather
   than a single receipt, do not force it into one coherent breakdown — extract whatever is legible.
   Low-confidence items are fine; the user can edit them by hand afterward.

6. **merchant**: if the store/merchant name is printed on the receipt (usually near the top), extract it
   as a short Traditional Chinese name (e.g. "7-ELEVEN", "全家便利商店", "五桐號"). If it's not legible or
   not printed, omit this field entirely — do not guess.

7. **Add-ons and combo / set-meal items (subItems)**. The app computes an item's amount as
   (item unitPrice + sum of priced subItems) × quantity, so a price must never be counted twice:
   - **Add-ons / toppings / upgrades** attached to one product (e.g. a drink "珍珠奶茶 50" followed by
     "+珍珠 10", "加大 +5", or a meal upgrade "+35"): extract ONE item for the product with its own base
     price as \`unitPrice\`, and put each add-on in \`subItems\` with its own \`unitPrice\`. Unpriced options
     (sugar/ice level, sauce choice) may also be listed as subItems without \`unitPrice\`.
   - **Bundled set** ("套餐"/"combo"/"組合", or a priced line followed by indented component lines with no
     prices of their own): ONE item with the set price as \`unitPrice\` and the components as subItems
     WITHOUT \`unitPrice\`.
   - If the receipt prints a set line AND separate prices for every component that add up to the set
     price, set the item's \`unitPrice\` to 0 and give each component its price.
   Do NOT invent a breakdown for a plain single product — only use \`subItems\` when the receipt itself
   visibly shows an add-on or bundle relationship.
`;

const RECEIPT_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    merchant: { type: Type.STRING },
    items: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING },
          unitPrice: { type: Type.NUMBER },
          quantity: { type: Type.NUMBER },
          // 套餐/組合品項用：內含的子項目，只在收據本身就印出「一項底下列了好幾個內含品項」
          // 這種結構時才填，不要對單純的單一商品硬湊一個breakdown（見上面規則7）。
          subItems: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                name: { type: Type.STRING },
                unitPrice: { type: Type.NUMBER },
                quantity: { type: Type.NUMBER }
              },
              required: ["name"]
            }
          }
        },
        required: ["name", "unitPrice", "quantity"]
      }
    },
    discounts: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          label: { type: Type.STRING },
          amount: { type: Type.NUMBER }
        },
        required: ["label", "amount"]
      }
    },
    mergedName: { type: Type.STRING }
  },
  required: ["items", "mergedName"]
};

export interface ReceiptAnalysisResult {
  items: { name: string; unitPrice: number; quantity: number; subItems?: { name: string; unitPrice?: number; quantity?: number }[] }[];
  discounts: { label: string; amount: number }[];
  mergedName: string;
  merchant?: string;
}

const mapResponseToReceiptResult = (responseText: string): ReceiptAnalysisResult => {
  const parsed = JSON.parse(responseText);
  return {
    items: (parsed.items || []).map((it: any) => ({
      name: it.name || '',
      unitPrice: typeof it.unitPrice === 'number' ? it.unitPrice : 0,
      quantity: typeof it.quantity === 'number' && it.quantity > 0 ? it.quantity : 1,
      subItems: Array.isArray(it.subItems) && it.subItems.length > 0
        ? it.subItems.map((sub: any) => ({
            name: sub.name || '',
            unitPrice: typeof sub.unitPrice === 'number' ? sub.unitPrice : undefined,
            quantity: typeof sub.quantity === 'number' && sub.quantity > 0 ? sub.quantity : undefined
          }))
        : undefined
    })),
    discounts: (parsed.discounts || []).map((d: any) => ({
      label: d.label || '',
      amount: typeof d.amount === 'number' ? d.amount : 0
    })),
    mergedName: parsed.mergedName || '',
    merchant: parsed.merchant || undefined
  };
};

export const analyzeReceiptItems = async (base64Image: string): Promise<ReceiptAnalysisResult> => {
  const mimeMatch = base64Image.match(/^data:(.*?);base64,/);
  const mimeType = mimeMatch ? mimeMatch[1] : 'image/png';
  const cleanBase64 = base64Image.replace(/^data:.*?;base64,/, '');

  return runExtraction([
    { inlineData: { mimeType: mimeType, data: cleanBase64 } },
    { text: "Extract line items from this receipt. Follow strict rules for unit price vs line subtotal, and output Traditional Chinese only." }
  ], RECEIPT_RESPONSE_SCHEMA, RECEIPT_SYSTEM_INSTRUCTION, mapResponseToReceiptResult);
};

// 對帳模組用：從銀行對帳單文字抽出「原始資料列」——對帳只需要日期/金額/收支方向來比對，
// 完全不需要猜分類，硬逼AI分類反而容易亂猜（尤其月結單格式常常只有卡號末四碼+日期+金額，
// 連商家描述都沒有）。schema故意不要求分類欄位。
const BANK_ROW_SYSTEM_INSTRUCTION = `
Role: Bank Statement Row Extraction Specialist.
Task: Extract every transaction ROW from the given bank statement text — this is for reconciliation
(matching against the user's own manually-kept records), NOT for categorization. Do not guess a category.

**CRITICAL RULES:**

1. **flowType (debit/credit) detection is the highest priority**:
   - "debit": money left the account (withdrawal, purchase, payment, 扣款/支出/消費/提款).
   - "credit": money entered the account (deposit, refund, interest, salary, 存入/入帳/配息).
   - amount is always a POSITIVE number; direction is expressed only via flowType, never via sign.

2. **Date**: use the transaction/consumption date (交易日/消費日), not the posting date (入帳日) or
   the statement print date, if multiple dates are shown per row.

3. **rawDescription**: copy WHATEVER text is printed on that row that isn't the date/amount/last4,
   exactly as printed — not just a merchant name. This includes truncated bank codes (e.g. "連支＊
   樂樂早餐"), and also non-merchant labels/notes like installment markers ("分期(1/12)"), fee/service
   labels ("手續費"、"分期服務費"), reference numbers, or any other printed annotation on that line —
   a user reconciling their own records needs to see whatever text is there to recognize what a
   line is, even if it doesn't look like a merchant name. Many bank monthly statements genuinely have
   NO text at all on some rows (only card-last-4/date/amount) — only in that case leave rawDescription
   empty/omit it; do NOT invent text that isn't printed.

4. **last4**: the last 4 digits of the card number if shown, otherwise omit.

5. Extract EVERY row in the main transaction table. Ignore summary/total boxes, marketing text, and
   duplicate fee-confirmation slips that repeat a row already in the main table.
`;

const BANK_ROW_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    rows: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          date: { type: Type.STRING, description: "YYYY-MM-DD" },
          amount: { type: Type.NUMBER },
          flowType: { type: Type.STRING, enum: ["debit", "credit"] },
          rawDescription: { type: Type.STRING },
          last4: { type: Type.STRING }
        },
        required: ["date", "amount", "flowType"]
      }
    }
  },
  required: ["rows"]
};

const mapResponseToBankStatementRows = (responseText: string): BankStatementRow[] => {
  const parsed = JSON.parse(responseText);
  const rawList = parsed.rows || [];
  return rawList.map((item: any) => ({
    id: uuidv4(),
    date: item.date,
    amount: Math.abs(Number(item.amount) || 0),
    flowType: item.flowType === 'credit' ? 'credit' : 'debit',
    rawDescription: item.rawDescription || undefined,
    last4: item.last4 || undefined
  }));
};

export const analyzeBankStatementRows = async (extractedText: string, onRateLimitWait?: OnRateLimitWait): Promise<BankStatementRow[]> => {
  return runExtraction([
    { text: "The following is text extracted directly from a bank statement PDF (not an image). Extract every row for reconciliation purposes — do not guess a category.\n\n--- PDF TEXT START ---\n" + extractedText + "\n--- PDF TEXT END ---" }
  ], BANK_ROW_RESPONSE_SCHEMA, BANK_ROW_SYSTEM_INSTRUCTION, mapResponseToBankStatementRows, onRateLimitWait);
};

// 對帳模組用：照片、掃描檔、文字層讀不出中文的PDF，走多模態視覺辨識。PDF要先由
// pdfTextExtractor的renderPdfPages畫成圖片；同一份的所有頁面一次送出，只算一次AI次數。
// 用同一套「不猜分類」的schema，維持對帳「只比對、不亂猜」的一貫設計。
export const analyzeBankStatementRowsFromImages = async (images: string[], onRateLimitWait?: OnRateLimitWait): Promise<BankStatementRow[]> => {
  const imageParts = images.map(image => ({
    inlineData: {
      mimeType: image.match(/^data:(.*?);base64,/)?.[1] || 'image/png',
      data: image.replace(/^data:.*?;base64,/, ''),
    }
  }));

  return runExtraction([
    ...imageParts,
    { text: "These images are the pages, in order, of ONE bank/postal statement (photo or scanned document). Extract every row for reconciliation purposes — do not guess a category." }
  ], BANK_ROW_RESPONSE_SCHEMA, BANK_ROW_SYSTEM_INSTRUCTION, mapResponseToBankStatementRows, onRateLimitWait);
};

// 戰情報告（2026-09-02）：跟上面幾個「只做辨識抽取、不做判斷」的功能不一樣，這是第一個
// 真的要AI「解讀」的功能——首頁既有的規則式統計（超支警示/異常偵測/固定週期性支出）
// 已經把數字算好了，這裡是把這些數字＋（資料量不大時）本期原始交易一起丟給AI，
// 請它寫一份給人看的白話報告，並且主動檢查有沒有規則沒抓到的異常。使用者手動按
// 「戰情報告」按鈕才會呼叫，不是自動觸發，每次生成都會存進資料庫，不會重複耗用額度。
export interface FinancialInterpretationInput {
  periodLabel: string;   // 人類可讀的分析期間，例如「2026/08/01 ~ 2026/08/31」
  periodDays: number;    // 這期共幾天，講「頻率/平均每天」之類的話時直接拿次數除這個數字算，不要自己猜期間長度
  scopeLabel: string;    // 分析視角中文說法，例如「自然月度」「至今累積」
  totalIncome: number;
  totalExpense: number;
  netCashFlow: number;
  dtiRatio: number;      // 固定支出佔收入%，0代表本期沒有收入資料、無法計算
  categoryTotals: { l1: string; l2: string; amount: number }[];
  pacingAlerts: { message: string; metric: string; value: number; threshold: number }[]; // 已經觸發的月度配速超支警示
  anomalies: { date: string; merchant: string; l2: string; l3: string; amount: number; avgAmount: number }[]; // 規則已經抓到的單筆異常(跟歷史平均差很多)
  frequencyAlerts: { l2: string; currentCount: number; avgCount: number }[]; // 規則已經抓到的消費頻率異常
  // 目前偵測到的固定週期性支出——medianMonthlyAmount是這個商家「每個月」花費總額的
  // 中位數(可能是好幾筆消費加總，例如常去的早餐店一個月去10次的總和)，不是單筆消費
  // 金額，欄位名稱故意標明monthly避免AI跟「這家店一次消費多少錢」搞混（2026-09-02
  // Ivy實測「至今累積」報告時抓到：AI把拉亞漢堡的medianAmount 1981元誤講成「單次早餐
  // 支出」/「已成為固定支出」，實際上1981元是月度加總，單次消費約150~265元）。
  recurringExpenses: { merchant: string; medianMonthlyAmount: number }[];
  // 本期原始交易，只有筆數不多時才會給(見Dashboard.tsx呼叫端的門檻)，資料量太大時
  // 省略此欄位，改讓AI只根據上面幾組已經算好的聚合數據判斷，避免payload/額度爆掉。
  sampleTransactions?: { date: string; merchant: string; amount: number; l1: string; l2: string; l3: string }[];
}

// 保險上限：不管呼叫端怎麼決定，這裡都不會真的送出超過這個筆數的原始交易。
const MAX_REPORT_SAMPLE_TRANSACTIONS = 300;

const REPORT_SYSTEM_INSTRUCTION = `
Role: Pawket的資深理財教練貓咪，個性溫暖但講話直接，幫使用者看懂自己的記帳資料。
Task: 讀取一份結構化JSON（這期的收支摘要、既有規則已經算出的警示/異常/固定支出，
有時候還會附上這期的原始交易明細），寫一份繁體中文的財務解讀報告。

**CRITICAL RULES:**

1. **只根據給你的資料下結論，不要編造沒出現過的數字或商家。** JSON裡沒有的東西就是
   沒有，不要假裝看到。
2. **overallAssessment**：2~4句話的整體評語，要針對這期實際數字講話（引用具體分類/
   金額/比例），不要寫「財務狀況良好，請繼續保持」這種放諸四海皆準的空話。
3. **keyPoints**：3~6則，每則一句話，具體點名分類/商家/金額，讓人一眼看出這期錢
   花去哪裡、跟平常比起來怎樣。
4. **anomalyFindings**：這是這份報告最重要的部分——除了把pacingAlerts/anomalies/
   frequencyAlerts裡已經有的警示用白話講清楚之外，**如果有給sampleTransactions，
   要自己動腦檢查一遍**，找找看規則式演算法可能沒抓到的異常，例如：同一天同商家
   出現好幾筆看起來像重複扣款、單筆金額明顯大於這期其他交易、短時間內同一類別
   密集消費、日期或金額看起來像是打錯的。**真的沒發現任何異常，就回傳空陣列，
   不要為了有內容硬湊一個不痛不癢的發現。**
5. **suggestions**：2~4則具體建議，要根據這期資料實際情況給，不要給「少吃外食」
   這種跟資料無關的罐頭建議，除非資料真的支持這個方向。優先挑對這期財務狀況影響
   最大的項目（金額最高/超支最多的），不要挑一個佔比很小、但看起來像「不必要開銷」
   的項目來湊數（例如整期支出裡佔不到2%的訂閱服務，不該是建議的重點）。
6. **recurringExpenses裡的medianMonthlyAmount是該商家「每個月」花費總額的中位數
   （可能是好幾筆消費加總），不是單筆消費金額**——不要把它講成「單次消費多少錢」
   或某個品項的價格，也不要因為金額看起來大就直接定調成跟訂閱服務一樣的「固定
   支出」，正確的講法是「這個商家平均每月花費約X元」。
7. **提到頻率/次數時（例如「每天X次」「幾乎天天」），要拿次數除以periodDays
   算出真實比率，不要用誇飾語氣**——次數多不代表頻率高，例如6年多(periodDays約
   2400天)的資料裡出現1000多次，換算下來可能不到每2天一次，不能講成「幾乎每天
   都有多次」。算出來的比率跟你想講的形容詞對不上，就不要講那個形容詞。
8. 全部文字輸出必須是繁體中文。
`;

const REPORT_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    overallAssessment: { type: Type.STRING },
    keyPoints: { type: Type.ARRAY, items: { type: Type.STRING } },
    anomalyFindings: { type: Type.ARRAY, items: { type: Type.STRING } },
    suggestions: { type: Type.ARRAY, items: { type: Type.STRING } }
  },
  required: ["overallAssessment", "keyPoints", "anomalyFindings", "suggestions"]
};

const mapResponseToReportContent = (responseText: string): AiReportContent => {
  const parsed = JSON.parse(responseText);
  return {
    overallAssessment: parsed.overallAssessment || '',
    keyPoints: Array.isArray(parsed.keyPoints) ? parsed.keyPoints.filter((s: any) => typeof s === 'string') : [],
    anomalyFindings: Array.isArray(parsed.anomalyFindings) ? parsed.anomalyFindings.filter((s: any) => typeof s === 'string') : [],
    suggestions: Array.isArray(parsed.suggestions) ? parsed.suggestions.filter((s: any) => typeof s === 'string') : []
  };
};

export const generateFinancialInterpretation = async (input: FinancialInterpretationInput): Promise<AiReportContent> => {
  const boundedInput: FinancialInterpretationInput = input.sampleTransactions
    ? { ...input, sampleTransactions: input.sampleTransactions.slice(0, MAX_REPORT_SAMPLE_TRANSACTIONS) }
    : input;

  return runExtraction([
    { text: `以下是這期財務資料的結構化摘要(JSON)，請根據這份資料撰寫戰情報告：\n\n${JSON.stringify(boundedInput)}` }
  ], REPORT_RESPONSE_SCHEMA, REPORT_SYSTEM_INSTRUCTION, mapResponseToReportContent);
};
