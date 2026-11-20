# 素材库修复 · 验收结果（第 1 轮）

验收人：Claude　日期：11-20　档案：`1fdfab06-b534-4761-840e-27263181c76c`（账户 B，新建，未跑回填，验收中改名为「验收 · 改名后」）
花费：¥1.50 已知（立绘一套 4 张 + 雾港原画 1 张），已记 `COST_LEDGER.md`。
前端补丁已删（cbe7560）。以下结论都是在没有前端补丁的情况下得到的。

| # | 结果 |
|---|---|
| 1 | 通过 |
| 2 | 通过（花费字段见问题 4） |
| 3 | **不通过**：原画没进镜像目录 |
| 4 | **部分通过**：版本数不变；人物卡片立绘不跟着变 |
| 5 | **部分通过**：素材库当前版跟着变；只有一套立绘，套与套之间的切换没测到 |
| 6 | 通过 |
| 7 | 通过 |
| 8 | 通过（PATCH 要带 `baseVersion`，不带回 409 VERSION_CONFLICT，这是原有行为） |
| 9 | 通过 |
| 10 | 通过 |

## 要修

### 1. 地点原画不写镜像（第 3 步）

- 素材 `地图/概念美术/雾港`、引用（place `e13083b2…`，地点 雾港，原画）、mime `image/jpeg` 都对。
- `GET /v1/creative/assets/:id` 返回 `mirrorPath …/地图/概念美术/雾港.v1.jpg`，磁盘上没有这个文件。改名后新目录里也只有 `原画/人物`。
- 源文件在：`creative-assets/<account>/1fdfab06…/1239d8fa307254a63479ba8fe9eea8bd32e1f8d4.jpg`。
- 原因：`creative-api.ts` 约 384–400 行的 concept-art 路由调用了 `upsertAsset` 和 `addAssetFileVersion`，但没有调用 `mirrorAssetById`。

### 2. 新出的立绘没有挂到人物上（第 4 步）

出完立绘、还没碰素材库时：

```
GET /v1/creative/worlds/1fdfab06…/entities/ba6b5889…/asset
→ selectedVersionId: null，versions 1 个
GET /v1/creative/worlds/1fdfab06…   人物 林岚 的 person.portrait 不存在
```

只有在调用了 `PUT /v1/creative/assets/bee66c89…/current` 之后，`selectedVersionId` 才变成 `v_e5b7e7aa-a9b`，`person.portrait` 也才出现（`assetId ast_beda81c6a046`，url 以 `…eb37a32f1245` 结尾）。也就是说，不进素材库的用户永远看不到人物形象。

### 3. 两边的版本概念对不上（第 4、5 步）

- 人物形象：1 个版本 `v_e5b7e7aa-a9b`，里面有 4 个视图：back `…647062c12f1a`、side `…6deafa7fca8e`、front `…166ac55a05af`、portrait `…eb37a32f1245`。
- 素材库：4 个版本，每个视图一个：v1 背 `d6da05a7…`、v2 侧 `ae40bf6f…`、v3 前 `7fc54730…`、v4 立绘 `2ae34d55…`。

实测：

```
PUT /v1/creative/assets/bee66c89…/current {"versionId":"7fc54730…"}   (v3 前)
→ 200；素材 current = v3 前 (…166ac55a05af)
→ 人物 selectedVersionId 仍是 v_e5b7e7aa；卡片 portrait 仍是 …eb37a32f1245
PUT …/entities/ba6b5889…/asset/selected {"versionId":"v_e5b7e7aa-a9b"}
→ 200；素材 current 被改回 v4 立绘
```

所以在素材库里「切回旧版」只能在套与套之间切，切不到某一个视图。需要定一下：一个素材版本对应一套形象（4 个视图作为一个版本的多个文件），还是对应一个视图。定了之后，第 4 步「卡片跟着变」才有明确的含义。

### 4. 版本花费记成未知

- 立绘 4 个版本：`cost {value:null, known:false}`，`actor: system`。这次运行的花费是知道的（¥1.2），出图的也是 AI。
- 雾港 v1：`cost {value:null, known:false}`。但 concept-art 接口返回了 `cost {value:0.3, known:true}`。

## 没测到

- 第 5 步在两套立绘之间切换（需要再出一套，约 ¥1.2）。
- 回填的老素材缺 `legacy_version_id`；视频下载和镜头产出没测（交付说明里已写）。

修完后告诉 Claude，在新档案上重跑第 2–5 步。
