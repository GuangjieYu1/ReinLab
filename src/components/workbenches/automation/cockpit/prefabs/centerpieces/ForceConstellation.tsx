import { useEffect, useId, useMemo, useRef } from 'react';
import type { AutomationCockpit } from '../../../../../../data/automation-live';

export interface ForceConstellationProps {
  data: AutomationCockpit.ForceConstellationData;
  theme: AutomationCockpit.CockpitTheme;
  selectedEntityKey: string | null;
  onSelectEntity?: (entityKey: string) => void;
  reduced?: boolean;
}

const MAX_SATELLITES = 7;

function polarityColor(
  polarity: number,
  status: AutomationCockpit.StatusLevel,
  pal: AutomationCockpit.ResolvedPalette,
): string {
  if (status === 'critical' || polarity <= -0.25) return pal.statusCritical;
  if (polarity >= 0.25) return pal.statusOk;
  if (status === 'warn') return pal.statusWarn;
  return pal.accentPrimary;
}

function truncateLabel(raw: string, maxChars: number): string {
  const clean = raw.trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1)}…`;
}

function estimatePillWidth(text: string): number {
  let units = 0;
  for (let i = 0; i < text.length; i++) {
    units += text.charCodeAt(i) > 255 ? 8.2 : 5.2;
  }
  return Math.max(40, Math.min(76, Math.round(units + 10)));
}

export default function ForceConstellation({
  data,
  theme,
  selectedEntityKey,
  onSelectEntity,
  reduced = false,
}: ForceConstellationProps) {
  const uid = useId().replace(/:/g, '');
  const pulseRef = useRef<SVGCircleElement | null>(null);
  const pulse2Ref = useRef<SVGCircleElement | null>(null);
  const intensityRef = useRef<number>(Math.max(0.15, Math.min(1, data.shockwaveIntensity || 0.6)));
  intensityRef.current = Math.max(0.15, Math.min(1, data.shockwaveIntensity || 0.6));

  const pal = theme.resolvedPalette;
  const focused = selectedEntityKey ?? data.focusedEntityId ?? null;

  useEffect(() => {
    if (reduced) return;
    let rafId = 0;
    let last = performance.now();
    let phase = 0;

    const step = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      phase = (phase + dt * (0.22 + intensityRef.current * 0.18)) % 1;
      const p2 = (phase + 0.5) % 1;

      if (pulseRef.current) {
        pulseRef.current.setAttribute('r', (29 + phase * 68).toFixed(1));
        pulseRef.current.style.opacity = ((1 - phase) * (0.22 + intensityRef.current * 0.34)).toFixed(2);
      }
      if (pulse2Ref.current) {
        pulse2Ref.current.setAttribute('r', (29 + p2 * 68).toFixed(1));
        pulse2Ref.current.style.opacity = ((1 - p2) * (0.16 + intensityRef.current * 0.28)).toFixed(2);
      }
      rafId = window.requestAnimationFrame(step);
    };

    rafId = window.requestAnimationFrame(step);
    return () => window.cancelAnimationFrame(rafId);
  }, [reduced]);

  const cx = 140;
  const cy = 108;

  // Keep at most 7 highest-impact satellites (always preserving focused entity if present)
  const satellites = useMemo(() => {
    const rankWeight = (s: AutomationCockpit.ForceConstellationSatellite) =>
      (s.status === 'critical' ? 1000 : s.status === 'warn' ? 500 : 0) + s.weight;
    const sorted = [...data.satellites].sort((a, b) => rankWeight(b) - rankWeight(a));
    const top = sorted.slice(0, MAX_SATELLITES);
    if (focused && !top.some(s => s.id === focused)) {
      const hit = sorted.find(s => s.id === focused);
      if (hit && top.length > 0) top[top.length - 1] = hit;
    }
    return top;
  }, [data.satellites, focused]);

  const maxWeight = Math.max(1, ...satellites.map(s => s.weight));
  const centerColor = polarityColor(
    data.centerNode.polarity,
    data.centerNode.polarity < -0.25 ? 'critical' : 'ok',
    pal,
  );

  // Clean alternating inner/outer elliptical orbits with strict spacing -> 0 label overlaps & 0 hub overlap
  const positioned = useMemo(() => {
    const count = Math.max(1, satellites.length);
    return satellites.map((sat, idx) => {
      const angle = -Math.PI / 2 + (idx / count) * Math.PI * 2;
      const outer = idx % 2 === 0;
      const orbitRx = outer ? 96 : 78;
      const orbitRy = outer ? 76 : 64;
      const x = Math.max(40, Math.min(240, cx + Math.cos(angle) * orbitRx));
      const y = Math.max(22, Math.min(186, cy + Math.sin(angle) * orbitRy));
      const r = 9.5 + (sat.weight / maxWeight) * 4.5;
      // Control point for elegant curved Bezier signal link
      const midX = (cx + x) * 0.5;
      const midY = (cy + y) * 0.5;
      const nx = -(y - cy);
      const ny = x - cx;
      const norm = Math.max(1, Math.hypot(nx, ny));
      const curveSign = idx % 2 === 0 ? 1 : -1;
      const qx = midX + (nx / norm) * 14 * curveSign;
      const qy = midY + (ny / norm) * 14 * curveSign;
      const shortLabel = truncateLabel(sat.label, 6);
      const pillW = estimatePillWidth(shortLabel);
      const pathD = `M ${x.toFixed(1)} ${y.toFixed(1)} Q ${qx.toFixed(1)} ${qy.toFixed(1)} ${cx} ${cy}`;
      return { sat, x, y, r, pathD, shortLabel, pillW };
    });
  }, [satellites, maxWeight]);

  const posCount = satellites.filter(s => s.polarity >= 0).length;
  const negCount = satellites.length - posCount;

  return (
    <div className="cp-centerpiece cp-force-constellation">
      <svg
        className="cp-centerpiece-svg"
        viewBox="0 0 280 228"
        role="img"
        aria-label={data.centerNode.label || 'Force Constellation Graph'}
      >
        {/* Concentric propagation reference rings */}
        <circle cx={cx} cy={cy} r="98" fill="none" stroke={pal.borderSubtle} strokeDasharray="3 5" />
        <circle cx={cx} cy={cy} r="64" fill="none" stroke={centerColor} strokeOpacity="0.22" strokeDasharray="5 4" />
        <circle ref={pulseRef} cx={cx} cy={cy} r="44" fill="none" stroke={centerColor} strokeWidth="1.4" opacity="0.38" />
        <circle ref={pulse2Ref} cx={cx} cy={cy} r="72" fill="none" stroke={pal.accentSecondary} strokeWidth="1" opacity="0.24" />

        {/* Curved signal links + gentle animated pulse beads traveling toward hub */}
        {positioned.map(({ sat, pathD }, idx) => {
          const isSel = focused !== null && sat.id === focused;
          const color = polarityColor(sat.polarity, sat.status, pal);
          const linkId = `fc-link-${uid}-${idx}`;
          return (
            <g key={`link-${sat.id}`}>
              <path
                id={linkId}
                className="cp-svg-smooth"
                d={pathD}
                fill="none"
                stroke={color}
                strokeWidth={isSel ? 2.1 : 1 + sat.linkStrength * 0.9}
                strokeDasharray={sat.status === 'critical' || isSel ? undefined : '3.5 3'}
                opacity={focused && !isSel ? 0.28 : 0.72}
              />
              {!reduced && (
                <circle r={isSel ? 2.3 : 1.7} fill={color} opacity={isSel ? 0.95 : 0.72}>
                  <animateMotion
                    dur={`${(2.6 + (idx % 3) * 0.65).toFixed(2)}s`}
                    begin={`${(idx * 0.35).toFixed(2)}s`}
                    repeatCount="indefinite"
                    path={pathD}
                  />
                </circle>
              )}
            </g>
          );
        })}

        {/* Central focal hub */}
        <g
          className="cp-constellation-hub"
          style={{ cursor: onSelectEntity ? 'pointer' : 'default' }}
          onClick={() => onSelectEntity?.(data.centerNode.id)}
        >
          <title>{`${data.centerNode.label} · ${data.centerNode.scoreLabel}`}</title>
          <circle cx={cx} cy={cy} r="28" fill={pal.bgSurface} stroke={centerColor} strokeWidth="2" />
          <circle cx={cx} cy={cy} r="23" fill={centerColor} fillOpacity="0.10" />
          <text
            x={cx}
            y={cy - 3}
            textAnchor="middle"
            fontSize="8.6"
            fontWeight="800"
            fill={pal.textPrimary}
            fontFamily="var(--cp-font-display, sans-serif)"
          >
            {truncateLabel(data.centerNode.label, 9)}
          </text>
          <text
            x={cx}
            y={cy + 9}
            textAnchor="middle"
            fontSize="7.4"
            fontWeight="700"
            fill={centerColor}
            fontFamily="var(--cp-font-mono, monospace)"
          >
            {truncateLabel(data.centerNode.scoreLabel, 12)}
          </text>
        </g>

        {/* Satellites with non-overlapping translucent pill tags */}
        {positioned.map(({ sat, x, y, r, shortLabel, pillW }) => {
          const isSel = focused !== null && sat.id === focused;
          const color = polarityColor(sat.polarity, sat.status, pal);
          const pillY = y < cy ? -r - 14.5 : r + 2.5;
          return (
            <g
              key={sat.id}
              className="cp-constellation-node"
              data-sat-id={sat.id}
              style={{
                cursor: onSelectEntity ? 'pointer' : 'default',
                transform: `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`,
                transition: reduced ? undefined : 'transform 680ms cubic-bezier(0.22, 1, 0.36, 1)',
              }}
              onClick={() => onSelectEntity?.(sat.id)}
            >
              <title>{`${sat.label} · ${sat.platform}${sat.sublabel ? ` · ${sat.sublabel}` : ''}`}</title>
              {isSel && (
                <circle
                  cx={0}
                  cy={0}
                  r={r + 4.5}
                  fill="none"
                  stroke={pal.accentPrimary}
                  strokeWidth="1.5"
                  strokeDasharray="3 2"
                />
              )}
              <circle
                className="cp-svg-smooth"
                cx={0}
                cy={0}
                r={r}
                fill={pal.bgElevated}
                stroke={color}
                strokeWidth={isSel ? 2.1 : 1.4}
              />
              <circle
                className="cp-svg-smooth"
                cx={0}
                cy={0}
                r={Math.max(2, r - 3)}
                fill={color}
                fillOpacity={isSel ? 0.28 : 0.16}
              />
              <text
                x={0}
                y={2.5}
                textAnchor="middle"
                fontSize="6.4"
                fontWeight="800"
                fill={color}
                fontFamily="var(--cp-font-mono, monospace)"
              >
                {Math.round(sat.weight)}
              </text>

              {/* Translucent pill tag for crisp legible satellite title */}
              <g className="cp-sat-pill" transform={`translate(0, ${pillY.toFixed(1)})`}>
                <rect
                  x={-pillW / 2}
                  y={0}
                  width={pillW}
                  height={12.5}
                  rx={2.5}
                  fill={pal.bgSurface}
                  fillOpacity="0.92"
                  stroke={isSel ? pal.accentPrimary : color}
                  strokeOpacity={isSel ? 0.95 : 0.45}
                  strokeWidth={isSel ? 1.1 : 0.75}
                />
                <text
                  x={0}
                  y={8.8}
                  textAnchor="middle"
                  fontSize="6.9"
                  fontWeight="700"
                  fill={pal.textPrimary}
                  fontFamily="var(--cp-font-mono, monospace)"
                >
                  {shortLabel}
                </text>
              </g>
            </g>
          );
        })}

        <text
          x={cx}
          y={221}
          textAnchor="middle"
          fontSize="7.8"
          fontWeight="700"
          fill={pal.textSecondary}
          fontFamily="var(--cp-font-mono, monospace)"
          letterSpacing="0.06em"
        >
          {`TOP ${satellites.length} SIGNALS · +${posCount} / -${negCount}`}
        </text>
      </svg>
    </div>
  );
}
