import type { MutableRefObject } from 'react';
import type { OpticsSkin, ScenarioId } from './consoleScenarios';

/* ==========================================================================
   DOMAIN-SPECIFIC CENTERPIECES & BOTTOM COCKPIT MODULES
   1. radar     → 空管 PPI 实时扫描雷达 + 垂直下降剖面图 + 航路容量负荷 + ACARS 报文
   2. sentiment → 舆情裂变传播星网 + 正负面情绪双极潮汐 + 热词爆发矩 + 原帖流
   3. aviation  → 莱茵浑仪/550W MOSS 3D 球核 + 六维风险雷达 + 28日置信扇形 + 算子日志
   ========================================================================== */

export const ATC_AIRCRAFT = [
  { id: 'CCA981', angleDeg: 38, dist: 56, fl: 'FL320 ↓', alert: true, vx: -10, vy: 8 },
  { id: 'CES5112', angleDeg: 132, dist: 44, fl: 'FL280 ⟳', alert: true, vx: -6, vy: -9 },
  { id: 'CSN3101', angleDeg: 224, dist: 64, fl: 'FL350', alert: false, vx: 9, vy: -7 },
  { id: 'CPA890', angleDeg: 308, dist: 72, fl: 'FL370', alert: false, vx: 11, vy: 5 },
  { id: 'JAL872', angleDeg: 78, dist: 80, fl: 'FL360', alert: false, vx: -9, vy: 3 },
];

export function AtcRadarCenterpiece({
  selectedEntityId,
  radarSweepRef,
}: {
  selectedEntityId: string;
  radarSweepRef: MutableRefObject<SVGGElement | null>;
}) {
  const cx = 618;
  const cy = 412;
  return (
    <g aria-label="空管 PPI 实时扫描雷达">
      <defs>
        <radialGradient id="atc-scope-bg" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="rgba(0, 255, 136, 0.12)" />
          <stop offset="75%" stopColor="rgba(0, 255, 136, 0.04)" />
          <stop offset="100%" stopColor="rgba(0, 30, 20, 0.45)" />
        </radialGradient>
        <linearGradient id="atc-sweep-wedge" x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopColor="#00ff88" stopOpacity="0.38" />
          <stop offset="100%" stopColor="#00ff88" stopOpacity="0.0" />
        </linearGradient>
      </defs>

      {/* PPI 荧光雷达底盘 + 50/100/150nm 同心测距圈 */}
      <circle cx={cx} cy={cy} r="94" fill="url(#atc-scope-bg)" stroke="#00ff88" strokeOpacity="0.55" strokeWidth="1.4" />
      <circle cx={cx} cy={cy} r="64" fill="none" stroke="#00ff88" strokeOpacity="0.26" strokeDasharray="3 4" />
      <circle cx={cx} cy={cy} r="34" fill="none" stroke="#00ff88" strokeOpacity="0.22" strokeDasharray="2 4" />
      {/* 十字方位基准与航路虚线 */}
      <line x1={cx - 94} y1={cy} x2={cx + 94} y2={cy} stroke="#00ff88" strokeOpacity="0.18" />
      <line x1={cx} y1={cy - 94} x2={cx} y2={cy + 94} stroke="#00ff88" strokeOpacity="0.18" />
      <path d={`M ${cx - 72} ${cy - 44} L ${cx + 12} ${cy + 8} L ${cx + 76} ${cy + 42}`} fill="none" stroke="#00d8ff" strokeOpacity="0.28" strokeDasharray="4 4" />
      <text x={cx} y={cy - 98} textAnchor="middle" fontSize="8" fill="#00ff88" fontFamily="IBM Plex Mono, monospace">N 000° · ZSPD TMA 150NM</text>
      <text x={cx + 68} y={cy - 4} fontSize="7.5" fill="#00ff88" fillOpacity="0.6" fontFamily="IBM Plex Mono, monospace">100NM</text>

      {/* 60fps 旋转荧光扫描臂 + 余辉扇区 */}
      <g ref={el => { radarSweepRef.current = el; }} transform={`translate(${cx}, ${cy}) rotate(0)`}>
        <path d="M 0 0 L 0 -93 A 93 93 0 0 1 62 -69 Z" fill="url(#atc-sweep-wedge)" />
        <line x1="0" y1="0" x2="0" y2="-93" stroke="#00ff88" strokeWidth="1.8" />
      </g>

      {/* 5 架实时雷达目标光点 + 航向速度矢量尾 + 选中锁定方框 */}
      {ATC_AIRCRAFT.map(ac => {
        const rad = ((ac.angleDeg - 90) * Math.PI) / 180;
        const x = cx + Math.cos(rad) * ac.dist;
        const y = cy + Math.sin(rad) * ac.dist;
        const isSel = ac.id === selectedEntityId;
        const color = ac.alert ? '#ff2a3c' : '#00ff88';
        return (
          <g key={ac.id}>
            <line x1={x} y1={y} x2={x + ac.vx} y2={y + ac.vy} stroke={color} strokeWidth="1.2" opacity="0.7" />
            {isSel && (
              <rect
                x={x - 8}
                y={y - 8}
                width="16"
                height="16"
                fill="none"
                stroke="#ffb300"
                strokeWidth="1.4"
                strokeDasharray="3 2"
              />
            )}
            <circle cx={x} cy={y} r={isSel ? 4.2 : 3.2} fill={color} stroke="#040a10" strokeWidth="1" />
            <text x={x + 8} y={y - 2} fontSize="8" fontWeight="700" fill={isSel ? '#ffb300' : color} fontFamily="IBM Plex Mono, monospace">
              {ac.id}
            </text>
            <text x={x + 8} y={y + 7} fontSize="7" fill="#9cd8be" fontFamily="IBM Plex Mono, monospace">
              {ac.fl}
            </text>
          </g>
        );
      })}

      <text x={cx} y={cy + 109} textAnchor="middle" className="rc-svg-label" fill="#00ff88">
        PPI AIRSPACE SCOPE · 142 TARGETS · 2 TCAS ADVISORIES
      </text>
    </g>
  );
}

export function SentimentNetCenterpiece({
  selectedEntityId,
  pulseRingRef,
}: {
  selectedEntityId: string;
  pulseRingRef: MutableRefObject<SVGCircleElement | null>;
}) {
  const cx = 618;
  const cy = 410;
  const hubs = [
    { x: cx - 78, y: cy - 38, label: 'HN #1', pct: '52%', tone: 'bad', r: 16 },
    { x: cx + 76, y: cy - 42, label: 'X / KOL', pct: '26%', tone: 'bad', r: 14 },
    { x: cx + 84, y: cy + 32, label: '知乎/微博', pct: '14%', tone: 'warn', r: 12 },
    { x: cx - 68, y: cy + 44, label: 'arXiv', pct: '8%', tone: 'teal', r: 11 },
    { x: cx + 6, y: cy - 72, label: 'Reddit', pct: '热议', tone: 'warn', r: 10 },
  ];
  return (
    <g aria-label="舆情扩散星网与情绪极性双极仪">
      {/* 扩散传播冲击波同心虚圆 */}
      <circle cx={cx} cy={cy} r="88" fill="none" stroke="var(--rc-border)" strokeDasharray="3 5" />
      <circle cx={cx} cy={cy} r="54" fill="none" stroke="var(--rc-danger)" strokeOpacity="0.22" strokeDasharray="5 4" />
      <circle ref={el => { pulseRingRef.current = el; }} cx={cx} cy={cy} r="36" fill="none" stroke="var(--rc-danger)" strokeWidth="1.5" opacity="0.45" />

      {/* 传播连线 */}
      {hubs.map(h => (
        <line
          key={`link-${h.label}`}
          x1={cx}
          y1={cy}
          x2={h.x}
          y2={h.y}
          stroke={h.tone === 'bad' ? 'var(--rc-danger)' : h.tone === 'teal' ? 'var(--rc-emerald)' : 'var(--rc-accent)'}
          strokeWidth={h.tone === 'bad' ? 1.8 : 1.2}
          strokeDasharray={h.tone === 'bad' ? 'none' : '4 3'}
          opacity="0.72"
        />
      ))}

      {/* 外围平台放大节点 */}
      {hubs.map(h => {
        const fill = h.tone === 'bad' ? 'var(--rc-danger-wash)' : h.tone === 'teal' ? 'var(--rc-emerald-wash)' : 'var(--rc-accent-wash)';
        const stroke = h.tone === 'bad' ? 'var(--rc-danger)' : h.tone === 'teal' ? 'var(--rc-emerald)' : 'var(--rc-accent)';
        return (
          <g key={h.label}>
            <circle cx={h.x} cy={h.y} r={h.r} fill={fill} stroke={stroke} strokeWidth="1.5" />
            <text x={h.x} y={h.y - 1} textAnchor="middle" fontSize="7.5" fontWeight="700" fill="var(--rc-ink)" fontFamily="IBM Plex Mono, monospace">
              {h.label}
            </text>
            <text x={h.x} y={h.y + 8} textAnchor="middle" fontSize="7" fill={stroke} fontFamily="IBM Plex Mono, monospace">
              {h.pct}
            </text>
          </g>
        );
      })}

      {/* 中心话题极化核 */}
      <circle cx={cx} cy={cy} r="28" fill="var(--rc-glass-strong)" stroke="var(--rc-danger)" strokeWidth="2" />
      <text x={cx} y={cy - 4} textAnchor="middle" fontSize="8.5" fontWeight="800" fill="var(--rc-ink)" fontFamily="Noto Sans SC, sans-serif">
        {selectedEntityId}
      </text>
      <text x={cx} y={cy + 9} textAnchor="middle" fontSize="8" fontWeight="700" fill="var(--rc-danger)" fontFamily="IBM Plex Mono, monospace">
        极化 74%
      </text>

      <text x={cx} y={cy + 106} textAnchor="middle" className="rc-svg-label">
        VIRAL PROPAGATION GRAPH · 跨平台发酵星网（正 26% / 负 74%）
      </text>
    </g>
  );
}

interface LogEntry { id: number; t: string; tag: string; text: string; sev?: 'ok' | 'bad'; }

export function DomainBottomCockpit({
  scenario,
  optics,
  valveOpen,
  threshold,
  onThresholdChange,
  logs,
  radarPolyRef,
  fanCurveRef,
}: {
  scenario: ScenarioId;
  optics: OpticsSkin;
  valveOpen: boolean;
  threshold: number;
  onThresholdChange: (v: number) => void;
  logs: LogEntry[];
  radarPolyRef: MutableRefObject<SVGPolygonElement | null>;
  fanCurveRef: MutableRefObject<SVGPolylineElement | null>;
}) {
  const isWandering = optics === 'wandering';

  /* ── 1) 空域雷达专属底部 4 联航电仪表 ───────────────────────────── */
  if (scenario === 'radar') {
    const sectors = [
      { name: 'ZSPD 浦东终端', pct: 91, bad: true },
      { name: 'A461 京沪走廊', pct: 84, bad: true },
      { name: 'W166 华东干线', pct: 62, bad: false },
      { name: 'ZBAA 首都终端', pct: 58, bad: false },
      { name: 'ZGGG 白云终端', pct: 49, bad: false },
    ];
    const tpHit = threshold <= 14 ? 2 : 1;
    return (
      <section className="rc-cockpit" aria-label="空管航电底部仪表舱">
        {/* 01 垂直高度下降剖面图 */}
        <div className="rc-mod">
          <div className="rc-mod-h">
            <span>01 VERTICAL PROFILE · 垂直下降剖面</span>
            <em className="is-bad">CCA981 −14.8m/s</em>
          </div>
          <svg className="rc-fan-svg" viewBox="0 0 300 112" preserveAspectRatio="none">
            {[20, 44, 68, 92].map(y => (
              <line key={y} x1="26" y1={y} x2="292" y2={y} stroke="var(--rc-border)" strokeDasharray="2 3" />
            ))}
            <text x="2" y="23" className="rc-tree-sub">FL380</text>
            <text x="2" y="47" className="rc-tree-sub">FL320</text>
            <text x="2" y="71" className="rc-tree-sub">FL260</text>
            <text x="2" y="95" className="rc-tree-sub">FL200</text>
            {/* 标准进近下滑道（虚线） */}
            <polyline points="28,26 110,34 195,52 288,74" fill="none" stroke="#00ff88" strokeDasharray="4 3" strokeWidth="1.5" opacity="0.7" />
            {/* CCA981 实际急降轨迹 */}
            <polyline points="28,26 98,30 156,42 214,82 288,92" fill="none" stroke="#ff2a3c" strokeWidth="2.4" />
            <circle cx="214" cy="82" r="4" fill="#ff2a3c" stroke="#fff" strokeWidth="1" />
            <text x="214" y="106" textAnchor="middle" className="rc-tree-txt" fill="#ff2a3c">STEEP DIVE -2910 FPM</text>
          </svg>
        </div>

        {/* 02 空域走廊容量负荷 */}
        <div className="rc-mod">
          <div className="rc-mod-h">
            <span>02 SECTOR LOAD · 航路扇区负荷</span>
            <em>5 SECTORS</em>
          </div>
          <div style={{ display: 'grid', alignContent: 'center', gap: 6 }}>
            {sectors.map(s => (
              <div key={s.name} style={{ display: 'grid', gridTemplateColumns: '92px 1fr 34px', alignItems: 'center', gap: 6, font: '600 9.5px/1 var(--rh-f-mono, monospace)' }}>
                <span style={{ color: 'var(--rc-ink-2)' }}>{s.name}</span>
                <div style={{ height: 8, background: 'var(--rc-chart-bg)', border: '1px solid var(--rc-border)' }}>
                  <div style={{ height: '100%', width: `${s.pct}%`, background: s.bad ? 'var(--rc-danger)' : 'var(--rc-accent)' }} />
                </div>
                <b style={{ textAlign: 'right', color: s.bad ? 'var(--rc-danger)' : 'var(--rc-ink)' }}>{s.pct}%</b>
              </div>
            ))}
          </div>
        </div>

        {/* 03 ACARS / ADS-B 实时报文纸带 */}
        <div className="rc-mod">
          <div className="rc-mod-h">
            <span>03 ACARS TELEMETRY · 实时应答报文</span>
            <b>{logs.length} MSG</b>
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

        {/* 04 急降率告警门限控制 */}
        <div className="rc-mod">
          <div className="rc-mod-h">
            <span>04 TCAS THRESHOLD · 急降告警门限</span>
            <em>{tpHit === 2 ? 'NOMINAL' : 'MISS'}</em>
          </div>
          <div className="rc-ctrl-box">
            <div className="rc-ring-kpi">
              <strong>{tpHit}/2 目标锁定 · 142 架在飞</strong>
              <span>黑匣子旁路：{valveOpen ? 'SQUAWK 录制中' : '关闭'}</span>
              <em className={tpHit === 2 ? undefined : 'is-bad'}>
                {tpHit === 2 ? '✓ 急降与盘旋全覆盖' : '✕ 阈值过宽将漏报 CCA981'}
              </em>
            </div>
            <div className="rc-knob-box">
              <div className="rc-knob-row">
                <span>急降线</span>
                <input type="range" min={8} max={18} step={1} value={threshold} onChange={e => onThresholdChange(Number(e.target.value))} />
                <b>-{threshold}m/s</b>
              </div>
            </div>
          </div>
        </div>
      </section>
    );
  }

  /* ── 2) 舆情情报专属底部 4 联情报编辑室仪表 ─────────────────────── */
  if (scenario === 'sentiment') {
    const words = [
      { w: '开源协议', v: 94, tone: 'bad' },
      { w: '良率传闻', v: 82, tone: 'bad' },
      { w: '端侧降价', v: 88, tone: 'teal' },
      { w: 'KOL 实测', v: 71, tone: 'warn' },
      { w: '闭源质疑', v: 66, tone: 'bad' },
      { w: '复现代码', v: 49, tone: 'teal' },
    ];
    const tpHit = threshold <= 265 ? 2 : 1;
    return (
      <section className="rc-cockpit" aria-label="舆情监测底部仪表舱">
        {/* 01 正负面情绪双极潮汐图（0 轴上下镜像！） */}
        <div className="rc-mod">
          <div className="rc-mod-h">
            <span>01 SENTIMENT TIDE · 正负面情绪双极潮汐</span>
            <em className="is-bad">负 74%</em>
          </div>
          <svg className="rc-fan-svg" viewBox="0 0 300 112" preserveAspectRatio="none">
            <line x1="12" y1="54" x2="292" y2="54" stroke="var(--rc-ink)" strokeWidth="1.1" />
            {/* 上半区：正面青绿浪 */}
            <polygon points="12,54 55,44 100,36 145,42 190,32 240,26 290,38 290,54" fill="var(--rc-emerald-wash)" stroke="var(--rc-emerald)" strokeWidth="1.6" />
            {/* 下半区：负面朱红浪 */}
            <polygon points="12,54 55,62 100,68 145,78 190,94 240,104 290,92 290,54" fill="var(--rc-danger-wash)" stroke="var(--rc-danger)" strokeWidth="1.8" />
            <text x="16" y="16" className="rc-tree-txt" fill="var(--rc-emerald)">▲ POSITIVE 正面声量</text>
            <text x="16" y="106" className="rc-tree-txt" fill="var(--rc-danger)">▼ NEGATIVE 负面发酵峰值</text>
          </svg>
        </div>

        {/* 02 突发热词爆发矩 */}
        <div className="rc-mod">
          <div className="rc-mod-h">
            <span>02 KEYWORD BURST · 突发热词爆发矩</span>
            <em>6 TERMS</em>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gridTemplateRows: '1fr 1fr', gap: 5 }}>
            {words.map(k => (
              <div
                key={k.w}
                style={{
                  padding: '5px 7px',
                  border: `1px solid ${k.tone === 'bad' ? 'var(--rc-danger)' : k.tone === 'teal' ? 'var(--rc-emerald)' : 'var(--rc-accent)'}`,
                  background: k.tone === 'bad' ? 'var(--rc-danger-wash)' : k.tone === 'teal' ? 'var(--rc-emerald-wash)' : 'var(--rc-accent-wash)',
                  display: 'grid',
                  alignContent: 'space-between',
                }}
              >
                <b style={{ fontSize: 11, color: 'var(--rc-ink)' }}>{k.w}</b>
                <span style={{ font: '700 10px/1 var(--rh-f-mono, monospace)', color: k.tone === 'bad' ? 'var(--rc-danger)' : k.tone === 'teal' ? 'var(--rc-emerald)' : 'var(--rc-accent)' }}>
                  ↑ {k.v}
                </span>
              </div>
            ))}
          </div>
        </div>

        {/* 03 原帖抓取纸带 */}
        <div className="rc-mod">
          <div className="rc-mod-h">
            <span>03 POST STREAM · 原始情报流</span>
            <b>{logs.length} POST</b>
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

        {/* 04 舆情热度预警阈值 */}
        <div className="rc-mod">
          <div className="rc-mod-h">
            <span>04 CRISIS GATE · 舆情热度预警线</span>
            <em>{tpHit === 2 ? 'SENSITIVE' : 'RELAXED'}</em>
          </div>
          <div className="rc-ctrl-box">
            <div className="rc-ring-kpi">
              <strong>命中 {tpHit}/2 危机 · 正向自动放行</strong>
              <span>原帖留存：{valveOpen ? '20 条已存证' : '未开启'}</span>
              <em className={tpHit === 2 ? undefined : 'is-bad'}>
                {tpHit === 2 ? '✓ 覆盖 #开源协议 & #良率传闻' : '✕ 漏报 #良率传闻 (+265%)'}
              </em>
            </div>
            <div className="rc-knob-box">
              <div className="rc-knob-row">
                <span>增速线</span>
                <input type="range" min={150} max={400} step={15} value={threshold} onChange={e => onThresholdChange(Number(e.target.value))} />
                <b>+{threshold}%/h</b>
              </div>
            </div>
          </div>
        </div>
      </section>
    );
  }

  /* ── 3) 航空风控专属底部 4 联专业仪表（莱茵生命 / 流浪地球） ──────── */
  const fpCount = threshold <= 32 ? 1 : 0;
  const tpCount = threshold <= 41 ? 2 : 1;
  const ringPct = tpCount === 2 ? (fpCount === 0 ? 96 : 84) : 50;
  const ringCirc = 2 * Math.PI * 24;

  return (
    <section className="rc-cockpit" aria-label="底部多维数据驾驶舱">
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
              fill={idx < 2 ? (isWandering ? '#ff2a3c' : '#c43625') : idx < 4 ? (isWandering ? '#ffb300' : '#e06014') : (isWandering ? '#00d8ff' : '#2b7a57')}
              opacity="0.86"
            />
          ))}
          <text x="20" y="31" className="rc-tree-sub" fill={isWandering ? '#ff2a3c' : '#c43625'}>THRESHOLD {threshold}m</text>
        </svg>
      </div>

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
              <input type="range" min={25} max={45} step={1} value={threshold} onChange={e => onThresholdChange(Number(e.target.value))} />
              <b>{threshold}m</b>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
