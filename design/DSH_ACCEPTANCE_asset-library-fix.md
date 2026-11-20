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

---

# 第 2 轮（11-20，DSH 提交 15d812c / cd24132 / 9e99b0b 之后）

复用档案 `1fdfab06`，再出一套林岚立绘（¥1.2，已记账）。

| # | 结果 |
|---|---|
| 2 | **部分通过**：新一套出完，人物 `selectedVersionId` 自动指向新一套 ✓；素材库一套 = 1 个版本 ✓；但这一套只有 2 张取回（见问题 A） |
| 3 | 通过：`地图/概念美术/雾港.v1.jpg` 在镜像里，是 1024×1536 的 JPEG |
| 4 | 通过：素材库从第 2 套切到第 1 套 → 人物 `selectedVersionId` = `v_e5b7e7aa`，卡片立绘 = 第 1 套立绘（`…eb37a32f1245`） |
| 5 | 通过：人物选第 2 套（`v_3bafe9ca-2b6`）→ 素材库当前版跳到第 2 套 |

切换逻辑两个方向都对了。剩下的问题都和「取回」有关。

## 要修

### A. 取回失败后，素材库和花费都不完整

第 2 套 `v_3bafe9ca-2b6`（provider volcengine-ark，model doubao-seedream-5-0-pro）出完时：

```
back saved / front saved / side unsaved / portrait unsaved
```

side 和 portrait 的 url 还是方舟的临时地址（`ark-acg-cn-beijing.tos-cn-beijing.volces.com/...`），图是出了的。调用 `POST …/asset/versions/v_3bafe9ca-2b6/retry` 之后：

```
side     saved    …9c3f2cb1626b
portrait unsaved  failure: 「还是取不回来：图取不回来：fetch failed」
```

连带问题：

1. **立绘取不回来 → 人物卡片没有形象。** 选中第 2 套时，`person.portrait` 不存在。素材当前版退成了 `背`（`current.view = 背`）。没取回的那张最好不要自动变成选中版，或者卡片退回上一套能用的立绘。
2. **重试取回后不同步素材库。** 人物这边 side 已经是 saved，但 `GET /assets/bee66c89…` 的 v2 `files` 仍然只有 `['背','前']`，没有侧。`retryUnsaved` 只写了 `creative_person_asset`，没有调用 `syncPersonAssetVersion` 和 `mirrorAssetById`。
3. **花费按取回张数算，少记了。** 4 张都出了（方舟按出图计费），v2 记的是 `{value:0.6, known:true}`。出了但没取回的图也花了钱，应该记 ¥1.2。
4. 方舟临时地址有过期时间（`X-Tos-Expires`）。立绘这张一直取不回来的原因要查（`fetch failed`，不是 4xx）。过期以后就只能重新付费出图了。

### B. 镜像目录残留旧口径的文件，而且和新文件撞名

`~/ReinLab素材/验收 · 改名后/原画/人物/`：

```
inode     文件
73471432  林岚.v1.侧.jpg
73471432  林岚.v2.侧.jpg    ← 和 v1.侧 是同一个文件
73471369  林岚.v1.前.jpg
73471369  林岚.v3.前.jpg    ← 第 1 轮「一视图一版本」留下的
73471330  林岚.v1.立绘.jpg
73471330  林岚.v4.立绘.jpg  ← 同上
73493245  林岚.v2.前.jpg
73493330  林岚.v2.背.jpg
```

聚合成「一套一版本」之后，旧的 `v2.侧`、`v3.前`、`v4.立绘` 没有清掉。其中 `v2.侧` 正好和第 2 套的侧撞名，用户在 Finder 里看到的「第 2 套侧面」其实是第 1 套的。`mirrorAssetById` 要清掉这个素材不再对应的镜像文件。

### C. 聚合后的旧版本花费仍是未知

素材 v1（第 1 套，由第 1 轮的 4 个视图版本聚合）：`cost {value:null, known:false}`，`actor: system`。人物那边同一套记的是 `{value:1.2, known:true}`。聚合时可以用人物版本的 cost。

## 修完后重跑

- 在新档案出一套立绘，确认 4 张都 saved，素材 `files` 4 张，cost ¥1.2。
- 如果能模拟取回失败（不花钱），验 A.1–A.3：卡片不变空，重试后素材库和镜像补齐，花费按出图张数记。
- 看镜像目录没有残留和撞名。

---

# 第 3 轮（11-20，DSH 提交 b1e5258 / 459ba70 之后）

新档案 `172d5908-e614-4ec9-b263-8dde46a2d569`（「验收 · 取回第3轮」）出一套林岚立绘，¥1.2，已记账。取回失败用旧档案 `1fdfab06` 第 2 套真实没取回的立绘来验（重试不付费）。

| 项 | 结果 |
|---|---|
| 1 新一套 | 通过：4 张 saved；素材 `原画/人物/林岚` 1 个版本，`files` 4 张 jpeg，cost ¥1.2 known，actor ai；人物自动选中，卡片有立绘 |
| 2 重试补齐 | 通过：旧档案第 2 套立绘从 unsaved 变成 saved；素材 v2 `files` 从 `[背,前]` 变成 4 张；当前版从「背」变成「立绘」；卡片有立绘；镜像出现 `v2.侧`、`v2.立绘` |
| 2 花费 | **不通过**：旧档案第 2 套重试后，人物版本和素材 v2 都还是 `{value:0.6, known:true}`。交付说明写的是「读出来是 ¥1.2」 |
| 2 失败时保持上一套 | **没测到**：没有不花钱制造取回失败的办法（交付说明里也没写开关）。新一套这次 4 张都一次取回了 |
| 3 镜像 | 通过：旧档案的 `v3.前`、`v4.立绘` 删掉了，`v2.侧` 换成了新文件（inode 73494780，和 `v1.侧` 不再相同）；新档案只有 `v1.{背,侧,前,立绘}.jpg`，没有同 inode 撞名 |

## 还要修

- 旧档案 `1fdfab06` 第 2 套 `v_3bafe9ca-2b6` 的 cost 还是 0.6。`creative_person_asset` 里存的就是 0.6，按「人物版本 cost 为准」读出来也是 0.6。需要回填这一条，或者在读的时候按出图张数纠正。
- 如果要验「立绘取回失败时保持上一套」，需要给一个不花钱的模拟办法（例如测试用 provider，或者手动把一套的 portrait 改成 unsaved 再触发同步）。否则这条就以 DSH 的单测为准。
