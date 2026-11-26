-- 42：服务重启时把上一个进程遗留的 running 标失败，并交回 queued 供启动续跑。
-- 用 definer 函数跨账号读一次；正常业务读写仍走 withAccount + RLS。
create or replace function reinlab_vault_recover()
returns table(account_id uuid, id uuid)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  update vault_decomposition
     set status = 'failed',
         error = jsonb_build_object(
           'code', 'INTERRUPTED',
           'message', '服务重启时这个任务还在运行，已标失败；不会自动重发计费请求。'
         ),
         finished_at = now(),
         updated_at = now()
   where status = 'running';
  return query
    select d.account_id, d.id
      from vault_decomposition d
     where d.status = 'queued'
     order by d.created_at;
end
$$;
revoke all on function reinlab_vault_recover() from public;
grant execute on function reinlab_vault_recover() to reinlab_app;
