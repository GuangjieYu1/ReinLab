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
export type SemanticZoomTier = 'L0_MACRO' | 'L1_FOCUS' | 'L2_MICRO';
export type LiveStreamStatus = 'idle' | 'connecting' | 'live' | 'paused' | 'replay' | 'error';
export type NodeSelectionOrigin = 'single' | 'marquee' | null;
export type StageInteractionTool = 'pointer' | 'marquee';

export interface SemanticZoomSnapshot {
  zoomTier: SemanticZoomTier;
  expandedSubsystemIds: readonly string[];
}

export interface MicroCameraState {
  panX: number;
  panY: number;
  scale: number;
}

export interface MicroCameraBounds {
  minPanX: number;
  maxPanX: number;
  minPanY: number;
  maxPanY: number;
}

export interface SemanticWheelGestureInput {
  deltaY: number;
  ctrlKey: boolean;
  hoveredSubsystemId?: string | null;
  fallbackSubsystemId?: string | null;
}

export const HISTORY_RING_CAPACITY = 60;
export const MAX_POPUP_SLOTS = 3;
export const POPUP_FEED_CAPACITY = MAX_POPUP_SLOTS;
export const POPUP_DEDUP_WINDOW_MS = 10_000;

/**
 * Forward-compatible CockpitFrame shape carrying optional backend SSE stream metadata.
 */
export type LiveCockpitFrame = AutomationCockpit.CockpitFrame & {
  tickSeq?: number;
  streamStatus?: 'snapshot' | 'live_stream' | 'replay';
  popupAlerts?: AutomationCockpit.StreamDiagnosticItem[];
};

export interface ClockStateSnapshot {
  clockMode: CockpitClockMode;
  replayIndex: number;
  historyLength: number;
  canReplay: boolean;
  asOf: string | null;
  runId: string | null;
}

export interface LiveStreamStateSnapshot {
  streamStatus: LiveStreamStatus;
  tickSeq: number;
  historyCount: number;
}

export type PopupAlertItem = AutomationCockpit.StreamDiagnosticItem & {
  slotKey: string;
  updateCount: number;
  popSeq: number;
  poppedAt: string;
  isNew: boolean;
};

export interface PopupFeedSnapshot {
  items: readonly PopupAlertItem[];
  latestSeq: number;
}

export interface SelectedNodesSnapshot {
  nodeIds: readonly string[];
  origin: NodeSelectionOrigin;
}

export interface NodeXRaySnapshot {
  nodeId: string;
  nodeFrame: AutomationCockpit.NodeFrame | null;
  selectedEntityKey: string | null;
  entityValue: AutomationCockpit.NodeEntityValue | null;
  isHovered: boolean;
  isSelected: boolean;
  lod: CockpitLod;
}

export interface HydroConductorSignal {
  frame: LiveCockpitFrame | null;
  selectedEntityKey: string | null;
  selectedNodeIds: readonly string[];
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
type MicroCameraListener = (camera: MicroCameraState) => void;

const WHEEL_TIER_THRESHOLD = 90;
const PINCH_TIER_THRESHOLD = 32;
const TIER_SWITCH_COOLDOWN_MS = 280;
const MICRO_SCALE_MIN = 0.5;
const MICRO_SCALE_MAX = 1.6;

const ALERT_SIGNAL_RE =
  /sentinel|breach|alert|critical|anomaly|drop|warn|escalat|越限|告警|异常|预警|旁路|丢弃|裁剪/i;

function isRealAlertDiagnostic(item: AutomationCockpit.StreamDiagnosticItem): boolean {
  const sev = item.severity as string;
  if (sev === 'warn' || sev === 'critical') return true;
  return ALERT_SIGNAL_RE.test(`${item.title} ${item.detail}`);
}

function resolvePopupSlotKey(item: AutomationCockpit.StreamDiagnosticItem): string {
  const raw = (item as { chartKind?: string }).chartKind;
  if (raw === 'spectrum' || raw === 'trend' || raw === 'waterfall') return raw;
  if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim();
  return 'trend';
}

function popupDedupKey(item: AutomationCockpit.StreamDiagnosticItem): string {
  return `${item.nodeId}|${item.entityKey ?? ''}|${item.title}|${item.detail}`;
}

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
 * an entity row or receiving live SSE frames updates subscribed nodes/dock/popups
 * without re-rendering the Canvas stage or static SVG pipe shell).
 */
export class XRayConductor {
  private liveFrame: LiveCockpitFrame | null = null;
  private historyFrames: LiveCockpitFrame[] = [];
  private clockMode: CockpitClockMode = 'live';
  private replayIndex = 0;
  private selectedEntityKey: string | null = null;
  private hoveredNodeId: string | null = null;
  private lod: CockpitLod = 'xray';
  private zoomScale = 1.0;

  // Spatial node & marquee selection state
  private selectedNodeIds: string[] = [];
  private selectionOrigin: NodeSelectionOrigin = null;
  private interactionTool: StageInteractionTool = 'pointer';

  // Hierarchical Semantic Zoom (L0 Macro <-> L1 Focus <-> L2 Micro) & 2D Pan Camera
  private zoomTier: SemanticZoomTier = 'L2_MICRO';
  private expandedSubsystemIds: string[] = [];
  private lastFocusedSubsystemId: string | null = null;
  private zoomEnergy = 0;
  private lastTierSwitchAt = 0;
  private flowNodeCount = 0;
  private configuredFlowDigest: string | null = null;
  private microCamera: MicroCameraState = { panX: 0, panY: 0, scale: 1 };
  private microCameraBounds: MicroCameraBounds | null = null;

  // Live SSE stream state & event-driven anomaly/warning pop-up feed
  private streamStatus: LiveStreamStatus = 'idle';
  private tickSeq = 0;
  private popupFeed: PopupAlertItem[] = [];
  private popupSeqCounter = 0;
  private readonly popupDedupTimes = new Map<string, number>();

  // Topic-scoped React subscriber sets
  private readonly frameListeners = new Set<Listener>();
  private readonly entityListeners = new Set<Listener>();
  private readonly hoverListeners = new Set<Listener>();
  private readonly lodListeners = new Set<Listener>();
  private readonly clockListeners = new Set<Listener>();
  private readonly liveStreamListeners = new Set<Listener>();
  private readonly popupListeners = new Set<Listener>();
  private readonly selectedNodesListeners = new Set<Listener>();
  private readonly interactionToolListeners = new Set<Listener>();
  private readonly semanticZoomListeners = new Set<Listener>();
  private readonly microCameraStoreListeners = new Set<Listener>();
  private readonly nodeListeners = new Map<string, Set<Listener>>();

  // Non-React imperative listeners (Canvas 2D Hydro Kernel, DOM excitation pulses, 60fps pan camera)
  private readonly hydroListeners = new Set<HydroListener>();
  private readonly exciteListeners = new Set<ExciteListener>();
  private readonly imperativeCameraListeners = new Set<MicroCameraListener>();

  // Cached referentially stable snapshots for useSyncExternalStore
  private clockSnapshot: ClockStateSnapshot;
  private liveStreamSnapshot: LiveStreamStateSnapshot;
  private popupFeedSnapshot: PopupFeedSnapshot;
  private selectedNodesSnapshot: SelectedNodesSnapshot = { nodeIds: [], origin: null };
  private semanticZoomSnapshot: SemanticZoomSnapshot = {
    zoomTier: 'L2_MICRO',
    expandedSubsystemIds: [],
  };
  private microCameraSnapshot: MicroCameraState = { panX: 0, panY: 0, scale: 1 };
  private readonly nodeSnapshots = new Map<string, NodeXRaySnapshot>();

  // Steady-state Canvas React render telemetry (must remain 0 renders/sec at steady state)
  public readonly canvasRenderCountRef: { current: number } = { current: 0 };
  private renderTimestamps: number[] = [];

  constructor(initial?: {
    lod?: CockpitLod;
    selectedEntityKey?: string | null;
    frame?: LiveCockpitFrame | null;
  }) {
    if (initial?.lod) {
      this.lod = initial.lod;
      this.zoomScale = defaultZoomForLod(initial.lod);
    }
    if (initial?.selectedEntityKey !== undefined) {
      this.selectedEntityKey = initial.selectedEntityKey;
    }
    this.clockSnapshot = this.buildClockSnapshot();
    this.liveStreamSnapshot = this.buildLiveStreamSnapshot();
    this.popupFeedSnapshot = { items: [], latestSeq: 0 };
    if (initial?.frame) {
      this.pushFrame(initial.frame);
    }
  }

  // ── Read APIs ───────────────────────────────────────────────────────────

  public getActiveFrame(): LiveCockpitFrame | null {
    if (this.clockMode === 'replay' && this.historyFrames.length > 0) {
      const idx = Math.max(0, Math.min(this.historyFrames.length - 1, this.replayIndex));
      return this.historyFrames[idx] ?? this.liveFrame;
    }
    return this.liveFrame;
  }

  public getLiveFrame(): LiveCockpitFrame | null {
    return this.liveFrame;
  }

  public getHistoryFrames(): readonly LiveCockpitFrame[] {
    return this.historyFrames;
  }

  public getClockState(): ClockStateSnapshot {
    return this.clockSnapshot;
  }

  public getLiveStreamState(): LiveStreamStateSnapshot {
    return this.liveStreamSnapshot;
  }

  public getPopupFeed(): PopupFeedSnapshot {
    return this.popupFeedSnapshot;
  }

  public getSelectedEntity(): string | null {
    return this.selectedEntityKey;
  }

  public getSelectedNodes(): SelectedNodesSnapshot {
    return this.selectedNodesSnapshot;
  }

  public getInteractionTool(): StageInteractionTool {
    return this.interactionTool;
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

  public getSemanticZoom(): SemanticZoomSnapshot {
    return this.semanticZoomSnapshot;
  }

  public getMicroCamera(): MicroCameraState {
    return this.microCameraSnapshot;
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
      selectedNodeIds: this.selectedNodesSnapshot.nodeIds,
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

  public setStreamStatus(status: LiveStreamStatus): void {
    if (this.streamStatus === status) return;
    this.streamStatus = status;
    this.refreshLiveStreamSnapshotAndNotify();
  }

  /**
   * Pushes a one-shot telemetry snapshot (e.g. initial `/cockpit/frame` fetch)
   * into the live slot and 60-frame replay ring buffer.
   */
  public pushFrame(frame: LiveCockpitFrame): void {
    const prevFlowDigest = this.liveFrame?.flowDigest;
    const switchedFlow = Boolean(prevFlowDigest && prevFlowDigest !== frame.flowDigest);
    const prevActive = this.getActiveFrame();
    this.liveFrame = frame;

    if (switchedFlow) {
      this.historyFrames = [frame];
      this.clockMode = 'live';
      this.replayIndex = 0;
      this.tickSeq = typeof frame.tickSeq === 'number' && frame.tickSeq > 0 ? frame.tickSeq : 0;
      this.resetPopupsInternal();
      this.applySelectedNodesInternal([], null, false);
    } else {
      if (typeof frame.tickSeq === 'number' && frame.tickSeq > this.tickSeq) {
        this.tickSeq = frame.tickSeq;
      }
      const last = this.historyFrames[this.historyFrames.length - 1];
      const isDuplicate =
        last &&
        last.runId === frame.runId &&
        last.asOf === frame.asOf &&
        last.flowDigest === frame.flowDigest &&
        last.tickSeq === frame.tickSeq;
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

    // Seed real alert popups if snapshot carried explicit popupAlerts and feed is currently empty
    if (Array.isArray(frame.popupAlerts) && frame.popupAlerts.length > 0 && this.popupFeed.length === 0) {
      this.seedPopups(frame.popupAlerts);
    }

    const entityChanged = this.reconcileSelectedEntity(frame, switchedFlow);
    const nextActive = this.getActiveFrame();
    const activeChanged = nextActive !== prevActive;

    this.refreshClockSnapshotAndNotify();
    this.refreshLiveStreamSnapshotAndNotify();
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

  /**
   * Pushes a live backend SSE tick frame into the 60-frame history ring buffer.
   * - Updates `tickSeq`, `streamStatus`, `frame` subscribers, and imperative `hydro`
   *   subscribers (0 extra React renders of `<canvas>`).
   * - Prepends ONLY real `frame.popupAlerts` (deduplicating identical `(nodeId, entityKey, title)`
   *   within 10s so calm ticks never spam the pop-up feed).
   * - While `clockMode === 'replay'`, buffers the frame into history without hijacking `replayIndex`!
   */
  public pushLiveFrame(frame: LiveCockpitFrame): void {
    const prevFlowDigest = this.liveFrame?.flowDigest;
    const switchedFlow = Boolean(prevFlowDigest && prevFlowDigest !== frame.flowDigest);
    const prevActive = this.getActiveFrame();
    this.liveFrame = frame;

    if (switchedFlow) {
      this.historyFrames = [frame];
      this.clockMode = 'live';
      this.replayIndex = 0;
      this.tickSeq =
        typeof frame.tickSeq === 'number' && frame.tickSeq > 0 ? frame.tickSeq : 1;
      this.resetPopupsInternal();
      this.applySelectedNodesInternal([], null, false);
    } else {
      this.tickSeq =
        typeof frame.tickSeq === 'number' && frame.tickSeq > 0
          ? Math.max(this.tickSeq, frame.tickSeq)
          : this.tickSeq + 1;

      const last = this.historyFrames[this.historyFrames.length - 1];
      const isDuplicate =
        last &&
        last.flowDigest === frame.flowDigest &&
        last.runId === frame.runId &&
        last.asOf === frame.asOf &&
        last.tickSeq !== undefined &&
        frame.tickSeq !== undefined &&
        last.tickSeq === frame.tickSeq;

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

      // Only advance replayIndex when in live mode — never hijack user's replay cursor!
      if (this.clockMode === 'live') {
        this.replayIndex = Math.max(0, this.historyFrames.length - 1);
      }
    }

    if (this.clockMode === 'live' && this.streamStatus !== 'paused') {
      this.streamStatus = 'live';
    }

    // Event-driven anomaly / warning pop-ups: ingest ONLY when frame.popupAlerts is non-empty
    if (Array.isArray(frame.popupAlerts) && frame.popupAlerts.length > 0) {
      this.ingestLivePopups(frame.popupAlerts, frame.asOf);
    }

    const entityChanged = this.reconcileSelectedEntity(frame, switchedFlow);
    const nextActive = this.getActiveFrame();
    const activeChanged = nextActive !== prevActive;

    this.refreshClockSnapshotAndNotify();
    this.refreshLiveStreamSnapshotAndNotify();
    if (entityChanged) {
      this.emitListeners(this.entityListeners);
    }
    if (activeChanged || entityChanged) {
      this.refreshAllNodeSnapshotsAndNotify();
    }
    if (activeChanged) {
      this.emitListeners(this.frameListeners);
    }
    // Always notify imperative HydroCanvasEngine when live view changed (zero React canvas renders)
    if (activeChanged || entityChanged) {
      this.emitHydro();
    }
  }

  /**
   * Seeds the pop-up alert feed on initial snapshot load, keeping ONLY real
   * anomaly / warning / critical / sentinel items, strictly bounded to at most
   * `MAX_POPUP_SLOTS` (1 card per unique `chartKind` slot).
   */
  public seedPopups(items: readonly AutomationCockpit.StreamDiagnosticItem[]): void {
    const filtered = items.filter(isRealAlertDiagnostic);
    const nowMs = Date.now();
    const bySlot = new Map<string, PopupAlertItem>();

    for (let i = 0; i < filtered.length; i++) {
      const item = filtered[i];
      const slotKey = resolvePopupSlotKey(item);
      if (bySlot.has(slotKey)) continue;
      if (bySlot.size >= MAX_POPUP_SLOTS) break;
      this.popupDedupTimes.set(popupDedupKey(item), nowMs);
      this.popupSeqCounter += 1;
      bySlot.set(slotKey, {
        ...item,
        slotKey,
        updateCount: 1,
        popSeq: this.popupSeqCounter,
        poppedAt: item.ts || new Date(nowMs).toISOString(),
        isNew: bySlot.size === 0,
      });
    }

    this.popupFeed = Array.from(bySlot.values());
    this.refreshPopupSnapshotAndNotify();
  }

  public clearPopups(): void {
    if (this.popupFeed.length === 0 && this.popupDedupTimes.size === 0) return;
    this.resetPopupsInternal();
  }

  public clear(): void {
    this.liveFrame = null;
    this.historyFrames = [];
    this.clockMode = 'live';
    this.replayIndex = 0;
    this.selectedEntityKey = null;
    this.hoveredNodeId = null;
    this.streamStatus = 'idle';
    this.tickSeq = 0;
    this.configuredFlowDigest = null;
    this.flowNodeCount = 0;
    this.lastFocusedSubsystemId = null;
    this.zoomEnergy = 0;
    this.lastTierSwitchAt = 0;
    this.resetPopupsInternal();
    this.applySelectedNodesInternal([], null, false);
    this.setInteractionTool('pointer');
    this.applySemanticZoomInternal('L2_MICRO', []);
    this.resetMicroCamera();
    this.refreshClockSnapshotAndNotify();
    this.refreshLiveStreamSnapshotAndNotify();
    this.refreshAllNodeSnapshotsAndNotify();
    this.emitListeners(this.entityListeners);
    this.emitListeners(this.hoverListeners);
    this.emitListeners(this.frameListeners);
    this.emitHydro();
  }

  // ── Hierarchical Semantic Zoom & 2D Micro Camera Controls ───────────────

  /**
   * Configures smart default zoom tier for a loaded flow:
   * - Mega flows (>= 20 nodes): defaults to `L0_MACRO` (6-subsystem overview)
   * - Standard flows (<= 19 nodes): defaults to `L2_MICRO` (unfolded X-Ray view)
   * Pass `flowDigest` so repeated live SSE frames on the same flow never override user zoom.
   */
  public configureDefaultZoomForFlow(
    nodeCount: number,
    defaultSubsystemId?: string | null,
    flowDigest?: string | null,
  ): SemanticZoomTier {
    if (flowDigest && this.configuredFlowDigest === flowDigest) {
      return this.zoomTier;
    }
    this.configuredFlowDigest = flowDigest ?? null;
    this.flowNodeCount = Math.max(0, Math.floor(nodeCount));
    this.lastFocusedSubsystemId = defaultSubsystemId ?? null;
    this.zoomEnergy = 0;
    this.lastTierSwitchAt = 0;

    const targetTier: SemanticZoomTier = this.flowNodeCount >= 20 ? 'L0_MACRO' : 'L2_MICRO';
    this.applySemanticZoomInternal(targetTier, []);
    this.syncLodInternal(targetTier === 'L0_MACRO' ? 'overview' : 'xray');
    this.resetMicroCamera();
    return this.zoomTier;
  }

  /**
   * Handles Mouse Wheel + Mac Trackpad Pinch gestures with strict polarity & hysteresis:
   * - Trackpad Pinch (`ctrlKey === true`): `deltaY < 0` (spread) => EXPAND (+1); `deltaY > 0` (pinch) => MERGE (-1)
   * - Mouse Wheel (`ctrlKey === false`): `deltaY > 0` (scroll DOWN) => EXPAND (+1); `deltaY < 0` (scroll UP) => MERGE (-1)
   */
  public applySemanticWheelGesture(input: SemanticWheelGestureInput): SemanticZoomTier {
    if (!Number.isFinite(input.deltaY) || input.deltaY === 0) {
      return this.zoomTier;
    }

    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now - this.lastTierSwitchAt < TIER_SWITCH_COOLDOWN_MS) {
      this.zoomEnergy = 0;
      return this.zoomTier;
    }

    // Positive signedDelta => EXPAND toward L2_MICRO; Negative => MERGE toward L0_MACRO
    const signedDelta = input.ctrlKey ? -input.deltaY : input.deltaY;
    const threshold = input.ctrlKey ? PINCH_TIER_THRESHOLD : WHEEL_TIER_THRESHOLD;

    // Reset accumulator immediately when user reverses direction
    if (this.zoomEnergy !== 0 && Math.sign(this.zoomEnergy) !== Math.sign(signedDelta)) {
      this.zoomEnergy = 0;
    }
    this.zoomEnergy += signedDelta;

    if (Math.abs(this.zoomEnergy) < threshold) {
      return this.zoomTier;
    }

    const direction: 1 | -1 = this.zoomEnergy > 0 ? 1 : -1;
    this.zoomEnergy = 0;
    this.lastTierSwitchAt = now;

    if (direction === 1) {
      // EXPAND toward Micro
      if (this.zoomTier === 'L0_MACRO') {
        const focusId =
          input.hoveredSubsystemId ||
          input.fallbackSubsystemId ||
          this.lastFocusedSubsystemId ||
          null;
        if (focusId) this.lastFocusedSubsystemId = focusId;
        this.applySemanticZoomInternal('L1_FOCUS', focusId ? [focusId] : []);
        this.syncLodInternal('xray');
        return this.zoomTier;
      }
      if (this.zoomTier === 'L1_FOCUS') {
        // Mouse wheel down while hovering a DIFFERENT collapsed subsystem drills into that subsystem
        if (
          !input.ctrlKey &&
          input.hoveredSubsystemId &&
          !this.expandedSubsystemIds.includes(input.hoveredSubsystemId)
        ) {
          this.lastFocusedSubsystemId = input.hoveredSubsystemId;
          this.applySemanticZoomInternal('L1_FOCUS', [input.hoveredSubsystemId]);
          this.syncLodInternal('xray');
          return this.zoomTier;
        }
        // Otherwise expand into full L2_MICRO
        this.applySemanticZoomInternal('L2_MICRO', this.expandedSubsystemIds);
        this.syncLodInternal('internals');
        return this.zoomTier;
      }
      // Already at L2_MICRO: ensure internals LOD if large flow
      if (this.flowNodeCount >= 18 && this.lod !== 'internals') {
        this.syncLodInternal('internals');
      }
      return this.zoomTier;
    }

    // MERGE toward Macro (direction === -1)
    if (this.zoomTier === 'L2_MICRO') {
      const focusId =
        input.hoveredSubsystemId ||
        this.lastFocusedSubsystemId ||
        this.expandedSubsystemIds[0] ||
        input.fallbackSubsystemId ||
        null;
      if (focusId) this.lastFocusedSubsystemId = focusId;
      this.applySemanticZoomInternal('L1_FOCUS', focusId ? [focusId] : []);
      this.syncLodInternal('xray');
      return this.zoomTier;
    }
    if (this.zoomTier === 'L1_FOCUS') {
      this.applySemanticZoomInternal('L0_MACRO', []);
      this.syncLodInternal('overview');
      return this.zoomTier;
    }
    return this.zoomTier;
  }

  public setZoomTier(
    tier: SemanticZoomTier,
    focusSubsystemId?: string | null,
  ): void {
    this.zoomEnergy = 0;
    this.lastTierSwitchAt =
      typeof performance !== 'undefined' ? performance.now() : Date.now();

    if (tier === 'L0_MACRO') {
      this.applySemanticZoomInternal('L0_MACRO', []);
      this.syncLodInternal('overview');
      return;
    }
    if (tier === 'L1_FOCUS') {
      const target =
        focusSubsystemId ??
        this.expandedSubsystemIds[0] ??
        this.lastFocusedSubsystemId ??
        null;
      if (target) this.lastFocusedSubsystemId = target;
      this.applySemanticZoomInternal('L1_FOCUS', target ? [target] : []);
      this.syncLodInternal('xray');
      return;
    }
    // L2_MICRO
    if (focusSubsystemId) this.lastFocusedSubsystemId = focusSubsystemId;
    this.applySemanticZoomInternal('L2_MICRO', this.expandedSubsystemIds);
    this.syncLodInternal('internals');
  }

  public expandSubsystem(subsystemId: string): void {
    const id = subsystemId.trim();
    if (!id) return;
    this.lastFocusedSubsystemId = id;
    this.zoomEnergy = 0;
    this.lastTierSwitchAt =
      typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.applySemanticZoomInternal('L1_FOCUS', [id]);
    this.syncLodInternal('xray');
  }

  public collapseSubsystem(subsystemId: string): void {
    const remaining = this.expandedSubsystemIds.filter((id) => id !== subsystemId);
    this.zoomEnergy = 0;
    this.lastTierSwitchAt =
      typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (remaining.length === 0) {
      this.applySemanticZoomInternal('L0_MACRO', []);
      this.syncLodInternal('overview');
    } else {
      this.applySemanticZoomInternal('L1_FOCUS', remaining);
    }
  }

  public collapseAllToMacro(): void {
    this.setZoomTier('L0_MACRO');
    this.resetMicroCamera();
  }

  public setMicroCameraBounds(bounds: MicroCameraBounds | null): void {
    this.microCameraBounds = bounds;
    if (bounds) {
      this.setMicroCamera(this.microCamera.panX, this.microCamera.panY, this.microCamera.scale);
    }
  }

  public setMicroCamera(panX: number, panY: number, scale?: number): void {
    const nextScale = Number.isFinite(scale)
      ? Math.max(MICRO_SCALE_MIN, Math.min(MICRO_SCALE_MAX, scale as number))
      : this.microCamera.scale;
    let nx = Number.isFinite(panX) ? panX : this.microCamera.panX;
    let ny = Number.isFinite(panY) ? panY : this.microCamera.panY;

    if (this.microCameraBounds) {
      const b = this.microCameraBounds;
      nx = Math.max(b.minPanX, Math.min(b.maxPanX, nx));
      ny = Math.max(b.minPanY, Math.min(b.maxPanY, ny));
    }

    if (
      Math.abs(nx - this.microCamera.panX) < 0.05 &&
      Math.abs(ny - this.microCamera.panY) < 0.05 &&
      Math.abs(nextScale - this.microCamera.scale) < 0.001
    ) {
      return;
    }

    this.microCamera = { panX: nx, panY: ny, scale: nextScale };
    this.microCameraSnapshot = { panX: nx, panY: ny, scale: nextScale };

    // Notify imperative 60fps transform listeners first (0 React re-renders during drag-pan!)
    for (const cb of this.imperativeCameraListeners) {
      cb(this.microCameraSnapshot);
    }
    this.emitListeners(this.microCameraStoreListeners);
  }

  public panMicroCameraBy(dx: number, dy: number): void {
    this.setMicroCamera(this.microCamera.panX + dx, this.microCamera.panY + dy);
  }

  public resetMicroCamera(panX = 0, panY = 0, scale = 1): void {
    this.setMicroCamera(panX, panY, scale);
  }

  public selectSingleNode(nodeId: string, additive = false): void {
    const trimmed = nodeId.trim();
    if (!trimmed) return;
    if (additive) {
      const exists = this.selectedNodeIds.includes(trimmed);
      const nextIds = exists
        ? this.selectedNodeIds.filter((id) => id !== trimmed)
        : [...this.selectedNodeIds, trimmed];
      const nextOrigin: NodeSelectionOrigin =
        nextIds.length === 0 ? null : nextIds.length > 1 ? 'marquee' : 'single';
      this.applySelectedNodesInternal(nextIds, nextOrigin, true);
      return;
    }
    // Single-click: select node (or toggle off if clicking the sole selected node again)
    if (this.selectedNodeIds.length === 1 && this.selectedNodeIds[0] === trimmed) {
      this.applySelectedNodesInternal([], null, true);
      return;
    }
    this.applySelectedNodesInternal([trimmed], 'single', true);
  }

  public selectNodeRegion(nodeIds: readonly string[]): void {
    const unique: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < nodeIds.length; i++) {
      const id = nodeIds[i].trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      unique.push(id);
    }
    this.applySelectedNodesInternal(
      unique,
      unique.length > 0 ? 'marquee' : null,
      true,
    );
  }

  public clearNodeSelection(): void {
    if (this.selectedNodeIds.length === 0 && this.selectionOrigin === null) return;
    this.applySelectedNodesInternal([], null, true);
  }

  public setInteractionTool(tool: StageInteractionTool): void {
    if (this.interactionTool === tool) return;
    this.interactionTool = tool;
    this.emitListeners(this.interactionToolListeners);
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
    this.refreshLiveStreamSnapshotAndNotify();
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
    this.refreshLiveStreamSnapshotAndNotify();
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

  public subscribeLiveStream = (listener: Listener): (() => void) => {
    this.liveStreamListeners.add(listener);
    return () => {
      this.liveStreamListeners.delete(listener);
    };
  };

  public subscribePopupFeed = (listener: Listener): (() => void) => {
    this.popupListeners.add(listener);
    return () => {
      this.popupListeners.delete(listener);
    };
  };

  public subscribeSelectedNodes = (listener: Listener): (() => void) => {
    this.selectedNodesListeners.add(listener);
    return () => {
      this.selectedNodesListeners.delete(listener);
    };
  };

  public subscribeInteractionTool = (listener: Listener): (() => void) => {
    this.interactionToolListeners.add(listener);
    return () => {
      this.interactionToolListeners.delete(listener);
    };
  };

  public subscribeSemanticZoom = (listener: Listener): (() => void) => {
    this.semanticZoomListeners.add(listener);
    return () => {
      this.semanticZoomListeners.delete(listener);
    };
  };

  public subscribeMicroCameraStore = (listener: Listener): (() => void) => {
    this.microCameraStoreListeners.add(listener);
    return () => {
      this.microCameraStoreListeners.delete(listener);
    };
  };

  /**
   * Imperative 60fps camera subscription for zero-React-render CSS `translate3d` panning.
   */
  public subscribeMicroCamera = (listener: MicroCameraListener): (() => void) => {
    this.imperativeCameraListeners.add(listener);
    listener(this.microCameraSnapshot);
    return () => {
      this.imperativeCameraListeners.delete(listener);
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

  // ── Internal Snapshot & Dedup Helpers ───────────────────────────────────

  private reconcileSelectedEntity(frame: LiveCockpitFrame, switchedFlow: boolean): boolean {
    if (frame.entities.length > 0) {
      const stillPresent =
        this.selectedEntityKey !== null &&
        frame.entities.some((e) => e.entityKey === this.selectedEntityKey);
      if (!stillPresent) {
        this.selectedEntityKey = frame.entities[0].entityKey;
        return true;
      }
    } else if (this.selectedEntityKey !== null && switchedFlow) {
      this.selectedEntityKey = null;
      return true;
    }
    return false;
  }

  private ingestLivePopups(
    alerts: readonly AutomationCockpit.StreamDiagnosticItem[],
    frameAsOf?: string,
  ): void {
    const nowMs = Date.now();
    // Prune expired dedup keys
    for (const [k, ts] of this.popupDedupTimes) {
      if (nowMs - ts > POPUP_DEDUP_WINDOW_MS) {
        this.popupDedupTimes.delete(k);
      }
    }

    const nextFeed = this.popupFeed.map((p) => (p.isNew ? { ...p, isNew: false } : p));
    let changed = false;

    // Process from lowest to highest priority so alerts[0] bubbles cleanly to index 0
    for (let i = alerts.length - 1; i >= 0; i--) {
      const item = alerts[i];
      const key = popupDedupKey(item);
      const lastSeen = this.popupDedupTimes.get(key);
      if (lastSeen !== undefined && nowMs - lastSeen < POPUP_DEDUP_WINDOW_MS) {
        continue;
      }
      this.popupDedupTimes.set(key, nowMs);
      const slotKey = resolvePopupSlotKey(item);
      const existingIdx = nextFeed.findIndex((p) => p.slotKey === slotKey);
      this.popupSeqCounter += 1;

      const updated: PopupAlertItem = {
        ...item,
        slotKey,
        updateCount: existingIdx >= 0 ? nextFeed[existingIdx].updateCount + 1 : 1,
        popSeq: this.popupSeqCounter,
        poppedAt: item.ts || frameAsOf || new Date(nowMs).toISOString(),
        isNew: true,
      };

      if (existingIdx >= 0) {
        nextFeed.splice(existingIdx, 1);
      }
      nextFeed.unshift(updated);
      if (nextFeed.length > MAX_POPUP_SLOTS) {
        nextFeed.length = MAX_POPUP_SLOTS;
      }
      changed = true;
    }

    if (!changed) return;
    this.popupFeed = nextFeed;
    this.refreshPopupSnapshotAndNotify();
  }

  private resetPopupsInternal(): void {
    this.popupFeed = [];
    this.popupDedupTimes.clear();
    this.refreshPopupSnapshotAndNotify();
  }

  private refreshPopupSnapshotAndNotify(): void {
    const latestSeq = this.popupFeed.length > 0 ? this.popupFeed[0].popSeq : 0;
    this.popupFeedSnapshot = {
      items: this.popupFeed,
      latestSeq,
    };
    this.emitListeners(this.popupListeners);
  }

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

  private buildLiveStreamSnapshot(): LiveStreamStateSnapshot {
    const effectiveStatus: LiveStreamStatus =
      this.clockMode === 'replay' ? 'replay' : this.streamStatus;
    return {
      streamStatus: effectiveStatus,
      tickSeq: this.tickSeq,
      historyCount: this.historyFrames.length,
    };
  }

  private refreshLiveStreamSnapshotAndNotify(): void {
    const next = this.buildLiveStreamSnapshot();
    const prev = this.liveStreamSnapshot;
    if (
      prev.streamStatus === next.streamStatus &&
      prev.tickSeq === next.tickSeq &&
      prev.historyCount === next.historyCount
    ) {
      return;
    }
    this.liveStreamSnapshot = next;
    this.emitListeners(this.liveStreamListeners);
  }

  private applySemanticZoomInternal(
    nextTier: SemanticZoomTier,
    nextExpanded: readonly string[],
  ): void {
    const sameTier = this.zoomTier === nextTier;
    const sameExpanded =
      this.expandedSubsystemIds.length === nextExpanded.length &&
      this.expandedSubsystemIds.every((id, idx) => id === nextExpanded[idx]);
    if (sameTier && sameExpanded) return;

    this.zoomTier = nextTier;
    this.expandedSubsystemIds = [...nextExpanded];
    this.semanticZoomSnapshot = {
      zoomTier: nextTier,
      expandedSubsystemIds: [...nextExpanded],
    };
    this.emitListeners(this.semanticZoomListeners);
  }

  private syncLodInternal(nextLod: CockpitLod): void {
    this.zoomScale = defaultZoomForLod(nextLod);
    if (this.lod === nextLod) return;
    this.lod = nextLod;
    this.emitListeners(this.lodListeners);
    this.refreshAllNodeSnapshotsAndNotify();
    this.emitHydro();
  }

  private applySelectedNodesInternal(
    nextIds: string[],
    nextOrigin: NodeSelectionOrigin,
    emitHydroNow: boolean,
  ): void {
    const prevIds = this.selectedNodeIds;
    const sameIds =
      prevIds.length === nextIds.length &&
      prevIds.every((id, idx) => id === nextIds[idx]);
    if (sameIds && this.selectionOrigin === nextOrigin) return;

    this.selectedNodeIds = nextIds;
    this.selectionOrigin = nextOrigin;
    this.selectedNodesSnapshot = {
      nodeIds: [...nextIds],
      origin: nextOrigin,
    };

    this.emitListeners(this.selectedNodesListeners);

    // Refresh ONLY nodes whose selection state actually changed
    const touched = new Set<string>([...prevIds, ...nextIds]);
    for (const nodeId of touched) {
      this.refreshSingleNodeAndNotify(nodeId);
    }

    if (emitHydroNow) {
      this.emitHydro();
    }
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
      isSelected: this.selectedNodeIds.includes(nodeId),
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
      prev.isSelected === next.isSelected &&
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
  frame?: LiveCockpitFrame | null;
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

export function useLiveStreamState(explicit?: XRayConductor): LiveStreamStateSnapshot {
  const conductor = useXRayConductor(explicit);
  return useSyncExternalStore(
    conductor.subscribeLiveStream,
    () => conductor.getLiveStreamState(),
    () => conductor.getLiveStreamState(),
  );
}

export function usePopupFeed(explicit?: XRayConductor): PopupFeedSnapshot {
  const conductor = useXRayConductor(explicit);
  return useSyncExternalStore(
    conductor.subscribePopupFeed,
    () => conductor.getPopupFeed(),
    () => conductor.getPopupFeed(),
  );
}

export function useSelectedNodes(explicit?: XRayConductor): SelectedNodesSnapshot {
  const conductor = useXRayConductor(explicit);
  return useSyncExternalStore(
    conductor.subscribeSelectedNodes,
    () => conductor.getSelectedNodes(),
    () => conductor.getSelectedNodes(),
  );
}

export function useInteractionTool(explicit?: XRayConductor): StageInteractionTool {
  const conductor = useXRayConductor(explicit);
  return useSyncExternalStore(
    conductor.subscribeInteractionTool,
    () => conductor.getInteractionTool(),
    () => conductor.getInteractionTool(),
  );
}

export function useSemanticZoom(explicit?: XRayConductor): SemanticZoomSnapshot {
  const conductor = useXRayConductor(explicit);
  return useSyncExternalStore(
    conductor.subscribeSemanticZoom,
    () => conductor.getSemanticZoom(),
    () => conductor.getSemanticZoom(),
  );
}

export function useMicroCamera(explicit?: XRayConductor): MicroCameraState {
  const conductor = useXRayConductor(explicit);
  return useSyncExternalStore(
    conductor.subscribeMicroCameraStore,
    () => conductor.getMicroCamera(),
    () => conductor.getMicroCamera(),
  );
}

export function useCockpitFrame(
  explicit?: XRayConductor,
): LiveCockpitFrame | null {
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
