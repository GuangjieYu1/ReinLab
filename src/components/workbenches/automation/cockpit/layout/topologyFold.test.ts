import { describe, expect, it } from 'vitest';
import type { AutomationCockpit } from '../../../../../../packages/contracts/src/automation-cockpit';
import { sampleLut, type LutSample, type Point2D } from './arcLengthLut';
import {
  computeSerpentineLayout,
  MICRO_VIRTUAL_VIEWPORT,
  rectsOverlap,
  segmentIntersectsRect,
  type SerpentineLayoutResult,
} from './serpentineLayout';
import {
  computeSubsystemEnclosures,
  deriveSubsystemsFromIR,
  foldCockpitTopology,
  type FoldFlowIR,
  type SubsystemDef,
} from './topologyFold';

// ── Exact 34-Node (30 Backbone + 4 Side-Tap) 6-Subsystem Benchmark IR ───────

function buildCacheAuditMesh34(): {
  ir: FoldFlowIR;
  subsystems: SubsystemDef[];
  frame: AutomationCockpit.CockpitFrame;
} {
  const defs: Array<{
    subId: string;
    code: string;
    title: string;
    nodes: Array<{ id: string; kind: string; title: string; health?: AutomationCockpit.NodeHealth; hero?: string; xray?: string; status?: AutomationCockpit.StatusLevel }>;
    tap?: { id: string; nodeId: string; at: string };
  }> = [
    {
      subId: 'sub-ingress',
      code: 'S01',
      title: '多端接入与安全隔离',
      nodes: [
        { id: 'deviceGateway', kind: 'source_table', title: '多端设备网关' },
        { id: 'privateSafetyGate', kind: 'filter', title: '私有隔离闸门' },
        { id: 'sessionIsolate', kind: 'derive', title: '独立会话隔离' },
        { id: 'sseWaitStart', kind: 'derive', title: 'SSE 首字计时' },
        { id: 'queryNormalize', kind: 'derive', title: '公共问法归一' },
      ],
      tap: { id: 'tapPrivateAudit', nodeId: 'privateSafetyGate', at: 'rejected_rows' },
    },
    {
      subId: 'sub-cache',
      code: 'S02',
      title: 'Redis 分层公共缓存',
      nodes: [
        { id: 'kbNamespaceBind', kind: 'derive', title: '知识库版本命名空间' },
        { id: 'redisL1Lookup', kind: 'derive', title: 'Redis L1 精确查找' },
        { id: 'redisL2Synonym', kind: 'derive', title: 'Redis L2 同义映射' },
        { id: 'cacheFastReply', kind: 'derive', title: '30ms 命中秒回' },
        { id: 'cacheHitStats', kind: 'derive', title: '节算统计 HINCRBY' },
      ],
    },
    {
      subId: 'sub-queue',
      code: 'S03',
      title: '老化排队与并发合并',
      nodes: [
        { id: 'missQueueEntry', kind: 'derive', title: '未命中热点入队' },
        { id: 'singleflightMerge', kind: 'derive', title: 'Singleflight 并发合并' },
        { id: 'priorityP2Queue', kind: 'derive', title: 'P2 队列位次估算', health: 'warning', hero: '2150 ms', xray: '2150 ms', status: 'warn' },
        { id: 'agingPatrol', kind: 'derive', title: '0.5s 老化巡视器', health: 'warning', hero: '3820 ms', xray: '3820 ms', status: 'warn' },
        { id: 'p0Escalation', kind: 'derive', title: '等待>=4s 提权 P0', health: 'critical', hero: '4280 ms', xray: '4280 ms P0', status: 'critical' },
      ],
    },
    {
      subId: 'sub-vllm',
      code: 'S04',
      title: 'vLLM 推理与工具链',
      nodes: [
        { id: 'vllmSlotAssign', kind: 'derive', title: 'vLLM GPU 槽位派发' },
        { id: 'kbMapToolCall', kind: 'derive', title: '知识库与地图只读调用' },
        { id: 'vllmStreamInfer', kind: 'derive', title: 'vLLM 流式吐字' },
        { id: 'replyDesensitize', kind: 'derive', title: '回答脱敏与版本标注' },
        { id: 'intakeAsyncPool', kind: 'derive', title: '异步待巡检流水池' },
      ],
      tap: { id: 'tapIntakeRaw', nodeId: 'intakeAsyncPool', at: 'post_output' },
    },
    {
      subId: 'sub-inspect',
      code: 'S05',
      title: '04 巡检聚类与消费',
      nodes: [
        { id: 'waterlineTrigger', kind: 'derive', title: '三条件水位触发' },
        { id: 'batchClaimScan', kind: 'derive', title: '游标认领批次加锁' },
        { id: 'aiSemanticCluster', kind: 'derive', title: '04 AI 语义聚类' },
        { id: 'kbOriginVerify', kind: 'derive', title: '知识库原文核对' },
        { id: 'consumeAckDone', kind: 'derive', title: '批次消费确认 CONSUMED' },
      ],
      tap: { id: 'tapColdBucket', nodeId: 'aiSemanticCluster', at: 'post_output' },
    },
    {
      subId: 'sub-govern',
      code: 'S06',
      title: '治理回写与版本闭环',
      nodes: [
        { id: 'proposalRanker', kind: 'derive', title: '入缓存建议单排序' },
        { id: 'opsApprovalGate', kind: 'derive', title: '04 人工批准闸门' },
        { id: 'redisWriteback', kind: 'derive', title: '受控回写 Redis' },
        { id: 'agingHotAlertRule', kind: 'rule_eval', title: '队列>=4s 提权红线', health: 'critical', hero: '4280 ms', xray: 'CRIT 4280ms', status: 'critical' },
        { id: 'governAlertSink', kind: 'alert_sink', title: '04 治理告警投递', health: 'critical', hero: '3 CRIT', xray: 'FIRING', status: 'critical' },
      ],
      tap: { id: 'tapProposalSnap', nodeId: 'proposalRanker', at: 'post_output' },
    },
  ];

  const allNodes: FoldFlowIR['nodes'][number][] = [];
  const allTaps: FoldFlowIR['taps'][number][] = [];
  const subsystems: SubsystemDef[] = [];
  const nodeFrames: Record<string, AutomationCockpit.NodeFrame> = {};

  defs.forEach((d, idx) => {
    subsystems.push({
      id: d.subId,
      code: d.code,
      title: d.title,
      order: idx + 1,
      nodeIds: d.nodes.map((n) => n.id),
      ...(d.tap ? { tapIds: [d.tap.id] } : {}),
    });
    for (const n of d.nodes) {
      allNodes.push({ id: n.id, kind: n.kind, title: n.title, config: {} });
      nodeFrames[n.id] = {
        nodeId: n.id,
        health: n.health ?? 'ok',
        heroValue: n.hero ?? '9 行',
        inRows: 10,
        outRows: 9,
        sparkline: [12, 18, 22, 30],
        entityValues: {
          'REQ-A': {
            display: n.xray ?? '28 ms',
            raw: 4280,
            status: n.status ?? 'ok',
          },
          'REQ-D': {
            display: '28 ms L2',
            raw: 28,
            status: 'ok',
          },
        },
        internals: {
          kind: n.kind,
          summary: n.title,
          exprPreview: `${n.id}()`,
          sampleKv: [{ k: 'entity', v: 'REQ-A' }],
        },
      };
    }
    if (d.tap) {
      allTaps.push({
        id: d.tap.id,
        nodeId: d.tap.nodeId,
        at: d.tap.at,
        columns: ['requestId', 'raw_evidence'],
        ttlDays: 14,
      });
    }
  });

  const edges: FoldFlowIR['edges'][number][] = [];
  const edgePayloads: Record<string, AutomationCockpit.EdgePayloadFrame> = {};
  for (let i = 0; i < allNodes.length - 1; i++) {
    const id = `e-${i + 1}`;
    edges.push({ id, from: allNodes[i].id, to: allNodes[i + 1].id, port: 'out' });
    edgePayloads[id] = {
      edgeId: id,
      flowRate: 9,
      severity: i >= 12 && i <= 15 ? 'critical' : 'ok',
      capsules: [
        { entityKey: 'REQ-A', text: '手机A · 4280ms', severity: i >= 12 ? 'critical' : 'ok' },
      ],
    };
  }

  const ir: FoldFlowIR = {
    schemaVersion: 1,
    nodes: allNodes,
    edges,
    triggers: [{ kind: 'manual' }],
    taps: allTaps,
    suppressedSentinels: [],
  };

  const frame: AutomationCockpit.CockpitFrame = {
    flowDigest: 'a'.repeat(64),
    runId: 'run-mesh-34',
    asOf: '2026-12-26T02:00:00.000Z',
    clockMode: 'live',
    entities: [
      { entityKey: 'REQ-A', label: '手机A·海博馆哪能吃饭', status: 'critical', score: 4280, cells: { waitMs: 4280 } },
      { entityKey: 'REQ-D', label: '手机D·馆里餐厅在几楼', status: 'ok', score: 28, cells: { waitMs: 28 } },
    ],
    nodeFrames,
    edgePayloads,
    centerpieceData: {
      kind: 'MULTI_AXIS_TELEMETRY_SCOPE',
      data: { axes: [], healthScore: 72, statusLabel: 'WARN', headlineMetric: '4280 ms' },
    },
    dockData: [
      { slotId: 'd1', kind: 'SPARK_BAND_SERIES', title: 'S1', data: { currentLabel: '4280ms', series: [] } },
      { slotId: 'd2', kind: 'RANKED_DEVIATION_BAR', title: 'S2', data: { maxAbsDeviation: 100, items: [] } },
      { slotId: 'd3', kind: 'DISTRIBUTION_HISTO_HEAT', title: 'S3', data: { fieldLabel: 'waitMs', p50Label: '1s', p95Label: '4s', bins: [] } },
      { slotId: 'd4', kind: 'EVENT_LOG_WATERFALL', title: 'S4', data: { items: [], totalCount: 0 } },
    ],
    streamDiagnostics: [],
    emergencyAlert: null,
  };

  return { ir, subsystems, frame };
}

function assertStrictGeometry(layout: SerpentineLayoutResult, label: string): void {
  const { cavity, nodeList, pipes, viewport } = layout;

  for (const n of nodeList) {
    expect(n.x, `${label}: ${n.nodeId} x>=0`).toBeGreaterThanOrEqual(0);
    expect(n.y, `${label}: ${n.nodeId} y>=0`).toBeGreaterThanOrEqual(0);
    expect(n.x + n.w, `${label}: ${n.nodeId} right<=W`).toBeLessThanOrEqual(viewport.width + 0.01);
    expect(n.y + n.h, `${label}: ${n.nodeId} bottom<=H`).toBeLessThanOrEqual(viewport.height + 0.01);
    expect(rectsOverlap(n, cavity, -0.01), `${label}: ${n.nodeId} overlaps cavity`).toBe(false);
    if (!n.isSideTap) {
      expect(rectsOverlap(n, cavity.keepOut, -0.01), `${label}: ${n.nodeId} intrudes keepOut`).toBe(false);
    }
  }

  for (let i = 0; i < nodeList.length; i++) {
    for (let j = i + 1; j < nodeList.length; j++) {
      expect(
        rectsOverlap(nodeList[i], nodeList[j], -0.01),
        `${label}: ${nodeList[i].nodeId} overlaps ${nodeList[j].nodeId}`,
      ).toBe(false);
    }
  }

  const out: LutSample = { x: 0, y: 0, angle: 0 };
  for (const p of pipes) {
    expect(p.totalLength, `${label}: pipe ${p.id} length`).toBeGreaterThan(0);
    for (let i = 0; i < p.waypoints.length - 1; i++) {
      if (p.track !== 'skip' && p.track !== 'side_tap') {
        expect(
          segmentIntersectsRect(p.waypoints[i], p.waypoints[i + 1], cavity, -0.5),
          `${label}: pipe ${p.id} seg ${i} intersects cavity`,
        ).toBe(false);
      }
    }

    // LUT spacing uniformity (<1.5%) & endpoint accuracy (<1px)
    const startPt: Point2D = p.waypoints[0];
    const endPt: Point2D = p.waypoints[p.waypoints.length - 1];
    const s0 = sampleLut(p.lutXY, p.lutAngle, 0, out);
    expect(Math.hypot(s0.x - startPt.x, s0.y - startPt.y)).toBeLessThan(1);
    const s1 = sampleLut(p.lutXY, p.lutAngle, 1, out);
    expect(Math.hypot(s1.x - endPt.x, s1.y - endPt.y)).toBeLessThan(1);

    const expectedStep = p.totalLength / (p.sampleCount - 1);
    let maxRelErr = 0;
    for (let k = 0; k < p.sampleCount - 1; k++) {
      const dist = Math.hypot(
        p.lutXY[(k + 1) * 2] - p.lutXY[k * 2],
        p.lutXY[(k + 1) * 2 + 1] - p.lutXY[k * 2 + 1],
      );
      const err = Math.abs(dist - expectedStep) / expectedStep;
      if (err > maxRelErr) maxRelErr = err;
    }
    expect(maxRelErr, `${label}: pipe ${p.id} LUT uniformity`).toBeLessThan(0.015);
  }
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe('topologyFold — 3-tier Semantic Zoom on 34-node (30+4) architecture', () => {
  const { ir, subsystems, frame } = buildCacheAuditMesh34();

  it('L0_MACRO @ 1144x588 folds 34 nodes into exactly 6 Macro Super-Nodes with 0 overlaps', () => {
    const folded = foldCockpitTopology(ir, subsystems, frame, {
      tier: 'L0_MACRO',
      expandedSubsystemIds: [],
      selectedEntityKey: 'REQ-A',
    });

    expect(folded.totalRawNodes).toBe(34);
    expect(folded.visibleNodes).toBe(6);
    expect(folded.virtualIr.nodes).toHaveLength(6);
    expect(folded.virtualIr.taps).toHaveLength(0);
    expect(folded.virtualIr.edges).toHaveLength(5);

    // Every arterial super-edge uses edge:macro:* prefix
    for (const e of folded.virtualIr.edges) {
      expect(e.id.startsWith('edge:macro:')).toBe(true);
      expect(folded.virtualEdgePayloads[e.id]).toBeDefined();
    }

    // Verify MacroClusterMeta aggregation (S03 has 1 CRIT + 2 WARN; S06 has 2 CRIT)
    expect(folded.macroClusters['sub-queue'].critCount).toBe(1);
    expect(folded.macroClusters['sub-queue'].warnCount).toBe(2);
    expect(folded.macroClusters['sub-queue'].worstHealth).toBe('critical');
    expect(folded.macroClusters['sub-queue'].childHealths).toHaveLength(5);
    expect(folded.macroClusters['sub-ingress'].childTapIds).toEqual(['tapPrivateAudit']);
    expect(folded.virtualNodeFrames['macro:sub-queue']?.entityValues['REQ-A']?.status).toBe('critical');

    const layout = computeSerpentineLayout(
      folded.virtualIr,
      { width: 1144, height: 588 },
      { aspectRatio: 'square', density: 'war_room', nodeToSubsystem: folded.nodeToSubsystem },
    );
    expect(layout.nodeList).toHaveLength(6);
    for (const box of layout.nodeList) {
      expect(box.isMacroCluster).toBe(true);
      expect(box.subsystemId).toBeTruthy();
      expect(box.w).toBeGreaterThanOrEqual(180);
      expect(box.h).toBeGreaterThanOrEqual(74);
    }

    assertStrictGeometry(layout, 'L0_MACRO@1144x588');
    expect(computeSubsystemEnclosures(layout, folded)).toHaveLength(0);
  });

  it('L1_FOCUS (sub-queue) @ 1144x588 yields 5 macro + 5 children = 10 nodes with clean enclosure and 0 overlaps', () => {
    const folded = foldCockpitTopology(ir, subsystems, frame, {
      tier: 'L1_FOCUS',
      expandedSubsystemIds: ['sub-queue'],
      selectedEntityKey: 'REQ-A',
    });

    expect(folded.expandedSubsystemIds).toEqual(['sub-queue']);
    expect(folded.virtualIr.nodes).toHaveLength(10); // 5 macro + 5 real children
    expect(folded.visibleNodes).toBe(10);

    // Boundary edges rewired cleanly across collapsed macros & expanded children
    const edgePairs = folded.virtualIr.edges.map((e) => `${e.from}->${e.to}`);
    expect(edgePairs).toContain('macro:sub-cache->missQueueEntry');
    expect(edgePairs).toContain('p0Escalation->macro:sub-vllm');
    expect(edgePairs).toContain('missQueueEntry->singleflightMerge');

    const layout = computeSerpentineLayout(
      folded.virtualIr,
      { width: 1144, height: 588 },
      { aspectRatio: 'square', density: 'war_room', nodeToSubsystem: folded.nodeToSubsystem },
    );

    expect(layout.nodeList).toHaveLength(10);
    assertStrictGeometry(layout, 'L1_FOCUS(sub-queue)@1144x588');

    const enclosures = computeSubsystemEnclosures(layout, folded);
    expect(enclosures).toHaveLength(1);
    const enc = enclosures[0];
    expect(enc.subsystemId).toBe('sub-queue');
    expect(enc.childCount).toBe(5);
    expect(rectsOverlap(enc, layout.cavity, -0.01)).toBe(false);

    // Enclosure does not overlap any collapsed macro super-node!
    for (const box of layout.nodeList) {
      if (box.isMacroCluster) {
        expect(
          rectsOverlap(enc, box, -0.01),
          `enclosure overlaps macro ${box.nodeId}`,
        ).toBe(false);
      }
    }
  });

  it('L1_FOCUS works cleanly for EVERY subsystem S01..S06 (including subsystems with Side-Taps) and auto-picks highest-crit when empty', () => {
    // Auto-pick when expandedSubsystemIds is empty -> S06 has 2 CRIT > S03's 1 CRIT
    const autoFocused = foldCockpitTopology(ir, subsystems, frame, {
      tier: 'L1_FOCUS',
      expandedSubsystemIds: [],
      selectedEntityKey: 'REQ-A',
    });
    expect(autoFocused.expandedSubsystemIds).toEqual(['sub-govern']);

    for (const sub of subsystems) {
      const folded = foldCockpitTopology(ir, subsystems, frame, {
        tier: 'L1_FOCUS',
        expandedSubsystemIds: [sub.id],
        selectedEntityKey: 'REQ-A',
      });
      const expectedTaps = sub.tapIds?.length ?? 0;
      expect(folded.visibleNodes).toBe(10 + expectedTaps);

      const layout = computeSerpentineLayout(
        folded.virtualIr,
        { width: 1144, height: 588 },
        { aspectRatio: 'square', density: 'war_room', nodeToSubsystem: folded.nodeToSubsystem },
      );
      expect(layout.nodeList).toHaveLength(10 + expectedTaps);
      assertStrictGeometry(layout, `L1_FOCUS(${sub.code})@1144x588`);

      const enclosures = computeSubsystemEnclosures(layout, folded);
      expect(enclosures.length).toBeGreaterThanOrEqual(1);
      for (const enc of enclosures) {
        expect(rectsOverlap(enc, layout.cavity, -0.01)).toBe(false);
      }
    }
  });

  it('L2_MICRO @ 2080x1160 lays out all 34 nodes (30 backbone + 4 taps) with 0 overlaps and valid LUTs', () => {
    const folded = foldCockpitTopology(ir, subsystems, frame, {
      tier: 'L2_MICRO',
      expandedSubsystemIds: [],
      selectedEntityKey: 'REQ-A',
    });

    expect(folded.visibleNodes).toBe(34);
    expect(folded.virtualIr.nodes).toHaveLength(30);
    expect(folded.virtualIr.taps).toHaveLength(4);

    // Works both when passing 2080x1160 explicitly and when passing 1144x588 (auto-expands!)
    const layoutExplicit = computeSerpentineLayout(
      folded.virtualIr,
      MICRO_VIRTUAL_VIEWPORT,
      { aspectRatio: 'square', density: 'war_room', nodeToSubsystem: folded.nodeToSubsystem },
    );
    expect(layoutExplicit.viewport).toEqual(MICRO_VIRTUAL_VIEWPORT);
    expect(layoutExplicit.nodeList).toHaveLength(34);
    expect(layoutExplicit.pipes).toHaveLength(33); // 29 backbone + 4 side_tap
    assertStrictGeometry(layoutExplicit, 'L2_MICRO@2080x1160');

    // Generous readable cards for FlowIR internals
    for (const box of layoutExplicit.nodeList) {
      if (!box.isSideTap) {
        expect(box.w).toBeGreaterThanOrEqual(152);
        expect(box.h).toBeGreaterThanOrEqual(60);
      }
    }

    // 0px backbone displacement when stripping the 4 Side-Taps
    const withoutTaps = computeSerpentineLayout(
      { ...folded.virtualIr, taps: [] },
      MICRO_VIRTUAL_VIEWPORT,
      { aspectRatio: 'square', density: 'war_room', nodeToSubsystem: folded.nodeToSubsystem },
    );
    for (const node of folded.virtualIr.nodes) {
      const a = withoutTaps.nodes[node.id];
      const b = layoutExplicit.nodes[node.id];
      expect(b.x - a.x).toBe(0);
      expect(b.y - a.y).toBe(0);
    }

    // Subsystem enclosures exist and stay clear of cavity
    const enclosures = computeSubsystemEnclosures(layoutExplicit, folded);
    expect(enclosures.length).toBeGreaterThanOrEqual(6);
    for (const enc of enclosures) {
      expect(rectsOverlap(enc, layoutExplicit.cavity, -0.01)).toBe(false);
    }

    // Auto-expansion when container viewport is smaller (1144x588)
    const autoExpanded = computeSerpentineLayout(
      folded.virtualIr,
      { width: 1144, height: 588 },
      { aspectRatio: 'square', density: 'war_room', nodeToSubsystem: folded.nodeToSubsystem },
    );
    expect(autoExpanded.viewport.width).toBeGreaterThanOrEqual(2080);
    expect(autoExpanded.viewport.height).toBeGreaterThanOrEqual(1160);
    assertStrictGeometry(autoExpanded, 'L2_MICRO(auto-expand)');
  });

  it('automatically derives balanced subsystems for ANY FlowIR when blueprint.subsystems is omitted', () => {
    const derived = deriveSubsystemsFromIR(ir);
    expect(derived.length).toBe(6);
    const covered = derived.flatMap((s) => s.nodeIds);
    expect(new Set(covered).size).toBe(30);

    const folded = foldCockpitTopology(ir, undefined, frame, {
      tier: 'L0_MACRO',
      expandedSubsystemIds: [],
    });
    expect(folded.virtualIr.nodes).toHaveLength(6);
    const layout = computeSerpentineLayout(
      folded.virtualIr,
      { width: 1144, height: 588 },
      { aspectRatio: 'square', density: 'balanced', nodeToSubsystem: folded.nodeToSubsystem },
    );
    assertStrictGeometry(layout, 'auto-derived-L0@1144x588');
  });
});
