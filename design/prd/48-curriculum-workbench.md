# 48 · CURR 课程台融入莱茵生命工作室

分支 `codex/curriculum-2`。按 WORKFLOW v3，Codex 交付设计，DSH 按 spec → TDD 实现、自审和测试，Agy 在真机验收后送审。
视觉与交互基线是已签收的 `demos/curriculum-v3/{index.html,app.js,style.css}`，行为基线是同目录 `server.mjs`。
群研竞态依据 `design/CURRICULUM_V3_SWARM_NOTES.md`；本轮沿用现行群研额度。

## 1. 定位与验收标准

入口为 `:5183` 莱茵生命 → CURR Files → 选档案。一份 `bench=curriculum` 档案就是一门课，菜单内可切课。
新档从 01 开始；已有档优先恢复有效的最近位置，否则按已保存的 step 打开。进入、刷新、切档均不产生付费调用。

| 工作面 | 用户可见结果 | 完成条件 |
| --- | --- | --- |
| 01 立项 | 左置脱密立项单、澄清对话、深度标尺与路径倾向双拨盘 | 可编辑目标、基础、约束、目标院校、材料类型和检索式；至少有目标与一条检索式，签发才可派研 |
| 02 取证 | 群研电报、三方会签、共识矩阵、做旧机密袋；3D 书架、全息 DVD、游戏卡带、磁带 | 能看到真实成员与证据增长，追溯原始链接，展开预览，保留、剔除或补传材料 |
| 03 制图 | 全屏物证线索网、电路板、等高线三种视图 | 同一组节点、材料和先修边可切换查看；点节点显示目标、材料锚点和解锁条件 |
| 04 学习 | 暗房放映台、MiMo 朗读、KaTeX 页边柏拉图伴学、侧写、密封考卷袋与诊断式监考台 | 生成并播放真课，记页码与原对话，独立判卷；达标才解锁后继单元 |

每个已解锁单元规划 12 节微课，用户按节生成。锁定态覆盖规划、生成、伴学和考试的服务端入口。
考试按透明 Rubric 计分，得分比例 ≥80% 标记 mastered；全部先修达标才解锁。未达标可见错因、针对性练习及重考入口。
合并体验以验证账号的两份原课直接可读、可续学为准。打开已有材料或课件不应重跑群研、制图或 OpenMAIC。

## 2. 控制面后端集成设计

### 挂载、身份与存储

在 `main.ts` 用现有 kernelHome、database、swarmService、kernel 构造课程服务，注入 createApp；在 `api/app.ts` 注册 Hono 路由。
`api/curriculum-api.ts` 只做入参、会话、响应映射；`curriculum/` 承接课程状态与外部服务。缺依赖时相应操作返回 503，可浏览已存成果。
所有新浏览器接口挂 `/v1/curriculum/*`，沿用 `/v1/*` 的 requireAccount、账户存在检查及写请求 assertSameOriginWrite。
在 app.ts 的 bodyLimit 分流中，仅 POST 精确匹配 `^/v1/curriculum/dossiers/[^/]+/materials/upload$` 使用 45 MiB JSON 限额。
该分支置于 smallBody 前，超限同样返回 413；其余课程接口保留 1 MiB。上传继续经过下游会话与同源检查。
accountId 只取会话上下文。每次读写先验证 UUID，再在 database.withAccount 内调用 getDossier(client, accountId, dossierId)。
只接受本账户、bench=curriculum 的可见档案；跨账户/错台 404，已删除 410。后台轮询和转录下载执行相同归属检查。
档案标题、创建、删除、续上次、归档由既有 dossier 服务管理。课程根对象的 id 使用 dossier UUID，旧 p_* 仅作导入来源标识。
课程正文存于 `<kernelHome>/curriculum/<accountId>/<dossierId>.json`。
伴学原文存于 `<kernelHome>/transcripts/<accountId>/<dossierId>.jsonl`；路径组件只用已验证的服务端标识。
新档读取返回空立项单，第一次编辑落盘。缺失文件与损坏文件分开处理，损坏返回可定位错误并保留原件。
保存 schemaVersion 与 revision；同档修改串行、同目录临时文件原子替换。长调用在锁外执行，回写时核对输入版本、节点与任务标识。
相同付费写请求按账户、档案、操作和 Idempotency-Key 去重；进行中返回原任务，已完成重放结果，过期回调不得覆盖新版本。
保留 clarify、searchContract、contractConfirmed、scout、syllabi、materials、map、nodes、tutor、exams、learnerProfile、checkpoints。
对外沿用 view 投影：教材仅给 excerptPreview，试卷移除 referenceAnswer；同一投影也用于导入数据和错误后的重读。

### 接口契约

下表相对 `/v1/curriculum`。D 表示 `/dossiers/:id`，N 表示 `D/nodes/:nodeId`，L 表示 `N/lessons/:idx`。
列表与建档沿用工作室已有 dossier API。以下读取无副作用，错误统一返回既有的 code、message。

| 方法与路径 | 输入与结果 |
| --- | --- |
| GET /health；PUT /model | 当前会话模型目录、provider、能力健康与预算；按目录 id 切换并返回实际选择 |
| GET D；POST D/clarify | 课程公开视图；message 追加真实澄清并返回契约草案 |
| PUT D/contract | contract、confirm；保存拨盘与契约，签发后进入 02 |
| POST D/scout；POST D/scout/finish | 启动或取回当前委托；显式请求收尾，或对原 run 重试规范化；刷新 GET D 看进度 |
| PATCH D/materials/:matId | status 取 kept、dropped、need_upload；缺链接且待补传的材料不能直接保留 |
| POST D/materials/upload | filename、可选 materialId、text 或 PDF base64；校验文件类型与 PDF 签名，返回摘录统计 |
| POST D/map；POST N/plan-lessons | 用已签契约、大纲和保留材料生成有向先修图；规划 12 个带材料锚点的课题 |
| POST L/generate；GET L；PUT L/progress | 返回 gen/jobId、生成进度与课堂快照；按场景范围合并 page、seen 并持久化 |
| POST N/tutor；PUT D/profile | 按当前单元、课、页答疑并写原文；支持改难度锁、学习深度、盲点、已掌握概念 |
| POST D/checkpoints；GET D/transcript | 摘要、单元、课号、页码写检查点；按档返回 JSONL 记录供阅览、导出 |
| POST N/exam/generate；POST N/exam/submit | 公共试卷；提交 answers 返回分项得分、错因、反馈、解锁结果及历史尝试 |
| GET /preview/video；GET /preview/github | url → 只读结构化预览；无元数据时显示来源与缺项 |
| POST /tts；GET /katex/* | text、voice → 音频字节及实际引擎；静态 JS、CSS 和字体由已认证的同源路径提供 |

TXT、MD、PDF 仅保存摘录（最多 24,000 字符）和来源元数据。扫描件或提取质量不足返回 422，用户可改传文本。
生成地图须验证绑定材料真实存在、先修无环；已有学习进度时重建须显式说明会重置的内容并由用户确认。
伴学记录保留提问、回复及材料/课页定位；返回成功前持久化 JSONL、侧写与检查点。用同一操作 ID 补齐部分写入，重试不添重复行。
Critic 输入为单元目标、已学范围、材料、难度侧写和本次答卷；隔离伴学原文。服务端计算通过比例并一次提交成绩与解锁变化。

### Step 02 · 进程内群研

复用 options.swarm 与 options.kernel 实例。课程服务以内层账户上下文委托，不经 :3001 HTTP 回环、验证用户密码或 demo Cookie。
签发后在同账户建关联的 research/topic 档，并持久化来源课程 → 研究档 → runId；材料与学习进度始终挂原课程档。
复用 createDossier 和 SwarmService.createRun(client, account, researchId, query) 在同一事务内分配委托；提交后调用 begin。
将关联与启动操作一并持久化以便中断恢复。重复 scout 读取已有 run 的 snapshot，避免再次 begin 打断澄清。
query 来自已签契约。snapshot(account, runId) 投影真实 phase、round、members、claims、evidence、reportState 到电报。
确认或补催前，按 account/run 查询 kernel 的负责人事件，按 seq 取最新动作；旧分页末条或仅筛 turn/end 均不足以放行。
仅当最新动作为 turn/end 且仍 awaiting_confirm、planVersion 匹配时调用 confirmPlan(account, runId, {planVersion, limits})。
保留 MIN_ROUNDS=4、MIN_MINUTES=30 的配置下限。clarifying 的有限补催同样等待 turn/end，同一版本的确认互斥。
遇 PLAN_STALE/PLAN_NOT_PENDING 回读状态；kickoff 未投递则展示 stateReason，交由现有 onTurnEnd 接续，避免并发 submit。
用户点提前收拢时用 createIntervention(kind=finish)，已有证据可出阶段材料池，仍分别显示真实 run 状态与材料状态。
取消 demo 25 分钟自动冒充收尾的行为。done、partial、unresolved、failed、cancelled 结束运行轮询，暂停显示原因。
规范化读取该 run 的 report、claims、evidence，输出 syllabi、materials、三方意见，逐条按证据 URL 白名单过滤。
为推理型模型的规范化预留含 reasoning 的 24,576 token（受模型与预算限制）；截断/无有效证据显示错误，保留 runId。
重试只处理原 run 已有证据。恢复时按账户和原 run 校验归属，再接上 running/normalizing 的观察或规范化。

### 推理、媒体与微课

模型目录探测 Magpie :3425，推理走 /v1/chat/completions；网关不可用时，已配置的 DeepSeek 官方作为兜底。
按会话保存 MODEL 选择；顶栏回显实际 provider/model，区分未配置、不可达、预算耗尽和处理中。结果未知的付费请求不自动换商重发。
MiMo 使用 Magpie 模型 xiaomi/mimo-v2.5-tts，传白名单音色及 WAV 请求，校验音频后返回 audio/wav。
保留 demo 的本机语音降级并标明实际引擎；按账户、引擎、音色、文本摘要缓存并合并在途请求，朗读上限 600 字符。
KaTeX 依赖随控制面安装并固定版本，从包内 dist 提供所需资源。移除对作者本机 OpenMAIC/node_modules 绝对路径的依赖。
视频保留标题、封面、播放列表或章节；GitHub 保留仓库摘要、README 摘要、目录与可用配图。预览不运行站外脚本。
预览结果按种类及规范化 URL 缓存 30 分钟，限制条目数、响应字节与超时。失败可回原始来源，不伪造内容。

OpenMAIC 只连固定 http://127.0.0.1:3000。按节 POST /api/generate-classroom，带 requirement、材料摘录，关闭上游 TTS、图像与视频生成。
按账户/档案/单元/课号排他启动；先记启动意图，拿到 jobId、pollIntervalMs 即落盘。上游是否受理不明时显示待核实，不自动重投。
后台 GET /api/generate-classroom/:jobId，更新状态；成功后取 result.classroomId 或 id，再 GET /api/classroom?id=…。
校验并保存 classroom.id、stage、scenes 与生成时间；快照可读才显示可播放。04 放映台从 GET L 读取快照、PUT L/progress 记页。
文件型课堂与既有 NativeCourse 的 document_stages 数据源不同；课程台通过快照播放，保留外壳既有 course 成果入口。
启动时扫描本地状态并校验归属，为 queued/running 恢复唯一 poller；只接受匹配 jobId 的回写。重启可继续取快照，保留已看页。
短暂离线退避，失效 jobId 显示失败与重试入口。只在用户重新请求生成时创建新作业。

### 两份真实课程的一次性导入

DSH 提供本机 CLI，仅在验证账号上执行一次。用本机现有验证身份解析并核实 accountId，与操作人从当前 /v1/me 取得的 UUID 比对。
不匹配或目标账户缺失立即退出。CLI 使用受限数据库角色与 withAccount；不在登录、服务启动或用户开课时自动播种。
只接收以下固定来源及同名 transcripts 文件，先校验 JSON/JSONL、材料/节点引用与源 id；不接受任意路径。

| 原件（相对 demos/curriculum-v3/.data） | 目标档案 | 导入核对 |
| --- | --- | --- |
| p_9a3883ebb8.json | 古苏美尔语 | step 4，8 份大纲、16 项材料、5 个节点；缺省侧写按 demo 规则补齐，检查点与原文为空 |
| p_1b5decc85c.json | 数理统计与概率论 | step 4，7 份大纲、20 项材料、5 个节点；保留已有侧写、检查点及 transcripts/p_1b5decc85c.jsonl |

按 (accountId, sourceId) 唯一映射到 createDossier 创建的 curriculum/learning UUID；映射与建档同事务，记录 pending/ready。
按原 ID 保留材料、节点、试卷尝试、课件与进度的内部关联，转换原文里的项目引用；历史群研引用只在验证同账户后允许继续操作。
按目标 UUID 原子安装 JSON、JSONL，回读核对后标 ready；中断沿原 UUID 补齐，ready 重跑跳过，禁止覆盖用户后续学习。
执行验证账号导入后再交付工作室。只读 demo 原件，真实课程、转录及运行目录不入 Git。

## 3. 前端集成设计

`src/backendMode.ts` 将 CURR 加入 LIVE_BENCHES。WorkbenchStudio 的 curriculum 分派改为 CurriculumStudioData。
沿用 CreativeStudioData 的适配层分工：mock 继续 CourseStudio；live 只在真实档案 ready 后挂 LiveCurriculum，key 用 dossier.id。
加载、无档、已删由 ShellFrame/DossierEmpty 承载。移除 demo 独立建档大厅，创建、切换、命名、返回均由工作室管理。
顶栏按已签收布局嵌入 chrome.back、chrome.logo、chrome.file，保留转场落点、DossierMenu、InboxHost、SettingsButton。
同一行布置 MODEL 选择器、真实健康灯与费用条。菜单应能浮于工作面之上；全屏和窄屏都能退出、返回或切档。
“跳研究台 ↗”调用站内 navigate 到 `?preview=workbench&studio=research`，不整页刷新，不跳独立 demo。
用 BenchProps.resume/onPosition 记步骤、单元与课页；resume 指向已失效节点时退回可达步骤。当前页进度仍按课保存。
`src/data/curriculum-live.ts` 以 dossierId 建适配器，JSON 复用 research-live.request；传 /v1 路径，由 authFetch 添加 /backend。
最终课程请求统一走 `/backend/v1/curriculum/...`，credentials: 'same-origin'；写带 X-ReinLab-CSRF: 1、幂等键并处理 401。
TTS 用同一会话传输读取二进制，KaTeX 用同源资源 URL；账户变化、卸载或切课取消轮询、停止朗读、释放 Blob URL，丢弃迟到响应。

将签收页面的工作面置于 .cr-host 内，迁移至 `src/components/workbenches/course/live/live-curriculum.css`。
将 :root、html、body、通配符、按钮、滚动条和媒体查询内选择器逐项限定；主题变量挂 host，动画名和字体别名加 cr- 前缀。
壳插槽使用独立容器，课程通用按钮规则仅命中课程控件；所有弹层、全屏元素与键盘事件限定当前 host。
KaTeX 样式限定公式容器并保留相对字体路径；字体与动画保留签收效果。DOM 查询改为组件 ref，监听、定时器、画布在卸载时清理。
对照 demo 检查排版、叠层、翻转、悬浮、全屏与 reduced motion；切回 RSCH/EXPL/CRTV 后外壳、字体和控件保持原貌。

## 4. 安全与底线核对

- 服务端从 ~/.config/reinlab/local.env 读模型凭据，仅在进程内存使用；返回、错误、日志、快照及转录都排除凭据。不开环境变量或 argv 传密钥的入口。
- 单会话硬上限沿用 ¥10。按峰值费率预留并发请求最坏成本，再结算实际用量；unknown 保留保守占额，费用条分别展示已知与未知。
- 预算覆盖课程发起的推理、TTS 和委托作业。委托绑定原会话预算，使用上游可执行的额度或上界；无法约束支出时拒绝派发。超限返回 402。
- 账本按账户与服务端会话隔离，恢复任务沿用原预留；切档、刷新、换模型或重启不能重置预算。模型可选项只暴露公开标识。
- 预览仅允许公网 HTTP(S)，拒绝 URL 凭据与非标准端口；解析 A/AAAA 并拒绝私网、回环、链路本地、保留地址及其 IPv4 映射形式。
- 每跳重定向及二次抓取都重验，连接固定到已核验地址；不转发 Cookie/鉴权头。README 和页面只输出净化的文本与受限媒体字段。
- GET /v1/curriculum/katex/* 按包内文件白名单提供；拒绝 ..、编码分隔符、绝对路径和越界符号链接，核对 realpath 与 MIME。
- 保留工作树无关脏文件；不清理、暂存、格式化或提交 demos、experiments、走查文档及 handoff 配置。

## 5. 实施拆分与验证命令

以下为 DSH 待实施文件。每批按 spec、定向测试、实现、自审推进；视觉与交互按签收版融合。

| 批次 | 文件（花括号表示同目录文件） | 可交付结果 |
| --- | --- | --- |
| A 档案与路由 | services/control/src/{main.ts,api/app.ts,api/curriculum-api.ts,curriculum/store.ts} | 实例注入、归属校验、公开视图、原子更新及上传限额 |
| A 导入 | services/control/scripts/import-curriculum-v3.ts；infra/supabase/migrations/202612060001_curriculum_binding.sql | 账户级来源映射、委托绑定与幂等恢复；导入后 Files 可选 |
| B 群研与课程 | services/control/src/curriculum/{swarm.ts,learning.ts} | 进程内派研、门控、材料池、制图、伴学、转录与独立监考 |
| B 模型与作业 | services/control/src/curriculum/{models.ts,media.ts,openmaic.ts}；services/control/package.json、pnpm-lock.yaml | 会话预算、预览、TTS、本地 KaTeX 依赖及任务恢复 |
| C 壳与请求 | src/{backendMode.ts,data/CurriculumStudioData.tsx,data/curriculum-live.ts,data/research-live.ts,components/workbenches/WorkbenchStudio.tsx} | 分派、档案适配、共享会话二进制传输与顶栏 |
| C 工作面 | src/components/workbenches/course/live/{LiveCurriculum.tsx,Intake.tsx,Scout.tsx,SkillMap.tsx,ScreeningRoom.tsx,live-curriculum.css} | 对齐 01–04 的视图、临时状态与动画 |
| D 验证 | services/control/test/curriculum.test.ts | 只覆盖下节核心断点；复用既有测试设施 |

从仓库根执行。导入命令由 A 批交付；ACCOUNT_ID 为当前已登录验证账号的公开 UUID。

```sh
pnpm exec vitest run services/control/test/curriculum.test.ts
pnpm exec tsc -p services/control/tsconfig.json --noEmit
pnpm build
pnpm openmaic:up
pnpm local:up22 --real-models
pnpm exec tsx services/control/scripts/import-curriculum-v3.ts --account-id "$ACCOUNT_ID"
```

## 6. 最小测试与真机验收

**控制面定向测试（DSH）**

- 验证未登录、跨账户、错台、已删及缺 CSRF；合法超过 1 MiB 的材料上传可达，普通接口及超过专属上限的上传返回 413。
- 同版计划在 turn/end 前后各轮询两次，只确认一次；partial/unresolved 停轮询，规范化失败复用 runId。
- 同一节重复生成及重启只观察原 jobId，快照与翻页可回读；未通过锁定后继，≥80% 且先修齐备才解锁。
- 覆盖并发预算预留、unknown、预览重定向到私网、KaTeX 路径越界；导入中断后重跑，两份档案及 JSONL 都不重复。
- 跑上节控制面类型检查与根 pnpm build（前端 TypeScript + Vite），记录相关结果。

**真实浏览器（Agy，在 :5183 按用户路径操作）**

1. 启动本机依赖，验证账号登录莱茵生命，经 Files 打开两门原课；核对上表数量、已生成课件、历史成绩及统计课已有原文。
2. 新建课程，拨动双盘、实际澄清并签发契约。观察 MODEL、健康灯和费用；刷新后重开仍有契约且没有自动派研。
3. 真实派研，看到 turn/end 后会签、成员和证据增长；查看共识与实物预览，抽点 URL，补传可读教材，保留选中材料。
4. 生成地图，切换线索网、电路板和等高线全屏；点材料能追溯 02，点锁定节点可读先修条件。
5. 在可学单元规划 12 节，发起一节真实微课，生成中重启控制面；同一 jobId 完成，在暗房翻页、离开、再开仍在原页。
6. 试听真实 MiMo，核对实际引擎；在数学页查看离线 KaTeX 字体，展开页边伴学，保存检查点并导出 JSONL 核对新增对话。
7. 拆封考卷，检查诊断、Rubric 与学习侧写；验证未通过时仍锁，达标后开放后继。切另一课程确认页码、侧写与原文彼此独立。
8. 返回 Files，试用菜单、收件箱、设置与跳研究台；与签收版对照 01–04，再进 RSCH/EXPL/CRTV 核对样式；mock 入口仍打开 CourseStudio。

真机结论由 Agy 在实施后给出，记录可运行命令、相关测试与十行内改动说明。
