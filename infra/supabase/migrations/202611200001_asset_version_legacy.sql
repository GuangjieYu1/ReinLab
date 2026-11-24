-- 41 验收修复：素材版本要能对回旧数据（人物形象版本 id），双向同步「选中版」。
alter table asset_version add column if not exists legacy_version_id text;
create index if not exists asset_version_legacy_idx on asset_version(legacy_version_id);
