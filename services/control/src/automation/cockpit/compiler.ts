/**
 * Deterministic Operations Cockpit Blueprint Compiler.
 * Compiles (FlowIR, DryRunProfile, options) into a closed-schema-validated CockpitBlueprint
 * with zero-hallucination bindings and contrast-guaranteed ResolvedPalette.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Automation, AutomationCockpit } from "@reinlab/contracts";
import { hashCanonical } from "../common";
import { compileForExecution, laneOf } from "../ir/compiler";
import { defaultThemeForArchetype, derivePalette } from "./color-engine";
import { assertBlueprintClosed } from "./closed-schema";

export type CompileBlueprintOptions = AutomationCockpit.CompileCockpitRequest & {
  title?: string;
  subtitle?: string;
};

type NodeCol = AutomationCockpit.ColumnProfile;
type NodeProf = AutomationCockpit.NodeProfile;

function domainDefaults(domain: AutomationCockpit.DomainHint): {
  archetype: AutomationCockpit.ThemeArchetype;
  centerpieceKind: AutomationCockpit.CenterpieceKind;
  aspectRatio: "square" | "wide";
  subtitle: string;
} {
  switch (domain) {
    case "airspace_geo":
      return {
        archetype: "atc",
        centerpieceKind: "POLAR_RADAR",
        aspectRatio: "square",
        subtitle: "空域实时态势与航迹矢量监测",
      };
    case "social_sentiment":
      return {
        archetype: "editorial",
        centerpieceKind: "FORCE_CONSTELLATION",
        aspectRatio: "square",
        subtitle: "多源情报共振与主题热度脉络",
      };
    case "risk_timeseries":
      return {
        archetype: "rhine",
        centerpieceKind: "MULTI_AXIS_TELEMETRY_SCOPE",
        aspectRatio: "wide",
        subtitle: "多维基线偏离与时序风控遥测",
      };
    case "system_topology":
      return {
        archetype: "wandering",
        centerpieceKind: "MULTI_AXIS_TELEMETRY_SCOPE",
        aspectRatio: "wide",
        subtitle: "全平台系统脉络与运行健康监测",
      };
    case "generic":
    default:
      return {
        archetype: "rhine",
        centerpieceKind: "MULTI_AXIS_TELEMETRY_SCOPE",
        aspectRatio: "wide",
        subtitle: "实时数据流剖析与多维指标态势",
      };
  }
}

function findCol(
  prof: NodeProf | undefined,
  predicate: (col: NodeCol) => boolean,
): NodeCol | undefined {
  return prof?.columns.find(predicate);
}

function findColByName(prof: NodeProf | undefined, names: string[]): NodeCol | undefined {
  if (!prof) return undefined;
  const lowerMap = new Map(prof.columns.map((c) => [c.fieldId.toLowerCase(), c]));
  for (const name of names) {
    const hit = lowerMap.get(name.toLowerCase());
    if (hit) return hit;
  }
  return undefined;
}

function findColByRole(
  prof: NodeProf | undefined,
  roles: AutomationCockpit.SemanticRole[],
): NodeCol | undefined {
  if (!prof) return undefined;
  for (const role of roles) {
    const hit = prof.columns.find((c) => c.semanticRole === role);
    if (hit) return hit;
  }
  return undefined;
}

function pickPrimaryEntityNode(
  ir: Automation.FlowIR,
  profile: AutomationCockpit.DryRunProfile,
): { node: NodeProf; keyCol: NodeCol } {
  const profiles = ir.nodes
    .map((n) => profile.nodes[n.id])
    .filter((p): p is NodeProf => Boolean(p && p.columns.length > 0));

  if (!profiles.length) {
    throw new Error("Cannot compile CockpitBlueprint for flow with zero profiled nodes.");
  }

  // Domain-specific preference for richest entity granularity:
  if (profile.detectedDomainHint === "airspace_geo") {
    // Prefer derive/filter node that still has per-aircraft geo + velocity columns
    const geoRich = profiles
      .filter(
        (p) =>
          p.columns.some((c) => c.semanticRole === "geo_lat") &&
          p.columns.some((c) => c.semanticRole === "geo_lon"),
      )
      .sort((a, b) => b.columns.length - a.columns.length)[0];
    if (geoRich) {
      const keyCol =
        findColByRole(geoRich, ["entity_id"]) ??
        findColByName(geoRich, ["icao24", "callsign", "entityKey"]) ??
        geoRich.columns[0]!;
      return { node: geoRich, keyCol };
    }
  }

  if (profile.detectedDomainHint === "social_sentiment") {
    const hasVaryingNum = (p: NodeProf) => {
      const irN = ir.nodes.find((n) => n.id === p.nodeId);
      const top = rankNumericColumns(p, irN, ir)[0];
      return Boolean(top && !isConstantNumeric(top));
    };
    // Prefer rule_eval or group_agg keyed by topic that ACTUALLY has non-constant numeric metrics!
    const topicRule =
      profiles.find(
        (p) =>
          p.kind === "rule_eval" &&
          p.columns.some((c) => c.semanticRole === "topic_tag") &&
          p.outRows > 0 &&
          hasVaryingNum(p),
      ) ??
      profiles.find(
        (p) =>
          p.kind === "group_agg" &&
          p.columns.some((c) => c.semanticRole === "topic_tag") &&
          p.outRows > 0 &&
          hasVaryingNum(p),
      ) ??
      profiles.find(
        (p) =>
          (p.kind === "derive" || p.kind === "filter" || p.kind === "source_http") &&
          p.columns.some((c) => c.semanticRole === "topic_tag") &&
          p.outRows > 0 &&
          hasVaryingNum(p),
      ) ??
      profiles.find(
        (p) =>
          (p.kind === "rule_eval" || p.kind === "group_agg") &&
          p.columns.some((c) => c.semanticRole === "topic_tag"),
      );
    if (topicRule) {
      const keyCol = findColByRole(topicRule, ["topic_tag", "entity_id"]) ?? topicRule.columns[0]!;
      return { node: topicRule, keyCol };
    }
  }

  if (profile.detectedDomainHint === "risk_timeseries") {
    // Prefer first rule_eval node that retains entity_id + score + baseline/metric
    const riskRule = profiles.find(
      (p) =>
        p.kind === "rule_eval" &&
        p.columns.some((c) => c.semanticRole === "entity_id") &&
        p.outRows > 0,
    );
    if (riskRule) {
      const keyCol = findColByRole(riskRule, ["entity_id"]) ?? riskRule.columns[0]!;
      return { node: riskRule, keyCol };
    }
    const deriveRisk = profiles.find(
      (p) =>
        p.kind === "derive" &&
        p.columns.some((c) => c.semanticRole === "entity_id") &&
        p.outRows > 0,
    );
    if (deriveRisk) {
      const keyCol = findColByRole(deriveRisk, ["entity_id"]) ?? deriveRisk.columns[0]!;
      return { node: deriveRisk, keyCol };
    }
  }

  // Generic fallback: prefer downstream derive/rule/filter/source with entity_id & non-zero rows
  const ranked = [...profiles].sort((a, b) => {
    const scoreOf = (p: NodeProf) => {
      let s = 0;
      if (p.outRows > 0) s += 10;
      if (p.columns.some((c) => c.semanticRole === "entity_id")) s += 8;
      if (p.kind === "rule_eval") s += 5;
      if (p.kind === "derive") s += 4;
      if (p.kind === "group_agg" || p.kind === "window_agg") s += 3;
      s += Math.min(4, p.columns.length / 4);
      return s;
    };
    return scoreOf(b) - scoreOf(a);
  });
  const best = ranked[0]!;
  const keyCol =
    findColByRole(best, ["entity_id", "topic_tag"]) ??
    (profile.entityKeyField ? findColByName(best, [profile.entityKeyField]) : undefined) ??
    best.columns[0]!;
  return { node: best, keyCol };
}

function ruleScoreFieldsOf(ir?: Automation.FlowIR): Set<string> {
  const out = new Set<string>();
  if (!ir) return out;
  for (const n of ir.nodes) {
    if (n.kind === "rule_eval" && "col" in n.config.score) {
      out.add(n.config.score.col);
    }
  }
  return out;
}

function isConstantNumeric(col: NodeCol): boolean {
  if (col.stats.distinctCount <= 1) return true;
  if (col.stats.min !== null && col.stats.max !== null && col.stats.max === col.stats.min) {
    return true;
  }
  return false;
}

function rankNumericColumns(
  prof: NodeProf,
  irNode?: Automation.NodeSpec,
  ir?: Automation.FlowIR,
): NodeCol[] {
  const ruleFields = ruleScoreFieldsOf(ir);
  const numericCols = prof.columns.filter(
    (c) => (c.dtype === "float" || c.dtype === "int") && c.fieldId !== "revision",
  );
  const weightOf = (col: NodeCol): number => {
    let w = 0;
    const lower = col.fieldId.toLowerCase();
    const constant = isConstantNumeric(col);
    if (!constant) w += 65;
    else w -= 75;
    if (ruleFields.has(col.fieldId)) w += 90;
    if (col.fieldId === "score" && prof.kind === "rule_eval") w += 70;
    if (irNode?.inspect && col.fieldId === irNode.inspect) w += 35;
    if (col.semanticRole === "anomaly_score") w += 26;
    else if (col.semanticRole === "deviation") w += 24;
    else if (col.semanticRole === "velocity") w += 20;
    else if (col.semanticRole === "metric") w += 15;
    else if (col.semanticRole === "altitude") w += 12;
    else if (col.semanticRole === "baseline") w += 8;

    if (
      /heat|score|polar|crisis|temp|delay|latency|wait|hit|rask|rate|delta|dev|index|ratio|humid|duration|queue|depth|water/.test(
        lower,
      )
    ) {
      w += 24;
    }
    if (col.stats.distinctCount >= 3) w += 18;
    if (col.unit) w += 12;
    const isBinaryIndicator =
      /^(is|has)[a-z_]/.test(lower) ||
      lower.endsWith("flag") ||
      lower.endsWith("ok") ||
      (col.stats.distinctCount <= 2 &&
        col.stats.min !== null &&
        col.stats.max !== null &&
        col.stats.min >= 0 &&
        col.stats.max <= 1);
    if (isBinaryIndicator) {
      w -= 45;
    }
    if (/^(rowcount|count|signalcount|sourcespread)$/.test(lower) || lower.endsWith("count")) {
      w -= 35;
    }
    return w;
  };
  return [...numericCols].sort((a, b) => weightOf(b) - weightOf(a));
}

function pickBestNumericCol(
  prof: NodeProf,
  irNode?: Automation.NodeSpec,
  ir?: Automation.FlowIR,
): NodeCol | undefined {
  return rankNumericColumns(prof, irNode, ir)[0];
}

function pickBestXrayCol(
  prof: NodeProf,
  irNode?: Automation.NodeSpec,
  ir?: Automation.FlowIR,
): NodeCol {
  if (prof.kind === "rule_eval") {
    const score = findColByName(prof, ["score", "deviation", "rule_state"]);
    if (score && !isConstantNumeric(score)) return score;
  }
  if (prof.kind === "lookup_baseline") {
    const base = findColByRole(prof, ["baseline"]);
    if (base) return base;
  }
  const num = pickBestNumericCol(prof, irNode, ir);
  if (num) return num;
  return (
    findColByRole(prof, ["status_enum", "topic_tag", "entity_id", "raw_evidence"]) ??
    prof.columns[0]!
  );
}

function labelForField(fieldId: string): string {
  const dict: Record<string, string> = {
    icao24: "ICAO24",
    callsign: "呼号",
    originCountry: "注册国",
    velocity: "地速",
    speedKmh: "速度",
    geoAltitude: "高度",
    altitudeKm: "高度(km)",
    verticalRate: "升降率",
    descentRateMps: "下降率",
    trueTrack: "航向",
    rapidDescent: "急降",
    topic: "主题",
    platform: "平台",
    fusionHeat: "势能热度",
    crisisIndex: "极化危机",
    sourceSpread: "多源覆盖",
    totalViews: "声量/播放",
    heatScore: "热度分",
    controversyScore: "争议度",
    normHeat: "归一热度",
    polarIndex: "极化指数",
    maxHeat: "峰值热度",
    maxPolar: "峰值极化",
    postCount: "热度帖数",
    uniqueUrls: "独立信源",
    meanValue: "均值评分",
    source: "来源",
    title: "标题",
    entityKey: "实体",
    route: "航线",
    flightNo: "航班号",
    value: "实测值",
    depart_delay_min: "实测延误",
    baseline_delay_min: "28日基线",
    delay_score: "偏离分",
    net_rask_cny: "收益RASK",
    baseline_net_rask: "收益基线",
    revenue_score: "收益偏离",
    score: "规则评分",
    deviation: "超限偏离",
    rule_state: "告警态",
    hit: "触发",
  };
  return dict[fieldId] ?? fieldId;
}

function buildEntityTable(
  ir: Automation.FlowIR,
  profile: AutomationCockpit.DryRunProfile,
  primaryNode: NodeProf,
  keyCol: NodeCol,
): AutomationCockpit.EntityTableSpec {
  const irNode = ir.nodes.find((n) => n.id === primaryNode.nodeId);
  const labelCol =
    findColByName(primaryNode, ["callsign", "flightNo", "label", "name", "topic", "title", "route"]) ??
    keyCol;

  const excludedEntityFields = new Set<string>([labelCol.fieldId, keyCol.fieldId]);
  if (labelCol.fieldId === "topic" || keyCol.fieldId === "topic") excludedEntityFields.add("title");
  if (labelCol.fieldId === "title" || keyCol.fieldId === "title") excludedEntityFields.add("topic");

  const candidateCols: NodeCol[] = [];
  const addCol = (col: NodeCol | undefined, allowLabelDup = false) => {
    if (!col) return;
    if (!allowLabelDup && excludedEntityFields.has(col.fieldId)) return;
    if (candidateCols.some((c) => c.fieldId === col.fieldId)) return;
    candidateCols.push(col);
  };

  const rankedNums = rankNumericColumns(primaryNode, irNode, ir);

  if (profile.detectedDomainHint === "airspace_geo") {
    addCol(findColByName(primaryNode, ["originCountry"]));
    addCol(findColByName(primaryNode, ["altitudeKm", "geoAltitude"]));
    addCol(findColByName(primaryNode, ["speedKmh", "velocity"]));
    addCol(findColByName(primaryNode, ["descentRateMps", "verticalRate"]));
    addCol(findColByName(primaryNode, ["trueTrack"]));
  } else if (profile.detectedDomainHint === "social_sentiment") {
    addCol(findColByName(primaryNode, ["platform", "source"]));
    for (const col of rankedNums.slice(0, 3)) addCol(col);
    addCol(findColByName(primaryNode, ["rule_state"]));
  } else if (profile.detectedDomainHint === "risk_timeseries") {
    addCol(findColByName(primaryNode, ["route", "sublabel", "region"]));
    addCol(findColByName(primaryNode, ["depart_delay_min", "value"]));
    addCol(findColByName(primaryNode, ["baseline_delay_min", "baseline_net_rask"]));
    for (const col of rankedNums.slice(0, 2)) addCol(col);
    addCol(findColByName(primaryNode, ["rule_state"]));
  } else {
    addCol(findColByName(primaryNode, ["sublabel", "region", "zone", "platform"]));
    for (const col of rankedNums.slice(0, 3)) addCol(col);
    addCol(findColByName(primaryNode, ["rule_state"]));
    for (const col of primaryNode.columns) {
      if (candidateCols.length >= 5) break;
      if (
        col.fieldId !== "rawEvidence" &&
        col.fieldId !== "raw_evidence" &&
        col.fieldId !== "availableAt" &&
        col.fieldId !== "sourceKey"
      ) {
        addCol(col);
      }
    }
  }

  if (candidateCols.length === 0) addCol(keyCol, true);

  const columns: AutomationCockpit.EntityTableColumn[] = candidateCols.slice(0, 6).map((col) => ({
    id: col.fieldId,
    label: labelForField(col.fieldId),
    binding: {
      kind: "entity_col",
      nodeId: primaryNode.nodeId,
      field: col.fieldId,
      ...(col.unit ? { format: col.unit } : {}),
    },
    align: col.dtype === "float" || col.dtype === "int" ? "right" : "left",
  }));

  const bestNumCol = rankedNums[0];
  const severityCol =
    (bestNumCol && !isConstantNumeric(bestNumCol) ? bestNumCol : undefined) ??
    findColByName(primaryNode, [
      "fusionHeat",
      "score",
      "descentRateMps",
      "delay_score",
      "revenue_score",
      "postCount",
      "deviation",
    ]) ??
    bestNumCol ??
    keyCol;

  const sortCol =
    columns.find((c) => c.id === severityCol.fieldId) ??
    columns.find((c) => c.align === "right") ??
    columns[0]!;

  const tableTitle =
    profile.detectedDomainHint === "airspace_geo"
      ? "实时目标清单"
      : profile.detectedDomainHint === "social_sentiment"
        ? "活跃主题榜单"
        : profile.detectedDomainHint === "risk_timeseries"
          ? "监测实体矩阵"
          : "实体态势表";

  return {
    title: tableTitle,
    entityKeyBinding: {
      kind: "entity_col",
      nodeId: primaryNode.nodeId,
      field: keyCol.fieldId,
    },
    labelField: labelCol.fieldId,
    columns,
    severityBinding: {
      kind: "entity_col",
      nodeId: primaryNode.nodeId,
      field: severityCol.fieldId,
      ...(severityCol.unit ? { format: severityCol.unit } : {}),
    },
    defaultSort: {
      columnId: sortCol.id,
      direction: "desc",
    },
  };
}

function buildNodeBindings(
  ir: Automation.FlowIR,
  profile: AutomationCockpit.DryRunProfile,
): Record<string, AutomationCockpit.NodeBindingSpec> {
  const out: Record<string, AutomationCockpit.NodeBindingSpec> = {};
  const firstOutgoingEdgeByNode = new Map<string, Automation.Edge>();
  for (const edge of ir.edges) {
    if (edge.port === "out" && !firstOutgoingEdgeByNode.has(edge.from)) {
      firstOutgoingEdgeByNode.set(edge.from, edge);
    }
  }

  for (const node of ir.nodes) {
    const prof = profile.nodes[node.id];
    if (!prof || prof.columns.length === 0) continue;

    const xrayCol = pickBestXrayCol(prof, node, ir);
    const numCol = pickBestNumericCol(prof, node, ir);

    let attention: AutomationCockpit.AttentionTier = "flow";
    if (node.kind === "rule_eval") attention = "critical";
    else if (node.kind === "derive" || node.kind === "group_agg" || node.kind === "window_agg") {
      attention = "hero";
    } else if (node.kind === "lookup_baseline") attention = "reference";
    else if (node.kind === "alert_sink") attention = "critical";

    let heroMetric: AutomationCockpit.BindingExpr;
    if (node.kind === "rule_eval") {
      heroMetric = { kind: "node_metric", nodeId: node.id, metric: "breach_count" };
    } else if (node.kind === "filter") {
      heroMetric = { kind: "node_metric", nodeId: node.id, metric: "drop_rate" };
    } else if (numCol && (node.kind === "derive" || node.kind === "group_agg" || node.kind === "window_agg" || node.kind === "lookup_baseline")) {
      heroMetric = { kind: "node_metric", nodeId: node.id, metric: "p95", field: numCol.fieldId };
    } else {
      heroMetric = { kind: "node_metric", nodeId: node.id, metric: "out_rows" };
    }

    const outEdge = firstOutgoingEdgeByNode.get(node.id);
    const capsuleBinding: AutomationCockpit.BindingExpr | undefined = outEdge
      ? {
          kind: "edge_payload",
          edgeId: outEdge.id,
          field: xrayCol.fieldId,
          label: labelForField(xrayCol.fieldId),
        }
      : undefined;

    out[node.id] = {
      attention,
      heroMetric,
      xrayBinding: {
        kind: "entity_col",
        nodeId: node.id,
        field: xrayCol.fieldId,
        ...(xrayCol.unit ? { format: xrayCol.unit } : {}),
      },
      ...(capsuleBinding ? { capsuleBinding } : {}),
    };
  }

  return out;
}

function buildCenterpiece(
  ir: Automation.FlowIR,
  profile: AutomationCockpit.DryRunProfile,
  primaryNode: NodeProf,
  keyCol: NodeCol,
  kind: AutomationCockpit.CenterpieceKind,
  aspectRatio: "square" | "wide",
): AutomationCockpit.CenterpieceSpec {
  const irNode = ir.nodes.find((n) => n.id === primaryNode.nodeId);

  if (kind === "POLAR_RADAR") {
    const bindings: Record<string, AutomationCockpit.BindingExpr> = {
      entity: { kind: "entity_col", nodeId: primaryNode.nodeId, field: keyCol.fieldId },
    };
    const labelCol = findColByName(primaryNode, ["callsign", "flightNo", "entityKey"]) ?? keyCol;
    bindings.label = { kind: "entity_col", nodeId: primaryNode.nodeId, field: labelCol.fieldId };

    const latCol = findColByRole(primaryNode, ["geo_lat"]);
    const lonCol = findColByRole(primaryNode, ["geo_lon"]);
    const altCol = findColByRole(primaryNode, ["altitude"]);
    const velCol = findColByName(primaryNode, ["velocity", "speedKmh"]) ?? findColByRole(primaryNode, ["velocity"]);
    const hdgCol = findColByRole(primaryNode, ["heading"]);
    const anomCol =
      findColByName(primaryNode, ["descentRateMps", "verticalRate", "rapidDescent", "score"]) ??
      findColByRole(primaryNode, ["anomaly_score"]);

    if (latCol) bindings.lat = { kind: "entity_col", nodeId: primaryNode.nodeId, field: latCol.fieldId };
    if (lonCol) bindings.lon = { kind: "entity_col", nodeId: primaryNode.nodeId, field: lonCol.fieldId };
    if (altCol) {
      bindings.altitude = {
        kind: "entity_col",
        nodeId: primaryNode.nodeId,
        field: altCol.fieldId,
        ...(altCol.unit ? { format: altCol.unit } : {}),
      };
    }
    if (velCol) {
      bindings.velocity = {
        kind: "entity_col",
        nodeId: primaryNode.nodeId,
        field: velCol.fieldId,
        ...(velCol.unit ? { format: velCol.unit } : {}),
      };
    }
    if (hdgCol) bindings.heading = { kind: "entity_col", nodeId: primaryNode.nodeId, field: hdgCol.fieldId };
    if (anomCol) bindings.anomaly = { kind: "entity_col", nodeId: primaryNode.nodeId, field: anomCol.fieldId };

    return {
      kind,
      aspectRatio,
      title: "空域极坐标雷达态势",
      subtitle: "实时航迹方位 · 速度矢量 · 急降告警锁定",
      bindings,
    };
  }

  if (kind === "FORCE_CONSTELLATION") {
    const bindings: Record<string, AutomationCockpit.BindingExpr> = {
      topic: { kind: "entity_col", nodeId: primaryNode.nodeId, field: keyCol.fieldId },
    };
    const scoreCol =
      findColByName(primaryNode, ["score", "postCount", "meanValue", "value"]) ??
      pickBestNumericCol(primaryNode, irNode) ??
      keyCol;
    bindings.score = { kind: "entity_col", nodeId: primaryNode.nodeId, field: scoreCol.fieldId };

    const countCol = findColByName(primaryNode, ["postCount", "uniqueUrls"]);
    if (countCol) {
      bindings.count = { kind: "entity_col", nodeId: primaryNode.nodeId, field: countCol.fieldId };
    }

    // Bind source platform & title from upstream source/clean nodes if available
    const sourceNode = ir.nodes
      .map((n) => profile.nodes[n.id])
      .find(
        (p): p is NodeProf =>
          Boolean(
            p &&
              p.columns.some((c) => c.semanticRole === "source_platform") &&
              p.columns.some((c) => c.semanticRole === "topic_tag"),
          ),
      );
    if (sourceNode) {
      const platCol = findColByRole(sourceNode, ["source_platform"]);
      const titleCol = findColByName(sourceNode, ["title", "raw_evidence"]);
      if (platCol) {
        bindings.platform = { kind: "entity_col", nodeId: sourceNode.nodeId, field: platCol.fieldId };
      }
      if (titleCol) {
        bindings.detail = { kind: "entity_col", nodeId: sourceNode.nodeId, field: titleCol.fieldId };
      }
    }

    return {
      kind,
      aspectRatio,
      title: "主题情报星群力场",
      subtitle: "多平台信源聚合 · 热度权重 · 焦点联动冲击波",
      bindings,
    };
  }

  // MULTI_AXIS_TELEMETRY_SCOPE
  const bindings: Record<string, AutomationCockpit.BindingExpr> = {
    entity: { kind: "entity_col", nodeId: primaryNode.nodeId, field: keyCol.fieldId },
  };
  const scoreCol =
    findColByName(primaryNode, ["score", "delay_score", "revenue_score", "deviation"]) ??
    pickBestNumericCol(primaryNode, irNode) ??
    keyCol;
  bindings.score = {
    kind: "entity_col",
    nodeId: primaryNode.nodeId,
    field: scoreCol.fieldId,
    ...(scoreCol.unit ? { format: scoreCol.unit } : {}),
  };
  const metricCol = findColByName(primaryNode, ["depart_delay_min", "value", "net_rask_cny"]);
  if (metricCol) {
    bindings.metric = {
      kind: "entity_col",
      nodeId: primaryNode.nodeId,
      field: metricCol.fieldId,
      ...(metricCol.unit ? { format: metricCol.unit } : {}),
    };
  }
  const baseCol = findColByRole(primaryNode, ["baseline"]);
  if (baseCol) {
    bindings.baseline = {
      kind: "entity_col",
      nodeId: primaryNode.nodeId,
      field: baseCol.fieldId,
      ...(baseCol.unit ? { format: baseCol.unit } : {}),
    };
  }
  const statusCol = findColByName(primaryNode, ["rule_state", "hit"]);
  if (statusCol) {
    bindings.status = { kind: "entity_col", nodeId: primaryNode.nodeId, field: statusCol.fieldId };
  }

  return {
    kind,
    aspectRatio,
    title: "多维遥测态势示波器",
    subtitle: "基线偏离 · 规则阈限 · 实体健康剖面",
    bindings,
  };
}

function pickBestVaryingMetricAcrossFlow(
  ir: Automation.FlowIR,
  profile: AutomationCockpit.DryRunProfile,
  primaryNode: NodeProf,
  primaryKeyCol: NodeCol,
): { node: NodeProf; keyCol: NodeCol; metricCol: NodeCol; ranked: NodeCol[] } {
  const irPrimary = ir.nodes.find((n) => n.id === primaryNode.nodeId);
  const primaryRanked = rankNumericColumns(primaryNode, irPrimary, ir);
  if (primaryRanked[0] && !isConstantNumeric(primaryRanked[0])) {
    return {
      node: primaryNode,
      keyCol: primaryKeyCol,
      metricCol: primaryRanked[0],
      ranked: primaryRanked,
    };
  }
  // Search ALL profiled nodes (preferring derive -> group_agg -> rule_eval -> filter -> source) for a real non-constant numeric column!
  const kindOrder: Record<string, number> = {
    rule_eval: 5,
    group_agg: 4,
    derive: 3,
    filter: 2,
    source_http: 1,
    source_table: 1,
  };
  const candidates = ir.nodes
    .map((n) => ({ irNode: n, prof: profile.nodes[n.id] }))
    .filter((x): x is { irNode: Automation.NodeSpec; prof: NodeProf } =>
      Boolean(x.prof && x.prof.outRows > 0),
    )
    .sort((a, b) => (kindOrder[b.prof.kind] ?? 0) - (kindOrder[a.prof.kind] ?? 0));

  for (const { irNode, prof } of candidates) {
    const ranked = rankNumericColumns(prof, irNode, ir);
    if (ranked[0] && !isConstantNumeric(ranked[0])) {
      const kc =
        findColByName(prof, [primaryKeyCol.fieldId]) ??
        findColByRole(prof, ["topic_tag", "entity_id"]) ??
        prof.columns[0]!;
      return { node: prof, keyCol: kc, metricCol: ranked[0], ranked };
    }
  }
  return {
    node: primaryNode,
    keyCol: primaryKeyCol,
    metricCol: primaryRanked[0] ?? primaryKeyCol,
    ranked: primaryRanked,
  };
}

function buildDockSlots(
  ir: Automation.FlowIR,
  profile: AutomationCockpit.DryRunProfile,
  primaryNode: NodeProf,
  keyCol: NodeCol,
): [
  AutomationCockpit.DockSlotSpec,
  AutomationCockpit.DockSlotSpec,
  AutomationCockpit.DockSlotSpec,
  AutomationCockpit.DockSlotSpec,
] {
  const chosen = pickBestVaryingMetricAcrossFlow(ir, profile, primaryNode, keyCol);
  const dockNode = chosen.node;
  const dockKeyCol = chosen.keyCol;
  const rankedNums = chosen.ranked;
  const numCol = chosen.metricCol;

  const timeCol =
    findColByRole(dockNode, ["event_time"]) ??
    findColByName(dockNode, ["eventTime", "positionTime", "end"]) ??
    dockNode.columns[0]!;
  const baselineCol = findColByRole(dockNode, ["baseline"]);
  const labelCol =
    findColByName(dockNode, ["callsign", "flightNo", "label", "name", "topic", "route"]) ??
    dockKeyCol;

  const ruleNode =
    ir.nodes
      .map((n) => profile.nodes[n.id])
      .find((p): p is NodeProf => Boolean(p && p.kind === "rule_eval" && p.columns.length > 0)) ??
    dockNode;
  const ruleCol =
    findColByName(ruleNode, ["score", "rule_state", "hit"]) ?? ruleNode.columns[0]!;

  // Slot 1: SPARK_BAND_SERIES
  const sparkSlot: AutomationCockpit.DockSlotSpec = {
    slotId: "dock-spark",
    kind: "SPARK_BAND_SERIES",
    title: `${labelForField(numCol.fieldId)} 时序包络`,
    subtitle: baselineCol ? `对照 ${labelForField(baselineCol.fieldId)}` : "实时序列轨迹",
    bindings: {
      series: {
        kind: "series_col",
        nodeId: dockNode.nodeId,
        xField: timeCol.fieldId,
        yField: numCol.fieldId,
        ...(baselineCol ? { baselineField: baselineCol.fieldId } : {}),
        groupBy: dockKeyCol.fieldId,
      },
    },
  };

  // Slot 2: RANKED_DEVIATION_BAR
  const rankedSlot: AutomationCockpit.DockSlotSpec = {
    slotId: "dock-ranked",
    kind: "RANKED_DEVIATION_BAR",
    title: `${labelForField(numCol.fieldId)} 偏离排行`,
    subtitle: "按相对基线/均值偏离排序",
    bindings: {
      entity: { kind: "entity_col", nodeId: dockNode.nodeId, field: dockKeyCol.fieldId },
      label: { kind: "entity_col", nodeId: dockNode.nodeId, field: labelCol.fieldId },
      value: {
        kind: "entity_col",
        nodeId: dockNode.nodeId,
        field: numCol.fieldId,
        ...(numCol.unit ? { format: numCol.unit } : {}),
      },
      ...(baselineCol
        ? {
            baseline: {
              kind: "entity_col",
              nodeId: dockNode.nodeId,
              field: baselineCol.fieldId,
              ...(baselineCol.unit ? { format: baselineCol.unit } : {}),
            },
          }
        : {}),
    },
  };

  // Slot 3: DISTRIBUTION_HISTO_HEAT
  const nonConstNamedDist = findColByName(dockNode, [
    "velocity",
    "depart_delay_min",
    "fusionHeat",
    "crisisIndex",
    "postCount",
    "score",
    "value",
  ]);
  const distCol =
    (nonConstNamedDist && !isConstantNumeric(nonConstNamedDist) ? nonConstNamedDist : undefined) ??
    rankedNums.find((c) => c.fieldId !== numCol.fieldId && !isConstantNumeric(c)) ??
    numCol;
  const distSlot: AutomationCockpit.DockSlotSpec = {
    slotId: "dock-dist",
    kind: "DISTRIBUTION_HISTO_HEAT",
    title: `${labelForField(distCol.fieldId)} 分布热谱`,
    subtitle: "P50 / P95 分位与实体落点",
    bindings: {
      metric: {
        kind: "entity_col",
        nodeId: dockNode.nodeId,
        field: distCol.fieldId,
        ...(distCol.unit ? { format: distCol.unit } : {}),
      },
      entity: { kind: "entity_col", nodeId: dockNode.nodeId, field: dockKeyCol.fieldId },
    },
  };

  // Slot 4: EVENT_LOG_WATERFALL
  const eventsSlot: AutomationCockpit.DockSlotSpec = {
    slotId: "dock-events",
    kind: "EVENT_LOG_WATERFALL",
    title: "流式事件与规则触发瀑布",
    subtitle: "最新触发 · 哨兵诊断 · 关键跃迁",
    bindings: {
      ruleMetric: { kind: "node_metric", nodeId: ruleNode.nodeId, metric: "breach_count" },
      signal: { kind: "entity_col", nodeId: ruleNode.nodeId, field: ruleCol.fieldId },
    },
  };

  return [sparkSlot, rankedSlot, distSlot, eventsSlot];
}

function buildAlertRouting(
  ir: Automation.FlowIR,
  profile: AutomationCockpit.DryRunProfile,
): AutomationCockpit.AlertRoutingSpec {
  const ruleNodes = ir.nodes.filter(
    (n): n is Extract<Automation.NodeSpec, { kind: "rule_eval" }> =>
      n.kind === "rule_eval" && Boolean(profile.nodes[n.id]),
  );

  const streamRuleNodeIds = ruleNodes.map((n) => n.id);
  const firstRule = ruleNodes[0];
  let emergencyThreshold: AutomationCockpit.EmergencyThreshold | undefined;
  if (firstRule) {
    const prof = profile.nodes[firstRule.id]!;
    const scoreField = prof.columns.find((c) => c.fieldId === "score")
      ? "score"
      : prof.columns[0]?.fieldId;
    if (scoreField) {
      emergencyThreshold = {
        nodeId: firstRule.id,
        field: scoreField,
        op: firstRule.config.direction === "high" ? "gt" : "lt",
        value: firstRule.config.threshold,
        headline: `${firstRule.title} 越界告警`,
      };
    }
  }

  return {
    streamRuleNodeIds,
    ...(emergencyThreshold ? { emergencyThreshold } : {}),
  };
}

export function isEvalArenaFlow(ir: Automation.FlowIR): boolean {
  return ir.nodes.some(
    (n) =>
      n.id === "evalSuiteSource" ||
      (n.kind === "source_table" && n.config.dataset === "eval_arena_cases"),
  );
}

export function isCacheAuditMeshFlow(ir: Automation.FlowIR): boolean {
  return ir.nodes.some(
    (n) =>
      n.id === "deviceGateway" ||
      (n.kind === "source_table" && n.config.dataset === "haibo_cache_mesh"),
  );
}

const LANE_SUBSYSTEM_TITLES: Record<string, string> = {
  ingest: "接入采集",
  clean: "清洗分流",
  analyze: "特征研判",
  aggregate: "聚合归因",
  alert: "规则告警",
};

/**
 * Deterministically partitions ANY FlowIR with >= 6 nodes into 3–6 semantic subsystems
 * for pure-frontend Hierarchical Semantic Zoom (L0 Macro <-> L1 Focus <-> L2 Micro).
 */
export function buildBlueprintSubsystems(
  ir: Automation.FlowIR,
  _profile: AutomationCockpit.DryRunProfile,
): AutomationCockpit.BlueprintSubsystem[] | undefined {
  if (ir.nodes.length < 6) return undefined;

  const nodeIdSet = new Set(ir.nodes.map((n) => n.id));
  const tapsByNode = new Map<string, string[]>();
  for (const tap of ir.taps) {
    const list = tapsByNode.get(tap.nodeId) ?? [];
    list.push(tap.id);
    tapsByNode.set(tap.nodeId, list);
  }
  const collectTaps = (ids: string[]): string[] => {
    const out: string[] = [];
    for (const id of ids) {
      for (const tid of tapsByNode.get(id) ?? []) out.push(tid);
    }
    return out;
  };

  // Exact 6-subsystem semantic blueprint for the 34-node Cache Audit Mesh benchmark
  if (isCacheAuditMeshFlow(ir)) {
    const meshGroups: Array<{
      id: string;
      code: string;
      title: string;
      description: string;
      nodeIds: string[];
    }> = [
      {
        id: "sub-ingress",
        code: "S01",
        title: "多端接入与安全隔离",
        description: "微信H5/扫码/Web多端接入、私有NO_CACHE闸门与问法归一",
        nodeIds: [
          "deviceGateway",
          "privateSafetyGate",
          "sessionIsolate",
          "sseWaitStart",
          "queryNormalize",
        ],
      },
      {
        id: "sub-cache",
        code: "S02",
        title: "Redis 分层公共缓存",
        description: "知识库版本命名空间、L1精确/L2同义命中与30ms秒回",
        nodeIds: [
          "kbNamespaceBind",
          "redisL1Lookup",
          "redisL2Synonym",
          "cacheFastReply",
          "cacheHitStats",
        ],
      },
      {
        id: "sub-queue",
        code: "S03",
        title: "老化排队与并发合并",
        description: "Singleflight并发合并、P2队列、0.5s老化巡视与>=4s提权P0",
        nodeIds: [
          "missQueueEntry",
          "singleflightMerge",
          "priorityP2Queue",
          "agingPatrol",
          "p0Escalation",
        ],
      },
      {
        id: "sub-vllm",
        code: "S04",
        title: "vLLM 推理与工具链",
        description: "GPU推理派发、知识库/地图只读工具、流式生成与UNCONSUMED落池",
        nodeIds: [
          "vllmSlotAssign",
          "kbMapToolCall",
          "vllmStreamInfer",
          "replyDesensitize",
          "intakeAsyncPool",
        ],
      },
      {
        id: "sub-inspect",
        code: "S05",
        title: "04 巡检聚类与消费",
        description: "三条件水位触发、SCANNING认领、AI语义聚类核验与CONSUMED确认",
        nodeIds: [
          "waterlineTrigger",
          "batchClaimScan",
          "aiSemanticCluster",
          "kbOriginVerify",
          "consumeAckDone",
        ],
      },
      {
        id: "sub-govern",
        code: "S06",
        title: "治理回写与版本闭环",
        description: "建议单收益排序、04人工批准、Redis回写与红线告警闭环",
        nodeIds: [
          "proposalRanker",
          "opsApprovalGate",
          "redisWriteback",
          "agingHotAlertRule",
          "governAlertSink",
        ],
      },
    ];
    const assigned = new Set<string>();
    const result: AutomationCockpit.BlueprintSubsystem[] = [];
    meshGroups.forEach((g, idx) => {
      const present = g.nodeIds.filter((id) => nodeIdSet.has(id));
      if (!present.length) return;
      present.forEach((id) => assigned.add(id));
      const taps = collectTaps(present);
      result.push({
        id: g.id,
        code: g.code,
        title: g.title,
        description: g.description,
        order: idx + 1,
        nodeIds: present,
        ...(taps.length ? { tapIds: taps } : {}),
      });
    });
    // Include any user-added extra nodes cleanly into the last subsystem so every node belongs to a subsystem
    const leftover = ir.nodes.map((n) => n.id).filter((id) => !assigned.has(id));
    if (leftover.length && result.length > 0) {
      const last = result[result.length - 1]!;
      last.nodeIds = [...last.nodeIds, ...leftover];
      const extraTaps = collectTaps(leftover);
      if (extraTaps.length) {
        last.tapIds = [...new Set([...(last.tapIds ?? []), ...extraTaps])];
      }
    }
    return result.length ? result : undefined;
  }

  // Generic topological lane-based partitioning for EVERY FlowIR with >= 6 nodes
  let topoOrder: string[];
  try {
    topoOrder = compileForExecution(ir);
  } catch {
    topoOrder = ir.nodes.map((n) => n.id);
  }
  const nodeById = new Map(ir.nodes.map((n) => [n.id, n]));
  const orderedNodes = topoOrder
    .map((id) => nodeById.get(id))
    .filter((n): n is Automation.NodeSpec => Boolean(n));

  type RawBucket = { lane: string; title: string; nodeIds: string[] };
  const laneBuckets: RawBucket[] = [];
  for (const node of orderedNodes) {
    const lane = laneOf(node.kind);
    const last = laneBuckets[laneBuckets.length - 1];
    if (last && last.lane === lane) {
      last.nodeIds.push(node.id);
    } else {
      laneBuckets.push({
        lane,
        title: LANE_SUBSYSTEM_TITLES[lane] ?? "数据流水",
        nodeIds: [node.id],
      });
    }
  }

  // Split overly large single-lane buckets (e.g. long 8+ derive chain) into balanced <= 5-node subsystems
  const balanced: RawBucket[] = [];
  for (const b of laneBuckets) {
    if (b.nodeIds.length <= 6) {
      balanced.push(b);
      continue;
    }
    const chunkCount = Math.min(4, Math.ceil(b.nodeIds.length / 5));
    const chunkSize = Math.ceil(b.nodeIds.length / chunkCount);
    for (let c = 0; c < chunkCount; c += 1) {
      const slice = b.nodeIds.slice(c * chunkSize, (c + 1) * chunkSize);
      if (!slice.length) continue;
      balanced.push({
        lane: b.lane,
        title: `${b.title} · 段${c + 1}`,
        nodeIds: slice,
      });
    }
  }

  // Cap at 6 subsystems by merging smallest adjacent buckets if > 6
  while (balanced.length > 6) {
    let bestIdx = 0;
    let bestCombined = Number.POSITIVE_INFINITY;
    for (let i = 0; i < balanced.length - 1; i += 1) {
      const combined = balanced[i]!.nodeIds.length + balanced[i + 1]!.nodeIds.length;
      if (combined < bestCombined) {
        bestCombined = combined;
        bestIdx = i;
      }
    }
    const left = balanced[bestIdx]!;
    const right = balanced[bestIdx + 1]!;
    const mergedTitle =
      left.title === right.title ? left.title : `${left.title.split(" · ")[0]}与${right.title.split(" · ")[0]}`;
    balanced.splice(bestIdx, 2, {
      lane: left.lane,
      title: mergedTitle,
      nodeIds: [...left.nodeIds, ...right.nodeIds],
    });
  }

  // If fewer than 3 buckets on a >= 6 node flow, split the largest bucket so L0 Macro has 3-6 subsystems
  while (balanced.length < 3 && orderedNodes.length >= 6) {
    let maxIdx = 0;
    for (let i = 1; i < balanced.length; i += 1) {
      if (balanced[i]!.nodeIds.length > balanced[maxIdx]!.nodeIds.length) maxIdx = i;
    }
    const target = balanced[maxIdx]!;
    if (target.nodeIds.length < 3) break;
    const mid = Math.ceil(target.nodeIds.length / 2);
    balanced.splice(
      maxIdx,
      1,
      { lane: target.lane, title: `${target.title} · 上游`, nodeIds: target.nodeIds.slice(0, mid) },
      { lane: target.lane, title: `${target.title} · 下游`, nodeIds: target.nodeIds.slice(mid) },
    );
  }

  return balanced.map((b, idx) => {
    const code = `S${String(idx + 1).padStart(2, "0")}`;
    const taps = collectTaps(b.nodeIds);
    const firstTitle = nodeById.get(b.nodeIds[0]!)?.title ?? "";
    const lastTitle = nodeById.get(b.nodeIds[b.nodeIds.length - 1]!)?.title ?? "";
    return {
      id: `sub-${b.lane}-${idx + 1}`,
      code,
      title: b.title,
      description:
        firstTitle && lastTitle && firstTitle !== lastTitle
          ? `${firstTitle} → ${lastTitle}`
          : firstTitle || b.title,
      order: idx + 1,
      nodeIds: b.nodeIds,
      ...(taps.length ? { tapIds: taps } : {}),
    };
  });
}

export function compileCockpitBlueprint(input: {
  ir: Automation.FlowIR;
  profile: AutomationCockpit.DryRunProfile;
  options?: CompileBlueprintOptions;
}): AutomationCockpit.CockpitBlueprint {
  const { ir, profile, options } = input;
  const evalArena = isEvalArenaFlow(ir);
  const cacheMesh = isCacheAuditMeshFlow(ir);
  const defaults = cacheMesh
    ? {
        archetype: "wandering" as AutomationCockpit.ThemeArchetype,
        centerpieceKind: "MULTI_AXIS_TELEMETRY_SCOPE" as AutomationCockpit.CenterpieceKind,
        aspectRatio: "wide" as const,
        subtitle: "多设备推理 × Redis 分层缓存 × 04 巡检治理（34节点）",
      }
    : evalArena
      ? {
          archetype: "atc" as AutomationCockpit.ThemeArchetype,
          centerpieceKind: "MULTI_AXIS_TELEMETRY_SCOPE" as AutomationCockpit.CenterpieceKind,
          aspectRatio: "wide" as const,
          subtitle: "串行多模型评测竞技场 · PASS/FAIL 实时观测",
        }
      : domainDefaults(profile.detectedDomainHint);
  const archetype = options?.preferTheme ?? defaults.archetype;
  const themeDefaults = defaultThemeForArchetype(archetype);
  const polarity = options?.polarity ?? themeDefaults.polarity;
  const density =
    options?.density ?? (ir.nodes.length >= 12 ? "war_room" : themeDefaults.density);
  const motion = options?.motion ?? themeDefaults.motion;
  const accentMood = options?.accentMood;

  const resolvedPalette = derivePalette({
    archetype,
    polarity,
    ...(accentMood ? { accentMood } : {}),
  });

  const { node: primaryNode, keyCol } = pickPrimaryEntityNode(ir, profile);
  const entityTable = buildEntityTable(ir, profile, primaryNode, keyCol);
  const nodeBindings = buildNodeBindings(ir, profile);
  const centerpiece = buildCenterpiece(
    ir,
    profile,
    primaryNode,
    keyCol,
    defaults.centerpieceKind,
    defaults.aspectRatio,
  );
  const dockSlots = buildDockSlots(ir, profile, primaryNode, keyCol);
  const alertRouting = buildAlertRouting(ir, profile);
  const subsystems = buildBlueprintSubsystems(ir, profile);

  const blueprintId = `bp_${hashCanonical({
    cacheVersion: BLUEPRINT_CACHE_VERSION,
    flowDigest: profile.flowDigest,
    archetype,
    polarity,
    accentMood: accentMood ?? null,
    density,
    motion,
  }).slice(0, 24)}`;

  const candidate: AutomationCockpit.CockpitBlueprint = {
    schemaVersion: 1,
    blueprintId,
    flowDigest: profile.flowDigest,
    title: options?.title?.trim() || ir.nodes[0]?.title || "Operations Cockpit",
    subtitle: options?.subtitle?.trim() || defaults.subtitle,
    theme: {
      archetype,
      polarity,
      ...(accentMood ? { accentMood } : {}),
      density,
      motion,
      resolvedPalette,
    },
    entityTable,
    nodeBindings,
    centerpiece,
    dockSlots,
    alertRouting,
    ...(subsystems ? { subsystems } : {}),
  };

  return assertBlueprintClosed(candidate, profile, ir);
}

export function applyBlueprintPatch(input: {
  blueprint: AutomationCockpit.CockpitBlueprint;
  patch: AutomationCockpit.PatchBlueprintRequest;
  profile: AutomationCockpit.DryRunProfile;
  ir: Automation.FlowIR;
}): AutomationCockpit.CockpitBlueprint {
  const { blueprint, patch, profile, ir } = input;

  const nextArchetype = patch.theme?.archetype ?? blueprint.theme.archetype;
  const switchedArchetype =
    patch.theme?.archetype !== undefined && patch.theme.archetype !== blueprint.theme.archetype;
  const archDefaults = defaultThemeForArchetype(nextArchetype);

  const nextPolarity =
    patch.theme?.polarity ?? (switchedArchetype ? archDefaults.polarity : blueprint.theme.polarity);
  const nextDensity =
    patch.theme?.density ?? (switchedArchetype ? archDefaults.density : blueprint.theme.density);
  const nextMotion =
    patch.theme?.motion ?? (switchedArchetype ? archDefaults.motion : blueprint.theme.motion);
  const nextAccentMood =
    patch.theme?.accentMood === null
      ? undefined
      : patch.theme?.accentMood !== undefined
        ? patch.theme.accentMood
        : blueprint.theme.accentMood;

  const resolvedPalette = derivePalette({
    archetype: nextArchetype,
    polarity: nextPolarity,
    ...(nextAccentMood ? { accentMood: nextAccentMood } : {}),
  });

  const { node: primaryNode, keyCol } = pickPrimaryEntityNode(ir, profile);
  const canonicalDocks = buildDockSlots(ir, profile, primaryNode, keyCol);
  const canonicalDockByKind = new Map(canonicalDocks.map((s) => [s.kind, s]));

  const nextDockSlots = [...blueprint.dockSlots] as [
    AutomationCockpit.DockSlotSpec,
    AutomationCockpit.DockSlotSpec,
    AutomationCockpit.DockSlotSpec,
    AutomationCockpit.DockSlotSpec,
  ];
  if (patch.dockKinds && patch.dockKinds.length > 0) {
    patch.dockKinds.slice(0, 4).forEach((kind, idx) => {
      const prev = nextDockSlots[idx]!;
      const template = canonicalDockByKind.get(kind);
      nextDockSlots[idx] = {
        slotId: prev.slotId,
        kind,
        title: template?.title ?? prev.title,
        ...(template?.subtitle
          ? { subtitle: template.subtitle }
          : prev.subtitle
            ? { subtitle: prev.subtitle }
            : {}),
        bindings: template?.bindings ?? prev.bindings,
      };
    });
  }
  if (patch.dockSlots) {
    for (const slotPatch of patch.dockSlots) {
      const idx = nextDockSlots.findIndex((s) => s.slotId === slotPatch.slotId);
      if (idx >= 0) {
        const prev = nextDockSlots[idx]!;
        const kindChanged = slotPatch.kind !== prev.kind;
        const template = canonicalDockByKind.get(slotPatch.kind);
        nextDockSlots[idx] = {
          slotId: prev.slotId,
          kind: slotPatch.kind,
          title: slotPatch.title ?? (kindChanged ? template?.title ?? prev.title : prev.title),
          ...(slotPatch.subtitle !== undefined
            ? { subtitle: slotPatch.subtitle }
            : kindChanged && template?.subtitle
              ? { subtitle: template.subtitle }
              : prev.subtitle
                ? { subtitle: prev.subtitle }
                : {}),
          bindings:
            slotPatch.bindings ?? (kindChanged ? template?.bindings ?? prev.bindings : prev.bindings),
        };
      }
    }
  }

  const requestedCenterpieceKind =
    patch.centerpiece?.kind ?? patch.centerpieceKind ?? blueprint.centerpiece.kind;
  const centerpieceKindChanged = requestedCenterpieceKind !== blueprint.centerpiece.kind;
  const defaultAspectForKind: "square" | "wide" =
    requestedCenterpieceKind === "MULTI_AXIS_TELEMETRY_SCOPE" ? "wide" : "square";

  let nextCenterpiece: AutomationCockpit.CenterpieceSpec = blueprint.centerpiece;
  if (patch.centerpiece || patch.centerpieceKind) {
    const compiledForKind = centerpieceKindChanged
      ? buildCenterpiece(
          ir,
          profile,
          primaryNode,
          keyCol,
          requestedCenterpieceKind,
          patch.centerpiece?.aspectRatio ?? defaultAspectForKind,
        )
      : blueprint.centerpiece;
    nextCenterpiece = {
      kind: requestedCenterpieceKind,
      aspectRatio: patch.centerpiece?.aspectRatio ?? compiledForKind.aspectRatio,
      title: patch.centerpiece?.title ?? compiledForKind.title,
      ...(patch.centerpiece?.subtitle !== undefined
        ? { subtitle: patch.centerpiece.subtitle }
        : compiledForKind.subtitle
          ? { subtitle: compiledForKind.subtitle }
          : {}),
      bindings: patch.centerpiece?.bindings ?? compiledForKind.bindings,
    };
  }

  const updated: AutomationCockpit.CockpitBlueprint = {
    ...blueprint,
    title: patch.title ?? blueprint.title,
    subtitle: patch.subtitle ?? blueprint.subtitle,
    theme: {
      archetype: nextArchetype,
      polarity: nextPolarity,
      ...(nextAccentMood ? { accentMood: nextAccentMood } : {}),
      density: nextDensity,
      motion: nextMotion,
      resolvedPalette,
    },
    centerpiece: nextCenterpiece,
    dockSlots: nextDockSlots,
  };

  return assertBlueprintClosed(updated, profile, ir);
}

// ── Lightweight in-memory + optional file cache keyed by (accountId, dossierId, flowDigest, version) ──

const BLUEPRINT_CACHE_VERSION = "v7";
const memoryBlueprintCache = new Map<string, AutomationCockpit.CockpitBlueprint>();

function cacheKey(accountId: string, dossierId: string, flowDigest: string): string {
  return `${BLUEPRINT_CACHE_VERSION}:${accountId}:${dossierId}:${flowDigest}`;
}

function cacheFilePath(
  kernelHome: string,
  accountId: string,
  dossierId: string,
  flowDigest: string,
): string {
  const safeAccount = accountId.replace(/[^A-Za-z0-9_-]/g, "_");
  const safeDossier = dossierId.replace(/[^A-Za-z0-9_-]/g, "_");
  const safeDigest = flowDigest.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
  return join(
    kernelHome,
    "cockpit-blueprints",
    safeAccount,
    `${safeDossier}_${safeDigest}_${BLUEPRINT_CACHE_VERSION}.json`,
  );
}

export async function loadCachedBlueprint(input: {
  accountId: string;
  dossierId: string;
  flowDigest: string;
  kernelHome?: string;
}): Promise<AutomationCockpit.CockpitBlueprint | null> {
  const key = cacheKey(input.accountId, input.dossierId, input.flowDigest);
  const mem = memoryBlueprintCache.get(key);
  if (mem) return mem;
  if (!input.kernelHome) return null;
  try {
    const file = cacheFilePath(
      input.kernelHome,
      input.accountId,
      input.dossierId,
      input.flowDigest,
    );
    const raw = await readFile(file, "utf8");
    const parsed = AutomationCockpit.CockpitBlueprint.safeParse(JSON.parse(raw));
    if (parsed.success) {
      memoryBlueprintCache.set(key, parsed.data);
      return parsed.data;
    }
  } catch {
    /* cache miss */
  }
  return null;
}

export async function saveCachedBlueprint(input: {
  accountId: string;
  dossierId: string;
  flowDigest: string;
  blueprint: AutomationCockpit.CockpitBlueprint;
  kernelHome?: string;
}): Promise<void> {
  const key = cacheKey(input.accountId, input.dossierId, input.flowDigest);
  memoryBlueprintCache.set(key, input.blueprint);
  if (!input.kernelHome) return;
  try {
    const file = cacheFilePath(
      input.kernelHome,
      input.accountId,
      input.dossierId,
      input.flowDigest,
    );
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(input.blueprint, null, 2), "utf8");
  } catch {
    /* non-fatal file cache failure */
  }
}

export function clearCockpitBlueprintCache(): void {
  memoryBlueprintCache.clear();
}
