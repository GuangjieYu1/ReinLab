import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { AutoNodeSpec, AutomationCockpit } from '../../../../../data/automation-live';
import {
  useNodeXRay,
  useXRayConductor,
  type XRayConductor,
} from '../runtime/xrayConductor';
import { CockpitFrame, type CockpitAttention } from '../theme/CockpitFrame';

export interface FlowNodeCardProps {
  nodeId: string;
  indexNo: string;
  title: string;
  nodeSpec?: AutoNodeSpec;
  attention?: CockpitAttention;
  isSideTap?: boolean;
  tapLabel?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  selected?: boolean;
  conductor?: XRayConductor;
  onClick?: (nodeId: string, shiftKey: boolean) => void;
}

function healthToDot(health: AutomationCockpit.NodeHealth | undefined): string {
  switch (health) {
    case 'critical':
      return 'critical';
    case 'warning':
      return 'warn';
    case 'ok':
    case 'running':
      return 'ok';
    default:
      return 'idle';
  }
}

function statusBadgeLabel(status: AutomationCockpit.StatusLevel): string {
  if (status === 'critical') return 'CRIT';
  if (status === 'warn') return 'WARN';
  return 'OK';
}

function MiniSparkline({ values }: { values: number[] }) {
  if (!values || values.length === 0) {
    return (
      <div className="cp-node-bars" aria-hidden="true">
        {[28, 46, 38, 62, 48, 54].map((h, i) => (
          <i key={i} style={{ height: `${h}%` }} />
        ))}
      </div>
    );
  }
  const slice = values.slice(-10);
  const min = Math.min(...slice);
  const max = Math.max(...slice);
  const span = Math.max(1e-6, max - min);
  return (
    <div className="cp-node-bars" aria-hidden="true">
      {slice.map((v, i) => {
        const pct = Math.max(16, Math.round(((v - min) / span) * 100));
        return <i key={i} style={{ height: `${pct}%` }} data-peak={i === slice.length - 1 || undefined} />;
      })}
    </div>
  );
}

const FlowNodeCard = memo(function FlowNodeCard({
  nodeId,
  indexNo,
  title,
  nodeSpec,
  attention = 'flow',
  isSideTap = false,
  tapLabel,
  x,
  y,
  width,
  height,
  selected = false,
  conductor: explicitConductor,
  onClick,
}: FlowNodeCardProps) {
  const conductor = useXRayConductor(explicitConductor);
  const snap = useNodeXRay(nodeId, conductor);
  const cardRef = useRef<HTMLElement | null>(null);
  const [pulseKey, setPulseKey] = useState(0);
  const prevEntityRef = useRef<string | null>(snap.selectedEntityKey);

  // Visual pulse when selected entity changes in X-Ray mode
  useEffect(() => {
    if (prevEntityRef.current !== snap.selectedEntityKey) {
      prevEntityRef.current = snap.selectedEntityKey;
      setPulseKey(k => k + 1);
    }
  }, [snap.selectedEntityKey]);

  // Imperative DOM-only excitation halo when HydroCanvasEngine liquid front arrives (0 React renders!)
  useEffect(() => {
    let timer: number | null = null;
    const unsub = conductor.subscribeNodeExcite(ev => {
      if (ev.nodeId !== nodeId) return;
      const el = cardRef.current;
      if (!el) return;
      el.setAttribute('data-excited', 'true');
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        el.removeAttribute('data-excited');
        timer = null;
      }, 360);
    });
    return () => {
      unsub();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [conductor, nodeId]);

  const { nodeFrame, entityValue, lod, isHovered, isSelected: storeSelected, selectedEntityKey } = snap;
  const isSelected = Boolean(selected || storeSelected);
  const selectedEntityLabel = useMemo(() => {
    if (!selectedEntityKey) return null;
    const active = conductor.getActiveFrame();
    const hit = active?.entities.find(e => e.entityKey === selectedEntityKey);
    return hit?.label || selectedEntityKey;
  }, [conductor, selectedEntityKey, nodeFrame]);

  const effectiveAttention: CockpitAttention =
    nodeFrame?.health === 'critical' || entityValue?.status === 'critical'
      ? 'critical'
      : attention;

  const healthTone = healthToDot(nodeFrame?.health);
  const rawSummary = nodeFrame?.internals.summary?.trim() || '';
  const hasFriendlySummary =
    Boolean(rawSummary) && !/^(post_output|pre_aggregate|rejected_rows|pre_overwrite|tap[:_])/i.test(rawSummary);
  const displayTitle = isSideTap && hasFriendlySummary ? rawSummary : title;
  const displayTapSub = isSideTap
    ? tapLabel && !/post_output|pre_aggregate|rejected_rows|pre_overwrite/i.test(tapLabel)
      ? tapLabel
      : hasFriendlySummary
        ? rawSummary
        : '旁路冷存'
    : tapLabel;
  const kindTag = isSideTap
    ? 'TAP'
    : (nodeFrame?.internals.kind || nodeSpec?.kind || 'node')
        .replace(/^source_/, '')
        .replace(/_/g, ' ')
        .toUpperCase()
        .slice(0, 10);

  const inRows = nodeFrame?.inRows ?? 0;
  const outRows = nodeFrame?.outRows ?? 0;
  const isCompact = height <= 62;
  const isUltraCompact = height <= 56;
  const isMicroTap = isSideTap && height <= 44;
  const progressPct =
    typeof entityValue?.progress === 'number'
      ? Math.round(Math.max(0, Math.min(1, entityValue.progress)) * 100)
      : inRows > 0
        ? Math.round(Math.max(4, Math.min(100, (outRows / inRows) * 100)))
        : 65;

  return (
    <CockpitFrame
      ref={cardRef}
      variant="card"
      attention={effectiveAttention}
      active={isSelected || isHovered}
      className="cp-flow-node"
      data-lod={lod}
      data-compact={isCompact ? 'true' : undefined}
      data-micro-tap={isMicroTap ? 'true' : undefined}
      data-tap={isSideTap ? 'true' : undefined}
      data-selected={isSelected ? 'true' : undefined}
      data-node-id={nodeId}
      style={{
        left: `${x}px`,
        top: `${y}px`,
        width: `${width}px`,
        height: `${height}px`,
      }}
      onPointerDown={e => {
        if (conductor.getInteractionTool() !== 'marquee' && !e.shiftKey) {
          e.stopPropagation();
        }
      }}
      onMouseEnter={() => conductor.setHoveredNode(nodeId)}
      onMouseLeave={() => {
        if (conductor.getHoveredNode() === nodeId) conductor.setHoveredNode(null);
      }}
      onClick={e => {
        if (conductor.getInteractionTool() === 'marquee') return;
        e.stopPropagation();
        onClick?.(nodeId, e.shiftKey);
      }}
      role="button"
      tabIndex={0}
      onKeyDown={e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onClick?.(nodeId, e.shiftKey);
        }
      }}
    >
      {/* Top progress bar */}
      <div className="cp-node-progress" aria-hidden="true">
        <i style={{ width: `${progressPct}%` }} data-tone={entityValue?.status ?? healthTone} />
      </div>

      {/* Header */}
      <div className="cp-node-head">
        <span className="cp-node-no" data-tone={isSideTap ? 'tap' : healthTone}>
          {isSideTap ? 'TAP' : indexNo}
        </span>
        <span className="cp-node-title" title={displayTitle}>
          {displayTitle}
        </span>
        {lod === 'internals' && !isMicroTap && <span className="cp-node-kind-pill">{kindTag}</span>}
        <span className="cp-node-lamp" data-tone={healthTone} title={`Health: ${nodeFrame?.health ?? 'idle'}`} />
      </div>

      {/* Micro Side-Tap vault (e.g. 104x36px in 15+ node war_room layout) */}
      {isMicroTap ? (
        <div className="cp-micro-tap-row">
          <span className="cp-node-xray-key" title={displayTapSub || displayTitle}>
            {displayTapSub || '旁路冷存'}
          </span>
          <em className="cp-node-xray-badge" data-status="ok">
            冷存
          </em>
        </div>
      ) : (
        <>
          {/* LOD 1: OVERVIEW (远景) */}
          {lod === 'overview' && (
            <div className="cp-node-overview">
              <strong className="cp-node-hero cp-tabular">
                {isSideTap ? displayTapSub || '旁路冷存' : nodeFrame?.heroValue || '—'}
              </strong>
              <span className="cp-node-kind-pill">{kindTag}</span>
            </div>
          )}

          {/* LOD 2: XRAY (中景 · 默认) */}
          {lod === 'xray' && (
            <div className="cp-node-xray-body">
              <div
                key={pulseKey}
                className="cp-node-xray-strip"
                data-status={entityValue?.status ?? 'ok'}
                data-pulsed={pulseKey > 0 ? 'true' : undefined}
              >
                <span className="cp-node-xray-key" title={selectedEntityLabel ?? selectedEntityKey ?? undefined}>
                  {isSideTap
                    ? displayTapSub || '旁路冷存'
                    : selectedEntityLabel
                      ? selectedEntityLabel.slice(0, 14)
                      : nodeFrame?.heroSub || 'FLOW'}
                </span>
                <b className="cp-node-xray-val cp-tabular">
                  {entityValue ? entityValue.display : nodeFrame?.heroValue || '—'}
                </b>
                {entityValue && (
                  <em className="cp-node-xray-badge" data-status={entityValue.status}>
                    {statusBadgeLabel(entityValue.status)}
                  </em>
                )}
              </div>

              {!isUltraCompact && (
                <div className="cp-node-meta-row">
                  <MiniSparkline values={nodeFrame?.sparkline ?? []} />
                  <span className="cp-node-rows cp-tabular">
                    {isSideTap ? 'BYPASS' : `${inRows}→${outRows}`}
                  </span>
                </div>
              )}
            </div>
          )}

          {/* LOD 3: INTERNALS (近景) — compact zero-clipping layout inside box.h */}
          {lod === 'internals' && (
            <div className="cp-node-internals">
              {nodeFrame?.internals.exprPreview ? (
                <code className="cp-node-expr" title={nodeFrame.internals.exprPreview}>
                  {nodeFrame.internals.exprPreview}
                </code>
              ) : (
                <p className="cp-node-summary" title={nodeFrame?.internals.summary || nodeSpec?.inspect || title}>
                  {nodeFrame?.internals.summary || nodeSpec?.inspect || title}
                </p>
              )}
              {!isSideTap && nodeFrame && nodeFrame.internals.sampleKv.length > 0 ? (
                <div className="cp-node-kv">
                  {nodeFrame.internals.sampleKv.slice(0, isCompact ? 1 : 2).map((pair, idx) => (
                    <div key={`${pair.k}-${idx}`} className="cp-node-kv-row" title={`${pair.k}: ${pair.v}`}>
                      <span>{pair.k}</span>
                      <b className="cp-tabular">{pair.v}</b>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="cp-node-kv">
                  <div className="cp-node-kv-row">
                    <span>{isSideTap ? 'VAULT' : 'ROWS'}</span>
                    <b className="cp-tabular">{isSideTap ? tapLabel || 'BYPASS' : `${inRows}→${outRows}`}</b>
                  </div>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </CockpitFrame>
  );
});

export default FlowNodeCard;
