-- 群研 v2 持久驱动启动扫描：应用角色受 RLS 约束，跨账户只能通过最小 definer 函数
-- 拿到「有未终态 v2 运行或待领动作」的账户 id，具体动作仍按账户上下文加锁领取。
create or replace function public.reinlab_swarm_active_accounts()
returns table(account_id uuid)
language sql
security definer
set search_path = pg_catalog, public
as $$
  select distinct r.account_id
    from public.swarm_run r
   where r.driver_version >= 2
     and r.state not in ('done','partial','unresolved','cancelled','failed')
  union
  select distinct a.account_id
    from public.swarm_action a
   where a.state in ('pending','leased');
$$;
revoke all on function public.reinlab_swarm_active_accounts() from public, reinlab_app;
grant execute on function public.reinlab_swarm_active_accounts() to reinlab_app;
