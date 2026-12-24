import { useEffect, useRef } from 'react';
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
} from './script';
import {
  exitDemoMode,
  getTourState,
  patchTourState,
  pulseTourBeacon,
  takeOverDemo,
  togglePause,
  TOUR_LOGIN_EVENT,
  type TourLoginEventDetail,
  useTourState,
} from './tourStore';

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
  const r = el.getBoundingClientRect();
  return r.width > 1 && r.height > 1;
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
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  if (setter) {
    setter.call(input, value);
  } else {
    input.value = value;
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
    if (!isVisible(el)) continue;
    if ((el as HTMLButtonElement).disabled) continue;
    if (el.getAttribute('aria-disabled') === 'true') continue;
    if ((el.textContent ?? '').includes(text)) return el;
  }
  return null;
}

function isInteractive(el: HTMLElement): boolean {
  if (!isVisible(el)) return false;
  if ((el as HTMLButtonElement).disabled) return false;
  if (el.getAttribute('aria-disabled') === 'true') return false;
  if (el.dataset.locked === 'true') return false;
  return true;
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
  const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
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

/** Gentle synthetic pointer sweep across FilePreview card so its 3D tilt catches the light. */
async function shimmerFilePreview(signal: AbortSignal): Promise<void> {
  const card = await waitForElement(
    () => {
      const el = document.querySelector<HTMLElement>('article.fp.rh-tilt');
      return isVisible(el) ? el : null;
    },
    2200,
    signal,
  );
  if (!card || signal.aborted) return;
  if (!(await sleep(1150, signal))) return;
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
    if (!(await sleep(340, signal))) return;
  }
  if (card.isConnected) {
    card.dispatchEvent(new PointerEvent('pointerleave', { bubbles: false }));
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

  // Preload BGM + VO assets when entering gate or playing
  useEffect(() => {
    if (state.phase === 'gate' || state.phase === 'playing') {
      void getAudio().preload([...TOUR_ALL_VO_URLS]);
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
    const playSfx = (kind?: 'click' | 'key' | 'shutter' | 'extract' | 'glitch' | 'resolve') => {
      if (!kind) return;
      if (kind === 'click') audio.sfxClick();
      else if (kind === 'key') audio.sfxKey();
      else if (kind === 'shutter') audio.sfxShutter();
      else if (kind === 'extract') audio.sfxExtract();
      else if (kind === 'glitch') audio.sfxGlitchAlarm();
      else if (kind === 'resolve') audio.sfxResolve();
    };

    try {
      switch (action.type) {
        case 'lockdown': {
          if (action.stage === 'probing') {
            const p = action.progress ?? 18;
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

        case 'navigate': {
          const search = action.search;
          playSfx(action.sfx);

          // Act 01 login screen -> mount RhineEntry with Mobius design (starts on RhineLogin)
          if (search.includes('preview=login')) {
            navigate(`${window.location.pathname}?preview=entry&design=mobius`);
            return;
          }

          // Act 02 -> enter 3D ArchiveField via live Mobius ACCESS STUDIO click if chooser is active!
          if (search.includes('preview=files')) {
            const edAccess = await waitForElement(
              () => {
                const btn = document.querySelector<HTMLElement>('.ceremony .ed-access');
                return isVisible(btn) ? btn : null;
              },
              600,
              signal,
            );
            if (edAccess && !signal.aborted) {
              pulseTourBeacon(edAccess, 'ARCHIVE FIELD');
              edAccess.click();
              return;
            }
            // Fallback (e.g. seeked directly to Act 02): jump cleanly to CURR module ArchiveField
            navigate(`${window.location.pathname}?preview=entry&design=mobius&return=curriculum&file=0`);
            return;
          }

          // Act 01 end / Act 02 start -> Mobius chooser: don't remount if already in chooser!
          if (search.includes('preview=entry') && !search.includes('return=')) {
            // In Act 10 dissolve/finale, land directly on unlocked ArchiveField behind the Finale card
            // so clicking "接管示例账号自由体验" immediately exposes all 7 workbenches without login!
            if (actIndex === 9) {
              navigate(`${window.location.pathname}?preview=entry&design=mobius&return=curriculum&file=0`);
              return;
            }
            const alreadyChooser = document.querySelector<HTMLElement>(
              'main.entry-comparison[data-stage="chooser"] .ceremony',
            );
            if (isVisible(alreadyChooser)) return;

            navigate(`${window.location.pathname}${search}`);

            // If we jumped directly to Act 02 and RhineLogin mounted, fast-unlock into Mobius chooser
            if (actIndex >= 1) {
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

          // Act 03 CURR: if EmblemTransit from Act 02 is already entering curriculum, let it finish!
          if (search.includes('studio=curriculum')) {
            const curParams = new URLSearchParams(window.location.search);
            const inTransit = document.documentElement.dataset.transit === 'hold';
            if (inTransit || (curParams.get('preview') === 'workbench' && curParams.get('studio') === 'curriculum')) {
              return;
            }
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
            isIdentity ? 900 : 2000,
            signal,
          );
          if (signal.aborted) return;

          if (!input || !(input instanceof HTMLInputElement)) {
            // Mock auth only shows the authorization key field; still pulse operator card on identity step
            if (isIdentity) {
              const card = document.querySelector<HTMLElement>('.rl-op, .rl-card');
              if (isVisible(card)) pulseTourBeacon(card, 'DEMO · VISITOR-01');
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
          // Ensure password is populated even if user scrubbed mid-act
          const keyEl = document.querySelector<HTMLInputElement>('[data-tour-login-pass], #rl-key');
          if (keyEl && !keyEl.value.trim()) {
            setNativeInputValue(keyEl, 'RHINE-DEMO-01');
            dispatchTourLogin({ key: 'RHINE-DEMO-01' });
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
                // DataStudio suggestion buttons trigger onMouseDown (preventDefault + send)
                suggBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
                suggBtn.click();
                return;
              }
            }
            // Fallback: toggle accent chart theme
            const variantBtn = document.querySelector<HTMLElement>('.dfc-variants button[data-v="accent"]');
            if (variantBtn && isVisible(variantBtn)) {
              pulseTourBeacon(variantBtn, action.beaconLabel ?? 'ACCENT VIEW');
              playSfx(action.sfx ?? 'click');
              variantBtn.click();
            }
            return;
          }

          const timeout = action.selector === '.fp-go' ? 3200 : 2400;
          const target = await waitForElement(
            () => {
              const all = Array.from(document.querySelectorAll<HTMLElement>(action.selector));
              for (const el of all) {
                if (!isVisible(el)) continue;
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

          // After clicking .fx-access in Act 02, sweep subtle 3D tilt across extracted FilePreview card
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
                const fallback = document.querySelector<HTMLElement>('.en-tabs [role="tab"][aria-selected="true"], .en-id');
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
            2400,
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
          const tab = await waitForElement(() => findTabByLabel(action.label), 2400, signal);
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
            2400,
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

      // Close settings modal if jumping out of Act 09
      const closeBtn = document.querySelector<HTMLElement>('.st-close, button[aria-label="关闭设置"]');
      if (closeBtn && isVisible(closeBtn)) closeBtn.click();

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

      // Smoothly advance probing percentage while Act 10 reticle is scanning
      const curState = getTourState();
      let probeUpdate: number | undefined;
      if (curState.lockdown === 'probing') {
        const target = Math.min(94, probeTargetRef.current + 6);
        if (probeDisplayRef.current < target) {
          probeDisplayRef.current = Math.min(target, probeDisplayRef.current + 0.35);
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

      // Clean finish: keep Finale card on screen and stop BGM gently
      if (t >= TOUR_TOTAL_SEC && !endedRef.current) {
        endedRef.current = true;
        audio.stop();
        patchTourState({
          elapsedSec: TOUR_TOTAL_SEC,
          subtitle: null,
          lockdown: 'finale',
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
