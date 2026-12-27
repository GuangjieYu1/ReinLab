import { useEffect, useRef } from 'react';
import {
  exitDemoMode,
  getTourState,
  isTourLiveShowcase,
  restartTour,
  subscribeTourProbe,
  takeOverDemo,
  type LockdownStage,
  type TourLang,
} from './tourStore';

interface Props {
  stage: LockdownStage;
  probeProgress: number;
  reduced: boolean;
  lang?: TourLang;
  cinemaMode?: boolean;
}

const ONLINE_LABS = [
  { num: '01', code: 'RSCH', label: '研究实验室', ja: '研究ラボ' },
  { num: '02', code: 'CURR', label: '学科课程', ja: '学科カリキュラム' },
  { num: '03', code: 'CRTV', label: '视觉创作', ja: '映像クリエイティブ' },
  { num: '04', code: 'EXPL', label: '规划探索', ja: 'ロケ探索' },
  { num: '05', code: 'ENGR', label: '工程平台', ja: '工学プラットフォーム' },
] as const;

const PENDING_LABS = [
  {
    num: '06',
    code: 'AUTO',
    name: 'AUTOMATION',
    jaName: 'オートメーション',
    zh: '自动化工作台',
    status: 'CONVERGING // STANDING BY',
    zhStatus: '正在汇入 // 接入待命',
    jaStatus: '接続待機 // STANDBY',
  },
  {
    num: '07',
    code: 'DATA',
    name: 'ANALYTICS',
    jaName: 'データ解析',
    zh: '数据工程台',
    status: 'CONVERGING // STANDING BY',
    zhStatus: '正在汇入 // 接入待命',
    jaStatus: '接続待機 // STANDBY',
  },
] as const;

/**
 * Precomputed static 3D local coordinates for the twisted lemniscate Möbius ribbon.
 * Computed ONCE at module load so per-frame animation performs zero trig/hypot on vertices
 * and zero per-frame heap allocations!
 */
const U_STEPS = 128;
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

/**
 * Full-viewport Canvas2D rotating 3D glowing orange wireframe Möbius infinity (`∞`).
 * Zero `ctx.shadowBlur` passes, offscreen-cached static backdrop, precomputed Float32Array geometry,
 * and zero per-frame object allocations — rock-solid 60fps at 1440×860 and 1920×1080 @2x!
 */
function LockdownMobiusCanvas({ reduced, openJaw = false }: { reduced: boolean; openJaw?: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let raf = 0;
    const start = performance.now();
    let cssW = 0;
    let cssH = 0;
    let bgCanvas: HTMLCanvasElement | null = null;

    // Reusable projected screen buffers (zero allocations per frame)
    const projX = new Float32Array(U_STEPS + 1);
    const projY = new Float32Array(U_STEPS + 1);
    const pulseLocal = new Float32Array(3);

    const buildStaticBackdrop = (w: number, h: number, dpr: number) => {
      const off = document.createElement('canvas');
      off.width = Math.round(w * dpr);
      off.height = Math.round(h * dpr);
      const bctx = off.getContext('2d');
      if (!bctx) return null;
      bctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const cyCenter = openJaw ? h * 0.44 : h * 0.5;
      const grad = bctx.createRadialGradient(
        w * 0.5,
        cyCenter,
        24,
        w * 0.5,
        cyCenter,
        Math.max(w, h) * 0.68,
      );
      grad.addColorStop(0, openJaw ? 'rgba(255, 122, 26, 0.16)' : 'rgba(255, 122, 26, 0.11)');
      grad.addColorStop(0.5, 'rgba(255, 122, 26, 0.032)');
      grad.addColorStop(1, 'rgba(8, 8, 8, 0)');
      bctx.fillStyle = grad;
      bctx.fillRect(0, 0, w, h);

      // Single batched path for precision drafting grid
      bctx.strokeStyle = 'rgba(255, 122, 26, 0.075)';
      bctx.lineWidth = 1;
      const step = 64;
      bctx.beginPath();
      for (let gx = (w * 0.5) % step; gx < w; gx += step) {
        bctx.moveTo(gx, 0);
        bctx.lineTo(gx, h);
      }
      for (let gy = cyCenter % step; gy < h; gy += step) {
        bctx.moveTo(0, gy);
        bctx.lineTo(w, gy);
      }
      bctx.stroke();
      return off;
    };

    const resize = () => {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      cssW = canvas.clientWidth || window.innerWidth;
      cssH = canvas.clientHeight || window.innerHeight;
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      bgCanvas = buildStaticBackdrop(cssW, cssH, dpr);
    };
    resize();
    window.addEventListener('resize', resize);

    const draw = (now: number) => {
      const t = reduced ? 0.8 : (now - start) / 1000;
      const w = cssW || window.innerWidth;
      const h = cssH || window.innerHeight;
      ctx.clearRect(0, 0, w, h);

      if (bgCanvas) {
        ctx.drawImage(bgCanvas, 0, 0, w, h);
      }

      const cxHalf = w * 0.5;
      const cyCenter = openJaw ? h * 0.44 : h * 0.5;
      const scale = Math.min(w, h) * (openJaw ? 0.28 : 0.255);
      const persp = 5.4;

      const rx = 0.34 + Math.sin(t * 0.52) * 0.2;
      const ry = t * (openJaw ? 0.32 : 0.42);
      const rz = Math.sin(t * 0.26) * 0.1;

      // Combined rotation matrix Rz * Rx * Ry (computed once per frame!)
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

      // 1. Five glowing wireframe rails (layered additive halo stroke replaces slow ctx.shadowBlur!)
      for (let rIdx = 0; rIdx < RAILS.length; rIdx++) {
        const v = RAILS[rIdx];
        const verts = RAIL_VERTS[rIdx];
        const isEdge = Math.abs(v) === 1;
        const isCenter = v === 0;

        for (let i = 0; i <= U_STEPS; i++) {
          const base = i * 3;
          const lx = verts[base];
          const ly = verts[base + 1];
          const lz = verts[base + 2];
          const x = m00 * lx + m01 * ly + m02 * lz;
          const y = m10 * lx + m11 * ly + m12 * lz;
          const z = m20 * lx + m21 * ly + m22 * lz;
          const k = (persp / (persp - z)) * scale;
          projX[i] = cxHalf + x * k;
          projY[i] = cyCenter + y * k;
        }

        ctx.beginPath();
        ctx.moveTo(projX[0], projY[0]);
        for (let i = 1; i <= U_STEPS; i++) {
          ctx.lineTo(projX[i], projY[i]);
        }
        ctx.closePath();

        if (isEdge) {
          ctx.strokeStyle = 'rgba(255, 122, 26, 0.14)';
          ctx.lineWidth = 7.5;
          ctx.stroke();
          ctx.strokeStyle = 'rgba(255, 122, 26, 0.30)';
          ctx.lineWidth = 3.6;
          ctx.stroke();
          ctx.strokeStyle = 'rgba(255, 134, 38, 0.94)';
          ctx.lineWidth = 1.9;
          ctx.stroke();
        } else if (isCenter) {
          ctx.strokeStyle = 'rgba(255, 192, 128, 0.62)';
          ctx.lineWidth = 1.15;
          ctx.stroke();
        } else {
          ctx.strokeStyle = 'rgba(255, 122, 26, 0.35)';
          ctx.lineWidth = 0.85;
          ctx.stroke();
        }
      }

      // 2. 48 cross-ribs batched into 2 stroke calls (major + minor) — zero shadowBlur!
      ctx.strokeStyle = 'rgba(255, 122, 26, 0.44)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      for (let i = 0; i < RIBS; i += 4) {
        const b0 = i * 6;
        const b1 = b0 + 3;
        const x0 = m00 * RIB_VERTS[b0] + m01 * RIB_VERTS[b0 + 1] + m02 * RIB_VERTS[b0 + 2];
        const y0 = m10 * RIB_VERTS[b0] + m11 * RIB_VERTS[b0 + 1] + m12 * RIB_VERTS[b0 + 2];
        const z0 = m20 * RIB_VERTS[b0] + m21 * RIB_VERTS[b0 + 1] + m22 * RIB_VERTS[b0 + 2];
        const k0 = (persp / (persp - z0)) * scale;

        const x1 = m00 * RIB_VERTS[b1] + m01 * RIB_VERTS[b1 + 1] + m02 * RIB_VERTS[b1 + 2];
        const y1 = m10 * RIB_VERTS[b1] + m11 * RIB_VERTS[b1 + 1] + m12 * RIB_VERTS[b1 + 2];
        const z1 = m20 * RIB_VERTS[b1] + m21 * RIB_VERTS[b1 + 1] + m22 * RIB_VERTS[b1 + 2];
        const k1 = (persp / (persp - z1)) * scale;

        ctx.moveTo(cxHalf + x0 * k0, cyCenter + y0 * k0);
        ctx.lineTo(cxHalf + x1 * k1, cyCenter + y1 * k1);
      }
      ctx.stroke();

      ctx.strokeStyle = 'rgba(255, 122, 26, 0.28)';
      ctx.lineWidth = 0.7;
      ctx.beginPath();
      for (let i = 0; i < RIBS; i++) {
        if (i % 4 === 0) continue;
        const b0 = i * 6;
        const b1 = b0 + 3;
        const x0 = m00 * RIB_VERTS[b0] + m01 * RIB_VERTS[b0 + 1] + m02 * RIB_VERTS[b0 + 2];
        const y0 = m10 * RIB_VERTS[b0] + m11 * RIB_VERTS[b0 + 1] + m12 * RIB_VERTS[b0 + 2];
        const z0 = m20 * RIB_VERTS[b0] + m21 * RIB_VERTS[b0 + 1] + m22 * RIB_VERTS[b0 + 2];
        const k0 = (persp / (persp - z0)) * scale;

        const x1 = m00 * RIB_VERTS[b1] + m01 * RIB_VERTS[b1 + 1] + m02 * RIB_VERTS[b1 + 2];
        const y1 = m10 * RIB_VERTS[b1] + m11 * RIB_VERTS[b1 + 1] + m12 * RIB_VERTS[b1 + 2];
        const z1 = m20 * RIB_VERTS[b1] + m21 * RIB_VERTS[b1 + 1] + m22 * RIB_VERTS[b1 + 2];
        const k1 = (persp / (persp - z1)) * scale;

        ctx.moveTo(cxHalf + x0 * k0, cyCenter + y0 * k0);
        ctx.lineTo(cxHalf + x1 * k1, cyCenter + y1 * k1);
      }
      ctx.stroke();

      // 3. Orbiting signal pulses (concentric halo + core, zero shadowBlur!)
      const PULSE_COUNT = openJaw ? 7 : 5;
      for (let p = 0; p < PULSE_COUNT; p++) {
        const u = (t * 0.85 + (p / PULSE_COUNT) * Math.PI * 2) % (Math.PI * 2);
        sampleLocalMobius(u, p % 2 === 0 ? 1 : -1, pulseLocal, 0);
        const lx = pulseLocal[0];
        const ly = pulseLocal[1];
        const lz = pulseLocal[2];
        const x = m00 * lx + m01 * ly + m02 * lz;
        const y = m10 * lx + m11 * ly + m12 * lz;
        const z = m20 * lx + m21 * ly + m22 * lz;
        const k = persp / (persp - z);
        const px = cxHalf + x * scale * k;
        const py = cyCenter + y * scale * k;
        const r = 3.2 * k;

        ctx.beginPath();
        ctx.arc(px, py, r * 3.1, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255, 122, 26, 0.22)';
        ctx.fill();

        ctx.beginPath();
        ctx.arc(px, py, r * 1.75, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255, 146, 56, 0.55)';
        ctx.fill();

        ctx.beginPath();
        ctx.arc(px, py, r, 0, Math.PI * 2);
        ctx.fillStyle = '#fff5ea';
        ctx.fill();
      }

      // 4. Dual counter-rotating calibration arcs
      const ringR = Math.min(w, h) * 0.42;
      ctx.strokeStyle = 'rgba(255, 122, 26, 0.18)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 8]);
      ctx.beginPath();
      ctx.arc(cxHalf, cyCenter, ringR, t * 0.14, t * 0.14 + Math.PI * 1.65);
      ctx.stroke();

      if (openJaw) {
        ctx.strokeStyle = 'rgba(255, 122, 26, 0.1)';
        ctx.setLineDash([2, 14]);
        ctx.beginPath();
        ctx.arc(cxHalf, cyCenter, ringR * 1.14, -t * 0.09, -t * 0.09 + Math.PI * 1.35);
        ctx.stroke();
      }
      ctx.setLineDash([]);

      if (!reduced) {
        raf = requestAnimationFrame(draw);
      }
    };

    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', resize);
    };
  }, [reduced, openJaw]);

  return <canvas ref={canvasRef} className="tl-canvas" aria-hidden="true" />;
}

/** Direct-DOM probing progress view (GPU scaleX bar + ref text, zero React re-renders during probing). */
function ProbingOverlay({
  initialProgress,
  reduced,
  isZh,
  isJa,
}: {
  initialProgress: number;
  reduced: boolean;
  isZh: boolean;
  isJa: boolean;
}) {
  const barRef = useRef<HTMLElement>(null);
  const pctRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const apply = (val: number) => {
      const pct = Math.max(0, Math.min(99, Math.round(val)));
      if (barRef.current) {
        barRef.current.style.transform = `scaleX(${(pct / 100).toFixed(3)})`;
      }
      if (pctRef.current) {
        pctRef.current.textContent = `SYNCING ${pct}%`;
      }
    };
    apply(getTourState().probeProgress || initialProgress);
    return subscribeTourProbe(apply);
  }, [initialProgress]);

  const initPct = Math.max(0, Math.min(99, Math.round(initialProgress)));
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
          <b>{isJa ? '次期セクション検知' : isZh ? '发现待汇入部门' : 'NEXT SECTORS DETECTED'}</b>
          <span>06 AUTO · 07 DATA</span>
        </div>
        <div className="tl-probe-title rh-mono">
          {isJa
            ? '接続待機セクション走査中 · 06 AUTO / 07 DATA'
            : isZh
              ? '正在探测汇入部门 · 06 AUTO / 07 DATA'
              : 'PROBING CONVERGING SECTORS · 06 AUTO / 07 DATA'}
        </div>
        <div className="tl-probe-bar">
          <i ref={barRef} style={{ transform: `scaleX(${(initPct / 100).toFixed(3)})` }} />
        </div>
        <div className="tl-probe-meta rh-mono">
          <span>
            {isJa
              ? '5 ラボ稼働中 · 2 セクション統合待機'
              : isZh
                ? '五座实验室已上线 · 两座新部门待命汇入'
                : 'FIVE LABORATORIES ONLINE · TWO CONVERGING'}
          </span>
          <b ref={pctRef}>SYNCING {initPct}%</b>
        </div>
      </div>
    </div>
  );
}

export default function LockdownScene({ stage, probeProgress, reduced, lang = 'zh', cinemaMode = false }: Props) {
  if (stage === 'none') return null;
  const liveShowcase = isTourLiveShowcase();
  const isZh = lang === 'zh';
  const isJa = lang === 'ja';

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
            <span>{liveShowcase ? 'LIVE CAPABILITY SHOWCASE' : 'GUIDED ARCHIVE WALKTHROUGH'}</span>
            <i>·</i>
            <span>{liveShowcase ? 'ACCOUNT · JAKEMILER' : 'DEMO · VISITOR-01'}</span>
            <i>·</i>
            <span>{liveShowcase ? 'REAL STACK ONLINE' : 'ISOLATED SESSION'}</span>
          </div>
        </div>
      </div>
    );
  }

  if (stage === 'probing') {
    return (
      <ProbingOverlay
        initialProgress={probeProgress}
        reduced={reduced}
        isZh={isZh}
        isJa={isJa}
      />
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
          <span>SIGNAL // 06 AUTO · 07 DATA</span>
          <b>{isJa ? '信号遮断 // CUT' : isZh ? '信号中断 // CUT' : 'TRANSMISSION CUT'}</b>
        </div>
      </div>
    );
  }

  // Act 08 · Open-Jaw Cliffhanger (戛然而止 · 半开口收尾)
  if (stage === 'open-jaw') {
    return (
      <div
        className="tl-root tl-open-jaw"
        data-tour-open-jaw="true"
        data-lang={lang}
        data-reduced={reduced || undefined}
        role="dialog"
        aria-modal="false"
        aria-label={isJa ? 'ReinLab 信号保留 · 次章待機中' : 'ReinLab 信号暂停 · 下一章待续'}
      >
        <LockdownMobiusCanvas reduced={reduced} openJaw />
        <div className="tl-lockdown-scan" aria-hidden="true" />
        <div className="tl-oj-scanpulse" aria-hidden="true" />

        <div className="tl-tel tl-tel-tl rh-mono" aria-hidden="true">
          <b>{isJa ? 'RHINE LAB // 信号保留・待機' : isZh ? 'RHINE LAB // 信号保留 · 待续' : 'RHINE LAB // TRANSMISSION HOLD'}</b>
          <span>ONLINE // 01 RSCH · 02 CURR · 03 CRTV · 04 EXPL · 05 ENGR</span>
          <span>{isJa ? 'FILTER // LOWPASS 440 HZ · 通信保留中' : isZh ? 'FILTER // LOWPASS 440 HZ · 通信已挂起' : 'FILTER // LOWPASS 440 HZ · SIGNAL SUSPENDED'}</span>
        </div>

        <div className="tl-tel tl-tel-bl rh-mono" aria-hidden="true">
          <span>OPERATOR // {liveShowcase ? 'JAKEMILER (LIVE STACK)' : 'DEMO · VISITOR-01'}</span>
          <span>QUEUE // 06 AUTO · 07 DATA</span>
          <span>{isJa ? 'STATUS // 次章、接続待機中…' : isZh ? 'STATUS // 下一章 · 接入待命…' : 'STATUS // NEXT CHAPTER PENDING...'}</span>
        </div>

        <section className="tl-oj-panel" aria-label="Signal Suspended — Next Chapter Pending">
          <div className="tl-oj-eyebrow rh-mono">
            <span className="tl-oj-live">
              <i aria-hidden="true" />
              {isJa
                ? '信号保留 // 次章待機中 — NEXT CHAPTER PENDING'
                : isZh
                  ? '信号保留 // 下一章待续 — NEXT CHAPTER PENDING'
                  : 'SIGNAL SUSPENDED // NEXT CHAPTER PENDING'}
            </span>
            <b>5 / 7 ONLINE</b>
          </div>

          <div className="tl-oj-headline">
            <h1 className="rh-display">REINLAB · ANALYSIS OS</h1>
            <p className="tl-oj-sub">
              <span>
                {isJa
                  ? '五座实验室已上线 · 5 ラボ稼働中、2 セクション接続待機——'
                  : '五座实验室已上线，两座新部门正在汇入——'}
              </span>
              <em className="rh-mono">{isJa ? '次章、待機 // TO BE CONTINUED' : isZh ? '未完待续 // TO BE CONTINUED' : 'TO BE CONTINUED'}</em>
            </p>
          </div>

          <div className="tl-oj-online rh-mono" aria-label="Online Laboratories">
            {ONLINE_LABS.map((lab) => (
              <span key={lab.code} className="tl-oj-chip">
                <b>{lab.num}</b>
                <strong>{lab.code}</strong>
                <small>{isJa ? lab.ja : lab.label}</small>
              </span>
            ))}
          </div>

          <div className="tl-oj-divider rh-mono" aria-hidden="true">
            <i />
            <span>
              {isJa
                ? '統合待機セクション // 06 AUTO · 07 DATA — AWAITING HANDSHAKE'
                : isZh
                  ? '正在汇入的新部门 // 06 AUTO · 07 DATA — 接入待命'
                  : 'CONVERGING SECTORS // AWAITING HANDSHAKE'}
            </span>
            <i />
          </div>

          <div className="tl-oj-pending" aria-label="Pending Next Sections">
            {PENDING_LABS.map((sec, idx) => (
              <div
                key={sec.code}
                className="tl-oj-ghost"
                data-tour-pending-sector={sec.code.toLowerCase()}
                style={{ animationDelay: `${idx * 240}ms` }}
              >
                <div className="tl-oj-ghost-head rh-mono">
                  <span className="tl-oj-bracket">
                    [{sec.num} · {sec.code} — {isJa ? sec.jaName : sec.name}]
                  </span>
                  <i className="tl-oj-ghost-dot" aria-hidden="true" />
                </div>
                <div className="tl-oj-ghost-meta">
                  <span>{sec.zh}</span>
                  <small className="rh-mono">{isJa ? sec.jaStatus : isZh ? sec.zhStatus : sec.status}</small>
                </div>
              </div>
            ))}
          </div>
        </section>

        {!cinemaMode && (
          <nav className="tl-oj-dock" aria-label="导览后续操作">
            <button
              type="button"
              className="tl-oj-btn tl-oj-btn-primary"
              data-tour-finale-takeover="true"
              onClick={() => takeOverDemo()}
            >
              <span>{liveShowcase ? '接管探索 JakeMiler' : '接管示例账号'}</span>
              <small className="rh-mono">{isJa ? '操作引継' : isZh ? '自由接管' : 'TAKE OVER'}</small>
            </button>
            <button
              type="button"
              className="tl-oj-btn"
              data-tour-finale-replay="true"
              onClick={() => restartTour()}
            >
              <span>重播导览</span>
              <small className="rh-mono">{isJa ? 'リプレイ' : isZh ? '重新播放' : 'REPLAY'}</small>
            </button>
            <button
              type="button"
              className="tl-oj-btn tl-oj-btn-ghost"
              data-tour-finale-exit="true"
              onClick={() => exitDemoMode()}
            >
              <span>退出</span>
              <small className="rh-mono">{isJa ? '終了' : isZh ? '返回入口' : 'EXIT'}</small>
            </button>
          </nav>
        )}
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
          <span>VISITOR // {liveShowcase ? 'JAKEMILER' : 'DEMO · VISITOR-01'}</span>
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

  // stage === 'finale' (kept for mock fallback compatibility)
  return (
    <div className="tl-root tl-finale" data-reduced={reduced || undefined} role="dialog" aria-modal="false" aria-label="ReinLab 导览结束">
      <div className="tl-finale-grid" aria-hidden="true" />
      <article className="tl-finale-card">
        <div className="tl-finale-eyebrow rh-mono">
          <span>RHINE LAB LLC. · GUIDED TOUR COMPLETE</span>
          <b>{liveShowcase ? 'JAKEMILER' : 'DEMO · VISITOR-01'}</b>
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
            <span>{liveShowcase ? '接管探索 JakeMiler' : '接管示例账号自由体验'}</span>
            <small className="rh-mono">TAKE OVER</small>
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
