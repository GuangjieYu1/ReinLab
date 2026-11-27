-- 42-V2：拆解任务保存完整的逐轨资产数组；旧行 NULL 时继续按 asset_ids 读取。
alter table vault_decomposition add column if not exists assets jsonb;
