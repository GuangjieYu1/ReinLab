import { memo, useEffect, useId, useRef, useState } from 'react';
import type { AutoFlowIR, AutomationCockpit } from '../../../../../data/automation-live';
import {
  useCockpitFrame,
  type XRayConductor,
} from '../runtime/xrayConductor';

export interface StreamingChartFeedProps {
  conductor: XRayConductor;
  ir: AutoFlowIR;
  stepOrderByNodeId: Map<string, number>;
  isPausedRef: { current: boolean };
  reduced?: boolean;
  onFocusNode: (nodeId: string) => void;
}

interface FeedCardEntry {
  uid: string;
  seq: number;
  clock: string;
  item: AutomationCockpit.StreamDiagnosticItem;
  isPopIn: boolean;
}

const MAX_FEED_CARDS = 10;
const POPIN_THROTTLE_MS = 2900;

function nowClock(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function shortClock(ts: string | null | undefined): string {
  if (!ts) return nowClock();
  const m = ts.match(/T(\d{2}:\d{2}:\d{2})/);
  return m ? m[1] : ts.slice(0, 8);
}

function toneColor(tone: string | undefined): string {
  if (tone === 'critical') return 'var(--ck-sev-critical)';
  if (tone === 'warn') return 'var(--ck-sev-warn)';
  if (tone === 'ok') return 'var(--ck-sev-ok)';
  if (tone === 'accent') return 'var(--ck-accent)';
  return 'var(--ck-ink-secondary)';
}

function SpectrumChart({
  values,
  thresholdNorm,
  severity,
}: {
  values: number[];
  thresholdNorm?: number;
  severity: 'info' | 'warn';
}) {
  const series = values.length > 0 ? values.slice(-12) : [0.22, 0.36, 0.48, 0.62, 0.44, 0.78, 0.91, 0.56];
  const min = Math.min(0, ...series);
  const max = Math.max(1e-6, ...series);
  const span = Math.max(1e-6, max - min);
  const w = 260;
  const h = 58;
  const padX = 8;
  const baseY = 50;
  const plotH = 40;
  const step = (w - padX * 2) / series.length;
  const barW = Math.max(6, step - 3.5);

  const peakIdx = series.reduce((best, v, idx) => (v > series[best] ? idx : best), 0);
  const thNorm = typeof thresholdNorm === 'number' ? Math.max(0.08, Math.min(0.95, thresholdNorm)) : 0.72;
  const thY = baseY - thNorm * plotH;

  return (
    <svg className="cp-feed-svg" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true">
      <line x1={padX} y1={baseY} x2={w - padX} y2={baseY} stroke="var(--ck-border-strong)" strokeWidth="1" />
      {series.map((v, i) => {
        const norm = Math.max(0.08, (v - min) / span);
        const bh = Math.max(3, norm * plotH);
        const x = padX + i * step + 1.5;
        const y = baseY - bh;
        const isBreach = norm >= thNorm;
        const isPeak = i === peakIdx;
        const fill = isBreach
          ? 'var(--ck-sev-critical)'
          : isPeak
            ? 'var(--ck-accent)'
            : severity === 'warn' && i >= series.length - 3
              ? 'var(--ck-sev-warn)'
              : 'var(--ck-ink-muted)';
        return (
          <g key={i}>
            <rect
              x={x}
              y={y}
              width={barW}
              height={bh}
              fill={fill}
              fillOpacity={isBreach || isPeak ? 0.95 : 0.52}
            />
            {isPeak && (
              <rect x={x} y={Math.max(2, y - 2.5)} width={barW} height="2" fill="var(--ck-accent)" />
            )}
          </g>
        );
      })}
      <line
        x1={padX}
        y1={thY}
        x2={w - padX}
        y2={thY}
        stroke="var(--ck-sev-critical)"
        strokeWidth="1.2"
        strokeDasharray="3 2.5"
      />
      <text
        x={w - padX - 2}
        y={Math.max(9, thY - 2.5)}
        textAnchor="end"
        fontSize="7"
        fontWeight="700"
        fill="var(--ck-sev-critical)"
        fontFamily="var(--ck-font-mono)"
      >
        THRESHOLD
      </text>
    </svg>
  );
}

function TrendChart({
  values,
  baselineSeries,
  thresholdNorm,
}: {
  values: number[];
  baselineSeries?: number[];
  thresholdNorm?: number;
}) {
  const uid = useId().replace(/:/g, '');
  const actual = values.length > 1 ? values.slice(-14) : [18, 22, 26, 21, 34, 42, 38];
  const base =
    baselineSeries && baselineSeries.length > 1
      ? baselineSeries.slice(-actual.length)
      : actual.map((_, i) => {
          const avg = actual.reduce((s, x) => s + x, 0) / actual.length;
          return avg * (0.72 + (i / Math.max(1, actual.length - 1)) * 0.08);
        });

  const all = [...actual, ...base];
  const minV = Math.min(...all);
  const maxV = Math.max(...all);
  const span = Math.max(1e-6, maxV - minV);
  const lo = minV - span * 0.12;
  const hi = maxV + span * 0.16;

  const w = 260;
  const h = 60;
  const padL = 8;
  const padR = 10;
  const padT = 10;
  const padB = 8;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  const xOf = (i: number, len: number) =>
    len <= 1 ? padL + plotW / 2 : padL + (i / (len - 1)) * plotW;
  const yOf = (v: number) => padT + (1 - (v - lo) / (hi - lo)) * plotH;

  const actualPts = actual.map((v, i) => `${xOf(i, actual.length).toFixed(1)},${yOf(v).toFixed(1)}`).join(' ');
  const basePts = base.map((v, i) => `${xOf(i, base.length).toFixed(1)},${yOf(v).toFixed(1)}`).join(' ');
  const areaPts = `${padL},${padT + plotH} ${actualPts} ${xOf(actual.length - 1, actual.length).toFixed(1)},${padT + plotH}`;

  const peakIdx = actual.reduce((best, v, idx) => (v > actual[best] ? idx : best), 0);
  const peakX = xOf(peakIdx, actual.length);
  const peakY = yOf(actual[peakIdx]);
  const peakVal = actual[peakIdx];
  const thY =
    typeof thresholdNorm === 'number'
      ? padT + (1 - Math.max(0.05, Math.min(0.95, thresholdNorm))) * plotH
      : null;

  return (
    <svg className="cp-feed-svg" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id={`cp-ft-grad-${uid}`} x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stopColor="var(--ck-accent)" stopOpacity="0.28" />
          <stop offset="100%" stopColor="var(--ck-accent)" stopOpacity="0.02" />
        </linearGradient>
      </defs>
      <polygon points={areaPts} fill={`url(#cp-ft-grad-${uid})`} />
      {thY !== null && (
        <line
          x1={padL}
          y1={thY}
          x2={w - padR}
          y2={thY}
          stroke="var(--ck-sev-critical)"
          strokeOpacity="0.6"
          strokeWidth="1"
          strokeDasharray="2.5 2.5"
        />
      )}
      <polyline
        points={basePts}
        fill="none"
        stroke="var(--ck-ink-muted)"
        strokeWidth="1.2"
        strokeDasharray="4 3"
      />
      <polyline
        points={actualPts}
        fill="none"
        stroke="var(--ck-accent)"
        strokeWidth="1.9"
        strokeLinejoin="round"
      />
      <circle cx={peakX} cy={peakY} r="3.4" fill="var(--ck-sev-critical)" stroke="var(--ck-bg-panel-strong)" strokeWidth="1" />
      <text
        x={Math.min(w - 28, Math.max(26, peakX))}
        y={Math.max(9, peakY - 4.5)}
        textAnchor="middle"
        fontSize="7.2"
        fontWeight="700"
        fill="var(--ck-sev-critical)"
        fontFamily="var(--ck-font-mono)"
      >
        {Number.isInteger(peakVal) ? String(peakVal) : peakVal.toFixed(1)}
      </text>
    </svg>
  );
}

function WaterfallChart({
  bars,
}: {
  bars: AutomationCockpit.DiagnosticWaterfallBar[];
}) {
  const safeBars =
    bars.length > 0
      ? bars.slice(0, 5)
      : [
          { label: '入站', value: 10, tone: 'neutral' as const },
          { label: '输出', value: 10, tone: 'ok' as const },
        ];
  const maxAbs = Math.max(1, ...safeBars.map(b => Math.abs(b.value)));
  const w = 260;
  const h = 62;
  const padX = 12;
  const baseY = 48;
  const maxBarH = 32;
  const slotW = (w - padX * 2) / safeBars.length;
  const barW = Math.min(44, Math.max(18, slotW - 12));

  return (
    <svg className="cp-feed-svg" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true">
      <line x1={padX - 4} y1={baseY} x2={w - padX + 4} y2={baseY} stroke="var(--ck-border-strong)" strokeWidth="1" />
      {safeBars.map((bar, idx) => {
        const bh = Math.max(5, (Math.abs(bar.value) / maxAbs) * maxBarH);
        const cx = padX + idx * slotW + slotW / 2;
        const x = cx - barW / 2;
        const y = baseY - bh;
        const fill = toneColor(bar.tone === 'neutral' ? undefined : bar.tone);
        const valText =
          bar.value < 0
            ? String(bar.value)
            : Number.isInteger(bar.value)
              ? String(bar.value)
              : bar.value.toFixed(1);
        return (
          <g key={`${bar.label}-${idx}`}>
            <rect
              x={x}
              y={y}
              width={barW}
              height={bh}
              fill={fill}
              fillOpacity={bar.tone === 'neutral' ? 0.72 : 0.88}
              stroke="var(--ck-border-strong)"
              strokeWidth="0.6"
            />
            {idx === safeBars.length - 1 && (
              <rect x={x} y={y} width={barW} height="2.5" fill="var(--ck-accent)" />
            )}
            <text
              x={cx}
              y={Math.max(9, y - 3)}
              textAnchor="middle"
              fontSize="7.4"
              fontWeight="700"
              fill={bar.tone === 'critical' ? 'var(--ck-sev-critical)' : 'var(--ck-ink-primary)'}
              fontFamily="var(--ck-font-mono)"
            >
              {valText}
            </text>
            <text
              x={cx}
              y={58}
              textAnchor="middle"
              fontSize="7"
              fontWeight="600"
              fill="var(--ck-ink-muted)"
              fontFamily="var(--ck-font-mono)"
            >
              {bar.label.slice(0, 6)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function buildSynthesizedCardForNode(
  nodeId: string,
  frame: AutomationCockpit.CockpitFrame,
  ir: AutoFlowIR,
  stepOrderByNodeId: Map<string, number>,
  selectedEntityKey: string | null,
): AutomationCockpit.StreamDiagnosticItem | null {
  const nf = frame.nodeFrames[nodeId];
  if (!nf) return null;
  const spec = ir.nodes.find(n => n.id === nodeId);
  const title = spec?.title || nodeId;
  const stepNo = String(stepOrderByNodeId.get(nodeId) ?? 1).padStart(2, '0');
  const entity =
    (selectedEntityKey ? frame.entities.find(e => e.entityKey === selectedEntityKey) : null) ??
    frame.entities[0] ??
    null;
  const entVal = entity ? nf.entityValues[entity.entityKey] : null;
  const dropped = Math.max(0, nf.inRows - nf.outRows);
  const isCritical = nf.health === 'critical' || entVal?.status === 'critical';
  const isWarn = nf.health === 'warning' || entVal?.status === 'warn';

  if (dropped > 0 && nf.inRows > 0) {
    return {
      id: `live-${nodeId}-${Date.now()}`,
      ts: new Date().toISOString(),
      nodeId,
      ...(entity ? { entityKey: entity.entityKey } : {}),
      severity: isCritical || isWarn ? 'warn' : 'info',
      stepTag: `${stepNo} · ${title.slice(0, 8)}`,
      title: `${title} · 分流漏斗`,
      detail: `${nf.inRows} 条入站，过滤/归并 ${dropped} 条，保留 ${nf.outRows} 条${entity && entVal ? ` · ${entity.label}: ${entVal.display}` : ''}`,
      chartKind: 'waterfall',
      formulaSteps: [
        { label: `入站 ${nf.inRows}`, tone: 'neutral' },
        { label: `-${dropped} 过滤`, tone: dropped > nf.outRows ? 'warn' : 'accent' },
        { label: `${nf.outRows} 输出`, tone: isCritical ? 'critical' : 'accent' },
      ],
      waterfallBars: [
        { label: '入站', value: nf.inRows, tone: 'neutral' },
        { label: '过滤', value: -dropped, tone: 'warn' },
        { label: '输出', value: nf.outRows, tone: isCritical ? 'critical' : 'ok' },
      ],
    };
  }

  const series = nf.sparkline.length >= 3 ? nf.sparkline : [nf.inRows, nf.outRows, Math.max(1, nf.outRows)];
  const useTrend = nf.internals.kind === 'derive' || nf.internals.kind === 'lookup_baseline';

  return {
    id: `live-${nodeId}-${Date.now()}`,
    ts: new Date().toISOString(),
    nodeId,
    ...(entity ? { entityKey: entity.entityKey } : {}),
    severity: isCritical || isWarn ? 'warn' : 'info',
    stepTag: `${stepNo} · ${title.slice(0, 8)}`,
    title: `${title} · 实时算子切面`,
    detail: `${nf.internals.summary || title}${entity && entVal ? ` · ${entity.label}: ${entVal.display}` : ` · ${nf.heroValue}`}`,
    miniSeries: series,
    chartKind: useTrend ? 'trend' : 'spectrum',
    thresholdNorm: isCritical ? 0.68 : 0.78,
    formulaSteps: [
      { label: entity ? entity.label : nf.internals.kind.toUpperCase(), tone: 'neutral' },
      { label: entVal ? entVal.display : nf.heroValue, tone: isCritical ? 'critical' : isWarn ? 'warn' : 'accent' },
      { label: `${nf.outRows} 行`, tone: 'neutral' },
    ],
  };
}

export const StreamingChartFeed = memo(function StreamingChartFeed({
  conductor,
  ir,
  stepOrderByNodeId,
  isPausedRef,
  reduced = false,
  onFocusNode,
}: StreamingChartFeedProps) {
  const frame = useCockpitFrame(conductor);
  const [cards, setCards] = useState<FeedCardEntry[]>([]);
  const [seqCount, setSeqCount] = useState<number>(0);
  const [hoverPaused, setHoverPaused] = useState<boolean>(false);

  const hoverRef = useRef<boolean>(false);
  const seqRef = useRef<number>(0);
  const lastPopTsRef = useRef<number>(0);
  const lastNodeIdRef = useRef<string>('');
  const diagCycleRef = useRef<number>(0);
  const lastFlowKeyRef = useRef<string>('');
  const frameRef = useRef<AutomationCockpit.CockpitFrame | null>(frame);
  const irRef = useRef<AutoFlowIR>(ir);
  const stepMapRef = useRef<Map<string, number>>(stepOrderByNodeId);

  frameRef.current = frame;
  irRef.current = ir;
  stepMapRef.current = stepOrderByNodeId;

  // Seed 3 rich initial cards whenever flow switches or first frame arrives
  useEffect(() => {
    if (!frame) return;
    const flowKey = `${frame.flowDigest}:${frame.runId}`;
    if (lastFlowKeyRef.current === flowKey && cards.length > 0) return;
    lastFlowKeyRef.current = flowKey;

    const initialDiags = frame.streamDiagnostics.slice(0, 4);
    const seeded: FeedCardEntry[] = [];
    for (const item of initialDiags) {
      seqRef.current += 1;
      seeded.push({
        uid: `seed-${seqRef.current}-${item.id}`,
        seq: seqRef.current,
        clock: shortClock(item.ts),
        item,
        isPopIn: false,
      });
    }

    // Ensure at least 3 rich cards on initial load even if backend sent fewer diagnostics
    if (seeded.length < 3) {
      const usedNodes = new Set(seeded.map(c => c.item.nodeId));
      for (const nodeId of Object.keys(frame.nodeFrames)) {
        if (seeded.length >= 3) break;
        if (usedNodes.has(nodeId)) continue;
        const synth = buildSynthesizedCardForNode(
          nodeId,
          frame,
          irRef.current,
          stepMapRef.current,
          conductor.getSelectedEntity(),
        );
        if (synth) {
          seqRef.current += 1;
          seeded.push({
            uid: `seed-${seqRef.current}-${nodeId}`,
            seq: seqRef.current,
            clock: nowClock(),
            item: synth,
            isPopIn: false,
          });
          usedNodes.add(nodeId);
        }
      }
    }

    setCards(seeded.slice(0, MAX_FEED_CARDS));
    setSeqCount(seqRef.current);
    lastPopTsRef.current = performance.now();
    lastNodeIdRef.current = seeded[0]?.item.nodeId ?? '';
  }, [frame, conductor, cards.length]);

  // Subscribe to real 60fps Canvas 2D liquid node excitations -> pop in fresh real chart card!
  useEffect(() => {
    const pushForNode = (excitedNodeId: string) => {
      if (hoverRef.current || isPausedRef.current) return;
      const curFrame = frameRef.current;
      if (!curFrame) return;

      const now = performance.now();
      if (now - lastPopTsRef.current < POPIN_THROTTLE_MS) return;

      // Avoid repeating identical top node back-to-back when other diagnostics exist
      let targetItem: AutomationCockpit.StreamDiagnosticItem | null = null;
      const matching = curFrame.streamDiagnostics.filter(d => d.nodeId === excitedNodeId);
      if (matching.length > 0 && excitedNodeId !== lastNodeIdRef.current) {
        targetItem = matching[diagCycleRef.current % matching.length];
      } else if (curFrame.streamDiagnostics.length > 0 && excitedNodeId === lastNodeIdRef.current) {
        const nextDiag = curFrame.streamDiagnostics[diagCycleRef.current % curFrame.streamDiagnostics.length];
        if (nextDiag.nodeId !== lastNodeIdRef.current) {
          targetItem = nextDiag;
        }
      }

      if (!targetItem) {
        targetItem = buildSynthesizedCardForNode(
          excitedNodeId,
          curFrame,
          irRef.current,
          stepMapRef.current,
          conductor.getSelectedEntity(),
        );
      }
      if (!targetItem && curFrame.streamDiagnostics.length > 0) {
        targetItem = curFrame.streamDiagnostics[diagCycleRef.current % curFrame.streamDiagnostics.length];
      }
      if (!targetItem) return;

      lastPopTsRef.current = now;
      lastNodeIdRef.current = targetItem.nodeId;
      diagCycleRef.current += 1;
      seqRef.current += 1;
      const nextSeq = seqRef.current;
      const entry: FeedCardEntry = {
        uid: `pop-${nextSeq}-${targetItem.nodeId}`,
        seq: nextSeq,
        clock: nowClock(),
        item: targetItem,
        isPopIn: true,
      };
      setSeqCount(nextSeq);
      setCards(prev => [entry, ...prev].slice(0, MAX_FEED_CARDS));
    };

    const unsub = conductor.subscribeNodeExcite(ev => {
      pushForNode(ev.nodeId);
    });

    // Gentle fallback heartbeat if reduced-motion suppresses excitation callbacks
    const fallbackTimer = reduced
      ? window.setInterval(() => {
          const curFrame = frameRef.current;
          if (!curFrame || curFrame.streamDiagnostics.length === 0) return;
          const next = curFrame.streamDiagnostics[diagCycleRef.current % curFrame.streamDiagnostics.length];
          if (next) pushForNode(next.nodeId);
        }, 3600)
      : null;

    return () => {
      unsub();
      if (fallbackTimer !== null) window.clearInterval(fallbackTimer);
    };
  }, [conductor, isPausedRef, reduced]);

  return (
    <section
      className="cp-left-section cp-feed-section"
      aria-label="Streaming Charts Feed"
      onMouseEnter={() => {
        hoverRef.current = true;
        setHoverPaused(true);
      }}
      onMouseLeave={() => {
        hoverRef.current = false;
        setHoverPaused(false);
      }}
    >
      <header className="cp-panel-head">
        <strong className="cp-feed-heading">
          <i className="cp-live-pulse-dot" aria-hidden="true" />
          STREAMING CHARTS · 图谱推流
        </strong>
        <small className="cp-tabular" data-feed-seq={seqCount}>
          {hoverPaused ? '悬停已暂定 · ' : ''}#{seqCount} · {cards.length} 帧
        </small>
      </header>

      <div className="cp-feed-list">
        {cards.length === 0 ? (
          <div className="cp-dock-empty">
            <span>WAITING STREAM</span>
            <small>等待液流触发节点分析卡片</small>
          </div>
        ) : (
          cards.map((entry, idx) => {
            const { item } = entry;
            const isLatest = idx === 0;
            const stepNo = stepMapRef.current.get(item.nodeId);
            const stepBadge =
              item.stepTag ||
              `${stepNo ? String(stepNo).padStart(2, '0') : '00'} · ${item.nodeId.slice(0, 8)}`;
            const chartKind: AutomationCockpit.DiagnosticChartKind =
              item.chartKind ||
              (item.waterfallBars && item.waterfallBars.length > 0
                ? 'waterfall'
                : item.baselineSeries && item.baselineSeries.length > 1
                  ? 'trend'
                  : 'spectrum');

            return (
              <article
                key={entry.uid}
                className="cp-feed-card"
                data-latest={isLatest || undefined}
                data-old={!isLatest || undefined}
                data-popin={entry.isPopIn && isLatest ? 'true' : undefined}
                data-sev={item.severity}
                onClick={() => {
                  if (item.entityKey) conductor.selectEntity(item.entityKey);
                  onFocusNode(item.nodeId);
                }}
              >
                <header className="cp-feed-head">
                  <span className="cp-feed-tag">{stepBadge}</span>
                  <strong title={item.title}>{item.title}</strong>
                  <time className="cp-feed-time cp-tabular">{entry.clock}</time>
                </header>

                <div className="cp-feed-body">
                  <p className="cp-feed-insight" title={item.detail}>
                    {item.detail}
                  </p>

                  {item.formulaSteps && item.formulaSteps.length > 0 && (
                    <div className="cp-formula-strip">
                      {item.formulaSteps.slice(0, 4).map((step, sIdx) => (
                        <span key={`${step.label}-${sIdx}`} className="cp-formula-item">
                          {sIdx > 0 && <i className="cp-formula-arr">→</i>}
                          <span className="cp-formula-chip" data-tone={step.tone ?? 'neutral'}>
                            {step.label}
                          </span>
                        </span>
                      ))}
                    </div>
                  )}

                  <div className="cp-feed-chart-box">
                    {chartKind === 'waterfall' ? (
                      <WaterfallChart bars={item.waterfallBars ?? []} />
                    ) : chartKind === 'trend' ? (
                      <TrendChart
                        values={item.miniSeries ?? []}
                        baselineSeries={item.baselineSeries}
                        thresholdNorm={item.thresholdNorm}
                      />
                    ) : (
                      <SpectrumChart
                        values={item.miniSeries ?? []}
                        thresholdNorm={item.thresholdNorm}
                        severity={item.severity}
                      />
                    )}
                  </div>
                </div>
              </article>
            );
          })
        )}
      </div>
    </section>
  );
});

export default StreamingChartFeed;
