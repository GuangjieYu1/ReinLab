-- 设置页 · 模型（design/prd/39-settings-models-brief.md）：供应商、型号、价格、默认与各助手型号。
create table if not exists settings_provider (
  account_id uuid not null references account(id),
  id text not null check (id ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  label text not null,
  api text not null check (api in ('anthropic-messages','openai-responses','openai-chat')),
  base_url text not null,
  api_key_enc text,
  key_hint text,
  models jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (account_id, id)
);
alter table settings_provider enable row level security;
drop policy if exists tenant_scope on settings_provider;
create policy tenant_scope on settings_provider using (account_id = current_setting('app.account_id', true)::uuid);
grant select, insert, update, delete on settings_provider to reinlab_app;

-- 价格单独存：local_env 的供应商只读，但价格可在页面上填。
create table if not exists settings_model_price (
  account_id uuid not null references account(id),
  provider_id text not null,
  model_id text not null,
  price jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (account_id, provider_id, model_id)
);
alter table settings_model_price enable row level security;
drop policy if exists tenant_scope on settings_model_price;
create policy tenant_scope on settings_model_price using (account_id = current_setting('app.account_id', true)::uuid);
grant select, insert, update, delete on settings_model_price to reinlab_app;

create table if not exists settings_default_model (
  account_id uuid primary key references account(id),
  model text not null,
  updated_at timestamptz not null default now()
);
alter table settings_default_model enable row level security;
drop policy if exists tenant_scope on settings_default_model;
create policy tenant_scope on settings_default_model using (account_id = current_setting('app.account_id', true)::uuid);
grant select, insert, update, delete on settings_default_model to reinlab_app;

create table if not exists settings_role_model (
  account_id uuid not null references account(id),
  bench text not null,
  role text not null,
  model text,
  updated_at timestamptz not null default now(),
  primary key (account_id, bench, role)
);
alter table settings_role_model enable row level security;
drop policy if exists tenant_scope on settings_role_model;
create policy tenant_scope on settings_role_model using (account_id = current_setting('app.account_id', true)::uuid);
grant select, insert, update, delete on settings_role_model to reinlab_app;

-- 旧偏好迁成新表（provider 名按 local.env 的 deepseek-official）。
insert into settings_role_model(account_id, bench, role, model)
select account_id, 'creative', role, 'deepseek-official/' || model from account_model_pref
on conflict (account_id, bench, role) do nothing;
