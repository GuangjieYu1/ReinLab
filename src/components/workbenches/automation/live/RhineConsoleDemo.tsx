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
}

/** 一次波前推进阶段：每个阶段从上一组节点沿着对应管道“一次性”行进到下一组节点，绝不 A→B 反复循环！ */
interface WaveStage {
  stageIdx: number;
  label: string;
  activeNodes: NodeId[];
  /** 本拍一次性行进的管道 key（每个粒子只走 0→1 一遍即抵达！） */
  transitEdges: EdgeKey[];
  /** 抵达后推入左侧流式图谱栏的节点 */
  pushFeedNode: NodeId;
  /** 仅真正紧急事态才触发主屏紧急弹窗 */
  triggersEmergency?: boolean;
}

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

// 1120 × 600 精密二维多拓扑管网坐标（分支 Fork + 聚合 Merge + 旁路 Bypass + 跳跃 Skip/Express Jump + 蛇形折返）
const EDGE_PATHS: Record<EdgeKey, { d: string; kind: 'main' | 'skip' | 'jump' | 'bypass' }> = {
  // Deck 1 主干：01 -> 02
  e_1_2: { d: 'M 134 102 L 380 102', kind: 'main' },
  // 02 分支 Fork：拆成上支路 A（延误）与下支路 B（收益）
  e_2_3a: { d: 'M 380 102 L 498 102 Q 524 102 524 76 L 524 72 Q 524 56 546 56 L 694 56', kind: 'main' },
  e_2_3b: { d: 'M 380 102 L 498 102 Q 524 102 524 128 L 524 156 Q 524 174 546 174 L 694 174', kind: 'main' },
  // 低险快通跳跃 Skip：02 直接垂直下跳到 07（跳过中间重算子）
  e_2_7_skip: { d: 'M 380 102 L 222 102 Q 198 102 198 128 L 198 486 Q 198 516 226 516 L 325 516', kind: 'skip' },
  // 并行双支路推进：03A -> 04A & 03B -> 04B
  e_3a_4a: { d: 'M 694 56 L 940 56', kind: 'main' },
  e_3b_4b: { d: 'M 694 174 L 940 174', kind: 'main' },
  // 右侧 U-Turn 汇流聚合 Merge：04A 与 04B 在右侧弯管汇合后右→左进入 05
  e_4a_5_merge: { d: 'M 940 56 L 1038 56 Q 1064 56 1064 82 L 1064 294 Q 1064 320 1038 320 L 795 320', kind: 'main' },
  e_4b_5_merge: { d: 'M 940 174 L 1038 174 Q 1064 174 1064 200 L 1064 294 Q 1064 320 1038 320 L 795 320', kind: 'main' },
  // 高危急诊跳跃 Express Jump：04A 探测极端偏离时沿最外侧急诊轨直跳 08！
  e_4a_8_jump: { d: 'M 940 56 L 1072 56 Q 1098 56 1098 84 L 1098 488 Q 1098 516 1070 516 L 850 516', kind: 'jump' },
  // Deck 2 反向折返：05 -> 06
  e_5_6: { d: 'M 795 320 L 426 320', kind: 'main' },
  // 06 旁路分流 Bypass：向下分流至冷存旁路库 TAP-01
  e_6_tap_bypass: { d: 'M 426 320 L 426 420 L 570 420', kind: 'bypass' },
  // 左侧 U-Turn 折返：06 绕左侧弯管向下进入 07
  e_6_7_turn: { d: 'M 426 320 L 78 320 Q 52 320 52 346 L 52 490 Q 52 516 78 516 L 325 516', kind: 'main' },
  // Deck 3 终段：07 -> 08
  e_7_8: { d: 'M 325 516 L 850 516', kind: 'main' },
};

const AVIATION_NODES: Record<NodeId, StationNode> = {
  n1: {
    id: 'n1', no: '01', title: '航班与收益源接入', shortName: '源流接入', kindTag: 'INGEST',
    xPct: 12, yPct: 17, metricLabel: '入站', metricValue: '39 行/拍', subText: '2 路源表 · 实时',
    chartKind: 'tree_split', chartTitle: '源数据实时分流树 (39条)',
    insight: '入站观测立刻按业务域拆树：延误流 35 条（3 条主力干线），收益流 4 条，PVG-SZX 干线流量显著抬头。',
  },
  n2: {
    id: 'n2', no: '02', title: '清洗对齐 & 分流闸', shortName: '清洗分流', kindTag: 'FORK',
    xPct: 34, yPct: 17, metricLabel: '留存', metricValue: '92.3%', subText: '拆双支路 + 快通',
    chartKind: 'waterfall', chartTitle: '清洗损耗瀑布 & 三路分发',
    insight: '拦截 3 条脏记录后分三路路由：延误流进上支路 A，收益流进下支路 B，正常心跳经左侧 SKIP 快通线直达仲裁。',
  },
  n3a: {
    id: 'n3a', no: '03A', title: '28日延误基线', shortName: '延误基线', kindTag: 'BRANCH A',
    xPct: 62, yPct: 9.5, metricLabel: 'P50 基线', metricValue: '14.0m', subText: 'P90 上界 26m',
    chartKind: 'band', chartTitle: '28日延误置信带 vs 实时突刺',
    insight: '阴影带为 28 日同期 P10–P90 包络；MU9802 (46m) 与 CA1301 (42m) 明显击穿历史 90 分位上界。',
  },
  n3b: {
    id: 'n3b', no: '03B', title: '航线收益基线', shortName: '收益基线', kindTag: 'BRANCH B',
    xPct: 62, yPct: 29, metricLabel: 'RASK 基线', metricValue: '0.46 元', subText: '并行支路 B',
    chartKind: 'yield_bar', chartTitle: '并行支路 B · 航线座公里收益对照',
    insight: '与延误支路并发运行：PEK-SHA 与 PVG-SZX 收益保持稳健，CAN-PEK 受备降影响出现 -9.2% 收益折损。',
  },
  n4a: {
    id: 'n4a', no: '04A', title: '延误偏离算子', shortName: '延误算子', kindTag: 'JUMP SRC',
    xPct: 84, yPct: 9.5, metricLabel: '峰值偏离', metricValue: '+32.0m', subText: '触发急诊直通跳线',
    chartKind: 'xray_hist', chartTitle: '数值变形链 + 偏离频谱分布',
    insight: 'MU9802 (46m−14m=+32m) 越界且接近极值，系统同步沿最外侧红虚线 JUMP 轨向出口发送高危预通告！',
    alert: true,
  },
  n4b: {
    id: 'n4b', no: '04B', title: 'RASK 偏离算子', shortName: '收益算子', kindTag: 'BRANCH B',
    xPct: 84, yPct: 29, metricLabel: '最大折损', metricValue: '-9.2%', subText: '汇入 R1 弯管',
    chartKind: 'yield_bar', chartTitle: '收益偏离评分与汇流准备',
    insight: '收益侧未触及硬红线，但作为上下文权重随 R1 右侧弯管与延误支路重新汇流聚合。',
  },
  n5: {
    id: 'n5', no: '05', title: '双路汇流归因聚合', shortName: '汇流归因', kindTag: 'MERGE',
    xPct: 71, yPct: 53.5, metricLabel: '主因收敛', metricValue: '78% 集中', subText: 'A+B 汇流 · 右→左',
    chartKind: 'attr_tree', chartTitle: '延误+收益双路根因归因树',
    insight: '双支路在 R1 弯管合流后建树归因：52% 源于 PVG 华东流控，26% 源于 CAN 雷雨备降，绝非孤立偶发。',
  },
  n6: {
    id: 'n6', no: '06', title: '信息防丢哨兵阀', shortName: '哨兵旁路', kindTag: 'BYPASS',
    xPct: 38, yPct: 53.5, metricLabel: '列裁剪', metricValue: '丢 21/35', subText: '向下分流旁路库',
    chartKind: 'sentinel_valve', chartTitle: '聚合口列丢失审计 & 旁路开关',
    insight: '聚合口裁剪了明细列 gate_change_reason（丢 60%）；点击下方开关即可把明细沿绿色旁路支管实时导入 TAP-01。',
    alert: true,
  },
  tap: {
    id: 'tap', no: 'TAP', title: '旁路冷存库', shortName: '旁路冷存', kindTag: 'VAULT',
    xPct: 51, yPct: 70, metricLabel: '旁路存证', metricValue: '待开启', subText: '零侵入原始快照',
    chartKind: 'sentinel_valve', chartTitle: 'TAP-01 旁路存证冷库状态',
    insight: '旁路支管与主干完全解耦，即便开启全量明细存档也不增加主链路延迟。',
    isTapVault: true,
  },
  n7: {
    id: 'n7', no: '07', title: '2/3 滑动窗口仲裁', shortName: '窗口仲裁', kindTag: 'FSM',
    xPct: 29, yPct: 86, metricLabel: '消峰拦截', metricValue: '拦 1 误报', subText: '接主干 + SKIP 快通',
    chartKind: 'fsm_votes', chartTitle: '2/3 滑窗状态机投票矩阵',
    insight: 'CZ3109 单拍毛刺被静默消峰；MU9802 与 CA1301 连续两拍命中阈值，正式满足 FIRING 升级条件。',
  },
  n8: {
    id: 'n8', no: '08', title: '站内紧急风控出口', shortName: '紧急出口', kindTag: 'ALERT',
    xPct: 76, yPct: 86, metricLabel: '紧急触发', metricValue: '2 条红灯', subText: '主干 + JUMP 汇聚',
    chartKind: 'knob_alert', chartTitle: '紧急事态处置 & 阈值门禁试算',
    insight: '主干仲裁与右侧 JUMP 急诊线在此汇合确认：触发主屏紧急事态拦截，支持在线调参并校验 Golden TP 零漏报。',
    alert: true,
  },
};

const RADAR_OVERRIDES: Partial<Record<NodeId, Partial<StationNode>>> = {
  n1: { title: 'ADS-B 空域雷达接入', shortName: '雷达接入', metricValue: '142 架次', chartTitle: '空域目标扇区分流树 (142架)' },
  n2: { title: '航迹去噪 & 扇区分流', shortName: '航迹分流', metricValue: '96.5%', chartTitle: '信号去噪瀑布 & 三路分发' },
  n3a: { title: '垂直剖面基线对齐', shortName: '剖面基线', metricValue: '-9.5 m/s', chartTitle: '24h 垂直速度包络 vs 急降落点' },
  n3b: { title: '走廊密度基线对齐', shortName: '密度基线', metricValue: '84% 负荷', chartTitle: '并行支路 B · 扇区密度对照' },
  n4a: { title: '急降率偏离算子', shortName: '急降算子', metricValue: '-14.8 m/s', chartTitle: '下降率变形链 + 急降频谱' },
  n4b: { title: '终端盘旋密度算子', shortName: '盘旋算子', metricValue: '+18% 拥挤', chartTitle: '终端区负荷偏离评分' },
  n5: { title: '空域态势汇流归因', shortName: '态势归因', metricValue: '64% ZSPD', chartTitle: '空域异常双路归因树' },
  n6: { title: '应答机编码哨兵阀', shortName: '编码哨兵', metricValue: '丢 squawk', chartTitle: '应答机字段丢失 & 旁路开关' },
  n7: { title: '多帧航迹抗抖仲裁', shortName: '航迹仲裁', metricValue: '滤 1 抖动', chartTitle: '多帧连续性投票矩阵' },
  n8: { title: '空域紧急态势出口', shortName: '紧急态势', metricValue: '2 条红灯', chartTitle: '空域紧急态势 & 灵敏度旋钮' },
};

// 8 拍真实单次推进波前（每拍走 1 次，包含分支并发、聚合汇流、快通跳跃、旁路分流与急诊直通）
const WAVE_STAGES: WaveStage[] = [
  { stageIdx: 0, label: '01 源流接入', activeNodes: ['n1'], transitEdges: [], pushFeedNode: 'n1' },
  { stageIdx: 1, label: '02 清洗与三路分流', activeNodes: ['n2'], transitEdges: ['e_1_2'], pushFeedNode: 'n2' },
  {
    stageIdx: 2,
    label: '03A/03B 双支路并发 + SKIP 快通',
    activeNodes: ['n3a', 'n3b'],
    transitEdges: ['e_2_3a', 'e_2_3b', 'e_2_7_skip'],
    pushFeedNode: 'n3a',
  },
  {
    stageIdx: 3,
    label: '04A/04B 双算子并发（高危触发 JUMP）',
    activeNodes: ['n4a', 'n4b'],
    transitEdges: ['e_3a_4a', 'e_3b_4b'],
    pushFeedNode: 'n4a',
  },
  {
    stageIdx: 4,
    label: '05 右弯管 R1 双路汇流聚合 + 急诊 JUMP 直通',
    activeNodes: ['n5'],
    transitEdges: ['e_4a_5_merge', 'e_4b_5_merge', 'e_4a_8_jump'],
    pushFeedNode: 'n5',
  },
  {
    stageIdx: 5,
    label: '06 哨兵检测 + 旁路分流 TAP-01',
    activeNodes: ['n6', 'tap'],
    transitEdges: ['e_5_6', 'e_6_tap_bypass'],
    pushFeedNode: 'n6',
  },
  {
    stageIdx: 6,
    label: '07 左弯管 L2 折返 → 2/3 窗口仲裁',
    activeNodes: ['n7'],
    transitEdges: ['e_6_7_turn'],
    pushFeedNode: 'n7',
  },
  {
    stageIdx: 7,
    label: '08 紧急风控出口 · 2/3 FIRING',
    activeNodes: ['n8'],
    transitEdges: ['e_7_8'],
    pushFeedNode: 'n8',
    triggersEmergency: true,
  },
];

interface FeedItem {
  seq: number;
  nodeId: NodeId;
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
          <path d="M 160 22 L 160 40 M 84 40 L 244 40 M 84 40 L 84 52 M 244 40 L 244 52" stroke="#141213" strokeWidth="1.3" fill="none" />
          <path d="M 84 74 L 84 86 M 36 86 L 146 86 M 36 86 L 36 96 M 91 86 L 91 96 M 146 86 L 146 96" stroke="#6b6865" strokeWidth="1.1" fill="none" />
          <path d="M 244 74 L 244 86 M 212 86 L 278 86 M 212 86 L 212 96 M 278 86 L 278 96" stroke="#6b6865" strokeWidth="1.1" fill="none" />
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
      { label: '入站 39', val: '39', y: 14, h: 72, fill: '#141213' },
      { label: '去重 -2', val: '-2', y: 14, h: 12, fill: '#ff7a1a' },
      { label: '缺键 -1', val: '-1', y: 26, h: 8, fill: '#d6402b' },
      { label: '输出 36', val: '36', y: 22, h: 64, fill: '#141213', accent: true },
    ];
    return (
      <div className="rc-chart-box">
        <svg className="rc-chart-svg" viewBox="0 0 320 104">
          <line x1="10" y1="86" x2="310" y2="86" stroke="#141213" strokeWidth="1" />
          {bars.map((b, i) => {
            const x = 22 + i * 74;
            return (
              <g key={b.label}>
                <rect x={x} y={b.y} width="48" height={b.h} fill={b.fill} stroke="#141213" strokeWidth="1" />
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
            <line key={y} x1="28" y1={y} x2="308" y2={y} stroke="#c9c6c0" strokeDasharray="2 3" strokeWidth="1" />
          ))}
          <polygon
            points="28,50 78,44 128,48 178,40 228,45 278,42 306,44 306,82 278,80 228,84 178,80 128,83 78,81 28,84"
            fill="rgba(20, 18, 19, 0.11)"
          />
          <polyline points="28,68 78,64 128,66 178,61 228,65 278,63 306,64" fill="none" stroke="#141213" strokeWidth="1.4" strokeDasharray="4 3" />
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
                <rect x="74" y={y + 2} width="180" height="14" fill="#e6e4df" stroke="#c9c6c0" />
                <rect x="74" y={y + 2} width={it.w * 1.8} height="14" fill={it.bad ? '#ff7a1a' : '#141213'} />
                <text x="262" y={y + 13} className="rc-tree-txt" fill={it.bad ? '#d6402b' : '#141213'}>{it.v}</text>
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
          <line x1="10" y1="62" x2="310" y2="62" stroke="#141213" strokeWidth="1" />
          {bins.map((v, i) => {
            const h = v * 5;
            return (
              <rect
                key={i}
                x={18 + i * 32}
                y={62 - h}
                width="24"
                height={h}
                fill={i >= 6 ? '#d6402b' : i >= 4 ? '#ff7a1a' : '#141213'}
                stroke="#141213"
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
          <path d="M 160 22 L 160 38 M 56 38 L 264 38 M 56 38 L 56 52 M 160 38 L 160 52 M 264 38 L 264 52" stroke="#141213" strokeWidth="1.3" fill="none" />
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
            <rect x="4" y="5" width="124" height="46" fill="#141213" />
            <text x="12" y="22" className="rc-tree-txt is-inv">保留聚合列 · 40%</text>
            <text x="12" y="38" className="rc-tree-sub" fill="#c2f63a">route / delay / p90</text>
            <rect x="132" y="5" width="184" height="46" fill={valveOpen ? '#d1fae5' : '#ffeadb'} stroke={valveOpen ? '#059669' : '#ff7a1a'} strokeWidth="1.4" />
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
  const [stageIdx, setStageIdx] = useState<number>(0);
  /** 严格单次行进相位：'transit'（950ms 粒子从 A→B 只走一遍）→ 'dwell'（到达点亮并推入左侧流式图谱） */
  const [phase, setPhase] = useState<'transit' | 'dwell'>('dwell');
  const [transitKey, setTransitKey] = useState<number>(1);
  const [playing, setPlaying] = useState<boolean>(true);
  const [valveOpen, setValveOpen] = useState<boolean>(true);
  const [threshold, setThreshold] = useState<number>(35);
  const [emergencyOpen, setEmergencyOpen] = useState<boolean>(false);
  const [feed, setFeed] = useState<FeedItem[]>(() => [{ seq: 1, nodeId: 'n1', clock: clockNow() }]);
  const seqRef = useRef<number>(1);
  const stageIdxRef = useRef<number>(0);
  const transitTimerRef = useRef<number | null>(null);
  stageIdxRef.current = stageIdx;

  useEffect(() => () => {
    if (transitTimerRef.current !== null) window.clearTimeout(transitTimerRef.current);
  }, []);

  const nodes = useMemo(() => {
    if (scenario === 'aviation') return AVIATION_NODES;
    const out = { ...AVIATION_NODES };
    for (const [k, patch] of Object.entries(RADAR_OVERRIDES)) {
      out[k as NodeId] = { ...out[k as NodeId], ...patch };
    }
    return out;
  }, [scenario]);

  const stage = WAVE_STAGES[stageIdx] ?? WAVE_STAGES[0];

  const pushToFeed = useCallback((nodeId: NodeId) => {
    seqRef.current += 1;
    const nextSeq = seqRef.current;
    const now = clockNow();
    setFeed(prev => {
      if (prev[0]?.nodeId === nodeId) {
        return [{ ...prev[0], clock: now }, ...prev.slice(1)];
      }
      return [{ seq: nextSeq, nodeId, clock: now }, ...prev].slice(0, 12);
    });
  }, []);

  // 推进到指定 stage：先一次性走管（transit 950ms，只走 1 遍！），抵达后再点亮节点并推入左侧图谱流
  const advanceTo = useCallback((nextIdx: number, allowEmergency: boolean) => {
    if (transitTimerRef.current !== null) {
      window.clearTimeout(transitTimerRef.current);
      transitTimerRef.current = null;
    }
    const target = WAVE_STAGES[nextIdx] ?? WAVE_STAGES[0];
    setStageIdx(nextIdx);
    if (target.transitEdges.length > 0 && !reduced) {
      setPhase('transit');
      setTransitKey(k => k + 1);
      transitTimerRef.current = window.setTimeout(() => {
        transitTimerRef.current = null;
        setPhase('dwell');
        pushToFeed(target.pushFeedNode);
        if (allowEmergency && target.triggersEmergency) {
          setEmergencyOpen(true);
          setPlaying(false);
        }
      }, 940);
    } else {
      setPhase('dwell');
      pushToFeed(target.pushFeedNode);
      if (allowEmergency && target.triggersEmergency) {
        setEmergencyOpen(true);
        setPlaying(false);
      }
    }
  }, [pushToFeed, reduced]);

  // 自动循环播放（每 3.0s 推进 1 拍；紧急弹窗弹出时自动暂停等待处置）
  useEffect(() => {
    if (!playing || emergencyOpen) return;
    const timer = window.setInterval(() => {
      const next = (stageIdxRef.current + 1) % WAVE_STAGES.length;
      advanceTo(next, true);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [playing, emergencyOpen, advanceTo]);

  // 点击任意工位：立即跳至对应阶段，并把该节点的专属图谱推到左侧流顶部（不弹主屏，除非点到 ST-08 紧急触发）
  const focusNode = (id: NodeId) => {
    setPlaying(false);
    const matchedStage = WAVE_STAGES.findIndex(s => s.activeNodes.includes(id));
    if (matchedStage >= 0) setStageIdx(matchedStage);
    setPhase('dwell');
    pushToFeed(id);
  };

  // 计算哪些边已经点亮（所有历史拍的 transitEdges）
  const litEdges = useMemo(() => {
    const set = new Set<EdgeKey>();
    for (let i = 0; i <= stageIdx; i++) {
      for (const e of WAVE_STAGES[i].transitEdges) {
        if (e === 'e_6_tap_bypass' && !valveOpen) continue;
        set.add(e);
      }
    }
    return set;
  }, [stageIdx, valveOpen]);

  // 当前正在“单次行进”的边（仅在 phase === 'transit' 存在 950ms，绝对只走一遍！）
  const activeTransitEdges = useMemo(() => {
    if (phase !== 'transit') return [] as EdgeKey[];
    return stage.transitEdges.filter(e => !(e === 'e_6_tap_bypass' && !valveOpen));
  }, [phase, stage.transitEdges, valveOpen]);

  const oscPoints = useMemo(() => {
    const arr = [42, 36, 44, 38, 32, 26, 35, 42, 20, 14, 30, 36, 24, 16, 32, 40, 28, 22, 34, 38];
    return arr.map((_, i) => `${(i / (arr.length - 1)) * 240},${arr[(i + stageIdx) % arr.length]}`).join(' ');
  }, [stageIdx]);

  const heatCells = useMemo(() => {
    const base = [0, 1, 2, 1, 3, 2, 1, 0, 1, 2, 4, 3, 2, 1, 1, 2, 0, 1, 2, 4, 3, 1, 0, 1];
    return base.map((v, idx) => ((idx + stageIdx) % 11 === 0 ? Math.min(4, v + 1) : v));
  }, [stageIdx]);

  const fpCount = threshold <= 32 ? 1 : 0;
  const tpCount = threshold <= 41 ? 2 : 1;
  const orderedStationList: NodeId[] = ['n1', 'n2', 'n3a', 'n3b', 'n4a', 'n4b', 'n5', 'n6', 'n7', 'n8'];
  const allBoardNodes: NodeId[] = ['n1', 'n2', 'n3a', 'n3b', 'n4a', 'n4b', 'n5', 'n6', 'tap', 'n7', 'n8'];

  return (
    <div className="rc-shell rh-grain" data-motion={reduced ? 'reduce' : undefined}>
      {/* 顶栏 */}
      <header className="rc-topbar">
        <div className="rc-brand">
          {chrome.back}
          {chrome.logo}
          <div className="rc-brand-tag">
            <b>AUTO · CONSOLE</b>
            <small>RHINE LAB TELEMETRY</small>
          </div>
        </div>
        <div className="rc-chrome-slot">{chrome.file}</div>

        <span className="rc-serial" data-emergency={emergencyOpen || undefined}>
          <i />
          {emergencyOpen ? 'EMERGENCY · FIRING' : `STAGE 0${stageIdx + 1}/08`}
        </span>

        <div className="rc-scenario-seg" role="group" aria-label="演示管网">
          <button
            type="button"
            aria-pressed={scenario === 'aviation'}
            onClick={() => { setScenario('aviation'); setEmergencyOpen(false); advanceTo(0, false); }}
          >
            航空运行风控台
          </button>
          <button
            type="button"
            aria-pressed={scenario === 'radar'}
            onClick={() => { setScenario('radar'); setEmergencyOpen(false); advanceTo(0, false); }}
          >
            ADS-B 空域雷达台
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
            {playing ? '❚❚ 暂停流转' : '▶ 启动流转'}
          </button>
          <button
            type="button"
            className="rc-btn"
            onClick={() => {
              setPlaying(false);
              setEmergencyOpen(false);
              advanceTo((stageIdx - 1 + WAVE_STAGES.length) % WAVE_STAGES.length, false);
            }}
          >
            ← 上一步
          </button>
          <button
            type="button"
            className="rc-btn"
            onClick={() => {
              setPlaying(false);
              setEmergencyOpen(false);
              advanceTo((stageIdx + 1) % WAVE_STAGES.length, true);
            }}
          >
            下一步 →
          </button>
          <button
            type="button"
            className="rc-btn is-danger"
            onClick={() => {
              setPlaying(false);
              setStageIdx(7);
              setPhase('dwell');
              pushToFeed('n8');
              setEmergencyOpen(true);
            }}
            title="立即触发主屏紧急事态拦截弹窗"
          >
            ▲ 模拟紧急事态
          </button>
          {onExitDemo && (
            <button type="button" className="rc-btn" onClick={onExitDemo}>
              切回真实引擎
            </button>
          )}
        </div>
      </header>

      {/* 主操作台：左侧流式图谱抽屉 + 右侧(看板 + 无遮挡二维多拓扑管网) */}
      <div className="rc-body">
        {/* 左侧：流式图谱洞察栏（常规节点顺次推入，绝不遮挡主画布） */}
        <aside className="rc-stream" aria-label="左侧流式图谱推流">
          <header className="rc-stream-head">
            <strong>STREAMING CHARTS · 侧边图谱流</strong>
            <small>{feed.length} 帧已记录</small>
          </header>

          <div className="rc-rail-strip" role="group" aria-label="工位快速定位">
            {orderedStationList.map(nid => {
              const nd = nodes[nid];
              const isActive = stage.activeNodes.includes(nid);
              return (
                <button
                  key={nid}
                  type="button"
                  className="rc-rail-btn"
                  data-active={isActive || undefined}
                  data-alert={nd.alert || undefined}
                  onClick={() => focusNode(nid)}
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
                  <header className="rc-feed-head" onClick={() => focusNode(item.nodeId)}>
                    <span className="rc-feed-tag">{nd.no} · {nd.kindTag}</span>
                    <strong>{nd.chartTitle}</strong>
                    <span className="rc-feed-time">{item.clock}</span>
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

        {/* 右侧：顶部 4 联实时看板 + 无遮挡二维多路径蛇形管网 */}
        <div className="rc-main">
          <section className="rc-kpis" aria-label="实时态势仪表看板">
            <div className="rc-kpi">
              <div className="rc-kpi-h">
                <span><i className="is-orange" />01 实时信号示波</span>
                <b className="is-orange">{scenario === 'aviation' ? '39.0 /s' : '142 ACFT'}</b>
              </div>
              <svg className="rc-osc-svg" viewBox="0 0 240 58" preserveAspectRatio="none">
                <line x1="0" y1="20" x2="240" y2="20" stroke="#c9c6c0" strokeDasharray="3 3" strokeWidth="1" />
                <line x1="0" y1="40" x2="240" y2="40" stroke="#c9c6c0" strokeDasharray="3 3" strokeWidth="1" />
                <polyline points={oscPoints} fill="none" stroke="#ff7a1a" strokeWidth="2" />
                <line x1="0" y1="15" x2="240" y2="15" stroke="#d6402b" strokeWidth="1" strokeDasharray="2 2" />
              </svg>
              <div className="rc-kpi-foot">
                <span>WAVEFRONT {phase === 'transit' ? 'IN-TRANSIT' : 'LOCKED'}</span>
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
                <div className="rc-topo-pill" data-on={stageIdx >= 2 || undefined}>
                  <span>FORK</span>
                  <b>A+B</b>
                </div>
                <div className="rc-topo-pill" data-on={stageIdx >= 4 || undefined}>
                  <span>MERGE</span>
                  <b>R1</b>
                </div>
                <div className="rc-topo-pill" data-on={valveOpen ? 'emerald' : undefined}>
                  <span>TAP</span>
                  <b>{valveOpen ? 'OPEN' : 'OFF'}</b>
                </div>
                <div className="rc-topo-pill" data-on={stageIdx >= 4 ? 'danger' : undefined}>
                  <span>JUMP</span>
                  <b>{stageIdx >= 4 ? 'FIRED' : 'READY'}</b>
                </div>
              </div>
              <div className="rc-kpi-foot">
                <span>SERPENTINE + MULTI-PATH</span>
                <em>{stage.label.slice(0, 12)}</em>
              </div>
            </div>
          </section>

          {/* 全视野无遮挡：二维分支/聚合/旁路/跳跃蛇形管网 */}
          <section className="rc-floor" aria-label="二维多拓扑蛇形管网">
            <div className="rc-watermark">RHINE LAB · CIRCUIT</div>
            <div className="rc-ruler-top">
              <span>MULTI-PATH 2D CIRCUIT // FORK (A/B) → MERGE (R1) → BYPASS (TAP) → TURN (L2) → COMMIT</span>
              <div className="rc-ruler-legend">
                <span className="rc-leg-item"><i />主干流</span>
                <span className="rc-leg-item"><i className="is-skip" />低险快通 SKIP</span>
                <span className="rc-leg-item"><i className="is-tap" />旁路存证 TAP</span>
                <span className="rc-leg-item"><i className="is-jump" />高危直通 JUMP</span>
              </div>
            </div>

            <div className="rc-stage">
              <svg className="rc-pipes-svg" viewBox="0 0 1120 600" preserveAspectRatio="none">
                {/* 底层管道外壳与基线 */}
                {(Object.entries(EDGE_PATHS) as [EdgeKey, { d: string; kind: string }][]).map(([key, edge]) => {
                  const isLit = litEdges.has(key);
                  if (edge.kind === 'main') {
                    return (
                      <g key={key}>
                        <path d={edge.d} className="rc-pipe-casing" />
                        <path d={edge.d} className={isLit ? 'rc-pipe-lit' : 'rc-pipe-core'} />
                      </g>
                    );
                  }
                  if (edge.kind === 'skip') {
                    return <path key={key} d={edge.d} className={`rc-pipe-skip ${isLit ? 'is-active' : ''}`} />;
                  }
                  if (edge.kind === 'jump') {
                    return <path key={key} d={edge.d} className={`rc-pipe-jump ${isLit ? 'is-active' : ''}`} />;
                  }
                  return <path key={key} d={edge.d} className={`rc-pipe-bypass ${valveOpen ? 'is-open' : ''}`} />;
                })}

                {/* 单次行进信号粒子（repeatCount="1"！每拍从起点到终点只走一遍，绝不反复循环！） */}
                {!reduced && activeTransitEdges.map(key => {
                  const edge = EDGE_PATHS[key];
                  const fill =
                    edge.kind === 'jump'
                      ? '#d6402b'
                      : edge.kind === 'bypass'
                        ? '#059669'
                        : edge.kind === 'skip'
                          ? '#141213'
                          : '#ff7a1a';
                  return (
                    <g key={`pkt-${transitKey}-${key}`}>
                      <circle r="6.5" fill={fill} stroke="#141213" strokeWidth="1.5">
                        <animateMotion dur="0.92s" repeatCount="1" fill="freeze" path={edge.d} />
                      </circle>
                      <circle r="2.6" fill="#c2f63a">
                        <animateMotion dur="0.92s" repeatCount="1" fill="freeze" path={edge.d} />
                      </circle>
                    </g>
                  );
                })}

                {/* 分支点 & 汇流点物理节点栓 */}
                <rect x="518" y="96" width="12" height="12" fill="#141213" stroke="#ff7a1a" strokeWidth="1.5" />
                <text x="524" y="88" textAnchor="middle" className="rc-svg-label">FORK ⑂</text>

                <rect x="1058" y="218" width="12" height="12" fill="#141213" stroke="#ff7a1a" strokeWidth="1.5" />
                <text x="1048" y="252" textAnchor="end" className="rc-svg-label">R1 MERGE ↴</text>

                <text x="206" y="258" textAnchor="start" className="rc-svg-label">⇣ SKIP 快通</text>
                <text x="1088" y="388" textAnchor="end" className="rc-svg-label is-jump">⇣ JUMP 急诊直通</text>
                <text x="414" y="402" textAnchor="end" className="rc-svg-label is-tap">BYPASS 旁路阀 ↳</text>
                <text x="64" y="422" textAnchor="start" className="rc-svg-label">↳ L2 折返弯管</text>
                <text x="588" y="308" textAnchor="middle" className="rc-svg-label">← RETURN 反向折返</text>
                <text x="580" y="504" textAnchor="middle" className="rc-svg-label">COMMIT 终裁 →</text>
              </svg>

              {/* 11 个二维空间工位（含双支路 + 旁路冷存库） */}
              {allBoardNodes.map(nid => {
                const nd = nodes[nid];
                const isActive = stage.activeNodes.includes(nid) && phase === 'dwell';
                const tapDynamicVal = nid === 'tap' ? (valveOpen ? '21 行已存' : '阀已关闭') : nd.metricValue;
                return (
                  <div
                    key={nid}
                    className="rc-station"
                    style={{ left: `${nd.xPct}%`, top: `${nd.yPct}%` }}
                    data-active={isActive || undefined}
                    data-alert={nd.alert || undefined}
                    data-tap-vault={nd.isTapVault || undefined}
                    data-open={nd.isTapVault && valveOpen || undefined}
                    onClick={() => focusNode(nid)}
                  >
                    {isActive && <span className="rc-aperture-ring" aria-hidden="true" />}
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
                      <span className="rc-st-badge">{isActive ? '● 推图至左栏' : '点看图谱'}</span>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* 仅在紧急事态（EMERGENCY）时弹出主屏拦截处置卡！ */}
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
                      主干 2/3 滑动窗口仲裁与右侧 <b>JUMP 急诊跳线</b> 同时汇聚告警：常规节点的分析图谱已自动归入左侧流式栏，仅此类需要人工介入的红色紧急事态才会拦截主屏。你可直接在此试调阈值或确认放行。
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
                          setEmergencyOpen(false);
                        }}
                      >
                        收起至左侧图谱流
                      </button>
                      <button
                        type="button"
                        className="rc-btn is-orange"
                        onClick={() => {
                          setEmergencyOpen(false);
                          advanceTo(0, false);
                          setPlaying(true);
                        }}
                      >
                        确认处置并开始下一轮巡航 →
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
        <span>RHINE LAB OPERATIONS CONSOLE v2</span>
        <span>TOPOLOGY: FORK · MERGE · BYPASS · SKIP · JUMP</span>
        <span>STREAM: LEFT FEED (NON-BLOCKING) · EMERGENCY ONLY ON MAIN STAGE</span>
        <b>POWERED BY RHINE LAB · AUTO</b>
      </footer>
    </div>
  );
}
