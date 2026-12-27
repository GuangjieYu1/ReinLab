/**
 * Real data binding projector for Operations Cockpit Factory.
 * Projects actual per-node execution rows, sketches, outcomes, and notifications
 * into a schema-validated CockpitFrame including per-entity X-Ray maps across every node.
 */
import { Automation, AutomationCockpit } from "@reinlab/contracts";
import type { AutomationRow } from "../common";
import type { EngineNodeResult, EngineResult } from "../engine/engine";

function numOrNull(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  return null;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function scalarToCell(v: Automation.Scalar | undefined): string | number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return Number.isFinite(v) ? round2(v) : null;
  if (typeof v === "boolean") return v ? "YES" : "NO";
  return v;
}

function formatScalar(v: Automation.Scalar | undefined, unit?: string): string {
  if (v === null || v === undefined) return "—";
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (typeof v === "number") {
    const numStr = Math.abs(v) >= 1000 ? v.toFixed(0) : Number.isInteger(v) ? String(v) : v.toFixed(2);
    return unit ? `${numStr} ${unit}` : numStr;
  }
  return unit ? `${v} ${unit}` : v;
}

function formatExprPreview(expr: Automation.Expr): string {
  if ("lit" in expr) return JSON.stringify(expr.lit);
  if ("col" in expr) return expr.col;
  const args = expr.args.map(formatExprPreview);
  if (args.length === 2) {
    const ops: Record<string, string> = {
      add: "+",
      sub: "-",
      mul: "*",
      div: "/",
      gt: ">",
      gte: ">=",
      lt: "<",
      lte: "<=",
      eq: "==",
      and: "&&",
      or: "||",
    };
    if (ops[expr.fn]) return `(${args[0]} ${ops[expr.fn]} ${args[1]})`;
  }
  return `${expr.fn}(${args.join(", ")})`;
}

function buildNodeInternals(
  node: Automation.NodeSpec,
  rows: AutomationRow[],
): AutomationCockpit.NodeInternals {
  let summary = node.title;
  let exprPreview = `${node.kind}`;
  if (node.kind === "source_table") {
    summary = `dataset=${node.config.dataset} · ${node.config.fields.length} cols`;
    exprPreview = `SELECT * FROM ${node.config.dataset}`;
  } else if (node.kind === "source_http") {
    summary = `connector=${node.config.connector}${node.config.region ? ` (${node.config.region})` : ""}`;
    exprPreview = `HTTP_POLL(${node.config.connector})`;
  } else if (node.kind === "filter") {
    summary = node.config.dedup
      ? `where + dedup(${node.config.dedup.keys.join(",")})`
      : "row predicate filter";
    exprPreview = `WHERE ${formatExprPreview(node.config.where)}`;
  } else if (node.kind === "derive") {
    summary = `assign ${node.config.assign.length} derived fields`;
    exprPreview = node.config.assign
      .slice(0, 2)
      .map((a) => `${a.as.id} = ${formatExprPreview(a.expr)}`)
      .join("; ");
  } else if (node.kind === "lookup_baseline") {
    summary = `join ${node.config.dataset} on (${node.config.keys.join(",")})`;
    exprPreview = `${node.config.as} = LOOKUP(${node.config.dataset}.${node.config.value})`;
  } else if (node.kind === "group_agg" || node.kind === "window_agg") {
    summary = `group by (${node.config.keys.join(",")})`;
    exprPreview = node.config.measures
      .map((m) => `${m.as}=${m.fn}(${m.col ?? "*"})`)
      .join(", ");
  } else if (node.kind === "rule_eval") {
    const dir = node.config.direction === "high" ? ">=" : "<=";
    summary = `rule ${node.config.ruleId} · ${node.config.policy.m}/${node.config.policy.n}`;
    exprPreview = `${formatExprPreview(node.config.score)} ${dir} ${node.config.threshold} (recover ${node.config.recover})`;
  } else if (node.kind === "alert_sink") {
    summary = `deliver to ${node.config.channel}`;
    exprPreview = `SINK(${node.config.channel})`;
  }

  const sampleRow = rows[rows.length - 1];
  const sampleKv: Array<{ k: string; v: string }> = [];
  if (sampleRow) {
    for (const [k, v] of Object.entries(sampleRow.values)) {
      if (k.startsWith("tmp_") || k === "rawEvidence" || k === "raw_evidence") continue;
      if (sampleKv.length >= 6) break;
      sampleKv.push({ k, v: formatScalar(v).slice(0, 64) });
    }
  }

  return {
    kind: node.kind,
    summary,
    exprPreview: exprPreview.slice(0, 220),
    sampleKv,
  };
}

function pickLatestRowPerEntity(
  rows: AutomationRow[],
  keyField: string,
): Map<string, AutomationRow[]> {
  const byEntity = new Map<string, AutomationRow[]>();
  for (const row of rows) {
    const raw = row.values[keyField];
    if (raw === null || raw === undefined || raw === "") continue;
    const key = String(raw);
    const list = byEntity.get(key) ?? [];
    list.push(row);
    byEntity.set(key, list);
  }
  return byEntity;
}

function compactCapsuleLabel(label: string, maxChars = 8): string {
  const clean = label.trim();
  const chars = Array.from(clean);
  if (chars.length <= maxChars) return clean;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("")}…`;
}

function friendlyTapSummary(tap: Automation.Tap, hostNode?: Automation.NodeSpec): string {
  const lower = tap.id.toLowerCase();
  if (lower.includes("privateaudit") || lower.includes("private")) return "私有审计隔离库";
  if (lower.includes("intakeraw") || lower.includes("intake")) return "未消费流水冷存";
  if (lower.includes("coldbucket") || lower.includes("cold")) return "7天低频观察桶";
  if (lower.includes("proposalsnap") || lower.includes("proposal")) return "建议单归档快照";
  if (lower.includes("failcase") || lower.includes("fail")) return "错题冷存库";
  if (lower.includes("judge") || lower.includes("trace")) return "裁判依据冷存";
  if (lower.includes("baidu")) return "百度热榜冷存";
  if (lower.includes("bili")) return "B站互动快照";
  if (lower.includes("hn")) return "HN原帖冷存";
  if (lower.includes("arxiv")) return "论文原文冷存";
  if (tap.at === "rejected_rows") return "过滤分流冷存";
  if (tap.at === "pre_aggregate") return "聚合前明细快照";
  if (tap.at === "pre_overwrite") return "改写前证据快照";
  if (hostNode?.title) return `${compactCapsuleLabel(hostNode.title, 7)}快照`;
  return "原始证据旁路";
}

function friendlyEntityLabel(
  entityKey: string,
  labelMap: Map<string, string>,
): string {
  const mapped = labelMap.get(entityKey);
  if (mapped && mapped.trim()) return mapped.trim();
  if (entityKey.includes("|")) {
    const parts = entityKey
      .split("|")
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1]!;
  }
  return entityKey;
}

function evalStatusFromRow(
  row: AutomationRow,
  severityField: string,
  domainHint: AutomationCockpit.DomainHint,
  ruleThreshold?: { op: "gt" | "lt"; value: number },
): AutomationCockpit.StatusLevel {
  if (
    row.values.hit === true ||
    row.values.rule_state === "OPEN" ||
    row.values.rule_state === "ESCALATED"
  ) {
    return "critical";
  }

  // Model Eval Arena: explicit PASS (green ok >= 75) vs FAIL (crimson critical < 75)
  const passedRaw = row.values.passed;
  const evalScoreVal = numOrNull(row.values.evalScore);
  if (passedRaw === 0 || passedRaw === false || (evalScoreVal !== null && evalScoreVal < 75)) {
    return "critical";
  }
  if (passedRaw === 1 || passedRaw === true || (evalScoreVal !== null && evalScoreVal >= 75)) {
    return "ok";
  }

  // Evaluate airspace descent-rate severity BEFORE generic rapidDescent warn flag
  if (domainHint === "airspace_geo") {
    const descentRate =
      numOrNull(row.values.descentRateMps) ??
      (() => {
        const vr = numOrNull(row.values.verticalRate);
        return vr !== null && vr < 0 ? Math.abs(vr) : null;
      })();
    if (descentRate !== null) {
      if (descentRate >= 10) return "critical";
      if (descentRate >= 5) return "warn";
    }
  }

  const score = numOrNull(row.values[severityField]);
  if (score !== null && ruleThreshold) {
    const breached =
      ruleThreshold.op === "gt" ? score >= ruleThreshold.value : score <= ruleThreshold.value;
    if (breached) return "critical";
    const nearBand =
      ruleThreshold.op === "gt"
        ? score >= ruleThreshold.value * 0.78
        : score <= ruleThreshold.value * 1.22;
    if (nearBand) return "warn";
  }

  if (row.values.near === true || row.values.rapidDescent === true) {
    return "warn";
  }
  return "ok";
}

function resolveHeroMetric(
  binding: AutomationCockpit.BindingExpr,
  nodeRes: EngineNodeResult | undefined,
  rows: AutomationRow[],
  outcomes: EngineResult["outcomes"],
  profile: AutomationCockpit.DryRunProfile,
): { heroValue: string; heroSub?: string } {
  if (binding.kind === "node_metric") {
    const prof = profile.nodes[binding.nodeId];
    if (binding.metric === "in_rows") {
      const v = nodeRes?.inRows ?? rows.length;
      return { heroValue: `${v}`, heroSub: "in rows" };
    }
    if (binding.metric === "out_rows") {
      const v = nodeRes?.outRows ?? rows.length;
      return { heroValue: `${v}`, heroSub: "rows" };
    }
    if (binding.metric === "drop_rate") {
      const inR = nodeRes?.inRows ?? rows.length;
      const rej = nodeRes?.rejected ?? 0;
      const pct = inR > 0 ? Math.round((rej / inR) * 1000) / 10 : 0;
      return { heroValue: `${pct}%`, heroSub: `${rej}/${inR} dropped` };
    }
    if (binding.metric === "breach_count") {
      const hits = outcomes.filter((o) => o.nodeId === binding.nodeId && o.hit).length;
      const total = outcomes.filter((o) => o.nodeId === binding.nodeId).length;
      return { heroValue: `${hits}`, heroSub: `${total} evaluated` };
    }
    if (binding.metric === "p95") {
      const col = binding.field
        ? prof?.columns.find((c) => c.fieldId === binding.field)
        : prof?.columns.find((c) => c.stats.p95 !== null);
      if (col && col.stats.p95 !== null) {
        return {
          heroValue: formatScalar(col.stats.p95, col.unit),
          heroSub: `P95 ${col.fieldId}`,
        };
      }
      return { heroValue: `${rows.length}`, heroSub: "rows" };
    }
  }
  if (binding.kind === "entity_col") {
    const last = rows[rows.length - 1];
    return {
      heroValue: formatScalar(last?.values[binding.field], binding.format),
      heroSub: binding.field,
    };
  }
  return { heroValue: `${rows.length}`, heroSub: "rows" };
}

function buildPolarRadarData(input: {
  blueprint: AutomationCockpit.CockpitBlueprint;
  engineResult: EngineResult;
  entities: AutomationCockpit.CockpitEntityRow[];
  focusedEntityKey: string | null;
}): AutomationCockpit.PolarRadarData {
  const { blueprint, engineResult, entities, focusedEntityKey } = input;
  const bindings = blueprint.centerpiece.bindings;
  const entityBinding = bindings.entity;
  const nodeId = entityBinding?.kind === "entity_col" ? entityBinding.nodeId : Object.keys(engineResult.outputsByNode)[0]!;
  const rows = engineResult.outputsByNode[nodeId]?.out ?? [];

  const entityField = entityBinding?.kind === "entity_col" ? entityBinding.field : "icao24";
  const labelField = bindings.label?.kind === "entity_col" ? bindings.label.field : entityField;
  const latField = bindings.lat?.kind === "entity_col" ? bindings.lat.field : "latitude";
  const lonField = bindings.lon?.kind === "entity_col" ? bindings.lon.field : "longitude";
  const altField = bindings.altitude?.kind === "entity_col" ? bindings.altitude.field : "geoAltitude";
  const altUnit = bindings.altitude?.kind === "entity_col" ? bindings.altitude.format : "m";
  const velField = bindings.velocity?.kind === "entity_col" ? bindings.velocity.field : "velocity";
  const velUnit = bindings.velocity?.kind === "entity_col" ? bindings.velocity.format : "m/s";
  const hdgField = bindings.heading?.kind === "entity_col" ? bindings.heading.field : "trueTrack";

  const statusByKey = new Map(entities.map((e) => [e.entityKey, e.status]));

  // Latest row per target
  const latestMap = new Map<string, AutomationRow>();
  for (const row of rows) {
    const k = row.values[entityField];
    if (k !== null && k !== undefined && k !== "") latestMap.set(String(k), row);
  }

  const latestRows = [...latestMap.entries()];
  const lats = latestRows.map(([, r]) => numOrNull(r.values[latField])).filter((v): v is number => v !== null);
  const lons = latestRows.map(([, r]) => numOrNull(r.values[lonField])).filter((v): v is number => v !== null);
  const centerLat = lats.length ? lats.reduce((a, b) => a + b, 0) / lats.length : 46.8;
  const centerLon = lons.length ? lons.reduce((a, b) => a + b, 0) / lons.length : 8.2;

  const rawPoints = latestRows.map(([id, row], idx) => {
    const lat = numOrNull(row.values[latField]);
    const lon = numOrNull(row.values[lonField]);
    let dx = 0;
    let dy = 0;
    if (lat !== null && lon !== null) {
      dx = (lon - centerLon) * Math.cos((centerLat * Math.PI) / 180);
      dy = lat - centerLat;
    } else {
      const angle = ((idx * 137.5) % 360) * (Math.PI / 180);
      dx = Math.cos(angle) * 0.5;
      dy = Math.sin(angle) * 0.5;
    }
    const dist = Math.sqrt(dx * dx + dy * dy);
    const angleDeg = round2(((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360);
    return { id, row, dist, angleDeg };
  });

  const maxDist = Math.max(0.05, ...rawPoints.map((p) => p.dist));

  const targets: AutomationCockpit.PolarRadarTarget[] = rawPoints.slice(0, 32).map((p) => {
    const labelRaw = p.row.values[labelField];
    const label = labelRaw ? String(labelRaw).trim() : p.id;
    const altVal = numOrNull(p.row.values[altField]);
    const velVal = numOrNull(p.row.values[velField]);
    const hdgVal = numOrNull(p.row.values[hdgField]);
    const country = p.row.values.originCountry ? String(p.row.values.originCountry) : undefined;
    const rowStatus = evalStatusFromRow(p.row, "descentRateMps", "airspace_geo");
    const entityStatus = statusByKey.get(p.id) ?? "ok";
    const status: AutomationCockpit.StatusLevel =
      rowStatus === "critical" || entityStatus === "critical"
        ? "critical"
        : rowStatus === "warn" || entityStatus === "warn"
          ? "warn"
          : "ok";
    return {
      id: p.id,
      label,
      ...(country ? { sublabel: country } : {}),
      angleDeg: p.angleDeg,
      radiusNorm: round2(Math.min(0.94, Math.max(0.12, (p.dist / maxDist) * 0.88))),
      ...(altVal !== null ? { altLabel: formatScalar(altVal, altUnit) } : {}),
      ...(velVal !== null ? { velocityLabel: formatScalar(velVal, velUnit) } : {}),
      ...(hdgVal !== null ? { headingDeg: round2(hdgVal) } : {}),
      status,
    };
  });

  const criticalTarget = targets.find((t) => t.status === "critical") ?? targets.find((t) => t.status === "warn");
  const lockedId =
    (focusedEntityKey && targets.some((t) => t.id === focusedEntityKey) ? focusedEntityKey : null) ??
    criticalTarget?.id ??
    targets[0]?.id ??
    null;

  const alertCount = targets.filter((t) => t.status === "critical" || t.status === "warn").length;
  return {
    targets,
    rangeRings: ["25 NM", "50 NM", "100 NM", "150 NM"],
    lockedId,
    sweepRpm: 12,
    headlineMetric: `${targets.length} TRACKS · ${alertCount} ALERT`,
    subtitle: "CENTRAL EUROPE SECTOR",
    focusedEntityId: focusedEntityKey,
  };
}

function buildForceConstellationData(input: {
  blueprint: AutomationCockpit.CockpitBlueprint;
  ir: Automation.FlowIR;
  engineResult: EngineResult;
  entities: AutomationCockpit.CockpitEntityRow[];
  focusedEntityKey: string | null;
}): AutomationCockpit.ForceConstellationData {
  const { ir, engineResult, entities, focusedEntityKey } = input;
  // Gather platform provenance per topic from upstream source/clean nodes
  const platformsByTopic = new Map<string, Set<string>>();
  const sampleTitleByTopic = new Map<string, string>();
  for (const node of ir.nodes) {
    if (node.kind === "source_http" || node.kind === "filter") {
      const rows = engineResult.outputsByNode[node.id]?.out ?? [];
      for (const row of rows) {
        const topic = row.values.topic ? String(row.values.topic) : null;
        if (!topic) continue;
        const source = row.values.platform
          ? String(row.values.platform)
          : row.values.source
            ? String(row.values.source)
            : node.id;
        const set = platformsByTopic.get(topic) ?? new Set<string>();
        set.add(source);
        platformsByTopic.set(topic, set);
        if (!sampleTitleByTopic.has(topic) && typeof row.values.title === "string") {
          sampleTitleByTopic.set(topic, row.values.title.slice(0, 72));
        }
      }
    }
  }

  const maxScore = Math.max(1, ...entities.map((e) => Math.abs(e.score ?? 1)));
  // Sort by weight/impact descending and cap strictly at top 7 satellites (avoiding label hairballs)
  const rankedEntities = [...entities].sort((a, b) => {
    const scoreDiff = Math.abs(b.score ?? 0) - Math.abs(a.score ?? 0);
    if (scoreDiff !== 0) return scoreDiff;
    return a.entityKey.localeCompare(b.entityKey);
  });
  const topEntities: AutomationCockpit.CockpitEntityRow[] = [];
  const pickedKeys = new Set<string>();
  // Guarantee top representative from each active platform if <= 3 platforms exist, then fill to 7 by weight
  const seenPlatforms = new Set<string>();
  for (const e of rankedEntities) {
    const plat = (e.cells.platform ? String(e.cells.platform) : e.sublabel) ?? "";
    if (plat && !seenPlatforms.has(plat) && topEntities.length < 3) {
      seenPlatforms.add(plat);
      topEntities.push(e);
      pickedKeys.add(e.entityKey);
    }
  }
  for (const e of rankedEntities) {
    if (topEntities.length >= 7) break;
    if (pickedKeys.has(e.entityKey)) continue;
    topEntities.push(e);
    pickedKeys.add(e.entityKey);
  }
  topEntities.sort((a, b) => Math.abs(b.score ?? 0) - Math.abs(a.score ?? 0));

  const satellites: AutomationCockpit.ForceConstellationSatellite[] = topEntities.map((e) => {
    const score = e.score ?? 1;
    const normWeight = Math.min(1, Math.max(0.18, Math.abs(score) / maxScore));
    const platforms = platformsByTopic.get(e.entityKey);
    const platform =
      (e.cells.platform ? String(e.cells.platform) : null) ??
      (platforms && platforms.size ? [...platforms].join("+") : e.sublabel ?? "stream");
    // Polarity in [-1, 1]: critical spikes pull negative/hot (-0.6..-0.95), healthy steady topics stay positive (+0.2..+0.8)
    const polarity =
      e.status === "critical"
        ? round2(-0.55 - normWeight * 0.35)
        : e.status === "warn"
          ? round2(-0.15 - normWeight * 0.25)
          : round2(0.25 + normWeight * 0.55);
    const sub = sampleTitleByTopic.get(e.entityKey) ?? e.sublabel;
    return {
      id: e.entityKey,
      label: e.label,
      platform,
      weight: round2(Math.max(1, score)),
      polarity: Math.max(-1, Math.min(1, polarity)),
      linkStrength: round2(normWeight),
      status: e.status,
      ...(sub ? { sublabel: sub } : {}),
    };
  });

  const isBettafish = ir.nodes.some(
    (n) => n.id === "miroFusion" || n.id === "baiduSource" || n.id === "biliSource",
  );
  const totalPosts = satellites.reduce((s, x) => s + x.weight, 0);
  const avgPolarity = satellites.length
    ? round2(satellites.reduce((s, x) => s + x.polarity, 0) / satellites.length)
    : 0;
  const criticalRatio = satellites.length
    ? satellites.filter((s) => s.status === "critical").length / satellites.length
    : 0;

  return {
    centerNode: {
      id: isBettafish ? "hub-bettafish" : "hub-intelligence",
      label: isBettafish ? "微舆 × TrendRadar" : "AI Pulse Hub",
      scoreLabel: isBettafish
        ? `${satellites.length} 真热词 · 3 平台`
        : `${Math.round(totalPosts)} signals · ${satellites.length} topics`,
      polarity: Math.max(-1, Math.min(1, avgPolarity)),
    },
    satellites,
    shockwaveIntensity: round2(Math.min(1, 0.22 + criticalRatio * 0.78)),
    focusedEntityId: focusedEntityKey,
  };
}

function buildTelemetryScopeData(input: {
  blueprint: AutomationCockpit.CockpitBlueprint;
  engineResult: EngineResult;
  entities: AutomationCockpit.CockpitEntityRow[];
  focusedEntityKey: string | null;
}): AutomationCockpit.TelemetryScopeData {
  const { blueprint, engineResult, entities, focusedEntityKey } = input;
  const threshold = blueprint.alertRouting.emergencyThreshold;

  const focused = focusedEntityKey
    ? entities.find((e) => e.entityKey === focusedEntityKey) ?? null
    : null;

  let axes: AutomationCockpit.TelemetryScopeAxis[] = [];

  if (focused) {
    // Build per-column + per-node telemetry axes for the focused entity
    const cols = blueprint.entityTable.columns;
    for (const col of cols) {
      const val = focused.cells[col.id];
      if (typeof val === "number") {
        const allNums = entities
          .map((e) => e.cells[col.id])
          .filter((v): v is number => typeof v === "number");
        const maxVal = Math.max(1, ...allNums.map((v) => Math.abs(v)));
        const valueNorm = round2(Math.min(1, Math.max(0.05, Math.abs(val) / maxVal)));
        const breach =
          threshold && col.id === threshold.field
            ? threshold.op === "gt"
              ? val >= threshold.value
              : val <= threshold.value
            : focused.status === "critical" && col.id === blueprint.entityTable.defaultSort.columnId;
        axes.push({
          label: col.label,
          valueNorm,
          rawLabel: formatScalar(val, col.binding.kind === "entity_col" ? col.binding.format : undefined),
          breach,
          entityKey: focused.entityKey,
        });
      }
    }
  }

  if (axes.length < 4) {
    // Use top entities ranked by score as multi-axis telemetry spokes
    const topEntities = entities.slice(0, 8);
    const maxScore = Math.max(
      1,
      threshold?.value ?? 1,
      ...topEntities.map((e) => Math.abs(e.score ?? 0)),
    );
    axes = topEntities.map((e) => {
      const score = e.score ?? 0;
      return {
        label: e.label.slice(0, 18),
        valueNorm: round2(Math.min(1, Math.max(0.08, Math.abs(score) / maxScore))),
        rawLabel: e.score !== null ? `${round2(e.score)}` : "—",
        breach: e.status === "critical",
        entityKey: e.entityKey,
      };
    });
  }

  // Ensure at least 3 axes for polygon rendering even on tiny flows
  while (axes.length < 3) {
    const idx = axes.length;
    const node = engineResult.nodes[idx];
    axes.push({
      label: node ? node.nodeId : `Axis ${idx + 1}`,
      valueNorm: node && node.outRows > 0 ? 0.5 : 0.1,
      rawLabel: node ? `${node.outRows} rows` : "0",
      breach: node?.health === "critical",
    });
  }

  const criticalCount = entities.filter((e) => e.status === "critical").length;
  const warnCount = entities.filter((e) => e.status === "warn").length;
  const total = Math.max(1, entities.length);
  const healthScore = Math.max(
    10,
    Math.min(100, Math.round(100 - (criticalCount / total) * 55 - (warnCount / total) * 20)),
  );
  const statusLabel =
    criticalCount > 0 ? "BREACH DETECTED" : warnCount > 0 ? "ELEVATED WATCH" : "NOMINAL";

  return {
    axes,
    healthScore,
    statusLabel,
    headlineMetric: `${healthScore}% HEALTH · ${criticalCount} BREACH`,
    focusedEntityId: focusedEntityKey,
  };
}

export type RollingKpiPoint = {
  ts: string;
  value: number;
  baseline?: number | null;
  breach?: boolean;
  label?: string;
  entityKey?: string;
};

function buildDockPayload(input: {
  slot: AutomationCockpit.DockSlotSpec;
  blueprint: AutomationCockpit.CockpitBlueprint;
  profile: AutomationCockpit.DryRunProfile;
  engineResult: EngineResult;
  entities: AutomationCockpit.CockpitEntityRow[];
  focusedEntityKey: string | null;
  asOf: string;
  rollingSeries?: RollingKpiPoint[];
}): AutomationCockpit.DockSlotPayload {
  const {
    slot,
    blueprint,
    profile,
    engineResult,
    entities,
    focusedEntityKey,
    asOf,
    rollingSeries,
  } = input;

  if (slot.kind === "SPARK_BAND_SERIES") {
    const seriesBinding = Object.values(slot.bindings).find(
      (b): b is AutomationCockpit.SeriesColBinding => b.kind === "series_col",
    );
    const nodeId = seriesBinding?.nodeId ?? Object.keys(engineResult.outputsByNode)[0]!;
    const rows = engineResult.outputsByNode[nodeId]?.out ?? [];
    const xField = seriesBinding?.xField ?? "eventTime";
    const yField = seriesBinding?.yField ?? "value";
    const baseField = seriesBinding?.baselineField;
    const groupBy = seriesBinding?.groupBy;

    const filteredRows =
      focusedEntityKey && groupBy
        ? rows.filter((r) => String(r.values[groupBy] ?? "") === focusedEntityKey)
        : rows;
    const useRolling =
      Array.isArray(rollingSeries) &&
      rollingSeries.length >= 2 &&
      (!focusedEntityKey || filteredRows.length < 3);

    const points: AutomationCockpit.SparkBandPoint[] = [];
    if (useRolling && rollingSeries) {
      for (const pt of rollingSeries.slice(-24)) {
        const baseVal = pt.baseline ?? null;
        points.push({
          ts: pt.ts,
          label:
            pt.label ??
            (pt.ts.length >= 19 ? pt.ts.slice(11, 19) : pt.ts.slice(0, 12)),
          value: round2(pt.value),
          ...(baseVal !== null
            ? {
                baseline: round2(baseVal),
                upper: round2(baseVal * 1.25),
                lower: round2(baseVal * 0.75),
              }
            : {}),
          ...(pt.entityKey ? { entityKey: pt.entityKey } : {}),
        });
      }
    } else {
      const sourceRows = filteredRows.length > 0 ? filteredRows : rows;
      for (let i = 0; i < sourceRows.length && points.length < 40; i += 1) {
        const row = sourceRows[i]!;
        const y = numOrNull(row.values[yField]);
        if (y === null) continue;
        const rawX = row.values[xField];
        const ts = typeof rawX === "string" ? rawX : asOf;
        const baseVal = baseField ? numOrNull(row.values[baseField]) : null;
        const ek = groupBy && row.values[groupBy] ? String(row.values[groupBy]) : undefined;
        points.push({
          ts,
          label: ts.length >= 16 ? ts.slice(5, 16).replace("T", " ") : `#${i + 1}`,
          value: round2(y),
          ...(baseVal !== null
            ? {
                baseline: round2(baseVal),
                upper: round2(baseVal * 1.25),
                lower: round2(baseVal * 0.75),
              }
            : {}),
          ...(ek ? { entityKey: ek } : {}),
        });
      }
    }

    const colProf = profile.nodes[nodeId]?.columns.find((c) => c.fieldId === yField);
    const lastPt = points[points.length - 1];
    const prevPt = points.length >= 2 ? points[points.length - 2] : undefined;
    const delta = lastPt && prevPt ? round2(lastPt.value - prevPt.value) : null;
    const threshold = blueprint.alertRouting.emergencyThreshold;

    return {
      slotId: slot.slotId,
      kind: "SPARK_BAND_SERIES",
      title: slot.title,
      ...(slot.subtitle ? { subtitle: slot.subtitle } : {}),
      data: {
        ...(colProf?.unit ? { unit: colProf.unit } : {}),
        currentLabel: lastPt ? formatScalar(lastPt.value, colProf?.unit) : "—",
        ...(delta !== null ? { deltaLabel: `${delta >= 0 ? "+" : ""}${delta}` } : {}),
        series: points,
        breachThreshold:
          threshold && (threshold.nodeId === nodeId || useRolling)
            ? threshold.value
            : null,
        focusedEntityId: focusedEntityKey,
      },
    };
  }

  if (slot.kind === "RANKED_DEVIATION_BAR") {
    const valBinding = slot.bindings.value;
    const baseBinding = slot.bindings.baseline;
    const entityBinding = slot.bindings.entity;
    const labelBinding = slot.bindings.label;

    const nodeId = valBinding?.kind === "entity_col" ? valBinding.nodeId : Object.keys(engineResult.outputsByNode)[0]!;
    const rows = engineResult.outputsByNode[nodeId]?.out ?? [];
    const valField = valBinding?.kind === "entity_col" ? valBinding.field : "value";
    const valUnit = valBinding?.kind === "entity_col" ? valBinding.format : undefined;
    const baseField = baseBinding?.kind === "entity_col" ? baseBinding.field : undefined;
    const keyField = entityBinding?.kind === "entity_col" ? entityBinding.field : "entityKey";
    const labelField = labelBinding?.kind === "entity_col" ? labelBinding.field : keyField;

    const latestByKey = new Map<string, AutomationRow>();
    for (const row of rows) {
      const k = row.values[keyField];
      if (k !== null && k !== undefined && k !== "") latestByKey.set(String(k), row);
    }

    const numericVals = [...latestByKey.values()]
      .map((r) => numOrNull(r.values[valField]))
      .filter((v): v is number => v !== null);
    const meanVal = numericVals.length
      ? numericVals.reduce((a, b) => a + b, 0) / numericVals.length
      : 0;

    const statusByKey = new Map(entities.map((e) => [e.entityKey, e.status]));
    const labelByKey = new Map(entities.map((e) => [e.entityKey, e.label]));
    const items: AutomationCockpit.RankedDeviationItem[] = [];
    for (const [ek, row] of latestByKey.entries()) {
      const val = numOrNull(row.values[valField]);
      if (val === null) continue;
      const base = baseField ? numOrNull(row.values[baseField]) : round2(meanVal);
      const deviation = round2(base !== null ? val - base : val);
      const rawLabel = row.values[labelField] ? String(row.values[labelField]).trim() : "";
      const label = rawLabel || friendlyEntityLabel(ek, labelByKey);
      items.push({
        id: ek,
        entityKey: ek,
        label,
        value: round2(val),
        baseline: base !== null ? round2(base) : null,
        deviation,
        formattedValue: formatScalar(val, valUnit),
        status: statusByKey.get(ek) ?? "ok",
      });
    }
    const sevWeight = (s: AutomationCockpit.StatusLevel) =>
      s === "critical" ? 2 : s === "warn" ? 1 : 0;
    items.sort((a, b) => {
      const sw = sevWeight(b.status) - sevWeight(a.status);
      if (sw !== 0) return sw;
      return Math.abs(b.deviation) - Math.abs(a.deviation);
    });
    const top = items.slice(0, 12);
    if (focusedEntityKey && !top.some((i) => i.entityKey === focusedEntityKey)) {
      const focusedItem = items.find((i) => i.entityKey === focusedEntityKey);
      if (focusedItem) {
        if (top.length >= 12) top[top.length - 1] = focusedItem;
        else top.push(focusedItem);
      }
    }
    const maxAbsDeviation = Math.max(0.01, ...top.map((i) => Math.abs(i.deviation)));

    return {
      slotId: slot.slotId,
      kind: "RANKED_DEVIATION_BAR",
      title: slot.title,
      ...(slot.subtitle ? { subtitle: slot.subtitle } : {}),
      data: {
        ...(valUnit ? { unit: valUnit } : {}),
        maxAbsDeviation: round2(maxAbsDeviation),
        items: top,
        focusedEntityId: focusedEntityKey,
      },
    };
  }

  if (slot.kind === "DISTRIBUTION_HISTO_HEAT") {
    const metricBinding = slot.bindings.metric;
    const entityBinding = slot.bindings.entity;
    const nodeId = metricBinding?.kind === "entity_col" ? metricBinding.nodeId : Object.keys(engineResult.outputsByNode)[0]!;
    const field = metricBinding?.kind === "entity_col" ? metricBinding.field : "value";
    const unit = metricBinding?.kind === "entity_col" ? metricBinding.format : undefined;
    const keyField = entityBinding?.kind === "entity_col" ? entityBinding.field : "entityKey";

    const rows = engineResult.outputsByNode[nodeId]?.out ?? [];
    const nums: number[] = [];
    let focusedValue: number | null = null;
    for (const row of rows) {
      const v = numOrNull(row.values[field]);
      if (v === null) continue;
      nums.push(v);
      if (focusedEntityKey && String(row.values[keyField] ?? "") === focusedEntityKey) {
        focusedValue = v;
      }
    }

    const colProf = profile.nodes[nodeId]?.columns.find((c) => c.fieldId === field);
    const binCount = 8;
    const bins: AutomationCockpit.DistHeatBin[] = [];
    let focusedBinIndex: number | null = null;

    if (nums.length > 0) {
      const min = Math.min(...nums);
      const max = Math.max(...nums);
      const span = max > min ? max - min : 1;
      const counts = new Array<number>(binCount).fill(0);
      for (const v of nums) {
        const idx = Math.min(binCount - 1, Math.max(0, Math.floor(((v - min) / span) * binCount)));
        counts[idx] = (counts[idx] ?? 0) + 1;
      }
      if (focusedValue !== null) {
        focusedBinIndex = Math.min(
          binCount - 1,
          Math.max(0, Math.floor(((focusedValue - min) / span) * binCount)),
        );
      }
      const maxCount = Math.max(1, ...counts);
      for (let i = 0; i < binCount; i += 1) {
        const bMin = round2(min + (span * i) / binCount);
        const bMax = round2(min + (span * (i + 1)) / binCount);
        bins.push({
          label: `${bMin}–${bMax}`,
          min: bMin,
          max: bMax,
          count: counts[i] ?? 0,
          ratio: round2((counts[i] ?? 0) / maxCount),
          highlighted: focusedBinIndex === i,
        });
      }
    }

    return {
      slotId: slot.slotId,
      kind: "DISTRIBUTION_HISTO_HEAT",
      title: slot.title,
      ...(slot.subtitle ? { subtitle: slot.subtitle } : {}),
      data: {
        fieldLabel: field,
        ...(unit ? { unit } : {}),
        p50Label: formatScalar(colProf?.stats.p50 ?? null, unit),
        p95Label: formatScalar(colProf?.stats.p95 ?? null, unit),
        bins,
        focusedBinIndex,
        focusedEntityId: focusedEntityKey,
      },
    };
  }

  // EVENT_LOG_WATERFALL
  const labelByKey = new Map(entities.map((e) => [e.entityKey, e.label]));
  const events: AutomationCockpit.EventWaterfallItem[] = [];
  for (const notif of engineResult.notifications) {
    const friendly = friendlyEntityLabel(notif.entityKey, labelByKey);
    const metricText = `${round2(notif.score)}${notif.unit ? ` ${notif.unit}` : ""}`;
    events.push({
      id: `notif-${notif.incidentId}-${notif.observationId.slice(0, 8)}`,
      ts: notif.at,
      nodeId: notif.nodeId,
      entityKey: notif.entityKey,
      title: `${friendly} · ${notif.ruleId}`,
      detail: `${friendly} triggered ${notif.ruleId} (score ${metricText}, dev=${round2(notif.deviation)})`,
      metricLabel: metricText,
      status: "critical",
    });
  }
  for (const outcome of engineResult.outcomes) {
    if (events.length >= 20) break;
    const friendly = friendlyEntityLabel(outcome.entityKey, labelByKey);
    events.push({
      id: `out-${outcome.nodeId}-${outcome.entityKey}`,
      ts: outcome.decisionAt,
      nodeId: outcome.nodeId,
      entityKey: outcome.entityKey,
      title: `${friendly} · ${outcome.ruleId}`,
      detail: outcome.hit
        ? `${friendly} breached rule threshold`
        : `${friendly} evaluated within safe envelope`,
      ...(outcome.score !== null ? { metricLabel: `${round2(outcome.score)}` } : {}),
      status: outcome.hit ? "critical" : "ok",
    });
  }
  for (const nodeRes of engineResult.nodes) {
    for (const sentinel of nodeRes.sentinels) {
      if (events.length >= 24) break;
      events.push({
        id: `sen-${nodeRes.nodeId}-${sentinel.key.code}-${sentinel.key.field}`,
        ts: asOf,
        nodeId: nodeRes.nodeId,
        title: `${sentinel.key.code} (${sentinel.key.field})`,
        detail: sentinel.why,
        metricLabel: `${sentinel.count}/${sentinel.denominator}`,
        status: "warn",
      });
    }
  }
  if (events.length === 0) {
    for (const entity of entities.slice(0, 6)) {
      events.push({
        id: `ent-${entity.entityKey}`,
        ts: asOf,
        nodeId: Object.keys(engineResult.outputsByNode)[0] ?? "flow",
        entityKey: entity.entityKey,
        title: entity.label,
        detail: "Observed in active frame",
        ...(entity.score !== null ? { metricLabel: `${round2(entity.score)}` } : {}),
        status: entity.status,
      });
    }
  }

  return {
    slotId: slot.slotId,
    kind: "EVENT_LOG_WATERFALL",
    title: slot.title,
    ...(slot.subtitle ? { subtitle: slot.subtitle } : {}),
    data: {
      items: events.slice(0, 18),
      totalCount: events.length,
      focusedEntityId: focusedEntityKey,
    },
  };
}

export function projectCockpitFrame(input: {
  ir: Automation.FlowIR;
  profile: AutomationCockpit.DryRunProfile;
  blueprint: AutomationCockpit.CockpitBlueprint;
  engineResult: EngineResult;
  asOf: string;
  runId: string;
  focusedEntityKey?: string | null;
  clockMode?: "live" | "replay";
  rollingSeries?: RollingKpiPoint[];
  tickSeq?: number;
  streamStatus?: AutomationCockpit.StreamStatus;
  popupAlerts?: AutomationCockpit.StreamDiagnosticItem[];
}): AutomationCockpit.CockpitFrame {
  const { ir, profile, blueprint, engineResult, asOf, runId } = input;
  const focusedEntityKey = input.focusedEntityKey ?? null;
  const clockMode = input.clockMode ?? "live";
  const resultByNode = new Map(engineResult.nodes.map((n) => [n.nodeId, n]));
  const threshold = blueprint.alertRouting.emergencyThreshold;

  // ── 1. Entities table projection ────────────────────────────────────────
  const keyBinding = blueprint.entityTable.entityKeyBinding;
  const primaryNodeId =
    keyBinding.kind === "entity_col" ? keyBinding.nodeId : ir.nodes[0]?.id ?? "";
  const keyField = keyBinding.kind === "entity_col" ? keyBinding.field : "entityKey";
  const primaryRows = engineResult.outputsByNode[primaryNodeId]?.out ?? [];
  const groupedPrimary = pickLatestRowPerEntity(primaryRows, keyField);
  const severityField =
    blueprint.entityTable.severityBinding.kind === "entity_col"
      ? blueprint.entityTable.severityBinding.field
      : keyField;

  const entities: AutomationCockpit.CockpitEntityRow[] = [];
  for (const [entityKey, rows] of groupedPrimary.entries()) {
    const latest = rows[rows.length - 1]!;
    const rawLabel = latest.values[blueprint.entityTable.labelField];
    const label = rawLabel ? String(rawLabel).trim() : entityKey;
    const sublabel =
      latest.values.platform
        ? String(latest.values.platform)
        : latest.values.route
          ? String(latest.values.route)
          : latest.values.originCountry
            ? String(latest.values.originCountry)
            : latest.values.source
              ? String(latest.values.source)
              : undefined;
    const score = numOrNull(latest.values[severityField]);
    const status = evalStatusFromRow(
      latest,
      severityField,
      profile.detectedDomainHint,
      threshold ? { op: threshold.op, value: threshold.value } : undefined,
    );

    const cells: Record<string, string | number | null> = {};
    for (const col of blueprint.entityTable.columns) {
      if (col.binding.kind === "entity_col") {
        if (col.binding.nodeId === primaryNodeId) {
          cells[col.id] = scalarToCell(latest.values[col.binding.field]);
        } else {
          const otherRows = engineResult.outputsByNode[col.binding.nodeId]?.out ?? [];
          const matched = otherRows.find((r) => String(r.values[keyField] ?? "") === entityKey);
          cells[col.id] = scalarToCell(matched?.values[col.binding.field]);
        }
      } else {
        cells[col.id] = null;
      }
    }

    entities.push({
      entityKey,
      label,
      ...(sublabel && sublabel !== label ? { sublabel } : {}),
      status,
      score: score !== null ? round2(score) : null,
      cells,
    });
  }

  // Sort entities by defaultSort (critical first tie-breaker)
  const sortColId = blueprint.entityTable.defaultSort.columnId;
  const sortDir = blueprint.entityTable.defaultSort.direction === "asc" ? 1 : -1;
  entities.sort((a, b) => {
    const va = a.cells[sortColId];
    const vb = b.cells[sortColId];
    if (typeof va === "number" && typeof vb === "number" && va !== vb) {
      return (va - vb) * sortDir;
    }
    if (va !== vb) {
      return String(va ?? "").localeCompare(String(vb ?? "")) * sortDir;
    }
    return a.entityKey.localeCompare(b.entityKey);
  });

  // Track uid -> entityKey mapping from primary & source rows for aggregate-node X-Ray ancestry
  const uidToEntityKey = new Map<string, string>();
  const entityToGroupKey = new Map<string, Record<string, string>>();
  for (const node of ir.nodes) {
    const rows = engineResult.outputsByNode[node.id]?.out ?? [];
    for (const row of rows) {
      const ek = row.values[keyField];
      if (ek !== null && ek !== undefined && ek !== "") {
        const keyStr = String(ek);
        uidToEntityKey.set(row.uid, keyStr);
        const groupMap = entityToGroupKey.get(keyStr) ?? {};
        for (const gk of ["airspace", "topic", "route"]) {
          if (row.values[gk] !== null && row.values[gk] !== undefined) {
            groupMap[gk] = String(row.values[gk]);
          }
        }
        entityToGroupKey.set(keyStr, groupMap);
      }
    }
  }

  // ── 2. NodeFrames (with real per-entity X-Ray maps across EVERY node) ───
  const nodeFrames: Record<string, AutomationCockpit.NodeFrame> = {};

  for (const node of ir.nodes) {
    const nodeRes = resultByNode.get(node.id);
    const outRows = engineResult.outputsByNode[node.id]?.out ?? [];
    const binding = blueprint.nodeBindings[node.id];
    const prof = profile.nodes[node.id];

    const hero = binding
      ? resolveHeroMetric(
          binding.heroMetric,
          nodeRes,
          outRows,
          engineResult.outcomes,
          profile,
        )
      : { heroValue: `${outRows.length}`, heroSub: "rows" };

    const xrayField =
      binding?.xrayBinding.kind === "entity_col"
        ? binding.xrayBinding.field
        : prof?.columns[0]?.fieldId ?? "value";
    const xrayUnit =
      binding?.xrayBinding.kind === "entity_col" ? binding.xrayBinding.format : undefined;

    // Sparkline from real numeric values in this node's output
    const sparkNumeric = outRows
      .map((r) => numOrNull(r.values[xrayField]))
      .filter((v): v is number => v !== null);
    const sparkline =
      sparkNumeric.length > 0
        ? sparkNumeric.slice(-24).map(round2)
        : (nodeRes?.sketch.bins ?? []).slice(0, 16);

    const colProf = prof?.columns.find((c) => c.fieldId === xrayField);
    const minStat = colProf?.stats.min ?? null;
    const maxStat = colProf?.stats.max ?? null;

    // Build per-entity X-Ray map for EVERY entity in `entities`
    const entityValues: Record<string, AutomationCockpit.NodeEntityValue> = {};
    for (const entity of entities) {
      const ek = entity.entityKey;
      // 1) Direct match on keyField (or entityKey / topic / icao24)
      let matchedRows = outRows.filter(
        (r) =>
          String(r.values[keyField] ?? "") === ek ||
          String(r.values.entityKey ?? "") === ek ||
          String(r.values.topic ?? "") === ek ||
          String(r.values.icao24 ?? "") === ek,
      );
      // 2) Aggregate ancestry match via memberUids or group keys (e.g. airspaceSummary/descentRisk)
      if (matchedRows.length === 0) {
        matchedRows = outRows.filter((r) => {
          if (r.memberUids?.some((uid) => uidToEntityKey.get(uid) === ek)) return true;
          const groupMap = entityToGroupKey.get(ek);
          if (groupMap) {
            for (const [gk, gv] of Object.entries(groupMap)) {
              if (r.values[gk] !== undefined && String(r.values[gk]) === gv) return true;
            }
          }
          return false;
        });
      }

      if (matchedRows.length > 0) {
        const latest = matchedRows[matchedRows.length - 1]!;
        const rawScalar = latest.values[xrayField];
        const rawVal = scalarToCell(rawScalar);
        const numVal = numOrNull(rawScalar);
        let progress: number | undefined;
        if (numVal !== null && minStat !== null && maxStat !== null && maxStat > minStat) {
          progress = round2(Math.min(1, Math.max(0, (numVal - minStat) / (maxStat - minStat))));
        }
        const status = evalStatusFromRow(
          latest,
          xrayField,
          profile.detectedDomainHint,
          threshold && threshold.nodeId === node.id
            ? { op: threshold.op, value: threshold.value }
            : undefined,
        );
        entityValues[ek] = {
          display: formatScalar(rawScalar, xrayUnit),
          raw: rawVal,
          status: status === "ok" && entity.status === "critical" && node.kind === "alert_sink"
            ? "critical"
            : status,
          ...(progress !== undefined ? { progress } : {}),
        };
      }
    }

    nodeFrames[node.id] = {
      nodeId: node.id,
      health: nodeRes?.health ?? (outRows.length > 0 ? "ok" : "idle"),
      heroValue: hero.heroValue,
      ...(hero.heroSub ? { heroSub: hero.heroSub } : {}),
      inRows: nodeRes?.inRows ?? outRows.length,
      outRows: nodeRes?.outRows ?? outRows.length,
      sparkline,
      entityValues,
      internals: buildNodeInternals(node, outRows),
    };
  }

  // Expose friendly Side-Tap vault frames (`tap:<tapId>`) so FlowNodeCard renders readable Chinese summaries
  for (const tap of ir.taps) {
    const tapNodeId = `tap:${tap.id}`;
    const hostNode = ir.nodes.find((n) => n.id === tap.nodeId);
    const hostFrame = nodeFrames[tap.nodeId];
    const capture = engineResult.tapCaptures.find((c) => c.tapId === tap.id);
    const capturedRows = capture?.rows.length ?? hostFrame?.outRows ?? 0;
    const summary = friendlyTapSummary(tap, hostNode);
    nodeFrames[tapNodeId] = {
      nodeId: tapNodeId,
      health: capturedRows > 0 ? "ok" : "idle",
      heroValue: `${capturedRows}`,
      heroSub: `${tap.ttlDays}d 冷存`,
      inRows: capturedRows,
      outRows: capturedRows,
      sparkline: hostFrame?.sparkline.slice(-8) ?? [],
      entityValues: hostFrame?.entityValues ?? {},
      internals: {
        kind: "side_tap",
        summary,
        exprPreview: `TAP(${tap.nodeId} · ${tap.columns.slice(0, 3).join(", ")})`,
        sampleKv: [
          { k: "载体", v: summary },
          { k: "保留", v: `${tap.ttlDays} 天 · ${capturedRows} 行` },
        ],
      },
    };
  }

  // ── 3. EdgePayloads ─────────────────────────────────────────────────────
  const labelByEntityKey = new Map(entities.map((e) => [e.entityKey, e.label]));
  const statusByEntityKey = new Map(entities.map((e) => [e.entityKey, e.status]));
  const edgePayloads: Record<string, AutomationCockpit.EdgePayloadFrame> = {};
  for (const edge of ir.edges) {
    const srcOut = engineResult.outputsByNode[edge.from];
    const rows = edge.port === "rejected" ? srcOut?.rejected ?? [] : srcOut?.out ?? [];
    const srcBinding = blueprint.nodeBindings[edge.from];
    const capsuleField =
      srcBinding?.capsuleBinding?.kind === "edge_payload" &&
      srcBinding.capsuleBinding.edgeId === edge.id
        ? srcBinding.capsuleBinding.field
        : srcBinding?.xrayBinding.kind === "entity_col"
          ? srcBinding.xrayBinding.field
          : keyField;

    const rawCapsules: AutomationCockpit.EdgeCapsule[] = [];
    const seen = new Set<string>();
    // Walk newest-first so most recent observations win, then sort by severity (critical -> warn -> ok)
    for (let idx = rows.length - 1; idx >= 0; idx -= 1) {
      const row = rows[idx]!;
      const ekRaw =
        row.values[keyField] ?? row.values.entityKey ?? row.values.topic ?? row.values.icao24 ?? row.uid.slice(0, 8);
      const ek = String(ekRaw);
      if (seen.has(ek)) continue;
      seen.add(ek);
      const valText = formatScalar(row.values[capsuleField]);
      const friendly = friendlyEntityLabel(ek, labelByEntityKey);
      const shortLabel = compactCapsuleLabel(friendly, 8);
      const rowSev = evalStatusFromRow(
        row,
        capsuleField,
        profile.detectedDomainHint,
        threshold ? { op: threshold.op, value: threshold.value } : undefined,
      );
      const entSev = statusByEntityKey.get(ek) ?? "ok";
      const severity: AutomationCockpit.StatusLevel =
        rowSev === "critical" || entSev === "critical"
          ? "critical"
          : rowSev === "warn" || entSev === "warn"
            ? "warn"
            : "ok";
      rawCapsules.push({
        entityKey: ek,
        text: shortLabel !== valText ? `${shortLabel} · ${valText}` : shortLabel,
        severity,
      });
    }
    const criticalCaps = rawCapsules.filter((c) => c.severity === "critical");
    const warnCaps = rawCapsules.filter((c) => c.severity === "warn");
    const okCaps = rawCapsules.filter((c) => c.severity === "ok");
    // Balance red FAIL/critical + green PASS/ok capsules so pipes visibly carry both states when present
    const capsules: AutomationCockpit.EdgeCapsule[] = [];
    if (criticalCaps.length > 0 && okCaps.length > 0) {
      for (let i = 0; i < 3; i += 1) {
        if (criticalCaps[i]) capsules.push(criticalCaps[i]!);
        if (okCaps[i]) capsules.push(okCaps[i]!);
      }
      for (const w of warnCaps) {
        if (capsules.length >= 6) break;
        capsules.push(w);
      }
    } else {
      capsules.push(...criticalCaps, ...warnCaps, ...okCaps);
    }
    const finalCapsules = capsules.slice(0, 6);

    const toHealth = nodeFrames[edge.to]?.health;
    const severity: AutomationCockpit.StatusLevel =
      toHealth === "critical" || finalCapsules.some((c) => c.severity === "critical")
        ? "critical"
        : toHealth === "warning" || finalCapsules.some((c) => c.severity === "warn")
          ? "warn"
          : "ok";

    edgePayloads[edge.id] = {
      edgeId: edge.id,
      flowRate: rows.length,
      severity,
      capsules: finalCapsules,
    };
  }

  // ── 4. Centerpiece payload ──────────────────────────────────────────────
  let centerpieceData: AutomationCockpit.CenterpiecePayload;
  if (blueprint.centerpiece.kind === "POLAR_RADAR") {
    centerpieceData = {
      kind: "POLAR_RADAR",
      data: buildPolarRadarData({ blueprint, engineResult, entities, focusedEntityKey }),
    };
  } else if (blueprint.centerpiece.kind === "FORCE_CONSTELLATION") {
    centerpieceData = {
      kind: "FORCE_CONSTELLATION",
      data: buildForceConstellationData({ blueprint, ir, engineResult, entities, focusedEntityKey }),
    };
  } else {
    centerpieceData = {
      kind: "MULTI_AXIS_TELEMETRY_SCOPE",
      data: buildTelemetryScopeData({ blueprint, engineResult, entities, focusedEntityKey }),
    };
  }

  // ── 5. 4-tuple Dock payloads ────────────────────────────────────────────
  const dockData = blueprint.dockSlots.map((slot) =>
    buildDockPayload({
      slot,
      blueprint,
      profile,
      engineResult,
      entities,
      focusedEntityKey,
      asOf,
      rollingSeries: input.rollingSeries,
    }),
  ) as [
    AutomationCockpit.DockSlotPayload,
    AutomationCockpit.DockSlotPayload,
    AutomationCockpit.DockSlotPayload,
    AutomationCockpit.DockSlotPayload,
  ];

  // ── 6. StreamDiagnostics (rich spectrum / trend / waterfall analytical cards) ──
  const stepIndexByNode = new Map<string, string>();
  ir.nodes.forEach((n, idx) => {
    stepIndexByNode.set(n.id, String(idx + 1).padStart(2, "0"));
  });
  const stepTagOf = (nodeId: string): string => {
    const node = ir.nodes.find((n) => n.id === nodeId);
    const num = stepIndexByNode.get(nodeId) ?? "01";
    const shortTitle = (node?.title ?? nodeId).slice(0, 14);
    return `${num} · ${shortTitle}`;
  };

  const clamp01 = (v: number) => round2(Math.min(0.95, Math.max(0.08, v)));
  const streamDiagnostics: AutomationCockpit.StreamDiagnosticItem[] = [];
  const usedDiagIds = new Set<string>();
  const pushDiag = (item: AutomationCockpit.StreamDiagnosticItem) => {
    if (usedDiagIds.has(item.id)) return;
    usedDiagIds.add(item.id);
    streamDiagnostics.push(item);
  };

  // 6a. SPECTRUM card: primary rule / anomaly score spectrum with real threshold line
  {
    const ruleNode =
      ir.nodes.find((n): n is Extract<Automation.NodeSpec, { kind: "rule_eval" }> => n.kind === "rule_eval") ??
      null;
    const spectrumNodeId =
      profile.detectedDomainHint === "airspace_geo"
        ? primaryNodeId
        : ruleNode?.id ?? primaryNodeId;
    const specRows = engineResult.outputsByNode[spectrumNodeId]?.out ?? primaryRows;
    const specField =
      profile.detectedDomainHint === "airspace_geo"
        ? "descentRateMps"
        : ruleNode
          ? "score"
          : severityField;
    const specSeries = specRows
      .map((r) => numOrNull(r.values[specField]))
      .filter((v): v is number => v !== null)
      .slice(-16)
      .map(round2);
    const fallbackSeries = entities
      .map((e) => e.score)
      .filter((v): v is number => v !== null)
      .slice(0, 16)
      .map(round2);
    const finalSeries = specSeries.length >= 2 ? specSeries : fallbackSeries.length ? fallbackSeries : [1, 2, 3, 2, 1];
    const minV = Math.min(...finalSeries);
    const maxV = Math.max(...finalSeries);
    const ruleThVal = ruleNode?.config.threshold ?? threshold?.value ?? (maxV > minV ? minV + (maxV - minV) * 0.72 : maxV);
    const thresholdNorm =
      maxV > minV ? clamp01((ruleThVal - minV) / (maxV - minV)) : 0.72;
    const topEntity =
      entities.find((e) => e.status === "critical") ??
      entities.find((e) => e.status === "warn") ??
      entities[0];
    const topLabel = topEntity?.label ?? "target";
    const peakVal = round2(maxV);
    const unit =
      profile.nodes[spectrumNodeId]?.columns.find((c) => c.fieldId === specField)?.unit ??
      (profile.detectedDomainHint === "airspace_geo" ? "m/s" : "");
    const unitSuffix = unit ? ` ${unit}` : "";
    const breached = topEntity?.status === "critical" || peakVal >= ruleThVal;

    pushDiag({
      id: `diag-spectrum-${spectrumNodeId}`,
      ts: asOf,
      nodeId: spectrumNodeId,
      ...(topEntity ? { entityKey: topEntity.entityKey } : {}),
      severity: breached ? "warn" : "info",
      title: `${ruleNode?.title ?? "风险偏离频谱"} · ${topLabel}`,
      detail: `峰值 ${peakVal}${unitSuffix}（阈值 ${round2(ruleThVal)}${unitSuffix}），覆盖 ${finalSeries.length} 组实时样本。`,
      miniSeries: finalSeries,
      chartKind: "spectrum",
      stepTag: stepTagOf(spectrumNodeId),
      thresholdNorm,
      formulaSteps: [
        { label: topLabel, tone: "neutral" },
        { label: `峰值 ${peakVal}${unitSuffix}`, tone: breached ? "critical" : "accent" },
        { label: `阈值 ${round2(ruleThVal)}${unitSuffix}`, tone: breached ? "warn" : "neutral" },
      ],
    });
  }

  // 6b. TREND card: baseline-vs-actual dual curve from derive / baseline / primary scoring node
  {
    const deriveNode =
      ir.nodes.find((n) => n.kind === "derive") ??
      ir.nodes.find((n) => n.kind === "lookup_baseline") ??
      ir.nodes.find((n) => n.id === primaryNodeId) ??
      ir.nodes[0];
    if (deriveNode) {
      const dRows = engineResult.outputsByNode[deriveNode.id]?.out ?? primaryRows;
      const dProf = profile.nodes[deriveNode.id];
      const baseCol = dProf?.columns.find((c) => c.semanticRole === "baseline");
      const actualCol =
        dProf?.columns.find((c) =>
          ["depart_delay_min", "velocity", "postCount", "score", "value", "descentRateMps"].includes(c.fieldId),
        ) ?? dProf?.columns.find((c) => c.dtype === "float" || c.dtype === "int");
      const actualField = actualCol?.fieldId ?? severityField;
      const unit = actualCol?.unit ? ` ${actualCol.unit}` : "";

      const paired: Array<{ actual: number; base: number | null; row: AutomationRow }> = [];
      for (const r of dRows) {
        const a = numOrNull(r.values[actualField]);
        if (a === null) continue;
        const b = baseCol ? numOrNull(r.values[baseCol.fieldId]) : null;
        paired.push({ actual: round2(a), base: b !== null ? round2(b) : null, row: r });
      }
      const slice = paired.slice(-16);
      const actualSeries = slice.length >= 2
        ? slice.map((p) => p.actual)
        : entities.slice(0, 12).map((e) => round2(e.score ?? 0));
      const meanVal = actualSeries.length
        ? round2(actualSeries.reduce((a, b) => a + b, 0) / actualSeries.length)
        : 0;
      const baselineSeries = slice.length >= 2
        ? slice.map((p) => (p.base !== null ? p.base : meanVal))
        : actualSeries.map(() => meanVal);

      const peakIdx = actualSeries.reduce(
        (best, v, idx) => (v > (actualSeries[best] ?? -Infinity) ? idx : best),
        0,
      );
      const peakActual = actualSeries[peakIdx] ?? 0;
      const peakBase = baselineSeries[peakIdx] ?? meanVal;
      const diff = round2(peakActual - peakBase);
      const peakRow = slice[peakIdx]?.row;
      const peakEk = peakRow
        ? String(
            peakRow.values[keyField] ??
              peakRow.values.entityKey ??
              peakRow.values.topic ??
              peakRow.values.icao24 ??
              entities[0]?.entityKey ??
              "",
          )
        : entities[0]?.entityKey;
      const peakLabel = peakEk ? friendlyEntityLabel(peakEk, labelByEntityKey) : "样本";
      const allVals = [...actualSeries, ...baselineSeries];
      const minA = allVals.length ? Math.min(...allVals) : 0;
      const maxA = allVals.length ? Math.max(...allVals) : 1;
      const thresholdNorm =
        maxA > minA ? clamp01((peakBase + Math.max(1, (maxA - minA) * 0.45) - minA) / (maxA - minA)) : 0.7;

      pushDiag({
        id: `diag-trend-${deriveNode.id}`,
        ts: asOf,
        nodeId: deriveNode.id,
        ...(peakEk ? { entityKey: peakEk } : {}),
        severity: Math.abs(diff) > 0 && diff > Math.abs(peakBase) * 0.25 ? "warn" : "info",
        title: `${deriveNode.title} · 实测对照基线`,
        detail: `${peakLabel} 实测 ${peakActual}${unit} 对照基线 ${peakBase}${unit}（差值 ${diff >= 0 ? "+" : ""}${diff}${unit}）。`,
        miniSeries: actualSeries.length ? actualSeries : [0, 1],
        baselineSeries: baselineSeries.length ? baselineSeries : [0, 0],
        chartKind: "trend",
        stepTag: stepTagOf(deriveNode.id),
        thresholdNorm,
        formulaSteps: [
          { label: `${peakActual}${unit}`, tone: "neutral" },
          { label: `vs ${peakBase}${unit}`, tone: "accent" },
          {
            label: `${diff >= 0 ? "+" : ""}${diff}${unit}`,
            tone: diff > 0 && Math.abs(diff) >= Math.abs(peakBase) * 0.3 ? "critical" : "warn",
          },
        ],
      });
    }
  }

  // 6c. WATERFALL card: real pipeline inflow / drop / retention / breach funnel
  {
    const funnelNode =
      ir.nodes.find((n) => n.kind === "filter" && (resultByNode.get(n.id)?.rejected ?? 0) > 0) ??
      ir.nodes.find((n) => n.kind === "filter") ??
      ir.nodes.find((n) => n.kind === "group_agg") ??
      ir.nodes[0];
    if (funnelNode) {
      const fRes = resultByNode.get(funnelNode.id);
      const inR = fRes?.inRows ?? engineResult.outputsByNode[funnelNode.id]?.out.length ?? 0;
      const outR = fRes?.outRows ?? engineResult.outputsByNode[funnelNode.id]?.out.length ?? 0;
      const rejR = fRes?.rejected ?? Math.max(0, inR - outR);
      const hitCount = entities.filter((e) => e.status === "critical").length;

      const bars: AutomationCockpit.DiagnosticWaterfallBar[] = [
        { label: "入站", value: inR, tone: "neutral" },
        ...(rejR > 0
          ? [{ label: funnelNode.kind === "group_agg" ? "归并" : "分流", value: rejR, tone: "warn" as const }]
          : []),
        { label: "保留", value: outR, tone: "ok" },
        { label: "告警", value: hitCount, tone: hitCount > 0 ? "critical" : "neutral" },
      ];

      pushDiag({
        id: `diag-waterfall-${funnelNode.id}`,
        ts: asOf,
        nodeId: funnelNode.id,
        severity: rejR > 0 || hitCount > 0 ? "warn" : "info",
        title: `${funnelNode.title} · 吞吐漏斗`,
        detail: `输入 ${inR} 条，${rejR > 0 ? `分流 ${rejR} 条，` : ""}保留 ${outR} 条，当前告警实体 ${hitCount} 个。`,
        miniSeries: fRes?.sketch.bins.slice(0, 12) ?? [inR, outR, hitCount],
        chartKind: "waterfall",
        stepTag: stepTagOf(funnelNode.id),
        waterfallBars: bars,
        formulaSteps: [
          { label: `${inR} 入站`, tone: "neutral" },
          ...(rejR > 0 ? [{ label: `-${rejR} 分流`, tone: "warn" as const }] : []),
          { label: `${outR} 保留`, tone: "accent" },
        ],
      });
    }
  }

  // 6d. Additional node-specific sentinel & rule-hit cards (so every node pop-in has rich charts)
  for (const nodeRes of engineResult.nodes) {
    for (const sentinel of nodeRes.sentinels) {
      const kept = Math.max(0, sentinel.denominator - sentinel.count);
      pushDiag({
        id: `diag-sen-${nodeRes.nodeId}-${sentinel.key.code}-${sentinel.key.field}`,
        ts: asOf,
        nodeId: nodeRes.nodeId,
        severity: "warn",
        title: `${sentinel.key.code} · ${sentinel.key.field}`,
        detail: sentinel.why,
        miniSeries: nodeRes.sketch.bins.slice(0, 12),
        chartKind: "waterfall",
        stepTag: stepTagOf(nodeRes.nodeId),
        waterfallBars: [
          { label: "总计", value: sentinel.denominator, tone: "neutral" },
          { label: "丢失/折损", value: sentinel.count, tone: "warn" },
          { label: "留存", value: kept, tone: "ok" },
        ],
        formulaSteps: [
          { label: `${sentinel.denominator} 总计`, tone: "neutral" },
          { label: `-${sentinel.count} 折损`, tone: "warn" },
          { label: `${kept} 留存`, tone: "accent" },
        ],
      });
    }
    if (nodeRes.rejected > 0) {
      pushDiag({
        id: `diag-rej-${nodeRes.nodeId}`,
        ts: asOf,
        nodeId: nodeRes.nodeId,
        severity: "info",
        title: `过滤分流 ${nodeRes.rejected} 条`,
        detail: `${nodeRes.nodeId} 输入 ${nodeRes.inRows} 条，保留 ${nodeRes.outRows} 条，分流 ${nodeRes.rejected} 条。`,
        miniSeries: nodeRes.sketch.bins.slice(0, 12),
        chartKind: "waterfall",
        stepTag: stepTagOf(nodeRes.nodeId),
        waterfallBars: [
          { label: "输入", value: nodeRes.inRows, tone: "neutral" },
          { label: "过滤", value: nodeRes.rejected, tone: "warn" },
          { label: "保留", value: nodeRes.outRows, tone: "ok" },
        ],
        formulaSteps: [
          { label: `${nodeRes.inRows} 输入`, tone: "neutral" },
          { label: `-${nodeRes.rejected} 过滤`, tone: "warn" },
          { label: `${nodeRes.outRows} 保留`, tone: "accent" },
        ],
      });
    }
  }
  for (const outcome of engineResult.outcomes.filter((o) => o.hit)) {
    const friendly = friendlyEntityLabel(outcome.entityKey, labelByEntityKey);
    const ruleSpec = ir.nodes.find(
      (n): n is Extract<Automation.NodeSpec, { kind: "rule_eval" }> =>
        n.id === outcome.nodeId && n.kind === "rule_eval",
    );
    const thVal = ruleSpec?.config.threshold ?? 0;
    const scVal = outcome.score !== null ? round2(outcome.score) : thVal;
    const nodeSpark = nodeFrames[outcome.nodeId]?.sparkline ?? [];
    pushDiag({
      id: `diag-rule-${outcome.nodeId}-${outcome.entityKey}`,
      ts: outcome.decisionAt,
      nodeId: outcome.nodeId,
      entityKey: outcome.entityKey,
      severity: "warn",
      title: `规则命中 · ${friendly}`,
      detail: `${friendly} (${outcome.ruleId}) 得分 ${scVal} 越过规则阈值 ${thVal}。`,
      miniSeries: nodeSpark.length ? nodeSpark.slice(-14) : [thVal * 0.6, thVal * 0.85, scVal],
      chartKind: "spectrum",
      stepTag: stepTagOf(outcome.nodeId),
      thresholdNorm: scVal > 0 ? clamp01(thVal / Math.max(scVal, thVal)) : 0.7,
      formulaSteps: [
        { label: friendly, tone: "neutral" },
        { label: `得分 ${scVal}`, tone: "critical" },
        { label: `阈值 ${thVal}`, tone: "warn" },
      ],
    });
  }

  // ── 7. EmergencyAlert (ONLY on critical breach!) ────────────────────────
  let emergencyAlert: AutomationCockpit.EmergencyAlert | null = null;
  const firstNotif = engineResult.notifications[0];
  if (firstNotif) {
    const friendly = friendlyEntityLabel(firstNotif.entityKey, labelByEntityKey);
    const metricLabel = `${round2(firstNotif.score)}${firstNotif.unit ? ` ${firstNotif.unit}` : ""}`;
    emergencyAlert = {
      id: `emg-${firstNotif.incidentId}`,
      ts: firstNotif.at,
      nodeId: firstNotif.nodeId,
      entityKey: firstNotif.entityKey,
      headline: `${threshold?.headline ?? firstNotif.ruleId} · ${friendly}`,
      detail: `规则 ${firstNotif.ruleId} 对 ${friendly} 触发告警，实测 ${metricLabel} 超过阈值 ${firstNotif.rule.threshold}。`,
      metricLabel,
      actionHint: "点击锁定实体开启全链路 X-Ray 透视",
    };
  } else if (threshold) {
    const tRows = engineResult.outputsByNode[threshold.nodeId]?.out ?? [];
    const breachedRow = tRows.find((r) => {
      const v = numOrNull(r.values[threshold.field]);
      if (v === null) return false;
      return threshold.op === "gt" ? v > threshold.value : v < threshold.value;
    });
    if (breachedRow) {
      const v = numOrNull(breachedRow.values[threshold.field])!;
      const ek = String(
        breachedRow.values[keyField] ??
          breachedRow.values.entityKey ??
          breachedRow.values.topic ??
          breachedRow.values.airspace ??
          "target",
      );
      const friendly = friendlyEntityLabel(ek, labelByEntityKey);
      emergencyAlert = {
        id: `emg-${threshold.nodeId}-${ek}`,
        ts: asOf,
        nodeId: threshold.nodeId,
        entityKey: ek,
        headline: `${threshold.headline} · ${friendly}`,
        detail: `${friendly} 在节点 ${threshold.nodeId} 字段 ${threshold.field}=${round2(v)} 突破应急阈值 ${threshold.op === "gt" ? ">" : "<"} ${threshold.value}。`,
        metricLabel: `${round2(v)}`,
        actionHint: "检查上下游节点透视值并确认是否调整阈值",
      };
    }
  }

  // ── 8. Top Live Marquee Ticker Ribbon (100% real frame telemetry) ───────
  const isCacheMesh = ir.nodes.some(
    (n) => n.id === "deviceGateway" || (n.kind === "source_table" && n.config.dataset === "haibo_cache_mesh"),
  );
  const isEvalArena = ir.nodes.some(
    (n) => n.id === "evalSuiteSource" || (n.kind === "source_table" && n.config.dataset === "eval_arena_cases"),
  );
  const tickerBadge = isCacheMesh
    ? "MESH LIVE"
    : isEvalArena
      ? "EVAL LIVE"
      : profile.detectedDomainHint === "airspace_geo"
        ? "ADS-B LIVE"
        : profile.detectedDomainHint === "social_sentiment"
          ? "WIRE LIVE"
          : profile.detectedDomainHint === "risk_timeseries"
            ? "OPS LIVE"
            : profile.detectedDomainHint === "system_topology"
              ? "SYS LIVE"
              : "FLOW LIVE";

  const tickerItems: AutomationCockpit.TickerItem[] = [];
  const seenTicker = new Set<string>();
  const pushTicker = (item: AutomationCockpit.TickerItem) => {
    if (seenTicker.has(item.id) || tickerItems.length >= 12) return;
    seenTicker.add(item.id);
    tickerItems.push(item);
  };

  // 8a. Active notifications / critical rule breaches first (stable id by node+entity)
  for (const notif of engineResult.notifications.slice(0, 3)) {
    const friendly = compactCapsuleLabel(friendlyEntityLabel(notif.entityKey, labelByEntityKey), 12);
    const valStr = `${round2(notif.score)}${notif.unit ? ` ${notif.unit}` : ""}`;
    pushTicker({
      id: `tk-notif-${notif.nodeId}-${notif.entityKey}`,
      tag: "CRIT",
      text: `${friendly} · ${valStr} (阈值 ${notif.rule.threshold})`,
      severity: "critical",
      entityKey: notif.entityKey,
    });
  }

  // 8b. Priority entities (critical -> warn -> top ok) with concise labels
  const primaryCol = blueprint.entityTable.columns[0];
  const scoreColUnit =
    blueprint.entityTable.severityBinding.kind === "entity_col"
      ? blueprint.entityTable.severityBinding.format
      : undefined;
  const sortedForTicker = [...entities].sort((a, b) => {
    const w = (s: AutomationCockpit.StatusLevel) => (s === "critical" ? 2 : s === "warn" ? 1 : 0);
    const dw = w(b.status) - w(a.status);
    if (dw !== 0) return dw;
    return Math.abs(b.score ?? 0) - Math.abs(a.score ?? 0);
  });
  for (const ent of sortedForTicker.slice(0, 6)) {
    const sevTag = ent.status === "critical" ? "CRIT" : ent.status === "warn" ? "WARN" : "TRACK";
    const scoreText =
      ent.score !== null ? formatScalar(ent.score, scoreColUnit) : primaryCol ? String(ent.cells[primaryCol.id] ?? "—") : "OK";
    const shortName = compactCapsuleLabel(ent.label, 12);
    const sub = ent.sublabel ? ` · ${compactCapsuleLabel(ent.sublabel, 8)}` : "";
    pushTicker({
      id: `tk-ent-${ent.entityKey}`,
      tag: sevTag,
      text: `${shortName}${sub} · ${scoreText}`,
      severity: ent.status,
      entityKey: ent.entityKey,
    });
  }

  // 8c. Pipeline node throughput / drop / source highlights
  for (const node of ir.nodes) {
    if (tickerItems.length >= 11) break;
    const nf = nodeFrames[node.id];
    const nr = resultByNode.get(node.id);
    if (!nf) continue;
    if (node.kind === "filter" && (nr?.rejected ?? 0) > 0) {
      pushTicker({
        id: `tk-drop-${node.id}`,
        tag: "DROP",
        text: `${compactCapsuleLabel(node.title, 10)} 分流 ${nr!.rejected}/${nr!.inRows}`,
        severity: "warn",
      });
    } else if (
      node.kind === "group_agg" ||
      node.kind === "derive" ||
      node.kind === "rule_eval" ||
      node.kind === "source_http" ||
      node.kind === "source_table"
    ) {
      const tag =
        node.kind === "rule_eval"
          ? "RULE"
          : node.kind === "source_http" || node.kind === "source_table"
            ? "FEED"
            : "PIPE";
      pushTicker({
        id: `tk-node-${node.id}`,
        tag,
        text: `${compactCapsuleLabel(node.title, 10)} · ${nf.heroValue}${nf.heroSub ? ` (${nf.heroSub})` : ""}`,
        severity: nf.health === "critical" ? "critical" : nf.health === "warning" ? "warn" : "info",
      });
    }
  }

  // 8c-2. Source headline snippets for social/editorial feeds if room remains
  if (profile.detectedDomainHint === "social_sentiment" && tickerItems.length < 11) {
    for (const node of ir.nodes) {
      if (node.kind !== "source_http") continue;
      const rows = engineResult.outputsByNode[node.id]?.out ?? [];
      for (const row of rows.slice(0, 2)) {
        if (tickerItems.length >= 11) break;
        const title = typeof row.values.title === "string" ? row.values.title.trim() : "";
        const topic = typeof row.values.topic === "string" ? row.values.topic.trim() : "";
        const source = typeof row.values.source === "string" ? row.values.source.toUpperCase() : "FEED";
        if (!title) continue;
        pushTicker({
          id: `tk-headline-${node.id}-${topic.slice(0, 16) || row.uid.slice(0, 8)}`,
          tag: source,
          text: compactCapsuleLabel(title, 22),
          severity: "info",
          ...(topic ? { entityKey: topic } : {}),
        });
      }
    }
  }

  // 8d. Tap summary if any taps exist
  if (ir.taps.length > 0 && tickerItems.length < 12) {
    pushTicker({
      id: "tk-taps",
      tag: "TAP",
      text: `${ir.taps.length} 路 Side-Tap 原文冷存激活`,
      severity: "info",
    });
  }

  // Ensure at least 8 ticker items when entities allow
  for (const ent of sortedForTicker.slice(6)) {
    if (tickerItems.length >= 10) break;
    const scoreText = ent.score !== null ? formatScalar(ent.score, scoreColUnit) : "OK";
    pushTicker({
      id: `tk-ent-extra-${ent.entityKey}`,
      tag: "OK",
      text: `${compactCapsuleLabel(ent.label, 12)}${ent.sublabel ? ` · ${compactCapsuleLabel(ent.sublabel, 8)}` : ""} · ${scoreText}`,
      severity: ent.status,
      entityKey: ent.entityKey,
    });
  }

  // Deterministic ordering by category tier + stable id so live marquee updates never shuffle jarring items
  const tickerTier = (id: string) =>
    id.startsWith("tk-notif-")
      ? 0
      : id.startsWith("tk-ent-")
        ? 1
        : id.startsWith("tk-drop-") || id.startsWith("tk-node-")
          ? 2
          : id.startsWith("tk-taps")
            ? 3
            : 4;
  tickerItems.sort((a, b) => {
    const dt = tickerTier(a.id) - tickerTier(b.id);
    if (dt !== 0) return dt;
    return a.id.localeCompare(b.id);
  });

  const streamStatus: AutomationCockpit.StreamStatus =
    input.streamStatus ?? (clockMode === "replay" ? "replay" : "snapshot");
  const defaultPopups =
    input.popupAlerts !== undefined
      ? input.popupAlerts
      : streamDiagnostics.filter((d) => d.severity === "warn").slice(0, 3);

  return AutomationCockpit.CockpitFrame.parse({
    flowDigest: profile.flowDigest,
    runId,
    asOf,
    clockMode,
    ...(input.tickSeq !== undefined ? { tickSeq: input.tickSeq } : {}),
    streamStatus,
    entities,
    nodeFrames,
    edgePayloads,
    centerpieceData,
    dockData,
    streamDiagnostics: streamDiagnostics.slice(0, 24),
    popupAlerts: defaultPopups,
    emergencyAlert,
    tickerBadge,
    tickerItems,
  });
}
