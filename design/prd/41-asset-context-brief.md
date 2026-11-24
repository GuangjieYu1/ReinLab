# 41 · 素材库与上下文 · 给 DSH 的开场

日期：2026-11-19。背景：[40-workbench-principles.md](40-workbench-principles.md)。分两批做，**做完第一批就停下送审**，第二批等我回话再开工。

## 用户已定

- 素材以数据库为准。现有按哈希命名的文件仓（`creative-assets/<账号>/<档案>/<sha>.<ext>`）保持不动，它就是原件；人能看懂的文件夹树由数据库生成，用硬链接实现，不另存文件。
- 第一层文件夹由工作台在 `BenchManifest.dossier.layout` 里声明，作者最多建到第三层。
- 同名：按钮和助手生成时知道是哪份素材，一律出新版本；只有作者拖进来的文件撞名才自动编号。
- 目录索引每轮都给，有篇幅上限。别的工作台的素材只读引用，并钉在某个版本上。
- 删除是改状态，可以恢复，不再 unlink。
- 摘要等到素材第一次进索引或第一次被读时才生成，按版本缓存；不在写入时就调看图模型。
- 不做：`context_attach` 表、Finder 改名和删除反向同步、一个版本挂多个文件的通用逻辑（人物多视图照现在的做法）。

---

## 第一批：作者刚做了什么，助手知道

1. **把 `creative_op` 接进会话游标**。[deliver.ts](../../services/control/src/dossier/deliver.ts) 现在只读 `event` 表里 `kind='user_op'` 的记录，创作台看板上的改动没有送到助手那里。改成：`actor` 是作者的 `creative_op` 也按同一个游标投递。连续同类的合并成一行（例如「挪了 3 个地点：甲、乙、丙」），每轮最多 15 行。按钮流程（重画手绘风、生成概念美术、出立绘等）只记一行结果，例如「生成概念美术：王权核 → 新图，已用作底图」，中间过程不进。
2. **随消息接收「正在看」**。`POST /v1/kernel/runs` 和 `POST /v1/kernel/runs/:id/messages` 的 body 都加一个可选字段：
   ```ts
   viewing?: {
     face: 'world' | 'novel' | 'video';
     ref?: { kind: 'place' | 'person' | 'event' | 'scene' | 'shot' | 'asset'; id: string; label: string; version?: number };
     mapView?: [number, number, number, number];
   }
   ```
   后端把它写成一行「作者正在看：王权核（地点）」，放在看板现状（`kernel-runs.ts` 的 `boardContext`）后面。类型加在 `packages/contracts/src/creative.ts`。前端由我来带。
3. **投递不丢不重**。现在推进游标和插入这一轮在同一个事务里，`kernel.submit` 发生在事务之后。如果发送失败，这一批操作就丢了。改成：这一轮没有真正送进内核，游标就不推进（或者失败时回退）。重试同一轮时，同一批操作只出现一次。

**第一批验收**（对应 40 文档里的「短流程 1」）
- 真跑一次：作者拖动一个地点并点「重画手绘风」，然后续一句「这里放在这儿合理吗」，同时带上 `viewing`。贴出这一轮实际送进模型的 prompt 开头那几段（看板现状、档案变动、正在看）。
- 让 `kernel.submit` 失败一次再重发，贴出两次的 prompt，证明那次挪动只出现一次。
- 花费：一次 flash 顾问 run，约 ¥0.01–0.05。重画手绘风如果花钱，先报预算。

---

## 第二批：素材表、回填、镜像（2026-11-19 开工）

**接口形状以 [packages/contracts/src/asset.ts](../../packages/contracts/src/asset.ts) 为准**（目录树、素材详情、版本、引用、`attach`、命令清单都在里面，文件头注释列了全部路由）。字段名不要改；要改先写一行 question。

**分两步，中间停一次**：
- **2a**：建表 + 回填脚本先只跑「演练」（不写库），交出映射表：每类旧数据 → 新表的条数、抽 5 条旧 id → 新 id → 旧预览链接仍能打开。停下送审，我会让另一个 agent 复核映射。
- **2b**：审过再真回填，接着做镜像、工具、索引、命令清单。

**第一批的两处顺带改**：
- 档案变动里「加了条目：河对岸」写成具体类别（加了地点 / 人物 / 事件…）。
- 按钮流程的结果句：生成概念美术、选用底图、重画手绘风、出立绘、出片，各一行结果，例如「生成概念美术：王权核 → 新图 v3，已用作底图」。


1. **表**（名字可以改，字段语义不要变）：
   - `asset_folder`：`dossier_id, bench, path（如 '原画/人物/主角组'）, label, accepts kind[], sort`，`(dossier_id, path)` 唯一。
   - `asset`：稳定 id、`dossier_id, folder_id, name, kind(text|image|model|video|geo|audio), source(user|ai|found), current_version_id, status(active|deleted), legacy_ref, created_by`。同一文件夹内 name 唯一。
   - `asset_version`：不可变；`asset_id, n, parent_version_id, content_hash, storage(inline|file), body, file_id（指向现有文件仓）, view（立绘/前/侧/背，可空）, mime, bytes, summary, summary_model, cost_cny, cost_known, actor, op_seq`。
   - `asset_ref`：`asset_id, version_id（空 = 跟随当前版本）, user_type, user_id, role（底图/立绘/参考…）`。取代 `asset-library.ts` 里把 JSON 转成字符串再搜的 `referencesOf`。
2. **回填**：`creative_image_file`、`creative_asset`、`creative_person_asset`（版本在 document 的 JSON 里）、`~/ReinLab素材/` 里下载的视频，全部建成 `asset` + `asset_version`，原 id 写进 `legacy_ref`。旧接口改成读新表，**旧 id、预览链接、镜头引用一律不变**。生成和下载的入口从此直接写新表，按类型归到对应文件夹。
3. **镜像**：`~/ReinLab素材/<档案名>/<文件夹>/<名称>.v<版本>[.<视图>].<扩展名>`，用硬链接指向文件仓，可以整棵删掉重建。另设 `_导入/`：作者拖进来的文件由后端扫描登记（`source=user`，撞名就自动编号），登记后移进对应的文件夹。
4. **给助手的工具和索引**：
   - `list_assets` 改成按文件夹列出，每份一行：名称、当前版本、摘要（没生成就写「未生成」）、是否在用。去掉现在「只给前 40 项」的截断。
   - 新增 `read_asset(id, version?)`：文本返回正文；图片交给看图模型，并顺手生成、缓存摘要。
   - 每轮常驻一份索引，不超过 2000 字。排序：正在看的 → 本轮点名的 → 和前两者有 `asset_ref` 关联的 → 最近改的。超出部分只给文件夹计数。
   - 消息 body 加可选字段 `attach?: { assetId: string; version: number }[]`（来自 `@` 点名），这一轮按 id 读入。
5. **命令清单**：`GET /v1/kernel/commands?bench=creative`，返回工具、workflow、skill 三类，每条带 `id, kind, label, 一句说明, 参数 schema`。可以复用 `kernel-tools.ts` 里的 `creativeToolManifest`。

**第二批验收**（对应短流程 2、3）
- 迁移前后各数一次：63 张图、80 份文本素材、人物形象的版本数，前后一致；随机抽 5 个旧预览链接，仍然能打开。
- 真跑一次重出立绘：新版本出现在 `原画/人物/<名字>/`，旧版本还在，镜像里有 `<名字>.v2.立绘.png`；切回 v1 不产生新版本；删除被引用的素材时先列出被谁用到，删除后能恢复。
- 贴出一轮实际送进模型的索引段，字数在上限以内。
- 花费：出一张立绘约 ¥0.3，看图生成摘要每张几分钱，动手前先报总预算。

---

## 前端（Claude 做，不用你动）

随消息带上 `viewing`、`attach`；创作台左栏加「素材」视图；`@` 和 `/` 菜单；AI 指针。

## 交付

照 AGENTS.md：能跑的命令、相关测试通过、10 行以内的改动说明，再加上面每批列的实测片段。拿不准的写一行 question，不要自己展开。
