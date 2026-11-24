-- 素材库删除需要应用角色对素材表有 DELETE（历史迁移只给了 select/insert）。
grant select, insert, update, delete on creative_asset to reinlab_app;
grant select, insert, update, delete on creative_image_file to reinlab_app;
