import { useEffect, useRef } from 'react';
import {
  exitDemoMode,
  isTourLiveShowcase,
  restartTour,
  takeOverDemo,
  type LockdownStage,
  type TourLang,
} from './tourStore';

interface Props {
  stage: LockdownStage;
  probeProgress: number;
  reduced: boolean;
  lang?: TourLang;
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
 * Full-viewport Canvas2D rotating 3D glowing orange wireframe Möbius infinity (`∞`).
 * Drawn on obsidian `#080808` during Lockdown & Act 08 Open-Jaw Cliffhanger.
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
    const sample = (u: number, v: number, rx: number, ry: number, rz: number) => {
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
      let bz = 0;
      const bLen = Math.hypot(bx, by, bz) || 1;
      bx /= bLen;
      by /= bLen;
      bz /= bLen;

      const nx = nty * bz - ntz * by;
      const ny = ntz * bx - ntx * bz;
      const nz = ntx * by - nty * bx;

      const twist = u * 1.5;
      const ct = Math.cos(twist);
      const st = Math.sin(twist);
      const width = 0.29;
      const ox = (bx * ct + nx * st) * v * width;
      const oy = (by * ct + ny * st) * v * width;
      const oz = (bz * ct + nz * st) * v * width;

      let x = cx + ox;
      let y = cy + oy;
      let z = cz + oz;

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

      // Center slightly higher on open-jaw so the wireframe ∞ crowns the cliffhanger card
      const cyCenter = openJaw ? h * 0.44 : h * 0.5;

      // Subtle architectural radial vignette
      const grad = ctx.createRadialGradient(w * 0.5, cyCenter, 24, w * 0.5, cyCenter, Math.max(w, h) * 0.68);
      grad.addColorStop(0, openJaw ? 'rgba(255, 122, 26, 0.16)' : 'rgba(255, 122, 26, 0.11)');
      grad.addColorStop(0.5, 'rgba(255, 122, 26, 0.032)');
      grad.addColorStop(1, 'rgba(8, 8, 8, 0)');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);

      // Precision drafting grid
      ctx.save();
      ctx.strokeStyle = 'rgba(255, 122, 26, 0.075)';
      ctx.lineWidth = 1;
      const step = 64;
      for (let gx = (w * 0.5) % step; gx < w; gx += step) {
        ctx.beginPath();
        ctx.moveTo(gx, 0);
        ctx.lineTo(gx, h);
        ctx.stroke();
      }
      for (let gy = cyCenter % step; gy < h; gy += step) {
        ctx.beginPath();
        ctx.moveTo(0, gy);
        ctx.lineTo(w, gy);
        ctx.stroke();
      }
      ctx.restore();

      const scale = Math.min(w, h) * (openJaw ? 0.28 : 0.255);
      const persp = 5.4;
      const rx = 0.34 + Math.sin(t * 0.52) * 0.2;
      const ry = t * (openJaw ? 0.32 : 0.42);
      const rz = Math.sin(t * 0.26) * 0.1;

      const project = (p: { x: number; y: number; z: number }) => {
        const k = persp / (persp - p.z);
        return {
          px: w * 0.5 + p.x * scale * k,
          py: cyCenter + p.y * scale * k,
          z: p.z,
          k,
        };
      };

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
          ? 'rgba(255, 134, 38, 0.94)'
          : isCenter
            ? 'rgba(255, 192, 128, 0.62)'
            : 'rgba(255, 122, 26, 0.35)';
        ctx.lineWidth = isEdge ? 1.9 : isCenter ? 1.15 : 0.85;
        ctx.shadowColor = '#ff7a1a';
        ctx.shadowBlur = isEdge ? 16 : 6;
        ctx.stroke();
      }

      const RIBS = 48;
      ctx.shadowBlur = 4;
      for (let i = 0; i < RIBS; i++) {
        const u = (i / RIBS) * Math.PI * 2;
        const p0 = project(sample(u, -1, rx, ry, rz));
        const p1 = project(sample(u, 1, rx, ry, rz));
        const depthAlpha = Math.max(0.14, Math.min(0.64, 0.36 + (p0.z + p1.z) * 0.14));
        ctx.beginPath();
        ctx.moveTo(p0.px, p0.py);
        ctx.lineTo(p1.px, p1.py);
        ctx.strokeStyle = `rgba(255, 122, 26, ${depthAlpha.toFixed(2)})`;
        ctx.lineWidth = i % 4 === 0 ? 1.2 : 0.7;
        ctx.stroke();
      }

      // Orbiting signal pulses
      const PULSE_COUNT = openJaw ? 7 : 5;
      for (let p = 0; p < PULSE_COUNT; p++) {
        const u = (t * 0.85 + (p / PULSE_COUNT) * Math.PI * 2) % (Math.PI * 2);
        const pt = project(sample(u, p % 2 === 0 ? 1 : -1, rx, ry, rz));
        ctx.beginPath();
        ctx.arc(pt.px, pt.py, 3.2 * pt.k, 0, Math.PI * 2);
        ctx.fillStyle = '#fff5ea';
        ctx.shadowColor = '#ff7a1a';
        ctx.shadowBlur = 20;
        ctx.fill();
      }

      // Dual counter-rotating calibration arcs
      const ringR = Math.min(w, h) * 0.42;
      ctx.shadowBlur = 0;
      ctx.strokeStyle = 'rgba(255, 122, 26, 0.18)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 8]);
      ctx.beginPath();
      ctx.arc(w * 0.5, cyCenter, ringR, t * 0.14, t * 0.14 + Math.PI * 1.65);
      ctx.stroke();

      if (openJaw) {
        ctx.strokeStyle = 'rgba(255, 122, 26, 0.1)';
        ctx.setLineDash([2, 14]);
        ctx.beginPath();
        ctx.arc(w * 0.5, cyCenter, ringR * 1.14, -t * 0.09, -t * 0.09 + Math.PI * 1.35);
        ctx.stroke();
      }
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
  }, [reduced, openJaw]);

  return <canvas ref={canvasRef} className="tl-canvas" aria-hidden="true" />;
}

export default function LockdownScene({ stage, probeProgress, reduced, lang = 'zh' }: Props) {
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
            <i style={{ width: `${pct}%` }} />
          </div>
          <div className="tl-probe-meta rh-mono">
            <span>
              {isJa
                ? '5 ラボ稼働中 · 2 セクション統合待機'
                : isZh
                  ? '五座实验室已上线 · 两座新部门待命汇入'
                  : 'FIVE LABORATORIES ONLINE · TWO CONVERGING'}
            </span>
            <b>SYNCING {pct}%</b>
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
