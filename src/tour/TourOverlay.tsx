import { type CSSProperties, useEffect, useRef, useState } from 'react';
import LockdownScene from './LockdownScene';
import { TOUR_ACTS, TOUR_TOTAL_SEC } from './script';
import {
  confirmGateStart,
  exitDemoMode,
  getTourState,
  isTourLiveShowcase,
  restartTour,
  setTourLang,
  skipToAct,
  subscribeTourClock,
  takeOverDemo,
  toggleMute,
  togglePause,
  useTourOverlayState,
} from './tourStore';
import './tour.css';

function useReducedMotionPref(): boolean {
  const [reduced, setReduced] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  );
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const on = () => setReduced(mq.matches);
    mq.addEventListener?.('change', on);
    return () => mq.removeEventListener?.('change', on);
  }, []);
  return reduced;
}

function fmtClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

/** Direct-DOM 1Hz clock display so ticking time causes ZERO React re-renders. */
function TourClock() {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el) el.textContent = fmtClock(getTourState().elapsedSec);
    return subscribeTourClock((sec) => {
      if (ref.current) ref.current.textContent = fmtClock(sec);
    });
  }, []);
  return <small ref={ref}>{fmtClock(getTourState().elapsedSec)}</small>;
}

export function TourOverlay() {
  const state = useTourOverlayState();
  const reduced = useReducedMotionPref();
  const liveShowcase = isTourLiveShowcase();

  if (state.phase === 'idle') return null;

  const actList = TOUR_ACTS;
  const approxMin = Math.max(1, Math.round((TOUR_TOTAL_SEC / 60) * 10) / 10);
  const isZh = state.lang === 'zh';
  const isEn = state.lang === 'en';
  const isJa = state.lang === 'ja';

  if (state.phase === 'gate') {
    const startLabel = isZh
      ? '▶ 启动实机导览（中文 · 红皇后）'
      : isJa
        ? '▶ 启动实机导览（日本語 · EVA）'
        : '▶ 启动实机导览（EN · RED QUEEN）';
    const audioMeta = isZh ? 'ZH 红皇后' : isJa ? 'JA EVA + ZH' : 'EN RED QUEEN';

    return (
      <div className="to-gate" role="dialog" aria-modal="true" aria-label="ReinLab 导览启动">
        <div className="to-gate-card">
          <div className="to-gate-eyebrow">
            <span>{liveShowcase ? 'REINLAB LLC · LIVE CAPABILITY FILM' : 'REINLAB LLC · GUIDED ARCHIVE TOUR'}</span>
            <b>~{approxMin} MIN · WITH AUDIO</b>
          </div>
          <h1 className="to-gate-title">REINLAB · ANALYSIS OS</h1>
          {liveShowcase ? (
            <p className="to-gate-desc">
              即将使用独立演示账户 <strong>JakeMiler</strong> 接入真实在线本地栈，由导览导演实机演示五大上线实验室（研究 · 课程 · 创作 3D · 探索预演 · 工程多仓）并预告下一章，绝不改动主账号数据。
            </p>
          ) : (
            <p className="to-gate-desc">
              即将进入隔离的示例账号 <strong>DEMO · VISITOR-01</strong>，由导览导演实时驾驶 ReinLab 全线工作台（零真实 API 调用，不改动你的本地数据）。
            </p>
          )}

          <div className="to-gate-lang-row">
            <span className="to-gate-lang-k rh-mono">VOICE CHANNEL // 三语播报声线</span>
            <div className="to-gate-lang" role="group" aria-label="旁白语言切换" data-tour-gate-lang="true">
              <button
                type="button"
                className="to-gate-lang-btn"
                data-tour-lang="zh"
                aria-pressed={isZh}
                onClick={() => setTourLang('zh')}
              >
                <i aria-hidden="true" />
                <b>中文 · 红皇后</b>
                <small className="rh-mono">RED QUEEN · ZH</small>
              </button>
              <button
                type="button"
                className="to-gate-lang-btn"
                data-tour-lang="en"
                aria-pressed={isEn}
                onClick={() => setTourLang('en')}
              >
                <i aria-hidden="true" />
                <b>EN · RED QUEEN</b>
                <small className="rh-mono">COLD · BRITISH</small>
              </button>
              <button
                type="button"
                className="to-gate-lang-btn"
                data-tour-lang="ja"
                aria-pressed={isJa}
                onClick={() => setTourLang('ja')}
              >
                <i aria-hidden="true" />
                <b>日本語 · EVA</b>
                <small className="rh-mono">NERV · NANAMI</small>
              </button>
            </div>
          </div>

          <div className="to-gate-meta">
            <span><b>{String(actList.length).padStart(2, '0')}</b>ACTS</span>
            <span><b>{liveShowcase ? '05 LIVE' : '07'}</b>{liveShowcase ? '+ 02 PENDING' : 'WORKBENCHES'}</span>
            <span><b>112 BPM</b>{audioMeta}</span>
            <span><b>ESC</b>随时接管</span>
          </div>
          <div className="to-gate-actions">
            <button
              type="button"
              className="to-gate-start"
              data-tour-gate-start="true"
              onClick={() => confirmGateStart()}
            >
              <span>{startLabel}</span>
            </button>
            <button
              type="button"
              className="to-gate-exit"
              data-tour-gate-exit="true"
              onClick={() => exitDemoMode()}
            >
              取消
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (state.phase === 'handoff') {
    return (
      <aside className="to-handoff" role="status" aria-label={liveShowcase ? 'JakeMiler 实机自由体验模式' : '示例账号自由体验模式'}>
        <span className="to-handoff-id">
          <i aria-hidden="true" />
          {liveShowcase ? 'LIVE · JAKEMILER' : 'DEMO · VISITOR-01'}
        </span>
        <button
          type="button"
          data-tour-handoff-replay="true"
          onClick={() => restartTour()}
        >
          重播导览
        </button>
        <button
          type="button"
          className="is-exit"
          data-tour-handoff-exit="true"
          onClick={() => exitDemoMode()}
        >
          {liveShowcase ? '返回入口' : '退出示例账号'}
        </button>
      </aside>
    );
  }

  const isDark =
    state.lockdown === 'probing' ||
    state.lockdown === 'glitch' ||
    state.lockdown === 'lockdown' ||
    state.lockdown === 'open-jaw';
  const actMeta = actList[state.actIndex] ?? { code: state.actCode, label: state.actLabel };
  const actNo = String(state.actIndex + 1).padStart(2, '0');
  const totalActs = actList.length;
  const nextAct = Math.min(totalActs - 1, state.actIndex + 1);
  const canNext = state.actIndex < totalActs - 1;
  const showBanner =
    Boolean(state.banner) &&
    state.lockdown === 'none';

  const cam = state.cameraFocus;
  const showSpotlight = Boolean(cam.active && cam.rect && state.lockdown === 'none');
  const spotRect = cam.rect;
  const vw = typeof window !== 'undefined' ? window.innerWidth || 1440 : 1440;
  const vh = typeof window !== 'undefined' ? window.innerHeight || 860 : 860;

  // Smart subtitle lateral dock so zoomed bottom-right composers or bottom-left panels are NEVER blocked!
  let subShift: 'left' | 'right' | undefined;
  if (showSpotlight && spotRect) {
    if (spotRect.top + spotRect.height > vh - 140) {
      if (spotRect.left > vw * 0.42) subShift = 'left';
      else if (spotRect.left + spotRect.width < vw * 0.58) subShift = 'right';
    }
  }

  const secondarySubtitle = state.subtitle
    ? (isJa ? (state.subtitle.ja || state.subtitle.en) : state.subtitle.en)
    : '';
  const showSubtitles = Boolean(state.subtitle && state.lockdown !== 'finale' && !state.hideSubtitles);

  const spotTopH = spotRect ? Math.max(0, spotRect.top) : 0;
  const spotBottomY = spotRect ? spotRect.top + spotRect.height : vh;
  const spotBottomH = Math.max(0, vh - spotBottomY);
  const spotLeftW = spotRect ? Math.max(0, spotRect.left) : 0;
  const spotRightX = spotRect ? spotRect.left + spotRect.width : vw;
  const spotRightW = Math.max(0, vw - spotRightX);
  const spotH = spotRect ? Math.max(0, spotRect.height) : 0;

  return (
    <>
      <LockdownScene
        stage={state.lockdown}
        probeProgress={state.probeProgress}
        reduced={reduced}
        lang={state.lang}
        cinemaMode={state.cinemaMode}
      />

      {showSpotlight && spotRect && (
        <div
          className="tour-spotlight-mask"
          data-tour-spotlight="true"
          aria-hidden="true"
          style={
            {
              '--ts-dim': `rgba(14, 13, 12, ${Math.max(0, Math.min(0.82, cam.dim || 0.48))})`,
            } as CSSProperties
          }
        >
          <div
            className="ts-panel ts-top"
            style={{ transform: `translate3d(0, 0, 0) scale3d(1, ${(spotTopH / vh).toFixed(5)}, 1)` }}
          />
          <div
            className="ts-panel ts-bottom"
            style={{
              transform: `translate3d(0, ${spotBottomY}px, 0) scale3d(1, ${(spotBottomH / vh).toFixed(5)}, 1)`,
            }}
          />
          <div
            className="ts-panel ts-left"
            style={{
              transform: `translate3d(0, ${spotRect.top}px, 0) scale3d(${(spotLeftW / vw).toFixed(5)}, ${(spotH / vh).toFixed(5)}, 1)`,
            }}
          />
          <div
            className="ts-panel ts-right"
            style={{
              transform: `translate3d(${spotRightX}px, ${spotRect.top}px, 0) scale3d(${(spotRightW / vw).toFixed(5)}, ${(spotH / vh).toFixed(5)}, 1)`,
            }}
          />
          <div
            className="ts-frame"
            style={{
              left: `${spotRect.left}px`,
              top: `${spotRect.top}px`,
              width: `${spotRect.width}px`,
              height: `${spotRect.height}px`,
            }}
          >
            <i className="ts-c ts-tl" />
            <i className="ts-c ts-tr" />
            <i className="ts-c ts-bl" />
            <i className="ts-c ts-br" />
            {cam.label && (
              <span
                className="ts-tag rh-mono"
                data-below={spotRect.top < 38 ? 'true' : undefined}
              >
                <em aria-hidden="true" />
                {cam.label}
              </span>
            )}
          </div>
        </div>
      )}

      {state.beacon && (
        <div
          key={state.beacon.seq}
          className="tour-beacon"
          aria-hidden="true"
          style={{
            left: `${state.beacon.x - 5}px`,
            top: `${state.beacon.y - 5}px`,
            width: `${state.beacon.width + 10}px`,
            height: `${state.beacon.height + 10}px`,
            animationDuration: `${Math.max(400, state.beacon.durationMs)}ms`,
          }}
        >
          <i className="tb-c tb-tl" />
          <i className="tb-c tb-tr" />
          <i className="tb-c tb-bl" />
          <i className="tb-c tb-br" />
          {state.beacon.label && <span className="tour-beacon-tag">{state.beacon.label}</span>}
        </div>
      )}

      <div
        className="to-hud"
        data-phase={state.phase}
        data-paused={state.phase === 'paused' || undefined}
        data-dark={isDark || undefined}
        data-lockdown={state.lockdown}
        data-lang={state.lang}
        data-cinema={state.cinemaMode || undefined}
        data-clean-hud={state.cleanHud || undefined}
      >
        {!state.cleanHud && (
          <div className="to-crops" aria-hidden="true">
            <i /><i /><i /><i />
          </div>
        )}

        {showBanner && state.banner && !state.cleanHud && (
          <div
            key={state.banner.seq}
            className="to-banner"
            data-tour-banner="true"
            aria-hidden="true"
          >
            <div className="to-banner-kicker rh-mono">
              <i />
              <b>SECTION {state.banner.num}</b>
              <span>// {state.banner.code}</span>
            </div>
            <div className="to-banner-en rh-display">{state.banner.titleEn}</div>
            <div className="to-banner-zh">{state.banner.titleZh}</div>
          </div>
        )}

        {!state.cleanHud && (
          <nav className="to-bar" data-cinema={state.cinemaMode || undefined} aria-label="导览控制条">
            <div className="to-act-now" data-tour-act-readout="true">
              <i className="to-rec-dot" aria-hidden="true" />
              <b>{actNo}</b>
              <span>{state.actCode || actMeta.code}</span>
              <TourClock />
            </div>

            {!state.cinemaMode && (
              <>
                <div className="to-steps" role="group" aria-label="导览章节">
                  {actList.map((item, idx) => (
                    <button
                      key={item.id}
                      type="button"
                      className="to-step"
                      aria-current={idx === state.actIndex ? 'step' : undefined}
                      data-past={idx < state.actIndex || undefined}
                      data-tour-step={idx}
                      title={`${String(idx + 1).padStart(2, '0')} · ${item.code} (${item.label})`}
                      onClick={() => skipToAct(idx)}
                    >
                      {String(idx + 1).padStart(2, '0')}
                    </button>
                  ))}
                </div>

                <div className="to-ctrls">
                  <button
                    type="button"
                    className="to-icon-btn"
                    data-tour-ctrl="pause"
                    title={state.phase === 'paused' ? '继续播放 (Space)' : '暂停导览 (Space)'}
                    aria-label={state.phase === 'paused' ? '继续播放' : '暂停导览'}
                    onClick={() => togglePause()}
                  >
                    {state.phase === 'paused' ? '▶' : '❚❚'}
                  </button>
                  <button
                    type="button"
                    className="to-icon-btn"
                    data-tour-ctrl="next"
                    disabled={!canNext}
                    title="下一幕"
                    aria-label="下一幕"
                    onClick={() => canNext && skipToAct(nextAct)}
                  >
                    »
                  </button>
                  <button
                    type="button"
                    className="to-icon-btn"
                    data-tour-ctrl="mute"
                    title={state.muted ? '取消静音' : '静音'}
                    aria-label={state.muted ? '取消静音' : '静音'}
                    onClick={() => toggleMute()}
                  >
                    {state.muted ? '✕♪' : '♪'}
                  </button>
                  <div className="to-lang-seg" role="group" aria-label="语言切换 中 / EN / 日" data-tour-ctrl="lang">
                    <button
                      type="button"
                      className="to-lang-btn"
                      data-tour-lang="zh"
                      aria-pressed={isZh}
                      title="切换中文红皇后冷峻女声 (中文)"
                      onClick={() => setTourLang('zh')}
                    >
                      中
                    </button>
                    <button
                      type="button"
                      className="to-lang-btn"
                      data-tour-lang="en"
                      aria-pressed={isEn}
                      title="切换英文红皇后冷峻女声 (EN)"
                      onClick={() => setTourLang('en')}
                    >
                      EN
                    </button>
                    <button
                      type="button"
                      className="to-lang-btn"
                      data-tour-lang="ja"
                      aria-pressed={isJa}
                      title="切换日语 EVA 播报女声 (日本語)"
                      onClick={() => setTourLang('ja')}
                    >
                      日
                    </button>
                  </div>
                  <button
                    type="button"
                    className="to-esc-btn"
                    data-tour-ctrl="takeover"
                    title={liveShowcase ? '停止导览并接管探索 JakeMiler (Esc)' : '停止导览并在示例账号中自由体验 (Esc)'}
                    onClick={() => takeOverDemo()}
                  >
                    {liveShowcase ? 'ESC · 接管探索' : 'ESC · 接管体验'}
                  </button>
                </div>
              </>
            )}
          </nav>
        )}

        {showSubtitles && state.subtitle && (
          <div className="to-subs-wrap" data-sub-shift={subShift} aria-live="polite">
            <div
              key={`${state.lang}|${secondarySubtitle}|${state.subtitle.zh}`}
              className="to-subs"
              data-voice={state.subtitle.voice ?? 'narrator'}
              data-lang={state.lang}
              data-tour-subtitle="true"
            >
              <p className="to-subs-zh">{state.subtitle.zh}</p>
              <p className="to-subs-en" data-lang={state.lang} lang={isJa ? 'ja' : 'en'}>
                {secondarySubtitle}
              </p>
            </div>
          </div>
        )}
      </div>
    </>
  );
}

export default TourOverlay;
