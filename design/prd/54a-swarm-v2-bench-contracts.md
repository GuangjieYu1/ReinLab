# 54a · Swarm v2 跨工作台声明式契约参考（节点 B 对接定稿）

本文件沉淀 **探索台（`exploration`）**、**课程台（`curriculum`）**、**创作台（`creative`）** 三方在第三批前对齐的声明式 `SwarmContract`（`version: 2`）规范，供第三批通用 API 验收与合入 `main` 后节点 B 各工作台切换直接复用。底座不为任何业务台写特判逻辑，所有差异完全由契约 JSON 表达。

## 1. 底座跨台通用契约增量总表（第三批交付）

| 项目 | 规范 | 受益台 |
|---|---|---|
| `Bench` 枚举 | `research \| curriculum \| engineering \| creative \| automation \| exploration \| data`（移除旧 `"design"`） | 创作台 |
| 6 种 `SwarmAssetKind` | `direct_pdf \| git_repo \| captioned_video \| high_res_image \| geo_point \| readable_webpage` | 全台 |
| `assetRequirements` 可选过滤 | `minWidth?`, `minHeight?`, `maxBytes?`, `maxAspectRatio?`, `minChars?`, `maxCount?`, `requireCaptions?`, `language?`, `tag?` | 探索 / 课程 / 创作 |
| `direct_pdf` 增强 | 着陆页 HTML 含公开 `.pdf` 候选时支持 1-hop 深挖并记 `landingUrl`；Evidence Pack 附 `toc` + `pages.jsonl` | 课程 / 研究 |
| `high_res_image` 增强 | `sharp` 实解真实 `mime`（如小红书 `.jpg` → `image/webp`）、校验 `maxBytes` / `maxAspectRatio`、默认长边 ≥ 800px；附来源帖元信息与本机字节下载 | 探索 / 创作 |
| `geo_point` 增强 | 统一输出 `wgs84: [lng, lat]`、`rawDatum`、`rawCoords`、`precision: "spot" \| "poi" \| "area"`、`poiId`、`provider` | 探索 / 创作 |
| `captioned_video` 增强 | 默认须有时间码字幕并落 `transcript`；`requireCaptions: false` 时允许仅核验有效视频 URL 与元数据（不下载原视频流，创作台自接力下载） | 课程 / 创作 |
| `readable_webpage` 新增 | HTTP 200、无登录/付费墙/反爬、去噪正文 ≥ `minChars`（默认 400）；落 `content.md` + 带 `charOffset` 的 `headings` | 课程 / 探索 / 工程 / 数据 |
| `Evidence Pack` 统一读取 | `GET /v1/swarm/runs/:id/evidence-packs/:version` + `…/items/:itemId` 流式读取本机原件与派生快照，带 `sha256 / fetchedAt / publishedAt? / sourceTier?` | 全台零二次公网重抓 |

## 2. 探索台（`bench: "exploration"`）

- **场景**：
  1. `explore.spot_discovery`（`mode: "discovery"`，含 `weather_fallback` 变体）：找 4–5 个互补机位或室内备选；
  2. `explore.plan_audit`（`mode: "audit"`）：按 `targetId = stop.id` 对已有停留点逐点体检；
  3. `explore.spot_supplement`（`mode: "supplement"`）：按指定缺项 `stopId` 补图/纠偏/补备选。
- **输入 `context`**：对齐最新 `ExplorePlan`（`dossierId / destination / days / kinds / feel / people / gear / existingStops / weatherAlert`）。
- **资产要求**：`geo_point`（中国大陆高德 POI 统一转 `wgs84`，附 `precision`）、`high_res_image`（`minWidth: 800, maxBytes: 8388608, maxAspectRatio: 2.4`）、`readable_webpage`（景区官方公告与规则快照）。
- **核心 `deliverySchema`**：
  - `discovery`：`{ takeaways, weatherAndRoute, shootingTips, unknowns, spots[{ tempId, kind, name, area, geometry, coordMeta, day, window, travelMode, facing, focal, reason, detail, refAssets }] }`
  - `audit / supplement`：`{ summary, unknowns, targetResults[{ targetId, verdict, findings, stopPatch, refAssets, replacementSpot }] }`（`stopPatch` 键严格落 `PATCHABLE_STOP_KEYS`）。
- **强绑定 `bindings`**：`/spots/*/geometry/coordinates`、`/spots/*/detail/rules/*`、`/targetResults/*/findings/*`、`/weatherAndRoute`、`/spots/*/refAssets/*`。

## 3. 课程台（`bench: "curriculum"`）

- **场景**：
  1. `curriculum.discovery`（`mode: "discovery"`）：立项建库（名校大纲、核心教材/讲义、公开课视频、开源实战仓/语料、`exam_archive` 真题库、`L1/L2/L3` 难度分层、章节对齐表、经典迷思清单）；主题式学习按 `intake.themeScope` 拆 `targets`。
  2. `curriculum.audit`（`mode: "audit"`）：按 `targetId = material.id` 复检链接存活、1-hop 深挖直链 PDF / 标准 GitHub 仓、判 `need_upload`。
  3. `curriculum.supplement`（`mode: "supplement"`）：按 `targetId = node.id`（`U1..U6`）及 `gapKind`（`missing_prereq | missing_pdf | missing_code | missing_exam | missing_video`）单缺口补件。
- **资产要求**：`direct_pdf`（1-hop 着陆页深挖 + `toc` + `pages.jsonl`）、`readable_webpage`（`minChars: 800`，覆盖 HTML 讲义/题库/语料，输出 `content.md + headings`）、`git_repo`（规范 `owner/repo` + 教学源码树）、`captioned_video`（带时间码 `transcript`）。`exam_archive` 不单开 AssetKind，归属 `direct_pdf` / `readable_webpage` / `git_repo`，在 `deliverySchema.materials[*]` 用 `type: "exam_archive"` + `hasSolutions` 区分。
- **核心 `deliverySchema`**：`{ summary, perspectives, syllabi, materials[{ tempKey, type, title, source, url, landingUrl, status, needsUpload, reason, levelTag, targetIds, hasSolutions, probeStatus, probeDetail, assetId, tocDigest }], moduleAlignment, knownPitfalls }`。

## 4. 创作台（`bench: "creative"`）

- **场景**：
  1. `creative.place_scout`（`mode: "discovery"` / `"supplement"`）：真实取景地多视角采景 + 建筑尺度/动线考据，以 `entity.id` 为 `targetId`，`context` 传入 `parentPlaceName / spaceType / existingRoom / siblingPlaceNames / missingAngles`。
  2. `creative.lore_research`（`mode: "discovery"` / `"audit"`）：时代/地域/服化道参考与馆藏事实穿帮核验。
- **资产要求**：`high_res_image`（采景 `minWidth: 1080, maxCount: 16, maxAspectRatio: 2.4, tag: "clean_photo" | "floorplan"`；服化道 `minWidth: 800`）、`captioned_video`（`requireCaptions: false`，允许一镜到底逛展视频仅核验有效 URL + 元数据，由创作台自行下载抽帧）、`geo_point`（场馆定位）、`direct_pdf`（可选馆藏手册/图纸）。
- **核心 `deliverySchema`**：
  - `place_scout`：`{ placeId, spaceType, geo, scale{ spanXM, spanZM, ceilingHM, hasMezzanine, asymmetryNotes, confidence }, landmarks, excludedLookalikes, lightingAndMaterials, media[{ evidenceId, role, angle, lighting, caption, architectureNotes, belongsConfidence }] }`
  - `lore_research`：`{ targetId, visualSpec?, auditFindings? }`。

## 5. 底座不做的边界（由各工作台自身承接）

- 不在底座下载几十 MB 原视频流或抽帧（创作台用 `download.ts` / `scout/media.ts` 接力）。
- 不在机械探针内耦合 VLM 视觉审图计费（几何/像素/去重由探针守住，语义相关性由队员与 Critic/Verifier 写入 `deliverySchema` 与 `bindings`）。
- 底座不修改 `explore/`、`curriculum/`、`creative/` 业务表与业务写入逻辑（节点 B 合入 `main` 后各台只消费 `ContractResult` 与 `Evidence Pack`）。
