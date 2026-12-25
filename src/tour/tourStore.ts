import { useSyncExternalStore } from 'react';
import type { EntryAuth } from '../components/entry/entryAuth';
import {
  currentAccountId,
  liveBackend,
  loggedIn,
  logout,
  restoreSession,
  subscribeSession,
} from '../data/research-live';
import { TOUR_TOTAL_SEC } from './script';
import { navigate } from '../nav';

export type TourPhase = 'idle' | 'gate' | 'playing' | 'paused' | 'handoff';
export type TourMode = 'live-showcase' | 'mock-demo';
export type TourLang = 'zh' | 'en' | 'ja';

export type LockdownStage =
  | 'none'
  | 'boot'
  | 'probing'
  | 'glitch'
  | 'lockdown'
  | 'dissolve'
  | 'finale'
  | 'open-jaw';

export interface SubtitleLine {
  en: string;
  ja?: string;
  zh: string;
  voice?: 'narrator' | 'security';
}

export interface CameraFocusRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface CameraFocusState {
  active: boolean;
  scale: number;
  tx: number;
  ty: number;
  rect: CameraFocusRect | null;
  dim: number;
  label: string | null;
}

export const INITIAL_CAMERA_FOCUS: CameraFocusState = {
  active: false,
  scale: 1,
  tx: 0,
  ty: 0,
  rect: null,
  dim: 0,
  label: null,
};

export interface TourBeacon {
  x: number;
  y: number;
  width: number;
  height: number;
  label?: string;
  durationMs: number;
  seq: number;
}

export interface TourBanner {
  num: string;
  code: string;
  titleEn: string;
  titleZh: string;
  seq: number;
}

export interface ShowcaseIds {
  accountId?: string;
  username?: string;
  rschProposal: string;
  rschAtpco: string;
  currAtpco?: string;
  currMathStat?: string;
  currSumerian?: string;
  currSumerianSwarmId?: string;
  currQuant?: string;
  currMacro?: string;
  currBio?: string;
  featuredCurrKey?: string;
  currFeatured?: string;
  crtvMuseum: string;
  explDalian: string;
  explStop0Id?: string;
  engrTourism: string;
  engrProjectId: string;
  engrChangeId?: string;
  engrTaskId?: string;
  engrVerifyCardId?: string;
  [key: string]: unknown;
}

export interface TourState {
  phase: TourPhase;
  tourMode: TourMode;
  demoAccount: boolean;
  loginUnlocked: boolean;
  actIndex: number;
  totalActs: number;
  actCode: string;
  actLabel: string;
  elapsedSec: number;
  totalSec: number;
  muted: boolean;
  lang: TourLang;
  subtitle: SubtitleLine | null;
  lockdown: LockdownStage;
  probeProgress: number;
  cameraFocus: CameraFocusState;
  beacon: TourBeacon | null;
  banner: TourBanner | null;
  seekRequest: { actIndex: number; seq: number } | null;
  restartSeq: number;
}

/** Custom event dispatched by Director.tsx to drive RhineLogin controlled inputs cleanly in Tour mode. */
export const TOUR_LOGIN_EVENT = 'rhine:tour-login';

export interface TourLoginEventDetail {
  identity?: string;
  key?: string;
  submit?: boolean;
}

/** Custom event dispatched by Director.tsx to focus/extract a 3D ArchiveField cassette directly in EntryComparison. */
export const TOUR_ENTRY_EVENT = 'rhine:tour-entry-cmd';

export type TourEntryEventDetail =
  | {
      cmd: 'step-column';
      delta: 1 | -1;
    }
  | {
      cmd: 'switch-bench';
      studio: string;
      dossierId?: string;
    }
  | {
      cmd: 'select-dossier';
      dossierId: string;
      onDone?: (slotIndex: number) => void;
    }
  | {
      cmd: 'direct-enter';
      dossierId?: string;
      extraParams?: Record<string, string>;
      titleFallback?: string;
    };

const DEFAULT_SHOWCASE_ACCOUNT_ID = 'e301c349-5854-4f83-b307-7b578bcfe779';

const defaultTourMode = (): TourMode => (liveBackend ? 'live-showcase' : 'mock-demo');

export function detectInitialTourLang(): TourLang {
  if (typeof window === 'undefined') return 'zh';
  const raw = (new URLSearchParams(window.location.search).get('lang') ?? '').trim().toLowerCase();
  if (raw === 'en' || raw === 'en-gb' || raw === 'en-us') return 'en';
  if (raw === 'ja' || raw === 'jp' || raw === 'ja-jp') return 'ja';
  return 'zh';
}

const INITIAL_STATE: TourState = {
  phase: 'idle',
  tourMode: defaultTourMode(),
  demoAccount: false,
  loginUnlocked: false,
  actIndex: 0,
  totalActs: 8,
  actCode: 'ACCESS',
  actLabel: '身份接入',
  elapsedSec: 0,
  totalSec: TOUR_TOTAL_SEC,
  muted: false,
  lang: detectInitialTourLang(),
  subtitle: null,
  lockdown: 'none',
  probeProgress: 0,
  cameraFocus: { ...INITIAL_CAMERA_FOCUS },
  beacon: null,
  banner: null,
  seekRequest: null,
  restartSeq: 0,
};

let state: TourState = { ...INITIAL_STATE };
let seekSeq = 0;
let beaconSeq = 0;
let bannerSeq = 0;
let beaconTimer: number | null = null;
let bannerTimer: number | null = null;
let showcaseIdsCache: ShowcaseIds | null = null;
let showcaseIdsPromise: Promise<ShowcaseIds | null> | null = null;
let showcaseLoginInflight: Promise<boolean> | null = null;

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

/** True whenever the tour is mounted (gate, playing, paused, or post-tour handoff). */
export function isTourActive(): boolean {
  return (
    state.demoAccount ||
    state.phase === 'gate' ||
    state.phase === 'playing' ||
    state.phase === 'paused' ||
    state.phase === 'handoff'
  );
}

/**
 * True when running the Real Live Showcase Walkthrough on Account B (`JakeMiler`)
 * against the live `:5196` stack (`VITE_BACKEND=live`).
 */
export function isTourLiveShowcase(): boolean {
  return liveBackend && state.tourMode === 'live-showcase' && isTourActive();
}

/**
 * True ONLY when the isolated mock Demo Account is active (`VITE_BACKEND=mock` or explicit mock-demo).
 * In `live-showcase` mode on `VITE_BACKEND=live`, this returns `false` so `store.ts`,
 * `WorkbenchStudio.tsx`, and all `*StudioData.tsx` mount REAL live workbenches for `JakeMiler`.
 */
export function isTourDemoMode(): boolean {
  if (liveBackend && state.tourMode === 'live-showcase') return false;
  return (
    state.demoAccount ||
    state.phase === 'playing' ||
    state.phase === 'paused' ||
    state.phase === 'handoff'
  );
}

/** Loads Account B (`JakeMiler`) cloned dossier IDs from `/tour/showcase-ids.json`. */
export function loadShowcaseIds(): Promise<ShowcaseIds | null> {
  if (showcaseIdsCache) return Promise.resolve(showcaseIdsCache);
  if (showcaseIdsPromise) return showcaseIdsPromise;
  if (typeof window === 'undefined') return Promise.resolve(null);

  showcaseIdsPromise = fetch('/tour/showcase-ids.json', { cache: 'no-store' })
    .then(async (res) => {
      if (!res.ok) return null;
      const data = (await res.json()) as ShowcaseIds;
      if (!data || typeof data !== 'object') return null;
      showcaseIdsCache = data;
      return data;
    })
    .catch(() => null);
  return showcaseIdsPromise;
}

export function getShowcaseIdsSync(): ShowcaseIds | null {
  return showcaseIdsCache;
}

export function resolveShowcaseDossierId(ids: ShowcaseIds | null, key: string): string | null {
  if (!ids) return null;
  if (key === 'currFeatured') {
    const featuredKey = ids.featuredCurrKey;
    if (featuredKey && typeof ids[featuredKey] === 'string' && ids[featuredKey]) {
      return ids[featuredKey]!;
    }
    return (
      ids.currFeatured ??
      ids.currMathStat ??
      ids.currAtpco ??
      ids.currQuant ??
      ids.currMacro ??
      ids.currBio ??
      ids.currSumerian ??
      null
    );
  }
  const hit = ids[key];
  return typeof hit === 'string' && hit.length > 0 ? hit : null;
}

/**
 * Ensures the browser holds a live authenticated session for Account B (`JakeMiler`)
 * without embedding any password in frontend code.
 * 1. If already signed into `JakeMiler`, adopts the active session directly.
 * 2. Otherwise invokes local-dev-only `POST /__tour/login-showcase` (Vite middleware reads
 *    ~/.local/state/reinlab/tour-showcase.env in-memory) and refreshes `research-live.ts` session.
 */
export async function ensureShowcaseSession(): Promise<boolean> {
  if (!liveBackend) return true;
  if (showcaseLoginInflight) return showcaseLoginInflight;

  showcaseLoginInflight = (async () => {
    const ids = await loadShowcaseIds();
    const targetAccountId = ids?.accountId || DEFAULT_SHOWCASE_ACCOUNT_ID;

    // 1. Check whether the browser already has a valid JakeMiler session.
    if (loggedIn() && currentAccountId() === targetAccountId) {
      setState({ loginUnlocked: true });
      return true;
    }

    try {
      const probe = await fetch('/backend/auth/session', {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      if (probe.ok) {
        const cur = (await probe.json()) as { accountId?: string; displayName?: string };
        if (cur?.accountId === targetAccountId) {
          logout('restoring');
          await restoreSession();
          setState({ loginUnlocked: true });
          return loggedIn();
        }
      }
    } catch {
      // Fall through to showcase middleware login
    }

    // 2. Ask local-dev-only middleware to sign the browser cleanly into JakeMiler.
    try {
      const res = await fetch('/__tour/login-showcase', {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'X-ReinLab-CSRF': '1',
        },
        body: '{}',
      });
      if (res.ok) {
        logout('restoring');
        await restoreSession();
        if (loggedIn()) {
          setState({ loginUnlocked: true });
          return true;
        }
      }
    } catch {
      // Middleware unavailable (e.g. non-dev preview)
    }

    // 3. Final fallback: if any session is active after restore, unblock UI gracefully.
    if (!loggedIn()) {
      logout('restoring');
      await restoreSession();
    }
    const ok = loggedIn();
    if (ok) setState({ loginUnlocked: true });
    return ok;
  })().finally(() => {
    showcaseLoginInflight = null;
  });

  return showcaseLoginInflight;
}

export function setTourLoginUnlocked(unlocked: boolean): void {
  if (state.loginUnlocked === unlocked) return;
  setState({ loginUnlocked: unlocked });
}

/**
 * Custom EntryAuth passed to `<RhineEntry />` during `live-showcase` mode:
 * - Preserves `kind: 'live'` so `EntryComparison` loads JakeMiler's real dossiers.
 * - Shows `#rl-id` + `#rl-key` on Act 01 so Director visually types `JakeMiler` + masked key.
 * - `verify()` delegates to zero-secret `ensureShowcaseSession()` instead of sending a hardcoded password.
 */
export const tourLiveEntryAuth: EntryAuth = {
  kind: 'live',
  identity: { label: '用户名或邮箱', placeholder: 'USERNAME / EMAIL', type: 'text' },
  keyPlaceholder: 'PASSWORD',
  hint: 'LIVE SHOWCASE · JakeMiler · REAL STACK',
  async verify() {
    return ensureShowcaseSession();
  },
  active() {
    if (state.phase === 'playing' && !state.loginUnlocked) return false;
    return loggedIn();
  },
  lock() {
    setTourLoginUnlocked(false);
  },
  subscribe: subscribeSession,
};

/** Removes every non-destructive ephemeral tour node from the DOM immediately. */
export function cleanupTourEphemeralDom(): void {
  if (typeof document === 'undefined') return;
  document.querySelectorAll('[data-tour-ephemeral="true"]').forEach((node) => {
    try {
      node.remove();
    } catch {
      /* ignore detached node */
    }
  });
}

export function setTourLang(lang: TourLang): void {
  const normalized: TourLang = lang === 'en' ? 'en' : lang === 'ja' ? 'ja' : 'zh';
  if (state.lang === normalized) return;
  setState({ lang: normalized });
}

export function setCameraFocus(patch: Partial<CameraFocusState>): void {
  setState({
    cameraFocus: {
      ...state.cameraFocus,
      ...patch,
    },
  });
}

export function resetCameraFocus(): void {
  const cur = state.cameraFocus;
  if (!cur.active && cur.scale === 1 && cur.tx === 0 && cur.ty === 0 && cur.rect === null && cur.dim === 0 && cur.label === null) {
    return;
  }
  setState({
    cameraFocus: { ...INITIAL_CAMERA_FOCUS },
  });
}

export function startTour(opts?: { fromGesture?: boolean; mode?: TourMode; lang?: TourLang }): void {
  const fromGesture = opts?.fromGesture ?? false;
  const tourMode: TourMode = opts?.mode ?? defaultTourMode();
  const lang: TourLang = opts?.lang ?? (state.phase === 'idle' ? detectInitialTourLang() : state.lang);
  clearBeaconTimer();
  clearBannerTimer();
  cleanupTourEphemeralDom();
  if (tourMode === 'live-showcase') {
    void loadShowcaseIds();
  }
  setState({
    phase: fromGesture ? 'playing' : 'gate',
    tourMode,
    lang,
    demoAccount: true,
    loginUnlocked: false,
    actIndex: 0,
    actCode: 'ACCESS',
    actLabel: '身份接入',
    elapsedSec: 0,
    subtitle: null,
    lockdown: 'none',
    probeProgress: 0,
    cameraFocus: { ...INITIAL_CAMERA_FOCUS },
    beacon: null,
    banner: null,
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
  cleanupTourEphemeralDom();
  setState({
    phase: 'playing',
    demoAccount: true,
    loginUnlocked: false,
    cameraFocus: { ...INITIAL_CAMERA_FOCUS },
    restartSeq: state.restartSeq + 1,
  });
}

/** Stops Director automation & audio while keeping the user inside JakeMiler (live) or Demo Account (mock). */
export function takeOverDemo(): void {
  clearBeaconTimer();
  clearBannerTimer();
  cleanupTourEphemeralDom();
  setState({
    phase: 'handoff',
    demoAccount: true,
    loginUnlocked: true,
    subtitle: null,
    lockdown: 'none',
    probeProgress: 0,
    cameraFocus: { ...INITIAL_CAMERA_FOCUS },
    beacon: null,
    banner: null,
    seekRequest: null,
  });
}

/** Completely exits the tour, restores normal app mode, and returns to Möbius entry. */
export function exitDemoMode(): void {
  clearBeaconTimer();
  clearBannerTimer();
  cleanupTourEphemeralDom();
  setState({
    ...INITIAL_STATE,
    tourMode: defaultTourMode(),
    muted: state.muted,
    lang: state.lang,
    loginUnlocked: true,
    cameraFocus: { ...INITIAL_CAMERA_FOCUS },
    restartSeq: state.restartSeq + 1,
  });
  if (typeof window !== 'undefined') {
    navigate(`${window.location.pathname}?preview=entry&design=mobius`);
  }
}

export function pauseTour(): void {
  if (state.phase !== 'playing') return;
  setState({
    phase: 'paused',
    cameraFocus: { ...INITIAL_CAMERA_FOCUS },
  });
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
  const clamped = Math.max(0, Math.min(Math.max(1, state.totalActs) - 1, Math.floor(actIndex)));
  clearBeaconTimer();
  clearBannerTimer();
  cleanupTourEphemeralDom();
  setState({
    phase: 'playing',
    demoAccount: true,
    loginUnlocked: clamped > 0,
    actIndex: clamped,
    subtitle: null,
    lockdown: 'none',
    probeProgress: 0,
    cameraFocus: { ...INITIAL_CAMERA_FOCUS },
    beacon: null,
    banner: null,
    seekRequest: { actIndex: clamped, seq: ++seekSeq },
  });
}

export function restartTour(): void {
  startTour({ fromGesture: true, mode: state.tourMode, lang: state.lang });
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

function clearBannerTimer() {
  if (bannerTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(bannerTimer);
    bannerTimer = null;
  }
}

/** Flashes a sleek Rhine Lab kinetic chapter banner on each Act transition (~1.85s). */
export function showChapterBanner(
  info: { num: string; code: string; titleEn: string; titleZh: string },
  durationMs = 1900,
): void {
  if (typeof window === 'undefined') return;
  clearBannerTimer();
  const seq = ++bannerSeq;
  setState({
    banner: { ...info, seq },
  });
  bannerTimer = window.setTimeout(() => {
    bannerTimer = null;
    if (state.banner?.seq === seq) {
      setState({ banner: null });
    }
  }, durationMs);
}

/** Pulses a Rhine Lab architectural reticle beacon over an interacted DOM element. */
export function pulseTourBeacon(el: Element | null, label?: string, durationMs = 1250): void {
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
      durationMs,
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
    isLiveShowcase: isTourLiveShowcase,
    getShowcaseIds: getShowcaseIdsSync,
    ensureShowcaseSession,
    startTour,
    confirmGateStart,
    takeOverDemo,
    exitDemoMode,
    pauseTour,
    resumeTour,
    toggleMute,
    setLang: setTourLang,
    getLang: () => getTourState().lang,
    resetCameraFocus,
    cleanupEphemeral: cleanupTourEphemeralDom,
    skipToAct,
    restartTour,
  };
}
