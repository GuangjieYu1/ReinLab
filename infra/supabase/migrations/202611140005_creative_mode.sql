-- 创作台三助手迁到 DSH 内核：run / dsh_session 的档位启用 creative。
alter table dsh_session drop constraint if exists dsh_session_mode_check;
alter table dsh_session add constraint dsh_session_mode_check
  check (mode in ('read','clarify','assist','explore','swarm','creative'));
alter table run drop constraint if exists run_mode_check;
alter table run add constraint run_mode_check
  check (mode in ('read','clarify','swarm','auto','assist','explore','creative'));

-- 创作台三助手的内核角色（外键 run.role_id 需要它存在）。
insert into role_def(id,bench,prompt_ref,model_tier,tool_grants,read_scope,write_targets,steps)
values('creative','creative','prompts/creative/assistant.md','mid','{}','{"dossier":"current"}','[]',80)
on conflict (id) do nothing;
