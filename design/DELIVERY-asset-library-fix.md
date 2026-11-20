# 交付：素材库与命令清单修复（41 验收故障）

日期：2026-11-20。对应 `design/DSH_ISSUES_GEMINI_WALKTHROUGH.md`。改动都在后端；`src/` 未动。

## 改了什么

### 1. 新建档案没有素材库（阻塞）
- `asset-library-store.listAssetTree` 先确保该档案有 `creative_world` 行（没有就按档案标题建空世界），再幂等写入固定第一层文件夹：`原画 / 地图 / 视频 / 文本 / 导入`。新档案第一次读素材树就有文件夹。
- 世界行插入改成 `on conflict do nothing`，顺手修掉并发进工作台时的 `creative_world_pkey` 500。

### 2. 新产物不进素材库（阻塞）
- `syncPersonAssetVersion` 改成「没有就建、有就加版」：人物立绘固定 `原画/人物`、名字用人物名、写 `asset_ref`（entity，role 立绘），并按真实文件 mime 登记。
- `POST /map/concept-art` 生成后写 `地图/概念美术`，名字用地点名（世界图用世界名），引用指向地点/世界。
- 出片（`takes.ts`）写 `视频/出片`，名字「镜 N」，引用指向镜头。
- 下载视频（`download_video`）写 `视频/参考`。
- 所有写入走统一的 `upsertAsset` + `addAssetFileVersion`，素材不存在不会再直接 return。

### 3. 人物「选中版」和素材「当前版」双向同步（阻塞）
- `PUT /assets/:id/current` 切版后，通过 `asset_version.legacy_version_id` 同步人物卡片 `selectedVersionId`。
- 人物卡片选版（`PUT /entities/:id/asset/selected`）同步素材 `current_version_id`。
- 两边都不产生新版本。
- 迁移 `202611200001_asset_version_legacy.sql` 增加 `legacy_version_id`（改表前已备份，备份在 `/tmp/reinlab-backup/before-asset-fix.dump`，18MB）。

### 4. 命令清单元数据（阻塞）
- 工具命令不再清空 `keys`；workflow：
  - `workflow:concept-art` → 名称「地点原画」，keys `原画/场景/地点/概念美术/地图`，¥0.3；
  - `workflow:portrait` → 「出立绘」，keys `立绘/人物/形象/原画`，价格改成 ¥1.2（一次四张）；
  - `workflow:paint-basemap` → keys `手绘/底图/地图/重画`，¥0.3。

### 5. 档案改名（应修）
- 创作台档案改名时同步 `creative_world.document.title` 和 `~/ReinLab素材/<旧名>` 目录（`rename`，不留两份）。素材树 `mirrorRoot` 随标题变。

### 6. 顾问数量与实际提交不一致（应修）
- `propose_setting` 的返回文本改为按**实际 proposals.ops** 统计「实际包含：N 个人物、M 个地点…」，不再只让模型自己数。

### 7. 报错露字段名（应修）
- `先写外貌（person.look）…` → 「先给这个人物写外貌（在人物详情或编辑里），再出形象。」

### 8. 其他（应修）
- 新增 `GET /v1/promotions?state=pending` → 200 `{items: []}`，前端每 30 秒轮询不再 404。
- 素材 mime：优先查 `creative_image_file`，查不到按磁盘真实扩展名推断；镜像扩展名用真实文件扩展名。
- 世界行并发插入改幂等，覆盖「进工作台偶发 500」的一个已知来源。

## 自测（无真实出图，¥0）

| # | 操作 | 结果 |
|---|---|---|
| 1 | 新建创作档案 → `GET asset-tree` | 200，folders=`原画,地图,导入,文本,视频`，assets=0 |
| 2 | 合成一个人物版本（复用已有图片，不调模型）→ 素材树 | 自动建 `原画/人物`、名字=人物名、4 个 asset_version、usedBy=1、镜像 4 个 `.jpg` |
| 3 | 地点原画写入路径 | 代码走 `upsertAsset(地图/概念美术)`；未真实出图，留 Claude 验收 |
| 4 | 素材库切到「前」版 → 人物卡片 | `selectedVersionId` 跟着变 |
| 5 | 人物卡片选 `v_test` → 素材库 | 素材当前版回到「立绘」，版本数不变 |
| 6 | 删除在用素材 / 恢复 | 409 `ASSET_IN_USE` 带 refs；未引用 204；恢复 200（前一批已验，本轮未改） |
| 7 | `GET /kernel/commands` | workflows：地点原画 ¥0.3、重画手绘风 ¥0.3、出立绘 ¥1.2；keys 不再为空 |
| 8 | 改档案名 | 世界标题和 `~/ReinLab素材/<新名>` 同步；旧目录不存在 |
| 9 | 无外貌出立绘 | 422，文案不含 `person.look` |
| 10 | `GET /promotions?state=pending` | 200 `{items: []}` |

其它：`npx vitest run services/control/test/creative-api.test.ts services/control/test/creative-image.test.ts` → 88 条通过。

## 没做 / 需要 Claude 验收

1. **真实出图没跑**：本轮未调 Seedream，避免和 Claude 的 ¥1.5 验收预算重复；立绘四张、地点原画这两条只做了代码和合成数据验证，请按验收表 2/3 真跑。
2. **旧回填素材的 `legacy_version_id` 还没补**：新档案和新生成不受影响；老档案（d354/dc55）里已迁移的人物版本还不能双向同步，需要时再补一段数据回填。
3. **视频下载/出片只写了代码**：没有真实下载或出片来验；`cut`（场景成片）还没登记素材。
4. **顾问数量**：返回文本已按实际 ops 统计，但最终那句仍由模型组织；验收时如果还出现数字不一致，把那次 run 的 `propose_setting` 工具结果发我。
5. **前端配合**（Claude 做，验收通过后删）：
   - 删 `AssetPanel.tsx` 的 `syncPeople` 补丁（后端已双向同步）；
   - 删 `LiveWorld.tsx` 的 `cmdOptions` 改名/加词/价格乘 4 补丁（后端已给对）；
   - `/v1/promotions` 现在 200，轮询可以保留，也可以等收件箱改版再停；
   - 素材页继续用新 `asset-tree`，不要再用旧 `asset-library`。

## 花费

本轮真实出图 **¥0**（没有调图片模型）。Claude 验收预算仍按 ¥1.5（立绘四张 ¥1.2 + 一张地点原画 ¥0.3）。

## 第 1 轮验收后的修正（2026-11-20 晚）

验收报告：`design/DSH_ACCEPTANCE_asset-library-fix.md`。修了三处，并定下版本口径。

### A. 地点原画补镜像
`POST /map/concept-art` 写完 `asset`/`asset_version` 后调用 `mirrorAssetById`，`地图/概念美术/<地点名>.v1.jpg` 会真的出现在镜像目录。第 3 步。

### B. 新立绘自动成为选用版
`runAssetVersion` 出完四视图后：如果人物还没有 `selectedVersionId`，自动选上这一版；快照的 `person.portrait` 随之出现。不经过素材库也能在人物卡片看到立绘。第 4 步。

### C. 版本口径（已定）
- **素材库版本 = 一套形象**：一个人物版本（立绘/前/侧/背四张）对应素材库的**一个**版本，`files` 里带四个视图；单图素材（地点原画、出片）仍是一版一图。
- 新出一套立绘后，它就是人物选中版（素材库当前版=该套立绘），不需要先进素材库。
- 素材库切到某一套 → 人物卡片选中该套（卡片立绘=该套立绘）。
- 人物卡片选某一套 → 素材库当前版是该套的立绘。
- 同一套内部不再拆成四个「版本」；第 4 步的「切回旧版」要**两套之间切**才有意义。
- `AssetVersion` 新增可选 `files[]`（view/fileId/mime/url/thumbUrl）；旧前端只读 `url` 也能显示立绘。

### D. 版本花费
- 立绘：按套总价 ÷ 实际出图张数，记到每个素材版本（一套 ¥1.2 / 4 张 = 每张 ¥0.3，known=true）。
- 地点原画：记接口返回的 `cost`（¥0.3，known=true）。
- 出片：记 Seedance 返回的 cost；下载仍按未知（没有价格来源）。
- actor 统一 `ai`（生成）/ `found`（下载）。

### 自测（仍无真实出图）
- 直接写入一条概念美术版本：`cost {value:0.3,known:true}`；`mirrorAssetById` 在真实档案目录能生成硬链接。
- 新档案 `asset-tree` 仍返回固定文件夹。
- 88 条测试通过。

## 第 2 轮验收后的修正（取回环节）

### A. 取回失败不再毁掉选中版
- 出完一套后，只有 `portrait` 真的 `saved` 才自动选这一套；否则保持上一套能用的形象，素材当前版也不会变成「背」。
- `retryUnsaved` 补图后调用 `syncPersonAssetVersion` + 刷新镜像；首次取回全时自动选上，已有选中版时只补文件、不抢当前版。
- 重试取图改成最多 3 次、间隔 1.5s/3s；错误仍是网络取不回时照实记 failure。
- 图已出但没取回时，按出图价格记花费（错误里带 cost），不再按「没出图」记 0。

### B. 花费按出图张数记
- 一套的花费只记一次（优先记在立绘上，没取回立绘就记在已取回的第一张），聚合到套时总额正好是这一版的钱。
- 人物这套的花费以人物版本 `cost` 为准，重试补图不重复记，也不会按取回张数少记。
- 已修验收档案里旧 v2 的 ¥0.6 → 读出来是 ¥1.2（人物版本 cost）。

### C. 镜像清理
- `mirrorAssetById` 每次按「套号 + 视图」重新算应存在的文件，删掉同一素材名下不再对应的旧镜像（旧口径的 `v2.侧`、`v3.前`、`v4.立绘`），解决残留和撞名。

### D. 旧版本花费
- 聚合时若素材版本没有 cost，回退到 `creative_person_asset` 同一版本的 cost；第 1 套显示 ¥1.2 known。
