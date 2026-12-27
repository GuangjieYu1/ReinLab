import { describe, expect, it } from 'vitest';
import {
  buildRoundedPipeGeometry,
  sampleLut,
  type LutSample,
  type Point2D,
} from './arcLengthLut';
import {
  computeSerpentineLayout,
  project1DVpsc,
  rectsOverlap,
  segmentIntersectsRect,
  type CavityPreference,
  type LayoutFlowIR,
  type LayoutViewport,
  type SerpentineLayoutResult,
} from './serpentineLayout';

// ── Test Topologies ─────────────────────────────────────────────────────────

function makeChainIR(count: number): LayoutFlowIR {
  const kinds = [
    'source_table',
    'filter',
    'lookup_baseline',
    'derive',
    'window_agg',
    'group_agg',
    'rule_eval',
    'alert_sink',
  ];
  const nodes = Array.from({ length: count }, (_, i) => ({
    id: `n${i + 1}`,
    kind: i === 0 ? 'source_table' : i === count - 1 ? 'alert_sink' : kinds[i % (kinds.length - 1)]!,
    title: `Stage ${i + 1}`,
  }));
  const edges = Array.from({ length: Math.max(0, count - 1) }, (_, i) => ({
    id: `e${i + 1}`,
    from: `n${i + 1}`,
    to: `n${i + 2}`,
    port: 'out' as const,
  }));
  return { nodes, edges, taps: [] };
}

/** 7-node U-shape with parallel fork + merge */
const SEVEN_NODE_FORK_MERGE_IR: LayoutFlowIR = {
  nodes: [
    { id: 'src', kind: 'source_table', title: 'Ingest' },
    { id: 'forkGate', kind: 'filter', title: 'Clean & Fork' },
    { id: 'branchA', kind: 'derive', title: 'Branch A' },
    { id: 'branchB', kind: 'lookup_baseline', title: 'Branch B' },
    { id: 'mergeAgg', kind: 'group_agg', title: 'Merge Agg' },
    { id: 'rule', kind: 'rule_eval', title: 'Rule Eval' },
    { id: 'sink', kind: 'alert_sink', title: 'Alert Sink' },
  ],
  edges: [
    { id: 'e1', from: 'src', to: 'forkGate', port: 'out' },
    { id: 'e2a', from: 'forkGate', to: 'branchA', port: 'out' },
    { id: 'e2b', from: 'forkGate', to: 'branchB', port: 'out' },
    { id: 'e3a', from: 'branchA', to: 'mergeAgg', port: 'out' },
    { id: 'e3b', from: 'branchB', to: 'mergeAgg', port: 'out' },
    { id: 'e4', from: 'mergeAgg', to: 'rule', port: 'out' },
    { id: 'e5', from: 'rule', to: 'sink', port: 'out' },
  ],
  taps: [],
};

/** 11-node C-shape with fork/merge, skip rail, emergency jump rail, and side-tap */
const ELEVEN_NODE_CSHAPE_IR: LayoutFlowIR = {
  nodes: [
    { id: 'n1', kind: 'source_http', title: 'Ingest' },
    { id: 'n2', kind: 'filter', title: 'Clean & Fork' },
    { id: 'n3a', kind: 'lookup_baseline', title: 'Delay Baseline' },
    { id: 'n3b', kind: 'lookup_baseline', title: 'Revenue Baseline' },
    { id: 'n4a', kind: 'rule_eval', title: 'Delay Anomaly Jump Src' },
    { id: 'n4b', kind: 'derive', title: 'Revenue Score' },
    { id: 'n5', kind: 'group_agg', title: 'Dual Merge Attribution' },
    { id: 'n6', kind: 'window_agg', title: 'Sentinel Valve' },
    { id: 'n7', kind: 'derive', title: 'Correlation Scorer' },
    { id: 'n8', kind: 'rule_eval', title: '2/3 Window FSM' },
    { id: 'n9', kind: 'alert_sink', title: 'Emergency Sink' },
  ],
  edges: [
    { id: 'e_1_2', from: 'n1', to: 'n2', port: 'out' },
    { id: 'e_2_3a', from: 'n2', to: 'n3a', port: 'out' },
    { id: 'e_2_3b', from: 'n2', to: 'n3b', port: 'out' },
    { id: 'e_2_8_skip', from: 'n2', to: 'n8', port: 'rejected' },
    { id: 'e_3a_4a', from: 'n3a', to: 'n4a', port: 'out' },
    { id: 'e_3b_4b', from: 'n3b', to: 'n4b', port: 'out' },
    { id: 'e_4a_5', from: 'n4a', to: 'n5', port: 'out' },
    { id: 'e_4b_5', from: 'n4b', to: 'n5', port: 'out' },
    { id: 'e_4a_9_jump', from: 'n4a', to: 'n9', port: 'out' },
    { id: 'e_5_6', from: 'n5', to: 'n6', port: 'out' },
    { id: 'e_6_7', from: 'n6', to: 'n7', port: 'out' },
    { id: 'e_7_8', from: 'n7', to: 'n8', port: 'out' },
    { id: 'e_8_9', from: 'n8', to: 'n9', port: 'out' },
  ],
  taps: [{ id: 'tap_raw', nodeId: 'n6', at: 'pre_aggregate', columns: ['rawEvidence'] }],
};

/** Exact real OpenSky template topology (6 nodes) */
const OPENSKY_IR: LayoutFlowIR = {
  nodes: [
    { id: 'openskySource', kind: 'source_http', title: 'OpenSky 欧洲繁忙空域实时雷达' },
    { id: 'cleanStates', kind: 'filter', title: '定位校验、时效与同机同刻去重' },
    { id: 'deriveStates', kind: 'derive', title: '急降与速度/高度特征' },
    { id: 'airspaceSummary', kind: 'group_agg', title: '空域实时架次与下降率汇总' },
    { id: 'descentRisk', kind: 'rule_eval', title: '急降空域提示规则' },
    { id: 'sinkRadar', kind: 'alert_sink', title: '雷达观察提示投递' },
  ],
  edges: [
    { id: 'e-opensky-clean', from: 'openskySource', to: 'cleanStates', port: 'out' },
    { id: 'e-clean-derive', from: 'cleanStates', to: 'deriveStates', port: 'out' },
    { id: 'e-derive-summary', from: 'deriveStates', to: 'airspaceSummary', port: 'out' },
    { id: 'e-summary-risk', from: 'airspaceSummary', to: 'descentRisk', port: 'out' },
    { id: 'e-risk-sink', from: 'descentRisk', to: 'sinkRadar', port: 'out' },
  ],
  taps: [],
};

/** Exact real AI-Pulse template topology (7 nodes, dual parallel sources merging) */
const AI_PULSE_IR: LayoutFlowIR = {
  nodes: [
    { id: 'hnSource', kind: 'source_http', title: 'Hacker News 新帖流' },
    { id: 'arxivSource', kind: 'source_http', title: 'arXiv cs.AI / cs.LG 最新提交' },
    { id: 'hnClean', kind: 'filter', title: 'HN 规范 URL 去重' },
    { id: 'arxivClean', kind: 'filter', title: 'arXiv 论文 ID 规范 URL 去重' },
    { id: 'topicAgg', kind: 'group_agg', title: '按主题汇总情报计数' },
    { id: 'aiPulseRisk', kind: 'rule_eval', title: '主题热度规则' },
    { id: 'sinkPulse', kind: 'alert_sink', title: '情报提示投递' },
  ],
  edges: [
    { id: 'e-hn-clean', from: 'hnSource', to: 'hnClean', port: 'out' },
    { id: 'e-arxiv-clean', from: 'arxivSource', to: 'arxivClean', port: 'out' },
    { id: 'e-hn-agg', from: 'hnClean', to: 'topicAgg', port: 'out' },
    { id: 'e-arxiv-agg', from: 'arxivClean', to: 'topicAgg', port: 'out' },
    { id: 'e-agg-risk', from: 'topicAgg', to: 'aiPulseRisk', port: 'out' },
    { id: 'e-risk-sink', from: 'aiPulseRisk', to: 'sinkPulse', port: 'out' },
  ],
  taps: [],
};

/** Exact real Aviation-Risk template topology (11 nodes, dual 5-node parallel branches) */
const AVIATION_RISK_IR: LayoutFlowIR = {
  nodes: [
    { id: 'sourceFlight', kind: 'source_table', title: '航班运行观测' },
    { id: 'filterDelay', kind: 'filter', title: '延误分支校验与去重' },
    { id: 'baselineDelay', kind: 'lookup_baseline', title: '28 日延误基线' },
    { id: 'deriveDelay', kind: 'derive', title: '延误评分' },
    { id: 'delayRisk', kind: 'rule_eval', title: '延误风险规则' },
    { id: 'sinkDelay', kind: 'alert_sink', title: '延误告警投递' },
    { id: 'filterRevenue', kind: 'filter', title: '收益分支校验与去重' },
    { id: 'baselineRevenue', kind: 'lookup_baseline', title: '收益基线' },
    { id: 'deriveRevenue', kind: 'derive', title: '收益偏离评分' },
    { id: 'revenueRisk', kind: 'rule_eval', title: '收益风险规则' },
    { id: 'sinkRevenue', kind: 'alert_sink', title: '收益告警投递' },
  ],
  edges: [
    { id: 'e-source-filterDelay', from: 'sourceFlight', to: 'filterDelay', port: 'out' },
    { id: 'e-filterDelay-baseline', from: 'filterDelay', to: 'baselineDelay', port: 'out' },
    { id: 'e-baseline-deriveDelay', from: 'baselineDelay', to: 'deriveDelay', port: 'out' },
    { id: 'e-derive-delayRisk', from: 'deriveDelay', to: 'delayRisk', port: 'out' },
    { id: 'e-delayRisk-sink', from: 'delayRisk', to: 'sinkDelay', port: 'out' },
    { id: 'e-source-filterRevenue', from: 'sourceFlight', to: 'filterRevenue', port: 'out' },
    { id: 'e-filterRevenue-baseline', from: 'filterRevenue', to: 'baselineRevenue', port: 'out' },
    { id: 'e-baseline-deriveRevenue', from: 'baselineRevenue', to: 'deriveRevenue', port: 'out' },
    { id: 'e-derive-revenueRisk', from: 'deriveRevenue', to: 'revenueRisk', port: 'out' },
    { id: 'e-revenueRisk-sink', from: 'revenueRisk', to: 'sinkRevenue', port: 'out' },
  ],
  taps: [],
};

/** Exact real BettaFish × TrendRadar 15-backbone-node + 2-Side-Tap topology */
const BETTAFISH_RADAR_IR: LayoutFlowIR = {
  nodes: [
    // Layer 0: 3 parallel real live sources
    { id: 'baiduSource', kind: 'source_http', title: '百度实时热搜源' },
    { id: 'biliSource', kind: 'source_http', title: 'B站全网热门源' },
    { id: 'hnSource', kind: 'source_http', title: 'HN全球科技热帖源' },
    // Layer 1: 3 parallel clean/filter
    { id: 'cleanBaidu', kind: 'filter', title: '百度热榜去重降噪' },
    { id: 'cleanBili', kind: 'filter', title: 'B站互动密度清洗' },
    { id: 'cleanHn', kind: 'filter', title: 'HN规范URL去重' },
    // Layer 2: 4 parallel BettaFish × TrendRadar engines
    { id: 'queryEngine', kind: 'derive', title: 'Query引擎·跨源词元归一化' },
    { id: 'mediaEngine', kind: 'derive', title: 'Media引擎·弹幕评论极化烈度' },
    { id: 'insightEngine', kind: 'derive', title: 'Insight引擎·平台基线突刺倍率' },
    { id: 'trendRanker', kind: 'derive', title: 'TrendRadar·权重综合热度' },
    // Layer 3: Forum merge
    { id: 'forumMerge', kind: 'group_agg', title: 'Forum引擎·多源观点碰撞归因' },
    // Layer 4: MiroFish fusion
    { id: 'miroFusion', kind: 'derive', title: '爆发势能与争议合分' },
    // Layer 5: Dual risk rules
    { id: 'heatBurstRule', kind: 'rule_eval', title: '全网热度突刺规则' },
    { id: 'crisisPolarRule', kind: 'rule_eval', title: '争议极化危机规则' },
    // Layer 6: Sink
    { id: 'crisisDispatch', kind: 'alert_sink', title: '站内舆情危机投递' },
  ],
  edges: [
    { id: 'e-baidu-clean', from: 'baiduSource', to: 'cleanBaidu', port: 'out' },
    { id: 'e-bili-clean', from: 'biliSource', to: 'cleanBili', port: 'out' },
    { id: 'e-hn-clean', from: 'hnSource', to: 'cleanHn', port: 'out' },
    { id: 'e-cleanBaidu-query', from: 'cleanBaidu', to: 'queryEngine', port: 'out' },
    { id: 'e-cleanBili-media', from: 'cleanBili', to: 'mediaEngine', port: 'out' },
    { id: 'e-cleanBili-insight', from: 'cleanBili', to: 'insightEngine', port: 'out' },
    { id: 'e-cleanHn-trend', from: 'cleanHn', to: 'trendRanker', port: 'out' },
    { id: 'e-query-forum', from: 'queryEngine', to: 'forumMerge', port: 'out' },
    { id: 'e-media-forum', from: 'mediaEngine', to: 'forumMerge', port: 'out' },
    { id: 'e-insight-forum', from: 'insightEngine', to: 'forumMerge', port: 'out' },
    { id: 'e-trend-forum', from: 'trendRanker', to: 'forumMerge', port: 'out' },
    { id: 'e-forum-miro', from: 'forumMerge', to: 'miroFusion', port: 'out' },
    { id: 'e-miro-heatRule', from: 'miroFusion', to: 'heatBurstRule', port: 'out' },
    { id: 'e-forum-crisisRule', from: 'forumMerge', to: 'crisisPolarRule', port: 'out' },
    { id: 'e-heatRule-sink', from: 'heatBurstRule', to: 'crisisDispatch', port: 'out' },
    { id: 'e-crisisRule-sink', from: 'crisisPolarRule', to: 'crisisDispatch', port: 'out' },
  ],
  taps: [
    { id: 'tapBaiduRaw', nodeId: 'cleanBaidu', at: 'post_output', columns: ['topic', 'platform'] },
    { id: 'tapBiliRaw', nodeId: 'cleanBili', at: 'post_output', columns: ['topic', 'danmakuCount'] },
  ],
};

// ── Shared Strict Invariant Checker ─────────────────────────────────────────

function assertLayoutInvariants(layout: SerpentineLayoutResult, label: string): void {
  const { cavity, nodeList, pipes, viewport } = layout;

  // 1. Cavity is strictly positive and centered inside viewport
  expect(cavity.w, `${label}: cavity width`).toBeGreaterThan(100);
  expect(cavity.h, `${label}: cavity height`).toBeGreaterThan(100);
  expect(cavity.x, `${label}: cavity x`).toBeGreaterThan(0);
  expect(cavity.y, `${label}: cavity y`).toBeGreaterThan(0);

  // 2. Zero node-box overlap with cavity + strictly within viewport bounds
  for (const n of nodeList) {
    const box = { x: n.x, y: n.y, w: n.w, h: n.h };
    expect(n.x, `${label}: node ${n.nodeId} left bound`).toBeGreaterThanOrEqual(0);
    expect(n.y, `${label}: node ${n.nodeId} top bound`).toBeGreaterThanOrEqual(0);
    expect(n.x + n.w, `${label}: node ${n.nodeId} right bound`).toBeLessThanOrEqual(viewport.width + 0.01);
    expect(n.y + n.h, `${label}: node ${n.nodeId} bottom bound`).toBeLessThanOrEqual(viewport.height + 0.01);
    expect(
      rectsOverlap(box, cavity, -0.01),
      `${label}: node ${n.nodeId} overlaps cavity`,
    ).toBe(false);
    if (!n.isSideTap) {
      expect(
        rectsOverlap(box, cavity.keepOut, -0.01),
        `${label}: backbone node ${n.nodeId} intrudes into cavity keepOut`,
      ).toBe(false);
    }
  }

  // 3. Zero node-box overlap between any pair of distinct nodes
  for (let i = 0; i < nodeList.length; i++) {
    for (let j = i + 1; j < nodeList.length; j++) {
      const a = nodeList[i];
      const b = nodeList[j];
      expect(
        rectsOverlap({ x: a.x, y: a.y, w: a.w, h: a.h }, { x: b.x, y: b.y, w: b.w, h: b.h }, -0.01),
        `${label}: nodes ${a.nodeId} and ${b.nodeId} overlap`,
      ).toBe(false);
    }
  }

  // 4. Zero main/fork/merge/jump pipe intersection with cavity
  for (const pipe of pipes) {
    expect(pipe.totalLength, `${label}: pipe ${pipe.id} length`).toBeGreaterThan(0);
    expect(pipe.lutXY.length, `${label}: pipe ${pipe.id} lutXY`).toBe(pipe.sampleCount * 2);
    expect(pipe.lutAngle.length, `${label}: pipe ${pipe.id} lutAngle`).toBe(pipe.sampleCount);

    if (pipe.track === 'main' || pipe.track === 'fork' || pipe.track === 'merge' || pipe.track === 'jump') {
      for (let i = 0; i < pipe.waypoints.length - 1; i++) {
        expect(
          segmentIntersectsRect(pipe.waypoints[i], pipe.waypoints[i + 1], cavity, -0.5),
          `${label}: pipe ${pipe.id} (${pipe.track}) segment ${i} intersects cavity`,
        ).toBe(false);
      }
      // Also check every baked LUT point stays strictly outside cavity
      for (let k = 0; k < pipe.sampleCount; k++) {
        const px = pipe.lutXY[k * 2];
        const py = pipe.lutXY[k * 2 + 1];
        const insideCavity =
          px > cavity.x + 0.5 &&
          px < cavity.x + cavity.w - 0.5 &&
          py > cavity.y + 0.5 &&
          py < cavity.y + cavity.h - 0.5;
        expect(
          insideCavity,
          `${label}: pipe ${pipe.id} LUT sample ${k} (${px}, ${py}) inside cavity`,
        ).toBe(false);
      }
    }
  }
}

function assertLutAccuracyAndUniformity(
  lutXY: Float32Array,
  lutAngle: Float32Array,
  totalLength: number,
  expectedStart: Point2D,
  expectedEnd: Point2D,
  label: string,
): void {
  const n = lutAngle.length;
  expect(n, `${label}: sampleCount`).toBeGreaterThanOrEqual(2);
  expect(lutXY.length, `${label}: interleaved length`).toBe(n * 2);

  // Endpoint accuracy (< 1px)
  const out: LutSample = { x: 0, y: 0, angle: 0 };
  const start = sampleLut(lutXY, lutAngle, 0, out);
  expect(Math.hypot(start.x - expectedStart.x, start.y - expectedStart.y), `${label}: start endpoint`).toBeLessThan(1);
  const end = sampleLut(lutXY, lutAngle, 1, out);
  expect(Math.hypot(end.x - expectedEnd.x, end.y - expectedEnd.y), `${label}: end endpoint`).toBeLessThan(1);

  // Segment spacing uniformity (< 1.5% relative error against uniform step)
  const expectedStep = totalLength / (n - 1);
  let maxRelErr = 0;
  for (let i = 0; i < n - 1; i++) {
    const dx = lutXY[(i + 1) * 2] - lutXY[i * 2];
    const dy = lutXY[(i + 1) * 2 + 1] - lutXY[i * 2 + 1];
    const segDist = Math.hypot(dx, dy);
    const relErr = Math.abs(segDist - expectedStep) / expectedStep;
    if (relErr > maxRelErr) maxRelErr = relErr;
    expect(Number.isFinite(lutAngle[i]), `${label}: finite angle`).toBe(true);
  }
  expect(maxRelErr, `${label}: LUT spacing uniformity relative error`).toBeLessThan(0.015);
}

// ── Test Suite ──────────────────────────────────────────────────────────────

describe('arcLengthLut', () => {
  it('bakes multi-corner orthogonal U-turn paths with <1.5% spacing uniformity and <1px endpoint accuracy', () => {
    const waypoints: Point2D[] = [
      { x: 120, y: 80 },
      { x: 480, y: 80 },
      { x: 480, y: 260 },
      { x: 240, y: 260 },
      { x: 240, y: 440 },
      { x: 640, y: 440 },
    ];
    const baked = buildRoundedPipeGeometry(waypoints, 18);

    expect(baked.svgPath).toContain('M 120 80');
    expect(baked.svgPath).toContain('A ');
    expect(baked.totalLength).toBeGreaterThan(1000);

    assertLutAccuracyAndUniformity(
      baked.lutXY,
      baked.lutAngle,
      baked.totalLength,
      waypoints[0],
      waypoints[waypoints.length - 1],
      'multi-corner U-turn',
    );

    // Zero-allocation reuse of out object
    const reusable: LutSample = { x: 0, y: 0, angle: 0 };
    const mid = sampleLut(baked.lutXY, baked.lutAngle, 0.5, reusable);
    expect(mid).toBe(reusable);
    expect(Number.isFinite(mid.x)).toBe(true);
    expect(Number.isFinite(mid.y)).toBe(true);
    expect(Number.isFinite(mid.angle)).toBe(true);
  });

  it('handles tight fillets without collapsing or producing NaN', () => {
    const tight: Point2D[] = [
      { x: 0, y: 0 },
      { x: 20, y: 0 },
      { x: 20, y: 20 },
      { x: 0, y: 20 },
    ];
    const baked = buildRoundedPipeGeometry(tight, 22);
    assertLutAccuracyAndUniformity(
      baked.lutXY,
      baked.lutAngle,
      baked.totalLength,
      tight[0],
      tight[tight.length - 1],
      'tight hairpin',
    );
  });
});

describe('project1DVpsc', () => {
  it('enforces order, minimum separation, box bounds, and respects weighted anchors', () => {
    const items = [
      { id: 'a', desired: 180, size: 100, weight: 2.0 },
      { id: 'b', desired: 210, size: 100, weight: 1.0 },
      { id: 'c', desired: 220, size: 100, weight: 1.0 },
    ];
    const pos = project1DVpsc(items, 20, 40, 800);
    expect(pos[0]).toBeGreaterThanOrEqual(40 + 50);
    expect(pos[2]).toBeLessThanOrEqual(800 - 50);
    expect(pos[1] - pos[0]).toBeGreaterThanOrEqual(120 - 1e-6);
    expect(pos[2] - pos[1]).toBeGreaterThanOrEqual(120 - 1e-6);
  });
});

describe('computeSerpentineLayout', () => {
  const viewports: LayoutViewport[] = [
    { width: 1120, height: 600 },
    { width: 960, height: 500 },
  ];

  const prefs: CavityPreference[] = [
    { aspectRatio: 'square', density: 'balanced' },
    { aspectRatio: 'wide', density: 'war_room' },
    { aspectRatio: 'square', density: 'editorial_calm' },
  ];

  it('lays out 4-node U-shape with zero cavity/node overlaps and uniform LUTs', () => {
    const ir = makeChainIR(4);
    for (const vp of viewports) {
      const layout = computeSerpentineLayout(ir, vp, { aspectRatio: 'square', density: 'balanced' });
      expect(layout.shape).toBe('u_shape');
      expect(layout.nodeList).toHaveLength(4);
      expect(layout.pipes).toHaveLength(3);
      assertLayoutInvariants(layout, `4-node@${vp.width}x${vp.height}`);
      for (const p of layout.pipes) {
        assertLutAccuracyAndUniformity(
          p.lutXY,
          p.lutAngle,
          p.totalLength,
          p.waypoints[0],
          p.waypoints[p.waypoints.length - 1],
          `4-node pipe ${p.id}`,
        );
      }
    }
  });

  it('lays out 7-node U-shape with parallel fork/merge cleanly around cavity', () => {
    for (const vp of viewports) {
      for (const pref of prefs) {
        const layout = computeSerpentineLayout(SEVEN_NODE_FORK_MERGE_IR, vp, pref);
        expect(layout.shape).toBe('u_shape');
        expect(layout.nodeList).toHaveLength(7);
        assertLayoutInvariants(layout, `7-node@${vp.width}x${vp.height}/${pref.aspectRatio}/${pref.density}`);

        // Verify fork & merge tracks were semantically classified
        const tracks = new Set(layout.pipes.map((p) => p.track));
        expect(tracks.has('fork')).toBe(true);
        expect(tracks.has('merge')).toBe(true);
      }
    }
  });

  it('lays out 11-node C-shape with all 6 semantic tracks (main, fork, merge, side_tap, skip, jump)', () => {
    for (const vp of viewports) {
      const layout = computeSerpentineLayout(ELEVEN_NODE_CSHAPE_IR, vp, 'wide', 'balanced');
      expect(layout.shape).toBe('c_shape');
      expect(layout.nodeList).toHaveLength(12); // 11 backbone + 1 side-tap

      // Verify C-shape bands are all populated
      const bands = new Set(layout.nodeList.filter((n) => !n.isSideTap).map((n) => n.band));
      expect(bands.has('top_lr')).toBe(true);
      expect(bands.has('right_tb')).toBe(true);
      expect(bands.has('bottom_rl')).toBe(true);

      // Verify all 6 semantic tracks exist
      const tracks = new Set(layout.pipes.map((p) => p.track));
      expect(tracks.has('main')).toBe(true);
      expect(tracks.has('fork')).toBe(true);
      expect(tracks.has('merge')).toBe(true);
      expect(tracks.has('side_tap')).toBe(true);
      expect(tracks.has('skip')).toBe(true);
      expect(tracks.has('jump')).toBe(true);

      assertLayoutInvariants(layout, `11-node-C@${vp.width}x${vp.height}`);

      for (const p of layout.pipes) {
        assertLutAccuracyAndUniformity(
          p.lutXY,
          p.lutAngle,
          p.totalLength,
          p.waypoints[0],
          p.waypoints[p.waypoints.length - 1],
          `11-node pipe ${p.id}`,
        );
      }
    }
  });

  it('lays out >12 nodes in full serpentine loop (top_lr -> right_tb -> bottom_rl -> left_bt)', () => {
    const ir = makeChainIR(14);
    const layout = computeSerpentineLayout(ir, { width: 1120, height: 600 }, { aspectRatio: 'square', density: 'war_room' });
    expect(layout.shape).toBe('full_loop');
    const bands = new Set(layout.nodeList.map((n) => n.band));
    expect(bands.has('top_lr')).toBe(true);
    expect(bands.has('right_tb')).toBe(true);
    expect(bands.has('bottom_rl')).toBe(true);
    expect(bands.has('left_bt')).toBe(true);
    assertLayoutInvariants(layout, '14-node-loop');
  });

  it('lays out all 3 real templates (opensky, ai-pulse, aviation-risk) with zero overlaps across viewports', () => {
    const cases: Array<{ name: string; ir: LayoutFlowIR; pref: CavityPreference }> = [
      { name: 'opensky', ir: OPENSKY_IR, pref: { aspectRatio: 'square', density: 'war_room' } },
      { name: 'ai-pulse', ir: AI_PULSE_IR, pref: { aspectRatio: 'square', density: 'editorial_calm' } },
      { name: 'aviation-risk', ir: AVIATION_RISK_IR, pref: { aspectRatio: 'wide', density: 'balanced' } },
    ];

    for (const c of cases) {
      for (const vp of viewports) {
        const layout = computeSerpentineLayout(c.ir, vp, c.pref);
        expect(layout.nodeList).toHaveLength(c.ir.nodes.length);
        assertLayoutInvariants(layout, `${c.name}@${vp.width}x${vp.height}`);

        for (const p of layout.pipes) {
          assertLutAccuracyAndUniformity(
            p.lutXY,
            p.lutAngle,
            p.totalLength,
            p.waypoints[0],
            p.waypoints[p.waypoints.length - 1],
            `${c.name} pipe ${p.id}`,
          );
          // Turnaround pipes must keep comfortable right/left viewport clearance so capsules never clip
          if (p.isUTurn) {
            for (const wp of p.waypoints) {
              expect(wp.x, `${c.name} pipe ${p.id} right clearance`).toBeLessThanOrEqual(vp.width - 30);
              expect(wp.x, `${c.name} pipe ${p.id} left clearance`).toBeGreaterThanOrEqual(30);
            }
          }
        }
      }
    }
  });

  it('exposes deterministic 1-based topological stepOrder following actual data flow (sources -> sinks)', () => {
    const vp: LayoutViewport = { width: 1120, height: 600 };

    // OpenSky: 01 -> 02 -> 03 (top L->R) -> 04 -> 05 -> 06 (bottom R->L)
    const opensky = computeSerpentineLayout(OPENSKY_IR, vp, { aspectRatio: 'square', density: 'war_room' });
    expect(opensky.nodes['openskySource'].stepOrder).toBe(1);
    expect(opensky.nodes['cleanStates'].stepOrder).toBe(2);
    expect(opensky.nodes['deriveStates'].stepOrder).toBe(3);
    expect(opensky.nodes['airspaceSummary'].stepOrder).toBe(4);
    expect(opensky.nodes['descentRisk'].stepOrder).toBe(5);
    expect(opensky.nodes['sinkRadar'].stepOrder).toBe(6);
    // Bottom row flows R->L: step 04 sits to the right of step 06
    expect(opensky.nodes['airspaceSummary'].x).toBeGreaterThan(opensky.nodes['sinkRadar'].x);
    expect(opensky.nodeList.map((n) => n.stepOrder)).toEqual([1, 2, 3, 4, 5, 6]);

    // AI-Pulse: parallel sources (1, 2) -> cleans (3, 4) -> topicAgg (5) -> risk (6) -> sink (7)
    const aiPulse = computeSerpentineLayout(AI_PULSE_IR, vp, { aspectRatio: 'square', density: 'editorial_calm' });
    expect(aiPulse.nodes['topicAgg'].stepOrder).toBe(5);
    expect(aiPulse.nodes['aiPulseRisk'].stepOrder).toBe(6);
    expect(aiPulse.nodes['sinkPulse'].stepOrder).toBe(7);
    expect(aiPulse.nodes['topicAgg'].x).toBeGreaterThan(aiPulse.nodes['sinkPulse'].x);

    // Every non-back DAG edge in aviation-risk strictly increases stepOrder
    const aviation = computeSerpentineLayout(AVIATION_RISK_IR, vp, { aspectRatio: 'wide', density: 'balanced' });
    expect(aviation.nodes['sourceFlight'].stepOrder).toBe(1);
    for (const edge of AVIATION_RISK_IR.edges) {
      expect(aviation.nodes[edge.from].stepOrder).toBeLessThan(aviation.nodes[edge.to].stepOrder);
    }
    expect(aviation.nodeList.map((n) => n.stepOrder)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  it('guarantees literally 0px backbone displacement when adding or removing Side-Taps', () => {
    const vp: LayoutViewport = { width: 1120, height: 600 };
    const pref: CavityPreference = { aspectRatio: 'square', density: 'balanced' };

    const withoutTaps = computeSerpentineLayout({ ...AI_PULSE_IR, taps: [] }, vp, pref);
    const withOneTap = computeSerpentineLayout(
      {
        ...AI_PULSE_IR,
        taps: [{ id: 'tap1', nodeId: 'topicAgg', at: 'pre_aggregate', columns: ['title'] }],
      },
      vp,
      pref,
    );
    const withThreeTaps = computeSerpentineLayout(
      {
        ...AI_PULSE_IR,
        taps: [
          { id: 'tap1', nodeId: 'topicAgg', at: 'pre_aggregate', columns: ['title'] },
          { id: 'tap2', nodeId: 'topicAgg', at: 'rejected_rows', columns: ['canonicalUrl'] },
          { id: 'tap3', nodeId: 'hnClean', at: 'rejected_rows', columns: ['value'] },
        ],
      },
      vp,
      pref,
    );

    assertLayoutInvariants(withoutTaps, 'ai-pulse no taps');
    assertLayoutInvariants(withOneTap, 'ai-pulse 1 tap');
    assertLayoutInvariants(withThreeTaps, 'ai-pulse 3 taps');

    expect(withOneTap.backboneSignature).toBe(withoutTaps.backboneSignature);
    expect(withThreeTaps.backboneSignature).toBe(withoutTaps.backboneSignature);

    for (const node of AI_PULSE_IR.nodes) {
      const base = withoutTaps.nodes[node.id];
      const one = withOneTap.nodes[node.id];
      const three = withThreeTaps.nodes[node.id];

      expect(one.x - base.x).toBe(0);
      expect(one.y - base.y).toBe(0);
      expect(one.w - base.w).toBe(0);
      expect(one.h - base.h).toBe(0);
      expect(one.band).toBe(base.band);

      expect(three.x - base.x).toBe(0);
      expect(three.y - base.y).toBe(0);
      expect(three.w - base.w).toBe(0);
      expect(three.h - base.h).toBe(0);
      expect(three.band).toBe(base.band);
    }

    // Verify tap nodes and synthetic side_tap pipes exist
    expect(withThreeTaps.nodes['tap:tap1']?.isSideTap).toBe(true);
    expect(withThreeTaps.nodes['tap:tap1']?.hostNodeId).toBe('topicAgg');
    expect(withThreeTaps.edges['tap-edge:tap1']?.track).toBe('side_tap');
    expect(withThreeTaps.edges['tap-edge:tap2']?.track).toBe('side_tap');
    expect(withThreeTaps.edges['tap-edge:tap3']?.track).toBe('side_tap');
  });

  it('preserves mental-map band membership when patching a flow with previousLayout', () => {
    const vp: LayoutViewport = { width: 1120, height: 600 };
    const pref: CavityPreference = { aspectRatio: 'square', density: 'balanced' };

    const prev = computeSerpentineLayout(OPENSKY_IR, vp, pref);
    // Append one extra derive step at the end of top_lr / start of bottom_rl
    const patchedIR: LayoutFlowIR = {
      nodes: [
        ...OPENSKY_IR.nodes,
        { id: 'extraAudit', kind: 'derive', title: 'Audit Enrichment' },
      ],
      edges: [
        ...OPENSKY_IR.edges.filter((e) => e.id !== 'e-risk-sink'),
        { id: 'e-risk-audit', from: 'descentRisk', to: 'extraAudit', port: 'out' },
        { id: 'e-audit-sink', from: 'extraAudit', to: 'sinkRadar', port: 'out' },
      ],
      taps: [],
    };

    const next = computeSerpentineLayout(patchedIR, vp, pref, prev);
    assertLayoutInvariants(next, 'patched opensky');

    // Surviving nodes stay in their previous bands
    for (const orig of OPENSKY_IR.nodes) {
      expect(next.nodes[orig.id].band).toBe(prev.nodes[orig.id].band);
    }
  });

  it('handles 15-backbone-node + 2-Side-Tap bettafish-radar DAG cleanly at 1144x588 and 1060x540', () => {
    const denseViewports: LayoutViewport[] = [
      { width: 1144, height: 588 },
      { width: 1060, height: 540 },
    ];

    for (const vp of denseViewports) {
      const pref: CavityPreference = { aspectRatio: 'square', density: 'war_room' };
      const withTaps = computeSerpentineLayout(BETTAFISH_RADAR_IR, vp, pref);
      const withoutTaps = computeSerpentineLayout({ ...BETTAFISH_RADAR_IR, taps: [] }, vp, pref);

      // 15 backbone + 2 Side-Tap virtual nodes = 17 rendered boxes
      expect(withTaps.nodeList).toHaveLength(17);
      expect(withoutTaps.nodeList).toHaveLength(15);
      expect(withTaps.shape).toBe('full_loop');

      // 0 pairwise node overlaps (including Side-Taps), 0 cavity overlaps, strictly within viewport
      assertLayoutInvariants(withTaps, `bettafish-17@${vp.width}x${vp.height}`);
      assertLayoutInvariants(withoutTaps, `bettafish-15@${vp.width}x${vp.height}`);

      // Verify clean topological stepOrder 1..15 on all backbone nodes & strictly increasing along edges
      const backboneBoxes = withTaps.nodeList.filter((n) => !n.isSideTap);
      expect(backboneBoxes.map((n) => n.stepOrder)).toEqual(
        Array.from({ length: 15 }, (_, i) => i + 1),
      );
      for (const edge of BETTAFISH_RADAR_IR.edges) {
        expect(withTaps.nodes[edge.from].stepOrder).toBeLessThan(withTaps.nodes[edge.to].stepOrder);
      }

      // Verify readable node heights (>= 50px) and clean cavity proportions
      for (const n of backboneBoxes) {
        expect(n.h, `${n.nodeId} height@${vp.width}x${vp.height}`).toBeGreaterThanOrEqual(50);
        expect(n.w, `${n.nodeId} width@${vp.width}x${vp.height}`).toBeGreaterThanOrEqual(136);
      }

      // Verify literally 0px backbone displacement when adding/removing the 2 Side-Taps
      expect(withTaps.backboneSignature).toBe(withoutTaps.backboneSignature);
      for (const n of BETTAFISH_RADAR_IR.nodes) {
        const a = withoutTaps.nodes[n.id];
        const b = withTaps.nodes[n.id];
        expect(b.x - a.x).toBe(0);
        expect(b.y - a.y).toBe(0);
        expect(b.w - a.w).toBe(0);
        expect(b.h - a.h).toBe(0);
        expect(b.band).toBe(a.band);
      }

      // Verify both Side-Taps and their synthetic side_tap pipes exist with valid LUTs
      expect(withTaps.nodes['tap:tapBaiduRaw']?.isSideTap).toBe(true);
      expect(withTaps.nodes['tap:tapBiliRaw']?.isSideTap).toBe(true);
      expect(withTaps.edges['tap-edge:tapBaiduRaw']?.track).toBe('side_tap');
      expect(withTaps.edges['tap-edge:tapBiliRaw']?.track).toBe('side_tap');

      for (const p of withTaps.pipes) {
        assertLutAccuracyAndUniformity(
          p.lutXY,
          p.lutAngle,
          p.totalLength,
          p.waypoints[0],
          p.waypoints[p.waypoints.length - 1],
          `bettafish@${vp.width}x${vp.height} pipe ${p.id}`,
        );
      }
    }
  });

  it('lays out 34-node (30 backbone + 4 Side-Tap) L2 virtual circuit cleanly at 2080x1160', () => {
    const chain30 = makeChainIR(30);
    const megaIR: LayoutFlowIR = {
      ...chain30,
      taps: [
        { id: 't1', nodeId: 'n3', at: 'rejected_rows', columns: ['raw'] },
        { id: 't2', nodeId: 'n15', at: 'post_output', columns: ['raw'] },
        { id: 't3', nodeId: 'n22', at: 'post_output', columns: ['raw'] },
        { id: 't4', nodeId: 'n27', at: 'post_output', columns: ['raw'] },
      ],
    };
    const layout = computeSerpentineLayout(
      megaIR,
      { width: 2080, height: 1160 },
      { aspectRatio: 'square', density: 'war_room' },
    );
    expect(layout.nodeList).toHaveLength(34);
    expect(layout.viewport).toEqual({ width: 2080, height: 1160 });
    assertLayoutInvariants(layout, '34-node-L2@2080x1160');
    for (const p of layout.pipes) {
      assertLutAccuracyAndUniformity(
        p.lutXY,
        p.lutAngle,
        p.totalLength,
        p.waypoints[0],
        p.waypoints[p.waypoints.length - 1],
        `34-node-L2 pipe ${p.id}`,
      );
    }
  });

  it('handles cyclic graphs and empty IR safely without throwing or looping infinitely', () => {
    const empty = computeSerpentineLayout({ nodes: [], edges: [], taps: [] }, { width: 960, height: 500 });
    expect(empty.nodeList).toHaveLength(0);
    expect(empty.pipes).toHaveLength(0);
    expect(empty.cavity.w).toBeGreaterThan(100);

    const cyclic: LayoutFlowIR = {
      nodes: [
        { id: 'a', kind: 'source_table', title: 'A' },
        { id: 'b', kind: 'derive', title: 'B' },
        { id: 'c', kind: 'filter', title: 'C' },
        { id: 'd', kind: 'alert_sink', title: 'D' },
      ],
      edges: [
        { id: 'e1', from: 'a', to: 'b', port: 'out' },
        { id: 'e2', from: 'b', to: 'c', port: 'out' },
        { id: 'e3', from: 'c', to: 'b', port: 'out' }, // cycle back-edge!
        { id: 'e4', from: 'c', to: 'd', port: 'out' },
      ],
      taps: [],
    };
    const layout = computeSerpentineLayout(cyclic, { width: 960, height: 500 });
    expect(layout.nodeList).toHaveLength(4);
    expect(layout.edges['e3']?.isBackEdge).toBe(true);
    assertLayoutInvariants(layout, 'cyclic 4-node');
  });
});
