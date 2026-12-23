import type { AutomationCockpit } from '../../../../../../data/automation-live';

export interface EventLogWaterfallProps {
  data: AutomationCockpit.EventWaterfallData;
  theme: AutomationCockpit.CockpitTheme;
  selectedEntityKey: string | null;
  onSelectEntity?: (entityKey: string) => void;
}

function shortClock(ts: string): string {
  if (!ts) return '--:--:--';
  const match = ts.match(/T(\d{2}:\d{2}:\d{2})/);
  if (match) return match[1];
  return ts.slice(0, 8);
}

export default function EventLogWaterfall({
  data,
  theme,
  selectedEntityKey,
  onSelectEntity,
}: EventLogWaterfallProps) {
  const pal = theme.resolvedPalette;
  const focused = selectedEntityKey ?? data.focusedEntityId ?? null;
  const items = data.items;

  if (!items || items.length === 0) {
    return (
      <div className="cp-dock-empty">
        <span>0 EVT</span>
        <small>暂无实时事件记录</small>
      </div>
    );
  }

  return (
    <div className="cp-dock-body cp-event-waterfall" role="log" aria-live="polite">
      {items.map(item => {
        const isSel = Boolean(focused && item.entityKey && item.entityKey === focused);
        const tagColor =
          item.status === 'critical'
            ? pal.statusCritical
            : item.status === 'warn'
              ? pal.statusWarn
              : pal.statusOk;
        const clickable = Boolean(item.entityKey && onSelectEntity);

        return (
          <div
            key={item.id}
            className="cp-log-row"
            data-status={item.status}
            data-selected={isSel || undefined}
            role={clickable ? 'button' : undefined}
            tabIndex={clickable ? 0 : undefined}
            onClick={() => item.entityKey && onSelectEntity?.(item.entityKey)}
            onKeyDown={e => {
              if (clickable && (e.key === 'Enter' || e.key === ' ')) {
                e.preventDefault();
                item.entityKey && onSelectEntity?.(item.entityKey);
              }
            }}
            title={`${item.title} — ${item.detail}`}
          >
            <time className="cp-log-ts cp-tabular">{shortClock(item.ts)}</time>
            <b className="cp-log-node" style={{ color: tagColor }}>
              [{item.nodeId.slice(0, 8)}]
            </b>
            <span className="cp-log-msg">
              <strong>{item.title}</strong>
              {item.detail ? ` · ${item.detail}` : ''}
            </span>
            {item.metricLabel && (
              <em className="cp-log-metric cp-tabular" style={{ color: tagColor }}>
                {item.metricLabel}
              </em>
            )}
          </div>
        );
      })}
    </div>
  );
}
