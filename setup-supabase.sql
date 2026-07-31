-- 极简规划 · Supabase 建表脚本
-- 在 Supabase 后台 -> SQL Editor 中粘贴全部内容执行一次即可。

-- 1) 数据表
create table if not exists public.items (
  id          uuid        primary key,
  user_id     uuid        not null references auth.users (id) on delete cascade,
  type        text        not null check (type in ('todo', 'schedule', 'task')),
  title       text        not null default '',
  note        text        default '',
  date        date,
  time        time,
  start_date  date,
  end_date    date,
  status      text        not null default 'pending',
  priority    int         not null default 2 check (priority between 1 and 3),
  position    int         not null default 0,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  deleted_at  timestamptz default null
);

create index if not exists items_user_idx on public.items (user_id);
create index if not exists items_user_updated_idx on public.items (user_id, updated_at);

-- 1.1) 起止日期列（若表已存在则补列；已存在不会报错）
alter table public.items add column if not exists start_date date;
alter table public.items add column if not exists end_date   date;

-- 2) 行级安全：仅本人可读写自己的数据
alter table public.items enable row level security;

drop policy if exists "own_items_select" on public.items;
drop policy if exists "own_items_insert" on public.items;
drop policy if exists "own_items_update" on public.items;
drop policy if exists "own_items_delete" on public.items;

create policy "own_items_select" on public.items
  for select using (auth.uid() = user_id);

create policy "own_items_insert" on public.items
  for insert with check (auth.uid() = user_id);

create policy "own_items_update" on public.items
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);

create policy "own_items_delete" on public.items
  for delete using (auth.uid() = user_id);

-- 3) 开启实时同步（多设备自动刷新）
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'items'
  ) then
    alter publication supabase_realtime add table public.items;
  end if;
end $$;
