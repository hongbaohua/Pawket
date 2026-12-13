// 對帳模組核心比對邏輯：拿一個帳戶的銀行對帳單原始資料列(BankStatementRow[])，
// 跟這個帳戶既有的手動記帳(Transaction[])做「日期區間+金額」模糊比對——刻意不比對
// 商家名稱，因為銀行代碼常常是截斷/無意義的（見規格書§4）。純計算，不做任何DB寫入，
// 呼叫端(components/ReconcileView.tsx)決定要不要把結果存回去。
//
// 2026-12-13：加入「記住已經對過的」(ReconciledBankRow)。相鄰兩期對帳單常重疊、入帳日
// 又有偏差，以前每次上傳都從零開始比，造成三種重複/誤報：
//   1. 上期對過的銀行資料列又出現在這期 → 又列一次。現在直接認出來，歸到「之前就對過」。
//   2. 上期對到的記帳，這期對帳單當然沒有它 → 被改標成「官方紀錄一直沒出現」。現在不會再動。
//   3. 月底的消費要下一期才入帳 → 這期就被當成記錯。現在留在「等待入帳」，下一期再看。
import { Account, Transaction, BankStatementRow, ReconciledBankRow } from '../types';
import { RECONCILE_AMOUNT_TOLERANCE } from '../config/financialRules';
import { isBankAccount } from './accountGuessService';

export interface BankRowMatch {
  bankRow: BankStatementRow;
  // already=之前就對過；maybe_duplicate=很像之前對過的某一筆，但日期或描述有出入，要人確認
  status: 'matched' | 'already' | 'maybe_duplicate' | 'missing_manual';
  matchedTransactionId?: string; // maybe_duplicate 時是「疑似同一筆」的那筆記帳
  similarRow?: Pick<BankStatementRow, 'date' | 'rawDescription'>; // maybe_duplicate 時，之前對過的那一列
}

export interface ManualStatusUpdate {
  transactionId: string;
  status: 'pending_settlement' | 'missing_official';
}

export interface ReconcileResult {
  bankRowMatches: BankRowMatch[];        // 每一列銀行資料的比對結果
  manualUpdates: ManualStatusUpdate[];   // 沒被任何銀行資料認領的既有交易該轉成什麼狀態
  droppedOverlapCount: number;           // 這次上傳的檔案彼此重疊、只算一次的列數
}

// 「不用記」的銀行列（例如店員開錯、刷了又退）：跟對過的存在同一張表，transactionId 放這個
// 不會對應到任何記帳的固定值。
export const IGNORED_TRANSACTION_ID = '00000000-0000-0000-0000-000000000000';

export const toReconciledRow = (row: BankStatementRow, accountId: string, transactionId: string): ReconciledBankRow => ({
  id: row.id, accountId, transactionId,
  date: row.date, amount: row.amount, flowType: row.flowType,
  rawDescription: row.rawDescription, last4: row.last4,
});

// toDate - fromDate 差幾天（正數代表銀行入帳日晚於手動記帳日，符合入帳延遲的預期方向）
const daysBetween = (fromDate: string, toDate: string): number => {
  const a = new Date(fromDate + 'T00:00:00').getTime();
  const b = new Date(toDate + 'T00:00:00').getTime();
  return Math.round((b - a) / (1000 * 60 * 60 * 24));
};

const localToday = (): string => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const flowMatches = (t: Transaction, row: BankStatementRow, accountId: string): boolean => {
  if (row.flowType === 'debit') {
    return t.type === 'expense' || (t.type === 'transfer' && t.fromAccountId === accountId);
  }
  return t.type === 'income' || (t.type === 'transfer' && t.toAccountId === accountId);
};

const involvesAccount = (t: Transaction, accountId: string): boolean =>
  t.accountId === accountId || t.fromAccountId === accountId || t.toAccountId === accountId;

// 分裝過的消費在Pawket是好幾筆子交易，銀行只印一筆總額，所以比對前先把同一組加總回一筆。
// id用第一筆子交易的。組裡混到收入（例如其中一個品項歸在收入類）時，算付款淨額。
const splitKey = (t: Transaction): string =>
  t.isSplit && t.parentId ? [t.parentId, t.accountId, t.fromAccountId, t.toAccountId].join('|') : t.id;

export const groupSplitTransactions = (transactions: Transaction[]): { merged: Transaction; ids: string[] }[] => {
  const groups = new Map<string, Transaction[]>();
  transactions.forEach(t => groups.set(splitKey(t), [...(groups.get(splitKey(t)) || []), t]));
  return [...groups.values()].map(group => {
    if (group.length === 1) return { merged: group[0], ids: [group[0].id] };
    const net = group.reduce((sum, t) => sum + (t.type === 'income' ? -t.amount : t.amount), 0);
    const statuses = group.map(t => t.reconcileStatus);
    return {
      ids: group.map(t => t.id),
      merged: {
        ...group[0],
        amount: Math.round(Math.abs(net) * 100) / 100,
        type: net < 0 ? 'income' : group.find(t => t.type !== 'income')?.type || 'income',
        reconcileStatus: statuses.includes('matched') ? 'matched' : statuses.find(s => s),
      },
    };
  });
};

// 同一列資料兩次辨識出來的文字可能差在全形/空白/標點，去掉這些再比
const normalizeDescription = (s?: string): string =>
  (s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

// 一邊沒有描述（月結單常見）或一邊是另一邊的截斷版，都算相容
const descriptionsCompatible = (a?: string, b?: string): boolean => {
  const x = normalizeDescription(a);
  const y = normalizeDescription(b);
  return !x || !y || x.includes(y) || y.includes(x);
};

const sameMoney = (a: Pick<BankStatementRow, 'amount' | 'flowType'>, b: Pick<BankStatementRow, 'amount' | 'flowType'>) =>
  a.flowType === b.flowType && Math.abs(a.amount - b.amount) < 0.005;

// 同一帳戶一次上傳好幾份、期間互相重疊時，同一列會各出現一次。日期/金額/方向/描述都一樣、
// 而且來自不同檔案才視為重疊；同一個檔案裡出現兩次的是真的買了兩次，要保留。
// 沒有描述的列無法確定，不在這裡刪，交給後面的「疑似重複」讓人確認。
const dropOverlapBetweenFiles = (rows: BankStatementRow[]): BankStatementRow[] => {
  const perFile = new Map<string, Map<string, number>>();
  const kept = new Map<string, number>();
  return rows.filter(row => {
    const description = normalizeDescription(row.rawDescription);
    if (!description || !row.sourceFileId) return true;
    const key = [row.date, row.amount, row.flowType, description].join('|');
    const counts = perFile.get(key) || new Map<string, number>();
    perFile.set(key, counts);
    const nth = (counts.get(row.sourceFileId) || 0) + 1;
    counts.set(row.sourceFileId, nth);
    if (nth <= (kept.get(key) || 0)) return false;
    kept.set(key, nth);
    return true;
  });
};

// 中信每月電子對帳單只印「VISA卡消費」和「網銀轉帳」，轉入、儲值、街口/支付寶扣款、保費都不會列
// （2026-12-13 核對原檔和歷史明細證實）。沒有歷史明細佐證時，只有刷卡的記帳有資格說「官方沒出現」。
const CTBC_CARD_CHANNELS = ['VISA', 'LINE Pay'];
export const isCardOnlyStatement = (account: Account, rows: BankStatementRow[]): boolean =>
  isBankAccount(account, '中國信託') && rows.length > 0 && !rows.some(r => r.fromLedger);

export const reconcile = (
  account: Account,
  bankRows: BankStatementRow[],
  allTransactions: Transaction[],
  reconciledRows: ReconciledBankRow[]
): ReconcileResult => {
  if (account.postingDelayMin == null || account.postingDelayMax == null) {
    throw new Error('這個帳戶還沒設定入帳延遲天數，請先到帳戶管理設定再對帳');
  }
  if (bankRows.length === 0) return { bankRowMatches: [], manualUpdates: [], droppedOverlapCount: 0 };

  const min = account.postingDelayMin;
  const max = account.postingDelayMax;
  // 同時有歷史明細和月結單時，明細期間內的月結單列全都已經在明細裡，留著只會重複
  const ledgerDates = bankRows.filter(r => r.fromLedger).map(r => r.date).sort();
  const coveredByLedger = (r: BankStatementRow) =>
    !r.fromLedger && ledgerDates.length > 0 && r.date >= ledgerDates[0] && r.date <= ledgerDates[ledgerDates.length - 1];
  const uniqueRows = dropOverlapBetweenFiles(bankRows.filter(r => !coveredByLedger(r)));
  const sortedRows = [...uniqueRows].sort((a, b) => a.date.localeCompare(b.date));
  const statementStart = sortedRows[0].date;
  const statementEnd = sortedRows[sortedRows.length - 1].date;

  const groups = groupSplitTransactions(allTransactions.filter(t => !t.deletedAt && involvesAccount(t, account.id)));
  const accountTransactions = groups.map(g => g.merged);
  // 記憶裡存的可能是分裝組裡的任何一筆，一律換成代表那一筆的id
  const representativeId = new Map(groups.flatMap(g => g.ids.map((id): [string, string] => [id, g.merged.id])));

  // 記憶指到的那筆記帳如果被刪掉、或改到別的帳戶，這條記憶就不算數，銀行那列要重新比對
  const memory = reconciledRows
    .filter(r => r.accountId === account.id && (r.transactionId === IGNORED_TRANSACTION_ID || representativeId.has(r.transactionId)))
    .map(r => ({ ...r, transactionId: representativeId.get(r.transactionId) || r.transactionId }));
  const usedMemoryIds = new Set<string>();
  // 已經有銀行資料認領的記帳，不能再被另一列認領
  const usedIds = new Set<string>(memory.map(r => r.transactionId));

  const bankRowMatches: BankRowMatch[] = sortedRows.map(bankRow => ({ bankRow, status: 'missing_manual' }));

  // 第零輪：認出之前就對過的列。一條記憶只能抵一列，所以同一天買兩次一樣的東西、上次只對過
  // 一次時，第二次還是會被拿出來比。先認描述完全一樣的，再認描述相容的。
  const recognize = (sameDescription: (a?: string, b?: string) => boolean, includeLedger: boolean) => {
    bankRowMatches.forEach((m, idx) => {
      if (m.status !== 'missing_manual' || (m.bankRow.fromLedger && !includeLedger)) return;
      const hit = memory.find(r =>
        !usedMemoryIds.has(r.id) && r.date === m.bankRow.date && sameMoney(r, m.bankRow) &&
        sameDescription(r.rawDescription, m.bankRow.rawDescription));
      if (!hit) return;
      usedMemoryIds.add(hit.id);
      bankRowMatches[idx] = { bankRow: m.bankRow, status: 'already', matchedTransactionId: hit.transactionId };
    });
  };
  recognize((a, b) => normalizeDescription(a) === normalizeDescription(b), true);
  recognize(descriptionsCompatible, false);

  // 歷史明細印入帳日，之前對過的月結單記的是消費日，所以同一筆差幾天是正常的。明細一筆不漏，
  // 可以照先後順序一對一認回來；記憶裡的先後順序用最早的優先，跟銀行入帳順序一致。
  const recognizeLedger = (minGap: number, sameDescription: (a?: string, b?: string) => boolean) => {
    // 「不用記」的只認日期和描述都符合的同一列，不用寬鬆條件，免得蓋掉另一筆真的漏記的
    const oldestFirst = memory.filter(r => r.transactionId !== IGNORED_TRANSACTION_ID).sort((a, b) => a.date.localeCompare(b.date));
    bankRowMatches.forEach((m, idx) => {
      if (m.status !== 'missing_manual' || !m.bankRow.fromLedger) return;
      const hit = oldestFirst.find(r => {
        const gap = daysBetween(r.date, m.bankRow.date);
        return !usedMemoryIds.has(r.id) && gap >= minGap && gap <= max && sameMoney(r, m.bankRow) &&
          sameDescription(r.rawDescription, m.bankRow.rawDescription);
      });
      if (!hit) return;
      usedMemoryIds.add(hit.id);
      bankRowMatches[idx] = { bankRow: m.bankRow, status: 'already', matchedTransactionId: hit.transactionId };
    });
  };
  recognizeLedger(min, descriptionsCompatible);

  // 找出還沒被認領、方向/金額/日期都對得上的記帳。金額最接近的優先（容許誤差內可能有 $199 和 $200
  // 兩筆同時符合），再看日期差
  const findTransaction = (row: BankStatementRow, amount: number): Transaction | undefined =>
    accountTransactions
      .filter(t => {
        if (usedIds.has(t.id) || !flowMatches(t, row, account.id)) return false;
        if (Math.abs(t.amount - amount) > RECONCILE_AMOUNT_TOLERANCE) return false;
        const delta = daysBetween(t.date, row.date);
        return delta >= min && delta <= max;
      })
      .sort((a, b) => Math.abs(a.amount - amount) - Math.abs(b.amount - amount)
        || Math.abs(daysBetween(a.date, row.date)) - Math.abs(daysBetween(b.date, row.date)))[0];

  // 第一輪：一列銀行資料對一筆記帳
  bankRowMatches.forEach((m, idx) => {
    if (m.status !== 'missing_manual') return;
    const best = findTransaction(m.bankRow, m.bankRow.amount);
    if (!best) return;
    usedIds.add(best.id);
    bankRowMatches[idx] = { bankRow: m.bankRow, status: 'matched', matchedTransactionId: best.id };
  });

  // 第二輪：銀行有時候會把同一筆消費拆成兩列印在對帳單上(例如主消費+另外一筆手續費、
  // 分期本金+分期手續費)，Ivy實測抓到的真實案例：她記一筆「開勝國際 $47515」，中國信託
  // 月結單印成「$47500」+「$15」兩列。這裡針對還沒配對到的列，檢查同一天、同方向的兩兩
  // 加總是否對得上還沒配對到的記帳——對得上就兩列都算「已對到」，指向同一筆。只處理
  // 「兩列加總」這種最常見的拆分方式，避免過度複雜、增加誤配對風險。
  for (let i = 0; i < bankRowMatches.length; i++) {
    for (let j = i + 1; j < bankRowMatches.length; j++) {
      const a = bankRowMatches[i];
      const b = bankRowMatches[j];
      if (a.status !== 'missing_manual') break;
      if (b.bankRow.date !== a.bankRow.date) break; // 已照日期排序，後面不會再有同一天的
      if (b.status !== 'missing_manual' || a.bankRow.flowType !== b.bankRow.flowType) continue;
      const best = findTransaction(a.bankRow, a.bankRow.amount + b.bankRow.amount);
      if (!best) continue;
      usedIds.add(best.id);
      bankRowMatches[i] = { bankRow: a.bankRow, status: 'matched', matchedTransactionId: best.id };
      bankRowMatches[j] = { bankRow: b.bankRow, status: 'matched', matchedTransactionId: best.id };
      break;
    }
  }

  // 剩下的明細列如果還有同金額、沒被認回來的記憶，就是同一筆：AI讀圖偶爾認錯字，網銀轉帳遇假日
  // 月結單的日期也會晚幾天。明細是完整的，那條記憶一定在裡面，不會蓋掉真的漏記。
  recognizeLedger(-max, () => true);

  // 第三輪：還是找不到對應記帳的，看看是不是「同一筆，只是兩份對帳單印的日期或描述不一樣」
  // (例如一份印消費日、一份印入帳日)。不自動當成同一筆，列出來讓人確認，避免真的漏記被藏起來。
  const similarPool: { date: string; amount: number; flowType: 'debit' | 'credit'; rawDescription?: string; transactionId: string; fileId?: string; used: boolean }[] = [
    ...memory.filter(r => !usedMemoryIds.has(r.id)).map(r => ({ ...r, used: false })),
    ...bankRowMatches.filter(m => m.status === 'matched' && m.bankRow.sourceFileId)
      .map(m => ({ ...m.bankRow, transactionId: m.matchedTransactionId!, fileId: m.bankRow.sourceFileId, used: false })),
  ];
  const windowDays = Math.max(max, 1);
  bankRowMatches.forEach((m, idx) => {
    if (m.status !== 'missing_manual') return;
    const row = m.bankRow;
    const similar = similarPool
      .filter(s => {
        if (s.used || !sameMoney(s, row)) return false;
        if (s.fileId && s.fileId === row.sourceFileId) return false; // 同一份檔案裡的兩列就是兩筆
        const gap = Math.abs(daysBetween(s.date, row.date));
        return gap === 0 || (gap <= windowDays && descriptionsCompatible(s.rawDescription, row.rawDescription));
      })
      .sort((a, b) => Math.abs(daysBetween(a.date, row.date)) - Math.abs(daysBetween(b.date, row.date)))[0];
    if (!similar) return;
    similar.used = true;
    bankRowMatches[idx] = {
      bankRow: row, status: 'maybe_duplicate', matchedTransactionId: similar.transactionId,
      similarRow: { date: similar.date, rawDescription: similar.rawDescription },
    };
  });

  const today = localToday();
  // 月結單照入帳日切月份、列上印的卻是消費日，所以期初這幾天的消費有些在上一期。上一期對過的話，
  // 那些都已經有紀錄；第一次對帳時沒有上一期可參考，就不對期初這段下「官方沒出現」的結論。
  const hasEarlierStatement = memory.some(r => r.date < statementStart);
  const cardOnly = isCardOnlyStatement(account, sortedRows);
  const manualUpdates: ManualStatusUpdate[] = [];
  accountTransactions.forEach(t => {
    // 以前對到過的永遠不降級：它出現在之前那份對帳單上，這份沒有是正常的
    if (usedIds.has(t.id) || t.reconcileStatus === 'matched') return;
    if (t.date > statementEnd) return;
    if (cardOnly && !(t.type === 'expense' && CTBC_CARD_CHANNELS.includes(t.paymentChannel || ''))) return;
    const couldStillPost = daysBetween(t.date, statementEnd) < max || daysBetween(t.date, today) <= max;
    if (!hasEarlierStatement && !t.reconcileStatus && daysBetween(statementStart, t.date) < max) return;
    if (t.date < statementStart) {
      // 比這份對帳單還早的記帳：可能在前一期的對帳單上，沒對過前一期就沒資格說它沒出現。
      // 例外是上次就在等入帳的——等到這期還是沒有，才是真的該檢查。
      const waitedSinceLast = t.reconcileStatus === 'pending_settlement';
      const stillFlagged = t.reconcileStatus === 'missing_official' && daysBetween(t.date, statementStart) <= max;
      if (!waitedSinceLast && !stillFlagged) return;
    }
    manualUpdates.push({ transactionId: t.id, status: couldStillPost ? 'pending_settlement' : 'missing_official' });
  });

  return { bankRowMatches, manualUpdates, droppedOverlapCount: bankRows.length - uniqueRows.length };
};
