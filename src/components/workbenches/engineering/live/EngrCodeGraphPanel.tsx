import { useEffect, useMemo, useState } from 'react';
import { api, errMsg, shortRepoName } from './api';
import type { CodeGraphData, CodeGraphNode } from './types';

// ReinLab 原生莱茵风格 CodeGraph 交互式调用链画布
// 默认优先聚焦「连通调用链」并用重心排序对齐上下游节点，彻底告别散落的“一个个单根节点”。

const KIND_META: Record<string, { label: string; col: number; color: string }> = {
  page: { label: 'PAGE', col: 0, color: '#ff7a1a' },
  component: { label: 'COMP', col: 0, color: '#d97706' },
  api: { label: 'API', col: 1, color: '#4d8b16' },
  controller: { label: 'CTRL', col: 2, color: '#141213' },
  feign: { label: 'FEIGN', col: 3, color: '#2d8a34' },
  service: { label: 'SVC', col: 3, color: '#1d63b8' },
  module: { label: 'MOD', col: 3, color: '#6b6865' },
};

const COL_HEADERS = ['01 UI / PAGES', '02 CLIENT API', '03 CONTROLLERS', '04 SERVICES & FEIGN'];

export interface EngrCodeGraphPanelProps {
  projectId: string;
  repoId: string;
  toast: (msg: string, tone?: 'ok' | 'warn' | 'error') => void;
}

export default function EngrCodeGraphPanel({ projectId, repoId, toast }: EngrCodeGraphPanelProps) {
  const [data, setData] = useState<CodeGraphData | null>(null);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState('');
  const [kindFilter, setKindFilter] = useState('all');
  const [connectedOnly, setConnectedOnly] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    api<CodeGraphData & { codegraph?: CodeGraphData }>(
      `/api/projects/${encodeURIComponent(projectId)}/codegraph?repoId=${encodeURIComponent(repoId)}`,
    )
      .then((res) => {
        if (!alive) return;
        const cg = res.codegraph || res;
        setData(cg);
        const hasEdges = (cg.edges || []).length > 0;
        setConnectedOnly(hasEdges);
        const linked =
          (cg.nodes || []).find((n) => n.inDegree > 0 && n.outDegree > 0) ||
          (cg.nodes || []).find((n) => n.outDegree > 0 || n.inDegree > 0) ||
          cg.nodes?.[0];
        setSelectedId(linked?.id || null);
      })
      .catch((e) => {
        if (alive) toast(`CodeGraph 扫描失败：${errMsg(e)}`, 'error');
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => { alive = false; };
  }, [projectId, repoId, toast]);

  const connectedNodeIds = useMemo(() => {
    const s = new Set<string>();
    for (const e of data?.edges || []) {
      s.add(e.from);
      s.add(e.to);
    }
    return s;
  }, [data]);

  const filteredNodes = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = (data?.nodes || []).filter((n) => {
      if (connectedOnly && connectedNodeIds.size > 0 && !connectedNodeIds.has(n.id)) return false;
      if (kindFilter !== 'all' && n.kind !== kindFilter) return false;
      if (!q) return true;
      return `${n.label} ${n.repoName} ${n.file} ${n.symbol}`.toLowerCase().includes(q);
    });
    return list
      .sort((a, b) => b.inDegree + b.outDegree - (a.inDegree + a.outDegree))
      .slice(0, 72);
  }, [data, query, kindFilter, connectedOnly, connectedNodeIds]);

  const visibleIds = useMemo(() => new Set(filteredNodes.map((n) => n.id)), [filteredNodes]);

  const visibleEdges = useMemo(
    () => (data?.edges || []).filter((e) => visibleIds.has(e.from) && visibleIds.has(e.to)),
    [data, visibleIds],
  );

  // 4-column Rhine Lab SVG layout with barycenter vertical alignment so edges flow cleanly left-to-right!
  const layout = useMemo(() => {
    const cols: CodeGraphNode[][] = [[], [], [], []];
    for (const n of filteredNodes) {
      const ci = KIND_META[n.kind]?.col ?? 3;
      cols[ci].push(n);
    }

    // Order col 0 by outDegree desc, then align subsequent columns near their connected callers' row index
    cols[0].sort((a, b) => b.outDegree - a.outDegree || a.label.localeCompare(b.label));
    const rowIdx = new Map<string, number>();
    cols[0].forEach((n, i) => rowIdx.set(n.id, i));

    for (let ci = 1; ci < cols.length; ci++) {
      const scoreOf = (n: CodeGraphNode) => {
        const parents = visibleEdges.filter((e) => e.to === n.id && rowIdx.has(e.from)).map((e) => rowIdx.get(e.from)!);
        if (!parents.length) return 999 - (n.inDegree + n.outDegree);
        return parents.reduce((a, b) => a + b, 0) / parents.length;
      };
      cols[ci].sort((a, b) => scoreOf(a) - scoreOf(b));
      cols[ci].forEach((n, i) => rowIdx.set(n.id, i));
    }

    const pos = new Map<string, { x: number; y: number }>();
    const colW = 248;
    const nodeW = 198;
    const nodeH = 48;
    const gapY = 14;
    let maxY = 460;
    cols.forEach((colNodes, ci) => {
      colNodes.forEach((n, ri) => {
        const x = 24 + ci * colW;
        const y = 52 + ri * (nodeH + gapY);
        pos.set(n.id, { x, y });
        if (y + nodeH + 44 > maxY) maxY = y + nodeH + 44;
      });
    });

    return { pos, nodeW, nodeH, colW, svgW: 24 + 4 * colW, svgH: maxY };
  }, [filteredNodes, visibleEdges]);

  const selected = useMemo(
    () => (data?.nodes || []).find((n) => n.id === selectedId) || null,
    [data, selectedId],
  );

  const callers = useMemo(() => {
    if (!selected || !data) return [];
    const ids = new Set(data.edges.filter((e) => e.to === selected.id).map((e) => e.from));
    return data.nodes.filter((n) => ids.has(n.id));
  }, [data, selected]);

  const callees = useMemo(() => {
    if (!selected || !data) return [];
    const ids = new Set(data.edges.filter((e) => e.from === selected.id).map((e) => e.to));
    return data.nodes.filter((n) => ids.has(n.id));
  }, [data, selected]);

  const callerIds = useMemo(() => new Set(callers.map((c) => c.id)), [callers]);
  const calleeIds = useMemo(() => new Set(callees.map((c) => c.id)), [callees]);

  return (
    <div className="enlive-arch-wrap">
      {/* 左侧暖纸测绘风交互调用图 */}
      <div className="enlive-arch-main">
        <div className="enlive-bar" style={{ background: 'var(--rh-white)' }}>
          <span className="enlive-bar-title">
            <i />
            CODEGRAPH // {data?.scopeLabel || '源码调用链'}
          </span>
          <span className="enlive-bar-meta">
            显示 {filteredNodes.length}/{data?.stats?.nodeCount ?? 0} 符号 · {visibleEdges.length} 条调用边
          </span>
          <div className="enlive-bar-right">
            {connectedNodeIds.size > 0 && (
              <button
                type="button"
                className={`rh-btn enlive-btn-sm ${connectedOnly ? 'is-solid' : ''}`}
                onClick={() => setConnectedOnly((v) => !v)}
                title="默认只展示形成调用链的连通节点，隐藏孤立单根节点"
              >
                {connectedOnly ? `仅连通链 (${connectedNodeIds.size})` : `全部节点 (${data?.stats?.nodeCount ?? 0})`}
              </button>
            )}
            {(['all', 'page', 'api', 'controller', 'feign', 'service'] as const).map((k) => (
              <button
                key={k}
                type="button"
                className={`rh-btn enlive-btn-sm ${kindFilter === k ? 'is-accent' : 'is-ghost'}`}
                onClick={() => setKindFilter(k)}
              >
                {k === 'all' ? 'ALL' : KIND_META[k]?.label || k}
              </button>
            ))}
            <input
              className="enlive-input"
              style={{ width: 140, height: 26, padding: '0 8px', fontSize: 11.5 }}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜符号/文件…"
            />
          </div>
        </div>

        <div className="enlive-arch-scroll">
          {loading ? (
            <div className="enlive-empty">
              <div className="xp-empty">正在解析真实源码 AST / Import / Controller / Feign 调用链…</div>
            </div>
          ) : filteredNodes.length === 0 ? (
            <div className="enlive-empty">
              <div className="xp-empty">当前筛选下无调用链节点（可切换「全部节点」查看独立文件）。</div>
            </div>
          ) : (
            <div className="enlive-cg-stage">
              <svg width={layout.svgW} height={layout.svgH} style={{ display: 'block' }}>
                <defs>
                  <marker id="cg-arr-base" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5" markerHeight="5" orient="auto">
                    <path d="M0 1 L7 4 L0 7 Z" fill="#9a9792" />
                  </marker>
                  <marker id="cg-arr-in" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
                    <path d="M0 1 L7 4 L0 7 Z" fill="#ff7a1a" />
                  </marker>
                  <marker id="cg-arr-out" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
                    <path d="M0 1 L7 4 L0 7 Z" fill="#2d8a34" />
                  </marker>
                </defs>

                {COL_HEADERS.map((h, ci) => (
                  <g key={h}>
                    <text
                      x={24 + ci * layout.colW}
                      y={24}
                      fill="#6b6865"
                      style={{ font: '700 10px var(--rh-f-mono)', letterSpacing: '.12em' }}
                    >
                      {h}
                    </text>
                    <line
                      x1={24 + ci * layout.colW}
                      y1={32}
                      x2={24 + ci * layout.colW + layout.nodeW}
                      y2={32}
                      stroke="#141213"
                      strokeWidth="1.2"
                    />
                  </g>
                ))}

                {/* 调用边 */}
                {visibleEdges.map((e) => {
                  const p1 = layout.pos.get(e.from);
                  const p2 = layout.pos.get(e.to);
                  if (!p1 || !p2) return null;
                  const isIn = selectedId === e.to;
                  const isOut = selectedId === e.from;
                  const active = isIn || isOut;
                  const x1 = p1.x + layout.nodeW;
                  const y1 = p1.y + layout.nodeH / 2;
                  const x2 = p2.x;
                  const y2 = p2.y + layout.nodeH / 2;
                  const cx = (x1 + x2) / 2;
                  const d =
                    p1.x === p2.x
                      ? `M ${x1} ${y1} C ${x1 + 30} ${y1} ${p2.x + layout.nodeW + 30} ${y2} ${p2.x + layout.nodeW} ${y2}`
                      : `M ${x1} ${y1} C ${cx} ${y1} ${cx} ${y2} ${x2} ${y2}`;
                  const mx = p1.x === p2.x ? x1 + 32 : cx;
                  const my = (y1 + y2) / 2;
                  return (
                    <g key={e.id}>
                      <path
                        d={d}
                        fill="none"
                        stroke={isIn ? '#ff7a1a' : isOut ? '#2d8a34' : '#a8a49c'}
                        strokeWidth={active ? 2 : 1}
                        strokeOpacity={selectedId ? (active ? 0.96 : 0.16) : 0.55}
                        strokeDasharray={e.kind === 'feign' ? '5 4' : undefined}
                        markerEnd={isIn ? 'url(#cg-arr-in)' : isOut ? 'url(#cg-arr-out)' : 'url(#cg-arr-base)'}
                      />
                      {active && e.label && (
                        <g transform={`translate(${mx}, ${my})`}>
                          <rect x={-48} y={-9} width={96} height={17} fill="#141213" />
                          <text
                            x={0}
                            y={3}
                            textAnchor="middle"
                            fill={isIn ? '#ff7a1a' : '#c2f63a'}
                            style={{ font: '500 9px var(--rh-f-mono)' }}
                          >
                            {e.label.length > 16 ? `…${e.label.slice(-15)}` : e.label}
                          </text>
                        </g>
                      )}
                    </g>
                  );
                })}

                {/* 符号节点 */}
                {filteredNodes.map((n) => {
                  const p = layout.pos.get(n.id);
                  if (!p) return null;
                  const isSel = n.id === selectedId;
                  const isCaller = callerIds.has(n.id);
                  const isCallee = calleeIds.has(n.id);
                  const dimmed = Boolean(selectedId) && !isSel && !isCaller && !isCallee;
                  const meta = KIND_META[n.kind] || KIND_META.module;
                  const accent = isSel ? '#ff7a1a' : isCaller ? '#ff7a1a' : isCallee ? '#2d8a34' : meta.color;
                  return (
                    <g
                      key={n.id}
                      onClick={() => setSelectedId(n.id)}
                      style={{ cursor: 'pointer', opacity: dimmed ? 0.28 : 1, transition: 'opacity 140ms' }}
                    >
                      <rect
                        x={p.x}
                        y={p.y}
                        width={layout.nodeW}
                        height={layout.nodeH}
                        fill={isSel ? '#141213' : '#fbfbf9'}
                        stroke={isSel || isCaller || isCallee ? accent : '#141213'}
                        strokeWidth={isSel ? 2 : 1}
                      />
                      <rect x={p.x} y={p.y} width={4} height={layout.nodeH} fill={accent} />
                      <text
                        x={p.x + 12}
                        y={p.y + 19}
                        fill={isSel ? '#fbfbf9' : '#141213'}
                        style={{ font: '600 11.5px var(--rh-f-mono)' }}
                      >
                        {n.label.slice(0, 21)}
                      </text>
                      <text
                        x={p.x + 12}
                        y={p.y + 36}
                        fill={isSel ? '#b8b4ad' : '#6b6865'}
                        style={{ font: '400 9.5px var(--rh-f-mono)' }}
                      >
                        {meta.label} · {shortRepoName(n.repoName).slice(0, 12)} · {n.inDegree}↓/{n.outDegree}↑
                      </text>
                    </g>
                  );
                })}
              </svg>
            </div>
          )}
        </div>

        <footer className="enlive-arch-legend">
          <span>
            <i style={{ background: '#ff7a1a' }} /> 上游调用方 Callers
          </span>
          <span>
            <i style={{ background: '#2d8a34' }} /> 下游依赖 Callees
          </span>
          <span>┄┄ Feign 跨仓调用</span>
          <span style={{ marginLeft: 'auto' }}>点击任意符号高亮完整影响链</span>
        </footer>
      </div>

      {/* 右侧符号影响半径检视器 */}
      <aside className="enlive-arch-inspector">
        <div className="enlive-bar" style={{ minHeight: 38, background: 'var(--rh-paper)' }}>
          <span className="rh-micro">SYMBOL INSPECTOR</span>
          <span className="enlive-badge is-ink" style={{ marginLeft: 'auto' }}>
            {selected?.kind?.toUpperCase() || '—'}
          </span>
        </div>

        <div className="enlive-scroll" style={{ padding: 14 }}>
          {!selected ? (
            <div className="xp-empty">点击左侧任意源码符号查看上下游调用链与影响半径。</div>
          ) : (
            <div style={{ display: 'grid', gap: 12 }}>
              <div className="rh-card">
                <div className="rh-micro" style={{ marginBottom: 4 }}>
                  {shortRepoName(selected.repoName)} · {selected.lines} LINES
                </div>
                <strong className="rh-mono" style={{ display: 'block', fontSize: 13.5, wordBreak: 'break-all' }}>
                  {selected.symbol}
                </strong>
                <div className="rh-mono" style={{ fontSize: 11, color: 'var(--rh-ink-3)', marginTop: 4, wordBreak: 'break-all' }}>
                  {selected.file}
                </div>
              </div>

              <div>
                <div className="rh-micro" style={{ color: '#c45200', marginBottom: 6 }}>
                  上游调用方 CALLERS ({callers.length})
                </div>
                {callers.length === 0 ? (
                  <div style={{ fontSize: 12, color: 'var(--rh-ink-4)' }}>暂无上游直接调用</div>
                ) : (
                  <div style={{ display: 'grid', gap: 5 }}>
                    {callers.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        className="enlive-card"
                        style={{ padding: '7px 9px', textAlign: 'left', gap: 2 }}
                        onClick={() => setSelectedId(c.id)}
                      >
                        <strong className="rh-mono" style={{ fontSize: 11.5 }}>{c.label}</strong>
                        <small className="rh-mono" style={{ fontSize: 10, color: 'var(--rh-ink-4)' }}>
                          {shortRepoName(c.repoName)} · {c.file}
                        </small>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div>
                <div className="rh-micro" style={{ color: '#2d8a34', marginBottom: 6 }}>
                  下游影响 CALLEES ({callees.length})
                </div>
                {callees.length === 0 ? (
                  <div style={{ fontSize: 12, color: 'var(--rh-ink-4)' }}>暂无下游直接依赖</div>
                ) : (
                  <div style={{ display: 'grid', gap: 5 }}>
                    {callees.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        className="enlive-card"
                        style={{ padding: '7px 9px', textAlign: 'left', gap: 2 }}
                        onClick={() => setSelectedId(c.id)}
                      >
                        <strong className="rh-mono" style={{ fontSize: 11.5 }}>{c.label}</strong>
                        <small className="rh-mono" style={{ fontSize: 10, color: 'var(--rh-ink-4)' }}>
                          {shortRepoName(c.repoName)} · {c.file}
                        </small>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {selected.routes?.length > 0 && (
                <div>
                  <div className="rh-micro" style={{ marginBottom: 5 }}>ROUTES / ENDPOINTS</div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                    {selected.routes.map((rt) => (
                      <code key={rt} className="enlive-badge is-accent">{rt}</code>
                    ))}
                  </div>
                </div>
              )}

              {selected.apiPaths?.length > 0 && (
                <div>
                  <div className="rh-micro" style={{ marginBottom: 5 }}>API CALLS</div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                    {selected.apiPaths.map((ap) => (
                      <code key={ap} className="enlive-badge">{ap}</code>
                    ))}
                  </div>
                </div>
              )}

              {selected.feignTargets?.length > 0 && (
                <div>
                  <div className="rh-micro" style={{ marginBottom: 5 }}>FEIGN TARGETS</div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                    {selected.feignTargets.map((ft) => (
                      <code key={ft} className="enlive-badge is-ok">{ft}</code>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
