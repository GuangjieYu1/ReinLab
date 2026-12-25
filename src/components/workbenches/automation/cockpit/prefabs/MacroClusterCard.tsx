import { memo, useMemo } from 'react';
import type { AutomationCockpit } from '../../../../../data/automation-live';
import type { MacroClusterMeta } from '../layout/topologyFold';
import {
  useCockpitFrame,
  useSelectedEntity,
  useSelectedNodes,
  type XRayConductor,
} from '../runtime/xrayConductor';
import { CockpitFrame, type CockpitAttention } from '../theme/CockpitFrame';

export interface MacroClusterCardProps {
  cluster: MacroClusterMeta;
  childTitleById: Map<string, string>;
  x: number;
  y: number;
  width: number;
  height: number;
  conductor: XRayConductor;
  onHoverSubsystem: (subsystemId: string | null) => void;
  onExpandSubsystem: (subsystemId: string) => void;
  onSelectSubsystemNodes: (childNodeIds: readonly string[]) => void;
}

const HEALTH_RANK: Record<AutomationCockpit.NodeHealth, number> = {
  unknown: 0,
  idle: 1,
  ok: 2,
  running: 3,
  warning: 4,
  critical: 5,
};

const STATUS_RANK: Record<AutomationCockpit.StatusLevel, number> = {
  ok: 0,
  warn: 1,
  critical: 2,
};

function healthToTone(health: AutomationCockpit.NodeHealth): string {
  if (health === 'critical') return 'critical';
  if (health === 'warning') return 'warn';
  if (health === 'ok' || health === 'running') return 'ok';
  return 'idle';
}

function healthToStatus(health: AutomationCockpit.NodeHealth): AutomationCockpit.StatusLevel {
  if (health === 'critical') return 'critical';
  if (health === 'warning') return 'warn';
  return 'ok';
}

/**
 * Architectural Subsystem Super-Node Chassis (`L0_MACRO` & collapsed peers in `L1_FOCUS`).
 *
 * Subscribes strictly to `useCockpitFrame` + `useSelectedEntity` + `useSelectedNodes`
 * inside this memoized component so live SSE ticks never re-render the parent stage or Canvas.
 */
const MacroClusterCard = memo(function MacroClusterCard({
  cluster,
  childTitleById,
  x,
  y,
  width,
  height,
  conductor,
  onHoverSubsystem,
  onExpandSubsystem,
  onSelectSubsystemNodes,
}: MacroClusterCardProps) {
  const frame = useCockpitFrame(conductor);
  const selectedEntityKey = useSelectedEntity(conductor);
  const selectedNodes = useSelectedNodes(conductor);

  const isSelected = useMemo(() => {
    if (selectedNodes.nodeIds.length === 0 || cluster.childNodeIds.length === 0) return false;
    const selSet = new Set(selectedNodes.nodeIds);
    return cluster.childNodeIds.every(id => selSet.has(id));
  }, [selectedNodes.nodeIds, cluster.childNodeIds]);

  const live = useMemo(() => {
    if (!frame) {
      return {
        childHealths: cluster.childHealths,
        worstHealth: cluster.worstHealth,
        critCount: cluster.critCount,
        warnCount: cluster.warnCount,
        heroValue: cluster.heroValue,
        xraySummary: cluster.xraySummary,
        xrayStatus: cluster.xrayStatus,
      };
    }

    const childHealths: AutomationCockpit.NodeHealth[] = [];
    let worstHealth: AutomationCockpit.NodeHealth = 'ok';
    let critCount = 0;
    let warnCount = 0;
    let aggInRows = 0;
    let aggOutRows = 0;
    let firstSeen = false;
    let salientHero: string | null = null;
    let salientHeroRank = -1;

    let xrayStatus: AutomationCockpit.StatusLevel = 'ok';
    let xrayValueText = '';
    const activeEntityKey = selectedEntityKey || frame.entities[0]?.entityKey || null;
    const entityLabel = activeEntityKey
      ? frame.entities.find(e => e.entityKey === activeEntityKey)?.label || activeEntityKey
      : '';

    for (let i = 0; i < cluster.childNodeIds.length; i++) {
      const nid = cluster.childNodeIds[i];
      const nf = frame.nodeFrames[nid];
      const h: AutomationCockpit.NodeHealth = nf?.health ?? 'idle';
      childHealths.push(h);
      if (HEALTH_RANK[h] > HEALTH_RANK[worstHealth]) worstHealth = h;
      if (h === 'critical') critCount += 1;
      else if (h === 'warning') warnCount += 1;

      if (nf) {
        if (!firstSeen) {
          aggInRows = nf.inRows;
          firstSeen = true;
        }
        aggOutRows = nf.outRows;

        const hv = (nf.heroValue || '').trim();
        if (hv && hv !== '—' && !/^\d+\s*[→>-]\s*\d+$/.test(hv)) {
          const rank = HEALTH_RANK[h] + (/\d/.test(hv) ? 10 : 0);
          if (rank > salientHeroRank) {
            salientHeroRank = rank;
            salientHero = hv;
          }
        }

        if (activeEntityKey && nf.entityValues?.[activeEntityKey]) {
          const ev = nf.entityValues[activeEntityKey];
          if (STATUS_RANK[ev.status] >= STATUS_RANK[xrayStatus]) {
            xrayStatus = ev.status;
            xrayValueText = ev.display || xrayValueText;
          }
        }
      }
    }

    const heroValue =
      salientHero || (firstSeen ? `${aggInRows}→${aggOutRows}` : `${cluster.childNodeIds.length} 节点`);
    const finalXrayStatus =
      STATUS_RANK[xrayStatus] > STATUS_RANK[healthToStatus(worstHealth)]
        ? xrayStatus
        : healthToStatus(worstHealth);
    const xraySummary = entityLabel
      ? xrayValueText
        ? `${entityLabel} · ${xrayValueText}`
        : `${entityLabel} · ${aggInRows}→${aggOutRows}`
      : `${aggInRows}→${aggOutRows} ROWS`;

    return {
      childHealths,
      worstHealth,
      critCount,
      warnCount,
      heroValue,
      xraySummary,
      xrayStatus: finalXrayStatus,
    };
  }, [frame, selectedEntityKey, cluster]);

  const attention: CockpitAttention =
    live.critCount > 0 || live.worstHealth === 'critical' ? 'critical' : 'hero';
  const tapCount = cluster.childTapIds.length;
  const countBadge =
    tapCount > 0
      ? `${cluster.childNodeIds.length}节点+${tapCount}T`
      : `${cluster.childNodeIds.length} 节点`;
  const isTight = height <= 66;

  return (
    <CockpitFrame
      variant="card"
      attention={attention}
      active={isSelected}
      className="cp-macro-card ck-fission-in"
      data-node-id={`macro:${cluster.subsystemId}`}
      data-macro-id={cluster.subsystemId}
      data-subsystem-id={cluster.subsystemId}
      data-selected={isSelected ? 'true' : undefined}
      data-tight={isTight ? 'true' : undefined}
      style={{
        left: `${x}px`,
        top: `${y}px`,
        width: `${width}px`,
        height: `${height}px`,
      }}
      role="button"
      tabIndex={0}
      aria-label={`${cluster.code} ${cluster.title}，${cluster.childNodeIds.length} 个内部节点，双击或下滚剖开`}
      onPointerDown={e => {
        if (conductor.getInteractionTool() !== 'marquee' && !e.shiftKey) {
          e.stopPropagation();
        }
      }}
      onMouseEnter={() => {
        onHoverSubsystem(cluster.subsystemId);
        conductor.setHoveredNode(`macro:${cluster.subsystemId}`);
      }}
      onMouseLeave={() => {
        onHoverSubsystem(null);
        if (conductor.getHoveredNode() === `macro:${cluster.subsystemId}`) {
          conductor.setHoveredNode(null);
        }
      }}
      onClick={e => {
        if (conductor.getInteractionTool() === 'marquee') return;
        e.stopPropagation();
        onSelectSubsystemNodes(cluster.childNodeIds);
      }}
      onDoubleClick={e => {
        e.stopPropagation();
        onExpandSubsystem(cluster.subsystemId);
      }}
      onKeyDown={e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          onExpandSubsystem(cluster.subsystemId);
        } else if (e.key === ' ') {
          e.preventDefault();
          onSelectSubsystemNodes(cluster.childNodeIds);
        }
      }}
    >
      {/* Row 1: Subsystem Header Bar */}
      <div className="cp-macro-head">
        <span className="cp-macro-code" data-tone={healthToTone(live.worstHealth)}>
          {cluster.code}
        </span>
        <strong className="cp-macro-title" title={cluster.title}>
          {cluster.title}
        </strong>
        <span className="cp-macro-count cp-tabular" title={cluster.description || cluster.title}>
          {countBadge}
        </span>
        <button
          type="button"
          className="cp-macro-drill-btn"
          aria-label={`剖开 ${cluster.code} ${cluster.title}`}
          title="点击剖开子系统内部节点"
          onClick={e => {
            e.stopPropagation();
            onExpandSubsystem(cluster.subsystemId);
          }}
        >
          +
        </button>
      </div>

      {/* Row 2: Live Child LED Health Matrix + Aggregated Metric / CRIT Alert */}
      <div className="cp-macro-mid">
        <div className="cp-macro-leds" aria-label="子系统内部节点健康灯阵">
          {cluster.childNodeIds.map((nid, idx) => {
            const h = live.childHealths[idx] ?? 'idle';
            const childName = childTitleById.get(nid) || nid;
            return (
              <span
                key={nid}
                className="cp-macro-led"
                data-tone={healthToTone(h)}
                title={`${childName} · ${h.toUpperCase()}`}
              />
            );
          })}
        </div>
        <div className="cp-macro-metrics">
          {live.critCount > 0 && (
            <span className="cp-macro-crit-badge cp-tabular">{live.critCount} CRIT</span>
          )}
          <strong className="cp-macro-hero cp-tabular" title={live.heroValue}>
            {live.heroValue}
          </strong>
        </div>
      </div>

      {/* Row 3: X-Ray Entity Summary + Drill Hint */}
      <div className="cp-macro-foot">
        <span className="cp-macro-xray" data-status={live.xrayStatus} title={live.xraySummary}>
          {live.xraySummary}
        </span>
        {!isTight && <em className="cp-macro-hint">下滚/双击剖开</em>}
      </div>
    </CockpitFrame>
  );
});

export default MacroClusterCard;
