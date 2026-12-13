// 對帳模組：上傳銀行對帳單（電子PDF/掃描PDF/照片都可以），跟自己記的帳核對。這個功能取代
// 了原本的「餵食帳單」(Scanner.tsx，2026-07-27移除)——差異在於餵食帳單假設「都是新交易，
// 猜完分類就整批新增」，完全不檢查是不是已經記過了；對帳則是「先跟已有資料比對，只有
// 真正遺漏的才要新增」，架構上更安全。
// 2026-08-11：支援同一期一次上傳多份檔案再一起比對——中華郵政會把同一期VISA明細拆成兩份
// PDF寄發，只上傳其中一份會讓另一份裡的交易被誤判成「官方紀錄一直沒出現」。
// 2026-12-13：一次可以上傳好幾家銀行。檔案一選好就先讀文字、猜是哪個帳戶（可以改），
// 同一個帳戶的檔案合併比對、不同帳戶各比各的；其中一家失敗不影響其他家，可以單獨重試。
// 同時開始記住「已經對過的」銀行資料列（見services/reconciliationService.ts開頭說明）。
import React, { useState, useRef, useMemo } from 'react';
import { Upload, Lock, Loader2, FileSearch, CheckCircle2, AlertTriangle, HelpCircle, Plus, Pencil, X, Copy, ChevronDown, ChevronUp } from 'lucide-react';
import { Account, Transaction, BankStatementRow, ReconciledBankRow, MerchantAlias, ReconcileStatus, L1Category, STANDARD_CATEGORIES } from '../types';
import { extractPdfText, renderPdfPages, looksLikeScannedPdf, looksLikeUndecodableCjkText, PdfPasswordRequiredError } from '../services/pdfTextExtractor';
import { analyzeBankStatementRows, analyzeBankStatementRowsFromImages } from '../services/geminiService';
import { isCtbcHistory, parseCtbcHistory } from '../services/ctbcHistoryParser';
import { reconcile, isCardOnlyStatement, toReconciledRow, IGNORED_TRANSACTION_ID, groupSplitTransactions, BankRowMatch, ReconcileResult } from '../services/reconciliationService';
import { guessAccountId, getPasswordRule } from '../services/accountGuessService';
import { findMerchantAliasCandidates, applyHistoricalCategory } from '../services/logicService';
import { RECONCILE_MAX_ESTIMATED_ROWS } from '../config/financialRules';
import { StatementPasswordRule, STATEMENT_PASSWORD_RULE_LABELS } from '../config/bankKeywords';
import { v4 as uuidv4 } from 'uuid';

// 從PDF抽出來的純文字裡，粗估「看起來像交易列」有幾筆——銀行對帳單不管哪家、
// 哪種格式，每一列交易幾乎一定會印一個日期(yyyy/mm/dd、mm/dd、yyyy-mm-dd都算)，
// 用這個當資料量的估計值，比「頁數」更貼近「AI一次要處理幾筆交易」這個真正的
// 風險指標，不會被字體大小/欄寬/銀行排版習慣這些跟資料量無關的因素誤導。
const estimateTransactionRowCount = (text: string): number => (text.match(/\d{2,4}[/\-.]\d{1,2}[/\-.]\d{1,2}/g) || []).length;

const dataUrlToArrayBuffer = (dataUrl: string): ArrayBuffer => {
  const base64 = dataUrl.split(',')[1] || '';
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
};

const readAsDataUrl = (file: File): Promise<string> => new Promise((resolve, reject) => {
  const fr = new FileReader();
  fr.onload = () => resolve(fr.result as string);
  fr.onerror = () => reject(new Error('檔案讀取失敗'));
  fr.readAsDataURL(file);
});

const describeRow = (row: Pick<BankStatementRow, 'rawDescription' | 'last4'>) =>
  row.rawDescription || (row.last4 ? `卡號末四碼 ${row.last4}` : '（銀行沒有提供商家描述）');

const signedAmount = (row: BankStatementRow) => `${row.flowType === 'debit' ? '-' : '+'}$${row.amount}`;

interface ReconcileViewProps {
  accounts: Account[];
  transactions: Transaction[];
  merchantAliases: MerchantAlias[];
  reconciledRows: ReconciledBankRow[];
  memoryError: boolean;
  passwordRules: Record<string, StatementPasswordRule>;
  onSavePasswordRule: (accountId: string, rule: StatementPasswordRule) => void;
  onRememberRows: (rows: ReconciledBankRow[]) => void;
  onForgetRow: (id: string) => void;
  onRefreshData: () => Promise<{ transactions: Transaction[]; reconciledRows: ReconciledBankRow[] }>;
  onAddFromBankRow: (prefilled: Transaction, row: BankStatementRow, accountId: string) => void;
  onEditTransaction: (tx: Transaction) => void;
  onApplyReconcileStatuses: (updates: { transactionId: string; status: ReconcileStatus }[]) => void;
  onOpenAccountsModal: () => void;
}

interface StatementFile {
  id: string;
  name: string;
  dataUrl: string;
  accountId: string;   // 空字串＝還沒選
  state: 'reading' | 'ready' | 'error';
  text?: string;       // 電子PDF抽出來的文字
  images?: string[];   // 照片，或文字讀不出來的PDF畫成的每頁圖片；跟text二選一
  error?: string;
}

interface AccountOutcome {
  accountId: string;
  result?: ReconcileResult;
  error?: string;
}

// 密碼視窗問的是哪一種：身分證字號（末六碼由App自己取）或其他密碼
type PasswordKind = 'id' | 'other';

const ReconcileView: React.FC<ReconcileViewProps> = ({
  accounts, transactions, merchantAliases, reconciledRows, memoryError, passwordRules, onSavePasswordRule, onRememberRows, onForgetRow, onRefreshData,
  onAddFromBankRow, onEditTransaction, onApplyReconcileStatuses, onOpenAccountsModal
}) => {
  const activeAccounts = accounts.filter(a => !a.isArchived);
  const accountById = useMemo(() => new Map<string, Account>(accounts.map((a): [string, Account] => [a.id, a])), [accounts]);
  const txById = useMemo(() => new Map<string, Transaction>(transactions.map((t): [string, Transaction] => [t.id, t])), [transactions]);
  // 分裝的交易：比對結果只指到代表的那一筆，顯示時要用整組總額，寫狀態時整組都要寫
  const splitGroupById = useMemo(
    () => new Map(groupSplitTransactions(transactions.filter(t => !t.deletedAt)).map((g): [string, typeof g] => [g.merged.id, g])),
    [transactions]
  );
  const isAccountReady = (a: Account) => a.postingDelayMin != null && a.postingDelayMax != null;

  const [files, setFiles] = useState<StatementFile[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [progress, setProgress] = useState<string | null>(null); // 有值＝正在比對
  const [error, setError] = useState<string | null>(null);
  const [outcomes, setOutcomes] = useState<AccountOutcome[] | null>(null);
  const [openRawAccountId, setOpenRawAccountId] = useState<string | null>(null);
  const [aliasPicker, setAliasPicker] = useState<{ row: BankStatementRow; accountId: string; candidates: { userMerchant: string; count: number }[] } | null>(null);
  const [showPasswordRules, setShowPasswordRules] = useState(false);

  // 已經讀成功的檔案結果（檔案id→資料列）。重試時直接拿來用，不再重讀一次、不浪費AI次數。
  const parsedRowsRef = useRef(new Map<string, BankStatementRow[]>());

  const isReading = files.some(f => f.state === 'reading');
  const isBusy = isReading || !!progress;
  const updateFile = (id: string, patch: Partial<StatementFile>) =>
    setFiles(prev => prev.map(f => f.id === id ? { ...f, ...patch } : f));

  // 各家銀行的PDF密碼不一樣（身分證全碼/末六碼/其他）。輸入過的只放在這個ref裡，離開這個
  // 畫面就消失，刻意不存進資料庫或瀏覽器——身分證字號是敏感資料，只存「規則」就夠用。
  const secretsRef = useRef<{ nationalId?: string; others: string[] }>({ others: [] });
  const [pdfPasswordPrompt, setPdfPasswordPrompt] = useState<{
    fileName: string; isRetry: boolean; kind: PasswordKind; resolve: (answer: { kind: PasswordKind; value: string } | null) => void;
  } | null>(null);
  const [pdfPasswordInput, setPdfPasswordInput] = useState('');
  const askForPdfPassword = (fileName: string, isRetry: boolean, kind: PasswordKind) => {
    setPdfPasswordInput('');
    return new Promise<{ kind: PasswordKind; value: string } | null>(resolve => setPdfPasswordPrompt({ fileName, isRetry, kind, resolve }));
  };
  const answerPdfPassword = (confirmed: boolean) => {
    const value = pdfPasswordInput.trim();
    if (!pdfPasswordPrompt || (confirmed && !value)) return;
    pdfPasswordPrompt.resolve(confirmed ? { kind: pdfPasswordPrompt.kind, value } : null);
    setPdfPasswordPrompt(null);
    setPdfPasswordInput('');
  };

  // 依帳戶的規則排出要試的密碼，規則對應的排最前面；其餘已知的也試，省得設定沒更新就被擋下來
  const passwordCandidates = (rule: StatementPasswordRule): string[] => {
    const { nationalId, others } = secretsRef.current;
    const full = nationalId ? [nationalId, nationalId.toLowerCase()] : [];
    const last6 = nationalId ? [nationalId.slice(-6)] : [];
    if (rule === 'id_full') return [...full, ...last6, ...others];
    if (rule === 'id_last6') return [...last6, ...full, ...others];
    return [...others, ...full, ...last6];
  };

  // pdf.js會把傳進去的ArrayBuffer轉移走，同一個buffer只能用一次，所以每次嘗試都重新產生一份
  // （2026-08-03踩過"Cannot perform Construct on a detached ArrayBuffer"）。
  const openPdf = async (file: StatementFile, rule: StatementPasswordRule) => {
    const tried = new Set<string | undefined>();
    const tryOpen = async (passwords: (string | undefined)[]) => {
      for (const pw of passwords) {
        if (tried.has(pw)) continue;
        tried.add(pw);
        try {
          return { ...await extractPdfText(dataUrlToArrayBuffer(file.dataUrl), pw), password: pw };
        } catch (err) {
          if (!(err instanceof PdfPasswordRequiredError)) throw err;
        }
      }
      return null;
    };

    let parsed = await tryOpen([undefined, ...passwordCandidates(rule)]);
    let kind: PasswordKind = rule === 'other' ? 'other' : 'id';
    for (let attempt = 0; !parsed && attempt < 4; attempt++) {
      const answer = await askForPdfPassword(file.name, attempt > 0, kind);
      if (!answer) throw new Error('沒有輸入密碼，打不開這份PDF');
      kind = answer.kind;
      const previous = secretsRef.current;
      secretsRef.current = kind === 'id'
        ? { ...previous, nationalId: answer.value.toUpperCase() }
        : { ...previous, others: [answer.value, ...previous.others] };
      parsed = await tryOpen(passwordCandidates(rule));
      if (!parsed) secretsRef.current = previous; // 打不開的不留著
    }
    if (!parsed) throw new Error('密碼一直不對');
    return parsed;
  };

  // 檔案一選好就先讀：電子PDF抽文字（不耗AI額度），順便拿內文猜是哪個帳戶。
  // 一份一份來，密碼視窗才不會同時跳好幾個。
  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked: File[] = Array.from(e.target.files || []);
    if (fileInputRef.current) fileInputRef.current.value = '';
    if (picked.length === 0) return;
    setError(null);
    setOutcomes(null);

    let loaded: StatementFile[];
    try {
      loaded = await Promise.all(picked.map(async (file): Promise<StatementFile> => ({
        id: uuidv4(), name: file.name, dataUrl: await readAsDataUrl(file),
        accountId: guessAccountId(activeAccounts, file.name) || '', state: 'reading',
      })));
    } catch (err: any) {
      setError(err?.message || '檔案讀取失敗');
      return;
    }
    // 內容一模一樣的檔案只留一份
    const seen = new Set(files.map(f => f.dataUrl));
    const fresh = loaded.filter(f => {
      if (seen.has(f.dataUrl)) return false;
      seen.add(f.dataUrl);
      return true;
    });
    if (fresh.length < loaded.length) setError(`有 ${loaded.length - fresh.length} 份檔案跟已選的內容一模一樣，已自動略過。`);
    setFiles(prev => [...prev, ...fresh]);

    const onlyAccountId = activeAccounts.length === 1 ? activeAccounts[0].id : '';
    for (const file of fresh) {
      try {
        if (file.dataUrl.startsWith('data:image/')) {
          updateFile(file.id, { state: 'ready', images: [file.dataUrl], accountId: file.accountId || onlyAccountId });
          continue;
        }
        const guessed = accountById.get(file.accountId);
        const parsed = await openPdf(file, guessed ? getPasswordRule(guessed, passwordRules) : 'id_full');
        // 中信歷史明細格式固定，程式直接解析，不用AI、沒有筆數上限
        if (isCtbcHistory(parsed.text)) {
          parsedRowsRef.current.set(file.id, parseCtbcHistory(parsed.text));
          updateFile(file.id, { state: 'ready', text: parsed.text, accountId: guessAccountId(activeAccounts, '中國信託') || onlyAccountId });
          continue;
        }
        // 掃描PDF沒有文字層；中信月結單這類字型解不出來的，日期/金額正常但中文整段消失。
        // 兩種都改走圖片辨識（見pdfTextExtractor.ts的說明）。
        const readable = !looksLikeScannedPdf(parsed) && !looksLikeUndecodableCjkText(parsed);
        // 資料量防呆：看估計筆數而不是頁數（頁數只是排版產物，容易誤擋正常月結單）
        const estimatedRows = readable ? estimateTransactionRowCount(parsed.text) : 0;
        if (estimatedRows > RECONCILE_MAX_ESTIMATED_ROWS) {
          throw new Error(`大約有 ${estimatedRows} 筆交易，資料量太大。一份最多支援約 ${RECONCILE_MAX_ESTIMATED_ROWS} 筆的月結單`);
        }
        updateFile(file.id, {
          state: 'ready',
          text: readable ? parsed.text : undefined,
          images: readable ? undefined : await renderPdfPages(dataUrlToArrayBuffer(file.dataUrl), parsed.password),
          accountId: guessAccountId(activeAccounts, file.name, parsed.text) || onlyAccountId,
        });
      } catch (err: any) {
        console.error('讀取對帳單失敗', err);
        updateFile(file.id, { state: 'error', error: err?.message || '讀取失敗，請確認檔案是否正確' });
      }
    }
  };

  const removeFile = (id: string) => { setFiles(prev => prev.filter(f => f.id !== id)); setOutcomes(null); };

  const handleReset = () => {
    setFiles([]);
    setOutcomes(null);
    setError(null);
    parsedRowsRef.current.clear();
  };

  const filesWithoutAccount = files.filter(f => f.state === 'ready' && !f.accountId);
  const usedAccountIds: string[] = [...new Set<string>(files.filter(f => f.state === 'ready' && f.accountId).map(f => f.accountId))];
  const notReadyAccounts = usedAccountIds.map(id => accountById.get(id)).filter((a): a is Account => !!a && !isAccountReady(a));
  const canParse = files.length > 0 && !isBusy && files.every(f => f.state === 'ready' && f.accountId) && notReadyAccounts.length === 0;

  // 不帶參數＝全部帳戶都跑；帶帳戶＝只重試那一家
  const handleParse = async (onlyAccountId?: string) => {
    if (!canParse) return;
    setError(null);
    const targets = onlyAccountId ? [onlyAccountId] : usedAccountIds;
    const total = files.filter(f => targets.includes(f.accountId)).length;
    const rowsByAccount = new Map<string, BankStatementRow[]>();
    const done: AccountOutcome[] = [];
    let current = 0;

    for (const accountId of targets) {
      const account = accountById.get(accountId)!;
      try {
        // 同一個帳戶的檔案要全部讀成功才比對，少一份就會把那份裡的交易誤判成官方沒出現
        const bankRows: BankStatementRow[] = [];
        const failures: string[] = [];
        let readCount = 0;
        for (const file of files.filter(f => f.accountId === accountId)) {
          current += 1;
          const label = `正在讀第 ${current}／${total} 份（${account.name}）`;
          setProgress(`${label}...`);
          const onWait = (seconds: number) => setProgress(`${label}：AI 每分鐘次數到上限，等 ${seconds} 秒後自動繼續，請留在這一頁`);
          let rows = parsedRowsRef.current.get(file.id);
          if (!rows) {
            try {
              rows = file.text ? await analyzeBankStatementRows(file.text, onWait) : await analyzeBankStatementRowsFromImages(file.images || [], onWait);
              parsedRowsRef.current.set(file.id, rows);
            } catch (err: any) {
              // 這份失敗就先記著，同一家剩下的照樣讀完存起來，重試時只需要補讀失敗的
              failures.push(`「${file.name}」${err?.message || '讀取失敗，請稍後重試'}`);
              continue;
            }
          }
          // 每次比對都給新的id：id會被當成「已對帳紀錄」的key，改選帳戶重跑時不能沿用舊的
          readCount += rows.length;
          // 「新開戶 $0」這種沒有進出的列不用對
          bankRows.push(...rows.filter(r => r.amount !== 0).map(r => ({ ...r, id: uuidv4(), sourceFileId: file.id })));
        }
        if (failures.length > 0) throw new Error(`${failures.join('；')}。${bankRows.length > 0 ? '其他已讀好的不會重讀。' : ''}`);
        if (readCount === 0) throw new Error('沒有讀到任何交易資料，請確認檔案內容');
        rowsByAccount.set(accountId, bankRows);
      } catch (err: any) {
        console.error('對帳解析失敗', err);
        done.push({ accountId, error: err?.message || '解析失敗，請重試' });
      }
    }

    // 檔案都讀完才去拿最新的記帳來比（讀檔可能要等好幾分鐘，這段時間也可能又改了）
    setProgress('正在跟最新的記帳比對...');
    let latest: Awaited<ReturnType<typeof onRefreshData>>;
    try {
      latest = await onRefreshData();
    } catch (err) {
      console.error('重新讀取記帳失敗', err);
      setError('讀不到最新的記帳資料，請確認網路後再按一次。對帳單已經讀好，不會重讀。');
      setProgress(null);
      return;
    }
    for (const [accountId, bankRows] of rowsByAccount) {
      try {
        done.push({ accountId, result: reconcile(accountById.get(accountId)!, bankRows, latest.transactions, latest.reconciledRows) });
      } catch (err: any) {
        console.error('對帳比對失敗', err);
        done.push({ accountId, error: err?.message || '比對失敗，請重試' });
      }
    }
    done.sort((a, b) => targets.indexOf(a.accountId) - targets.indexOf(b.accountId));
    const latestById = new Map<string, Transaction>(latest.transactions.map((t): [string, Transaction] => [t.id, t]));
    const latestGroups = new Map<string, string[]>(groupSplitTransactions(latest.transactions.filter(t => !t.deletedAt)).map((g): [string, string[]] => [g.merged.id, g.ids]));

    // 帳戶互轉會同時出現在兩家銀行，任何一家對到就算對到，不能被另一家的結果蓋掉
    const matchedIds = new Set<string>();
    const remember: ReconciledBankRow[] = [];
    done.forEach(({ accountId, result }) => result?.bankRowMatches.forEach(m => {
      if (m.status !== 'matched' || !m.matchedTransactionId) return;
      matchedIds.add(m.matchedTransactionId);
      remember.push(toReconciledRow(m.bankRow, accountId, m.matchedTransactionId));
    }));
    const finalOutcomes = done.map(o => o.result
      ? { ...o, result: { ...o.result, manualUpdates: o.result.manualUpdates.filter(u => !matchedIds.has(u.transactionId)) } }
      : o);
    const newStatus = new Map<string, ReconcileStatus>();
    finalOutcomes.forEach(o => o.result?.manualUpdates.forEach(u => newStatus.set(u.transactionId, u.status)));
    matchedIds.forEach(id => newStatus.set(id, 'matched'));
    // 只送真的有變化的，避免無意義的重複寫入
    onApplyReconcileStatuses([...newStatus]
      .flatMap(([id, status]) => (latestGroups.get(id) || [id]).map((x): [string, ReconcileStatus] => [x, status]))
      .filter(([id, status]) => latestById.get(id)?.reconcileStatus !== status)
      .map(([transactionId, status]) => ({ transactionId, status })));
    onRememberRows(remember);

    setOutcomes(prev => onlyAccountId && prev
      ? prev.map(o => finalOutcomes.find(d => d.accountId === o.accountId) || o)
      : finalOutcomes);
    setProgress(null);
  };

  const commitAddFromRow = (row: BankStatementRow, accountId: string, merchantName?: string) => {
    const l1 = row.flowType === 'credit' ? L1Category.INCOME : L1Category.VARIABLE;
    const draft: Transaction = {
      id: uuidv4(),
      date: row.date,
      merchant: merchantName || '',
      originalText: row.rawDescription || '',
      amount: row.amount,
      type: row.flowType === 'credit' ? 'income' : 'expense',
      accountId,
      category: { l1, l2: STANDARD_CATEGORIES[l1][0], l3: '' },
      confidence: 1,
      isVerified: true,
      isSplit: false,
    };
    // 商家名稱確定的話，套用這個商家過去記過的分類/收支類型（原本是餵食帳單專用的邏輯，
    // 移除餵食帳單後改給這裡用，行為不變：同一家店這次一樣直接帶出上次的分類，不用重選）。
    onAddFromBankRow(applyHistoricalCategory(draft, transactions), row, accountId);
    setAliasPicker(null);
  };

  const handleAddMissingManual = (row: BankStatementRow, accountId: string) => {
    const candidates = findMerchantAliasCandidates(row.rawDescription, merchantAliases, accountId);
    if (candidates.length >= 2) {
      setAliasPicker({ row, accountId, candidates });
    } else {
      commitAddFromRow(row, accountId, candidates[0]?.userMerchant);
    }
  };

  // 比對完之後才處理掉的列（「新增這筆」已存檔、或確認是同一筆），直接從待處理清單消失
  const rememberedIds = useMemo(() => new Set(reconciledRows.map(r => r.id)), [reconciledRows]);

  const ignoredIds = useMemo(() => new Set(reconciledRows.filter(r => r.transactionId === IGNORED_TRANSACTION_ID).map(r => r.id)), [reconciledRows]);

  const renderOutcome = ({ accountId, result, error: accountError }: AccountOutcome) => {
    const accountName = accountById.get(accountId)?.name;
    if (!result) {
      return (
        <div key={accountId} className="p-5 bg-rose-50 border border-rose-100 rounded-3xl flex items-center justify-between gap-4">
          <div className="min-w-0">
            <h3 className="font-extrabold text-slate-700">{accountName}</h3>
            <p className="text-sm font-bold text-rose-500 break-words">{accountError}</p>
          </div>
          <button onClick={() => handleParse(accountId)} disabled={isBusy} className="px-4 py-2 bg-rose-400 text-white rounded-xl font-bold text-sm hover:bg-rose-500 transition shrink-0 disabled:opacity-40">重試這家</button>
        </div>
      );
    }

    const isSettled = (m: BankRowMatch) => m.status === 'matched' || rememberedIds.has(m.bankRow.id);
    const alreadyCount = result.bankRowMatches.filter(m => m.status === 'already').length;
    const matchedCount = result.bankRowMatches.filter(m => m.status !== 'already' && isSettled(m) && !ignoredIds.has(m.bankRow.id)).length;
    const ignoredRows = result.bankRowMatches.filter(m => ignoredIds.has(m.bankRow.id));
    const missingRows = result.bankRowMatches.filter(m => m.status === 'missing_manual' && !isSettled(m));
    const duplicateRows = result.bankRowMatches.filter(m => m.status === 'maybe_duplicate' && !isSettled(m));
    const pendingCount = result.manualUpdates.filter(u => u.status === 'pending_settlement').length;
    const missingOfficialTxs = result.manualUpdates
      .filter(u => u.status === 'missing_official')
      .map(u => splitGroupById.get(u.transactionId)?.merged || txById.get(u.transactionId))
      .filter((t): t is Transaction => !!t);
    const showRaw = openRawAccountId === accountId;
    const cardOnly = isCardOnlyStatement(accountById.get(accountId)!, result.bankRowMatches.map(m => m.bankRow));

    return (
      <section key={accountId} className="p-4 md:p-6 border border-sky-100 rounded-[32px] space-y-5">
        <h3 className="text-lg font-extrabold text-slate-700">{accountName}</h3>
        <div className="grid grid-cols-3 gap-2 md:gap-3">
          <div className="p-3 md:p-4 bg-emerald-50 rounded-2xl border border-emerald-100">
            <p className="text-xs font-bold text-emerald-500 flex items-center gap-1"><CheckCircle2 className="hidden md:block w-3.5 h-3.5 shrink-0" />這次對到</p>
            <p className="text-2xl font-extrabold text-emerald-600">{matchedCount}</p>
          </div>
          <div className="p-3 md:p-4 bg-slate-50 rounded-2xl border border-slate-100">
            <p className="text-xs font-bold text-slate-400">之前就對過</p>
            <p className="text-2xl font-extrabold text-slate-500">{alreadyCount}</p>
          </div>
          <div className="p-3 md:p-4 bg-amber-50 rounded-2xl border border-amber-100">
            <p className="text-xs font-bold text-amber-500">等待入帳</p>
            <p className="text-2xl font-extrabold text-amber-600">{pendingCount}</p>
          </div>
        </div>
        {result.droppedOverlapCount > 0 && (
          <p className="text-xs text-slate-400">這幾份檔案的期間有重疊，重複的 {result.droppedOverlapCount} 筆只算一次。</p>
        )}

        {cardOnly && (
          <p className="p-3 bg-sky-50 rounded-2xl text-xs font-bold text-sky-600">中信每月對帳單只印刷卡和網銀轉帳，轉入、儲值、街口、淘寶扣款都不會列，所以這次沒有核對這些。要一起核對，請改上傳網銀下載的「歷史明細」。</p>
        )}

        {/* 只給結果、不給依據等於要她盲目相信程式判斷，所以銀行原始資料要能逐筆攤開對照 */}
        <div>
          <button onClick={() => setOpenRawAccountId(showRaw ? null : accountId)} className="w-full flex items-center justify-between p-3 bg-slate-50 hover:bg-slate-100 rounded-2xl transition text-sm font-bold text-slate-500">
            <span>查看對帳單的完整原始資料（{result.bankRowMatches.length}筆，逐筆核對用）</span>
            {showRaw ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
          </button>
          {showRaw && (
            <div className="mt-2 space-y-1.5 max-h-96 overflow-y-auto pr-1">
              {result.bankRowMatches.map(m => {
                const settled = isSettled(m);
                const already = m.status === 'already';
                const ignored = ignoredIds.has(m.bankRow.id) || (already && m.matchedTransactionId === IGNORED_TRANSACTION_ID);
                const tx = m.matchedTransactionId ? txById.get(m.matchedTransactionId) : undefined;
                const tone = already ? 'bg-slate-50 border-slate-100' : settled ? 'bg-emerald-50/50 border-emerald-100' : 'bg-rose-50/50 border-rose-100';
                return (
                  <div key={m.bankRow.id} className={`p-2.5 rounded-xl border flex items-center justify-between gap-3 text-xs ${tone}`}>
                    <div className="min-w-0">
                      <p className="font-bold text-slate-600">{m.bankRow.date} · {signedAmount(m.bankRow)}</p>
                      <p className="text-slate-400 truncate">{describeRow(m.bankRow)}</p>
                    </div>
                    <div className="text-right shrink-0">
                      {ignored ? <p className="font-bold text-slate-400">不用記</p>
                        : already ? <p className="font-bold text-slate-500">之前就對過</p>
                        : settled ? <p className="font-bold text-emerald-600">✓ 已對到</p>
                        : <p className="font-bold text-rose-500">{m.status === 'maybe_duplicate' ? '可能重複（見下方）' : '沒對到（見下方）'}</p>}
                      {(already || m.status === 'matched') && tx && <p className="text-slate-400">{tx.date}・{tx.merchant || '（沒有商家名稱）'}</p>}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {duplicateRows.length > 0 && (
          <div>
            <h4 className="font-extrabold text-violet-500 mb-1 flex items-center gap-1"><Copy className="w-4 h-4" />可能是對過的同一筆（{duplicateRows.length}）</h4>
            <p className="text-xs text-slate-400 mb-2">金額一樣，但銀行這次印的日期或文字不同，請你確認一下</p>
            <div className="space-y-2">
              {duplicateRows.map(m => {
                const tx = txById.get(m.matchedTransactionId!);
                return (
                  <div key={m.bankRow.id} className="p-3 bg-white border border-violet-100 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="font-bold text-slate-700">{m.bankRow.date} · {signedAmount(m.bankRow)}</p>
                      <p className="text-xs text-slate-400 truncate">{describeRow(m.bankRow)}</p>
                      <p className="text-xs text-violet-400 mt-1">對過的是：{m.similarRow?.date} {m.similarRow?.rawDescription}{tx && `（你記的「${tx.merchant || '沒有商家名稱'}」）`}</p>
                    </div>
                    <div className="flex gap-2 shrink-0">
                      <button onClick={() => onRememberRows([toReconciledRow(m.bankRow, accountId, m.matchedTransactionId!)])} className="px-4 py-2 bg-violet-400 text-white rounded-xl font-bold text-sm hover:bg-violet-500 transition">是同一筆</button>
                      <button onClick={() => handleAddMissingManual(m.bankRow, accountId)} className="px-4 py-2 border border-slate-200 text-slate-500 rounded-xl font-bold text-sm hover:bg-slate-50 transition">不是，新增</button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {missingRows.length > 0 && (
          <div>
            <h4 className="font-extrabold text-rose-500 mb-1 flex items-center gap-1"><AlertTriangle className="w-4 h-4" />官方有紀錄，你可能忘了記（{missingRows.length}）</h4>
            <p className="text-xs text-slate-400 mb-2">每一筆點「新增這筆」直接開新增交易表單，資料先幫你帶好。刷了又退、店員開錯這種，點「不用記」，以後不會再列出來</p>
            <div className="space-y-2">
              {missingRows.map(({ bankRow: row }) => (
                <div key={row.id} className="p-3 bg-white border border-rose-100 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="font-bold text-slate-700">{row.date} · {signedAmount(row)}</p>
                    <p className="text-xs text-slate-400 truncate">{describeRow(row)}</p>
                  </div>
                  <div className="flex gap-2 shrink-0">
                    <button onClick={() => handleAddMissingManual(row, accountId)} className="px-4 py-2 bg-rose-400 text-white rounded-xl font-bold text-sm hover:bg-rose-500 transition flex items-center gap-1"><Plus className="w-4 h-4" />新增這筆</button>
                    <button onClick={() => onRememberRows([toReconciledRow(row, accountId, IGNORED_TRANSACTION_ID)])} className="px-4 py-2 border border-slate-200 text-slate-500 rounded-xl font-bold text-sm hover:bg-slate-50 transition">不用記</button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {ignoredRows.length > 0 && (
          <div className="p-3 bg-slate-50 rounded-2xl space-y-1.5">
            <p className="text-xs font-bold text-slate-400">已標成不用記（{ignoredRows.length}）</p>
            {ignoredRows.map(({ bankRow: row }) => (
              <div key={row.id} className="flex items-center justify-between gap-3 text-xs">
                <p className="text-slate-500 truncate">{row.date} · {signedAmount(row)} · {describeRow(row)}</p>
                <button onClick={() => onForgetRow(row.id)} className="font-bold text-sky-500 hover:text-sky-600 shrink-0 p-1">復原</button>
              </div>
            ))}
          </div>
        )}

        {missingOfficialTxs.length > 0 && (
          <div>
            <h4 className="font-extrabold text-orange-500 mb-1 flex items-center gap-1"><HelpCircle className="w-4 h-4" />你記了，但官方紀錄一直沒出現（{missingOfficialTxs.length}）</h4>
            <p className="text-xs text-slate-400 mb-2">可能是日期或金額打錯了，點進去可以確認/修改</p>
            <div className="space-y-2">
              {missingOfficialTxs.map(t => (
                <button key={t.id} onClick={() => onEditTransaction(t)} className="w-full p-3 bg-white border border-orange-100 rounded-2xl flex items-center justify-between gap-3 hover:border-orange-300 transition text-left">
                  <div className="min-w-0">
                    <p className="font-bold text-slate-700">{t.date} · {t.merchant || '（沒有商家名稱）'}</p>
                    <p className="text-xs text-slate-400">${t.amount}</p>
                  </div>
                  <Pencil className="w-4 h-4 text-slate-300 shrink-0" />
                </button>
              ))}
            </div>
          </div>
        )}

        {missingRows.length === 0 && duplicateRows.length === 0 && missingOfficialTxs.length === 0 && (
          <p className="text-center text-emerald-500 font-bold py-2">全部對得上，這個帳戶沒有問題喵～</p>
        )}
      </section>
    );
  };

  return (
    <div className="p-4 md:p-8 bg-white rounded-[40px] shadow-xl shadow-orange-50/50 border border-orange-50 min-h-[600px]">
      <h2 className="text-2xl font-extrabold text-slate-700 mb-2 flex items-center gap-3">
        <div className="p-3 bg-sky-100 rounded-2xl text-sky-500"><FileSearch className="w-6 h-6" /></div>
        餵食核對
      </h2>
      <p className="text-sm text-slate-400 mb-6 ml-1">上傳銀行月結單，用日期和金額跟你記的帳互相核對。對過的會記住，下個月不會再列一次。</p>

      {memoryError && (
        <div className="mb-6 p-4 bg-amber-50 border border-amber-100 rounded-2xl text-sm font-bold text-amber-600">
          「記住已對帳」目前連不上資料庫，這次對過的紀錄重新整理後可能會消失。
        </div>
      )}

      {files.length === 0 ? (
        <button
          type="button"
          className="w-full border-4 border-dashed border-sky-100 rounded-[40px] p-8 md:p-12 flex flex-col items-center justify-center hover:bg-sky-50/30 hover:border-sky-200 transition duration-300 group bg-[#FFFBF5]"
          onClick={() => fileInputRef.current?.click()}
        >
          <div className="w-20 h-20 bg-white rounded-full flex items-center justify-center mb-4 shadow-sm group-hover:scale-110 transition-transform"><Upload className="w-9 h-9 text-sky-400" /></div>
          <p className="text-lg text-slate-600 font-extrabold">點擊上傳對帳單</p>
          <p className="text-sm text-slate-400 mt-2 text-center font-medium">PDF、掃描檔、拍照都可以。不同銀行的可以一次全選，會自動分帳戶</p>
        </button>
      ) : (
        <div>
          <div className="space-y-2 mb-3">
            {files.map(f => (
              <div key={f.id} className={`p-3 border rounded-2xl ${f.state === 'error' ? 'bg-rose-50 border-rose-100' : 'bg-sky-50/50 border-sky-100'}`}>
                <div className="flex items-center gap-3">
                  {f.state === 'reading' ? <Loader2 className="w-5 h-5 text-sky-400 shrink-0 animate-spin" /> : <FileSearch className="w-5 h-5 text-sky-400 shrink-0" />}
                  <div className="flex-1 min-w-0 flex flex-col sm:flex-row sm:items-center gap-2">
                    <p className="flex-1 min-w-0 font-bold text-slate-600 truncate text-sm">{f.name}</p>
                    {f.state === 'ready' && (
                      <select
                        value={f.accountId}
                        disabled={isBusy}
                        aria-label={`${f.name} 的帳戶`}
                        onChange={e => { updateFile(f.id, { accountId: e.target.value }); setOutcomes(null); }}
                        className={`w-full sm:w-56 p-2 bg-white border rounded-xl font-bold text-sm outline-none focus:border-sky-300 ${f.accountId ? 'border-slate-100 text-slate-600' : 'border-amber-300 text-amber-500'}`}
                      >
                        <option value="">這是哪個帳戶？</option>
                        {activeAccounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                      </select>
                    )}
                  </div>
                  <button onClick={() => removeFile(f.id)} disabled={isBusy} aria-label={`移除 ${f.name}`} className="p-1.5 hover:bg-white rounded-full text-slate-400 hover:text-rose-400 transition shrink-0 disabled:opacity-30"><X className="w-4 h-4" /></button>
                </div>
                {f.error && <p className="text-xs font-bold text-rose-500 mt-2">{f.error}。請移除這份，確認後再重新上傳。</p>}
              </div>
            ))}
          </div>
          <div className="flex gap-2">
            <button onClick={() => fileInputRef.current?.click()} disabled={isBusy} className="flex-1 py-2.5 border-2 border-dashed border-sky-200 rounded-2xl text-sky-400 font-bold text-sm hover:bg-sky-50 transition disabled:opacity-40">+ 再加檔案</button>
            <button onClick={handleReset} disabled={isBusy} className="px-4 py-2.5 text-slate-400 font-bold text-sm hover:text-rose-400 transition disabled:opacity-40">清空重來</button>
          </div>
        </div>
      )}
      <input type="file" ref={fileInputRef} onChange={handleFileChange} className="hidden" accept="application/pdf,image/*" multiple />

      <div className="mt-4">
        <button onClick={() => setShowPasswordRules(v => !v)} className="flex items-center gap-1.5 text-sm font-bold text-slate-400 hover:text-sky-500 transition">
          <Lock className="w-4 h-4" />各銀行的 PDF 密碼設定{showPasswordRules ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
        </button>
        {showPasswordRules && (
          <div className="mt-2 p-4 bg-[#FFFBF5] border border-slate-100 rounded-2xl">
            <p className="text-xs text-slate-400 mb-3">這裡只記規則。身分證字號和密碼在開檔時才問，不會儲存，離開這一頁就清掉。</p>
            <div className="space-y-2">
              {activeAccounts.filter(a => a.type !== 'cash').map(a => (
                <label key={a.id} className="flex items-center justify-between gap-3">
                  <span className="text-sm font-bold text-slate-600 truncate">{a.name}</span>
                  <select
                    value={getPasswordRule(a, passwordRules)}
                    onChange={e => onSavePasswordRule(a.id, e.target.value as StatementPasswordRule)}
                    className="p-2 bg-white border border-slate-100 rounded-xl font-bold text-sm text-slate-600 outline-none focus:border-sky-300 shrink-0"
                  >
                    {Object.entries(STATEMENT_PASSWORD_RULE_LABELS).map(([rule, label]) => <option key={rule} value={rule}>{label}</option>)}
                  </select>
                </label>
              ))}
            </div>
          </div>
        )}
      </div>

      {notReadyAccounts.length > 0 && (
        <div className="mt-4 p-5 bg-amber-50 border border-amber-100 rounded-3xl flex items-center justify-between gap-4">
          <p className="text-sm font-bold text-amber-600">「{notReadyAccounts.map(a => a.name).join('、')}」還沒設定入帳延遲天數，要先設定才能核對。</p>
          <button onClick={onOpenAccountsModal} className="px-4 py-2 bg-amber-400 text-white rounded-xl font-bold text-sm hover:bg-amber-500 transition shrink-0">去設定</button>
        </div>
      )}

      {files.length > 0 && !outcomes && (
        <>
          {filesWithoutAccount.length > 0 && !isReading && (
            <p className="mt-4 text-sm font-bold text-amber-500">還有 {filesWithoutAccount.length} 份檔案看不出是哪個帳戶，請先選好。</p>
          )}
          <button onClick={() => handleParse()} disabled={!canParse} className={`w-full mt-4 py-4 bg-gradient-to-r from-sky-400 to-blue-400 text-white rounded-2xl font-bold text-lg shadow-lg shadow-sky-100 hover:shadow-sky-200 transition flex justify-center items-center gap-3 ${!canParse && !isBusy ? 'opacity-40' : ''}`}>
            {progress ? <><Loader2 className="w-5 h-5 animate-spin shrink-0" />{progress}</>
              : isReading ? <><Loader2 className="w-5 h-5 animate-spin" />正在讀檔案...</>
              : <><FileSearch className="w-5 h-5" />開始比對</>}
          </button>
        </>
      )}

      {error && (
        <div className="mt-4 p-4 bg-rose-50 border border-rose-100 rounded-2xl text-sm font-bold text-rose-500">{error}</div>
      )}

      {outcomes && (
        <div className="space-y-5 mt-6">
          {progress && <p className="text-sm font-bold text-sky-500 flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" />{progress}</p>}
          {outcomes.map(renderOutcome)}
          <div className="p-4 bg-sky-50 border border-sky-100 rounded-3xl flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <p className="text-sm font-bold text-sky-600">改好記帳後按這裡，會用最新的資料再比一次，不用重新上傳。</p>
            <button onClick={() => handleParse()} disabled={!canParse} className="px-4 py-2 bg-sky-400 text-white rounded-xl font-bold text-sm hover:bg-sky-500 transition shrink-0 disabled:opacity-40">重新比對</button>
          </div>
        </div>
      )}

      {pdfPasswordPrompt && (
        <div className="fixed inset-0 z-[110] flex items-center justify-center bg-slate-900/40 backdrop-blur-sm p-4">
          <div className="bg-white rounded-[32px] shadow-2xl p-6 w-full max-w-sm">
            <div className="flex items-center gap-3 mb-4">
              <div className="p-2.5 bg-sky-100 text-sky-500 rounded-2xl"><Lock className="w-5 h-5" /></div>
              <h3 className="font-extrabold text-slate-700 text-lg">PDF有密碼保護</h3>
            </div>
            <p className="text-sm font-bold text-slate-500 mb-3 break-all">{pdfPasswordPrompt.fileName}</p>
            <div className="grid grid-cols-2 gap-2 mb-3">
              {(['id', 'other'] as const).map(kind => (
                <button
                  key={kind}
                  onClick={() => setPdfPasswordPrompt({ ...pdfPasswordPrompt, kind })}
                  className={`py-2 rounded-xl font-bold text-sm border transition ${pdfPasswordPrompt.kind === kind ? 'bg-sky-50 border-sky-300 text-sky-500' : 'border-slate-100 text-slate-400 hover:bg-slate-50'}`}
                >
                  {kind === 'id' ? '身分證字號' : '其他密碼'}
                </button>
              ))}
            </div>
            {pdfPasswordPrompt.isRetry && <p className="text-xs text-rose-500 font-bold mb-3">打不開，請再試一次</p>}
            <input
              type="password"
              autoFocus
              autoComplete="off"
              value={pdfPasswordInput}
              onChange={e => setPdfPasswordInput(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') answerPdfPassword(true); }}
              placeholder={pdfPasswordPrompt.kind === 'id' ? '完整身分證字號' : '這份PDF的開啟密碼'}
              className="w-full p-4 bg-[#FFFBF5] border border-slate-200 rounded-2xl font-bold text-slate-700 focus:ring-2 focus:ring-sky-200 outline-none mb-2"
            />
            <p className="text-xs text-slate-400 mb-4">{pdfPasswordPrompt.kind === 'id' && '輸入完整的就好，只要末六碼的銀行會自動取。'}不會儲存。</p>
            <div className="flex gap-3">
              <button onClick={() => answerPdfPassword(false)} className="flex-1 py-3 bg-slate-100 text-slate-500 rounded-2xl font-bold hover:bg-slate-200 transition">取消</button>
              <button onClick={() => answerPdfPassword(true)} disabled={!pdfPasswordInput.trim()} className="flex-1 py-3 bg-sky-400 text-white rounded-2xl font-bold hover:bg-sky-500 transition disabled:opacity-40">確認</button>
            </div>
          </div>
        </div>
      )}

      {aliasPicker && (
        <div className="fixed inset-0 z-[110] flex items-center justify-center bg-slate-900/40 backdrop-blur-sm p-4">
          <div className="bg-white rounded-[32px] shadow-2xl p-6 w-full max-w-sm">
            <h3 className="font-extrabold text-slate-700 text-lg mb-1">這筆是哪家店？</h3>
            <p className="text-xs text-slate-400 mb-4">
              銀行顯示「{aliasPicker.row.rawDescription}」，過去對應過好幾種不同商家，選一個或自己填：
            </p>
            <div className="space-y-2 mb-4">
              {aliasPicker.candidates.map(c => (
                <button
                  key={c.userMerchant}
                  onClick={() => commitAddFromRow(aliasPicker.row, aliasPicker.accountId, c.userMerchant)}
                  className="w-full flex justify-between items-center p-3 bg-[#FFFBF5] border border-slate-100 rounded-2xl hover:border-sky-300 transition text-left"
                >
                  <span className="font-bold text-slate-700">{c.userMerchant}</span>
                  <span className="text-xs text-slate-400">{c.count}次</span>
                </button>
              ))}
            </div>
            <button onClick={() => commitAddFromRow(aliasPicker.row, aliasPicker.accountId)} className="w-full py-3 border-2 border-dashed border-slate-200 rounded-2xl text-slate-400 font-bold hover:border-slate-300 hover:text-slate-500 transition">
              都不是，我自己填
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

export default ReconcileView;
