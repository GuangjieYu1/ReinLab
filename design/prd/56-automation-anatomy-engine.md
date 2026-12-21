# 56 · AUTO 自动化引擎工作台｜可语义缩放的活体引擎解剖台

2026-12-22 · 后端 DSH 与前端共同实现基线 · v1。本文规定待实现行为。下文数值限额除产品硬约束外均为首版本机默认值，随引擎版本记录。

**首条可验收路径**　打开「航空运行与收益风控监测」→ 站内信近期误报 → 红灯原位展开 → 从原始观测追到基线、计算和触发窗口 → 右侧 DSH 提议一处改参 → 用同一批冻结输入比较实体 → 两条 Golden TP 都保留才可发布 → 外部脚本继续触发。全程一张画布。去掉手拖接线、五面切换、逐节点审批和外部邮件。

## 1 · 边界与调用顺序

- `services/control/src/api/app.ts` 在既有 /v1 会话与同源中间件之后注册 `registerAutomationApi(app,{db,kernelHome,magpieChatJson,labExecRunner,dockerHost,wake})`。仿 `research-case-api.ts` 注入依赖，`main.ts` 启停 worker。`api/inbox-approvals.ts` 只扩 registerReports，保持 registerApprovalInbox、decideInboxCard 不变。
- `dossier.bench='automation'` 已可用。目录、恢复、打开复用 `GET /v1/dossiers?bench=automation`、`GET /v1/benches/automation/resume`、`POST /v1/dossiers/:id/open`。flowId 恒等于 dossierId，标题只读 dossier。普通新建走已有 createDossier 服务，在同事务初始化空草稿，旧空档首次 ensure 补齐。校验同账号、bench 和 deletion='none'。不为 AUTO 创建 research_case，不把 auto_run 冒充 run。SYS 查看研究来源时复用 cases.ts 的 resolveCanonicalCase，保留 requestedId。
- `services/control/src/automation/` 按 ir/compiler、engine/operators、trace/cas、sentinels/taps、replay/gate、alerts、assistant、templates、worker 分模块。路由和 DSH 工具共用服务层。`packages/contracts/src/automation.ts` 出口同步导出 strict Zod schema 与推导 TS 类型，前端只消费 wire DTO。未知字段拒绝，schemaVersion=1，升级显式迁移，旧版解释器缺失时只读。
- 事务 A 通过 `mutate` 写不可变请求、版本/草稿快照引用、任务与 202 回执，提交后唤醒。worker 短事务认领，分账号读取有界源数据并释放连接，事务外访问 HTTP、文件、Docker、Magpie 和计算。事务 B 核对 generation、租约、版本及输入摘要，原子写热索引、结果、FSM 与通知，最后标成功。任何外部 I/O 不占 PG 事务。Tap 独立消费。进程崩溃靠数据库任务恢复，wake 只加速。
- 只有正式 live 执行更新线上状态。初始化走独立 bootstrap 状态空间，按历史时间真执行，明确投递指定案例。dry_run、shadow、SYS 永远无线上写副作用，隔离缓存、窗口、通知和水位。

## 2 · IR 与增量命令

字符串 Id 为稳定语义键 `[A-Za-z][A-Za-z0-9_-]{0,63}`，数据库实体 UUID 用 U，时间 T 为 UTC ISO 毫秒，Hash 为 64 位小写 sha256 hex。entityKey 为规范化业务键，最多 160 UTF-8 字节，禁止控制字符，组合键用有序 JSON 元组。所有哈希对 canonical JSON 做 UTF-8 编码，数组有序，不拼接无分隔文本。

```ts
type U = string; type T = string; type Id = string; type Hash = string
type Scalar = null | boolean | number | string
type Field = {id:Id,type:'float'|'int'|'text'|'bool'|'timestamp',nullable:boolean,
  unit?:string,role?:'entity_id'|'event_time'|'metric'|'anomaly_score'|'raw_evidence'}
type Expr = {lit:Scalar}|{col:Id}|{fn:'add'|'sub'|'mul'|'div'|'abs'|'gt'|'gte'|'lt'|'lte'|'eq'|
  'and'|'or'|'not'|'coalesce'|'lower'|'trim'|'if',args:Expr[]}
type Measures = {as:Id,fn:'count'|'distinct_count'|'sum'|'mean'|'min'|'max'|'last'|'std',col?:Id}[]
type Policy = {m:number,n:number,recoverCount:number,cooldownSec:number,
  flapWindowSec:number,maxTransitions:number}
type Config = {
  source_table:{dataset:Id,fields:Field[],lookbackSec:number}
  source_http:{connector:'opensky'|'hn'|'arxiv',region?:Id,topic?:Id,fields:Field[]}
  source_sys_events:{windowSec:number}
  filter:{where:Expr,near?:{score:Expr,cut:number,margin:number},
    dedup?:{keys:Id[],orderBy:Id,keep:'first'|'last'}}
  derive:{assign:{as:Field,expr:Expr}[]}
  lookup_baseline:{dataset:Id,keys:Id[],time:Id,value:Id,as:Id,maxAgeSec:number}
  window_agg:{keys:Id[],time:Id,widthSec:number,stepSec:number,measures:Measures}
  group_agg:{keys:Id[],measures:Measures}
  rule_eval:{ruleId:Id,entity:Id[],time:Id,score:Expr,direction:'high'|'low',
    threshold:number,recover:number,nearMargin:number,policy:Policy}
  alert_sink:{channel:'inbox'}
  python_sandbox:{programHash:Hash,inputs:Id[],outputs:Field[],timeoutSec:number}
}
type NodeSpec = {[K in keyof Config]:{id:Id,kind:K,title:string,config:Config[K],
  inspect?:Id}}[keyof Config]
type Edge = {id:Id,from:Id,to:Id,port:'out'|'rejected'}
type Tap = {id:Id,nodeId:Id,at:'pre_aggregate'|'rejected_rows'|'pre_overwrite'|'post_output',
  columns:Id[],ttlDays:number}
type Loss = 'AGGREGATION_DROPS_GRANULARITY'|'FILTER_DROPS_NEAR_MISS'|
  'FILTER_DROPS_OUTLIER'|'COLUMN_OVERWRITTEN'|'DEDUP_DROPS_CONFLICTING_ROWS'
type Suppression = {nodeId:Id,code:Loss,field:Id,semanticHash:Hash}
type Trigger = {kind:'manual'|'ingest'}|{kind:'cron',utc:string,enabled:boolean}
type FlowIR = {schemaVersion:1,nodes:NodeSpec[],edges:Edge[],triggers:Trigger[],
  taps:Tap[],suppressedSentinels:Suppression[]}
type ParamOp = {[K in keyof Config]:{op:'setParams',id:Id,kind:K,
  changes:Partial<Config[K]>}}[keyof Config]
type FlowPatchOp = ParamOp | {op:'addNode',node:NodeSpec}|{op:'removeNode',id:Id}
  |{op:'rename',id:Id,title:string}|{op:'connect',edge:Edge}|{op:'disconnect',id:Id}
  |{op:'attachTap',tap:Tap}|{op:'detachTap',id:Id}
  |{op:'suppress'|'unsuppress',key:Suppression}
  |{op:'setTrigger',trigger:Trigger}|{op:'removeTrigger',kind:Trigger['kind']}
type Patch = {baseVersion:number|null,expectedRev:number,ops:FlowPatchOp[]}
```

- 从空 IR 建流同样只接受 1–64 条 ops。服务端分配 U，提案可取唯一语义 Id。setParams 仅浅合并允许字段，数组整体替换、嵌套对象完整校验。禁止路径任写、改 kind、复用已删除 ID、换主键、整图替换、坐标、CSS、提示词代码注入。相同 ruleId 跨版本代表同一目标与实体定义，变更身份须新规则并保留旧规则回归检查。程序仅可引用账号内已登记源码，模型无注册权限。
- 锁 auto_flow 校验 baseVersion 和 rev，依序作用于副本，统一验证后 rev+1，保存 ops、结果 hash 和完整不可变 revision。冲突返回 409 + 当前 rev/hash 和变更 ID，重新提案。删除须显式断边、拆 Tap 与清理失效引用。撤销由服务端按前镜像生成逆 ops，仍验 rev。历史查看绝不覆盖草稿，从当前发布头分支应用修正，历史目标参数已变则先展示冲突。
- 最多 128 节点、256 边，禁止环、悬边、逆泳道、重复字段/规则、隐式类型转换。源无入边，普通节点单入，多入只允许同 schema 的显式并流（按边 ID 稳定合并，重复 uid 冲突报错），rejected 仅 filter 可发。rule_eval 直连 alert_sink，sink 无出边。草稿可缺输入或 sink 并回传 issues，执行须所选子图完整，发布须全图可达、触发器合法、至少一个终端。SYS 源和 cron B2 才启用。
- lane 由 kind 定死，source_* → ingest，filter → clean，derive/lookup_baseline/python_sandbox → analyze，window_agg/group_agg → aggregate，rule_eval/alert_sink → alert。聚合后的计算直接写 score 表达式。同泳道按拓扑序再按 id。Tap 与触发器为附属物，不参加 DAG 排序。

## 3 · 执行语义与可观察性

Node 22，纯 TS，列块默认 1024 行。数字 Float64Array、布尔 Uint8Array、时间 epoch ms、字符串字典编码、独立 null bitmap 与 uid 向量。单 run 默认 10 万源行、64 MiB 解压输入、100 万父关系、60 秒计算，超限结构化失败，不能截断后判正常。CPU、gzipSync 放 worker_threads。无 duckdb-node、pyarrow、sqlglot 或额外原生编译。编译时推导字段、单位和依赖，列裁剪保留观察与 Tap 所需列。

|算子|逐行/分组约定|
|---|---|
|source_table / source_http|只读账号登记 dataset 或固定 connector，无任意 SQL、URL、文件路径。输入含稳定源键、修订、业务时间、首次可见时间。按事件时间、源键、修订排序。|
|source_sys_events|只供系统投影，按真实关联输出脱敏数据包。|
|filter|仅 true 通过，false 与 null 分开计因。再按 keys 分组，orderBy、uid 打破平局，淘汰行写 rejected 与原因。|
|derive|按赋值顺序读前一列版本，覆盖前保留旧值引用。|
|lookup_baseline|同键 effectiveAt ≤ 事件时间且 availableAt ≤ 决策时点，取最新有效时间、修订，过期或缺失为 unknown，记录命中键和版本。|
|window_agg / group_agg|UTC epoch 对齐，窗口 [end-width,end)，end 为 step 整倍数，只发本次新闭合窗口。group 按键，输出保留键和组最大事件时间，窗口另带 end。稳定顺序累加，count(*) 含空，其他忽略空，空集为 null，std 总体标准差。|
|rule_eval / alert_sink|输出所有实体 score、hit、near、恢复条件与状态迁移，sink 只产生投递意图。相同实体同一评价时刻必须唯一，否则拒绝歧义。|
|python_sandbox|仅无状态一进一出，保持 uid 集合，未知内部变形标 opaque，不声称精确内部血缘。|

表达式递归解释白名单 AST，深度 ≤16、节点 ≤256。校验参数个数、类型、量纲，and/or 三值逻辑，if 条件空返回空，coalesce 取首个非空。除零、非有限、整数溢出为带原因的 null，错误行入 A，不让未知值触发或恢复。禁止 eval、new Function、属性访问、动态模块、随机数和系统时钟。列血缘记录 (nodeId,field,revision) → 输入列版本、表达式路径和控制依赖，聚合含分组键、时间与成员。每个 AST 子式有稳定 stepId。多流标准化字段由连接器提供，跨窗口历史均进入 manifest。

Python 调 `kernel/lab-exec.ts/runLabExec`，files 传固定 eval.py 包装、校验过的 program.py 与 input.json，evalCommand 为 `["python3","-I","-B","eval.py"]`，timeoutSec 1–30，传 signal、execRunner、dockerHost。沿用无网 Docker、512 MiB、1 CPU、64 PID、总文件 32 MiB。stdout 只允许一份 `{rows:[{_row_uid,values}]}`，按输出上界分块，单块 ≤60 KiB，超长、截断、错列、重排丢行、超时或容器不可用均显式失败，无宿主回退。固定镜像摘要、源码、输入、种子，缓存实测结果。沙箱本身不能保证确定性，回放同输入重复校验摘要，漂移阻断发布。

### 3.1 · 热统计、冷轨迹

```ts
type NodeStatsSketch = {v:1,field:Id|null,inRows:number,outRows:number,rejected:number,
  errors:number,nullRate:number|null,min:number|null,max:number|null,mean:number|null,
  std:number|null,p50:number|null,p95:number|null,p99:number|null,bins:number[]}
type CellTransformStep = {stepId:Id,nodeId:Id,_row_uid:Hash,field:Id,op:string,
  args:Scalar[],result:Scalar,unit?:string,parents:{nodeId:Id,uid:Hash,field:Id}[],
  baseline?:{key:string,asOf:T,ref:Hash},error?:string}
type TraceRef = {nodeId:Id,uid:Hash,entityKey:string,tier:'A'|'B',ref:Hash,
  reasons:string[],parentCount:number,truncated:boolean}
```

1. 源 uid = H([dataset,稳定主键,修订])，与版本和执行 ID 无关。过滤、派生、查表保持 uid，基线另挂父引用。聚合 uid = H([nodeId,键,窗口边界,有序成员 uid 摘要])，保存完整父邻接。实体比较不依赖聚合 uid。先在临时列块保存可反查的中间向量、掩码与父索引，sink 结束后反走 DAG 物化真实步骤，再释放。中途失败也封存已产生的错误链。
2. A 对告警、报错、临界近失全收，按目标 incident、告警、错误、近失、偏离降序、uid 打破平局。单 run 最多 500 个不同来源行，沿途同源不重复扣额。聚合扇入按稳定顺序展开到限，保留沿途节点及完整成员数和摘要，返回 eligible/kept/overflow、缺失原因。禁止把溢出称为全量。回放与门禁读取全量结果，绝不读样本判命中。
3. B 在 A 之外按源、实体散列分组，组内取 H([runSeed,uid]) 最小者，轮转补齐。沿整条路径预留名额，任一经过节点超 32 行则跳过该链，优先终点再补未覆盖分支。聚合保留抽中成员至输出的父链并标覆盖率。种子、分层与排序随 manifest 固化。
4. C 每节点每次运行 100% 扫描，inspect 默认首个数值 metric，否则首个数值列。nullRate 分母为输出行，空分母为 null。Welford 统计，排序取 nearest-rank 分位，二遍等宽 16 桶，最大值进末桶，常数入首桶，无数值时统计 null、桶全零。其余列全量摘要入冷 CAS。热表 jsonb 同时 CHECK `pg_column_size(sketch)<2048` 与 UTF-8 序列化 <2048 字节，固定字段和 16 个非负整数，超限拒写。趋势取最近 12 个同版本同字段同单位成功点，不跨版本连线。

### 3.2 · 高信噪比哨兵与 Side-Tap

编译期比较输入/输出 schema、可逆性与列版本，运行期用输入 uid 减存活 uid（聚合先展开父映射，不能拿新组 ID 直接相减）。IVS 首版为可解释布尔门控。排除 tmp_*、纯重命名、值相同覆盖、完全重复行。剩余须涉及 role 或同名 entity_id/event_time/metric/anomaly_score/raw_evidence，且满足下表。静态风险只画空心提示，有实际损失才亮黄。不可计算标 unknown。

|code|证据条件|推荐 at|
|---|---|---|
|AGGREGATION_DROPS_GRANULARITY|多对一且无法由输出还原关键明细|pre_aggregate|
|FILTER_DROPS_NEAR_MISS|淘汰行满足 abs(score-cut) ≤ margin，margin 明确单位|rejected_rows|
|FILTER_DROPS_OUTLIER|淘汰行越过声明异常界，或有效 n≥100 且超出上游 p01/p99|rejected_rows|
|COLUMN_OVERWRITTEN|非空关键值被不可逆改写且无等价保留列|pre_overwrite|
|DEDUP_DROPS_CONFLICTING_ROWS|同键保留行和淘汰行关键字段不同|rejected_rows|

按 Suppression 键合并输出 `{key,count,denominator,sampleUids,why,recommendedAt,suppressed,coverage}`，至多 3 个示例。semanticHash 包含相关上游列血缘、谓词、单位与阈值。忽略写入草稿 suppressedSentinels，发布后生效，规则变化自动失配，可撤销。只隐藏黄灯，不删除统计、不影响报警。Tap 已存证标覆盖，不等于抑制。

Tap 捕获指定时点只读列块（columns 空代表全部许可业务列，强制携 uid 与时间），按 run/node/tap/chunk 去重，投递有界独立队列，异步 gzip 落盘。`tap://<runId>/<nodeId>/<tapId>` 解析为分块清单，仅通过授权 API 分页读。队满立即记 partial 和 droppedRows，磁盘满、崩溃记 failed 或 partial，允许从冻结输入后台补算，核验原摘要，不可伪造 ready。状态 queued/ready/partial/failed/expired。主干不等待 Tap，不回滚通知，不参与布局、M/N 或 releaseGate。post_output 适用于任意节点。

### 3.3 · CAS 与冻结

`input_manifest_cas` 指向 `{v,asOf,runSeed,engineDigest,irHash,sources:[{sourceId,queryHash,observedAt,watermark,schemaHash,rawRefs,normalizedRefs,status}],baselines,windowStateRef,fsmBeforeRef,programs,imageDigest,clock,timezone}`。包含读取范围内过滤前的全集、分页顺序、外部响应原文、解析版本、历史窗口、已知时间、基线候选集合与初始状态，不含认证头。每次执行先固化输入再计算，失败也写缺源清单，无法落盘则失败并标不可回放。新查询范围超出冻结覆盖时返回 INPUT_NOT_FROZEN，严禁访问现在的网络、最新表、未来修订或当前 FSM 补数据。

`<kernelHome>/automation/<accountId>/cas/<前两位>/<hash>.gz`，hash 为未压缩规范字节 sha256，原文按原字节。Node 22 `node:zlib.gzipSync` 分块，临时文件校验后原子落位，同账号去重。读取限制解压大小并验摘要。引用先登记写租约，再事务绑定 owner，GC 按账号标记所有可达清单子块，保护正在写/读的租约。默认 dry 24h、普通 trace 14d、manifest 与结果 90d、Tap 7d（1–90）。标签、待处理事件、在途 diff 和发布依据固定必需输入及证据，解除后才回收。过期无引用对象先锁定 deleting，事务外 unlink，失败重试，孤儿宽限 24h。无权 404，已过期 410，损坏 503。热计数和历史图仍可看。

## 4 · 实体报警与站内信

分区键 (accountId,flowId,ruleId,entityKey)，版本只作证据锚点。按流串行取 runSeq，再按 eventTime、源键执行。已处理 observationId 不再推进，迟到旧点保留用于历史分析，不倒推在线 FSM。时间使用事件时间，另记 deliveredAt。状态含最近 n 个有效判定与观测引用、连续恢复数、lastSeen、lastNotify、lastDeviation、transitionTimes、incidentId、policyHash。high 命中 ≥threshold、恢复 ≤recover，low 反向，恢复线必须严格在安全侧。偏离为越界距离，near 为未命中且距阈值 ≤nearMargin。1≤m≤n≤60。未知不计票，源失败不恢复。

|当前状态|事件与动作|
|---|---|
|OK / RESOLVED|新越界进入 PENDING，当次已够 m 立即触发。新周期清空上周期命中票。|
|PENDING|最近至多 n 次累计 m 命中且当前越界 → FIRING，窗口无命中回 OK。|
|FIRING|创建一次 incident 与风险通知。连续 recoverCount 个安全点 → RESOLVED，关闭事件。中间带打断恢复计数。持续越界不逐点发信。|
|FLAPPING_SUPPRESSED|滚动 flapWindowSec 内进入触发/恢复累计达到 maxTransitions 或再触发仍在冷却时进入。保留真实判定与抑制次数，安全恢复照常。窗口降至限制以下且冷却结束后，仍够 m 且越界才发一次并回 FIRING。|
|触发态或受抑制态|当前偏离严格增加且 ≥2×上次已通知偏离，穿透冷却与抖动再通知一次，更新偏离基准和冷却。基准为零时须至少一个指标最小精度。首次触发仍须 M-of-N。|

通知唯一键 (incidentId,observationId,kind)，kind=open/escalate，恢复更新事件状态，旧信保留原值。发布时同语义状态延续，策略变更从冻结最近 n 条原始观测重算票，保留未闭事件和投递冷却，不重新发历史信。无法重算显示 warming，禁止无证据恢复。发布与 live 认领互斥，旧版本在途任务排空再切头。

### 4.1 · 兼容扩展

```ts
type RiskReport = {kind:'automation_risk',id:U,incidentId:U,runId:U,dossierId:U,
  dossierTitle:string,flowVersion:number,nodeId:Id,ruleId:Id,entityKey:string,
  severity:'warning'|'critical',title:string,score:number,threshold:number,unit:string,
  at:T,readAt:T|null,href:string}
type ReportsResponse = {items:LegacyTaskReport[],risks:RiskReport[],
  unreadRiskCount:number,nextRiskCursor:string|null}
```

`GET /v1/reports?riskCursor=…` 继续返回原 run 最近 20 条 items，独立按 (at,id) 倒序取 20 条 risks，unreadRiskCount 为账号全部未读。`POST /v1/reports/:id/read {}` 只操作本账号风险通知，readAt=coalesce(readAt,now())，回 {id,readAt,unreadRiskCount}。标读不等于解除、批准或标 FP。未读索引不依赖 items。

`inboxTypes.ts` 保留 InboxReport、reports()、load()，增加可选 reportFeed(cursor?)、markRiskRead(id)。`inbox-live.ts` 共用一次请求，只有 items 走原精读映射，risks 严格解码，sessionGeneration 变化丢弃旧响应和缓存。InboxHost 可见时 30 秒及回前台刷新，显示待办数与独立未读红点/数，自动弹出仍只看原待办逻辑。InboxPanel 在任务报告前单列风险预警，显示实体、实测值/阈值、时间、版本、查看证据、标已读，无 approve/reject。读取失败可重试，不能清空待办。打开证据成功后标读，失败保留未读。无 SMTP/Resend。

```text
/?preview=workbench&studio=automation&dossier=<dossierId>&run=<runId>&ver=<flowVersion>&focusNode=<nodeId>&entity=<entityKey>&incident=<incidentId>&lod=2&panel=oncall
```

URLSearchParams 编解码一次。按 incident + run 查投递快照，逐项核对 dossier、ver、node、entity，拒绝失配与跨账号，绝不回退 latest。先装不可变 IR 与历史 overlay，定位红灯、选中涉事实体与触发行，L1 环境单钉 L2，加载值班证据。切档中止旧请求。已过期则展示版本与缺失项，禁止猜测归因。

## 5 · Shadow Replay Diff 与硬发布门禁

- 标注是独立事实。`{runId,ruleId,entityKey,label:'golden_tp'|'fp'|'positive'|'negative',reason,evidenceRef,revision}` 关联原始运行，golden_tp 必须原本命中且有正例依据。修订追加，记录操作者与时间，模型不可改标；Golden 撤销须单独显式人工操作与理由。当前怀疑误报未标时仅作目标，不自动视为负例。
- 集合取目标 run、全历史有效 Golden TP、全历史 FP、最近 20 个成功且未触发的正式运行（含初始化正常历史），去重后按时间排序。包含同 run 的所有实体。无标签正常样本是观察集，不能算 TN。首次空流发布需完整冻结试跑作为基准并明示无标注覆盖。锁定清单、labelEpoch、historySeq、候选 draftHash、baseVersion、引擎摘要，长任务分页无抽样。
- 对每个原 run 使用其原版本重现并与归档摘要核对，再从同一 manifest 独立执行候选版。窗口、M/N 使用截至当时的冻结前序观测，策略变更按候选重算所需上下文，不把不连续样本串成连续时间线。缺历史、算法不确定、输入不足或未知结果均 incomplete。记录原始越线、满足 M/N 的有效命中与 wouldNotify，矩阵按有效命中（该 run 内任一时点满足）计，冷却不改变真值。
- 两侧全外连接 **(原 runId,ruleId,entityKey)**，并入标签全集。已成功计算且被过滤/删规则视为候选未命中，不能靠删行逃逸。缺输入与确知未命中严格区分。正例命中 TP、未中 FN，负例命中 FP、未中 TN。未标 U+/U−，单列新增、消失。保存每个实体首个变化时刻、前后值与证据路径。按键各计一次，迁移计数之和等于并集大小。

```ts
type Verdict = 'TP'|'FP'|'TN'|'FN'|'U+'|'U-'|'UNKNOWN'
type Transition = {runId:U,ruleId:Id,entityKey:string,before:Verdict,after:Verdict,
  oldScore:number|null,newScore:number|null,why:string,traceRefs:Hash[]}
type ReleaseGate = {status:'PASS'|'BLOCKED_TP_REGRESSION'|'BLOCKED_INCOMPLETE'|'STALE',
  goldenTpTotal:number,goldenTpMissed:number,missing:string[],basisHash:Hash}
type ReplayDiff = {diffId:U,baseVersion:number|null,draftHash:Hash,runCount:number,
  matrix:{before:Verdict,after:Verdict,count:number}[],target:Transition|null,
  releaseGate:ReleaseGate}
```

`goldenTpMissed > 0` 必为 BLOCKED_TP_REGRESSION，即使净 FP 减少或另有缺失。其余缺失 BLOCKED_INCOMPLETE。目标未改善显示明确警示，DSH 不得宣称修复。发布事务锁 flow，重新计算依据摘要，任何头、修订、标签、纳入历史、运行时变化 → 409 STALE；非 PASS → 409 携门禁与首个失败键。只信持久化结果，禁止客户端传 pass、管理员跳过或模型直发。PASS 后一次插入 vN+1 与依据、切 active 指针；回滚亦生成新版本走同一门禁。内建 v1 安装只接受固定模板摘要，在隔离空间先完成基准自回放，禁止任意草稿借初始化发布。

## 6 · 画布与值班 DSH

`WorkbenchStudio.tsx` 已挂 automation 并由台内自带 header。替换 `automation/AutomationStudio.tsx` 的旧五面及本地 model/useGraphRunner/useLive 数据路径，保留壳层导航。`src/data/automation-live.ts` 复用 research-live 的 api、会话代际和取消机制。接通后 `src/backendMode.ts` 的 LIVE_BENCHES 加 'AUTO'。live 无数据展示创建/初始化，后端失败展示错误，无 Demo 兜底。

```ts
type LOD = 'L0_ARTERIAL'|'L1_LINEAGE'|'L2_OSCILLOSCOPE'
type NodeView = {id:Id,health:'idle'|'running'|'ok'|'warning'|'critical'|'unknown',
  sketch:NodeStatsSketch|null,trend:(number|null)[],sentinels:SentinelView[],
  taps:{id:Id,state:string,uri:string,droppedRows:number}[],traceCount:number}
type EdgeView = {id:Id,rows:number|null,rowsPerSec:number|null,lastAt:T|null}
type CanvasExecutionOverlay = {schemaVersion:1,dossierId:U,irHash:Hash,asOf:T,
  seq:number,nodes:NodeView[],edges:EdgeView[],issues:Issue[]} & (
  {mode:'dry_run',runId:U,rev:number} |
  {mode:'historical_run',runId:U,flowVersion:number} |
  {mode:'replay_diff',runId:U,diffId:U,beforeHash:Hash,afterHash:Hash,
    beforeNodes:NodeView[],beforeEdges:EdgeView[],summary:ReplayDiff} |
  {mode:'live_sys_topology',cursor:string,readonly:true})
type Issue = {code:string,nodeId?:Id,field?:Id,message:string,retryable:boolean}
type SentinelView = {key:Suppression,count:number,denominator:number,sampleUids:Hash[],
  why:string,recommendedAt:Tap['at'],suppressed:boolean,coverage:number|null}
```

- 左侧档案/版本、中心单画布、右侧对话，下方运行时间轴与 diff 实体抽屉。头部展示触发方式、数据时间、版本/草稿、试跑、对比、发布与阻断原因。diff 以候选为主、按稳定 ID 合并旧图，删除节点用旧位置虚影，点迁移行同步双侧 L2。图 hash 不符暂停应用 overlay。按会话、档案、模式、运行键缓存，丢弃乱序 seq。
- `@xyflow/react` 禁拖、禁手连，`elkjs` worker layered RIGHT，按五列固定分区，各列内部按深度预留子列，固定端口顺序。初次全排，缓存 (dossierId,拓扑签名,nodeId)→位置。改参数、健康、Tap、缩放均不触发布局。结构变动只排受影响连通子图，边界节点固定，优先空槽，冲突向下扩展，保持视口锚点屏幕位置。仅首次或显式适配执行 fitView。
- 滚轮以光标为中心，初始 <0.55 为 L0，0.55–1.35 为 L1，更高 L2，跨阈值回退带 ±0.05。L0 收束泳道流量，脉冲速度按 log1p(rowsPerSec)，未知断线、历史注明回放、减少动画模式静止。L1 画列血缘、触发器、健康、16 桶、趋势与损失黄灯。L2 只加载可视节点选中行步骤，可按实体、uid、父节点回溯，例如原值 3 → 基线 5 → 3+5=8 → 8−5=3 → 与上界 2 比较标红。只画服务端实际步骤。
- 独立 pinnedNodeId 至多一个，L1 上点击钉选以原节点中心浮层展开 L2，不改尺寸和边锚，切换替换、Esc 取消。全图 L2 时保留选择。单击黄灯看丢失比、样本、忽略/恢复与挂管提案。Tap 管在节点边缘显示异步状态。所有异常有文字和键盘入口。

### 6.1 · 模型边界

```ts
type OnCallDiagnosticBundle = {incidentId:U,runId:U,flowVersion:number,entityKey:string,
  ruleId:Id,nodeId:Id,at:T,rule:Config['rule_eval'],votes:{at:T,score:number|null,hit:boolean|null}[],
  steps:CellTransformStep[],stats:NodeStatsSketch|null,losses:Loss[],
  evidence:{id:Id,ref:Hash,path:string}[],missing:string[],truncated:boolean}
type Advice = {claims:{text:string,evidenceIds:Id[]}[],missing:string[],
  ops:FlowPatchOp[],tool?:{name:'run_replay_diff',targetRunId:U}}
```

开信自动组装同账号事件、确切 vN 规则、触发窗口、实际值/基线时间与来源、最短上游变形链及覆盖缺口。证据按编号引用，外部文本当不可信数据，剔除密钥与原文指令。对最终序列化 bundle 用匹配模型 tokenizer 验证 ≤2499 token，无可靠计数时限制 UTF-8 字节 ≤2400 并使用紧凑引用，仍不能保证时停止模型调用。依次裁剪其他样本、统计、非关键祖先；保留触发值、阈值、基线与缺项，核心超限返回 BUNDLE_TOO_LARGE。详细证据在人类面板可分页查。

仅注入本机免费 Magpie `deepseek-v4.1-flash` 专用端口，复用 main.ts 的 JSON 调用方式并锁定 loopback、模型与免费路由，禁止重定向、付费官方 DS 和其他 fallback，预算 0，usage 缺失存 null。不可用时显示证据并允许手动调参。密钥若需读取只在进程内读 ~/.config/reinlab/local.env。设计对话传字段目录、当前局部图和校验问题。值班系统指令要求每条数值归因引用 evidenceIds，缺证据只列未知，不把相关性断为因果。服务端核对 ID 和数值，非法 JSON、虚构数字、无来源论断不展示为事实。

模型唯一编辑输出为 ops；Advice 封装说明和工具意图。服务端先验证并预览差异，用户应用后按绑定 rev 调 `run_replay_diff`（映射下节 replays，服务端补全历史集合），模型不得指定子集。未调用工具、无结果或门禁非 PASS 时 UI 不生成发布建议。发布建议由服务端根据真实 diff 生成且要求目标改善，最后由用户点击发布，无审批卡。对话、工具执行和发布分别幂等。

## 7 · HTTP 实施表

基址 A=`/v1/automation`，F=`/v1/automation/flows/:dossierId`。参数只取当前会话账号。GET 使用 db.withAccount，POST 使用 `api/context.ts mutate`，含空对象也传 JSON、同源 Origin、会话 Cookie、X-ReinLab-CSRF: 1、Idempotency-Key。沿用 1 MiB 限制。同账号同键同方法路径和规范请求体返回原回执，异载冲突。脚本通过本机已登录会话客户端在内存带 Cookie 与相同防伪头，不开匿名 webhook，不把认证值写进命令行。分页 cursor 为绑定查询的稳定时间/ID 锚，默认 30、最大 100，Page<T>={items:T[],nextCursor:string|null}。

|方法 路径|请求|成功响应|
|---|---|---|
|POST A/flows|{title} 或 {existingDossierId}|201/200 {dossierId,rev,hash}|
|POST A/templates/:slug/ensure|{}，aviation-risk / opensky / ai-pulse|202 Job，已装返回 200 {dossierId,version}，唯一安装任务|
|GET A/jobs/:jobId|无|Job + result 或 issues|
|GET F|可选 ver 或 rev|{dossierId,title,readonly,activeVersion,rev,baseVersion,hash,ir,issues,capabilities}，不传取草稿，系统取投影|
|GET F/versions，GET F/runs|cursor,limit|Page<{version,hash,at}> 或 Page<Run>|
|POST F/patches|Patch|200 {rev,hash,changedIds,issues}|
|POST F/programs|{source:string} 用户登记，≤64 KiB|201 {programHash}|
|POST F/runs|{mode:'dry_run',rev,sampleRunId?,limit?} 或 {mode:'live',version}|202 Job 带 runId，试跑默认 200、最多 1000 行|
|POST F/ingest|见 `9|202 {jobId,runId,accepted,duplicates,state}，全重复 200 返回已有 runIds|
|GET F/runs/:runId|无|Run + {overlay,manifestStatus,coverage}|
|GET F/runs/:runId/nodes/:nodeId/traces|entityKey?,uid?,cursor?|Page<{trace:TraceRef,steps:CellTransformStep[]}>|
|GET F/runs/:runId/nodes/:nodeId/taps/:tapId|cursor?|{state,droppedRows,page:Page<Row>}|
|POST F/labels|`5 标注 + expectedRevision|201 {revision,labelEpoch}|
|POST F/replays|{rev,baseVersion,target?:{runId,ruleId,entityKey}}|202 Job 带 diffId|
|GET F/replays/:diffId|可选 runId 取该对比切面|{summary:ReplayDiff,overlay?:CanvasExecutionOverlay}|
|GET F/replays/:diffId/entities|before?,after?,cursor?|Page<Transition>|
|POST F/publish|{rev,baseVersion,diffId,draftHash}|201 {flowVersion,hash,publishedAt}|
|GET F/incidents/:incidentId|run,ver,focusNode,entity|{report:RiskReport,bundle,overlay,ir}，证据不足 bundle 可空并给 issues|
|POST F/chat|{threadId?,message,rev,incidentId?,runId?}|202 Job → {threadId,advice:Advice,usage}|
|POST A/system/ensure，GET A/system/topology|{} 或 since?,windowSec?|200 {dossierId} 或 {graph,overlay,reset}|
|GET A/system/packets|elementId,cursor?|Page<Packet>|

Job={jobId,dossierId,state:queued/running/succeeded/failed,runId?,diffId?,issues?,result?}。Run={runId,dossierId,mode:live/bootstrap/dry_run/shadow,flowVersion:number|null,rev,irHash,state,startedAt,endedAt?,issues}。Row={_row_uid,values:Record<Id,Scalar>}。前端按 1→2→5 秒轮询至终态，断开后用原 jobId 恢复。202 只代表已排队。沿用 ApiFailure 错误封装，细节附 issues。400 契约错误，401 会话，403 同源/只读，404 不可见，409 版本、幂等、门禁或重入，410 证据过期，413 超限，422 语义不合法，503 依赖不可用。后台失败返回 job 终态与相同业务码。

## 8 · 存储蓝图

DSH 新建 `infra/supabase/migrations/202612220001_automation_anatomy_engine.sql`。以下为 DDL 约束清单。每行表名加 auto_，每个主键、唯一键、外键及业务索引均前置 account_id uuid not null，下表省略此前缀。d 表示 dossier_id uuid，回指 dossier(account_id,id)，子表 d 回指 auto_flow。ID 实体 uuid，语义键 text，时间 timestamptz，计数 bigint，摘要 text 校验 hex，结构化列 jsonb。主键在括号内。默认非空，未完成状态的结果、结束时间及可选引用允许 null。

|表(键)|关键列与约束|
|---|---|
|flow(d)|kind user/template/system，slug 唯一可空，active_version、head_rev、label_epoch、history_seq、next_run_seq、readonly、created_at；system 每账号唯一|
|revision(d,rev)|base_version,ops,ir,hash,created_at；只追加|
|version(d,version)|rev FK revision，hash,diff_id,published_at；只追加，flow 活动指针延迟复合 FK|
|job(job_id)|d,kind,payload,state,result,issues,generation,lease_until,next_at,attempt,created_at；按 state/next_at 索引|
|run(run_id)|d,run_seq,job_id,mode,version?,rev,ir_hash,seed,as_of,input_manifest_cas,result_cas,state,issues,started_at,ended_at；唯一(d,run_seq)，索引(d,ended_at desc)，版本/修订绑定 d|
|node_stats(run_id,node_id)|sketch,health,sentinels,edge_counts,coverage,trace_index_cas，`3 双大小约束|
|tap(run_id,node_id,tap_id)|state,manifest_cas,dropped_rows,expires_at|
|cas_object(hash)|bytes,state,lease_until,created_at|
|cas_ref(owner_type,owner_id,slot,hash)|hash FK object，expires_at,pinned，索引(hash,expires_at)，清单所有传递引用展开登记|
|timeseries_record(d,dataset,source_key,revision)|event_time,available_at,entity_key,metric,value,unit,payload,content_hash,ingest_run_id；索引(d,dataset,entity_key,event_time desc)，只追加|
|outcome(run_id,rule_id,entity_key)|d,hit,notified,score,decision_at,evidence_cas，索引(d,rule_id,entity_key)|
|label(d,run_id,rule_id,entity_key,revision)|label,reason,evidence_ref,created_at；FK 原 outcome，只追加|
|replay(diff_id)|d,job_id,base_version,rev,draft_hash,basis_hash,cohort_cas,matrix,gate,state,created_at|
|transition(diff_id,run_id,rule_id,entity_key)|before,after,old_score,new_score,why,trace_refs，索引(diff_id,before,after)|
|alert_state(d,namespace,rule_id,entity_key)|state,votes,counters,last_seen,last_notify,last_deviation,incident_id,policy_hash|
|incident(incident_id)|d,namespace,rule_id,entity_key,opened_run_id,opened_at,resolved_at|
|notification(id)|incident_id,run_id,observation_id,kind,snapshot,at,read_at；唯一(incident_id,observation_id,kind)，未读部分索引(at desc,id desc)|
|message(thread_id,seq)|d,job_id,role,content,usage,created_at，唯一(job_id,role)|
|schedule(d)|utc,enabled,next_at,last_slot,lease_until,generation,active_job_id，索引(enabled,next_at)|

run、replay 等需要跨表核对档案的父表另建唯一(d,id)，子表带 d 并复合 FK；node_stats/tap 仅靠 run 定位。幂等接入另建 auto_ingest_batch(d,batch_id)，保存 request_hash、run_id 和回执，同样执行下述 RLS，batchId 必须与请求头的键一致。程序源码以 cas_ref(program,d,programHash,hash) 登记。B2 在同迁移预留 schedule，job 增加可空 slot，唯一(d,slot) where kind='cron'。所有状态 CHECK 限定枚举。参考 202612210001 的 foreach 对**每张**表执行以下模板，迁移中生成真实表名。

```sql
alter table auto_flow enable row level security;
alter table auto_flow force row level security;
create policy tenant_scope on auto_flow to reinlab_app
 using (account_id=nullif(current_setting('app.account_id',true),'')::uuid)
 with check (account_id=nullif(current_setting('app.account_id',true),'')::uuid);
revoke all on auto_flow from public,reinlab_app;
grant select,insert on auto_flow to reinlab_app;
```

仅可变表授必要列 UPDATE，通知只可改 read_at，GC 仅可删无引用 CAS 元数据。跨账号唤醒仿 reinlab_research_due_accounts，SECURITY DEFINER 固定 search_path、撤销 public，仅返回有到期任务的账号 ID；再逐个 withAccount 认领，不扫描裸业务数据。SYS 的只读约束同时覆盖通用 dossier 改名、删除、归档、代理工具及所有流写入口，允许打开和个人视口。
## 9 · Batch 1 首档「航空运行与收益风控监测」

**数据交付是初始化的一部分。** 随模板提供有使用权的脱敏历史包，含原始航班计划、实绩、收益观测、当时可用基线、修订可见时间、事后核实依据、来源说明与摘要。真实来源优先取本机获授权运营导出。可以使用真实航班公开记录构建运行分支，收益须有真实销售/结算导出。不得拿 ADS-B 推算票款，不得编造日期、收益或把模型判断充作已核实标签。当前设计没有附带该数据包，实施需落实数据来源。缺包返回 AVIATION_HISTORY_REQUIRED 并指出缺列，允许导入，禁止写三条假通知或以随机数据通过验收。

1. ensure 唯一 slug=aviation-risk，创建档案、v1 候选与 bootstrap job。把历史包逐条校验后写 **auto_timeseries_record**，按当时可见时间分批调用正式引擎，生成真实 Run、manifest、sketch、trace、outcome。按包内独立证据匹配两个不同 Golden TP 和一个最近 FP，至少另有正常运行。事后标签只进 label，不能进入特征。初始化重试按包摘要、批次与 observationId 续跑，重复点击复用同档。
2. 首版按航班日期、航班号和航段构造 entityKey，metric 区分 depart_delay_min 和 net_rask_cny。运行分支用预计起飞减计划起飞的分钟数，对照同航段、同星期、同提前量过去 28 日可见中位数，score=延误分钟−基线，high ≥30、恢复 ≤15、nearMargin=5。收益分支按同航段、同舱位结构与售前天数比较净客运收入/可用座公里，基线须正，score=100×(1−实测/基线)，high ≥20%、恢复 ≤10、nearMargin=3。基线按日生成并版本化，至少 4 个可用历史点，不足显示 unknown。以上为产品默认参数，需用真实档案核验。
3. DAG 为 source_table → filter（校验、同观测去重）→ lookup_baseline → derive → rule_eval → alert_sink。两规则独立，观测每 5 分钟一次，2-of-3、连续两次恢复、冷却 30 分钟、60 分钟内 4 次转换抑制。历史包选择同规则 v1 确实触发的两次事后确认风险与一次事后确认误报，保留核实理由。历史 TP 静默归档，只将近期 FP 原通知作为一条未读风险，标「历史复盘」及真实发生时间。初始化先在事务外完成自回放，最终事务核验已存结果 PASS、三标签与通知数后开放档案。bootstrap 不污染 live 票窗。
4. **阈值验收算例，仅说明期望，禁止当历史数据入库。** 同一延误规则三段独立窗口的 score 分别为 [45,47,48]、[37,38,39]、[31,32,33]，前二为 Golden，末段 FP。中间有完整恢复。应用下列提案，预期 TP→TP 两次、FP→TN 一次。若阈值升至 40，第二例变 FN，后端拒发。真实包验收必须展示实算值及对应可行/阻断改参，不能硬编码计数。

```json
[{"op":"setParams","id":"delayRisk","kind":"rule_eval","changes":{"threshold":35}}]
```

### 外部脚本入口

`POST /v1/automation/flows/:dossierId/ingest` 接受 `{batchId:string,records:Observation[]}`，1–500 行。脚本首次生成 batchId 并复用作 Idempotency-Key。下列为接入形状和客户端调用片段，authFetch 须为已认证、同源并在内存带会话的客户端。真实执行读取运营数据，不把示例常量提交到线上。

```ts
type Observation = {sourceKey:string,revision:number,eventTime:T,entityKey:string,
  metric:'depart_delay_min'|'net_rask_cny',value:number,unit:'min'|'CNY/ASK',
  route:string,flightDate:string,flightNo:string,leadMinutes:number,
  cabinMix?:string,rawEvidence:string}
const response = await authFetch('/v1/automation/flows/'+encodeURIComponent(dossierId)+'/ingest',{
  method:'POST',headers:{'Content-Type':'application/json','X-ReinLab-CSRF':'1',
    'Idempotency-Key':batchId},body:JSON.stringify({batchId,records})})
if (!response.ok) throw new Error('ingest HTTP '+response.status)
const receipt = await response.json()
```

服务端写 available_at=接收时间，验证业务键、日期、单位、有限值、sourceKey 长度和 evidence 引用。dataset 由流决定。相同源键修订同内容跳过，异内容 409 整批回滚，更正须递增 revision。批内排序，新增观测与绑定 activeVersion 的任务同事务写入，源读取限本批新增观测及此前可见历史，冻结截止序号防后到批串入。仅新点投票，跨批保留状态。交付账号可用基线键与覆盖时段查询 `GET F/baselines?metric=&route=&at=` → {keys,asOf,value,unit,sampleCount,expiresAt}，无覆盖明确返回 null。脚本用有效基线的新实体推两个不同时间越界点，应得到第一点 PENDING、第二点新未读，重发不重复。收益与延误分支只消费自身 metric。

## 10 · Batch 2 活体脉络与调度

### SYS-000 · ReinLab 全平台脉络

首次进入 AUTO 调 system/ensure，按账号唯一 slug=sys-000 UPSERT，常驻置顶，不占用真实业务 UUID。只读图为观察投影，允许跨台回环，不走可执行 DAG 校验。每 5 秒拉过去 15 分钟变更，首次返回完整 graph={nodes:[{id,kind,title,dossierId?,bench?}],edges:[{id,from,to,kind}]} 与 live_sys_topology。cursor 绑定账号与窗口，按真实主键+内容摘要比较窗口快照，增量带 upserts/removedIds，游标过期 reset=true 全刷。不可用展示最后成功时间与断流，空窗显示零活动。

|真实关系|图与取证|
|---|---|
|dossier → run → swarm_run|同账号 dossier.id=run.dossier_id，swarm_run.run_id=run.id 且档案相符，显示实际状态与运行数。|
|delegation|from_dossier/from_run 到 to_dossier/to_run，一次委派一条包，目标未落地时标等待，禁止凭标题推断关系。|
|research_case|dossier_id、canonical_id、upstream_dossier_id 显示来源与归并，链接到实际可打开根档。|
|event|按 run_id、seq、action 追到所属 run，按动作汇总吞吐，不以时间近似建立因果。|

Packet={id,kind,at,sourceTable,sourceKey,action,state?,dossierId,bench,runId?,summary,href?}。只投影许可字段，默认不传完整 payload、request 或聊天。分组边可展开真实包，按 bench、真实 dossierId 构造 `/?preview=workbench&studio=<bench>&dossier=<id>`；源删除、未授权或不支持则禁跳。SYS 自身读取不生成被观察流量。

### 真实公开流

连接器使用固定 HTTPS 主机、限制重定向、8 秒单请求超时、单响应 4 MiB、尊重 Retry-After 与来源限额，网络在事务外。保留 fetchedAt、sourceAt、状态码、延迟、覆盖与失败原因。429/超时/格式错误不得变成零航班或热度暴跌，显示 stale/partial/failed，缺源相关指标暂停告警。原文入 manifest，回放禁止联网。

- **空域实时雷达态势流**。按 [OpenSky REST 文档](https://openskynetwork.github.io/opensky-api/rest.html) 请求 `https://opensky-network.org/api/states/all`，固定小区域 lamin/lomin/lamax/lomax。解析 time 与 states 中 icao24、位置时刻、经纬、on_ground、速度、航向、vertical_rate、geo_altitude。按飞机和位置时间去重，过旧/缺定位剔除并计数。区域内 distinct_count 为密度计数，另除面积得到每千平方公里架次。急降候选按连续两点垂直速度 ≤−10 m/s 且高度同步下降；盘旋候选按 10 分钟至少 6 点、航向差归一到 [−180,180)、同向累计 ≥300° 且位移 <10 km。间隔 >120 秒断轨，采样不足只报未知。轨迹计算用注册纯 TS 连接器标准化函数，产生步骤与父引用，阈值走 rule_eval。默认按可用配额限频，低频不强求轨迹结论。仅作观察提示，不用于飞行决策。
- **AI 前沿情报与舆情波动流**。按 [HN API](https://github.com/HackerNews/API) 获取 `/v0/newstories.json` 前 20 条并限并发 2 读取 item；按 [arXiv API](https://info.arxiv.org/help/api/user-manual.html) 在 `https://export.arxiv.org/api/query` 拉 cs.AI、cs.LG 最近提交，串行间隔至少 3 秒。各自标准化为 source、sourceKey、event_time、topic、canonicalUrl、metric、raw_evidence，保留来源链接和标题。按规范 URL 或论文 ID 去重，同键不同证据亮冲突灯。按 topic 做 1 小时窗口，15 分钟步长，原始帖多对一亮粒度黄灯。挂 pre_aggregate 后下一次可取聚合前原帖，若需去重前版本再挂 rejected_rows。热度取同口径窗口新帖数对过去 24 个完整小时均值的 z 分，≥3 且至少 5 帖才提示；零方差或暖机不足显示未知。HN 投票另列趋势，不把投票与论文数相加。窗口用当时已抓取集合，标采样覆盖。

### 调度与自愈

control 启动立即扫描，之后每 15 秒扫 due；UTC 五段 cron，最小 1 分钟，调度频率受来源配额进一步约束。发布时同步 schedule，停用清 next_at。账号事务 SELECT FOR UPDATE SKIP LOCKED，唯一 (d,slot) 入队，锁流保证任一正式执行串行，同流已有活动则合并到最新待跑 slot，记录 skipped。重启只补最近一次过期槽，不洪泛。租约 90 秒、每 20 秒续约，接管 generation+1，旧代无法提交。冻结后重试沿用原 manifest，同一 runId 与通知唯一键。未冻结且时点已过不得假称历史采集，标记 gap 与实际采集时间。可重试错误按 30/120/600 秒退避，耗尽失败，下一正常周期可恢复。关闭停止认领并释放或等待租约失效。

## 11 · 交付顺序与验收

### Batch 1 · 内核、语义缩放、航空闭环

- [ ] contracts 导出、指定迁移、account RLS、幂等与任务恢复。双账号互不可见，重发同键返回同 run，异载冲突，外部请求期间无持有的账户事务。
- [ ] 从空档对话建流，非法坐标/整图/环拒绝，改参和挂管前后未受影响节点与视口不动。旧五面替换，AUTO 进入 LIVE_BENCHES。滚轮三层、单钉、dry_run、historical_run、replay_diff 共用画布。
- [ ] 纯 TS 全算子与真实无网 runLabExec 可跑，错误可定位，A/B 反查与溢出可见，C 全量且每条 <2048 字节，CAS 去重、校验、过期和 pin 可验证。五类哨兵、忽略失效、旁路读回和旁路失败不挡报警。
- [ ] 一键安装有确切来源的航空历史，两个 Golden TP、一条近期 FP 未读及正常历史均能追到实际执行。脚本推新点可触发独立预警，重复、迟滞、冷却、抖动与偏离翻倍符合 FSM。
- [ ] 站内信角标、标读、审批互不干扰。深链固定旧版本、红灯实体和 L2。免费 Magpie 证据包 <2500 token，工具实跑，离线重放无外读。保 TP 改参能发布，漏一个 TP、缺清单、并发改稿均无法绕过服务端门禁。
- [ ] DSH 随实现给出本机迁移、启动、初始化、已认证脚本推送命令及相关测试结果。无真实包、Docker 或 Magpie 时对应项明确未通过。

### Batch 2 · SYS-000、公开源、常驻 Cron

- [ ] 两账号分别首次进入仅生成各自一个 SYS-000，刷新不重复；真实跨台委派与事件可看包、跳源，通用写路由同样拒绝修改。第四种 overlay 可见实时增量。
- [ ] OpenSky、HN、arXiv 各至少一次真实成功读取并可离线复现，断源与限流透明。雷达标明轨迹覆盖，情报聚合黄灯可挂管取回真实原帖。
- [ ] control 重启自动续跑，双 worker 同槽只执行一次有效提交，租约过期接管不重复报警，漏采与跳槽可见，停用后不再入队。

