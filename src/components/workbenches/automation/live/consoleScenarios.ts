export type ScenarioId = 'aviation' | 'radar' | 'sentiment';
export type OpticsSkin = 'rhine' | 'wandering' | 'atc' | 'editorial';
export type NodeId = 'n1' | 'n2' | 'n3a' | 'n3b' | 'n4a' | 'n4b' | 'n5' | 'n6' | 'tap' | 'n7' | 'n8';
export type EdgeKey =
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

export interface EntityTrace {
  id: string;
  col2: string;
  col3: string;
  col4: string;
  status: 'fire' | 'suppr' | 'ok';
  statusLabel: string;
  perNode: Record<NodeId, { left: string; right: string; tone?: 'bad' | 'orange' | 'lime' }>;
  pipeTag: Partial<Record<EdgeKey, string>>;
}

export interface StationNode {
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

export interface ScenarioConfig {
  id: ScenarioId;
  tabLabel: string;
  defaultSkin: OpticsSkin;
  brandTitle: string;
  brandSub: string;
  tickerBadge: string;
  xrayHeading: string;
  xraySub: string;
  emergencyTitle: string;
  emergencySummary: string;
  thresholdLabel: string;
  thresholdUnit: string;
  thresholdMin: number;
  thresholdMax: number;
  thresholdDefault: number;
  tickerItems: { bold: string; text: string; em: string; tone?: 'bad' | 'lime' }[];
  entities: EntityTrace[];
  nodes: Record<NodeId, StationNode>;
}

const TIMING: Record<NodeId, { xPct: number; yPct: number; tStart: number; tEnd: number; emitFeed: boolean; isTapVault?: boolean }> = {
  n1: { xPct: 12, yPct: 14.3, tStart: 0.0, tEnd: 0.46, emitFeed: true },
  n2: { xPct: 34, yPct: 14.3, tStart: 1.20, tEnd: 1.74, emitFeed: true },
  n3a: { xPct: 62, yPct: 8.3, tStart: 2.70, tEnd: 3.24, emitFeed: true },
  n3b: { xPct: 62, yPct: 26.6, tStart: 2.74, tEnd: 3.28, emitFeed: false },
  n4a: { xPct: 84, yPct: 8.3, tStart: 4.00, tEnd: 4.54, emitFeed: true },
  n4b: { xPct: 84, yPct: 26.6, tStart: 4.04, tEnd: 4.58, emitFeed: false },
  n5: { xPct: 76, yPct: 50, tStart: 5.90, tEnd: 6.44, emitFeed: true },
  n6: { xPct: 34, yPct: 50, tStart: 7.32, tEnd: 7.84, emitFeed: true },
  tap: { xPct: 17, yPct: 66.3, tStart: 8.60, tEnd: 9.10, emitFeed: false, isTapVault: true },
  n7: { xPct: 28, yPct: 87.3, tStart: 9.20, tEnd: 9.74, emitFeed: true },
  n8: { xPct: 80, yPct: 87.3, tStart: 10.60, tEnd: 11.18, emitFeed: true },
};

function makeNode(
  id: NodeId,
  rest: Omit<StationNode, 'id' | 'xPct' | 'yPct' | 'tComputeStart' | 'tComputeEnd' | 'emitFeed' | 'isTapVault'>,
): StationNode {
  const tm = TIMING[id];
  return {
    id,
    xPct: tm.xPct,
    yPct: tm.yPct,
    tComputeStart: tm.tStart,
    tComputeEnd: tm.tEnd,
    emitFeed: tm.emitFeed,
    isTapVault: tm.isTapVault,
    ...rest,
  };
}

export const SCENARIOS: Record<ScenarioId, ScenarioConfig> = {
  /* ── 1. ✈️ 空域实时雷达监控台（ATC / Avionics Radar） ──────────────── */
  radar: {
    id: 'radar',
    tabLabel: '✈ 空域雷达',
    defaultSkin: 'atc',
    brandTitle: 'ATC · RADAR',
    brandSub: 'ADS-B AIRSPACE MONITOR',
    tickerBadge: '◉ ADS-B 1090MHz LIVE',
    xrayHeading: 'FLIGHT STRIPS · 电子进程单',
    xraySub: '点选目标在雷达上锁定',
    emergencyTitle: '空域紧急态势：CCA981 持续急降 (-14.8m/s) + ZSPD 终端区盘旋拥挤',
    emergencySummary: '主干多帧航迹仲裁与右侧 TCAS 急诊轨同时确认异常机动。可在下方实时调整下降率预警阈值并确认管制放行。',
    thresholdLabel: '急降告警线',
    thresholdUnit: 'm/s',
    thresholdMin: 8,
    thresholdMax: 18,
    thresholdDefault: 12,
    tickerItems: [
      { bold: 'CCA981', text: 'A350 FL320 ZSPD', em: 'VS −14.8 m/s (TCAS)', tone: 'bad' },
      { bold: 'CES5112', text: 'B789 FL280 A461', em: 'HOLDING · 盘旋 18m', tone: 'bad' },
      { bold: 'CSN3101', text: 'A321 FL350 ZGGG', em: '单帧跳变已滤除', tone: 'lime' },
      { bold: 'CPA890', text: 'B77W FL370 VHHH', em: '巡航平稳 SKIP', tone: 'lime' },
      { bold: 'SECTOR A461', text: '京沪走廊负荷', em: '84% HIGH' },
      { bold: 'SQUAWK TAP', text: '原始应答帧冷存', em: '142 FRAMES OK', tone: 'lime' },
    ],
    entities: [
      {
        id: 'CCA981', col2: 'A350·ZSPD', col3: 'FL320', col4: '-14.8m/s', status: 'fire', statusLabel: '急降红灯',
        perNode: {
          n1: { left: '1090MHz', right: '780A12 · 15s', tone: 'orange' },
          n2: { left: 'WGS84', right: '31.14°N 121.8°E', tone: 'lime' },
          n3a: { left: '标准剖面', right: '-9.5 vs -14.8', tone: 'bad' },
          n3b: { left: 'ZSPD负荷', right: '91% 饱和', tone: 'orange' },
          n4a: { left: '急降偏离', right: '-5.3m/s JUMP', tone: 'bad' },
          n4b: { left: '间距压缩', right: '11.2km 偏紧', tone: 'orange' },
          n5: { left: '态势归因', right: 'ZSPD 进近流控', tone: 'bad' },
          n6: { left: '字段审计', right: 'squawk=4211', tone: 'orange' },
          tap: { left: '雷达原帧', right: '已入黑匣子库', tone: 'lime' },
          n7: { left: '连续帧确认', right: '[●-14][●-15][·]', tone: 'bad' },
          n8: { left: '空管席告警', right: 'TCAS 重点跟踪', tone: 'bad' },
        },
        pipeTag: {
          e_1_2: 'CCA981 FL320',
          e_2_3a: 'VS -14.8m/s',
          e_3a_4a: '超降率 +5.3',
          e_4a_8_jump: 'TCAS JUMP CCA981!',
          e_4a_5_merge: 'ZSPD 终端区',
          e_6_tap_bypass: 'SQUAWK 存档',
          e_6_7_turn: '2/3 帧命中',
          e_7_8: 'TCAS ALERT',
        },
      },
      {
        id: 'CES5112', col2: 'B789·A461', col3: 'FL280', col4: '盘旋18m', status: 'fire', statusLabel: '等待告警',
        perNode: {
          n1: { left: '1090MHz', right: '781C44 · 15s', tone: 'orange' },
          n2: { left: 'WGS84', right: '32.40°N 119.6°E', tone: 'lime' },
          n3a: { left: '垂直速度', right: '-2.1m/s 稳定', tone: 'lime' },
          n3b: { left: 'A461负荷', right: '84% 拥挤!', tone: 'bad' },
          n4a: { left: '急降偏离', right: '0.0 正常', tone: 'lime' },
          n4b: { left: '盘旋圈数', right: '3 圈 · 超时!', tone: 'bad' },
          n5: { left: '态势归因', right: '浦东流控等待', tone: 'orange' },
          n6: { left: '字段审计', right: 'squawk=2105', tone: 'orange' },
          tap: { left: '雷达原帧', right: '已入黑匣子库', tone: 'lime' },
          n7: { left: '连续帧确认', right: '[●3圈][●3圈][·]', tone: 'bad' },
          n8: { left: '空管席告警', right: '油量/等待提示', tone: 'bad' },
        },
        pipeTag: {
          e_1_2: 'CES5112 FL280',
          e_2_3b: 'A461 负荷 84%',
          e_3b_4b: 'HOLDING 3圈',
          e_4b_5_merge: '浦东等待区',
          e_7_8: 'HOLD ALERT',
        },
      },
      {
        id: 'CSN3101', col2: 'A321·ZGGG', col3: 'FL350', col4: '跳变滤除', status: 'suppr', statusLabel: '1/3 消噪',
        perNode: {
          n1: { left: '1090MHz', right: '7809B1 · 15s', tone: 'lime' },
          n2: { left: 'WGS84', right: '24.80°N 113.4°E', tone: 'lime' },
          n3a: { left: '标准剖面', right: '单帧毛刺 -13m/s', tone: 'orange' },
          n3b: { left: 'ZGGG负荷', right: '49% 畅通', tone: 'lime' },
          n4a: { left: '急降偏离', right: '瞬时跳变', tone: 'orange' },
          n4b: { left: '扇区间距', right: '28km 充裕', tone: 'lime' },
          n5: { left: '态势归因', right: '盲区应答抖动', tone: 'lime' },
          n6: { left: '字段审计', right: 'squawk=1200', tone: 'lime' },
          tap: { left: '雷达原帧', right: '常规留存', tone: 'lime' },
          n7: { left: '连续帧确认', right: '[●-13][○0][○0]', tone: 'lime' },
          n8: { left: '空管席告警', right: '已静默消噪', tone: 'lime' },
        },
        pipeTag: { e_1_2: 'CSN3101 FL350', e_6_7_turn: '1/3 雷达噪点', e_7_8: '已消噪 ✓' },
      },
      {
        id: 'CPA890', col2: 'B77W·VHHH', col3: 'FL370', col4: '0.0m/s', status: 'ok', statusLabel: 'SKIP 巡航',
        perNode: {
          n1: { left: '1090MHz', right: '7801F9 · 15s', tone: 'lime' },
          n2: { left: '巡航直通', right: '走 SKIP 通道', tone: 'lime' },
          n3a: { left: '平飞跳过', right: 'BYPASSED', tone: 'lime' },
          n3b: { left: '平飞跳过', right: 'BYPASSED', tone: 'lime' },
          n4a: { left: '平飞跳过', right: 'BYPASSED', tone: 'lime' },
          n4b: { left: '平飞跳过', right: 'BYPASSED', tone: 'lime' },
          n5: { left: '平飞跳过', right: 'BYPASSED', tone: 'lime' },
          n6: { left: '平飞跳过', right: 'BYPASSED', tone: 'lime' },
          tap: { left: '黑匣子库', right: '低频抽样', tone: 'lime' },
          n7: { left: '平飞汇入', right: '[0][0][0] 稳态', tone: 'lime' },
          n8: { left: '空管席告警', right: 'CRUISE NORMAL', tone: 'lime' },
        },
        pipeTag: { e_1_2: 'CPA890 FL370', e_2_7_skip: 'SKIP 平飞巡航 ✓', e_7_8: 'NORMAL ✓' },
      },
    ],
    nodes: {
      n1: makeNode('n1', {
        no: '01', title: 'ADS-B 应答帧接入', kindTag: '1090MHz',
        chartKind: 'tree_split', chartTitle: '实时空域高度层分流树 (142架)',
        insight: '公开 ADS-B 广播帧按高度层自动拆树：巡航层 104 架、进近下降层 32 架、低空通航 6 架。',
        miniBars: [{ h: 94, cls: 'is-lime' }, { h: 72, cls: 'is-orange' }, { h: 48, cls: 'is-bad' }, { h: 24 }],
        logTag: 'ADS-B', logText: '142 transponders synced (ZSPD/ZBAA/ZGGG)', logSev: 'ok',
      }),
      n2: makeNode('n2', {
        no: '02', title: '航迹去噪 & 扇区分流', kindTag: 'FORK',
        chartKind: 'waterfall', chartTitle: '信号去噪瀑布 & 三路路由',
        insight: '剔除 3 帧地面静止与 2 帧高度跳变后，平飞目标走 SKIP，下降/拥挤扇区进 A+B 双通道。',
        miniBars: [{ h: 96 }, { h: 22, cls: 'is-orange' }, { h: 14, cls: 'is-bad' }, { h: 88, cls: 'is-lime' }],
        logTag: 'TRACK', logText: '142->137 clean tracks · CPA890 -> SKIP', logSev: 'ok',
      }),
      n3a: makeNode('n3a', {
        no: '03A', title: '标准下降剖面基线', kindTag: 'BRANCH A',
        chartKind: 'band', chartTitle: '常规进近下滑道 vs 实时下降率',
        insight: 'CCA981 下降率 −14.8m/s 击穿常规进近包络（−9.5m/s），触发重点高度追踪。',
        miniBars: [{ h: 35 }, { h: 42 }, { h: 92, cls: 'is-bad' }, { h: 66, cls: 'is-orange' }],
        logTag: 'PROF-A', logText: 'CCA981 VS=-14.8m/s > normal glide(-9.5)', logSev: 'bad',
      }),
      n3b: makeNode('n3b', {
        no: '03B', title: '航路扇区密度基线', kindTag: 'BRANCH B',
        chartKind: 'yield_bar', chartTitle: '主干航路实时容量负荷',
        insight: 'ZSPD 终端区达 91% 饱和，京沪 A461 走廊达 84% 高负荷，CES5112 进入盘旋等待。',
        miniBars: [{ h: 91, cls: 'is-bad' }, { h: 84, cls: 'is-orange' }, { h: 52, cls: 'is-lime' }],
        logTag: 'SECT-B', logText: 'ZSPD 91% saturated · A461 84% high load',
      }),
      n4a: makeNode('n4a', {
        no: '04A', title: '垂直急降率算子', kindTag: 'TCAS JUMP',
        chartKind: 'xray_hist', chartTitle: '垂直速度变形链 + 下降率频谱',
        insight: 'CCA981 连续偏离 −5.3m/s，同步触发最右侧红色 TCAS 急诊直通轨向空管席预警！',
        alert: true,
        miniBars: [{ h: 22 }, { h: 40 }, { h: 64, cls: 'is-orange' }, { h: 98, cls: 'is-bad' }],
        logTag: 'TCAS', logText: 'CCA981 -14.8m/s -> JUMP express rail', logSev: 'bad',
      }),
      n4b: makeNode('n4b', {
        no: '04B', title: '等待盘旋圈数算子', kindTag: 'BRANCH B',
        chartKind: 'yield_bar', chartTitle: '终端区盘旋等待计数',
        insight: '识别出 4 架处于 ZSPD Holding Pattern 等待航线，CES5112 已盘旋 3 圈。',
        miniBars: [{ h: 80, cls: 'is-orange' }, { h: 55 }, { h: 35 }],
        logTag: 'HOLD', logText: 'CES5112 holding 3 loops (18min) over ZSPD',
      }),
      n5: makeNode('n5', {
        no: '05', title: '空域态势汇流归因', kindTag: 'MERGE',
        chartKind: 'attr_tree', chartTitle: '空域异常态势归因树',
        insight: '双路在 R1 合流收敛：64% 为 ZSPD 进近流控盘旋，24% 侧风复飞，12% 常规改航。',
        miniBars: [{ h: 92, cls: 'is-bad' }, { h: 54, cls: 'is-orange' }, { h: 30 }],
        logTag: 'MERGE', logText: 'airspace root cause: ZSPD flow control 64%',
      }),
      n6: makeNode('n6', {
        no: '06', title: '应答机编码哨兵阀', kindTag: 'BYPASS',
        chartKind: 'sentinel_valve', chartTitle: 'squawk 编码防丢审计 & 旁路阀',
        insight: '扇区聚合将裁剪原始 squawk 编码与尾号，开启旁路阀实时写入本地航迹冷库。',
        alert: true,
        miniBars: [{ h: 42 }, { h: 86, cls: 'is-orange' }, { h: 90, cls: 'is-lime' }],
        logTag: 'SQUAWK', logText: 'bypass preserving raw squawk & callsign', logSev: 'ok',
      }),
      tap: makeNode('tap', {
        no: 'TAP', title: '黑匣子原始帧库', kindTag: 'VAULT',
        chartKind: 'sentinel_valve', chartTitle: '原始 ADS-B 黑匣子旁路库',
        insight: '100% 原始 1090MHz 报文与 squawk 编码零延迟落盘，可随时回溯任意 1 秒航迹。',
        miniBars: [{ h: 88, cls: 'is-lime' }, { h: 88, cls: 'is-lime' }, { h: 88, cls: 'is-lime' }],
        logTag: 'BOX', logText: 'archived 142 raw ADS-B frames (WGS84)', logSev: 'ok',
      }),
      n7: makeNode('n7', {
        no: '07', title: '多帧连续性仲裁器', kindTag: 'FSM',
        chartKind: 'fsm_votes', chartTitle: '连续 3 帧抗抖确认矩阵',
        insight: '排除 CSN3101 单帧雷达盲区假急降，确认 CCA981 与 CES5112 真实连续异常。',
        miniBars: [{ h: 95, cls: 'is-bad' }, { h: 90, cls: 'is-bad' }, { h: 30, cls: 'is-lime' }],
        logTag: 'FSM', logText: 'confirmed 2 active tracks · dropped 1 glitch', logSev: 'bad',
      }),
      n8: makeNode('n8', {
        no: '08', title: '空管席态势预警台', kindTag: 'ALERT',
        chartKind: 'knob_alert', chartTitle: '空域告警阈值与态势输出',
        insight: '输出 2 条空域高负荷态势通知，已附带实时坐标、高度剖面与回放深链。',
        alert: true,
        miniBars: [{ h: 96, cls: 'is-bad' }, { h: 90, cls: 'is-bad' }, { h: 20, cls: 'is-lime' }],
        logTag: 'ATC', logText: '2 airspace advisories pushed to Inbox', logSev: 'bad',
      }),
    },
  },

  /* ── 2. 📰 舆情与 AI 情报监测台（Editorial Intelligence Desk） ─────────── */
  sentiment: {
    id: 'sentiment',
    tabLabel: '📰 舆情情报',
    defaultSkin: 'editorial',
    brandTitle: 'SIGNAL · INTEL',
    brandSub: 'PUBLIC OPINION & AI PULSE',
    tickerBadge: '■ BREAKING INTEL',
    xrayHeading: 'HOT TOPICS · 突发舆情透视榜',
    xraySub: '点选话题追踪发酵全链',
    emergencyTitle: '舆情危机预警：「#开源协议争议」负面极化 74% · 热度增速 +340%/h',
    emergencySummary: 'HN 热榜、X 核心开发者与中文技术社区同步出现负面情绪共振，主干与右侧突发跳线双确认。可在此调高热度阈值或查看旁路原帖。',
    thresholdLabel: '热度增速阈',
    thresholdUnit: '%/h',
    thresholdMin: 150,
    thresholdMax: 400,
    thresholdDefault: 240,
    tickerItems: [
      { bold: '#开源协议争议', text: 'HN #1 · X 1.4k转', em: '负面 74% (+340%/h)', tone: 'bad' },
      { bold: '#新芯片良率传闻', text: '供应链论坛发酵', em: '负面 62% (+265%/h)', tone: 'bad' },
      { bold: '#论文复现存疑', text: 'arXiv / Reddit', em: '单帖争议已收敛', tone: 'lime' },
      { bold: '#端侧模型降价', text: '正面好评 86%', em: '正面爆发 SKIP', tone: 'lime' },
      { bold: 'RAW POSTS TAP', text: '原帖与评论留存', em: '20 THREADS SAVED', tone: 'lime' },
    ],
    entities: [
      {
        id: '#开源协议', col2: 'HN+X+知乎', col3: '+340%', col4: '负 74%', status: 'fire', statusLabel: '危机发酵',
        perNode: {
          n1: { left: '抓取原帖', right: '86 帖 · 4 平台', tone: 'orange' },
          n2: { left: '去水军/重帖', right: '留存 74 真实帖', tone: 'lime' },
          n3a: { left: '7日基线', right: '+340% 破 3σ!', tone: 'bad' },
          n3b: { left: '情绪极性', right: '负面 74% 极化', tone: 'bad' },
          n4a: { left: '扩散增速', right: '4.4x JUMP!', tone: 'bad' },
          n4b: { left: 'KOL 放大', right: '11 位大V转发', tone: 'orange' },
          n5: { left: '传播归因', right: 'HN首发→X引爆', tone: 'bad' },
          n6: { left: '评论裁剪', right: '丢 20 条原评论', tone: 'orange' },
          tap: { left: '原帖证据库', right: '20 条原帖已存', tone: 'lime' },
          n7: { left: '跨平台共振', right: '[HN●][X●][知乎●]', tone: 'bad' },
          n8: { left: '舆情处置', right: '发公关红灯简报', tone: 'bad' },
        },
        pipeTag: {
          e_1_2: '#开源协议 · 86帖',
          e_2_3a: '热度 +340%/h',
          e_2_3b: '负面极化 74%',
          e_4a_8_jump: '突发公关 JUMP!',
          e_4a_5_merge: 'HN→X 传播链',
          e_6_tap_bypass: '存 20 条原评论',
          e_7_8: '3平台共振 红灯',
        },
      },
      {
        id: '#良率传闻', col2: '论坛+微博', col3: '+265%', col4: '负 62%', status: 'fire', statusLabel: '待核实',
        perNode: {
          n1: { left: '抓取原帖', right: '42 帖 · 3 平台', tone: 'orange' },
          n2: { left: '去水军/重帖', right: '留存 31 真实帖', tone: 'lime' },
          n3a: { left: '7日基线', right: '+265% 越界', tone: 'bad' },
          n3b: { left: '情绪极性', right: '负面 62% 偏空', tone: 'orange' },
          n4a: { left: '扩散增速', right: '3.6x 高速', tone: 'bad' },
          n4b: { left: '信源可信度', right: '匿名信源 34%', tone: 'orange' },
          n5: { left: '传播归因', right: '财经自媒体搬运', tone: 'orange' },
          n6: { left: '原文裁剪', right: '丢原始截图链', tone: 'orange' },
          tap: { left: '原帖证据库', right: '已存溯源链接', tone: 'lime' },
          n7: { left: '跨平台共振', right: '[坛●][微●][X○]', tone: 'bad' },
          n8: { left: '舆情处置', right: '推送核实预警', tone: 'bad' },
        },
        pipeTag: { e_1_2: '#良率传闻 · 42帖', e_2_3a: '+265%/h', e_4a_5_merge: '自媒体搬运链', e_7_8: '2平台共振' },
      },
      {
        id: '#论文复现', col2: 'arXiv+RD', col3: '+120%', col4: '中 48%', status: 'suppr', statusLabel: '已收敛',
        perNode: {
          n1: { left: '抓取原帖', right: '19 帖 · 2 平台', tone: 'lime' },
          n2: { left: '去水军/重帖', right: '留存 18 真实帖', tone: 'lime' },
          n3a: { left: '7日基线', right: '+120% 轻度', tone: 'orange' },
          n3b: { left: '情绪极性', right: '理性讨论 52%', tone: 'lime' },
          n4a: { left: '扩散增速', right: '1.8x 放缓', tone: 'lime' },
          n4b: { left: '作者回应', right: '已补权重/代码', tone: 'lime' },
          n5: { left: '传播归因', right: '学术圈内讨论', tone: 'lime' },
          n6: { left: '评论裁剪', right: '无关键丢失', tone: 'lime' },
          tap: { left: '原帖证据库', right: '归档备查', tone: 'lime' },
          n7: { left: '跨平台共振', right: '[RD●][X○][知○]', tone: 'lime' },
          n8: { left: '舆情处置', right: '不打扰 · 进周报', tone: 'lime' },
        },
        pipeTag: { e_1_2: '#论文复现 · 19帖', e_6_7_turn: '作者已回应', e_7_8: '自动降噪 ✓' },
      },
      {
        id: '#模型降价', col2: '全网好评', col3: '+290%', col4: '正 86%', status: 'ok', statusLabel: '正面快通',
        perNode: {
          n1: { left: '抓取原帖', right: '112 帖 · 正向', tone: 'lime' },
          n2: { left: '正向分流', right: '走 SKIP 喜报线', tone: 'lime' },
          n3a: { left: '跳过负面查', right: 'BYPASSED', tone: 'lime' },
          n3b: { left: '跳过负面查', right: 'BYPASSED', tone: 'lime' },
          n4a: { left: '跳过负面查', right: 'BYPASSED', tone: 'lime' },
          n4b: { left: '跳过负面查', right: 'BYPASSED', tone: 'lime' },
          n5: { left: '跳过负面查', right: 'BYPASSED', tone: 'lime' },
          n6: { left: '跳过负面查', right: 'BYPASSED', tone: 'lime' },
          tap: { left: '原帖证据库', right: '收录精选好评', tone: 'lime' },
          n7: { left: '直达汇总', right: '正面占比 86%', tone: 'lime' },
          n8: { left: '舆情处置', right: '收录正面简报', tone: 'lime' },
        },
        pipeTag: { e_1_2: '#模型降价 正86%', e_2_7_skip: 'SKIP 正面喜报 ✓', e_7_8: 'POSITIVE ✓' },
      },
    ],
    nodes: {
      n1: makeNode('n1', {
        no: '01', title: '多平台情报采集', kindTag: 'CRAWL',
        chartKind: 'tree_split', chartTitle: '全网信源实时分流树 (259帖)',
        insight: '实时汇聚 HN / arXiv / X / 知乎原帖：技术争议 147 帖、产品利好 112 帖。',
        miniBars: [{ h: 92, cls: 'is-bad' }, { h: 74, cls: 'is-orange' }, { h: 86, cls: 'is-lime' }, { h: 40 }],
        logTag: 'FEED', logText: 'pulled 259 posts (HN 64 / X 118 / arXiv 24 / ZH 53)', logSev: 'ok',
      }),
      n2: makeNode('n2', {
        no: '02', title: '水军清洗 & 极性分流', kindTag: 'FORK',
        chartKind: 'waterfall', chartTitle: '去水军/重复搬运瀑布图',
        insight: '剔除 24 条机器人搬运帖后分三路：负面风险进 A+B 深度研判，正面好评走 SKIP 快通。',
        miniBars: [{ h: 95 }, { h: 28, cls: 'is-orange' }, { h: 12, cls: 'is-bad' }, { h: 84, cls: 'is-lime' }],
        logTag: 'CLEAN', logText: 'filtered 24 bot reposts · #模型降价 -> SKIP', logSev: 'ok',
      }),
      n3a: makeNode('n3a', {
        no: '03A', title: '7日声量基线对照', kindTag: 'VOLUME',
        chartKind: 'band', chartTitle: '7日正常讨论声量带 vs 突发突刺',
        insight: '「#开源协议争议」增速 +340%/h 远超 7 日正常讨论包络，呈现指数级起量。',
        miniBars: [{ h: 28 }, { h: 36 }, { h: 94, cls: 'is-bad' }, { h: 78, cls: 'is-orange' }],
        logTag: 'VOL-A', logText: '#开源协议 velocity +340%/h (>3 sigma)', logSev: 'bad',
      }),
      n3b: makeNode('n3b', {
        no: '03B', title: '情感极性打分器', kindTag: 'POLARITY',
        chartKind: 'yield_bar', chartTitle: '各话题正负面情绪净值',
        insight: '「#开源协议争议」负面占比高达 74%，情绪明显倒向质疑与抵制。',
        miniBars: [{ h: 74, cls: 'is-bad' }, { h: 62, cls: 'is-orange' }, { h: 86, cls: 'is-lime' }],
        logTag: 'SENT-B', logText: '#开源协议 negative polarity hit 74%',
      }),
      n4a: makeNode('n4a', {
        no: '04A', title: '爆发斜率与危机算子', kindTag: 'CRISIS JUMP',
        chartKind: 'xray_hist', chartTitle: '热度增速推导 + 危机分布谱',
        insight: '声量与负面极性双重破线，沿最右侧红色危机跳线直推公关值班席！',
        alert: true,
        miniBars: [{ h: 20 }, { h: 45 }, { h: 72, cls: 'is-orange' }, { h: 98, cls: 'is-bad' }],
        logTag: 'CRISIS', logText: '#开源协议 triggered JUMP fast alert', logSev: 'bad',
      }),
      n4b: makeNode('n4b', {
        no: '04B', title: 'KOL 节点放大率算子', kindTag: 'AMPLIFY',
        chartKind: 'yield_bar', chartTitle: '核心传播节点权重',
        insight: '11 位高粉技术 KOL 参与转发评论，二级扩散系数达 4.4x。',
        miniBars: [{ h: 88, cls: 'is-orange' }, { h: 64 }, { h: 42 }],
        logTag: 'KOL', logText: '11 key accounts amplified thread (4.4x)',
      }),
      n5: makeNode('n5', {
        no: '05', title: '跨平台传播链归因', kindTag: 'MERGE',
        chartKind: 'attr_tree', chartTitle: '舆情发酵来源归因树',
        insight: '溯源显示 52% 发酵源于 HN 置顶帖，26% 源于 X 截图二创，22% 为中文社区搬运。',
        miniBars: [{ h: 90, cls: 'is-bad' }, { h: 55, cls: 'is-orange' }, { h: 38 }],
        logTag: 'ORIGIN', logText: 'origin tree: HN 52% -> X 26% -> CN 22%',
      }),
      n6: makeNode('n6', {
        no: '06', title: '原帖防丢哨兵阀', kindTag: 'BYPASS',
        chartKind: 'sentinel_valve', chartTitle: '聚合口原帖正文丢失审计 & 旁路阀',
        insight: '话题汇总会压扁 20 条高价值一线开发者原评，打开旁路阀零损耗留存原始帖子。',
        alert: true,
        miniBars: [{ h: 38 }, { h: 88, cls: 'is-orange' }, { h: 92, cls: 'is-lime' }],
        logTag: 'TAP', logText: 'sentinel archived 20 raw critical comments', logSev: 'ok',
      }),
      tap: makeNode('tap', {
        no: 'TAP', title: '原帖证据冷存库', kindTag: 'ARCHIVE',
        chartKind: 'sentinel_valve', chartTitle: 'TAP-01 原始帖文与快照库',
        insight: '完整保存原帖 URL、发布时间与核心评论，供公关/产品复盘直接引用。',
        miniBars: [{ h: 86, cls: 'is-lime' }, { h: 86, cls: 'is-lime' }, { h: 86, cls: 'is-lime' }],
        logTag: 'SAVE', logText: 'saved 20 verbatim threads to local CAS', logSev: 'ok',
      }),
      n7: makeNode('n7', {
        no: '07', title: '3 平台共振仲裁器', kindTag: 'FSM',
        chartKind: 'fsm_votes', chartTitle: '跨平台 2/3 共振确认矩阵',
        insight: '过滤单平台小范围吐槽（#论文复现），确认「#开源协议争议」已形成三平台共振。',
        miniBars: [{ h: 96, cls: 'is-bad' }, { h: 86, cls: 'is-orange' }, { h: 30, cls: 'is-lime' }],
        logTag: 'SYNC', logText: '3/3 platform resonance confirmed (#开源协议)', logSev: 'bad',
      }),
      n8: makeNode('n8', {
        no: '08', title: '情报简报 & 预警出口', kindTag: 'BRIEF',
        chartKind: 'knob_alert', chartTitle: '舆情阈值旋钮与简报推发',
        insight: '已生成带原始评论引用的危机简报推入站内信，可实时拨动热度阈值验证过滤效果。',
        alert: true,
        miniBars: [{ h: 94, cls: 'is-bad' }, { h: 80, cls: 'is-orange' }, { h: 25, cls: 'is-lime' }],
        logTag: 'BRIEF', logText: 'dispatched 2 intel crisis briefs to Inbox', logSev: 'bad',
      }),
    },
  },

  /* ── 3. 🛫 航空运行与收益风控台（Rhine Lab / Wandering Earth） ──────── */
  aviation: {
    id: 'aviation',
    tabLabel: '🛫 航空风控',
    defaultSkin: 'rhine',
    brandTitle: 'AUTO · RHINE',
    brandSub: 'RHINE LAB INSTRUMENT',
    tickerBadge: '▪ RHINE TELEMETRY',
    xrayHeading: 'ENTITY X-RAY · 单体数据透视',
    xraySub: '点选航班追踪全链算值',
    emergencyTitle: '紧急事态：MU9802 / CA1301 双通道确认越界（2/3 FIRING）',
    emergencySummary: '主干 2/3 窗口水流与右侧 JUMP 急诊流汇聚确认红灯告警。你可以直接在此试调阈值并验证门禁，确认后水流恢复持续运行。',
    thresholdLabel: '延误触发阈',
    thresholdUnit: 'm',
    thresholdMin: 25,
    thresholdMax: 45,
    thresholdDefault: 35,
    tickerItems: [
      { bold: 'MU9802', text: 'PVG-SZX', em: '46m (+32m FIRING)', tone: 'bad' },
      { bold: 'CA1301', text: 'CAN-PEK', em: '42m (+28m · RASK −9.2%)', tone: 'bad' },
      { bold: 'CZ3109', text: 'PEK-SHA', em: '1/3 SUPPRESSED', tone: 'lime' },
      { bold: 'HO1251', text: 'SHA-CKG', em: '16m SKIP FAST-PATH', tone: 'lime' },
      { bold: 'TAP-01', text: '旁路冷存', em: '21 RAW ROWS ARCHIVED' },
      { bold: 'GATE', text: '发版门禁', em: 'GOLDEN TP 2/2 · PASS', tone: 'lime' },
    ],
    entities: [
      {
        id: 'MU9802', col2: 'PVG-SZX', col3: '46m', col4: '+32m', status: 'fire', statusLabel: '2/3 红灯',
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
          e_6_tap_bypass: 'TAP +21行',
          e_6_7_turn: '投票 [● ● ·]',
          e_7_8: '2/3 FIRING',
        },
      },
      {
        id: 'CA1301', col2: 'CAN-PEK', col3: '42m', col4: '+28m', status: 'fire', statusLabel: '2/3 红灯',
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
        pipeTag: { e_1_2: 'CA1301 · 42m', e_2_3b: 'RASK −9.2%', e_4a_5_merge: 'CAN 雷雨', e_7_8: '2/3 FIRING' },
      },
      {
        id: 'CZ3109', col2: 'PEK-SHA', col3: '31m', col4: '+17m', status: 'suppr', statusLabel: '1/3 消峰',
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
        pipeTag: { e_1_2: 'CZ3109 · 31m', e_6_7_turn: '投票 [● ○ ○]', e_7_8: '已消峰 ✓' },
      },
      {
        id: 'HO1251', col2: 'SHA-CKG', col3: '16m', col4: '+2m', status: 'ok', statusLabel: 'SKIP 快通',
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
        pipeTag: { e_1_2: 'HO1251 · 16m', e_2_7_skip: 'SKIP HO1251 16m ✓', e_7_8: 'NORMAL ✓' },
      },
    ],
    nodes: {
      n1: makeNode('n1', {
        no: '01', title: '航班与收益源接入', kindTag: 'INGEST',
        chartKind: 'tree_split', chartTitle: '源数据实时分流树 (39条)',
        insight: '入站观测立刻按业务域拆树：延误流 35 条（3 条主力干线），收益流 4 条。',
        miniBars: [{ h: 90, cls: 'is-orange' }, { h: 72, cls: 'is-orange' }, { h: 64, cls: 'is-bad' }, { h: 30, cls: 'is-lime' }],
        logTag: 'INGEST', logText: 'batch #39 rows (delay 35 / rask 4)', logSev: 'ok',
      }),
      n2: makeNode('n2', {
        no: '02', title: '清洗对齐 & 分流闸', kindTag: 'FORK',
        chartKind: 'waterfall', chartTitle: '清洗损耗瀑布 & 三路分发',
        insight: '拦截 3 条脏记录后水流一分为三：延误 A、收益 B 与低险 SKIP 快通线。',
        miniBars: [{ h: 95 }, { h: 25, cls: 'is-orange' }, { h: 15, cls: 'is-bad' }, { h: 86, cls: 'is-lime' }],
        logTag: 'FORK', logText: 'clean 39->36 · split A/B + SKIP(HO1251)', logSev: 'ok',
      }),
      n3a: makeNode('n3a', {
        no: '03A', title: '28日延误基线', kindTag: 'BRANCH A',
        chartKind: 'band', chartTitle: '28日延误置信带 vs 实时突刺',
        insight: '阴影带为 28 日 P10–P90 包络；MU9802 (46m) 与 CA1301 (42m) 击穿上界。',
        miniBars: [{ h: 32 }, { h: 40 }, { h: 88, cls: 'is-bad' }, { h: 96, cls: 'is-bad' }, { h: 48 }],
        logTag: 'BASE-A', logText: 'MU9802(46m) & CA1301(42m) > P90(26m)', logSev: 'bad',
      }),
      n3b: makeNode('n3b', {
        no: '03B', title: '航线收益基线', kindTag: 'BRANCH B',
        chartKind: 'yield_bar', chartTitle: '并行支路 B · 座公里收益对照',
        insight: '与延误支路并发计算：CAN-PEK 受备降影响收益折损 −9.2%。',
        miniBars: [{ h: 76, cls: 'is-lime' }, { h: 68, cls: 'is-lime' }, { h: 46, cls: 'is-orange' }],
        logTag: 'BASE-B', logText: 'RASK CAN-PEK -9.2% (baseline 0.46)',
      }),
      n4a: makeNode('n4a', {
        no: '04A', title: '延误偏离算子', kindTag: 'JUMP SRC',
        chartKind: 'xray_hist', chartTitle: '数值变形链 + 偏离频谱分布',
        insight: 'MU9802 (46−14=+32m) 触发极值，同步沿最外侧 JUMP 急诊轨直奔出口！',
        alert: true,
        miniBars: [{ h: 25 }, { h: 42 }, { h: 62, cls: 'is-orange' }, { h: 98, cls: 'is-bad' }, { h: 84, cls: 'is-bad' }],
        logTag: 'JUMP', logText: 'MU9802 46-14=+32m -> express rail ST-08', logSev: 'bad',
      }),
      n4b: makeNode('n4b', {
        no: '04B', title: 'RASK 偏离算子', kindTag: 'BRANCH B',
        chartKind: 'yield_bar', chartTitle: '收益偏离评分与汇流准备',
        insight: '收益权重随 R1 右弯管与延误流无缝汇合进入归因树。',
        miniBars: [{ h: 70 }, { h: 58 }, { h: 48, cls: 'is-orange' }],
        logTag: 'OP-B', logText: 'yield_score merged into R1 manifold',
      }),
      n5: makeNode('n5', {
        no: '05', title: '双路汇流归因聚合', kindTag: 'MERGE',
        chartKind: 'attr_tree', chartTitle: '延误+收益双路根因归因树',
        insight: '双路在 R1 合流后建树：52% 源于 PVG 流控，26% 源于 CAN 雷雨备降。',
        miniBars: [{ h: 95, cls: 'is-bad' }, { h: 52, cls: 'is-orange' }, { h: 36 }],
        logTag: 'MERGE', logText: 'attribution: PVG 52% + CAN 26% = 78%',
      }),
      n6: makeNode('n6', {
        no: '06', title: '信息防丢哨兵阀', kindTag: 'BYPASS',
        chartKind: 'sentinel_valve', chartTitle: '聚合口列丢失审计 & 旁路开关',
        insight: '检测到 gate_change_reason 被裁剪（丢 60%）；绿支管同步分流进 TAP 冷库。',
        alert: true,
        miniBars: [{ h: 40 }, { h: 86, cls: 'is-orange' }, { h: 86, cls: 'is-lime' }],
        logTag: 'TAP', logText: 'sentinel caught 21/35 dropped -> TAP-01', logSev: 'ok',
      }),
      tap: makeNode('tap', {
        no: 'TAP', title: '旁路冷存库', kindTag: 'VAULT',
        chartKind: 'sentinel_valve', chartTitle: 'TAP-01 旁路冷存状态',
        insight: '旁路支管与主干解耦，原始明细随绿色支流零延迟入库。',
        miniBars: [{ h: 88, cls: 'is-lime' }, { h: 88, cls: 'is-lime' }, { h: 88, cls: 'is-lime' }],
        logTag: 'VAULT', logText: 'archived 21 raw payload rows (gzip CAS)', logSev: 'ok',
      }),
      n7: makeNode('n7', {
        no: '07', title: '2/3 滑动窗口仲裁', kindTag: 'FSM',
        chartKind: 'fsm_votes', chartTitle: '2/3 滑窗状态机投票矩阵',
        insight: 'CZ3109 单拍毛刺被静默消峰；MU9802 / CA1301 连续两拍命中转 FIRING。',
        miniBars: [{ h: 95, cls: 'is-bad' }, { h: 95, cls: 'is-bad' }, { h: 35, cls: 'is-lime' }],
        logTag: 'FSM', logText: '2/3 FIRING x2 · suppressed CZ3109 (1/3)', logSev: 'bad',
      }),
      n8: makeNode('n8', {
        no: '08', title: '站内紧急风控出口', kindTag: 'ALERT',
        chartKind: 'knob_alert', chartTitle: '紧急事态处置 & 阈值门禁试算',
        insight: '主干与右侧 JUMP 急诊流汇聚确认 2 条红灯预警，门禁守住 Golden TP 2/2。',
        alert: true,
        miniBars: [{ h: 96, cls: 'is-bad' }, { h: 92, cls: 'is-bad' }, { h: 20, cls: 'is-lime' }],
        logTag: 'ALERT', logText: 'dispatched 2 inbox risk cards (TP 2/2)', logSev: 'bad',
      }),
    },
  },
};
