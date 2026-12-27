import { useEffect, useMemo, useRef, useState } from 'react';
import Crosshair from '../Crosshair';
import { api, engrApiUrl, errMsg, shortRepoName } from './api';
import type { ProjectBundle } from './types';

// 莱茵生命设计语言 · RHINE / ARCHIVE（strictly per design/RHINE_DESIGN_LANGUAGE.md）
// 瑞士版式 · 单色纸墨 · 唯一莱茵橙信号 · 竖向统一架构轴
// 无论导入 1 仓、3 仓还是 26 仓，统一沿中央竖向标尺轴自上而下展开，第一眼看懂项目结构与职责。

interface ArchLayer {
  id: string;
  label: string;
  en?: string;
  order?: number;
}

interface ArchNode {
  id: string;
  repoId?: string;
  key?: string;
  label: string;
  fullName?: string;
  layer: string;
  fileCount?: number;
  files?: string[];
  path?: string;
  role?: string;
  summary?: string;
  isPanoramaRepo?: boolean;
}

interface ArchEdge {
  id: string;
  from: string;
  to: string;
  label?: string;
  kind?: string;
}

interface ArchFlow {
  id: string;
  name: string;
  description?: string;
  edges?: Array<{ from: string; to: string }>;
  nodeIds?: string[];
}

interface ArchPayload {
  repoId?: string;
  repoName?: string;
  branch?: string;
  commitSha?: string;
  stack?: string[];
  fileCount?: number;
  headline?: string;
  summary?: string;
  layers?: ArchLayer[];
  nodes?: ArchNode[];
  edges?: ArchEdge[];
  flows?: ArchFlow[];
  isPanorama?: boolean;
}

const DEFAULT_LAYERS: Array<{
  id: string;
  no: string;
  code: string;
  label: string;
  en: string;
  hint: string;
  gate: string;
}> = [
  { id: 'ui', no: '01', code: 'SURF', label: '交互与视图层', en: 'SURFACE / UI', hint: '端上前端、管理台与小程序触点', gate: '01 → 02 · HTTPS / REST' },
  { id: 'api', no: '02', code: 'GATE', label: '接口与网关层', en: 'GATEWAY / BFF', hint: '统一北向入口、路由鉴权与接口聚合', gate: '02 → 03 · FEIGN / RPC' },
  { id: 'core', no: '03', code: 'CORE', label: '核心域与编排', en: 'DOMAIN / CORE', hint: '核心业务中台服务与领域规则引擎', gate: '03 → 04 · INFRA / ACL' },
  { id: 'data', no: '04', code: 'DATA', label: '数据与基础设施', en: 'DATA / INFRA', hint: '公共能力底座、存储与外部防腐层', gate: '' },
];

const PANORAMA = '__panorama__';

function cleanPurpose(n: ArchNode): string {
  const raw = String(n.summary || '').trim();
  if (raw) {
    let s = raw
      .replace(/^[a-z0-9_-]+:\s*/i, '')
      .replace(/\s*\(scripts:[^)]*\)\s*$/i, '')
      .trim();
    const cut = s.split(/[。（(]/)[0]?.trim();
    if (cut && cut.length >= 4) s = cut;
    if (s.length > 36) s = `${s.slice(0, 35)}…`;
    if (s) return s;
  }
  const role = String(n.role || '').split('·')[0]?.trim();
  return role || n.label;
}

function buildBrief(project: ProjectBundle, arch: ArchPayload | null, counts: Record<string, number>): string {
  const wiki = project.wiki?.pages?.[0]?.summary?.trim();
  if (wiki && wiki.length >= 12 && !/scripts:/i.test(wiki)) return wiki;
  const s = String(arch?.summary || '').trim();
  if (s && !/^[a-z0-9_-]+:\s*\(scripts:/i.test(s) && !/^端上 \d+ 仓/.test(s)) {
    return s.replace(/^[a-z0-9_-]+:\s*/i, '').replace(/\s*\(scripts:[^)]*\)\s*$/i, '').trim();
  }
  const parts: string[] = [];
  if (counts.ui) parts.push(`${counts.ui} 端上前端`);
  if (counts.api) parts.push(`${counts.api} 网关/BFF`);
  if (counts.core) parts.push(`${counts.core} 业务中台`);
  if (counts.data) parts.push(`${counts.data} 基础底座`);
  return parts.length ? parts.join(' → ') : `${project.repos.length} 仓库体系`;
}

export interface EngrArchifyCanvasProps {
  project: ProjectBundle;
  repoId: string;
  onSelectRepoId: (id: string) => void;
  onRefreshProject: () => Promise<void>;
  toast: (msg: string, tone?: 'ok' | 'warn' | 'error') => void;
}

export default function EngrArchifyCanvas({
  project,
  repoId,
  onSelectRepoId,
  onRefreshProject,
  toast,
}: EngrArchifyCanvasProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [activeFlowId, setActiveFlowId] = useState<string | null>(null);
  const [rescanning, setRescanning] = useState(false);
  const [filter, setFilter] = useState('');
  const [edgeLines, setEdgeLines] = useState<Array<{
    id: string;
    from: string;
    to: string;
    label: string;
    kind: string;
    d: string;
    mx: number;
    my: number;
  }>>([]);

  const sheetRef = useRef<HTMLDivElement>(null);
  const nodeRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const arch = useMemo<ArchPayload | null>(() => {
    const map = project.archifyMap || {};
    const direct = map[repoId] as ArchPayload | undefined;
    if (direct && Array.isArray(direct.nodes)) return direct;
    const fallback = (map[PANORAMA] || Object.values(map)[0]) as ArchPayload | undefined;
    if (fallback && Array.isArray(fallback.nodes)) return fallback;
    const fallbackNodes: ArchNode[] = (project.repos || []).map((r) => ({
      id: r.id,
      repoId: r.id,
      label: shortRepoName(r.name),
      fullName: r.name,
      layer: String(r.layer || 'core').toLowerCase(),
      path: r.branch || 'main',
      role: r.role || '',
      isPanoramaRepo: true,
    }));
    return {
      repoId: PANORAMA,
      repoName: project.name,
      headline: `${project.name} · ${fallbackNodes.length} 仓`,
      layers: DEFAULT_LAYERS,
      nodes: fallbackNodes,
      edges: [],
      isPanorama: true,
    };
  }, [project, repoId]);

  useEffect(() => {
    setSelectedId(null);
    setHoveredId(null);
    setActiveFlowId(null);
  }, [project.id, repoId]);

  const nodes = useMemo(() => {
    const raw = arch?.nodes || [];
    const q = filter.trim().toLowerCase();
    if (!q) return raw;
    return raw.filter((n) =>
      `${n.label} ${n.fullName || ''} ${n.role || ''} ${n.summary || ''}`.toLowerCase().includes(q),
    );
  }, [arch, filter]);

  const edges = useMemo(() => {
    const idSet = new Set(nodes.map((n) => n.id));
    return (arch?.edges || []).filter((e) => idSet.has(e.from) && idSet.has(e.to));
  }, [arch, nodes]);

  const flows = useMemo(() => (arch?.flows || []).slice(0, 3), [arch?.flows]);
  const activeFlow = useMemo(() => flows.find((f) => f.id === activeFlowId) || null, [flows, activeFlowId]);

  const flowNodeSet = useMemo(() => {
    if (!activeFlow) return null;
    const s = new Set<string>();
    for (const id of activeFlow.nodeIds || []) s.add(id);
    for (const e of activeFlow.edges || []) {
      s.add(e.from);
      s.add(e.to);
    }
    return s;
  }, [activeFlow]);

  const flowEdgeKeys = useMemo(() => {
    if (!activeFlow?.edges?.length) return null;
    return new Set(activeFlow.edges.map((e) => `${e.from}->${e.to}`));
  }, [activeFlow]);

  const layers = useMemo(() => {
    const rawLayers = arch?.layers?.length ? arch.layers : DEFAULT_LAYERS;
    const byId = new Map<string, ArchNode[]>();
    for (const n of nodes) {
      const k = String(n.layer || 'core').toLowerCase();
      const arr = byId.get(k) || [];
      arr.push(n);
      byId.set(k, arr);
    }
    const result = rawLayers.map((l, idx) => {
      const def = DEFAULT_LAYERS.find((d) => d.id === l.id) || DEFAULT_LAYERS[idx % DEFAULT_LAYERS.length];
      return {
        id: l.id,
        no: String(idx + 1).padStart(2, '0'),
        code: def.code,
        label: l.label || def.label,
        en: l.en || def.en,
        hint: def.hint,
        gate: def.gate,
        items: byId.get(l.id) || [],
      };
    });
    const known = new Set(result.map((r) => r.id));
    for (const [k, items] of byId.entries()) {
      if (!known.has(k) && items.length) {
        result.push({
          id: k,
          no: String(result.length + 1).padStart(2, '0'),
          code: k.slice(0, 4).toUpperCase(),
          label: k.toUpperCase(),
          en: k.toUpperCase(),
          hint: '扩展模块层',
          gate: '',
          items,
        });
      }
    }
    return result.filter((r) => r.items.length > 0);
  }, [arch, nodes]);

  const layerCounts = useMemo(() => {
    const m: Record<string, number> = {};
    for (const l of layers) m[l.id] = l.items.length;
    return m;
  }, [layers]);

  const focusId = hoveredId || selectedId;

  const edgesToRender = useMemo(() => {
    if (focusId) return edges.filter((e) => e.from === focusId || e.to === focusId);
    if (flowEdgeKeys) return edges.filter((e) => flowEdgeKeys.has(`${e.from}->${e.to}`));
    return [];
  }, [edges, focusId, flowEdgeKeys]);

  // 测量竖向蓝图里节点的真实位置，绘制清晰的单色墨/莱茵橙引线弧
  useEffect(() => {
    const compute = () => {
      const root = sheetRef.current;
      if (!root || edgesToRender.length === 0) {
        setEdgeLines([]);
        return;
      }
      const rootRect = root.getBoundingClientRect();
      const next: typeof edgeLines = [];
      for (const e of edgesToRender) {
        const elA = nodeRefs.current.get(e.from);
        const elB = nodeRefs.current.get(e.to);
        if (!elA || !elB) continue;
        const rA = elA.getBoundingClientRect();
        const rB = elB.getBoundingClientRect();
        const ax = rA.left - rootRect.left + rA.width / 2;
        const ay = rA.top - rootRect.top + rA.height / 2;
        const bx = rB.left - rootRect.left + rB.width / 2;
        const by = rB.top - rootRect.top + rB.height / 2;

        if (Math.abs(bx - ax) > 40) {
          // 跨竖列连线：从左列右侧中点平滑连向右列左侧中点（或反向）
          const x1 = bx > ax ? rA.right - rootRect.left : rA.left - rootRect.left;
          const x2 = bx > ax ? rB.left - rootRect.left : rB.right - rootRect.left;
          const cx = (x1 + x2) / 2;
          const d = `M ${x1} ${ay} C ${cx} ${ay}, ${cx} ${by}, ${x2} ${by}`;
          next.push({ id: e.id, from: e.from, to: e.to, label: e.label || '', kind: e.kind || '', d, mx: cx, my: (ay + by) / 2 });
        } else {
          // 同列上下节点连线：从右侧轻微弧出连接
          const x = rA.right - rootRect.left;
          const d = `M ${x} ${ay} C ${x + 26} ${ay}, ${x + 26} ${by}, ${x} ${by}`;
          next.push({ id: e.id, from: e.from, to: e.to, label: e.label || '', kind: e.kind || '', d, mx: x + 28, my: (ay + by) / 2 });
        }
      }
      setEdgeLines(next);
    };
    const raf = window.requestAnimationFrame(compute);
    const ro = new ResizeObserver(() => window.requestAnimationFrame(compute));
    if (sheetRef.current) ro.observe(sheetRef.current);
    return () => {
      window.cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [edgesToRender, layers, selectedId]);

  const selected = useMemo(() => nodes.find((n) => n.id === selectedId) || null, [nodes, selectedId]);
  const incomingIds = useMemo(
    () => new Set(focusId ? edges.filter((e) => e.to === focusId).map((e) => e.from) : []),
    [edges, focusId],
  );
  const outgoingIds = useMemo(
    () => new Set(focusId ? edges.filter((e) => e.from === focusId).map((e) => e.to) : []),
    [edges, focusId],
  );
  const callers = useMemo(
    () => (selected ? nodes.filter((n) => edges.some((e) => e.to === selected.id && e.from === n.id)) : []),
    [nodes, edges, selected],
  );
  const callees = useMemo(
    () => (selected ? nodes.filter((n) => edges.some((e) => e.from === selected.id && e.to === n.id)) : []),
    [nodes, edges, selected],
  );

  const rescan = async () => {
    setRescanning(true);
    try {
      await api(`/api/projects/${encodeURIComponent(project.id)}/archify-html?repoId=${encodeURIComponent(repoId)}&refresh=1`);
      await onRefreshProject();
      toast('架构标本已重新扫描');
    } catch (e) {
      toast(`重扫失败：${errMsg(e)}`, 'error');
    } finally {
      setRescanning(false);
    }
  };

  const isSingleRepo = repoId !== PANORAMA && project.repos.length > 1;
  const exportHtmlUrl = engrApiUrl(
    `/api/projects/${encodeURIComponent(project.id)}/archify-html?repoId=${encodeURIComponent(repoId)}`,
  );
  const brief = buildBrief(project, arch, layerCounts);
  const stack = (arch?.stack || []).slice(0, 7);

  return (
    <div className="rh-arch" data-inspector={selected ? 'open' : 'closed'}>
      <div className="rh-arch-main">
        {/* 克制的 44px 莱茵控制条（参照 OntoFace / DevFace，不喧宾夺主） */}
        <header className="rh-arch-bar">
          <div className="rh-arch-id">
            <b>ARCH</b>
            <small>BLUEPRINT<br />架构蓝图</small>
          </div>
          <div className="rh-arch-meta">
            <div className="rh-arch-meta-top">
              <strong>{arch?.isPanorama ? project.name : shortRepoName(arch?.repoName || repoId)}</strong>
              <span className="rh-micro">
                {nodes.length} {arch?.isPanorama ? 'REPOS' : 'MODS'} · {edges.length} LINKS
                {arch?.fileCount ? ` · ${arch.fileCount.toLocaleString()} FILES` : ''}
              </span>
              {isSingleRepo && (
                <button type="button" className="rh-btn enlive-btn-sm is-solid" onClick={() => onSelectRepoId(PANORAMA)}>
                  ← 全景 {project.repos.length} 仓
                </button>
              )}
            </div>
            <div className="rh-arch-meta-sub">{brief}</div>
          </div>

          <div className="rh-arch-tools">
            {flows.length > 0 && (
              <div className="rh-arch-seg" role="group" aria-label="主业务链路">
                <button
                  type="button"
                  aria-pressed={!activeFlowId}
                  onClick={() => setActiveFlowId(null)}
                >
                  全景
                </button>
                {flows.map((fl) => (
                  <button
                    key={fl.id}
                    type="button"
                    aria-pressed={activeFlowId === fl.id}
                    onClick={() => setActiveFlowId((prev) => (prev === fl.id ? null : fl.id))}
                  >
                    {fl.name}
                  </button>
                ))}
              </div>
            )}
            <input
              className="rh-arch-search"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="过滤模块…"
            />
            <button type="button" className="rh-btn enlive-btn-sm" disabled={rescanning} onClick={() => void rescan()}>
              {rescanning ? '扫描中…' : '↻'}
            </button>
            <a
              href={exportHtmlUrl}
              target="_blank"
              rel="noreferrer"
              className="rh-btn enlive-btn-sm is-ghost"
              style={{ textDecoration: 'none' }}
              title="在新窗口打开原始 HTML 版架构图"
            >
              ↗
            </a>
          </div>
        </header>

        {/* 次级技术微标注带：栈信息 + 当前高亮链路说明 */}
        <div className="rh-arch-strip">
          <span className="rh-micro">
            {activeFlow ? (
              <>
                <i className="rh-arch-sq" />
                FLOW // {activeFlow.name} — {activeFlow.description}
              </>
            ) : (
              <>SECTION 003 · VERTICAL SPECIMEN AXIS · STACK: {stack.length ? stack.join(' / ') : 'MULTI-REPO'}</>
            )}
          </span>
          <span className="rh-micro" style={{ marginLeft: 'auto' }}>
            悬停看调用链 · 单击展开详情 · 双击钻取单仓
          </span>
        </div>

        {/* 竖向莱茵档案蓝图画布（单色纸墨 + 幽灵大字 + 十字准星 + 左侧标尺纵轴） */}
        <div className="rh-arch-viewport">
          <div className="rh-arch-sheet" ref={sheetRef}>
            <Crosshair />
            <span className="rh-ghost rh-arch-ghost" aria-hidden="true">
              {arch?.isPanorama ? 'ARCHIFY' : shortRepoName(arch?.repoName || 'REPO').slice(0, 10).toUpperCase()}
            </span>

            {/* 按需点亮的 SVG 引线弧（单色：上游/主链路用唯一莱茵橙，下游用实墨） */}
            <svg className="rh-arch-svg" aria-hidden="true">
              <defs>
                <marker id="rh-arr-accent" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
                  <path d="M0 1 L7 4 L0 7 Z" fill="#ff7a1a" />
                </marker>
                <marker id="rh-arr-ink" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
                  <path d="M0 1 L7 4 L0 7 Z" fill="#141213" />
                </marker>
              </defs>
              {edgeLines.map((ln) => {
                const isIn = focusId === ln.to;
                const isFlowOnly = !focusId;
                const useOrange = isIn || isFlowOnly;
                return (
                  <g key={ln.id}>
                    <path
                      d={ln.d}
                      fill="none"
                      stroke={useOrange ? '#ff7a1a' : '#141213'}
                      strokeWidth={focusId ? 1.8 : 1.4}
                      strokeOpacity={focusId ? 0.92 : 0.62}
                      strokeDasharray={ln.label === 'Feign' || ln.kind === 'feign' ? '5 4' : undefined}
                      markerEnd={useOrange ? 'url(#rh-arr-accent)' : 'url(#rh-arr-ink)'}
                    />
                    {focusId && ln.label && (
                      <g transform={`translate(${ln.mx}, ${ln.my})`}>
                        <rect x={-26} y={-9} width={52} height={17} fill="#141213" />
                        <text
                          x={0}
                          y={3}
                          textAnchor="middle"
                          fill={useOrange ? '#ff7a1a' : '#fbfbf9'}
                          style={{ font: '600 9.5px var(--rh-f-mono)' }}
                        >
                          {ln.label.slice(0, 8)}
                        </text>
                      </g>
                    )}
                  </g>
                );
              })}
            </svg>

            {/* 纵向多列莱茵蓝图：各层级竖列并排、每列内单列自上而下排布，一屏总览全部分层且跨列弧线不重叠 */}
            <div
              className="rh-arch-cols"
              style={{ gridTemplateColumns: `repeat(${Math.max(1, layers.length)}, minmax(240px, 1fr))` }}
            >
              {layers.map((layer, lIdx) => (
                <section key={layer.id} className="rh-arch-col">
                  {/* 顶部莱茵黑块编号牌 + 层级标题 + 刻度尺 */}
                  <header className="rh-arch-col-hd">
                    <div className="rh-block rh-arch-col-plate">
                      <div className="rh-arch-col-plate-top">
                        <b>{layer.no}</b>
                        <span>{layer.code}</span>
                        <em>{String(layer.items.length).padStart(2, '0')}</em>
                      </div>
                      <h2>{layer.label}</h2>
                      <small>{layer.en} · {layer.hint}</small>
                    </div>
                    <div className="rh-arch-col-ruler" aria-hidden="true">
                      <span>{lIdx < layers.length - 1 ? (layer.gate || `${layer.no} → ${layers[lIdx + 1].no}`) : `${layer.no} · TERMINAL LAYER`}</span>
                    </div>
                  </header>

                  {/* 竖向单列标本条目 */}
                  <div className="rh-arch-col-list">
                    {layer.items.map((n, nIdx) => {
                      const isSel = selectedId === n.id;
                      const isIn = incomingIds.has(n.id);
                      const isOut = outgoingIds.has(n.id);
                      const inFlow = !flowNodeSet || flowNodeSet.has(n.id);
                      const dimmed = focusId
                        ? !isSel && focusId !== n.id && !isIn && !isOut
                        : Boolean(flowNodeSet) && !inFlow;
                      const degIn = edges.filter((e) => e.to === n.id).length;
                      const degOut = edges.filter((e) => e.from === n.id).length;
                      const purpose = cleanPurpose(n);
                      return (
                        <button
                          key={n.id}
                          type="button"
                          ref={(el) => {
                            if (el) nodeRefs.current.set(n.id, el);
                            else nodeRefs.current.delete(n.id);
                          }}
                          className="rh-arch-node"
                          data-selected={isSel ? 'true' : undefined}
                          data-rel={isIn ? 'in' : isOut ? 'out' : undefined}
                          data-flow={flowNodeSet && inFlow && !focusId ? 'true' : undefined}
                          data-dim={dimmed ? 'true' : undefined}
                          onClick={() => setSelectedId((prev) => (prev === n.id ? null : n.id))}
                          onDoubleClick={() => {
                            if (n.isPanoramaRepo && n.repoId) onSelectRepoId(n.repoId);
                          }}
                          onMouseEnter={() => setHoveredId(n.id)}
                          onMouseLeave={() => setHoveredId((prev) => (prev === n.id ? null : prev))}
                        >
                          <span className="rh-arch-node-no">
                            {layer.no}.{String(nIdx + 1).padStart(2, '0')}
                          </span>
                          <div className="rh-arch-node-main">
                            <div className="rh-arch-node-top">
                              <code className="rh-arch-node-slug">{n.label}</code>
                              {n.fileCount ? <span className="rh-arch-node-f">{n.fileCount}F</span> : null}
                            </div>
                            <div className="rh-arch-node-purpose">{purpose}</div>
                          </div>
                          <div className="rh-arch-node-deg rh-mono">
                            {(degIn > 0 || degOut > 0) ? (
                              <>
                                <span>{degIn}↓</span>
                                <span>{degOut}↑</span>
                              </>
                            ) : (
                              <span>—</span>
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </section>
              ))}
            </div>
          </div>
        </div>

        <footer className="rh-arch-foot">
          <span><i className="is-accent" /> 上游调用 / 当前主链路</span>
          <span><i className="is-ink" /> 下游依赖</span>
          <span>┄┄ Feign 跨仓调用</span>
          <span style={{ marginLeft: 'auto' }}>RHINE LAB SPECIMEN BLUEPRINT · MONOCHROME + SIGNAL</span>
        </footer>
      </div>

      {/* 按需滑出的右侧单色莱茵详情卡 */}
      {selected && (
        <aside className="rh-arch-drawer">
          <div className="rh-ph" style={{ background: 'var(--rh-paper)' }}>
            <span className="rh-ph-no">ID</span>
            <div className="rh-ph-title">
              <strong>{selected.label}</strong>
              <span className="rh-micro">{selected.layer.toUpperCase()} · {selected.path || 'SPECIMEN'}</span>
            </div>
            <div className="rh-ph-actions">
              {selected.isPanoramaRepo && selected.repoId && (
                <button
                  type="button"
                  className="rh-btn enlive-btn-sm is-accent"
                  onClick={() => onSelectRepoId(selected.repoId!)}
                >
                  钻取 →
                </button>
              )}
              <button
                type="button"
                className="rh-icon"
                onClick={() => setSelectedId(null)}
                title="收起详情"
                aria-label="收起详情"
              >
                ×
              </button>
            </div>
          </div>

          <div className="enlive-scroll" style={{ padding: 14, display: 'grid', gap: 14, alignContent: 'start' }}>
            <div className="rh-card">
              <div className="rh-micro" style={{ marginBottom: 4 }}>FULL IDENTIFIER</div>
              <strong className="rh-mono" style={{ display: 'block', fontSize: 13 }}>{selected.fullName || selected.label}</strong>
              {selected.role && <div style={{ fontSize: 12, color: 'var(--rh-ink-3)', marginTop: 4 }}>{selected.role}</div>}
              {selected.summary && (
                <p style={{ margin: '8px 0 0', fontSize: 12.5, lineHeight: 1.65, color: 'var(--rh-ink-2)' }}>
                  {selected.summary}
                </p>
              )}
            </div>

            <div>
              <div className="rh-micro rh-sq" style={{ marginBottom: 6 }}>
                上游调用方 UPSTREAM ({callers.length})
              </div>
              {callers.length === 0 ? (
                <div style={{ fontSize: 12, color: 'var(--rh-ink-4)' }}>无上游入口依赖</div>
              ) : (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                  {callers.map((c) => (
                    <button key={c.id} type="button" className="rh-btn enlive-btn-sm" onClick={() => setSelectedId(c.id)}>
                      ← {c.label}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div>
              <div className="rh-micro" style={{ marginBottom: 6 }}>
                下游依赖 DOWNSTREAM ({callees.length})
              </div>
              {callees.length === 0 ? (
                <div style={{ fontSize: 12, color: 'var(--rh-ink-4)' }}>无下游调用依赖</div>
              ) : (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                  {callees.map((c) => (
                    <button key={c.id} type="button" className="rh-btn enlive-btn-sm" onClick={() => setSelectedId(c.id)}>
                      {c.label} →
                    </button>
                  ))}
                </div>
              )}
            </div>

            {selected.files && selected.files.length > 0 && (
              <div>
                <div className="rh-micro" style={{ marginBottom: 6 }}>核心源码文件 ({selected.files.length})</div>
                <div className="rh-card" style={{ padding: '8px 10px', display: 'grid', gap: 4 }}>
                  {selected.files.slice(0, 14).map((f) => (
                    <code key={f} className="rh-mono" style={{ fontSize: 11, color: 'var(--rh-ink-2)', wordBreak: 'break-all' }}>
                      {f}
                    </code>
                  ))}
                </div>
              </div>
            )}
          </div>
        </aside>
      )}
    </div>
  );
}
