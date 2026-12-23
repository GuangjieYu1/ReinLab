import {
  createContext,
  createElement,
  useContext,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import type { AutomationCockpit } from '../../../../../../packages/contracts/src/automation-cockpit';

export type CockpitClockMode = 'live' | 'replay';
export type CockpitLod = 'overview' | 'xray' | 'internals';

export const HISTORY_RING_CAPACITY = 60;

export interface ClockStateSnapshot {
  clockMode: CockpitClockMode;
  replayIndex: number;
  historyLength: number;
  canReplay: boolean;
  asOf: string | null;
  runId: string | null;
}

export interface NodeXRaySnapshot {
  nodeId: string;
  nodeFrame: AutomationCockpit.NodeFrame | null;
  selectedEntityKey: string | null;
  entityValue: AutomationCockpit.NodeEntityValue | null;
  isHovered: boolean;
  lod: CockpitLod;
}

export interface HydroConductorSignal {
  frame: AutomationCockpit.CockpitFrame | null;
  selectedEntityKey: string | null;
  hoveredNodeId: string | null;
  clockMode: CockpitClockMode;
  lod: CockpitLod;
}

export interface NodeExciteEvent {
  nodeId: string;
  intensity: number;
  severity: AutomationCockpit.StatusLevel;
  timestamp: number;
}

export interface CanvasRenderStats {
  totalRenders: number;
  windowRenders: number;
  rendersPerSec: number;
}

type Listener = () => void;
type HydroListener = (signal: HydroConductorSignal) => void;
type ExciteListener = (ev: NodeExciteEvent) => void;

// ── 3-Level Semantic Zoom Hysteresis Helper ────────────────────────────────
const ZOOM_MIN = 0.55;
const ZOOM_MAX = 2.15;
const OVERVIEW_TO_XRAY = 0.86;
const XRAY_TO_OVERVIEW = 0.74;
const XRAY_TO_INTERNALS = 1.32;
const INTERNALS_TO_XRAY = 1.18;

export function clampZoomScale(scale: number): number {
  if (!Number.isFinite(scale)) return 1;
  return Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, scale));
}

/**
 * Pure semantic zoom state transition with hysteresis bands to prevent flicker
 * when hovering near the zoom threshold boundaries.
 */
export function computeLodWithHysteresis(
  zoomScale: number,
  currentLod: CockpitLod,
): CockpitLod {
  const s = clampZoomScale(zoomScale);
  if (currentLod === 'overview') {
    if (s >= XRAY_TO_INTERNALS) return 'internals';
    if (s >= OVERVIEW_TO_XRAY) return 'xray';
    return 'overview';
  }
  if (currentLod === 'internals') {
    if (s <= XRAY_TO_OVERVIEW) return 'overview';
    if (s <= INTERNALS_TO_XRAY) return 'xray';
    return 'internals';
  }
  // currentLod === 'xray'
  if (s <= XRAY_TO_OVERVIEW) return 'overview';
  if (s >= XRAY_TO_INTERNALS) return 'internals';
  return 'xray';
}

export function defaultZoomForLod(lod: CockpitLod): number {
  if (lod === 'overview') return 0.68;
  if (lod === 'internals') return 1.5;
  return 1.0;
}

/**
 * L2 External Reactive Telemetry & Entity X-Ray Store.
 *
 * Uses topic-scoped subscriptions and referentially cached snapshots so React 19
 * `useSyncExternalStore` hooks re-render ONLY the affected slices (e.g. clicking
 * an entity row updates subscribed nodes/dock without re-rendering the Canvas
 * stage or static SVG pipe shell).
 */
export class XRayConductor {
  private liveFrame: AutomationCockpit.CockpitFrame | null = null;
  private historyFrames: AutomationCockpit.CockpitFrame[] = [];
  private clockMode: CockpitClockMode = 'live';
  private replayIndex = 0;
  private selectedEntityKey: string | null = null;
  private hoveredNodeId: string | null = null;
  private lod: CockpitLod = 'xray';
  private zoomScale = 1.0;

  // Topic-scoped React subscriber sets
  private readonly frameListeners = new Set<Listener>();
  private readonly entityListeners = new Set<Listener>();
  private readonly hoverListeners = new Set<Listener>();
  private readonly lodListeners = new Set<Listener>();
  private readonly clockListeners = new Set<Listener>();
  private readonly nodeListeners = new Map<string, Set<Listener>>();

  // Non-React imperative listeners (Canvas 2D Hydro Kernel, DOM excitation pulses)
  private readonly hydroListeners = new Set<HydroListener>();
  private readonly exciteListeners = new Set<ExciteListener>();

  // Cached referentially stable snapshots for useSyncExternalStore
  private clockSnapshot: ClockStateSnapshot;
  private readonly nodeSnapshots = new Map<string, NodeXRaySnapshot>();

  // Steady-state Canvas React render telemetry (must remain 0 renders/sec at steady state)
  public readonly canvasRenderCountRef: { current: number } = { current: 0 };
  private renderTimestamps: number[] = [];

  constructor(initial?: {
    lod?: CockpitLod;
    selectedEntityKey?: string | null;
    frame?: AutomationCockpit.CockpitFrame | null;
  }) {
    if (initial?.lod) {
      this.lod = initial.lod;
      this.zoomScale = defaultZoomForLod(initial.lod);
    }
    if (initial?.selectedEntityKey !== undefined) {
      this.selectedEntityKey = initial.selectedEntityKey;
    }
    this.clockSnapshot = this.buildClockSnapshot();
    if (initial?.frame) {
      this.pushFrame(initial.frame);
    }
  }

  // ── Read APIs ───────────────────────────────────────────────────────────

  public getActiveFrame(): AutomationCockpit.CockpitFrame | null {
    if (this.clockMode === 'replay' && this.historyFrames.length > 0) {
      const idx = Math.max(0, Math.min(this.historyFrames.length - 1, this.replayIndex));
      return this.historyFrames[idx] ?? this.liveFrame;
    }
    return this.liveFrame;
  }

  public getLiveFrame(): AutomationCockpit.CockpitFrame | null {
    return this.liveFrame;
  }

  public getHistoryFrames(): readonly AutomationCockpit.CockpitFrame[] {
    return this.historyFrames;
  }

  public getClockState(): ClockStateSnapshot {
    return this.clockSnapshot;
  }

  public getSelectedEntity(): string | null {
    return this.selectedEntityKey;
  }

  public getHoveredNode(): string | null {
    return this.hoveredNodeId;
  }

  public getLod(): CockpitLod {
    return this.lod;
  }

  public getZoomScale(): number {
    return this.zoomScale;
  }

  public getNodeXRay(nodeId: string): NodeXRaySnapshot {
    const existing = this.nodeSnapshots.get(nodeId);
    if (existing) return existing;
    const snap = this.buildNodeSnapshot(nodeId);
    this.nodeSnapshots.set(nodeId, snap);
    return snap;
  }

  public getHydroSignal(): HydroConductorSignal {
    return {
      frame: this.getActiveFrame(),
      selectedEntityKey: this.selectedEntityKey,
      hoveredNodeId: this.hoveredNodeId,
      clockMode: this.clockMode,
      lod: this.lod,
    };
  }

  // ── Canvas Steady-State Render Verification Helpers ─────────────────────

  public recordCanvasRender(): number {
    this.canvasRenderCountRef.current += 1;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.renderTimestamps.push(now);
    const cutoff = now - 2000;
    while (this.renderTimestamps.length > 0 && this.renderTimestamps[0] < cutoff) {
      this.renderTimestamps.shift();
    }
    return this.canvasRenderCountRef.current;
  }

  public resetCanvasRenderCount(): void {
    this.canvasRenderCountRef.current = 0;
    this.renderTimestamps = [];
  }

  public getCanvasRenderStats(): CanvasRenderStats {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const cutoff = now - 1000;
    let windowRenders = 0;
    for (let i = this.renderTimestamps.length - 1; i >= 0; i--) {
      if (this.renderTimestamps[i] >= cutoff) windowRenders += 1;
      else break;
    }
    return {
      totalRenders: this.canvasRenderCountRef.current,
      windowRenders,
      rendersPerSec: windowRenders,
    };
  }

  // ── Mutation APIs ───────────────────────────────────────────────────────

  /**
   * Pushes a fresh telemetry snapshot into the live slot and 60-frame replay ring buffer.
   * Automatically selects the first entity if none is selected (or the previously selected
   * entity no longer exists in a newly switched flow).
   */
  public pushFrame(frame: AutomationCockpit.CockpitFrame): void {
    const prevFlowDigest = this.liveFrame?.flowDigest;
    const prevActive = this.getActiveFrame();
    this.liveFrame = frame;

    // Reset ring buffer if switched to a different flow topology
    if (prevFlowDigest && prevFlowDigest !== frame.flowDigest) {
      this.historyFrames = [frame];
      this.clockMode = 'live';
      this.replayIndex = 0;
    } else {
      const last = this.historyFrames[this.historyFrames.length - 1];
      const isDuplicate =
        last &&
        last.runId === frame.runId &&
        last.asOf === frame.asOf &&
        last.flowDigest === frame.flowDigest;
      if (isDuplicate) {
        this.historyFrames[this.historyFrames.length - 1] = frame;
      } else {
        this.historyFrames.push(frame);
        if (this.historyFrames.length > HISTORY_RING_CAPACITY) {
          const overflow = this.historyFrames.length - HISTORY_RING_CAPACITY;
          this.historyFrames.splice(0, overflow);
          this.replayIndex = Math.max(0, this.replayIndex - overflow);
        }
      }
      if (this.clockMode === 'live') {
        this.replayIndex = Math.max(0, this.historyFrames.length - 1);
      }
    }

    // Keep selectedEntityKey valid when switching flows or bootstrapping
    let entityChanged = false;
    if (frame.entities.length > 0) {
      const stillPresent =
        this.selectedEntityKey !== null &&
        frame.entities.some((e) => e.entityKey === this.selectedEntityKey);
      if (!stillPresent) {
        this.selectedEntityKey = frame.entities[0].entityKey;
        entityChanged = true;
      }
    } else if (this.selectedEntityKey !== null && prevFlowDigest !== frame.flowDigest) {
      this.selectedEntityKey = null;
      entityChanged = true;
    }

    const nextActive = this.getActiveFrame();
    const activeChanged = nextActive !== prevActive;

    this.refreshClockSnapshotAndNotify();
    if (entityChanged) {
      this.emitListeners(this.entityListeners);
    }
    if (activeChanged || entityChanged) {
      this.refreshAllNodeSnapshotsAndNotify();
    }
    if (activeChanged) {
      this.emitListeners(this.frameListeners);
    }
    this.emitHydro();
  }

  public clear(): void {
    this.liveFrame = null;
    this.historyFrames = [];
    this.clockMode = 'live';
    this.replayIndex = 0;
    this.selectedEntityKey = null;
    this.hoveredNodeId = null;
    this.refreshClockSnapshotAndNotify();
    this.refreshAllNodeSnapshotsAndNotify();
    this.emitListeners(this.entityListeners);
    this.emitListeners(this.hoverListeners);
    this.emitListeners(this.frameListeners);
    this.emitHydro();
  }

  public selectEntity(entityKey: string | null): void {
    if (this.selectedEntityKey === entityKey) return;
    this.selectedEntityKey = entityKey;
    // Only notify entity subscribers + node X-Ray subscribers + imperative hydro canvas!
    // NEVER notifies frameListeners -> Canvas stage & static SVG pipes do 0 React renders!
    this.emitListeners(this.entityListeners);
    this.refreshAllNodeSnapshotsAndNotify();
    this.emitHydro();
  }

  public setHoveredNode(nodeId: string | null): void {
    if (this.hoveredNodeId === nodeId) return;
    const prev = this.hoveredNodeId;
    this.hoveredNodeId = nodeId;
    this.emitListeners(this.hoverListeners);
    if (prev) this.refreshSingleNodeAndNotify(prev);
    if (nodeId) this.refreshSingleNodeAndNotify(nodeId);
    this.emitHydro();
  }

  public setLod(lod: CockpitLod): void {
    this.zoomScale = defaultZoomForLod(lod);
    if (this.lod === lod) return;
    this.lod = lod;
    this.emitListeners(this.lodListeners);
    this.refreshAllNodeSnapshotsAndNotify();
    this.emitHydro();
  }

  public setZoomScale(scale: number): CockpitLod {
    this.zoomScale = clampZoomScale(scale);
    const nextLod = computeLodWithHysteresis(this.zoomScale, this.lod);
    if (nextLod !== this.lod) {
      this.lod = nextLod;
      this.emitListeners(this.lodListeners);
      this.refreshAllNodeSnapshotsAndNotify();
      this.emitHydro();
    }
    return this.lod;
  }

  /**
   * Applies wheel delta (e.g. from mouse wheel zoom over the stage) with smooth
   * logarithmic scaling and hysteresis LOD switching.
   */
  public applyZoomDelta(deltaY: number): CockpitLod {
    const factor = deltaY < 0 ? 1.09 : 1 / 1.09;
    return this.setZoomScale(this.zoomScale * factor);
  }

  public setClockMode(mode: CockpitClockMode): void {
    if (this.clockMode === mode) return;
    const prevActive = this.getActiveFrame();
    this.clockMode = mode;
    if (mode === 'live') {
      this.replayIndex = Math.max(0, this.historyFrames.length - 1);
    } else if (this.historyFrames.length > 0) {
      this.replayIndex = Math.max(0, Math.min(this.historyFrames.length - 1, this.replayIndex));
    }
    this.refreshClockSnapshotAndNotify();
    if (this.getActiveFrame() !== prevActive) {
      this.refreshAllNodeSnapshotsAndNotify();
      this.emitListeners(this.frameListeners);
    }
    this.emitHydro();
  }

  public setReplayIndex(index: number): void {
    if (this.historyFrames.length === 0) return;
    const clamped = Math.max(0, Math.min(this.historyFrames.length - 1, Math.floor(index)));
    const prevActive = this.getActiveFrame();
    const changed = this.replayIndex !== clamped || this.clockMode !== 'replay';
    if (!changed) return;
    this.clockMode = 'replay';
    this.replayIndex = clamped;
    this.refreshClockSnapshotAndNotify();
    if (this.getActiveFrame() !== prevActive) {
      this.refreshAllNodeSnapshotsAndNotify();
      this.emitListeners(this.frameListeners);
    }
    this.emitHydro();
  }

  /**
   * Imperative non-React pulse emitted when a liquid front hits a node in HydroCanvasEngine.
   */
  public notifyNodeExcite(
    nodeId: string,
    intensity = 1,
    severity: AutomationCockpit.StatusLevel = 'ok',
  ): void {
    if (this.exciteListeners.size === 0) return;
    const ev: NodeExciteEvent = {
      nodeId,
      intensity: Math.max(0, Math.min(1, intensity)),
      severity,
      timestamp: typeof performance !== 'undefined' ? performance.now() : Date.now(),
    };
    for (const cb of this.exciteListeners) {
      cb(ev);
    }
  }

  // ── Subscription APIs (for useSyncExternalStore & HydroCanvasEngine) ────

  public subscribeFrame = (listener: Listener): (() => void) => {
    this.frameListeners.add(listener);
    return () => {
      this.frameListeners.delete(listener);
    };
  };

  public subscribeSelectedEntity = (listener: Listener): (() => void) => {
    this.entityListeners.add(listener);
    return () => {
      this.entityListeners.delete(listener);
    };
  };

  public subscribeHoveredNode = (listener: Listener): (() => void) => {
    this.hoverListeners.add(listener);
    return () => {
      this.hoverListeners.delete(listener);
    };
  };

  public subscribeLod = (listener: Listener): (() => void) => {
    this.lodListeners.add(listener);
    return () => {
      this.lodListeners.delete(listener);
    };
  };

  public subscribeClock = (listener: Listener): (() => void) => {
    this.clockListeners.add(listener);
    return () => {
      this.clockListeners.delete(listener);
    };
  };

  public subscribeNode = (nodeId: string, listener: Listener): (() => void) => {
    let set = this.nodeListeners.get(nodeId);
    if (!set) {
      set = new Set();
      this.nodeListeners.set(nodeId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        this.nodeListeners.delete(nodeId);
      }
    };
  };

  public subscribeHydro = (listener: HydroListener): (() => void) => {
    this.hydroListeners.add(listener);
    listener(this.getHydroSignal());
    return () => {
      this.hydroListeners.delete(listener);
    };
  };

  public subscribeNodeExcite = (listener: ExciteListener): (() => void) => {
    this.exciteListeners.add(listener);
    return () => {
      this.exciteListeners.delete(listener);
    };
  };

  // ── Internal Snapshot Helpers ───────────────────────────────────────────

  private buildClockSnapshot(): ClockStateSnapshot {
    const active = this.getActiveFrame();
    return {
      clockMode: this.clockMode,
      replayIndex: this.replayIndex,
      historyLength: this.historyFrames.length,
      canReplay: this.historyFrames.length > 1,
      asOf: active?.asOf ?? null,
      runId: active?.runId ?? null,
    };
  }

  private refreshClockSnapshotAndNotify(): void {
    const next = this.buildClockSnapshot();
    const prev = this.clockSnapshot;
    if (
      prev.clockMode === next.clockMode &&
      prev.replayIndex === next.replayIndex &&
      prev.historyLength === next.historyLength &&
      prev.asOf === next.asOf &&
      prev.runId === next.runId
    ) {
      return;
    }
    this.clockSnapshot = next;
    this.emitListeners(this.clockListeners);
  }

  private buildNodeSnapshot(nodeId: string): NodeXRaySnapshot {
    const active = this.getActiveFrame();
    const nodeFrame = active?.nodeFrames[nodeId] ?? null;
    const entityValue =
      nodeFrame && this.selectedEntityKey
        ? (nodeFrame.entityValues[this.selectedEntityKey] ?? null)
        : null;
    return {
      nodeId,
      nodeFrame,
      selectedEntityKey: this.selectedEntityKey,
      entityValue,
      isHovered: this.hoveredNodeId === nodeId,
      lod: this.lod,
    };
  }

  private refreshSingleNodeAndNotify(nodeId: string): void {
    const prev = this.nodeSnapshots.get(nodeId);
    const next = this.buildNodeSnapshot(nodeId);
    if (
      prev &&
      prev.nodeFrame === next.nodeFrame &&
      prev.selectedEntityKey === next.selectedEntityKey &&
      prev.entityValue === next.entityValue &&
      prev.isHovered === next.isHovered &&
      prev.lod === next.lod
    ) {
      return;
    }
    this.nodeSnapshots.set(nodeId, next);
    const listeners = this.nodeListeners.get(nodeId);
    if (listeners) this.emitListeners(listeners);
  }

  private refreshAllNodeSnapshotsAndNotify(): void {
    const ids = new Set<string>([
      ...this.nodeSnapshots.keys(),
      ...this.nodeListeners.keys(),
    ]);
    const active = this.getActiveFrame();
    if (active) {
      for (const id of Object.keys(active.nodeFrames)) {
        ids.add(id);
      }
    }
    for (const nodeId of ids) {
      this.refreshSingleNodeAndNotify(nodeId);
    }
  }

  private emitListeners(set: Set<Listener>): void {
    for (const listener of set) {
      listener();
    }
  }

  private emitHydro(): void {
    if (this.hydroListeners.size === 0) return;
    const signal = this.getHydroSignal();
    for (const cb of this.hydroListeners) {
      cb(signal);
    }
  }
}

// ── React Context & Fine-Grained Selector Hooks ─────────────────────────────

const XRayConductorContext = createContext<XRayConductor | null>(null);

export function XRayConductorProvider({
  conductor,
  children,
}: {
  conductor: XRayConductor;
  children: ReactNode;
}) {
  return createElement(XRayConductorContext.Provider, { value: conductor }, children);
}

export function useCreateXRayConductor(initial?: {
  lod?: CockpitLod;
  selectedEntityKey?: string | null;
  frame?: AutomationCockpit.CockpitFrame | null;
}): XRayConductor {
  const ref = useRef<XRayConductor | null>(null);
  if (!ref.current) {
    ref.current = new XRayConductor(initial);
  }
  return ref.current;
}

export function useXRayConductor(explicit?: XRayConductor): XRayConductor {
  const fromCtx = useContext(XRayConductorContext);
  const resolved = explicit ?? fromCtx;
  if (!resolved) {
    throw new Error('useXRayConductor must be used inside <XRayConductorProvider> or passed a conductor instance.');
  }
  return resolved;
}

export function useSelectedEntity(explicit?: XRayConductor): string | null {
  const conductor = useXRayConductor(explicit);
  return useSyncExternalStore(
    conductor.subscribeSelectedEntity,
    () => conductor.getSelectedEntity(),
    () => conductor.getSelectedEntity(),
  );
}

export function useHoveredNode(explicit?: XRayConductor): string | null {
  const conductor = useXRayConductor(explicit);
  return useSyncExternalStore(
    conductor.subscribeHoveredNode,
    () => conductor.getHoveredNode(),
    () => conductor.getHoveredNode(),
  );
}

export function useLod(explicit?: XRayConductor): CockpitLod {
  const conductor = useXRayConductor(explicit);
  return useSyncExternalStore(
    conductor.subscribeLod,
    () => conductor.getLod(),
    () => conductor.getLod(),
  );
}

export function useClockState(explicit?: XRayConductor): ClockStateSnapshot {
  const conductor = useXRayConductor(explicit);
  return useSyncExternalStore(
    conductor.subscribeClock,
    () => conductor.getClockState(),
    () => conductor.getClockState(),
  );
}

export function useCockpitFrame(
  explicit?: XRayConductor,
): AutomationCockpit.CockpitFrame | null {
  const conductor = useXRayConductor(explicit);
  return useSyncExternalStore(
    conductor.subscribeFrame,
    () => conductor.getActiveFrame(),
    () => conductor.getActiveFrame(),
  );
}

export function useNodeXRay(
  nodeId: string,
  explicit?: XRayConductor,
): NodeXRaySnapshot {
  const conductor = useXRayConductor(explicit);
  return useSyncExternalStore(
    (listener) => conductor.subscribeNode(nodeId, listener),
    () => conductor.getNodeXRay(nodeId),
    () => conductor.getNodeXRay(nodeId),
  );
}
