// 罐罐明細本的查找列（2026-10-19重做，見 services/searchService.ts 的說明）：
// 2026-12-13 排版收斂：原本日期／類型／帳戶／分類全部攤平成好幾排按鈕，太佔版面。
// 現在只留兩排——①搜尋框＋「日期／帳戶／分類」三顆下拉鈕（選了什麼直接寫在鈕上）
// ②收支類型分段切換＋結果統計。選項收進下拉面板：桌機是浮動選單，手機是底部抽屜。
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Search, X, CalendarDays, Store, Tag, ShoppingBag, Wallet, Hash, ChevronDown, Check } from 'lucide-react';
import { Transaction, Account, CATEGORY_LABELS, L1Category } from '../types';
import TransactionFilterPanel, { buildFilterKey } from './TransactionFilterPanel';
import { FieldFilter, TypeFilter, DateFilter, DatePreset, DATE_PRESET_LABELS, buildSuggestions, Suggestion, resolveDateRange } from '../services/searchService';
import { formatMoney } from '../services/logicService';

interface Props {
  transactions: Transaction[];          // 全部（建議、分類樹用）
  dateScopedTransactions: Transaction[]; // 套用日期後（常用分類標籤用）
  accounts: Account[];
  searchTerm: string;
  setSearchTerm: (v: string) => void;
  selectedTagFilters: Set<string>;
  toggleTagFilter: (key: string) => void;
  clearTagFilters: () => void;
  fieldFilters: FieldFilter[];
  setFieldFilters: (f: FieldFilter[]) => void;
  dateFilter: DateFilter;
  setDateFilter: (f: DateFilter) => void;
  typeFilter: TypeFilter;
  setTypeFilter: (t: TypeFilter) => void;
  summary: { count: number; expense: number; income: number; transferIn: number; transferOut: number };
}

const TYPE_OPTIONS: { key: TypeFilter; label: string; on: string }[] = [
  { key: 'all', label: '全部', on: 'text-slate-700' },
  { key: 'expense', label: '支出', on: 'text-rose-500' },
  { key: 'income', label: '收入', on: 'text-emerald-600' },
  { key: 'transfer', label: '互轉', on: 'text-sky-600' },
];

const PRESETS: DatePreset[] = ['all', 'today', 'week', 'month', 'last_month', 'last30', 'year', 'day', 'custom'];

type PanelKind = 'date' | 'account' | 'category';
const PANEL_TITLE: Record<PanelKind, string> = { date: '日期', account: '帳戶', category: '分類' };
const PANEL_WIDTH: Record<PanelKind, number> = { date: 320, account: 280, category: 360 };
const DATE_INPUT_CLASS = 'flex-1 min-w-0 px-2 py-2 bg-white border border-slate-200 rounded-xl text-xs font-bold text-slate-600 outline-none focus:border-amber-400';

// 按鈕上的短日期：今年的只寫 月/日，其他年份才帶年份
const shortDate = (ymd: string) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return `${y === new Date().getFullYear() ? '' : `${y}/`}${m}/${d}`;
};

// 指定日期的前一天／後一天
const shiftDay = (ymd: string, delta: number) => {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(y, m - 1, d + delta);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
};

const SUGGESTION_ICON: Record<Suggestion['kind'], React.ReactNode> = {
  merchant: <Store className="w-3.5 h-3.5" />,
  category: <Tag className="w-3.5 h-3.5" />,
  tag: <Hash className="w-3.5 h-3.5" />,
  item: <ShoppingBag className="w-3.5 h-3.5" />,
  account: <Wallet className="w-3.5 h-3.5" />,
};

// 篩選鍵 "L1::L2::L3" 轉回人看得懂的文字
const describeCategoryKey = (key: string) => {
  const [l1, l2, l3] = key.split('::');
  const l1Label = CATEGORY_LABELS[l1 as L1Category] || l1;
  return l3 ? `${l2}・${l3}` : l2 ? l2 : l1Label;
};

const LedgerSearchBar: React.FC<Props> = ({
  transactions, dateScopedTransactions, accounts, searchTerm, setSearchTerm,
  selectedTagFilters, toggleTagFilter, clearTagFilters, fieldFilters, setFieldFilters,
  dateFilter, setDateFilter, typeFilter, setTypeFilter, summary,
}) => {
  const [focused, setFocused] = useState(false);
  const [openPanel, setOpenPanel] = useState<PanelKind | null>(null);
  const [panelPos, setPanelPos] = useState<{ top: number; left: number } | null>(null); // null＝手機底部抽屜
  const [highlight, setHighlight] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const triggerRefs = useRef<Partial<Record<PanelKind, HTMLButtonElement | null>>>({});

  // 明細本外框有 overflow-hidden，面板放在裡面會被切掉，所以掛到 body 上，用按鈕的位置定位。
  useLayoutEffect(() => {
    if (!openPanel) return;
    const place = () => {
      const r = triggerRefs.current[openPanel]?.getBoundingClientRect();
      if (!r || window.innerWidth < 640) { setPanelPos(null); return; }
      const width = PANEL_WIDTH[openPanel];
      const groupRight = triggerRefs.current.category!.getBoundingClientRect().right; // 面板不超出這排按鈕的右緣
      const left = Math.max(16, Math.min(r.left, groupRight - width));
      setPanelPos({ top: r.bottom + window.scrollY + 8, left: left + window.scrollX });
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [openPanel]);

  useEffect(() => {
    if (!openPanel) return;
    const onDown = (e: MouseEvent) => {
      const el = e.target as HTMLElement;
      if (panelRef.current?.contains(el) || el.closest('[data-ledger-filter]')) return;
      setOpenPanel(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      triggerRefs.current[openPanel]?.focus();
      setOpenPanel(null);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [openPanel]);

  // 目前正在打的字（最後一個空白之後）
  const currentWord = useMemo(() => {
    if (searchTerm.endsWith(' ')) return '';
    const parts = searchTerm.split(/\s+/);
    return parts[parts.length - 1] || '';
  }, [searchTerm]);

  const suggestions = useMemo(
    () => (focused ? buildSuggestions(currentWord, transactions, accounts, buildFilterKey) : []),
    [focused, currentWord, transactions, accounts]
  );

  const applySuggestion = (s: Suggestion) => {
    if (s.categoryKey) {
      if (!selectedTagFilters.has(s.categoryKey)) toggleTagFilter(s.categoryKey);
    } else if (s.field) {
      const exists = fieldFilters.some(f => f.kind === s.field!.kind && f.value === s.field!.value);
      if (!exists) setFieldFilters([...fieldFilters, s.field]);
    }
    // 把剛剛打的那個字從搜尋框拿掉（已經變成精確篩選標籤了）
    const parts = searchTerm.trimEnd().split(/\s+/);
    parts.pop();
    setSearchTerm(parts.length ? parts.join(' ') + ' ' : '');
    setHighlight(0);
    inputRef.current?.focus();
  };

  // 常用分類（分類面板最上面）：目前日期範圍內筆數最多的次分類，點一下就篩
  const quickCategories = useMemo(() => {
    const counts = new Map<string, { l1: L1Category; l2: string; n: number }>();
    dateScopedTransactions.forEach(t => {
      if (t.type === 'transfer' || !t.category.l2) return;
      if (typeFilter !== 'all' && t.type !== typeFilter) return;
      const key = buildFilterKey(t.category.l1, t.category.l2);
      const e = counts.get(key) || { l1: t.category.l1, l2: t.category.l2, n: 0 };
      e.n++; counts.set(key, e);
    });
    return [...counts.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, 8);
  }, [dateScopedTransactions, typeFilter]);

  // 帳戶清單：跟搜尋建議點出來的帳戶標籤是同一份篩選（fieldFilters），兩邊會同步亮起來。
  // 筆數跟著日期和收支類型走；已封存的帳戶只有在範圍內有紀錄（或已經選起來）才列出來。
  const accountOptions = useMemo(() => {
    const counts = new Map<string, number>();
    dateScopedTransactions.forEach(t => {
      if (typeFilter !== 'all' && t.type !== typeFilter) return;
      new Set([t.accountId, t.fromAccountId, t.toAccountId]).forEach(id => { if (id) counts.set(id, (counts.get(id) || 0) + 1); });
    });
    return accounts
      .map(a => ({ account: a, n: counts.get(a.id) || 0, on: fieldFilters.some(f => f.kind === 'account' && f.value === a.id) }))
      .filter(o => !o.account.isArchived || o.n > 0 || o.on);
  }, [accounts, dateScopedTransactions, typeFilter, fieldFilters]);
  const toggleAccount = (a: Account) => {
    const rest = fieldFilters.filter(f => !(f.kind === 'account' && f.value === a.id));
    setFieldFilters(rest.length < fieldFilters.length ? rest : [...fieldFilters, { kind: 'account', value: a.id, label: a.name }]);
  };

  const range = resolveDateRange(dateFilter);
  const hasAnyFilter = !!searchTerm.trim() || selectedTagFilters.size > 0 || fieldFilters.length > 0 || dateFilter.preset !== 'all' || typeFilter !== 'all';

  const clearAll = () => {
    setSearchTerm('');
    clearTagFilters();
    setFieldFilters([]);
    setDateFilter({ preset: 'all' });
    setTypeFilter('all');
  };

  // 三顆下拉鈕上的文字：沒選就寫名稱，選一個寫那個，選多個寫「第一個 +N」（+N 分開放，名字太長被截斷時才不會跟著不見）
  const dateLabel = dateFilter.preset === 'all' || (dateFilter.preset === 'custom' && !dateFilter.start && !dateFilter.end) ? '日期'
    : dateFilter.preset === 'day' && range ? shortDate(range.start)
    : dateFilter.preset === 'custom' ? `${dateFilter.start ? shortDate(dateFilter.start) : ''}～${dateFilter.end ? shortDate(dateFilter.end) : ''}`
    : DATE_PRESET_LABELS[dateFilter.preset];
  const accountFilters = fieldFilters.filter(f => f.kind === 'account');
  const otherFilters = fieldFilters.filter(f => f.kind !== 'account');
  const clearAccounts = () => setFieldFilters(otherFilters);

  const triggers: { kind: PanelKind; icon: React.ReactNode; label: string; extra?: number; active: boolean }[] = [
    { kind: 'date', icon: <CalendarDays className="w-4 h-4 shrink-0" />, label: dateLabel, active: dateFilter.preset !== 'all' },
    { kind: 'account', icon: <Wallet className="w-4 h-4 shrink-0" />, label: accountFilters[0]?.label ?? '帳戶', extra: accountFilters.length - 1, active: accountFilters.length > 0 },
    { kind: 'category', icon: <Tag className="w-4 h-4 shrink-0" />, label: selectedTagFilters.size ? describeCategoryKey([...selectedTagFilters][0]) : '分類', extra: selectedTagFilters.size - 1, active: selectedTagFilters.size > 0 },
  ];

  const pickPreset = (p: DatePreset) => {
    setDateFilter(
      p === 'custom' ? { preset: 'custom', start: dateFilter.start || range?.start, end: dateFilter.end || range?.end }
      : p === 'day' ? { preset: 'day', start: range?.end && dateFilter.preset !== 'all' ? range.end : resolveDateRange({ preset: 'today' })!.start }
      : { preset: p });
    if (p !== 'custom' && p !== 'day') setOpenPanel(null); // 這兩個還要再挑日期，面板留著
  };

  const clearPanel = () => {
    if (openPanel === 'date') setDateFilter({ preset: 'all' });
    else if (openPanel === 'account') clearAccounts();
    else clearTagFilters();
  };

  const panelBody = openPanel === 'date' ? (
    <div className="p-4 space-y-3">
      <div className="grid grid-cols-3 gap-2">
        {PRESETS.map(p => (
          <button
            key={p}
            type="button"
            aria-pressed={dateFilter.preset === p}
            onClick={() => pickPreset(p)}
            className={`h-10 rounded-xl text-xs font-bold transition ${dateFilter.preset === p ? 'bg-amber-400 text-white' : 'bg-slate-50 text-slate-600 hover:bg-amber-50'}`}
          >
            {DATE_PRESET_LABELS[p]}
          </button>
        ))}
      </div>
      {dateFilter.preset === 'day' && range && (
        <div className="flex items-center gap-2">
          <button type="button" aria-label="前一天" onClick={() => setDateFilter({ preset: 'day', start: shiftDay(range.start, -1) })} className="w-9 h-9 bg-slate-50 rounded-xl font-bold text-slate-500 hover:bg-amber-50">‹</button>
          <input type="date" aria-label="指定日期" value={range.start} onChange={e => e.target.value && setDateFilter({ preset: 'day', start: e.target.value })} className={DATE_INPUT_CLASS} />
          <button type="button" aria-label="後一天" onClick={() => setDateFilter({ preset: 'day', start: shiftDay(range.start, 1) })} className="w-9 h-9 bg-slate-50 rounded-xl font-bold text-slate-500 hover:bg-amber-50">›</button>
        </div>
      )}
      {dateFilter.preset === 'custom' && (
        <div className="flex items-center gap-2">
          <input type="date" aria-label="開始日期" value={dateFilter.start || ''} onChange={e => setDateFilter({ ...dateFilter, start: e.target.value || undefined })} className={DATE_INPUT_CLASS} />
          <span className="text-slate-300 text-xs">～</span>
          <input type="date" aria-label="結束日期" value={dateFilter.end || ''} onChange={e => setDateFilter({ ...dateFilter, end: e.target.value || undefined })} className={DATE_INPUT_CLASS} />
        </div>
      )}
    </div>
  ) : openPanel === 'account' ? (
    // 可複選，互轉只要有一邊是這個帳戶就會出現
    <div className="p-2">
      {accountOptions.length === 0 && <p className="p-4 text-center text-sm text-slate-400">還沒有帳戶</p>}
      {accountOptions.map(({ account, n, on }) => (
        <button
          key={account.id}
          type="button"
          role="checkbox"
          aria-checked={on}
          onClick={() => toggleAccount(account)}
          className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-left hover:bg-slate-50 transition"
        >
          <span className={`w-5 h-5 rounded-md border flex items-center justify-center shrink-0 ${on ? 'bg-amber-400 border-amber-400 text-white' : 'border-slate-300 bg-white'}`}>{on && <Check className="w-3.5 h-3.5" strokeWidth={3} />}</span>
          <span className="flex-1 min-w-0 truncate text-sm font-bold text-slate-700">{account.name}</span>
          <span className="text-xs text-slate-400 tabular-nums">{n}</span>
        </button>
      ))}
    </div>
  ) : (
    <div className="p-4 space-y-4">
      {quickCategories.length > 0 && (
        <div>
          <p className="text-xs font-bold text-slate-400 mb-2">常用</p>
          <div className="flex flex-wrap gap-2">
            {quickCategories.map(([key, v]) => {
              const on = selectedTagFilters.has(key);
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={on}
                  onClick={() => toggleTagFilter(key)}
                  title={CATEGORY_LABELS[v.l1]}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold transition ${on ? 'bg-amber-400 text-white' : 'bg-slate-50 text-slate-600 hover:bg-amber-50'}`}
                >
                  {v.l2}
                </button>
              );
            })}
          </div>
        </div>
      )}
      <div>
        <p className="text-xs font-bold text-slate-400 mb-2">所有分類</p>
        <TransactionFilterPanel transactions={transactions} selected={selectedTagFilters} onToggle={toggleTagFilter} />
      </div>
    </div>
  );

  const panel = openPanel && createPortal(
    <>
      {!panelPos && <div className="fixed inset-0 z-[90] bg-slate-900/40" onClick={() => setOpenPanel(null)} />}
      <div
        ref={panelRef}
        role="dialog"
        aria-label={`${PANEL_TITLE[openPanel]}篩選`}
        style={panelPos ? { top: panelPos.top, left: panelPos.left, width: PANEL_WIDTH[openPanel] } : undefined}
        className={`flex flex-col bg-white shadow-xl ${panelPos ? 'absolute z-40 rounded-2xl border border-slate-200 max-h-[26rem]' : 'fixed inset-x-0 bottom-0 z-[91] rounded-t-3xl max-h-[75dvh]'}`}
      >
        {!panelPos && (
          <div className="flex items-center justify-between px-5 pt-4 pb-2 shrink-0">
            <h3 className="font-extrabold text-slate-700">{PANEL_TITLE[openPanel]}</h3>
            <button type="button" aria-label="關閉" onClick={() => setOpenPanel(null)} className="p-2 -mr-2 text-slate-400"><X className="w-5 h-5" /></button>
          </div>
        )}
        <div className="overflow-y-auto overscroll-contain min-h-0">{panelBody}</div>
        <div className="flex items-center justify-between px-4 py-3 border-t border-slate-100 shrink-0">
          <button type="button" onClick={clearPanel} disabled={!triggers.find(t => t.kind === openPanel)!.active} className="px-2 py-1.5 text-xs font-bold text-slate-500 hover:text-rose-500 disabled:text-slate-300">清除</button>
          <button type="button" onClick={() => setOpenPanel(null)} className="px-4 py-2 rounded-xl bg-amber-400 hover:bg-amber-500 text-white text-xs font-bold transition">看 {summary.count} 筆</button>
        </div>
      </div>
    </>,
    document.body
  );

  return (
    <div className="flex flex-col gap-3">
      {/* 第一排：搜尋框＋三顆下拉鈕 */}
      <div className="flex flex-col lg:flex-row gap-2">
        <div className="relative flex-1 min-w-0">
          <Search className="absolute left-4 top-1/2 -translate-y-1/2 w-5 h-5 text-slate-400" />
          <input
            ref={inputRef}
            type="text"
            placeholder="搜尋商家、品項，或 >500、10/19、-取件"
            value={searchTerm}
            onChange={e => { setSearchTerm(e.target.value); setHighlight(0); }}
            onFocus={() => setFocused(true)}
            onBlur={() => setTimeout(() => setFocused(false), 150)}
            onKeyDown={e => {
              if (!suggestions.length) return;
              if (e.key === 'ArrowDown') { e.preventDefault(); setHighlight(h => (h + 1) % suggestions.length); }
              else if (e.key === 'ArrowUp') { e.preventDefault(); setHighlight(h => (h - 1 + suggestions.length) % suggestions.length); }
              else if (e.key === 'Enter') { e.preventDefault(); applySuggestion(suggestions[highlight]); }
              else if (e.key === 'Escape') setFocused(false);
            }}
            className="w-full pl-11 pr-10 text-sm h-11 bg-white border border-slate-200 rounded-xl text-slate-700 font-bold outline-none placeholder:font-normal placeholder:text-slate-300 placeholder:text-sm focus:border-amber-400"
          />
          {searchTerm && <button onClick={() => setSearchTerm('')} className="absolute right-3 top-1/2 -translate-y-1/2 p-1.5 text-slate-300"><X className="w-4 h-4" /></button>}
          {suggestions.length > 0 && (
            <div className="absolute z-30 left-0 right-0 mt-2 bg-white border border-amber-100 rounded-2xl shadow-xl overflow-hidden">
              <p className="px-4 pt-2 pb-1 text-[10px] font-bold text-slate-300">點選變成篩選標籤（↑↓ 選、Enter 套用）</p>
              {suggestions.map((s, i) => (
                <button
                  key={`${s.kind}-${s.label}-${i}`}
                  type="button"
                  onMouseDown={e => { e.preventDefault(); applySuggestion(s); }}
                  onMouseEnter={() => setHighlight(i)}
                  className={`w-full flex items-center gap-2 px-4 py-2 text-left text-sm transition ${i === highlight ? 'bg-amber-50' : ''}`}
                >
                  <span className="text-amber-400 shrink-0">{SUGGESTION_ICON[s.kind]}</span>
                  <span className="font-bold text-slate-700 truncate">{s.label}</span>
                  <span className="text-[11px] text-slate-400 shrink-0">{s.sub}</span>
                  <span className="ml-auto text-[11px] text-slate-300 shrink-0">{s.count} 筆</span>
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="grid grid-cols-3 gap-2 lg:flex lg:shrink-0">
          {triggers.map(t => (
            <button
              key={t.kind}
              ref={el => { triggerRefs.current[t.kind] = el; }}
              type="button"
              data-ledger-filter={t.kind}
              aria-haspopup="dialog"
              aria-expanded={openPanel === t.kind}
              title={t.active ? `${PANEL_TITLE[t.kind]}：${t.label}` : undefined}
              onClick={() => setOpenPanel(openPanel === t.kind ? null : t.kind)}
              className={`h-11 min-w-0 px-2.5 sm:px-3 flex items-center gap-1.5 rounded-xl border text-xs sm:text-sm font-bold transition outline-none focus-visible:ring-2 focus-visible:ring-amber-300 lg:max-w-[11rem] ${t.active ? 'bg-amber-50 border-amber-300 text-amber-700' : 'bg-white border-slate-200 text-slate-600 hover:border-slate-300'}`}
            >
              {/* 手機按鈕窄，選了東西之後把圖示讓給文字 */}
              <span className={t.active ? 'hidden sm:inline' : ''}>{t.icon}</span>
              <span className="truncate">{t.label}</span>
              {!!t.extra && t.extra > 0 && <span className="shrink-0">+{t.extra}</span>}
              <ChevronDown className={`w-4 h-4 shrink-0 ml-auto opacity-50 transition-transform ${openPanel === t.kind ? 'rotate-180' : ''}`} />
            </button>
          ))}
        </div>
      </div>

      {/* 第二排：收支類型＋結果統計 */}
      <div className="flex flex-col lg:flex-row lg:items-center gap-x-4 gap-y-2">
        <div className="grid grid-cols-4 p-1 bg-slate-100 rounded-xl lg:w-64 shrink-0">
          {TYPE_OPTIONS.map(o => (
            <button
              key={o.key}
              type="button"
              aria-pressed={typeFilter === o.key}
              onClick={() => setTypeFilter(o.key)}
              className={`h-8 rounded-lg text-xs font-bold transition ${typeFilter === o.key ? `bg-white shadow-sm ${o.on}` : 'text-slate-500 hover:text-slate-700'}`}
            >
              {o.label}
            </button>
          ))}
        </div>
        {hasAnyFilter && (
          <div className="flex items-center gap-3 flex-1 min-w-0">
            <p className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs font-bold text-slate-500 tabular-nums">
              <span>{summary.count} 筆</span>
              {summary.expense > 0 && <span>支出 <span className="text-rose-500">${formatMoney(summary.expense)}</span></span>}
              {summary.income > 0 && <span>收入 <span className="text-emerald-600">${formatMoney(summary.income)}</span></span>}
              {summary.transferIn > 0 && <span>轉入 <span className="text-sky-600">${formatMoney(summary.transferIn)}</span></span>}
              {summary.transferOut > 0 && <span>轉出 <span className="text-sky-600">${formatMoney(summary.transferOut)}</span></span>}
            </p>
            <button type="button" onClick={clearAll} className="ml-auto shrink-0 py-1 text-xs font-bold text-slate-400 hover:text-rose-500">清除全部</button>
          </div>
        )}
      </div>

      {/* 從搜尋建議點出來的商家／品項：沒有對應的下拉鈕，用小標籤顯示 */}
      {otherFilters.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {otherFilters.map(f => (
            <span key={`${f.kind}-${f.value}`} className="flex items-center gap-1 pl-2.5 pr-1 py-1 bg-amber-50 border border-amber-200 text-amber-700 rounded-lg text-xs font-bold">
              {SUGGESTION_ICON[f.kind]}{f.value}
              <button type="button" aria-label={`移除 ${f.value}`} onClick={() => setFieldFilters(fieldFilters.filter(x => x !== f))} className="p-0.5 hover:text-rose-500"><X className="w-3 h-3" /></button>
            </span>
          ))}
        </div>
      )}
      {panel}
    </div>
  );
};

export default LedgerSearchBar;
