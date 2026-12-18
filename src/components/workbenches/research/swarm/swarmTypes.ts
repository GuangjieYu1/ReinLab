// 研究台 · 群研：界面只认 SwarmAdapter（design/prd/13-swarm-contract.md）。
// mock 版在 mockSwarm.ts（快照 + 事件回放），live 版在 src/data/swarm-live.ts（接 /v1/swarm/* 与事件流）。
// 数据类型全部来自共用契约，这里不另抄。
import type {
  BoardPost, BusEntry, Claim, Evidence, EvidencePackManifest, Intervention, InterventionKind, MemberLogItem, MemberRole, Review, SwarmReport, SwarmRun, SwarmSnapshot, SwarmTaskState,
} from '../../../../../packages/contracts/src/swarm';

export type * from '../../../../../packages/contracts/src/swarm';

/** 对话框（AgentDock）里的一行：你说的话、负责人的回复、一行操作提示。 */
export type DockLine = { id: string; kind: 'user' | 'agent' | 'note'; text: string; at: string };

/** 负责人在澄清或研究中问你的问题（收件箱提问卡，同一张卡在页面上就地回答）。 */
export type SwarmAsk = { id: string; title: string; multi: boolean; candidates: { id: string; title: string }[] };
export type SwarmAnswer = { candidateId?: string; candidateIds?: string[]; text?: string };

/** 群研的收件箱卡（加人 / 追加额度 / 扩大范围 / 报告前分歧），页面上就地显示同一张。 */
export type SwarmCardView = { id: string; kind: 'swarm_add_member' | 'swarm_extend' | 'swarm_scope' | 'swarm_divergence'; title: string; data: Record<string, any> };

export type SwarmConn = 'idle' | 'live' | 'reconnecting' | 'offline';

export type SwarmView = {
  /** 当前档案上最近的一次群研；没有就是 null（还没发起）。 */
  snap: SwarmSnapshot | null;
  /** 通信时间线（按 seq 升序、去重）。 */
  bus: BusEntry[];
  dock: DockLine[];
  asks: SwarmAsk[];
  cards: SwarmCardView[];
  conn: SwarmConn;
  /** 负责人正在回话（澄清阶段）。 */
  thinking: boolean;
  /** 某个队员的工作记录有新内容：抽屉看到变化就重取。 */
  logTick: number;
  /** 断开期间新增的通信条数（重连后提示一次）。 */
  missed: number;
  error: string | null;
};

/** 结论详情（GET /runs/:id/claims/:claimId）：从结论追到证据、任务、队员。 */
export type ClaimDetail = {
  claim: Claim; evidence: Evidence[]; reviews: Review[];
  task: { id: string; title: string; state: SwarmTaskState; routeId: string | null } | null;
  member: { id: string; label: string; role: MemberRole } | null;
  /** 已经开过的精读（同一版本 + 同一证据只开一次）。 */
  reads?: { evidenceId: string; readDossierId: string; readRunId?: string; href?: string; mode?: string }[];
};
/** 用精读细看某条证据：同一材料版本和定位；再点就接着原来那份精读。 */
export type ReadLink = { readDossierId: string; href?: string; resumed: boolean; readRunId?: string };
/** 证据详情（GET /runs/:id/evidence/:id）：哪几条结论引用了它。 */
export type EvidenceDetail = { evidence: Evidence; referencedBy: { claimId: string; claimVersion: number; text: string }[] };

export type SwarmError = Error & { code?: string; status?: number; detail?: unknown };

export interface SwarmAdapter {
  /** 读当前档案最近一次群研（快照 + 时间线 + 事件流）。失败 reject，message 写人话。 */
  load(): Promise<void>;
  subscribe(on: (view: SwarmView) => void): () => void;
  /** 历史时间线分页（回放只读这里）。 */
  timeline(after: number): Promise<{ entries: BusEntry[]; next: number | null }>;
  memberLog(memberId: string, after: number): Promise<{ items: MemberLogItem[]; next: number | null }>;
  /** 对话框发话：没有运行就发起；澄清中接着说（有待答提问就当回答）；开跑后发给负责人。 */
  send(text: string): Promise<void>;
  answer(askId: string, body: SwarmAnswer): Promise<void>;
  /** 留言板发言；`@队员名` 由服务端生成 mention 干预。 */
  post(text: string): Promise<BoardPost>;
  intervene(kind: InterventionKind, extra?: { text?: string; routeId?: string; memberId?: string; role?: 'researcher' | 'critic' | 'verifier'; limits?: { rounds?: number; minutes?: number } }): Promise<Intervention>;
  /** 处理群研卡（和收件箱是同一张）；追加额度可以带改过的数值。 */
  decideCard(id: string, decision: 'approve' | 'reject', answers?: Record<string, unknown>): Promise<void>;
  /** 版本不符时 reject（code=PLAN_STALE），并已用服务端给的最新计划刷新。 */
  confirmPlan(planVersion: number, limits?: { rounds: number; minutes: number }): Promise<void>;
  report(version?: number): Promise<SwarmReport | null>;
  evidencePack(version: number): Promise<EvidencePackManifest>;
  claim(claimId: string, version?: number): Promise<ClaimDetail>;
  evidence(evidenceId: string): Promise<EvidenceDetail>;
  readEvidence(claimId: string, evidenceId: string): Promise<ReadLink>;
}

/** 本批（MVP-1）服务端接受的干预；其余入口置灰。 */
export const LIVE_INTERVENTIONS: InterventionKind[] = ['stop_route', 'pause', 'resume', 'finish', 'mention', 'redirect', 'add_member', 'extend'];

export const TERMINAL: SwarmRun['state'][] = ['done', 'partial', 'unresolved', 'cancelled', 'failed'];
export const isTerminal = (run: SwarmRun | null | undefined) => !!run && TERMINAL.includes(run.state);
