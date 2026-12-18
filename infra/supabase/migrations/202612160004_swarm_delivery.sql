-- 群研 v2 第三批：轮快照、交付与三层归档（54-swarm-v2-core §8 / 54b §3）。
--
-- 所有新业务表带 account_id，与 swarm_run 用 (account_id, run_id) 外键；
-- 沿用 FORCE RLS / tenant_scope 与 reinlab_app 最小授权，不开放 delete/truncate。
create table if not exists swarm_round_gap (
  account_id uuid not null,
  run_id uuid not null,
  plan_version integer not null check (plan_version >= 1),
  round integer not null check (round >= 1),
  seq bigint not null check (seq >= 0),
  matrix jsonb not null check (jsonb_typeof(matrix) = 'object'),
  lanes jsonb not null check (jsonb_typeof(lanes) = 'array'),
  stats jsonb not null check (jsonb_typeof(stats) = 'object'),
  created_at timestamptz not null default now(),
  primary key (account_id,run_id,plan_version,round),
  foreign key (account_id,run_id) references swarm_run(account_id,run_id),
  check (matrix @> jsonb_build_object('round',round,'seq',seq))
);
alter table swarm_round_gap enable row level security;
alter table swarm_round_gap force row level security;
drop policy if exists tenant_scope on swarm_round_gap;
create policy tenant_scope on swarm_round_gap to reinlab_app
  using (account_id = nullif(current_setting('app.account_id', true), '')::uuid)
  with check (account_id = nullif(current_setting('app.account_id', true), '')::uuid);
grant select, insert, update on swarm_round_gap to reinlab_app;
revoke delete, truncate on swarm_round_gap from reinlab_app;

create table if not exists swarm_delivery (
  account_id uuid not null,
  run_id uuid not null,
  version integer not null check (version >= 1),
  freeze_seq bigint not null check (freeze_seq >= 0),
  report jsonb not null check (jsonb_typeof(report) = 'object'),
  contract_result jsonb not null check (jsonb_typeof(contract_result) = 'object'),
  content_hash text not null check (content_hash ~ '^[0-9a-f]{64}$'),
  frozen jsonb not null check (jsonb_typeof(frozen) = 'object'),
  pack_key text not null,
  junk_key text not null,
  archive_state text not null default 'pending'
    check (archive_state in ('pending','published','failed')),
  created_at timestamptz not null default now(),
  published_at timestamptz,
  primary key (account_id,run_id,version),
  unique (account_id,run_id,freeze_seq),
  foreign key (account_id,run_id) references swarm_run(account_id,run_id),
  check (report @> jsonb_build_object('version',version)),
  check (contract_result @> jsonb_build_object('runId',run_id::text,'version',version)),
  check (pack_key ~ '^research/RSCH-[0-9a-f-]{36}/[0-9a-f-]{36}/v[1-9][0-9]*$'),
  check (junk_key ~ '^junk/RSCH-[0-9a-f-]{36}/[0-9a-f-]{36}$'),
  check ((archive_state='published') = (published_at is not null))
);
alter table swarm_delivery enable row level security;
alter table swarm_delivery force row level security;
drop policy if exists tenant_scope on swarm_delivery;
create policy tenant_scope on swarm_delivery to reinlab_app
  using (account_id = nullif(current_setting('app.account_id', true), '')::uuid)
  with check (account_id = nullif(current_setting('app.account_id', true), '')::uuid);
grant select, insert, update on swarm_delivery to reinlab_app;
revoke delete, truncate on swarm_delivery from reinlab_app;
create index if not exists swarm_delivery_pending_idx
  on swarm_delivery(account_id,archive_state,created_at) where archive_state <> 'published';
alter table swarm_run add column if not exists progress_seq bigint check (progress_seq >= 0);
alter table swarm_run add column if not exists delivery_draft jsonb;

-- 终态 run 的 publish 已 failed 时，现有扫描两支都找不到它。
create or replace function public.reinlab_swarm_active_accounts()
returns table(account_id uuid)
language sql security definer set search_path = pg_catalog, public
as $accounts$
  select r.account_id from public.swarm_run r
   where r.driver_version >= 2
     and r.state not in ('done','partial','unresolved','cancelled','failed')
  union select a.account_id from public.swarm_action a where a.state in ('pending','leased')
  union select d.account_id from public.swarm_delivery d where d.archive_state <> 'published'
$accounts$;
revoke all on function public.reinlab_swarm_active_accounts() from public, reinlab_app;
grant execute on function public.reinlab_swarm_active_accounts() to reinlab_app;
