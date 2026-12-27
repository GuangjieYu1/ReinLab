/**
 * Pure SVG Chart Renderer for OpenMAIC DSL `PPTChartElement`.
 * Supports all 8 chart types without external chart dependencies:
 *   column | bar | line | area | pie | ring | radar | scatter
 */

export interface SlideChartData {
  labels?: string[];
  legends?: string[];
  series?: number[][];
}

export interface SlideChartOptions {
  lineSmooth?: boolean;
  stack?: boolean;
  percentStack?: boolean;
}

export interface SlideChartElementLike {
  id?: string;
  width?: number;
  height?: number;
  chartType?: string;
  data?: SlideChartData;
  options?: SlideChartOptions;
  themeColors?: string[];
  fill?: string;
  textColor?: string;
  lineColor?: string;
  outline?: { style?: string; width?: number; color?: string };
}

const DEFAULT_PALETTE = [
  '#d95d1e', // Rhine accent orange
  '#2563eb', // Cobalt ink
  '#0f766e', // Deep teal
  '#b45309', // Amber ochre
  '#7c3aed', // Indigo plum
  '#be123c', // Crimson
  '#475569', // Slate
];

function escXml(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtNum(v: number): string {
  if (!Number.isFinite(v)) return '0';
  const abs = Math.abs(v);
  if (abs >= 1_000_000) return `${(v / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (abs >= 10_000) return `${(v / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  if (Number.isInteger(v)) return String(v);
  return Number(v.toFixed(2)).toString();
}

function truncLabel(s: string, maxLen: number): string {
  const clean = String(s ?? '').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1))}…`;
}

function niceScale(minVal: number, maxVal: number, ticks = 4): { min: number; max: number; step: number } {
  let lo = Math.min(0, minVal);
  let hi = Math.max(0, maxVal);
  if (lo === hi) {
    hi = lo === 0 ? 10 : lo + Math.abs(lo) * 0.2 || 1;
  }
  const rawStep = (hi - lo) / Math.max(1, ticks);
  const mag = Math.pow(10, Math.floor(Math.log10(Math.abs(rawStep) || 1)));
  const norm = rawStep / mag;
  const niceNorm = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  const step = niceNorm * mag;
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;
  if (lo === hi) hi = lo + step;
  return { min: lo, max: hi, step };
}

function normalizeSeries(data?: SlideChartData): { labels: string[]; legends: string[]; series: number[][] } {
  const rawSeries = Array.isArray(data?.series) ? data!.series : [];
  const series: number[][] = rawSeries
    .filter((row) => Array.isArray(row))
    .map((row) => row.map((v) => (Number.isFinite(Number(v)) ? Number(v) : 0)));
  const maxCols = series.reduce((m, r) => Math.max(m, r.length), 0);
  const labels = Array.isArray(data?.labels) && data!.labels.length
    ? data!.labels.map((x) => String(x ?? ''))
    : Array.from({ length: maxCols }, (_, i) => `项 ${i + 1}`);
  const legends = Array.isArray(data?.legends) && data!.legends.length
    ? data!.legends.map((x) => String(x ?? ''))
    : series.map((_, i) => `系列 ${i + 1}`);
  return { labels, legends, series };
}

function smoothPath(pts: Array<[number, number]>): string {
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M ${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)}`;
  if (pts.length === 2) {
    return `M ${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)} L ${pts[1][0].toFixed(1)} ${pts[1][1].toFixed(1)}`;
  }
  let d = `M ${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    const cp1x = p1[0] + (p2[0] - p0[0]) / 6;
    const cp1y = p1[1] + (p2[1] - p0[1]) / 6;
    const cp2x = p2[0] - (p3[0] - p1[0]) / 6;
    const cp2y = p2[1] - (p3[1] - p1[1]) / 6;
    d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2[0].toFixed(1)} ${p2[1].toFixed(1)}`;
  }
  return d;
}

function linearPath(pts: Array<[number, number]>): string {
  return pts
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${p[0].toFixed(1)} ${p[1].toFixed(1)}`)
    .join(' ');
}

function legendRowSvg(
  legends: string[],
  colors: string[],
  W: number,
  y: number,
  textColor: string,
): string {
  const items = legends.slice(0, 8);
  if (!items.length) return '';
  const itemW = Math.min(115, Math.max(58, (W - 24) / items.length));
  const totalW = itemW * items.length;
  const startX = Math.max(12, (W - totalW) / 2);
  return items
    .map((name, i) => {
      const x = startX + i * itemW;
      const col = colors[i % colors.length];
      return `<g transform="translate(${x.toFixed(1)},${y.toFixed(1)})">
        <rect x="0" y="-8" width="9" height="9" rx="2" fill="${escXml(col)}"/>
        <text x="13" y="0" font-size="10.5" fill="${escXml(textColor)}" font-family="system-ui, sans-serif">${escXml(truncLabel(name, 10))}</text>
      </g>`;
    })
    .join('');
}

export function renderChartSvg(el: SlideChartElementLike, uidPrefix: string): string {
  const W = Math.max(180, Math.round(Number(el.width) || 420));
  const H = Math.max(130, Math.round(Number(el.height) || 260));
  const chartType = String(el.chartType || 'column').toLowerCase();
  const { labels, legends, series } = normalizeSeries(el.data);
  const colors = Array.isArray(el.themeColors) && el.themeColors.length
    ? el.themeColors.map((c) => String(c || '#d95d1e'))
    : DEFAULT_PALETTE;
  const textColor = el.textColor || '#334155';
  const gridColor = el.lineColor || 'rgba(100,116,139,0.22)';
  const bgFill = el.fill && el.fill !== 'transparent' ? el.fill : 'transparent';
  const showLegend = legends.length > 1 || chartType === 'pie' || chartType === 'ring';

  if (!series.length || !series.some((r) => r.length > 0)) {
    return `<div class="curr-chart-fallback">
      <b>图表（${escXml(chartType)}）</b>
      <span>暂无可绘制数据序列</span>
    </div>`;
  }

  const opts = el.options || {};
  const stacked = !!opts.stack || !!opts.percentStack;
  const percentStack = !!opts.percentStack;

  // Pie / Ring
  if (chartType === 'pie' || chartType === 'ring') {
    const rawVals = series[0] || [];
    const total = rawVals.reduce((s, v) => s + Math.max(0, v), 0);
    if (total <= 0) {
      return `<div class="curr-chart-fallback"><b>饼图</b><span>数据总和为 0</span></div>`;
    }
    const legendArea = W >= 320 ? Math.min(145, W * 0.36) : 0;
    const cx = legendArea ? (W - legendArea) / 2 : W / 2;
    const cy = H / 2;
    const outerR = Math.max(24, Math.min((W - legendArea) * 0.42, H * 0.42));
    const innerR = chartType === 'ring' ? outerR * 0.54 : 0;
    let angle = -Math.PI / 2;
    const slices: string[] = [];
    const legendLines: string[] = [];

    rawVals.forEach((raw, i) => {
      const val = Math.max(0, raw);
      const frac = val / total;
      const sweep = frac * Math.PI * 2;
      const col = colors[i % colors.length];
      const lbl = labels[i] ?? `项 ${i + 1}`;
      if (sweep > 0.001) {
        if (frac >= 0.9999) {
          slices.push(
            `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${outerR.toFixed(1)}" fill="${escXml(col)}"/>` +
              (innerR > 0 ? `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${innerR.toFixed(1)}" fill="${bgFill === 'transparent' ? '#ffffff' : escXml(bgFill)}"/>` : ''),
          );
        } else {
          const a1 = angle;
          const a2 = angle + sweep;
          const large = sweep > Math.PI ? 1 : 0;
          const x1 = cx + outerR * Math.cos(a1);
          const y1 = cy + outerR * Math.sin(a1);
          const x2 = cx + outerR * Math.cos(a2);
          const y2 = cy + outerR * Math.sin(a2);
          let d: string;
          if (innerR > 0) {
            const ix1 = cx + innerR * Math.cos(a2);
            const iy1 = cy + innerR * Math.sin(a2);
            const ix2 = cx + innerR * Math.cos(a1);
            const iy2 = cy + innerR * Math.sin(a1);
            d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} A ${outerR.toFixed(1)} ${outerR.toFixed(1)} 0 ${large} 1 ${x2.toFixed(1)} ${y2.toFixed(1)} L ${ix1.toFixed(1)} ${iy1.toFixed(1)} A ${innerR.toFixed(1)} ${innerR.toFixed(1)} 0 ${large} 0 ${ix2.toFixed(1)} ${iy2.toFixed(1)} Z`;
          } else {
            d = `M ${cx.toFixed(1)} ${cy.toFixed(1)} L ${x1.toFixed(1)} ${y1.toFixed(1)} A ${outerR.toFixed(1)} ${outerR.toFixed(1)} 0 ${large} 1 ${x2.toFixed(1)} ${y2.toFixed(1)} Z`;
          }
          slices.push(`<path d="${d}" fill="${escXml(col)}" stroke="#ffffff" stroke-width="1.2"/>`);
          if (frac >= 0.08) {
            const mid = a1 + sweep / 2;
            const lr = innerR > 0 ? (innerR + outerR) / 2 : outerR * 0.64;
            const lx = cx + lr * Math.cos(mid);
            const ly = cy + lr * Math.sin(mid);
            slices.push(
              `<text x="${lx.toFixed(1)}" y="${(ly + 3.5).toFixed(1)}" text-anchor="middle" font-size="10.5" font-weight="600" fill="#ffffff">${Math.round(frac * 100)}%</text>`,
            );
          }
        }
      }
      if (legendArea && i < 8) {
        const ly = Math.max(18, (H - Math.min(rawVals.length, 8) * 20) / 2) + i * 20;
        const lx = W - legendArea + 8;
        legendLines.push(
          `<g transform="translate(${lx.toFixed(1)},${ly.toFixed(1)})">
            <rect x="0" y="-8" width="9" height="9" rx="2" fill="${escXml(col)}"/>
            <text x="14" y="0" font-size="10.5" fill="${escXml(textColor)}">${escXml(truncLabel(lbl, 9))} (${Math.round(frac * 100)}%)</text>
          </g>`,
        );
      }
      angle += sweep;
    });

    return `<svg class="curr-chart-svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
      ${bgFill !== 'transparent' ? `<rect x="0" y="0" width="${W}" height="${H}" fill="${escXml(bgFill)}" rx="4"/>` : ''}
      ${slices.join('')}
      ${legendLines.join('')}
    </svg>`;
  }

  // Radar
  if (chartType === 'radar') {
    const count = Math.max(3, labels.length);
    const maxVal = Math.max(
      1,
      ...series.flatMap((row) => row.map((v) => Math.abs(v))),
    );
    const topPad = showLegend ? 26 : 12;
    const cx = W / 2;
    const cy = topPad + (H - topPad) / 2;
    const R = Math.max(28, Math.min(W, H - topPad) * 0.34);
    const rings = [0.25, 0.5, 0.75, 1];
    const gridParts: string[] = [];
    for (const r of rings) {
      const pts: Array<[number, number]> = [];
      for (let i = 0; i < count; i++) {
        const a = -Math.PI / 2 + (i * Math.PI * 2) / count;
        pts.push([cx + R * r * Math.cos(a), cy + R * r * Math.sin(a)]);
      }
      gridParts.push(`<polygon points="${pts.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ')}" fill="none" stroke="${escXml(gridColor)}" stroke-width="1"/>`);
    }
    for (let i = 0; i < count; i++) {
      const a = -Math.PI / 2 + (i * Math.PI * 2) / count;
      const x = cx + R * Math.cos(a);
      const y = cy + R * Math.sin(a);
      const lx = cx + (R + 14) * Math.cos(a);
      const ly = cy + (R + 14) * Math.sin(a);
      const anchor = Math.abs(Math.cos(a)) < 0.2 ? 'middle' : Math.cos(a) > 0 ? 'start' : 'end';
      gridParts.push(`<line x1="${cx.toFixed(1)}" y1="${cy.toFixed(1)}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" stroke="${escXml(gridColor)}" stroke-width="1"/>`);
      gridParts.push(`<text x="${lx.toFixed(1)}" y="${(ly + 3.5).toFixed(1)}" text-anchor="${anchor}" font-size="10" fill="${escXml(textColor)}">${escXml(truncLabel(labels[i] ?? '', 8))}</text>`);
    }
    const polys = series.map((row, si) => {
      const col = colors[si % colors.length];
      const pts: Array<[number, number]> = [];
      for (let i = 0; i < count; i++) {
        const v = Math.max(0, row[i] ?? 0) / maxVal;
        const a = -Math.PI / 2 + (i * Math.PI * 2) / count;
        pts.push([cx + R * v * Math.cos(a), cy + R * v * Math.sin(a)]);
      }
      return `<polygon points="${pts.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ')}" fill="${escXml(col)}" fill-opacity="0.22" stroke="${escXml(col)}" stroke-width="2"/>`;
    });
    return `<svg class="curr-chart-svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
      ${bgFill !== 'transparent' ? `<rect x="0" y="0" width="${W}" height="${H}" fill="${escXml(bgFill)}" rx="4"/>` : ''}
      ${showLegend ? legendRowSvg(legends, colors, W, 16, textColor) : ''}
      ${gridParts.join('')}
      ${polys.join('')}
    </svg>`;
  }

  // Horizontal Bar
  const padTop = showLegend ? 30 : 14;
  const padRight = 18;
  const padBottom = 32;
  const padLeft = chartType === 'bar' ? Math.min(108, Math.max(58, W * 0.22)) : 46;
  const plotW = Math.max(60, W - padLeft - padRight);
  const plotH = Math.max(50, H - padTop - padBottom);
  const catCount = Math.max(1, labels.length);

  // Compute scale
  let minVal = 0;
  let maxVal = 0;
  if (stacked && !percentStack) {
    for (let ci = 0; ci < catCount; ci++) {
      let pos = 0;
      let neg = 0;
      for (const row of series) {
        const v = row[ci] ?? 0;
        if (v >= 0) pos += v;
        else neg += v;
      }
      maxVal = Math.max(maxVal, pos);
      minVal = Math.min(minVal, neg);
    }
  } else if (percentStack) {
    minVal = 0;
    maxVal = 100;
  } else {
    for (const row of series) {
      for (const v of row) {
        if (v > maxVal) maxVal = v;
        if (v < minVal) minVal = v;
      }
    }
  }
  const scale = percentStack ? { min: 0, max: 100, step: 25 } : niceScale(minVal, maxVal, 4);
  const span = Math.max(1e-9, scale.max - scale.min);

  if (chartType === 'bar') {
    const xOf = (v: number) => padLeft + ((v - scale.min) / span) * plotW;
    const zeroX = xOf(0);
    const groupH = plotH / catCount;
    const parts: string[] = [];

    for (let v = scale.min; v <= scale.max + scale.step * 0.01; v += scale.step) {
      const x = xOf(v);
      parts.push(`<line x1="${x.toFixed(1)}" y1="${padTop}" x2="${x.toFixed(1)}" y2="${(padTop + plotH).toFixed(1)}" stroke="${escXml(gridColor)}" stroke-width="1"/>`);
      parts.push(`<text x="${x.toFixed(1)}" y="${(padTop + plotH + 15).toFixed(1)}" text-anchor="middle" font-size="10" fill="${escXml(textColor)}">${escXml(percentStack ? `${Math.round(v)}%` : fmtNum(v))}</text>`);
    }
    parts.push(`<line x1="${zeroX.toFixed(1)}" y1="${padTop}" x2="${zeroX.toFixed(1)}" y2="${(padTop + plotH).toFixed(1)}" stroke="${escXml(textColor)}" stroke-opacity="0.45" stroke-width="1.2"/>`);

    for (let ci = 0; ci < catCount; ci++) {
      const gy = padTop + ci * groupH;
      parts.push(`<text x="${(padLeft - 6).toFixed(1)}" y="${(gy + groupH / 2 + 3.5).toFixed(1)}" text-anchor="end" font-size="10.5" fill="${escXml(textColor)}">${escXml(truncLabel(labels[ci] ?? '', 10))}</text>`);
      if (stacked) {
        const bh = Math.max(4, groupH * 0.56);
        const by = gy + (groupH - bh) / 2;
        const catSum = percentStack ? series.reduce((s, r) => s + Math.abs(r[ci] ?? 0), 0) || 1 : 1;
        let posAcc = 0;
        let negAcc = 0;
        series.forEach((row, si) => {
          const raw = row[ci] ?? 0;
          const v = percentStack ? (Math.abs(raw) / catSum) * 100 : raw;
          const x1 = v >= 0 ? xOf(posAcc) : xOf(negAcc + v);
          const x2 = v >= 0 ? xOf(posAcc + v) : xOf(negAcc);
          if (v >= 0) posAcc += v;
          else negAcc += v;
          parts.push(`<rect x="${Math.min(x1, x2).toFixed(1)}" y="${by.toFixed(1)}" width="${Math.max(1, Math.abs(x2 - x1)).toFixed(1)}" height="${bh.toFixed(1)}" rx="2" fill="${escXml(colors[si % colors.length])}"/>`);
        });
      } else {
        const innerH = groupH * 0.68;
        const bh = Math.max(3, innerH / Math.max(1, series.length) - 2);
        const baseY = gy + (groupH - innerH) / 2;
        series.forEach((row, si) => {
          const v = row[ci] ?? 0;
          const x1 = Math.min(zeroX, xOf(v));
          const x2 = Math.max(zeroX, xOf(v));
          const by = baseY + si * (bh + 2);
          parts.push(`<rect x="${x1.toFixed(1)}" y="${by.toFixed(1)}" width="${Math.max(1.5, x2 - x1).toFixed(1)}" height="${bh.toFixed(1)}" rx="2" fill="${escXml(colors[si % colors.length])}"/>`);
        });
      }
    }

    return `<svg class="curr-chart-svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
      ${bgFill !== 'transparent' ? `<rect x="0" y="0" width="${W}" height="${H}" fill="${escXml(bgFill)}" rx="4"/>` : ''}
      ${showLegend ? legendRowSvg(legends, colors, W, 17, textColor) : ''}
      ${parts.join('')}
    </svg>`;
  }

  // Vertical axes: column / line / area / scatter
  const yOf = (v: number) => padTop + plotH - ((v - scale.min) / span) * plotH;
  const zeroY = yOf(0);
  const groupW = plotW / catCount;
  const parts: string[] = [];
  const defs: string[] = [];

  for (let v = scale.min; v <= scale.max + scale.step * 0.01; v += scale.step) {
    const y = yOf(v);
    parts.push(`<line x1="${padLeft}" y1="${y.toFixed(1)}" x2="${(padLeft + plotW).toFixed(1)}" y2="${y.toFixed(1)}" stroke="${escXml(gridColor)}" stroke-width="1"/>`);
    parts.push(`<text x="${(padLeft - 6).toFixed(1)}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" font-size="10" fill="${escXml(textColor)}">${escXml(percentStack ? `${Math.round(v)}%` : fmtNum(v))}</text>`);
  }
  parts.push(`<line x1="${padLeft}" y1="${zeroY.toFixed(1)}" x2="${(padLeft + plotW).toFixed(1)}" y2="${zeroY.toFixed(1)}" stroke="${escXml(textColor)}" stroke-opacity="0.45" stroke-width="1.2"/>`);

  const maxLblChars = catCount > 8 ? 5 : catCount > 5 ? 7 : 10;
  for (let ci = 0; ci < catCount; ci++) {
    const cx = padLeft + (ci + 0.5) * groupW;
    parts.push(`<text x="${cx.toFixed(1)}" y="${(padTop + plotH + 16).toFixed(1)}" text-anchor="middle" font-size="10" fill="${escXml(textColor)}">${escXml(truncLabel(labels[ci] ?? '', maxLblChars))}</text>`);
  }

  if (chartType === 'line' || chartType === 'area' || chartType === 'scatter') {
    series.forEach((row, si) => {
      const col = colors[si % colors.length];
      const pts: Array<[number, number]> = [];
      for (let ci = 0; ci < catCount; ci++) {
        if (ci >= row.length) break;
        const cx = padLeft + (ci + 0.5) * groupW;
        pts.push([cx, yOf(row[ci] ?? 0)]);
      }
      if (!pts.length) return;
      if (chartType !== 'scatter') {
        const pathD = opts.lineSmooth ? smoothPath(pts) : linearPath(pts);
        if (chartType === 'area') {
          const gid = `${uidPrefix}-area-${si}`;
          defs.push(`<linearGradient id="${escXml(gid)}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${escXml(col)}" stop-opacity="0.34"/><stop offset="100%" stop-color="${escXml(col)}" stop-opacity="0.03"/></linearGradient>`);
          const last = pts[pts.length - 1];
          const first = pts[0];
          parts.push(`<path d="${pathD} L ${last[0].toFixed(1)} ${zeroY.toFixed(1)} L ${first[0].toFixed(1)} ${zeroY.toFixed(1)} Z" fill="url(#${escXml(gid)})"/>`);
        }
        parts.push(`<path d="${pathD}" fill="none" stroke="${escXml(col)}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>`);
      }
      const r = chartType === 'scatter' ? 4.5 : 3.2;
      for (const [px, py] of pts) {
        parts.push(`<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="${r}" fill="${escXml(col)}" stroke="#ffffff" stroke-width="1.2"/>`);
      }
    });
  } else {
    // Column (default)
    for (let ci = 0; ci < catCount; ci++) {
      const gx = padLeft + ci * groupW;
      if (stacked) {
        const bw = Math.max(6, Math.min(48, groupW * 0.54));
        const bx = gx + (groupW - bw) / 2;
        const catSum = percentStack ? series.reduce((s, r) => s + Math.abs(r[ci] ?? 0), 0) || 1 : 1;
        let posAcc = 0;
        let negAcc = 0;
        series.forEach((row, si) => {
          const raw = row[ci] ?? 0;
          const v = percentStack ? (Math.abs(raw) / catSum) * 100 : raw;
          const y1 = v >= 0 ? yOf(posAcc + v) : yOf(negAcc);
          const y2 = v >= 0 ? yOf(posAcc) : yOf(negAcc + v);
          if (v >= 0) posAcc += v;
          else negAcc += v;
          parts.push(`<rect x="${bx.toFixed(1)}" y="${Math.min(y1, y2).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(1, Math.abs(y2 - y1)).toFixed(1)}" rx="2" fill="${escXml(colors[si % colors.length])}"/>`);
        });
      } else {
        const innerW = Math.min(groupW * 0.72, series.length * 36);
        const bw = Math.max(4, innerW / Math.max(1, series.length) - 2);
        const baseX = gx + (groupW - innerW) / 2;
        series.forEach((row, si) => {
          const v = row[ci] ?? 0;
          const y1 = Math.min(zeroY, yOf(v));
          const y2 = Math.max(zeroY, yOf(v));
          const bx = baseX + si * (bw + 2);
          parts.push(`<rect x="${bx.toFixed(1)}" y="${y1.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(1.5, y2 - y1).toFixed(1)}" rx="2" fill="${escXml(colors[si % colors.length])}"/>`);
          if (series.length <= 2 && catCount <= 7 && Math.abs(y2 - y1) >= 14) {
            const ty = v >= 0 ? y1 - 4 : y2 + 11;
            parts.push(`<text x="${(bx + bw / 2).toFixed(1)}" y="${ty.toFixed(1)}" text-anchor="middle" font-size="9.5" fill="${escXml(textColor)}">${escXml(fmtNum(v))}</text>`);
          }
        });
      }
    }
  }

  return `<svg class="curr-chart-svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
    ${defs.length ? `<defs>${defs.join('')}</defs>` : ''}
    ${bgFill !== 'transparent' ? `<rect x="0" y="0" width="${W}" height="${H}" fill="${escXml(bgFill)}" rx="4"/>` : ''}
    ${showLegend ? legendRowSvg(legends, colors, W, 17, textColor) : ''}
    ${parts.join('')}
  </svg>`;
}
