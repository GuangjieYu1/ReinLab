-- 素材库操作记录（删除等）。只增不改。
create table if not exists creative_asset_log (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null,
  dossier_id uuid,
  asset_kind text not null,
  asset_id text not null,
  action text not null,
  actor text not null,
  detail jsonb,
  at timestamptz not null default now()
);
create index if not exists creative_asset_log_scope_idx on creative_asset_log(account_id, at desc);
alter table creative_asset_log enable row level security;
drop policy if exists tenant_scope on creative_asset_log;
create policy tenant_scope on creative_asset_log using (account_id = current_setting('app.account_id', true)::uuid);

grant select, insert, update, delete on creative_asset_log to reinlab_app;
