// 01 地图 · Map — three mutually exclusive modes on one stage:
//   架构图   Archify darkroom: layered SVG flow + source inspector + 1-minute explainer storyboard
//   LLM Wiki  directory tree + editorial reader + reverse full-line traceability + AI forecast
//   系统铁律  locked rule cards + core topology summary + inline commit-rule form
// Contract: renderOverall(state) → HTML string; bindOverall(root, ctx).
// app.js reuses the same #ox-stage node across renders, so every listener binds to the freshly
// rendered `.ovx` node (never `root`) and dies with it. Async work repaints via document lookups.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const enc = encodeURIComponent;
const LAYERS = [
  { id: 'ui', zh: '界面层', en: 'UI' },
  { id: 'api', zh: '接口层', en: 'API' },
  { id: 'core', zh: '领域核心', en: 'CORE' },
  { id: 'data', zh: '数据层', en: 'DATA' },
];
const KNOWN = new Set(LAYERS.map((l) => l.id));
const ROLES = [['app', '应用'], ['frontend', '前端'], ['backend', '后端'], ['library', '公共库']];
const HOPS = [
  { k: 'codeRefs', zh: '代码', en: 'CODE' },
  { k: 'devTasks', zh: '开发', en: 'TSK' },
  { k: 'designTickets', zh: '设计', en: 'ENG' },
  { k: 'prdBlocks', zh: 'PRD', en: '§' },
  { k: 'sources', zh: '源需求', en: 'SRC' },
];
const LANE_W = 252, NODE_W = 196, NODE_H = 56, ROW_H = 80, TOP = 60, PAD = 24;

// View memory that must survive app re-renders (reset whenever the project changes).
const ui = {
  pid: null, repoId: null, flowId: 'all', story: false, frame: 0, playing: null,
  q: '', closed: new Set(), traceAll: false, lineage: new Map(), forecast: new Map(), overlay: null,
};
function sync(state) {
  const p = state.project;
  if (ui.pid !== (p?.id ?? null)) {
    closeOverlay(); stopPlay();
    Object.assign(ui, { pid: p?.id ?? null, repoId: null, flowId: 'all', frame: 0, q: '', traceAll: false });
    ui.closed.clear(); ui.lineage.clear(); ui.forecast.clear();
  }
  const repos = p?.repos || [];
  const hasPano = Boolean(p?.archifyMap?.__panorama__) && repos.length > 2;
  const validIds = new Set([...(hasPano ? ['__panorama__'] : []), ...repos.map((r) => r.id)]);
  if (!validIds.has(ui.repoId)) ui.repoId = hasPano ? '__panorama__' : (repos[0]?.id ?? null);
  return p;
}

/* ── helpers ──────────────────────────────────────────────────────────── */
// CJK-aware width: full-width glyphs count 2 units, others 1. Array.from keeps surrogate pairs whole.
const WIDE = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]|[\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/u;
const cw = (ch) => (WIDE.test(ch) ? 2 : 1);
const trunc = (s, max) => { let w = 0, out = ''; for (const ch of Array.from(String(s ?? ''))) { w += cw(ch); if (w > max) return out + '…'; out += ch; } return out; };
const sid = (s) => String(s ?? '').replace(/[^\w-]/g, '_');
const idOf = (x) => (x && typeof x === 'object' ? x.id ?? x.path ?? x.title ?? '' : x ?? '');
const labelOf = (x) => (x && typeof x === 'object' ? x.title ?? x.name ?? x.label ?? x.path ?? x.id ?? '' : x ?? '');
const repoOf = (p) => (p?.repos || []).find((r) => r.id === ui.repoId) || null;
const archOf = (p, r) => {
  if (ui.repoId === '__panorama__' && p?.archifyMap?.__panorama__) return p.archifyMap.__panorama__;
  return p?.archifyMap?.[r?.id] || r?.archify || r?.architecture || r?.arch || {};
};
const pagesOf = (p, r) => r?.wiki?.pages || p?.wiki?.pages || p?.wikiPages || (Array.isArray(p?.wiki) ? p.wiki : []);
const pageMd = (pg) => pg?.markdown ?? pg?.content ?? pg?.body ?? '';
function stopPlay() { if (ui.playing) clearInterval(ui.playing); ui.playing = null; }
function closeOverlay() { ui.overlay = null; }
function repaint(ctx) {
  const el = document.getElementById('ox-stage');
  if (!el || el.dataset.face !== '01') return stopPlay();
  el.innerHTML = renderOverall(ctx.state); bindOverall(el, ctx);
}
// Minimal Markdown: fences, headings (anchored), lists, quotes, bold, inline code, links; repo:// → citation.
function inline(s) {
  return esc(s)
    .replace(/\[`?(repo:\/\/[^`\]\s]+)`?\]/g, (_, u) => `<button type="button" class="ovx-cite" data-cite="${u}">${u.replace('repo://', '')}</button>`)
    .replace(/`(repo:\/\/[^`\s]+)`/g, (_, u) => `<button type="button" class="ovx-cite" data-cite="${u}">${u.replace('repo://', '')}</button>`)
    .replace(/\[([^\]]+)\]\((repo:\/\/[^)\s]+)\)/g, (_, t, u) => `<button type="button" class="ovx-cite" data-cite="${u}">${t}</button>`)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])(repo:\/\/[^\s)<]+)/g, (_, a, u) => `${a}<button type="button" class="ovx-cite" data-cite="${u}">${u.replace('repo://', '')}</button>`)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
}
function md(src) {
  const out = []; let list = null, fence = null;
  const flush = () => { if (list) { out.push(`<${list.t}>${list.items.join('')}</${list.t}>`); list = null; } };
  for (const line of String(src).split('\n')) {
    if (fence) { if (/^```/.test(line)) { out.push(`<pre><code>${esc(fence.join('\n'))}</code></pre>`); fence = null; } else fence.push(line); continue; }
    if (/^```/.test(line)) { flush(); fence = []; continue; }
    let m;
    if ((m = line.match(/^(#{1,4})\s+(.*)/))) { flush(); out.push(`<h${m[1].length} id="ovh-${sid(m[2])}">${inline(m[2])}</h${m[1].length}>`); }
    else if ((m = line.match(/^\s*([-*]|\d+\.)\s+(.*)/))) { const t = /\d/.test(m[1]) ? 'ol' : 'ul'; if (list?.t !== t) { flush(); list = { t, items: [] }; } list.items.push(`<li>${inline(m[2])}</li>`); }
    else if ((m = line.match(/^>\s?(.*)/))) { flush(); out.push(`<blockquote>${inline(m[1])}</blockquote>`); }
    else if (!line.trim()) flush();
    else { flush(); out.push(`<p>${inline(line)}</p>`); }
  }
  if (fence) out.push(`<pre><code>${esc(fence.join('\n'))}</code></pre>`);
  flush(); return out.join('');
}
const headings = (src) => [...String(src).matchAll(/^(#{1,3})\s+(.*)$/gm)].map((m) => ({ lv: m[1].length, text: m[2] }));
function parseCite(u, p) { // repo://<repo>/<path>#L12
  const m = String(u).replace('repo://', '').match(/^([^/]+)\/([^#]*)(?:#L(\d+))?/);
  if (!m) return null;
  const r = (p?.repos || []).find((x) => x.id === m[1] || x.name === m[1]) || repoOf(p);
  return r ? { rid: r.id, path: m[2], line: Number(m[3]) || 0 } : null;
}

/* ── top bar ──────────────────────────────────────────────────────────── */
const MODES = [['projects', '工程建档'], ['overview', '架构图'], ['wiki', 'LLM Wiki'], ['rules', '系统铁律']];
const modeOf = (state) => (state.overallMode === 'wiki' || state.overallMode === 'rules' ? state.overallMode : 'overview');
const graphOf = (p) => ({ nodes: p?.graph?.nodes || [], edges: p?.graph?.edges || [] });
function renderBar(p, mode) {
  const nRules = graphOf(p).nodes.filter((n) => n.kind === 'rule').length;
  const repos = p.repos || [];
  const hasPano = Boolean(p.archifyMap?.__panorama__) && repos.length > 2;
  let repoNav = '';
  if (repos.length > 4) {
    repoNav = `
      ${hasPano ? `<button class="ovx-pill ${ui.repoId === '__panorama__' ? 'is-active' : ''}" data-act="repo" data-id="__panorama__">◈ 全景 ${repos.length} 仓</button>` : ''}
      <select class="ox-input ox-input--mono" data-act="repo-sel" style="width:auto;min-width:220px;max-width:300px;height:30px;padding:0 10px;font-size:12px">
        ${hasPano ? `<option value="__panorama__" ${ui.repoId === '__panorama__' ? 'selected' : ''}>◈ 全景视图（全部 ${repos.length} 个 Repo）</option>` : ''}
        ${repos.map((r) => `<option value="${esc(r.id)}" ${r.id === ui.repoId ? 'selected' : ''}>${esc(r.name)} (${esc(r.branch || 'main')})</option>`).join('')}
      </select>`;
  } else {
    repoNav = repos.map((r) => `<button class="ovx-pill ${r.id === ui.repoId ? 'is-active' : ''}" data-act="repo" data-id="${esc(r.id)}">
      ${esc(r.name || r.id)}${r.role ? ` <span class="ox-micro">${esc((ROLES.find((x) => x[0] === r.role) || [0, r.role])[1])}</span>` : ''}</button>`).join('');
  }
  return `<div class="ovx-bar">${repoNav}
    <form class="ovx-mount" data-form="mount"><input class="ox-input ox-input--mono" name="path" placeholder="/path/to/repo" required>
      <select class="ox-input" name="role">${ROLES.map(([v, z]) => `<option value="${v}">${z}</option>`).join('')}</select>
      <button class="ox-btn ox-btn--line ox-btn--sm">+ 挂载 Repo</button></form>
    <div class="ovx-seg" role="tablist">${MODES.map(([m, z]) => `<button type="button" role="tab" aria-selected="${mode === m}" data-act="mode" data-m="${m}" class="${mode === m ? 'is-active' : ''}">${z}${m === 'rules' ? ` <span class="ovx-seg-n">${nRules}</span>` : ''}</button>`).join('')}</div>
    <button class="ox-btn ox-btn--quiet ox-btn--sm" data-act="archify" ${ui.repoId && ui.repoId !== '__panorama__' ? '' : 'disabled'}>刷新</button></div>`;
}

/* ── archify darkroom ─────────────────────────────────────────────────── */
function renderArch(p, r) {
  const a = archOf(p, r), nodes = a.nodes || [], edges = a.edges || a.links || [], flows = a.flows || [];
  if (!nodes.length) return `<div class="ox-empty ovx-dark">暂无架构图 · 点击「刷新」运行 Archify</div>`;
  const flow = flows.find((f) => f.id === ui.flowId);
  const inFlow = (e) => !flow || (e.flow ?? e.flowId) === flow.id || (flow.edges || []).some((x) => (x.from ?? x[0]) === e.from && (x.to ?? x[1]) === e.to);
  const pos = new Map(), rows = {};
  for (const n of nodes) {
    const L = KNOWN.has(n.layer) ? n.layer : 'core', li = LAYERS.findIndex((l) => l.id === L);
    rows[L] = (rows[L] || 0) + 1;
    pos.set(n.id, { x: PAD + li * LANE_W + (LANE_W - NODE_W) / 2, y: TOP + (rows[L] - 1) * ROW_H, n });
  }
  const H = TOP + Math.max(1, ...Object.values(rows)) * ROW_H + PAD, W = PAD * 2 + LAYERS.length * LANE_W;
  const lanes = LAYERS.map((l, i) => `<rect x="${PAD + i * LANE_W + 4}" y="12" width="${LANE_W - 8}" height="${H - 24}" class="ovx-lane"/>
    <text x="${PAD + i * LANE_W + 16}" y="38" class="ovx-lane-t">${l.en} · ${l.zh}</text>`).join('');
  const lit = new Set();
  const paths = edges.map((e, i) => {
    const A = pos.get(e.from), B = pos.get(e.to); if (!A || !B) return '';
    const on = inFlow(e); if (on && flow) lit.add(e.from).add(e.to);
    const x1 = A.x + NODE_W, y1 = A.y + NODE_H / 2, x2 = B.x, y2 = B.y + NODE_H / 2, back = x2 <= x1;
    const d = back ? `M${A.x + NODE_W / 2},${A.y + NODE_H} C${A.x + NODE_W / 2},${y2 + 40} ${B.x + NODE_W / 2},${y2 + 40} ${B.x + NODE_W / 2},${B.y + NODE_H}`
      : `M${x1},${y1} C${x1 + 50},${y1} ${x2 - 50},${y2} ${x2},${y2}`;
    return `<path id="ovx-e${i}" d="${d}" class="ovx-edge ${on ? 'is-on' : 'is-dim'}"/>${on ? `<circle r="3.2" class="ovx-pulse" filter="url(#ovx-glow)"><animateMotion dur="${2.2 + (i % 4) * .35}s" repeatCount="indefinite" begin="${(i % 5) * .3}s"><mpath href="#ovx-e${i}"/></animateMotion></circle>` : ''}`;
  }).join('');
  const boxes = [...pos.values()].map(({ x, y, n }, i) => {
    const sel = ui.overlay?.node === n.id, dim = flow && !lit.has(n.id);
    return `<g class="ovx-node ${sel ? 'is-sel' : ''} ${dim ? 'is-dim' : ''}" data-act="node" data-id="${esc(n.id)}" transform="translate(${x},${y})">
      <clipPath id="ovx-c${i}"><rect width="${NODE_W - 20}" height="${NODE_H}"/></clipPath>
      <rect width="${NODE_W}" height="${NODE_H}" rx="3" ${sel ? 'filter="url(#ovx-glow)"' : ''}/>
      <g clip-path="url(#ovx-c${i})" transform="translate(12,0)"><text y="23" class="ovx-n-t">${esc(trunc(n.label || n.name || n.id, 22))}</text>
      <text y="41" class="ovx-n-s">${esc(trunc(n.path || n.kind || '', 26))}</text></g><title>${esc(n.label || n.id)}${n.path ? `\n${esc(n.path)}` : ''}</title></g>`;
  }).join('');
  const chips = [{ id: 'all', name: '全部链路' }, ...flows].map((f) => `<button class="ovx-chip ${ui.flowId === f.id ? 'is-active' : ''}" data-act="flow" data-id="${esc(f.id)}">${esc(f.name || f.title || f.id)}</button>`).join('');
  return `<div class="ovx-dark"><div class="ovx-chips">${chips}</div>
    <div class="ovx-canvas"><svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}"><defs><filter id="ovx-glow" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="3.5" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter></defs>
      ${lanes}${paths}${boxes}</svg></div>${renderStory(a, nodes)}</div>`;
}
function scenes(a, nodes) {
  const s = a.storyboard?.scenes || a.storyboard || a.explainer?.scenes;
  if (Array.isArray(s) && s.length) return s.slice(0, 4);
  const by = (l) => nodes.filter((n) => (KNOWN.has(n.layer) ? n.layer : 'core') === l).map((n) => n.label || n.id).slice(0, 4).join('、') || '—';
  return LAYERS.map((l, i) => ({ title: `${String(i + 1).padStart(2, '0')} · ${l.zh}`, text: `${l.en} 层的关键模块：${by(l.id)}。`, layer: l.id }));
}
function renderStory(a, nodes) {
  const sc = scenes(a, nodes), f = Math.min(ui.frame, sc.length - 1), cur = sc[f] || {};
  return `<div class="ovx-story ${ui.story ? 'is-open' : ''}" id="ovx-story">
    <button class="ovx-story-h" data-act="story">${ui.story ? '▾' : '▸'} GitDiagram · 1 分钟讲解 <span class="ox-micro">${sc.length} 幕 · ~15s/幕</span></button>
    ${ui.story ? `<div class="ovx-story-b"><div class="ovx-scenes">${sc.map((s, i) => `<button class="ovx-scene ${i === f ? 'is-active' : ''}" data-act="scene" data-i="${i}">${esc(s.title || `Scene ${i + 1}`)}</button>`).join('')}</div>
      <div class="ovx-scene-body"><div class="ovx-scene-bar"><i style="width:${((f + 1) / sc.length) * 100}%"></i></div>${md(cur.text || cur.narration || cur.body || '')}</div>
      <button class="ox-btn ox-btn--signal ox-btn--sm" data-act="play">${ui.playing ? '❚❚ 暂停' : '▶ 播放'}</button></div>` : ''}</div>`;
}
function renderInspector(p) {
  const o = ui.overlay; if (!o) return '';
  const r = (p.repos || []).find((x) => x.id === o.rid) || repoOf(p);
  const node = o.node ? (archOf(p, r).nodes || []).find((n) => n.id === o.node) : null;
  const files = node ? (node.files || (node.path ? [node.path] : [])) : [];
  const src = o.src;
  const code = !o.path ? '<div class="ox-micro">选择一个文件查看源码</div>' : src == null ? '<div class="ox-micro">载入中…</div>'
    : src.error ? `<div class="ox-micro">${esc(src.error)}</div>`
    : `<pre class="ovx-src">${String(src.text).split('\n').map((l, i) => `<span class="${i + 1 === o.line ? 'is-hit' : ''}" ${i + 1 === o.line ? 'id="ovx-hit"' : ''}><b>${i + 1}</b>${esc(l)}</span>`).join('\n')}</pre>`;
  return `<aside class="ovx-insp"><div class="ovx-insp-h"><span class="ox-h3">${esc(node?.label || o.path || '源码')}</span><button class="ox-btn ox-btn--quiet ox-btn--sm" data-act="close">✕</button></div>
    ${node?.summary || node?.description ? `<p class="ox-micro">${esc(node.summary || node.description)}</p>` : ''}
    ${files.length ? `<div class="ovx-files">${files.map((f) => { const fp = typeof f === 'string' ? f : f.path; return `<button class="ovx-file ${fp === o.path ? 'is-active' : ''}" data-act="file" data-path="${esc(fp)}">${esc(fp)}</button>`; }).join('')}</div>` : ''}
    <div class="ox-micro ox-mono">${esc(r?.name || '')}${o.path ? ` / ${esc(o.path)}` : ''}</div>${code}</aside>`;
}

/* ── LLM Wiki ─────────────────────────────────────────────────────────── */
function renderWiki(state, p, r) {
  const pages = pagesOf(p, r), q = ui.q.trim().toLowerCase();
  if (!pages.length) return `<div class="ox-empty">暂无 Wiki · 点击「openwiki --update」生成</div>`;
  const active = pages.find((x) => x.id === state.activeWikiId) || pages[0];
  const hit = pages.filter((x) => !q || `${x.title} ${x.path || ''} ${pageMd(x)}`.toLowerCase().includes(q));
  const groups = new Map();
  for (const pg of hit) { const g = pg.folder || pg.category || String(pg.path || '').split('/').slice(0, -1).join('/') || '未分类'; if (!groups.has(g)) groups.set(g, []); groups.get(g).push(pg); }
  const tree = [...groups].map(([g, list]) => { const shut = ui.closed.has(g) && !q;
    return `<div class="ovx-folder"><button class="ovx-folder-h" data-act="fold" data-id="${esc(g)}">${shut ? '▸' : '▾'} ${esc(g)} <span class="ox-micro">${list.length}</span></button>
      ${shut ? '' : list.map((pg) => `<button class="ovx-page ${pg.id === active.id ? 'is-active' : ''}" data-act="page" data-id="${esc(pg.id)}">${esc(pg.title || pg.id)}</button>
        ${pg.id === active.id ? `<div class="ovx-hds">${headings(pageMd(pg)).map((h) => `<a data-act="hd" data-id="ovh-${esc(sid(h.text))}" style="padding-left:${(h.lv - 1) * 10}px">${esc(h.text)}</a>`).join('')}</div>` : ''}`).join('')}</div>`; }).join('') || '<div class="ox-micro">无匹配页面</div>';
  return `<div class="ovx-wiki">${renderLineage(active)}
    <div class="ovx-wiki-body"><nav class="ovx-tree"><input class="ox-input" data-act="q" placeholder="搜索 Wiki…" value="${esc(ui.q)}">
      <button class="ox-btn ox-btn--line ox-btn--sm" data-act="wikiupd">openwiki --update</button><div id="ovx-tree-list">${tree}</div></nav>
      <article class="ovx-read">${md(pageMd(active))}</article></div></div>`;
}
function renderLineage(pg) {
  const L = ui.lineage.get(pg.id);
  const chain = L == null ? '<span class="ox-micro">追溯链载入中…</span>' : L.error ? `<span class="ox-micro">${esc(L.error)}</span>`
    : HOPS.map((h) => { const v = L[h.k] || []; return `<span class="ox-rq-hop ${v.length ? '' : 'is-empty'}"><span class="ox-micro">${h.en}</span> ${h.zh}
      ${v.slice(0, ui.traceAll ? 99 : 3).map((x) => `<a class="ovx-hop" data-act="hop" data-k="${h.k}" data-id="${esc(idOf(x))}" data-node="${esc(x?.nodeId || '')}">${esc(trunc(labelOf(x), 24))}</a>`).join('')}
      ${!ui.traceAll && v.length > 3 ? `<a data-act="traceall">+${v.length - 3}</a>` : ''}</span>`; }).join(' → ');
  const fc = ui.forecast.get(pg.id);
  const fcHtml = !fc ? '' : fc === 'busy' ? '<div class="ox-micro">AI 预判中…</div>'
    : `<div class="ovx-fc">${(fc.predictions || fc.items || fc.forecasts || [fc]).map((f) => `<div class="ox-micro" style="line-height:1.5;color:var(--ox-fg-2)">✦ <b>${esc(f.title ?? f.text ?? f.summary ?? '')}</b>${f.rationale ? ` — ${esc(f.rationale)}` : ''}</div>`).join('')}</div>`;
  return `<div class="ovx-trace"><div class="ox-chain">${chain}</div>
    <button class="ox-btn ox-btn--line ox-btn--sm" data-act="forecast">✦ AI 预判后续需求</button>${fcHtml}</div>`;
}

/* ── 系统铁律 ───────────────────────────────────────────────────────────── */
const KIND_ZH = { service: '服务', entity: '实体', api: '接口', module: '模块', event: '事件', store: '存储', db: '数据库', ui: '界面', page: '页面' };
function renderRules(p) {
  const { nodes, edges } = graphOf(p);
  const rules = nodes.filter((n) => n.kind === 'rule'), core = nodes.filter((n) => n.kind !== 'rule');
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const repoName = (id) => { const r = (p.repos || []).find((x) => x.id === id); return r?.name || id || ''; };
  const cards = rules.map((n) => {
    const bound = edges.filter((e) => e.from === n.id).map((e) => byId.get(e.to)).filter(Boolean);
    const src = n.sourceId || n.changeId || n.ticketId;
    const hard = n.severity !== 'warn';
    return `<article class="ovx-rule ${hard ? 'is-hard' : 'is-warn'}">
      <header class="ovx-rule-h"><span class="ovx-lock">${n.autoDistilled ? '✦ AI 自动提炼' : '🔒 SYSTEM'}</span>
        ${src ? `<span class="ovx-sev">${esc(src)}</span>` : ''}<span class="ovx-rule-id">${esc(n.id)}</span>
        <button type="button" class="ovx-tag ovx-tag--link" data-act="del-rule" data-id="${esc(n.id)}" title="移除此条铁律">移除</button></header>
      <h4 class="ovx-rule-t">${esc(n.label || n.title || n.id)}</h4>
      <p class="ovx-rule-b">${esc(n.summary || n.rule || n.description || '—')}</p>
      <footer class="ovx-rule-f">${n.repoId ? `<span class="ovx-tag">⎇ ${esc(repoName(n.repoId).replace(/^borui[a-z]*-/, ''))}</span>` : ''}
        ${bound.map((b) => `<span class="ovx-tag ovx-tag--node" title="${esc(b.id)}">→ ${esc(trunc(b.label || b.id, 20))}</span>`).join('')}</footer></article>`;
  }).join('') || '<div class="ox-empty">暂无系统铁律 · 拍板开干或合入代码后 AI 会自动提炼沉淀</div>';
  const groups = new Map();
  for (const n of core) { const k = n.kind || 'node'; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(n); }
  const topo = [...groups].map(([k, list]) => `<div class="ovx-topo-g"><div class="ovx-topo-k">${esc(KIND_ZH[k] || k)} <span>${list.length}</span></div>
    <div class="ovx-topo-l">${list.map((n) => `<span class="ovx-topo-n" title="${esc(n.summary || n.id)}">${esc(trunc(n.label || n.id, 20))}</span>`).join('')}</div></div>`).join('') || '<div class="ox-micro">暂无拓扑节点</div>';
  return `<div class="ovx-rules">
    <div class="ovx-rules-head"><div><div class="ovx-eyebrow">AUTO-DISTILLED IRON LAWS</div>
      <h3 class="ovx-rules-title">系统铁律 <span class="ox-micro" style="font-weight:400;margin-left:8px">拍板与合入时由 AI 自动提炼，无需手动录入</span></h3></div>
      <div class="ovx-stats"><span><b>${rules.length}</b> 铁律</span><span><b>${core.length}</b> 节点</span></div></div>
    <div class="ovx-rules-body"><section class="ovx-rule-grid">${cards}</section>
      <aside class="ovx-rules-side"><div class="ovx-topo"><div class="ovx-side-h">核心拓扑</div>${topo}</div></aside></div></div>`;
}

/* ── contract ─────────────────────────────────────────────────────────── */
export function renderOverall(state) {
  const p = sync(state);
  if (!p) return '<div class="ox-page"><div class="ox-empty">未打开工程</div></div>';
  const mode = modeOf(state), r = repoOf(p);
  if (mode !== 'overview') stopPlay();
  const body = mode === 'wiki' ? renderWiki(state, p, r) : mode === 'rules' ? renderRules(p) : renderArch(p, r);
  return `<div class="ovx ovx--${mode === 'overview' ? 'arch' : mode}">${STYLE}${renderBar(p, mode)}
    <div class="ovx-main">${body}${mode === 'rules' ? '' : renderInspector(p)}</div></div>`;
}
export function bindOverall(root, ctx) {
  const el = root.querySelector('.ovx'); if (!el) return;
  const { state, api } = ctx, p = state.project, pid = enc(p?.id || ''), rid = () => enc(ui.repoId || '');
  const busy = async (fn) => { try { await fn(); } catch { /* api toasts */ } };
  const openFile = (r, path, line = 0, node = ui.overlay?.node) => {
    ui.overlay = { rid: r, path, line, node, src: null }; repaint(ctx);
    const want = ui.overlay;
    api(`/api/projects/${pid}/repos/${enc(r)}/file?path=${enc(path)}`, { quiet: true })
      .then((d) => ({ text: d.content ?? d.text ?? d.source ?? d.raw ?? '' })).catch((e) => ({ error: e.message }))
      .then((src) => { if (ui.overlay !== want) return; want.src = src; repaint(ctx); document.getElementById('ovx-hit')?.scrollIntoView({ block: 'center' }); });
  };
  const pages = pagesOf(p, repoOf(p)), active = pages.find((x) => x.id === state.activeWikiId) || pages[0];
  if (state.overallMode === 'wiki' && active && !ui.lineage.has(active.id)) {
    ui.lineage.set(active.id, null);
    api(`/api/projects/${pid}/lineage?wikiId=${enc(active.id)}`, { quiet: true })
      .then((d) => d.lineage || d).catch((e) => ({ error: `追溯链不可用 · ${e.message}` }))
      .then((L) => { ui.lineage.set(active.id, L); repaint(ctx); });
  }
  el.querySelector('[data-form="mount"]')?.addEventListener('submit', (e) => { e.preventDefault();
    const f = new FormData(e.target);
    busy(async () => { const d = await api(`/api/projects/${pid}/repos`, { method: 'POST', body: { path: f.get('path'), role: f.get('role') }, busy: '挂载 Repo' });
      ui.repoId = d.repo?.id ?? ui.repoId; await ctx.refreshProject(); ctx.showToast('Repo 已挂载'); }); });
  el.querySelector('[data-act="repo-sel"]')?.addEventListener('change', (e) => {
    ui.repoId = e.target.value; ui.flowId = 'all'; closeOverlay(); repaint(ctx);
  });
  el.querySelector('[data-act="q"]')?.addEventListener('input', (e) => {
    ui.q = e.target.value; const pos = e.target.selectionStart; repaint(ctx);
    const inp = document.querySelector('.ovx [data-act="q"]'); inp?.focus(); inp?.setSelectionRange(pos, pos); });
  el.addEventListener('click', (e) => {
    const t = e.target.closest('[data-act], [data-cite]'); if (!t || !el.contains(t)) return;
    if (t.dataset.cite) { const c = parseCite(t.dataset.cite, p); return c ? openFile(c.rid, c.path, c.line, null) : ctx.showToast('无法解析引用', 'warn'); }
    const { act, id } = t.dataset;
    if (act === 'repo') { ui.repoId = id; ui.flowId = 'all'; closeOverlay(); repaint(ctx); }
    else if (act === 'mode') {
      if (t.dataset.m === 'projects') return ctx.openProjectsTab ? ctx.openProjectsTab() : (state.overallMode = 'projects', ctx.render());
      state.overallMode = ['wiki', 'rules'].includes(t.dataset.m) ? t.dataset.m : 'overview';
      closeOverlay(); repaint(ctx);
    }
    else if (act === 'archify') busy(async () => { await api(`/api/projects/${pid}/repos/${rid()}/archify`, { method: 'POST', busy: 'Archify 分析' }); await ctx.refreshProject(); ctx.showToast('架构图已刷新'); });
    else if (act === 'del-rule') busy(async () => {
      await api(`/api/projects/${pid}/graph/rules/${enc(id)}`, { method: 'DELETE', busy: '移除铁律' });
      await ctx.refreshProject(); ctx.showToast('已移除该条铁律');
    });
    else if (act === 'flow') { ui.flowId = id; repaint(ctx); }
    else if (act === 'node') {
      const a = archOf(p, repoOf(p));
      const n = (a.nodes || []).find((x) => x.id === id);
      if (a.isPanorama && n?.repoId) {
        ui.repoId = n.repoId; ui.flowId = 'all'; closeOverlay();
        ctx.showToast(`已下钻单仓：${n.fullName || n.label}`);
        return repaint(ctx);
      }
      const f = n?.files?.[0] ?? n?.path;
      const targetRid = ui.repoId === '__panorama__' ? (n?.repoId || p.repos?.[0]?.id) : ui.repoId;
      if (f) openFile(targetRid, typeof f === 'string' ? f : f.path, 0, id);
      else { ui.overlay = { rid: targetRid, node: id }; repaint(ctx); }
    }
    else if (act === 'file') openFile(ui.overlay?.rid || ui.repoId, t.dataset.path);
    else if (act === 'close') { closeOverlay(); repaint(ctx); }
    else if (act === 'story') { ui.story = !ui.story; if (!ui.story) stopPlay(); repaint(ctx); }
    else if (act === 'scene') { ui.frame = Number(t.dataset.i); stopPlay(); repaint(ctx); }
    else if (act === 'play') {
      if (ui.playing) stopPlay();
      else { const a = archOf(p, repoOf(p)); const n = scenes(a, a.nodes || []).length;
        ui.playing = setInterval(() => { ui.frame = (ui.frame + 1) % n; if (ui.frame === n - 1) { repaint(ctx); return stopPlay(); } repaint(ctx); }, 15000); }
      repaint(ctx);
    }
    else if (act === 'fold') { ui.closed.has(id) ? ui.closed.delete(id) : ui.closed.add(id); repaint(ctx); }
    else if (act === 'page') { state.activeWikiId = id; closeOverlay(); repaint(ctx); }
    else if (act === 'hd') document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    else if (act === 'wikiupd') busy(async () => { await api(`/api/projects/${pid}/wiki/update`, { method: 'POST', body: {}, busy: 'openwiki --update' });
      ui.lineage.clear(); await ctx.refreshProject(); ctx.showToast('Wiki 已更新'); });
    else if (act === 'traceall') { ui.traceAll = true; repaint(ctx); }
    else if (act === 'hop') { const k = t.dataset.k;
      if (k === 'codeRefs') { const c = parseCite(id.startsWith('repo://') ? id : `repo://${ui.repoId}/${id}`, p); if (c) openFile(c.rid, c.path, c.line, null); }
      else if (k === 'devTasks') ctx.jumpToDevTask(id);
      else if (k === 'designTickets') ctx.jumpToDesignTicket(id, t.dataset.node || undefined);
      else if (k === 'prdBlocks') ctx.jumpToPrdBlock(id);
      else if (k === 'sources') ctx.jumpToPrdBlock((ui.lineage.get(active?.id)?.prdBlocks || []).map(idOf)[0] || id, { openTrace: true }); }
    else if (act === 'forecast' && active) { ui.forecast.set(active.id, 'busy'); repaint(ctx);
      api(`/api/projects/${pid}/lineage/forecast`, { method: 'POST', body: { wikiId: active.id, lineage: ui.lineage.get(active.id) || null } })
        .then((d) => d.forecast || d).catch(() => null).then((fc) => { fc ? ui.forecast.set(active.id, fc) : ui.forecast.delete(active.id); repaint(ctx); }); }
  });
}

// Scoped styles (style.css carries no .ovx rules); darkroom palette from --ox-dark-* tokens.
const STYLE = `<style>
.ovx{display:flex;flex-direction:column;gap:14px;padding:18px;min-height:100%}
.ovx-bar{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding-bottom:12px;border-bottom:1px solid var(--ox-rule-2)}
.ovx-pill,.ovx-chip{height:30px;padding:0 12px;border:1px solid var(--ox-rule);border-radius:var(--ox-r-pill);font:500 12px/1 var(--ox-f-mono);transition:background var(--ox-d1),color var(--ox-d1),border-color var(--ox-d1)}
.ovx-pill:hover{border-color:var(--ox-fg-3)}.ovx-pill.is-active{background:var(--ox-ink,var(--ox-fg));color:#f7f5f0;border-color:transparent;box-shadow:0 1px 2px rgba(15,14,12,.2)}
.ovx-mount{display:flex;gap:4px}.ovx-mount .ox-input{height:30px;padding:0 10px;font-size:12px;max-width:200px}
.ovx-seg{margin-left:auto;display:inline-flex;padding:3px;gap:2px;border:1px solid var(--ox-rule-2);border-radius:var(--ox-r-pill);background:var(--ox-sunken);box-shadow:inset 0 1px 2px rgba(15,14,12,.05)}
.ovx-seg button{height:26px;padding:0 14px;border-radius:var(--ox-r-pill);font:600 12px/1 var(--ox-f-ui);color:var(--ox-fg-3);display:inline-flex;align-items:center;gap:6px;transition:background var(--ox-d1),color var(--ox-d1),box-shadow var(--ox-d2)}
.ovx-seg button:hover{color:var(--ox-fg)}.ovx-seg button.is-active{background:var(--ox-surface);color:var(--ox-fg);box-shadow:0 1px 2px rgba(15,14,12,.1),0 0 0 1px var(--ox-rule-2)}
.ovx-seg-n{min-width:18px;height:16px;padding:0 5px;border-radius:var(--ox-r-pill);background:var(--ox-accent-wash);color:var(--ox-accent-text);font:600 10.5px/16px var(--ox-f-mono);text-align:center}
.ovx-main{display:flex;gap:14px;align-items:flex-start}.ovx-main>:first-child{flex:1;min-width:0}
.ovx-dark{background:radial-gradient(120% 80% at 0 0,#1b1c20 0,var(--ox-dark) 60%);color:var(--ox-dark-ink);border-radius:var(--ox-r);padding:14px;border:1px solid #000;box-shadow:inset 0 1px 0 rgba(255,255,255,.06),0 18px 40px -24px rgba(15,14,12,.55)}
.ovx-chips{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px}.ovx-chip{height:26px;border-color:var(--ox-dark-line);color:var(--ox-dark-ink-3);background:rgba(255,255,255,.02)}
.ovx-chip:hover{color:var(--ox-dark-ink)}.ovx-chip.is-active{border-color:var(--ox-orange);color:var(--ox-orange);box-shadow:var(--ox-glow)}
.ovx-canvas{overflow:auto;border-radius:var(--ox-r-sm);background-image:radial-gradient(rgba(255,255,255,.05) 1px,transparent 1px);background-size:18px 18px}
.ovx-canvas svg{width:100%;height:auto;max-width:1056px;min-width:680px;display:block}.ovx-lane{fill:rgba(23,24,27,.82);stroke:var(--ox-dark-line);rx:8}
.ovx-lane-t{fill:var(--ox-dark-ink-3);font:600 11px var(--ox-f-mono);letter-spacing:.08em}
.ovx-edge{fill:none;stroke:var(--ox-dark-line);stroke-width:1.4}.ovx-edge.is-on{stroke:rgba(255,122,26,.55)}.ovx-edge.is-dim{opacity:.25}
.ovx-pulse{fill:var(--ox-lime)}
.ovx-node{cursor:pointer}.ovx-node>rect{fill:var(--ox-dark-3);stroke:var(--ox-dark-line);rx:6;transition:stroke var(--ox-d1)}.ovx-node:hover>rect{stroke:var(--ox-orange)}
.ovx-node.is-sel>rect{stroke:var(--ox-orange);stroke-width:1.6}.ovx-node.is-dim{opacity:.3}
.ovx-n-t{fill:var(--ox-dark-ink);font:600 13px var(--ox-f-ui)}.ovx-n-s{fill:var(--ox-dark-ink-3);font:11px var(--ox-f-mono)}
.ovx-story{margin-top:12px;border-top:1px solid var(--ox-dark-line);padding-top:10px}.ovx-story-h{color:var(--ox-dark-ink);font:600 12px var(--ox-f-mono)}
.ovx-story-b{display:grid;grid-template-columns:200px 1fr auto;gap:12px;margin-top:8px;align-items:start}
.ovx-scenes{display:flex;flex-direction:column;gap:4px}.ovx-scene{text-align:left;padding:6px 8px;color:var(--ox-dark-ink-3);border-left:2px solid var(--ox-dark-line)}
.ovx-scene.is-active{color:var(--ox-lime);border-color:var(--ox-lime)}
.ovx-scene-bar{height:2px;border-radius:2px;background:var(--ox-dark-line);margin-bottom:8px}.ovx-scene-bar i{display:block;height:100%;background:var(--ox-lime);transition:width var(--ox-d3)}
.ovx-insp{width:var(--ox-drawer);flex:none;background:var(--ox-surface);border:1px solid var(--ox-rule-2);border-radius:var(--ox-r);box-shadow:var(--ox-sh-1);padding:14px;display:flex;flex-direction:column;gap:8px;max-height:80vh;overflow:hidden}
.ovx-insp-h{display:flex;justify-content:space-between;align-items:center;flex:0 0 auto}.ovx-files{display:flex;flex-direction:column;gap:2px;flex:0 0 auto;max-height:132px;overflow-y:auto;padding-bottom:6px;border-bottom:1px solid var(--ox-rule-2)}
.ovx-file{text-align:left;font:12px var(--ox-f-mono);color:var(--ox-fg-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:0 0 auto;padding:2px 6px;border-radius:5px}.ovx-file:hover{background:var(--ox-hover)}.ovx-file.is-active{color:var(--ox-accent-text);background:var(--ox-accent-wash)}
.ovx-src{font:12px/1.55 var(--ox-f-mono);background:var(--ox-sunken);border-radius:var(--ox-r-sm);padding:8px;overflow:auto;white-space:pre;flex:1 1 auto;min-height:200px}
.ovx-src b{display:inline-block;width:3.5em;color:var(--ox-fg-4);font-weight:400;user-select:none}.ovx-src .is-hit{background:var(--ox-accent-wash)}
.ovx-trace{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:10px 12px;border:1px solid var(--ox-rule-2);border-radius:var(--ox-r);background:var(--ox-surface);box-shadow:var(--ox-sh-1);margin-bottom:14px}
.ovx-trace .ox-chain{flex:1}.ovx-hop,.ovx-trace a,.ovx-cite{cursor:pointer;color:var(--ox-accent-text);margin-left:4px}
.ovx-fc{flex-basis:100%;display:flex;flex-direction:column;gap:4px}
.ovx-wiki-body{display:grid;grid-template-columns:240px 1fr;gap:22px}
.ovx-tree{display:flex;flex-direction:column;gap:6px;position:sticky;top:0;max-height:80vh;overflow:auto;padding-right:10px;border-right:1px solid var(--ox-rule-2)}
.ovx-folder-h{font:600 12px var(--ox-f-mono);color:var(--ox-fg-2);text-align:left}
.ovx-page{display:block;text-align:left;padding:3px 6px 3px 14px;border-radius:5px;color:var(--ox-fg-3)}.ovx-page:hover{background:var(--ox-hover)}.ovx-page.is-active{color:var(--ox-fg);font-weight:600}
.ovx-hds a{display:block;margin-left:22px;font-size:12px;color:var(--ox-fg-4);cursor:pointer}
.ovx-read{font:15px/1.8 var(--ox-f-read);max-width:760px}.ovx-read pre{background:var(--ox-sunken);border-radius:var(--ox-r-sm);padding:10px;overflow:auto;font:12px var(--ox-f-mono)}
.ovx-cite{display:inline-block;padding:1px 7px;border-radius:4px;border:1px solid rgba(255,107,0,.25);background:var(--ox-accent-wash);font:12px/1.5 var(--ox-f-mono);color:var(--ox-accent-text);vertical-align:baseline;white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis;cursor:pointer}
.ovx-cite:hover{border-color:var(--ox-accent);background:rgba(255,107,0,.16)}
.ovx-rules{display:flex;flex-direction:column;gap:16px}
.ovx-rules-head{display:flex;justify-content:space-between;align-items:flex-end;gap:12px;flex-wrap:wrap}
.ovx-eyebrow{font:600 10.5px/1 var(--ox-f-mono);letter-spacing:.14em;color:var(--ox-fg-4)}
.ovx-rules-title{margin:6px 0 0;font:600 22px/1.2 var(--ox-f-read);letter-spacing:-.01em;color:var(--ox-fg)}
.ovx-stats{display:flex;gap:6px}.ovx-stats span{height:26px;display:inline-flex;align-items:center;gap:5px;padding:0 10px;border-radius:var(--ox-r-pill);border:1px solid var(--ox-rule-2);background:var(--ox-sunken);font:500 11px var(--ox-f-mono);color:var(--ox-fg-3)}.ovx-stats b{color:var(--ox-fg)}
.ovx-rules-body{display:grid;grid-template-columns:minmax(0,1fr) 300px;gap:16px;align-items:start}
.ovx-rule-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:12px}
.ovx-rule{position:relative;display:flex;flex-direction:column;gap:8px;padding:16px 16px 14px 18px;background:var(--ox-surface);border:1px solid var(--ox-rule-2);border-radius:var(--ox-r);box-shadow:var(--ox-sh-1);overflow:hidden;transition:border-color var(--ox-d2),transform var(--ox-d2) var(--ox-ease)}
.ovx-rule::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;background:var(--ox-accent)}.ovx-rule.is-warn::before{background:var(--ox-fg-4)}
.ovx-rule:hover{border-color:var(--ox-rule);transform:translateY(-1px)}
.ovx-rule-h{display:flex;align-items:center;gap:6px;font:600 10px/1 var(--ox-f-mono);letter-spacing:.1em}
.ovx-lock{padding:4px 7px;border-radius:var(--ox-r-pill);background:var(--ox-ink,var(--ox-fg));color:#f7f5f0}
.ovx-sev{padding:3px 6px;border-radius:var(--ox-r-pill);border:1px solid rgba(255,107,0,.3);color:var(--ox-accent-text)}.is-warn .ovx-sev{border-color:var(--ox-rule);color:var(--ox-fg-3)}
.ovx-rule-id{margin-left:auto;color:var(--ox-fg-4);font-weight:500}
.ovx-rule-t{margin:2px 0 0;font:600 15px/1.4 var(--ox-f-ui);color:var(--ox-fg)}
.ovx-rule-b{margin:0;font:14px/1.7 var(--ox-f-read);color:var(--ox-fg-2);white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word}
.ovx-rule-f{display:flex;flex-wrap:wrap;gap:5px;margin-top:auto;padding-top:10px;border-top:1px solid var(--ox-rule-2)}
.ovx-tag{display:inline-flex;align-items:center;height:22px;padding:0 8px;border-radius:var(--ox-r-pill);border:1px solid var(--ox-rule-2);background:var(--ox-sunken);font:500 11px/1 var(--ox-f-mono);color:var(--ox-fg-3);white-space:nowrap}
.ovx-tag--link{border-color:rgba(255,107,0,.25);background:var(--ox-accent-wash);color:var(--ox-accent-text)}button.ovx-tag--link{cursor:pointer}button.ovx-tag--link:hover{border-color:var(--ox-accent)}
.ovx-rules-side{display:flex;flex-direction:column;gap:12px;position:sticky;top:0}
.ovx-rule-form,.ovx-topo{display:flex;flex-direction:column;gap:8px;padding:14px;background:var(--ox-surface);border:1px solid var(--ox-rule-2);border-radius:var(--ox-r);box-shadow:var(--ox-sh-1)}
.ovx-rule-form .ox-input{font-size:13px;padding:8px 10px}.ovx-rule-form textarea{resize:vertical;min-height:72px}
.ovx-side-h{font:600 11px/1 var(--ox-f-mono);letter-spacing:.1em;color:var(--ox-fg-3);text-transform:uppercase}
.ovx-topo{max-height:46vh;overflow:auto}.ovx-topo-g{display:flex;flex-direction:column;gap:5px;padding-top:6px}
.ovx-topo-k{font:600 12px var(--ox-f-ui);color:var(--ox-fg-2)}.ovx-topo-k span{font:500 11px var(--ox-f-mono);color:var(--ox-fg-4);margin-left:4px}
.ovx-topo-l{display:flex;flex-wrap:wrap;gap:4px}.ovx-topo-n{padding:3px 8px;border-radius:6px;border:1px solid var(--ox-rule-2);font:12px/1.4 var(--ox-f-mono);color:var(--ox-fg-3)}
@media (max-width:1100px){.ovx-rules-body{grid-template-columns:1fr}.ovx-rules-side{position:static}}
</style>`;
