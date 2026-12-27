-- 56 · AUTO 自动化引擎工作台 Batch 1：存储蓝图（§8）。
-- 每张表带 account_id 租户前缀并强制 RLS；写入口最小权限；只追加事实表不授 UPDATE。
-- 预留 auto_schedule 与 auto_job.slot 供 Batch 2 常驻 cron 使用。

create table auto_flow (
 account_id uuid not null,
 dossier_id uuid not null,
 kind text not null default 'user' check(kind in ('user','template','system')),
 slug text,
 active_version integer,
 head_rev integer not null default 0 check(head_rev>=0),
 label_epoch bigint not null default 0,
 history_seq bigint not null default 0,
 next_run_seq bigint not null default 0,
 readonly boolean not null default false,
 created_at timestamptz not null default now(),
 primary key(account_id,dossier_id),
 foreign key(account_id,dossier_id) references dossier(account_id,id),
 check(slug is null or (kind<>'system' and length(slug) between 1 and 80)),
 check(active_version is null or active_version>0)
);
create unique index auto_flow_slug_uq on auto_flow(account_id,slug) where slug is not null;
create unique index auto_flow_system_uq on auto_flow(account_id) where kind='system';

create table auto_revision (
 account_id uuid not null,
 dossier_id uuid not null,
 rev integer not null check(rev>0),
 base_version integer,
 ops jsonb not null check(jsonb_typeof(ops)='array'),
 ir jsonb not null check(jsonb_typeof(ir)='object'),
 hash text not null check(hash ~ '^[0-9a-f]{64}$'),
 created_at timestamptz not null default now(),
 primary key(account_id,dossier_id,rev),
 foreign key(account_id,dossier_id) references auto_flow(account_id,dossier_id),
 check(base_version is null or base_version>0)
);

create table auto_version (
 account_id uuid not null,
 dossier_id uuid not null,
 version integer not null check(version>0),
 rev integer not null check(rev>0),
 hash text not null check(hash ~ '^[0-9a-f]{64}$'),
 diff_id uuid,
 published_at timestamptz not null default now(),
 primary key(account_id,dossier_id,version),
 unique(account_id,dossier_id,rev),
 foreign key(account_id,dossier_id,rev) references auto_revision(account_id,dossier_id,rev)
);
alter table auto_flow add foreign key(account_id,dossier_id,active_version)
 references auto_version(account_id,dossier_id,version);

create table auto_job (
 account_id uuid not null,
 job_id uuid not null default gen_random_uuid(),
 dossier_id uuid not null,
 kind text not null check(kind in ('template_ensure','ingest_run','run','replay_diff','chat')),
 payload jsonb not null default '{}' check(jsonb_typeof(payload)='object'),
 state text not null default 'queued' check(state in ('queued','running','succeeded','failed')),
 result jsonb,
 issues jsonb not null default '[]' check(jsonb_typeof(issues)='array'),
 generation bigint not null default 0,
 lease_until timestamptz,
 next_at timestamptz not null default now(),
 attempt integer not null default 0 check(attempt>=0),
 slot text,
 created_at timestamptz not null default now(),
 primary key(account_id,job_id),
 foreign key(account_id,dossier_id) references auto_flow(account_id,dossier_id),
 check((state='succeeded' and result is not null) or state<>'succeeded')
);
create unique index auto_job_cron_slot_uq on auto_job(account_id,dossier_id,slot)
 where kind='cron' and slot is not null;
create index auto_job_due on auto_job(state,next_at,account_id);
create index auto_job_lease on auto_job(lease_until,account_id) where state='running';

create table auto_run (
 account_id uuid not null,
 run_id uuid not null default gen_random_uuid(),
 dossier_id uuid not null,
 run_seq bigint not null check(run_seq>0),
 job_id uuid,
 mode text not null check(mode in ('live','bootstrap','dry_run','shadow')),
 version integer,
 rev integer not null check(rev>0),
 ir_hash text not null check(ir_hash ~ '^[0-9a-f]{64}$'),
 seed text not null,
 as_of timestamptz not null,
 input_manifest_cas text check(input_manifest_cas is null or input_manifest_cas ~ '^[0-9a-f]{64}$'),
 result_cas text check(result_cas is null or result_cas ~ '^[0-9a-f]{64}$'),
 state text not null default 'queued' check(state in ('queued','running','succeeded','failed','cancelled')),
 issues jsonb not null default '[]' check(jsonb_typeof(issues)='array'),
 started_at timestamptz not null default now(),
 ended_at timestamptz,
 primary key(account_id,run_id),
 unique(account_id,dossier_id,run_id),
 unique(account_id,dossier_id,run_seq),
 foreign key(account_id,dossier_id) references auto_flow(account_id,dossier_id),
 foreign key(account_id,dossier_id,rev) references auto_revision(account_id,dossier_id,rev),
 foreign key(account_id,dossier_id,version) references auto_version(account_id,dossier_id,version),
 foreign key(account_id,job_id) references auto_job(account_id,job_id),
 check(version is null or version>0)
);
create index auto_run_history on auto_run(account_id,dossier_id,ended_at desc nulls first);
create index auto_run_state on auto_run(dossier_id,state,started_at desc);

create table auto_node_stats (
 account_id uuid not null,
 run_id uuid not null,
 node_id text not null,
 sketch jsonb not null check(jsonb_typeof(sketch)='object' and pg_column_size(sketch)<2048 and octet_length(sketch::text)<2048),
 health text not null check(health in ('idle','running','ok','warning','critical','unknown')),
 sentinels jsonb not null default '[]' check(jsonb_typeof(sentinels)='array'),
 edge_counts jsonb not null default '{}' check(jsonb_typeof(edge_counts)='object'),
 coverage jsonb not null default '{}' check(jsonb_typeof(coverage)='object'),
 trace_index_cas text check(trace_index_cas is null or trace_index_cas ~ '^[0-9a-f]{64}$'),
 primary key(account_id,run_id,node_id),
 foreign key(account_id,run_id) references auto_run(account_id,run_id)
);

create table auto_tap (
 account_id uuid not null,
 run_id uuid not null,
 node_id text not null,
 tap_id text not null,
 state text not null default 'queued' check(state in ('queued','ready','partial','failed','expired')),
 manifest_cas text check(manifest_cas is null or manifest_cas ~ '^[0-9a-f]{64}$'),
 dropped_rows bigint not null default 0 check(dropped_rows>=0),
 expires_at timestamptz not null,
 primary key(account_id,run_id,node_id,tap_id),
 foreign key(account_id,run_id) references auto_run(account_id,run_id)
);

create table auto_cas_object (
 account_id uuid not null,
 hash text not null check(hash ~ '^[0-9a-f]{64}$'),
 bytes bigint not null default 0 check(bytes>=0),
 state text not null default 'ready' check(state in ('writing','ready','deleting')),
 lease_until timestamptz,
 created_at timestamptz not null default now(),
 primary key(account_id,hash)
);
create index auto_cas_object_lease on auto_cas_object(lease_until,account_id);

create table auto_cas_ref (
 account_id uuid not null,
 owner_type text not null check(owner_type in ('run','node','replay','program','cohort','tap')),
 owner_id uuid not null,
 slot text not null,
 hash text not null check(hash ~ '^[0-9a-f]{64}$'),
 expires_at timestamptz,
 pinned boolean not null default false,
 primary key(account_id,owner_type,owner_id,slot,hash),
 foreign key(account_id,hash) references auto_cas_object(account_id,hash)
);
create index auto_cas_ref_gc on auto_cas_ref(account_id,hash,expires_at);

create table auto_timeseries_record (
 account_id uuid not null,
 dossier_id uuid not null,
 dataset text not null,
 source_key text not null,
 revision integer not null check(revision>0),
 event_time timestamptz not null,
 available_at timestamptz not null,
 entity_key text not null check(length(entity_key) between 1 and 160),
 metric text not null,
 value double precision not null check(value>'-Infinity'::float8 and value<'Infinity'::float8),
 unit text not null,
 payload jsonb not null default '{}' check(jsonb_typeof(payload)='object'),
 content_hash text not null check(content_hash ~ '^[0-9a-f]{64}$'),
 ingest_run_id uuid,
 primary key(account_id,dossier_id,dataset,source_key,revision),
 foreign key(account_id,dossier_id) references auto_flow(account_id,dossier_id),
 foreign key(account_id,dossier_id,ingest_run_id) references auto_run(account_id,dossier_id,run_id)
);
create index auto_timeseries_lookup on auto_timeseries_record(account_id,dossier_id,dataset,entity_key,event_time desc);
create index auto_timeseries_visible on auto_timeseries_record(account_id,dossier_id,dataset,available_at,event_time);

create table auto_outcome (
 account_id uuid not null,
 run_id uuid not null,
 rule_id text not null,
 entity_key text not null check(length(entity_key) between 1 and 160),
 dossier_id uuid not null,
 hit boolean not null,
 notified boolean not null,
 score double precision,
 decision_at timestamptz not null,
 evidence_cas text check(evidence_cas is null or evidence_cas ~ '^[0-9a-f]{64}$'),
 primary key(account_id,run_id,rule_id,entity_key),
 foreign key(account_id,dossier_id,run_id) references auto_run(account_id,dossier_id,run_id)
);
create index auto_outcome_lookup on auto_outcome(account_id,dossier_id,rule_id,entity_key);

create table auto_label (
 account_id uuid not null,
 dossier_id uuid not null,
 run_id uuid not null,
 rule_id text not null,
 entity_key text not null check(length(entity_key) between 1 and 160),
 revision integer not null check(revision>0),
 label text not null check(label in ('golden_tp','fp','positive','negative')),
 reason text not null check(length(reason)>0),
 evidence_ref text not null check(evidence_ref ~ '^[0-9a-f]{64}$'),
 created_at timestamptz not null default now(),
 primary key(account_id,dossier_id,run_id,rule_id,entity_key,revision),
 foreign key(account_id,run_id,rule_id,entity_key) references auto_outcome(account_id,run_id,rule_id,entity_key),
 foreign key(account_id,dossier_id) references auto_flow(account_id,dossier_id)
);

create table auto_replay (
 account_id uuid not null,
 diff_id uuid not null default gen_random_uuid(),
 dossier_id uuid not null,
 job_id uuid,
 base_version integer,
 rev integer not null check(rev>0),
 draft_hash text not null check(draft_hash ~ '^[0-9a-f]{64}$'),
 basis_hash text not null check(basis_hash ~ '^[0-9a-f]{64}$'),
 cohort_cas text check(cohort_cas is null or cohort_cas ~ '^[0-9a-f]{64}$'),
 matrix jsonb not null default '[]' check(jsonb_typeof(matrix)='array'),
 gate jsonb not null default '{}' check(jsonb_typeof(gate)='object'),
 state text not null default 'queued' check(state in ('queued','running','succeeded','failed')),
 created_at timestamptz not null default now(),
 primary key(account_id,diff_id),
 unique(account_id,dossier_id,diff_id),
 foreign key(account_id,dossier_id) references auto_flow(account_id,dossier_id),
 foreign key(account_id,dossier_id,rev) references auto_revision(account_id,dossier_id,rev),
 foreign key(account_id,job_id) references auto_job(account_id,job_id),
 check(base_version is null or base_version>0)
);
create index auto_replay_history on auto_replay(account_id,dossier_id,created_at desc);

create table auto_transition (
 account_id uuid not null,
 diff_id uuid not null,
 run_id uuid not null,
 rule_id text not null,
 entity_key text not null check(length(entity_key) between 1 and 160),
 before text not null check(before in ('TP','FP','TN','FN','U+','U-','UNKNOWN')),
 after text not null check(after in ('TP','FP','TN','FN','U+','U-','UNKNOWN')),
 old_score double precision,
 new_score double precision,
 why text not null,
 trace_refs jsonb not null default '[]' check(jsonb_typeof(trace_refs)='array'),
 primary key(account_id,diff_id,run_id,rule_id,entity_key),
 foreign key(account_id,diff_id) references auto_replay(account_id,diff_id)
);
create index auto_transition_matrix on auto_transition(account_id,diff_id,before,after);

create table auto_alert_state (
 account_id uuid not null,
 dossier_id uuid not null,
 namespace text not null,
 rule_id text not null,
 entity_key text not null check(length(entity_key) between 1 and 160),
 state text not null check(state in ('OK','PENDING','FIRING','RESOLVED','FLAPPING_SUPPRESSED')),
 votes jsonb not null default '[]' check(jsonb_typeof(votes)='array'),
 counters jsonb not null default '{}' check(jsonb_typeof(counters)='object'),
 last_seen timestamptz,
 last_notify timestamptz,
 last_deviation double precision,
 incident_id uuid,
 policy_hash text not null check(policy_hash ~ '^[0-9a-f]{64}$'),
 primary key(account_id,dossier_id,namespace,rule_id,entity_key),
 foreign key(account_id,dossier_id) references auto_flow(account_id,dossier_id)
);

create table auto_incident (
 account_id uuid not null,
 incident_id uuid not null default gen_random_uuid(),
 dossier_id uuid not null,
 namespace text not null,
 rule_id text not null,
 entity_key text not null check(length(entity_key) between 1 and 160),
 opened_run_id uuid,
 opened_at timestamptz not null default now(),
 resolved_at timestamptz,
 primary key(account_id,incident_id),
 foreign key(account_id,dossier_id) references auto_flow(account_id,dossier_id),
 foreign key(account_id,opened_run_id) references auto_run(account_id,run_id)
);
create index auto_incident_open on auto_incident(account_id,dossier_id,namespace,rule_id,entity_key) where resolved_at is null;

create table auto_notification (
 account_id uuid not null,
 id uuid not null default gen_random_uuid(),
 incident_id uuid not null,
 run_id uuid not null,
 observation_id text not null,
 kind text not null check(kind in ('open','escalate')),
 snapshot jsonb not null check(jsonb_typeof(snapshot)='object'),
 at timestamptz not null default now(),
 read_at timestamptz,
 primary key(account_id,id),
 unique(account_id,incident_id,observation_id,kind),
 foreign key(account_id,incident_id) references auto_incident(account_id,incident_id),
 foreign key(account_id,run_id) references auto_run(account_id,run_id)
);
create index auto_notification_unread on auto_notification(account_id,at desc,id desc) where read_at is null;
create index auto_notification_feed on auto_notification(account_id,at desc,id desc);

create table auto_message (
 account_id uuid not null,
 thread_id uuid not null,
 seq integer not null check(seq>0),
 dossier_id uuid not null,
 job_id uuid not null,
 role text not null check(role in ('user','assistant','system','tool')),
 content jsonb not null check(jsonb_typeof(content)='object'),
 usage jsonb,
 created_at timestamptz not null default now(),
 primary key(account_id,thread_id,seq),
 unique(account_id,job_id,role),
 foreign key(account_id,dossier_id) references auto_flow(account_id,dossier_id),
 foreign key(account_id,job_id) references auto_job(account_id,job_id)
);

create table auto_schedule (
 account_id uuid not null,
 dossier_id uuid not null,
 utc text not null check(length(utc) between 1 and 80),
 enabled boolean not null default false,
 next_at timestamptz,
 last_slot text,
 lease_until timestamptz,
 generation bigint not null default 0,
 active_job_id uuid,
 primary key(account_id,dossier_id),
 foreign key(account_id,dossier_id) references auto_flow(account_id,dossier_id),
 foreign key(account_id,active_job_id) references auto_job(account_id,job_id)
);
create index auto_schedule_due on auto_schedule(enabled,next_at) where enabled;

create table auto_ingest_batch (
 account_id uuid not null,
 dossier_id uuid not null,
 batch_id text not null check(length(batch_id) between 1 and 200),
 request_hash text not null check(request_hash ~ '^[0-9a-f]{64}$'),
 run_id uuid,
 receipt jsonb not null default '{}' check(jsonb_typeof(receipt)='object'),
 created_at timestamptz not null default now(),
 primary key(account_id,dossier_id,batch_id),
 foreign key(account_id,dossier_id) references auto_flow(account_id,dossier_id),
 foreign key(account_id,dossier_id,run_id) references auto_run(account_id,dossier_id,run_id)
);

-- 新建 automation 档案时，同事务初始化空草稿；旧空档由服务层首次 ensure 补齐。
create function public.auto_flow_on_create() returns trigger
language plpgsql security definer set search_path=pg_catalog,public as $$
begin
 insert into public.auto_flow(account_id,dossier_id,kind) values(new.account_id,new.id,'user')
 on conflict(account_id,dossier_id) do nothing;
 return new;
end $$;
create trigger auto_flow_create after insert on dossier for each row
 when (new.bench='automation') execute function public.auto_flow_on_create();
insert into auto_flow(account_id,dossier_id,kind)
 select account_id,id,'user' from dossier where bench='automation'
 on conflict(account_id,dossier_id) do nothing;

-- 全部表强制租户 RLS 并授予最小权限。
do $$
declare t text;
begin
 foreach t in array array[
  'auto_flow','auto_revision','auto_version','auto_job','auto_run','auto_node_stats',
  'auto_tap','auto_cas_object','auto_cas_ref','auto_timeseries_record','auto_outcome',
  'auto_label','auto_replay','auto_transition','auto_alert_state','auto_incident',
  'auto_notification','auto_message','auto_schedule','auto_ingest_batch'] loop
  execute format('alter table %I enable row level security',t);
  execute format('alter table %I force row level security',t);
  execute format($p$create policy tenant_scope on %I to reinlab_app
    using(account_id=nullif(current_setting('app.account_id',true),'')::uuid)
    with check(account_id=nullif(current_setting('app.account_id',true),'')::uuid)$p$,t);
  execute format('revoke all on %I from public,reinlab_app',t);
  execute format('grant select,insert on %I to reinlab_app',t);
 end loop;
end $$;

grant update(active_version,head_rev,label_epoch,history_seq,next_run_seq,readonly)
 on auto_flow to reinlab_app;
grant update(state,result,issues,generation,lease_until,next_at,attempt,slot)
 on auto_job to reinlab_app;
grant update(state,input_manifest_cas,result_cas,issues,started_at,ended_at,seed,as_of)
 on auto_run to reinlab_app;
grant update(sketch,health,sentinels,edge_counts,coverage,trace_index_cas)
 on auto_node_stats to reinlab_app;
grant update(state,manifest_cas,dropped_rows,expires_at)
 on auto_tap to reinlab_app;
grant update(bytes,state,lease_until) on auto_cas_object to reinlab_app;
grant delete on auto_cas_object to reinlab_app;
grant update(expires_at,pinned) on auto_cas_ref to reinlab_app;
grant delete on auto_cas_ref to reinlab_app;
grant update(state,matrix,gate,cohort_cas) on auto_replay to reinlab_app;
grant update(state,votes,counters,last_seen,last_notify,last_deviation,incident_id,policy_hash)
 on auto_alert_state to reinlab_app;
grant update(resolved_at) on auto_incident to reinlab_app;
grant update(read_at) on auto_notification to reinlab_app;
grant update(utc,enabled,next_at,last_slot,lease_until,generation,active_job_id)
 on auto_schedule to reinlab_app;
grant update(receipt) on auto_ingest_batch to reinlab_app;

create function public.reinlab_auto_due_accounts() returns table(account_id uuid)
language sql security definer set search_path=pg_catalog,public as $$
 select j.account_id from public.auto_job j
  where (j.state='queued' and j.next_at<=now())
     or (j.state='running' and (j.lease_until is null or j.lease_until<=now()))
 union
 select s.account_id from public.auto_schedule s
  where s.enabled and s.next_at is not null and s.next_at<=now()
$$;
revoke all on function public.reinlab_auto_due_accounts() from public;
grant execute on function public.reinlab_auto_due_accounts() to reinlab_app;
