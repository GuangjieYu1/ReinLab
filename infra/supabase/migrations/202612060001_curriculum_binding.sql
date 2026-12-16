-- 48 · 课程台：导入来源映射 + 群研委托绑定。
-- 课程正文与转录仍在 <kernelHome> 下；这两张表只记录「课程档 → 档案/运行」的
-- 归属关系，二者都与目标档案同事务写入，重启/重试时据此恢复。

create table if not exists curriculum_import_binding (
  account_id uuid not null references account(id) on delete cascade,
  source_id text not null,
  dossier_id uuid not null references dossier(id) on delete cascade,
  status text not null check (status in ('pending','ready')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (account_id, source_id)
);
create index if not exists curriculum_import_binding_dossier_idx
  on curriculum_import_binding(account_id, dossier_id);
alter table curriculum_import_binding enable row level security;
drop policy if exists tenant_scope on curriculum_import_binding;
create policy tenant_scope on curriculum_import_binding to reinlab_app
  using (account_id = nullif(current_setting('app.account_id', true), '')::uuid)
  with check (account_id = nullif(current_setting('app.account_id', true), '')::uuid);
grant select, insert, update, delete on curriculum_import_binding to reinlab_app;

-- 一门课可以因重派研留下多条记录；run_id 是主键的一部分，重试不会覆盖历史。
create table if not exists curriculum_scout_binding (
  account_id uuid not null references account(id) on delete cascade,
  curriculum_dossier_id uuid not null references dossier(id) on delete cascade,
  research_dossier_id uuid not null references dossier(id) on delete cascade,
  run_id uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (account_id, curriculum_dossier_id, run_id)
);
create index if not exists curriculum_scout_binding_research_idx
  on curriculum_scout_binding(account_id, research_dossier_id);
create index if not exists curriculum_scout_binding_run_idx
  on curriculum_scout_binding(account_id, run_id);
alter table curriculum_scout_binding enable row level security;
drop policy if exists tenant_scope on curriculum_scout_binding;
create policy tenant_scope on curriculum_scout_binding to reinlab_app
  using (account_id = nullif(current_setting('app.account_id', true), '')::uuid)
  with check (account_id = nullif(current_setting('app.account_id', true), '')::uuid);
grant select, insert, update, delete on curriculum_scout_binding to reinlab_app;
