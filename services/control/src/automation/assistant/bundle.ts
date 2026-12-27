import { Automation } from "@reinlab/contracts";
import type { Database } from "../../db/database";
import { ApiFailure, denied } from "../../api/errors";
import {
  canonicalJson,
  hashCanonical,
  isUuid,
  LOWER_SHA256_RE,
  riskDeepLink,
} from "../common";
import type { CasStore } from "../trace/cas";
import type { TraceEntry } from "../engine/engine";
import { compactBundle } from "./oncall";

export type IncidentBundleResult = {
  report: Automation.RiskReport;
  bundle: Automation.OnCallDiagnosticBundle | null;
  bundleBytes: number | null;
  ir: Automation.FlowIR;
  issues: Automation.Issue[];
  runId: string;
  dossierId: string;
  nodeId: string;
  notification: {
    id: string;
    runId: string;
    observationId: string;
    kind: string;
    at: string;
    readAt: string | null;
    href: string;
    snapshot: Record<string, unknown>;
  };
  nodeStats: {
    runId: string;
    nodeId: string;
    health: string;
    sketch: Automation.NodeStatsSketch | null;
    sentinels: Automation.SentinelView[];
    traceIndexCas: string | null;
    edgeCounts: Record<string, unknown>;
    coverage: Record<string, unknown>;
  } | null;
  /** 供 overlay 构造使用的所有节点统计行。 */
  allNodes: {
    nodeId: string;
    health: string;
    sketch: Automation.NodeStatsSketch | null;
    sentinels: Automation.SentinelView[];
    traceIndexCas: string | null;
    edgeCounts: Record<string, unknown>;
  }[];
  flowVersion: number;
  title: string;
  manifestCas: string | null;
  resultCas: string | null;
};

function isoOr(value: unknown, fallback: string): string {
  if (typeof value === "string" && !Number.isNaN(new Date(value).getTime()))
    return new Date(value).toISOString();
  if (value instanceof Date) return value.toISOString();
  return fallback;
}

function safeNodeStats(raw: unknown): {
  sketch: Automation.NodeStatsSketch | null;
  sentinels: Automation.SentinelView[];
} {
  const res = raw as Record<string, unknown> | null;
  const sketchParsed = Automation.NodeStatsSketch.safeParse(res?.sketch);
  let sentinels: Automation.SentinelView[] = [];
  if (Array.isArray(res?.sentinels)) {
    sentinels = res!.sentinels
      .map((entry) => Automation.SentinelView.safeParse(entry))
      .filter((p): p is { success: true; data: Automation.SentinelView } => p.success)
      .map((p) => p.data);
  }
  return { sketch: sketchParsed.success ? sketchParsed.data : null, sentinels };
}

export async function loadIncidentContext(input: {
  db: Database;
  cas: CasStore;
  account: string;
  dossierId: string;
  incidentId: string;
  query?: { run?: string; ver?: string; focusNode?: string; entity?: string };
}): Promise<IncidentBundleResult> {
  const { db, account, dossierId, incidentId } = input;
  if (!isUuid(incidentId)) throw denied();
  const dbData = await db.withAccountSnapshot(account, async (client) => {
    const incident = (
      await client.query(
        `select incident_id,dossier_id,namespace,rule_id,entity_key,opened_run_id,opened_at,resolved_at
           from auto_incident where account_id=$1 and dossier_id=$2 and incident_id=$3`,
        [account, dossierId, incidentId],
      )
    ).rows[0];
    if (!incident) return null;
    const notification = (
      await client.query(
        `select id,incident_id,run_id,observation_id,kind,snapshot,at,read_at
           from auto_notification where account_id=$1 and incident_id=$2
          order by at desc,id desc limit 1`,
        [account, incidentId],
      )
    ).rows[0];
    if (!notification) return null;
    const runId = String(notification.run_id);
    const run = (
      await client.query(
        `select r.run_id,r.dossier_id,r.mode,r.version,r.rev,r.ir_hash,r.state,
                r.input_manifest_cas,r.result_cas,r.as_of,d.title dossier_title,
                f.active_version,rev.ir
           from auto_run r
           join dossier d on d.account_id=r.account_id and d.id=r.dossier_id
           join auto_flow f on f.account_id=r.account_id and f.dossier_id=r.dossier_id
           join auto_revision rev on rev.account_id=r.account_id and rev.dossier_id=r.dossier_id and rev.rev=r.rev
          where r.account_id=$1 and r.dossier_id=$2 and r.run_id=$3`,
        [account, dossierId, runId],
      )
    ).rows[0];
    if (!run) return null;
    const ir = run.ir as Automation.FlowIR;
    const snapshot = (notification.snapshot ?? {}) as Record<string, unknown>;
    const ruleNode = ir.nodes.find(
      (n) => n.kind === "rule_eval" && n.config.ruleId === String(incident.rule_id),
    );
    const nodeId =
      typeof snapshot.nodeId === "string"
        ? snapshot.nodeId
        : ruleNode?.id ?? String(incident.rule_id);
    const nodeStatsRow = (
      await client.query(
        `select node_id,health,sketch,sentinels,edge_counts,coverage,trace_index_cas
           from auto_node_stats where account_id=$1 and run_id=$2 and node_id=$3`,
        [account, runId, nodeId],
      )
    ).rows[0];
    const allStatsRows = (
      await client.query(
        `select node_id,health,sketch,sentinels,edge_counts,coverage,trace_index_cas
           from auto_node_stats where account_id=$1 and run_id=$2 order by node_id`,
        [account, runId],
      )
    ).rows;
    return {
      incident,
      notification,
      run,
      ir,
      ruleNode,
      nodeId,
      nodeStatsRow,
      allStatsRows,
      snapshot,
    };
  });
  if (!dbData) throw denied();
  const { incident, notification, run, ir, ruleNode, nodeId, snapshot } = dbData;
  const flowVersion = Math.max(
    1,
    Number(snapshot.flowVersion ?? run.version ?? run.active_version ?? 1),
  );
  const at = isoOr(notification.at, new Date().toISOString());
  const readAt = notification.read_at ? isoOr(notification.read_at, at) : null;
  const entityKey = String(incident.entity_key);
  const ruleId = String(incident.rule_id);
  const riskNodeId = nodeId;
  const href =
    typeof snapshot.href === "string" && snapshot.href
      ? snapshot.href
      : riskDeepLink({
          dossierId,
          runId: String(run.run_id),
          flowVersion,
          nodeId: riskNodeId,
          entityKey,
          incidentId,
        });
  const report: Automation.RiskReport = {
    kind: "automation_risk",
    id: String(notification.id),
    incidentId: String(incident.incident_id),
    runId: String(run.run_id),
    dossierId,
    dossierTitle: String(run.dossier_title ?? ""),
    flowVersion,
    nodeId: riskNodeId,
    ruleId,
    entityKey,
    severity: snapshot.severity === "critical" ? "critical" : "warning",
    title:
      typeof snapshot.title === "string" && snapshot.title
        ? snapshot.title
        : `${ruleId} · ${entityKey}`,
    score: Number.isFinite(Number(snapshot.score)) ? Number(snapshot.score) : 0,
    threshold: Number.isFinite(Number(snapshot.threshold))
      ? Number(snapshot.threshold)
      : ruleNode?.kind === "rule_eval"
        ? ruleNode.config.threshold
        : 0,
    unit: typeof snapshot.unit === "string" ? snapshot.unit : "",
    at,
    readAt,
    href,
  };
  if (input.query) {
    const mismatches: string[] = [];
    if (input.query.run && input.query.run !== report.runId) mismatches.push("run");
    if (input.query.ver && String(flowVersion) !== input.query.ver) mismatches.push("ver");
    if (input.query.focusNode && input.query.focusNode !== riskNodeId) mismatches.push("focusNode");
    if (input.query.entity && input.query.entity !== entityKey) mismatches.push("entity");
    if (mismatches.length)
      throw new ApiFailure("LINK_MISMATCH", 409, "深链参数与投递快照不匹配，拒绝回退到最新版本。", {
        mismatched: mismatches,
        expected: {
          runId: report.runId,
          flowVersion,
          nodeId: riskNodeId,
          entityKey,
        },
      });
  }
  const parsedStats = dbData.nodeStatsRow ? safeNodeStats(dbData.nodeStatsRow) : null;
  const missing: string[] = [];
  if (!ruleNode || ruleNode.kind !== "rule_eval") missing.push("RULE_NOT_FOUND");
  if (!dbData.nodeStatsRow) missing.push("NODE_STATS_MISSING");
  const manifestCas = run.input_manifest_cas ? String(run.input_manifest_cas) : null;
  const resultCas = run.result_cas ? String(run.result_cas) : null;
  const traceIndexCas = dbData.nodeStatsRow?.trace_index_cas
    ? String(dbData.nodeStatsRow.trace_index_cas)
    : null;
  if (!manifestCas) missing.push("MANIFEST_MISSING");
  let steps: Automation.CellTransformStep[] = [];
  let traceRef: string | null = null;
  if (traceIndexCas && LOWER_SHA256_RE.test(traceIndexCas)) {
    try {
      const traceIndex = await input.cas.getJson<{ entries?: TraceEntry[] }>(traceIndexCas);
      const entries = Array.isArray(traceIndex.entries) ? traceIndex.entries : [];
      const matching = entries.filter((e) => e.trace.entityKey === entityKey);
      const chosen =
        matching.sort((a, b) => {
          if (a.trace.tier !== b.trace.tier) return a.trace.tier === "A" ? -1 : 1;
          return b.steps.length - a.steps.length;
        })[0] ?? null;
      if (chosen) {
        steps = chosen.steps;
        traceRef = chosen.trace.ref;
      }
    } catch {
      missing.push("TRACE_CAS_UNAVAILABLE");
    }
  } else {
    missing.push("TRACE_INDEX_MISSING");
  }
  const evidence: Automation.OnCallDiagnosticBundle["evidence"] = [];
  if (manifestCas && LOWER_SHA256_RE.test(manifestCas))
    evidence.push({ id: "manifest", ref: manifestCas, path: `manifest://${manifestCas}` });
  if (resultCas && LOWER_SHA256_RE.test(resultCas))
    evidence.push({ id: "result", ref: resultCas, path: `result://${resultCas}` });
  if (traceRef && LOWER_SHA256_RE.test(traceRef))
    evidence.push({ id: "trace", ref: traceRef, path: `trace://${report.runId}/${riskNodeId}` });
  const votesRaw = Array.isArray(snapshot.votes) ? snapshot.votes : [];
  const votes = votesRaw
    .map((v) => {
      const rec = (v ?? {}) as Record<string, unknown>;
      const voteAt =
        typeof rec.at === "string" && !Number.isNaN(new Date(rec.at).getTime())
          ? new Date(rec.at).toISOString()
          : at;
      const score =
        rec.score === null || rec.score === undefined
          ? null
          : Number.isFinite(Number(rec.score))
            ? Number(rec.score)
            : null;
      const hit = rec.hit === null || rec.hit === undefined ? null : rec.hit === true;
      return { at: voteAt, score, hit };
    })
    .slice(-12);
  const losses: Automation.Loss[] = [];
  for (const sentinel of parsedStats?.sentinels ?? []) {
    if (!losses.includes(sentinel.key.code)) losses.push(sentinel.key.code);
  }
  const issues: Automation.Issue[] = [];
  let bundle: Automation.OnCallDiagnosticBundle | null = null;
  let bytes: number | null = null;
  if (ruleNode && ruleNode.kind === "rule_eval") {
    try {
      const base: Automation.OnCallDiagnosticBundle = {
        incidentId: String(incident.incident_id),
        runId: String(run.run_id),
        flowVersion,
        entityKey,
        ruleId,
        nodeId: riskNodeId,
        at,
        rule: ruleNode.config,
        votes,
        steps,
        stats: parsedStats?.sketch ?? null,
        losses,
        evidence,
        missing,
        truncated: false,
      };
      bundle = compactBundle(base);
      bytes = Buffer.byteLength(JSON.stringify(bundle), "utf8");
    } catch (error) {
      if (error instanceof ApiFailure) {
        issues.push({
          code: error.code,
          nodeId: riskNodeId,
          message: error.message,
          retryable: false,
        });
        bundle = null;
      } else {
        throw error;
      }
    }
  } else {
    issues.push({
      code: "RULE_NOT_FOUND",
      nodeId: riskNodeId,
      message: "找不到事件对应的 rule_eval 节点。",
      retryable: false,
    });
  }
  const allNodes = dbData.allStatsRows.map((row) => {
    const stats = safeNodeStats(row);
    return {
      nodeId: String(row.node_id),
      health: String(row.health ?? "unknown"),
      sketch: stats.sketch,
      sentinels: stats.sentinels,
      traceIndexCas: row.trace_index_cas ? String(row.trace_index_cas) : null,
      edgeCounts:
        row.edge_counts && typeof row.edge_counts === "object"
          ? (row.edge_counts as Record<string, unknown>)
          : {},
    };
  });
  return {
    report,
    bundle,
    bundleBytes: bytes,
    ir,
    issues,
    runId: String(run.run_id),
    dossierId,
    nodeId: riskNodeId,
    notification: {
      id: String(notification.id),
      runId: String(notification.run_id),
      observationId: String(notification.observation_id),
      kind: String(notification.kind),
      at,
      readAt,
      href,
      snapshot,
    },
    nodeStats: dbData.nodeStatsRow
      ? {
          runId: String(run.run_id),
          nodeId: riskNodeId,
          health: String(dbData.nodeStatsRow.health ?? "unknown"),
          sketch: parsedStats?.sketch ?? null,
          sentinels: parsedStats?.sentinels ?? [],
          traceIndexCas,
          edgeCounts:
            dbData.nodeStatsRow.edge_counts &&
            typeof dbData.nodeStatsRow.edge_counts === "object"
              ? (dbData.nodeStatsRow.edge_counts as Record<string, unknown>)
              : {},
          coverage:
            dbData.nodeStatsRow.coverage &&
            typeof dbData.nodeStatsRow.coverage === "object"
              ? (dbData.nodeStatsRow.coverage as Record<string, unknown>)
              : {},
        }
      : null,
    allNodes,
    flowVersion,
    title: String(run.dossier_title ?? ""),
    manifestCas,
    resultCas,
  };
}

export function referenceTextForBundle(bundle: Automation.OnCallDiagnosticBundle): string {
  return canonicalJson(bundle);
}

export function bundleFingerprint(bundle: Automation.OnCallDiagnosticBundle): string {
  return hashCanonical(bundle);
}

