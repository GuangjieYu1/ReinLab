import { useEffect, useRef } from 'react';
import {
  exitDemoMode,
  restartTour,
  takeOverDemo,
  type LockdownStage,
} from './tourStore';

interface Props {
  stage: LockdownStage;
  probeProgress: number;
  reduced: boolean;
}

/**
 * Full-viewport Canvas2D rotating 3D glowing orange wireframe Möbius infinity (`∞`).
 * Drawn on obsidian `#080808` during Act 10 Lockdown ("RESTRICTED ARCHIVE · X—000").
 */
function LockdownMobiusCanvas({ reduced }: { reduced: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let raf = 0;
    let start = performance.now();

    const resize = () => {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = canvas.clientWidth || window.innerWidth;
      const h = canvas.clientHeight || window.innerHeight;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    window.addEventListener('resize', resize);

    // Parametric 3D twisted figure-8 (lemniscate Möbius ribbon)
    // u in [0, 2*PI], v in [-1, 1]
    const sample = (u: number, v: number, rx: number, ry: number, rz: number) => {
      const su = Math.sin(u);
      const cu = Math.cos(u);
      const denom = 1 + su * su;
      // Lemniscate of Bernoulli in X-Y plane + gentle figure-8 Z elevation
      const cx = (cu / denom) * 2.15;
      const cy = ((su * cu) / denom) * 1.95;
      const cz = Math.sin(2 * u) * 0.34;

      // Tangent approximation for clean ribbon frame
      const du = 0.002;
      const su2 = Math.sin(u + du);
      const cu2 = Math.cos(u + du);
      const d2 = 1 + su2 * su2;
      const tx = (cu2 / d2) * 2.15 - cx;
      const ty = ((su2 * cu2) / d2) * 1.95 - cy;
      const tz = Math.sin(2 * (u + du)) * 0.34 - cz;
      const tLen = Math.hypot(tx, ty, tz) || 1;
      const ntx = tx / tLen;
      const nty = ty / tLen;
      const ntz = tz / tLen;

      // Binormal from up vector (0, 0, 1)
      let bx = -nty;
      let by = ntx;
      let bz = 0;
      const bLen = Math.hypot(bx, by, bz) || 1;
      bx /= bLen;
      by /= bLen;
      bz /= bLen;

      // Normal = T x B
      const nx = nty * bz - ntz * by;
      const ny = ntz * bx - ntx * bz;
      const nz = ntx * by - nty * bx;

      // Half-twist across the infinity loop
      const twist = u * 1.5;
      const ct = Math.cos(twist);
      const st = Math.sin(twist);
      const width = 0.28;
      const ox = (bx * ct + nx * st) * v * width;
      const oy = (by * ct + ny * st) * v * width;
      const oz = (bz * ct + nz * st) * v * width;

      let x = cx + ox;
      let y = cy + oy;
      let z = cz + oz;

      // 3D rotation (Y -> X -> Z)
      const cyr = Math.cos(ry);
      const syr = Math.sin(ry);
      const x1 = x * cyr + z * syr;
      const z1 = -x * syr + z * cyr;

      const cxr = Math.cos(rx);
      const sxr = Math.sin(rx);
      const y2 = y * cxr - z1 * sxr;
      const z2 = y * sxr + z1 * cxr;

      const czr = Math.cos(rz);
      const szr = Math.sin(rz);
      x = x1 * czr - y2 * szr;
      y = x1 * szr + y2 * czr;
      z = z2;

      return { x, y, z };
    };

    const draw = (now: number) => {
      const t = reduced ? 0.8 : (now - start) / 1000;
      const w = canvas.clientWidth || window.innerWidth;
      const h = canvas.clientHeight || window.innerHeight;
      ctx.clearRect(0, 0, w, h);

      // Subtle architectural radial vignette + faint drafting grid
      const grad = ctx.createRadialGradient(w * 0.5, h * 0.5, 20, w * 0.5, h * 0.5, Math.max(w, h) * 0.65);
      grad.addColorStop(0, 'rgba(255, 122, 26, 0.11)');
      grad.addColorStop(0.55, 'rgba(255, 122, 26, 0.025)');
      grad.addColorStop(1, 'rgba(8, 8, 8, 0)');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);

      // Precision drafting crosshairs
      ctx.save();
      ctx.strokeStyle = 'rgba(255, 122, 26, 0.08)';
      ctx.lineWidth = 1;
      const step = 64;
      for (let gx = (w * 0.5) % step; gx < w; gx += step) {
        ctx.beginPath();
        ctx.moveTo(gx, 0);
        ctx.lineTo(gx, h);
        ctx.stroke();
      }
      for (let gy = (h * 0.5) % step; gy < h; gy += step) {
        ctx.beginPath();
        ctx.moveTo(0, gy);
        ctx.lineTo(w, gy);
        ctx.stroke();
      }
      ctx.restore();

      // Rotating wireframe Möbius ∞
      const scale = Math.min(w, h) * 0.255;
      const persp = 5.4;
      const rx = 0.34 + Math.sin(t * 0.55) * 0.22;
      const ry = t * 0.42;
      const rz = Math.sin(t * 0.28) * 0.12;

      const project = (p: { x: number; y: number; z: number }) => {
        const k = persp / (persp - p.z);
        return {
          px: w * 0.5 + p.x * scale * k,
          py: h * 0.5 + p.y * scale * k,
          z: p.z,
          k,
        };
      };

      // Longitudinal wireframe rails
      const U_STEPS = 128;
      const RAILS = [-1, -0.5, 0, 0.5, 1];
      ctx.save();
      for (let rIdx = 0; rIdx < RAILS.length; rIdx++) {
        const v = RAILS[rIdx];
        const isEdge = Math.abs(v) === 1;
        const isCenter = v === 0;
        ctx.beginPath();
        for (let i = 0; i <= U_STEPS; i++) {
          const u = (i / U_STEPS) * Math.PI * 2;
          const pt = project(sample(u, v, rx, ry, rz));
          if (i === 0) ctx.moveTo(pt.px, pt.py);
          else ctx.lineTo(pt.px, pt.py);
        }
        ctx.closePath();
        ctx.strokeStyle = isEdge
          ? 'rgba(255, 132, 36, 0.92)'
          : isCenter
            ? 'rgba(255, 186, 118, 0.58)'
            : 'rgba(255, 122, 26, 0.34)';
        ctx.lineWidth = isEdge ? 1.85 : isCenter ? 1.15 : 0.85;
        ctx.shadowColor = '#ff7a1a';
        ctx.shadowBlur = isEdge ? 14 : 6;
        ctx.stroke();
      }

      // Cross-sectional ribs
      const RIBS = 48;
      ctx.shadowBlur = 4;
      for (let i = 0; i < RIBS; i++) {
        const u = (i / RIBS) * Math.PI * 2;
        const p0 = project(sample(u, -1, rx, ry, rz));
        const p1 = project(sample(u, 1, rx, ry, rz));
        const depthAlpha = Math.max(0.14, Math.min(0.62, 0.34 + (p0.z + p1.z) * 0.14));
        ctx.beginPath();
        ctx.moveTo(p0.px, p0.py);
        ctx.lineTo(p1.px, p1.py);
        ctx.strokeStyle = `rgba(255, 122, 26, ${depthAlpha.toFixed(2)})`;
        ctx.lineWidth = i % 4 === 0 ? 1.15 : 0.7;
        ctx.stroke();
      }

      // Orbiting signal pulses riding the Möbius loop
      const PULSE_COUNT = 5;
      for (let p = 0; p < PULSE_COUNT; p++) {
        const u = ((t * 0.9 + (p / PULSE_COUNT) * Math.PI * 2) % (Math.PI * 2));
        const pt = project(sample(u, p % 2 === 0 ? 1 : -1, rx, ry, rz));
        ctx.beginPath();
        ctx.arc(pt.px, pt.py, 3.2 * pt.k, 0, Math.PI * 2);
        ctx.fillStyle = '#fff3e6';
        ctx.shadowColor = '#ff7a1a';
        ctx.shadowBlur = 18;
        ctx.fill();
      }

      // Outer calibration ring
      const ringR = Math.min(w, h) * 0.41;
      ctx.shadowBlur = 0;
      ctx.strokeStyle = 'rgba(255, 122, 26, 0.16)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 8]);
      ctx.beginPath();
      ctx.arc(w * 0.5, h * 0.5, ringR, t * 0.15, t * 0.15 + Math.PI * 1.72);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();

      if (!reduced) {
        raf = requestAnimationFrame(draw);
      }
    };

    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', resize);
    };
  }, [reduced]);

  return <canvas ref={canvasRef} className="tl-canvas" aria-hidden="true" />;
}

export default function LockdownScene({ stage, probeProgress, reduced }: Props) {
  if (stage === 'none') return null;

  if (stage === 'boot') {
    return (
      <div className="tl-root tl-boot" data-reduced={reduced || undefined} role="status" aria-live="polite">
        <div className="tl-boot-grid" aria-hidden="true" />
        <div className="tl-boot-inner">
          <div className="tl-boot-eyebrow rh-mono">RHINE LAB LLC. · SYNTHESIZE INFORMATION ANALYSIS OS</div>
          <div className="tl-boot-glyphs" aria-label="Plus Minus Equals Infinity">
            <span className="tl-g1">＋</span>
            <span className="tl-g2">−</span>
            <span className="tl-g3">＝</span>
            <span className="tl-g4">∞</span>
          </div>
          <div className="tl-boot-sub rh-mono">
            <span>GUIDED ARCHIVE WALKTHROUGH</span>
            <i>·</i>
            <span>DEMO · VISITOR-01</span>
            <i>·</i>
            <span>ISOLATED SESSION</span>
          </div>
        </div>
      </div>
    );
  }

  if (stage === 'probing') {
    const pct = Math.max(0, Math.min(99, Math.round(probeProgress)));
    return (
      <div className="tl-root tl-probing" data-reduced={reduced || undefined} role="status" aria-live="polite">
        <div className="tl-scanline" aria-hidden="true" />
        <div className="tl-reticle" aria-hidden="true">
          <i className="tl-rc tl-rc-tl" />
          <i className="tl-rc tl-rc-tr" />
          <i className="tl-rc tl-rc-bl" />
          <i className="tl-rc tl-rc-br" />
          <span className="tl-reticle-ring" />
          <span className="tl-reticle-cross" />
        </div>
        <div className="tl-probe-card">
          <div className="tl-probe-head rh-mono">
            <span className="tl-probe-dot" />
            <b>RESTRICTED CHANNEL</b>
            <span>CLEARANCE CHECK</span>
          </div>
          <div className="tl-probe-title rh-mono">ACCESSING ARCHIVE · X—000 · CLASSIFIED</div>
          <div className="tl-probe-bar">
            <i style={{ width: `${pct}%` }} />
          </div>
          <div className="tl-probe-meta rh-mono">
            <span>CROSS-CHECKING AUTHORIZATION KEY</span>
            <b>PROCESSING {pct}%</b>
          </div>
        </div>
      </div>
    );
  }

  if (stage === 'glitch') {
    return (
      <div className="tl-root tl-glitch" data-reduced={reduced || undefined} role="alert">
        <div className="tl-glitch-layer tl-glitch-r" aria-hidden="true" />
        <div className="tl-glitch-layer tl-glitch-c" aria-hidden="true" />
        <div className="tl-glitch-slice tl-s1" aria-hidden="true" />
        <div className="tl-glitch-slice tl-s2" aria-hidden="true" />
        <div className="tl-glitch-stamp rh-mono">
          <span>ERR // 0x403 · ARCHIVE X—000</span>
          <b>SECURITY INTERRUPT</b>
        </div>
      </div>
    );
  }

  if (stage === 'lockdown') {
    return (
      <div className="tl-root tl-lockdown" data-reduced={reduced || undefined} role="alert" aria-live="assertive">
        <LockdownMobiusCanvas reduced={reduced} />
        <div className="tl-lockdown-scan" aria-hidden="true" />

        <div className="tl-tel tl-tel-tl rh-mono" aria-hidden="true">
          <b>RHINE LAB · DEFENSE PROTOCOL</b>
          <span>ARCHIVE // X—000 · LEVEL 05 CLASSIFIED</span>
          <span>CHANNEL STATUS: QUARANTINED</span>
        </div>

        <div className="tl-tel tl-tel-bl rh-mono" aria-hidden="true">
          <span>FILTER // LOWPASS 440 HZ</span>
          <span>VISITOR // DEMO · VISITOR-01</span>
          <span>ACTION // REDIRECT TO PUBLIC CHANNEL</span>
        </div>

        <section className="tl-warn-modal" aria-label="Security Lockdown Warning">
          <div className="tl-warn-top">
            <svg className="tl-warn-tri" viewBox="0 0 24 22" aria-hidden="true">
              <path d="M12 2 23 21H1z" />
              <path d="M12 8.5v6M12 17.5v1" />
            </svg>
            <span className="tl-warn-badge rh-mono">WARNING</span>
            <span className="tl-warn-code rh-mono">SEC-403 · X—000</span>
          </div>
          <h2 className="tl-warn-title rh-mono">AUTHENTICATION FAILED</h2>
          <ul className="tl-warn-list rh-mono">
            <li>
              <i />
              <span>ILLICIT ACCESS DETECTED · CLASSIFIED SECTOR</span>
            </li>
            <li>
              <i />
              <span>PERMISSION DENIED · CLEARANCE INSUFFICIENT</span>
            </li>
            <li>
              <i />
              <span>RETURNING TO PUBLIC CHANNEL...</span>
            </li>
          </ul>
          <div className="tl-warn-foot rh-mono">
            <span>RHINE LAB INTERNAL SECURITY</span>
            <b>PUBLIC CHANNEL RESTORE PENDING</b>
          </div>
        </section>
      </div>
    );
  }

  if (stage === 'dissolve') {
    return (
      <div className="tl-root tl-dissolve" data-reduced={reduced || undefined} aria-hidden="true">
        <div className="tl-dissolve-wipe" />
        <div className="tl-dissolve-grid" />
        <div className="tl-dissolve-label rh-mono">PUBLIC CHANNEL RESTORED · REINLAB OS</div>
      </div>
    );
  }

  // stage === 'finale'
  return (
    <div className="tl-root tl-finale" data-reduced={reduced || undefined} role="dialog" aria-modal="false" aria-label="ReinLab 导览结束">
      <div className="tl-finale-grid" aria-hidden="true" />
      <article className="tl-finale-card">
        <div className="tl-finale-eyebrow rh-mono">
          <span>RHINE LAB LLC. · GUIDED TOUR COMPLETE</span>
          <b>DEMO · VISITOR-01</b>
        </div>
        <div className="tl-finale-mark" aria-hidden="true">
          <span className="tl-fm-sym">＋</span>
          <span className="tl-fm-inf">∞</span>
          <span className="tl-fm-sym">−</span>
        </div>
        <h1 className="tl-finale-title rh-display">REINLAB · ANALYSIS OS</h1>
        <p className="tl-finale-en">Add knowledge. Subtract limits. Welcome to ReinLab.</p>
        <p className="tl-finale-zh">知识做加法，边界做减法。欢迎来到 ReinLab。</p>

        <div className="tl-finale-benches rh-mono" aria-label="Seven Workbenches">
          <span>01 CURR</span>
          <span>02 RSCH</span>
          <span>03 ENGR</span>
          <span>04 CRTV</span>
          <span>05 AUTO</span>
          <span>06 EXPL</span>
          <span>07 DATA</span>
        </div>

        <div className="tl-finale-actions">
          <button
            type="button"
            className="tl-btn tl-btn-primary"
            data-tour-finale-takeover="true"
            onClick={() => takeOverDemo()}
          >
            <span>接管示例账号自由体验</span>
            <small className="rh-mono">EXPLORE DEMO</small>
          </button>
          <button
            type="button"
            className="tl-btn"
            data-tour-finale-replay="true"
            onClick={() => restartTour()}
          >
            <span>重播导览</span>
            <small className="rh-mono">REPLAY</small>
          </button>
          <button
            type="button"
            className="tl-btn tl-btn-ghost"
            data-tour-finale-exit="true"
            onClick={() => exitDemoMode()}
          >
            <span>退出返回</span>
            <small className="rh-mono">EXIT</small>
          </button>
        </div>
      </article>
    </div>
  );
}
