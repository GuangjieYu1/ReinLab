/**
 * Pure-Frontend Hierarchical Graph Folding & Subsystem Enclosure Engine.
 *
 * Powers 3-tier Semantic Zoom without WebGL:
 *   - L0_MACRO : folds every subsystem into a single `macro:<subsystemId>` super-node (4–6 nodes)
 *   - L1_FOCUS : keeps collapsed subsystems as macro super-nodes while expanding focused subsystem(s)
 *                into their real child nodes + internal edges + attached Side-Taps
 *   - L2_MICRO : full unfolded FlowIR mapped cleanly to subsystems for large-canvas panning
 */

import type { AutomationCockpit } from '../../../../../../packages/contracts/src/automation-cockpit';
import {
  rectsOverlap,
  type LayoutFlowIR,
  type SerpentineLayoutResult,
  type SerpentineNodeBox,
} from './serpentineLayout';

export type SemanticZoomTier = 'L0_MACRO' | 'L1_FOCUS' | 'L2_MICRO';

/** Structurally compatible with `AutomationCockpit.BlueprintSubsystem`. */
export interface SubsystemDef {
  id: string;
  code: string;
  title: string;
  description?: string;
  order: number;
  nodeIds: string[];
  tapIds?: string[];
}

export interface MacroClusterMeta {
  subsystemId: string;
  code: string;
  title: string;
  description?: string;
  order: number;
  childNodeIds: string[];
  childTapIds: string[];
  childHealths: AutomationCockpit.NodeHealth[];
  worstHealth: AutomationCockpit.NodeHealth;
  critCount: number;
  warnCount: number;
  aggInRows: number;
  aggOutRows: number;
  heroValue: string;
  heroSub: string;
  xraySummary: string;
  xrayStatus: AutomationCockpit.StatusLevel;
}

export interface SubsystemEnclosure {
  subsystemId: string;
  code: string;
  title: string;
  childCount: number;
  tapCount: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** FlowIR shape compatible with both `Automation.FlowIR`, `AutoFlowIR`, and `LayoutFlowIR`. */
export interface FoldFlowIR extends LayoutFlowIR {
  schemaVersion?: 1;
  nodes: ReadonlyArray<{
    id: string;
    kind: string;
    title: string;
    config?: Record<string, any>;
    inspect?: string;
  }>;
  edges: ReadonlyArray<{
    id: string;
    from: string;
    to: string;
    port: 'out' | 'rejected';
  }>;
  triggers?: ReadonlyArray<any>;
  taps: ReadonlyArray<{
    id: string;
    nodeId: string;
    at: string;
    columns: string[];
    ttlDays?: number;
  }>;
  suppressedSentinels?: ReadonlyArray<any>;
}

export interface FoldedCockpitGraph {
  tier: SemanticZoomTier;
  expandedSubsystemIds: string[];
  subsystems: SubsystemDef[];
  virtualIr: FoldFlowIR;
  macroClusters: Record<string, MacroClusterMeta>;
  nodeToSubsystem: Record<string, string>;
  virtualNodeFrames: Record<string, AutomationCockpit.NodeFrame>;
  virtualEdgePayloads: Record<string, AutomationCockpit.EdgePayloadFrame>;
  totalRawNodes: number;
  visibleNodes: number;
}

export interface FoldTopologyOptions {
  tier: SemanticZoomTier;
  expandedSubsystemIds: readonly string[];
  selectedEntityKey?: string | null;
}

const HEALTH_RANK: Record<AutomationCockpit.NodeHealth, number> = {
  unknown: 0,
  idle: 1,
  ok: 2,
  running: 3,
  warning: 4,
  critical: 5,
};

const STATUS_RANK: Record<AutomationCockpit.StatusLevel, number> = {
  ok: 0,
  warn: 1,
  critical: 2,
};

function worstHealthOf(
  a: AutomationCockpit.NodeHealth,
  b: AutomationCockpit.NodeHealth,
): AutomationCockpit.NodeHealth {
  return HEALTH_RANK[b] > HEALTH_RANK[a] ? b : a;
}

function worstStatusOf(
  a: AutomationCockpit.StatusLevel,
  b: AutomationCockpit.StatusLevel,
): AutomationCockpit.StatusLevel {
  return STATUS_RANK[b] > STATUS_RANK[a] ? b : a;
}

function healthToStatus(h: AutomationCockpit.NodeHealth): AutomationCockpit.StatusLevel {
  if (h === 'critical') return 'critical';
  if (h === 'warning') return 'warn';
  return 'ok';
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

/**
 * Cycle-safe topological ordering of backbone nodes (ignores `tap:*` virtual nodes).
 */
function topologicalBackboneOrder(ir: LayoutFlowIR): string[] {
  const nodeIds: string[] = [];
  const nodeSet = new Set<string>();
  const orderIdx = new Map<string, number>();

  ir.nodes.forEach((n, idx) => {
    if (n.id.startsWith('tap:') || nodeSet.has(n.id)) return;
    nodeSet.add(n.id);
    nodeIds.push(n.id);
    orderIdx.set(n.id, idx);
  });

  const adj = new Map<string, string[]>();
  for (const id of nodeIds) adj.set(id, []);
  for (const e of ir.edges) {
    if (e.from !== e.to && nodeSet.has(e.from) && nodeSet.has(e.to)) {
      adj.get(e.from)!.push(e.to);
    }
  }

  // DFS back-edge filter for cycle safety
  const color = new Map<string, number>();
  for (const id of nodeIds) color.set(id, 0);
  const dagOut = new Map<string, string[]>();
  const inDeg = new Map<string, number>();
  for (const id of nodeIds) {
    dagOut.set(id, []);
    inDeg.set(id, 0);
  }

  const dfs = (u: string) => {
    color.set(u, 1);
    for (const v of adj.get(u)!) {
      const c = color.get(v)!;
      if (c === 1) continue; // skip cycle back-edge
      dagOut.get(u)!.push(v);
      inDeg.set(v, (inDeg.get(v) ?? 0) + 1);
      if (c === 0) dfs(v);
    }
    color.set(u, 2);
  };
  for (const id of nodeIds) {
    if (color.get(id) === 0) dfs(id);
  }

  const rank = new Map<string, number>();
  const queue: string[] = [];
  for (const id of nodeIds) {
    rank.set(id, 0);
    if (inDeg.get(id) === 0) queue.push(id);
  }

  let q = 0;
  while (q < queue.length) {
    const u = queue[q++];
    const ru = rank.get(u)!;
    for (const v of dagOut.get(u)!) {
      if (ru + 1 > rank.get(v)!) rank.set(v, ru + 1);
      const rem = inDeg.get(v)! - 1;
      inDeg.set(v, rem);
      if (rem === 0) queue.push(v);
    }
  }

  return [...nodeIds].sort((a, b) => {
    const ra = rank.get(a) ?? 0;
    const rb = rank.get(b) ?? 0;
    if (ra !== rb) return ra - rb;
    return (orderIdx.get(a) ?? 0) - (orderIdx.get(b) ?? 0);
  });
}

function inferChunkTitle(
  kinds: string[],
  chunkIdx: number,
  totalChunks: number,
  usedTitles: Set<string>,
): string {
  const has = (k: string) => kinds.includes(k);
  let base: string;
  if (has('source_table') || has('source_http') || has('source_sys_events')) {
    base = '数据采集接入';
  } else if (has('alert_sink') || has('rule_eval')) {
    base = '规则研判与告警';
  } else if (has('group_agg') || has('window_agg')) {
    base = '聚合归因与汇流';
  } else if (has('filter')) {
    base = '清洗分流与校验';
  } else if (has('lookup_baseline')) {
    base = '基线对照与特征';
  } else if (chunkIdx === 0) {
    base = '接入与前置处理';
  } else if (chunkIdx === totalChunks - 1) {
    base = '决策与结果输出';
  } else {
    base = '特征计算与流转';
  }

  if (!usedTitles.has(base)) {
    usedTitles.add(base);
    return base;
  }
  const alt = `${base} · 阶段 ${chunkIdx + 1}`;
  usedTitles.add(alt);
  return alt;
}

/**
 * Automatically derives 2–6 balanced topological subsystems from ANY FlowIR
 * when `blueprint.subsystems` is absent or incomplete.
 */
export function deriveSubsystemsFromIR(ir: LayoutFlowIR): SubsystemDef[] {
  const orderedIds = topologicalBackboneOrder(ir);
  const n = orderedIds.length;
  if (n === 0) return [];

  const kindById = new Map<string, string>();
  for (const node of ir.nodes) kindById.set(node.id, node.kind);

  const targetCount =
    n <= 3 ? 1 : n <= 5 ? 2 : n <= 8 ? 3 : n <= 14 ? 4 : n <= 22 ? 5 : 6;
  const k = Math.max(1, Math.min(targetCount, n));

  const tapsByHost = new Map<string, string[]>();
  for (const tap of ir.taps ?? []) {
    const arr = tapsByHost.get(tap.nodeId);
    if (arr) arr.push(tap.id);
    else tapsByHost.set(tap.nodeId, [tap.id]);
  }

  const subsystems: SubsystemDef[] = [];
  const usedTitles = new Set<string>();
  let cursor = 0;

  for (let i = 0; i < k; i++) {
    const remNodes = n - cursor;
    const remBuckets = k - i;
    const take = Math.ceil(remNodes / remBuckets);
    const slice = orderedIds.slice(cursor, cursor + take);
    cursor += take;

    const kinds = slice.map((id) => kindById.get(id) ?? 'derive');
    const tapIds: string[] = [];
    for (const id of slice) {
      const list = tapsByHost.get(id);
      if (list) tapIds.push(...list);
    }

    subsystems.push({
      id: `sub-auto-${i + 1}`,
      code: `S${String(i + 1).padStart(2, '0')}`,
      title: inferChunkTitle(kinds, i, k, usedTitles),
      order: i + 1,
      nodeIds: slice,
      ...(tapIds.length > 0 ? { tapIds } : {}),
    });
  }

  return subsystems;
}

function normalizeSubsystems(
  ir: LayoutFlowIR,
  provided?: readonly SubsystemDef[] | null,
): SubsystemDef[] {
  const orderedIds = topologicalBackboneOrder(ir);
  if (orderedIds.length === 0) return [];
  const validSet = new Set(orderedIds);

  if (!provided || provided.length === 0) {
    return deriveSubsystemsFromIR(ir);
  }

  const tapsByHost = new Map<string, string[]>();
  for (const tap of ir.taps ?? []) {
    const arr = tapsByHost.get(tap.nodeId);
    if (arr) arr.push(tap.id);
    else tapsByHost.set(tap.nodeId, [tap.id]);
  }

  const assigned = new Set<string>();
  const normalized: SubsystemDef[] = [...provided]
    .sort((a, b) => a.order - b.order)
    .map((sub, idx) => {
      const cleanNodes: string[] = [];
      for (const id of sub.nodeIds) {
        if (validSet.has(id) && !assigned.has(id)) {
          assigned.add(id);
          cleanNodes.push(id);
        }
      }
      const tapSet = new Set<string>(sub.tapIds ?? []);
      for (const nid of cleanNodes) {
        for (const tid of tapsByHost.get(nid) ?? []) {
          tapSet.add(tid);
        }
      }
      return {
        id: sub.id,
        code: sub.code || `S${String(idx + 1).padStart(2, '0')}`,
        title: sub.title,
        ...(sub.description ? { description: sub.description } : {}),
        order: sub.order ?? idx + 1,
        nodeIds: cleanNodes,
        ...(tapSet.size > 0 ? { tapIds: [...tapSet] } : {}),
      };
    })
    .filter((sub) => sub.nodeIds.length > 0);

  if (normalized.length === 0) {
    return deriveSubsystemsFromIR(ir);
  }

  // Attach any unassigned orphan backbone nodes to the last subsystem cleanly
  const orphans = orderedIds.filter((id) => !assigned.has(id));
  if (orphans.length > 0) {
    const last = normalized[normalized.length - 1];
    last.nodeIds.push(...orphans);
    const tapSet = new Set(last.tapIds ?? []);
    for (const nid of orphans) {
      for (const tid of tapsByHost.get(nid) ?? []) tapSet.add(tid);
    }
    if (tapSet.size > 0) last.tapIds = [...tapSet];
  }

  return normalized;
}

function representativeKind(
  childNodes: ReadonlyArray<{ kind: string }>,
): string {
  const kinds = childNodes.map((n) => n.kind);
  if (kinds.includes('source_http')) return 'source_http';
  if (kinds.includes('source_table')) return 'source_table';
  if (kinds.includes('source_sys_events')) return 'source_sys_events';
  if (kinds.includes('alert_sink')) return 'alert_sink';
  if (kinds.includes('rule_eval')) return 'rule_eval';
  if (kinds.includes('group_agg')) return 'group_agg';
  if (kinds.includes('window_agg')) return 'window_agg';
  if (kinds.includes('filter')) return 'filter';
  return childNodes[0]?.kind ?? 'derive';
}

/**
 * Folds a raw FlowIR + CockpitFrame into the requested Semantic Zoom tier:
 * - `L0_MACRO` : all subsystems collapsed into `macro:<subsystemId>` super-nodes
 * - `L1_FOCUS` : focused subsystem(s) expanded into real child nodes + taps, others collapsed
 * - `L2_MICRO` : all real nodes & taps unfolded
 */
export function foldCockpitTopology(
  ir: FoldFlowIR,
  subsystemsInput: readonly SubsystemDef[] | null | undefined,
  frame: AutomationCockpit.CockpitFrame | null | undefined,
  options: FoldTopologyOptions,
): FoldedCockpitGraph {
  const subsystems = normalizeSubsystems(ir, subsystemsInput);
  const rawNodeById = new Map<string, FoldFlowIR['nodes'][number]>();
  for (const n of ir.nodes) {
    if (!n.id.startsWith('tap:')) rawNodeById.set(n.id, n);
  }

  const nodeToSubsystem: Record<string, string> = {};
  for (const sub of subsystems) {
    for (const nid of sub.nodeIds) {
      nodeToSubsystem[nid] = sub.id;
    }
  }

  const totalRawNodes = rawNodeById.size + (ir.taps?.length ?? 0);
  const focusEntityKey =
    options.selectedEntityKey ?? frame?.entities?.[0]?.entityKey ?? null;

  // Build MacroClusterMeta & aggregated virtual NodeFrames for EVERY subsystem
  const macroClusters: Record<string, MacroClusterMeta> = {};
  const virtualNodeFrames: Record<string, AutomationCockpit.NodeFrame> = {
    ...(frame?.nodeFrames ?? {}),
  };

  for (const sub of subsystems) {
    const childFrames = sub.nodeIds
      .map((id) => frame?.nodeFrames?.[id])
      .filter((nf): nf is AutomationCockpit.NodeFrame => Boolean(nf));

    const childHealths: AutomationCockpit.NodeHealth[] = sub.nodeIds.map(
      (id) => frame?.nodeFrames?.[id]?.health ?? 'ok',
    );

    let worstHealth: AutomationCockpit.NodeHealth = 'ok';
    let critCount = 0;
    let warnCount = 0;
    for (const h of childHealths) {
      worstHealth = worstHealthOf(worstHealth, h);
      if (h === 'critical') critCount++;
      else if (h === 'warning') warnCount++;
    }

    const firstFrame = childFrames[0];
    const lastFrame = childFrames[childFrames.length - 1];
    const aggInRows =
      firstFrame?.inRows ??
      childFrames.reduce((m, nf) => Math.max(m, nf.inRows), 0);
    const aggOutRows = lastFrame?.outRows ?? aggInRows;

    // Pick highest-signal heroValue (prefer critical child -> warning child -> last child -> rows flow)
    const critChildFrame = childFrames.find((nf) => nf.health === 'critical' && nf.heroValue);
    const warnChildFrame = childFrames.find((nf) => nf.health === 'warning' && nf.heroValue);
    const heroValue =
      critChildFrame?.heroValue ??
      warnChildFrame?.heroValue ??
      (lastFrame?.heroValue && lastFrame.heroValue.trim().length > 0
        ? lastFrame.heroValue
        : `${aggInRows}→${aggOutRows}`);

    const tapIds = sub.tapIds ?? [];
    const heroSub =
      tapIds.length > 0
        ? `${sub.nodeIds.length} 节点 · ${tapIds.length} TAP`
        : `${sub.nodeIds.length} 节点`;

    // Build aggregated entityValues across all entities in frame for seamless X-Ray in L0/L1
    const aggEntityValues: Record<string, AutomationCockpit.NodeEntityValue> = {};
    const entityKeys = new Set<string>();
    if (frame?.entities) {
      for (const ent of frame.entities) entityKeys.add(ent.entityKey);
    }
    for (const nf of childFrames) {
      for (const ek of Object.keys(nf.entityValues ?? {})) entityKeys.add(ek);
    }

    for (const ek of entityKeys) {
      let bestVal: AutomationCockpit.NodeEntityValue | null = null;
      for (const nf of childFrames) {
        const ev = nf.entityValues?.[ek];
        if (!ev) continue;
        if (!bestVal || STATUS_RANK[ev.status] >= STATUS_RANK[bestVal.status]) {
          bestVal = ev;
        }
      }
      if (bestVal) {
        aggEntityValues[ek] = bestVal;
      }
    }

    const focusEv = focusEntityKey ? aggEntityValues[focusEntityKey] : undefined;
    const xraySummary =
      focusEv?.display ??
      (critCount > 0 ? `${critCount} 节点告警` : `${aggInRows}→${aggOutRows} 行`);
    const xrayStatus: AutomationCockpit.StatusLevel =
      focusEv?.status ?? healthToStatus(worstHealth);

    const macroId = `macro:${sub.id}`;
    macroClusters[sub.id] = {
      subsystemId: sub.id,
      code: sub.code,
      title: sub.title,
      ...(sub.description ? { description: sub.description } : {}),
      order: sub.order,
      childNodeIds: [...sub.nodeIds],
      childTapIds: [...tapIds],
      childHealths,
      worstHealth,
      critCount,
      warnCount,
      aggInRows,
      aggOutRows,
      heroValue,
      heroSub,
      xraySummary,
      xrayStatus,
    };

    // Representative sparkline from highest-severity or last child
    const repSpark =
      critChildFrame?.sparkline ??
      warnChildFrame?.sparkline ??
      lastFrame?.sparkline ??
      [];

    virtualNodeFrames[macroId] = {
      nodeId: macroId,
      health: worstHealth,
      heroValue,
      heroSub,
      inRows: aggInRows,
      outRows: aggOutRows,
      sparkline: repSpark,
      entityValues: aggEntityValues,
      internals: {
        kind: 'subsystem_macro',
        summary: `${sub.code} ${sub.title} (${sub.nodeIds.length} 节点${tapIds.length > 0 ? ` + ${tapIds.length} TAP` : ''})`,
        exprPreview: sub.nodeIds
          .map((id) => rawNodeById.get(id)?.title ?? id)
          .join(' → '),
        sampleKv: sub.nodeIds.slice(0, 4).map((id) => ({
          k: rawNodeById.get(id)?.title ?? id,
          v: frame?.nodeFrames?.[id]?.heroValue ?? 'OK',
        })),
      },
    };
  }

  // Determine which subsystems are expanded for the requested tier
  const validSubIds = new Set(subsystems.map((s) => s.id));
  let expandedSubsystemIds: string[] = [];

  if (options.tier === 'L2_MICRO') {
    expandedSubsystemIds = subsystems.map((s) => s.id);
  } else if (options.tier === 'L1_FOCUS') {
    const requested = options.expandedSubsystemIds.filter((id) => validSubIds.has(id));
    if (requested.length > 0) {
      expandedSubsystemIds = [...new Set(requested)];
    } else if (subsystems.length > 0) {
      // Auto-pick subsystem with highest critCount, tie-break warnCount, then order
      const best = [...subsystems].sort((a, b) => {
        const ma = macroClusters[a.id];
        const mb = macroClusters[b.id];
        if (mb.critCount !== ma.critCount) return mb.critCount - ma.critCount;
        if (mb.warnCount !== ma.warnCount) return mb.warnCount - ma.warnCount;
        return a.order - b.order;
      })[0];
      expandedSubsystemIds = [best.id];
    }
  }

  const expandedSet = new Set(expandedSubsystemIds);

  // Fast path: L2_MICRO returns full unfolded FlowIR directly
  if (options.tier === 'L2_MICRO') {
    return {
      tier: 'L2_MICRO',
      expandedSubsystemIds,
      subsystems,
      virtualIr: ir,
      macroClusters,
      nodeToSubsystem,
      virtualNodeFrames,
      virtualEdgePayloads: { ...(frame?.edgePayloads ?? {}) },
      totalRawNodes,
      visibleNodes: totalRawNodes,
    };
  }

  // Construct virtual nodes list preserving subsystem order
  const virtualNodes: FoldFlowIR['nodes'][number][] = [];
  const visibleRealNodes = new Set<string>();

  for (const sub of subsystems) {
    if (expandedSet.has(sub.id)) {
      for (const nid of sub.nodeIds) {
        const raw = rawNodeById.get(nid);
        if (raw) {
          virtualNodes.push(raw);
          visibleRealNodes.add(nid);
        }
      }
    } else {
      const childRawNodes = sub.nodeIds
        .map((id) => rawNodeById.get(id))
        .filter((n): n is FoldFlowIR['nodes'][number] => Boolean(n));
      const macroId = `macro:${sub.id}`;
      virtualNodes.push({
        id: macroId,
        kind: representativeKind(childRawNodes),
        title: `${sub.code} ${sub.title}`,
        config: childRawNodes[0]?.config ?? {},
        ...(childRawNodes[0]?.inspect ? { inspect: childRawNodes[0].inspect } : {}),
      });
    }
  }

  // Rewire & deduplicate edges across visible endpoints
  const resolveEndpoint = (nodeId: string): string | null => {
    if (visibleRealNodes.has(nodeId)) return nodeId;
    const subId = nodeToSubsystem[nodeId];
    return subId ? `macro:${subId}` : null;
  };

  const virtualEdges: FoldFlowIR['edges'][number][] = [];
  const virtualEdgePayloads: Record<string, AutomationCockpit.EdgePayloadFrame> = {};

  interface AggSuperEdge {
    id: string;
    from: string;
    to: string;
    port: 'out' | 'rejected';
    flowRate: number;
    severity: AutomationCockpit.StatusLevel;
    capsules: AutomationCockpit.EdgeCapsule[];
    seenCapsuleKeys: Set<string>;
  }
  const superEdges = new Map<string, AggSuperEdge>();

  for (const e of ir.edges) {
    const vf = resolveEndpoint(e.from);
    const vt = resolveEndpoint(e.to);
    if (!vf || !vt || vf === vt) continue;

    const bothReal = !vf.startsWith('macro:') && !vt.startsWith('macro:');
    if (bothReal) {
      virtualEdges.push(e);
      if (frame?.edgePayloads?.[e.id]) {
        virtualEdgePayloads[e.id] = frame.edgePayloads[e.id];
      }
      continue;
    }

    const port = e.port ?? 'out';
    const key = `${vf}->${vt}:${port}`;
    const superId =
      port === 'rejected'
        ? `edge:macro:${vf}->${vt}:rejected`
        : `edge:macro:${vf}->${vt}`;
    let agg = superEdges.get(key);
    if (!agg) {
      agg = {
        id: superId,
        from: vf,
        to: vt,
        port,
        flowRate: 0,
        severity: 'ok',
        capsules: [],
        seenCapsuleKeys: new Set(),
      };
      superEdges.set(key, agg);
    }

    const payload = frame?.edgePayloads?.[e.id];
    if (payload) {
      agg.flowRate = Math.max(agg.flowRate, payload.flowRate);
      agg.severity = worstStatusOf(agg.severity, payload.severity);
      for (const cap of payload.capsules) {
        const ck = `${cap.entityKey}|${cap.text}`;
        if (!agg.seenCapsuleKeys.has(ck)) {
          agg.seenCapsuleKeys.add(ck);
          agg.capsules.push(cap);
        }
      }
    } else {
      agg.flowRate = Math.max(agg.flowRate, 1);
    }
  }

  for (const agg of superEdges.values()) {
    virtualEdges.push({
      id: agg.id,
      from: agg.from,
      to: agg.to,
      port: agg.port,
    });
    // Sort capsules: focused entity & highest severity first, cap at 6
    const sortedCaps = [...agg.capsules]
      .sort((a, b) => {
        const aFocus = focusEntityKey && a.entityKey === focusEntityKey ? 1 : 0;
        const bFocus = focusEntityKey && b.entityKey === focusEntityKey ? 1 : 0;
        if (bFocus !== aFocus) return bFocus - aFocus;
        return STATUS_RANK[b.severity] - STATUS_RANK[a.severity];
      })
      .slice(0, 6);

    virtualEdgePayloads[agg.id] = {
      edgeId: agg.id,
      flowRate: Math.max(1, agg.flowRate),
      severity: agg.severity,
      capsules: sortedCaps,
    };
  }

  // Keep only taps attached to currently visible real nodes
  const virtualTaps = (ir.taps ?? []).filter((t) => visibleRealNodes.has(t.nodeId));

  const virtualIr: FoldFlowIR = {
    schemaVersion: 1,
    nodes: virtualNodes,
    edges: virtualEdges,
    triggers: ir.triggers ?? [],
    taps: virtualTaps,
    suppressedSentinels: ir.suppressedSentinels ?? [],
  };

  return {
    tier: options.tier,
    expandedSubsystemIds,
    subsystems,
    virtualIr,
    macroClusters,
    nodeToSubsystem,
    virtualNodeFrames,
    virtualEdgePayloads,
    totalRawNodes,
    visibleNodes: virtualNodes.length + virtualTaps.length,
  };
}

/**
 * Computes padded architectural bounding enclosures around expanded subsystems
 * in `L1_FOCUS` (and subsystem zone bands in `L2_MICRO`).
 * Guaranteed never to intersect the central centerpiece cavity.
 */
export function computeSubsystemEnclosures(
  layout: SerpentineLayoutResult,
  foldedGraph: FoldedCockpitGraph,
): SubsystemEnclosure[] {
  if (foldedGraph.tier === 'L0_MACRO') return [];

  const targetIds =
    foldedGraph.tier === 'L1_FOCUS'
      ? foldedGraph.expandedSubsystemIds
      : foldedGraph.subsystems.map((s) => s.id);

  const subById = new Map<string, SubsystemDef>();
  for (const s of foldedGraph.subsystems) subById.set(s.id, s);

  const enclosures: SubsystemEnclosure[] = [];

  for (const subId of targetIds) {
    const sub = subById.get(subId);
    if (!sub) continue;

    const childBoxes: SerpentineNodeBox[] = [];
    const childIdSet = new Set(sub.nodeIds);
    let tapCount = 0;

    for (const box of layout.nodeList) {
      if (!box.isSideTap && childIdSet.has(box.nodeId)) {
        childBoxes.push(box);
      } else if (box.isSideTap && box.hostNodeId && childIdSet.has(box.hostNodeId)) {
        childBoxes.push(box);
        tapCount++;
      }
    }

    if (childBoxes.length === 0) continue;

    // Group boxes by band in case a custom topology spans a corner, preventing cavity overlap
    const padX = 10;
    const padTop = 22;
    const padBottom = 8;

    const buildRect = (boxes: readonly SerpentineNodeBox[]) => {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const b of boxes) {
        minX = Math.min(minX, b.x);
        minY = Math.min(minY, b.y);
        maxX = Math.max(maxX, b.x + b.w);
        maxY = Math.max(maxY, b.y + b.h);
      }
      const x = Math.max(2, round2(minX - padX));
      const y = Math.max(2, round2(minY - padTop));
      const right = Math.min(layout.viewport.width - 2, round2(maxX + padX));
      const bottom = Math.min(layout.viewport.height - 2, round2(maxY + padBottom));
      return { x, y, w: Math.max(10, round2(right - x)), h: Math.max(10, round2(bottom - y)) };
    };

    const combined = buildRect(childBoxes);
    if (!rectsOverlap(combined, layout.cavity, 0)) {
      enclosures.push({
        subsystemId: sub.id,
        code: sub.code,
        title: sub.title,
        childCount: sub.nodeIds.length,
        tapCount,
        ...combined,
      });
    } else {
      // Fallback: emit per-band enclosure segments that stay strictly clear of cavity
      const byBand = new Map<string, SerpentineNodeBox[]>();
      for (const b of childBoxes) {
        const key = b.isSideTap
          ? (b.hostNodeId ? layout.nodes[b.hostNodeId]?.band ?? b.band : b.band)
          : b.band;
        const list = byBand.get(key);
        if (list) list.push(b);
        else byBand.set(key, [b]);
      }
      for (const group of byBand.values()) {
        const r = buildRect(group);
        if (!rectsOverlap(r, layout.cavity, 0)) {
          enclosures.push({
            subsystemId: sub.id,
            code: sub.code,
            title: sub.title,
            childCount: group.filter((b) => !b.isSideTap).length,
            tapCount: group.filter((b) => b.isSideTap).length,
            ...r,
          });
        }
      }
    }
  }

  return enclosures;
}
