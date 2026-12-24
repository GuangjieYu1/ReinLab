import type { AutomationCockpit } from '../../../../../../data/automation-live';

export interface DistributionHistoHeatProps {
  data: AutomationCockpit.DistHeatData;
  theme: AutomationCockpit.CockpitTheme;
  selectedEntityKey: string | null;
  onSelectEntity?: (entityKey: string) => void;
}

export default function DistributionHistoHeat({
  data,
  theme,
}: DistributionHistoHeatProps) {
  const pal = theme.resolvedPalette;
  const bins = data.bins;

  if (!bins || bins.length === 0) {
    return (
      <div className="cp-dock-empty">
        <span>{data.fieldLabel || '—'}</span>
        <small>暂无分布分桶数据</small>
      </div>
    );
  }

  const useHeatTiles = bins.length <= 6;

  return (
    <div className="cp-dock-body cp-dist-heat">
      <div className="cp-dock-kpi-strip">
        <span className="cp-dist-field">{data.fieldLabel}</span>
        <span className="cp-dist-stats cp-tabular">
          <b>P50</b> {data.p50Label} · <b>P95</b> {data.p95Label}
        </span>
      </div>

      {useHeatTiles ? (
        <div className="cp-heat-grid">
          {bins.map((bin, idx) => {
            const isHot = Boolean(bin.highlighted || data.focusedBinIndex === idx);
            const tone =
              isHot || bin.ratio >= 0.72
                ? pal.statusCritical
                : bin.ratio >= 0.42
                  ? pal.accentPrimary
                  : pal.statusOk;
            return (
              <div
                key={`${bin.label}-${idx}`}
                className="cp-heat-tile"
                data-highlighted={isHot || undefined}
                style={{
                  borderColor: isHot ? tone : pal.borderSubtle,
                  background: `color-mix(in srgb, ${tone} ${Math.round(8 + bin.ratio * 24)}%, ${pal.bgSurface})`,
                }}
              >
                <b className="cp-heat-label">{bin.label}</b>
                <span className="cp-heat-val cp-tabular" style={{ color: tone }}>
                  {bin.count} ({Math.round(bin.ratio * 100)}%)
                </span>
              </div>
            );
          })}
        </div>
      ) : (
        <svg className="cp-dock-svg" viewBox="0 0 300 90" preserveAspectRatio="none">
          <line x1="6" y1="74" x2="294" y2="74" stroke={pal.borderStrong} strokeWidth="1" />
          {(() => {
            const maxRatio = Math.max(0.01, ...bins.map(b => b.ratio));
            const step = 284 / bins.length;
            const barW = Math.max(4, step - 4);
            return bins.map((bin, idx) => {
              const isHot = Boolean(bin.highlighted || data.focusedBinIndex === idx);
              const h = Math.max(4, (bin.ratio / maxRatio) * 60);
              const x = 8 + idx * step;
              const y = 74 - h;
              const fill = isHot
                ? pal.statusCritical
                : idx >= bins.length - 2
                  ? pal.statusWarn
                  : pal.accentPrimary;
              return (
                <g key={`${bin.label}-${idx}`}>
                  <rect
                    className="cp-histo-bar"
                    x={x}
                    y={y}
                    width={barW}
                    height={h}
                    fill={fill}
                    fillOpacity={isHot ? 0.96 : 0.42 + (bin.ratio / maxRatio) * 0.46}
                    stroke={isHot ? pal.textPrimary : 'none'}
                    strokeWidth={isHot ? 1 : 0}
                  />
                  {idx % Math.max(1, Math.ceil(bins.length / 4)) === 0 && (
                    <text
                      x={x + barW / 2}
                      y="86"
                      textAnchor="middle"
                      fontSize="6.8"
                      fill={pal.textMuted}
                      fontFamily="var(--cp-font-mono, monospace)"
                    >
                      {bin.label.slice(0, 8)}
                    </text>
                  )}
                </g>
              );
            });
          })()}
        </svg>
      )}
    </div>
  );
}
