import React from 'react';
import { AbsoluteFill, useCurrentFrame } from 'remotion';
import { at, coast, Cutout, Film, ink, Line, mix, mono, orange, paper, phase, Return, Shade } from './Frame';
import { span } from './timeline';

const plates = [
  ['CRTV', '创作', '', 0],
  ['EXPL', '摄影', '04-expl-whitebox', 767],
  ['RSCH', '研究', '01-rsch-master', 741],
  ['CURR', '课程', '02-curr-skillmap', 150],
  ['ENGR', '工程', '05-engr-blueprint', 1040],
] as const;

export const Five: React.FC = () => {
  const f = useCurrentFrame(),
    exit = phase(f, span(76, 80) - 17, span(76, 80));
  return (
    <AbsoluteFill style={{ background: ink }}>
      {plates.map(([code, name, id, x], i) => {
        const p = phase(f, i * 4 - 8, 32 + i * 4, coast);
        const y = (i % 2 ? -1 : 1) * 1100 * (1 - p + exit);
        return (
          <div key={code} style={{ ...at(i * 384 + 3, y, 378, 1080), overflow: 'hidden', background: paper }}>
            {id ? (
              <Cutout id={id} box={[x, 75, 322, 913]} z={1.19} />
            ) : (
              <Film id="crtv-shot6-final" length={span(76, 80)} start={5} />
            )}
            <Shade bg="linear-gradient(#101011f5,#1010119a 19%,transparent 34%,transparent 65%,#101011a8 79%,#101011f5)" />
            <div
              style={{ ...at(0, 106, 378), fontFamily: mono, textAlign: 'center', fontSize: 54, fontWeight: 700 }}
            >
              {code}
            </div>
            <div style={{ ...at(0, 861, 378), textAlign: 'center', fontSize: 82, fontWeight: 800 }}>{name}</div>
          </div>
        );
      })}
      <div style={{ ...at(0, 382, 1920, 315), background: ink, display: 'grid', placeItems: 'center' }}>
        <Line delay={1} size={147}>
          <span style={{ color: orange }}>5</span> 个 AI 工作台
        </Line>
      </div>
    </AbsoluteFill>
  );
};

// Project the twisted lemniscate of the Archive into a fan of engraved lines.
// Equal parameter steps on every rail keep the crossing continuous during the turn.
const rails = Array.from({ length: 39 }, (_, j) =>
  Array.from({ length: 241 }, (_, i) => {
    const u = (Math.PI * 2 * i) / 240,
      s = Math.sin(u),
      c = Math.cos(u),
      d = 1 + s * s;
    const x = (2.18 * c) / d,
      y = (1.98 * s * c) / d,
      z = 0.36 * Math.sin(2 * u);
    const dx = (-2.18 * s * (3 - s * s)) / (d * d),
      dy = (1.98 * (1 - 3 * s * s)) / (d * d),
      dz = 0.72 * Math.cos(2 * u);
    const h = Math.hypot(dx, dy),
      l = Math.hypot(h, dz),
      w = (j / 19 - 1) * 0.38;
    const a = w * Math.cos(1.5 * u),
      b = w * Math.sin(1.5 * u);
    return [
      x - (a * dy) / h - (b * dz * dx) / (l * h),
      y + (a * dx) / h - (b * dz * dy) / (l * h),
      z + (b * h) / l,
    ];
  }),
);

export const Resolve: React.FC = () => {
  const f = useCurrentFrame(),
    p = phase(f, 0, 86, coast),
    t = mix(-0.83, 0.19, p);
  const c = Math.cos(t),
    s = Math.sin(t),
    r = mix(610, 375, p);
  return (
    <AbsoluteFill style={{ background: ink, alignItems: 'center', justifyContent: 'center' }}>
      <svg width={1920} height={1080} style={at(0, 0)} fill="none">
        {rails.map((rail, j) => (
          <path
            key={j}
            stroke={j === 19 ? orange : '#b3ada1'}
            strokeWidth={j === 19 ? 4 : 1.25}
            opacity={j === 19 ? 0.98 : 0.36}
            d={rail
              .map(([x, y, z], i) => {
                const k = r / (1 - 0.09 * (z * c - x * s));
                return (
                  (i ? 'L' : 'M') +
                  (960 + (x * c + z * s) * k).toFixed(1) +
                  ' ' +
                  (535 + (y - 0.19 * z) * k).toFixed(1)
                );
              })
              .join('')}
          />
        ))}
      </svg>
      <div
        style={{
          ...at(442, 361, 1036, 327),
          background: 'radial-gradient(ellipse closest-side, #101011 72%,#10101100)',
        }}
      />
      <div style={{ ...at(0, 337, 1920), display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <div
          style={{
            fontSize: 249,
            fontWeight: 800,
            letterSpacing: '-.07em',
            lineHeight: 1.18,
            textShadow: '0 5px 30px #101011',
            clipPath: 'inset(0 ' + (1 - phase(f, 0, 35, coast)) * 100 + '% 0 0)',
          }}
        >
          ReinLab
        </div>
      </div>
      <div
        style={{ ...at(0, 838, 1920), display: 'flex', justifyContent: 'center', alignItems: 'center', gap: 31 }}
      >
        <Line size={74} delay={23}>
          选个工作台，写下你的目标
        </Line>
        <div style={{ opacity: phase(f, 39, 57), transform: 'translateY(' + 30 * (1 - phase(f, 39, 57)) + 'px)' }}>
          <Return size={83} />
        </div>
      </div>
    </AbsoluteFill>
  );
};
