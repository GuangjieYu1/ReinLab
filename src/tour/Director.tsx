import { useEffect, useRef } from 'react';
import { liveBackend } from '../data/research-live';
import { navigate } from '../nav';
import { TourAudioEngine } from './audio';
import { resetTourReplay, triggerTourReplay } from './demoData';
import {
  getActAtTime,
  getSubtitleAtTime,
  TOUR_ACTS,
  TOUR_ALL_VO_URLS,
  TOUR_BGM_URL,
  TOUR_TOTAL_SEC,
  type TourCueAction,
  type TourSfxKind,
  type TourShowcaseKey,
  type TourVaultCategory,
} from './script';
import {
  ensureShowcaseSession,
  exitDemoMode,
  getTourState,
  isTourLiveShowcase,
  loadShowcaseIds,
  patchTourState,
  pulseTourBeacon,
  resolveShowcaseDossierId,
  setTourLoginUnlocked,
  showChapterBanner,
  takeOverDemo,
  togglePause,
  TOUR_LOGIN_EVENT,
  type TourLoginEventDetail,
  useTourState,
} from './tourStore';

const VAULT_CATEGORY_ZH: Record<TourVaultCategory, string> = {
  motion: '动作',
  performance: '表演',
  camera: '运镜',
};

const SHOWCASE_BENCH: Record<TourShowcaseKey, string> = {
  rschProposal: 'research',
  rschAtpco: 'research',
  currFeatured: 'curriculum',
  crtvMuseum: 'creative',
  explDalian: 'exploration',
  engrTourism: 'engineering',
};

const ENGR_FACE_LABEL: Record<string, string> = {
  '01': '地图',
  '02': '拍板',
  '03': '落地',
  '04': '验收',
  '05': '仓库',
};

/** Writes the dossier -> ENGR project binding using the same localStorage key as LiveEngineering (standalone, no untracked import). */
function bindEngineeringDossierProject(dossierId: string, projectId: string): void {
  if (!dossierId || !projectId) return;
  try {
    const key = 'reinlab-engr-dossier-project-v1';
    const raw = localStorage.getItem(key);
    const map = raw ? (JSON.parse(raw) as Record<string, string>) : {};
    map[dossierId] = projectId;
    localStorage.setItem(key, JSON.stringify(map));
  } catch {
    /* ignore storage restrictions */
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const onAbort = () => {
      window.clearTimeout(timer);
      resolve(false);
    };
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function isVisible(el: Element | null): el is HTMLElement {
  if (!el || !(el instanceof HTMLElement)) return false;
  if (el.closest('.to-hud, .tl-root, .to-gate, .to-handoff')) return false;
  if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
  const r = el.getBoundingClientRect();
  return r.width > 1 && r.height > 1;
}

function isInteractive(el: HTMLElement): boolean {
  if (!isVisible(el)) return false;
  if ((el as HTMLButtonElement).disabled) return false;
  if (el.getAttribute('aria-disabled') === 'true') return false;
  if (el.dataset.locked === 'true') return false;
  return true;
}

function waitForElement(
  finder: () => HTMLElement | null,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<HTMLElement | null> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(null);
      return;
    }
    const immediate = finder();
    if (immediate) {
      resolve(immediate);
      return;
    }
    const deadline = performance.now() + timeoutMs;
    let raf = 0;
    const onAbort = () => {
      cancelAnimationFrame(raf);
      resolve(null);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const check = () => {
      if (signal.aborted) return;
      const found = finder();
      if (found) {
        signal.removeEventListener('abort', onAbort);
        resolve(found);
        return;
      }
      if (performance.now() >= deadline) {
        signal.removeEventListener('abort', onAbort);
        resolve(null);
        return;
      }
      raf = requestAnimationFrame(check);
    };
    raf = requestAnimationFrame(check);
  });
}

function setNativeInputValue(input: HTMLInputElement, value: string): void {
  const prev = input.value;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  if (setter) {
    setter.call(input, value);
  } else {
    input.value = value;
  }
  const tracker = (input as unknown as { _valueTracker?: { setValue: (v: string) => void } })._valueTracker;
  if (tracker) {
    tracker.setValue(prev);
  }
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function dispatchTourLogin(detail: TourLoginEventDetail): void {
  window.dispatchEvent(new CustomEvent<TourLoginEventDetail>(TOUR_LOGIN_EVENT, { detail }));
}

function findButtonByText(text: string, scope?: string): HTMLElement | null {
  const root: ParentNode = scope ? (document.querySelector(scope) ?? document) : document;
  const candidates = Array.from(root.querySelectorAll<HTMLElement>('button, [role="button"]'));
  for (const el of candidates) {
    if (!isInteractive(el)) continue;
    if ((el.textContent ?? '').includes(text)) return el;
  }
  return null;
}

function findTabByLabel(label: string): HTMLElement | null {
  const primaryTabs = Array.from(document.querySelectorAll<HTMLElement>('.en-tabs [role="tab"]'));
  for (const el of primaryTabs) {
    if (!isInteractive(el)) continue;
    if ((el.textContent ?? '').includes(label)) return el;
  }
  const otherTabs = Array.from(document.querySelectorAll<HTMLElement>('[role="tab"]'));
  for (const el of otherTabs) {
    if (!isInteractive(el)) continue;
    if ((el.textContent ?? '').includes(label)) return el;
  }
  return null;
}

function findTourTarget(
  target: string,
  fallbackLabel?: string,
  fallbackSelector?: string,
): { el: HTMLElement; kind: 'tab' | 'action' } | null {
  const escaped =
    typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(target)
      : target.replace(/["\\]/g, '\\$&');
  const tabEl = document.querySelector<HTMLElement>(`[data-tour-tab="${escaped}"]`);
  if (tabEl && isInteractive(tabEl)) return { el: tabEl, kind: 'tab' };

  const actionEl = document.querySelector<HTMLElement>(`[data-tour-action="${escaped}"]`);
  if (actionEl && isInteractive(actionEl)) return { el: actionEl, kind: 'action' };

  if (fallbackLabel) {
    const tab = findTabByLabel(fallbackLabel);
    if (tab) return { el: tab, kind: 'tab' };
  }

  if (fallbackSelector) {
    const all = Array.from(document.querySelectorAll<HTMLElement>(fallbackSelector));
    for (const el of all) {
      if (isInteractive(el)) return { el, kind: 'action' };
    }
  }
  return null;
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

/** Wait briefly while EmblemTransit holds full-screen paper curtain so handoff completes naturally. */
async function waitTransitClear(maxMs: number, signal: AbortSignal): Promise<void> {
  const start = performance.now();
  while (!signal.aborted && document.documentElement.dataset.transit === 'hold') {
    if (performance.now() - start >= maxMs) break;
    if (!(await sleep(80, signal))) return;
  }
}

/** Gentle synthetic pointer sweep across FilePreview card so its 3D tilt catches the light. */
async function shimmerFilePreview(signal: AbortSignal): Promise<void> {
  const card = await waitForElement(
    () => {
      const el = document.querySelector<HTMLElement>('article.fp.rh-tilt');
      return isVisible(el) ? el : null;
    },
    2400,
    signal,
  );
  if (!card || signal.aborted) return;
  if (!(await sleep(1100, signal))) return;
  if (!card.isConnected || signal.aborted) return;

  const r = card.getBoundingClientRect();
  const points: Array<[number, number]> = [
    [r.left + r.width * 0.25, r.top + r.height * 0.3],
    [r.left + r.width * 0.78, r.top + r.height * 0.45],
    [r.left + r.width * 0.5, r.top + r.height * 0.5],
  ];
  for (const [clientX, clientY] of points) {
    if (signal.aborted || !card.isConnected) return;
    card.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX, clientY }));
    if (!(await sleep(320, signal))) return;
  }
  if (card.isConnected) {
    card.dispatchEvent(new PointerEvent('pointerleave', { bubbles: false }));
  }
}

/** Smoothly eases a scrollable container to `toRatio` (0..1) over `durationMs`. */
async function smoothScrollContainer(
  el: HTMLElement,
  toRatio: number,
  durationMs: number,
  signal: AbortSignal,
): Promise<void> {
  const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
  if (maxScroll < 4) return;
  const clampedRatio = Math.max(0, Math.min(1, toRatio));
  const startTop = el.scrollTop;
  const targetTop = maxScroll * clampedRatio;
  if (Math.abs(targetTop - startTop) < 2) return;

  const dur = Math.max(250, durationMs);
  await new Promise<void>((resolve) => {
    const t0 = performance.now();
    let raf = 0;
    const onAbort = () => {
      cancelAnimationFrame(raf);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const step = (now: number) => {
      if (signal.aborted || !el.isConnected) {
        signal.removeEventListener('abort', onAbort);
        resolve();
        return;
      }
      const p = Math.min(1, (now - t0) / dur);
      el.scrollTop = startTop + (targetTop - startTop) * easeInOutCubic(p);
      if (p < 1) {
        raf = requestAnimationFrame(step);
      } else {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }
    };
    raf = requestAnimationFrame(step);
  });
}

/** Ensures LiveVideo is in 3D Stage + Editor view before 3D orbit or actor manipulation. */
function ensureCreative3dEditorMode(): void {
  const stage3dBtn = Array.from(document.querySelectorAll<HTMLElement>('.lv-stage-modes button')).find(
    (b) => isInteractive(b) && (b.textContent ?? '').includes('3D'),
  );
  if (stage3dBtn && stage3dBtn.getAttribute('aria-pressed') !== 'true') {
    stage3dBtn.click();
  }
  const editorBtn = Array.from(document.querySelectorAll<HTMLElement>('.lv-seg button')).find(
    (b) => isInteractive(b) && (b.textContent ?? '').includes('编辑视角'),
  );
  if (editorBtn && editorBtn.getAttribute('aria-pressed') !== 'true') {
    editorBtn.click();
  }
}

/** Smoothly drags the live Three.js Viewport3 canvas via interpolated synthetic PointerEvents. */
async function performOrbit3d(
  target: HTMLElement,
  dx: number,
  dy: number,
  durationMs: number,
  signal: AbortSignal,
): Promise<void> {
  const r = target.getBoundingClientRect();
  if (r.width < 40 || r.height < 40) return;

  // Start in upper-left quadrant so we orbit cleanly without hitting bottom-right PiP or center handles
  const startX = r.left + r.width * 0.24;
  const startY = r.top + r.height * 0.34;
  const dur = Math.max(400, durationMs);
  const pointerId = 1;

  const makeEvt = (type: string, clientX: number, clientY: number, buttons: number) =>
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId,
      pointerType: 'mouse',
      isPrimary: true,
      button: 0,
      buttons,
      clientX,
      clientY,
    });

  let lastX = startX;
  let lastY = startY;
  target.dispatchEvent(makeEvt('pointerdown', startX, startY, 1));

  try {
    await new Promise<void>((resolve) => {
      const t0 = performance.now();
      let raf = 0;
      const onAbort = () => {
        cancelAnimationFrame(raf);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });

      const step = (now: number) => {
        if (signal.aborted || !target.isConnected) {
          signal.removeEventListener('abort', onAbort);
          resolve();
          return;
        }
        const p = Math.min(1, (now - t0) / dur);
        const e = easeInOutCubic(p);
        // Gentle graceful arc along the drag path
        const arcY = Math.sin(p * Math.PI) * 12;
        lastX = startX + dx * e;
        lastY = startY + dy * e + arcY;
        target.dispatchEvent(makeEvt('pointermove', lastX, lastY, 1));

        if (p < 1) {
          raf = requestAnimationFrame(step);
        } else {
          signal.removeEventListener('abort', onAbort);
          resolve();
        }
      };
      raf = requestAnimationFrame(step);
    });
  } finally {
    if (target.isConnected) {
      target.dispatchEvent(makeEvt('pointerup', lastX, lastY, 0));
    }
  }
}

/**
 * Live Shot 8 operator manipulation:
 * Opens the `精调参数` drawer, locks reticle onto the character's `朝向` (facing) slider,
 * smoothly sweeps the character's live orientation in the 3D stage + 16:9 PiP monitor,
 * and restores the original heading cleanly so repeated playthroughs remain 100% deterministic.
 */
async function performOperateCharacter(
  durationMs: number,
  deltaDeg: number,
  beaconLabel: string | undefined,
  audio: TourAudioEngine,
  signal: AbortSignal,
): Promise<void> {
  ensureCreative3dEditorMode();

  // If preview scrubber is not at 0s, click "回到 0s 编辑" so sliders unlock
  const resetZeroBtn = document.querySelector<HTMLElement>('.lv-lockhint button');
  if (resetZeroBtn && isInteractive(resetZeroBtn)) {
    resetZeroBtn.click();
    if (!(await sleep(120, signal))) return;
  }

  // Open embedded inspector drawer (`精调参数`) if closed
  const inspectorBtn = await waitForElement(
    () => {
      const tagged = document.querySelector<HTMLElement>('[data-tour-action="crtv-inspector"]');
      if (tagged && isInteractive(tagged)) return tagged;
      return findButtonByText('精调参数', '.lv-bar');
    },
    1800,
    signal,
  );
  if (inspectorBtn && inspectorBtn.getAttribute('aria-pressed') !== 'true') {
    pulseTourBeacon(inspectorBtn, 'INSPECTOR', 800);
    audio.sfxClick();
    inspectorBtn.click();
    if (!(await sleep(220, signal))) return;
  }

  // Locate character facing slider (fallback: any actor slider or camera yaw slider)
  const slider = await waitForElement(
    () => {
      const candidates = [
        document.querySelector<HTMLInputElement>('input[type="range"][data-tour-tune="cast-facing"]'),
        document.querySelector<HTMLInputElement>('aside.lv-side .lv-tunerow input[type="range"]'),
        document.querySelector<HTMLInputElement>('input[type="range"][data-tour-tune="cam-yaw"]'),
        document.querySelector<HTMLInputElement>('aside.lv-side .lv-tunes input[type="range"]'),
      ];
      for (const el of candidates) {
        if (el && isVisible(el) && !el.disabled) return el;
      }
      return null;
    },
    2600,
    signal,
  );
  if (!slider || !(slider instanceof HTMLInputElement) || signal.aborted) return;

  const row = slider.closest<HTMLElement>('.lv-tunerow, .lv-tune') ?? slider;
  row.scrollIntoView({ behavior: 'smooth', block: 'center' });
  if (!(await sleep(180, signal))) return;
  if (signal.aborted || !slider.isConnected) return;

  pulseTourBeacon(row, beaconLabel ?? 'LIVE ACTOR POSE', Math.min(2600, durationMs));
  audio.sfxClick();

  const minVal = Number(slider.min || '0');
  const maxVal = Number(slider.max || '359');
  const isAngle = maxVal >= 359 && minVal === 0;
  const originVal = Number(slider.value) || 0;
  const swing = Math.max(20, Math.abs(deltaDeg));
  const dur = Math.max(1200, durationMs);

  const clampOrWrap = (v: number) => {
    if (isAngle) return ((Math.round(v) % 360) + 360) % 360;
    return Math.round(Math.max(minVal, Math.min(maxVal, v)));
  };

  try {
    await new Promise<void>((resolve) => {
      const t0 = performance.now();
      let raf = 0;
      let lastApplied = originVal;

      const onAbort = () => {
        cancelAnimationFrame(raf);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });

      const step = (now: number) => {
        if (signal.aborted || !slider.isConnected) {
          signal.removeEventListener('abort', onAbort);
          resolve();
          return;
        }
        const p = Math.min(1, (now - t0) / dur);
        // 3-phase cinema gesture: turn +swing -> counter-turn -0.65*swing -> return cleanly to origin
        let offset = 0;
        if (p < 0.4) {
          offset = swing * easeInOutCubic(p / 0.4);
        } else if (p < 0.78) {
          const u = easeInOutCubic((p - 0.4) / 0.38);
          offset = swing + (-swing * 1.65) * u;
        } else {
          const u = easeInOutCubic((p - 0.78) / 0.22);
          offset = -swing * 0.65 * (1 - u);
        }
        const next = clampOrWrap(originVal + offset);
        if (next !== lastApplied) {
          lastApplied = next;
          setNativeInputValue(slider, String(next));
        }
        if (p < 1) {
          raf = requestAnimationFrame(step);
        } else {
          signal.removeEventListener('abort', onAbort);
          resolve();
        }
      };
      raf = requestAnimationFrame(step);
    });
  } finally {
    if (slider.isConnected) {
      setNativeInputValue(slider, String(originVal));
    }
  }
}

export function TourDirector() {
  const state = useTourState();
  const audioRef = useRef<TourAudioEngine | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const rafRef = useRef<number>(0);

  // Playback runtime refs (avoid stale closures in RAF)
  const firedCuesRef = useRef<Set<string>>(new Set());
  const firedVoRef = useRef<Set<string>>(new Set());
  const lastRestartSeqRef = useRef<number>(0);
  const lastSeekSeqRef = useRef<number>(0);
  const lastPhaseRef = useRef(state.phase);
  const endedRef = useRef<boolean>(false);
  const probeTargetRef = useRef<number>(0);
  const probeDisplayRef = useRef<number>(0);
  const lastTickPublishRef = useRef<number>(-1);
  const lastSubKeyRef = useRef<string>('');
  const lastActIdxRef = useRef<number>(-1);
  const navSeqRef = useRef<number>(0);

  const getAudio = () => {
    if (!audioRef.current) {
      audioRef.current = new TourAudioEngine({
        bgmUrl: TOUR_BGM_URL,
        muted: getTourState().muted,
      });
    }
    return audioRef.current;
  };

  const resetAbort = () => {
    abortRef.current?.abort();
    const next = new AbortController();
    abortRef.current = next;
    return next.signal;
  };

  // Dispose audio engine on unmount
  useEffect(() => {
    return () => {
      cancelAnimationFrame(rafRef.current);
      abortRef.current?.abort();
      audioRef.current?.dispose();
      audioRef.current = null;
    };
  }, []);

  // Preload BGM + VO assets + showcase-ids.json when entering gate or playing
  useEffect(() => {
    if (state.phase === 'gate' || state.phase === 'playing') {
      void getAudio().preload([...TOUR_ALL_VO_URLS]);
      if (isTourLiveShowcase()) {
        void loadShowcaseIds();
      }
    }
  }, [state.phase]);

  // Keep audio engine mute state synced
  useEffect(() => {
    audioRef.current?.setMuted(state.muted);
  }, [state.muted]);

  // Global keyboard controls (Esc = takeover/exit, Space = pause/resume)
  useEffect(() => {
    if (state.phase === 'idle' || state.phase === 'handoff') return;
    const onKeyDown = (e: KeyboardEvent) => {
      const current = getTourState();
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (current.phase === 'gate') {
          exitDemoMode();
        } else if (current.phase === 'playing' || current.phase === 'paused') {
          takeOverDemo();
        }
        return;
      }
      if (e.code === 'Space' && (current.phase === 'playing' || current.phase === 'paused')) {
        const target = e.target as HTMLElement | null;
        if (target?.closest('input, textarea, [contenteditable="true"]')) return;
        e.preventDefault();
        togglePause();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [state.phase]);

  // Execute a single scripted choreography cue defensively
  const executeCue = async (
    action: TourCueAction,
    actIndex: number,
    signal: AbortSignal,
  ): Promise<void> => {
    const audio = getAudio();
    const playSfx = (kind?: TourSfxKind) => {
      if (!kind) return;
      if (kind === 'click') audio.sfxClick();
      else if (kind === 'key') audio.sfxKey();
      else if (kind === 'shutter') audio.sfxShutter();
      else if (kind === 'extract') audio.sfxExtract();
      else if (kind === 'glitch') audio.sfxGlitchAlarm();
      else if (kind === 'resolve') audio.sfxResolve();
      else if (kind === 'orbit') audio.sfxOrbitWhoosh();
      else if (kind === 'open-jaw-cut') audio.sfxOpenJawCut({ cutBgm: true });
    };

    try {
      switch (action.type) {
        case 'lockdown': {
          if (action.stage === 'probing') {
            const p = action.progress ?? 22;
            probeTargetRef.current = p;
            if (getTourState().lockdown !== 'probing') {
              probeDisplayRef.current = p;
            }
            patchTourState({ lockdown: 'probing', probeProgress: probeDisplayRef.current });
          } else {
            patchTourState({ lockdown: action.stage });
          }
          return;
        }

        case 'audio-muffle': {
          audio.setMuffled(action.muffled, action.durationSec ?? 0.35);
          return;
        }

        case 'sfx': {
          playSfx(action.kind);
          return;
        }

        case 'vo': {
          void audio.playVoice(action.url, 0);
          return;
        }

        case 'navigate-showcase': {
          playSfx(action.sfx);
          const bench = SHOWCASE_BENCH[action.key];
          const myNavSeq = ++navSeqRef.current;

          // Wait until EmblemTransit from Act 02 clears its full-screen hold + settle briefly
          await waitTransitClear(3500, signal);
          if (signal.aborted || myNavSeq !== navSeqRef.current) return;
          if (!(await sleep(120, signal))) return;
          if (signal.aborted || myNavSeq !== navSeqRef.current) return;

          if (isTourLiveShowcase() && liveBackend) {
            await ensureShowcaseSession();
            if (signal.aborted || myNavSeq !== navSeqRef.current) return;
            const ids = await loadShowcaseIds();
            if (signal.aborted || myNavSeq !== navSeqRef.current) return;
            const dossierId = resolveShowcaseDossierId(ids, action.key);

            // Bind ENGR dossier -> real multi-repo project BEFORE mounting LiveEngineering (zero onboarding!)
            if (action.key === 'engrTourism' && dossierId && ids?.engrProjectId) {
              bindEngineeringDossierProject(dossierId, ids.engrProjectId);
            }

            // Ensure CRTV starts cleanly on 01 世界 regardless of prior localStorage face
            if (action.key === 'crtvMuseum') {
              try {
                localStorage.setItem('creative-shell:face', 'world');
              } catch {
                /* ignore storage restrictions */
              }
            }

            const targetUrl = (() => {
              const q = new URLSearchParams({
                preview: 'workbench',
                studio: bench,
                file: '0',
                from: 'entry',
                design: 'mobius',
              });
              if (dossierId) q.set('dossier', dossierId);
              if (bench === 'research' && action.face && ['master', 'swarm', 'vault', 'lab'].includes(action.face)) {
                q.set('mode', action.face);
              }
              return `${window.location.pathname}?${q.toString()}`;
            })();

            const isAtTarget = () => {
              const cur = new URLSearchParams(window.location.search);
              return (
                cur.get('preview') === 'workbench' &&
                cur.get('studio') === bench &&
                (!dossierId || cur.get('dossier') === dossierId) &&
                (!action.face || bench !== 'research' || cur.get('mode') === action.face)
              );
            };

            if (!isAtTarget()) {
              navigate(targetUrl);
            }

            // Guard against a late deferred EmblemTransit navigate() overwriting Act 03A's target URL
            if (dossierId) {
              void (async () => {
                for (const delayMs of [320, 650]) {
                  if (!(await sleep(delayMs, signal))) return;
                  if (signal.aborted || myNavSeq !== navSeqRef.current) return;
                  if (document.documentElement.dataset.transit === 'hold') {
                    await waitTransitClear(2000, signal);
                    if (signal.aborted || myNavSeq !== navSeqRef.current) return;
                  }
                  if (!isAtTarget()) {
                    navigate(targetUrl);
                  }
                }
              })();
            }

            // Ensure ENGR always opens on the requested initial face (e.g. '01' -> 01 地图) even if resume.face persisted '05'
            if (bench === 'engineering' && action.face) {
              const faceLabel = ENGR_FACE_LABEL[action.face];
              if (faceLabel) {
                void (async () => {
                  const tab = await waitForElement(
                    () => {
                      const tabs = Array.from(
                        document.querySelectorAll<HTMLElement>('[data-bench="ENGR"] .en-tabs [role="tab"]'),
                      );
                      return (
                        tabs.find((el) => isInteractive(el) && (el.textContent ?? '').includes(faceLabel)) ?? null
                      );
                    },
                    5200,
                    signal,
                  );
                  if (tab && !signal.aborted && myNavSeq === navSeqRef.current && tab.getAttribute('aria-selected') !== 'true') {
                    tab.click();
                  }
                })();
              }
            }

            // Highlight ATPCO's specialist team roster on the left once Swarm mounts
            if (action.key === 'rschAtpco' && action.face === 'swarm') {
              void (async () => {
                if (!(await sleep(1400, signal))) return;
                if (signal.aborted || myNavSeq !== navSeqRef.current) return;
                const rosterEl = await waitForElement(
                  () => {
                    const el = document.querySelector<HTMLElement>('.sw-roster');
                    return isVisible(el) ? el : null;
                  },
                  2400,
                  signal,
                );
                if (rosterEl && !signal.aborted && myNavSeq === navSeqRef.current) {
                  pulseTourBeacon(rosterEl, 'SPECIALIST ROSTER', 2200);
                }
              })();
            }
            return;
          }

          // Static mock fallback (`VITE_BACKEND=mock`)
          const mockQ = new URLSearchParams({
            preview: 'workbench',
            studio: bench,
            file: '0',
            from: 'entry',
            design: 'mobius',
          });
          navigate(`${window.location.pathname}?${mockQ.toString()}`);
          return;
        }

        case 'navigate': {
          const search = action.search;
          playSfx(action.sfx);

          // Act 01 login screen -> mount RhineEntry with Mobius design showing RhineLogin
          if (search.includes('preview=login')) {
            setTourLoginUnlocked(false);
            navigate(`${window.location.pathname}?preview=entry&design=mobius&tourLogin=1`);
            return;
          }

          // Act 02 -> enter 3D ArchiveField via live Mobius ACCESS STUDIO click if chooser is active
          if (search.includes('preview=files')) {
            const edAccess = await waitForElement(
              () => {
                const btn = document.querySelector<HTMLElement>('.ceremony .ed-access');
                return isVisible(btn) ? btn : null;
              },
              700,
              signal,
            );
            if (edAccess && !signal.aborted) {
              pulseTourBeacon(edAccess, 'ARCHIVE FIELD');
              edAccess.click();
              return;
            }
            // Fallback (e.g. seeked directly to Act 02): jump cleanly to target studio ArchiveField
            const targetStudio = new URLSearchParams(search.replace(/^\?/, '')).get('studio') ?? 'research';
            if (isTourLiveShowcase()) {
              await ensureShowcaseSession();
              if (signal.aborted) return;
            }
            navigate(`${window.location.pathname}?preview=entry&design=mobius&return=${encodeURIComponent(targetStudio)}&file=0`);
            return;
          }

          // Act 01 end / Act 02 start -> Mobius chooser: don't remount if already in chooser!
          if (search.includes('preview=entry') && !search.includes('return=')) {
            const alreadyChooser = document.querySelector<HTMLElement>(
              'main.entry-comparison[data-stage="chooser"] .ceremony',
            );
            if (isVisible(alreadyChooser)) return;

            if (actIndex >= 1 && isTourLiveShowcase()) {
              await ensureShowcaseSession();
              if (signal.aborted) return;
              setTourLoginUnlocked(true);
            }

            navigate(`${window.location.pathname}${search}`);

            // In mock mode when jumping directly to Act 02 and RhineLogin mounted, fast-unlock into Mobius chooser
            if (actIndex >= 1 && !isTourLiveShowcase()) {
              const keyInput = await waitForElement(
                () => {
                  const el = document.querySelector<HTMLElement>('[data-tour-login-pass], #rl-key');
                  return isVisible(el) ? el : null;
                },
                1000,
                signal,
              );
              if (keyInput && keyInput instanceof HTMLInputElement && !signal.aborted) {
                dispatchTourLogin({ identity: 'DEMO · VISITOR-01', key: 'RHINE-DEMO-01' });
                setNativeInputValue(keyInput, 'RHINE-DEMO-01');
                await sleep(120, signal);
                if (!signal.aborted) {
                  dispatchTourLogin({ submit: true });
                  const btn = document.querySelector<HTMLButtonElement>(
                    '[data-tour-login-submit], form.rl-auth button[type="submit"]',
                  );
                  btn?.click();
                }
              }
            }
            return;
          }

          navigate(`${window.location.pathname}${search}`);
          return;
        }

        case 'login-type': {
          const isIdentity = action.field === 'identity';
          const selector = isIdentity
            ? '[data-tour-login-user], #rl-id'
            : '[data-tour-login-pass], #rl-key';
          const input = await waitForElement(
            () => {
              const el = document.querySelector<HTMLElement>(selector);
              return isVisible(el) ? el : null;
            },
            isIdentity ? 1400 : 2200,
            signal,
          );
          if (signal.aborted) return;

          if (!input || !(input instanceof HTMLInputElement)) {
            if (isIdentity) {
              const card = document.querySelector<HTMLElement>('.rl-op, .rl-card');
              if (isVisible(card)) pulseTourBeacon(card, action.value);
              dispatchTourLogin({ identity: action.value });
            }
            return;
          }

          pulseTourBeacon(input, isIdentity ? 'IDENTITY' : 'AUTH KEY');
          input.focus({ preventScroll: true });
          const chars = Array.from(action.value);
          const totalMs = action.durationMs ?? 1000;
          const stepMs = Math.max(35, Math.floor(totalMs / Math.max(1, chars.length)));
          let acc = '';
          for (const ch of chars) {
            if (signal.aborted) return;
            acc += ch;
            setNativeInputValue(input, acc);
            dispatchTourLogin(isIdentity ? { identity: acc } : { key: acc });
            audio.sfxKey();
            if (!(await sleep(stepMs, signal))) return;
          }
          return;
        }

        case 'login-submit': {
          const submitBtn = await waitForElement(
            () => {
              const el = document.querySelector<HTMLElement>(
                '[data-tour-login-submit], form.rl-auth button[type="submit"]',
              );
              return isVisible(el) ? el : null;
            },
            2000,
            signal,
          );
          if (signal.aborted) return;
          const idEl = document.querySelector<HTMLInputElement>('[data-tour-login-user], #rl-id');
          if (idEl && !idEl.value.trim()) {
            const fallbackUser = isTourLiveShowcase() ? 'JakeMiler' : 'DEMO · VISITOR-01';
            setNativeInputValue(idEl, fallbackUser);
            dispatchTourLogin({ identity: fallbackUser });
          }
          const keyEl = document.querySelector<HTMLInputElement>('[data-tour-login-pass], #rl-key');
          if (keyEl && !keyEl.value.trim()) {
            setNativeInputValue(keyEl, 'RHINE-SHOWCASE');
            dispatchTourLogin({ key: 'RHINE-SHOWCASE' });
            await sleep(80, signal);
          }
          if (submitBtn) {
            pulseTourBeacon(submitBtn, 'GRANT ACCESS');
            audio.sfxClick();
            submitBtn.click();
          }
          dispatchTourLogin({ submit: true });
          return;
        }

        case 'open-dossier-menu': {
          const trigger = await waitForElement(
            () => {
              const el = document.querySelector<HTMLElement>('[data-tour-action="dossier-menu"], .wb-crumb-file');
              return el && isInteractive(el) ? el : null;
            },
            3200,
            signal,
          );
          if (!trigger || signal.aborted) return;
          if (trigger.getAttribute('aria-expanded') !== 'true') {
            pulseTourBeacon(trigger, action.beaconLabel ?? '06 COURSES SHELF');
            audio.sfxClick();
            trigger.click();
          }
          const menuList = await waitForElement(
            () => {
              const list = document.querySelector<HTMLElement>('.dm .dm-list, .dm');
              const items = document.querySelectorAll('.dm .dm-scroll ol li');
              return list && isVisible(list) && items.length > 0 ? list : null;
            },
            3000,
            signal,
          );
          if (menuList && !signal.aborted) {
            pulseTourBeacon(menuList, action.beaconLabel ?? '06 COURSES SHELF', 2200);
          }
          return;
        }

        case 'close-dossier-menu': {
          const trigger = document.querySelector<HTMLElement>('[data-tour-action="dossier-menu"], .wb-crumb-file');
          if (trigger && isVisible(trigger) && trigger.getAttribute('aria-expanded') === 'true') {
            audio.sfxClick();
            trigger.click();
          }
          return;
        }

        case 'orbit-3d': {
          ensureCreative3dEditorMode();
          const selector = action.selector ?? '[data-tour-viewport="3d"], .lv-canvas';
          const viewport = await waitForElement(
            () => {
              const el =
                document.querySelector<HTMLElement>(selector) ??
                document.querySelector<HTMLElement>('[data-tour-viewport="3d"], .lv-canvas');
              return isVisible(el) ? el : null;
            },
            4500,
            signal,
          );
          if (!viewport || signal.aborted) return;
          ensureCreative3dEditorMode();
          const durMs = action.durationMs ?? 2200;
          audio.sfxOrbitWhoosh(Math.min(2.4, durMs / 1000));
          if (action.beaconLabel) {
            pulseTourBeacon(viewport, action.beaconLabel, Math.min(2200, durMs));
          }
          await performOrbit3d(viewport, action.dx, action.dy, durMs, signal);
          return;
        }

        case 'select-shot': {
          const num = action.shotNumber;
          const padded = String(num).padStart(2, '0');
          const shotBtn = await waitForElement(
            () => {
              const byAttr = document.querySelector<HTMLElement>(`[data-tour-shot="${num}"] > button`);
              if (byAttr && isInteractive(byAttr)) return byAttr;
              const items = Array.from(document.querySelectorAll<HTMLElement>('.lv-shots li > button'));
              for (const btn of items) {
                if (!isInteractive(btn)) continue;
                const b = btn.querySelector('b')?.textContent ?? '';
                if (b.includes(`镜 ${padded}`) || b.trim() === `镜 ${num}`) return btn;
              }
              return null;
            },
            6500,
            signal,
          );
          if (!shotBtn || signal.aborted) return;
          shotBtn.closest('li')?.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
          if (!(await sleep(160, signal))) return;
          if (signal.aborted || !shotBtn.isConnected) return;
          pulseTourBeacon(shotBtn, action.beaconLabel ?? `SHOT ${padded}`, 1500);
          audio.sfxClick();
          shotBtn.click();
          ensureCreative3dEditorMode();
          return;
        }

        case 'operate-character': {
          await performOperateCharacter(
            action.durationMs ?? 3200,
            action.deltaDeg ?? 52,
            action.beaconLabel,
            audio,
            signal,
          );
          return;
        }

        case 'inspect-vault': {
          const filterZh = VAULT_CATEGORY_ZH[action.category];
          const filterBtn = await waitForElement(
            () => {
              const btns = Array.from(document.querySelectorAll<HTMLElement>('.vt-filters .cr-seg button'));
              for (const b of btns) {
                if (!isInteractive(b)) continue;
                if ((b.textContent ?? '').trim() === filterZh) return b;
              }
              return null;
            },
            6500,
            signal,
          );
          if (!filterBtn || signal.aborted) return;
          if (filterBtn.getAttribute('aria-pressed') !== 'true') {
            pulseTourBeacon(filterBtn, action.beaconLabel ?? `VAULT · ${filterZh}`, 1000);
            audio.sfxClick();
            filterBtn.click();
            if (!(await sleep(240, signal))) return;
          }

          // Prefer exact titleMatch card; fall back cleanly to first visible card in that category
          let card: HTMLElement | null = null;
          if (action.titleMatch) {
            card = await waitForElement(
              () => {
                const cards = Array.from(document.querySelectorAll<HTMLElement>('.vt-grid .vt-card'));
                for (const c of cards) {
                  if (!isInteractive(c)) continue;
                  if ((c.textContent ?? '').includes(action.titleMatch!)) return c;
                }
                return null;
              },
              2800,
              signal,
            );
          }
          if (!card && !signal.aborted) {
            card = await waitForElement(
              () => {
                const cards = Array.from(document.querySelectorAll<HTMLElement>('.vt-grid .vt-card'));
                for (const c of cards) {
                  if (!isInteractive(c)) continue;
                  if ((c.textContent ?? '').includes(filterZh)) return c;
                }
                return cards.find((c) => isInteractive(c)) ?? null;
              },
              2200,
              signal,
            );
          }
          if (!card || signal.aborted) return;

          card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          if (!(await sleep(120, signal))) return;
          if (signal.aborted || !card.isConnected) return;

          pulseTourBeacon(card, action.beaconLabel ?? `VAULT · ${filterZh}`, 1400);
          audio.sfxExtract();
          card.click();

          // Wait for detail preview panel on the right and highlight it cleanly
          const detailPane = await waitForElement(
            () => {
              const el = document.querySelector<HTMLElement>('.vt-right');
              return isVisible(el) ? el : null;
            },
            2200,
            signal,
          );
          if (detailPane && !signal.aborted && action.category === 'performance') {
            // Step to beat #2 briefly so viewer sees the live 24fps 5-dimension breakdown
            if (await sleep(1700, signal)) {
              const beat2 = document.querySelectorAll<HTMLElement>('.vt-right .vt-beats button[role="tab"]')[1];
              if (beat2 && isInteractive(beat2) && !signal.aborted) {
                pulseTourBeacon(beat2, 'BEAT 02 · 24FPS', 1100);
                audio.sfxClick();
                beat2.click();
              }
            }
          }
          return;
        }

        case 'scroll-panel': {
          const effectiveSelector =
            action.selector === '.rc-master-scroll'
              ? '.rc-master-scroll, .rc-vault-scroll'
              : action.selector;
          const panel = await waitForElement(
            () => {
              const all = Array.from(document.querySelectorAll<HTMLElement>(effectiveSelector));
              for (const el of all) {
                if (isVisible(el) && el.scrollHeight - el.clientHeight > 8) return el;
              }
              return null;
            },
            4800,
            signal,
          );
          if (!panel || signal.aborted) return;
          await smoothScrollContainer(panel, action.toRatio, action.durationMs ?? 2500, signal);
          return;
        }

        case 'key': {
          const repeat = Math.max(1, action.repeat ?? 1);
          const intervalMs = action.intervalMs ?? 600;
          for (let i = 0; i < repeat; i++) {
            if (signal.aborted) return;
            const entryMain = document.querySelector<HTMLElement>('main.entry-comparison');
            const stageAttr = entryMain?.dataset.stage;
            let clickedBtn: HTMLElement | null = null;

            if (stageAttr === 'chooser') {
              if (action.key === 'ArrowRight') {
                clickedBtn = document.querySelector<HTMLElement>(
                  '.ceremony-position button[aria-label="下一个工作台"]',
                );
              } else if (action.key === 'ArrowLeft') {
                clickedBtn = document.querySelector<HTMLElement>(
                  '.ceremony-position button[aria-label="上一个工作台"]',
                );
              }
            } else if (stageAttr === 'module') {
              if (action.key === 'ArrowDown') {
                clickedBtn = document.querySelector<HTMLElement>(
                  '.fx-nav-rows button[aria-label="下一份档案"]',
                );
              } else if (action.key === 'ArrowUp') {
                clickedBtn = document.querySelector<HTMLElement>(
                  '.fx-nav-rows button[aria-label="上一份档案"]',
                );
              }
            }

            if (clickedBtn && isVisible(clickedBtn)) {
              pulseTourBeacon(clickedBtn, action.key.replace('Arrow', '').toUpperCase());
              audio.sfxClick();
              clickedBtn.click();
            } else if (entryMain) {
              audio.sfxClick();
              entryMain.dispatchEvent(
                new KeyboardEvent('keydown', { key: action.key, bubbles: true, cancelable: true }),
              );
            }
            if (i < repeat - 1) {
              if (!(await sleep(intervalMs, signal))) return;
            }
          }
          return;
        }

        case 'click': {
          // Special handling: MasterDeliverable toolbar button (.rc-ed-mini-btn) may be scrolled above viewport
          if (action.selector === '.rc-ed-mini-btn') {
            const scroller = Array.from(
              document.querySelectorAll<HTMLElement>('.rc-master-scroll, .rc-vault-scroll'),
            ).find((el) => isVisible(el) && el.scrollTop > 20);
            if (scroller) {
              await smoothScrollContainer(scroller, 0, 420, signal);
              if (signal.aborted) return;
            }
          }

          // Special handling for DataStudio DataAgent suggestions (.dfa-box textarea -> .dfa-sugg button)
          if (action.selector === '.dft-hints button') {
            const textarea = await waitForElement(
              () => {
                const el = document.querySelector<HTMLElement>('.dfa-box textarea');
                return isVisible(el) ? el : null;
              },
              1800,
              signal,
            );
            if (textarea && !signal.aborted) {
              textarea.focus();
              const suggBtn = await waitForElement(
                () => {
                  const el = document.querySelector<HTMLElement>('.dfa-sugg button');
                  return isVisible(el) ? el : null;
                },
                800,
                signal,
              );
              if (suggBtn && !signal.aborted) {
                pulseTourBeacon(suggBtn, action.beaconLabel ?? 'DATA AGENT');
                playSfx(action.sfx ?? 'click');
                suggBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
                suggBtn.click();
                return;
              }
            }
            const variantBtn = document.querySelector<HTMLElement>('.dfc-variants button[data-v="accent"]');
            if (variantBtn && isVisible(variantBtn)) {
              pulseTourBeacon(variantBtn, action.beaconLabel ?? 'ACCENT VIEW');
              playSfx(action.sfx ?? 'click');
              variantBtn.click();
            }
            return;
          }

          const timeout = action.selector === '.fp-go' ? 3600 : 3200;
          const target = await waitForElement(
            () => {
              const all = Array.from(document.querySelectorAll<HTMLElement>(action.selector));
              for (const el of all) {
                if (!isInteractive(el)) continue;
                if (action.textMatch && !(el.textContent ?? '').includes(action.textMatch)) continue;
                return el;
              }
              return null;
            },
            timeout,
            signal,
          );
          if (!target || signal.aborted) return;

          pulseTourBeacon(target, action.beaconLabel);
          playSfx(action.sfx ?? 'click');
          target.click();

          if (action.selector === '.fx-access') {
            void shimmerFilePreview(signal);
          }
          return;
        }

        case 'replay': {
          playSfx(action.sfx ?? 'extract');
          triggerTourReplay(action.bench);
          if (action.beaconLabel) {
            const beaconEl = await waitForElement(
              () => {
                if (action.beaconSelector) {
                  const hit = document.querySelector<HTMLElement>(action.beaconSelector);
                  if (isVisible(hit)) return hit;
                }
                const fallback = document.querySelector<HTMLElement>(
                  '.en-tabs [role="tab"][aria-selected="true"], .en-id',
                );
                return isVisible(fallback) ? fallback : null;
              },
              800,
              signal,
            );
            if (beaconEl && !signal.aborted) {
              pulseTourBeacon(beaconEl, action.beaconLabel);
            }
          }
          return;
        }

        case 'click-tour': {
          const matched: { kind: 'tab' | 'action' } = { kind: 'action' };
          const el = await waitForElement(
            () => {
              const found = findTourTarget(action.target, action.fallbackLabel, action.fallbackSelector);
              if (!found) return null;
              matched.kind = found.kind;
              return found.el;
            },
            4500,
            signal,
          );
          if (!el || signal.aborted) return;
          if (
            action.skipIfSelected &&
            (el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-pressed') === 'true')
          ) {
            return;
          }
          pulseTourBeacon(el, action.beaconLabel ?? action.fallbackLabel ?? action.target);
          playSfx(action.sfx ?? (matched.kind === 'tab' ? 'shutter' : 'click'));
          el.click();
          return;
        }

        case 'click-tab': {
          const tab = await waitForElement(() => findTabByLabel(action.label), 4500, signal);
          if (!tab || signal.aborted) return;
          if (action.skipIfSelected && tab.getAttribute('aria-selected') === 'true') {
            return;
          }
          pulseTourBeacon(tab, action.beaconLabel ?? action.label);
          audio.sfxShutter();
          tab.click();
          return;
        }

        case 'click-button': {
          const btn = await waitForElement(
            () => findButtonByText(action.text, action.scope),
            3500,
            signal,
          );
          if (!btn || signal.aborted) return;
          pulseTourBeacon(btn, action.beaconLabel ?? action.text);
          playSfx(action.sfx ?? 'click');
          btn.click();
          return;
        }

        case 'open-settings': {
          const btn = await waitForElement(
            () => {
              const el = document.querySelector<HTMLElement>('button[aria-label="设置"]');
              return isVisible(el) ? el : null;
            },
            1500,
            signal,
          );
          if (!btn || signal.aborted) return;
          pulseTourBeacon(btn, action.beaconLabel ?? 'SETTINGS');
          audio.sfxClick();
          btn.click();
          return;
        }

        case 'close-settings': {
          const closeBtn = document.querySelector<HTMLElement>('.st-close, button[aria-label="关闭设置"]');
          if (closeBtn && isVisible(closeBtn)) {
            closeBtn.click();
          }
          return;
        }
      }
    } catch {
      // Defensive: never throw or freeze the tour timeline on transient DOM states
    }
  };

  // Main phase / seek / restart orchestration + RAF master clock loop
  useEffect(() => {
    const audio = getAudio();
    const prevPhase = lastPhaseRef.current;
    lastPhaseRef.current = state.phase;

    if (state.phase === 'idle' || state.phase === 'handoff') {
      cancelAnimationFrame(rafRef.current);
      abortRef.current?.abort();
      audio.stop();
      if (state.phase === 'idle') {
        resetTourReplay();
      }
      firedCuesRef.current.clear();
      firedVoRef.current.clear();
      endedRef.current = false;
      lastSubKeyRef.current = '';
      lastActIdxRef.current = -1;
      return;
    }

    if (state.phase === 'gate') {
      cancelAnimationFrame(rafRef.current);
      abortRef.current?.abort();
      audio.stop();
      return;
    }

    if (state.phase === 'paused') {
      cancelAnimationFrame(rafRef.current);
      abortRef.current?.abort();
      audio.pause();
      return;
    }

    // phase === 'playing'
    const signal = resetAbort();
    const isFreshRestart = state.restartSeq !== lastRestartSeqRef.current;
    const seekReq = state.seekRequest;
    const isNewSeek = seekReq !== null && seekReq.seq !== lastSeekSeqRef.current;

    if (isFreshRestart) {
      lastRestartSeqRef.current = state.restartSeq;
      if (seekReq) lastSeekSeqRef.current = seekReq.seq;
      resetTourReplay();
      firedCuesRef.current.clear();
      firedVoRef.current.clear();
      endedRef.current = false;
      lastSubKeyRef.current = '';
      lastActIdxRef.current = -1;
      lastTickPublishRef.current = -1;
      probeTargetRef.current = 0;
      probeDisplayRef.current = 0;
      audio.setMuffled(false, 0.08);
      void audio.start(0);
    } else if (isNewSeek && seekReq) {
      lastSeekSeqRef.current = seekReq.seq;
      const targetAct = TOUR_ACTS[seekReq.actIndex] ?? TOUR_ACTS[0];
      firedCuesRef.current.clear();
      firedVoRef.current.clear();
      endedRef.current = false;
      lastSubKeyRef.current = '';
      lastActIdxRef.current = -1;
      lastTickPublishRef.current = -1;
      probeTargetRef.current = 0;
      probeDisplayRef.current = 0;

      // Mark all earlier acts as already fired so only targetAct+ cues/VO run
      for (let i = 0; i < seekReq.actIndex; i++) {
        const earlier = TOUR_ACTS[i];
        earlier.cues.forEach((_, ci) => firedCuesRef.current.add(`${earlier.id}:${ci}`));
        earlier.voClips.forEach((clip) => firedVoRef.current.add(`${earlier.id}:${clip.id}`));
      }

      // Close settings modal / dossier menu cleanly if seeking across acts
      const closeBtn = document.querySelector<HTMLElement>('.st-close, button[aria-label="关闭设置"]');
      if (closeBtn && isVisible(closeBtn)) closeBtn.click();
      const menuTrigger = document.querySelector<HTMLElement>('[data-tour-action="dossier-menu"], .wb-crumb-file');
      if (menuTrigger && isVisible(menuTrigger) && menuTrigger.getAttribute('aria-expanded') === 'true') {
        menuTrigger.click();
      }

      if (seekReq.actIndex > 0 && isTourLiveShowcase()) {
        void ensureShowcaseSession();
      }

      audio.setMuffled(false, 0.12);
      if (audio.isPlaying()) {
        audio.seek(targetAct.startSec);
      } else {
        void audio.start(targetAct.startSec);
      }
    } else if (prevPhase === 'paused') {
      void audio.resume();
    } else if (!audio.isPlaying()) {
      void audio.start(getTourState().elapsedSec);
    }

    const tick = () => {
      if (signal.aborted) return;
      const t = audio.getCurrentTime();
      const { act, index, localSec } = getActAtTime(t);

      // Fire sleek kinetic chapter banner on Act transitions (Acts 02..07)
      if (index !== lastActIdxRef.current) {
        if (index >= 1 && index < TOUR_ACTS.length - 1) {
          showChapterBanner(
            {
              num: String(act.num).padStart(2, '0'),
              code: act.code,
              titleEn: act.en,
              titleZh: act.label,
            },
            1900,
          );
        }
      }

      // Fire any newly reached VO clips in this act
      for (const clip of act.voClips) {
        const key = `${act.id}:${clip.id}`;
        if (!firedVoRef.current.has(key) && localSec >= clip.atSec) {
          firedVoRef.current.add(key);
          const lateOffset = Math.max(0, localSec - clip.atSec);
          if (lateOffset < clip.durationSec - 0.15) {
            void audio.playVoice(clip.url, lateOffset);
          }
        }
      }

      // Fire any newly reached DOM / audio choreography cues
      act.cues.forEach((cue, ci) => {
        const key = `${act.id}:${ci}`;
        if (!firedCuesRef.current.has(key) && localSec >= cue.atSec) {
          firedCuesRef.current.add(key);
          void executeCue(cue.action, index, signal);
        }
      });

      // Smoothly advance probing percentage while Act 08 reticle is scanning 06 AUTO / 07 DATA
      const curState = getTourState();
      let probeUpdate: number | undefined;
      if (curState.lockdown === 'probing') {
        const target = Math.min(96, probeTargetRef.current + 7);
        if (probeDisplayRef.current < target) {
          probeDisplayRef.current = Math.min(target, probeDisplayRef.current + 0.38);
          if (Math.round(probeDisplayRef.current) !== Math.round(curState.probeProgress)) {
            probeUpdate = probeDisplayRef.current;
          }
        }
      }

      // Resolve current subtitle
      const sub = getSubtitleAtTime(act, localSec);
      const subKey = sub ? `${sub.en}|${sub.zh}|${sub.voice ?? ''}` : '';
      const quarterSec = Math.floor(t * 4);

      if (
        index !== lastActIdxRef.current ||
        subKey !== lastSubKeyRef.current ||
        quarterSec !== lastTickPublishRef.current ||
        probeUpdate !== undefined
      ) {
        lastActIdxRef.current = index;
        lastSubKeyRef.current = subKey;
        lastTickPublishRef.current = quarterSec;
        patchTourState({
          actIndex: index,
          actCode: act.code,
          actLabel: act.label,
          totalActs: TOUR_ACTS.length,
          totalSec: TOUR_TOTAL_SEC,
          elapsedSec: Math.min(t, TOUR_TOTAL_SEC),
          subtitle: sub ? { en: sub.en, zh: sub.zh, voice: sub.voice } : null,
          ...(probeUpdate !== undefined ? { probeProgress: probeUpdate } : {}),
        });
      }

      // Clean open-jaw hold at timeline end (sfxOpenJawCut already cut BGM dead at 15.0s)
      if (t >= TOUR_TOTAL_SEC && !endedRef.current) {
        endedRef.current = true;
        audio.stop();
        const curLockdown = getTourState().lockdown;
        patchTourState({
          elapsedSec: TOUR_TOTAL_SEC,
          subtitle: null,
          lockdown: curLockdown === 'finale' ? 'finale' : 'open-jaw',
        });
        return;
      }

      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(rafRef.current);
    };
  }, [state.phase, state.restartSeq, state.seekRequest?.seq]);

  return null;
}

export default TourDirector;
