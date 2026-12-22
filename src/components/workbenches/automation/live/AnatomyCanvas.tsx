import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  EdgeLabelRenderer,
  ReactFlow,
  ReactFlowProvider,
  getBezierPath,
  useReactFlow,
  type Edge,
  type EdgeProps,
  type Node,
  type Viewport,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {
  LANE_META,
  type AutoCanvasOverlay,
  type AutoCellTransformStep,
  type AutoFlowIR,
  type AutoNodeView,
  type AutoSentinelView,
  type AutoSysGraph,
  type AutoTraceRef,
} from '../../../../data/automation-live';
import { AnatomyNode, type AnatomyNodeData, type LodLevel } from './AnatomyNode';
import { computeAnatomyLayout, computeSysTopologyLayout, type LayoutResult } from './elkLayout';

type EnergyEdgeData = {
  tone: 'cyan' | 'emerald' | 'amber' | 'danger' | 'idle';
  rows: number | null;
  hasFlow: boolean;
  speedSec: number;
  reduced: boolean;
  isL0: boolean;
  isRejected: boolean;
};

/** 发光贝塞尔能量管道 + 流动光珠（灵感来自 Kalman Fable & MEDUSA-05） */
const EnergyFlowEdge = memo(function EnergyFlowEdge(props: EdgeProps) {
  const { id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data } = props;
  const d = (data ?? {}) as unknown as EnergyEdgeData;
  const [edgePath, labelX, labelY] = getBezierPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
    curvature: 0.32,
  });

  const tone = d.tone ?? 'cyan';
  const strokeVar =
    tone === 'danger'
      ? 'var(--au-danger)'
      : tone === 'amber'
        ? 'var(--au-amber)'
        : tone === 'emerald'
          ? 'var(--au-ok)'
          : tone === 'idle'
            ? 'var(--au-edge-idle)'
            : 'var(--au-cyan)';

  const coreWidth = d.isL0 ? 2.4 : tone === 'danger' ? 2.2 : 1.6;
  const showPulse = Boolean(d.hasFlow && !d.reduced && tone !== 'idle');
  const dur = `${(d.speedSec || 2.4).toFixed(2)}s`;

  return (
    <g className="an-edge-g" data-tone={tone}>
      {/* 外层微光辉晕 */}
      {tone !== 'idle' && (
        <path
          d={edgePath}
          fill="none"
          stroke={strokeVar}
          strokeWidth={coreWidth + 5.5}
          strokeOpacity={0.14}
          strokeLinecap="round"
        />
      )}
      {/* 精密主芯 */}
      <BaseEdge
        id={id}
        path={edgePath}
        style={{
          stroke: strokeVar,
          strokeWidth: coreWidth,
          strokeDasharray: tone === 'idle' ? '4 5' : d.isRejected ? '6 4' : undefined,
          strokeOpacity: tone === 'idle' ? 0.55 : 0.9,
        }}
      />
      {/* 流动能量光珠 */}
      {showPulse && (
        <>
          <circle r="5.2" fill={strokeVar} opacity="0.26">
            <animateMotion dur={dur} repeatCount="indefinite" path={edgePath} />
          </circle>
          <circle r="2.4" fill={strokeVar}>
            <animateMotion dur={dur} repeatCount="indefinite" path={edgePath} />
          </circle>
        </>
      )}
      {d.rows !== null && d.rows !== undefined && (
        <EdgeLabelRenderer>
          <div
            className="an-edge-badge nodrag nopan"
            data-tone={tone}
            style={{
              position: 'absolute',
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
              pointerEvents: 'none',
            }}
          >
            {d.rows}
          </div>
        </EdgeLabelRenderer>
      )}
    </g>
  );
});

const NODE_TYPES = { anatomy: AnatomyNode };
const EDGE_TYPES = { energy: EnergyFlowEdge };

/** 56 §6：施密特触发器 LOD 迟滞阈值（防滚轮跨边界抖动重挂载） */
function nextLod(current: LodLevel, zoom: number): LodLevel {
  if (current === 'L0_ARTERIAL') {
    if (zoom >= 1.40) return 'L2_OSCILLOSCOPE';
    if (zoom >= 0.60) return 'L1_LINEAGE';
    return 'L0_ARTERIAL';
  }
  if (current === 'L2_OSCILLOSCOPE') {
    if (zoom < 0.50) return 'L0_ARTERIAL';
    if (zoom < 1.30) return 'L1_LINEAGE';
    return 'L2_OSCILLOSCOPE';
  }
  if (zoom < 0.50) return 'L0_ARTERIAL';
  if (zoom > 1.40) return 'L2_OSCILLOSCOPE';
  return 'L1_LINEAGE';
}

export type AnatomyCanvasProps = {
  dossierId: string;
  ir: AutoFlowIR;
  sysGraph?: AutoSysGraph | null;
  overlay: AutoCanvasOverlay | null;
  reduced: boolean;
  theme: 'obsidian' | 'parchment';
  pinnedNodeId: string | null;
  focusedNodeId: string | null;
  centerSeq?: number;
  highlightEntity: string | null;
  nodeTraces: Record<string, { loading: boolean; items: { trace: AutoTraceRef; steps: AutoCellTransformStep[] }[] }>;
  onPinToggle: (nodeId: string) => void;
  onFocusNode: (nodeId: string | null) => void;
  onOpenSentinel: (nodeId: string, sentinel: AutoSentinelView) => void;
  onOpenTap: (nodeId: string, tapId: string) => void;
  onSelectEntity: (entityKey: string) => void;
  onLodChange?: (lod: LodLevel) => void;
  onSelectSysElement?: (elementId: string) => void;
};

function AnatomyCanvasInner(props: AnatomyCanvasProps) {
  const {
    dossierId, ir, sysGraph, overlay, reduced, theme,
    pinnedNodeId, focusedNodeId, centerSeq, highlightEntity, nodeTraces,
    onPinToggle, onFocusNode, onOpenSentinel, onOpenTap, onSelectEntity, onLodChange, onSelectSysElement,
  } = props;
  const rf = useReactFlow();
  const [layout, setLayout] = useState<LayoutResult | null>(null);
  const [lod, setLod] = useState<LodLevel>('L1_LINEAGE');
  const [zoomPct, setZoomPct] = useState(90);
  const fittedKey = useRef<string>('');

  useEffect(() => {
    let alive = true;
    const work = sysGraph ? computeSysTopologyLayout(sysGraph) : computeAnatomyLayout(dossierId, ir);
    void work.then((res) => { if (alive) setLayout(res); });
    return () => { alive = false; };
  }, [dossierId, ir, sysGraph]);

  useEffect(() => {
    if (!layout) return;
    const key = `${dossierId}:${sysGraph ? 'sys' : ir.nodes.length > 0 ? 'ready' : 'empty'}`;
    if (fittedKey.current === key) return;
    fittedKey.current = key;
    window.requestAnimationFrame(() => {
      try { void rf.fitView({ padding: 0.16, maxZoom: 1.0, duration: reduced ? 0 : 280 }); } catch { /* ignore */ }
    });
  }, [layout, dossierId, ir.nodes.length, sysGraph, rf, reduced]);

  useEffect(() => {
    if (!centerSeq || !focusedNodeId || !layout?.positions[focusedNodeId]) return;
    const pos = layout.positions[focusedNodeId];
    window.requestAnimationFrame(() => {
      try {
        void rf.setCenter(pos.x + 134, pos.y + 110, { zoom: 0.94, duration: reduced ? 0 : 340 });
      } catch { /* ignore */ }
    });
  }, [centerSeq, focusedNodeId, layout, rf, reduced]);

  useEffect(() => {
    onLodChange?.(lod);
  }, [lod, onLodChange]);

  const handleViewportChange = useCallback((vp: Viewport) => {
    setZoomPct(Math.round(vp.zoom * 100));
    setLod((prev) => nextLod(prev, vp.zoom));
  }, []);

  const jumpLod = (target: LodLevel) => {
    const z = target === 'L0_ARTERIAL' ? 0.44 : target === 'L2_OSCILLOSCOPE' ? 1.52 : 0.90;
    setLod(target);
    try { void rf.zoomTo(z, { duration: reduced ? 0 : 240 }); } catch { /* ignore */ }
  };

  const viewMap = useMemo(() => {
    const m = new Map<string, AutoNodeView>();
    for (const nv of overlay?.nodes ?? []) m.set(nv.id, nv);
    return m;
  }, [overlay]);

  const beforeViewMap = useMemo(() => {
    const m = new Map<string, AutoNodeView>();
    if (overlay?.mode === 'replay_diff') {
      for (const nv of overlay.beforeNodes ?? []) m.set(nv.id, nv);
    }
    return m;
  }, [overlay]);

  const edgeViewMap = useMemo(() => {
    const m = new Map<string, { rows: number | null; rowsPerSec: number | null; lastAt: string | null }>();
    for (const ev of overlay?.edges ?? []) m.set(ev.id, ev);
    return m;
  }, [overlay]);

  const rfNodes: Node[] = useMemo(() => {
    if (!layout) return [];
    const specs = sysGraph
      ? sysGraph.nodes.map(n => ({
          id: n.id,
          kind: 'source_sys_events' as const,
          title: n.title,
          config: { bench: n.bench, dossierId: n.dossierId },
        }))
      : ir.nodes;

    return specs.map((spec) => {
      const pos = layout.positions[spec.id] ?? { x: 40, y: 80 };
      const tr = nodeTraces[spec.id];
      const nodeIssues = (overlay?.issues ?? [])
        .filter(i => i.nodeId === spec.id)
        .map(i => i.message);
      const data: AnatomyNodeData = {
        spec,
        view: viewMap.get(spec.id) ?? null,
        beforeView: beforeViewMap.get(spec.id) ?? null,
        nodeIssues,
        taps: (ir.taps ?? []).filter(t => t.nodeId === spec.id),
        lod,
        pinned: pinnedNodeId === spec.id,
        focused: focusedNodeId === spec.id,
        isReplayDiff: overlay?.mode === 'replay_diff',
        highlightEntity,
        traces: tr?.items,
        tracesLoading: tr?.loading,
        onPinToggle,
        onOpenSentinel,
        onOpenTap,
        onSelectEntity,
      };
      return {
        id: spec.id,
        type: 'anatomy',
        position: { x: pos.x, y: pos.y },
        data,
        draggable: false,
        selectable: true,
        zIndex: pinnedNodeId === spec.id ? 95 : focusedNodeId === spec.id ? 25 : 2,
      };
    });
  }, [
    layout, ir.nodes, ir.taps, sysGraph, viewMap, beforeViewMap, lod,
    pinnedNodeId, focusedNodeId, highlightEntity, nodeTraces, overlay?.mode, overlay?.issues,
    onPinToggle, onOpenSentinel, onOpenTap, onSelectEntity,
  ]);

  const rfEdges: Edge[] = useMemo(() => {
    const raw = sysGraph
      ? sysGraph.edges.map(e => ({ id: e.id, from: e.from, to: e.to, port: 'out' as const }))
      : ir.edges;
    return raw.map((e) => {
      const ev = edgeViewMap.get(e.id);
      const tgtHealth = viewMap.get(e.to)?.health;
      const isRejected = e.port === 'rejected';
      const rows = ev?.rows ?? null;
      const hasFlow = typeof rows === 'number' && rows > 0;
      const tone: EnergyEdgeData['tone'] =
        tgtHealth === 'critical'
          ? 'danger'
          : isRejected || tgtHealth === 'warning'
            ? 'amber'
            : rows === null
              ? 'idle'
              : tgtHealth === 'ok'
                ? 'emerald'
                : 'cyan';
      const speedSec = ev?.rowsPerSec && ev.rowsPerSec > 0
        ? Math.max(0.85, 2.8 - Math.min(1.8, Math.log1p(ev.rowsPerSec) * 0.45))
        : 2.4;
      const edgeData: EnergyEdgeData = {
        tone,
        rows,
        hasFlow,
        speedSec,
        reduced,
        isL0: lod === 'L0_ARTERIAL',
        isRejected,
      };
      return {
        id: e.id,
        source: e.from,
        target: e.to,
        type: 'energy',
        data: edgeData,
      };
    });
  }, [ir.edges, sysGraph, edgeViewMap, viewMap, lod, reduced]);

  const modeLabel =
    overlay?.mode === 'replay_diff'
      ? `回放对比 · v${overlay.summary.baseVersion ?? '—'} → 草稿`
      : overlay?.mode === 'historical_run'
        ? `历史运行 · v${overlay.flowVersion}`
        : overlay?.mode === 'live_sys_topology'
          ? 'SYS-000 实时拓扑'
          : overlay?.mode === 'dry_run'
            ? `样本试跑 · rev ${overlay.rev}`
            : '拓扑草稿';

  const lodIdx = lod === 'L0_ARTERIAL' ? 0 : lod === 'L1_LINEAGE' ? 1 : 2;

  return (
    <div className="an-canvas-wrap" data-lod={lod}>
      {/* 精密五泳道标尺带 */}
      {!sysGraph && ir.nodes.length > 0 && (
        <div className="an-lane-bar" aria-hidden="true">
          {(['ingest', 'clean', 'analyze', 'aggregate', 'alert'] as const).map((lane) => (
            <span key={lane}>
              <b>{LANE_META[lane].no}</b>
              <em>{LANE_META[lane].label}</em>
              <small>{LANE_META[lane].en}</small>
            </span>
          ))}
        </div>
      )}

      <ReactFlow
        nodes={rfNodes}
        edges={rfEdges}
        nodeTypes={NODE_TYPES}
        edgeTypes={EDGE_TYPES}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={true}
        minZoom={0.28}
        maxZoom={2.2}
        onMove={(_, vp) => handleViewportChange(vp)}
        onNodeClick={(_, n) => {
          onFocusNode(n.id);
          if (sysGraph) onSelectSysElement?.(n.id);
        }}
        onEdgeClick={(_, e) => {
          if (sysGraph) onSelectSysElement?.(e.id);
        }}
        onPaneClick={() => onFocusNode(null)}
        proOptions={{ hideAttribution: true }}
      >
        <Background
          variant={BackgroundVariant.Dots}
          gap={24}
          size={1.15}
          color={theme === 'obsidian' ? 'rgba(148, 163, 184, 0.14)' : 'rgba(28, 25, 23, 0.12)'}
        />
      </ReactFlow>

      {/* 悬浮玻璃态 Notch Slider 语义缩放控制仪 */}
      <div className="an-hud">
        <div className="an-lod-seg" role="group" aria-label="语义缩放层级" style={{ '--lod-idx': lodIdx } as any}>
          <span className="an-lod-thumb" aria-hidden="true" />
          <button type="button" aria-pressed={lod === 'L0_ARTERIAL'} onClick={() => jumpLod('L0_ARTERIAL')}>L0 全景</button>
          <button type="button" aria-pressed={lod === 'L1_LINEAGE'} onClick={() => jumpLod('L1_LINEAGE')}>L1 血缘</button>
          <button type="button" aria-pressed={lod === 'L2_OSCILLOSCOPE'} onClick={() => jumpLod('L2_OSCILLOSCOPE')}>L2 示波</button>
        </div>
        <span className="an-zoom-pct">{zoomPct}%</span>
        <button
          type="button"
          className="an-fit-btn"
          onClick={() => void rf.fitView({ padding: 0.16, maxZoom: 1.0, duration: reduced ? 0 : 240 })}
        >
          适配视野
        </button>
        <span className="an-mode-pill" data-mode={overlay?.mode ?? 'idle'}>
          <i className="an-mode-dot" />
          {modeLabel}
        </span>
      </div>
    </div>
  );
}

export default function AnatomyCanvas(props: AnatomyCanvasProps) {
  return (
    <ReactFlowProvider>
      <AnatomyCanvasInner {...props} />
    </ReactFlowProvider>
  );
}
