import type { AutomationCockpit } from '../../../../../../packages/contracts/src/automation-cockpit';
import { sampleLut, type LutSample } from '../layout/arcLengthLut';
import type { SerpentineLayoutResult } from '../layout/serpentineLayout';
import {
  resolveCockpitPalette,
  type CockpitMotionFeel,
  type CockpitThemeArchetype,
  type CockpitThemePalette,
  type ResolvedPaletteInput,
} from '../theme/CockpitFrame';
import type { XRayConductor } from './xrayConductor';

export type HydroTrackKind = 'main' | 'fork' | 'merge' | 'skip' | 'jump' | 'side_tap';

/**
 * Structural pipe descriptor consumed by HydroCanvasEngine.
 * Designed to match `@layout-engine`'s `SerpentineLayoutResult` edges directly.
 */
export interface HydroPipeInput {
  edgeId?: string;
  id?: string;
  from?: string;
  to?: string;
  source?: string;
  target?: string;
  track?: HydroTrackKind;
  kind?: HydroTrackKind;
  lutXY?: Float32Array;
  lutAngle?: Float32Array;
  totalLength?: number;
}

/**
 * Structural node box descriptor consumed by HydroCanvasEngine for Canvas-native
 * node excitation halos & ripples.
 */
export interface HydroNodeBoxInput {
  nodeId?: string;
  id?: string;
  x: number;
  y: number;
  w?: number;
  h?: number;
  width?: number;
  height?: number;
  isSideTap?: boolean;
}

/**
 * Accepts either array-based or record-based SerpentineLayoutResult shapes.
 */
export interface HydroLayoutInput {
  width?: number;
  height?: number;
  viewport?: { width: number; height: number };
  nodes: readonly HydroNodeBoxInput[] | Record<string, HydroNodeBoxInput>;
  pipes?: readonly HydroPipeInput[];
  edges?: readonly HydroPipeInput[] | Record<string, HydroPipeInput>;
}

export interface HydroCanvasOptions {
  archetype?: CockpitThemeArchetype;
  palette?: ResolvedPaletteInput | CockpitThemePalette | null;
  motionFeel?: CockpitMotionFeel;
  reducedMotion?: boolean;
  speedMultiplier?: number;
  conductor?: XRayConductor;
  onNodeExcite?: (
    nodeId: string,
    intensity: number,
    severity: AutomationCockpit.StatusLevel,
  ) => void;
}

interface BakedPipe {
  edgeId: string;
  fromNodeId: string;
  toNodeId: string;
  toNodeIndex: number;
  track: HydroTrackKind;
  isMacroArtery: boolean;
  lutXY: Float32Array;
  lutAngle: Float32Array;
  totalLength: number;
  flowRate: number;
  severityCode: number; // 0 = ok, 1 = warn, 2 = critical
}

interface BakedNodeBox {
  nodeId: string;
  x: number;
  y: number;
  w: number;
  h: number;
  cx: number;
  cy: number;
  isSideTap: boolean;
}

// ── Fixed SoA Object Pool Capacities (Zero per-frame GC) ───────────────────
export const MAX_PACKETS = 192;
export const MAX_CAPSULES = 36;
export const MAX_RIPPLES = 48;

const SEV_OK = 0;
const SEV_WARN = 1;
const SEV_CRITICAL = 2;

const TWO_PI = Math.PI * 2;
const CAPSULE_FONT = "600 9px 'IBM Plex Mono', ui-monospace, monospace";
const CAPSULE_HEIGHT = 17;
const CAPSULE_PAD_X = 5;
const CAPSULE_MAX_WIDTH = 132;
const CAPSULE_CHROME_W = CAPSULE_PAD_X * 2 + 10;
const CAPSULE_MAX_TEXT_WIDTH = CAPSULE_MAX_WIDTH - CAPSULE_CHROME_W;
const RIBBON_SEGMENTS = 14;

/**
 * Fits capsule text strictly within `CAPSULE_MAX_TEXT_WIDTH` using `ctx.measureText`
 * (called ONLY on frame updates, never in the 60fps animation loop).
 */
function fitCapsuleText(
  ctx: CanvasRenderingContext2D | null,
  raw: string,
): { text: string; width: number } {
  const cleaned = raw.trim();
  if (!cleaned) return { text: '', width: 0 };

  if (!ctx) {
    // Headless / fallback width estimate (CJK chars ~9.5px, ASCII ~5.6px)
    let acc = 0;
    let out = '';
    for (let i = 0; i < cleaned.length; i++) {
      const code = cleaned.charCodeAt(i);
      const cw = code > 0x2e7f ? 9.5 : 5.6;
      if (acc + cw > CAPSULE_MAX_TEXT_WIDTH - 8) {
        return { text: `${out}…`, width: Math.min(CAPSULE_MAX_TEXT_WIDTH, acc + 8) };
      }
      acc += cw;
      out += cleaned[i];
    }
    return { text: out, width: acc };
  }

  const fullW = ctx.measureText(cleaned).width;
  if (fullW <= CAPSULE_MAX_TEXT_WIDTH) {
    return { text: cleaned, width: fullW };
  }

  const ellipsis = '…';
  const ellipsisW = ctx.measureText(ellipsis).width;
  const budget = Math.max(12, CAPSULE_MAX_TEXT_WIDTH - ellipsisW);

  let lo = 1;
  let hi = cleaned.length - 1;
  let best = 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const w = ctx.measureText(cleaned.slice(0, mid)).width;
    if (w <= budget) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const truncated = `${cleaned.slice(0, best).trimEnd()}${ellipsis}`;
  return {
    text: truncated,
    width: Math.min(CAPSULE_MAX_TEXT_WIDTH, ctx.measureText(truncated).width),
  };
}

function hashEntityKey(key: string | null | undefined): number {
  if (!key) return 0;
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h | 0) === 0 ? 1 : h | 0;
}

function severityToCode(sev?: AutomationCockpit.StatusLevel): number {
  if (sev === 'critical') return SEV_CRITICAL;
  if (sev === 'warn') return SEV_WARN;
  return SEV_OK;
}

function codeToSeverity(code: number): AutomationCockpit.StatusLevel {
  if (code === SEV_CRITICAL) return 'critical';
  if (code === SEV_WARN) return 'warn';
  return 'ok';
}

function normalizeTrack(raw?: string): HydroTrackKind {
  if (
    raw === 'main' ||
    raw === 'fork' ||
    raw === 'merge' ||
    raw === 'skip' ||
    raw === 'jump' ||
    raw === 'side_tap'
  ) {
    return raw;
  }
  return 'main';
}

/**
 * L3 Native 60fps Canvas 2D Liquid Hydro-Flow Kernel.
 *
 * Runs completely outside React's reconciliation loop using SoA TypedArray pools
 * and pre-baked equal-arc-length LUTs (`lutXY` / `lutAngle`).
 */
export class HydroCanvasEngine {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D | null;
  private resizeObserver: ResizeObserver | null = null;
  private motionMediaQuery: MediaQueryList | null = null;
  private motionMediaListener: ((e: MediaQueryListEvent) => void) | null = null;
  private unsubConductor: (() => void) | null = null;

  private rafId = 0;
  private running = false;
  private destroyed = false;
  private lastTs = 0;
  private simTime = 0;

  // Logical & physical dimensions
  private cssWidth = 0;
  private cssHeight = 0;
  private dpr = 1;
  private logicalWidth = 0;
  private logicalHeight = 0;

  // Theme & motion controls (swappable live without restarting rAF)
  private archetype: CockpitThemeArchetype;
  private palette: CockpitThemePalette;
  private motionFeel: CockpitMotionFeel;
  private prefersReducedMotion = false;
  private explicitReducedMotion: boolean | undefined;
  private paused = false;
  private speedMultiplier = 1;

  // Entity X-Ray, spatial node selection & hover focus (zero-alloc per-frame checks)
  private selectedEntityKey: string | null = null;
  private selectedEntityHash = 0;
  private selectedNodeIds = new Set<string>();
  private hasSelectedNodes = false;
  private hoveredNodeId: string | null = null;
  private hoveredNodeIndex = -1;
  private hasMixedPassFail = false;

  // Baked topology (updated ONLY when setLayout / setFrame is called)
  private pipes: BakedPipe[] = [];
  private nodes: BakedNodeBox[] = [];
  private nodeIndexById = new Map<string, number>();
  private latestFrame: AutomationCockpit.CockpitFrame | null = null;

  // Callback & conductor bridge
  private onNodeExcite?: HydroCanvasOptions['onNodeExcite'];
  private conductor?: XRayConductor;
  private lastExciteByNode = new Float64Array(0);

  // ── SoA TypedArray Pool 1: Liquid Packets (MAX_PACKETS = 192) ───────────
  private readonly pktPipeIndex = new Int16Array(MAX_PACKETS);
  private readonly pktTPos = new Float32Array(MAX_PACKETS);
  private readonly pktSpeed = new Float32Array(MAX_PACKETS);
  private readonly pktLengthNorm = new Float32Array(MAX_PACKETS);
  private readonly pktSeverityCode = new Uint8Array(MAX_PACKETS);
  private readonly pktAlpha = new Float32Array(MAX_PACKETS);
  private readonly pktActive = new Uint8Array(MAX_PACKETS);
  private readonly pktEntityHash = new Int32Array(MAX_PACKETS);
  private readonly pktPhase = new Float32Array(MAX_PACKETS);

  // ── SoA TypedArray Pool 2: Payload Capsules (MAX_CAPSULES = 36) ─────────
  private readonly capPipeIndex = new Int16Array(MAX_CAPSULES);
  private readonly capTPos = new Float32Array(MAX_CAPSULES);
  private readonly capSpeed = new Float32Array(MAX_CAPSULES);
  private readonly capSeverityCode = new Uint8Array(MAX_CAPSULES);
  private readonly capAlpha = new Float32Array(MAX_CAPSULES);
  private readonly capActive = new Uint8Array(MAX_CAPSULES);
  private readonly capEntityHash = new Int32Array(MAX_CAPSULES);
  private readonly capTextIndex = new Int16Array(MAX_CAPSULES);
  private readonly capTextWidth = new Float32Array(MAX_CAPSULES);
  private capsuleTexts: string[] = [];

  // ── SoA TypedArray Pool 3: Node Excitation Ripples (MAX_RIPPLES = 48) ───
  private readonly ripNodeIndex = new Int16Array(MAX_RIPPLES);
  private readonly ripX = new Float32Array(MAX_RIPPLES);
  private readonly ripY = new Float32Array(MAX_RIPPLES);
  private readonly ripW = new Float32Array(MAX_RIPPLES);
  private readonly ripH = new Float32Array(MAX_RIPPLES);
  private readonly ripAge = new Float32Array(MAX_RIPPLES);
  private readonly ripDuration = new Float32Array(MAX_RIPPLES);
  private readonly ripSeverityCode = new Uint8Array(MAX_RIPPLES);
  private readonly ripActive = new Uint8Array(MAX_RIPPLES);
  private rippleCursor = 0;

  // Reusable zero-GC scratch objects
  private readonly sampleHead: LutSample = { x: 0, y: 0, angle: 0 };
  private readonly samplePt: LutSample = { x: 0, y: 0, angle: 0 };

  constructor(canvas: HTMLCanvasElement, options: HydroCanvasOptions = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: true });
    this.archetype = options.archetype ?? 'rhine';
    this.palette = resolveCockpitPalette(
      this.archetype,
      options.palette as ResolvedPaletteInput | null | undefined,
    );
    this.motionFeel = options.motionFeel ?? 'hydro_glide';
    this.explicitReducedMotion = options.reducedMotion;
    this.speedMultiplier = options.speedMultiplier ?? 1;
    this.onNodeExcite = options.onNodeExcite;

    this.initReducedMotion();
    this.initResizeObserver();

    if (options.conductor) {
      this.connectConductor(options.conductor);
    }

    this.start();
  }

  // ── Lifecycle & Public Control APIs ─────────────────────────────────────

  public connectConductor(conductor: XRayConductor): void {
    if (this.unsubConductor) {
      this.unsubConductor();
      this.unsubConductor = null;
    }
    this.conductor = conductor;
    this.unsubConductor = conductor.subscribeHydro((signal) => {
      this.setSelectedEntity(signal.selectedEntityKey);
      this.setSelectedNodes(signal.selectedNodeIds);
      this.setHoveredNode(signal.hoveredNodeId);
      if (signal.frame !== this.latestFrame) {
        this.setFrame(signal.frame);
      }
    });
  }

  public setLayout(layout: SerpentineLayoutResult | HydroLayoutInput | null): void {
    this.pipes = [];
    this.nodes = [];
    this.nodeIndexById.clear();

    if (!layout) {
      this.clearPools();
      return;
    }

    this.logicalWidth = layout.viewport?.width ?? layout.width ?? this.cssWidth;
    this.logicalHeight = layout.viewport?.height ?? layout.height ?? this.cssHeight;
    this.syncCanvasBackingSize();

    const rawNodes: readonly HydroNodeBoxInput[] = Array.isArray(layout.nodes)
      ? layout.nodes
      : Object.values(layout.nodes);

    for (let i = 0; i < rawNodes.length; i++) {
      const n = rawNodes[i];
      const nodeId = n.nodeId ?? n.id ?? `node-${i}`;
      const w = n.w ?? n.width ?? 160;
      const h = n.h ?? n.height ?? 72;
      this.nodeIndexById.set(nodeId, this.nodes.length);
      this.nodes.push({
        nodeId,
        x: n.x,
        y: n.y,
        w,
        h,
        cx: n.x + w * 0.5,
        cy: n.y + h * 0.5,
        isSideTap: Boolean(n.isSideTap),
      });
    }
    this.lastExciteByNode = new Float64Array(this.nodes.length);
    this.hoveredNodeIndex = this.hoveredNodeId
      ? (this.nodeIndexById.get(this.hoveredNodeId) ?? -1)
      : -1;

    const rawPipes: readonly HydroPipeInput[] = layout.pipes
      ? layout.pipes
      : layout.edges
        ? Array.isArray(layout.edges)
          ? layout.edges
          : Object.values(layout.edges)
        : [];

    for (let i = 0; i < rawPipes.length; i++) {
      const p = rawPipes[i];
      if (!p.lutXY || !p.lutAngle || p.lutAngle.length < 2) continue;
      const totalLength = Math.max(1, p.totalLength ?? 1);
      const fromNodeId = p.from ?? p.source ?? '';
      const toNodeId = p.to ?? p.target ?? '';
      const edgeId = p.edgeId ?? p.id ?? `${fromNodeId}->${toNodeId}#${i}`;
      const track = normalizeTrack(p.track ?? p.kind);
      const isMacroArtery =
        edgeId.startsWith('edge:macro:') ||
        (fromNodeId.startsWith('macro:') && toNodeId.startsWith('macro:'));

      this.pipes.push({
        edgeId,
        fromNodeId,
        toNodeId,
        toNodeIndex: this.nodeIndexById.get(toNodeId) ?? -1,
        track,
        isMacroArtery,
        lutXY: p.lutXY,
        lutAngle: p.lutAngle,
        totalLength,
        flowRate: 1,
        severityCode: track === 'jump' ? SEV_CRITICAL : SEV_OK,
      });
    }

    this.seedPacketsFromTopology();
    this.applyFrameToTopology();
  }

  public setFrame(frame: AutomationCockpit.CockpitFrame | null): void {
    this.latestFrame = frame;
    this.applyFrameToTopology();
  }

  public setThemeColors(
    palette: ResolvedPaletteInput | CockpitThemePalette | null,
    archetype?: CockpitThemeArchetype,
  ): void {
    if (archetype) {
      this.archetype = archetype;
    }
    this.palette = resolveCockpitPalette(
      this.archetype,
      palette as ResolvedPaletteInput | null,
    );
  }

  public setMotionFeel(feel: CockpitMotionFeel): void {
    this.motionFeel = feel;
  }

  public setReducedMotion(reduced: boolean | undefined): void {
    this.explicitReducedMotion = reduced;
  }

  public setPaused(paused: boolean): void {
    this.paused = paused;
  }

  public setSpeed(multiplier: number): void {
    if (Number.isFinite(multiplier) && multiplier > 0) {
      this.speedMultiplier = Math.max(0.15, Math.min(4, multiplier));
    }
  }

  public setSelectedEntity(entityKey: string | null): void {
    this.selectedEntityKey = entityKey;
    this.selectedEntityHash = hashEntityKey(entityKey);
  }

  public getSelectedEntity(): string | null {
    return this.selectedEntityKey;
  }

  public setSelectedNodes(nodeIds: readonly string[]): void {
    this.selectedNodeIds.clear();
    for (let i = 0; i < nodeIds.length; i++) {
      const id = nodeIds[i];
      if (id) this.selectedNodeIds.add(id);
    }
    this.hasSelectedNodes = this.selectedNodeIds.size > 0;
  }

  public setHoveredNode(nodeId: string | null): void {
    this.hoveredNodeId = nodeId;
    this.hoveredNodeIndex = nodeId ? (this.nodeIndexById.get(nodeId) ?? -1) : -1;
  }

  public triggerNodeExcite(
    nodeId: string,
    severity: AutomationCockpit.StatusLevel = 'ok',
  ): void {
    const idx = this.nodeIndexById.get(nodeId);
    if (idx === undefined) return;
    this.spawnRipple(idx, severityToCode(severity));
  }

  public start(): void {
    if (this.running || this.destroyed) return;
    this.running = true;
    this.lastTs = typeof performance !== 'undefined' ? performance.now() : 0;
    this.rafId = window.requestAnimationFrame(this.tick);
  }

  public stop(): void {
    this.running = false;
    if (this.rafId) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }

  public destroy(): void {
    this.destroyed = true;
    this.stop();
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    if (this.motionMediaQuery && this.motionMediaListener) {
      this.motionMediaQuery.removeEventListener('change', this.motionMediaListener);
      this.motionMediaListener = null;
    }
    if (this.unsubConductor) {
      this.unsubConductor();
      this.unsubConductor = null;
    }
    this.clearPools();
    this.pipes = [];
    this.nodes = [];
    this.nodeIndexById.clear();
  }

  // ── Initialization Helpers ──────────────────────────────────────────────

  private isReducedMotion(): boolean {
    return this.explicitReducedMotion ?? this.prefersReducedMotion;
  }

  private initReducedMotion(): void {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    this.prefersReducedMotion = mq.matches;
    this.motionMediaQuery = mq;
    this.motionMediaListener = (ev: MediaQueryListEvent) => {
      this.prefersReducedMotion = ev.matches;
    };
    mq.addEventListener('change', this.motionMediaListener);
  }

  private initResizeObserver(): void {
    this.syncCanvasBackingSize();
    if (typeof ResizeObserver === 'undefined') return;
    this.resizeObserver = new ResizeObserver(() => {
      this.syncCanvasBackingSize();
    });
    this.resizeObserver.observe(this.canvas);
  }

  private syncCanvasBackingSize(): void {
    const rect = this.canvas.getBoundingClientRect();
    // Prefer unscaled clientWidth/Height so CSS-transformed L2 micro pan worlds keep exact 1:1 resolution
    const w = Math.max(
      1,
      Math.round(this.canvas.clientWidth || this.logicalWidth || rect.width || 1),
    );
    const h = Math.max(
      1,
      Math.round(this.canvas.clientHeight || this.logicalHeight || rect.height || 1),
    );
    const maxDpr = w * h > 1_600_000 ? 1.5 : 2.25;
    const dpr = typeof window !== 'undefined' ? Math.min(maxDpr, window.devicePixelRatio || 1) : 1;

    if (w !== this.cssWidth || h !== this.cssHeight || dpr !== this.dpr) {
      this.cssWidth = w;
      this.cssHeight = h;
      this.dpr = dpr;
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
    }
  }

  private clearPools(): void {
    this.pktActive.fill(0);
    this.capActive.fill(0);
    this.ripActive.fill(0);
    this.capsuleTexts = [];
  }

  // ── Pool Seeding (runs ONLY on layout / frame updates, never per frame) ──

  private seedPacketsFromTopology(): void {
    this.pktActive.fill(0);
    const pipeCount = this.pipes.length;
    if (pipeCount === 0) return;

    let slot = 0;
    for (let pi = 0; pi < pipeCount && slot < MAX_PACKETS; pi++) {
      const pipe = this.pipes[pi];
      const basePxPerSec =
        pipe.track === 'skip'
          ? 240
          : pipe.track === 'jump'
            ? 265
            : pipe.track === 'side_tap'
              ? 110
              : 155;
      const desiredCount =
        pipe.track === 'side_tap'
          ? 2
          : pipe.track === 'jump'
            ? 3
            : pipe.totalLength > 260
              ? 4
              : 3;

      const ribbonPx =
        pipe.track === 'skip'
          ? 36
          : pipe.track === 'jump'
            ? 56
            : pipe.track === 'side_tap'
              ? 28
              : pipe.isMacroArtery
                ? Math.min(168, Math.max(62, pipe.totalLength * 0.42))
                : Math.min(130, Math.max(46, pipe.totalLength * 0.34));

      const normSpeed = Math.max(0.12, Math.min(1.8, basePxPerSec / pipe.totalLength));
      const normLen = Math.max(0.08, Math.min(0.62, ribbonPx / pipe.totalLength));

      for (let k = 0; k < desiredCount && slot < MAX_PACKETS; k++) {
        this.pktActive[slot] = 1;
        this.pktPipeIndex[slot] = pi;
        this.pktTPos[slot] = ((k / desiredCount) + ((pi * 0.17) % 1)) % 1;
        this.pktSpeed[slot] = normSpeed * (0.92 + (k % 3) * 0.08);
        this.pktLengthNorm[slot] = normLen;
        this.pktSeverityCode[slot] = pipe.severityCode;
        this.pktAlpha[slot] = 0.88;
        this.pktEntityHash[slot] = 0;
        this.pktPhase[slot] = (pi * 1.13 + k * 2.09) % TWO_PI;
        slot++;
      }
    }
  }

  private applyFrameToTopology(): void {
    const frame = this.latestFrame;
    if (!frame || this.pipes.length === 0) {
      this.capActive.fill(0);
      this.capsuleTexts = [];
      return;
    }

    // Update per-pipe flow rates & severities from real frame.edgePayloads
    for (let pi = 0; pi < this.pipes.length; pi++) {
      const pipe = this.pipes[pi];
      const payload = frame.edgePayloads[pipe.edgeId];
      if (payload) {
        pipe.flowRate = Math.max(0.25, Math.min(2.6, payload.flowRate > 0 ? Math.log2(payload.flowRate + 2) * 0.65 : 0.45));
        pipe.severityCode =
          pipe.track === 'jump'
            ? Math.max(SEV_WARN, severityToCode(payload.severity))
            : severityToCode(payload.severity);
      } else {
        const toNode = frame.nodeFrames[pipe.toNodeId];
        if (toNode) {
          pipe.severityCode =
            toNode.health === 'critical'
              ? SEV_CRITICAL
              : toNode.health === 'warning'
                ? SEV_WARN
                : pipe.track === 'jump'
                  ? SEV_CRITICAL
                  : SEV_OK;
        }
      }
    }

    // Detect mixed PASS (ok) vs FAIL (critical) telemetry (e.g. Model Eval Arena)
    let sawOk = false;
    let sawCrit = false;
    for (let e = 0; e < frame.entities.length; e++) {
      const st = frame.entities[e].status;
      if (st === 'ok') sawOk = true;
      else if (st === 'critical') sawCrit = true;
      if (sawOk && sawCrit) break;
    }
    this.hasMixedPassFail = sawOk && sawCrit;

    // Bind packet severities directly from per-capsule PASS/FAIL status so mixed
    // green PASS & red FAIL droplets flow proportionally along the same pipe!
    const entityKeys = frame.entities.map((e) => e.entityKey);
    for (let s = 0; s < MAX_PACKETS; s++) {
      if (!this.pktActive[s]) continue;
      const pipe = this.pipes[this.pktPipeIndex[s]];
      if (!pipe) {
        this.pktActive[s] = 0;
        continue;
      }
      const payload = frame.edgePayloads[pipe.edgeId];
      if (payload && payload.capsules.length > 0) {
        const cap = payload.capsules[s % payload.capsules.length];
        this.pktEntityHash[s] = hashEntityKey(cap.entityKey);
        this.pktSeverityCode[s] =
          pipe.track === 'jump'
            ? SEV_CRITICAL
            : severityToCode(cap.severity);
      } else if (entityKeys.length > 0) {
        const ent = frame.entities[s % frame.entities.length];
        this.pktEntityHash[s] = hashEntityKey(ent.entityKey);
        this.pktSeverityCode[s] =
          pipe.track === 'jump'
            ? SEV_CRITICAL
            : this.hasMixedPassFail
              ? severityToCode(ent.status)
              : pipe.severityCode;
      } else {
        this.pktEntityHash[s] = 0;
        this.pktSeverityCode[s] = pipe.severityCode;
      }
    }

    // Update floating payload capsules in-place when pipe slot matches so 3s live SSE ticks
    // refresh text/severity smoothly without teleporting gliding capsules back to t=0!
    const prevCapActive = new Uint8Array(this.capActive);
    const prevCapPipe = new Int16Array(this.capPipeIndex);
    const prevCapT = new Float32Array(this.capTPos);

    this.capActive.fill(0);
    this.capsuleTexts = [];
    const ctx = this.ctx;
    if (ctx) {
      ctx.font = CAPSULE_FONT;
    }

    let capSlot = 0;
    for (let pi = 0; pi < this.pipes.length && capSlot < MAX_CAPSULES; pi++) {
      const pipe = this.pipes[pi];
      if (pipe.totalLength < 48) continue;
      const payload = frame.edgePayloads[pipe.edgeId];
      const capsules = payload?.capsules ?? [];

      // Limit capsules per pipe to avoid visual clutter
      const maxPerPipe = pipe.track === 'side_tap' ? 1 : 2;
      const count = Math.min(maxPerPipe, capsules.length);

      for (let c = 0; c < count && capSlot < MAX_CAPSULES; c++) {
        const cap = capsules[c];
        const fitted = fitCapsuleText(ctx, cap.text);
        if (!fitted.text) continue;
        const textIdx = this.capsuleTexts.length;
        this.capsuleTexts.push(fitted.text);

        const keepPos = prevCapActive[capSlot] === 1 && prevCapPipe[capSlot] === pi;
        this.capActive[capSlot] = 1;
        this.capPipeIndex[capSlot] = pi;
        this.capTPos[capSlot] = keepPos
          ? prevCapT[capSlot]
          : (0.18 + c * 0.46 + ((pi * 0.23) % 0.3)) % 0.92;
        this.capSpeed[capSlot] = Math.max(0.08, Math.min(0.65, 92 / pipe.totalLength));
        this.capSeverityCode[capSlot] = severityToCode(cap.severity);
        this.capAlpha[capSlot] = 1;
        this.capEntityHash[capSlot] = hashEntityKey(cap.entityKey);
        this.capTextIndex[capSlot] = textIdx;
        this.capTextWidth[capSlot] = fitted.width;
        capSlot++;
      }

      // If no edge-specific capsules were provided on a main pipe, synthesize from nodeFrames entityValues
      if (count === 0 && pipe.track === 'main' && frame.entities.length > 0 && capSlot < MAX_CAPSULES) {
        const ent = frame.entities[pi % frame.entities.length];
        const toFrame = frame.nodeFrames[pipe.toNodeId];
        const ev = toFrame?.entityValues[ent.entityKey];
        const rawText = ev ? `${ent.label} · ${ev.display}` : ent.label;
        const fitted = fitCapsuleText(ctx, rawText);
        if (!fitted.text) continue;
        const textIdx = this.capsuleTexts.length;
        this.capsuleTexts.push(fitted.text);

        const keepPos = prevCapActive[capSlot] === 1 && prevCapPipe[capSlot] === pi;
        this.capActive[capSlot] = 1;
        this.capPipeIndex[capSlot] = pi;
        this.capTPos[capSlot] = keepPos
          ? prevCapT[capSlot]
          : (0.22 + ((pi * 0.29) % 0.55)) % 0.92;
        this.capSpeed[capSlot] = Math.max(0.08, Math.min(0.55, 86 / pipe.totalLength));
        this.capSeverityCode[capSlot] = severityToCode(ev?.status ?? ent.status);
        this.capAlpha[capSlot] = 1;
        this.capEntityHash[capSlot] = hashEntityKey(ent.entityKey);
        this.capTextIndex[capSlot] = textIdx;
        this.capTextWidth[capSlot] = fitted.width;
        capSlot++;
      }
    }
  }

  private spawnRipple(nodeIdx: number, severityCode: number): void {
    if (nodeIdx < 0 || nodeIdx >= this.nodes.length) return;
    const node = this.nodes[nodeIdx];
    const now = this.simTime;
    // Throttle ripples on the same node to prevent visual flooding
    if (now - this.lastExciteByNode[nodeIdx] < 0.42) return;
    this.lastExciteByNode[nodeIdx] = now;

    const slot = this.rippleCursor;
    this.rippleCursor = (this.rippleCursor + 1) % MAX_RIPPLES;

    this.ripActive[slot] = 1;
    this.ripNodeIndex[slot] = nodeIdx;
    this.ripX[slot] = node.x;
    this.ripY[slot] = node.y;
    this.ripW[slot] = node.w;
    this.ripH[slot] = node.h;
    this.ripAge[slot] = 0;
    this.ripDuration[slot] = this.motionFeel === 'crisp_spring' ? 0.52 : 0.68;
    this.ripSeverityCode[slot] = severityCode;

    const sev = codeToSeverity(severityCode);
    if (this.onNodeExcite) {
      this.onNodeExcite(node.nodeId, 1, sev);
    }
    if (this.conductor) {
      this.conductor.notifyNodeExcite(node.nodeId, 1, sev);
    }
  }

  // ── 60fps Main Animation & Render Loop (Zero Heap Allocations!) ─────────

  private readonly tick = (nowTs: number): void => {
    if (!this.running || this.destroyed) return;

    const rawDt = Math.min(0.05, Math.max(0, (nowTs - this.lastTs) / 1000));
    this.lastTs = nowTs;

    const reduced = this.isReducedMotion();
    const effectiveDt = this.paused
      ? 0
      : rawDt * this.speedMultiplier * (reduced ? 0.22 : 1.0);

    this.simTime += effectiveDt;
    this.stepSimulation(effectiveDt);
    this.renderFrame(reduced);

    this.rafId = window.requestAnimationFrame(this.tick);
  };

  private stepSimulation(dt: number): void {
    if (dt <= 0) return;

    // Motion feel velocity modulation
    const isRelay = this.motionFeel === 'relay_step';
    const isSpring = this.motionFeel === 'crisp_spring';

    // 1) Advance liquid packets
    for (let i = 0; i < MAX_PACKETS; i++) {
      if (!this.pktActive[i]) continue;
      const pi = this.pktPipeIndex[i];
      const pipe = this.pipes[pi];
      if (!pipe) {
        this.pktActive[i] = 0;
        continue;
      }

      let velMod = pipe.flowRate;
      if (isRelay) {
        // Discrete mechanical cadence bursts
        const pulse = Math.sin(this.simTime * 8.5 + this.pktPhase[i]);
        velMod *= pulse > -0.15 ? 1.35 : 0.25;
      } else if (isSpring) {
        // Snappy mid-pipe surge
        const t = this.pktTPos[i];
        velMod *= 0.85 + Math.sin(t * Math.PI) * 0.55;
      }

      const prevT = this.pktTPos[i];
      let nextT = prevT + this.pktSpeed[i] * velMod * dt;
      if (prevT < 0.96 && nextT >= 0.96 && pipe.toNodeIndex >= 0) {
        this.spawnRipple(pipe.toNodeIndex, this.pktSeverityCode[i]);
      }
      if (nextT >= 1 + this.pktLengthNorm[i]) {
        nextT -= 1 + this.pktLengthNorm[i];
      }
      this.pktTPos[i] = nextT;
    }

    // 2) Advance floating data payload capsules
    for (let i = 0; i < MAX_CAPSULES; i++) {
      if (!this.capActive[i]) continue;
      const pipe = this.pipes[this.capPipeIndex[i]];
      if (!pipe) {
        this.capActive[i] = 0;
        continue;
      }
      let velMod = 0.82 + pipe.flowRate * 0.22;
      if (isRelay) {
        velMod *= Math.sin(this.simTime * 6.0 + i) > 0 ? 1.2 : 0.45;
      }
      let nextT = this.capTPos[i] + this.capSpeed[i] * velMod * dt;
      if (nextT > 0.95) {
        nextT = 0.06;
      }
      this.capTPos[i] = nextT;
    }

    // 3) Advance node excitation ripples
    for (let i = 0; i < MAX_RIPPLES; i++) {
      if (!this.ripActive[i]) continue;
      const nextAge = this.ripAge[i] + dt / this.ripDuration[i];
      if (nextAge >= 1) {
        this.ripActive[i] = 0;
      } else {
        this.ripAge[i] = nextAge;
      }
    }
  }

  private renderFrame(reduced: boolean): void {
    const ctx = this.ctx;
    if (!ctx) return;

    const w = this.cssWidth;
    const h = this.cssHeight;
    if (w <= 0 || h <= 0) return;

    const lw = this.logicalWidth > 0 ? this.logicalWidth : w;
    const lh = this.logicalHeight > 0 ? this.logicalHeight : h;
    const sx = (w / lw) * this.dpr;
    const sy = (h / lh) * this.dpr;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.setTransform(sx, 0, 0, sy, 0, 0);

    if (this.pipes.length === 0) return;

    const hasEntityLock = this.selectedEntityHash !== 0;
    const glowAlpha = this.palette.glowAlpha;

    // ── Pass 1: Node Excitation Halos & Ripples (drawn beneath capsules) ────
    this.renderRipples(ctx);

    // ── Pass 1.5: Spatial Node-Selection Connected Pipe Highlight Halo ──────
    if (this.hasSelectedNodes) {
      this.renderSelectedPipeHalos(ctx, glowAlpha);
    }

    // ── Pass 2: Liquid Hydro Ribbons across all 6 tracks ────────────────────
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    for (let i = 0; i < MAX_PACKETS; i++) {
      if (!this.pktActive[i]) continue;
      const pipe = this.pipes[this.pktPipeIndex[i]];
      if (!pipe) continue;

      const headT = this.pktTPos[i];
      const tailT = headT - this.pktLengthNorm[i];
      const t0 = tailT < 0 ? 0 : tailT;
      const t1 = headT > 1 ? 1 : headT;
      if (t1 - t0 < 0.004) continue;

      const isSelectedEntity =
        hasEntityLock && this.pktEntityHash[i] === this.selectedEntityHash;
      const isSelectedNodeEdge =
        this.hasSelectedNodes &&
        (this.selectedNodeIds.has(pipe.fromNodeId) ||
          this.selectedNodeIds.has(pipe.toNodeId));
      const isHoveredEdge =
        this.hoveredNodeIndex >= 0 &&
        (pipe.toNodeIndex === this.hoveredNodeIndex ||
          pipe.fromNodeId === this.hoveredNodeId);

      const entityDim = hasEntityLock
        ? isSelectedEntity || isHoveredEdge || isSelectedNodeEdge
          ? 1.0
          : 0.30
        : this.hasSelectedNodes
          ? isSelectedNodeEdge || isHoveredEdge
            ? 1.0
            : 0.42
          : 1.0;

      const sevCode = this.pktSeverityCode[i];
      const trackColor = this.resolvePacketColor(pipe.track, sevCode);
      const coreColor = this.resolveCoreColor(sevCode);

      if (pipe.track === 'skip') {
        // Dashed fast express pulse along outer rail
        this.strokeLutSegment(ctx, pipe, t0, t1);
        ctx.save();
        ctx.setLineDash([7, 5]);
        ctx.lineDashOffset = -(this.simTime * 44);
        ctx.strokeStyle = trackColor;
        ctx.lineWidth = isSelectedEntity ? 3.8 : 3.0;
        ctx.globalAlpha = 0.86 * entityDim;
        ctx.stroke();
        ctx.restore();
      } else if (pipe.track === 'jump') {
        // Urgent restrained crimson pulse hugging inner cavity moat (no harsh rapid strobe)
        const pulse = reduced ? 0.84 : 0.72 + 0.28 * Math.sin(this.simTime * 4.2 + this.pktPhase[i]);
        this.strokeLutSegment(ctx, pipe, t0, t1);
        ctx.strokeStyle = trackColor;
        ctx.lineWidth = 8.5;
        ctx.globalAlpha = Math.min(0.58, (glowAlpha * 0.72 + 0.14) * pulse * entityDim);
        ctx.stroke();

        ctx.lineWidth = 3.8;
        ctx.globalAlpha = 0.92 * pulse * entityDim;
        ctx.stroke();

        // Crisp luminous core
        const coreStart = t0 + (t1 - t0) * 0.35;
        this.strokeLutSegment(ctx, pipe, coreStart, t1);
        ctx.strokeStyle = '#ffe4e6';
        ctx.lineWidth = 1.3;
        ctx.globalAlpha = 0.88 * pulse * entityDim;
        ctx.stroke();
      } else if (pipe.track === 'side_tap') {
        // Amber archive drops gliding cleanly down side-tap spur
        this.strokeLutSegment(ctx, pipe, t0, t1);
        ctx.strokeStyle = trackColor;
        ctx.lineWidth = 2.8;
        ctx.globalAlpha = 0.76 * entityDim;
        ctx.stroke();

        sampleLut(pipe.lutXY, pipe.lutAngle, t1, this.sampleHead);
        ctx.beginPath();
        ctx.arc(this.sampleHead.x, this.sampleHead.y, 3.0, 0, TWO_PI);
        ctx.fillStyle = trackColor;
        ctx.globalAlpha = 0.92 * entityDim;
        ctx.fill();
      } else {
        // Main / Fork / Merge surgical 3-layer laminar hydro ribbon (bolder arterial conduit for Macro L0)
        const isArtery = pipe.isMacroArtery;
        this.strokeLutSegment(ctx, pipe, t0, t1);

        // Layer A: soft restrained outer glow (prevents muddy bleed on dense parallel tracks)
        if (glowAlpha > 0.04) {
          ctx.strokeStyle = trackColor;
          ctx.lineWidth = isArtery
            ? isSelectedEntity ? 14.0 : 11.5
            : isSelectedEntity ? 10.5 : 8.0;
          ctx.globalAlpha =
            glowAlpha * (isArtery ? 0.72 : isSelectedEntity ? 0.78 : 0.54) * entityDim;
          ctx.stroke();
        }

        // Layer B: crisp saturated laminar fluid body (5.0px monumental arterial flow on L0 macro)
        ctx.strokeStyle = trackColor;
        ctx.lineWidth = isArtery
          ? isSelectedEntity ? 5.8 : 5.0
          : isSelectedEntity ? 4.4 : 3.4;
        ctx.globalAlpha = (isArtery ? 0.94 : 0.90) * entityDim;
        ctx.stroke();

        // Layer C: surgical laminar specular sheen on leading 56%
        const coreT0 = t0 + (t1 - t0) * 0.44;
        this.strokeLutSegment(ctx, pipe, coreT0, t1);
        ctx.strokeStyle = coreColor;
        ctx.lineWidth = isArtery
          ? isSelectedEntity ? 2.1 : 1.75
          : isSelectedEntity ? 1.55 : 1.15;
        ctx.globalAlpha = 0.90 * entityDim;
        ctx.stroke();

        // Leading droplet head bead
        if (headT > 0.02 && headT < 0.99) {
          sampleLut(pipe.lutXY, pipe.lutAngle, t1, this.sampleHead);
          ctx.beginPath();
          ctx.arc(
            this.sampleHead.x,
            this.sampleHead.y,
            isArtery ? (isSelectedEntity ? 4.0 : 3.2) : (isSelectedEntity ? 3.2 : 2.35),
            0,
            TWO_PI,
          );
          ctx.fillStyle = coreColor;
          ctx.globalAlpha = 0.96 * entityDim;
          ctx.fill();
        }
      }
    }

    // ── Pass 3: Crisp Floating Data Payload Capsules ────────────────────────
    this.renderCapsules(ctx, lw, lh, hasEntityLock);

    ctx.globalAlpha = 1;
  }

  private renderSelectedPipeHalos(
    ctx: CanvasRenderingContext2D,
    glowAlpha: number,
  ): void {
    const isHud = this.archetype === 'atc' || this.archetype === 'wandering';
    const haloColor = this.palette.accent;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    for (let pi = 0; pi < this.pipes.length; pi++) {
      const pipe = this.pipes[pi];
      const touchesSelection =
        this.selectedNodeIds.has(pipe.fromNodeId) ||
        this.selectedNodeIds.has(pipe.toNodeId);
      if (!touchesSelection) continue;

      const lut = pipe.lutXY;
      const count = pipe.lutAngle.length;
      if (count < 2) continue;

      ctx.beginPath();
      ctx.moveTo(lut[0], lut[1]);
      // Stride through pre-baked LUT for crisp smooth highlight with zero allocations
      const stride = count > 80 ? 2 : 1;
      for (let k = stride; k < count; k += stride) {
        ctx.lineTo(lut[k * 2], lut[k * 2 + 1]);
      }
      ctx.lineTo(lut[(count - 1) * 2], lut[(count - 1) * 2 + 1]);

      ctx.strokeStyle = haloColor;
      ctx.lineWidth = 10;
      ctx.globalAlpha = isHud ? Math.max(0.22, glowAlpha * 0.42) : 0.16;
      ctx.stroke();

      ctx.lineWidth = 2.2;
      ctx.globalAlpha = isHud ? 0.62 : 0.45;
      ctx.stroke();
    }
  }

  private renderRipples(ctx: CanvasRenderingContext2D): void {
    const isHud = this.archetype === 'atc' || this.archetype === 'wandering';
    for (let i = 0; i < MAX_RIPPLES; i++) {
      if (!this.ripActive[i]) continue;
      const age = this.ripAge[i];
      const easeOut = 1 - (1 - age) * (1 - age);
      const expand = 2 + easeOut * 11;
      const alpha = (1 - age) * (isHud ? 0.68 : 0.44);
      if (alpha <= 0.01) continue;

      const x = this.ripX[i] - expand;
      const y = this.ripY[i] - expand;
      const w = this.ripW[i] + expand * 2;
      const h = this.ripH[i] + expand * 2;
      const sev = this.ripSeverityCode[i];
      const color =
        sev === SEV_CRITICAL
          ? this.palette.sevCritical
          : sev === SEV_WARN
            ? this.palette.sevWarn
            : this.palette.accent;

      ctx.strokeStyle = color;
      ctx.lineWidth = 1.6 * (1 - age * 0.4);
      ctx.globalAlpha = alpha;
      ctx.strokeRect(x, y, w, h);
    }
  }

  private traceCapsulePath(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
  ): void {
    ctx.beginPath();
    if (this.archetype === 'atc' || this.archetype === 'wandering') {
      // Tactical 45° chamfered HUD pill (top-right & bottom-left)
      const c = 4;
      ctx.moveTo(x, y);
      ctx.lineTo(x + w - c, y);
      ctx.lineTo(x + w, y + c);
      ctx.lineTo(x + w, y + h);
      ctx.lineTo(x + c, y + h);
      ctx.lineTo(x, y + h - c);
      ctx.closePath();
    } else if (this.archetype === 'rhine') {
      // Subtle 2.5px precision rounded technical pill
      const r = 2.5;
      ctx.moveTo(x + r, y);
      ctx.lineTo(x + w - r, y);
      ctx.quadraticCurveTo(x + w, y, x + w, y + r);
      ctx.lineTo(x + w, y + h - r);
      ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
      ctx.lineTo(x + r, y + h);
      ctx.quadraticCurveTo(x, y + h, x, y + h - r);
      ctx.lineTo(x, y + r);
      ctx.quadraticCurveTo(x, y, x + r, y);
      ctx.closePath();
    } else {
      // Editorial crisp architectural rectangle
      ctx.rect(x, y, w, h);
    }
  }

  private renderCapsules(
    ctx: CanvasRenderingContext2D,
    logicalW: number,
    logicalH: number,
    hasEntityLock: boolean,
  ): void {
    ctx.font = CAPSULE_FONT;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';

    const isHud = this.archetype === 'atc' || this.archetype === 'wandering';
    const isEditorial = this.archetype === 'editorial';

    // Draw calm non-selected capsules first, then crisp highlighted X-Ray entity capsules on top
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < MAX_CAPSULES; i++) {
        if (!this.capActive[i]) continue;
        const isSelected =
          hasEntityLock && this.capEntityHash[i] === this.selectedEntityHash;
        if (pass === 0 && isSelected) continue;
        if (pass === 1 && !isSelected) continue;

        const pipe = this.pipes[this.capPipeIndex[i]];
        if (!pipe) continue;

        const t = this.capTPos[i];
        if (t < 0.06 || t > 0.94) continue;

        const textIdx = this.capTextIndex[i];
        const text = this.capsuleTexts[textIdx];
        if (!text) continue;

        sampleLut(pipe.lutXY, pipe.lutAngle, t, this.sampleHead);
        const boxW = Math.min(
          CAPSULE_MAX_WIDTH,
          Math.ceil(this.capTextWidth[i]) + CAPSULE_CHROME_W,
        );
        const boxH = CAPSULE_HEIGHT;

        // Offset gently perpendicular/above the pipe so the laminar liquid core stays unobstructed
        const nx = -Math.sin(this.sampleHead.angle);
        const ny = Math.cos(this.sampleHead.angle);
        const offsetMag = ny > 0 ? -14 : 14;
        let cx = this.sampleHead.x + nx * offsetMag * 0.32;
        let cy = this.sampleHead.y - 13;

        // Clamp strictly inside logical stage bounds so capsules never clip off-canvas
        const halfW = boxW * 0.5;
        const halfH = boxH * 0.5;
        if (cx - halfW < 10) cx = 10 + halfW;
        else if (cx + halfW > logicalW - 10) cx = logicalW - 10 - halfW;
        if (cy - halfH < 8) cy = 8 + halfH;
        else if (cy + halfH > logicalH - 8) cy = logicalH - 8 - halfH;

        const rx = Math.round(cx - halfW);
        const ry = Math.round(cy - halfH);

        const sev = this.capSeverityCode[i];
        const isDark = this.archetype === 'atc' || this.archetype === 'wandering';
        const passGreen = isDark ? '#00ff88' : '#10b981';
        const failRed = isDark ? '#ff3b4e' : '#f43f5e';
        const borderColor =
          sev === SEV_CRITICAL
            ? failRed
            : sev === SEV_WARN
              ? this.palette.sevWarn
              : this.hasMixedPassFail
                ? passGreen
                : isSelected
                  ? this.palette.accent
                  : this.palette.capsuleBorder;

        // Calm low-energy translucent backdrop when another entity is locked in X-Ray
        const alpha = hasEntityLock ? (isSelected ? 1.0 : 0.46) : 0.92;

        // Subtle outer glow halo ONLY for locked X-Ray entity
        if (isSelected) {
          this.traceCapsulePath(ctx, rx - 1.5, ry - 1.5, boxW + 3, boxH + 3);
          ctx.fillStyle = borderColor;
          ctx.globalAlpha = isHud
            ? Math.min(0.28, this.palette.glowAlpha * 0.45)
            : 0.16;
          ctx.fill();
        }

        // Glass-refined backdrop fill
        this.traceCapsulePath(ctx, rx, ry, boxW, boxH);
        ctx.fillStyle = this.palette.capsuleBg;
        ctx.globalAlpha = isSelected ? 0.97 : alpha * (isHud ? 0.86 : 0.88);
        ctx.fill();

        // Crisp 1px/1.4px perimeter border
        ctx.strokeStyle = isSelected || !hasEntityLock ? borderColor : this.palette.borderStrong;
        ctx.lineWidth = isSelected ? 1.4 : 0.95;
        ctx.globalAlpha = alpha;
        ctx.stroke();

        // Top subtle specular rim highlight on selected capsule
        if (isSelected) {
          ctx.beginPath();
          ctx.moveTo(rx + 2, ry + 1);
          ctx.lineTo(rx + boxW - (isHud ? 5 : 2), ry + 1);
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 0.75;
          ctx.globalAlpha = isHud ? 0.24 : 0.35;
          ctx.stroke();
        }

        // Left status indicator (2.5px editorial rule vs crisp 3.5x5 HUD/Swiss pip)
        ctx.fillStyle = borderColor;
        ctx.globalAlpha = alpha;
        if (isEditorial) {
          ctx.fillRect(rx, ry, 2.5, boxH);
        } else {
          ctx.fillRect(rx + 4, ry + (boxH - 5) * 0.5, 3.5, 5);
        }

        // Crisp monospace payload text
        ctx.fillStyle = this.palette.capsuleInk;
        ctx.globalAlpha = alpha;
        ctx.fillText(text, rx + (isEditorial ? 7 : 10), ry + boxH * 0.5 + 0.5);
      }
    }
  }

  private strokeLutSegment(
    ctx: CanvasRenderingContext2D,
    pipe: BakedPipe,
    t0: number,
    t1: number,
  ): void {
    const span = t1 - t0;
    const steps = Math.max(3, Math.min(RIBBON_SEGMENTS, Math.ceil(span * 24)));
    ctx.beginPath();
    for (let s = 0; s <= steps; s++) {
      const t = t0 + (span * s) / steps;
      sampleLut(pipe.lutXY, pipe.lutAngle, t, this.samplePt);
      if (s === 0) ctx.moveTo(this.samplePt.x, this.samplePt.y);
      else ctx.lineTo(this.samplePt.x, this.samplePt.y);
    }
  }

  private resolvePacketColor(track: HydroTrackKind, sevCode: number): string {
    const isDark = this.archetype === 'atc' || this.archetype === 'wandering';
    const passGreen = isDark ? '#00ff88' : '#10b981';
    const failRed = isDark ? '#ff3b4e' : '#f43f5e';

    if (track === 'jump') return failRed;
    if (track === 'skip') return this.palette.trackSkip;
    if (track === 'side_tap') return this.palette.trackSideTap;
    if (sevCode === SEV_CRITICAL) return failRed;
    if (sevCode === SEV_WARN) return this.palette.sevWarn;
    if (this.hasMixedPassFail && sevCode === SEV_OK) return passGreen;
    if (track === 'fork') return this.palette.trackFork;
    if (track === 'merge') return this.palette.trackMerge;
    return this.palette.trackMain;
  }

  private resolveCoreColor(sevCode: number): string {
    if (sevCode === SEV_CRITICAL) return '#ffe4e6';
    if (sevCode === SEV_WARN) return '#fef3c7';
    if (this.hasMixedPassFail && sevCode === SEV_OK) return '#d1fae5';
    return this.palette.trackMainCore;
  }
}

export default HydroCanvasEngine;
