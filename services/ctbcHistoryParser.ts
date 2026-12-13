// 中信網銀下載的「歷史明細」（PDF標題是「存款交易明細」）。跟每月電子對帳單不同，這份列出帳戶
// 每一筆進出（轉入、儲值、街口/支付寶扣款、保費都有），而且每列都印結餘。格式固定，所以直接用
// 程式解析，不經過AI：不耗次數、沒有筆數上限，還能用結餘逐筆驗算金額和方向。
// 日期是「入帳日」，不是消費日（見reconciliationService的fromLedger）。
import { BankStatementRow } from '../types';
import { v4 as uuidv4 } from 'uuid';

export const isCtbcHistory = (text: string): boolean =>
  text.slice(0, 300).includes('存款交易明細') && text.includes('查詢區間');

const MONEY = '\\d{1,3}(?:,\\d{3})*(?=\\s|$)';
const ROW = new RegExp(`^(\\d{4})/(\\d{2})/(\\d{2}) \\d{2}:\\d{2}:\\d{2} (?:([^\\d\\s]\\S*) )?(${MONEY})(?: (-?${MONEY}))?(.*)$`);
const AMOUNT_ONLY = new RegExp(`^${MONEY}$`);
const CREDIT_WORDS = /入|存|電匯|退款|息/;

const toNumber = (s: string) => Number(s.replace(/,/g, ''));

// 刷卡只留商家代碼（跟月結單印的一樣，別名才對得起來）；其他保留摘要和註記，去掉帳號
const describe = (summary: string, rest: string): string => {
  const card = rest.match(/Ｖ扣款 - (.+)$/);
  if (card) return card[1].trim();
  return `${summary} ${rest}`.replace(/\S*[\d*]{8,}\S*/g, ' ').replace(/(^|\s)-(?=\s|$)/g, ' ').replace(/\s+/g, ' ').trim();
};

// 結餘對不上就丟錯誤，不回傳可能有錯的資料
export const parseCtbcHistory = (text: string): BankStatementRow[] => {
  const parsed: { date: string; summary: string; rest: string; amount: number; balance?: number }[] = [];
  let previousLine = '';
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const m = line.match(ROW);
    if (m) {
      const [, y, mo, d, summary = '', first, second, rest] = m;
      // PDF排版偶爾把金額擠到上一行，這時候這一行剩下的唯一數字是結餘。反過來，
      // 跨行轉帳手續費那列銀行本來就不印結餘，唯一的數字是金額。
      const amountAbove = !second && AMOUNT_ONLY.test(previousLine);
      parsed.push({
        date: `${y}-${mo}-${d}`, summary, rest: rest.trim(),
        amount: toNumber(amountAbove ? previousLine : first),
        balance: second ? toNumber(second) : amountAbove ? toNumber(first) : undefined,
      });
    }
    previousLine = line;
  }

  // PDF由新到舊，倒過來從最舊的開始推結餘
  let balance: number | undefined;
  return parsed.reverse().map(row => {
    const guessed = CREDIT_WORDS.test(`${row.summary}${row.rest}`) ? row.amount : -row.amount;
    const signed = row.balance !== undefined && balance !== undefined ? row.balance - balance : guessed;
    if (Math.abs(Math.abs(signed) - row.amount) > 0.005) {
      throw new Error(`歷史明細 ${row.date} 附近的餘額對不上，可能有漏讀，先不比對`);
    }
    balance = row.balance ?? (balance === undefined ? undefined : balance + signed);
    return {
      id: uuidv4(), date: row.date, amount: row.amount, flowType: signed < 0 ? 'debit' as const : 'credit' as const,
      rawDescription: describe(row.summary, row.rest), fromLedger: true,
    };
  });
};
