import { useEffect, useId, useMemo, useRef } from 'react';
import type { AutomationCockpit } from '../../../../../../data/automation-live';

export interface PolarRadarProps {
  data: AutomationCockpit.PolarRadarData;
  theme: AutomationCockpit.CockpitTheme;
  selectedEntityKey: string | null;
  onSelectEntity?: (entityKey: string) => void;
  reduced?: boolean;
}

function statusColor(status: AutomationCockpit.StatusLevel, pal: AutomationCockpit.ResolvedPalette): string {
  if (status === 'critical') return pal.statusCritical;
  if (status === 'warn') return pal.statusWarn;
  return pal.accentPrimary;
}

export default function PolarRadar({
  data,
  theme,
  selectedEntityKey,
  onSelectEntity,
  reduced = false,
}: PolarRadarProps) {
  const uid = useId().replace(/:/g, '');
  const sweepRef = useRef<SVGGElement | null>(null);
  const rpmRef = useRef<number>(Math.max(0, data.sweepRpm || 8));
  rpmRef.current = Math.max(0, data.sweepRpm || 8);

  const pal = theme.resolvedPalette;
  const locked = selectedEntityKey ?? data.lockedId ?? data.focusedEntityId ?? null;

  useEffect(() => {
    if (reduced || rpmRef.current <= 0) return;
    let rafId = 0;
    let last = performance.now();
    let deg = 0;
    const step = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      deg = (deg + dt * (rpmRef.current * 6)) % 360;
      if (sweepRef.current) {
        sweepRef.current.setAttribute('transform', `translate(140, 114) rotate(${deg.toFixed(2)})`);
      }
      rafId = window.requestAnimationFrame(step);
    };
    rafId = window.requestAnimationFrame(step);
    return () => window.cancelAnimationFrame(rafId);
  }, [reduced]);

  const cx = 140;
  const cy = 114;
  const outerR = 90;
  const ringLabels = data.rangeRings.length > 0 ? data.rangeRings.slice(0, 3) : ['33%', '66%', '100%'];
  const ringRadii = ringLabels.map((_, i) => Math.round(((i + 1) / ringLabels.length) * outerR));
  const targets = data.targets.slice(0, 28);
  const alertCount = data.targets.filter(t => t.status === 'critical' || t.status === 'warn').length;
  const footerText =
    alertCount > 0 && (!data.headlineMetric || /\b0\s*ALERT/i.test(data.headlineMetric))
      ? `${data.targets.length} TRACKS · ${alertCount} ALERT`
      : data.headlineMetric || `${data.targets.length} TRACKS · ${alertCount} ALERT`;

  // Lightweight label collision repulsion so nearby callsigns never pile on top of each other
  const placedTargets = useMemo(() => {
    const items = targets.map(target => {
      const rad = ((target.angleDeg - 90) * Math.PI) / 180;
      const dist = Math.max(0.1, Math.min(0.9, target.radiusNorm)) * outerR;
      const x = cx + Math.cos(rad) * dist;
      const y = cy + Math.sin(rad) * dist;
      const alignLeft = x > cx + 44;
      const lx = alignLeft ? x - 8 : x + 8;
      const ly = y - 2;
      return { target, x, y, lx, ly, alignLeft };
    });

    for (let pass = 0; pass < 3; pass++) {
      for (let i = 0; i < items.length; i++) {
        for (let j = i + 1; j < items.length; j++) {
          const a = items[i];
          const b = items[j];
          const dx = Math.abs(a.lx - b.lx);
          const dy = Math.abs(a.ly - b.ly);
          if (dx < 36 && dy < 15) {
            const push = (15 - dy) * 0.55;
            if (a.ly <= b.ly) {
              a.ly -= push;
              b.ly += push;
            } else {
              a.ly += push;
              b.ly -= push;
            }
          }
        }
      }
    }
    return items;
  }, [targets, cx, cy, outerR]);

  return (
    <div className="cp-centerpiece cp-polar-radar">
      <svg
        className="cp-centerpiece-svg"
        viewBox="0 0 280 234"
        role="img"
        aria-label={footerText}
      >
        <defs>
          <radialGradient id={`cp-radar-bg-${uid}`} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor={pal.accentPrimary} stopOpacity="0.14" />
            <stop offset="72%" stopColor={pal.accentPrimary} stopOpacity="0.04" />
            <stop offset="100%" stopColor={pal.bgCanvas} stopOpacity="0.55" />
          </radialGradient>
          <linearGradient id={`cp-radar-wedge-${uid}`} x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor={pal.accentPrimary} stopOpacity="0.38" />
            <stop offset="100%" stopColor={pal.accentPrimary} stopOpacity="0" />
          </linearGradient>
        </defs>

        {/* Outer disc + concentric range rings */}
        <circle
          cx={cx}
          cy={cy}
          r={outerR}
          fill={`url(#cp-radar-bg-${uid})`}
          stroke={pal.accentPrimary}
          strokeOpacity="0.58"
          strokeWidth="1.4"
        />
        {ringRadii.slice(0, -1).map((r, idx) => (
          <g key={`ring-${idx}`}>
            <circle
              cx={cx}
              cy={cy}
              r={r}
              fill="none"
              stroke={pal.accentPrimary}
              strokeOpacity="0.26"
              strokeDasharray="3 4"
            />
            <text
              x={cx + r + 3}
              y={cy - 3}
              fontSize="7"
              fill={pal.textMuted}
              fontFamily="var(--cp-font-mono, monospace)"
            >
              {ringLabels[idx]}
            </text>
          </g>
        ))}

        {/* Azimuth ticks every 15 deg (major ticks at cardinal 0/90/180/270) */}
        {Array.from({ length: 24 }, (_, idx) => {
          const deg = idx * 15;
          const rad = ((deg - 90) * Math.PI) / 180;
          const isCardinal = deg % 90 === 0;
          const isMajor = deg % 30 === 0;
          const inner = isCardinal ? outerR - 8 : isMajor ? outerR - 5 : outerR - 3;
          return (
            <line
              key={`tick-${deg}`}
              x1={cx + Math.cos(rad) * inner}
              y1={cy + Math.sin(rad) * inner}
              x2={cx + Math.cos(rad) * outerR}
              y2={cy + Math.sin(rad) * outerR}
              stroke={pal.accentPrimary}
              strokeOpacity={isCardinal ? 0.65 : isMajor ? 0.34 : 0.18}
              strokeWidth={isCardinal ? 1.3 : 0.8}
            />
          );
        })}

        {/* Crosshair axes */}
        <line x1={cx - outerR} y1={cy} x2={cx + outerR} y2={cy} stroke={pal.accentPrimary} strokeOpacity="0.18" />
        <line x1={cx} y1={cy - outerR} x2={cx} y2={cy + outerR} stroke={pal.accentPrimary} strokeOpacity="0.18" />

        {/* Cardinal headings */}
        <text x={cx} y={cy - outerR - 7} textAnchor="middle" fontSize="8" fill={pal.accentPrimary} fontFamily="var(--cp-font-mono, monospace)">
          N 000° {ringLabels[ringLabels.length - 1] ? `· ${ringLabels[ringLabels.length - 1]}` : ''}
        </text>
        <text x={cx + outerR + 6} y={cy + 3} textAnchor="start" fontSize="7.5" fill={pal.textMuted} fontFamily="var(--cp-font-mono, monospace)">
          090°
        </text>
        <text x={cx - outerR - 6} y={cy + 3} textAnchor="end" fontSize="7.5" fill={pal.textMuted} fontFamily="var(--cp-font-mono, monospace)">
          270°
        </text>
        <text x={cx} y={cy + outerR + 11} textAnchor="middle" fontSize="7.5" fill={pal.textMuted} fontFamily="var(--cp-font-mono, monospace)">
          180°
        </text>

        {/* 60fps sweeping PPI arm */}
        <g ref={sweepRef} transform={`translate(${cx}, ${cy}) rotate(24)`}>
          <path d={`M 0 0 L 0 -${outerR - 1} A ${outerR - 1} ${outerR - 1} 0 0 1 62 -69 Z`} fill={`url(#cp-radar-wedge-${uid})`} />
          <line x1="0" y1="0" x2="0" y2={-(outerR - 1)} stroke={pal.accentPrimary} strokeWidth="1.6" />
        </g>

        {/* Plotted targets — smooth transform glide + collision-repelled callsigns */}
        {placedTargets.map(({ target, x, y, lx, ly, alignLeft }) => {
          const isSel = locked !== null && target.id === locked;
          const color = statusColor(target.status, pal);
          const headingRad = (((target.headingDeg ?? (target.angleDeg + 120)) - 90) * Math.PI) / 180;
          const vx = Math.cos(headingRad) * 11;
          const vy = Math.sin(headingRad) * 11;
          const dxLabel = lx - x;
          const dyLabel = ly - y;
          const anchor = alignLeft ? 'end' : 'start';
          const detail = target.altLabel || target.velocityLabel || target.sublabel || '';
          const displaced = Math.abs(dyLabel + 2) > 4;

          return (
            <g
              key={target.id}
              className="cp-radar-blip"
              style={{
                cursor: onSelectEntity ? 'pointer' : 'default',
                transform: `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`,
                transition: reduced ? undefined : 'transform 900ms cubic-bezier(0.22, 1, 0.36, 1)',
              }}
              onClick={() => onSelectEntity?.(target.id)}
            >
              <title>{`${target.label}${detail ? ` · ${detail}` : ''}`}</title>
              <line x1={0} y1={0} x2={vx} y2={vy} stroke={color} strokeWidth="1.2" opacity="0.72" />
              {displaced && (
                <line
                  x1={0}
                  y1={0}
                  x2={dxLabel * 0.78}
                  y2={dyLabel}
                  stroke={color}
                  strokeOpacity="0.38"
                  strokeWidth="0.7"
                />
              )}
              {isSel && (
                <>
                  <rect
                    x={-9}
                    y={-9}
                    width="18"
                    height="18"
                    fill="none"
                    stroke={pal.statusWarn}
                    strokeWidth="1.4"
                    strokeDasharray="3 2"
                  />
                  <circle cx={0} cy={0} r="13" fill="none" stroke={pal.statusWarn} strokeOpacity="0.35" strokeWidth="1" />
                </>
              )}
              <circle
                cx={0}
                cy={0}
                r={isSel ? 4.4 : target.status === 'critical' ? 3.8 : 3.1}
                fill={color}
                stroke={pal.bgCanvas}
                strokeWidth="1"
              />
              <text
                x={dxLabel}
                y={dyLabel}
                textAnchor={anchor}
                fontSize="8"
                fontWeight="700"
                fill={isSel ? pal.statusWarn : color}
                fontFamily="var(--cp-font-mono, monospace)"
              >
                {target.label.slice(0, 12)}
              </text>
              {detail && (
                <text
                  x={dxLabel}
                  y={dyLabel + 8.5}
                  textAnchor={anchor}
                  fontSize="6.7"
                  fill={pal.textSecondary}
                  fontFamily="var(--cp-font-mono, monospace)"
                >
                  {detail.slice(0, 14)}
                </text>
              )}
            </g>
          );
        })}

        {/* Bottom metric readout */}
        <text
          x={cx}
          y={227}
          textAnchor="middle"
          fontSize="8.4"
          fontWeight="700"
          fill={alertCount > 0 ? pal.statusWarn : pal.accentPrimary}
          fontFamily="var(--cp-font-mono, monospace)"
          letterSpacing="0.06em"
        >
          {footerText.slice(0, 48)}
        </text>
      </svg>
    </div>
  );
}
