import { useEffect, useRef } from 'react';
import { liveBackend } from '../data/research-live';
import { navigate } from '../nav';
import { TourAudioEngine } from './audio';
import { resetTourReplay, triggerTourReplay } from './demoData';
import {
  getActAtTime,
  getSubtitleAtTime,
  getVoUrlForLang,
  TOUR_ACTS,
  TOUR_ALL_VO_URLS_BY_LANG,
  TOUR_BGM_URL,
  TOUR_TOTAL_SEC,
  type TourAutoRevealConfig,
  type TourBlankSlateSpec,
  type TourCueAction,
  type TourRevealGroup,
  type TourSfxKind,
  type TourShowcaseKey,
  type TourStageCurtainConfig,
  type TourStageCurtainId,
  type TourStudioId,
  type TourVaultCategory,
  type TourVoClip,
} from './script';
import {
  cleanupTourEphemeralDom,
  ensureShowcaseSession,
  exitDemoMode,
  getTourState,
  isTourLiveShowcase,
  loadShowcaseIds,
  patchTourState,
  pulseTourBeacon,
  resetCameraFocus,
  resolveShowcaseDossierId,
  setCameraFocus,
  setTourElapsedSec,
  setTourLoginUnlocked,
  setTourProbeProgress,
  showChapterBanner,
  subscribeTourState,
  takeOverDemo,
  togglePause,
  TOUR_ENTRY_EVENT,
  TOUR_LOGIN_EVENT,
  type CameraFocusRect,
  type TourEntryEventDetail,
  type TourLang,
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
    let lastCheck = performance.now();
    let raf = 0;
    const onAbort = () => {
      cancelAnimationFrame(raf);
      resolve(null);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const check = (now: number) => {
      if (signal.aborted) return;
      if (now - lastCheck >= 60 || now >= deadline) {
        lastCheck = now;
        const found = finder();
        if (found) {
          signal.removeEventListener('abort', onAbort);
          resolve(found);
          return;
        }
        if (now >= deadline) {
          signal.removeEventListener('abort', onAbort);
          resolve(null);
          return;
        }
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

// ---------------------------------------------------------------------------
// Walkthrough v6: Zero-Flash Stage Curtain, Blank-Title Masking, EXPL Virgin
// Map & Synced Pin Pop-Up, RSCH Live Bus/Board, CURR Cross-Bench & Skill Map
// 100% Non-Destructive (ZERO DB writes, ZERO LLM calls, Atomic Instant Restore)
// ---------------------------------------------------------------------------

const CURTAIN_CLASSES = [
  'tour-curtain-hidden',
  'tour-curtain-chat-mask',
  'tour-curtain-collapse',
  'tour-emerge-in',
  'tour-emerge-orange',
  'tour-arrival-flash',
  'tour-curtain-host',
  'tour-stream-fresh',
  'tour-title-snap',
  'tour-bus-live',
  'tour-node-active',
  'tour-edge-hot',
  'tour-bus-msg-in',
  'tour-board-pop',
  'tour-sm-hidden',
  'tour-sm-node-pop',
  'tour-sm-edge-draw',
] as const;

interface ActiveStageCurtain {
  config: TourStageCurtainConfig;
  observer: MutationObserver;
  safetyTimer: number;
  hosts: Set<HTMLElement>;
  inPass: boolean;
  scheduled: boolean;
  hideJoined: string;
  collapseJoined: string;
}

let curtainEpoch = 0;
let orbit3dAbort: AbortController | null = null;
let operateCharAbort: AbortController | null = null;
let explRehearseAbort: AbortController | null = null;
const activeCurtains = new Map<TourStageCurtainId, ActiveStageCurtain>();
const activeAutoObservers = new Set<MutationObserver>();
const activeCurtainTimers = new Set<number>();

// ── Blank-Title Masking & Atomic Restoration ─────────────────────────────────
const maskedTitleEls = new Map<
  HTMLElement,
  { origText: string; fakeText: string; curtainId: TourStageCurtainId }
>();

function recoverBreadcrumbTitleFromDocTitle(): string | null {
  if (typeof document === 'undefined') return null;
  const raw = (document.title || '').replace(/\s*—\s*ReinLab\s*$/, '').trim();
  const parts = raw.split('·').map((s) => s.trim()).filter(Boolean);
  if (parts.length >= 2) {
    const candidate = parts.slice(1).join(' · ').trim();
    if (candidate && candidate !== '读取中…' && candidate !== '载入中…') return candidate;
  }
  return null;
}

function applyBlankTitleMask(
  el: HTMLElement | null,
  fakeText: string,
  curtainId: TourStageCurtainId,
): void {
  if (!el || !el.isConnected) return;
  const cur = (el.textContent ?? '').trim();
  const isPlaceholder =
    !cur || cur === '读取中…' || cur === '载入中…' || cur === fakeText || cur.includes('未命名新建');
  const existing = maskedTitleEls.get(el);
  if (existing) {
    if (!isPlaceholder) {
      existing.origText = cur;
      el.dataset.tourOrigText = cur;
    }
    existing.fakeText = fakeText;
    existing.curtainId = curtainId;
  } else {
    let orig = isPlaceholder ? '' : cur;
    if (!orig && el.closest('.wb-crumb-file')) {
      orig = recoverBreadcrumbTitleFromDocTitle() ?? cur;
    }
    maskedTitleEls.set(el, { origText: orig, fakeText, curtainId });
    if (orig) el.dataset.tourOrigText = orig;
  }
  el.dataset.tourBlankTitle = 'true';
  if ((el.textContent ?? '') !== fakeText) {
    el.textContent = fakeText;
  }
}

function restoreMaskedTitles(
  curtainId?: TourStageCurtainId,
  opts?: { flash?: boolean },
): void {
  const toRestore = Array.from(maskedTitleEls.entries()).filter(
    ([, info]) => !curtainId || info.curtainId === curtainId,
  );
  for (const [el, info] of toRestore) {
    maskedTitleEls.delete(el);
    if (!el.isConnected) continue;
    let orig = info.origText || el.dataset.tourOrigText || '';
    if ((!orig || orig === '读取中…' || orig === '载入中…') && el.closest('.wb-crumb-file')) {
      orig = recoverBreadcrumbTitleFromDocTitle() ?? orig;
    }
    if (orig) {
      el.textContent = orig;
    }
    delete el.dataset.tourOrigText;
    delete el.dataset.tourBlankTitle;
    if (opts?.flash) {
      if (el.classList.contains('tour-title-snap')) {
        el.classList.remove('tour-title-snap');
        void el.offsetWidth;
      }
      el.classList.add('tour-title-snap');
      trackCurtainTimer(() => {
        if (el.isConnected) el.classList.remove('tour-title-snap');
      }, 680);
    }
  }
}

// ── EXPL Zero-Spoil MapLibre Layer Masking & Synchronized 1-to-1 Pin Pop-Up ──
const EXPL_MAP_MASK_LAYERS = [
  'stop-pt',
  'stop-no',
  'stop-name',
  'route',
  'route-mid-badge',
  'area-fill',
  'area-line',
  'area-line-c',
  'sun-line',
  'sun-fov',
  'cv-line',
  'cv-fill',
  'cv-note',
  'cv-dot',
  'cv-head',
] as const;

const EXPL_STOP_LAYERS = ['stop-pt', 'stop-no', 'stop-name'] as const;

interface ExploreGeoFeature {
  geometry?: { type?: string; coordinates?: unknown };
  properties?: { id?: string; label?: string; name?: string; state?: string };
}

interface ExploreMapLike {
  getLayer(id: string): unknown;
  getSource(id: string): {
    _data?: { features?: ExploreGeoFeature[] };
    serialize?: () => { data?: { features?: ExploreGeoFeature[] } };
  } | undefined;
  setLayoutProperty(layerId: string, name: string, value: unknown): void;
  setFilter(layerId: string, filter: unknown): void;
  project(lngLat: [number, number]): { x: number; y: number };
  on(type: string, fn: () => void): void;
  off(type: string, fn: () => void): void;
}

interface ExploreMapMaskState {
  map: ExploreMapLike | null;
  container: HTMLElement | null;
  armed: boolean;
  pollTimer: number | null;
  styleHandler: (() => void) | null;
  syncHandler: (() => void) | null;
  poppedPins: Array<{ el: HTMLElement; coord: [number, number] }>;
}

let exploreMapMask: ExploreMapMaskState | null = null;

function isExploreMapLike(obj: unknown): obj is ExploreMapLike {
  if (!obj || typeof obj !== 'object') return false;
  const m = obj as Record<string, unknown>;
  return (
    typeof m.getLayer === 'function' &&
    typeof m.getSource === 'function' &&
    typeof m.setLayoutProperty === 'function' &&
    typeof m.setFilter === 'function' &&
    typeof m.project === 'function' &&
    typeof m.on === 'function' &&
    typeof m.off === 'function'
  );
}

function findExploreMapInstance(container: HTMLElement | null): ExploreMapLike | null {
  if (!container) return null;
  const candidates = [container, container.parentElement].filter((x): x is HTMLElement => Boolean(x));
  for (const node of candidates) {
    const fiberKey = Object.keys(node).find(
      (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'),
    );
    if (!fiberKey) continue;
    let fiber = (node as unknown as Record<string, unknown>)[fiberKey] as
      | { memoizedState?: unknown; return?: unknown }
      | null
      | undefined;
    for (let depth = 0; depth < 8 && fiber; depth++) {
      let hook = fiber.memoizedState as { memoizedState?: unknown; next?: unknown } | null | undefined;
      for (let step = 0; step < 32 && hook; step++) {
        const val = hook.memoizedState as { current?: unknown } | null | undefined;
        if (val && typeof val === 'object' && isExploreMapLike(val.current)) {
          return val.current;
        }
        hook = hook.next as { memoizedState?: unknown; next?: unknown } | null | undefined;
      }
      fiber = fiber.return as { memoizedState?: unknown; return?: unknown } | null | undefined;
    }
  }
  return null;
}

function safeGetLayer(map: ExploreMapLike | null | undefined, id: string): boolean {
  if (!map) return false;
  try {
    return Boolean(map.getLayer(id));
  } catch {
    return false;
  }
}

function setExploreLayersVisibility(map: ExploreMapLike, layers: readonly string[], vis: 'visible' | 'none'): void {
  for (const id of layers) {
    try {
      if (safeGetLayer(map, id)) {
        map.setLayoutProperty(id, 'visibility', vis);
      }
    } catch {
      /* ignore during style transition */
    }
  }
}

interface ExploreStopCoordItem {
  label: string;
  name: string;
  state: string;
  coord: [number, number];
}

function readExploreStopsFromFiber(container: HTMLElement | null): ExploreStopCoordItem[] {
  if (!container) return [];
  const candidates = [container, container.parentElement].filter((x): x is HTMLElement => Boolean(x));
  for (const node of candidates) {
    const fiberKey = Object.keys(node).find(
      (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'),
    );
    if (!fiberKey) continue;
    let fiber = (node as unknown as Record<string, unknown>)[fiberKey] as
      | { memoizedProps?: unknown; return?: unknown }
      | null
      | undefined;
    for (let depth = 0; depth < 8 && fiber; depth++) {
      const props = fiber.memoizedProps as
        | {
            plan?: {
              stops?: Array<{
                id?: string;
                name?: string;
                state?: string;
                window?: { start?: string };
                geometry?: { type?: string; coordinates?: unknown };
              }>;
            };
          }
        | null
        | undefined;
      const stops = props?.plan?.stops;
      if (Array.isArray(stops) && stops.length > 0) {
        const confirmed = stops
          .filter((s) => s.state === 'confirmed')
          .sort((a, b) => (a.window?.start ?? '~').localeCompare(b.window?.start ?? '~'));
        const candidatesList = stops.filter((s) => s.state === 'candidate');
        const labelMap = new Map<string, string>();
        confirmed.forEach((s, i) => {
          if (s.id) labelMap.set(s.id, String(i + 1));
        });
        candidatesList.forEach((s, i) => {
          if (s.id) labelMap.set(s.id, String.fromCharCode(65 + (i % 26)));
        });

        const ordered = [...confirmed, ...candidatesList];
        const out: ExploreStopCoordItem[] = [];
        for (let idx = 0; idx < ordered.length; idx++) {
          const s = ordered[idx];
          const geom = s.geometry;
          let coord: [number, number] | null = null;
          if (geom?.type === 'Point' && Array.isArray(geom.coordinates) && geom.coordinates.length >= 2) {
            const c = geom.coordinates as number[];
            if (Number.isFinite(c[0]) && Number.isFinite(c[1])) coord = [c[0], c[1]];
          } else if (geom?.type === 'Polygon' && Array.isArray(geom.coordinates) && Array.isArray(geom.coordinates[0])) {
            const ring = geom.coordinates[0] as number[][];
            const n = Math.max(1, ring.length - 1);
            let sx = 0;
            let sy = 0;
            for (let k = 0; k < n; k++) {
              sx += Number(ring[k]?.[0] ?? 0);
              sy += Number(ring[k]?.[1] ?? 0);
            }
            if (Number.isFinite(sx) && Number.isFinite(sy)) coord = [sx / n, sy / n];
          }
          if (!coord) continue;
          out.push({
            label: (s.id && labelMap.get(s.id)) || String(idx + 1),
            name: String(s.name ?? ''),
            state: String(s.state ?? 'confirmed'),
            coord,
          });
        }
        if (out.length > 0) return out;
      }
      fiber = fiber.return as { memoizedProps?: unknown; return?: unknown } | null | undefined;
    }
  }
  return [];
}

function readExploreStopFeatures(map: ExploreMapLike, container: HTMLElement | null): ExploreStopCoordItem[] {
  const fromFiber = readExploreStopsFromFiber(container);
  if (fromFiber.length > 0) return fromFiber;

  const out: ExploreStopCoordItem[] = [];
  try {
    const src = map.getSource('stops');
    const fc = src?._data ?? src?.serialize?.()?.data;
    const feats = Array.isArray(fc?.features) ? fc.features : [];
    for (const f of feats) {
      if (f?.geometry?.type !== 'Point' || !Array.isArray(f.geometry.coordinates)) continue;
      const coords = f.geometry.coordinates as number[];
      if (coords.length < 2 || !Number.isFinite(coords[0]) || !Number.isFinite(coords[1])) continue;
      out.push({
        label: String(f.properties?.label ?? ''),
        name: String(f.properties?.name ?? ''),
        state: String(f.properties?.state ?? 'confirmed'),
        coord: [coords[0], coords[1]],
      });
    }
  } catch {
    /* ignore */
  }
  return out;
}

function clearExplorePoppedPinsOnly(): void {
  if (!exploreMapMask) return;
  if (exploreMapMask.map && exploreMapMask.syncHandler) {
    try {
      exploreMapMask.map.off('move', exploreMapMask.syncHandler);
    } catch {
      /* ignore */
    }
    exploreMapMask.syncHandler = null;
  }
  for (const p of exploreMapMask.poppedPins) {
    try {
      p.el.remove();
    } catch {
      /* ignore */
    }
  }
  exploreMapMask.poppedPins = [];
}

function clearExploreMapMask(): void {
  const st = exploreMapMask;
  if (!st) return;
  exploreMapMask = null;
  st.armed = false;
  if (st.pollTimer !== null) {
    window.clearInterval(st.pollTimer);
    st.pollTimer = null;
  }
  if (st.map) {
    if (st.styleHandler) {
      try {
        st.map.off('styledata', st.styleHandler);
        st.map.off('style.load', st.styleHandler);
      } catch {
        /* ignore */
      }
    }
    if (st.syncHandler) {
      try {
        st.map.off('move', st.syncHandler);
      } catch {
        /* ignore */
      }
    }
    for (const id of EXPL_STOP_LAYERS) {
      try {
        if (safeGetLayer(st.map, id)) st.map.setFilter(id, null);
      } catch {
        /* ignore */
      }
    }
    setExploreLayersVisibility(st.map, EXPL_MAP_MASK_LAYERS, 'visible');
  }
  for (const p of st.poppedPins) {
    try {
      p.el.remove();
    } catch {
      /* ignore */
    }
  }
  document.querySelectorAll('.tour-expl-map-veil, .tour-expl-pin-pop').forEach((n) => {
    try {
      n.remove();
    } catch {
      /* ignore */
    }
  });
}

function armExploreMapMask(): void {
  if (typeof document === 'undefined') return;
  clearExploreMapMask();
  const st: ExploreMapMaskState = {
    map: null,
    container: null,
    armed: true,
    pollTimer: null,
    styleHandler: null,
    syncHandler: null,
    poppedPins: [],
  };
  exploreMapMask = st;

  const ensureVeil = (box: HTMLElement) => {
    if (!box.querySelector('.tour-expl-map-veil')) {
      const veil = document.createElement('div');
      veil.className = 'tour-expl-map-veil';
      veil.setAttribute('data-tour-ephemeral', 'true');
      veil.setAttribute('aria-hidden', 'true');
      box.appendChild(veil);
    }
  };

  const liftVeil = (box: HTMLElement | null) => {
    if (!box) return;
    box.querySelectorAll<HTMLElement>('.tour-expl-map-veil').forEach((v) => {
      v.classList.add('is-clear');
      trackCurtainTimer(() => {
        try {
          v.remove();
        } catch {
          /* ignore */
        }
      }, 240);
    });
  };

  const tryMask = () => {
    if (!st.armed || exploreMapMask !== st) return;
    try {
      const box = document.querySelector<HTMLElement>('.exl-map');
      if (!box) return;
      st.container = box;
      const found = findExploreMapInstance(box);
      if (!found) {
        ensureVeil(box);
        return;
      }
      if (found !== st.map) {
        if (st.map && st.styleHandler) {
          try {
            st.map.off('style.load', st.styleHandler);
            st.map.off('styledata', st.styleHandler);
          } catch {
            /* ignore */
          }
        }
        st.map = found;
        ensureVeil(box);
        const handler = () => {
          if (st.armed && exploreMapMask === st && st.map && safeGetLayer(st.map, 'stop-pt')) {
            setExploreLayersVisibility(st.map, EXPL_MAP_MASK_LAYERS, 'none');
            liftVeil(st.container);
          }
        };
        st.styleHandler = handler;
        try {
          found.on('style.load', handler);
          found.on('styledata', handler);
        } catch {
          /* ignore */
        }
      }
      if (st.map && safeGetLayer(st.map, 'stop-pt')) {
        setExploreLayersVisibility(st.map, EXPL_MAP_MASK_LAYERS, 'none');
        liftVeil(box);
        // Stop polling immediately once MapLibre style layers are masked (`style.load` / `styledata` handle reloads!)
        if (st.pollTimer !== null) {
          window.clearInterval(st.pollTimer);
          st.pollTimer = null;
        }
        return true;
      }
    } catch {
      /* ignore while MapLibre style is initializing */
    }
    return false;
  };

  if (!tryMask()) {
    st.pollTimer = window.setInterval(tryMask, 80);
    trackCurtainTimer(() => {
      if (st.pollTimer !== null) {
        window.clearInterval(st.pollTimer);
        st.pollTimer = null;
      }
    }, 14000);
  }
}

async function revealExploreMapSynced(
  audio: TourAudioEngine,
  signal: AbortSignal,
  myEpoch: number,
): Promise<void> {
  const st = exploreMapMask;
  if (st) {
    st.armed = false;
    if (st.pollTimer !== null) {
      window.clearInterval(st.pollTimer);
      st.pollTimer = null;
    }
    if (st.map && st.styleHandler) {
      try {
        st.map.off('style.load', st.styleHandler);
        st.map.off('styledata', st.styleHandler);
      } catch {
        /* ignore */
      }
      st.styleHandler = null;
    }
  }
  document.querySelectorAll('.tour-expl-map-veil').forEach((v) => {
    try {
      v.remove();
    } catch {
      /* ignore */
    }
  });

  const mapBox = st?.container?.isConnected ? st.container : document.querySelector<HTMLElement>('.exl-map');
  const map = findExploreMapInstance(mapBox) ?? st?.map ?? null;
  if (st && map) st.map = map;
  if (st && mapBox) st.container = mapBox;

  const stopFeatures = map ? readExploreStopFeatures(map, mapBox) : readExploreStopsFromFiber(mapBox);
  const featByLabel = new Map(stopFeatures.map((f) => [f.label, f]));
  const featByName = new Map(stopFeatures.map((f) => [f.name, f]));

  const leftButtons = Array.from(
    document.querySelectorAll<HTMLElement>('.ex-list button:not([data-tour-ephemeral="true"])'),
  );
  const candHeading = document.querySelector<HTMLElement>('.ex-list .exl-xp-sub');
  const domMarkers = Array.from(
    document.querySelectorAll<HTMLElement>('.exl-map .maplibregl-marker:not([data-tour-ephemeral="true"])'),
  );

  // Keep routes/badges hidden during 1-to-1 pin pop-up and set stop layers to empty match filter
  const revealedLabels: string[] = [];
  if (map) {
    setExploreLayersVisibility(map, EXPL_MAP_MASK_LAYERS, 'none');
    for (const id of EXPL_STOP_LAYERS) {
      try {
        if (safeGetLayer(map, id)) {
          map.setFilter(id, ['==', ['get', 'label'], '__TOUR_NONE__']);
          map.setLayoutProperty(id, 'visibility', 'visible');
        }
      } catch {
        /* ignore */
      }
    }
  }

  const syncPins = () => {
    if (!map || !exploreMapMask) return;
    for (const item of exploreMapMask.poppedPins) {
      if (!item.el.isConnected) continue;
      try {
        const pt = map.project(item.coord);
        item.el.style.transform = `translate3d(${Math.round(pt.x)}px, ${Math.round(pt.y)}px, 0)`;
      } catch {
        /* ignore */
      }
    }
  };
  if (map && st && !st.syncHandler) {
    st.syncHandler = syncPins;
    try {
      map.on('move', syncPins);
    } catch {
      /* ignore */
    }
  }

  let candHeadingShown = false;
  for (let i = 0; i < leftButtons.length; i++) {
    if (signal.aborted || myEpoch !== curtainEpoch) return;
    const btn = leftButtons[i];
    if (!btn.isConnected) continue;

    const isCand = btn.hasAttribute('data-cand');
    if (isCand && !candHeadingShown && candHeading) {
      candHeadingShown = true;
      candHeading.classList.remove('tour-curtain-hidden', 'tour-curtain-collapse');
      candHeading.classList.add('tour-emerge-in');
    }

    // 1. Pop left stop row `i`
    const btnHadAnim = btn.classList.contains('tour-emerge-in');
    btn.classList.remove('tour-curtain-hidden', 'tour-curtain-collapse', 'tour-emerge-in', 'tour-emerge-orange');
    if (btnHadAnim) void btn.offsetWidth;
    btn.classList.add('tour-emerge-in', 'tour-emerge-orange');
    trackCurtainTimer(() => {
      if (btn.isConnected) btn.classList.remove('tour-emerge-in', 'tour-emerge-orange');
    }, 760);

    // 2. Simultaneously pop center map marker `i` (WebGL filter + spring-bouncing Rhine marker + halo!)
    const lbl = btn.querySelector('em')?.textContent?.trim() || String(i + 1);
    const stopName = btn.querySelector('b')?.textContent?.trim() || '';
    revealedLabels.push(lbl);

    if (map) {
      for (const id of EXPL_STOP_LAYERS) {
        try {
          if (safeGetLayer(map, id)) {
            map.setFilter(id, ['match', ['get', 'label'], [...revealedLabels], true, false]);
          }
        } catch {
          /* ignore */
        }
      }
    }

    const matchedDomMarker =
      domMarkers.find((m) => (m.textContent ?? '').trim() === lbl) ?? domMarkers[i];
    if (matchedDomMarker && matchedDomMarker.isConnected) {
      matchedDomMarker.classList.remove('tour-curtain-hidden', 'tour-curtain-collapse');
      matchedDomMarker.classList.add('tour-emerge-in', 'tour-emerge-orange');
    }

    const feat = featByLabel.get(lbl) ?? featByName.get(stopName) ?? stopFeatures[i];
    if (feat && map && mapBox && mapBox.isConnected) {
      try {
        const pt = map.project(feat.coord);
        const pin = document.createElement('div');
        pin.className = 'maplibregl-marker tour-expl-pin-pop';
        pin.setAttribute('data-tour-ephemeral', 'true');
        pin.setAttribute('data-tour-pin-label', lbl);
        pin.setAttribute('data-state', isCand ? 'candidate' : 'confirmed');
        pin.style.transform = `translate3d(${Math.round(pt.x)}px, ${Math.round(pt.y)}px, 0)`;

        const inner = document.createElement('div');
        inner.className = 'tour-pin-inner';
        const halo = document.createElement('i');
        halo.className = 'tour-pin-halo';
        halo.setAttribute('aria-hidden', 'true');
        const core = document.createElement('span');
        core.className = 'tour-pin-core';
        core.textContent = lbl;
        inner.appendChild(halo);
        inner.appendChild(core);
        if (!isCand && stopName && i < 6) {
          const tag = document.createElement('span');
          tag.className = 'tour-pin-tag';
          tag.textContent = stopName.slice(0, 10);
          inner.appendChild(tag);
        }
        pin.appendChild(inner);
        mapBox.appendChild(pin);
        st?.poppedPins.push({ el: pin, coord: feat.coord });
      } catch {
        /* ignore projection errors */
      }
    }

    if (isCand) audio.sfxKey();
    else audio.sfxClick();

    if (i < leftButtons.length - 1) {
      if (!(await sleep(130, signal)) || myEpoch !== curtainEpoch) return;
    }
  }

  // 3. Reveal route lines, leg badges, areas, sun lines & clear stop filters cleanly
  if (map && !signal.aborted && myEpoch === curtainEpoch) {
    for (const id of EXPL_STOP_LAYERS) {
      try {
        if (safeGetLayer(map, id)) map.setFilter(id, null);
      } catch {
        /* ignore */
      }
    }
    setExploreLayersVisibility(map, EXPL_MAP_MASK_LAYERS, 'visible');
  }

  // 4. Stagger-reveal bottom timeline stop chips
  if (!signal.aborted && myEpoch === curtainEpoch) {
    const timelineChips = Array.from(
      document.querySelectorAll<HTMLElement>('.dl-spots .dl-spot:not([data-tour-ephemeral="true"])'),
    );
    await staggerRevealElements(
      timelineChips,
      { staggerMs: 55, maxStaggerItems: 10, sfx: 'key', orangePulse: true },
      audio,
      signal,
      myEpoch,
    );
  }
}

function trackCurtainTimer(fn: () => void, ms: number): number {
  const id = window.setTimeout(() => {
    activeCurtainTimers.delete(id);
    fn();
  }, ms);
  activeCurtainTimers.add(id);
  return id;
}

function createBlankSlateElement(spec: TourBlankSlateSpec, curtainId: TourStageCurtainId): HTMLElement {
  const root = document.createElement('div');
  root.className = `tour-blank-slate${spec.compact ? ' is-compact' : ''}`;
  root.setAttribute('data-tour-ephemeral', 'true');
  root.setAttribute('data-tour-curtain-plate', curtainId);

  const plate = document.createElement('div');
  plate.className = 'tour-bs-plate';

  const kicker = document.createElement('div');
  kicker.className = 'tour-bs-kicker';
  const dot = document.createElement('i');
  dot.setAttribute('aria-hidden', 'true');
  kicker.appendChild(dot);
  kicker.appendChild(document.createTextNode(spec.kicker));

  const title = document.createElement('h4');
  title.className = 'tour-bs-title';
  title.textContent = spec.title;

  const desc = document.createElement('p');
  desc.className = 'tour-bs-desc';
  desc.textContent = spec.desc;

  plate.appendChild(kicker);
  plate.appendChild(title);
  plate.appendChild(desc);

  if (spec.tags && spec.tags.length > 0) {
    const tagsWrap = document.createElement('div');
    tagsWrap.className = 'tour-bs-tags';
    for (const tag of spec.tags) {
      const span = document.createElement('span');
      span.textContent = tag;
      tagsWrap.appendChild(span);
    }
    plate.appendChild(tagsWrap);
  }

  root.appendChild(plate);
  return root;
}

function createMiniStandbyElement(text: string, curtainId: TourStageCurtainId): HTMLElement {
  const bar = document.createElement('div');
  bar.className = 'tour-blank-slate-mini';
  bar.setAttribute('data-tour-ephemeral', 'true');
  bar.setAttribute('data-tour-curtain-plate', curtainId);
  const dot = document.createElement('i');
  dot.setAttribute('aria-hidden', 'true');
  bar.appendChild(dot);
  bar.appendChild(document.createTextNode(text));
  return bar;
}

function createStreamStandbyElement(text: string, curtainId: TourStageCurtainId): HTMLElement {
  const bar = document.createElement('div');
  bar.className = 'tour-stream-standby';
  bar.setAttribute('data-tour-ephemeral', 'true');
  bar.setAttribute('data-tour-curtain-stream-plate', curtainId);
  const dot = document.createElement('i');
  dot.setAttribute('aria-hidden', 'true');
  bar.appendChild(dot);
  bar.appendChild(document.createTextNode(text));
  return bar;
}

function applyCurtainDomMask(entry: ActiveStageCurtain): void {
  if (entry.inPass || typeof document === 'undefined') return;
  entry.inPass = true;
  const { config } = entry;

  try {
    // v6 Blank-Title Masking (breadcrumb + workbench header)
    const blankTitle = config.blankTitle;
    if (blankTitle) {
      const crumbSpan = document.querySelector<HTMLElement>('.wb-crumb-file > span');
      applyBlankTitleMask(crumbSpan, `${blankTitle} · NEW`, config.id);

      if (config.id === 'curr-v01') {
        const subj = document.querySelector<HTMLElement>('#curr-v01 .curr-charter-subj');
        applyBlankTitleMask(subj, `${blankTitle} · DRAFT`, config.id);
      }
      if (config.id === 'expl-plan') {
        const exStrong = document.querySelector<HTMLElement>('.ex-head .ex-title strong');
        applyBlankTitleMask(exStrong, blankTitle, config.id);
        const exStatusTitle = document.querySelector<HTMLElement>(
          '[data-bench="EXPL"] .en-statusbar > span:first-of-type',
        );
        if (exStatusTitle) {
          applyBlankTitleMask(exStatusTitle, blankTitle, config.id);
        }
      }
    }
    if (config.maskWorldTitle || (config.id === 'crtv-world' && blankTitle)) {
      const wStrong = document.querySelector<HTMLElement>('.cr-work strong');
      const wSpan = document.querySelector<HTMLElement>('.cr-work span');
      const statusTitle = document.querySelector<HTMLElement>('[data-bench="CRTV"] .en-statusbar > span:first-of-type');
      applyBlankTitleMask(wStrong, `《${blankTitle || '未命名新建项目'}》`, config.id);
      applyBlankTitleMask(wSpan, '0 个地点 · 0 位人物 · 0 条事件', config.id);
      if (statusTitle && (statusTitle.textContent ?? '').includes('《')) {
        applyBlankTitleMask(statusTitle, `《${blankTitle || '未命名新建项目'}》`, config.id);
      }
    }

    if (entry.hideJoined) {
      document.querySelectorAll<HTMLElement>(entry.hideJoined).forEach((el) => {
        if (el.getAttribute('data-tour-ephemeral') === 'true') return;
        el.classList.add('tour-curtain-hidden');
      });
    }

    if (entry.collapseJoined) {
      document.querySelectorAll<HTMLElement>(entry.collapseJoined).forEach((el) => {
        if (el.getAttribute('data-tour-ephemeral') === 'true') return;
        el.classList.add('tour-curtain-hidden', 'tour-curtain-collapse');
      });
    }

    if (config.maskStreamSelectors) {
      for (const sel of config.maskStreamSelectors) {
        document.querySelectorAll<HTMLElement>(sel).forEach((stream) => {
          stream.classList.add('tour-stream-fresh');
          Array.from(stream.children).forEach((child) => {
            if (!(child instanceof HTMLElement)) return;
            if (child.getAttribute('data-tour-ephemeral') === 'true') return;
            child.classList.add('tour-curtain-hidden', 'tour-curtain-chat-mask');
          });
          if (
            config.streamStandbyText &&
            !stream.querySelector('[data-tour-ephem-role], [data-tour-curtain-stream-plate]')
          ) {
            stream.appendChild(createStreamStandbyElement(config.streamStandbyText, config.id));
          }
        });
      }
    }

    if (config.blankSlate) {
      const existingPlate = document.querySelector<HTMLElement>(
        `[data-tour-curtain-plate="${config.id}"].tour-blank-slate`,
      );
      if (!existingPlate) {
        const host = document.querySelector<HTMLElement>(config.blankSlate.hostSelector);
        if (host) {
          if (!host.classList.contains('sw-body')) {
            host.classList.add('tour-curtain-host');
            entry.hosts.add(host);
          }
          host.appendChild(createBlankSlateElement(config.blankSlate, config.id));
        }
      }

      if (config.blankSlate.secondaryHostSelector && config.blankSlate.secondaryText) {
        const existingMini = document.querySelector<HTMLElement>(
          `[data-tour-curtain-plate="${config.id}"].tour-blank-slate-mini`,
        );
        if (!existingMini) {
          const secHost = document.querySelector<HTMLElement>(config.blankSlate.secondaryHostSelector);
          if (secHost) {
            secHost.prepend(createMiniStandbyElement(config.blankSlate.secondaryText, config.id));
          }
        }
      }
    }
  } finally {
    entry.inPass = false;
  }
}

function disarmSingleCurtainObserver(id: TourStageCurtainId): ActiveStageCurtain | null {
  const existing = activeCurtains.get(id) ?? null;
  if (!existing) return null;
  try {
    existing.observer.disconnect();
  } catch {
    /* ignore */
  }
  window.clearTimeout(existing.safetyTimer);
  activeCurtainTimers.delete(existing.safetyTimer);
  activeCurtains.delete(id);
  return existing;
}

/**
 * Arms a zero-flash Stage Curtain for a lab canvas/stream BEFORE React paints finished items.
 * Combines document-level CSS rules (`html[data-tour-curtain-<id>="armed"]`) with a scoped
 * `MutationObserver` + `.tour-curtain-hidden` tagging + Rhine Lab `.tour-blank-slate` plate.
 */
function armStageCurtain(config: TourStageCurtainConfig): void {
  if (typeof document === 'undefined' || !document.body) return;
  disarmSingleCurtainObserver(config.id);

  document.documentElement.removeAttribute(`data-tour-chat-mask-${config.id}`);
  document.documentElement.setAttribute(`data-tour-curtain-${config.id}`, 'armed');

  const entry: ActiveStageCurtain = {
    config,
    observer: null as unknown as MutationObserver,
    safetyTimer: 0,
    hosts: new Set<HTMLElement>(),
    inPass: false,
    scheduled: false,
    hideJoined: config.hideSelectors.join(', '),
    collapseJoined: config.collapseSelectors?.length ? config.collapseSelectors.join(', ') : '',
  };

  const isIgnorableMutationTarget = (node: Node | null): boolean => {
    const el = node instanceof Element ? node : node?.parentElement;
    if (!el) return true;
    return Boolean(el.closest('.to-hud, .tl-root, .tour-beacon, .tour-spotlight-mask, [data-tour-ephemeral="true"]'));
  };

  entry.observer = new MutationObserver((records) => {
    if (entry.scheduled || entry.inPass) return;
    let relevant = false;
    for (let i = 0; i < records.length; i++) {
      if (!isIgnorableMutationTarget(records[i].target)) {
        relevant = true;
        break;
      }
    }
    if (!relevant) return;
    // Coalesce burst mutations inside the same task via microtask (still runs BEFORE browser paint -> zero flash!)
    entry.scheduled = true;
    queueMicrotask(() => {
      entry.scheduled = false;
      if (activeCurtains.get(config.id) === entry) {
        applyCurtainDomMask(entry);
      }
    });
  });

  // Immediate synchronous pass catches already-mounted DOM with zero flash
  applyCurtainDomMask(entry);
  const needsCharData = Boolean(config.blankTitle || config.maskWorldTitle);
  entry.observer.observe(document.body, {
    childList: true,
    subtree: true,
    ...(needsCharData ? { characterData: true } : {}),
  });

  if (config.maskMapMarkers || config.id === 'expl-plan') {
    armExploreMapMask();
  }

  // Safety auto-disconnect ceiling prevents any leaked MutationObserver
  const maxMs = Math.max(4000, config.maxArmedMs ?? 18000);
  entry.safetyTimer = trackCurtainTimer(() => {
    if (activeCurtains.get(config.id) === entry) {
      disarmSingleCurtainObserver(config.id);
    }
  }, maxMs);

  activeCurtains.set(config.id, entry);
}

function dissolveCurtainPlates(id: TourStageCurtainId, hosts?: Set<HTMLElement>): void {
  if (typeof document === 'undefined') return;
  const plates = Array.from(
    document.querySelectorAll<HTMLElement>(
      `[data-tour-curtain-plate="${id}"], [data-tour-curtain-stream-plate="${id}"]`,
    ),
  );
  if (plates.length === 0) {
    hosts?.forEach((h) => h.classList.remove('tour-curtain-host'));
    return;
  }
  plates.forEach((p) => p.classList.add('is-dissolving'));
  trackCurtainTimer(() => {
    plates.forEach((p) => {
      try {
        p.remove();
      } catch {
        /* ignore */
      }
    });
    hosts?.forEach((h) => {
      if (h.isConnected) h.classList.remove('tour-curtain-host');
    });
  }, 185);
}

async function staggerRevealElements(
  elements: HTMLElement[],
  opts: {
    staggerMs: number;
    maxStaggerItems?: number;
    fromEnd?: boolean;
    sfx?: 'key' | 'click';
    orangePulse?: boolean;
  },
  audio: TourAudioEngine,
  signal: AbortSignal,
  myEpoch: number,
): Promise<void> {
  const unique = elements.filter((el, idx) => el.isConnected && elements.indexOf(el) === idx);
  if (unique.length === 0) return;

  const limit = opts.maxStaggerItems ?? unique.length;
  let toStagger: HTMLElement[];
  let instantOthers: HTMLElement[];

  if (opts.fromEnd && unique.length > limit) {
    instantOthers = unique.slice(0, unique.length - limit);
    toStagger = unique.slice(unique.length - limit);
    // Unhide earlier scrollback immediately so scroll height stays consistent while latest items pop in
    for (const el of instantOthers) {
      el.classList.remove('tour-curtain-hidden', 'tour-curtain-collapse', 'tour-curtain-chat-mask');
    }
  } else if (unique.length > limit) {
    toStagger = unique.slice(0, limit);
    instantOthers = unique.slice(limit);
  } else {
    toStagger = unique;
    instantOthers = [];
  }

  for (let i = 0; i < toStagger.length; i++) {
    if (signal.aborted || myEpoch !== curtainEpoch) return;
    const el = toStagger[i];
    if (!el.isConnected) continue;

    const hadAnim = el.classList.contains('tour-emerge-in');
    el.classList.remove('tour-curtain-hidden', 'tour-curtain-collapse', 'tour-curtain-chat-mask', 'tour-emerge-in', 'tour-emerge-orange');
    if (hadAnim) void el.offsetWidth;
    el.classList.add('tour-emerge-in');
    if (opts.orangePulse) el.classList.add('tour-emerge-orange');

    if (opts.sfx === 'click') audio.sfxClick();
    else if (opts.sfx === 'key') audio.sfxKey();

    trackCurtainTimer(() => {
      if (el.isConnected) {
        el.classList.remove('tour-emerge-in', 'tour-emerge-orange');
      }
    }, 720);

    if (i < toStagger.length - 1 && opts.staggerMs > 0) {
      if (!(await sleep(opts.staggerMs, signal))) return;
      if (myEpoch !== curtainEpoch) return;
    }
  }

  if (!opts.fromEnd && instantOthers.length > 0 && !signal.aborted && myEpoch === curtainEpoch) {
    for (const el of instantOthers) {
      if (el.isConnected) {
        el.classList.remove('tour-curtain-hidden', 'tour-curtain-collapse', 'tour-curtain-chat-mask');
      }
    }
  }
}

/**
 * Dissolves the Rhine Lab blank-slate standby plate (180ms) and progressively materializes
 * real DOM items group-by-group right after `↵ ENTER` + `LIVE ACK`.
 */
async function revealStageCurtain(
  id: TourStageCurtainId,
  audio: TourAudioEngine,
  signal: AbortSignal,
  opts?: { delayMs?: number },
): Promise<void> {
  if (typeof document === 'undefined') return;
  const myEpoch = curtainEpoch;
  const entry = activeCurtains.get(id);

  if (!entry) {
    document.documentElement.removeAttribute(`data-tour-curtain-${id}`);
    dissolveCurtainPlates(id);
    return;
  }

  const { config, hosts } = entry;

  // Final synchronous sweep ensures every mounted element carries `.tour-curtain-hidden` BEFORE removing CSS scope
  applyCurtainDomMask(entry);
  disarmSingleCurtainObserver(id);

  if (config.keepChatMasked !== false && config.maskStreamSelectors?.length) {
    document.documentElement.setAttribute(`data-tour-chat-mask-${id}`, 'active');
  } else if (config.maskStreamSelectors?.length) {
    for (const sel of config.maskStreamSelectors) {
      document.querySelectorAll<HTMLElement>(sel).forEach((s) => s.classList.remove('tour-stream-fresh'));
    }
  }

  document.documentElement.removeAttribute(`data-tour-curtain-${id}`);
  dissolveCurtainPlates(id, hosts);
  restoreMaskedTitles(id, { flash: true });

  const startDelay = opts?.delayMs ?? config.revealStartDelayMs ?? 180;
  if (startDelay > 0) {
    if (!(await sleep(startDelay, signal)) || myEpoch !== curtainEpoch) return;
  }

  // Unhide instant-reveal auxiliary elements (e.g. group headings / stats strip)
  const extraInstant: string[] = [];
  if (id === 'curr-v01') extraInstant.push('#curr-v01 .curr-charter-meta');
  if (id === 'expl-plan') extraInstant.push('.ex-head .ex-title span', '.ex-head .ex-facts');
  if (id === 'crtv-world') {
    extraInstant.push('.cw .xp .xp-sec > header button em', '.cw-wall-head h3 em', '.cw-wall-strip');
  }
  for (const sel of [...(config.instantRevealSelectors ?? []), ...extraInstant]) {
    document.querySelectorAll<HTMLElement>(sel).forEach((el) => {
      el.classList.remove('tour-curtain-hidden', 'tour-curtain-collapse', 'tour-curtain-chat-mask');
      el.classList.add('tour-emerge-in');
      trackCurtainTimer(() => {
        if (el.isConnected) el.classList.remove('tour-emerge-in');
      }, 560);
    });
  }

  const isSyncedExploreMap = Boolean(config.maskMapMarkers || id === 'expl-plan');
  const groups: TourRevealGroup[] = [...(config.revealGroups ?? [])];
  if (id === 'crtv-world' && !groups.some((g) => g.selector.includes('.xp-row'))) {
    groups.unshift({
      selector: '.cw .xp .dv-xp-list button, .cw .xp .xp-tree .xp-row',
      staggerMs: 70,
      delayBeforeMs: 30,
      maxStaggerItems: 12,
      sfx: 'key',
      orangePulse: true,
    });
  }

  if (isSyncedExploreMap) {
    const otherGroups = groups.filter((g) => !g.selector.includes('.ex-list'));
    await Promise.all([
      revealExploreMapSynced(audio, signal, myEpoch),
      ...otherGroups.map(async (g) => {
        if (g.delayBeforeMs && g.delayBeforeMs > 0) {
          if (!(await sleep(g.delayBeforeMs, signal)) || myEpoch !== curtainEpoch) return;
        }
        const matched = Array.from(document.querySelectorAll<HTMLElement>(g.selector)).filter(
          (el) => el.getAttribute('data-tour-ephemeral') !== 'true',
        );
        await staggerRevealElements(
          matched,
          {
            staggerMs: g.staggerMs,
            maxStaggerItems: g.maxStaggerItems,
            fromEnd: g.fromEnd,
            sfx: g.sfx,
            orangePulse: g.orangePulse,
          },
          audio,
          signal,
          myEpoch,
        );
      }),
    ]);
  } else if (groups.length > 0) {
    // Launch configured stagger groups (overlapping cleanly via per-group `delayBeforeMs`)
    await Promise.all(
      groups.map(async (g) => {
        if (g.delayBeforeMs && g.delayBeforeMs > 0) {
          if (!(await sleep(g.delayBeforeMs, signal)) || myEpoch !== curtainEpoch) return;
        }
        const matched = Array.from(document.querySelectorAll<HTMLElement>(g.selector)).filter(
          (el) => el.getAttribute('data-tour-ephemeral') !== 'true',
        );
        await staggerRevealElements(
          matched,
          {
            staggerMs: g.staggerMs,
            maxStaggerItems: g.maxStaggerItems,
            fromEnd: g.fromEnd,
            sfx: g.sfx,
            orangePulse: g.orangePulse,
          },
          audio,
          signal,
          myEpoch,
        );
      }),
    );
  }

  // Safety sweep: ensure no non-chat hidden item in `hideSelectors` / `collapseSelectors` remains stuck hidden
  if (!signal.aborted && myEpoch === curtainEpoch) {
    for (const sel of [...config.hideSelectors, ...(config.collapseSelectors ?? [])]) {
      document.querySelectorAll<HTMLElement>(sel).forEach((el) => {
        if (el.classList.contains('tour-curtain-chat-mask')) return;
        el.classList.remove('tour-curtain-hidden', 'tour-curtain-collapse');
      });
    }
    if (config.keepChatMasked === false && config.maskStreamSelectors) {
      for (const sel of config.maskStreamSelectors) {
        document.querySelectorAll<HTMLElement>(sel).forEach((stream) => {
          stream.classList.remove('tour-stream-fresh');
          Array.from(stream.children).forEach((ch) => {
            if (ch instanceof HTMLElement) {
              ch.classList.remove('tour-curtain-hidden', 'tour-curtain-chat-mask');
            }
          });
          stream.scrollTo({ top: stream.scrollHeight, behavior: 'smooth' });
        });
      }
    }
  }
}

/**
 * Zero-flash auto-stagger reveal for newly mounted tab views (RSCH `02 通信` bus rows,
 * CURR `02 群研与藏书` 3 experts, ENGR `02 拍板` CHG-013 spec, ENGR `03 落地` 8 execution log rows).
 */
function armAndAutoReveal(
  cfg: TourAutoRevealConfig,
  audio: TourAudioEngine,
  signal: AbortSignal,
  scopeRoot?: ParentNode | null,
): void {
  if (typeof document === 'undefined' || !document.body) return;
  const myEpoch = curtainEpoch;
  const queryRoot = (): ParentNode =>
    scopeRoot && (!(scopeRoot instanceof Node) || scopeRoot.isConnected) ? scopeRoot : document;

  const maskMatched = (): HTMLElement[] => {
    const items = Array.from(queryRoot().querySelectorAll<HTMLElement>(cfg.selector)).filter(
      (el) => el.getAttribute('data-tour-ephemeral') !== 'true',
    );
    for (const el of items) {
      el.classList.add('tour-curtain-hidden');
    }
    return items;
  };

  let revealed = false;
  let scheduled = false;
  const obs = new MutationObserver((records) => {
    if (revealed || scheduled || myEpoch !== curtainEpoch || signal.aborted) return;
    let relevant = false;
    for (let i = 0; i < records.length; i++) {
      const n = records[i].target;
      const el = n instanceof Element ? n : n?.parentElement;
      if (el && !el.closest('.to-hud, .tl-root, .tour-beacon, .tour-spotlight-mask, [data-tour-ephemeral="true"]')) {
        relevant = true;
        break;
      }
    }
    if (!relevant) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (revealed || myEpoch !== curtainEpoch || signal.aborted) return;
      const found = maskMatched();
      if (found.length > 0) {
        revealed = true;
        // Wait 1 short tick so React commits all sibling items in the same list before staggering
        trackCurtainTimer(() => {
          if (myEpoch !== curtainEpoch || signal.aborted) {
            obs.disconnect();
            activeAutoObservers.delete(obs);
            return;
          }
          const batch = maskMatched();
          obs.disconnect();
          activeAutoObservers.delete(obs);
          void staggerRevealElements(
            batch,
            {
              staggerMs: cfg.staggerMs,
              maxStaggerItems: cfg.maxStaggerItems,
              sfx: cfg.sfx,
              orangePulse: cfg.orangePulse,
            },
            audio,
            signal,
            myEpoch,
          );
        }, 36);
      }
    });
  });

  activeAutoObservers.add(obs);
  obs.observe(document.body, { childList: true, subtree: true });

  // Safety timeout: disconnect cleanly and unhide if target view never mounted
  trackCurtainTimer(() => {
    if (!revealed) {
      revealed = true;
      obs.disconnect();
      activeAutoObservers.delete(obs);
      queryRoot()
        .querySelectorAll<HTMLElement>(cfg.selector)
        .forEach((el) => el.classList.remove('tour-curtain-hidden'));
    }
  }, Math.max(1500, cfg.waitTimeoutMs ?? 4500));
}

/**
 * Atomic, guaranteed synchronous cleanup of EVERY active Stage Curtain, MutationObserver,
 * emergence animation class, chat mask, and ephemeral blank-slate/ghost node.
 * Called unconditionally on ESC Takeover, Exit, Seek, Pause-reset, Act switch, and Unmount.
 */
function clearAllStageCurtains(opts?: { preservePreloginFrame?: boolean }): void {
  curtainEpoch++;
  orbit3dAbort?.abort();
  orbit3dAbort = null;
  operateCharAbort?.abort();
  operateCharAbort = null;
  explRehearseAbort?.abort();
  explRehearseAbort = null;

  for (const [, entry] of activeCurtains) {
    try {
      entry.observer.disconnect();
    } catch {
      /* ignore */
    }
    window.clearTimeout(entry.safetyTimer);
  }
  activeCurtains.clear();

  for (const obs of activeAutoObservers) {
    try {
      obs.disconnect();
    } catch {
      /* ignore */
    }
  }
  activeAutoObservers.clear();

  for (const tid of activeCurtainTimers) {
    window.clearTimeout(tid);
  }
  activeCurtainTimers.clear();

  if (typeof document === 'undefined') return;

  restoreMaskedTitles(undefined, { flash: false });
  clearExploreMapMask();

  const html = document.documentElement;
  for (const attr of Array.from(html.attributes)) {
    if (
      attr.name.startsWith('data-tour-curtain-') ||
      attr.name.startsWith('data-tour-chat-mask-') ||
      attr.name === 'data-tour-skillmap-mask'
    ) {
      html.removeAttribute(attr.name);
    }
  }

  const classSelector = CURTAIN_CLASSES.map((c) => `.${c}`).join(', ');
  document.querySelectorAll<HTMLElement>(classSelector).forEach((el) => {
    el.classList.remove(...CURTAIN_CLASSES);
  });

  document.querySelectorAll<SVGElement>('#curr-map-svg path, #curr-map-svg circle, #curr-ev-svg *').forEach((el) => {
    el.classList.remove('tour-sm-hidden', 'tour-sm-edge-draw');
    if (el instanceof SVGPathElement) {
      el.style.removeProperty('stroke-dasharray');
      el.style.removeProperty('stroke-dashoffset');
    }
  });

  const ephemSel = opts?.preservePreloginFrame
    ? '[data-tour-ephemeral="true"]:not([data-tour-prelogin-frame="true"])'
    : '[data-tour-ephemeral="true"]';
  document.querySelectorAll(ephemSel).forEach((node) => {
    try {
      node.remove();
    } catch {
      /* ignore */
    }
  });
}

// One-shot handoff Inbox guard: when ESC / Takeover flips `tourPlaying` from true -> false,
// `WorkbenchStudio`'s `<InboxHost autoOpen={!tourPlaying} />` may immediately auto-pop
// `.ibx-scrim` ("上线时待批准") over the newly taken-over workspace. Dismiss that single
// auto-open cleanly while preserving normal manual `收件箱` clicks afterward.
let handoffInboxCleanup: (() => void) | null = null;

function clearHandoffInboxDismissGuard(): void {
  if (handoffInboxCleanup) {
    const fn = handoffInboxCleanup;
    handoffInboxCleanup = null;
    fn();
  }
}

function armHandoffInboxDismissGuard(windowMs = 1500): void {
  clearHandoffInboxDismissGuard();
  if (typeof document === 'undefined' || !document.body) return;

  const tryDismissOnce = (): boolean => {
    const btn = document.querySelector<HTMLButtonElement>('.ibx-scrim button.ibx-later');
    if (!btn || btn.disabled) return false;
    btn.click();
    return true;
  };

  if (tryDismissOnce()) return;

  const obs = new MutationObserver(() => {
    if (tryDismissOnce()) {
      clearHandoffInboxDismissGuard();
    }
  });

  const onManualInboxClick = (e: Event) => {
    const target = e.target as Element | null;
    if (target?.closest('.ibx-open')) {
      clearHandoffInboxDismissGuard();
    }
  };

  const timer = window.setTimeout(() => {
    clearHandoffInboxDismissGuard();
  }, windowMs);

  handoffInboxCleanup = () => {
    window.clearTimeout(timer);
    try {
      obs.disconnect();
    } catch {
      /* ignore */
    }
    document.removeEventListener('pointerdown', onManualInboxClick, true);
  };

  obs.observe(document.body, { childList: true, subtree: true });
  document.addEventListener('pointerdown', onManualInboxClick, true);
}

// ---------------------------------------------------------------------------
// Walkthrough v5: Cinema Camera Focus, `↵ ENTER` Ephemeral Chat Loop,
// ENGR `03 落地` Task Flow Ribbon, and Offscreen ENGR `04 验收` Pre-Login
// ---------------------------------------------------------------------------

function resolveClipDuration(clip: TourVoClip, lang: TourLang): number {
  if (lang === 'zh') return clip.zhDurationSec;
  return lang === 'ja' ? clip.jaDurationSec : clip.durationSec;
}

let cameraFocusGen = 0;

/** Reads the exact instantaneous live GPU transform matrix on `#tour-camera-stage` (accurate even mid-transition!). */
function getLiveStageMatrix(): { scale: number; tx: number; ty: number } {
  const stage = document.getElementById('tour-camera-stage');
  if (!stage) return { scale: 1, tx: 0, ty: 0 };
  const tf = window.getComputedStyle(stage).transform;
  if (!tf || tf === 'none') return { scale: 1, tx: 0, ty: 0 };
  try {
    const m = new DOMMatrixReadOnly(tf);
    const scale = Number.isFinite(m.a) && m.a > 0.1 ? m.a : 1;
    const tx = Number.isFinite(m.e) ? m.e : 0;
    const ty = Number.isFinite(m.f) ? m.f : 0;
    return { scale, tx, ty };
  } catch {
    return { scale: 1, tx: 0, ty: 0 };
  }
}

/** Converts an element's current bounding rect back into exact unscaled (`1.0x`) stage viewport coordinates. */
function getUnscaledRect(el: Element): CameraFocusRect {
  const raw = el.getBoundingClientRect();
  const { scale, tx, ty } = getLiveStageMatrix();
  return {
    left: (raw.left - tx) / scale,
    top: (raw.top - ty) / scale,
    width: raw.width / scale,
    height: raw.height / scale,
  };
}

/** Computes safe clamped GPU zoom `(tx, ty, scale)` and post-transform cutout spotlight rect for an unscaled box. */
function applyCameraFocusOnUnscaledRect(
  uRect: CameraFocusRect,
  opts: { scale?: number; dim?: number; label?: string | null; pad?: number },
): number {
  const myGen = ++cameraFocusGen;
  const vw = window.innerWidth || 1440;
  const vh = window.innerHeight || 860;
  const reqScale = opts.scale ?? 1.24;

  let scale = 1;
  if (reqScale > 1.01) {
    const maxW = uRect.width > 24 ? (vw - 48) / uRect.width : reqScale;
    const maxH = uRect.height > 24 ? (vh - 148) / uRect.height : reqScale;
    const fit = Math.min(maxW, maxH);
    scale = Number(Math.max(1.06, Math.min(reqScale, fit > 1.06 ? fit : Math.min(reqScale, 1.18))).toFixed(3));
  }

  // Safe vertical framing avoids top-right HUD (topSafe=66) and bottom subtitles (bottomSafe=118)
  const safeCenterX = vw * 0.5;
  const safeCenterY = 66 + (vh - 66 - 118) * 0.48;
  const rawTx = scale > 1.001 ? safeCenterX - (uRect.left + uRect.width * 0.5) * scale : 0;
  const rawTy = scale > 1.001 ? safeCenterY - (uRect.top + uRect.height * 0.5) * scale : 0;

  // Strictly clamp inside stage bounds so zero empty edges ever show
  const minTx = Math.min(0, vw - vw * scale);
  const minTy = Math.min(0, vh - vh * scale);
  const tx = scale > 1.001 ? Math.round(Math.max(minTx, Math.min(0, rawTx))) : 0;
  const ty = scale > 1.001 ? Math.round(Math.max(minTy, Math.min(0, rawTy))) : 0;

  const pad = opts.pad ?? 8;
  const rawLeft = uRect.left * scale + tx - pad;
  const rawTop = uRect.top * scale + ty - pad;
  const rawRight = (uRect.left + uRect.width) * scale + tx + pad;
  const rawBottom = (uRect.top + uRect.height) * scale + ty + pad;

  const left = Math.max(6, Math.min(vw - 32, Math.round(rawLeft)));
  const top = Math.max(6, Math.min(vh - 32, Math.round(rawTop)));
  const right = Math.max(left + 24, Math.min(vw - 6, Math.round(rawRight)));
  const bottom = Math.max(top + 24, Math.min(vh - 6, Math.round(rawBottom)));

  setCameraFocus({
    active: true,
    scale,
    tx,
    ty,
    rect: { left, top, width: right - left, height: bottom - top },
    dim: opts.dim ?? 0.48,
    label: opts.label ?? null,
  });
  return myGen;
}

function clearCameraFocusSafe(): void {
  ++cameraFocusGen;
  resetCameraFocus();
}

async function performCameraFocus(
  action: Extract<TourCueAction, { type: 'camera-focus' }>,
  signal: AbortSignal,
): Promise<void> {
  if (action.reset || !action.selector) {
    clearCameraFocusSafe();
    return;
  }

  const target = await waitForElement(
    () => {
      const all = Array.from(document.querySelectorAll<HTMLElement>(action.selector!));
      const vis = all.filter(isVisible);
      return vis.find(isInViewport) ?? vis[0] ?? null;
    },
    3800,
    signal,
  );
  if (!target || signal.aborted) return;

  if (!isInViewport(target)) {
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (!(await sleep(180, signal))) return;
  }
  if (signal.aborted || !target.isConnected) return;

  const myGen = applyCameraFocusOnUnscaledRect(getUnscaledRect(target), {
    scale: action.scale ?? 1.24,
    dim: action.dim ?? 0.48,
    label: action.label ?? null,
  });

  if (action.durationMs && action.durationMs > 0) {
    if (await sleep(action.durationMs, signal)) {
      if (myGen === cameraFocusGen && !signal.aborted) {
        resetCameraFocus();
      }
    }
  }
}

/** Flashes a crisp Rhine-orange `↵ ENTER · SENT` keycap pill & ripple over the composer's send button. */
function flashEnterKeycapAndRipple(anchorEl: HTMLElement): () => void {
  const r = anchorEl.getBoundingClientRect();
  const cx = Math.max(48, Math.min(window.innerWidth - 48, r.left + r.width * 0.5));
  const cy = Math.max(32, Math.min(window.innerHeight - 24, r.top + r.height * 0.5));

  const pill = document.createElement('div');
  pill.className = 'tour-enter-pill';
  pill.setAttribute('data-tour-ephemeral', 'true');
  pill.setAttribute('data-tour-enter-pill', 'true');
  pill.setAttribute('aria-hidden', 'true');
  pill.style.left = `${Math.round(Math.max(82, Math.min(window.innerWidth - 82, cx)))}px`;
  pill.style.top = `${Math.round(Math.max(24, r.top - 34))}px`;
  const arrow = document.createTextNode('↵ ENTER ');
  const badge = document.createElement('b');
  badge.textContent = '· SENT';
  pill.appendChild(arrow);
  pill.appendChild(badge);
  document.body.appendChild(pill);

  const ripple = document.createElement('span');
  ripple.className = 'tour-enter-ripple';
  ripple.setAttribute('data-tour-ephemeral', 'true');
  ripple.setAttribute('aria-hidden', 'true');
  ripple.style.left = `${Math.round(cx)}px`;
  ripple.style.top = `${Math.round(cy)}px`;
  document.body.appendChild(ripple);

  const cleanup = () => {
    try { pill.remove(); } catch { /* ignore */ }
    try { ripple.remove(); } catch { /* ignore */ }
  };
  const timer = window.setTimeout(cleanup, 1020);
  return () => {
    window.clearTimeout(timer);
    cleanup();
  };
}

/** Appends a styled ephemeral Rhine Lab chat bubble (`data-tour-ephemeral="true"`) into a stream container. */
function appendEphemeralChatBubble(
  streamEl: HTMLElement,
  opts: { kind: 'user' | 'ai'; senderLabel: string; tagLabel: string; text: string },
): HTMLElement {
  const row = document.createElement('div');
  row.className = `tour-ephem-msg ${opts.kind === 'user' ? 'is-user' : 'is-ai'}`;
  row.setAttribute('data-tour-ephemeral', 'true');
  row.setAttribute('data-tour-ephem-role', opts.kind);

  const who = document.createElement('span');
  who.className = 'tour-ephem-who';
  who.textContent = opts.kind === 'user' ? 'YOU' : 'AI';

  const body = document.createElement('div');
  body.className = 'tour-ephem-body';

  const meta = document.createElement('div');
  meta.className = 'tour-ephem-meta';
  const sender = document.createElement('span');
  sender.textContent = opts.senderLabel;
  const tag = document.createElement('b');
  tag.textContent = opts.tagLabel;
  meta.appendChild(sender);
  meta.appendChild(tag);

  const p = document.createElement('p');
  p.textContent = opts.text;

  body.appendChild(meta);
  body.appendChild(p);
  row.appendChild(who);
  row.appendChild(body);
  streamEl.appendChild(row);
  streamEl.scrollTo({ top: streamEl.scrollHeight, behavior: 'smooth' });
  return row;
}

/**
 * Walkthrough v5 Simulated Human Causal Loop (`simulate-chat-turn`):
 * 1. Zoom (`camera-focus`) into composer (+ lower stream window) with Rhine spotlight & goal badge.
 * 2. Smoothly type `userText` into `inputSelector` (ZERO paid LLM API calls!).
 * 3. Flash `↵ ENTER · SENT` keycap pill + send-button ripple + `audio.sfxEnter()`, clear input,
 *    and immediately append ephemeral User + Instant AI Reply bubbles (`data-tour-ephemeral="true"`).
 * 4. Hold ~900ms so the viewer unmistakably reads the reply, then smoothly pull back (`scale = 1`)
 *    and spotlight `reactionSelector` (`sfxExtract`) before releasing cleanly.
 */
async function performSimulateChatTurn(
  action: Extract<TourCueAction, { type: 'simulate-chat-turn' }>,
  audio: TourAudioEngine,
  signal: AbortSignal,
): Promise<void> {
  // Auto-open collapsed docks in EXPL or CURR 04 Companion before searching
  if (action.inputSelector.includes('.exl-dock')) {
    const reopen = document.querySelector<HTMLElement>('.exl-dock-rail .exl-rail-open');
    if (reopen && isInteractive(reopen)) {
      reopen.click();
      if (!(await sleep(220, signal))) return;
    }
  }
  if (action.inputSelector.includes('curr-tutor')) {
    const collapsedRail = document.querySelector<HTMLElement>('#curr-tutor-panel[data-collapsed="1"] #curr-mt-rail');
    if (collapsedRail && isInteractive(collapsedRail)) {
      collapsedRail.click();
      if (!(await sleep(220, signal))) return;
    }
  }

  const field = await waitForElement(
    () => {
      const all = Array.from(document.querySelectorAll<HTMLElement>(action.inputSelector));
      for (const el of all) {
        if ((el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) && isInteractive(el)) {
          return el;
        }
      }
      return null;
    },
    4500,
    signal,
  );
  if (!field || !(field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement) || signal.aborted) {
    return;
  }

  const composerBox =
    field.closest<HTMLElement>('form.ad-input, .curr-chat-input, .curr-mt-foot, .enlive-scroll .rh-panel') ??
    field.parentElement ??
    field;

  const findStreamEl = (): HTMLElement | null => {
    if (action.streamSelector) {
      const explicit = Array.from(document.querySelectorAll<HTMLElement>(action.streamSelector)).find(isVisible);
      if (explicit) return explicit;
    }
    const dockStream = field.closest('aside.ad')?.querySelector<HTMLElement>('.ad-stream');
    if (dockStream && isVisible(dockStream)) return dockStream;
    const fallbacks = ['#curr-chat-scroll', '#curr-tutor-body', '.enlive-dock-col .ad-stream', 'aside.ad .ad-stream'];
    for (const sel of fallbacks) {
      const hit = document.querySelector<HTMLElement>(sel);
      if (hit && isVisible(hit)) return hit;
    }
    return null;
  };

  const streamEl = findStreamEl();
  const uComp = getUnscaledRect(composerBox);
  let sharedColumn = false;
  let focusBox: CameraFocusRect = uComp;

  if (streamEl) {
    const uStream = getUnscaledRect(streamEl);
    const overlapLeft = Math.max(uComp.left, uStream.left);
    const overlapRight = Math.min(uComp.left + uComp.width, uStream.left + uStream.width);
    const overlapRatio = (overlapRight - overlapLeft) / Math.max(1, Math.min(uComp.width, uStream.width));
    const verticalGap = uComp.top - (uStream.top + uStream.height);
    if (overlapRatio > 0.45 && verticalGap < 150 && uComp.top >= uStream.top) {
      sharedColumn = true;
      const desiredBottom = uComp.top + uComp.height;
      const desiredTop = Math.max(uStream.top, desiredBottom - Math.min(400, desiredBottom - uStream.top));
      focusBox = {
        left: Math.min(uComp.left, uStream.left),
        top: desiredTop,
        width: Math.max(uComp.left + uComp.width, uStream.left + uStream.width) - Math.min(uComp.left, uStream.left),
        height: desiredBottom - desiredTop,
      };
    }
  }

  let myCamGen = applyCameraFocusOnUnscaledRect(focusBox, {
    scale: action.zoomScale ?? 1.24,
    dim: 0.48,
    label: action.goalBadge ?? 'GOAL // OPERATOR INPUT',
  });

  let cleanupEnterFx: (() => void) | null = null;
  try {
    // Allow camera lens glide to begin framing before typing starts
    if (!(await sleep(240, signal))) return;
    if (signal.aborted || !field.isConnected) return;

    // 2. Smooth human typing into composer (native setter + input event, ZERO paid submits)
    const chars = Array.from(action.userText);
    const totalTypeMs = Math.max(550, action.typeDurationMs ?? 1650);
    const stepMs = Math.max(20, Math.floor(totalTypeMs / Math.max(1, chars.length)));
    field.focus({ preventScroll: true });
    setNativeFieldValue(field, '');

    let acc = '';
    for (let i = 0; i < chars.length; i++) {
      if (signal.aborted || !field.isConnected) return;
      acc += chars[i];
      setNativeFieldValue(field, acc);
      if (i % 2 === 0 || stepMs >= 52) {
        audio.sfxKey();
      }
      if (!(await sleep(stepMs, signal))) return;
    }

    if (!(await sleep(110, signal))) return;
    if (signal.aborted || !field.isConnected) return;

    // 3. Flash `↵ ENTER · SENT` keycap pill + click ripple + `audio.sfxEnter()`, clear input
    const sendBtn =
      composerBox.querySelector<HTMLElement>(
        'button[type="submit"], button.curr-send, button.curr-mt-send, button.is-accent, button.is-solid',
      ) ?? field;
    cleanupEnterFx = flashEnterKeycapAndRipple(sendBtn);
    audio.sfxEnter();
    setNativeFieldValue(field, '');

    // Immediately append ephemeral User + Instant AI Reply bubbles (180ms reveal!)
    const liveStream = streamEl?.isConnected ? streamEl : findStreamEl();
    if (liveStream) {
      if (!sharedColumn) {
        const uStream = getUnscaledRect(liveStream);
        const tailH = Math.min(340, uStream.height);
        myCamGen = applyCameraFocusOnUnscaledRect(
          {
            left: uStream.left,
            top: uStream.top + Math.max(0, uStream.height - tailH),
            width: uStream.width,
            height: tailH,
          },
          {
            scale: Math.min(1.22, action.zoomScale ?? 1.22),
            dim: 0.48,
            label: `${action.aiSenderLabel ?? 'AI'} // LIVE REPLY`,
          },
        );
      }

      // Remove any fresh-session standby banner right as operator hits Enter
      liveStream.querySelectorAll('[data-tour-curtain-stream-plate]').forEach((n) => {
        try {
          n.remove();
        } catch {
          /* ignore */
        }
      });

      appendEphemeralChatBubble(liveStream, {
        kind: 'user',
        senderLabel: 'OPERATOR',
        tagLabel: '↵ ENTER',
        text: action.userText,
      });

      if (!(await sleep(180, signal))) return;
      if (signal.aborted) return;

      if (liveStream.isConnected) {
        appendEphemeralChatBubble(liveStream, {
          kind: 'ai',
          senderLabel: action.aiSenderLabel ?? 'REINLAB AI',
          tagLabel: 'LIVE ACK',
          text: action.aiReplyText,
        });
        audio.sfxClick();
      }
    }

    // Trigger progressive Blank-Slate -> Real Data Emergence right after `↵ ENTER` + `LIVE ACK`!
    let revealPromise: Promise<void> | null = null;
    if (action.revealCurtainId) {
      const isFastTutor = (action.reactionHoldMs ?? 1400) < 900;
      revealPromise = revealStageCurtain(action.revealCurtainId, audio, signal, {
        delayMs: isFastTutor ? 100 : 420,
      });
    }

    // 4. Hold briefly so the viewer unmistakably reads the reply before camera pulls back to reveal emergence
    const replyHoldMs = action.revealCurtainId
      ? (action.reactionHoldMs ?? 1400) < 900
        ? 540
        : 600
      : (action.reactionHoldMs ?? 1400) < 900
        ? 840
        : 920;
    if (!(await sleep(replyHoldMs, signal))) return;
    if (signal.aborted) return;

    // 5. Smoothly pull camera lens back to `scale = 1` and spotlight `reactionSelector` (or multi-panel union)
    const effectiveHighlightSelectors =
      action.reactionHighlightSelectors && action.reactionHighlightSelectors.length > 0
        ? action.reactionHighlightSelectors
        : action.revealCurtainId === 'expl-plan'
          ? ['.ex-list', '.exl-map']
          : undefined;

    if (action.reactionSelector || effectiveHighlightSelectors?.length) {
      let focusRect: CameraFocusRect | null = null;

      if (effectiveHighlightSelectors && effectiveHighlightSelectors.length > 0) {
        const rects: CameraFocusRect[] = [];
        for (const sel of effectiveHighlightSelectors) {
          const hit = Array.from(document.querySelectorAll<HTMLElement>(sel)).find(isVisible);
          if (hit) rects.push(getUnscaledRect(hit));
        }
        if (rects.length > 0) {
          const minL = Math.min(...rects.map((r) => r.left));
          const minT = Math.min(...rects.map((r) => r.top));
          const maxR = Math.max(...rects.map((r) => r.left + r.width));
          const maxB = Math.max(...rects.map((r) => r.top + r.height));
          focusRect = { left: minL, top: minT, width: maxR - minL, height: maxB - minT };
        }
      }

      if (!focusRect && action.reactionSelector) {
        const reactEl = await waitForElement(
          () => {
            const all = Array.from(document.querySelectorAll<HTMLElement>(action.reactionSelector!));
            const vis = all.filter(isVisible);
            return vis.find(isInViewport) ?? vis[0] ?? null;
          },
          1800,
          signal,
        );
        if (reactEl && !signal.aborted) {
          if (!isInViewport(reactEl)) {
            reactEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
            if (!(await sleep(140, signal))) return;
          }
          if (reactEl.isConnected && !signal.aborted) {
            focusRect = getUnscaledRect(reactEl);
          }
        }
      }

      if (focusRect && !signal.aborted) {
        myCamGen = applyCameraFocusOnUnscaledRect(focusRect, {
          scale: 1,
          dim: action.revealCurtainId ? 0.34 : 0.42,
          label: action.reactionLabel ?? 'LIVE RESPONSE',
        });
        audio.sfxExtract();
        const holdMs = Math.max(600, action.reactionHoldMs ?? 1500);
        if (await sleep(holdMs, signal)) {
          if (myCamGen === cameraFocusGen && !signal.aborted) {
            resetCameraFocus();
          }
        }
        if (revealPromise) await revealPromise;
        return;
      }
    }

    if (revealPromise) await revealPromise;
    if (myCamGen === cameraFocusGen && !signal.aborted) {
      resetCameraFocus();
    }
  } finally {
    if (signal.aborted) {
      cleanupEnterFx?.();
      if (field.isConnected) setNativeFieldValue(field, '');
      resetCameraFocus();
    }
  }
}

/**
 * ENGR `03 落地` Post-Dispatch Live Kanban Task Flow (`engr-build-flow`):
 * - Hides the static Lane 3 `TSK-231` card initially and injects an ephemeral live-flowing
 *   `TSK-231` card inside Lane 1 (`01 执行中 · CODING & GATES`).
 * - Advances the 4-stage lifecycle ribbon + Lane 1 card status pill & orange progress bar
 *   (`QUEUED 18%` -> `CODING · 3 VUE FILES 58%` -> `BUILD H5 PASS 92%`) while opening
 *   real `阶段轨迹` & `Git Diff` below.
 * - At Stage 4 (`04 READY`), removes the Lane 1 ghost card, restores Lane 1 empty state,
 *   emerges the REAL `TSK-231` card (`100%` + `04 验收 →`) into Lane 3 (`03 待验收`) with
 *   a Rhine-orange arrival flash, and progressively stagger-reveals the real 8 `执行日志` rows!
 */
async function performEngrBuildFlow(
  action: Extract<TourCueAction, { type: 'engr-build-flow' }>,
  audio: TourAudioEngine,
  signal: AbortSignal,
): Promise<void> {
  const ids = await loadShowcaseIds();
  if (signal.aborted) return;
  const targetTaskId = action.taskId || ids?.engrTaskId || 'TSK-231';
  const targetChangeId = ids?.engrChangeId || 'CHG-013';

  const board = await waitForElement(
    () => {
      const el = document.querySelector<HTMLElement>('.enlive-board');
      return el && isVisible(el) ? el : null;
    },
    4500,
    signal,
  );
  if (!board || signal.aborted) return;

  // Locate Lane 1 (`01 执行中`) & Lane 3 (`03 待验收`) and the real `TSK-231` card (even while curtain-collapsed!)
  const lane1Head = board.querySelector<HTMLElement>('section.enlive-lane:nth-child(1) .enlive-lane-head');
  const lane3Head = board.querySelector<HTMLElement>('section.enlive-lane:nth-child(3) .enlive-lane-head');
  const lane1RealEm = lane1Head?.querySelector<HTMLElement>('em:not([data-tour-ephemeral="true"])') ?? null;
  const lane3RealEm = lane3Head?.querySelector<HTMLElement>('em:not([data-tour-ephemeral="true"])') ?? null;
  const lane1Body = board.querySelector<HTMLElement>('section.enlive-lane:nth-child(1) .enlive-lane-body');
  const lane3Body = board.querySelector<HTMLElement>('section.enlive-lane:nth-child(3) .enlive-lane-body');

  const findRealTaskCard = (): HTMLElement | null => {
    const cards = Array.from(
      board.querySelectorAll<HTMLElement>('article.enlive-card:not([data-tour-ephemeral="true"])'),
    );
    return cards.find((c) => (c.textContent ?? '').includes(targetTaskId)) ?? cards[0] ?? null;
  };
  const realTaskCard = await waitForElement(findRealTaskCard, 2500, signal);
  if (realTaskCard && realTaskCard.dataset.active !== 'true' && !signal.aborted) {
    realTaskCard.click();
    if (!(await sleep(140, signal))) return;
  }

  // Ensure static Lane 3 card & Lane 1 `.xp-empty` are collapsed cleanly even if jumped mid-act
  const lane1Empty = lane1Body?.querySelector<HTMLElement>('.xp-empty:not([data-tour-ephemeral="true"])') ?? null;
  if (realTaskCard) realTaskCard.classList.add('tour-curtain-hidden', 'tour-curtain-collapse');
  if (lane1Empty) lane1Empty.classList.add('tour-curtain-hidden', 'tour-curtain-collapse');

  // Ephemerally reflect `01` in Lane 1 header and `00` in Lane 3 header while `TSK-231` flows in Lane 1
  const lane1LiveEm = document.createElement('em');
  lane1LiveEm.className = 'tour-lane-count-live';
  lane1LiveEm.setAttribute('data-tour-ephemeral', 'true');
  lane1LiveEm.textContent = '01';
  const lane3ZeroEm = document.createElement('em');
  lane3ZeroEm.setAttribute('data-tour-ephemeral', 'true');
  lane3ZeroEm.textContent = '00';
  if (lane1Head && lane1RealEm) {
    lane1RealEm.classList.add('tour-curtain-hidden', 'tour-curtain-collapse');
    lane1Head.appendChild(lane1LiveEm);
  }
  if (lane3Head && lane3RealEm) {
    lane3RealEm.classList.add('tour-curtain-hidden', 'tour-curtain-collapse');
    lane3Head.appendChild(lane3ZeroEm);
  }

  // Extract authentic title & repo badges from real `TSK-231` card so Lane 1 ghost mirrors real data 1:1
  const realTitle =
    realTaskCard?.querySelector('.enlive-card-title')?.textContent?.trim() ||
    '商品发布页右侧出界修复';
  const realRepoBadges = realTaskCard
    ? Array.from(realTaskCard.querySelectorAll<HTMLElement>('.enlive-card-top .enlive-badge'))
        .map((b) => (b.textContent ?? '').trim())
        .filter((txt) => txt && txt !== targetTaskId && txt !== targetChangeId)
        .slice(0, 1)
    : ['admin-h5'];

  // Build ephemeral live-flowing `TSK-231` card inside Lane 1 (`01 执行中 · CODING & GATES`)
  const ghostCard = document.createElement('article');
  ghostCard.className = 'enlive-card rh-working tour-ghost-task';
  ghostCard.setAttribute('data-tour-ephemeral', 'true');
  ghostCard.setAttribute('data-tour-ghost-task', targetTaskId);
  ghostCard.setAttribute('data-active', 'true');

  const gTop = document.createElement('div');
  gTop.className = 'enlive-card-top';
  const bId = document.createElement('span');
  bId.className = 'enlive-badge is-ink';
  bId.textContent = targetTaskId;
  const bChg = document.createElement('span');
  bChg.className = 'enlive-badge is-accent';
  bChg.textContent = targetChangeId;
  gTop.appendChild(bId);
  gTop.appendChild(bChg);
  for (const rn of realRepoBadges) {
    const bRepo = document.createElement('span');
    bRepo.className = 'enlive-badge';
    bRepo.textContent = rn;
    gTop.appendChild(bRepo);
  }

  const gStatusRow = document.createElement('div');
  gStatusRow.className = 'tour-ghost-status-row';
  const gPill = document.createElement('span');
  gPill.className = 'tour-ghost-pill';
  const gPillDot = document.createElement('i');
  gPillDot.setAttribute('aria-hidden', 'true');
  const gPillTxt = document.createElement('span');
  gPillTxt.textContent = 'QUEUED';
  gPill.appendChild(gPillDot);
  gPill.appendChild(gPillTxt);
  const gPct = document.createElement('b');
  gPct.className = 'tour-ghost-pct';
  gPct.textContent = '18%';
  gStatusRow.appendChild(gPill);
  gStatusRow.appendChild(gPct);

  const gTitle = document.createElement('div');
  gTitle.className = 'enlive-card-title';
  gTitle.textContent = realTitle;

  const gProg = document.createElement('div');
  gProg.className = 'enlive-progress';
  const gProgFill = document.createElement('div');
  gProgFill.style.width = '18%';
  gProg.appendChild(gProgFill);

  const gFoot = document.createElement('div');
  gFoot.className = 'tour-ghost-foot';
  gFoot.textContent = '已签收 CHG-013，正在分配隔离工作树…';

  ghostCard.appendChild(gTop);
  ghostCard.appendChild(gStatusRow);
  ghostCard.appendChild(gTitle);
  ghostCard.appendChild(gProg);
  ghostCard.appendChild(gFoot);

  const lane3Wait = document.createElement('div');
  lane3Wait.className = 'xp-empty tour-lane3-wait';
  lane3Wait.setAttribute('data-tour-ephemeral', 'true');
  lane3Wait.textContent = `${targetTaskId} 正在 01 执行中 · 自检通过后流转至此`;

  if (lane1Body) lane1Body.appendChild(ghostCard);
  if (lane3Body) lane3Body.appendChild(lane3Wait);

  const updateGhostCard = (opts: { pill: string; pct: number; summary: string; pass?: boolean }) => {
    if (lane1Body && !ghostCard.isConnected) lane1Body.appendChild(ghostCard);
    gPillTxt.textContent = opts.pill;
    if (opts.pass) gPill.dataset.stage = 'pass';
    else delete gPill.dataset.stage;
    gProgFill.style.width = `${opts.pct}%`;
    gFoot.textContent = opts.summary;
    gPct.textContent = `${opts.pct}%`;
    ghostCard.classList.remove('is-stage-pulse');
    void ghostCard.offsetWidth;
    ghostCard.classList.add('is-stage-pulse');
  };

  // Mount sleek ephemeral Task Lifecycle Progression Ribbon directly above `.enlive-board`
  const STAGES = [
    { code: '01 DISPATCHED · 已派发', pct: 25 },
    { code: '02 RUNNING · DSH 隔离分支改码', pct: 52 },
    { code: '03 BUILD PASS · 自检通过', pct: 78 },
    { code: '04 READY · 推测试服待验收', pct: 100 },
  ] as const;

  const ribbon = document.createElement('div');
  ribbon.className = 'tour-task-flow-ribbon';
  ribbon.setAttribute('data-tour-ephemeral', 'true');
  ribbon.setAttribute('data-tour-build-ribbon', 'true');

  const head = document.createElement('div');
  head.className = 'ttf-head';
  const headLeft = document.createElement('span');
  headLeft.className = 'ttf-head-left';
  const dot = document.createElement('i');
  dot.setAttribute('aria-hidden', 'true');
  headLeft.appendChild(dot);
  headLeft.appendChild(document.createTextNode('BLUEPRINT POST-DISPATCH LIFECYCLE // 任务流转'));
  const headTask = document.createElement('span');
  headTask.className = 'ttf-head-task';
  headTask.textContent = `${targetTaskId} // ${targetChangeId} · 7ac11f23 (3 Vue files +70/-11)`;
  head.appendChild(headLeft);
  head.appendChild(headTask);

  const track = document.createElement('div');
  track.className = 'ttf-track';
  const fill = document.createElement('div');
  fill.className = 'ttf-track-fill';
  track.appendChild(fill);

  const stepsWrap = document.createElement('div');
  stepsWrap.className = 'ttf-steps';
  const stepEls: HTMLElement[] = STAGES.map((st, idx) => {
    const item = document.createElement('div');
    item.className = 'ttf-step';
    item.dataset.stageIdx = String(idx);
    const sdot = document.createElement('i');
    sdot.className = 'ttf-step-dot';
    sdot.setAttribute('aria-hidden', 'true');
    const txt = document.createElement('span');
    txt.textContent = st.code;
    item.appendChild(sdot);
    item.appendChild(txt);
    stepsWrap.appendChild(item);
    return item;
  });

  ribbon.appendChild(head);
  ribbon.appendChild(track);
  ribbon.appendChild(stepsWrap);

  const setStage = (activeIdx: number) => {
    ribbon.dataset.activeStage = String(activeIdx);
    fill.style.width = `${STAGES[activeIdx]?.pct ?? 100}%`;
    stepEls.forEach((el, i) => {
      el.dataset.state = i < activeIdx ? 'done' : i === activeIdx ? 'active' : 'pending';
    });
  };
  setStage(0);

  board.parentElement?.insertBefore(ribbon, board);

  const totalMs = Math.max(4200, action.durationMs ?? 7400);
  const stepBudget = Math.floor(totalMs / 4);
  const inspectorEl =
    board.nextElementSibling instanceof HTMLElement ? board.nextElementSibling : null;

  const clickInspectorTab = (label: string): HTMLElement | null => {
    const root = inspectorEl ?? board.parentElement ?? document;
    const btns = Array.from(root.querySelectorAll<HTMLElement>('.enlive-bar-right > button'));
    const hit = btns.find((b) => isInteractive(b) && (b.textContent ?? '').trim() === label) ?? null;
    if (hit) hit.click();
    return hit;
  };

  const restoreRealLane3Card = () => {
    try { ghostCard.remove(); } catch { /* ignore */ }
    try { lane3Wait.remove(); } catch { /* ignore */ }
    try { lane1LiveEm.remove(); } catch { /* ignore */ }
    try { lane3ZeroEm.remove(); } catch { /* ignore */ }
    if (lane1RealEm && lane1RealEm.isConnected) {
      lane1RealEm.classList.remove('tour-curtain-hidden', 'tour-curtain-collapse');
    }
    if (lane3RealEm && lane3RealEm.isConnected) {
      lane3RealEm.classList.remove('tour-curtain-hidden', 'tour-curtain-collapse');
    }
    if (action.revealCurtainId) {
      disarmSingleCurtainObserver(action.revealCurtainId);
      document.documentElement.removeAttribute(`data-tour-curtain-${action.revealCurtainId}`);
    } else {
      disarmSingleCurtainObserver('engr-build');
      document.documentElement.removeAttribute('data-tour-curtain-engr-build');
    }
    if (lane1Empty && lane1Empty.isConnected) {
      lane1Empty.classList.remove('tour-curtain-hidden', 'tour-curtain-collapse');
    }
    const cardToReveal = realTaskCard?.isConnected ? realTaskCard : findRealTaskCard();
    if (cardToReveal) {
      cardToReveal.classList.remove('tour-curtain-hidden', 'tour-curtain-collapse');
      void cardToReveal.offsetWidth;
      cardToReveal.classList.add('tour-emerge-in', 'tour-arrival-flash');
      trackCurtainTimer(() => {
        if (cardToReveal.isConnected) {
          cardToReveal.classList.remove('tour-emerge-in', 'tour-arrival-flash');
        }
      }, 960);
    }
  };

  const unionRectOf = (els: Array<HTMLElement | null>): CameraFocusRect => {
    const rects = els.filter((e): e is HTMLElement => Boolean(e && isVisible(e))).map(getUnscaledRect);
    if (rects.length === 0) return getUnscaledRect(board);
    const minL = Math.min(...rects.map((r) => r.left));
    const minT = Math.min(...rects.map((r) => r.top));
    const maxR = Math.max(...rects.map((r) => r.left + r.width));
    const maxB = Math.max(...rects.map((r) => r.top + r.height));
    return { left: minL, top: minT, width: maxR - minL, height: maxB - minT };
  };

  let myCamGen = 0;
  let restoredToLane3 = false;
  try {
    // Stage 01: Dispatched -> `TSK-231` live in Lane 1 (`QUEUED · 18%`)
    myCamGen = applyCameraFocusOnUnscaledRect(unionRectOf([ribbon, board]), {
      scale: 1,
      dim: 0.28,
      label: action.beaconLabel ?? '01 DISPATCHED · TSK-231 IN LANE 01',
    });
    audio.sfxClick();
    if (!(await sleep(Math.round(stepBudget * 0.78), signal))) return;

    // Stage 02: Running -> Lane 1 advances (`CODING · 3 VUE FILES · 58%`) + open `阶段轨迹` below!
    setStage(1);
    updateGhostCard({
      pill: 'CODING · 3 VUE FILES',
      pct: 58,
      summary: 'DSH 隔离分支改码：3 个 Vue 视图 (+70/-11)',
    });
    const traceBtn = clickInspectorTab('阶段轨迹');
    if (traceBtn) pulseTourBeacon(traceBtn, '阶段轨迹 · 3 MILESTONES', 900);
    audio.sfxClick();
    // Frame ribbon + 3-lane board + inspector cleanly with zero label overlap
    myCamGen = applyCameraFocusOnUnscaledRect(unionRectOf([ribbon, board, inspectorEl]), {
      scale: 1,
      dim: 0.26,
      label: '02 RUNNING · CODING 3 VUE FILES (58%)',
    });
    if (!(await sleep(Math.max(950, Math.round(stepBudget * 0.96)), signal))) return;

    // Stage 03: Build Pass -> Lane 1 advances (`BUILD H5 PASS · 92%`) + open `Git Diff` below!
    setStage(2);
    updateGhostCard({
      pill: 'BUILD H5 PASS',
      pct: 92,
      summary: 'build_h5 自检零报错 · 7ac11f23 待推测试服',
      pass: true,
    });
    const diffBtn = clickInspectorTab('Git Diff');
    if (diffBtn) pulseTourBeacon(diffBtn, 'GIT DIFF · 7ac11f23', 800);
    audio.sfxShutter();
    myCamGen = applyCameraFocusOnUnscaledRect(unionRectOf([ribbon, board, inspectorEl]), {
      scale: 1,
      dim: 0.26,
      label: '03 BUILD PASS · GIT DIFF (+70/-11 · 92%)',
    });
    if (!(await sleep(Math.max(820, Math.round(stepBudget * 0.8)), signal))) return;

    // Stage 04: Ready for UAT -> Lane 1 ghost removed, REAL `TSK-231` card emerges in Lane 3 (`100%` + `04 验收 →`)
    // AND real 8 `执行日志` rows stream in progressively (`120ms` each)!
    setStage(3);
    restoreRealLane3Card();
    restoredToLane3 = true;
    audio.sfxExtract();

    // Release spotlight dimmer so BOTH Lane 3 arrived card & streaming `执行日志` are crystal clear
    if (myCamGen === cameraFocusGen) {
      resetCameraFocus();
    }

    // Arm zero-flash stagger reveal on the 8 real `执行日志` rows right BEFORE clicking `执行日志`
    const logStaggerMs = action.logStaggerMs ?? 120;
    armAndAutoReveal(
      {
        selector: '.enlive-scroll > div > div:not(.xp-empty)',
        staggerMs: logStaggerMs,
        maxStaggerItems: 10,
        sfx: 'key',
        orangePulse: true,
        waitTimeoutMs: 2200,
      },
      audio,
      signal,
      inspectorEl,
    );

    const logsBtn = clickInspectorTab('执行日志');
    if (logsBtn) pulseTourBeacon(logsBtn, '执行日志 · LIVE STREAMING TELEMETRY', 1100);
    audio.sfxClick();

    // Let all 8 log rows visibly pour in (~960ms) before spotlighting `04 验收 →`
    if (!(await sleep(Math.max(1050, logStaggerMs * 8 + 160), signal))) return;
    if (signal.aborted) return;

    const verifyJumpBtn =
      findButtonByText('04 验收', '.enlive-board') ??
      findTabByLabel('验收', '.en-tabs');
    if (verifyJumpBtn && !signal.aborted) {
      pulseTourBeacon(verifyJumpBtn, '04 验收 → READY', 1400);
      audio.sfxResolve();
      await sleep(Math.max(700, Math.round(stepBudget * 0.6)), signal);
    }
  } finally {
    if (!restoredToLane3) {
      restoreRealLane3Card();
    }
    if (signal.aborted) {
      try {
        ribbon.remove();
      } catch {
        /* ignore */
      }
      resetCameraFocus();
    } else if (myCamGen === cameraFocusGen) {
      resetCameraFocus();
    }
  }
}

// ---------------------------------------------------------------------------
// Bulletproof Cold-Browser Admin Auth & Offscreen Pre-Login (`04 验收`)
// ---------------------------------------------------------------------------

let engrPreloginInflight: Promise<boolean> | null = null;

function isIframeElVisible(win: Window, el: Element | null, ignoreRectSize = false): el is HTMLElement {
  if (!el || el.nodeType !== 1) return false;
  try {
    const cs = win.getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0.05) return false;
    if (ignoreRectSize) return true;
    const r = el.getBoundingClientRect();
    return r.width > 4 && r.height > 4;
  } catch {
    return false;
  }
}

function findIframePasswordInput(doc: Document, win: Window, ignoreRectSize = false): HTMLInputElement | null {
  const preferred = doc.querySelector<HTMLInputElement>('input.uni-input-input[type="password"]');
  if (preferred && isIframeElVisible(win, preferred, ignoreRectSize)) return preferred;
  const inputs = Array.from(doc.querySelectorAll<HTMLInputElement>('input[type="password"]'));
  return inputs.find((el) => isIframeElVisible(win, el, ignoreRectSize)) ?? null;
}

function hasAdminAuthStorageToken(win: Window): boolean {
  try {
    const exact = win.localStorage.getItem('admin_console_session');
    if (exact && exact.includes('accessToken')) {
      const parsed = JSON.parse(exact) as { accessToken?: string };
      if (typeof parsed?.accessToken === 'string' && parsed.accessToken.length > 10) return true;
    }
  } catch {
    /* fall through */
  }
  try {
    const keys = ['token', 'access_token', 'admin_token', 'uni_id_token', 'Authorization', 'auth_token'];
    for (const k of keys) {
      const v = win.localStorage.getItem(k);
      if (v && v.length > 10 && v !== '{}' && v !== 'null' && v !== '""') return true;
    }
  } catch {
    /* ignore storage access */
  }
  return false;
}

function hasAdminDashboardDom(doc: Document, win: Window): boolean {
  const hash = win.location?.hash || '';
  if (/login|signin/i.test(hash) || doc.title === '登录') return false;
  if (doc.querySelector('input[type="password"]')) return false;
  // Exact auth-ready DOM signals confirmed for `/t/eng2_d2fecb68/admin/`
  if (doc.querySelector('.ac-topbar-title') && doc.querySelectorAll('.ac-nav-label').length > 0) {
    return true;
  }
  const hasRealHashRoute =
    hash.includes('/pages/workspace/index') ||
    hash.includes('/pages/product/') ||
    (hash.length > 6 && !/login|signin/i.test(hash));
  if (!hasRealHashRoute) return false;
  return (doc.body?.innerText || '').trim().length > 24 && hasAdminAuthStorageToken(win);
}

/**
 * Waits up to `maxMs` specifically for EITHER:
 *  (a) Vue-mounted `input[type="password"]` (login screen ready), OR
 *  (b) Real authenticated admin dashboard DOM (NOT an empty Vue boot shell!).
 */
async function waitForAdminAuthState(
  iframe: HTMLIFrameElement,
  maxMs: number,
  signal: AbortSignal,
  opts?: { ignoreRectSize?: boolean },
): Promise<
  | { status: 'login'; doc: Document; win: Window; pwdInput: HTMLInputElement }
  | { status: 'authenticated'; doc: Document; win: Window }
  | { status: 'unknown'; doc: Document | null; win: Window | null }
> {
  const ignoreRect = Boolean(opts?.ignoreRectSize);
  const deadline = performance.now() + maxMs;
  let authConfirmTicks = 0;
  let loginWithTokenTicks = 0;

  while (!signal.aborted && performance.now() < deadline) {
    try {
      const doc = iframe.contentDocument;
      const win = iframe.contentWindow;
      if (doc && win && doc.body) {
        const pwd = findIframePasswordInput(doc, win, ignoreRect);
        if (pwd) {
          authConfirmTicks = 0;
          // If pre-login already saved a token, allow ~480ms for uni-app `#/` to auto-redirect to workspace before re-submitting
          if (hasAdminAuthStorageToken(win) && loginWithTokenTicks < 3) {
            loginWithTokenTicks++;
          } else {
            return { status: 'login', doc, win, pwdInput: pwd };
          }
        } else {
          loginWithTokenTicks = 0;
        }
        const hash = win.location?.hash || '';
        const onLoginHash = /login|signin/i.test(hash) || doc.title === '登录';
        if (!pwd && !onLoginHash && doc.readyState === 'complete' && hasAdminDashboardDom(doc, win)) {
          // Confirm across 2 consecutive polls (~260ms) so Vue boot redirect to `#/pages/login` never tricks us!
          authConfirmTicks++;
          if (authConfirmTicks >= 2 || hasAdminAuthStorageToken(win)) {
            return { status: 'authenticated', doc, win };
          }
        } else {
          authConfirmTicks = 0;
        }
      }
    } catch {
      /* ignore transient frame navigation */
    }
    if (!(await sleep(160, signal))) {
      return { status: 'unknown', doc: null, win: null };
    }
  }

  try {
    const doc = iframe.contentDocument;
    const win = iframe.contentWindow;
    if (doc && win) {
      const pwd = findIframePasswordInput(doc, win, ignoreRect);
      if (pwd) return { status: 'login', doc, win, pwdInput: pwd };
      if (!/login|signin/i.test(win.location?.hash || '') && hasAdminDashboardDom(doc, win)) {
        return { status: 'authenticated', doc, win };
      }
      return { status: 'unknown', doc, win };
    }
  } catch {
    /* ignore */
  }
  return { status: 'unknown', doc: null, win: null };
}

/**
 * Fetches loopback verify credentials (ZERO hardcoded secrets, ZERO console output),
 * fills username & password via iframe prototype setter + input events, submits,
 * and waits until `#/pages/login` disappears and authenticated admin dashboard mounts!
 */
async function autoLoginAdminIframe(
  iframe: HTMLIFrameElement,
  projectId: string,
  signal: AbortSignal,
  opts?: { visual?: boolean; ignoreRectSize?: boolean; audio?: TourAudioEngine },
): Promise<boolean> {
  const ignoreRect = Boolean(opts?.ignoreRectSize);
  const visual = Boolean(opts?.visual);

  try {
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
    if (!credRes.ok || signal.aborted) return false;
    const cred = (await credRes.json()) as {
      available?: boolean;
      username?: string;
      password?: string;
    };
    if (!cred?.available || !cred.username || !cred.password) return false;

    const curDoc = iframe.contentDocument;
    const curWin = iframe.contentWindow;
    if (!curDoc || !curWin) return false;

    const curPwd = findIframePasswordInput(curDoc, curWin, ignoreRect);
    if (!curPwd) {
      return !/login|signin/i.test(curWin.location?.hash || '') && hasAdminDashboardDom(curDoc, curWin);
    }

    const curUser =
      (curDoc.querySelector<HTMLInputElement>('input.uni-input-input[type="text"]') &&
      isIframeElVisible(curWin, curDoc.querySelector('input.uni-input-input[type="text"]'), ignoreRect)
        ? curDoc.querySelector<HTMLInputElement>('input.uni-input-input[type="text"]')
        : null) ??
      Array.from(
        curDoc.querySelectorAll<HTMLInputElement>(
          'input[type="text"], input[type="email"], input[type="tel"], input:not([type])',
        ),
      ).find((el) => el !== curPwd && isIframeElVisible(curWin, el, ignoreRect));

    if (visual) {
      pulseTourBeacon(iframe, 'AUTO-LOGIN · LIVE ADMIN', 1600);
    }

    if (curUser) {
      curUser.focus();
      if (visual && opts?.audio) {
        const uChars = Array.from(cred.username);
        const uStep = Math.max(24, Math.floor(380 / Math.max(1, uChars.length)));
        let acc = '';
        for (const ch of uChars) {
          if (signal.aborted) return false;
          acc += ch;
          setIframeInputValue(curWin, curUser, acc);
          opts.audio.sfxKey();
          if (!(await sleep(uStep, signal))) return false;
        }
      } else {
        setIframeInputValue(curWin, curUser, cred.username);
      }
    }

    curPwd.focus();
    setIframeInputValue(curWin, curPwd, cred.password);
    if (!(await sleep(160, signal))) return false;

    const exactSubmit = curDoc.querySelector<HTMLElement>('uni-button.login-submit');
    const submitBtn =
      (exactSubmit && isIframeElVisible(curWin, exactSubmit, ignoreRect) ? exactSubmit : null) ??
      Array.from(
        curDoc.querySelectorAll<HTMLElement>(
          'button[type="submit"], button, uni-button, [role="button"], .uni-button',
        ),
      ).find(
        (el) =>
          isIframeElVisible(curWin, el, ignoreRect) &&
          /登录|登入|Sign\s*in|Log\s*in|提交|进入/i.test(el.textContent || ''),
      );

    if (visual) opts?.audio?.sfxClick();
    if (submitBtn) {
      submitBtn.click();
    } else {
      const Evt = (curWin as unknown as { KeyboardEvent?: typeof KeyboardEvent }).KeyboardEvent ?? KeyboardEvent;
      curPwd.dispatchEvent(new Evt('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
    }

    // Wait up to 6.5s for login form to disappear AND `admin_console_session` + dashboard shell to mount
    const loginDeadline = performance.now() + 6500;
    while (!signal.aborted && performance.now() < loginDeadline) {
      if (!(await sleep(200, signal))) return false;
      try {
        const d2 = iframe.contentDocument;
        const w2 = iframe.contentWindow;
        if (!d2 || !w2) continue;
        const stillLogin =
          /login|signin/i.test(w2.location?.hash || '') ||
          d2.title === '登录' ||
          Boolean(findIframePasswordInput(d2, w2, ignoreRect));
        if (!stillLogin && hasAdminAuthStorageToken(w2) && hasAdminDashboardDom(d2, w2)) {
          await sleep(220, signal);
          return true;
        }
      } catch {
        /* ignore during redirect */
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Silent offscreen same-origin pre-login (`engr-prelogin`) before `04 验收` ever opens:
 * Mounts a hidden offscreen iframe (`920x700` at `left:-9999px; opacity:0; pointer-events:none`)
 * to `/t/eng2_d2fecb68/admin/`, waits up to 9s specifically for EITHER authenticated admin shell
 * (`.ac-topbar-title` + `.ac-nav-label` + `localStorage['admin_console_session']`) OR Vue-mounted
 * `input.uni-input-input[type="password"]`, logs in silently if needed, and removes the iframe cleanly.
 */
async function performEngrPrelogin(
  action: Extract<TourCueAction, { type: 'engr-prelogin' }>,
  signal: AbortSignal,
): Promise<boolean> {
  if (!liveBackend || !isTourLiveShowcase() || typeof document === 'undefined') return false;
  if (engrPreloginInflight) return engrPreloginInflight;
  // Fast-path: if valid `admin_console_session` already exists in same-origin localStorage, skip redundant boot
  if (hasAdminAuthStorageToken(window)) return true;

  const task = (async () => {
    const ids = await loadShowcaseIds();
    if (signal.aborted) return false;
    const projectId = ids?.engrProjectId || 'eng2_d2fecb68';
    const surfaceId = action.surfaceId || 'admin';
    const url = `/t/${encodeURIComponent(projectId)}/${encodeURIComponent(surfaceId)}/`;

    const iframe = document.createElement('iframe');
    iframe.setAttribute('data-tour-ephemeral', 'true');
    iframe.setAttribute('data-tour-prelogin-frame', 'true');
    iframe.setAttribute('aria-hidden', 'true');
    iframe.tabIndex = -1;
    // Give full desktop dimensions offscreen so uni-app renders desktop login/workspace & rect checks succeed
    iframe.style.cssText =
      'width:920px;height:700px;position:fixed;left:-9999px;top:0;opacity:0;pointer-events:none;border:0;';
    iframe.src = url;
    document.body.appendChild(iframe);

    try {
      const authState = await waitForAdminAuthState(iframe, 9000, signal, { ignoreRectSize: false });
      if (signal.aborted) return false;
      if (authState.status === 'authenticated') return true;
      if (authState.status === 'login') {
        return await autoLoginAdminIframe(iframe, projectId, signal, {
          visual: false,
          ignoreRectSize: false,
        });
      }
      return false;
    } finally {
      try {
        iframe.remove();
      } catch {
        /* ignore */
      }
    }
  })().finally(() => {
    engrPreloginInflight = null;
  });

  engrPreloginInflight = task;
  return task;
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
      let lastEmitAt = t0 - 100;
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
        if (p >= 1 || now - lastEmitAt >= 65) {
          const e = easeInOutCubic(p);
          const arcY = Math.sin(p * Math.PI) * 12;
          lastX = startX + dx * e;
          lastY = startY + dy * e + arcY;
          target.dispatchEvent(makeEvt('pointermove', lastX, lastY, 1));
          lastEmitAt = now;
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
    if (target.isConnected) {
      target.dispatchEvent(makeEvt('pointerup', lastX, lastY, 0));
    }
  }
}

function findTuneSliderByLabel(labelText: string): HTMLInputElement | null {
  const labels = Array.from(document.querySelectorAll<HTMLLabelElement>('aside.lv-side label.lv-tune'));
  for (const lbl of labels) {
    const head = (lbl.querySelector('span')?.textContent ?? '').trim();
    if (!head.startsWith(labelText)) continue;
    const inp = lbl.querySelector<HTMLInputElement>('input[type="range"]');
    if (inp && isVisible(inp) && !inp.disabled) return inp;
  }
  return null;
}

/** Smoothly sweeps a 0..359° circular angle range slider across continuous signed degree offsets (no jump across 0°/360°!). */
async function smoothSweepAngleSlider(
  slider: HTMLInputElement,
  originDeg: number,
  offsetWaypoints: number[],
  totalMs: number,
  signal: AbortSignal,
  minIntervalMs = 80,
): Promise<void> {
  if (offsetWaypoints.length < 2 || signal.aborted || !slider.isConnected) return;
  const segments = offsetWaypoints.length - 1;
  const dur = Math.max(300, totalMs);
  const throttle = Math.max(16, minIntervalMs);
  const wrap = (deg: number) => ((Math.round(deg) % 360) + 360) % 360;

  let lastApplied = Number(slider.value);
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
        const fromOff = offsetWaypoints[segIdx];
        const toOff = offsetWaypoints[segIdx + 1];
        const cur = wrap(originDeg + fromOff + (toOff - fromOff) * easeInOutCubic(localP));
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
 * Drives EXPL extended coastal rehearsal (`▶ 预演`) smoothly across >= 3-4 distinct stops
 * (`TARGET 01 → 02 → 03 → 04`) within the ~14.6s rehearsal window by advancing once each stop's
 * confirmation card has dwelled cleanly (~1.95s) after arrival.
 */
async function driveExploreRehearsalStops(
  audio: TourAudioEngine,
  parentSignal: AbortSignal,
): Promise<void> {
  explRehearseAbort?.abort();
  const ctrl = new AbortController();
  explRehearseAbort = ctrl;
  const onParentAbort = () => ctrl.abort();
  parentSignal.addEventListener('abort', onParentAbort, { once: true });
  const sig = ctrl.signal;

  const startedAt = performance.now();
  const MAX_DRIVE_MS = 14200;
  let lastTarget = '';
  let targetSeenAt = 0;
  let advances = 0;
  let skippedOverview = false;

  try {
    while (!sig.aborted && performance.now() - startedAt < MAX_DRIVE_MS) {
      if (!(await sleep(140, sig))) return;
      const elapsed = performance.now() - startedAt;
      const trigger = document.querySelector<HTMLElement>('[data-tour-action="expl-rehearse"], .exl-rehearse-trigger');
      if (trigger && !trigger.classList.contains('is-on') && elapsed > 1200) {
        return;
      }

      const cardTarget =
        document.querySelector<HTMLElement>('aside.exl-mi-card .exl-mi-code span')?.textContent?.trim() ?? '';

      // Exit `overview` smoothly after ~850ms via LiveMap's built-in ArrowRight handler (saves ~2.2s)
      if (!cardTarget && !skippedOverview && elapsed >= 850) {
        skippedOverview = true;
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        continue;
      }
      if (!cardTarget) continue;

      if (cardTarget !== lastTarget) {
        lastTarget = cardTarget;
        targetSeenAt = performance.now();
        continue;
      }

      if (advances < 4 && performance.now() - targetSeenAt >= 1050) {
        const nextBtn = document.querySelector<HTMLButtonElement>(
          'aside.exl-mi-card .exl-mi-nav button[title*="下一站"]',
        );
        if (nextBtn && !nextBtn.disabled && isInteractive(nextBtn)) {
          advances++;
          targetSeenAt = performance.now() + 99999; // wait for next target label before counting again
          audio.sfxClick();
          nextBtn.click();
        }
      }
    }
  } finally {
    parentSignal.removeEventListener('abort', onParentAbort);
    if (explRehearseAbort === ctrl) explRehearseAbort = null;
  }
}

/**
 * CRTV Shot 06 live operator choreography (Walkthrough v6 dramatic left-stage + 16:9 PiP fix):
 * Stays directly in `编辑视角` @ 0s (skips `previewFirstMs` when `animateCameraControls: true` so it NEVER
 * spills past `@31.6s select-shot 8`), frames the full exhibition hall + orange camera frustum + actor via
 * `看全部` (`vp.current.fit()`) + crisp orbit, opens `精调参数`, and visibly sweeps ALL FIVE real LiveVideo sliders:
 *   1. `机位高度` (vertical boom)
 *   2. `看向高度` (vertical tilt)
 *   3. `左右朝向` (horizontal pan)
 *   4. `视场角` (telephoto ↔ wide zoom)
 *   5. Character `朝向` (+135° spin)
 * Restores all touched sliders atomically in `finally` ONLY if still on the same shot (zero cross-shot leak!).
 */
async function performOperateCharacter(
  opts: {
    durationMs: number;
    deltaDeg: number;
    previewFirstMs?: number;
    animateCameraControls?: boolean;
    cameraHeightRange?: [number, number];
    lookHeightRange?: [number, number];
    fovRange?: [number, number];
    beaconLabel?: string;
  },
  audio: TourAudioEngine,
  signal: AbortSignal,
): Promise<void> {
  operateCharAbort?.abort();
  const localCtrl = new AbortController();
  operateCharAbort = localCtrl;
  const onParentAbort = () => localCtrl.abort();
  signal.addEventListener('abort', onParentAbort, { once: true });
  const opSig = localCtrl.signal;

  const runCameraControls = opts.animateCameraControls !== false;
  // Tie hard deadline to Act 5's `@31.6s select-shot 8` boundary when in Act 5 (or `opts.durationMs`),
  // guaranteeing Shot 6 always completes & closes >= 1.2s BEFORE Shot 8!
  const tourNow = getTourState();
  const actLocalSec =
    tourNow.actCode === 'CRTV' ? Math.max(0, tourNow.elapsedSec - 150) : null;
  const maxAllowedMs =
    runCameraControls && actLocalSec !== null && actLocalSec < 30.6
      ? Math.max(3600, Math.min(7200, Math.round((30.6 - actLocalSec) * 1000)))
      : Math.min(Math.max(4000, opts.durationMs), 6400);
  const hardDeadline = performance.now() + maxAllowedMs;
  const msLeft = () => Math.max(0, hardDeadline - performance.now());

  const getActiveShotKey = (): string | null => {
    const activeLi =
      document.querySelector<HTMLElement>('.lv-shots li[data-on="true"]') ??
      document.querySelector<HTMLElement>('.lv-shots li button[aria-current="true"]')?.closest<HTMLElement>('li') ??
      null;
    const placeSel = document.querySelector<HTMLSelectElement>('select.lv-place-sel')?.selectedOptions?.[0]?.textContent?.trim() ?? '';
    return activeLi?.getAttribute('data-tour-shot') ?? (placeSel || null);
  };

  // Optional brief 3D preview ONLY for non-camera-control legacy cues; skip when `animateCameraControls` is true
  // so Shot 6 stays locked in `编辑视角` @ 0s and completes all 5 sweeps well before `@31.6s select-shot 8`!
  if (!runCameraControls && opts.previewFirstMs && opts.previewFirstMs > 0) {
    const playBtn = await waitForElement(
      () => {
        const btns = Array.from(document.querySelectorAll<HTMLElement>('.lv-bar button.rh-btn'));
        return btns.find((b) => isInteractive(b) && (b.textContent ?? '').trim() === '▶ 预演') ?? null;
      },
      1400,
      opSig,
    );
    if (playBtn && !opSig.aborted) {
      pulseTourBeacon(playBtn, '3D PREVIEW', Math.min(1200, opts.previewFirstMs));
      audio.sfxClick();
      playBtn.click();
      await sleep(opts.previewFirstMs, opSig);
      const pauseBtn = Array.from(document.querySelectorAll<HTMLElement>('.lv-bar button.rh-btn')).find(
        (b) => isInteractive(b) && (b.textContent ?? '').trim() === '暂停',
      );
      if (pauseBtn) pauseBtn.click();
      if (opSig.aborted) return;
      await sleep(80, opSig);
    }
  }

  // Wait for Shot 6 (`中华海洋文明`) to finish switching BEFORE framing or grabbing sliders
  // (avoids racing with `@21.8s select-shot 6` when Shot 1 GLB was still settling!)
  if (runCameraControls && !opSig.aborted) {
    await waitForElement(
      () => {
        const sel = document.querySelector<HTMLSelectElement>('select.lv-place-sel');
        const txt = sel?.selectedOptions?.[0]?.textContent ?? '';
        if (txt.includes('中华海洋文明')) return sel;
        const shot6Active = document.querySelector<HTMLElement>('.lv-shots li[data-tour-shot="6"][data-on="true"]');
        return shot6Active;
      },
      1600,
      opSig,
    );
    if (opSig.aborted) {
      signal.removeEventListener('abort', onParentAbort);
      if (operateCharAbort === localCtrl) operateCharAbort = null;
      return;
    }
  }

  ensureCreative3dEditorMode();

  // Open embedded inspector drawer (`精调参数`) immediately if closed
  const inspectorBtn = await waitForElement(
    () => {
      const tagged = document.querySelector<HTMLElement>('[data-tour-action="crtv-inspector"]');
      if (tagged && isInteractive(tagged)) return tagged;
      return findButtonByText('精调参数', '.lv-bar');
    },
    1600,
    opSig,
  );
  if (inspectorBtn && inspectorBtn.getAttribute('aria-pressed') !== 'true' && !opSig.aborted) {
    pulseTourBeacon(inspectorBtn, 'INSPECTOR', 600);
    audio.sfxClick();
    inspectorBtn.click();
    if (!(await sleep(140, opSig))) return;
  }

  // Ensure `编辑视角` + `0s` so BOTH main 3D stage AND 16:9 PiP are visible and sliders are unlocked
  ensureCreative3dEditorMode();
  const resetZeroBtn = document.querySelector<HTMLElement>('.lv-lockhint button');
  if (resetZeroBtn && isInteractive(resetZeroBtn) && !opSig.aborted) {
    resetZeroBtn.click();
    if (!(await sleep(90, opSig))) return;
  }

  // Frame the full Shot 6 exhibition hall + orange camera frustum + actor via fast `看全部` (`vp.current.fit()`)
  // (avoids burning ~2s on pointer-drag orbit in software WebGL so all 5 sliders sweep crisply!)
  if (runCameraControls && !opSig.aborted && msLeft() > 3600) {
    const moreBtn = document.querySelector<HTMLElement>('.lv-more button[aria-label="更多操作"]');
    if (moreBtn && isInteractive(moreBtn)) {
      moreBtn.click();
      if (await sleep(50, opSig)) {
        const fitBtn = Array.from(document.querySelectorAll<HTMLElement>('.lv-more-menu button[role="menuitem"]')).find(
          (b) => isInteractive(b) && (b.textContent ?? '').includes('看全部'),
        );
        if (fitBtn) {
          fitBtn.click();
          await sleep(60, opSig);
        } else if (moreBtn.getAttribute('aria-expanded') === 'true') {
          moreBtn.click();
        }
      }
    }
  }

  // Wait for inspector range sliders to mount (capped to remaining deadline)
  await waitForElement(
    () => {
      const anyRange = document.querySelector<HTMLInputElement>('aside.lv-side .lv-tunes input[type="range"]');
      return anyRange && isVisible(anyRange) && !anyRange.disabled ? anyRange : null;
    },
    Math.min(1400, Math.max(350, msLeft() - 1000)),
    opSig,
  );
  if (opSig.aborted || msLeft() < 550) {
    signal.removeEventListener('abort', onParentAbort);
    if (operateCharAbort === localCtrl) operateCharAbort = null;
    return;
  }

  const startShotKey = getActiveShotKey();

  const camHeightSlider = findTuneSliderByLabel('机位高度');
  const lookHeightSlider = findTuneSliderByLabel('看向高度');
  const camYawSlider =
    (document.querySelector<HTMLInputElement>('input[type="range"][data-tour-tune="cam-yaw"]') &&
    isVisible(document.querySelector('input[type="range"][data-tour-tune="cam-yaw"]')) &&
    !document.querySelector<HTMLInputElement>('input[type="range"][data-tour-tune="cam-yaw"]')!.disabled
      ? document.querySelector<HTMLInputElement>('input[type="range"][data-tour-tune="cam-yaw"]')
      : null) ?? findTuneSliderByLabel('左右朝向');
  const camFovSlider =
    (document.querySelector<HTMLInputElement>('input[type="range"][data-tour-tune="cam-fov"]') &&
    isVisible(document.querySelector('input[type="range"][data-tour-tune="cam-fov"]')) &&
    !document.querySelector<HTMLInputElement>('input[type="range"][data-tour-tune="cam-fov"]')!.disabled
      ? document.querySelector<HTMLInputElement>('input[type="range"][data-tour-tune="cam-fov"]')
      : null) ?? findTuneSliderByLabel('视场角');
  const castFacingSlider = (() => {
    const candidates = [
      document.querySelector<HTMLInputElement>('input[type="range"][data-tour-tune="cast-facing"]'),
      document.querySelector<HTMLInputElement>('aside.lv-side .lv-tunerow input[type="range"]'),
    ];
    return candidates.find((el) => el && isVisible(el) && !el.disabled) ?? null;
  })();

  const touched: Array<{ slider: HTMLInputElement; origin: string }> = [];
  const remember = (slider: HTMLInputElement | null): number | null => {
    if (!slider || !slider.isConnected) return null;
    if (!touched.some((t) => t.slider === slider)) {
      touched.push({ slider, origin: slider.value });
    }
    return Number(slider.value) || 0;
  };

  const clampRange = (
    slider: HTMLInputElement,
    range: [number, number] | undefined,
    fallbackLoFrac: number,
    fallbackHiFrac: number,
  ) => {
    const min = slider.min !== '' ? Number(slider.min) : 0;
    const max = slider.max !== '' ? Number(slider.max) : 3;
    const span = Math.max(0.1, max - min);
    const lo = range ? Math.max(min, Math.min(max, range[0])) : min + span * fallbackLoFrac;
    const hi = range ? Math.max(min, Math.min(max, range[1])) : min + span * fallbackHiFrac;
    return [lo, hi] as const;
  };

  const allocSeg = (phasesRemaining: number) => {
    const avail = Math.max(0, msLeft() - 180);
    if (avail < 280) return 0;
    return Math.max(460, Math.min(1250, Math.floor(avail / Math.max(1, phasesRemaining))));
  };

  try {
    if (runCameraControls) {
      // Phase 1: Cinema Crane Boom (`机位高度`) + Vertical Tilt (`看向高度`) TOGETHER
      if ((camHeightSlider || lookHeightSlider) && !opSig.aborted) {
        const segMs = allocSeg(3);
        if (segMs > 0) {
          const jobs: Promise<void>[] = [];
          if (camHeightSlider) {
            const orig = remember(camHeightSlider)!;
            const [lo, hi] = clampRange(camHeightSlider, opts.cameraHeightRange, 0.14, 0.96);
            const row = camHeightSlider.closest<HTMLElement>('.lv-tune') ?? camHeightSlider;
            row.scrollIntoView({ behavior: 'smooth', block: 'center' });
            pulseTourBeacon(row, '机位高度 + 看向高度 · BOOM & TILT', segMs);
            jobs.push(smoothSweepRange(camHeightSlider, [orig, hi, Math.max(lo, orig + 0.85)], segMs, opSig, 150));
          }
          if (lookHeightSlider) {
            const orig = remember(lookHeightSlider)!;
            const [lo, hi] = clampRange(lookHeightSlider, opts.lookHeightRange, 0.12, 0.95);
            jobs.push(smoothSweepRange(lookHeightSlider, [orig, hi, Math.min(lo, 1.0)], segMs, opSig, 150));
          }
          audio.sfxOrbitWhoosh(0.8);
          await Promise.all(jobs);
        }
      }

      // Phase 2: Horizontal Pan (`左右朝向`) + Telephoto↔Wide Zoom (`视场角`) TOGETHER
      if ((camYawSlider || camFovSlider) && !opSig.aborted) {
        const segMs = allocSeg(2);
        if (segMs > 0) {
          const jobs: Promise<void>[] = [];
          if (camYawSlider) {
            const orig = remember(camYawSlider)!;
            const row = camYawSlider.closest<HTMLElement>('.lv-tune') ?? camYawSlider;
            row.scrollIntoView({ behavior: 'smooth', block: 'center' });
            pulseTourBeacon(row, '左右朝向 + 视场角 · PAN & ZOOM', segMs);
            jobs.push(smoothSweepAngleSlider(camYawSlider, orig, [0, 68, -58], segMs, opSig, 150));
          }
          if (camFovSlider) {
            const orig = remember(camFovSlider)!;
            const [lo, hi] = clampRange(camFovSlider, opts.fovRange ?? [24, 66], 0.1, 0.92);
            jobs.push(smoothSweepRange(camFovSlider, [orig, lo, hi], segMs, opSig, 150));
          }
          audio.sfxShutter();
          await Promise.all(jobs);
        }
      }
    }

    // Phase 3: Bold character `朝向` spin (+135° default)
    if (castFacingSlider && !opSig.aborted) {
      const segMs = runCameraControls ? allocSeg(1) : Math.max(800, msLeft() - 180);
      if (segMs > 0) {
        const orig = remember(castFacingSlider)!;
        const row = castFacingSlider.closest<HTMLElement>('.lv-tunerow, .lv-tune') ?? castFacingSlider;
        row.scrollIntoView({ behavior: 'smooth', block: 'center' });
        const swing = Math.max(115, Math.abs(opts.deltaDeg || 135));
        pulseTourBeacon(row, opts.beaconLabel ?? '人物朝向 · +135°', segMs);
        audio.sfxClick();
        await smoothSweepAngleSlider(castFacingSlider, orig, [0, swing, -swing * 0.35], segMs, opSig, 150);
      }
    }
  } finally {
    signal.removeEventListener('abort', onParentAbort);
    if (operateCharAbort === localCtrl) operateCharAbort = null;
    // Restore touched sliders ONLY if we are still on the exact same shot (NEVER clobber Shot 8!)
    const stillSameShot = !startShotKey || getActiveShotKey() === startShotKey;
    if (stillSameShot) {
      for (const { slider, origin } of touched) {
        if (slider.isConnected && slider.value !== origin) {
          setNativeFieldValue(slider, origin);
        }
      }
    }
    // Close inspector drawer cleanly after Shot 06 tune so Shot 08 mounts at full stage width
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
 * CURR `04 深度学习` Companion Tutor choreography (Walkthrough v6 unhurried pacing):
 * Opens pre-staged Whiteboard -> clicks `▶ 重放板书` and lets Excalidraw visibly draw live strokes
 * for ~2.5s before snapping `⚡ 立即画完` -> holds completed diagram -> opens Interactive Principle
 * Machine (`互动原理机`) for ~3.5s -> opens Practice Game -> closes cleanly.
 */
async function performCurrCompanionDemo(
  action: Extract<TourCueAction, { type: 'curr-companion-demo' }>,
  audio: TourAudioEngine,
  signal: AbortSignal,
): Promise<void> {
  const startedAt = performance.now();
  const hasPrompt = Boolean(action.promptText && action.promptText.trim().length > 0);
  const wbDrawMs = Math.max(1800, action.whiteboardDrawMs ?? 2550);
  const wbFinishHoldMs = Math.max(1200, action.whiteboardHoldMs ?? 1900);
  const anatHoldMs = Math.max(2400, action.anatomyHoldMs ?? 3500);
  const gameHoldMs = Math.max(1500, action.gameHoldMs ?? 2200);
  const HARD_BUDGET_MS =
    (hasPrompt ? (action.typeDurationMs ?? 1150) + 600 : 0) +
    wbDrawMs +
    wbFinishHoldMs +
    anatHoldMs +
    gameHoldMs +
    3600;
  const remaining = () => Math.max(0, HARD_BUDGET_MS - (performance.now() - startedAt));
  const closeActivePanel = () => {
    const closeBtn = document.querySelector<HTMLElement>('section.curr-wb-panel .curr-wb-close');
    if (closeBtn && isInteractive(closeBtn)) closeBtn.click();
  };

  try {
    // 1. Simulated human typing into Companion Tutor (skip when preceded by `simulate-chat-turn` with empty promptText)
    if (hasPrompt) {
      await performTypeInput(
        '#curr-tutor-ta',
        action.promptText,
        { durationMs: Math.min(1150, action.typeDurationMs ?? 1150), beaconLabel: '伴学助手 · COMPANION' },
        audio,
        signal,
      );
      if (signal.aborted) return;
    }

    // 2. Pre-staged Whiteboard (`打开板书 ↗` -> `▶ 重放板书` ~2.5s live strokes -> `⚡ 立即画完` -> hold)
    const wbBtn = await waitForElement(
      () => {
        const all = Array.from(document.querySelectorAll<HTMLElement>('#curr-tutor-body button.curr-wb-open'));
        const visible = all.filter((b) => isInteractive(b));
        return visible[visible.length - 1] ?? null;
      },
      2600,
      signal,
    );
    if (wbBtn && !signal.aborted && remaining() > 2600) {
      wbBtn.scrollIntoView({ behavior: 'smooth', block: 'center' });
      if (!(await sleep(100, signal))) return;
      pulseTourBeacon(wbBtn, 'WHITEBOARD', 850);
      audio.sfxExtract();
      wbBtn.click();

      const wbPanel = await waitForElement(
        () => {
          const el = document.querySelector<HTMLElement>('section.curr-wb-panel:not(.curr-an-panel):not(.curr-gm-panel)');
          return isVisible(el) ? el : null;
        },
        2600,
        signal,
      );
      if (wbPanel && !signal.aborted) {
        const replayBtn = await waitForElement(
          () => findButtonByText('重放板书', 'section.curr-wb-panel'),
          1400,
          signal,
        );
        if (replayBtn && !signal.aborted) {
          pulseTourBeacon(replayBtn, '▶ 重放板书 · LIVE STROKES', wbDrawMs);
          audio.sfxClick();
          replayBtn.click();
          // Let Excalidraw visibly draw live strokes (~2.5s) before snapping to completed diagram!
          if (!(await sleep(wbDrawMs, signal))) return;
          const finishNowBtn = findButtonByText('立即画完', 'section.curr-wb-panel');
          if (finishNowBtn && isInteractive(finishNowBtn) && !signal.aborted) {
            pulseTourBeacon(wbPanel, 'WHITEBOARD · COMPLETE DIAGRAM', wbFinishHoldMs);
            audio.sfxClick();
            finishNowBtn.click();
          }
          if (!(await sleep(wbFinishHoldMs, signal))) return;
        } else {
          pulseTourBeacon(wbPanel, 'INTERACTIVE WHITEBOARD', wbDrawMs + wbFinishHoldMs);
          if (!(await sleep(wbDrawMs + wbFinishHoldMs, signal))) return;
        }
        closeActivePanel();
        if (!(await sleep(180, signal))) return;
      }
    }

    // 3. Pre-staged Interactive Principle Machine (`⚙ 原理机`, ~3.5s unobstructed visibility!)
    const anatBtn = await waitForElement(
      () => {
        const tray = document.querySelector<HTMLElement>('#curr-tutor-mounts button.curr-mt-anat-btn');
        if (tray && isInteractive(tray)) return tray;
        const inline = document.querySelector<HTMLElement>('#curr-tutor-body button.curr-an-open');
        return inline && isInteractive(inline) ? inline : null;
      },
      2200,
      signal,
    );
    if (anatBtn && !signal.aborted && remaining() > 2200) {
      pulseTourBeacon(anatBtn, '互动原理机 · ANATOMY', 850);
      audio.sfxExtract();
      anatBtn.click();
      if (!(await sleep(160, signal))) return;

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
        2200,
        signal,
      );
      if (anPanel && !signal.aborted) {
        const hold = Math.min(anatHoldMs, Math.max(1800, remaining() - gameHoldMs - 400));
        pulseTourBeacon(anPanel, '互动原理机 · LIVE MACHINE', hold);
        if (!(await sleep(hold, signal))) return;
        closeActivePanel();
        if (!(await sleep(180, signal))) return;
      }
    }

    // 4. Pre-staged Practice Game (`▶ 关卡`)
    const gameBtn = await waitForElement(
      () => {
        const el = document.querySelector<HTMLElement>('#curr-tutor-mounts button.curr-mt-game-btn');
        return el && isInteractive(el) ? el : null;
      },
      2000,
      signal,
    );
    if (gameBtn && !signal.aborted && remaining() > 900) {
      pulseTourBeacon(gameBtn, '练习游戏 · CUNEIFORM DRILL', 850);
      audio.sfxExtract();
      gameBtn.click();

      const gmPanel = await waitForElement(
        () => {
          const el = document.querySelector<HTMLElement>('section.curr-gm-panel, section.curr-wb-panel');
          return isVisible(el) ? el : null;
        },
        2000,
        signal,
      );
      if (gmPanel && !signal.aborted) {
        const hold = Math.min(gameHoldMs, Math.max(1000, remaining() - 200));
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

// ---------------------------------------------------------------------------
// Walkthrough v6 New Performers:
//  - `rsch-bus-animate` (animated constellation + flowing SVG arcs + growing log)
//  - `rsch-board-pop` (Audit Board cards popping one-by-one across columns)
//  - `curr-swarm-peek` (CURR -> RSCH Sumerian Swarm brief jump -> back to CURR 02)
//  - `curr-skillmap-reveal` (5-node Skill Map U1..U5 + animated SVG connectors)
// ---------------------------------------------------------------------------

/** Animates an ephemeral glowing orange telemetry spark gliding along an SVG `<path>`. */
function animateSvgEdgeSpark(
  busEl: HTMLElement,
  pathEl: SVGPathElement,
  durationMs: number,
  signal: AbortSignal,
): void {
  if (!busEl.isConnected || !pathEl.isConnected || signal.aborted) return;
  let totalLen = 0;
  try {
    totalLen = pathEl.getTotalLength();
  } catch {
    return;
  }
  if (!Number.isFinite(totalLen) || totalLen < 8) return;

  const spark = document.createElement('span');
  spark.className = 'tour-bus-spark';
  spark.setAttribute('data-tour-ephemeral', 'true');
  spark.setAttribute('aria-hidden', 'true');

  // Pre-sample path coordinates once before rAF loop (zero SVG DOM reads inside rAF!)
  const SAMPLES = 24;
  const ptsX = new Float32Array(SAMPLES + 1);
  const ptsY = new Float32Array(SAMPLES + 1);
  try {
    for (let i = 0; i <= SAMPLES; i++) {
      const pt = pathEl.getPointAtLength((totalLen * i) / SAMPLES);
      ptsX[i] = pt.x;
      ptsY[i] = pt.y;
    }
  } catch {
    return;
  }

  spark.style.transform = `translate3d(${ptsX[0].toFixed(1)}px, ${ptsY[0].toFixed(1)}px, 0)`;
  busEl.appendChild(spark);

  const t0 = performance.now();
  let raf = 0;
  const cleanup = () => {
    cancelAnimationFrame(raf);
    try {
      spark.remove();
    } catch {
      /* ignore */
    }
  };
  const onAbort = () => cleanup();
  signal.addEventListener('abort', onAbort, { once: true });

  const step = (now: number) => {
    if (signal.aborted || !busEl.isConnected) {
      signal.removeEventListener('abort', onAbort);
      cleanup();
      return;
    }
    const p = Math.min(1, (now - t0) / Math.max(120, durationMs));
    const idxF = easeInOutCubic(p) * SAMPLES;
    const i0 = Math.min(SAMPLES - 1, Math.floor(idxF));
    const frac = idxF - i0;
    const x = ptsX[i0] + (ptsX[i0 + 1] - ptsX[i0]) * frac;
    const y = ptsY[i0] + (ptsY[i0 + 1] - ptsY[i0]) * frac;
    spark.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
    if (p > 0.88) {
      spark.style.opacity = String((1 - p) / 0.12);
    }
    if (p < 1) {
      raf = requestAnimationFrame(step);
    } else {
      signal.removeEventListener('abort', onAbort);
      cleanup();
    }
  };
  raf = requestAnimationFrame(step);
}

/** RSCH `02 通信` live constellation node cycling, flowing SVG edges, and progressively growing message log. */
async function performRschBusAnimate(
  opts: { durationMs?: number; revealCount?: number; beaconLabel?: string },
  audio: TourAudioEngine,
  signal: AbortSignal,
): Promise<void> {
  const myEpoch = curtainEpoch;
  document.documentElement.setAttribute('data-tour-curtain-rsch-bus', 'armed');

  try {
    if (!document.querySelector('.sw-bus')) {
      const busTab = findTabByLabel('通信', '.rc-modes');
      if (busTab && isInteractive(busTab) && busTab.getAttribute('aria-selected') !== 'true') {
        audio.sfxShutter();
        busTab.click();
      }
    }

    const busEl = await waitForElement(
      () => {
        const el = document.querySelector<HTMLElement>('.sw-bus');
        return el && isVisible(el) ? el : null;
      },
      3800,
      signal,
    );
    if (!busEl || signal.aborted || myEpoch !== curtainEpoch) return;

    const logList = await waitForElement(
      () => {
        const ol = document.querySelector<HTMLElement>('aside.sw-log ol');
        return ol && isVisible(ol) && ol.querySelectorAll('li').length > 0 ? ol : null;
      },
      2800,
      signal,
    );

    const allMsgs = logList
      ? Array.from(logList.querySelectorAll<HTMLElement>(':scope > li:not(.sw-none)'))
      : [];
    for (const li of allMsgs) {
      li.classList.add('tour-curtain-hidden', 'tour-curtain-collapse');
    }
    document.documentElement.removeAttribute('data-tour-curtain-rsch-bus');

    busEl.classList.add('tour-bus-live');
    if (opts.beaconLabel) {
      pulseTourBeacon(busEl, opts.beaconLabel, 1400);
    }

    // Order constellation nodes: LEAD -> Researchers -> Critic -> Verifier -> BOARD
    const allNodes = Array.from(busEl.querySelectorAll<HTMLElement>('.sw-node')).filter(isVisible);
    const rankOf = (n: HTMLElement): number => {
      if (n.dataset.role === 'lead') return 0;
      if (n.dataset.role === 'researcher') return 1;
      if (n.dataset.role === 'critic') return 2;
      if (n.dataset.role === 'verifier') return 3;
      if (n.classList.contains('is-board')) return 4;
      return 5;
    };
    const orderedNodes = allNodes.sort((a, b) => rankOf(a) - rankOf(b));
    const edgeGroups = Array.from(busEl.querySelectorAll<SVGGElement>('svg.sw-edges g.sw-edge'));

    const totalDur = Math.max(3000, opts.durationMs ?? 5200);
    const revealCount = Math.min(allMsgs.length, Math.max(8, opts.revealCount ?? 15));
    const msgIntervalMs = Math.max(190, Math.min(300, Math.floor((totalDur * 0.78) / Math.max(1, revealCount))));

    // Loop A: Step-highlight constellation nodes + light up SVG edges + launch glowing SVG sparks
    const constellationLoop = (async () => {
      if (orderedNodes.length === 0) return;
      const stepMs = Math.max(360, Math.min(580, Math.floor(totalDur / Math.max(orderedNodes.length, 6))));
      const deadline = performance.now() + totalDur;
      let idx = 0;

      while (!signal.aborted && myEpoch === curtainEpoch && performance.now() < deadline - 160) {
        for (const n of orderedNodes) n.classList.remove('tour-node-active');
        for (const eg of edgeGroups) eg.classList.remove('tour-edge-hot');

        const activeNode = orderedNodes[idx % orderedNodes.length];
        if (activeNode?.isConnected) {
          activeNode.classList.add('tour-node-active');
        }

        if (edgeGroups.length > 0) {
          const hotCount = Math.min(3, edgeGroups.length);
          for (let k = 0; k < hotCount; k++) {
            const eg = edgeGroups[(idx * 2 + k) % edgeGroups.length];
            if (!eg?.isConnected) continue;
            eg.classList.add('tour-edge-hot');
            const path = eg.querySelector<SVGPathElement>('path');
            if (path && k < 2) {
              animateSvgEdgeSpark(busEl, path, Math.max(320, stepMs - 40), signal);
            }
          }
        }

        idx++;
        if (!(await sleep(stepMs, signal))) return;
      }
    })();

    // Loop B: Progressively grow the message list item by item (~200ms per message)
    const msgGrowthLoop = (async () => {
      if (!logList || allMsgs.length === 0) return;
      logList.scrollTop = 0;
      const listH = logList.clientHeight;
      for (let i = 0; i < revealCount; i++) {
        if (signal.aborted || myEpoch !== curtainEpoch) return;
        const li = allMsgs[i];
        if (!li?.isConnected) continue;
        li.classList.remove('tour-curtain-hidden', 'tour-curtain-collapse');
        li.classList.add('tour-bus-msg-in');
        if (i % 2 === 0) audio.sfxKey();
        if (i >= 5 && logList.isConnected) {
          logList.scrollTo({ top: Math.max(0, li.offsetTop - listH * 0.65), behavior: 'smooth' });
        }
        trackCurtainTimer(() => {
          if (li.isConnected) li.classList.remove('tour-bus-msg-in');
        }, 760);
        if (i < revealCount - 1) {
          if (!(await sleep(msgIntervalMs, signal))) return;
        }
      }
      // Unhide remaining historical messages cleanly below the fold so scrolling still works
      if (!signal.aborted && myEpoch === curtainEpoch) {
        for (let i = revealCount; i < allMsgs.length; i++) {
          if (allMsgs[i]?.isConnected) {
            allMsgs[i].classList.remove('tour-curtain-hidden', 'tour-curtain-collapse');
          }
        }
      }
    })();

    await Promise.all([constellationLoop, msgGrowthLoop]);
  } finally {
    document.documentElement.removeAttribute('data-tour-curtain-rsch-bus');
    document.querySelectorAll<HTMLElement>('.sw-bus').forEach((el) => el.classList.remove('tour-bus-live'));
    document.querySelectorAll<HTMLElement>('.sw-node.tour-node-active').forEach((n) => n.classList.remove('tour-node-active'));
    document.querySelectorAll<SVGElement>('.sw-edge.tour-edge-hot').forEach((g) => g.classList.remove('tour-edge-hot'));
    document.querySelectorAll('.tour-bus-spark').forEach((s) => {
      try { s.remove(); } catch { /* ignore */ }
    });
    document.querySelectorAll<HTMLElement>('aside.sw-log ol > li').forEach((li) => {
      li.classList.remove('tour-curtain-hidden', 'tour-curtain-collapse', 'tour-bus-msg-in');
    });
  }
}

/** RSCH `03 留言板` one-by-one card pop-up across all 4 board columns. */
async function performRschBoardPop(
  opts: { durationMs?: number; staggerMs?: number; beaconLabel?: string },
  audio: TourAudioEngine,
  signal: AbortSignal,
): Promise<void> {
  const myEpoch = curtainEpoch;
  document.documentElement.setAttribute('data-tour-curtain-rsch-board', 'armed');

  try {
    if (!document.querySelector('.sw-board')) {
      const boardTab = findTabByLabel('留言板', '.rc-modes');
      if (boardTab && isInteractive(boardTab) && boardTab.getAttribute('aria-selected') !== 'true') {
        audio.sfxShutter();
        boardTab.click();
      }
    }

    const boardEl = await waitForElement(
      () => {
        const el = document.querySelector<HTMLElement>('.sw-board .sw-cols');
        return el && isVisible(el) && el.querySelectorAll('section ol > li:not(.sw-none)').length > 0 ? el : null;
      },
      3800,
      signal,
    );
    if (!boardEl || signal.aborted || myEpoch !== curtainEpoch) return;

    // Collect cards interleaved across the 4 columns so every column visibly populates together
    const cols = Array.from(boardEl.querySelectorAll<HTMLElement>(':scope > section')).map((sec) =>
      Array.from(sec.querySelectorAll<HTMLElement>('ol > li:not(.sw-none)')),
    );
    const ordered: HTMLElement[] = [];
    const maxLen = Math.max(0, ...cols.map((c) => c.length));
    for (let r = 0; r < maxLen; r++) {
      for (const col of cols) {
        if (col[r]) ordered.push(col[r]);
      }
    }

    for (const card of ordered) {
      card.classList.add('tour-curtain-hidden');
    }
    document.documentElement.removeAttribute('data-tour-curtain-rsch-board');

    if (opts.beaconLabel) {
      pulseTourBeacon(boardEl, opts.beaconLabel, 1400);
    }

    const stagger = Math.max(90, opts.staggerMs ?? 150);
    const maxStagger = Math.min(ordered.length, 16);
    for (let i = 0; i < maxStagger; i++) {
      if (signal.aborted || myEpoch !== curtainEpoch) return;
      const card = ordered[i];
      if (!card.isConnected) continue;
      card.classList.remove('tour-curtain-hidden');
      card.classList.add('tour-board-pop');
      if (card.classList.contains('sw-claim')) audio.sfxClick();
      else audio.sfxKey();
      trackCurtainTimer(() => {
        if (card.isConnected) card.classList.remove('tour-board-pop');
      }, 720);
      if (i < maxStagger - 1) {
        if (!(await sleep(stagger, signal))) return;
      }
    }

    for (let i = maxStagger; i < ordered.length; i++) {
      if (ordered[i]?.isConnected) ordered[i].classList.remove('tour-curtain-hidden');
    }
  } finally {
    document.documentElement.removeAttribute('data-tour-curtain-rsch-board');
    document.querySelectorAll<HTMLElement>('.sw-board .sw-cols section ol > li').forEach((el) => {
      el.classList.remove('tour-curtain-hidden', 'tour-board-pop');
    });
  }
}

/**
 * CURR Cross-Bench RSCH Swarm Peek (`curr-swarm-peek`):
 * Briefly dispatches into `currSumerianSwarmId` (`e555b2c4-...`) on RSCH Swarm with a sleek
 * Rhine telemetry strip, runs a live ~2.5s roster/lane gathering pulse, and navigates cleanly
 * right back to CURR `02 群研与藏书` where the 3 experts + syllabi + books/PDF/video/GitHub emerge!
 */
async function performCurrSwarmPeek(
  opts: { durationMs?: number; returnFace?: string; beaconLabel?: string },
  audio: TourAudioEngine,
  signal: AbortSignal,
): Promise<void> {
  const myEpoch = curtainEpoch;
  if (!liveBackend || !isTourLiveShowcase()) return;
  const ids = await loadShowcaseIds();
  if (signal.aborted || myEpoch !== curtainEpoch) return;

  const swarmDossierId = ids?.currSumerianSwarmId;
  const currDossierId =
    new URLSearchParams(window.location.search).get('dossier') ||
    resolveShowcaseDossierId(ids, 'currFeatured');
  if (!swarmDossierId || !currDossierId) return;

  // Mount sleek ephemeral cross-bench telemetry strip
  const strip = document.createElement('div');
  strip.className = 'tour-crossbench-strip';
  strip.setAttribute('data-tour-ephemeral', 'true');
  strip.setAttribute('data-tour-crossbench', 'true');
  const dot = document.createElement('i');
  dot.setAttribute('aria-hidden', 'true');
  const kicker = document.createElement('b');
  kicker.textContent = 'CROSS-BENCH DISPATCH //';
  const msg = document.createElement('span');
  msg.textContent = '研究台全网采集《古苏美尔语》名校大纲、开源教材、视频与代码语料…';
  strip.appendChild(dot);
  strip.appendChild(kicker);
  strip.appendChild(msg);
  document.body.appendChild(strip);

  const totalDur = Math.max(3600, opts.durationMs ?? 4400);
  const swarmHoldMs = Math.max(2100, Math.min(2800, Math.round(totalDur * 0.62)));

  try {
    // 1. Navigate cleanly to RSCH Sumerian Swarm (`e555b2c4-...`)
    audio.sfxTransit();
    const toRschQ = new URLSearchParams({
      preview: 'workbench',
      studio: 'research',
      file: '0',
      from: 'entry',
      design: 'mobius',
      dossier: swarmDossierId,
      mode: 'swarm',
    });
    navigate(`${window.location.pathname}?${toRschQ.toString()}`);

    const swarmRoot = await waitForElement(
      () => {
        const rosterBtns = document.querySelectorAll<HTMLElement>('.sw-roster button');
        const treeCard = document.querySelector<HTMLElement>('.sw-tree .sw-root, .sw-tree .sw-lane, .sw-tree .sw-sub');
        return rosterBtns.length > 0 && treeCard && isVisible(treeCard) ? treeCard : null;
      },
      3200,
      signal,
    );

    if (swarmRoot && !signal.aborted && myEpoch === curtainEpoch) {
      // Run rapid live roster + task/lane pulse so viewer sees real Sumerian gathering in RSCH!
      const rosterBtns = Array.from(document.querySelectorAll<HTMLElement>('.sw-roster button')).filter(isVisible);
      const taskCards = Array.from(
        document.querySelectorAll<HTMLElement>('.sw-tree .sw-lane, .sw-tree .sw-sub'),
      ).filter(isVisible);
      const pulseTargets = [...rosterBtns.slice(0, 4), ...taskCards.slice(0, 4)];

      const swBar = document.querySelector<HTMLElement>('.sw-bar, .sw-center');
      if (swBar && isVisible(swBar)) {
        pulseTourBeacon(swBar, opts.beaconLabel ?? 'CROSS-BENCH · RSCH SUMERIAN SWARM', Math.min(1800, swarmHoldMs));
      }

      const startAt = performance.now();
      for (let i = 0; i < pulseTargets.length; i++) {
        if (signal.aborted || myEpoch !== curtainEpoch) return;
        if (performance.now() - startAt >= swarmHoldMs - 260) break;
        const el = pulseTargets[i];
        if (el?.isConnected) {
          el.classList.remove('tour-emerge-in', 'tour-emerge-orange');
          void el.offsetWidth;
          el.classList.add('tour-emerge-in', 'tour-emerge-orange');
          audio.sfxKey();
          trackCurtainTimer(() => {
            if (el.isConnected) el.classList.remove('tour-emerge-in', 'tour-emerge-orange');
          }, 680);
        }
        if (!(await sleep(240, signal))) return;
      }

      const rem = swarmHoldMs - (performance.now() - startAt);
      if (rem > 120) {
        if (!(await sleep(rem, signal))) return;
      }
    } else {
      if (!(await sleep(1600, signal))) return;
    }

    if (signal.aborted || myEpoch !== curtainEpoch) return;

    // 2. Update strip & navigate cleanly RIGHT BACK to CURR `02 群研与藏书`
    kicker.textContent = 'DELIVERED → CURR 02 //';
    msg.textContent = '已带回 8 份名校大纲、开源教材、视频与语料，正在汇入《古苏美尔语》群研藏书…';
    audio.sfxExtract();
    if (!(await sleep(280, signal))) return;
    if (signal.aborted || myEpoch !== curtainEpoch) return;

    const toCurrQ = new URLSearchParams({
      preview: 'workbench',
      studio: 'curriculum',
      file: '0',
      from: 'entry',
      design: 'mobius',
      dossier: currDossierId,
    });
    navigate(`${window.location.pathname}?${toCurrQ.toString()}`);

    // Wait for LiveCurriculum step02 rail tab and select `02 群研与藏书` with progressive emergence!
    const normalizedReturnFace =
      opts.returnFace && /^0[1-4]$/.test(opts.returnFace)
        ? `curr-step${opts.returnFace}`
        : opts.returnFace || 'curr-step02';
    const step02Btn = await waitForElement(
      () => findTourTarget(normalizedReturnFace, '群研与藏书')?.el ?? null,
      4200,
      signal,
    );
    if (step02Btn && !signal.aborted && myEpoch === curtainEpoch) {
      const v02Selector =
        '#curr-v02 .curr-persp article.curr-seat, #curr-v02 .curr-persp .curr-persp-card, #curr-v02 .curr-library .curr-shelf';
      const alreadyOnStep02 = step02Btn.getAttribute('aria-pressed') === 'true';
      const existingV02Items = Array.from(document.querySelectorAll<HTMLElement>(v02Selector));
      if (alreadyOnStep02 && existingV02Items.length > 0) {
        for (const el of existingV02Items) el.classList.add('tour-curtain-hidden');
        await staggerRevealElements(
          existingV02Items,
          { staggerMs: 110, maxStaggerItems: 10, sfx: 'click', orangePulse: true },
          audio,
          signal,
          myEpoch,
        );
      } else {
        armAndAutoReveal(
          {
            selector: v02Selector,
            staggerMs: 110,
            maxStaggerItems: 10,
            sfx: 'click',
            orangePulse: true,
            waitTimeoutMs: 3200,
          },
          audio,
          signal,
        );
        if (!alreadyOnStep02) {
          audio.sfxShutter();
          step02Btn.click();
        }
        await sleep(420, signal);
      }
    }
  } finally {
    strip.classList.add('is-dissolving');
    trackCurtainTimer(() => {
      try {
        strip.remove();
      } catch {
        /* ignore */
      }
    }, 220);
  }
}

/**
 * CURR `03 技能地图` 5-Node Progressive Emergence (`curr-skillmap-reveal`):
 * Zero-flash masks all 5 `.curr-node` cards + SVG connectors (`#curr-map-svg`, `#curr-ev-svg`),
 * then progressively pops `U1 -> connector -> U2 -> connector -> U3 -> connector -> U4 -> connector -> U5`
 * with animated SVG line draw-in, then clicks `U1` to highlight sliced books & corpora in `#curr-inspector`!
 */
async function performCurrSkillmapReveal(
  opts: { durationMs?: number; nodeStaggerMs?: number; clickNodeId?: string; beaconLabel?: string },
  audio: TourAudioEngine,
  signal: AbortSignal,
): Promise<void> {
  const myEpoch = curtainEpoch;
  document.documentElement.setAttribute('data-tour-skillmap-mask', 'armed');

  try {
    // Open `03 技能地图` if not already active
    const v03 = document.querySelector<HTMLElement>('#curr-v03');
    if (!v03 || v03.hidden) {
      const step03 = await waitForElement(
        () => findTourTarget('curr-step03', '技能地图')?.el ?? null,
        3500,
        signal,
      );
      if (step03 && !signal.aborted) {
        audio.sfxShutter();
        step03.click();
      }
    }

    // Wait for all 5 `.curr-node` cards AND `#curr-map-svg` edge paths to mount
    const mapStage = await waitForElement(
      () => {
        const st = document.querySelector<HTMLElement>('#curr-map-stage');
        if (!st || !isVisible(st)) return null;
        const nodes = st.querySelectorAll('.curr-node');
        const paths = st.querySelectorAll('#curr-map-svg path.curr-cord, #curr-map-svg path.curr-trace, #curr-map-svg path.curr-trail');
        return nodes.length > 0 && paths.length > 0 ? st : null;
      },
      4200,
      signal,
    );
    if (!mapStage || signal.aborted || myEpoch !== curtainEpoch) return;

    // Sort 5 unit nodes U1..U5
    const nodes = Array.from(mapStage.querySelectorAll<HTMLElement>('#curr-map-nodes .curr-node')).sort((a, b) => {
      const na = parseInt((a.dataset.nid || '').replace(/\D+/g, ''), 10);
      const nb = parseInt((b.dataset.nid || '').replace(/\D+/g, ''), 10);
      if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
      return 0;
    });

    const primaryPaths = Array.from(
      mapStage.querySelectorAll<SVGPathElement>(
        '#curr-map-svg path.curr-cord, #curr-map-svg path.curr-trace, #curr-map-svg path.curr-trail',
      ),
    );
    const extraSvgEls = Array.from(
      mapStage.querySelectorAll<SVGElement>(
        '#curr-map-svg .curr-cord-sh, #curr-map-svg .curr-cord-coil, #curr-map-svg .curr-trace-sh, #curr-map-svg .curr-trace-flow, #curr-map-svg .curr-via, #curr-map-svg .curr-via-hole, #curr-map-svg .curr-trail-mile',
      ),
    );
    const evSvgEls = Array.from(mapStage.querySelectorAll<SVGElement>('#curr-ev-svg *'));
    const inspector = document.querySelector<HTMLElement>('#curr-inspector');

    // Tag everything `.tour-sm-hidden` synchronously BEFORE removing CSS mask
    for (const nd of nodes) nd.classList.add('tour-sm-hidden');
    for (const p of primaryPaths) {
      p.classList.add('tour-sm-hidden');
      try {
        const len = Math.max(24, p.getTotalLength());
        p.style.strokeDasharray = `${len}`;
        p.style.strokeDashoffset = `${len}`;
      } catch {
        /* ignore */
      }
    }
    for (const ex of extraSvgEls) ex.classList.add('tour-sm-hidden');
    for (const ev of evSvgEls) ev.classList.add('tour-sm-hidden');
    if (inspector) inspector.classList.add('tour-sm-hidden');

    document.documentElement.removeAttribute('data-tour-skillmap-mask');
    if (opts.beaconLabel) {
      pulseTourBeacon(mapStage, opts.beaconLabel, 1400);
    }

    const stagger = Math.max(200, opts.nodeStaggerMs ?? 280);
    const halfStagger = Math.round(stagger * 0.55);

    // Pop U1 -> connector -> U2 -> connector -> U3 -> connector -> U4 -> connector -> U5
    for (let i = 0; i < nodes.length; i++) {
      if (signal.aborted || myEpoch !== curtainEpoch) return;
      const nd = nodes[i];
      if (nd?.isConnected) {
        nd.classList.remove('tour-sm-hidden');
        nd.classList.add('tour-sm-node-pop');
        audio.sfxClick();
        trackCurtainTimer(() => {
          if (nd.isConnected) nd.classList.remove('tour-sm-node-pop');
        }, 780);
      }

      if (i < nodes.length - 1) {
        if (!(await sleep(halfStagger, signal)) || myEpoch !== curtainEpoch) return;

        // Draw SVG connector `i` linking U(i+1) -> U(i+2)
        const edgePath = primaryPaths[i];
        if (edgePath?.isConnected) {
          edgePath.classList.remove('tour-sm-hidden');
          edgePath.classList.add('tour-sm-edge-draw');
          // Reveal matching shadow path if immediately preceding sibling
          const prevSib = edgePath.previousElementSibling;
          if (prevSib && (prevSib.classList.contains('curr-cord-sh') || prevSib.classList.contains('curr-trace-sh'))) {
            prevSib.classList.remove('tour-sm-hidden');
          }
          void edgePath.getBoundingClientRect();
          edgePath.style.strokeDashoffset = '0';
          audio.sfxKey();
        }
        if (!(await sleep(Math.max(120, stagger - halfStagger), signal)) || myEpoch !== curtainEpoch) return;
      }
    }

    // Restore native stroke styling, evidence web threads & right inspector panel
    for (const p of primaryPaths) {
      p.classList.remove('tour-sm-hidden', 'tour-sm-edge-draw');
      p.style.removeProperty('stroke-dasharray');
      p.style.removeProperty('stroke-dashoffset');
    }
    for (const ex of extraSvgEls) ex.classList.remove('tour-sm-hidden');
    for (const ev of evSvgEls) ev.classList.remove('tour-sm-hidden');
    if (inspector && inspector.isConnected) {
      inspector.classList.remove('tour-sm-hidden');
      inspector.classList.add('tour-emerge-in');
      trackCurtainTimer(() => {
        if (inspector.isConnected) inspector.classList.remove('tour-emerge-in');
      }, 640);
    }

    if (!(await sleep(220, signal)) || myEpoch !== curtainEpoch) return;

    // Click U1 (or requested node) so `#curr-inspector` clearly shows sliced books & corpora bound to Stage 1!
    const targetId = opts.clickNodeId || 'U1';
    const targetNode =
      nodes.find((n) => n.dataset.nid === targetId) ??
      nodes[0];
    if (targetNode && isInteractive(targetNode) && !signal.aborted) {
      pulseTourBeacon(targetNode, `${targetNode.dataset.nid || 'U1'} · UNIT BINDINGS`, 1100);
      audio.sfxExtract();
      targetNode.click();
      if (!(await sleep(220, signal))) return;
      const liveInsp = document.querySelector<HTMLElement>('#curr-inspector');
      if (liveInsp && isVisible(liveInsp) && !signal.aborted) {
        pulseTourBeacon(liveInsp, `${targetNode.dataset.nid || 'U1'} · 书籍与语料切片挂载`, 2200);
      }
    }
  } finally {
    document.documentElement.removeAttribute('data-tour-skillmap-mask');
    document.querySelectorAll<HTMLElement>('#curr-map-nodes .curr-node, #curr-inspector').forEach((el) => {
      el.classList.remove('tour-sm-hidden', 'tour-sm-node-pop');
    });
    document.querySelectorAll<SVGElement>('#curr-map-svg path, #curr-map-svg circle, #curr-ev-svg *').forEach((el) => {
      el.classList.remove('tour-sm-hidden', 'tour-sm-edge-draw');
      if (el instanceof SVGPathElement) {
        el.style.removeProperty('stroke-dasharray');
        el.style.removeProperty('stroke-dashoffset');
      }
    });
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

  // 2. Cinema Camera zoom onto composer + non-destructive simulated typing (NEVER submit)
  const composeMs = action.composeMs ?? 3600;
  const typeMs = Math.max(1200, Math.round(composeMs * 0.48));
  let myCamGen = 0;
  const composerPanel = document.querySelector<HTMLElement>('.enlive-scroll .rh-panel');
  if (composerPanel && isVisible(composerPanel)) {
    myCamGen = applyCameraFocusOnUnscaledRect(getUnscaledRect(composerPanel), {
      scale: 1.15,
      dim: 0.46,
      label: 'GOAL // 02 拍板描述缺陷并贴截图',
    });
  }

  try {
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
              pulseTourBeacon(thumb, 'SCREENSHOT ATTACHED · READ_IMAGE', 1200);
            }
            if (!(await sleep(Math.max(700, composeMs - typeMs - 450), signal))) return;
          }
        }
      } catch {
        /* continue cleanly to real CHG-013 */
      }
    }

    // Flash `↵ ENTER · SENT` over `投入拍板 →` (ZERO actual POST /changes!) before opening real CHG-013
    const fakeSubmitAnchor = findButtonByText('投入拍板', '.enlive-scroll') ?? document.querySelector<HTMLElement>('textarea.enlive-textarea');
    if (fakeSubmitAnchor && !signal.aborted) {
      flashEnterKeycapAndRipple(fakeSubmitAnchor);
      audio.sfxEnter();
      if (!(await sleep(340, signal))) return;
    }

    // Pull lens smoothly back to 1.0x before inspecting real CHG-013 & DSH Master
    if (myCamGen === cameraFocusGen) {
      resetCameraFocus();
    }

    // 4. Switch selector to real `CHG-013` and progressively stagger-reveal its spec sections & `DSH 主控` messages!
    const selectEl = await waitForElement(
      () => {
        const sel = document.querySelector<HTMLSelectElement>('.enlive-bar select.en-live-tool-select');
        return sel && isVisible(sel) ? sel : null;
      },
      2600,
      signal,
    );
    let dshRevealPromise: Promise<void> | null = null;
    if (selectEl && selectEl instanceof HTMLSelectElement && !signal.aborted) {
      const hasOpt = Array.from(selectEl.options).some((o) => o.value === targetChangeId);
      const chosen = hasOpt
        ? targetChangeId
        : Array.from(selectEl.options).find((o) => o.value && o.value !== '__new__')?.value;
      if (chosen) {
        // Zero-flash auto-stagger on `CHG-013` spec sections as React renders them
        armAndAutoReveal(
          {
            selector: '.enlive-scroll .rh-panel figure, .enlive-scroll .rh-panel .rh-card, .enlive-scroll > div > .rh-card',
            staggerMs: 120,
            maxStaggerItems: 8,
            sfx: 'key',
            orangePulse: true,
            waitTimeoutMs: 2600,
          },
          audio,
          signal,
        );
        pulseTourBeacon(selectEl, `SELECT ${chosen}`, 900);
        audio.sfxShutter();
        setNativeSelectValue(selectEl, chosen);
        if (action.revealCurtainId) {
          dshRevealPromise = revealStageCurtain(action.revealCurtainId, audio, signal, { delayMs: 220 });
        }
        if (!(await sleep(320, signal))) return;
      }
    } else if (action.revealCurtainId) {
      dshRevealPromise = revealStageCurtain(action.revealCurtainId, audio, signal, { delayMs: 80 });
    }

    // Spotlight real CHG-013 card + right-side DSH Master transcript
    const inspectMs = action.inspectChangeMs ?? 4200;
    const halfMs = Math.max(1100, Math.floor(inspectMs / 2));

    const chgPanel = document.querySelector<HTMLElement>('.enlive-scroll .rh-panel');
    if (chgPanel && isVisible(chgPanel) && !signal.aborted) {
      myCamGen = applyCameraFocusOnUnscaledRect(getUnscaledRect(chgPanel), {
        scale: 1,
        dim: 0.36,
        label: `${targetChangeId} · REAL SPEC & SCREENSHOT`,
      });
      if (!(await sleep(halfMs, signal))) return;
    }

    if (dshRevealPromise) await dshRevealPromise;
    const dshDock = document.querySelector<HTMLElement>('.enlive-dock-col, aside.ad');
    if (dshDock && isVisible(dshDock) && !signal.aborted) {
      const dshStream = dshDock.querySelector<HTMLElement>('.ad-stream');
      if (dshStream && isVisible(dshStream)) {
        appendEphemeralChatBubble(dshStream, {
          kind: 'ai',
          senderLabel: 'DSH 主控',
          tagLabel: targetChangeId,
          text: `已读图并定位 ${targetChangeId} 根因，派发 TSK-231 进入 03 落地隔离分支改码与自检。`,
        });
      }
      myCamGen = applyCameraFocusOnUnscaledRect(getUnscaledRect(dshDock), {
        scale: 1,
        dim: 0.36,
        label: action.beaconLabel ?? 'DSH 主控 · DECISION & DISPATCH',
      });
      audio.sfxExtract();
      await sleep(halfMs, signal);
    }
  } finally {
    if (myCamGen === cameraFocusGen || signal.aborted) {
      resetCameraFocus();
    }
  }
}

/**
 * Hardened ENGR `04 验收` live visible automated browser test:
 * 1. Awaits any in-flight offscreen `engr-prelogin` so auth token is already ready.
 * 2. Ensures target surface (`admin`) & waits for live same-origin `/t/eng2_d2fecb68/admin/` iframe.
 * 3. Expands staged natural-language card (`TC-TOUR-01` / `engrVerifyCardId`).
 * 4. Waits up to 6.5s specifically for EITHER real authenticated admin shell DOM OR Vue-mounted
 *    `input[type="password"]` (NEVER returning early on an empty Vue shell!). If unauthenticated
 *    (e.g. cold browser direct jump to Act 07), auto-logs in via existing loopback endpoint
 *    `POST /engr-api/projects/eng2_d2fecb68/verify/auto-login-credentials` and confirms login
 *    screen is completely GONE!
 * 5. Triggers `↻ 回放` (`replayTraceOnIframe`) so `#rh-takeover-layer` visibly drives the live
 *    logged-in interactive/editing page with spotlight, cursor, live traffic, and green `通过` badge!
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

  // If background `engr-prelogin` is still finishing, wait briefly so iframe inherits fresh auth token!
  if (engrPreloginInflight) {
    await Promise.race([engrPreloginInflight, sleep(4500, signal)]);
    if (signal.aborted) return;
  }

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

  // Wait for live iframe element
  const iframe = await waitForElement(
    () => {
      const el = document.querySelector<HTMLIFrameElement>('iframe.enlive-verify-iframe');
      return el && isVisible(el) ? el : null;
    },
    5500,
    signal,
  );
  if (!iframe || !(iframe instanceof HTMLIFrameElement) || signal.aborted) return;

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

  // Bulletproof cold-browser check: wait up to 6.5s specifically for EITHER authenticated admin shell OR Vue password input!
  const authState = await waitForAdminAuthState(iframe, 6500, signal);
  if (signal.aborted) return;

  if (action.autoLogin !== false && authState.status !== 'authenticated') {
    const loggedInOk = await autoLoginAdminIframe(iframe, projectId, signal, {
      visual: true,
      audio,
    });
    if (signal.aborted) return;
    if (!loggedInOk) {
      // One more quick settle check in case Vue mounted login form slightly after initial poll
      const retryState = await waitForAdminAuthState(iframe, 2800, signal);
      if (signal.aborted) return;
      if (retryState.status === 'login') {
        await autoLoginAdminIframe(iframe, projectId, signal, { visual: true, audio });
      }
    }
  }

  if (signal.aborted) return;

  // Confirm login screen is GONE before triggering trace replay
  const finalCheck = await waitForAdminAuthState(iframe, 2400, signal);
  if (signal.aborted) return;
  if (finalCheck.status === 'login' && action.autoLogin !== false) {
    await autoLoginAdminIframe(iframe, projectId, signal, { visual: true, audio });
    if (signal.aborted) return;
  }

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
      // Allow live Vue admin matrix (`加价规则`) a brief settle beat after replay completes so cells render cleanly
      const settleDeadline = performance.now() + 1600;
      while (!signal.aborted && performance.now() < settleDeadline) {
        let stillLoading = false;
        try {
          const bodyTxt = iframe.contentDocument?.body?.innerText ?? '';
          stillLoading = bodyTxt.includes('加载中');
        } catch {
          break;
        }
        if (!stillLoading) break;
        if (!(await sleep(150, signal))) return;
      }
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
        lang: getTourState().lang,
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

  // Synchronous tourStore watcher: guarantees instant atomic curtain cleanup on Takeover/Exit/Seek/Pause/Restart
  useEffect(() => {
    let prevPhase = getTourState().phase;
    let prevSeekSeq = getTourState().seekRequest?.seq ?? 0;
    let prevRestartSeq = getTourState().restartSeq;
    return subscribeTourState(() => {
      const cur = getTourState();
      const nextSeekSeq = cur.seekRequest?.seq ?? 0;
      const enteringHandoffFromTour =
        (prevPhase === 'playing' || prevPhase === 'paused') && cur.phase === 'handoff';
      const leavingHandoff = prevPhase === 'handoff' && cur.phase !== 'handoff';
      const shouldClean =
        (cur.phase !== prevPhase &&
          (cur.phase === 'handoff' || cur.phase === 'idle' || cur.phase === 'gate' || cur.phase === 'paused')) ||
        nextSeekSeq !== prevSeekSeq ||
        cur.restartSeq !== prevRestartSeq;
      prevPhase = cur.phase;
      prevSeekSeq = nextSeekSeq;
      prevRestartSeq = cur.restartSeq;
      if (shouldClean) {
        clearAllStageCurtains();
      }
      if (enteringHandoffFromTour) {
        armHandoffInboxDismissGuard();
      } else if (leavingHandoff) {
        clearHandoffInboxDismissGuard();
      }
    });
  }, []);

  // Dispose audio engine & all stage curtains on unmount
  useEffect(() => {
    return () => {
      cancelAnimationFrame(rafRef.current);
      abortRef.current?.abort();
      clearCameraFocusSafe();
      clearAllStageCurtains();
      clearHandoffInboxDismissGuard();
      cleanupTourEphemeralDom();
      audioRef.current?.dispose();
      audioRef.current = null;
    };
  }, []);

  // Preload BGM + active language VO assets + showcase-ids.json when entering gate or playing
  useEffect(() => {
    if (state.phase === 'gate' || state.phase === 'playing') {
      const audio = getAudio();
      audio.setLang(state.lang, TOUR_ALL_VO_URLS_BY_LANG[state.lang]);
      void audio.preload(TOUR_ALL_VO_URLS_BY_LANG[state.lang]);
      if (isTourLiveShowcase()) {
        void loadShowcaseIds();
      }
    }
  }, [state.phase]);

  // Hot-switch Tri-Language (`中文 | EN | 日語`) seamlessly mid-playback without losing BGM position!
  useEffect(() => {
    const audio = audioRef.current;
    if (audio) {
      // TourAudioEngine.setLang() preloads target pack AND hot-swaps any playing VO at exact live offset!
      audio.setLang(state.lang, TOUR_ALL_VO_URLS_BY_LANG[state.lang]);
    }

    if (state.phase !== 'playing' && state.phase !== 'paused') return;

    // Immediately swap active subtitle secondary line (`EN` <-> `日本語`)
    const curT = audio ? audio.getCurrentTime() : getTourState().elapsedSec;
    const { act, localSec } = getActAtTime(curT);
    const sub = getSubtitleAtTime(act, localSec);
    lastSubKeyRef.current = sub ? `${state.lang}|${sub.en}|${sub.ja}|${sub.zh}|${sub.voice ?? ''}` : '';
    patchTourState({
      subtitle: sub ? { en: sub.en, ja: sub.ja, zh: sub.zh, voice: sub.voice } : null,
    });
  }, [state.lang]);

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
        clearAllStageCurtains();
        clearCameraFocusSafe();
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
      else if (kind === 'enter') audio.sfxEnter();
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
        case 'camera-focus': {
          await performCameraFocus(action, signal);
          return;
        }

        case 'simulate-chat-turn': {
          await performSimulateChatTurn(action, audio, signal);
          return;
        }

        case 'engr-prelogin': {
          void performEngrPrelogin(action, signal);
          return;
        }

        case 'engr-build-flow': {
          await performEngrBuildFlow(action, audio, signal);
          return;
        }

        case 'lockdown': {
          if (action.stage !== 'none') {
            clearCameraFocusSafe();
          }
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
          clearCameraFocusSafe();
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
          orbit3dAbort?.abort();
          const oCtrl = new AbortController();
          orbit3dAbort = oCtrl;
          const onParentAbort = () => oCtrl.abort();
          signal.addEventListener('abort', onParentAbort, { once: true });
          const durMs = Math.min(action.durationMs ?? 1500, 1500);
          const hardKill = window.setTimeout(() => oCtrl.abort(), durMs + 350);

          try {
            ensureCreative3dEditorMode();
            const selector = action.selector ?? '[data-tour-viewport="3d"], .lv-canvas';
            const viewport = await waitForElement(
              () => {
                const el =
                  document.querySelector<HTMLElement>(selector) ??
                  document.querySelector<HTMLElement>('[data-tour-viewport="3d"], .lv-canvas');
                return isVisible(el) ? el : null;
              },
              1200,
              oCtrl.signal,
            );
            if (!viewport || oCtrl.signal.aborted) return;
            ensureCreative3dEditorMode();
            audio.sfxOrbitWhoosh(Math.min(1.8, durMs / 1000));
            if (action.beaconLabel) {
              pulseTourBeacon(viewport, action.beaconLabel, Math.min(1500, durMs));
            }
            await performOrbit3d(viewport, action.dx, action.dy, durMs, oCtrl.signal);
          } finally {
            window.clearTimeout(hardKill);
            signal.removeEventListener('abort', onParentAbort);
            if (orbit3dAbort === oCtrl) orbit3dAbort = null;
          }
          return;
        }

        case 'select-shot': {
          // Immediately cancel any active orbit-3d or Shot 06 slider tune so Shot 06 opens promptly & never spills into Shot 08!
          orbit3dAbort?.abort();
          orbit3dAbort = null;
          operateCharAbort?.abort();
          operateCharAbort = null;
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
              durationMs: action.durationMs ?? 5200,
              deltaDeg: action.deltaDeg ?? 135,
              previewFirstMs: action.previewFirstMs,
              animateCameraControls: action.animateCameraControls,
              cameraHeightRange: action.cameraHeightRange,
              lookHeightRange: action.lookHeightRange,
              fovRange: action.fovRange,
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
          if (action.target === 'expl-rehearse') {
            clearExplorePoppedPinsOnly();
          }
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
          // Pre-arm zero-flash mask before switching into CURR `03 技能地图` so nodes never flash before `curr-skillmap-reveal`
          if (action.target === 'curr-step03') {
            document.documentElement.setAttribute('data-tour-skillmap-mask', 'armed');
            trackCurtainTimer(() => {
              document.documentElement.removeAttribute('data-tour-skillmap-mask');
            }, 3500);
          }
          const isExplRehearse = action.target === 'expl-rehearse';
          const isStoppingExplRehearse =
            isExplRehearse && (el.classList.contains('is-on') || (el.textContent ?? '').includes('停止'));
          if (isStoppingExplRehearse) {
            explRehearseAbort?.abort();
            explRehearseAbort = null;
          }
          pulseTourBeacon(el, action.beaconLabel ?? action.fallbackLabel ?? action.target);
          playSfx(action.sfx ?? (matched.kind === 'tab' ? 'shutter' : 'click'));
          el.click();
          if (isExplRehearse && !isStoppingExplRehearse) {
            void driveExploreRehearsalStops(audio, signal);
          }
          return;
        }

        case 'click-tab': {
          const tab = await waitForElement(() => findTabByLabel(action.label, action.scope), 4500, signal);
          if (!tab || signal.aborted) return;
          if (action.skipIfSelected && tab.getAttribute('aria-selected') === 'true') {
            return;
          }
          // Pre-arm zero-flash mask before entering RSCH `02 通信` / `03 留言板` so list/cards never flash before animated reveal
          if (action.scope === '.rc-modes' && action.label === '通信') {
            document.documentElement.setAttribute('data-tour-curtain-rsch-bus', 'armed');
            trackCurtainTimer(() => {
              document.documentElement.removeAttribute('data-tour-curtain-rsch-bus');
            }, 3500);
          } else if (action.scope === '.rc-modes' && action.label === '留言板') {
            document.documentElement.setAttribute('data-tour-curtain-rsch-board', 'armed');
            trackCurtainTimer(() => {
              document.documentElement.removeAttribute('data-tour-curtain-rsch-board');
            }, 3500);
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

        case 'rsch-bus-animate': {
          await performRschBusAnimate(action, audio, signal);
          return;
        }

        case 'rsch-board-pop': {
          await performRschBoardPop(action, audio, signal);
          return;
        }

        case 'curr-swarm-peek': {
          await performCurrSwarmPeek(action, audio, signal);
          return;
        }

        case 'curr-skillmap-reveal': {
          await performCurrSkillmapReveal(action, audio, signal);
          return;
        }

        default:
          return;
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
      clearCameraFocusSafe();
      clearAllStageCurtains();
      cleanupTourEphemeralDom();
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
      clearCameraFocusSafe();
      clearAllStageCurtains();
      cleanupTourEphemeralDom();
      audio.stop();
      return;
    }

    if (state.phase === 'paused') {
      cancelAnimationFrame(rafRef.current);
      abortRef.current?.abort();
      clearCameraFocusSafe();
      clearAllStageCurtains();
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
      clearAllStageCurtains();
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
      clearAllStageCurtains();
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

    const inboxScrims = document.getElementsByClassName('ibx-scrim');
    const tick = () => {
      if (signal.aborted) return;
      // O(1) live HTMLCollection guard so we never scan the whole DOM at 60Hz when no Inbox modal exists
      if (inboxScrims.length > 0) {
        const inboxLater = document.querySelector<HTMLElement>('.ibx-scrim button.ibx-later');
        if (inboxLater && isInteractive(inboxLater)) {
          inboxLater.click();
        }
      }
      const t = audio.getCurrentTime();
      const clampedT = Math.min(t, TOUR_TOTAL_SEC);
      const { act, index, localSec } = getActAtTime(t);

      // Update live elapsedSec silently (notifies 1Hz DOM clock ref ONLY — zero React commits!)
      setTourElapsedSec(clampedT);

      // Clean camera, stage curtains & ephemeral chat/ribbon nodes on Act transitions (preserve offscreen prelogin iframe)
      if (index !== lastActIdxRef.current) {
        clearCameraFocusSafe();
        if (lastActIdxRef.current >= 0) {
          clearAllStageCurtains({ preservePreloginFrame: true });
        }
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

      // Fire any newly reached VO clips in this act (respecting active ZH / EN / JA language!)
      const curState = getTourState();
      const curLang = curState.lang;
      const voClips = act.voClips;
      for (let vi = 0; vi < voClips.length; vi++) {
        const clip = voClips[vi];
        const key = `${act.id}:${clip.id}`;
        if (!firedVoRef.current.has(key) && localSec >= clip.atSec) {
          firedVoRef.current.add(key);
          const clipDur = resolveClipDuration(clip, curLang);
          const lateOffset = Math.max(0, localSec - clip.atSec);
          if (lateOffset < clipDur - 0.15) {
            void audio.playVoice(getVoUrlForLang(clip, curLang), lateOffset);
          }
        }
      }

      // Fire any newly reached DOM / audio choreography cues (zero closure allocation in 60Hz loop!)
      const cues = act.cues;
      for (let ci = 0; ci < cues.length; ci++) {
        const cue = cues[ci];
        const key = `${act.id}:${ci}`;
        if (!firedCuesRef.current.has(key) && localSec >= cue.atSec) {
          firedCuesRef.current.add(key);
          if (cue.armCurtain) {
            armStageCurtain(cue.armCurtain);
          }
          if (cue.autoReveal) {
            armAndAutoReveal(cue.autoReveal, audio, signal);
          }
          void executeCue(cue.action, index, signal);
        }
      }

      // Smoothly advance probing percentage directly via GPU scaleX DOM ref (zero React commits!)
      if (curState.lockdown === 'probing') {
        const target = Math.min(96, probeTargetRef.current + 7);
        if (probeDisplayRef.current < target) {
          probeDisplayRef.current = Math.min(target, probeDisplayRef.current + 0.38);
          setTourProbeProgress(probeDisplayRef.current);
        }
      }

      // Only push React overlay state when Act or Subtitle actually changes (~0.2Hz, NEVER 4Hz/60Hz!)
      const sub = getSubtitleAtTime(act, localSec);
      const subKey = sub ? `${curLang}|${sub.en}|${sub.ja}|${sub.zh}|${sub.voice ?? ''}` : '';

      if (index !== lastActIdxRef.current || subKey !== lastSubKeyRef.current) {
        lastActIdxRef.current = index;
        lastSubKeyRef.current = subKey;
        patchTourState({
          actIndex: index,
          actCode: act.code,
          actLabel: act.label,
          totalActs: TOUR_ACTS.length,
          totalSec: TOUR_TOTAL_SEC,
          subtitle: sub ? { en: sub.en, ja: sub.ja, zh: sub.zh, voice: sub.voice } : null,
        });
      }

      // Clean open-jaw hold at timeline end (sfxOpenJawCut already cut BGM dead at 15.0s)
      if (t >= TOUR_TOTAL_SEC && !endedRef.current) {
        endedRef.current = true;
        clearCameraFocusSafe();
        audio.stop();
        const curLockdown = getTourState().lockdown;
        setTourElapsedSec(TOUR_TOTAL_SEC);
        patchTourState({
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
