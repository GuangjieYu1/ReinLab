/**
 * Typed OpenMAIC DSL Slide Renderer for the CURR Vanilla DOM Stage.
 * Eliminates silent drops across chart, code, shape (+shape.text/gradient/outline/shadow),
 * line (+arrow/dot/broken/curve/cubic), text (+fill/outline/vAlign/lineHeight),
 * table (+cell styles/theme), latex, image (+filters/radius/flip), and background gradients.
 */

import { renderChartSvg, type SlideChartElementLike } from './slide-charts';

export interface SlideRenderHelpers {
  esc: (s: unknown) => string;
  sanitizeHtml: (html: unknown) => string;
  renderMathInEl: (el: HTMLElement) => void;
  katexHtml: (latex: string, display?: boolean) => string;
  renderRichMd: (md: string) => string;
  safeHttp: (url: unknown) => string;
  createElement?: (tag: string) => HTMLElement;
}

interface GradientStop {
  pos?: number;
  position?: number;
  color?: string;
}

interface GradientLike {
  type?: 'linear' | 'radial';
  colors?: GradientStop[];
  stops?: GradientStop[];
  rotate?: number;
  angle?: number;
}

interface OutlineLike {
  style?: 'solid' | 'dashed' | 'dotted';
  width?: number;
  color?: string;
}

interface ShadowLike {
  h?: number;
  v?: number;
  blur?: number;
  color?: string;
}

function safeIdToken(raw: string): string {
  return String(raw || 'el').replace(/[^a-zA-Z0-9_-]/g, '_');
}

function normalizeStops(g?: GradientLike | null): Array<{ pos: number; color: string }> {
  if (!g) return [];
  const raw = Array.isArray(g.colors) ? g.colors : Array.isArray(g.stops) ? g.stops : [];
  if (!raw.length) return [];
  return raw.map((s, idx) => {
    const rawPos = Number.isFinite(Number(s?.pos))
      ? Number(s.pos)
      : Number.isFinite(Number(s?.position))
        ? Number(s.position)
        : raw.length > 1
          ? (idx / (raw.length - 1)) * 100
          : 0;
    const pos = rawPos <= 1 && raw.some((x) => (x?.pos ?? x?.position ?? 0) > 0 && (x?.pos ?? x?.position ?? 0) <= 1)
      ? rawPos * 100
      : rawPos;
    return {
      pos: Math.max(0, Math.min(100, pos)),
      color: String(s?.color || '#fbfaf6'),
    };
  });
}

function gradientToCss(g?: GradientLike | null): string {
  const stops = normalizeStops(g);
  if (!stops.length) return '';
  const stopStr = stops.map((s) => `${s.color} ${s.pos.toFixed(1)}%`).join(', ');
  if (g?.type === 'radial') {
    return `radial-gradient(circle, ${stopStr})`;
  }
  const deg = Number.isFinite(Number(g?.rotate))
    ? Number(g!.rotate)
    : Number.isFinite(Number(g?.angle))
      ? Number(g!.angle)
      : 135;
  return `linear-gradient(${deg}deg, ${stopStr})`;
}

function outlineToCss(o?: OutlineLike | null): string {
  if (!o || !o.width || Number(o.width) <= 0) return '';
  const style = o.style === 'dashed' || o.style === 'dotted' ? o.style : 'solid';
  return `${Number(o.width)}px ${style} ${o.color || '#cbd5e1'}`;
}

function shadowToDropFilter(s?: ShadowLike | null): string {
  if (!s || !s.color) return '';
  const h = Number(s.h) || 0;
  const v = Number(s.v) || 0;
  const blur = Math.max(0, Number(s.blur) || 0);
  if (h === 0 && v === 0 && blur === 0) return '';
  return `drop-shadow(${h}px ${v}px ${blur}px ${s.color})`;
}

function shadowToBoxShadow(s?: ShadowLike | null): string {
  if (!s || !s.color) return '';
  const h = Number(s.h) || 0;
  const v = Number(s.v) || 0;
  const blur = Math.max(0, Number(s.blur) || 0);
  if (h === 0 && v === 0 && blur === 0) return '';
  return `${h}px ${v}px ${blur}px ${s.color}`;
}

function dashArrayFor(style?: string, sw = 2): string {
  if (style === 'dashed') return `${Math.max(5, sw * 3)} ${Math.max(3, sw * 2)}`;
  if (style === 'dotted') return `${Math.max(1.5, sw)} ${Math.max(3, sw * 2)}`;
  return '';
}

function imageSafeSrc(src: unknown, safeHttp: (u: unknown) => string): string {
  const s = String(src ?? '').trim();
  if (!s) return '';
  if (/^data:image\/(png|jpeg|jpg|webp|gif|svg\+xml);base64,/i.test(s)) return s;
  if (/^blob:/i.test(s)) return s;
  if (s.startsWith('/')) return s;
  return safeHttp(s);
}

/**
 * Apply canvas background (solid / gradient / image) cleanly to the slide frame.
 */
export function applySlideBackground(
  frame: HTMLElement,
  bg: any,
  safeHttp: (u: unknown) => string,
): void {
  const fallback = '#fbfaf6';
  frame.style.background = fallback;
  if (!bg || typeof bg !== 'object') return;

  if (bg.type === 'solid' && bg.color) {
    frame.style.background = String(bg.color);
    return;
  }
  if (bg.type === 'gradient') {
    const css = gradientToCss(bg.gradient || bg);
    if (css) {
      frame.style.background = css;
      return;
    }
    if (Array.isArray(bg.stops) && bg.stops[0]?.color) {
      frame.style.background = String(bg.stops[0].color);
    }
    return;
  }
  if (bg.type === 'image') {
    const imgSrc = imageSafeSrc(bg.image?.src || bg.src, safeHttp);
    if (imgSrc) {
      const size = bg.image?.size || 'cover';
      frame.style.backgroundColor = bg.color || fallback;
      frame.style.backgroundImage = `url("${imgSrc.replace(/"/g, '\\"')}")`;
      frame.style.backgroundPosition = 'center center';
      if (size === 'repeat') {
        frame.style.backgroundRepeat = 'repeat';
        frame.style.backgroundSize = 'auto';
      } else {
        frame.style.backgroundRepeat = 'no-repeat';
        frame.style.backgroundSize = size === 'contain' ? 'contain' : 'cover';
      }
    }
  }
}

function buildLinePath(e: any): string {
  const [sx, sy]: [number, number] = Array.isArray(e.start) ? [Number(e.start[0]) || 0, Number(e.start[1]) || 0] : [0, 0];
  const [ex, ey]: [number, number] = Array.isArray(e.end)
    ? [Number(e.end[0]) || 0, Number(e.end[1]) || 0]
    : [Number(e.width) || 100, 0];

  if (Array.isArray(e.broken2) && e.broken2.length === 2) {
    const [bx, by] = [Number(e.broken2[0]) || 0, Number(e.broken2[1]) || 0];
    if (Math.abs(ex - sx) >= Math.abs(ey - sy)) {
      return `M ${sx} ${sy} L ${bx} ${sy} L ${bx} ${ey} L ${ex} ${ey}`;
    }
    return `M ${sx} ${sy} L ${sx} ${by} L ${ex} ${by} L ${ex} ${ey}`;
  }
  if (Array.isArray(e.broken) && e.broken.length === 2) {
    const [bx, by] = [Number(e.broken[0]) || 0, Number(e.broken[1]) || 0];
    return `M ${sx} ${sy} L ${bx} ${by} L ${ex} ${ey}`;
  }
  if (Array.isArray(e.curve) && e.curve.length === 2) {
    const [cx, cy] = [Number(e.curve[0]) || 0, Number(e.curve[1]) || 0];
    return `M ${sx} ${sy} Q ${cx} ${cy} ${ex} ${ey}`;
  }
  if (Array.isArray(e.cubic) && e.cubic.length === 2 && Array.isArray(e.cubic[0]) && Array.isArray(e.cubic[1])) {
    const [c1x, c1y] = [Number(e.cubic[0][0]) || 0, Number(e.cubic[0][1]) || 0];
    const [c2x, c2y] = [Number(e.cubic[1][0]) || 0, Number(e.cubic[1][1]) || 0];
    return `M ${sx} ${sy} C ${c1x} ${c1y} ${c2x} ${c2y} ${ex} ${ey}`;
  }
  return `M ${sx} ${sy} L ${ex} ${ey}`;
}

function applyTransform(d: HTMLElement, rotate?: number, flipH?: boolean, flipV?: boolean): void {
  const parts: string[] = [];
  if (rotate) parts.push(`rotate(${Number(rotate)}deg)`);
  if (flipH || flipV) parts.push(`scale(${flipH ? -1 : 1}, ${flipV ? -1 : 1})`);
  if (parts.length) d.style.transform = parts.join(' ');
}

function buildSvgGradientDef(g: GradientLike, id: string, esc: (s: unknown) => string): string {
  const stops = normalizeStops(g);
  if (!stops.length) return '';
  const stopTags = stops
    .map((s) => `<stop offset="${s.pos.toFixed(1)}%" stop-color="${esc(s.color)}"/>`)
    .join('');
  if (g.type === 'radial') {
    return `<radialGradient id="${esc(id)}" cx="50%" cy="50%" r="50%">${stopTags}</radialGradient>`;
  }
  const deg = Number.isFinite(Number(g.rotate)) ? Number(g.rotate) : 0;
  const rad = ((deg - 90) * Math.PI) / 180;
  const x1 = 50 - Math.cos(rad) * 50;
  const y1 = 50 - Math.sin(rad) * 50;
  const x2 = 50 + Math.cos(rad) * 50;
  const y2 = 50 + Math.sin(rad) * 50;
  return `<linearGradient id="${esc(id)}" x1="${x1.toFixed(1)}%" y1="${y1.toFixed(1)}%" x2="${x2.toFixed(1)}%" y2="${y2.toFixed(1)}%">${stopTags}</linearGradient>`;
}

/**
 * Render one OpenMAIC DSL canvas element into an absolute-positioned DOM node.
 */
export function renderSlideElement(
  e: any,
  sceneKey: string,
  idx: number,
  helpers: SlideRenderHelpers,
): HTMLElement {
  const { esc, sanitizeHtml, renderMathInEl, katexHtml, renderRichMd, safeHttp } = helpers;
  const makeEl = (tag: string): HTMLElement =>
    helpers.createElement ? helpers.createElement(tag) : document.createElement(tag);
  const elType = String(e?.type || 'unknown');
  const d = makeEl('div');
  d.className = `curr-slide-el curr-el-${elType}`;
  if (e?.id) d.dataset.elId = String(e.id);
  const uid = safeIdToken(`${sceneKey}-${e?.id || idx}`);

  d.style.left = `${Number(e?.left) || 0}px`;
  d.style.top = `${Number(e?.top) || 0}px`;
  if (Number.isFinite(Number(e?.width))) d.style.width = `${Number(e.width)}px`;
  if (Number.isFinite(Number(e?.height))) d.style.height = `${Number(e.height)}px`;
  if (e?.opacity != null && Number.isFinite(Number(e.opacity))) {
    d.style.opacity = String(Math.max(0, Math.min(1, Number(e.opacity))));
  }

  // ── 1. Text ──────────────────────────────────────────────────────────
  if (elType === 'text') {
    applyTransform(d, e.rotate);
    if (e.defaultColor) d.style.color = String(e.defaultColor);
    if (e.defaultFontName) d.style.fontFamily = `${String(e.defaultFontName)}, var(--rh-f-ui)`;
    if (e.lineHeight) d.style.lineHeight = String(e.lineHeight);
    if (e.wordSpace) d.style.letterSpacing = `${Number(e.wordSpace)}px`;
    if (e.fill && e.fill !== 'transparent') {
      d.style.background = String(e.fill);
      d.style.padding = '8px 10px';
      d.style.borderRadius = '4px';
    }
    const borderCss = outlineToCss(e.outline);
    if (borderCss) {
      d.style.border = borderCss;
      if (!d.style.padding) d.style.padding = '6px 8px';
    }
    const bs = shadowToBoxShadow(e.shadow);
    if (bs) d.style.boxShadow = bs;
    if (e.vertical) d.style.writingMode = 'vertical-rl';

    const vAlign = e.vAlign || e.verticalAlign;
    if (vAlign === 'middle' || vAlign === 'bottom') {
      d.style.display = 'flex';
      d.style.flexDirection = 'column';
      d.style.justifyContent = vAlign === 'middle' ? 'center' : 'flex-end';
    }

    const inner = makeEl('div');
    inner.className = 'curr-el-text-inner';
    inner.innerHTML = sanitizeHtml(e.content || '');
    renderMathInEl(inner);
    d.appendChild(inner);
    return d;
  }

  // ── 2. Shape (SVG path + gradient + outline + shadow + shape.text) ───
  if (elType === 'shape') {
    applyTransform(d, e.rotate);
    const w = Math.max(1, Number(e.width) || 100);
    const h = Math.max(1, Number(e.height) || 60);
    const [vbW, vbH] = Array.isArray(e.viewBox) && e.viewBox.length === 2
      ? [Number(e.viewBox[0]) || 1, Number(e.viewBox[1]) || 1]
      : [1, 1];
    const pathD = e.path || `M 0 0 L ${vbW} 0 L ${vbW} ${vbH} L 0 ${vbH} Z`;
    const gradId = `${uid}-grad`;
    const gradDef = e.gradient ? buildSvgGradientDef(e.gradient, gradId, esc) : '';
    const fillAttr = gradDef ? `url(#${esc(gradId)})` : esc(e.fill || '#e8e6e1');

    const outline = e.outline;
    const hasOutline = outline && Number(outline.width) > 0;
    const strokeAttr = hasOutline
      ? ` stroke="${esc(outline.color || '#64748b')}" stroke-width="${Number(outline.width)}" vector-effect="non-scaling-stroke"${dashArrayFor(outline.style, Number(outline.width)) ? ` stroke-dasharray="${dashArrayFor(outline.style, Number(outline.width))}"` : ''}`
      : '';

    const flipSvgTransform = e.flipH || e.flipV
      ? ` transform="translate(${e.flipH ? vbW : 0}, ${e.flipV ? vbH : 0}) scale(${e.flipH ? -1 : 1}, ${e.flipV ? -1 : 1})"`
      : '';
    const dropFilter = shadowToDropFilter(e.shadow);
    const svgStyle = `display:block;width:100%;height:100%;overflow:visible${dropFilter ? `;filter:${dropFilter}` : ''}`;

    d.style.overflow = 'visible';
    d.innerHTML = `<svg width="${w}" height="${h}" viewBox="0 0 ${vbW} ${vbH}" preserveAspectRatio="none" style="${esc(svgStyle)}">
      ${gradDef ? `<defs>${gradDef}</defs>` : ''}
      <g${flipSvgTransform}><path d="${esc(pathD)}" fill="${fillAttr}"${strokeAttr}/></g>
    </svg>`;

    if (e.text && (typeof e.text === 'string' || e.text.content)) {
      const txtObj = typeof e.text === 'string' ? { content: e.text } : e.text;
      const overlay = makeEl('div');
      overlay.className = 'curr-shape-text';
      const align = txtObj.align || 'middle';
      overlay.dataset.valign = align;
      if (txtObj.defaultColor) overlay.style.color = String(txtObj.defaultColor);
      if (txtObj.defaultFontName) overlay.style.fontFamily = `${String(txtObj.defaultFontName)}, var(--rh-f-ui)`;
      if (txtObj.lineHeight) overlay.style.lineHeight = String(txtObj.lineHeight);
      if (txtObj.wordSpace) overlay.style.letterSpacing = `${Number(txtObj.wordSpace)}px`;
      overlay.innerHTML = sanitizeHtml(txtObj.content || '');
      renderMathInEl(overlay);
      d.appendChild(overlay);
      d.style.pointerEvents = 'auto';
    }
    return d;
  }

  // ── 3. Line (arrow / dot markers + broken / curve / cubic) ───────────
  if (elType === 'line') {
    const [sx, sy] = Array.isArray(e.start) ? [Number(e.start[0]) || 0, Number(e.start[1]) || 0] : [0, 0];
    const [ex, ey] = Array.isArray(e.end) ? [Number(e.end[0]) || 0, Number(e.end[1]) || 0] : [Number(e.width) || 100, 0];
    const ptsAll: Array<[number, number]> = [[sx, sy], [ex, ey]];
    if (Array.isArray(e.broken)) ptsAll.push([Number(e.broken[0]) || 0, Number(e.broken[1]) || 0]);
    if (Array.isArray(e.broken2)) ptsAll.push([Number(e.broken2[0]) || 0, Number(e.broken2[1]) || 0]);
    if (Array.isArray(e.curve)) ptsAll.push([Number(e.curve[0]) || 0, Number(e.curve[1]) || 0]);
    if (Array.isArray(e.cubic)) {
      if (Array.isArray(e.cubic[0])) ptsAll.push([Number(e.cubic[0][0]) || 0, Number(e.cubic[0][1]) || 0]);
      if (Array.isArray(e.cubic[1])) ptsAll.push([Number(e.cubic[1][0]) || 0, Number(e.cubic[1][1]) || 0]);
    }
    const maxX = Math.max(4, ...ptsAll.map((p) => p[0])) + 14;
    const maxY = Math.max(4, ...ptsAll.map((p) => p[1])) + 14;
    // Note: in OpenMAIC DSL, PPTLineElement.width is stroke thickness (often 1..6), NOT bounding width.
    const rawW = Number(e.width);
    const sw = Number.isFinite(rawW) && rawW > 0 && rawW <= 16 ? rawW : 2;
    const stroke = esc(e.color || '#64748b');
    const dash = dashArrayFor(e.style, sw);
    const points: [string, string] = Array.isArray(e.points) ? [String(e.points[0] || ''), String(e.points[1] || '')] : ['', ''];

    const markers: string[] = [];
    let markerStartAttr = '';
    let markerEndAttr = '';
    if (points[0] === 'arrow') {
      const mid = `${uid}-arr-s`;
      markers.push(`<marker id="${esc(mid)}" viewBox="0 0 10 10" refX="2" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="${stroke}"/></marker>`);
      markerStartAttr = ` marker-start="url(#${esc(mid)})"`;
    } else if (points[0] === 'dot') {
      const mid = `${uid}-dot-s`;
      markers.push(`<marker id="${esc(mid)}" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="5" markerHeight="5"><circle cx="5" cy="5" r="4" fill="${stroke}"/></marker>`);
      markerStartAttr = ` marker-start="url(#${esc(mid)})"`;
    }
    if (points[1] === 'arrow') {
      const mid = `${uid}-arr-e`;
      markers.push(`<marker id="${esc(mid)}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 0 1 L 10 5 L 0 9 z" fill="${stroke}"/></marker>`);
      markerEndAttr = ` marker-end="url(#${esc(mid)})"`;
    } else if (points[1] === 'dot') {
      const mid = `${uid}-dot-e`;
      markers.push(`<marker id="${esc(mid)}" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="5" markerHeight="5"><circle cx="5" cy="5" r="4" fill="${stroke}"/></marker>`);
      markerEndAttr = ` marker-end="url(#${esc(mid)})"`;
    }

    const dropFilter = shadowToDropFilter(e.shadow);
    d.style.width = `${maxX}px`;
    d.style.height = `${maxY}px`;
    d.style.overflow = 'visible';
    d.innerHTML = `<svg width="${maxX}" height="${maxY}" viewBox="0 0 ${maxX} ${maxY}" style="display:block;overflow:visible${dropFilter ? `;filter:${esc(dropFilter)}` : ''}">
      ${markers.length ? `<defs>${markers.join('')}</defs>` : ''}
      <path d="${esc(buildLinePath(e))}" fill="none" stroke="${stroke}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"${dash ? ` stroke-dasharray="${dash}"` : ''}${markerStartAttr}${markerEndAttr}/>
    </svg>`;
    return d;
  }

  // ── 4. Chart (Pure SVG) ──────────────────────────────────────────────
  if (elType === 'chart') {
    applyTransform(d, e.rotate);
    const borderCss = outlineToCss(e.outline);
    if (borderCss) d.style.border = borderCss;
    d.style.pointerEvents = 'auto';
    d.innerHTML = renderChartSvg(e as SlideChartElementLike, uid);
    return d;
  }

  // ── 5. Code Block ────────────────────────────────────────────────────
  if (elType === 'code') {
    applyTransform(d, e.rotate);
    d.style.pointerEvents = 'auto';
    const card = makeEl('div');
    card.className = 'curr-slide-code';
    const header = makeEl('div');
    header.className = 'curr-slide-code-head';
    const fileSpan = makeEl('span');
    fileSpan.textContent = e.fileName ? String(e.fileName) : String(e.language || 'code').toUpperCase();
    const langSpan = makeEl('em');
    langSpan.textContent = String(e.language || 'text');
    header.appendChild(fileSpan);
    header.appendChild(langSpan);
    card.appendChild(header);

    const pre = makeEl('pre');
    pre.className = 'curr-slide-code-body';
    if (Number.isFinite(Number(e.fontSize)) && Number(e.fontSize) >= 9) {
      pre.style.fontSize = `${Number(e.fontSize)}px`;
    }
    const showNums = e.showLineNumbers !== false;
    const rawLines = Array.isArray(e.lines)
      ? e.lines
      : typeof e.code === 'string'
        ? e.code.split('\n').map((content: string, i: number) => ({ id: `L${i + 1}`, content }))
        : [];
    rawLines.forEach((ln: any, li: number) => {
      const row = makeEl('div');
      row.className = 'curr-slide-code-line';
      row.dataset.lineId = String(ln?.id || `L${li + 1}`);
      if (showNums) {
        const num = makeEl('span');
        num.className = 'curr-slide-code-ln';
        num.textContent = String(li + 1);
        row.appendChild(num);
      }
      const txt = makeEl('code');
      txt.textContent = String(typeof ln === 'string' ? ln : ln?.content ?? '');
      row.appendChild(txt);
      pre.appendChild(row);
    });
    card.appendChild(pre);
    d.appendChild(card);
    return d;
  }

  // ── 6. LaTeX ─────────────────────────────────────────────────────────
  if (elType === 'latex') {
    applyTransform(d, e.rotate);
    if (e.color) d.style.color = String(e.color);
    d.dataset.align = e.align || 'center';
    const rendered = e.latex ? katexHtml(String(e.latex), true) : '';
    if (rendered) {
      d.innerHTML = rendered;
    } else if (e.html) {
      d.innerHTML = sanitizeHtml(e.html);
    } else if (e.path && Array.isArray(e.viewBox) && e.viewBox.length === 2) {
      d.innerHTML = `<svg width="100%" height="100%" viewBox="0 0 ${Number(e.viewBox[0]) || 100} ${Number(e.viewBox[1]) || 40}" preserveAspectRatio="xMidYMid meet"><path d="${esc(e.path)}" fill="${esc(e.color || 'currentColor')}"/></svg>`;
    } else {
      d.innerHTML = `<code>${esc(e.latex || '')}</code>`;
    }
    return d;
  }

  // ── 7. Table ─────────────────────────────────────────────────────────
  if (elType === 'table' && Array.isArray(e.data)) {
    applyTransform(d, e.rotate);
    const cols = Array.isArray(e.colWidths) ? e.colWidths : [];
    const colgroup = cols.length
      ? `<colgroup>${cols.map((w: number) => `<col style="width:${(Number(w) * 100).toFixed(2)}%">`).join('')}</colgroup>`
      : '';
    const theme = e.theme || null;
    const outlineCss = outlineToCss(e.outline);
    const rowCount = e.data.length;
    const rowHeights = Array.isArray(e.rowHeights) ? e.rowHeights : [];

    const rowsHtml = e.data
      .map((row: any[], ri: number) => {
        const rh = Number(rowHeights[ri] || e.cellMinHeight || 0);
        const trStyle = rh > 0 ? ` style="min-height:${rh}px"` : '';
        return `<tr${trStyle}>${(row || [])
          .map((cell: any, ci: number) => {
            if (!cell) return '';
            const st = cell.style || {};
            const isThemeHeader =
              theme &&
              ((theme.rowHeader && ri === 0) ||
                (theme.rowFooter && ri === rowCount - 1) ||
                (theme.colHeader && ci === 0) ||
                (theme.colFooter && ci === row.length - 1));
            const cssParts: string[] = [];
            if (st.bold || (theme?.rowHeader && ri === 0)) cssParts.push('font-weight:700');
            if (st.em) cssParts.push('font-style:italic');
            const deco: string[] = [];
            if (st.underline) deco.push('underline');
            if (st.strikethrough) deco.push('line-through');
            if (deco.length) cssParts.push(`text-decoration:${deco.join(' ')}`);
            if (st.color) cssParts.push(`color:${st.color}`);
            if (st.backcolor) cssParts.push(`background:${st.backcolor}`);
            else if (isThemeHeader && theme?.color) {
              cssParts.push(`background:${theme.color}18`);
            }
            if (st.fontsize) {
              const fs = String(st.fontsize);
              cssParts.push(`font-size:${/^\d+(\.\d+)?$/.test(fs) ? `${fs}px` : fs}`);
            }
            if (st.fontname) cssParts.push(`font-family:${st.fontname}, var(--rh-f-ui)`);
            if (st.align) cssParts.push(`text-align:${st.align}`);
            if (cell.vAlign) cssParts.push(`vertical-align:${cell.vAlign}`);
            if (cell.padding) cssParts.push(`padding:${cell.padding}`);
            if (cell.borders) {
              const b = cell.borders;
              cssParts.push('border:none');
              if (b.top) cssParts.push(`border-top:${outlineToCss(b.top)}`);
              if (b.bottom) cssParts.push(`border-bottom:${outlineToCss(b.bottom)}`);
              if (b.left) cssParts.push(`border-left:${outlineToCss(b.left)}`);
              if (b.right) cssParts.push(`border-right:${outlineToCss(b.right)}`);
            } else if (outlineCss) {
              cssParts.push(`border:${outlineCss}`);
            }
            const cs = cell.colspan > 1 ? ` colspan="${cell.colspan}"` : '';
            const rs = cell.rowspan > 1 ? ` rowspan="${cell.rowspan}"` : '';
            const txt = String(cell.text ?? '');
            const body = /\$|\\\(|\\\[/.test(txt) ? renderRichMd(txt) : esc(txt).replace(/\n/g, '<br>');
            return `<td${cs}${rs}${cssParts.length ? ` style="${esc(cssParts.join(';'))}"` : ''}>${body}</td>`;
          })
          .join('')}</tr>`;
      })
      .join('');
    d.innerHTML = `<table class="curr-slide-table">${colgroup}<tbody>${rowsHtml}</tbody></table>`;
    return d;
  }

  // ── 8. Image ─────────────────────────────────────────────────────────
  if (elType === 'image') {
    applyTransform(d, e.rotate, e.flipH, e.flipV);
    const borderCss = outlineToCss(e.outline);
    if (borderCss) d.style.border = borderCss;
    if (Number(e.radius) > 0) d.style.borderRadius = `${Number(e.radius)}px`;
    const bs = shadowToBoxShadow(e.shadow);
    if (bs) d.style.boxShadow = bs;
    const src = imageSafeSrc(e.src, safeHttp);
    if (src) {
      const img = makeEl('img') as HTMLImageElement;
      img.src = src;
      img.alt = String(e.name || '');
      img.style.width = '100%';
      img.style.height = '100%';
      img.style.objectFit = e.fixedRatio === false ? 'fill' : 'contain';
      img.style.display = 'block';
      if (e.filters && typeof e.filters === 'object') {
        const fParts = Object.entries(e.filters)
          .filter(([, v]) => v != null && String(v).trim() !== '')
          .map(([k, v]) => `${k}(${v})`);
        if (fParts.length) img.style.filter = fParts.join(' ');
      }
      img.onerror = () => {
        d.innerHTML = `<div class="curr-el-fallback"><b>图像加载失败</b><span>${esc(e.name || 'image')}</span></div>`;
      };
      d.appendChild(img);
    } else {
      d.innerHTML = `<div class="curr-el-fallback"><b>图像占位</b><span>${esc(e.name || '未提供有效图像地址')}</span></div>`;
    }
    return d;
  }

  // ── 9. Explicit Fallback (Never silent blank!) ───────────────────────
  applyTransform(d, e?.rotate);
  d.innerHTML = `<div class="curr-el-fallback"><b>${esc(elType.toUpperCase())}</b><span>${esc(e?.name || e?.title || '本页含扩展媒体元素')}</span></div>`;
  return d;
}
