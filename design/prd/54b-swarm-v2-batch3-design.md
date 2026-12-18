# 54b · Swarm v2 第三批施工设计

按 [54](54-swarm-v2-core.md) §4–9 和 [54a](54a-swarm-v2-bench-contracts.md) 实现。下文 C / T / M 分别指 `services/control/src/`、`services/control/test/`、`infra/supabase/migrations/`。只给 `driver_version >= 2 && contract.version === 2` 开新结算。**不改 `services/control/src/{explore,curriculum,creative}/`、业务表、前端或旧迁移**。三台只通过通用委托验收，节点 B 再切业务入口。

## 1. 公共类型与入参

`packages/contracts/src/swarm.ts` 只加类型。`Bench` 中 `"design"` 改为 `"creative"`，与 `index.ts` 的运行时 `Bench` 七值一致，沿用 `export type * from './swarm'`。`SwarmAssetKind` 追加 `"readable_webpage"`，内部 `PreflightKind` 仍额外接受 `"url"`。在 `SwarmContract.assetRequirements[number]` 合入以下可选字段。复用已有 `Cell / GapMatrix / Lane / ContractResult / SwarmSnapshot`。

```ts
export type AssetFilters = {
  maxCount?: number; minChars?: number; maxBytes?: number
  maxAspectRatio?: number; requireCaptions?: boolean; tag?: string
}
export type SourceTier = "official" | "ota_platform" | "user_experience" | "academic" | "unknown"
export type EvidencePackSidecar = {
  name: "toc" | "pages.jsonl" | "meta" | "tree" | "snippets" | "transcript" | "content.md" | "headings"
  sha256: string; bytes: number; mime: string; downloadUrl: string
}
export type EvidencePackItem = {
  itemId: string; evidenceId: string | null; docId: string | null; probeId: string | null
  targetId: string | null; requirementId: string | null; kind: SwarmAssetKind | "document" | "receipt"
  tag?: string; sha256: string; mime: string; bytes: number
  sourceUrl: string | null; finalUrl: string | null; landingUrl?: string
  fetchedAt: Iso; publishedAt?: Iso; sourceTier?: SourceTier
  measurements: Record<string, SwarmJson>; downloadUrl: string; sidecars?: EvidencePackSidecar[]
}
export type EvidencePackManifest = {
  schemaVersion: 1; runId: string; dossierId: string; version: number
  freezeSeq: number; createdAt: Iso; reportRef: string; items: EvidencePackItem[]
}
export type SwarmProgressEvent = Omit<SwarmEvent, "type" | "data"> & {
  type: "progress"
  data: { cursor: number; planVersion: number; phase: SwarmPhase; gapMatrix: GapMatrix; lanes: Lane[] }
}
```

- `SwarmEventType` 加 `"progress"`。`Cell` 追加 `zeroGainRounds?: number; searched?: {scope:string; from:Iso; to:Iso}`，v2 总给前者。`Evidence` 可加 `sourceTier?: SourceTier`，保留原 `sourceLevel/sourceCriterion`。只认有判据的分级，否则 unknown。`publishedAt` 指源发布时间，缺则省略。包内时间 UTC ISO，版本正安全整数，seq/bytes 非负安全整数，摘要为 64 位小写十六进制。`itemId = SHA256(canonicalContractJson([runId,targetId,requirementId,evidenceId,docId,probeId,kind,sha256]))`。三种引用至少一个非空，按 itemId 唯一排序，sidecar 名在条目内唯一。无公开 URL 的 POI 等填 null。宿主组包和读回均校验结构、引用、摘要和受控地址，损坏拒绝发布/读取。
- `C/swarm/contract.ts` 同改 `ASSET_KINDS`、`validateSwarmContract(raw: unknown): SwarmContract` 的逐项校验和末尾显式 map。用 `!== undefined` 保留 false，不把默认值写回契约。`contractRequestHash` 覆盖所有实传字段。沿用 `ApiFailure("CONTRACT_INVALID",422,message,{errors:[{path,message}]})`，路径相对 contract，例如 `assetRequirements[1].maxCount`、`targets[0].targetId`，一次报全。
- `minCount/minVerified` 仍为正安全整数，`maxCount` 同且 ≥ minCount，每格每要求限制交付数量。`tag` 为非空去首尾空白字符串，仅分类。网页 `minChars`、图片 `minWidth/minHeight/maxBytes` 为正安全整数，图片 `maxAspectRatio` 有限且 ≥1。视频 `requireCaptions` 为 boolean，`language` 非空且仅在要求字幕时合法。错种类参数、未知 kind 拒绝。目标和要求 ID 按库键限 1–200，拒首尾空格和目标保留键 `__global__`，保持现有集合唯一、维度子集、预算与本地 schema 白名单检查。`deliverySchema` 继续调用 `validateDeliverySchema` 编译。
- `C/api/delegation-api.ts` 的 Create.fromBench 从三值改用 `index.ts` 的 `Bench`，显式 v2 非法台名报 422 路径 `fromBench`。保留来源档案账户、bench 匹配及同键异载荷 409。`composeDelegationPrompt` 仅对无契约旧 exploration 拼轻量路线；v2 Lead 取原契约（含 context、materials 版本、schema、预算）。discovery 即使传了主题 targets 也只建全局格。

## 2. 感知与探针

`C/sensing/preflight.ts` 扩 `VALID_KINDS/runValidator/fallbackReasonByKind`，规则升 `preflight-v2`。沿用 `runPreflight(input: PreflightRequest, deps: PreflightDeps): Promise<PreflightResult>`，新增如下签名。

```ts
type Requirement = SwarmContract["assetRequirements"][number]
type ProbeFilters = AssetFilters & Pick<Requirement, "minWidth" | "minHeight" | "language">
type ProbeFiles = { primary: StoredAsset; sidecars: Partial<Record<EvidencePackSidecar["name"], StoredAsset>> }
function resolveProbe(contract: SwarmContract, task: SwarmTask | null, input: ProbeAssetInput): ProbeAssetInput
function validateReadableWebpage(input: PreflightRequest, deps: PreflightDeps): Promise<PreflightOutcome>
function saveProbeFiles(deps: PreflightDeps, input: PreflightRequest,
  primary: StoredAsset, parts: Partial<Record<EvidencePackSidecar["name"], Buffer>>): Promise<ProbeFiles>
```

1. `ProbeAssetInput/PreflightRequest` 交叉 `ProbeFilters`。`bus.ts` 在 `probeAsset` 入口按鉴权上下文载入本 run 契约与 task，调用 `resolveProbe`。核 targetKey、requirementId、kind、dimensionId 与任务一致，discovery 用 `GLOBAL_TARGET_KEY`，无歧义才可补唯一要求。显传冲突返回 422 字段路径，禁止降标、传规则版本或注入 bytes/storageKey。无要求的自由探测不计达标，禁用字幕只认契约显式 false。父回执、候选 URL、docId 要同账户、run、可见路线、精确路径和查询，独立期不跨路线授权。
2. 现有 `preflightNeedsNetwork(docId)` 会判本地，`acquireBytes` 未命中仍可能联网。将实际公网取字节统一经 `PreflightDeps.beforeRead?: (url:string, parentReceiptId:string|null)=>Promise<void>`，由 bus 注入，在首读、深链和重定向每次发出前调用，替换原 probe 入口预扣，避免双扣。`fetchPublicBytes` 的循环逐跳调用，缺 guard 禁止追跳。每跳校验公开 HTTP(S)、DNS/目标地址、大小和超时，复查软水位、allowNetwork、费用和目标域 `reserveDomain`。域配额按 account/run/domain 在 run 锁下用 `swarm_receipt(op='domain_read',details={domain,bucket})` 计次并占位，同域其他新读共享此账，保留现有基础/Verifier/有来源深链额度，内存 Map 只作提示。CAS 命中无公网。软刹车/域满返回原 guard 和原因，不计未找到。
3. `documents.ts` 复用 `storeDocument/storeDocumentAsset`，先写并核对 CAS，再存 `swarm_probe.measurements.files: ProbeFiles`，JSON 用 UTF-8，派生件按名指定 MIME，文件写入失败 `storage_failed`，禁止 `storeAssetSafe` 吞错后通过。工具返回脱敏的 `PreflightResult` 和 guard，保留 fieldPath、reasonCode、observed、candidates，去内部键、签名参数和凭据。失败同样留回执。以当前成员/任务、父观测、候选、目标、要求、规则摘要生成稳定 `call_key`，相同观察复用 receipt/probe（将 runPreflight 的冲突更新改为读原行），新观察另起回执。

| 种类 | 必须实现的判定与落盘 |
|---|---|
| readable_webpage | `links.ts` 透传真实 status/chain、登录/付费/挑战标记、来源日期。禁止沿用 `readLink` 合成的 200 证明可达，未知需受控实读。401/登录墙 `login_required`，402/付费墙 `paywall`，验证码/挑战 `captcha_blocked`，其余非 200 或非正文响应 `unreachable`。先提候选再去脚本、导航、广告、页脚，纯索引/聚合 `hub_only`。去链接目标与 Markdown 标记后正文非空白 Unicode 码点数 ≥ `minChars ?? 400`，否则 `content_too_short`。清洗后 LF 正文作主件兼 `content.md`，`headings` 为 `{id,title,level,line,charOffset}[]`。扩 TocItem，按最终 Markdown 标题行首算 0 基 JS UTF-16 偏移，line 从 1 起，重复标题按行区分，无标题用空数组。 |
| direct_pdf | `validateDirectPdf` 优先本地原字节。非 PDF 且为公开 HTML 时用 `extractHtmlCandidates(html,finalUrl)`，按文档序选首个公开、去重、非自身且 pathname 匹配 `/\.pdf$/i` 的链接，保留 query；存着陆文档与候选回执，子读挂 parent_id，最多追一个候选一次，不递归。记录 sourceUrl、landingUrl（着陆终点）、PDF finalUrl 和两段 chain。无候选或再次 HTML 回 `html_instead_of_pdf` 并列候选。核 `%PDF-`、页数正、真实逐页提取、至少一页非空，否则 `unreadable_pdf/no_text_layer`。多页禁止把 JS fallback 全文当第一页。主件原 PDF，`toc` 为 `{id,title,page}[]`，无书签用页索引；`pages.jsonl` 逐页 `{page,text}` 含空页，页码从 1 起。 |
| high_res_image | 取实际原图，`min(IMAGE_LIMIT,maxBytes ?? IMAGE_LIMIT)` 同限流与 CAS，超限 `file_too_large`。保留 sharp metadata + 实解，失败 `decode_failed`。按 format/文件头映射真实 MIME，原字节留 hash/bytes，不按 URL 后缀。按 EXIF 方向取宽高，未设 minWidth 时长边 ≥800，否则宽 ≥ minWidth，另验 minHeight，失败 `resolution_too_low`。长/短 > maxAspectRatio 回 `aspect_ratio_exceeded`。`links → bus.readLink → Candidate/receipt → measurements` 传 `pageUrl/pageTitle/author/platform`，缺项 null；图的 finalUrl 不能写成来源帖 URL。 |
| geo_point | `geo.ts` 的 SensedPlaceHit、bus（含缓存回执）、`normalizePoi/validateGeoPoint` 同给 `{provider,poiId,name,district,queriedAt,rawDatum:"GCJ-02"\|"WGS84",rawCoords:[lng,lat],wgs84:[lng,lat],precision:"spot"\|"poi"\|"area"}`，保留 rawAt/rawCrs/at。高德用原 rawAt 与已换算 hit.at，不二次偏移或反推原值；按 provider 明示站位/普通 POI/行政区或粗中心分级，不能证明点精度用 area。缓存键含 targetKey。只认本目标 sense_geo_places 成功回执，缺原值/poiId 回 `missing_geo_receipt`，多义未选 `ambiguous_place`，越界或自报不符 `coordinate_mismatch`。主件为该 POI JSON。 |
| captioned_video | 先校验公开视频页、平台、准确 videoId、标题与可播放元数据，失效/错 ID 回 `video_unreachable`。主件兼 `meta` 只存白名单元数据。false 在选轨前返回，timecodeChecked=false，无 transcript。默认取匹配语言的非空时间码轨，否则 `language_mismatch/captions_missing`，`transcript` 存完整 `{start,end,text}[]`（秒），不能用现有 200 条样本替代。只读元数据和字幕，不取原视频流、不抽帧。 |
| git_repo | 保留规范仓、默认分支和 commit 校验，主件兼 `meta` 含 license（未知 null），`tree` 存过滤构建物和 lockfile 后的源码树，`snippets` 存固定 commit 的 `{path,startLine,endLine,text}[]`，按需受控读取，空壳 `no_source_tree`。 |

## 3. 迁移 3

按指定名 `M/202612160003_swarm_delivery.sql`。实库 `202612160002` 是 `swarm_driver_accounts`，`202612160003_swarm_sensing.sql` 已存在。`C/db/migrate.ts` 按完整文件名排序、记账和核 SHA；空库 delivery 排在 sensing 前，故 SQL 仅依赖已建 swarm_run 等基础表，不引用 sensing 表。若部署端按数字前缀唯一，落库前将**新增文件**顺延为 `202612160004_swarm_delivery.sql`，同一环境只用一个文件名。

```sql
create table if not exists swarm_round_gap (
  account_id uuid not null,
  run_id uuid not null,
  plan_version integer not null check (plan_version >= 1),
  round integer not null check (round >= 1),
  seq bigint not null check (seq >= 0),
  matrix jsonb not null check (jsonb_typeof(matrix) = 'object'),
  lanes jsonb not null check (jsonb_typeof(lanes) = 'array'),
  stats jsonb not null check (jsonb_typeof(stats) = 'object'),
  created_at timestamptz not null default now(),
  primary key (account_id,run_id,plan_version,round),
  foreign key (account_id,run_id) references swarm_run(account_id,run_id),
  check (matrix @> jsonb_build_object('round',round,'seq',seq))
);
alter table swarm_round_gap enable row level security;
alter table swarm_round_gap force row level security;
drop policy if exists tenant_scope on swarm_round_gap;
create policy tenant_scope on swarm_round_gap to reinlab_app
  using (account_id = nullif(current_setting('app.account_id', true), '')::uuid)
  with check (account_id = nullif(current_setting('app.account_id', true), '')::uuid);
grant select, insert, update on swarm_round_gap to reinlab_app;
revoke delete, truncate on swarm_round_gap from reinlab_app;

create table if not exists swarm_delivery (
  account_id uuid not null,
  run_id uuid not null,
  version integer not null check (version >= 1),
  freeze_seq bigint not null check (freeze_seq >= 0),
  report jsonb not null check (jsonb_typeof(report) = 'object'),
  contract_result jsonb not null check (jsonb_typeof(contract_result) = 'object'),
  content_hash text not null check (content_hash ~ '^[0-9a-f]{64}$'),
  frozen jsonb not null check (jsonb_typeof(frozen) = 'object'),
  pack_key text not null,
  junk_key text not null,
  archive_state text not null default 'pending'
    check (archive_state in ('pending','published','failed')),
  created_at timestamptz not null default now(),
  published_at timestamptz,
  primary key (account_id,run_id,version),
  unique (account_id,run_id,freeze_seq),
  foreign key (account_id,run_id) references swarm_run(account_id,run_id),
  check (report @> jsonb_build_object('version',version)),
  check (contract_result @> jsonb_build_object('runId',run_id::text,'version',version)),
  check (pack_key ~ '^research/RSCH-[0-9a-f-]{36}/[0-9a-f-]{36}/v[1-9][0-9]*$'),
  check (junk_key ~ '^junk/RSCH-[0-9a-f-]{36}/[0-9a-f-]{36}$'),
  check ((archive_state='published') = (published_at is not null))
);
alter table swarm_delivery enable row level security;
alter table swarm_delivery force row level security;
drop policy if exists tenant_scope on swarm_delivery;
create policy tenant_scope on swarm_delivery to reinlab_app
  using (account_id = nullif(current_setting('app.account_id', true), '')::uuid)
  with check (account_id = nullif(current_setting('app.account_id', true), '')::uuid);
grant select, insert, update on swarm_delivery to reinlab_app;
revoke delete, truncate on swarm_delivery from reinlab_app;
create index if not exists swarm_delivery_pending_idx
  on swarm_delivery(account_id,archive_state,created_at) where archive_state <> 'published';
alter table swarm_run add column if not exists progress_seq bigint check (progress_seq >= 0);
alter table swarm_run add column if not exists delivery_draft jsonb;

-- 终态 run 的 publish 已 failed 时，现有扫描两支都找不到它。
create or replace function public.reinlab_swarm_active_accounts()
returns table(account_id uuid)
language sql security definer set search_path = pg_catalog, public
as $accounts$
  select r.account_id from public.swarm_run r
   where r.driver_version >= 2
     and r.state not in ('done','partial','unresolved','cancelled','failed')
  union select a.account_id from public.swarm_action a where a.state in ('pending','leased')
  union select d.account_id from public.swarm_delivery d where d.archive_state <> 'published'
$accounts$;
revoke all on function public.reinlab_swarm_active_accounts() from public, reinlab_app;
grant execute on function public.reinlab_swarm_active_accounts() to reinlab_app;
```

`swarm_event.type` 已是无枚举约束的 text，直接写 progress，source='control'。`projected_seq` 只记源 `event.seq`，`progress_seq` 只指最新语义进度事件；轮 seq 与 freeze_seq 取同 run 当时 `coalesce(max(swarm_event.seq),0)`。业务读写走 withAccount / withAccountSnapshot，所有 join 都带 account_id、run_id。

## 4. 完整轮、矩阵和 lanes

`C/swarm/coverage.ts` 保留 buildCoverage/coverageGaps 广度提示，v2 关闭 nudgeCoverage 强制唤醒。下列签名中 `Client = pg.PoolClient`。写调用方先锁 swarm_run 行，所有提交、审阅、观测落库、投影、决策和冻结遵循同一锁序。

```ts
type RunKey = {account:string; runId:string}
type Cut = RunKey & {planVersion:number; round:number; seq:number}
type RoundStats = {turnId:string; firstSeen:string[]; cells:{
  targetId:string|null; dimensionId:string; complete:boolean; firstSeen:string[]
  zeroGainRounds:number; receiptIds:string[]
}[]}
type Projection = {gapMatrix:GapMatrix; lanes:Lane[]}
function computeProjection(client:Client, cut:Cut, closingTurnId?:string):
  Promise<Projection & {stats:RoundStats|null; canAnswer:boolean}>
function closeRound(client:Client, cut:Cut, turnId:string):Promise<(Projection & {canAnswer:boolean}) | null>
function projectLanes(fold:FoldState, plan:SwarmPlan, matrix:GapMatrix, phase:SwarmPhase,
  byRoute:ReadonlyMap<string,GapMatrix>):Lane[]
function emitProgress(client:Client, ctx:FoldContext, phase:SwarmPhase, view:Projection):Promise<number|null>
```

**轮边界。** `kernel/service.ts` 的 dsh_turn INSERT 加 `returning id`，onState 只更新当前 account/run/id 且 running 的行。v2 在其结束事务入队 `kind='advance', key='turn-end:'+turnId, turn_id=turnId, payload={op:"turn_end",turnId,planVersion,round,stage}`（扩 enqueueAction 可选 turnId，派发时把 planVersion、round、stage 写进原动作 payload，stage 取 plan/research/cross/finish）。`executeDriverAction` 优先处理该子类型，取真实 dsh_turn.state/error_code，调用扩展的 `onTurnEnd(account:string,runId:string,state:"completed"|"failed"|"cancelled"|"cancel_unconfirmed",detail?:string,action?:SwarmAction):Promise<{continued:boolean}>`（从 action.payload.turnId 取同一 UUID，带入 generation）。v2 不再并发直调 onLeadTurnFailed 和延迟 onTurnEnd；旧 run 保持原回调。启动恢复先对账 dispatch_key、已结束 turn 和处理动作，禁止先补一个带时间戳的 advance。代次、租期、当前计划/轮、stage 不符均跳过。重复处理已消费 turn 不再进入下一阶段（在同事务写 payload.consumed=true）。

1. 在 run 锁内复用 `project` 的事务内逻辑，按每页 500 折完本次 DSH 截点，读 `loadFold` 并合并 taskMeta（只把 kind=member 当角色）。核对任务归属、交付和在途写入。只有研究轮正常 completed 且所属任务已交付或明确阻塞才关闭，启动澄清、重试中断、等待、暂停、收尾均不算轮；kernel 尚 live 或任务仍忙时，同键退回 pending 延后复查（不消耗重试），到硬限立即收尾，不让 executeClaimed 误记 done。单路失败可关轮，受影响格未完成。`registerMeta` 修正 v2 `round >= limit_rounds` 误挡最后一轮任务，按已关轮和阶段限新活，near_limit 保留审阅，finishing 禁新派工。
2. discovery 首两轮独立，长约第 2 轮冻结后才置 barrier_crossed_at，下一轮 cross。≤2 轮短约在最后独立交付后持久化屏障，入队唯一 `advance:cross:v{plan}:r{round}` 同轮挑战和核实，整轮只冻结一次，不加轮、不提前被 outOfRounds 截断。时间/钱硬限立即收尾。audit/supplement 起步 cross。`visibilityFor/queryResearch/contextPacket`、工具与文件读取以持久屏障裁剪，避免仅看 round。
3. `closeRound` 取 cut，计算再 `insert ... on conflict do nothing returning seq`，未插入返回 null。仅成功者在同一事务判断早停、软硬限和下次动作，最后推进 round/phase。迟交只改实时投影，绝不重写关闭行。相邻轮按 plan_version、round 取，换计划清连续计数，run 内已见指纹保留。实时计算只预览距上次关闭的差额，不增加连续次数；刚关闭该轮显示冻结的 newEvidence。

**逐格算法。**

- discovery 一行 targetId=null，其他模式按 targets 顺序 × requiredDimensions（缺省全部），按 ID 精确连接。task → submission → claim.target_id/dimension_ids 必须一致，缺值从唯一任务继承，越界 422。先按 claim.id 取最大版本，再关联同版 swarm_claim_evidence、review 与证据、probe、receipt。取全量，不能用 `latestClaims/loadReviews` 的 200 条展示上限。`putEvidence` v2 去重键补 docId、probeId、页定位，防止同 URL 异目标丢凭证。
- verified 为不同当前 claim.id 数。复用并抽出 `reviewClaim` 门禁给报告、矩阵和交付共用。要求 status=verified、verified_version=version、有理由通过的 Critic（refute/rejected 或既有 cleared 结果）、无未决挑战、独立 Verifier verify/verified，三人互异，角色有登记。核本成员会话成功原件读取回执与对应文档/页/定位或一手 provider 观察一致，搜索或 probe 本身无效。保持否定式 full、事实一手、推论前提和 validWindow 检查。改版失效，证伪不计。
- passed 只取同格当前未证伪 claim 所挂、目标和 requirement/kind/规则吻合、passed 且有完整 CAS 的探针；与 verified 分计。PDF/图/网页按原字节或正文 SHA，仓按规范 repo+commit，视频按平台+ID+轨道+语言（无字幕用 meta），地理按 provider+poiId 去重。按已核实优先、observed_at、probeId 稳定选前 maxCount，保留其余观察历史。失败按不同 probe.id 的 reason 累计 failedProbes。`reasons` 稳定去重，例如 `verified:0/1`、`asset:pdf:0/1`、失败码和冲突引用。
- state 优先级为有效双边争议 conflicting → verified ≥ required 且每项 passed ≥ required 的 met → 已接受穷尽声明 exhausted_not_found → open。未决挑战阻止相应主张计分，实证冲突保留双方。targetsExamined 数所有格均非 open 的行，targetsMet 数全 met 行，targetsTotal 为行数。维度及总达标率按 met 格/要求格，资产率 Σmin(passed,required)/Σrequired。独立来源按规范原件去重，有审阅判据的计 classifiedSources，其中直接测量、官方原文、原仓等一手关系计 primarySources，其余未判定计 unknownSources；不从 SourceTier 推断一手。比例空分母为 null。
- 边际按已接收的证据关系（含本轮后被改版的历史）取指纹。资产用上述标识；文本用 `SHA256([正文内容摘要或规范原始来源+源版本,规范页/节/行/时间段定位])`，同文转载按去噪正文及对应片段折叠，剔除 claim 文案、ID、访问时间。当前集合减去所有已关轮 firstSeen 并集，分别存全 run 与各格差集，`newEvidence` 取全局差集大小，不能把各格相加。重复查询、仅换说法、孤立 probe 不计。
- `bus.writeReceipt` 持久保留可信 planVersion/round/task_id/route_id、结果和 duplicate；插件给检索/探针传 task_id，缺失只按唯一活跃任务归属。complete 要有该格当轮真实非缓存成功检索（含成功空集）、所有关联检索任务完成并提交结果或负结果，且无未恢复 429、超时、额度拒绝、provider 错误或中断。`zeroGainRounds = complete && !cell.firstSeen.length ? prev+1 : 0`；仅关闭时算一次，不用 bus 的请求级 zeroGainStreak。
- Lead 可对 open 格提交 `{targetId,dimensionId,scope,from,to}`。锁内复核最近连续 ≥2 个完整零增益轮，范围非空，时间覆盖所引回执且不超本 run 观测期，仍无新增或待审材料，才持久化 searched 并重投影；新证据使声明失效。否则 409 `GAP_NOT_EXHAUSTED`。最后一轮可在 finishing 标记，冻结轮保持原样。`canAnswer = cells.length>0 && cells.every(met) && 双路径对所有计入核实的当前版本成立`。Lead 申请 answered 须重算通过，否则 409 `EARLY_STOP_BLOCKED` 带缺口。替换现有 `pending.length===0 && claims.length>0` 类判断。全格已判且余缺穷尽或确无可推进路线可走 all_blocked；预算耗尽走 limit，不自动宣告穷尽。

**分路与 SSE。** `project.ts` 按 `target:<id>` 汇总目标，discovery 按 `route:<id>` 汇总本路线任务和贡献格（用同一算法限该路线，审阅随 claim，不能复制全局达标数）。排序去重 routeIds/taskIds，met/total 按所属格。状态依次判全 met、剩余全穷尽、审查中 checking、研究中 working、失败/阻塞且无在办 blocked、否则 queued。latestReason 仅最近一行原因。任务、提交、审阅、探针完成、阶段和声明变化后锁内比较上一 progress 的规范 JSON，排除 cursor/seq、时间噪声和日志；相同不发。复用 emitSimple 的 returning seq 同事务回填 data.cursor 和 progress_seq。gapMatrix.seq 是输入截点，事件 seq 是续传游标。快照用同一只读事务取投影与 cursor，重连 `/stream?after=<cursor>`，按 seq 去重。

## 5. 结构化交付和单一结算入口

`C/swarm/delivery.ts` 管组装和校验，`blackboard.ts` 管证据、主张与签核。`service.ts` 将 `deliverContractResult` 的 501 改成仅存草稿，`executeDriverAction('publish')` 必须改调 §6，模型不能触发发布。

```ts
type Binding = ContractResult["bindings"][number]
type DraftBinding = Omit<Binding,"status"> & {
  from: "claim.text" | "evidence.quote" | "record" | "sourceUrl" | "finalUrl" | "landingUrl"
      | "wgs84" | "assetId" | "evidenceId" | "probeId" | "poiId" | "measurement"
  field?: string
}
type DeliveryDraft = {data:SwarmJson; bindings:DraftBinding[]}
type Exhaust = {targetId:string|null; dimensionId:string; scope:string; from:Iso; to:Iso}
type Candidate = {taskId:string; targetId:string|null; dimensionIds:string[]; text:string
  scope:string; conditions:string[]; validWindow:ValidWindow; evidenceIds:string[]
  locator:NonNullable<Evidence["locator"]>}
type FinishCause = "answered" | "limit" | "all_blocked" | "user_finished" | "user_wrote_disputes" | "error" | "cancelled"
function deliverContractResult(account:string, runId:string, input:unknown):
  Promise<{accepted:true; schemaErrors:string[]}>
function buildContractResult(client:Client, cut:Cut, version:number, contract:SwarmContract,
  draft:DeliveryDraft|null, matrix:GapMatrix, items:EvidencePackItem[]):Promise<ContractResult>
function backfillOnce(action:SwarmAction):Promise<{submissionIds:string[]; reason?:string}>
function settleAndFreeze(client:Client, key:RunKey, cause:FinishCause, action?:SwarmAction):
  Promise<{version:number; freezeSeq:number}|null>
```

**Lead 草稿。** run 锁内存 `delivery_draft={draft:DeliveryDraft|null,exhausted:Exhaust[],finish?:boolean}`，按字段合并。只在运行中或未封板的 finishing 受理。预校验和最终冻结用同一 buildContractResult，冻结时重验最新版本。拒绝非法绑定返回 422 `BINDING_INVALID`，例 `bindings[2].claimVersion`，保留上次合法草稿。schema 无解允许交缺口。

1. pointer 相对 data，按 RFC 6901 处理根 `""`、`~1/~0` 与数组十进制下标。只读自有属性，拒绝错误转义、危险原型键、越界、前导零、`-`、通配符、重复或互相覆盖的绑定。54a 的 `*` 必须展开成实际索引。取最近记录的 targetId 与格、任务、claim 比对，audit/supplement 不允许按次序或名称对齐，缺目标明确列 gaps。claimId 与 claimVersion 成对，必须当前版；evidenceIds 来自同版关联，probeIds 由这些证据追到同账户/run、目标和要求。纯资产观察可无 claim，但须有实际凭证且最多 insufficient_evidence。status 由宿主重算，冲突给 conflicting 并携双方引用，输出剥离 from/field。
2. 事实叶子必须绑定；同源 record 仅允许与宿主规范记录逐字段深等的子集，禁止用父指针为任意后代背书。text/quote 对应原值，measurement 的 field 仅取该种类已公开的测量字段，标量严格等值，数组/对象深等。建议、推论关联 basis=inference 的主张及前提。控制字段来自契约、宿主状态或 schema 枚举。逐层检查 URL（含正文链接）、坐标对及资产标识，即使已有 record 绑定也检查。唯一来源才允许用 null 占位投影，否则要求实际值与凭证完全相等。例如 `/materials/0/url ← finalUrl`（PDF 终点）、`/spots/0/geometry/coordinates ← wgs84`（整对）、`/materials/0/assetId ← itemId`（本包逻辑 ID）。`evidenceId` 仍是黑板 UUID。失败 probe 仅可证明失败原因，不产成功资产。不能把模型自填 source.ref、截断 URL 或手输坐标当凭证。
3. 对缺值或冻结时失效的绑定，只能移除可选项、填允许的 null/空集，重算数组指针，补 `gaps: Cell[]`（非 met 格及受损格副本附字段路径）。`validateDeliverySchema(contract.deliverySchema)(data)` 最后运行，禁止强转、补默认值或删未知键。仍失败则 `data:null`，`schemaErrors` 为排序去重的 `/路径 关键字 原因`（required 拼 missingProperty），只保留已核引用及原拟交付指针，前端不得在 null 上解引用。缺整份草稿同样显式报错。不得编值凑 schema；结构化失败不抹掉已核实研究结果。

**防空黑板。** 进入 finishing 即停止新任务/新公网，沿用收件箱或 finish 回合，最多 60 秒且不越总时钱。已接收调用登记到 run 下的回执，结束/超时清点，未排空不冻结；过期未决调用标中断，封板后拒迟写，重复 submissionId 可读首结果。仅 cancel 或逾期才停残余 kernel。排空后无带凭证的可用主张或有效负结果时执行以下一次流程。

- 排唯一 `kind='finish',key='backfill:v2',payload={op:"backfill"}`，先判该子类型再走普通 finish。输入只取本 run 的 narrative、onTurnOutput、按 session/task 归属的 assistant/message 文本和已存凭证目录。无 evidence 行时先把可见 doc/probe 按真实定位经同一质检物化成 Evidence，抽取只能选择目录 ID。`main.ts` 给 SwarmDeps 注入 `extractCandidates?: (input:{text:string; evidence:Evidence[]; signal:AbortSignal})=>Promise<{json:unknown; usage?:{inputTokens:number;outputTokens:number}}>` 和现有 swarmSpendGuard，凭据仅从 local.env 进入宿主内存。无工具单次模型调用，按最大输入输出峰价 reserve，requestKey=backfill:v2，实耗 settle，未知保守占用；不再从代理扣第二次。
- 锁内复核代次并原子置 payload.started，提交后才出网。重领见 started 只复用已存候选或走本地兜底，不再发请求。Ajv 严格 `{candidates:Candidate[]}`，逐层禁止额外字段，1–20 条，ID、文本、scope、定位非空，复用 readClaim/validWindow。按 `backfill:<规范候选摘要>` 经 `findSubmission → validateSubmitEvidence → putEvidence/putClaim → recordSubmission` 及相同事件路径提交，来源记 backfill，继承真实任务作者与可见性。补强现有仅查 probe 存在的分支，核 passed、同目标要求、原件与 locator，缺 sensingBus 时只允许宿主本地凭证复核，不得跳过。抽取不改已有版本、不自审、不循环修 JSON。backfill 完成后同事务排本地结算动作 `finish:freeze`，timeout 竞争时走同一锁和幂等键。
- 无文本、无预算/定价、402、取消、失败、超时或无合格候选时，按目标、要求和资产指纹稳定排序，只用已通过且 CAS 完整的资产生成 `basis:"observation"` 的“已观察到此资产”及真实页/节/时间或 POI 定位，稳定 submissionId 去重。无资产给空集和具体原因。已有独立审阅可在窗口内完成，未双签保持 insufficient，绝不代签。超时/硬限直接本地结算，不等待新的付费动作。

**终态事务。** v2 的 onTurnEnd、settleFinishing、finish-timeout、cancelRun、致命失败、分歧卡决定及直接写终态的分支只进 `settleAndFreeze`；取消未完成动作限定种类，保留 publish 和当前执行动作。封板后先在事务外校验文件、生成只读清单，锁内复核写入已封、输入截点未变再冻结。持锁重读并核 generation，人工未裁决可停 awaiting_review 返回 null，autonomous 不等待。按以下优先级一次决定。

| 条件 | run.state / endReason |
|---|---|
| 明确取消、致命运行错误（含 402） | cancelled/cancelled、failed/error，保留已有材料 |
| 人工提前结束或决定带分歧出稿 | partial/user_finished 或 partial/user_wrote_disputes |
| 最终复算 canAnswer，含刚好到限 | done/answered |
| 无可交付结论且全部穷尽 | unresolved/all_blocked |
| 其余未达标或冲突 | partial/limit 或 partial/all_blocked，按实际触发；不得 partial/answered |

复用 finalizeRunState、settleTerminal 收名册任务路线，但移出其中重复 emitReport。按真实决定调用 buildReport（传 narrative、runState、limits、used），done 强制 final，有条件/广度提示不降级；answer 仅取当前双签，冲突与未核实分区保留。冻结矩阵、引用闭包和校验结果，最后取 freeze_seq。`content_hash` 对规范化报告（含 narrative、answer）、data、gaps、bindings、schemaErrors、主张版本、审阅 ID、条目摘要计算，剔除生成时间、游标、版本号和派生地址。已终态或相同 freeze_seq/最近内容相同直接复用原行。否则锁内分配 `max(已有 delivery.version,委托 result_version,0)+1`，与 planVersion 无关。写 pending 行、终态事件和唯一 `publish:<freezeSeq>` 动作同事务提交。冻结后数据不变，发布成功前不更新外部版本、卡或 pack 引用。

## 6. 三层归档和读取

`C/swarm/archive.ts` 由 main.ts 注入与 configureDocumentStore 相同的 kernelHome、db；api/app.ts 使用同一 SwarmService、SwarmDriver。服务端接口如下。

```ts
type PackKey = RunKey & {version:number}
type JunkEntry = {runId:string} & {archivedAt:Iso; sourceRoot:"active"|"team"|"transcript"
  originalKey:string; archiveKey:string; sha256:string; bytes:number
  reason:"unreferenced"|"falsified"|"temporary"|"shared"}
type Frozen = Projection & {manifest:EvidencePackManifest; claims:{id:string;version:number}[]
  reviewIds:string[]; objects:{originalKey:string;sha256:string;bytes:number;selected:boolean}[]
  junk:JunkEntry[]}
function publishArchive(action:SwarmAction):Promise<void>
function readManifest(key:PackKey):Promise<EvidencePackManifest>
function openPackItem(key:PackKey, itemId:string, sidecar?:EvidencePackSidecar["name"]):
  Promise<{body:ReadableStream<Uint8Array>; mime:string; bytes:number; sha256:string}>
```

**文件边界。** 根 `<kernelHome>/swarm-data/<accountUUID>/` 独立于 accounts/ 和 dsh-home/，永不加入容器 mounts。以下键均相对此根。活动 CAS 沿用 `active/<runId>/{objects,assets}/sha256/<前两位>/<hash>.<ext>`。插件用已有 config.runId 将 filesTool 根改为 `<workspace>/team/<runId>/<member>/`，每次写新版本，登记相对键、摘要与字节数，旧文件仅导入可证实本 run 的部分。屏障后由宿主按 hostDirs.cwd 安全导入已登记普通文件；transcript 仅复制研究文本，严禁搬整个 team、session、token、配置或浏览器目录。

- 账户、dossier、run 从认证与库取，验证 UUID，`RSCH-` 拼完整 dossier UUID；版本只用正安全整数，哈希固定格式。每次读写重建期望键并与 DB 比对，不接受客户端路径。拒绝绝对路径、点段、空段、反斜线、NUL、编码穿越和符号链接。复用并补强 documents 的相对键检查，先验父级再逐级建目录；逐段 lstat、realpath 边界检查，叶文件 O_NOFOLLOW 打开，fstat 普通文件、导入拒多硬链，读同一 FD 校验身份与哈希。容器可写根先停写，父目录可能被替换时用固定目录句柄逐级无跟随打开，无法保证则拒导入。
- `swarm_delivery.frozen` 存 Frozen。选取报告、bindings、审阅引用的当前及明确引用的历史版本，闭包含冲突双方、失败判断、来源 receipt、重定向、原文、locator、原资产和 §2 派生件。仅文档用 document，只有判断凭证用 receipt（脱敏 JSON，measurements 标明通过与否），不可冒充通过资产。未引用、证伪草稿与临时件进 junk，同 hash 以引用优先。旧 probe 兼读 storageKey/treeSnapshot/snapshot，缺件据实降为观察或缺口，不重抓。
- 发布动作载荷 `{version,freezeSeq}`。校验租约代次，长复制续租。按冻结清单在目标卷同父临时目录流复制，按 hash 复用，核大小和 SHA，写 manifest 后 fsync 文件和目录，分别原子 rename 到 `research/RSCH-<dossierUUID>/<runId>/v<version>/` 与 `junk/RSCH-<dossierUUID>/<runId>/`。前者 `manifest.json` 为 EvidencePackManifest，文件 `blobs/<sha256>`；后者 `manifest.json = {runId,archivedAt,entries:JunkEntry[]}`，archiveKey 相对账户根，shared 指已发布对象。生成时间取冻结时刻，原路径和归档原因逐项可查。跨卷始终复制到目标卷再发布，绝不先删源。
- 两目录无法一起 rename。中断后按清单核对已完成文件/目录，只补缺件；同名不同摘要报错并保源，禁止覆盖旧包。已存在 junk 复用已核清单，新增归档按 hash 追加、原子替换合并后的 manifest。两边完整后在 withAccount 中锁 run、action、delivery、delegation，重验 leased/generation 和 freeze_seq。置 published、published_at，切换逻辑读索引（`documents.readCasObject` 用 published 的 frozen.objects 按原键映射到 research/junk，保持原 storage_key 和候选键），写结果引用和唯一卡，发冻结 report 事件。提交后复核可读再移除已迁副本，未确认不删；清理可重入，不自动删除 junk。
- `driver.ts` 的 publish 处理先于终态跳过分支。重试用同一 key 与 generation fencing，失败不得走通用 onDriverActionFailed 改写研究结论。耗尽置 archive_state=failed，存脱敏错误；启动时按 §3 函数枚举账户，在 recoverActiveRuns 的 isLive 检查前用 withAccount 对未发布行同键恢复（已 failed 行要条件 UPDATE 回 pending，单靠 enqueueAction 冲突忽略无效）。已发布重领只补清理，绝不再次扣费、发卡或增版。

**HTTP。** `C/api/swarm-api.ts` 复用 `runIdOf(c)`、`c.get("accountId")`。所有 GET 只读、零公网。查同租户 run 和 published delivery 后才访问文件，严格校验版本、单值查询参数和清单；坏参数 400，越权、未发布、未知版本/条目/派生件统一 404，已发布文件损坏 503，响应不含内部路径。

| GET 路径（前缀 `/v1/swarm/runs/:id`） | 返回 |
|---|---|
| `/report?version=N` | 精确返回冻结 SwarmReport；不指定取最新 published，尚无发布的活动/历史 run 才用原只读 report。显式 N 不回退，不用当前黑板拼旧版。 |
| `/evidence-packs/:version` | 返回校验过的 manifest.json。`reportRef` 和 `evidencePackRef` 均为含 runId、版本的完整站内 API 路径。 |
| `/evidence-packs/:version/items/:itemId` | 严格在本版 manifest 查 itemId。缺省读主件，`?sidecar=pages.jsonl`、`tree`、`transcript`、`content.md` 等只按条目列出的 name 映射摘要。downloadUrl 由宿主组装。`FileHandle.createReadStream → Readable.toWeb → Response`，传真实 Content-Type/Length、ETag=带引号 SHA、nosniff、private，下载文件名仅用受控值，断连销毁流并关 FD；禁止 readFile 整件、base64、302 或访问 junk。 |

## 7. 工具、只读消费和验收

**插件接线。** `plugins/reinlab-swarm-plugin/index.js` 沿用 installLead、researchTools、sensingTools，`kernel/dispatch.ts` 与 `api/kernel-tools.ts` 复用已允许的工具，不开工作台写权限，不动态改工具 schema。

- Lead `research_coverage` 保留原字段并返回 `{contract,gapMatrix,lanes,canAnswer,remaining:{rounds,ms,cny:Cny}}`；`research_task` 沿用 target_id/dimension_ids。新增 Lead `research_deliver({data,bindings}) → swarm.deliver`，data 在 fieldSchema 用空 schema 允许任意 JSON，服务端按契约校验。`research_narrative({markdown,finish?,exhausted?:Exhaust[]}) → swarm.narrative`，保留正文长度限制；先处理声明，finish=true 表示请求 answered，接受只转 finishing，未达标返回当前格。终轮已在 finishing 可只交声明和正文。`createClient` 把运行时绑定的 member/sessionId 随调用传给 resolveKernelMember（覆盖原 coverage 空参数），返回结构化错误路径和缺口。`launch.ts` 的 SWARM_PERSONA、kickoff/advance/finish 提示一致，按屏障交叉，在相关句内写 `[原文](真实公开原始 URL)`，附录再列 claim/evidence ID，禁止本机路径和未观察链接。
- 四角色 `research_probe_asset` 加 readable_webpage，透传 task_id、min_chars、max_bytes、max_aspect_ratio、require_captions、max_count、tag 和既有参数（移除 rule_version，布尔值按是否定义透传）。`swarm.probe` 与 fallback `sensing.probe_asset` 共用 normalizeProbeInput、鉴权 context 和 resolveProbe。`swarm.coverage/status/narrative/deliver` 的全局视图和决策权仅给已核验 Lead，禁止省略 member 默认提权；按 KernelAuth 成员作用域或实际 DSH 会话绑定核角色、任务、路线，不采信 args。审阅者通过 `sense_doc_section` 扩展参数 `{probe_id,sidecar?,offset?,limit?}` 在本 run 可见范围读取 CAS 页、正文、元数据/字幕，生成本人 doc_section 回执，记录 probeId 与实际定位，不能用探针回执替代。
- **前端只读。** `SwarmSnapshot` 填已有 `gapMatrix?:GapMatrix|null; lanes?:Lane[]; contractResult?:ContractResult|null`，保留 contract、coverage、cursor 和 report。`C/swarm/delegation.ts` 与 `api/delegation-api.ts` 的列表 items、`GET /v1/delegations/:id` 同快照提供 `runState, cursor, lanes, gapMatrix, targetsExamined, targetsMet, targetsTotal, resultVersion, resultRef, contractResult`。旧 state 保持三态，实际部分/失败/取消看 runState。新增 `archiveState?:"pending"|"failed"|"published"` 供快照和委托显示，未发布引用和结果为 null，发布后 `resultRef:{researchDossierId:string;runId:string;version:number}` 与同版 contractResult、report、pack 一致。SSE 终态后若发布未完，等 report 事件再收流，失败可结束并显示归档失败，重连只读。
- 发布事务内 `delegation.result_ref` 只存 JSON.stringify(resultRef)，result_version 赋冻结版本。复用 `refreshResultCard` 的 pending 唯一键 `delegation_result:<id>`，用同一 client 从冻结结果展开旧卡摘要，不调用会升版的旧分支，不重开已决定卡。`driverVersion<2` 旧探索创建→确认、poller、旧 JSON/brief、status、apply-to-plan、decide 保持；v2 的 resume、brief、refresh 均不得启动旧驱动或覆盖 result_ref。旧无契约行不追认核实。

**只在以下既有测试内补用例，不加审计文件、fixture 或冒烟脚本。**

| T/ 文件 | 必测断言 |
|---|---|
| swarm-blackboard.test.ts | 六种资产通过与失败；假 200、挑战、正文阈值/中文和 emoji 偏移；PDF 一跳限额、二跳止步、空白页；伪后缀 WebP、800 边界、大小与长宽比；高德不二次偏移、跨目标 POI、两类视频；旧签核失效、冲突双方、同文跨轮去重、429 断连续、两轮穷尽。 |
| swarm-api.test.ts | 三台 POST、字段路径与幂等；同 turn 重放、短约同轮 cross、并发关轮、progress 去重重连。把旧 answered 用例的裸 verified 改成匹配目标与双审回执，另断言裸标不能早停。覆盖到限 done、取消/失败、人工分歧、重复 finish；Pointer 转义/越界/伪值、schema 可空/无解、一次抽取重启与无预算兜底、历史版 GET、旧探索兼容。 |
| swarm-plugin-inbox.test.ts | Lead 专有工具、参数 false 保留、错误路径、任务绑定、内联原文提示、草稿分 run 留版。 |
| kernel-tools.test.ts | 两个探针入口同门禁，成员冒用、跨路线读取和降标被拒，独立 CAS 复读有本人回执且不联网。 |
| kernel-container.test.ts | 挂载隔离、越界/符号链接、跨卷复制、两目录之间及 DB 提交前后中断续作、哈希损坏保源；在 swarm-api.test.ts 验同租户流式原件与 sidecar、错账户/run/版本/条目、重复发布单卡单版本。 |

DSH 实现后在仓库根执行，迁移仅指向开发测试库，最后一行仅在已授权真实预算内运行。

```sh
pnpm db:up && pnpm db:migrate:local
pnpm exec vitest run services/control/test/{swarm-api,swarm-blackboard,swarm-plugin-inbox,kernel-tools,kernel-container}.test.ts
pnpm exec tsc -p services/control/tsconfig.json --noEmit
pnpm build
pnpm local:up22 --real-models
```

真机在授权金额内按 54a 经 `POST /v1/delegations`（Idempotency-Key + fromBench/fromDossierId/contract）跑 exploration discovery/audit、curriculum discovery/supplement 和 creative 采景。关页重启核 lanes、缺口与同版引用，断网读原图、PDF 页、网页、源码树和字幕，查未采纳材料进 junk。选有 transcript 漏交的运行点结束，确认只抽一次或本地兜底、未代签，重读不唤醒、不增版、不再计费。
