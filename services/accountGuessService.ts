// 猜一份對帳單檔案屬於哪個帳戶：先看檔名，再看內文開頭誰最先出現（銀行抬頭通常在最上面，
// 明細裡的「中國信託轉入」這種別家銀行名稱會排在後面），最後看整份內文誰出現最多次。分不出高下就回傳 undefined，讓使用者自己選——選錯帳戶比沒選更糟。
import { Account } from '../types';
import { BANK_KEYWORD_GROUPS, DEFAULT_STATEMENT_PASSWORD_RULES, StatementPasswordRule } from '../config/bankKeywords';

const HEADER_CHARS = 500;

const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, '');

const keywordsOf = (account: Account): string[] => {
  const own = [account.name, account.institution].map(normalize).filter(k => k.length >= 2);
  const aliases = BANK_KEYWORD_GROUPS
    .map(group => group.map(normalize))
    .filter(group => group.some(k => own.some(o => o.includes(k))))
    .flat();
  return [...new Set([...own, ...aliases])];
};

const countHits = (text: string, keywords: string[]) =>
  keywords.reduce((sum, k) => sum + text.split(k).length - 1, 0);

// 越早出現分數越高，沒出現是0
const earliness = (text: string, keywords: string[]) => {
  const positions = keywords.map(k => text.indexOf(k)).filter(i => i >= 0);
  return positions.length ? text.length - Math.min(...positions) : 0;
};

export const guessAccountId = (accounts: Account[], fileName: string, text = ''): string | undefined => {
  let pool = accounts.filter(a => a.type !== 'cash').map(a => ({ id: a.id, keywords: keywordsOf(a) }));
  const full = normalize(text);

  // 每一關只留下分數最高的；同一家銀行有兩個帳戶時，會帶著這兩個繼續往下一關分
  const steps: [string, typeof countHits][] = [
    [normalize(fileName), countHits], [full.slice(0, HEADER_CHARS), earliness], [full, countHits],
  ];
  for (const [source, scoreOf] of steps) {
    const scored = pool.map(a => ({ a, score: scoreOf(source, a.keywords) }));
    const best = Math.max(0, ...scored.map(s => s.score));
    if (best === 0) continue;
    pool = scored.filter(s => s.score === best).map(s => s.a);
    if (pool.length === 1) return pool[0].id;
  }
  return undefined;
};

export const isBankAccount = (account: Account, bank: string): boolean => keywordsOf(account).includes(normalize(bank));

// 這個帳戶的對帳單密碼規則：自己設定過的優先，沒設定過就看銀行預設，都沒有就是「其他密碼」
export const getPasswordRule = (account: Account, saved: Record<string, StatementPasswordRule>): StatementPasswordRule => {
  if (saved[account.id]) return saved[account.id];
  return DEFAULT_STATEMENT_PASSWORD_RULES.find(d => isBankAccount(account, d.bank))?.rule || 'other';
};
