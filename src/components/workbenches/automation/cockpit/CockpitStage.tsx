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
  type AutoTemplateSlug,
  type AutomationCockpit,
  type CockpitStreamInitPayload,
} from '../../../../data/automation-live';
import OnCallDock, { type OnCallDockProps, type SelectedNodeChip } from '../live/OnCallDock';
import {
  computeSerpentineLayout,
  type SerpentineLayoutResult,
} from './layout/serpentineLayout';
import {
  computeSubsystemEnclosures,
  foldCockpitTopology,
  type FoldedCockpitGraph,
  type SubsystemDef,
} from './layout/topologyFold';
import {
  XRayConductorProvider,
  useClockState,
  useCockpitFrame,
  useCreateXRayConductor,
  useInteractionTool,
  useLiveStreamState,
  useLod,
  useSelectedEntity,
  useSelectedNodes,
  useSemanticZoom,
  type MicroCameraState,
  type SemanticZoomTier,
  type XRayConductor,
} from './runtime/xrayConductor';
import { HydroCanvasEngine } from './runtime/hydroCanvas';
import {
  CockpitFrame,
  paletteToCssVars,
  type CockpitThemeArchetype,
} from './theme/CockpitFrame';
import FlowNodeCard from './prefabs/FlowNodeCard';
import MacroClusterCard from './prefabs/MacroClusterCard';
import MicroMiniMap from './prefabs/MicroMiniMap';
import MarqueeTicker from './prefabs/MarqueeTicker';
import StreamingChartFeed from './prefabs/StreamingChartFeed';
import { renderCenterpiecePrefab, renderDockPrefab } from './prefabs/registry';
import './cockpit.css';

export interface CockpitStageProps {
  chrome: BenchChrome;
  dossierId: string;
  flow: AutoFlowDetail;
  activeRunId: string | null;
  cockpitRefreshSeq?: number;
  reduced: boolean;
  busyTemplate: string | null;
  busyLiveRun: boolean;
  busyEvalRun?: boolean;
  busyCreate?: boolean;
  onCreateNewFlow?: () => Promise<void>;
  onEnsureTemplate: (slug: AutoTemplateSlug) => Promise<void>;
  onLiveRun: () => Promise<void>;
  onRunModelEval?: () => Promise<void>;
  onOpenLegacyAnatomy: () => void;
  onOpenConsoleDemo?: () => void;
  onCallDockProps: OnCallDockProps;
  initialOpenAi?: boolean;
}

const NL_STARTER_CARDS: ReadonlyArray<{
  badge: string;
  title: string;
  desc: string;
  prompt: string;
}> = [
  {
    badge: '10+ 节点 · 真实公网流',
    title: '全网真舆情编辑室操控台',
    desc: '同时抓取百度热搜 + B站热门 + Hacker News，挂载 7 天原始冷存旁路，并行分析热度突刺与评论极化并汇总预警。',
    prompt:
      '帮我搭建一个至少10个节点的全网实时舆情与热点监控操控台，同时抓取百度热搜、B站热门和Hacker News，清洗去重并给百度和B站挂7天原始冷存旁路，再并行分析热度突刺与评论极化，最后汇总触发危机预警，视觉用暖象牙编辑室风格，中枢用传播星网',
  },
  {
    badge: 'ADS-B 实时雷达 · 航电绿',
    title: '欧洲实时空域航电雷达台',
    desc: '直连 OpenSky 公开 ADS-B 实时轨迹，计算爬升/急降速率，过滤干扰并锁定急降告警航班。',
    prompt:
      '帮我搭建一个欧洲实时空域航电雷达操控台，接入OpenSky实时航班数据，过滤无效坐标并衍生计算急降速率与高度层，急降超过10m/s触发站内告警，用航电荧光绿深色风格，中枢用极坐标雷达',
  },
  {
    badge: '私有业务表 · 立即种数',
    title: '深圳冷链仓库温湿度私有风控台',
    desc: '自定义 8 座冷库传感器私域表，过滤异常噪声并对照 4℃ 红线计算偏离度，自动生成种子观测立即运行。',
    prompt:
      '帮我新建一个深圳冷链物流温湿度实时风控台，监控8个冷库的温度和湿度，先过滤异常值再计算偏离度，温度超过4度触发站内告警，用航电荧光绿深色风格，中枢用多维示波器',
  },
];

const TEMPLATE_BUTTONS: ReadonlyArray<{
  slug: AutoTemplateSlug;
  label: string;
}> = [
  { slug: 'opensky', label: '✈ 空域' },
  { slug: 'ai-pulse', label: '📰 舆情' },
  { slug: 'aviation-risk', label: '🛫 风控' },
  { slug: 'bettafish-radar', label: '🐟 微舆' },
  { slug: 'model-eval-arena', label: '🧪 评测' },
  { slug: 'cache-audit-mesh', label: '🏛 34节点' },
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

const ZOOM_TIER_BUTTONS: ReadonlyArray<{ tier: SemanticZoomTier; label: string; title: string }> = [
  { tier: 'L0_MACRO', label: '宏观', title: 'L0 宏观总览：将子系统折叠为架构超节点（鼠标上滚 / 双指捏合）' },
  { tier: 'L1_FOCUS', label: '聚焦', title: 'L1 聚焦剖开：保留其他子系统折叠，仅剖开焦点子系统内部节点' },
  { tier: 'L2_MICRO', label: '微观', title: 'L2 微观漫游：展开全部节点与 FlowIR 规则细节，支持拖拽平移（鼠标下滚 / 双指张开）' },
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

function resolveFriendlyTapTitle(tapId?: string, tapAt?: string): string {
  const id = (tapId || '').toLowerCase();
  if (id.includes('private') || id.includes('audit')) return '私有审计隔离库';
  if (id.includes('intake')) return '未消费流水冷存';
  if (id.includes('cold') || id.includes('bucket')) return '7天低频观察桶';
  if (id.includes('proposal')) return '建议单归档快照';
  if (id.includes('fail')) return '错题冷存库';
  if (id.includes('judge')) return '裁判依据冷存';
  if (id.includes('baidu')) return '百度热榜冷存';
  if (id.includes('bili')) return 'B站互动快照';
  if (id.includes('hn') || id.includes('arxiv')) return '原帖冷存';
  if (tapAt === 'pre_aggregate') return '聚合前冷存';
  if (tapAt === 'rejected_rows') return '过滤样本库';
  if (tapAt === 'pre_overwrite') return '覆写前快照';
  return '原始证据旁路';
}

function resolveFriendlyTapSub(ttlDays?: number): string {
  return ttlDays ? `${ttlDays}天存证` : '旁路存证';
}

// ── L1 Static SVG Pipe Casing (0 re-renders on tick / entity click!) ───────
const StaticPipeLayer = memo(function StaticPipeLayer({
  layout,
}: {
  layout: SerpentineLayoutResult;
}) {
  const vw = layout.viewport?.width || layout.width;
  const vh = layout.viewport?.height || layout.height;
  return (
    <svg
      className="cp-pipes-svg"
      viewBox={`0 0 ${vw} ${vh}`}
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
        const isArtery =
          pipe.id.startsWith('edge:macro:') ||
          (pipe.from.startsWith('macro:') && pipe.to.startsWith('macro:'));
        return (
          <g key={pipe.id} className={isArtery ? 'is-macro-artery' : undefined}>
            <path d={pipe.svgPath} className="cp-pipe-outer" />
            <path d={pipe.svgPath} className="cp-pipe-cavity" />
            <path d={pipe.svgPath} className="cp-pipe-guide" />
            {pipe.junctionPoint && (
              <g transform={`translate(${pipe.junctionPoint.x}, ${pipe.junctionPoint.y})`}>
                <circle r={isArtery ? '5' : '4'} fill="var(--ck-bg-canvas)" stroke="var(--ck-accent)" strokeWidth="1.4" />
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

interface FoldedHydroMeta {
  stageIr: AutoFlowIR;
  subsystems?: readonly SubsystemDef[];
  tier: SemanticZoomTier;
  expandedSubsystemIds: readonly string[];
}

// ── L3 Native 60fps HydroCanvas Host (0 re-renders on entity click / tick / pan!) ─
const HydroCanvasHost = memo(function HydroCanvasHost({
  layout,
  theme,
  conductor,
  reduced,
  hydroControlRef,
  foldedMetaRef,
}: {
  layout: SerpentineLayoutResult;
  theme: AutomationCockpit.CockpitTheme;
  conductor: XRayConductor;
  reduced: boolean;
  hydroControlRef: { current: HydroControlBridge };
  foldedMetaRef: { current: FoldedHydroMeta };
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<HydroCanvasEngine | null>(null);

  // Track steady-state Canvas React renders via conductor telemetry counter
  const renderCount = conductor.recordCanvasRender();

  const syncMacroHydroFrame = useCallback(
    (
      engine: HydroCanvasEngine,
      frame: AutomationCockpit.CockpitFrame | null,
      selectedEntityKey: string | null,
    ) => {
      const meta = foldedMetaRef.current;
      if (!frame || meta.tier === 'L2_MICRO') return;
      const liveFolded = foldCockpitTopology(meta.stageIr, meta.subsystems, frame, {
        tier: meta.tier,
        expandedSubsystemIds: meta.expandedSubsystemIds,
        selectedEntityKey,
      });
      engine.setFrame({
        ...frame,
        edgePayloads: {
          ...frame.edgePayloads,
          ...liveFolded.virtualEdgePayloads,
        },
      });
    },
    [foldedMetaRef],
  );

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
    syncMacroHydroFrame(engine, conductor.getActiveFrame(), conductor.getSelectedEntity());

    const unsubMacroHydro = conductor.subscribeHydro(signal => {
      syncMacroHydroFrame(engine, signal.frame, signal.selectedEntityKey);
    });

    hydroControlRef.current.setPaused = (p: boolean) => {
      hydroControlRef.current.paused = p;
      engine.setPaused(p);
    };
    hydroControlRef.current.setSpeed = (s: number) => {
      hydroControlRef.current.speed = s;
      engine.setSpeed(s);
    };

    return () => {
      unsubMacroHydro();
      engine.destroy();
      engineRef.current = null;
    };
    // Mount once per conductor instance; live updates go through imperative setters below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conductor]);

  useEffect(() => {
    const engine = engineRef.current;
    if (!engine) return;
    engine.setLayout(layout);
    syncMacroHydroFrame(engine, conductor.getActiveFrame(), conductor.getSelectedEntity());
  }, [layout, conductor, syncMacroHydroFrame]);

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

// ── Left Upper: Entity X-Ray Table (with live metric change shimmer!) ──────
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

  // Track previous rendered values per (entityKey, colId) so changing cells flash cleanly
  const prevMapRef = useRef<Map<string, string>>(new Map());
  const flashTickRef = useRef<number>(0);
  const changedKeys = new Set<string>();
  const initializedRef = useRef<boolean>(false);

  if (initializedRef.current && entities.length > 0) {
    for (const row of entities) {
      const statusKey = `${row.entityKey}:__status`;
      if (prevMapRef.current.get(statusKey) !== undefined && prevMapRef.current.get(statusKey) !== row.status) {
        changedKeys.add(statusKey);
      }
      for (const col of cols) {
        const ck = `${row.entityKey}:${col.id}`;
        const formatted = formatCellValue(row.cells[col.id]);
        const prevVal = prevMapRef.current.get(ck);
        if (prevVal !== undefined && prevVal !== formatted) {
          changedKeys.add(ck);
        }
      }
    }
    if (changedKeys.size > 0) flashTickRef.current += 1;
  }

  useEffect(() => {
    const nextMap = new Map<string, string>();
    for (const row of entities) {
      nextMap.set(`${row.entityKey}:__status`, row.status);
      for (const col of cols) {
        nextMap.set(`${row.entityKey}:${col.id}`, formatCellValue(row.cells[col.id]));
      }
    }
    prevMapRef.current = nextMap;
    if (entities.length > 0) initializedRef.current = true;
  }, [entities, cols]);

  const flashSeq = flashTickRef.current;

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
            const statusFlashed = changedKeys.has(`${row.entityKey}:__status`);
            return (
              <button
                key={row.entityKey}
                type="button"
                role="option"
                aria-selected={isSel}
                className="cp-entity-row"
                style={{ gridTemplateColumns: gridCols }}
                title={`${row.label}${row.sublabel ? ` · ${row.sublabel}` : ''}`}
                onClick={() => conductor.selectEntity(row.entityKey)}
              >
                <span className="cp-entity-cell is-primary" title={row.sublabel ? `${row.label} · ${row.sublabel}` : row.label}>
                  {row.label}
                </span>
                {cols.map(col => {
                  const formatted = formatCellValue(row.cells[col.id]);
                  const flashed = changedKeys.has(`${row.entityKey}:${col.id}`);
                  return (
                    <span
                      key={flashed ? `${col.id}-${flashSeq}` : col.id}
                      className={`cp-entity-cell cp-tabular${col.align === 'right' ? ' is-right' : ''}`}
                      data-flash={flashed ? 'true' : undefined}
                      title={formatted}
                    >
                      {formatted}
                    </span>
                  );
                })}
                <span
                  key={statusFlashed ? `st-${flashSeq}` : 'st'}
                  className="cp-status-pill"
                  data-status={row.status}
                  data-flash={statusFlashed ? 'true' : undefined}
                >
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

// ── Isolated Backend SSE Live Stream Controller (0 extra Canvas re-renders!) ──
const LiveStreamConnector = memo(function LiveStreamConnector({
  dossierId,
  activeRunId,
  hasNodes,
  streamNonce,
  conductor,
  onStreamInit,
  onStreamError,
}: {
  dossierId: string;
  activeRunId: string | null;
  hasNodes: boolean;
  streamNonce: number;
  conductor: XRayConductor;
  onStreamInit: (payload: CockpitStreamInitPayload) => void;
  onStreamError: (msg: string) => void;
}) {
  const clock = useClockState(conductor);
  const liveState = useLiveStreamState(conductor);
  const isPaused = liveState.streamStatus === 'paused';
  const shouldConnect = Boolean(dossierId && hasNodes && clock.clockMode === 'live' && !isPaused);

  useEffect(() => {
    if (!shouldConnect || !hasNodes) return;

    let fellBack = false;
    const stop = autoApi.subscribeCockpitStream(
      dossierId,
      { ...(activeRunId ? { runId: activeRunId } : {}) },
      {
        onInit: payload => {
          onStreamInit(payload);
        },
        onFrame: frame => {
          conductor.pushLiveFrame(frame);
        },
        onStatus: (status, detail) => {
          if (status === 'connecting') {
            conductor.setStreamStatus('connecting');
          } else if (status === 'live') {
            conductor.setStreamStatus('live');
          } else if (status === 'closed') {
            if (!hasNodes) conductor.setStreamStatus('idle');
          } else if (status === 'error') {
            conductor.setStreamStatus('error');
            // Never hammer snapshot fallback on 4xx (e.g. 422 empty flow) or when flow has no nodes
            const isClientErr = Boolean(detail && /^HTTP 4\d\d\b/.test(detail));
            if (hasNodes && !isClientErr && !fellBack && !conductor.getLiveFrame()) {
              fellBack = true;
              void autoApi
                .getCockpitFrame(dossierId, { ...(activeRunId ? { runId: activeRunId } : {}) })
                .then(res => {
                  onStreamInit({
                    blueprint: res.blueprint,
                    profile: res.profile,
                    ir: res.ir as AutoFlowIR,
                  });
                  conductor.pushLiveFrame(res.frame);
                  conductor.seedPopups(res.frame.streamDiagnostics);
                })
                .catch(e => {
                  onStreamError(e instanceof Error ? e.message : detail || '实时流连接失败');
                });
            }
          }
        },
      },
    );

    return () => {
      stop();
    };
  }, [shouldConnect, hasNodes, dossierId, activeRunId, streamNonce, conductor, onStreamInit, onStreamError]);

  return null;
});

// ── Stage Top Ruler: Live Stream Pulse + Entity X-Ray + Marquee Tool + Speed/Pause + Legend ──
const SPEED_PRESETS = [0.6, 1, 1.8] as const;

const StageRuler = memo(function StageRuler({
  conductor,
  hydroControlRef,
  folded,
  isVirtualPanWorld,
}: {
  conductor: XRayConductor;
  hydroControlRef: { current: HydroControlBridge };
  folded: FoldedCockpitGraph;
  isVirtualPanWorld: boolean;
}) {
  const frame = useCockpitFrame(conductor);
  const selectedKey = useSelectedEntity(conductor);
  const clock = useClockState(conductor);
  const live = useLiveStreamState(conductor);
  const tool = useInteractionTool(conductor);
  const selectedNodes = useSelectedNodes(conductor);
  const zoom = useSemanticZoom(conductor);
  const [speed, setSpeed] = useState<number>(1);
  const paused = live.streamStatus === 'paused';

  const entity = useMemo(
    () => frame?.entities.find(e => e.entityKey === selectedKey) ?? null,
    [frame, selectedKey],
  );

  const depthText = useMemo(() => {
    const subCount = folded.subsystems.length;
    const rawTotal = folded.totalRawNodes;
    if (zoom.zoomTier === 'L0_MACRO') {
      return `L0 宏观 · ${subCount} 舱/${rawTotal} 节点 · 下滚/双指张开剖开`;
    }
    if (zoom.zoomTier === 'L1_FOCUS') {
      const codes = folded.expandedSubsystemIds
        .map(id => folded.subsystems.find(s => s.id === id)?.code ?? id)
        .join('+');
      return `L1 聚焦 · 已剖开 ${codes || '焦点舱'} (${folded.visibleNodes}/${rawTotal})`;
    }
    return `L2 微观漫游 · ${rawTotal} 节点${isVirtualPanWorld ? ' · 拖拽平移' : ''}`;
  }, [zoom.zoomTier, folded, isVirtualPanWorld]);

  const togglePaused = () => {
    const nextPaused = !paused;
    hydroControlRef.current.setPaused(nextPaused);
    if (nextPaused) {
      conductor.setStreamStatus('paused');
    } else {
      if (clock.clockMode === 'replay') conductor.setClockMode('live');
      conductor.setStreamStatus('connecting');
    }
  };

  const changeSpeed = (s: number) => {
    setSpeed(s);
    hydroControlRef.current.setSpeed(s);
  };

  return (
    <div className="cp-stage-ruler">
      <span
        className="cp-live-stream-pill"
        data-status={clock.clockMode === 'replay' ? 'replay' : live.streamStatus}
        data-tick-seq={live.tickSeq}
      >
        <i aria-hidden="true" />
        {clock.clockMode === 'replay'
          ? `REPLAY · ${clock.replayIndex + 1}/${Math.max(1, clock.historyLength)}`
          : paused
            ? `PAUSED · 帧 #${live.tickSeq}`
            : `LIVE · 帧 #${Math.max(1, live.tickSeq)}`}
      </span>

      <span className="cp-depth-pill" data-zoom-tier={zoom.zoomTier} title={depthText}>
        {depthText}
      </span>

      <span className="cp-xray-banner">
        X-RAY <b>{entity ? entity.label : selectedKey || 'ALL ENTITIES'}</b>
        {entity?.sublabel ? ` · ${entity.sublabel}` : ''}
        {clock.asOf ? ` · ${shortClock(clock.asOf)}` : ''}
      </span>

      {clock.clockMode === 'replay' && clock.historyLength > 1 && (
        <div className="cp-replay-bar">
          <span>回放</span>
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

      {/* Spatial Marquee Box-Select Tool + Selected Node Counter */}
      <div className="cp-ruler-select-group">
        <button
          type="button"
          className={`cp-ruler-btn cp-marquee-toggle${tool === 'marquee' ? ' is-active' : ''}`}
          data-tool="marquee"
          aria-pressed={tool === 'marquee'}
          onClick={() => conductor.setInteractionTool(tool === 'marquee' ? 'pointer' : 'marquee')}
          title="框选画布节点带入右侧 AI 上下文（或按住 Shift 拖拽）"
        >
          ▢ 框选
        </button>
        {selectedNodes.nodeIds.length > 0 && (
          <button
            type="button"
            className="cp-ruler-sel-pill"
            onClick={() => conductor.clearNodeSelection()}
            title="点击清除已选画布节点"
          >
            已选 {selectedNodes.nodeIds.length} ×
          </button>
        )}
      </div>

      {/* Imperative Hydro Flow + SSE Pause & Speed Controls (0 extra Canvas React renders!) */}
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

// ── 60fps Imperative Marquee Box-Select Overlay (0 extra Canvas React renders!) ──
const StageMarqueeOverlay = memo(function StageMarqueeOverlay({
  stageRef,
  layout,
  folded,
  isVirtualPanWorld,
  conductor,
  onSelectionDone,
}: {
  stageRef: { current: HTMLDivElement | null };
  layout: SerpentineLayoutResult;
  folded: FoldedCockpitGraph;
  isVirtualPanWorld: boolean;
  conductor: XRayConductor;
  onSelectionDone: () => void;
}) {
  const tool = useInteractionTool(conductor);
  const rectElRef = useRef<HTMLDivElement | null>(null);
  const layoutRef = useRef<SerpentineLayoutResult>(layout);
  layoutRef.current = layout;
  const foldedRef = useRef<FoldedCockpitGraph>(folded);
  foldedRef.current = folded;
  const virtualRef = useRef<boolean>(isVirtualPanWorld);
  virtualRef.current = isVirtualPanWorld;

  useEffect(() => {
    const stageEl = stageRef.current;
    if (!stageEl) return;

    let dragging = false;
    let startX = 0;
    let startY = 0;
    let curX = 0;
    let curY = 0;

    const toLocal = (e: PointerEvent) => {
      const bounds = stageEl.getBoundingClientRect();
      return {
        x: Math.max(0, Math.min(bounds.width, e.clientX - bounds.left)),
        y: Math.max(0, Math.min(bounds.height, e.clientY - bounds.top)),
      };
    };

    const updateRect = () => {
      const el = rectElRef.current;
      if (!el) return;
      const x1 = Math.min(startX, curX);
      const y1 = Math.min(startY, curY);
      const w = Math.abs(curX - startX);
      const h = Math.abs(curY - startY);
      el.style.display = 'block';
      el.style.left = `${x1}px`;
      el.style.top = `${y1}px`;
      el.style.width = `${w}px`;
      el.style.height = `${h}px`;
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      const inMarquee = conductor.getInteractionTool() === 'marquee' || e.shiftKey;
      if (!inMarquee) {
        // Clicking bare stage background clears spatial selection (when not panning virtual world)
        const target = e.target as HTMLElement | null;
        if (
          !virtualRef.current &&
          !target?.closest('.cp-flow-node') &&
          !target?.closest('.cp-macro-card') &&
          !target?.closest('.cp-cavity-host') &&
          !target?.closest('.cp-minimap') &&
          !target?.closest('.cp-sub-enclosure-head')
        ) {
          conductor.clearNodeSelection();
        }
        return;
      }
      e.preventDefault();
      const pt = toLocal(e);
      dragging = true;
      startX = pt.x;
      startY = pt.y;
      curX = pt.x;
      curY = pt.y;
      updateRect();
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!dragging) return;
      const pt = toLocal(e);
      curX = pt.x;
      curY = pt.y;
      updateRect();
    };

    const finishDrag = () => {
      if (!dragging) return;
      dragging = false;
      if (rectElRef.current) rectElRef.current.style.display = 'none';
      const cam = virtualRef.current ? conductor.getMicroCamera() : { panX: 0, panY: 0, scale: 1 };
      const safeScale = Math.max(0.25, cam.scale || 1);
      const rx1 = (Math.min(startX, curX) - cam.panX) / safeScale;
      const ry1 = (Math.min(startY, curY) - cam.panY) / safeScale;
      const rx2 = (Math.max(startX, curX) - cam.panX) / safeScale;
      const ry2 = (Math.max(startY, curY) - cam.panY) / safeScale;
      if (Math.abs(curX - startX) < 6 && Math.abs(curY - startY) < 6) {
        if (conductor.getInteractionTool() === 'marquee') {
          conductor.setInteractionTool('pointer');
        }
        return;
      }
      const hits: string[] = [];
      for (const box of layoutRef.current.nodeList) {
        if (box.x < rx2 && box.x + box.w > rx1 && box.y < ry2 && box.y + box.h > ry1) {
          if (box.isMacroCluster) {
            const subId = box.subsystemId || box.nodeId.replace(/^macro:/, '');
            const cluster = foldedRef.current.macroClusters[subId];
            if (cluster) hits.push(...cluster.childNodeIds);
          } else {
            hits.push(box.nodeId);
          }
        }
      }
      conductor.selectNodeRegion(hits);
      conductor.setInteractionTool('pointer');
      if (hits.length > 0) onSelectionDone();
    };

    stageEl.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', finishDrag);
    window.addEventListener('pointercancel', finishDrag);

    return () => {
      stageEl.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', finishDrag);
      window.removeEventListener('pointercancel', finishDrag);
    };
  }, [stageRef, conductor, onSelectionDone]);

  return (
    <>
      {tool === 'marquee' && (
        <div className="cp-marquee-cursor-hint" aria-live="polite">
          拖拽框选画布节点带入右侧 AI 上下文（Esc 退出）
        </div>
      )}
      <div
        ref={rectElRef}
        className="cp-marquee-rect"
        style={{ display: 'none' }}
        aria-hidden="true"
      />
    </>
  );
});

// ── Isolated Right Slide-Over AI Drawer (subscribes to selectedNodes without re-rendering stage!) ──
const CockpitAiDrawer = memo(function CockpitAiDrawer({
  conductor,
  stageIr,
  stepOrderByNodeId,
  onCallDockProps,
  onClose,
}: {
  conductor: XRayConductor;
  stageIr: AutoFlowIR;
  stepOrderByNodeId: Map<string, number>;
  onCallDockProps: OnCallDockProps;
  onClose: () => void;
}) {
  const selected = useSelectedNodes(conductor);
  const focusedEntityKey = useSelectedEntity(conductor);

  const selectedNodeChips: SelectedNodeChip[] = useMemo(() => {
    const nodeById = new Map(stageIr.nodes.map(n => [n.id, n]));
    const tapById = new Map((stageIr.taps ?? []).map(t => [t.id, t]));
    return selected.nodeIds.map(nid => {
      if (nid.startsWith('tap:')) {
        const tid = nid.slice(4);
        const tap = tapById.get(tid);
        return {
          nodeId: nid,
          indexNo: 'TAP',
          title: resolveFriendlyTapTitle(tid, tap?.at),
          kind: 'side_tap',
        };
      }
      const spec = nodeById.get(nid);
      const stepNo = stepOrderByNodeId.get(nid);
      return {
        nodeId: nid,
        indexNo: stepNo ? String(stepNo).padStart(2, '0') : '••',
        title: spec?.title ?? nid,
        kind: spec?.kind ?? 'node',
      };
    });
  }, [selected.nodeIds, stageIr.nodes, stageIr.taps, stepOrderByNodeId]);

  const handleRemoveNode = useCallback(
    (nodeId: string) => {
      conductor.selectSingleNode(nodeId, true);
    },
    [conductor],
  );

  const handleClear = useCallback(() => {
    conductor.clearNodeSelection();
  }, [conductor]);

  return (
    <div className="cp-ai-drawer" role="complementary" aria-label="AI 诊断与编排抽屉">
      <div className="cp-ai-drawer-bar">
        <span>AI INSPECTOR · AUTO DSH</span>
        <button type="button" className="cp-btn" onClick={onClose}>
          收起 ✕
        </button>
      </div>
      <div className="cp-ai-drawer-body">
        <OnCallDock
          {...onCallDockProps}
          selectedNodes={selectedNodeChips}
          selectionOrigin={selected.origin}
          focusedEntityKey={focusedEntityKey}
          onClearSelection={handleClear}
          onRemoveSelectedNode={handleRemoveNode}
        />
      </div>
    </div>
  );
});

// ── Topbar Semantic Zoom & Clock Controls (isolated subscribers) ──────────
const ZoomTierControls = memo(function ZoomTierControls({
  conductor,
  disabled,
  onPickFallbackSubsystem,
}: {
  conductor: XRayConductor;
  disabled?: boolean;
  onPickFallbackSubsystem: () => string | null;
}) {
  const zoom = useSemanticZoom(conductor);
  return (
    <div className="cp-seg" role="group" aria-label="分层语义缩放层级">
      {ZOOM_TIER_BUTTONS.map(item => (
        <button
          key={item.tier}
          type="button"
          data-zoom-btn={item.tier}
          aria-pressed={zoom.zoomTier === item.tier}
          disabled={disabled}
          title={item.title}
          onClick={() => {
            if (item.tier === 'L1_FOCUS') {
              conductor.setZoomTier('L1_FOCUS', onPickFallbackSubsystem());
            } else if (item.tier === 'L0_MACRO') {
              conductor.collapseAllToMacro();
            } else {
              conductor.setZoomTier('L2_MICRO');
            }
          }}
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
  totalRawNodes,
  conductor,
}: {
  blueprint: AutomationCockpit.CockpitBlueprint;
  layout: SerpentineLayoutResult;
  totalRawNodes: number;
  conductor: XRayConductor;
}) {
  const lod = useLod(conductor);
  const zoom = useSemanticZoom(conductor);
  const selectedKey = useSelectedEntity(conductor);
  const clock = useClockState(conductor);

  return (
    <footer className="cp-statusbar">
      <span>THEME · {blueprint.theme.archetype.toUpperCase()}</span>
      <span>ZOOM · {zoom.zoomTier}</span>
      <span>LOD · {lod.toUpperCase()}</span>
      <span>
        SHAPE · {layout.shape.toUpperCase()} ({layout.nodeList.length}/{totalRawNodes} NODES)
      </span>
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
  cockpitRefreshSeq = 0,
  reduced,
  busyTemplate,
  busyLiveRun,
  busyEvalRun = false,
  busyCreate = false,
  onCreateNewFlow,
  onEnsureTemplate,
  onLiveRun,
  onRunModelEval,
  onOpenLegacyAnatomy,
  onCallDockProps,
  initialOpenAi = false,
}: CockpitStageProps) {
  const conductor = useCreateXRayConductor({
    lod: flow.ir.nodes.length >= 20 ? 'overview' : 'xray',
  });
  const semanticZoom = useSemanticZoom(conductor);
  const [blueprint, setBlueprint] = useState<AutomationCockpit.CockpitBlueprint | null>(null);
  const [stageIr, setStageIr] = useState<AutoFlowIR>(flow.ir);
  const [loading, setLoading] = useState<boolean>(flow.ir.nodes.length > 0);
  const [busyCompile, setBusyCompile] = useState<boolean>(false);
  const [busyPatch, setBusyPatch] = useState<boolean>(false);
  const [error, setError] = useState<string>('');
  const [aiOpen, setAiOpen] = useState<boolean>(initialOpenAi || flow.ir.nodes.length === 0);
  const [streamNonce, setStreamNonce] = useState<number>(0);
  const isEmptyDraft = flow.ir.nodes.length === 0;
  const hasNodes =
    flow.dossierId === dossierId &&
    flow.ir.nodes.length > 0 &&
    stageIr.nodes.length > 0;
  const isEvalArena =
    flow.slug === 'model-eval-arena' ||
    stageIr.nodes.some(n => n.kind === 'source_table' && n.config?.dataset === 'eval_arena_cases');

  // Measure the 2D Serpentine viewport with ResizeObserver
  const stageViewportRef = useRef<HTMLDivElement | null>(null);
  const panLayerRef = useRef<HTMLDivElement | null>(null);
  const hoveredSubRef = useRef<string | null>(null);
  const prevTierRef = useRef<SemanticZoomTier | null>(null);
  const prevLayoutRef = useRef<SerpentineLayoutResult | undefined>(undefined);
  const [viewport, setViewport] = useState<{ width: number; height: number }>({
    width: 1080,
    height: 520,
  });

  // Esc cancels marquee tool or clears spatial node selection
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (conductor.getInteractionTool() === 'marquee') {
        conductor.setInteractionTool('pointer');
      } else if (conductor.getSelectedNodes().nodeIds.length > 0) {
        conductor.clearNodeSelection();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [conductor]);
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
  }, [blueprint !== null, hasNodes]);

  // Configure smart default zoom tier once per dossier/node-count (mega >=20 -> L0_MACRO, <=19 -> L2_MICRO)
  useEffect(() => {
    if (!hasNodes || stageIr.nodes.length === 0) return;
    const digest = `${dossierId}:${stageIr.nodes.length}`;
    const fallbackSub = blueprint?.subsystems?.[0]?.id ?? null;
    conductor.configureDefaultZoomForFlow(stageIr.nodes.length, fallbackSub, digest);
  }, [conductor, dossierId, hasNodes, stageIr.nodes.length, blueprint?.subsystems]);

  // Handle SSE `event: init` without causing redundant re-renders when unchanged
  const handleStreamInit = useCallback((payload: CockpitStreamInitPayload) => {
    setError('');
    setLoading(false);
    setBlueprint(prev => {
      if (
        prev &&
        prev.blueprintId === payload.blueprint.blueprintId &&
        prev.theme.archetype === payload.blueprint.theme.archetype &&
        prev.theme.density === payload.blueprint.theme.density
      ) {
        return prev;
      }
      return payload.blueprint;
    });
    setStageIr(prev => {
      if (
        prev.nodes.length === payload.ir.nodes.length &&
        prev.edges.length === payload.ir.edges.length &&
        (prev.taps?.length ?? 0) === (payload.ir.taps?.length ?? 0) &&
        prev.nodes.every((n, i) => n.id === payload.ir.nodes[i]?.id)
      ) {
        return prev;
      }
      return payload.ir;
    });
  }, []);

  const handleStreamError = useCallback((msg: string) => {
    setError(msg);
    setLoading(false);
  }, []);

  // Keep stageIr synced when parent flow updates (e.g. 0 nodes -> 12 nodes via AI chat)
  useEffect(() => {
    setStageIr(flow.ir);
    if (flow.ir.nodes.length === 0) {
      setBlueprint(null);
      setLoading(false);
      setAiOpen(true);
    }
  }, [flow.ir]);

  // Reset layout & stream state cleanly ONLY when switching dossier (never on same-dossier AI turns!)
  useEffect(() => {
    prevLayoutRef.current = undefined;
    prevTierRef.current = null;
    prevVirtualRef.current = false;
    hoveredSubRef.current = null;
    setBlueprint(null);
    setStageIr(flow.ir);
    setLoading(flow.ir.nodes.length > 0);
    setError('');
    conductor.clear();
    if (hydroControlRef.current.paused) {
      hydroControlRef.current.setPaused(false);
    }
    if (flow.ir.nodes.length === 0) {
      setAiOpen(true);
      conductor.setStreamStatus('idle');
    } else {
      conductor.setStreamStatus('connecting');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dossierId, conductor]);

  // Fetch compiled cockpit snapshot on manual run / recompile / AI auto-assemble
  const loadCockpitFrame = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!dossierId || flow.ir.nodes.length === 0) return;
      if (!opts?.silent) setLoading(true);
      setError('');
      try {
        const res = await autoApi.getCockpitFrame(dossierId, {
          ...(activeRunId ? { runId: activeRunId } : {}),
        });
        setBlueprint(res.blueprint);
        setStageIr(res.ir as AutoFlowIR);
        conductor.pushLiveFrame(res.frame);
      } catch (e) {
        setError(e instanceof Error ? e.message : '加载驾驶舱帧失败');
      } finally {
        if (!opts?.silent) setLoading(false);
      }
    },
    [dossierId, flow.ir.nodes.length, activeRunId, conductor],
  );

  // Hot-reload compiled blueprint, frame, layout (mental-map preserved), and SSE stream after AI proposal applies!
  useEffect(() => {
    if (cockpitRefreshSeq <= 0 || !dossierId || flow.ir.nodes.length === 0) return;
    setStageIr(flow.ir);
    void loadCockpitFrame({ silent: Boolean(blueprint) }).then(() => {
      conductor.setStreamStatus('connecting');
      setStreamNonce(n => n + 1);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cockpitRefreshSeq]);

  // Recompile blueprint on demand & reconnect SSE with fresh blueprint
  const handleRecompile = useCallback(async () => {
    if (!dossierId || busyCompile || flow.ir.nodes.length === 0) return;
    setBusyCompile(true);
    setError('');
    try {
      const compiled = await autoApi.compileCockpit(dossierId, { forceRecompile: true });
      setBlueprint(compiled.blueprint);
      await loadCockpitFrame({ silent: true });
      setStreamNonce(n => n + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : '重新编译蓝图失败');
    } finally {
      setBusyCompile(false);
    }
  }, [dossierId, busyCompile, flow.ir.nodes.length, loadCockpitFrame]);

  // Real live run followed by fresh cockpit frame push
  const handleRunAndRefresh = useCallback(async () => {
    await onLiveRun();
    if (flow.ir.nodes.length > 0) {
      await loadCockpitFrame({ silent: true });
    }
  }, [onLiveRun, flow.ir.nodes.length, loadCockpitFrame]);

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

  // Pure-Frontend Hierarchical Topology Folding (zero React re-renders on live SSE ticks!)
  const folded = useMemo(
    () =>
      foldCockpitTopology(stageIr, blueprint?.subsystems, null, {
        tier: semanticZoom.zoomTier,
        expandedSubsystemIds: semanticZoom.expandedSubsystemIds,
      }),
    [stageIr, blueprint?.subsystems, semanticZoom.zoomTier, semanticZoom.expandedSubsystemIds],
  );

  const foldedMetaRef = useRef<FoldedHydroMeta>({
    stageIr,
    subsystems: blueprint?.subsystems,
    tier: semanticZoom.zoomTier,
    expandedSubsystemIds: semanticZoom.expandedSubsystemIds,
  });
  foldedMetaRef.current = {
    stageIr,
    subsystems: blueprint?.subsystems,
    tier: semanticZoom.zoomTier,
    expandedSubsystemIds: semanticZoom.expandedSubsystemIds,
  };

  // Pick the most salient subsystem (highest live critCount -> warnCount -> first subsystem) for Focus fallback
  const pickFallbackSubsystemId = useCallback((): string | null => {
    const subs = folded.subsystems;
    if (subs.length === 0) return null;
    const liveFrame = conductor.getActiveFrame();
    if (!liveFrame) return subs[0].id;
    let bestId = subs[0].id;
    let bestScore = -1;
    for (const sub of subs) {
      let score = 0;
      for (const nid of sub.nodeIds) {
        const h = liveFrame.nodeFrames[nid]?.health;
        if (h === 'critical') score += 100;
        else if (h === 'warning') score += 10;
      }
      if (score > bestScore) {
        bestScore = score;
        bestId = sub.id;
      }
    }
    return bestId;
  }, [folded.subsystems, conductor]);

  // Compute 2D serpentine pipe layout with mental-map preservation inside each zoom tier
  const layout = useMemo(() => {
    const aspectRatio = blueprint?.centerpiece.aspectRatio ?? 'square';
    const density = blueprint?.theme.density ?? 'balanced';
    const prev =
      prevTierRef.current === semanticZoom.zoomTier ? prevLayoutRef.current : undefined;
    prevTierRef.current = semanticZoom.zoomTier;
    const next = computeSerpentineLayout(
      folded.virtualIr,
      viewport,
      {
        aspectRatio,
        density,
        nodeToSubsystem: folded.nodeToSubsystem,
      },
      prev,
    );
    prevLayoutRef.current = next;
    return next;
  }, [
    folded,
    viewport,
    blueprint?.centerpiece.aspectRatio,
    blueprint?.theme.density,
    semanticZoom.zoomTier,
  ]);

  const enclosures = useMemo(
    () => computeSubsystemEnclosures(layout, folded),
    [layout, folded],
  );

  const isVirtualPanWorld =
    semanticZoom.zoomTier === 'L2_MICRO' &&
    (layout.viewport.width > viewport.width + 8 ||
      layout.viewport.height > viewport.height + 8);
  const isVirtualPanWorldRef = useRef<boolean>(isVirtualPanWorld);
  isVirtualPanWorldRef.current = isVirtualPanWorld;

  const centerMicroCamera = useCallback(() => {
    if (!isVirtualPanWorld) {
      conductor.resetMicroCamera(0, 0, 1);
      return;
    }
    const focusEnc = enclosures.find(e =>
      semanticZoom.expandedSubsystemIds.includes(e.subsystemId),
    );
    const targetCx = focusEnc
      ? focusEnc.x + focusEnc.w * 0.5
      : layout.cavity.x + layout.cavity.w * 0.5;
    const targetCy = focusEnc
      ? focusEnc.y + focusEnc.h * 0.5
      : layout.cavity.y + layout.cavity.h * 0.5;
    conductor.resetMicroCamera(
      viewport.width * 0.5 - targetCx,
      viewport.height * 0.5 - targetCy,
      1,
    );
  }, [
    isVirtualPanWorld,
    conductor,
    enclosures,
    semanticZoom.expandedSubsystemIds,
    layout.cavity,
    viewport.width,
    viewport.height,
  ]);

  // Keep L2 virtual camera bounds synced & auto-center on entering virtual pan mode
  const prevVirtualRef = useRef<boolean>(false);
  useEffect(() => {
    if (!isVirtualPanWorld) {
      conductor.setMicroCameraBounds(null);
      conductor.resetMicroCamera(0, 0, 1);
      if (panLayerRef.current) {
        panLayerRef.current.style.transform = 'translate3d(0px, 0px, 0)';
      }
      prevVirtualRef.current = false;
      return;
    }
    conductor.setMicroCameraBounds({
      minPanX: Math.min(0, viewport.width - layout.viewport.width),
      maxPanX: 0,
      minPanY: Math.min(0, viewport.height - layout.viewport.height),
      maxPanY: 0,
    });
    if (!prevVirtualRef.current) {
      prevVirtualRef.current = true;
      centerMicroCamera();
    }
  }, [
    isVirtualPanWorld,
    conductor,
    viewport.width,
    viewport.height,
    layout.viewport.width,
    layout.viewport.height,
    centerMicroCamera,
  ]);

  // 60fps Imperative CSS GPU Transform sync for L2 pan world (0 React re-renders during drag!)
  useEffect(() => {
    const applyTransform = (cam: MicroCameraState) => {
      const el = panLayerRef.current;
      if (!el) return;
      if (!isVirtualPanWorldRef.current) {
        el.style.transform = 'translate3d(0px, 0px, 0)';
        return;
      }
      el.style.transform = `translate3d(${Math.round(cam.panX)}px, ${Math.round(cam.panY)}px, 0) scale(${cam.scale})`;
    };
    applyTransform(conductor.getMicroCamera());
    return conductor.subscribeMicroCamera(applyTransform);
  }, [conductor, hasNodes]);

  // Silky Mouse Wheel + Mac Trackpad Pinch + Safari Gesture -> 3-Tier Semantic Zoom
  useEffect(() => {
    const el = stageViewportRef.current;
    if (!el || !hasNodes) return;

    const resolveHoveredSubsystem = (clientX?: number, clientY?: number, target?: EventTarget | null) => {
      const targetEl = target as HTMLElement | null;
      const direct = targetEl?.closest?.('[data-subsystem-id]') as HTMLElement | null;
      if (direct) return direct.getAttribute('data-subsystem-id');
      if (hoveredSubRef.current) return hoveredSubRef.current;
      if (
        typeof clientX === 'number' &&
        typeof clientY === 'number' &&
        (clientX !== 0 || clientY !== 0) &&
        typeof document.elementsFromPoint === 'function'
      ) {
        const stack = document.elementsFromPoint(clientX, clientY);
        for (const node of stack) {
          const hit = (node as HTMLElement).closest?.('[data-subsystem-id]') as HTMLElement | null;
          if (hit) return hit.getAttribute('data-subsystem-id');
        }
      }
      return null;
    };

    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaY) < 1 && !e.ctrlKey) return;
      e.preventDefault();
      const hoveredSubsystemId = resolveHoveredSubsystem(e.clientX, e.clientY, e.target);
      conductor.applySemanticWheelGesture({
        deltaY: e.deltaY,
        ctrlKey: e.ctrlKey,
        hoveredSubsystemId,
        fallbackSubsystemId: pickFallbackSubsystemId(),
      });
    };

    let safariTriggered = false;
    const onGestureStart = (e: Event) => {
      e.preventDefault();
      safariTriggered = false;
    };
    const onGestureChange = (e: Event) => {
      e.preventDefault();
      const scale = (e as Event & { scale?: number }).scale ?? 1;
      if (safariTriggered) return;
      if (scale > 1.08) {
        safariTriggered = true;
        conductor.applySemanticWheelGesture({
          deltaY: -45,
          ctrlKey: true,
          hoveredSubsystemId: hoveredSubRef.current,
          fallbackSubsystemId: pickFallbackSubsystemId(),
        });
      } else if (scale < 0.92) {
        safariTriggered = true;
        conductor.applySemanticWheelGesture({
          deltaY: 45,
          ctrlKey: true,
          hoveredSubsystemId: hoveredSubRef.current,
          fallbackSubsystemId: pickFallbackSubsystemId(),
        });
      }
    };

    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('gesturestart', onGestureStart, { passive: false });
    el.addEventListener('gesturechange', onGestureChange, { passive: false });
    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('gesturestart', onGestureStart);
      el.removeEventListener('gesturechange', onGestureChange);
    };
  }, [conductor, hasNodes, pickFallbackSubsystemId]);

  // 60fps Zero-Render Pointer Drag-Pan in L2_MICRO Virtual World
  useEffect(() => {
    const el = stageViewportRef.current;
    if (!el || !hasNodes) return;

    let panning = false;
    let moved = false;
    let lastX = 0;
    let lastY = 0;

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0 || !isVirtualPanWorldRef.current) return;
      if (conductor.getInteractionTool() !== 'pointer' || e.shiftKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target?.closest('button, input, a, .cp-minimap, .cp-flow-node, .cp-macro-card, .cp-cavity-host')
      ) {
        return;
      }
      e.preventDefault();
      panning = true;
      moved = false;
      lastX = e.clientX;
      lastY = e.clientY;
      el.setAttribute('data-panning', 'true');
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!panning) return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) moved = true;
      lastX = e.clientX;
      lastY = e.clientY;
      conductor.panMicroCameraBy(dx, dy);
    };

    const endPan = () => {
      if (!panning) return;
      panning = false;
      el.removeAttribute('data-panning');
      if (!moved) {
        conductor.clearNodeSelection();
      }
    };

    el.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', endPan);
    window.addEventListener('pointercancel', endPan);
    return () => {
      el.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', endPan);
      window.removeEventListener('pointercancel', endPan);
    };
  }, [conductor, hasNodes]);

  const nodeSpecById = useMemo(() => {
    const map = new Map<string, AutoFlowIR['nodes'][number]>();
    for (const n of stageIr.nodes) map.set(n.id, n);
    return map;
  }, [stageIr.nodes]);

  const childTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const n of stageIr.nodes) map.set(n.id, n.title || n.id);
    return map;
  }, [stageIr.nodes]);

  const tapById = useMemo(() => {
    const map = new Map<string, AutoFlowIR['taps'][number]>();
    for (const t of stageIr.taps ?? []) map.set(t.id, t);
    return map;
  }, [stageIr.taps]);

  const stepOrderByNodeId = useMemo(() => {
    const map = new Map<string, number>();
    stageIr.nodes.forEach((n, idx) => {
      map.set(n.id, idx + 1);
    });
    const backbone = layout.nodeList.filter(n => !n.isSideTap && !n.isMacroCluster);
    const sorted = [...backbone].sort((a, b) => {
      if (typeof a.stepOrder === 'number' && typeof b.stepOrder === 'number') {
        return a.stepOrder - b.stepOrder;
      }
      if (a.rank !== b.rank) return a.rank - b.rank;
      return a.subTrack - b.subTrack;
    });
    sorted.forEach((box, idx) => {
      if (semanticZoom.zoomTier === 'L2_MICRO') {
        map.set(box.nodeId, typeof box.stepOrder === 'number' ? box.stepOrder : idx + 1);
      }
    });
    return map;
  }, [stageIr.nodes, layout, semanticZoom.zoomTier]);

  const handleHoverSubsystem = useCallback((subId: string | null) => {
    hoveredSubRef.current = subId;
  }, []);

  const handleExpandSubsystem = useCallback(
    (subId: string) => {
      conductor.expandSubsystem(subId);
    },
    [conductor],
  );

  const handleSelectSubsystemNodes = useCallback(
    (childNodeIds: readonly string[]) => {
      conductor.selectNodeRegion(childNodeIds);
      if (childNodeIds.length > 0) setAiOpen(true);
    },
    [conductor],
  );

  const archetype: CockpitThemeArchetype = blueprint?.theme.archetype ?? 'rhine';
  const density = blueprint?.theme.density ?? 'balanced';
  const paletteVars = useMemo(
    () => paletteToCssVars(archetype, blueprint?.theme.resolvedPalette),
    [archetype, blueprint?.theme.resolvedPalette],
  );

  const activeSlug = flow.slug ?? '';

  return (
    <XRayConductorProvider conductor={conductor}>
      {/* Isolated real-time backend SSE stream manager (0 extra Canvas renders!) */}
      <LiveStreamConnector
        dossierId={dossierId}
        activeRunId={activeRunId}
        hasNodes={hasNodes}
        streamNonce={streamNonce}
        conductor={conductor}
        onStreamInit={handleStreamInit}
        onStreamError={handleStreamError}
      />
      <div
        className="ck-root cp-shell"
        data-cockpit-theme={archetype}
        data-density={density}
        data-zoom-tier={semanticZoom.zoomTier}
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
                {blueprint?.subtitle ||
                  (isEmptyDraft
                    ? 'NL FACTORY · READY'
                    : `${stageIr.nodes.length} NODES · AUTO COCKPIT`)}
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

          {/* Quick 1-click new empty NL dossier + real-template switcher */}
          {onCreateNewFlow && (
            <button
              type="button"
              className="cp-btn is-primary"
              disabled={busyCreate}
              onClick={() => void onCreateNewFlow()}
              title="新建 0 节点空白自动化操控台，用自然语言向 DeepSeek V4.1 Flash 描述即可编译生成"
            >
              {busyCreate ? '新建中…' : '＋ 新建'}
            </button>
          )}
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

          {/* 3-Tier Hierarchical Semantic Zoom (Macro / Focus / Micro) */}
          <ZoomTierControls
            conductor={conductor}
            disabled={!hasNodes}
            onPickFallbackSubsystem={pickFallbackSubsystemId}
          />

          <div className="cp-top-spacer" />

          {/* Clock + Run / Eval / Recompile / AI Drawer / Anatomy link */}
          <div className="cp-actions">
            <ClockControls conductor={conductor} />
            {isEvalArena && onRunModelEval ? (
              <button
                type="button"
                className="cp-btn is-eval"
                disabled={busyEvalRun}
                onClick={() => void onRunModelEval()}
                title="对本地 Magpie DeepSeek V4.1 Flash 执行真实 3 槽串行模型评测并刷新绿/红通过率"
              >
                {busyEvalRun ? '评测中…' : '▶ 实跑评测'}
              </button>
            ) : flow.activeVersion ? (
              <button
                type="button"
                className="cp-btn is-primary"
                disabled={busyLiveRun}
                onClick={() => void handleRunAndRefresh()}
              >
                {busyLiveRun ? '运行中…' : '立即运行'}
              </button>
            ) : null}
            <button
              type="button"
              className="cp-btn"
              disabled={busyCompile || isEmptyDraft}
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

        {/* Zero-Flicker rAF Live Marquee Ticker Ribbon */}
        <MarqueeTicker conductor={conductor} reduced={reduced} />

        {/* Main Cockpit Body */}
        <div className="cp-body">
          {/* Left Column: Entity X-Ray Table + Animated Streaming Charts Feed */}
          <aside className="cp-left">
            {blueprint ? (
              <LeftEntityTable blueprint={blueprint} conductor={conductor} />
            ) : isEmptyDraft ? (
              <section className="cp-left-section" aria-label="等待自然语言编排">
                <header className="cp-panel-head">
                  <strong>
                    <span>▪</span>ENTITY X-RAY
                  </strong>
                  <small className="cp-tabular">READY</small>
                </header>
                <div className="cp-dock-empty cp-empty-draft-note">
                  <span>等待自然语言编排 · 实体与指标将在装配后实时点亮</span>
                </div>
              </section>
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
              stepOrderByNodeId={stepOrderByNodeId}
              onFocusNode={nid => {
                conductor.selectSingleNode(nid, false);
              }}
            />
          </aside>

          {/* Right Main Stage + Bottom 4-Slot Dock (or NL Cockpit Factory Waiting Deck when 0 nodes) */}
          <div className="cp-main" data-empty={!hasNodes ? 'true' : undefined}>
            {!hasNodes ? (
              <section
                className="cp-nl-waiting-deck ck-floor-texture"
                data-drawer-open={aiOpen ? 'true' : undefined}
                aria-label="自然语言操控台制造工场"
              >
                <div className="cp-nl-waiting-inner">
                  <span className="cp-nl-kicker">REINLAB AUTO · NATURAL-LANGUAGE COCKPIT FACTORY</span>
                  <h1 className="cp-nl-heading">自然语言操控台制造工场 · DeepSeek V4.1 Flash</h1>
                  <p className="cp-nl-sub">
                    在右侧 AI 助理中用自然语言描述你想监控的数据源、分析算子、冷存旁路与告警红线（支持百度热搜 / B站热门 / HN / arXiv / OpenSky 真实公网流，或任意自定义私有业务表），系统将实时编译可执行 DAG、自动匹配视觉主题并启动 60fps 实时操控台。
                  </p>
                  <div className="cp-nl-starter-grid">
                    {NL_STARTER_CARDS.map((card, idx) => (
                      <button
                        key={card.title}
                        type="button"
                        className="cp-nl-starter-card"
                        disabled={onCallDockProps.chatBusy}
                        onClick={() => {
                          setAiOpen(true);
                          void onCallDockProps.onSend(card.prompt);
                        }}
                      >
                        <span className="cp-nl-starter-badge">
                          0{idx + 1} · {card.badge}
                        </span>
                        <strong>{card.title}</strong>
                        <small>{card.desc}</small>
                        <em className="cp-nl-starter-cta">一键发给 DeepSeek V4.1 Flash 编排 →</em>
                      </button>
                    ))}
                  </div>
                </div>
              </section>
            ) : (
              <>
                <section className="cp-floor ck-floor-texture" aria-label="2D Serpentine Operations Stage">
                  <StageRuler
                    conductor={conductor}
                    hydroControlRef={hydroControlRef}
                    folded={folded}
                    isVirtualPanWorld={isVirtualPanWorld}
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

                  <div
                    ref={stageViewportRef}
                    className={`cp-stage-viewport${isVirtualPanWorld ? ' is-pannable' : ''}`}
                    data-zoom-tier={semanticZoom.zoomTier}
                    data-virtual-pan={isVirtualPanWorld ? 'true' : undefined}
                  >
                    <div
                      ref={panLayerRef}
                      className={`cp-micro-world${isVirtualPanWorld ? ' is-virtual' : ''}`}
                      style={
                        isVirtualPanWorld
                          ? {
                              width: `${layout.viewport.width}px`,
                              height: `${layout.viewport.height}px`,
                            }
                          : { width: '100%', height: '100%' }
                      }
                    >
                      {/* L1 Static SVG Pipe Casing (memoized) */}
                      <StaticPipeLayer layout={layout} />

                      {/* Subsystem Architectural Enclosure Brackets (L1 Focus & L2 Micro zone bands) */}
                      {enclosures.map((enc, encIdx) => (
                        <div
                          key={`${enc.subsystemId}:${encIdx}`}
                          className={`cp-sub-enclosure${
                            semanticZoom.zoomTier === 'L1_FOCUS'
                              ? ' is-focused ck-fission-in'
                              : ' is-micro'
                          }`}
                          data-enclosure-id={enc.subsystemId}
                          data-subsystem-id={enc.subsystemId}
                          style={{
                            left: `${enc.x}px`,
                            top: `${enc.y}px`,
                            width: `${enc.w}px`,
                            height: `${enc.h}px`,
                          }}
                        >
                          <div className="cp-sub-enclosure-head">
                            <span className="cp-sub-enclosure-code">{enc.code}</span>
                            <strong title={enc.title}>{enc.title}</strong>
                            <small className="cp-tabular">
                              {semanticZoom.zoomTier === 'L1_FOCUS' ? '已剖开 ' : ''}
                              {enc.childCount} 节点
                              {enc.tapCount > 0 ? `+${enc.tapCount}T` : ''}
                            </small>
                            {semanticZoom.zoomTier === 'L1_FOCUS' && (
                              <button
                                type="button"
                                className="cp-sub-enclosure-close"
                                onClick={e => {
                                  e.stopPropagation();
                                  conductor.collapseSubsystem(enc.subsystemId);
                                }}
                                title="收拢回宏观子系统舱"
                              >
                                收拢 ×
                              </button>
                            )}
                          </div>
                        </div>
                      ))}

                      {/* L3 Native 60fps Canvas 2D Hydro-Flow Kernel (0 React re-renders) */}
                      {blueprint && (
                        <HydroCanvasHost
                          layout={layout}
                          theme={blueprint.theme}
                          conductor={conductor}
                          reduced={reduced}
                          hydroControlRef={hydroControlRef}
                          foldedMetaRef={foldedMetaRef}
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

                      {/* Positioned Macro Super-Node Chassis OR 3-Level Semantic Zoom FlowNodeCards */}
                      {layout.nodeList.map((box, idx) => {
                        if (box.isMacroCluster) {
                          const subId = box.subsystemId || box.nodeId.replace(/^macro:/, '');
                          const cluster = folded.macroClusters[subId];
                          if (!cluster) return null;
                          return (
                            <MacroClusterCard
                              key={box.nodeId}
                              cluster={cluster}
                              childTitleById={childTitleById}
                              x={box.x}
                              y={box.y}
                              width={box.w}
                              height={box.h}
                              conductor={conductor}
                              onHoverSubsystem={handleHoverSubsystem}
                              onExpandSubsystem={handleExpandSubsystem}
                              onSelectSubsystemNodes={handleSelectSubsystemNodes}
                            />
                          );
                        }

                        const spec = nodeSpecById.get(box.nodeId);
                        const tap = box.tapId ? tapById.get(box.tapId) : undefined;
                        const binding = blueprint?.nodeBindings[box.nodeId];
                        const stepNo = stepOrderByNodeId.get(box.nodeId) ?? idx + 1;
                        const label = box.isSideTap
                          ? resolveFriendlyTapTitle(box.tapId, tap?.at ?? box.tapAt)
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
                            tapLabel={box.isSideTap ? resolveFriendlyTapSub(tap?.ttlDays) : undefined}
                            x={box.x}
                            y={box.y}
                            width={box.w}
                            height={box.h}
                            conductor={conductor}
                            onClick={(nid, shiftKey) => {
                              conductor.selectSingleNode(nid, shiftKey);
                              if (conductor.getSelectedNodes().nodeIds.length > 0) {
                                setAiOpen(true);
                              }
                            }}
                          />
                        );
                      })}
                    </div>

                    {/* Pure-SVG Architectural Mini-Map HUD (L2_MICRO large virtual world only) */}
                    {isVirtualPanWorld && blueprint && (
                      <MicroMiniMap
                        layout={layout}
                        enclosures={enclosures}
                        viewportWidth={viewport.width}
                        viewportHeight={viewport.height}
                        conductor={conductor}
                        onResetCamera={centerMicroCamera}
                        onCollapseToMacro={() => conductor.collapseAllToMacro()}
                      />
                    )}

                    {/* 60fps Imperative Marquee Box-Select Overlay */}
                    <StageMarqueeOverlay
                      stageRef={stageViewportRef}
                      layout={layout}
                      folded={folded}
                      isVirtualPanWorld={isVirtualPanWorld}
                      conductor={conductor}
                      onSelectionDone={() => setAiOpen(true)}
                    />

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
              </>
            )}
          </div>

          {/* Right Slide-over AI Inspector (Real AUTO DSH OnCallDock + Spatial Context Chips) */}
          {aiOpen && (
            <CockpitAiDrawer
              conductor={conductor}
              stageIr={stageIr}
              stepOrderByNodeId={stepOrderByNodeId}
              onCallDockProps={onCallDockProps}
              onClose={() => setAiOpen(false)}
            />
          )}
        </div>

        {/* Bottom Status Bar */}
        {blueprint ? (
          <CockpitStatusBar
            blueprint={blueprint}
            layout={layout}
            totalRawNodes={folded.totalRawNodes}
            conductor={conductor}
          />
        ) : isEmptyDraft ? (
          <footer className="cp-statusbar">
            <span>MODE · NL FACTORY</span>
            <span>NODES · 0</span>
            <b>REINLAB AUTO · NL FACTORY READY</b>
          </footer>
        ) : (
          <footer className="cp-statusbar">
            <span>REINLAB AUTO · COCKPIT LOADING</span>
          </footer>
        )}
      </div>
    </XRayConductorProvider>
  );
}
