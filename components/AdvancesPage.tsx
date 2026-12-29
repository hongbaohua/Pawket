// 代墊款頁面：所有幫別人先付、借出借入、分帳的錢都在這裡，不用回明細本翻。
// 待結清照「誰」分組；已結清列出原始那筆跟收款那筆，兩邊都能直接點開。
import React, { useMemo, useState } from 'react';
import { HandCoins, Search, X, Check, FileText, ArrowRight } from 'lucide-react';
import { differenceInCalendarDays, parseISO } from 'date-fns';
import { Transaction, Account, SharedExpense, SharedExpenseParticipant } from '../types';
import { formatMoney } from '../services/logicService';
import { AdvanceItem, SettlementOverrides, SettlementDraft, TAG_LABEL, toSettlementSource, resolveSettlement, getLinkedSettlementIds } from '../services/advanceService';
import SettlementFields from './SettlementFields';

interface AdvancesPageProps {
  items: AdvanceItem[];
  sharedExpenses: SharedExpense[];
  transactions: Transaction[];
  accounts: Account[];
  onOpenTransaction: (t: Transaction) => void;
  onSettle: (items: AdvanceItem[], draft: SettlementDraft) => void;
}

const TAG_STYLE = { proxy_purchase: 'bg-purple-100 text-purple-600', work_advance: 'bg-amber-100 text-amber-700', personal_loan: 'bg-sky-100 text-sky-600' };

const sumOwed = (items: AdvanceItem[]) => items.reduce((s, i) => s + i.participant.owedAmount, 0);

const SettleDialog: React.FC<{ items: AdvanceItem[]; onClose: () => void } & Pick<AdvancesPageProps, 'sharedExpenses' | 'transactions' | 'accounts' | 'onSettle'>> = ({ items, onClose, sharedExpenses, transactions, accounts, onSettle }) => {
  const [overrides, setOverrides] = useState<SettlementOverrides>({});
  const sources = useMemo(() => items.map(toSettlementSource), [items]);
  const linkedIds = useMemo(() => getLinkedSettlementIds(sharedExpenses), [sharedExpenses]);
  const draft = resolveSettlement(sources, overrides, transactions, accounts);
  const receiving = sources[0].direction === 'they_owe_me';
  const blocked = draft.action === 'link_existing' && !draft.linkedTransactionId;

  return (
    <div className="fixed inset-0 bg-slate-900/30 backdrop-blur-sm flex items-center justify-center z-[70] p-4 animate-in fade-in duration-200">
      <div role="dialog" aria-label="結清" className="bg-[#FFFBF5] rounded-[32px] shadow-2xl max-w-lg w-full max-h-[90vh] flex flex-col border-4 border-white overflow-hidden">
        <div className="p-5 border-b border-purple-100 flex justify-between items-start gap-3 bg-white/50">
          <div className="min-w-0">
            <h3 className="text-lg font-extrabold text-slate-700">{receiving ? `收到${sources[0].name}的錢` : `付給${sources[0].name}`}</h3>
            <p className="text-xs font-bold text-slate-400 mt-0.5">{items.length} 筆，共 <span className="font-mono text-slate-600">${formatMoney(sumOwed(items))}</span></p>
          </div>
          <button type="button" onClick={onClose} aria-label="關閉" className="p-2 hover:bg-slate-100 rounded-full transition shrink-0"><X className="w-5 h-5 text-slate-400" /></button>
        </div>
        <div className="p-5 overflow-y-auto flex-1">
          <SettlementFields sources={sources} overrides={overrides} onChange={setOverrides} transactions={transactions} accounts={accounts} linkedIds={linkedIds} />
        </div>
        <div className="p-4 border-t border-purple-100 bg-white/50 flex gap-3">
          <button type="button" onClick={onClose} className="flex-1 py-3 bg-slate-100 hover:bg-slate-200 text-slate-600 rounded-2xl font-bold text-sm transition">取消</button>
          <button type="button" disabled={blocked} onClick={() => { onSettle(items, draft); onClose(); }} className="flex-[2] py-3 bg-purple-500 hover:bg-purple-600 disabled:opacity-40 text-white rounded-2xl font-bold text-sm flex items-center justify-center gap-1.5 transition"><Check className="w-4 h-4" />確認結清</button>
        </div>
      </div>
    </div>
  );
};

const AdvancesPage: React.FC<AdvancesPageProps> = ({ items, sharedExpenses, transactions, accounts, onOpenTransaction, onSettle }) => {
  const [tab, setTab] = useState<'pending' | 'settled'>('pending');
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [settling, setSettling] = useState<AdvanceItem[] | null>(null);

  const accountName = (id?: string) => accounts.find(a => a.id === id)?.name || '';
  const settledDate = (i: AdvanceItem) => i.settlementTx?.date || i.participant.settledDate || '';

  const pending = items.filter(i => !i.participant.settled);
  const settled = items.filter(i => i.participant.settled);
  const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (i: AdvanceItem) => {
    const s = i.sourceTx, r = i.settlementTx;
    const text = [
      i.participant.name, i.content, i.date, i.participant.owedAmount, s?.merchant, s?.note, s?.specialTag?.note, accountName(s?.accountId),
      s?.specialTag && TAG_LABEL[s.specialTag.type], ...(s?.items || []).flatMap(it => [it.name, it.note]),
      settledDate(i), r?.merchant, accountName(r?.accountId),
    ].filter(v => v != null).join(' ').toLowerCase();
    return words.every(w => text.includes(w) || text.replace(/-/g, '/').includes(w));
  };

  const groups = useMemo(() => {
    const map = new Map<string, { name: string; direction: SharedExpenseParticipant['direction']; items: AdvanceItem[] }>();
    pending.filter(matches).forEach(i => {
      const { name, direction } = i.participant;
      const key = `${direction}:${name}`;
      if (!map.has(key)) map.set(key, { name, direction, items: [] });
      map.get(key)!.items.push(i);
    });
    return [...map.entries()];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, search, accounts]);
  const visibleSettled = settled.filter(matches).sort((a, b) => settledDate(b).localeCompare(settledDate(a)));

  const total = (direction: SharedExpenseParticipant['direction']) => sumOwed(pending.filter(i => i.participant.direction === direction));
  const toggle = (key: string) => setSelected(prev => { const next = new Set(prev); if (!next.delete(key)) next.add(key); return next; });
  const settle = (targets: AdvanceItem[], draft: SettlementDraft) => { onSettle(targets, draft); setSelected(new Set()); };

  const originInfo = (i: AdvanceItem) => {
    const s = i.sourceTx;
    if (!s) return <p className="text-sm font-bold text-slate-400">{i.participant.name}（原始紀錄已刪除）</p>;
    return (
      <>
        <p className="text-sm font-bold text-slate-700 break-words">
          {s.merchant || '（未命名）'}
          {s.specialTag && <span className={`ml-1.5 text-[10px] font-black px-2 py-0.5 rounded-full whitespace-nowrap align-middle ${TAG_STYLE[s.specialTag.type]}`}>{TAG_LABEL[s.specialTag.type]}</span>}
        </p>
        {i.content !== s.merchant && <p className="text-xs text-slate-500 break-words">{i.content}</p>}
        <p className="text-[11px] text-slate-400 break-words mt-0.5">{[i.date, accountName(s.accountId), s.specialTag?.note, s.note].filter(Boolean).join('・')}</p>
      </>
    );
  };

  return (
    <div className="bg-white rounded-[32px] lg:rounded-[40px] shadow-xl shadow-orange-50/50 border border-orange-50 overflow-hidden max-w-4xl">
      <div className="p-5 sm:p-8 border-b border-orange-50 space-y-4">
        <h2 className="text-2xl font-extrabold text-slate-700 flex items-center gap-2"><HandCoins className="w-7 h-7 text-purple-400" />代墊款</h2>
        <div className="grid grid-cols-2 gap-3">
          <div className="p-4 bg-emerald-50 rounded-2xl"><p className="text-xs font-bold text-emerald-600">還沒收回來</p><p className="text-2xl font-extrabold text-emerald-600">${formatMoney(total('they_owe_me'))}</p></div>
          <div className="p-4 bg-rose-50 rounded-2xl"><p className="text-xs font-bold text-rose-500">還沒付出去</p><p className="text-2xl font-extrabold text-rose-600">${formatMoney(total('i_owe_them'))}</p></div>
        </div>
        <div className="flex flex-col sm:flex-row gap-3">
          <div className="flex p-1 bg-slate-100 rounded-xl sm:w-64">
            {([['pending', `待結清 ${pending.length}`], ['settled', `已結清 ${settled.length}`]] as const).map(([key, label]) => (
              <button key={key} type="button" aria-pressed={tab === key} onClick={() => setTab(key)} className={`flex-1 py-2 rounded-lg font-bold text-sm transition-all ${tab === key ? 'bg-white text-purple-600 shadow-sm' : 'text-slate-500'}`}>{label}</button>
            ))}
          </div>
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-slate-300 absolute left-3 top-1/2 -translate-y-1/2" />
            <input type="text" aria-label="搜尋代墊款" value={search} onChange={e => setSearch(e.target.value)} placeholder="找人名、店家、品項、單號、金額" className="w-full pl-9 pr-9 py-2.5 bg-[#FFFBF5] border border-slate-200 rounded-xl text-sm font-bold text-slate-700 outline-none focus:border-purple-300" />
            {search && <button type="button" aria-label="清除搜尋" onClick={() => setSearch('')} className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 text-slate-300 hover:text-slate-500"><X className="w-4 h-4" /></button>}
          </div>
        </div>
      </div>

      <div className="p-4 sm:p-8 space-y-6">
        {tab === 'pending' && groups.length === 0 && <p className="text-center text-slate-400 py-8 font-medium">{words.length ? '找不到符合的代墊款' : '目前都結清了喵～'}</p>}
        {tab === 'pending' && groups.map(([key, g]) => {
          const picked = g.items.filter(i => selected.has(i.key));
          const targets = picked.length > 0 ? picked : g.items;
          const receiving = g.direction === 'they_owe_me';
          return (
            <section key={key}>
              <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                <h3 className="font-extrabold text-slate-700">{receiving ? `${g.name}欠我` : `我欠${g.name}`} <span className={`font-mono ${receiving ? 'text-emerald-600' : 'text-rose-500'}`}>${formatMoney(sumOwed(g.items))}</span></h3>
                {g.items.length > 1 && (
                  <button type="button" onClick={() => setSettling(targets)} className="px-4 py-2 bg-purple-500 hover:bg-purple-600 text-white rounded-xl text-xs font-bold transition">{picked.length > 0 ? `結清勾選的 ${picked.length} 筆` : `${g.items.length} 筆一起結清`}（${formatMoney(sumOwed(targets))}）</button>
                )}
              </div>
              <div className="space-y-2">
                {g.items.map(i => {
                  const days = i.date ? differenceInCalendarDays(new Date(), parseISO(i.date)) : 0;
                  return (
                    <div key={i.key} className={`p-4 border rounded-2xl transition ${selected.has(i.key) ? 'border-purple-300 bg-purple-50/40' : 'border-slate-200'}`}>
                      <div className="flex items-start gap-3">
                        {g.items.length > 1 && <input type="checkbox" aria-label={`選取 ${i.sourceTx?.merchant || i.participant.name}`} checked={selected.has(i.key)} onChange={() => toggle(i.key)} className="w-5 h-5 mt-0.5 accent-purple-500 shrink-0" />}
                        <div className="flex-1 min-w-0">{originInfo(i)}</div>
                        <div className="text-right shrink-0">
                          <p className={`font-mono font-bold ${receiving ? 'text-emerald-600' : 'text-rose-500'}`}>${formatMoney(i.participant.owedAmount)}</p>
                          {days > 0 && <p className={`text-[11px] font-bold ${days > 30 ? 'text-amber-600' : 'text-slate-400'}`}>已過 {days} 天</p>}
                        </div>
                      </div>
                      <div className="flex justify-end gap-2 mt-3">
                        {i.sourceTx && <button type="button" onClick={() => onOpenTransaction(i.sourceTx!)} className="px-3 py-2 bg-slate-50 hover:bg-slate-100 text-slate-500 rounded-xl text-xs font-bold flex items-center gap-1 transition"><FileText className="w-3.5 h-3.5" />看原始紀錄</button>}
                        <button type="button" onClick={() => setSettling([i])} className="px-4 py-2 bg-purple-50 hover:bg-purple-100 text-purple-600 rounded-xl text-xs font-bold transition">結清</button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          );
        })}

        {tab === 'settled' && visibleSettled.length === 0 && <p className="text-center text-slate-400 py-8 font-medium">{words.length ? '找不到符合的代墊款' : '還沒有結清過的紀錄'}</p>}
        {tab === 'settled' && visibleSettled.length > 0 && (
          <div className="space-y-2">
            {visibleSettled.map(i => {
              const r = i.settlementTx;
              const receiving = i.participant.direction === 'they_owe_me';
              return (
                <div key={i.key} className="p-4 border border-slate-200 rounded-2xl">
                  <div className="flex items-start gap-3">
                    <div className="flex-1 min-w-0">{originInfo(i)}</div>
                    <p className="font-mono font-bold text-slate-600 shrink-0">${formatMoney(i.participant.owedAmount)}</p>
                  </div>
                  <p className="mt-2 pt-2 border-t border-slate-100 text-xs font-bold text-slate-500 flex items-start gap-1.5">
                    <ArrowRight className="w-3.5 h-3.5 mt-0.5 shrink-0 text-emerald-500" />
                    <span className="break-words min-w-0">{[settledDate(i), `${i.participant.name}${receiving ? '已還我' : '，我已付清'}`, r ? `「${r.merchant}」${accountName(r.accountId)}` : '沒有連到收付紀錄'].filter(Boolean).join('・')}</span>
                  </p>
                  <div className="flex flex-wrap justify-end gap-2 mt-2">
                    {i.sourceTx && <button type="button" onClick={() => onOpenTransaction(i.sourceTx!)} className="px-3 py-2 bg-slate-50 hover:bg-slate-100 text-slate-500 rounded-xl text-xs font-bold transition">看原始紀錄</button>}
                    {r && <button type="button" onClick={() => onOpenTransaction(r)} className="px-3 py-2 bg-slate-50 hover:bg-slate-100 text-slate-500 rounded-xl text-xs font-bold transition">{receiving ? '看收款紀錄' : '看付款紀錄'}</button>}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {settling && <SettleDialog items={settling} onClose={() => setSettling(null)} sharedExpenses={sharedExpenses} transactions={transactions} accounts={accounts} onSettle={settle} />}
    </div>
  );
};

export default AdvancesPage;
