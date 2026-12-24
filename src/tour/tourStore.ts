import { useSyncExternalStore } from 'react';
import { navigate } from '../nav';

export type TourPhase = 'idle' | 'gate' | 'playing' | 'paused' | 'handoff';

export type LockdownStage =
  | 'none'
  | 'boot'
  | 'probing'
  | 'glitch'
  | 'lockdown'
  | 'dissolve'
  | 'finale';

export interface SubtitleLine {
  en: string;
  zh: string;
  voice?: 'narrator' | 'security';
}

export interface TourBeacon {
  x: number;
  y: number;
  width: number;
  height: number;
  label?: string;
  seq: number;
}

export interface TourState {
  phase: TourPhase;
  demoAccount: boolean;
  actIndex: number;
  totalActs: number;
  actCode: string;
  actLabel: string;
  elapsedSec: number;
  totalSec: number;
  muted: boolean;
  subtitle: SubtitleLine | null;
  lockdown: LockdownStage;
  probeProgress: number;
  beacon: TourBeacon | null;
  seekRequest: { actIndex: number; seq: number } | null;
  restartSeq: number;
}

/** Custom event dispatched by Director.tsx to drive RhineLogin controlled inputs cleanly in Demo Tour mode. */
export const TOUR_LOGIN_EVENT = 'rhine:tour-login';

export interface TourLoginEventDetail {
  identity?: string;
  key?: string;
  submit?: boolean;
}

const INITIAL_STATE: TourState = {
  phase: 'idle',
  demoAccount: false,
  actIndex: 0,
  totalActs: 10,
  actCode: 'ACCESS',
  actLabel: '身份接入',
  elapsedSec: 0,
  totalSec: 180,
  muted: false,
  subtitle: null,
  lockdown: 'none',
  probeProgress: 0,
  beacon: null,
  seekRequest: null,
  restartSeq: 0,
};

let state: TourState = { ...INITIAL_STATE };
let seekSeq = 0;
let beaconSeq = 0;
let beaconTimer: number | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const fn of listeners) fn();
}

function setState(patch: Partial<TourState>) {
  state = { ...state, ...patch };
  emit();
}

export function getTourState(): TourState {
  return state;
}

export function subscribeTourState(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useTourState(): TourState {
  return useSyncExternalStore(subscribeTourState, getTourState, getTourState);
}

/**
 * Returns true whenever the isolated Demo Account is active (during tour playback,
 * pause, or post-tour takeover). Used by store.ts, WorkbenchStudio.tsx, and main.tsx
 * to keep live user accounts and backend APIs completely untouched.
 */
export function isTourDemoMode(): boolean {
  return (
    state.demoAccount ||
    state.phase === 'playing' ||
    state.phase === 'paused' ||
    state.phase === 'handoff'
  );
}

export function startTour(opts?: { fromGesture?: boolean }): void {
  const fromGesture = opts?.fromGesture ?? false;
  clearBeaconTimer();
  setState({
    phase: fromGesture ? 'playing' : 'gate',
    demoAccount: true,
    actIndex: 0,
    actCode: 'ACCESS',
    actLabel: '身份接入',
    elapsedSec: 0,
    subtitle: null,
    lockdown: 'none',
    probeProgress: 0,
    beacon: null,
    seekRequest: null,
    restartSeq: state.restartSeq + 1,
  });
}

/** Called from the one-click ?tour=1 gate button (inside a user gesture so audio unlocks). */
export function confirmGateStart(): void {
  if (state.phase !== 'gate') {
    startTour({ fromGesture: true });
    return;
  }
  setState({
    phase: 'playing',
    demoAccount: true,
    restartSeq: state.restartSeq + 1,
  });
}

/** Stops Director automation & audio while keeping the user inside the rich isolated Demo Account. */
export function takeOverDemo(): void {
  clearBeaconTimer();
  setState({
    phase: 'handoff',
    demoAccount: true,
    subtitle: null,
    lockdown: 'none',
    probeProgress: 0,
    beacon: null,
    seekRequest: null,
  });
}

/** Completely exits the tour & Demo Account, restores normal app mode, and returns to Möbius entry. */
export function exitDemoMode(): void {
  clearBeaconTimer();
  setState({
    ...INITIAL_STATE,
    muted: state.muted,
    restartSeq: state.restartSeq + 1,
  });
  if (typeof window !== 'undefined') {
    navigate(`${window.location.pathname}?preview=entry&design=mobius`);
  }
}

export function pauseTour(): void {
  if (state.phase !== 'playing') return;
  setState({ phase: 'paused' });
}

export function resumeTour(): void {
  if (state.phase !== 'paused') return;
  setState({ phase: 'playing' });
}

export function togglePause(): void {
  if (state.phase === 'playing') pauseTour();
  else if (state.phase === 'paused') resumeTour();
}

export function toggleMute(): void {
  setState({ muted: !state.muted });
}

export function setMuted(muted: boolean): void {
  if (state.muted === muted) return;
  setState({ muted });
}

export function skipToAct(actIndex: number): void {
  const clamped = Math.max(0, Math.min(state.totalActs - 1, Math.floor(actIndex)));
  clearBeaconTimer();
  setState({
    phase: 'playing',
    demoAccount: true,
    actIndex: clamped,
    subtitle: null,
    lockdown: 'none',
    probeProgress: 0,
    beacon: null,
    seekRequest: { actIndex: clamped, seq: ++seekSeq },
  });
}

export function restartTour(): void {
  startTour({ fromGesture: true });
}

/** Internal updater for Director.tsx to push synchronized clock, subtitle, and lockdown state. */
export function patchTourState(patch: Partial<TourState>): void {
  setState(patch);
}

function clearBeaconTimer() {
  if (beaconTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(beaconTimer);
    beaconTimer = null;
  }
}

/** Pulses a Rhine Lab architectural reticle beacon over an interacted DOM element. */
export function pulseTourBeacon(el: Element | null, label?: string, durationMs = 1100): void {
  if (!el || typeof window === 'undefined') return;
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return;
  clearBeaconTimer();
  const seq = ++beaconSeq;
  setState({
    beacon: {
      x: r.left,
      y: r.top,
      width: r.width,
      height: r.height,
      label,
      seq,
    },
  });
  beaconTimer = window.setTimeout(() => {
    beaconTimer = null;
    if (state.beacon?.seq === seq) {
      setState({ beacon: null });
    }
  }, durationMs);
}

// Expose a clean read/control handle for E2E verification without polluting app logic.
if (typeof window !== 'undefined') {
  (window as unknown as Record<string, unknown>).__REINLAB_TOUR__ = {
    getState: getTourState,
    isDemoMode: isTourDemoMode,
    startTour,
    confirmGateStart,
    takeOverDemo,
    exitDemoMode,
    pauseTour,
    resumeTour,
    toggleMute,
    skipToAct,
    restartTour,
  };
}
