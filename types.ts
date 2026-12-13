
// 'transfer' 是帳戶間的資金移動（例如提款、儲值電子支付），不算收入也不算支出，
// 各項財務計算(logicService.ts)都用明確的 === 'income' / === 'expense' 判斷，'transfer' 自然不會被算進去。
export type TransactionType = 'income' | 'expense' | 'transfer';

// L1Category / CATEGORY_LABELS / STANDARD_CATEGORIES 已搬到 config/categories.ts，
// 想新增/修改分類選項請去那個檔案編輯。這裡保留 import + re-export，讓其他檔案的 import 路徑不用改。
import { L1Category, CATEGORY_LABELS, STANDARD_CATEGORIES } from './config/categories';
export { L1Category, CATEGORY_LABELS, STANDARD_CATEGORIES };

export interface CategoryHierarchy {
  l1: L1Category;
  l2: string;
  l3: string;
}

// 帳戶：使用者自訂清單，不是寫死的銀行清單。
// 型別順序刻意照「誰是真正的錢、誰是衍生出來的」排：
// 現金/銀行帳戶/信用卡 是原始金流；電子支付錢包（LINE Pay Money、全支付、悠遊付）是要先儲值進去的獨立餘額，
// 儲值可以來自任何一個銀行帳戶/信用卡，不是固定綁死一個來源；
// 實體儲值卡（悠遊卡、點點卡）又是更下游、有些甚至只能從電子支付錢包加值（例如悠遊卡只能從悠遊付加值，不能直接刷銀行帳戶）。
// 因此帳戶之間不設「固定連結」欄位，儲值/加值一律用交易紀錄裡的「轉帳」型態表示（見 Transaction.type === 'transfer'，之後會實作），
// 每一筆儲值可以自由選來源帳戶，符合實際狀況（LINE Pay Money、全支付都能綁多家銀行/多張卡）。
export type AccountType = 'cash' | 'bank_debit' | 'bank_credit' | 'e_wallet' | 'stored_value';

export interface Account {
  id: string;
  name: string;              // 自訂顯示名稱，如「中國信託簽帳卡」
  institution: string;       // 自由文字，如「中國信託」「LINE Pay」
  type: AccountType;
  currency: string;
  isArchived: boolean;
  postingDelayMin?: number;  // 對帳用：預期入帳延遲最短天數（選填，沒填代表這個帳戶還沒設定好，不能拿來對帳）
  postingDelayMax?: number;  // 對帳用：預期入帳延遲最長天數
}

// 一筆折扣明細，例如 { label: 'LINE POINT', amount: 40 }
export interface Discount {
  label: string;
  amount: number;
  // 這個折扣是折在哪些品項上（品項名稱，可以多個）。留空＝整筆的折扣，分裝時按品項金額比例分攤。
  // 2026-10-19 Ivy：全家「兩個吐司(兩件8折)+預購積木」，折扣只屬於兩個吐司，不能攤到積木上。
  appliesTo?: string[];
}

// 特殊交易性質標記：代購（幫別人買/別人幫忙買）、工作代墊（先墊付，之後跟公司/主管報帳）、
// 借貸（單純借錢給別人/跟別人借錢，不是買東西）。
// 只做輕量標記＋顯示用，真正的分帳/結清計算(欠多少、還了沒)是靠「共同支出/代墊分帳」
// 功能(SharedExpense)，這裡只負責讓這幾筆在畫面上跟一般支出區分開來、並解鎖那個功能的入口。
// 2026-08-03新增'personal_loan'：Ivy記「借廖妤甄$500」時發現代購/工作代墊都不合適，
// 借錢本身不是「代替誰買東西」也不是「先墊工作費用」，是獨立的第三種情境。
export interface SpecialTag {
  type: 'proxy_purchase' | 'work_advance' | 'personal_loan'; // 代購 / 工作代墊 / 借貸
  counterparty?: string; // 代購人是誰／之後要跟誰報帳／借貸對象是誰（選填，不重要時可以不寫）
  note?: string; // 額外說明，例如「已打統編」「0313批次」
}

// 一筆品項，例如 { name: '吉拿棒' } 或 { name: '小卡鐳塔', unitPrice: 18.69, quantity: 9, note: '日幣4.2×匯率4.45' }。
// 2026-08-31新增subItems：套餐/組合類品項用，例如一張票券發票裡「票價/手續費/信用卡手續費」
// 其實是同一次購買的三個組成部分，或餐廳「兩人套餐」底下的主餐/白飯/飲料——不該顯示成
// 好幾個平行的獨立品項，而是「一個品項底下有幾個子項目」。子品項本身也是TransactionItem
// （只用到name/unitPrice/quantity/note這幾個欄位，不會再往下多一層），unitPrice留空代表
// 「這個子項目不單獨標價」，只是列出來說明套餐內含什麼；父層品項的unitPrice留空時，畫面上
// 會自動加總有標價的子項目當作合計金額。
export interface TransactionItem {
  name: string;
  unitPrice?: number; // 單價（選填，已換算成台幣）
  quantity?: number; // 數量（選填，沒填視為1）
  note?: string; // 額外說明（選填，例如匯率換算依據、代購批次）
  subItems?: TransactionItem[]; // 套餐/組合的子項目（選填）
  // 分裝用：這個品項歸到哪個分類（只在填資料時開了「分裝」才會用到）。2026-10-19重做分裝：
  // 分裝改成在填資料時就對每個品項選分類，存檔時同分類的品項併成一筆子交易，沒有「主項目」。
  splitCategory?: CategoryHierarchy;
}

export interface Transaction {
  id: string;
  date: string; // ISO Date string YYYY-MM-DD
  merchant: string; // 商家名稱（真正的商家本體，例如遊戲儲值就算是透過Google Play/MyCard付款，
                     // 這裡也應該填遊戲名稱本身，而不是帳單上顯示的付款通道名稱）
  items?: TransactionItem[]; // 品項清單（選填），一筆交易買了多樣商品時用
  note?: string; // 備註，不屬於任何品項的額外說明文字，跟商家名稱分開存
  originalText: string; // Raw OCR text for audit
  amount: number; // 實付金額（所有財務計算都用這個欄位，等於 grossAmount 扣掉 discounts 加總）
  grossAmount?: number; // 原始金額（折扣前）。沒有折扣時可以不填，視同等於 amount
  discounts?: Discount[]; // 折扣明細（選填），例如 [{label:'LINE POINT', amount:40}, {label:'會員折扣', amount:10}]
  specialTag?: SpecialTag; // 代購/工作代墊等特殊性質標記（選填）
  type: TransactionType; // New field for Income/Expense
  accountId?: string; // 屬於哪個帳戶（選填，之後逐步補齊舊資料時可以留空）——取代舊的 source_type
  paymentChannel?: string; // 同一個帳戶底下實際刷的通道（選填），例如中國信託底下可能是
                            // VISA/方便付/LINE Pay，這幾個通道共用同一個帳戶餘額，不是各自獨立的帳戶
  fromAccountId?: string; // 僅 type === 'transfer' 使用：資金來源帳戶
  toAccountId?: string;   // 僅 type === 'transfer' 使用：資金去向帳戶
  category: CategoryHierarchy;
  confidence: number; // 0.0 to 1.0
  isVerified: boolean;
  isSplit: boolean;
  parentId?: string; // If this is a child of a split
  deletedAt?: string; // 軟刪除時間戳記（選填），有值代表在垃圾桶裡，正常列表不會顯示
  reconcileStatus?: ReconcileStatus; // 對帳狀態（選填），只有跑過對帳的交易才有值
  createdAt?: string; // 建立時間戳記，只用來在同一天內排序（date只到天，同一天多筆時用這個決定先後），不給使用者編輯
}

// 對帳狀態：matched=已比對成功；pending_settlement=手動記帳有、官方紀錄還在預期
// 入帳延遲區間內沒出現，正常不用管；missing_manual=官方紀錄有、手動記帳找不到對應，
// 該補記；missing_official=手動記帳有、超過延遲區間官方紀錄仍找不到，可能記錯了。
export type ReconcileStatus = 'matched' | 'pending_settlement' | 'missing_manual' | 'missing_official';

// 對帳專用：從銀行對帳單抽出來的一列原始資料，刻意不是Transaction的子集——
// 完全不猜分類/商家，只有比對需要的欄位。對到記帳的列會存成下面的ReconciledBankRow，
// 沒對到的只存在對帳畫面的暫存state。
export interface BankStatementRow {
  id: string;
  date: string; // YYYY-MM-DD，銀行認定的交易/入帳日
  amount: number; // 一律正數，方向看flowType
  flowType: 'debit' | 'credit'; // debit=錢離開這個帳戶，credit=錢進這個帳戶
  rawDescription?: string; // 銀行原始顯示文字，月結單常見完全沒有商家描述
  last4?: string; // 卡號末四碼（選填）
  sourceFileId?: string; // 這次上傳的哪一個檔案（只在畫面上用，不存）
  fromLedger?: boolean; // 來自帳戶完整流水帳（中信歷史明細）：每筆進出都有，日期是入帳日（只在畫面上用，不存）
}

// 已經對過帳的一列銀行資料＋它對到哪一筆記帳。下次上傳的對帳單重疊到同一列時，
// 靠這個認出「之前就對過了」，不會再列出來一次。
export interface ReconciledBankRow {
  id: string; // 沿用當時BankStatementRow的id
  accountId: string;
  transactionId: string;
  date: string;
  amount: number;
  flowType: 'debit' | 'credit';
  rawDescription?: string;
  last4?: string;
}

// 商家別名：候選清單結構，不假設「一個銀行代碼=一個固定商家」——查證過近2成
// 真實代碼其實對應過2種以上不同商家/用途（例如Google Play代碼背後可能是好幾款遊戲），
// 只有candidates剛好1筆時才能自動帶入，2筆以上一定要列清單讓使用者自己選。
export interface MerchantAliasCandidate {
  userMerchant: string;
  count: number; // 這個代碼歷史上被確認對應到這個商家幾次
}

export interface MerchantAlias {
  id: string;
  officialPattern: string; // 銀行/OCR原始顯示的商家代碼
  candidates: MerchantAliasCandidate[];
  accountId?: string; // 選填：限定某帳戶才套用
  defaultL1?: L1Category;
  defaultL2?: string;
}

export interface Budget {
  l1: L1Category;
  amount: number;
}

// 共同支出／代墊分帳（規格書階段7）：跟SplitModal(把一筆錢拆進不同預算分類)是完全
// 不同的概念——這是「這筆錢部分是幫別人代墊，之後要跟對方收/付清」。這次刻意不調整
// 任何花費統計/預算邏輯，純粹當追蹤用的帳本，別人欠的錢不會從「本月花費」扣掉。
export interface SharedExpenseParticipant {
  id: string;
  name: string;
  owedAmount: number;
  direction: 'they_owe_me' | 'i_owe_them';
  settled: boolean;
  settleMethod?: '現金' | '轉帳' | 'LINE Pay Money' | '其他';
  settledDate?: string;
  settledTransactionId?: string; // 選填：標記已結清時，連結到「已經記過帳的那筆交易」，
                                  // 跟「順便記一筆」二選一——避免同一筆還款被算兩次
                                  // （2026-08-04 Ivy反應：借款還錢自己已經先記過一筆，
                                  // 標記已結清時卻沒地方連結，兩筆完全對不上）
}

export interface SharedExpense {
  id: string;
  transactionId: string; // 關聯的原始交易
  totalAmount: number;
  myShare: number; // 自己實際負擔的金額（純記錄用途，這次不影響統計）
  participants: SharedExpenseParticipant[];
}

// NEW: Penalty Configuration for Module III
export interface PenaltyConfig {
  enabled: boolean;
  ratio: number; // 0.1 to 1.0 (default 0.5)
  targetCategory: string; // L2 Category Name, default '休閒娛樂'
}

// 長期預留支出（2026-08-11新增）：保險費/房租/水電/電信/稅務規費這類金額大、繳費週期
// 不是每月一次的固定支出。查證過真實資料完全不夠自動偵測到期日(保險費用全部歷史只出現
// 過1筆)，所以這裡刻意不追蹤精確到期日，只記「每次繳多少、多久繳一次」，用來換算成
// 「平均每月該為這筆錢多存多少」，餵給calculateSuggestedReserves的日常開銷保留公式，
// 避免年繳/半年繳的大額支出被歷史中位數運算稀釋掉。
export interface LongTermReserve {
  id: string;
  name: string;             // 例如「富邦產物保險」「綜合所得稅」
  l2?: string;               // 選填：對應Fixed底下哪個次分類，純顯示分組用
  amount: number;            // 每次繳費金額
  frequencyMonths: number;   // 繳費週期（月）：月繳=1／季繳=3／半年繳=6／年繳=12
}

// 願望清單項目（2026-07-21 從舊的「夢想目標/存錢進度」重新設計）：
// 這個App本質是記帳，使用者沒有另外做「存錢」這個動作，所有錢就是帳戶餘額本身。
// 所以這裡不追蹤「存了多少」，而是追蹤「想買的東西，現在的餘額夠不夠、還差多少」，
// 排在陣列裡的順序＝優先順序（index 0 = 最優先），決定資金分配時誰先被扣。
export interface WishlistItem {
  id: string;
  name: string;             // 想買的東西，例如「手機」
  targetAmount: number;     // 價錢
  targetDate?: string;      // 選填 YYYY-MM-DD：有填＝這天前要準備好；沒填＝錢夠了才買，不趕時間
  isPurchased?: boolean;    // 標記已經買了，買了之後不再佔用可動用餘額計算
  purchasedDate?: string;
}

export interface Alert {
  id: string;
  level: 'critical' | 'warning' | 'info';
  message: string;
  metric: string; // e.g., "Variable Spending"
  value: number;
  threshold: number;
}

export interface AnalysisResult {
  transactions: Transaction[];
  rawText: string;
}

// 編輯歷程紀錄：本來只記錄「批次修正」這種一次改很多筆的大動作編輯（2026-08-02，
// Ivy誤觸批次套用後完全查不出改了什麼才新增），2026-08-31起擴大成記錄「所有」會動到
// transactions表資料的操作，變成獨立頁面的完整異動紀錄。beforeSnapshot存的是受影響
// 交易「動作之前」的完整版本；純新增類動作（add/import）沒有「之前」可言，beforeSnapshot
// 是空陣列，復原＝把這些新增的收回垃圾桶。
export type ActivityActionType =
  | 'add'               // 新增一筆（含手動新增、從對帳單補一筆、共同支出順便記的結算交易）
  | 'edit'               // 編輯既有一筆
  | 'delete'             // 刪除一筆（含分裝群組一次刪全部）
  | 'split'              // 拆成分裝盤
  | 'cancel_split'       // 取消拆帳
  | 'transfer'           // 帳戶互轉
  | 'category_rename'    // 分類標籤改名
  | 'category_delete'    // 分類標籤刪除
  | 'batch_correction'   // 批次修正（沿用舊有邏輯）
  | 'import'             // 從備份檔匯入
  | 'clear_all';         // 清除所有紀錄

export interface ActivityLogEntry {
  id: string;
  actionType: ActivityActionType;
  description: string;
  affectedTransactionIds: string[];
  beforeSnapshot: Transaction[];
  restoredAt?: string;
  createdAt: string;
}

export type TimeScope = 'all' | 'natural_month' | 'custom_cycle' | 'custom_range';

export interface DateRange {
  startDate: Date;
  endDate: Date;
  label: string;
}

// 戰情報告（2026-09-02）：原本「匯出戰情報告」是把畫面圖表截圖拼成PDF，Ivy要求改成
// AI真的讀資料寫一份解讀+建議的報告，PDF只是這份報告的其中一種輸出形式。每次生成都要
// 存起來，之後可以回頭看/重新下載，不用重新生成。
export interface AiReportContent {
  overallAssessment: string;   // 整體評語，一段話
  keyPoints: string[];         // 這期的重點摘要，每則一句話
  anomalyFindings: string[];   // AI自己看資料覺得異常/值得留意的地方，沒有就是空陣列，不硬湊
  suggestions: string[];       // 建議，每則一句話
}

export interface AiReport {
  id: string;
  scope: TimeScope;
  periodLabel: string;   // 人類可讀的分析期間文字，例如「2026/08/01 ~ 2026/08/31」
  periodStart: string;   // yyyy-MM-dd
  periodEnd: string;     // yyyy-MM-dd
  content: AiReportContent;
  createdAt: string;
}
