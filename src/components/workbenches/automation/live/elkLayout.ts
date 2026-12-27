import ELK from 'elkjs/lib/elk.bundled.js';
import {
  LANE_OF_KIND,
  LANE_ORDER,
  type AutoEdge,
  type AutoFlowIR,
  type AutoLane,
  type AutoNodeSpec,
  type AutoSysGraph,
} from '../../../../data/automation-live';

export type NodePos = { x: number; y: number; lane: AutoLane };
export type LayoutResult = {
  positions: Record<string, NodePos>;
  laneBands: { lane: AutoLane; x: number; width: number }[];
  topologySig: string;
};

const NODE_W = 268;
const NODE_H = 166;
const LANE_GAP = 128;
const ROW_GAP = 64;

const elk = new ELK();
const layoutCache = new Map<string, LayoutResult>();

export function topologySignature(nodes: { id: string; kind: string }[], edges: { id: string; from: string; to: string }[]): string {
  const n = [...nodes].map(x => `${x.id}:${x.kind}`).sort().join(',');
  const e = [...edges].map(x => `${x.id}:${x.from}>${x.to}`).sort().join(',');
  return `${n}|${e}`;
}

function laneIndexOf(kind: string): number {
  const lane = (LANE_OF_KIND as Record<string, AutoLane>)[kind] ?? 'analyze';
  const idx = LANE_ORDER.indexOf(lane);
  return idx >= 0 ? idx : 2;
}

function deterministicFallback(nodes: { id: string; kind: string }[]): LayoutResult {
  const buckets = new Map<number, { id: string; kind: string }[]>();
  for (const n of nodes) {
    const idx = laneIndexOf(n.kind);
    const list = buckets.get(idx) ?? [];
    list.push(n);
    buckets.set(idx, list);
  }
  const positions: Record<string, NodePos> = {};
  const laneBands: { lane: AutoLane; x: number; width: number }[] = [];
  for (let i = 0; i < LANE_ORDER.length; i++) {
    const lane = LANE_ORDER[i];
    const x = 40 + i * (NODE_W + LANE_GAP);
    laneBands.push({ lane, x: x - 24, width: NODE_W + 48 });
    const list = (buckets.get(i) ?? []).sort((a, b) => a.id.localeCompare(b.id));
    list.forEach((n, row) => {
      positions[n.id] = { x, y: 76 + row * (NODE_H + ROW_GAP), lane };
    });
  }
  return { positions, laneBands, topologySig: topologySignature(nodes, []) };
}

/**
 * 56 §6：固定五泳道分区的 ELK layered RIGHT 确定性布局。
 * 按 (dossierId, topologySig) 缓存；改参数、健康、Tap、缩放绝不触发布局重排。
 */
export async function computeAnatomyLayout(
  dossierId: string,
  ir: AutoFlowIR,
): Promise<LayoutResult> {
  const sig = topologySignature(ir.nodes, ir.edges);
  const key = `${dossierId}::${sig}`;
  const cached = layoutCache.get(key);
  if (cached) return cached;

  if (ir.nodes.length === 0) {
    const empty = deterministicFallback([]);
    layoutCache.set(key, empty);
    return empty;
  }

  // 先按泳道深度和 ID 做稳定排序，保证 considerModelOrder 确定性
  const sortedNodes: AutoNodeSpec[] = [...ir.nodes].sort((a, b) => {
    const la = laneIndexOf(a.kind);
    const lb = laneIndexOf(b.kind);
    return la !== lb ? la - lb : a.id.localeCompare(b.id);
  });
  const sortedEdges: AutoEdge[] = [...ir.edges].sort((a, b) => a.id.localeCompare(b.id));
  const nodeIds = new Set(sortedNodes.map(n => n.id));
  const validEdges = sortedEdges.filter(e => nodeIds.has(e.from) && nodeIds.has(e.to));

  try {
    const graph = {
      id: 'root',
      layoutOptions: {
        'elk.algorithm': 'layered',
        'elk.direction': 'RIGHT',
        'elk.partitioning.activate': 'true',
        'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
        'elk.layered.spacing.nodeNodeBetweenLayers': String(LANE_GAP),
        'elk.spacing.nodeNode': String(ROW_GAP),
        'elk.padding': '[top=72,left=48,bottom=48,right=48]',
        'elk.layered.nodePlacement.strategy': 'BRANDES_KOEPF',
      },
      children: sortedNodes.map(n => ({
        id: n.id,
        width: NODE_W,
        height: NODE_H,
        layoutOptions: {
          'elk.partitioning.partition': String(laneIndexOf(n.kind)),
          'elk.portConstraints': 'FIXED_SIDE',
        },
      })),
      edges: validEdges.map(e => ({
        id: e.id,
        sources: [e.from],
        targets: [e.to],
      })),
    };

    const laid = await elk.layout(graph);
    const positions: Record<string, NodePos> = {};
    const laneBounds = new Map<AutoLane, { minX: number; maxX: number }>();

    for (const child of laid.children ?? []) {
      const spec = sortedNodes.find(n => n.id === child.id);
      const lane = spec ? LANE_OF_KIND[spec.kind] : 'analyze';
      const x = Math.round(child.x ?? 40);
      const y = Math.round(child.y ?? 76);
      positions[child.id] = { x, y, lane };
      const b = laneBounds.get(lane);
      if (!b) laneBounds.set(lane, { minX: x, maxX: x + NODE_W });
      else {
        b.minX = Math.min(b.minX, x);
        b.maxX = Math.max(b.maxX, x + NODE_W);
      }
    }

    // 生成有序五泳道背景条
    const laneBands: { lane: AutoLane; x: number; width: number }[] = [];
    for (let i = 0; i < LANE_ORDER.length; i++) {
      const lane = LANE_ORDER[i];
      const b = laneBounds.get(lane);
      if (b) laneBands.push({ lane, x: b.minX - 24, width: b.maxX - b.minX + 48 });
    }

    const result: LayoutResult = { positions, laneBands, topologySig: sig };
    layoutCache.set(key, result);
    return result;
  } catch {
    const fb = deterministicFallback(sortedNodes);
    fb.topologySig = sig;
    layoutCache.set(key, fb);
    return fb;
  }
}

/** Batch 2：SYS-000 只读全平台脉络投影布局（复用同一套 ELK 缓存与确定性排版）。 */
export async function computeSysTopologyLayout(graph: AutoSysGraph): Promise<LayoutResult> {
  const sig = topologySignature(graph.nodes, graph.edges);
  const key = `SYS-000::${sig}`;
  const cached = layoutCache.get(key);
  if (cached) return cached;

  const benchCol = (b?: string): number => {
    switch (b) {
      case 'research': return 0;
      case 'curriculum': return 1;
      case 'exploration': return 2;
      case 'creative': return 3;
      case 'engineering': return 4;
      default: return 2;
    }
  };

  try {
    const laid = await elk.layout({
      id: 'sys-root',
      layoutOptions: {
        'elk.algorithm': 'layered',
        'elk.direction': 'RIGHT',
        'elk.partitioning.activate': 'true',
        'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
        'elk.layered.spacing.nodeNodeBetweenLayers': '116',
        'elk.spacing.nodeNode': '48',
        'elk.padding': '[top=72,left=48,bottom=48,right=48]',
      },
      children: graph.nodes.map(n => ({
        id: n.id,
        width: NODE_W,
        height: NODE_H,
        layoutOptions: { 'elk.partitioning.partition': String(benchCol(n.bench)) },
      })),
      edges: graph.edges
        .filter(e => graph.nodes.some(n => n.id === e.from) && graph.nodes.some(n => n.id === e.to))
        .map(e => ({ id: e.id, sources: [e.from], targets: [e.to] })),
    });
    const positions: Record<string, NodePos> = {};
    for (const child of laid.children ?? []) {
      const idx = Math.min(4, Math.max(0, benchCol(graph.nodes.find(n => n.id === child.id)?.bench)));
      positions[child.id] = {
        x: Math.round(child.x ?? 40),
        y: Math.round(child.y ?? 76),
        lane: LANE_ORDER[idx],
      };
    }
    const res: LayoutResult = { positions, laneBands: [], topologySig: sig };
    layoutCache.set(key, res);
    return res;
  } catch {
    return deterministicFallback(graph.nodes);
  }
}
