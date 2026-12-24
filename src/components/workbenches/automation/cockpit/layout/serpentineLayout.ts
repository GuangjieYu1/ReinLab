/**
 * Auto-Serpentine 2D Multi-Path Pipe Layout Engine for ReinLab AUTO Phase 1.
 *
 * Pipeline:
 *   1. Cavity-First Keep-Out Reservation (hero centerpiece box + clearance margin)
 *   2. Side-Tap Stripping (0px backbone displacement guarantee)
 *   3. Cycle-Safe Topological Layering + Barycenter Crossing Minimization + U/C Serpentine Folding
 *   4. Weighted 1D-VPSC Order-Preserving Spacing & Mental-Map Preservation
 *   5. 6-Track Semantic Classification & Rounded Orthogonal/Arc Pipe Routing
 *   6. Equal-Arc-Length Float32Array LUT Baking (via arcLengthLut.ts, zero DOM APIs)
 */

import type { AutomationCockpit } from '../../../../../../packages/contracts/src/automation-cockpit';
import {
  buildRoundedPipeGeometry,
  sampleLut,
  type LutSample,
  type Point2D,
} from './arcLengthLut';

export type { LutSample, Point2D };
export { sampleLut };

export type SemanticTrack = 'main' | 'fork' | 'merge' | 'side_tap' | 'skip' | 'jump';
export type SerpentineBand = 'top_lr' | 'right_tb' | 'bottom_rl' | 'left_bt' | 'tap_spur';
export type CavityAspectRatio = 'square' | 'wide';
export type LayoutDensity = AutomationCockpit.ThemeDensity;

export interface LayoutViewport {
  width: number;
  height: number;
}

export interface CavityPreference {
  aspectRatio: CavityAspectRatio;
  density: LayoutDensity;
}

/** Structural FlowIR input compatible with both @reinlab/contracts Automation.FlowIR and frontend AutoFlowIR. */
export interface LayoutFlowIR {
  nodes: ReadonlyArray<{
    id: string;
    kind: string;
    title?: string;
  }>;
  edges: ReadonlyArray<{
    id: string;
    from: string;
    to: string;
    port?: 'out' | 'rejected';
  }>;
  taps?: ReadonlyArray<{
    id: string;
    nodeId: string;
    at?: string;
    columns?: readonly string[];
  }>;
}

export interface Rect2D {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CavityRect extends Rect2D {
  /** Guaranteed keep-out bounding box including clearance margin around the centerpiece cavity. */
  keepOut: Rect2D;
  margin: number;
}

export interface SerpentineNodeBox extends AutomationCockpit.LayoutNodeBox {
  id: string;
  cx: number;
  cy: number;
  w: number;
  h: number;
  band: SerpentineBand;
  rank: number;
  /** 1-based deterministic topological execution order (sources = 1, sinks = N). */
  stepOrder: number;
  subTrack: number;
  subTrackCount: number;
  isSideTap: boolean;
  hostNodeId?: string;
  tapId?: string;
  tapAt?: string;
}

export interface SerpentinePipeRoute extends AutomationCockpit.LayoutEdgeRoute {
  id: string;
  track: SemanticTrack;
  svgPath: string;
  lutXY: Float32Array;
  lutAngle: Float32Array;
  totalLength: number;
  sampleCount: number;
  junctionPoint?: Point2D;
}

export interface SerpentineLayoutResult
  extends Omit<AutomationCockpit.SerpentineLayoutResult, 'nodes' | 'edges'> {
  viewport: LayoutViewport;
  cavity: CavityRect;
  nodes: Record<string, SerpentineNodeBox>;
  nodeList: SerpentineNodeBox[];
  edges: Record<string, SerpentinePipeRoute>;
  pipes: SerpentinePipeRoute[];
  shape: 'u_shape' | 'c_shape' | 'full_loop';
  backboneSignature: string;
}

interface DensityMetrics {
  outerPadX: number;
  outerPadY: number;
  baseNodeW: number;
  baseNodeH: number;
  minGapX: number;
  minGapY: number;
  cavityScale: number;
  cavityMargin: number;
}

const DENSITY_METRICS: Record<LayoutDensity, DensityMetrics> = {
  war_room: {
    outerPadX: 30,
    outerPadY: 20,
    baseNodeW: 158,
    baseNodeH: 64,
    minGapX: 18,
    minGapY: 12,
    cavityScale: 0.94,
    cavityMargin: 20,
  },
  balanced: {
    outerPadX: 34,
    outerPadY: 22,
    baseNodeW: 166,
    baseNodeH: 68,
    minGapX: 22,
    minGapY: 14,
    cavityScale: 1.0,
    cavityMargin: 24,
  },
  editorial_calm: {
    outerPadX: 38,
    outerPadY: 24,
    baseNodeW: 172,
    baseNodeH: 72,
    minGapX: 26,
    minGapY: 16,
    cavityScale: 0.92,
    cavityMargin: 26,
  },
};

// ── 1. Geometry Helpers ─────────────────────────────────────────────────────

export function rectsOverlap(a: Rect2D, b: Rect2D, pad = 0): boolean {
  return (
    a.x < b.x + b.w + pad &&
    a.x + a.w + pad > b.x &&
    a.y < b.y + b.h + pad &&
    a.y + a.h + pad > b.y
  );
}

/**
 * Exact Liang-Barsky test: returns true if segment AB intersects open/closed rectangle `rect`.
 */
export function segmentIntersectsRect(a: Point2D, b: Point2D, rect: Rect2D, pad = 0): boolean {
  const minX = rect.x - pad;
  const maxX = rect.x + rect.w + pad;
  const minY = rect.y - pad;
  const maxY = rect.y + rect.h + pad;

  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let t0 = 0;
  let t1 = 1;

  const checks: [number, number][] = [
    [-dx, a.x - minX],
    [dx, maxX - a.x],
    [-dy, a.y - minY],
    [dy, maxY - a.y],
  ];

  for (const [p, q] of checks) {
    if (Math.abs(p) < 1e-9) {
      if (q < 0) return false;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
    }
  }
  return t0 <= t1;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

// ── 2. Cavity-First Keep-Out Reservation ────────────────────────────────────

function reserveCentralCavity(
  viewport: LayoutViewport,
  pref: CavityPreference,
  metrics: DensityMetrics,
  highDensityHints?: { isHighDensity: boolean; maxRankWidth: number },
): CavityRect {
  const W = Math.max(480, viewport.width);
  const H = Math.max(320, viewport.height);
  const isHighDensity = highDensityHints?.isHighDensity ?? false;
  const maxRankWidth = highDensityHints?.maxRankWidth ?? 1;

  if (isHighDensity) {
    // High-density 13+ node flows: keep cavity prominent (~224–250px) while guaranteeing
    // enough vertical top/bottom corridor height for 3-high parallel stacks and wide flanks for 2x2 quads.
    const margin = H >= 560 ? 14 : 12;
    const outerY = H >= 560 ? 8 : 6;
    const neededCorridorH = maxRankWidth >= 3 ? (H >= 570 ? 172 : 162) : 132;
    const maxCavityH = Math.max(136, H - 2 * (outerY + margin + neededCorridorH));
    const h = Math.round(clamp(H * 0.34, 144, maxCavityH));

    const targetW = pref.aspectRatio === 'wide' ? clamp(h * 1.38, 224, 255) : clamp(h * 1.24, 220, 248);
    const maxCavityW = Math.max(180, Math.min(255, W - 2 * (24 + margin + 320)));
    const w = Math.round(clamp(targetW, 210, Math.max(210, maxCavityW)));

    const x = Math.round((W - w) * 0.5);
    const y = Math.round((H - h) * 0.5);

    return {
      x,
      y,
      w,
      h,
      margin,
      keepOut: {
        x: x - margin,
        y: y - margin,
        w: w + margin * 2,
        h: h + margin * 2,
      },
    };
  }

  const margin = Math.round(
    clamp(Math.min(metrics.cavityMargin, Math.min(W, H) * 0.042), 14, 30),
  );

  // Reserve guaranteed top & bottom corridor height + flank room
  const maxCavityH = Math.max(104, H - 2 * (metrics.outerPadY + margin + 96));
  const targetH = clamp(H * 0.36 * metrics.cavityScale, 120, 260);
  const h = Math.round(Math.min(targetH, maxCavityH));

  const aspectFactor = pref.aspectRatio === 'wide' ? 1.52 : 1.06;
  const maxCavityW = Math.max(
    120,
    Math.min(W * (pref.aspectRatio === 'wide' ? 0.41 : 0.33), W - 2 * (metrics.outerPadX + margin + 124)),
  );
  const w = Math.round(clamp(h * aspectFactor, 120, maxCavityW));

  const x = Math.round((W - w) * 0.5);
  const y = Math.round((H - h) * 0.5);

  return {
    x,
    y,
    w,
    h,
    margin,
    keepOut: {
      x: x - margin,
      y: y - margin,
      w: w + margin * 2,
      h: h + margin * 2,
    },
  };
}

// ── 3. Weighted 1D-VPSC (Pool-Adjacent-Violators Projector) ─────────────────

export interface VpscItem {
  id: string;
  desired: number;
  size: number;
  weight: number;
}

/**
 * Exact O(n) 1D-VPSC quadratic projector minimizing sum(w_i * (x_i - desired_i)^2)
 * subject to x_{i+1} - x_i >= 0.5*s_i + 0.5*s_{i+1} + minGap and box bounds [minBound, maxBound].
 */
export function project1DVpsc(
  items: readonly VpscItem[],
  minGap: number,
  minBound: number,
  maxBound: number,
): number[] {
  const n = items.length;
  if (n === 0) return [];

  const totalSize = items.reduce((acc, it) => acc + it.size, 0);
  const span = Math.max(1, maxBound - minBound);
  // If requested gap slightly exceeds available span, tighten gap cleanly while keeping >= 0
  const maxFeasibleGap = n > 1 ? Math.max(0, (span - totalSize) / (n - 1)) : 0;
  const gap = Math.min(minGap, maxFeasibleGap);

  if (n === 1) {
    const half = items[0].size * 0.5;
    return [clamp(items[0].desired, minBound + half, maxBound - half)];
  }

  // Offset transformation: pos[i] = z[i] + offset[i] turns separation into monotonicity z[i+1] >= z[i]
  const offsets = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    offsets[i] = offsets[i - 1] + 0.5 * items[i - 1].size + 0.5 * items[i].size + gap;
  }

  // Pool-Adjacent-Violators (exact weighted isotonic regression)
  interface Block {
    start: number;
    end: number;
    weightSum: number;
    weightedSum: number;
  }
  const stack: Block[] = [];
  for (let i = 0; i < n; i++) {
    const w = Math.max(1e-3, items[i].weight);
    const zDes = items[i].desired - offsets[i];
    stack.push({ start: i, end: i, weightSum: w, weightedSum: w * zDes });
    while (stack.length >= 2) {
      const curr = stack[stack.length - 1];
      const prev = stack[stack.length - 2];
      if (prev.weightedSum / prev.weightSum > curr.weightedSum / curr.weightSum) {
        prev.end = curr.end;
        prev.weightSum += curr.weightSum;
        prev.weightedSum += curr.weightedSum;
        stack.pop();
      } else {
        break;
      }
    }
  }

  const pos = new Array<number>(n);
  for (const blk of stack) {
    const meanZ = blk.weightedSum / blk.weightSum;
    for (let i = blk.start; i <= blk.end; i++) {
      pos[i] = meanZ + offsets[i];
    }
  }

  // Project onto box constraints [minBound + half_0, maxBound - half_{n-1}] preserving order & gaps
  const leftLimit = minBound + items[0].size * 0.5;
  const rightLimit = maxBound - items[n - 1].size * 0.5;

  if (pos[0] < leftLimit) {
    pos[0] = leftLimit;
    for (let i = 1; i < n; i++) {
      const minNext = pos[i - 1] + 0.5 * items[i - 1].size + 0.5 * items[i].size + gap;
      if (pos[i] < minNext) pos[i] = minNext;
    }
  }

  if (pos[n - 1] > rightLimit) {
    pos[n - 1] = rightLimit;
    for (let i = n - 2; i >= 0; i--) {
      const maxPrev = pos[i + 1] - (0.5 * items[i].size + 0.5 * items[i + 1].size + gap);
      if (pos[i] > maxPrev) pos[i] = maxPrev;
    }
  }

  // Final safety clamp for extreme degenerate viewports
  if (pos[0] < leftLimit) {
    const step = (rightLimit - leftLimit) / Math.max(1, n - 1);
    for (let i = 0; i < n; i++) {
      pos[i] = leftLimit + step * i;
    }
  }

  return pos;
}

// ── 4. Cycle-Safe Topological Layering & Barycenter Ordering ────────────────

interface BackboneGraph {
  nodeIds: string[];
  nodeMap: Map<string, { id: string; kind: string; title: string; orderIdx: number }>;
  edges: Array<{ id: string; from: string; to: string; port: 'out' | 'rejected'; isBackEdge: boolean }>;
  rankOf: Map<string, number>;
  ranks: string[][];
}

function buildTopologicalLayers(ir: LayoutFlowIR): BackboneGraph {
  // Strip any virtual side-tap nodes before backbone DAG processing
  const nodeMap = new Map<string, { id: string; kind: string; title: string; orderIdx: number }>();
  const nodeIds: string[] = [];
  ir.nodes.forEach((n, idx) => {
    if (n.id.startsWith('tap:')) return;
    if (!nodeMap.has(n.id)) {
      nodeIds.push(n.id);
      nodeMap.set(n.id, { id: n.id, kind: n.kind, title: n.title ?? n.id, orderIdx: idx });
    }
  });

  const validEdges: Array<{ id: string; from: string; to: string; port: 'out' | 'rejected'; isBackEdge: boolean }> = [];
  const adj = new Map<string, number[]>();
  for (const id of nodeIds) adj.set(id, []);

  for (const e of ir.edges) {
    if (e.from === e.to) continue;
    if (!nodeMap.has(e.from) || !nodeMap.has(e.to)) continue;
    const idx = validEdges.length;
    validEdges.push({
      id: e.id,
      from: e.from,
      to: e.to,
      port: e.port ?? 'out',
      isBackEdge: false,
    });
    adj.get(e.from)!.push(idx);
  }

  // Cycle-safe DFS back-edge detection (0=unvisited, 1=visiting, 2=done)
  const color = new Map<string, number>();
  for (const id of nodeIds) color.set(id, 0);

  const dfs = (u: string) => {
    color.set(u, 1);
    for (const eIdx of adj.get(u)!) {
      const edge = validEdges[eIdx];
      const c = color.get(edge.to)!;
      if (c === 1) {
        edge.isBackEdge = true;
      } else if (c === 0) {
        dfs(edge.to);
      }
    }
    color.set(u, 2);
  };

  for (const id of nodeIds) {
    if (color.get(id) === 0) dfs(id);
  }

  // Longest-path topological rank assignment on DAG edges
  const inDeg = new Map<string, number>();
  const dagOut = new Map<string, string[]>();
  const dagIn = new Map<string, string[]>();
  for (const id of nodeIds) {
    inDeg.set(id, 0);
    dagOut.set(id, []);
    dagIn.set(id, []);
  }
  for (const e of validEdges) {
    if (e.isBackEdge) continue;
    dagOut.get(e.from)!.push(e.to);
    dagIn.get(e.to)!.push(e.from);
    inDeg.set(e.to, (inDeg.get(e.to) ?? 0) + 1);
  }

  const queue: string[] = [];
  for (const id of nodeIds) {
    if (inDeg.get(id) === 0) queue.push(id);
  }

  const rankOf = new Map<string, number>();
  for (const id of nodeIds) rankOf.set(id, 0);

  let qHead = 0;
  while (qHead < queue.length) {
    const u = queue[qHead++];
    const rU = rankOf.get(u)!;
    for (const v of dagOut.get(u)!) {
      if (rU + 1 > rankOf.get(v)!) {
        rankOf.set(v, rU + 1);
      }
      const rem = inDeg.get(v)! - 1;
      inDeg.set(v, rem);
      if (rem === 0) queue.push(v);
    }
  }

  // Pull pure sources forward if all their children sit at rank >= 2 (avoids stretched source edges)
  for (const id of nodeIds) {
    if (dagIn.get(id)!.length === 0 && dagOut.get(id)!.length > 0) {
      let minChildRank = Infinity;
      for (const v of dagOut.get(id)!) {
        minChildRank = Math.min(minChildRank, rankOf.get(v)!);
      }
      if (Number.isFinite(minChildRank) && minChildRank > 1) {
        rankOf.set(id, minChildRank - 1);
      }
    }
  }

  // Group into dense rank buckets [0..maxRank]
  const rawBuckets = new Map<number, string[]>();
  for (const id of nodeIds) {
    const r = rankOf.get(id)!;
    const list = rawBuckets.get(r);
    if (list) list.push(id);
    else rawBuckets.set(r, [id]);
  }
  const sortedKeys = [...rawBuckets.keys()].sort((a, b) => a - b);
  const ranks: string[][] = sortedKeys.map((k, denseRank) => {
    const ids = rawBuckets.get(k)!;
    for (const id of ids) rankOf.set(id, denseRank);
    return ids;
  });

  // Two-pass barycenter ordering within each rank to prevent parallel branch crossings
  const posInRank = new Map<string, number>();
  const syncPos = () => {
    for (const bucket of ranks) {
      bucket.forEach((id, i) => posInRank.set(id, i));
    }
  };
  syncPos();

  for (let pass = 0; pass < 2; pass++) {
    // Forward pass (align by parents)
    for (let r = 1; r < ranks.length; r++) {
      ranks[r].sort((a, b) => {
        const pa = dagIn.get(a)!;
        const pb = dagIn.get(b)!;
        const ba = pa.length > 0 ? pa.reduce((s, p) => s + (posInRank.get(p) ?? 0), 0) / pa.length : nodeMap.get(a)!.orderIdx;
        const bb = pb.length > 0 ? pb.reduce((s, p) => s + (posInRank.get(p) ?? 0), 0) / pb.length : nodeMap.get(b)!.orderIdx;
        if (Math.abs(ba - bb) > 1e-6) return ba - bb;
        return nodeMap.get(a)!.orderIdx - nodeMap.get(b)!.orderIdx;
      });
      syncPos();
    }
    // Backward pass (align by children)
    for (let r = ranks.length - 2; r >= 0; r--) {
      ranks[r].sort((a, b) => {
        const ca = dagOut.get(a)!;
        const cb = dagOut.get(b)!;
        const ba = ca.length > 0 ? ca.reduce((s, c) => s + (posInRank.get(c) ?? 0), 0) / ca.length : nodeMap.get(a)!.orderIdx;
        const bb = cb.length > 0 ? cb.reduce((s, c) => s + (posInRank.get(c) ?? 0), 0) / cb.length : nodeMap.get(b)!.orderIdx;
        if (Math.abs(ba - bb) > 1e-6) return ba - bb;
        return nodeMap.get(a)!.orderIdx - nodeMap.get(b)!.orderIdx;
      });
      syncPos();
    }
  }

  return { nodeIds, nodeMap, edges: validEdges, rankOf, ranks };
}

// ── 5. Serpentine Band Partitioning (U-Shape / C-Shape / Full Loop) ─────────

interface BandAssignment {
  shape: 'u_shape' | 'c_shape' | 'full_loop';
  bandRanks: Record<Exclude<SerpentineBand, 'tap_spur'>, number[]>;
}

function assignRanksToBands(
  ranks: readonly string[][],
  totalNodes: number,
  previousLayout?: SerpentineLayoutResult,
): BandAssignment {
  const R = ranks.length;
  const empty: BandAssignment['bandRanks'] = {
    top_lr: [],
    right_tb: [],
    bottom_rl: [],
    left_bt: [],
  };

  if (R === 0) return { shape: 'u_shape', bandRanks: empty };
  if (R === 1 || totalNodes <= 2) {
    empty.top_lr = Array.from({ length: R }, (_, i) => i);
    return { shape: 'u_shape', bandRanks: empty };
  }

  const prevBandOf = (nodeId: string): SerpentineBand | undefined =>
    previousLayout?.nodes[nodeId]?.band;

  const mentalPenalty = (rankIdx: number, targetBand: SerpentineBand): number => {
    if (!previousLayout) return 0;
    let mismatches = 0;
    for (const id of ranks[rankIdx]) {
      const prev = prevBandOf(id);
      if (prev && prev !== targetBand) mismatches++;
    }
    return mismatches * 2.4;
  };

  const rankSizes = ranks.map((r) => r.length);
  const sumRange = (a: number, b: number) => {
    let s = 0;
    for (let i = a; i < b; i++) s += rankSizes[i];
    return s;
  };

  // 1-7 backbone nodes -> U-shape (top_lr -> bottom_rl)
  if (totalNodes <= 7 || R === 2) {
    let bestSplit = Math.ceil(R / 2);
    let bestCost = Infinity;
    for (let s = 1; s < R; s++) {
      const topN = sumRange(0, s);
      const botN = sumRange(s, R);
      // Slight preference for top >= bottom on exact tie
      const balanceCost = Math.abs(topN - botN) + (topN < botN ? 0.25 : 0);
      let mCost = 0;
      for (let i = 0; i < s; i++) mCost += mentalPenalty(i, 'top_lr');
      for (let i = s; i < R; i++) mCost += mentalPenalty(i, 'bottom_rl');
      const cost = balanceCost + mCost;
      if (cost < bestCost) {
        bestCost = cost;
        bestSplit = s;
      }
    }
    for (let i = 0; i < bestSplit; i++) empty.top_lr.push(i);
    for (let i = bestSplit; i < R; i++) empty.bottom_rl.push(i);
    return { shape: 'u_shape', bandRanks: empty };
  }

  // 8-12 backbone nodes (or R === 3) -> C-shape (top_lr -> right_tb -> bottom_rl)
  if (totalNodes <= 12 || R === 3) {
    let bestS1 = 1;
    let bestS2 = 2;
    let bestCost = Infinity;
    const targetTop = totalNodes * 0.42;
    const targetRight = totalNodes * 0.18;
    const targetBot = totalNodes * 0.40;

    for (let s1 = 1; s1 <= R - 2; s1++) {
      for (let s2 = s1 + 1; s2 <= R - 1; s2++) {
        // Keep right_tb concise (1..2 ranks unless R is huge)
        const rightRankCount = s2 - s1;
        if (rightRankCount > 2 && R <= 9) continue;

        const topN = sumRange(0, s1);
        const rightN = sumRange(s1, s2);
        const botN = sumRange(s2, R);

        // Prefer single-node ranks on right flank for clean visual symmetry
        let flankCrowdPenalty = 0;
        for (let i = s1; i < s2; i++) {
          if (rankSizes[i] > 1) flankCrowdPenalty += (rankSizes[i] - 1) * 0.9;
        }

        const balanceCost =
          Math.abs(topN - targetTop) * 0.9 +
          Math.abs(rightN - targetRight) * 1.2 +
          Math.abs(botN - targetBot) * 0.9 +
          flankCrowdPenalty;

        let mCost = 0;
        for (let i = 0; i < s1; i++) mCost += mentalPenalty(i, 'top_lr');
        for (let i = s1; i < s2; i++) mCost += mentalPenalty(i, 'right_tb');
        for (let i = s2; i < R; i++) mCost += mentalPenalty(i, 'bottom_rl');

        const cost = balanceCost + mCost;
        if (cost < bestCost) {
          bestCost = cost;
          bestS1 = s1;
          bestS2 = s2;
        }
      }
    }

    for (let i = 0; i < bestS1; i++) empty.top_lr.push(i);
    for (let i = bestS1; i < bestS2; i++) empty.right_tb.push(i);
    for (let i = bestS2; i < R; i++) empty.bottom_rl.push(i);
    return { shape: 'c_shape', bandRanks: empty };
  }

  // >12 backbone nodes & R >= 4 -> Full Serpentine Loop (top_lr -> right_tb -> bottom_rl -> left_bt)
  let bestS1 = 1;
  let bestS2 = 2;
  let bestS3 = 3;
  let bestCost = Infinity;
  const targetTop = totalNodes * 0.34;
  const targetRight = totalNodes * 0.16;
  const targetBot = totalNodes * 0.34;
  const targetLeft = totalNodes * 0.16;

  for (let s1 = 1; s1 <= R - 3; s1++) {
    for (let s2 = s1 + 1; s2 <= R - 2; s2++) {
      if (s2 - s1 > 3) continue;
      for (let s3 = s2 + 1; s3 <= R - 1; s3++) {
        if (R - s3 > 3) continue;
        const topN = sumRange(0, s1);
        const rightN = sumRange(s1, s2);
        const botN = sumRange(s2, s3);
        const leftN = sumRange(s3, R);

        // Wide parallel ranks (>= 4 nodes) belong in vertical flanks (2x2 quad grids) rather than
        // vertical stacking inside thin horizontal top/bottom bands.
        let wideHorizontalPenalty = 0;
        for (let i = 0; i < s1; i++) {
          if (rankSizes[i] >= 4) wideHorizontalPenalty += (rankSizes[i] - 3) * 6.5;
        }
        for (let i = s2; i < s3; i++) {
          if (rankSizes[i] >= 4) wideHorizontalPenalty += (rankSizes[i] - 3) * 6.5;
        }

        const balanceCost =
          Math.abs(topN - targetTop) +
          Math.abs(rightN - targetRight) * 1.15 +
          Math.abs(botN - targetBot) +
          Math.abs(leftN - targetLeft) * 1.15 +
          wideHorizontalPenalty;

        let mCost = 0;
        for (let i = 0; i < s1; i++) mCost += mentalPenalty(i, 'top_lr');
        for (let i = s1; i < s2; i++) mCost += mentalPenalty(i, 'right_tb');
        for (let i = s2; i < s3; i++) mCost += mentalPenalty(i, 'bottom_rl');
        for (let i = s3; i < R; i++) mCost += mentalPenalty(i, 'left_bt');

        const cost = balanceCost + mCost;
        if (cost < bestCost) {
          bestCost = cost;
          bestS1 = s1;
          bestS2 = s2;
          bestS3 = s3;
        }
      }
    }
  }

  for (let i = 0; i < bestS1; i++) empty.top_lr.push(i);
  for (let i = bestS1; i < bestS2; i++) empty.right_tb.push(i);
  for (let i = bestS2; i < bestS3; i++) empty.bottom_rl.push(i);
  for (let i = bestS3; i < R; i++) empty.left_bt.push(i);
  return { shape: 'full_loop', bandRanks: empty };
}

// ── 6. Band Node Placement with 1D-VPSC & Sub-Track Splitting ───────────────

function attentionTierOf(kind: string, isSideTap: boolean): AutomationCockpit.AttentionTier {
  if (isSideTap) return 'reference';
  if (kind === 'alert_sink' || kind === 'rule_eval') return 'critical';
  if (kind === 'source_http' || kind === 'source_table' || kind === 'source_sys_events') return 'hero';
  return 'flow';
}

function layoutHorizontalBand(
  band: 'top_lr' | 'bottom_rl',
  rankIndices: readonly number[],
  graph: BackboneGraph,
  stepOrderOf: ReadonlyMap<string, number>,
  viewport: LayoutViewport,
  cavity: CavityRect,
  metrics: DensityMetrics,
  rowIndex: number,
  rightPadOverride?: number,
  previousLayout?: SerpentineLayoutResult,
): { boxes: SerpentineNodeBox[]; rowBand: AutomationCockpit.LayoutRowBand } {
  const direction: 'ltr' | 'rtl' = band === 'top_lr' ? 'ltr' : 'rtl';
  const yMin = band === 'top_lr' ? metrics.outerPadY : cavity.keepOut.y + cavity.keepOut.h;
  const yMax = band === 'top_lr' ? cavity.keepOut.y : viewport.height - metrics.outerPadY;
  const availH = Math.max(40, yMax - yMin);

  const xMin = metrics.outerPadX;
  const xMax = viewport.width - (rightPadOverride ?? metrics.outerPadX);
  const availW = Math.max(120, xMax - xMin);

  const cols = rankIndices.length;
  if (cols === 0) {
    return {
      boxes: [],
      rowBand: { row: rowIndex, direction, y: yMin, height: availH, nodeIds: [] },
    };
  }

  // Adaptive node width so all columns fit cleanly inside [xMin, xMax]
  let gapX = metrics.minGapX;
  let nodeW = Math.min(metrics.baseNodeW, Math.floor((availW - (cols - 1) * gapX) / cols));
  if (nodeW < 92) {
    gapX = Math.max(8, Math.floor((availW - cols * 92) / Math.max(1, cols - 1)));
    nodeW = Math.max(64, Math.floor((availW - (cols - 1) * gapX) / cols));
  }

  // Order ranks left-to-right on screen: top_lr is ascending, bottom_rl is descending
  const screenOrderRanks = band === 'top_lr' ? [...rankIndices] : [...rankIndices].reverse();

  // Compute ideal evenly-spaced centers along X, blended with previousLayout anchors if surviving
  const vpscItems: VpscItem[] = screenOrderRanks.map((rankIdx, colPos) => {
    const uniformX =
      cols === 1
        ? (xMin + xMax) * 0.5
        : xMin + nodeW * 0.5 + (colPos / (cols - 1)) * (availW - nodeW);

    const ids = graph.ranks[rankIdx];
    let prevSum = 0;
    let prevCnt = 0;
    if (previousLayout) {
      for (const id of ids) {
        const prev = previousLayout.nodes[id];
        if (prev && prev.band === band) {
          prevSum += prev.cx;
          prevCnt++;
        }
      }
    }

    const desired =
      prevCnt > 0
        ? clamp(prevSum / prevCnt, xMin + nodeW * 0.5, xMax - nodeW * 0.5)
        : uniformX;

    return {
      id: `rank:${rankIdx}`,
      desired,
      size: nodeW,
      weight: prevCnt > 0 ? 2.2 : 1.0,
    };
  });

  const projectedX = project1DVpsc(vpscItems, gapX, xMin, xMax);

  const boxes: SerpentineNodeBox[] = [];
  const rowNodeIds: string[] = [];

  screenOrderRanks.forEach((rankIdx, colPos) => {
    const cx = round2(projectedX[colPos]);
    const ids = graph.ranks[rankIdx];
    const k = ids.length;
    const minSubGap = k >= 3 ? 5 : 6;
    const subGap =
      k > 1 ? clamp(Math.floor((availH - k * 52) / (k - 1)), minSubGap, metrics.minGapY) : 0;
    const nodeH =
      k === 1
        ? Math.min(metrics.baseNodeH, Math.max(36, Math.floor(availH - 4)))
        : Math.min(metrics.baseNodeH, Math.max(34, Math.floor((availH - (k - 1) * subGap - 2) / k)));
    const totalStackH = k * nodeH + (k - 1) * subGap;
    const startY = yMin + (availH - totalStackH) * 0.5;

    ids.forEach((nodeId, subIdx) => {
      const meta = graph.nodeMap.get(nodeId)!;
      const y = round2(startY + subIdx * (nodeH + subGap));
      const x = round2(cx - nodeW * 0.5);
      const cy = round2(y + nodeH * 0.5);
      rowNodeIds.push(nodeId);
      boxes.push({
        id: nodeId,
        nodeId,
        row: rowIndex,
        col: colPos,
        direction,
        x,
        y,
        width: nodeW,
        height: nodeH,
        w: nodeW,
        h: nodeH,
        cx,
        cy,
        tier: attentionTierOf(meta.kind, false),
        lane: k > 1 ? 'branch' : 'main',
        band,
        rank: rankIdx,
        stepOrder: stepOrderOf.get(nodeId) ?? 1,
        subTrack: subIdx,
        subTrackCount: k,
        isSideTap: false,
      });
    });
  });

  // Order rowBand.nodeIds in topological flow order (ascending stepOrder)
  const flowSortedIds = [...boxes]
    .sort((a, b) => a.stepOrder - b.stepOrder)
    .map((b) => b.nodeId);

  return {
    boxes,
    rowBand: {
      row: rowIndex,
      direction,
      y: round2(yMin),
      height: round2(availH),
      nodeIds: flowSortedIds.length > 0 ? flowSortedIds : rowNodeIds,
    },
  };
}

function layoutVerticalFlankBand(
  band: 'right_tb' | 'left_bt',
  rankIndices: readonly number[],
  graph: BackboneGraph,
  stepOrderOf: ReadonlyMap<string, number>,
  viewport: LayoutViewport,
  cavity: CavityRect,
  metrics: DensityMetrics,
  rowIndex: number,
  rightPadOverride?: number,
  previousLayout?: SerpentineLayoutResult,
): { boxes: SerpentineNodeBox[]; rowBand: AutomationCockpit.LayoutRowBand } {
  const direction: 'ltr' | 'rtl' = band === 'right_tb' ? 'ltr' : 'rtl';
  const yMin = cavity.keepOut.y;
  const yMax = cavity.keepOut.y + cavity.keepOut.h;
  const availH = Math.max(60, yMax - yMin);

  const xMin = band === 'right_tb' ? cavity.keepOut.x + cavity.keepOut.w : metrics.outerPadX;
  const xMax =
    band === 'right_tb' ? viewport.width - (rightPadOverride ?? metrics.outerPadX) : cavity.keepOut.x;
  const availW = Math.max(96, xMax - xMin);

  if (rankIndices.length === 0) {
    return {
      boxes: [],
      rowBand: { row: rowIndex, direction, y: yMin, height: availH, nodeIds: [] },
    };
  }

  // Top-to-bottom on screen: right_tb is ascending rank, left_bt is descending rank
  const screenOrderRanks = band === 'right_tb' ? [...rankIndices] : [...rankIndices].reverse();
  const maxSubInBand = Math.max(...screenOrderRanks.map((r) => graph.ranks[r].length));

  // Decide layout geometry inside flank:
  // (a) 2-column x N-row symmetrical grid when a single wide parallel rank (3+ nodes) occupies the flank
  // (b) Horizontal sub-columns when availW fits all parallel nodes side-by-side
  // (c) Vertical 1D-VPSC fallback for narrow viewports
  const minSubColW = 104;
  const subColGap = 10;
  const useFlankQuadGrid =
    screenOrderRanks.length === 1 &&
    maxSubInBand >= 3 &&
    availW >= 2 * 116 + 14 &&
    availH >= Math.ceil(maxSubInBand / 2) * 48 + (Math.ceil(maxSubInBand / 2) - 1) * 8;
  const canSplitHorizontally =
    !useFlankQuadGrid &&
    (maxSubInBand === 1 || availW >= maxSubInBand * minSubColW + (maxSubInBand - 1) * subColGap);

  const boxes: SerpentineNodeBox[] = [];
  const rowNodeIds: string[] = [];

  if (useFlankQuadGrid) {
    const rankIdx = screenOrderRanks[0];
    const ids = graph.ranks[rankIdx];
    const k = ids.length;
    const gridCols = 2;
    const gridRows = Math.ceil(k / gridCols);
    const colGap = clamp(Math.floor((availW - gridCols * metrics.baseNodeW) * 0.35), 12, 22);
    const rowGap = clamp(Math.floor((availH - gridRows * metrics.baseNodeH) * 0.35), 10, 20);
    const nodeW = Math.min(metrics.baseNodeW, Math.max(108, Math.floor((availW - (gridCols - 1) * colGap - 6) / gridCols)));
    const nodeH = Math.min(metrics.baseNodeH, Math.max(44, Math.floor((availH - (gridRows - 1) * rowGap - 6) / gridRows)));

    const totalGridW = gridCols * nodeW + (gridCols - 1) * colGap;
    const totalGridH = gridRows * nodeH + (gridRows - 1) * rowGap;
    const startX = xMin + (availW - totalGridW) * 0.5;
    const startY = yMin + (availH - totalGridH) * 0.5;

    ids.forEach((nodeId, idx) => {
      const meta = graph.nodeMap.get(nodeId)!;
      const gRow = Math.floor(idx / gridCols);
      const gCol = idx % gridCols;
      const rowItemCount = gRow === gridRows - 1 ? k - gRow * gridCols : gridCols;
      const rowOffsetX = rowItemCount < gridCols ? ((gridCols - rowItemCount) * (nodeW + colGap)) * 0.5 : 0;

      const x = round2(startX + rowOffsetX + gCol * (nodeW + colGap));
      const y = round2(startY + gRow * (nodeH + rowGap));
      const cx = round2(x + nodeW * 0.5);
      const cy = round2(y + nodeH * 0.5);
      rowNodeIds.push(nodeId);
      boxes.push({
        id: nodeId,
        nodeId,
        row: rowIndex,
        col: idx,
        direction,
        x,
        y,
        width: nodeW,
        height: nodeH,
        w: nodeW,
        h: nodeH,
        cx,
        cy,
        tier: attentionTierOf(meta.kind, false),
        lane: 'branch',
        band,
        rank: rankIdx,
        stepOrder: stepOrderOf.get(nodeId) ?? 1,
        subTrack: idx,
        subTrackCount: k,
        isSideTap: false,
      });
    });
  } else if (canSplitHorizontally) {
    const slotCount = screenOrderRanks.length;
    let gapY = metrics.minGapY;
    let nodeH = Math.min(metrics.baseNodeH, Math.floor((availH - (slotCount - 1) * gapY) / slotCount));
    if (nodeH < 44) {
      gapY = Math.max(6, Math.floor((availH - slotCount * 44) / Math.max(1, slotCount - 1)));
      nodeH = Math.max(34, Math.floor((availH - (slotCount - 1) * gapY) / slotCount));
    }

    const vpscItems: VpscItem[] = screenOrderRanks.map((rankIdx, slotPos) => {
      const uniformY =
        slotCount === 1
          ? (yMin + yMax) * 0.5
          : yMin + nodeH * 0.5 + (slotPos / (slotCount - 1)) * (availH - nodeH);
      const ids = graph.ranks[rankIdx];
      let prevSum = 0;
      let prevCnt = 0;
      if (previousLayout) {
        for (const id of ids) {
          const prev = previousLayout.nodes[id];
          if (prev && prev.band === band) {
            prevSum += prev.cy;
            prevCnt++;
          }
        }
      }
      const desired =
        prevCnt > 0
          ? clamp(prevSum / prevCnt, yMin + nodeH * 0.5, yMax - nodeH * 0.5)
          : uniformY;
      return { id: `flankRank:${rankIdx}`, desired, size: nodeH, weight: prevCnt > 0 ? 2.2 : 1.0 };
    });

    const projectedY = project1DVpsc(vpscItems, gapY, yMin, yMax);

    screenOrderRanks.forEach((rankIdx, slotPos) => {
      const cy = round2(projectedY[slotPos]);
      const ids = graph.ranks[rankIdx];
      const k = ids.length;
      const nodeW =
        k === 1
          ? Math.min(metrics.baseNodeW, Math.floor(availW - 4))
          : Math.min(metrics.baseNodeW, Math.floor((availW - (k - 1) * subColGap - 4) / k));
      const totalStackW = k * nodeW + (k - 1) * subColGap;
      const startX = xMin + (availW - totalStackW) * 0.5;

      ids.forEach((nodeId, subIdx) => {
        const meta = graph.nodeMap.get(nodeId)!;
        const x = round2(startX + subIdx * (nodeW + subColGap));
        const y = round2(cy - nodeH * 0.5);
        const cx = round2(x + nodeW * 0.5);
        rowNodeIds.push(nodeId);
        boxes.push({
          id: nodeId,
          nodeId,
          row: rowIndex,
          col: slotPos,
          direction,
          x,
          y,
          width: nodeW,
          height: nodeH,
          w: nodeW,
          h: nodeH,
          cx,
          cy,
          tier: attentionTierOf(meta.kind, false),
          lane: k > 1 ? 'branch' : 'main',
          band,
          rank: rankIdx,
          stepOrder: stepOrderOf.get(nodeId) ?? 1,
          subTrack: subIdx,
          subTrackCount: k,
          isSideTap: false,
        });
      });
    });
  } else {
    // Narrow flank fallback: flatten nodes vertically via 1D-VPSC so zero overlap is guaranteed
    const flatNodes: Array<{ nodeId: string; rankIdx: number; subIdx: number; subCount: number }> = [];
    for (const rankIdx of screenOrderRanks) {
      const ids = graph.ranks[rankIdx];
      ids.forEach((nodeId, subIdx) => {
        flatNodes.push({ nodeId, rankIdx, subIdx, subCount: ids.length });
      });
    }
    const count = flatNodes.length;
    let gapY = Math.min(metrics.minGapY, 10);
    let nodeH = Math.min(metrics.baseNodeH, Math.floor((availH - (count - 1) * gapY) / count));
    if (nodeH < 36) {
      gapY = Math.max(4, Math.floor((availH - count * 36) / Math.max(1, count - 1)));
      nodeH = Math.max(28, Math.floor((availH - (count - 1) * gapY) / count));
    }
    const nodeW = Math.min(metrics.baseNodeW, Math.floor(availW - 4));
    const cx = round2((xMin + xMax) * 0.5);

    const vpscItems: VpscItem[] = flatNodes.map((entry, idx) => {
      const uniformY =
        count === 1
          ? (yMin + yMax) * 0.5
          : yMin + nodeH * 0.5 + (idx / (count - 1)) * (availH - nodeH);
      const prev = previousLayout?.nodes[entry.nodeId];
      const desired =
        prev && prev.band === band
          ? clamp(prev.cy, yMin + nodeH * 0.5, yMax - nodeH * 0.5)
          : uniformY;
      return { id: entry.nodeId, desired, size: nodeH, weight: prev && prev.band === band ? 2.2 : 1.0 };
    });

    const projectedY = project1DVpsc(vpscItems, gapY, yMin, yMax);
    flatNodes.forEach((entry, idx) => {
      const meta = graph.nodeMap.get(entry.nodeId)!;
      const cy = round2(projectedY[idx]);
      const x = round2(cx - nodeW * 0.5);
      const y = round2(cy - nodeH * 0.5);
      rowNodeIds.push(entry.nodeId);
      boxes.push({
        id: entry.nodeId,
        nodeId: entry.nodeId,
        row: rowIndex,
        col: idx,
        direction,
        x,
        y,
        width: nodeW,
        height: nodeH,
        w: nodeW,
        h: nodeH,
        cx,
        cy,
        tier: attentionTierOf(meta.kind, false),
        lane: entry.subCount > 1 ? 'branch' : 'main',
        band,
        rank: entry.rankIdx,
        stepOrder: stepOrderOf.get(entry.nodeId) ?? 1,
        subTrack: entry.subIdx,
        subTrackCount: entry.subCount,
        isSideTap: false,
      });
    });
  }

  const flowSortedIds = [...boxes]
    .sort((a, b) => a.stepOrder - b.stepOrder)
    .map((b) => b.nodeId);

  return {
    boxes,
    rowBand: {
      row: rowIndex,
      direction,
      y: round2(yMin),
      height: round2(availH),
      nodeIds: flowSortedIds.length > 0 ? flowSortedIds : rowNodeIds,
    },
  };
}

// ── 7. Side-Tap Spur Attachment (Strictly Post-Backbone -> 0px Displacement) ─

function attachSideTapSpurs(
  taps: NonNullable<LayoutFlowIR['taps']>,
  backboneNodes: Record<string, SerpentineNodeBox>,
  backboneCount: number,
  viewport: LayoutViewport,
  cavity: CavityRect,
  metrics: DensityMetrics,
): SerpentineNodeBox[] {
  if (taps.length === 0) return [];

  const occupied: Rect2D[] = Object.values(backboneNodes).map((n) => ({
    x: n.x,
    y: n.y,
    w: n.w,
    h: n.h,
  }));

  const tapW = Math.round(clamp(metrics.baseNodeW * (backboneCount >= 13 ? 0.66 : 0.7), 90, 120));
  const tapH = Math.round(clamp(metrics.baseNodeH * (backboneCount >= 13 ? 0.62 : 0.62), 34, 42));
  const spurGap = 10;
  const clearance = 6;
  const cavityCx = cavity.x + cavity.w * 0.5;
  const cavityCy = cavity.y + cavity.h * 0.5;

  const isFree = (cand: Rect2D, strictKeepOut: boolean): boolean => {
    if (
      cand.x < 4 ||
      cand.y < 4 ||
      cand.x + cand.w > viewport.width - 4 ||
      cand.y + cand.h > viewport.height - 4
    ) {
      return false;
    }
    const cavityObstacle = strictKeepOut ? cavity.keepOut : cavity;
    if (rectsOverlap(cand, cavityObstacle, strictKeepOut ? 0 : 4)) {
      return false;
    }
    for (const box of occupied) {
      if (rectsOverlap(cand, box, clearance)) return false;
    }
    return true;
  };

  const placed: SerpentineNodeBox[] = [];
  const hostTapCount = new Map<string, number>();

  for (const tap of taps) {
    const host = backboneNodes[tap.nodeId];
    if (!host) continue;

    const k = hostTapCount.get(tap.nodeId) ?? 0;
    hostTapCount.set(tap.nodeId, k + 1);

    const outDx = host.cx - cavityCx;
    const outDy = host.cy - cavityCy;
    const preferRight = outDx >= 0;
    const preferUp = outDy <= 0;

    // Candidate positions prioritized outward from cavity center
    const candidates: Array<{ x: number; y: number }> = [];
    const lateralStep = (k === 0 ? 0 : k % 2 === 1 ? Math.ceil(k / 2) : -Math.ceil(k / 2)) * (tapW + 10);
    const vertStep = (k === 0 ? 0 : k % 2 === 1 ? Math.ceil(k / 2) : -Math.ceil(k / 2)) * (tapH + 8);

    const above = { x: host.cx - tapW * 0.5 + lateralStep, y: host.y - spurGap - tapH };
    const below = { x: host.cx - tapW * 0.5 + lateralStep, y: host.y + host.h + spurGap };
    const right = { x: host.x + host.w + spurGap, y: host.cy - tapH * 0.5 + vertStep };
    const left = { x: host.x - spurGap - tapW, y: host.cy - tapH * 0.5 + vertStep };

    // Outward-first priority depending on host band
    if (host.band === 'top_lr') {
      candidates.push(above);
      candidates.push(preferRight ? right : left);
      candidates.push(preferRight ? left : right);
      candidates.push(below);
    } else if (host.band === 'bottom_rl') {
      candidates.push(below);
      candidates.push(preferRight ? right : left);
      candidates.push(preferRight ? left : right);
      candidates.push(above);
    } else if (host.band === 'right_tb') {
      candidates.push(right);
      candidates.push(preferUp ? above : below);
      candidates.push(preferUp ? below : above);
      candidates.push(left);
    } else {
      candidates.push(left);
      candidates.push(preferUp ? above : below);
      candidates.push(preferUp ? below : above);
      candidates.push(right);
    }

    // Add diagonal & stepped fallback pockets around host and outer flanks
    const offsets = [-1, 1, -2, 2];
    for (const s of offsets) {
      candidates.push({ x: host.cx - tapW * 0.5 + s * (tapW * 0.65), y: host.y - spurGap - tapH });
      candidates.push({ x: host.cx - tapW * 0.5 + s * (tapW * 0.65), y: host.y + host.h + spurGap });
      candidates.push({ x: host.x + host.w + spurGap, y: host.cy - tapH * 0.5 + s * (tapH + 8) });
      candidates.push({ x: host.x - spurGap - tapW, y: host.cy - tapH * 0.5 + s * (tapH + 8) });
    }
    // Deep-corner fallback outside cavity flanks (left/right of cavity)
    candidates.push(
      { x: 10, y: cavity.y + 8 + placed.length * (tapH + 8) },
      { x: viewport.width - tapW - 10, y: cavity.y + 8 + placed.length * (tapH + 8) },
      { x: 10, y: cavity.y + cavity.h - tapH - 8 - placed.length * (tapH + 8) },
      { x: viewport.width - tapW - 10, y: cavity.y + cavity.h - tapH - 8 - placed.length * (tapH + 8) },
    );

    let chosen: Rect2D | null = null;
    for (const strict of [true, false]) {
      for (const c of candidates) {
        const rect: Rect2D = { x: round2(c.x), y: round2(c.y), w: tapW, h: tapH };
        if (isFree(rect, strict)) {
          chosen = rect;
          break;
        }
      }
      if (chosen) break;
    }

    // Ultimate deterministic scan over viewport grid if all local pockets were saturated
    if (!chosen) {
      outer: for (let gy = 8; gy <= viewport.height - tapH - 8; gy += 16) {
        for (let gx = 8; gx <= viewport.width - tapW - 8; gx += 20) {
          const rect: Rect2D = { x: gx, y: gy, w: tapW, h: tapH };
          if (isFree(rect, false)) {
            chosen = rect;
            break outer;
          }
        }
      }
    }

    if (!chosen) {
      chosen = {
        x: round2(clamp(host.cx - tapW * 0.5, 6, viewport.width - tapW - 6)),
        y: round2(clamp(host.y + host.h + spurGap, 6, viewport.height - tapH - 6)),
        w: tapW,
        h: tapH,
      };
    }

    occupied.push(chosen);
    const tapNodeId = `tap:${tap.id}`;
    placed.push({
      id: tapNodeId,
      nodeId: tapNodeId,
      row: host.row,
      col: host.col,
      direction: host.direction,
      x: chosen.x,
      y: chosen.y,
      width: chosen.w,
      height: chosen.h,
      w: chosen.w,
      h: chosen.h,
      cx: round2(chosen.x + chosen.w * 0.5),
      cy: round2(chosen.y + chosen.h * 0.5),
      tier: 'reference',
      lane: 'side',
      band: 'tap_spur',
      rank: host.rank,
      stepOrder: backboneCount + placed.length + 1,
      subTrack: k,
      subTrackCount: 1,
      isSideTap: true,
      hostNodeId: tap.nodeId,
      tapId: tap.id,
      tapAt: tap.at,
    });
  }

  return placed;
}

// ── 8. Semantic Track Classification & Rounded Orthogonal/Arc Pipe Routing ──

function portPoint(box: SerpentineNodeBox, side: 'left' | 'right' | 'top' | 'bottom', offset = 0): Point2D {
  switch (side) {
    case 'left':
      return { x: box.x, y: box.cy + offset };
    case 'right':
      return { x: box.x + box.w, y: box.cy + offset };
    case 'top':
      return { x: box.cx + offset, y: box.y };
    case 'bottom':
      return { x: box.cx + offset, y: box.y + box.h };
  }
}

function polylineIntersectsRect(pts: readonly Point2D[], rect: Rect2D, pad = 0): boolean {
  for (let i = 0; i < pts.length - 1; i++) {
    if (segmentIntersectsRect(pts[i], pts[i + 1], rect, pad)) return true;
  }
  return false;
}

function routeMainPipe(
  from: SerpentineNodeBox,
  to: SerpentineNodeBox,
  viewport: LayoutViewport,
  cavity: CavityRect,
  laneIdx: number,
): { waypoints: Point2D[]; isUTurn: boolean; junctionPoint?: Point2D } {
  const gutterPad = Math.max(14, Math.min(22, cavity.margin * 0.78));
  const edgeClearance = 34;
  const rightGutterX = clamp(
    Math.max(from.x + from.w, to.x + to.w, cavity.keepOut.x + cavity.keepOut.w) + gutterPad + laneIdx * 10,
    cavity.keepOut.x + cavity.keepOut.w + 8,
    viewport.width - edgeClearance,
  );
  const leftGutterX = clamp(
    Math.min(from.x, to.x, cavity.keepOut.x) - gutterPad - laneIdx * 10,
    edgeClearance,
    cavity.keepOut.x - 8,
  );

  // Case 1: Same horizontal band (top_lr -> top_lr)
  if (from.band === 'top_lr' && to.band === 'top_lr') {
    const start = portPoint(from, 'right');
    const end = portPoint(to, 'left');
    if (start.x <= end.x - 2) {
      if (Math.abs(start.y - end.y) < 1.5) {
        return { waypoints: [start, end], isUTurn: false };
      }
      const midX = round2((start.x + end.x) * 0.5);
      return {
        waypoints: [start, { x: midX, y: start.y }, { x: midX, y: end.y }, end],
        isUTurn: false,
        junctionPoint: { x: midX, y: round2((start.y + end.y) * 0.5) },
      };
    }
  }

  // Case 2: Same horizontal band (bottom_rl -> bottom_rl)
  if (from.band === 'bottom_rl' && to.band === 'bottom_rl') {
    const start = portPoint(from, 'left');
    const end = portPoint(to, 'right');
    if (start.x >= end.x + 2) {
      if (Math.abs(start.y - end.y) < 1.5) {
        return { waypoints: [start, end], isUTurn: false };
      }
      const midX = round2((start.x + end.x) * 0.5);
      return {
        waypoints: [start, { x: midX, y: start.y }, { x: midX, y: end.y }, end],
        isUTurn: false,
        junctionPoint: { x: midX, y: round2((start.y + end.y) * 0.5) },
      };
    }
  }

  // Case 3: Same vertical flank (right_tb -> right_tb)
  if (from.band === 'right_tb' && to.band === 'right_tb') {
    const start = portPoint(from, 'bottom');
    const end = portPoint(to, 'top');
    if (start.y <= end.y - 2) {
      if (Math.abs(start.x - end.x) < 1.5) {
        return { waypoints: [start, end], isUTurn: false };
      }
      const midY = round2((start.y + end.y) * 0.5);
      return {
        waypoints: [start, { x: start.x, y: midY }, { x: end.x, y: midY }, end],
        isUTurn: false,
        junctionPoint: { x: round2((start.x + end.x) * 0.5), y: midY },
      };
    }
  }

  // Case 4: Same vertical flank (left_bt -> left_bt)
  if (from.band === 'left_bt' && to.band === 'left_bt') {
    const start = portPoint(from, 'top');
    const end = portPoint(to, 'bottom');
    if (start.y >= end.y + 2) {
      if (Math.abs(start.x - end.x) < 1.5) {
        return { waypoints: [start, end], isUTurn: false };
      }
      const midY = round2((start.y + end.y) * 0.5);
      return {
        waypoints: [start, { x: start.x, y: midY }, { x: end.x, y: midY }, end],
        isUTurn: false,
        junctionPoint: { x: round2((start.x + end.x) * 0.5), y: midY },
      };
    }
  }

  // Case 5: U-turn top_lr -> bottom_rl around right side of cavity
  if (from.band === 'top_lr' && to.band === 'bottom_rl') {
    const start = portPoint(from, 'right');
    const end = portPoint(to, 'right');
    const pts: Point2D[] = [start, { x: rightGutterX, y: start.y }, { x: rightGutterX, y: end.y }, end];
    return {
      waypoints: pts,
      isUTurn: true,
      junctionPoint: { x: rightGutterX, y: round2((start.y + end.y) * 0.5) },
    };
  }

  // Case 6: Corner top_lr -> right_tb
  if (from.band === 'top_lr' && to.band === 'right_tb') {
    const startR = portPoint(from, 'right');
    const endT = portPoint(to, 'top');
    if (startR.x <= endT.x - 6) {
      const pts: Point2D[] = [startR, { x: endT.x, y: startR.y }, endT];
      if (!polylineIntersectsRect(pts, cavity, 2)) {
        return { waypoints: pts, isUTurn: false, junctionPoint: { x: endT.x, y: startR.y } };
      }
    }
    // Check direct vertical drop if from is already right of cavity
    if (from.cx >= cavity.keepOut.x + cavity.keepOut.w) {
      const startB = portPoint(from, 'bottom');
      const midY = round2((startB.y + endT.y) * 0.5);
      const pts: Point2D[] = [startB, { x: startB.x, y: midY }, { x: endT.x, y: midY }, endT];
      if (!polylineIntersectsRect(pts, cavity, 2)) {
        return { waypoints: pts, isUTurn: false, junctionPoint: { x: endT.x, y: midY } };
      }
    }
    const endR = portPoint(to, 'right');
    return {
      waypoints: [startR, { x: rightGutterX, y: startR.y }, { x: rightGutterX, y: endR.y }, endR],
      isUTurn: true,
      junctionPoint: { x: rightGutterX, y: startR.y },
    };
  }

  // Case 7: Corner right_tb -> bottom_rl
  if (from.band === 'right_tb' && to.band === 'bottom_rl') {
    const startB = portPoint(from, 'bottom');
    const endR = portPoint(to, 'right');
    if (endR.x <= startB.x - 6) {
      const pts: Point2D[] = [startB, { x: startB.x, y: endR.y }, endR];
      if (!polylineIntersectsRect(pts, cavity, 2)) {
        return { waypoints: pts, isUTurn: false, junctionPoint: { x: startB.x, y: endR.y } };
      }
    }
    if (to.cx >= cavity.keepOut.x + cavity.keepOut.w) {
      const endT = portPoint(to, 'top');
      const midY = round2((startB.y + endT.y) * 0.5);
      const pts: Point2D[] = [startB, { x: startB.x, y: midY }, { x: endT.x, y: midY }, endT];
      if (!polylineIntersectsRect(pts, cavity, 2)) {
        return { waypoints: pts, isUTurn: false, junctionPoint: { x: startB.x, y: midY } };
      }
    }
    const startR = portPoint(from, 'right');
    return {
      waypoints: [startR, { x: rightGutterX, y: startR.y }, { x: rightGutterX, y: endR.y }, endR],
      isUTurn: true,
      junctionPoint: { x: rightGutterX, y: endR.y },
    };
  }

  // Case 8: Corner bottom_rl -> left_bt
  if (from.band === 'bottom_rl' && to.band === 'left_bt') {
    const startL = portPoint(from, 'left');
    const endB = portPoint(to, 'bottom');
    if (endB.x <= startL.x - 6) {
      const pts: Point2D[] = [startL, { x: endB.x, y: startL.y }, endB];
      if (!polylineIntersectsRect(pts, cavity, 2)) {
        return { waypoints: pts, isUTurn: false, junctionPoint: { x: endB.x, y: startL.y } };
      }
    }
    const endL = portPoint(to, 'left');
    return {
      waypoints: [startL, { x: leftGutterX, y: startL.y }, { x: leftGutterX, y: endL.y }, endL],
      isUTurn: true,
      junctionPoint: { x: leftGutterX, y: startL.y },
    };
  }

  // Case 9: Corner left_bt -> top_lr
  if (from.band === 'left_bt' && to.band === 'top_lr') {
    const startT = portPoint(from, 'top');
    const endL = portPoint(to, 'left');
    if (startT.x <= endL.x - 6) {
      const pts: Point2D[] = [startT, { x: startT.x, y: endL.y }, endL];
      if (!polylineIntersectsRect(pts, cavity, 2)) {
        return { waypoints: pts, isUTurn: false, junctionPoint: { x: startT.x, y: endL.y } };
      }
    }
    const startL = portPoint(from, 'left');
    return {
      waypoints: [startL, { x: leftGutterX, y: startL.y }, { x: leftGutterX, y: endL.y }, endL],
      isUTurn: true,
      junctionPoint: { x: leftGutterX, y: endL.y },
    };
  }

  // Generic safe fallback around left or right gutter (never crosses cavity!)
  const useRight = from.cx + to.cx >= viewport.width;
  const gx = useRight ? rightGutterX : leftGutterX;
  const start = portPoint(from, useRight ? 'right' : 'left');
  const end = portPoint(to, useRight ? 'right' : 'left');
  return {
    waypoints: [start, { x: gx, y: start.y }, { x: gx, y: end.y }, end],
    isUTurn: true,
  };
}

function routeSkipOuterRail(
  from: SerpentineNodeBox,
  to: SerpentineNodeBox,
  viewport: LayoutViewport,
  railIdx: number,
): Point2D[] {
  const inset = 8 + (railIdx % 4) * 5;
  const topY = inset;
  const botY = viewport.height - inset;
  const leftX = inset;
  const rightX = viewport.width - inset;

  const exitOuter = (box: SerpentineNodeBox): { port: Point2D; railPt: Point2D; side: 'top' | 'bottom' | 'left' | 'right' } => {
    if (box.band === 'top_lr') {
      const p = portPoint(box, 'top');
      return { port: p, railPt: { x: p.x, y: topY }, side: 'top' };
    }
    if (box.band === 'bottom_rl') {
      const p = portPoint(box, 'bottom');
      return { port: p, railPt: { x: p.x, y: botY }, side: 'bottom' };
    }
    if (box.band === 'right_tb') {
      const p = portPoint(box, 'right');
      return { port: p, railPt: { x: rightX, y: p.y }, side: 'right' };
    }
    const p = portPoint(box, 'left');
    return { port: p, railPt: { x: leftX, y: p.y }, side: 'left' };
  };

  const a = exitOuter(from);
  const b = exitOuter(to);

  if (a.side === b.side) {
    return [a.port, a.railPt, b.railPt, b.port];
  }

  // Walk clockwise or counter-clockwise around the outer viewport perimeter (shortest path)
  const useRightSide = a.railPt.x + b.railPt.x >= viewport.width;
  if ((a.side === 'top' && b.side === 'bottom') || (a.side === 'bottom' && b.side === 'top')) {
    const sideX = useRightSide ? rightX : leftX;
    return [
      a.port,
      a.railPt,
      { x: sideX, y: a.railPt.y },
      { x: sideX, y: b.railPt.y },
      b.railPt,
      b.port,
    ];
  }

  if ((a.side === 'left' && b.side === 'right') || (a.side === 'right' && b.side === 'left')) {
    const sideY = a.railPt.y + b.railPt.y < viewport.height ? topY : botY;
    return [
      a.port,
      a.railPt,
      { x: a.railPt.x, y: sideY },
      { x: b.railPt.x, y: sideY },
      b.railPt,
      b.port,
    ];
  }

  // Adjacent perimeter sides share a single corner
  const cornerX = a.side === 'left' || a.side === 'right' ? a.railPt.x : b.railPt.x;
  const cornerY = a.side === 'top' || a.side === 'bottom' ? a.railPt.y : b.railPt.y;
  return [a.port, a.railPt, { x: cornerX, y: cornerY }, b.railPt, b.port];
}

function routeJumpMoatRail(
  from: SerpentineNodeBox,
  to: SerpentineNodeBox,
  cavity: CavityRect,
  moatIdx: number,
): Point2D[] {
  // Inner moat rail hugs the outer perimeter of the central cavity (strictly outside cavity!)
  const moatPad = Math.max(6, Math.min(cavity.margin - 4, 8 + (moatIdx % 3) * 4));
  const mLeft = cavity.x - moatPad;
  const mRight = cavity.x + cavity.w + moatPad;
  const mTop = cavity.y - moatPad;
  const mBot = cavity.y + cavity.h + moatPad;

  const enterMoat = (box: SerpentineNodeBox): { port: Point2D; moatPt: Point2D; side: 'top' | 'bottom' | 'left' | 'right' } => {
    if (box.band === 'top_lr') {
      const p = portPoint(box, 'bottom');
      return { port: p, moatPt: { x: clamp(p.x, mLeft, mRight), y: mTop }, side: 'top' };
    }
    if (box.band === 'bottom_rl') {
      const p = portPoint(box, 'top');
      return { port: p, moatPt: { x: clamp(p.x, mLeft, mRight), y: mBot }, side: 'bottom' };
    }
    if (box.band === 'right_tb') {
      const p = portPoint(box, 'left');
      return { port: p, moatPt: { x: mRight, y: clamp(p.y, mTop, mBot) }, side: 'right' };
    }
    const p = portPoint(box, 'right');
    return { port: p, moatPt: { x: mLeft, y: clamp(p.y, mTop, mBot) }, side: 'left' };
  };

  const a = enterMoat(from);
  const b = enterMoat(to);

  const pts: Point2D[] = [a.port];
  // Step orthogonally from port to moat line if port X/Y was outside moat span
  if (a.side === 'top' || a.side === 'bottom') {
    if (Math.abs(a.port.x - a.moatPt.x) > 1) {
      pts.push({ x: a.port.x, y: a.moatPt.y });
    }
  } else {
    if (Math.abs(a.port.y - a.moatPt.y) > 1) {
      pts.push({ x: a.moatPt.x, y: a.port.y });
    }
  }
  pts.push(a.moatPt);

  if (a.side === b.side) {
    pts.push(b.moatPt);
  } else if ((a.side === 'top' && b.side === 'bottom') || (a.side === 'bottom' && b.side === 'top')) {
    const cx = cavity.x + cavity.w * 0.5;
    const useRight = a.moatPt.x + b.moatPt.x >= cx * 2;
    const sideX = useRight ? mRight : mLeft;
    pts.push({ x: sideX, y: a.moatPt.y }, { x: sideX, y: b.moatPt.y }, b.moatPt);
  } else if ((a.side === 'left' && b.side === 'right') || (a.side === 'right' && b.side === 'left')) {
    const cy = cavity.y + cavity.h * 0.5;
    const useTop = a.moatPt.y + b.moatPt.y < cy * 2;
    const sideY = useTop ? mTop : mBot;
    pts.push({ x: a.moatPt.x, y: sideY }, { x: b.moatPt.x, y: sideY }, b.moatPt);
  } else {
    const cornerX = a.side === 'left' || a.side === 'right' ? a.moatPt.x : b.moatPt.x;
    const cornerY = a.side === 'top' || a.side === 'bottom' ? a.moatPt.y : b.moatPt.y;
    pts.push({ x: cornerX, y: cornerY }, b.moatPt);
  }

  if (b.side === 'top' || b.side === 'bottom') {
    if (Math.abs(b.port.x - b.moatPt.x) > 1) {
      pts.push({ x: b.port.x, y: b.moatPt.y });
    }
  } else {
    if (Math.abs(b.port.y - b.moatPt.y) > 1) {
      pts.push({ x: b.moatPt.x, y: b.port.y });
    }
  }
  pts.push(b.port);
  return pts;
}

function routeSideTapSpur(host: SerpentineNodeBox, tapBox: SerpentineNodeBox): Point2D[] {
  const dx = tapBox.cx - host.cx;
  const dy = tapBox.cy - host.cy;
  const verticalDominant = Math.abs(dy) >= Math.abs(dx) * 0.65;

  if (verticalDominant) {
    const start = portPoint(host, dy < 0 ? 'top' : 'bottom');
    const end = portPoint(tapBox, dy < 0 ? 'bottom' : 'top');
    if (Math.abs(start.x - end.x) < 2) {
      return [start, end];
    }
    const midY = round2((start.y + end.y) * 0.5);
    return [start, { x: start.x, y: midY }, { x: end.x, y: midY }, end];
  } else {
    const start = portPoint(host, dx < 0 ? 'left' : 'right');
    const end = portPoint(tapBox, dx < 0 ? 'right' : 'left');
    if (Math.abs(start.y - end.y) < 2) {
      return [start, end];
    }
    const midX = round2((start.x + end.x) * 0.5);
    return [start, { x: midX, y: start.y }, { x: midX, y: end.y }, end];
  }
}

// ── 9. Main Entry Point ─────────────────────────────────────────────────────

export function computeBackboneSignature(ir: LayoutFlowIR): string {
  const nodes = ir.nodes
    .filter((n) => !n.id.startsWith('tap:'))
    .map((n) => `${n.id}:${n.kind}`)
    .sort()
    .join(',');
  const edges = ir.edges
    .map((e) => `${e.id}:${e.from}>${e.to}:${e.port ?? 'out'}`)
    .sort()
    .join(',');
  return `${nodes}|${edges}`;
}

export function computeSerpentineLayout(
  ir: LayoutFlowIR,
  viewport: LayoutViewport,
  cavityPrefOrAspect?: CavityPreference | CavityAspectRatio,
  densityOrPrev?: LayoutDensity | SerpentineLayoutResult,
  previousLayoutArg?: SerpentineLayoutResult,
): SerpentineLayoutResult {
  // Support both (ir, viewport, { aspectRatio, density }, prevLayout?) and
  // (ir, viewport, aspectRatio?, density?, prevLayout?) calling conventions cleanly.
  let aspectRatio: CavityAspectRatio = 'square';
  let density: LayoutDensity = 'balanced';
  let previousLayout: SerpentineLayoutResult | undefined = previousLayoutArg;

  if (typeof cavityPrefOrAspect === 'object' && cavityPrefOrAspect !== null) {
    aspectRatio = cavityPrefOrAspect.aspectRatio ?? 'square';
    density = cavityPrefOrAspect.density ?? 'balanced';
    if (densityOrPrev && typeof densityOrPrev === 'object') {
      previousLayout = densityOrPrev;
    }
  } else {
    if (cavityPrefOrAspect === 'square' || cavityPrefOrAspect === 'wide') {
      aspectRatio = cavityPrefOrAspect;
    }
    if (
      densityOrPrev === 'war_room' ||
      densityOrPrev === 'balanced' ||
      densityOrPrev === 'editorial_calm'
    ) {
      density = densityOrPrev;
    } else if (densityOrPrev && typeof densityOrPrev === 'object') {
      previousLayout = densityOrPrev;
    }
  }

  const safeViewport: LayoutViewport = {
    width: Math.max(480, Math.round(viewport.width)),
    height: Math.max(320, Math.round(viewport.height)),
  };

  // Stage 1A: Strip Side-Taps & Build Cycle-Safe Topological Layers on Backbone ONLY
  // (Strictly independent of `ir.taps` -> preserves literal 0px backbone displacement!)
  const graph = buildTopologicalLayers(ir);
  const backboneSignature = computeBackboneSignature(ir);
  const isHighDensity = graph.nodeIds.length >= 13;
  const maxRankWidth = Math.max(1, ...graph.ranks.map((r) => r.length));

  const baseMetrics = DENSITY_METRICS[density];
  const metrics: DensityMetrics = isHighDensity
    ? {
        outerPadX: Math.min(baseMetrics.outerPadX, 24),
        outerPadY: safeViewport.height >= 560 ? 8 : 6,
        baseNodeW: Math.min(baseMetrics.baseNodeW, 158),
        baseNodeH: Math.min(baseMetrics.baseNodeH, 58),
        minGapX: Math.min(baseMetrics.minGapX, 14),
        minGapY: Math.min(baseMetrics.minGapY, 8),
        cavityScale: baseMetrics.cavityScale,
        cavityMargin: safeViewport.height >= 560 ? 14 : 12,
      }
    : baseMetrics;

  // Stage 1B: Reserve Central Hero Cavity FIRST (before any node or pipe coordinates are placed)
  const cavity = reserveCentralCavity(
    safeViewport,
    { aspectRatio, density },
    metrics,
    { isHighDensity, maxRankWidth },
  );

  // Compute deterministic 1-based topological execution order (sources = 1, sinks = N)
  const stepOrderOf = new Map<string, number>();
  let nextStepOrder = 1;
  for (const rankIds of graph.ranks) {
    for (const id of rankIds) {
      stepOrderOf.set(id, nextStepOrder++);
    }
  }

  // Stage 4: Fold Backbone Ranks Around Cavity + 1D-VPSC Spacing
  const assignment = assignRanksToBands(graph.ranks, graph.nodeIds.length, previousLayout);
  const backboneNodes: Record<string, SerpentineNodeBox> = {};
  const backboneList: SerpentineNodeBox[] = [];
  const rows: AutomationCockpit.LayoutRowBand[] = [];

  // Reserve comfortable right-edge turnaround corridor so U-turn pipes & moving capsules never clip
  const rightTurnPad =
    assignment.shape === 'u_shape' && assignment.bandRanks.bottom_rl.length > 0
      ? Math.max(metrics.outerPadX, 74)
      : isHighDensity
        ? Math.max(metrics.outerPadX, 28)
        : Math.max(metrics.outerPadX, 44);

  // When a high-density flow has a 2-column top_lr feeding a populated right_tb quad flank,
  // keep top_lr aligned left of the right flank so transitions into right_tb are clean L-bends
  // and side-tap spurs have ample breathing room on the top corridor.
  const topRightPad =
    isHighDensity &&
    assignment.bandRanks.top_lr.length === 2 &&
    assignment.bandRanks.right_tb.length > 0
      ? Math.max(rightTurnPad, Math.round(safeViewport.width - (cavity.keepOut.x + cavity.keepOut.w)))
      : rightTurnPad;

  const bandSequence: Array<Exclude<SerpentineBand, 'tap_spur'>> = [
    'top_lr',
    'right_tb',
    'bottom_rl',
    'left_bt',
  ];

  for (const band of bandSequence) {
    const rankIndices = assignment.bandRanks[band];
    if (rankIndices.length === 0) continue;
    const rowIndex = rows.length;
    const result =
      band === 'top_lr' || band === 'bottom_rl'
        ? layoutHorizontalBand(
            band,
            rankIndices,
            graph,
            stepOrderOf,
            safeViewport,
            cavity,
            metrics,
            rowIndex,
            band === 'top_lr' ? topRightPad : rightTurnPad,
            previousLayout,
          )
        : layoutVerticalFlankBand(
            band,
            rankIndices,
            graph,
            stepOrderOf,
            safeViewport,
            cavity,
            metrics,
            rowIndex,
            rightTurnPad,
            previousLayout,
          );

    rows.push(result.rowBand);
    for (const box of result.boxes) {
      backboneNodes[box.nodeId] = box;
      backboneList.push(box);
    }
  }

  // Sort backbone nodes in strict topological execution order (01 -> 02 -> ... -> N)
  backboneList.sort((a, b) => a.stepOrder - b.stepOrder);

  // Stage 5: Re-Attach Side-Taps AFTER Backbone is 100% Frozen (Guaranteed 0px Backbone Displacement)
  const tapBoxes = attachSideTapSpurs(
    ir.taps ?? [],
    backboneNodes,
    graph.nodeIds.length,
    safeViewport,
    cavity,
    metrics,
  );
  const allNodes: Record<string, SerpentineNodeBox> = { ...backboneNodes };
  for (const tb of tapBoxes) {
    allNodes[tb.nodeId] = tb;
  }
  const nodeList: SerpentineNodeBox[] = [...backboneList, ...tapBoxes];

  // Stage 6: Classify 6 Semantic Tracks, Route Pipes, and Bake Equal-Arc-Length Float32Array LUTs
  // Count non-skip/jump degrees for fork/merge classification
  const mainOutDeg = new Map<string, number>();
  const mainInDeg = new Map<string, number>();
  const classifiedEdges = graph.edges.map((e) => {
    const fromMeta = graph.nodeMap.get(e.from)!;
    const toMeta = graph.nodeMap.get(e.to)!;
    const span = (graph.rankOf.get(e.to) ?? 0) - (graph.rankOf.get(e.from) ?? 0);

    let preliminary: 'jump' | 'skip' | 'regular' = 'regular';
    if (
      (fromMeta.kind === 'rule_eval' && toMeta.kind === 'alert_sink' && Math.abs(span) >= 2) ||
      e.id.toLowerCase().includes('jump')
    ) {
      preliminary = 'jump';
    } else if (e.port === 'rejected' || e.isBackEdge || Math.abs(span) >= 2) {
      preliminary = 'skip';
    } else {
      mainOutDeg.set(e.from, (mainOutDeg.get(e.from) ?? 0) + 1);
      mainInDeg.set(e.to, (mainInDeg.get(e.to) ?? 0) + 1);
    }

    return { edge: e, span, preliminary };
  });

  const edgeMap: Record<string, SerpentinePipeRoute> = {};
  const pipes: SerpentinePipeRoute[] = [];
  let uTurnCounter = 0;
  let skipCounter = 0;
  let jumpCounter = 0;

  for (const item of classifiedEdges) {
    const { edge, preliminary } = item;
    const fromBox = allNodes[edge.from];
    const toBox = allNodes[edge.to];
    if (!fromBox || !toBox) continue;

    let track: SemanticTrack;
    if (preliminary === 'jump') {
      track = 'jump';
    } else if (preliminary === 'skip') {
      track = 'skip';
    } else {
      const outD = mainOutDeg.get(edge.from) ?? 0;
      const inD = mainInDeg.get(edge.to) ?? 0;
      if (outD >= 2 && inD < 2) track = 'fork';
      else if (inD >= 2 && outD < 2) track = 'merge';
      else if (outD >= 2 && inD >= 2) track = fromBox.subTrackCount <= toBox.subTrackCount ? 'fork' : 'merge';
      else track = 'main';
    }

    let waypoints: Point2D[];
    let isUTurn = false;
    let junctionPoint: Point2D | undefined;
    let cornerRadius = 18;

    if (track === 'jump') {
      waypoints = routeJumpMoatRail(fromBox, toBox, cavity, jumpCounter++);
      cornerRadius = 14;
    } else if (track === 'skip') {
      waypoints = routeSkipOuterRail(fromBox, toBox, safeViewport, skipCounter++);
      cornerRadius = 16;
    } else {
      const routed = routeMainPipe(fromBox, toBox, safeViewport, cavity, uTurnCounter);
      waypoints = routed.waypoints;
      isUTurn = routed.isUTurn;
      junctionPoint = routed.junctionPoint;
      if (isUTurn) uTurnCounter++;
      cornerRadius = 18;
    }

    const baked = buildRoundedPipeGeometry(waypoints, cornerRadius);
    const midSample = sampleLut(baked.lutXY, baked.lutAngle, 0.5);
    const labelPoint: Point2D = { x: round2(midSample.x), y: round2(midSample.y) };

    const route: SerpentinePipeRoute = {
      id: edge.id,
      edgeId: edge.id,
      from: edge.from,
      to: edge.to,
      port: edge.port,
      track,
      pathD: baked.svgPath,
      svgPath: baked.svgPath,
      waypoints: waypoints.map((p) => ({ x: round2(p.x), y: round2(p.y) })),
      labelPoint,
      isUTurn,
      ...(edge.isBackEdge ? { isBackEdge: true } : {}),
      lutXY: baked.lutXY,
      lutAngle: baked.lutAngle,
      totalLength: baked.totalLength,
      sampleCount: baked.sampleCount,
      ...(junctionPoint ? { junctionPoint } : {}),
    };

    edgeMap[edge.id] = route;
    pipes.push(route);
  }

  // Synthetic side_tap spur pipes
  for (const tapBox of tapBoxes) {
    if (!tapBox.hostNodeId || !tapBox.tapId) continue;
    const hostBox = backboneNodes[tapBox.hostNodeId];
    if (!hostBox) continue;

    const edgeId = `tap-edge:${tapBox.tapId}`;
    const waypoints = routeSideTapSpur(hostBox, tapBox);
    const baked = buildRoundedPipeGeometry(waypoints, 10);
    const midSample = sampleLut(baked.lutXY, baked.lutAngle, 0.5);

    const route: SerpentinePipeRoute = {
      id: edgeId,
      edgeId,
      from: tapBox.hostNodeId,
      to: tapBox.nodeId,
      port: 'out',
      track: 'side_tap',
      pathD: baked.svgPath,
      svgPath: baked.svgPath,
      waypoints: waypoints.map((p) => ({ x: round2(p.x), y: round2(p.y) })),
      labelPoint: { x: round2(midSample.x), y: round2(midSample.y) },
      isUTurn: false,
      lutXY: baked.lutXY,
      lutAngle: baked.lutAngle,
      totalLength: baked.totalLength,
      sampleCount: baked.sampleCount,
    };

    edgeMap[edgeId] = route;
    pipes.push(route);
  }

  // Compute aggregate bounds
  let minX = cavity.x;
  let minY = cavity.y;
  let maxX = cavity.x + cavity.w;
  let maxY = cavity.y + cavity.h;
  for (const n of nodeList) {
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + n.w);
    maxY = Math.max(maxY, n.y + n.h);
  }

  const columnsPerRow = Math.max(
    1,
    assignment.bandRanks.top_lr.length,
    assignment.bandRanks.bottom_rl.length,
  );

  return {
    width: safeViewport.width,
    height: safeViewport.height,
    viewport: safeViewport,
    cavity,
    columnsPerRow,
    rows,
    nodes: allNodes,
    nodeList,
    edges: edgeMap,
    pipes,
    orderedNodeIds: nodeList.map((n) => n.nodeId),
    bounds: {
      minX: round2(minX),
      minY: round2(minY),
      maxX: round2(maxX),
      maxY: round2(maxY),
    },
    shape: assignment.shape,
    backboneSignature,
  };
}
