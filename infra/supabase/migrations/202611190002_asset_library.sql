-- 41 第二批：素材表（asset_folder / asset / asset_version / asset_ref）。第一批 2a 只建表，不回填。
create table if not exists asset_folder (
  id uuid primary key default gen_random_uuid(),
  dossier_id uuid not null,
  bench text not null,
  path text not null,
  label text not null,
  depth int not null check (depth between 1 and 3),
  fixed boolean not null default false,
  accepts text[] not null default '{}',
  sort int not null default 0,
  created_at timestamptz not null default now(),
  unique (dossier_id, path)
);
alter table asset_folder enable row level security;
drop policy if exists tenant_scope on asset_folder;
create policy tenant_scope on asset_folder using (dossier_id in (select dossier_id from creative_world where account_id = current_setting('app.account_id', true)::uuid));
grant select, insert, update, delete on asset_folder to reinlab_app;

create table if not exists asset (
  id uuid primary key default gen_random_uuid(),
  dossier_id uuid not null,
  folder_id uuid not null references asset_folder(id),
  name text not null,
  kind text not null check (kind in ('text','image','model','video','geo','audio')),
  source text not null check (source in ('user','ai','found')),
  current_version_id uuid,
  status text not null default 'active' check (status in ('active','deleted')),
  legacy_ref text,
  created_by text not null default 'system',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists asset_name_active_idx on asset(dossier_id, folder_id, name) where status='active';
create index if not exists asset_legacy_idx on asset(dossier_id, legacy_ref);
alter table asset enable row level security;
drop policy if exists tenant_scope on asset;
create policy tenant_scope on asset using (dossier_id in (select dossier_id from creative_world where account_id = current_setting('app.account_id', true)::uuid));
grant select, insert, update, delete on asset to reinlab_app;

create table if not exists asset_version (
  id uuid primary key default gen_random_uuid(),
  asset_id uuid not null references asset(id) on delete cascade,
  n int not null,
  parent_version_id uuid,
  content_hash text,
  storage text not null check (storage in ('inline','file')),
  body text,
  file_id text,
  view text,
  mime text,
  bytes bigint,
  summary text,
  summary_model text,
  cost_cny numeric,
  cost_known boolean not null default false,
  actor text not null default 'system',
  op_seq bigint,
  created_at timestamptz not null default now(),
  unique (asset_id, n)
);
alter table asset_version enable row level security;
drop policy if exists tenant_scope on asset_version;
create policy tenant_scope on asset_version using (asset_id in (select id from asset where dossier_id in (select dossier_id from creative_world where account_id = current_setting('app.account_id', true)::uuid)));
grant select, insert, update, delete on asset_version to reinlab_app;

create table if not exists asset_ref (
  id uuid primary key default gen_random_uuid(),
  asset_id uuid not null references asset(id) on delete cascade,
  version_id uuid,
  user_type text not null check (user_type in ('entity','place','chapter','scene','shot','world','asset')),
  user_id text not null,
  role text not null,
  label text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists asset_ref_asset_idx on asset_ref(asset_id);
alter table asset_ref enable row level security;
drop policy if exists tenant_scope on asset_ref;
create policy tenant_scope on asset_ref using (asset_id in (select id from asset where dossier_id in (select dossier_id from creative_world where account_id = current_setting('app.account_id', true)::uuid)));
grant select, insert, update, delete on asset_ref to reinlab_app;
