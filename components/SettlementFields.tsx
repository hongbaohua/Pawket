// 結清要填的欄位：日期、帳戶、方式，以及寫進明細本的名稱／品項／備註。
// 代墊款頁面、編輯視窗的快速結清、「這碗跟誰分」共用，欄位都會先自動帶好、可以直接改。
import React, { useMemo } from 'react';
import { Link2 } from 'lucide-react';
import { Transaction, Account } from '../types';
import { SETTLE_METHODS, formatMoney } from '../services/logicService';
import { SettlementSource, SettlementOverrides, SettleAction, resolveSettlement, findLinkCandidates, describeContent } from '../services/advanceService';

interface SettlementFieldsProps {
  sources: SettlementSource[];
  overrides: SettlementOverrides;
  onChange: (overrides: SettlementOverrides) => void;
  transactions: Transaction[];
  accounts: Account[];
  linkedIds: Set<string>;
  defaultDate?: string;
}

const inputClass = 'w-full min-w-0 p-2.5 bg-white border border-slate-200 rounded-xl text-sm font-bold text-slate-700 outline-none focus:border-purple-300';
const labelClass = 'text-[11px] font-bold text-slate-400 block mb-1';

const SettlementFields: React.FC<SettlementFieldsProps> = ({ sources, overrides, onChange, transactions, accounts, linkedIds, defaultDate }) => {
  const draft = resolveSettlement(sources, overrides, transactions, accounts, defaultDate);
  const { list, likely } = useMemo(() => findLinkCandidates(sources, transactions, linkedIds), [sources, transactions, linkedIds]);
  const receiving = sources[0]?.direction === 'they_owe_me';
  const set = (patch: SettlementOverrides) => onChange({ ...overrides, ...patch });

  const actions: { key: SettleAction; label: string }[] = [
    { key: 'record_new', label: receiving ? '記一筆收款' : '記一筆付款' },
    { key: 'link_existing', label: '已經記過了' },
    { key: 'none', label: '只標記結清' },
  ];

  return (
    <div className="space-y-3">
      <div className="flex p-1 bg-slate-100 rounded-xl">
        {actions.map(a => (
          <button key={a.key} type="button" aria-pressed={draft.action === a.key} onClick={() => set({ action: a.key })} className={`flex-1 py-2 rounded-lg font-bold text-xs transition-all ${draft.action === a.key ? 'bg-white text-purple-600 shadow-sm' : 'text-slate-500'}`}>{a.label}</button>
        ))}
      </div>

      {likely && draft.action === 'record_new' && (
        <button type="button" onClick={() => set({ action: 'link_existing', linkedTransactionId: likely.id })} className="w-full flex items-center gap-2 p-3 bg-amber-50 border border-amber-200 rounded-xl text-left text-xs font-bold text-amber-700 hover:bg-amber-100 transition">
          <Link2 className="w-4 h-4 shrink-0" />
          <span>這筆是不是記過了？{likely.date}「{likely.merchant || '未命名'}」${formatMoney(likely.amount)}，點這裡直接連結</span>
        </button>
      )}

      {draft.action === 'link_existing' ? (
        <div>
          <label className={labelClass}>選擇已經記過的那筆（金額相同的排最前面）</label>
          <select aria-label="已經記過的交易" value={draft.linkedTransactionId} onChange={e => set({ linkedTransactionId: e.target.value })} className={inputClass}>
            <option value="">請選擇</option>
            {list.map(t => {
              const content = describeContent(t.merchant, t.items);
              return <option key={t.id} value={t.id}>{t.date}・${formatMoney(t.amount)}・{t.merchant || '未命名'}{content !== t.merchant ? `・${content}` : ''}</option>;
            })}
          </select>
        </div>
      ) : (
        <div>
          <label className={labelClass}>{receiving ? '收到日期' : '付款日期'}</label>
          <input type="date" aria-label="結清日期" value={draft.date} onChange={e => set({ date: e.target.value })} className={inputClass} />
        </div>
      )}

      {draft.action === 'record_new' && (
        <>
          <div>
            <span className={labelClass}>方式</span>
            <div className="flex flex-wrap gap-1.5">
              {SETTLE_METHODS.map(m => (
                // 換方式時帳戶跟著換成對應的那種，不留著上一個方式的帳戶
                <button key={m} type="button" aria-pressed={draft.method === m} onClick={() => set({ method: m, accountId: undefined })} className={`px-3 py-2 rounded-lg text-xs font-bold border transition-all ${draft.method === m ? 'bg-purple-500 text-white border-purple-500' : 'bg-white text-slate-500 border-slate-200 hover:border-purple-200'}`}>{m}</button>
              ))}
            </div>
          </div>
          <div>
            <label className={labelClass}>{receiving ? '存進哪個帳戶' : '從哪個帳戶付'}</label>
            <select aria-label="結清帳戶" value={draft.accountId} onChange={e => set({ accountId: e.target.value })} className={inputClass}>
              {accounts.filter(a => !a.isArchived).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </div>
          {sources.length > 1 && (
            <div>
              <span className={labelClass}>{receiving ? '對方怎麼給的' : '怎麼付的'}</span>
              <div className="flex p-1 bg-slate-100 rounded-xl">
                {[{ v: false, label: '一次一筆' }, { v: true, label: '分開好幾筆' }].map(o => (
                  <button key={o.label} type="button" aria-pressed={draft.separate === o.v} onClick={() => set({ separate: o.v })} className={`flex-1 py-2 rounded-lg font-bold text-xs transition-all ${draft.separate === o.v ? 'bg-white text-purple-600 shadow-sm' : 'text-slate-500'}`}>{o.label}</button>
                ))}
              </div>
              <p className="text-[11px] text-slate-400 mt-1">{draft.separate ? `會記成 ${sources.length} 筆` : '會合併記成 1 筆，品項分開列'}，跟銀行入帳的筆數一樣，之後比較好對帳。</p>
            </div>
          )}
          <div>
            <label className={labelClass}>名稱</label>
            <input type="text" aria-label="結清名稱" value={draft.merchant} onChange={e => set({ merchant: e.target.value })} className={inputClass} />
          </div>
          {draft.lines.map(line => (
            <div key={line.key} className="p-3 bg-white border border-slate-200 rounded-xl space-y-2">
              <div className="flex items-center justify-between text-[11px] font-bold text-slate-400"><span>品項與備註</span><span className="font-mono text-slate-600">${formatMoney(line.amount)}</span></div>
              <input type="text" aria-label="結清品項" value={line.name} onChange={e => set({ lineNames: { ...overrides.lineNames, [line.key]: e.target.value } })} className={inputClass} />
              <input type="text" aria-label="結清備註" value={line.note} onChange={e => set({ lineNotes: { ...overrides.lineNotes, [line.key]: e.target.value } })} className={`${inputClass} !text-xs !font-medium !text-slate-500`} />
            </div>
          ))}
        </>
      )}
    </div>
  );
};

export default SettlementFields;
