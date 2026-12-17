# 54 · Swarm v2 通用研究底座

交付对象为 DSH。调用台负责说明问题、材料、对象、交付结构和预算，群研负责执行、取证、反驳、核实、恢复和出稿。用户能从委托结果的一个字段追到目标、当前版结论、核实记录和本机证据。找不到、查到冲突、预算用完也要有可消费的结果。

## 1. 接在现有链路的哪里

| 边界 | 已有实现与改造落点 |
|---|---|
| 接单 | 研究台继续走 SwarmService.start/begin、publishPlan、confirmPlan 和原确认卡。跨台走 POST /v1/delegations、已有 confirm 与探索台工具桥。把请求先归一为一份不可变的契约，再建群研档案与 run。计划可升版，契约的资金上限只能经已授权的追加改变，记录版本。 |
| 编队与研究状态 | DSH agent-team 仍权威持有成员、任务、依赖和执行状态。swarm_meta 绑定研究语义，project/loadFold 投影，swarm_event.seq 排序，swarm_inbox 传干预。SwarmService 持有研究状态机与黑板写入口，持久驱动只生成该状态机的下一次动作。 |
| 工具 | launch.ts 选择 profile，swarm 插件分别经 installLead/队员 scoped 注册工具，read 插件提供既有精读和探索入口。/kernel/tool 验 run token、做允许列表与模式校验，再经 kernel/dispatch.ts 路由。sensing/ 负责宿主读取、留档、探针，不调用工作台写操作。 |
| 成稿与投影 | blackboard.ts 以版本化 claim/evidence/review 构造报告，coverage.ts 原有 checked/mentioned 是路线广度提示。新增契约矩阵、分路和交付引用。swarm-api 的快照、报告、SSE 与 delegation-api 的列表、状态、结果卡读同一投影。 |
| 持久与卷 | Postgres 保存事实、动作、版本和逻辑引用。正文和二进制由宿主按内容哈希落盘。kernel/service.ts 现将 kernelHome/accounts/<account> 整体传入 container.ts 作可写挂载，权威对象与归档须放在该挂载之外。 |

## 2. 公共契约与交付

以下为 packages/contracts/src/swarm.ts 的增量类型。该包继续只放类型，运行时解析在控制面。JsonSchema 为本地 JSON Schema 对象，使用 control 已有 Ajv 校验。限制为有限深度的 object/array、标量、enum、required、可空、数值与长度界限，拒绝远程引用和可执行扩展。

```ts
type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
type JsonSchema = { [key: string]: Json }
type AssetKind = "direct_pdf" | "git_repo" | "captioned_video" | "high_res_image" | "geo_point" | "readable_webpage"
type SourceTier = "official" | "ota_platform" | "user_experience" | "academic" | "unknown"
type SwarmContract = {
  version: 2
  question: string
  context?: Json
  materials?: { ref: string; version?: string }[]
  mode: "discovery" | "audit" | "supplement"
  interactionPolicy?: "autonomous" | "confirm_plan"
  targets?: { targetId: string; label: string; context?: Json; requiredDimensions?: string[] }[]
  coverageDimensions: { id: string; label: string; minVerified: number }[]
  assetRequirements: { id: string; kind: AssetKind; minCount: number; maxCount?: number;
    dimensionId: string; minWidth?: number; minHeight?: number; maxBytes?: number;
    maxAspectRatio?: number; minChars?: number; requireCaptions?: boolean;
    language?: string; tag?: string }[]
  budget: { rounds: number; minutes: number; maxConcurrent: number; maxCny: number }
  deliverySchema: JsonSchema
}
type FindingStatus = "verified" | "conflicting" | "insufficient_evidence"
type DocHandle = { id: string; title: string; finalUrl: string; fetchedAt: Iso;
  pageType: "primary_asset" | "article" | "hub_index" | "aggregator" | "paywall" | "code_repo";
  hash: string; toc: { id: string; title: string }[];
  candidates: { id: string; kind: string; url: string }[]; more: boolean }
type Cell = { targetId: string | null; dimensionId: string; required: number; verified: number;
  assets: { requirementId: string; passed: number; required: number }[];
  state: "open" | "met" | "conflicting" | "exhausted_not_found"; reasons: string[] }
type GapMatrix = { round: number; seq: number; cells: Cell[]; targetsExamined: number; targetsMet: number; targetsTotal: number;
  primarySources: number; classifiedSources: number; unknownSources: number;
  newEvidence: number; failedProbes: Record<string, number> }
type Lane = { id: string; targetId: string | null; routeIds: string[]; taskIds: string[];
  round: number; state: "queued" | "working" | "checking" | "met" | "blocked" | "exhausted";
  met: number; total: number; latestReason?: string }
type ContractResult = { runId: string; version: number; reportRef: string; evidencePackRef: string;
  data: Json | null; gaps: Cell[]; schemaErrors: string[];
  bindings: { pointer: string; targetId: string | null; claimId?: string; claimVersion?: number;
    status: FindingStatus; evidenceIds: string[]; probeIds: string[] }[] }
```

- 创建时校验 ID 非空且集合内唯一、引用可解析、预算有限且为正、人数/轮数/分钟和计数为整数。至少一项可验收维度，每个维度 minVerified ≥1。资产要求随所属单元格生效。audit/supplement 必须给非空 targets，每项默认继承全部维度，可用 requiredDimensions 选子集。审计逐项出判定，补充只处理指定缺口，保留传入的已有材料版本；禁止按标签、排列位置或近似名称回写。discovery 使用全局维度，发现的实体在 data 中交付，路线不预先绑定实体。
- 跨台默认 autonomous，计划登记后自动生效；确认委托授权与澄清计划是两个动作。新契约 POST 在已授权预算内直接创建并入队，重复 confirm 返回原 run。旧的创建→确认调用仍可用。研究台手动发起缺省 confirm_plan，保留澄清、确认、改向、暂停、分歧卡。旧委托文本映射到 question/context/materials 与通用成果维度，旧自动驱动未迁移的调用方按原 API 返回形状工作。显式 v2 输入错误返回 422 和字段路径，不静默补齐或升额。
- discovery 开始即派至少两条不同路线的 fresh 研究员并行；Lead 只登记原问题、已有边界与路线差异，禁止任何单人先搜再给全队定方向。前两轮屏蔽兄弟路线的结论、检索历史、Handle 列表与队员文件；第三轮转 cross。短约在最后一轮的独立交付屏障之后于**同轮**开启 cross，再做交叉挑战和核实。phase/visibilityFor、任务上下文和查询以持久化屏障为准，避免仅用 round 推算。audit/supplement 可立即按目标派工、交叉审阅。maxConcurrent 指同时活跃的非 Lead 队员，discovery 至少 2；审查可分时用槽，身份必须独立。底层 DSH 累计 16 人限制继续生效。
- 在 SwarmTask 的研究元数据及 Claim 增 targetId/dimensionIds；Claim 增 scope、conditions、validWindow（from/to/asOf、开放边界及理由）。Evidence 增 docId/probeId、原始来源等级及判据、观察时间。Review 增本人成员读取回执、outcome 和冲突双方引用。旧记录可缺，展示未知。SwarmSnapshot 增可选 contract、gapMatrix、lanes、contractResult；委托视图增 runState、lanes、达标数、resultRef 和同版本 contractResult。沿用旧状态显示，保留部分、失败、取消的真实 runState。
- data 按 deliverySchema 交付。bindings 用 JSON Pointer 绑定事实字段或同源记录，控制面核验实际值、targetId、证据归属和当前结论版本；url、坐标、资产 ID 只能从凭证投影。建议、推论沿用 Claim.basis。缺值用 schema 允许的 null/空集合并列 gaps；若必填字段确实无解则 data=null、返回字段路径与已验证引用，禁止伪造值通过校验。报告及 evidence pack 均可独立读取。旧快照无契约时继续展示历史结果，不追认核实状态。

**HTTP 协议。** 新请求为 `POST /v1/delegations`，携带既有认证、Idempotency-Key 和 `{fromBench, fromDossierId, contract}`。同一目标可分两次委托，每次使用不同 key；网络重试保留原 key。201 返回 delegationId（同时保留旧 id）、researchDossierId、runId、runState。状态读取 `GET /v1/delegations/:id`，权威报告读取 `GET /v1/swarm/runs/:id/report?version=N`；证据包读取新增 `GET /v1/swarm/runs/:id/evidence-packs/:version`，manifest 内提供同账户受控的条目读取地址 `…/items/:itemId`。有明确终态才发布最终引用。收到重复请求时返回同一运行；创建时检验来源档案归属、bench 与预算。下面是一份可交给通用端点的 contract 值（以调用者已授权的金额为限）：

```json
{
  "version": 2, "question": "核查微积分模块的两份讲义是否有可读原件",
  "mode": "audit", "targets": [
    {"targetId": "M17", "label": "微积分讲义", "context": {"course": "单变量微积分"}},
    {"targetId": "M29", "label": "微积分讲义", "context": {"course": "多变量微积分"}}
  ],
  "coverageDimensions": [{"id": "original", "label": "讲义归属及原件", "minVerified": 1}],
  "assetRequirements": [{"id": "pdf", "kind": "direct_pdf", "minCount": 1, "dimensionId": "original"}],
  "budget": {"rounds": 2, "minutes": 8, "maxConcurrent": 2, "maxCny": 2},
  "deliverySchema": {"type": "object", "required": ["materials"], "properties": {
    "materials": {"type": "array", "items": {"type": "object", "required": ["targetId","pdfUrl"],
      "properties": {"targetId": {"type": "string"}, "pdfUrl": {"type": ["string","null"]}}}}
  }}
}
```

- 跨台 `Bench` 枚举统一与 `packages/contracts/src/index.ts` 对齐（将旧 `"design"` 修正为 `"creative"`，覆盖 `research | curriculum | engineering | creative | automation | exploration | data`）。三台定稿契约参考见同目录 `54a-swarm-v2-bench-contracts.md`。

| 调用 | 契约具体内容 | 交付与消费 |
|---|---|---|
| 探索台「群研找机位」 | discovery；context 带计划版本、目的地、日期/时区、模特、已有镜头。维度含入口与规则、天气/预警、实拍机位、路线与光线，资产含 geo_point 和 high_res_image。已有停留点核查改 audit，以 stopId 为 targetId；缺图/坐标改 supplement。 | schema 直接描述现有 ExploreSwarmBrief 的 takeaways、weatherAndRoute、shootingTips、spots、unknowns。spots 含器材/站位、窗口、朝向、规则来源、照片与 POI 凭证；缺项可空。status/brief 把契约数据适配为现有响应。apply-to-plan 在原用户操作时用 applyBriefToExplorePlan/applyOps 生成计划自己的停留点；按原计划版本和 targetId 防错写，已编辑则提示冲突。只使用通过凭证的图片与坐标，跳过旧二次归一化、按地名猜坐标/补图。 |
| 课程台能力样本（经通用 API 直接验收） | discovery 提交学习目标、材料类型与多视角；维度覆盖课程大纲、模块、学科/学习者视角，直接 PDF、代码仓与带字幕视频挂相应维度。audit 用既有 materialId 检查可用性，supplement 用 moduleId、已收材料和短缺维度定向补件。 | schema 可表达 summary、perspectives、syllabi[].modules、materials 的 type/source/url/status/reason/needsUpload；交付本地材料句柄与缺口，保留 dropped 原因。消费方可以合并已上传材料。本次不接管 curriculum/swarm.ts 中的 pollScout、唤醒、URL 清洗和 normalize；未来接入时可用一次提交和只读状态替代这些调用。 |

## 3. Sensing Bus、CAS 与工具回执

工具输入由插件发往 /kernel/tool 的 sensing 命名空间，宿主从认证得到 account/dossier/run，按 DSH 会话和任务登记核对成员及路线。run token 本身只标识运行，须由 kernel 注册成员会话绑定并签发作用域受限的调用凭证，不能信任 args.member 自报。Lead/Researcher/Critic/Verifier 都可调用表内能力，签核与改计划另走各自的黑板权限。探索台现有工具名与输出适配到同一宿主实现。密钥只从 ~/.config/reinlab/local.env 进宿主内存，Chrome/CDP、Cookie、带签名的请求参数、Provider 授权头均不进入容器、日志或文档卡。

| 工具（模型侧） | 宿主输入 → 输出 | 软水位后 |
|---|---|---|
| web_search、sense_social_search、sense_paper_search | query/平台/时间范围 → 去重候选、来源回执；复用网页代理、searchSocialPosts 与 papers 检索通道 | 拒新查 |
| web_fetch、sense_read_link | URL → DocHandle；普通抓取或 readExploreLink 的动态正文、图、链接。命中既有快照可复读 | 仅命中 |
| sense_doc_section、sense_doc_grep | handle + 节/偏移/文字 → CAS 内带节号和行号的片段及续页游标；TOC/候选可分页 | 开放 |
| sense_geo_places、sense_geo_route、sense_weather | 地名/范围、已确认点/交通方式、地点/日期 → provider、POI ID、原坐标系/换算值、路线/天气观测时间或超预报范围；复用 searchPlaces、各交通算路、fetchStopWeather | 仅命中 |
| research_probe_asset | 来源回执、候选与对应 requirement → probeId、规则版本、测量值、原因、已抽出的候选 | 仅本地字节/元数据 |
| research_submit、research_review_claim、research_query、research_coverage、research_narrative | 沿用 swarm 命名空间；挂目标/凭证、查看缺口、反驳、核实、提交结果；提交写黑板，不授予对外写权限 | 开放 |

**代理切换。** 现 web-tools-proxy 透传 Provider 正文、有进程内 domainHits，DSH 内置 web 工具吃旧响应。群研启动时静态替换同名内置工具，由 swarm 插件注册卡片版；其他 profile 保留协议，旧代理走同一宿主 fetch/search 核心，按身份返回兼容表示。探索台 read 插件的社媒/深读/地理工具继续可用，不把 explore_ops 等写权限给群研。所有入口共用费率、限流、留档，防止旧代理绕开软刹车。批量 query 按实际成功子请求记账。

**一次读取。** 校验公共 HTTP(S) 目的地，每跳重验解析地址、限制重定向、字节与时长；动态浏览也限制导航/子资源访问宿主私网，沿用只读会话。采集器需在剥离 HTML/压缩文本之前提取标题层级、链接、图片原图和目标 URL；记录请求/终点、重定向链、HTTP、时间、类型、正文 Markdown、节偏移及候选。上游无法证明重定向或原始类型时标 unknown，需宿主探针确认的字段不得猜测。正文、资产字节分别 SHA-256，先原子写文件，再提交 DB 取回回执，**持久化成功才向 Agent 报成功**。同 run 同规范 URL/读取配置合并在途请求；重读节/grep 零公网，显式时效复核生成新观察版本。并发路线可共享底层字节，但须各自取得授权 handle，缓存命中不暴露兄弟路线活动。

**探索守卫。** 按 run/域名原子记录实际公网访问数；规范 query（空白、大小写、来源、日期/位置）计重复，完全相同请求返回既有结果。默认每域 8 次新读，达到后拒绝新的探索访问，预留独立核实和一次有来源的深链探针额度；缓存精读不计数。回执仅含实际 hits/limit、duplicate、连续无新增次数、剩余额度和 reasonCode；独立期显示本路线事实，运行级额度只显示可用与否。Provider 不可用返回原因，不把服务错误写成「未找到」。

## 4. 双轨质检与版本门禁

**A · Preflight。** probe 和 submit 共用同一校验器。探针可做有预算的宿主 I/O；submit 只引用已有观测或先完成一次探测，再在短事务内校验凭证并写入 submission/claim/evidence。重复 submissionId 返回首次结果。纠正后的提交用新 ID。任何硬伤都返回字段路径、reasonCode、observed 和可追一跳的候选；失败探针也留档供 GapMatrix 计数。

| 对象 | 接受条件 | 典型退回 |
|---|---|---|
| URL/页面 | 精确匹配本 run 可见的搜索结果、成功抓取的请求/终点、已提取的引用或 provider 回执。规范化只处理大小写域名、默认端口等无损项；保留有意义的路径/查询。同站不同路径不授权。known-url 可显式抓取，成功观察之后才能作为来源。HTTP 实读可达，记录每跳及最终内容；付费墙、登录、摘要、索引、聚合与一手正文分别标注。 | unseen_url、unreachable、login_required、paywall、hub_only。介绍页可佐证“介绍页写了什么”，不能充当直链资产或原文；退回其已解析的候选 ID 和 URL。 |
| direct_pdf | 下载最终字节，检查 %PDF-，解析正页数，抽取非空文本层，保存页定位（`toc`、`pages.jsonl`）和 hash；若输入为课程/书目 HTML 着陆页且页内含明确公开 `.pdf` 候选，支持在配额内顺链 1-hop 验真并记录 `landingUrl`；文件名及 MIME 仅作线索。 | html_instead_of_pdf、unreadable_pdf、no_text_layer |
| git_repo | 跟随合法迁移到规范 GitHub owner/repo；解析默认分支、commit、license 与过滤掉构建/lockfile 后的顶层核心源码树，保存 `meta`、`tree` 快照及可定位源码片段，排除个人页、搜索页、只有宣传文的空壳。 | not_repository、no_source_tree |
| captioned_video | 校验视频标识与元数据；默认 `requireCaptions !== false` 时须读取至少一段带时间码的非空字幕，留 `meta`、语言、轨道和 `transcript`（指定语言须匹配）；契约显式设 `requireCaptions: false` 时允许仅核验有效视频页与元数据（不下载原视频流，供创作台自行接力下载）。 | captions_missing、language_mismatch、video_unreachable |
| high_res_image | 宿主用 sharp 实际解码原图并按文件头输出真实 `mime`（如小红书 `.jpg` 实为 `image/webp`），落字节、宽高、sha256 及来源帖元信息（`pageUrl/pageTitle/author/platform`）；按契约 `minWidth`（未声明时默认长边 ≥ 800px）、`maxBytes`、`maxAspectRatio` 过滤长图拼图与缩略图。 | decode_failed、resolution_too_low、file_too_large、aspect_ratio_exceeded |
| geo_point | sense_geo_places 在该 run 对该目标返回的 POI 回执，带 provider、poiId、名称、行政区、`rawDatum`、`rawCoords`、统一换算后的地图用 `wgs84: [lng, lat]`、`precision: "spot" | "poi" | "area"` 和查询时间。由宿主按 receiptId 取值，核对目标与范围。多义 POI 可保留候选。 | missing_geo_receipt、ambiguous_place、coordinate_mismatch |
| readable_webpage | 公开 HTTP 200、无登录墙/付费墙/反爬挑战页，去噪后正文字符数达到 `minChars`（默认 400）且非纯导航聚合页；落盘清洗后 `content.md` 与带 `charOffset` 的 `headings/toc` 快照，记录 `publishedAt?` 与 `sourceTier?`。 | login_required、paywall、hub_only、content_too_short |

**B · Critic 与 Verifier。** 进入交叉审阅后把当前 claimVersion、scope、conditions、validWindow、定位及原件 Handle 分给不同成员。Critic 查反例、转引链、过期与外推，提交挑战或有理由的审阅通过；无需制造反对意见。Verifier 独立打开一手原件的对应章节/页或一手 provider 快照，留个人会话读取回执、摘录定位、核实时间。CAS 内独立复读即可；对「截至今日」问题按 validWindow 判断是否需要更新观测。工具与权限对四角色相同，裁决权按角色分开。

沿用禁止自审、同一人不得既反驳又核实、最多两轮反驳及更正机制。checked_fact 须有可定位一手证据；推论须列前提及适用范围；否定性结论沿用 full 阅读要求。scope 或证据或时效改变都产生新 claim 版本并失效旧签核。当前版经 Critic 审过、无未决挑战且 Verifier 已签才允许 verified；冲突用 conflicting（旧显示 disputed）保留双方主张、来源、证据定位及观测时间；无可靠一手材料为 insufficient_evidence（旧显示 insufficient）。两条审查路径都要派，即使预算紧也只可减少探索范围或交付未核实缺口。机械探针通过本身不能核实主张。

## 5. 持久驱动、收敛和收尾

| 触发 | 状态与动作 |
|---|---|
| 受托创建 | 在一个 account 事务内锁委托、建或复用目标档案/run、绑定 to_run、写启动动作；提交后驱动才调用 kernel。替换现 confirmDelegation 先提交 to_dossier、事务外 start、再回写 to_run 的三段流程，消除中断后重复建档的窗口。autonomous 直接登记预算内计划进入 running，禁止生成澄清/计划等待卡；无法查清的约束作为缺口。confirm_plan 保持 clarifying → awaiting_confirm → running。 |
| 轮结束 | kernel 回调写实际 dsh_turn 身份与结果，唯一动作处理一次；先投影任务和提交，再算矩阵，才推进 round/phase。保留显式 paused/waiting_user 的停表语义；用户 resume 入队，GET/snapshot/status/list/SSE 全部无驱动副作用。 |
| 实际开销接近上限 | 时间、可用研究轮次或费用任一到软水位（默认 80%，轮次在完整轮边界判断）转 near_limit。宿主根据固定工具名和本次是否需联网裁决，响应含剩余量和允许的操作；不改 Tool Schema、system prompt 前缀，也不重建会话。短约第一轮保有独立研究机会。 |
| 达标、无进展、硬水位或 finish | 原子转 finishing，停止新任务、新查询，保留在途提交，显式要求 Lead 提交结构化结果和 narrative。默认至多 60 秒的收尾窗口，预留在总时长、计费和 token 额度内；有效研究硬水位为总量扣除收尾预留。总时限/资金已尽时直接本地结算。finish 幂等，禁止入口先 kernel.cancel()；仅显式 cancel 或收尾逾期才终止残余执行。 |
| 提交终稿 | 同次结算冻结黑板版本、报告、矩阵、契约结果和包。达标为 done/answered；部分达标或有实证冲突为 partial，写实际 endReason；无可交付结论且全部穷尽为 unresolved/all_blocked。用户提前结束保留 user_finished，达到预算保留 limit。致命运行错误 failed/error、显式取消 cancelled 保留已得材料。人工分歧仍可 awaiting_review，autonomous 永不等待用户裁决。 |

**花费。** run 的实际限制取契约与已授权账户额度的较小值。模型、检索、探针、重试、抽取都走同一预留/结算入口。每次请求前用峰值费率和请求最大输入/输出估上界，以账户/run 行锁原子检查已花、在途和收尾预留；不够就拒绝。未知用量仍为 Cny{value:null,known:false}，保守占用预留直至对账；未知价格且上界不可得则拒绝付费调用。402/余额不足不再发起付费收尾。并发槽和金额分开计，预算到限不改变角色门禁。

**恢复。** 启动时按本机已归属账号/档案枚举开放 runs 和未完成的终态交付，在 withAccount/RLS 内认领到期动作；同机后台定时唤醒只扫描库，时间、重试次数与游标存在库里。使用行锁 SKIP LOCKED、租约到期与代次 fencing；出队先递增代次，提交仅接受当前代次。外部启动附稳定 dispatchKey，kernel 在 dsh_turn 登记该键，唯一约束防止双发。崩在登记与启动之间，先按 session/turn、DSH 活动和已投影事件对账：还活着就接回，明确尚未派发才补发，状态不明保留在途预算、有限等待后以缺口收尾。所有外部 I/O 在事务外执行。避免旧 recoverIfInterrupted 在快照读取时把恢复中的运行改 paused。关闭时停止领新动作，接班者沿用原 run、轮次及名册。

**故障隔离。** 网络中断、429、可恢复 5xx 默认每动作最多重试两次，退避 2s、4s 加抖动，遵守 Retry-After 与剩余预算。KERNEL_SESSION_RESTORE_FAILED 优先重连接，失败可用已存契约、目标任务和黑板摘要重建该角色会话；MAX_TOKENS 缩小返回节/分块后续写。二者同享原动作次数上限。单队员耗尽则标 interrupted/failed、释放并发槽、仅重派未完成任务或记 blocked，Lead 继续其余路线；禁止复建整队。Lead 耗尽进入本地收尾。明确 402、权限/契约永久错误不重试；迟到回调按代次和终态去重。

**防空黑板。** finishing 先等已受理提交排空，再读最新版本。若没有可用提交而有 Lead narrative/队员 transcript，限定一次抽取动作，从本 run 输出和已有凭证提取严格 schema 的候选（targetId、dimensionIds、text、scope、conditions、validWindow、evidenceIds、locator）。Ajv 校验后以稳定 submissionId 复用同一 Preflight、版本与可见性门禁，记录 backfill 来源。禁止循环修 JSON。若失败/无预算，只从已通过探针的 CAS 生成「已观察到此资产」和 locator；无资产则写空结果及具体缺口。回填不代签署，时限内能审则审，不能审保持 insufficient。修正 onTurnEnd 的 answered 仍写 partial 分支，统一由同一结算函数写状态；原 report.body/text 读取点统一改成强类型 narrative、answer 及结构化结果。

## 6. GapMatrix、Lead 决策和分路

1. 每个完整轮结束在固定 swarm_event.seq 上冻结输入；补交/审阅改变时更新实时投影，轮差只用相邻已关闭轮的快照。行键为 targetId（发现模式为 null），列为要求的 dimensionId。由 task 绑定目标、submission 标维度，经宿主校验后继承给 claim/evidence/probe。计最新 claim 版本，要求同目标同维度；无关材料不能填格。
2. 单元格的 verified 是不同当前签核 claim 数；passed 按不同合格资产标识去重（内容 hash、repo+commit、视频轨、POI），达标条件为 verified ≥ minVerified 且每项 passed ≥ minCount。冲突只算已体检、有争议，不算已满足。输出目标体检完成数（所有要求格均有最终判定）与达标数（全 met）两个计数；维度覆盖率为 met 格/要求格，按维度与总计投影。资产达标率为 Σmin(passed, required)/Σrequired，另报失败探针原因次数。空分母为 null。
3. 一手源占比按可判定的独立来源计数，展示 primary/classified 及 unknown；一手标识来自官方原文、原仓或直接测量等经审阅的关系。边际新增按跨轮首次被接收的来源+定位/资产指纹去重。重复查询、同文转载、同证据换说法不计。每格记录连续完成检索且零新增的轮数；因 429 等未完成的不算零增益。
4. Lead 收到矩阵、失败原因、剩余额度与可用任务；通过 research_task 绑定未满单元格补查，或 research_narrative 提交 finish 意向。宿主接受早停须全 met 且两角色门禁达成；部分缺口经至少两次完成的零增益轮，Lead 可标 exhausted_not_found，附查过的范围和时间。硬限可立即止损，标 limit 而非伪报穷尽。原 coverageGaps 保留为广度观察，不用名字提及数触发强制唤醒。
5. lanes 以目标或独立路线为键，合并 DSH 任务、当前阶段、达标格数和最近一次失败原因。同一状态/计数不重发；仅语义变化发带 cursor 的 progress 事件。快照和委托状态共享同一 seq；SSE 重连先取快照再续游标。完整工具日志保留在成员日志，分路只给一行进度。

## 7. 数据归属与归档协议

宿主数据根选 `<kernelHome>/swarm-data/<accountUUID>/`，与现有 accounts/、dsh-home/ 并列，不加入 container.ts mounts。研究编号以群研 dossier UUID 全值形成稳定的 `RSCH-<dossierUUID>`，同档案多个 run 再分 runId。运行期宿主暂存于 `active/<runId>/`，含 CAS 对象、目录、重定向与探针 sidecar，分段读取均经控制面。插件队员草稿以当前 workspace/team 下 run 专属子目录写入并登记相对路径；旧活动仅接管能确定归属的文件，不整体搬 team 或会话目录。每个文件版本在覆盖前留存；插件把本轮草稿写到新版本文件，进入收尾屏障后才搬移。DSH transcript 作为引擎恢复记录保留，只归档研究文本副本，不搬 session 或 token。

| 完成后 | 权威位置及可访问者 |
|---|---|
| 报告、结论 | 永久关联群研 dossier；版本化报告冻结正文、当前版黑板引用及判断，黑板行保留完整历史。委托 result_ref 只存 group/run/version 引用，读取时由宿主投影旧卡摘要。采用仅在来源工作台记录引用/生成自己的计划或课程产物。 |
| Final Evidence Pack | `research/RSCH-<编号>/<runId>/v<version>/` 下 `manifest.json` 及被引用对象与结构化派生快照。以已引用证据闭包选出正文、节定位、原资产、探针、来源及时间，含冲突双方、引用的失败判断所需材料。每条标准化返回 `{ itemId, evidenceId, docId, probeId, kind, tag?, sha256, mime, bytes, sourceUrl, finalUrl, landingUrl?, fetchedAt, publishedAt?, sourceTier?, measurements, downloadUrl, sidecars? }`（按资产类型挂 `direct_pdf` 的 `toc`/`pages.jsonl`、`git_repo` 的 `meta`/`tree`/代码片段、`captioned_video` 的 `meta`/`transcript`、`readable_webpage` 的 `content.md`/`headings`、`high_res_image` 的原图字节与来源帖信息、`geo_point` 的 `wgs84`/`rawDatum`/`precision`/`poiId`）。同一包挂 report 与 delegation；账户内经鉴权可通过 `GET /v1/swarm/runs/:id/evidence-packs/:version` 及 `…/items/:itemId` 直接流式读取，不暴露宿主路径。 |
| 中间态 | 所有余下对象、被证伪草稿和未选中的队员文件移入 `junk/RSCH-<编号>/<runId>/`。manifest.json 逐条列 runId、归档时间、来源相对根与原相对路径、归档路径、hash、原因（未引用/已证伪/临时文件）。重叠对象以已引用为优先，junk 可记逻辑引用；数据库中的证伪和冲突历史始终可复盘。不设自动删除。 |

先冻结输入并停止写入，按文件清单在宿主暂存目标写包和 manifest，校验哈希后原子发布；数据库事务切换 doc/asset 逻辑索引、发布结果版本和唯一结果卡。移除活跃副本前确认新位置完整可读，跨卷先复制验签再移走。失败保留源，恢复动作从清单断点继续；重复收尾不多发版本、不产生空包覆盖旧包。每次打开只解析服务端生成的 UUID/哈希与相对键，拒绝绝对路径、越界与符号链接，容器内草稿按普通文件安全导入。run token、宿主浏览器资料、账户配置均在可归档根之外。取消或失败也保留运行材料，用同一归档流程发布已有成果/缺口。

## 8. Postgres 迁移

三份前向迁移按下一节顺序提交。所有新业务表带 account_id，与 swarm_run 用 (account_id,run_id) 外键，沿用 FORCE RLS/tenant_scope 和 reinlab_app 最小授权。run_id/dossier_id 用 uuid，DSH 成员、任务、claim/evidence 标识沿用原表类型。重放用业务唯一键；新列可空以兼容旧行。每批先迁库再部署读取者和写入者。

| 批 | 表或列 | 键、写入时机与读取 |
|---|---|---|
| 1 | swarm_run 增 contract jsonb、contract_revision int、driver_version、barrier_crossed_at、finish_reason/deadline；limit_rounds/limit_minutes 两项 CHECK 改 ≥1。 | 旧 run 继续解释旧预算；保留人工 4/30 缺省。服务端 readPlan、confirmPlan、spawn、meta 同步约束，避免服务静默抬升。新状态复用已有枚举；end_reason 类型补齐库已有 user_wrote_disputes。 |
| 1 | delegation.request 存契约版本；budget_cny 写实际授权值；新增 request_key、request_hash。swarm_meta.data 保存 targetId/dimensionIds。 | 新请求 (account_id,from_dossier,request_key) 部分唯一，同键不同载荷返回 409；旧行仍按旧键读取。to_run、目标档案与启动动作同事务持久化，旧 to_run 存在则复用。 |
| 1 | swarm_action(account,run,key,kind,payload,state,attempt,next_at,lease_until,generation,turn_id,last_error)；dsh_turn 增 dispatch_key。 | 动作主键 (account,run,key)，索引 (account,state,next_at)，kernel turn 的非空 dispatch_key 在 run 内唯一。动作含 start、advance、retry_member、finish、publish，轮次动作键含 planVersion/round/turn。租期内续租或按代次接管。 |
| 1 | swarm_spend_hold(account,run,request_key,reserved_cny,actual_cny,state,created_at)。 | 每次模型或付费读取预留唯一，含收尾子额度；与既有用量/费用记录按同一键关联，避免代理和工具层各扣一次，actual_cny 允许 null。 |
| 2 | swarm_document(account,run,doc_id,url_key,read_profile,observed_at,final_url,page_type,chain,toc,candidates,body_hash,asset_hash,storage_key)；swarm_receipt(account,run,id,member,session,task_id,route_id,parent_id,op,normalized_key,doc_id,observed_at,details)。 | doc 主键在 run 内，索引 (account,run,url_key,read_profile,observed_at)；receipt 唯一调用键，同一字节多次独立观察可留下各自回执。保留 swarm_source_hit 检索索引；移除 inferDiscovery 同域命中即可作为严格来源的可能。 |
| 2 | swarm_probe(account,run,id,receipt_id,target_key,requirement_id,rule_version,passed,reason,measurements,observed_at)；swarm_evidence 增 doc_id/probe_id/来源判据；swarm_claim 增 scope/valid_window/target_id/dimension_ids；swarm_review 增 outcome/receipt_ids/conflict_refs。 | doc/probe/receipt 引用必须同账户同 run；探针对相同输入快照、目标、要求、规则版本幂等。target_key 用保留的运行级键表示全局，防 NULL 唯一约束漏判。失败观测也入库。沿用 verified_version 和 claim-evidence 关系。 |
| 3 | swarm_round_gap(account,run,plan_version,round,seq,matrix,lanes)；swarm_delivery(account,run,version,freeze_seq,report,contract_result,pack_key,junk_key,archive_state)。 | 轮快照按 (account,run,plan_version,round) 唯一；交付主键 (account,run,version)，同 freeze_seq 唯一。publish 动作恢复文件与 DB 间的中断。报告端点优先返回冻结版本。result_ref 原列为 text，序列化精简版本引用；读取兼容旧 JSON 文本。 |
| 3 | swarm_event 增 progress 事件（type 现为 text），swarm_run 保留最新投影 seq。 | 仅报告/交付内容实变才递增 result_version；状态映射读真实 state/to_run，避免旧 view 把 result_version>0 一律判完成。旧版本结果卡读取时用报告引用展开。 |

迁移交接：旧人工暂停不自动恢复。旧受托 run 在替换驱动时，从已有 to_run、dsh_turn、kickoff_at、swarm_cursor、plan/黑板与当前状态初始化动作；活动中接回原会话，历史终态只读。已开人工审批/用户暂停的保留原语义。部署次序保证同一个 run 只有一个驱动所有者；旧 poller 看到 driver_version 已接管即退出。课程台本分支原生自驱的旧 run 继续其原调用约定，底座不得与其抢发 confirm/resume。

## 9. 三批实施与真机验收

每批是可以停下送审的纵向切片，基于上一批已通过的提交。DSH 先写清入口、数据库不变量和失败返回，再把针对性用例加在下面列出的现有测试，最后实现。以下路径中 `C/` 表示 `services/control/src/`，`T/` 表示 `services/control/test/`，`M/` 表示 `infra/supabase/migrations/`；花括号逐项展开即该批文件清单。命令均在仓库根执行。每批执行 `pnpm build`，并以 `pnpm exec tsc -p services/control/tsconfig.json --noEmit` 检查独立服务端项目（根 build 主要覆盖前端）。保留分支原有编译诊断的基线，涉及链路的错误在当批解决。真机入口 `pnpm local:up22`，使用本机真实配置、迁移到该批的本机数据库和已授权金额；不新写冒烟脚本。

### 第一批 · 契约接单、持久推进、预算内优雅结束

- 文件：`packages/contracts/src/swarm.ts`，`M/202612160001_swarm_contract_driver.sql`，`C/swarm/{contract,driver,service,blackboard,delegation,project}.ts`，`C/api/{swarm-api,delegation-api,app,kernel-tools}.ts`，`C/kernel/{service,dispatch,dsh/launch}.ts`，`C/model/{messages-proxy,openai-proxy,web-tools-proxy}.ts`，`C/main.ts`，`plugins/reinlab-swarm-plugin/index.js`，`T/{swarm-api,swarm-plugin-inbox,web-tools-proxy}.test.ts`。新增 contract、driver 与迁移，其余就地修改。
- 本批提供 v2 接单、按 target 分工、独立/交叉屏障、持久驱动与两段收尾。以现有黑板和报告交付可用摘要，修 onTurnEnd 和 report.narrative/answer 的两处错误读取。尚未安装的资产/结构化交付能力在此切片显式返回 capability_unavailable。新契约不进入旧 poller；旧探索调用在第三批整体切换。
- 定向命令：`pnpm exec vitest run services/control/test/{swarm-api,swarm-plugin-inbox,web-tools-proxy}.test.ts`。覆盖重复接单/恢复不双发，1 轮预算、两类交互、402 不续费及 answered 正常完成。
- 真机：研究台人工提问仍能澄清并确认。用通用委托入口提交预算 1 轮/8 分钟的双目标 audit，关闭页面、重启控制面，回到同一 run 能看见按目标提交及原团队，预算无暗升；点结束能看到 Lead 留下的报告或具体缺口。再从 discovery 看 fresh 多路线先独立交付后交流。单队员中断时另一条路线仍有可读成果。

### 第二批 · 共用感知、CAS、机械质检与独立签核

- 文件：`packages/contracts/src/swarm.ts`，`M/202612160002_swarm_sensing.sql`，`C/sensing/{bus,documents,preflight,links,geo,weather}.ts`，`C/explore/{link-reader,providers,weather}.ts`，`C/mcp/papers.ts`，`C/model/web-tools-proxy.ts`，`C/api/kernel-tools.ts`，`C/kernel/{auth,service,dispatch,dsh/launch}.ts`，`C/swarm/{service,blackboard,contract}.ts`，`C/main.ts`，`plugins/{reinlab-swarm-plugin,reinlab-read-plugin}/index.js`，`T/{kernel-tools,web-tools-proxy,swarm-blackboard,explore-geo,explore-plugin-tools,kernel-container}.test.ts`。新增 sensing 下所列文件与迁移。可复用逻辑迁入公共层，旧探索模块保留原导出的适配；行程编排与 applyOps 留在 explore。
- 定向命令：`pnpm exec vitest run services/control/test/{kernel-tools,web-tools-proxy,swarm-blackboard,explore-geo,explore-plugin-tools,kernel-container}.test.ts`。覆盖同页多次精读一次抓取、URL 精确匹配、各探针的真失败原因、版本失效和独立签核；不加 fixture。
- 真机：用课程材料核查契约输入一份论文介绍页和代码来源，首读返回目录卡，介绍页退回真实深链；PDF 页、文本层、仓库树和核实者自行打开的节可追到同一运行。探索台和群研各查一个同名 POI，拿到有 provider 和坐标系的候选；手填坐标无法提交。以真实字幕轨/图片核查验证其时间段/像素读数。查看本机读回段落不增加公网请求，Critic 能提交反例，Verifier 可保留冲突双方。

### 第三批 · 按矩阵交付、归档与三台通用协议就绪

- 文件：`packages/contracts/src/swarm.ts`，`M/202612160003_swarm_delivery.sql`，`C/swarm/{coverage,delivery,archive,service,blackboard,driver,delegation,contract}.ts`，`C/sensing/{documents,preflight,geo,links}.ts`，`C/api/{delegation-api,swarm-api,kernel-tools,app}.ts`，`C/kernel/{dispatch,service,dsh/launch}.ts`，`C/main.ts`，`plugins/{reinlab-swarm-plugin,reinlab-read-plugin}/index.js`，`T/{swarm-api,swarm-blackboard,swarm-plugin-inbox,kernel-tools,kernel-container}.test.ts`。新增 delivery、archive 与迁移。
- **跨分支防冲突范围边界**：探索台、课程台、创作台正在各自独立分支演进，因此第三批**不跨分支修改 `C/explore/`、`C/curriculum/`、`C/creative/` 业务文件**，保留 `delegation-api` 对旧版探索委托的向后兼容，专注把通用底座的 4 项跨台增强（`Bench` 补 `creative`、`readable_webpage` 第 6 种探针、3 处探针补强、标准化 `Evidence Pack` manifest 与 `…/items/:itemId` 读取接口）、`GapMatrix`＋早停、`deliverySchema`＋`bindings`＋防空黑板单次抽取、`lanes`＋`progress` SSE、以及三层归档（`research/` + `junk/`）全部做齐并真机验收；合入 `main` 后再由各台分支在节点 B 统一切换并清理各自旧轮询/旧简报代码。
- 定向命令：`pnpm exec vitest run services/control/test/{swarm-api,swarm-blackboard,swarm-plugin-inbox,kernel-tools,kernel-container}.test.ts`。覆盖轮次去重/零增益、`readable_webpage` 与 1-hop PDF / 图片宽高比 / WGS84 精度探针、schema 缺项与 `bindings` 校验、回填仅一次、归档与 `junk/` 中断续作、重复 finish 版本幂等、Evidence Pack 条目鉴权流式读取。每批按实际 schema 执行仓库既有迁移流程，开发测试库可用 `pnpm db:up && pnpm db:migrate:local`。
- 真机：通过通用 `POST /v1/delegations` 直接验收探索台（`audit`/`discovery`）、课程台（`discovery`/`supplement` + `readable_webpage` + 1-hop `direct_pdf`）与创作台（`bench: "creative"` + `high_res_image`）三台契约样本；关页重启可见分路 `lanes`、缺口 `GapMatrix` 与同一结果版本；通过 `GET /v1/swarm/runs/:id/evidence-packs/:version` 与 `…/items/:itemId` 直接流式读回原图/PDF 文本页/网页 `content.md`；未采纳页与证伪草稿移至 `junk/RSCH-<dossierUUID>/<runId>/` 且容器挂载不可见。
- 收尾验收：选实际有 transcript 而漏交的 run 或只提交长文后点 finish；可看到一次候选抽取或 CAS 资产兜底，以及准确的未核实状态。重启后报告/pack 引用可读，重复读取不再推进会话、增版或再次计费。

## 10. Non-Goals

不上 Vector DB、Temporal 或 Kafka。不写审计类测试文件、不新增证明用 fixture 或一次性冒烟脚本。不在机械探针中下载原视频流/抽帧或强绑 VLM 视觉打分。第三批不跨分支修改 `explore/`、`curriculum/`、`creative/` 业务代码，不破坏前端既有样式与交互布局。本次仅保留 junk 供复盘，清理周期与删除策略不在本期。
