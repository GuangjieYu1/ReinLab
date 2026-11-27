# 42 · 公共资产库与五轨视频拆解

同一作者在档案 A 拆出的人物、动作或运镜，换到档案 B 就能搜索、预览并引用。DSH 负责 contracts、迁移、API 与任务执行；Claude Code 按下列 JSON 形状并行做创作台。实现参照 `experiment/previz-upgrade:experiments/xx-studio` 的算法和样例，生产入口全部走 control。

## 作者在页面上怎么用

- 在创作台的 `BenchFrame` 顶部追加「公共资产库 · 跨项目共享」（face ID `vault`），与世界观、小说、视频并列。把切面入口和 vault 渲染提到世界观快照的加载/错误分支之前。无当前档案时仍可检索、编辑、拆解，仅禁用「引用到当前档案」。41 号左栏「档案素材」沿用现有目录、版本、引用和回收站交互。
- **左栏**可选本地视频或同源示例，勾选人物建模 Prompt、场景建模 Prompt、骨骼动作 3D、光流运镜、表演·表情·交互分帧 Prompt。浏览器只运行所选轨所需提取器。动作默认从 Mesh2Motion CC0 约 250 个动作中编排，另可选 Heavy + Kalidokit 实测或 Posecode DSL。表演按视觉动作能量拐点选帧，用 FaceLandmarker 提取 52 维 ARKit 表情系数；未检出脸传 null。
- **中栏**展示卡片、六种类型筛选和回收站。输入「旧木椅」先搜本人公共库，再点「联网搜 Poly Haven」看候选和来源；点下载才收齐 1k glTF、二进制和 PBR 贴图。条数随上游目录更新。
- **右栏**用 Three.js GLTFLoader + MeshoptDecoder 做模型转台，AnimationMixer 的 crossFadeTo 连播编排，用轨迹线和移动相机预览运镜；表演节拍条按 24fps 点选帧图及五维描述。可改 Prompt、调整动作顺序/时长/融合、保存、引用、删除或恢复；409 展示占用它的档案。

## 主存与跨档案引用

沿用 41 的 PostgreSQL 主存、磁盘原件、可重建镜像。公共库查询无需 dossier。所有表通过 `withAccount` 和账号 RLS 读写，文件路由先查本账号记录。实验版单机 catalog.json 的多文件更新无法与引用检查同事务，生产只从数据库列目录。

| 表 | 本批字段与约束 |
|---|---|
| vault_asset | account_id、id、type、name、tags、prompt、payload JSONB、source、source_key、status、files JSONB、thumb_path、updated_at。主键 (account_id,id)；Poly Haven 的 source_key 为 polyhaven/slug/1k，账号内唯一，含软删行。 |
| vault_ref | account_id、dossier_id、vault_id、local_asset_id；同账号同档案同公共资产唯一。复合外键约束账号归属；local_asset_id 指向 41 的 asset。 |
| vault_decomposition | account_id、id、status、输入采样临时位置、tracks、budget、预留额、cost、assetIds、error、时间戳。任务与幂等收据同事务创建。 |

- 原件在 control 文件仓的 `creative-vault/<accountId>/<assetId>/<relativePath>`，manifest 存相对路径、MIME、字节数。先在同卷暂存并校验全包，再原子改名，提交 DB 后才对外可见。镜像在 `~/ReinLab素材/_公共资产库/<accountId>/<type>/<slug>__<id>/`，文件硬链，meta.json 由 DB 导出；镜像失败可重建。软删保留原件。
- `asset-library-store.ts` 按 dossier 查 asset，现有 `asset_ref.asset_id` 指向它。引用时锁住 vault 行，校验本人档案与 active 状态，同事务建 41 档案素材「公共库引用」（kind=text，source=found，复用目录/版本写入），首版 inline 正文保存当次名称、Prompt、payload 和同源文件链接，再建 vault_ref。返回 41 的 assetId/versionId，可直接用于详情与 attach。公共库后续编辑不改已钉版本；重复点击返回原引用。
- 删除公共资产在同一行锁内查所有档案的活跃引用；有引用返 409。作者在 41 回收引用素材即解除占用，恢复时须重新锁源并检查 active，源已回收则提示先恢复公共资产。再次引用已回收的档案素材复用并恢复原行。两端恢复与删除采用相同行锁顺序。

## 前后端公共类型

DSH 新增 `packages/contracts/src/vault.ts`，从 `src/index.ts` 导出。下列类型与路由表合起来是 wire contract。ID、URL、ISO 时间均为 string；文件 URL 由服务端生成，写请求里文件引用只认本资产 manifest 的相对路径。

```ts
export type VaultType = 'model3d' | 'motion' | 'performance' | 'camera' | 'character' | 'scene'
export type Track = Exclude<VaultType, 'model3d'>
export type Cost = { value: number; known: true } | { value: null; known: false } // 人民币
export type Rig = 'human' | 'dragon'
export type Step = { slug: string; durationSec: number; blendSec: number; speed: number; label: string }
export type Sequence = { engine: 'mesh2motion'; rig: Rig; steps: Step[] }
export type V3 = [number, number, number]
export type Pose = { frame: number; euler: Record<string,V3> } // rig 骨名，局部 XYZ 弧度
export type CameraKey = { frame: number; position: V3; target: V3 } // Three.js 右手系，Y 向上，相对单位
export type Beat = { startFrame: number; endFrame: number; imagePath: string; bodyAction: string;
  facialMuscleCue: string; gaze: string; envInteraction: string; motivation: string; beatPrompt: string }
export type Motion = Sequence | { engine: 'kalidokit'; poses: Pose[] } | { engine: 'posecode'; dsl: string; poses: Pose[] }
export type VaultContent = { type: 'character' | 'scene' } | { type: 'model3d'; entryPath: string }
  | { type: 'motion'; motion: Motion } | { type: 'camera'; keys: CameraKey[] }
  | { type: 'performance'; beats: Beat[]; frameSchedule: string }
export type VaultSummary = { id: string; type: VaultType; name: string; tags: string[]; thumbUrl: string | null;
  source: 'user' | 'decomposition' | 'polyhaven'; status: 'active' | 'deleted'; updatedAt: string }
export type VaultFile = { path: string; url: string; mime: string; bytes: number }
export type VaultRef = { dossierId: string; label: string; assetId: string; versionId: string }
export type VaultAsset = VaultSummary & { prompt: string; content: VaultContent; files: VaultFile[]; refs: VaultRef[] }
export type VaultCreate = { name: string; tags: string[]; prompt: string; content: VaultContent }
export type VaultPatch = Partial<Pick<VaultCreate,'name'|'tags'|'prompt'>>
export type Search = { query: string; stage: 'local' | 'web'; type?: VaultType; limit?: number }
export type SearchResult = { local: { asset: VaultSummary; score: number }[];
  web: { slug: string; name: string; source: 'Poly Haven'; license: 'CC0'; pageUrl: string }[]; cost: Cost }
export type Catalog = { rigs: { rig: Rig; modelUrl: string; clips: { slug: string; url: string;
  durationSec: number; loop: boolean }[] }[] }
export type Compile = { assetId: string; input: Sequence | { engine: 'posecode'; dsl: string } }
export type Decompose = { title: string; tracks: Track[]; durationSec: number; maxCostCny: number;
  motionEngine?: Motion['engine']; frames: { frame: number; jpegBase64: string;
    face: { name: string; score: number }[] | null; energy: number }[];
  camera?: CameraKey[]; poses?: Pose[] }
export type VaultError = { code: string; message: string; details?: { refs?: VaultRef[] } }
export type Job = { id: string; status: 'queued'|'running'|'succeeded'|'failed'; tracks: Track[];
  assetIds: Partial<Record<Track,string>>; cost: Cost; error: VaultError | null }
```

## REST 契约

下表路径统一加 `/v1/creative`。全走 HttpOnly 登录 Cookie；非 GET 要求同源校验和 `X-ReinLab-CSRF: 1`，有副作用的请求另带 `Idempotency-Key`。复用 `context.ts:mutate` 的账号、请求哈希及收据，同键同请求回原收据，异载荷 409 IDEMPOTENCY_CONFLICT。空写体发 JSON `{}`。DELETE 返回 200 以适配现有收据类型，并在 `app.ts` 的 DELETE 白名单仅放行下表资产路径。

| 方法与路径 | 输入 → 成功响应 |
|---|---|
| GET /vault/assets | query `type?:VaultType,status?:active或deleted`（默认 active）→ 200 `{assets:VaultSummary[]}`，最近更新优先 |
| GET /vault/assets/:id | → 200 VaultAsset，含可恢复的已删详情 |
| POST /vault/assets | VaultCreate → 201 VaultAsset，手建人物、场景、动作或运镜；需要文件的类型走导入或拆解 |
| PATCH /vault/assets/:id | 非空 VaultPatch → 200 VaultAsset，整段 Prompt 或标签替换 |
| DELETE /vault/assets/:id | {} → 200 `{ok:true}`；占用时 409 ASSET_IN_USE，details.refs 给出档案及引用素材 |
| POST /vault/assets/:id/restore | {} → 200 VaultAsset |
| GET /vault/files/:id/* | 账号 + id + manifest 相对路径 → 200 文件流，正确 MIME、私有缓存；同目录相对 URI 能加载纹理和 bin |
| POST /worlds/:dossierId/vault-refs | `{vaultId:string}` → 首建 201 / 已有 200 VaultRef |
| POST /vault/search | Search → 200 SearchResult，每次只填所选阶段；limit 默认 12、最多 50 |
| POST /vault/import-web | `{slug:string}` → 首建 201 / 已有 200 VaultAsset；已回收返回 409 ASSET_DELETED 提示恢复 |
| GET /mesh2motion/catalog | → 200 Catalog，模型、动作 URL 均指向同源文件路由 |
| GET /mesh2motion/files/* | catalog 内的 rig/clip 路径 → 200 GLB；首次从固定上游版本下载，原子写缓存，后续读缓存 |
| POST /mesh2motion/compile | Compile → 200 VaultAsset；校验活动 motion 资产、rig/slug 对应、正时长/速度、融合不超过相邻片段时长；Posecode 用 parser 编译出可播放 poses。422 COMPILE_INVALID 保留旧编排 |
| POST /vault/decompositions | Decompose → 202 `{id:string}`；返回即能轮询，重放复用原任务 |
| GET /vault/decompositions/:id | → 200 Job；终态停止轮询，按 assetIds 打开详情 |

公共错误体沿用 `{code,message,details?}`。无会话/CSRF 失败沿用全局 401/403；他人资产、任务、文件及档案均 404；字段非法 400 INVALID_INPUT；大小超限 413 PAYLOAD_TOO_LARGE；上游导入失败 502 UPSTREAM_FAILED。文件读写先按解码后的路径分段校验，拒绝绝对路径、点段、反斜线和符号链接越界，再按 manifest 匹配；不接受客户端磁盘路径或目标 URL。

## 数据从哪里来

1. **两级搜索**。阶段一按 asset-vault 的中文同义词/中英关键词扩展，匹配本账号 active 素材名称、标签和 Prompt，按相关度降序；本地计算，无模型费。阶段二仅搜索 Poly Haven 模型元数据，类型非 model3d 时返回空 web。服务端带 ReinLab 专属 User-Agent，接受已列出的 slug，解析其 1k glTF 清单。仅允许 HTTPS 标准端口的 api.polyhaven.com、dl.polyhaven.org、cdn.polyhaven.com；逐跳校验域名和解析地址，拒绝私网/本机，限时限量下载。校验 glTF 每条外部 URI 都对应包内文件，缺 1k 或依赖不全就不发布。结果显示「Poly Haven · CC0」。[官方 API 与来源标注要求](https://polyhaven.com/our-api)
2. **采样与传输**。视频留在浏览器。首帧及拐点共 1–6 张，长边 ≤480px，JPEG 原始 base64，每张解码 ≤256 KiB；按 24fps 帧号升序去重，范围为 0 到 ceil(durationSec×24)−1。表演每帧携带 52 个具名系数或 null；运镜轨传光流估计的 CameraKey，实测动作传骨骼 Pose，两者各至多 240 个时间点。缺对应采样时提示重采或取消该轨。服务端验 MIME 实际字节、尺寸、帧号和数值。仅对精确 `POST /v1/creative/vault/decompositions` 在 app.ts 的 smallBody 分支之前选 16 MiB bodyLimit，按含 base64 的整个 JSON 计；其他路径沿用原限额。
3. **推理与计价**。复用 creative-api 的任务启动方式及 `creativeVision` 配置；从 breakdown-vlm.ts 提取可传内存 JPEG 的图文请求能力，按「帧号、遥测、图」交错发送。现有 describeShots 接的是本地文件名、返回逐镜短文；model-call.ts 的 callStructured 只发文本，可复用 extractJson 校验后的解析流程。仅把所选轨交给模型，动作从真实 slug 中选段；表演按 daVinci-MagiHuman 动力学描述及 M-ACM 五维生成 Beat，按对应拐点生成连续、含首尾的 Deforum 24fps 帧表与总 Prompt。无近脸细节标为不可见。相机和实测骨骼保留采样数值。
4. **预算与终态**。入队前按配置峰值费率、图文 token 上界及硬输出上限估出本次最高人民币费用；在账号预算内原子预留，须同时满足用户 maxCostCny 和服务端剩余额度。无可用视觉配置或无法可靠估上界返 503，超限返 409 BUDGET_EXCEEDED，均不发起计费。key 仅由进程内读本机 local.env。提交后单次认领；结果通过逐轨结构校验后一次事务入库并置 succeeded，每个所选轨一份。失败置 failed，保留实际费用；未回报完整 usage 显示 {value:null,known:false}，保留预算占用待结算。重启可继续 queued，遗留 running 标失败且不自动重发计费请求。已知免费操作为 {value:0,known:true}。
5. **同源资源与许可**。前端把固定版本 MediaPipe WASM、Heavy/Face 的 .task、Meshopt decoder、授权示例视频随应用放在 `public/vendor/vault/` 并按需加载；光流源码作为前端模块构建，移除原型的 `/tmp/previz-out/cameraMotion.mjs` 依赖。Mesh2Motion 仅缓存固定版本清单内的 CC0 人形/龙形资产。新增分发代码、权重和随附素材逐件使用 MIT / Apache-2.0 / CC0 并保留许可证与来源；Posecode 只接 Apache-2.0 的 posecode-parser，禁用 AGPL posecode-render、SMPL 非商用权重。协议未确认的文件不上线。

## Agy 真实页面验收

启动本机现有服务（`pnpm dev:control`、`pnpm dev`），用登录账号操作。付费步骤采用明确批准的上限。

1. 世界观加载中能打开第四面；同账号切档案仍能看到刚建的人物，另一账号的列表、详情和同源文件均不可读取。
2. 搜「旧木椅」先看到本地相关项，再联网选择一个真实 1k 模型导入；转台有材质，刷新可见，重复导入只有一张卡片。
3. 示例视频选五轨，在预算内仅生成五份；本地视频只选表演仅生成一份。超过 1 MiB 的合规采样正常受理，超过 16 MiB 返回 413；预算太低时无模型调用。刷新后用任务 ID 找回结果，点节拍能看到对应帧、帧号及描述。
4. 编辑两段 Mesh2Motion 的融合时长，实时连播，保存刷新后仍一致；重开运镜卡可播放轨迹，改人物 Prompt 后可检索。启用的备选动作引擎各能保存并回放一段。
5. 从公共库引用到当前档案，41 的详情可读当时的版本；删除源显示占用档案，回收档案引用后可删除并恢复源，模型贴图仍可打开。

## 已确认决策（2026-11-26）

- 本批（`codex/creative-4`）交付 **Mesh2Motion CC0（主推）+ MediaPipe Heavy + Kalidokit（实测备选）**；**Posecode DSL** 推迟到后续批次（`packages/contracts/src/vault.ts` 契约类型保留，`POST /v1/creative/mesh2motion/compile` 若收到 `engine: 'posecode'` 可直接返回 `422 COMPILE_INVALID` 说明暂未启用，前端暂隐藏该选项）。

## 42-V2 增量：多场景聚类、多角色多角度净抠参考图、Set-of-Mark 按人物拆动作与三视图

生产落点为 `codex/creative-4` 的「04 公共资产库」。算法取自 `experiment/previz-decompose-v2:experiments/xx-studio/{video-decompose-cv.py,server.mjs,mesh2motion-catalog.mjs}`。51 秒 B 站样片原型实测 CV 38 秒内完成，两次 VLM 合计 ¥0.16，按需三视图 ¥0.30；生产预算按配置的峰值上界预留。

### 公共契约与存储（DSH）

`packages/contracts/src/vault.ts` 增加以下类型，并从 contracts 入口导出：

```ts
export type VaultJobAsset = { id: string; track: Track; name: string; subject?: string | null }
export type VaultRefImage = { path: string; rawPath?: string | null; view: string; yawDeg?: number | null; framing?: string | null }
```

- `Decompose` 增加 `sourceName?: string`。输入类型按两支表达：无 sourceName 时原 `frames` 必填，有 sourceName 时原类型的 `frames` 可省略；两者同传按 sourceName 走 V2。其余字段沿用 V1。
- `Job` 保留必填的 `assetIds: Partial<Record<Track, string>>`，增加 `assets?: VaultJobAsset[]`。V2 成功时按所选轨、轨内按 CV 场景或角色顺序列全，每轨只把首项 ID 写入 assetIds。动作的 subject 采用同一任务内唯一的角色标记及称呼（如「P1 阿青」），仅选动作轨也可识别。
- `VaultContent` 的 character、scene 分支均增加 `refs?: VaultRefImage[]`、`turnaroundPath?: string | null`；motion 分支增加 `subject?: string | null`、`framingNote?: string | null`。人物 ref.path 优先指净抠 PNG，净抠未通过人脸完整性校验时指原裁剪；场景指高清代表帧。所有非空 path、rawPath、turnaroundPath 必须匹配本资产 files[].path，预览取对应 files[].url。顶层 VaultAsset.refs 继续表示档案引用。
- 现有迁移 `202611210001_vault.sql` 将 asset_ids 约束为 JSONB 对象。追加一次迁移，仅为 vault_decomposition 增加可空 `assets jsonb` 列存完整数组；旧行 NULL 时省略 Job.assets，按 assetIds 读取，无需回填。sourceName 复用 input，参考图与归属复用 vault_asset.payload、files。

### 拆解入口与本地 CV（DSH）

- 两个 POST 均走 `/v1/creative`、HttpOnly 登录 Cookie、同源校验、`X-ReinLab-CSRF: 1` 和 `Idempotency-Key`。同账号同键同请求复用收据或进行中的操作，同键异载荷返 409 IDEMPOTENCY_CONFLICT；重放只认领一次付费调用。
- `POST /v1/creative/vault/decompositions` 接 Decompose → 202 `{id:string}`，原 GET 轮询 Job。frames 模式沿用原采样校验、单次 VLM 与逐轨产物。sourceName 只接受下载列表中同形的 MP4 单文件名，复用 safeSourceName 与 openDownloadedSource 校验 `~/ReinLab素材/` 下普通文件、拒绝符号链接并检查 realpath 边界；worker 使用前复核。非法名返 400，缺失或越界返 404 SOURCE_NOT_FOUND。
- 将原型脚本收入 `services/control/src/creative/vault/cv-decompose.py` 并随 control 打包。生产 `DecomposeDeps.cvRunner` 使用 `VAULT_CV_PYTHON`（默认展开为 `~/.local/share/reinlab/cv-venv/bin/python`），传已校验 MP4 与任务临时目录，消费结构化结果及目录内文件。入队前检查解释器、依赖和本机权重，缺失返 503 CV_UNAVAILABLE；入队后不可用则 Job.failed 携同码，终止后清理临时产物。
- PySceneDetect 分镜，遮去人物前景后按背景聚类，跨镜复用同一场景；YOLOX-m 检人、匈牙利跟踪、YuNet/SFace 跨镜归人、RTMPose 26 点估计姿态与景别。每人选最多四个可辨视角的高清裁剪，rembg 后校验人脸完整性，保留原裁剪；OpenCV 在动作采样帧上画稳定的人物标记。CV 依赖与权重逐件保留原型的 MIT / Apache-2.0 / BSD 来源及许可。
- Call A 读场景代表帧和人物参考图，复核疑似重复身份，输出逐场景、逐人物名称与建模 Prompt，以及标记到最终角色的映射。Call B 按此映射读取带帧号的 Set-of-Mark 帧；每位出镜角色各编一份 Mesh2Motion，整段表演共一份。校验标记归属，半身或特写时在 framingNote 写明遮挡与推断。仅发布所选轨；运镜仍用传入的 camera[]，Kalidokit 仍需实测 poses[]。
- 给 Call B 的清单按 rig、动作类别列出精确 `slug(duration, loop/1x)`。服务端复核 slug、时长、速度和融合；按原型限制 1x 段的播放时长最多 `min(4.5, max(1.8, 1.4 × 原片秒数))` 秒，单次播放；loop 段最多 6 秒。编排按可见动作结束，不按视频总长补齐。
- 入队前按两段各自的图数、分辨率、文本输入及硬输出 token 上限计算峰值费用，B 的输入上界含 A 的角色映射和分类清单。两段上界相加，一次检查 maxCostCny 和账号剩余额度，原子预留并登记任务与幂等收据；约束实际请求在各自上界内。无可靠报价返 503，超限返 409 BUDGET_EXCEEDED，均在调用前返回。
- 终态汇总已调用各段费用，任一段用量未知则返回 `{value:null,known:false}` 并保留相应预留。B 失败仍结算 A，不重发已计费调用。全部所选产物校验后，同卷暂存并原子改名各资产原件；在一个账号事务内写所有资产、manifest、assets、assetIds、费用与 succeeded。回滚清理未发布原件，不暴露半批结果；提交后逐资产硬链原件并导出 meta.json，镜像失败可从主存重建。

### 按需生成三视图（DSH）

- `POST /v1/creative/vault/assets/:id/turnaround`，`{maxCostCny:number}` → 200 `{asset:VaultAsset; cost:Cost}`。仅限本人 active 人物资产；按净抠 PNG → 原图裁剪 → 封面顺序从本资产 manifest 选一张，均无图返 400 INVALID_INPUT。
- 复用 `services/control/src/creative/image/ark.ts` 的 createArkProvider、imagePriceOf，服务进程仅从本机 local.env 读 key，无 key 返 503 IMAGE_UNAVAILABLE。按一张横版输出（2048×1152）和一张参考图算峰值；发请求前在账号预算锁内校验有限非负的 maxCostCny 与余额，原子登记预留和幂等占用，超限返 409 BUDGET_EXCEEDED。
- Seedream 5.0 Pro 输出同人、同服饰、同尺度的正面／左侧／背面全身正交 A-Pose，纯白底。取回后校验并转为真实 PNG，暂存后发布到 `refs/turnaround.png`，在资产行锁内更新 files[]、content.turnaroundPath、费用及收据，提交后刷新镜像。已生成但取回失败时复用原任务取图；费用未知保留预留，同键重试不再出图。

### 04 页面增量（Claude Opus 5.5）与真实验收（Agy）

- 左栏选下载视频默认提交 sourceName；勾运镜时仍从同源视频算光流并传 camera[]。示例和浏览器本地文件沿用 frames[]。「最近任务」优先按 Job.assets 分轨展示全部可点击资产，动作按钮标归属；旧任务从 assetIds 每轨显示一项。
- 右栏人物／场景用 refs 展示可点开大图的高清画廊，有对应原裁剪时可切换净抠／原图，按当前图单张下载。人物卡输入预算上限，点击「生成标准三视图（Seedream）」才提交，成功后就地预览；动作卡展示 subject 与 framingNote。
- Agy 用 `pnpm dev:control`、`pnpm dev` 打开真实页面，在批准预算内用同一 51 秒样片选择场景、人物、动作、表演四轨。刷新任务能点开 4 场景、2 人物（各 4 视角）、2 份分别归人的动作和 1 份表演；检查透明图人脸、原图切换与下载，回放特写动作确认归属和 1x 时长。另勾运镜检查轨迹，示例／本地文件及旧任务仍可按 V1 打开。
- 在同一人物卡先给低于报价的上限，确认 409 且无出图；再按批准上限生成一次，刷新后可看白底三视图，镜像可打开同图，同键重放不增加费用。自动化沿用现有 vault 测试入口，注入 mock cvRunner、视觉与出图 provider，不启 Python、不连外网；Agy 验收使用真实 runner 与服务。
