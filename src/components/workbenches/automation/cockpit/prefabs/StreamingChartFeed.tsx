import { memo, useId } from 'react';
import type { AutomationCockpit } from '../../../../../data/automation-live';
import {
  usePopupFeed,
  type PopupAlertItem,
  type XRayConductor,
} from '../runtime/xrayConductor';

export interface StreamingChartFeedProps {
  conductor: XRayConductor;
  stepOrderByNodeId: Map<string, number>;
  onFocusNode: (nodeId: string) => void;
}

const SENTINEL_RE = /sentinel|drop|旁路|丢弃|裁剪|漏斗|归并|防丢/i;
const CRIT_RE = /critical|crit|急降|越界|越限|危机|红灯|严重|breach|alert/i;

function classifyAlertTone(item: PopupAlertItem): 'critical' | 'warn' | 'sentinel' {
  const text = `${item.title} ${item.detail}`;
  if (SENTINEL_RE.test(text) && item.chartKind === 'waterfall') return 'sentinel';
  if (
    item.formulaSteps?.some(s => s.tone === 'critical') ||
    CRIT_RE.test(text)
  ) {
    return 'critical';
  }
  if (SENTINEL_RE.test(text)) return 'sentinel';
  return 'warn';
}

function alertToneLabel(tone: 'critical' | 'warn' | 'sentinel'): string {
  if (tone === 'critical') return 'CRIT';
  if (tone === 'sentinel') return 'SENTINEL';
  return 'WARN';
}

function shortClock(ts: string | null | undefined): string {
  if (!ts) return '--:--:--';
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

/**
 * Event-Driven Anomaly & Warning Pop-ups Feed (`异常与预警推流 · ALERT POP-UPS`).
 *
 * Subscribes strictly to `usePopupFeed(conductor)` populated by backend SSE
 * `frame.popupAlerts` (zero fake routine timer spam; pops ONLY real rule breaches,
 * escalations, metric spikes, and sentinel drops).
 */
export const StreamingChartFeed = memo(function StreamingChartFeed({
  conductor,
  stepOrderByNodeId,
  onFocusNode,
}: StreamingChartFeedProps) {
  const popupFeed = usePopupFeed(conductor);
  const { items, latestSeq } = popupFeed;

  return (
    <section
      className="cp-left-section cp-feed-section"
      aria-label="异常与预警推流 Alert Pop-ups"
    >
      <header className="cp-panel-head">
        <strong className="cp-feed-heading">
          <i className="cp-live-pulse-dot is-alert" aria-hidden="true" />
          异常与预警推流 · ALERT POP-UPS
        </strong>
        <span className="cp-feed-meta-right">
          <em className="cp-feed-policy-pill">同图覆盖 · ≤3 槽</em>
          <small className="cp-tabular" data-feed-seq={latestSeq}>
            #{latestSeq}
          </small>
        </span>
      </header>

      <div className="cp-feed-list">
        {items.length === 0 ? (
          <div className="cp-dock-empty cp-feed-calm">
            <span>当前管网平稳 · 0 条新预警</span>
            <small>仅在规则越界、指标突变或哨兵告警时实时弹出</small>
          </div>
        ) : (
          items.map((item, idx) => {
            const isLatest = idx === 0;
            const alertTone = classifyAlertTone(item);
            const stepNo = stepOrderByNodeId.get(item.nodeId);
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
                key={item.slotKey}
                className="cp-feed-card"
                data-slot-key={item.slotKey}
                data-pop-seq={item.popSeq}
                data-update-count={item.updateCount}
                data-latest={isLatest || undefined}
                data-old={!isLatest || undefined}
                data-popin={item.isNew ? 'true' : undefined}
                data-alert-tone={alertTone}
                data-sev={item.severity}
                onClick={() => {
                  if (item.entityKey) conductor.selectEntity(item.entityKey);
                  onFocusNode(item.nodeId);
                }}
              >
                {/* Lightweight in-place overwrite flash overlay keyed by popSeq (never unmounts outer card!) */}
                <span key={item.popSeq} className="cp-feed-overwrite-flash" aria-hidden="true" />

                <header className="cp-feed-head">
                  <span className="cp-alert-level-pill" data-tone={alertTone}>
                    {alertToneLabel(alertTone)}
                  </span>
                  <span className="cp-feed-tag">{stepBadge}</span>
                  <strong title={item.title}>{item.title}</strong>
                  {item.updateCount > 1 && (
                    <span
                      className="cp-feed-overwrite-badge cp-tabular"
                      title={`同类型图表已原地覆盖更新 ${item.updateCount} 次`}
                    >
                      ×{item.updateCount}
                    </span>
                  )}
                  <time className="cp-feed-time cp-tabular">{shortClock(item.poppedAt || item.ts)}</time>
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
