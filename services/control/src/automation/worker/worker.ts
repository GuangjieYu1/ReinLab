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
import { loadIncidentContext, referenceTextForBundle } from "../assistant/bundle";
import {
  BUNDLE_MAX_UTF8_BYTES,
  bundleBytes,
  callMagpieAdvice,
  compactBundle,
  designSystemPrompt,
  incidentSystemPrompt,
  sanitizeModelOutput,
  type MagpieJsonPort,
} from "../assistant/oncall";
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
};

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
}): FrozenManifest {
  const schemas = schemasForIr(input.ir);
  const datasetNames = [...new Set([...datasetsForIr(input.ir), ...Object.keys(input.datasets)])].sort();
  const sources: FrozenManifest["sources"] = datasetNames.map((dataset) => {
    const records = input.datasets[dataset] ?? [];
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
            issues='[]'::jsonb, ended_at=now()
      where account_id=$1 and dossier_id=$2 and run_id=$3
        and state in ('queued','running','failed')`,
    [accountId, dossierId, runId, artifacts.manifestCas.hash, artifacts.resultCas.hash],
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
          `select state,generation,lease_until,kind,payload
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
      await client.query(
        `update auto_job
            set state='failed', issues=$3::jsonb, result=null, lease_until=null
          where account_id=$1 and job_id=$2`,
        [accountId, claim.jobId, JSON.stringify(issues)],
      );
      const payload = (row.payload ?? {}) as Record<string, unknown>;
      const runId = payloadRunId(payload);
      if (runId) {
        await client.query(
          `update auto_run
              set state='failed', issues=$4::jsonb, ended_at=now()
            where account_id=$1 and dossier_id=$2 and run_id=$3
              and state in ('queued','running')`,
          [accountId, claim.dossierId, runId, JSON.stringify(issues)],
        );
      }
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

async function handleTemplateEnsure(
  ctx: WorkerContext,
  accountId: string,
  claim: ClaimedJob,
): Promise<void> {
  const payload = claim.payload;
  const dossierId = claim.dossierId;
  const slug = String(payload.slug ?? "");
  if (slug !== "aviation-risk")
    throw new ApiFailure("TEMPLATE_NOT_FOUND", 404, "Batch 1 仅支持 aviation-risk 模板。");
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
        `select run_id,dossier_id,run_seq,job_id,mode,version,rev,ir_hash,seed,as_of,state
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
    }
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
    deliverNotification: isDry ? () => false : () => true,
    programs,
    python: runtime,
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
      job: {
        jobId: claim.jobId,
        generation: claim.generation,
        resultExtra: isIngest
          ? { accepted: newObservationIds?.length ?? 0 }
          : {},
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
    const designReferenceText = canonicalJson({
      ir: revision.ir,
      message,
    });
    const model = await callMagpieAdvice({
      magpieChatJson: ctx.magpieChatJson,
      system: designSystemPrompt(),
      user: JSON.stringify({
        rev: revision.rev,
        message,
        ir: revision.ir,
      }),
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
        bundleInfo: null,
        designReferenceText,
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
  const pollMs = options.pollMs ?? 1000;
  const leaseMs = options.leaseMs ?? 60_000;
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
        else if (claimed.kind === "run" || claimed.kind === "ingest_run")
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
