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
  onClick?: (nodeId: string) => void;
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

  const { nodeFrame, entityValue, lod, isHovered, selectedEntityKey } = snap;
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
  const kindTag = isSideTap
    ? 'TAP'
    : (nodeFrame?.internals.kind || nodeSpec?.kind || 'node')
        .replace(/^source_/, '')
        .replace(/_/g, ' ')
        .toUpperCase()
        .slice(0, 10);

  const inRows = nodeFrame?.inRows ?? 0;
  const outRows = nodeFrame?.outRows ?? 0;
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
      active={selected || isHovered}
      className="cp-flow-node"
      data-lod={lod}
      data-tap={isSideTap ? 'true' : undefined}
      data-node-id={nodeId}
      style={{
        left: `${x}px`,
        top: `${y}px`,
        width: `${width}px`,
        height: `${height}px`,
      }}
      onMouseEnter={() => conductor.setHoveredNode(nodeId)}
      onMouseLeave={() => {
        if (conductor.getHoveredNode() === nodeId) conductor.setHoveredNode(null);
      }}
      onClick={() => onClick?.(nodeId)}
      role="button"
      tabIndex={0}
      onKeyDown={e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onClick?.(nodeId);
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
        <span className="cp-node-title" title={title}>
          {title}
        </span>
        {lod === 'internals' && <span className="cp-node-kind-pill">{kindTag}</span>}
        <span className="cp-node-lamp" data-tone={healthTone} title={`Health: ${nodeFrame?.health ?? 'idle'}`} />
      </div>

      {/* LOD 1: OVERVIEW (远景) */}
      {lod === 'overview' && (
        <div className="cp-node-overview">
          <strong className="cp-node-hero cp-tabular">
            {isSideTap ? tapLabel || nodeFrame?.heroValue || 'ARCHIVE' : nodeFrame?.heroValue || '—'}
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
                ? tapLabel || 'SIDE-TAP VAULT'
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

          <div className="cp-node-meta-row">
            <MiniSparkline values={nodeFrame?.sparkline ?? []} />
            <span className="cp-node-rows cp-tabular">
              {isSideTap ? 'BYPASS' : `${inRows}→${outRows}`}
            </span>
          </div>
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
          {nodeFrame && nodeFrame.internals.sampleKv.length > 0 ? (
            <div className="cp-node-kv">
              {nodeFrame.internals.sampleKv.slice(0, 2).map((pair, idx) => (
                <div key={`${pair.k}-${idx}`} className="cp-node-kv-row" title={`${pair.k}: ${pair.v}`}>
                  <span>{pair.k}</span>
                  <b className="cp-tabular">{pair.v}</b>
                </div>
              ))}
            </div>
          ) : (
            <div className="cp-node-kv">
              <div className="cp-node-kv-row">
                <span>ROWS</span>
                <b className="cp-tabular">{inRows}→{outRows}</b>
              </div>
            </div>
          )}
        </div>
      )}
    </CockpitFrame>
  );
});

export default FlowNodeCard;
