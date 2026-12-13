-- migration_010：記住「已經對過帳」的銀行資料列（2026-12-13）
-- Ivy 要求：銀行入帳日會有偏差，相鄰兩期對帳單常常重疊到同一筆，新月份上傳時不要把
-- 上次對過的又列出來一次。這張表一列＝對帳單上的一列，記著它對到哪一筆記帳。
--
-- transaction_id 刻意不設外鍵：「清除所有紀錄→重新匯入備份」會用同樣的 id 重建交易，
-- 設外鍵的話記憶會在清除那一刻斷掉。指到的交易不存在/在垃圾桶時，App 會自動忽略那列記憶。
--
-- 使用方式：Supabase 後台 SQL Editor 貼上執行一次即可，不會動到任何既有資料。
create table if not exists reconciled_bank_rows (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  account_id uuid not null references accounts(id) on delete cascade,
  transaction_id uuid not null,
  date date not null,
  amount numeric not null,
  flow_type text not null check (flow_type in ('debit', 'credit')),
  raw_description text,
  last4 text,
  created_at timestamptz not null default now()
);

alter table reconciled_bank_rows enable row level security;

drop policy if exists "只能存取自己的已對帳紀錄" on reconciled_bank_rows;
create policy "只能存取自己的已對帳紀錄" on reconciled_bank_rows
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

create index if not exists idx_reconciled_bank_rows_user_account
  on reconciled_bank_rows(user_id, account_id, date);
