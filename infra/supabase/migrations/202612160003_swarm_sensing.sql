-- 群研 v2 第二批：CAS 文档、工具回执、机械探针与黑板增量字段（54-swarm-v2-core §3/§4/§7/§8）。
--
-- 所有新业务表带 account_id，与 swarm_run 用 (account_id, run_id) 外键；
-- 沿用 FORCE RLS / tenant_scope 与 reinlab_app 最小授权，不开放 delete/truncate。

-- 1) swarm_document：同 run 内一份文档观察快照（正文落在宿主机 CAS，库里只存相对键与摘要）。
create table if not exists swarm_document (
  account_id uuid not null,
  run_id uuid not null,
  doc_id text not null check (length(doc_id) between 1 and 200),
  url_key text not null check (length(url_key) between 1 and 4000),
  read_profile text not null default 'default' check (length(read_profile) between 1 and 80),
  observed_at timestamptz not null default now(),
  final_url text not null check (length(final_url) between 1 and 4000),
  page_type text not null
    check (page_type in ('primary_asset','article','hub_index','aggregator','paywall','code_repo')),
  chain jsonb not null default '[]',
  toc jsonb not null default '[]',
  candidates jsonb not null default '[]',
  body_hash text check (body_hash is null or length(body_hash) between 1 and 128),
  asset_hash text check (asset_hash is null or length(asset_hash) between 1 and 128),
  storage_key text check (storage_key is null or length(storage_key) between 1 and 1000),
  title text,
  http_status integer,
  mime_type text,
  created_at timestamptz not null default now(),
  primary key (account_id, run_id, doc_id),
  foreign key (account_id, run_id) references swarm_run(account_id, run_id)
);
alter table swarm_document enable row level security;
alter table swarm_document force row level security;
drop policy if exists tenant_scope on swarm_document;
create policy tenant_scope on swarm_document to reinlab_app
  using (account_id = nullif(current_setting('app.account_id', true), '')::uuid)
  with check (account_id = nullif(current_setting('app.account_id', true), '')::uuid);
grant select, insert, update on swarm_document to reinlab_app;
revoke delete, truncate on swarm_document from reinlab_app;
create index if not exists swarm_document_lookup_idx
  on swarm_document(account_id, run_id, url_key, read_profile, observed_at);

-- 2) swarm_receipt：每次工具/宿主观察回执。id 主键保留同字节多次独立观察；
--    call_key 非空时唯一去重（重试同一调用键只留一条）。
create table if not exists swarm_receipt (
  account_id uuid not null,
  run_id uuid not null,
  id text not null check (length(id) between 1 and 200),
  member text not null default 'unknown' check (length(member) between 1 and 120),
  session_id text,
  task_id text,
  route_id text,
  parent_id text,
  op text not null check (length(op) between 1 and 120),
  normalized_key text not null check (length(normalized_key) between 1 and 4000),
  doc_id text,
  observed_at timestamptz not null default now(),
  details jsonb not null default '{}',
  call_key text,
  created_at timestamptz not null default now(),
  primary key (account_id, run_id, id),
  foreign key (account_id, run_id) references swarm_run(account_id, run_id),
  foreign key (account_id, run_id, doc_id)
    references swarm_document(account_id, run_id, doc_id)
);
alter table swarm_receipt enable row level security;
alter table swarm_receipt force row level security;
drop policy if exists tenant_scope on swarm_receipt;
create policy tenant_scope on swarm_receipt to reinlab_app
  using (account_id = nullif(current_setting('app.account_id', true), '')::uuid)
  with check (account_id = nullif(current_setting('app.account_id', true), '')::uuid);
grant select, insert, update on swarm_receipt to reinlab_app;
revoke delete, truncate on swarm_receipt from reinlab_app;
create index if not exists swarm_receipt_op_idx
  on swarm_receipt(account_id, run_id, op, normalized_key);
create index if not exists swarm_receipt_member_doc_idx
  on swarm_receipt(account_id, run_id, member, doc_id);
create unique index if not exists swarm_receipt_call_key_idx
  on swarm_receipt(account_id, run_id, call_key)
  where call_key is not null;

-- 3) swarm_probe：机械探针结果。失败观测也落库；相同输入快照 / 目标 / 要求 / 规则版本幂等。
--    target_key 非空，运行级全局要求用保留键 '__global__'。
create table if not exists swarm_probe (
  account_id uuid not null,
  run_id uuid not null,
  id uuid not null default gen_random_uuid(),
  receipt_id text not null check (length(receipt_id) between 1 and 200),
  target_key text not null check (length(target_key) between 1 and 200),
  requirement_id text not null check (length(requirement_id) between 1 and 200),
  rule_version text not null check (length(rule_version) between 1 and 120),
  passed boolean not null,
  reason text,
  measurements jsonb not null default '{}',
  candidates jsonb not null default '[]',
  observed_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  primary key (account_id, run_id, id),
  foreign key (account_id, run_id) references swarm_run(account_id, run_id),
  foreign key (account_id, run_id, receipt_id)
    references swarm_receipt(account_id, run_id, id)
);
alter table swarm_probe enable row level security;
alter table swarm_probe force row level security;
drop policy if exists tenant_scope on swarm_probe;
create policy tenant_scope on swarm_probe to reinlab_app
  using (account_id = nullif(current_setting('app.account_id', true), '')::uuid)
  with check (account_id = nullif(current_setting('app.account_id', true), '')::uuid);
grant select, insert, update on swarm_probe to reinlab_app;
revoke delete, truncate on swarm_probe from reinlab_app;
create unique index if not exists swarm_probe_idempotent_idx
  on swarm_probe(account_id, run_id, receipt_id, target_key, requirement_id, rule_version);

-- 4) 黑板增量列：全部可空以兼容旧行。
alter table swarm_evidence add column if not exists doc_id text;
alter table swarm_evidence add column if not exists probe_id uuid;
alter table swarm_evidence add column if not exists source_level text;
alter table swarm_evidence add column if not exists source_criterion text;
alter table swarm_evidence add column if not exists observed_at timestamptz;

alter table swarm_claim add column if not exists scope text;
alter table swarm_claim add column if not exists valid_window jsonb;
alter table swarm_claim add column if not exists target_id text;
alter table swarm_claim add column if not exists dimension_ids jsonb;

alter table swarm_review add column if not exists outcome text;
alter table swarm_review add column if not exists receipt_ids jsonb;
alter table swarm_review add column if not exists conflict_refs jsonb;
