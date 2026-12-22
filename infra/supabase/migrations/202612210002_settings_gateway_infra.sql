-- 56 · 设置网关与用量基础设施（design/prd/56a-settings-infra-gateway-arch.md §1）。
-- 幂等写法：可重复执行不报错。
begin;

alter table settings_provider
  add column if not exists source text not null default 'account'
    check (source in ('account','local_env','external_magpie')),
  add column if not exists enabled boolean not null default true,
  add column if not exists priority integer not null default 100
    check (priority between 0 and 9999),
  add column if not exists fallback_provider_id text
    check (fallback_provider_id <> id
      and fallback_provider_id ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  add column if not exists quota_config jsonb not null default '{"probeKind":"none"}'
    check (jsonb_typeof(quota_config) = 'object');

create table if not exists provider_runtime_state (
  account_id uuid not null references account(id),
  provider_id text not null,
  quota jsonb,
  quota_at timestamptz,
  rate_limits jsonb,
  headers_at timestamptz,
  cooldown_until timestamptz,
  last_error text,
  error_at timestamptz,
  primary key (account_id, provider_id)
);

alter table provider_runtime_state enable row level security;
alter table provider_runtime_state force row level security;
drop policy if exists tenant_scope on provider_runtime_state;
create policy tenant_scope on provider_runtime_state
  using (account_id = nullif(current_setting('app.account_id', true), '')::uuid)
  with check (account_id = nullif(current_setting('app.account_id', true), '')::uuid);
grant select, insert, update, delete on provider_runtime_state to reinlab_app;

-- settings_provider 继承 202611150001 的 tenant_scope 和表级授权；这里再确保一次。
grant select, insert, update, delete on settings_provider to reinlab_app;

alter table usage_record alter column dossier_id drop not null;
create index if not exists usage_record_account_time
  on usage_record(account_id, recorded_at);

commit;
