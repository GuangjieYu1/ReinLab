-- 42 · 公共资产库与五轨视频拆解：主存三张表 + 账号 RLS + 应用角色授权。
-- 公共库按账号隔离，不依赖 dossier；引用表把 41 的档案素材钉在公共资产上。

-- 复合外键需要一个 (id,dossier_id) 的唯一键，确保引用的档案素材确实属于同一档案。
create unique index if not exists asset_id_dossier_key on asset(id, dossier_id);

create table if not exists vault_asset (
  account_id uuid not null references account(id) on delete cascade,
  id uuid not null default gen_random_uuid(),
  type text not null check (type in ('model3d','motion','performance','camera','character','scene')),
  name text not null,
  tags text[] not null default '{}',
  prompt text not null default '',
  payload jsonb not null default '{}'::jsonb,
  source text not null check (source in ('user','decomposition','polyhaven')),
  source_key text,
  status text not null default 'active' check (status in ('active','deleted')),
  files jsonb not null default '[]'::jsonb,
  thumb_path text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (account_id, id),
  check (jsonb_typeof(payload) = 'object'),
  check (jsonb_typeof(files) = 'array')
);
-- Poly Haven 的 source_key 为 polyhaven/<slug>/1k；账号内唯一，含软删行。
create unique index if not exists vault_asset_source_key_idx
  on vault_asset(account_id, source_key) where source_key is not null;
create index if not exists vault_asset_list_idx
  on vault_asset(account_id, status, updated_at desc);
create index if not exists vault_asset_type_idx
  on vault_asset(account_id, type, updated_at desc);
alter table vault_asset enable row level security;
drop policy if exists tenant_scope on vault_asset;
create policy tenant_scope on vault_asset to reinlab_app
  using (account_id = nullif(current_setting('app.account_id', true), '')::uuid)
  with check (account_id = nullif(current_setting('app.account_id', true), '')::uuid);
grant select, insert, update, delete on vault_asset to reinlab_app;

create table if not exists vault_ref (
  account_id uuid not null,
  id uuid not null default gen_random_uuid(),
  dossier_id uuid not null,
  vault_id uuid not null,
  local_asset_id uuid not null,
  local_version_id uuid,
  created_at timestamptz not null default now(),
  primary key (account_id, id),
  unique (account_id, dossier_id, vault_id),
  foreign key (account_id, vault_id) references vault_asset(account_id, id) on delete restrict,
  -- 档案必须属于同一账号。
  foreign key (account_id, dossier_id) references dossier(account_id, id) on delete cascade,
  -- 41 素材必须属于同一档案（账号归属由上面的 dossier 复合外键保证）。
  foreign key (local_asset_id, dossier_id) references asset(id, dossier_id) on delete cascade,
  foreign key (local_version_id) references asset_version(id) on delete set null
);
create index if not exists vault_ref_vault_idx on vault_ref(account_id, vault_id);
create index if not exists vault_ref_local_idx on vault_ref(local_asset_id);
alter table vault_ref enable row level security;
drop policy if exists tenant_scope on vault_ref;
create policy tenant_scope on vault_ref to reinlab_app
  using (account_id = nullif(current_setting('app.account_id', true), '')::uuid)
  with check (account_id = nullif(current_setting('app.account_id', true), '')::uuid);
grant select, insert, update, delete on vault_ref to reinlab_app;

create table if not exists vault_decomposition (
  account_id uuid not null references account(id) on delete cascade,
  id uuid not null default gen_random_uuid(),
  status text not null default 'queued' check (status in ('queued','running','succeeded','failed')),
  title text not null,
  tracks text[] not null,
  input jsonb not null default '{}'::jsonb,
  budget jsonb not null default '{}'::jsonb,
  reserved_cny numeric(18,6) not null default 0 check (reserved_cny >= 0),
  cost_known boolean not null default false,
  cost_cny numeric(18,6) check (cost_cny is null or cost_cny >= 0),
  asset_ids jsonb not null default '{}'::jsonb,
  error jsonb,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (account_id, id),
  check (jsonb_typeof(input) = 'object'),
  check (jsonb_typeof(budget) = 'object'),
  check (jsonb_typeof(asset_ids) = 'object'),
  check (not cost_known or cost_cny is not null)
);
create index if not exists vault_decomposition_queue_idx
  on vault_decomposition(account_id, status, created_at);
create index if not exists vault_decomposition_reserved_idx
  on vault_decomposition(account_id, reserved_cny) where reserved_cny > 0;
alter table vault_decomposition enable row level security;
drop policy if exists tenant_scope on vault_decomposition;
create policy tenant_scope on vault_decomposition to reinlab_app
  using (account_id = nullif(current_setting('app.account_id', true), '')::uuid)
  with check (account_id = nullif(current_setting('app.account_id', true), '')::uuid);
grant select, insert, update, delete on vault_decomposition to reinlab_app;
