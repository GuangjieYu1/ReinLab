import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BenchChrome } from '../../WorkbenchStudio';
import './rhine-console.css';

interface RhineConsoleDemoProps {
  chrome: BenchChrome;
  reduced: boolean;
  onExitDemo?: () => void;
}

type ScenarioId = 'aviation' | 'radar';
type NodeId = 'n1' | 'n2' | 'n3a' | 'n3b' | 'n4a' | 'n4b' | 'n5' | 'n6' | 'tap' | 'n7' | 'n8';
type EdgeKey =
  | 'e_1_2'
  | 'e_2_3a'
  | 'e_2_3b'
  | 'e_2_7_skip'
  | 'e_3a_4a'
  | 'e_3b_4b'
  | 'e_4a_5_merge'
  | 'e_4b_5_merge'
  | 'e_4a_8_jump'
  | 'e_5_6'
  | 'e_6_tap_bypass'
  | 'e_6_7_turn'
  | 'e_7_8';

interface EntityTrace {
  id: string;
  route: string;
  measured: string;
  delta: string;
  status: 'fire' | 'suppr' | 'ok';
  statusLabel: string;
  /** 每个节点上实时透视出的该实体具体计算值（真正的“数据通透”！） */
  perNode: Record<NodeId, { left: string; right: string; tone?: 'bad' | 'orange' | 'lime' }>;
  /** 随水流在各管道上飘过的真实数据载荷标签 */
  pipeTag: Partial<Record<EdgeKey, string>>;
}

const AVIATION_ENTITIES: EntityTrace[] = [
  {
    id: 'MU9802',
    route: 'PVG-SZX',
    measured: '46m',
    delta: '+32m',
    status: 'fire',
    statusLabel: '2/3 红灯',
    perNode: {
      n1: { left: '观测入站', right: '46.0m · #04', tone: 'orange' },
      n2: { left: '主键绑定', right: 'VALID · A路', tone: 'lime' },
      n3a: { left: 'P90=26m', right: '46m 击穿!', tone: 'bad' },
      n3b: { left: 'RASK 基线', right: '0.47 (+0.8%)', tone: 'lime' },
      n4a: { left: '46 − 14 =', right: '+32m JUMP', tone: 'bad' },
      n4b: { left: '收益偏离', right: '+0.8% 正常', tone: 'lime' },
      n5: { left: '归因命中', right: 'PVG流控 52%', tone: 'bad' },
      n6: { left: '裁剪风险', right: 'gate_reason', tone: 'orange' },
      tap: { left: '原始明细', right: '已入冷存库', tone: 'lime' },
      n7: { left: '滑窗投票', right: '[41][46][·]', tone: 'bad' },
      n8: { left: '最终裁决', right: 'FIRING 红灯', tone: 'bad' },
    },
    pipeTag: {
      e_1_2: 'MU9802 · 46m',
      e_2_3a: '46m → 基线',
      e_3a_4a: '击穿P90 +20m',
      e_4a_8_jump: 'JUMP MU9802 +32m!',
      e_4a_5_merge: 'PVG 52%',
      e_5_6: 'gate_reason',
      e_6_tap_bypass: 'TAP +21行',
      e_6_7_turn: '投票 [● ● ·]',
      e_7_8: '2/3 FIRING',
    },
  },
  {
    id: 'CA1301',
    route: 'CAN-PEK',
    measured: '42m',
    delta: '+28m',
    status: 'fire',
    statusLabel: '2/3 红灯',
    perNode: {
      n1: { left: '观测入站', right: '42.0m · #11', tone: 'orange' },
      n2: { left: '主键绑定', right: 'VALID · A+B', tone: 'lime' },
      n3a: { left: 'P90=26m', right: '42m 击穿!', tone: 'bad' },
      n3b: { left: 'RASK 基线', right: '0.41 (−9.2%)', tone: 'orange' },
      n4a: { left: '42 − 14 =', right: '+28m 越界', tone: 'bad' },
      n4b: { left: '收益偏离', right: '−9.2% 折损', tone: 'orange' },
      n5: { left: '归因命中', right: 'CAN雷雨 26%', tone: 'orange' },
      n6: { left: '裁剪风险', right: 'weather_tag', tone: 'orange' },
      tap: { left: '原始明细', right: '已入冷存库', tone: 'lime' },
      n7: { left: '滑窗投票', right: '[39][24][42]', tone: 'bad' },
      n8: { left: '最终裁决', right: 'FIRING 红灯', tone: 'bad' },
    },
    pipeTag: {
      e_1_2: 'CA1301 · 42m',
      e_2_3a: '42m → 基线',
      e_2_3b: 'RASK −9.2%',
      e_3a_4a: '击穿P90 +16m',
      e_4a_5_merge: 'CAN 雷雨 26%',
      e_6_7_turn: '投票 [● ○ ●]',
      e_7_8: '2/3 FIRING',
    },
  },
  {
    id: 'CZ3109',
    route: 'PEK-SHA',
    measured: '31m',
    delta: '+17m',
    status: 'suppr',
    statusLabel: '1/3 消峰',
    perNode: {
      n1: { left: '观测入站', right: '31.0m · #19', tone: 'lime' },
      n2: { left: '主键绑定', right: 'VALID · A路', tone: 'lime' },
      n3a: { left: 'P90=26m', right: '31m 轻微', tone: 'orange' },
      n3b: { left: 'RASK 基线', right: '0.48 (+2.4%)', tone: 'lime' },
      n4a: { left: '31 − 14 =', right: '+17m 临界', tone: 'orange' },
      n4b: { left: '收益偏离', right: '+2.4% 稳健', tone: 'lime' },
      n5: { left: '归因命中', right: '常规周转 22%', tone: 'lime' },
      n6: { left: '裁剪风险', right: '无丢列', tone: 'lime' },
      tap: { left: '原始明细', right: '未触发旁路', tone: 'lime' },
      n7: { left: '滑窗投票', right: '[31][18][15]', tone: 'lime' },
      n8: { left: '最终裁决', right: '静默拦截误报', tone: 'lime' },
    },
    pipeTag: {
      e_1_2: 'CZ3109 · 31m',
      e_2_3a: '31m → 核验',
      e_4a_5_merge: '常规周转',
      e_6_7_turn: '投票 [● ○ ○]',
      e_7_8: '已消峰拦截',
    },
  },
  {
    id: 'HO1251',
    route: 'SHA-CKG',
    measured: '16m',
    delta: '+2m',
    status: 'ok',
    statusLabel: 'SKIP 快通',
    perNode: {
      n1: { left: '观测入站', right: '16.0m · #27', tone: 'lime' },
      n2: { left: '低险路由', right: '走 SKIP 快通', tone: 'lime' },
      n3a: { left: '已跳过', right: 'BYPASSED', tone: 'lime' },
      n3b: { left: '已跳过', right: 'BYPASSED', tone: 'lime' },
      n4a: { left: '已跳过', right: 'BYPASSED', tone: 'lime' },
      n4b: { left: '已跳过', right: 'BYPASSED', tone: 'lime' },
      n5: { left: '已跳过', right: 'BYPASSED', tone: 'lime' },
      n6: { left: '已跳过', right: 'BYPASSED', tone: 'lime' },
      tap: { left: '旁路库', right: '无需留存', tone: 'lime' },
      n7: { left: '快通汇入', right: '[16][14][15]', tone: 'lime' },
      n8: { left: '最终裁决', right: 'NORMAL 正常', tone: 'lime' },
    },
    pipeTag: {
      e_1_2: 'HO1251 · 16m',
      e_2_7_skip: 'SKIP HO1251 16m ✓',
      e_7_8: 'NORMAL ✓',
    },
  },
];

interface StationNode {
  id: NodeId;
  no: string;
  title: string;
  kindTag: string;
  xPct: number;
  yPct: number;
  chartKind: 'tree_split' | 'waterfall' | 'band' | 'xray_hist' | 'yield_bar' | 'attr_tree' | 'sentinel_valve' | 'fsm_votes' | 'knob_alert';
  chartTitle: string;
  insight: string;
  alert?: boolean;
  isTapVault?: boolean;
  miniBars: { h: number; cls?: string }[];
  tComputeStart: number;
  tComputeEnd: number;
  emitFeed?: boolean;
  logTag: string;
  logText: string;
  logSev?: 'ok' | 'bad';
}

interface EdgeSpec {
  d: string;
  kind: 'main' | 'skip' | 'jump' | 'bypass';
  tStart: number;
  tEnd: number;
  ribbonRatio: number;
}

const CYCLE_SEC = 11.4;

// 1120 × 600 二维多拓扑管网（留出中心 (616, 408) 给 3D 旋转莱茵数据球核！）
const EDGE_SPECS: Record<EdgeKey, EdgeSpec> = {
  e_1_2: { d: 'M 134 86 L 380 86', kind: 'main', tStart: 0.42, tEnd: 1.22, ribbonRatio: 0.56 },
  e_2_3a: { d: 'M 380 86 L 494 86 Q 520 86 520 64 L 520 62 Q 520 50 544 50 L 694 50', kind: 'main', tStart: 1.72, tEnd: 2.72, ribbonRatio: 0.50 },
  e_2_3b: { d: 'M 380 86 L 494 86 Q 520 86 520 112 L 520 142 Q 520 160 544 160 L 694 160', kind: 'main', tStart: 1.72, tEnd: 2.76, ribbonRatio: 0.50 },
  e_2_7_skip: { d: 'M 380 86 L 242 86 Q 218 86 218 112 L 218 494 Q 218 524 246 524 L 314 524', kind: 'skip', tStart: 1.80, tEnd: 4.30, ribbonRatio: 0.34 },
  e_3a_4a: { d: 'M 694 50 L 940 50', kind: 'main', tStart: 3.22, tEnd: 4.02, ribbonRatio: 0.56 },
  e_3b_4b: { d: 'M 694 160 L 940 160', kind: 'main', tStart: 3.26, tEnd: 4.06, ribbonRatio: 0.56 },
  e_4a_5_merge: { d: 'M 940 50 L 1036 50 Q 1062 50 1062 76 L 1062 274 Q 1062 300 1036 300 L 850 300', kind: 'main', tStart: 4.52, tEnd: 5.92, ribbonRatio: 0.44 },
  e_4b_5_merge: { d: 'M 940 160 L 1036 160 Q 1062 160 1062 186 L 1062 274 Q 1062 300 1036 300 L 850 300', kind: 'main', tStart: 4.56, tEnd: 5.92, ribbonRatio: 0.46 },
  e_4a_8_jump: { d: 'M 940 50 L 1072 50 Q 1098 50 1098 78 L 1098 496 Q 1098 524 1070 524 L 896 524', kind: 'jump', tStart: 4.56, tEnd: 6.70, ribbonRatio: 0.36 },
  e_5_6: { d: 'M 850 300 L 380 300', kind: 'main', tStart: 6.42, tEnd: 7.34, ribbonRatio: 0.54 },
  e_6_tap_bypass: { d: 'M 380 300 L 380 398 L 194 398', kind: 'bypass', tStart: 7.82, tEnd: 8.62, ribbonRatio: 0.56 },
  e_6_7_turn: { d: 'M 380 300 L 76 300 Q 50 300 50 326 L 50 498 Q 50 524 76 524 L 314 524', kind: 'main', tStart: 7.82, tEnd: 9.22, ribbonRatio: 0.44 },
  e_7_8: { d: 'M 314 524 L 896 524', kind: 'main', tStart: 9.72, tEnd: 10.62, ribbonRatio: 0.52 },
};

const NODES: Record<NodeId, StationNode> = {
  n1: {
    id: 'n1', no: '01', title: '航班与收益源接入', kindTag: 'INGEST',
    xPct: 12, yPct: 14.3, chartKind: 'tree_split', chartTitle: '源数据实时分流树 (39条)',
    insight: '入站观测立刻按业务域拆树：延误流 35 条（3 条主力干线），收益流 4 条。',
    miniBars: [{ h: 90, cls: 'is-orange' }, { h: 72, cls: 'is-orange' }, { h: 64, cls: 'is-bad' }, { h: 30, cls: 'is-lime' }],
    tComputeStart: 0.0, tComputeEnd: 0.46, emitFeed: true, logTag: 'INGEST', logText: 'batch #39 rows (delay 35 / rask 4)', logSev: 'ok',
  },
  n2: {
    id: 'n2', no: '02', title: '清洗对齐 & 分流闸', kindTag: 'FORK',
    xPct: 34, yPct: 14.3, chartKind: 'waterfall', chartTitle: '清洗损耗瀑布 & 三路分发',
    insight: '拦截 3 条脏记录后水流一分为三：延误 A、收益 B 与低险 SKIP 快通线。',
    miniBars: [{ h: 95 }, { h: 25, cls: 'is-orange' }, { h: 15, cls: 'is-bad' }, { h: 86, cls: 'is-lime' }],
    tComputeStart: 1.20, tComputeEnd: 1.74, emitFeed: true, logTag: 'FORK', logText: 'clean 39->36 · split A/B + SKIP(HO1251)', logSev: 'ok',
  },
  n3a: {
    id: 'n3a', no: '03A', title: '28日延误基线', kindTag: 'BRANCH A',
    xPct: 62, yPct: 8.3, chartKind: 'band', chartTitle: '28日延误置信带 vs 实时突刺',
    insight: '阴影带为 28 日 P10–P90 包络；MU9802 (46m) 与 CA1301 (42m) 击穿上界。',
    miniBars: [{ h: 32 }, { h: 40 }, { h: 88, cls: 'is-bad' }, { h: 96, cls: 'is-bad' }, { h: 48 }],
    tComputeStart: 2.70, tComputeEnd: 3.24, emitFeed: true, logTag: 'BASE-A', logText: 'MU9802(46m) & CA1301(42m) > P90(26m)', logSev: 'bad',
  },
  n3b: {
    id: 'n3b', no: '03B', title: '航线收益基线', kindTag: 'BRANCH B',
    xPct: 62, yPct: 26.6, chartKind: 'yield_bar', chartTitle: '并行支路 B · 座公里收益对照',
    insight: '与延误支路并发计算：CAN-PEK 受备降影响收益折损 −9.2%。',
    miniBars: [{ h: 76, cls: 'is-lime' }, { h: 68, cls: 'is-lime' }, { h: 46, cls: 'is-orange' }],
    tComputeStart: 2.74, tComputeEnd: 3.28, emitFeed: false, logTag: 'BASE-B', logText: 'RASK CAN-PEK -9.2% (baseline 0.46)',
  },
  n4a: {
    id: 'n4a', no: '04A', title: '延误偏离算子', kindTag: 'JUMP SRC',
    xPct: 84, yPct: 8.3, chartKind: 'xray_hist', chartTitle: '数值变形链 + 偏离频谱分布',
    insight: 'MU9802 (46−14=+32m) 触发极值，同步沿最外侧 JUMP 急诊轨直奔出口！',
    alert: true,
    miniBars: [{ h: 25 }, { h: 42 }, { h: 62, cls: 'is-orange' }, { h: 98, cls: 'is-bad' }, { h: 84, cls: 'is-bad' }],
    tComputeStart: 4.00, tComputeEnd: 4.54, emitFeed: true, logTag: 'JUMP', logText: 'MU9802 46-14=+32m -> express rail ST-08', logSev: 'bad',
  },
  n4b: {
    id: 'n4b', no: '04B', title: 'RASK 偏离算子', kindTag: 'BRANCH B',
    xPct: 84, yPct: 26.6, chartKind: 'yield_bar', chartTitle: '收益偏离评分与汇流准备',
    insight: '收益权重随 R1 右弯管与延误流无缝汇合进入归因树。',
    miniBars: [{ h: 70 }, { h: 58 }, { h: 48, cls: 'is-orange' }],
    tComputeStart: 4.04, tComputeEnd: 4.58, emitFeed: false, logTag: 'OP-B', logText: 'yield_score merged into R1 manifold',
  },
  n5: {
    id: 'n5', no: '05', title: '双路汇流归因聚合', kindTag: 'MERGE',
    xPct: 76, yPct: 50, chartKind: 'attr_tree', chartTitle: '延误+收益双路根因归因树',
    insight: '双路在 R1 合流后建树：52% 源于 PVG 流控，26% 源于 CAN 雷雨备降。',
    miniBars: [{ h: 95, cls: 'is-bad' }, { h: 52, cls: 'is-orange' }, { h: 36 }],
    tComputeStart: 5.90, tComputeEnd: 6.44, emitFeed: true, logTag: 'MERGE', logText: 'attribution: PVG 52% + CAN 26% = 78%',
  },
  n6: {
    id: 'n6', no: '06', title: '信息防丢哨兵阀', kindTag: 'BYPASS',
    xPct: 34, yPct: 50, chartKind: 'sentinel_valve', chartTitle: '聚合口列丢失审计 & 旁路开关',
    insight: '检测到 gate_change_reason 被裁剪（丢 60%）；绿支管同步分流进 TAP 冷库。',
    alert: true,
    miniBars: [{ h: 40 }, { h: 86, cls: 'is-orange' }, { h: 86, cls: 'is-lime' }],
    tComputeStart: 7.32, tComputeEnd: 7.84, emitFeed: true, logTag: 'TAP', logText: 'sentinel caught 21/35 dropped -> TAP-01', logSev: 'ok',
  },
  tap: {
    id: 'tap', no: 'TAP', title: '旁路冷存库', kindTag: 'VAULT',
    xPct: 17, yPct: 66.3, chartKind: 'sentinel_valve', chartTitle: 'TAP-01 旁路冷存状态',
    insight: '旁路支管与主干解耦，原始明细随绿色支流零延迟入库。',
    isTapVault: true,
    miniBars: [{ h: 88, cls: 'is-lime' }, { h: 88, cls: 'is-lime' }, { h: 88, cls: 'is-lime' }],
    tComputeStart: 8.60, tComputeEnd: 9.10, emitFeed: false, logTag: 'VAULT', logText: 'archived 21 raw payload rows (gzip CAS)', logSev: 'ok',
  },
  n7: {
    id: 'n7', no: '07', title: '2/3 滑动窗口仲裁', kindTag: 'FSM',
    xPct: 28, yPct: 87.3, chartKind: 'fsm_votes', chartTitle: '2/3 滑窗状态机投票矩阵',
    insight: 'CZ3109 单拍毛刺被静默消峰；MU9802 / CA1301 连续两拍命中转 FIRING。',
    miniBars: [{ h: 95, cls: 'is-bad' }, { h: 95, cls: 'is-bad' }, { h: 35, cls: 'is-lime' }],
    tComputeStart: 9.20, tComputeEnd: 9.74, emitFeed: true, logTag: 'FSM', logText: '2/3 FIRING x2 · suppressed CZ3109 (1/3)', logSev: 'bad',
  },
  n8: {
    id: 'n8', no: '08', title: '站内紧急风控出口', kindTag: 'ALERT',
    xPct: 80, yPct: 87.3, chartKind: 'knob_alert', chartTitle: '紧急事态处置 & 阈值门禁试算',
    insight: '主干与右侧 JUMP 急诊流汇聚确认 2 条红灯预警，门禁守住 Golden TP 2/2。',
    alert: true,
    miniBars: [{ h: 96, cls: 'is-bad' }, { h: 92, cls: 'is-bad' }, { h: 20, cls: 'is-lime' }],
    tComputeStart: 10.60, tComputeEnd: 11.18, emitFeed: true, logTag: 'ALERT', logText: 'dispatched 2 inbox risk cards (TP 2/2)', logSev: 'bad',
  },
};

const ALL_EDGE_KEYS = Object.keys(EDGE_SPECS) as EdgeKey[];
const ALL_BOARD_NODES: NodeId[] = ['n1', 'n2', 'n3a', 'n3b', 'n4a', 'n4b', 'n5', 'n6', 'tap', 'n7', 'n8'];

// 预生成 26 颗斐波那契 3D 球面顶点（用于 Claude Fable 风格的 60fps 旋转莱茵 3D 数据核心球！）
const SPHERE_PTS = Array.from({ length: 26 }, (_, i) => {
  const phi = Math.acos(1 - (2 * (i + 0.5)) / 26);
  const theta = Math.PI * (1 + Math.sqrt(5)) * i;
  return {
    x: Math.sin(phi) * Math.cos(theta),
    y: Math.cos(phi),
    z: Math.sin(phi) * Math.sin(theta),
    hot: i === 3 || i === 11 ? 'bad' : i % 5 === 0 ? 'orange' : i % 4 === 0 ? 'lime' : 'base',
  };
});

// 球面邻接边（距离近的点连成极细光导晶格）
const SPHERE_EDGES: [number, number][] = [];
for (let i = 0; i < SPHERE_PTS.length; i++) {
  for (let j = i + 1; j < SPHERE_PTS.length; j++) {
    const dx = SPHERE_PTS[i].x - SPHERE_PTS[j].x;
    const dy = SPHERE_PTS[i].y - SPHERE_PTS[j].y;
    const dz = SPHERE_PTS[i].z - SPHERE_PTS[j].z;
    if (Math.hypot(dx, dy, dz) < 0.88) SPHERE_EDGES.push([i, j]);
  }
}

interface FeedItem { seq: number; nodeId: NodeId; batchNo: number; clock: string; }
interface LogEntry { id: number; t: string; tag: string; text: string; sev?: 'ok' | 'bad'; }

function clockNow() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function ChartBody({
  node,
  valveOpen,
  onToggleValve,
  threshold,
  onThresholdChange,
}: {
  node: StationNode;
  valveOpen: boolean;
  onToggleValve: () => void;
  threshold: number;
  onThresholdChange: (v: number) => void;
}) {
  if (node.chartKind === 'tree_split') {
    return (
      <div className="rc-chart-box">
        <svg className="rc-chart-svg" viewBox="0 0 320 116">
          <path d="M 160 20 L 160 36 M 84 36 L 244 36 M 84 36 L 84 48 M 244 36 L 244 48" stroke="var(--rc-ink)" strokeWidth="1.2" fill="none" />
          <path d="M 84 70 L 84 82 M 36 82 L 146 82 M 36 82 L 36 90 M 91 82 L 91 90 M 146 82 L 146 90" stroke="var(--rc-ink-3)" strokeWidth="1.1" fill="none" />
          <rect x="92" y="2" width="136" height="18" className="rc-tree-node is-root" />
          <text x="160" y="14" textAnchor="middle" className="rc-tree-txt is-inv">RAW STREAM · 39 ROWS</text>
          <rect x="28" y="48" width="112" height="22" className="rc-tree-node is-hot" />
          <text x="84" y="62" textAnchor="middle" className="rc-tree-txt">支路 A 延误 · 35</text>
          <rect x="190" y="48" width="108" height="22" className="rc-tree-node" />
          <text x="244" y="62" textAnchor="middle" className="rc-tree-txt">支路 B 收益 · 4</text>
          <rect x="8" y="90" width="56" height="22" className="rc-tree-node" />
          <text x="36" y="104" textAnchor="middle" className="rc-tree-txt">PEK 14</text>
          <rect x="66" y="90" width="52" height="22" className="rc-tree-node is-hot" />
          <text x="92" y="104" textAnchor="middle" className="rc-tree-txt">CAN 11</text>
          <rect x="122" y="90" width="56" height="22" className="rc-tree-node is-bad" />
          <text x="150" y="104" textAnchor="middle" className="rc-tree-txt">PVG 10</text>
        </svg>
      </div>
    );
  }
  if (node.chartKind === 'waterfall') {
    const bars = [
      { label: '入站', val: '39', y: 14, h: 66, fill: 'var(--rc-ink)' },
      { label: '去重', val: '-2', y: 14, h: 12, fill: 'var(--rc-accent)' },
      { label: '缺键', val: '-1', y: 26, h: 8, fill: 'var(--rc-danger)' },
      { label: '有效', val: '36', y: 22, h: 58, fill: 'var(--rc-ink)', accent: true },
    ];
    return (
      <div className="rc-chart-box">
        <svg className="rc-chart-svg" viewBox="0 0 320 96">
          <line x1="10" y1="80" x2="310" y2="80" stroke="var(--rc-border-strong)" />
          {bars.map((b, i) => {
            const x = 22 + i * 74;
            return (
              <g key={b.label}>
                <rect x={x} y={b.y} width="48" height={b.h} fill={b.fill} stroke="var(--rc-border-strong)" />
                {b.accent && <rect x={x} y={b.y} width="48" height="4" fill="var(--rc-signal)" />}
                <text x={x + 24} y={b.y - 4} textAnchor="middle" className="rc-tree-txt">{b.val}</text>
                <text x={x + 24} y="92" textAnchor="middle" className="rc-tree-sub">{b.label}</text>
              </g>
            );
          })}
        </svg>
      </div>
    );
  }
  if (node.chartKind === 'band') {
    return (
      <div className="rc-chart-box">
        <svg className="rc-chart-svg" viewBox="0 0 320 98">
          <polygon points="24,46 80,40 136,44 192,36 248,42 304,40 304,76 248,78 192,74 136,77 80,75 24,78" fill="var(--rc-chip-bg)" />
          <polyline points="24,62 80,58 136,60 192,55 248,59 304,58" fill="none" stroke="var(--rc-ink-3)" strokeDasharray="4 3" />
          <polyline points="24,64 80,54 136,50 192,18 248,52 288,12 304,44" fill="none" stroke="var(--rc-accent)" strokeWidth="2.2" />
          <circle cx="192" cy="18" r="3.8" fill="var(--rc-danger)" />
          <text x="192" y="11" textAnchor="middle" className="rc-tree-txt" fill="var(--rc-danger)">CA1301 42m</text>
          <circle cx="288" cy="12" r="3.8" fill="var(--rc-danger)" />
          <text x="278" y="8" textAnchor="middle" className="rc-tree-txt" fill="var(--rc-danger)">MU9802 46m</text>
        </svg>
      </div>
    );
  }
  if (node.chartKind === 'xray_hist') {
    const bins = [4, 7, 10, 6, 3, 2, 1, 2, 1];
    return (
      <div className="rc-chart-box" style={{ display: 'grid', gap: 5 }}>
        <div className="rc-xray-chain">
          <span className="rc-xray-chip">46m</span><i className="rc-xray-arr">−</i>
          <span className="rc-xray-chip">14m</span><i className="rc-xray-arr">=</i>
          <span className="rc-xray-chip is-bad">+32m ≥{threshold}m</span>
        </div>
        <svg className="rc-chart-svg" viewBox="0 0 320 66">
          <line x1="10" y1="56" x2="310" y2="56" stroke="var(--rc-border-strong)" />
          {bins.map((v, i) => (
            <rect key={i} x={18 + i * 32} y={56 - v * 4.5} width="24" height={v * 4.5} fill={i >= 6 ? 'var(--rc-danger)' : i >= 4 ? 'var(--rc-accent)' : 'var(--rc-ink)'} />
          ))}
          <line x1="205" y1="4" x2="205" y2="58" stroke="var(--rc-danger)" strokeWidth="1.5" strokeDasharray="3 2" />
        </svg>
      </div>
    );
  }
  if (node.chartKind === 'attr_tree') {
    return (
      <div className="rc-chart-box">
        <svg className="rc-chart-svg" viewBox="0 0 320 98">
          <path d="M 160 20 L 160 34 M 56 34 L 264 34 M 56 34 L 56 46 M 160 34 L 160 46 M 264 34 L 264 46" stroke="var(--rc-ink)" strokeWidth="1.2" fill="none" />
          <rect x="92" y="2" width="136" height="18" className="rc-tree-node is-root" />
          <text x="160" y="14" textAnchor="middle" className="rc-tree-txt is-inv">A+B 汇流方差 100%</text>
          <rect x="10" y="46" width="92" height="46" className="rc-tree-node is-bad" />
          <text x="56" y="60" textAnchor="middle" className="rc-tree-txt">PVG 流控</text>
          <text x="56" y="79" textAnchor="middle" fontWeight="800" fontSize="14" fill="var(--rc-danger)">52%</text>
          <rect x="114" y="46" width="92" height="46" className="rc-tree-node is-hot" />
          <text x="160" y="60" textAnchor="middle" className="rc-tree-txt">CAN 雷雨</text>
          <text x="160" y="79" textAnchor="middle" fontWeight="800" fontSize="14" fill="var(--rc-accent)">26%</text>
          <rect x="218" y="46" width="92" height="46" className="rc-tree-node" />
          <text x="264" y="60" textAnchor="middle" className="rc-tree-txt">常规波动</text>
          <text x="264" y="79" textAnchor="middle" fontWeight="800" fontSize="14" fill="var(--rc-ink-2)">22%</text>
        </svg>
      </div>
    );
  }
  if (node.chartKind === 'sentinel_valve') {
    return (
      <div className={`rc-valve-bar ${valveOpen ? 'is-open' : ''}`}>
        <span>{valveOpen ? '● 旁路已开 · 21行实时入库' : '▲ 丢 21/35 明细 · 建议开阀'}</span>
        <button type="button" className="rc-btn is-solid" onClick={onToggleValve}>
          {valveOpen ? '关阀' : '开旁路'}
        </button>
      </div>
    );
  }
  if (node.chartKind === 'fsm_votes') {
    return (
      <div className="rc-chart-box">
        <div className="rc-vote-table">
          <div className="rc-vote-row">
            <span>MU9802</span>
            <div className="rc-vote-slots"><span className="rc-vote-slot is-hit">41m</span><span className="rc-vote-slot is-hit">46m</span><span className="rc-vote-slot">待测</span></div>
            <span className="rc-vote-res is-fire">2/3 红灯</span>
          </div>
          <div className="rc-vote-row">
            <span>CA1301</span>
            <div className="rc-vote-slots"><span className="rc-vote-slot is-hit">39m</span><span className="rc-vote-slot is-ok">24m</span><span className="rc-vote-slot is-hit">42m</span></div>
            <span className="rc-vote-res is-fire">2/3 红灯</span>
          </div>
          <div className="rc-vote-row">
            <span>CZ3109</span>
            <div className="rc-vote-slots"><span className="rc-vote-slot is-hit">31m</span><span className="rc-vote-slot is-ok">18m</span><span className="rc-vote-slot is-ok">15m</span></div>
            <span className="rc-vote-res is-ok">1/3 消峰</span>
          </div>
        </div>
      </div>
    );
  }
  const fpCount = threshold <= 32 ? 1 : 0;
  const tpCount = threshold <= 41 ? 2 : 1;
  return (
    <div className="rc-knob-box">
      <div className="rc-knob-row">
        <span>延误阈值</span>
        <input type="range" min={25} max={45} step={1} value={threshold} onChange={e => onThresholdChange(Number(e.target.value))} />
        <b>{threshold}m</b>
      </div>
      <div className="rc-knob-res">
        <span>TP: <b>{tpCount}/2</b></span>
        <span>误报: <b>{fpCount}</b></span>
        <em className={tpCount === 2 ? 'is-safe' : ''}>{tpCount === 2 ? '✓ PASS' : '✕ 阻断'}</em>
      </div>
    </div>
  );
}

export default function RhineConsoleDemo({ chrome, reduced, onExitDemo }: RhineConsoleDemoProps) {
  const [scenario, setScenario] = useState<ScenarioId>('aviation');
  const [optics, setOptics] = useState<'rhine' | 'wandering'>(() => {
    try {
      return new URLSearchParams(window.location.search).get('skin') === 'wandering' ? 'wandering' : 'rhine';
    } catch {
      return 'rhine';
    }
  });
  const isWandering = optics === 'wandering';
  const [selectedEntityId, setSelectedEntityId] = useState<string>('MU9802');
  const [playing, setPlaying] = useState<boolean>(true);
  const [speed, setSpeed] = useState<number>(1);
  const [valveOpen, setValveOpen] = useState<boolean>(true);
  const [threshold, setThreshold] = useState<number>(35);
  const [emergencyOpen, setEmergencyOpen] = useState<boolean>(false);
  const [batchNo, setBatchNo] = useState<number>(104);
  const [activeNodeId, setActiveNodeId] = useState<NodeId>('n1');
  const [feed, setFeed] = useState<FeedItem[]>(() => [{ seq: 1, nodeId: 'n1', batchNo: 104, clock: clockNow() }]);
  const [logs, setLogs] = useState<LogEntry[]>(() => [
    { id: 1, t: clockNow(), tag: 'INIT', text: 'hydro-flow cockpit online · 60fps', sev: 'ok' },
  ]);

  const entity = useMemo(
    () => AVIATION_ENTITIES.find(e => e.id === selectedEntityId) ?? AVIATION_ENTITIES[0],
    [selectedEntityId],
  );
  const entityRef = useRef(entity);
  entityRef.current = entity;

  // 60fps 流体 + 3D 球核 + 动态曲线 Refs
  const simTimeRef = useRef<number>(0);
  const batchNoRef = useRef<number>(104);
  const seqRef = useRef<number>(1);
  const logSeqRef = useRef<number>(1);
  const firedInCycleRef = useRef<Set<NodeId>>(new Set(['n1']));
  const emergencyAckedRef = useRef<boolean>(false);
  const valveOpenRef = useRef<boolean>(valveOpen);
  const playingRef = useRef<boolean>(playing);
  const speedRef = useRef<number>(speed);
  const emergencyOpenRef = useRef<boolean>(emergencyOpen);
  valveOpenRef.current = valveOpen;
  playingRef.current = playing;
  speedRef.current = speed;
  emergencyOpenRef.current = emergencyOpen;

  const basePathRefs = useRef<Partial<Record<EdgeKey, SVGPathElement | null>>>({});
  const bloomPathRefs = useRef<Partial<Record<EdgeKey, SVGPathElement | null>>>({});
  const liquidPathRefs = useRef<Partial<Record<EdgeKey, SVGPathElement | null>>>({});
  const corePathRefs = useRef<Partial<Record<EdgeKey, SVGPathElement | null>>>({});
  const hydratedPathRefs = useRef<Partial<Record<EdgeKey, SVGPathElement | null>>>({});
  const dropletRefs = useRef<Partial<Record<EdgeKey, SVGGElement | null>>>({});
  const payloadRefs = useRef<Partial<Record<EdgeKey, SVGGElement | null>>>({});
  const payloadTextRefs = useRef<Partial<Record<EdgeKey, SVGTextElement | null>>>({});
  const spotAuraRef = useRef<SVGCircleElement | null>(null);
  const pathLenCacheRef = useRef<Partial<Record<EdgeKey, number>>>({});

  const stationRefs = useRef<Partial<Record<NodeId, HTMLDivElement | null>>>({});
  const fillBarRefs = useRef<Partial<Record<NodeId, HTMLDivElement | null>>>({});
  const chamberFillRefs = useRef<Partial<Record<NodeId, HTMLDivElement | null>>>({});
  const badgeRefs = useRef<Partial<Record<NodeId, HTMLSpanElement | null>>>({});

  // 3D 旋转莱茵数据球核 Refs + 底部蒙特卡洛曲线 Ref
  const sphereNodeRefs = useRef<(SVGCircleElement | null)[]>([]);
  const sphereEdgeRefs = useRef<(SVGLineElement | null)[]>([]);
  const fanCurveRef = useRef<SVGPolylineElement | null>(null);
  const radarPolyRef = useRef<SVGPolygonElement | null>(null);

  const pushToFeed = useCallback((nodeId: NodeId, bNo: number) => {
    seqRef.current += 1;
    const nextSeq = seqRef.current;
    const now = clockNow();
    setFeed(prev => {
      if (prev[0]?.nodeId === nodeId && prev[0]?.batchNo === bNo) {
        return [{ ...prev[0], clock: now }, ...prev.slice(1)];
      }
      return [{ seq: nextSeq, nodeId, batchNo: bNo, clock: now }, ...prev].slice(0, 10);
    });
  }, []);

  const appendLog = useCallback((tag: string, text: string, sev?: 'ok' | 'bad') => {
    logSeqRef.current += 1;
    const id = logSeqRef.current;
    setLogs(prev => [{ id, t: clockNow(), tag, text, sev }, ...prev].slice(0, 16));
  }, []);

  const injectFreshWave = useCallback(() => {
    simTimeRef.current = 0;
    batchNoRef.current += 1;
    setBatchNo(batchNoRef.current);
    firedInCycleRef.current = new Set();
    setEmergencyOpen(false);
    setPlaying(true);
    appendLog('WAVE', `injected fresh batch #${batchNoRef.current} (${entityRef.current.id})`, 'ok');
  }, [appendLog]);

  const jumpToNode = useCallback((id: NodeId) => {
    simTimeRef.current = Math.max(0, NODES[id].tComputeStart);
    firedInCycleRef.current.delete(id);
    setActiveNodeId(id);
    pushToFeed(id, batchNoRef.current);
  }, [pushToFeed]);

  // 60fps 统一光学引擎：连续水流 + 载荷浮标 + 3D 球核旋转 + 底部蒙特卡洛/风险雷达呼吸
  useEffect(() => {
    if (reduced) return;
    let rafId = 0;
    let lastTs = performance.now();
    let rotAngle = 0;

    const step = (nowTs: number) => {
      const dt = Math.min(0.05, (nowTs - lastTs) / 1000);
      lastTs = nowTs;
      rotAngle += dt * 0.55;

      if (playingRef.current && !emergencyOpenRef.current) {
        simTimeRef.current += dt * speedRef.current;
        if (simTimeRef.current >= CYCLE_SEC) {
          simTimeRef.current -= CYCLE_SEC;
          batchNoRef.current += 1;
          setBatchNo(batchNoRef.current);
          firedInCycleRef.current = new Set();
        }
      }

      const t = simTimeRef.current;
      const curEnt = entityRef.current;
      let leadAuraPt: { x: number; y: number } | null = null;

      // 1) 管道水流 + 跟随前沿的实时数据载荷标签
      for (const key of ALL_EDGE_KEYS) {
        const spec = EDGE_SPECS[key];
        const baseEl = basePathRefs.current[key];
        const bloomEl = bloomPathRefs.current[key];
        const liqEl = liquidPathRefs.current[key];
        const coreEl = corePathRefs.current[key];
        const hydEl = hydratedPathRefs.current[key];
        const dropEl = dropletRefs.current[key];
        const payEl = payloadRefs.current[key];
        const payTxtEl = payloadTextRefs.current[key];
        if (!baseEl || !liqEl) continue;

        let totalLen = pathLenCacheRef.current[key];
        if (!totalLen) {
          totalLen = baseEl.getTotalLength();
          pathLenCacheRef.current[key] = totalLen;
        }

        const disabled = key === 'e_6_tap_bypass' && !valveOpenRef.current;
        const dur = spec.tEnd - spec.tStart;
        const ribbonDur = dur * spec.ribbonRatio;
        const headP = Math.max(0, Math.min(1, (t - spec.tStart) / dur));
        const tailP = Math.max(0, Math.min(1, (t - (spec.tStart + ribbonDur)) / dur));
        const hasLiquid = !disabled && t >= spec.tStart && tailP < 0.995;

        if (hydEl) hydEl.style.opacity = !disabled && t >= spec.tEnd ? '1' : '0';

        if (hasLiquid) {
          const segLen = Math.max(2, (headP - tailP) * totalLen);
          const offset = -tailP * totalLen;
          liqEl.style.opacity = '1';
          liqEl.style.strokeDasharray = `${segLen} ${totalLen + 20}`;
          liqEl.style.strokeDashoffset = `${offset}`;
          if (bloomEl) {
            bloomEl.style.opacity = isWandering ? '0.66' : '0.20';
            bloomEl.style.strokeDasharray = `${segLen} ${totalLen + 20}`;
            bloomEl.style.strokeDashoffset = `${offset}`;
          }
          if (coreEl) {
            coreEl.style.opacity = '0.92';
            coreEl.style.strokeDasharray = `${Math.max(2, segLen * 0.6)} ${totalLen + 20}`;
            coreEl.style.strokeDashoffset = `${-(Math.max(tailP, headP - (headP - tailP) * 0.6)) * totalLen}`;
          }
          if (headP > 0.02 && headP < 0.98) {
            const pt = baseEl.getPointAtLength(headP * totalLen);
            if (dropEl) {
              dropEl.setAttribute('transform', `translate(${pt.x.toFixed(1)}, ${pt.y.toFixed(1)})`);
              dropEl.style.opacity = '1';
            }
            const tagStr = curEnt.pipeTag[key];
            if (payEl && payTxtEl && tagStr) {
              payEl.setAttribute('transform', `translate(${Math.min(1005, Math.max(60, pt.x)).toFixed(1)}, ${(pt.y - 16).toFixed(1)})`);
              payTxtEl.textContent = tagStr;
              payEl.style.opacity = '1';
            } else if (payEl) {
              payEl.style.opacity = '0';
            }
            if (spec.kind === 'main') leadAuraPt = { x: pt.x, y: pt.y };
          } else {
            if (dropEl) dropEl.style.opacity = '0';
            if (payEl) payEl.style.opacity = '0';
          }
        } else {
          liqEl.style.opacity = '0';
          if (bloomEl) bloomEl.style.opacity = '0';
          if (coreEl) coreEl.style.opacity = '0';
          if (dropEl) dropEl.style.opacity = '0';
          if (payEl) payEl.style.opacity = '0';
        }
      }

      // 2) 工位反应仓实时充能
      for (const nid of ALL_BOARD_NODES) {
        const nd = NODES[nid];
        const stEl = stationRefs.current[nid];
        const barEl = fillBarRefs.current[nid];
        const washEl = chamberFillRefs.current[nid];
        const bdgEl = badgeRefs.current[nid];
        if (!stEl || !barEl) continue;

        const disabledTap = nid === 'tap' && !valveOpenRef.current;
        const isComputing = !disabledTap && t >= nd.tComputeStart && t <= nd.tComputeEnd;
        const isComputed = !disabledTap && t > nd.tComputeEnd;

        if (isComputing) {
          const pct = Math.min(100, Math.max(0, ((t - nd.tComputeStart) / (nd.tComputeEnd - nd.tComputeStart)) * 100));
          stEl.setAttribute('data-computing', 'true');
          barEl.style.width = `${pct.toFixed(1)}%`;
          if (washEl) washEl.style.width = `${pct.toFixed(1)}%`;
          if (bdgEl) bdgEl.textContent = `⚡ ${Math.round(pct)}%`;
          leadAuraPt = { x: nd.xPct * 11.2, y: nd.yPct * 6.0 };
        } else if (isComputed) {
          stEl.removeAttribute('data-computing');
          barEl.style.width = '100%';
          if (washEl) washEl.style.width = '0%';
          if (bdgEl) bdgEl.textContent = nid === 'tap' ? '✓ 已冷存' : '✓ 已输出';
        } else {
          stEl.removeAttribute('data-computing');
          barEl.style.width = '0%';
          if (washEl) washEl.style.width = '0%';
          if (bdgEl) bdgEl.textContent = '待注入';
        }

        if (!disabledTap && t >= nd.tComputeStart + 0.12 && !firedInCycleRef.current.has(nid)) {
          firedInCycleRef.current.add(nid);
          setActiveNodeId(nid);
          appendLog(nd.logTag, nd.logText, nd.logSev);
          if (nd.emitFeed) pushToFeed(nid, batchNoRef.current);
          if (nid === 'n8' && !emergencyAckedRef.current) {
            emergencyAckedRef.current = true;
            setEmergencyOpen(true);
          }
        }
      }

      if (spotAuraRef.current) {
        if (leadAuraPt) {
          spotAuraRef.current.setAttribute('cx', leadAuraPt.x.toFixed(1));
          spotAuraRef.current.setAttribute('cy', leadAuraPt.y.toFixed(1));
          spotAuraRef.current.style.opacity = '1';
        } else {
          spotAuraRef.current.style.opacity = '0';
        }
      }

      // 3) 60fps 3D 旋转莱茵数据球核投影（中心位置 618, 412，半径 64）
      const cx = 618;
      const cy = 412;
      const R = 64;
      const cosA = Math.cos(rotAngle);
      const sinA = Math.sin(rotAngle);
      const cosB = Math.cos(0.32);
      const sinB = Math.sin(0.32);

      const projected: { sx: number; sy: number; pz: number }[] = [];
      for (let i = 0; i < SPHERE_PTS.length; i++) {
        const p = SPHERE_PTS[i];
        const rx = p.x * cosA - p.z * sinA;
        const rz1 = p.x * sinA + p.z * cosA;
        const ry = p.y * cosB - rz1 * sinB;
        const rz = p.y * sinB + rz1 * cosB;
        const scale = 2.6 / (2.6 - rz);
        const sx = cx + rx * R * scale;
        const sy = cy + ry * R * scale;
        projected.push({ sx, sy, pz: rz });
        const nodeEl = sphereNodeRefs.current[i];
        if (nodeEl) {
          nodeEl.setAttribute('cx', sx.toFixed(1));
          nodeEl.setAttribute('cy', sy.toFixed(1));
          const rad = (p.hot === 'bad' ? 4.4 : p.hot === 'orange' ? 3.2 : 2.3) * (0.75 + (rz + 1) * 0.25);
          nodeEl.setAttribute('r', rad.toFixed(1));
          nodeEl.style.opacity = (0.28 + (rz + 1) * 0.36).toFixed(2);
        }
      }
      for (let e = 0; e < SPHERE_EDGES.length; e++) {
        const [a, b] = SPHERE_EDGES[e];
        const lineEl = sphereEdgeRefs.current[e];
        if (lineEl) {
          lineEl.setAttribute('x1', projected[a].sx.toFixed(1));
          lineEl.setAttribute('y1', projected[a].sy.toFixed(1));
          lineEl.setAttribute('x2', projected[b].sx.toFixed(1));
          lineEl.setAttribute('y2', projected[b].sy.toFixed(1));
          const depthOp = Math.max(0.06, ((projected[a].pz + projected[b].pz) * 0.5 + 1) * 0.16);
          lineEl.style.opacity = depthOp.toFixed(2);
        }
      }

      // 4) 底部蒙特卡洛预期轨迹 & 6 维风险雷达实时微动呼吸
      if (fanCurveRef.current) {
        const pts: string[] = [];
        for (let i = 0; i <= 24; i++) {
          const x = 16 + (i / 24) * 238;
          const p = t * 1.4 + i * 0.38;
          const surge = i > 14 ? Math.sin(p) * 8 + (i - 14) * 2.1 : Math.sin(p) * 5;
          const y = 74 - surge;
          pts.push(`${x.toFixed(1)},${Math.max(14, Math.min(96, y)).toFixed(1)}`);
        }
        fanCurveRef.current.setAttribute('points', pts.join(' '));
      }
      if (radarPolyRef.current) {
        const vals = [
          0.86 + Math.sin(t * 2) * 0.05,
          0.78 + Math.cos(t * 1.5) * 0.04,
          0.52,
          valveOpenRef.current ? 0.94 : 0.42,
          0.88,
          0.82 + Math.sin(t * 1.8) * 0.05,
        ];
        const rPts = vals.map((v, idx) => {
          const ang = -Math.PI / 2 + (idx * Math.PI) / 3;
          return `${(56 + Math.cos(ang) * 44 * v).toFixed(1)},${(56 + Math.sin(ang) * 44 * v).toFixed(1)}`;
        }).join(' ');
        radarPolyRef.current.setAttribute('points', rPts);
      }

      rafId = window.requestAnimationFrame(step);
    };

    rafId = window.requestAnimationFrame(step);
    return () => window.cancelAnimationFrame(rafId);
  }, [reduced, pushToFeed, appendLog, isWandering]);

  const fpCount = threshold <= 32 ? 1 : 0;
  const tpCount = threshold <= 41 ? 2 : 1;
  const ringPct = tpCount === 2 ? (fpCount === 0 ? 96 : 84) : 50;
  const ringCirc = 2 * Math.PI * 24;

  return (
    <div className="rc-shell rh-grain" data-optics={optics} data-motion={reduced ? 'reduce' : undefined}>
      {/* 顶栏 */}
      <header className="rc-topbar">
        <div className="rc-brand">
          {chrome.back}
          {chrome.logo}
          <div className="rc-brand-tag">
            <b>{isWandering ? 'UEG · MOSS 550W' : 'AUTO · RHINE'}</b>
            <small>{isWandering ? 'PLANETARY NAV HUD' : 'RHINE LAB INSTRUMENT'}</small>
          </div>
        </div>
        <div className="rc-chrome-slot">{chrome.file}</div>

        <span className="rc-serial" data-emergency={emergencyOpen || undefined}>
          <i />
          {emergencyOpen
            ? (isWandering ? 'RED ALERT · MOSS' : 'EMERGENCY · FIRING')
            : (isWandering ? `UEG-550W · ${NODES[activeNodeId].no}` : `RL-W${batchNo} · ${NODES[activeNodeId].no}`)}
        </span>

        <div className="rc-seg" role="group" aria-label="演示管网">
          <button type="button" aria-pressed={scenario === 'aviation'} onClick={() => setScenario('aviation')}>航空风控</button>
          <button type="button" aria-pressed={scenario === 'radar'} onClick={() => setScenario('radar')}>空域雷达</button>
        </div>

        <div className="rc-seg" role="group" aria-label="视觉主题风格">
          <button type="button" aria-pressed={optics === 'rhine'} onClick={() => setOptics('rhine')}>莱茵生命</button>
          <button type="button" aria-pressed={optics === 'wandering'} onClick={() => setOptics('wandering')}>流浪地球</button>
        </div>

        <div className="rc-top-spacer" />

        <div className="rc-transport">
          <button type="button" className={`rc-btn ${playing ? 'is-orange' : 'is-solid'}`} onClick={() => { setEmergencyOpen(false); setPlaying(p => !p); }}>
            {playing ? '❚❚ 暂停' : '▶ 流转'}
          </button>
          <button type="button" className="rc-btn" onClick={injectFreshWave}>💧 注入</button>
          <div className="rc-seg is-mono" role="group" aria-label="水流速度">
            {[0.6, 1, 1.8].map(s => (
              <button key={s} type="button" aria-pressed={speed === s} onClick={() => setSpeed(s)}>{s}x</button>
            ))}
          </div>
          <button type="button" className="rc-btn is-danger" onClick={() => { setEmergencyOpen(true); pushToFeed('n8', batchNoRef.current); }}>
            ▲ 紧急
          </button>
          {onExitDemo && <button type="button" className="rc-btn" onClick={onExitDemo}>引擎</button>}
        </div>
      </header>

      {/* 实时滚动遥测跑马灯 */}
      <div className="rc-ticker" aria-label="实时遥测跑马灯">
        <span className="rc-ticker-badge">{isWandering ? '/// UEG 550W LIVE' : '▪ RHINE TELEMETRY'}</span>
        <div className="rc-ticker-track">
          {[0, 1].map(dup => (
            <div key={dup} style={{ display: 'inline-flex', gap: 24 }}>
              <span className="rc-ticker-item"><b>MU9802</b> PVG-SZX <em className="is-bad">46m (+32m FIRING)</em></span>
              <span className="rc-ticker-item"><b>CA1301</b> CAN-PEK <em className="is-bad">42m (+28m · RASK −9.2%)</em></span>
              <span className="rc-ticker-item"><b>CZ3109</b> PEK-SHA <em className="is-lime">1/3 SUPPRESSED</em></span>
              <span className="rc-ticker-item"><b>HO1251</b> SHA-CKG <em className="is-lime">16m SKIP FAST-PATH</em></span>
              <span className="rc-ticker-item"><b>TAP-01</b> <em>{valveOpen ? '21 RAW ROWS ARCHIVED' : 'VALVE STANDBY'}</em></span>
              <span className="rc-ticker-item"><b>GATE</b> <em className="is-lime">GOLDEN TP {tpCount}/2 · {tpCount === 2 ? 'PASS' : 'BLOCKED'}</em></span>
            </div>
          ))}
        </div>
      </div>

      {/* 主驾驶舱 */}
      <div className="rc-body">
        {/* 左侧：实时实体 X-Ray 透视表 + 流式图谱推流 */}
        <aside className="rc-left">
          <header className="rc-panel-head">
            <strong><span>▪</span>ENTITY X-RAY · 单体数据透视</strong>
            <small>点选追踪全链数值</small>
          </header>

          <div className="rc-xray-table" role="listbox" aria-label="选择要透视的实时实体">
            {AVIATION_ENTITIES.map(ent => (
              <button
                key={ent.id}
                type="button"
                className="rc-xray-row"
                aria-current={ent.id === entity.id ? 'true' : undefined}
                onClick={() => setSelectedEntityId(ent.id)}
              >
                <b>{ent.id}</b>
                <span>{ent.route}</span>
                <span className={ent.status === 'fire' ? 'is-bad' : 'is-ok'}>{ent.measured}</span>
                <span>{ent.delta}</span>
                <span className={`rc-xray-pill is-${ent.status}`}>{ent.statusLabel}</span>
              </button>
            ))}
          </div>

          <div className="rc-feed-wrap">
            <header className="rc-panel-head">
              <strong><span>▪</span>STREAMING CHARTS · 图谱推流</strong>
              <small>#{batchNo} · {feed.length} 帧</small>
            </header>
            <div className="rc-feed-list">
              {feed.map((item, idx) => {
                const nd = NODES[item.nodeId];
                const isLatest = idx === 0;
                return (
                  <article
                    key={item.seq}
                    className="rc-feed-card"
                    data-latest={isLatest || undefined}
                    data-old={!isLatest || undefined}
                    data-alert={nd.alert || undefined}
                  >
                    <header className="rc-feed-head" onClick={() => jumpToNode(item.nodeId)}>
                      <span className="rc-feed-tag">{nd.no} · {nd.kindTag}</span>
                      <strong>{nd.chartTitle}</strong>
                      <span className="rc-feed-time">{item.clock}</span>
                    </header>
                    <div className="rc-feed-body">
                      <p className="rc-feed-insight">{nd.insight}</p>
                      <ChartBody
                        node={nd}
                        valveOpen={valveOpen}
                        onToggleValve={() => setValveOpen(v => !v)}
                        threshold={threshold}
                        onThresholdChange={setThreshold}
                      />
                    </div>
                  </article>
                );
              })}
            </div>
          </div>
        </aside>

        {/* 右侧主视野：二维多拓扑流体台 + 中心 3D 球核 + 底部 4 联专业仪表舱 */}
        <div className="rc-main">
          <section className="rc-floor" aria-label="二维流体管网与3D数据球核">
            <div className="rc-ruler-top">
              <span className="rc-xray-banner">
                当前透视实体 <b>{entity.id} · {entity.route}</b> {entity.measured} ({entity.delta}) · 全管网节点同步透视该实体真实计算值
              </span>
              <div className="rc-ruler-legend">
                <span className="rc-leg-item"><i />主干液流</span>
                <span className="rc-leg-item"><i className="is-skip" />SKIP 快通</span>
                <span className="rc-leg-item"><i className="is-tap" />BYPASS 旁路</span>
                <span className="rc-leg-item"><i className="is-jump" />JUMP 急诊</span>
              </div>
            </div>

            <div className="rc-stage">
              <svg className="rc-pipes-svg" viewBox="0 0 1120 600" preserveAspectRatio="none">
                <defs>
                  <filter id="rc-bloom" x="-25%" y="-25%" width="150%" height="150%">
                    <feGaussianBlur stdDeviation={isWandering ? '5.5' : '3'} />
                  </filter>
                  <filter id="rc-aura-blur" x="-60%" y="-60%" width="220%" height="220%">
                    <feGaussianBlur stdDeviation="36" />
                  </filter>
                  <linearGradient id="rc-grad-main" x1="0%" y1="0%" x2="100%" y2="0%">
                    <stop offset="0%" stopColor={isWandering ? '#0066ff' : '#c74c0c'} />
                    <stop offset="55%" stopColor={isWandering ? '#00d8ff' : '#e06014'} />
                    <stop offset="100%" stopColor={isWandering ? '#a8fbff' : '#f59c42'} />
                  </linearGradient>
                  <linearGradient id="rc-grad-jump" x1="0%" y1="0%" x2="0%" y2="100%">
                    <stop offset="0%" stopColor={isWandering ? '#ffb300' : '#e06014'} />
                    <stop offset="60%" stopColor={isWandering ? '#ff2a3c' : '#c43625'} />
                    <stop offset="100%" stopColor={isWandering ? '#ff0033' : '#a82214'} />
                  </linearGradient>
                  <linearGradient id="rc-grad-bypass" x1="0%" y1="0%" x2="100%" y2="100%">
                    <stop offset="0%" stopColor={isWandering ? '#00e5a0' : '#2b7a57'} />
                    <stop offset="100%" stopColor={isWandering ? '#00d8ff' : '#58a882'} />
                  </linearGradient>
                </defs>

                {/* 跟随流体前沿滑行的地面光晕 */}
                <circle
                  ref={spotAuraRef}
                  cx="134"
                  cy="86"
                  r="90"
                  fill={isWandering ? 'rgba(0, 216, 255, 0.24)' : 'rgba(224, 96, 20, 0.11)'}
                  filter="url(#rc-aura-blur)"
                  style={{ opacity: 0 }}
                />

                {/* 中心 3D 旋转数据球核：莱茵克制星仪线框 vs 流浪地球 MOSS 猩红光眼 + 方位刻度环！ */}
                <g aria-label="3D 数据核心球">
                  {/* 外围方位刻度环 */}
                  <g transform="translate(618, 412)">
                    <circle r="92" fill="none" stroke={isWandering ? 'rgba(0, 216, 255, 0.24)' : 'rgba(23, 21, 20, 0.12)'} strokeWidth="1" strokeDasharray={isWandering ? '8 6 2 6' : '3 7'} className="rc-moss-spin" />
                    <circle r="76" fill={isWandering ? 'rgba(0, 216, 255, 0.045)' : 'rgba(23, 21, 20, 0.02)'} stroke={isWandering ? 'rgba(255, 179, 0, 0.28)' : 'rgba(23, 21, 20, 0.16)'} strokeWidth="1" strokeDasharray={isWandering ? '22 12' : 'none'} className="rc-moss-spin-rev" />
                    {isWandering && (
                      <>
                        {/* 流浪地球 550W MOSS 标志性中心猩红光瞳！ */}
                        <circle r="19" fill="rgba(255, 42, 60, 0.14)" stroke="#ff2a3c" strokeWidth="1.2" />
                        <circle r="9" fill="#ff2a3c" opacity="0.88" />
                        <circle r="3.5" fill="#fff0f2" />
                        <text x="0" y="-98" textAnchor="middle" fontSize="8" fill="#00d8ff" fontFamily="IBM Plex Mono, monospace" letterSpacing="1.5">000° N · 550W</text>
                        <text x="104" y="3" textAnchor="start" fontSize="8" fill="#ffb300" fontFamily="IBM Plex Mono, monospace">090°</text>
                        <text x="-104" y="3" textAnchor="end" fontSize="8" fill="#ffb300" fontFamily="IBM Plex Mono, monospace">270°</text>
                      </>
                    )}
                  </g>
                  <line x1="618" y1="340" x2="850" y2="300" stroke={isWandering ? 'rgba(0, 216, 255, 0.20)' : 'rgba(23, 21, 20, 0.12)'} strokeDasharray="2 4" />
                  <line x1="618" y1="340" x2="380" y2="300" stroke={isWandering ? 'rgba(0, 216, 255, 0.20)' : 'rgba(23, 21, 20, 0.12)'} strokeDasharray="2 4" />
                  <line x1="618" y1="484" x2="314" y2="524" stroke={isWandering ? 'rgba(255, 179, 0, 0.22)' : 'rgba(23, 21, 20, 0.12)'} strokeDasharray="2 4" />
                  <line x1="618" y1="484" x2="896" y2="524" stroke={isWandering ? 'rgba(255, 42, 60, 0.26)' : 'rgba(196, 54, 37, 0.18)'} strokeDasharray="2 4" />
                  {SPHERE_EDGES.map((_, idx) => (
                    <line
                      key={`se-${idx}`}
                      ref={el => { sphereEdgeRefs.current[idx] = el; }}
                      x1="618" y1="412" x2="618" y2="412"
                      stroke={isWandering ? '#00d8ff' : '#3d3936'}
                      strokeWidth={isWandering ? '0.95' : '0.75'}
                    />
                  ))}
                  {SPHERE_PTS.map((p, idx) => (
                    <circle
                      key={`sp-${idx}`}
                      ref={el => { sphereNodeRefs.current[idx] = el; }}
                      cx="618" cy="412" r="2.5"
                      fill={
                        p.hot === 'bad'
                          ? (isWandering ? '#ff2a3c' : '#c43625')
                          : p.hot === 'orange'
                            ? (isWandering ? '#ffb300' : '#e06014')
                            : p.hot === 'lime'
                              ? (isWandering ? '#00d8ff' : '#2b7a57')
                              : (isWandering ? '#6382a0' : '#86817a')
                      }
                    />
                  ))}
                  <text x="618" y="514" textAnchor="middle" className="rc-svg-label">
                    {isWandering ? '550W MOSS CORE · 39 NODES · 2 CRITICAL' : 'RHINE CALIBRATION SPHERE · 39 ENTITIES · 2 ANOMALIES'}
                  </text>
                </g>

                {/* 多拓扑玻璃光导管 + 60fps 发光流体 */}
                {ALL_EDGE_KEYS.map(key => {
                  const edge = EDGE_SPECS[key];
                  const liqCls =
                    edge.kind === 'jump'
                      ? 'rc-pipe-jump-liquid'
                      : edge.kind === 'bypass'
                        ? 'rc-pipe-bypass-liquid'
                        : edge.kind === 'skip'
                          ? 'rc-pipe-skip-liquid'
                          : 'rc-pipe-liquid';
                  const bloomCls = `rc-pipe-bloom ${edge.kind !== 'main' ? `is-${edge.kind}` : ''}`;
                  const dropColor =
                    edge.kind === 'jump'
                      ? (isWandering ? '#ff2a3c' : '#c43625')
                      : edge.kind === 'bypass'
                        ? (isWandering ? '#00e5a0' : '#2b7a57')
                        : edge.kind === 'skip'
                          ? (isWandering ? '#ffb300' : '#2b7a57')
                          : (isWandering ? '#00d8ff' : '#e06014');
                  return (
                    <g key={key}>
                      {edge.kind === 'main' && (
                        <>
                          <path d={edge.d} className="rc-pipe-outer" />
                          <path d={edge.d} className="rc-pipe-cavity" />
                        </>
                      )}
                      <path
                        ref={el => { basePathRefs.current[key] = el; }}
                        d={edge.d}
                        className={edge.kind === 'main' ? 'rc-pipe-guide' : edge.kind === 'skip' ? 'rc-pipe-skip' : edge.kind === 'jump' ? 'rc-pipe-jump' : 'rc-pipe-bypass'}
                      />
                      {edge.kind === 'main' && (
                        <path ref={el => { hydratedPathRefs.current[key] = el; }} d={edge.d} className="rc-pipe-hydrated" style={{ opacity: 0 }} />
                      )}
                      <path ref={el => { bloomPathRefs.current[key] = el; }} d={edge.d} className={bloomCls} filter="url(#rc-bloom)" />
                      <path ref={el => { liquidPathRefs.current[key] = el; }} d={edge.d} className={liqCls} style={{ opacity: 0 }} />
                      {edge.kind === 'main' && (
                        <path ref={el => { corePathRefs.current[key] = el; }} d={edge.d} className="rc-pipe-liquid-core" style={{ opacity: 0 }} />
                      )}
                      <g ref={el => { dropletRefs.current[key] = el; }} style={{ opacity: 0 }}>
                        <circle r="8.5" fill={dropColor} opacity="0.28" />
                        <circle r="5" fill={dropColor} stroke="#fff7e0" strokeWidth="1.3" />
                        <circle r="2" fill="#c2f63a" />
                      </g>
                      {/* 骑在液柱前沿的真实数据实值浮标（通透核心！） */}
                      <g ref={el => { payloadRefs.current[key] = el; }} className="rc-payload-tag" style={{ opacity: 0 }}>
                        <rect x="-48" y="-11" width="96" height="17" />
                        <text ref={el => { payloadTextRefs.current[key] = el; }} x="0" y="0.5" textAnchor="middle" />
                      </g>
                    </g>
                  );
                })}

                {/* 光学棱镜分支/汇流栓 */}
                <g transform="translate(520, 86)">
                  <rect x="-7.5" y="-7.5" width="15" height="15" fill="none" stroke={isWandering ? '#00d8ff' : '#e06014'} strokeWidth="1.2" className="rc-prism-spin" />
                  <circle r="4" fill={isWandering ? '#04070d' : '#171514'} stroke={isWandering ? '#ffb300' : '#e06014'} strokeWidth="1.3" />
                </g>
                <text x="520" y="69" textAnchor="middle" className="rc-svg-label">FORK ⑂</text>

                <g transform="translate(1062, 214)">
                  <rect x="-7.5" y="-7.5" width="15" height="15" fill="none" stroke={isWandering ? '#00d8ff' : '#e06014'} strokeWidth="1.2" className="rc-prism-spin" />
                  <circle r="4" fill={isWandering ? '#04070d' : '#171514'} stroke={isWandering ? '#ffb300' : '#e06014'} strokeWidth="1.3" />
                </g>
                <text x="1044" y="242" textAnchor="end" className="rc-svg-label">R1 MERGE ↴</text>

                <text x="226" y="220" textAnchor="start" className="rc-svg-label">⇣ SKIP 快通</text>
                <text x="1088" y="388" textAnchor="end" className="rc-svg-label is-jump">⇣ JUMP 急诊</text>
                <text x="368" y="384" textAnchor="end" className="rc-svg-label is-tap">BYPASS 旁路 ↳</text>
                <text x="62" y="424" textAnchor="start" className="rc-svg-label">↳ L2 折返</text>
              </svg>

              {/* 11 个内嵌实体 X-Ray 透视数值与微型频谱条的工位反应仓 */}
              {ALL_BOARD_NODES.map(nid => {
                const nd = NODES[nid];
                const xray = entity.perNode[nid];
                return (
                  <div
                    key={nid}
                    ref={el => { stationRefs.current[nid] = el; }}
                    className="rc-station"
                    style={{ left: `${nd.xPct}%`, top: `${nd.yPct}%` }}
                    data-alert={nd.alert || undefined}
                    data-tap-vault={nd.isTapVault || undefined}
                    data-open={nd.isTapVault && valveOpen || undefined}
                    onClick={() => jumpToNode(nid)}
                  >
                    <div className="rc-chamber-wash" aria-hidden="true">
                      <div ref={el => { chamberFillRefs.current[nid] = el; }} className="rc-chamber-fill" />
                    </div>
                    <div className="rc-compute-bar">
                      <div ref={el => { fillBarRefs.current[nid] = el; }} className="rc-compute-fill" />
                    </div>
                    <span className="rc-ripple" aria-hidden="true" />
                    <div className="rc-st-content">
                      <div className="rc-st-head">
                        <span className="rc-st-no">{nd.no}</span>
                        <span className="rc-st-title">{nd.title}</span>
                        <span className="rc-st-kind">{nd.kindTag}</span>
                      </div>
                      {/* 真正的“数据通透”：直接把选中航班在当前节点的实时算值透出来！ */}
                      <div className="rc-st-xray">
                        <span>{xray.left}</span>
                        <b className={xray.tone === 'bad' ? 'is-bad' : xray.tone === 'orange' ? 'is-orange' : undefined}>
                          {xray.right}
                        </b>
                      </div>
                      <div className="rc-st-viz">
                        <div className="rc-mini-bars" aria-hidden="true">
                          {nd.miniBars.map((b, i) => (
                            <i key={i} className={b.cls} style={{ height: `${b.h}%` }} />
                          ))}
                        </div>
                        <span ref={el => { badgeRefs.current[nid] = el; }} className="rc-st-badge">待注入</span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* 仅紧急事态弹出主屏拦截 */}
            {emergencyOpen && (
              <div className="rc-emergency-backdrop" role="dialog" aria-modal="true" aria-label="紧急事态主屏拦截">
                <div className="rc-emergency-card">
                  <div className="rc-em-stripe" />
                  <header className="rc-em-head">
                    <span className="rc-em-badge">EMERGENCY · LEVEL 1</span>
                    <strong>紧急事态：MU9802 / CA1301 双通道确认越界（2/3 FIRING）</strong>
                  </header>
                  <div className="rc-em-body">
                    <p className="rc-em-summary">
                      主干 2/3 窗口水流与右侧 <b>JUMP 急诊流</b> 汇聚确认红灯告警。你可以直接在此试调阈值并验证门禁，确认后水流恢复持续运行。
                    </p>
                    <ChartBody node={NODES.n7} valveOpen={valveOpen} onToggleValve={() => setValveOpen(v => !v)} threshold={threshold} onThresholdChange={setThreshold} />
                    <ChartBody node={NODES.n8} valveOpen={valveOpen} onToggleValve={() => setValveOpen(v => !v)} threshold={threshold} onThresholdChange={setThreshold} />
                    <div className="rc-em-actions">
                      <button type="button" className="rc-btn" onClick={() => { emergencyAckedRef.current = true; setEmergencyOpen(false); }}>收起</button>
                      <button type="button" className="rc-btn is-orange" onClick={() => { emergencyAckedRef.current = true; setEmergencyOpen(false); setPlaying(true); }}>
                        确认处置 · 恢复水流 →
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </section>

          {/* 底部 4 联专业仪表舱（MEDUSA 风险雷达 + Kalman 蒙特卡洛扇形 + 实时算子终端 + 环形门禁旋钮） */}
          <section className="rc-cockpit" aria-label="底部多维数据驾驶舱">
            {/* 01 风险雷达（MEDUSA-05 灵感） */}
            <div className="rc-mod">
              <div className="rc-mod-h">
                <span>01 RISK RADAR · 六维风险雷达</span>
                <em className="is-bad">LIVE</em>
              </div>
              <div className="rc-radar-wrap">
                <svg viewBox="0 0 112 112" width="112" height="112">
                  {[44, 30, 16].map(r => (
                    <polygon
                      key={r}
                      points={Array.from({ length: 6 }, (_, i) => {
                        const a = -Math.PI / 2 + (i * Math.PI) / 3;
                        return `${(56 + Math.cos(a) * r).toFixed(1)},${(56 + Math.sin(a) * r).toFixed(1)}`;
                      }).join(' ')}
                      fill="none"
                      stroke="var(--rc-border-strong)"
                      strokeWidth="0.9"
                    />
                  ))}
                  {Array.from({ length: 6 }, (_, i) => {
                    const a = -Math.PI / 2 + (i * Math.PI) / 3;
                    return <line key={i} x1="56" y1="56" x2={(56 + Math.cos(a) * 44).toFixed(1)} y2={(56 + Math.sin(a) * 44).toFixed(1)} stroke="var(--rc-border)" />;
                  })}
                  <polygon
                    ref={radarPolyRef}
                    points="56,18 90,36 78,68 56,96 22,74 24,36"
                    fill={isWandering ? 'rgba(0, 216, 255, 0.22)' : 'rgba(224, 96, 20, 0.16)'}
                    stroke={isWandering ? '#00d8ff' : '#e06014'}
                    strokeWidth="1.6"
                  />
                  <circle cx="56" cy="56" r="2.2" fill={isWandering ? '#ff2a3c' : '#171514'} />
                </svg>
                <div className="rc-radar-list">
                  <div><span>延误强度</span><b className="is-bad">86%</b></div>
                  <div><span>枢纽集中</span><b>78%</b></div>
                  <div><span>收益折损</span><b>52%</b></div>
                  <div><span>字段完整</span><b>{valveOpen ? '94%' : '42%'}</b></div>
                  <div><span>误报抑制</span><b>{fpCount === 0 ? '96%' : '78%'}</b></div>
                  <div><span>持续度</span><b>82%</b></div>
                </div>
              </div>
            </div>

            {/* 02 蒙特卡洛预期扇形带 + 右侧分布柱（Claude Fable 灵感） */}
            <div className="rc-mod">
              <div className="rc-mod-h">
                <span>02 EXPECTANCY FAN · 28日置信扇形带</span>
                <em>P90={threshold}m</em>
              </div>
              <svg className="rc-fan-svg" viewBox="0 0 320 112" preserveAspectRatio="none">
                <defs>
                  <linearGradient id="rc-fan-g" x1="0" y1="0" x2="1" y2="0">
                    <stop offset="0%" stopColor={isWandering ? '#00d8ff' : '#e06014'} stopOpacity="0.06" />
                    <stop offset="100%" stopColor={isWandering ? '#00d8ff' : '#e06014'} stopOpacity="0.26" />
                  </linearGradient>
                </defs>
                <polygon points="16,74 110,60 254,18 254,100 110,84 16,74" fill="url(#rc-fan-g)" />
                <polygon points="16,74 110,66 254,38 254,84 110,78 16,74" fill={isWandering ? 'rgba(255, 179, 0, 0.14)' : 'rgba(43, 122, 87, 0.10)'} />
                <line x1="16" y1="36" x2="254" y2="36" stroke={isWandering ? '#ff2a3c' : '#c43625'} strokeDasharray="3 3" strokeWidth="1" />
                <polyline ref={fanCurveRef} points="16,74 254,40" fill="none" stroke={isWandering ? '#00d8ff' : '#e06014'} strokeWidth="2.1" />
                {[12, 24, 42, 54, 46, 28, 16, 8].map((w, idx) => (
                  <rect
                    key={idx}
                    x="262"
                    y={14 + idx * 11}
                    width={w}
                    height="8"
                    fill={
                      idx < 2
                        ? (isWandering ? '#ff2a3c' : '#c43625')
                        : idx < 4
                          ? (isWandering ? '#ffb300' : '#e06014')
                          : (isWandering ? '#00d8ff' : '#2b7a57')
                    }
                    opacity="0.86"
                  />
                ))}
                <text x="20" y="31" className="rc-tree-sub" fill="#f04832">THRESHOLD {threshold}m</text>
              </svg>
            </div>

            {/* 03 实时算子执行纸带（MEDUSA Orchestrator Log 灵感） */}
            <div className="rc-mod">
              <div className="rc-mod-h">
                <span>03 EXECUTION LOG · 实时算子纸带</span>
                <b>{logs.length} EVT</b>
              </div>
              <div className="rc-log-box">
                {logs.map(l => (
                  <div key={l.id} className="rc-log-line" data-sev={l.sev}>
                    <time>{l.t}</time>
                    <b>[{l.tag}]</b>
                    <span>{l.text}</span>
                  </div>
                ))}
              </div>
            </div>

            {/* 04 门禁健康环 + 实时交互阈值旋钮（UI Moments + Cromma 灵感） */}
            <div className="rc-mod">
              <div className="rc-mod-h">
                <span>04 RELEASE GATE · 实时阈值调参</span>
                <em>{tpCount === 2 ? 'PASS' : 'BLOCK'}</em>
              </div>
              <div className="rc-ctrl-box">
                <div className="rc-ring-row">
                  <svg viewBox="0 0 60 60" width="58" height="58">
                    <circle cx="30" cy="30" r="24" fill="none" stroke="var(--rc-border-strong)" strokeWidth="4.5" />
                    <circle
                      cx="30" cy="30" r="24"
                      fill="none"
                      stroke={tpCount === 2 ? (isWandering ? '#00d8ff' : '#2b7a57') : (isWandering ? '#ff2a3c' : '#c43625')}
                      strokeWidth="4.5"
                      strokeDasharray={ringCirc}
                      strokeDashoffset={ringCirc * (1 - ringPct / 100)}
                      transform="rotate(-90 30 30)"
                      strokeLinecap="butt"
                    />
                    <text x="30" y="34" textAnchor="middle" fontWeight="800" fontSize="13" fill="var(--rc-ink)" fontFamily="IBM Plex Mono, monospace">
                      {ringPct}%
                    </text>
                  </svg>
                  <div className="rc-ring-kpi">
                    <strong>TP {tpCount}/2 · FP {fpCount}</strong>
                    <span>旁路阀：{valveOpen ? 'OPEN' : 'OFF'}</span>
                    <em className={tpCount === 2 ? undefined : 'is-bad'}>
                      {tpCount === 2 ? '✓ 门禁绿灯可发版' : '✕ 漏报 Golden TP'}
                    </em>
                  </div>
                </div>
                <div className="rc-knob-box">
                  <div className="rc-knob-row">
                    <span>阈值</span>
                    <input type="range" min={25} max={45} step={1} value={threshold} onChange={e => setThreshold(Number(e.target.value))} />
                    <b>{threshold}m</b>
                  </div>
                </div>
              </div>
            </div>
          </section>
        </div>
      </div>

      <footer className="rc-statusbar">
        <span>{isWandering ? 'UEG · 550W MOSS AUTOMATION NAVIGATOR' : 'RHINE LAB · ARCHITECTURAL TELEMETRY INSTRUMENT'}</span>
        <span>TRACKING: {entity.id} ({entity.route})</span>
        <span>WAVE #{batchNo} · 60FPS HYDRO-FLOW + 3D CORE</span>
        <b>{isWandering ? 'UNITED EARTH GOVERNMENT // 550W' : 'POWERED BY RHINE LAB · AUTO'}</b>
      </footer>
    </div>
  );
}
