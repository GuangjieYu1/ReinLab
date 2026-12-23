import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BenchChrome } from '../../WorkbenchStudio';
import {
  SCENARIOS,
  type EdgeKey,
  type NodeId,
  type OpticsSkin,
  type ScenarioId,
  type StationNode,
} from './consoleScenarios';
import {
  AtcRadarCenterpiece,
  DomainBottomCockpit,
  SentimentNetCenterpiece,
} from './DomainCenterpieces';
import './rhine-console.css';

interface RhineConsoleDemoProps {
  chrome: BenchChrome;
  reduced: boolean;
  onExitDemo?: () => void;
}

interface EdgeSpec {
  d: string;
  kind: 'main' | 'skip' | 'jump' | 'bypass';
  tStart: number;
  tEnd: number;
  ribbonRatio: number;
}

const CYCLE_SEC = 11.4;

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

const ALL_EDGE_KEYS = Object.keys(EDGE_SPECS) as EdgeKey[];
const ALL_BOARD_NODES: NodeId[] = ['n1', 'n2', 'n3a', 'n3b', 'n4a', 'n4b', 'n5', 'n6', 'tap', 'n7', 'n8'];

// 26 颗斐波那契 3D 球面顶点（供航空风控的莱茵浑仪 / 550W MOSS 3D 球核使用）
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
const SPHERE_EDGES: [number, number][] = [];
for (let i = 0; i < SPHERE_PTS.length; i++) {
  for (let j = i + 1; j < SPHERE_PTS.length; j++) {
    if (Math.hypot(SPHERE_PTS[i].x - SPHERE_PTS[j].x, SPHERE_PTS[i].y - SPHERE_PTS[j].y, SPHERE_PTS[i].z - SPHERE_PTS[j].z) < 0.88) {
      SPHERE_EDGES.push([i, j]);
    }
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
  const cfg = SCENARIOS[scenario];

  if (node.chartKind === 'tree_split') {
    const labels =
      scenario === 'radar'
        ? { root: 'ADS-B · 142 ACFT', b1: '巡航+进近 136', b2: '通航 6', l1: 'A461 58', l2: 'ZSPD 46', l3: 'ZBAA 32' }
        : scenario === 'sentiment'
          ? { root: 'INTEL · 259 POSTS', b1: '技术争议 147', b2: '正向 112', l1: 'HN 64', l2: 'X 118', l3: '知乎 53' }
          : { root: 'RAW STREAM · 39 ROWS', b1: '支路 A 延误 · 35', b2: '支路 B 收益 · 4', l1: 'PEK 14', l2: 'CAN 11', l3: 'PVG 10' };
    return (
      <div className="rc-chart-box">
        <svg className="rc-chart-svg" viewBox="0 0 320 116">
          <path d="M 160 20 L 160 36 M 84 36 L 244 36 M 84 36 L 84 48 M 244 36 L 244 48" stroke="var(--rc-ink)" strokeWidth="1.2" fill="none" />
          <path d="M 84 70 L 84 82 M 36 82 L 146 82 M 36 82 L 36 90 M 91 82 L 91 90 M 146 82 L 146 90" stroke="var(--rc-ink-3)" strokeWidth="1.1" fill="none" />
          <rect x="88" y="2" width="144" height="18" className="rc-tree-node is-root" />
          <text x="160" y="14" textAnchor="middle" className="rc-tree-txt is-inv">{labels.root}</text>
          <rect x="28" y="48" width="112" height="22" className="rc-tree-node is-hot" />
          <text x="84" y="62" textAnchor="middle" className="rc-tree-txt">{labels.b1}</text>
          <rect x="190" y="48" width="108" height="22" className="rc-tree-node" />
          <text x="244" y="62" textAnchor="middle" className="rc-tree-txt">{labels.b2}</text>
          <rect x="8" y="90" width="56" height="22" className="rc-tree-node" />
          <text x="36" y="104" textAnchor="middle" className="rc-tree-txt">{labels.l1}</text>
          <rect x="66" y="90" width="52" height="22" className="rc-tree-node is-hot" />
          <text x="92" y="104" textAnchor="middle" className="rc-tree-txt">{labels.l2}</text>
          <rect x="122" y="90" width="56" height="22" className="rc-tree-node is-bad" />
          <text x="150" y="104" textAnchor="middle" className="rc-tree-txt">{labels.l3}</text>
        </svg>
      </div>
    );
  }
  if (node.chartKind === 'waterfall') {
    const bars =
      scenario === 'radar'
        ? [
            { label: '入站', val: '142', y: 14, h: 66, fill: 'var(--rc-ink)' },
            { label: '静止', val: '-3', y: 14, h: 10, fill: 'var(--rc-accent)' },
            { label: '跳变', val: '-2', y: 24, h: 8, fill: 'var(--rc-danger)' },
            { label: '航迹', val: '137', y: 20, h: 60, fill: 'var(--rc-ink)', accent: true },
          ]
        : scenario === 'sentiment'
          ? [
              { label: '原帖', val: '259', y: 14, h: 66, fill: 'var(--rc-ink)' },
              { label: '水军', val: '-18', y: 14, h: 14, fill: 'var(--rc-accent)' },
              { label: '重帖', val: '-6', y: 28, h: 8, fill: 'var(--rc-danger)' },
              { label: '有效', val: '235', y: 24, h: 56, fill: 'var(--rc-ink)', accent: true },
            ]
          : [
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
    const p1 = scenario === 'radar' ? 'CES5112 84%' : scenario === 'sentiment' ? '#良率 +265%' : 'CA1301 42m';
    const p2 = scenario === 'radar' ? 'CCA981 -14.8' : scenario === 'sentiment' ? '#开源 +340%' : 'MU9802 46m';
    return (
      <div className="rc-chart-box">
        <svg className="rc-chart-svg" viewBox="0 0 320 98">
          <polygon points="24,46 80,40 136,44 192,36 248,42 304,40 304,76 248,78 192,74 136,77 80,75 24,78" fill="var(--rc-chip-bg)" />
          <polyline points="24,62 80,58 136,60 192,55 248,59 304,58" fill="none" stroke="var(--rc-ink-3)" strokeDasharray="4 3" />
          <polyline points="24,64 80,54 136,50 192,18 248,52 288,12 304,44" fill="none" stroke="var(--rc-accent)" strokeWidth="2.2" />
          <circle cx="192" cy="18" r="3.8" fill="var(--rc-danger)" />
          <text x="192" y="11" textAnchor="middle" className="rc-tree-txt" fill="var(--rc-danger)">{p1}</text>
          <circle cx="288" cy="12" r="3.8" fill="var(--rc-danger)" />
          <text x="276" y="8" textAnchor="middle" className="rc-tree-txt" fill="var(--rc-danger)">{p2}</text>
        </svg>
      </div>
    );
  }
  if (node.chartKind === 'xray_hist') {
    const bins = [4, 7, 10, 6, 3, 2, 1, 2, 1];
    const eq =
      scenario === 'radar'
        ? ['-14.8m/s', '-9.5m/s', '-5.3m/s JUMP']
        : scenario === 'sentiment'
          ? ['+340%/h', '基线 90%', '3.8x CRISIS']
          : ['46m', '14m', `+32m ≥${threshold}m`];
    return (
      <div className="rc-chart-box" style={{ display: 'grid', gap: 5 }}>
        <div className="rc-xray-chain">
          <span className="rc-xray-chip">{eq[0]}</span><i className="rc-xray-arr">vs</i>
          <span className="rc-xray-chip">{eq[1]}</span><i className="rc-xray-arr">→</i>
          <span className="rc-xray-chip is-bad">{eq[2]}</span>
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
    const t =
      scenario === 'radar'
        ? { root: '空域异常归因 100%', c1: ['ZSPD 流控', '64%'], c2: ['侧风复飞', '24%'], c3: ['常规改航', '12%'] }
        : scenario === 'sentiment'
          ? { root: '传播发酵溯源 100%', c1: ['HN 首发', '52%'], c2: ['X KOL转发', '26%'], c3: ['中文搬运', '22%'] }
          : { root: 'A+B 汇流方差 100%', c1: ['PVG 流控', '52%'], c2: ['CAN 雷雨', '26%'], c3: ['常规波动', '22%'] };
    return (
      <div className="rc-chart-box">
        <svg className="rc-chart-svg" viewBox="0 0 320 98">
          <path d="M 160 20 L 160 34 M 56 34 L 264 34 M 56 34 L 56 46 M 160 34 L 160 46 M 264 34 L 264 46" stroke="var(--rc-ink)" strokeWidth="1.2" fill="none" />
          <rect x="92" y="2" width="136" height="18" className="rc-tree-node is-root" />
          <text x="160" y="14" textAnchor="middle" className="rc-tree-txt is-inv">{t.root}</text>
          <rect x="10" y="46" width="92" height="46" className="rc-tree-node is-bad" />
          <text x="56" y="60" textAnchor="middle" className="rc-tree-txt">{t.c1[0]}</text>
          <text x="56" y="79" textAnchor="middle" fontWeight="800" fontSize="14" fill="var(--rc-danger)">{t.c1[1]}</text>
          <rect x="114" y="46" width="92" height="46" className="rc-tree-node is-hot" />
          <text x="160" y="60" textAnchor="middle" className="rc-tree-txt">{t.c2[0]}</text>
          <text x="160" y="79" textAnchor="middle" fontWeight="800" fontSize="14" fill="var(--rc-accent)">{t.c2[1]}</text>
          <rect x="218" y="46" width="92" height="46" className="rc-tree-node" />
          <text x="264" y="60" textAnchor="middle" className="rc-tree-txt">{t.c3[0]}</text>
          <text x="264" y="79" textAnchor="middle" fontWeight="800" fontSize="14" fill="var(--rc-ink-2)">{t.c3[1]}</text>
        </svg>
      </div>
    );
  }
  if (node.chartKind === 'sentinel_valve') {
    const label =
      scenario === 'radar'
        ? (valveOpen ? '● 黑匣子旁路已开 · 录制 squawk' : '▲ 裁剪应答编码 · 建议开旁路')
        : scenario === 'sentiment'
          ? (valveOpen ? '● 原帖冷存已开 · 20 条原评留档' : '▲ 丢 20 条原评论 · 建议开旁路')
          : (valveOpen ? '● 旁路已开 · 21行实时入库' : '▲ 丢 21/35 明细 · 建议开阀');
    return (
      <div className={`rc-valve-bar ${valveOpen ? 'is-open' : ''}`}>
        <span>{label}</span>
        <button type="button" className="rc-btn is-solid" onClick={onToggleValve}>
          {valveOpen ? '关阀' : '开旁路'}
        </button>
      </div>
    );
  }
  if (node.chartKind === 'fsm_votes') {
    const rows =
      scenario === 'radar'
        ? [
            { id: 'CCA981', s: ['-14', '-15', '待测'], hit: [true, true, false], res: '2/3 红灯', fire: true },
            { id: 'CES5112', s: ['3圈', '3圈', '待测'], hit: [true, true, false], res: '2/3 盘旋', fire: true },
            { id: 'CSN3101', s: ['-13', '0', '0'], hit: [true, false, false], res: '1/3 消噪', fire: false },
          ]
        : scenario === 'sentiment'
          ? [
              { id: '#开源协议', s: ['HN●', 'X●', '知乎●'], hit: [true, true, true], res: '3/3 危机', fire: true },
              { id: '#良率传闻', s: ['坛●', '微●', 'X○'], hit: [true, true, false], res: '2/3 核实', fire: true },
              { id: '#论文复现', s: ['RD●', 'X○', '知○'], hit: [true, false, false], res: '1/3 收敛', fire: false },
            ]
          : [
              { id: 'MU9802', s: ['41m', '46m', '待测'], hit: [true, true, false], res: '2/3 红灯', fire: true },
              { id: 'CA1301', s: ['39m', '24m', '42m'], hit: [true, false, true], res: '2/3 红灯', fire: true },
              { id: 'CZ3109', s: ['31m', '18m', '15m'], hit: [true, false, false], res: '1/3 消峰', fire: false },
            ];
    return (
      <div className="rc-chart-box">
        <div className="rc-vote-table">
          {rows.map(r => (
            <div key={r.id} className="rc-vote-row">
              <span>{r.id}</span>
              <div className="rc-vote-slots">
                {r.s.map((v, i) => (
                  <span key={i} className={`rc-vote-slot ${r.hit[i] ? 'is-hit' : v === '待测' ? '' : 'is-ok'}`}>{v}</span>
                ))}
              </div>
              <span className={`rc-vote-res ${r.fire ? 'is-fire' : 'is-ok'}`}>{r.res}</span>
            </div>
          ))}
        </div>
      </div>
    );
  }
  return (
    <div className="rc-knob-box">
      <div className="rc-knob-row">
        <span>{cfg.thresholdLabel}</span>
        <input
          type="range"
          min={cfg.thresholdMin}
          max={cfg.thresholdMax}
          step={scenario === 'sentiment' ? 15 : 1}
          value={threshold}
          onChange={e => onThresholdChange(Number(e.target.value))}
        />
        <b>{scenario === 'radar' ? `-${threshold}` : threshold}{cfg.thresholdUnit}</b>
      </div>
    </div>
  );
}

export default function RhineConsoleDemo({ chrome, reduced, onExitDemo }: RhineConsoleDemoProps) {
  const [scenario, setScenario] = useState<ScenarioId>(() => {
    try {
      const s = new URLSearchParams(window.location.search).get('scene');
      if (s === 'radar' || s === 'sentiment' || s === 'aviation') return s;
      return 'radar';
    } catch {
      return 'radar';
    }
  });
  const [optics, setOptics] = useState<OpticsSkin>(() => {
    try {
      const sk = new URLSearchParams(window.location.search).get('skin');
      if (sk === 'rhine' || sk === 'wandering' || sk === 'atc' || sk === 'editorial') return sk;
      const s = new URLSearchParams(window.location.search).get('scene');
      if (s === 'aviation') return 'rhine';
      if (s === 'sentiment') return 'editorial';
      return 'atc';
    } catch {
      return 'atc';
    }
  });

  const cfg = SCENARIOS[scenario];
  const [selectedEntityId, setSelectedEntityId] = useState<string>(() => cfg.entities[0].id);
  const [playing, setPlaying] = useState<boolean>(true);
  const [speed, setSpeed] = useState<number>(1);
  const [valveOpen, setValveOpen] = useState<boolean>(true);
  const [threshold, setThreshold] = useState<number>(() => cfg.thresholdDefault);
  const [emergencyOpen, setEmergencyOpen] = useState<boolean>(false);
  const [batchNo, setBatchNo] = useState<number>(104);
  const [activeNodeId, setActiveNodeId] = useState<NodeId>('n1');
  const [feed, setFeed] = useState<FeedItem[]>(() => [{ seq: 1, nodeId: 'n1', batchNo: 104, clock: clockNow() }]);
  const [logs, setLogs] = useState<LogEntry[]>(() => [
    { id: 1, t: clockNow(), tag: 'INIT', text: `${cfg.brandTitle} online · 60fps hydro-flow`, sev: 'ok' },
  ]);

  const entity = useMemo(
    () => cfg.entities.find(e => e.id === selectedEntityId) ?? cfg.entities[0],
    [cfg.entities, selectedEntityId],
  );

  // Refs for zero-jank 60fps animation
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
  const entityRef = useRef(entity);
  const cfgRef = useRef(cfg);
  const opticsRef = useRef(optics);

  valveOpenRef.current = valveOpen;
  playingRef.current = playing;
  speedRef.current = speed;
  emergencyOpenRef.current = emergencyOpen;
  entityRef.current = entity;
  cfgRef.current = cfg;
  opticsRef.current = optics;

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

  // Domain centerpiece refs
  const sphereNodeRefs = useRef<(SVGCircleElement | null)[]>([]);
  const sphereEdgeRefs = useRef<(SVGLineElement | null)[]>([]);
  const radarSweepRef = useRef<SVGGElement | null>(null);
  const sentimentPulseRef = useRef<SVGCircleElement | null>(null);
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

  // 切换内容场景 → 自动切换该内容专属的视觉主题、中心仪表、底部仪表与实体透视！
  const switchScenario = useCallback((nextId: ScenarioId) => {
    const nextCfg = SCENARIOS[nextId];
    setScenario(nextId);
    setOptics(nextCfg.defaultSkin);
    setSelectedEntityId(nextCfg.entities[0].id);
    setThreshold(nextCfg.thresholdDefault);
    simTimeRef.current = 0;
    batchNoRef.current += 1;
    setBatchNo(batchNoRef.current);
    firedInCycleRef.current = new Set(['n1']);
    emergencyAckedRef.current = true;
    setEmergencyOpen(false);
    setActiveNodeId('n1');
    setFeed([{ seq: ++seqRef.current, nodeId: 'n1', batchNo: batchNoRef.current, clock: clockNow() }]);
    setLogs([{ id: ++logSeqRef.current, t: clockNow(), tag: 'SCENE', text: `switched cockpit -> ${nextCfg.brandTitle} (${nextCfg.defaultSkin})`, sev: 'ok' }]);
    setPlaying(true);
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
    simTimeRef.current = Math.max(0, cfgRef.current.nodes[id].tComputeStart);
    firedInCycleRef.current.delete(id);
    setActiveNodeId(id);
    pushToFeed(id, batchNoRef.current);
  }, [pushToFeed]);

  // 60fps 统一流体 + 场景专属中心仪表引擎（PPI 雷达扫描 / 舆情冲击波 / 3D 球核）
  useEffect(() => {
    if (reduced) return;
    let rafId = 0;
    let lastTs = performance.now();
    let rotAngle = 0;

    const step = (nowTs: number) => {
      const dt = Math.min(0.05, (nowTs - lastTs) / 1000);
      lastTs = nowTs;
      rotAngle += dt * 0.6;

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
      const curNodes = cfgRef.current.nodes;
      const curOptics = opticsRef.current;
      const bloomOp = curOptics === 'wandering' ? '0.66' : curOptics === 'atc' ? '0.52' : '0.18';
      let leadAuraPt: { x: number; y: number } | null = null;

      // 1) 管道流体与数据浮标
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
            bloomEl.style.opacity = bloomOp;
            bloomEl.style.strokeDasharray = `${segLen} ${totalLen + 20}`;
            bloomEl.style.strokeDashoffset = `${offset}`;
          }
          if (coreEl) {
            coreEl.style.opacity = '0.9';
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

      // 3A) 空管 PPI 雷达扫描臂旋转
      if (radarSweepRef.current) {
        const deg = (rotAngle * 72) % 360;
        radarSweepRef.current.setAttribute('transform', `translate(618, 412) rotate(${deg.toFixed(1)})`);
      }

      // 3B) 舆情发酵冲击波脉冲扩散
      if (sentimentPulseRef.current) {
        const p = (rotAngle * 0.45) % 1;
        sentimentPulseRef.current.setAttribute('r', (28 + p * 64).toFixed(1));
        sentimentPulseRef.current.style.opacity = ((1 - p) * 0.65).toFixed(2);
      }

      // 3C) 航空风控 3D 球核旋转
      if (sphereNodeRefs.current[0]) {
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
            lineEl.style.opacity = Math.max(0.06, ((projected[a].pz + projected[b].pz) * 0.5 + 1) * 0.16).toFixed(2);
          }
        }
      }

      // 4) 底部动态曲线与雷达呼吸
      if (fanCurveRef.current) {
        const pts: string[] = [];
        for (let i = 0; i <= 24; i++) {
          const x = 16 + (i / 24) * 238;
          const p = t * 1.4 + i * 0.38;
          const surge = i > 14 ? Math.sin(p) * 8 + (i - 14) * 2.1 : Math.sin(p) * 5;
          pts.push(`${x.toFixed(1)},${Math.max(14, Math.min(96, 74 - surge)).toFixed(1)}`);
        }
        fanCurveRef.current.setAttribute('points', pts.join(' '));
      }
      if (radarPolyRef.current) {
        const vals = [0.86 + Math.sin(t * 2) * 0.05, 0.78 + Math.cos(t * 1.5) * 0.04, 0.52, valveOpenRef.current ? 0.94 : 0.42, 0.88, 0.82];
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
  }, [reduced, pushToFeed, appendLog]);

  const isWandering = optics === 'wandering';
  const isAtc = optics === 'atc';
  const isEditorial = optics === 'editorial';

  const gradMain = isAtc
    ? ['#009955', '#00ff88', '#a7ffdc']
    : isWandering
      ? ['#0066ff', '#00d8ff', '#a8fbff']
      : isEditorial
        ? ['#9f1e0e', '#d9381e', '#f59e0b']
        : ['#c74c0c', '#e06014', '#f59c42'];

  const brandHead = isWandering ? 'UEG · MOSS 550W' : cfg.brandTitle;
  const brandSub = isWandering ? 'PLANETARY NAV HUD' : cfg.brandSub;

  return (
    <div className="rc-shell rh-grain" data-optics={optics} data-motion={reduced ? 'reduce' : undefined}>
      {/* 顶栏 */}
      <header className="rc-topbar">
        <div className="rc-brand">
          {chrome.back}
          {chrome.logo}
          <div className="rc-brand-tag">
            <b>{brandHead}</b>
            <small>{brandSub}</small>
          </div>
        </div>
        <div className="rc-chrome-slot">{chrome.file}</div>

        <span className="rc-serial" data-emergency={emergencyOpen || undefined}>
          <i />
          {emergencyOpen ? 'RED ALERT' : `W${batchNo} · ${cfg.nodes[activeNodeId].no}`}
        </span>

        {/* 3 大内容主题：点击自动切换对应行业专属风格 + 专属中心仪表 + 专属底部看板！ */}
        <div className="rc-seg" role="group" aria-label="业务内容场景（自动匹配专属风格）">
          {(['radar', 'sentiment', 'aviation'] as ScenarioId[]).map(sid => (
            <button key={sid} type="button" aria-pressed={scenario === sid} onClick={() => switchScenario(sid)}>
              {SCENARIOS[sid].tabLabel}
            </button>
          ))}
        </div>

        {/* 皮肤覆盖（可自由混搭，也默认随内容自动切） */}
        <div className="rc-seg" role="group" aria-label="视觉风格皮肤">
          <button type="button" aria-pressed={optics === 'atc'} onClick={() => setOptics('atc')}>空管</button>
          <button type="button" aria-pressed={optics === 'editorial'} onClick={() => setOptics('editorial')}>情报</button>
          <button type="button" aria-pressed={optics === 'rhine'} onClick={() => setOptics('rhine')}>莱茵</button>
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

      {/* 行业专属实时跑马灯 */}
      <div className="rc-ticker" aria-label="实时遥测跑马灯">
        <span className="rc-ticker-badge">{isWandering ? '/// UEG 550W LIVE' : cfg.tickerBadge}</span>
        <div className="rc-ticker-track">
          {[0, 1].map(dup => (
            <div key={dup} style={{ display: 'inline-flex', gap: 24 }}>
              {cfg.tickerItems.map((it, idx) => (
                <span key={idx} className="rc-ticker-item">
                  <b>{it.bold}</b> {it.text} <em className={it.tone === 'bad' ? 'is-bad' : it.tone === 'lime' ? 'is-lime' : undefined}>{it.em}</em>
                </span>
              ))}
            </div>
          ))}
        </div>
      </div>

      {/* 主驾驶舱 */}
      <div className="rc-body">
        {/* 左侧：行业专属实体 X-Ray 透视表 + 侧边流式图谱 */}
        <aside className="rc-left">
          <header className="rc-panel-head">
            <strong><span>▪</span>{cfg.xrayHeading}</strong>
            <small>{cfg.xraySub}</small>
          </header>

          <div className="rc-xray-table" role="listbox" aria-label="选择要透视的实时对象">
            {cfg.entities.map(ent => (
              <button
                key={ent.id}
                type="button"
                className="rc-xray-row"
                aria-current={ent.id === entity.id ? 'true' : undefined}
                onClick={() => setSelectedEntityId(ent.id)}
              >
                <b>{ent.id}</b>
                <span>{ent.col2}</span>
                <span className={ent.status === 'fire' ? 'is-bad' : 'is-ok'}>{ent.col3}</span>
                <span>{ent.col4}</span>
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
                const nd = cfg.nodes[item.nodeId];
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
          </div>
        </aside>

        {/* 右侧主视野：二维多拓扑流体台 + 行业专属中心仪表 + 行业专属底部 4 联仪表 */}
        <div className="rc-main">
          <section className="rc-floor" aria-label="二维流体管网与行业专属中心仪表">
            <div className="rc-ruler-top">
              <span className="rc-xray-banner">
                当前透视 <b>{entity.id} · {entity.col2}</b> {entity.col3} ({entity.col4}) · 全管网节点同步透视真实算值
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
                    <feGaussianBlur stdDeviation={isWandering || isAtc ? '5.2' : '2.8'} />
                  </filter>
                  <filter id="rc-aura-blur" x="-60%" y="-60%" width="220%" height="220%">
                    <feGaussianBlur stdDeviation="36" />
                  </filter>
                  <linearGradient id="rc-grad-main" x1="0%" y1="0%" x2="100%" y2="0%">
                    <stop offset="0%" stopColor={gradMain[0]} />
                    <stop offset="55%" stopColor={gradMain[1]} />
                    <stop offset="100%" stopColor={gradMain[2]} />
                  </linearGradient>
                  <linearGradient id="rc-grad-jump" x1="0%" y1="0%" x2="0%" y2="100%">
                    <stop offset="0%" stopColor={isWandering ? '#ffb300' : '#e06014'} />
                    <stop offset="60%" stopColor="var(--rc-danger)" />
                    <stop offset="100%" stopColor="#ff0033" />
                  </linearGradient>
                  <linearGradient id="rc-grad-bypass" x1="0%" y1="0%" x2="100%" y2="100%">
                    <stop offset="0%" stopColor="var(--rc-emerald)" />
                    <stop offset="100%" stopColor="var(--rc-accent-2)" />
                  </linearGradient>
                </defs>

                {/* 跟随流体滑行的地面光晕 */}
                <circle ref={spotAuraRef} cx="134" cy="86" r="90" fill="var(--rc-aura-fill)" filter="url(#rc-aura-blur)" style={{ opacity: 0 }} />

                {/* 行业专属中心主仪表：空管 PPI 扫描雷达 / 舆情发酵星网 / 莱茵浑仪或 550W MOSS 3D 球核 */}
                {scenario === 'radar' ? (
                  <AtcRadarCenterpiece selectedEntityId={entity.id} radarSweepRef={radarSweepRef} />
                ) : scenario === 'sentiment' ? (
                  <SentimentNetCenterpiece selectedEntityId={entity.id} pulseRingRef={sentimentPulseRef} />
                ) : (
                  <g aria-label="3D 数据核心球">
                    <g transform="translate(618, 412)">
                      <circle r="92" fill="none" stroke={isWandering ? 'rgba(0, 216, 255, 0.24)' : 'rgba(23, 21, 20, 0.12)'} strokeWidth="1" strokeDasharray={isWandering ? '8 6 2 6' : '3 7'} className="rc-moss-spin" />
                      <circle r="76" fill={isWandering ? 'rgba(0, 216, 255, 0.045)' : 'rgba(23, 21, 20, 0.02)'} stroke={isWandering ? 'rgba(255, 179, 0, 0.28)' : 'rgba(23, 21, 20, 0.16)'} strokeWidth="1" strokeDasharray={isWandering ? '22 12' : 'none'} className="rc-moss-spin-rev" />
                      {isWandering && (
                        <>
                          <circle r="19" fill="rgba(255, 42, 60, 0.14)" stroke="#ff2a3c" strokeWidth="1.2" />
                          <circle r="9" fill="#ff2a3c" opacity="0.88" />
                          <circle r="3.5" fill="#fff0f2" />
                          <text x="0" y="-98" textAnchor="middle" fontSize="8" fill="#00d8ff" fontFamily="IBM Plex Mono, monospace" letterSpacing="1.5">000° N · 550W</text>
                          <text x="104" y="3" textAnchor="start" fontSize="8" fill="#ffb300" fontFamily="IBM Plex Mono, monospace">090°</text>
                          <text x="-104" y="3" textAnchor="end" fontSize="8" fill="#ffb300" fontFamily="IBM Plex Mono, monospace">270°</text>
                        </>
                      )}
                    </g>
                    {SPHERE_EDGES.map((_, idx) => (
                      <line key={`se-${idx}`} ref={el => { sphereEdgeRefs.current[idx] = el; }} x1="618" y1="412" x2="618" y2="412" stroke={isWandering ? '#00d8ff' : '#3d3936'} strokeWidth={isWandering ? '0.95' : '0.75'} />
                    ))}
                    {SPHERE_PTS.map((p, idx) => (
                      <circle
                        key={`sp-${idx}`}
                        ref={el => { sphereNodeRefs.current[idx] = el; }}
                        cx="618" cy="412" r="2.5"
                        fill={p.hot === 'bad' ? 'var(--rc-danger)' : p.hot === 'orange' ? 'var(--rc-accent)' : p.hot === 'lime' ? 'var(--rc-emerald)' : 'var(--rc-ink-3)'}
                      />
                    ))}
                    <text x="618" y="514" textAnchor="middle" className="rc-svg-label">
                      {isWandering ? '550W MOSS CORE · 39 NODES · 2 CRITICAL' : 'RHINE CALIBRATION SPHERE · 39 ENTITIES · 2 ANOMALIES'}
                    </text>
                  </g>
                )}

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
                      ? 'var(--rc-danger)'
                      : edge.kind === 'bypass'
                        ? 'var(--rc-emerald)'
                        : edge.kind === 'skip'
                          ? 'var(--rc-signal)'
                          : 'var(--rc-accent)';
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
                        <circle r="5" fill={dropColor} stroke="#ffffff" strokeWidth="1.2" />
                      </g>
                      <g ref={el => { payloadRefs.current[key] = el; }} className="rc-payload-tag" style={{ opacity: 0 }}>
                        <rect x="-50" y="-11" width="100" height="17" />
                        <text ref={el => { payloadTextRefs.current[key] = el; }} x="0" y="0.5" textAnchor="middle" />
                      </g>
                    </g>
                  );
                })}

                {/* 分支/汇流棱镜栓 */}
                <g transform="translate(520, 86)">
                  <rect x="-7.5" y="-7.5" width="15" height="15" fill="none" stroke="var(--rc-accent)" strokeWidth="1.2" className="rc-prism-spin" />
                  <circle r="4" fill="var(--rc-bg)" stroke="var(--rc-accent)" strokeWidth="1.3" />
                </g>
                <text x="520" y="69" textAnchor="middle" className="rc-svg-label">FORK ⑂</text>

                <g transform="translate(1062, 214)">
                  <rect x="-7.5" y="-7.5" width="15" height="15" fill="none" stroke="var(--rc-accent)" strokeWidth="1.2" className="rc-prism-spin" />
                  <circle r="4" fill="var(--rc-bg)" stroke="var(--rc-accent)" strokeWidth="1.3" />
                </g>
                <text x="1044" y="242" textAnchor="end" className="rc-svg-label">R1 MERGE ↴</text>

                <text x="226" y="220" textAnchor="start" className="rc-svg-label">⇣ SKIP 快通</text>
                <text x="1088" y="388" textAnchor="end" className="rc-svg-label is-jump">⇣ JUMP 急诊</text>
                <text x="368" y="384" textAnchor="end" className="rc-svg-label is-tap">BYPASS 旁路 ↳</text>
                <text x="62" y="424" textAnchor="start" className="rc-svg-label">↳ L2 折返</text>
              </svg>

              {/* 11 个工位反应仓 */}
              {ALL_BOARD_NODES.map(nid => {
                const nd = cfg.nodes[nid];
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

            {emergencyOpen && (
              <div className="rc-emergency-backdrop" role="dialog" aria-modal="true" aria-label="紧急事态主屏拦截">
                <div className="rc-emergency-card">
                  <div className="rc-em-stripe" />
                  <header className="rc-em-head">
                    <span className="rc-em-badge">EMERGENCY · LEVEL 1</span>
                    <strong>{cfg.emergencyTitle}</strong>
                  </header>
                  <div className="rc-em-body">
                    <p className="rc-em-summary">{cfg.emergencySummary}</p>
                    <ChartBody node={cfg.nodes.n7} scenario={scenario} valveOpen={valveOpen} onToggleValve={() => setValveOpen(v => !v)} threshold={threshold} onThresholdChange={setThreshold} />
                    <ChartBody node={cfg.nodes.n8} scenario={scenario} valveOpen={valveOpen} onToggleValve={() => setValveOpen(v => !v)} threshold={threshold} onThresholdChange={setThreshold} />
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

          {/* 行业专属底部 4 联专业仪表舱 */}
          <DomainBottomCockpit
            scenario={scenario}
            optics={optics}
            valveOpen={valveOpen}
            threshold={threshold}
            onThresholdChange={setThreshold}
            logs={logs}
            radarPolyRef={radarPolyRef}
            fanCurveRef={fanCurveRef}
          />
        </div>
      </div>

      <footer className="rc-statusbar">
        <span>{brandHead} · {brandSub}</span>
        <span>DOMAIN-ADAPTIVE COCKPIT · TRACKING {entity.id}</span>
        <span>SKIN: {optics.toUpperCase()}</span>
        <b>{isWandering ? 'UNITED EARTH GOVERNMENT // 550W' : isAtc ? 'ATC 1090MHz SURVEILLANCE' : isEditorial ? 'SIGNAL INTEL DESK' : 'POWERED BY RHINE LAB · AUTO'}</b>
      </footer>
    </div>
  );
}
