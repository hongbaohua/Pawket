// 代墊款／借款／分帳的「待結清清單」跟「結清紀錄怎麼寫」都集中在這裡。
// 代墊款頁面、編輯視窗的快速結清、「這碗跟誰分」三個入口共用同一套，寫出來的紀錄才會一致。
import { v4 as uuidv4 } from 'uuid';
import { format } from 'date-fns';
import { Transaction, Account, SharedExpense, SharedExpenseParticipant, SpecialTag, TransactionItem, L1Category } from '../types';
import { SETTLEMENT_L3, SETTLE_METHODS, isSettlementTransaction } from './logicService';

export type SettleMethod = NonNullable<SharedExpenseParticipant['settleMethod']>;
export type SettleAction = 'none' | 'record_new' | 'link_existing';

// App 自動產生的結清紀錄都帶這個原始文字；改過名稱或分類後仍然認得出來。
const SETTLEMENT_ORIGINAL_TEXT = 'Shared Expense Settlement';
const isGeneratedSettlement = (t: Transaction) => t.originalText === SETTLEMENT_ORIGINAL_TEXT || isSettlementTransaction(t);

export const todayStr = () => format(new Date(), 'yyyy-MM-dd');

export const TAG_LABEL: Record<SpecialTag['type'], string> = {
  proxy_purchase: '代購', work_advance: '工作代墊', personal_loan: '借貸',
};

/** 品項濃縮成一行；沒填品項就用商家名稱 */
export const describeContent = (merchant: string, items?: TransactionItem[]): string => {
  const names = (items || []).map(i => i.name.trim()).filter(Boolean);
  if (names.length === 0) return merchant;
  return names.length <= 3 ? names.join('＋') : `${names.slice(0, 2).join('＋')} 等${names.length}項`;
};

// ── 待結清／已結清清單 ──

export interface AdvanceItem {
  key: string;
  expense?: SharedExpense; // 沒有＝只標了特殊性質、還沒建立分帳資料，結清時才建立
  participant: SharedExpenseParticipant;
  sourceTx?: Transaction;
  content: string;
  date: string;
  settlementTx?: Transaction;
}

/** 收款紀錄被刪掉（進垃圾桶）時，那筆代墊要回到待結清，不能繼續當作已經收到錢 */
export const reopenIfSettlementDeleted = (sharedExpenses: SharedExpense[], transactions: Transaction[]): SharedExpense[] => {
  const ids = new Set(transactions.map(t => t.id));
  return sharedExpenses.map(se => {
    const isGone = (p: SharedExpenseParticipant) => p.settled && !!p.settledTransactionId && !ids.has(p.settledTransactionId);
    if (!se.participants.some(isGone)) return se;
    return {
      ...se,
      participants: se.participants.map(p => isGone(p)
        ? { ...p, settled: false, settledDate: undefined, settleMethod: undefined, settledTransactionId: undefined }
        : p),
    };
  });
};

export const getLinkedSettlementIds = (sharedExpenses: SharedExpense[]): Set<string> =>
  new Set(sharedExpenses.flatMap(se => se.participants.map(p => p.settledTransactionId).filter((id): id is string => !!id)));

export const buildAdvanceItems = (transactions: Transaction[], sharedExpenses: SharedExpense[]): AdvanceItem[] => {
  const byId = new Map(transactions.map(t => [t.id, t]));
  const groupKey = (t: Transaction) => (t.isSplit && t.parentId) || t.id;
  const linkedIds = getLinkedSettlementIds(sharedExpenses);
  const tracked = new Set<string>();
  const result: AdvanceItem[] = [];

  sharedExpenses.forEach(expense => {
    const sourceTx = byId.get(expense.transactionId);
    tracked.add(expense.transactionId);
    if (sourceTx) tracked.add(groupKey(sourceTx));
    expense.participants.forEach(participant => {
      // 原始紀錄已經被刪掉的，不用再追著結清（從垃圾桶救回就會再出現）
      if (!sourceTx && !participant.settled) return;
      result.push({
        key: participant.id,
        expense,
        participant,
        sourceTx,
        content: sourceTx ? describeContent(sourceTx.merchant, sourceTx.items) : '',
        date: sourceTx?.date || '',
        settlementTx: participant.settledTransactionId ? byId.get(participant.settledTransactionId) : undefined,
      });
    });
  });

  // 只標了「工作代墊／借貸」、沒設定過分帳的也要列出來，不然會被忘記。
  // 代購不列：Ivy 的代購是「請別人幫我買、錢已經付了」，沒有要結清的東西。
  const untracked = new Map<string, Transaction[]>();
  transactions.forEach(t => {
    const tag = t.specialTag?.type;
    const owed = (tag === 'work_advance' && t.type === 'expense') || (tag === 'personal_loan' && t.type !== 'transfer');
    if (!owed || linkedIds.has(t.id) || isGeneratedSettlement(t)) return;
    const key = groupKey(t);
    if (tracked.has(key) || tracked.has(t.id)) return;
    untracked.set(key, [...(untracked.get(key) || []), t]);
  });
  untracked.forEach((group, key) => {
    const sourceTx = group[0];
    result.push({
      key: `tx:${key}`,
      participant: {
        id: `tx:${key}`,
        name: sourceTx.specialTag?.counterparty || '對方',
        owedAmount: group.reduce((sum, t) => sum + t.amount, 0),
        direction: sourceTx.type === 'income' ? 'i_owe_them' : 'they_owe_me',
        settled: false,
      },
      sourceTx,
      content: describeContent(sourceTx.merchant, group.flatMap(t => t.items || [])),
      date: sourceTx.date,
    });
  });

  return result.sort((a, b) => b.date.localeCompare(a.date));
};

// ── 結清紀錄怎麼寫 ──

/** 要結清的一筆款項，欄位是「寫出清楚的結清紀錄」需要的資料 */
export interface SettlementSource {
  key: string;
  name: string;
  amount: number;
  direction: SharedExpenseParticipant['direction'];
  tagType?: SpecialTag['type'];
  tagNote?: string;
  date: string;
  merchant: string;
  content: string;
}

export const toSettlementSource = (item: AdvanceItem): SettlementSource => ({
  key: item.key,
  name: item.participant.name,
  amount: item.participant.owedAmount,
  direction: item.participant.direction,
  tagType: item.sourceTx?.specialTag?.type,
  tagNote: item.sourceTx?.specialTag?.note,
  date: item.date,
  merchant: item.sourceTx?.merchant || '',
  content: item.content,
});

/** 使用者手動改過的欄位；沒改的一律用自動帶出來的值，原始那筆還在編輯時才會跟著更新 */
export interface SettlementOverrides {
  action?: SettleAction;
  method?: SettleMethod;
  accountId?: string;
  date?: string;
  merchant?: string;
  separate?: boolean; // 多筆一起結清時：各記一筆，不合併
  lineNames?: Record<string, string>;
  lineNotes?: Record<string, string>;
  linkedTransactionId?: string;
}

export interface SettlementDraft {
  action: SettleAction;
  method: SettleMethod;
  accountId: string;
  date: string;
  merchant: string;
  separate: boolean;
  lines: { key: string; name: string; note: string; amount: number }[];
  linkedTransactionId: string;
}

const defaultMerchant = (s: SettlementSource): string => {
  const receiving = s.direction === 'they_owe_me';
  if (s.tagType === 'work_advance') return receiving ? '代墊撥款' : `代墊還款：${s.name}`;
  if (receiving) return `${s.name}還款`;
  return s.merchant.endsWith('暫存') ? `${s.merchant.slice(0, -2)}結清：${s.name}` : `還款給${s.name}`;
};

const defaultLineNote = (s: SettlementSource): string => {
  const origin = [s.date.replace(/-/g, '/'), s.merchant].filter(Boolean).join(' ');
  return s.tagNote && s.tagNote !== SETTLEMENT_L3 ? `${origin}（${s.tagNote}）` : origin;
};

export const resolveSettlement = (
  sources: SettlementSource[],
  overrides: SettlementOverrides,
  transactions: Transaction[],
  accounts: Account[],
  defaultDate: string = todayStr(),
): SettlementDraft => {
  const first = sources[0];
  const usable = accounts.filter(a => !a.isArchived);
  // 同一個人上次用哪個帳戶、什麼方式結清，這次就先帶同樣的
  const last = first && transactions
    .filter(t => isGeneratedSettlement(t) && t.type === (first.direction === 'they_owe_me' ? 'income' : 'expense')
      && t.specialTag?.counterparty === first.name && usable.some(a => a.id === t.accountId))
    .sort((a, b) => b.date.localeCompare(a.date))[0];
  const lastMethod: SettleMethod | undefined = !last ? undefined
    : last.paymentChannel === '轉入' || last.paymentChannel === '轉出' ? '轉帳' : SETTLE_METHODS.find(m => m === last.paymentChannel);

  const method = overrides.method ?? lastMethod ?? '轉帳';
  const accountForMethod = method === '現金' ? usable.find(a => a.type === 'cash')
    : method === 'LINE Pay Money' ? usable.find(a => a.name.includes('LINE Pay'))
    : usable.find(a => a.type === 'bank_debit');
  const accountId = overrides.accountId
    ?? (last && method === lastMethod ? last.accountId : undefined)
    ?? accountForMethod?.id ?? usable[0]?.id ?? '';

  return {
    action: overrides.action ?? 'record_new',
    method,
    accountId,
    date: overrides.date || defaultDate,
    merchant: overrides.merchant ?? (first ? defaultMerchant(first) : ''),
    separate: sources.length > 1 && !!overrides.separate,
    lines: sources.map(s => ({
      key: s.key,
      name: overrides.lineNames?.[s.key] ?? (s.tagType === 'work_advance' ? `${s.content}代墊` : s.content),
      note: overrides.lineNotes?.[s.key] ?? defaultLineNote(s),
      amount: s.amount,
    })),
    linkedTransactionId: overrides.linkedTransactionId ?? '',
  };
};

/** 產生結清交易，並回傳每筆款項對應到哪一筆交易（用來互相連結） */
export const buildSettlementTransactions = (sources: SettlementSource[], draft: SettlementDraft): { transactions: Transaction[]; idByKey: Record<string, string> } => {
  const idByKey: Record<string, string> = {};
  if (draft.action === 'link_existing') {
    sources.forEach(s => { if (draft.linkedTransactionId) idByKey[s.key] = draft.linkedTransactionId; });
    return { transactions: [], idByKey };
  }
  if (draft.action === 'none' || sources.length === 0) return { transactions: [], idByKey };

  const { direction, name } = sources[0];
  const isIncome = direction === 'they_owe_me';
  const batches = draft.separate ? draft.lines.map(l => [l]) : [draft.lines];
  const transactions = batches.map((lines): Transaction => {
    const id = uuidv4();
    lines.forEach(l => { idByKey[l.key] = id; });
    const items = lines.filter(l => l.name.trim()).map(l => ({ name: l.name.trim(), unitPrice: l.amount }));
    return {
      id,
      date: draft.date,
      merchant: draft.merchant.trim() || (isIncome ? `${name}還款` : `還款給${name}`),
      items: items.length > 0 ? items : undefined,
      note: lines.map(l => l.note.trim()).filter(Boolean).join('；') || undefined,
      originalText: SETTLEMENT_ORIGINAL_TEXT,
      // 先換算成分再加總，避免小數誤差
      amount: lines.reduce((sum, l) => sum + Math.round(l.amount * 100), 0) / 100,
      type: isIncome ? 'income' : 'expense',
      accountId: draft.accountId || undefined,
      // 「轉帳」依方向記成轉入／轉出，跟 Ivy 手記的通道名稱一致
      paymentChannel: draft.method === '轉帳' ? (isIncome ? '轉入' : '轉出') : draft.method,
      // 刻意不用收入／支出的第一個預設分類，不然會變成薪資收入或餐飲食品
      category: { l1: isIncome ? L1Category.INCOME : L1Category.VARIABLE, l2: isIncome ? '其他' : '社交人情', l3: SETTLEMENT_L3 },
      // 沿用原始那筆的特殊性質：看得出是哪一種，消費分析也會排除（見 logicService 的 isOwnMoney）
      specialTag: { type: sources.find(s => s.key === lines[0].key)?.tagType || 'personal_loan', counterparty: name, note: SETTLEMENT_L3 },
      confidence: 1,
      isVerified: true,
      isSplit: false,
    };
  });
  return { transactions, idByKey };
};

/** 已結清要寫回參與者的欄位 */
export const settledFields = (draft: SettlementDraft, linkedId: string | undefined, transactions: Transaction[]): Partial<SharedExpenseParticipant> => ({
  settled: true,
  settleMethod: draft.action === 'link_existing' ? undefined : draft.method,
  settledDate: (draft.action === 'link_existing' && transactions.find(t => t.id === linkedId)?.date) || draft.date,
  settledTransactionId: linkedId,
});

/** 把一或多筆款項標成已結清，回傳要存的分帳資料跟新產生的交易 */
export const settleAdvances = (items: AdvanceItem[], draft: SettlementDraft, allTransactions: Transaction[]): { expenses: SharedExpense[]; transactions: Transaction[] } => {
  const { transactions, idByKey } = buildSettlementTransactions(items.map(toSettlementSource), draft);
  const expenses = new Map<string, SharedExpense>();
  items.forEach(item => {
    const patch = settledFields(draft, idByKey[item.key], allTransactions);
    if (item.expense) {
      const current = expenses.get(item.expense.id) || item.expense;
      expenses.set(current.id, { ...current, participants: current.participants.map(p => p.id === item.participant.id ? { ...p, ...patch } : p) });
    } else if (item.sourceTx) {
      const id = uuidv4();
      expenses.set(id, {
        id,
        transactionId: item.sourceTx.id,
        totalAmount: item.participant.owedAmount,
        myShare: 0,
        participants: [{ ...item.participant, id: uuidv4(), ...patch }],
      });
    }
  });
  return { expenses: [...expenses.values()], transactions };
};

/** 「已經記過了」可以選的交易：金額一樣的排最前面，已經連到別筆代墊的不列 */
export const findLinkCandidates = (sources: SettlementSource[], transactions: Transaction[], linkedIds: Set<string>): { list: Transaction[]; likely?: Transaction } => {
  if (sources.length === 0) return { list: [] };
  const receiving = sources[0].direction === 'they_owe_me';
  const total = sources.reduce((sum, s) => sum + s.amount, 0);
  const since = sources.map(s => s.date).sort()[0];
  const isExact = (t: Transaction) => Math.abs(t.amount - total) < 0.01;
  const list = transactions
    .filter(t => t.type === (receiving ? 'income' : 'expense') && t.date >= since && !linkedIds.has(t.id)
      && !sources.some(s => s.key === t.id || s.key === `tx:${t.id}`))
    .sort((a, b) => Number(isExact(b)) - Number(isExact(a)) || b.date.localeCompare(a.date));
  // 收入筆數少，金額一樣就值得提醒；支出常有同金額，要名字也對得上才提醒
  const likely = list.find(t => isExact(t) && (receiving || t.specialTag?.counterparty === sources[0].name || t.merchant.includes(sources[0].name)));
  return { list: list.slice(0, 80), likely };
};
