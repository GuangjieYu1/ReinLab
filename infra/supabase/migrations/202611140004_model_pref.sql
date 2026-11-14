-- 助手模型偏好（按账号 + 台 + 角色）。只存选中的型号 id。
create table if not exists account_model_pref (
  account_id uuid not null references account(id),
  bench text not null,
  role text not null,
  model text not null,
  updated_at timestamptz not null default now(),
  primary key (account_id, bench, role)
);
alter table account_model_pref enable row level security;
drop policy if exists tenant_scope on account_model_pref;
create policy tenant_scope on account_model_pref using (account_id = current_setting('app.account_id', true)::uuid);
grant select, insert, update, delete on account_model_pref to reinlab_app;
