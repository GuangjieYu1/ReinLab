import { useEffect, useState } from 'react';
import LockdownScene from './LockdownScene';
import { TOUR_ACTS } from './script';
import {
  confirmGateStart,
  exitDemoMode,
  restartTour,
  skipToAct,
  takeOverDemo,
  toggleMute,
  togglePause,
  useTourState,
} from './tourStore';
import './tour.css';

const ACT_SHORT = TOUR_ACTS.map((a) => ({ code: a.code, label: a.label }));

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

export function TourOverlay() {
  const state = useTourState();
  const reduced = useReducedMotionPref();

  if (state.phase === 'idle') return null;

  if (state.phase === 'gate') {
    return (
      <div className="to-gate" role="dialog" aria-modal="true" aria-label="ReinLab 导览启动">
        <div className="to-gate-card">
          <div className="to-gate-eyebrow">
            <span>REINLAB LLC · GUIDED ARCHIVE TOUR</span>
            <b>~3 MIN · WITH AUDIO</b>
          </div>
          <h1 className="to-gate-title">REINLAB · ANALYSIS OS</h1>
          <p className="to-gate-desc">
            即将进入隔离的示例账号 <strong>DEMO · VISITOR-01</strong>，由导览导演实时驾驶 ReinLab 全线 7 个工作台（零真实 API 调用，不改动你的本地数据）。
          </p>
          <div className="to-gate-meta">
            <span><b>10</b>ACTS</span>
            <span><b>07</b>WORKBENCHES</span>
            <span><b>112 BPM</b>AUDIO + VO</span>
            <span><b>ESC</b>随时接管</span>
          </div>
          <div className="to-gate-actions">
            <button
              type="button"
              className="to-gate-start"
              data-tour-gate-start="true"
              onClick={() => confirmGateStart()}
            >
              <span>▶ 启动导览</span>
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
      <aside className="to-handoff" role="status" aria-label="示例账号自由体验模式">
        <span className="to-handoff-id">
          <i aria-hidden="true" />
          DEMO · VISITOR-01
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
          退出示例账号
        </button>
      </aside>
    );
  }

  const isDark =
    state.lockdown === 'probing' ||
    state.lockdown === 'glitch' ||
    state.lockdown === 'lockdown';
  const actMeta = ACT_SHORT[state.actIndex] ?? { code: state.actCode, label: state.actLabel };
  const actNo = String(state.actIndex + 1).padStart(2, '0');
  const nextAct = Math.min(state.totalActs - 1, state.actIndex + 1);
  const canNext = state.actIndex < state.totalActs - 1;

  return (
    <>
      <LockdownScene
        stage={state.lockdown}
        probeProgress={state.probeProgress}
        reduced={reduced}
      />

      {state.beacon && (
        <div
          key={state.beacon.seq}
          className="tour-beacon"
          aria-hidden="true"
          style={{
            left: `${state.beacon.x - 4}px`,
            top: `${state.beacon.y - 4}px`,
            width: `${state.beacon.width + 8}px`,
            height: `${state.beacon.height + 8}px`,
          }}
        >
          {state.beacon.label && <span className="tour-beacon-tag">{state.beacon.label}</span>}
        </div>
      )}

      <div
        className="to-hud"
        data-phase={state.phase}
        data-paused={state.phase === 'paused' || undefined}
        data-dark={isDark || undefined}
        data-lockdown={state.lockdown}
      >
        <div className="to-crops" aria-hidden="true">
          <i /><i /><i /><i />
        </div>

        <nav className="to-bar" aria-label="导览控制条">
          <div className="to-act-now" data-tour-act-readout="true">
            <i className="to-rec-dot" aria-hidden="true" />
            <b>{actNo}</b>
            <span>{state.actCode || actMeta.code}</span>
            <small>{fmtClock(state.elapsedSec)}</small>
          </div>

          <div className="to-steps" role="group" aria-label="导览章节">
            {ACT_SHORT.map((item, idx) => (
              <button
                key={item.code}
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
            <button
              type="button"
              className="to-esc-btn"
              data-tour-ctrl="takeover"
              title="停止导览并在示例账号中自由体验 (Esc)"
              onClick={() => takeOverDemo()}
            >
              ESC · 接管体验
            </button>
          </div>
        </nav>

        {state.subtitle && state.lockdown !== 'finale' && (
          <div className="to-subs-wrap" aria-live="polite">
            <div
              key={`${state.subtitle.en}|${state.subtitle.zh}`}
              className="to-subs"
              data-voice={state.subtitle.voice ?? 'narrator'}
              data-tour-subtitle="true"
            >
              <p className="to-subs-zh">{state.subtitle.zh}</p>
              <p className="to-subs-en">{state.subtitle.en}</p>
            </div>
          </div>
        )}
      </div>
    </>
  );
}

export default TourOverlay;
