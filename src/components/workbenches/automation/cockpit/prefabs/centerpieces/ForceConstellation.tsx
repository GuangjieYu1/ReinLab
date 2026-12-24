import { useEffect, useRef } from 'react';
import type { AutomationCockpit } from '../../../../../../data/automation-live';

export interface ForceConstellationProps {
  data: AutomationCockpit.ForceConstellationData;
  theme: AutomationCockpit.CockpitTheme;
  selectedEntityKey: string | null;
  onSelectEntity?: (entityKey: string) => void;
  reduced?: boolean;
}

function polarityColor(polarity: number, status: AutomationCockpit.StatusLevel, pal: AutomationCockpit.ResolvedPalette): string {
  if (status === 'critical' || polarity <= -0.25) return pal.statusCritical;
  if (polarity >= 0.25) return pal.statusOk;
  if (status === 'warn') return pal.statusWarn;
  return pal.accentPrimary;
}

export default function ForceConstellation({
  data,
  theme,
  selectedEntityKey,
  onSelectEntity,
  reduced = false,
}: ForceConstellationProps) {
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
      phase = (phase + dt * (0.28 + intensityRef.current * 0.26)) % 1;
      const p2 = (phase + 0.5) % 1;

      if (pulseRef.current) {
        pulseRef.current.setAttribute('r', (28 + phase * 68).toFixed(1));
        pulseRef.current.style.opacity = ((1 - phase) * (0.28 + intensityRef.current * 0.4)).toFixed(2);
      }
      if (pulse2Ref.current) {
        pulse2Ref.current.setAttribute('r', (28 + p2 * 68).toFixed(1));
        pulse2Ref.current.style.opacity = ((1 - p2) * (0.22 + intensityRef.current * 0.34)).toFixed(2);
      }
      rafId = window.requestAnimationFrame(step);
    };

    rafId = window.requestAnimationFrame(step);
    return () => window.cancelAnimationFrame(rafId);
  }, [reduced]);

  const cx = 132;
  const cy = 104;
  const satellites = data.satellites.slice(0, 12);
  const maxWeight = Math.max(1, ...satellites.map(s => s.weight));
  const centerColor = polarityColor(data.centerNode.polarity, data.centerNode.polarity < -0.25 ? 'critical' : 'ok', pal);

  const positioned = satellites.map((sat, idx) => {
    const count = Math.max(1, satellites.length);
    const angle = -Math.PI / 2 + (idx / count) * Math.PI * 2 + (idx % 2 === 0 ? 0.14 : -0.06);
    const orbitRx = 90 - Math.min(1, Math.max(0, sat.linkStrength)) * 14 + (idx % 2) * 10;
    const orbitRy = 74 - Math.min(1, Math.max(0, sat.linkStrength)) * 10 + (idx % 2) * 8;
    const x = cx + Math.cos(angle) * orbitRx;
    const y = cy + Math.sin(angle) * orbitRy;
    const r = 14 + (sat.weight / maxWeight) * 8;
    return { sat, x, y, r };
  });

  const posCount = satellites.filter(s => s.polarity >= 0).length;
  const negCount = satellites.length - posCount;

  return (
    <div className="cp-centerpiece cp-force-constellation">
      <svg
        className="cp-centerpiece-svg"
        viewBox="0 0 264 218"
        role="img"
        aria-label={data.centerNode.label || 'Force Constellation Graph'}
      >
        {/* Concentric propagation reference rings */}
        <circle cx={cx} cy={cy} r="96" fill="none" stroke={pal.borderSubtle} strokeDasharray="3 5" />
        <circle cx={cx} cy={cy} r="62" fill="none" stroke={centerColor} strokeOpacity="0.26" strokeDasharray="5 4" />
        <circle ref={pulseRef} cx={cx} cy={cy} r="44" fill="none" stroke={centerColor} strokeWidth="1.6" opacity="0.45" />
        <circle ref={pulse2Ref} cx={cx} cy={cy} r="72" fill="none" stroke={pal.accentSecondary} strokeWidth="1.2" opacity="0.28" />

        {/* Links */}
        {positioned.map(({ sat, x, y }) => {
          const isSel = focused !== null && sat.id === focused;
          const color = polarityColor(sat.polarity, sat.status, pal);
          return (
            <line
              key={`link-${sat.id}`}
              className="cp-svg-smooth"
              x1={cx}
              y1={cy}
              x2={x}
              y2={y}
              stroke={color}
              strokeWidth={isSel ? 2.4 : 1 + sat.linkStrength * 1.1}
              strokeDasharray={sat.status === 'critical' || isSel ? undefined : '4 3'}
              opacity={focused && !isSel ? 0.34 : 0.78}
            />
          );
        })}

        {/* Satellites */}
        {positioned.map(({ sat, x, y, r }) => {
          const isSel = focused !== null && sat.id === focused;
          const color = polarityColor(sat.polarity, sat.status, pal);
          return (
            <g
              key={sat.id}
              className="cp-constellation-node"
              style={{
                cursor: onSelectEntity ? 'pointer' : 'default',
                transform: `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`,
                transition: reduced ? undefined : 'transform 680ms cubic-bezier(0.22, 1, 0.36, 1)',
              }}
              onClick={() => onSelectEntity?.(sat.id)}
            >
              {isSel && (
                <circle
                  cx={0}
                  cy={0}
                  r={r + 5}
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
                strokeWidth={isSel ? 2.2 : 1.5}
              />
              <circle
                className="cp-svg-smooth"
                cx={0}
                cy={0}
                r={Math.max(2, r - 3)}
                fill={color}
                fillOpacity={isSel ? 0.22 : 0.12}
              />
              <text
                x={0}
                y={-1}
                textAnchor="middle"
                fontSize="8.2"
                fontWeight="700"
                fill={pal.textPrimary}
                fontFamily="var(--cp-font-mono, monospace)"
              >
                {sat.label.slice(0, 10)}
              </text>
              <text
                x={0}
                y={8.5}
                textAnchor="middle"
                fontSize="7"
                fill={color}
                fontFamily="var(--cp-font-mono, monospace)"
              >
                {(sat.sublabel || sat.platform).slice(0, 10)}
              </text>
            </g>
          );
        })}

        {/* Central focal hub */}
        <g
          style={{ cursor: onSelectEntity ? 'pointer' : 'default' }}
          onClick={() => onSelectEntity?.(data.centerNode.id)}
        >
          <circle cx={cx} cy={cy} r="31" fill={pal.bgSurface} stroke={centerColor} strokeWidth="2.4" />
          <circle cx={cx} cy={cy} r="26" fill={centerColor} fillOpacity="0.12" />
          <text
            x={cx}
            y={cy - 4}
            textAnchor="middle"
            fontSize="9.4"
            fontWeight="800"
            fill={pal.textPrimary}
            fontFamily="var(--cp-font-display, sans-serif)"
          >
            {data.centerNode.label.slice(0, 12)}
          </text>
          <text
            x={cx}
            y={cy + 9}
            textAnchor="middle"
            fontSize="8"
            fontWeight="700"
            fill={centerColor}
            fontFamily="var(--cp-font-mono, monospace)"
          >
            {data.centerNode.scoreLabel.slice(0, 14)}
          </text>
        </g>

        <text
          x={cx}
          y={211}
          textAnchor="middle"
          fontSize="8.2"
          fontWeight="700"
          fill={pal.textSecondary}
          fontFamily="var(--cp-font-mono, monospace)"
          letterSpacing="0.06em"
        >
          {`CONSTELLATION · ${satellites.length} NODES · +${posCount} / -${negCount}`}
        </text>
      </svg>
    </div>
  );
}
