import { Automation } from "@reinlab/contracts";
import { ApiFailure } from "../../api/errors";
import { hashCanonical } from "../common";

export type RawSentinel = {
  nodeId: string;
  code: Automation.Loss;
  field: string;
  count: number;
  denominator: number;
  sampleUids: string[];
  why: string;
  recommendedAt: Automation.TapAt;
  coverage: number | null;
  semanticHash: string;
};

export type SentinelAccumulator = {
  nodeId: string;
  semanticSeed: unknown;
  items: Map<string, RawSentinel>;
};

export function createSentinelAccumulator(nodeId: string, semanticSeed: unknown): SentinelAccumulator {
  return { nodeId, semanticSeed, items: new Map() };
}

export function semanticHashOf(
  nodeId: string,
  semanticSeed: unknown,
  code: Automation.Loss,
  field: string,
): string {
  return hashCanonical({ nodeId, seed: semanticSeed, code, field });
}

export function addSentinel(
  acc: SentinelAccumulator,
  code: Automation.Loss,
  field: string,
  input: {
    count: number;
    denominator: number;
    sampleUids: string[];
    why: string;
    recommendedAt: Automation.TapAt;
    coverage?: number | null;
  },
): void {
  if (field.startsWith("tmp_")) return;
  if (input.count <= 0) return;
  const key = `${code}\u0000${field}`;
  const existing = acc.items.get(key);
  if (existing) {
    existing.count += input.count;
    existing.denominator = Math.max(existing.denominator, input.denominator);
    for (const uid of input.sampleUids) {
      if (existing.sampleUids.length >= 3) break;
      if (!existing.sampleUids.includes(uid)) existing.sampleUids.push(uid);
    }
    return;
  }
  const samples: string[] = [];
  for (const uid of input.sampleUids) {
    if (samples.length >= 3) break;
    if (!samples.includes(uid)) samples.push(uid);
  }
  acc.items.set(key, {
    nodeId: acc.nodeId,
    code,
    field,
    count: input.count,
    denominator: input.denominator,
    sampleUids: samples,
    why: input.why.slice(0, 1000),
    recommendedAt: input.recommendedAt,
    coverage: input.coverage ?? null,
    semanticHash: semanticHashOf(acc.nodeId, acc.semanticSeed, code, field),
  });
}

export function finalizeSentinels(
  acc: SentinelAccumulator,
  effectiveSuppressions: Automation.Suppression[],
): Automation.SentinelView[] {
  const out: Automation.SentinelView[] = [];
  for (const raw of acc.items.values()) {
    const suppressed = effectiveSuppressions.some(
      (s) =>
        s.nodeId === raw.nodeId &&
        s.code === raw.code &&
        s.field === raw.field &&
        s.semanticHash === raw.semanticHash,
    );
    const key: Automation.Suppression = {
      nodeId: raw.nodeId,
      code: raw.code,
      field: raw.field,
      semanticHash: raw.semanticHash,
    };
    out.push({
      key,
      count: raw.count,
      denominator: raw.denominator,
      sampleUids: raw.sampleUids.slice(0, 3),
      why: raw.why,
      recommendedAt: raw.recommendedAt,
      suppressed,
      coverage: raw.coverage,
    });
  }
  out.sort((a, b) =>
    a.key.nodeId !== b.key.nodeId
      ? a.key.nodeId.localeCompare(b.key.nodeId)
      : a.key.code !== b.key.code
        ? a.key.code.localeCompare(b.key.code)
        : a.key.field.localeCompare(b.key.field),
  );
  return out;
}

export function percentileNearestRank(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(sorted.length - 1, rank - 1)]!;
}

function round(value: number, digits = 6): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function buildStatsSketch(input: {
  field: string | null;
  inRows: number;
  outRows: number;
  rejected: number;
  errors: number;
  values: number[];
  outNulls: number;
}): Automation.NodeStatsSketch {
  const { field, inRows, outRows, rejected, errors, values, outNulls } = input;
  const n = values.length;
  const nullRate = field === null ? null : outRows === 0 ? null : outNulls / outRows;
  let min: number | null = null;
  let max: number | null = null;
  let mean: number | null = null;
  let std: number | null = null;
  let p50: number | null = null;
  let p95: number | null = null;
  let p99: number | null = null;
  const bins = Array.from({ length: 16 }, () => 0);
  if (n > 0) {
    const sorted = [...values].sort((a, b) => a - b);
    min = sorted[0]!;
    max = sorted[n - 1]!;
    let sum = 0;
    let m2 = 0;
    let count = 0;
    for (const v of values) {
      count += 1;
      const delta = v - sum / count;
      sum += v;
      m2 += delta * (v - sum / count);
    }
    mean = round(sum / count);
    std = round(Math.sqrt(Math.max(0, m2 / count)));
    p50 = round(percentileNearestRank(sorted, 50) ?? 0);
    p95 = round(percentileNearestRank(sorted, 95) ?? 0);
    p99 = round(percentileNearestRank(sorted, 99) ?? 0);
    if (max === min) {
      bins[0] = n;
    } else {
      const width = (max - min) / 15;
      for (const v of values) {
        let index = Math.floor((v - min) / width);
        if (!Number.isFinite(index) || index < 0) index = 0;
        if (index > 15) index = 15;
        bins[index] = (bins[index] ?? 0) + 1;
      }
    }
    min = round(min);
    max = round(max);
  }
  const sketch: Automation.NodeStatsSketch = {
    v: 1,
    field,
    inRows,
    outRows,
    rejected,
    errors,
    nullRate: nullRate === null ? null : round(nullRate),
    min,
    max,
    mean,
    std,
    p50,
    p95,
    p99,
    bins,
  };
  assertSketchFits(sketch);
  return sketch;
}

export function assertSketchFits(sketch: Automation.NodeStatsSketch): void {
  const bytes = Buffer.byteLength(JSON.stringify(sketch), "utf8");
  if (bytes >= 2048)
    throw new ApiFailure("SKETCH_TOO_LARGE", 422, "节点统计摘要超过 2048 字节上限。", {
      issues: [
        {
          code: "SKETCH_TOO_LARGE",
          nodeId: sketch.field ?? undefined,
          message: `sketch 序列化 ${bytes} 字节，超过 2048 字节上限。`,
          retryable: false,
        },
      ],
    });
}
