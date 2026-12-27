// 探索台真实模式的数据边界（design/prd/07-explore-contract.md）。页面只认这个接口：
// live 接控制面，memory 是本地内存版（没有后端时看界面用，不调模型）。
import type {
  FieldEvent, FieldEventRecord, OfflineManifest, BuildingScene,
  Photo, UploadBatch, CameraGroup, Comparison, Travelogue, ExperienceProposal,
  AppliedOp, Basemap, CanvasObject, ExplorePlan, LngLat, Op, PendingChange, PlanPitfall, PlanUsage, Profile,
  RefImage, Source, StopPlanB, Viewport, WeatherSuggestion, WeatherView,
} from '../../../../../packages/contracts/src/explore';
import type { KernelCommand } from '../../../../../packages/contracts/src/asset';

/** 探索台的“我正在看什么”（随消息发给内核，注入到这一轮上下文）。 */
export type ExploreViewing = {
  face: 'plan' | 'spot' | 'field' | 'review';
  ref?: { kind: 'stop' | 'day' | 'book'; id: string; label: string; version?: number };
  mapView?: [number, number, number, number];
  timeLabel?: string;
};

export type ExploreSnapshot = {
  plan: ExplorePlan; canvas: CanvasObject[]; refs: RefImage[];
  lastViewport: Viewport | null; basemap: Basemap;
};
export type FieldSyncResult = { clientId: string; serverId?: string; status: 'ok' | 'orphan' | 'duplicate' | 'conflict'; server?: FieldEventRecord };
export type OpsResult = { revision: number; applied: AppliedOp[]; pending: PendingChange | null };
export type Place = { name: string; address?: string; at: LngLat; source: Source };
export type MapConfig = {
  vector: { tilejson: string; glyphs: string; attribution: string;     // OpenMapTiles 结构的矢量源；样式由前端画
    tiles?: string[]; minzoom?: number; maxzoom?: number };            // 离线包：直接给瓦片模板，不取 TileJSON
  satellite: { tilejson: string; attribution: string } | null;
  contours: { tilejson: string } | null;
  publicKey: string | null;
  basemaps?: { vector: boolean; satellite: boolean; contours: boolean };
  outOfScope?: string[];                                      // 第一版不做的（卫星、等高线）：页面直接不显示
};

export type ProbePlace = { name: string; at: LngLat; address?: string; addedAt?: number };
export type ProbeLeg = {
  fromName: string;
  toName: string;
  mode: string;
  distanceM: number | null;
  durationMin: number | null;
  geometry?: LngLat[] | null;
};
export type ProbeOverlay = {
  runId: string;
  places: ProbePlace[];
  route: {
    mode: string;
    points: { name: string; at: LngLat }[];
    legs: ProbeLeg[];
    totalDistanceM: number;
    totalDurationMin: number;
    startedAt: number;
  } | null;
  lastLabel?: string;
  statusHead?: string;
};

/** 服务端推来的探索事件（契约第 4 节）。 */
export type ExploreEvent =
  | { type: 'explore.op'; dossierId: string; revision: number; applied: AppliedOp[] }
  | { type: 'explore.camera'; dossierId: string; runId: string; viewport: Viewport; basemap?: Basemap }
  | { type: 'explore.weather'; dossierId: string; checkedAt: string; state: WeatherView['state']; suggestionId?: string }
  | { type: 'explore.book'; dossierId: string; jobId: string; state: 'done' | 'failed'; artifactId?: string; message?: string }
  | { type: 'explore.snapshots_needed'; dossierId: string; revision: number; keys: string[] }
  // 第二版
  | { type: 'explore.field'; dossierId: string; planRevision: number }
  | { type: 'explore.photos'; dossierId: string; batchId: string; uploaded: number; processed: number; failed: number }
  | { type: 'explore.clock'; dossierId: string; groupId: string; status: CameraGroup['status'] }
  | { type: 'explore.review'; dossierId: string; part: 'comparison' | 'travelogue' | 'picks' }
  | { type: 'explore.light'; dossierId: string; stopId: string; version: number }
  | { type: 'explore.refs'; dossierId: string }
  | { type: 'explore.scene'; dossierId: string; stopId: string; sceneId: string; status: string }
  | {
      type: 'explore.probe';
      dossierId: string;
      runId: string;
      phase: 'place' | 'route' | 'status';
      query?: string;
      label?: string;
      detail?: string;
      place?: ProbePlace;
      mode?: string;
      points?: { name: string; at: LngLat }[];
      legs?: ProbeLeg[];
      totalDistanceM?: number;
      totalDurationMin?: number;
    };

/** 右侧对话里的一条。卡片按 id 引用计划里的对象，不在消息里复制一份。 */
export type ChatItem =
  | { id: string; kind: 'user'; text: string }
  | { id: string; kind: 'agent'; text: string }
  | { id: string; kind: 'tool'; name: string; label: string; state: 'running' | 'done' | 'failed' }
  | { id: string; kind: 'stops'; stopIds: string[] }
  | { id: string; kind: 'pending'; change: PendingChange }
  | { id: string; kind: 'refs'; refIds: string[] }
  | { id: string; kind: 'note'; text: string }
  /** 模型这一轮吐了非法的工具参数，什么都没发生：显示一行提示 + 重试（重发同一句）。 */
  | { id: string; kind: 'malformed' }
  // 第二版回顾：工具结果里带 photoIds / comparison / travelogueId / 经验提议时
  | { id: string; kind: 'photos'; photoIds: string[] }
  | { id: string; kind: 'review'; part: 'comparison' | 'travelogue' }
  | { id: string; kind: 'experience'; proposal: ExperienceProposal };

export type ChatSession = {
  load(): Promise<void>;
  /** viewing：这一句随带的“正在看”；用户可在输入框上方关掉。 */
  send(text: string, refIds?: string[], viewing?: ExploreViewing): Promise<void>;
  stop(): void;
};

export class ExploreError extends Error {
  constructor(message: string, readonly code: string, readonly detail?: unknown) { super(message); }
}

export interface ExploreAdapter {
  kind: 'live' | 'memory';
  load(): Promise<ExploreSnapshot>;
  /** 页面和 Agent 共用的修改入口。409 抛 ExploreError('REVISION_CONFLICT')。 */
  ops(baseRevision: number, ops: Op[]): Promise<OpsResult>;
  saveView(viewport: Viewport, basemap: Basemap): void;
  weather(stopId?: string): Promise<WeatherView>;
  suggestions(): Promise<WeatherSuggestion[]>;
  usage(): Promise<PlanUsage>;
  places(q: string, near?: LngLat): Promise<Place[]>;
  mapConfig(): Promise<MapConfig>;
  profiles(): Promise<Profile[]>;
  saveProfile(p: Omit<Profile, 'id' | 'revision'> & { id?: string; revision?: number }): Promise<Profile>;
  deleteProfile(id: string): Promise<void>;
  uploadRef(file: File, kind: RefImage['kind']): Promise<RefImage>;
  removeRef(id: string): Promise<void>;
  uploadSnapshot(key: string, revision: number, png: Blob, attribution: string): Promise<void>;
  /** 生成 PDF。缺快照抛 ExploreError('NEEDS_MAP_SNAPSHOTS', { keys })。 */
  book(variant: 'brief' | 'full', revision: number): Promise<{ jobId: string }>;
  timezone(): Promise<string | null>;
  setTimezone(tz: string): Promise<void>;
  decide(approvalId: string, approve: boolean): Promise<void>;
  subscribe(on: (e: ExploreEvent) => void): () => void;
  // ── 第二版：离线与现场（10-explore-v2-contract.md 第 2.1、2.2 节）──
  offlinePack(day: string, detail?: 'low'): Promise<OfflineManifest>;
  getOfflinePack(packId: string): Promise<OfflineManifest>;
  postFieldEvents(events: FieldEvent[]): Promise<{ results: FieldSyncResult[]; planRevision: number }>;
  fieldEvents(): Promise<FieldEventRecord[]>;
  revision(rev: number): Promise<ExploreSnapshot>;   // 和 load() 同形状
  // ── 第二版：白模与楼影（第 2.6 节）──
  scene(stopId: string, refresh?: boolean): Promise<BuildingScene>;
  setBuildingHeight?(stopId: string, buildingId: string, input: { heightM?: number | null; levels?: number | null }): Promise<BuildingScene>;
  recomputeLight(stopId: string): Promise<void>;
  // ── 第二版：照片与回顾（第 2.3–2.5 节）──
  review: ReviewApi;
  /** ReinLab 服务可不可达（离线判断用，和互联网分开）。 */
  ping(): Promise<boolean>;
  chat(on: (items: ChatItem[], busy: boolean) => void): ChatSession;
  /** / 命令清单（探索台）；没有这个能力的适配器（内存预览）不提供。 */
  commands?(): Promise<KernelCommand[]>;
  // ── v1.1：隐性坑自动审计、一键 Plan B 重排、极简离线决策卡导出 ──
  pitfalls?(): Promise<{ items: PlanPitfall[]; revision: number }>;
  swapPlanB?(input: {
    stopId: string;
    trigger: 'closed' | 'rain' | 'crowd' | 'manual';
    candidateId?: string;
    baseRevision?: number;
  }): Promise<{ revision: number; selected: StopPlanB; pitfalls: PlanPitfall[] }>;
  decisionCardUrl?(preview?: boolean): string;
}

// ── 第二版回顾 ──
export type ActualItem =
  | { type: 'event'; record: FieldEventRecord }
  | { type: 'cluster'; stopId: string | null; start: string; end: string; photoIds: string[]; basis: Photo['placement']['basis'] };
export type UploadHandle = { start(): void; pause(): void; abort(): void };
export type ReviewApi = {
  createBatch(files: { name: string; bytes: number; lastModified: number }[]): Promise<{ batch: UploadBatch; uploadUrl: string; space: { freeBytes: number; needBytes: number; ok: boolean } }>;
  batch(id: string): Promise<UploadBatch>;
  /** tus 续传：指纹 = 批次 + 文件名 + 大小 + 修改时间，刷新后重新选同一个文件会接着传。 */
  upload(file: File, batchId: string, uploadUrl: string, on: { progress(sent: number, total: number): void; done(): void; error(msg: string): void }): UploadHandle;
  photos(q?: { cursor?: string; stopId?: string; group?: string }): Promise<{ items: Photo[]; cursor: string | null }>;
  assign(photoIds: string[], stopId: string | null): Promise<void>;
  pick(photoIds: string[], picked: boolean): Promise<void>;
  remove(photoId: string): Promise<void>;
  storage(): Promise<{ dossierBytes: number; freeBytes: number }>;
  clock(): Promise<CameraGroup[]>;
  anchor(groupId: string, a: { photoId: string; eventClientId?: string; time?: string }): Promise<void>;
  confirmClock(groupId: string, timezone: string, offsetSec: number): Promise<void>;
  split(groupId: string, beforePhotoId: string): Promise<void>;
  actual(revision?: number): Promise<ActualItem[]>;
  get(): Promise<{ comparison: Comparison | null; travelogue: Travelogue | null }>;
  saveTravelogue(baseRevision: number, markdown: string): Promise<Travelogue>;
  exportUrl(format: 'md' | 'html'): string;
  /** 照片派生图 /v1/... → 页面可用地址；crop 用 0–1 比例。 */
  media(path: string): string;
  cropUrl(photoId: string, r: { x: number; y: number; w: number; h: number }): string;
};
