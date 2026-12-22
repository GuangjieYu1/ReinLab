import { useEffect, useMemo, useState } from 'react';
import type { BenchChrome } from '../../WorkbenchStudio';
import './rhine-console.css';

interface RhineConsoleDemoProps {
  chrome: BenchChrome;
  reduced: boolean;
  onExitDemo?: () => void;
}

type ScenarioId = 'aviation' | 'radar';

interface StationDef {
  id: string;
  no: string;
  title: string;
  deck: 1 | 2 | 3;
  dir: '→' | '←';
  /** 在 1000×580 逻辑 2D 平面里的百分比坐标 */
  xPct: number;
  yPct: number;
  /** 弹窗优先停靠位置（相对于 2D 平面百分比，避开节点自身） */
  popLeftPct: number;
  popTopPct: number;
  metricLabel: string;
  metricValue: string;
  subText: string;
  chartKind: 'tree_split' | 'waterfall' | 'band' | 'xray_hist' | 'attr_tree' | 'sentinel_valve' | 'fsm_votes' | 'knob_alert';
  chartBadge: string;
  chartTitle: string;
  shortName: string;
  insight: string;
  alert?: boolean;
  barHeight: number;
  tapeMsg: string;
}

const AVIATION_STATIONS: StationDef[] = [
  {
    id: 'st1', no: '01', title: '航班与收益源接入', shortName: '源流接入', deck: 1, dir: '→',
    xPct: 16, yPct: 13, popLeftPct: 24, popTopPct: 20,
    metricLabel: '吞吐', metricValue: '39 行/拍', subText: '2 路源表 · 实时流',
    chartKind: 'tree_split', chartBadge: 'TREE 树状分流',
    chartTitle: '源数据实时分流树 (39条)',
    insight: '数据入站即按业务域分叉：延误流 35 条（3 条主力干线），收益流 4 条；PVG-SZX 干线流量激增。',
    barHeight: 92,
    tapeMsg: '接收 39 条运行观测：延误流 35 行（PEK-SHA / CAN-PEK / PVG-SZX），收益流 4 行。',
  },
  {
    id: 'st2', no: '02', title: '字段清洗与主键对齐', shortName: '字段清洗', deck: 1, dir: '→',
    xPct: 50, yPct: 13, popLeftPct: 24, popTopPct: 20,
    metricLabel: '留存', metricValue: '92.3%', subText: '剔除 3 条脏记录',
    chartKind: 'waterfall', chartBadge: 'BAR 清洗瀑布',
    chartTitle: '清洗损耗瀑布解剖',
    insight: '自动拦截 2 条重复时间戳与 1 条缺登机口记录，36 条完成 (日期|航线|航班号) 主键绑定。',
    barHeight: 84,
    tapeMsg: '清洗完成：39 → 36 标准行（去重 -2，缺主键 -1），留存率 92.3%。',
  },
  {
    id: 'st3', no: '03', title: '28日同期基线校准', shortName: '基线校准', deck: 1, dir: '→',
    xPct: 82, yPct: 13, popLeftPct: 55, popTopPct: 20,
    metricLabel: 'P50 基线', metricValue: '14.0m', subText: 'P90 上界 26m',
    chartKind: 'band', chartBadge: 'BAND 置信带',
    chartTitle: '28日基线包络 vs 实时突刺',
    insight: '阴影带为近 28 日 P10–P90 正常包络；MU9802 (46m) 与 CA1301 (42m) 击穿 90 分位上界。',
    barHeight: 78,
    tapeMsg: '对齐 28 日分位包络：检测到 2 班次（MU9802 / CA1301）突破 P90 上界 26min。',
  },
  {
    id: 'st4', no: '04', title: '延误与收益偏离算子', shortName: '偏离算子', deck: 2, dir: '←',
    xPct: 82, yPct: 51, popLeftPct: 55, popTopPct: 20,
    metricLabel: '峰值偏离', metricValue: '+32.0m', subText: '越界 3 班次',
    chartKind: 'xray_hist', chartBadge: 'X-RAY 算子频谱',
    chartTitle: '数值变形链 + 偏离频谱',
    insight: '实测 46m 减去基线 14m 得偏离 +32m；频谱右侧朱红柱区代表进入风控候选。',
    barHeight: 88,
    tapeMsg: '算子求值：MU9802(46m − 14m = +32m) 与 CA1301(+28m) 进入高风险频段。',
  },
  {
    id: 'st5', no: '05', title: '航线风险归因聚合', shortName: '归因聚合', deck: 2, dir: '←',
    xPct: 50, yPct: 51, popLeftPct: 37, popTopPct: 58,
    metricLabel: '主因占比', metricValue: '78% 集中', subText: 'PVG + CAN 枢纽',
    chartKind: 'attr_tree', chartBadge: 'TREE 归因树',
    chartTitle: '延误波动根因归因树',
    insight: '树状归因显示 52% 集中在 PVG 华东流控，26% 来自 CAN 雷雨备降，非全网均匀扩散。',
    barHeight: 70,
    tapeMsg: '归因树收敛：PVG 流控（52%）+ CAN 雷雨（26%）贡献 78% 异常权重。',
  },
  {
    id: 'st6', no: '06', title: '信息防丢哨兵 & 旁路阀', shortName: '哨兵旁路', deck: 2, dir: '←',
    xPct: 18, yPct: 51, popLeftPct: 24, popTopPct: 20,
    metricLabel: '列丢失', metricValue: '丢 21/35', subText: 'gate_reason 未落盘',
    chartKind: 'sentinel_valve', chartBadge: 'TAP 哨兵旁路',
    chartTitle: '信息丢失审计 & 旁路阀',
    insight: '聚合步骤裁剪了高价值明细列 gate_change_reason（丢 60%）；可立即打开旁路阀零侵入存证。',
    alert: true,
    barHeight: 62,
    tapeMsg: '哨兵黄灯：ST-05 聚合口丢失 gate_change_reason 明细（21/35 行），建议开启旁路阀。',
  },
  {
    id: 'st7', no: '07', title: '2/3 滑动窗口仲裁器', shortName: '窗口仲裁', deck: 3, dir: '→',
    xPct: 30, yPct: 87, popLeftPct: 37, popTopPct: 58,
    metricLabel: '消峰拦截', metricValue: '拦截 1 误报', subText: '2-of-3 持续越界',
    chartKind: 'fsm_votes', chartBadge: 'FSM 投票矩阵',
    chartTitle: '2/3 滑窗投票状态机',
    insight: 'CZ3109 单拍毛刺被静默消峰；MU9802 与 CA1301 连续两拍命中阈值，转入 FIRING。',
    barHeight: 74,
    tapeMsg: '状态机仲裁：MU9802 / CA1301 满足 2/3 投票转 FIRING，拦截 CZ3109 单点毛刺。',
  },
  {
    id: 'st8', no: '08', title: '站内风控台 & 阈值调参', shortName: '预警旋钮', deck: 3, dir: '→',
    xPct: 72, yPct: 87, popLeftPct: 37, popTopPct: 58,
    metricLabel: '触发预警', metricValue: '2 条站内信', subText: '实时旋钮可试算',
    chartKind: 'knob_alert', chartBadge: 'KNOB 实时调参',
    chartTitle: '告警阈值旋钮 & 门禁试算',
    insight: '拖动下方阈值旋钮即可实时预览误报消除效果，同时自动守住 Golden TP 零漏报底线。',
    alert: true,
    barHeight: 96,
    tapeMsg: '站内信已推送：MU9802（46m ≥ 阈值）与 CA1301 风险卡片已挂载版本现场深链。',
  },
];

const RADAR_STATIONS: StationDef[] = [
  {
    id: 'st1', no: '01', title: 'ADS-B 空域雷达接入', shortName: '雷达接入', deck: 1, dir: '→',
    xPct: 16, yPct: 13, popLeftPct: 24, popTopPct: 20,
    metricLabel: '在飞目标', metricValue: '142 架次', subText: '华东+渤海扇区',
    chartKind: 'tree_split', chartBadge: 'TREE 空域扇区树',
    chartTitle: '空域目标扇区分流树 (142架)',
    insight: 'ADS-B 广播帧按高度层自动拆树：巡航层 104 架、进近下降层 32 架、低空通航 6 架。',
    barHeight: 90,
    tapeMsg: 'OpenSky 雷达帧接入：142 架实时在飞应答器，刷新间隔 15s。',
  },
  {
    id: 'st2', no: '02', title: '航迹去噪与坐标投影', shortName: '航迹清洗', deck: 1, dir: '→',
    xPct: 50, yPct: 13, popLeftPct: 24, popTopPct: 20,
    metricLabel: '有效航迹', metricValue: '96.5%', subText: '滤除 5 帧信号漂移',
    chartKind: 'waterfall', chartBadge: 'BAR 信号过滤',
    chartTitle: '雷达清洗与 WGS84 校验',
    insight: '滤除 3 帧地面静止应答与 2 帧高度跳变噪点，输出 137 条连续三维航迹向量。',
    barHeight: 86,
    tapeMsg: '坐标校验完成：142 → 137 条有效三维航迹（地面静止 -3，跳变噪点 -2）。',
  },
  {
    id: 'st3', no: '03', title: '走廊密度基线对齐', shortName: '密度基线', deck: 1, dir: '→',
    xPct: 82, yPct: 13, popLeftPct: 55, popTopPct: 20,
    metricLabel: '扇区负荷', metricValue: '84% 偏高', subText: '京沪走廊拥挤',
    chartKind: 'band', chartBadge: 'BAND 密度包络',
    chartTitle: '24h 空域密度包络 vs 峰值',
    insight: 'A461 走廊瞬时密度触及历史 P90 警戒带，下游进近间隔缩短至 11km。',
    barHeight: 82,
    tapeMsg: '扇区密度校准：京沪 A461 走廊负荷达 84%，接近高峰上界。',
  },
  {
    id: 'st4', no: '04', title: '垂直下降率算子', shortName: '降率算子', deck: 2, dir: '←',
    xPct: 82, yPct: 51, popLeftPct: 55, popTopPct: 20,
    metricLabel: '最大降率', metricValue: '-14.8 m/s', subText: '2 架急降特征',
    chartKind: 'xray_hist', chartBadge: 'X-RAY 下降频谱',
    chartTitle: '垂直速度追踪 + 下降频谱',
    insight: '捕获 CCA981 持续下降率 -14.8 m/s（超常规进近基线 -9.5 m/s），标记进入重点跟踪。',
    barHeight: 91,
    tapeMsg: '下降率求值：CCA981 垂直速度 -14.8 m/s，超出常规进近剖面。',
  },
  {
    id: 'st5', no: '05', title: '机型与空域归因树', shortName: '空域归因', deck: 2, dir: '←',
    xPct: 50, yPct: 51, popLeftPct: 37, popTopPct: 58,
    metricLabel: '归因收敛', metricValue: '进近盘旋', subText: 'ZSPD 终端区',
    chartKind: 'attr_tree', chartBadge: 'TREE 态势归因',
    chartTitle: '空域异常态势归因树',
    insight: '异常轨迹 64% 位于 ZSPD 浦东终端等待航线（Holding Pattern），属流量调配。',
    barHeight: 72,
    tapeMsg: '态势树归因：64% 盘旋等待集中在 ZSPD 终端区，24% 为侧风复飞。',
  },
  {
    id: 'st6', no: '06', title: '原始应答帧哨兵阀', shortName: '应答哨兵', deck: 2, dir: '←',
    xPct: 18, yPct: 51, popLeftPct: 24, popTopPct: 20,
    metricLabel: '字段裁剪', metricValue: '丢 squawk', subText: '应答机编码待留存',
    chartKind: 'sentinel_valve', chartBadge: 'TAP 旁路存证',
    chartTitle: '应答机字段丢失 & 旁路阀',
    insight: '扇区聚合将丢弃原始 squawk 紧急编码，打开旁路阀可实时把原始雷达帧写入冷存。',
    alert: true,
    barHeight: 66,
    tapeMsg: '哨兵警告：扇区聚合裁剪了 squawk 编码字段，建议开启旁路存证阀。',
  },
  {
    id: 'st7', no: '07', title: '连续 3 帧抗抖仲裁', shortName: '航迹仲裁', deck: 3, dir: '→',
    xPct: 30, yPct: 87, popLeftPct: 37, popTopPct: 58,
    metricLabel: '误报抑制', metricValue: '滤除 1 抖动', subText: '连续 2/3 确认',
    chartKind: 'fsm_votes', chartBadge: 'FSM 航迹确认',
    chartTitle: '多帧连续性确认矩阵',
    insight: '排除 1 架因雷达盲区跳变造成的瞬时假急降，确认 2 条真实终端区异常机动。',
    barHeight: 76,
    tapeMsg: '多帧确认：CCA981 / CES5112 持续 2 帧越界，已排除 1 架雷达跳变假警。',
  },
  {
    id: 'st8', no: '08', title: '态势大屏与告警出口', shortName: '态势旋钮', deck: 3, dir: '→',
    xPct: 72, yPct: 87, popLeftPct: 37, popTopPct: 58,
    metricLabel: '当前态势', metricValue: '2 条态势卡', subText: '支持旋钮调敏感度',
    chartKind: 'knob_alert', chartBadge: 'KNOB 灵敏度',
    chartTitle: '预警灵敏度旋钮 & 推演',
    insight: '直接拨动灵敏度阈值旋钮，实时查看终端区等待盘旋的告警收敛变化。',
    alert: true,
    barHeight: 94,
    tapeMsg: '态势出口：已向莱茵值班台发送 2 条空域高负荷态势通知。',
  },
];

// 主蛇形二维管网路径（1000x580 坐标系：Deck 1 y=75 → 右弯 → Deck 2 y=296 → 左弯 → Deck 3 y=505）
const SEGMENT_PATHS = [
  'M 160 75 L 500 75',
  'M 500 75 L 820 75',
  'M 820 75 L 928 75 Q 958 75 958 105 L 958 266 Q 958 296 928 296 L 820 296',
  'M 820 296 L 500 296',
  'M 500 296 L 180 296',
  'M 180 296 L 72 296 Q 42 296 42 326 L 42 475 Q 42 505 72 505 L 300 505',
  'M 300 505 L 720 505',
];

const FULL_SERPENTINE_PATH =
  'M 160 75 L 928 75 Q 958 75 958 105 L 958 266 Q 958 296 928 296 L 72 296 Q 42 296 42 326 L 42 475 Q 42 505 72 505 L 720 505';

// ST-06 旁路阀存证支管（独立于左侧 U-TURN L2，零碰撞！）
const BYPASS_VALVE_PATH = 'M 180 296 L 180 402 L 154 402';

function StationChartContent({
  station,
  scenario,
  valveOpen,
  onToggleValve,
  threshold,
  onThresholdChange,
}: {
  station: StationDef;
  scenario: ScenarioId;
  valveOpen: boolean;
  onToggleValve: () => void;
  threshold: number;
  onThresholdChange: (v: number) => void;
}) {
  if (station.chartKind === 'tree_split') {
    const isAv = scenario === 'aviation';
    return (
      <div className="rc-chart-box">
        <svg className="rc-chart-svg" viewBox="0 0 320 132">
          {/* 树干与分支折线 */}
          <path d="M 160 24 L 160 44 M 84 44 L 244 44 M 84 44 L 84 58 M 244 44 L 244 58" stroke="#141213" strokeWidth="1.3" fill="none" />
          <path d="M 84 82 L 84 94 M 36 94 L 138 94 M 36 94 L 36 104 M 88 94 L 88 104 M 138 94 L 138 104" stroke="#6b6865" strokeWidth="1.1" fill="none" />
          <path d="M 244 82 L 244 94 M 212 94 L 278 94 M 212 94 L 212 104 M 278 94 L 278 104" stroke="#6b6865" strokeWidth="1.1" fill="none" />
          {/* 根节点 */}
          <rect x="92" y="4" width="136" height="22" className="rc-tree-node is-root" />
          <text x="160" y="18" textAnchor="middle" className="rc-tree-txt is-inv">
            {isAv ? 'RAW INGEST · 39 ROWS' : 'ADS-B STREAM · 142 ACFT'}
          </text>
          {/* 二级分支 */}
          <rect x="26" y="58" width="116" height="24" className="rc-tree-node is-hot" />
          <text x="84" y="70" textAnchor="middle" className="rc-tree-txt">{isAv ? '延误流 · 35 条' : '巡航+进近 · 136'}</text>
          <text x="84" y="79" textAnchor="middle" className="rc-tree-sub">89.7% 占比</text>

          <rect x="190" y="58" width="108" height="24" className="rc-tree-node" />
          <text x="244" y="70" textAnchor="middle" className="rc-tree-txt">{isAv ? '收益流 · 4 条' : '低空通航 · 6'}</text>
          <text x="244" y="79" textAnchor="middle" className="rc-tree-sub">10.3% 占比</text>
          {/* 叶子节点 */}
          <rect x="8" y="104" width="56" height="24" className="rc-tree-node" />
          <text x="36" y="115" textAnchor="middle" className="rc-tree-txt">{isAv ? 'PEK-SHA' : 'A461'}</text>
          <text x="36" y="124" textAnchor="middle" className="rc-tree-sub">{isAv ? '14 条' : '58 架'}</text>

          <rect x="66" y="104" width="52" height="24" className="rc-tree-node is-hot" />
          <text x="92" y="115" textAnchor="middle" className="rc-tree-txt">{isAv ? 'CAN-PEK' : 'ZSPD'}</text>
          <text x="92" y="124" textAnchor="middle" className="rc-tree-sub">{isAv ? '11 条 ⚠' : '46 架 ⚠'}</text>

          <rect x="122" y="104" width="56" height="24" className="rc-tree-node is-bad" />
          <text x="150" y="115" textAnchor="middle" className="rc-tree-txt">{isAv ? 'PVG-SZX' : 'ZBAA'}</text>
          <text x="150" y="124" textAnchor="middle" className="rc-tree-sub">{isAv ? '10 条 🔥' : '32 架 🔥'}</text>

          <rect x="186" y="104" width="54" height="24" className="rc-tree-node" />
          <text x="213" y="115" textAnchor="middle" className="rc-tree-txt">{isAv ? 'RASK' : 'VFR'}</text>
          <text x="213" y="124" textAnchor="middle" className="rc-tree-sub">{isAv ? '3 条' : '4 架'}</text>

          <rect x="246" y="104" width="62" height="24" className="rc-tree-node" />
          <text x="277" y="115" textAnchor="middle" className="rc-tree-txt">{isAv ? 'YIELD' : 'HELI'}</text>
          <text x="277" y="124" textAnchor="middle" className="rc-tree-sub">{isAv ? '1 条' : '2 架'}</text>
        </svg>
      </div>
    );
  }

  if (station.chartKind === 'waterfall') {
    const bars = [
      { label: '原始入站', val: 39, y: 14, h: 80, fill: '#141213' },
      { label: '重复帧 -2', val: -2, y: 14, h: 12, fill: '#ff7a1a' },
      { label: '缺主键 -1', val: -1, y: 26, h: 8, fill: '#d6402b' },
      { label: '有效输出', val: 36, y: 22, h: 72, fill: '#141213', accent: true },
    ];
    return (
      <div className="rc-chart-box">
        <svg className="rc-chart-svg" viewBox="0 0 320 116">
          <line x1="12" y1="94" x2="308" y2="94" stroke="#141213" strokeWidth="1" />
          {bars.map((b, i) => {
            const x = 22 + i * 74;
            return (
              <g key={b.label}>
                <rect x={x} y={b.y} width="48" height={b.h} fill={b.fill} stroke="#141213" strokeWidth="1" />
                {b.accent && <rect x={x} y={b.y} width="48" height="4" fill="#c2f63a" />}
                <text x={x + 24} y={b.y - 4} textAnchor="middle" className="rc-tree-txt">{b.val > 0 ? b.val : b.val}</text>
                <text x={x + 24} y="108" textAnchor="middle" className="rc-tree-sub">{b.label}</text>
              </g>
            );
          })}
        </svg>
      </div>
    );
  }

  if (station.chartKind === 'band') {
    return (
      <div className="rc-chart-box">
        <svg className="rc-chart-svg" viewBox="0 0 320 118">
          {/* 网格 */}
          {[22, 46, 70, 94].map(y => (
            <line key={y} x1="28" y1={y} x2="308" y2={y} stroke="#c9c6c0" strokeDasharray="2 3" strokeWidth="1" />
          ))}
          {/* P10-P90 28日阴影包络带 */}
          <polygon
            points="28,54 78,48 128,52 178,44 228,49 278,46 306,48 306,86 278,84 228,88 178,84 128,87 78,85 28,88"
            fill="rgba(20, 18, 19, 0.11)"
          />
          {/* P50 中位基线 */}
          <polyline
            points="28,72 78,68 128,70 178,65 228,69 278,67 306,68"
            fill="none"
            stroke="#141213"
            strokeWidth="1.5"
            strokeDasharray="4 3"
          />
          {/* 实时观测折线（带突刺！） */}
          <polyline
            points="28,74 78,64 128,60 178,24 228,62 278,16 306,52"
            fill="none"
            stroke="#ff7a1a"
            strokeWidth="2.2"
          />
          {/* 异常突刺标注 */}
          <circle cx="178" cy="24" r="4.5" fill="#d6402b" stroke="#141213" strokeWidth="1.2" />
          <text x="178" y="14" textAnchor="middle" className="rc-tree-txt" fill="#d6402b">CA1301 · 42m</text>
          <circle cx="278" cy="16" r="4.5" fill="#d6402b" stroke="#141213" strokeWidth="1.2" />
          <text x="276" y="10" textAnchor="middle" className="rc-tree-txt" fill="#d6402b">MU9802 · 46m</text>
          <text x="4" y="50" className="rc-tree-sub">P90</text>
          <text x="4" y="72" className="rc-tree-sub">P50</text>
          <text x="4" y="92" className="rc-tree-sub">P10</text>
          <text x="28" y="110" className="rc-tree-sub">08:00</text>
          <text x="160" y="110" className="rc-tree-sub">12:00</text>
          <text x="280" y="110" className="rc-tree-sub">NOW</text>
        </svg>
      </div>
    );
  }

  if (station.chartKind === 'xray_hist') {
    const bins = [4, 7, 10, 6, 3, 2, 1, 2, 1];
    return (
      <div className="rc-chart-box" style={{ display: 'grid', gap: 8 }}>
        <div className="rc-xray-chain">
          <span className="rc-xray-chip">实测 46m</span>
          <i className="rc-xray-arr">→</i>
          <span className="rc-xray-chip">基线 14m</span>
          <i className="rc-xray-arr">→</i>
          <span className="rc-xray-chip">差值 +32m</span>
          <i className="rc-xray-arr">→</i>
          <span className="rc-xray-chip is-bad">≥ {threshold}m 越界</span>
        </div>
        <svg className="rc-chart-svg" viewBox="0 0 320 82">
          <line x1="10" y1="68" x2="310" y2="68" stroke="#141213" strokeWidth="1" />
          {bins.map((v, i) => {
            const h = v * 5.5;
            const hot = i >= 6;
            return (
              <rect
                key={i}
                x={18 + i * 32}
                y={68 - h}
                width="24"
                height={h}
                fill={hot ? '#d6402b' : i >= 4 ? '#ff7a1a' : '#141213'}
                stroke="#141213"
                strokeWidth="1"
              />
            );
          })}
          {/* 阈值红虚线 */}
          <line x1="205" y1="6" x2="205" y2="70" stroke="#d6402b" strokeWidth="1.6" strokeDasharray="3 2" />
          <text x="210" y="15" className="rc-tree-txt" fill="#d6402b">阈值 {threshold}m</text>
          <text x="18" y="79" className="rc-tree-sub">0m</text>
          <text x="144" y="79" className="rc-tree-sub">+20m</text>
          <text x="268" y="79" className="rc-tree-sub">+45m</text>
        </svg>
      </div>
    );
  }

  if (station.chartKind === 'attr_tree') {
    return (
      <div className="rc-chart-box">
        <svg className="rc-chart-svg" viewBox="0 0 320 124">
          <path d="M 160 24 L 160 44 M 56 44 L 264 44 M 56 44 L 56 60 M 160 44 L 160 60 M 264 44 L 264 60" stroke="#141213" strokeWidth="1.4" fill="none" />
          <rect x="96" y="4" width="128" height="22" className="rc-tree-node is-root" />
          <text x="160" y="18" textAnchor="middle" className="rc-tree-txt is-inv">总异常方差 100%</text>

          <rect x="10" y="60" width="92" height="54" className="rc-tree-node is-bad" />
          <text x="56" y="74" textAnchor="middle" className="rc-tree-txt">PVG 华东流控</text>
          <text x="56" y="92" textAnchor="middle" fontWeight="800" fontSize="15" fill="#d6402b">52%</text>
          <text x="56" y="106" textAnchor="middle" className="rc-tree-sub">MU9802 主贡献</text>

          <rect x="114" y="60" width="92" height="54" className="rc-tree-node is-hot" />
          <text x="160" y="74" textAnchor="middle" className="rc-tree-txt">CAN 雷雨备降</text>
          <text x="160" y="92" textAnchor="middle" fontWeight="800" fontSize="15" fill="#ff7a1a">26%</text>
          <text x="160" y="106" textAnchor="middle" className="rc-tree-sub">CA1301 受影响</text>

          <rect x="218" y="60" width="92" height="54" className="rc-tree-node" />
          <text x="264" y="74" textAnchor="middle" className="rc-tree-txt">常规周转波动</text>
          <text x="264" y="92" textAnchor="middle" fontWeight="800" fontSize="15" fill="#3a3837">22%</text>
          <text x="264" y="106" textAnchor="middle" className="rc-tree-sub">基线正常区间</text>
        </svg>
      </div>
    );
  }

  if (station.chartKind === 'sentinel_valve') {
    return (
      <div style={{ display: 'grid', gap: 7 }}>
        <div className="rc-chart-box">
          <svg className="rc-chart-svg" viewBox="0 0 320 64">
            <rect x="4" y="6" width="124" height="52" fill="#141213" />
            <text x="12" y="24" className="rc-tree-txt is-inv">保留聚合列 · 40%</text>
            <text x="12" y="42" className="rc-tree-sub" fill="#c2f63a">route / delay_avg / p90</text>
            <rect x="132" y="6" width="184" height="52" fill={valveOpen ? '#d1fae5' : '#ffeadb'} stroke={valveOpen ? '#059669' : '#ff7a1a'} strokeWidth="1.5" />
            <text x="142" y="24" className="rc-tree-txt">{valveOpen ? '旁路已全量存证 · 100%' : '裁剪明细列 · 丢 60% (21/35)'}</text>
            <text x="142" y="42" className="rc-tree-sub">gate_change_reason · raw_payload</text>
          </svg>
        </div>
        <div className={`rc-valve-bar ${valveOpen ? 'is-open' : ''}`}>
          <span>{valveOpen ? '● Side-Tap 旁路已开 · 实时冷存' : '▲ 聚合丢明细 · 建议开旁路阀'}</span>
          <button type="button" className="rc-btn is-solid" onClick={onToggleValve}>
            {valveOpen ? '关闭旁路' : '一键开旁路'}
          </button>
        </div>
      </div>
    );
  }

  if (station.chartKind === 'fsm_votes') {
    return (
      <div className="rc-chart-box">
        <div className="rc-vote-table">
          <div className="rc-vote-row">
            <span>MU9802</span>
            <div className="rc-vote-slots">
              <span className="rc-vote-slot is-hit">T-2: 41m</span>
              <span className="rc-vote-slot is-hit">T-1: 46m</span>
              <span className="rc-vote-slot">T0: 待测</span>
            </div>
            <span className="rc-vote-res is-fire">2/3 FIRING</span>
          </div>
          <div className="rc-vote-row">
            <span>CA1301</span>
            <div className="rc-vote-slots">
              <span className="rc-vote-slot is-hit">T-2: 39m</span>
              <span className="rc-vote-slot is-ok">T-1: 24m</span>
              <span className="rc-vote-slot is-hit">T0: 42m</span>
            </div>
            <span className="rc-vote-res is-fire">2/3 FIRING</span>
          </div>
          <div className="rc-vote-row">
            <span>CZ3109</span>
            <div className="rc-vote-slots">
              <span className="rc-vote-slot is-hit">T-2: 31m</span>
              <span className="rc-vote-slot is-ok">T-1: 18m</span>
              <span className="rc-vote-slot is-ok">T0: 15m</span>
            </div>
            <span className="rc-vote-res is-ok">1/3 已消峰</span>
          </div>
        </div>
      </div>
    );
  }

  // knob_alert
  const fpCount = threshold <= 32 ? 1 : 0;
  const tpCount = threshold <= 41 ? 2 : 1;
  const gatePass = tpCount === 2;
  return (
    <div className="rc-knob-box">
      <div className="rc-knob-row">
        <span>延误触发阈值</span>
        <input
          type="range"
          min={25}
          max={45}
          step={1}
          value={threshold}
          onChange={e => onThresholdChange(Number(e.target.value))}
        />
        <b>{threshold} min</b>
      </div>
      <div className="rc-knob-res">
        <span>Golden TP 命中：<b>{tpCount}/2</b></span>
        <span>误报噪声：<b>{fpCount} 条</b></span>
        <em className={gatePass ? 'is-safe' : ''}>
          {gatePass ? '✓ 门禁 PASS · 可发版' : '✕ 漏报 TP · 门禁阻断'}
        </em>
      </div>
    </div>
  );
}

export default function RhineConsoleDemo({ chrome, reduced, onExitDemo }: RhineConsoleDemoProps) {
  const [scenario, setScenario] = useState<ScenarioId>('aviation');
  const [activeIdx, setActiveIdx] = useState<number>(0);
  const [playing, setPlaying] = useState<boolean>(true);
  const [autoPop, setAutoPop] = useState<boolean>(true);
  const [pinnedIds, setPinnedIds] = useState<string[]>([]);
  const [valveOpen, setValveOpen] = useState<boolean>(false);
  const [threshold, setThreshold] = useState<number>(35);
  const [tickCount, setTickCount] = useState<number>(128);

  const stations = scenario === 'aviation' ? AVIATION_STATIONS : RADAR_STATIONS;
  const activeStation = stations[activeIdx] ?? stations[0];

  // 自动脉动巡航：每 3.0 秒推进到下一个工位，带动二维管道里的信号穿梭与图表自动弹出
  useEffect(() => {
    if (!playing) return;
    const timer = window.setInterval(() => {
      setActiveIdx(i => (i + 1) % stations.length);
      setTickCount(n => n + 1);
    }, reduced ? 4500 : 3000);
    return () => window.clearInterval(timer);
  }, [playing, stations.length, reduced]);

  const togglePin = (id: string) => {
    setPinnedIds(list => (list.includes(id) ? list.filter(x => x !== id) : [...list, id].slice(-2)));
  };

  // 要显示的 Pop-Up 列表：当前激活节点（若开启 autoPop）+ 用户钉选节点
  const visiblePopups = useMemo(() => {
    const ids = new Set<string>(pinnedIds);
    if (autoPop) ids.add(activeStation.id);
    return stations.filter(s => ids.has(s.id));
  }, [stations, activeStation.id, pinnedIds, autoPop]);

  // 24 格航线/空域压力矩阵（随 tick 动态呼吸）
  const heatCells = useMemo(() => {
    const base = [0, 1, 2, 1, 3, 2, 1, 0, 1, 2, 4, 3, 2, 1, 1, 2, 0, 1, 2, 4, 3, 1, 0, 1];
    return base.map((v, idx) => {
      if ((idx + activeIdx) % 11 === 0) return Math.min(4, v + 1);
      return v;
    });
  }, [activeIdx]);

  // 动态示波波形
  const oscPoints = useMemo(() => {
    const arr = [42, 38, 46, 40, 34, 28, 36, 44, 22, 14, 32, 38, 26, 18, 34, 42, 30, 24, 36, 40];
    return arr
      .map((_, i) => {
        const shift = arr[(i + activeIdx) % arr.length];
        return `${(i / (arr.length - 1)) * 240},${shift}`;
      })
      .join(' ');
  }, [activeIdx]);

  const fpCount = threshold <= 32 ? 1 : 0;
  const tpCount = threshold <= 41 ? 2 : 1;

  return (
    <div className="rc-shell rh-grain" data-motion={reduced ? 'reduce' : undefined}>
      {/* 顶栏：莱茵生命操作台控制带 */}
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

        <span className="rc-serial">
          <i />
          RL-OP-{String(tickCount).padStart(4, '0')}
        </span>

        <div className="rc-scenario-seg" role="group" aria-label="演示管网">
          <button
            type="button"
            aria-pressed={scenario === 'aviation'}
            onClick={() => { setScenario('aviation'); setActiveIdx(0); setPinnedIds([]); }}
          >
            航空运行风控台
          </button>
          <button
            type="button"
            aria-pressed={scenario === 'radar'}
            onClick={() => { setScenario('radar'); setActiveIdx(0); setPinnedIds([]); }}
          >
            ADS-B 空域雷达台
          </button>
        </div>

        <div className="rc-top-spacer" />

        <div className="rc-transport">
          <button
            type="button"
            className={`rc-btn ${playing ? 'is-orange' : 'is-solid'}`}
            onClick={() => setPlaying(p => !p)}
          >
            {playing ? '❚❚ 暂停流转' : '▶ 启动流转'}
          </button>
          <button
            type="button"
            className="rc-btn"
            onClick={() => { setPlaying(false); setActiveIdx(i => (i - 1 + stations.length) % stations.length); }}
          >
            ← 上一站
          </button>
          <button
            type="button"
            className="rc-btn"
            onClick={() => { setPlaying(false); setActiveIdx(i => (i + 1) % stations.length); }}
          >
            下一站 →
          </button>
          <button
            type="button"
            className="rc-btn"
            aria-pressed={autoPop}
            onClick={() => setAutoPop(v => !v)}
          >
            {autoPop ? '■ 自动弹图 ON' : '□ 自动弹图 OFF'}
          </button>
          {onExitDemo && (
            <button type="button" className="rc-btn" onClick={onExitDemo}>
              切回真实引擎
            </button>
          )}
        </div>
      </header>

      {/* 主操作台 */}
      <div className="rc-body">
        <div className="rc-left">
          {/* 顶部 4 联装莱茵生命仪表看板 */}
          <section className="rc-kpis" aria-label="实时态势仪表看板">
            <div className="rc-kpi">
              <div className="rc-kpi-h">
                <span><i className="is-orange" />01 实时信号示波</span>
                <b className="is-orange">{scenario === 'aviation' ? '39.0 /s' : '142 ACFT'}</b>
              </div>
              <svg className="rc-osc-svg" viewBox="0 0 240 60" preserveAspectRatio="none">
                <line x1="0" y1="20" x2="240" y2="20" stroke="#c9c6c0" strokeDasharray="3 3" strokeWidth="1" />
                <line x1="0" y1="42" x2="240" y2="42" stroke="#c9c6c0" strokeDasharray="3 3" strokeWidth="1" />
                <polyline points={oscPoints} fill="none" stroke="#ff7a1a" strokeWidth="2" />
                <line x1="0" y1="16" x2="240" y2="16" stroke="#d6402b" strokeWidth="1" strokeDasharray="2 2" />
              </svg>
              <div className="rc-kpi-foot">
                <span>CHANNEL A · LIVE FLUX</span>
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
                  <div key={i} className="rc-heat-cell" data-lv={lv} title={`扇区 #${i + 1} 压力等级 L${lv}`} />
                ))}
              </div>
              <div className="rc-kpi-foot">
                <span>24 SECTORS MONITORED</span>
                <em>PVG / CAN 热点</em>
              </div>
            </div>

            <div className="rc-kpi">
              <div className="rc-kpi-h">
                <span><i className="is-lime" />03 门禁与旁路态</span>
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
                <span>SIDE-TAP VALVE</span>
                <em>{valveOpen ? 'OPEN · 已存证' : 'STANDBY'}</em>
              </div>
            </div>

            <div className="rc-kpi">
              <div className="rc-kpi-h">
                <span><i />04 8工位负载柱谱</span>
                <b>ST-{activeStation.no}</b>
              </div>
              <div className="rc-pulse-bars">
                {stations.map((s, idx) => (
                  <div
                    key={s.id}
                    className="rc-pulse-col"
                    data-active={idx === activeIdx || undefined}
                    data-passed={idx < activeIdx || undefined}
                    data-warn={s.alert && idx <= activeIdx || undefined}
                    onClick={() => { setPlaying(false); setActiveIdx(idx); }}
                    title={`跳到 ${s.no} ${s.title}`}
                  >
                    <i style={{ height: `${s.barHeight}%` }} />
                    <small>{s.no}</small>
                  </div>
                ))}
              </div>
              <div className="rc-kpi-foot">
                <span>CLICK BAR TO JUMP</span>
                <em>{activeStation.dir} DECK 0{activeStation.deck}</em>
              </div>
            </div>
          </section>

          {/* 核心：二维 S 形蛇形折返管道操作台面 */}
          <section className="rc-floor" aria-label="二维蛇形数据管网">
            <div className="rc-watermark">RHINE LAB · AUTO</div>
            <div className="rc-ruler-top">
              <span>SERPENTINE 2D CIRCUIT // DECK 01 (L→R) ↴ DECK 02 (R→L) ↳ DECK 03 (L→R)</span>
              <b>当前信号位置：ST-{activeStation.no} · {activeStation.title}</b>
              <span>点任意工位固定对比图 · 无需拖拽画布</span>
            </div>

            <div className="rc-stage">
              {/* SVG 二维折返管道 + 发光行进信号珠 */}
              <svg className="rc-pipes-svg" viewBox="0 0 1000 580" preserveAspectRatio="none">
                {/* 整条 2D 蛇形管路的外壳与核心 */}
                <path d={FULL_SERPENTINE_PATH} className="rc-pipe-casing" />
                <path d={FULL_SERPENTINE_PATH} className="rc-pipe-core" />

                {/* 已流经的管段点亮莱茵信号橙 */}
                {SEGMENT_PATHS.map((d, idx) => {
                  const passed = idx < activeIdx;
                  const currentSeg = idx === activeIdx - 1 || (activeIdx === 0 && idx === 0);
                  return (
                    <g key={idx}>
                      {passed && <path d={d} className="rc-pipe-active" />}
                      {currentSeg && !reduced && (
                        <>
                          <path d={d} className="rc-pipe-flow" />
                          <circle r="6" fill="#ff7a1a" stroke="#141213" strokeWidth="1.5">
                            <animateMotion dur="1.3s" repeatCount="indefinite" path={d} />
                          </circle>
                          <circle r="3" fill="#c2f63a">
                            <animateMotion dur="1.3s" repeatCount="indefinite" path={d} />
                          </circle>
                        </>
                      )}
                    </g>
                  );
                })}

                {/* ST-06 旁路存证支管（开关联动！） */}
                <path d={BYPASS_VALVE_PATH} className={`rc-pipe-bypass ${valveOpen ? 'is-open' : ''}`} />
                <rect x="86" y="390" width="70" height="24" fill={valveOpen ? '#141213' : '#fbfbf9'} stroke={valveOpen ? '#059669' : '#6b6865'} strokeWidth="1.4" />
                <text x="121" y="405" textAnchor="middle" fontSize="9.5" fontFamily="IBM Plex Mono, monospace" fontWeight="700" fill={valveOpen ? '#c2f63a' : '#6b6865'}>
                  {valveOpen ? 'TAP · ON' : 'TAP · OFF'}
                </text>

                {/* 二维折返弯管工程标注 */}
                <text x="946" y="192" textAnchor="end" className="rc-turn-badge">U-TURN R1 ↴</text>
                <text x="54" y="346" textAnchor="start" className="rc-turn-badge">↳ U-TURN L2</text>
                <text x="330" y="62" textAnchor="middle" className="rc-turn-badge">FLOW →</text>
                <text x="660" y="62" textAnchor="middle" className="rc-turn-badge">FLOW →</text>
                <text x="660" y="282" textAnchor="middle" className="rc-turn-badge">← RETURN</text>
                <text x="340" y="282" textAnchor="middle" className="rc-turn-badge">← RETURN</text>
                <text x="510" y="492" textAnchor="middle" className="rc-turn-badge">COMMIT →</text>
              </svg>

              {/* 引线标注 SVG：把每个弹出的分析图表用莱茵 45° 折线连回对应工位 */}
              <svg className="rc-leader-svg" viewBox="0 0 1000 580" preserveAspectRatio="none">
                {visiblePopups.map(st => {
                  const sx = st.xPct * 10;
                  const sy = st.yPct * 5.8;
                  const px = (st.popLeftPct + 16) * 10;
                  const py = (st.popTopPct + 8) * 5.8;
                  const mx = (sx + px) / 2;
                  return (
                    <g key={`lead-${st.id}`}>
                      <polyline
                        points={`${sx},${sy} ${mx},${sy} ${px},${py}`}
                        fill="none"
                        stroke={st.alert ? '#d6402b' : '#ff7a1a'}
                        strokeWidth="1.8"
                        strokeDasharray="4 3"
                      />
                      <circle cx={sx} cy={sy} r="4" fill={st.alert ? '#d6402b' : '#ff7a1a'} stroke="#141213" strokeWidth="1.2" />
                    </g>
                  );
                })}
              </svg>

              {/* 8 个二维排布的莱茵标本盒式工位 */}
              {stations.map((st, idx) => {
                const isActive = idx === activeIdx;
                const isPinned = pinnedIds.includes(st.id);
                return (
                  <div
                    key={st.id}
                    className="rc-station"
                    style={{ left: `${st.xPct}%`, top: `${st.yPct}%` }}
                    data-active={isActive || undefined}
                    data-alert={st.alert || undefined}
                    data-pinned={isPinned || undefined}
                    onClick={() => {
                      setPlaying(false);
                      setActiveIdx(idx);
                    }}
                  >
                    {isActive && <span className="rc-aperture-ring" aria-hidden="true" />}
                    <div className="rc-st-head">
                      <span className="rc-st-no">{st.no}</span>
                      <span className="rc-st-title">{st.title}</span>
                      <span className="rc-st-dir">{st.dir}</span>
                    </div>
                    <div className="rc-st-metrics">
                      <span>{st.metricLabel}</span>
                      <strong>{st.metricValue}</strong>
                    </div>
                    <div className="rc-st-foot">
                      <span>{st.subText}</span>
                      <span className="rc-st-chart-badge">{st.chartBadge}</span>
                    </div>
                  </div>
                );
              })}

              {/* 数据流经节点时自动弹出的知识图谱 / 树状图 Pop-Up 卡片 */}
              {visiblePopups.map(st => {
                const isPinned = pinnedIds.includes(st.id);
                return (
                  <article
                    key={`pop-${st.id}-${scenario}`}
                    className="rc-popup"
                    data-alert={st.alert || undefined}
                    style={{ left: `${st.popLeftPct}%`, top: `${st.popTopPct}%` }}
                  >
                    <header className="rc-pop-head">
                      <span className="rc-pop-tag">ST-{st.no} · POP-UP</span>
                      <strong>{st.chartTitle}</strong>
                      <button
                        type="button"
                        data-on={isPinned || undefined}
                        onClick={() => togglePin(st.id)}
                        title="钉选此图，流转到下一站时保留对比"
                      >
                        {isPinned ? '已钉选' : '钉选'}
                      </button>
                    </header>
                    <div className="rc-pop-body">
                      <p className="rc-pop-insight">{st.insight}</p>
                      <StationChartContent
                        station={st}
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
          </section>
        </div>

        {/* 右侧：工位快速切换 + 实时遥测事件纸带 */}
        <aside className="rc-side">
          <header className="rc-side-head">
            <strong>OPERATION TAPE · 实时脉动</strong>
            <small>{playing ? '● RUNNING' : '❚❚ PAUSED'}</small>
          </header>

          <div className="rc-station-rail" role="group" aria-label="工位直达矩阵">
            {stations.map((s, idx) => (
              <button
                key={s.id}
                type="button"
                className="rc-rail-btn"
                data-active={idx === activeIdx || undefined}
                data-pinned={pinnedIds.includes(s.id) || undefined}
                onClick={() => { setPlaying(false); setActiveIdx(idx); }}
              >
                <span>ST-{s.no}</span>
                <small>{s.shortName}</small>
              </button>
            ))}
          </div>

          <div className="rc-tape">
            {stations.map((s, idx) => (
              <div
                key={`tape-${s.id}`}
                className="rc-tape-item"
                data-active={idx === activeIdx || undefined}
                data-sev={s.alert ? 'alert' : undefined}
                onClick={() => { setPlaying(false); setActiveIdx(idx); }}
              >
                <div className="rc-tape-top">
                  <b>ST-{s.no} · {s.title}</b>
                  <span>{s.chartBadge}</span>
                </div>
                <p>{s.tapeMsg}</p>
              </div>
            ))}
          </div>

          <footer className="rc-side-foot">
            <small>
              ■ 操作台演示说明：数据按二维 S 形管网（Deck 01 → 02 ← 03 →）循环流转，每经过一个工位自动弹出对应结构树 / 分布带 / 归因树 / 旁路阀；点击「钉选」可同屏保留多张图表对比。
            </small>
          </footer>
        </aside>
      </div>

      <footer className="rc-statusbar">
        <span>RHINE LAB OPERATIONS CONSOLE · DEMO MODE</span>
        <span>CIRCUIT: 3-DECK SERPENTINE (2D)</span>
        <span>ACTIVE: ST-{activeStation.no} {activeStation.title}</span>
        <span>POPUPS: {visiblePopups.length}</span>
        <b>POWERED BY RHINE LAB · AUTO</b>
      </footer>
    </div>
  );
}
