// 创作台真实模式的数据边界（design/prd/20-creative-contract.md §2、22-creative-1a-frontend-brief.md）。
// 页面只认这个接口；冲突、路程、故事时间换算都由服务端算，前端不推断。
import type { CheckRun, CreativeAppliedOp, CreativeOp, CreativeRouteLeg, GenerateJob, GeoJSON, ImpactReport, ImportJob, ItemChange, NetworkStatus, Proposal, TextEdit, Track, Work, WorkOp, WorldSnapshot, WorldVersion, BoardFocus, RefEvent, ProposalPreview, PersonAsset, PersonAssetVersion, PersonView, Whitebox, Shot, SceneCut, ShotTake, ConceptArt, LocalMap, CreativeViewing, TakeRefs, UndoWorldResult, CanvasFocus, CompanionAutonomyMode, CreativeCanvasEvent, CreativeDirectorCommandEvent, CreativeRole, AutonomyState, PaidApproval, CreativeApprovalEvent, PlaceRefMedia, ScoutJobState } from '../../../../../packages/contracts/src/creative';
import type { AssetTree, AssetDetail, KernelCommand } from '../../../../../packages/contracts/src/asset';
import type { Catalog, Compile, Cost,Decompose, Job, KimodoStatus, Search, SearchResult, Segment, Skeleton, VaultAsset, VaultCreate, VaultPatch, VaultRef, VaultSource, VaultSummary, VaultType } from '../../../../../packages/contracts/src/vault';
import type { MapConfig } from '../../explore/live/adapter';

/** edits/geojson 返回的要素集合（geometry 可能为 null：目标对不上，待确认）。 */
export type EditFeatures = { type: 'FeatureCollection'; features: { type: 'Feature'; geometry: GeoJSON.Geometry | null; properties: Record<string, any> }[] };
export type OpsResult = { revision: number; applied: CreativeAppliedOp[]; check: CheckRun };
export type NetworkImport = { source: 'osm'; bbox: [number, number, number, number] } | { source: 'azgaar'; assetId: string };

/** 服务端推来的创作台事件（契约 §3）。 */
export type CreativeStreamEvent =
  | { seq: number; type: 'creative.work'; data: { workId: string; revision: number } }
  | { seq: number; type: 'creative.text'; data: { workId: string; sceneId: string } }
  | { seq: number; type: 'creative.import'; data: ImportJob }
  | { seq: number; type: 'creative.generate'; data: GenerateJob }
  | { seq: number; type: 'creative.op'; data: { revision: number; applied: CreativeAppliedOp[] } }
  | { seq: number; type: 'creative.check'; data: CheckRun }
  | { seq: number; type: 'creative.proposal'; data: unknown }
  | { seq: number; type: 'creative.leg'; data: CreativeRouteLeg }
  | { seq: number; type: 'creative.network'; data: NetworkStatus }
  | { seq: number; type: 'creative.version'; data: WorldVersion }
  | { seq: number; type: 'creative.impact'; data: ImpactReport['maybeScan'] }
  | { seq: number; type: 'creative.focus'; data: BoardFocus }
  | { seq: number; type: 'creative.ref'; data: RefEvent }
  | { seq: number; type: 'creative.whitebox'; data: Whitebox }
  | { seq: number; type: 'creative.take'; data: ShotTake }
  | { seq: number; type: 'creative.cut'; data: SceneCut }
  | { seq: number; type: 'creative.shot'; data: { workId: string; sceneId: string; shots: Shot[] } }
  | { seq: number; type: 'creative.asset'; data: { entityId: string; assetId: string; version: PersonAssetVersion } }
  | { seq: number; type: 'creative.usage'; data: { cost: { value: number | null; known: boolean } } }
  /** 48：解语花 focus_canvas：把左侧画布切到某一面并聚焦。 */
  | { seq: number; type: 'creative.canvas'; data: CreativeCanvasEvent }
  /** 49：花钱确认卡新增 / 状态更新 + 最新托管余额（切档时 approval 为 null）。 */
  | { seq: number; type: 'creative.approval'; data: CreativeApprovalEvent }
  /** 50：解语花让前端 03 分镜页自动执行批量 3D 预演录制。 */
  | { seq: number; type: 'creative.director_cmd'; data: CreativeDirectorCommandEvent };

/** 48：解语花每句随附的左画布上下文（服务端严格校验，不收 reason）。 */
export type CompanionCanvas = Omit<CanvasFocus, 'reason' | 'face'> & { face?: CanvasFocus['face']; autonomyMode?: CompanionAutonomyMode };
export type CompanionTurn = { query: string; canvas?: CompanionCanvas; model?: string; newSession?: boolean };
export type BlenderGenerateJob = {
  jobId: string;
  placeId: string;
  placeName: string;
  preset: 'normal' | 'strong' | 'custom';
  modelRef: string;
  phase: 'queued' | 'analyzing_refs' | 'generating_script' | 'building_blender' | 'polishing' | 'repairing' | 'done' | 'failed';
  message: string;
  version?: number;
  sourcePolyCount?: number;
  previewPolyCount?: number;
  previewBytes?: number;
  checkUrl?: string;
  error?: string;
};
export type UndoRequest = { undoToken?: string; opIds?: string[]; baseRevision?: number };

export interface CreativeAdapter {
  kind: 'live';
  /** 当前档案；42「引用到当前档案」用。 */
  dossierId: string;
  /** 42 公共资产库（跨档案共享）。 */
  vault: VaultAdapter;
  works(): Promise<Work[]>;
  work(id: string): Promise<Work>;
  createWork(title: string, targetWords?: number): Promise<Work>;
  workOps(id: string, baseRevision: number, ops: WorkOp[]): Promise<{ revision: number; work: Work }>;
  proposals(filters: Record<string, string>): Promise<{ proposals: Proposal[]; nextCursor: string | null }>;
  generate(id: string, req: { sceneIds: string[]; mode: TextEdit['mode']; hint?: string; range?: TextEdit['range'] }): Promise<GenerateJob>;
  generation(workId: string, jobId: string, stop?: boolean): Promise<GenerateJob>;
  importText(workId: string, text: string, title?: string): Promise<ImportJob>;
  /** 只分章、不落库：导入向导第二步给作者看分章结果。 */
  importPreview(workId: string, text: string): Promise<{ chapters: { index: number; title: string; chars: number; paragraphs: number; preview: string }[] }>;
  importJob(id: string, action?: 'pause' | 'resume'): Promise<ImportJob>;
  exportWork(id: string, format: 'md' | 'docx'): Promise<void>;
  startAssistant(query: string, mode: 'creative_advisor' | 'creative_writer' | 'creative_director' | 'creative_companion', workId?: string, sceneId?: string, placeId?: string, model?: string, viewing?: CreativeViewing | null, attach?: { assetId: string; versionId: string }[], idemKey?: string): Promise<{ id: string }>;
  /** DSH 运行层的可选型号（分组）；每个助手角色按账号记住自己的型号。 */
  models?(): Promise<{ default: string; groups: { provider: string; label: string; models: { id: string; label: string; reasoning: boolean; tier: string }[] }[] }>;
  modelPrefs?(): Promise<{ prefs: Partial<Record<CreativeRole | 'blender', string>> }>;
  setModelPref?(role: CreativeRole | 'blender', model: string): Promise<unknown>;
  /** 48：解语花启动 / 续聊（202）。一个档案复用同一条 companion 会话；idemKey 透传，重试复用同一键。 */
  companionTurn(body: CompanionTurn, idemKey?: string): Promise<{ id: string; role: CreativeRole; reused: boolean }>;
  /** 49：托管额度 + 花钱确认卡历史；不传 runId 取该档案最近一条 companion 会话（还没聊过 → runId null）。 */
  assistantAutonomy(runId?: string): Promise<{ runId: string | null; autonomy: AutonomyState; approvals: PaidApproval[] }>;
  /** 49：切「花钱先问 / 托管 · ¥5」。切到 auto 时服务端重置本轮已花额度。 */
  setAssistantAutonomy(body: { runId?: string; mode: CompanionAutonomyMode; budgetCny?: number }): Promise<{ runId: string; autonomy: AutonomyState; approvals: PaidApproval[] }>;
  /** 49：确认卡上点「允许执行 / 跳过」。approve 会真实执行并结算。 */
  decidePaidApproval(approvalId: string, body: { runId: string; decision: 'approve' | 'reject' }): Promise<{ runId: string; autonomy: AutonomyState; approval: PaidApproval }>;
  /** 29：在已有会话里续一句（202）。 */
  sayAssistant(runId: string, query: string, about?: { proposalId: string }, viewing?: CreativeViewing | null, attach?: { assetId: string; versionId: string }[], idemKey?: string): Promise<{ id: string; state: string }>;
  /** 1D：提议采纳后看板的样子（只算不落库）。 */
  preview(proposalId: string, workId?: string | null): Promise<ProposalPreview>;
  /** 29：让模型判自然语言规则；结果并进 check（kind rule_model，黄色疑似）。 */
  judgeRules(): Promise<{ judged: number; skipped: number; cost: { value: number | null; known: boolean }; check: CheckRun }>;
  /** §14.8 素材浏览器：作者自己登录视频网站，下载器读专用配置。 */
  browserOpen(url: string): Promise<unknown>;
  browserSites(): Promise<{ sites: { domain: string; lastUsed?: string | null; lastUsedAt?: string | null }[] }>;
  browserClear(domain?: string): Promise<unknown>;
  /** MVP-3 白模、镜头、预演（契约 §13.4）。 */
  whitebox(placeId: string, version?: number): Promise<Whitebox>;
  shots(workId: string, sceneId: string): Promise<{ shots: Shot[]; cut: SceneCut; takes?: ShotTake[] }>;
  /** 3B 出片（契约 §13.4 / §13.9）。 */
  drawTake(shotId: string, req: { resolution?: '480p' | '720p'; durationSec?: number; draftTakeId?: string }): Promise<ShotTake>;
  retryTake(takeId: string): Promise<unknown>;
  /** 45：本次出片参考图明牌（只读，与 runTake 同一套解析与编号）；缩略图 URL 已换成 /backend 同源地址。 */
  takeRefs(shotId: string): Promise<TakeRefs>;
  selectTake(shotId: string, takeId: string | null): Promise<unknown>;
  cutScene(sceneId: string): Promise<SceneCut>;
  uploadPreview(shotId: string, video: Blob, poster: Blob | null): Promise<{ previewId: string; url: string; posterUrl: string | null }>;
  /** PRD 51：用本机无头 Blender 从全精度 .blend 渲染该镜预演并写入 shot.preview。 */
  blenderRenderShot?(shotId: string, opts?: { engine?: 'eevee' | 'cycles'; output?: 'video' | 'still'; force?: boolean }): Promise<{ shotId: string; engine: string; preview?: { previewId: string; url: string; posterUrl: string | null; at: string; mime: string }; stillUrl?: string }>;
  /** PRD 51：异步启动 Blender 渲染任务并轮询实时逐帧进度。 */
  blenderStartSceneRender?(sceneId: string, body: { workId: string; shotIds?: string[]; force?: boolean; engine?: 'eevee' | 'cycles' }): Promise<{ jobId: string; statusUrl: string; job: BlenderSceneJob }>;
  blenderGetJob?(jobId: string): Promise<BlenderSceneJob>;
  /** Blender 自动建景（普通模式 / 强模型模式 / 自选 Magpie 与设置页模型，支持自动/室内/室外空间模式）。 */
  blenderGeneratePlace?(placeId: string, body: { preset?: 'normal' | 'strong'; model?: string; instructions?: string; reasoningEffort?: 'low' | 'medium' | 'high'; lookdev?: 'auto' | 'daylight' | 'golden' | 'blue_hour' | 'interior'; spaceType?: 'auto' | 'indoor' | 'outdoor' }): Promise<{ jobId: string; job: BlenderGenerateJob }>;
  blenderGetGenerateJob?(jobId: string): Promise<BlenderGenerateJob>;
  /** 导入外部精雕 .blend 工程并自动走无头双轨减面入库。 */
  blenderImportPlace?(placeId: string, file: File, expectedVersion?: number): Promise<{ revision: number; checkUrl: string }>;
  /** PRD 52：真实地点群研采景、本地上传照片/视频与人工改派/移除。 */
  scoutUpload?(files: File[], opts?: { targetPlaceId?: string | null; maxCostCny?: number }): Promise<{ jobId: string; job: ScoutJobState }>;
  scoutStartJob?(body: { query?: string; placeIds?: string[]; includeVideo?: boolean; videoUrls?: string[]; maxImagesPerPlace?: number; maxCostCny?: number }): Promise<{ jobId: string; job: ScoutJobState }>;
  scoutGetJob?(jobId: string): Promise<ScoutJobState>;
  scoutReassignRef?(refId: string, placeId: string | null): Promise<{ ref: PlaceRefMedia; placeId: string | null; revision: number }>;
  scoutDeleteRef?(refId: string): Promise<{ ok: true; revision: number }>;
  /** MVP-2 人物形象（契约 §12.3）。 */
  asset(entityId: string): Promise<PersonAsset>;
  drawAsset(entityId: string, req: { views?: PersonView[]; note?: string; from?: string }): Promise<{ asset: PersonAsset; version: PersonAssetVersion }>;
  assetVersion(entityId: string, versionId: string, action: 'retry' | 'stop'): Promise<unknown>;
  selectAsset(entityId: string, versionId: string | null): Promise<unknown>;
  runs(): Promise<{ runs: { id: string; mode?: string; state: string }[] }>;
  runEvents(id: string, after: number): Promise<{ events: { seq: number; action: string; payload: Record<string, any> }[]; hasMore?: boolean }>;
  runState(id: string): Promise<{ state: string }>;

  load(version?: number): Promise<WorldSnapshot>;
  ops(baseRevision: number, ops: CreativeOp[]): Promise<OpsResult>;
  /** 46：一键撤销顾问最近一次 save_world 批次；48：也可按 opIds 逆序撤回本轮 save_world / save_novel / save_stage。 */
  undoWorld(req: string | UndoRequest, baseRevision?: number): Promise<UndoWorldResult>;
  tracks(from: number, to: number, entityIds?: string[]): Promise<{ tracks: Track[]; legs: CreativeRouteLeg[] }>;
  editsAt(t: number): Promise<EditFeatures>;
  /** 路网几何（只读），架空世界画路用。 */
  networkGeo(bbox?: [number, number, number, number]): Promise<unknown>;
  check(): Promise<CheckRun>;
  importNetwork(req: NetworkImport): Promise<{ jobId: string }>;
  uploadAsset(name: string, content: string): Promise<{ assetId: string }>;
  /** §15：架空底图图层（GeoJSON）。 */
  assetGeo(assetId: string): Promise<unknown>;
  /** §15：架空底图画成手绘风（约一分钟，花钱）。 */
  paintBasemap(note?: string): Promise<{ revision: number; fileId: string; url: string; cost: { value: number | null; known: boolean } | null }>;
  /** §16：地点局部地图（没设过就是派生范围）。 */
  placeMap(placeId: string): Promise<{ map: LocalMap }>;
  /** §16：按描述出一张地图概念美术（30–60 秒，¥0.3/张）。target = 'world' 或地点 id。 */
  conceptArt(target: string, description: string, style?: string): Promise<{ revision: number; art: ConceptArt; url: string; map?: LocalMap; cost: { value: number | null; known: boolean } | null }>;
  /** §16：选用一张概念美术当底图。 */
  selectArt(target: string, artId: string): Promise<{ revision: number }>;
  saveVersion(summary: string): Promise<WorldVersion>;
  /** 1C：版本差异、草稿差异、影响清单、扫正文、作品实际设定。 */
  version(n: number): Promise<WorldVersion>;
  draftDiff(): Promise<{ items: ItemChange[] }>;
  impact(from: number, to: number): Promise<ImpactReport>;
  impactScan(from: number, to: number): Promise<ImpactReport['maybeScan']>;
  effective(workId: string): Promise<WorldSnapshot>;
  mapConfig(): Promise<MapConfig>;
  /** 41 第二批：素材树（GET /v1/creative/worlds/:id/asset-tree）。 */
  assetTree(status?: 'active' | 'deleted'): Promise<AssetTree>;
  /** 41 第二批：素材详情（GET /v1/creative/assets/:id）。 */
  assetDetail(assetId: string): Promise<AssetDetail>;
  /** 41：切当前版本（不产生新版本）、软删除（被引用时 409 ASSET_IN_USE，force 强删）、恢复。 */
  setAssetCurrent(assetId: string, versionId: string): Promise<unknown>;
  deleteAsset(assetId: string, force?: boolean): Promise<unknown>;
  restoreAsset(assetId: string): Promise<unknown>;
  /** 41 第二批：命令清单（GET /v1/kernel/commands?bench=creative&role=advisor）。 */
  commands(role?: CreativeRole): Promise<{ commands: KernelCommand[] }>;
  /** 从 after 起订阅；seq 跳号或断线由页面重取快照兜底。 */
  subscribe(after: number, on: (e: CreativeStreamEvent) => void, onGap: () => void): () => void;
}

/**
 * 42 公共资产库（design/prd/42-shared-vault-decompose.md）：按账号、不按档案，所以独立于 CreativeAdapter。
 * 返回里的文件 URL 已换成 /backend 同源代理地址，可直接给 <img> 与 GLTFLoader。
 */
export interface VaultAdapter {
  vaultAssets(q?: { type?: VaultType; status?: 'active' | 'deleted' }): Promise<{ assets: VaultSummary[] }>;
  vaultAsset(id: string): Promise<VaultAsset>;
  vaultCreate(body: VaultCreate): Promise<VaultAsset>;
  vaultPatch(id: string, patch: VaultPatch): Promise<VaultAsset>;
  /** 占用时 409 ASSET_IN_USE，detail.details.refs 是占用它的档案素材。 */
  vaultDelete(id: string): Promise<{ ok: true }>;
  vaultRestore(id: string): Promise<VaultAsset>;
  /** 引用到档案：建 41 档案素材「公共库引用」，重复点返回原引用。 */
  vaultRefToDossier(dossierId: string, vaultId: string): Promise<VaultRef>;
  vaultSearch(body: Search): Promise<SearchResult>;
  /** 已回收时 409 ASSET_DELETED。 */
  vaultImportWeb(slug: string): Promise<VaultAsset>;
  mesh2motionCatalog(): Promise<Catalog>;
  mesh2motionCompile(body: Compile): Promise<VaultAsset>;
  /** 超预算 409 BUDGET_EXCEEDED，detail 带 estimatedCny / maxCostCny / availableCny。V2 带 sourceName 时可不传 frames；本地 CV 缺失 503 CV_UNAVAILABLE。 */
  vaultDecompose(body: Decompose): Promise<{ id: string }>;
  /** 42-V2：人物卡按需出标准三视图（Seedream）；超预算 409 BUDGET_EXCEEDED，无出图 key 503 IMAGE_UNAVAILABLE。 */
  vaultTurnaround(assetId: string, maxCostCny: number): Promise<{ asset: VaultAsset; cost: Cost }>;
  vaultDecomposition(id: string): Promise<Job>;
  /** ~/ReinLab素材/ 里已下好的参考视频；videoUrl 已换成 /backend 代理地址，支持 Range，可直接给 <video>。 */
  vaultSources(): Promise<{ sources: VaultSource[] }>;
  /** 贴链接拉取（from/to 为秒数字符串）；站点未登录 401 LOGIN_REQUIRED，detail.details 带 site / loginUrl。 */
  vaultFetchSource(req: { url: string; from?: string; to?: string; note?: string }): Promise<VaultSource>;
  /** 47：本机 Kimodo 能力探测（不加载模型）。 */
  kimodoStatus(): Promise<KimodoStatus>;
  /** 47：分段提示词直接文生动作（201 VaultAsset）；能力不可用 503，合成失败 502。 */
  synthesizeKimodoMotion(body: KimodoSynthesize): Promise<VaultAsset>;
  /** 47：按新分段/骨架/seed 重算，保持资产 ID 与绑定；并发过期 409。 */
  resynthesizeKimodoMotion(id: string, body: KimodoResynthesize): Promise<VaultAsset>;
}

export type KimodoSynthesize = { name: string; segments: Segment[]; skeleton?: Skeleton; seed?: number; transitionFrames?: number };
export type KimodoResynthesize = { segments?: Segment[]; skeleton?: Skeleton; seed?: number; transitionFrames?: number };

export type BlenderSceneJobItem = {
  shotId: string;
  shotN: number;
  status: 'pending' | 'running' | 'rendered' | 'skipped' | 'needsWebGL' | 'failed';
  stage?: 'queued' | 'rendering' | 'encoding';
  doneFrames?: number;
  totalFrames?: number;
  preview?: { previewId: string; url: string; posterUrl: string | null; at: string; mime: string };
  reason?: string;
};
export type BlenderSceneJob = {
  jobId: string;
  state: 'running' | 'completed' | 'failed';
  items: BlenderSceneJobItem[];
};

/** 带 code 的错误：页面按 code 分支（REVISION_STALE、TIME_UNPARSED、IN_USE……）。 */
export class CreativeError extends Error {
  constructor(message: string, readonly code: string, readonly detail?: any) { super(message); }
}
