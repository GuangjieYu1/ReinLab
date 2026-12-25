/**
 * 56 · AUTO 自动化引擎工作台后台 worker（Batch 1）。
 *
 * 任务生命周期严格遵循「短事务认领 → 事务外重计算/CAS/沙箱/Magpie → 事务 B 校验
 * generation/租约/版本/输入摘要后原子写回并标终态」。外部 I/O 绝不占用 PG 事务；
 * 进程崩溃依赖 auto_job 租约恢复，wake 只负责加速。
 */
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { Automation } from "@reinlab/contracts";
import type { Database } from "../../db/database";
import { ApiFailure } from "../../api/errors";
import {
  canonicalJson,
  hashCanonical,
  isUuid,
  isoOf,
  messageOf,
  riskDeepLink,
  sha256Hex,
  uuidFromSeed,
} from "../common";
import { CasStore, registerCasFile, type CasPutResult } from "../trace/cas";
import {
  executeFlow,
  sourceRecordUid,
  type DatasetRecord,
  type EngineNotification,
  type EngineResult,
  type TapCapture,
} from "../engine/engine";
import type { PythonSandboxRuntime } from "../engine/python";
import type { LabExecRunner } from "../../kernel/lab-exec";
import {
  assertFlowWritable,
  getRevisionRow,
  loadFlowContext,
  syncFlowScheduleTx,
  type RevisionRow,
} from "../service";
import {
  computeCurrentBasisOn,
  executeReplay,
  type ArchivedResult,
  type FrozenManifest,
  type ReplayTransitionRow,
} from "../replay/replay";
import { SideTapWriter, enqueueTapCaptures, tapRowForDb } from "../sentinels/taps";
import {
  weekdayOfDate,
  built_in_aviation_scenario_v1,
  leadBucketOf,
  packTimeseriesRows,
} from "../templates/aviation-pack";
import {
  combinePublicFeedStatuses,
  datasetKeyForConnector,
  fetchPublicFeed,
  type PublicConnector,
  type PublicFeedOptions,
  type PublicFeedRecord,
  type PublicFeedRequest,
  type PublicFeedResult,
  type PublicFetchLike,
  type PublicFetchStatus,
} from "../connectors/public-feeds";
import {
  buildInitialCacheAuditMeshRecords,
  CACHE_AUDIT_MESH_DATASET,
  isPublicTemplateSlug,
  publicTemplateBySlug,
} from "../templates/public-templates";
import { buildInitialEvalArenaRecords, EVAL_ARENA_DATASET } from "../cockpit/eval-runner";
import { profileFlowExecution } from "../cockpit/profiler";
import { compileCockpitBlueprint } from "../cockpit/compiler";
import { projectCockpitFrame } from "../cockpit/binding-resolver";
import {
  dueSlotsUntil,
  nextCronSlot,
  parseCron,
  slotKeyOf,
} from "./cron";
import { loadIncidentContext, referenceTextForBundle } from "../assistant/bundle";
import {
  BUNDLE_MAX_UTF8_BYTES,
  bundleBytes,
  callMagpieAdvice,
  compactBundle,
  designSystemPrompt,
  incidentSystemPrompt,
  sanitizeModelOutput,
  validateCandidateForExecution,
  type MagpieChatTurn,
  type MagpieJsonPort,
} from "../assistant/oncall";
import { loadCachedBlueprint } from "../cockpit/compiler";
import type { AlertStateSnapshot } from "../alerts/fsm";

const DAY_MS = 86_400_000;
const daysFromNow = (days: number) => new Date(Date.now() + days * DAY_MS).toISOString();

export type AutomationWorkerDeps = {
  db: Database;
  kernelHome?: string;
  magpieChatJson?: MagpieJsonPort;
  labExecRunner?: LabExecRunner;
  dockerHost?: string;
  pollMs?: number;
  leaseMs?: number;
  publicFetch?: PublicFetchLike;
  publicFeedOptions?: PublicFeedOptions;
  logger?: (entry: Record<string, unknown>) => void;
};

export type AutomationWorker = {
  start(): Promise<void>;
  stop(): void;
  wake(): void;
  tick(): Promise<void>;
};

type ClaimedJob = {
  jobId: string;
  dossierId: string;
  kind: string;
  payload: Record<string, unknown>;
  generation: string;
  leaseUntil: string | null;
};

type WorkerContext = {
  db: Database;
  kernelHome?: string;
  magpieChatJson?: MagpieJsonPort;
  labExecRunner?: LabExecRunner;
  dockerHost?: string;
  leaseMs: number;
  tapWriter: SideTapWriter;
  log: (entry: Record<string, unknown>) => void;
  publicFetch?: PublicFetchLike;
  publicFeedOptions?: PublicFeedOptions;
};

type Row = Record<string, any>;

type TimeseriesDbRow = {
  dataset: string;
  source_key: string;
  revision: number;
  event_time: Date | string;
  available_at: Date | string;
  entity_key: string;
  metric: string;
  value: number;
  unit: string;
  payload: Record<string, unknown> | null;
  content_hash: string;
};

type TimeseriesInsertRow = {
  dataset: string;
  sourceKey: string;
  revision: number;
  eventTime: string;
  availableAt: string;
  entityKey: string;
  metric: string;
  value: number;
  unit: string;
  payload: Record<string, unknown>;
  contentHash: string;
};

function issueFromError(error: unknown): Automation.Issue[] {
  if (error instanceof ApiFailure) {
    const raw = Array.isArray(error.extra?.issues) ? (error.extra!.issues as unknown[]) : [];
    const parsed = raw
      .map((entry) => Automation.Issue.safeParse(entry))
      .filter(
        (entry): entry is { success: true; data: Automation.Issue } => entry.success,
      )
      .map((entry) => entry.data);
    if (parsed.length) return parsed;
    return [
      {
        code: (error.code || "JOB_FAILED").slice(0, 120),
        message: error.message.slice(0, 1000),
        retryable: false,
      },
    ];
  }
  return [
    {
      code: "JOB_FAILED",
      message: messageOf(error).slice(0, 1000) || "任务执行失败。",
      retryable: false,
    },
  ];
}

function payloadRunId(payload: Record<string, unknown>): string | null {
  return typeof payload.runId === "string" && isUuid(payload.runId) ? payload.runId : null;
}

function payloadDiffId(payload: Record<string, unknown>): string | null {
  return typeof payload.diffId === "string" && isUuid(payload.diffId) ? payload.diffId : null;
}

function datasetsForIr(ir: Automation.FlowIR): string[] {
  const sets = new Set<string>();
  for (const node of ir.nodes) {
    if (node.kind === "source_table") sets.add(node.config.dataset);
    if (node.kind === "lookup_baseline") sets.add(node.config.dataset);
  }
  return [...sets].sort();
}

function sourceDatasetsForIr(ir: Automation.FlowIR): Set<string> {
  const sets = new Set<string>();
  for (const node of ir.nodes) {
    if (node.kind === "source_table") sets.add(node.config.dataset);
    if (node.kind === "source_http")
      sets.add(datasetKeyForConnector(node.config.connector));
  }
  return sets;
}

function baselinesForIr(ir: Automation.FlowIR): { dataset: string; maxAgeSec: number }[] {
  const seen = new Map<string, number>();
  for (const node of ir.nodes) {
    if (node.kind !== "lookup_baseline") continue;
    seen.set(node.config.dataset, Math.max(seen.get(node.config.dataset) ?? 0, node.config.maxAgeSec));
  }
  return [...seen.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([dataset, maxAgeSec]) => ({ dataset, maxAgeSec }));
}

function schemasForIr(ir: Automation.FlowIR): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const node of ir.nodes) {
    if (node.kind === "source_table") out[node.config.dataset] = node.config.fields;
    if (node.kind === "source_http")
      out[datasetKeyForConnector(node.config.connector)] = node.config.fields;
    if (node.kind === "lookup_baseline" && out[node.config.dataset] === undefined) {
      out[node.config.dataset] = {
        kind: "lookup_baseline",
        keys: node.config.keys,
        time: node.config.time,
        value: node.config.value,
      };
    }
  }
  return out;
}

function rowToDatasetRecord(row: TimeseriesDbRow, dataset: string): DatasetRecord {
  let payload: Record<string, unknown> = {};
  if (row.payload && typeof row.payload === "object" && !Array.isArray(row.payload)) {
    payload = row.payload;
  } else if (typeof row.payload === "string") {
    try {
      const parsed = JSON.parse(row.payload);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      payload = {};
    }
  }
  const sourceKey = String(row.source_key);
  const revision = Number(row.revision);
  return {
    dataset,
    sourceKey,
    revision,
    eventTime: isoOf(row.event_time),
    availableAt: isoOf(row.available_at),
    entityKey: String(row.entity_key),
    metric: String(row.metric),
    value: Number(row.value),
    unit: String(row.unit),
    payload,
    contentHash: String(row.content_hash),
    uid: sourceRecordUid(dataset, sourceKey, revision),
  };
}

async function loadDatasets(
  db: Database,
  accountId: string,
  dossierId: string,
  datasets: string[],
  asOf: string,
  options: { limit?: number; sourceDatasets?: Set<string> } = {},
): Promise<Record<string, DatasetRecord[]>> {
  const out: Record<string, DatasetRecord[]> = {};
  for (const dataset of datasets) out[dataset] = [];
  if (!datasets.length) return out;
  const rows = await db.withAccountSnapshot(accountId, async (client) => {
    const result = await client.query(
      `select dataset,source_key,revision,event_time,available_at,entity_key,metric,
              value,unit,payload,content_hash
         from auto_timeseries_record
        where account_id=$1 and dossier_id=$2 and dataset = any($3::text[])
          and available_at <= $4::timestamptz
        order by dataset asc, event_time asc, source_key asc, revision asc`,
      [accountId, dossierId, datasets, asOf],
    );
    return result.rows as TimeseriesDbRow[];
  });
  for (const row of rows) {
    const dataset = String(row.dataset);
    if (!out[dataset]) out[dataset] = [];
    out[dataset]!.push(rowToDatasetRecord(row, dataset));
  }
  if (options.limit && options.limit > 0) {
    let remaining = options.limit;
    const sourceDatasets = options.sourceDatasets ?? new Set(datasets);
    for (const dataset of [...sourceDatasets].sort()) {
      if (remaining <= 0) {
        if (out[dataset]) out[dataset] = [];
        continue;
      }
      const list = out[dataset] ?? [];
      const kept = list.slice(-remaining);
      out[dataset] = kept;
      remaining -= kept.length;
    }
  }
  return out;
}

function sliceFrozenDatasets(
  datasets: Record<string, DatasetRecord[]>,
  sourceDatasets: Set<string>,
  limit?: number,
): Record<string, DatasetRecord[]> {
  const cloned: Record<string, DatasetRecord[]> = {};
  for (const [dataset, rows] of Object.entries(datasets)) cloned[dataset] = [...rows];
  if (limit && limit > 0) {
    let remaining = limit;
    for (const dataset of [...sourceDatasets].sort()) {
      const list = cloned[dataset] ?? [];
      const kept = list.slice(-remaining);
      cloned[dataset] = kept;
      remaining -= kept.length;
      if (remaining <= 0) break;
    }
  }
  return cloned;
}

async function loadFsmBefore(
  db: Database,
  accountId: string,
  dossierId: string,
  namespace: string,
): Promise<Record<string, AlertStateSnapshot>> {
  const rows = await db.withAccountSnapshot(accountId, async (client) => {
    const result = await client.query(
      `select rule_id,entity_key,state,votes,counters,last_seen,last_notify,
              last_deviation,incident_id,policy_hash
         from auto_alert_state
        where account_id=$1 and dossier_id=$2 and namespace=$3`,
      [accountId, dossierId, namespace],
    );
    return result.rows;
  });
  const out: Record<string, AlertStateSnapshot> = {};
  for (const row of rows) {
    const countersRaw = (row.counters ?? {}) as Record<string, unknown>;
    const votesRaw = Array.isArray(row.votes) ? (row.votes as unknown[]) : [];
    const state: AlertStateSnapshot = {
      state: row.state as AlertStateSnapshot["state"],
      votes: votesRaw as AlertStateSnapshot["votes"],
      counters: {
        recoverStreak: Number(countersRaw.recoverStreak ?? 0),
        lastNotifiedDeviation: Number(countersRaw.lastNotifiedDeviation ?? 0),
        suppressedCount: Number(countersRaw.suppressedCount ?? 0),
        transitionTimes: Array.isArray(countersRaw.transitionTimes)
          ? countersRaw.transitionTimes.map((x) => String(x))
          : [],
        processedObservationIds: Array.isArray(countersRaw.processedObservationIds)
          ? countersRaw.processedObservationIds.map((x) => String(x))
          : [],
      },
      lastSeen: row.last_seen ? isoOf(row.last_seen) : null,
      lastNotify: row.last_notify ? isoOf(row.last_notify) : null,
      lastDeviation:
        row.last_deviation === null || row.last_deviation === undefined
          ? null
          : Number(row.last_deviation),
      incidentId: row.incident_id ? String(row.incident_id) : null,
      policyHash: String(row.policy_hash),
    };
    out[`${String(row.rule_id)}\u0000${String(row.entity_key)}`] = state;
  }
  return out;
}

async function loadPrograms(
  db: Database,
  accountId: string,
  dossierId: string,
  cas: CasStore,
): Promise<Record<string, string>> {
  const hashes = await db.withAccountSnapshot(accountId, async (client) => {
    const result = await client.query(
      `select distinct hash from auto_cas_ref
        where account_id=$1 and owner_type='program' and owner_id=$2
        order by hash`,
      [accountId, dossierId],
    );
    return result.rows.map((row) => String(row.hash));
  });
  const programs: Record<string, string> = {};
  for (const hash of hashes) {
    try {
      const bytes = await cas.getBytes(hash);
      programs[hash] = bytes.toString("utf8");
    } catch {
      /* 缺失源码由执行期结构化报 PROGRAM_NOT_REGISTERED */
    }
  }
  return programs;
}

type PublicManifestRequest = PublicFeedRequest & { rawRef?: string; rawBody?: string };

type PublicManifestSnapshot = {
  connector: PublicConnector;
  datasetKey: string;
  status: PublicFetchStatus;
  fetchedAt: string;
  sourceAt: string | null;
  httpStatus: number | null;
  latencyMs: number;
  retryAfterSec?: number;
  failures: string[];
  coverage: Record<string, unknown>;
  recordsCount: number;
  effectiveRecords: number;
  requests: PublicManifestRequest[];
  rawRefs: string[];
};

type PreparedPublicSources = {
  datasetKey: string;
  datasets: Record<string, DatasetRecord[]>;
  snapshots: PublicManifestSnapshot[];
  summaries: Record<string, Record<string, unknown>>;
  summaryByConnector: Record<string, Record<string, unknown>>;
  rawFiles: CasPutResult[];
  issues: Automation.Issue[];
  overallStatus: PublicFetchStatus | null;
};

function publicRecordToDataset(record: PublicFeedRecord, datasetKey: string): DatasetRecord {
  return {
    dataset: datasetKey,
    sourceKey: record.sourceKey,
    revision: record.revision,
    eventTime: record.eventTime,
    availableAt: record.availableAt,
    entityKey: record.entityKey,
    metric: record.metric,
    value: record.value,
    unit: record.unit,
    payload: record.payload,
    contentHash: record.contentHash,
    uid: sourceRecordUid(datasetKey, record.sourceKey, record.revision),
  };
}

function summarizePublicSnapshot(snapshot: PublicManifestSnapshot): Record<string, unknown> {
  return {
    connector: snapshot.connector,
    datasetKey: snapshot.datasetKey,
    status: snapshot.status,
    fetchedAt: snapshot.fetchedAt,
    sourceAt: snapshot.sourceAt,
    httpStatus: snapshot.httpStatus,
    latencyMs: snapshot.latencyMs,
    ...(snapshot.retryAfterSec !== undefined ? { retryAfterSec: snapshot.retryAfterSec } : {}),
    failures: snapshot.failures.slice(0, 20),
    coverage: snapshot.coverage,
    recordsCount: snapshot.recordsCount,
    effectiveRecords: snapshot.effectiveRecords,
    requestCount: snapshot.requests.length,
    requests: snapshot.requests.map((req) => {
      const { rawBody: _rawBody, ...rest } = req;
      return rest;
    }),
  };
}

function sourceConnectorsOfIr(ir: Automation.FlowIR): Array<{ connector: PublicConnector; nodeIds: string[] }> {
  const map = new Map<PublicConnector, string[]>();
  for (const node of ir.nodes) {
    if (node.kind !== "source_http") continue;
    const list = map.get(node.config.connector) ?? [];
    list.push(node.id);
    map.set(node.config.connector, list);
  }
  return [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([connector, nodeIds]) => ({ connector, nodeIds }));
}

async function preparePublicSources(
  ctx: WorkerContext,
  accountId: string,
  ir: Automation.FlowIR,
  cas: CasStore,
): Promise<PreparedPublicSources> {
  const connectors = sourceConnectorsOfIr(ir);
  const slice: PreparedPublicSources = {
    datasetKey: "",
    datasets: {},
    snapshots: [],
    summaries: {},
    summaryByConnector: {},
    rawFiles: [],
    issues: [],
    overallStatus: connectors.length ? "ok" : null,
  };
  if (!connectors.length) return slice;
  const results: PublicFeedResult[] = [];
  for (const entry of connectors) {
    const result = await fetchPublicFeed(entry.connector, {
      ...(ctx.publicFeedOptions ?? {}),
      ...(ctx.publicFetch ? { fetch: ctx.publicFetch } : {}),
    });
    results.push(result);
    const datasetKey = datasetKeyForConnector(entry.connector);
    const requests: PublicManifestRequest[] = [];
    const rawRefs: string[] = [];
    for (const req of result.requests) {
      const copy: PublicManifestRequest = { ...req };
      if (req.ok && req.bodyText !== undefined) {
        const written = await cas.putRawText(req.bodyText);
        copy.rawRef = written.hash;
        copy.rawBody = req.bodyText;
        rawRefs.push(written.hash);
        slice.rawFiles.push(written);
      }
      requests.push(copy);
    }
    const snapshot: PublicManifestSnapshot = {
      connector: entry.connector,
      datasetKey,
      status: result.status,
      fetchedAt: result.fetchedAt,
      sourceAt: result.sourceAt,
      httpStatus: result.httpStatus,
      latencyMs: result.latencyMs,
      ...(result.retryAfterSec !== undefined ? { retryAfterSec: result.retryAfterSec } : {}),
      failures: result.failures,
      coverage: result.coverage,
      recordsCount: result.records.length,
      effectiveRecords: result.status === "ok" ? result.records.length : 0,
      requests,
      rawRefs,
    };
    slice.snapshots.push(snapshot);
    slice.datasets[datasetKey] =
      result.status === "ok"
        ? result.records.map((record) => publicRecordToDataset(record, datasetKey))
        : [];
    const summary = summarizePublicSnapshot(snapshot);
    slice.summaries[datasetKey] = summary;
    slice.summaryByConnector[entry.connector] = summary;
    if (result.status !== "ok") {
      const nodeId = entry.nodeIds[0];
      slice.issues.push({
        code:
          result.status === "partial"
            ? "PUBLIC_SOURCE_PARTIAL"
            : result.status === "stale"
              ? "PUBLIC_SOURCE_STALE"
              : "PUBLIC_SOURCE_FAILED",
        ...(nodeId ? { nodeId } : {}),
        message: `公开源 ${entry.connector} 状态 ${result.status}：${(result.failures[0] ?? "无可用响应").slice(0, 700)}`,
        retryable: true,
      });
    }
  }
  slice.overallStatus = combinePublicFeedStatuses(results.map((result) => result.status));
  return slice;
}

function preparedFromManifest(manifest: FrozenManifest): PreparedPublicSources {
  const snapshots = (Array.isArray(manifest.publicSources)
    ? manifest.publicSources
    : []) as unknown as PublicManifestSnapshot[];
  const slice: PreparedPublicSources = {
    datasetKey: "",
    datasets: {},
    snapshots,
    summaries: {},
    summaryByConnector: {},
    rawFiles: [],
    issues: [],
    overallStatus: null,
  };
  if (!snapshots.length) return slice;
  const statuses: PublicFetchStatus[] = [];
  for (const snapshot of snapshots) {
    if (!snapshot || typeof snapshot !== "object") continue;
    const normalized: PublicManifestSnapshot = {
      connector: snapshot.connector,
      datasetKey: snapshot.datasetKey ?? datasetKeyForConnector(snapshot.connector),
      status: snapshot.status ?? "failed",
      fetchedAt: snapshot.fetchedAt ?? manifest.asOf,
      sourceAt: snapshot.sourceAt ?? null,
      httpStatus: snapshot.httpStatus ?? null,
      latencyMs: Number(snapshot.latencyMs ?? 0),
      ...(snapshot.retryAfterSec !== undefined ? { retryAfterSec: snapshot.retryAfterSec } : {}),
      failures: Array.isArray(snapshot.failures) ? snapshot.failures : [],
      coverage:
        snapshot.coverage && typeof snapshot.coverage === "object"
          ? (snapshot.coverage as Record<string, unknown>)
          : {},
      recordsCount: Number(snapshot.recordsCount ?? 0),
      effectiveRecords: Number(snapshot.effectiveRecords ?? 0),
      requests: Array.isArray(snapshot.requests)
        ? (snapshot.requests as PublicManifestRequest[])
        : [],
      rawRefs: Array.isArray(snapshot.rawRefs) ? snapshot.rawRefs : [],
    };
    statuses.push(normalized.status);
    const summary = summarizePublicSnapshot(normalized);
    slice.summaries[normalized.datasetKey] = summary;
    slice.summaryByConnector[normalized.connector] = summary;
    if (normalized.status !== "ok") {
      slice.issues.push({
        code:
          normalized.status === "partial"
            ? "PUBLIC_SOURCE_PARTIAL"
            : normalized.status === "stale"
              ? "PUBLIC_SOURCE_STALE"
              : "PUBLIC_SOURCE_FAILED",
        message: `公开源 ${normalized.connector} 状态 ${normalized.status}（冻结输入）`,
        retryable: true,
      });
    }
  }
  slice.overallStatus = statuses.length ? combinePublicFeedStatuses(statuses) : null;
  return slice;
}

function publicExtraFromPrepared(
  prepared: PreparedPublicSources | null,
): Record<string, unknown> {
  if (!prepared || prepared.overallStatus === null) return {};
  return {
    source_status: prepared.overallStatus,
    sourceStatus: prepared.overallStatus,
    source_statuses: prepared.summaryByConnector,
  };
}

function buildFrozenManifest(input: {
  accountId: string;
  dossierId: string;
  ir: Automation.FlowIR;
  asOf: string;
  runSeed: string;
  datasets: Record<string, DatasetRecord[]>;
  newObservationIds: string[] | null;
  fsmBefore: Record<string, AlertStateSnapshot>;
  programs: Record<string, string>;
  runtime: PythonSandboxRuntime;
  publicSources?: PublicManifestSnapshot[];
}): FrozenManifest {
  const schemas = schemasForIr(input.ir);
  const publicByDataset = new Map(
    (input.publicSources ?? []).map((snapshot) => [snapshot.datasetKey, snapshot]),
  );
  const datasetNames = [
    ...new Set([
      ...datasetsForIr(input.ir),
      ...Object.keys(input.datasets),
      ...[...publicByDataset.keys()],
    ]),
  ].sort();
  const sources: FrozenManifest["sources"] = datasetNames.map((dataset) => {
    const records = input.datasets[dataset] ?? [];
    const snapshot = publicByDataset.get(dataset);
    if (snapshot) {
      return {
        sourceId: dataset,
        queryHash: hashCanonical({
          v: 1,
          accountId: input.accountId,
          dossierId: input.dossierId,
          dataset,
          asOf: input.asOf,
          connector: snapshot.connector,
        }),
        observedAt: snapshot.fetchedAt,
        watermark: snapshot.sourceAt,
        schemaHash: hashCanonical(schemas[dataset] ?? { dataset }),
        rawRefs: snapshot.rawRefs,
        normalizedRefs:
          snapshot.status === "ok" ? [hashCanonical(records)] : [],
        status: snapshot.status,
      };
    }
    const watermark = records.length
      ? records.reduce((max, r) => (r.availableAt > max ? r.availableAt : max), records[0]!.availableAt)
      : null;
    return {
      sourceId: dataset,
      queryHash: hashCanonical({
        v: 1,
        accountId: input.accountId,
        dossierId: input.dossierId,
        dataset,
        asOf: input.asOf,
      }),
      observedAt: input.asOf,
      watermark,
      schemaHash: hashCanonical(schemas[dataset] ?? { dataset }),
      rawRefs: records.length
        ? [hashCanonical(records.map((r) => r.contentHash).sort())]
        : [],
      normalizedRefs: records.length ? [hashCanonical(records)] : [],
      status: records.length ? "ok" : "missing",
    };
  });
  return {
    v: 1,
    asOf: input.asOf,
    runSeed: input.runSeed,
    engineDigest: hashCanonical({ engine: "reinlab-automation-deterministic-engine-v1" }),
    irHash: hashCanonical(input.ir),
    sources,
    ...(input.publicSources ? { publicSources: input.publicSources as unknown as Array<Record<string, unknown>> } : {}),
    baselines: baselinesForIr(input.ir).map((entry) => ({
      dataset: entry.dataset,
      asOf: input.asOf,
      maxAgeSec: entry.maxAgeSec,
    })),
    windowStateRef: hashCanonical({ v: 1, windows: [] }),
    fsmBeforeRef: hashCanonical(input.fsmBefore),
    programs: Object.keys(input.programs).sort(),
    imageDigest: input.runtime.imageDigest ?? "local",
    clock: input.asOf,
    timezone: "UTC",
    frozenInputs: {
      datasets: input.datasets,
      newObservationIds: input.newObservationIds,
      fsmBefore: input.fsmBefore,
      programs: input.programs,
    },
  };
}

type RunArtifacts = {
  manifestCas: CasPutResult;
  resultCas: CasPutResult;
  nodeTracePuts: Map<string, CasPutResult>;
  archived: ArchivedResult;
};

async function writeRunArtifacts(
  cas: CasStore,
  runId: string,
  manifest: FrozenManifest,
  engineResult: EngineResult,
): Promise<RunArtifacts> {
  const manifestCas = await cas.putJson(manifest);
  const nodeTracePuts = new Map<string, CasPutResult>();
  const nodeTraceCas: Record<string, string> = {};
  for (const node of engineResult.nodes) {
    const put = await cas.putJson({
      v: 1,
      nodeId: node.nodeId,
      entries: node.traces,
    });
    nodeTracePuts.set(node.nodeId, put);
    nodeTraceCas[node.nodeId] = put.hash;
  }
  const archived: ArchivedResult = {
    v: 1,
    runId,
    summaryHash: engineResult.summaryHash,
    outcomes: engineResult.outcomes,
    notifications: engineResult.notifications,
    nodeTraceCas,
  };
  const resultCas = await cas.putJson(archived);
  return { manifestCas, resultCas, nodeTracePuts, archived };
}

function snapshotForNotification(
  notification: EngineNotification,
  engineResult: EngineResult,
  runId: string,
  dossierId: string,
  flowVersion: number,
): Record<string, unknown> {
  const state = engineResult.fsmAfter[`${notification.ruleId}\u0000${notification.entityKey}`];
  const votes = (state?.votes ?? [])
    .slice(-notification.rule.policy.n)
    .map((vote) => ({ at: vote.at, score: vote.score, hit: vote.hit }));
  const nodeId = notification.nodeId;
  const href = riskDeepLink({
    dossierId,
    runId,
    flowVersion,
    nodeId,
    entityKey: notification.entityKey,
    incidentId: notification.incidentId,
  });
  return {
    title: notification.title.slice(0, 500),
    score: notification.score,
    threshold: notification.rule.threshold,
    unit: notification.unit.slice(0, 64),
    severity:
      notification.deviation >= notification.rule.threshold ? "critical" : ("warning" as const),
    nodeId,
    ruleId: notification.ruleId,
    entityKey: notification.entityKey,
    flowVersion,
    href,
    votes,
    observationId: notification.observationId,
    kind: notification.kind,
    at: notification.at,
    eventTime: notification.eventTime,
    deviation: notification.deviation,
  };
}

type PersistRunResultInput = {
  accountId: string;
  dossierId: string;
  runId: string;
  ir: Automation.FlowIR;
  engineResult: EngineResult;
  artifacts: RunArtifacts;
  persistNamespace: string | null;
  flowVersion: number;
  expected: { rev: number; irHash: string; version: number | null; mode: string };
  requireActiveVersion: boolean;
  runIssues?: Automation.Issue[];
  publicRawFiles?: CasPutResult[];
  job?: { jobId: string; generation: string; resultExtra?: Record<string, unknown> } | null;
};

async function persistRunResultTx(
  client: pg.PoolClient,
  input: PersistRunResultInput,
): Promise<void> {
  const { accountId, dossierId, runId, engineResult, artifacts } = input;
  const runRow = (
    await client.query(
      `select mode,version,rev,ir_hash,state
         from auto_run
        where account_id=$1 and dossier_id=$2 and run_id=$3
        for update`,
      [accountId, dossierId, runId],
    )
  ).rows[0];
  if (!runRow) throw new ApiFailure("RUN_NOT_FOUND", 404, "找不到待写回的运行。");
  if (
    String(runRow.mode) !== input.expected.mode ||
    Number(runRow.rev) !== input.expected.rev ||
    String(runRow.ir_hash) !== input.expected.irHash ||
    (runRow.version === null
      ? input.expected.version !== null
      : Number(runRow.version) !== input.expected.version)
  ) {
    throw new ApiFailure("STALE", 409, "运行绑定的修订、版本或输入摘要已变化。");
  }
  if (String(runRow.state) === "succeeded") {
    throw new ApiFailure("RUN_ALREADY_FINAL", 409, "运行已成功完成，不能重复写回。");
  }
  if (input.requireActiveVersion) {
    if (input.expected.version === null)
      throw new ApiFailure("STALE", 409, "正式运行缺少绑定版本。");
    const flowRow = (
      await client.query(
        `select active_version from auto_flow
          where account_id=$1 and dossier_id=$2 for update`,
        [accountId, dossierId],
      )
    ).rows[0];
    if (!flowRow || Number(flowRow.active_version ?? 0) !== input.expected.version)
      throw new ApiFailure("STALE", 409, "流程活动版本已切换，旧版本在途任务拒绝写回。");
  }

  // CAS 引用登记（对象已事务外落盘并验摘要）。
  await registerCasFile(client, accountId, artifacts.manifestCas, {
    ownerType: "run",
    ownerId: runId,
    slot: "manifest",
    expiresAt: daysFromNow(90),
  });
  await registerCasFile(client, accountId, artifacts.resultCas, {
    ownerType: "run",
    ownerId: runId,
    slot: "result",
    expiresAt: daysFromNow(90),
  });
  for (const [nodeId, put] of artifacts.nodeTracePuts) {
    await registerCasFile(client, accountId, put, {
      ownerType: "node",
      ownerId: runId,
      slot: `${nodeId}:trace`,
      expiresAt: daysFromNow(14),
    });
  }
  for (let index = 0; index < (input.publicRawFiles ?? []).length; index += 1) {
    await registerCasFile(client, accountId, input.publicRawFiles![index]!, {
      ownerType: "run",
      ownerId: runId,
      slot: `public-source:${index}`,
      expiresAt: daysFromNow(90),
    });
  }

  for (const node of engineResult.nodes) {
    await client.query(
      `insert into auto_node_stats(account_id,run_id,node_id,sketch,health,sentinels,
         edge_counts,coverage,trace_index_cas)
       values($1,$2,$3,$4::jsonb,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9)
       on conflict(account_id,run_id,node_id) do update
         set sketch=excluded.sketch,health=excluded.health,sentinels=excluded.sentinels,
             edge_counts=excluded.edge_counts,coverage=excluded.coverage,
             trace_index_cas=excluded.trace_index_cas`,
      [
        accountId,
        runId,
        node.nodeId,
        JSON.stringify(node.sketch),
        node.health,
        JSON.stringify(node.sentinels),
        JSON.stringify(node.edgeCounts),
        JSON.stringify(node.coverage),
        artifacts.nodeTracePuts.get(node.nodeId)?.hash ?? null,
      ],
    );
  }

  for (const capture of engineResult.tapCaptures) {
    await tapRowForDb(client, accountId, runId, capture);
  }

  for (const outcome of engineResult.outcomes) {
    await client.query(
      `insert into auto_outcome(account_id,run_id,rule_id,entity_key,dossier_id,
         hit,notified,score,decision_at,evidence_cas)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz,$10)
       on conflict(account_id,run_id,rule_id,entity_key) do nothing`,
      [
        accountId,
        runId,
        outcome.ruleId,
        outcome.entityKey,
        dossierId,
        outcome.hit,
        outcome.notified,
        outcome.score,
        outcome.decisionAt,
        artifacts.resultCas.hash,
      ],
    );
  }

  for (const notification of engineResult.notifications) {
    const snapshot = snapshotForNotification(
      notification,
      engineResult,
      runId,
      dossierId,
      input.flowVersion,
    );
    await client.query(
      `insert into auto_incident(account_id,incident_id,dossier_id,namespace,rule_id,
         entity_key,opened_run_id,opened_at)
       values($1,$2,$3,$4,$5,$6,$7,$8::timestamptz)
       on conflict(account_id,incident_id) do nothing`,
      [
        accountId,
        notification.incidentId,
        dossierId,
        input.persistNamespace ?? "dry_run",
        notification.ruleId,
        notification.entityKey,
        runId,
        notification.at,
      ],
    );
    await client.query(
      `insert into auto_notification(account_id,id,incident_id,run_id,observation_id,
         kind,snapshot,at)
       values($1,$2,$3,$4,$5,$6,$7::jsonb,$8::timestamptz)
       on conflict(account_id,incident_id,observation_id,kind) do nothing`,
      [
        accountId,
        randomUUID(),
        notification.incidentId,
        runId,
        notification.observationId,
        notification.kind,
        JSON.stringify(snapshot),
        notification.at,
      ],
    );
  }
  for (const resolved of engineResult.resolvedIncidents) {
    await client.query(
      `update auto_incident set resolved_at=$4::timestamptz
        where account_id=$1 and dossier_id=$2 and incident_id=$3 and resolved_at is null`,
      [accountId, dossierId, resolved.incidentId, resolved.resolvedAt],
    );
  }

  if (input.persistNamespace) {
    for (const [key, state] of Object.entries(engineResult.fsmAfter)) {
      const [ruleId, ...rest] = key.split("\u0000");
      const entityKey = rest.join("\u0000");
      if (!ruleId || !entityKey) continue;
      await client.query(
        `insert into auto_alert_state(account_id,dossier_id,namespace,rule_id,entity_key,
           state,votes,counters,last_seen,last_notify,last_deviation,incident_id,policy_hash)
         values($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::timestamptz,$10::timestamptz,$11,$12,$13)
         on conflict(account_id,dossier_id,namespace,rule_id,entity_key) do update
           set state=excluded.state,votes=excluded.votes,counters=excluded.counters,
               last_seen=excluded.last_seen,last_notify=excluded.last_notify,
               last_deviation=excluded.last_deviation,incident_id=excluded.incident_id,
               policy_hash=excluded.policy_hash`,
        [
          accountId,
          dossierId,
          input.persistNamespace,
          ruleId,
          entityKey,
          state.state,
          JSON.stringify(state.votes),
          JSON.stringify(state.counters),
          state.lastSeen,
          state.lastNotify,
          state.lastDeviation,
          state.incidentId,
          state.policyHash,
        ],
      );
    }
  }

  const updatedRun = await client.query(
    `update auto_run
        set state='succeeded', input_manifest_cas=$4, result_cas=$5,
            issues=$6::jsonb, ended_at=now()
      where account_id=$1 and dossier_id=$2 and run_id=$3
        and state in ('queued','running','failed')`,
    [
      accountId,
      dossierId,
      runId,
      artifacts.manifestCas.hash,
      artifacts.resultCas.hash,
      JSON.stringify(input.runIssues ?? []),
    ],
  );
  if (!updatedRun.rowCount)
    throw new ApiFailure("RUN_NOT_FOUND", 409, "运行状态已变化，无法写回结果。");

  if (input.job) {
    const jobResult = {
      runId,
      dossierId,
      mode: input.expected.mode,
      state: "succeeded",
      summaryHash: engineResult.summaryHash,
      rowCount: engineResult.rowCount,
      outcomes: engineResult.outcomes.length,
      notifications: engineResult.notifications.length,
      manifestCas: artifacts.manifestCas.hash,
      resultCas: artifacts.resultCas.hash,
      ...(input.job.resultExtra ?? {}),
    };
    const updatedJob = await client.query(
      `update auto_job
          set state='succeeded', result=$4::jsonb, issues='[]'::jsonb, lease_until=null
        where account_id=$1 and job_id=$2 and generation=$3::bigint and state='running'`,
      [accountId, input.job.jobId, input.job.generation, JSON.stringify(jobResult)],
    );
    if (!updatedJob.rowCount)
      throw new ApiFailure("JOB_LEASE_LOST", 409, "任务租约已被接管，结果拒绝提交。");
    await client.query(
      `update auto_schedule set active_job_id=null
        where account_id=$1 and active_job_id=$2`,
      [accountId, input.job.jobId],
    );
  }
}

async function withOwnedJobTx<T>(
  ctx: WorkerContext,
  accountId: string,
  claim: ClaimedJob,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  return ctx.db.withAccount(accountId, async (client) => {
    const row = (
      await client.query(
        `select state,generation,lease_until
           from auto_job
          where account_id=$1 and job_id=$2
          for update`,
        [accountId, claim.jobId],
      )
    ).rows[0];
    if (!row || String(row.state) !== "running" || String(row.generation) !== claim.generation)
      throw new ApiFailure("JOB_LEASE_LOST", 409, "任务租约已被接管，旧代拒绝提交。");
    if (row.lease_until && new Date(row.lease_until).getTime() <= Date.now())
      throw new ApiFailure("JOB_LEASE_LOST", 409, "任务租约已过期，旧代拒绝提交。");
    return work(client);
  });
}

function startLeaseRenewal(
  ctx: WorkerContext,
  accountId: string,
  claim: ClaimedJob,
): () => void {
  const interval = Math.max(1000, Math.min(20_000, Math.floor(ctx.leaseMs / 3)));
  const timer = setInterval(() => {
    void ctx.db
      .withAccount(accountId, async (client) => {
        await client.query(
          `update auto_job
              set lease_until=now() + ($4::int * interval '1 millisecond')
            where account_id=$1 and job_id=$2 and generation=$3::bigint and state='running'`,
          [accountId, claim.jobId, claim.generation, ctx.leaseMs],
        );
      })
      .catch(() => undefined);
  }, interval);
  timer.unref?.();
  return () => clearInterval(timer);
}

async function failClaimedJob(
  ctx: WorkerContext,
  accountId: string,
  claim: ClaimedJob,
  error: unknown,
): Promise<void> {
  if (error instanceof ApiFailure && error.code === "JOB_LEASE_LOST") return;
  const issues = issueFromError(error);
  const first = issues[0]!;
  try {
    await ctx.db.withAccount(accountId, async (client) => {
      const row = (
        await client.query(
          `select state,generation,lease_until,kind,payload,attempt
             from auto_job
            where account_id=$1 and job_id=$2
            for update`,
          [accountId, claim.jobId],
        )
      ).rows[0];
      if (
        !row ||
        String(row.state) !== "running" ||
        String(row.generation) !== claim.generation
      )
        return;
      if (row.lease_until && new Date(row.lease_until).getTime() <= Date.now()) return;
      const payload = (row.payload ?? {}) as Record<string, unknown>;
      const runId = payloadRunId(payload);
      const retryable = issues.some((issue) => issue.retryable);
      const attempt = Number(row.attempt ?? 0);
      if (retryable && attempt <= 3) {
        const backoffSec = [30, 120, 600][Math.min(2, Math.max(0, attempt - 1))]!;
        await client.query(
          `update auto_job
              set state='queued', issues=$3::jsonb, result=null, lease_until=null,
                  next_at=now() + ($4::int * interval '1 second')
            where account_id=$1 and job_id=$2`,
          [accountId, claim.jobId, JSON.stringify(issues), backoffSec],
        );
        if (runId) {
          await client.query(
            `update auto_run set state='queued', issues=$4::jsonb
              where account_id=$1 and dossier_id=$2 and run_id=$3
                and state in ('queued','running')`,
            [accountId, claim.dossierId, runId, JSON.stringify(issues)],
          );
        }
        ctx.log({
          code: "AUTOMATION_JOB_RETRY_SCHEDULED",
          accountId,
          jobId: claim.jobId,
          backoffSec,
        });
        return;
      }
      await client.query(
        `update auto_job
            set state='failed', issues=$3::jsonb, result=null, lease_until=null
          where account_id=$1 and job_id=$2`,
        [accountId, claim.jobId, JSON.stringify(issues)],
      );
      await client.query(
        `update auto_schedule set active_job_id=null
          where account_id=$1 and active_job_id=$2`,
        [accountId, claim.jobId],
      );
      if (String(row.kind) === "replay_diff") {
        const diffId = payloadDiffId(payload);
        if (diffId) {
          const replay = (
            await client.query(
              `select basis_hash from auto_replay
                where account_id=$1 and dossier_id=$2 and diff_id=$3`,
              [accountId, claim.dossierId, diffId],
            )
          ).rows[0];
          if (replay) {
            const gate = {
              status: "BLOCKED_INCOMPLETE",
              goldenTpTotal: 0,
              goldenTpMissed: 0,
              missing: [`${first.code}:${first.message}`.slice(0, 500)],
              basisHash: String(replay.basis_hash),
            };
            await client.query(
              `update auto_replay
                  set state='failed', matrix='[]'::jsonb, gate=$4::jsonb
                where account_id=$1 and dossier_id=$2 and diff_id=$3`,
              [accountId, claim.dossierId, diffId, JSON.stringify(gate)],
            );
          }
        }
      }
    });
  } catch (secondary) {
    ctx.log({
      code: "AUTOMATION_JOB_FAIL_MARK_FAILED",
      accountId,
      jobId: claim.jobId,
      message: messageOf(secondary).slice(0, 200),
    });
  }
  ctx.log({
    code: "AUTOMATION_JOB_FAILED",
    accountId,
    jobId: claim.jobId,
    kind: claim.kind,
    issue: first.code,
    message: first.message.slice(0, 200),
  });
}

function casFor(ctx: WorkerContext, accountId: string): CasStore {
  if (!ctx.kernelHome)
    throw new ApiFailure("CAS_UNAVAILABLE", 503, "自动化引擎缺少 CAS 存储根（kernelHome）。");
  return new CasStore(ctx.kernelHome, accountId);
}

function pythonRuntimeFor(ctx: WorkerContext): PythonSandboxRuntime {
  return {
    ...(ctx.labExecRunner ? { execRunner: ctx.labExecRunner } : {}),
    ...(ctx.dockerHost ? { dockerHost: ctx.dockerHost } : {}),
  };
}

// ── 航空模板真实逐批 bootstrap ───────────────────────────────

async function insertTimeseriesRows(
  client: pg.PoolClient,
  accountId: string,
  dossierId: string,
  rows: TimeseriesInsertRow[],
  ingestRunId: string | null,
): Promise<void> {
  const chunkSize = 100;
  for (let start = 0; start < rows.length; start += chunkSize) {
    const chunk = rows.slice(start, start + chunkSize);
    const params: unknown[] = [];
    const tuples: string[] = [];
    for (const row of chunk) {
      const base = params.length;
      params.push(
        accountId,
        dossierId,
        row.dataset,
        row.sourceKey,
        row.revision,
        row.eventTime,
        row.availableAt,
        row.entityKey,
        row.metric,
        row.value,
        row.unit,
        JSON.stringify(row.payload),
        row.contentHash,
        ingestRunId,
      );
      tuples.push(
        `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},` +
          `$${base + 6}::timestamptz,$${base + 7}::timestamptz,$${base + 8},` +
          `$${base + 9},$${base + 10},$${base + 11},$${base + 12}::jsonb,` +
          `$${base + 13},$${base + 14})`,
      );
    }
    await client.query(
      `insert into auto_timeseries_record(account_id,dossier_id,dataset,source_key,
         revision,event_time,available_at,entity_key,metric,value,unit,payload,
         content_hash,ingest_run_id)
       values ${tuples.join(",")}
       on conflict(account_id,dossier_id,dataset,source_key,revision) do nothing`,
      params,
    );
  }
}

function batchObservationRows(
  pack: typeof built_in_aviation_scenario_v1,
  allRows: TimeseriesInsertRow[],
  batchId: string,
): TimeseriesInsertRow[] {
  const batch = pack.batches.find((entry) => entry.batchId === batchId);
  if (!batch) return [];
  const byKey = new Map<string, TimeseriesInsertRow>();
  for (const row of allRows) {
    if (row.dataset !== "aviation_flight_ops") continue;
    byKey.set(`${row.sourceKey}:${row.revision}`, row);
  }
  const out: TimeseriesInsertRow[] = [];
  for (const obs of batch.observations) {
    const found = byKey.get(`${obs.sourceKey}:${obs.revision}`);
    if (found) {
      out.push({ ...found, availableAt: batch.availableAt });
      continue;
    }
    const weekday = weekdayOfDate(obs.flightDate);
    const leadBucket = leadBucketOf(obs.leadMinutes);
    const payload: Record<string, unknown> = {
      route: obs.route,
      flightDate: obs.flightDate,
      flightNo: obs.flightNo,
      leadMinutes: obs.leadMinutes,
      weekday,
      leadBucket,
      ...(obs.cabinMix ? { cabinMix: obs.cabinMix } : {}),
      rawEvidence: obs.rawEvidence,
    };
    out.push({
      dataset: "aviation_flight_ops",
      sourceKey: obs.sourceKey,
      revision: obs.revision,
      eventTime: obs.eventTime,
      availableAt: batch.availableAt,
      entityKey: obs.entityKey,
      metric: obs.metric,
      value: obs.value,
      unit: obs.unit,
      payload,
      contentHash: hashCanonical({ dataset: "aviation_flight_ops", ...obs }),
    });
  }
  return out;
}

async function ensureBootstrapBatchRun(
  ctx: WorkerContext,
  accountId: string,
  dossierId: string,
  claim: ClaimedJob,
  runId: string,
  batchId: string,
  pack: typeof built_in_aviation_scenario_v1,
  batchRows: TimeseriesInsertRow[],
): Promise<{ succeeded: boolean; seed: string; runSeq: number; availableAt: string }> {
  const batch = pack.batches.find((entry) => entry.batchId === batchId);
  if (!batch) throw new ApiFailure("BATCH_NOT_FOUND", 404, `找不到历史批次 ${batchId}。`);
  return ctx.db.withAccount(accountId, async (client) => {
    let row = (
      await client.query(
        `select run_id,run_seq,seed,state from auto_run
          where account_id=$1 and dossier_id=$2 and run_id=$3 for update`,
        [accountId, dossierId, runId],
      )
    ).rows[0];
    if (!row) {
      const seqRow = (
        await client.query(
          `update auto_flow set next_run_seq=next_run_seq+1
            where account_id=$1 and dossier_id=$2 returning next_run_seq`,
          [accountId, dossierId],
        )
      ).rows[0];
      const runSeq = Number(seqRow.next_run_seq);
      const seed = hashCanonical({ accountId, dossierId, runId, runSeq });
      await client.query(
        `insert into auto_run(account_id,run_id,dossier_id,run_seq,job_id,mode,version,
           rev,ir_hash,seed,as_of,state,issues)
         values($1,$2,$3,$4,$5,'bootstrap',null,1,$6,$7,$8::timestamptz,'queued','[]'::jsonb)`,
        [
          accountId,
          runId,
          dossierId,
          runSeq,
          claim.jobId,
          pack.templateDigest,
          seed,
          batch.availableAt,
        ],
      );
      row = { run_id: runId, run_seq: runSeq, seed, state: "queued" };
    }
    if (String(row.state) !== "succeeded") {
      await insertTimeseriesRows(client, accountId, dossierId, batchRows, runId);
    }
    return {
      succeeded: String(row.state) === "succeeded",
      seed: String(row.seed),
      runSeq: Number(row.run_seq),
      availableAt: batch.availableAt,
    };
  });
}

async function insertBootstrapLabels(
  ctx: WorkerContext,
  accountId: string,
  dossierId: string,
  claim: ClaimedJob,
  pack: typeof built_in_aviation_scenario_v1,
  runIdByBatch: Map<string, string>,
): Promise<void> {
  for (const batch of pack.batches) {
    if (!batch.label) continue;
    const runId = runIdByBatch.get(batch.batchId);
    if (!runId) throw new ApiFailure("BOOTSTRAP_RUN_MISSING", 422, "初始化批次缺少运行。");
    const label = batch.label;
    const evidenceRef = sha256Hex(label.evidence);
    await withOwnedJobTx(ctx, accountId, claim, async (client) => {
      const outcome = (
        await client.query(
          `select hit,score from auto_outcome
            where account_id=$1 and dossier_id=$2 and run_id=$3 and rule_id=$4 and entity_key=$5`,
          [accountId, dossierId, runId, label.ruleId, label.entityKey],
        )
      ).rows[0];
      if (!outcome)
        throw new ApiFailure("BOOTSTRAP_LABEL_TARGET_MISSING", 422, "初始化标签缺少原始运行结果。");
      if (label.label === "golden_tp" && outcome.hit !== true)
        throw new ApiFailure("BOOTSTRAP_GOLDEN_NOT_HIT", 422, "初始化 Golden TP 未在原始运行命中。");
      const latest = (
        await client.query(
          `select revision,label,evidence_ref from auto_label
            where account_id=$1 and dossier_id=$2 and run_id=$3 and rule_id=$4 and entity_key=$5
            order by revision desc limit 1`,
          [accountId, dossierId, runId, label.ruleId, label.entityKey],
        )
      ).rows[0];
      if (
        latest &&
        String(latest.label) === label.label &&
        String(latest.evidence_ref) === evidenceRef
      )
        return;
      const nextRevision = Number(latest?.revision ?? 0) + 1;
      await client.query(
        `insert into auto_label(account_id,dossier_id,run_id,rule_id,entity_key,
           revision,label,reason,evidence_ref)
         values($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          accountId,
          dossierId,
          runId,
          label.ruleId,
          label.entityKey,
          nextRevision,
          label.label,
          label.reason,
          evidenceRef,
        ],
      );
      await client.query(
        `update auto_flow set label_epoch=label_epoch+1
          where account_id=$1 and dossier_id=$2`,
        [accountId, dossierId],
      );
    });
  }
}

async function insertTransitionsTx(
  client: pg.PoolClient,
  accountId: string,
  diffId: string,
  transitions: ReplayTransitionRow[],
): Promise<void> {
  for (const transition of transitions) {
    await client.query(
      `insert into auto_transition(account_id,diff_id,run_id,rule_id,entity_key,
         before,after,old_score,new_score,why,trace_refs)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)
       on conflict(account_id,diff_id,run_id,rule_id,entity_key) do nothing`,
      [
        accountId,
        diffId,
        transition.runId,
        transition.ruleId,
        transition.entityKey,
        transition.before,
        transition.after,
        transition.oldScore,
        transition.newScore,
        transition.why,
        JSON.stringify(transition.traceRefs),
      ],
    );
  }
}

async function handlePublicTemplateEnsure(
  ctx: WorkerContext,
  accountId: string,
  claim: ClaimedJob,
  slug: string,
): Promise<void> {
  const dossierId = claim.dossierId;
  const def = publicTemplateBySlug(slug);
  if (!def) throw new ApiFailure("TEMPLATE_NOT_FOUND", 404, "找不到该内建公开源模板。");
  if (
    claim.payload.packId !== def.packId ||
    claim.payload.templateDigest !== def.templateDigest
  )
    throw new ApiFailure("TEMPLATE_DIGEST_MISMATCH", 422, "公开源模板摘要与安装请求不一致。");
  const cas = casFor(ctx, accountId);
  const checked = await ctx.db.withAccountSnapshot(accountId, async (client) => {
    const flow = await loadFlowContext(client, accountId, dossierId, { createFlow: false });
    const revision = await getRevisionRow(client, accountId, dossierId, 1);
    if (flow.kind !== "template" || flow.slug !== slug)
      throw new ApiFailure("TEMPLATE_CONTEXT_INVALID", 422, "安装上下文不是公开源模板流程。");
    if (
      !revision ||
      revision.hash !== def.templateDigest ||
      hashCanonical(revision.ir) !== def.templateDigest
    )
      throw new ApiFailure("TEMPLATE_DIGEST_MISMATCH", 422, "模板 v1 修订与固定摘要不一致。");
    return { activeVersion: flow.activeVersion };
  });
  if (checked.activeVersion !== null) {
    await withOwnedJobTx(ctx, accountId, claim, async (client) => {
      const updated = await client.query(
        `update auto_job
            set state='succeeded', result=$4::jsonb, issues='[]'::jsonb, lease_until=null
          where account_id=$1 and job_id=$2 and generation=$3::bigint and state='running'`,
        [
          accountId,
          claim.jobId,
          claim.generation,
          JSON.stringify({ dossierId, version: checked.activeVersion }),
        ],
      );
      if (!updated.rowCount)
        throw new ApiFailure("JOB_LEASE_LOST", 409, "任务租约已被接管，结果拒绝提交。");
    });
    return;
  }
  const runId = uuidFromSeed(
    `public-template:${dossierId}:${slug}:${def.templateDigest}`,
  );
  const ensured = await ctx.db.withAccount(accountId, async (client) => {
    const flowRow = (
      await client.query(
        `select active_version,head_rev from auto_flow
          where account_id=$1 and dossier_id=$2 for update`,
        [accountId, dossierId],
      )
    ).rows[0];
    if (!flowRow) throw new ApiFailure("FLOW_NOT_FOUND", 404, "模板流程不存在。");
    if (flowRow.active_version !== null)
      return {
        alreadyActive: true,
        activeVersion: Number(flowRow.active_version),
        runId,
        seed: "",
        asOf: new Date().toISOString(),
        state: "succeeded",
        manifestCas: null as string | null,
      };
    let row = (
      await client.query(
        `select run_id,run_seq,seed,as_of,state,input_manifest_cas
           from auto_run
          where account_id=$1 and dossier_id=$2 and run_id=$3 for update`,
        [accountId, dossierId, runId],
      )
    ).rows[0];
    if (!row) {
      const seqRow = (
        await client.query(
          `update auto_flow set next_run_seq=next_run_seq+1
            where account_id=$1 and dossier_id=$2 returning next_run_seq`,
          [accountId, dossierId],
        )
      ).rows[0];
      const runSeq = Number(seqRow.next_run_seq);
      const seed = hashCanonical({ accountId, dossierId, runId, runSeq });
      const asOf = new Date().toISOString();
      await client.query(
        `insert into auto_run(account_id,run_id,dossier_id,run_seq,job_id,mode,version,
           rev,ir_hash,seed,as_of,state,issues)
         values($1,$2,$3,$4,$5,'bootstrap',null,1,$6,$7,$8::timestamptz,'running','[]'::jsonb)`,
        [
          accountId,
          runId,
          dossierId,
          runSeq,
          claim.jobId,
          def.templateDigest,
          seed,
          asOf,
        ],
      );
      row = {
        run_id: runId,
        run_seq: runSeq,
        seed,
        as_of: asOf,
        state: "running",
        input_manifest_cas: null,
      };
    } else if (String(row.state) !== "succeeded") {
      await client.query(
        `update auto_run
            set state='running', job_id=$4, issues='[]'::jsonb, ended_at=null
          where account_id=$1 and dossier_id=$2 and run_id=$3
            and state in ('queued','running','failed')`,
        [accountId, dossierId, runId, claim.jobId],
      );
      row.state = "running";
    }
    return {
      alreadyActive: false,
      activeVersion: null as number | null,
      runId,
      seed: String(row.seed),
      asOf: isoOf(row.as_of),
      state: String(row.state),
      manifestCas: row.input_manifest_cas ? String(row.input_manifest_cas) : null,
    };
  });

  if (ensured.alreadyActive) {
    await withOwnedJobTx(ctx, accountId, claim, async (client) => {
      const updated = await client.query(
        `update auto_job
            set state='succeeded', result=$4::jsonb, issues='[]'::jsonb, lease_until=null
          where account_id=$1 and job_id=$2 and generation=$3::bigint and state='running'`,
        [
          accountId,
          claim.jobId,
          claim.generation,
          JSON.stringify({ dossierId, version: ensured.activeVersion }),
        ],
      );
      if (!updated.rowCount)
        throw new ApiFailure("JOB_LEASE_LOST", 409, "任务租约已被接管，结果拒绝提交。");
    });
    return;
  }

  let preparedPublic: PreparedPublicSources | null = null;
  let engineResult: EngineResult | null = null;
  if (ensured.state === "succeeded") {
    if (ensured.manifestCas) {
      try {
        const manifest = await cas.getJson<FrozenManifest>(ensured.manifestCas);
        preparedPublic = preparedFromManifest(manifest);
      } catch {
        preparedPublic = null;
      }
    }
  } else {
    preparedPublic = await preparePublicSources(ctx, accountId, def.ir, cas);
    if (slug === "model-eval-arena" || slug === "cache-audit-mesh") {
      const initialSeedRows =
        slug === "cache-audit-mesh"
          ? buildInitialCacheAuditMeshRecords(ensured.asOf, 1)
          : buildInitialEvalArenaRecords(ensured.asOf, 1);
      const seedDs =
        slug === "cache-audit-mesh" ? CACHE_AUDIT_MESH_DATASET : EVAL_ARENA_DATASET;
      preparedPublic.datasets[seedDs] = initialSeedRows;
      await ctx.db.withAccount(accountId, async (client) => {
        await insertTimeseriesRows(
          client,
          accountId,
          dossierId,
          initialSeedRows.map((r) => ({
            dataset: r.dataset,
            sourceKey: r.sourceKey,
            revision: r.revision,
            eventTime: r.eventTime,
            availableAt: r.availableAt,
            entityKey: r.entityKey,
            metric: r.metric,
            value: r.value,
            unit: r.unit,
            payload: r.payload,
            contentHash: r.contentHash,
          })),
          null,
        );
      });
    }
    const runtime = pythonRuntimeFor(ctx);
    const fsmBefore = await loadFsmBefore(ctx.db, accountId, dossierId, "live");
    const manifest = buildFrozenManifest({
      accountId,
      dossierId,
      ir: def.ir,
      asOf: ensured.asOf,
      runSeed: ensured.seed,
      datasets: preparedPublic.datasets,
      newObservationIds: null,
      fsmBefore,
      programs: {},
      runtime,
      ...(preparedPublic.snapshots.length
        ? { publicSources: preparedPublic.snapshots }
        : {}),
    });
    engineResult = await executeFlow({
      ir: def.ir,
      runId: ensured.runId,
      runSeed: ensured.seed,
      asOf: ensured.asOf,
      namespace: "live",
      datasets: preparedPublic.datasets,
      newObservationIds: null,
      fsmBefore,
      effectiveSuppressions: def.ir.suppressedSentinels,
      deliverNotification:
        preparedPublic.overallStatus !== null && preparedPublic.overallStatus !== "ok"
          ? () => false
          : () => true,
      programs: {},
      python: runtime,
      ...(Object.keys(preparedPublic.summaries).length
        ? { publicSources: preparedPublic.summaries }
        : {}),
    });
    const artifacts = await writeRunArtifacts(cas, ensured.runId, manifest, engineResult);
    await withOwnedJobTx(ctx, accountId, claim, async (client) => {
      await persistRunResultTx(client, {
        accountId,
        dossierId,
        runId: ensured.runId,
        ir: def.ir,
        engineResult: engineResult!,
        artifacts,
        persistNamespace: "live",
        flowVersion: 1,
        expected: {
          rev: 1,
          irHash: def.templateDigest,
          version: null,
          mode: "bootstrap",
        },
        requireActiveVersion: false,
        runIssues: preparedPublic!.issues,
        ...(preparedPublic!.rawFiles.length
          ? { publicRawFiles: preparedPublic!.rawFiles }
          : {}),
        job: null,
      });
    });
  }

  let publishedAt = new Date().toISOString();
  let finalizedVersion = 1;
  await withOwnedJobTx(ctx, accountId, claim, async (client) => {
    const flowRow = (
      await client.query(
        `select active_version,head_rev from auto_flow
          where account_id=$1 and dossier_id=$2 for update`,
        [accountId, dossierId],
      )
    ).rows[0];
    if (!flowRow) throw new ApiFailure("FLOW_NOT_FOUND", 404, "模板流程不存在。");
    let version = flowRow.active_version === null ? null : Number(flowRow.active_version);
    if (version === null) {
      const inserted = (
        await client.query(
          `insert into auto_version(account_id,dossier_id,version,rev,hash,diff_id)
           values($1,$2,1,1,$3,null) returning published_at`,
          [accountId, dossierId, def.templateDigest],
        )
      ).rows[0];
      publishedAt = isoOf(inserted.published_at);
      await client.query(
        `update auto_flow
            set active_version=1, head_rev=greatest(head_rev,1)
          where account_id=$1 and dossier_id=$2`,
        [accountId, dossierId],
      );
      version = 1;
      await syncFlowScheduleTx(client, accountId, dossierId, def.ir, publishedAt);
    }
    finalizedVersion = version;
    const jobResult = {
      dossierId,
      version,
      runId: ensured.runId,
      templateSlug: slug,
      packId: def.packId,
      ...(engineResult
        ? {
            summaryHash: engineResult.summaryHash,
            rowCount: engineResult.rowCount,
            taps: engineResult.tapCaptures.length,
            ...(engineResult.tapCaptures.length
              ? {
                  tapTargets: engineResult.tapCaptures.map((tap) => ({
                    nodeId: tap.nodeId,
                    tapId: tap.tapId,
                  })),
                }
              : {}),
          }
        : {}),
      ...publicExtraFromPrepared(preparedPublic),
    };
    const updated = await client.query(
      `update auto_job
          set state='succeeded', result=$4::jsonb, issues='[]'::jsonb, lease_until=null
        where account_id=$1 and job_id=$2 and generation=$3::bigint and state='running'`,
      [accountId, claim.jobId, claim.generation, JSON.stringify(jobResult)],
    );
    if (!updated.rowCount)
      throw new ApiFailure("JOB_LEASE_LOST", 409, "任务租约已被接管，结果拒绝提交。");
  });
  void finalizedVersion;
  void publishedAt;
  if (engineResult?.tapCaptures.length)
    await enqueueTapCaptures(ctx.tapWriter, accountId, ensured.runId, engineResult.tapCaptures);
}

async function handleTemplateEnsure(
  ctx: WorkerContext,
  accountId: string,
  claim: ClaimedJob,
): Promise<void> {
  const payload = claim.payload;
  const dossierId = claim.dossierId;
  const slug = String(payload.slug ?? "");
  if (isPublicTemplateSlug(slug)) {
    await handlePublicTemplateEnsure(ctx, accountId, claim, slug);
    return;
  }
  if (slug !== "aviation-risk")
    throw new ApiFailure("TEMPLATE_NOT_FOUND", 404, "找不到该内建模板。");
  const pack = built_in_aviation_scenario_v1;
  if (
    payload.packId !== pack.id ||
    payload.templateDigest !== pack.templateDigest ||
    payload.packDigest !== pack.packDigest
  )
    throw new ApiFailure("TEMPLATE_DIGEST_MISMATCH", 422, "内建模板摘要与安装请求不一致。");
  const cas = casFor(ctx, accountId);

  await ctx.db.withAccountSnapshot(accountId, async (client) => {
    const flow = await loadFlowContext(client, accountId, dossierId, { createFlow: false });
    const revision = await getRevisionRow(client, accountId, dossierId, 1);
    if (flow.kind !== "template" || flow.slug !== "aviation-risk")
      throw new ApiFailure("TEMPLATE_CONTEXT_INVALID", 422, "安装上下文不是航空模板流程。");
    if (!revision || revision.hash !== pack.templateDigest || hashCanonical(revision.ir) !== pack.templateDigest)
      throw new ApiFailure("TEMPLATE_DIGEST_MISMATCH", 422, "模板 v1 修订与固定摘要不一致。");
  });

  const allRows = packTimeseriesRows(pack) as TimeseriesInsertRow[];
  const staticRows = allRows.filter((row) => row.dataset !== "aviation_flight_ops");
  const rowByBatch = new Map<string, TimeseriesInsertRow[]>();
  for (const batch of pack.batches)
    rowByBatch.set(batch.batchId, batchObservationRows(pack, allRows, batch.batchId));

  // 历史与基线包先幂等落库（不占后续计算事务）。
  await ctx.db.withAccount(accountId, async (client) => {
    await insertTimeseriesRows(client, accountId, dossierId, staticRows, null);
  });

  const runIdByBatch = new Map<string, string>();
  const runtime = pythonRuntimeFor(ctx);
  for (const batch of pack.batches) {
    const runId = uuidFromSeed(`aviation-bootstrap:${dossierId}:${batch.batchId}:${pack.packDigest}`);
    runIdByBatch.set(batch.batchId, runId);
    const ensured = await ensureBootstrapBatchRun(
      ctx,
      accountId,
      dossierId,
      claim,
      runId,
      batch.batchId,
      pack,
      rowByBatch.get(batch.batchId) ?? [],
    );
    if (ensured.succeeded) continue;
    const datasets = await loadDatasets(
      ctx.db,
      accountId,
      dossierId,
      datasetsForIr(pack.ir),
      batch.availableAt,
    );
    const fsmBefore = await loadFsmBefore(ctx.db, accountId, dossierId, "bootstrap");
    const newObservationIds = batch.observations.map((obs) =>
      sourceRecordUid("aviation_flight_ops", obs.sourceKey, obs.revision),
    );
    const manifest = buildFrozenManifest({
      accountId,
      dossierId,
      ir: pack.ir,
      asOf: batch.availableAt,
      runSeed: ensured.seed,
      datasets,
      newObservationIds,
      fsmBefore,
      programs: {},
      runtime,
    });
    const engineResult = await executeFlow({
      ir: pack.ir,
      runId,
      runSeed: ensured.seed,
      asOf: batch.availableAt,
      namespace: "bootstrap",
      datasets,
      newObservationIds,
      fsmBefore,
      effectiveSuppressions: pack.ir.suppressedSentinels,
      deliverNotification: () => batch.deliverNotification,
      programs: {},
      python: runtime,
    });
    const artifacts = await writeRunArtifacts(cas, runId, manifest, engineResult);
    await withOwnedJobTx(ctx, accountId, claim, async (client) => {
      await persistRunResultTx(client, {
        accountId,
        dossierId,
        runId,
        ir: pack.ir,
        engineResult,
        artifacts,
        persistNamespace: "bootstrap",
        flowVersion: 1,
        expected: { rev: 1, irHash: pack.templateDigest, version: null, mode: "bootstrap" },
        requireActiveVersion: false,
        job: null,
      });
    });
    await enqueueTapCaptures(ctx.tapWriter, accountId, runId, engineResult.tapCaptures);
  }

  await insertBootstrapLabels(ctx, accountId, dossierId, claim, pack, runIdByBatch);

  const replayResult = await executeReplay({
    db: ctx.db,
    cas,
    account: accountId,
    dossierId,
    candidateIr: pack.ir,
    candidateHash: pack.templateDigest,
    baseVersion: null,
    rev: 1,
    target: null,
    python: runtime,
    programs: {},
    writeCohortCas: true,
  });
  if (
    replayResult.gate.status !== "PASS" ||
    replayResult.gate.goldenTpTotal !== 2 ||
    replayResult.gate.goldenTpMissed !== 0
  ) {
    throw new ApiFailure("BOOTSTRAP_REPLAY_FAILED", 422, "初始化自回放未通过发布门禁。", {
      gate: replayResult.gate,
    });
  }
  const cohortCas = replayResult.cohortCas;
  if (!cohortCas)
    throw new ApiFailure("BOOTSTRAP_COHORT_MISSING", 503, "初始化回放缺少冻结队列。");

  const diffId = randomUUID();
  const fpBatch = pack.batches.find((batch) => batch.kind === "fp");
  const fpRunId = fpBatch ? runIdByBatch.get(fpBatch.batchId) : undefined;
  const expectedRunCount = pack.batches.length;

  await withOwnedJobTx(ctx, accountId, claim, async (client) => {
    const flowRow = (
      await client.query(
        `select active_version,head_rev from auto_flow
          where account_id=$1 and dossier_id=$2 for update`,
        [accountId, dossierId],
      )
    ).rows[0];
    if (!flowRow) throw new ApiFailure("FLOW_NOT_FOUND", 404, "模板流程不存在。");
    if (flowRow.active_version !== null)
      throw new ApiFailure("TEMPLATE_ALREADY_INSTALLED", 409, "模板已经完成初始化。");
    const labels = (
      await client.query(
        `select label,count(*)::int n from auto_label
          where account_id=$1 and dossier_id=$2 group by label`,
        [accountId, dossierId],
      )
    ).rows as { label: string; n: number }[];
    const golden = Number(labels.find((row) => row.label === "golden_tp")?.n ?? 0);
    const fp = Number(labels.find((row) => row.label === "fp")?.n ?? 0);
    if (golden !== 2 || fp !== 1)
      throw new ApiFailure("BOOTSTRAP_LABELS_INVALID", 422, "初始化必须恰有两 Golden TP 与一 FP 标签。");
    const runCountRow = (
      await client.query(
        `select count(*)::int n from auto_run
          where account_id=$1 and dossier_id=$2 and mode='bootstrap' and state='succeeded'`,
        [accountId, dossierId],
      )
    ).rows[0];
    if (Number(runCountRow?.n ?? 0) !== expectedRunCount)
      throw new ApiFailure("BOOTSTRAP_RUNS_INVALID", 422, "初始化历史批次未全部成功。");
    if (!fpRunId) throw new ApiFailure("BOOTSTRAP_FP_RUN_MISSING", 422, "初始化缺少近期误报批次。");
    const unread = (
      await client.query(
        `select count(*)::int n
           from auto_notification n join auto_run r
             on r.account_id=n.account_id and r.run_id=n.run_id
          where n.account_id=$1 and r.dossier_id=$2 and r.run_id=$3
            and n.kind='open' and n.read_at is null`,
        [accountId, dossierId, fpRunId],
      )
    ).rows[0];
    if (Number(unread?.n ?? 0) !== 1)
      throw new ApiFailure("BOOTSTRAP_NOTIFICATION_INVALID", 422, "初始化必须产生一条未读近期风险通知。");
    const totalNotifications = (
      await client.query(
        `select count(*)::int n
           from auto_notification n join auto_run r
             on r.account_id=n.account_id and r.run_id=n.run_id
          where n.account_id=$1 and r.dossier_id=$2`,
        [accountId, dossierId],
      )
    ).rows[0];
    if (Number(totalNotifications?.n ?? 0) !== 1)
      throw new ApiFailure("BOOTSTRAP_NOTIFICATION_INVALID", 422, "初始化仅应投递一条近期风险通知。");

    const gatePersisted = {
      ...replayResult.gate,
      runCount: replayResult.summary.runCount,
      target: null,
      targetKey: null,
    };
    await registerCasFile(client, accountId, cohortCas, {
      ownerType: "replay",
      ownerId: diffId,
      slot: "cohort",
      expiresAt: daysFromNow(90),
    });
    await client.query(
      `insert into auto_replay(account_id,diff_id,dossier_id,job_id,base_version,rev,
         draft_hash,basis_hash,cohort_cas,matrix,gate,state)
       values($1,$2,$3,$4,null,1,$5,$6,$7,$8::jsonb,$9::jsonb,'succeeded')`,
      [
        accountId,
        diffId,
        dossierId,
        claim.jobId,
        pack.templateDigest,
        replayResult.gate.basisHash,
        cohortCas.hash,
        JSON.stringify(replayResult.matrix),
        JSON.stringify(gatePersisted),
      ],
    );
    await insertTransitionsTx(client, accountId, diffId, replayResult.transitions);
    await client.query(
      `insert into auto_version(account_id,dossier_id,version,rev,hash,diff_id)
       values($1,$2,1,1,$3,$4)`,
      [accountId, dossierId, pack.templateDigest, diffId],
    );
    await client.query(
      `update auto_flow
          set active_version=1, head_rev=greatest(head_rev,1)
        where account_id=$1 and dossier_id=$2`,
      [accountId, dossierId],
    );
    const jobResult = {
      dossierId,
      version: 1,
      diffId,
      gate: replayResult.gate,
      replayDiffId: diffId,
      runCount: replayResult.summary.runCount,
      labels: { goldenTp: golden, fp },
      unreadNotifications: 1,
    };
    const updated = await client.query(
      `update auto_job
          set state='succeeded', result=$4::jsonb, issues='[]'::jsonb, lease_until=null
        where account_id=$1 and job_id=$2 and generation=$3::bigint and state='running'`,
      [accountId, claim.jobId, claim.generation, JSON.stringify(jobResult)],
    );
    if (!updated.rowCount)
      throw new ApiFailure("JOB_LEASE_LOST", 409, "任务租约已被接管，结果拒绝提交。");
  });
}

// ── run（dry_run / live / ingest）─────────────────────────────

async function handleRun(
  ctx: WorkerContext,
  accountId: string,
  claim: ClaimedJob,
): Promise<void> {
  const dossierId = claim.dossierId;
  const payload = claim.payload;
  const runId = payloadRunId(payload);
  if (!runId) throw new ApiFailure("RUN_ID_MISSING", 400, "任务缺少 runId。");
  const cas = casFor(ctx, accountId);
  const meta = await ctx.db.withAccountSnapshot(accountId, async (client) => {
    const flow = await loadFlowContext(client, accountId, dossierId, { createFlow: false });
    const runRow = (
      await client.query(
        `select run_id,dossier_id,run_seq,job_id,mode,version,rev,ir_hash,seed,as_of,state,
                input_manifest_cas
           from auto_run
          where account_id=$1 and dossier_id=$2 and run_id=$3`,
        [accountId, dossierId, runId],
      )
    ).rows[0];
    if (!runRow) throw new ApiFailure("RUN_NOT_FOUND", 404, "找不到待执行的运行。");
    let revision: RevisionRow | null = null;
    if (runRow.version !== null && runRow.version !== undefined) {
      const versionRow = (
        await client.query(
          `select v.version,v.rev,v.hash,rev.ir
             from auto_version v
             join auto_revision rev
               on rev.account_id=v.account_id and rev.dossier_id=v.dossier_id
              and rev.rev=v.rev
            where v.account_id=$1 and v.dossier_id=$2 and v.version=$3`,
          [accountId, dossierId, Number(runRow.version)],
        )
      ).rows[0];
      if (!versionRow) throw new ApiFailure("VERSION_NOT_FOUND", 404, "运行绑定的版本不存在。");
      revision = {
        rev: Number(versionRow.rev),
        baseVersion: Number(versionRow.version) > 1 ? Number(versionRow.version) - 1 : null,
        ops: [],
        ir: versionRow.ir as Automation.FlowIR,
        hash: String(versionRow.hash),
        createdAt: new Date().toISOString(),
      };
    } else {
      revision = await getRevisionRow(client, accountId, dossierId, Number(runRow.rev));
    }
    if (!revision) throw new ApiFailure("REVISION_NOT_FOUND", 404, "运行绑定的修订不存在。");
    return { flow, runRow, revision };
  });
  const { runRow, revision } = meta;
  const isDry = String(runRow.mode) === "dry_run";
  const isIngest = claim.kind === "ingest_run";
  const runVersion = runRow.version === null || runRow.version === undefined ? null : Number(runRow.version);
  if (
    Number(runRow.rev) !== revision.rev ||
    String(runRow.ir_hash) !== revision.hash
  )
    throw new ApiFailure("RUN_INPUT_MISMATCH", 409, "运行绑定的修订与红外摘要不一致。");
  const runtime = pythonRuntimeFor(ctx);
  const sourceDatasets = sourceDatasetsForIr(revision.ir);
  let datasets: Record<string, DatasetRecord[]>;
  let asOf = isoOf(runRow.as_of);
  let newObservationIds: string[] | null = null;
  let fsmBefore: Record<string, AlertStateSnapshot> = {};
  let programs: Record<string, string> = {};
  let preparedPublic: PreparedPublicSources | null = null;
  const hasPublicSources = revision.ir.nodes.some((node) => node.kind === "source_http");
  const attachFreshPublicSources = async (): Promise<void> => {
    if (!hasPublicSources) return;
    preparedPublic = await preparePublicSources(ctx, accountId, revision.ir, cas);
    for (const [key, rows] of Object.entries(preparedPublic.datasets))
      datasets[key] = rows;
  };
  const sampleRunId =
    isDry && typeof payload.sampleRunId === "string" && isUuid(payload.sampleRunId)
      ? payload.sampleRunId
      : null;
  if (sampleRunId) {
    const sampleManifestCas = await ctx.db.withAccountSnapshot(accountId, async (client) => {
      const row = (
        await client.query(
          `select input_manifest_cas from auto_run
            where account_id=$1 and dossier_id=$2 and run_id=$3`,
          [accountId, dossierId, sampleRunId],
        )
      ).rows[0];
      return row?.input_manifest_cas ? String(row.input_manifest_cas) : null;
    });
    let sampleManifest: FrozenManifest | null = null;
    if (sampleManifestCas) {
      try {
        sampleManifest = await cas.getJson<FrozenManifest>(sampleManifestCas);
      } catch {
        sampleManifest = null;
      }
    }
    if (sampleManifest) {
      asOf = sampleManifest.asOf;
      datasets = sliceFrozenDatasets(
        sampleManifest.frozenInputs.datasets,
        sourceDatasets,
        typeof payload.limit === "number" ? payload.limit : 200,
      );
      newObservationIds = sampleManifest.frozenInputs.newObservationIds;
      fsmBefore = sampleManifest.frozenInputs.fsmBefore;
      programs = { ...sampleManifest.frozenInputs.programs };
      preparedPublic = preparedFromManifest(sampleManifest);
    } else {
      const limit = typeof payload.limit === "number" ? payload.limit : 200;
      datasets = await loadDatasets(
        ctx.db,
        accountId,
        dossierId,
        datasetsForIr(revision.ir),
        asOf,
        { limit, sourceDatasets },
      );
      programs = await loadPrograms(ctx.db, accountId, dossierId, cas);
      await attachFreshPublicSources();
    }
  } else {
    const existingManifestCas =
      runRow.input_manifest_cas ? String(runRow.input_manifest_cas) : null;
    if (existingManifestCas) {
      // 冻结后重试：严格沿用原 manifest，不再访问最新表或外网。
      const frozenManifest = await cas.getJson<FrozenManifest>(existingManifestCas);
      asOf = frozenManifest.asOf;
      datasets = sliceFrozenDatasets(frozenManifest.frozenInputs.datasets, sourceDatasets);
      newObservationIds = frozenManifest.frozenInputs.newObservationIds;
      fsmBefore = frozenManifest.frozenInputs.fsmBefore;
      programs = { ...frozenManifest.frozenInputs.programs };
      preparedPublic = preparedFromManifest(frozenManifest);
    } else {
      const limit = isDry && typeof payload.limit === "number" ? payload.limit : undefined;
      datasets = await loadDatasets(
        ctx.db,
        accountId,
        dossierId,
        datasetsForIr(revision.ir),
        asOf,
        { ...(limit ? { limit } : {}), sourceDatasets },
      );
      if (isDry) {
        fsmBefore = {};
      } else {
        fsmBefore = await loadFsmBefore(ctx.db, accountId, dossierId, "live");
      }
      programs = await loadPrograms(ctx.db, accountId, dossierId, cas);
      if (isIngest) {
        const fromPayload = Array.isArray(payload.observationKeys)
          ? (payload.observationKeys as unknown[])
              .map((entry) => {
                if (!entry || typeof entry !== "object") return null;
                const rec = entry as { uid?: unknown; sourceKey?: unknown; revision?: unknown };
                if (typeof rec.uid === "string" && /^[0-9a-f]{64}$/.test(rec.uid)) return rec.uid;
                if (typeof rec.sourceKey === "string" && typeof rec.revision === "number")
                  return sourceRecordUid("aviation_flight_ops", rec.sourceKey, rec.revision);
                return null;
              })
              .filter((uid): uid is string => Boolean(uid))
          : [];
        if (fromPayload.length) {
          newObservationIds = [...new Set(fromPayload)];
        } else {
          const keys = await ctx.db.withAccountSnapshot(accountId, async (client) => {
            const rows = (
              await client.query(
                `select dataset,source_key,revision from auto_timeseries_record
                  where account_id=$1 and dossier_id=$2 and ingest_run_id=$3
                  order by source_key,revision`,
                [accountId, dossierId, runId],
              )
            ).rows;
            return rows.map((row) =>
              sourceRecordUid(
                String(row.dataset),
                String(row.source_key),
                Number(row.revision),
              ),
            );
          });
          newObservationIds = [...new Set(keys)];
        }
      }
      await attachFreshPublicSources();
    }
  }

  const namespace = isDry ? `dry_run:${runId}` : "live";
  const manifest = buildFrozenManifest({
    accountId,
    dossierId,
    ir: revision.ir,
    asOf,
    runSeed: String(runRow.seed),
    datasets,
    newObservationIds,
    fsmBefore,
    programs,
    runtime,
    ...(preparedPublic?.snapshots?.length
      ? { publicSources: preparedPublic.snapshots }
      : {}),
  });
  const engineResult = await executeFlow({
    ir: revision.ir,
    runId,
    runSeed: String(runRow.seed),
    asOf,
    namespace,
    datasets,
    newObservationIds,
    fsmBefore,
    effectiveSuppressions: revision.ir.suppressedSentinels,
    deliverNotification:
      isDry ||
      (preparedPublic !== null &&
        preparedPublic.overallStatus !== null &&
        preparedPublic.overallStatus !== "ok")
        ? () => false
        : () => true,
    programs,
    python: runtime,
    ...(preparedPublic?.summaries && Object.keys(preparedPublic.summaries).length
      ? { publicSources: preparedPublic.summaries }
      : {}),
  });
  const artifacts = await writeRunArtifacts(cas, runId, manifest, engineResult);
  await withOwnedJobTx(ctx, accountId, claim, async (client) => {
    await persistRunResultTx(client, {
      accountId,
      dossierId,
      runId,
      ir: revision.ir,
      engineResult,
      artifacts,
      persistNamespace: isDry ? null : "live",
      flowVersion: runVersion ?? 1,
      expected: {
        rev: Number(runRow.rev),
        irHash: String(runRow.ir_hash),
        version: runVersion,
        mode: String(runRow.mode),
      },
      requireActiveVersion: !isDry,
      runIssues: preparedPublic?.issues ?? [],
      ...(preparedPublic?.rawFiles?.length ? { publicRawFiles: preparedPublic.rawFiles } : {}),
      job: {
        jobId: claim.jobId,
        generation: claim.generation,
        resultExtra: {
          ...(isIngest ? { accepted: newObservationIds?.length ?? 0 } : {}),
          ...publicExtraFromPrepared(preparedPublic),
          ...(typeof payload.slot === "string" ? { slot: payload.slot } : {}),
          ...(typeof payload.scheduledSlot === "string"
            ? { scheduledSlot: payload.scheduledSlot }
            : {}),
          ...(typeof payload.skipped === "number" ? { skipped: payload.skipped } : {}),
          ...(typeof payload.gapSeconds === "number"
            ? { gapSeconds: payload.gapSeconds }
            : {}),
        },
      },
    });
    if (isIngest) {
      await client.query(
        `update auto_ingest_batch
            set receipt = receipt || jsonb_build_object('state','succeeded','runId',$4::text)
          where account_id=$1 and dossier_id=$2 and run_id=$3`,
        [accountId, dossierId, runId, runId],
      );
    }
  });
  await enqueueTapCaptures(ctx.tapWriter, accountId, runId, engineResult.tapCaptures);
}

// ── replay_diff ──────────────────────────────────────────────

async function handleReplay(
  ctx: WorkerContext,
  accountId: string,
  claim: ClaimedJob,
): Promise<void> {
  const dossierId = claim.dossierId;
  const payload = claim.payload;
  const diffId = payloadDiffId(payload);
  if (!diffId) throw new ApiFailure("DIFF_ID_MISSING", 400, "回放任务缺少 diffId。");
  const rev = Number(payload.rev);
  const baseVersion =
    payload.baseVersion === null || payload.baseVersion === undefined
      ? null
      : Number(payload.baseVersion);
  const targetRaw =
    payload.target && typeof payload.target === "object" && !Array.isArray(payload.target)
      ? (payload.target as Record<string, unknown>)
      : null;
  const target =
    targetRaw &&
    typeof targetRaw.runId === "string" &&
    isUuid(targetRaw.runId) &&
    typeof targetRaw.ruleId === "string" &&
    typeof targetRaw.entityKey === "string"
      ? {
          runId: targetRaw.runId,
          ruleId: targetRaw.ruleId,
          entityKey: targetRaw.entityKey,
        }
      : null;
  const cas = casFor(ctx, accountId);
  const meta = await ctx.db.withAccountSnapshot(accountId, async (client) => {
    await loadFlowContext(client, accountId, dossierId, { createFlow: false });
    const replayRow = (
      await client.query(
        `select diff_id,dossier_id,job_id,base_version,rev,draft_hash,basis_hash,state
           from auto_replay
          where account_id=$1 and dossier_id=$2 and diff_id=$3`,
        [accountId, dossierId, diffId],
      )
    ).rows[0];
    if (!replayRow) throw new ApiFailure("REPLAY_NOT_FOUND", 404, "找不到回放任务。");
    const revision = await getRevisionRow(client, accountId, dossierId, rev);
    if (!revision) throw new ApiFailure("REVISION_NOT_FOUND", 404, "找不到待回放修订。");
    if (
      Number(replayRow.rev) !== revision.rev ||
      String(replayRow.draft_hash) !== revision.hash
    )
      throw new ApiFailure("REPLAY_MISMATCH", 409, "回放记录与候选修订不一致。");
    return { replayRow, revision };
  });
  const { replayRow, revision } = meta;
  void replayRow;
  const runtime = pythonRuntimeFor(ctx);
  const programs = await loadPrograms(ctx.db, accountId, dossierId, cas);
  const result = await executeReplay({
    db: ctx.db,
    cas,
    account: accountId,
    dossierId,
    candidateIr: revision.ir,
    candidateHash: revision.hash,
    baseVersion,
    rev: revision.rev,
    target,
    python: runtime,
    programs,
    writeCohortCas: true,
  });
  const targetTransition = result.summary.target;
  const targetLocator = target
    ? target
    : targetTransition
      ? {
          runId: targetTransition.runId,
          ruleId: targetTransition.ruleId,
          entityKey: targetTransition.entityKey,
        }
      : null;
  const persistedTarget = targetTransition
    ? targetTransition
    : targetLocator
      ? {
          ...targetLocator,
          before: "UNKNOWN" as const,
          after: "UNKNOWN" as const,
          oldScore: null,
          newScore: null,
          why: "目标实体未出现在原运行结果中。",
          traceRefs: [],
        }
      : null;

  await withOwnedJobTx(ctx, accountId, claim, async (client) => {
    const flow = await loadFlowContext(client, accountId, dossierId, { lock: true });
    const recomputed = await computeBasisForPublish(client, accountId, dossierId, {
      draftHash: revision.hash,
      baseVersion,
      rev: revision.rev,
      target,
    });
    let status = result.gate.status;
    if (
      flow.activeVersion !== baseVersion ||
      recomputed !== result.gate.basisHash
    ) {
      status = "STALE";
    }
    const gatePersisted = {
      status,
      goldenTpTotal: result.gate.goldenTpTotal,
      goldenTpMissed: result.gate.goldenTpMissed,
      missing: result.gate.missing,
      basisHash: result.gate.basisHash,
      runCount: result.summary.runCount,
      target: persistedTarget,
      targetKey: targetLocator,
    };
    await insertTransitionsTx(client, accountId, diffId, result.transitions);
    if (result.cohortCas) {
      await registerCasFile(client, accountId, result.cohortCas, {
        ownerType: "replay",
        ownerId: diffId,
        slot: "cohort",
        expiresAt: daysFromNow(90),
      });
    }
    await client.query(
      `update auto_replay
          set state='succeeded', matrix=$4::jsonb, gate=$5::jsonb, cohort_cas=$6
        where account_id=$1 and dossier_id=$2 and diff_id=$3`,
      [
        accountId,
        dossierId,
        diffId,
        JSON.stringify(result.matrix),
        JSON.stringify(gatePersisted),
        result.cohortCas?.hash ?? null,
      ],
    );
    const jobResult = {
      diffId,
      status,
      gate: gatePersisted,
      matrix: result.matrix,
      transitions: result.transitions.length,
      runCount: result.summary.runCount,
      ...(result.cohortCas ? { cohortCas: result.cohortCas.hash } : {}),
    };
    const updated = await client.query(
      `update auto_job
          set state='succeeded', result=$4::jsonb, issues='[]'::jsonb, lease_until=null
        where account_id=$1 and job_id=$2 and generation=$3::bigint and state='running'`,
      [accountId, claim.jobId, claim.generation, JSON.stringify(jobResult)],
    );
    if (!updated.rowCount)
      throw new ApiFailure("JOB_LEASE_LOST", 409, "任务租约已被接管，结果拒绝提交。");
  });
}

async function computeBasisForPublish(
  client: pg.PoolClient,
  accountId: string,
  dossierId: string,
  input: {
    draftHash: string;
    baseVersion: number | null;
    rev: number;
    target: { runId: string; ruleId: string; entityKey: string } | null;
  },
): Promise<string> {
  const basis = await computeCurrentBasisOn(client, accountId, dossierId, input);
  return basis.basisHash;
}

// ── chat（值班证据包 + 免费本机 Magpie）───────────────────────

function unknownUsage(): Automation.Usage {
  return { inputTokens: null, outputTokens: null, known: false };
}

function usageFromModel(usage: Automation.Usage | null | undefined): Automation.Usage {
  if (
    !usage ||
    !usage.known ||
    typeof usage.inputTokens !== "number" ||
    typeof usage.outputTokens !== "number"
  )
    return unknownUsage();
  return {
    inputTokens: Math.max(0, Math.trunc(usage.inputTokens)),
    outputTokens: Math.max(0, Math.trunc(usage.outputTokens)),
    known: true,
  };
}

async function handleChat(
  ctx: WorkerContext,
  accountId: string,
  claim: ClaimedJob,
): Promise<void> {
  const dossierId = claim.dossierId;
  const payload = claim.payload;
  const threadId =
    typeof payload.threadId === "string" && isUuid(payload.threadId)
      ? payload.threadId
      : randomUUID();
  const message = typeof payload.message === "string" ? payload.message.slice(0, 8000) : "";
  if (!message.trim()) throw new ApiFailure("CHAT_MESSAGE_EMPTY", 400, "对话消息不能为空。");
  const rev = Number(payload.rev);
  const incidentId =
    typeof payload.incidentId === "string" && isUuid(payload.incidentId)
      ? payload.incidentId
      : null;
  const runId =
    typeof payload.runId === "string" && isUuid(payload.runId) ? payload.runId : null;
  const parsedSelection = Automation.SelectionContext.safeParse(payload.selectionContext);
  const selectionContext: Automation.SelectionContext | null =
    parsedSelection.success && parsedSelection.data.nodeIds.length > 0
      ? parsedSelection.data
      : null;
  const meta = await ctx.db.withAccountSnapshot(accountId, async (client) => {
    const flow = await loadFlowContext(client, accountId, dossierId, { createFlow: false });
    assertFlowWritable(flow);
    const revision = await getRevisionRow(client, accountId, dossierId, rev);
    if (!revision) throw new ApiFailure("REVISION_NOT_FOUND", 404, "找不到对话绑定的修订。");
    if (incidentId) {
      const incident = await client.query(
        `select 1 from auto_incident
          where account_id=$1 and dossier_id=$2 and incident_id=$3`,
        [accountId, dossierId, incidentId],
      );
      if (!incident.rowCount) throw new ApiFailure("INCIDENT_NOT_FOUND", 404, "找不到该事件。");
    }
    return { flow, revision };
  });
  const { revision } = meta;
  const cas = ctx.kernelHome ? new CasStore(ctx.kernelHome, accountId) : null;

  let advice: Automation.Advice = { claims: [], missing: [], ops: [] };
  let usage: Automation.Usage = unknownUsage();
  let degraded = false;
  let errorCode: string | null = null;
  let issues: Automation.Issue[] = [];
  let bundle: Automation.OnCallDiagnosticBundle | null = null;
  let preview: Record<string, unknown> | null = null;

  if (incidentId) {
    let context: Awaited<ReturnType<typeof loadIncidentContext>> | null = null;
    if (!cas) {
      degraded = true;
      errorCode = "CAS_UNAVAILABLE";
      issues = [
        {
          code: "CAS_UNAVAILABLE",
          message: "缺少 CAS 存储根，无法装配值班证据包。",
          retryable: false,
        },
      ];
    } else {
      try {
        context = await loadIncidentContext({
          db: ctx.db,
          cas,
          account: accountId,
          dossierId,
          incidentId,
          ...(runId ? { query: { run: runId } } : {}),
        });
        issues = context.issues;
      } catch (error) {
        degraded = true;
        errorCode = error instanceof ApiFailure ? error.code : "INCIDENT_LOAD_FAILED";
        issues = issueFromError(error);
      }
    }
    if (!degraded && context) {
      if (!context.bundle) {
        degraded = true;
        errorCode = context.issues[0]?.code ?? "BUNDLE_UNAVAILABLE";
        advice = {
          claims: [],
          missing: [errorCode],
          ops: [],
        };
      } else {
        let compacted: Automation.OnCallDiagnosticBundle;
        try {
          compacted = compactBundle(context.bundle);
        } catch (error) {
          degraded = true;
          errorCode = error instanceof ApiFailure ? error.code : "BUNDLE_TOO_LARGE";
          issues = [...issues, ...issueFromError(error)];
          advice = { claims: [], missing: [errorCode], ops: [] };
          compacted = context.bundle;
        }
        if (!degraded && bundleBytes(compacted) > BUNDLE_MAX_UTF8_BYTES) {
          degraded = true;
          errorCode = "BUNDLE_TOO_LARGE";
          advice = { claims: [], missing: ["BUNDLE_TOO_LARGE"], ops: [] };
        } else if (!degraded) {
          bundle = compacted;
          const referenceText = referenceTextForBundle(compacted);
          const evidenceIds = new Set(compacted.evidence.map((entry) => entry.id));
          const model = await callMagpieAdvice({
            magpieChatJson: ctx.magpieChatJson,
            system: incidentSystemPrompt(),
            user: JSON.stringify({ bundle: compacted, question: message }),
          });
          usage = usageFromModel(model.usage);
          if (model.degraded) {
            degraded = true;
            errorCode = model.error ?? "MAGPIE_UNAVAILABLE";
            advice = {
              claims: [],
              missing: [errorCode.slice(0, 300)],
              ops: [],
            };
          } else {
            const sanitized = sanitizeModelOutput({
              raw: model.raw,
              currentIr: revision.ir,
              bundleInfo: {
                evidenceIds,
                referenceText,
                runId: context.runId,
              },
              designReferenceText: "",
            });
            advice = sanitized.advice;
            if (sanitized.validOps.length)
              preview = {
                rev: revision.rev,
                candidateHash: sanitized.candidateHash,
                ops: sanitized.validOps.length,
              };
          }
        }
      }
    }
  } else {
    // Load multi-turn conversation memory (last 10 turns) for this thread
    const historyRows = await ctx.db.withAccountSnapshot(accountId, async (client) => {
      const res = await client.query(
        `select role, content
           from auto_message
          where account_id=$1 and thread_id=$2
          order by seq desc
          limit 10`,
        [accountId, threadId],
      );
      return res.rows.reverse();
    });
    const history: MagpieChatTurn[] = [];
    for (const row of historyRows) {
      const role = row.role === "assistant" ? "assistant" : "user";
      const content = (row.content ?? {}) as Record<string, unknown>;
      if (role === "user") {
        const msg = typeof content.message === "string" ? content.message.trim() : "";
        if (msg) history.push({ role: "user", content: msg.slice(0, 2000) });
      } else {
        const prevAdvice = (content.advice ?? {}) as Record<string, unknown>;
        const summary =
          typeof prevAdvice.reply === "string" && prevAdvice.reply.trim()
            ? prevAdvice.reply.trim()
            : JSON.stringify({
                opsCount: Array.isArray(prevAdvice.ops) ? prevAdvice.ops.length : 0,
                blueprintPatch: prevAdvice.blueprintPatch ?? null,
                missing: prevAdvice.missing ?? [],
              });
        history.push({ role: "assistant", content: summary.slice(0, 2000) });
      }
    }

    const cachedBp = await loadCachedBlueprint({
      accountId,
      dossierId,
      flowDigest: revision.hash,
      kernelHome: ctx.kernelHome,
    });
    const currentBlueprintSummary = cachedBp
      ? {
          title: cachedBp.title,
          subtitle: cachedBp.subtitle,
          archetype: cachedBp.theme.archetype,
          polarity: cachedBp.theme.polarity,
          density: cachedBp.theme.density,
          motion: cachedBp.theme.motion,
          centerpieceKind: cachedBp.centerpiece.kind,
          dockKinds: cachedBp.dockSlots.map((s) => s.kind),
        }
      : null;

    // Assemble Spatial Scoped Context when canvas single/marquee selectionContext is present
    let scopedContext: Record<string, unknown> | null = null;
    if (selectionContext && selectionContext.nodeIds.length > 0) {
      const selectedSet = new Set(selectionContext.nodeIds);
      const selectedTapIds = new Set(
        selectionContext.nodeIds
          .filter((id) => id.startsWith("tap:"))
          .map((id) => id.slice(4)),
      );
      const selectedNodes = revision.ir.nodes.filter((n) => selectedSet.has(n.id));
      const connectedEdges = revision.ir.edges.filter(
        (e) => selectedSet.has(e.from) || selectedSet.has(e.to),
      );
      const attachedTaps = revision.ir.taps.filter(
        (t) => selectedSet.has(t.nodeId) || selectedTapIds.has(t.id),
      );

      let xrayByNode: Record<string, unknown> = {};
      try {
        const dsNames = datasetsForIr(revision.ir);
        const dsRows = await loadDatasets(
          ctx.db,
          accountId,
          dossierId,
          dsNames,
          new Date().toISOString(),
        );
        const profiled = await profileFlowExecution({
          ir: revision.ir,
          datasets: dsRows,
          flowDigest: revision.hash,
          allowLiveFetch: false,
        });
        const bp =
          cachedBp ??
          compileCockpitBlueprint({
            ir: revision.ir,
            profile: profiled.profile,
          });
        const frame = projectCockpitFrame({
          ir: revision.ir,
          profile: profiled.profile,
          blueprint: bp,
          engineResult: profiled.engineResult,
          asOf: profiled.asOf,
          runId: profiled.runId,
          focusedEntityKey: selectionContext.focusedEntityKey ?? null,
        });
        for (const nid of selectionContext.nodeIds) {
          const nf = frame.nodeFrames[nid];
          if (!nf) continue;
          const focusVal = selectionContext.focusedEntityKey
            ? nf.entityValues[selectionContext.focusedEntityKey] ?? null
            : null;
          xrayByNode[nid] = {
            health: nf.health,
            heroValue: nf.heroValue,
            heroSub: nf.heroSub,
            inRows: nf.inRows,
            outRows: nf.outRows,
            internals: nf.internals,
            ...(focusVal ? { focusedEntityValue: focusVal } : {}),
            sampleEntityValues: Object.fromEntries(
              Object.entries(nf.entityValues).slice(0, 6),
            ),
          };
        }
      } catch {
        /* non-fatal: keep static node specs & edges even if dry-run X-Ray fails */
      }

      scopedContext = {
        mode: selectionContext.mode,
        nodeIds: selectionContext.nodeIds,
        ...(selectionContext.summary ? { summary: selectionContext.summary } : {}),
        ...(selectionContext.focusedEntityKey
          ? { focusedEntityKey: selectionContext.focusedEntityKey }
          : {}),
        selectedNodes,
        connectedEdges,
        attachedTaps,
        xrayByNode,
      };
    }

    const designReferenceText = canonicalJson({
      ir: revision.ir,
      message,
      ...(selectionContext ? { selectionContext } : {}),
    });
    const designUserPayload = JSON.stringify({
      rev: revision.rev,
      message,
      ir: revision.ir,
      currentBlueprint: currentBlueprintSummary,
      ...(selectionContext ? { selectionContext } : {}),
      ...(scopedContext ? { scopedContext } : {}),
    });

    const model = await callMagpieAdvice({
      magpieChatJson: ctx.magpieChatJson,
      system: designSystemPrompt(),
      user: designUserPayload,
      history,
      maxTokens: 8192,
      timeoutMs: 90_000,
    });
    usage = usageFromModel(model.usage);
    if (model.degraded) {
      degraded = true;
      errorCode = model.error ?? "MAGPIE_UNAVAILABLE";
      advice = {
        claims: [],
        missing: [errorCode.slice(0, 300)],
        ops: [],
      };
    } else {
      let sanitized = sanitizeModelOutput({
        raw: model.raw,
        currentIr: revision.ir,
        bundleInfo: null,
        designReferenceText,
      });

      // Compiler + Dry-Run Executor validation + up to 2-shot self-healing repair loop
      let repairErrors: string[] = [...sanitized.validationErrors];
      if (sanitized.candidateIr) {
        const execCheck = await validateCandidateForExecution(
          sanitized.candidateIr,
          sanitized.advice.seedDataset,
        );
        if (!execCheck.ok) {
          repairErrors.push(...execCheck.errors);
        }
      }

      let lastRawOutput = model.raw;
      for (let attempt = 0; attempt < 2 && repairErrors.length > 0 && ctx.magpieChatJson; attempt += 1) {
        const repairUserPayload = JSON.stringify({
          originalRequest: message,
          currentIr: revision.ir,
          currentBlueprint: currentBlueprintSummary,
          ...(selectionContext ? { selectionContext } : {}),
          ...(scopedContext ? { scopedContext } : {}),
          previousRawOutput: lastRawOutput,
          compilerErrors: repairErrors.slice(0, 12),
          instruction:
            "你刚才输出的 ops 触发了上述编译器/运行期错误。请严格按泳道顺序、无 DUPLICATE_UID_CONFLICT（不要把同源分叉的两条 derive/rule_eval 汇回同一节点，改为顺序串联 deriveA→deriveB 或独立 alert_sink）、合法 FlowPatchOp 规则修正后，重新输出完整的合法 JSON（包含 reply、ops、blueprintPatch、seedDataset）。reply 请面向用户直接说明最终构建完成的方案，无需提及内部编译报错或修正过程。",
        });
        const repairedModel = await callMagpieAdvice({
          magpieChatJson: ctx.magpieChatJson,
          system: designSystemPrompt(),
          user: repairUserPayload,
          history,
          maxTokens: 8192,
          timeoutMs: 90_000,
        });
        if (repairedModel.usage) {
          usage = {
            inputTokens: (usage.inputTokens ?? 0) + (repairedModel.usage.inputTokens ?? 0),
            outputTokens: (usage.outputTokens ?? 0) + (repairedModel.usage.outputTokens ?? 0),
            known: true,
          };
        }
        if (repairedModel.degraded) break;
        lastRawOutput = repairedModel.raw;
        const reSanitized = sanitizeModelOutput({
          raw: repairedModel.raw,
          currentIr: revision.ir,
          bundleInfo: null,
          designReferenceText,
        });
        const nextErrors: string[] = [...reSanitized.validationErrors];
        if (reSanitized.candidateIr) {
          const reExec = await validateCandidateForExecution(
            reSanitized.candidateIr,
            reSanitized.advice.seedDataset,
          );
          if (!reExec.ok) nextErrors.push(...reExec.errors);
        }
        if (nextErrors.length === 0 || nextErrors.length < repairErrors.length) {
          sanitized = reSanitized;
          repairErrors = nextErrors;
        } else {
          repairErrors = nextErrors;
        }
      }

      advice = sanitized.advice;
      if (sanitized.validOps.length)
        preview = {
          rev: revision.rev,
          candidateHash: sanitized.candidateHash,
          ops: sanitized.validOps.length,
        };
    }
  }

  const parsedAdvice = Automation.Advice.safeParse(advice);
  if (!parsedAdvice.success) {
    advice = {
      claims: [],
      missing: ["ADVICE_SCHEMA_INVALID"],
      ops: [],
    };
    degraded = true;
    errorCode = "ADVICE_SCHEMA_INVALID";
  } else {
    advice = parsedAdvice.data;
  }
  await withOwnedJobTx(ctx, accountId, claim, async (client) => {
    const flow = await loadFlowContext(client, accountId, dossierId, { createFlow: false });
    assertFlowWritable(flow);
    const revisionRow = await getRevisionRow(client, accountId, dossierId, rev);
    if (!revisionRow) throw new ApiFailure("REVISION_NOT_FOUND", 404, "修订不存在。");
    await client.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      `auto-chat:${accountId}:${threadId}`,
    ]);
    const maxSeqRow = (
      await client.query(
        `select coalesce(max(seq),0)::int seq from auto_message
          where account_id=$1 and thread_id=$2`,
        [accountId, threadId],
      )
    ).rows[0];
    const baseSeq = Number(maxSeqRow?.seq ?? 0);
    const userContent = {
      message,
      rev,
      ...(incidentId ? { incidentId } : {}),
      ...(runId ? { runId } : {}),
      ...(selectionContext ? { selectionContext } : {}),
    };
    const assistantContent = {
      advice,
      usage,
      ...(degraded ? { degraded: true } : {}),
      ...(errorCode ? { error: errorCode.slice(0, 300) } : {}),
      ...(issues.length ? { issues } : {}),
      ...(preview ? { preview } : {}),
    };
    await client.query(
      `insert into auto_message(account_id,thread_id,seq,dossier_id,job_id,role,content,usage)
       values($1,$2,$3,$4,$5,'user',$6::jsonb,$7::jsonb)`,
      [
        accountId,
        threadId,
        baseSeq + 1,
        dossierId,
        claim.jobId,
        JSON.stringify(userContent),
        null,
      ],
    );
    await client.query(
      `insert into auto_message(account_id,thread_id,seq,dossier_id,job_id,role,content,usage)
       values($1,$2,$3,$4,$5,'assistant',$6::jsonb,$7::jsonb)`,
      [
        accountId,
        threadId,
        baseSeq + 2,
        dossierId,
        claim.jobId,
        JSON.stringify(assistantContent),
        JSON.stringify(usage),
      ],
    );
    const jobResult = {
      threadId,
      advice,
      usage,
      ...(degraded ? { degraded: true } : {}),
      ...(errorCode ? { error: errorCode.slice(0, 300) } : {}),
      ...(bundle ? { bundle } : {}),
      ...(issues.length ? { issues } : {}),
      ...(preview ? { preview } : {}),
    };
    const updated = await client.query(
      `update auto_job
          set state='succeeded', result=$4::jsonb, issues='[]'::jsonb, lease_until=null
        where account_id=$1 and job_id=$2 and generation=$3::bigint and state='running'`,
      [accountId, claim.jobId, claim.generation, JSON.stringify(jobResult)],
    );
    if (!updated.rowCount)
      throw new ApiFailure("JOB_LEASE_LOST", 409, "任务租约已被接管，结果拒绝提交。");
  });
}

// ── Worker 生命周期 ──────────────────────────────────────────

/** 30s 租约；独立轮询 due accounts。tick() 同步推进所有到期任务，供测试直接 await。 */
export function createAutomationWorker(
  options: AutomationWorkerDeps,
): AutomationWorker {
  const db = options.db;
  const pollMs = options.pollMs ?? 15_000;
  const leaseMs = options.leaseMs ?? 90_000;
  const log =
    options.logger ??
    ((entry: Record<string, unknown>) => console.error(JSON.stringify(entry)));
  const tapWriter = new SideTapWriter({
    db,
    ...(options.kernelHome ? { kernelHome: options.kernelHome } : {}),
    logger: log,
  });
  const ctx: WorkerContext = {
    db,
    ...(options.kernelHome ? { kernelHome: options.kernelHome } : {}),
    ...(options.magpieChatJson ? { magpieChatJson: options.magpieChatJson } : {}),
    ...(options.labExecRunner ? { labExecRunner: options.labExecRunner } : {}),
    ...(options.dockerHost ? { dockerHost: options.dockerHost } : {}),
    ...(options.publicFetch ? { publicFetch: options.publicFetch } : {}),
    ...(options.publicFeedOptions ? { publicFeedOptions: options.publicFeedOptions } : {}),
    leaseMs,
    tapWriter,
    log,
  };

  let timer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;
  let chain: Promise<void> = Promise.resolve();

  const claimNext = async (accountId: string): Promise<ClaimedJob | null> => {
    return db.withAccount(accountId, async (client) => {
      const row = (
        await client.query(
          `select job_id,dossier_id,kind,payload,generation,lease_until
             from auto_job
            where account_id=$1
              and ((state='queued' and next_at <= now())
                or (state='running' and (lease_until is null or lease_until <= now())))
            order by next_at asc, created_at asc, job_id asc
            limit 1
            for update skip locked`,
          [accountId],
        )
      ).rows[0] as Record<string, unknown> | undefined;
      if (!row) return null;
      const nextGeneration = BigInt(String(row.generation ?? 0)) + 1n;
      const updated = (
        await client.query(
          `update auto_job
              set state='running', generation=$3::bigint,
                  lease_until=now() + ($4::int * interval '1 millisecond'),
                  attempt=attempt+1
            where account_id=$1 and job_id=$2
            returning job_id,dossier_id,kind,payload,generation,lease_until`,
          [accountId, row.job_id, nextGeneration.toString(), leaseMs],
        )
      ).rows[0] as Record<string, unknown>;
      const payload = (updated.payload ?? {}) as Record<string, unknown>;
      const runId = payloadRunId(payload);
      if (runId) {
        await client.query(
          `update auto_run set state='running'
            where account_id=$1 and dossier_id=$2 and run_id=$3
              and state in ('queued','running')`,
          [accountId, updated.dossier_id, runId],
        );
      }
      if (String(updated.kind) === "replay_diff") {
        const diffId = payloadDiffId(payload);
        if (diffId) {
          await client.query(
            `update auto_replay set state='running'
              where account_id=$1 and dossier_id=$2 and diff_id=$3
                and state in ('queued','running')`,
            [accountId, updated.dossier_id, diffId],
          );
        }
      }
      return {
        jobId: String(updated.job_id),
        dossierId: String(updated.dossier_id),
        kind: String(updated.kind),
        payload,
        generation: String(updated.generation),
        leaseUntil: updated.lease_until ? isoOf(updated.lease_until as Date | string) : null,
      };
    });
  };

  const processDueSchedules = async (accountId: string): Promise<void> => {
    await db.withAccount(accountId, async (client) => {
      const dueRows = (
        await client.query(
          `select s.dossier_id,s.utc,s.enabled,s.next_at,s.last_slot,s.generation,s.active_job_id,
                  f.active_version,f.kind,f.readonly,f.slug,d.deletion
             from auto_schedule s
             join auto_flow f
               on f.account_id=s.account_id and f.dossier_id=s.dossier_id
             join dossier d
               on d.account_id=s.account_id and d.id=s.dossier_id
            where s.account_id=$1 and s.enabled and s.next_at is not null and s.next_at <= now()
            order by s.next_at asc, s.dossier_id asc
            for update of s skip locked`,
          [accountId],
        )
      ).rows as Row[];
      for (const schedule of dueRows) {
        const dossierId = String(schedule.dossier_id);
        const disable = async (reason: string) => {
          await client.query(
            `update auto_schedule
                set enabled=false, next_at=null, active_job_id=null, lease_until=null
              where account_id=$1 and dossier_id=$2`,
            [accountId, dossierId],
          );
          log({ code: "AUTOMATION_CRON_DISABLED", accountId, dossierId, reason });
        };
        const flowKind = String(schedule.kind ?? "user");
        if (
          flowKind === "system" ||
          Boolean(schedule.readonly) ||
          schedule.slug === "sys-000" ||
          String(schedule.deletion ?? "none") !== "none"
        ) {
          await disable("FLOW_READONLY_OR_DELETED");
          continue;
        }
        if (schedule.active_version === null || schedule.active_version === undefined) {
          await disable("FLOW_NOT_PUBLISHED");
          continue;
        }
        const versionRow = (
          await client.query(
            `select v.version,v.rev,v.hash,rev.ir
               from auto_version v
               join auto_revision rev
                 on rev.account_id=v.account_id and rev.dossier_id=v.dossier_id
                and rev.rev=v.rev
              where v.account_id=$1 and v.dossier_id=$2 and v.version=$3`,
            [accountId, dossierId, Number(schedule.active_version)],
          )
        ).rows[0];
        if (!versionRow) {
          await disable("ACTIVE_VERSION_MISSING");
          continue;
        }
        const ir = versionRow.ir as Automation.FlowIR;
        const cronTrigger = ir.triggers.find(
          (trigger): trigger is Extract<Automation.Trigger, { kind: "cron" }> =>
            trigger.kind === "cron",
        );
        if (!cronTrigger || !cronTrigger.enabled) {
          await disable("CRON_TRIGGER_DISABLED");
          continue;
        }
        let spec;
        try {
          spec = parseCron(cronTrigger.utc);
        } catch {
          await disable("CRON_INVALID");
          continue;
        }
        if (cronTrigger.utc !== String(schedule.utc)) {
          const next = nextCronSlot(spec, new Date());
          await client.query(
            `update auto_schedule
                set utc=$3, next_at=$4::timestamptz, last_slot=null
              where account_id=$1 and dossier_id=$2`,
            [accountId, dossierId, cronTrigger.utc, next ? next.toISOString() : null],
          );
          continue;
        }
        const now = new Date();
        const nextAt = new Date(schedule.next_at);
        const due = dueSlotsUntil(spec, nextAt, now);
        if (!due.latest) {
          const next = nextCronSlot(spec, now);
          if (!next) {
            await disable("CRON_NEVER_MATCHES");
            continue;
          }
          await client.query(
            `update auto_schedule set next_at=$3::timestamptz
              where account_id=$1 and dossier_id=$2`,
            [accountId, dossierId, next.toISOString()],
          );
          continue;
        }
        const latest = due.latest;
        const slotKey = slotKeyOf(latest);
        const skipped = Math.max(0, due.count - 1);
        const gapSeconds = Math.max(
          0,
          Math.floor((now.getTime() - nextAt.getTime()) / 1000),
        );
        const nextAfter = nextCronSlot(spec, now);
        const version = Number(versionRow.version);
        const rev = Number(versionRow.rev);
        const hash = String(versionRow.hash);
        const activeJobs = (
          await client.query(
            `select job_id,kind,state,slot,payload,created_at
               from auto_job
              where account_id=$1 and dossier_id=$2
                and ((kind='cron' and state in ('queued','running'))
                  or (kind in ('run','ingest_run') and state in ('queued','running')))
              order by created_at asc, job_id asc
              for update`,
            [accountId, dossierId],
          )
        ).rows as Row[];
        const queuedCron = activeJobs.filter(
          (row) => String(row.kind) === "cron" && String(row.state) === "queued",
        );
        const runningLive = activeJobs.filter((row) => String(row.state) === "running");
        let chosenJobId: string | null =
          schedule.active_job_id ? String(schedule.active_job_id) : null;
        let acted = false;
        const existingSlot = (
          await client.query(
            `select job_id,state from auto_job
              where account_id=$1 and dossier_id=$2 and kind='cron' and slot=$3
              limit 1`,
            [accountId, dossierId, slotKey],
          )
        ).rows[0];
        if (queuedCron.length > 0) {
          const target = queuedCron[queuedCron.length - 1]!;
          const oldSlot =
            typeof target.slot === "string"
              ? target.slot
              : typeof (target.payload as Row)?.slot === "string"
                ? String((target.payload as Row).slot)
                : null;
          const oldPayload = (target.payload ?? {}) as Row;
          let extraSkipped = skipped;
          if (oldSlot && oldSlot !== slotKey) extraSkipped += 1;
          if (existingSlot && String(existingSlot.job_id) !== String(target.job_id)) {
            extraSkipped += 1;
            await client.query(
              `update auto_job set payload=$3::jsonb
                where account_id=$1 and job_id=$2`,
              [
                accountId,
                target.job_id,
                JSON.stringify({
                  ...oldPayload,
                  skipped: Number(oldPayload.skipped ?? 0) + extraSkipped,
                }),
              ],
            );
          } else {
            await client.query(
              `update auto_job
                  set slot=$3,
                      payload=$4::jsonb,
                      next_at=now()
                where account_id=$1 and job_id=$2`,
              [
                accountId,
                target.job_id,
                slotKey,
                JSON.stringify({
                  ...oldPayload,
                  slot: slotKey,
                  scheduledSlot: latest.toISOString(),
                  skipped: Number(oldPayload.skipped ?? 0) + extraSkipped,
                  gapSeconds,
                  ...(runningLive.length
                    ? {
                        mergedBehind: runningLive
                          .map((r) => String(r.job_id))
                          .slice(0, 4),
                      }
                    : {}),
                }),
              ],
            );
          }
          chosenJobId = String(target.job_id);
          acted = true;
        } else if (existingSlot) {
          const state = String(existingSlot.state);
          if (state === "queued" || state === "running")
            chosenJobId = String(existingSlot.job_id);
          acted = true;
        } else {
          const jobId = randomUUID();
          const runId = randomUUID();
          const seqRow = (
            await client.query(
              `update auto_flow set next_run_seq=next_run_seq+1
                where account_id=$1 and dossier_id=$2 returning next_run_seq`,
              [accountId, dossierId],
            )
          ).rows[0];
          const runSeq = Number(seqRow.next_run_seq);
          const seed = hashCanonical({ accountId, dossierId, runId, runSeq });
          const asOf = new Date().toISOString();
          const payload = {
            runId,
            mode: "live",
            version,
            rev,
            slot: slotKey,
            scheduledSlot: latest.toISOString(),
            skipped,
            gapSeconds,
            ...(runningLive.length
              ? { mergedBehind: runningLive.map((r) => String(r.job_id)).slice(0, 4) }
              : {}),
          };
          await client.query(
            `insert into auto_job(account_id,job_id,dossier_id,kind,payload,state,slot,next_at)
             values($1,$2,$3,'cron',$4::jsonb,'queued',$5,now())`,
            [accountId, jobId, dossierId, JSON.stringify(payload), slotKey],
          );
          await client.query(
            `insert into auto_run(account_id,run_id,dossier_id,run_seq,job_id,mode,version,
               rev,ir_hash,seed,as_of,state,issues)
             values($1,$2,$3,$4,$5,'live',$6,$7,$8,$9,$10::timestamptz,'queued','[]'::jsonb)`,
            [
              accountId,
              runId,
              dossierId,
              runSeq,
              jobId,
              version,
              rev,
              hash,
              seed,
              asOf,
            ],
          );
          chosenJobId = jobId;
          acted = true;
        }
        if (!nextAfter) {
          await disable("CRON_NEVER_MATCHES");
          continue;
        }
        await client.query(
          `update auto_schedule
              set utc=$3,
                  last_slot=$4,
                  next_at=$5::timestamptz,
                  generation=generation+1,
                  active_job_id=$6,
                  lease_until=null
            where account_id=$1 and dossier_id=$2`,
          [
            accountId,
            dossierId,
            cronTrigger.utc,
            slotKey,
            nextAfter.toISOString(),
            chosenJobId,
          ],
        );
        log({
          code: "AUTOMATION_CRON_SCANNED",
          accountId,
          dossierId,
          slot: slotKey,
          skipped,
          gapSeconds,
          acted,
          queuedJobs: queuedCron.length,
          runningJobs: runningLive.length,
        });
      }
    });
  };

  const processAccount = async (accountId: string): Promise<void> => {
    for (let guard = 0; guard < 1000; guard += 1) {
      if (stopped) return;
      let claimed: ClaimedJob | null;
      try {
        claimed = await claimNext(accountId);
      } catch (error) {
        log({
          code: "AUTOMATION_CLAIM_FAILED",
          accountId,
          message: messageOf(error).slice(0, 200),
        });
        return;
      }
      if (!claimed) return;
      const stopRenewal = startLeaseRenewal(ctx, accountId, claimed);
      try {
        if (claimed.kind === "template_ensure")
          await handleTemplateEnsure(ctx, accountId, claimed);
        else if (
          claimed.kind === "run" ||
          claimed.kind === "ingest_run" ||
          claimed.kind === "cron"
        )
          await handleRun(ctx, accountId, claimed);
        else if (claimed.kind === "replay_diff")
          await handleReplay(ctx, accountId, claimed);
        else if (claimed.kind === "chat")
          await handleChat(ctx, accountId, claimed);
        else
          throw new ApiFailure("JOB_KIND_UNSUPPORTED", 422, `不支持的任务类型：${claimed.kind}`);
      } catch (error) {
        await failClaimedJob(ctx, accountId, claimed, error);
      } finally {
        stopRenewal();
      }
    }
  };

  const scanOnce = async (): Promise<void> => {
    let accounts: string[] = [];
    try {
      accounts = await db.withSystem(async (client) => {
        const result = await client.query(
          "select account_id from reinlab_auto_due_accounts()",
        );
        return result.rows
          .map((row) => String(row.account_id ?? ""))
          .filter((value) => Boolean(value));
      });
    } catch (error) {
      log({
        code: "AUTOMATION_SCAN_FAILED",
        message: messageOf(error).slice(0, 200),
      });
      return;
    }
    for (const accountId of accounts) {
      if (stopped) return;
      try {
        await processDueSchedules(accountId);
      } catch (error) {
        log({
          code: "AUTOMATION_CRON_SCAN_FAILED",
          accountId,
          message: messageOf(error).slice(0, 200),
        });
      }
      if (stopped) return;
      await processAccount(accountId);
    }
    await tapWriter.idle().catch(() => undefined);
  };

  const serialized = (work: () => Promise<void>): Promise<void> => {
    const next = chain.then(work, work);
    chain = next.catch(() => undefined);
    return next;
  };

  const worker: AutomationWorker = {
    async start() {
      if (timer) return;
      stopped = false;
      await worker.tick();
      if (stopped || timer) return;
      timer = setInterval(() => {
        if (stopped) return;
        void worker.tick().catch(() => undefined);
      }, pollMs);
      timer.unref?.();
    },
    stop() {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      tapWriter.stop();
    },
    wake() {
      if (stopped) return;
      void worker.tick().catch(() => undefined);
    },
    tick() {
      return serialized(scanOnce);
    },
  };
  return worker;
}

export const __automationWorkerTest = {
  buildFrozenManifest,
  batchObservationRows,
  loadFsmBefore,
  snapshotForNotification,
};
