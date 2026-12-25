/**
 * Flow profiler for Operations Cockpit Factory.
 * Executes FlowIR deterministically through existing `executeFlow` against real dataset records
 * (with graceful template/snapshot fallback when external public feeds have not yet landed in DB)
 * and infers per-node ColumnProfiles + SemanticRoles + DomainHint.
 */
import { Automation, AutomationCockpit } from "@reinlab/contracts";
import { hashCanonical, type AutomationRow } from "../common";
import {
  executeFlow,
  sourceRecordUid,
  type DatasetRecord,
  type EngineResult,
} from "../engine/engine";
import { compileForExecution } from "../ir/compiler";
import {
  datasetKeyForConnector,
  fetchBettafishLiveDatasets,
  fetchPublicFeed,
  standardizeOpenSky,
  type PublicConnector,
  type PublicFeedRecord,
} from "../connectors/public-feeds";
import {
  built_in_aviation_scenario_v1,
  packTimeseriesRows,
} from "../templates/aviation-pack";
import { buildInitialEvalArenaRecords, EVAL_ARENA_DATASET } from "./eval-runner";
import {
  buildInitialCacheAuditMeshRecords,
  CACHE_AUDIT_MESH_DATASET,
} from "../templates/public-templates";

export type ProfileExecutionOutput = {
  profile: AutomationCockpit.DryRunProfile;
  engineResult: EngineResult;
  datasets: Record<string, DatasetRecord[]>;
  asOf: string;
  runId: string;
};

function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function round4(v: number): number {
  return Math.round(v * 10_000) / 10_000;
}

function inferDtype(
  fieldDef: Automation.Field | undefined,
  values: Automation.Scalar[],
): AutomationCockpit.ColumnDtype {
  if (fieldDef) return fieldDef.type;
  const nonNull = values.filter((v) => v !== null && v !== undefined);
  if (!nonNull.length) return "unknown";
  if (nonNull.every((v) => typeof v === "boolean")) return "bool";
  if (nonNull.every((v) => typeof v === "number")) {
    return nonNull.every((v) => Number.isInteger(v)) ? "int" : "float";
  }
  if (
    nonNull.every(
      (v) =>
        typeof v === "string" &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v) &&
        !Number.isNaN(Date.parse(v)),
    )
  ) {
    return "timestamp";
  }
  return "text";
}

function inferSemanticRole(
  fieldId: string,
  dtype: AutomationCockpit.ColumnDtype,
  fieldDef?: Automation.Field,
): AutomationCockpit.SemanticRole {
  const lower = fieldId.toLowerCase();

  // Geo / Airspace roles
  if (lower === "latitude" || lower === "lat" || lower.endsWith("_lat")) return "geo_lat";
  if (lower === "longitude" || lower === "lon" || lower === "lng" || lower.endsWith("_lon")) {
    return "geo_lon";
  }
  if (lower.includes("altitude") || lower === "alt" || lower === "altitudekm") return "altitude";
  if (lower.includes("track") || lower.includes("heading") || lower.includes("bearing") || lower === "hdg") {
    return "heading";
  }
  if (
    lower === "velocity" ||
    lower.includes("speed") ||
    lower.includes("verticalrate") ||
    lower.includes("descentrate") ||
    lower.includes("climb")
  ) {
    return "velocity";
  }

  // Social / Editorial / Sentiment roles
  if (lower.includes("polarity") || lower.includes("sentiment")) return "polarity";
  if (lower === "topic" || lower.includes("topic_") || lower.includes("category") || lower.includes("tag")) {
    return "topic_tag";
  }
  if (lower === "source" || lower.includes("platform") || lower.includes("channel")) {
    return "source_platform";
  }

  // Risk / Baseline / Anomaly roles
  if (lower.includes("baseline")) return "baseline";
  if (lower.includes("deviation") || lower.includes("delta") || lower.includes("diff")) {
    return "deviation";
  }
  if (
    fieldDef?.role === "anomaly_score" ||
    lower.includes("anomaly") ||
    lower === "score" ||
    lower.endsWith("_score") ||
    lower === "rapiddescent"
  ) {
    return "anomaly_score";
  }
  if (
    lower === "rule_state" ||
    lower === "state" ||
    lower === "status" ||
    lower === "hit" ||
    lower === "near" ||
    lower === "recover" ||
    lower === "onground" ||
    lower === "fresh" ||
    lower === "positionvalid"
  ) {
    return "status_enum";
  }

  // Declared roles from FlowIR Field
  if (fieldDef?.role === "entity_id") return "entity_id";
  if (fieldDef?.role === "event_time") return "event_time";
  if (fieldDef?.role === "raw_evidence") return "raw_evidence";
  if (fieldDef?.role === "metric") return "metric";

  // Heuristic fallbacks by name/type
  if (
    lower === "entitykey" ||
    lower === "entity_id" ||
    lower === "icao24" ||
    lower === "flightno" ||
    lower === "callsign"
  ) {
    return "entity_id";
  }
  if (
    dtype === "timestamp" ||
    lower.includes("time") ||
    lower === "end" ||
    lower === "ts" ||
    lower.endsWith("at")
  ) {
    return "event_time";
  }
  if (lower.includes("evidence") || lower === "title" || lower === "canonicalurl" || lower === "url") {
    return "raw_evidence";
  }
  if (dtype === "float" || dtype === "int") return "metric";
  return "status_enum";
}

function buildColumnProfile(
  fieldId: string,
  fieldDef: Automation.Field | undefined,
  rows: AutomationRow[],
): AutomationCockpit.ColumnProfile {
  const rawValues = rows.map((r) => r.values[fieldId] ?? null);
  const dtype = inferDtype(fieldDef, rawValues);
  const semanticRole = inferSemanticRole(fieldId, dtype, fieldDef);

  let nulls = 0;
  const nums: number[] = [];
  const freq = new Map<string, number>();

  for (const v of rawValues) {
    if (v === null || v === undefined || v === "") {
      nulls += 1;
      continue;
    }
    if (typeof v === "number" && Number.isFinite(v)) {
      nums.push(v);
    }
    const key = String(v).slice(0, 120);
    freq.set(key, (freq.get(key) ?? 0) + 1);
  }

  nums.sort((a, b) => a - b);
  const topValues = [...freq.entries()]
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
    .slice(0, 8)
    .map(([value, count]) => ({ value, count }));

  return {
    fieldId,
    dtype,
    ...(fieldDef?.unit ? { unit: fieldDef.unit } : {}),
    semanticRole,
    stats: {
      min: nums.length ? round4(nums[0]!) : null,
      max: nums.length ? round4(nums[nums.length - 1]!) : null,
      p50: nums.length ? round4(percentile(nums, 50)!) : null,
      p95: nums.length ? round4(percentile(nums, 95)!) : null,
      nullRatio: rows.length ? round4(nulls / rows.length) : 0,
      distinctCount: freq.size,
      topValues,
    },
  };
}

function inferNodeSchemas(ir: Automation.FlowIR): Map<string, Map<string, Automation.Field>> {
  const schemas = new Map<string, Map<string, Automation.Field>>();
  let order: string[];
  try {
    order = compileForExecution(ir);
  } catch {
    order = ir.nodes.map((n) => n.id);
  }
  const nodeById = new Map(ir.nodes.map((n) => [n.id, n]));

  for (const nodeId of order) {
    const node = nodeById.get(nodeId);
    if (!node) continue;
    const inEdges = ir.edges
      .filter((e) => e.to === nodeId)
      .sort((a, b) => a.id.localeCompare(b.id));
    const inputSchema = new Map<string, Automation.Field>();
    for (const edge of inEdges) {
      const upstream = schemas.get(edge.from);
      if (upstream) {
        for (const [k, f] of upstream) {
          if (!inputSchema.has(k)) inputSchema.set(k, f);
        }
      }
    }

    if (node.kind === "source_table" || node.kind === "source_http") {
      schemas.set(nodeId, new Map(node.config.fields.map((f) => [f.id, f])));
    } else if (node.kind === "source_sys_events") {
      schemas.set(
        nodeId,
        new Map<string, Automation.Field>([
          ["entityKey", { id: "entityKey", type: "text", nullable: false, role: "entity_id" }],
          ["eventTime", { id: "eventTime", type: "timestamp", nullable: false, role: "event_time" }],
          ["value", { id: "value", type: "float", nullable: false, role: "metric" }],
        ]),
      );
    } else if (node.kind === "filter" || node.kind === "alert_sink") {
      schemas.set(nodeId, new Map(inputSchema));
    } else if (node.kind === "derive") {
      const next = new Map(inputSchema);
      for (const assign of node.config.assign) {
        next.set(assign.as.id, assign.as);
      }
      schemas.set(nodeId, next);
    } else if (node.kind === "lookup_baseline") {
      const next = new Map(inputSchema);
      next.set(node.config.as, {
        id: node.config.as,
        type: "float",
        nullable: true,
      });
      schemas.set(nodeId, next);
    } else if (node.kind === "group_agg" || node.kind === "window_agg") {
      const next = new Map<string, Automation.Field>();
      for (const key of node.config.keys) {
        next.set(key, inputSchema.get(key) ?? { id: key, type: "text", nullable: true });
      }
      for (const m of node.config.measures) {
        const base = m.col ? inputSchema.get(m.col) : undefined;
        next.set(m.as, {
          id: m.as,
          type: m.fn === "count" || m.fn === "distinct_count" ? "int" : base?.type ?? "float",
          nullable: m.fn !== "count" && m.fn !== "distinct_count",
          ...(base?.unit ? { unit: base.unit } : {}),
          role: "metric",
        });
      }
      if (node.kind === "window_agg") {
        next.set("end", { id: "end", type: "timestamp", nullable: false, role: "event_time" });
      } else {
        const timeField =
          [...inputSchema.values()].find((f) => f.role === "event_time")?.id ?? "eventTime";
        next.set(
          timeField,
          inputSchema.get(timeField) ?? {
            id: timeField,
            type: "timestamp",
            nullable: true,
            role: "event_time",
          },
        );
      }
      schemas.set(nodeId, next);
    } else if (node.kind === "rule_eval") {
      const next = new Map(inputSchema);
      const scoreUnit =
        "col" in node.config.score ? inputSchema.get(node.config.score.col)?.unit : undefined;
      next.set("score", {
        id: "score",
        type: "float",
        nullable: true,
        role: "anomaly_score",
        ...(scoreUnit ? { unit: scoreUnit } : {}),
      });
      next.set("hit", { id: "hit", type: "bool", nullable: true });
      next.set("near", { id: "near", type: "bool", nullable: true });
      next.set("recover", { id: "recover", type: "bool", nullable: true });
      next.set("deviation", { id: "deviation", type: "float", nullable: true });
      next.set("rule_state", { id: "rule_state", type: "text", nullable: false });
      schemas.set(nodeId, next);
    } else if (node.kind === "python_sandbox") {
      schemas.set(nodeId, new Map(node.config.outputs.map((f) => [f.id, f])));
    }
  }
  return schemas;
}

function detectDomainHint(
  ir: Automation.FlowIR,
  nodeProfiles: Record<string, AutomationCockpit.NodeProfile>,
): AutomationCockpit.DomainHint {
  if (ir.nodes.some((n) => n.kind === "source_sys_events")) return "system_topology";

  const roles = new Set<AutomationCockpit.SemanticRole>();
  const connectors = new Set<string>();
  const fieldIds = new Set<string>();

  for (const node of ir.nodes) {
    if (node.kind === "source_http") connectors.add(node.config.connector);
  }
  for (const prof of Object.values(nodeProfiles)) {
    for (const col of prof.columns) {
      roles.add(col.semanticRole);
      fieldIds.add(col.fieldId.toLowerCase());
    }
  }

  // 1. Airspace / Geo radar
  if (
    connectors.has("opensky") ||
    (roles.has("geo_lat") && roles.has("geo_lon")) ||
    (roles.has("altitude") && roles.has("heading"))
  ) {
    return "airspace_geo";
  }

  // 2. Social / Editorial / Intelligence feed
  if (
    connectors.has("hn") ||
    connectors.has("arxiv") ||
    connectors.has("baidu_hot") ||
    connectors.has("bilibili_hot") ||
    (roles.has("topic_tag") && roles.has("source_platform")) ||
    (roles.has("topic_tag") && fieldIds.has("canonicalurl"))
  ) {
    return "social_sentiment";
  }

  // 3. Risk / Baseline / Anomaly timeseries
  const hasExplicitBaselineOrRisk =
    roles.has("baseline") ||
    ir.nodes.some((n) => n.kind === "lookup_baseline") ||
    [...fieldIds].some(
      (f) =>
        f.includes("rask") ||
        f.includes("yield") ||
        f.includes("loadfactor") ||
        f.includes("delay_score") ||
        f.includes("revenue_score") ||
        f.includes("anomaly_score") ||
        f.includes("baseline"),
    );
  if (hasExplicitBaselineOrRisk) {
    return "risk_timeseries";
  }

  return "generic";
}

function detectPrimaryEntityKeyField(
  ir: Automation.FlowIR,
  nodeProfiles: Record<string, AutomationCockpit.NodeProfile>,
): string | null {
  for (const node of ir.nodes) {
    if (node.kind === "source_table" || node.kind === "source_http") {
      const explicit = node.config.fields.find((f) => f.role === "entity_id");
      if (explicit) return explicit.id;
    }
  }
  for (const prof of Object.values(nodeProfiles)) {
    const col = prof.columns.find((c) => c.semanticRole === "entity_id");
    if (col) return col.fieldId;
  }
  for (const prof of Object.values(nodeProfiles)) {
    const col = prof.columns.find((c) => c.semanticRole === "topic_tag");
    if (col) return col.fieldId;
  }
  return null;
}

/**
 * Seed realistic schema-exact records ONLY when a template dataset has no rows yet
 * (e.g., offline / rate-limited external public feed or fresh dry-run compilation).
 */
function fallbackRecordsForConnector(connector: PublicConnector, asOf: string): DatasetRecord[] {
  const nowMs = new Date(asOf).getTime();
  const nowSec = Math.floor(nowMs / 1000);

  if (connector === "opensky") {
    const states = [
      ["4b1801", "SWR188  ", "Switzerland", nowSec - 8, nowSec - 6, 8.549, 47.458, 9850, false, 238, 62, -13.4, null, 10120, "1001", false, 0],
      ["3c6442", "DLH412  ", "Germany", nowSec - 12, nowSec - 9, 9.182, 47.691, 10680, false, 254, 148, -2.1, null, 10940, "1002", false, 0],
      ["394a11", "AFR728  ", "France", nowSec - 15, nowSec - 11, 6.421, 46.512, 8420, false, 226, 215, -11.2, null, 8680, "1003", false, 0],
      ["440891", "AUA294  ", "Austria", nowSec - 18, nowSec - 14, 10.112, 47.184, 9120, false, 241, 294, 4.8, null, 9380, "1004", false, 0],
      ["300512", "ITY604  ", "Italy", nowSec - 22, nowSec - 19, 8.912, 46.014, 7250, false, 212, 18, -6.4, null, 7490, "1005", false, 0],
      ["406b29", "BAW716  ", "United Kingdom", nowSec - 26, nowSec - 21, 7.218, 47.332, 11250, false, 261, 112, 0.3, null, 11520, "1006", false, 0],
      ["48455c", "KLM195  ", "Netherlands", nowSec - 30, nowSec - 25, 7.892, 46.885, 6420, false, 198, 332, -8.7, null, 6680, "1007", false, 0],
      ["4b199a", "EZY48Q  ", "Switzerland", nowSec - 35, nowSec - 31, 6.109, 46.238, 3240, false, 162, 245, -4.2, null, 3410, "1008", false, 0],
    ];
    const standardized = standardizeOpenSky({
      payload: { time: nowSec, states },
      fetchedAt: asOf,
      observedAtMs: nowMs,
    });
    return standardized.records.map((r) => ({
      ...r,
      uid: sourceRecordUid(r.dataset, r.sourceKey, r.revision),
    }));
  }

  if (connector === "baidu_hot") {
    const items = [
      { rank: 1, word: "全网实时热榜联调监测样本", heat: 93, controv: 74, views: 4_850_000 },
      { rank: 2, word: "多源舆情热度突刺规则回溯", heat: 84, controv: 61, views: 3_120_000 },
      { rank: 3, word: "跨平台词元归因与危机分级", heat: 76, controv: 49, views: 2_240_000 },
      { rank: 4, word: "实时热搜榜单波动基线观测", heat: 68, controv: 38, views: 1_560_000 },
    ];
    const dataset = datasetKeyForConnector("baidu_hot");
    return items.map((item, idx) => {
      const eventTime = new Date(nowMs - idx * 30_000).toISOString();
      const sourceKey = `baidu:${item.rank}:${item.word.slice(0, 12)}`;
      const canonicalUrl = `https://www.baidu.com/s?wd=${encodeURIComponent(item.word)}`;
      const payload = {
        source: "baidu_hot",
        platform: "百度热搜",
        topic: item.word,
        title: item.word,
        canonicalUrl,
        heatScore: item.heat,
        controversyScore: item.controv,
        viewCount: item.views,
        replyCount: Math.round(item.views * 0.004),
        danmakuCount: 0,
        raw_evidence: JSON.stringify({ rank: item.rank, word: item.word, url: canonicalUrl }),
      };
      const contentHash = hashCanonical({ dataset, sourceKey, heat: item.heat, payload });
      return {
        dataset,
        sourceKey,
        revision: 1,
        eventTime,
        availableAt: asOf,
        entityKey: sourceKey,
        metric: "heatScore",
        value: item.heat,
        unit: "pts",
        payload,
        contentHash,
        uid: sourceRecordUid(dataset, sourceKey, 1),
      };
    });
  }

  if (connector === "bilibili_hot") {
    const items = [
      { bvid: "BV1fallb01", title: "B站高弹幕争议热点离线兜底样本", heat: 89, controv: 78, views: 1_820_000, reply: 9400, danmaku: 4200 },
      { bvid: "BV1fallb02", title: "科技评测长视频互动密度监测", heat: 81, controv: 56, views: 940_000, reply: 3200, danmaku: 1850 },
      { bvid: "BV1fallb03", title: "热门分区飙升榜基线观察", heat: 72, controv: 36, views: 520_000, reply: 1100, danmaku: 640 },
      { bvid: "BV1fallb04", title: "长尾创作互动平稳流样本", heat: 64, controv: 29, views: 310_000, reply: 520, danmaku: 310 },
    ];
    const dataset = datasetKeyForConnector("bilibili_hot");
    return items.map((item, idx) => {
      const eventTime = new Date(nowMs - idx * 35_000).toISOString();
      const sourceKey = `bili:${item.bvid}`;
      const canonicalUrl = `https://www.bilibili.com/video/${item.bvid}`;
      const payload = {
        source: "bilibili_hot",
        platform: "B站热门",
        topic: item.title,
        title: item.title,
        canonicalUrl,
        heatScore: item.heat,
        controversyScore: item.controv,
        viewCount: item.views,
        replyCount: item.reply,
        danmakuCount: item.danmaku,
        raw_evidence: JSON.stringify({ bvid: item.bvid, title: item.title, view: item.views }),
      };
      const contentHash = hashCanonical({ dataset, sourceKey, heat: item.heat, payload });
      return {
        dataset,
        sourceKey,
        revision: 1,
        eventTime,
        availableAt: asOf,
        entityKey: sourceKey,
        metric: "heatScore",
        value: item.heat,
        unit: "pts",
        payload,
        contentHash,
        uid: sourceRecordUid(dataset, sourceKey, 1),
      };
    });
  }

  if (connector === "hn") {
    const items = [
      { id: 421001, title: "Show HN: Deterministic Spec Compiler for Operations Dashboards", topic: "ai-systems", score: 184, url: "https://news.ycombinator.com/item?id=421001", offsetMin: 12 },
      { id: 421002, title: "Evaluating Latency-Bounded Inference Kernels on Apple Silicon", topic: "llm-inference", score: 142, url: "https://news.ycombinator.com/item?id=421002", offsetMin: 24 },
      { id: 421003, title: "Zero-Hallucination Schema Guards in Agentic Control Loops", topic: "ai-systems", score: 96, url: "https://news.ycombinator.com/item?id=421003", offsetMin: 38 },
      { id: 421004, title: "Streaming Telemetry Compaction with Bounded Ring Buffers", topic: "systems", score: 78, url: "https://news.ycombinator.com/item?id=421004", offsetMin: 55 },
      { id: 421005, title: "Open Weights Reasoning Benchmarks: Reproducibility Audit", topic: "llm-inference", score: 215, url: "https://news.ycombinator.com/item?id=421005", offsetMin: 71 },
      { id: 421006, title: "Why Visual Telemetry Beats Static Alert Emails in Incident Triage", topic: "ai-systems", score: 128, url: "https://news.ycombinator.com/item?id=421006", offsetMin: 90 },
    ];
    const dataset = datasetKeyForConnector("hn");
    return items.map((item) => {
      const eventTime = new Date(nowMs - item.offsetMin * 60_000).toISOString();
      const sourceKey = `hn:${item.id}`;
      const heatScore = Math.round(Math.min(96, 44 + Math.log10(item.score + 10) * 22) * 100) / 100;
      const controversyScore = Math.round(Math.min(82, 28 + (item.score % 45)) * 100) / 100;
      const payload = {
        source: "hn",
        platform: "HackerNews",
        topic: item.topic,
        canonicalUrl: item.url,
        title: item.title,
        heatScore,
        controversyScore,
        viewCount: item.score * 210,
        replyCount: Math.round(item.score * 0.42),
        danmakuCount: 0,
        raw_evidence: JSON.stringify({ id: item.id, title: item.title, score: item.score }),
      };
      const contentHash = hashCanonical({ dataset, sourceKey, revision: 1, value: item.score, payload });
      return {
        dataset,
        sourceKey,
        revision: 1,
        eventTime,
        availableAt: asOf,
        entityKey: sourceKey,
        metric: "hn_score",
        value: item.score,
        unit: "points",
        payload,
        contentHash,
        uid: sourceRecordUid(dataset, sourceKey, 1),
      };
    });
  }

  // arxiv
  const papers = [
    { id: "2612.04101", title: "Closed-Set Structured Decoding for Mission-Critical Telemetry UI", topic: "cs.AI", score: 1, offsetMin: 18 },
    { id: "2612.04102", title: "Causal Anomaly Attribution over Multi-Stage Streaming DAGs", topic: "cs.LG", score: 1, offsetMin: 33 },
    { id: "2612.04103", title: "Hybrid Control-Plane Compilation with Formal Invariants", topic: "cs.AI", score: 1, offsetMin: 49 },
    { id: "2612.04104", title: "Temporal Drift Calibration in Operational Risk Forecasting", topic: "cs.LG", score: 1, offsetMin: 64 },
    { id: "2612.04105", title: "Multi-Agent Swarm Coordination Under Strict Token Budgets", topic: "cs.AI", score: 1, offsetMin: 82 },
    { id: "2612.04106", title: "Perceptual Color Gamut Guarantees for High-Density Cockpits", topic: "cs.AI", score: 1, offsetMin: 104 },
  ];
  const dataset = datasetKeyForConnector("arxiv");
  return papers.map((p) => {
    const eventTime = new Date(nowMs - p.offsetMin * 60_000).toISOString();
    const sourceKey = `arxiv:${p.id}`;
    const canonicalUrl = `https://arxiv.org/abs/${p.id}`;
    const payload = {
      source: "arxiv",
      topic: p.topic,
      canonicalUrl,
      title: p.title,
      raw_evidence: JSON.stringify({ id: p.id, title: p.title, url: canonicalUrl }),
    };
    const contentHash = hashCanonical({ dataset, sourceKey, revision: 1, value: p.score, payload });
    return {
      dataset,
      sourceKey,
      revision: 1,
      eventTime,
      availableAt: asOf,
      entityKey: sourceKey,
      metric: "papers",
      value: p.score,
      unit: "paper",
      payload,
      contentHash,
      uid: sourceRecordUid(dataset, sourceKey, 1),
    };
  });
}

export function buildFallbackDatasetsForIr(
  ir: Automation.FlowIR,
  existing: Record<string, DatasetRecord[]> = {},
  asOf = new Date().toISOString(),
): Record<string, DatasetRecord[]> {
  const datasets: Record<string, DatasetRecord[]> = {};
  for (const [k, list] of Object.entries(existing)) {
    datasets[k] = [...list];
  }

  let aviationRowsCache: DatasetRecord[] | null = null;
  const loadAviationPack = (): DatasetRecord[] => {
    if (aviationRowsCache) return aviationRowsCache;
    const raw = packTimeseriesRows(built_in_aviation_scenario_v1);
    aviationRowsCache = raw.map((r) => ({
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
      uid: sourceRecordUid(r.dataset, r.sourceKey, r.revision),
    }));
    return aviationRowsCache;
  };

  for (const node of ir.nodes) {
    if (node.kind === "source_table" || node.kind === "lookup_baseline") {
      const ds = node.config.dataset;
      if ((datasets[ds]?.length ?? 0) === 0 && ds === CACHE_AUDIT_MESH_DATASET) {
        datasets[ds] = buildInitialCacheAuditMeshRecords(asOf);
      } else if ((datasets[ds]?.length ?? 0) === 0 && ds === EVAL_ARENA_DATASET) {
        datasets[ds] = buildInitialEvalArenaRecords(asOf);
      } else if ((datasets[ds]?.length ?? 0) === 0 && ds.startsWith("aviation_")) {
        const rows = loadAviationPack().filter((r) => r.dataset === ds);
        if (rows.length > 0) datasets[ds] = rows;
      } else if (node.kind === "source_table" && (datasets[ds]?.length ?? 0) === 0) {
        datasets[ds] = synthesizeStarterRecordsForTable(node, ir, asOf);
      } else if (node.kind === "lookup_baseline" && (datasets[ds]?.length ?? 0) === 0) {
        // Synthesize deterministic baseline lookup rows matching any upstream source_table entities
        const srcRows = Object.values(datasets).flat().slice(0, 16);
        const baselineRows: DatasetRecord[] = srcRows.map((sr, idx) => {
          const payload: Record<string, unknown> = {};
          for (const k of node.config.keys) {
            payload[k] = sr.payload[k] ?? sr.entityKey;
          }
          const baseVal = round4(Math.max(1, sr.value * 0.75));
          payload[node.config.value] = baseVal;
          const sk = `starter-base:${ds}:${sr.entityKey}:${idx}`;
          return {
            dataset: ds,
            sourceKey: sk,
            revision: 1,
            eventTime: sr.eventTime,
            availableAt: asOf,
            entityKey: sr.entityKey,
            metric: node.config.value,
            value: baseVal,
            unit: sr.unit,
            payload,
            contentHash: hashCanonical({ ds, sk, baseVal }),
            uid: sourceRecordUid(ds, sk, 1),
          };
        });
        if (baselineRows.length > 0) datasets[ds] = baselineRows;
      }
    } else if (node.kind === "source_http") {
      const ds = datasetKeyForConnector(node.config.connector);
      if ((datasets[ds]?.length ?? 0) === 0) {
        datasets[ds] = fallbackRecordsForConnector(node.config.connector, asOf);
      }
    }
  }

  return datasets;
}

/**
 * Deterministically synthesize realistic starter DatasetRecord[] for any custom private
 * `source_table` node that has 0 stored rows yet, matching all declared fields and rule thresholds.
 */
function synthesizeStarterRecordsForTable(
  node: Extract<Automation.NodeSpec, { kind: "source_table" }>,
  ir: Automation.FlowIR,
  asOf: string,
): DatasetRecord[] {
  const ds = node.config.dataset;
  const fields = node.config.fields;
  const nowMs = new Date(asOf).getTime();
  const titleHint = `${node.title} ${ds} ${fields.map((f) => f.id).join(" ")}`.toLowerCase();

  // Detect rule threshold to ensure starter records include both safe & breaching examples
  const firstRule = ir.nodes.find(
    (n): n is Extract<Automation.NodeSpec, { kind: "rule_eval" }> => n.kind === "rule_eval",
  );
  const threshold = firstRule?.config.threshold ?? 50;
  const direction = firstRule?.config.direction ?? "high";

  const isColdChain =
    /cold|temp|冷链|冷库|温度|温湿|chill|fridge/.test(titleHint);
  const isServer = /server|cpu|mem|latency|node|cluster|机房|节点|服务/.test(titleHint);

  const entityDefs = isColdChain
    ? [
        { key: "SZ-COLD-01", label: "深圳冷库-01", sub: "南山冷链中心", offset: 1.4 },
        { key: "SZ-COLD-02", label: "深圳冷库-02", sub: "前海生鲜仓", offset: 0.7 },
        { key: "SZ-COLD-03", label: "深圳冷库-03", sub: "宝安医药库", offset: -0.3 },
        { key: "SZ-COLD-04", label: "深圳冷库-04", sub: "盐田港冷链", offset: -1.1 },
        { key: "SZ-COLD-05", label: "深圳冷库-05", sub: "龙岗冷鲜库", offset: -1.5 },
        { key: "SZ-COLD-06", label: "深圳冷库-06", sub: "坪山生物仓", offset: -1.8 },
        { key: "SZ-COLD-07", label: "深圳冷库-07", sub: "光明冻品仓", offset: -0.6 },
        { key: "SZ-COLD-08", label: "深圳冷库-08", sub: "福田保税库", offset: 0.2 },
      ]
    : isServer
      ? Array.from({ length: 8 }, (_, i) => ({
          key: `SRV-0${i + 1}`,
          label: `集群节点-0${i + 1}`,
          sub: i < 4 ? "华东可用区A" : "华南可用区B",
          offset: (2 - i) * Math.max(2, Math.abs(threshold) * 0.14),
        }))
      : Array.from({ length: 8 }, (_, i) => ({
          key: `${ds.slice(0, 8).toUpperCase()}-0${i + 1}`,
          label: `${node.title.slice(0, 8)}-0${i + 1}`,
          sub: "实时监测单元",
          offset: (2 - i) * Math.max(1.5, Math.abs(threshold) * 0.15),
        }));

  const primaryMetricField =
    fields.find((f) => f.role === "metric" && (f.type === "float" || f.type === "int")) ??
    fields.find((f) => (f.type === "float" || f.type === "int") && f.id !== "revision");
  const metricName = primaryMetricField?.id ?? "value";
  const metricUnit = primaryMetricField?.unit ?? (isColdChain ? "℃" : "pts");

  return entityDefs.map((ent, idx) => {
    const eventTime = new Date(nowMs - (entityDefs.length - idx) * 20_000).toISOString();
    const rawVal =
      direction === "high"
        ? round4(threshold + ent.offset)
        : round4(threshold - ent.offset);
    const val = primaryMetricField?.type === "int" ? Math.round(rawVal) : round4(rawVal);

    const payload: Record<string, unknown> = {
      label: ent.label,
      sublabel: ent.sub,
      entityKey: ent.key,
      [metricName]: val,
    };
    for (const f of fields) {
      if (payload[f.id] !== undefined) continue;
      const lower = f.id.toLowerCase();
      if (f.role === "entity_id" || lower === "entitykey" || lower === "warehouse" || lower === "warehouse_id") {
        payload[f.id] = ent.key;
      } else if (lower.includes("name") || lower === "label" || lower === "title" || lower === "topic") {
        payload[f.id] = ent.label;
      } else if (lower.includes("region") || lower.includes("zone") || lower.includes("location") || lower.includes("site") || lower === "platform") {
        payload[f.id] = ent.sub;
      } else if (f.role === "event_time" || f.type === "timestamp") {
        payload[f.id] = eventTime;
      } else if (lower.includes("humid") || lower.includes("湿")) {
        payload[f.id] = round4(52 + ((idx * 7) % 24));
      } else if (lower.includes("baseline") || lower.includes("target") || lower.includes("ref")) {
        payload[f.id] = round4(direction === "high" ? threshold * 0.65 : threshold * 1.35);
      } else if (f.type === "float") {
        payload[f.id] = val;
      } else if (f.type === "int") {
        payload[f.id] = Math.round(val);
      } else if (f.type === "bool") {
        payload[f.id] = idx < 2;
      } else if (f.role === "raw_evidence") {
        payload[f.id] = JSON.stringify({ entity: ent.label, metric: metricName, value: val });
      } else {
        payload[f.id] = ent.label;
      }
    }

    const sourceKey = `starter:${ds}:${ent.key}`;
    const contentHash = hashCanonical({ ds, sourceKey, val, payload });
    return {
      dataset: ds,
      sourceKey,
      revision: 1,
      eventTime,
      availableAt: asOf,
      entityKey: ent.key,
      metric: metricName,
      value: val,
      unit: metricUnit,
      payload,
      contentHash,
      uid: sourceRecordUid(ds, sourceKey, 1),
    };
  });
}

export function hasBettafishConnectors(ir: Automation.FlowIR): boolean {
  return ir.nodes.some(
    (n) =>
      n.kind === "source_http" &&
      (n.config.connector === "baidu_hot" || n.config.connector === "bilibili_hot"),
  );
}

export function hasAnyHttpConnectors(ir: Automation.FlowIR): boolean {
  return ir.nodes.some((n) => n.kind === "source_http");
}

const SINGLE_CONNECTOR_CACHE_TTL_MS = 45_000;
const singleConnectorCache = new Map<
  PublicConnector,
  { fetchedAtMs: number; records: PublicFeedRecord[] }
>();

export async function hydrateLiveHttpDatasets(
  ir: Automation.FlowIR,
  existing: Record<string, DatasetRecord[]> = {},
  options: { forceRefresh?: boolean } = {},
): Promise<Record<string, DatasetRecord[]>> {
  const merged: Record<string, DatasetRecord[]> = {};
  for (const [k, list] of Object.entries(existing)) merged[k] = [...list];
  if (!hasAnyHttpConnectors(ir)) return merged;

  const connectorsNeeded = new Set<PublicConnector>();
  for (const node of ir.nodes) {
    if (node.kind !== "source_http") continue;
    const ds = datasetKeyForConnector(node.config.connector);
    if (options.forceRefresh || (merged[ds]?.length ?? 0) === 0) {
      connectorsNeeded.add(node.config.connector);
    }
  }
  if (connectorsNeeded.size === 0) return merged;

  // Fast-path parallel BettaFish fetcher when baidu_hot or bilibili_hot is present
  if (connectorsNeeded.has("baidu_hot") || connectorsNeeded.has("bilibili_hot")) {
    try {
      const live = await fetchBettafishLiveDatasets({ forceRefresh: options.forceRefresh });
      for (const [dsKey, recs] of Object.entries(live)) {
        if ((merged[dsKey]?.length ?? 0) === 0 || options.forceRefresh) {
          merged[dsKey] = recs.map((r) => ({
            ...r,
            uid: sourceRecordUid(r.dataset, r.sourceKey, r.revision),
          }));
        }
      }
      connectorsNeeded.delete("baidu_hot");
      connectorsNeeded.delete("bilibili_hot");
      if (merged[datasetKeyForConnector("hn")]?.length) connectorsNeeded.delete("hn");
    } catch {
      /* fall through to individual connector / fallback */
    }
  }

  // Hydrate any remaining source_http connectors (opensky / hn / arxiv) with 45s polite cache
  const nowMs = Date.now();
  await Promise.allSettled(
    [...connectorsNeeded].map(async (connector) => {
      const dsKey = datasetKeyForConnector(connector);
      const cached = singleConnectorCache.get(connector);
      if (
        !options.forceRefresh &&
        cached &&
        nowMs - cached.fetchedAtMs < SINGLE_CONNECTOR_CACHE_TTL_MS &&
        cached.records.length > 0
      ) {
        merged[dsKey] = cached.records.map((r) => ({
          ...r,
          uid: sourceRecordUid(r.dataset, r.sourceKey, r.revision),
        }));
        return;
      }
      const res = await fetchPublicFeed(connector, { timeoutMs: 4_500, hnLimit: 8, hnConcurrency: 4 });
      // Cache both positive and negative (empty/failed) results for 45s so slow/down feeds never stall repeated frames
      singleConnectorCache.set(connector, { fetchedAtMs: nowMs, records: res.records });
      if (res.records.length > 0) {
        merged[dsKey] = res.records.map((r) => ({
          ...r,
          uid: sourceRecordUid(r.dataset, r.sourceKey, r.revision),
        }));
      }
    }),
  );

  return merged;
}

export const hydrateLiveBettafishDatasets = hydrateLiveHttpDatasets;

export async function profileFlowExecution(input: {
  ir: Automation.FlowIR;
  datasets?: Record<string, DatasetRecord[]>;
  asOf?: string;
  runId?: string;
  flowDigest?: string;
  engineResult?: EngineResult;
  allowFallbackSeeds?: boolean;
  allowLiveFetch?: boolean;
}): Promise<ProfileExecutionOutput> {
  const ir = input.ir;
  const asOf = input.asOf ?? new Date().toISOString();
  const flowDigest = input.flowDigest ?? hashCanonical(ir);
  const runId = input.runId ?? `cockpit-dry-${flowDigest.slice(0, 12)}`;

  const allowLiveFetch =
    input.allowLiveFetch ?? (process.env.VITEST ? false : true);
  let baseDatasets = { ...(input.datasets ?? {}) };
  if (allowLiveFetch && hasAnyHttpConnectors(ir)) {
    baseDatasets = await hydrateLiveHttpDatasets(ir, baseDatasets);
  }

  const datasets =
    input.allowFallbackSeeds === false
      ? baseDatasets
      : buildFallbackDatasetsForIr(ir, baseDatasets, asOf);

  const hasExecutableNodes =
    ir.nodes.length > 0 && !ir.nodes.some((n) => n.kind === "source_sys_events");

  let engineResult: EngineResult;
  if (input.engineResult) {
    engineResult = input.engineResult;
  } else if (hasExecutableNodes) {
    try {
      engineResult = await executeFlow({
        ir,
        runId,
        runSeed: hashCanonical({ runId, flowDigest }),
        asOf,
        namespace: "cockpit_dry_run",
        datasets,
        newObservationIds: null,
        fsmBefore: {},
        effectiveSuppressions: ir.suppressedSentinels,
        deliverNotification: () => true,
      });
    } catch {
      // If a python_sandbox node lacks Docker/CAS during dry-run preview, project via pass-through derive clone
      if (ir.nodes.some((n) => n.kind === "python_sandbox")) {
        try {
          const fallbackIr: Automation.FlowIR = {
            ...ir,
            nodes: ir.nodes.map((n) =>
              n.kind === "python_sandbox"
                ? {
                    ...n,
                    kind: "derive" as const,
                    config: {
                      assign: n.config.outputs
                        .filter((f) => f.type === "float" || f.type === "int")
                        .slice(0, 2)
                        .map((f) => ({ as: f, expr: { lit: 50 } })),
                    },
                  }
                : n,
            ),
          };
          engineResult = await executeFlow({
            ir: fallbackIr,
            runId,
            runSeed: hashCanonical({ runId, flowDigest }),
            asOf,
            namespace: "cockpit_dry_run",
            datasets,
            newObservationIds: null,
            fsmBefore: {},
            effectiveSuppressions: ir.suppressedSentinels,
            deliverNotification: () => true,
          });
        } catch {
          engineResult = {
            nodes: [],
            outputsByNode: {},
            outcomes: [],
            notifications: [],
            incidents: [],
            resolvedIncidents: [],
            tapCaptures: [],
            fsmAfter: {},
            summaryHash: flowDigest,
            rowCount: 0,
          };
        }
      } else {
        // Partial / incomplete draft flows still profile their declared schemas gracefully
        engineResult = {
          nodes: [],
          outputsByNode: {},
          outcomes: [],
          notifications: [],
          incidents: [],
          resolvedIncidents: [],
          tapCaptures: [],
          fsmAfter: {},
          summaryHash: flowDigest,
          rowCount: 0,
        };
      }
    }
  } else {
    engineResult = {
      nodes: [],
      outputsByNode: {},
      outcomes: [],
      notifications: [],
      incidents: [],
      resolvedIncidents: [],
      tapCaptures: [],
      fsmAfter: {},
      summaryHash: flowDigest,
      rowCount: 0,
    };
  }

  const schemas = inferNodeSchemas(ir);
  const resultByNode = new Map(engineResult.nodes.map((n) => [n.nodeId, n]));
  const tapsByNode = new Map<string, number>();
  for (const tap of ir.taps) {
    tapsByNode.set(tap.nodeId, (tapsByNode.get(tap.nodeId) ?? 0) + 1);
  }
  const outDegreeByNode = new Map<string, number>();
  for (const edge of ir.edges) {
    outDegreeByNode.set(edge.from, (outDegreeByNode.get(edge.from) ?? 0) + 1);
  }

  const nodeProfiles: Record<string, AutomationCockpit.NodeProfile> = {};

  for (const node of ir.nodes) {
    const schema = schemas.get(node.id) ?? new Map<string, Automation.Field>();
    const outRows = engineResult.outputsByNode[node.id]?.out ?? [];
    const rejectedRows = engineResult.outputsByNode[node.id]?.rejected ?? [];
    const nodeRes = resultByNode.get(node.id);

    const fieldOrder = new Set<string>([...schema.keys()]);
    for (const row of outRows.slice(0, 64)) {
      for (const k of Object.keys(row.values)) {
        if (!k.startsWith("tmp_")) fieldOrder.add(k);
      }
    }

    const columns: AutomationCockpit.ColumnProfile[] = [];
    for (const fieldId of fieldOrder) {
      columns.push(buildColumnProfile(fieldId, schema.get(fieldId), outRows));
    }

    nodeProfiles[node.id] = {
      nodeId: node.id,
      kind: node.kind,
      title: node.title,
      columns,
      inRows: nodeRes?.inRows ?? outRows.length,
      outRows: nodeRes?.outRows ?? outRows.length,
      rejectedRows: nodeRes?.rejected ?? rejectedRows.length,
      hasBranch: (outDegreeByNode.get(node.id) ?? 0) > 1,
      hasSideTap: (tapsByNode.get(node.id) ?? 0) > 0,
      hasAlertRule: node.kind === "rule_eval" || node.kind === "alert_sink",
    };
  }

  const detectedDomainHint = detectDomainHint(ir, nodeProfiles);
  const entityKeyField = detectPrimaryEntityKeyField(ir, nodeProfiles);

  const profile = AutomationCockpit.DryRunProfile.parse({
    flowDigest,
    sampledAt: asOf,
    entityKeyField,
    detectedDomainHint,
    nodes: nodeProfiles,
  });

  return { profile, engineResult, datasets, asOf, runId };
}
