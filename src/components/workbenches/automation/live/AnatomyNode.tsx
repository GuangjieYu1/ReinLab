import { memo, useId } from 'react';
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
    return `${c.ruleId ?? spec.id} ${dir} ${c.threshold} · 恢复 ${c.recover}${pol ? ` · ${pol}` : ''}`;
  }
  if (spec.kind === 'lookup_baseline') return `基线 ${c.dataset ?? ''} → ${c.as ?? ''}`;
  if (spec.kind === 'window_agg') return `窗口 ${Math.round((c.widthSec ?? 0) / 60)}m / 步 ${Math.round((c.stepSec ?? 0) / 60)}m`;
  if (spec.kind === 'group_agg') return `聚合 ${(c.keys ?? []).join(', ') || '全部'}`;
  if (spec.kind === 'source_table') return `数据表 · ${c.dataset ?? ''}`;
  if (spec.kind === 'source_http') return `实时连接器 · ${c.connector ?? ''}`;
  if (spec.kind === 'derive') {
    const names = Array.isArray(c.assign) ? c.assign.map((a: any) => a?.as?.id).filter(Boolean) : [];
    return names.length ? `计算 ${names.join(' · ')}` : null;
  }
  return null;
}

/** Kalman Fable 风格发光环形仪表盘（显示通过率 / 节点活性百分比） */
function RadialGauge({ ratio, health, label }: { ratio: number | null; health: string; label: string }) {
  const r = 17;
  const circ = 2 * Math.PI * r;
  const clamped = ratio === null ? 0 : Math.max(0, Math.min(1, ratio));
  const offset = circ * (1 - clamped);
  const pct = ratio === null ? '—' : `${Math.round(clamped * 100)}%`;

  return (
    <div className="an-gauge" data-health={health} title={label}>
      <svg viewBox="0 0 44 44" aria-label={label}>
        <circle className="an-gauge-track" cx="22" cy="22" r={r} />
        <circle
          className="an-gauge-arc"
          cx="22"
          cy="22"
          r={r}
          strokeDasharray={circ}
          strokeDashoffset={offset}
        />
      </svg>
      <span className="an-gauge-val">{pct}</span>
    </div>
  );
}

/** 柔和渐变填充的平滑面积微图（替代僵硬黑柱，灵感来自 Kalman Fable / MEDUSA-05） */
function SmoothAreaSpark({
  bins,
  trend,
  health,
}: {
  bins: number[];
  trend?: (number | null)[];
  health: string;
}) {
  const gradId = useId().replace(/:/g, '');
  const validTrend = (trend ?? []).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const series = validTrend.length >= 3 ? validTrend : bins.slice(0, 16);
  if (!series || series.length === 0) {
    return (
      <svg className="an-area-svg is-flat" viewBox="0 0 132 36" aria-hidden="true">
        <line x1="2" y1="30" x2="130" y2="30" strokeDasharray="3 3" />
      </svg>
    );
  }

  const max = Math.max(1e-6, ...series);
  const min = Math.min(0, ...series);
  const span = max - min || 1;
  const w = 132;
  const h = 36;
  const padX = 2;
  const padTop = 5;
  const padBot = 3;
  const plotH = h - padTop - padBot;

  const pts = series.map((v, i) => {
    const x = padX + (i / Math.max(1, series.length - 1)) * (w - padX * 2);
    const y = padTop + plotH - ((v - min) / span) * plotH;
    return { x, y, v };
  });

  // 平滑二次贝塞尔插值路径
  let lineD = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const curr = pts[i];
    const next = pts[i + 1];
    const midX = ((curr.x + next.x) / 2).toFixed(1);
    const midY = ((curr.y + next.y) / 2).toFixed(1);
    lineD += ` Q ${curr.x.toFixed(1)} ${curr.y.toFixed(1)} ${midX} ${midY}`;
  }
  const last = pts[pts.length - 1];
  lineD += ` T ${last.x.toFixed(1)} ${last.y.toFixed(1)}`;
  const areaD = `${lineD} L ${last.x.toFixed(1)} ${h} L ${pts[0].x.toFixed(1)} ${h} Z`;

  // 找峰值点高亮
  let peak = pts[0];
  for (const p of pts) if (p.v > peak.v) peak = p;

  return (
    <svg className="an-area-svg" data-health={health} viewBox={`0 0 ${w} ${h}`} aria-label="数值分布曲线">
      <defs>
        <linearGradient id={`g-${gradId}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="currentColor" stopOpacity="0.34" />
          <stop offset="100%" stopColor="currentColor" stopOpacity="0.01" />
        </linearGradient>
      </defs>
      <path className="an-area-fill" d={areaD} fill={`url(#g-${gradId})`} />
      <path className="an-area-line" d={lineD} fill="none" stroke="currentColor" strokeWidth="1.5" />
      {peak.v > 0 && (
        <circle className="an-area-peak" cx={peak.x} cy={peak.y} r="2.2" fill="currentColor" />
      )}
    </svg>
  );
}

function AnatomyNodeComponent({ data }: NodeProps) {
  const d = data as unknown as AnatomyNodeData;
  const {
    spec, view, beforeView, nodeIssues, taps, lod, pinned, focused,
    isGhost, isReplayDiff, highlightEntity, traces, tracesLoading,
  } = d;
  const lane = LANE_OF_KIND[spec.kind] ?? 'analyze';
  const laneMeta = LANE_META[lane];
  const health = view?.health && view.health !== 'idle' ? view.health : (beforeView?.health ?? view?.health ?? 'idle');
  const sketch = view?.sketch ?? beforeView?.sketch ?? null;
  const sentinels = Array.isArray(view?.sentinels) ? view!.sentinels : [];
  const activeSentinels = sentinels.filter(s => !s.suppressed && s.count > 0);
  const suppressedSentinels = sentinels.filter(s => s.suppressed);
  const showL2Inline = lod === 'L2_OSCILLOSCOPE';
  const showL2Overlay = pinned && lod !== 'L2_OSCILLOSCOPE';
  const summary = ruleSummary(spec);

  const beforeOut = beforeView?.sketch?.outRows;
  const afterOut = sketch?.outRows;
  const deltaRows =
    isReplayDiff && typeof beforeOut === 'number' && typeof afterOut === 'number' && beforeOut !== afterOut
      ? afterOut - beforeOut
      : null;

  // 计算环形仪表盘比率：源节点显示活性 100%/0%，其余节点显示 outRows / max(1, inRows)
  const isSource = spec.kind.startsWith('source_');
  const passRatio = !sketch
    ? null
    : isSource
      ? sketch.outRows > 0 ? 1 : 0
      : sketch.inRows > 0
        ? sketch.outRows / sketch.inRows
        : sketch.outRows > 0 ? 1 : 0;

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
            <span className="an-lane-chip">{laneMeta.no}</span>
            <i className="an-orb" data-health={health} />
            <strong className="an-title">{spec.title}</strong>
          </div>
          <div className="an-l0-foot">
            <span className="an-l0-kind">{KIND_LABEL[spec.kind] ?? spec.kind}</span>
            <b className="an-l0-num">{sketch ? `${sketch.outRows}` : '—'}</b>
            {activeSentinels.length > 0 && <em className="an-l0-warn">!{activeSentinels.length}</em>}
          </div>
        </div>
      )}

      {/* L1 活体遥测仪器卡 */}
      {(lod !== 'L0_ARTERIAL' || showL2Overlay) && (
        <div className="an-l1">
          <header className="an-head">
            <span className="an-lane-chip">{laneMeta.no}</span>
            <div className="an-head-text">
              <strong title={spec.title}>{spec.title}</strong>
              <small>{KIND_LABEL[spec.kind] ?? spec.kind} · <code>{spec.id}</code></small>
            </div>
            <span className="an-health" data-health={health}>
              <i className="an-orb" data-health={health} />
              {HEALTH_TEXT[health] ?? health}
            </span>
          </header>

          {/* 核心遥测仪表带：左环形表 + 右平滑面积曲线 */}
          <div className="an-telemetry">
            <RadialGauge
              ratio={passRatio}
              health={health}
              label={isSource ? '源活跃度' : `通过率 ${sketch?.outRows ?? 0}/${sketch?.inRows ?? 0}`}
            />
            <div className="an-spark-col">
              <SmoothAreaSpark
                bins={Array.isArray(sketch?.bins) ? sketch!.bins : []}
                trend={view?.trend}
                health={health}
              />
              <div className="an-stat-strip">
                <span>IN <b>{sketch ? sketch.inRows : '—'}</b></span>
                <span>OUT <b>{sketch ? sketch.outRows : '—'}</b></span>
                {sketch && sketch.rejected > 0 && <span className="is-amber">滤 <b>{sketch.rejected}</b></span>}
                {sketch && sketch.errors > 0 && <span className="is-err">错 <b>{sketch.errors}</b></span>}
                {sketch && sketch.p50 !== null && (
                  <span className="an-p50">P50 <b>{fmtNum(sketch.p50)}</b></span>
                )}
                {deltaRows !== null && (
                  <span className="an-delta" data-pos={deltaRows > 0 || undefined}>
                    {deltaRows > 0 ? `+${deltaRows}` : deltaRows}
                  </span>
                )}
              </div>
            </div>
          </div>

          {summary && <div className="an-rule-line" title={summary}>{summary}</div>}
          {nodeIssues && nodeIssues.length > 0 && (
            <div className="an-issue-line" title={nodeIssues.join('；')}>
              <i className="an-issue-dot" />
              <span>{nodeIssues[0]}</span>
            </div>
          )}

          {/* 底部微交互栏：哨兵黄灯 / 旁路支管 / 剖开 L2 */}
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
                <i className="an-sentinel-pulse" />
                <b>丢 {s.count}/{s.denominator}</b>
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
                已忽略 {suppressedSentinels.length}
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

      {/* L2 示波器微观数值变形层（弹性展开 + 错峰入场，绝不改锚点） */}
      {(showL2Inline || showL2Overlay) && (
        <div
          className={`an-l2 nodrag nopan nowheel ${showL2Overlay ? 'is-overlay' : 'is-inline'}`}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="an-l2-bar">
            <i className="an-orb" data-health={health} />
            <span>L2 示波器 · 真实数值链</span>
            {highlightEntity && <code className="an-l2-ent">{highlightEntity}</code>}
            {showL2Overlay && (
              <button type="button" onClick={() => d.onPinToggle(spec.id)}>ESC ×</button>
            )}
          </div>
          {tracesLoading ? (
            <div className="an-l2-loading">
              <span className="an-orbit-dots"><i /><i /><i /></span>
              <span>读取步级真实数值…</span>
            </div>
          ) : !traces || traces.length === 0 ? (
            <p className="an-l2-empty">该节点暂无微观轨迹（点顶部「沙箱试跑」或切换历史运行）</p>
          ) : (
            <div className="an-l2-list">
              {traces.slice(0, 4).map(({ trace, steps }, rIdx) => {
                const isTarget = highlightEntity && trace.entityKey === highlightEntity;
                const isAlert =
                  trace.tier === 'A' ||
                  trace.reasons.some(r => r.includes('hit') || r.includes('alert') || r.includes('error'));
                return (
                  <div
                    key={`${trace.uid}:${trace.entityKey}`}
                    className="an-l2-row"
                    style={{ animationDelay: `${rIdx * 45}ms` }}
                    data-tier={trace.tier}
                    data-target={isTarget || undefined}
                    data-alert={isAlert || undefined}
                    onClick={() => d.onSelectEntity?.(trace.entityKey)}
                  >
                    <div className="an-l2-row-h">
                      <span className="an-tier">{trace.tier === 'A' ? 'TIER A · 异常' : 'TIER B · 样本'}</span>
                      <b>{trace.entityKey || trace.uid.slice(0, 10)}</b>
                      {trace.reasons.length > 0 && <small>{trace.reasons.join(' · ')}</small>}
                    </div>
                    <div className="an-steps-strip">
                      {steps.length === 0 ? (
                        <span className="an-step-chip">直通保持 uid:{trace.uid.slice(0, 8)}</span>
                      ) : (
                        steps.slice(0, 6).map((st, idx) => (
                          <span
                            key={`${st.stepId}:${idx}`}
                            className="an-step-wrap"
                            style={{ animationDelay: `${idx * 42}ms` }}
                          >
                            {idx > 0 && <i className="an-arrow">→</i>}
                            <span
                              className="an-step-chip"
                              data-err={Boolean(st.error) || undefined}
                              data-breach={(st.op === 'rule_eval' && st.result === true) || undefined}
                              title={
                                st.baseline
                                  ? `基线键 ${st.baseline.key} @ ${st.baseline.asOf}`
                                  : `${st.op}(${st.args.map(fmtScalar).join(', ')})`
                              }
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
