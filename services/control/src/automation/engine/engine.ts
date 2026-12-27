import { Automation } from "@reinlab/contracts";
import { datasetKeyForConnector } from "../connectors/public-feeds";
import { ApiFailure } from "../../api/errors";
import { canonicalJson, hashCanonical } from "../common";
import { evaluateExpr, truthOf, validateExpr } from "./expr";
import { runPythonSandbox, type PythonSandboxRuntime } from "./python";
import {
  addSentinel,
  buildStatsSketch,
  createSentinelAccumulator,
  finalizeSentinels,
  percentileNearestRank,
  type SentinelAccumulator,
} from "../sentinels/sentinels";
import {
  cloneAlertState,
  emptyAlertState,
  evaluateAlertDecision,
  policyHashOf,
  stateKey,
  type AlertStateSnapshot,
} from "../alerts/fsm";
import { compileForExecution, laneOf } from "../ir/compiler";
import { sha256Hex, type AutomationRow } from "../common";

export type DatasetRecord = {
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
  uid: string;
};

export type EngineNotification = {
  incidentId: string;
  kind: "open" | "escalate";
  observationId: string;
  ruleId: string;
  entityKey: string;
  nodeId: string;
  at: string;
  eventTime: string;
  score: number;
  deviation: number;
  rule: Automation.RuleEvalConfig;
  unit: string;
  title: string;
};

export type EngineOutcome = {
  ruleId: string;
  entityKey: string;
  nodeId: string;
  hit: boolean;
  wouldNotify: boolean;
  notified: boolean;
  score: number | null;
  decisionAt: string;
};

export type TapCapture = {
  nodeId: string;
  tapId: string;
  at: Automation.TapAt;
  columns: string[];
  ttlDays: number;
  rows: Automation.Row[];
  expiredAt: string;
};

export type TraceEntry = {
  trace: Automation.TraceRef;
  steps: Automation.CellTransformStep[];
};

export type EngineNodeResult = {
  nodeId: string;
  kind: Automation.ConfigKind;
  health: "idle" | "running" | "ok" | "warning" | "critical" | "unknown";
  sketch: Automation.NodeStatsSketch;
  sentinels: Automation.SentinelView[];
  edgeCounts: Record<string, { rows: number; rowsPerSec: number | null; lastAt: string | null }>;
  coverage: Record<string, unknown>;
  traces: TraceEntry[];
  inRows: number;
  outRows: number;
  rejected: number;
};

export type EngineResult = {
  nodes: EngineNodeResult[];
  outputsByNode: Record<string, { out: AutomationRow[]; rejected: AutomationRow[] }>;
  outcomes: EngineOutcome[];
  notifications: EngineNotification[];
  incidents: {
    incidentId: string;
    namespace: string;
    ruleId: string;
    entityKey: string;
    nodeId: string;
    openedAt: string;
  }[];
  resolvedIncidents: { incidentId: string; resolvedAt: string }[];
  tapCaptures: TapCapture[];
  fsmAfter: Record<string, AlertStateSnapshot>;
  summaryHash: string;
  rowCount: number;
};

export type EngineInput = {
  ir: Automation.FlowIR;
  runId: string;
  runSeed: string;
  asOf: string;
  namespace: string;
  datasets: Record<string, DatasetRecord[]>;
  newObservationIds: string[] | null;
  fsmBefore: Record<string, AlertStateSnapshot>;
  effectiveSuppressions: Automation.Suppression[];
  deliverNotification?: (notification: EngineNotification) => boolean;
  programs?: Record<string, string>;
  python?: PythonSandboxRuntime;
  limits?: { maxRows?: number };
  /** 公开源抓取元数据（按 dataset key），用于节点 coverage / health 标注与暂停告警可视化。 */
  publicSources?: Record<string, Record<string, unknown>>;
};

export function sourceRecordUid(dataset: string, sourceKey: string, revision: number): string {
  return hashCanonical([dataset, sourceKey, revision]);
}

function scalarValueOf(v: unknown): Automation.Scalar {
  if (v === null || typeof v === "string" || typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (v === undefined) return null;
  return JSON.stringify(v);
}

function coerceField(field: Automation.Field, value: Automation.Scalar): Automation.Scalar {
  if (value === null || value === undefined) return null;
  if (field.type === "float" || field.type === "int") {
    if (typeof value === "number" && Number.isFinite(value)) {
      if (field.type === "int" && !Number.isInteger(value)) return null;
      return value;
    }
    return null;
  }
  if (field.type === "bool") return typeof value === "boolean" ? value : null;
  if (field.type === "timestamp") {
    if (typeof value === "string" && !Number.isNaN(new Date(value).getTime())) return value;
    return null;
  }
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return null;
}

function numberFieldValues(
  rows: AutomationRow[],
  field: string | null,
): { values: number[]; nulls: number } {
  if (!field) return { values: [], nulls: rows.length };
  const values: number[] = [];
  let nulls = 0;
  for (const row of rows) {
    const v = row.values[field];
    if (typeof v === "number" && Number.isFinite(v)) values.push(v);
    else nulls += 1;
  }
  return { values, nulls };
}

function numericFieldOfSchema(
  schema: Map<string, Automation.Field>,
  preferred?: string,
): string | null {
  if (preferred && schema.has(preferred)) {
    const f = schema.get(preferred)!;
    if (f.type === "float" || f.type === "int") return preferred;
  }
  const list = [...schema.values()];
  const metric = list.find(
    (f) => f.role === "metric" && (f.type === "float" || f.type === "int"),
  );
  if (metric) return metric.id;
  const numeric = list.find((f) => f.type === "float" || f.type === "int");
  return numeric?.id ?? null;
}

function entityFieldOfSchema(schema: Map<string, Automation.Field>): string | null {
  const role = [...schema.values()].find((f) => f.role === "entity_id");
  if (role) return role.id;
  for (const id of ["entityKey", "entity_id"]) if (schema.has(id)) return id;
  return null;
}

function timeFieldOfSchema(schema: Map<string, Automation.Field>): string | null {
  const role = [...schema.values()].find((f) => f.role === "event_time");
  if (role) return role.id;
  for (const id of ["eventTime", "event_time"]) if (schema.has(id)) return id;
  return null;
}

function entityKeyOfRow(row: AutomationRow, schema: Map<string, Automation.Field>): string {
  const field = entityFieldOfSchema(schema);
  if (field) {
    const v = row.values[field];
    if (typeof v === "string" && v) return v;
    if (v !== null && v !== undefined) return String(v);
  }
  for (const key of ["entityKey", "entity_id"]) {
    const v = row.values[key];
    if (typeof v === "string" && v) return v;
  }
  return "";
}

function stepsMapAppend(
  map: Map<string, Automation.CellTransformStep[]>,
  uid: string,
  steps: Automation.CellTransformStep[],
  isNew: boolean | undefined,
): void {
  if (isNew === false) return;
  if (!steps.length) return;
  const existing = map.get(uid) ?? [];
  existing.push(...steps);
  if (existing.length > 256) existing.splice(0, existing.length - 256);
  map.set(uid, existing);
}

function mergeRowValues(
  target: Record<string, Automation.Scalar>,
  patch: Record<string, Automation.Scalar>,
): void {
  for (const [k, v] of Object.entries(patch)) target[k] = v;
}

type NodeOutput = { out: AutomationRow[]; rejected: AutomationRow[] };

function incomingRows(
  node: Automation.NodeSpec,
  ir: Automation.FlowIR,
  outputs: Map<string, NodeOutput>,
): { rows: AutomationRow[]; edges: Automation.Edge[] } {
  const edges = ir.edges
    .filter((e) => e.to === node.id)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (!edges.length) return { rows: [], edges };
  const seen = new Set<string>();
  const rows: AutomationRow[] = [];
  for (const edge of edges) {
    const out = outputs.get(edge.from);
    if (!out) continue;
    const list = edge.port === "rejected" ? out.rejected : out.out;
    for (const row of list) {
      if (seen.has(row.uid))
        throw new ApiFailure("DUPLICATE_UID_CONFLICT", 422, "多流入合并出现重复 uid。");
      seen.add(row.uid);
      rows.push(row);
    }
  }
  return { rows, edges };
}

function applyMeasure(
  fn: Automation.Measure["fn"],
  col: string | undefined,
  rows: AutomationRow[],
): Automation.Scalar {
  const raw = col ? rows.map((r) => r.values[col] ?? null) : [];
  if (fn === "count") {
    if (!col) return rows.length;
    return raw.filter((v) => v !== null && v !== undefined).length;
  }
  const present = raw.filter((v) => v !== null && v !== undefined);
  if (fn === "distinct_count")
    return new Set(present.map((v) => canonicalJson(v))).size;
  if (fn === "last") return present.length ? present[present.length - 1]! : null;
  const numbers = present.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  if (!numbers.length) return null;
  if (fn === "sum") return numbers.reduce((a, b) => a + b, 0);
  if (fn === "mean") return numbers.reduce((a, b) => a + b, 0) / numbers.length;
  if (fn === "min") return Math.min(...numbers);
  if (fn === "max") return Math.max(...numbers);
  if (fn === "std") {
    const mean = numbers.reduce((a, b) => a + b, 0) / numbers.length;
    const variance = numbers.reduce((a, b) => a + (b - mean) ** 2, 0) / numbers.length;
    return Math.sqrt(variance);
  }
  return null;
}

function measureField(
  measure: Automation.Measure,
  schema: Map<string, Automation.Field>,
): Automation.Field {
  const base = measure.col ? schema.get(measure.col) : undefined;
  if (measure.fn === "count" || measure.fn === "distinct_count")
    return { id: measure.as, type: "int", nullable: false };
  if (measure.fn === "min" || measure.fn === "max" || measure.fn === "last") {
    return {
      id: measure.as,
      type: base?.type ?? "float",
      nullable: true,
      ...(base?.unit ? { unit: base.unit } : {}),
    };
  }
  return {
    id: measure.as,
    type: "float",
    nullable: true,
    ...(base?.unit ? { unit: base.unit } : {}),
  };
}

function compareOrderValue(a: Automation.Scalar, b: Automation.Scalar, direction: "first" | "last"): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a) < String(b) ? -1 : 1;
}

function captureTapRows(
  rows: AutomationRow[],
  columns: string[],
  schema: Map<string, Automation.Field>,
): Automation.Row[] {
  const explicit = new Set(columns);
  const timeField = timeFieldOfSchema(schema) ?? "eventTime";
  const out: Automation.Row[] = [];
  for (const row of rows) {
    const values: Record<string, Automation.Scalar> = {};
    for (const [k, v] of Object.entries(row.values)) {
      if (k.startsWith("tmp_")) continue;
      if (explicit.size === 0 || explicit.has(k) || k === timeField) values[k] = v;
    }
    if (timeField && row.values[timeField] !== undefined) values[timeField] = row.values[timeField]!;
    out.push({ _row_uid: row.uid, values });
  }
  return out;
}

function traceEntriesForNode(input: {
  nodeId: string;
  rows: AutomationRow[];
  schema: Map<string, Automation.Field>;
  stepsByUid: Map<string, Automation.CellTransformStep[]>;
  reasonsByUid: Map<string, string[]>;
  memberCountByUid?: Map<string, number>;
}): TraceEntry[] {
  const entries: TraceEntry[] = [];
  const { nodeId, rows, schema, stepsByUid, reasonsByUid } = input;
  for (const row of rows) {
    if (row.isNew === false) continue;
    const entityKey = entityKeyOfRow(row, schema);
    const steps = (stepsByUid.get(row.uid) ?? []).map((s) => ({ ...s }));
    const reasons = reasonsByUid.get(row.uid) ?? [];
    const tier: "A" | "B" = reasons.length > 0 ? "A" : "B";
    const ref = hashCanonical({ nodeId, uid: row.uid, steps });
    entries.push({
      trace: {
        nodeId,
        uid: row.uid,
        entityKey,
        tier,
        ref,
        reasons,
        parentCount: input.memberCountByUid?.get(row.uid) ?? 1,
        truncated: false,
      },
      steps,
    });
  }
  entries.sort((a, b) => {
    if (a.trace.tier !== b.trace.tier) return a.trace.tier === "A" ? -1 : 1;
    return a.trace.uid < b.trace.uid ? -1 : a.trace.uid > b.trace.uid ? 1 : 0;
  });
  return entries.slice(0, 500);
}

export async function executeFlow(input: EngineInput): Promise<EngineResult> {
  const ir = input.ir;
  const order = compileForExecution(ir);
  const nodeById = new Map(ir.nodes.map((n) => [n.id, n]));
  const outputs = new Map<string, NodeOutput>();
  const schemas = new Map<string, Map<string, Automation.Field>>();
  const stepsByUid = new Map<string, Automation.CellTransformStep[]>();
  const reasonsByUid = new Map<string, string[]>();
  const memberCountByUid = new Map<string, number>();
  const fsmState = new Map<string, AlertStateSnapshot>();
  for (const [key, state] of Object.entries(input.fsmBefore)) fsmState.set(key, cloneAlertState(state));
  const outcomes: EngineOutcome[] = [];
  const notifications: EngineNotification[] = [];
  const incidents: EngineResult["incidents"] = [];
  const resolvedIncidents: EngineResult["resolvedIncidents"] = [];
  const tapCaptures: TapCapture[] = [];
  const nodeResults: EngineNodeResult[] = [];
  const maxRows = input.limits?.maxRows ?? 100_000;
  const asOfMs = new Date(input.asOf).getTime();
  const newSet = input.newObservationIds === null ? null : new Set(input.newObservationIds);

  let rowCountProcessed = 0;
  const tapByNode = new Map<string, Automation.Tap[]>();
  for (const tap of ir.taps) {
    const list = tapByNode.get(tap.nodeId) ?? [];
    list.push(tap);
    tapByNode.set(tap.nodeId, list);
  }

  const addReasons = (uid: string, reasons: string[]) => {
    if (!reasons.length) return;
    const existing = reasonsByUid.get(uid) ?? [];
    for (const r of reasons) if (!existing.includes(r)) existing.push(r);
    reasonsByUid.set(uid, existing);
  };

  const addNodeTap = (
    node: Automation.NodeSpec,
    rowsForTap: AutomationRow[],
    schema: Map<string, Automation.Field>,
    at: Automation.TapAt,
  ) => {
    for (const tap of tapByNode.get(node.id) ?? []) {
      if (tap.at !== at) continue;
      const captured = captureTapRows(rowsForTap, tap.columns, schema);
      tapCaptures.push({
        nodeId: node.id,
        tapId: tap.id,
        at: tap.at,
        columns: tap.columns,
        ttlDays: tap.ttlDays,
        rows: captured,
        expiredAt: new Date(Date.now() + tap.ttlDays * 86_400_000).toISOString(),
      });
    }
  };

  for (const nodeId of order) {
    const node = nodeById.get(nodeId);
    if (!node) continue;
    const acc: SentinelAccumulator = createSentinelAccumulator(node.id, {
      kind: node.kind,
      config: node.config,
    });
    const inEdges = ir.edges.filter((e) => e.to === node.id);
    const primaryIn = inEdges.sort((a, b) => (a.id < b.id ? -1 : 1))[0];
    const inputSchema = new Map<string, Automation.Field>(
      primaryIn ? schemas.get(primaryIn.from) ?? [] : [],
    );
    let inputRows: AutomationRow[] = [];
    if (node.kind !== "source_table" && node.kind !== "source_http" && node.kind !== "source_sys_events") {
      const incoming = incomingRows(node, ir, outputs);
      inputRows = incoming.rows;
    }
    let inRows = inputRows.length;
    let outRowsList: AutomationRow[] = [];
    let rejectedRows: AutomationRow[] = [];
    let outputSchema = new Map(inputSchema);
    let errors = 0;
    const rejectedCount = { value: 0 };
    let edgeCounts: EngineNodeResult["edgeCounts"] = {};
    let sourceCoverage: Record<string, unknown> | null = null;

    const setEdgeCounts = (outCount: number, rejectedCountValue: number) => {
      const outgoing = ir.edges.filter((e) => e.from === node.id);
      for (const edge of outgoing) {
        const rows = edge.port === "rejected" ? rejectedCountValue : outCount;
        edgeCounts[edge.id] = { rows, rowsPerSec: null, lastAt: input.asOf };
      }
    };

    if (node.kind === "source_table" || node.kind === "source_http") {
      const datasetKey =
        node.kind === "source_table"
          ? node.config.dataset
          : datasetKeyForConnector(node.config.connector);
      const dataset = input.datasets[datasetKey] ?? [];
      if (node.kind === "source_http") {
        const statusInfo =
          input.publicSources?.[datasetKey] ??
          input.publicSources?.[node.config.connector] ??
          null;
        if (statusInfo) sourceCoverage = { ...statusInfo };
      }
      const fields = node.config.fields;
      const schema = new Map(fields.map((f) => [f.id, f]));
      outputSchema = schema;
      const records = [...dataset].sort((a, b) => {
        if (a.eventTime !== b.eventTime) return a.eventTime < b.eventTime ? -1 : 1;
        if (a.sourceKey !== b.sourceKey) return a.sourceKey < b.sourceKey ? -1 : 1;
        if (a.revision !== b.revision) return a.revision - b.revision;
        return a.uid < b.uid ? -1 : 1;
      });
      if (records.length > maxRows)
        throw new ApiFailure("RUN_LIMIT_EXCEEDED", 422, `单次运行源行数超过 ${maxRows} 上限。`);
      rowCountProcessed += records.length;
      outRowsList = records.map((record) => {
        const base: Record<string, Automation.Scalar> = {
          entityKey: record.entityKey,
          eventTime: record.eventTime,
          availableAt: record.availableAt,
          sourceKey: record.sourceKey,
          revision: record.revision,
          metric: record.metric,
          value: record.value,
          unit: record.unit,
          uid: record.uid,
        };
        for (const [k, v] of Object.entries(record.payload)) base[k] = scalarValueOf(v);
        const values: Record<string, Automation.Scalar> = {};
        for (const field of fields) {
          const raw = base[field.id];
          values[field.id] = raw === undefined ? null : coerceField(field, raw);
        }
        return {
          uid: record.uid,
          values,
          isNew: newSet === null ? true : newSet.has(record.uid),
          nodeId: node.id,
          sourceKey: record.sourceKey,
          revision: record.revision,
        };
      });
      inRows = outRowsList.length;
    } else if (node.kind === "source_sys_events") {
      throw new ApiFailure(
        "SOURCE_NOT_ENABLED",
        501,
        "系统事件源仅供系统投影，不参与可执行流程。",
      );
    } else if (node.kind === "filter") {
      const config = node.config;
      const units: Record<string, string | undefined> = {};
      for (const [id, f] of inputSchema) units[id] = f.unit;
      const kept: AutomationRow[] = [];
      const rejected: AutomationRow[] = [];
      const rejectedMeta: { row: AutomationRow; reason: string }[] = [];
      const nearSamples: string[] = [];
      let nearCount = 0;
      const outlierSamples: string[] = [];
      let outlierCount = 0;
      const anomalyField =
        [...inputSchema.values()].find((f) => f.role === "anomaly_score")?.id ??
        (inputSchema.has("anomaly_score") ? "anomaly_score" : null);
      const inspectNumeric = numericFieldOfSchema(inputSchema, node.inspect);
      const inputNumericValues =
        inspectNumeric === null
          ? []
          : inputRows
              .map((r) => r.values[inspectNumeric])
              .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
      const p01 = inputRows.length >= 100 ? percentileNearestRank([...inputNumericValues].sort((a, b) => a - b), 1) : null;
      const p99 = inputRows.length >= 100 ? percentileNearestRank([...inputNumericValues].sort((a, b) => a - b), 99) : null;
      const outlierUids = new Set<string>();
      for (const row of inputRows) {
        const where = evaluateExpr(config.where, {
          nodeId: node.id,
          row,
          field: "where",
          units,
        });
        stepsMapAppend(stepsByUid, row.uid, where.steps, row.isNew);
        const truth = truthOf(where.value);
        if (truth === true) {
          kept.push({ ...row, nodeId: node.id });
          continue;
        }
        const reason = truth === false ? "where_false" : "where_null";
        const rejectedRow: AutomationRow = {
          ...row,
          nodeId: node.id,
          values: { ...row.values, reject_reason: reason },
        };
        rejected.push(rejectedRow);
        rejectedMeta.push({ row: rejectedRow, reason });
        if (truth === null && where.error) errors += 1;
        if (where.error) addReasons(row.uid, ["error"]);
        if (config.near) {
          const nearEval = evaluateExpr(config.near.score, {
            nodeId: node.id,
            row,
            field: "near_score",
            units,
          });
          stepsMapAppend(stepsByUid, row.uid, nearEval.steps, row.isNew);
          if (typeof nearEval.value === "number" && Number.isFinite(nearEval.value)) {
            if (Math.abs(nearEval.value - config.near.cut) <= config.near.margin) {
              nearCount += 1;
              if (nearSamples.length < 3) nearSamples.push(row.uid);
              addReasons(row.uid, ["near_miss"]);
            }
          }
        }
        if (anomalyField) {
          const av = row.values[anomalyField];
          if (typeof av === "number" && Number.isFinite(av) && (av > 1 || av < 0)) {
            outlierUids.add(row.uid);
          }
        }
        if (p01 !== null && p99 !== null && inspectNumeric) {
          const v = row.values[inspectNumeric];
          if (typeof v === "number" && Number.isFinite(v) && (v < p01 || v > p99))
            outlierUids.add(row.uid);
        }
      }
      let finalKept = kept;
      if (config.dedup) {
        const { keys, orderBy, keep } = config.dedup;
        const groups = new Map<string, AutomationRow[]>();
        for (const row of kept) {
          const key = canonicalJson(keys.map((k) => row.values[k] ?? null));
          const list = groups.get(key) ?? [];
          list.push(row);
          groups.set(key, list);
        }
        const keepSet = new Set<AutomationRow>();
        const dedupRejected: AutomationRow[] = [];
        const conflicting: { field: string; uid: string }[] = [];
        for (const group of groups.values()) {
          const sorted = [...group].sort((a, b) => {
            const cmp = compareOrderValue(a.values[orderBy] ?? null, b.values[orderBy] ?? null, keep);
            if (cmp !== 0) return cmp;
            return a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0;
          });
          const chosen = keep === "first" ? sorted[0]! : sorted[sorted.length - 1]!;
          keepSet.add(chosen);
          for (const row of group) {
            if (row === chosen) continue;
            const fields = [...inputSchema.keys()].filter((f) => !f.startsWith("tmp_"));
            const differing = fields.filter(
              (f) => canonicalJson(row.values[f] ?? null) !== canonicalJson(chosen.values[f] ?? null),
            );
            const reason = differing.length ? "dedup_conflict" : "dedup_duplicate";
            if (differing.length) conflicting.push({ field: differing[0]!, uid: row.uid });
            const rejectedRow: AutomationRow = {
              ...row,
              nodeId: node.id,
              values: { ...row.values, reject_reason: reason },
            };
            dedupRejected.push(rejectedRow);
            rejectedMeta.push({ row: rejectedRow, reason });
            if (differing.length) addReasons(row.uid, ["dedup_conflict"]);
          }
        }
        finalKept = kept.filter((r) => keepSet.has(r));
        rejected.push(...dedupRejected);
        if (conflicting.length) {
          const byField = new Map<string, { count: number; samples: string[] }>();
          for (const entry of conflicting) {
            const cur = byField.get(entry.field) ?? { count: 0, samples: [] };
            cur.count += 1;
            if (cur.samples.length < 3) cur.samples.push(entry.uid);
            byField.set(entry.field, cur);
          }
          for (const [field, info] of byField) {
            addSentinel(acc, "DEDUP_DROPS_CONFLICTING_ROWS", field, {
              count: info.count,
              denominator: inputRows.length,
              sampleUids: info.samples,
              why: `同键 ${keys.join(",")} 的重复行与被保留行在 ${field} 上取值冲突，去重丢弃了不同内容。`,
              recommendedAt: "rejected_rows",
            });
          }
        }
      }
      if (nearCount > 0) {
        const nearField =
          config.near && "col" in config.near.score
            ? config.near.score.col
            : inspectNumeric ?? "value";
        addSentinel(acc, "FILTER_DROPS_NEAR_MISS", nearField, {
          count: nearCount,
          denominator: inputRows.length,
          sampleUids: nearSamples,
          why: `被过滤行在 cut=${config.near?.cut} ± margin=${config.near?.margin} 的临界带内，属于近失样本。`,
          recommendedAt: "rejected_rows",
        });
      }
      if (outlierCount === 0 && outlierUids.size > 0) {
        outlierCount = outlierUids.size;
        for (const uid of outlierUids) {
          if (outlierSamples.length < 3) outlierSamples.push(uid);
          addReasons(uid, ["outlier"]);
        }
      }
      if (outlierCount > 0) {
        addSentinel(acc, "FILTER_DROPS_OUTLIER", anomalyField ?? inspectNumeric ?? "value", {
          count: outlierCount,
          denominator: inputRows.length,
          sampleUids: outlierSamples,
          why: anomalyField
            ? `被过滤行的 ${anomalyField} 越过 [0,1] 异常界。`
            : `被过滤行越过输入 p01/p99 异常界（n=${inputRows.length}）。`,
          recommendedAt: "rejected_rows",
        });
      }
      rejectedCount.value = rejected.length;
      outRowsList = finalKept;
      rejectedRows = rejected;
      outputSchema = new Map(inputSchema);
    } else if (node.kind === "derive") {
      const schema = new Map(inputSchema);
      const units: Record<string, string | undefined> = {};
      for (const [id, f] of inputSchema) units[id] = f.unit;
      const overwriteStats = new Map<
        string,
        { count: number; samples: string[]; oldVals: string[]; newVals: string[] }
      >();
      const fieldDefs = new Map<string, Automation.Field>();
      inputRows = inputRows.map((row) => {
        const oldValues = { ...row.values };
        const values = { ...row.values };
        for (const assign of node.config.assign) {
          validateExpr(assign.expr);
          const evalResult = evaluateExpr(assign.expr, {
            nodeId: node.id,
            row: { ...row, values, nodeId: node.id },
            field: assign.as.id,
            units,
            ...(assign.as.unit ? { rootUnit: assign.as.unit } : {}),
          });
          stepsMapAppend(stepsByUid, row.uid, evalResult.steps, row.isNew);
          if (evalResult.error) errors += 1;
          const coerced = coerceField(assign.as, evalResult.value);
          if (coerced === null && evalResult.value !== null) errors += 1;
          const existed = Object.prototype.hasOwnProperty.call(values, assign.as.id);
          if (
            existed &&
            !assign.as.id.startsWith("tmp_") &&
            oldValues[assign.as.id] !== null &&
            oldValues[assign.as.id] !== undefined &&
            canonicalJson(oldValues[assign.as.id]) !== canonicalJson(coerced)
          ) {
            const st = overwriteStats.get(assign.as.id) ?? {
              count: 0,
              samples: [],
              oldVals: [],
              newVals: [],
            };
            st.count += 1;
            if (st.samples.length < 3) st.samples.push(row.uid);
            if (st.oldVals.length < 3) {
              st.oldVals.push(String(oldValues[assign.as.id]));
              st.newVals.push(String(coerced));
            }
            overwriteStats.set(assign.as.id, st);
          }
          values[assign.as.id] = coerced;
          units[assign.as.id] = assign.as.unit;
          schema.set(assign.as.id, assign.as);
          fieldDefs.set(assign.as.id, assign.as);
        }
        return { ...row, values, nodeId: node.id };
      });
      outputSchema = schema;
      for (const [field, st] of overwriteStats) {
        const def = fieldDefs.get(field) ?? schema.get(field);
        const relevant =
          def?.role ||
          ["entityKey", "entity_id", "eventTime", "event_time", "metric", "anomaly_score", "rawEvidence", "raw_evidence"].includes(field);
        if (!relevant) continue;
        addSentinel(acc, "COLUMN_OVERWRITTEN", field, {
          count: st.count,
          denominator: inputRows.length,
          sampleUids: st.samples,
          why: `字段 ${field} 被改写（${st.oldVals.join(",")} → ${st.newVals.join(",")}）且没有等价保留列。`,
          recommendedAt: "pre_overwrite",
        });
      }
      addNodeTap(node, inputRows, inputSchema, "pre_overwrite");
      outRowsList = inputRows;
    } else if (node.kind === "lookup_baseline") {
      const config = node.config;
      const baselineRecords = input.datasets[config.dataset] ?? [];
      const inputSchemaCopy = new Map(inputSchema);
      const eventField = timeFieldOfSchema(inputSchema) ?? "eventTime";
      const baselineUnit = baselineRecords[0]?.unit;
      const lookupField: Automation.Field = {
        id: config.as,
        type: "float",
        nullable: true,
        ...(baselineUnit ? { unit: baselineUnit } : {}),
      };
      const units: Record<string, string | undefined> = {};
      for (const [id, f] of inputSchemaCopy) units[id] = f.unit;
      units[config.as] = lookupField.unit;
      const byKey = new Map<string, DatasetRecord[]>();
      for (const rec of baselineRecords) {
        const vals: Record<string, Automation.Scalar> = {};
        for (const k of config.keys) {
          const raw = rec.payload[k];
          vals[k] = raw === undefined ? null : scalarValueOf(raw);
        }
        const key = canonicalJson(config.keys.map((k) => vals[k] ?? null));
        const list = byKey.get(key) ?? [];
        list.push(rec);
        byKey.set(key, list);
      }
      outRowsList = inputRows.map((row) => {
        const keyValues = config.keys.map((k) => row.values[k] ?? null);
        const keyString = canonicalJson(keyValues);
        const inputTimeMs = new Date(
          typeof row.values[eventField] === "string"
            ? (row.values[eventField] as string)
            : input.asOf,
        ).getTime();
        let chosen: DatasetRecord | null = null;
        let chosenEffMs = Number.NaN;
        for (const rec of byKey.get(keyString) ?? []) {
          const payloadTime = rec.payload[config.time] ?? rec.eventTime;
          const effMs = new Date(String(payloadTime)).getTime();
          const availMs = new Date(rec.availableAt).getTime();
          if (!Number.isFinite(effMs) || effMs > inputTimeMs) continue;
          if (Number.isFinite(asOfMs) && availMs > asOfMs) continue;
          if (
            !chosen ||
            effMs > chosenEffMs ||
            (effMs === chosenEffMs && rec.revision > chosen.revision)
          ) {
            chosen = rec;
            chosenEffMs = effMs;
          }
        }
        let baselineValue: Automation.Scalar = null;
        let error: string | undefined;
        let baselineMeta: Automation.CellTransformStep["baseline"];
        if (!chosen) {
          error = "BASELINE_MISSING";
        } else {
          const ageSec = (inputTimeMs - chosenEffMs) / 1000;
          const rawValue = chosen.payload[config.value] ?? chosen.value;
          const numeric =
            typeof rawValue === "number" && Number.isFinite(rawValue) ? rawValue : null;
          if (ageSec > config.maxAgeSec) {
            error = "BASELINE_EXPIRED";
          } else if (numeric === null) {
            error = "BASELINE_INVALID";
          } else {
            baselineValue = numeric;
            baselineMeta = {
              key: keyString,
              asOf: new Date(chosenEffMs).toISOString(),
              ref: chosen.contentHash,
            };
          }
        }
        if (error) errors += 1;
        if (row.isNew !== false) {
          const step: Automation.CellTransformStep = {
            stepId: `s_${sha256Hex(`${node.id}\u0000${config.as}\u0000baseline`).slice(0, 24)}`,
            nodeId: node.id,
            _row_uid: row.uid,
            field: config.as,
            op: "lookup_baseline",
            args: [row.values[config.keys[0] ?? "entityKey"] ?? null],
            result: baselineValue,
            ...(lookupField.unit ? { unit: lookupField.unit } : {}),
            parents: [
              {
                nodeId: row.nodeId ?? node.id,
                uid: row.uid,
                field: eventField,
              },
            ],
            ...(baselineMeta ? { baseline: baselineMeta } : {}),
            ...(error ? { error } : {}),
          };
          stepsMapAppend(stepsByUid, row.uid, [step], row.isNew);
          if (error) addReasons(row.uid, [error.toLowerCase()]);
        }
        return {
          ...row,
          values: { ...row.values, [config.as]: baselineValue },
          nodeId: node.id,
        };
      });
      outputSchema = inputSchemaCopy;
      outputSchema.set(config.as, lookupField);
    } else if (node.kind === "group_agg" || node.kind === "window_agg") {
      const config = node.config;
      const keys = config.keys;
      const timeField = timeFieldOfSchema(inputSchema) ?? "eventTime";
      const units: Record<string, string | undefined> = {};
      for (const [id, f] of inputSchema) units[id] = f.unit;
      // 分组（窗口先算 end）。
      const groups = new Map<
        string,
        { keyValues: Automation.Scalar[]; endMs: number | null; rows: AutomationRow[] }
      >();
      const windowConfig =
        node.kind === "window_agg" ? (config as Automation.WindowAggConfig) : null;
      for (const row of inputRows) {
        const keyValues = keys.map((k) => row.values[k] ?? null);
        let endMs: number | null = null;
        if (windowConfig) {
          const rawT = row.values[windowConfig.time] ?? row.values[timeField];
          const t = new Date(
            typeof rawT === "string" ? rawT : input.asOf,
          ).getTime();
          const stepMs = windowConfig.stepSec * 1000;
          const widthMs = windowConfig.widthSec * 1000;
          if (!Number.isFinite(t)) continue;
          let end = Math.floor(t / stepMs) * stepMs + stepMs;
          while (t < end - widthMs) end += stepMs;
          endMs = end;
        }
        const groupKey = canonicalJson([keyValues, endMs]);
        const group = groups.get(groupKey) ?? { keyValues, endMs, rows: [] };
        group.rows.push(row);
        groups.set(groupKey, group);
      }
      const sortedGroups = [...groups.values()].sort((a, b) => {
        const ka = canonicalJson([a.keyValues, a.endMs]);
        const kb = canonicalJson([b.keyValues, b.endMs]);
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      });
      const newSchema = new Map<string, Automation.Field>();
      for (const k of keys) {
        const base = inputSchema.get(k);
        newSchema.set(k, base ?? { id: k, type: "text", nullable: true });
      }
      for (const m of config.measures) newSchema.set(m.as, measureField(m, inputSchema));
      if (node.kind === "window_agg") {
        newSchema.set("end", { id: "end", type: "timestamp", nullable: false });
      } else {
        const existingTime = inputSchema.get(timeField);
        newSchema.set(
          timeField,
          existingTime ?? { id: timeField, type: "timestamp", nullable: true },
        );
      }
      const out: AutomationRow[] = [];
      const droppedSamples: string[] = [];
      let droppedCount = 0;
      for (const group of sortedGroups) {
        if (
          node.kind === "window_agg" &&
          input.newObservationIds !== null &&
          !group.rows.some((r) => r.isNew !== false)
        )
          continue;
        const members = [...group.rows].sort((a, b) => {
          const ta = String(a.values[timeField] ?? "");
          const tb = String(b.values[timeField] ?? "");
          if (ta !== tb) return ta < tb ? -1 : 1;
          if ((a.sourceKey ?? "") !== (b.sourceKey ?? ""))
            return (a.sourceKey ?? "") < (b.sourceKey ?? "") ? -1 : 1;
          if ((a.revision ?? 0) !== (b.revision ?? 0))
            return (a.revision ?? 0) - (b.revision ?? 0);
          return a.uid < b.uid ? -1 : 1;
        });
        if (members.length > 1) {
          droppedCount += members.length - 1;
          for (const m of members) {
            if (droppedSamples.length < 3 && !droppedSamples.includes(m.uid))
              droppedSamples.push(m.uid);
          }
        }
        const values: Record<string, Automation.Scalar> = {};
        keys.forEach((k, i) => (values[k] = group.keyValues[i] ?? null));
        for (const m of config.measures)
          values[m.as] = applyMeasure(m.fn, m.col, members);
        if (node.kind === "window_agg") {
          values.end = new Date(group.endMs!).toISOString();
        } else {
          let maxTime: string | null = null;
          for (const m of members) {
            const tv = m.values[timeField];
            if (typeof tv === "string" && (!maxTime || tv > maxTime)) maxTime = tv;
          }
          values[timeField] = maxTime;
        }
        const memberUids = members.map((m) => m.uid).sort();
        const memberDigest = canonicalJson(memberUids);
        const uid = hashCanonical([
          node.id,
          group.keyValues,
          group.endMs === null ? null : new Date(group.endMs).toISOString(),
          memberDigest,
        ]);
        memberCountByUid.set(uid, members.length);
        out.push({
          uid,
          values,
          isNew: true,
          nodeId: node.id,
          memberUids,
          parents: members.map((m) => ({
            nodeId: m.nodeId ?? node.id,
            uid: m.uid,
            field: keys[0] ?? timeField,
          })),
        });
      }
      if (droppedCount > 0) {
        const field = node.inspect ?? config.measures[0]?.as ?? keys[0]!;
        addSentinel(acc, "AGGREGATION_DROPS_GRANULARITY", field, {
          count: droppedCount,
          denominator: inputRows.length,
          sampleUids: droppedSamples,
          why: `${node.kind === "window_agg" ? "窗口聚合" : "分组聚合"}把 ${inputRows.length} 行压成 ${out.length} 组，丢失了关键明细粒度。`,
          recommendedAt: "pre_aggregate",
          coverage: inputRows.length ? out.length / inputRows.length : null,
        });
      }
      addNodeTap(node, inputRows, inputSchema, "pre_aggregate");
      outRowsList = out;
      outputSchema = newSchema;
    } else if (node.kind === "rule_eval") {
      const config = node.config;
      validateExpr(config.score);
      const units: Record<string, string | undefined> = {};
      for (const [id, f] of inputSchema) units[id] = f.unit;
      const scoreUnits: string | undefined = "col" in config.score ? units[config.score.col] : undefined;
      const primaryScoreField =
        "col" in config.score ? config.score.col : numericFieldOfSchema(inputSchema) ?? "score";
      const scoreUnit =
        scoreUnits ??
        inputSchema.get(primaryScoreField)?.unit ??
        undefined;
      const entityFields = config.entity;
      const timeField = config.time;
      const perEntity = new Map<
        string,
        {
          ruleId: string;
          entityKey: string;
          hit: boolean;
          notified: boolean;
          score: number | null;
          decisionAt: string;
        }
      >();
      const policyHash = policyHashOf(config);
      const out: AutomationRow[] = [];
      for (const row of inputRows) {
        const evalResult = evaluateExpr(config.score, {
          nodeId: node.id,
          row,
          field: "score",
          units,
          ...(scoreUnit ? { rootUnit: scoreUnit } : {}),
        });
        stepsMapAppend(stepsByUid, row.uid, evalResult.steps, row.isNew);
        if (evalResult.error) errors += 1;
        const score =
          typeof evalResult.value === "number" && Number.isFinite(evalResult.value)
            ? evalResult.value
            : null;
        const entityKey = config.entity
          .map((f) => row.values[f] ?? null)
          .map((v) => (typeof v === "string" ? v : canonicalJson(v)))
          .join("|");
        const timeValue = row.values[timeField];
        const eventTime =
          typeof timeValue === "string" && !Number.isNaN(new Date(timeValue).getTime())
            ? new Date(timeValue).toISOString()
            : input.asOf;
        let hit: boolean | null = null;
        let near: boolean | null = null;
        let recover: boolean | null = null;
        let stateName = "UNKNOWN";
        let deviation: number | null = null;
        if (row.isNew !== false) {
          const key = stateKey(config.ruleId, entityKey);
          const prior = fsmState.get(key) ?? null;
          const fs = evaluateAlertDecision(prior, {
            observationId: row.uid,
            eventTime,
            at: eventTime,
            score,
            ruleId: config.ruleId,
            entityKey,
            namespace: input.namespace,
            config,
          });
          fsmState.set(key, fs.state);
          hit = fs.hit;
          near = fs.near;
          recover = fs.recover;
          deviation = fs.deviation;
          stateName = fs.state.state;
          if (fs.effectiveHit && row.uid) addReasons(row.uid, ["rule_hit"]);
          if (fs.near) addReasons(row.uid, ["near_miss"]);
          const accum = perEntity.get(key) ?? {
            ruleId: config.ruleId,
            entityKey,
            hit: false,
            notified: false,
            score: null,
            decisionAt: eventTime,
          };
          if (fs.effectiveHit) accum.hit = true;
          accum.score = score;
          accum.decisionAt = eventTime;
          for (const intent of fs.notifications) {
            const notification: EngineNotification = {
              incidentId: intent.incidentId,
              kind: intent.kind,
              observationId: intent.observationId,
              ruleId: config.ruleId,
              entityKey,
              nodeId: node.id,
              at: intent.at,
              eventTime: intent.eventTime,
              score: intent.score,
              deviation: intent.deviation,
              rule: config,
              unit: scoreUnit ?? "",
              title: `${config.ruleId} · ${entityKey} · ${intent.score}${scoreUnit ?? ""} ${
                config.direction === "high" ? "≥" : "≤"
              } ${config.threshold}${scoreUnit ?? ""}`,
            };
            const delivered = input.deliverNotification
              ? input.deliverNotification(notification)
              : true;
            if (delivered) {
              notifications.push(notification);
              accum.notified = true;
              if (intent.kind === "open") {
                incidents.push({
                  incidentId: intent.incidentId,
                  namespace: input.namespace,
                  ruleId: config.ruleId,
                  entityKey,
                  nodeId: node.id,
                  openedAt: intent.at,
                });
              }
            }
          }
          if (fs.resolvedIncident) {
            resolvedIncidents.push({
              incidentId: fs.resolvedIncident,
              resolvedAt: eventTime,
            });
          }
          perEntity.set(key, accum);
          if (fs.skipped) errors += 0;
          void policyHash;
        } else if (score !== null) {
          hit =
            config.direction === "high"
              ? score >= config.threshold
              : score <= config.threshold;
          recover =
            config.direction === "high"
              ? score <= config.recover
              : score >= config.recover;
          near = !hit && Math.abs(score - config.threshold) <= config.nearMargin;
          deviation = hit
            ? config.direction === "high"
              ? score - config.threshold
              : config.threshold - score
            : 0;
          stateName = "HISTORICAL";
        }
        const values: Record<string, Automation.Scalar> = {
          ...row.values,
          score,
          hit,
          near,
          recover,
          deviation,
          rule_state: stateName,
        };
        out.push({ ...row, values, nodeId: node.id });
      }
      for (const accum of perEntity.values()) {
        outcomes.push({
          ruleId: accum.ruleId,
          entityKey: accum.entityKey,
          nodeId: node.id,
          hit: accum.hit,
          wouldNotify: accum.hit,
          notified: accum.notified,
          score: accum.score,
          decisionAt: accum.decisionAt,
        });
      }
      outputSchema = new Map(inputSchema);
      outputSchema.set("score", {
        id: "score",
        type: "float",
        nullable: true,
        role: "metric",
        ...(scoreUnit ? { unit: scoreUnit } : {}),
      });
      outputSchema.set("hit", { id: "hit", type: "bool", nullable: true });
      outputSchema.set("near", { id: "near", type: "bool", nullable: true });
      outputSchema.set("recover", { id: "recover", type: "bool", nullable: true });
      outputSchema.set("deviation", { id: "deviation", type: "float", nullable: true });
      outputSchema.set("rule_state", { id: "rule_state", type: "text", nullable: false });
      outRowsList = out;
      void entityFields;
    } else if (node.kind === "alert_sink") {
      outRowsList = inputRows.map((row) => ({ ...row, nodeId: node.id }));
      outputSchema = new Map(inputSchema);
      inRows = inputRows.length;
    } else if (node.kind === "python_sandbox") {
      const programSource = input.programs?.[node.config.programHash];
      if (!programSource)
        throw new ApiFailure("PROGRAM_NOT_REGISTERED", 422, "python_sandbox 引用了未登记的程序源码。");
      const runtime: PythonSandboxRuntime = input.python ?? {};
      const ran = await runPythonSandbox({
        nodeId: node.id,
        programHash: node.config.programHash,
        source: programSource,
        rows: inputRows,
        outputs: node.config.outputs,
        inputs: node.config.inputs,
        timeoutSec: node.config.timeoutSec,
        runtime,
      });
      outRowsList = ran.rows;
      outputSchema = new Map(node.config.outputs.map((f) => [f.id, f]));
      for (const row of outRowsList) {
        if (row.isNew === false) continue;
        stepsMapAppend(stepsByUid, row.uid, ran.stepsFor(row.uid), row.isNew);
      }
      addNodeTap(node, inputRows, inputSchema, "post_output");
    } else {
      throw new ApiFailure("NODE_KIND_UNSUPPORTED", 422, "不支持的节点类型。");
    }

    // 统一后处理：边计数、Tap、统计、哨兵、trace。
    rejectedCount.value = rejectedRows.length;
    setEdgeCounts(outRowsList.length, rejectedCount.value);
    if (node.kind !== "python_sandbox") addNodeTap(node, outRowsList, outputSchema, "post_output");
    if (node.kind === "filter") addNodeTap(node, rejectedRows, outputSchema, "rejected_rows");
    const inspectField = numericFieldOfSchema(outputSchema, node.inspect);
    const { values: numericValues, nulls: numericNulls } = numberFieldValues(
      outRowsList,
      inspectField,
    );
    const sketch = buildStatsSketch({
      field: inspectField,
      inRows,
      outRows: outRowsList.length,
      rejected: rejectedRows.length,
      errors,
      values: numericValues,
      outNulls: numericNulls,
    });
    const sentinels = finalizeSentinels(acc, input.effectiveSuppressions);
    const traces = traceEntriesForNode({
      nodeId: node.id,
      rows: outRowsList,
      schema: outputSchema,
      stepsByUid,
      reasonsByUid,
      memberCountByUid,
    });
    const sourceStatusPaused =
      node.kind === "source_http" &&
      sourceCoverage !== null &&
      typeof sourceCoverage.status === "string" &&
      sourceCoverage.status !== "ok";
    const health: EngineNodeResult["health"] =
      errors > 0 ||
      sourceStatusPaused ||
      node.kind === "source_http"
        ? errors > 0 || sourceStatusPaused || sentinels.some((s) => !s.suppressed)
          ? "warning"
          : "ok"
        : sentinels.some((s) => !s.suppressed)
          ? "warning"
          : "ok";
    nodeResults.push({
      nodeId: node.id,
      kind: node.kind,
      health,
      sketch,
      sentinels,
      edgeCounts,
      coverage: {
        inRows,
        outRows: outRowsList.length,
        rejected: rejectedRows.length,
        ...(sourceCoverage ? { sourceStatus: sourceCoverage } : {}),
      },
      traces,
      inRows,
      outRows: outRowsList.length,
      rejected: rejectedRows.length,
    });
    outputs.set(node.id, { out: outRowsList, rejected: rejectedRows });
    schemas.set(node.id, outputSchema);
  }

  outcomes.sort((a, b) =>
    a.ruleId !== b.ruleId
      ? a.ruleId.localeCompare(b.ruleId)
      : a.entityKey.localeCompare(b.entityKey),
  );
  const fsmAfter: Record<string, AlertStateSnapshot> = {};
  for (const [key, state] of fsmState) fsmAfter[key] = state;
  const summaryHash = hashCanonical({
    outcomes: outcomes.map((o) => ({
      ruleId: o.ruleId,
      entityKey: o.entityKey,
      hit: o.hit,
      wouldNotify: o.wouldNotify,
      score: o.score,
      decisionAt: o.decisionAt,
    })),
  });
  return {
    nodes: nodeResults,
    outcomes,
    outputsByNode: Object.fromEntries(outputs),
    notifications,
    incidents,
    resolvedIncidents,
    tapCaptures,
    fsmAfter,
    summaryHash,
    rowCount: rowCountProcessed,
  };
}

export { emptyAlertState, laneOf };
