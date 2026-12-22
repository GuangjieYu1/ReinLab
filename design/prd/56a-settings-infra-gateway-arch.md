# 56a · 设置网关与主机依赖基线

交付边界是 control 进程、现有 PostgreSQL、一个主机路径配置文件。main.ts 构造服务并注入 app.ts，账户参数从请求或已验证 run claims 传到底层。依赖注册表只描述本机；网关配置、状态、用量按账户隔离。前端使用下述契约，样式与交互仍归前端负责人。

## 1 · 持久化

DSH 新建 `infra/supabase/migrations/202612210002_settings_gateway_infra.sql`，按现有迁移顺序执行：

```sql
begin;
alter table settings_provider
  add column source text not null default 'account'
    check (source in ('account','local_env','external_magpie')),
  add column enabled boolean not null default true,
  add column priority integer not null default 100 check(priority between 0 and 9999),
  add column fallback_provider_id text check(fallback_provider_id <> id
    and fallback_provider_id ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  add column quota_config jsonb not null default '{"probeKind":"none"}'
    check(jsonb_typeof(quota_config)='object');

create table provider_runtime_state (
  account_id uuid not null references account(id),
  provider_id text not null,
  quota jsonb, quota_at timestamptz,
  rate_limits jsonb, headers_at timestamptz,
  cooldown_until timestamptz,
  last_error text, error_at timestamptz,
  primary key(account_id,provider_id)
);
alter table provider_runtime_state enable row level security;
alter table provider_runtime_state force row level security;
create policy tenant_scope on provider_runtime_state
 using(account_id=current_setting('app.account_id',true)::uuid)
 with check(account_id=current_setting('app.account_id',true)::uuid);
grant select,insert,update,delete on provider_runtime_state to reinlab_app;
-- settings_provider 继承 202611150001 的 tenant_scope 和表级授权。
alter table usage_record alter column dossier_id drop not null;
create index usage_record_account_time on usage_record(account_id,recorded_at);
commit;
```

保留单一供应商主键。合成源首次修改时用实时描述补齐必填 label/api/base_url，models 写 []，无密钥；以后仅合并策略字段，列表只从实时发现构造合成源，SQL 的普通供应商查询加 source='account'。覆盖行离线仍保留且不可作为路由。创建供应商时避开保留 id magpie 和本机源 id；升级前已占用时优先保留原账户行并报告冲突，禁止覆盖其凭据。无跨表 provider FK，因为两个合成源默认没有数据库行；同账户串行校验备用目标存在及无环，删除账户源时同时清理入边、覆盖价格、状态和失效角色/默认引用。账户查询都走 withAccount。

## 2 · 网关边界

- settings/service.ts 保留 parseRef 首斜线切分、默认/角色读写和动态发现。ROLES 追加 curriculum/lecturer（课程主讲）、curriculum/examiner（课程考官）、engineering/assistant（工程助手），needsVision=false，原角色名原样返回。统一按 source 解析端点和鉴权。external_magpie 仅允许发现或显式配置的 loopback，直接请求 /v1/models 与 chat/completions，完全省略 Authorization；local_env 用内存配置，account 解密。testProvider 明确测指定模型，禁止回退；只有匹配供应商前缀才从测试输入剥离前缀。fetchProviderModels 同一凭据路径。patchProvider 对合成源只接受路由策略、额度及已发现型号价格，price=null 删除价格覆盖，其他字段修改报 400。disable 优先于显式地址和缓存。
- settings/gateway.ts 的 resolveRouteWithFallback(ctx, selection) 返回按次序的候选及实际 providerId/modelId/api/price。先用显式 ref、角色或默认决定首选，接着沿备用链，最后按 priority 升序、id 升序扫描启用池。备用优先同名模型，否则选列表中首个满足能力与本次协议的模型；未指定角色可随默认。跳过已访问、缺凭据、未发现、禁用、冷却、能力不匹配者。裸代理只能切换同协议、同工具/视觉能力路由。禁用 Magpie 或发现失败时，失效的旧默认也走这条路径。读取数据库快照恢复冷却。
- callGatewayChat(ctx,input) 的 ctx 含 account、bench/role、可空 dossier/run、purpose、预算守卫和 signal；input 含 messages、maxOutputTokens、可选 ref。返回 text、finishReason、实际 ref、可空 usage/cost。Chat、Responses、Messages 分别编码请求、提取 choices/message、output 文本块、content 文本块，保留调用方 JSON 校验。每次付费发送前按候选真实峰值价和输入/输出上界检查并预留预算，未知费率且无可信保守上界则拒绝。只在明确未执行的拒绝（如 429）或发送前连接失败时换下一条；最多一次额外上游请求。超时结果不明、已开始流式输出、用户取消均停止，未知费用按既有预算机制保留预估。
- research/magpie.ts 保留 JSON 修复、超时及 MagpieUnavailableError 接口，向 interview、master-compiler、auto-lab、research-case-api 传入绑定账户和档案的调用函数；替换 main.ts 自有直连实现。无可用模型交回原调用方确定性分支。显式本机 Magpie 是同一网关候选。curriculum/models.ts 的选型接到角色，保留 kernelHome 下会话 ledger 及 reserveForCall → settle/release；切换候选先重算并在会话锁内调整预留。预估费用只进入预算守卫，账本写真值。
- main.ts 将 resolveRunModel 已有的 run/role 选择交给同一候选解析器，在内核配置确定协议前选择。openai-proxy.ts、messages-proxy.ts 保留 run token、流式透传、spend guard；收到每个上游 Response 立即调用 recordRateLimitHeaders(ctx,provider,status,headers)，先于错误分支或读流。各代理仍是其请求唯一记账者；直接 chat 及供应商测试由 gateway 调 run/usage.ts 的 recordUsage。扩展 UsageRecord.dossier 可空及 purpose（provider_test、research_json、curriculum_chat）；代理记录实际 provider id，历史 provider 标签原样聚合。输入或输出缺失即 known=false；价格缺失且 tokens 完整则 known=true、cost=null。禁止跨供应商套用 main.ts 默认单价。
- recordRateLimitHeaders 仅解析 x-ratelimit-remaining-{requests,tokens}、x-ratelimit-reset-{requests,tokens}、retry-after；剩余取非负整数，reset 支持时长、epoch 或日期，无法解析为 null。429 用 Retry-After 秒/HTTP 日期，其次有效 reset，再次 60 秒；并发更新取最晚冷却。按账户+供应商 upsert，不同探针只改各自列，使用采样时间防止旧响应覆盖新结果；无相关头的正常响应不清空状态。错误只存固定代码。getGatewayStatus(account) 读快照、活动配置和窗口汇总，不触发余额探测。
- probeProviderQuota(account,id) 按配置调用固定供应商源站，凭据与对应源站匹配才可发，禁重定向、短超时。deepseek api.deepseek.com/user/balance 取 balance_infos[].currency/total_balance；openrouter openrouter.ai/api/v1/credits 取 data.total_credits-total_usage（USD）；moonshot api.moonshot.cn/v1/users/me/balance 取 data.available_balance（CNY）；siliconflow api.siliconflow.cn/v1/user/info 取 data.totalBalance（CNY）。数值字符串严格转有限数。external_magpie 只投影 ~/.config/magpie/quotas.json 中可识别的额度数字、单位、重置时间，未知格式返回 unknown；禁止回传文件、响应体、凭据。none/openai_usage 本期返回 unsupported。失败保留最近成功值与时间，另记本次失败。
- 用量 SQL 固定账户与同一 asOf；5h 为滚动时段，今日/月初取 Asia/Shanghai 自然边界。summary 的 24h/7d/30d 为滚动范围。按白名单列分组，bench 经 (account_id,dossier_id) LEFT JOIN dossier，空维度 key=null。COUNT(*)、COUNT(*) FILTER (WHERE NOT known OR cost_cny IS NULL)、SUM 各数值列；部分未知时展示已知小计及 unknownCalls，全空为 null，零次调用才可返回零。缓存读独立列，不重复加进输入。monthlyBudgetCny 等用于状态提示；单会话/操作硬预算继续由预留守卫执行。

## 3 · 契约

以下两个代码块分别是完整文件。index.ts 保留 settings 星导出并追加 export * from './infra'。响应金额为人民币（主动额度除外），时间统一 ISO UTC，字节和 token 为非负整数。

```ts
import { z } from "zod";
const text = z.string().trim().min(1);
const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
const modelId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/);
export const ProviderApi = z.enum(["anthropic-messages", "openai-responses", "openai-chat"]);
export const ModelEntry = z
  .object({
    id: modelId,
    name: text.max(120),
    contextWindow: z.number().int().positive().nullable(),
    vision: z.boolean(),
    reasoning: z.boolean(),
    price: z
      .object({ input: z.number().nonnegative(), output: z.number().nonnegative(), cacheRead: z.number().nonnegative().nullable() })
      .strict()
      .nullable(),
  })
  .strict();
const count = z.number().int().nonnegative();
const amount = z.number().finite().nonnegative();
const time = z.string().datetime();
export const QuotaConfig = z.object({
  probeKind:z.enum(["none","deepseek","openrouter","moonshot","siliconflow","openai_usage","external_magpie"]),
  monthlyBudgetCny:amount.nullable().optional(), dailyTokenLimit:count.nullable().optional(),
  rolling5hTokenLimit:count.nullable().optional()
}).strict();
const policy = { enabled:z.boolean(), priority:count.max(9999), fallbackProviderId:slug.nullable(), quotaConfig:QuotaConfig };
export const Provider = z
  .object({
    id: slug,
    label: text.max(80),
    api: ProviderApi,
    baseURL: z.string().url(),
    ...policy, source: z.enum(["local_env", "account","external_magpie"]),
    keyState: z.enum(["set", "missing"]),
    keyHint: z.string().max(8).nullable(),
    models: z.array(ModelEntry),
  })
  .strict();
export const ModelRef = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}\/[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/);
export const AssistantRole = z
  .object({
    bench: text.max(40),
    role: text.max(40),
    label: text.max(40),
    needsVision: z.boolean(),
    model: ModelRef.nullable(),
  })
  .strict();
export const ModelSettings = z
  .object({
    default: ModelRef,
    providers: z.array(Provider),
    roles: z.array(AssistantRole),
  })
  .strict();
const baseCreate = z
  .object({
    label: text.max(80),
    api: ProviderApi,
    baseURL: z.string().url(),
    apiKey: z.string().min(8).max(400).regex(/^[^\s]+$/),
    models: z.array(ModelEntry).min(1).max(200),
  })
  .strict();
export const ProviderCreate = baseCreate.merge(z.object(policy).partial()).strict();
export const ProviderPatch = ProviderCreate.partial().strict();
export const DefaultModelPut = z.object({ model: ModelRef }).strict();
export const RoleModelPut = z.object({ bench: text.max(40), role: text.max(40), model: ModelRef.nullable() }).strict();
export const ProviderTestResult = z
  .object({ ok: z.boolean(), ms: z.number().int().nonnegative(), model: modelId, error: z.string().max(400).optional() })
  .strict();
export const UsageTotals = z.object({
 totalCalls:count, unknownCalls:count, totalInputTokens:count.nullable(),
 totalOutputTokens:count.nullable(), totalCacheReadTokens:count.nullable(), totalCostCny:amount.nullable()
}).strict();
export const UsageQuery = z.object({range:z.enum(["24h","7d","30d","all"]).default("7d"),
 groupBy:z.enum(["provider","model","bench","purpose","dossier"]).default("provider")}).strict();
export const UsageSummary = UsageTotals.extend({asOf:time, rows:z.array(UsageTotals.extend({key:z.string().nullable(), label:z.string().nullable().optional()}))});
export const QuotaResult = z.object({status:z.enum(["ok","unknown","unsupported","failed"]),
 checkedAt:time, balances:z.array(z.object({unit:text,remaining:z.number().finite(),resetAt:time.nullable()}).strict())}).strict();
export const ProviderRuntime = z.object({id:slug,enabled:z.boolean(),quota:QuotaResult.nullable(),
 headersAt:time.nullable(),remainingRequests:count.nullable(),remainingTokens:count.nullable(),
 resetRequestsAt:time.nullable(),resetTokensAt:time.nullable(),cooldownUntil:time.nullable(),
 lastError:text.nullable(),errorAt:time.nullable(),
 windows:z.object({rolling5h:UsageTotals,day:UsageTotals,month:UsageTotals}).strict()}).strict();
export const GatewayStatus = z.object({asOf:time,providers:z.array(ProviderRuntime)}).strict();
export type ProviderApi = z.infer<typeof ProviderApi>;
export type ModelEntry = z.infer<typeof ModelEntry>;
export type QuotaConfig = z.infer<typeof QuotaConfig>;
export type Provider = z.infer<typeof Provider>;
export type ModelRef = z.infer<typeof ModelRef>;
export type AssistantRole = z.infer<typeof AssistantRole>;
export type ModelSettings = z.infer<typeof ModelSettings>;
export type ProviderCreate = z.infer<typeof ProviderCreate>;
export type ProviderPatch = z.infer<typeof ProviderPatch>;
export type DefaultModelPut = z.infer<typeof DefaultModelPut>;
export type RoleModelPut = z.infer<typeof RoleModelPut>;
export type ProviderTestResult = z.infer<typeof ProviderTestResult>;
export type UsageTotals = z.infer<typeof UsageTotals>;
export type UsageQuery = z.infer<typeof UsageQuery>;
export type UsageSummary = z.infer<typeof UsageSummary>;
export type QuotaResult = z.infer<typeof QuotaResult>;
export type ProviderRuntime = z.infer<typeof ProviderRuntime>;
export type GatewayStatus = z.infer<typeof GatewayStatus>;
```

```ts
import { z } from "zod";
const t=z.string().min(1), n=z.number().int().nonnegative(), at=z.string().datetime();
export const DepId=z.enum(["colima_docker","supabase","account_image","node","gateway","magpie_external","mcp_research",
 "openmaic","kimodo","mesh2motion","cv_venv","blender","chrome_cdp","ffmpeg","yt_dlp","gallery_dl","pdftotext"]);
export const DepAction=z.enum(["start","stop","restart","recheck","logs","rebuild"]);
export const DepConfig=z.object({path:t.max(4096).optional(),port:n.min(1).max(65535).optional(),enabled:z.boolean().optional()}).strict();
export const DepStatus=z.enum(["ready","degraded","stopped","missing","not_applicable","error"]);
export const BaselineEntry=z.object({id:DepId,repoUrl:z.string().url().nullable(),pinnedRef:t.nullable(),
 detectedVersion:t.nullable(),resolvedPath:t.nullable(),status:DepStatus,workbenches:z.array(t),smokeCheckHint:t}).strict();
export const InfraBaseline=z.object({schemaVersion:z.literal(1),generatedAt:at,dependencies:z.array(BaselineEntry)}).strict();
export const Dependency=BaselineEntry.extend({layer:z.enum(["core","gateway","oss_engines","sensing"]),
 checkedAt:at,bytes:n.nullable(),detail:t.nullable(),repairHint:t.nullable(),actions:z.array(DepAction),config:DepConfig});
export const Dependencies=z.object({dependencies:z.array(Dependency)}).strict();
export const ActionInput=z.object({action:DepAction}).strict();
export const InfraLogs=z.object({id:DepId,lines:z.array(z.string()).max(200)}).strict();
export const ActionResult=z.object({id:DepId,state:z.enum(["done","running"]),logs:InfraLogs.optional()}).strict();
export const IntegrationId=z.enum(["amap","ark","tos","hf","secrets","chrome_cdp","opencli","mcp_research"]);
export const Integration=z.object({id:IntegrationId,status:DepStatus,detail:t.nullable(),
 keys:z.array(z.object({name:t,configured:z.boolean(),hint:t.nullable()}).strict()),
 snippets:z.object({codex:t,claude:t,antigravity:t}).strict().optional()}).strict();
export const Integrations=z.object({items:z.array(Integration)}).strict();
export const StorageView=z.object({cwd:t,mode:z.enum(["local_mac","headless_server"]),dbPort:n,accountId:z.string().uuid(),
 directories:z.array(z.object({id:t,path:t,bytes:n.nullable(),cleanable:z.boolean()}).strict())}).strict();
export const CleanInput=z.object({kind:z.enum(["completed_temp","completed_preview"]),confirm:z.literal(true)}).strict();
export const CleanResult=z.object({files:n,bytes:n,skipped:n}).strict();
export type DepId = z.infer<typeof DepId>;
export type DepAction = z.infer<typeof DepAction>;
export type DepConfig = z.infer<typeof DepConfig>;
export type DepStatus = z.infer<typeof DepStatus>;
export type BaselineEntry = z.infer<typeof BaselineEntry>;
export type InfraBaseline = z.infer<typeof InfraBaseline>;
export type Dependency = z.infer<typeof Dependency>;
export type Dependencies = z.infer<typeof Dependencies>;
export type ActionInput = z.infer<typeof ActionInput>;
export type InfraLogs = z.infer<typeof InfraLogs>;
export type ActionResult = z.infer<typeof ActionResult>;
export type IntegrationId = z.infer<typeof IntegrationId>;
export type Integration = z.infer<typeof Integration>;
export type Integrations = z.infer<typeof Integrations>;
export type StorageView = z.infer<typeof StorageView>;
export type CleanInput = z.infer<typeof CleanInput>;
export type CleanResult = z.infer<typeof CleanResult>;
```

## 4 · 主机注册表与基线

infra/deps-config.ts 提供 readConfig、replaceConfig(id,input)、resolvePath(id)。文件形状为 {version:1, dependencies:Partial<Record<DepId,DepConfig>>}。PUT 全量替换该项，{} 清除覆盖。仅接受该组件声明支持的字段；路径须为绝对路径，禁止经 shell 展开。显式路径失效即报告 missing，便于修正；未配置时依次检查组件环境变量、REINLAB_VENDOR_ROOT（默认 ~/.local/share/reinlab/vendor）下约定子目录、旧位置/PATH。串行读改写、同目录独占临时文件 0600、rename 替换；格式损坏拒绝覆盖。脚本通过固定的 Node/tsx CLI 调同一解析器。路径更新清掉探针及资源缓存、重新绑定服务；运行中服务的路径/端口变更先要求 stop，避免状态与实际实例分离。

infra/registry.ts 用一张定义表提供以下 id、层、工作台、上游、期望版本来源、探针、动作。每项默认 recheck。PRD 逐项展开为 18 个名称，选择 Chrome/opencli 共用一条依赖基线，集成接口分别报告二者状态；ffmpeg/ffprobe 同属一个发行包。

|层|id|探针与额外动作|
|---|---|---|
|core|colima_docker|docker info；Mac 检查 reinlab profile，Linux 直接检查 Docker|
|core|supabase|本地实例 status，核对实际 API/DB 端口|
|core|account_image|复用 tooling/local/up.ts 的 reinlab.content 计算与 inspect；rebuild、logs|
|core|node|process.execPath/version，对照根 package.json 的 22.x|
|gateway|gateway|getGatewayStatus，按账户缓存|
|gateway|magpie_external|discoverMagpieProvider，禁用或无桌面为 not_applicable|
|gateway|mcp_research|检查 stdio 入口和专属账户文件是否存在，未初始化为 degraded|
|oss_engines|openmaic|openmaic.health() 加 PG16 pg_isready；start/stop/restart/logs|
|oss_engines|kimodo|kimodoRunner.status()，检查所需 GGUF，存在可信摘要时校验；stop 释放共享 runner|
|oss_engines|mesh2motion|本地 manifest、骨架与资产缓存，pin 取 MESH2MOTION_COMMIT|
|oss_engines|cv_venv|目标 Python 版本及 import cv2|
|oss_engines|blender|probeBlender(force)，读取引擎与 glTF 结果|
|sensing|chrome_cdp|detectLinkReaderStatus()，单独核对专属端口 /json/version 与 opencli doctor；start/stop/restart 仅操作专属 Chrome|
|sensing|ffmpeg|ffmpeg、ffprobe 两个版本，少一个即 degraded|
|sensing|yt_dlp|yt-dlp --version|
|sensing|gallery_dl|gallery-dl --version|
|sensing|pdftotext|pdftotext -v，兼容 stderr 输出|

列表有限并发、每项独立超时、同 key 探针合并、30s 缓存。force 绕过底层缓存；禁止一次读取导致下载、账号注册或模型调用。仅执行表内 execFile(executable, fixedArgs)；无图形设施时桌面动作为不可用，Linux 已配 CLI/服务继续探测。start/stop 以目标状态为准，端口占用须验证进程所属、可执行文件及 profile/cwd。OpenMAIC 先 PG 后 Next，停止顺序相反，仅停止自己管理的数据目录/实例，失败保留可重试状态。Chrome 脚本使用配置的 bin、专属 profile、loopback 调试地址。冲突返回 409。按组件串行动作；镜像构建异步单飞，列表及固定日志反映结果。日志只读指定组件文件的尾部，先过滤凭据与 URL 查询参数，再裁至 200 行/64 KiB。

baseline 只投影 BaselineEntry，按 id 排序，pinnedRef 取受控锁定版本/镜像摘要；缺基准填 null，检测到的 HEAD 只放 detectedVersion。repoUrl 使用注册表固定公开 URL，自研/无公开来源填 null。smokeCheckHint 是可读的健康端点或功能测试命令。外置消费者使用如下 JSON Schema（v1 不随实现详情变化）：

```json
{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","additionalProperties":false,
 "required":["schemaVersion","generatedAt","dependencies"],"properties":{"schemaVersion":{"const":1},
 "generatedAt":{"type":"string","format":"date-time"},"dependencies":{"type":"array","items":{"type":"object","additionalProperties":false,
 "required":["id","repoUrl","pinnedRef","detectedVersion","resolvedPath","status","workbenches","smokeCheckHint"],
 "properties":{"id":{"enum":["colima_docker","supabase","account_image","node","gateway","magpie_external","mcp_research","openmaic","kimodo","mesh2motion","cv_venv","blender","chrome_cdp","ffmpeg","yt_dlp","gallery_dl","pdftotext"]},
 "repoUrl":{"type":["string","null"],"format":"uri"},"pinnedRef":{"$ref":"#/$defs/text"},"detectedVersion":{"$ref":"#/$defs/text"},
 "resolvedPath":{"$ref":"#/$defs/text"},"status":{"enum":["ready","degraded","stopped","missing","not_applicable","error"]},
 "workbenches":{"type":"array","items":{"type":"string","minLength":1}},"smokeCheckHint":{"type":"string","minLength":1}}}}},
 "$defs":{"text":{"type":["string","null"],"minLength":1}}}
```

infra/storage.ts 从运行时配置定位 vendor 各子项、creative-vault、evidence、junk、chrome-profile、papers、state。lstat 扫描，不跟随链接，按设备/inode 去重；不可读或超时 bytes=null。clean 仅由服务器根据当前账户已结束任务和明确的临时文件登记枚举叶文件；根目录须是固定 temp/preview 子树，路径任一层为链接、任务仍被引用、所有权不清或位于 junk/素材/用户目录均跳过。取得任务锁后再核对目录、文件身份并 unlink；没有可确认对象返回零。请求不接收路径或通配符。

infra/integrations.ts 复用 local.env 解析器，白名单仅 AMAP_KEY、ARK_API_KEY、TOS_ACCESS_KEY、TOS_SECRET_KEY、TOS_BUCKET、TOS_REGION、HF_TOKEN、REINLAB_SECRETS_KEY。只返回状态和可选末四位（短值与主密钥不展示 hint）。高德固定 REST 地理编码查询校验业务 status；方舟固定区域 /api/v3/models 只读请求，区分认证失败、权限不足与网络失败。使用内存凭据，不记录请求 URL 或上游错误体。Chrome/opencli 共用注册表短缓存，detail 展示 Profile 和过滤后的 doctor 结果。MCP 用实际 Node 与 server.mjs 绝对路径，snippets 含 command、args；Claude/Antigravity 包装为 mcpServers 对象，Codex 提供同字段 JSON 描述及可复制的等价 TOML 配置段（Codex 原生格式）。专属账户文件只检查存在性。

## 5 · HTTP

app.ts 在现有 /v1/* 会话与写入同源 + X-ReinLab-CSRF 中间件之后注册。settings 按当前账户授权。infra 暴露主机级路径、进程和动作：若配置了 REINLAB_INFRA_ADMIN_ACCOUNT_ID，则仅允许该账户；未配置时，仅在本机回环开发模式（非 REINLAB_SERVER_MODE=1）下放行已登录本机账户，服务器模式未配置则一律 403 INFRA_ADMIN_REQUIRED；普通工作台账户仍可独立使用 settings。GET 无请求体、可重复；表内 POST/PUT 均用 mutate 和 Idempotency-Key（同请求返回原收据，异体 409）。主机动作与 SQL 收据不具备同一事务：重试按实际进程状态收敛，rebuild 使用同一在途任务，返回 202 后按列表/日志查看。通用错误沿用 ApiError：400 INVALID_INPUT/IDEMPOTENCY_KEY_REQUIRED、401 会话无效、403 权限或 CSRF、404 未知 id、409 冲突/动作不适用、503 服务不可用。已识别的探针失败返回带状态的结果。

|方法与路径（统一前缀 /v1）|输入|成功响应|
|---|---|---|
|GET /settings/models|—|200 ModelSettings，保留 default/providers/roles|
|GET /settings/gateway/status|—|200 GatewayStatus|
|POST /settings/providers/:id/quota|{}|200 QuotaResult|
|GET /settings/usage/summary|UsageQuery|200 UsageSummary|
|GET /infra/dependencies|可选 recheck=1 强制全部重检|200 Dependencies|
|PUT /infra/dependencies/:id/config|DepConfig|200 Dependency|
|POST /infra/dependencies/:id/action|ActionInput|200 ActionResult；构建 202|
|GET /infra/dependencies/:id/logs|lines 整数 1–200，默认 80|200 InfraLogs|
|GET /infra/baseline|—|200 InfraBaseline|
|GET /infra/integrations|—|200 Integrations|
|POST /infra/integrations/:id/test|{}，amap/ark 主动，chrome_cdp/opencli 重检|200 Integration，其他 id 不支持动作|
|GET /infra/storage|—|200 StorageView|
|POST /infra/storage/clean|CleanInput|200 CleanResult|

旧 settings-api.ts 创建、PATCH、DELETE、模型列表/添加、test、默认和角色路由保留原响应及幂等约定。策略写入和配置变更后立即失效缓存。前端源枚举同步加入 external_magpie，五区分别消费 settings/status、dependencies/baseline、integrations、usage/summary、storage；余额与清理只由显式动作触发。

## 6 · 停服收纳（手动操作规范）

1. 取当前解析的 OpenMAIC、kimodo.cpp 绝对位置、对应 commit 与工作树状态，包括未跟踪权重和本地补丁。标准目标分别是 vendor/OpenMAIC、vendor/kimodo.cpp；目标已占用且不是同一目录则停。确认没有课程生成/动作合成在途，停 Next 和专属 PG、释放 kimodo worker。PG 数据、课程、日志保留原 SUP；Linux 显式配置 PG16 bin 与 data 路径。
2. 对普通目录优先在同一文件系统 rename 整棵树；跨卷用 rsync -aH 保留隐藏文件、权限与链接，以 rsync -aHnc --delete --dry-run 核对一致后再切换。若是 Git linked worktree 用 git worktree move，由 Git 更新 gitdir；遇到不支持的跨卷 worktree 保留旧位置并报错。检查绝对 symlink、venv/build 路径仍可用。提交配置前保留旧路径映射；禁止覆盖现有目标和数据库初始化。
3. 更新 deps.json 后启动原 PG 和 Next，验证 :3000/api/reinlab/health、课程库可读及 kimodoRunner.status()、一次真实短动作。失败恢复路径配置并逆向 rename/重新指向旧树，再用原路径启动。跨卷源在核对与真实验收后才由操作者归档移出旧目录。
4. openmaic-up.sh 使用解析后的 app、PG16 与实际 SUP；kimodo.ts 的 defaultKimodoDir 走同一解析顺序，保留 REINLAB_KIMODO_BIN；mesh2motion.ts 优先调用者显式 cacheRoot，生产装配用 deps.json → REINLAB_MESH2MOTION_DIR → vendor/mesh2motion → 当前 vault cacheRoot。切换时清理内存 catalog。registry 的 path 与业务真正打开的目录须一致。

## 7 · DSH 实现顺序与验收

|批次|新增/修改文件（control 路径相对 services/control/src）|针对性验收|
|---|---|---|
|账户配置|上述 SQL；packages/contracts/src/{settings,infra,index}.ts；settings/service.ts、api/settings-api.ts|旧账户默认/角色、无 key 的 Magpie 列表与测通、合成源价格清除和策略持久化、跨账户同 id、离线恢复|
|路由与计量|新增 settings/gateway.ts；model/{openai-proxy,messages-proxy}.ts、run/usage.ts、research/{magpie,interview,master-compiler,auto-lab}.ts、api/research-case-api.ts、curriculum/models.ts、main.ts、api/app.ts|禁用 Magpie 的角色和默认路由；429 切换与冷却恢复；跨协议过滤；账本未知费用、空计数和上海月界；并发课程调用不超额、取消不退还未知消耗|
|主机|新增 infra/{deps-config,registry,storage,integrations}.ts、api/infra-api.ts；tooling/local/{up.ts,openmaic-up.sh,chrome-cdp.sh}；creative/{blender/probe,vault/kimodo,vault/mesh2motion}.ts、explore/link-reader.ts、curriculum/openmaic.ts、main.ts、api/app.ts|四层路径优先级、原子替换、17 个唯一基线 id、强制刷新、Linux 降级、动作重试、清理跳过链接/活动任务/junk|
|真实路径|依上述手动规范收纳；前端负责人在 src/components/settings/SettingsPanel.tsx 接契约|浏览器逐区操作；Mac 重启 OpenMAIC、启停专属 Chrome、查看日志和基线；设置 REINLAB_DISABLE_MAGPIE=1 重新启动后研究/课程用已配置的真实供应商，在既有预算内各调一次并核对账本|

功能测试就近补 settings/gateway.test.ts、infra/registry.test.ts、infra/storage.test.ts；预算回归并入现有课程测试。实现后执行：

```sh
pnpm --filter @reinlab/contracts build
pnpm exec vitest run services/control/src/settings/gateway.test.ts services/control/src/infra/registry.test.ts services/control/src/infra/storage.test.ts
pnpm local:up22
```

从已登录浏览器打开设置页核对上述真实路径；服务未配置、余额不支持或预算不足须展示具体状态。每批交付实际跑过的命令、结果和断点。
