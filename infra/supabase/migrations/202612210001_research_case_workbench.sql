-- 55 · 研究案卷工作台：案卷、定稿版本链、Skill、自研实验室与跨台聚合（55a §1）。
--
-- 唯一业务主键仍是 (account_id, dossier_id)。旧 202612160001–004 的 driver/action、
-- document/receipt/probe、round_gap 和 delivery 语义全部保留。

alter table dossier add constraint dossier_case_bench_uq unique(account_id,id,bench);

create table research_case (
 account_id uuid not null, dossier_id uuid not null,
 bench text not null default 'research' check(bench='research'),
 case_kind text not null default 'standalone'
   check(case_kind in ('standalone','delegation_aggregate')),
 upstream_bench text, upstream_dossier_id uuid, upstream_title text,
 canonical_id uuid,
 skill_slug text,
 deliverable_blueprint jsonb check(jsonb_typeof(deliverable_blueprint)='object'),
 interview jsonb not null default '{"revision":0,"messages":[],"blueprintSample":null}',
 active_master_version integer check(active_master_version>0),
 compile_seq bigint not null default 0, applied_seq bigint not null default 0,
 pending_trigger text, next_at timestamptz not null default now(),
 updated_at timestamptz not null default now(),
 primary key(account_id,dossier_id),
 foreign key(account_id,dossier_id,bench) references dossier(account_id,id,bench),
 foreign key(account_id,upstream_dossier_id,upstream_bench) references dossier(account_id,id,bench),
 foreign key(account_id,canonical_id) references research_case(account_id,dossier_id),
 check(canonical_id<>dossier_id),
 check((case_kind='standalone' and num_nonnulls(upstream_bench,upstream_dossier_id,upstream_title)=0)
    or (case_kind='delegation_aggregate' and canonical_id is null and upstream_dossier_id<>dossier_id
        and num_nonnulls(upstream_bench,upstream_dossier_id,upstream_title)=3)),
 check(applied_seq between 0 and compile_seq)
);
-- 同一上游只聚合到唯一根案卷；standalone（upstream_dossier_id is null）允许同账号多个独立案卷。
create unique index research_case_upstream_uq
 on research_case(account_id,upstream_dossier_id) where upstream_dossier_id is not null;
create index research_case_list on research_case(account_id,case_kind,updated_at desc) where canonical_id is null;
create index research_case_alias on research_case(account_id,canonical_id) where canonical_id is not null;
create index research_case_due on research_case(next_at,account_id) where compile_seq>applied_seq;

create table research_master_deliverable (
 account_id uuid not null, dossier_id uuid not null, version integer not null check(version>0),
 title text not null, format_label text not null, markdown text not null check(length(markdown)>0),
 structured_data jsonb not null check(jsonb_typeof(structured_data)='object'),
 citations jsonb not null check(jsonb_typeof(citations)='array'),
 disputes_and_unknowns jsonb not null check(jsonb_typeof(disputes_and_unknowns)='array'),
 change_summary jsonb not null check(jsonb_typeof(change_summary)='array'),
 from_version integer, source_run_ids jsonb not null check(jsonb_typeof(source_run_ids)='array'),
 trigger_kind text not null check(trigger_kind in ('swarm','lab','manual','lazy','restore')),
 input_hash text not null, created_at timestamptz not null default now(),
 primary key(account_id,dossier_id,version),
 foreign key(account_id,dossier_id) references research_case(account_id,dossier_id),
 foreign key(account_id,dossier_id,from_version)
   references research_master_deliverable(account_id,dossier_id,version),
 check((version=1 and from_version is null) or
       (version>1 and from_version is not null and from_version=version-1))
);
alter table research_case add foreign key(account_id,dossier_id,active_master_version)
 references research_master_deliverable(account_id,dossier_id,version);

create table research_skill (
 account_id uuid not null references account(id), slug text not null,
 format_label text not null, style text not null,
 sections jsonb not null check(jsonb_typeof(sections)='array' and jsonb_array_length(sections)>0),
 lenses jsonb not null check(jsonb_typeof(lenses)='array'),
 sample text not null, mode text not null check(mode in ('discovery','audit','supplement')),
 revision integer not null default 1 check(revision>0), deleted_at timestamptz,
 updated_at timestamptz not null default now(), primary key(account_id,slug),
 check(length(slug) between 1 and 32 and slug not in ('提案','调研报告','开题报告','决策备忘录','事实核查'))
);

create table research_auto_lab_run (
 account_id uuid not null, lab_run_id uuid not null default gen_random_uuid(), dossier_id uuid not null,
 goal text not null, metric_name text not null, direction text not null check(direction in ('max','min')),
 eval_command jsonb not null check(jsonb_typeof(eval_command)='array'),
 budget_cny numeric(12,2) not null default 0 check(budget_cny=0),
 max_iterations integer not null check(max_iterations between 1 and 50),
 max_seconds integer not null check(max_seconds between 10 and 3600),
 timeout_seconds integer not null check(timeout_seconds between 1 and 120 and timeout_seconds<=max_seconds),
 seed_refs jsonb not null check(jsonb_typeof(seed_refs)='array'), seed_hash text,
 auto_fuse_master boolean not null default true, fuse_requested boolean not null default false,
 state text not null default 'queued' check(state in ('queued','running','cancelling','completed','cancelled','failed')),
 best_iteration integer, best_metric double precision, conclusion text, error_code text,
 generation bigint not null default 0, lease_until timestamptz,
 created_at timestamptz not null default now(), started_at timestamptz, ended_at timestamptz,
 primary key(account_id,lab_run_id),
 foreign key(account_id,dossier_id) references research_case(account_id,dossier_id),
 check((best_iteration is null)=(best_metric is null)),
 check(state<>'completed' or (best_iteration is not null and conclusion is not null))
);
create unique index lab_one_active on research_auto_lab_run(account_id)
 where state in ('queued','running','cancelling');
create index lab_history on research_auto_lab_run(account_id,dossier_id,created_at desc);
create index lab_due on research_auto_lab_run(lease_until,account_id) where ended_at is null;

create table research_auto_lab_iteration (
 account_id uuid not null, lab_run_id uuid not null, iteration integer not null check(iteration>=0),
 parent_iteration integer, hypothesis text not null, code_diff text not null,
 stdout text not null, stderr text not null, metric double precision,
 decision text not null check(decision in ('baseline','kept','reverted','error')),
 snapshot_hash text, duration_ms integer not null check(duration_ms>=0), error_code text,
 created_at timestamptz not null default now(),
 primary key(account_id,lab_run_id,iteration),
 foreign key(account_id,lab_run_id) references research_auto_lab_run(account_id,lab_run_id),
 foreign key(account_id,lab_run_id,parent_iteration)
   references research_auto_lab_iteration(account_id,lab_run_id,iteration),
 check((iteration=0 and parent_iteration is null and decision in ('baseline','error'))
    or (iteration>0 and parent_iteration is not null and parent_iteration<iteration and decision<>'baseline')),
 check((metric is null)=(decision='error')),
 check(metric>'-Infinity'::float8 and metric<'Infinity'::float8),
 check((snapshot_hash is not null)=(decision in ('baseline','kept')))
);
alter table research_auto_lab_run add foreign key(account_id,lab_run_id,best_iteration)
 references research_auto_lab_iteration(account_id,lab_run_id,iteration);

insert into research_case(account_id,dossier_id) select account_id,id from dossier where bench='research';
-- 旧档只有唯一可证上游时才归并。保留物理路径和历史回执。
with links as (
 select distinct g.account_id a,g.to_dossier d,u.id src,u.bench b,u.title t,r.created_at ts
 from delegation g join dossier u on (u.account_id,u.id)=(g.account_id,g.from_dossier)
 join dossier r on (r.account_id,r.id)=(g.account_id,g.to_dossier)
 where g.to_bench='research' and r.bench='research' and r.deletion='none' and r.id<>u.id
), ranked as (
 select *,count(*) over(partition by a,d) n from links
), owners as (
 select *,first_value(d) over(partition by a,src order by ts,d) root from ranked where n=1
)
update research_case c set
 case_kind=case when d=root then 'delegation_aggregate' else 'standalone' end,
 canonical_id=case when d<>root then root end,
 upstream_dossier_id=case when d=root then src end,
 upstream_bench=case when d=root then b end, upstream_title=case when d=root then t end
from owners where c.account_id=a and c.dossier_id=d;

create function research_case_on_create() returns trigger language plpgsql as $$
begin
 insert into public.research_case(account_id,dossier_id) values(new.account_id,new.id);
 return new;
end $$;
create trigger research_case_create after insert on dossier for each row
 when (new.bench='research') execute function research_case_on_create();

do $$
declare t text;
begin
 foreach t in array array['research_case','research_master_deliverable','research_skill',
                          'research_auto_lab_run','research_auto_lab_iteration'] loop
  execute format('alter table %I enable row level security',t);
  execute format('alter table %I force row level security',t);
  execute format($p$create policy tenant_scope on %I to reinlab_app
    using(account_id=nullif(current_setting('app.account_id',true),'')::uuid)
    with check(account_id=nullif(current_setting('app.account_id',true),'')::uuid)$p$,t);
  execute format('revoke all on %I from public,reinlab_app',t);
  execute format('grant select,insert on %I to reinlab_app',t);
 end loop;
end $$;
grant update on research_case,research_skill,research_auto_lab_run to reinlab_app;

-- 发布/实验通知持久信号：历史行标 true，新行默认 false。
alter table swarm_delivery add column master_notified boolean not null default true;
alter table swarm_delivery alter column master_notified set default false;
grant update(master_notified) on swarm_delivery to reinlab_app;
create index delivery_notify on swarm_delivery(account_id,run_id)
 where archive_state='published' and not master_notified;
alter table research_auto_lab_run add column master_notified boolean not null default false;
create function public.reinlab_research_due_accounts() returns table(account_id uuid)
language sql security definer set search_path=pg_catalog,public as $$
 select c.account_id from public.research_case c where c.compile_seq>c.applied_seq and c.next_at<=now()
 union select d.account_id from swarm_delivery d where d.archive_state='published' and not d.master_notified
 union select r.account_id from research_auto_lab_run r where r.state='completed'
  and (r.auto_fuse_master or r.fuse_requested) and not r.master_notified
 union select l.account_id from public.research_auto_lab_run l
 where l.ended_at is null and (l.lease_until is null or l.lease_until<=now())
$$;
revoke all on function public.reinlab_research_due_accounts() from public;
grant execute on function public.reinlab_research_due_accounts() to reinlab_app;
