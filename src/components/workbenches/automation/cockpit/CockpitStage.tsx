import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { BenchChrome } from '../../WorkbenchStudio';
import {
  autoApi,
  type AutoFlowDetail,
  type AutoFlowIR,
  type AutomationCockpit,
} from '../../../../data/automation-live';
import OnCallDock, { type OnCallDockProps } from '../live/OnCallDock';
import {
  computeSerpentineLayout,
  type SerpentineLayoutResult,
} from './layout/serpentineLayout';
import {
  XRayConductorProvider,
  useClockState,
  useCockpitFrame,
  useCreateXRayConductor,
  useLod,
  useSelectedEntity,
  type CockpitLod,
  type XRayConductor,
} from './runtime/xrayConductor';
import { HydroCanvasEngine } from './runtime/hydroCanvas';
import {
  CockpitFrame,
  paletteToCssVars,
  type CockpitThemeArchetype,
} from './theme/CockpitFrame';
import FlowNodeCard from './prefabs/FlowNodeCard';
import StreamingChartFeed from './prefabs/StreamingChartFeed';
import { renderCenterpiecePrefab, renderDockPrefab } from './prefabs/registry';
import './cockpit.css';

export interface CockpitStageProps {
  chrome: BenchChrome;
  dossierId: string;
  flow: AutoFlowDetail;
  activeRunId: string | null;
  reduced: boolean;
  busyTemplate: string | null;
  busyLiveRun: boolean;
  onEnsureTemplate: (slug: 'aviation-risk' | 'opensky' | 'ai-pulse') => Promise<void>;
  onLiveRun: () => Promise<void>;
  onOpenLegacyAnatomy: () => void;
  onOpenConsoleDemo?: () => void;
  onCallDockProps: OnCallDockProps;
  initialOpenAi?: boolean;
}

const TEMPLATE_BUTTONS: ReadonlyArray<{
  slug: 'opensky' | 'ai-pulse' | 'aviation-risk';
  label: string;
}> = [
  { slug: 'opensky', label: '✈ 空域' },
  { slug: 'ai-pulse', label: '📰 舆情' },
  { slug: 'aviation-risk', label: '🛫 风控' },
];

const THEME_BUTTONS: ReadonlyArray<{
  archetype: CockpitThemeArchetype;
  label: string;
}> = [
  { archetype: 'atc', label: '航电' },
  { archetype: 'editorial', label: '编辑室' },
  { archetype: 'rhine', label: '莱茵' },
  { archetype: 'wandering', label: '流浪地球' },
];

const LOD_BUTTONS: ReadonlyArray<{ lod: CockpitLod; label: string }> = [
  { lod: 'overview', label: '远景' },
  { lod: 'xray', label: '中景' },
  { lod: 'internals', label: '近景' },
];

function shortClock(ts: string | null | undefined): string {
  if (!ts) return '--:--:--';
  const m = ts.match(/T(\d{2}:\d{2}:\d{2})/);
  return m ? m[1] : ts.slice(0, 8);
}

function formatCellValue(v: string | number | null | undefined): string {
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v === 'number') {
    return Number.isInteger(v) ? String(v) : v.toFixed(1);
  }
  return String(v);
}

// ── L1 Static SVG Pipe Casing (0 re-renders on tick / entity click!) ───────
const StaticPipeLayer = memo(function StaticPipeLayer({
  layout,
}: {
  layout: SerpentineLayoutResult;
}) {
  return (
    <svg
      className="cp-pipes-svg"
      viewBox={`0 0 ${layout.width} ${layout.height}`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      {layout.pipes.map(pipe => {
        if (pipe.track === 'skip') {
          return <path key={pipe.id} d={pipe.svgPath} className="cp-pipe-skip" />;
        }
        if (pipe.track === 'jump') {
          return <path key={pipe.id} d={pipe.svgPath} className="cp-pipe-jump" />;
        }
        if (pipe.track === 'side_tap') {
          return <path key={pipe.id} d={pipe.svgPath} className="cp-pipe-tap" />;
        }
        return (
          <g key={pipe.id}>
            <path d={pipe.svgPath} className="cp-pipe-outer" />
            <path d={pipe.svgPath} className="cp-pipe-cavity" />
            <path d={pipe.svgPath} className="cp-pipe-guide" />
            {pipe.junctionPoint && (
              <g transform={`translate(${pipe.junctionPoint.x}, ${pipe.junctionPoint.y})`}>
                <circle r="4" fill="var(--ck-bg-canvas)" stroke="var(--ck-accent)" strokeWidth="1.3" />
              </g>
            )}
          </g>
        );
      })}
    </svg>
  );
});

interface HydroControlBridge {
  setPaused: (paused: boolean) => void;
  setSpeed: (speed: number) => void;
  paused: boolean;
  speed: number;
}

// ── Top Live Scrolling Marquee Ticker Ribbon (100% Real Frame Data) ────────
const LiveTickerRibbon = memo(function LiveTickerRibbon({
  conductor,
}: {
  conductor: XRayConductor;
}) {
  const frame = useCockpitFrame(conductor);

  const items: AutomationCockpit.TickerItem[] = useMemo(() => {
    if (frame?.tickerItems && frame.tickerItems.length > 0) return frame.tickerItems;
    if (!frame || frame.entities.length === 0) return [];
    return frame.entities.slice(0, 8).map((ent, idx) => ({
      id: `fallback-${ent.entityKey}-${idx}`,
      tag: ent.status === 'critical' ? 'CRIT' : ent.status === 'warn' ? 'WARN' : 'TRACK',
      text: `${ent.label}${ent.sublabel ? ` · ${ent.sublabel}` : ''}`,
      severity: ent.status === 'critical' ? 'critical' : ent.status === 'warn' ? 'warn' : 'ok',
      entityKey: ent.entityKey,
    }));
  }, [frame]);

  const badge = frame?.tickerBadge || 'FLOW LIVE';

  return (
    <div className="cp-ticker" aria-label="实时遥测跑马灯">
      <span className="cp-ticker-badge">
        <i aria-hidden="true" />
        {badge}
      </span>
      <div className="cp-ticker-viewport">
        {items.length === 0 ? (
          <div className="cp-ticker-empty">正在接入实时遥测流…</div>
        ) : (
          <div className="cp-ticker-track">
            {[0, 1].map(dup => (
              <div key={dup} className="cp-ticker-group" aria-hidden={dup === 1 || undefined}>
                {items.map(item => {
                  const clickable = Boolean(item.entityKey);
                  const content = (
                    <>
                      <em className="cp-ticker-tag" data-sev={item.severity}>
                        {item.tag}
                      </em>
                      <span className="cp-ticker-text">{item.text}</span>
                      <span className="cp-ticker-sep" aria-hidden="true">///</span>
                    </>
                  );
                  return clickable ? (
                    <button
                      key={`${dup}-${item.id}`}
                      type="button"
                      className="cp-ticker-item is-clickable"
                      tabIndex={dup === 1 ? -1 : 0}
                      onClick={() => item.entityKey && conductor.selectEntity(item.entityKey)}
                    >
                      {content}
                    </button>
                  ) : (
                    <span key={`${dup}-${item.id}`} className="cp-ticker-item">
                      {content}
                    </span>
                  );
                })}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
});

// ── L3 Native 60fps HydroCanvas Host (0 re-renders on entity click / tick!) ─
const HydroCanvasHost = memo(function HydroCanvasHost({
  layout,
  theme,
  conductor,
  reduced,
  hydroControlRef,
}: {
  layout: SerpentineLayoutResult;
  theme: AutomationCockpit.CockpitTheme;
  conductor: XRayConductor;
  reduced: boolean;
  hydroControlRef: { current: HydroControlBridge };
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<HydroCanvasEngine | null>(null);

  // Track steady-state Canvas React renders via conductor telemetry counter
  const renderCount = conductor.recordCanvasRender();

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const engine = new HydroCanvasEngine(canvas, {
      archetype: theme.archetype,
      palette: theme.resolvedPalette,
      motionFeel: theme.motion,
      reducedMotion: reduced,
      speedMultiplier: hydroControlRef.current.speed,
      conductor,
    });
    engineRef.current = engine;
    engine.setLayout(layout);
    engine.setPaused(hydroControlRef.current.paused);
    engine.setSpeed(hydroControlRef.current.speed);

    hydroControlRef.current.setPaused = (p: boolean) => {
      hydroControlRef.current.paused = p;
      engine.setPaused(p);
    };
    hydroControlRef.current.setSpeed = (s: number) => {
      hydroControlRef.current.speed = s;
      engine.setSpeed(s);
    };

    return () => {
      engine.destroy();
      engineRef.current = null;
    };
    // Mount once per conductor instance; live updates go through imperative setters below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conductor]);

  useEffect(() => {
    engineRef.current?.setLayout(layout);
  }, [layout]);

  useEffect(() => {
    engineRef.current?.setThemeColors(theme.resolvedPalette, theme.archetype);
    engineRef.current?.setMotionFeel(theme.motion);
  }, [theme]);

  return (
    <canvas
      ref={canvasRef}
      className="cp-hydro-canvas"
      data-canvas-renders={renderCount}
      aria-hidden="true"
    />
  );
});

// ── Left Upper: Entity X-Ray Table ─────────────────────────────────────────
const LeftEntityTable = memo(function LeftEntityTable({
  blueprint,
  conductor,
}: {
  blueprint: AutomationCockpit.CockpitBlueprint;
  conductor: XRayConductor;
}) {
  const frame = useCockpitFrame(conductor);
  const selectedKey = useSelectedEntity(conductor);
  const entities = frame?.entities ?? [];
  const cols = blueprint.entityTable.columns.slice(0, 3);
  const gridCols = `minmax(72px, 1.2fr) ${cols.map(() => 'minmax(44px, 0.85fr)').join(' ')} auto`;

  return (
    <section className="cp-left-section" aria-label={blueprint.entityTable.title}>
      <header className="cp-panel-head">
        <strong>
          <span>▪</span>
          {blueprint.entityTable.title}
        </strong>
        <small className="cp-tabular">{entities.length} ENTITIES</small>
      </header>

      <div className="cp-entity-table-wrap" role="listbox" aria-label="Entity X-Ray Table">
        <div className="cp-entity-cols-head" style={{ gridTemplateColumns: gridCols }}>
          <span>ENTITY</span>
          {cols.map(col => (
            <span key={col.id} className={col.align === 'right' ? 'cp-entity-cell is-right' : 'cp-entity-cell'}>
              {col.label}
            </span>
          ))}
          <span style={{ textAlign: 'right' }}>STATE</span>
        </div>

        {entities.length === 0 ? (
          <div className="cp-dock-empty">
            <span>暂无实体记录</span>
            <small>触发运行后自动映射实体透视行</small>
          </div>
        ) : (
          entities.map(row => {
            const isSel = selectedKey === row.entityKey;
            return (
              <button
                key={row.entityKey}
                type="button"
                role="option"
                aria-selected={isSel}
                className="cp-entity-row"
                style={{ gridTemplateColumns: gridCols }}
                onClick={() => conductor.selectEntity(row.entityKey)}
              >
                <span className="cp-entity-cell is-primary" title={row.sublabel ? `${row.label} · ${row.sublabel}` : row.label}>
                  {row.label}
                </span>
                {cols.map(col => (
                  <span
                    key={col.id}
                    className={`cp-entity-cell cp-tabular${col.align === 'right' ? ' is-right' : ''}`}
                    title={formatCellValue(row.cells[col.id])}
                  >
                    {formatCellValue(row.cells[col.id])}
                  </span>
                ))}
                <span className="cp-status-pill" data-status={row.status}>
                  {row.status === 'critical' ? 'CRIT' : row.status === 'warn' ? 'WARN' : 'OK'}
                </span>
              </button>
            );
          })
        )}
      </div>
    </section>
  );
});

// ── Central Cavity Centerpiece Host ────────────────────────────────────────
const CenterpieceHost = memo(function CenterpieceHost({
  blueprint,
  conductor,
  cavity,
  reduced,
}: {
  blueprint: AutomationCockpit.CockpitBlueprint;
  conductor: XRayConductor;
  cavity: SerpentineLayoutResult['cavity'];
  reduced: boolean;
}) {
  const frame = useCockpitFrame(conductor);
  const selectedEntityKey = useSelectedEntity(conductor);
  const handleSelect = useCallback(
    (key: string) => conductor.selectEntity(key),
    [conductor],
  );

  const cavityTitle =
    blueprint.centerpiece.kind === 'FORCE_CONSTELLATION' && blueprint.centerpiece.title.length > 8
      ? '主题传播星网'
      : blueprint.centerpiece.title;
  const cavitySub =
    cavity.w >= 320
      ? blueprint.centerpiece.subtitle || blueprint.centerpiece.kind
      : undefined;

  return (
    <CockpitFrame
      variant="cavity"
      attention="hero"
      title={cavityTitle}
      subtitle={cavitySub}
      className="cp-cavity-host"
      style={{
        left: `${cavity.x}px`,
        top: `${cavity.y}px`,
        width: `${cavity.w}px`,
        height: `${cavity.h}px`,
      }}
    >
      {frame ? (
        renderCenterpiecePrefab(
          frame.centerpieceData,
          blueprint.theme,
          selectedEntityKey,
          handleSelect,
          reduced,
        )
      ) : (
        <div className="cp-dock-empty">正在装载主仪…</div>
      )}
    </CockpitFrame>
  );
});

// ── Bottom 4-Slot Prefab Dock ──────────────────────────────────────────────
const BottomDockBar = memo(function BottomDockBar({
  blueprint,
  conductor,
}: {
  blueprint: AutomationCockpit.CockpitBlueprint;
  conductor: XRayConductor;
}) {
  const frame = useCockpitFrame(conductor);
  const selectedEntityKey = useSelectedEntity(conductor);
  const handleSelect = useCallback(
    (key: string) => conductor.selectEntity(key),
    [conductor],
  );

  return (
    <section className="cp-dock-grid" aria-label="Bottom Telemetry Dock">
      {blueprint.dockSlots.map((slotSpec, idx) => {
        const slotPayload = frame?.dockData[idx];
        return (
          <CockpitFrame
            key={slotSpec.slotId}
            variant="dock"
            attention="flow"
            title={slotPayload?.title || slotSpec.title}
            subtitle={slotPayload?.subtitle || slotSpec.subtitle}
            className="cp-dock-slot"
          >
            {slotPayload ? (
              renderDockPrefab(slotPayload, blueprint.theme, selectedEntityKey, handleSelect)
            ) : (
              <div className="cp-dock-empty">等待帧数据…</div>
            )}
          </CockpitFrame>
        );
      })}
    </section>
  );
});

// ── Stage Top Ruler: Tracked Entity X-Ray Banner + Hydro Speed/Pause + Legend ──
const SPEED_PRESETS = [0.6, 1, 1.8] as const;

const StageRuler = memo(function StageRuler({
  conductor,
  hydroControlRef,
  feedPausedRef,
}: {
  conductor: XRayConductor;
  hydroControlRef: { current: HydroControlBridge };
  feedPausedRef: { current: boolean };
}) {
  const frame = useCockpitFrame(conductor);
  const selectedKey = useSelectedEntity(conductor);
  const clock = useClockState(conductor);
  const [paused, setPaused] = useState(false);
  const [speed, setSpeed] = useState<number>(1);
  const entity = useMemo(
    () => frame?.entities.find(e => e.entityKey === selectedKey) ?? null,
    [frame, selectedKey],
  );

  const togglePaused = () => {
    setPaused(prev => {
      const next = !prev;
      feedPausedRef.current = next;
      hydroControlRef.current.setPaused(next);
      return next;
    });
  };

  const changeSpeed = (s: number) => {
    setSpeed(s);
    hydroControlRef.current.setSpeed(s);
  };

  return (
    <div className="cp-stage-ruler">
      <span className="cp-xray-banner">
        X-RAY <b>{entity ? entity.label : selectedKey || 'ALL ENTITIES'}</b>
        {entity?.sublabel ? ` · ${entity.sublabel}` : ''}
        {clock.asOf ? ` · ${shortClock(clock.asOf)}` : ''}
      </span>

      {clock.clockMode === 'replay' && clock.historyLength > 1 && (
        <div className="cp-replay-bar">
          <span>REPLAY</span>
          <input
            type="range"
            min={0}
            max={clock.historyLength - 1}
            value={clock.replayIndex}
            onChange={e => conductor.setReplayIndex(Number(e.target.value))}
          />
          <span className="cp-tabular">
            {clock.replayIndex + 1}/{clock.historyLength}
          </span>
        </div>
      )}

      {/* Imperative Hydro Flow Speed & Pause Controls (0 extra Canvas React renders!) */}
      <div className="cp-ruler-transport" role="group" aria-label="液流速度与暂停">
        <button
          type="button"
          className={`cp-ruler-btn${paused ? ' is-paused' : ''}`}
          aria-pressed={paused}
          onClick={togglePaused}
        >
          {paused ? '▶ 播放' : '❚❚ 暂停'}
        </button>
        <div className="cp-ruler-speed">
          {SPEED_PRESETS.map(s => (
            <button
              key={s}
              type="button"
              aria-pressed={speed === s}
              onClick={() => changeSpeed(s)}
            >
              {s}x
            </button>
          ))}
        </div>
      </div>

      <div className="cp-ruler-legend">
        <span className="cp-leg-item"><i />MAIN</span>
        <span className="cp-leg-item"><i className="is-skip" />SKIP</span>
        <span className="cp-leg-item"><i className="is-tap" />TAP</span>
        <span className="cp-leg-item"><i className="is-jump" />JUMP</span>
      </div>
    </div>
  );
});

// ── Topbar LOD & Clock Controls (isolated subscribers) ─────────────────────
const LodControls = memo(function LodControls({ conductor }: { conductor: XRayConductor }) {
  const lod = useLod(conductor);
  return (
    <div className="cp-seg" role="group" aria-label="语义缩放层级">
      {LOD_BUTTONS.map(item => (
        <button
          key={item.lod}
          type="button"
          aria-pressed={lod === item.lod}
          onClick={() => conductor.setLod(item.lod)}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
});

const ClockControls = memo(function ClockControls({ conductor }: { conductor: XRayConductor }) {
  const clock = useClockState(conductor);
  return (
    <div className="cp-seg is-mono" role="group" aria-label="时钟模式">
      <button
        type="button"
        aria-pressed={clock.clockMode === 'live'}
        onClick={() => conductor.setClockMode('live')}
      >
        LIVE
      </button>
      <button
        type="button"
        aria-pressed={clock.clockMode === 'replay'}
        onClick={() => conductor.setClockMode('replay')}
        title={clock.canReplay ? '回放历史遥测帧' : '已记录 1 帧，等待更多帧可拖动回放'}
      >
        REPLAY
      </button>
    </div>
  );
});

// ── Emergency-Only Main-Screen Intercept (Slim Docked Strip, Zero Node Occlusion) ──
const EmergencyIntercept = memo(function EmergencyIntercept({
  conductor,
  onOpenAi,
}: {
  conductor: XRayConductor;
  onOpenAi: (alert: AutomationCockpit.EmergencyAlert) => void;
}) {
  const frame = useCockpitFrame(conductor);
  const [dismissedId, setDismissedId] = useState<string | null>(null);
  const alert = frame?.emergencyAlert ?? null;

  if (!alert || dismissedId === alert.id) return null;

  const friendlyEntity =
    frame?.entities.find(e => e.entityKey === alert.entityKey)?.label || alert.entityKey;

  return (
    <div
      className="cp-emergency-strip"
      role="alert"
      aria-label="紧急异常拦截"
      title={`${alert.headline} — ${alert.detail}${alert.actionHint ? ` (${alert.actionHint})` : ''}`}
    >
      <span className="cp-emergency-badge">CRITICAL</span>
      <strong className="cp-emergency-headline">{alert.headline}</strong>
      <span className="cp-emergency-meta cp-tabular">
        {friendlyEntity} @ {alert.nodeId} · {alert.metricLabel}
      </span>
      <span className="cp-emergency-detail">{alert.detail}</span>
      <div className="cp-emergency-actions">
        <button
          type="button"
          className="cp-btn is-danger"
          onClick={() => {
            conductor.selectEntity(alert.entityKey);
            onOpenAi(alert);
            setDismissedId(alert.id);
          }}
        >
          进入 AI 诊断 →
        </button>
        <button
          type="button"
          className="cp-btn"
          onClick={() => setDismissedId(alert.id)}
        >
          收起
        </button>
      </div>
    </div>
  );
});

// ── Status Bar ─────────────────────────────────────────────────────────────
const CockpitStatusBar = memo(function CockpitStatusBar({
  blueprint,
  layout,
  conductor,
}: {
  blueprint: AutomationCockpit.CockpitBlueprint;
  layout: SerpentineLayoutResult;
  conductor: XRayConductor;
}) {
  const lod = useLod(conductor);
  const selectedKey = useSelectedEntity(conductor);
  const clock = useClockState(conductor);

  return (
    <footer className="cp-statusbar">
      <span>THEME · {blueprint.theme.archetype.toUpperCase()}</span>
      <span>LOD · {lod.toUpperCase()}</span>
      <span>SHAPE · {layout.shape.toUpperCase()} ({layout.nodeList.length} NODES)</span>
      <span>MODE · {clock.clockMode.toUpperCase()}</span>
      {selectedKey && <span>X-RAY · {selectedKey}</span>}
      <b>REINLAB AUTO · GAME-ENGINE COCKPIT v1</b>
    </footer>
  );
});

// ── Main Master Stage Component ────────────────────────────────────────────
export default function CockpitStage({
  chrome,
  dossierId,
  flow,
  activeRunId,
  reduced,
  busyTemplate,
  busyLiveRun,
  onEnsureTemplate,
  onLiveRun,
  onOpenLegacyAnatomy,
  onCallDockProps,
  initialOpenAi = false,
}: CockpitStageProps) {
  const conductor = useCreateXRayConductor({ lod: 'xray' });
  const [blueprint, setBlueprint] = useState<AutomationCockpit.CockpitBlueprint | null>(null);
  const [stageIr, setStageIr] = useState<AutoFlowIR>(flow.ir);
  const [loading, setLoading] = useState<boolean>(true);
  const [busyCompile, setBusyCompile] = useState<boolean>(false);
  const [busyPatch, setBusyPatch] = useState<boolean>(false);
  const [error, setError] = useState<string>('');
  const [aiOpen, setAiOpen] = useState<boolean>(initialOpenAi);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const feedPausedRef = useRef<boolean>(false);
  const hydroControlRef = useRef<HydroControlBridge>({
    setPaused: p => {
      hydroControlRef.current.paused = p;
    },
    setSpeed: s => {
      hydroControlRef.current.speed = s;
    },
    paused: false,
    speed: 1,
  });

  // Measure the 2D Serpentine viewport with ResizeObserver
  const stageViewportRef = useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState<{ width: number; height: number }>({
    width: 1080,
    height: 520,
  });
  const prevLayoutRef = useRef<SerpentineLayoutResult | undefined>(undefined);

  useEffect(() => {
    const el = stageViewportRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      const w = Math.round(rect.width);
      const h = Math.round(rect.height);
      if (w >= 320 && h >= 220) {
        setViewport(prev =>
          Math.abs(prev.width - w) >= 2 || Math.abs(prev.height - h) >= 2
            ? { width: w, height: h }
            : prev,
        );
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [blueprint !== null]);

  // Wheel zoom over the serpentine stage -> 3-level LOD with hysteresis
  useEffect(() => {
    const el = stageViewportRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaY) < 2) return;
      e.preventDefault();
      conductor.applyZoomDelta(e.deltaY);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [conductor, blueprint !== null]);

  // Fetch compiled cockpit blueprint + real telemetry frame
  const loadCockpitFrame = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!dossierId) return;
      if (!opts?.silent) setLoading(true);
      setError('');
      try {
        const res = await autoApi.getCockpitFrame(dossierId, {
          ...(activeRunId ? { runId: activeRunId } : {}),
        });
        setBlueprint(res.blueprint);
        setStageIr(res.ir as AutoFlowIR);
        conductor.pushFrame(res.frame);
      } catch (e) {
        setError(e instanceof Error ? e.message : '加载驾驶舱帧失败');
      } finally {
        if (!opts?.silent) setLoading(false);
      }
    },
    [dossierId, activeRunId, conductor],
  );

  useEffect(() => {
    prevLayoutRef.current = undefined;
    setSelectedNodeId(null);
    void loadCockpitFrame();
  }, [loadCockpitFrame]);

  // Gentle live polling while visible & in LIVE mode to accumulate replay frames
  useEffect(() => {
    if (!dossierId) return;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      if (conductor.getClockState().clockMode !== 'live') return;
      void loadCockpitFrame({ silent: true });
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [dossierId, conductor, loadCockpitFrame]);

  // Recompile blueprint on demand
  const handleRecompile = useCallback(async () => {
    if (!dossierId || busyCompile) return;
    setBusyCompile(true);
    setError('');
    try {
      const compiled = await autoApi.compileCockpit(dossierId, { forceRecompile: true });
      setBlueprint(compiled.blueprint);
      await loadCockpitFrame({ silent: true });
    } catch (e) {
      setError(e instanceof Error ? e.message : '重新编译蓝图失败');
    } finally {
      setBusyCompile(false);
    }
  }, [dossierId, busyCompile, loadCockpitFrame]);

  // Real live run followed by fresh cockpit frame fetch
  const handleRunAndRefresh = useCallback(async () => {
    await onLiveRun();
    await loadCockpitFrame({ silent: true });
  }, [onLiveRun, loadCockpitFrame]);

  // Theme skin override via real PATCH /cockpit/blueprint
  const handlePatchTheme = useCallback(
    async (archetype: CockpitThemeArchetype) => {
      if (!dossierId || !blueprint || busyPatch) return;
      if (blueprint.theme.archetype === archetype) return;
      setBusyPatch(true);
      setError('');
      try {
        const res = await autoApi.patchCockpitBlueprint(dossierId, {
          theme: { archetype },
        });
        setBlueprint(res.blueprint);
      } catch (e) {
        setError(e instanceof Error ? e.message : '切换主题失败');
      } finally {
        setBusyPatch(false);
      }
    },
    [dossierId, blueprint, busyPatch],
  );

  // Compute 2D serpentine pipe layout with mental-map preservation
  const layout = useMemo(() => {
    const aspectRatio = blueprint?.centerpiece.aspectRatio ?? 'square';
    const density = blueprint?.theme.density ?? 'balanced';
    const next = computeSerpentineLayout(
      stageIr,
      viewport,
      aspectRatio,
      density,
      prevLayoutRef.current,
    );
    prevLayoutRef.current = next;
    return next;
  }, [stageIr, viewport, blueprint?.centerpiece.aspectRatio, blueprint?.theme.density]);

  const nodeSpecById = useMemo(() => {
    const map = new Map<string, AutoFlowIR['nodes'][number]>();
    for (const n of stageIr.nodes) map.set(n.id, n);
    return map;
  }, [stageIr.nodes]);

  const tapById = useMemo(() => {
    const map = new Map<string, AutoFlowIR['taps'][number]>();
    for (const t of stageIr.taps ?? []) map.set(t.id, t);
    return map;
  }, [stageIr.taps]);

  const stepOrderByNodeId = useMemo(() => {
    const map = new Map<string, number>();
    const backbone = layout.nodeList.filter(n => !n.isSideTap);
    // Prefer layout-engine's explicit topological `stepOrder` when available; fall back to rank/subTrack topological order
    const sorted = [...backbone].sort((a, b) => {
      const aStep = (a as { stepOrder?: number }).stepOrder;
      const bStep = (b as { stepOrder?: number }).stepOrder;
      if (typeof aStep === 'number' && typeof bStep === 'number') return aStep - bStep;
      if (a.rank !== b.rank) return a.rank - b.rank;
      return a.subTrack - b.subTrack;
    });
    sorted.forEach((box, idx) => {
      const explicit = (box as { stepOrder?: number }).stepOrder;
      map.set(box.nodeId, typeof explicit === 'number' ? explicit : idx + 1);
    });
    return map;
  }, [layout]);

  const archetype: CockpitThemeArchetype = blueprint?.theme.archetype ?? 'rhine';
  const density = blueprint?.theme.density ?? 'balanced';
  const paletteVars = useMemo(
    () => paletteToCssVars(archetype, blueprint?.theme.resolvedPalette),
    [archetype, blueprint?.theme.resolvedPalette],
  );

  const activeSlug = flow.slug ?? '';

  return (
    <XRayConductorProvider conductor={conductor}>
      <div
        className="ck-root cp-shell"
        data-cockpit-theme={archetype}
        data-density={density}
        data-motion={reduced ? 'reduce' : undefined}
        style={paletteVars}
      >
        {/* Top Command Bar */}
        <header className="cp-topbar" data-wb-bar>
          <div className="cp-brand">
            {chrome.back}
            {chrome.logo}
            <div className="cp-brand-title">
              <b title={blueprint?.title || flow.title}>{blueprint?.title || flow.title}</b>
              <small title={blueprint?.subtitle}>
                {blueprint?.subtitle || `${stageIr.nodes.length} NODES · AUTO COCKPIT`}
              </small>
            </div>
          </div>

          <div className="cp-chrome-slot">{chrome.file}</div>

          {blueprint && (
            <span className="cp-bp-badge" title={`Blueprint ${blueprint.blueprintId}`}>
              <i />
              {blueprint.centerpiece.kind === 'POLAR_RADAR'
                ? 'RADAR'
                : blueprint.centerpiece.kind === 'FORCE_CONSTELLATION'
                  ? 'CONSTELLATION'
                  : 'TELEMETRY'}
            </span>
          )}

          {/* Quick real-template switcher */}
          <div className="cp-seg" role="group" aria-label="实时业务流模板">
            {TEMPLATE_BUTTONS.map(tpl => (
              <button
                key={tpl.slug}
                type="button"
                aria-pressed={activeSlug === tpl.slug}
                disabled={busyTemplate !== null}
                onClick={() => void onEnsureTemplate(tpl.slug)}
              >
                {busyTemplate === tpl.slug ? '加载中…' : tpl.label}
              </button>
            ))}
          </div>

          {/* Theme skin override (PATCH /cockpit/blueprint) */}
          <div className="cp-seg" role="group" aria-label="视觉风格覆盖">
            {THEME_BUTTONS.map(t => (
              <button
                key={t.archetype}
                type="button"
                aria-pressed={archetype === t.archetype}
                disabled={busyPatch || !blueprint}
                onClick={() => void handlePatchTheme(t.archetype)}
              >
                {t.label}
              </button>
            ))}
          </div>

          {/* 3-Level Semantic Zoom (LOD) */}
          <LodControls conductor={conductor} />

          <div className="cp-top-spacer" />

          {/* Clock + Run / Recompile / AI Drawer / Anatomy link */}
          <div className="cp-actions">
            <ClockControls conductor={conductor} />
            {flow.activeVersion && (
              <button
                type="button"
                className="cp-btn is-primary"
                disabled={busyLiveRun}
                onClick={() => void handleRunAndRefresh()}
              >
                {busyLiveRun ? '运行中…' : '立即运行'}
              </button>
            )}
            <button
              type="button"
              className="cp-btn"
              disabled={busyCompile}
              onClick={() => void handleRecompile()}
              title="根据最新运行剖面重新编译驾驶舱蓝图"
            >
              {busyCompile ? '编译中…' : '重编译'}
            </button>
            <button
              type="button"
              className={`cp-btn${aiOpen ? ' is-active' : ''}`}
              onClick={() => setAiOpen(v => !v)}
            >
              AI 助理
            </button>
            <button
              type="button"
              className="cp-btn"
              onClick={onOpenLegacyAnatomy}
              title="切换至旧版 Anatomy 图谱视图"
            >
              解剖图
            </button>
          </div>
        </header>

        {/* Top Live Scrolling Marquee Ticker Ribbon */}
        <LiveTickerRibbon conductor={conductor} />

        {/* Main Cockpit Body */}
        <div className="cp-body">
          {/* Left Column: Entity X-Ray Table + Animated Streaming Charts Feed */}
          <aside className="cp-left">
            {blueprint ? (
              <LeftEntityTable blueprint={blueprint} conductor={conductor} />
            ) : (
              <section className="cp-left-section">
                <header className="cp-panel-head">
                  <strong>
                    <span>▪</span>ENTITY X-RAY
                  </strong>
                </header>
                <div className="cp-dock-empty">加载中…</div>
              </section>
            )}
            <StreamingChartFeed
              conductor={conductor}
              ir={stageIr}
              stepOrderByNodeId={stepOrderByNodeId}
              isPausedRef={feedPausedRef}
              reduced={reduced}
              onFocusNode={nid => setSelectedNodeId(nid)}
            />
          </aside>

          {/* Right Main Stage + Bottom 4-Slot Dock */}
          <div className="cp-main">
            <section className="cp-floor ck-floor-texture" aria-label="2D Serpentine Operations Stage">
              <StageRuler
                conductor={conductor}
                hydroControlRef={hydroControlRef}
                feedPausedRef={feedPausedRef}
              />

              {/* Emergency-Only Main-Screen Intercept (slim flex-flow strip above viewport -> 0 node occlusion) */}
              <EmergencyIntercept
                conductor={conductor}
                onOpenAi={() => setAiOpen(true)}
              />

              {error && (
                <div className="cp-error-strip" role="alert">
                  <span>{error}</span>
                  <button type="button" className="cp-btn" onClick={() => setError('')}>
                    关闭
                  </button>
                </div>
              )}

              <div ref={stageViewportRef} className="cp-stage-viewport">
                {/* L1 Static SVG Pipe Casing (memoized) */}
                <StaticPipeLayer layout={layout} />

                {/* L3 Native 60fps Canvas 2D Hydro-Flow Kernel (0 React re-renders) */}
                {blueprint && (
                  <HydroCanvasHost
                    layout={layout}
                    theme={blueprint.theme}
                    conductor={conductor}
                    reduced={reduced}
                    hydroControlRef={hydroControlRef}
                  />
                )}

                {/* Central Hero Cavity hosting Centerpiece Prefab */}
                {blueprint && (
                  <CenterpieceHost
                    blueprint={blueprint}
                    conductor={conductor}
                    cavity={layout.cavity}
                    reduced={reduced}
                  />
                )}

                {/* Positioned 3-Level Semantic Zoom FlowNodeCards */}
                {layout.nodeList.map((box, idx) => {
                  const spec = nodeSpecById.get(box.nodeId);
                  const tap = box.tapId ? tapById.get(box.tapId) : undefined;
                  const binding = blueprint?.nodeBindings[box.nodeId];
                  const stepNo = stepOrderByNodeId.get(box.nodeId) ?? idx + 1;
                  const label = box.isSideTap
                    ? `TAP · ${tap?.at ?? box.tapAt ?? 'vault'}`
                    : spec?.title ?? box.nodeId;
                  return (
                    <FlowNodeCard
                      key={box.nodeId}
                      nodeId={box.nodeId}
                      indexNo={String(stepNo).padStart(2, '0')}
                      title={label}
                      nodeSpec={spec}
                      attention={binding?.attention ?? box.tier}
                      isSideTap={box.isSideTap}
                      tapLabel={tap ? `${tap.ttlDays}d · ${tap.at}` : box.tapAt}
                      x={box.x}
                      y={box.y}
                      width={box.w}
                      height={box.h}
                      selected={selectedNodeId === box.nodeId}
                      conductor={conductor}
                      onClick={nid => setSelectedNodeId(prev => (prev === nid ? null : nid))}
                    />
                  );
                })}

                {loading && !blueprint && (
                  <div className="cp-stage-loading">正在编译运行驾驶舱与流体管网…</div>
                )}
              </div>
            </section>

            {/* Bottom 4-Slot Prefab Dock */}
            {blueprint ? (
              <BottomDockBar blueprint={blueprint} conductor={conductor} />
            ) : (
              <section className="cp-dock-grid">
                {[0, 1, 2, 3].map(i => (
                  <div key={i} className="cp-dock-empty">
                    SLOT 0{i + 1}
                  </div>
                ))}
              </section>
            )}
          </div>

          {/* Right Slide-over AI Inspector (Real AUTO DSH OnCallDock) */}
          {aiOpen && (
            <div className="cp-ai-drawer" role="complementary" aria-label="AI 诊断与编排抽屉">
              <div className="cp-ai-drawer-bar">
                <span>AI INSPECTOR · AUTO DSH</span>
                <button type="button" className="cp-btn" onClick={() => setAiOpen(false)}>
                  收起 ✕
                </button>
              </div>
              <div className="cp-ai-drawer-body">
                <OnCallDock {...onCallDockProps} />
              </div>
            </div>
          )}
        </div>

        {/* Bottom Status Bar */}
        {blueprint ? (
          <CockpitStatusBar blueprint={blueprint} layout={layout} conductor={conductor} />
        ) : (
          <footer className="cp-statusbar">
            <span>REINLAB AUTO · COCKPIT LOADING</span>
          </footer>
        )}
      </div>
    </XRayConductorProvider>
  );
}
