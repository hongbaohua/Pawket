// 對帳一次上傳多家銀行時，用來猜「這個檔案是哪個帳戶的」。同一組裡任何一個字出現在
// 檔名或對帳單內文，就視為那家銀行。只是先幫忙選好，畫面上一定看得到、可以改。
// 帳戶自己填的「名稱」「機構」本來就會拿來比對，這裡只補常見的簡稱跟英文檔名。
export const BANK_KEYWORD_GROUPS: string[][] = [
  ['中國信託', '中信', 'ctbc'],
  ['中華郵政', '郵局', 'chunghwa post', 'po05'],
  ['國泰世華', 'cathay'],
  ['玉山', 'esun', 'e.sun'],
  ['台新', 'taishin'],
  ['台北富邦', '富邦', 'fubon'],
  ['永豐', 'sinopac'],
  ['上海商銀', '上海商業儲蓄', 'scsb'],
  ['兆豐', 'megabank'],
  ['第一銀行', '第一商業銀行', '一銀'],
  ['華南', 'hncb'],
  ['彰化銀行', '彰銀'],
  ['合作金庫', '合庫'],
  ['土地銀行', '土銀'],
  ['臺灣銀行', '台灣銀行', '台銀'],
  ['聯邦銀行', 'ubot'],
  ['遠東商銀', '遠東國際商業銀行', 'feib'],
  ['元大', 'yuanta'],
  ['凱基', 'kgi'],
];

// 對帳單PDF的開啟密碼規則。每個帳戶都能在「餵食核對」畫面自己改，這裡只是還沒改過時的預設值
// （2026-12-13 Ivy 提供：中信、郵局是身分證全碼，上海商銀是末六碼）。
export type StatementPasswordRule = 'id_full' | 'id_last6' | 'other';
export const STATEMENT_PASSWORD_RULE_LABELS: Record<StatementPasswordRule, string> = {
  id_full: '身分證全碼',
  id_last6: '身分證末六碼',
  other: '其他密碼',
};
export const DEFAULT_STATEMENT_PASSWORD_RULES: { bank: string; rule: StatementPasswordRule }[] = [
  { bank: '中國信託', rule: 'id_full' },
  { bank: '中華郵政', rule: 'id_full' },
  { bank: '上海商銀', rule: 'id_last6' },
];
