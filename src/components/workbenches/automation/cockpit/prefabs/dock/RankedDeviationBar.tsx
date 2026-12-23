import type { AutomationCockpit } from '../../../../../../data/automation-live';

export interface RankedDeviationBarProps {
  data: AutomationCockpit.RankedDeviationData;
  theme: AutomationCockpit.CockpitTheme;
  selectedEntityKey: string | null;
  onSelectEntity?: (entityKey: string) => void;
}

function barColor(status: AutomationCockpit.StatusLevel, pal: AutomationCockpit.ResolvedPalette): string {
  if (status === 'critical') return pal.statusCritical;
  if (status === 'warn') return pal.statusWarn;
  return pal.accentPrimary;
}

export default function RankedDeviationBar({
  data,
  theme,
  selectedEntityKey,
  onSelectEntity,
}: RankedDeviationBarProps) {
  const pal = theme.resolvedPalette;
  const focused = selectedEntityKey ?? data.focusedEntityId ?? null;
  const items = data.items;

  if (!items || items.length === 0) {
    return (
      <div className="cp-dock-empty">
        <span>—</span>
        <small>暂无排行偏差数据</small>
      </div>
    );
  }

  const maxAbs =
    data.maxAbsDeviation > 0
      ? data.maxAbsDeviation
      : Math.max(1, ...items.map(it => Math.abs(it.deviation || it.value)));

  const topItems = items.slice(0, 5);
  const pinnedItem =
    focused !== null && !topItems.some(it => it.entityKey === focused)
      ? items.find(it => it.entityKey === focused) ?? null
      : null;

  const renderRow = (item: AutomationCockpit.RankedDeviationItem, pinned = false) => {
    const isSel = focused !== null && item.entityKey === focused;
    const mag = Math.abs(item.deviation) > 0 ? Math.abs(item.deviation) : Math.abs(item.value);
    const pct = Math.max(6, Math.min(100, (mag / maxAbs) * 100));
    const fill = barColor(item.status, pal);

    return (
      <button
        key={`${pinned ? 'pin-' : ''}${item.id}`}
        type="button"
        className="cp-ranked-row"
        data-selected={isSel || undefined}
        data-pinned={pinned || undefined}
        data-status={item.status}
        onClick={() => onSelectEntity?.(item.entityKey)}
        title={item.sublabel ? `${item.label} · ${item.sublabel}` : item.label}
      >
        <span className="cp-ranked-label">{item.label}</span>
        <span className="cp-ranked-track" aria-hidden="true">
          <i
            className="cp-ranked-fill"
            style={{
              width: `${pct.toFixed(1)}%`,
              background: fill,
            }}
          />
        </span>
        <b className="cp-ranked-val cp-tabular" style={{ color: item.status === 'ok' ? pal.textPrimary : fill }}>
          {item.formattedValue}
        </b>
      </button>
    );
  };

  return (
    <div className="cp-dock-body cp-ranked-list" role="list">
      {topItems.map(item => renderRow(item))}
      {pinnedItem && (
        <>
          <div className="cp-ranked-pinned-divider" aria-hidden="true" />
          {renderRow(pinnedItem, true)}
        </>
      )}
    </div>
  );
}
