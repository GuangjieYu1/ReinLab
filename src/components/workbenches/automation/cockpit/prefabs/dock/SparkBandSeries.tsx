import { useId, useState, type MouseEvent } from 'react';
import type { AutomationCockpit } from '../../../../../../data/automation-live';

export interface SparkBandSeriesProps {
  data: AutomationCockpit.SparkBandData;
  theme: AutomationCockpit.CockpitTheme;
  selectedEntityKey: string | null;
  onSelectEntity?: (entityKey: string) => void;
}

export default function SparkBandSeries({
  data,
  theme,
  selectedEntityKey,
  onSelectEntity,
}: SparkBandSeriesProps) {
  const uid = useId().replace(/:/g, '');
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const pal = theme.resolvedPalette;
  const focused = selectedEntityKey ?? data.focusedEntityId ?? null;
  const series = data.series;

  if (!series || series.length === 0) {
    return (
      <div className="cp-dock-empty">
        <span>{data.currentLabel || '—'}</span>
        <small>等待序列采样数据</small>
      </div>
    );
  }

  const allVals: number[] = [];
  for (const pt of series) {
    allVals.push(pt.value);
    if (typeof pt.baseline === 'number') allVals.push(pt.baseline);
    if (typeof pt.upper === 'number') allVals.push(pt.upper);
    if (typeof pt.lower === 'number') allVals.push(pt.lower);
  }
  if (typeof data.breachThreshold === 'number') allVals.push(data.breachThreshold);

  const rawMin = Math.min(...allVals);
  const rawMax = Math.max(...allVals);
  const span = Math.max(1e-6, rawMax - rawMin);
  const pad = span * 0.14;
  const minV = rawMin - pad;
  const maxV = rawMax + pad;

  const w = 300;
  const h = 98;
  const padL = 8;
  const padR = 8;
  const padT = 10;
  const padB = 14;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  const xOf = (idx: number) =>
    series.length === 1 ? padL + plotW / 2 : padL + (idx / (series.length - 1)) * plotW;
  const yOf = (v: number) => padT + (1 - (v - minV) / (maxV - minV)) * plotH;

  const linePts = series.map((pt, i) => `${xOf(i).toFixed(1)},${yOf(pt.value).toFixed(1)}`).join(' ');
  const areaPts = `${padL},${padT + plotH} ${linePts} ${xOf(series.length - 1).toFixed(1)},${padT + plotH}`;

  const hasBaseline = series.some(pt => typeof pt.baseline === 'number');
  const baselinePts = hasBaseline
    ? series
        .map((pt, i) => {
          const bv = typeof pt.baseline === 'number' ? pt.baseline : pt.value;
          return `${xOf(i).toFixed(1)},${yOf(bv).toFixed(1)}`;
        })
        .join(' ')
    : null;

  const hasBand = series.some(pt => typeof pt.upper === 'number' && typeof pt.lower === 'number');
  const bandPoly = hasBand
    ? [
        ...series.map((pt, i) => `${xOf(i).toFixed(1)},${yOf(pt.upper ?? pt.value).toFixed(1)}`),
        ...[...series]
          .reverse()
          .map((pt, revI) => {
            const origI = series.length - 1 - revI;
            return `${xOf(origI).toFixed(1)},${yOf(pt.lower ?? pt.value).toFixed(1)}`;
          }),
      ].join(' ')
    : null;

  const threshY = typeof data.breachThreshold === 'number' ? yOf(data.breachThreshold) : null;
  const lastIdx = series.length - 1;
  const lastPt = series[lastIdx];
  const prevPt = series.length > 1 ? series[lastIdx - 1] : null;
  const computedDelta =
    data.deltaLabel ||
    (prevPt
      ? (() => {
          const diff = lastPt.value - prevPt.value;
          const sign = diff > 0 ? '+' : '';
          return `${sign}${Math.abs(diff) >= 10 ? diff.toFixed(0) : diff.toFixed(1)}`;
        })()
      : undefined);
  const lastX = xOf(lastIdx);
  const lastY = yOf(lastPt.value);
  const lastBreach =
    typeof data.breachThreshold === 'number' && lastPt.value >= data.breachThreshold;

  const handleMouseMove = (e: MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || series.length === 0) return;
    const relX = ((e.clientX - rect.left) / rect.width) * w;
    const frac = Math.max(0, Math.min(1, (relX - padL) / Math.max(1, plotW)));
    const idx = Math.round(frac * (series.length - 1));
    setHoverIdx(idx);
  };

  const hoveredPt = hoverIdx !== null && series[hoverIdx] ? series[hoverIdx] : null;
  const hoveredX = hoverIdx !== null ? xOf(hoverIdx) : 0;
  const hoveredY = hoveredPt ? yOf(hoveredPt.value) : 0;

  return (
    <div className="cp-dock-body cp-spark-band">
      <div className="cp-dock-kpi-strip">
        <span className="cp-dock-live-lead">
          <i className="cp-dock-live-dot" aria-hidden="true" />
          <strong className="cp-tabular">{data.currentLabel}</strong>
        </span>
        {computedDelta && (
          <span
            className="cp-dock-delta cp-tabular"
            data-neg={computedDelta.startsWith('-') ? 'true' : undefined}
          >
            {computedDelta}
          </span>
        )}
        {data.unit && <em className="cp-dock-unit">{data.unit}</em>}
      </div>

      <svg
        className="cp-dock-svg"
        viewBox={`0 0 ${w} ${h}`}
        preserveAspectRatio="none"
        onMouseMove={handleMouseMove}
        onMouseLeave={() => setHoverIdx(null)}
      >
        <defs>
          <linearGradient id={`cp-sb-fill-${uid}`} x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor={pal.accentPrimary} stopOpacity="0.26" />
            <stop offset="100%" stopColor={pal.accentPrimary} stopOpacity="0.02" />
          </linearGradient>
        </defs>

        {/* Horizontal gridlines */}
        {[0.25, 0.5, 0.75].map(frac => {
          const gy = padT + plotH * frac;
          return (
            <line
              key={frac}
              x1={padL}
              y1={gy}
              x2={w - padR}
              y2={gy}
              stroke={pal.borderSubtle}
              strokeDasharray="2 3"
            />
          );
        })}

        {/* Confidence / baseline envelope */}
        {bandPoly ? (
          <polygon className="cp-svg-smooth" points={bandPoly} fill={pal.accentSecondary} fillOpacity="0.14" />
        ) : (
          <polygon className="cp-svg-smooth" points={areaPts} fill={`url(#cp-sb-fill-${uid})`} />
        )}

        {/* Baseline polyline */}
        {baselinePts && (
          <polyline
            className="cp-svg-smooth"
            points={baselinePts}
            fill="none"
            stroke={pal.textMuted}
            strokeWidth="1.2"
            strokeDasharray="4 3"
          />
        )}

        {/* Breach threshold line with non-overlapping left-edge pill */}
        {threshY !== null && (
          <g>
            <line
              x1={padL}
              y1={threshY}
              x2={w - padR}
              y2={threshY}
              stroke={pal.statusCritical}
              strokeWidth="1.2"
              strokeDasharray="3 3"
            />
            {(() => {
              const label = `TH ${data.breachThreshold}${data.unit ?? ''}`;
              const pillW = Math.max(36, label.length * 5.2 + 8);
              const pillY = Math.max(2, threshY - 11);
              return (
                <>
                  <rect
                    x={padL + 1}
                    y={pillY}
                    width={pillW}
                    height="10.5"
                    fill={pal.bgSurface}
                    fillOpacity="0.92"
                    stroke={pal.statusCritical}
                    strokeWidth="0.8"
                  />
                  <text
                    x={padL + 5}
                    y={pillY + 8}
                    textAnchor="start"
                    fontSize="7"
                    fontWeight="700"
                    fill={pal.statusCritical}
                    fontFamily="var(--cp-font-mono, monospace)"
                  >
                    {label}
                  </text>
                </>
              );
            })()}
          </g>
        )}

        {/* Main series line */}
        <polyline
          className="cp-svg-smooth"
          points={linePts}
          fill="none"
          stroke={pal.accentPrimary}
          strokeWidth="2"
          strokeLinejoin="round"
        />

        {/* Points: breaches + selected entity */}
        {series.map((pt, idx) => {
          if (idx === lastIdx) return null;
          const px = xOf(idx);
          const py = yOf(pt.value);
          const isSel = Boolean(focused && pt.entityKey && pt.entityKey === focused);
          const isBreach =
            typeof data.breachThreshold === 'number' && pt.value >= data.breachThreshold;
          if (!isSel && !isBreach && series.length > 14) return null;
          return (
            <g
              key={`${pt.ts}-${idx}`}
              style={{ cursor: pt.entityKey && onSelectEntity ? 'pointer' : 'default' }}
              onClick={() => pt.entityKey && onSelectEntity?.(pt.entityKey)}
            >
              {isSel && (
                <circle
                  cx={px}
                  cy={py}
                  r="6.5"
                  fill="none"
                  stroke={pal.statusWarn}
                  strokeWidth="1.3"
                  strokeDasharray="2 2"
                />
              )}
              <circle
                className="cp-svg-smooth"
                cx={px}
                cy={py}
                r={isSel ? 3.8 : isBreach ? 3.3 : 2.3}
                fill={isBreach ? pal.statusCritical : isSel ? pal.statusWarn : pal.accentPrimary}
                stroke={pal.bgSurface}
                strokeWidth="1"
              />
            </g>
          );
        })}

        {/* Glowing pulsing live leading head dot at rightmost latest timestamp */}
        <g
          className="cp-live-head"
          style={{
            transform: `translate(${lastX.toFixed(1)}px, ${lastY.toFixed(1)}px)`,
            transition: 'transform 420ms cubic-bezier(0.22, 1, 0.36, 1)',
            cursor: lastPt.entityKey && onSelectEntity ? 'pointer' : 'default',
          }}
          onClick={() => lastPt.entityKey && onSelectEntity?.(lastPt.entityKey)}
        >
          <circle
            className="cp-live-head-ring"
            cx={0}
            cy={0}
            r="6.5"
            fill="none"
            stroke={lastBreach ? pal.statusCritical : pal.accentPrimary}
            strokeWidth="1.4"
          />
          <circle
            cx={0}
            cy={0}
            r="3.4"
            fill={lastBreach ? pal.statusCritical : pal.accentPrimary}
            stroke={pal.bgSurface}
            strokeWidth="1.2"
          />
        </g>

        {/* Interactive hover crosshair & exact timestamp/value tooltip */}
        {hoveredPt && (
          <g className="cp-spark-tooltip" pointerEvents="none">
            <line
              x1={hoveredX}
              y1={padT}
              x2={hoveredX}
              y2={padT + plotH}
              stroke={pal.accentPrimary}
              strokeOpacity="0.55"
              strokeWidth="1"
              strokeDasharray="2 2"
            />
            <circle
              cx={hoveredX}
              cy={hoveredY}
              r="3.8"
              fill={pal.accentPrimary}
              stroke={pal.bgSurface}
              strokeWidth="1.2"
            />
            {(() => {
              const valStr = Number.isInteger(hoveredPt.value)
                ? String(hoveredPt.value)
                : hoveredPt.value.toFixed(1);
              const tipText = `${hoveredPt.label.slice(0, 10)} · ${valStr}${data.unit ?? ''}`;
              const boxW = Math.min(138, Math.max(66, tipText.length * 4.8 + 10));
              const boxX = Math.max(padL, Math.min(w - padR - boxW, hoveredX - boxW / 2));
              const boxY = hoveredY > padT + 22 ? hoveredY - 19 : Math.min(padT + plotH - 15, hoveredY + 7);
              return (
                <>
                  <rect
                    x={boxX}
                    y={boxY}
                    width={boxW}
                    height="13.5"
                    rx="2"
                    fill={pal.bgElevated}
                    fillOpacity="0.96"
                    stroke={pal.accentPrimary}
                    strokeWidth="0.9"
                  />
                  <text
                    x={boxX + boxW / 2}
                    y={boxY + 9.5}
                    textAnchor="middle"
                    fontSize="7"
                    fontWeight="700"
                    fill={pal.textPrimary}
                    fontFamily="var(--cp-font-mono, monospace)"
                  >
                    {tipText}
                  </text>
                </>
              );
            })()}
          </g>
        )}

        {/* First & Last axis labels */}
        <text x={padL} y={h - 2} fontSize="7" fill={pal.textMuted} fontFamily="var(--cp-font-mono, monospace)">
          {series[0]?.label.slice(0, 12)}
        </text>
        <text x={w - padR} y={h - 2} textAnchor="end" fontSize="7" fill={pal.textMuted} fontFamily="var(--cp-font-mono, monospace)">
          {series[series.length - 1]?.label.slice(0, 12)}
        </text>
      </svg>
    </div>
  );
}
