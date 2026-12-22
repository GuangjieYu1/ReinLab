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

interface StationNode {
  id: NodeId;
  no: string;
  title: string;
  shortName: string;
  kindTag: string;
  xPct: number;
  yPct: number;
  metricLabel: string;
  metricValue: string;
  subText: string;
  chartKind: 'tree_split' | 'waterfall' | 'band' | 'xray_hist' | 'yield_bar' | 'attr_tree' | 'sentinel_valve' | 'fsm_votes' | 'knob_alert';
  chartTitle: string;
  insight: string;
  alert?: boolean;
  isTapVault?: boolean;
  /** 流体波前抵达触发计算的连续时间窗口 [startSec, endSec]（总循环周期 CYCLE_SEC） */
  tComputeStart: number;
  tComputeEnd: number;
  /** 是否在计算完成瞬间推入左侧流式图谱栏 */
  emitFeed?: boolean;
}

interface EdgeSpec {
  d: string;
  kind: 'main' | 'skip' | 'jump' | 'bypass';
  /** 流体前沿从起点流出与抵达终点的时间（秒） */
  tStart: number;
  tEnd: number;
  /** 流体拖尾长度占管长比例（如 0.48 代表一段柔顺发光液柱流过） */
  ribbonRatio: number;
}

const CYCLE_SEC = 11.4;

// 1120 × 600 精密二维多拓扑管网 + 连续无停顿水流时间表（数据如水流般连续注入、分支、汇流、旁路、跳跃、触发计算！）
const EDGE_SPECS: Record<EdgeKey, EdgeSpec> = {
  e_1_2: {
    d: 'M 134 102 L 380 102',
    kind: 'main', tStart: 0.45, tEnd: 1.25, ribbonRatio: 0.55,
  },
  e_2_3a: {
    d: 'M 380 102 L 498 102 Q 524 102 524 76 L 524 72 Q 524 56 546 56 L 694 56',
    kind: 'main', tStart: 1.75, tEnd: 2.75, ribbonRatio: 0.50,
  },
  e_2_3b: {
    d: 'M 380 102 L 498 102 Q 524 102 524 128 L 524 156 Q 524 174 546 174 L 694 174',
    kind: 'main', tStart: 1.75, tEnd: 2.80, ribbonRatio: 0.50,
  },
  e_2_7_skip: {
    d: 'M 380 102 L 222 102 Q 198 102 198 128 L 198 486 Q 198 516 226 516 L 325 516',
    kind: 'skip', tStart: 1.85, tEnd: 4.35, ribbonRatio: 0.34,
  },
  e_3a_4a: {
    d: 'M 694 56 L 940 56',
    kind: 'main', tStart: 3.25, tEnd: 4.05, ribbonRatio: 0.56,
  },
  e_3b_4b: {
    d: 'M 694 174 L 940 174',
    kind: 'main', tStart: 3.30, tEnd: 4.10, ribbonRatio: 0.56,
  },
  e_4a_5_merge: {
    d: 'M 940 56 L 1038 56 Q 1064 56 1064 82 L 1064 294 Q 1064 320 1038 320 L 795 320',
    kind: 'main', tStart: 4.55, tEnd: 5.95, ribbonRatio: 0.44,
  },
  e_4b_5_merge: {
    d: 'M 940 174 L 1038 174 Q 1064 174 1064 200 L 1064 294 Q 1064 320 1038 320 L 795 320',
    kind: 'main', tStart: 4.60, tEnd: 5.95, ribbonRatio: 0.46,
  },
  e_4a_8_jump: {
    d: 'M 940 56 L 1072 56 Q 1098 56 1098 84 L 1098 488 Q 1098 516 1070 516 L 850 516',
    kind: 'jump', tStart: 4.60, tEnd: 6.75, ribbonRatio: 0.36,
  },
  e_5_6: {
    d: 'M 795 320 L 426 320',
    kind: 'main', tStart: 6.45, tEnd: 7.35, ribbonRatio: 0.54,
  },
  e_6_tap_bypass: {
    d: 'M 426 320 L 426 420 L 570 420',
    kind: 'bypass', tStart: 7.85, tEnd: 8.65, ribbonRatio: 0.56,
  },
  e_6_7_turn: {
    d: 'M 426 320 L 78 320 Q 52 320 52 346 L 52 490 Q 52 516 78 516 L 325 516',
    kind: 'main', tStart: 7.85, tEnd: 9.25, ribbonRatio: 0.44,
  },
  e_7_8: {
    d: 'M 325 516 L 850 516',
    kind: 'main', tStart: 9.75, tEnd: 10.65, ribbonRatio: 0.52,
  },
};

const AVIATION_NODES: Record<NodeId, StationNode> = {
  n1: {
    id: 'n1', no: '01', title: '航班与收益源接入', shortName: '源流接入', kindTag: 'INGEST',
    xPct: 12, yPct: 17, metricLabel: '入站', metricValue: '39 行/拍', subText: '2 路源表 · 实时',
    chartKind: 'tree_split', chartTitle: '源数据实时分流树 (39条)',
    insight: '水流一经入站立刻按业务域拆树：延误流 35 条（3 条主力干线），收益流 4 条，PVG-SZX 流量抬头。',
    tComputeStart: 0.0, tComputeEnd: 0.48, emitFeed: true,
  },
  n2: {
    id: 'n2', no: '02', title: '清洗对齐 & 分流闸', shortName: '清洗分流', kindTag: 'FORK',
    xPct: 34, yPct: 17, metricLabel: '留存', metricValue: '92.3%', subText: '拆双支路 + 快通',
    chartKind: 'waterfall', chartTitle: '清洗损耗瀑布 & 三路分发',
    insight: '滤除 3 条脏记录后水流立即一分为三：延误支路 A、收益支路 B，以及左侧 SKIP 低险快通线。',
    tComputeStart: 1.22, tComputeEnd: 1.78, emitFeed: true,
  },
  n3a: {
    id: 'n3a', no: '03A', title: '28日延误基线', shortName: '延误基线', kindTag: 'BRANCH A',
    xPct: 62, yPct: 9.5, metricLabel: 'P50 基线', metricValue: '14.0m', subText: 'P90 上界 26m',
    chartKind: 'band', chartTitle: '28日延误置信带 vs 实时突刺',
    insight: '阴影带为 28 日 P10–P90 包络；MU9802 (46m) 与 CA1301 (42m) 击穿历史 90 分位上界。',
    tComputeStart: 2.72, tComputeEnd: 3.28, emitFeed: true,
  },
  n3b: {
    id: 'n3b', no: '03B', title: '航线收益基线', shortName: '收益基线', kindTag: 'BRANCH B',
    xPct: 62, yPct: 29, metricLabel: 'RASK 基线', metricValue: '0.46 元', subText: '并行支路 B',
    chartKind: 'yield_bar', chartTitle: '并行支路 B · 航线座公里收益对照',
    insight: '与延误支路并发计算：PEK-SHA 与 PVG-SZX 稳健，CAN-PEK 受备降影响折损 -9.2%。',
    tComputeStart: 2.78, tComputeEnd: 3.32, emitFeed: false,
  },
  n4a: {
    id: 'n4a', no: '04A', title: '延误偏离算子', shortName: '延误算子', kindTag: 'JUMP SRC',
    xPct: 84, yPct: 9.5, metricLabel: '峰值偏离', metricValue: '+32.0m', subText: '触发急诊直通跳线',
    chartKind: 'xray_hist', chartTitle: '数值变形链 + 偏离频谱分布',
    insight: 'MU9802 (46m−14m=+32m) 越界触发极值，水流分出一道朱红急诊流沿右侧 JUMP 轨直奔出口！',
    alert: true,
    tComputeStart: 4.02, tComputeEnd: 4.58, emitFeed: true,
  },
  n4b: {
    id: 'n4b', no: '04B', title: 'RASK 偏离算子', shortName: '收益算子', kindTag: 'BRANCH B',
    xPct: 84, yPct: 29, metricLabel: '最大折损', metricValue: '-9.2%', subText: '汇入 R1 弯管',
    chartKind: 'yield_bar', chartTitle: '收益偏离评分与汇流准备',
    insight: '收益侧未触红线，但作为上下文权重随 R1 右弯管与延误流无缝汇合。',
    tComputeStart: 4.08, tComputeEnd: 4.62, emitFeed: false,
  },
  n5: {
    id: 'n5', no: '05', title: '双路汇流归因聚合', shortName: '汇流归因', kindTag: 'MERGE',
    xPct: 71, yPct: 53.5, metricLabel: '主因收敛', metricValue: '78% 集中', subText: 'A+B 汇流 · 右→左',
    chartKind: 'attr_tree', chartTitle: '延误+收益双路根因归因树',
    insight: '两股支流在 R1 汇合后触发归因树计算：52% 源于 PVG 流控，26% 源于 CAN 雷雨备降。',
    tComputeStart: 5.92, tComputeEnd: 6.48, emitFeed: true,
  },
  n6: {
    id: 'n6', no: '06', title: '信息防丢哨兵阀', shortName: '哨兵旁路', kindTag: 'BYPASS',
    xPct: 38, yPct: 53.5, metricLabel: '列裁剪', metricValue: '丢 21/35', subText: '向下分流旁路库',
    chartKind: 'sentinel_valve', chartTitle: '聚合口列丢失审计 & 旁路开关',
    insight: '聚合口裁剪了 gate_change_reason（丢 60%）；开启旁路阀后，一股绿色支流实时分流进 TAP-01 冷库。',
    alert: true,
    tComputeStart: 7.32, tComputeEnd: 7.88, emitFeed: true,
  },
  tap: {
    id: 'tap', no: 'TAP', title: '旁路冷存库', shortName: '旁路冷存', kindTag: 'VAULT',
    xPct: 51, yPct: 70, metricLabel: '旁路存证', metricValue: '21 行已存', subText: '零侵入原始快照',
    chartKind: 'sentinel_valve', chartTitle: 'TAP-01 旁路存证冷库状态',
    insight: '旁路支管与主干解耦，原始明细随绿色支流实时落盘，不拖慢主干流速。',
    isTapVault: true,
    tComputeStart: 8.62, tComputeEnd: 9.15, emitFeed: false,
  },
  n7: {
    id: 'n7', no: '07', title: '2/3 滑动窗口仲裁', shortName: '窗口仲裁', kindTag: 'FSM',
    xPct: 29, yPct: 86, metricLabel: '消峰拦截', metricValue: '拦 1 误报', subText: '接主干 + SKIP 快通',
    chartKind: 'fsm_votes', chartTitle: '2/3 滑窗状态机投票矩阵',
    insight: '主干与 SKIP 快通流汇入仲裁器：CZ3109 单拍毛刺被消峰，MU9802 / CA1301 满足 2/3 FIRING。',
    tComputeStart: 9.22, tComputeEnd: 9.78, emitFeed: true,
  },
  n8: {
    id: 'n8', no: '08', title: '站内紧急风控出口', shortName: '紧急出口', kindTag: 'ALERT',
    xPct: 76, yPct: 86, metricLabel: '紧急触发', metricValue: '2 条红灯', subText: '主干 + JUMP 汇聚',
    chartKind: 'knob_alert', chartTitle: '紧急事态处置 & 阈值门禁试算',
    insight: '主干水流与右侧 JUMP 急诊流最终汇合：确认 2 条紧急预警，可随时调参验证门禁。',
    alert: true,
    tComputeStart: 10.62, tComputeEnd: 11.20, emitFeed: true,
  },
};

const RADAR_OVERRIDES: Partial<Record<NodeId, Partial<StationNode>>> = {
  n1: { title: 'ADS-B 空域雷达接入', shortName: '雷达接入', metricValue: '142 架次', chartTitle: '空域目标扇区分流树 (142架)' },
  n2: { title: '航迹去噪 & 扇区分流', shortName: '航迹分流', metricValue: '96.5%', chartTitle: '信号去噪瀑布 & 三路分发' },
  n3a: { title: '垂直剖面基线', shortName: '剖面基线', metricValue: '-9.5 m/s', chartTitle: '24h 垂直速度包络 vs 急降落点' },
  n3b: { title: '走廊密度基线', shortName: '密度基线', metricValue: '84% 负荷', chartTitle: '并行支路 B · 扇区密度对照' },
  n4a: { title: '急降率偏离算子', shortName: '急降算子', metricValue: '-14.8 m/s', chartTitle: '下降率变形链 + 急降频谱' },
  n4b: { title: '终端盘旋密度算子', shortName: '盘旋算子', metricValue: '+18% 拥挤', chartTitle: '终端区负荷偏离评分' },
  n5: { title: '空域态势汇流归因', shortName: '态势归因', metricValue: '64% ZSPD', chartTitle: '空域异常双路归因树' },
  n6: { title: '应答机编码哨兵阀', shortName: '编码哨兵', metricValue: '丢 squawk', chartTitle: '应答机字段丢失 & 旁路开关' },
  n7: { title: '多帧航迹抗抖仲裁', shortName: '航迹仲裁', metricValue: '滤 1 抖动', chartTitle: '多帧连续性投票矩阵' },
  n8: { title: '空域紧急态势出口', shortName: '紧急态势', metricValue: '2 条红灯', chartTitle: '空域紧急态势 & 灵敏度旋钮' },
};

const ALL_EDGE_KEYS = Object.keys(EDGE_SPECS) as EdgeKey[];
const ALL_BOARD_NODES: NodeId[] = ['n1', 'n2', 'n3a', 'n3b', 'n4a', 'n4b', 'n5', 'n6', 'tap', 'n7', 'n8'];
const RAIL_NODES: NodeId[] = ['n1', 'n2', 'n3a', 'n3b', 'n4a', 'n4b', 'n5', 'n6', 'n7', 'n8'];

interface FeedItem {
  seq: number;
  nodeId: NodeId;
  batchNo: number;
  clock: string;
}

function clockNow() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function ChartBody({
  node,
  scenario,
  valveOpen,
  onToggleValve,
  threshold,
  onThresholdChange,
}: {
  node: StationNode;
  scenario: ScenarioId;
  valveOpen: boolean;
  onToggleValve: () => void;
  threshold: number;
  onThresholdChange: (v: number) => void;
}) {
  const isAv = scenario === 'aviation';

  if (node.chartKind === 'tree_split') {
    return (
      <div className="rc-chart-box">
        <svg className="rc-chart-svg" viewBox="0 0 320 124">
          <path d="M 160 22 L 160 40 M 84 40 L 244 40 M 84 40 L 84 52 M 244 40 L 244 52" stroke="var(--rc-ink)" strokeWidth="1.3" fill="none" />
          <path d="M 84 74 L 84 86 M 36 86 L 146 86 M 36 86 L 36 96 M 91 86 L 91 96 M 146 86 L 146 96" stroke="var(--rc-ink-3)" strokeWidth="1.1" fill="none" />
          <path d="M 244 74 L 244 86 M 212 86 L 278 86 M 212 86 L 212 96 M 278 86 L 278 96" stroke="var(--rc-ink-3)" strokeWidth="1.1" fill="none" />
          <rect x="92" y="2" width="136" height="20" className="rc-tree-node is-root" />
          <text x="160" y="15" textAnchor="middle" className="rc-tree-txt is-inv">{isAv ? 'RAW INGEST · 39 ROWS' : 'ADS-B · 142 ACFT'}</text>
          <rect x="28" y="52" width="112" height="22" className="rc-tree-node is-hot" />
          <text x="84" y="66" textAnchor="middle" className="rc-tree-txt">{isAv ? '支路 A 延误 · 35' : '支路 A 剖面 · 136'}</text>
          <rect x="190" y="52" width="108" height="22" className="rc-tree-node" />
          <text x="244" y="66" textAnchor="middle" className="rc-tree-txt">{isAv ? '支路 B 收益 · 4' : '支路 B 密度 · 6'}</text>
          <rect x="8" y="96" width="56" height="24" className="rc-tree-node" />
          <text x="36" y="107" textAnchor="middle" className="rc-tree-txt">{isAv ? 'PEK-SHA' : 'A461'}</text>
          <text x="36" y="116" textAnchor="middle" className="rc-tree-sub">{isAv ? '14 条' : '58 架'}</text>
          <rect x="66" y="96" width="52" height="24" className="rc-tree-node is-hot" />
          <text x="92" y="107" textAnchor="middle" className="rc-tree-txt">{isAv ? 'CAN-PEK' : 'ZSPD'}</text>
          <text x="92" y="116" textAnchor="middle" className="rc-tree-sub">{isAv ? '11 条 ⚠' : '46 架 ⚠'}</text>
          <rect x="122" y="96" width="56" height="24" className="rc-tree-node is-bad" />
          <text x="150" y="107" textAnchor="middle" className="rc-tree-txt">{isAv ? 'PVG-SZX' : 'ZBAA'}</text>
          <text x="150" y="116" textAnchor="middle" className="rc-tree-sub">{isAv ? '10 条 🔥' : '32 架 🔥'}</text>
          <rect x="186" y="96" width="54" height="24" className="rc-tree-node" />
          <text x="213" y="107" textAnchor="middle" className="rc-tree-txt">{isAv ? 'RASK' : 'VFR'}</text>
          <text x="213" y="116" textAnchor="middle" className="rc-tree-sub">{isAv ? '3 条' : '4 架'}</text>
          <rect x="246" y="96" width="62" height="24" className="rc-tree-node" />
          <text x="277" y="107" textAnchor="middle" className="rc-tree-txt">{isAv ? 'YIELD' : 'HELI'}</text>
          <text x="277" y="116" textAnchor="middle" className="rc-tree-sub">{isAv ? '1 条' : '2 架'}</text>
        </svg>
      </div>
    );
  }

  if (node.chartKind === 'waterfall') {
    const bars = [
      { label: '入站 39', val: '39', y: 14, h: 72, fill: 'var(--rc-ink)' },
      { label: '去重 -2', val: '-2', y: 14, h: 12, fill: '#ff7a1a' },
      { label: '缺键 -1', val: '-1', y: 26, h: 8, fill: '#d6402b' },
      { label: '输出 36', val: '36', y: 22, h: 64, fill: 'var(--rc-ink)', accent: true },
    ];
    return (
      <div className="rc-chart-box">
        <svg className="rc-chart-svg" viewBox="0 0 320 104">
          <line x1="10" y1="86" x2="310" y2="86" stroke="var(--rc-border-strong)" strokeWidth="1" />
          {bars.map((b, i) => {
            const x = 22 + i * 74;
            return (
              <g key={b.label}>
                <rect x={x} y={b.y} width="48" height={b.h} fill={b.fill} stroke="var(--rc-border-strong)" strokeWidth="1" />
                {b.accent && <rect x={x} y={b.y} width="48" height="4" fill="#c2f63a" />}
                <text x={x + 24} y={b.y - 4} textAnchor="middle" className="rc-tree-txt">{b.val}</text>
                <text x={x + 24} y="99" textAnchor="middle" className="rc-tree-sub">{b.label}</text>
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
        <svg className="rc-chart-svg" viewBox="0 0 320 108">
          {[20, 44, 68, 90].map(y => (
            <line key={y} x1="28" y1={y} x2="308" y2={y} stroke="var(--rc-border)" strokeDasharray="2 3" strokeWidth="1" />
          ))}
          <polygon
            points="28,50 78,44 128,48 178,40 228,45 278,42 306,44 306,82 278,80 228,84 178,80 128,83 78,81 28,84"
            fill="var(--rc-chip-bg)"
          />
          <polyline points="28,68 78,64 128,66 178,61 228,65 278,63 306,64" fill="none" stroke="var(--rc-ink-2)" strokeWidth="1.4" strokeDasharray="4 3" />
          <polyline points="28,70 78,60 128,56 178,22 228,58 278,15 306,48" fill="none" stroke="#ff7a1a" strokeWidth="2.2" />
          <circle cx="178" cy="22" r="4" fill="#d6402b" stroke="#141213" strokeWidth="1.2" />
          <text x="178" y="13" textAnchor="middle" className="rc-tree-txt" fill="#d6402b">CA1301 · 42m</text>
          <circle cx="278" cy="15" r="4" fill="#d6402b" stroke="#141213" strokeWidth="1.2" />
          <text x="272" y="10" textAnchor="middle" className="rc-tree-txt" fill="#d6402b">MU9802 · 46m</text>
          <text x="4" y="46" className="rc-tree-sub">P90</text>
          <text x="4" y="68" className="rc-tree-sub">P50</text>
          <text x="4" y="88" className="rc-tree-sub">P10</text>
        </svg>
      </div>
    );
  }

  if (node.chartKind === 'yield_bar') {
    const items = [
      { k: 'PEK-SHA', v: '+2.4%', w: 86, bad: false },
      { k: 'PVG-SZX', v: '+0.8%', w: 72, bad: false },
      { k: 'CAN-PEK', v: '-9.2%', w: 54, bad: true },
    ];
    return (
      <div className="rc-chart-box">
        <svg className="rc-chart-svg" viewBox="0 0 320 82">
          {items.map((it, idx) => {
            const y = 8 + idx * 25;
            return (
              <g key={it.k}>
                <text x="6" y={y + 13} className="rc-tree-txt">{it.k}</text>
                <rect x="74" y={y + 2} width="180" height="14" fill="var(--rc-chip-bg)" stroke="var(--rc-border)" />
                <rect x="74" y={y + 2} width={it.w * 1.8} height="14" fill={it.bad ? '#ff7a1a' : 'var(--rc-ink)'} />
                <text x="262" y={y + 13} className="rc-tree-txt" fill={it.bad ? '#d6402b' : 'var(--rc-ink)'}>{it.v}</text>
              </g>
            );
          })}
        </svg>
      </div>
    );
  }

  if (node.chartKind === 'xray_hist') {
    const bins = [4, 7, 10, 6, 3, 2, 1, 2, 1];
    return (
      <div className="rc-chart-box" style={{ display: 'grid', gap: 6 }}>
        <div className="rc-xray-chain">
          <span className="rc-xray-chip">实测 46m</span>
          <i className="rc-xray-arr">→</i>
          <span className="rc-xray-chip">基线 14m</span>
          <i className="rc-xray-arr">→</i>
          <span className="rc-xray-chip">+32m</span>
          <i className="rc-xray-arr">→</i>
          <span className="rc-xray-chip is-bad">JUMP ≥{threshold}m</span>
        </div>
        <svg className="rc-chart-svg" viewBox="0 0 320 74">
          <line x1="10" y1="62" x2="310" y2="62" stroke="var(--rc-border-strong)" strokeWidth="1" />
          {bins.map((v, i) => {
            const h = v * 5;
            return (
              <rect
                key={i}
                x={18 + i * 32}
                y={62 - h}
                width="24"
                height={h}
                fill={i >= 6 ? '#d6402b' : i >= 4 ? '#ff7a1a' : 'var(--rc-ink)'}
                stroke="var(--rc-border-strong)"
                strokeWidth="1"
              />
            );
          })}
          <line x1="205" y1="4" x2="205" y2="64" stroke="#d6402b" strokeWidth="1.5" strokeDasharray="3 2" />
          <text x="210" y="14" className="rc-tree-txt" fill="#d6402b">阈值 {threshold}m</text>
        </svg>
      </div>
    );
  }

  if (node.chartKind === 'attr_tree') {
    return (
      <div className="rc-chart-box">
        <svg className="rc-chart-svg" viewBox="0 0 320 112">
          <path d="M 160 22 L 160 38 M 56 38 L 264 38 M 56 38 L 56 52 M 160 38 L 160 52 M 264 38 L 264 52" stroke="var(--rc-ink)" strokeWidth="1.3" fill="none" />
          <rect x="92" y="2" width="136" height="20" className="rc-tree-node is-root" />
          <text x="160" y="15" textAnchor="middle" className="rc-tree-txt is-inv">A+B 汇流总方差 100%</text>
          <rect x="10" y="52" width="92" height="52" className="rc-tree-node is-bad" />
          <text x="56" y="66" textAnchor="middle" className="rc-tree-txt">PVG 华东流控</text>
          <text x="56" y="84" textAnchor="middle" fontWeight="800" fontSize="14" fill="#d6402b">52%</text>
          <text x="56" y="98" textAnchor="middle" className="rc-tree-sub">MU9802 主因</text>
          <rect x="114" y="52" width="92" height="52" className="rc-tree-node is-hot" />
          <text x="160" y="66" textAnchor="middle" className="rc-tree-txt">CAN 雷雨备降</text>
          <text x="160" y="84" textAnchor="middle" fontWeight="800" fontSize="14" fill="#ff7a1a">26%</text>
          <text x="160" y="98" textAnchor="middle" className="rc-tree-sub">CA1301 + 收益</text>
          <rect x="218" y="52" width="92" height="52" className="rc-tree-node" />
          <text x="264" y="66" textAnchor="middle" className="rc-tree-txt">常规波动</text>
          <text x="264" y="84" textAnchor="middle" fontWeight="800" fontSize="14" fill="#3a3837">22%</text>
          <text x="264" y="98" textAnchor="middle" className="rc-tree-sub">基线正常区间</text>
        </svg>
      </div>
    );
  }

  if (node.chartKind === 'sentinel_valve') {
    return (
      <div style={{ display: 'grid', gap: 6 }}>
        <div className="rc-chart-box">
          <svg className="rc-chart-svg" viewBox="0 0 320 56">
            <rect x="4" y="5" width="124" height="46" fill="var(--rc-ink)" />
            <text x="12" y="22" className="rc-tree-txt is-inv">保留聚合列 · 40%</text>
            <text x="12" y="38" className="rc-tree-sub" fill="#c2f63a">route / delay / p90</text>
            <rect x="132" y="5" width="184" height="46" fill={valveOpen ? 'var(--rc-emerald-wash)' : 'var(--rc-orange-wash)'} stroke={valveOpen ? '#059669' : '#ff7a1a'} strokeWidth="1.4" />
            <text x="142" y="22" className="rc-tree-txt">{valveOpen ? '旁路冷存已开启 · 100%' : '裁剪明细列 · 丢 60% (21/35)'}</text>
            <text x="142" y="38" className="rc-tree-sub">gate_change_reason · raw</text>
          </svg>
        </div>
        <div className={`rc-valve-bar ${valveOpen ? 'is-open' : ''}`}>
          <span>{valveOpen ? '● Side-Tap 旁路已开 · 实时入库' : '▲ 聚合丢明细 · 建议开旁路阀'}</span>
          <button type="button" className="rc-btn is-solid" onClick={onToggleValve}>
            {valveOpen ? '关闭旁路' : '一键开旁路'}
          </button>
        </div>
      </div>
    );
  }

  if (node.chartKind === 'fsm_votes') {
    return (
      <div className="rc-chart-box">
        <div className="rc-vote-table">
          <div className="rc-vote-row">
            <span>MU9802</span>
            <div className="rc-vote-slots">
              <span className="rc-vote-slot is-hit">41m</span>
              <span className="rc-vote-slot is-hit">46m</span>
              <span className="rc-vote-slot">待测</span>
            </div>
            <span className="rc-vote-res is-fire">2/3 FIRING</span>
          </div>
          <div className="rc-vote-row">
            <span>CA1301</span>
            <div className="rc-vote-slots">
              <span className="rc-vote-slot is-hit">39m</span>
              <span className="rc-vote-slot is-ok">24m</span>
              <span className="rc-vote-slot is-hit">42m</span>
            </div>
            <span className="rc-vote-res is-fire">2/3 FIRING</span>
          </div>
          <div className="rc-vote-row">
            <span>CZ3109</span>
            <div className="rc-vote-slots">
              <span className="rc-vote-slot is-hit">31m</span>
              <span className="rc-vote-slot is-ok">18m</span>
              <span className="rc-vote-slot is-ok">15m</span>
            </div>
            <span className="rc-vote-res is-ok">1/3 消峰</span>
          </div>
        </div>
      </div>
    );
  }

  const fpCount = threshold <= 32 ? 1 : 0;
  const tpCount = threshold <= 41 ? 2 : 1;
  const gatePass = tpCount === 2;
  return (
    <div className="rc-knob-box">
      <div className="rc-knob-row">
        <span>延误触发阈值</span>
        <input type="range" min={25} max={45} step={1} value={threshold} onChange={e => onThresholdChange(Number(e.target.value))} />
        <b>{threshold} min</b>
      </div>
      <div className="rc-knob-res">
        <span>Golden TP：<b>{tpCount}/2</b></span>
        <span>误报噪声：<b>{fpCount}</b></span>
        <em className={gatePass ? 'is-safe' : ''}>{gatePass ? '✓ 门禁 PASS' : '✕ 漏报阻断'}</em>
      </div>
    </div>
  );
}

export default function RhineConsoleDemo({ chrome, reduced, onExitDemo }: RhineConsoleDemoProps) {
  const [scenario, setScenario] = useState<ScenarioId>('aviation');
  const [optics, setOptics] = useState<'crystal' | 'darkroom'>('crystal');
  const [playing, setPlaying] = useState<boolean>(true);
  const [speed, setSpeed] = useState<number>(1);
  const [valveOpen, setValveOpen] = useState<boolean>(true);
  const [threshold, setThreshold] = useState<number>(35);
  const [emergencyOpen, setEmergencyOpen] = useState<boolean>(false);
  const [batchNo, setBatchNo] = useState<number>(101);
  const [activeNodeId, setActiveNodeId] = useState<NodeId>('n1');
  const [routeFlags, setRouteFlags] = useState({ fork: false, merge: false, jump: false });
  const [feed, setFeed] = useState<FeedItem[]>(() => [{ seq: 1, nodeId: 'n1', batchNo: 101, clock: clockNow() }]);

  // 60fps 零卡顿流体引擎 Refs（绝不每帧 setState！）
  const simTimeRef = useRef<number>(0);
  const batchNoRef = useRef<number>(101);
  const seqRef = useRef<number>(1);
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

  // SVG 管道 & 发光光柱 & 三联液滴微泡 & 实时地面追踪光晕 Refs
  const basePathRefs = useRef<Partial<Record<EdgeKey, SVGPathElement | null>>>({});
  const bloomPathRefs = useRef<Partial<Record<EdgeKey, SVGPathElement | null>>>({});
  const liquidPathRefs = useRef<Partial<Record<EdgeKey, SVGPathElement | null>>>({});
  const corePathRefs = useRef<Partial<Record<EdgeKey, SVGPathElement | null>>>({});
  const hydratedPathRefs = useRef<Partial<Record<EdgeKey, SVGPathElement | null>>>({});
  const dropletRefs = useRef<Partial<Record<EdgeKey, SVGGElement | null>>>({});
  const trail1Refs = useRef<Partial<Record<EdgeKey, SVGCircleElement | null>>>({});
  const trail2Refs = useRef<Partial<Record<EdgeKey, SVGCircleElement | null>>>({});
  const spotAuraRef = useRef<SVGCircleElement | null>(null);
  const pathLenCacheRef = useRef<Partial<Record<EdgeKey, number>>>({});

  // 节点玻璃反应仓、液面充能光幕与进度条 Refs
  const stationRefs = useRef<Partial<Record<NodeId, HTMLDivElement | null>>>({});
  const fillBarRefs = useRef<Partial<Record<NodeId, HTMLDivElement | null>>>({});
  const chamberFillRefs = useRef<Partial<Record<NodeId, HTMLDivElement | null>>>({});
  const badgeRefs = useRef<Partial<Record<NodeId, HTMLSpanElement | null>>>({});
  const oscLineRef = useRef<SVGPolylineElement | null>(null);
  const oscAreaRef = useRef<SVGPolygonElement | null>(null);

  const nodes = useMemo(() => {
    if (scenario === 'aviation') return AVIATION_NODES;
    const out = { ...AVIATION_NODES };
    for (const [k, patch] of Object.entries(RADAR_OVERRIDES)) {
      out[k as NodeId] = { ...out[k as NodeId], ...patch };
    }
    return out;
  }, [scenario]);

  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;

  const pushToFeed = useCallback((nodeId: NodeId, bNo: number) => {
    seqRef.current += 1;
    const nextSeq = seqRef.current;
    const now = clockNow();
    setFeed(prev => {
      if (prev[0]?.nodeId === nodeId && prev[0]?.batchNo === bNo) {
        return [{ ...prev[0], clock: now }, ...prev.slice(1)];
      }
      return [{ seq: nextSeq, nodeId, batchNo: bNo, clock: now }, ...prev].slice(0, 14);
    });
  }, []);

  // 手动注入一股新数据水流（立刻从 ST-01 起跑！）
  const injectFreshWave = useCallback(() => {
    simTimeRef.current = 0;
    batchNoRef.current += 1;
    const nextB = batchNoRef.current;
    setBatchNo(nextB);
    firedInCycleRef.current = new Set();
    setRouteFlags({ fork: false, merge: false, jump: false });
    setEmergencyOpen(false);
    setPlaying(true);
  }, []);

  // 点击任意工位：立刻把水流定位到该节点即将触发计算的前 0.05s，感受水流撞击触发计算！
  const jumpToNode = useCallback((id: NodeId) => {
    const nd = nodesRef.current[id];
    simTimeRef.current = Math.max(0, nd.tComputeStart);
    firedInCycleRef.current.delete(id);
    setActiveNodeId(id);
    pushToFeed(id, batchNoRef.current);
  }, [pushToFeed]);

  // 核心 60fps 流体驱动循环：水流平滑充满管道 → 抵达节点触发充能计算 → 无缝泄入下一段管道！
  useEffect(() => {
    if (reduced) return;
    let rafId = 0;
    let lastTs = performance.now();

    const step = (nowTs: number) => {
      const dt = Math.min(0.05, (nowTs - lastTs) / 1000);
      lastTs = nowTs;

      if (playingRef.current && !emergencyOpenRef.current) {
        simTimeRef.current += dt * speedRef.current;
        if (simTimeRef.current >= CYCLE_SEC) {
          simTimeRef.current -= CYCLE_SEC;
          batchNoRef.current += 1;
          setBatchNo(batchNoRef.current);
          firedInCycleRef.current = new Set();
          setRouteFlags({ fork: false, merge: false, jump: false });
        }
      }

      const t = simTimeRef.current;
      const curNodes = nodesRef.current;

      // 1) 更新所有玻璃光导管的 60fps 连续液柱、光晕 Bloom 与三联微泡前沿
      let leadAuraPt: { x: number; y: number } | null = null;
      for (const key of ALL_EDGE_KEYS) {
        const spec = EDGE_SPECS[key];
        const baseEl = basePathRefs.current[key];
        const bloomEl = bloomPathRefs.current[key];
        const liqEl = liquidPathRefs.current[key];
        const coreEl = corePathRefs.current[key];
        const hydEl = hydratedPathRefs.current[key];
        const dropEl = dropletRefs.current[key];
        const t1El = trail1Refs.current[key];
        const t2El = trail2Refs.current[key];
        if (!baseEl || !liqEl) continue;

        let totalLen = pathLenCacheRef.current[key];
        if (!totalLen) {
          totalLen = baseEl.getTotalLength();
          pathLenCacheRef.current[key] = totalLen;
        }

        const disabled = key === 'e_6_tap_bypass' && !valveOpenRef.current;
        const dur = spec.tEnd - spec.tStart;
        const ribbonDur = dur * spec.ribbonRatio;
        const rawHead = (t - spec.tStart) / dur;
        const rawTail = (t - (spec.tStart + ribbonDur)) / dur;
        const headP = Math.max(0, Math.min(1, rawHead));
        const tailP = Math.max(0, Math.min(1, rawTail));
        const hasLiquid = !disabled && t >= spec.tStart && tailP < 0.995;

        if (hydEl) {
          hydEl.style.opacity = !disabled && t >= spec.tEnd ? '1' : '0';
        }

        if (hasLiquid) {
          const segLen = Math.max(2, (headP - tailP) * totalLen);
          const offset = -tailP * totalLen;
          liqEl.style.opacity = '1';
          liqEl.style.strokeDasharray = `${segLen} ${totalLen + 20}`;
          liqEl.style.strokeDashoffset = `${offset}`;
          if (bloomEl) {
            bloomEl.style.opacity = '0.52';
            bloomEl.style.strokeDasharray = `${segLen} ${totalLen + 20}`;
            bloomEl.style.strokeDashoffset = `${offset}`;
          }
          if (coreEl) {
            coreEl.style.opacity = '0.92';
            coreEl.style.strokeDasharray = `${Math.max(2, segLen * 0.65)} ${totalLen + 20}`;
            coreEl.style.strokeDashoffset = `${-(Math.max(tailP, headP - (headP - tailP) * 0.65)) * totalLen}`;
          }
          if (dropEl) {
            if (headP > 0.01 && headP < 0.99) {
              const pt = baseEl.getPointAtLength(headP * totalLen);
              dropEl.setAttribute('transform', `translate(${pt.x.toFixed(1)}, ${pt.y.toFixed(1)})`);
              dropEl.style.opacity = '1';
              if (spec.kind === 'main') leadAuraPt = { x: pt.x, y: pt.y };
            } else {
              dropEl.style.opacity = '0';
            }
          }
          if (t1El) {
            const p1 = headP - 0.055;
            if (p1 > tailP && p1 > 0.01 && p1 < 0.99) {
              const pt1 = baseEl.getPointAtLength(p1 * totalLen);
              t1El.setAttribute('cx', pt1.x.toFixed(1));
              t1El.setAttribute('cy', pt1.y.toFixed(1));
              t1El.style.opacity = '0.82';
            } else {
              t1El.style.opacity = '0';
            }
          }
          if (t2El) {
            const p2 = headP - 0.125;
            if (p2 > tailP && p2 > 0.01 && p2 < 0.99) {
              const pt2 = baseEl.getPointAtLength(p2 * totalLen);
              t2El.setAttribute('cx', pt2.x.toFixed(1));
              t2El.setAttribute('cy', pt2.y.toFixed(1));
              t2El.style.opacity = '0.55';
            } else {
              t2El.style.opacity = '0';
            }
          }
        } else {
          liqEl.style.opacity = '0';
          if (bloomEl) bloomEl.style.opacity = '0';
          if (coreEl) coreEl.style.opacity = '0';
          if (dropEl) dropEl.style.opacity = '0';
          if (t1El) t1El.style.opacity = '0';
          if (t2El) t2El.style.opacity = '0';
        }
      }

      // 2) 更新每个玻璃反应仓的流体注入充能光幕与进度条
      for (const nid of ALL_BOARD_NODES) {
        const nd = curNodes[nid];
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
          stEl.removeAttribute('data-computed');
          barEl.style.width = `${pct.toFixed(1)}%`;
          if (washEl) washEl.style.width = `${pct.toFixed(1)}%`;
          if (bdgEl) bdgEl.textContent = `⚡ 计算 ${Math.round(pct)}%`;
          leadAuraPt = { x: nd.xPct * 11.2, y: nd.yPct * 6.0 };
        } else if (isComputed) {
          stEl.removeAttribute('data-computing');
          stEl.setAttribute('data-computed', 'true');
          barEl.style.width = '100%';
          if (washEl) washEl.style.width = '0%';
          if (bdgEl) bdgEl.textContent = nid === 'tap' ? '✓ 已冷存' : '✓ 已输出';
        } else {
          stEl.removeAttribute('data-computing');
          stEl.removeAttribute('data-computed');
          barEl.style.width = '0%';
          if (washEl) washEl.style.width = '0%';
          if (bdgEl) bdgEl.textContent = '待水流注入';
        }

        if (!disabledTap && t >= nd.tComputeStart + 0.12 && !firedInCycleRef.current.has(nid)) {
          firedInCycleRef.current.add(nid);
          setActiveNodeId(nid);
          if (nid === 'n2') setRouteFlags(f => (f.fork ? f : { ...f, fork: true }));
          if (nid === 'n4a') setRouteFlags(f => (f.jump ? f : { ...f, jump: true }));
          if (nid === 'n5') setRouteFlags(f => (f.merge ? f : { ...f, merge: true }));
          if (nd.emitFeed) {
            pushToFeed(nid, batchNoRef.current);
          }
          if (nid === 'n8' && !emergencyAckedRef.current) {
            emergencyAckedRef.current = true;
            setEmergencyOpen(true);
          }
        }
      }

      // 实时地面追踪光晕跟随最前沿液柱或计算中的反应仓
      if (spotAuraRef.current) {
        if (leadAuraPt) {
          spotAuraRef.current.setAttribute('cx', leadAuraPt.x.toFixed(1));
          spotAuraRef.current.setAttribute('cy', leadAuraPt.y.toFixed(1));
          spotAuraRef.current.style.opacity = '1';
        } else {
          spotAuraRef.current.style.opacity = '0';
        }
      }

      // 3) 顶部 01 实时信号示波（折线 + 渐变通透面积）连续 60fps 流动
      if (oscLineRef.current) {
        const pts: string[] = [];
        for (let i = 0; i <= 28; i++) {
          const x = (i / 28) * 240;
          const phase = t * 2.4 + i * 0.45;
          const spike = Math.pow(Math.max(0, Math.sin(phase * 0.65)), 5) * 22;
          const y = 39 - Math.sin(phase) * 7 - spike;
          pts.push(`${x.toFixed(1)},${Math.max(8, Math.min(52, y)).toFixed(1)}`);
        }
        const lineStr = pts.join(' ');
        oscLineRef.current.setAttribute('points', lineStr);
        if (oscAreaRef.current) {
          oscAreaRef.current.setAttribute('points', `0,56 ${lineStr} 240,56`);
        }
      }

      rafId = window.requestAnimationFrame(step);
    };

    rafId = window.requestAnimationFrame(step);
    return () => window.cancelAnimationFrame(rafId);
  }, [reduced, pushToFeed]);

  const heatCells = useMemo(() => {
    const base = [0, 1, 2, 1, 3, 2, 1, 0, 1, 2, 4, 3, 2, 1, 1, 2, 0, 1, 2, 4, 3, 1, 0, 1];
    const shift = ALL_BOARD_NODES.indexOf(activeNodeId);
    return base.map((v, idx) => ((idx + shift) % 11 === 0 ? Math.min(4, v + 1) : v));
  }, [activeNodeId]);

  const fpCount = threshold <= 32 ? 1 : 0;
  const tpCount = threshold <= 41 ? 2 : 1;
  const activeNode = nodes[activeNodeId] ?? nodes.n1;

  return (
    <div className="rc-shell rh-grain" data-optics={optics} data-motion={reduced ? 'reduce' : undefined}>
      {/* 顶栏 */}
      <header className="rc-topbar">
        <div className="rc-brand">
          {chrome.back}
          {chrome.logo}
          <div className="rc-brand-tag">
            <b>AUTO · CONSOLE</b>
            <small>RHINE LAB OPTICS</small>
          </div>
        </div>
        <div className="rc-chrome-slot">{chrome.file}</div>

        <span className="rc-serial" data-emergency={emergencyOpen || undefined}>
          <i />
          {emergencyOpen ? 'EMERGENCY · FIRING' : `WAVE #${batchNo} · ${activeNode.no}`}
        </span>

        <div className="rc-seg" role="group" aria-label="演示管网">
          <button
            type="button"
            aria-pressed={scenario === 'aviation'}
            onClick={() => { setScenario('aviation'); emergencyAckedRef.current = true; injectFreshWave(); }}
          >
            航空风控台
          </button>
          <button
            type="button"
            aria-pressed={scenario === 'radar'}
            onClick={() => { setScenario('radar'); emergencyAckedRef.current = true; injectFreshWave(); }}
          >
            空域雷达台
          </button>
        </div>

        <div className="rc-seg" role="group" aria-label="光学材质模式">
          <button type="button" aria-pressed={optics === 'crystal'} onClick={() => setOptics('crystal')}>
            白昼晶体
          </button>
          <button type="button" aria-pressed={optics === 'darkroom'} onClick={() => setOptics('darkroom')}>
            暗室光导
          </button>
        </div>

        <div className="rc-top-spacer" />

        <div className="rc-transport">
          <button
            type="button"
            className={`rc-btn ${playing ? 'is-orange' : 'is-solid'}`}
            onClick={() => {
              setEmergencyOpen(false);
              setPlaying(p => !p);
            }}
          >
            {playing ? '❚❚ 暂停水流' : '▶ 继续水流'}
          </button>
          <button type="button" className="rc-btn" onClick={injectFreshWave} title="立刻从 01 注入一批全新数据水流">
            💧 注入新波次
          </button>
          <div className="rc-seg is-mono" role="group" aria-label="水流速度">
            {[0.6, 1, 1.8].map(s => (
              <button key={s} type="button" aria-pressed={speed === s} onClick={() => setSpeed(s)}>
                {s}x
              </button>
            ))}
          </div>
          <button
            type="button"
            className="rc-btn is-danger"
            onClick={() => {
              setEmergencyOpen(true);
              pushToFeed('n8', batchNoRef.current);
            }}
          >
            ▲ 紧急事态
          </button>
          {onExitDemo && (
            <button type="button" className="rc-btn" onClick={onExitDemo}>
              引擎视图
            </button>
          )}
        </div>
      </header>

      {/* 主操作台 */}
      <div className="rc-body">
        {/* 左侧：流式图谱洞察栏 */}
        <aside className="rc-stream" aria-label="左侧流式图谱推流">
          <header className="rc-stream-head">
            <strong>STREAMING CHARTS · 侧边图谱流</strong>
            <small>WAVE #{batchNo} · {feed.length} 帧</small>
          </header>

          <div className="rc-rail-strip" role="group" aria-label="工位快速定位">
            {RAIL_NODES.map(nid => {
              const nd = nodes[nid];
              return (
                <button
                  key={nid}
                  type="button"
                  className="rc-rail-btn"
                  data-active={activeNodeId === nid || undefined}
                  data-alert={nd.alert || undefined}
                  onClick={() => jumpToNode(nid)}
                >
                  <span>{nd.no}</span>
                  <small>{nd.shortName}</small>
                </button>
              );
            })}
          </div>

          <div className="rc-feed-list">
            {feed.map((item, idx) => {
              const nd = nodes[item.nodeId];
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
                    <span className="rc-feed-time">#{item.batchNo} {item.clock}</span>
                  </header>
                  <div className="rc-feed-body">
                    <p className="rc-feed-insight">{nd.insight}</p>
                    <ChartBody
                      node={nd}
                      scenario={scenario}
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
        </aside>

        {/* 右侧：顶部 4 联实时看板 + 60fps 连续流体二维多拓扑管网 */}
        <div className="rc-main">
          <section className="rc-kpis" aria-label="实时态势仪表看板">
            <div className="rc-kpi">
              <div className="rc-kpi-h">
                <span><i className="is-orange" />01 实时信号示波</span>
                <b className="is-orange">{scenario === 'aviation' ? '39.0 /s' : '142 ACFT'}</b>
              </div>
              <svg className="rc-osc-svg" viewBox="0 0 240 58" preserveAspectRatio="none">
                <defs>
                  <linearGradient id="rc-osc-grad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#ff7a1a" stopOpacity="0.32" />
                    <stop offset="100%" stopColor="#ff7a1a" stopOpacity="0.0" />
                  </linearGradient>
                </defs>
                <line x1="0" y1="20" x2="240" y2="20" stroke="currentColor" strokeOpacity="0.16" strokeDasharray="3 3" strokeWidth="1" />
                <line x1="0" y1="40" x2="240" y2="40" stroke="currentColor" strokeOpacity="0.16" strokeDasharray="3 3" strokeWidth="1" />
                <polygon ref={oscAreaRef} points="0,56 0,38 240,38 240,56" fill="url(#rc-osc-grad)" />
                <polyline ref={oscLineRef} points="0,38 240,38" fill="none" stroke="#ff7a1a" strokeWidth="2.1" />
                <line x1="0" y1="15" x2="240" y2="15" stroke="#d6402b" strokeWidth="1" strokeDasharray="2 2" />
              </svg>
              <div className="rc-kpi-foot">
                <span>HYDRO-FLOW · {playing ? `${speed}x LIVE` : 'PAUSED'}</span>
                <em>阈线 {threshold}m</em>
              </div>
            </div>

            <div className="rc-kpi">
              <div className="rc-kpi-h">
                <span><i className="is-red" />02 区域压力矩阵</span>
                <b className="is-danger">{tpCount} 告警</b>
              </div>
              <div className="rc-heat-grid">
                {heatCells.map((lv, i) => (
                  <div key={i} className="rc-heat-cell" data-lv={lv} />
                ))}
              </div>
              <div className="rc-kpi-foot">
                <span>24 SECTORS LIVE</span>
                <em>PVG / CAN 热点</em>
              </div>
            </div>

            <div className="rc-kpi">
              <div className="rc-kpi-h">
                <span><i className="is-lime" />03 门禁与召回率</span>
                <b>{tpCount}/2 TP</b>
              </div>
              <div className="rc-meters">
                <div className="rc-meter-row">
                  <label><span>Golden TP 召回</span><b>{tpCount === 2 ? '100%' : '50%'}</b></label>
                  <div className="rc-gauge-bar">
                    <span style={{ width: tpCount === 2 ? '100%' : '50%' }} />
                    <i style={{ left: '96%' }} />
                  </div>
                </div>
                <div className="rc-meter-row">
                  <label><span>误报抑制率</span><b>{fpCount === 0 ? '96%' : '78%'}</b></label>
                  <div className="rc-gauge-bar">
                    <span className="is-orange" style={{ width: fpCount === 0 ? '96%' : '78%' }} />
                    <i style={{ left: `${((threshold - 25) / 20) * 100}%` }} />
                  </div>
                </div>
              </div>
              <div className="rc-kpi-foot">
                <span>RELEASE GATE</span>
                <em>{tpCount === 2 ? 'PASS' : 'BLOCKED'}</em>
              </div>
            </div>

            <div className="rc-kpi">
              <div className="rc-kpi-h">
                <span><i />04 拓扑路由状态</span>
                <b>4 通道</b>
              </div>
              <div className="rc-topo-stats">
                <div className="rc-topo-pill" data-on={routeFlags.fork || undefined}>
                  <span>FORK</span>
                  <b>A+B</b>
                </div>
                <div className="rc-topo-pill" data-on={routeFlags.merge || undefined}>
                  <span>MERGE</span>
                  <b>R1</b>
                </div>
                <div className="rc-topo-pill" data-on={valveOpen ? 'emerald' : undefined}>
                  <span>TAP</span>
                  <b>{valveOpen ? 'OPEN' : 'OFF'}</b>
                </div>
                <div className="rc-topo-pill" data-on={routeFlags.jump ? 'danger' : undefined}>
                  <span>JUMP</span>
                  <b>{routeFlags.jump ? 'FIRED' : 'READY'}</b>
                </div>
              </div>
              <div className="rc-kpi-foot">
                <span>ACTIVE NODE</span>
                <em>{activeNode.no} {activeNode.shortName}</em>
              </div>
            </div>
          </section>

          {/* 全视野无遮挡：60fps 通透光学流体二维多拓扑管网 */}
          <section className="rc-floor" aria-label="二维流体多拓扑管网">
            {/* 莱茵生命极浅光学校准同心环 */}
            <svg className="rc-optics-ring" viewBox="0 0 660 660" aria-hidden="true">
              <g className="rc-optics-spin">
                <circle cx="330" cy="330" r="290" fill="none" stroke="currentColor" strokeOpacity="0.14" strokeWidth="1" strokeDasharray="6 10" />
                <circle cx="330" cy="330" r="220" fill="none" stroke="#ff7a1a" strokeOpacity="0.16" strokeWidth="1" strokeDasharray="2 14" />
              </g>
              <g className="rc-optics-spin-rev">
                <circle cx="330" cy="330" r="148" fill="none" stroke="currentColor" strokeOpacity="0.12" strokeWidth="1" strokeDasharray="18 22" />
              </g>
              <line x1="330" y1="16" x2="330" y2="644" stroke="currentColor" strokeOpacity="0.06" strokeWidth="1" />
              <line x1="16" y1="330" x2="644" y2="330" stroke="currentColor" strokeOpacity="0.06" strokeWidth="1" />
            </svg>

            <div className="rc-watermark">RHINE LAB · OPTICS</div>
            <div className="rc-ruler-top">
              <span>OPTICAL HYDRO-CIRCUIT // 玻璃光导流体 → 反应仓实时充能计算 → 侧边图谱流</span>
              <div className="rc-ruler-legend">
                <span className="rc-leg-item"><i />主干液流</span>
                <span className="rc-leg-item"><i className="is-skip" />低险快通 SKIP</span>
                <span className="rc-leg-item"><i className="is-tap" />旁路存证 TAP</span>
                <span className="rc-leg-item"><i className="is-jump" />高危直通 JUMP</span>
              </div>
            </div>

            <div className="rc-stage">
              <svg className="rc-pipes-svg" viewBox="0 0 1120 600" preserveAspectRatio="none">
                <defs>
                  <filter id="rc-bloom" x="-25%" y="-25%" width="150%" height="150%">
                    <feGaussianBlur stdDeviation="5.5" />
                  </filter>
                  <filter id="rc-aura-blur" x="-60%" y="-60%" width="220%" height="220%">
                    <feGaussianBlur stdDeviation="38" />
                  </filter>
                  <linearGradient id="rc-grad-orange" x1="0%" y1="0%" x2="100%" y2="0%">
                    <stop offset="0%" stopColor="#ff5500" />
                    <stop offset="55%" stopColor="#ff7a1a" />
                    <stop offset="100%" stopColor="#ffbe3b" />
                  </linearGradient>
                  <linearGradient id="rc-grad-red" x1="0%" y1="0%" x2="0%" y2="100%">
                    <stop offset="0%" stopColor="#ff7a1a" />
                    <stop offset="60%" stopColor="#f04832" />
                    <stop offset="100%" stopColor="#ff2e4c" />
                  </linearGradient>
                  <linearGradient id="rc-grad-emerald" x1="0%" y1="0%" x2="100%" y2="100%">
                    <stop offset="0%" stopColor="#059669" />
                    <stop offset="100%" stopColor="#c2f63a" />
                  </linearGradient>
                </defs>

                {/* 跟随流体前沿滑行的实时地面光晕 */}
                <circle
                  ref={spotAuraRef}
                  cx="134"
                  cy="102"
                  r="96"
                  fill="rgba(255, 122, 26, 0.22)"
                  filter="url(#rc-aura-blur)"
                  style={{ opacity: 0 }}
                />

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
                      ? '#f04832'
                      : edge.kind === 'bypass'
                        ? '#10b981'
                        : edge.kind === 'skip'
                          ? '#ff7a1a'
                          : '#ff7a1a';
                  return (
                    <g key={key}>
                      {/* 玻璃毛细导管外壁 + 透明腔体 */}
                      {edge.kind === 'main' && (
                        <>
                          <path d={edge.d} className="rc-pipe-outer" />
                          <path d={edge.d} className="rc-pipe-cavity" />
                        </>
                      )}
                      <path
                        ref={el => { basePathRefs.current[key] = el; }}
                        d={edge.d}
                        className={
                          edge.kind === 'main'
                            ? 'rc-pipe-guide'
                            : edge.kind === 'skip'
                              ? 'rc-pipe-skip'
                              : edge.kind === 'jump'
                                ? 'rc-pipe-jump'
                                : 'rc-pipe-bypass'
                        }
                      />
                      {/* 水流流过后的淡橙湿润余辉 */}
                      {edge.kind === 'main' && (
                        <path
                          ref={el => { hydratedPathRefs.current[key] = el; }}
                          d={edge.d}
                          className="rc-pipe-hydrated"
                          style={{ opacity: 0 }}
                        />
                      )}
                      {/* 高斯模糊体积光晕 */}
                      <path
                        ref={el => { bloomPathRefs.current[key] = el; }}
                        d={edge.d}
                        className={bloomCls}
                        filter="url(#rc-bloom)"
                      />
                      {/* 60fps 实时流动发光液柱 */}
                      <path
                        ref={el => { liquidPathRefs.current[key] = el; }}
                        d={edge.d}
                        className={liqCls}
                        style={{ opacity: 0 }}
                      />
                      {/* 液柱高光水芯 */}
                      {edge.kind === 'main' && (
                        <path
                          ref={el => { corePathRefs.current[key] = el; }}
                          d={edge.d}
                          className="rc-pipe-liquid-core"
                          style={{ opacity: 0 }}
                        />
                      )}
                      {/* 三联液滴微泡：高能光头 + 两颗尾随电离气泡 */}
                      <circle ref={el => { trail2Refs.current[key] = el; }} r="2.2" fill="#c2f63a" style={{ opacity: 0 }} />
                      <circle ref={el => { trail1Refs.current[key] = el; }} r="3.2" fill="#fff3d6" stroke={dropColor} strokeWidth="1" style={{ opacity: 0 }} />
                      <g ref={el => { dropletRefs.current[key] = el; }} style={{ opacity: 0 }}>
                        <circle r="9" fill={dropColor} opacity="0.28" />
                        <circle r="5.5" fill={dropColor} stroke="#fff7e0" strokeWidth="1.4" />
                        <circle r="2.2" fill="#c2f63a" />
                      </g>
                    </g>
                  );
                })}

                {/* 光学棱镜分支点 & 汇流点 */}
                <g transform="translate(524, 102)">
                  <rect x="-8" y="-8" width="16" height="16" fill="none" stroke="#ff7a1a" strokeWidth="1.2" className="rc-prism-spin" />
                  <circle r="4.5" fill="#141213" stroke="#c2f63a" strokeWidth="1.4" />
                </g>
                <text x="524" y="84" textAnchor="middle" className="rc-svg-label">FORK ⑂</text>

                <g transform="translate(1064, 224)">
                  <rect x="-8" y="-8" width="16" height="16" fill="none" stroke="#ff7a1a" strokeWidth="1.2" className="rc-prism-spin" />
                  <circle r="4.5" fill="#141213" stroke="#c2f63a" strokeWidth="1.4" />
                </g>
                <text x="1046" y="252" textAnchor="end" className="rc-svg-label">R1 MERGE ↴</text>

                <text x="206" y="258" textAnchor="start" className="rc-svg-label">⇣ SKIP 快通</text>
                <text x="1088" y="388" textAnchor="end" className="rc-svg-label is-jump">⇣ JUMP 急诊直通</text>
                <text x="414" y="402" textAnchor="end" className="rc-svg-label is-tap">BYPASS 旁路阀 ↳</text>
                <text x="64" y="422" textAnchor="start" className="rc-svg-label">↳ L2 折返弯管</text>
                <text x="588" y="305" textAnchor="middle" className="rc-svg-label">← RETURN 反向折返</text>
                <text x="580" y="502" textAnchor="middle" className="rc-svg-label">COMMIT 终裁 →</text>
              </svg>

              {/* 11 个通透晶体玻璃工位反应仓 */}
              {ALL_BOARD_NODES.map(nid => {
                const nd = nodes[nid];
                const tapDynamicVal = nid === 'tap' ? (valveOpen ? '21 行已存' : '阀已关闭') : nd.metricValue;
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
                      <div className="rc-st-metrics">
                        <span>{nd.metricLabel}</span>
                        <strong>{tapDynamicVal}</strong>
                      </div>
                      <div className="rc-st-foot">
                        <span>{nd.subText}</span>
                        <span ref={el => { badgeRefs.current[nid] = el; }} className="rc-st-badge">待水流注入</span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* 仅在紧急事态（EMERGENCY）时弹出主屏拦截处置卡 */}
            {emergencyOpen && (
              <div className="rc-emergency-backdrop" role="dialog" aria-modal="true" aria-label="紧急事态主屏拦截">
                <div className="rc-emergency-card">
                  <div className="rc-em-stripe" />
                  <header className="rc-em-head">
                    <span className="rc-em-badge">EMERGENCY · LEVEL 1</span>
                    <strong>
                      {scenario === 'aviation'
                        ? '紧急事态：MU9802 / CA1301 双通道确认越界（2/3 FIRING）'
                        : '紧急事态：CCA981 急降异常 + ZSPD 终端区高负荷确认'}
                    </strong>
                  </header>
                  <div className="rc-em-body">
                    <p className="rc-em-summary">
                      主干 2/3 窗口水流与右侧 <b>JUMP 急诊流</b> 汇聚确认越界；确认处置后，主水流将继续无阻滞循环运行，常规图谱持续流式推入左侧栏。
                    </p>
                    <ChartBody
                      node={nodes.n7}
                      scenario={scenario}
                      valveOpen={valveOpen}
                      onToggleValve={() => setValveOpen(v => !v)}
                      threshold={threshold}
                      onThresholdChange={setThreshold}
                    />
                    <ChartBody
                      node={nodes.n8}
                      scenario={scenario}
                      valveOpen={valveOpen}
                      onToggleValve={() => setValveOpen(v => !v)}
                      threshold={threshold}
                      onThresholdChange={setThreshold}
                    />
                    <div className="rc-em-actions">
                      <button
                        type="button"
                        className="rc-btn"
                        onClick={() => {
                          emergencyAckedRef.current = true;
                          setEmergencyOpen(false);
                        }}
                      >
                        收起至左侧流
                      </button>
                      <button
                        type="button"
                        className="rc-btn is-orange"
                        onClick={() => {
                          emergencyAckedRef.current = true;
                          setEmergencyOpen(false);
                          setPlaying(true);
                        }}
                      >
                        确认处置 · 恢复持续水流 →
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </section>
        </div>
      </div>

      <footer className="rc-statusbar">
        <span>RHINE LAB HYDRO-FLOW CONSOLE</span>
        <span>WAVE #{batchNo} · SPEED {speed}x</span>
        <span>FLOW → COMPUTE → EMIT STREAMING CHART</span>
        <b>POWERED BY RHINE LAB · AUTO</b>
      </footer>
    </div>
  );
}
