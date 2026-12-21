-- 56 · AUTO Batch 2：常驻 Cron 调度补齐。
-- 1) auto_job.kind 正式允许 cron 任务（唯一 (dossier_id, slot) 索引已由 202612220001 预留）。
-- 2) auto_flow 允许系统流携带唯一 slug='sys-000'（其余 kind 仍受长度约束）。
-- 3) reinlab_auto_due_accounts() 幂等重建：同时返回有到期 job / 租约过期 job / 到期 schedule 的账号。

alter table public.auto_flow drop constraint if exists auto_flow_check;
alter table public.auto_flow
  add constraint auto_flow_check
  check (
    (slug is null and kind <> 'system')
    or (slug is not null and length(slug) between 1 and 80 and (kind <> 'system' or slug = 'sys-000'))
  );

alter table public.auto_job drop constraint if exists auto_job_kind_check;
alter table public.auto_job
  add constraint auto_job_kind_check
  check (kind in ('template_ensure','ingest_run','run','replay_diff','chat','cron'));

create unique index if not exists auto_job_cron_slot_uq
  on public.auto_job(account_id,dossier_id,slot)
  where kind='cron' and slot is not null;

create or replace function public.reinlab_auto_due_accounts() returns table(account_id uuid)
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
