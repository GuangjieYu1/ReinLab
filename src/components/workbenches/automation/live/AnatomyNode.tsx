import { memo } from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import {
  LANE_META,
  LANE_OF_KIND,
  type AutoCellTransformStep,
  type AutoNodeSpec,
  type AutoNodeView,
  type AutoSentinelView,
  type AutoTap,
  type AutoTraceRef,
} from '../../../../data/automation-live';

export type LodLevel = 'L0_ARTERIAL' | 'L1_LINEAGE' | 'L2_OSCILLOSCOPE';

export type AnatomyNodeData = {
  spec: AutoNodeSpec;
  view?: AutoNodeView | null;
  beforeView?: AutoNodeView | null;
  nodeIssues?: string[];
  taps: AutoTap[];
  lod: LodLevel;
  pinned: boolean;
  focused: boolean;
  isGhost?: boolean;
  isReplayDiff?: boolean;
  highlightEntity?: string | null;
  traces?: { trace: AutoTraceRef; steps: AutoCellTransformStep[] }[];
  tracesLoading?: boolean;
  onPinToggle: (nodeId: string) => void;
  onOpenSentinel: (nodeId: string, sentinel: AutoSentinelView) => void;
  onOpenTap: (nodeId: string, tapId: string) => void;
  onSelectEntity?: (entityKey: string) => void;
};

const KIND_LABEL: Record<string, string> = {
  source_table: '数据表源',
  source_http: '公开流源',
  source_sys_events: '全平台事件',
  filter: '校验过滤',
  derive: '列派生',
  lookup_baseline: '基线对齐',
  window_agg: '滑动窗口',
  group_agg: '分组汇总',
  rule_eval: '风控规则',
  alert_sink: '站内预警',
  python_sandbox: 'Python 沙箱',
};

const HEALTH_TEXT: Record<string, string> = {
  idle: '待命',
  running: '运行中',
  ok: '正常',
  warning: '预警',
  critical: '越界红灯',
  unknown: '未知',
};

function fmtNum(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return Number.isInteger(v) ? String(v) : v.toFixed(digits);
}

function fmtScalar(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : v.toFixed(2);
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  const s = String(v);
  return s.length > 26 ? `${s.slice(0, 24)}…` : s;
}

function ruleSummary(spec: AutoNodeSpec): string | null {
  const c = spec.config ?? {};
  if (spec.kind === 'rule_eval') {
    const dir = c.direction === 'low' ? '≤' : '≥';
    const pol = c.policy ? `${c.policy.m}/${c.policy.n}` : '';
    return `${c.ruleId ?? spec.id} · ${dir}${c.threshold} (恢复 ${c.recover})${pol ? ` · ${pol}` : ''}`;
  }
  if (spec.kind === 'lookup_baseline') return `基线 ${c.dataset ?? ''} → ${c.as ?? ''}`;
  if (spec.kind === 'window_agg') return `窗口 ${Math.round((c.widthSec ?? 0) / 60)}m / 步 ${Math.round((c.stepSec ?? 0) / 60)}m`;
  if (spec.kind === 'group_agg') return `按键 ${(c.keys ?? []).join(', ') || '全部'}`;
  if (spec.kind === 'source_table') return `表 ${c.dataset ?? ''}`;
  if (spec.kind === 'source_http') return `源 ${c.connector ?? ''}`;
  if (spec.kind === 'derive') {
    const names = Array.isArray(c.assign) ? c.assign.map((a: any) => a?.as?.id).filter(Boolean) : [];
    return names.length ? `计算 ${names.join(', ')}` : null;
  }
  return null;
}

function MiniHistogram({ bins }: { bins: number[] }) {
  if (!bins || bins.length === 0) return null;
  const max = Math.max(1, ...bins);
  return (
    <svg className="an-hist" viewBox="0 0 96 22" aria-label="16 桶数值分布">
      {bins.slice(0, 16).map((b, i) => {
        const h = Math.max(1, Math.round((b / max) * 20));
        return <rect key={i} x={i * 6} y={22 - h} width={4.5} height={h} />;
      })}
    </svg>
  );
}

function MiniTrend({ points }: { points: (number | null)[] }) {
  const valid = points.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  if (valid.length < 2) return null;
  const min = Math.min(...valid);
  const max = Math.max(...valid);
  const span = max - min || 1;
  const coords = points
    .map((v, i) => {
      if (v === null || !Number.isFinite(v)) return null;
      const x = (i / Math.max(1, points.length - 1)) * 68 + 2;
      const y = 18 - ((v - min) / span) * 14;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .filter(Boolean)
    .join(' ');
  return (
    <svg className="an-spark" viewBox="0 0 72 20" aria-label="近 12 次趋势">
      <polyline fill="none" stroke="currentColor" strokeWidth="1.4" points={coords} />
    </svg>
  );
}

function AnatomyNodeComponent({ data }: NodeProps) {
  const d = data as unknown as AnatomyNodeData;
  const { spec, view, beforeView, nodeIssues, taps, lod, pinned, focused, isGhost, isReplayDiff, highlightEntity, traces, tracesLoading } = d;
  const lane = LANE_OF_KIND[spec.kind] ?? 'analyze';
  const laneMeta = LANE_META[lane];
  const health = view?.health && view.health !== 'idle' ? view.health : (beforeView?.health ?? view?.health ?? 'idle');
  const sketch = view?.sketch ?? beforeView?.sketch ?? null;
  const activeSentinels = (view?.sentinels ?? []).filter(s => !s.suppressed && s.count > 0);
  const suppressedSentinels = (view?.sentinels ?? []).filter(s => s.suppressed);
  const showL2Inline = lod === 'L2_OSCILLOSCOPE';
  const showL2Overlay = pinned && lod !== 'L2_OSCILLOSCOPE';
  const summary = ruleSummary(spec);

  const beforeOut = beforeView?.sketch?.outRows;
  const afterOut = sketch?.outRows;
  const deltaRows =
    isReplayDiff && typeof beforeOut === 'number' && typeof afterOut === 'number' && beforeOut !== afterOut
      ? afterOut - beforeOut
      : null;

  return (
    <div
      className="an-node"
      data-lod={lod}
      data-lane={lane}
      data-health={health}
      data-focused={focused || undefined}
      data-pinned={pinned || undefined}
      data-ghost={isGhost || undefined}
    >
      <Handle type="target" position={Position.Left} className="an-handle" />
      <Handle type="source" position={Position.Right} className="an-handle" />

      {/* L0 全景大动脉胶囊 */}
      {lod === 'L0_ARTERIAL' && !showL2Overlay && (
        <div className="an-l0" onClick={() => d.onPinToggle(spec.id)}>
          <div className="an-l0-top">
            <span className="an-lane-code">{laneMeta.no}</span>
            <i className="an-led" data-health={health} />
            <strong className="an-title">{spec.title}</strong>
          </div>
          <div className="an-l0-foot">
            <span>{KIND_LABEL[spec.kind] ?? spec.kind}</span>
            <b>{sketch ? `${sketch.outRows} 行` : '—'}</b>
            {activeSentinels.length > 0 && <em className="an-l0-warn">! {activeSentinels.length}</em>}
          </div>
        </div>
      )}

      {/* L1 结构与血缘仪器卡（L2 全局或单节点钉选时仍保留标准锚点外壳） */}
      {(lod !== 'L0_ARTERIAL' || showL2Overlay) && (
        <div className="an-l1">
          <header className="an-head">
            <span className="an-lane-code">{laneMeta.no}</span>
            <div className="an-head-text">
              <strong title={spec.title}>{spec.title}</strong>
              <small>{KIND_LABEL[spec.kind] ?? spec.kind} · <code>{spec.id}</code></small>
            </div>
            <span className="an-health" data-health={health}>
              <i className="an-led" data-health={health} />
              {HEALTH_TEXT[health] ?? health}
            </span>
          </header>

          {summary && <div className="an-rule-line" title={summary}>{summary}</div>}
          {nodeIssues && nodeIssues.length > 0 && (
            <div className="an-issue-line" title={nodeIssues.join('；')}>
              ! {nodeIssues[0]}
            </div>
          )}

          <div className="an-stats">
            <div className="an-stat-nums">
              <span>入 <b>{sketch ? sketch.inRows : '—'}</b></span>
              <span>出 <b>{sketch ? sketch.outRows : '—'}</b></span>
              {sketch && sketch.rejected > 0 && <span className="is-muted">滤 <b>{sketch.rejected}</b></span>}
              {sketch && sketch.errors > 0 && <span className="is-err">错 <b>{sketch.errors}</b></span>}
              {deltaRows !== null && (
                <span className="an-delta" data-pos={deltaRows > 0 || undefined}>
                  {deltaRows > 0 ? `+${deltaRows}` : deltaRows}
                </span>
              )}
            </div>
            {sketch && (
              <div className="an-viz-row">
                <MiniHistogram bins={sketch.bins} />
                {view?.trend && view.trend.length >= 2 && <MiniTrend points={view.trend} />}
                {sketch.p50 !== null && (
                  <div className="an-quant">
                    <span>P50 {fmtNum(sketch.p50)}</span>
                    <span>P95 {fmtNum(sketch.p95)}</span>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 信息丢失哨兵 & 旁路支管挂件 */}
          <div className="an-attachments">
            {activeSentinels.map((s) => (
              <button
                key={`${s.key.code}:${s.key.field}`}
                type="button"
                className="an-sentinel-btn nodrag nopan"
                onClick={(e) => {
                  e.stopPropagation();
                  d.onOpenSentinel(spec.id, s);
                }}
                title={s.why}
              >
                <span>!</span>
                <b>丢失 {s.count}/{s.denominator}</b>
                <small>{s.key.field}</small>
              </button>
            ))}
            {suppressedSentinels.length > 0 && activeSentinels.length === 0 && (
              <button
                type="button"
                className="an-sentinel-muted nodrag nopan"
                onClick={(e) => {
                  e.stopPropagation();
                  d.onOpenSentinel(spec.id, suppressedSentinels[0]);
                }}
              >
                已忽略 {suppressedSentinels.length} 项提示
              </button>
            )}
            {taps.map((t) => {
              const tv = view?.taps?.find(x => x.id === t.id);
              return (
                <button
                  key={t.id}
                  type="button"
                  className="an-tap-pill nodrag nopan"
                  data-state={tv?.state ?? 'idle'}
                  onClick={(e) => {
                    e.stopPropagation();
                    d.onOpenTap(spec.id, t.id);
                  }}
                >
                  <code>TAP</code>
                  <span>{t.at}</span>
                  <em>{tv?.state ?? '已挂'}</em>
                </button>
              );
            })}
            <button
              type="button"
              className="an-pin-btn nodrag nopan"
              data-on={pinned || undefined}
              onClick={(e) => {
                e.stopPropagation();
                d.onPinToggle(spec.id);
              }}
              title={pinned ? '收起 L2 示波器 (Esc)' : '原地剖开 L2 示波器查看真实数值流'}
            >
              {pinned ? '收起 L2' : '剖开 L2'}
            </button>
          </div>
        </div>
      )}

      {/* L2 示波器微观数值变形层（全图 L2 内联 或 L1 原位悬浮展开，绝不改边锚点） */}
      {(showL2Inline || showL2Overlay) && (
        <div
          className={`an-l2 nodrag nopan nowheel ${showL2Overlay ? 'is-overlay' : 'is-inline'}`}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="an-l2-bar">
            <span>L2 示波器 · 真实数值链</span>
            {highlightEntity && <code className="an-l2-ent">{highlightEntity}</code>}
            {showL2Overlay && (
              <button type="button" onClick={() => d.onPinToggle(spec.id)}>关闭 ×</button>
            )}
          </div>
          {tracesLoading ? (
            <p className="an-l2-empty">正在读取步级真实数值…</p>
          ) : !traces || traces.length === 0 ? (
            <p className="an-l2-empty">该节点暂无微观轨迹（点顶部「试跑」或选择一次运行）</p>
          ) : (
            <div className="an-l2-list">
              {traces.slice(0, 4).map(({ trace, steps }) => {
                const isTarget = highlightEntity && trace.entityKey === highlightEntity;
                const isAlert = trace.tier === 'A' || trace.reasons.some(r => r.includes('hit') || r.includes('alert') || r.includes('error'));
                return (
                  <div
                    key={`${trace.uid}:${trace.entityKey}`}
                    className="an-l2-row"
                    data-tier={trace.tier}
                    data-target={isTarget || undefined}
                    data-alert={isAlert || undefined}
                    onClick={() => d.onSelectEntity?.(trace.entityKey)}
                  >
                    <div className="an-l2-row-h">
                      <span className="an-tier">{trace.tier === 'A' ? 'Tier A 异常' : 'Tier B 样本'}</span>
                      <b>{trace.entityKey || trace.uid.slice(0, 10)}</b>
                      {trace.reasons.length > 0 && <small>{trace.reasons.join(' · ')}</small>}
                    </div>
                    <div className="an-steps-strip">
                      {steps.length === 0 ? (
                        <span className="an-step-chip">直通保持 uid:{trace.uid.slice(0, 8)}</span>
                      ) : (
                        steps.slice(0, 6).map((st, idx) => (
                          <span key={`${st.stepId}:${idx}`} className="an-step-wrap">
                            {idx > 0 && <i className="an-arrow">→</i>}
                            <span
                              className="an-step-chip"
                              data-err={Boolean(st.error) || undefined}
                              data-breach={(st.op === 'rule_eval' && st.result === true) || undefined}
                              title={st.baseline ? `基线键 ${st.baseline.key} @ ${st.baseline.asOf}` : `${st.op}(${st.args.map(fmtScalar).join(', ')})`}
                            >
                              <em>{st.field}</em>
                              <b>{fmtScalar(st.result)}{st.unit ? ` ${st.unit}` : ''}</b>
                              {st.op && st.op !== 'identity' && <small>{st.op}</small>}
                            </span>
                          </span>
                        ))
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export const AnatomyNode = memo(AnatomyNodeComponent);
