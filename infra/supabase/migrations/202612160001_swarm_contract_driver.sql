-- Swarm v2 第一批：契约接单、持久推进、预算内优雅结束（54-swarm-v2-core §8/§9）。
--
-- 所有新业务表带 account_id，与 swarm_run 用 (account_id, run_id) 外键；
-- 沿用 FORCE RLS / tenant_scope 与 reinlab_app 最小授权，不开放 delete/truncate。

-- 1) swarm_run：不可变契约、驱动版本、独立/交叉屏障、收尾原因与截止时间。
--    旧 run 的 driver_version 默认 0，继续按旧语义解释旧预算。
alter table swarm_run add column if not exists contract jsonb;
alter table swarm_run add column if not exists contract_revision integer not null default 0 check (contract_revision >= 0);
alter table swarm_run add column if not exists driver_version integer not null default 0 check (driver_version >= 0);
alter table swarm_run add column if not exists barrier_crossed_at timestamptz;
alter table swarm_run add column if not exists finish_reason text;
alter table swarm_run add column if not exists finish_deadline timestamptz;
-- v2 契约预算可以是 1 轮 / 1 分钟；旧人工计划仍由服务端按 4/30 缺省，不靠库约束偷偷抬升。
alter table swarm_run drop constraint if exists swarm_run_limit_rounds_check;
alter table swarm_run add constraint swarm_run_limit_rounds_check check (limit_rounds >= 1);
alter table swarm_run drop constraint if exists swarm_run_limit_minutes_check;
alter table swarm_run add constraint swarm_run_limit_minutes_check check (limit_minutes >= 1);
create index if not exists swarm_run_driver_idx
  on swarm_run(account_id, driver_version, state, updated_at);

-- 2) delegation：请求键/请求摘要幂等；同键不同载荷 409；预算写实际授权值。
alter table delegation add column if not exists request_key text;
alter table delegation add column if not exists request_hash text;
create unique index if not exists delegation_request_key_idx
  on delegation(account_id, from_dossier, request_key)
  where request_key is not null;
create index if not exists delegation_request_lookup_idx
  on delegation(account_id, request_key)
  where request_key is not null;

-- 3) swarm_action：持久动作队列。出队递增 generation，租约到期或按代次接管；
--    提交仅接受当前代次。动作包含 start/advance/retry_member/finish/publish。
create table if not exists swarm_action (
  account_id uuid not null,
  run_id uuid not null,
  key text not null check (length(key) between 1 and 200),
  kind text not null check (kind in ('start','advance','retry_member','finish','publish')),
  payload jsonb not null default '{}',
  state text not null default 'pending' check (state in ('pending','leased','done','failed','cancelled')),
  attempt integer not null default 0 check (attempt >= 0),
  next_at timestamptz not null default now(),
  lease_until timestamptz,
  generation bigint not null default 0 check (generation >= 0),
  turn_id uuid,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (account_id, run_id, key),
  foreign key (account_id, run_id) references swarm_run(account_id, run_id)
);
alter table swarm_action enable row level security;
alter table swarm_action force row level security;
drop policy if exists tenant_scope on swarm_action;
create policy tenant_scope on swarm_action to reinlab_app
  using (account_id = nullif(current_setting('app.account_id', true), '')::uuid)
  with check (account_id = nullif(current_setting('app.account_id', true), '')::uuid);
grant select, insert, update on swarm_action to reinlab_app;
revoke delete, truncate on swarm_action from reinlab_app;
create index if not exists swarm_action_due_idx
  on swarm_action(account_id, state, next_at);
create index if not exists swarm_action_run_idx
  on swarm_action(account_id, run_id, state);

-- 4) dsh_turn：外部启动的稳定 dispatch_key，同 run 内非空唯一，防止重启/并发双发。
alter table dsh_turn add column if not exists dispatch_key text;
create unique index if not exists dsh_turn_dispatch_key_idx
  on dsh_turn(account_id, run_id, dispatch_key)
  where dispatch_key is not null;

-- 5) swarm_spend_hold：费用统一预留/结算；actual_cny 允许 null（用量未知绝不记 0）。
create table if not exists swarm_spend_hold (
  account_id uuid not null,
  run_id uuid not null,
  request_key text not null check (length(request_key) between 1 and 200),
  reserved_cny numeric(18,6) not null check (reserved_cny >= 0),
  actual_cny numeric(18,6) check (actual_cny is null or actual_cny >= 0),
  state text not null default 'reserved'
    check (state in ('reserved','unknown','settled','released')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (account_id, run_id, request_key),
  foreign key (account_id, run_id) references swarm_run(account_id, run_id)
);
alter table swarm_spend_hold enable row level security;
alter table swarm_spend_hold force row level security;
drop policy if exists tenant_scope on swarm_spend_hold;
create policy tenant_scope on swarm_spend_hold to reinlab_app
  using (account_id = nullif(current_setting('app.account_id', true), '')::uuid)
  with check (account_id = nullif(current_setting('app.account_id', true), '')::uuid);
grant select, insert, update on swarm_spend_hold to reinlab_app;
revoke delete, truncate on swarm_spend_hold from reinlab_app;
create index if not exists swarm_spend_hold_run_idx
  on swarm_spend_hold(account_id, run_id, state);

-- 6) swarm_meta：v2 研究元数据（目标、维度、claim/evidence 附加字段）仍存这里；
--    kind 约束补上内部附加种类，不改既有 task/member 的读取方式。
alter table swarm_meta drop constraint if exists swarm_meta_kind_check;
alter table swarm_meta add constraint swarm_meta_kind_check
  check (kind in ('task','member','claim','evidence','review'));
