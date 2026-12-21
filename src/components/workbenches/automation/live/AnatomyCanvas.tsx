import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  BackgroundVariant,
  MarkerType,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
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

const NODE_TYPES = { anatomy: AnatomyNode };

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
  // current === 'L1_LINEAGE'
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
    dossierId, ir, sysGraph, overlay, reduced,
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

  // 仅首次进入某档案时 fitView，改参/改状态绝不乱跳视口（§6）
  useEffect(() => {
    if (!layout) return;
    const key = `${dossierId}:${sysGraph ? 'sys' : ir.nodes.length > 0 ? 'ready' : 'empty'}`;
    if (fittedKey.current === key) return;
    fittedKey.current = key;
    window.requestAnimationFrame(() => {
      try { void rf.fitView({ padding: 0.16, maxZoom: 1.05, duration: reduced ? 0 : 260 }); } catch { /* ignore */ }
    });
  }, [layout, dossierId, ir.nodes.length, sysGraph, rf, reduced]);

  // 仅当站内信深链或回放迁移显式请求居中时平滑定位到目标节点（普通点节点/点剖开 L2 不乱跳视口）
  useEffect(() => {
    if (!centerSeq || !focusedNodeId || !layout?.positions[focusedNodeId]) return;
    const pos = layout.positions[focusedNodeId];
    window.requestAnimationFrame(() => {
      try {
        void rf.setCenter(pos.x + 124, pos.y + 110, { zoom: 0.96, duration: reduced ? 0 : 320 });
      } catch { /* ignore */ }
    });
  }, [centerSeq, focusedNodeId, layout, rf, reduced]);

  // 离散 LOD 变化后异步通知父组件（避免在渲染/状态更新器内触发父组件 setState）
  useEffect(() => {
    onLodChange?.(lod);
  }, [lod, onLodChange]);

  const handleViewportChange = useCallback((vp: Viewport) => {
    setZoomPct(Math.round(vp.zoom * 100));
    setLod((prev) => nextLod(prev, vp.zoom));
  }, []);

  const jumpLod = (target: LodLevel) => {
    const z = target === 'L0_ARTERIAL' ? 0.44 : target === 'L2_OSCILLOSCOPE' ? 1.52 : 0.92;
    setLod(target);
    try { void rf.zoomTo(z, { duration: reduced ? 0 : 220 }); } catch { /* ignore */ }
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
        zIndex: pinnedNodeId === spec.id ? 60 : focusedNodeId === spec.id ? 20 : 1,
      };
    });
  }, [
    layout, ir.nodes, ir.taps, sysGraph, viewMap, beforeViewMap, lod,
    pinnedNodeId, focusedNodeId, highlightEntity, nodeTraces, overlay?.mode,
    onPinToggle, onOpenSentinel, onOpenTap, onSelectEntity,
  ]);

  const rfEdges: Edge[] = useMemo(() => {
    const raw = sysGraph
      ? sysGraph.edges.map(e => ({ id: e.id, from: e.from, to: e.to, port: 'out' as const }))
      : ir.edges;
    return raw.map((e) => {
      const ev = edgeViewMap.get(e.id);
      const tgtHealth = viewMap.get(e.to)?.health;
      const isAlertPath = tgtHealth === 'critical' || tgtHealth === 'warning';
      const isRejected = e.port === 'rejected';
      const rows = ev?.rows;
      const hasFlow = typeof rows === 'number' && rows > 0;
      const stroke = isAlertPath
        ? '#ff5a45'
        : isRejected
          ? '#ff9233'
          : rows === null
            ? '#6b6865'
            : '#d8d5ce';
      const speedSec = ev?.rowsPerSec && ev.rowsPerSec > 0
        ? Math.max(0.6, 2.8 - Math.min(2.0, Math.log1p(ev.rowsPerSec) * 0.45))
        : 2.2;
      return {
        id: e.id,
        source: e.from,
        target: e.to,
        type: 'smoothstep',
        animated: !reduced && hasFlow,
        label: rows !== null && rows !== undefined ? `${rows}` : undefined,
        labelStyle: { fontFamily: 'var(--rh-f-mono)', fontSize: 10, fill: 'var(--rh-ink-2)', fontWeight: 600 },
        labelBgStyle: { fill: 'var(--rh-white)', stroke: 'var(--rh-line)', strokeWidth: 1 },
        labelBgPadding: [4, 2] as [number, number],
        style: {
          stroke,
          strokeWidth: lod === 'L0_ARTERIAL' ? 2.4 : isAlertPath ? 2.2 : 1.5,
          strokeDasharray: rows === null ? '4 4' : isRejected ? '6 3' : undefined,
          animationDuration: `${speedSec.toFixed(2)}s`,
        },
        markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: stroke },
      };
    });
  }, [ir.edges, sysGraph, edgeViewMap, viewMap, lod, reduced]);

  const modeLabel =
    overlay?.mode === 'replay_diff'
      ? `回放对比 · v${overlay.summary.baseVersion ?? '—'} → 草稿`
      : overlay?.mode === 'historical_run'
        ? `历史运行回放 · v${overlay.flowVersion}`
        : overlay?.mode === 'live_sys_topology'
          ? 'SYS-000 全平台只读脉络'
          : overlay?.mode === 'dry_run'
            ? `样本试跑 · rev ${overlay.rev}`
            : '静态拓扑草稿';

  return (
    <div className="an-canvas-wrap" data-lod={lod}>
      {/* 顶部五泳道标尺提示条 */}
      {!sysGraph && ir.nodes.length > 0 && (
        <div className="an-lane-bar" aria-hidden="true">
          {(['ingest', 'clean', 'analyze', 'aggregate', 'alert'] as const).map((lane) => (
            <span key={lane}>
              <b>{LANE_META[lane].no}</b> {LANE_META[lane].label} <small>{LANE_META[lane].en}</small>
            </span>
          ))}
        </div>
      )}

      <ReactFlow
        nodes={rfNodes}
        edges={rfEdges}
        nodeTypes={NODE_TYPES}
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
        <Background variant={BackgroundVariant.Dots} gap={22} size={1.1} color="#3a3837" />
      </ReactFlow>

      {/* 左下角语义缩放与模式控制仪表 */}
      <div className="an-hud">
        <div className="an-lod-seg" role="group" aria-label="语义缩放层级">
          <button type="button" aria-pressed={lod === 'L0_ARTERIAL'} onClick={() => jumpLod('L0_ARTERIAL')}>L0 全景</button>
          <button type="button" aria-pressed={lod === 'L1_LINEAGE'} onClick={() => jumpLod('L1_LINEAGE')}>L1 血缘</button>
          <button type="button" aria-pressed={lod === 'L2_OSCILLOSCOPE'} onClick={() => jumpLod('L2_OSCILLOSCOPE')}>L2 示波</button>
        </div>
        <span className="an-zoom-pct">{zoomPct}%</span>
        <button
          type="button"
          className="an-fit-btn"
          onClick={() => void rf.fitView({ padding: 0.16, maxZoom: 1.05, duration: reduced ? 0 : 220 })}
        >
          适配视野
        </button>
        <span className="an-mode-pill" data-mode={overlay?.mode ?? 'idle'}>{modeLabel}</span>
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
