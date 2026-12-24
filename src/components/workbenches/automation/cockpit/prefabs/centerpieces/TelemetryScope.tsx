import { useEffect, useId, useRef } from 'react';
import type { AutomationCockpit } from '../../../../../../data/automation-live';

export interface TelemetryScopeProps {
  data: AutomationCockpit.TelemetryScopeData;
  theme: AutomationCockpit.CockpitTheme;
  selectedEntityKey: string | null;
  onSelectEntity?: (entityKey: string) => void;
  reduced?: boolean;
}

const SPHERE_PTS = Array.from({ length: 24 }, (_, i) => {
  const phi = Math.acos(1 - (2 * (i + 0.5)) / 24);
  const theta = Math.PI * (1 + Math.sqrt(5)) * i;
  return {
    x: Math.sin(phi) * Math.cos(theta),
    y: Math.cos(phi),
    z: Math.sin(phi) * Math.sin(theta),
    hot: i === 3 || i === 11 ? 'bad' : i % 5 === 0 ? 'accent' : i % 4 === 0 ? 'ok' : 'base',
  };
});

const SPHERE_EDGES: [number, number][] = [];
for (let i = 0; i < SPHERE_PTS.length; i++) {
  for (let j = i + 1; j < SPHERE_PTS.length; j++) {
    const d = Math.hypot(
      SPHERE_PTS[i].x - SPHERE_PTS[j].x,
      SPHERE_PTS[i].y - SPHERE_PTS[j].y,
      SPHERE_PTS[i].z - SPHERE_PTS[j].z,
    );
    if (d < 0.92) SPHERE_EDGES.push([i, j]);
  }
}

export default function TelemetryScope({
  data,
  theme,
  selectedEntityKey,
  onSelectEntity,
  reduced = false,
}: TelemetryScopeProps) {
  const uid = useId().replace(/:/g, '');
  const nodeRefs = useRef<(SVGCircleElement | null)[]>([]);
  const edgeRefs = useRef<(SVGLineElement | null)[]>([]);
  const outerRingRef = useRef<SVGCircleElement | null>(null);
  const innerRingRef = useRef<SVGCircleElement | null>(null);

  const pal = theme.resolvedPalette;
  const isWandering = theme.archetype === 'wandering';
  const focused = selectedEntityKey ?? data.focusedEntityId ?? null;

  const cx = 150;
  const cy = 124;
  const sphereR = 54;

  useEffect(() => {
    const renderSphere = (rotAngle: number) => {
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
        const sx = cx + rx * sphereR * scale;
        const sy = cy + ry * sphereR * scale;
        projected.push({ sx, sy, pz: rz });
        const el = nodeRefs.current[i];
        if (el) {
          el.setAttribute('cx', sx.toFixed(1));
          el.setAttribute('cy', sy.toFixed(1));
          const rad = (p.hot === 'bad' ? 3.5 : p.hot === 'accent' ? 2.7 : 2.0) * (0.75 + (rz + 1) * 0.22);
          el.setAttribute('r', rad.toFixed(1));
          el.style.opacity = (0.22 + (rz + 1) * 0.34).toFixed(2);
        }
      }

      for (let e = 0; e < SPHERE_EDGES.length; e++) {
        const [a, b] = SPHERE_EDGES[e];
        const el = edgeRefs.current[e];
        if (el) {
          el.setAttribute('x1', projected[a].sx.toFixed(1));
          el.setAttribute('y1', projected[a].sy.toFixed(1));
          el.setAttribute('x2', projected[b].sx.toFixed(1));
          el.setAttribute('y2', projected[b].sy.toFixed(1));
          el.style.opacity = Math.max(0.05, ((projected[a].pz + projected[b].pz) * 0.5 + 1) * 0.14).toFixed(2);
        }
      }
    };

    renderSphere(0.4);
    if (reduced) return;

    let rafId = 0;
    let last = performance.now();
    let angle = 0.4;
    const step = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      angle += dt * 0.48;
      renderSphere(angle);
      if (outerRingRef.current) {
        outerRingRef.current.setAttribute('transform', `rotate(${((angle * 16) % 360).toFixed(1)} ${cx} ${cy})`);
      }
      if (innerRingRef.current) {
        innerRingRef.current.setAttribute('transform', `rotate(${((-angle * 11) % 360).toFixed(1)} ${cx} ${cy})`);
      }
      rafId = window.requestAnimationFrame(step);
    };
    rafId = window.requestAnimationFrame(step);
    return () => window.cancelAnimationFrame(rafId);
  }, [reduced]);

  const axes: AutomationCockpit.TelemetryScopeAxis[] =
    data.axes.length >= 3
      ? data.axes.slice(0, 10)
      : [
          ...data.axes,
          ...Array.from({ length: Math.max(0, 3 - data.axes.length) }, (_, idx): AutomationCockpit.TelemetryScopeAxis => ({
            label: `AXIS ${idx + 1}`,
            valueNorm: Math.max(0.2, Math.min(1, data.healthScore / 100)),
            rawLabel: `${Math.round(data.healthScore)}%`,
            breach: false,
          })),
        ];

  const polyR = 82;
  const polyPoints = axes
    .map((ax, idx) => {
      const a = -Math.PI / 2 + (idx / axes.length) * Math.PI * 2;
      const r = Math.max(0.18, Math.min(1, ax.valueNorm)) * polyR;
      return `${(cx + Math.cos(a) * r).toFixed(1)},${(cy + Math.sin(a) * r).toFixed(1)}`;
    })
    .join(' ');

  const anyBreach = axes.some(a => a.breach);
  const scoreColor =
    data.healthScore < 55 || anyBreach
      ? pal.statusCritical
      : data.healthScore < 80
        ? pal.statusWarn
        : pal.statusOk;

  return (
    <div className="cp-centerpiece cp-telemetry-scope">
      <svg
        className="cp-centerpiece-svg"
        viewBox="0 0 300 256"
        role="img"
        aria-label={data.headlineMetric || 'Multi-Axis Telemetry Scope'}
      >
        <defs>
          <filter id={`ts-glow-${uid}`} x="-25%" y="-25%" width="150%" height="150%">
            <feGaussianBlur stdDeviation="2.2" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
          <radialGradient id={`ts-moss-iris-${uid}`} cx="38%" cy="34%" r="65%">
            <stop offset="0%" stopColor="#fff3f5" stopOpacity="0.95" />
            <stop offset="32%" stopColor="#ff2a3c" stopOpacity="0.9" />
            <stop offset="100%" stopColor="#6b0010" stopOpacity="0.88" />
          </radialGradient>
        </defs>
        {/* Outer rotating calibration rings */}
        <circle
          ref={outerRingRef}
          cx={cx}
          cy={cy}
          r="92"
          fill="none"
          stroke={isWandering ? pal.accentPrimary : pal.borderStrong}
          strokeOpacity={isWandering ? 0.35 : 0.45}
          strokeWidth="1"
          strokeDasharray={isWandering ? '8 6 2 6' : '3 6'}
        />
        <circle
          ref={innerRingRef}
          cx={cx}
          cy={cy}
          r="76"
          fill={isWandering ? 'rgba(0, 216, 255, 0.04)' : 'none'}
          stroke={isWandering ? pal.statusWarn : pal.borderSubtle}
          strokeOpacity={isWandering ? 0.36 : 0.7}
          strokeWidth="1"
          strokeDasharray={isWandering ? '22 12' : 'none'}
        />

        {/* Reference radar grid polygon */}
        {[1, 0.62].map((scale, sIdx) => (
          <polygon
            key={`grid-${sIdx}`}
            points={axes
              .map((_, idx) => {
                const a = -Math.PI / 2 + (idx / axes.length) * Math.PI * 2;
                return `${(cx + Math.cos(a) * polyR * scale).toFixed(1)},${(cy + Math.sin(a) * polyR * scale).toFixed(1)}`;
              })
              .join(' ')}
            fill="none"
            stroke={pal.borderSubtle}
            strokeWidth="0.8"
          />
        ))}

        {/* 3D Geodesic Wireframe Sphere */}
        {SPHERE_EDGES.map((_, idx) => (
          <line
            key={`se-${idx}`}
            ref={el => {
              edgeRefs.current[idx] = el;
            }}
            x1={cx}
            y1={cy}
            x2={cx}
            y2={cy}
            stroke={isWandering ? pal.accentPrimary : pal.textSecondary}
            strokeWidth={isWandering ? '0.9' : '0.7'}
          />
        ))}
        {SPHERE_PTS.map((p, idx) => (
          <circle
            key={`sp-${idx}`}
            ref={el => {
              nodeRefs.current[idx] = el;
            }}
            cx={cx}
            cy={cy}
            r="2"
            fill={
              p.hot === 'bad'
                ? pal.statusCritical
                : p.hot === 'accent'
                  ? pal.accentPrimary
                  : p.hot === 'ok'
                    ? pal.statusOk
                    : pal.textMuted
            }
          />
        ))}

        {/* Multi-axis live telemetry envelope */}
        <polygon
          className="cp-svg-smooth"
          points={polyPoints}
          fill={anyBreach ? pal.statusCritical : pal.accentPrimary}
          fillOpacity={isWandering ? 0.22 : 0.15}
          stroke={anyBreach ? pal.statusCritical : pal.accentPrimary}
          strokeWidth="1.8"
          filter={`url(#ts-glow-${uid})`}
        />

        {/* Wandering Earth 550W MOSS Crimson Core vs Swiss Rhine Calibration Hub */}
        {isWandering ? (
          <g>
            <circle cx={cx} cy={cy} r="23" fill="rgba(255, 42, 60, 0.13)" stroke={pal.statusCritical} strokeWidth="1.1" />
            <circle cx={cx} cy={cy} r="17" fill="none" stroke="rgba(255, 179, 0, 0.45)" strokeWidth="0.9" strokeDasharray="3 3" />
            <circle cx={cx} cy={cy} r="11.5" fill={`url(#ts-moss-iris-${uid})`} stroke="#ff6b78" strokeWidth="0.8" />
            <circle cx={cx - 3} cy={cy - 3} r="2.2" fill="#ffffff" opacity="0.88" />
            <text x={cx} y={cy - 96} textAnchor="middle" fontSize="7.5" fill={pal.accentPrimary} fontFamily="var(--cp-font-mono, monospace)">
              000° · 550W MOSS CORE
            </text>
          </g>
        ) : (
          <g>
            <circle cx={cx} cy={cy} r="22" fill={pal.bgSurface} fillOpacity="0.95" stroke={pal.borderStrong} strokeWidth="1" />
            <circle
              cx={cx}
              cy={cy}
              r="18.5"
              fill="none"
              stroke={scoreColor}
              strokeWidth="2.2"
              strokeDasharray={`${Math.round((Math.max(0, Math.min(100, data.healthScore)) / 100) * 116)} 116`}
              transform={`rotate(-90 ${cx} ${cy})`}
            />
            <text
              x={cx}
              y={cy + 2}
              textAnchor="middle"
              fontSize="11.5"
              fontWeight="800"
              fill={pal.textPrimary}
              fontFamily="var(--cp-font-mono, monospace)"
            >
              {Math.round(data.healthScore)}
            </text>
            <text
              x={cx}
              y={cy + 11}
              textAnchor="middle"
              fontSize="6.2"
              fontWeight="700"
              fill={scoreColor}
              fontFamily="var(--cp-font-mono, monospace)"
            >
              {data.statusLabel.slice(0, 8)}
            </text>
          </g>
        )}

        {/* Axis endpoints + labels */}
        {axes.map((ax, idx) => {
          const a = -Math.PI / 2 + (idx / axes.length) * Math.PI * 2;
          const vx = cx + Math.cos(a) * Math.max(0.18, Math.min(1, ax.valueNorm)) * polyR;
          const vy = cy + Math.sin(a) * Math.max(0.18, Math.min(1, ax.valueNorm)) * polyR;
          const lx = cx + Math.cos(a) * (polyR + 17);
          const ly = cy + Math.sin(a) * (polyR + 13);
          const isSel = Boolean(focused && ax.entityKey && ax.entityKey === focused);
          const dotColor = ax.breach ? pal.statusCritical : isSel ? pal.statusWarn : pal.accentPrimary;
          const anchor = Math.cos(a) > 0.25 ? 'start' : Math.cos(a) < -0.25 ? 'end' : 'middle';
          return (
            <g
              key={`${ax.label}-${idx}`}
              style={{ cursor: ax.entityKey && onSelectEntity ? 'pointer' : 'default' }}
              onClick={() => ax.entityKey && onSelectEntity?.(ax.entityKey)}
            >
              <line x1={cx} y1={cy} x2={cx + Math.cos(a) * polyR} y2={cy + Math.sin(a) * polyR} stroke={pal.borderSubtle} strokeWidth="0.7" />
              <circle className="cp-svg-smooth" cx={vx} cy={vy} r={isSel ? 4.4 : ax.breach ? 3.8 : 3} fill={dotColor} stroke={pal.bgCanvas} strokeWidth="1" />
              <text
                x={lx}
                y={ly}
                textAnchor={anchor}
                fontSize="7"
                fontWeight="700"
                fill={ax.breach ? pal.statusCritical : isSel ? pal.accentPrimary : pal.textSecondary}
                fontFamily="var(--cp-font-mono, monospace)"
              >
                {ax.label.slice(0, 10)}
              </text>
              <text
                x={lx}
                y={ly + 8}
                textAnchor={anchor}
                fontSize="6.5"
                fill={pal.textMuted}
                fontFamily="var(--cp-font-mono, monospace)"
              >
                {ax.rawLabel.slice(0, 10)}
              </text>
            </g>
          );
        })}

        <text
          x={cx}
          y={248}
          textAnchor="middle"
          fontSize="8"
          fontWeight="700"
          fill={isWandering ? pal.accentPrimary : pal.textSecondary}
          fontFamily="var(--cp-font-mono, monospace)"
          letterSpacing="0.06em"
        >
          {`${data.headlineMetric || data.statusLabel} · SCORE ${Math.round(data.healthScore)}`.slice(0, 48)}
        </text>
      </svg>
    </div>
  );
}
