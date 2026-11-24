-- 41：把创作台作者的 creative_op 也接进会话投递游标（和 user_op 一样按会话记，失败不推进）。
alter table dsh_session add column if not exists creative_op_cursor bigint not null default 0;
