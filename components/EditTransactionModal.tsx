
import React, { useState, useMemo, useRef, useEffect } from 'react';
import { Transaction, L1Category, CATEGORY_LABELS, TransactionType, STANDARD_CATEGORIES, Account, Discount, SpecialTag, TransactionItem, SharedExpense, SharedExpenseParticipant } from '../types';
import { X, Save, Tag, Store, ArrowUpCircle, ArrowDownCircle, Pencil, Plus, ChevronDown, ChevronLeft, ChevronRight, Check, Trash2, AlertCircle, Wallet, Receipt, StickyNote, ShoppingBag, UserCheck, CreditCard, Calculator, Divide, Zap, Loader2, Users, Layers, Ungroup } from 'lucide-react';
import { calculateAccountBalances, getItemAmount, formatMoney } from '../services/logicService';
import { analyzeReceiptItems, ReceiptAnalysisResult } from '../services/geminiService';
import { v4 as uuidv4 } from 'uuid';
import SharedExpenseModal from './SharedExpenseModal';
import SettlementFields from './SettlementFields';
import { SettlementOverrides, SettlementSource, resolveSettlement, buildSettlementTransactions, settledFields, describeContent, getLinkedSettlementIds, todayStr } from '../services/advanceService';
import { CalcInput } from './CalcInput';
import { SufengdaCalculator } from './SufengdaCalculator';
import { SUFENGDA_WALLET_DISCOUNT_LABEL } from '../services/sufengdaCalc';
import { allocateItems, buildSplitChildren } from '../services/splitService';

interface EditTransactionModalProps {
  transaction: Transaction;
  allTransactions: Transaction[];
  accounts?: Account[];
  customCategoryHistory?: Record<string, string[]>;
  sharedExpenses?: SharedExpense[];
  onTagAction?: (action: 'rename' | 'delete', l1: L1Category, oldName: string, newName?: string) => void;
  onManageSharedExpense?: (transaction: Transaction) => void;
  onClose: () => void;
  onSave: (updatedTransaction: Transaction, options?: EditSaveOptions) => void;
  // 重新編輯既有分裝群組時傳入群組裡所有子交易（transaction 是 mergeSplitGroup 合併後的那筆）
  splitGroup?: Transaction[];
  // 從列表的「分裝」按鈕打開：一打開就是分裝模式
  startInSplitMode?: boolean;
}

export interface EditSaveOptions {
  additionalTransfer?: Transaction;
  pendingSharedExpense?: SharedExpense;
  pendingAdditionalSettlements?: Transaction[];
  // 有分裝（或原本是分裝群組）時：存檔要寫入的所有交易，以及要移除的舊子交易 id
  splitResult?: { children: Transaction[]; removedIds: string[] };
}

const EditTransactionModal: React.FC<EditTransactionModalProps> = ({
    transaction,
    allTransactions,
    accounts = [],
    customCategoryHistory = {},
    sharedExpenses = [],
    onTagAction,
    onManageSharedExpense,
    onClose,
    onSave,
    splitGroup,
    startInSplitMode = false
}) => {
  const [merchant, setMerchant] = useState(transaction.merchant);
  const [note, setNote] = useState(transaction.note || '');
  const [type, setType] = useState<TransactionType>(transaction.type);
  const [accountId, setAccountId] = useState<string>(transaction.accountId || accounts.find(a => !a.isArchived)?.id || '');
  const [paymentChannel, setPaymentChannel] = useState(transaction.paymentChannel || '');
  const [amount, setAmount] = useState(transaction.amount);
  const [date, setDate] = useState(transaction.date);
  const [l1, setL1] = useState<L1Category>(transaction.category.l1);
  const [l2, setL2] = useState(transaction.category.l2);
  const [l3, setL3] = useState(transaction.category.l3);

  // 電子錢包/儲值卡「當場儲值」：選到這類帳戶時顯示目前餘額(夠不夠付這筆)，
  // 並可以順便勾「這筆有儲值」，儲存時額外產生一筆「帳戶互轉」把儲值也記錄下來，
  // 使用者只需要填一次表單，不用分開新增兩筆交易。
  const accountBalances = useMemo(() => calculateAccountBalances(accounts, allTransactions), [accounts, allTransactions]);
  const selectedAccount = useMemo(() => accounts.find(a => a.id === accountId), [accounts, accountId]);
  const isWalletAccount = selectedAccount?.type === 'e_wallet' || selectedAccount?.type === 'stored_value';
  const walletBalance = selectedAccount ? (accountBalances[selectedAccount.id] || 0) : 0;
  const [showTopUp, setShowTopUp] = useState(false);
  const [topUpAmount, setTopUpAmount] = useState<number | undefined>(undefined);
  const [topUpFromAccountId, setTopUpFromAccountId] = useState<string>('');

  // 金額拆分（原始金額／折扣明細／實付金額）：預設收合，展開後實付金額改成自動計算
  const [showBreakdown, setShowBreakdown] = useState(!!transaction.discounts && transaction.discounts.length > 0);
  // showBreakdown＝這筆有沒有在用折扣（影響計算與存檔）；breakdownOpen＝那一區有沒有展開（只影響畫面）。
  // 2026-12-26以前兩者是同一個狀態，按「收合金額拆分」再存檔會把折扣整個刪掉，所以拆開。
  const [breakdownOpen, setBreakdownOpen] = useState(showBreakdown);
  const [grossAmount, setGrossAmount] = useState<number>(transaction.grossAmount ?? transaction.amount);
  const [discounts, setDiscounts] = useState<Discount[]>(transaction.discounts || []);

  // 展開折扣明細時，實付金額自動 = 原始金額 - Σ折扣，並同步回主要的 amount 欄位
  useEffect(() => {
    if (!showBreakdown) return;
    const discountSum = discounts.reduce((sum, d) => sum + (isNaN(d.amount) ? 0 : d.amount), 0);
    setAmount(parseFloat((grossAmount - discountSum).toFixed(2)));
  }, [showBreakdown, grossAmount, discounts]);

  // amount故意用NaN當「還沒填」的哨兵值，不是0——CalcInput會把NaN顯示成空白，
  // 0則會照字面顯示"0"，變成使用者要先手動刪掉那個"0"才能打真正的金額。
  const addDiscountRow = () => setDiscounts(prev => [...prev, { label: '', amount: NaN }]);
  const updateDiscountRow = (idx: number, field: 'label' | 'amount' | 'appliesTo', value: string) => {
    if (field === 'appliesTo') {
      // 點品項名稱切換：這筆折扣有沒有折在這個品項上（可以選多個；全部取消＝整筆折扣）
      setDiscounts(prev => prev.map((d, i) => {
        if (i !== idx) return d;
        const cur = d.appliesTo || [];
        const next = cur.includes(value) ? cur.filter(n => n !== value) : [...cur, value];
        return { ...d, appliesTo: next.length ? next : undefined };
      }));
      return;
    }
    setDiscounts(prev => prev.map((d, i) => i === idx ? { ...d, [field]: field === 'amount' ? parseFloat(value) || 0 : value } : d));
  };
  const removeDiscountRow = (idx: number) => setDiscounts(prev => prev.filter((_, i) => i !== idx));

  // 品項清單：一筆交易買了多樣商品時，結構化列出每一項（跟商家名稱、備註分開存）。
  // 單價/數量/備註預設收合，大部分品項只需要填名稱。
  const [items, setItems] = useState<TransactionItem[]>(transaction.items || []);
  const [expandedItemIdx, setExpandedItemIdx] = useState<Set<number>>(
    new Set((transaction.items || []).map((it, i) => (it.unitPrice != null ? i : -1)).filter(i => i >= 0))
  );
  const addItemRow = () => setItems(prev => [...prev, { name: '' }]);
  const updateItemField = (idx: number, field: keyof TransactionItem, value: string) => {
    setItems(prev => prev.map((it, i) => {
      if (i !== idx) return it;
      if (field === 'unitPrice' || field === 'quantity') {
        return { ...it, [field]: value === '' ? undefined : parseFloat(value) || 0 };
      }
      return { ...it, [field]: value };
    }));
  };
  const removeItemRow = (idx: number) => setItems(prev => prev.filter((_, i) => i !== idx));
  // 2026-07-24 Ivy反應：品項單價都填好了，填折扣時卻要她自己手算原始金額——
  // 品項合計本來就算得出來，不該要她重算一次。2026-08-31起改用getItemAmount，
  // 套餐/組合類品項（見subItems）也會正確算進去，不會漏算。
  const itemsSubtotal = useMemo(() => items.reduce((sum, it) => sum + getItemAmount(it), 0), [items]);

  // 套餐/組合子品項（2026-08-31新增）：像票券發票的「票價/手續費/信用卡手續費」其實是
  // 同一次購買的組成部分，或餐廳套餐底下的主餐/白飯/飲料，不該顯示成好幾個平行的獨立
  // 品項。子品項管理函式跟上面item的邏輯平行，多一層parentIdx。
  const [expandedSubItemsIdx, setExpandedSubItemsIdx] = useState<Set<number>>(
    new Set((transaction.items || []).map((it, i) => (it.subItems?.length ? i : -1)).filter(i => i >= 0))
  );
  const toggleSubItemsExpanded = (idx: number) => setExpandedSubItemsIdx(prev => {
    const next = new Set(prev);
    if (next.has(idx)) next.delete(idx); else next.add(idx);
    return next;
  });
  const addSubItemRow = (parentIdx: number) => {
    setItems(prev => prev.map((it, i) => i === parentIdx ? { ...it, subItems: [...(it.subItems || []), { name: '' }] } : it));
    setExpandedSubItemsIdx(prev => new Set(prev).add(parentIdx));
    // 加料時主品項自己的單價也要看得到（珍珠奶茶$50 那格），不然只看到加料、找不到主品項價錢填哪
    setExpandedItemIdx(prev => new Set(prev).add(parentIdx));
  };
  const updateSubItemField = (parentIdx: number, subIdx: number, field: keyof TransactionItem, value: string) => {
    setItems(prev => prev.map((it, i) => {
      if (i !== parentIdx || !it.subItems) return it;
      return {
        ...it,
        subItems: it.subItems.map((sub, si) => {
          if (si !== subIdx) return sub;
          if (field === 'unitPrice' || field === 'quantity') return { ...sub, [field]: value === '' ? undefined : parseFloat(value) || 0 };
          return { ...sub, [field]: value };
        }),
      };
    }));
  };
  const removeSubItemRow = (parentIdx: number, subIdx: number) => {
    setItems(prev => prev.map((it, i) => i === parentIdx && it.subItems ? { ...it, subItems: it.subItems.filter((_, si) => si !== subIdx) } : it));
  };
  // 拆成獨立品項：把加料/內含項目攤平回獨立的頂層品項——給打包後反悔的退路。
  // 主品項自己有單價（例如珍珠奶茶$50＋珍珠$10）時主品項要留著，只有沒單價的套餐容器才移除，
  // 不然攤平後主品項的錢就憑空不見了。
  const ungroupItem = (idx: number) => {
    setItems(prev => {
      const target = prev[idx];
      if (!target.subItems?.length) return prev;
      // 有份數(例如印10份)時，攤平後每個子品項的數量要乘上份數，合計金額才不會變少
      const sets = target.quantity || 1;
      const flattened = sets === 1 ? target.subItems : target.subItems.map(sub => ({ ...sub, quantity: (sub.quantity || 1) * sets }));
      const keptParent = target.unitPrice != null ? [{ ...target, subItems: undefined }] : [];
      return [...prev.slice(0, idx), ...keptParent, ...flattened, ...prev.slice(idx + 1)];
    });
  };

  // 5%營業稅（2026-10-05，Ivy記樺舍印刷時問「營業稅怎麼寫」）：以其他品項合計×5%、
  // 四捨五入到整數（台灣發票稅額以元為單位），寫成一個獨立品項。已經有名稱含「營業稅」
  // 的品項就直接更新它的金額（品項改了之後再按一次即可重算），沒有才新增一列。
  const TAX_NAME_RE = /營業稅/;
  const applyBusinessTax = () => {
    const base = items.filter(it => !TAX_NAME_RE.test(it.name)).reduce((sum, it) => sum + getItemAmount(it), 0);
    const tax = Math.round(base * 0.05);
    const existingIdx = items.findIndex(it => TAX_NAME_RE.test(it.name));
    if (existingIdx >= 0) {
      setItems(items.map((it, i) => i === existingIdx ? { ...it, unitPrice: tax, quantity: undefined, subItems: undefined } : it));
      setExpandedItemIdx(s => new Set(s).add(existingIdx));
    } else {
      setItems([...items, { name: '5%營業稅', unitPrice: tax }]);
      setExpandedItemIdx(s => new Set(s).add(items.length));
    }
  };

  // 打包成套餐：勾選2個以上品項後可以合併成一個套餐品項（原本各自的品項變成子品項）。
  // 這是既有真實資料（例如「反推分配」小工具算出來的票價/手續費/信用卡手續費三筆）
  // 要改用套餐子品項顯示時的操作入口——不用重新輸入資料，開這筆交易勾選、打包、存檔即可。
  const [selectedForBundle, setSelectedForBundle] = useState<Set<number>>(new Set());
  const [bundleName, setBundleName] = useState('');
  const toggleBundleSelect = (idx: number) => setSelectedForBundle(prev => {
    const next = new Set(prev);
    if (next.has(idx)) next.delete(idx); else next.add(idx);
    return next;
  });
  const confirmBundle = () => {
    const indices = [...selectedForBundle].sort((a, b) => a - b);
    if (indices.length < 2) return;
    setItems(prev => {
      const bundled = indices.map(i => prev[i]);
      const rest = prev.filter((_, i) => !selectedForBundle.has(i));
      return [...rest, { name: bundleName.trim() || '套餐組合', subItems: bundled }];
    });
    setSelectedForBundle(new Set());
    setBundleName('');
  };
  // 併成加料（2026-12-13）：以前把加料分開寫成平行品項（珍珠奶茶 / 珍珠），勾起來後
  // 「第一個勾的」當主品項、其他的變成它底下的加料，不用另外取套餐名。
  const confirmMergeAsAddOns = () => {
    const indices = [...selectedForBundle].sort((a, b) => a - b);
    if (indices.length < 2) return;
    const [mainIdx, ...addOnIdx] = indices;
    setItems(prev => prev
      .map((it, i) => i === mainIdx
        ? { ...it, subItems: [...(it.subItems || []), ...addOnIdx.map(j => prev[j])] }
        : it)
      .filter((_, i) => !addOnIdx.includes(i)));
    // 主品項排在所有被併掉的項目前面，索引不變，直接展開它的加料區
    setExpandedSubItemsIdx(prev => new Set(prev).add(mainIdx));
    setSelectedForBundle(new Set());
    setBundleName('');
  };
  const cancelBundle = () => { setSelectedForBundle(new Set()); setBundleName(''); };
  // 2026-08-13：原本是「帶入品項合計」按鈕要手動點一下才套用(刻意設計成不自動覆蓋，
  // 避免手動調整金額時被意外蓋掉)。Ivy反應這樣還是要多點一次，改成品項合計一有變動
  // 就自動代入——依賴陣列只放itemsSubtotal，不放amount/grossAmount，所以只有「品項
  // 內容變動」才會觸發自動代入，使用者事後手動調整實付金額/原始金額不會被這個effect
  // 蓋掉(除非又去改了品項，那時候品項合計改變、視為品項才是目前的依據，會重新代入)。
  useEffect(() => {
    if (itemsSubtotal <= 0) return;
    const rounded = parseFloat(itemsSubtotal.toFixed(2));
    // 故意只在依賴陣列放itemsSubtotal，不放showBreakdown——這裡只回應「品項內容
    // 變動」，不回應「使用者切換要不要展開折扣區塊」，不然收合/展開折扣區塊本身
    // 就會意外把已經算好的實付金額(原始金額-折扣)蓋回品項合計，蓋掉折扣的效果。
    if (showBreakdown) setGrossAmount(rounded);
    else setAmount(rounded);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itemsSubtotal]);
  const toggleItemExpanded = (idx: number) => setExpandedItemIdx(prev => {
    const next = new Set(prev);
    if (next.has(idx)) next.delete(idx); else next.add(idx);
    return next;
  });

  // 上傳收據照片自動辨識品項/單價/折扣（2026-07-26新功能）：拍收據照片上傳，AI讀出
  // 每項名稱/單價/數量+折扣，準備「詳細版」(逐項列出)跟「合併版」(mergedName當單一品項)
  // 兩種版本讓Ivy自己選要套用哪個，不會自動決定要不要簡寫。
  const [receiptAnalyzing, setReceiptAnalyzing] = useState(false);
  const [receiptResult, setReceiptResult] = useState<ReceiptAnalysisResult | null>(null);
  const [receiptError, setReceiptError] = useState<string | null>(null);
  // 選好版本後，如果目前品項清單本來就不是空的，先問「取代」還是「加到後面」，
  // 這個狀態記錄「已經選好哪個版本，正在等取代/加後面選擇」的中間步驟。
  const [receiptPendingAction, setReceiptPendingAction] = useState<'detailed' | 'merged' | null>(null);
  const receiptFileInputRef = useRef<HTMLInputElement>(null);

  const handleReceiptFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (receiptFileInputRef.current) receiptFileInputRef.current.value = '';
    if (!file) return;
    setReceiptError(null);
    setReceiptResult(null);
    setReceiptPendingAction(null);
    setReceiptAnalyzing(true);
    try {
      const dataUrl = await new Promise<string>((resolve) => {
        const fr = new FileReader();
        fr.onloadend = () => resolve(fr.result as string);
        fr.readAsDataURL(file);
      });
      const result = await analyzeReceiptItems(dataUrl);
      setReceiptResult(result);
      // 收據上有印商家名稱時直接帶入，商家欄位還沒手動填過才帶（不要蓋掉已經打好的字），
      // 這是「上傳步驟移到最前面」的重點：先掃收據，商家名稱幾乎不用手打。
      if (result.merchant && !merchant.trim()) {
        setMerchant(result.merchant);
        applyMerchantDefaults(result.merchant);
      }
    } catch (err) {
      console.warn('收據辨識失敗', err);
      setReceiptError('看不清楚這張照片，辨識失敗了，可以重新上傳一張，或直接手動填品項。');
    } finally {
      setReceiptAnalyzing(false);
    }
  };

  // version直接當參數傳入(不讀receiptPendingAction這個state)，避免applyReceiptVersion
  // 在「品項本來就是空的、直接套用」這條路徑上因為setState是非同步的、閉包還沒拿到最新值而套錯版本。
  const commitReceiptItems = (version: 'detailed' | 'merged', mode: 'replace' | 'append') => {
    if (!receiptResult) return;
    const newItems: TransactionItem[] = version === 'detailed'
      ? receiptResult.items.map(it => ({
          name: it.name,
          unitPrice: it.unitPrice,
          quantity: it.quantity,
          subItems: it.subItems?.map(sub => ({ name: sub.name, unitPrice: sub.unitPrice, quantity: sub.quantity })),
        }))
      : [{ name: receiptResult.mergedName, unitPrice: receiptResult.items.reduce((sum, it) => sum + getItemAmount(it), 0), quantity: 1 }];
    const resultingItems = mode === 'replace' ? newItems : [...items, ...newItems];
    setItems(resultingItems);
    if (receiptResult.discounts.length > 0) {
      setDiscounts(prev => [...prev, ...receiptResult.discounts]);
      // 2026-07-27 Ivy實測抓到的bug：有折扣時展開折扣區塊後，實付金額=原始金額-折扣，
      // 原始金額(grossAmount)要跟著品項自動帶入才不會折扣一減就變負數——現在由品項
      // 合計變動時的通用自動代入effect處理(見itemsSubtotal那個useEffect)，這裡
      // 只要負責把showBreakdown打開就好，不用自己重算一次。
      setShowBreakdown(true);
      setBreakdownOpen(true);
    }
    setReceiptResult(null);
    setReceiptPendingAction(null);
    setReceiptError(null);
  };

  const applyReceiptVersion = (version: 'detailed' | 'merged') => {
    if (items.length === 0) {
      commitReceiptItems(version, 'replace');
    } else {
      setReceiptPendingAction(version);
    }
  };

  // 外幣/代購折扣試算小工具：使用者填「原幣金額」(單價)+「匯率」+（選填）「折扣」，
  // 再選進位方式，自動算出單價(台幣)+寫進備註，不用自己按計算機算完再手動打字進來。
  // 這幾個欄位是暫時的計算輸入，不直接存進 TransactionItem，算出結果後才寫回 unitPrice/note。
  //
  // 2026-07-24 Ivy實測抓到兩個問題，都修好了：
  // 1. 折扣欄位原本要填「% off」（85折要填15，等於要心算100-85），太繞。改成直接填
  //    折扣倍率（85折就填0.85，無折扣留空），跟她口頭描述算法的方式一致，不用換算。
  //    欄位名稱也從「跟團折扣%」簡化成「折扣」。
  // 2. **進位順序bug**：原本的算法是「單價=進位(原幣×匯率×折扣)」，再拿這個已經
  //    進位過的單價乘以數量——但正確算法應該是先算整筆總價再進位一次，不是每個單位
  //    都進位。實測案例：單價人民幣6、數量9、8折、匯率4.9——舊算法算出
  //    round(6×4.9×0.8)=round(23.52)=24，24×9=216；但正確答案是先算總價
  //    6×9×4.9×0.8=211.68，整筆進位一次=212，Ivy的實付金額212元證實這才是對的。
  //    改成：算出「進位後的總價」，再回推單價=總價/數量（不特別四捨五入到小數點，
  //    這樣單價×數量在畫面上顯示出來就會剛好等於進位後的總價，不會有累積誤差）。
  type RoundMode = 'round' | 'ceil' | 'floor';
  const ROUND_LABELS: Record<RoundMode, string> = { round: '四捨五入', ceil: '無條件進位', floor: '無條件捨去' };
  const applyRound = (mode: RoundMode, n: number) => mode === 'ceil' ? Math.ceil(n) : mode === 'floor' ? Math.floor(n) : Math.round(n);
  const parseSimpleFxNote = (note: string | undefined): { amount: string; rate: string } | null => {
    if (!note) return null;
    const m = note.match(/^[^\d]*([\d.]+)\s*[×xX*]\s*匯率\s*([\d.]+)\s*$/);
    return m ? { amount: m[1], rate: m[2] } : null;
  };
  const [fxExpandedIdx, setFxExpandedIdx] = useState<Set<number>>(() => {
    const initial = new Set<number>();
    (transaction.items || []).forEach((it, i) => { if (parseSimpleFxNote(it.note)) initial.add(i); });
    return initial;
  });
  const [fxInputs, setFxInputs] = useState<Record<number, { amount: string; rate: string; discount: string; roundMode: RoundMode }>>(() => {
    const initial: Record<number, { amount: string; rate: string; discount: string; roundMode: RoundMode }> = {};
    (transaction.items || []).forEach((it, i) => {
      const parsed = parseSimpleFxNote(it.note);
      if (parsed) initial[i] = { ...parsed, discount: '', roundMode: 'round' };
    });
    return initial;
  });
  const toggleFxExpanded = (idx: number) => setFxExpandedIdx(prev => {
    const next = new Set(prev);
    if (next.has(idx)) next.delete(idx); else next.add(idx);
    return next;
  });
  const updateFxInput = (idx: number, field: 'amount' | 'rate' | 'discount' | 'roundMode', value: string) => {
    const current = fxInputs[idx] || { amount: '', rate: '', discount: '', roundMode: 'round' as RoundMode };
    setFxInputs(prev => ({ ...prev, [idx]: { ...current, [field]: value } }));
    // 實際重新計算unitPrice/note交給下面的useEffect做，這裡只負責更新fxInputs本身。
  };

  // 2026-07-24 修好一個真的bug：原本unitPrice只在「原幣金額/匯率/折扣/進位」這幾個
  // 欄位改變時才重算，改「數量」本身完全不會觸發重算——如果使用者先用試算工具算完
  // 才回頭改數量，單價會停留在舊的(用舊數量算出來的)值，造成「單價×新數量」對不起來
  // (Ivy實測案例：算完後把數量改成9，還是拿到用數量1算出的單價×9=216，而不是212)。
  // 改成用useEffect同時盯著fxInputs**跟**items(讀各項目目前的數量)，不管使用者
  // 先改哪個欄位、用什麼順序改，只要試算工具有展開過這個品項，數量一有變動就會
  // 自動重新計算，不會有先後順序造成的過期資料。
  useEffect(() => {
    setItems(prev => {
      let changed = false;
      const next = prev.map((it, idx) => {
        const input = fxInputs[idx];
        if (!input) return it;
        const amountNum = parseFloat(input.amount);
        const rateNum = parseFloat(input.rate);
        if (isNaN(amountNum) || isNaN(rateNum)) return it;
        const discountNum = parseFloat(input.discount);
        const hasDiscount = input.discount.trim() !== '' && !isNaN(discountNum);
        const quantity = it.quantity || 1;
        // 先算「整筆」總價再進位一次，不要對單價先進位——單價再乘以數量會放大進位誤差。
        const rawTotal = amountNum * quantity * rateNum * (hasDiscount ? discountNum : 1);
        const roundedTotal = applyRound(input.roundMode, rawTotal);
        const unitPrice = roundedTotal / quantity; // 不四捨五入到小數點，讓「單價×數量」剛好等於進位後的總價
        const noteText = hasDiscount
          ? `原幣$${amountNum} × ${quantity}個 × 匯率${rateNum} × 折扣${discountNum}（${ROUND_LABELS[input.roundMode]}）`
          : `原幣$${amountNum} × ${quantity}個 × 匯率${rateNum}`;
        if (it.unitPrice === unitPrice && it.note === noteText) return it;
        changed = true;
        return { ...it, unitPrice, note: noteText };
      });
      return changed ? next : prev;
    });
  }, [fxInputs, items]);

  // 2026-08-28新增：多品項外幣發票「反推分配」小工具。
  // 背景：上面的「外幣試算小工具」是每個品項各自獨立算（原幣×匯率×折扣，各自進位），
  // 但信用卡實際的換匯匯率/手續費是銀行黑箱算的，不管公式怎麼設計都不保證跟銀行算法
  // 一致，小數點永遠可能兜不起來。與其猜銀行怎麼算，不如反過來：Ivy已經從信用卡帳單
  // 知道「這筆實際扣了多少台幣」，這裡直接拿這個已知的實付台幣金額當基準，
  // 用每個品項的原幣金額比例分回台幣單價——這樣不管品項有幾個、手續費怎麼混在原幣
  // 總額裡，加總起來一定剛好等於實付金額，不用猜銀行的換算順序。
  const [fxAllocEnabled, setFxAllocEnabled] = useState(false);
  const [fxAllocLabel, setFxAllocLabel] = useState('');
  const [fxAllocActualTwd, setFxAllocActualTwd] = useState('');
  const [fxAllocAmounts, setFxAllocAmounts] = useState<Record<number, string>>({});
  const updateFxAllocAmount = (idx: number, value: string) => {
    setFxAllocAmounts(prev => ({ ...prev, [idx]: value }));
  };
  const fxAllocSummary = useMemo(() => {
    const actualTwd = parseFloat(fxAllocActualTwd);
    if (isNaN(actualTwd)) return null;
    let originalTotal = 0;
    items.forEach((it, idx) => {
      const amt = parseFloat(fxAllocAmounts[idx] ?? '');
      if (!isNaN(amt)) originalTotal += amt * (it.quantity || 1);
    });
    if (originalTotal <= 0) return null;
    return { originalTotal, impliedRate: actualTwd / originalTotal };
  }, [fxAllocActualTwd, fxAllocAmounts, items]);
  // 2026-08-28 Ivy實測抓到問題：直接用浮點數乘出來的單價會有一長串小數（例如
  // $958.0464431910358），畫面上又醜又沒意義（台幣沒有這麼細的分）。改成把每個
  // 品項分到的「總價」四捨五入到分（小數點後兩位），但不是各自獨立四捨五入——那樣
  // 加總會跟實付金額差個幾分錢，又回到原本「兜不起來」的問題。改用「最大餘數法」
  // （常見的整數分配演算法，選舉席次分配也用這個）：先各自無條件捨去到分，再把「實付
  // 金額（分）－全部捨去後的分總和」這個差額（通常是幾分錢），依小數餘數由大到小，
  // 一分錢一分錢分給餘數最大的品項，確保分配完的總和精確等於實付金額，同時每個品項
  // 都只到小數點後兩位，不會有一長串小數。
  const allocateCentsByLargestRemainder = (entries: { idx: number; cents: number }[], targetCents: number): Record<number, number> => {
    const floored = entries.map(e => ({ idx: e.idx, floor: Math.floor(e.cents), remainder: e.cents - Math.floor(e.cents) }));
    const result: Record<number, number> = {};
    floored.forEach(f => { result[f.idx] = f.floor; });
    let diff = Math.round(targetCents - floored.reduce((sum, f) => sum + f.floor, 0));
    if (diff > 0) {
      const byRemainderDesc = [...floored].sort((a, b) => b.remainder - a.remainder);
      for (let i = 0; i < diff; i++) result[byRemainderDesc[i % byRemainderDesc.length].idx] += 1;
    } else if (diff < 0) {
      const byRemainderAsc = [...floored].sort((a, b) => a.remainder - b.remainder);
      for (let i = 0; i < -diff; i++) result[byRemainderAsc[i % byRemainderAsc.length].idx] -= 1;
    }
    return result;
  };
  useEffect(() => {
    if (!fxAllocEnabled || !fxAllocSummary) return;
    const { impliedRate } = fxAllocSummary;
    const actualTwd = parseFloat(fxAllocActualTwd);
    const targetCents = Math.round(actualTwd * 100);
    const currencyPrefix = fxAllocLabel.trim() || '$';
    setItems(prev => {
      const raws: { idx: number; amt: number; qty: number; cents: number }[] = [];
      prev.forEach((it, idx) => {
        const amtStr = fxAllocAmounts[idx];
        if (amtStr === undefined || amtStr.trim() === '') return;
        const amt = parseFloat(amtStr);
        if (isNaN(amt)) return;
        const qty = it.quantity || 1;
        raws.push({ idx, amt, qty, cents: amt * qty * impliedRate * 100 });
      });
      if (raws.length === 0) return prev;
      const allocatedCents = allocateCentsByLargestRemainder(raws.map(r => ({ idx: r.idx, cents: r.cents })), targetCents);
      let changed = false;
      const next = prev.map((it, idx) => {
        const raw = raws.find(r => r.idx === idx);
        if (!raw) return it;
        const unitPrice = allocatedCents[idx] / 100 / raw.qty; // 分回單價不再額外進位，讓「單價×數量」剛好等於分配到的整分總價
        const noteText = `原幣${currencyPrefix}${raw.amt} × ${raw.qty}個 × 隱含匯率${impliedRate.toFixed(4)}`;
        if (it.unitPrice === unitPrice && it.note === noteText) return it;
        changed = true;
        return { ...it, unitPrice, note: noteText };
      });
      return changed ? next : prev;
    });
  }, [fxAllocEnabled, fxAllocSummary, fxAllocAmounts, fxAllocLabel, fxAllocActualTwd]);

  // 2026-09-17新增：速風達代購計算面板（見components/SufengdaCalculator.tsx）。
  // 入口在「特殊性質→代購」、代購人或商家名稱是速風達時才出現（isSufengda宣告在specialTag狀態之後）。
  // 套用時整份取代購物清單，所以要一併清掉上面兩個外幣小工具以「品項位置」記住的輸入——
  // 不清的話它們的useEffect會拿舊輸入把新寫進去的單價蓋掉。
  const [sufengdaOpen, setSufengdaOpen] = useState(false);
  const [sufengdaApplied, setSufengdaApplied] = useState(false);
  const applySufengda = (newItems: TransactionItem[], walletDiscount: number | null) => {
    setFxInputs({});
    setFxExpandedIdx(new Set());
    setFxAllocAmounts({});
    setFxAllocEnabled(false);
    setItems(newItems);
    setExpandedItemIdx(new Set(newItems.map((_, i) => i)));
    const total = newItems.reduce((sum, it) => sum + getItemAmount(it), 0);
    // 重新套用時先拿掉上一次產生的錢包折抵，其他使用者自己填的折扣保留
    const kept = discounts.filter(d => !d.label.startsWith(SUFENGDA_WALLET_DISCOUNT_LABEL));
    const nextDiscounts = walletDiscount ? [...kept, { label: SUFENGDA_WALLET_DISCOUNT_LABEL, amount: walletDiscount }] : kept;
    setDiscounts(nextDiscounts);
    if (showBreakdown || nextDiscounts.length > 0) {
      setShowBreakdown(true);
      setBreakdownOpen(true);
      setGrossAmount(total); // 實付金額由「原始金額－折扣」那個effect自動算
    } else {
      setAmount(total);
    }
    setSufengdaOpen(false);
    setSufengdaApplied(true);
  };

  // 特殊標記：代購／工作代墊。輕量標記＋顯示用，不做完整分帳計算。
  const [specialTagType, setSpecialTagType] = useState<'none' | SpecialTag['type']>(transaction.specialTag?.type || 'none');
  const [specialTagCounterparty, setSpecialTagCounterparty] = useState(transaction.specialTag?.counterparty || '');
  const [specialTagNote, setSpecialTagNote] = useState(transaction.specialTag?.note || '');
  // 集運運費那類紀錄沒填代購人、但商家名稱就是「速風達」，也要能叫出計算面板
  const isSufengda = specialTagType === 'proxy_purchase' && (specialTagCounterparty.includes('速風達') || merchant.includes('速風達'));

  // 2026-08-21新增：新增交易中(isNew)也能直接設定「這碗跟誰分」，存的結果先放這裡，
  // 等這筆交易本身存檔時才在options裡一起帶給App.tsx，兩筆一起寫進資料庫(順序：先存
  // 交易本身，分帳明細的外鍵才連得上，見App.tsx handleEditSave)。
  const [showLocalSharedExpenseModal, setShowLocalSharedExpenseModal] = useState(false);
  const [pendingSharedExpense, setPendingSharedExpense] = useState<SharedExpense | undefined>(undefined);
  const [pendingAdditionalSettlements, setPendingAdditionalSettlements] = useState<Transaction[]>([]);

  // 2026-09-14新增：Ivy反應「這碗跟誰分」這個完整版分帳畫面對「代墊整筆、單一對象、
  // 當下就結清」這種最常見的情況太不直覺——標記代購/工作代墊/借貸時，直接在這裡就能
  // 勾已結清＋選結清方式，存檔時自動產生一筆對應的收入/支出交易，不用跳去另一個畫面
  // 填一次姓名/金額/方向。只有這筆交易還沒被「這碗跟誰分」設過(多人/部分金額)的自訂
  // 分帳資料時才顯示這個快速版本，避免跟自訂資料互相打架。
  // 方向的預設猜測（2026-09-14 Ivy修正過一次）：「代購」對Ivy來說是「我請別人幫我買」，
  // 對方先幫她墊了錢，預設該是「我欠對方」；「工作代墊」是自己先墊工作費用、之後跟
  // 公司/主管報帳，預設「對方欠我」；「借貸」沒有固定方向，維持原本的「對方欠我」猜測。
  // 這只是預設值，畫面上一律讓使用者自己確認/切換，不強制鎖死——代購/工作代墊實務上
  // 也不是100%只會照這個方向發生，鎖死猜錯了使用者反而沒地方修正（上一版就是這樣被
  // Ivy抓到代購方向猜錯）。
  // 2026-12-13補：這筆本身是「收入」（例如上海商銀收到一筆別人的錢、自己只是中轉站）時，
  // 錢是先進來、之後要轉出去給對方，預設改成「我欠對方」，結清時產生的才會是支出。
  const defaultQuickSettleDirection = (tagType: 'none' | SpecialTag['type'], txType: TransactionType = type): SharedExpenseParticipant['direction'] =>
    tagType === 'proxy_purchase' || txType === 'income' ? 'i_owe_them' : 'they_owe_me';
  const [quickSettled, setQuickSettled] = useState(false);
  const [quickSettleDirection, setQuickSettleDirection] = useState<SharedExpenseParticipant['direction']>(defaultQuickSettleDirection(specialTagType));
  // 結清的日期／帳戶／名稱／品項都先自動帶好，這裡只記使用者手動改過的
  const [quickSettlement, setQuickSettlement] = useState<SettlementOverrides>({});
  // 手動選過方向＝要追蹤這筆，沒勾已結清也會列進「代墊款」（代購預設不追蹤，因為通常錢已經付清了）
  const [directionTouched, setDirectionTouched] = useState(false);
  // 已經用完整版「這碗跟誰分」設過多人/部分金額分帳資料的話，快速結清這組UI就不顯示，
  // 避免兩套機制同時想寫同一筆分帳資料互相覆蓋。
  const ownIds = new Set([transaction.id, ...(splitGroup || []).map(t => t.id)]);
  const hasCustomSharedExpense = sharedExpenses.some(se => ownIds.has(se.transactionId)) || !!pendingSharedExpense;
  const linkedSettlementIds = useMemo(() => getLinkedSettlementIds(sharedExpenses), [sharedExpenses]);
  // 這筆本身就是某筆代墊的收款／付款紀錄：不用再問它結清了沒
  const settlesAdvance = linkedSettlementIds.has(transaction.id);

  // 切換「特殊性質」類型時，方向猜測跟著重新套用預設值——避免切到借貸手動選了
  // 「我欠對方」之後，又切回代購/工作代墊時殘留著不相關的手動選擇。使用者這次
  // 如果不同意猜測，切換之後還是可以再手動調整一次，不會被鎖死。
  useEffect(() => {
    setQuickSettleDirection(defaultQuickSettleDirection(specialTagType, type));
    setDirectionTouched(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [specialTagType, type]);

  // 從表單目前填的內容組出「要結清的這筆」，結清紀錄的品項跟備註就會跟著一起更新
  const quickSettleSource = (): SettlementSource => ({
    key: transaction.id,
    name: specialTagCounterparty.trim() || '對方',
    amount: parseFloat(amount.toString()) || 0,
    direction: quickSettleDirection,
    tagType: specialTagType !== 'none' ? specialTagType : undefined,
    tagNote: specialTagNote.trim() || undefined,
    date,
    merchant,
    content: describeContent(merchant, items),
  });
  const isNew = !allTransactions.some(t => t.id === transaction.id);
  // 新增時通常當下就結清，用同一天；事後才回來勾的話，預設今天
  const quickSettleDate = isNew ? date : todayStr();

  // Validation State
  const [errors, setErrors] = useState<Record<string, boolean>>({});
  const [showErrorToast, setShowErrorToast] = useState(false);

  // New: Selector Expansion State
  const [isCategoryExpanded, setIsCategoryExpanded] = useState(true);
  const [isAddingL2, setIsAddingL2] = useState(false);
  const [newL2Val, setNewL2Val] = useState("");
  
  // Local session custom tags (added in this session but maybe not saved to transaction yet)
  const [sessionTags, setSessionTags] = useState<Record<string, string[]>>({});

  // Refs for scrolling to errors
  const merchantRef = useRef<HTMLInputElement>(null);
  const amountRef = useRef<HTMLInputElement>(null);
  const dateRef = useRef<HTMLInputElement>(null);
  // l3Ref removed from validation scrolling

  // 是不是「新增中、還沒存進資料庫」的交易：用id判斷（在allTransactions裡找不到就是新的），
  // 不能用「商家名稱空白/金額是0」判斷——2026-08-06新增「複製這筆」功能後，複製出來的草稿
  // 商家/金額都帶著原本的值(非空)，但那筆id是全新的、還沒存檔，舊的判斷法會誤判成「編輯中」，
  // 導致「這碗跟誰分」這種「只有已存在的交易才能設定」的按鈕在還沒存檔的草稿上就顯示出來。

  // 2026-07-22 Ivy反應手機版一次列出所有欄位很容易漏填，改成分4步驟：
  // 1.日期/店家/收支/通道/帳戶 2.性質/品項/金額 3.分類(自動推薦)+分裝詢問 4.備註。
  // 只有「新增」才走分步驟(編輯已有資料不需要)，桌機版維持一次全部顯示(不受此狀態影響)。
  const [currentStep, setCurrentStep] = useState(1);
  // 分裝模式（2026-10-19重做）：開了之後不選整筆的分類，改成每個品項各自選分類，
  // 折扣按指定品項/比例算進去，存檔時直接拆好，不用存完再開分裝盤逐筆改。
  const [splitMode, setSplitMode] = useState<boolean>(!!splitGroup || startInSplitMode);

  // Generate unique merchant names for autocomplete
  const merchantSuggestions = useMemo(() => {
    const names = new Set(allTransactions.map(t => t.merchant));
    return Array.from(names).filter(name => name !== transaction.merchant).sort();
  }, [allTransactions, transaction.merchant]);

  // 商家歷史推薦：同一個商家過去最常用的帳戶/付款通道/分類，選好商家後自動帶出，
  // 使用者接下來的步驟還是可以手動調整，不會被鎖死。
  const merchantDefaults = useMemo(() => {
    const counts: Record<string, { accountId: Record<string, number>; paymentChannel: Record<string, number>; l1: Record<string, number>; l2: Record<string, number>; l3: Record<string, number> }> = {};
    allTransactions.forEach(t => {
      if (!t.merchant) return;
      if (!counts[t.merchant]) counts[t.merchant] = { accountId: {}, paymentChannel: {}, l1: {}, l2: {}, l3: {} };
      if (t.accountId) counts[t.merchant].accountId[t.accountId] = (counts[t.merchant].accountId[t.accountId] || 0) + 1;
      if (t.paymentChannel) counts[t.merchant].paymentChannel[t.paymentChannel] = (counts[t.merchant].paymentChannel[t.paymentChannel] || 0) + 1;
      counts[t.merchant].l1[t.category.l1] = (counts[t.merchant].l1[t.category.l1] || 0) + 1;
      if (t.category.l2) counts[t.merchant].l2[t.category.l2] = (counts[t.merchant].l2[t.category.l2] || 0) + 1;
      // 2026-08-13新增：細項(l3，例如早餐/飲料)之前完全沒有跟著商家歷史帶出來，
      // 每次都要手動選——同一個商家絕大多數時候細項也是同一個，一起帶。
      if (t.category.l3) counts[t.merchant].l3[t.category.l3] = (counts[t.merchant].l3[t.category.l3] || 0) + 1;
    });
    const pickTop = (rec: Record<string, number>): string | undefined => {
      const entries = Object.entries(rec);
      return entries.length > 0 ? entries.sort((a, b) => b[1] - a[1])[0][0] : undefined;
    };
    const result: Record<string, { accountId?: string; paymentChannel?: string; l1?: L1Category; l2?: string; l3?: string }> = {};
    Object.entries(counts).forEach(([merchantName, data]) => {
      result[merchantName] = {
        accountId: pickTop(data.accountId),
        paymentChannel: pickTop(data.paymentChannel),
        l1: pickTop(data.l1) as L1Category | undefined,
        l2: pickTop(data.l2),
        l3: pickTop(data.l3),
      };
    });
    return result;
  }, [allTransactions]);

  // 抽成參數化版本(不吃closure裡的merchant state)，讓「上傳收據照片辨識出商家名稱」
  // 也能套用同一套推薦邏輯——那個情境是setMerchant()剛觸發、state還沒更新，直接讀
  // merchant state會拿到舊值，所以辨識出的名稱要用參數傳進來。
  const applyMerchantDefaults = (name: string) => {
    if (!isNew) return; // 只在新增時自動推薦，編輯既有資料不要打亂使用者已經填好的東西
    const defaults = merchantDefaults[name];
    if (!defaults) return;
    if (!accountTouchedRef.current && defaults.accountId && accounts.some(a => a.id === defaults.accountId && !a.isArchived)) setAccountId(defaults.accountId);
    if (defaults.paymentChannel) setPaymentChannel(defaults.paymentChannel);
    // 分類只在「跟目前選的支出/收入一致」時才帶，不然收入表單會被帶成支出分類（或反過來）
    if (defaults.l1 && (defaults.l1 === L1Category.INCOME) === (type === 'income')) {
      setL1(defaults.l1);
      if (defaults.l2) setL2(defaults.l2);
      if (defaults.l3) setL3(defaults.l3);
    }
  };
  const handleMerchantBlur = () => applyMerchantDefaults(merchant);

  // 2026-07-22 Ivy要求把填寫順序倒過來：先選付款通道(VISA/LINE Pay/方便付這種)，
  // 帳戶自動帶出來，使用者要改銀行帳戶才手動改——因為通道比帳戶更好記/更直覺
  // （同一張卡的通道大多只會對到同一個帳戶）。建議清單改列「全部」通道
  // (不只同帳戶的)，因為這時候可能還沒選帳戶。
  const paymentChannelSuggestions = useMemo(() => {
    const channels = new Set(allTransactions.filter(t => t.paymentChannel).map(t => t.paymentChannel!));
    return Array.from(channels).sort();
  }, [allTransactions]);

  // 每個付款通道歷史上最常對應到哪個帳戶（多數決），選了通道就自動帶出對應帳戶。
  const channelToAccountId = useMemo(() => {
    const counts: Record<string, Record<string, number>> = {};
    allTransactions.forEach(t => {
      if (!t.paymentChannel || !t.accountId) return;
      if (!counts[t.paymentChannel]) counts[t.paymentChannel] = {};
      counts[t.paymentChannel][t.accountId] = (counts[t.paymentChannel][t.accountId] || 0) + 1;
    });
    const result: Record<string, string> = {};
    Object.entries(counts).forEach(([channel, accountCounts]) => {
      const [bestAccountId] = Object.entries(accountCounts).sort((a, b) => b[1] - a[1])[0];
      result[channel] = bestAccountId;
    });
    return result;
  }, [allTransactions]);

  // 2026-12-13 Ivy反應：新增了「上海商銀」帳戶後，沒辦法記「上海商銀＋轉帳」——
  // 點「轉帳」通道會依歷史自動跳回中國信託；手動把帳戶改成上海商銀，通道又被清空。
  // 改成：通道跟帳戶各自獨立可改。歷史常用帳戶只在「使用者還沒自己選過帳戶」時幫忙帶，
  // 一旦手動選了帳戶，之後換通道就不會再把帳戶換掉；換帳戶也不再清空通道。
  // 編輯既有交易時帳戶本來就是使用者選好的，一開始就視為已選過。
  const accountTouchedRef = useRef(!isNew);
  const handleAccountChange = (value: string) => {
    accountTouchedRef.current = true;
    setAccountId(value);
  };
  const handlePaymentChannelChange = (value: string) => {
    setPaymentChannel(value);
    if (accountTouchedRef.current) return;
    const knownAccountId = channelToAccountId[value];
    if (knownAccountId && accounts.some(a => a.id === knownAccountId && !a.isArchived)) {
      setAccountId(knownAccountId);
    }
  };

  // Generate L3 suggestions based on selected L2
  const l3Suggestions = useMemo(() => {
    const relevantTxs = allTransactions.filter(t => t.category.l2 === l2);
    const categories = new Set(relevantTxs.map(t => t.category.l3).filter(Boolean));
    return Array.from(categories).sort();
  }, [allTransactions, l2]);

  // Merge Standard, History, and Session tags
  const currentL2Options = useMemo(() => {
      const standards = STANDARD_CATEGORIES[l1] || [];
      const history = customCategoryHistory[l1] || [];
      const session = sessionTags[l1] || [];
      
      const combined = Array.from(new Set([...standards, ...history, ...session]));
      
      return combined.map(tag => ({
          name: tag,
          isCustom: !standards.includes(tag)
      }));
  }, [l1, customCategoryHistory, sessionTags]);

  // ===== 分裝（每個品項各自的分類） =====
  const l2OptionsFor = (cat: L1Category): string[] =>
    Array.from(new Set([...(STANDARD_CATEGORIES[cat] || []), ...(customCategoryHistory[cat] || []), ...(sessionTags[cat] || [])]));
  // 品項還沒選過分類時先帶「目前整筆的分類」（商家歷史推薦），使用者再逐項改
  const fallbackSplitCategory = { l1, l2, l3: l3 || '' };
  const itemCategory = (it: TransactionItem) => it.splitCategory || fallbackSplitCategory;
  const setItemCategory = (idx: number, patch: Partial<{ l1: L1Category; l2: string; l3: string }>) => {
    setItems(prev => prev.map((it, i) => {
      if (i !== idx) return it;
      const cur = it.splitCategory || fallbackSplitCategory;
      const next = { ...cur, ...patch };
      // 換大類時次分類清空自己選，不預設第一個（收入第一個是薪資收入，很容易沒注意就存錯）
      if (patch.l1 && patch.l1 !== cur.l1) { next.l2 = ''; next.l3 = ''; }
      return { ...it, splitCategory: next };
    }));
  };
  const effectiveDiscounts = useMemo(
    () => (showBreakdown ? discounts.filter(d => d.amount) : []),
    [showBreakdown, discounts]
  );
  const splitAlloc = useMemo(
    () => allocateItems(items.map(it => ({ ...it, name: it.name.trim() })), effectiveDiscounts),
    [items, effectiveDiscounts]
  );
  const namedItemNames = useMemo(() => Array.from(new Set(items.map(it => it.name.trim()).filter(Boolean))), [items]);
  const splitError = useMemo((): string | null => {
    if (!splitMode) return null;
    const named = items.map((it, i) => ({ it, i })).filter(x => x.it.name.trim());
    if (named.length < 2) return '分裝至少要有 2 個品項：到「喵喵購物清單」把每樣東西填成一個品項（含單價）。';
    const noCategory = named.find(x => !itemCategory(x.it).l2);
    if (noCategory) return `「${noCategory.it.name.trim()}」還沒選子分類。`;
    const noPrice = named.find(x => !(splitAlloc[x.i]?.gross > 0));
    if (noPrice) return `「${noPrice.it.name.trim()}」還沒填單價，分裝要知道每個品項多少錢。`;
    if (items.some((it, i) => !it.name.trim() && splitAlloc[i]?.gross > 0)) return '有品項填了金額但沒填名稱。';
    const badTarget = effectiveDiscounts.find(d => (d.appliesTo || []).some(n => !namedItemNames.includes(n.trim())));
    if (badTarget) return `折扣「${badTarget.label || '折扣'}」指定的品項「${(badTarget.appliesTo || []).filter(n => !namedItemNames.includes(n.trim())).join('、')}」找不到（品項改名了？），請重新選擇。`;
    const itemsGross = named.reduce((sum, x) => sum + splitAlloc[x.i].gross, 0);
    const target = showBreakdown ? grossAmount : amount;
    if (Math.abs(itemsGross - target) > 0.01) {
      return `品項合計 $${formatMoney(itemsGross)} 跟${showBreakdown ? '原始金額' : '實付金額'} $${formatMoney(target || 0)} 對不上（差 $${formatMoney(Math.abs(itemsGross - (target || 0)))}），請檢查品項有沒有漏填。`;
    }
    return null;
  }, [splitMode, items, splitAlloc, effectiveDiscounts, namedItemNames, showBreakdown, grossAmount, amount, l1, l2, l3]);
  // 分裝預覽：同一個分類的品項會併成一筆，這裡先算給使用者看存檔後會變成幾筆、各多少
  const splitSummary = useMemo(() => {
    const groups: { key: string; cat: { l1: L1Category; l2: string; l3: string }; names: string[]; net: number }[] = [];
    items.forEach((it, i) => {
      if (!it.name.trim()) return;
      const cat = itemCategory(it);
      const key = `${cat.l1}|${cat.l2}|${cat.l3 || ''}`;
      const g = groups.find(x => x.key === key);
      const net = splitAlloc[i]?.net || 0;
      if (g) { g.names.push(it.name.trim()); g.net += net; }
      else groups.push({ key, cat: { ...cat, l3: cat.l3 || '' }, names: [it.name.trim()], net });
    });
    return groups;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, splitAlloc, l1, l2, l3]);

  // 收入類選了次分類時，商家名稱「還空著」才順便帶入次分類名稱（例如「獎金紅利」）。
  // 2026-12-13 Ivy反應：已經填好的商家名稱被換掉——以前不管有沒有填都直接覆蓋。
  const handleL2Change = (newL2: string) => {
      setL2(newL2);
      if (l1 === L1Category.INCOME && !merchant.trim()) {
          setMerchant(newL2);
      }
  };

  // 切換支出/收入：只換分類大類，**不動**已經填好的商家、金額、品項、帳戶、備註。
  // 2026-12-13 Ivy反應兩件事：①先填內容再按「收入」，商家名稱被換成「薪資收入」；
  // ②預設就是薪資收入，沒注意就存錯（例如上海商銀那筆暫存款）。改成：次分類清空、
  // 要自己選（存檔時會擋下來提醒），來回切換時記住各自上次選的分類，不會越切越亂。
  const lastCategoryByType = useRef<Partial<Record<TransactionType, { l1: L1Category; l2: string; l3: string }>>>({});
  const handleTypeChange = (newType: TransactionType) => {
    if (newType === type) return;
    lastCategoryByType.current[type] = { l1, l2, l3 };
    setType(newType);
    const remembered = lastCategoryByType.current[newType];
    if (remembered) {
      setL1(remembered.l1); setL2(remembered.l2); setL3(remembered.l3);
      return;
    }
    if (newType === 'income') {
      setL1(L1Category.INCOME); setL2(''); setL3('');
    } else if (l1 === L1Category.INCOME) {
      setL1(L1Category.VARIABLE); setL2(''); setL3('');
    }
  };

  const handleAddTag = () => {
      if (!newL2Val.trim()) return;
      const tag = newL2Val.trim();
      
      setSessionTags(prev => ({
          ...prev,
          [l1]: [...(prev[l1] || []), tag]
      }));
      
      handleL2Change(tag); // Use wrapper logic
      
      setIsAddingL2(false);
      setNewL2Val("");
  };

  const handleDeleteTag = (tagName: string, e: React.MouseEvent) => {
      e.stopPropagation();
      
      // Check if used
      const usedCount = allTransactions.filter(t => t.category.l1 === l1 && t.category.l2 === tagName).length;
      
      if (usedCount === 0) {
          // Just remove from session tags if present, UI update
          setSessionTags(prev => ({
              ...prev,
              [l1]: (prev[l1] || []).filter(t => t !== tagName)
          }));
          // If it was selected, reset selection
          if (l2 === tagName) setL2(STANDARD_CATEGORIES[l1][0]);
          return;
      }

      // Ask user
      if (window.confirm(`標籤「${tagName}」目前有 ${usedCount} 筆相關紀錄。\n\n按「確定」將刪除此標籤 (紀錄將歸類為預設分類)。\n按「取消」保留。`)) {
          if (onTagAction) {
              onTagAction('delete', l1, tagName);
              if (l2 === tagName) setL2(STANDARD_CATEGORIES[l1][0]);
          }
      }
  };

  const handleSave = () => {
    // Reset Errors
    setErrors({});
    setShowErrorToast(false);

    const newErrors: Record<string, boolean> = {};
    let hasError = false;

    // Strict Validation
    if (!merchant.trim()) { newErrors.merchant = true; hasError = true; }
    if (!date) { newErrors.date = true; hasError = true; }
    if (!amount && amount !== 0) { newErrors.amount = true; hasError = true; }
    if (amount === 0 && !isNew) {
        // If editing an existing transaction, 0 is likely an error unless intended.
        // For now, allow 0 if user insists, but check for empty/NaN
    }
    // L3 is NOW Optional (Requirement 2)
    // if (!l3 || !l3.trim()) { newErrors.l3 = true; hasError = true; }
    // 次分類必填：切換支出/收入後次分類會清空要自己選（不再默默預設成薪資收入），沒選就擋下來
    // （分裝模式是每個品項各自選分類，由 splitError 檢查，這裡不擋）
    if (!splitMode && (!l2 || !l2.trim())) { newErrors.l2 = true; hasError = true; }

    if (hasError) {
        setErrors(newErrors);
        setShowErrorToast(true);
        // 手機版分4步驟，跳回第一個有錯的欄位所在那一步，不然提示看得到、欄位卻被藏起來
        if (isNew) setCurrentStep(newErrors.date || newErrors.merchant ? 1 : newErrors.amount ? 2 : 3);
        if (newErrors.l2) setIsCategoryExpanded(true);

        // Auto Scroll to first error
        if (newErrors.date && dateRef.current) dateRef.current.focus();
        else if (newErrors.amount && amountRef.current) amountRef.current.focus();
        else if (newErrors.merchant && merchantRef.current) merchantRef.current.focus();
        
        return;
    }

    // 2026-08-13：編輯既有交易(不是新增)存檔前要二次確認——Ivy要求整個app的修改/刪除
    // 都要有二次確認，不能等她發現某個功能沒做才補。用window.confirm是刻意的：原生
    // 對話框不在畫面上跟原本的按鈕同一個位置，不會被連續點擊誤觸過去。
    if (splitError) {
        alert(`分裝還沒填完整：\n${splitError}`);
        return;
    }

    if (!isNew && !window.confirm(`確定要儲存對「${merchant || '這筆交易'}」的修改嗎？`)) return;

    // 當場儲值：選了電子錢包/儲值卡帳戶+勾了「有儲值」+填了金額跟來源帳戶，
    // 額外產生一筆帳戶互轉交易，把儲值本身也記錄下來(跟悠遊卡/MyCard儲值的既有處理方式一致)。
    const additionalTransfer: Transaction | undefined = (isWalletAccount && showTopUp && topUpAmount && topUpAmount > 0 && topUpFromAccountId)
      ? {
          id: uuidv4(),
          date,
          merchant: `帳戶互轉：${accounts.find(a => a.id === topUpFromAccountId)?.name || ''} → ${selectedAccount?.name || ''}`,
          originalText: 'Manual Top-up',
          amount: topUpAmount,
          type: 'transfer',
          fromAccountId: topUpFromAccountId,
          toAccountId: accountId,
          category: { l1: L1Category.VARIABLE, l2: '轉帳', l3: '' },
          confidence: 1.0,
          isVerified: true,
          isSplit: false,
        }
      : undefined;

    // 快速結清（見上面quickSettled狀態的說明）：特殊性質有標記、還沒被完整版「這碗跟誰分」
    // 設過自訂分帳資料、而且這次真的勾了已結清，才自動組出整筆金額的分帳明細+結清交易。
    const finalAmount = parseFloat(amount.toString());
    const quickSources = [quickSettleSource()];
    const quickDraft = resolveSettlement(quickSources, quickSettlement, allTransactions, accounts, quickSettleDate);
    const canQuickSettle = specialTagType !== 'none' && !hasCustomSharedExpense && !settlesAdvance;
    const quickSettlementResult = canQuickSettle && quickSettled ? buildSettlementTransactions(quickSources, quickDraft) : undefined;
    const quickSettleExpense: SharedExpense | undefined = canQuickSettle && (quickSettled || directionTouched)
      ? {
          id: uuidv4(),
          transactionId: transaction.id,
          totalAmount: finalAmount,
          myShare: 0,
          participants: [{
            id: uuidv4(),
            name: quickSources[0].name,
            owedAmount: finalAmount,
            direction: quickSettleDirection,
            settled: false,
            ...(quickSettlementResult ? settledFields(quickDraft, quickSettlementResult.idByKey[transaction.id], allTransactions) : {}),
          }],
        }
      : undefined;

    const namedItems = items.filter(it => it.name.trim()).map(it => ({ ...it, name: it.name.trim() }));
    const savedTx: Transaction = {
      ...transaction,
      date,
      amount: finalAmount,
      merchant,
      // 不是分裝時，品項不帶分類（splitCategory只在分裝時有意義）
      items: namedItems.length > 0 ? namedItems.map(({ splitCategory, ...rest }) => rest) : undefined,
      note: note.trim() || undefined,
      type,
      accountId: accountId || undefined,
      paymentChannel: paymentChannel.trim() || undefined,
      grossAmount: showBreakdown ? grossAmount : undefined,
      discounts: showBreakdown ? discounts.filter(d => d.label.trim() || d.amount) : undefined,
      specialTag: specialTagType !== 'none'
        ? { type: specialTagType, counterparty: specialTagCounterparty.trim() || undefined, note: specialTagNote.trim() || undefined }
        : undefined,
      category: {
        l1,
        l2,
        l3: l3 || '' // Allow empty
      },
      isSplit: false,
      parentId: undefined,
    };

    // 分裝：照每個品項的分類直接拆好（同分類併成一筆，折扣按指定品項/比例算進去），
    // 沒有主項目。原本是分裝群組、這次把分裝關掉的話，就合併回一筆，舊的子交易移除。
    let splitResult: EditSaveOptions['splitResult'];
    if (splitMode || splitGroup) {
      const groupIds = (splitGroup || []).map(t => t.id);
      const children = splitMode
        ? buildSplitChildren(
            savedTx,
            namedItems,
            showBreakdown ? discounts.filter(d => d.label.trim() || d.amount) : [],
            { l1, l2, l3: l3 || '' },
            splitGroup?.[0]?.parentId || transaction.id,
            groupIds,
          )
        : [savedTx];
      const keepIds = new Set(children.map(c => c.id));
      splitResult = { children, removedIds: groupIds.filter(id => !keepIds.has(id)) };
    }

    onSave(splitResult ? splitResult.children[0] : savedTx, {
      splitResult,
      additionalTransfer,
      pendingSharedExpense: pendingSharedExpense || quickSettleExpense,
      pendingAdditionalSettlements: pendingAdditionalSettlements.length > 0
        ? pendingAdditionalSettlements
        : quickSettlementResult?.transactions,
    });
    onClose();
  };

  return (
    <>
    <div className="fixed inset-0 bg-slate-900/30 backdrop-blur-sm flex items-center justify-center z-50 p-4 animate-in fade-in duration-200">
      <div className="bg-[#FFFBF5] rounded-[40px] shadow-2xl max-w-lg w-full flex flex-col border-4 border-white max-h-[90vh] overflow-hidden relative">

        {/* Error Toast */}
        {showErrorToast && (
            <div className="absolute top-20 left-1/2 -translate-x-1/2 bg-rose-500 text-white px-6 py-3 rounded-full shadow-lg z-50 flex items-center gap-2 animate-in slide-in-from-top-4 fade-in duration-300 w-max max-w-[90%]">
                <AlertCircle className="w-5 h-5 shrink-0" />
                <span className="text-sm font-bold">請填寫：{Object.keys(errors).map(k => k === 'merchant' ? '商家名稱' : k === 'amount' ? '金額' : k === 'l2' ? '分類' : '日期').join('、')}</span>
            </div>
        )}

        {/* Header */}
        <div className="p-8 border-b border-amber-100 flex justify-between items-center bg-white/50 rounded-t-[36px]">
          <h3 className="text-xl font-extrabold text-slate-700 flex items-center gap-3">
              <div className={`p-2.5 rounded-2xl ${isNew ? 'bg-emerald-100 text-emerald-500' : 'bg-amber-100 text-amber-500'}`}>
                  {isNew ? <Plus className="w-5 h-5" /> : <Pencil className="w-5 h-5" />}
              </div>
              {isNew ? '新增交易' : '編輯明細'}
          </h3>
          <button onClick={onClose} className="p-2 hover:bg-slate-100 rounded-full transition">
            <X className="w-6 h-6 text-slate-400" />
          </button>
        </div>

        {/* 手機版新增交易分4步驟的進度點：只在新增+手機版顯示，編輯/桌機版不受影響 */}
        {isNew && (
          <div className="flex items-center justify-center gap-2 pt-4 md:hidden">
            {[1, 2, 3, 4].map(step => (
              <div key={step} className={`h-1.5 rounded-full transition-all ${step === currentStep ? 'w-8 bg-amber-400' : 'w-4 bg-slate-200'}`} />
            ))}
          </div>
        )}

        {/* Body */}
        <div className="p-8 space-y-6 overflow-y-auto scrollbar-thin scrollbar-thumb-amber-200">

          {/* STEP 1：日期／店家／支出收入／付款通道／帳戶（如有過往相似紀錄，自動推薦） */}
          <div className={`${isNew && currentStep !== 1 ? 'hidden' : ''} md:block space-y-6`}>
            {/* 上傳收據照片自動辨識（2026-07-26新功能，2026-08-06移到最前面）：拍收據照片，
                AI讀出商家名稱/每項名稱/單價/數量+折扣。商家名稱抓得到就直接帶入下面的商家欄位
                （還沒手動填過才帶），品項則準備「詳細版」跟「合併版」讓Ivy自己選要套用哪個——
                故意放在所有欄位最前面，先掃收據常常就不用再手打商家名稱了。 */}
            <div className="pt-1">
              <input type="file" accept="image/*" ref={receiptFileInputRef} onChange={handleReceiptFileChange} className="hidden" />
              <button
                type="button"
                onClick={() => receiptFileInputRef.current?.click()}
                disabled={receiptAnalyzing}
                className="w-full flex items-center justify-center gap-1.5 py-2.5 bg-sky-50 hover:bg-sky-100 text-sky-500 rounded-xl text-xs font-bold transition disabled:opacity-50"
              >
                <Receipt className="w-3.5 h-3.5" /> 上傳收據照片自動辨識
              </button>

              {receiptAnalyzing && (
                <div className="mt-2 p-3 bg-sky-50/50 border border-sky-100 rounded-xl flex items-center gap-2 text-xs font-bold text-sky-500 animate-in slide-in-from-top-1">
                  <Loader2 className="w-4 h-4 animate-spin" /> 正在讀收據內容...
                </div>
              )}

              {receiptError && (
                <div className="mt-2 p-3 bg-rose-50 border border-rose-100 rounded-xl space-y-1 animate-in slide-in-from-top-1">
                  <p className="text-xs font-bold text-rose-500">{receiptError}</p>
                  <button type="button" onClick={() => { setReceiptError(null); receiptFileInputRef.current?.click(); }} className="text-[10px] font-bold text-rose-600 underline">重新上傳</button>
                </div>
              )}

              {receiptResult && !receiptPendingAction && (
                <div className="mt-2 grid sm:grid-cols-2 gap-2 animate-in slide-in-from-top-1">
                  <div className="p-3 bg-white border border-sky-200 rounded-xl space-y-2">
                    <p className="text-[10px] font-bold text-sky-500 uppercase">詳細版（逐項列出）</p>
                    <ul className="text-xs text-slate-600 space-y-0.5 max-h-28 overflow-y-auto">
                      {receiptResult.items.map((it, i) => (
                        <li key={i} className="flex justify-between gap-2">
                          <span className="truncate">{it.name} ×{it.quantity}</span>
                          <span className="shrink-0 font-bold">${getItemAmount(it).toFixed(0)}</span>
                        </li>
                      ))}
                    </ul>
                    {receiptResult.discounts.length > 0 && (
                      <p className="text-[10px] text-emerald-500">折扣：{receiptResult.discounts.map(d => `${d.label} -$${d.amount}`).join('、')}</p>
                    )}
                    <button type="button" onClick={() => applyReceiptVersion('detailed')} className="w-full py-1.5 bg-sky-500 text-white text-xs font-bold rounded-lg hover:bg-sky-600">套用這個版本</button>
                  </div>
                  <div className="p-3 bg-white border border-amber-200 rounded-xl space-y-2">
                    <p className="text-[10px] font-bold text-amber-500 uppercase">合併版（一行帶過）</p>
                    <p className="text-xs text-slate-600">{receiptResult.mergedName || '（辨識不出合併描述）'}</p>
                    <p className="text-xs font-bold text-amber-600">${receiptResult.items.reduce((sum, it) => sum + getItemAmount(it), 0).toFixed(0)}</p>
                    {receiptResult.discounts.length > 0 && (
                      <p className="text-[10px] text-emerald-500">折扣：{receiptResult.discounts.map(d => `${d.label} -$${d.amount}`).join('、')}</p>
                    )}
                    <button type="button" onClick={() => applyReceiptVersion('merged')} className="w-full py-1.5 bg-amber-400 text-white text-xs font-bold rounded-lg hover:bg-amber-500">套用這個版本</button>
                  </div>
                </div>
              )}

              {receiptResult && receiptPendingAction && (
                <div className="mt-2 p-3 bg-white border border-slate-200 rounded-xl space-y-2 animate-in slide-in-from-top-1">
                  <p className="text-xs font-bold text-slate-500">目前已經有品項了，這次辨識的內容要：</p>
                  <div className="flex gap-2">
                    <button type="button" onClick={() => commitReceiptItems(receiptPendingAction, 'replace')} className="flex-1 py-1.5 bg-rose-100 text-rose-600 text-xs font-bold rounded-lg hover:bg-rose-200">取代目前品項</button>
                    <button type="button" onClick={() => commitReceiptItems(receiptPendingAction, 'append')} className="flex-1 py-1.5 bg-slate-100 text-slate-600 text-xs font-bold rounded-lg hover:bg-slate-200">加到後面</button>
                  </div>
                  <button type="button" onClick={() => setReceiptPendingAction(null)} className="text-[10px] text-slate-400 underline">取消，回去看兩個版本</button>
                </div>
              )}
            </div>

            <div className="space-y-2">
              <label className="text-xs font-bold text-slate-400 uppercase tracking-wider flex items-center gap-1 ml-1">
                 日期
              </label>
              {/* 2026-10-19 Ivy：複製半年前的紀錄時，日期要一路往回選很麻煩——加「今天／昨天」一鍵帶入（用本地時區，不用toISOString的UTC日期） */}
              <div className="flex gap-2 items-stretch">
                <input
                   ref={dateRef}
                   type="date"
                   value={date}
                   onChange={e => setDate(e.target.value)}
                   className={`flex-1 min-w-0 p-4 bg-white border rounded-2xl font-bold text-slate-700 transition outline-none shadow-sm ${errors.date ? 'border-rose-400 ring-2 ring-rose-100' : 'border-slate-200 focus:border-amber-300 focus:ring-4 focus:ring-amber-50'}`}
                />
                {[{ label: '今天', offset: 0 }, { label: '昨天', offset: -1 }].map(({ label, offset }) => {
                  const d = new Date(); d.setDate(d.getDate() + offset);
                  const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
                  return (
                    <button
                      key={label}
                      type="button"
                      onClick={() => setDate(ymd)}
                      className={`px-3 rounded-2xl text-xs font-bold border transition shrink-0 ${date === ymd ? 'bg-amber-400 text-white border-amber-400' : 'bg-white text-slate-500 border-slate-200 hover:border-amber-300'}`}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Merchant Field with Autocomplete：選好商家後，失焦會自動推薦帳戶/付款通道/分類 */}
            <div className="space-y-2 relative">
              <label className="text-xs font-bold text-slate-400 uppercase tracking-wider flex items-center gap-1 ml-1">
                <Store className="w-3 h-3" /> 商家名稱
              </label>
              <input
                ref={merchantRef}
                type="text"
                list="merchant-suggestions"
                value={merchant}
                onChange={(e) => setMerchant(e.target.value)}
                onBlur={handleMerchantBlur}
                className={`w-full p-4 bg-white border rounded-2xl font-bold text-slate-700 transition outline-none shadow-sm ${errors.merchant ? 'border-rose-400 ring-2 ring-rose-100' : 'border-slate-200 focus:border-amber-300 focus:ring-4 focus:ring-amber-50'}`}
                placeholder="輸入或選擇商家..."
              />
              <datalist id="merchant-suggestions">
                 {merchantSuggestions.map((name, idx) => (
                     <option key={idx} value={name} />
                 ))}
              </datalist>
            </div>

            {/* Type Selector */}
            <div className="flex p-1.5 bg-white rounded-2xl border border-slate-100">
              <button
                onClick={() => handleTypeChange('expense')}
                className={`flex-1 py-3 rounded-xl font-bold text-sm flex items-center justify-center gap-2 transition-all ${type === 'expense' ? 'bg-rose-50 text-rose-500 shadow-sm' : 'text-slate-400 hover:text-slate-500'}`}
              >
                  <ArrowDownCircle className="w-4 h-4" /> 支出
              </button>
              <button
                onClick={() => handleTypeChange('income')}
                className={`flex-1 py-3 rounded-xl font-bold text-sm flex items-center justify-center gap-2 transition-all ${type === 'income' ? 'bg-emerald-50 text-emerald-500 shadow-sm' : 'text-slate-400 hover:text-slate-500'}`}
              >
                  <ArrowUpCircle className="w-4 h-4" /> 收入
              </button>
            </div>

            {/* 付款通道跟帳戶各自獨立：還沒手動選過帳戶時，選通道會依歷史帶出常用帳戶；
                手動選過帳戶之後，換通道不會再動帳戶，換帳戶也不會清空通道。 */}
            {accounts.length > 0 && (
              <div className="flex gap-2">
                <div className="flex-1 flex flex-col gap-1.5">
                  <div className="relative">
                    <CreditCard className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-300 pointer-events-none" />
                    <input
                      type="text"
                      value={paymentChannel}
                      onChange={e => handlePaymentChannelChange(e.target.value)}
                      placeholder="付款通道(選填，如VISA)"
                      className="w-full pl-9 pr-3 py-2.5 rounded-xl text-xs font-bold bg-white border border-slate-100 text-slate-600 outline-none focus:border-amber-300 placeholder:font-normal placeholder:text-slate-300"
                    />
                  </div>
                  {paymentChannelSuggestions.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {paymentChannelSuggestions.map(c => (
                        <button
                          key={c}
                          type="button"
                          onClick={() => handlePaymentChannelChange(paymentChannel === c ? '' : c)}
                          className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition ${paymentChannel === c ? 'bg-amber-400 text-white' : 'bg-slate-100 text-slate-500 hover:bg-amber-50 hover:text-amber-600'}`}
                        >
                          {c}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <div className="relative flex-1">
                  <Wallet className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-300 pointer-events-none" />
                  <select
                    value={accountId}
                    onChange={e => handleAccountChange(e.target.value)}
                    className="w-full pl-9 pr-4 py-2.5 rounded-xl text-xs font-bold bg-white border border-slate-100 text-slate-600 outline-none focus:border-amber-300"
                  >
                    {accounts.filter(a => !a.isArchived).map(a => (
                      <option key={a.id} value={a.id}>{a.name}</option>
                    ))}
                  </select>
                </div>
              </div>
            )}

            {/* 電子錢包/儲值卡帳戶：顯示目前餘額(夠不夠付這筆)，並可以順便勾選「這筆有儲值」，
                儲存時會另外產生一筆帳戶互轉，記錄儲值的來源跟金額。 */}
            {isWalletAccount && type === 'expense' && (
              <div className="p-4 bg-sky-50/50 border border-sky-100 rounded-2xl space-y-3 animate-in slide-in-from-top-2">
                <div className="flex items-center justify-between text-sm">
                  <span className="font-bold text-sky-600 flex items-center gap-1"><Wallet className="w-4 h-4" /> {selectedAccount?.name} 目前餘額</span>
                  <span className={`font-extrabold ${walletBalance < amount ? 'text-rose-500' : 'text-sky-600'}`}>${walletBalance.toFixed(0)}</span>
                </div>
                {walletBalance < amount && (
                  <p className="text-xs font-bold text-rose-500">餘額可能不夠付這筆（差 ${(amount - walletBalance).toFixed(0)}），要不要順便儲值？</p>
                )}
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs font-bold text-slate-500 flex items-center gap-1"><Zap className="w-3.5 h-3.5" /> 這筆當下有順便儲值嗎？</span>
                  <button
                    type="button"
                    onClick={() => setShowTopUp(v => !v)}
                    className={`px-4 py-2 rounded-xl text-xs font-bold transition ${showTopUp ? 'bg-sky-500 text-white' : 'bg-white text-slate-400 border border-slate-200'}`}
                  >
                    {showTopUp ? '有儲值' : '沒有儲值'}
                  </button>
                </div>
                {showTopUp && (
                  <div className="grid grid-cols-2 gap-2 pt-2 border-t border-sky-100 animate-in slide-in-from-top-1">
                    <div>
                      <label className="text-[9px] font-bold text-sky-500 uppercase block mb-1">儲值金額(可打算式)</label>
                      <CalcInput value={topUpAmount} onCommit={n => setTopUpAmount(n)} className="w-full p-2.5 bg-white border border-sky-200 rounded-lg text-sm font-bold outline-none focus:border-sky-300" />
                    </div>
                    <div>
                      <label className="text-[9px] font-bold text-sky-500 uppercase block mb-1">從哪個帳戶儲值</label>
                      <select
                        value={topUpFromAccountId}
                        onChange={e => setTopUpFromAccountId(e.target.value)}
                        className="w-full p-2.5 bg-white border border-sky-200 rounded-lg text-sm font-bold outline-none focus:border-sky-300"
                      >
                        <option value="">請選擇</option>
                        {accounts.filter(a => !a.isArchived && a.id !== accountId).map(a => (
                          <option key={a.id} value={a.id}>{a.name}</option>
                        ))}
                      </select>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* STEP 2：性質／品項／金額（所有計算） */}
          <div className={`${isNew && currentStep !== 2 ? 'hidden' : ''} md:block space-y-6`}>
            {/* Special Tag：代購／工作代墊。輕量標記＋顯示用，不做完整分帳計算 */}
            <div className="space-y-2">
              <label className="text-xs font-bold text-slate-400 uppercase tracking-wider flex items-center gap-1 ml-1">
                <UserCheck className="w-3 h-3" /> 特殊性質（選填）
              </label>
              <div className="flex p-1.5 bg-white rounded-2xl border border-slate-100">
                {([
                  { key: 'none', label: '一般' },
                  { key: 'proxy_purchase', label: '代購' },
                  { key: 'work_advance', label: '工作代墊' },
                  { key: 'personal_loan', label: '借貸' },
                ] as const).map(opt => (
                  <button
                    key={opt.key}
                    type="button"
                    onClick={() => setSpecialTagType(opt.key)}
                    className={`flex-1 py-2.5 rounded-xl font-bold text-xs transition-all ${specialTagType === opt.key ? 'bg-purple-50 text-purple-600 shadow-sm' : 'text-slate-400 hover:text-slate-500'}`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              {specialTagType !== 'none' && (
                <div className="p-4 bg-white rounded-2xl border border-slate-100 space-y-2 animate-in slide-in-from-top-2">
                  <input
                    type="text"
                    value={specialTagCounterparty}
                    onChange={(e) => setSpecialTagCounterparty(e.target.value)}
                    placeholder={specialTagType === 'proxy_purchase' ? '代購人是誰？（不重要可以不填）' : specialTagType === 'work_advance' ? '之後要跟誰報帳？' : '借給誰／跟誰借的？'}
                    className="w-full p-3 bg-[#FFFBF5] border border-slate-200 rounded-xl text-sm font-bold text-slate-700 outline-none focus:border-purple-300"
                  />
                  <input
                    type="text"
                    value={specialTagNote}
                    onChange={(e) => setSpecialTagNote(e.target.value)}
                    placeholder="額外說明（選填，例如：已打統編、0313批次）"
                    className="w-full p-3 bg-[#FFFBF5] border border-slate-200 rounded-xl text-sm font-bold text-slate-700 outline-none focus:border-purple-300"
                  />
                  {/* 速風達代購計算：Ivy的心智模型是「代購人填速風達就該出現」，所以入口放在這裡，
                      只有代購人或商家名稱是速風達才顯示（其他代購人例如團購主的算法不一樣，不適用）。
                      套用結果寫進下方「喵喵購物清單」。 */}
                  {isSufengda && (
                    <div className="space-y-2">
                      <button
                        type="button"
                        onClick={() => { setSufengdaOpen(v => !v); setSufengdaApplied(false); }}
                        className={`w-full text-xs font-bold px-3 py-2 rounded-xl transition ${sufengdaOpen ? 'bg-violet-100 text-violet-600' : 'bg-violet-50 text-violet-500 hover:bg-violet-100'}`}
                      >
                        {sufengdaOpen ? '收合速風達代購計算' : '🧮 速風達代購計算：填人民幣＋匯率，自動算手續費'}
                      </button>
                      {sufengdaOpen && (
                        <SufengdaCalculator initialItems={items} onApply={applySufengda} onClose={() => setSufengdaOpen(false)} />
                      )}
                      {sufengdaApplied && !sufengdaOpen && (
                        <p className="text-[11px] font-bold text-emerald-600">✓ 已套用到下方「喵喵購物清單」，實付金額也一起更新了</p>
                      )}
                    </div>
                  )}
                  {/* 分攤明細(規格書階段7)要連結真實的transactionId，新增中的交易在client端
                      其實已經有uuidv4先產生好的id(見App.tsx的handleAddTransaction)，只是
                      還沒真的存進資料庫。2026-08-21改成新增中也能直接設定：這裡開的是本地的
                      SharedExpenseModal(見下方showLocalSharedExpenseModal那段)，存的結果先
                      放在pendingSharedExpense，等這筆交易本身真的存檔時才一起送出，不會提早
                      違反shared_expenses.transaction_id的外鍵限制。已存在的交易(!isNew)則
                      維持原本作法，直接交給App.tsx的onManageSharedExpense即時寫入資料庫。

                      2026-09-14新增：hasCustomSharedExpense為false時（還沒用過完整版設過
                      多人/部分金額分帳），改顯示下面的「快速結清」——Ivy反應完整版對「整筆
                      金額、單一對象、當下就結清」這種最常見情況太不直覺，這裡直接勾已結清、
                      選結清方式，存檔時就會自動組出分帳明細+結清交易，不用跳去另一個畫面。 */}
                  {(isNew || onManageSharedExpense) && hasCustomSharedExpense && (
                    <button
                      type="button"
                      onClick={() => isNew ? setShowLocalSharedExpenseModal(true) : onManageSharedExpense!(transaction)}
                      className="w-full flex items-center justify-center gap-1.5 py-2.5 bg-purple-50 hover:bg-purple-100 text-purple-500 rounded-xl text-xs font-bold transition"
                    >
                      <Users className="w-3.5 h-3.5" />
                      編輯這碗跟誰分
                    </button>
                  )}
                  {settlesAdvance && <p className="text-[11px] font-bold text-slate-400">這筆是代墊款的結清紀錄，已經連到原始那筆。</p>}
                  {!hasCustomSharedExpense && !settlesAdvance && (
                    <div className="pt-1 space-y-2">
                      {/* 2026-09-14修正：方向一律顯示可切換，不只借貸——代購/工作代墊的
                          預設方向猜測不一定對(Ivy就抓到代購的預設猜反了)，讓使用者隨時
                          能自己改，比鎖死猜錯的方向安全。 */}
                      <div className="flex p-1 bg-[#FFFBF5] rounded-xl border border-slate-100">
                        {([
                          { key: 'they_owe_me', label: '對方欠我' },
                          { key: 'i_owe_them', label: '我欠對方' },
                        ] as const).map(opt => (
                          <button
                            key={opt.key}
                            type="button"
                            onClick={() => { setQuickSettleDirection(opt.key); setDirectionTouched(true); }}
                            className={`flex-1 py-1.5 rounded-lg font-bold text-xs transition-all ${quickSettleDirection === opt.key ? 'bg-white text-purple-600 shadow-sm' : 'text-slate-400'}`}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                      <label className="flex items-center gap-2 text-xs font-bold text-slate-500 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={quickSettled}
                          onChange={(e) => setQuickSettled(e.target.checked)}
                          className="w-4 h-4 accent-purple-500"
                        />
                        已結清（整筆 ${formatMoney(parseFloat(amount.toString()) || 0)} 都已經清了）
                      </label>
                      {quickSettled && (
                        <div className="pl-3 animate-in slide-in-from-top-1 border-l-2 border-purple-100">
                          <SettlementFields sources={[quickSettleSource()]} overrides={quickSettlement} onChange={setQuickSettlement} transactions={allTransactions} accounts={accounts} linkedIds={linkedSettlementIds} defaultDate={quickSettleDate} />
                        </div>
                      )}
                      {!quickSettled && (specialTagType !== 'proxy_purchase' || directionTouched) && (
                        <p className="text-[11px] text-slate-400">還沒結清的話不用勾，存檔後會列在「代墊款」，收到錢再去那裡結清。</p>
                      )}
                      {(isNew || onManageSharedExpense) && (
                        <button
                          type="button"
                          onClick={() => isNew ? setShowLocalSharedExpenseModal(true) : onManageSharedExpense!(transaction)}
                          className="text-[11px] text-purple-400 hover:text-purple-500 underline underline-offset-2 transition"
                        >
                          需要拆成好幾人分攤，或只有部分金額算代墊？改用完整版本
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Items Field：這筆買了什麼，無論一項還是多項都填在這裡（跟「分裝盤」不是同一件事，
                分裝時每個品項會各自選分類，見下面分類那一步） */}
            <div className="space-y-2">
              <label className="text-xs font-bold text-slate-400 uppercase tracking-wider flex items-center gap-1 ml-1">
                <ShoppingBag className="w-3 h-3" /> 喵喵購物清單（選填，這筆買了什麼）
              </label>
              <p className="text-[10px] text-slate-300 ml-1 -mt-1">每樣東西填一個品項＋單價；如果品項屬於不同類別（例如吐司=餐飲、積木=娛樂），到「分類」那一步選「分裝」，每個品項各自選分類</p>
              <button
                type="button"
                onClick={() => setFxAllocEnabled(v => !v)}
                className={`text-[10px] font-bold px-2 py-1 rounded-lg ml-1 ${fxAllocEnabled ? 'bg-emerald-100 text-emerald-600' : 'text-slate-400 hover:bg-slate-100'}`}
              >
                {fxAllocEnabled ? '收合「多品項外幣單反推分配」' : '多品項外幣發票？點我用實際扣款台幣金額自動分配到各品項'}
              </button>
              {fxAllocEnabled && (
                <div className="p-3 bg-emerald-50/50 border border-emerald-100 rounded-xl space-y-2 animate-in slide-in-from-top-1">
                  <p className="text-[10px] text-emerald-600">
                    信用卡實際換匯的匯率/手續費是銀行黑箱算的，不用猜銀行公式——直接填「這筆信用卡實際扣了多少台幣」
                    （帳單上的數字），再到下面每個品項展開「填單價」填「原幣金額」（發票上的手續費也可以當一個品項填），
                    工具會自動反推出實際匯率，按每個品項的原幣比例分配台幣單價，加總起來一定剛好等於實際扣款金額，
                    不用猜銀行的換算順序。
                  </p>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="min-w-0">
                      <label className="text-[9px] font-bold text-emerald-600 uppercase block mb-1">幣別/說明（選填）</label>
                      <input type="text" value={fxAllocLabel} onChange={e => setFxAllocLabel(e.target.value)} placeholder="例如：泰銖" className="w-full p-2 bg-white border border-emerald-200 rounded-lg text-sm font-bold outline-none focus:border-emerald-300" />
                    </div>
                    <div className="min-w-0">
                      <label className="text-[9px] font-bold text-emerald-600 uppercase block mb-1">實際扣款台幣金額</label>
                      <input type="number" value={fxAllocActualTwd} onChange={e => setFxAllocActualTwd(e.target.value)} onFocus={e => e.target.select()} placeholder="例如：1026" className="w-full p-2 bg-white border border-emerald-200 rounded-lg text-sm font-bold outline-none focus:border-emerald-300" />
                    </div>
                  </div>
                  {fxAllocSummary && (
                    <p className="text-[10px] text-emerald-500">原幣總額 {formatMoney(fxAllocSummary.originalTotal)} → 隱含匯率 {fxAllocSummary.impliedRate.toFixed(4)}</p>
                  )}
                  <p className="text-[10px] text-emerald-400">↓ 到下面每個品項點「填單價」展開，會多一個「原幣金額」欄位可以填</p>
                </div>
              )}
              <div className="space-y-2">
                {items.map((it, idx) => {
                  const isExpanded = expandedItemIdx.has(idx);
                  const isCombo = !!it.subItems?.length;
                  const isSubItemsExpanded = expandedSubItemsIdx.has(idx);
                  const subtotal = getItemAmount(it);
                  return (
                    <div key={idx} className={`p-3 bg-white border rounded-xl space-y-2 ${isCombo ? 'border-indigo-200' : 'border-slate-200'}`}>
                      <div className="flex flex-wrap gap-2 items-center">
                        {/* 打包成套餐用的複選框：只有2個以上品項時才顯示，避免只有1個品項時憑空多一個沒用的勾選框 */}
                        {items.length >= 2 && (
                          <input
                            type="checkbox"
                            checked={selectedForBundle.has(idx)}
                            onChange={() => toggleBundleSelect(idx)}
                            title="勾選後可以打包成套餐，或併成某個品項的加料"
                            className="w-4 h-4 shrink-0 accent-indigo-500"
                          />
                        )}
                        {isCombo && <Layers className="w-3.5 h-3.5 text-indigo-400 shrink-0" />}
                        <input
                          type="text"
                          value={it.name}
                          onChange={(e) => updateItemField(idx, 'name', e.target.value)}
                          placeholder={isCombo ? '主品項或套餐名，例如：珍珠奶茶' : '例如：吉拿棒'}
                          className="flex-1 min-w-[100px] p-2 bg-transparent text-sm font-bold text-slate-700 outline-none"
                        />
                        <div className="flex items-center gap-2 shrink-0">
                          {subtotal > 0 && <span className="text-xs font-bold text-amber-500 whitespace-nowrap">${formatMoney(subtotal)}</span>}
                          <button type="button" onClick={() => toggleItemExpanded(idx)} className={`text-[10px] font-bold px-2 py-1 rounded-lg whitespace-nowrap ${isExpanded ? 'bg-amber-100 text-amber-600' : 'text-slate-400 hover:bg-slate-100'}`}>
                            {isExpanded ? '收合單價' : '填單價'}
                          </button>
                          <button type="button" onClick={() => isCombo ? toggleSubItemsExpanded(idx) : addSubItemRow(idx)} className={`text-[10px] font-bold px-2 py-1 rounded-lg whitespace-nowrap ${isSubItemsExpanded ? 'bg-indigo-100 text-indigo-600' : 'text-slate-400 hover:bg-slate-100'}`}>
                            {isCombo ? `加料/內含(${it.subItems!.length})` : '＋加料/內含'}
                          </button>
                          <button type="button" onClick={() => removeItemRow(idx)} className="p-1 text-slate-300 hover:text-rose-400 transition shrink-0"><Trash2 className="w-4 h-4" /></button>
                        </div>
                      </div>
                      {isExpanded && (
                        <div className="pt-2 border-t border-slate-100 animate-in slide-in-from-top-1 space-y-2">
                          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                            <div className="min-w-0">
                              <label className="text-[9px] font-bold text-slate-400 uppercase block mb-1">單價(台幣，可打算式){fxAllocEnabled && (fxAllocAmounts[idx] ?? '').trim() !== '' ? '・已自動反推分配' : ''}</label>
                              <CalcInput
                                value={it.unitPrice}
                                onCommit={n => updateItemField(idx, 'unitPrice', String(n))}
                                placeholder={isCombo ? '不含加料；套餐留空' : undefined}
                                readOnly={fxAllocEnabled && (fxAllocAmounts[idx] ?? '').trim() !== ''}
                                className={`w-full p-2 border rounded-lg text-sm font-bold outline-none ${fxAllocEnabled && (fxAllocAmounts[idx] ?? '').trim() !== '' ? 'bg-slate-50 text-slate-400 border-slate-200' : 'bg-[#FFFBF5] border-slate-200 focus:border-amber-300'}`}
                              />
                            </div>
                            <div className="min-w-0">
                              <label className="text-[9px] font-bold text-slate-400 uppercase block mb-1">{isCombo ? '數量（連加料一起×）' : '數量'}</label>
                              <CalcInput value={it.quantity} onCommit={n => updateItemField(idx, 'quantity', String(n))} placeholder="1" className="w-full p-2 bg-[#FFFBF5] border border-slate-200 rounded-lg text-sm font-bold outline-none focus:border-amber-300" />
                            </div>
                            <div className="min-w-0 col-span-2 sm:col-span-1">
                              <label className="text-[9px] font-bold text-slate-400 uppercase block mb-1">備註</label>
                              <input type="text" value={it.note ?? ''} onChange={(e) => updateItemField(idx, 'note', e.target.value)} placeholder="例如：日幣購入" className="w-full p-2 bg-[#FFFBF5] border border-slate-200 rounded-lg text-sm font-bold outline-none focus:border-amber-300" />
                            </div>
                            {fxAllocEnabled && (
                              <div className="min-w-0 col-span-2 sm:col-span-3">
                                <label className="text-[9px] font-bold text-emerald-600 uppercase block mb-1">這項的原幣金額（單價，未乘數量）</label>
                                <input type="number" value={fxAllocAmounts[idx] ?? ''} onChange={(e) => updateFxAllocAmount(idx, e.target.value)} onFocus={e => e.target.select()} placeholder="例如：990" className="w-full p-2 bg-white border border-emerald-200 rounded-lg text-sm font-bold outline-none focus:border-emerald-300" />
                              </div>
                            )}
                          </div>
                          <button type="button" onClick={() => toggleFxExpanded(idx)} className={`text-[10px] font-bold px-2 py-1 rounded-lg ${fxExpandedIdx.has(idx) ? 'bg-sky-100 text-sky-600' : 'text-slate-400 hover:bg-slate-100'}`}>
                            {fxExpandedIdx.has(idx) ? '收合外幣/代購折扣試算' : '這項是外幣或有代購折扣？點我試算單價'}
                          </button>
                          {fxExpandedIdx.has(idx) && (
                            <div className="grid grid-cols-2 gap-2 p-2 bg-sky-50/50 border border-sky-100 rounded-lg animate-in slide-in-from-top-1">
                              <div className="min-w-0">
                                <label className="text-[9px] font-bold text-sky-500 uppercase block mb-1">原幣金額</label>
                                <input type="number" value={fxInputs[idx]?.amount ?? ''} onChange={(e) => updateFxInput(idx, 'amount', e.target.value)} onFocus={e => e.target.select()} placeholder="例如：1000" className="w-full p-2 bg-white border border-sky-200 rounded-lg text-sm font-bold outline-none focus:border-sky-300" />
                              </div>
                              <div className="min-w-0">
                                <label className="text-[9px] font-bold text-sky-500 uppercase block mb-1">匯率</label>
                                <input type="number" step="0.01" value={fxInputs[idx]?.rate ?? ''} onChange={(e) => updateFxInput(idx, 'rate', e.target.value)} onFocus={e => e.target.select()} placeholder="例如：4.45" className="w-full p-2 bg-white border border-sky-200 rounded-lg text-sm font-bold outline-none focus:border-sky-300" />
                              </div>
                              <div className="min-w-0">
                                <label className="text-[9px] font-bold text-sky-500 uppercase block mb-1">折扣（選填，85折填0.85）</label>
                                <input type="number" step="0.01" value={fxInputs[idx]?.discount ?? ''} onChange={(e) => updateFxInput(idx, 'discount', e.target.value)} onFocus={e => e.target.select()} placeholder="留空=無折扣" className="w-full p-2 bg-white border border-sky-200 rounded-lg text-sm font-bold outline-none focus:border-sky-300" />
                              </div>
                              <div className="min-w-0 flex flex-col">
                                <label className="text-[9px] font-bold text-sky-500 uppercase block mb-1">進位方式</label>
                                <div className="flex-1 flex items-stretch bg-white border border-sky-200 rounded-lg overflow-hidden">
                                  {(['round', 'ceil', 'floor'] as RoundMode[]).map(mode => (
                                    <button
                                      key={mode}
                                      type="button"
                                      onClick={() => updateFxInput(idx, 'roundMode', mode)}
                                      className={`flex-1 min-w-0 px-1 py-2 text-[9px] leading-tight font-bold transition ${(fxInputs[idx]?.roundMode ?? 'round') === mode ? 'bg-sky-500 text-white' : 'text-slate-400 hover:bg-sky-50'}`}
                                    >
                                      {ROUND_LABELS[mode]}
                                    </button>
                                  ))}
                                </div>
                              </div>
                              <p className="col-span-2 text-[10px] text-sky-400">先算「原幣金額×數量×匯率×折扣」的整筆總價，依選的方式進位一次，再換算回單價——不會因為每個單位分別進位而跟總價對不起來。自動算好+寫進備註，不用自己按計算機。</p>
                            </div>
                          )}
                        </div>
                      )}
                      {isSubItemsExpanded && (
                        <div className="pt-2 border-t border-indigo-100 animate-in slide-in-from-top-1 space-y-2 bg-indigo-50/30 -mx-3 -mb-2 px-3 pb-3 rounded-b-xl">
                          <p className="text-[10px] text-indigo-400 leading-relaxed">
                            有標價的會<b>加進</b>這個品項（珍珠奶茶 $50＋珍珠 $10＝$60）；不標價的只是說明（去冰、套餐附的飲料）。
                            套餐沒有單一主品項時，上面名稱填套餐名、單價留空，金額就是這裡的加總。
                          </p>
                          {(it.subItems || []).map((sub, sIdx) => (
                            <div key={sIdx} className="flex flex-wrap items-center gap-2 p-2 bg-white border border-indigo-100 rounded-lg">
                              <input
                                type="text"
                                value={sub.name}
                                onChange={(e) => updateSubItemField(idx, sIdx, 'name', e.target.value)}
                                placeholder="例如：珍珠、去冰、主餐"
                                className="flex-1 min-w-[80px] p-1.5 bg-transparent text-sm font-bold text-slate-700 outline-none"
                              />
                              <div className="w-24 shrink-0">
                                <CalcInput
                                  value={sub.unitPrice}
                                  onCommit={n => updateSubItemField(idx, sIdx, 'unitPrice', String(n))}
                                  placeholder="不加價"
                                  className="w-full p-1.5 bg-[#FFFBF5] border border-slate-200 rounded-lg text-xs font-bold outline-none focus:border-indigo-300"
                                />
                              </div>
                              <div className="w-14 shrink-0">
                                <CalcInput value={sub.quantity} onCommit={n => updateSubItemField(idx, sIdx, 'quantity', String(n))} placeholder="1" className="w-full p-1.5 bg-[#FFFBF5] border border-slate-200 rounded-lg text-xs font-bold outline-none focus:border-indigo-300" />
                              </div>
                              <button type="button" onClick={() => removeSubItemRow(idx, sIdx)} className="p-1 text-slate-300 hover:text-rose-400 transition shrink-0"><Trash2 className="w-3.5 h-3.5" /></button>
                            </div>
                          ))}
                          <div className="flex items-center gap-3">
                            <button type="button" onClick={() => addSubItemRow(idx)} className="text-xs font-bold text-indigo-400 hover:text-indigo-500 flex items-center gap-1"><Plus className="w-3.5 h-3.5" /> 新增加料/內含</button>
                            {isCombo && (
                              <button type="button" onClick={() => ungroupItem(idx)} className="text-xs font-bold text-slate-400 hover:text-rose-400 flex items-center gap-1"><Ungroup className="w-3.5 h-3.5" /> 拆成獨立品項</button>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
                {selectedForBundle.size >= 2 && (
                  <div className="flex flex-wrap items-center gap-2 p-3 bg-indigo-50 border border-indigo-200 rounded-xl animate-in slide-in-from-top-1">
                    <Layers className="w-4 h-4 text-indigo-400 shrink-0" />
                    <span className="text-xs font-bold text-indigo-600 whitespace-nowrap">已選 {selectedForBundle.size} 項</span>
                    <input
                      type="text"
                      value={bundleName}
                      onChange={e => setBundleName(e.target.value)}
                      placeholder="套餐名稱，例如：演唱會門票"
                      className="flex-1 min-w-[120px] p-2 bg-white border border-indigo-200 rounded-lg text-sm font-bold outline-none focus:border-indigo-300"
                    />
                    <button type="button" onClick={confirmBundle} className="px-3 py-2 bg-indigo-500 hover:bg-indigo-600 text-white rounded-lg text-xs font-bold transition shrink-0">打包成套餐</button>
                    <button type="button" onClick={confirmMergeAsAddOns} title="第一個勾的當主品項，其他變成它的加料，不用取套餐名" className="px-3 py-2 bg-white border border-indigo-200 hover:bg-indigo-100 text-indigo-600 rounded-lg text-xs font-bold transition shrink-0">第一項當主品項、其他當加料</button>
                    <button type="button" onClick={cancelBundle} className="px-3 py-2 text-slate-400 hover:text-slate-500 text-xs font-bold transition shrink-0">取消</button>
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-4">
                  <button type="button" onClick={addItemRow} className="text-xs font-bold text-slate-400 hover:text-amber-500 flex items-center gap-1"><Plus className="w-3.5 h-3.5" /> 新增品項</button>
                  {itemsSubtotal > 0 && (
                    <button type="button" onClick={applyBusinessTax} title="用其他品項合計×5%（四捨五入到元）新增或更新「營業稅」品項" className="text-xs font-bold text-slate-400 hover:text-amber-500 flex items-center gap-1"><Plus className="w-3.5 h-3.5" /> 5%營業稅</button>
                  )}
                </div>
              </div>
            </div>

            {/* Amount Field */}
            <div className="space-y-2">
              <label className="text-xs font-bold text-slate-400 uppercase tracking-wider flex items-center gap-1 ml-1">
                 實付金額 <Calculator className="w-3 h-3 text-slate-300" title="可以直接打算式，例如 280*0.93+50" />
              </label>
              <div className="relative">
                <CalcInput
                   ref={amountRef}
                   readOnly={showBreakdown}
                   value={amount}
                   onCommit={n => setAmount(n)}
                   className={`w-full p-4 border rounded-2xl font-bold transition outline-none shadow-sm ${showBreakdown ? 'bg-slate-50 text-slate-500' : 'bg-white text-slate-700'} ${errors.amount ? 'border-rose-400 ring-2 ring-rose-100' : 'border-slate-200 focus:border-amber-300 focus:ring-4 focus:ring-amber-50'}`}
                />
              </div>
            </div>

            {/* 金額拆分：原始金額／折扣明細 */}
            <div>
              <button
                type="button"
                onClick={() => {
                  if (!showBreakdown) {
                    setGrossAmount(itemsSubtotal > 0 ? parseFloat(itemsSubtotal.toFixed(2)) : amount);
                    setShowBreakdown(true);
                    setBreakdownOpen(true);
                  } else if (!breakdownOpen) {
                    setBreakdownOpen(true);
                  } else {
                    // 有填折扣：只收起畫面，折扣照樣算、照樣存；一筆都沒填：回到一般模式，實付金額可以直接改
                    setBreakdownOpen(false);
                    if (!discounts.some(d => d.label.trim() || d.amount)) setShowBreakdown(false);
                  }
                }}
                className="text-xs font-bold text-amber-500 hover:text-amber-600 flex items-center gap-1 ml-1"
              >
                <Receipt className="w-3.5 h-3.5" />
                {!showBreakdown ? '有折扣？填寫原始金額／折扣明細' : breakdownOpen ? '收合金額拆分' : '展開金額拆分'}
              </button>
              {showBreakdown && !breakdownOpen && (
                <p className="mt-1.5 ml-1 text-[11px] font-bold text-slate-400">
                  原始 ${formatMoney(grossAmount || 0)} − 折扣 ${formatMoney(discounts.reduce((sum, d) => sum + (d.amount || 0), 0))}（要改實付金額請展開）
                </p>
              )}
              {showBreakdown && breakdownOpen && (
                <div className="mt-3 p-4 bg-white rounded-2xl border border-slate-100 space-y-3 animate-in slide-in-from-top-2">
                  <div>
                    <label className="text-[10px] font-bold text-slate-400 uppercase mb-1 block">原始金額（折扣前，可以直接打算式）</label>
                    <div className="relative">
                      <CalcInput
                        value={grossAmount}
                        onCommit={n => setGrossAmount(n)}
                        className="w-full p-3 bg-[#FFFBF5] border border-slate-200 rounded-xl font-bold text-slate-700 outline-none focus:border-amber-300"
                      />
                    </div>
                  </div>
                  <div className="space-y-2">
                    <label className="text-[10px] font-bold text-slate-400 uppercase block">折扣明細</label>
                    {discounts.map((d, idx) => (
                      <div key={idx} className="flex gap-2 items-center">
                        <input
                          type="text"
                          value={d.label}
                          onChange={e => updateDiscountRow(idx, 'label', e.target.value)}
                          placeholder="例如：LINE POINT"
                          className="flex-1 p-2.5 bg-[#FFFBF5] border border-slate-200 rounded-xl text-sm font-bold text-slate-700 outline-none focus:border-amber-300"
                        />
                        <CalcInput
                          value={d.amount}
                          onCommit={n => updateDiscountRow(idx, 'amount', String(n))}
                          placeholder="0"
                          className="w-24 p-2.5 bg-[#FFFBF5] border border-slate-200 rounded-xl text-sm font-bold text-slate-700 outline-none focus:border-amber-300"
                        />
                        <button type="button" onClick={() => removeDiscountRow(idx)} className="p-2 text-slate-300 hover:text-rose-400 transition"><Trash2 className="w-4 h-4" /></button>
                      </div>
                    ))}
                    {/* 折扣折在哪個品項：品項有2樣以上才需要選。分裝時會照這個把折扣算到對的品項上
                        （例如只有吐司有第二件折扣，積木沒有）；留空=整筆折扣，按品項金額比例分攤。 */}
                    {namedItemNames.length >= 2 && discounts.length > 0 && (
                      <div className="space-y-1.5 pt-1">
                        {discounts.map((d, idx) => (
                          <div key={idx} className="flex items-start gap-2 text-[11px]">
                            <span className="text-slate-400 font-bold shrink-0 pt-1">「{d.label || `折扣${idx + 1}`}」折在</span>
<div className="flex-1 flex flex-wrap gap-1">
                          {namedItemNames.map(n => {
                            const on = (d.appliesTo || []).includes(n);
                            return (
                              <button key={n} type="button" onClick={() => updateDiscountRow(idx, 'appliesTo', n)}
                                className={`px-2 py-1 rounded-lg text-[11px] font-bold border transition ${on ? 'bg-emerald-500 border-emerald-500 text-white' : 'bg-white border-slate-200 text-slate-500 hover:border-emerald-300'}`}>
                                {n}
                              </button>
                            );
                          })}
                          {!(d.appliesTo || []).length && <span className="text-[10px] text-slate-400 self-center">未選＝整筆按比例分攤</span>}
                        </div>
                          </div>
                        ))}
                      </div>
                    )}
                    <button type="button" onClick={addDiscountRow} className="text-xs font-bold text-slate-400 hover:text-amber-500 flex items-center gap-1"><Plus className="w-3.5 h-3.5" /> 新增折扣項目</button>
                  </div>
                  <p className="text-[11px] text-slate-400">實付金額 = 原始金額 − 折扣總和，自動算好，不用自己減。</p>
                </div>
              )}
            </div>
          </div>

          {/* STEP 3：分類歸屬（依照商家歷史自動推薦選好，使用者再手動調整）／詢問是否分裝拆帳 */}
          <div className={`${isNew && currentStep !== 3 ? 'hidden' : ''} md:block space-y-6`}>
            {/* 分裝開關：一筆裡有不同類別的東西（例如吐司=餐飲、積木=娛樂）就打開，
                每個品項各自選分類，沒有整筆的主分類 */}
            {type !== 'transfer' && (
              <div className="p-4 bg-purple-50/50 border border-purple-100 rounded-2xl space-y-2">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2 text-purple-600">
                    <Divide className="w-4 h-4 shrink-0" />
                    <span className="text-sm font-bold">這筆裡面有不同類別的東西嗎？</span>
                  </div>
                  <div className="flex bg-white border border-purple-100 rounded-xl p-0.5 shrink-0">
                    <button type="button" onClick={() => setSplitMode(false)} className={`px-3 py-1.5 rounded-lg text-xs font-bold transition ${!splitMode ? 'bg-purple-500 text-white' : 'text-slate-400'}`}>同一類</button>
                    <button type="button" onClick={() => setSplitMode(true)} className={`px-3 py-1.5 rounded-lg text-xs font-bold transition ${splitMode ? 'bg-purple-500 text-white' : 'text-slate-400'}`}>分裝</button>
                  </div>
                </div>
                {splitMode && <p className="text-[11px] text-purple-400">每個品項各自選分類，同分類的品項存檔後會併成一筆；折扣會照你指定的品項（或按金額比例）算進去。</p>}
                {!splitMode && splitGroup && <p className="text-[11px] text-purple-400">關掉分裝存檔後，這個分裝群組會合併回一筆，用下面選的分類。</p>}
              </div>
            )}

            {splitMode && type !== 'transfer' && (
              <div className="p-5 bg-white rounded-3xl border border-purple-100 space-y-4 shadow-sm">
                <p className="text-xs font-bold text-purple-500 uppercase tracking-wider flex items-center gap-1">
                  <Tag className="w-3 h-3" /> 每個品項的分類
                </p>
                {items.filter(it => it.name.trim()).length === 0 && (
                  <p className="text-xs text-slate-400">還沒有品項。先到「喵喵購物清單」把買的東西逐項填好（含單價）。</p>
                )}
                <div className="space-y-3">
                  {items.map((it, idx) => {
                    if (!it.name.trim()) return null;
                    const cat = itemCategory(it);
                    const a = splitAlloc[idx];
                    return (
                      <div key={idx} className="p-3 bg-purple-50/40 border border-purple-100 rounded-2xl space-y-2">
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="font-bold text-slate-700 text-sm truncate">{it.name}</span>
                          <span className="text-sm font-black text-slate-700 whitespace-nowrap">
                            {a && a.discount > 0 && <span className="text-[11px] font-bold text-slate-300 line-through mr-1">${formatMoney(a.gross)}</span>}
                            ${formatMoney(a?.net || 0)}
                          </span>
                        </div>
                        {a && a.discount > 0 && (
                          <p className="text-[10px] text-emerald-500 font-bold">
                            {a.discountParts.map(p => `${p.label || '折扣'} -$${formatMoney(p.amount)}`).join('、')}
                          </p>
                        )}
                        <div className="grid grid-cols-2 gap-2">
                          <select
                            value={cat.l1}
                            onChange={e => setItemCategory(idx, { l1: e.target.value as L1Category })}
                            className="w-full text-xs border border-purple-200 rounded-xl py-2 px-2 font-bold outline-none bg-white text-slate-600"
                          >
                            {Object.values(L1Category).map(c => <option key={c} value={c}>{CATEGORY_LABELS[c]}</option>)}
                          </select>
                          <select
                            value={cat.l2}
                            onChange={e => setItemCategory(idx, { l2: e.target.value })}
                            className="w-full text-xs border border-purple-200 rounded-xl py-2 px-2 font-bold outline-none bg-white text-slate-600"
                          >
                            {!cat.l2 && <option value="" disabled>選擇子分類</option>}
                            {Array.from(new Set([...l2OptionsFor(cat.l1), cat.l2].filter(Boolean))).map(opt => <option key={opt} value={opt}>{opt}</option>)}
                          </select>
                        </div>
                        <input
                          type="text"
                          list="l3-suggestions"
                          value={cat.l3 || ''}
                          onChange={e => setItemCategory(idx, { l3: e.target.value })}
                          placeholder="細項標籤（選填，例如：早餐）"
                          className="w-full text-xs p-2 bg-white border border-purple-100 rounded-xl font-bold text-slate-600 outline-none placeholder:font-normal placeholder:text-slate-300 focus:border-purple-300"
                        />
                      </div>
                    );
                  })}
                </div>

                {effectiveDiscounts.length > 0 && namedItemNames.length >= 2 && (
                  <div className="p-3 bg-emerald-50/50 border border-emerald-100 rounded-2xl space-y-2">
                    <p className="text-[10px] font-bold text-emerald-600 uppercase">折扣折在哪些品項？（可複選）</p>
                    {discounts.map((d, idx) => d.amount ? (
                      <div key={idx} className="space-y-1">
                        <span className="block text-xs font-bold text-slate-600 truncate">{d.label || '折扣'} -${formatMoney(d.amount)}　折在：</span>
<div className="flex flex-wrap gap-1">
                          {namedItemNames.map(n => {
                            const on = (d.appliesTo || []).includes(n);
                            return (
                              <button key={n} type="button" onClick={() => updateDiscountRow(idx, 'appliesTo', n)}
                                className={`px-2 py-1 rounded-lg text-[11px] font-bold border transition ${on ? 'bg-emerald-500 border-emerald-500 text-white' : 'bg-white border-slate-200 text-slate-500 hover:border-emerald-300'}`}>
                                {n}
                              </button>
                            );
                          })}
                          {!(d.appliesTo || []).length && <span className="text-[10px] text-slate-400 self-center">未選＝整筆按比例分攤</span>}
                        </div>
                      </div>
                    ) : null)}
                  </div>
                )}

                {splitSummary.length > 0 && (
                  <div className="pt-2 border-t border-purple-100 space-y-1">
                    <p className="text-[10px] font-bold text-slate-400 uppercase">存檔後會變成</p>
                    {splitSummary.map(g => (
                      <div key={g.key} className="flex items-center justify-between gap-2 text-xs">
                        <span className="font-bold text-slate-600 truncate">
                          {CATEGORY_LABELS[g.cat.l1]} • {g.cat.l2}{g.cat.l3 ? ` • ${g.cat.l3}` : ''}
                          <span className="font-normal text-slate-400">（{g.names.join('、')}）</span>
                        </span>
                        <span className="font-black text-purple-600 whitespace-nowrap">${formatMoney(g.net)}</span>
                      </div>
                    ))}
                    {splitSummary.length === 1 && (
                      <p className="text-[11px] text-amber-500 font-bold">所有品項都是同一個分類，存檔後就是一般的一筆，不會分裝。</p>
                    )}
                  </div>
                )}

                {splitError && (
                  <p className="text-[11px] font-bold text-rose-500 flex items-start gap-1"><AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" /> {splitError}</p>
                )}
              </div>
            )}

            {!splitMode && (
            <div className="p-6 bg-white rounded-3xl border border-slate-100 space-y-4 shadow-sm">
              <div
                  className="flex justify-between items-center cursor-pointer"
                  onClick={() => setIsCategoryExpanded(!isCategoryExpanded)}
              >
                  <p className="text-xs font-bold text-slate-400 uppercase tracking-wider flex items-center gap-1">
                      <Tag className="w-3 h-3" /> 分類歸屬
                  </p>
                  <ChevronDown className={`w-4 h-4 text-slate-300 transition-transform ${isCategoryExpanded ? 'rotate-180' : ''}`} />
              </div>

              {isCategoryExpanded && (
                  <div className="space-y-4 animate-in slide-in-from-top-2">
                      {/* L1 Tabs：原本overflow-x-auto+no-scrollbar，手機版4個分類塞不下一行，
                          又把捲軸藏起來，導致「收入帳戶」完全看不到也不知道要滑——改成
                          自動換行，全部分類永遠都看得到。 */}
                      <div className="flex flex-wrap gap-2 pb-1">
                          {Object.values(L1Category).map(cat => (
                              <button
                                  key={cat}
                                  onClick={() => {
                                      if (cat === l1) return;
                                      // 換大類：次分類清空讓使用者自己選（不預設第一個，收入的第一個就是
                                      // 薪資收入，很容易沒注意就存錯），也不再覆蓋已經填好的商家名稱。
                                      setL1(cat);
                                      setL2('');
                                      setL3('');
                                      // 大類跟支出/收入要一致：選「收入帳戶」就是收入，從收入換到其他大類就是支出
                                      if (cat === L1Category.INCOME && type !== 'income') setType('income');
                                      else if (cat !== L1Category.INCOME && type === 'income') setType('expense');
                                  }}
                                  className={`px-4 py-2 rounded-xl text-xs font-bold whitespace-nowrap transition-all ${
                                      l1 === cat
                                      ? 'bg-amber-400 text-white shadow-md'
                                      : 'bg-slate-50 text-slate-500 hover:bg-amber-50 hover:text-amber-500'
                                  }`}
                              >
                                  {CATEGORY_LABELS[cat]}
                              </button>
                          ))}
                      </div>

                      {/* L2 Options Grid */}
                      <div>
                          <p className={`text-[10px] font-bold mb-2 ml-1 ${errors.l2 && !l2 ? 'text-rose-500' : 'text-slate-300'}`}>{errors.l2 && !l2 ? '選擇子分類（還沒選）' : '選擇子分類'}</p>
                          <div className="flex flex-wrap gap-2">
                              {currentL2Options.map(option => (
                                  <button
                                      key={option.name}
                                      onClick={() => handleL2Change(option.name)}
                                      className={`px-3 py-2 rounded-xl text-sm font-bold border-2 transition-all relative group/item pr-8 ${
                                          l2 === option.name
                                          ? 'border-amber-400 bg-amber-50 text-amber-600'
                                          : 'border-slate-50 bg-white text-slate-600 hover:border-amber-200'
                                      }`}
                                  >
                                      {option.name}
                                      {option.isCustom && (
                                          <div
                                              className="absolute right-1 top-1/2 -translate-y-1/2 p-1 text-slate-300 hover:text-rose-500 rounded-full hover:bg-rose-50 transition"
                                              onClick={(e) => handleDeleteTag(option.name, e)}
                                              title="刪除此自訂標籤"
                                          >
                                              <X className="w-3 h-3" />
                                          </div>
                                      )}
                                  </button>
                              ))}
                              {/* Custom Logic */}
                              {isAddingL2 ? (
                                  <div className="flex items-center gap-2 animate-in fade-in zoom-in-95 duration-200">
                                      <input
                                          autoFocus
                                          value={newL2Val}
                                          onChange={(e) => setNewL2Val(e.target.value)}
                                          onKeyDown={(e) => {
                                              if (e.key === 'Enter') handleAddTag();
                                          }}
                                          className="px-3 py-2 rounded-xl text-sm font-bold border-2 border-amber-300 outline-none w-32 bg-white text-slate-700 shadow-inner"
                                          placeholder="輸入..."
                                      />
                                      <button
                                          onClick={handleAddTag}
                                          className="p-2 bg-amber-400 text-white rounded-xl shadow-md hover:bg-amber-500 active:scale-95 transition"
                                      >
                                          <Check className="w-4 h-4" />
                                      </button>
                                  </div>
                              ) : (
                                  <button
                                      onClick={() => setIsAddingL2(true)}
                                      className="px-3 py-2 rounded-xl text-sm font-bold border-2 border-dashed border-slate-200 text-slate-400 hover:border-slate-400 hover:text-slate-600 flex items-center gap-1 hover:bg-slate-50 transition"
                                  >
                                      <Plus className="w-4 h-4" /> 自訂
                                  </button>
                              )}
                          </div>
                      </div>

                      {/* L3 Input (Optional) */}
                      <div>
                          <p className="text-[10px] font-bold mb-2 ml-1 text-slate-300 flex items-center gap-1">
                              細項標籤 (選填，例如：飲料、速食)
                          </p>
                          <input
                              type="text"
                              list="l3-suggestions"
                              value={l3}
                              onChange={(e) => setL3(e.target.value)}
                              placeholder="例如：午餐、拿鐵..."
                              className="w-full p-3 bg-slate-50 border border-slate-200 rounded-2xl font-bold text-slate-600 transition outline-none placeholder:font-normal placeholder:text-slate-300 focus:ring-2 focus:ring-amber-200 focus:border-amber-300"
                          />
                          <datalist id="l3-suggestions">
                              {l3Suggestions.map((item, idx) => (
                                  <option key={idx} value={item} />
                              ))}
                          </datalist>
                      </div>
                  </div>
              )}

              {!isCategoryExpanded && (
                  <div className="flex items-center gap-2">
                      <span className="px-3 py-1 bg-amber-100 text-amber-700 rounded-lg text-sm font-bold">{CATEGORY_LABELS[l1]}</span>
                      <span className="text-slate-300">/</span>
                      <span className="font-bold text-slate-700">{l2}</span>
                  </div>
              )}
            </div>
            )}
          </div>

          {/* STEP 4：備註 */}
          <div className={`${isNew && currentStep !== 4 ? 'hidden' : ''} md:block space-y-6`}>
            <div className="space-y-2">
              <label className="text-xs font-bold text-slate-400 uppercase tracking-wider flex items-center gap-1 ml-1">
                <StickyNote className="w-3 h-3" /> 備註（選填）
              </label>
              <input
                type="text"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="例如：名偵探柯南盲盒×2"
                className="w-full p-4 bg-white border border-slate-200 rounded-2xl font-bold text-slate-700 transition outline-none shadow-sm focus:border-amber-300 focus:ring-4 focus:ring-amber-50"
              />
            </div>
          </div>

        </div>

        {/* Footer：手機版新增交易時用「上一步/下一步」引導，最後一步跟桌機版/編輯一樣是儲存 */}
        <div className="p-6 border-t border-amber-100 bg-white/50 rounded-b-[36px] flex justify-between md:justify-end gap-3">
           <div className="flex gap-3">
             {isNew && currentStep > 1 && (
               <button
                 type="button"
                 onClick={() => setCurrentStep(s => Math.max(1, s - 1))}
                 className="md:hidden px-6 py-3 rounded-2xl font-bold text-slate-500 hover:bg-slate-100 transition flex items-center gap-1"
               >
                 <ChevronLeft className="w-4 h-4" /> 上一步
               </button>
             )}
             <button
               onClick={onClose}
               className={`${isNew && currentStep > 1 ? 'hidden md:block' : ''} px-6 py-3 rounded-2xl font-bold text-slate-500 hover:bg-slate-100 transition`}
             >
               取消
             </button>
           </div>
           {isNew && currentStep < 4 && (
             <button
               type="button"
               onClick={() => setCurrentStep(s => Math.min(4, s + 1))}
               className="md:hidden px-8 py-3 rounded-2xl font-bold text-white bg-emerald-400 hover:bg-emerald-500 shadow-lg shadow-emerald-100 transition active:scale-95 flex items-center gap-1"
             >
               下一步 <ChevronRight className="w-4 h-4" />
             </button>
           )}
           <button
             onClick={handleSave}
             className={`${isNew && currentStep < 4 ? 'hidden md:flex' : 'flex'} px-8 py-3 rounded-2xl font-bold text-white shadow-lg transform transition active:scale-95 items-center gap-2 ${isNew ? 'bg-emerald-400 hover:bg-emerald-500 hover:shadow-emerald-200' : 'bg-amber-400 hover:bg-amber-500 hover:shadow-amber-200'}`}
           >
             {isNew ? <Plus className="w-5 h-5" /> : <Save className="w-4 h-4" />}
             {isNew ? '新增' : '保存'}
           </button>
        </div>
      </div>
    </div>
    {showLocalSharedExpenseModal && (
      <SharedExpenseModal
        transaction={{
          ...transaction,
          merchant,
          date,
          items,
          amount: parseFloat(amount.toString()) || transaction.amount,
          specialTag: specialTagType !== 'none'
            ? { type: specialTagType, counterparty: specialTagCounterparty.trim() || undefined, note: specialTagNote.trim() || undefined }
            : undefined,
        }}
        existing={pendingSharedExpense}
        accounts={accounts}
        allTransactions={allTransactions}
        sharedExpenses={sharedExpenses}
        onClose={() => setShowLocalSharedExpenseModal(false)}
        onSave={(expense, additionalSettlements) => {
          setPendingSharedExpense(expense);
          setPendingAdditionalSettlements(additionalSettlements);
          setShowLocalSharedExpenseModal(false);
        }}
      />
    )}
    </>
  );
};

export default EditTransactionModal;
