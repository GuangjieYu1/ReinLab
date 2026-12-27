import React from 'react';
import { AbsoluteFill, useCurrentFrame } from 'remotion';
import { FPS, HEIGHT, WIDTH } from './timeline';

/**
 * Pure deterministic 60fps SVG port of `sampleLocalMobius()` from `src/tour/LockdownScene.tsx`.
 * Zero browser rAF, zero canvas flakiness, 100% vector-sharp at 1920x1080 PNG export!
 */
const U_STEPS = 120;
const RAILS = [-1, -0.5, 0, 0.5, 1] as const;
const RIBS = 48;

function sampleLocalMobius(u: number, v: number, out: Float32Array, offset: number): void {
  const su = Math.sin(u);
  const cu = Math.cos(u);
  const denom = 1 + su * su;
  const cx = (cu / denom) * 2.18;
  const cy = ((su * cu) / denom) * 1.98;
  const cz = Math.sin(2 * u) * 0.36;

  const du = 0.002;
  const su2 = Math.sin(u + du);
  const cu2 = Math.cos(u + du);
  const d2 = 1 + su2 * su2;
  const tx = (cu2 / d2) * 2.18 - cx;
  const ty = ((su2 * cu2) / d2) * 1.98 - cy;
  const tz = Math.sin(2 * (u + du)) * 0.36 - cz;
  const tLen = Math.hypot(tx, ty, tz) || 1;
  const ntx = tx / tLen;
  const nty = ty / tLen;
  const ntz = tz / tLen;

  let bx = -nty;
  let by = ntx;
  const bLen = Math.hypot(bx, by) || 1;
  bx /= bLen;
  by /= bLen;

  const nx = -ntz * by;
  const ny = ntz * bx;
  const nz = ntx * by - nty * bx;

  const twist = u * 1.5;
  const ct = Math.cos(twist);
  const st = Math.sin(twist);
  const vw = v * 0.29;
  out[offset] = cx + (bx * ct + nx * st) * vw;
  out[offset + 1] = cy + (by * ct + ny * st) * vw;
  out[offset + 2] = cz + (nz * st) * vw;
}

const RAIL_VERTS: Float32Array[] = RAILS.map((v) => {
  const arr = new Float32Array((U_STEPS + 1) * 3);
  for (let i = 0; i <= U_STEPS; i++) {
    sampleLocalMobius((i / U_STEPS) * Math.PI * 2, v, arr, i * 3);
  }
  return arr;
});

const RIB_VERTS = (() => {
  const arr = new Float32Array(RIBS * 6);
  for (let i = 0; i < RIBS; i++) {
    const u = (i / RIBS) * Math.PI * 2;
    sampleLocalMobius(u, -1, arr, i * 6);
    sampleLocalMobius(u, 1, arr, i * 6 + 3);
  }
  return arr;
})();

export const MobiusWireframe: React.FC<{
  frame?: number;
  centerY?: number;
  scaleMul?: number;
}> = ({ frame: frameProp, centerY = HEIGHT * 0.42, scaleMul = 0.88 }) => {
  const ownFrame = useCurrentFrame();
  const f = frameProp ?? ownFrame;
  // Gentle heroic figure-8 3D orbit — keeps the full ∞ silhouette majestically wide & unclipped!
  const sec = f / FPS;

  const cxHalf = WIDTH * 0.5;
  const scale = Math.min(WIDTH, HEIGHT) * 0.27 * scaleMul;
  const persp = 6.2;

  const rx = 0.28 + Math.sin(sec * 0.72) * 0.15;
  const ry = -0.22 + Math.sin(sec * 0.62) * 0.34;
  const rz = Math.cos(sec * 0.48) * 0.06;
  const t = 1.2 + sec;

  const cyr = Math.cos(ry);
  const syr = Math.sin(ry);
  const cxr = Math.cos(rx);
  const sxr = Math.sin(rx);
  const czr = Math.cos(rz);
  const szr = Math.sin(rz);

  const m00 = cyr * czr - syr * sxr * szr;
  const m01 = -cxr * szr;
  const m02 = syr * czr + cyr * sxr * szr;
  const m10 = cyr * szr + syr * sxr * czr;
  const m11 = cxr * czr;
  const m12 = syr * szr - cyr * sxr * czr;
  const m20 = -syr * cxr;
  const m21 = sxr;
  const m22 = cyr * cxr;

  const project = (lx: number, ly: number, lz: number): [number, number] => {
    const x = m00 * lx + m01 * ly + m02 * lz;
    const y = m10 * lx + m11 * ly + m12 * lz;
    const z = m20 * lx + m21 * ly + m22 * lz;
    const k = (persp / (persp - z)) * scale;
    return [cxHalf + x * k, centerY + y * k];
  };

  const railPaths = RAIL_VERTS.map((verts) => {
    const parts: string[] = [];
    for (let i = 0; i <= U_STEPS; i++) {
      const b = i * 3;
      const [px, py] = project(verts[b], verts[b + 1], verts[b + 2]);
      parts.push(`${i === 0 ? 'M' : 'L'}${px.toFixed(1)},${py.toFixed(1)}`);
    }
    parts.push('Z');
    return parts.join(' ');
  });

  const majorRibs: string[] = [];
  const minorRibs: string[] = [];
  for (let i = 0; i < RIBS; i++) {
    const b0 = i * 6;
    const b1 = b0 + 3;
    const [x0, y0] = project(RIB_VERTS[b0], RIB_VERTS[b0 + 1], RIB_VERTS[b0 + 2]);
    const [x1, y1] = project(RIB_VERTS[b1], RIB_VERTS[b1 + 1], RIB_VERTS[b1 + 2]);
    const cmd = `M${x0.toFixed(1)},${y0.toFixed(1)} L${x1.toFixed(1)},${y1.toFixed(1)}`;
    if (i % 4 === 0) majorRibs.push(cmd);
    else minorRibs.push(cmd);
  }

  // Two travelling energy pulses on the Möbius centerline
  const pulsePts = [0, Math.PI].map((offset) => {
    const u = (t * 1.45 + offset) % (Math.PI * 2);
    const tmp = new Float32Array(3);
    sampleLocalMobius(u, 0, tmp, 0);
    return project(tmp[0], tmp[1], tmp[2]);
  });

  return (
    <AbsoluteFill style={{ pointerEvents: 'none' }}>
      {/* Radial core glow + precision drafting grid */}
      <div
        style={{
          position: 'absolute',
          inset: 0,
          background: [
            `radial-gradient(960px 640px at 50% ${Math.round((centerY / HEIGHT) * 100)}%, rgba(255, 106, 0, 0.22), rgba(255, 106, 0, 0.04) 48%, rgba(10, 11, 13, 0) 75%)`,
            'linear-gradient(to right, rgba(255, 106, 0, 0.055) 1px, transparent 1px)',
            'linear-gradient(to bottom, rgba(255, 106, 0, 0.055) 1px, transparent 1px)',
          ].join(', '),
          backgroundSize: '100% 100%, 64px 64px, 64px 64px',
        }}
      />

      <svg width={WIDTH} height={HEIGHT} viewBox={`0 0 ${WIDTH} ${HEIGHT}`} style={{ position: 'absolute', inset: 0 }}>
        {/* Cross ribs */}
        <path d={minorRibs.join(' ')} fill="none" stroke="rgba(255, 122, 26, 0.24)" strokeWidth={0.9} />
        <path d={majorRibs.join(' ')} fill="none" stroke="rgba(255, 122, 26, 0.48)" strokeWidth={1.35} />

        {/* 5 wireframe rails with layered halo strokes (no slow shadowBlur!) */}
        {railPaths.map((d, rIdx) => {
          const v = RAILS[rIdx];
          if (Math.abs(v) === 1) {
            return (
              <g key={rIdx}>
                <path d={d} fill="none" stroke="rgba(255, 106, 0, 0.16)" strokeWidth={9} />
                <path d={d} fill="none" stroke="rgba(255, 122, 26, 0.34)" strokeWidth={4} />
                <path d={d} fill="none" stroke="rgba(255, 152, 66, 0.96)" strokeWidth={2.0} />
              </g>
            );
          }
          if (v === 0) {
            return <path key={rIdx} d={d} fill="none" stroke="rgba(255, 204, 148, 0.72)" strokeWidth={1.3} />;
          }
          return <path key={rIdx} d={d} fill="none" stroke="rgba(255, 122, 26, 0.38)" strokeWidth={1.0} />;
        })}

        {/* Travelling signal nodes */}
        {pulsePts.map(([px, py], i) => (
          <g key={i}>
            <circle cx={px} cy={py} r={18} fill="rgba(255, 106, 0, 0.22)" />
            <circle cx={px} cy={py} r={7} fill="rgba(255, 138, 46, 0.85)" />
            <circle cx={px} cy={py} r={3.5} fill="#FFFFFF" />
          </g>
        ))}
      </svg>
    </AbsoluteFill>
  );
};
