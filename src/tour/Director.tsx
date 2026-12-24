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
  type TourStudioId,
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
  TOUR_ENTRY_EVENT,
  TOUR_LOGIN_EVENT,
  type TourEntryEventDetail,
  type TourLoginEventDetail,
  useTourState,
} from './tourStore';

const VAULT_CATEGORY_ZH: Record<TourVaultCategory, string> = {
  character: '人物',
  scene: '场景',
  camera: '运镜',
  performance: '表演',
  motion: '动作',
};

const SHOWCASE_BENCH: Record<TourShowcaseKey, TourStudioId> = {
  rschProposal: 'research',
  rschAtpco: 'research',
  currFeatured: 'curriculum',
  crtvMuseum: 'creative',
  explDalian: 'exploration',
  engrTourism: 'engineering',
};

/** Exact circular column order of `entryWorkbenches.ts` (mod 7). */
const ARCHIVE_BENCH_ORDER: readonly TourStudioId[] = [
  'curriculum',
  'research',
  'engineering',
  'creative',
  'automation',
  'exploration',
  'data',
];

const ENGR_FACE_LABEL: Record<string, string> = {
  '01': '地图',
  '02': '拍板',
  '03': '落地',
  '04': '验收',
  '05': '仓库',
};

const RSCH_FACE_LABEL: Record<string, string> = {
  master: '定稿',
  swarm: '群研',
  vault: '证据库',
  lab: '自研',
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

function isInViewport(el: HTMLElement): boolean {
  const r = el.getBoundingClientRect();
  return r.bottom > 48 && r.top < window.innerHeight - 48 && r.right > 20 && r.left < window.innerWidth - 20;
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

function setNativeFieldValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prev = el.value;
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) {
    setter.call(el, value);
  } else {
    el.value = value;
  }
  const tracker = (el as unknown as { _valueTracker?: { setValue: (v: string) => void } })._valueTracker;
  if (tracker) {
    tracker.setValue(prev);
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function setNativeSelectValue(sel: HTMLSelectElement, value: string): void {
  const prev = sel.value;
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
  if (setter) {
    setter.call(sel, value);
  } else {
    sel.value = value;
  }
  const tracker = (sel as unknown as { _valueTracker?: { setValue: (v: string) => void } })._valueTracker;
  if (tracker) {
    tracker.setValue(prev);
  }
  sel.dispatchEvent(new Event('input', { bubbles: true }));
  sel.dispatchEvent(new Event('change', { bubbles: true }));
}

function setIframeInputValue(win: Window, el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prev = el.value;
  const w = win as unknown as {
    HTMLInputElement?: typeof HTMLInputElement;
    HTMLTextAreaElement?: typeof HTMLTextAreaElement;
    Event?: typeof Event;
  };
  const proto = el.tagName === 'TEXTAREA' ? w.HTMLTextAreaElement?.prototype : w.HTMLInputElement?.prototype;
  const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : undefined;
  if (setter) {
    setter.call(el, value);
  } else {
    el.value = value;
  }
  const tracker = (el as unknown as { _valueTracker?: { setValue: (v: string) => void } })._valueTracker;
  if (tracker) {
    tracker.setValue(prev);
  }
  const Evt = w.Event ?? Event;
  el.dispatchEvent(new Evt('input', { bubbles: true }));
  el.dispatchEvent(new Evt('change', { bubbles: true }));
}

function dispatchTourLogin(detail: TourLoginEventDetail): void {
  window.dispatchEvent(new CustomEvent<TourLoginEventDetail>(TOUR_LOGIN_EVENT, { detail }));
}

function dispatchTourEntry(detail: TourEntryEventDetail): void {
  window.dispatchEvent(new CustomEvent<TourEntryEventDetail>(TOUR_ENTRY_EVENT, { detail }));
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

function findTabByLabel(label: string, scope?: string): HTMLElement | null {
  if (scope) {
    const scopedRoot = document.querySelector(scope);
    if (scopedRoot) {
      const scopedTabs = Array.from(scopedRoot.querySelectorAll<HTMLElement>('[role="tab"], button'));
      for (const el of scopedTabs) {
        if (!isInteractive(el)) continue;
        if ((el.textContent ?? '').includes(label)) return el;
      }
    }
  }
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

/** Wait until EmblemTransit finishes (both full-screen hold and overlay teardown). */
async function waitTransitClear(maxMs: number, signal: AbortSignal, waitOverlayGone = false): Promise<void> {
  const start = performance.now();
  while (!signal.aborted) {
    const holding = document.documentElement.dataset.transit === 'hold';
    const activeOverlay = waitOverlayGone && (Boolean(document.documentElement.dataset.transit) || Boolean(document.querySelector('.et')));
    if (!holding && !activeOverlay) break;
    if (performance.now() - start >= maxMs) break;
    if (!(await sleep(70, signal))) return;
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
  if (!(await sleep(950, signal))) return;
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
    if (!(await sleep(280, signal))) return;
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

/**
 * Smoothly sweeps an `<input type="range">` through numeric waypoints over `totalMs`
 * on a single wall-clock deadline, throttled to `minIntervalMs` (~11Hz default) so
 * WebGL/Three.js scenes (e.g. EXPL WhiteModel shadow maps) stay buttery and never overrun.
 */
async function smoothSweepRange(
  slider: HTMLInputElement,
  waypoints: number[],
  totalMs: number,
  signal: AbortSignal,
  minIntervalMs = 85,
): Promise<void> {
  if (waypoints.length === 0 || signal.aborted || !slider.isConnected) return;
  const minVal = slider.min !== '' ? Number(slider.min) : -Infinity;
  const maxVal = slider.max !== '' ? Number(slider.max) : Infinity;
  const stepVal = slider.step && Number(slider.step) > 0 ? Number(slider.step) : 1;

  const snap = (v: number) => {
    const clamped = Math.max(minVal, Math.min(maxVal, v));
    const base = Number.isFinite(minVal) ? minVal : 0;
    const snapped = base + Math.round((clamped - base) / stepVal) * stepVal;
    return Math.max(minVal, Math.min(maxVal, Number(snapped.toFixed(4))));
  };

  const first = snap(waypoints[0]);
  let lastApplied = Number(slider.value);
  if (first !== lastApplied) {
    lastApplied = first;
    setNativeFieldValue(slider, String(first));
  }
  if (waypoints.length === 1) return;

  const segments = waypoints.length - 1;
  const dur = Math.max(300, totalMs);
  const throttle = Math.max(16, minIntervalMs);

  await new Promise<void>((resolve) => {
    const t0 = performance.now();
    let lastEmitAt = t0;
    let raf = 0;

    const onAbort = () => {
      cancelAnimationFrame(raf);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });

    const tick = (now: number) => {
      if (signal.aborted || !slider.isConnected) {
        signal.removeEventListener('abort', onAbort);
        resolve();
        return;
      }
      const globalP = Math.min(1, (now - t0) / dur);
      if (globalP >= 1 || now - lastEmitAt >= throttle) {
        const scaled = globalP * segments;
        const segIdx = Math.min(segments - 1, Math.floor(scaled));
        const localP = globalP >= 1 ? 1 : scaled - segIdx;
        const from = snap(waypoints[segIdx]);
        const to = snap(waypoints[segIdx + 1]);
        const cur = snap(from + (to - from) * easeInOutCubic(localP));
        if (cur !== lastApplied) {
          lastApplied = cur;
          setNativeFieldValue(slider, String(cur));
          lastEmitAt = now;
        }
      }
      if (globalP < 1) {
        raf = requestAnimationFrame(tick);
      } else {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }
    };
    raf = requestAnimationFrame(tick);
  });
}

/**
 * Non-destructive simulated human typing into an `<input>` or `<textarea>`.
 * NEVER submits paid LLM forms or mutates server state.
 */
async function performTypeInput(
  selector: string,
  text: string,
  opts: { durationMs?: number; beaconLabel?: string; clearAfterMs?: number },
  audio: TourAudioEngine,
  signal: AbortSignal,
): Promise<void> {
  // Auto-open EXPL dock if collapsed so `.exl-dock .ad-input textarea` mounts cleanly
  if (selector.includes('.exl-dock')) {
    const reopen = document.querySelector<HTMLElement>('.exl-dock-rail .exl-rail-open');
    if (reopen && isInteractive(reopen)) {
      reopen.click();
      if (!(await sleep(220, signal))) return;
    }
  }

  const field = await waitForElement(
    () => {
      const all = Array.from(document.querySelectorAll<HTMLElement>(selector));
      for (const el of all) {
        if ((el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) && isInteractive(el)) {
          return el;
        }
      }
      return null;
    },
    4200,
    signal,
  );
  if (!field || !(field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement) || signal.aborted) {
    return;
  }

  if (!isInViewport(field)) {
    field.scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (!(await sleep(160, signal))) return;
  }
  if (signal.aborted || !field.isConnected) return;

  const chars = Array.from(text);
  const totalMs = Math.max(450, opts.durationMs ?? 1800);
  const stepMs = Math.max(22, Math.floor(totalMs / Math.max(1, chars.length)));

  pulseTourBeacon(field, opts.beaconLabel ?? 'OPERATOR INPUT', totalMs + 800);
  field.focus({ preventScroll: true });
  setNativeFieldValue(field, '');

  let acc = '';
  for (let i = 0; i < chars.length; i++) {
    if (signal.aborted || !field.isConnected) return;
    acc += chars[i];
    setNativeFieldValue(field, acc);
    // Crisp realistic mechanical typing tick without spamming dense CJK bursts
    if (i % 2 === 0 || stepMs >= 55) {
      audio.sfxKey();
    }
    if (!(await sleep(stepMs, signal))) return;
  }

  if (opts.clearAfterMs !== undefined && opts.clearAfterMs >= 0) {
    if (await sleep(opts.clearAfterMs, signal)) {
      if (field.isConnected) setNativeFieldValue(field, '');
    }
  }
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
 * CRTV Shot 06 live operator choreography:
 * Optional brief 3D `▶ 预演`, then reset to 0s, open `精调参数`, smoothly sweep actor `朝向`
 * slider in the 3D stage + 16:9 PiP monitor, and cleanly restore the original heading.
 */
async function performOperateCharacter(
  opts: { durationMs: number; deltaDeg: number; previewFirstMs?: number; beaconLabel?: string },
  audio: TourAudioEngine,
  signal: AbortSignal,
): Promise<void> {
  // Optional brief 3D preview (`▶ 预演`) before resetting to 0s and live-tuning
  if (opts.previewFirstMs && opts.previewFirstMs > 0) {
    const playBtn = await waitForElement(
      () => {
        const btns = Array.from(document.querySelectorAll<HTMLElement>('.lv-bar button.rh-btn'));
        return btns.find((b) => isInteractive(b) && (b.textContent ?? '').trim() === '▶ 预演') ?? null;
      },
      1600,
      signal,
    );
    if (playBtn && !signal.aborted) {
      pulseTourBeacon(playBtn, '3D PREVIEW', Math.min(1400, opts.previewFirstMs));
      audio.sfxClick();
      playBtn.click();
      await sleep(opts.previewFirstMs, signal);
      // Pause playback cleanly if still running
      const pauseBtn = Array.from(document.querySelectorAll<HTMLElement>('.lv-bar button.rh-btn')).find(
        (b) => isInteractive(b) && (b.textContent ?? '').trim() === '暂停',
      );
      if (pauseBtn) pauseBtn.click();
      if (signal.aborted) return;
      await sleep(100, signal);
    }
  }

  ensureCreative3dEditorMode();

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

  // If preview scrubber is not at 0s, click "回到 0s 编辑" so sliders unlock
  const resetZeroBtn = document.querySelector<HTMLElement>('.lv-lockhint button');
  if (resetZeroBtn && isInteractive(resetZeroBtn)) {
    resetZeroBtn.click();
    if (!(await sleep(140, signal))) return;
  }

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
  if (!(await sleep(160, signal))) return;
  if (signal.aborted || !slider.isConnected) return;

  pulseTourBeacon(row, opts.beaconLabel ?? 'LIVE ACTOR POSE', Math.min(2800, opts.durationMs));
  audio.sfxClick();

  const minVal = Number(slider.min || '0');
  const maxVal = Number(slider.max || '359');
  const isAngle = maxVal >= 359 && minVal === 0;
  const originVal = Number(slider.value) || 0;
  const swing = Math.max(20, Math.abs(opts.deltaDeg));
  const dur = Math.max(1200, opts.durationMs);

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
        let offset = 0;
        if (p < 0.42) {
          offset = swing * easeInOutCubic(p / 0.42);
        } else if (p < 0.78) {
          const u = easeInOutCubic((p - 0.42) / 0.36);
          offset = swing + (-swing * 1.55) * u;
        } else {
          const u = easeInOutCubic((p - 0.78) / 0.22);
          offset = -swing * 0.55 * (1 - u);
        }
        const next = clampOrWrap(originVal + offset);
        if (next !== lastApplied) {
          lastApplied = next;
          setNativeFieldValue(slider, String(next));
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
      setNativeFieldValue(slider, String(originVal));
    }
    // Close inspector drawer cleanly after Shot 06 tune so Shot 08 mounts at full stage width (no WebGL resize stall during video switch!)
    const closeInspector = document.querySelector<HTMLElement>('button.cw-side-close[aria-label="收起精调参数"]');
    if (closeInspector && isInteractive(closeInspector)) {
      closeInspector.click();
    }
  }
}

let crtvStageVideoGen = 0;

/** CRTV Shot 08 stage mode switcher (`3d` / `preview-video` / `final-cut`) with live MP4 playback. */
async function performCrtvStageMode(
  action: Extract<TourCueAction, { type: 'crtv-stage-mode' }>,
  audio: TourAudioEngine,
  signal: AbortSignal,
): Promise<void> {
  const myGen = ++crtvStageVideoGen;
  const startedAt = performance.now();

  // Close inspector drawer only if still open (normally already closed after Shot 06 tune)
  if (action.mode !== '3d') {
    const closeInspector = document.querySelector<HTMLElement>('button.cw-side-close[aria-label="收起精调参数"]');
    if (closeInspector && isInteractive(closeInspector)) {
      closeInspector.click();
      if (!(await sleep(100, signal))) return;
    }
  }

  const labelMatch =
    action.mode === '3d' ? '3D' : action.mode === 'preview-video' ? '预演视频' : '已选成片';
  const modeBtn = await waitForElement(
    () => {
      const btns = Array.from(document.querySelectorAll<HTMLElement>('.lv-stage-modes button'));
      const byText = btns.find((b) => isInteractive(b) && (b.textContent ?? '').includes(labelMatch));
      if (byText) return byText;
      const idx = action.mode === '3d' ? 0 : action.mode === 'preview-video' ? 1 : 2;
      const byIdx = btns[idx];
      return byIdx && isInteractive(byIdx) ? byIdx : null;
    },
    4000,
    signal,
  );
  if (!modeBtn || signal.aborted || myGen !== crtvStageVideoGen) return;

  const prevVideo = document.querySelector<HTMLVideoElement>('.lv-vid-overlay video');
  const prevSrc = prevVideo ? (prevVideo.getAttribute('src') || prevVideo.currentSrc || '') : '';
  const alreadyPressed = modeBtn.getAttribute('aria-pressed') === 'true';
  if (prevVideo && !alreadyPressed) {
    try {
      prevVideo.pause();
    } catch {
      /* ignore */
    }
  }

  pulseTourBeacon(modeBtn, action.beaconLabel ?? labelMatch, 1400);
  audio.sfxShutter();
  modeBtn.click();

  if (action.mode === '3d') return;

  // Compare video `src` (not DOM element identity, since React may reuse the `<video>` element)
  const videoEl = await waitForElement(
    () => {
      if (modeBtn.getAttribute('aria-pressed') !== 'true') return null;
      const v = document.querySelector<HTMLVideoElement>('.lv-vid-overlay video');
      if (!v || !isVisible(v)) return null;
      const curSrc = v.getAttribute('src') || v.currentSrc || '';
      if (!curSrc) return null;
      if (!alreadyPressed && prevSrc && curSrc === prevSrc) return null;
      return v;
    },
    3500,
    signal,
  );
  if (!videoEl || !(videoEl instanceof HTMLVideoElement) || signal.aborted || myGen !== crtvStageVideoGen) return;

  if (action.duckGain !== undefined) {
    audio.setDuck(action.duckGain, 240);
  }

  try {
    if (videoEl.currentTime > 0.1) {
      videoEl.currentTime = 0;
    }
    videoEl.muted = Boolean(action.muted);
    videoEl.volume = action.muted ? 0 : 0.85;
    const playAttempt = videoEl.play().catch(async () => {
      if (signal.aborted || myGen !== crtvStageVideoGen) return;
      videoEl.muted = true;
      await videoEl.play().catch(() => {});
    });
    await Promise.race([playAttempt, sleep(2200, signal)]);
    if (signal.aborted || myGen !== crtvStageVideoGen) return;

    const overlay = videoEl.closest<HTMLElement>('.lv-vid-overlay') ?? videoEl;
    pulseTourBeacon(overlay, action.beaconLabel ?? labelMatch, 1600);
    // Keep wall-clock aligned to cue budget while guaranteeing real playback frames
    const elapsed = performance.now() - startedAt;
    const targetBudget = action.playMs ?? 4500;
    const remainingMs = Math.max(900, Math.min(targetBudget - 220, targetBudget - elapsed - 180));
    await sleep(remainingMs, signal);
  } finally {
    // Only pause if we still own the active stage video generation AND playback actually ran
    if (myGen === crtvStageVideoGen) {
      try {
        videoEl.pause();
      } catch {
        /* ignore */
      }
    }
  }
}

/** CURR `04 深度学习` live `朗读本页` (`#curr-vplay`) playback with smooth BGM ducking & clean stop. */
async function performCurrReadAloud(
  action: Extract<TourCueAction, { type: 'curr-read-aloud' }>,
  audio: TourAudioEngine,
  signal: AbortSignal,
): Promise<void> {
  const playBtn = await waitForElement(
    () => {
      const el = document.querySelector<HTMLElement>('#curr-vbar #curr-vplay');
      return el && isInteractive(el) ? el : null;
    },
    4200,
    signal,
  );
  if (!playBtn || signal.aborted) return;

  const duckGain = action.duckGain ?? 0.16;
  const durMs = action.durationMs ?? 3600;
  audio.setDuck(duckGain, 220);

  const bar = document.querySelector<HTMLElement>('#curr-vbar');
  const alreadyPlaying = bar?.dataset.on === '1' && bar?.dataset.paused !== '1';
  pulseTourBeacon(bar ?? playBtn, action.beaconLabel ?? '▶ 朗读本页 · LIVE TTS', durMs);

  try {
    if (!alreadyPlaying) {
      playBtn.click();
    }
    await sleep(durMs, signal);
  } finally {
    const curBar = document.querySelector<HTMLElement>('#curr-vbar');
    const curBtn = document.querySelector<HTMLElement>('#curr-vbar #curr-vplay');
    if (curBar?.dataset.on === '1' && curBar?.dataset.paused !== '1' && curBtn && isInteractive(curBtn)) {
      curBtn.click();
    }
    audio.setDuck(null, 280);
  }
}

/**
 * CURR `04 深度学习` Companion Tutor choreography (zero LLM wait):
 * Types prompt into `#curr-tutor-ta` (no submit) -> opens pre-staged Whiteboard, clicks `重放板书`,
 * then snaps via `⚡ 立即画完` so the full diagram displays cleanly -> opens Anatomy -> opens Game,
 * all finishing strictly within the ~10.8s wall-clock budget BEFORE `05 考场` opens at 50.6s.
 */
async function performCurrCompanionDemo(
  action: Extract<TourCueAction, { type: 'curr-companion-demo' }>,
  audio: TourAudioEngine,
  signal: AbortSignal,
): Promise<void> {
  const startedAt = performance.now();
  const HARD_BUDGET_MS = 10800; // Act 04: 38.6s -> 50.6s (12.0s window; finish >= 1.2s early!)
  const remaining = () => Math.max(0, HARD_BUDGET_MS - (performance.now() - startedAt));
  const closeActivePanel = () => {
    const closeBtn = document.querySelector<HTMLElement>('section.curr-wb-panel .curr-wb-close');
    if (closeBtn && isInteractive(closeBtn)) closeBtn.click();
  };

  try {
    // 1. Simulated human typing into Companion Tutor (NEVER submit)
    await performTypeInput(
      '#curr-tutor-ta',
      action.promptText,
      { durationMs: Math.min(1150, action.typeDurationMs ?? 1150), beaconLabel: '伴学助手 · COMPANION' },
      audio,
      signal,
    );
    if (signal.aborted) return;

    // 2. Pre-staged Whiteboard (`打开板书 ↗` -> `▶ 重放板书` live strokes -> `⚡ 立即画完` full diagram -> close)
    const wbBtn = await waitForElement(
      () => {
        const all = Array.from(document.querySelectorAll<HTMLElement>('#curr-tutor-body button.curr-wb-open'));
        const visible = all.filter((b) => isInteractive(b));
        return visible[visible.length - 1] ?? null;
      },
      2200,
      signal,
    );
    if (wbBtn && !signal.aborted && remaining() > 2600) {
      wbBtn.scrollIntoView({ behavior: 'smooth', block: 'center' });
      if (!(await sleep(100, signal))) return;
      pulseTourBeacon(wbBtn, 'WHITEBOARD', 800);
      audio.sfxExtract();
      wbBtn.click();

      const wbPanel = await waitForElement(
        () => {
          const el = document.querySelector<HTMLElement>('section.curr-wb-panel:not(.curr-an-panel):not(.curr-gm-panel)');
          return isVisible(el) ? el : null;
        },
        2200,
        signal,
      );
      if (wbPanel && !signal.aborted) {
        const wbHold = Math.min(2650, action.whiteboardHoldMs ?? 2650);
        const replayBtn = await waitForElement(
          () => findButtonByText('重放板书', 'section.curr-wb-panel'),
          1100,
          signal,
        );
        if (replayBtn && !signal.aborted) {
          pulseTourBeacon(replayBtn, '▶ 重放板书 · STROKES', 1100);
          audio.sfxClick();
          replayBtn.click();
          // Let live stroke animation draw for ~1.1s, then click `⚡ 立即画完` so viewer sees full completed diagram!
          if (!(await sleep(1100, signal))) return;
          const finishNowBtn = findButtonByText('立即画完', 'section.curr-wb-panel');
          if (finishNowBtn && isInteractive(finishNowBtn) && !signal.aborted) {
            pulseTourBeacon(wbPanel, 'WHITEBOARD · COMPLETE DIAGRAM', Math.max(1000, wbHold - 1100));
            audio.sfxClick();
            finishNowBtn.click();
          }
          if (!(await sleep(Math.max(1150, wbHold - 1100), signal))) return;
        } else {
          pulseTourBeacon(wbPanel, 'INTERACTIVE WHITEBOARD', wbHold);
          if (!(await sleep(wbHold, signal))) return;
        }
        closeActivePanel();
        if (!(await sleep(160, signal))) return;
      }
    }

    // 3. Pre-staged Interactive Anatomy Machine (`⚙ 原理机`)
    const anatBtn = await waitForElement(
      () => {
        const tray = document.querySelector<HTMLElement>('#curr-tutor-mounts button.curr-mt-anat-btn');
        if (tray && isInteractive(tray)) return tray;
        const inline = document.querySelector<HTMLElement>('#curr-tutor-body button.curr-an-open');
        return inline && isInteractive(inline) ? inline : null;
      },
      2000,
      signal,
    );
    if (anatBtn && !signal.aborted && remaining() > 2200) {
      pulseTourBeacon(anatBtn, '互动原理机 · ANATOMY', 800);
      audio.sfxExtract();
      anatBtn.click();
      if (!(await sleep(140, signal))) return;

      const pop = document.querySelector<HTMLElement>('#curr-mt-anat-pop');
      if (pop && !pop.hidden) {
        const firstItem = pop.querySelector<HTMLElement>('.curr-mt-anat-item');
        if (firstItem && isInteractive(firstItem)) firstItem.click();
      }

      const anPanel = await waitForElement(
        () => {
          const el = document.querySelector<HTMLElement>('section.curr-an-panel, section.curr-wb-panel');
          return isVisible(el) ? el : null;
        },
        1800,
        signal,
      );
      if (anPanel && !signal.aborted) {
        const hold = Math.min(2050, action.anatomyHoldMs ?? 2050, Math.max(900, remaining() - 2400));
        pulseTourBeacon(anPanel, '互动原理机 · LIVE MACHINE', hold);
        if (!(await sleep(hold, signal))) return;
        closeActivePanel();
        if (!(await sleep(160, signal))) return;
      }
    }

    // 4. Pre-staged Practice Game (`▶ 关卡`)
    const gameBtn = await waitForElement(
      () => {
        const el = document.querySelector<HTMLElement>('#curr-tutor-mounts button.curr-mt-game-btn');
        return el && isInteractive(el) ? el : null;
      },
      1800,
      signal,
    );
    if (gameBtn && !signal.aborted && remaining() > 900) {
      pulseTourBeacon(gameBtn, '练习游戏 · CUNEIFORM DRILL', 800);
      audio.sfxExtract();
      gameBtn.click();

      const gmPanel = await waitForElement(
        () => {
          const el = document.querySelector<HTMLElement>('section.curr-gm-panel, section.curr-wb-panel');
          return isVisible(el) ? el : null;
        },
        1800,
        signal,
      );
      if (gmPanel && !signal.aborted) {
        const hold = Math.min(2050, action.gameHoldMs ?? 2050, Math.max(850, remaining() - 200));
        pulseTourBeacon(gmPanel, '泥板转写解码工坊 · GAME', hold);
        if (!(await sleep(hold, signal))) return;
        closeActivePanel();
      }
    }
  } finally {
    const ta = document.querySelector<HTMLTextAreaElement>('#curr-tutor-ta');
    if (ta && ta.isConnected) setNativeFieldValue(ta, '');
    closeActivePanel();
  }
}

/** CURR `05 考场` (350ms paper seal tear) + Hermes `测写师` modal choreography. */
async function performCurrExamUnseal(
  action: Extract<TourCueAction, { type: 'curr-exam-unseal' }>,
  audio: TourAudioEngine,
  signal: AbortSignal,
): Promise<void> {
  // Defensive: close any lingering companion panel (WB / Anatomy / Game) before opening Exam Gate
  const lingeringClose = document.querySelector<HTMLElement>('section.curr-wb-panel .curr-wb-close');
  if (lingeringClose && isInteractive(lingeringClose)) {
    lingeringClose.click();
    if (!(await sleep(140, signal))) return;
  }

  try {
    // 1. Open `05 考场`
    const openExamBtn = await waitForElement(
      () => {
        const el = document.querySelector<HTMLElement>('#curr-open-exam');
        return el && isInteractive(el) ? el : null;
      },
      3000,
      signal,
    );
    if (openExamBtn && !signal.aborted) {
      pulseTourBeacon(openExamBtn, '05 EXAM GATE', 900);
      audio.sfxShutter();
      openExamBtn.click();

      // Wait for sealed packet button `#curr-packet-open` (or exam desk if already unsealed)
      const packetBtn = await waitForElement(
        () => {
          const el = document.querySelector<HTMLElement>('#curr-packet-open');
          return el && isInteractive(el) ? el : null;
        },
        2200,
        signal,
      );
      if (packetBtn && !signal.aborted) {
        pulseTourBeacon(packetBtn, '✂ 启封卷袋 · UNSEAL', 900);
        if (!(await sleep(360, signal))) return;
        if (signal.aborted) return;
        audio.sfxTear();
        packetBtn.click();
        if (!(await sleep(420, signal))) return;
      }

      const examRoom = document.querySelector<HTMLElement>('#curr-examroom');
      if (examRoom && isVisible(examRoom)) {
        const lamps = examRoom.querySelector<HTMLElement>('.curr-xt-lamps') ?? examRoom;
        pulseTourBeacon(lamps, '05 考场 · STRICT VERIFICATION', 1800);
      }
      if (!(await sleep(action.deskHoldMs ?? 2400, signal))) return;

      const closeExamBtn = document.querySelector<HTMLElement>('#curr-exam-close');
      if (closeExamBtn && isInteractive(closeExamBtn)) {
        audio.sfxClick();
        closeExamBtn.click();
        if (!(await sleep(260, signal))) return;
      }
    }

    // 2. Open Hermes `测写师` modal (`#curr-lp-badge`)
    const badgeBtn = await waitForElement(
      () => {
        const el = document.querySelector<HTMLElement>('#curr-lp-badge');
        return el && isInteractive(el) ? el : null;
      },
      2600,
      signal,
    );
    if (badgeBtn && !signal.aborted) {
      pulseTourBeacon(badgeBtn, 'HERMES · 持续学习测写师', 900);
      audio.sfxExtract();
      badgeBtn.click();

      const modal = await waitForElement(
        () => {
          const el = document.querySelector<HTMLElement>('#curr-lp-modal .curr-lpm');
          return isVisible(el) ? el : null;
        },
        2200,
        signal,
      );
      if (modal && !signal.aborted) {
        pulseTourBeacon(modal, 'HERMES LEARNER PROFILER', 2000);
        if (!(await sleep(action.profilerHoldMs ?? 2800, signal))) return;
        const closeModal = document.querySelector<HTMLElement>('#curr-lp-modal [data-lpm-close]');
        if (closeModal && isInteractive(closeModal)) {
          audio.sfxClick();
          closeModal.click();
        }
      }
    }
  } finally {
    if (signal.aborted) {
      const closeModal = document.querySelector<HTMLElement>('#curr-lp-modal [data-lpm-close]');
      if (closeModal && isInteractive(closeModal)) closeModal.click();
      const closeExam = document.querySelector<HTMLElement>('#curr-exam-close');
      if (closeExam && isInteractive(closeExam)) closeExam.click();
    }
  }
}

/** EXPL `02 机位` Stop 0 real 3D `WhiteModel`: throttled sun bright<->dark sweep + Camera POV + yaw & pitch sweeps. */
async function performExplWhiteboxDemo(
  action: Extract<TourCueAction, { type: 'expl-whitebox-demo' }>,
  audio: TourAudioEngine,
  signal: AbortSignal,
): Promise<void> {
  const demoStart = performance.now();
  const HARD_BUDGET_MS = 11200; // Act 06: 13.8s -> 26.6s (12.8s window; finish >= 1.6s before 03 现场)
  const remaining = () => Math.max(0, HARD_BUDGET_MS - (performance.now() - demoStart));

  // If `02 机位` is showing the spot card picker instead of Stop 0 detail, click Stop 0 card first
  const spotCard0 = document.querySelector<HTMLElement>('[data-tour-action="expl-spot-card-0"]');
  if (spotCard0 && isInteractive(spotCard0)) {
    spotCard0.click();
    if (!(await sleep(220, signal))) return;
  }

  // Click `打开白模` if whitebox isn't open yet
  if (!document.querySelector('.exw-stage canvas')) {
    const openBtn = await waitForElement(
      () => {
        const tagged = document.querySelector<HTMLElement>('[data-tour-action="expl-open-whitebox"]');
        if (tagged && isInteractive(tagged)) return tagged;
        return findButtonByText('打开白模', '.exl-detail');
      },
      3800,
      signal,
    );
    if (openBtn && !signal.aborted) {
      openBtn.scrollIntoView({ behavior: 'smooth', block: 'center' });
      if (!(await sleep(140, signal))) return;
      pulseTourBeacon(openBtn, 'OPEN 3D WHITEBOX', 900);
      audio.sfxExtract();
      openBtn.click();
    }
  }

  // Wait for Three.js whitebox canvas to render
  const stageCanvas = await waitForElement(
    () => {
      const c = document.querySelector<HTMLElement>('.exw-stage canvas');
      return c && isVisible(c) ? c : null;
    },
    6500,
    signal,
  );
  if (!stageCanvas || signal.aborted) return;

  const exwRoot = stageCanvas.closest<HTMLElement>('.exw') ?? stageCanvas;
  exwRoot.scrollIntoView({ behavior: 'smooth', block: 'center' });
  if (!(await sleep(260, signal))) return;
  if (signal.aborted) return;

  // 1. Sunlight time scrubber sweep (throttled to ~10.5Hz so Three.js 2048px shadows stay crisp & on schedule!)
  const timeSlider = document.querySelector<HTMLInputElement>('input.exw-time[aria-label="时间"]');
  if (timeSlider && isVisible(timeSlider) && action.timeWaypoints.length > 0) {
    const timeMs = Math.min(3200, action.timeSweepMs ?? 3200, Math.max(1600, remaining() - 4600));
    pulseTourBeacon(timeSlider, action.beaconLabel ?? 'SUNLIGHT · BRIGHT ↔ DUSK', timeMs);
    audio.sfxOrbitWhoosh(1.2);
    await smoothSweepRange(timeSlider, action.timeWaypoints, timeMs, signal, 95);
    if (signal.aborted) return;
  }

  // 2. Switch to Camera POV (`机位视角`)
  const camBtn = await waitForElement(
    () => {
      const btns = Array.from(document.querySelectorAll<HTMLElement>('.exw-tools .ex-seg button'));
      const byText = btns.find((b) => isInteractive(b) && (b.textContent ?? '').includes('机位视角'));
      if (byText) return byText;
      return btns[1] && isInteractive(btns[1]) ? btns[1] : null;
    },
    1800,
    signal,
  );
  if (camBtn && !signal.aborted) {
    pulseTourBeacon(camBtn, '机位视角 · CAMERA POV', 900);
    audio.sfxShutter();
    camBtn.click();
    if (!(await sleep(240, signal))) return;
  }

  // 3. Smoothly sweep Yaw (`转向`) and Pitch (`俯仰`) sliders in Camera POV (~11Hz throttled)
  const totalCamMs = Math.min(3900, action.cameraSweepMs ?? 3900, Math.max(1800, remaining()));
  const yawMs = Math.round(totalCamMs * 0.56);
  const pitchMs = Math.max(850, totalCamMs - yawMs);

  const yawSlider = await waitForElement(
    () => {
      const el = document.querySelector<HTMLInputElement>('.exw-tools input[type="range"][aria-label="转向"]');
      return el && isVisible(el) ? el : null;
    },
    1800,
    signal,
  );
  if (yawSlider && yawSlider instanceof HTMLInputElement && !signal.aborted) {
    pulseTourBeacon(yawSlider.closest('label') ?? yawSlider, '转向 · CAMERA YAW', yawMs);
    audio.sfxOrbitWhoosh(1.0);
    await smoothSweepRange(yawSlider, [action.yawFrom ?? 15, action.yawTo ?? 135], yawMs, signal, 85);
    if (signal.aborted) return;
  }

  const pitchSlider = document.querySelector<HTMLInputElement>('.exw-tools input[type="range"][aria-label="俯仰"]');
  if (pitchSlider && isVisible(pitchSlider) && !signal.aborted) {
    const pts = action.pitchWaypoints?.length ? action.pitchWaypoints : [0, 14, 6];
    pulseTourBeacon(pitchSlider.closest('label') ?? pitchSlider, '俯仰 · CAMERA PITCH', pitchMs);
    await smoothSweepRange(pitchSlider, pts, pitchMs, signal, 85);
  }
}

/** ENGR `01 地图` (`01 ARCHIFY 架构图`): left-to-right hover sweep across 4 layers + drawer peek. */
async function performEngrArchSweep(
  action: Extract<TourCueAction, { type: 'engr-arch-sweep' }>,
  audio: TourAudioEngine,
  signal: AbortSignal,
): Promise<void> {
  // Ensure `01 ARCHIFY 架构图` sub-tab is active
  const archTab = findTabByLabel('ARCHIFY', '.enlive-subtabs');
  if (archTab && archTab.getAttribute('aria-selected') !== 'true') {
    archTab.click();
    if (!(await sleep(220, signal))) return;
  }

  const colsContainer = await waitForElement(
    () => {
      const el = document.querySelector<HTMLElement>('.rh-arch-cols');
      return el && isVisible(el) && el.querySelectorAll('.rh-arch-node').length > 0 ? el : null;
    },
    5500,
    signal,
  );
  if (!colsContainer || signal.aborted) return;

  const cols = Array.from(colsContainer.querySelectorAll<HTMLElement>('section.rh-arch-col'));
  const picks: Array<{ node: HTMLElement; label: string; deg: number }> = [];
  for (const col of cols) {
    const nodes = Array.from(col.querySelectorAll<HTMLElement>('button.rh-arch-node')).filter(isInteractive);
    if (!nodes.length) continue;
    const colCode = (col.querySelector('.rh-arch-col-plate-top span')?.textContent ?? '').trim() || 'LAYER';
    let best = nodes[0];
    let bestDeg = -1;
    for (const n of nodes) {
      const degTxt = n.querySelector('.rh-arch-node-deg')?.textContent ?? '';
      const nums = degTxt.match(/\d+/g)?.map(Number) ?? [];
      const sum = nums.reduce((a, b) => a + b, 0);
      if (sum > bestDeg) {
        bestDeg = sum;
        best = n;
      }
    }
    const slug = (best.querySelector('.rh-arch-node-slug')?.textContent ?? '').trim();
    picks.push({ node: best, label: `${colCode} · ${slug}`, deg: bestDeg });
  }
  if (!picks.length) return;

  const drawerMs = action.inspectNodeDrawerMs ?? 1400;
  const sweepBudgetMs = Math.max(1800, (action.durationMs ?? 5200) - drawerMs);
  const stepMs = Math.max(550, Math.floor(sweepBudgetMs / picks.length));
  let hoveredNode: HTMLElement | null = null;

  const triggerHover = (el: HTMLElement, enter: boolean) => {
    el.dispatchEvent(new MouseEvent(enter ? 'mouseover' : 'mouseout', { bubbles: true, cancelable: true }));
    el.dispatchEvent(new MouseEvent(enter ? 'mouseenter' : 'mouseleave', { bubbles: false, cancelable: false }));
  };

  try {
    for (const item of picks) {
      if (signal.aborted || !item.node.isConnected) return;
      if (hoveredNode && hoveredNode.isConnected) {
        triggerHover(hoveredNode, false);
      }
      if (!isInViewport(item.node)) {
        item.node.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' });
      }
      hoveredNode = item.node;
      triggerHover(item.node, true);
      pulseTourBeacon(item.node, item.label, stepMs);
      audio.sfxClick();
      if (!(await sleep(stepMs, signal))) return;
    }

    if (hoveredNode && hoveredNode.isConnected) {
      triggerHover(hoveredNode, false);
      hoveredNode = null;
    }

    // Briefly click the highest-degree hub node to open `aside.rh-arch-drawer`
    if (drawerMs > 0 && !signal.aborted) {
      const hub = [...picks].sort((a, b) => b.deg - a.deg)[0];
      if (hub && hub.node.isConnected) {
        audio.sfxExtract();
        hub.node.click();
        const drawer = await waitForElement(
          () => {
            const el = document.querySelector<HTMLElement>('aside.rh-arch-drawer');
            return isVisible(el) ? el : null;
          },
          1600,
          signal,
        );
        if (drawer && !signal.aborted) {
          pulseTourBeacon(drawer, action.beaconLabel ?? 'SPECIMEN CALL-CHAIN', Math.min(drawerMs, 1600));
          await sleep(drawerMs, signal);
          const closeDrawer = drawer.querySelector<HTMLElement>('button[aria-label="收起详情"]');
          if (closeDrawer && isInteractive(closeDrawer)) {
            audio.sfxClick();
            closeDrawer.click();
          }
        }
      }
    }
  } finally {
    if (hoveredNode && hoveredNode.isConnected) {
      triggerHover(hoveredNode, false);
    }
  }
}

/** ENGR `01 地图` -> `02 架构讲解视频`: plays real MP4 explainer with smooth BGM ducking. */
async function performEngrPlayVideo(
  action: Extract<TourCueAction, { type: 'engr-play-video' }>,
  audio: TourAudioEngine,
  signal: AbortSignal,
): Promise<void> {
  const vidTab = await waitForElement(() => findTabByLabel('架构讲解视频', '.enlive-subtabs'), 3500, signal);
  if (!vidTab || signal.aborted) return;
  if (vidTab.getAttribute('aria-selected') !== 'true') {
    pulseTourBeacon(vidTab, action.beaconLabel ?? '02 架构讲解视频', 900);
    audio.sfxShutter();
    vidTab.click();
  }

  const videoEl = await waitForElement(
    () => {
      const v = document.querySelector<HTMLVideoElement>('video.enlive-video-el');
      return v && isVisible(v) ? v : null;
    },
    4500,
    signal,
  );
  if (!videoEl || !(videoEl instanceof HTMLVideoElement) || signal.aborted) return;

  audio.setDuck(action.duckGain ?? 0.18, 220);
  try {
    if (videoEl.currentTime > 0.1) {
      videoEl.currentTime = 0;
    }
    videoEl.muted = false;
    videoEl.volume = 0.88;
    await videoEl.play().catch(async () => {
      videoEl.muted = true;
      await videoEl.play().catch(() => {});
    });
    const frame = videoEl.closest<HTMLElement>('.enlive-video-frame') ?? videoEl;
    pulseTourBeacon(frame, action.beaconLabel ?? '02 架构讲解视频 · LIVE MP4', 1600);
    await sleep(action.playMs ?? 3400, signal);
  } finally {
    try {
      videoEl.pause();
    } catch {
      /* ignore */
    }
    audio.setDuck(null, 280);
  }
}

/**
 * ENGR `02 拍板` + `DSH 主控`:
 * Non-destructively opens composer, types bug description & previews `chg-013-mxsqqe83.png`
 * locally via native `FileReader` (ZERO `POST /changes`), then selects real `CHG-013` to show
 * its attached screenshot, 3-column brief, and right-side 25-turn `DSH 主控` transcript.
 */
async function performEngrPlanDemo(
  action: Extract<TourCueAction, { type: 'engr-plan-demo' }>,
  audio: TourAudioEngine,
  signal: AbortSignal,
): Promise<void> {
  const ids = await loadShowcaseIds();
  if (signal.aborted) return;
  const targetChangeId = ids?.engrChangeId || action.changeId || 'CHG-013';

  // 1. Open `+ 新需求` composer if not already showing textarea
  if (!document.querySelector('textarea.enlive-textarea')) {
    const newBtn = await waitForElement(() => findButtonByText('+ 新需求', '.enlive-bar'), 3200, signal);
    if (newBtn && !signal.aborted) {
      pulseTourBeacon(newBtn, '+ 新需求 COMPOSER', 800);
      audio.sfxClick();
      newBtn.click();
      if (!(await sleep(220, signal))) return;
    }
  }

  // 2. Non-destructive simulated typing into composer (NEVER submit)
  const composeMs = action.composeMs ?? 3600;
  const typeMs = Math.max(1200, Math.round(composeMs * 0.52));
  await performTypeInput(
    'textarea.enlive-textarea',
    action.draftText,
    { durationMs: typeMs, beaconLabel: '02 拍板 · BUG REPORT' },
    audio,
    signal,
  );
  if (signal.aborted) return;

  // 3. Visually attach local screenshot preview into EngrPlanFace file input (pure client-side FileReader; NO POST)
  if (action.previewAssetUrl) {
    try {
      const res = await fetch(action.previewAssetUrl, { cache: 'force-cache' });
      if (res.ok && !signal.aborted) {
        const blob = await res.blob();
        const fileInput = document.querySelector<HTMLInputElement>('input[type="file"][accept="image/*"]');
        if (fileInput && typeof DataTransfer !== 'undefined') {
          const fileName = action.previewAssetUrl.split('/').pop() || 'screenshot.png';
          const file = new File([blob], fileName, { type: blob.type || 'image/png' });
          const dt = new DataTransfer();
          dt.items.add(file);
          fileInput.files = dt.files;
          fileInput.dispatchEvent(new Event('change', { bubbles: true }));
          audio.sfxExtract();
          const thumb = await waitForElement(
            () => {
              const img = document.querySelector<HTMLElement>('.enlive-scroll img');
              return img && isVisible(img) ? img : null;
            },
            1500,
            signal,
          );
          if (thumb && !signal.aborted) {
            pulseTourBeacon(thumb, 'SCREENSHOT ATTACHED · READ_IMAGE', 1500);
          }
          if (!(await sleep(Math.max(900, composeMs - typeMs), signal))) return;
        }
      }
    } catch {
      /* continue cleanly to real CHG-013 */
    }
  }

  // 4. Switch selector to real `CHG-013` revealing real screenshot, 3-col brief, and right-side `DSH 主控`
  const selectEl = await waitForElement(
    () => {
      const sel = document.querySelector<HTMLSelectElement>('.enlive-bar select.en-live-tool-select');
      return sel && isVisible(sel) ? sel : null;
    },
    2600,
    signal,
  );
  if (selectEl && selectEl instanceof HTMLSelectElement && !signal.aborted) {
    const hasOpt = Array.from(selectEl.options).some((o) => o.value === targetChangeId);
    const chosen = hasOpt
      ? targetChangeId
      : Array.from(selectEl.options).find((o) => o.value && o.value !== '__new__')?.value;
    if (chosen) {
      pulseTourBeacon(selectEl, `SELECT ${chosen}`, 900);
      audio.sfxShutter();
      setNativeSelectValue(selectEl, chosen);
      if (!(await sleep(420, signal))) return;
    }
  }

  // Spotlight real CHG-013 card + right-side DSH Master transcript
  const inspectMs = action.inspectChangeMs ?? 4200;
  const halfMs = Math.max(1200, Math.floor(inspectMs / 2));

  const chgPanel = document.querySelector<HTMLElement>('.enlive-scroll .rh-panel');
  if (chgPanel && isVisible(chgPanel) && !signal.aborted) {
    pulseTourBeacon(chgPanel, `${targetChangeId} · REAL SPEC & SCREENSHOT`, halfMs);
    if (!(await sleep(halfMs, signal))) return;
  }

  const dshDock = document.querySelector<HTMLElement>('.enlive-dock-col, aside.ad');
  if (dshDock && isVisible(dshDock) && !signal.aborted) {
    pulseTourBeacon(dshDock, action.beaconLabel ?? 'DSH 主控 · 25-TURN TRANSCRIPT', halfMs);
    await sleep(halfMs, signal);
  }
}

/**
 * ENGR `04 验收` live visible automated browser test:
 * 1. Ensures target surface (`admin`) & waits for live same-origin `/t/eng2_d2fecb68/admin/` iframe.
 * 2. Expands staged natural-language card (`TC-TOUR-01` / `engrVerifyCardId`).
 * 3. If iframe is on `#/pages/login/index`, invokes existing loopback endpoint
 *    `POST /engr-api/projects/eng2_d2fecb68/verify/auto-login-credentials` (zero secrets in code,
 *    zero logging!) and visually signs into the live admin console.
 * 4. Clicks `↻ 回放` (`replayTraceOnIframe`) so `#rh-takeover-layer` visibly runs spotlight, cursor,
 *    click ripples, HUD thought readout, real `/engr-api/live-traffic`, and seals green `通过` badge!
 */
async function performEngrVerifyRun(
  action: Extract<TourCueAction, { type: 'engr-verify-run' }>,
  audio: TourAudioEngine,
  signal: AbortSignal,
): Promise<void> {
  const ids = await loadShowcaseIds();
  if (signal.aborted) return;
  const projectId = ids?.engrProjectId || 'eng2_d2fecb68';
  const targetCardId = action.cardId || ids?.engrVerifyCardId || 'TC-TOUR-01';

  // Close test-env init modal if unexpectedly open
  const modalClose = document.querySelector<HTMLElement>('.enlive-modal-backdrop .enlive-modal-head button');
  if (modalClose && isInteractive(modalClose)) {
    modalClose.click();
    if (!(await sleep(160, signal))) return;
  }

  // Ensure requested surface (`admin`) is selected in chrome dropdown
  const surfaceSel = document.querySelector<HTMLSelectElement>('.enlive-verify-chrome select');
  if (surfaceSel && isVisible(surfaceSel) && action.surfaceId && surfaceSel.value !== action.surfaceId) {
    if (Array.from(surfaceSel.options).some((o) => o.value === action.surfaceId)) {
      setNativeSelectValue(surfaceSel, action.surfaceId);
      if (!(await sleep(500, signal))) return;
    }
  }

  // Wait for live iframe element & loaded same-origin document
  const iframe = await waitForElement(
    () => {
      const el = document.querySelector<HTMLIFrameElement>('iframe.enlive-verify-iframe');
      return el && isVisible(el) ? el : null;
    },
    5500,
    signal,
  );
  if (!iframe || !(iframe instanceof HTMLIFrameElement) || signal.aborted) return;

  const waitIframeReady = async (maxMs: number): Promise<{ doc: Document; win: Window } | null> => {
    const deadline = performance.now() + maxMs;
    while (!signal.aborted && performance.now() < deadline) {
      try {
        const doc = iframe.contentDocument;
        const win = iframe.contentWindow;
        if (doc && win && doc.readyState === 'complete' && doc.body && (doc.body.innerText || '').trim().length > 2) {
          return { doc, win };
        }
      } catch {
        /* ignore while loading */
      }
      if (!(await sleep(160, signal))) return null;
    }
    try {
      if (iframe.contentDocument && iframe.contentWindow) {
        return { doc: iframe.contentDocument, win: iframe.contentWindow };
      }
    } catch {
      /* ignore */
    }
    return null;
  };

  // Find & expand the staged natural-language card on the right while iframe settles
  const findTargetCard = (): HTMLElement | null => {
    const cards = Array.from(document.querySelectorAll<HTMLElement>('.enlive-verify-side article.enlive-card'));
    const byId = cards.find((c) => isVisible(c) && (c.textContent ?? '').includes(targetCardId));
    if (byId) return byId;
    const withReplay = cards.find(
      (c) => isVisible(c) && Array.from(c.querySelectorAll('button')).some((b) => (b.textContent ?? '').includes('回放')),
    );
    return withReplay ?? cards.find(isVisible) ?? null;
  };

  const cardEl = await waitForElement(findTargetCard, 4200, signal);
  if (cardEl && !signal.aborted) {
    cardEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (cardEl.dataset.active !== 'true') {
      cardEl.click();
    }
    pulseTourBeacon(cardEl, `${targetCardId} · NL TEST CARD`, 1600);
    audio.sfxClick();
  }

  const ready = await waitIframeReady(6000);
  if (signal.aborted) return;

  // Live Admin Auto-Login using existing loopback endpoint (zero hardcoded secrets, zero console output)
  if (action.autoLogin !== false && ready) {
    try {
      const { doc, win } = ready;
      const isVisibleInIframe = (el: Element | null): el is HTMLElement => {
        if (!el || el.nodeType !== 1) return false;
        const r = el.getBoundingClientRect();
        if (r.width <= 4 || r.height <= 4) return false;
        const cs = win.getComputedStyle(el);
        return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0.05;
      };
      const pwdInput = Array.from(doc.querySelectorAll('input[type="password"]')).find(isVisibleInIframe) as
        | HTMLInputElement
        | undefined;
      const onLoginHash = /login|signin/i.test(win.location?.hash || '');

      if (pwdInput || onLoginHash) {
        const credRes = await fetch(
          `/engr-api/projects/${encodeURIComponent(projectId)}/verify/auto-login-credentials`,
          {
            method: 'POST',
            cache: 'no-store',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          },
        );
        if (credRes.ok && !signal.aborted) {
          const cred = (await credRes.json()) as {
            available?: boolean;
            username?: string;
            password?: string;
          };
          if (cred?.available && cred.username && cred.password) {
            const curDoc = iframe.contentDocument ?? doc;
            const curWin = iframe.contentWindow ?? win;
            const curPwd = Array.from(curDoc.querySelectorAll('input[type="password"]')).find(isVisibleInIframe) as
              | HTMLInputElement
              | undefined;
            const curUser = Array.from(
              curDoc.querySelectorAll('input[type="text"], input[type="email"], input[type="tel"], input:not([type])'),
            ).find((el) => el !== curPwd && isVisibleInIframe(el)) as HTMLInputElement | undefined;

            if (curPwd) {
              pulseTourBeacon(iframe, 'AUTO-LOGIN · LIVE ADMIN', 1600);
              if (curUser) {
                curUser.focus();
                // Visually type username cleanly (masked password filled silently)
                const uChars = Array.from(cred.username);
                const uStep = Math.max(25, Math.floor(420 / Math.max(1, uChars.length)));
                let acc = '';
                for (const ch of uChars) {
                  if (signal.aborted) return;
                  acc += ch;
                  setIframeInputValue(curWin, curUser, acc);
                  audio.sfxKey();
                  if (!(await sleep(uStep, signal))) return;
                }
              }
              curPwd.focus();
              setIframeInputValue(curWin, curPwd, cred.password);
              if (!(await sleep(160, signal))) return;

              const submitBtn = Array.from(
                curDoc.querySelectorAll<HTMLElement>('button[type="submit"], button, uni-button, [role="button"], .uni-button'),
              ).find((el) => isVisibleInIframe(el) && /登录|登入|Sign\s*in|Log\s*in|提交|进入/i.test(el.textContent || ''));

              audio.sfxClick();
              if (submitBtn) {
                submitBtn.click();
              } else {
                const Evt = (curWin as unknown as { KeyboardEvent?: typeof KeyboardEvent }).KeyboardEvent ?? KeyboardEvent;
                curPwd.dispatchEvent(new Evt('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
              }

              // Wait up to 4.5s for live admin dashboard to mount post-login
              const loginDeadline = performance.now() + 4500;
              while (!signal.aborted && performance.now() < loginDeadline) {
                if (!(await sleep(220, signal))) return;
                try {
                  const d2 = iframe.contentDocument;
                  const w2 = iframe.contentWindow;
                  const stillLogin =
                    /login|signin/i.test(w2?.location?.hash || '') ||
                    Array.from(d2?.querySelectorAll('input[type="password"]') ?? []).some(isVisibleInIframe);
                  if (!stillLogin && (d2?.body?.innerText || '').trim().length > 20) {
                    break;
                  }
                } catch {
                  /* ignore during route transition */
                }
              }
              await sleep(260, signal);
            }
          }
        }
      }
    } catch {
      /* continue cleanly to trace replay */
    }
  }

  if (signal.aborted) return;

  // Trigger `↻ 回放` on the active test card so `replayTraceOnIframe` visibly executes with `#rh-takeover-layer`
  const activeCard = findTargetCard();
  const replayBtn = activeCard
    ? Array.from(activeCard.querySelectorAll<HTMLElement>('button')).find(
        (b) => isInteractive(b) && (b.textContent ?? '').includes('回放'),
      ) ?? null
    : null;

  if (!replayBtn) return;

  try {
    pulseTourBeacon(replayBtn, action.beaconLabel ?? `${targetCardId} · LIVE REPLAY`, 1400);
    audio.sfxExtract();
    replayBtn.click();

    // Wait while replay executes visibly inside iframe (watch `.enlive-dock-banner` appear and clear)
    const maxWaitMs = action.runDurationMs ?? 11500;
    const started = performance.now();
    let sawBanner = false;
    while (!signal.aborted && performance.now() - started < maxWaitMs) {
      const banner = document.querySelector<HTMLElement>('.enlive-dock-banner');
      if (banner && isVisible(banner)) {
        sawBanner = true;
      } else if (sawBanner && performance.now() - started > 2200) {
        break;
      }
      if (!(await sleep(220, signal))) return;
    }

    if (!signal.aborted) {
      const refreshedCard = findTargetCard();
      const passBadge = refreshedCard?.querySelector<HTMLElement>('.enlive-badge.is-ok') ?? refreshedCard;
      if (passBadge && isVisible(passBadge)) {
        pulseTourBeacon(passBadge, `${targetCardId} · PASSED ✓`, 2200);
        audio.sfxResolve();
      }
    }
  } finally {
    if (signal.aborted) {
      const stopBtn = document.querySelector<HTMLElement>('.enlive-dock-banner button');
      if (stopBtn && isInteractive(stopBtn)) stopBtn.click();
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
      else if (kind === 'transit') audio.sfxTransit();
      else if (kind === 'tear') audio.sfxTear();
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

        case 'audio-duck': {
          audio.setDuck(action.gain, action.fadeMs ?? 260);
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

        case 'archive-transit': {
          const myNavSeq = ++navSeqRef.current;

          // Ensure any prior EmblemTransit finishes completely before returning to EntryComparison
          await waitTransitClear(3000, signal, true);
          if (signal.aborted || myNavSeq !== navSeqRef.current) return;

          if (isTourLiveShowcase() && liveBackend) {
            await ensureShowcaseSession();
            if (signal.aborted || myNavSeq !== navSeqRef.current) return;
            const ids = await loadShowcaseIds();
            if (signal.aborted || myNavSeq !== navSeqRef.current) return;

            const toDossierId = resolveShowcaseDossierId(ids, action.toKey);
            const fromDossierId = action.fromKey
              ? resolveShowcaseDossierId(ids, action.fromKey)
              : new URLSearchParams(window.location.search).get('dossier');

            // Pre-stage target studio state BEFORE entering
            if (action.toKey === 'engrTourism' && toDossierId && ids?.engrProjectId) {
              bindEngineeringDossierProject(toDossierId, ids.engrProjectId);
            }
            if (action.toKey === 'crtvMuseum') {
              try {
                localStorage.setItem('creative-shell:face', action.toFace || 'world');
              } catch {
                /* ignore storage restrictions */
              }
            }

            const extraParams: Record<string, string> | undefined =
              action.toStudio === 'research' && action.toFace && ['master', 'swarm', 'vault', 'lab'].includes(action.toFace)
                ? { mode: action.toFace }
                : undefined;

            const directFallbackNavigate = () => {
              const fallbackQ = new URLSearchParams({
                preview: 'workbench',
                studio: action.toStudio,
                file: '0',
                from: 'entry',
                design: 'mobius',
              });
              if (toDossierId) fallbackQ.set('dossier', toDossierId);
              if (extraParams) {
                for (const [k, v] of Object.entries(extraParams)) fallbackQ.set(k, v);
              }
              navigate(`${window.location.pathname}?${fallbackQ.toString()}`);
            };

            const ensureEngrFace = async () => {
              if (action.toStudio !== 'engineering' || !action.toFace) return;
              const faceLabel = ENGR_FACE_LABEL[action.toFace];
              if (!faceLabel) return;
              const tab = await waitForElement(
                () => {
                  const tabs = Array.from(
                    document.querySelectorAll<HTMLElement>('[data-bench="ENGR"] .en-tabs [role="tab"]'),
                  );
                  return tabs.find((el) => isInteractive(el) && (el.textContent ?? '').includes(faceLabel)) ?? null;
                },
                4200,
                signal,
              );
              if (tab && !signal.aborted && myNavSeq === navSeqRef.current && tab.getAttribute('aria-selected') !== 'true') {
                tab.click();
              }
            };

            // 1. Return directly into 3D ArchiveField (`stage="module"`) on `fromStudio` (zero loading flash!)
            audio.sfxShutter();
            const q = new URLSearchParams({
              preview: 'entry',
              design: 'mobius',
              return: action.fromStudio,
              tourTransit: '1',
            });
            if (fromDossierId) q.set('dossier', fromDossierId);
            navigate(`${window.location.pathname}?${q.toString()}`);

            // Allow generous mount time under heavy WebGL/Three.js scene teardown, with clean direct fallback
            const entryMain = await waitForElement(
              () => {
                const el = document.querySelector<HTMLElement>('main.entry-comparison[data-stage="module"]');
                return el && isVisible(el) ? el : null;
              },
              6000,
              signal,
            );
            if (signal.aborted || myNavSeq !== navSeqRef.current) return;
            if (!entryMain) {
              directFallbackNavigate();
              void ensureEngrFace();
              return;
            }

            // Wait briefly if module cache wasn't warm yet (e.g. direct act jump without visiting Act 02)
            const loadDeadline = performance.now() + 1800;
            while (
              !signal.aborted &&
              myNavSeq === navSeqRef.current &&
              entryMain.dataset.slotsLoading === 'true' &&
              performance.now() < loadDeadline
            ) {
              if (!(await sleep(50, signal))) return;
            }
            if (signal.aborted || myNavSeq !== navSeqRef.current) return;

            if (!(await sleep(140, signal))) return;
            if (signal.aborted || myNavSeq !== navSeqRef.current) return;

            // 2. Visibly slide columns 1 step at a time via synchronous `step-column`, confirming each step advances!
            const curBench = (entryMain.dataset.pickedBench as TourStudioId | undefined) ?? action.fromStudio;
            const fromIdx = ARCHIVE_BENCH_ORDER.indexOf(curBench);
            const toIdx = ARCHIVE_BENCH_ORDER.indexOf(action.toStudio);
            let delta = fromIdx >= 0 && toIdx >= 0 ? ((toIdx - fromIdx) % 7 + 7) % 7 : 0;
            if (delta > 3) delta -= 7;

            const steps = Math.abs(delta);
            const dir: 1 | -1 = delta >= 0 ? 1 : -1;
            const dwellBudget = Math.max(700, action.fieldDwellMs ?? 1050);
            const stepMinMs = steps > 0 ? Math.max(160, Math.min(260, Math.floor((dwellBudget * 0.56) / steps))) : 0;

            for (let i = 0; i < steps; i++) {
              if (signal.aborted || myNavSeq !== navSeqRef.current) return;
              // Ensure previous transfer isn't locking column stepping
              const txWait = performance.now() + 800;
              while (entryMain.dataset.transferring === 'true' && performance.now() < txWait) {
                if (!(await sleep(40, signal))) return;
              }
              const expectedBench = ARCHIVE_BENCH_ORDER[((fromIdx + (i + 1) * dir) % 7 + 7) % 7];
              const btnLabel = dir > 0 ? '下一列（下一个工作台）' : '上一列（上一个工作台）';
              const navBtn = document.querySelector<HTMLElement>(`.fx-nav-cols button[aria-label="${btnLabel}"]`);
              if (navBtn && isVisible(navBtn)) {
                pulseTourBeacon(navBtn, expectedBench.toUpperCase(), stepMinMs + 200);
              }
              audio.sfxClick();
              dispatchTourEntry({ cmd: 'step-column', delta: dir });

              const stepStart = performance.now();
              const stepDeadline = stepStart + 900;
              while (
                !signal.aborted &&
                myNavSeq === navSeqRef.current &&
                (entryMain.dataset.pickedBench !== expectedBench || entryMain.dataset.transferring === 'true') &&
                performance.now() < stepDeadline
              ) {
                if (!(await sleep(35, signal))) return;
              }
              const remVisual = stepMinMs - (performance.now() - stepStart);
              if (remVisual > 15) {
                if (!(await sleep(remVisual, signal))) return;
              }
            }

            // Deterministic reconciliation: if column still isn't on `action.toStudio`, jump via `switch-bench`
            if (entryMain.dataset.pickedBench !== action.toStudio && !signal.aborted && myNavSeq === navSeqRef.current) {
              dispatchTourEntry({
                cmd: 'switch-bench',
                studio: action.toStudio,
                dossierId: toDossierId ?? undefined,
              });
              const fixDeadline = performance.now() + 1400;
              while (
                !signal.aborted &&
                myNavSeq === navSeqRef.current &&
                (entryMain.dataset.pickedBench !== action.toStudio ||
                  entryMain.dataset.transferring === 'true' ||
                  entryMain.dataset.slotsLoading === 'true') &&
                performance.now() < fixDeadline
              ) {
                if (!(await sleep(40, signal))) return;
              }
            }
            if (signal.aborted || myNavSeq !== navSeqRef.current) return;

            // Wait for slots & transfer idle on `action.toStudio`
            const settleDeadline = performance.now() + 1200;
            while (
              !signal.aborted &&
              myNavSeq === navSeqRef.current &&
              (entryMain.dataset.slotsLoading === 'true' || entryMain.dataset.transferring === 'true') &&
              performance.now() < settleDeadline
            ) {
              if (!(await sleep(40, signal))) return;
            }
            if (signal.aborted || myNavSeq !== navSeqRef.current) return;

            // HARD INVARIANT: NEVER call `direct-enter` while `data-picked-bench !== action.toStudio`!
            if (entryMain.dataset.pickedBench !== action.toStudio || entryMain.dataset.transferring === 'true') {
              directFallbackNavigate();
              void ensureEngrFace();
              return;
            }

            // 3. Focus & pulse exact target 3D cassette (`toDossierId`)
            if (toDossierId) {
              dispatchTourEntry({ cmd: 'select-dossier', dossierId: toDossierId });
              if (!(await sleep(190, signal))) return;
              if (signal.aborted || myNavSeq !== navSeqRef.current) return;
            }

            // 4. Pulse ACCESS FILE & launch direct cassette-to-EmblemTransit (`direction: 'enter'`)
            const accessBtn = document.querySelector<HTMLElement>('.fx-access, [data-tour-access-file]');
            if (accessBtn && isVisible(accessBtn)) {
              pulseTourBeacon(accessBtn, action.cassetteLabel ?? `EXTRACT ${action.toStudio.toUpperCase()}`, 850);
            }
            audio.sfxTransit();

            dispatchTourEntry({
              cmd: 'direct-enter',
              dossierId: toDossierId ?? undefined,
              extraParams,
              titleFallback: action.cassetteLabel,
            });

            // Guard: verify EmblemTransit actually mounted & target workbench arrives cleanly
            void (async () => {
              await sleep(650, signal);
              if (signal.aborted || myNavSeq !== navSeqRef.current) return;
              await waitTransitClear(5500, signal, true);
              if (signal.aborted || myNavSeq !== navSeqRef.current) return;

              const cur = new URLSearchParams(window.location.search);
              if (
                cur.get('preview') !== 'workbench' ||
                cur.get('studio') !== action.toStudio ||
                (toDossierId && cur.get('dossier') !== toDossierId)
              ) {
                directFallbackNavigate();
              }

              await ensureEngrFace();
            })();
            return;
          }

          // Static mock fallback (`VITE_BACKEND=mock`)
          const mockQ = new URLSearchParams({
            preview: 'workbench',
            studio: action.toStudio,
            file: '0',
            from: 'entry',
            design: 'mobius',
          });
          navigate(`${window.location.pathname}?${mockQ.toString()}`);
          return;
        }

        case 'navigate-showcase': {
          playSfx(action.sfx);
          const bench = SHOWCASE_BENCH[action.key];
          const myNavSeq = ++navSeqRef.current;

          // Wait until EmblemTransit from Act 02 clears its full-screen hold + settle briefly
          await waitTransitClear(3800, signal);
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
                localStorage.setItem('creative-shell:face', action.face || 'world');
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

            // Seamless same-dossier face switch for RSCH (e.g. Act 02 EmblemTransit already opened 50600bf4 -> switch to 02 群研 without remount flash!)
            const cur = new URLSearchParams(window.location.search);
            const alreadySameDossier =
              cur.get('preview') === 'workbench' &&
              cur.get('studio') === bench &&
              (!dossierId || cur.get('dossier') === dossierId);

            if (alreadySameDossier && bench === 'research' && action.face) {
              const faceLabel = RSCH_FACE_LABEL[action.face];
              if (faceLabel) {
                const tab = await waitForElement(() => findTabByLabel(faceLabel, '.en-tabs'), 3200, signal);
                if (tab && !signal.aborted && myNavSeq === navSeqRef.current) {
                  if (tab.getAttribute('aria-selected') !== 'true') {
                    tab.click();
                  }
                  window.history.replaceState(null, '', targetUrl);
                  return;
                }
              }
            }

            const isAtTarget = () => {
              const c = new URLSearchParams(window.location.search);
              return (
                c.get('preview') === 'workbench' &&
                c.get('studio') === bench &&
                (!dossierId || c.get('dossier') === dossierId) &&
                (!action.face || bench !== 'research' || c.get('mode') === action.face)
              );
            };

            if (!isAtTarget()) {
              navigate(targetUrl);
            }

            // Guard against a late deferred EmblemTransit navigate() overwriting Act 03's target URL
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
                    const c = new URLSearchParams(window.location.search);
                    if (
                      bench === 'research' &&
                      action.face &&
                      c.get('preview') === 'workbench' &&
                      c.get('studio') === 'research' &&
                      c.get('dossier') === dossierId
                    ) {
                      const lbl = RSCH_FACE_LABEL[action.face];
                      const tab = lbl ? findTabByLabel(lbl, '.en-tabs') : null;
                      if (tab && tab.getAttribute('aria-selected') !== 'true') tab.click();
                      window.history.replaceState(null, '', targetUrl);
                    } else {
                      navigate(targetUrl);
                    }
                  }
                }
              })();
            }

            // Ensure ENGR always opens on the requested initial face (e.g. '01' -> 01 地图)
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
            const targetStudio = new URLSearchParams(search.replace(/^\?/, '')).get('studio') ?? 'research';
            if (isTourLiveShowcase()) {
              await ensureShowcaseSession();
              if (signal.aborted) return;
            }
            navigate(`${window.location.pathname}?preview=entry&design=mobius&return=${encodeURIComponent(targetStudio)}&file=0&tourTransit=1`);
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
                setNativeFieldValue(keyInput, 'RHINE-DEMO-01');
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

        case 'type-input': {
          await performTypeInput(
            action.selector,
            action.text,
            {
              durationMs: action.durationMs,
              beaconLabel: action.beaconLabel,
              clearAfterMs: action.clearAfterMs,
            },
            audio,
            signal,
          );
          return;
        }

        case 'spotlight': {
          const el = await waitForElement(
            () => {
              const all = Array.from(document.querySelectorAll<HTMLElement>(action.selector));
              const matches = all.filter((item) => {
                if (!isVisible(item)) return false;
                if (action.textMatch && !(item.textContent ?? '').includes(action.textMatch)) return false;
                return true;
              });
              return matches.find(isInViewport) ?? matches[0] ?? null;
            },
            3800,
            signal,
          );
          if (!el || signal.aborted) return;
          if (action.scrollIntoView !== false && !isInViewport(el)) {
            el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            if (!(await sleep(180, signal))) return;
          }
          if (signal.aborted || !el.isConnected) return;
          playSfx(action.sfx);
          pulseTourBeacon(el, action.beaconLabel, action.durationMs ?? 1800);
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

          pulseTourBeacon(input, isIdentity ? 'IDENTITY' : 'AUTH KEY', (action.durationMs ?? 1000) + 400);
          input.focus({ preventScroll: true });
          const chars = Array.from(action.value);
          const totalMs = action.durationMs ?? 1000;
          const stepMs = Math.max(35, Math.floor(totalMs / Math.max(1, chars.length)));
          let acc = '';
          for (const ch of chars) {
            if (signal.aborted) return;
            acc += ch;
            setNativeFieldValue(input, acc);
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
            setNativeFieldValue(idEl, fallbackUser);
            dispatchTourLogin({ identity: fallbackUser });
          }
          const keyEl = document.querySelector<HTMLInputElement>('[data-tour-login-pass], #rl-key');
          if (keyEl && !keyEl.value.trim()) {
            setNativeFieldValue(keyEl, 'RHINE-SHOWCASE');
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
            3800,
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
            {
              durationMs: action.durationMs ?? 3200,
              deltaDeg: action.deltaDeg ?? 42,
              previewFirstMs: action.previewFirstMs,
              beaconLabel: action.beaconLabel,
            },
            audio,
            signal,
          );
          return;
        }

        case 'crtv-stage-mode': {
          await performCrtvStageMode(action, audio, signal);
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
            if (!(await sleep(220, signal))) return;
          }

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
              2200,
              signal,
            );
          }
          if (!card && !signal.aborted) {
            card = await waitForElement(
              () => {
                const cards = Array.from(document.querySelectorAll<HTMLElement>('.vt-grid .vt-card'));
                return cards.find((c) => isInteractive(c)) ?? null;
              },
              1800,
              signal,
            );
          }
          if (!card || signal.aborted) return;

          card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          if (!(await sleep(100, signal))) return;
          if (signal.aborted || !card.isConnected) return;

          pulseTourBeacon(card, action.beaconLabel ?? `VAULT · ${filterZh}`, 1400);
          audio.sfxExtract();
          card.click();

          const detailPane = await waitForElement(
            () => {
              const el = document.querySelector<HTMLElement>('.vt-right');
              return isVisible(el) ? el : null;
            },
            1800,
            signal,
          );
          if (detailPane && !signal.aborted && action.category === 'performance') {
            if (await sleep(1100, signal)) {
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

        case 'curr-read-aloud': {
          await performCurrReadAloud(action, audio, signal);
          return;
        }

        case 'curr-companion-demo': {
          await performCurrCompanionDemo(action, audio, signal);
          return;
        }

        case 'curr-exam-unseal': {
          await performCurrExamUnseal(action, audio, signal);
          return;
        }

        case 'expl-whitebox-demo': {
          await performExplWhiteboxDemo(action, audio, signal);
          return;
        }

        case 'engr-arch-sweep': {
          await performEngrArchSweep(action, audio, signal);
          return;
        }

        case 'engr-play-video': {
          await performEngrPlayVideo(action, audio, signal);
          return;
        }

        case 'engr-plan-demo': {
          await performEngrPlanDemo(action, audio, signal);
          return;
        }

        case 'engr-verify-run': {
          await performEngrVerifyRun(action, audio, signal);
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
              } else if (action.key === 'ArrowRight') {
                clickedBtn = document.querySelector<HTMLElement>(
                  '.fx-nav-cols button[aria-label="下一列（下一个工作台）"]',
                );
              } else if (action.key === 'ArrowLeft') {
                clickedBtn = document.querySelector<HTMLElement>(
                  '.fx-nav-cols button[aria-label="上一列（上一个工作台）"]',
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
          if (action.selector === '.rc-ed-mini-btn') {
            const scroller = Array.from(
              document.querySelectorAll<HTMLElement>('.rc-master-scroll, .rc-vault-scroll'),
            ).find((el) => isVisible(el) && el.scrollTop > 20);
            if (scroller) {
              await smoothScrollContainer(scroller, 0, 420, signal);
              if (signal.aborted) return;
            }
          }

          const timeout = action.selector === '.fp-go' ? 3800 : 3200;
          const target = await waitForElement(
            () => {
              const all = Array.from(document.querySelectorAll<HTMLElement>(action.selector));
              const matches = all.filter((el) => {
                if (!isInteractive(el)) return false;
                if (action.textMatch && !(el.textContent ?? '').includes(action.textMatch)) return false;
                return true;
              });
              return matches.find(isInViewport) ?? matches[0] ?? null;
            },
            timeout,
            signal,
          );

          // Graceful fallback if `#bp-go02` wasn't rendered: advance via `curr-step02` rail tab
          if (!target && action.selector === '#bp-go02' && !signal.aborted) {
            const step02 = findTourTarget('curr-step02', '群研与藏书')?.el;
            if (step02) {
              pulseTourBeacon(step02, action.beaconLabel ?? '02 群研与藏书');
              playSfx(action.sfx ?? 'shutter');
              step02.click();
            }
            return;
          }

          if (!target || signal.aborted) return;

          if (!isInViewport(target)) {
            target.scrollIntoView({ behavior: 'smooth', block: 'center' });
            if (!(await sleep(160, signal))) return;
          }
          if (signal.aborted || !target.isConnected) return;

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
          const tab = await waitForElement(() => findTabByLabel(action.label, action.scope), 4500, signal);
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
          if (!isInViewport(btn)) {
            btn.scrollIntoView({ behavior: 'smooth', block: 'center' });
            if (!(await sleep(140, signal))) return;
          }
          if (signal.aborted || !btn.isConnected) return;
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
      audio.setDuck(null, 120);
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

      // Cleanly close transient overlays / media when seeking across acts
      const closeBtn = document.querySelector<HTMLElement>('.st-close, button[aria-label="关闭设置"]');
      if (closeBtn && isVisible(closeBtn)) closeBtn.click();
      const menuTrigger = document.querySelector<HTMLElement>('[data-tour-action="dossier-menu"], .wb-crumb-file');
      if (menuTrigger && isVisible(menuTrigger) && menuTrigger.getAttribute('aria-expanded') === 'true') {
        menuTrigger.click();
      }
      document.querySelectorAll<HTMLVideoElement>('video').forEach((v) => {
        try {
          if (!v.paused) v.pause();
        } catch {
          /* ignore */
        }
      });

      if (seekReq.actIndex > 0 && isTourLiveShowcase()) {
        void ensureShowcaseSession();
      }

      audio.setMuffled(false, 0.12);
      audio.setDuck(null, 120);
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
