import { readEventStream, request, sessionGeneration } from './research-live';
import type { AutomationCockpit } from '../../packages/contracts/src/automation-cockpit';

export type { AutomationCockpit };

export type CockpitStreamStatus = 'connecting' | 'live' | 'error' | 'closed';

export interface CockpitStreamInitPayload {
  blueprint: AutomationCockpit.CockpitBlueprint;
  profile: AutomationCockpit.DryRunProfile;
  ir: AutoFlowIR;
}

export interface CockpitStreamHandlers {
  onInit?: (payload: CockpitStreamInitPayload) => void;
  onFrame: (frame: AutomationCockpit.CockpitFrame) => void;
  onStatus?: (status: CockpitStreamStatus, detail?: string) => void;
}

// 56 · AUTO 自动化引擎工作台前端 Wire DTO 与 Live 客户端（design/prd/56-automation-anatomy-engine.md §2–§7）

export type AutoScalar = null | boolean | number | string;
export type AutoFieldType = 'float' | 'int' | 'text' | 'bool' | 'timestamp';
export type AutoFieldRole = 'entity_id' | 'event_time' | 'metric' | 'anomaly_score' | 'raw_evidence';
export type AutoField = {
  id: string;
  type: AutoFieldType;
  nullable: boolean;
  unit?: string;
  role?: AutoFieldRole;
};

export type AutoExpr =
  | { lit: AutoScalar }
  | { col: string }
  | {
      fn:
        | 'add' | 'sub' | 'mul' | 'div' | 'abs'
        | 'gt' | 'gte' | 'lt' | 'lte' | 'eq'
        | 'and' | 'or' | 'not' | 'coalesce' | 'lower' | 'trim' | 'if';
      args: AutoExpr[];
    };

export type AutoMeasure = {
  as: string;
  fn: 'count' | 'distinct_count' | 'sum' | 'mean' | 'min' | 'max' | 'last' | 'std';
  col?: string;
};

export type AutoAlertPolicy = {
  m: number;
  n: number;
  recoverCount: number;
  cooldownSec: number;
  flapWindowSec: number;
  maxTransitions: number;
};

export type AutoNodeKind =
  | 'source_table'
  | 'source_http'
  | 'source_sys_events'
  | 'filter'
  | 'derive'
  | 'lookup_baseline'
  | 'window_agg'
  | 'group_agg'
  | 'rule_eval'
  | 'alert_sink'
  | 'python_sandbox';

export type AutoLane = 'ingest' | 'clean' | 'analyze' | 'aggregate' | 'alert';

export type AutoNodeSpec = {
  id: string;
  kind: AutoNodeKind;
  title: string;
  config: Record<string, any>;
  inspect?: string;
};

export type AutoEdge = {
  id: string;
  from: string;
  to: string;
  port: 'out' | 'rejected';
};

export type AutoTapAt = 'pre_aggregate' | 'rejected_rows' | 'pre_overwrite' | 'post_output';
export type AutoTap = {
  id: string;
  nodeId: string;
  at: AutoTapAt;
  columns: string[];
  ttlDays: number;
};

export type AutoLossCode =
  | 'AGGREGATION_DROPS_GRANULARITY'
  | 'FILTER_DROPS_NEAR_MISS'
  | 'FILTER_DROPS_OUTLIER'
  | 'COLUMN_OVERWRITTEN'
  | 'DEDUP_DROPS_CONFLICTING_ROWS';

export type AutoSuppression = {
  nodeId: string;
  code: AutoLossCode;
  field: string;
  semanticHash: string;
};

export type AutoTrigger =
  | { kind: 'manual' | 'ingest' }
  | { kind: 'cron'; utc: string; enabled: boolean };

export type AutoFlowIR = {
  schemaVersion: 1;
  nodes: AutoNodeSpec[];
  edges: AutoEdge[];
  triggers: AutoTrigger[];
  taps: AutoTap[];
  suppressedSentinels: AutoSuppression[];
};

export type AutoFlowPatchOp =
  | { op: 'setParams'; id: string; kind: AutoNodeKind; changes: Record<string, unknown> }
  | { op: 'addNode'; node: AutoNodeSpec }
  | { op: 'removeNode'; id: string }
  | { op: 'rename'; id: string; title: string }
  | { op: 'connect'; edge: AutoEdge }
  | { op: 'disconnect'; id: string }
  | { op: 'attachTap'; tap: AutoTap }
  | { op: 'detachTap'; id: string }
  | { op: 'suppress' | 'unsuppress'; key: AutoSuppression }
  | { op: 'setTrigger'; trigger: AutoTrigger }
  | { op: 'removeTrigger'; kind: AutoTrigger['kind'] };

export type AutoIssue = {
  code: string;
  nodeId?: string;
  field?: string;
  message: string;
  retryable?: boolean;
};

export type AutoNodeStatsSketch = {
  v: 1;
  field: string | null;
  inRows: number;
  outRows: number;
  rejected: number;
  errors: number;
  nullRate: number | null;
  min: number | null;
  max: number | null;
  mean: number | null;
  std: number | null;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  bins: number[];
};

export type AutoCellTransformStep = {
  stepId: string;
  nodeId: string;
  _row_uid: string;
  field: string;
  op: string;
  args: AutoScalar[];
  result: AutoScalar;
  unit?: string;
  parents: { nodeId: string; uid: string; field: string }[];
  baseline?: { key: string; asOf: string; ref: string };
  error?: string;
};

export type AutoTraceRef = {
  nodeId: string;
  uid: string;
  entityKey: string;
  tier: 'A' | 'B';
  ref: string;
  reasons: string[];
  parentCount: number;
  truncated: boolean;
};

export type AutoSentinelView = {
  key: AutoSuppression;
  count: number;
  denominator: number;
  sampleUids: string[];
  why: string;
  recommendedAt: AutoTapAt;
  suppressed: boolean;
  coverage: number | null;
};

export type AutoNodeView = {
  id: string;
  health: 'idle' | 'running' | 'ok' | 'warning' | 'critical' | 'unknown';
  sketch: AutoNodeStatsSketch | null;
  trend: (number | null)[];
  sentinels: AutoSentinelView[];
  taps: { id: string; state: string; uri: string; droppedRows: number }[];
  traceCount: number;
};

export type AutoEdgeView = {
  id: string;
  rows: number | null;
  rowsPerSec: number | null;
  lastAt: string | null;
};

export type AutoVerdict = 'TP' | 'FP' | 'TN' | 'FN' | 'U+' | 'U-' | 'UNKNOWN';
export type AutoTransition = {
  runId: string;
  ruleId: string;
  entityKey: string;
  before: AutoVerdict;
  after: AutoVerdict;
  oldScore: number | null;
  newScore: number | null;
  why: string;
  traceRefs: string[];
};

export type AutoReleaseGate = {
  status: 'PASS' | 'BLOCKED_TP_REGRESSION' | 'BLOCKED_INCOMPLETE' | 'STALE';
  goldenTpTotal: number;
  goldenTpMissed: number;
  missing: string[];
  basisHash: string;
};

export type AutoReplayDiff = {
  diffId: string;
  baseVersion: number | null;
  draftHash: string;
  runCount: number;
  matrix: { before: AutoVerdict; after: AutoVerdict; count: number }[];
  target: AutoTransition | null;
  releaseGate: AutoReleaseGate;
};

export type AutoCanvasOverlay = {
  schemaVersion: 1;
  dossierId: string;
  irHash: string;
  asOf: string;
  seq: number;
  nodes: AutoNodeView[];
  edges: AutoEdgeView[];
  issues: AutoIssue[];
} & (
  | { mode: 'dry_run'; runId: string; rev: number }
  | { mode: 'historical_run'; runId: string; flowVersion: number }
  | {
      mode: 'replay_diff';
      runId: string;
      diffId: string;
      beforeHash: string;
      afterHash: string;
      beforeNodes: AutoNodeView[];
      beforeEdges: AutoEdgeView[];
      summary: AutoReplayDiff;
    }
  | { mode: 'live_sys_topology'; cursor: string; readonly: true }
);

export type AutoFlowDetail = {
  dossierId: string;
  title: string;
  kind?: 'user' | 'template' | 'system';
  slug?: string | null;
  readonly: boolean;
  activeVersion: number | null;
  rev: number;
  baseVersion: number | null;
  hash: string;
  ir: AutoFlowIR;
  issues: AutoIssue[];
  capabilities?: Record<string, unknown>;
};

export type AutoRunSummary = {
  runId: string;
  dossierId: string;
  runSeq?: number;
  mode: 'live' | 'bootstrap' | 'dry_run' | 'shadow';
  flowVersion: number | null;
  rev: number;
  irHash: string;
  asOf?: string;
  state: string;
  startedAt: string;
  endedAt?: string | null;
  issues?: AutoIssue[];
  alertCount?: number;
};

export type AutoJob = {
  jobId: string;
  dossierId?: string;
  kind?: string;
  state: 'queued' | 'running' | 'succeeded' | 'failed';
  runId?: string | null;
  diffId?: string | null;
  issues?: AutoIssue[];
  result?: any;
};

export type AutoOnCallBundle = {
  incidentId: string;
  runId: string;
  flowVersion: number;
  entityKey: string;
  ruleId: string;
  nodeId: string;
  at: string;
  rule: Record<string, any>;
  votes: { at: string; score: number | null; hit: boolean | null }[];
  steps: AutoCellTransformStep[];
  stats: AutoNodeStatsSketch | null;
  losses: AutoLossCode[];
  evidence: { id: string; ref: string; path: string }[];
  missing: string[];
  truncated: boolean;
};

export type AutoBlueprintPatch = {
  title?: string;
  subtitle?: string;
  archetype?: AutomationCockpit.ThemeArchetype;
  polarity?: AutomationCockpit.ThemePolarity;
  accentMood?: string;
  density?: AutomationCockpit.ThemeDensity;
  motion?: AutomationCockpit.ThemeMotion;
  centerpieceKind?: AutomationCockpit.CenterpieceKind;
  dockKinds?: AutomationCockpit.DockWidgetKind[];
};

export type AutoSeedDatasetRow = {
  entityKey: string;
  label?: string;
  sublabel?: string;
  value: number;
  baseline?: number;
  extra?: Record<string, string | number | boolean>;
};

export type AutoSeedDataset = {
  dataset: string;
  metric: string;
  unit: string;
  rows: AutoSeedDatasetRow[];
};

export type AutoSelectionContext = {
  mode: 'single' | 'marquee';
  nodeIds: string[];
  summary?: string;
  focusedEntityKey?: string;
};

export type AutoAdvice = {
  claims: { text: string; evidenceIds: string[] }[];
  missing: string[];
  ops: AutoFlowPatchOp[];
  tool?: { name: 'run_replay_diff'; targetRunId: string };
  summary?: string;
  degraded?: boolean;
  reply?: string;
  questions?: string[];
  blueprintPatch?: AutoBlueprintPatch;
  seedDataset?: AutoSeedDataset;
  suggestSwarmScout?: { query: string; reason: string };
};

export type AutoModelEvalSummary = {
  slot: string;
  passRate: number;
  avgScore: number;
  avgLatencyMs: number;
  passed: number;
  failed: number;
};

export type AutoModelEvalRunResponse = {
  dossierId?: string;
  dataset?: string;
  revision?: number;
  runSeq?: number;
  mode?: string;
  totalCases: number;
  passedCount: number;
  failedCount: number;
  passRate: number;
  durationMs?: number;
  inserted?: number;
  modelSummary: AutoModelEvalSummary[];
  cases: Array<Record<string, unknown>>;
};

export type SwarmAdoptMode = 'inspire_ir' | 'extract_script' | 'wrap_repo';

export type SwarmScoutRepo = {
  fullName: string;
  url: string;
  stars: number;
  license?: string | null;
  language?: string | null;
  description?: string | null;
  coreFiles: string[];
  architectureSummary: string;
  recommendedMode: SwarmAdoptMode;
  suggestedNodes: string[];
};

export type SwarmFastScoutResponse = {
  scoutId: string;
  mode: 'fast_github';
  query: string;
  summary: string;
  repos: SwarmScoutRepo[];
};

export type SwarmFullScoutResponse = {
  mode: 'full_swarm';
  delegationId: string;
  runId?: string;
  researchDossierId?: string;
  status: string;
  question?: string;
  message?: string;
};

export type SwarmScoutResponse = SwarmFastScoutResponse | SwarmFullScoutResponse;

export type SwarmStatusDelegation = {
  delegationId: string;
  state?: string;
  status?: string;
  runState?: string;
  question?: string;
  runId?: string;
  researchDossierId?: string;
  createdAt?: string;
  repos?: SwarmScoutRepo[];
  reportExcerpt?: string;
};

export type SwarmAdoptRequest = {
  repoFullName: string;
  repoUrl: string;
  architectureSummary: string;
  coreFiles: string[];
  adoptMode: SwarmAdoptMode;
  userGoal: string;
};

export type SwarmAdoptResponse = {
  adoptMode: SwarmAdoptMode;
  repoFullName: string;
  programHash?: string;
  scriptPreview?: string;
  advice: AutoAdvice;
};

export type AutoRiskReport = {
  kind: 'automation_risk';
  id: string;
  incidentId: string;
  runId: string;
  dossierId: string;
  dossierTitle: string;
  flowVersion: number;
  nodeId: string;
  ruleId: string;
  entityKey: string;
  severity: 'warning' | 'critical';
  title: string;
  score: number;
  threshold: number;
  unit: string;
  at: string;
  readAt: string | null;
  href: string;
};

export type AutoIncidentDetail = {
  report: AutoRiskReport;
  bundle: AutoOnCallBundle | null;
  overlay: AutoCanvasOverlay | null;
  ir: AutoFlowIR;
  issues?: AutoIssue[];
};

export type AutoSysGraph = {
  nodes: { id: string; kind: string; title: string; dossierId?: string; bench?: string }[];
  edges: { id: string; from: string; to: string; kind: string }[];
};

export type AutoSysPacket = {
  id: string;
  kind: string;
  at: string;
  sourceTable: string;
  sourceKey: string;
  action: string;
  state?: string;
  dossierId: string;
  bench: string;
  runId?: string;
  summary: string;
  href?: string;
};

export type AutoPage<T> = { items: T[]; nextCursor: string | null };

/** 兼容 flat intersection（§6）与 nested overlay.mode 对象两种线格式，统一规整为 flat AutoCanvasOverlay。 */
export function normalizeOverlay(raw: any): AutoCanvasOverlay | null {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.mode === 'object' && raw.mode !== null && typeof raw.mode.mode === 'string') {
    const { mode: nested, ...rest } = raw;
    return { ...rest, ...nested } as AutoCanvasOverlay;
  }
  return raw as AutoCanvasOverlay;
}

export const LANE_OF_KIND: Record<AutoNodeKind, AutoLane> = {
  source_table: 'ingest',
  source_http: 'ingest',
  source_sys_events: 'ingest',
  filter: 'clean',
  derive: 'analyze',
  lookup_baseline: 'analyze',
  python_sandbox: 'analyze',
  window_agg: 'aggregate',
  group_agg: 'aggregate',
  rule_eval: 'alert',
  alert_sink: 'alert',
};

export const LANE_ORDER: readonly AutoLane[] = ['ingest', 'clean', 'analyze', 'aggregate', 'alert'];
export const LANE_META: Record<AutoLane, { no: string; label: string; en: string }> = {
  ingest: { no: '01', label: '接入', en: 'INGEST' },
  clean: { no: '02', label: '清洗', en: 'CLEAN' },
  analyze: { no: '03', label: '算子', en: 'ANALYZE' },
  aggregate: { no: '04', label: '汇总', en: 'AGGREGATE' },
  alert: { no: '05', label: '预警', en: 'ALERT' },
};

const qs = (params: Record<string, string | number | undefined | null>) => {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
};

const flowPath = (dossierId: string, sub = '') =>
  `/v1/automation/flows/${encodeURIComponent(dossierId)}${sub}`;

const get = (path: string) => request('GET', path);
const post = (path: string, body: unknown, key?: string) => request('POST', path, body, key);
const patch = (path: string, body: unknown, key?: string) => request('PATCH', path, body, key);

export type AutoTemplateSlug =
  | 'aviation-risk'
  | 'opensky'
  | 'ai-pulse'
  | 'bettafish-radar'
  | 'model-eval-arena'
  | 'cache-audit-mesh';

export const autoApi = {
  createFlow: (body: string | { title?: string; existingDossierId?: string }) =>
    post('/v1/automation/flows', typeof body === 'string' ? { title: body } : body) as Promise<{
      dossierId: string;
      rev: number;
      hash: string;
    }>,

  ensureTemplate: (slug: AutoTemplateSlug) =>
    post(`/v1/automation/templates/${encodeURIComponent(slug)}/ensure`, {}) as Promise<
      AutoJob | { dossierId: string; version: number; jobId?: string }
    >,

  getJob: (jobId: string) =>
    get(`/v1/automation/jobs/${encodeURIComponent(jobId)}`) as Promise<AutoJob>,

  async pollJob(
    jobId: string,
    opts?: { signal?: AbortSignal; maxWaitMs?: number; onTick?: (job: AutoJob) => void },
  ): Promise<AutoJob> {
    const gen = sessionGeneration();
    const start = Date.now();
    const maxWait = opts?.maxWaitMs ?? 120_000;
    const delays = [1000, 2000, 5000];
    let step = 0;
    while (true) {
      if (opts?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (gen !== sessionGeneration()) throw new Error('会话已变化');
      const job = await autoApi.getJob(jobId);
      opts?.onTick?.(job);
      if (job.state === 'succeeded' || job.state === 'failed') return job;
      if (Date.now() - start > maxWait) throw new Error('任务轮询超时，请稍后刷新查看。');
      const wait = delays[Math.min(step, delays.length - 1)];
      step++;
      await new Promise<void>((resolve, reject) => {
        const t = window.setTimeout(resolve, wait);
        opts?.signal?.addEventListener(
          'abort',
          () => {
            window.clearTimeout(t);
            reject(new DOMException('Aborted', 'AbortError'));
          },
          { once: true },
        );
      });
    }
  },

  getFlow: (dossierId: string, params?: { ver?: number; rev?: number }) =>
    get(flowPath(dossierId) + qs(params ?? {})) as Promise<AutoFlowDetail>,

  listVersions: (dossierId: string, params?: { cursor?: string; limit?: number }) =>
    get(flowPath(dossierId, '/versions') + qs(params ?? {})) as Promise<
      AutoPage<{ version: number; hash: string; at: string }>
    >,

  listRuns: (dossierId: string, params?: { cursor?: string; limit?: number }) =>
    get(flowPath(dossierId, '/runs') + qs(params ?? {})) as Promise<AutoPage<AutoRunSummary>>,

  applyPatch: (
    dossierId: string,
    patch: { baseVersion: number | null; expectedRev: number; ops: AutoFlowPatchOp[] },
  ) =>
    post(flowPath(dossierId, '/patches'), patch) as Promise<{
      rev: number;
      hash: string;
      changedIds: string[];
      issues: AutoIssue[];
    }>,

  startRun: (
    dossierId: string,
    body: { mode: 'dry_run'; rev: number; sampleRunId?: string; limit?: number } | { mode: 'live'; version: number },
  ) => post(flowPath(dossierId, '/runs'), body) as Promise<AutoJob>,

  getRun: async (dossierId: string, runId: string) => {
    const res = (await get(flowPath(dossierId, `/runs/${encodeURIComponent(runId)}`))) as any;
    return {
      ...res,
      overlay: normalizeOverlay(res?.overlay),
    } as AutoRunSummary & {
      overlay: AutoCanvasOverlay | null;
      manifestStatus?: string;
      coverage?: Record<string, unknown>;
    };
  },

  ingest: (dossierId: string, body: { batchId: string; records: Record<string, unknown>[] }) =>
    post(flowPath(dossierId, '/ingest'), body, body.batchId) as Promise<{
      jobId?: string;
      runId?: string;
      runIds?: string[];
      accepted: number;
      duplicates: number;
      state: string;
    }>,

  getNodeTraces: (
    dossierId: string,
    runId: string,
    nodeId: string,
    params?: { entityKey?: string; uid?: string; cursor?: string },
  ) =>
    get(
      flowPath(dossierId, `/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/traces`) +
        qs(params ?? {}),
    ) as Promise<AutoPage<{ trace: AutoTraceRef; steps: AutoCellTransformStep[] }>>,

  getTapRows: (
    dossierId: string,
    runId: string,
    nodeId: string,
    tapId: string,
    cursor?: string,
  ) =>
    get(
      flowPath(
        dossierId,
        `/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/taps/${encodeURIComponent(tapId)}`,
      ) + qs({ cursor }),
    ) as Promise<{
      state: string;
      droppedRows: number;
      page: AutoPage<{ _row_uid: string; values: Record<string, AutoScalar> }>;
    }>,

  addLabel: (
    dossierId: string,
    body: {
      runId: string;
      ruleId: string;
      entityKey: string;
      label: 'golden_tp' | 'fp' | 'positive' | 'negative';
      reason: string;
      evidenceRef?: string;
      expectedRevision: number;
    },
  ) => post(flowPath(dossierId, '/labels'), body) as Promise<{ revision: number; labelEpoch: number }>,

  startReplay: (
    dossierId: string,
    body: {
      rev: number;
      baseVersion: number | null;
      target?: { runId: string; ruleId: string; entityKey: string };
    },
  ) => post(flowPath(dossierId, '/replays'), body) as Promise<AutoJob>,

  getReplay: async (dossierId: string, diffId: string, runId?: string) => {
    const res = (await get(flowPath(dossierId, `/replays/${encodeURIComponent(diffId)}`) + qs({ runId }))) as any;
    return {
      summary: res.summary as AutoReplayDiff,
      ...(res.overlay ? { overlay: normalizeOverlay(res.overlay) ?? undefined } : {}),
    };
  },

  getReplayEntities: (
    dossierId: string,
    diffId: string,
    params?: { before?: AutoVerdict; after?: AutoVerdict; cursor?: string },
  ) =>
    get(flowPath(dossierId, `/replays/${encodeURIComponent(diffId)}/entities`) + qs(params ?? {})) as Promise<
      AutoPage<AutoTransition>
    >,

  publish: (
    dossierId: string,
    body: { rev: number; baseVersion: number | null; diffId: string; draftHash: string },
  ) =>
    post(flowPath(dossierId, '/publish'), body) as Promise<{
      flowVersion: number;
      hash: string;
      publishedAt: string;
    }>,

  getIncident: async (
    dossierId: string,
    incidentId: string,
    params: { run: string; ver: number; focusNode: string; entity: string },
  ) => {
    const res = (await get(flowPath(dossierId, `/incidents/${encodeURIComponent(incidentId)}`) + qs(params))) as any;
    return {
      ...res,
      overlay: normalizeOverlay(res?.overlay),
    } as AutoIncidentDetail;
  },

  chat: (
    dossierId: string,
    body: {
      threadId?: string;
      message: string;
      rev: number;
      incidentId?: string;
      runId?: string;
      selectionContext?: AutoSelectionContext;
    },
  ) => post(flowPath(dossierId, '/chat'), body) as Promise<AutoJob>,

  runModelEval: (
    dossierId: string,
    opts?: { caseLimit?: number; promptHint?: string },
  ) => post(flowPath(dossierId, '/eval/run'), opts ?? {}) as Promise<AutoModelEvalRunResponse>,

  scoutSwarmRepos: (
    dossierId: string,
    body: { query: string; mode?: 'fast_github' | 'full_swarm' },
  ) => post(flowPath(dossierId, '/swarm/scout'), body) as Promise<SwarmScoutResponse>,

  getSwarmScoutStatus: (dossierId: string) =>
    get(flowPath(dossierId, '/swarm/status')) as Promise<{
      dossierId?: string;
      items: SwarmStatusDelegation[];
    }>,

  adoptSwarmRepo: (dossierId: string, body: SwarmAdoptRequest) =>
    post(flowPath(dossierId, '/swarm/adopt'), body) as Promise<SwarmAdoptResponse>,

  ensureSystemTopology: () =>
    post('/v1/automation/system/ensure', {}) as Promise<{ dossierId: string }>,

  getSystemTopology: async (params?: { since?: string; windowSec?: number }) => {
    const res = (await get('/v1/automation/system/topology' + qs(params ?? {}))) as any;
    return {
      graph: res.graph as AutoSysGraph,
      overlay: normalizeOverlay(res.overlay) as AutoCanvasOverlay,
      reset: res.reset,
    };
  },

  getSystemPackets: (elementId: string, cursor?: string) =>
    get('/v1/automation/system/packets' + qs({ elementId, cursor })) as Promise<AutoPage<AutoSysPacket>>,

  compileCockpit: (dossierId: string, body?: AutomationCockpit.CompileCockpitRequest) =>
    post(flowPath(dossierId, '/cockpit/compile'), body ?? {}) as Promise<AutomationCockpit.CompileCockpitResponse>,

  getCockpitFrame: (
    dossierId: string,
    params?: { runId?: string; entityKey?: string; ver?: number; rev?: number },
  ) =>
    get(flowPath(dossierId, '/cockpit/frame') + qs(params ?? {})) as Promise<AutomationCockpit.CockpitFrameResponse>,

  patchCockpitBlueprint: (
    dossierId: string,
    body: AutomationCockpit.PatchBlueprintRequest & {
      centerpieceKind?: AutomationCockpit.CenterpieceKind;
      dockKinds?: AutomationCockpit.DockWidgetKind[];
    },
  ) =>
    patch(flowPath(dossierId, '/cockpit/blueprint'), body) as Promise<{
      blueprint: AutomationCockpit.CockpitBlueprint;
      profile: AutomationCockpit.DryRunProfile;
    }>,

  seedCockpitTable: (dossierId: string, seedDataset: AutoSeedDataset) =>
    post(flowPath(dossierId, '/cockpit/seed'), seedDataset) as Promise<{
      inserted: number;
      dataset: string;
    }>,

  subscribeCockpitStream: (
    dossierId: string,
    opts: { runId?: string; entityKey?: string; ver?: number; rev?: number; signal?: AbortSignal } | undefined,
    handlers: CockpitStreamHandlers,
  ): (() => void) => {
    const ac = new AbortController();
    const externalSignal = opts?.signal;
    const onExternalAbort = () => ac.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        ac.abort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const path =
      flowPath(dossierId, '/cockpit/stream') +
      qs({
        runId: opts?.runId,
        entityKey: opts?.entityKey,
        ver: opts?.ver,
        rev: opts?.rev,
      });

    let lastEventId = 0;
    const retryDelays = [1500, 3000, 5000];
    let retryStep = 0;

    const dispatchBlock = (rawBlock: string) => {
      if (!rawBlock.trim()) return;
      let eventName = 'message';
      const dataLines: string[] = [];
      for (const rawLine of rawBlock.split(/\r?\n/)) {
        if (!rawLine || rawLine.startsWith(':')) continue;
        const colon = rawLine.indexOf(':');
        const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
        let value = colon === -1 ? '' : rawLine.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'event') eventName = value;
        else if (field === 'data') dataLines.push(value);
        else if (field === 'id') {
          const parsedId = Number(value);
          if (Number.isFinite(parsedId)) lastEventId = parsedId;
        }
      }
      if (dataLines.length === 0) return;
      const payloadStr = dataLines.join('\n');
      try {
        const parsed = JSON.parse(payloadStr);
        if (eventName === 'init') {
          handlers.onInit?.(parsed as CockpitStreamInitPayload);
        } else if (eventName === 'frame' || eventName === 'message') {
          handlers.onFrame(parsed as AutomationCockpit.CockpitFrame);
        }
      } catch {
        // Ignore malformed partial SSE chunk cleanly
      }
    };

    const run = async () => {
      while (!ac.signal.aborted) {
        handlers.onStatus?.('connecting');
        try {
          const res = await readEventStream(path, ac.signal, lastEventId);
          if (!res.ok || !res.body) {
            if (res.status >= 400 && res.status < 500) {
              if (res.status === 422) {
                handlers.onStatus?.('closed', `HTTP ${res.status}`);
              } else {
                handlers.onStatus?.('error', `HTTP ${res.status}`);
              }
              break;
            }
            throw new Error(`HTTP ${res.status}`);
          }
          retryStep = 0;
          handlers.onStatus?.('live');

          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';

          while (!ac.signal.aborted) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const parts = buffer.split(/\r?\n\r?\n/);
            buffer = parts.pop() ?? '';
            for (const block of parts) {
              dispatchBlock(block);
            }
          }
          if (buffer.trim()) dispatchBlock(buffer);
        } catch (err) {
          if (ac.signal.aborted) break;
          const msg = err instanceof Error ? err.message : 'SSE 连接中断';
          handlers.onStatus?.('error', msg);
        }

        if (ac.signal.aborted) break;
        const waitMs = retryDelays[Math.min(retryStep, retryDelays.length - 1)];
        retryStep += 1;
        await new Promise<void>(resolve => {
          const t = window.setTimeout(resolve, waitMs);
          ac.signal.addEventListener(
            'abort',
            () => {
              window.clearTimeout(t);
              resolve();
            },
            { once: true },
          );
        });
      }
      handlers.onStatus?.('closed');
    };

    void run();

    return () => {
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
      ac.abort();
    };
  },
};
