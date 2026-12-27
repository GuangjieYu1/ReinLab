// 01 概览 OVERALL — Archify 全屏交互架构图 + GitDiagram 1分钟解说视频 + OpenWiki 阅读器
// 严格遵循「每面 1 个主角」：绝不把 Wiki 文本与架构图并排挤在一屏；节点详情仅在点击时以滑出抽屉披露。

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (m) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[m]));
}

let videoTimer = null;
function stopVideoTimer() {
  if (videoTimer) {
    clearInterval(videoTimer);
    videoTimer = null;
  }
}

function ensureOverallStyles() {
  if (typeof document === 'undefined') return;
  if (document.getElementById('en-ov-scoped-style')) return;
  const st = document.createElement('style');
  st.id = 'en-ov-scoped-style';
  st.textContent = `
    @keyframes enOvPulse {
      from { stroke-dashoffset: 64; }
      to   { stroke-dashoffset: 0; }
    }
    @keyframes enOvSlideIn {
      from { transform: translateX(24px); opacity: 0; }
      to   { transform: translateX(0); opacity: 1; }
    }
    @keyframes enOvScan {
      0% { transform: translateX(-100%); }
      100% { transform: translateX(260%); }
    }
    .en-ov-root {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
      min-width: 0;
      overflow: hidden;
      background: var(--rh-paper, #f0eeea);
      color: var(--rh-ink, #141213);
      position: relative;
    }
    .en-ov-topbar {
      flex: none;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 8px 16px;
      background: var(--rh-white, #fbfbf9);
      border-bottom: 1.5px solid var(--rh-ink, #141213);
      min-width: 0;
      flex-wrap: wrap;
    }
    .en-ov-repos {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      flex-wrap: wrap;
    }
    .en-ov-repo-pill {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 5px 11px;
      border: 1.5px solid var(--rh-ink, #141213);
      background: var(--rh-white, #fbfbf9);
      color: var(--rh-ink, #141213);
      font: 600 12px/1.1 var(--rh-f-mono, 'IBM Plex Mono', monospace);
      cursor: pointer;
      transition: background .15s, color .15s, border-color .15s;
    }
    .en-ov-repo-pill:hover { background: var(--rh-paper, #f0eeea); }
    .en-ov-repo-pill[data-on="1"] {
      background: var(--rh-ink, #141213);
      color: var(--rh-white, #fbfbf9);
    }
    .en-ov-repo-pill .dot {
      width: 6px;
      height: 6px;
      background: var(--rh-accent, #ff7a1a);
      display: inline-block;
      flex: none;
    }
    .en-ov-repo-pill[data-on="0"] .dot { background: var(--rh-ink-4, #9a9792); }
    .en-ov-add-btn {
      padding: 5px 10px;
      border: 1.5px dashed var(--rh-ink-3, #6b6865);
      background: transparent;
      color: var(--rh-ink-2, #3a3837);
      font: 600 11.5px/1.1 var(--rh-f-mono, 'IBM Plex Mono', monospace);
      cursor: pointer;
    }
    .en-ov-add-btn:hover {
      border-style: solid;
      border-color: var(--rh-ink, #141213);
      color: var(--rh-ink, #141213);
      background: var(--rh-paper, #f0eeea);
    }
    .en-ov-actions {
      display: flex;
      align-items: center;
      gap: 10px;
      flex: none;
    }
    .en-ov-toggle {
      display: inline-flex;
      border: 2px solid var(--rh-ink, #141213);
      background: var(--rh-white, #fbfbf9);
      box-shadow: 2px 2px 0 rgba(20, 18, 19, 0.14);
    }
    .en-ov-toggle-btn {
      padding: 6px 15px;
      border: 0;
      background: var(--rh-white, #fbfbf9);
      color: var(--rh-ink, #141213);
      font: 700 12.5px/1.1 var(--rh-f-display, 'Archivo', sans-serif);
      letter-spacing: 0.02em;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: background .15s, color .15s;
    }
    .en-ov-toggle-btn + .en-ov-toggle-btn {
      border-left: 1.5px solid var(--rh-ink, #141213);
    }
    .en-ov-toggle-btn[data-on="1"] {
      background: var(--rh-ink, #141213);
      color: var(--rh-signal, #c2f63a);
    }
    .en-ov-toggle-btn:hover:not([data-on="1"]) {
      background: var(--rh-paper, #f0eeea);
    }
    .en-ov-refresh-btn {
      padding: 6px 11px;
      border: 1.5px solid var(--rh-line, #c9c6c0);
      background: var(--rh-white, #fbfbf9);
      color: var(--rh-ink-2, #3a3837);
      font: 600 12px/1.1 var(--rh-f-mono, 'IBM Plex Mono', monospace);
      cursor: pointer;
    }
    .en-ov-refresh-btn:hover {
      border-color: var(--rh-ink, #141213);
      color: var(--rh-ink, #141213);
      background: var(--rh-paper, #f0eeea);
    }
    /* Archify Darkroom */
    .en-ov-stage {
      flex: 1;
      min-height: 0;
      min-width: 0;
      display: flex;
      flex-direction: column;
      background: var(--rh-dark, #111012);
      color: var(--rh-white, #fbfbf9);
      position: relative;
      overflow: hidden;
    }
    .en-ov-hud {
      flex: none;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 14px;
      padding: 10px 18px;
      border-bottom: 1px solid #262326;
      background: rgba(17, 16, 18, 0.96);
      flex-wrap: wrap;
    }
    .en-ov-flow-chips {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .en-ov-flow-chip {
      padding: 5px 10px;
      border: 1px solid #3c383b;
      background: #1b191c;
      color: #cfccc7;
      font: 500 11px/1.1 var(--rh-f-mono, 'IBM Plex Mono', monospace);
      cursor: pointer;
      transition: all .15s;
    }
    .en-ov-flow-chip:hover {
      border-color: #ff7a1a;
      color: #fbfbf9;
    }
    .en-ov-flow-chip[data-on="1"] {
      background: #ff7a1a;
      border-color: #ff7a1a;
      color: #141213;
      font-weight: 700;
    }
    .en-ov-canvas {
      flex: 1;
      min-height: 0;
      min-width: 0;
      overflow: auto;
      display: grid;
      place-items: center;
      padding: 14px 20px;
      background-image:
        radial-gradient(rgba(255, 255, 255, 0.055) 1px, transparent 1px);
      background-size: 22px 22px;
      position: relative;
    }
    .en-ov-svg {
      width: 100%;
      max-width: 1240px;
      height: auto;
      max-height: 100%;
      display: block;
    }
    .en-ov-edge {
      fill: none;
      stroke: #464245;
      stroke-width: 1.6;
      transition: stroke .18s, opacity .18s, stroke-width .18s;
    }
    .en-ov-edge.is-flow {
      stroke: #ff7a1a;
      stroke-width: 2.2;
    }
    .en-ov-edge.is-dim { opacity: 0.16; }
    .en-ov-edge.is-lit {
      stroke: #c2f63a;
      stroke-width: 2.6;
      opacity: 1;
    }
    .en-ov-pulse {
      fill: none;
      stroke: #c2f63a;
      stroke-width: 2.8;
      stroke-linecap: square;
      stroke-dasharray: 10 54;
      animation: enOvPulse 1.75s linear infinite;
      pointer-events: none;
      filter: drop-shadow(0 0 4px rgba(194, 246, 58, 0.85));
    }
    .en-ov-node {
      cursor: pointer;
      transition: opacity .18s;
    }
    .en-ov-node .box {
      fill: #1b191c;
      stroke: #3c383b;
      stroke-width: 1.4;
      transition: fill .15s, stroke .15s, stroke-width .15s;
    }
    .en-ov-node:hover .box {
      fill: #242126;
      stroke: #ff7a1a;
      stroke-width: 2;
    }
    .en-ov-node.is-selected .box {
      fill: #262228;
      stroke: #c2f63a;
      stroke-width: 2.4;
    }
    .en-ov-node.is-dim { opacity: 0.24; }
    .en-ov-node.is-lit .box {
      stroke: #ff7a1a;
      stroke-width: 2;
    }
    /* Slide-over Inspector Drawer */
    .en-ov-drawer {
      position: absolute;
      top: 0;
      right: 0;
      bottom: 0;
      width: 440px;
      max-width: 92%;
      background: var(--rh-white, #fbfbf9);
      color: var(--rh-ink, #141213);
      border-left: 2px solid var(--rh-ink, #141213);
      box-shadow: -12px 0 36px rgba(0, 0, 0, 0.42);
      z-index: 30;
      display: flex;
      flex-direction: column;
      min-height: 0;
      animation: enOvSlideIn .2s cubic-bezier(.16,1,.3,1);
    }
    .en-ov-drawer-hd {
      flex: none;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 12px 16px;
      background: var(--rh-ink, #141213);
      color: var(--rh-white, #fbfbf9);
      border-bottom: 1.5px solid var(--rh-ink, #141213);
    }
    .en-ov-drawer-body {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .en-ov-file-btn {
      width: 100%;
      text-align: left;
      padding: 7px 10px;
      border: 1px solid var(--rh-line, #c9c6c0);
      background: var(--rh-white, #fbfbf9);
      color: var(--rh-ink, #141213);
      font: 500 11.5px/1.3 var(--rh-f-mono, 'IBM Plex Mono', monospace);
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      cursor: pointer;
    }
    .en-ov-file-btn:hover { background: var(--rh-paper, #f0eeea); border-color: var(--rh-ink, #141213); }
    .en-ov-file-btn[data-on="1"] {
      background: var(--rh-ink, #141213);
      color: var(--rh-signal, #c2f63a);
      border-color: var(--rh-ink, #141213);
    }
    .en-ov-code {
      background: #141213;
      color: #eceae4;
      border: 1.5px solid #2d2a2c;
      font: 400 11.5px/1.55 var(--rh-f-mono, 'IBM Plex Mono', monospace);
      overflow: auto;
      max-height: 300px;
      padding: 10px 0;
    }
    .en-ov-code-line {
      display: flex;
      padding: 0 12px;
      white-space: pre;
    }
    .en-ov-code-line.hl {
      background: rgba(255, 122, 26, 0.22);
      border-left: 3px solid #ff7a1a;
      padding-left: 9px;
    }
    .en-ov-code-ln {
      width: 34px;
      flex: none;
      color: #6b6865;
      user-select: none;
      text-align: right;
      padding-right: 10px;
    }
    /* GitDiagram Collapsible Video Strip */
    .en-ov-video-strip {
      flex: none;
      background: #181619;
      color: #fbfbf9;
      border-top: 1.5px solid #2e2b2e;
    }
    .en-ov-video-bar {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 9px 18px;
      background: #181619;
      color: #fbfbf9;
      border: 0;
      cursor: pointer;
      text-align: left;
    }
    .en-ov-video-bar:hover { background: #211e22; }
    .en-ov-video-panel {
      border-top: 1px solid #2e2b2e;
      padding: 14px 18px 16px;
      background: #111012;
      display: grid;
      grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr);
      gap: 18px;
      align-items: stretch;
    }
    @media (max-width: 960px) {
      .en-ov-video-panel { grid-template-columns: 1fr; }
    }
    /* OpenWiki Editorial Reader */
    .en-ov-wiki {
      flex: 1;
      min-height: 0;
      min-width: 0;
      display: grid;
      grid-template-columns: 282px minmax(0, 1fr);
      background: var(--rh-paper, #f0eeea);
      position: relative;
      overflow: hidden;
    }
    .en-ov-wiki-nav {
      background: var(--rh-white, #fbfbf9);
      border-right: 1.5px solid var(--rh-ink, #141213);
      display: flex;
      flex-direction: column;
      min-height: 0;
      min-width: 0;
    }
    .en-ov-tree-folder {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding: 8px 12px;
      border: 0;
      border-top: 1px solid var(--rh-line-2, #dcdad5);
      border-bottom: 1px solid var(--rh-line-2, #dcdad5);
      background: #f4f2ed;
      color: var(--rh-ink-2, #3a3837);
      font: 700 11px/1.2 var(--rh-f-mono, 'IBM Plex Mono', monospace);
      letter-spacing: .04em;
      cursor: pointer;
      text-align: left;
    }
    .en-ov-tree-folder:hover { background: #eae7e0; color: var(--rh-ink, #141213); }
    .en-ov-wiki-page-btn {
      width: 100%;
      text-align: left;
      padding: 8px 12px 8px 22px;
      border: 0;
      border-left: 3px solid transparent;
      border-bottom: 1px solid #eeece7;
      background: var(--rh-white, #fbfbf9);
      color: var(--rh-ink, #141213);
      cursor: pointer;
      display: flex;
      flex-direction: column;
      gap: 2px;
      transition: background .12s, border-color .12s;
    }
    .en-ov-wiki-page-btn:hover { background: var(--rh-paper, #f0eeea); }
    .en-ov-wiki-page-btn[data-on="1"] {
      background: var(--rh-ink, #141213);
      color: var(--rh-white, #fbfbf9);
      border-left-color: var(--rh-accent, #ff7a1a);
    }
    .en-ov-tree-headings {
      background: #f7f5f0;
      border-bottom: 1px solid var(--rh-line-2, #dcdad5);
      padding: 4px 0 6px;
    }
    .en-ov-tree-h-btn {
      width: 100%;
      text-align: left;
      padding: 4px 12px 4px 32px;
      border: 0;
      background: transparent;
      color: var(--rh-ink-2, #3a3837);
      font: 500 11.5px/1.35 var(--rh-f-ui, sans-serif);
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 5px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .en-ov-tree-h-btn.lvl-3 {
      padding-left: 44px;
      font-size: 11px;
      color: var(--rh-ink-3, #6b6865);
    }
    .en-ov-tree-h-btn:hover {
      background: #eae7e0;
      color: var(--rh-ink, #141213);
    }
    .en-ov-wiki-reader {
      min-height: 0;
      min-width: 0;
      overflow-y: auto;
      padding: 28px 36px 56px;
    }
    .en-ov-wiki-sheet {
      max-width: 800px;
      margin: 0 auto;
      background: var(--rh-white, #fbfbf9);
      border: 1.5px solid var(--rh-ink, #141213);
      box-shadow: 5px 5px 0 rgba(20, 18, 19, 0.07);
      padding: 34px 42px;
      color: var(--rh-ink, #141213);
    }
    .en-ov-wiki-prose {
      font: 400 14.5px/1.82 var(--rh-f-read, 'Noto Serif SC', 'Songti SC', serif);
      color: #201e1f;
    }
    .en-ov-wiki-prose h1 {
      font: 800 22px/1.3 var(--rh-f-display, 'Archivo', sans-serif);
      margin: 0 0 14px;
      padding-bottom: 10px;
      border-bottom: 1.5px solid var(--rh-ink, #141213);
    }
    .en-ov-wiki-prose h2 {
      font: 700 16px/1.35 var(--rh-f-display, 'Archivo', sans-serif);
      margin: 24px 0 10px;
      color: var(--rh-ink, #141213);
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .en-ov-wiki-prose h2::before {
      content: '';
      width: 6px;
      height: 14px;
      background: var(--rh-accent, #ff7a1a);
      display: inline-block;
      flex: none;
    }
    .en-ov-wiki-prose h3 {
      font: 700 14px/1.4 var(--rh-f-display, 'Archivo', sans-serif);
      margin: 18px 0 6px;
    }
    .en-ov-wiki-prose p { margin: 8px 0 12px; }
    .en-ov-wiki-prose ul { margin: 6px 0 14px; padding-left: 20px; }
    .en-ov-wiki-prose li { margin: 4px 0; }
    .en-ov-wiki-prose pre {
      background: #141213;
      color: #eceae4;
      padding: 12px 14px;
      overflow-x: auto;
      font: 400 12px/1.55 var(--rh-f-mono, 'IBM Plex Mono', monospace);
      margin: 12px 0;
    }
    .en-ov-wiki-prose code {
      background: #eceae4;
      color: #141213;
      padding: 1px 5px;
      font: 500 12px/1.3 var(--rh-f-mono, 'IBM Plex Mono', monospace);
    }
    .en-ov-wiki-prose pre code { background: transparent; color: inherit; padding: 0; }
    .en-ov-cite {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 1px 7px;
      margin: 0 2px;
      border: 1px solid #ff7a1a;
      background: #ffeadb;
      color: #141213;
      font: 600 11px/1.45 var(--rh-f-mono, 'IBM Plex Mono', monospace);
      cursor: pointer;
      vertical-align: baseline;
      text-decoration: none;
    }
    .en-ov-cite:hover {
      background: #141213;
      color: #c2f63a;
      border-color: #141213;
    }
  `;
  document.head.appendChild(st);
}

function getArchifyForRepo(proj, repo) {
  if (!proj || !repo) return null;
  return proj.archifyMap?.[repo.id]
    || proj.archify?.[repo.id]
    || repo.archify
    || null;
}

function inferWikiFolder(p) {
  const key = String(p?.slug || p?.id || p?.file || '').toLowerCase();
  if (/overview|index|readme/.test(key)) return '01 系统总览';
  if (/arch|topo|boundary/.test(key)) return '02 架构与边界';
  if (/pricing|domain|order|core/.test(key)) return '03 核心业务域';
  if (/data|model|schema|api|db/.test(key)) return '04 数据与接口';
  return '05 工程文档';
}

function extractHeadingsFromMarkdown(md) {
  const headings = [];
  const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
  let inCode = false;
  let idx = 0;
  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    const m = line.match(/^(#{2,3})\s+(.+)$/);
    if (m) {
      const level = m[1].length;
      const text = m[2].replace(/[`*_]/g, '').trim();
      headings.push({ id: `wiki-h-${idx}`, text, level });
      idx += 1;
    }
  }
  return headings;
}

function normalizeWikiPages(proj) {
  if (!proj) return [];
  const raw = proj.openwiki?.pages || proj.wiki?.pages || (Array.isArray(proj.openwiki) ? proj.openwiki : null) || (Array.isArray(proj.wiki) ? proj.wiki : null);
  if (Array.isArray(raw) && raw.length) {
    return raw.map((p, idx) => {
      const content = p.content || p.markdown || p.body || '';
      const extracted = extractHeadingsFromMarkdown(content);
      const rawHeadings = Array.isArray(p.headings) && p.headings.length ? p.headings : extracted;
      // Ensure heading ids line up cleanly with rendered DOM ids
      const headings = rawHeadings.map((h, hi) => ({
        id: h.id || `wiki-h-${hi}`,
        domId: `wiki-h-${hi}`,
        text: String(h.text || h.title || '').trim(),
        level: Number(h.level || 2),
      })).filter((h) => h.text);
      return {
        id: p.id || p.slug || p.file || `page-${idx}`,
        slug: p.slug || p.id || `page-${idx}`,
        file: p.file || p.filename || `${p.slug || p.id || 'doc'}.md`,
        folder: p.folder || p.category || inferWikiFolder(p),
        title: p.title || p.name || p.file || `文档 ${idx + 1}`,
        summary: p.summary || '',
        updatedAt: p.updatedAt || proj.openwiki?.updatedAt || proj.wiki?.updatedAt || proj.updatedAt || '',
        content,
        headings,
        linkedPrdBlockIds: Array.isArray(p.linkedPrdBlockIds) ? p.linkedPrdBlockIds : [],
        linkedCodePaths: Array.isArray(p.linkedCodePaths) ? p.linkedCodePaths : [],
        citations: p.citations || extractRepoAnchors(content),
      };
    });
  }
  if (typeof proj.wiki === 'string' && proj.wiki.trim()) {
    return [{
      id: 'overview',
      slug: 'overview',
      file: 'overview.md',
      folder: '01 系统总览',
      title: `${proj.name || '工程'} · 工程档案`,
      summary: 'OpenWiki 基线文档',
      updatedAt: proj.updatedAt || '',
      content: proj.wiki,
      headings: extractHeadingsFromMarkdown(proj.wiki).map((h, hi) => ({ ...h, domId: `wiki-h-${hi}` })),
      citations: extractRepoAnchors(proj.wiki),
    }];
  }
  return [];
}

function extractRepoAnchors(md) {
  const found = [];
  const re = /repo:\/\/([A-Za-z0-9_.-]+)\/([^\s`)\]"'<>#]+)(?:#L(\d+)(?:-L?(\d+))?)?/g;
  let m;
  const seen = new Set();
  while ((m = re.exec(String(md || ''))) !== null) {
    const raw = m[0];
    if (!seen.has(raw)) {
      seen.add(raw);
      found.push({
        raw,
        repoRef: m[1],
        path: m[2],
        startLine: m[3] ? Number(m[3]) : null,
        endLine: m[4] ? Number(m[4]) : (m[3] ? Number(m[3]) : null),
      });
    }
  }
  return found;
}

function parseRepoAnchor(raw) {
  const m = String(raw || '').match(/^repo:\/\/([A-Za-z0-9_.-]+)\/([^#\s]+)(?:#L(\d+)(?:-L?(\d+))?)?$/);
  if (!m) return null;
  return {
    repoRef: m[1],
    path: m[2],
    startLine: m[3] ? Number(m[3]) : null,
    endLine: m[4] ? Number(m[4]) : (m[3] ? Number(m[3]) : null),
  };
}

function resolveRepoFromRef(proj, repoRef) {
  const repos = proj?.repos || [];
  return repos.find((r) => r.id === repoRef || r.name === repoRef)
    || repos.find((r) => r.name?.toLowerCase() === String(repoRef || '').toLowerCase())
    || repos[0]
    || null;
}

function renderInlineMarkdown(text) {
  // Replace repo:// anchors (including optional [`repo://...`] markdown wrappers) before esc()
  const anchors = [];
  const replaced = String(text || '').replace(
    /\[?`?(repo:\/\/[A-Za-z0-9_.-]+\/[^\s`)\]"'<>#]+(?:#L\d+(?:-L?\d+)?)?)`?\]?/g,
    (_, url) => {
      const idx = anchors.length;
      anchors.push(url);
      return `@@ANCHOR_${idx}@@`;
    },
  );
  let html = esc(replaced);
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/\*([^*]+)\*/g, '<em>$1</em>');
  html = html.replace(/@@ANCHOR_(\d+)@@/g, (_, idxStr) => {
    const raw = anchors[Number(idxStr)] || '';
    const parsed = parseRepoAnchor(raw);
    const shortLabel = parsed
      ? `${parsed.repoRef}/${parsed.path}${parsed.startLine ? ` : L${parsed.startLine}${parsed.endLine && parsed.endLine !== parsed.startLine ? `-L${parsed.endLine}` : ''}` : ''}`
      : raw;
    return `<button type="button" class="en-ov-cite" data-wiki-anchor="${esc(raw)}" title="点击查看真实源码切片">↗ ${esc(shortLabel)}</button>`;
  });
  return html;
}

function renderMarkdownToHtml(md) {
  const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
  let out = '';
  let inCode = false;
  let codeBuf = [];
  let inList = false;
  let tableBuf = [];

  const flushList = () => {
    if (inList) {
      out += '</ul>';
      inList = false;
    }
  };

  const flushTable = () => {
    if (!tableBuf.length) return;
    const rows = tableBuf.map((r) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim()));
    const header = rows[0] || [];
    const body = rows.slice(1).filter((r) => !r.every((cell) => /^:?-+:?$/.test(cell)));
    out += `<div style="overflow-x:auto;margin:14px 0"><table style="width:100%;border-collapse:collapse;border:1.5px solid #141213;font:400 12.5px/1.5 var(--rh-f-ui, sans-serif)">`;
    if (header.length) {
      out += `<thead><tr style="background:#141213;color:#fbfbf9">${header.map((h) => `<th style="padding:7px 10px;text-align:left;font:700 11.5px/1.2 var(--rh-f-mono, monospace);border-right:1px solid #2d2a2c">${renderInlineMarkdown(h)}</th>`).join('')}</tr></thead>`;
    }
    if (body.length) {
      out += `<tbody>${body.map((r, ri) => `<tr style="background:${ri % 2 ? '#f6f4ef' : '#fbfbf9'};border-top:1px solid #c9c6c0">${r.map((c) => `<td style="padding:7px 10px;border-right:1px solid #dcdad5;color:#141213">${renderInlineMarkdown(c)}</td>`).join('')}</tr>`).join('')}</tbody>`;
    }
    out += `</table></div>`;
    tableBuf = [];
  };

  let headingIdx = 0;
  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      flushList();
      flushTable();
      if (!inCode) {
        inCode = true;
        codeBuf = [];
      } else {
        out += `<pre><code>${esc(codeBuf.join('\n'))}</code></pre>`;
        inCode = false;
      }
      continue;
    }
    if (inCode) {
      codeBuf.push(line);
      continue;
    }
    if (/^\s*\|.+\|\s*$/.test(line)) {
      flushList();
      tableBuf.push(line);
      continue;
    }
    flushTable();
    if (!line.trim()) {
      flushList();
      continue;
    }
    if (/^###\s+/.test(line)) {
      flushList();
      const hid = `wiki-h-${headingIdx++}`;
      out += `<h3 id="${hid}" data-wiki-heading="${hid}">${renderInlineMarkdown(line.replace(/^###\s+/, ''))}</h3>`;
    } else if (/^##\s+/.test(line)) {
      flushList();
      const hid = `wiki-h-${headingIdx++}`;
      out += `<h2 id="${hid}" data-wiki-heading="${hid}">${renderInlineMarkdown(line.replace(/^##\s+/, ''))}</h2>`;
    } else if (/^#\s+/.test(line)) {
      flushList();
      out += `<h1>${renderInlineMarkdown(line.replace(/^#\s+/, ''))}</h1>`;
    } else if (/^>\s?/.test(line)) {
      flushList();
      out += `<blockquote style="margin:12px 0;padding:8px 14px;border-left:3px solid #ff7a1a;background:#f7f5f0;color:#3a3837">${renderInlineMarkdown(line.replace(/^>\s?/, ''))}</blockquote>`;
    } else if (/^[-*]\s+/.test(line)) {
      if (!inList) {
        out += '<ul>';
        inList = true;
      }
      out += `<li>${renderInlineMarkdown(line.replace(/^[-*]\s+/, ''))}</li>`;
    } else if (/^\d+\.\s+/.test(line)) {
      if (!inList) {
        out += '<ul>';
        inList = true;
      }
      out += `<li>${renderInlineMarkdown(line.replace(/^\d+\.\s+/, ''))}</li>`;
    } else {
      flushList();
      out += `<p>${renderInlineMarkdown(line)}</p>`;
    }
  }
  flushList();
  flushTable();
  if (inCode && codeBuf.length) {
    out += `<pre><code>${esc(codeBuf.join('\n'))}</code></pre>`;
  }
  return out || `<p style="color:#6b6865">暂无文档内容，请点击「openwiki --update 增量更新」。</p>`;
}

function truncateVisual(str, maxUnits) {
  const s = String(str ?? '').trim();
  let units = 0;
  let out = '';
  for (const ch of s) {
    const code = ch.codePointAt(0) || 0;
    const w = code > 0x2e7f ? 2 : 1;
    if (units + w > maxUnits) {
      return `${out.trimEnd()}…`;
    }
    units += w;
    out += ch;
  }
  return out;
}

function buildArchifySvg(arch, { selectedNodeId = '', activeFlowId = '' } = {}) {
  if (!arch || !arch.nodes?.length) {
    return `
      <div style="text-align:center;padding:48px 24px;color:#9a9792;font-family:var(--rh-f-mono, monospace)">
        <div style="font-size:13px;color:#fbfbf9;margin-bottom:6px">尚未生成该仓库的 Archify 架构拓扑</div>
        <div style="font-size:11.5px">请点击右上角「↻ 刷新」扫描当前绑定仓库的目录与调用流。</div>
      </div>`;
  }

  const layerOrder = ['ui', 'api', 'core', 'data'];
  const layerMeta = {
    ui: { code: '01', name: 'SURFACE / UI', color: '#60b8ff' },
    api: { code: '02', name: 'GATEWAY / API', color: '#ff7a1a' },
    core: { code: '03', name: 'DOMAIN / CORE', color: '#c2f63a' },
    data: { code: '04', name: 'DATA / INFRA', color: '#b48bff' },
  };
  const buckets = { ui: [], api: [], core: [], data: [] };
  for (const n of arch.nodes) {
    const key = buckets[n.layer] ? n.layer : 'core';
    buckets[key].push(n);
  }
  const activeLayers = layerOrder.filter((l) => buckets[l].length > 0);
  const colW = 226;
  const gapX = 52;
  const padX = 28;
  const padY = 56;
  const nodeW = 204;
  const nodeH = 84;
  const gapY = 26;
  const maxRows = Math.max(1, ...activeLayers.map((l) => buckets[l].length));
  const width = Math.max(920, padX * 2 + activeLayers.length * colW + Math.max(0, activeLayers.length - 1) * gapX);
  const height = Math.max(410, padY + maxRows * (nodeH + gapY) + 34);

  const pos = new Map();
  activeLayers.forEach((layer, ci) => {
    const x = padX + ci * (colW + gapX) + 11;
    const count = buckets[layer].length;
    const colHeight = count * nodeH + Math.max(0, count - 1) * gapY;
    const startY = padY + Math.max(0, ((maxRows * (nodeH + gapY) - gapY) - colHeight) / 2);
    buckets[layer].forEach((n, ri) => {
      const y = startY + ri * (nodeH + gapY);
      pos.set(n.id, { x, y, cx: x + nodeW / 2, cy: y + nodeH / 2, node: n, layer });
    });
  });

  const activeFlow = (arch.flows || []).find((f) => f.id === activeFlowId) || arch.flows?.[0] || null;
  const flowEdgeSet = new Set();
  const flowNodeSet = new Set(activeFlow?.nodeIds || []);
  if (activeFlow?.nodeIds?.length >= 2) {
    for (let i = 0; i < activeFlow.nodeIds.length - 1; i++) {
      flowEdgeSet.add(`${activeFlow.nodeIds[i]}->${activeFlow.nodeIds[i + 1]}`);
    }
  }

  const lanesSvg = activeLayers.map((l, ci) => {
    const x = padX + ci * (colW + gapX);
    const meta = layerMeta[l];
    return `
      <g class="en-ov-lane">
        <rect x="${x}" y="14" width="${colW}" height="${height - 28}" fill="rgba(255,255,255,0.022)" stroke="#272427" stroke-dasharray="4 4"/>
        <rect x="${x}" y="14" width="${colW}" height="3" fill="${meta.color}" opacity="0.85"/>
        <text x="${x + 12}" y="35" fill="#9a9792" font-family="IBM Plex Mono, monospace" font-size="10.5" font-weight="600" letter-spacing="1.2">${meta.code} ${meta.name}</text>
        <text x="${x + colW - 12}" y="35" text-anchor="end" fill="#5e5a57" font-family="IBM Plex Mono, monospace" font-size="9.5">${buckets[l].length} MOD</text>
      </g>`;
  }).join('');

  const edgesSvg = (arch.edges || []).map((e, idx) => {
    const a = pos.get(e.from);
    const b = pos.get(e.to);
    if (!a || !b) return '';
    const sameCol = Math.abs(a.x - b.x) < 12;
    const x1 = sameCol ? a.cx : (a.x < b.x ? a.x + nodeW : a.x);
    const y1 = sameCol ? (a.y < b.y ? a.y + nodeH : a.y) : a.cy;
    const x2 = sameCol ? b.cx : (a.x < b.x ? b.x : b.x + nodeW);
    const y2 = sameCol ? (a.y < b.y ? b.y : b.y + nodeH) : b.cy;
    const mx = (x1 + x2) / 2;
    const d = sameCol
      ? `M ${x1} ${y1} C ${x1 + 44} ${(y1 + y2) / 2}, ${x2 + 44} ${(y1 + y2) / 2}, ${x2} ${y2}`
      : `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`;
    const isFlow = flowEdgeSet.has(`${e.from}->${e.to}`) || (!flowEdgeSet.size && (e.kind === 'flow' || idx < 4));
    const labelX = sameCol ? x1 + 48 : mx;
    const labelY = (y1 + y2) / 2 - 6;
    return `
      <g class="en-ov-edge-group" data-edge-from="${esc(e.from)}" data-edge-to="${esc(e.to)}">
        <path class="en-ov-edge ${isFlow ? 'is-flow' : ''}" d="${d}" marker-end="url(#en-ov-arr-${isFlow ? 'on' : 'dim'})"/>
        ${isFlow ? `<path class="en-ov-pulse" d="${d}"/>` : ''}
        ${e.label ? `<text x="${labelX}" y="${labelY}" text-anchor="middle" fill="${isFlow ? '#ff9d54' : '#73706c'}" font-family="IBM Plex Mono, monospace" font-size="9.5">${esc(e.label)}</text>` : ''}
      </g>`;
  }).join('');

  const nodeClipsSvg = [...pos.values()].map(({ x, y }, idx) => `
    <clipPath id="en-ov-clip-${idx}">
      <rect x="${x + 10}" y="${y + 2}" width="${nodeW - 22}" height="${nodeH - 4}"/>
    </clipPath>
    <clipPath id="en-ov-clip-bot-${idx}">
      <rect x="${x + 10}" y="${y + nodeH - 28}" width="${nodeW - 72}" height="26"/>
    </clipPath>`).join('');

  const nodesSvg = [...pos.values()].map(({ x, y, node, layer }, idx) => {
    const meta = layerMeta[layer] || layerMeta.core;
    const isSel = node.id === selectedNodeId;
    const inFlow = flowNodeSet.has(node.id);
    const fullTitle = String(node.label || node.id || '');
    const fullRole = String(node.role || node.summary || node.key || '');
    const title = truncateVisual(fullTitle, 20);
    const role = truncateVisual(fullRole, 25);
    const fileCount = node.fileCount ?? (node.files?.length || 0);
    const resp = truncateVisual((node.responsibilities || []).slice(0, 2).join(' · ') || node.key || 'click to inspect', 18);
    const stripeColor = isSel ? '#c2f63a' : (inFlow ? '#ff7a1a' : meta.color);
    return `
      <g class="en-ov-node ${isSel ? 'is-selected' : ''}" data-ov-node="${esc(node.id)}">
        <title>${esc(fullTitle)}${fullRole ? ` — ${esc(fullRole)}` : ''}</title>
        <rect class="box" x="${x}" y="${y}" width="${nodeW}" height="${nodeH}"/>
        <rect x="${x}" y="${y}" width="4" height="${nodeH}" fill="${stripeColor}"/>
        <circle cx="${x + nodeW - 14}" cy="${y + 15}" r="3.2" fill="${inFlow ? '#c2f63a' : '#4a4649'}"/>
        <g clip-path="url(#en-ov-clip-${idx})">
          <text x="${x + 13}" y="${y + 24}" fill="#fbfbf9" font-family="Archivo, sans-serif" font-size="13" font-weight="700">${esc(title)}</text>
          <text x="${x + 13}" y="${y + 43}" fill="#a9a5a0" font-family="IBM Plex Mono, monospace" font-size="10">${esc(role)}</text>
        </g>
        <rect x="${x + nodeW - 56}" y="${y + nodeH - 24}" width="46" height="16" fill="#272427"/>
        <text x="${x + nodeW - 33}" y="${y + nodeH - 12.5}" text-anchor="middle" fill="#dedbd6" font-family="IBM Plex Mono, monospace" font-size="9.5" font-weight="600">${fileCount}F</text>
        <g clip-path="url(#en-ov-clip-bot-${idx})">
          <text x="${x + 13}" y="${y + nodeH - 12.5}" fill="#76726e" font-family="IBM Plex Mono, monospace" font-size="9.5">${esc(resp)}</text>
        </g>
      </g>`;
  }).join('');

  return `
    <svg class="en-ov-svg" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <marker id="en-ov-arr-dim" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 0 1 L 10 5 L 0 9 z" fill="#5e5a57"/>
        </marker>
        <marker id="en-ov-arr-on" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 0 1 L 10 5 L 0 9 z" fill="#ff7a1a"/>
        </marker>
        ${nodeClipsSvg}
      </defs>
      ${lanesSvg}
      ${edgesSvg}
      ${nodesSvg}
    </svg>`;
}

function buildStoryboardScenes(proj, repo, arch) {
  const repoNames = (proj?.repos || []).map((r) => r.name).join(' + ') || '当前工程';
  const nodeLabels = (arch?.nodes || []).slice(0, 4).map((n) => n.label);
  const flowName = arch?.flows?.[0]?.name || '核心业务主链路';
  const prdTitle = proj?.prd?.title || proj?.name || '工程规格';
  const stackStr = (arch?.stack || ['Node.js', 'PostgreSQL', 'HTML/JS']).slice(0, 4).join(' / ');
  return [
    {
      idx: 0,
      time: '00:00 — 00:15',
      tag: 'SCENE 01 · 工程边界',
      title: `一档多仓：${repoNames}`,
      caption: `本工程将 ${proj?.repos?.length || 1} 个真实代码仓库纳入同一档案（${proj?.name || 'ENGR'}），技术栈为 ${stackStr}，无需翻文件树即可在 Archify 一眼看懂边界。`,
      nodes: (proj?.repos || []).map((r) => r.name).slice(0, 3),
      accent: '#ff7a1a',
    },
    {
      idx: 1,
      time: '00:15 — 00:30',
      tag: 'SCENE 02 · 主干信号流',
      title: `主链路：${flowName}`,
      caption: `请求从表现层进入网关路由，穿过核心领域模块（${nodeLabels.join(' → ') || 'UI → API → Domain → Data'}），任何分支 Merge 都会自动重扫拓扑。`,
      nodes: nodeLabels.length ? nodeLabels : ['SURFACE', 'GATEWAY', 'DOMAIN', 'DATA'],
      accent: '#c2f63a',
    },
    {
      idx: 2,
      time: '00:30 — 00:45',
      tag: 'SCENE 03 · 需求与铁律',
      title: `规范基线：${prdTitle}`,
      caption: `每条 PRD 条款自带不可篡改溯源暗线（微信原话/变更 Why），并在知识图谱中通过 /grill-me 固化为下游开发不可逾越的红线约束。`,
      nodes: ['规范 PRD', '溯源暗线', '知识图谱', '铁律锁定'],
      accent: '#60b8ff',
    },
    {
      idx: 3,
      time: '00:45 — 01:00',
      tag: 'SCENE 04 · 隔离闭环',
      title: 'Worktree 并发实现 + PGlite 帧级验收',
      caption: `开发阶段由多 Repo git worktree + scope.json 红线门禁隔离执行，验收阶段秒级拉起隔离 PGlite 捕获每一步真实 PG 表行 Diff，异常一键打回。`,
      nodes: ['Worktree', 'scope.json', 'PGlite NOTIFY', '帧级时间轴'],
      accent: '#1f6f4a',
    },
  ];
}

function renderStoryboardVisual(scene) {
  const boxes = (scene.nodes || []).slice(0, 4);
  const w = 520;
  const h = 152;
  const boxW = Math.min(110, Math.floor((w - 40 - (boxes.length - 1) * 18) / Math.max(1, boxes.length)));
  const totalW = boxes.length * boxW + Math.max(0, boxes.length - 1) * 18;
  const startX = (w - totalW) / 2;
  const nodesSvg = boxes.map((label, i) => {
    const x = startX + i * (boxW + 18);
    const y = 46;
    const nextX = x + boxW + 18;
    return `
      ${i < boxes.length - 1 ? `
        <line x1="${x + boxW}" y1="${y + 28}" x2="${nextX}" y2="${y + 28}" stroke="${scene.accent}" stroke-width="2" stroke-dasharray="4 3"/>
        <circle cx="${x + boxW + 9}" cy="${y + 28}" r="3" fill="${scene.accent}"/>
      ` : ''}
      <rect x="${x}" y="${y}" width="${boxW}" height="56" fill="#1b191c" stroke="${scene.accent}" stroke-width="1.6"/>
      <rect x="${x}" y="${y}" width="${boxW}" height="4" fill="${scene.accent}"/>
      <text x="${x + boxW / 2}" y="${y + 33}" text-anchor="middle" fill="#fbfbf9" font-family="IBM Plex Mono, monospace" font-size="10.5" font-weight="600">${esc(String(label).slice(0, 12))}</text>
    `;
  }).join('');

  return `
    <svg viewBox="0 0 ${w} ${h}" style="width:100%;height:152px;display:block;background:#0d0c0e;border:1px solid #2d2a2c">
      <text x="14" y="22" fill="${scene.accent}" font-family="IBM Plex Mono, monospace" font-size="10" font-weight="700" letter-spacing="1">${esc(scene.tag)}</text>
      <text x="${w - 14}" y="22" text-anchor="end" fill="#8c8984" font-family="IBM Plex Mono, monospace" font-size="10">${esc(scene.time)}</text>
      ${nodesSvg}
      <text x="14" y="${h - 14}" fill="#9a9792" font-family="IBM Plex Mono, monospace" font-size="9.5">GITDIAGRAM · 60S ARCHITECTURE EXPLAINER</text>
    </svg>`;
}

function renderSourceCodeBlock(fileObj) {
  if (!fileObj) return '';
  if (fileObj.loading) {
    return `<div style="padding:14px;background:#141213;color:#c2f63a;font:500 11.5px/1.4 var(--rh-f-mono, monospace)">正在读取真实源码 ${esc(fileObj.path)} ...</div>`;
  }
  if (fileObj.error) {
    return `<div style="padding:12px;background:#f8e1dc;border:1px solid #d6402b;color:#8a2315;font:500 12px/1.4 var(--rh-f-mono, monospace)">读取失败：${esc(fileObj.error)}</div>`;
  }
  const lines = String(fileObj.content || '').split('\n');
  const hlStart = fileObj.startLine || 0;
  const hlEnd = fileObj.endLine || hlStart;
  return `
    <div class="en-ov-code">
      ${lines.slice(0, 260).map((ln, idx) => {
        const num = idx + 1;
        const isHl = hlStart > 0 && num >= hlStart && num <= hlEnd;
        return `<div class="en-ov-code-line ${isHl ? 'hl' : ''}"><span class="en-ov-code-ln">${num}</span><span>${esc(ln)}</span></div>`;
      }).join('')}
    </div>`;
}

function renderNodeDrawer(state, repo, arch) {
  if (!state.ovDrawerNodeId || !arch) return '';
  const node = (arch.nodes || []).find((n) => n.id === state.ovDrawerNodeId);
  if (!node) return '';
  const files = node.files || [];
  const inspected = state.ovInspectedFile;

  return `
    <aside class="en-ov-drawer" data-ov-drawer>
      <div class="en-ov-drawer-hd">
        <div style="min-width:0">
          <div style="font:600 10px/1.1 var(--rh-f-mono, monospace);color:#ff7a1a;letter-spacing:.1em">ARCHIFY MODULE INSPECTOR · ${esc(String(node.layer || 'core').toUpperCase())}</div>
          <div style="font:800 15px/1.25 var(--rh-f-display, sans-serif);margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(node.label)}</div>
        </div>
        <button type="button" id="btn-ov-close-drawer" style="padding:4px 9px;border:1px solid #555;background:#262326;color:#fbfbf9;font:600 12px/1 var(--rh-f-mono, monospace);cursor:pointer">✕</button>
      </div>
      <div class="en-ov-drawer-body">
        <div style="padding:12px;background:#f0eeea;border:1px solid #c9c6c0">
          <div style="font:600 10px/1 var(--rh-f-mono, monospace);color:#6b6865;letter-spacing:.08em">MODULE ROLE</div>
          <div style="margin-top:5px;font-weight:700;font-size:13.5px;color:#141213">${esc(node.role || node.summary || '核心职责模块')}</div>
          <div style="margin-top:6px;font:500 11px/1.4 var(--rh-f-mono, monospace);color:#6b6865">
            目录：${esc(node.key || '-')} · ${files.length || node.fileCount || 0} 个文件 · Repo: ${esc(repo?.name || '-')}
          </div>
          ${(node.responsibilities || []).length ? `
            <div style="display:flex;gap:5px;flex-wrap:wrap;margin-top:8px">
              ${node.responsibilities.map((r) => `<span style="padding:2px 7px;background:#fbfbf9;border:1px solid #141213;font:500 10.5px/1.3 var(--rh-f-mono, monospace);color:#141213">${esc(r)}</span>`).join('')}
            </div>` : ''}
        </div>

        <div>
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:7px">
            <span style="font:700 11px/1 var(--rh-f-mono, monospace);color:#3a3837;letter-spacing:.06em">REAL FILES (${files.length})</span>
            <span style="font:500 10.5px/1 var(--rh-f-mono, monospace);color:#6b6865">点击只读预览源码</span>
          </div>
          <div style="display:flex;flex-direction:column;gap:5px">
            ${files.length ? files.map((f) => {
              const isOn = inspected && inspected.path === f && inspected.repoId === repo?.id;
              return `
                <button type="button" class="en-ov-file-btn" data-ov-open-file="${esc(f)}" data-on="${isOn ? 1 : 0}">
                  <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(f)}</span>
                  <span style="flex:none;opacity:.75">${isOn ? '已展开' : '预览 →'}</span>
                </button>`;
            }).join('') : `<div style="font-size:12px;color:#6b6865;padding:8px 0">该逻辑节点暂无关联源码文件。</div>`}
          </div>
        </div>

        ${inspected && inspected.repoId === repo?.id ? `
          <div>
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
              <span style="font:700 11px/1 var(--rh-f-mono, monospace);color:#141213">SOURCE · ${esc(inspected.path)}</span>
              <span style="font:500 10px/1 var(--rh-f-mono, monospace);color:#1f6f4a">READ-ONLY</span>
            </div>
            ${renderSourceCodeBlock(inspected)}
          </div>` : ''}
      </div>
    </aside>`;
}

function renderVideoStrip(state, proj, repo, arch) {
  const open = !!state.ovVideoOpen;
  const mediaUrl = proj?.media?.explainerUrl || proj?.media?.videoUrl || proj?.media?.mp4Url || '';
  const scenes = buildStoryboardScenes(proj, repo, arch);
  const sceneIdx = Math.max(0, Math.min(scenes.length - 1, Number(state.ovVideoScene || 0)));
  const current = scenes[sceneIdx];
  const progress = Math.max(0, Math.min(100, Number(state.ovVideoProgress ?? (sceneIdx * 25 + 6))));
  const playing = !!state.ovVideoPlaying;
  const secs = Math.round((progress / 100) * 60);
  const timeFmt = `00:${String(secs).padStart(2, '0')} / 01:00`;

  return `
    <div class="en-ov-video-strip">
      <button type="button" class="en-ov-video-bar" id="btn-ov-toggle-video">
        <div style="display:flex;align-items:center;gap:10px;min-width:0">
          <span style="display:inline-grid;place-items:center;width:22px;height:22px;background:#ff7a1a;color:#141213;font-size:11px;font-weight:800;flex:none">▶</span>
          <strong style="font:700 12.5px/1.2 var(--rh-f-display, sans-serif);color:#fbfbf9;letter-spacing:.02em">GitDiagram · 1 分钟项目解说视频</strong>
          <span style="font:500 11px/1 var(--rh-f-mono, monospace);color:#9a9792">${mediaUrl ? 'REAL MP4 · .engr/media/' : '4-SCENE ARCHITECTURAL STORYBOARD · 01:00'}</span>
        </div>
        <span style="font:600 11px/1 var(--rh-f-mono, monospace);color:#c2f63a;flex:none">${open ? '▼ 收起播放器' : '▲ 展开 60s 解说'}</span>
      </button>

      ${open ? `
        <div class="en-ov-video-panel">
          <div>
            ${mediaUrl
              ? `<video controls src="${esc(mediaUrl)}" style="width:100%;max-height:190px;background:#000;border:1px solid #2d2a2c"></video>`
              : renderStoryboardVisual(current)}
            ${!mediaUrl ? `
              <div style="margin-top:8px;display:flex;align-items:center;gap:10px">
                <button type="button" id="btn-ov-video-play" style="padding:5px 12px;border:1px solid #ff7a1a;background:${playing ? '#ff7a1a' : '#211e22'};color:${playing ? '#141213' : '#fbfbf9'};font:700 11.5px/1 var(--rh-f-mono, monospace);cursor:pointer">
                  ${playing ? '⏸ 暂停' : '▶ 播放'}
                </button>
                <div style="flex:1;height:8px;background:#262326;position:relative;cursor:pointer;border:1px solid #3a3639" id="ov-video-scrubber" title="点击跳转时间轴">
                  <div style="height:100%;width:${progress}%;background:linear-gradient(90deg,#ff7a1a,#c2f63a);transition:width .25s linear"></div>
                </div>
                <span style="font:500 11px/1 var(--rh-f-mono, monospace);color:#cfccc7;flex:none">${timeFmt}</span>
              </div>` : ''}
          </div>

          <div style="display:flex;flex-direction:column;justify-content:space-between;gap:10px;background:#181619;border:1px solid #2d2a2c;padding:12px 14px">
            <div>
              <div style="font:600 10px/1 var(--rh-f-mono, monospace);color:${current.accent};letter-spacing:.08em">${esc(current.tag)} · ${esc(current.time)}</div>
              <div style="font:700 14px/1.3 var(--rh-f-display, sans-serif);color:#fbfbf9;margin-top:5px">${esc(current.title)}</div>
              <p style="margin:8px 0 0;font:400 12.5px/1.65 var(--rh-f-ui, sans-serif);color:#d7d4ce">${esc(current.caption)}</p>
            </div>
            <div style="display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px">
              ${scenes.map((sc) => `
                <button type="button" data-ov-scene="${sc.idx}" style="padding:5px 6px;border:1px solid ${sc.idx === sceneIdx ? sc.accent : '#332f33'};background:${sc.idx === sceneIdx ? '#262326' : '#141213'};color:${sc.idx === sceneIdx ? '#fbfbf9' : '#9a9792'};font:600 10px/1.2 var(--rh-f-mono, monospace);cursor:pointer;text-align:left">
                  0${sc.idx + 1} · ${sc.time.slice(0, 5)}
                </button>`).join('')}
            </div>
          </div>
        </div>` : ''}
    </div>`;
}

function renderWikiLineageStrip(state, proj, activePage) {
  if (!activePage) return '';
  const cacheKey = `${proj.id}:${activePage.id}`;
  const lineage = state.ovWikiLineageCache?.[cacheKey] || null;
  const forecast = state.ovWikiForecastCache?.[cacheKey] || null;
  const forecastLoading = state.ovWikiForecastLoadingKey === cacheKey;

  const sections = proj?.prd?.sections || [];
  const prdBlocks = lineage?.prdBlocks
    || (lineage?.prdBlock ? [lineage.prdBlock] : null)
    || (activePage.linkedPrdBlockIds || []).map((id) => sections.find((s) => s.id === id)).filter(Boolean);
  const devTasks = lineage?.devTasks || [];
  const designTickets = lineage?.designTickets || [];
  const ironRules = lineage?.ironRules || [];
  const sources = lineage?.sources || [];
  const codeCount = (activePage.citations || []).length || (activePage.linkedCodePaths || []).length || (lineage?.codeRefs || []).length;

  return `
    <div class="en-lineage-rail" style="margin-bottom:18px;border:1.5px solid #141213;background:#141213;color:#fbfbf9;padding:11px 13px;display:flex;flex-direction:column;gap:9px">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
        <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap">
          <span style="padding:2px 6px;background:#ff7a1a;color:#141213;font:700 9.5px/1.2 var(--rh-f-mono, monospace);letter-spacing:.06em">一条线全链路溯源</span>
          <span style="font:600 11px/1.2 var(--rh-f-mono, monospace);color:#cfccc7">代码 → 开发 → 设计 → PRD → 源需求</span>
        </div>
        <button type="button" id="btn-ov-wiki-forecast" data-wiki-forecast="${esc(activePage.id)}" style="padding:5px 11px;border:1px solid #c2f63a;background:${forecastLoading ? '#2a272a' : '#c2f63a'};color:${forecastLoading ? '#c2f63a' : '#141213'};font:800 11px/1.15 var(--rh-f-display, sans-serif);cursor:pointer">
          ${forecastLoading ? '⏳ AI 推演中...' : '✦ AI 预判后续需求'}
        </button>
      </div>

      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;font:600 10.5px/1.3 var(--rh-f-mono, monospace)">
        <span style="padding:3px 7px;background:#242126;border:1px solid #4a4649;color:#c2f63a">📎 代码锚点 (${codeCount})</span>
        <span style="color:#6b6865">▸</span>
        ${devTasks.length
          ? devTasks.slice(0, 3).map((t) => `<button type="button" data-ov-jump-dev="${esc(t.id)}" style="padding:3px 7px;border:1px solid #4a4649;background:#1f1d20;color:#fbfbf9;font:600 10.5px/1.2 var(--rh-f-mono, monospace);cursor:pointer">⚙ ${esc(t.id)}</button>`).join('')
          : `<span style="padding:3px 7px;background:#1d1b1e;color:#8c8984">⚙ 开发任务</span>`}
        <span style="color:#6b6865">▸</span>
        ${designTickets.length
          ? designTickets.slice(0, 2).map((d) => `<button type="button" data-ov-jump-design="${esc(d.id)}" data-ov-jump-node="${esc(d.linkedGraphNodeIds?.[0] || '')}" style="padding:3px 7px;border:1px solid #ff7a1a;background:#242126;color:#fbfbf9;font:600 10.5px/1.2 var(--rh-f-mono, monospace);cursor:pointer">🎫 ${esc(d.id)}${ironRules.length ? ` · 🔒${ironRules.length}` : ''}</button>`).join('')
          : `<span style="padding:3px 7px;background:#1d1b1e;color:#8c8984">🎫 设计${ironRules.length ? ` · 🔒${ironRules.length}` : ''}</span>`}
        <span style="color:#6b6865">▸</span>
        ${prdBlocks.length
          ? prdBlocks.slice(0, 3).map((b) => `<button type="button" data-ov-jump-prd="${esc(b.id)}" style="padding:3px 7px;border:1px solid #ff7a1a;background:#ff7a1a;color:#141213;font:700 10.5px/1.2 var(--rh-f-mono, monospace);cursor:pointer">§${esc(b.code || '1.1')} ${esc(truncateVisual(b.title || '', 12))}</button>`).join('')
          : `<span style="padding:3px 7px;background:#1d1b1e;color:#8c8984">§ 规范 PRD</span>`}
        <span style="color:#6b6865">▸</span>
        <button type="button" data-ov-jump-prd="${esc(prdBlocks[0]?.id || sections[0]?.id || '')}" style="padding:3px 7px;border:1px solid #1f6f4a;background:#1f6f4a;color:#fbfbf9;font:600 10.5px/1.2 var(--rh-f-mono, monospace);cursor:pointer">
          💬 源需求 ${sources.length || (proj.evidence || []).length} 条
        </button>
      </div>

      ${forecast?.predictions?.length ? `
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px;padding-top:4px;border-top:1px solid #2d2a2c">
          ${forecast.predictions.map((p) => `
            <div class="en-forecast-card" style="padding:8px 10px;background:#1c1a1d;border:1px solid #353136;border-left:3px solid #c2f63a;display:flex;flex-direction:column;gap:4px">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
                <strong style="font:700 12px/1.3 var(--rh-f-display, sans-serif);color:#fbfbf9">${esc(p.title || '')}</strong>
                <span style="padding:1px 5px;background:#ff7a1a;color:#141213;font:700 9.5px/1.2 var(--rh-f-mono, monospace);flex:none">${esc(p.horizon || '短期')} · ${esc(p.confidence || '高')}</span>
              </div>
              <div style="font:400 11.5px/1.48 var(--rh-f-ui, sans-serif);color:#d7d4ce">${esc(p.rationale || '')}</div>
              ${p.suggestedAction ? `<div style="font:600 10.5px/1.35 var(--rh-f-mono, monospace);color:#c2f63a">→ ${esc(p.suggestedAction)}</div>` : ''}
            </div>`).join('')}
        </div>` : ''}
    </div>`;
}

function renderWikiView(state, proj) {
  const pages = normalizeWikiPages(proj);
  const q = String(state.ovWikiSearch || '').trim().toLowerCase();
  const filtered = q
    ? pages.filter((p) => `${p.folder} ${p.title} ${p.file} ${p.content}`.toLowerCase().includes(q))
    : pages;
  const selectedWikiId = state.activeWikiId || state.ovWikiPageId || state.activeWikiSlug || '';
  const activePage = filtered.find((p) => p.id === selectedWikiId || p.slug === selectedWikiId)
    || pages.find((p) => p.id === selectedWikiId || p.slug === selectedWikiId)
    || filtered[0]
    || pages[0]
    || null;
  const sourceDrawer = state.ovWikiSource;
  const collapsedFolders = state.ovWikiCollapsedFolders || {};

  // Group filtered pages by folder while preserving declaration order
  const folderMap = new Map();
  for (const p of filtered) {
    const f = p.folder || '05 工程文档';
    if (!folderMap.has(f)) folderMap.set(f, []);
    folderMap.get(f).push(p);
  }
  const folderGroups = [...folderMap.entries()];

  return `
    <div class="en-ov-wiki en-dir-layout">
      <aside class="en-ov-wiki-nav en-dir-sidebar">
        <div style="padding:12px 14px;border-bottom:1.5px solid #141213;background:#f0eeea">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
            <span style="font:700 11px/1 var(--rh-f-mono, monospace);color:#141213;letter-spacing:.07em">OPENWIKI · 目录树</span>
            <span style="padding:2px 6px;background:#141213;color:#c2f63a;font:600 9.5px/1 var(--rh-f-mono, monospace)">${folderGroups.length} 组 · ${pages.length} 篇</span>
          </div>
          <input id="inp-ov-wiki-search" value="${esc(state.ovWikiSearch || '')}" placeholder="检索目录、文档或源码锚点..." style="margin-top:8px;width:100%;padding:6px 8px;border:1px solid #141213;background:#fbfbf9;color:#141213;font-size:12px">
        </div>

        <div style="flex:1;min-height:0;overflow-y:auto">
          ${folderGroups.length ? folderGroups.map(([folderName, docs]) => {
            const isCollapsed = !q && !!collapsedFolders[folderName];
            return `
              <div class="en-dir-group">
                <button type="button" class="en-ov-tree-folder" data-ov-wiki-folder="${esc(folderName)}">
                  <span style="display:flex;align-items:center;gap:6px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
                    <span style="color:#ff7a1a;font-size:10px">${isCollapsed ? '▸' : '▾'}</span>
                    <span>${esc(folderName)}</span>
                  </span>
                  <span style="font-size:10px;opacity:.65;flex:none">${docs.length}</span>
                </button>
                ${!isCollapsed ? docs.map((p) => {
                  const isOn = activePage && p.id === activePage.id;
                  const headings = (p.headings || []).slice(0, 8);
                  return `
                    <button type="button" class="en-ov-wiki-page-btn en-dir-item ${isOn ? 'is-active' : ''}" data-ov-wiki-page="${esc(p.id)}" data-on="${isOn ? 1 : 0}">
                      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
                        <strong style="font:700 12.5px/1.25 var(--rh-f-display, sans-serif);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(p.title)}</strong>
                        <span style="font:600 9.5px/1 var(--rh-f-mono, monospace);color:${isOn ? '#c2f63a' : '#ff7a1a'};flex:none">${(p.citations || []).length} 锚</span>
                      </div>
                      <span style="font:500 10px/1.2 var(--rh-f-mono, monospace);opacity:.68">${esc(p.file)}</span>
                    </button>
                    ${isOn && headings.length ? `
                      <div class="en-ov-tree-headings">
                        ${headings.map((h) => `
                          <button type="button" class="en-ov-tree-h-btn lvl-${h.level}" data-ov-wiki-jump-h="${esc(h.domId || h.id)}" title="${esc(h.text)}">
                            <span style="color:#ff7a1a;font-family:var(--rh-f-mono, monospace);font-size:10px;flex:none">${h.level === 2 ? '§' : '·'}</span>
                            <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(h.text)}</span>
                          </button>`).join('')}
                      </div>` : ''}
                  `;
                }).join('') : ''}
              </div>`;
          }).join('') : `<div style="padding:18px;font-size:12px;color:#6b6865">无匹配文档</div>`}
        </div>

        <div style="padding:12px 14px;border-top:1.5px solid #141213;background:#f0eeea">
          <button type="button" id="btn-ov-wiki-update" style="width:100%;padding:8px 10px;border:1.5px solid #141213;background:#141213;color:#c2f63a;font:700 11.5px/1.2 var(--rh-f-mono, monospace);cursor:pointer">
            ↻ openwiki --update 增量更新
          </button>
          <div style="margin-top:6px;font:500 10px/1.3 var(--rh-f-mono, monospace);color:#6b6865">
            .engr/openwiki/ · 基于 git log 与源码锚点同步
          </div>
        </div>
      </aside>

      <main class="en-ov-wiki-reader" id="en-ov-wiki-reader">
        ${activePage ? `
          <article class="en-ov-wiki-sheet">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:14px;flex-wrap:wrap">
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                <span style="padding:3px 8px;background:#ff7a1a;color:#141213;font:700 10px/1.1 var(--rh-f-mono, monospace)">${esc(activePage.folder)}</span>
                <span style="padding:3px 8px;background:#141213;color:#fbfbf9;font:600 10.5px/1 var(--rh-f-mono, monospace)">OPENWIKI · ${esc(activePage.file)}</span>
              </div>
              <span style="font:500 11px/1 var(--rh-f-mono, monospace);color:#6b6865">
                已绑定源码锚点：${(activePage.citations || []).length} 处 · 更新：${esc(String(activePage.updatedAt || '').slice(0, 16).replace('T', ' ') || 'just now')}
              </span>
            </div>
            ${renderWikiLineageStrip(state, proj, activePage)}
            <div class="en-ov-wiki-prose">
              ${renderMarkdownToHtml(activePage.content)}
            </div>
            ${(activePage.citations || []).length ? `
              <div style="margin-top:26px;padding-top:16px;border-top:1px dashed #c9c6c0">
                <div style="font:700 10.5px/1 var(--rh-f-mono, monospace);color:#6b6865;letter-spacing:.08em;margin-bottom:8px">GROUNDED SOURCE CITATIONS（点击直接定位源码行）</div>
                <div style="display:flex;flex-wrap:wrap;gap:6px">
                  ${activePage.citations.map((c) => {
                    const raw = typeof c === 'string' ? c : c.raw;
                    const label = typeof c === 'string' ? c.replace(/^repo:\/\//, '') : `${c.repoRef}/${c.path}${c.startLine ? `#L${c.startLine}` : ''}`;
                    return `<button type="button" class="en-ov-cite" data-wiki-anchor="${esc(raw)}">↗ ${esc(label)}</button>`;
                  }).join('')}
                </div>
              </div>` : ''}
          </article>
        ` : `
          <div style="max-width:560px;margin:48px auto;padding:28px;background:#fbfbf9;border:1.5px solid #141213;text-align:center">
            <strong style="font-size:15px">尚未生成 OpenWiki 工程记忆页</strong>
            <p style="color:#6b6865;font-size:13px;margin:8px 0 16px">点击左下角「openwiki --update 增量更新」立即扫描所有绑定仓库生成带源码锚点的 Markdown 文档。</p>
          </div>
        `}
      </main>

      ${sourceDrawer ? `
        <aside class="en-ov-drawer">
          <div class="en-ov-drawer-hd">
            <div style="min-width:0">
              <div style="font:600 10px/1 var(--rh-f-mono, monospace);color:#c2f63a;letter-spacing:.08em">GROUNDED SOURCE ANCHOR</div>
              <div style="font:700 13px/1.3 var(--rh-f-mono, monospace);margin-top:3px;word-break:break-all">${esc(sourceDrawer.repoName)}/${esc(sourceDrawer.path)}${sourceDrawer.startLine ? `#L${sourceDrawer.startLine}${sourceDrawer.endLine && sourceDrawer.endLine !== sourceDrawer.startLine ? `-L${sourceDrawer.endLine}` : ''}` : ''}</div>
            </div>
            <button type="button" id="btn-ov-close-wiki-src" style="padding:4px 9px;border:1px solid #555;background:#262326;color:#fbfbf9;font:600 12px/1 var(--rh-f-mono, monospace);cursor:pointer">✕</button>
          </div>
          <div class="en-ov-drawer-body">
            ${renderSourceCodeBlock(sourceDrawer)}
          </div>
        </aside>` : ''}
    </div>`;
}

export function renderOverall(state) {
  ensureOverallStyles();
  const proj = state.project;
  if (!proj) {
    return `<div style="padding:40px;color:#6b6865;font-family:var(--rh-f-mono, monospace)">请先选择或创建一个工程档案。</div>`;
  }

  const mode = state.overallMode || state.overallTab || 'archify';
  const repos = proj.repos || [];
  const activeRepo = repos.find((r) => r.id === state.activeRepoId) || repos[0] || null;
  const arch = getArchifyForRepo(proj, activeRepo);
  const activeFlowId = state.activeFlowId || arch?.flows?.[0]?.id || '';

  return `
    <div class="en-ov-root">
      <div class="en-ov-topbar">
        <div class="en-ov-repos">
          ${repos.map((r) => {
            const on = activeRepo && r.id === activeRepo.id;
            return `
              <button type="button" class="en-ov-repo-pill" data-ov-repo="${esc(r.id)}" data-on="${on ? 1 : 0}">
                <span class="dot"></span>
                <span>${esc(r.name)}</span>
                <span style="opacity:.68;font-size:10.5px">${esc(r.branch || 'main')}@${esc((r.headSha || 'HEAD').slice(0, 7))}</span>
              </button>`;
          }).join('')}
          <button type="button" class="en-ov-add-btn" id="btn-ov-add-repo">+ 挂载 Repo</button>
        </div>

        <div class="en-ov-actions">
          <div class="en-ov-toggle" role="tablist" aria-label="视图模式切换">
            <button type="button" class="en-ov-toggle-btn" data-ov-mode="archify" data-on="${mode === 'archify' ? 1 : 0}">
              <span>◈</span><span>架构图</span>
            </button>
            <button type="button" class="en-ov-toggle-btn" data-ov-mode="wiki" data-on="${mode === 'wiki' ? 1 : 0}">
              <span>¶</span><span>LLM Wiki</span>
            </button>
          </div>
          <button type="button" class="en-ov-refresh-btn" id="btn-ov-refresh" title="${mode === 'wiki' ? '增量更新 OpenWiki' : '重新扫描 Archify 拓扑'}">↻ 刷新</button>
        </div>
      </div>

      ${state.ovShowAddRepo ? `
        <div style="flex:none;padding:10px 16px;background:#ffeadb;border-bottom:1.5px solid #141213;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <span style="font:700 11px/1 var(--rh-f-mono, monospace);color:#141213">MOUNT REPO:</span>
          <input id="inp-ov-repo-path" placeholder="本机 Git 仓库绝对路径（如 /Users/.../my-service）" style="flex:1;min-width:240px;padding:6px 10px;border:1.5px solid #141213;background:#fbfbf9;color:#141213;font-size:12.5px">
          <input id="inp-ov-repo-role" placeholder="职责标签（如 后台服务 / H5前端）" style="width:180px;padding:6px 10px;border:1.5px solid #141213;background:#fbfbf9;color:#141213;font-size:12.5px">
          <button type="button" id="btn-ov-confirm-repo" style="padding:6px 12px;border:1.5px solid #141213;background:#141213;color:#fbfbf9;font:600 12px/1 var(--rh-f-ui, sans-serif);cursor:pointer">确认挂载</button>
          <button type="button" id="btn-ov-cancel-repo" style="padding:6px 10px;border:1.5px solid #141213;background:#fbfbf9;color:#141213;font:600 12px/1 var(--rh-f-ui, sans-serif);cursor:pointer">取消</button>
        </div>` : ''}

      ${mode === 'wiki' ? renderWikiView(state, proj) : `
        <div class="en-ov-stage">
          <div class="en-ov-hud">
            <div style="min-width:0">
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                <span style="padding:2px 7px;background:#ff7a1a;color:#141213;font:700 10px/1.2 var(--rh-f-mono, monospace);letter-spacing:.08em">ARCHIFY · FIRST SIGHT</span>
                <strong style="font:800 15px/1.2 var(--rh-f-display, sans-serif);color:#fbfbf9">${esc(arch?.headline || activeRepo?.name || '未绑定仓库')}</strong>
                <span style="font:500 11px/1 var(--rh-f-mono, monospace);color:#8c8984">${esc(arch?.commitSha ? `COMMIT ${arch.commitSha}` : '')}</span>
              </div>
              <div style="font:400 12px/1.4 var(--rh-f-ui, sans-serif);color:#a9a5a0;margin-top:3px">
                ${esc(arch?.summary || '点击任意架构模块节点，右侧滑出抽屉查看职责与真实源码')}
              </div>
            </div>
            <div class="en-ov-flow-chips">
              ${(arch?.flows || []).map((fl) => `
                <button type="button" class="en-ov-flow-chip" data-ov-flow="${esc(fl.id)}" data-on="${fl.id === activeFlowId ? 1 : 0}">
                  ▶ ${esc(fl.name)}
                </button>`).join('')}
            </div>
          </div>

          <div class="en-ov-canvas" id="ov-archify-canvas">
            ${buildArchifySvg(arch, { selectedNodeId: state.ovDrawerNodeId || '', activeFlowId })}
          </div>

          <div style="flex:none;padding:6px 18px;border-top:1px solid #262326;background:#141213;display:flex;align-items:center;gap:14px;font:500 10.5px/1 var(--rh-f-mono, monospace);color:#8c8984;flex-wrap:wrap">
            <span>STACK: ${esc((arch?.stack || []).join(' · ') || 'AUTO-DETECT')}</span>
            <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:460px">PATH: ${esc(activeRepo?.path || '-')}</span>
            <span style="margin-left:auto;color:#c2f63a">● 点击节点 inspect 真实源码 · Merge 自动刷新</span>
          </div>

          ${renderNodeDrawer(state, activeRepo, arch)}
        </div>
        ${renderVideoStrip(state, proj, activeRepo, arch)}
      `}
    </div>`;
}

export function bindOverall(root, ctx) {
  const {
    state, api, render, showToast, refreshProject, switchFace,
    jumpToPrdBlock, jumpToDesignTicket, jumpToDevTask,
  } = ctx;
  const proj = state.project;
  if (!proj) return;

  // Manage storyboard playback timer safely
  stopVideoTimer();
  const mode = state.overallMode || state.overallTab || 'archify';
  if (mode === 'archify' && state.ovVideoOpen && state.ovVideoPlaying) {
    videoTimer = setInterval(() => {
      if (!document.body.contains(root) || !state.ovVideoPlaying || !state.ovVideoOpen) {
        stopVideoTimer();
        return;
      }
      const next = (Number(state.ovVideoProgress || 0) + 2);
      if (next >= 100) {
        state.ovVideoProgress = 0;
        state.ovVideoScene = 0;
        state.ovVideoPlaying = false;
        stopVideoTimer();
      } else {
        state.ovVideoProgress = next;
        state.ovVideoScene = Math.min(3, Math.floor(next / 25));
      }
      render();
    }, 300);
  }

  const repos = proj.repos || [];
  const activeRepo = repos.find((r) => r.id === state.activeRepoId) || repos[0] || null;
  const arch = getArchifyForRepo(proj, activeRepo);

  // Mode toggle: [架构图 | LLM Wiki]
  root.querySelectorAll('[data-ov-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const m = btn.getAttribute('data-ov-mode') || 'archify';
      state.overallMode = m;
      state.overallTab = m;
      state.ovDrawerNodeId = '';
      state.ovWikiSource = null;
      stopVideoTimer();
      state.ovVideoPlaying = false;
      render();
    });
  });

  // Repo switcher
  root.querySelectorAll('[data-ov-repo]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeRepoId = btn.getAttribute('data-ov-repo') || '';
      state.activeFlowId = '';
      state.ovDrawerNodeId = '';
      state.ovInspectedFile = null;
      render();
    });
  });

  // Mount Repo inline bar
  root.querySelector('#btn-ov-add-repo')?.addEventListener('click', () => {
    state.ovShowAddRepo = !state.ovShowAddRepo;
    render();
  });
  root.querySelector('#btn-ov-cancel-repo')?.addEventListener('click', () => {
    state.ovShowAddRepo = false;
    render();
  });
  root.querySelector('#btn-ov-confirm-repo')?.addEventListener('click', async () => {
    const repoPath = root.querySelector('#inp-ov-repo-path')?.value?.trim();
    const role = root.querySelector('#inp-ov-repo-role')?.value?.trim() || '业务仓库';
    if (!repoPath) {
      showToast('请输入本机 Git 仓库绝对路径', true);
      return;
    }
    try {
      const res = await api(`/api/projects/${encodeURIComponent(proj.id)}/repos`, {
        method: 'POST',
        body: JSON.stringify({ path: repoPath, role }),
      });
      state.ovShowAddRepo = false;
      if (res?.project) {
        state.project = res.project;
        if (res.repo?.id) state.activeRepoId = res.repo.id;
        render();
      } else {
        await refreshProject();
      }
      showToast('已挂载并扫描 Repo 拓扑');
    } catch {}
  });

  // Refresh button (Archify or Wiki)
  root.querySelector('#btn-ov-refresh')?.addEventListener('click', async () => {
    try {
      if ((state.overallMode || state.overallTab || 'archify') === 'wiki') {
        const res = await api(`/api/projects/${encodeURIComponent(proj.id)}/wiki/update`, {
          method: 'POST',
          body: JSON.stringify({}),
        });
        if (res?.project) {
          state.project = res.project;
          render();
        } else {
          await refreshProject();
        }
        showToast('OpenWiki 已完成增量更新');
      } else if (activeRepo) {
        const res = await api(`/api/projects/${encodeURIComponent(proj.id)}/repos/${encodeURIComponent(activeRepo.id)}/archify`, {
          method: 'POST',
          body: JSON.stringify({ trigger: 'manual' }),
        });
        if (res?.project) {
          state.project = res.project;
          render();
        } else {
          await refreshProject();
        }
        showToast(`已刷新 ${activeRepo.name} Archify 架构图`);
      }
    } catch {}
  });

  // Flow chips
  root.querySelectorAll('[data-ov-flow]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeFlowId = btn.getAttribute('data-ov-flow') || '';
      render();
    });
  });

  // Archify SVG hover highlights (pure DOM class toggle, zero re-render) & click to open slide-over drawer
  const svg = root.querySelector('.en-ov-svg');
  if (svg && arch) {
    const nodeEls = [...svg.querySelectorAll('[data-ov-node]')];
    const edgeGroups = [...svg.querySelectorAll('[data-edge-from]')];

    const clearHover = () => {
      nodeEls.forEach((el) => el.classList.remove('is-dim', 'is-lit'));
      edgeGroups.forEach((g) => {
        const p = g.querySelector('.en-ov-edge');
        if (p) p.classList.remove('is-dim', 'is-lit');
      });
    };

    nodeEls.forEach((el) => {
      const nid = el.getAttribute('data-ov-node');
      el.addEventListener('mouseenter', () => {
        const connected = new Set([nid]);
        edgeGroups.forEach((g) => {
          const from = g.getAttribute('data-edge-from');
          const to = g.getAttribute('data-edge-to');
          const p = g.querySelector('.en-ov-edge');
          if (from === nid || to === nid) {
            connected.add(from);
            connected.add(to);
            if (p) p.classList.add('is-lit');
          } else if (p) {
            p.classList.add('is-dim');
          }
        });
        nodeEls.forEach((other) => {
          const oid = other.getAttribute('data-ov-node');
          if (connected.has(oid)) other.classList.add('is-lit');
          else other.classList.add('is-dim');
        });
      });
      el.addEventListener('mouseleave', clearHover);
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        state.ovDrawerNodeId = nid;
        const clickedNode = (arch.nodes || []).find((n) => n.id === nid);
        const firstFile = clickedNode?.files?.[0];
        if (firstFile && activeRepo) {
          loadFileIntoDrawer(firstFile, activeRepo.id);
        } else {
          state.ovInspectedFile = null;
          render();
        }
      });
    });

    // Clicking empty canvas closes slide-over drawer
    root.querySelector('#ov-archify-canvas')?.addEventListener('click', (e) => {
      if (state.ovDrawerNodeId && !e.target.closest('[data-ov-node]')) {
        state.ovDrawerNodeId = '';
        render();
      }
    });
  }

  async function loadFileIntoDrawer(filePath, repoId) {
    state.ovInspectedFile = { repoId, path: filePath, loading: true, content: '' };
    render();
    try {
      const res = await api(`/api/projects/${encodeURIComponent(proj.id)}/repos/${encodeURIComponent(repoId)}/file?path=${encodeURIComponent(filePath)}`);
      state.ovInspectedFile = {
        repoId,
        path: filePath,
        loading: false,
        content: res?.content ?? res?.text ?? res?.code ?? '',
      };
      render();
    } catch (err) {
      state.ovInspectedFile = { repoId, path: filePath, loading: false, error: err?.message || '无法读取文件' };
      render();
    }
  }

  root.querySelector('#btn-ov-close-drawer')?.addEventListener('click', () => {
    state.ovDrawerNodeId = '';
    render();
  });

  root.querySelectorAll('[data-ov-open-file]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const f = btn.getAttribute('data-ov-open-file');
      if (f && activeRepo) loadFileIntoDrawer(f, activeRepo.id);
    });
  });

  // Video strip controls
  root.querySelector('#btn-ov-toggle-video')?.addEventListener('click', () => {
    state.ovVideoOpen = !state.ovVideoOpen;
    if (!state.ovVideoOpen) {
      state.ovVideoPlaying = false;
      stopVideoTimer();
    }
    render();
  });
  root.querySelector('#btn-ov-video-play')?.addEventListener('click', () => {
    state.ovVideoPlaying = !state.ovVideoPlaying;
    render();
  });
  root.querySelectorAll('[data-ov-scene]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-ov-scene') || 0);
      state.ovVideoScene = idx;
      state.ovVideoProgress = idx * 25 + 4;
      render();
    });
  });
  root.querySelector('#ov-video-scrubber')?.addEventListener('click', (e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    state.ovVideoProgress = Math.round(ratio * 100);
    state.ovVideoScene = Math.min(3, Math.floor(ratio * 4));
    render();
  });

  // OpenWiki bindings (directory tree folders, doc switcher, heading outline jump, reverse full-line lineage & forecast)
  if (mode === 'wiki') {
    const pages = normalizeWikiPages(proj);
    const selId = state.activeWikiId || state.ovWikiPageId || state.activeWikiSlug || '';
    const activePage = pages.find((p) => p.id === selId || p.slug === selId) || pages[0] || null;
    if (activePage) {
      if (!state.ovWikiLineageCache) state.ovWikiLineageCache = {};
      if (!state.ovWikiLineageLoading) state.ovWikiLineageLoading = {};
      const lKey = `${proj.id}:${activePage.id}`;
      if (!state.ovWikiLineageCache[lKey] && !state.ovWikiLineageLoading[lKey]) {
        state.ovWikiLineageLoading[lKey] = true;
        fetch(`/api/projects/${encodeURIComponent(proj.id)}/lineage?wikiId=${encodeURIComponent(activePage.id)}`)
          .then((r) => r.json())
          .then((res) => {
            if (res && !res.error) {
              state.ovWikiLineageCache[lKey] = res.lineage || res;
              if (document.body.contains(root)) render();
            }
          })
          .catch(() => {})
          .finally(() => {
            delete state.ovWikiLineageLoading[lKey];
          });
      }
    }
  }

  root.querySelectorAll('[data-ov-jump-prd]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const bid = btn.getAttribute('data-ov-jump-prd') || '';
      if (!bid) return;
      if (typeof jumpToPrdBlock === 'function') jumpToPrdBlock(bid, { openTrace: true });
      else {
        state.activePrdBlockId = bid;
        state.highlightPrdBlockId = bid;
        state.activeTraceSectionId = bid;
        state.prdTracedSectionId = bid;
        state.reqRightTab = 'trace';
        switchFace('02');
      }
    });
  });
  root.querySelectorAll('[data-ov-jump-design]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tid = btn.getAttribute('data-ov-jump-design') || '';
      const nid = btn.getAttribute('data-ov-jump-node') || '';
      if (typeof jumpToDesignTicket === 'function') jumpToDesignTicket(tid, nid || undefined);
      else {
        if (tid) { state.selectedDesignTicketId = tid; state.activeDesignTicketId = tid; }
        if (nid) state.selectedGraphNodeId = nid;
        switchFace('03');
      }
    });
  });
  root.querySelectorAll('[data-ov-jump-dev]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cid = btn.getAttribute('data-ov-jump-dev') || '';
      if (typeof jumpToDevTask === 'function') jumpToDevTask(cid);
      else {
        if (cid) { state.selectedTaskId = cid; state.activeDevCardId = cid; }
        switchFace('04');
      }
    });
  });
  root.querySelector('#btn-ov-wiki-forecast')?.addEventListener('click', async (e) => {
    const wid = e.currentTarget.getAttribute('data-wiki-forecast') || '';
    if (!wid) return;
    const key = `${proj.id}:${wid}`;
    state.ovWikiForecastLoadingKey = key;
    render();
    try {
      const res = await api(`/api/projects/${encodeURIComponent(proj.id)}/lineage/forecast`, {
        method: 'POST',
        body: JSON.stringify({ wikiId: wid }),
      });
      if (!state.ovWikiForecastCache) state.ovWikiForecastCache = {};
      state.ovWikiForecastCache[key] = res;
      showToast(`✦ AI 已基于 LLM-Wiki 全链路溯源预判 ${(res?.predictions || []).length} 项后续需求`);
    } catch {
      // toast shown by api
    } finally {
      state.ovWikiForecastLoadingKey = '';
      render();
    }
  });

  root.querySelectorAll('[data-ov-wiki-folder]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const folder = btn.getAttribute('data-ov-wiki-folder') || '';
      if (!state.ovWikiCollapsedFolders) state.ovWikiCollapsedFolders = {};
      state.ovWikiCollapsedFolders[folder] = !state.ovWikiCollapsedFolders[folder];
      render();
    });
  });
  root.querySelectorAll('[data-ov-wiki-page]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const pid = btn.getAttribute('data-ov-wiki-page') || '';
      state.activeWikiId = pid;
      state.ovWikiPageId = pid;
      state.activeWikiSlug = pid;
      state.ovWikiSource = null;
      render();
    });
  });
  root.querySelectorAll('[data-ov-wiki-jump-h]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const hid = btn.getAttribute('data-ov-wiki-jump-h');
      const target = hid && root.querySelector(`[data-wiki-heading="${CSS.escape(hid)}"]`);
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    });
  });
  const searchInp = root.querySelector('#inp-ov-wiki-search');
  if (searchInp) {
    searchInp.addEventListener('input', () => {
      state.ovWikiSearch = searchInp.value;
      // Preserve caret focus cleanly on re-render
      const pos = searchInp.selectionStart;
      render();
      const nextInp = root.querySelector('#inp-ov-wiki-search');
      if (nextInp) {
        nextInp.focus();
        try { nextInp.setSelectionRange(pos, pos); } catch {}
      }
    });
  }
  root.querySelector('#btn-ov-wiki-update')?.addEventListener('click', async () => {
    try {
      const res = await api(`/api/projects/${encodeURIComponent(proj.id)}/wiki/update`, {
        method: 'POST',
        body: JSON.stringify({ incremental: true }),
      });
      if (res?.project) {
        state.project = res.project;
        render();
      } else {
        await refreshProject();
      }
      showToast('openwiki --update 增量更新完成');
    } catch {}
  });
  root.querySelector('#btn-ov-close-wiki-src')?.addEventListener('click', () => {
    state.ovWikiSource = null;
    render();
  });
  root.querySelectorAll('[data-wiki-anchor]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const raw = btn.getAttribute('data-wiki-anchor');
      const parsed = parseRepoAnchor(raw);
      if (!parsed) return;
      const targetRepo = resolveRepoFromRef(proj, parsed.repoRef);
      if (!targetRepo) {
        showToast(`未找到对应仓库：${parsed.repoRef}`, true);
        return;
      }
      state.ovWikiSource = {
        repoId: targetRepo.id,
        repoName: targetRepo.name,
        path: parsed.path,
        startLine: parsed.startLine,
        endLine: parsed.endLine,
        loading: true,
        content: '',
      };
      render();
      try {
        const res = await api(`/api/projects/${encodeURIComponent(proj.id)}/repos/${encodeURIComponent(targetRepo.id)}/file?path=${encodeURIComponent(parsed.path)}`);
        state.ovWikiSource = {
          ...state.ovWikiSource,
          loading: false,
          content: res?.content ?? res?.text ?? res?.code ?? '',
        };
        render();
      } catch (err) {
        state.ovWikiSource = {
          ...state.ovWikiSource,
          loading: false,
          error: err?.message || '读取源码失败',
        };
        render();
      }
    });
  });
}
