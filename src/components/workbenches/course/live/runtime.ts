// @ts-nocheck
/* eslint-disable */
// ReinLab CURR Live Workbench Runtime — ported 1:1 from approved demos/curriculum-v3/app.js
// Scoped strictly to rootEl (.curr-host), authenticated via LiveCurriculumAdapter, with full destroy() cleanup.

import {
  COGNITIVE_TIER_OPTIONS,
  EXPLANATION_STYLE_LABELS,
  MATH_CEILING_LABELS,
  type AnatomyProgressInfo,
  type GameProgressInfo,
  type LiveCurriculumAdapter,
} from "../../../../data/curriculum-live";
import type { ResumePoint } from "../../../dossier/adapter";
import { applySlideBackground, renderSlideElement } from "./slide-renderer";
import { parseSceneActionEntries } from "./scene-actions";
import { mountInteractiveBridge, prepareInteractiveHtml, type InteractiveBridgeHandle } from "./interactive-bridge";
import {
  bindConsultMaterials,
  bindGapReportRow,
  renderConsultMaterialsHtml,
  renderGapReportRowHtml,
} from "./intake-materials";
import {
  activePatchForNode,
  renderDualGateStepperHtml,
  renderMasteryGateIfNeeded,
} from "./mastery-panel";

export interface TutorWhiteboardNode {
  id: string;
  shape: 'rect' | 'ellipse' | 'diamond' | 'note' | 'text';
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
  color?: 'ink' | 'accent' | 'green' | 'blue' | 'red' | 'amber';
  dashed?: boolean;
}

export interface TutorWhiteboardEdge {
  from: string;
  to: string;
  label?: string;
  color?: 'ink' | 'accent' | 'green' | 'blue' | 'red' | 'amber';
  dashed?: boolean;
}

export interface TutorWhiteboardSpec {
  id: string;
  title: string;
  reason: string;
  caption?: string;
  nodes: TutorWhiteboardNode[];
  edges: TutorWhiteboardEdge[];
  drawioXml?: string;
  updatedAt: string;
}

export interface TutorAnatomyArtifact {
  id: string;
  title: string;
  metaphor: string;
  concept: string;
  controlsHint: string;
  html: string;
  model: string;
  createdAt: string;
}

export interface GameVerifyCheck {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
}

export interface TutorGameArtifact {
  id: string;
  title: string;
  tagline: string;
  mechanic: string;
  objective: string;
  focusConcept: string;
  html: string;
  verify: {
    passed: boolean;
    score: number;
    total: number;
    checks: GameVerifyCheck[];
    repaired?: boolean;
  };
  model: string;
  createdAt: string;
}

export interface CurriculumUiState {
  step: number;
  reach: Record<1 | 2 | 3 | 4, boolean>;
  subject: string;
  health: any;
  examOpen: boolean;
  theater: boolean;
}

export interface CurriculumRuntimeHandle {
  goStep: (step: number) => void;
  switchModel: (id: string) => void;
  askFromWhiteboard: (prompt: string, boardContext?: string) => void;
  buildAnatomy: (concept: string, contextText?: string, turnAt?: string, force?: boolean) => void;
  buildGame: (focusConcept?: string, force?: boolean) => void;
  destroy: () => void;
}

export interface CurriculumMountOptions {
  dossierId: string;
  dossierTitle?: string;
  adapter: LiveCurriculumAdapter;
  resume?: ResumePoint | null;
  onPosition?: (p: ResumePoint) => void;
  onOpenResearch: (researchDossierId?: string) => void;
  onUiState?: (state: CurriculumUiState) => void;
  onOpenWhiteboard?: (
    spec: TutorWhiteboardSpec | null,
    meta?: { streaming?: boolean },
  ) => void;
  onOpenAnatomy?: (
    state: {
      artifact: TutorAnatomyArtifact | null;
      loading: boolean;
      concept: string;
      contextText?: string;
      turnAt?: string;
      progress?: AnatomyProgressInfo | null;
    } | null,
  ) => void;
  onOpenGame?: (
    state: {
      artifact: TutorGameArtifact | null;
      loading: boolean;
      unitTitle: string;
      focusConcept?: string;
      progress?: GameProgressInfo | null;
    } | null,
  ) => void;
  onLoaded?: () => void;
  onError?: (msg: string) => void;
}

export function mountCurriculumRuntime(rootEl: HTMLElement, opts: CurriculumMountOptions): CurriculumRuntimeHandle {
  let destroyed = false;
  const cleanups: Array<() => void> = [];
  const onDoc = (type: string, fn: any, options?: any) => {
    document.addEventListener(type, fn, options);
    cleanups.push(() => document.removeEventListener(type, fn, options));
  };
  const onWin = (type: string, fn: any, options?: any) => {
    window.addEventListener(type, fn, options);
    cleanups.push(() => window.removeEventListener(type, fn, options));
  };
  onWin('reinlab:katex-ready', () => {
    if (destroyed || !S.project) return;
    if (S.step === 4) { renderV04Stage(); renderTutorBody(); if (S.examOpen) renderExam(); }
  });
  onDoc('click', (ev: Event) => {
    if (destroyed || !S.tutorHistoryOpen) return;
    const t = ev.target as HTMLElement | null;
    if (t?.closest?.('#curr-tutor-thbar')) return;
    S.tutorHistoryOpen = false;
    renderTutorThreadBar();
  });


// ── 全局状态 ──────────────────────────────────────────────────────────────────
const S = {
  health: null,
  projects: [],
  project: null,         // 当前 view(p)
  step: 0,               // 当前视图 0=00 1=01 2=02 3=03 4=04
  nodeId: null,          // 03/04 当前节点
  lessonIdx: null,       // 04 当前微课 no (string '01'..'12')
  lessonPage: 0,         // 04 当前幻灯片页
  examOpen: false,
  tutorCollapsed: false,
  tutorMode: 'qa',
  tutorPersona: null,    // 04：platonic | direct | drill（null → 读侧写 preferredStyle）
  tutorHistory: [],      // {role,text}[]
  tutorThreadId: null,   // 04：当前活跃伴学对话线程 id
  tutorHistoryOpen: false, // 04：伴学历史对话抽屉展开态
  tutorShowAll: false,   // 04：单线程超长时是否展开全部消息
  swarmPollTimer: null,
  healthTimer: null,
  genPollTimers: {},     // nodeId+lessonNo → timer
  bpChanged: new Set(),  // 01：本轮澄清被更新的契约字段
  bpDirty: false,        // 01：有未保存编辑
  sylView: 'matrix',     // 02：matrix | folders
  matType: 'all',        // 02：类型筛选
  libMode: 'spine',      // 02：书架陈列态 spine | cover | list
  redactOn: true,        // 01：脱密档案涂黑模式
  pvMode: 'modal',       // 02：统一居中弹窗预览
  pv: null,              // 02：{ pid, mid, kind:'book'|'video'|'github', loading, err, data, pick, mediaIdx, imgIdx }
  droppedOpen: false,    // 02：已剔除区展开
  theater: false,        // 04：剧场模式
  tutorPrevCollapsed: false,
  genQueue: null,        // 04：{ nodeId, items:[no], idx, stop }
  mapSkin: 'board',      // 03：线索墙
  mapPreview: false,     // 03：纯 UI「预览 U1 通关态」（仅内存派生，不写数据）
  mapPreviewPid: null,   // 03：预览归属项目（换项目自动复位）
  mapRendered: null,     // 03：已入场动画过的项目（避免重复闪入）
  slash: {},             // 04：/ 召唤的一次性指令 { mode, persona, whiteboard }
  clarifyEntry: null,    // 01：explore | direct
};

// 伴学 UI 模式 → server TUTOR_MODES
const TUTOR_MODE_API = { qa: 'read', breakdown: 'concept', practice: 'practice', hint: 'hint' };
const TUTOR_MODE_LABEL = { qa: '问答', breakdown: '精讲', practice: '练习', hint: '提示' };
const TUTOR_PERSONAS = [
  ['platonic', '柏拉图', '柏拉图式引导：言简意赅、反例点拨、抛回追问'],
  ['direct', '直给', '直给精讲：零铺垫，直接给结论、公式或代码'],
  ['drill', '压测', '快问压测：反手出微题，逐步逼出边界条件'],
];
const DIFF_OPTS = [
  ['L1', '概念直觉与工具入门', '零基础 · 防超纲，重直觉与可用工具'],
  ['L2', '规范实操与中等推导', '按教材规范作答，允许中等长度推导'],
  ['L3', '严格证明与独立研究', '严格定义与证明，贴近研究生与文献阅读'],
];
const lpOf = (p = S.project) => p?.learnerProfile || {};
const lpDiff = (p) => ['L1', 'L2', 'L3'].includes(lpOf(p).calibratedDifficulty) ? lpOf(p).calibratedDifficulty : 'L2';
const curPersona = () => TUTOR_PERSONAS.some(x => x[0] === S.tutorPersona) ? S.tutorPersona
  : (TUTOR_PERSONAS.some(x => x[0] === lpOf().preferredStyle) ? lpOf().preferredStyle : 'platonic');

function isTypingTarget(t) {
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
}

// ── API ───────────────────────────────────────────────────────────────────────
async function api(method, path, body) {
  if (destroyed) throw Object.assign(new Error("已离开当前课程"), { code: "DISPOSED" });
  const j = await opts.adapter.rawApi(method, path, body);
  if (destroyed) throw Object.assign(new Error("已离开当前课程"), { code: "DISPOSED" });
  return j;
}

// ── DOM 工具 ──────────────────────────────────────────────────────────────────
const $ = (sel, ctx) => {
  if (sel === "#app") return rootEl.querySelector(".curr-shell") || rootEl;
  return (ctx || rootEl).querySelector(sel);
};
const $$ = (sel, ctx) => [...(ctx || rootEl).querySelectorAll(sel)];
function el(tag, cls, html) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html != null) e.innerHTML = html;
  return e;
}
function esc(s) {
  return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// 安全渲染 OpenMAIC HTML（只保留布局属性，剥除脚本/事件）
function sanitizeHtml(html) {
  const d = document.createElement('div');
  d.innerHTML = String(html ?? '');
  d.querySelectorAll('script,style,link,iframe,form').forEach(n => n.remove());
  d.querySelectorAll('*').forEach(n => {
    for (const attr of [...n.attributes]) {
      if (/^on|^href$|^action$|^formaction$|^src$/.test(attr.name) &&
          !/^(style|class|id|data-|aria-|tabindex|role|colspan|rowspan)/.test(attr.name)) {
        n.removeAttribute(attr.name);
      }
    }
  });
  return d.innerHTML;
}

// 简易 Markdown → HTML（伴学与考试排版用）
function mdToHtml(md, rich = false) {
  const lines = String(md ?? '').split('\n');
  const out = [];
  let inList = false, inCode = false, codeBuf = [], inOl = false, quoteBuf = [];
  const flushQuote = () => { if (quoteBuf.length) { out.push(`<blockquote class="curr-tutor-quote curr-tq-md">${quoteBuf.map(q => `<p>${inline(q)}</p>`).join('')}</blockquote>`); quoteBuf = []; } };
  const inline = (t) => esc(t)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>');
  for (const raw of lines) {
    const l = raw.replace(/\s+$/, '');
    if (l.startsWith('```')) {
      if (inCode) { out.push(`<pre>${esc(codeBuf.join('\n'))}</pre>`); codeBuf = []; }
      inCode = !inCode;
      continue;
    }
    if (inCode) { codeBuf.push(raw); continue; }
    if (rich) {
      if (/^\s*>/.test(l)) { if (inList) { out.push(inOl ? '</ol>' : '</ul>'); inList = false; } quoteBuf.push(l.replace(/^\s*>\s?/, '')); continue; }
      flushQuote();
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { if (inList) { out.push(inOl ? '</ol>' : '</ul>'); inList = false; } out.push('<hr class="curr-tutor-hr">'); continue; }
      const ol = l.match(/^\s*(\d{1,2})[.)、]\s+(.*)$/);
      if (ol) {
        if (inList && !inOl) { out.push('</ul>'); inList = false; }
        if (!inList) { out.push('<ol>'); inList = true; inOl = true; }
        out.push(`<li>${inline(ol[2])}</li>`); continue;
      }
      if (/^\s*[-*•] /.test(l)) {
        if (inList && inOl) { out.push('</ol>'); inList = false; }
        if (!inList) { out.push('<ul>'); inList = true; inOl = false; }
        out.push(`<li>${inline(l.replace(/^\s*[-*•] /, ''))}</li>`); continue;
      }
      if (inList) { out.push(inOl ? '</ol>' : '</ul>'); inList = false; inOl = false; }
      if (/^#{1,6} /.test(l)) { out.push(`<h5 class="curr-tutor-h">${inline(l.replace(/^#+ /, ''))}</h5>`); continue; }
      if (!l.trim()) continue;
      out.push(`<p>${inline(l)}</p>`); continue;
    }
    if (/^[-*] /.test(l)) {
      if (!inList) { out.push('<ul>'); inList = true; }
      out.push(`<li>${inline(l.slice(2))}</li>`); continue;
    }
    if (inList) { out.push('</ul>'); inList = false; }
    if (/^#{1,3} /.test(l)) { out.push(`<p><strong>${inline(l.replace(/^#+ /, ''))}</strong></p>`); continue; }
    if (!l) { out.push('<p>&nbsp;</p>'); continue; }
    out.push(`<p>${inline(l)}</p>`);
  }
  flushQuote();
  if (inList) out.push(inOl ? '</ol>' : '</ul>');
  if (inCode) out.push(`<pre>${esc(codeBuf.join('\n'))}</pre>`);
  return out.join('');
}

// ── 学术级富文本：代码保护 → KaTeX 公式 → 表格 / 列表 / 引用 / 材料角标
const MD_CODE_LANG = { py: 'PYTHON', python: 'PYTHON', tex: 'TEX', latex: 'TEX', js: 'JAVASCRIPT', ts: 'TYPESCRIPT', sh: 'SHELL', bash: 'SHELL', zsh: 'SHELL', r: 'R', sql: 'SQL', md: 'MARKDOWN' };
function katexHtml(expr, display) {
  const src = String(expr || '').trim();
  if (!src) return '';
  const K = window.katex;
  if (K && typeof K.renderToString === 'function') {
    try { return K.renderToString(src, { displayMode: display, throwOnError: false, strict: 'ignore' }); } catch { /* 降级为等宽公式 */ }
  }
  return `<code class="curr-math-raw"${display ? ' data-display="1"' : ''}>${esc(src)}</code>`;
}
function mdCodeHtml(code, lang) {
  const l = String(lang || '').trim().toLowerCase();
  const label = MD_CODE_LANG[l] || (l ? l.toUpperCase().slice(0, 14) : 'CODE');
  return `<div class="curr-md-code"><div class="curr-md-code-bar"><span>${esc(label)}</span><button type="button" class="curr-md-copy" title="复制代码">复制</button></div><pre><code>${esc(String(code).replace(/\n$/, ''))}</code></pre></div>`;
}
function mdCells(line) {
  return String(line).trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|'));
}
const MD_TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

// opts.linkMaterials !== false → [M01] 变可点击淡橙角标；opts.inline → 行内片段（不包 <p>）
function renderRichMd(text, opts = {}) {
  const inlineMode = !!opts.inline;
  const store = { c: [], i: [], b: [], m: [] };
  const put = (k, html) => `\u0000${k}${store[k].push(html) - 1}\u0000`;
  let s = String(text ?? '').replace(/\r\n?/g, '\n').replace(/\u0000/g, '');
  // 1) 代码保护：围栏代码块 + 行内代码 + 转义美元
  s = s.replace(/(^|\n)[ \t]*(```|~~~)[ \t]*([\w+#.-]*)[^\n]*\n([\s\S]*?)(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g,
    (a, pre, f, lang, code) => `${pre}${put('c', mdCodeHtml(code, lang))}`);
  s = s.replace(/`([^`\n]+)`/g, (a, c) => put('i', `<code>${esc(c)}</code>`));
  s = s.replace(/\\\$/g, () => put('i', '$'));
  // 2) 公式：块级 $$…$$ / \[…\]（兼容双反斜杠），行内 \(…\) / $…$（避开货币与孤立美元，兼容含反斜杠的 $ \cmd $）
  const blockTag = inlineMode ? 'span' : 'div';
  s = s.replace(/\$\$([\s\S]+?)\$\$|\\\\\[([\s\S]+?)\\\\\]|\\\[([\s\S]+?)\\\]/g, (a, x, y, z) => {
    const ph = put('b', `<${blockTag} class="curr-math-block">${katexHtml(x ?? y ?? z, true)}</${blockTag}>`);
    return inlineMode ? ph : `\n${ph}\n`;
  });
  s = s.replace(/\\\\\(([\s\S]+?)\\\\\)|\\\(([\s\S]+?)\\\)/g, (a, x, y) => put('m', katexHtml(x ?? y, false)));
  s = s.replace(/(^|[^\w$¥￥])\$(?=\S)([^$\n]*?\S)\$(?![\w$])/g, (a, pre, x) => `${pre}${put('m', katexHtml(x, false))}`);
  s = s.replace(/(^|[^\w$¥￥])\$\s+([^$\n]*\\[^$\n]*?)\s+\$(?![\w$])/g, (a, pre, x) => `${pre}${put('m', katexHtml(x, false))}`);

  // 3) 行级 Markdown
  const inl = (t) => esc(t)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\w)/g, '$1<em>$2</em>');
  const out = [];
  let list = null, quote = [];
  const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };
  const flushQuote = () => { if (quote.length) { out.push(`<blockquote class="curr-tutor-quote curr-tq-md">${quote.map(q => `<p>${inl(q)}</p>`).join('')}</blockquote>`); quote = []; } };
  const lines = s.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].replace(/\s+$/, '');
    if (/^\s*\u0000[cb]\d+\u0000$/.test(l)) { flushQuote(); closeList(); out.push(l.trim()); continue; }
    if (l.includes('|') && i + 1 < lines.length && lines[i + 1].includes('|') && MD_TABLE_SEP.test(lines[i + 1])) {
      flushQuote(); closeList();
      const head = mdCells(l);
      const al = mdCells(lines[i + 1]).map(c => /^:-+:$/.test(c) ? 'center' : /-:$/.test(c) ? 'right' : '');
      const rows = [];
      for (i += 2; i < lines.length && lines[i].includes('|') && lines[i].trim(); i++) rows.push(mdCells(lines[i]));
      i--;
      const td = (tag, c, k) => `<${tag}${al[k] ? ` style="text-align:${al[k]}"` : ''}>${inl(c ?? '')}</${tag}>`;
      out.push(`<div class="curr-md-tablewrap"><table class="curr-md-table"><thead><tr>${head.map((c, k) => td('th', c, k)).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${head.map((_, k) => td('td', r[k], k)).join('')}</tr>`).join('')}</tbody></table></div>`);
      continue;
    }
    if (/^\s*>/.test(l)) { closeList(); quote.push(l.replace(/^\s*>\s?/, '')); continue; }
    flushQuote();
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { closeList(); out.push('<hr class="curr-tutor-hr">'); continue; }
    const ol = l.match(/^\s*(\d{1,2})[.)、]\s+(.*)$/);
    if (ol) {
      if (list !== 'ol') { closeList(); out.push('<ol>'); list = 'ol'; }
      out.push(`<li>${inl(ol[2])}</li>`); continue;
    }
    if (/^\s*[-*•] /.test(l)) {
      if (list !== 'ul') { closeList(); out.push('<ul>'); list = 'ul'; }
      out.push(`<li>${inl(l.replace(/^\s*[-*•] /, ''))}</li>`); continue;
    }
    closeList();
    if (/^#{1,6} /.test(l)) { out.push(`<h5 class="curr-tutor-h">${inl(l.replace(/^#+ /, ''))}</h5>`); continue; }
    if (!l.trim()) continue;
    out.push(`<p>${inl(l)}</p>`);
  }
  flushQuote(); closeList();
  let html = out.join('');
  if (inlineMode) html = html.replace(/<\/p><p>/g, '<br>').replace(/^<p>([\s\S]*)<\/p>$/, '$1');
  // 4) 材料角标（在还原代码/公式之前做，避免误伤代码与公式内部文字）
  if (opts.linkMaterials !== false) {
    html = linkMatRefs(html).replace(/[\[［【]\s*(<button class="curr-mref"[^>]*>[^<]*<\/button>)\s*[\]］】]/g, '$1');
  }
  html = html.replace(/\u0000([cibm])(\d+)\u0000/g, (a, k, n) => store[k][Number(n)] ?? '');
  return inlineMode ? `<span class="curr-rich">${html}</span>` : `<div class="curr-rich">${html}</div>`;
}

// 代码槽「复制」按钮（全局委托）
onDoc('click', (e) => {
  const b = e.target.closest?.('.curr-md-copy');
  if (!b) return;
  e.preventDefault(); e.stopPropagation();
  const code = b.closest('.curr-md-code')?.querySelector('pre')?.textContent || '';
  const done = () => { b.textContent = '已复制'; b.dataset.done = '1'; setTimeout(() => { b.textContent = '复制'; delete b.dataset.done; }, 1400); };
  const legacy = () => {
    const ta = el('textarea'); ta.value = code; ta.style.cssText = 'position:fixed;left:-9999px;top:0';
    rootEl.appendChild(ta); ta.select();
    try { document.execCommand('copy'); done(); } catch { toast('复制失败，请手动选择', 'error'); }
    ta.remove();
  };
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(code).then(done, legacy); else legacy();
}, true);

function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d)) return '—';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function fmtTime(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
function fmtCny(x) {
  if (typeof x !== 'number' || !isFinite(x)) return '0';
  return x < 0.01 && x > 0 ? x.toFixed(4) : x.toFixed(2);
}

// toast
function toast(msg, type = 'info') {
  let wrap = $('.curr-toast-wrap');
  if (!wrap) { wrap = el('div', 'curr-toast-wrap'); rootEl.appendChild(wrap); }
  while (wrap.children.length >= 3) wrap.firstChild.remove();
  const t = el('div', 'curr-toast', esc(msg));
  if (type === 'ok') t.setAttribute('data-t', 'ok');
  if (type === 'error') t.setAttribute('data-t', 'error');
  wrap.appendChild(t);
  const ttl = type === 'error' ? 5000 : 2800;
  setTimeout(() => { t.setAttribute('data-out', '1'); setTimeout(() => t.remove(), 220); }, ttl);
}

// ── 顶栏 ───────────────────────────────────────────────────────────────────────
async function refreshHealth() {
  try {
    S.health = await api('GET', '/api/health');
  } catch { S.health = null; }
  renderTopbar();
}

async function switchModel(id) {
  try {
    const r = await api('PUT', '/api/model', { id });
    S.health.models = r.models;
    toast(`模型已切换：${r.model}（${r.providerLabel}）`, 'ok');
    renderTopbar();
  } catch (e) { toast(`切换失败：${e.message}`, 'error'); }
}

function renderTopbar() {
  emitUiState();
  const top = $('#curr-top');
  if (!top) return;
  const h = S.health;
  const proj = S.project;
  const modelSel = $('#curr-modelsel');
  if (modelSel && h?.models) {
    const cur = h.models.find(m => m.selected) || h.modelId;
    const groups = {};
    for (const m of h.models) (groups[m.providerLabel] ||= []).push(m);
    let html = '';
    for (const [label, list] of Object.entries(groups)) {
      html += `<optgroup label="${esc(label)}">`;
      for (const m of list) html += `<option value="${esc(m.id)}" ${m.id === cur ? 'selected' : ''}>${esc(m.model)}</option>`;
      html += '</optgroup>';
    }
    modelSel.innerHTML = html;
  }
  // 三灯
  const lampModel = h ? (h.deepseekReady ? 'ok' : h.deepseekConfigured ? 'warn' : 'off') : 'idle';
  const lampSwarm = h ? (h.swarmReady ? 'ok' : 'off') : 'idle';
  const lampMaic = h ? (h.openmaicReady ? 'ok' : 'off') : 'idle';
  const lamps = $('#curr-lamps');
  if (lamps) {
    lamps.innerHTML = `
      <span class="curr-lamp" data-s="${lampModel}"><i></i>模型</span>
      <span class="curr-lamp" data-s="${lampSwarm}"><i></i>群研 :3001</span>
      <span class="curr-lamp" data-s="${lampMaic}"><i></i>OpenMAIC :3000</span>`;
  }
  // 预算
  const bud = $('#curr-budget');
  if (bud && h) {
    const spent = h.spentCny || 0, total = h.budgetCny || 1;
    const pct = Math.max(0, Math.min(100, (spent / total) * 100));
    const unknown = !h.usageKnown;
    bud.innerHTML = `
      <div class="curr-budrow"><span>费用</span><b class="${spent >= total ? 'curr-ov' : ''}">¥${fmtCny(spent)}${unknown ? '+' : ''} / ¥${fmtCny(total)}</b></div>
      <div class="curr-budbar"><i class="${pct > 75 ? (spent >= total ? 'curr-ov' : 'curr-hot') : ''}" style="width:${pct}%"></i></div>
      <div class="curr-budrow"><span>${unknown ? `含未上报 ${h.unknownCalls} 次调用，估 ¥${fmtCny(h.estUnknownCny ?? 0)}` : `${h.calls || 0} 次调用 · ${h.promptTokens || 0}/${h.completionTokens || 0} tok`}</span></div>`;
  }
  // 项目名
  const nameEl = $('#curr-projname');
  if (nameEl) {
    nameEl.style.display = proj ? '' : 'none';
    if (proj) {
      nameEl.querySelector('strong').textContent = proj.subject;
      nameEl.querySelector('span').textContent = proj.id;
    }
  }
}

// ── 门禁管线 01–04 ────────────────────────────────────────────────────────────
const PIPE_STEPS = [
  { no: '01', name: '澄清与契约', hint: '检索契约蓝图' },
  { no: '02', name: '群研与藏书', hint: '权威材料池' },
  { no: '03', name: '技能地图', hint: '单元拓扑' },
  { no: '04', name: '深度学习', hint: '微课与验收' },
];

function stepReach(p, step) {
  // 顶栏可自由点击已有项目
  if (!p) return step === 0 ? 1 : 0;
  if (step === 1) return 1;
  if (step === 2) return p.contractConfirmed ? 1 : 0;
  if (step === 3) return p.nodes && p.nodes.length ? 1 : 0;
  if (step === 4) return p.nodes && p.nodes.some(n => (n.lessons || []).length) ? 1 : 0;
  return 0;
}

function renderPipeline() {
  const pipe = $('#curr-pipe');
  if (!pipe) return;
  const p = S.project;
  const maxReach = p ? PIPE_STEPS.reduce((m, s, i) => stepReach(p, i + 1) ? i + 1 : m, 1) : 0;
  let html = '';
  PIPE_STEPS.forEach((st, i) => {
    const step = i + 1;
    const reach = stepReach(p, step);
    const canGo = reach || step <= maxReach; // 已达过的步骤可回看
    const isCur = S.step === step && !!p;
    const locked = !p || !canGo;
    html += `
      <button class="curr-pipe-btn" data-step="${step}" data-reach="${reach ? 1 : 0}" data-cur="${isCur ? 1 : 0}" ${locked ? 'disabled' : ''}
        title="${locked ? (p ? '此阶段尚未解锁' : '先选择或新建项目') : esc(st.name)}">
        <b>${st.no}</b><span>${st.name}</span><small>${st.hint}</small>
        <em>${reach ? (isCur ? '当前' : '已通') : '未达'}</em>
      </button>`;
    if (i < PIPE_STEPS.length - 1) {
      const nextReach = stepReach(p, step + 1);
      html += `<span class="curr-pipe-gate" data-open="${nextReach ? 1 : 0}">▸</span>`;
    }
  });
  pipe.innerHTML = html;
  $$('.curr-pipe-btn', pipe).forEach(b => b.addEventListener('click', () => {
    const step = Number(b.dataset.step);
    S.step = step;
    if (step === 4 && !S.nodeId && S.project?.nodes?.length) S.nodeId = S.project.nodes[0].id;
    renderAll();
  }));
}

// ── 00 欢迎页 ─────────────────────────────────────────────────────────────────
async function loadProjects() {
  try {
    const r = await api('GET', '/api/projects');
    S.projects = r.projects || [];
  } catch { S.projects = []; }
}

function renderV00() {
  const v = $('#curr-v00');
  if (!v) return;
  const projs = S.projects;
  const steps = ['—', '01 澄清', '02 群研', '03 技能图', '04 学习'];
  const archHtml = projs.length === 0
    ? '<p class="curr-wel-noproject">暂无档案——在左侧输入主题建档。</p>'
    : projs.map((p, idx) => {
        const dots = Array.from({ length: p.nodes || 0 }, (_, i) =>
          `<i class="${i < (p.mastered || 0) ? 'curr-on curr-mast' : 'curr-on'}"></i>`).join('');
        return `
          <button class="curr-architem curr-enter" data-pid="${esc(p.id)}" style="animation-delay:${idx * 40}ms">
            <span class="curr-arch-no">${String(idx + 1).padStart(2, '0')}</span>
            <span class="curr-arch-main">
              <strong>${esc(p.subject)}</strong>
              <small>${fmtDate(p.updatedAt)}${p.nodes ? ` · ${p.nodes} 节点` : ''}</small>
            </span>
            <span class="curr-arch-side">
              <span class="curr-arch-step" data-s="${p.step}">${steps[p.step] || `步骤 ${p.step}`}</span>
              <span class="curr-arch-prog">${dots || '<i></i>'}<em>${p.mastered || 0}/${p.nodes || 0} 掌握</em></span>
            </span>
          </button>`;
      }).join('');

  v.innerHTML = `
    <div class="curr-welcome">
      <div class="curr-wel-left">
        <span class="curr-wel-ghost">CURR</span>
        <div class="curr-wel-eyebrow"><i></i><span class="rh-micro">莱茵生命 · 课程台 V3</span></div>
        <div>
          <h1 class="curr-wel-h1">课程台 <em>CURR</em></h1>
          <p class="curr-wel-sub">输入任意想学的主题，从澄清目标到生成专属课程，全流程真实运行。</p>
        </div>
        <div class="curr-newform" id="curr-newform">
          <label>
            想学的科目或技能
            <input id="curr-subj-input" type="text" maxlength="120" placeholder="例：古苏美尔语、机器学习基础、乐理与和弦分析…" autocomplete="off">
          </label>
          <div class="curr-quickchips">
            ${['古苏美尔语','机器学习','爵士和声理论','量子力学入门'].map(t =>
              `<button class="curr-chip" data-t="${esc(t)}">${esc(t)}</button>`).join('')}
          </div>
          <button class="curr-submit" id="curr-newbtn">
            <i></i>建档并开始澄清 →
          </button>
        </div>
      </div>
      <div class="curr-wel-right">
        <h2>已有档案 <small>${projs.length} 个项目</small></h2>
        <div class="curr-arch">${archHtml}</div>
      </div>
    </div>`;

  // 快捷词
  $$('.curr-chip', v).forEach(c => {
    c.addEventListener('click', () => {
      $('#curr-subj-input').value = c.dataset.t;
    });
  });

  // 新建
  const newbtn = $('#curr-newbtn', v);
  const inp = $('#curr-subj-input', v);
  newbtn.addEventListener('click', () => createProject());
  inp.addEventListener('keydown', e => { if (e.key === 'Enter') createProject(); });

  // 打开已有
  $$('.curr-architem', v).forEach(b => {
    b.addEventListener('click', () => openProject(b.dataset.pid));
  });
}

async function createProject() {
  const inp = $('#curr-subj-input');
  const subject = inp ? inp.value.trim() : '';
  if (!subject) { toast('请输入想学的主题', 'error'); inp?.focus(); return; }
  const btn = $('#curr-newbtn');
  if (btn) btn.disabled = true;
  try {
    const r = await api('POST', '/api/projects', { subject });
    S.project = r.project;
    S.step = 1;
    resetProjectUi();
    await loadProjects();
    toast(`已建档：${subject}`, 'ok');
    renderAll();
  } catch (e) {
    toast(`建档失败：${e.message}`, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function resetProjectUi() {
  const nodes = S.project?.nodes || [];
  S.nodeId = (nodes.find(n => n.status === 'learning' && (n.lessons || []).length) || nodes.find(n => n.status === 'learning') || nodes[0])?.id || null;
  S.lessonIdx = null; S.lessonPage = 0;
  S.tutorHistory = []; S.tutorNode = null; S.tutorThreadId = null; S.tutorHistoryOpen = false; S.tutorShowAll = false;
  S.bpChanged = new Set(); S.bpDirty = false;
  S.examOpen = false; S.theater = false;
  if (S.genQueue) S.genQueue.stop = true;
  examState = { examId: null, answers: {}, result: null, busy: false };
  S.pv = null; S.matType = 'all'; S.droppedOpen = false;
  $('#curr-pv-modal')?.remove();
  closeProfile(); LPM.transcript = null; S.tutorPersona = null;
  if (S.project) resumeGenPolls(S.project);
}

async function openProject(pid) {
  try {
    const r = await api('GET', `/api/projects/${pid}`);
    S.project = r.project;
    S.step = r.project.step || 1;
    resetProjectUi();
    toast(`已打开：${r.project.subject}`, 'ok');
    renderAll();
  } catch (e) { toast(`加载失败：${e.message}`, 'error'); }
}

// ── 01 澄清视图 ──────────────────────────────────────────────────────────────
const MAT_TYPE_LABEL = { syllabus: 'Syllabus', textbook: '教材', video: '视频', github: 'GitHub', corpus: '语料', exam_archive: '公开试卷' };

const DIALS = {
  depth: { key: '深度标尺', label: '深度标尺', opts: ['通识欣赏', '读懂文献', '独立研究'] },
  path: { key: '路径倾向', label: '路径倾向', opts: ['理论主线', '双轨并重', '语料 / 代码实战'] },
};
const BP_FIELDS = ['goal', 'baseline', 'constraints', 'universities', 'materialTypes', 'queries'];

function dialValue(constraints, dial) {
  const m = String(constraints || '').match(new RegExp(`【${dial.key}】\\s*([^\\n；;]+)`));
  const v = m ? m[1].trim() : '';
  return dial.opts.includes(v) ? v : '';
}

function setDialInConstraints(constraints, dial, value) {
  const line = `【${dial.key}】${value}`;
  const re = new RegExp(`【${dial.key}】[^\\n]*`);
  const cur = String(constraints || '');
  if (re.test(cur)) return cur.replace(re, line);
  // 标签行放在最前，保留原有内容
  const lines = cur.split('\n');
  let i = 0;
  while (i < lines.length && /^【.+?】/.test(lines[i])) i++;
  lines.splice(i, 0, line);
  return lines.join('\n').replace(/\n+$/, '');
}

function contractSnapshot(c) {
  c = c || {};
  return {
    goal: c.goal || '', baseline: c.baseline || '', constraints: c.constraints || '',
    universities: JSON.stringify(c.universities || []), materialTypes: JSON.stringify(c.materialTypes || []),
    queries: JSON.stringify(c.queries || []),
  };
}

function charterNo(p) { return `RL-CURR · ${p.id}`; }

// 01 · 脱密档案：黑条涂黑（仅用于装饰批注，不遮挡任何真实可编辑字段）
function redact(text, i) {
  return `<span class="curr-redact" tabindex="0" data-tilt="${i % 3}" style="--i:${i}"><span>${esc(text)}</span></span>`;
}
function paperclipSvg(cls) {
  return `<svg class="${cls}" viewBox="0 0 22 64" aria-hidden="true"><defs><linearGradient id="${cls}-g" x1="0" x2="1"><stop offset="0" stop-color="#8d8f93"/><stop offset=".45" stop-color="#e4e5e7"/><stop offset=".6" stop-color="#b9bbbf"/><stop offset="1" stop-color="#7b7d81"/></linearGradient></defs>
    <path d="M15 20 V50 a5.5 5.5 0 0 1 -11 0 V12 a7.5 7.5 0 0 1 15 0 V48" fill="none" stroke="rgba(20,20,19,.28)" stroke-width="2.6" stroke-linecap="round" transform="translate(1.2 1.4)"/>
    <path d="M15 20 V50 a5.5 5.5 0 0 1 -11 0 V12 a7.5 7.5 0 0 1 15 0 V48" fill="none" stroke="url(#${cls}-g)" stroke-width="2.2" stroke-linecap="round"/></svg>`;
}
let SEAL_N = 0;
// 双环圆形印徽：外锯齿点环 + 环形小字 + 中央星芒 / 核验勾
function sealSvg(cls, ring, center = 'star') {
  const id = `curr-seal-p${++SEAL_N}`;
  const mid = center === 'check'
    ? `<path d="M37 51 l9 9 l17 -20" fill="none" stroke="currentColor" stroke-width="5" stroke-linecap="square"/><text x="50" y="74" text-anchor="middle" font-size="8" font-weight="800" letter-spacing="1" fill="currentColor">SWARM</text>`
    : `<path d="M50 27 l3.4 15.2 l12.8 -8.8 l-8.8 12.8 l15.2 3.4 l-15.2 3.4 l8.8 12.8 l-12.8 -8.8 l-3.4 15.2 l-3.4 -15.2 l-12.8 8.8 l8.8 -12.8 l-15.2 -3.4 l15.2 -3.4 l-8.8 -12.8 l12.8 8.8Z" fill="currentColor"/><circle cx="50" cy="50" r="5" fill="none" stroke="currentColor" stroke-width="1.6"/>`;
  return `<svg class="curr-seal ${cls}" viewBox="0 0 100 100" aria-hidden="true">
    <defs><path id="${id}" d="M50 50 m-36.5 0 a36.5 36.5 0 1 1 73 0 a36.5 36.5 0 1 1 -73 0"/></defs>
    <circle cx="50" cy="50" r="47" fill="none" stroke="currentColor" stroke-width="3.4" stroke-dasharray="1.6 2.1"/>
    <circle cx="50" cy="50" r="43.5" fill="none" stroke="currentColor" stroke-width="1.4"/>
    <circle cx="50" cy="50" r="29" fill="none" stroke="currentColor" stroke-width="1.4"/>
    <text font-size="9.4" font-weight="800" fill="currentColor"><textPath href="#${id}" textLength="212" lengthAdjust="spacing">${ring}</textPath></text>
    ${mid}</svg>`;
}
function dossierStampHtml(issued, at) {
  return issued
    ? `<span class="curr-stamp curr-stamp-issued curr-dos-stamp"><b>已签发脱密</b><small>CHARTER ISSUED</small><em>${fmtDate(at)}</em></span>`
    : `<span class="curr-stamp curr-dos-stamp curr-dos-stamp-draft"><b>待核准</b><small>DRAFT</small><em>PENDING REVIEW</em></span>`;
}
function dossierMemoHtml(p, c, issued) {
  const topic = esc(p.subject || '未命名学科');
  const univ = (c.universities || []).length;
  const types = (c.materialTypes || []).length;
  const qs = (c.queries || []).length;
  let k = 0;
  const r = t => redact(t, k++);
  const body = issued
    ? `经莱茵课程局复核，现批准就学科「${topic}」正式立项建档。本案授权派出 ${r('多角色群研编队')} 定向核验 ${r(`${univ} 所名校公开大纲`)} 与权威教材，严禁引入未核实或编造链接。全流程采用 ${r('OpenMAIC 12 节微课')} 与独立盲审验收机制，单节考核达 ${r('≥80% 掌握阈值')} 后方可逐级解锁后续单元。档案签署人：${r('REINLAB CURATOR #04')}。`
    : `草案「${topic}」仍在澄清核验中。确认深度标尺与路径倾向并签发后，系统将解除 ${r('群研检索封存')} 并派发调令；所有未核实来源将一律按 ${r('归档剔除')} 处理。`;
  return `
    <header class="curr-dos-memo-head">
      <div><b>MEMORANDUM // 最终立项放行批示</b><small>FINAL DISPATCH MEMORANDUM · ${issued ? 'RELEASED' : 'WITHHELD'}</small></div>
      <span class="curr-dos-memo-mark">${issued ? 'RELEASED' : 'WITHHELD'}</span>
    </header>
    <p class="curr-dos-memo-body">${body}</p>
    <footer class="curr-dos-memo-foot">
      <span class="curr-dos-encl">ENCL. ${univ} UNIV · ${types} MATERIAL TYPES · ${qs} QUERIES</span>
      <span class="curr-dos-sign" data-on="${issued ? 1 : 0}">
        <i>${issued ? 'R. Curator' : '&nbsp;'}</i>
        <small>AUTHORIZED SIGNATURE${issued ? ` · ${fmtDate(p.updatedAt)}` : ' · 待签署'}</small>
      </span>
    </footer>`;
}

function renderV01() {
  const v = $('#curr-v01');
  if (!v) return;
  const p = S.project;
  if (!p) return;
  const c = p.searchContract || {};
  const msgs = p.clarify?.messages || [];
  const ch = S.bpChanged;
  const upd = (f) => ch.has(f) ? ' data-upd="1"' : '';
  const dosRow = (f, code, name, abbr, body) => `
        <div class="curr-bpfield curr-dos-row" data-f="${f}"${upd(f)}>
          <label class="curr-dos-rowlab"${body.startsWith('<textarea') ? ` for="bp-${f}"` : ''}><b>${code}</b><span>${name}</span><small>${abbr}</small></label>
          <div class="curr-dos-rowbody">${body}</div>
        </div>`;
  const dosAnnot = (k, val, i) => `<div class="curr-dos-annot">// ${k}: ${redact(val, i)} <i></i></div>`;
  const issued = !!p.contractConfirmed;
  const dialHtml = (id, dial) => {
    const cur = dialValue(c.constraints, dial);
    return `
      <div class="curr-dial" data-dial="${id}">
        <span class="curr-dial-label">${dial.label}</span>
        <div class="curr-dial-track" role="radiogroup" aria-label="${dial.label}">
          ${dial.opts.map((o, i) => `<button class="curr-dial-opt" role="radio" data-v="${esc(o)}" aria-checked="${cur === o ? 'true' : 'false'}"><small>${String(i + 1).padStart(2, '0')}</small>${esc(o)}</button>`).join('')}
        </div>
      </div>`;
  };

  v.innerHTML = `
    <div class="curr-blueprint curr-charter curr-dossier" data-issued="${issued ? 1 : 0}" data-redact="${S.redactOn ? 1 : 0}">
      ${paperclipSvg('curr-dos-clip')}
      <span class="curr-dos-edge" aria-hidden="true">FORM RL-01B // ARCHIVE COPY</span>
      <span class="curr-dos-crease" aria-hidden="true"></span>
      <div class="curr-dos-brow">
        <span class="curr-dos-brow-l">ARCHIVAL DOSSIER // RHINE LAB CURRICULUM BUREAU // COPY 01 OF 01</span>
        <span class="curr-dos-brow-r">
          <b>FILE NO. RL-CURR-${esc(p.id)}</b>
          <em class="curr-dos-state" data-on="${issued ? 1 : 0}">${issued ? 'DECLASSIFIED' : 'DRAFT // PENDING'}</em>
          <span class="curr-dos-toggle" role="group" aria-label="涂黑开关">
            <button type="button" data-r="1" aria-pressed="${S.redactOn ? 'true' : 'false'}">涂黑模式</button><button type="button" data-r="0" aria-pressed="${S.redactOn ? 'false' : 'true'}">临时解密</button>
          </span>
        </span>
      </div>
      <div class="curr-charter-head">
        <div class="curr-charter-title">
          <small>DOSSIER · CURRICULUM CHARTER</small>
          <strong>课程立项契约单</strong>
          <span class="curr-charter-subj">${esc(p.subject)}</span>
        </div>
        <dl class="curr-charter-meta">
          <div><dt>编号</dt><dd>${esc(charterNo(p))}</dd></div>
          <div><dt>立项日期</dt><dd>${fmtDate(p.createdAt)}</dd></div>
          <div><dt>澄清轮次</dt><dd>${msgs.filter(m => m.role === 'user').length} 轮</dd></div>
        </dl>
        <div class="curr-charter-sealbox" id="curr-dos-seal" title="学科印章栏">${dossierStampHtml(issued, p.updatedAt)}</div>
      </div>
      <dl class="curr-dos-meta">
        <div><dt>APPROVING OFFICER</dt><dd>${redact('DIRECTOR · REINLAB', 0)}</dd></div>
        <div><dt>DISPATCH CHANNEL</dt><dd>SWARM-${redact('3001-LIVE', 1)}</dd></div>
        <div><dt>VERIFICATION RULE</dt><dd>0 FABRICATED · ${redact('STRICT-AUDIT', 2)}</dd></div>
        <div><dt>CLEARANCE LEVEL</dt><dd>SCHOLASTIC-IV · ${redact('≥80% PASS', 3)}</dd></div>
      </dl>
      <div class="curr-dials">
        ${dialHtml('depth', DIALS.depth)}
        ${dialHtml('path', DIALS.path)}
      </div>
      <div class="curr-bp-scroll" id="curr-bp-scroll">
        ${intakeRowHtml(p)}
        ${cognitiveRowHtml(p)}
        ${renderGapReportRowHtml(p, esc)}
        ${dosRow('goal', 'SEC-01', '学习目标', 'OBJ', `<textarea id="bp-goal" class="curr-dos-ruled" rows="3" spellcheck="false">${esc(c.goal || '')}</textarea>`)}
        ${dosAnnot('VERIFICATION ROUTING', 'SWARM-CORE', 4)}
        ${dosRow('baseline', 'SEC-02', '现有基础', 'BASE', `<textarea id="bp-baseline" class="curr-dos-ruled" rows="2" spellcheck="false">${esc(c.baseline || '')}</textarea>`)}
        ${dosRow('constraints', 'SEC-03', '约束与节奏', 'CONST', `<textarea id="bp-constraints" class="curr-dos-ruled" rows="3" spellcheck="false">${esc(c.constraints || '')}</textarea>`)}
        ${dosAnnot('TARGET VETTING', 'IVY-LEAGUE-PLUS', 5)}
        ${dosRow('universities', 'SEC-04', '名校对标', 'TGT', '<div class="curr-bp-tags curr-dos-targets" id="bp-unis"></div>')}
        ${dosRow('materialTypes', 'SEC-05', '材料类型', 'CLS', '<div class="curr-bp-tags curr-dos-strip" id="bp-types"></div>')}
        ${dosAnnot('INDEXING SCOPE', 'OPEN-SYLLABI', 6)}
        ${dosRow('queries', 'SEC-06', '检索式', 'TTY', '<div class="curr-bp-queries curr-dos-tape" id="bp-queries"></div><button type="button" class="curr-bp-addquery" id="bp-addquery">+ 追加检索指令</button>')}
        ${dosAnnot('DISPATCH CLEARANCE', 'MEMO-RL-01B', 7)}
        <section class="curr-dos-memo" id="curr-dos-memo">${dossierMemoHtml(p, c, issued)}</section>
      </div>
      <div class="curr-bp-actions">
        ${issued
          ? `<div class="curr-bp-issued">
               <span class="curr-bp-issued-txt"><i></i>契约已签发 · 群研已放行。修改后可重新保存，不影响已派出的群研。</span>
               <button class="curr-bp-save" id="bp-save">保存编辑</button>
               <button class="curr-cta curr-cta-go" id="bp-go02">进入 02 · 群研与藏书 →<i></i></button>
             </div>`
          : `<div class="curr-bp-actrow">
               <button class="curr-bp-save" id="bp-save">保存编辑</button>
               <span class="curr-bp-dirty" id="bp-dirty" hidden><i></i>有未保存编辑</span>
             </div>
             <button class="curr-bp-confirm curr-sign-btn" id="bp-confirm" ${p.clarify?.ready ? '' : 'disabled'} title="${p.clarify?.ready ? '签发立项' : '继续澄清，待模型判定目标/基础/约束都明确后可签发'}">
               <span class="curr-sign-seal">印</span><b>${p.gapDiagnosis && p.gapDiagnosis.useSwarmForGaps === false ? '确认立项 · 直接用原材建图' : p.gapDiagnosis?.completed ? '签发立项 · 派出 GAP 群研' : '签发立项 · 派出群研'}</b><small>${p.clarify?.ready ? 'SIGN &amp; DISPATCH' : '待澄清完备'}</small>
             </button>`}
      </div>
    </div>
    <div class="curr-chat-wrap">
      ${renderConsultMaterialsHtml(p, !!S.mbarOpen, esc)}
      <div class="curr-chat-scroll" id="curr-chat-scroll">
        ${msgs.length === 0 ? intakeEntryHtml() : ''}
        ${msgs.map((m, mi) => `
          <div class="curr-chat-msg ${m.role === 'user' ? 'curr-user' : 'curr-ai'}">
            <span class="curr-chat-who">${m.role === 'user' ? '我' : '顾问'}</span>
            <div class="curr-chat-body">
              ${mdToHtml(m.content)}
              <div class="curr-chat-time">${m.at ? `${fmtDate(m.at)} ${fmtTime(m.at)}` : ''}${m.usage ? ` · ${m.usage.prompt}/${m.usage.completion} tok` : ''}</div>
              ${m.role !== 'user' && mi === msgs.length - 1 && !issued && (m.options || []).length ? `<div class="curr-chat-opts">${m.options.map(o => `<button type="button" class="curr-chat-opt" data-opt="${esc(o)}">${esc(o)}</button>`).join('')}</div>` : ''}
            </div>
          </div>`).join('')}
        <div class="curr-chat-typing" id="curr-chat-typing" hidden><i></i><i></i><i></i></div>
      </div>
      <div class="curr-chat-input">
        <textarea id="curr-chat-ta" placeholder="${msgs.length === 0 && S.clarifyEntry === 'direct' ? '要学什么 · 现在什么程度 · 想学到什么程度（Enter 发送）' : '回答顾问的问题，或直接点上面的选项…（Enter 发送，Shift+Enter 换行）'}"></textarea>
        <div class="curr-chat-input-row">
          <span class="curr-chat-hint">学习顾问每轮只问一个问题 · 契约与画像随对话自动更新</span>
          <button class="curr-send" id="curr-chat-send">发送 →</button>
        </div>
      </div>
    </div>`;

  renderBpUnis(c.universities || []);
  renderBpTypes(c.materialTypes || []);
  renderBpQueries(c.queries || []);
  S.bpDirty = false;

  const ta = $('#curr-chat-ta');
  const send = $('#curr-chat-send');
  send.addEventListener('click', () => sendClarify());
  ta.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendClarify(); }
  });
  $$('.curr-intake-card', v).forEach(b => b.addEventListener('click', () => {
    const mode = b.dataset.entry;
    if (mode === 'materials') {
      S.mbarOpen = true;
      renderV01();
      $('#curr-mbar-pick', v)?.focus();
      return;
    }
    S.clarifyEntry = mode;
    if (mode === 'explore') {
      void sendClarify('我还不太确定具体想学什么，想请你帮我理一理。', 'explore');
    } else {
      renderV01();
      $('#curr-chat-ta')?.focus();
    }
  }));
  $$('.curr-chat-opt', v).forEach(b => b.addEventListener('click', () => {
    const opt = b.dataset.opt || '';
    if (S.project?.clarify?.ready && !S.project?.contractConfirmed && /^(?:就这样|确认并?签发|直接签发|签发立项)/.test(opt)) {
      $('#bp-confirm')?.click();
      return;
    }
    void sendClarify(opt);
  }));

  const bp = $('.curr-charter', v);
  const markDirty = (e) => {
    if (e?.target?.closest?.('.curr-cog-row,.curr-gap-row')) return;
    S.bpDirty = true;
    const d = $('#bp-dirty'); if (d) d.hidden = false;
    $('#bp-save')?.setAttribute('data-dirty', '1');
  };
  bindCognitiveCard(v, p);
  const intakeDeps = {
    esc,
    api,
    toast,
    onProjectUpdate: (proj) => { S.project = proj; renderV01(); },
  };
  bindConsultMaterials(v, p, { open: !!S.mbarOpen, setOpen: (val) => { S.mbarOpen = val; } }, intakeDeps);
  bindGapReportRow(v, p, intakeDeps);
  const refreshMemo = () => {
    const box = $('#curr-dos-memo');
    if (box) box.innerHTML = dossierMemoHtml(p, collectContract(), issued);
  };
  bp.addEventListener('input', markDirty);
  bp.addEventListener('click', e => { if (e.target.closest('.curr-bp-tag')) setTimeout(refreshMemo, 0); });
  $$('.curr-dos-toggle button', bp).forEach(b => b.addEventListener('click', () => {
    S.redactOn = b.dataset.r === '1';
    bp.dataset.redact = S.redactOn ? '1' : '0';
    $$('.curr-dos-toggle button', bp).forEach(x => x.setAttribute('aria-pressed', x === b ? 'true' : 'false'));
  }));
  bp.addEventListener('click', e => { if (e.target.closest('.curr-bp-tag,.curr-bp-delbtn')) markDirty(); });

  $$('.curr-dial', v).forEach(dEl => {
    const dial = DIALS[dEl.dataset.dial];
    $$('.curr-dial-opt', dEl).forEach(b => b.addEventListener('click', () => {
      $$('.curr-dial-opt', dEl).forEach(x => x.setAttribute('aria-checked', x === b ? 'true' : 'false'));
      const cta = $('#bp-constraints');
      if (cta) cta.value = setDialInConstraints(cta.value, dial, b.dataset.v);
      const field = cta?.closest('.curr-bpfield');
      if (field) { field.dataset.upd = '1'; field.dataset.flash = '1'; setTimeout(() => delete field.dataset.flash, 600); }
      markDirty();
    }));
  });

  $('#bp-addquery')?.addEventListener('click', () => {
    renderBpQueries([...collectQueries(), ''], true);
    markDirty();
  });
  $('#bp-save')?.addEventListener('click', () => saveContract(false));
  $('#bp-confirm')?.addEventListener('click', e => {
    const btn = e.currentTarget;
    if (btn.disabled || bp.dataset.signing) return;
    btn.disabled = true;
    bp.dataset.signing = '1';
    const seal = $('#curr-dos-seal');
    if (seal) seal.innerHTML = dossierStampHtml(true, new Date().toISOString());
    setTimeout(() => saveContract(true).finally(() => {
      if (!bp.isConnected) return;
      delete bp.dataset.signing;
      btn.disabled = false;
      if (seal && !S.project?.contractConfirmed) seal.innerHTML = dossierStampHtml(false);
    }), 480);
  });
  $('#bp-go02')?.addEventListener('click', () => { S.step = 2; renderAll(); });

  const sc = $('#curr-chat-scroll');
  if (sc) sc.scrollTop = sc.scrollHeight;
}

function collectQueries() {
  return $$('#bp-queries .curr-bp-query input').map(i => i.value.trim()).filter(Boolean);
}

function renderBpUnis(unis) {
  const box = $('#bp-unis');
  if (!box) return;
  const COMMON = ['MIT OCW','Stanford','Harvard','Yale','University of Chicago','Cambridge','Oxford','CMU','Berkeley'];
  const set = new Set(unis);
  const all = [...new Set([...unis, ...COMMON])];
  box.innerHTML = all.map((u, i) =>
    `<button type="button" class="curr-bp-tag curr-dos-tgt" data-u="${esc(u)}" data-on="${set.has(u) ? 1 : 0}" title="${esc(u)}"><i class="curr-dos-box"></i><small>T${String(i + 1).padStart(2, '0')}</small><span>${esc(u)}</span><em>LOCKED</em></button>`).join('');
  $$('.curr-bp-tag', box).forEach(b => b.addEventListener('click', () => {
    b.dataset.on = b.dataset.on === '1' ? '0' : '1';
  }));
}

function renderBpTypes(types) {
  const box = $('#bp-types');
  if (!box) return;
  const all = ['syllabus', 'textbook', 'video', 'github', 'corpus', 'exam_archive'];
  const set = new Set(types);
  const CODE = { syllabus: 'SYLLABUS', textbook: '教材', video: '视频', github: 'GITHUB', corpus: '语料', exam_archive: '公开试卷' };
  box.innerHTML = all.map((t, i) =>
    `<button type="button" class="curr-bp-tag curr-dos-cls" data-t="${t}" data-on="${set.has(t) ? 1 : 0}"><small>CLS-${'ABCDEF'[i]}</small><span><i class="curr-dos-box"></i>${CODE[t] || t}</span></button>`).join('');
  $$('.curr-bp-tag', box).forEach(b => b.addEventListener('click', () => {
    b.dataset.on = b.dataset.on === '1' ? '0' : '1';
  }));
}

function renderBpQueries(queries, focus) {
  const box = $('#bp-queries');
  if (!box) return;
  box.innerHTML = queries.map((q, i) => `
    <div class="curr-bp-query">
      <span class="curr-dos-qidx">Q-${String(i + 1).padStart(2, '0')}</span>
      <input value="${esc(q)}" spellcheck="false" aria-label="检索式 ${i + 1}" placeholder="英文为主的检索式，如 Sumerian grammar textbook PDF">
      <button type="button" class="curr-bp-delbtn" data-i="${i}" title="删除此条检索指令" aria-label="删除">×</button>
    </div>`).join('') || '<div class="curr-dos-tape-empty">— NO DISPATCH ON FILE · 暂无检索式 —</div>';
  $$('.curr-bp-delbtn', box).forEach(b => b.addEventListener('click', () => {
    const cur = collectQueries();
    const idx = Number(b.dataset.i);
    // 删除的是当前 DOM 的第 idx 行（含空行）
    const rows = $$('#bp-queries .curr-bp-query input').map(i => i.value.trim() === '' ? '' : i.value.trim());
    rows.splice(idx, 1);
    renderBpQueries(rows.filter((r, j) => !(r === '' && j > 0)));
  }));
  if (focus) {
    const last = $$('#bp-queries .curr-bp-query input').pop();
    if (last) { last.focus(); }
  }
}

function collectContract() {
  return {
    goal: ($('#bp-goal')?.value || '').trim(),
    baseline: ($('#bp-baseline')?.value || '').trim(),
    constraints: ($('#bp-constraints')?.value || '').trim(),
    universities: $$('#bp-unis .curr-bp-tag').filter(b => b.dataset.on === '1').map(b => b.dataset.u),
    materialTypes: $$('#bp-types .curr-bp-tag').filter(b => b.dataset.on === '1').map(b => b.dataset.t),
    queries: collectQueries(),
  };
}

async function saveContract(confirm) {
  const contract = collectContract();
  const skipSwarm = !!(S.project?.gapDiagnosis && S.project.gapDiagnosis.useSwarmForGaps === false);
  try {
    const r = await api('PUT', `/api/projects/${S.project.id}/contract`, {
      contract,
      confirm: !!confirm,
      ...(S.project?.gapDiagnosis ? { useSwarmForGaps: !skipSwarm } : {}),
    });
    S.project = r.project;
    S.bpChanged = new Set();
    S.bpDirty = false;
    toast(confirm ? (skipSwarm ? '立项已确认，直接进入藏书与建图…' : '立项已签发，正在派出群研…') : '契约已保存', 'ok');
    if (confirm) {
      if (!skipSwarm) {
        try {
          const r2 = await api('POST', `/api/projects/${S.project.id}/scout`);
          S.project = r2.project;
        } catch (e) {
          toast(`群研启动失败：${e.message}`, 'error');
        }
        startSwarmPolling();
      }
      S.step = 2;
    }
    renderAll();
  } catch (e) { toast(`保存失败：${e.message}`, 'error'); }
}

function intakeEntryHtml() {
  if (S.clarifyEntry === 'direct') {
    return `<div class="curr-intake-entry" data-mode="direct">
      <p class="curr-intake-lead">好，少废话。在下面写一句：<b>要学什么 · 现在到什么程度 · 想学到什么程度</b>（如果有现成资料也可直接点上方「自有资料投放」扔进来）。</p>
      <p class="curr-intake-eg">例：「我要学 Transformer，会 Python 和一点线代，想能自己复现一个小 GPT」</p>
    </div>`;
  }
  return `<div class="curr-intake-entry">
    <p class="curr-intake-lead">开课前，学习顾问想先认识一下你——如果手头已有想学的资料，也可以直接扔进来一起诊断。</p>
    <button type="button" class="curr-intake-card" data-entry="explore"><b>还不太确定想学什么</b><small>陪我理一理：为什么学、学哪些、从哪起步</small></button>
    <button type="button" class="curr-intake-card" data-entry="direct"><b>我很清楚要学什么</b><small>少废话：两三句定下起点和目标</small></button>
    <button type="button" class="curr-intake-card" data-entry="materials"><b>我手头有一堆现成资料</b><small>直接上传 PDF / 笔记 / 代码 / 网页，AI 拆解前置缺口并按需补研</small></button>
  </div>`;
}

function intakeRowHtml(p) {
  const it = p.intake;
  if (!it || !(it.motivation || it.currentLevel || it.targetLevel || (it.themeScope || []).length || (it.probes || []).length)) return '';
  const V = { solid: '能说清', shaky: '大概知道', missing: '不会' };
  const line = (k, val) => val ? `<div class="curr-intake-line"><b>${k}</b><span>${esc(val)}</span></div>` : '';
  return `<div class="curr-bpfield curr-dos-row curr-intake-row" data-f="intake">
    <label class="curr-dos-rowlab"><b>SEC-00</b><span>学习者画像</span><small>PROFILE</small></label>
    <div class="curr-dos-rowbody curr-intake-body">
      ${line('动机', it.motivation)}${line('现在', it.currentLevel)}${line('目标', it.targetLevel)}
      ${(it.themeScope || []).length ? `<div class="curr-intake-line"><b>版图</b><span class="curr-intake-scope">${it.themeScope.map(s => `<i>${esc(s)}</i>`).join('')}</span></div>` : ''}
      ${line('时间', it.timeBudget)}
      ${(it.probes || []).length ? `<div class="curr-intake-line"><b>摸底</b><span class="curr-intake-probes">${it.probes.map(pr => `<em data-v="${esc(pr.verdict)}" title="${esc(pr.a || '')}">${esc(String(pr.q).slice(0, 28))} · ${V[pr.verdict] || esc(pr.verdict)}</em>`).join('')}</span></div>` : ''}
    </div>
  </div>`;
}

function cognitiveRowHtml(p) {
  const cog = p?.learnerProfile?.cognitive;
  if (!cog) return '';
  const tierMeta = COGNITIVE_TIER_OPTIONS.find(o => o.value === cog.tier) || COGNITIVE_TIER_OPTIONS[3];
  const srcLabel = cog.confirmed ? '已确认' : cog.source === 'legacy' ? '历史默认' : '自动推断';
  const analogies = Array.isArray(cog.analogyDomains) ? cog.analogyDomains : [];
  const editing = !!S.cogEditing;
  if (editing) {
    return `<div class="curr-bpfield curr-dos-row curr-cog-row" data-f="cognitive" data-edit="1">
      <label class="curr-dos-rowlab"><b>SEC-00B</b><span>认知层级</span><small>COGNITIVE</small></label>
      <div class="curr-dos-rowbody curr-cog-form">
        <div class="curr-cog-grid">
          <label><span>认知阶段</span>
            <select id="cog-tier">${COGNITIVE_TIER_OPTIONS.map(o => `<option value="${esc(o.value)}" ${cog.tier === o.value ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select>
          </label>
          <label><span>数学/符号上限</span>
            <select id="cog-ceiling">${Object.entries(MATH_CEILING_LABELS).map(([k, l]) => `<option value="${esc(k)}" ${cog.mathCeiling === k ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>
          </label>
          <label><span>讲解风格</span>
            <select id="cog-style">${Object.entries(EXPLANATION_STYLE_LABELS).map(([k, l]) => `<option value="${esc(k)}" ${cog.explanationStyle === k ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>
          </label>
        </div>
        <label class="curr-cog-full"><span>熟悉类比场景（用逗号或顿号分隔）</span>
          <input id="cog-analogies" type="text" value="${esc(analogies.join('、'))}" placeholder="如：时钟、排队分组、铺瓷砖"/>
        </label>
        <label class="curr-cog-full"><span>当前阶段目标</span>
          <input id="cog-goal" type="text" value="${esc(cog.learningGoal || '')}" placeholder="如：能自己动手搞懂整除、余数和素数"/>
        </label>
        <div class="curr-cog-btns">
          <button type="button" class="curr-cog-save" id="cog-save">保存并锁定层级</button>
          <button type="button" class="curr-cog-cancel" id="cog-cancel">取消</button>
        </div>
      </div>
    </div>`;
  }
  return `<div class="curr-bpfield curr-dos-row curr-cog-row" data-f="cognitive">
    <label class="curr-dos-rowlab"><b>SEC-00B</b><span>认知层级</span><small>COGNITIVE</small></label>
    <div class="curr-dos-rowbody curr-cog-body">
      <div class="curr-cog-head">
        <span class="curr-cog-badge" data-tier="${esc(cog.tier)}">${esc(tierMeta.label)}</span>
        <span class="curr-cog-tag">${esc(MATH_CEILING_LABELS[cog.mathCeiling] || cog.mathCeiling || '')}</span>
        <span class="curr-cog-tag">${esc(EXPLANATION_STYLE_LABELS[cog.explanationStyle] || cog.explanationStyle || '')}</span>
        <em class="curr-cog-src" data-confirmed="${cog.confirmed ? '1' : '0'}">${esc(srcLabel)}</em>
        <button type="button" class="curr-cog-editbtn" id="cog-edit">校准</button>
      </div>
      ${analogies.length ? `<div class="curr-intake-line"><b>熟悉场景</b><span class="curr-intake-scope">${analogies.map(s => `<i>${esc(s)}</i>`).join('')}</span></div>` : ''}
      ${cog.learningGoal ? `<div class="curr-intake-line"><b>层级目标</b><span>${esc(cog.learningGoal)}</span></div>` : ''}
    </div>
  </div>`;
}

function bindCognitiveCard(v, p) {
  $('#cog-edit', v)?.addEventListener('click', () => {
    S.cogEditing = true;
    renderV01();
  });
  $('#cog-cancel', v)?.addEventListener('click', () => {
    S.cogEditing = false;
    renderV01();
  });
  $('#cog-tier', v)?.addEventListener('change', (ev) => {
    const opt = COGNITIVE_TIER_OPTIONS.find(o => o.value === ev.target.value);
    if (!opt) return;
    const cSel = $('#cog-ceiling', v);
    const sSel = $('#cog-style', v);
    if (cSel) cSel.value = opt.ceiling;
    if (sSel) sSel.value = opt.style;
  });
  $('#cog-save', v)?.addEventListener('click', async () => {
    const btn = $('#cog-save', v);
    if (btn) btn.disabled = true;
    const tier = $('#cog-tier', v)?.value || 'undergrad';
    const mathCeiling = $('#cog-ceiling', v)?.value || 'undergrad';
    const explanationStyle = $('#cog-style', v)?.value || 'example_first';
    const analogyRaw = $('#cog-analogies', v)?.value || '';
    const analogyDomains = analogyRaw.split(/[、,，/]+/).map(s => s.trim()).filter(Boolean).slice(0, 8);
    const learningGoal = ($('#cog-goal', v)?.value || '').trim();
    try {
      const r = await api('PUT', `/api/projects/${p.id}/profile`, {
        cognitive: { tier, mathCeiling, explanationStyle, analogyDomains, learningGoal },
      });
      S.project = r.project;
      S.cogEditing = false;
      renderV01();
      toast('认知层级画像已保存并锁定', 'ok');
    } catch (e) {
      toast(`画像保存失败：${e.message}`, 'error');
      if (btn) btn.disabled = false;
    }
  });
}

async function sendClarify(preset, entryMode) {
  const ta = $('#curr-chat-ta');
  const text = (typeof preset === 'string' ? preset : (ta?.value || '')).trim();
  if (!text) return;
  const send = $('#curr-chat-send');
  const typing = $('#curr-chat-typing');
  if (send) send.disabled = true;
  if (ta) ta.disabled = true;
  if (typing) typing.hidden = false;
  const before = contractSnapshot(S.project.searchContract);
  const mode = entryMode || (S.project?.intake?.mode ? undefined : (S.clarifyEntry || undefined));
  try {
    const r = await api('POST', `/api/projects/${S.project.id}/clarify`, { message: text, ...(mode ? { entryMode: mode } : {}) });
    S.project = r.project;
    const after = contractSnapshot(S.project.searchContract);
    S.bpChanged = new Set(BP_FIELDS.filter(f => before[f] !== after[f]));
    renderV01();
    if (S.bpChanged.size) toast(`契约本轮更新 ${S.bpChanged.size} 项`, 'ok');
  } catch (e) {
    toast(`澄清失败：${e.message}`, 'error');
    if (send) send.disabled = false;
    if (ta) ta.disabled = false;
    if (typing) typing.hidden = true;
    ta?.focus();
    return;
  }
  $('#curr-chat-ta')?.focus();
}

// ── 02 群研视图 ───────────────────────────────────────────────────────────────
function scoutStatus(p) {
  const sc = p?.scout;
  if (!sc) return { status: 'idle', label: '未启动', cls: 'idle' };
  const s = sc.status;
  if (s === 'running' || s === 'normalizing') return { status: s, label: s === 'normalizing' ? '规范化中…' : '群研运行中…', cls: 'running' };
  if (s === 'done') return { status: 'done', label: '群研完成', cls: 'done' };
  if (s === 'error') return { status: 'error', label: '出错', cls: 'error' };
  return { status: s, label: s, cls: 'idle' };
}

function renderV02() {
  if (S.step === 3 || S.step === 4) { mountBoardPv(); return; }   // 03 线索墙 / 04 伴学内的实物预览：居中弹窗
  const v = $('#curr-v02');
  if (!v) return;
  const p = S.project;
  if (!p) return;
  const ss = scoutStatus(p);
  const sw = p.scout?.swarm || {};
  const dossierId = sw.dossierId || '';
  const runId = sw.runId || '';
  const labUrl = dossierId ? `?preview=workbench&studio=research&dossier=${encodeURIComponent(dossierId)}` : '';
  const isRunning = ss.status === 'running' || ss.status === 'normalizing';
  const canStart = p.contractConfirmed && !isRunning;
  const materials = p.materials || [];
  const kept = materials.filter(m => m.status === 'kept');
  const needUpload = materials.filter(m => m.status === 'need_upload');
  const dropped = materials.filter(m => m.status === 'dropped');
  const libScrollTop = $('.curr-lib-scroll', v)?.scrollTop || 0;

  v.innerHTML = `
    <div class="curr-pulse">
      <div class="curr-pulse-main">
        <span class="curr-pulse-state" data-s="${ss.cls}">${ss.label}</span>
        <div class="curr-pulse-metrics">
          <div class="curr-pm"><b>${sw.round || 0}</b><small>轮次</small></div>
          <div class="curr-pm"><b>${sw.membersCount || 0}</b><small>队员</small></div>
          <div class="curr-pm"><b><em>${sw.evidenceCount || 0}</em></b><small>证据</small></div>
          <div class="curr-pm"><b>${sw.claimsCount || 0}</b><small>结论</small></div>
        </div>
        ${ss.status === 'error' ? `<span class="curr-pulse-err">${esc(p.scout?.error || sw.error || '未知错误')}</span>` : ''}
      </div>
      <div class="curr-pulse-acts">
        ${canStart
          ? `<button class="curr-pulse-btn" id="curr-scout-start">${p.scout ? '重新发起群研' : '发起群研'}</button>`
          : ''}
        ${!isRunning && materials.some(m => !m.uploaded && m.status !== 'dropped')
          ? `<button class="curr-pulse-btn" id="curr-scout-audit" title="复检链接存活并做 1-hop 直链 PDF / GitHub 深挖">复检深挖</button>`
          : ''}
        ${isRunning
          ? `<button class="curr-pulse-btn" id="curr-scout-finish">提前收拢并发布证据包</button>`
          : ''}
        ${ss.status === 'error' && runId
          ? `<button class="curr-pulse-btn curr-retry" id="curr-scout-retry">重试拉取交付</button>`
          : ''}
        ${labUrl
          ? `<button type="button" class="curr-pulse-link" data-open-research="${esc(dossierId)}">跳研究台 ↗</button>`
          : ''}
      </div>
    </div>
    ${renderTelegraphHtml(p, isRunning)}
    <div class="curr-v02-body">
      <div class="curr-lib-scroll">
        ${renderWireHtml(p)}
        ${renderGapMatrixHtml(p, isRunning)}
        ${renderPerspHtml(p)}
        ${renderSyllabiHtml(p)}
        ${renderLibraryHtml(materials)}
      </div>
      <div class="curr-v02-side">
        ${renderGaugePanelHtml(kept, needUpload, dropped, materials)}
        ${renderUploadZoneHtml()}
        <button class="curr-cta" id="curr-cta-map" ${kept.length > 0 && !isRunning ? '' : 'disabled'}>
          基于已收紧材料 · 聚合专属技能地图 → <i></i>
        </button>
      </div>
    </div>`;

  const ls = $('.curr-lib-scroll', v);
  if (ls && libScrollTop) ls.scrollTop = libScrollTop;

  $('#curr-scout-start')?.addEventListener('click', async () => {
    try {
      const r = await api('POST', `/api/projects/${p.id}/scout`, { force: true });
      S.project = r.project;
      startSwarmPolling();
      renderV02();
    } catch (e) { toast(`发起失败：${e.message}`, 'error'); }
  });
  $('#curr-scout-audit')?.addEventListener('click', async () => {
    try {
      const r = await api('POST', `/api/projects/${p.id}/scout/audit`, {});
      S.project = r.project;
      startSwarmPolling();
      renderV02();
      toast('已派发材料复检与 1-hop 深挖', 'ok');
    } catch (e) { toast(`复检失败：${e.message}`, 'error'); }
  });
  $$('[data-gap-supp]', v).forEach(btn => btn.addEventListener('click', async () => {
    const targetId = btn.dataset.gapTarget || 'U1';
    const gapKind = btn.dataset.gapSupp || 'missing_pdf';
    const label = btn.dataset.gapLabel || '';
    const reason = btn.dataset.gapReason || '';
    btn.disabled = true;
    try {
      const r = await api('POST', `/api/projects/${p.id}/scout/supplement`, { targetId, gapKind, label, reason });
      S.project = r.project;
      startSwarmPolling();
      renderV02();
      toast(`已发起定向补件（${gapKind}）`, 'ok');
    } catch (e) {
      btn.disabled = false;
      toast(`补件发起失败：${e.message}`, 'error');
    }
  }));
  const finish = async (msg, btn) => {
    const prevText = btn?.textContent || '';
    if (btn) { btn.disabled = true; btn.textContent = '收拢发布中…'; }
    try {
      const r = await api('POST', `/api/projects/${p.id}/scout/finish`);
      S.project = r.project;
      startSwarmPolling();
      renderV02();
      toast(msg, 'ok');
    } catch (e) {
      if (btn) { btn.disabled = false; btn.textContent = prevText; }
      toast(e.message, 'error');
    }
  };
  $('#curr-scout-finish')?.addEventListener('click', (e) => finish('已请求收拢材料', e.currentTarget));
  v.querySelector('[data-open-research]')?.addEventListener('click', (e) => { const did = e.currentTarget.dataset.openResearch; opts.onOpenResearch(did || undefined); });
  $('#curr-scout-retry')?.addEventListener('click', (e) => finish('重试规范化中…', e.currentTarget));
  $('#curr-cta-map')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const prevHtml = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '正在聚合专属技能地图（约 20–40 秒）… <i></i>';
    try {
      toast('正在聚合技能地图…');
      const r = await api('POST', `/api/projects/${p.id}/map`);
      S.project = r.project;
      S.step = 3;
      S.nodeId = r.project.nodes?.[0]?.id || null;
      renderAll();
      toast('技能地图生成成功', 'ok');
    } catch (err) {
      toast(`生成失败：${err.message}`, 'error');
      btn.disabled = false;
      btn.innerHTML = prevHtml;
    }
  });

  bindSyllabiView(v);
  bindLibrary(v, p);
  bindUploadZone(v, p);
}

// ── 02 · 群研核验快报带
function renderTelegraphHtml(p, isRunning) {
  const sw = p.scout?.swarm || {};
  const mats = p.materials || [];
  const live = mats.filter(m => m.status !== 'dropped');
  const syls = p.syllabi || [];
  const unis = new Set(syls.map(s => s.university).filter(Boolean));
  const fullText = live.filter(m => m.status === 'kept' && (m.url || m.uploaded)).length;
  const packed = live.filter(m => m.evidencePack || m.assetId).length;
  const need = mats.filter(m => m.status === 'need_upload').length;
  const uploaded = mats.filter(m => m.uploaded).length;
  const fabricated = live.filter(m => m.status === 'kept' && !m.url && !m.uploaded).length;
  const cells = isRunning
    ? [
        ['阶段', esc(sw.phase || sw.state || p.scout?.status || '—')],
        ['轮次', `R${sw.round || 0}`],
        ['队员', `${sw.membersCount || 0} 名在线`],
        ['已采证据', `<em>${sw.evidenceCount || 0}</em> 条`],
        ['结论', `${sw.claimsCount || 0} 条`],
      ]
    : [
        ['已核实名校课程', `<em>${unis.size}</em> 所 · ${syls.length} 门`],
        ['公开全文', `${fullText} 份`],
        ['本机快照', `${packed} 份`],
        ['需自备典籍', `<span data-warn="${need ? 1 : 0}">${need} 份</span>`],
        ['本地导入', `${uploaded} 份`],
        ['编造链接', `<span data-ok="${fabricated ? 0 : 1}">${fabricated}</span>`],
      ];
  return `
    <div class="curr-telegraph" data-run="${isRunning ? 1 : 0}" aria-live="polite">
      <span class="curr-tg-tag"><i></i>${isRunning ? 'LIVE · 群研进行中' : 'BULLETIN · 核验快报'}</span>
      ${cells.map(([k, val]) => `<span class="curr-tg-cell"><small>${k}</small><b>${val}</b></span>`).join('')}
      <span class="curr-tg-foot">${p.scout?.at ? `${fmtDate(p.scout.at)} ${fmtTime(p.scout.at)}` : ''}${sw.runId ? ` · RUN ${esc(String(sw.runId).slice(0, 8))}` : ''}</span>
    </div>`;
}

// ── 02 · Swarm v2 GapMatrix 缺口矩阵与一键补件
function renderGapMatrixHtml(p, isRunning) {
  const gaps = (p.scout?.gaps || []).filter(g => g && g.state !== 'met');
  if (!gaps.length) return '';
  const STATE_LABEL = { open: '待补全', conflicting: '存在分歧', exhausted_not_found: '本轮未命中' };
  const fallbackTarget = p.nodes?.[0]?.id || 'course-gap';
  return `<section class="curr-gaps">
    <div class="curr-sec-head"><b>缺口矩阵 · GapMatrix</b><small>${gaps.length} 项待补件</small><span class="curr-sep"></span></div>
    <div class="curr-gap-list">${gaps.map(g => {
      const targetId = g.targetId || fallbackTarget;
      const gapKind = g.suggestedGapKind || 'missing_pdf';
      const label = g.dimensionLabel || g.dimensionId || '缺口项';
      const reason = (g.reasons || []).join('；');
      return `<div class="curr-gap-row" data-state="${esc(g.state)}">
        <span class="curr-gap-tag">${esc(STATE_LABEL[g.state] || g.state)}</span>
        <div class="curr-gap-info">
          <b>${esc(label)}${g.targetId ? ` <small>· ${esc(g.targetId)}</small>` : ''}</b>
          <span>已核验 ${Number(g.verified) || 0} / 需 ${Number(g.required) || 1}${reason ? ` · ${esc(reason)}` : ''}</span>
        </div>
        <button type="button" class="curr-gap-btn" ${isRunning ? 'disabled' : ''}
          data-gap-supp="${esc(gapKind)}" data-gap-target="${esc(targetId)}"
          data-gap-label="${esc(label)}" data-gap-reason="${esc(reason)}">一键补件 ↗</button>
      </div>`;
    }).join('')}</div>
  </section>`;
}

// ── 02 · 名校共识矩阵
const THEME_GROUPS = [
  ['入门 / 初级', /beginning|elementary|introduc|\bintro\b|零起点|入门|导论|basic|foundation/i],
  ['中级', /intermediate|中级/i],
  ['高级 / 专题', /advanced|topics in|高年级|高级|进阶/i],
  ['语法与形态', /grammar|语法|morpholog|syntax|句法/i],
  ['书写系统 / 符号', /script|writing|cuneiform|epigraph|书写|楔形|符号/i],
  ['原典文本阅读', /reading|\btexts?\b|阅读|文本|chrestomath/i],
  ['转写与翻译', /translat|transliterat|翻译|转写/i],
  ['铭文 / 王室文献', /inscription|royal|铭文|gudea/i],
  ['文学 / 颂歌', /literar|literature|hymn|文学/i],
  ['双语 / 邻近语言', /bilingual|akkad|双语|阿卡德/i],
  ['经济 / 行政文书', /economic|administrat|经济/i],
  ['词汇与词典', /vocabular|glossar|lexic|词汇|词典/i],
  ['测度与概率空间', /sigma|σ|measur|probability spaces?|sample spaces?|extension theorem|测度/i],
  ['积分与期望', /integration|expectation|lebesgue|期望/i],
  ['条件概率 / 条件期望', /conditional/i],
  ['随机变量与分布', /random variables?|distributions\b|common distributions/i],
  ['不等式与集中', /inequalit|concentration/i],
  ['大数定律', /law of large numbers|\blln\b|大数定律/i],
  ['收敛模式', /convergence|borel|收敛/i],
  ['中心极限定理', /central limit|\bclt\b|demoivre|lindeberg|中心极限/i],
  ['特征函数', /characteristic function/i],
  ['鞅', /martingale|鞅/i],
  ['马尔可夫链', /markov/i],
  ['布朗运动', /brownian/i],
  ['充分性与指数族', /sufficien|exponential famil|completeness/i],
  ['点估计 / 最优性', /estimation|minimax|james-stein|cramer|moments|估计/i],
  ['似然推断 / MLE', /\bmle\b|maximum likelihood|likelihood/i],
  ['假设检验', /hypothesis|testing|p-values|neyman|\blrt\b|检验/i],
  ['置信区间 / Bootstrap', /confidence|bootstrap/i],
  ['贝叶斯方法', /bayes/i],
  ['回归与线性模型', /regression|linear model|\bglm\b|回归/i],
];
const STOP = new Set('the and for with from into of in to on a an i ii iii iv its their this that are is be by as or at all about via using course courses module modules sequence topics studies study selected part'.split(' '));

function shortUni(u) {
  const MAP = { 'University of Pennsylvania': 'Penn', 'University of Chicago': 'Chicago', 'Johns Hopkins University': 'JHU', 'Massachusetts Institute of Technology': 'MIT', 'University of California, Berkeley': 'Berkeley' };
  if (MAP[u]) return MAP[u];
  return String(u || '').replace(/\(.*?\)/g, '').replace(/^UC\s+/, '').replace(/University of\s+/i, '').replace(/\s+University$/i, '').replace(/\s+OCW$/i, '').trim() || u;
}

function buildConsensusMatrix(syls, subject) {
  const cols = syls.map(s => ({ s, name: shortUni(s.university), mods: (s.modules || []).map(String) }));
  const seen = {};
  cols.forEach(c => { seen[c.name] = (seen[c.name] || 0) + 1; });
  cols.forEach(c => { if (seen[c.name] > 1) c.dup = true; });
  const rows = [];
  for (const [label, re] of THEME_GROUPS) {
    const hits = cols.map(c => c.mods.filter(m => re.test(m)));
    const cov = hits.filter(h => h.length).length;
    if (cov) rows.push({ label, hits, cov });
  }
  // 兜底：词频聚类（跨校出现 ≥2 的关键词）
  if (rows.length < 5) {
    const subjWords = new Set(String(subject || '').toLowerCase().split(/\W+/));
    const df = new Map();
    cols.forEach((c, ci) => {
      const words = new Set(c.mods.join(' ').toLowerCase().match(/[a-z][a-z-]{3,}/g) || []);
      for (const w of words) if (!STOP.has(w) && !subjWords.has(w)) (df.get(w) || df.set(w, new Set()).get(w)).add(ci);
    });
    const extra = [...df.entries()].filter(([, s]) => s.size >= 2).sort((a, b) => b[1].size - a[1].size).slice(0, 8 - rows.length);
    for (const [w] of extra) {
      const re = new RegExp(`\\b${w.replace(/[-]/g, '\\-')}`, 'i');
      const hits = cols.map(c => c.mods.filter(m => re.test(m)));
      rows.push({ label: w, hits, cov: hits.filter(h => h.length).length });
    }
  }
  rows.sort((a, b) => b.cov - a.cov);
  return { cols, rows: rows.slice(0, 14) };
}

function renderSyllabiHtml(p) {
  const syls = p.syllabi || [];
  if (!syls.length) return '';
  const toggle = `
    <div class="curr-seg" role="tablist" aria-label="Syllabus 视图">
      <button data-sv="matrix" aria-pressed="${S.sylView === 'matrix'}">矩阵对照</button>
      <button data-sv="folders" aria-pressed="${S.sylView === 'folders'}">密档文件夹</button>
    </div>`;
  const head = `<div class="curr-sec-head"><b>名校 Syllabus</b><small>${new Set(syls.map(s => s.university)).size} 校 · ${syls.length} 门课</small><span class="curr-sep"></span>${toggle}</div>`;
  if (S.sylView === 'folders') {
    return `<section class="curr-sylfiles">${head}
      <div class="curr-folders">${syls.map((sy, i) => folderHtml(sylRefFile(p, `S:${sy.id}`), i)).join('')}</div>
      ${pvSlotHtml('syl')}</section>`;
  }
  const { cols, rows } = buildConsensusMatrix(syls, p.subject);
  const N = cols.length;
  const gold = Math.max(2, Math.ceil(N * 0.5));
  if (!rows.length) {
    return `<section>${head}<p class="curr-matrix-empty">未能从模块中聚类出共同主题，请切到「密档文件夹」浏览原始模块。</p></section>`;
  }
  return `<section>${head}
    <div class="curr-matrix-wrap">
      <table class="curr-matrix" style="--cols:${N}">
        <thead><tr>
          <th class="curr-mx-dim">知识维度 <small>${rows.length} 项</small></th>
          ${cols.map(c => `<th class="curr-mx-col" title="${esc(c.s.university)} · ${esc(c.s.course || '')}">
            ${c.s.url ? `<a href="${esc(c.s.url)}" target="_blank" rel="noopener">${esc(c.name)}<sup>↗</sup></a>` : `<span>${esc(c.name)}</span>`}
            <small>${esc(c.s.id || '')}</small></th>`).join('')}
          <th class="curr-mx-cons">名校共识度</th>
        </tr></thead>
        <tbody>
          ${rows.map(r => {
            const isGold = r.cov >= gold;
            return `<tr data-gold="${isGold ? 1 : 0}">
              <th class="curr-mx-dim">${isGold ? '<i class="curr-mx-goldmark" title="黄金主干"></i>' : ''}${esc(r.label)}</th>
              ${r.hits.map((h, ci) => h.length
                ? `<td class="curr-mx-cell" data-on="1" tabindex="0" data-tip="${esc(`${cols[ci].s.university} · ${cols[ci].s.course || ''}\n` + h.map(m => '· ' + m).join('\n'))}"><i></i></td>`
                : `<td class="curr-mx-cell" data-on="0"><i></i></td>`).join('')}
              <td class="curr-mx-cons"><span class="curr-mx-bar"><i style="width:${Math.round(r.cov / N * 100)}%"></i></span><b>${r.cov}/${N}</b>${isGold ? '<em>主干</em>' : ''}</td>
            </tr>`;
          }).join('')}
        </tbody>
      </table>
      <div class="curr-mx-legend">
        <span><i data-on="1"></i>明确覆盖（悬停查看对应课程/模块）</span>
        <span><i data-on="0"></i>未见</span>
        <span><i class="curr-mx-goldmark"></i>≥ ${gold}/${N} 校共识 = 黄金主干模块</span>
        <span class="curr-mx-note">维度由各校真实模块按主题关键词聚类得出</span>
      </div>
    </div></section>`;
}

function bindSyllabiView(v) {
  $$('.curr-seg [data-sv]', v).forEach(b => b.addEventListener('click', () => {
    if (S.sylView === b.dataset.sv) return;
    S.sylView = b.dataset.sv;
    renderV02();
  }));
  let tip = null;
  const show = (cell) => {
    hide();
    tip = el('div', 'curr-mx-tip');
    tip.textContent = cell.dataset.tip;
    rootEl.appendChild(tip);
    const r = cell.getBoundingClientRect();
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    let left = r.left + r.width / 2 - tw / 2;
    left = Math.max(8, Math.min(window.innerWidth - tw - 8, left));
    let top = r.top - th - 8;
    if (top < 8) top = r.bottom + 8;
    tip.style.left = `${left}px`; tip.style.top = `${top}px`;
  };
  const hide = () => { tip?.remove(); tip = null; };
  $$('.curr-mx-cell[data-on="1"]', v).forEach(c => {
    c.addEventListener('mouseenter', () => show(c));
    c.addEventListener('focus', () => show(c));
    c.addEventListener('mouseleave', hide);
    c.addEventListener('blur', hide);
  });
  $('.curr-lib-scroll', v)?.addEventListener('scroll', hide, { passive: true });
  $$('.curr-folder', v).forEach(f => {
    f.addEventListener('click', e => {
      if (e.target.closest('.curr-mat-act, a')) return;
      openSyl(f.dataset.ref);
    });
    f.addEventListener('keydown', e => {
      if (e.target !== f || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      openSyl(f.dataset.ref);
    });
  });
}


// ── 02 · 牛皮纸机密档案文件夹
const COURSE_CODE_RE = /\b(?:[A-Z]{2,6}\s?\d{2,3}[A-Z]?|\d{2}[-.]\d{3})\b/g;
// 藏书室 syllabus 材料 → 按课程号关联 project.syllabi[] 中同课真实模块
function linkSyllabus(p, m) {
  const syls = p.syllabi || [];
  const codes = String(m.title || '').match(COURSE_CODE_RE) || [];
  const norm = t => String(t).replace(/\s+/g, '').toUpperCase();
  for (const code of codes) {
    const hit = syls.find(sy => norm(sy.course || '').includes(norm(code)));
    if (hit) return hit;
  }
  return null;
}
// ref = 'S:<syllabi.id>' | 'M:<materials.id>' → 统一档案对象
function sylRefFile(p, ref) {
  const k = ref.slice(0, 1), id = ref.slice(2);
  if (k === 'S') {
    const all = p.syllabi || [];
    const sy = all.find(x => x.id === id);
    if (!sy) return null;
    const mods = sy.modules || [];
    return {
      ref, id: `SYL-${String(all.indexOf(sy) + 1).padStart(2, '0')}`, type: 'syllabus', status: 'kept',
      _ref: true, _dock: 'syl', inst: sy.university || '', course: sy.course || '', url: sy.url || '',
      mods, syl: sy, note: `群研编队从公开课程页抄录 ${mods.length} 个模块，并核验了原始外链。`,
    };
  }
  const m = (p.materials || []).find(x => x.id === id);
  if (!m) return null;
  const sy = linkSyllabus(p, m);
  return {
    ...m, ref, _dock: m.status === 'dropped' ? 'drop' : 'folder',
    inst: splitSource(m.source)[0] || sy?.university || '', course: m.title || '',
    mods: sy?.modules || [], syl: sy, note: m.reason || '',
  };
}
function folderHtml(f, i) {
  if (!f) return '';
  const out = S.pv?.kind === 'syl' && S.pv.mid === f.ref && S.pv.pid === S.project?.id;
  const course = shortBookTitle(f.course);
  const stat = f.mods.length ? `${f.mods.length} MODULES` : (f.url ? 'COURSE PAGE ON FILE' : 'REFERENCE ONLY');
  return `
    <article class="curr-folder" data-ref="${esc(f.ref)}" data-out="${out ? 1 : 0}" style="--k:${i % 3}" tabindex="0" role="button" aria-label="翻开密档：${esc(f.inst)} ${esc(course)}">
      <div class="curr-folder-back"><span class="curr-folder-tab">${esc(f.id)} // ${esc(shortUni(f.inst).toUpperCase())}</span></div>
      <div class="curr-folder-doc" aria-hidden="true">
        ${paperclipSvg('curr-folder-clip')}
        <b>SYLLABUS // ${esc(f.id)}</b>
        <i class="r" style="width:46%"></i><i style="width:82%"></i><i class="r" style="width:30%"></i><i style="width:66%"></i><i class="r" style="width:54%"></i><i style="width:74%"></i>
      </div>
      <div class="curr-folder-front">
        <span class="curr-folder-wm" aria-hidden="true"><b>CLASSIFIED</b><small>— WARNING —</small></span>
        <span class="curr-folder-stamp" aria-hidden="true">DO NOT COPY</span>
        <div class="curr-folder-head">
          ${sealSvg('curr-folder-seal', 'RHINE LAB · ARCHIVE BUREAU · ')}
          <small class="curr-folder-inst" title="${esc(f.inst)}">${esc(f.inst)}</small>
        </div>
        <h5 class="curr-folder-course" title="${esc(f.course)}">${esc(course)}</h5>
        <div class="curr-folder-foot">
          ${f._ref ? '' : matActions(f)}
          <dl class="curr-folder-data" title="${stat}"><dt>FILE DATA</dt>
            <dd>FILE # ${esc(f.id)}</dd><dd>MODS: ${f.mods.length || '—'}</dd><dd>LEVEL: ${f.mods.length ? 'VERIFIED' : (f.url ? 'ON FILE' : 'REF ONLY')}</dd></dl>
          <em class="curr-folder-open">${out ? '合上密档 ▾' : '翻开密档 ▸'}</em>
        </div>
        <span class="curr-folder-warn" aria-hidden="true">RHINE LAB ARCHIVE // ZERO FABRICATED LINKS</span>
      </div>
    </article>`;
}
function openSyl(ref) {
  const p = S.project;
  if (!p || !sylRefFile(p, ref)) return;
  if (S.pv && S.pv.kind === 'syl' && S.pv.mid === ref) { closePv(); return; }
  S.pv = { pid: p.id, mid: ref, kind: 'syl', loading: false, err: '' };
  renderV02();
}
// 《名校大纲脱密详单》
function pvSylHtml(f) {
  const url = safeHttp(f.url);
  const isMat = !f._ref;
  const dropped = f.status === 'dropped';
  return `${pvHeadHtml(f, '名校大纲脱密详单 · CLASSIFIED SYLLABUS FILE', f.inst, f.id)}
  <div class="curr-pv-body curr-sylfile">
    <span class="curr-sylfile-stamp">VERIFIED SYLLABUS</span>
    <div class="curr-sylfile-brow">ARCHIVE REF: ${redact('SWARM-VERIFIED', 0)} · FILE ${esc(f.id)} · HANDLING: ${redact('SCHOLASTIC-IV', 1)}</div>
    <h4>${esc(f.course)}</h4>
    <dl class="curr-sylfile-dl">
      <div><dt>INSTITUTION · 机构</dt><dd>${esc(f.inst || '—')}</dd></div>
      <div><dt>COURSE · 课程</dt><dd>${esc(f.syl?.course || f.course || '—')}</dd></div>
      <div><dt>SOURCE · 原始外链</dt><dd>${url ? `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(url.replace(/^https?:\/\//, ''))} ↗</a>` : '—'}</dd></div>
      <div><dt>AUDIT · 群研核验</dt><dd>${esc(f.note || '—')}</dd></div>
    </dl>
    <div class="curr-sylfile-mods">
      <b>MODULE MANIFEST · 模块清单 <small>${f.mods.length} 项${isMat && f.syl ? ` · 关联 syllabi[${esc(f.syl.id)}]` : ''}</small></b>
      ${f.mods.length
        ? `<ol>${f.mods.map((m, i) => `<li><span>MOD-${String(i + 1).padStart(2, '0')}</span><p>${esc(m)}</p></li>`).join('')}</ol>`
        : '<p class="curr-sylfile-none">syllabi[] 中未找到同课程的模块清单，请打开原始外链核对周次表。</p>'}
    </div>
    <div class="curr-sylfile-foot">
      <span>// DISTRIBUTION: ${redact('CURATOR-ONLY', 2)}</span>
      ${isMat ? `<span class="curr-sylfile-acts">
        <button type="button" class="curr-mat-act" data-act="restore" data-mid="${esc(f.id)}" ${dropped ? '' : 'disabled'} aria-pressed="${dropped ? 'false' : 'true'}">保留</button>
        <button type="button" class="curr-mat-act curr-mat-drop" data-act="drop" data-mid="${esc(f.id)}" ${dropped ? 'disabled' : ''} aria-pressed="${dropped ? 'true' : 'false'}">剔除</button>
      </span>` : ''}
    </div>
  </div>`;
}

// ── 02 · 三层实体藏书架
const MAT_STATUS_LABEL = { kept: '保留', need_upload: '待放入', dropped: '剔除' };
const TIER1_TYPES = new Set(['textbook', 'syllabus']);

function matSpine(m) {
  if (m.origin === 'user_upload' || m.uploaded) return { k: 'local', t: '用户原材' };
  if (m.origin === 'gap_swarm') return { k: 'gap', t: 'GAP 补基' };
  if (m.status === 'need_upload') return { k: 'slot', t: 'EMPTY SLOT' };
  if (m.url) return { k: 'full', t: 'FULL TEXT' };
  return { k: 'ref', t: 'REFERENCE' };
}

function matActions(m) {
  if (m.status === 'dropped') {
    return `<button class="curr-mat-act" data-act="restore" data-mid="${esc(m.id)}">恢复保留</button>`;
  }
  return `<button class="curr-mat-act curr-mat-drop" data-act="drop" data-mid="${esc(m.id)}" title="剔除出材料池">剔除</button>`;
}

function renderBookHtml(m) {
  const sp = matSpine(m);
  const slot = m.status === 'need_upload';
  return `
    <article class="curr-book" data-spine="${sp.k}" data-mid="${esc(m.id)}" ${slot ? 'data-drop="1"' : ''}>
      <div class="curr-book-spine"><b>${esc(m.id)}</b><small>${esc(MAT_TYPE_LABEL[m.type] || m.type)}</small></div>
      <div class="curr-book-main">
        <div class="curr-book-top"><span class="curr-book-flag">${sp.t}</span>${matActions(m)}</div>
        <h5 class="curr-book-title" title="${esc(m.title || '')}">${esc(m.title || '')}</h5>
        ${m.source ? `<span class="curr-book-src">${esc(m.source)}</span>` : ''}
        ${m.reason ? `<p class="curr-book-reason">${esc(m.reason)}</p>` : ''}
        ${m.uploaded ? `<span class="curr-book-note">已挂接本地文件 ${esc(m.fileName || '')}${m.uploadNote ? ` · ${esc(m.uploadNote)}` : ''}</span>` : ''}
        <div class="curr-book-foot">
          ${m.url ? `<a class="curr-book-url" href="${esc(m.url)}" target="_blank" rel="noopener" title="${esc(m.url)}">${esc(m.url.replace(/^https?:\/\//, ''))}</a>` : '<span></span>'}
          ${slot ? `<button class="curr-slot-btn" data-mid="${esc(m.id)}">放入本地 PDF</button>` : ''}
        </div>
        ${slot ? '<span class="curr-slot-hint">拖放 PDF / TXT 到此空书槽</span>' : ''}
      </div>
    </article>`;
}

function renderTapeHtml(m) {
  const sp = matSpine(m);
  return `
    <article class="curr-tape" data-type="${esc(m.type)}" data-spine="${sp.k}" data-mid="${esc(m.id)}" ${m.status === 'need_upload' ? 'data-drop="1"' : ''}>
      <i class="curr-screw" data-p="tl"></i><i class="curr-screw" data-p="tr"></i><i class="curr-screw" data-p="bl"></i><i class="curr-screw" data-p="br"></i>
      <div class="curr-tape-window" aria-hidden="true"><i class="curr-reel" data-s="l"></i><span class="curr-tape-ribbon"></span><i class="curr-reel" data-s="r"></i></div>
      <div class="curr-tape-main">
        <div class="curr-tape-top"><b>${esc(m.id)}</b><span class="curr-tape-type">${esc(MAT_TYPE_LABEL[m.type] || m.type)}</span>${matActions(m)}</div>
        <h5 title="${esc(m.title || '')}">${esc(m.title || '')}</h5>
        <div class="curr-tape-foot">
          <span class="curr-tape-src">${esc(m.source || '')}</span>
          ${m.url ? `<a href="${esc(m.url)}" target="_blank" rel="noopener" title="${esc(m.url)}">直达 ↗</a>` : ''}
          ${m.status === 'need_upload' ? `<button class="curr-slot-btn" data-mid="${esc(m.id)}">放入本地文件</button>` : ''}
        </div>
      </div>
      <span class="curr-tape-bay" aria-hidden="true"></span>
    </article>`;
}

// ── 02 · 藏书室 · 三态陈列（书脊架 / 书封架 / 清单）+ 原地展台 / 居中弹窗预览
const LIB = { slotTarget: null, pvEl: null, pvKey: null };
const PV_CACHE = new Map();           // `${kind}|${url}` → { promise, value }
const LIB_MODES = [['spine', '书脊架'], ['cover', '书封架'], ['list', '清单']];
const PV_MODES = [['dock', '原地展台'], ['modal', '居中弹窗']];
const LEARN_RE = /\.ipynb$|notebook|lecture|lesson|chapter|course|tutorial|slides|exercise|homework|solution|problem|week|^ch\d/i;

function strHash(s) {
  let h = 2166136261;
  for (const c of String(s)) { h ^= c.codePointAt(0); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function randInt(a, b) { return Math.floor(a + Math.random() * (b - a + 1)); }
function fmtClock(sec) {
  const t = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  const p2 = n => String(n).padStart(2, '0');
  return h ? `${h}:${p2(m)}:${p2(s)}` : `${p2(m)}:${p2(s)}`;
}
function safeHttp(u) { return /^https?:\/\//i.test(String(u || '')) ? String(u) : ''; }
function ytIdFromUrl(url) {
  try {
    const u = new URL(url);
    const h = u.hostname.replace(/^(www|m)\./, '');
    if (h === 'youtu.be') return u.pathname.slice(1).split('/')[0] || null;
    if (/(^|\.)youtube(-nocookie)?\.com$/.test(h)) {
      if (u.pathname === '/watch') return u.searchParams.get('v');
      const mm = u.pathname.match(/^\/(embed|shorts|live)\/([\w-]{6,})/);
      if (mm && mm[2] !== 'videoseries') return mm[2];
    }
  } catch { /* 非法 URL */ }
  return null;
}
function ghSlug(m) {
  const raw = String(m.url || '');
  const api = raw.match(/api\.github\.com\/repos\/([^/?#]+)\/([^/?#]+)/i);
  if (api) return [api[1], api[2].replace(/\.git$/, '')];
  const rawGh = raw.match(/raw\.githubusercontent\.com\/([^/?#]+)\/([^/?#]+)/i);
  if (rawGh) return [rawGh[1], rawGh[2].replace(/\.git$/, '')];
  const mm = raw.match(/github\.com\/([^/?#]+)\/([^/?#]+)/i);
  return mm ? [mm[1], mm[2].replace(/\.git$/, '')] : ['', m.title || m.id];
}
function splitSource(src) {
  const parts = String(src || '').split(/\s+\/\s+/);
  return [parts[0] || '', parts.slice(1).join(' / ')];
}
function bookTone(m) {
  if (m.status === 'need_upload') return 'slot';
  return ['paper', 'ink', 'fog'][(parseInt(String(m.id).replace(/\D/g, ''), 10) || strHash(m.id)) % 3];
}
function spineGeom(m) {
  const h = strHash(`${m.id}|${m.title}`);
  const len = String(m.title || '').length + String(m.reason || '').length / 8;
  const w = 50 + Math.round(Math.min(1, len / 120) * 18) + (h % 11);
  return { w: Math.min(78, w), h: 210 + ((h >>> 7) % 46) };
}
function shortBookTitle(t) {
  return String(t || '')
    .replace(/\s*[（(][^()（）]*[)）]\s*$/, '')
    .replace(/,?\s*\d+(st|nd|rd|th)\s+Edition$/i, '')
    .replace(/\s+(课程页与周次表|课程页与 syllabus|课程页)$/i, '')
    .trim() || String(t || '');
}
// 依竖排可用长度截断（拉丁字母约 6.3px，CJK 约 11.5px）
function fitVertical(text, budgetPx) {
  let used = 0, out = '';
  for (const ch of text) {
    const w = /[⺀-鿿＀-￯]/.test(ch) ? 11.5 : ch === ' ' ? 3.2 : /[A-Z0-9]/.test(ch) ? 7.2 : 6.1;
    if (used + w > budgetPx - 10) return out.replace(/[\s,:;·—-]+$/, '') + '…';
    used += w; out += ch;
  }
  return out;
}
function spineFoot(m) {
  const y = `${m.title || ''} ${m.source || ''}`.match(/\b(1[89]\d{2}|20\d{2})\b/);
  if (y) return y[1];
  const [who] = splitSource(m.source);
  const first = who.split(/\s*(?:&|,| and )\s*/)[0].trim();
  if (m.type === 'syllabus') return first.split(/\s+/).slice(-1)[0] || '';
  return first.split(/\s+/).slice(-1)[0] || '';
}
function pvDockKey(m) {
  if (m._dock) return m._dock;
  if (m.status === 'dropped') return 'drop';
  if (m.type === 'syllabus') return 'folder';
  if (TIER1_TYPES.has(m.type)) return 't1';
  if (m.type === 'video') return 'dvd';
  if (m.type === 'github') return 'gh';
  return 'tape';
}
function isOut(m) { return !!S.pv && S.pv.mid === m.id && S.pv.pid === S.project?.id; }

// ── 预览接口（真实请求 + 前端缓存）
function getPreview(kind, url) {
  const key = `${kind}|${url}`;
  let e = PV_CACHE.get(key);
  if (!e) {
    e = { value: null };
    e.promise = api('GET', `/api/preview/${kind}?url=${encodeURIComponent(url)}`)
      .then(r => {
        if (!r?.preview) throw new Error('预览接口未返回数据');
        e.value = r.preview;
        return e.value;
      })
      .catch(err => { PV_CACHE.delete(key); throw err; });
    PV_CACHE.set(key, e);
  }
  return e.promise;
}
function cachedPreview(kind, url) { return PV_CACHE.get(`${kind}|${url}`)?.value || null; }

// ── 第一层 · 书脊架（立体书柜 + 精装书脊）
const SPINE_TONES = ['carbon', 'navy', 'linen', 'olive'];
function renderSpineHtml(m, idx, lean) {
  const g = spineGeom(m);
  const sp = matSpine(m);
  const slot = m.status === 'need_upload';
  const tone = slot ? 'slot' : SPINE_TONES[idx % SPINE_TONES.length];
  const title = slot ? '缺书 · 拖入 PDF' : shortBookTitle(m.title);
  const foot = slot ? 'PDF' : (spineFoot(m) || MAT_TYPE_LABEL[m.type] || '');
  return `
    <button type="button" class="curr-spine" data-mid="${esc(m.id)}" data-tone="${tone}" data-out="${isOut(m) ? 1 : 0}"
      ${lean ? 'data-lean="1"' : ''} ${slot ? 'data-drop="1"' : ''} style="--sw:${g.w}px;--sh:${g.h}px"
      title="${esc(m.title || '')}${m.reason ? `\n${esc(m.reason)}` : ''}">
      <span class="curr-spine-pages" aria-hidden="true"><i class="curr-spine-hb" data-k="${sp.k}"></i></span>
      <span class="curr-spine-face">
        <span class="curr-spine-rib" aria-hidden="true"></span>
        <span class="curr-spine-head"><b>${esc(m.id)}</b><i class="curr-spine-lamp" data-k="${sp.k}"></i></span>
        <span class="curr-spine-title">${esc(fitVertical(title, g.h - 118))}</span>
        <span class="curr-spine-foot">${esc(foot)}</span>
        <span class="curr-spine-rib" aria-hidden="true"></span>
      </span>
    </button>`;
}
function renderSpineRackHtml(list) {
  if (!list.length) return '<p class="curr-shelf-empty">此层无匹配馆藏</p>';
  const per = 8;
  const rows = [];
  for (let i = 0; i < list.length; i += per) rows.push(list.slice(i, i + per));
  return `<div class="curr-rack">${rows.map((r, ri) => `
    <div class="curr-rack-row">
      <div class="curr-rack-cell">
        <div class="curr-rack-books">${r.map((m, i) => renderSpineHtml(m, ri * per + i, r.length > 3 && i === r.length - 1)).join('')}<span class="curr-bookend" aria-hidden="true"></span></div>
      </div>
      <div class="curr-rack-plank" aria-hidden="true"></div>
    </div>`).join('')}</div>`;
}

// ── 第一层 · 书封架（瑞士网格学术书封）
function coverFaceHtml(m, big) {
  const slot = m.status === 'need_upload';
  const sp = matSpine(m);
  const [who, pub] = splitSource(m.source);
  const tone = bookTone(m);
  if (slot) {
    return `<div class="curr-cover" data-tone="slot" data-big="${big ? 1 : 0}">
      <div class="curr-cover-top"><b>${esc(m.id)}</b><span>EMPTY SLOT</span></div>
      <div class="curr-cover-slot"><b>放入本地 PDF</b><small>拖放到此</small></div>
      <div class="curr-cover-foot"><span>${esc(who || '自备典籍')}</span></div>
    </div>`;
  }
  return `<div class="curr-cover" data-tone="${tone}" data-big="${big ? 1 : 0}">
    <div class="curr-cover-top"><b>${esc(m.id)}</b><span data-k="${sp.k}">${esc(sp.t)}</span></div>
    <h6 class="curr-cover-title">${esc(shortBookTitle(m.title))}</h6>
    <div class="curr-cover-geo"><i></i><i></i><i></i></div>
    <div class="curr-cover-rule"></div>
    <div class="curr-cover-foot"><span>${esc(who || '—')}</span><small>${esc(pub || MAT_TYPE_LABEL[m.type] || m.type)}</small></div>
  </div>`;
}
function renderCoverShelfHtml(list) {
  if (!list.length) return '<p class="curr-shelf-empty">此层无匹配馆藏</p>';
  return `<div class="curr-faces">${list.map(m => `
    <button type="button" class="curr-face" data-mid="${esc(m.id)}" data-out="${isOut(m) ? 1 : 0}"
      ${m.status === 'need_upload' ? 'data-drop="1"' : ''} title="${esc(m.title || '')}">
      <span class="curr-face-book" data-slot="${m.status === 'need_upload' ? 1 : 0}">
        ${coverFaceHtml(m, false)}
        <i class="curr-face-groove" aria-hidden="true"></i>
        <i class="curr-face-pages" aria-hidden="true"></i>
      </span>
      <span class="curr-face-rail"></span>
    </button>`).join('')}</div>`;
}

// ── 第二层 · DVD 影像架
function dvdThumb(m) {
  const id = ytIdFromUrl(m.url);
  if (id) return `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
  const pv = cachedPreview('video', m.url || '');
  return safeHttp(pv?.thumbnail || '');
}
function dvdBadge(m) {
  const pv = cachedPreview('video', m.url || '');
  if (pv?.kind === 'youtube_playlist' && pv.videos?.length) return `${pv.videos.length} 讲`;
  if (pv?.kind === 'youtube_video' && pv.durationSeconds) return fmtClock(pv.durationSeconds);
  if (pv?.kind === 'external_page') return '站外课程';
  return '';
}
function dvdKind(m) {
  const pv = cachedPreview('video', m.url || '');
  if (pv?.kind === 'youtube_playlist' || /[?&]list=/.test(String(m.url || ''))) return 'boxset';
  if (pv?.kind === 'external_page' || (!ytIdFromUrl(m.url) && !/youtube|youtu\.be/i.test(String(m.url || '')))) return 'ext';
  return 'video';
}
function renderDvdHtml(m) {
  const thumb = dvdThumb(m);
  const [who, pub] = splitSource(m.source);
  const badge = dvdBadge(m);
  const kind = dvdKind(m);
  const strip = kind === 'boxset' ? `DVD · BOXSET${/讲$/.test(badge) ? ` · ${badge}` : ''}` : kind === 'ext' ? 'DVD · EXTERNAL' : 'DVD · VIDEO';
  const clock = /^\d+:\d{2}/.test(badge) ? badge : '';
  const arcId = `curr-arc-${String(m.id).replace(/[^\w-]/g, '')}`;
  return `<article class="curr-dvd" data-mid="${esc(m.id)}" data-kind="${kind}" data-out="${isOut(m) ? 1 : 0}">
    <button type="button" class="curr-dvd-open" data-mid="${esc(m.id)}" title="${esc(m.title || '')}">
      <span class="curr-disc" aria-hidden="true">
        <svg viewBox="0 0 100 100"><defs><path id="${arcId}" d="M 50 13 A 37 37 0 0 1 50 87"/></defs>
          <text><textPath href="#${arcId}" startOffset="50%" text-anchor="middle">DISC · ${esc(m.id)}</textPath></text></svg>
      </span>
      <span class="curr-dvd-case">
        <span class="curr-dvd-hinge" aria-hidden="true"><i></i><i></i></span>
        <span class="curr-dvd-strip"><b>${esc(strip)}</b><small>${esc(m.id)}</small></span>
        <span class="curr-dvd-face">
          ${thumb
            ? `<img class="curr-dvd-thumb" src="${esc(thumb)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
            : `<span class="curr-dvd-blank"><b>${esc(m.id)}</b><small>REIN FILM</small></span>`}
          <i class="curr-dvd-gloss" aria-hidden="true"></i>
          <span class="curr-dvd-play">▶ 随机试看${clock ? `<em>${esc(clock)}</em>` : ''}</span>
        </span>
      </span>
    </button>
    <div class="curr-dvd-base">
      <h5 title="${esc(m.title || '')}">${esc(m.title || '')}</h5>
      <div class="curr-dvd-foot">
        <span>${esc(who || pub || '')}</span>
        ${matActions(m)}
      </div>
    </div>
  </article>`;
}

// ── 第三层 · GitHub 工业 ROM 卡带
function romInk(pv, idx) {
  const lang = String(pv?.language || '');
  if (/jupyter/i.test(lang)) return 'orange';
  if (/python/i.test(lang)) return 'signal';
  if (lang) return 'ink';
  return ['orange', 'signal', 'ink'][idx % 3];
}
function renderGhBoxHtml(m, idx = 0) {
  const [owner, repo] = ghSlug(m);
  const pv = cachedPreview('github', m.url || '');
  const promo = !!(pv?.videos || []).length;
  const meta = pv && pv.stars != null ? `★ ${pv.stars}${pv.language ? ` · ${pv.language}` : ''}` : '';
  return `<article class="curr-rom" data-mid="${esc(m.id)}" data-shell="${idx % 2 ? 'carbon' : 'dmg'}" data-ink="${romInk(pv, idx)}"
      data-out="${isOut(m) ? 1 : 0}" tabindex="0" role="button" aria-label="插卡预览 ${esc(owner)}/${esc(repo)}">
    <div class="curr-rom-body">
      <div class="curr-rom-top"><i class="curr-rom-grip"></i><b>ROM · ${esc(m.id)}</b><i class="curr-rom-grip"></i></div>
      <div class="curr-rom-label">
        <span class="curr-rom-band"><b>${esc(owner || 'github')} /</b><small>REIN-ROM · GITHUB</small></span>
        <div class="curr-rom-sticker">
          <h5 class="curr-rom-name" title="${esc(owner)}/${esc(repo)}">${esc(repo)}</h5>
          ${m.reason ? `<p title="${esc(m.reason)}">${esc(m.reason)}</p>` : ''}
          <div class="curr-rom-meta">${meta ? `<span>${esc(meta)}</span>` : '<span>GITHUB REPOSITORY</span>'}${promo ? '<em>▶ PROMO</em>' : ''}</div>
          <div class="curr-rom-foot">
            <button type="button" class="curr-pv-btn curr-rom-go" data-mid="${esc(m.id)}">插卡预览 ▸</button>
            ${matActions(m)}
          </div>
        </div>
      </div>
      <span class="curr-rom-arrow" aria-hidden="true">▼ INSERT</span>
      <span class="curr-rom-pins" aria-hidden="true"></span>
    </div>
  </article>`;
}

// ── 藏书室总装
function renderLibraryHtml(materials) {
  if (!materials.length) return '<section><div class="curr-sec-head"><b>藏书室</b><span class="curr-sep"></span></div><p class="curr-matrix-empty">群研完成后，材料会在此按书架分层上架。</p></section>';
  const types = ['all', ...new Set(materials.map(m => m.type))];
  const f = S.matType;
  const pass = m => f === 'all' || m.type === f;
  const live = materials.filter(m => m.status !== 'dropped' && pass(m));
  const t1 = live.filter(m => m.type === 'textbook');
  const syl = live.filter(m => m.type === 'syllabus');
  const TIER_CN = ['第一层', '第二层', '第三层', '第四层', '第五层', '第六层'];
  let tierN = 0;
  const tier = () => TIER_CN[tierN++];
  const showT1 = t1.length || f === 'all' || f === 'textbook';
  const vids = live.filter(m => m.type === 'video');
  const ghs = live.filter(m => m.type === 'github');
  const tapes = live.filter(m => !TIER1_TYPES.has(m.type) && m.type !== 'video' && m.type !== 'github');
  const dropped = materials.filter(m => m.status === 'dropped' && pass(m));
  const cnt = t => t === 'all' ? materials.length : materials.filter(m => m.type === t).length;
  const mode = S.libMode;
  const seg = (name, items, cur) => `<div class="curr-seg curr-libseg" data-seg="${name}">${items.map(([k, lab]) =>
    `<button type="button" data-${name}="${k}" aria-pressed="${cur === k}">${lab}</button>`).join('')}</div>`;
  const t1Body = mode === 'spine' ? renderSpineRackHtml(t1)
    : mode === 'cover' ? renderCoverShelfHtml(t1)
    : (t1.length ? `<div class="curr-books">${t1.map(renderBookHtml).join('')}</div>` : '<p class="curr-shelf-empty">此层无匹配馆藏</p>');
  return `<section class="curr-library">
    <div class="curr-sec-head curr-lib-head"><b>藏书室 · Archival Library</b><small>${materials.length} 件馆藏</small><span class="curr-sep"></span>
      <div class="curr-lib-switches">
        <span class="curr-libseg-lab">陈列</span>${seg('libmode', LIB_MODES, mode)}
      </div>
      <div class="curr-matfilter">${types.map(t => `<button data-mt="${esc(t)}" data-on="${f === t ? 1 : 0}">${t === 'all' ? '全部' : esc(MAT_TYPE_LABEL[t] || t)} <small>${cnt(t)}</small></button>`).join('')}</div>
    </div>
    ${showT1 ? `<div class="curr-shelf" data-tier="1" data-mode="${mode}">
      <div class="curr-shelf-label"><b>${tier()}</b><span>核心典籍书架 · Textbooks</span><small>${t1.length}</small></div>
      ${t1Body}
      ${pvSlotHtml('t1')}
    </div>` : ''}
    ${syl.length ? `<div class="curr-shelf curr-cabinet" data-tier="syl">
      <div class="curr-shelf-label"><b>${tier()}</b><span>大纲密档柜 · Classified Syllabus Folders</span><small>${syl.length}</small></div>
      <div class="curr-folders">${syl.map((m, i) => folderHtml(sylRefFile(S.project, `M:${m.id}`), i)).join('')}</div>
      ${pvSlotHtml('folder')}
    </div>` : ''}
    ${vids.length ? `<div class="curr-shelf" data-tier="2">
      <div class="curr-shelf-label"><b>${tier()}</b><span>影像架 · DVD Rack</span><small>${vids.length}</small></div>
      <div class="curr-dvds">${vids.map(renderDvdHtml).join('')}</div>
      ${pvSlotHtml('dvd')}
    </div>` : ''}
    ${ghs.length ? `<div class="curr-shelf" data-tier="3">
      <div class="curr-shelf-label"><b>${tier()}</b><span>工程卡带架 · GitHub ROM</span><small>${ghs.length}</small></div>
      <div class="curr-roms">${ghs.map((m, i) => renderGhBoxHtml(m, i)).join('')}</div>
      ${pvSlotHtml('gh')}
    </div>` : ''}
    ${tapes.length ? `<div class="curr-shelf" data-tier="4">
      <div class="curr-shelf-label"><b>${tier()}</b><span>在线语料与工具 · Corpus</span><small>${tapes.length}</small></div>
      <div class="curr-tapes">${tapes.map(renderTapeHtml).join('')}</div>
      ${pvSlotHtml('tape')}
    </div>` : ''}
    <details class="curr-shelf curr-dropped" data-tier="5" ${S.droppedOpen ? 'open' : ''}>
      <summary class="curr-shelf-label"><b>已剔除</b><span>Dropped · ${dropped.length} 项</span><small class="curr-dropped-arrow">▸</small></summary>
      ${dropped.length ? `<div class="curr-dropped-list">${dropped.map(m => `
        <div class="curr-dropped-item" data-mid="${esc(m.id)}">
          <b>${esc(m.id)}</b><span class="curr-tape-type">${esc(MAT_TYPE_LABEL[m.type] || m.type)}</span>
          <span class="curr-dropped-title" title="${esc(m.title || '')}">${esc(m.title || '')}</span>
          ${m.reason ? `<small title="${esc(m.reason)}">${esc(m.reason)}</small>` : '<small></small>'}
          ${(m.type === 'video' || m.type === 'github') ? `<button type="button" class="curr-pv-btn curr-pv-mini" data-mid="${esc(m.id)}">预览 ▸</button>` : '<span></span>'}
          ${matActions(m)}
        </div>`).join('')}</div>` : '<p class="curr-shelf-empty">没有被剔除的馆藏</p>'}
      ${pvSlotHtml('drop')}
    </details>
    <input type="file" id="curr-slot-file" accept=".pdf,.txt,.md" hidden>
  </section>`;
}
function pvSlotHtml(key) {
  return S.pv && S.pvMode === 'dock' && pvDockKey(pvMat() || {}) === key ? '<div class="curr-pv-slot"></div>' : '';
}
function pvMat() {
  if (!S.pv) return null;
  if (S.pv.kind === 'syl') return S.project ? sylRefFile(S.project, S.pv.mid) : null;
  return (S.project?.materials || []).find(m => m.id === S.pv.mid) || null;
}

// ── 通用预览载体（原地展台 / 居中弹窗）
function openPv(mid, kind) {
  const p = S.project;
  if (!p) return;
  const m = (p.materials || []).find(x => x.id === mid);
  if (!m) return;
  const same = S.pv && S.pv.mid === mid && S.pv.kind === kind;
  if (same) { closePv(); return; }
  S.pv = { pid: p.id, mid, kind, loading: kind !== 'book', err: '', pick: null, mediaIdx: 0, imgIdx: 0, nonce: 0 };
  renderV02();
  if (kind === 'book') return;
  const url = safeHttp(m.url);
  if (!url) { S.pv.loading = false; S.pv.err = '该馆藏没有可预览的公开链接。'; renderV02(); return; }
  const token = S.pv;
  getPreview(kind, url).then(pv => {
    if (S.pv !== token) return;
    S.pv.loading = false;
    S.pv.data = pv;
    S.pv.pick = pickPlay(pv);
    renderV02();
  }).catch(err => {
    if (S.pv !== token) return;
    S.pv.loading = false;
    S.pv.err = err.message || '预览失败';
    renderV02();
  });
}
function closePv() { S.pv = null; renderV02(); }

// 随机抽段：返回 { videoId, idx, total, startSec, duration, title }
function pickPlay(pv, prev) {
  if (!pv) return null;
  if (pv.kind === 'youtube_video' && pv.videoId) {
    const d = Number(pv.durationSeconds) || 0;
    const start = d > 60 ? randInt(Math.floor(d * 0.15), Math.floor(d * 0.75)) : randInt(90, 480);
    return { videoId: pv.videoId, startSec: start, duration: d, title: pv.title || '', idx: 0, total: 1 };
  }
  if (pv.kind === 'youtube_playlist' && !pv.videos?.length) return null;  // 上游未返回真实讲次：不虚构播放器
  if (pv.kind === 'youtube_playlist' && pv.videos?.length) {
    const n = pv.videos.length;
    let i = randInt(0, n - 1);
    if (prev && n > 1 && i === prev.idx) i = (i + 1 + randInt(0, n - 2)) % n;
    const v = pv.videos[i];
    const d = Number(v.durationSeconds) || 0;
    const start = d > 60 ? randInt(Math.floor(d * 0.15), Math.floor(d * 0.75)) : randInt(120, 900);
    return { videoId: v.videoId, startSec: start, duration: d, title: v.title || `第 ${i + 1} 讲`, idx: i, total: n };
  }
  if (pv.kind === 'external_videos' && pv.videos?.length) {
    const n = pv.videos.length;
    let i = randInt(0, n - 1);
    if (prev && n > 1 && i === prev.idx) i = (i + 1 + randInt(0, n - 2)) % n;
    const v = pv.videos[i];
    return { videoId: v.videoId, startSec: randInt(90, 480), duration: Number(v.durationSeconds) || 0, title: v.title || `片段 ${i + 1}`, idx: i, total: n };
  }
  if (pv.kind === 'vimeo' && pv.videoId) return { vimeo: pv.videoId, startSec: 0, duration: Number(pv.durationSeconds) || 0, title: pv.title || '', idx: 0, total: 1 };
  if (pv.kind === 'direct_video' && pv.videoUrls?.length) {
    const i = prev && pv.videoUrls.length > 1 ? (prev.idx + 1) % pv.videoUrls.length : 0;
    return { direct: safeHttp(pv.videoUrls[i]), startSec: 0, duration: 0, title: pv.title || '', idx: i, total: pv.videoUrls.length };
  }
  return null;
}
function ytEmbed(videoId, startSec) {
  return `https://www.youtube-nocookie.com/embed/${encodeURIComponent(videoId)}?start=${Math.max(0, Math.round(startSec || 0))}&autoplay=1&rel=0`;
}

function pvHeadHtml(m, title, sub, idLabel) {
  const url = safeHttp(m.url);
  return `<header class="curr-pv-head">
    <span class="curr-pv-id">${esc(idLabel || m.id)}</span>
    <div class="curr-pv-heads"><b>${esc(title)}</b>${sub ? `<small>${esc(sub)}</small>` : ''}</div>
    ${m._ref ? '' : m.status === 'dropped'
      ? `<button type="button" class="curr-mat-act curr-pv-keep" data-act="restore" data-mid="${esc(m.id)}">恢复保留</button>`
      : `<button type="button" class="curr-mat-act curr-mat-drop curr-pv-keep" data-act="drop" data-mid="${esc(m.id)}">剔除</button>`}
    ${url ? `<a class="curr-pv-link" href="${esc(url)}" target="_blank" rel="noopener">原链接 ↗</a>` : ''}
    <button type="button" class="curr-pv-close" id="curr-pv-close" aria-label="关闭预览">×</button>
  </header>`;
}

// 《借阅展开卡》
function pvBookHtml(m) {
  const slot = m.status === 'need_upload';
  const sp = matSpine(m);
  const [who, pub] = splitSource(m.source);
  const url = safeHttp(m.url);
  return `${pvHeadHtml(m, '借阅展开卡 · Loan Card', MAT_TYPE_LABEL[m.type] || m.type)}
  <div class="curr-pv-body curr-loan">
    <div class="curr-loan-cover" ${slot ? 'data-drop="1"' : ''} data-mid="${esc(m.id)}">${coverFaceHtml(m, true)}</div>
    <div class="curr-loan-info">
      <span class="curr-book-flag" data-k="${sp.k}">${esc(sp.t)}</span>
      <h4>${esc(m.title || '')}</h4>
      <dl class="curr-loan-dl">
        <div><dt>作者</dt><dd>${esc(who || '—')}</dd></div>
        <div><dt>来源</dt><dd>${esc(pub || '—')}</dd></div>
        <div><dt>状态</dt><dd>${esc(MAT_STATUS_LABEL[m.status] || m.status)}${m.levelTag ? ` · ${esc(m.levelTag)}` : ''}${m.hasSolutions ? ' · 含解析' : ''}</dd></div>
        ${(m.probeStatus || m.evidencePack || m.assetId) ? `<div><dt>核验</dt><dd>${esc(m.probeStatus || '已入库')}${m.evidencePack ? ' · Evidence Pack 本机快照' : (m.assetId ? ` · ${esc(String(m.assetId).slice(0, 12))}` : '')}</dd></div>` : ''}
      </dl>
      ${m.tocDigest ? `<p class="curr-loan-note"><b>目录摘要</b> ${esc(m.tocDigest)}</p>` : ''}
      ${m.reason ? `<p class="curr-loan-reason"><b>群研评语</b>${esc(m.reason)}</p>` : ''}
      ${m.uploaded ? `<p class="curr-loan-note">已挂接本地文件 ${esc(m.fileName || '')}${m.uploadNote ? ` · ${esc(m.uploadNote)}` : ''}</p>` : ''}
      ${url ? `<a class="curr-loan-url" href="${esc(url)}" target="_blank" rel="noopener">${esc(url.replace(/^https?:\/\//, ''))} ↗</a>` : ''}
      ${m.landingUrl && m.landingUrl !== url ? `<a class="curr-loan-url" href="${esc(safeHttp(m.landingUrl))}" target="_blank" rel="noopener">着陆页：${esc(m.landingUrl.replace(/^https?:\/\//, ''))} ↗</a>` : ''}
      <div class="curr-loan-acts">
        ${slot ? `<button type="button" class="curr-slot-btn" data-mid="${esc(m.id)}">放入本地 PDF</button>` : ''}
        ${!m.uploaded ? `<button type="button" class="curr-mat-audit" data-audit-mid="${esc(m.id)}">复检深挖</button>` : ''}
        ${m.status === 'dropped'
          ? `<button type="button" class="curr-mat-act" data-act="restore" data-mid="${esc(m.id)}">保留</button>`
          : `<button type="button" class="curr-mat-act curr-mat-drop" data-act="drop" data-mid="${esc(m.id)}">剔除</button>`}
      </div>
      <div class="curr-loan-drop" data-drop="1" data-mid="${esc(m.id)}">拖放 PDF / TXT 到此处直接入库</div>
    </div>
  </div>`;
}

function chapterPillsHtml(pv, cur) {
  const ch = (pv.chapters || []).filter(c => Number.isFinite(Number(c.startSeconds)));
  if (!ch.length) return '';
  return `<div class="curr-pv-strip" data-kind="chapters">${ch.map(c => `
    <button type="button" class="curr-chip" data-sec="${Math.max(0, Math.round(c.startSeconds))}" data-on="${Math.abs(cur - c.startSeconds) < 2 ? 1 : 0}" title="${esc(c.title || '')}">
      <b>${fmtClock(c.startSeconds)}</b><span>${esc(c.title || '')}</span>
    </button>`).join('')}</div>`;
}
function lectureStripHtml(pv, pick) {
  const vs = (pv.videos || []).slice(0, 12);
  if (!vs.length) return '';
  return `<div class="curr-pv-strip" data-kind="lectures">${vs.map((v, i) => `
    <button type="button" class="curr-film" data-lec="${i}" data-on="${pick?.idx === i ? 1 : 0}" title="${esc(v.title || '')}">
      ${safeHttp(v.thumbnail) ? `<img src="${esc(v.thumbnail)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : '<i></i>'}
      <b>${String(i + 1).padStart(2, '0')}</b>
    </button>`).join('')}${pv.videos.length > 12 ? `<span class="curr-film-more">+${pv.videos.length - 12}</span>` : ''}</div>`;
}

function pvVideoHtml(m) {
  const st = S.pv;
  const head = pvHeadHtml(m, '莱茵试看监视器 · Preview Monitor', m.title || '');
  if (st.loading) return `${head}<div class="curr-pv-body curr-pv-wait"><i class="curr-loading"></i>正在真实抓取视频元信息…</div>`;
  if (st.err) return `${head}<div class="curr-pv-body curr-pv-wait" data-err="1">预览失败：${esc(st.err)}</div>`;
  const pv = st.data || {};
  const pick = st.pick;
  if (!pick) {
    const thumb = safeHttp(pv.thumbnail);
    const thin = pv.kind === 'youtube_playlist';   // 上游暂未吐出真实讲次
    return `${head}<div class="curr-pv-body curr-pv-ext">
      ${thumb ? `<img class="curr-pv-extthumb" src="${esc(thumb)}" alt="" referrerpolicy="no-referrer">` : ''}
      <div class="curr-pv-extinfo">
        <span class="curr-pv-tag">${thin ? '播放列表讲次暂不可读 · PLAYLIST' : '站外课程预览 · EXTERNAL PAGE'}</span>
        <h4>${esc(pv.title || m.title || '')}</h4>
        ${pv.author ? `<small>${esc(pv.author)}</small>` : ''}
        ${pv.description ? `<p>${esc(pv.description)}</p>` : ''}
        ${pv.note ? `<p class="curr-pv-note">${esc(pv.note)}</p>` : ''}
        ${thin ? '<p class="curr-pv-note">YouTube 本次未返回该播放列表的真实讲次清单（通常为上游限流），因此不虚构任何讲次或时间码。稍后重新点开即可随机抽讲试看。</p>' : ''}
        ${safeHttp(pv.url || m.url) ? `<a class="curr-pv-go" href="${esc(safeHttp(pv.url || m.url))}" target="_blank" rel="noopener">前往原页观看 ↗</a>` : ''}
      </div>
    </div>`;
  }
  const code = pick.total > 1
    ? `随机抽查 · 第 ${pick.idx + 1} / ${pick.total} 讲 · ${fmtClock(pick.startSec)}`
    : `随机高光 · ${fmtClock(pick.startSec)}${pick.duration ? ` / ${fmtClock(pick.duration)}` : ''}`;
  let player;
  if (pick.direct) {
    player = `<video class="curr-pv-video" src="${esc(pick.direct)}" controls autoplay muted playsinline></video>`;
  } else if (pick.vimeo) {
    player = `<iframe class="curr-pv-frame" src="https://player.vimeo.com/video/${esc(pick.vimeo)}?autoplay=1" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen title="Vimeo 预览"></iframe>`;
  } else {
    player = `<iframe class="curr-pv-frame" src="${esc(ytEmbed(pick.videoId, pick.startSec))}" allow="autoplay; encrypted-media; picture-in-picture" allowfullscreen title="高光试看"></iframe>`;
  }
  return `${head}
  <div class="curr-pv-bar">
    <span class="curr-pv-code">${esc(code)}</span>
    ${pick.title ? `<span class="curr-pv-sub">${esc(pick.title)}</span>` : ''}
    <button type="button" class="curr-dice" id="curr-pv-dice">🎲 换一段试看</button>
  </div>
  <div class="curr-pv-body curr-pv-stage">${player}</div>
  ${pick.total > 1 ? lectureStripHtml(pv, pick) : chapterPillsHtml(pv, pick.startSec)}`;
}

function pvGithubHtml(m) {
  const st = S.pv;
  const [owner, repo] = ghSlug(m);
  const head = pvHeadHtml(m, '卡带读取台 · Repository Preview', `${owner}${owner ? '/' : ''}${repo}`, `ROM READER · ${m.id}`);
  if (st.loading) return `${head}<div class="curr-pv-body curr-pv-wait"><i class="curr-loading"></i>正在真实读取 GitHub 仓库…</div>`;
  if (st.err) return `${head}<div class="curr-pv-body curr-pv-wait" data-err="1">预览失败：${esc(st.err)}</div>`;
  const pv = st.data || {};
  const url = safeHttp(pv.htmlUrl || m.url);
  const thinGh = pv.stars == null && !(pv.tree || []).length && !pv.language;
  if (pv.rateLimited || thinGh) {
    return `${head}<div class="curr-pv-body curr-pv-wait" data-err="1">
      GitHub API 当前限流，未能读取完整仓库信息（本次不虚构任何数据）。
      ${url ? `<a class="curr-pv-go" href="${esc(url)}" target="_blank" rel="noopener">在 GitHub 打开 ↗</a>` : ''}
    </div>`;
  }
  const vids = (pv.videos || []).filter(v => safeHttp(v.url) || safeHttp(v.embedUrl));
  const imgs = (pv.images || []).filter(i => safeHttp(i.url));
  let media = '';
  if (vids.length) {
    const v = vids[Math.min(st.mediaIdx, vids.length - 1)];
    const emb = safeHttp(v.embedUrl);
    media = `<div class="curr-gh-media">
      <span class="curr-pv-tag" data-k="promo">PROMO VIDEO</span>
      ${v.kind === 'mp4' && !emb
        ? `<video class="curr-pv-video" src="${esc(safeHttp(v.url))}" controls autoplay muted playsinline></video>`
        : `<iframe class="curr-pv-frame" src="${esc(emb || safeHttp(v.url))}" allow="autoplay; encrypted-media; picture-in-picture" allowfullscreen title="仓库宣传片"></iframe>`}
      ${vids.length > 1 ? `<div class="curr-pv-strip" data-kind="media">${vids.map((x, i) =>
        `<button type="button" class="curr-chip" data-media="${i}" data-on="${i === st.mediaIdx ? 1 : 0}"><b>${String(i + 1).padStart(2, '0')}</b><span>${esc(x.label || x.kind)}</span></button>`).join('')}</div>` : ''}
    </div>`;
  } else if (imgs.length) {
    const im = imgs[Math.min(st.imgIdx, imgs.length - 1)];
    media = `<div class="curr-gh-media">
      <span class="curr-pv-tag" data-k="shot">${im.isGif ? 'DEMO GIF' : 'SCREENSHOT'}</span>
      <img class="curr-gh-shot" src="${esc(safeHttp(im.url))}" alt="${esc(im.alt || '')}" referrerpolicy="no-referrer">
      ${imgs.length > 1 ? `<div class="curr-pv-strip" data-kind="imgs">${imgs.map((x, i) =>
        `<button type="button" class="curr-film" data-img="${i}" data-on="${i === st.imgIdx ? 1 : 0}"><img src="${esc(safeHttp(x.url))}" alt="" loading="lazy" referrerpolicy="no-referrer"><b>${String(i + 1).padStart(2, '0')}</b></button>`).join('')}</div>` : ''}
    </div>`;
  }
  const gauges = [
    ['★ Stars', pv.stars ?? '—'], ['Forks', pv.forks ?? '—'],
    ['主语言', pv.language || '—'], ['License', pv.license || '未声明'],
    ['最近更新', fmtDate(pv.updatedAt)], ['默认分支', pv.branch || '—'],
  ];
  const tree = (pv.tree || []);
  return `${head}
  <div class="curr-pv-body curr-gh">
    ${media}
    <div class="curr-gh-gauges">${gauges.map(([k, val]) => `<span class="curr-gh-g"><small>${esc(k)}</small><b>${esc(String(val))}</b></span>`).join('')}</div>
    ${pv.description ? `<p class="curr-gh-desc">${esc(pv.description)}</p>` : ''}
    ${(pv.topics || []).length ? `<div class="curr-gh-topics">${pv.topics.slice(0, 10).map(t => `<span>${esc(t)}</span>`).join('')}</div>` : ''}
    <div class="curr-gh-cols">
      <div class="curr-gh-tree">
        <b class="curr-gh-colhead">顶层目录 · ${tree.length} 项</b>
        ${tree.length ? tree.map(t => `<div class="curr-gh-node" data-t="${t.type === 'dir' ? 'dir' : 'file'}" data-learn="${LEARN_RE.test(t.name) ? 1 : 0}">
          <i></i><span title="${esc(t.path || t.name)}">${esc(t.name)}</span>${t.type !== 'dir' && t.size ? `<small>${Math.max(1, Math.round(t.size / 1024))}K</small>` : ''}
        </div>`).join('') : '<p class="curr-shelf-empty">未读取到目录</p>'}
      </div>
      <div class="curr-gh-readme">
        <b class="curr-gh-colhead">README 精华摘录</b>
        ${pv.readmeExcerpt ? `<div class="curr-gh-md">${mdToHtml(pv.readmeExcerpt)}</div>` : '<p class="curr-shelf-empty">该仓库未提供 README</p>'}
      </div>
    </div>
    <div class="curr-gh-foot">
      ${safeHttp(pv.homepage) ? `<a href="${esc(safeHttp(pv.homepage))}" target="_blank" rel="noopener">项目主页 ↗</a>` : ''}
      ${url ? `<a href="${esc(url)}" target="_blank" rel="noopener">在 GitHub 打开 ↗</a>` : ''}
    </div>
  </div>`;
}

function pvInnerHtml(m) {
  if (S.pv.kind === 'syl') return pvSylHtml(m);
  if (S.pv.kind === 'book') return pvBookHtml(m);
  if (S.pv.kind === 'github') return pvGithubHtml(m);
  return pvVideoHtml(m);
}

// 预览面板挂载：dock → 就近展台；modal → 居中弹窗
function mountPv(v, p) {
  const prev = $('#curr-pv-modal');
  const m = pvMat();
  if (!S.pv || !m) { if (prev) prev.remove(); return; }
  const html = pvInnerHtml(m);
  if (S.pvMode === 'dock') {
    if (prev) prev.remove();
    const slot = $('.curr-pv-slot', v);
    if (!slot) return;
    const panel = el('div', 'curr-pv curr-pv-dock', html);
    panel.dataset.kind = S.pv.kind;
    slot.replaceWith(panel);
    bindPv(panel, p, m);
    panel.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    return;
  }
  let host = prev;
  if (!host) {
    host = el('div', 'curr-pv-overlay');
    host.id = 'curr-pv-modal';
    host.innerHTML = '<div class="curr-pv curr-pv-modalbox" role="dialog" aria-modal="true" aria-label="馆藏预览"></div>';
    $('#curr-mainview')?.appendChild(host);
    host.addEventListener('mousedown', e => { if (e.target === host) closePv(); });
  }
  const box = $('.curr-pv', host);
  box.dataset.kind = S.pv.kind;
  box.innerHTML = html;
  bindPv(box, p, m);
}

function bindPv(root, p, m) {
  $('#curr-pv-close', root)?.addEventListener('click', closePv);
  $$('[data-pvmode]', root).forEach(b => b.addEventListener('click', () => setPvMode(b.dataset.pvmode)));
  $$('.curr-mat-act', root).forEach(b => b.addEventListener('click', () => matStatusAction(p, b)));
  $$('[data-audit-mid]', root).forEach(b => b.addEventListener('click', async () => {
    const mid = b.dataset.auditMid;
    if (!mid) return;
    b.disabled = true;
    try {
      const r = await api('POST', `/api/projects/${p.id}/scout/audit`, { materialIds: [mid] });
      if (r.project) S.project = r.project;
      closePv();
      startSwarmPolling();
      renderV02();
      toast(`已对 ${mid} 发起复检与 1-hop 深挖`, 'ok');
    } catch (err) {
      b.disabled = false;
      toast(`复检失败：${err.message}`, 'error');
    }
  }));
  $$('.curr-slot-btn', root).forEach(b => b.addEventListener('click', () => {
    LIB.slotTarget = b.dataset.mid;
    const fi = $('#curr-slot-file');
    if (fi) { fi.value = ''; fi.click(); }
  }));
  bindDropTargets(root, p);
  $('#curr-pv-dice', root)?.addEventListener('click', () => {
    if (!S.pv?.data) return;
    S.pv.pick = pickPlay(S.pv.data, S.pv.pick);
    renderV02();
  });
  $$('[data-sec]', root).forEach(b => b.addEventListener('click', () => {
    if (!S.pv?.pick) return;
    S.pv.pick = { ...S.pv.pick, startSec: Number(b.dataset.sec) || 0 };
    renderV02();
  }));
  $$('[data-lec]', root).forEach(b => b.addEventListener('click', () => {
    const pv = S.pv?.data;
    const i = Number(b.dataset.lec);
    const vd = pv?.videos?.[i];
    if (!vd) return;
    const d = Number(vd.durationSeconds) || 0;
    S.pv.pick = {
      videoId: vd.videoId,
      startSec: d > 60 ? randInt(Math.floor(d * 0.15), Math.floor(d * 0.75)) : randInt(120, 900),
      duration: d, title: vd.title || `第 ${i + 1} 讲`, idx: i, total: pv.videos.length,
    };
    renderV02();
  }));
  $$('[data-media]', root).forEach(b => b.addEventListener('click', () => { S.pv.mediaIdx = Number(b.dataset.media) || 0; renderV02(); }));
  $$('[data-img]', root).forEach(b => b.addEventListener('click', () => { S.pv.imgIdx = Number(b.dataset.img) || 0; renderV02(); }));
}

function setPvMode(mode) {
  if (S.pvMode === mode) return;
  S.pvMode = mode;
  renderV02();
}

async function matStatusAction(p, b) {
  const m = (p.materials || []).find(x => x.id === b.dataset.mid);
  if (!m) return;
  const status = b.dataset.act === 'drop' ? 'dropped' : (m.needsUpload && !m.uploaded && !m.url ? 'need_upload' : 'kept');
  b.disabled = true;
  try {
    const r = await api('PATCH', `/api/projects/${p.id}/materials/${encodeURIComponent(m.id)}`, { status });
    S.project = r.project;
    renderV02();
    toast(`${m.id} 已${status === 'dropped' ? '剔除' : '恢复'}`, 'ok');
  } catch (err) { toast(`操作失败：${err.message}`, 'error'); b.disabled = false; }
}

function bindDropTargets(root, p) {
  $$('[data-drop="1"]', root).forEach(card => {
    card.addEventListener('dragover', e => { e.preventDefault(); card.dataset.drag = '1'; });
    card.addEventListener('dragleave', () => { delete card.dataset.drag; });
    card.addEventListener('drop', e => {
      e.preventDefault();
      delete card.dataset.drag;
      const f = e.dataTransfer?.files?.[0];
      if (f) handleUpload(f, p, card.dataset.mid);
    });
  });
}

function bindLibrary(v, p) {
  $$('.curr-matfilter [data-mt]', v).forEach(b => b.addEventListener('click', () => { S.matType = b.dataset.mt; renderV02(); }));
  $$('[data-libmode]', v).forEach(b => b.addEventListener('click', () => {
    if (S.libMode === b.dataset.libmode) return;
    S.libMode = b.dataset.libmode;
    renderV02();
  }));
  $$('.curr-libseg [data-pvmode]', v).forEach(b => b.addEventListener('click', () => setPvMode(b.dataset.pvmode)));
  const det = $('.curr-dropped', v);
  det?.addEventListener('toggle', () => { S.droppedOpen = det.open; });
  $$('.curr-mat-act', v).forEach(b => b.addEventListener('click', async (e) => { e.stopPropagation(); await matStatusAction(p, b); }));
  $$('.curr-spine, .curr-face', v).forEach(b => b.addEventListener('click', e => {
    if (e.target.closest('.curr-mat-act, .curr-slot-btn')) return;
    openPv(b.dataset.mid, 'book');
  }));
  $$('.curr-book', v).forEach(c => c.addEventListener('click', e => {
    if (e.target.closest('.curr-mat-act, .curr-slot-btn, a')) return;
    openPv(c.dataset.mid, 'book');
  }));
  $$('.curr-dvd-open', v).forEach(b => b.addEventListener('click', () => openPv(b.dataset.mid, 'video')));
  $$('.curr-rom', v).forEach(c => {
    c.addEventListener('click', e => {
      if (e.target.closest('.curr-mat-act, .curr-pv-btn')) return;
      openPv(c.dataset.mid, 'github');
    });
    c.addEventListener('keydown', e => {
      if (e.target !== c || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      openPv(c.dataset.mid, 'github');
    });
  });
  $$('.curr-pv-btn', v).forEach(b => b.addEventListener('click', e => {
    e.stopPropagation();
    const m = (p.materials || []).find(x => x.id === b.dataset.mid);
    openPv(b.dataset.mid, m?.type === 'video' ? 'video' : 'github');
  }));
  const slotFile = $('#curr-slot-file', v);
  $$('.curr-slot-btn', v).forEach(b => b.addEventListener('click', (e) => {
    e.stopPropagation();
    LIB.slotTarget = b.dataset.mid;
    if (slotFile) { slotFile.value = ''; slotFile.click(); }
  }));
  slotFile?.addEventListener('change', () => {
    if (slotFile.files[0] && LIB.slotTarget) handleUpload(slotFile.files[0], p, LIB.slotTarget);
  });
  bindDropTargets(v, p);
  mountPv(v, p);
  backfillDvdPreviews(p);
  backfillRomPreviews(p);
}

// ROM 卡带 Stars / 语言 / 宣传片标静默回填（每个仓库每次会话只尝试一次）
const ROM_TRIED = new Set();
function backfillRomPreviews(p) {
  const pending = (p.materials || []).filter(m => m.type === 'github' && m.status !== 'dropped'
    && safeHttp(m.url) && !cachedPreview('github', safeHttp(m.url)) && !ROM_TRIED.has(safeHttp(m.url)));
  if (!pending.length) return;
  pending.forEach(m => ROM_TRIED.add(safeHttp(m.url)));
  const pid = p.id;
  Promise.allSettled(pending.map(m => getPreview('github', safeHttp(m.url)))).then(rs => {
    if (S.step === 2 && S.project?.id === pid && rs.some(r => r.status === 'fulfilled')) renderV02();
  });
}

// DVD 架真实缩略图 / 讲次徽标静默回填
function backfillDvdPreviews(p) {
  const pending = (p.materials || []).filter(m => m.type === 'video' && m.status !== 'dropped'
    && safeHttp(m.url) && !cachedPreview('video', safeHttp(m.url)) && !ytIdFromUrl(m.url));
  if (!pending.length) return;
  const pid = p.id;
  Promise.allSettled(pending.map(m => getPreview('video', safeHttp(m.url)))).then(rs => {
    if (S.step === 2 && S.project?.id === pid && rs.some(r => r.status === 'fulfilled')) renderV02();
  });
}

function renderGaugePanelHtml(kept, needUpload, dropped, all) {
  const total = all.length || 1;
  const kPct = Math.round((kept.length / total) * 100);
  const uPct = Math.round((needUpload.length / total) * 100);
  const dPct = Math.round((dropped.length / total) * 100);
  return `
    <div class="curr-gauge-panel">
      <h4>材料池就绪度</h4>
      <div class="curr-gauge-row" data-s="kept"><i></i>已保留 (kept)<b>${kept.length}</b></div>
      <div class="curr-gauge-row" data-s="need_upload"><i></i>空书槽待放入<b>${needUpload.length}</b></div>
      <div class="curr-gauge-row" data-s="dropped"><i></i>已剔除 (dropped)<b>${dropped.length}</b></div>
      <div class="curr-gauge-bar">
        <span class="curr-gb-k" style="width:${kPct}%"></span>
        <span class="curr-gb-u" style="width:${uPct}%"></span>
        <span class="curr-gb-d" style="width:${dPct}%"></span>
      </div>
    </div>`;
}

function renderUploadZoneHtml() {
  return `
    <div class="curr-upload-zone" id="curr-upload-zone" role="button" tabindex="0">
      <strong>导入新的本地书摘</strong>
      <small>拖拽或点击 · TXT / MD / PDF（≤ 40 MB）<br>需自备教材请直接拖到对应空书槽</small>
      <input type="file" id="curr-upload-file" accept=".txt,.md,.pdf">
    </div>
    <div class="curr-upload-list" id="curr-upload-list"></div>`;
}

function bindUploadZone(v, p) {
  const zone = $('#curr-upload-zone', v);
  const fileIn = $('#curr-upload-file', v);
  if (!zone || !fileIn) return;
  zone.addEventListener('click', () => fileIn.click());
  zone.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileIn.click(); } });
  zone.addEventListener('dragover', e => { e.preventDefault(); zone.dataset.drag = '1'; });
  zone.addEventListener('dragleave', () => delete zone.dataset.drag);
  zone.addEventListener('drop', e => { e.preventDefault(); delete zone.dataset.drag; handleUpload(e.dataTransfer.files[0], p); });
  fileIn.addEventListener('change', () => { if (fileIn.files[0]) handleUpload(fileIn.files[0], p); });
}

async function handleUpload(file, p, materialId) {
  if (!file) return;
  const ext = (file.name.match(/\.[^.]+$/)?.[0] || '').toLowerCase();
  if (!['.pdf', '.txt', '.md', '.markdown'].includes(ext)) { toast('仅支持 PDF / TXT / MD', 'error'); return; }
  if (file.size > 40 * 1024 * 1024) { toast('文件超过 40 MB', 'error'); return; }
  const card = materialId ? $(`[data-mid="${CSS.escape(materialId)}"][data-drop="1"]`) : null;
  if (card) card.dataset.busy = '1';
  const list = $('#curr-upload-list');
  const item = el('div', 'curr-upload-item', `<i class="curr-loading"></i>${esc(file.name)}${materialId ? ` → ${esc(materialId)}` : ''}`);
  list?.appendChild(item);
  try {
    const body = { filename: file.name };
    if (materialId) body.materialId = materialId;
    if (ext === '.pdf') body.base64 = await readFileDataUrl(file);
    else body.text = await readFileText(file);
    const r = await api('POST', `/api/projects/${p.id}/materials/upload`, body);
    S.project = r.project;
    toast(`${file.name} 已${materialId ? `放入 ${materialId}` : '导入'} · ${r.upload?.note || ''}`, 'ok');
    if (S.step === 2) renderV02();
    $('#curr-upload-list')?.appendChild(el('div', 'curr-upload-item', `<i></i>${esc(file.name)} · ${esc(r.upload?.id || '')} 已上架`));
  } catch (e) {
    if (card) delete card.dataset.busy;
    item.innerHTML = `<i class="curr-err"></i>${esc(file.name)} · 失败：${esc(e.message)}`;
    toast(`上传失败：${e.message}`, 'error');
  }
}

function readFileDataUrl(file) {
  return new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(fr.result);
    fr.onerror = () => rej(new Error('文件读取失败'));
    fr.readAsDataURL(file);
  });
}

// 02 顶部 · 莱茵群研终审电报
function renderWireHtml(p) {
  const sum = p.scout?.summary;
  if (!sum) return '';
  const sw = p.scout?.swarm || {};
  const tag = String(sw.runId || '').replace(/[^a-z0-9]/gi, '').slice(-4).toUpperCase() || '0001';
  const n = sw.membersCount || 0;
  return `<section class="curr-wire" aria-label="群研终审综合结论">
    <header class="curr-wire-head"><b>■ WIRE DEBRIEF // 群研终审综合结论</b><span>SWARM-${esc(tag)} · VERIFIED · 0 FABRICATED</span></header>
    <div class="curr-wire-body">
      <i class="curr-wire-sig" aria-hidden="true"></i>
      <div class="curr-wire-text">
        <small class="curr-wire-ref">FROM: RHINE SWARM · TO: CURRICULUM BUREAU${p.scout?.at ? ` · ${esc(fmtDate(p.scout.at))}` : ''}</small>
        <p>${esc(sum)}</p>
      </div>
      ${sealSvg('curr-wire-seal', `CONSENSUS VERIFIED · ${n ? `${n} AGENTS` : 'SWARM'} · `, 'check')}
    </div>
    <footer class="curr-wire-foot">
      <span>DISTRIBUTION: CURRICULUM BUREAU</span>
      <span class="curr-wire-stats">ROUND ${sw.round || 0} · EVID ${sw.evidenceCount || 0} · CLAIMS ${sw.claimsCount || 0}</span>
      <i class="curr-wire-bar" aria-hidden="true"></i>
    </footer>
  </section>`;
}

const SEATS = [
  { code: 'ARCHITECT', sig: 'ARCH-01', stamp: 'ENDORSED', re: /课程|设计|教学/,
    svg: '<path d="M2.5 11.5 11.5 2.5l2 2-9 9Z"/><path d="M5 9l1.2 1.2M6.8 7.2l1.2 1.2M8.6 5.4l1.2 1.2M10.4 3.6l1.2 1.2"/>' },
  { code: 'FELLOW', sig: 'FELLOW-02', stamp: 'VERIFIED', re: /学科|专家|领域/,
    svg: '<path d="M3 1.8h6l2.6 2.6v5"/><path d="M3 1.8v12.4h5"/><path d="M5 6h4.5M5 8.4h3"/><path d="m8.8 12.2 1.6 1.6 3-3.4"/>' },
  { code: 'LEARNER', sig: 'FIELD-03', stamp: 'CONFIRMED', re: /学习|学生|学员/,
    svg: '<circle cx="3.2" cy="12.6" r="1.4"/><circle cx="12.8" cy="3.4" r="1.4"/><path d="M4.4 11.6c2.2-.4 1.4-3.6 3.8-4.2 2.2-.6 2-2.4 3.4-3.2" stroke-dasharray="1.6 1.4"/><path d="M1.5 8h2M2.5 7v2M12.5 11.5h2M13.5 10.5v2"/>' },
];
function seatOf(ps, i, used) {
  let k = SEATS.findIndex((st, j) => !used.has(j) && st.re.test(ps.name || ''));
  if (k < 0) k = [0, 1, 2].find(j => !used.has(j) && j >= i % 3) ?? [0, 1, 2].find(j => !used.has(j)) ?? i % 3;
  used.add(k);
  return k;
}
// 02 顶部 · 三席专家会签审阅单
function renderPerspHtml(p) {
  const persp = p.scout?.perspectives || [];
  if (!persp.length) return '';
  const used = new Set();
  return `<section><div class="curr-sec-head"><b>三席专家会签审阅单 · 3-SEAT EXPERT SIGN-OFF</b><span class="curr-sep"></span><small>${persp.length} 席会签</small></div>
    <div class="curr-persp">${persp.map((ps, i) => {
      const k = seatOf(ps, i, used), st = SEATS[k], no = String(k + 1).padStart(2, '0');
      return `
      <article class="curr-persp-card curr-seat" data-seat="${k + 1}">
        <div class="curr-seat-band"><b>SEAT-${no} // ${st.code}</b><em>${String(i + 1).padStart(2, '0')} / ${String(persp.length).padStart(2, '0')}</em></div>
        <i class="curr-seat-punch" aria-hidden="true"></i>
        <header><svg class="curr-seat-ico" viewBox="0 0 16 16" aria-hidden="true">${st.svg}</svg><b>${esc(ps.name || '专家')}</b></header>
        <p>${esc(ps.note || '')}</p>
        <footer><span>SIGNED · ${st.sig}</span><em>${st.stamp}</em></footer>
      </article>`;
    }).join('')}</div></section>`;
}

function readFileText(file) {
  return new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(fr.result);
    fr.onerror = () => rej(new Error('文件读取失败'));
    fr.readAsText(file, 'utf-8');
  });
}

// 群研轮询
function startSwarmPolling() {
  stopSwarmPolling();
  S.swarmPollTimer = setInterval(async () => {
    if (!S.project?.id) { stopSwarmPolling(); return; }
    const sc = S.project?.scout;
    if (!sc || !['running', 'normalizing'].includes(sc.status)) { stopSwarmPolling(); return; }
    const prevStatus = sc.status;
    try {
      const r = await api('GET', `/api/projects/${S.project.id}`);
      S.project = r.project;
      if (S.step === 2) renderV02();
      else if (['running', 'normalizing'].includes(prevStatus) && S.project?.scout?.status === 'done') {
        toast('定向补件已完成，已自动挂载到藏书与当前单元', 'ok');
      }
    } catch { /* 静默 */ }
  }, 2500);
}
function stopSwarmPolling() {
  if (S.swarmPollTimer) { clearInterval(S.swarmPollTimer); S.swarmPollTimer = null; }
}

// ── 03 技能地图 ───────────────────────────────────────────────────────────────
function unlockStatement(n) {
  const o = String((n.objectives || [])[0] || n.summary || '').trim();
  if (!o) return '';
  const core = o.replace(/^能够/, '').replace(/[。；;]+$/, '');
  return `掌握后你将能${core}`;
}

function lessonCellState(l) {
  if (!l) return 'none';
  const gs = l.gen?.status;
  if (gs === 'queued' || gs === 'running') return 'gen';
  if (gs === 'failed') return 'fail';
  if (gs === 'succeeded') return (l.progress?.seen || []).length ? 'read' : 'done';
  return 'todo';
}

function renderLightbandHtml(n) {
  const lessons = n.lessons || [];
  const cells = Array.from({ length: 12 }, (_, i) => {
    const l = lessons[i];
    const st = lessons.length ? lessonCellState(l) : 'none';
    return `<i data-c="${st}" title="${l ? `${esc(l.no)} ${esc(l.title)}` : `第 ${i + 1} 节 · 待规划`}"></i>`;
  }).join('');
  const done = lessons.filter(l => l.gen?.status === 'succeeded').length;
  const read = lessons.filter(l => (l.progress?.seen || []).length).length;
  return `<div class="curr-lightband" aria-label="12 节微课灯带：已生成 ${done}，已阅读 ${read}">${cells}</div>
    <div class="curr-lightband-cap"><span>${lessons.length ? `${done}/12 已生成` : '待规划微课'}</span>${read ? `<span class="curr-lb-read">${read} 节在读</span>` : ''}</div>`;
}

function mapLevels(nodes) {
  const byId = Object.fromEntries(nodes.map(n => [n.id, n]));
  const memo = {};
  const lvl = (id, seen = new Set()) => {
    if (memo[id] != null) return memo[id];
    if (seen.has(id)) return 0;
    seen.add(id);
    const pre = (byId[id]?.prerequisites || []).filter(x => byId[x]);
    memo[id] = pre.length ? 1 + Math.max(...pre.map(x => lvl(x, seen))) : 0;
    return memo[id];
  };
  nodes.forEach(n => lvl(n.id));
  return memo;
}

// 仅画直接依赖（传递约简），避免 U5 → U1 的冗余长线
function directEdges(nodes) {
  const byId = Object.fromEntries(nodes.map(n => [n.id, n]));
  const anc = {};
  const ancestors = (id, stack = new Set()) => {
    if (anc[id]) return anc[id];
    const out = new Set();
    if (stack.has(id)) return out;
    stack.add(id);
    for (const pre of byId[id]?.prerequisites || []) {
      if (!byId[pre]) continue;
      out.add(pre);
      for (const a of ancestors(pre, stack)) out.add(a);
    }
    anc[id] = out;
    return out;
  };
  const edges = [];
  for (const n of nodes) {
    const pres = (n.prerequisites || []).filter(x => byId[x]);
    for (const pre of pres) {
      const implied = pres.some(o => o !== pre && ancestors(o).has(pre));
      if (!implied) edges.push([pre, n.id]);
    }
  }
  return edges;
}

// ── 03 · 线索墙技能地图 ─────────────────────────────────────────────────────
const MAP_SKINS = [
  { k: 'board', label: '线索墙' },
];
const MAP_ST_LABEL = { learning: '学习中', mastered: '已掌握', locked: '未解锁', created: '已创建' };
const BOARD_TILT = [[-1.5, -16], [1.1, 16], [-0.8, -14], [1.3, 16], [-1.0, -10]];
const ROMAN = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII'];

function mapSkin() {
  return 'board';
}

// 「预览 U1 通关态」：纯内存派生副本，绝不触碰 S.project / 任何写接口
function mapViewNodes(p) {
  const nodes = p?.nodes || [];
  if (!S.mapPreview) return nodes;
  return nodes.map((n, i) => {
    if (i === 0) return { ...n, status: 'mastered' };
    if (i === 1 && n.status === 'locked') return { ...n, status: 'learning' };
    return n;
  });
}

function campInfo(i, total) {
  const span = total > 1 ? 3600 / (total - 1) : 0;
  const alt = Math.round((1200 + i * span) / 100) * 100;
  const name = i === 0 ? 'BASE CAMP' : i === total - 1 ? 'SUMMIT' : `CAMP ${ROMAN[i] || i + 1}`;
  return { alt, name };
}

// 立体图钉：针心锚点 = (11/24, 8.6/26) 归一化坐标
const PIN_SVG = `<svg class="curr-pin-svg" viewBox="0 0 24 26" width="24" height="26" aria-hidden="true">
  <ellipse class="curr-pin-sh" cx="13.4" cy="24.1" rx="5" ry="1.7"/>
  <path class="curr-pin-needle" d="M12.2 11.5 L13.2 24"/>
  <circle class="curr-pin-base" cx="11" cy="8.6" r="7.8"/>
  <circle class="curr-pin-head" cx="11" cy="8.6" r="7"/>
  <circle class="curr-pin-gloss" cx="8.3" cy="5.9" r="2.4"/>
  <circle class="curr-pin-gloss2" cx="14.1" cy="11.6" r="1.1"/>
</svg>`;

const FLAG_SVG = `<svg viewBox="0 0 22 24" width="22" height="24" aria-hidden="true">
  <path class="curr-flag-pole" d="M4.2 23 L4.2 2"/>
  <path class="curr-flag-cloth" d="M5 2.6 L19.5 7.6 L5 12.6 Z"/>
</svg>`;

const COMPASS_SVG = `<svg viewBox="0 0 72 72" width="72" height="72" aria-hidden="true">
  <circle class="curr-cmp-ring" cx="36" cy="36" r="30"/>
  <circle class="curr-cmp-ring" cx="36" cy="36" r="23.5"/>
  <g class="curr-cmp-tick">${Array.from({ length: 16 }, (_, i) => {
    const a = i * Math.PI / 8, L = i % 4 === 0 ? 7 : 3.5;
    return `<path d="M ${(36 + Math.sin(a) * 30).toFixed(1)} ${(36 - Math.cos(a) * 30).toFixed(1)} L ${(36 + Math.sin(a) * (30 - L)).toFixed(1)} ${(36 - Math.cos(a) * (30 - L)).toFixed(1)}"/>`;
  }).join('')}</g>
  <path class="curr-cmp-n" d="M36 8 L41.5 36 L36 30 Z"/>
  <path class="curr-cmp-s" d="M36 64 L30.5 36 L36 42 Z"/>
  <path class="curr-cmp-n" d="M36 8 L30.5 36 L36 30 Z" opacity=".35"/>
  <text class="curr-cmp-lab" x="36" y="6.2" text-anchor="middle">N</text>
</svg>`;

// 载体微型角标（与 02 实物藏书室证据链呼应）
const CARRIER = {
  textbook: { code: 'BOOK', svg: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.6C6.6 2.5 4.6 2.2 2.2 2.6v9.2c2.4-.4 4.4-.1 5.8 1 1.4-1.1 3.4-1.4 5.8-1V2.6C11.4 2.2 9.4 2.5 8 3.6Z"/><path d="M8 3.8v9"/></svg>` },
  syllabus: { code: 'SYL', svg: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.4 1.8h6.1l3.1 3.1v9.3H3.4Z"/><path d="M9.5 1.8v3.1h3.1"/><path d="M5.3 7.6h5.4M5.3 9.8h5.4M5.3 12h3.3"/></svg>` },
  video: { code: 'DVD', svg: `<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.1"/><circle cx="8" cy="8" r="1.7"/><path d="M8 1.9a6.1 6.1 0 0 1 5.2 2.9"/></svg>` },
  github: { code: 'ROM', svg: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.4 2.6h11.2v8.1l-2.4 3.1H2.4Z"/><path d="M4.8 4.8h6.4v3.1H4.8Z"/><path d="M5.4 12.4h4.6"/></svg>` },
  corpus: { code: 'TAPE', svg: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.9 3.4h12.2v9.2H1.9Z"/><circle cx="5.9" cy="8" r="1.8"/><circle cx="10.1" cy="8" r="1.8"/><path d="M4.6 12.6l1.1-2h4.6l1.1 2"/></svg>` },
};
function carrierOf(m) { return CARRIER[m?.type] || { code: 'DOC', svg: CARRIER.syllabus.svg }; }
function carrierBadgeHtml(m) {
  const c = carrierOf(m);
  return `<span class="curr-mat-carrier" data-k="${esc(m.type || 'doc')}" title="载体 · ${c.code}">${c.svg}<small>${c.code}</small></span>`;
}

function unlockBlockHtml(n, cls) {
  const t = unlockStatement(n);
  return t ? `<div class="${cls}"><small>UNLOCKABLE</small><p>${esc(t)}</p></div>` : '';
}


// ── 03 · 线索墙 2.0：全屏物证线索网（真实切片 · 聚焦/全网 · 点击直开 02 实物预览）──────
const BOARD = { hov: null, net: 'focus', pvProj: null, thumbTried: new Set() };
let EV = { byMid: {}, list: [] };
const EV_TOP_TYPES = new Set(['textbook', 'syllabus']);
const EV_KIND = { textbook: 'book', syllabus: 'syl', video: 'dvd', github: 'rom', corpus: 'tape' };
const EV_FALLBACK = { textbook: '章节切片', syllabus: '周次模块', video: '视频段落', github: '代码目录', corpus: '语料精读' };

function shortUnitName(t) {
  const s = String(t || '').split(/[、，,：:；;（(]|与|和|及/)[0].trim();
  return (s.length > 8 ? s.slice(0, 8) : s) || String(t || '');
}
function clipLabel(s, n = 22) {
  const a = [...String(s || '')];
  return a.length > n ? a.slice(0, n - 1).join('') + '…' : a.join('');
}
function compressNums(nums) {
  const a = [...new Set(nums)].sort((x, y) => x - y);
  const out = [];
  for (let i = 0; i < a.length; i++) {
    let j = i;
    while (j + 1 < a.length && a[j + 1] === a[j] + 1) j++;
    out.push(j > i ? `${a[i]}–${a[j]}` : `${a[i]}`);
    i = j;
  }
  return out.join('、');
}
function shortTopic(t) {
  let s = String(t || '').split(/[\/、及]/)[0].trim();
  for (let k = 0; k < 3; k++) s = s.replace(/(相关)?(演示段落|视频段落|章节|段落|模块|示例页|内容)$/, '').trim();
  if (s.length <= 13) return s;
  // 拉丁词不截半：退到最后一个完整单词
  const cut = s.slice(0, 13);
  return /[A-Za-z]$/.test(cut) && /[A-Za-z]/.test(s[13] || '') && cut.includes(' ') ? cut.slice(0, cut.lastIndexOf(' ')) : cut;
}
// 从 lessons[].anchor 真实解析该材料的引用段落 → 精炼切片标签
function anchorScope(n, mid) {
  const re = new RegExp(`\\[${mid.replace(/[^\w-]/g, '')}\\]\\s*([^；;\\[]+)`, 'g');
  const items = [];
  let lessons = 0;
  for (const l of n.lessons || []) {
    const a = String(l.anchor || '');
    let hit = false, mm;
    re.lastIndex = 0;
    while ((mm = re.exec(a))) {
      const it = mm[1].replace(/[（(][^）)]*[）)]/g, '').replace(/[，,。.\s]+$/, '').trim();
      if (it) { items.push(it); hit = true; }
    }
    if (hit) lessons++;
  }
  const uniq = [...new Set(items)];
  if (!uniq.length) return null;
  const units = {}, topics = [];
  for (const it of uniq) {
    const m = it.match(/^(?:第\s*(\d+)(?:\s*[-–~]\s*(\d+))?\s*(章|周|讲|课|节)|视频\s*(\d+)(?:\s*[-–~]\s*(\d+))?\s*(讲|集))\s*(.*)$/);
    if (m) {
      const vid = !!m[4];
      const key = vid ? `v|${m[6]}` : `c|${m[3]}`;
      const a = +(m[1] || m[4]), b = +(m[2] || m[5] || a);
      for (let x = a; x <= Math.min(b, a + 60); x++) (units[key] ||= []).push(x);
      if (m[7]) topics.push(m[7]);
    } else topics.push(it);
  }
  const tops = [...new Set(topics.map(shortTopic).filter(Boolean))];
  const parts = Object.entries(units).map(([k, nums]) => {
    const [kind, u] = k.split('|');
    return kind === 'v' ? `视频 ${compressNums(nums)} ${u}` : `第${compressNums(nums)}${u}`;
  });
  const label = parts.length
    ? parts.join(' · ') + (tops[0] ? ` · ${tops[0]}` : '')
    : tops.slice(0, 2).join(' / ');
  return { label: clipLabel(label || uniq[0]), full: uniq.join('；'), src: 'anchor', lessons };
}
function scopeFor(n, m) {
  const s = n.materialScopes?.[m.id];
  if (typeof s === 'string' && s.trim()) return { label: clipLabel(s.trim()), full: s.trim(), src: 'scope' };
  const a = anchorScope(n, m.id);
  if (a) return a;
  const t = `${EV_FALLBACK[m.type] || '主题切片'} · ${shortUnitName(n.title)}`;
  return { label: clipLabel(t), full: `${t}（主题切片：该单元尚未规划微课，未标注具体页码）`, src: 'topic' };
}
function buildEvidence(p, nodes) {
  const lv = mapLevels(nodes);
  const mats = (p.materials || []).filter(m => m.status !== 'dropped');
  const byMid = {};
  nodes.forEach((n, i) => {
    for (const mid of n.boundMaterials || []) {
      const m = mats.find(x => x.id === mid);
      if (!m) continue;
      const e = (byMid[mid] ||= { m, links: [] });
      if (e.links.some(l => l.nid === n.id)) continue;
      e.links.push({ nid: n.id, lv: lv[n.id] ?? i, idx: i, scope: scopeFor(n, m) });
    }
  });
  const list = Object.values(byMid).map(e => ({ ...e, avg: e.links.reduce((s, l) => s + l.lv + l.idx / 100, 0) / e.links.length }));
  list.sort((a, b) => a.avg - b.avg || String(a.m.id).localeCompare(String(b.m.id)));
  list.forEach(e => { byMid[e.m.id] = e; });
  EV = { byMid, list };
  return EV;
}

function corpusShort(m) {
  const ac = String(m.title || '').match(/[（(]([A-Za-z][\w .-]{1,12})[)）]/);
  return ac ? ac[1].trim() : shortBookTitle(m.title);
}
function evCardHtml(e, belt) {
  const m = e.m;
  const k = EV_KIND[m.type] || (belt === 'top' ? 'book' : 'tape');
  const code = carrierOf(m).code;
  const h = strHash(m.id);
  const tilt = ((h % 49) / 10 - 2.4).toFixed(1);
  const dy = ((h >>> 6) % 13) - 6;
  const id = esc(m.id);
  const l0 = e.links[0];
  const links = e.links.map(l => `<i data-nid="${esc(l.nid)}">${esc(l.nid)}</i>`).join('<span>·</span>');
  const all = e.links.map(l => `<li><b>${esc(l.nid)}</b><span title="${esc(l.scope.full)}">${esc(l.scope.label)}</span></li>`).join('');
  const scope = `<span class="curr-ev-scope"><b>${esc(l0.nid)}</b><em>${esc(l0.scope.label)}</em></span>`;
  let body = '';
  if (k === 'book') {
    body = `<span class="curr-ev-kick">${esc(code)} · ${id}</span>
      <span class="curr-ev-name">${esc(shortBookTitle(m.title))}</span>${scope}`;
  } else if (k === 'syl') {
    const inst = shortUni(splitSource(m.source)[0] || '');
    body = `${sealSvg('curr-ev-seal', 'RHINE LAB · ARCHIVE BUREAU · ')}
      <span class="curr-ev-wm" aria-hidden="true">CLASSIFIED</span>
      <span class="curr-ev-stamp" aria-hidden="true">DO NOT COPY</span>
      <span class="curr-ev-warn" aria-hidden="true"><b>CLASSIFIED</b><b>0 FAKE LINKS</b></span>
      <span class="curr-ev-kick">SYL · ${id}${inst ? ` · ${esc(inst)}` : ''}</span>
      <span class="curr-ev-name">${esc(shortBookTitle(m.title))}</span>${scope}`;
  } else if (k === 'dvd') {
    const th = dvdThumb(m);
    body = `<span class="curr-ev-photo" data-url="${esc(safeHttp(m.url))}">${th
      ? `<img src="${esc(th)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
      : `<em>DVD · ${id}</em>`}<i class="curr-ev-play" aria-hidden="true"></i></span>
      <span class="curr-ev-cap"><span class="curr-ev-kick">DVD · ${id}</span>
      <span class="curr-ev-name">${esc(shortBookTitle(m.title))}</span>${scope}</span>`;
  } else if (k === 'rom') {
    const [, repo] = ghSlug(m);
    body = `<span class="curr-ev-label"><span class="curr-ev-kick">ROM · ${id}</span>
      <span class="curr-ev-name">${esc(repo)}</span>${scope}</span>
      <i class="curr-ev-gold" aria-hidden="true"></i>`;
  } else {
    body = `<span class="curr-ev-reels" aria-hidden="true"><i></i><i></i></span>
      <span class="curr-ev-kick">${esc(code)} · ${id}</span>
      <span class="curr-ev-name">${esc(corpusShort(m))}</span>${scope}`;
  }
  return `<div class="curr-ev" role="button" tabindex="0" data-mid="${id}" data-k="${k}" data-belt="${belt}" data-focus="0"
      style="--tilt:${tilt}deg;--dy:${dy}px" title="${esc(m.title || '')}\n点击打开实物预览"
      aria-label="${esc(code)} ${id} ${esc(m.title || '')}，关联 ${esc(e.links.map(l => l.nid).join('、'))}">
      <span class="curr-ev-pin" aria-hidden="true">${PIN_SVG}</span>
      ${body}
      <span class="curr-ev-links">${links}</span>
      <ul class="curr-ev-all" aria-hidden="true">${all}</ul>
    </div>`;
}
function evBeltHtml(list, belt) {
  if (!list.length) return '';
  return `<div class="curr-ev-belt" data-only="board" data-belt="${belt}" style="--n:${list.length}">
    <span class="curr-ev-beltlab" aria-hidden="true">${belt === 'top' ? 'EXHIBIT A // 典籍 · 大纲' : 'EXHIBIT B // 影像 · 代码 · 语料'}</span>
    ${list.map(e => evCardHtml(e, belt)).join('')}</div>`;
}

function evidenceLinesSvg(stage, sr, box) {
  const out = [];
  $$('.curr-ev', stage).forEach(c => {
    const e = EV.byMid[c.dataset.mid];
    const pin = $('.curr-ev-pin svg', c)?.getBoundingClientRect();
    if (!e || !pin || !pin.width) return;
    const x1 = pin.left - sr.left + pin.width * (11 / 24), y1 = pin.top - sr.top + pin.height * (8.6 / 26);
    const top = c.dataset.belt === 'top';
    for (const l of e.links) {
      const b = box[l.nid];
      if (!b) continue;
      const x2 = top ? b.px : b.kx, y2 = top ? b.py : b.ky;
      const sag = 8 + Math.abs(x2 - x1) * 0.05;
      const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${((x1 + x2) / 2).toFixed(1)} ${((y1 + y2) / 2 + sag).toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      out.push(`<path class="curr-ev-line" data-mid="${esc(e.m.id)}" data-nid="${esc(l.nid)}" data-belt="${top ? 'top' : 'bot'}" d="${d}"/>`);
    }
  });
  return `<g class="curr-ev-web">${out.join('')}</g>`;
}

// 聚焦当前阶段 / 全网 / 悬停：只切属性，不重绘
function applyEvState() {
  const v = $('#curr-v03');
  if (!v || mapSkin() !== 'board') return;
  const cur = S.nodeId, hov = BOARD.hov, all = BOARD.net === 'all';
  v.dataset.net = BOARD.net;
  v.dataset.evhov = hov ? '1' : '0';
  const hovLinks = hov && EV.byMid[hov] ? new Set(EV.byMid[hov].links.map(l => l.nid)) : null;
  $$('.curr-ev', v).forEach(c => {
    const e = EV.byMid[c.dataset.mid];
    if (!e) return;
    const l = e.links.find(x => x.nid === cur);
    c.dataset.focus = l ? '1' : '0';
    c.dataset.hot = hov === c.dataset.mid ? '1' : '0';
    const show = l || e.links[0];
    const sc = $('.curr-ev-scope', c);
    if (sc && show) {
      sc.dataset.cur = l ? '1' : '0';
      $('b', sc).textContent = show.nid;
      $('em', sc).textContent = show.scope.label;
      sc.title = `${show.nid} 切片：${show.scope.full}`;
    }
    $$('.curr-ev-links i', c).forEach(i => { i.dataset.on = i.dataset.nid === cur ? '1' : '0'; });
  });
  const web = $('#curr-ev-svg .curr-ev-web');
  if (web) {
    const lift = [];
    $$('.curr-ev-line', web).forEach(pth => {
      const st = hov ? (pth.dataset.mid === hov ? 'hot' : (all ? 'net' : 'dim'))
        : (pth.dataset.nid === cur ? 'lit' : (all ? 'net' : 'dim'));
      pth.dataset.st = st;
      if (st === 'lit' || st === 'hot') lift.push(pth);
    });
    lift.forEach(pth => web.appendChild(pth));
  }
  $$('.curr-node', v).forEach(nd => { nd.dataset.evhot = hovLinks?.has(nd.dataset.nid) ? '1' : '0'; });
  $$('.curr-net-seg button', v).forEach(b => b.setAttribute('aria-pressed', String(b.dataset.net === BOARD.net)));
}

function openEvidence(mid) {
  const m = (S.project?.materials || []).find(x => x.id === mid);
  if (!m) return;
  const kind = { video: 'video', github: 'github', textbook: 'book' }[m.type];
  if (m.type === 'syllabus') openSyl(`M:${mid}`);
  else if (kind) openPv(mid, kind);
  else if (S.pv && S.pv.mid === mid && S.pv.kind === 'tape') { closePv(); return; }
  else { S.pv = { pid: S.project.id, mid, kind: 'tape', loading: false, err: '', from: S.step === 4 ? 4 : 3 }; renderV02(); }
  if (S.pv) { S.pv.from = S.step === 4 ? 4 : 3; mountBoardPv(); }
}

// 语料磁带档案（语料详情 + 各阶段切片 + 直达外链）
function pvTapeHtml(m) {
  const [who, pub] = splitSource(m.source);
  const url = safeHttp(m.url);
  const e = EV.byMid[m.id];
  return `${pvHeadHtml(m, '语料磁带档案 · Corpus Tape', MAT_TYPE_LABEL[m.type] || m.type, `TAPE · ${m.id}`)}
  <div class="curr-pv-body curr-loan curr-tapefile">
    <div class="curr-tapefile-cass" aria-hidden="true">
      <span class="curr-tapefile-band">TAPE · ${esc(m.id)}</span>
      <b>${esc(corpusShort(m))}</b>
      <span class="curr-tapefile-win"><i></i><em></em><i></i></span>
      <small>${esc(MAT_TYPE_LABEL[m.type] || m.type)} · ${esc(MAT_STATUS_LABEL[m.status] || m.status)}</small>
    </div>
    <div class="curr-loan-info">
      <span class="curr-book-flag" data-k="${url ? 'full' : 'ref'}">${url ? 'ONLINE CORPUS' : 'REFERENCE'}</span>
      <h4>${esc(m.title || '')}</h4>
      <dl class="curr-loan-dl">
        <div><dt>来源</dt><dd>${esc(who || '—')}${pub ? ` · ${esc(pub)}` : ''}</dd></div>
        <div><dt>状态</dt><dd>${esc(MAT_STATUS_LABEL[m.status] || m.status)}</dd></div>
      </dl>
      ${m.reason ? `<p class="curr-loan-reason"><b>群研评语</b>${esc(m.reason)}</p>` : ''}
      ${e?.links?.length ? `<ul class="curr-tapefile-scopes">${e.links.map(l => `<li><b>${esc(l.nid)}</b><span>${esc(l.scope.full)}</span></li>`).join('')}</ul>` : ''}
      ${url ? `<a class="curr-loan-url" href="${esc(url)}" target="_blank" rel="noopener">直达语料库 · ${esc(url.replace(/^https?:\/\//, ''))} ↗</a>` : ''}
    </div>
  </div>`;
}

// 03 步内的实物预览：固定为居中弹窗，复用 02 的 openPv / openSyl / bindPv
function mountBoardPv() {
  const prev = $('#curr-pv-modal');
  const m = S.pv ? pvMat() : null;
  if (!S.pv || !m) {
    prev?.remove();
    const changed = BOARD.pvProj && BOARD.pvProj !== S.project;
    BOARD.pvProj = null;
    if (changed && S.step === 3) renderV03({ quiet: true });
    $(`#curr-v03 .curr-ev[data-mid="${CSS.escape(BOARD.lastMid || '')}"]`)?.focus({ preventScroll: true });
    return;
  }
  if (!BOARD.pvProj) BOARD.pvProj = S.project;
  BOARD.lastMid = S.pv.kind === 'syl' ? String(S.pv.mid).slice(2) : S.pv.mid;
  let host = prev;
  if (!host) {
    host = el('div', 'curr-pv-overlay');
    host.id = 'curr-pv-modal';
    host.dataset.from = 'v03';
    host.innerHTML = '<div class="curr-pv curr-pv-modalbox" role="dialog" aria-modal="true" aria-label="物证实物预览"></div>';
    $('#curr-mainview')?.appendChild(host);
    host.addEventListener('mousedown', e => { if (e.target === host) closePv(); });
  }
  const box = $('.curr-pv', host);
  box.dataset.kind = S.pv.kind === 'tape' ? 'book' : S.pv.kind;
  box.innerHTML = S.pv.kind === 'tape' ? pvTapeHtml(m) : pvInnerHtml(m);
  bindPv(box, S.project, m);
}
onDoc('keydown', e => {
  if ((S.step === 3 || S.step === 4) && S.pv?.from === S.step && e.key === 'Escape' && !isTypingTarget(e.target)) { e.preventDefault(); closePv(); }
});

// 播放列表 / 站外课程：按需读取真实缩略图并就地补贴到拍立得
function backfillEvThumbs(v) {
  $$('.curr-ev[data-k="dvd"] .curr-ev-photo', v).forEach(ph => {
    if ($('img', ph)) return;
    const url = ph.dataset.url;
    if (!url || BOARD.thumbTried.has(url)) return;
    BOARD.thumbTried.add(url);
    getPreview('video', url).then(pv => {
      const t = safeHttp(pv?.thumbnail || pv?.videos?.[0]?.thumbnail || '');
      if (!t) return;
      $$(`#curr-v03 .curr-ev-photo[data-url="${CSS.escape(url)}"]`).forEach(x => {
        if ($('img', x)) return;
        $('em', x)?.remove();
        x.insertAdjacentHTML('afterbegin', `<img src="${esc(t)}" alt="" referrerpolicy="no-referrer">`);
      });
    }).catch(() => {});
  });
}

function bindEvidence(v) {
  let raf = 0;
  const redraw = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => drawMapLines(S.project)); };
  $$('.curr-ev', v).forEach(c => {
    const on = () => { BOARD.hov = c.dataset.mid; applyEvState(); };
    const off = () => { if (BOARD.hov === c.dataset.mid) { BOARD.hov = null; applyEvState(); } };
    c.addEventListener('mouseenter', on);
    c.addEventListener('mouseleave', off);
    c.addEventListener('focus', on);
    c.addEventListener('blur', off);
    c.addEventListener('click', () => openEvidence(c.dataset.mid));
    c.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openEvidence(c.dataset.mid); } });
  });
  $$('.curr-ev-belt', v).forEach(b => b.addEventListener('transitionend', e => {
    if (e.target.classList?.contains('curr-ev') && e.propertyName === 'transform') redraw();
  }));
  $$('.curr-net-seg button', v).forEach(b => b.addEventListener('click', () => { BOARD.net = b.dataset.net; applyEvState(); }));
  backfillEvThumbs(v);
}

const LOCK_SVG = `<svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true"><path d="M3.4 5.4V3.9a2.6 2.6 0 0 1 5.2 0v1.5" fill="none" stroke="currentColor" stroke-width="1.4"/><rect x="2.2" y="5.3" width="7.6" height="5.6" fill="currentColor"/></svg>`;

function renderV03(opts = {}) {
  const v = $('#curr-v03');
  if (!v) return;
  const p = S.project;
  if (!p) return;
  if (S.mapPreview && S.mapPreviewPid !== p.id) S.mapPreview = false;
  const nodes = mapViewNodes(p);
  if (!S.nodeId || !nodes.some(n => n.id === S.nodeId)) S.nodeId = (nodes.find(n => n.status === 'learning') || nodes[0])?.id || null;
  const skin = mapSkin();
  const quiet = opts.quiet || S.mapRendered === p.id;
  S.mapRendered = p.id;
  const lv = mapLevels(nodes);
  const L = Math.max(0, ...Object.values(lv)) + 1;
  const mastered = nodes.filter(n => n.status === 'mastered').length;
  const firstId = nodes[0]?.id || 'U1';
  v.dataset.skin = skin;
  v.dataset.preview = S.mapPreview ? '1' : '0';
  v.dataset.net = BOARD.net;
  BOARD.hov = null;
  const ev = buildEvidence(p, nodes);
  const evTop = ev.list.filter(e => EV_TOP_TYPES.has(e.m.type));
  const evBot = ev.list.filter(e => !EV_TOP_TYPES.has(e.m.type));
  const nodeHtml = (n, i) => {
    const c = lv[n.id] || 0;
    const [tilt, dy] = BOARD_TILT[c % BOARD_TILT.length];
    const camp = campInfo(c, L);
    const no = String(i + 1).padStart(2, '0');
    const id = esc(n.id);
    const locked = n.status === 'locked', done = n.status === 'mastered';
    const unlock = unlockStatement(n);
    const isPrereq = n.kind === 'prerequisite';
    const prereqTag = isPrereq ? `<span class="curr-node-kind" data-kind="prerequisite">前置补基 · P${nodes.slice(0, i + 1).filter(x => x.kind === 'prerequisite').length}</span>` : '';
    return `
      <div class="curr-node${quiet ? '' : ' curr-enter'}" data-nid="${id}" data-kind="${isPrereq ? 'prerequisite' : 'core'}" data-s="${esc(n.status)}" data-lv="${c}" role="button" tabindex="${locked ? -1 : 0}"
        aria-current="${S.nodeId === n.id ? 'true' : 'false'}"
        style="--tilt:${tilt}deg;--dy:${dy}px;${quiet ? '' : `animation-delay:${i * 60}ms`}" title="${locked ? '门禁：需先通过前置单元严格验收' : '点击查看单元详情'}">
        <span class="curr-node-pin" data-only="board">${PIN_SVG}</span>
        ${evBot.some(e => e.links.some(l => l.nid === n.id)) ? `<span class="curr-node-pin curr-node-pin2" data-only="board">${PIN_SVG}</span>` : ''}
        <span class="curr-chip-pins" data-only="pcb" data-e="t"></span><span class="curr-chip-pins" data-only="pcb" data-e="b"></span>
        <span class="curr-chip-notch" data-only="pcb"></span>
        <span class="curr-camp-tag" data-only="topo"><b>▲</b> ${camp.alt}M · ${camp.name}</span>
        ${done ? `<span class="curr-seal-cleared" data-only="board"><b>CLEARED</b><small>· MASTERED ·</small></span>
        <span class="curr-chip-pass" data-only="pcb"><i></i>PASS · ≥80%</span>
        <span class="curr-camp-flag" data-only="topo">${FLAG_SVG}<b>SUMMITED</b></span>` : ''}
        ${locked ? `<span class="curr-seal-tape" data-only="board"><b>SEALED · 需前序 ≥80%</b></span>
        <span class="curr-chip-gate" data-only="pcb">${LOCK_SVG}GATE LOCKED</span>
        <span class="curr-camp-wait" data-only="topo">待前序营地 ≥80%</span>` : ''}
        <div class="curr-node-id"><i></i>
          <span class="curr-node-code" data-only="board">STAGE ${id} // EVID-${no}</span>
          <span class="curr-node-code" data-only="pcb">IC-${id} // RL-NODE</span>
          <span class="curr-node-code" data-only="topo">${id} · ${camp.alt.toLocaleString('en-US')} m</span>
          ${prereqTag}
          <span class="curr-node-st">${MAP_ST_LABEL[n.status] || esc(n.status)}</span></div>
        <div class="curr-node-title">${esc(n.title)}</div>
        ${unlock ? `<div class="curr-node-unlock"><small><span data-only="pcb">OUT · </span>UNLOCKABLE</small><p>${esc(unlock)}</p></div>` : ''}
        ${renderLightbandHtml(n)}
      </div>`;
  };
  v.innerHTML = `
    <div class="curr-map-stage" id="curr-map-stage">
      <div class="curr-map-titleblock">
        <div class="curr-map-tb-text">
          <small>SKILL CIRCUIT · ${esc(charterNo(p))}</small>
          <b>${esc(p.map?.title || `${p.subject} · 专属技能地图`)}</b>
          <span>${nodes.length} 单元 · ${mastered} 已掌握 · 宽学严考 ≥80% 通电解锁</span>
        </div>
      </div>
      ${evBeltHtml(evTop, 'top')}
      <svg class="curr-map-svg curr-ev-svg" id="curr-ev-svg" aria-hidden="true"></svg>
      <svg class="curr-map-svg" id="curr-map-svg" aria-hidden="true"></svg>
      <div class="curr-map-deco" aria-hidden="true">
        <span class="curr-topo-compass" data-only="topo">${COMPASS_SVG}<small>SCALE 1:50000</small></span>
        <span class="curr-topo-lon" data-only="topo">${[10, 20, 30, 40, 50].map(e => `<i>E ${e}°</i>`).join('')}</span>
        <span class="curr-topo-alt" data-only="topo">${[5000, 4000, 3000, 2000, 1000].map(a => `<i>${a}m</i>`).join('')}</span>
      </div>
      <div class="curr-map-nodes" id="curr-map-nodes">
        <span class="curr-case-tag" data-only="board" aria-hidden="true">CASE BOARD // ${nodes.length} STAGES</span>
        <span class="curr-pcb-silk" data-only="pcb" aria-hidden="true">PCB-REV 4.2 // RHINE LAB LOGIC ARRAY</span>
        ${nodes.map(nodeHtml).join('')}</div>
      ${evBeltHtml(evBot, 'bot')}
      <div class="curr-map-legend">
        <button type="button" class="curr-map-preview" id="curr-map-preview" aria-pressed="${S.mapPreview}" ${nodes.length ? '' : 'disabled'}
          title="仅在当前画面内存中模拟 ${esc(firstId)} 已掌握、下一单元已解锁，不调用任何写接口"><i></i>预览 ${esc(firstId)} 通关态</button>
        ${S.mapPreview ? '<em class="curr-map-preview-note">仅预览 · 不改数据</em>' : ''}
        ${ev.list.length ? `<span class="curr-seg curr-net-seg" data-only="board" role="group" aria-label="物证连线显示">
          <button type="button" data-net="focus" aria-pressed="${BOARD.net === 'focus'}">聚焦当前连线</button><button type="button" data-net="all" aria-pressed="${BOARD.net === 'all'}">全网连线</button></span>` : ''}
        <span><i class="curr-lg-wire" data-on="1"></i><b data-only="board">绷紧红线 · 前置已掌握</b><b data-only="pcb">通电铜箔 · 前置已掌握</b><b data-only="topo">已打通路段</b></span>
        <span><i class="curr-lg-wire" data-on="0"></i><b data-only="board">棉绳虚线 · 门禁未解锁</b><b data-only="pcb">未通电 · 门禁未解锁</b><b data-only="topo">未解锁小径</b></span>
        <span><i class="curr-lg-cell" data-c="done"></i>已生成</span>
        <span><i class="curr-lg-cell" data-c="read"></i>有阅读进度</span>
        <span><i class="curr-lg-cell" data-c="todo"></i>待生成</span>
      </div>
    </div>
    <aside class="curr-inspector" id="curr-inspector" ${S.nodeId ? '' : 'hidden'}></aside>`;

  const pick = (nd) => {
    if (nd.dataset.s === 'locked') { toast('该单元尚未解锁：需先通过前置单元验收'); }
    S.nodeId = nd.dataset.nid;
    $$('.curr-node', v).forEach(x => x.setAttribute('aria-current', x.dataset.nid === S.nodeId ? 'true' : 'false'));
    renderInspector(p);
    applyEvState();
  };
  $$('.curr-node', v).forEach(nd => {
    nd.addEventListener('click', () => pick(nd));
    nd.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(nd); } });
  });
  $$('.curr-map-skins button', v).forEach(b => b.addEventListener('click', () => setMapSkin(b.dataset.skin)));
  $('#curr-map-preview')?.addEventListener('click', () => {
    S.mapPreview = !S.mapPreview;
    S.mapPreviewPid = p.id;
    renderV03({ quiet: true });
  });
  // 选中回正 / 抬升过渡结束后重新对齐线缆锚点
  let raf = 0;
  $('#curr-map-nodes')?.addEventListener('transitionend', e => {
    if (!e.target.classList?.contains('curr-node')) return;
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => drawMapLines(S.project));
  });

  bindEvidence(v);
  if (S.nodeId) renderInspector(p);
  layoutMap(p);
  drawMapLines(p);
  requestAnimationFrame(() => { layoutMap(p); drawMapLines(p); });
}

function setMapSkin(k) {
  const v = $('#curr-v03');
  if (!v || !MAP_SKINS.some(s => s.k === k)) return;
  S.mapSkin = k;
  v.classList.add('curr-map-snap');
  v.dataset.skin = k;
  $$('.curr-map-skins button', v).forEach(b => b.setAttribute('aria-checked', String(b.dataset.skin === k)));
  layoutMap(S.project);
  drawMapLines(S.project);
  requestAnimationFrame(() => requestAnimationFrame(() => { v.classList.remove('curr-map-snap'); drawMapLines(S.project); }));
}

function layoutMap(p) {
  const box = $('#curr-map-nodes');
  const stage = $('#curr-map-stage');
  if (!box || !stage || !p) return;
  const nodes = mapViewNodes(p);
  const skin = mapSkin();
  const lv = mapLevels(nodes);
  const L = Math.max(0, ...Object.values(lv)) + 1;
  const perLevel = {};
  nodes.forEach(n => { (perLevel[lv[n.id]] ||= []).push(n.id); });
  const maxRows = Math.max(1, ...Object.values(perLevel).map(a => a.length));
  const avail = stage.clientWidth - 64;
  const zigzag = maxRows === 1 && L > 2 && avail / L < 196;
  box.dataset.layout = zigzag ? 'zigzag' : 'columns';
  box.style.rowGap = '';
  if (zigzag) {
    box.style.gridTemplateColumns = `repeat(${L + 1}, minmax(0,1fr))`;
    box.style.gridTemplateRows = 'auto auto';
  } else {
    box.style.gridTemplateColumns = `repeat(${L}, minmax(0, 236px))`;
    box.style.gridTemplateRows = `repeat(${maxRows}, auto)`;
  }
  const els = $$('.curr-node', box);
  els.forEach(nd => {
    const id = nd.dataset.nid;
    const c = lv[id] || 0;
    nd.style.removeProperty('--rise');
    if (zigzag) {
      nd.style.gridColumn = `${c + 1} / span 2`;
      // 等高线窄屏：奇数级在上排，让两行阶梯仍自左下向右上攀升
      nd.style.gridRow = skin === 'topo' ? `${c % 2 ? 1 : 2}` : `${(c % 2) + 1}`;
    } else {
      nd.style.gridColumn = `${c + 1}`;
      nd.style.gridRow = `${perLevel[c].indexOf(id) + 1}`;
    }
  });
  if (skin !== 'topo' || L < 2 || !els.length) return;
  // 阶梯攀升：用 offsetTop（不含 translate）测自然高度，余量均分给每一级，保证不越界
  const cs = getComputedStyle(box);
  const B = box.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  const tops = els.map(x => x.offsetTop);
  const bots = els.map(x => x.offsetTop + x.offsetHeight);
  const natural = Math.max(...bots) - Math.min(...tops);
  const steps = zigzag ? 1 : (L - 1);
  const room = Math.max(0, B - natural - 24);
  const s = Math.min(zigzag ? 54 : 104, room / steps);
  if (zigzag) {
    els.forEach(nd => nd.style.setProperty('--rise', '0px'));
    box.style.rowGap = `${(26 + s).toFixed(1)}px`;
    return;
  }
  els.forEach(nd => {
    const c = lv[nd.dataset.nid] || 0;
    nd.style.setProperty('--rise', `${(((L - 1) / 2 - c) * s).toFixed(1)}px`);
  });
}



// 三套形态的连线：红线绳（图钉针心）/ PCB 铜箔走线（45° + 过孔）/ 登山路径曲线
function drawMapLines(p) {
  const svg = $('#curr-map-svg');
  const nodesEl = $('#curr-map-nodes');
  if (!svg || !nodesEl || !p) return;
  const stage = svg.closest('.curr-map-stage');
  const sr = stage.getBoundingClientRect();
  if (!sr.width) return;
  const skin = mapSkin();
  const evSvg = $('#curr-ev-svg');
  // 线索墙可纵向滚动：坐标换算到内容原点，SVG 覆盖整段可滚动高度
  const board = skin === 'board';
  const sy = board ? stage.scrollTop : 0;
  const H = board ? Math.max(sr.height, stage.scrollHeight) : sr.height;
  for (const g of [svg, evSvg]) {
    if (!g) continue;
    g.setAttribute('viewBox', `0 0 ${sr.width} ${H}`);
    g.setAttribute('width', sr.width);
    g.setAttribute('height', H);
    g.style.height = board ? `${H}px` : '';
  }
  const srO = { left: sr.left, top: sr.top - sy };
  const box = {};
  $$('.curr-node', nodesEl).forEach(nd => {
    const r = nd.getBoundingClientRect();
    const pin = $('.curr-node-pin svg', nd)?.getBoundingClientRect();
    const pin2 = $('.curr-node-pin2 svg', nd)?.getBoundingClientRect();
    const L0 = r.left - srO.left, T0 = r.top - srO.top;
    box[nd.dataset.nid] = {
      l: L0, r: r.right - srO.left, t: T0, b: r.bottom - srO.top,
      cx: L0 + r.width / 2, cy: T0 + r.height / 2,
      // 图钉针心（PIN_SVG 内 11/24, 8.6/26）
      px: pin?.width ? pin.left - srO.left + pin.width * (11 / 24) : L0 + r.width / 2,
      py: pin?.width ? pin.top - srO.top + pin.height * (8.6 / 26) : T0,
      kx: pin2?.width ? pin2.left - srO.left + pin2.width * (11 / 24) : L0 + r.width / 2,
      ky: pin2?.width ? pin2.top - srO.top + pin2.height * (8.6 / 26) : r.bottom - srO.top,
    };
  });
  const nodes = mapViewNodes(p);
  const byId = Object.fromEntries(nodes.map(n => [n.id, n]));
  const back = [], front = [];
  const edges = directEdges(nodes);
  for (const [from, to] of edges) {
    const a = box[from], b = box[to];
    if (!a || !b) continue;
    const live = byId[from].status === 'mastered' && byId[to].status !== 'locked';
    const g = live ? front : back;
    if (skin === 'board') {
      // 垂坠红线绳：起止精确落在两枚图钉针心，带微垂弧度 + 板面投影
      const x1 = a.px, y1 = a.py, x2 = b.px, y2 = b.py;
      const sag = Math.max(14, Math.abs(x2 - x1) * 0.13) * (live ? 0.62 : 1);
      const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${((x1 + x2) / 2).toFixed(1)} ${(Math.max(y1, y2) + sag).toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      g.push(`<path class="curr-cord-sh" d="${d}" transform="translate(1.6,2.4)"/>`);
      g.push(`<path class="curr-cord" data-live="${live ? 1 : 0}" d="${d}"/>`);
      if (live) g.push(`<circle class="curr-cord-coil" cx="${x2.toFixed(1)}" cy="${y2.toFixed(1)}" r="6.4"/>`);
    } else if (skin === 'pcb') {
      // 正交 + 45° 折角铜箔走线，拐角与端点打金色过孔
      const horiz = b.l >= a.r - 4;
      let pts;
      if (horiz) {
        const x1 = a.r, y1 = a.cy, x2 = b.l, y2 = b.cy;
        const dy = y2 - y1, sy = Math.sign(dy);
        const mx = (x1 + x2) / 2;
        const k = Math.min(Math.abs(dy) / 2, Math.max(8, (x2 - x1) / 2 - 8));
        pts = Math.abs(dy) < 1.5
          ? [[x1, y1], [x2, y2]]
          : [[x1, y1], [mx - k, y1], [mx, y1 + sy * k], [mx, y2 - sy * k], [mx + k, y2], [x2, y2]];
      } else {
        const down = b.t >= a.b - 4;
        const x1 = a.cx, y1 = down ? a.b : a.t, x2 = b.cx, y2 = down ? b.t : b.b;
        const sy = down ? 1 : -1, dx = x2 - x1;
        const k = Math.min(Math.abs(dx) / 2, Math.max(8, Math.abs(y2 - y1) / 2 - 8));
        const my = (y1 + y2) / 2;
        pts = [[x1, y1], [x1, my - sy * k], [x1 + Math.sign(dx) * k, my], [x2 - Math.sign(dx) * k, my], [x2, my + sy * k], [x2, y2]];
      }
      const d = pts.map((q, i) => `${i ? 'L' : 'M'} ${q[0].toFixed(1)} ${q[1].toFixed(1)}`).join(' ');
      g.push(`<path class="curr-trace-sh" d="${d}"/>`);
      g.push(`<path class="curr-trace" data-live="${live ? 1 : 0}" d="${d}"/>`);
      if (live) g.push(`<path class="curr-trace-flow" d="${d}"/>`);
      for (const q of [pts[0], pts[pts.length - 1]]) {
        g.push(`<circle class="curr-via" data-live="${live ? 1 : 0}" cx="${q[0].toFixed(1)}" cy="${q[1].toFixed(1)}" r="4.6"/>`);
        g.push(`<circle class="curr-via-hole" cx="${q[0].toFixed(1)}" cy="${q[1].toFixed(1)}" r="1.7"/>`);
      }
    } else {
      // 蜿蜒登山小径：平滑 S 曲线穿过相邻营地锚点，已打通段加里程圆点
      const horiz = b.l >= a.r - 4;
      let x1, y1, x2, y2, d;
      if (horiz) {
        x1 = a.r; y1 = a.cy; x2 = b.l; y2 = b.cy;
        const mx = (x1 + x2) / 2;
        d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${mx.toFixed(1)} ${y1.toFixed(1)}, ${mx.toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      } else {
        const down = b.t >= a.b - 4;
        x1 = a.cx; y1 = down ? a.b : a.t; x2 = b.cx; y2 = down ? b.t : b.b;
        const my = (y1 + y2) / 2;
        d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${x1.toFixed(1)} ${my.toFixed(1)}, ${x2.toFixed(1)} ${my.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      }
      g.push(`<path class="curr-trail" data-live="${live ? 1 : 0}" d="${d}"/>`);
      if (live) g.push(`<circle class="curr-trail-mile" cx="${((x1 + x2) / 2).toFixed(1)}" cy="${((y1 + y2) / 2).toFixed(1)}" r="3.4"/>`);
    }
  }
  svg.innerHTML = (skin === 'topo' ? topoTerrainSvg(sr.width, sr.height) : skin === 'pcb' ? pcbDecoSvg(sr.width, sr.height) : boardDecoSvg(sr.width, H))
    + back.join('') + front.join('');
  if (evSvg) {
    evSvg.innerHTML = board ? evidenceLinesSvg(stage, srO, box) : '';
    if (board) applyEvState();
  }
}

// 线索墙：四角深色金属护角
function boardDecoSvg(w, h) {
  const c = (x, y, sx, sy) => `<path class="curr-board-corner" transform="translate(${x},${y}) scale(${sx},${sy})" d="M 0 0 L 46 0 L 46 7 L 7 7 L 7 46 L 0 46 Z"/>`
    + `<circle class="curr-board-screw" transform="translate(${x},${y}) scale(${sx},${sy})" cx="15" cy="15" r="3.6"/>`;
  return `<g>${c(0, 0, 1, 1)}${c(w, 0, -1, 1)}${c(0, h, 1, -1)}${c(w, h, -1, -1)}</g>`;
}

// 电路板：四角金色定位螺丝孔
function pcbDecoSvg(w, h) {
  const hole = (x, y) => `<g class="curr-pcb-hole"><circle class="curr-pcb-pad" cx="${x}" cy="${y}" r="11"/><circle class="curr-pcb-bore" cx="${x}" cy="${y}" r="5.2"/>`
    + `<path class="curr-pcb-slot" d="M ${x - 3.4} ${y} L ${x + 3.4} ${y}"/></g>`;
  return `<g>${hole(26, 26)}${hole(w - 26, 26)}${hole(26, h - 26)}${hole(w - 26, h - 26)}</g>`;
}

// 等高线：左下宽疏 → 右上主峰密集的平滑闭合地形群 + 高程晕染带
function topoTerrainSvg(w, h) {
  const cx = w * 0.78, cy = h * 0.3;
  const ring = (t) => {
    // t: 0 外圈（宽疏）→ 1 主峰（密集）
    const rx = (w * 0.78) * (1 - t) + 26 * t;
    const ry = (h * 0.74) * (1 - t) + 18 * t;
    const n = 14, pts = [];
    for (let i = 0; i < n; i++) {
      const a = i / n * Math.PI * 2;
      // 固定伪随机起伏，保证每次重绘形状一致
      const j = 1 + 0.17 * Math.sin(i * 2.7 + t * 5.1) + 0.1 * Math.cos(i * 1.3 - t * 3.3);
      pts.push([cx + Math.cos(a) * rx * j * (1 - 0.1 * t), cy + Math.sin(a) * ry * j]);
    }
    let d = '';
    for (let i = 0; i < n; i++) {
      const p0 = pts[(i - 1 + n) % n], p1 = pts[i], p2 = pts[(i + 1) % n], p3 = pts[(i + 2) % n];
      if (!i) d += `M ${p1[0].toFixed(1)} ${p1[1].toFixed(1)}`;
      d += ` C ${(p1[0] + (p2[0] - p0[0]) / 6).toFixed(1)} ${(p1[1] + (p2[1] - p0[1]) / 6).toFixed(1)}, `
        + `${(p2[0] - (p3[0] - p1[0]) / 6).toFixed(1)} ${(p2[1] - (p3[1] - p1[1]) / 6).toFixed(1)}, ${p2[0].toFixed(1)} ${p2[1].toFixed(1)}`;
    }
    return d + ' Z';
  };
  const N = 16, out = [];
  // 3 层极淡高程晕染（低 → 高：浅苔绿 → 暖沙 → 淡赭橙）
  [[0.22, 'a'], [0.52, 'b'], [0.76, 'c']].forEach(([t, k]) => out.push(`<path class="curr-topo-band" data-b="${k}" d="${ring(t)}"/>`));
  for (let i = 0; i < N; i++) {
    const t = i / (N - 1);
    out.push(`<path class="curr-topo-line" data-idx="${i % 5 === 0 ? 'major' : 'minor'}" d="${ring(0.04 + t * 0.9)}"/>`);
  }
  return `<g class="curr-topo-terrain">${out.join('')}</g>`;
}


function renderInspector(p) {
  const insp = $('#curr-inspector');
  if (!insp) return;
  insp.removeAttribute('hidden');
  const nodes = mapViewNodes(p);
  const n = nodes.find(x => x.id === S.nodeId);
  if (!n) { insp.hidden = true; return; }
  const materials = p.materials || [];
  const bound = materials.filter(m => (n.boundMaterials || []).includes(m.id) && m.status !== 'dropped');
  const prereqNodes = (n.prerequisites || []).map(pid => nodes.find(x => x.id === pid)).filter(Boolean);
  const prereqOk = prereqNodes.every(pn => pn.status === 'mastered');

  insp.innerHTML = `
    <div class="curr-insp-head">
      <small>${esc(n.id)}</small>
      <b>${esc(n.title)}</b>
      <span class="curr-insp-status" data-s="${esc(n.status)}">
        <i></i>${MAP_ST_LABEL[n.status] || esc(n.status)}
      </span>
    </div>
    ${unlockStatement(n) ? `<div class="curr-insp-section curr-insp-unlock"><h4>UNLOCKABLE · 解锁能力</h4><p>${esc(unlockStatement(n))}</p></div>` : ""}
    <div class="curr-insp-section">
      <h4>学习目标</h4>
      <ul class="curr-insp-objlist">
        ${(n.objectives || []).map(o => `<li>${esc(o)}</li>`).join('')}
      </ul>
    </div>
    ${prereqNodes.length ? `
    <div class="curr-insp-section">
      <h4>前置门控</h4>
      <div class="curr-insp-prereq">
        ${prereqNodes.map(pn => `<span data-ok="${pn.status === 'mastered' ? 1 : 0}">${esc(pn.id)} ${pn.status === 'mastered' ? '✓' : '…'}</span>`).join('')}
      </div>
      ${!prereqOk && n.status === 'locked' ? '<p style="font:400 11.5px/1.5 var(--rh-f-mono);color:var(--rh-danger);margin:4px 0 0">需先通过所有前置单元的严格验收方可解锁。</p>' : ''}
    </div>` : ''}
    <div class="curr-insp-section">
      <h4>绑定材料 (${bound.length})</h4>
      <div class="curr-insp-matlist">
        ${bound.length ? bound.map(m => `
          <div class="curr-insp-mat">
            <i class="${m.status === 'need_upload' ? 'curr-need' : ''}"></i>
            ${carrierBadgeHtml(m)}
            ${m.url ? `<a href="${esc(m.url)}" target="_blank" rel="noopener" title="${esc(m.title)}">${esc(m.id)} ${esc(m.title.length > 34 ? m.title.slice(0, 34) + '…' : m.title)}</a>` : `<span>${esc(m.id)} ${esc(m.title)}</span>`}
            ${(() => { const sc = scopeFor(n, m); return `<small class="curr-insp-scope" data-src="${sc.src}" title="${esc(sc.full)}">${esc(n.id)} 切片：${esc(sc.label)}</small>`; })()}
          </div>`).join('')
        : '<span style="font-size:11.5px;color:var(--rh-ink-4)">暂无绑定材料</span>'}
      </div>
    </div>
    <div class="curr-insp-section">
      <h4>12 格微课灯带</h4>
      ${renderLightbandHtml(n)}
    </div>
    <div class="curr-insp-actions">
      ${n.status !== 'locked' && !(n.lessons || []).length
        ? `<button class="curr-btn curr-solid" id="curr-insp-plan">规划此单元微课</button>` : ''}
      ${n.status !== 'locked'
        ? `<button class="curr-cta" id="curr-insp-enter">剖开此单元 · 进入深度学习 →<i></i></button>` : ''}
    </div>`;

  $('#curr-insp-plan')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    const prev = btn.textContent;
    btn.disabled = true;
    btn.textContent = '正在规划 12 节微课…';
    try {
      toast('正在规划微课目录…');
      const r = await api('POST', `/api/projects/${p.id}/nodes/${n.id}/plan-lessons`);
      S.project = r.project;
      S.step = 3;
      renderV03({ quiet: true });
      toast('微课目录已生成', 'ok');
    } catch (e) {
      btn.disabled = false;
      btn.textContent = prev;
      toast(`规划失败：${e.message}`, 'error');
    }
  });
  $('#curr-insp-enter')?.addEventListener('click', () => {
    S.step = 4;
    S.lessonIdx = null;
    S.lessonPage = 0;
    S.examOpen = false;
    renderAll();
  });
}


// ── 04 深度学习舱 ─────────────────────────────────────────────────────────────
const GEN_LABEL = { succeeded: '已生成', idle: '待生成', queued: '排队中', running: '生成中', failed: '失败' };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function curNode() {
  const p = S.project;
  return (p?.nodes || []).find(x => x.id === S.nodeId) || p?.nodes?.[0] || null;
}
function curLesson(n) {
  return (n?.lessons || []).find(l => l.no === S.lessonIdx) || null;
}
function isPendingLesson(l) {
  return !['succeeded', 'queued', 'running'].includes(l.gen?.status || 'idle');
}

function syncShellFlags() {
  const app = $('#app');
  if (!app) return;
  app.dataset.theater = S.step === 4 && S.theater && !S.examOpen ? '1' : '0';
  app.dataset.exam = S.step === 4 && S.examOpen ? '1' : '0';
}

function tutorThreadsOf(p, nodeId) {
  const list = Array.isArray(p?.tutorThreads?.[nodeId]) ? p.tutorThreads[nodeId] : [];
  if (list.length) return list;
  const legacy = Array.isArray(p?.tutor?.[nodeId]) ? p.tutor[nodeId] : [];
  if (!legacy.length) return [];
  const firstUser = legacy.find(m => m.role === 'user');
  const rawTitle = String(firstUser?.content || '').replace(/^\/[^\s]+\s*/g, '').replace(/\s+/g, ' ').trim();
  return [{
    id: `th-legacy-${nodeId}`,
    title: rawTitle ? (rawTitle.length > 28 ? `${rawTitle.slice(0, 28)}…` : rawTitle) : '历史对话',
    lessonNo: firstUser?.lessonNo || '',
    createdAt: legacy[0]?.at || '',
    updatedAt: legacy[legacy.length - 1]?.at || '',
    turns: legacy,
  }];
}

function mapTutorTurns(turns) {
  return (turns || []).map(m => ({
    role: m.role === 'user' ? 'user' : 'ai',
    text: m.content,
    lessonNo: m.lessonNo,
    slidePage: m.slidePage,
    whiteboard: m.whiteboard || null,
    anatomy: m.anatomy || null,
    teaching: m.role === 'assistant' ? (m.teaching || null) : null,
    at: m.at || '',
  }));
}

function hydrateTutorForNode(p, nodeId) {
  const threads = tutorThreadsOf(p, nodeId);
  const activeId = p?.activeTutorThread?.[nodeId];
  const active = threads.find(th => th.id === activeId) || threads[0] || null;
  S.tutorThreadId = active?.id || null;
  S.tutorShowAll = false;
  S.tutorHistoryOpen = false;
  S.tutorHistory = active ? mapTutorTurns(active.turns) : mapTutorTurns(p?.tutor?.[nodeId] || []);
}

function renderTutorThreadBarHtml(p, n) {
  const threads = tutorThreadsOf(p, n.id);
  const active = threads.find(th => th.id === S.tutorThreadId) || threads[0] || null;
  const title = active?.title || '新对话';
  const count = threads.length;
  const listHtml = S.tutorHistoryOpen ? `
    <div class="curr-mt-thpop" id="curr-mt-thpop" role="menu">
      <div class="curr-mt-thpop-hd"><span>本单元历史对话（${count}）</span><small>JSONL + 主档双落盘 · 永不丢失</small></div>
      ${count ? `<div class="curr-mt-thlist">${threads.map(th => {
        const turns = th.turns || [];
        const rounds = Math.ceil(turns.filter(t => t.role === 'user').length || turns.length / 2);
        const hasWb = turns.some(t => t.whiteboard);
        const isAct = active && th.id === active.id;
        return `<button type="button" class="curr-mt-thitem" data-thid="${esc(th.id)}" data-on="${isAct ? 1 : 0}" role="menuitem">
          <span class="curr-mt-thname">${isAct ? '● ' : ''}${esc(th.title || '新对话')}</span>
          <small>${th.lessonNo ? `L${esc(th.lessonNo)} · ` : ''}${rounds} 轮${hasWb ? ' · 白板' : ''}${th.updatedAt ? ` · ${fmtDate(th.updatedAt).slice(5)} ${fmtTime(th.updatedAt)}` : ''}</small>
        </button>`;
      }).join('')}</div>` : '<p class="curr-mt-thempty">尚无历史对话，发问后会自动归档。</p>'}
    </div>` : '';
  return `<div class="curr-mt-thbar">
    <button type="button" class="curr-mt-thbtn" id="curr-tutor-hist" aria-expanded="${S.tutorHistoryOpen ? 'true' : 'false'}" title="切换本单元历史伴学会话">
      <span class="curr-mt-thtitle">${esc(title)}</span>
      <small>历史${count ? ` (${count})` : ''} ▾</small>
    </button>
    <button type="button" class="curr-mt-newbtn" id="curr-tutor-new" title="开启干净新对话（旧对话自动保留，长期侧写不丢）">+ 新对话</button>
    ${listHtml}
  </div>`;
}

function renderTutorThreadBar() {
  const host = $('#curr-tutor-thbar');
  const p = S.project;
  const n = curNode();
  if (!host || !p || !n) return;
  host.innerHTML = renderTutorThreadBarHtml(p, n);
  $('#curr-tutor-hist', host)?.addEventListener('click', (e) => {
    e.stopPropagation();
    S.tutorHistoryOpen = !S.tutorHistoryOpen;
    renderTutorThreadBar();
  });
  $('#curr-tutor-new', host)?.addEventListener('click', async () => {
    if (S.tutorBusy) { toast('导师正在回答上一问'); return; }
    try {
      const r = await api('POST', `/api/projects/${p.id}/nodes/${n.id}/tutor/threads`, {
        lessonNo: S.lessonIdx || undefined,
      });
      if (r.project) S.project = r.project;
      tutorSpeakStop();
      hydrateTutorForNode(S.project || p, n.id);
      opts.onOpenWhiteboard?.(null);
      renderTutorThreadBar();
      renderTutorBody();
      $('#curr-tutor-ta')?.focus();
      toast('已开启新对话，旧对话已保存在历史中', 'ok');
    } catch (err) {
      toast(`新建对话失败：${err.message}`, 'error');
    }
  });
  $$('[data-thid]', host).forEach(btn => btn.addEventListener('click', async () => {
    if (S.tutorBusy) { toast('导师正在回答上一问'); return; }
    const tid = btn.dataset.thid;
    if (!tid) return;
    if (tid === S.tutorThreadId) { S.tutorHistoryOpen = false; renderTutorThreadBar(); return; }
    try {
      const r = await api('PUT', `/api/projects/${p.id}/nodes/${n.id}/tutor/threads/${encodeURIComponent(tid)}/activate`);
      if (r.project) S.project = r.project;
      tutorSpeakStop();
      hydrateTutorForNode(S.project || p, n.id);
      opts.onOpenWhiteboard?.(null);
      renderTutorThreadBar();
      renderTutorBody();
    } catch (err) {
      toast(`切换对话失败：${err.message}`, 'error');
    }
  }));
}

function renderV04() {
  const v = $('#curr-v04');
  if (!v) return;
  const p = S.project;
  if (!p) return;
  const n = curNode();
  if (!n) { v.innerHTML = '<div class="curr-gen-empty"><div class="curr-gen-empty-box"><b>暂无单元</b><p>请先在 02 聚合技能地图。</p></div></div>'; return; }
  S.nodeId = n.id;
  const lessons = n.lessons || [];
  if (!lessons.some(l => l.no === S.lessonIdx)) {
    S.lessonIdx = lessons[0]?.no || null;
    S.lessonPage = lessons[0]?.progress?.page || 0;
  }
  if (S.tutorNode !== n.id) {
    tutorSpeakStop();
    S.tutorNode = n.id;
    hydrateTutorForNode(p, n.id);
    opts.onOpenWhiteboard?.(null);
    opts.onOpenAnatomy?.(null);
  }
  const lpLens = lpOf(p)?.disciplineLens || null;
  v.dataset.theater = S.theater ? '1' : '0';
  v.innerHTML = `
    <div class="curr-lessons-panel" id="curr-lessons-panel"></div>
    <div class="curr-stage" id="curr-stage"></div>
    <aside class="curr-tutor-panel curr-mt" id="curr-tutor-panel" data-collapsed="${S.tutorCollapsed ? 1 : 0}" aria-label="伴学批注">
      <button class="curr-mt-rail" id="curr-mt-rail" title="展开伴学">${MT_ICON.expand}<span>伴学</span></button>
      <header class="curr-mt-head">
        <div class="curr-mt-title"><b>伴学批注</b><small>TUTOR</small>
          ${lpLens ? `<span class="curr-lens-pill" title="学科自动教授魂：${esc(lpLens.label)}（${esc(lpLens.focus)}）">${esc(lpLens.shortBadge)}</span>` : ''}
          <button class="curr-lp-badge" id="curr-lp-badge" data-open-profile="profile" title="学习者侧写、Hermes 后台画像与对话落盘">${MT_ICON.file}<span>侧写 · <b>${lpDiff(p)}</b></span></button>
          <button class="curr-mt-tog" id="curr-tutor-tog" title="收起伴学" aria-label="收起伴学">${MT_ICON.collapse}</button></div>
        <div class="curr-mt-refs" id="curr-tutor-mounts">${tutorMountsHtml(p, n)}</div>
        <div id="curr-tutor-thbar"></div>
      </header>
      <div class="curr-mt-body" id="curr-tutor-body"></div>
      <div class="curr-mt-foot">
        <div class="curr-mt-chips" id="curr-mt-chips" ${S.tutorHistory.length ? '' : 'hidden'}>
          ${MT_CHIPS.map(q => `<button data-q="${esc(q)}">${esc(q.replace(/？$/, ''))}</button>`).join('<i aria-hidden="true">·</i>')}
        </div>
        <div class="curr-mt-box">
          <div class="curr-slash-pop" id="curr-slash-pop" role="listbox" aria-label="召唤指令" hidden></div>
          <textarea id="curr-tutor-ta" placeholder="在页边写下你的疑问…（输入 / 召唤 精讲·练习·白板·原理机·闯关）" rows="2"></textarea>
          <div class="curr-mt-box-row">
            <span class="curr-slash-chips" id="curr-slash-chips">${slashChipsHtml()}</span>
            <span class="curr-mt-hint" id="curr-tutor-hint">${esc(tutorHintText())}</span>
            <button class="curr-mt-send" id="curr-tutor-send" title="发送" aria-label="发送">${MT_ICON.send}</button>
          </div>
        </div>
      </div>
    </aside>`;

  renderLessonsPanel();
  renderTutorThreadBar();
  renderTutorBody();

  $('#curr-tutor-tog', v)?.addEventListener('click', () => setTutorCollapsed(true));
  $('#curr-mt-rail', v)?.addEventListener('click', () => setTutorCollapsed(false));
  $('#curr-tutor-send', v)?.addEventListener('click', () => sendTutor());
  $('#curr-tutor-panel', v)?.addEventListener('click', (e) => {
    const sgBtn = e.target.closest('.curr-sg-yes, .curr-sg-no');
    if (sgBtn) {
      e.preventDefault();
      const item = S.tutorHistory[Number(sgBtn.dataset.ti)];
      const sg = item?.teaching?.suggest;
      if (!sg) return;
      item.suggestDone = true;
      const yes = sgBtn.classList.contains('curr-sg-yes');
      signal({ kind: yes ? 'tool_accept' : 'tool_decline', tool: sg.tool });
      renderTutorBody();
      if (yes) runSlashTool(sg.tool, sg.concept || '', item.text || '');
      return;
    }
    const ndBtn = e.target.closest('.curr-nudge-opt');
    if (ndBtn) {
      e.preventDefault();
      const item = S.tutorHistory[Number(ndBtn.dataset.ti)];
      const oi = Number(ndBtn.dataset.oi);
      const opt = item?.nudge?.options?.[oi];
      if (!item || !opt) return;
      item.nudgeDone = true;
      const dismiss = oi === item.nudge.options.length - 1;
      signal({ kind: dismiss ? 'nudge_dismissed' : 'nudge_replied' });
      renderTutorBody();
      if (!dismiss) sendTutor(opt);
      return;
    }
    if (e.target.closest('.curr-mt-game-btn')) { e.preventDefault(); runSlashTool('game', '', ''); return; }
    const wbBtn = e.target.closest('.curr-wb-open');
    if (wbBtn) {
      e.preventDefault();
      const item = S.tutorHistory[Number(wbBtn.dataset.ti)];
      if (item?.whiteboard) opts.onOpenWhiteboard?.(item.whiteboard);
      return;
    }
    const anatTrayBtn = e.target.closest('.curr-mt-anat-btn');
    if (anatTrayBtn) {
      e.preventDefault();
      const anats = Array.isArray(S.project?.anatomies?.[S.nodeId]) ? S.project.anatomies[S.nodeId] : [];
      if (anats.length === 1) {
        const a = anats[0];
        opts.onOpenAnatomy?.({
          artifact: a,
          loading: false,
          concept: a.concept,
          turnAt: a.turnAt || undefined,
        });
        return;
      }
      const pop = $('#curr-mt-anat-pop', v);
      if (pop) {
        const willOpen = pop.hidden;
        pop.hidden = !willOpen;
        anatTrayBtn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
      }
      return;
    }
    const anatTrayItem = e.target.closest('.curr-mt-anat-item');
    if (anatTrayItem) {
      e.preventDefault();
      const anats = Array.isArray(S.project?.anatomies?.[S.nodeId]) ? S.project.anatomies[S.nodeId] : [];
      const found = anats.find(a => a.id === anatTrayItem.dataset.aid) || anats[Number(anatTrayItem.dataset.ai)];
      const pop = $('#curr-mt-anat-pop', v);
      if (pop) pop.hidden = true;
      $('.curr-mt-anat-btn', v)?.setAttribute('aria-expanded', 'false');
      if (found) {
        opts.onOpenAnatomy?.({
          artifact: found,
          loading: false,
          concept: found.concept,
          turnAt: found.turnAt || undefined,
        });
      }
      return;
    }
    const anatOpen = e.target.closest('.curr-an-open');
    if (anatOpen) {
      e.preventDefault();
      const item = S.tutorHistory[Number(anatOpen.dataset.ti)];
      if (item?.anatomy) {
        opts.onOpenAnatomy?.({
          artifact: item.anatomy,
          loading: false,
          concept: item.anatomy.concept,
          contextText: item.text,
          turnAt: item.at || undefined,
        });
      }
      return;
    }
    const anatGen = e.target.closest('.curr-tanat');
    if (anatGen) {
      e.preventDefault();
      const idx = Number(anatGen.dataset.ti);
      const item = S.tutorHistory[idx];
      const prevUser = idx > 0 && S.tutorHistory[idx - 1]?.role === 'user' ? S.tutorHistory[idx - 1].text : '';
      const concept = item?.whiteboard?.title || prevUser || firstSentence(item?.text || '');
      if (concept) void buildAnatomy(concept, item?.text || '', item?.at || undefined, false, idx);
      return;
    }
    const sp = e.target.closest('.curr-tspeak');
    if (sp) { e.preventDefault(); tutorSpeakToggle(Number(sp.dataset.ti)); return; }
    const cpb = e.target.closest('.curr-tcp');
    if (cpb) { e.preventDefault(); tutorCheckpoint(Number(cpb.dataset.ti)); return; }
    const lpb = e.target.closest('[data-open-profile]');
    if (lpb) { e.preventDefault(); openProfile(lpb.dataset.openProfile); return; }
    const q = e.target.closest('[data-q]');
    if (q) { const ta = $('#curr-tutor-ta'); if (ta) { ta.value = q.dataset.q; ta.focus(); } return; }
    const b = e.target.closest('.curr-mref');
    if (!b) return;
    e.preventDefault();
    voicePause();
    openEvidence(b.dataset.mid);
  });
  bindSlash(v);

  renderV04Stage();
  syncShellFlags();
}

function renderLessonsPanel() {
  const box = $('#curr-lessons-panel');
  if (!box) return;
  const p = S.project;
  const n = curNode();
  if (!p || !n) return;
  const lessons = n.lessons || [];
  const keepScroll = $('.curr-lp-list', box)?.scrollTop || 0;
  const q = S.genQueue && S.genQueue.nodeId === n.id && S.genQueue.pid === p.id ? S.genQueue : null;
  const pending = lessons.filter(isPendingLesson);
  const maicOk = !!S.health?.openmaicReady;
  const canQueue = !S.genQueue && pending.length > 0 && maicOk && n.status !== 'locked';
  const done = lessons.filter(l => l.gen?.status === 'succeeded').length;
  const cur = curLesson(n);
  const curGs = cur?.gen?.status || 'idle';
  const qTitle = !maicOk ? 'OpenMAIC 未在线' : !pending.length ? '全部微课已生成或在生成中' : S.genQueue && !q ? '其他单元的队列正在运行' : '按顺序逐节串行调用生成，上一节结束才发下一节';

  box.innerHTML = `
    <div class="curr-lp-head">
      <b title="${esc(n.id)} · ${esc(n.title)}">${esc(n.id)} · ${esc(n.title)}</b>
      <small>${done}/12 已生成 · ${lessons.filter(l => (l.progress?.seen || []).length).length} 节在读</small>
      <div class="curr-lp-meter" aria-label="已生成 ${done}/${lessons.length || 12} 节"><span>已生成 <b>${done}</b>/${lessons.length || 12} 节</span>
        <i>${(lessons.length ? lessons : Array(12).fill({})).map(l => `<em data-g="${esc(l.gen?.status || 'idle')}"></em>`).join('')}</i></div>
      ${lessons.length ? `<div class="curr-queue" data-run="${q ? 1 : 0}">
        ${q
          ? `<span class="curr-queue-st"><i></i>队列 ${Math.min(q.idx + 1, q.items.length)}/${q.items.length} · 第 ${esc(q.items[Math.min(q.idx, q.items.length - 1)])} 节${q.stop ? ' · 停止中' : ''}</span>
             <button class="curr-queue-btn" id="curr-queue-stop" ${q.stop ? 'disabled' : ''}>停止队列</button>`
          : `<button class="curr-queue-btn" id="curr-queue-start" ${canQueue ? '' : 'disabled'} title="${qTitle}">续生下 ${Math.max(1, Math.min(3, pending.length))} 节 ▸▸</button>`}
      </div>` : ''}
    </div>
    <div class="curr-lp-list">
      ${lessons.map(l => {
        const gs = l.gen?.status || 'idle';
        const inQ = q && q.items.includes(l.no) && q.items.indexOf(l.no) >= q.idx;
        const total = l.classroom?.scenes?.length || 0;
        const seen = (l.progress?.seen || []).length;
        const refs = [...new Set(String(l.anchor || '').match(/\bM\d{2}\b/g) || [])];
        const slot = gs === 'succeeded' ? 'done' : ['queued', 'running'].includes(gs) ? 'rec' : gs === 'failed' ? 'fail' : 'empty';
        const badge = slot === 'done' ? `${Math.min(seen, total) || 0}/${total}`
          : slot === 'rec' ? '● REC 灌录中' : slot === 'fail' ? '失败' : inQ ? '队列中' : '待灌录';
        return `
          <button class="curr-lesson-item curr-reelslot" data-no="${esc(l.no)}" data-slot="${slot}" aria-current="${S.lessonIdx === l.no ? 'true' : 'false'}"
            style="--read:${total ? Math.min(1, seen / total) : 0}">
            <span class="curr-reel-water" aria-hidden="true"><i></i></span>
            <span class="curr-lesson-no">${esc(l.no)}</span>
            <span class="curr-reel-main">
              <span class="curr-lesson-name">${esc(l.title)}</span>
              ${refs.length ? `<span class="curr-reel-refs">${refs.map(r => `<em>${esc(r)}</em>`).join('')}</span>` : ''}
            </span>
            <span class="curr-lesson-badge" data-g="${esc(gs)}" data-slot="${slot}">${badge}</span>
          </button>`;
      }).join('') || '<p class="curr-lp-empty">本单元尚未规划微课。</p>'}
    </div>
    <nav class="curr-spine" aria-label="微课书脊索引">
      ${lessons.map(l => `
        <button class="curr-spine-item" data-no="${esc(l.no)}" data-g="${esc(l.gen?.status || 'idle')}" data-read="${(l.progress?.seen || []).length ? 1 : 0}"
          aria-current="${S.lessonIdx === l.no ? 'true' : 'false'}" data-tip="${esc(`${l.no} · ${l.title} · ${GEN_LABEL[l.gen?.status || 'idle'] || ''}`)}" aria-label="${esc(`${l.no} ${l.title}`)}">
          <b>${esc(l.no)}</b><i></i>
        </button>`).join('')}
    </nav>
    <div class="curr-lp-actions">
      ${n.status !== 'locked' && !lessons.length ? `<button class="curr-btn curr-solid" id="curr-plan-lessons">规划 12 节微课</button>` : ''}
      ${cur && curGs !== 'succeeded'
        ? `<button class="curr-btn curr-solid" id="curr-gen-lesson" ${['queued', 'running'].includes(curGs) || !maicOk ? 'disabled' : ''} title="${maicOk ? '' : 'OpenMAIC 未在线'}">
            ${['queued', 'running'].includes(curGs) ? '生成中…' : curGs === 'failed' ? '重试生成当前节' : '生成当前节微课'}</button>` : ''}
      ${n.status !== 'locked' ? `<button class="curr-btn curr-exam-entry curr-exam-gate" id="curr-open-exam"><span>严格验收 →</span><small>EXAM GATE · 伴学隔离</small></button>` : ''}
    </div>`;

  const list = $('.curr-lp-list', box);
  if (list && keepScroll) list.scrollTop = keepScroll;

  $$('.curr-lesson-item, .curr-spine-item', box).forEach(b => b.addEventListener('click', () => selectLesson(b.dataset.no)));
  $$('.curr-spine-item', box).forEach(b => {
    b.addEventListener('mouseenter', () => showTip(b, b.dataset.tip, 'right'));
    b.addEventListener('mouseleave', hideTip);
    b.addEventListener('focus', () => showTip(b, b.dataset.tip, 'right'));
    b.addEventListener('blur', hideTip);
  });
  $('#curr-plan-lessons', box)?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = '正在规划 12 节微课…';
    try {
      toast('正在规划微课…');
      const r = await api('POST', `/api/projects/${p.id}/nodes/${n.id}/plan-lessons`);
      S.project = r.project; S.lessonIdx = null; renderV04();
      toast('微课目录已生成', 'ok');
    } catch (err) { toast(`规划失败：${err.message}`, 'error'); renderLessonsPanel(); }
  });
  $('#curr-gen-lesson', box)?.addEventListener('click', () => generateLesson(cur));
  $('#curr-queue-start', box)?.addEventListener('click', () => runGenQueue());
  $('#curr-queue-stop', box)?.addEventListener('click', () => {
    if (S.genQueue) { S.genQueue.stop = true; toast('队列将在当前节结束后停止（当前节在服务端继续完成）'); renderLessonsPanel(); }
  });
  $('#curr-open-game', box)?.addEventListener('click', () => {
    const saved = Array.isArray(p.games?.[n.id]) ? p.games[n.id] : [];
    if (saved.length > 0) {
      const latest = saved[saved.length - 1];
      opts.onOpenGame?.({
        artifact: latest,
        loading: false,
        unitTitle: `${n.id} · ${n.title}`,
        focusConcept: latest.focusConcept,
        progress: null,
      });
    } else {
      void buildGame('', false);
    }
  });
  $('#curr-open-exam', box)?.addEventListener('click', () => openExam());
}

function selectLesson(no) {
  const n = curNode();
  const l = (n?.lessons || []).find(x => x.no === no);
  if (!l) return;
  S.lessonIdx = no;
  S.lessonPage = 0;
  hideTip();
  voiceStop();
  renderLessonsPanel();
  renderV04Stage();
}

async function generateLesson(lesson) {
  const p = S.project, n = curNode();
  if (!lesson || !p || !n) return;
  try {
    toast('正在发起生成…');
    const r = await api('POST', `/api/projects/${p.id}/nodes/${n.id}/lessons/${lesson.no}/generate`);
    S.project = r.project;
    refresh04(n.id, lesson.no);
    startGenPoll(p.id, n.id, lesson.no);
  } catch (e) { toast(`生成失败：${e.message}`, 'error'); }
}

// 续生队列：逐节串行，上一节结束后才发下一节
async function runGenQueue() {
  const p = S.project, n = curNode();
  if (!p || !n || S.genQueue) return;
  const items = (n.lessons || []).filter(isPendingLesson).slice(0, 3).map(l => l.no);
  if (!items.length) return;
  const q = S.genQueue = { pid: p.id, nodeId: n.id, items, idx: 0, stop: false };
  toast(`续生队列启动：第 ${items.join('、')} 节`, 'ok');
  for (; q.idx < items.length; q.idx++) {
    if (q.stop || S.project?.id !== q.pid) break;
    const no = items[q.idx];
    refresh04(q.nodeId, null);
    try {
      const r = await api('POST', `/api/projects/${q.pid}/nodes/${q.nodeId}/lessons/${no}/generate`);
      if (S.project?.id === q.pid) S.project = r.project;
      refresh04(q.nodeId, no);
      startGenPoll(q.pid, q.nodeId, no);
      const fin = await waitLessonDone(q, no);
      if (fin === 'failed') toast(`第 ${no} 节生成失败，队列继续下一节`, 'error');
    } catch (e) {
      toast(`第 ${no} 节发起失败：${e.message}`, 'error');
      if (e.code === 'OPENMAIC_UNAVAILABLE' || e.code === 'NODE_LOCKED') break;
    }
  }
  const stopped = q.stop;
  S.genQueue = null;
  refresh04(q.nodeId, null);
  toast(stopped ? '续生队列已停止' : '续生队列已完成', 'ok');
}

async function waitLessonDone(q, no) {
  for (;;) {
    await sleep(2000);
    if (q.stop) return 'stopped';
    if (S.project?.id !== q.pid) return 'gone';
    const l = S.project.nodes?.find(x => x.id === q.nodeId)?.lessons?.find(x => x.no === no);
    const gs = l?.gen?.status;
    if (gs === 'succeeded' || gs === 'failed') return gs;
  }
}

// 局部刷新 04：目录总刷新；仅当刷新的就是当前课节时才重绘舞台
function refresh04(nodeId, lessonNo) {
  if (S.step !== 4 || S.nodeId !== nodeId) return;
  renderLessonsPanel();
  if (!S.examOpen && (lessonNo == null ? false : lessonNo === S.lessonIdx)) renderV04Stage();
}

function setTutorCollapsed(c) {
  S.tutorCollapsed = c;
  const panel = $('#curr-tutor-panel');
  if (panel) panel.dataset.collapsed = c ? '1' : '0';
}
function setTutorMode(mode) {
  if (!TUTOR_MODE_LABEL[mode]) return;
  S.slash = { ...(S.slash || {}), mode };
  renderSlashChips();
}

function setTutorPersona(k) {
  if (!TUTOR_PERSONAS.some(x => x[0] === k)) return;
  S.slash = { ...(S.slash || {}), persona: k };
  renderSlashChips();
}
function tutorHintText() {
  const s = S.slash || {};
  if (s.pendingTool) return '输入概念后 Enter 立即生成 · 留空 Enter 用本节主题';
  return s.mode || s.persona || s.whiteboard ? '指令只对本问生效 · Enter 发送' : '教学导演自动选教法 · / 召唤 · Enter 发送';
}
function syncProfileBadges() {
  const d = lpDiff();
  $$('.curr-lp-badge b').forEach(b => { b.textContent = d; });
}

function setTheater(on) {
  if (S.step !== 4 || S.examOpen) return;
  if (on === S.theater) return;
  S.theater = on;
  if (on) { S.tutorPrevCollapsed = S.tutorCollapsed; setTutorCollapsed(true); }
  else setTutorCollapsed(S.tutorPrevCollapsed);
  const v = $('#curr-v04');
  if (v) v.dataset.theater = on ? '1' : '0';
  $('#curr-theater')?.setAttribute('aria-pressed', on ? 'true' : 'false');
  hideTip(); hideSelTool();
  syncShellFlags();
}

// 通用悬浮提示
let tipEl = null;
function showTip(target, text, side) {
  hideTip();
  if (!text) return;
  tipEl = el('div', 'curr-mx-tip');
  tipEl.textContent = text;
  rootEl.appendChild(tipEl);
  const r = target.getBoundingClientRect();
  const tw = tipEl.offsetWidth, th = tipEl.offsetHeight;
  let left, top;
  if (side === 'right') { left = r.right + 8; top = r.top + r.height / 2 - th / 2; }
  else { left = r.left + r.width / 2 - tw / 2; top = r.top - th - 8; if (top < 8) top = r.bottom + 8; }
  left = Math.max(8, Math.min(window.innerWidth - tw - 8, left));
  top = Math.max(8, Math.min(window.innerHeight - th - 8, top));
  tipEl.style.left = `${left}px`; tipEl.style.top = `${top}px`;
}
function hideTip() { tipEl?.remove(); tipEl = null; }

function renderV04Stage() {
  const stage = $('#curr-stage');
  if (!stage) return;
  const p = S.project;
  const n = curNode();
  if (!p || !n) return;
  hideSelTool();
  syncShellFlags();
  if (S.examOpen) { voiceStop(); opts.onOpenWhiteboard?.(null); opts.onOpenAnatomy?.(null); opts.onOpenGame?.(null); renderExam(stage, p, n); return; }
  const lesson = curLesson(n);
  if (!lesson) {
    stage.innerHTML = `<div class="curr-gen-empty"><div class="curr-gen-empty-box">
      <b>${esc(n.id)}</b><p>暂无微课。请在左侧选择课节或先规划微课目录。</p></div></div>`;
    return;
  }

  const scenes = lesson.classroom?.scenes || [];
  const hasSlides = scenes.length > 0;
  const pg = Math.max(0, Math.min(Math.max(0, scenes.length - 1), S.lessonPage));
  S.lessonPage = pg;
  const curScene = hasSlides ? (scenes[pg] || null) : null;

  const vkey = `${p.id}/${n.id}/${lesson.no}/${pg}`;
  if (VOICE.key && VOICE.key !== vkey && !VOICE.handoff) voiceStop();
  VOICE.viewKey = vkey;
  const lineEntries = curScene ? sceneLineEntries(curScene) : [];
  VOICE.viewLines = lineEntries.map(x => x.text);
  VOICE.viewMeta = lineEntries;
  if (VOICE.key !== VOICE.viewKey) VOICE.scriptOpen = false;

  const gs = lesson.gen?.status || 'idle';
  const classroomUrl = lesson.classroom?.url || '';
  const seenSet = new Set((lesson.progress?.seen || []).map(Number));
  const genRunning = gs === 'queued' || gs === 'running';
  const TYPE_LABEL = { slide: '讲解', quiz: '小测', interactive: '互动' };
  const TYPE_TAG = { quiz: 'QUIZ', interactive: 'LAB' };
  const pad2 = (x) => String(x).padStart(2, '0');
  const noteN = notesLoad().length;

  stage.innerHTML = `
    <div class="curr-stage-nav">
      <span class="curr-stage-no">${esc(lesson.no)}</span>
      <h3 title="${esc(lesson.title)}">${esc(lesson.title)}</h3>
      ${hasSlides ? `
        <div class="curr-stage-pager">
          <button id="curr-prev-page" ${pg === 0 ? 'disabled' : ''} aria-label="上一页">‹</button>
          <span class="curr-slide-count">SLIDE <b>${pad2(pg + 1)}</b> / ${pad2(scenes.length)}</span>
          <button id="curr-next-page" ${pg >= scenes.length - 1 ? 'disabled' : ''} aria-label="下一页">›</button>
        </div>` : ''}
      <button class="curr-notes-btn" id="curr-notes-btn" ${noteN ? '' : 'hidden'} aria-pressed="${NOTES.open ? 'true' : 'false'}" title="考前手摘便签">便签 (<b>${noteN}</b>)</button>
      <button class="curr-theater-btn" id="curr-theater" aria-pressed="${S.theater ? 'true' : 'false'}" title="剧场模式（快捷键 F）"><i></i>剧场模式<kbd>F</kbd></button>
      ${classroomUrl ? `<a class="curr-stage-openlink" href="${esc(classroomUrl)}" target="_blank" rel="noopener">OpenMAIC ↗</a>` : ''}
    </div>
    ${hasSlides ? voiceBarHtml() : ''}
    <div class="curr-proj" id="curr-proj" data-has="${hasSlides ? 1 : 0}">
      ${hasSlides ? '<span class="curr-proj-c" data-c="tl"></span><span class="curr-proj-c" data-c="tr"></span><span class="curr-proj-c" data-c="bl"></span><span class="curr-proj-c" data-c="br"></span>' : ''}
      <div class="curr-slide-wrap" id="curr-slide-wrap">${hasSlides ? '' : renderSlideEmpty(lesson)}</div>
    </div>
    <div class="curr-stage-foot">
      ${hasSlides ? `
      <div class="curr-stage-trail curr-filmstrip" aria-label="页面进度">
        ${scenes.map((s, i) => `
          <button class="curr-trail-dot" data-pg="${i}" data-cur="${i === pg ? 1 : 0}" data-seen="${seenSet.has(i) ? 1 : 0}" data-type="${esc(s.type)}"
            aria-label="${esc(`第 ${i + 1} 页 · ${TYPE_LABEL[s.type] || s.type} · ${s.title || ''}`)}"
            data-tip="${esc(`${pad2(i + 1)} · ${TYPE_LABEL[s.type] || s.type}\n${s.title || ''}`)}"><span>${i + 1}</span>${TYPE_TAG[s.type] ? `<em>${TYPE_TAG[s.type]}</em>` : ''}</button>`).join('')}
        <small class="curr-trail-cap">${curScene ? `${TYPE_LABEL[curScene.type] || esc(curScene.type)} · ${esc(curScene.title || '')}` : ''}</small>
      </div>` : ''}
      <div class="curr-anchor">
        <span class="curr-anchor-tag">原书锚点</span>
        <span class="curr-anchor-text" title="${esc(lesson.anchor || '')}">${lesson.anchor ? renderAnchorHtml(lesson.anchor) : '<em>本节未标注材料锚点</em>'}</span>
        ${(() => {
          const ap = n.anchors || null;
          const cnt = ap
            ? (ap.textbookAnchors?.length || 0) + (ap.repoAnchors?.length || 0) + (ap.videoAnchors?.length || 0)
            : 0;
          return `<button class="curr-anchor-btn curr-anchor-inspect" id="curr-anchor-inspect" title="查看从 02 藏书真实抽取的 PDF 原文页码、GitHub 代码行段与视频切片">${cnt ? `真实原文 (${cnt})` : '抽取真实原文'}</button>`;
        })()}
        ${lesson.anchor ? `<button class="curr-anchor-btn" id="curr-anchor-ask">按锚点精讲 ↗</button>` : ''}
      </div>
    </div>
    <div class="curr-anchor-pop" id="curr-anchor-pop" hidden></div>
    ${genRunning ? `
    <div class="curr-stage-genbar">
      <div class="curr-genbar-top">
        <span class="curr-genbar-msg">${esc(lesson.gen?.message || lesson.gen?.step || '生成中…')}</span>
        <span class="curr-genbar-pct">${lesson.gen?.progress || 0}%</span>
      </div>
      <div class="curr-genbar-rail"><i style="width:${lesson.gen?.progress || 0}%"></i></div>
    </div>` : ''}
    <aside class="curr-notes" id="curr-notes" hidden></aside>`;

  if (hasSlides && curScene) renderScene(curScene, pg, lesson);
  if (hasSlides && !seenSet.has(pg)) saveLessonProgress(p, n, lesson);

  $$('.curr-trail-dot', stage).forEach(d => {
    d.addEventListener('click', () => { hideTip(); goPage(Number(d.dataset.pg)); });
    d.addEventListener('mouseenter', () => showTip(d, d.dataset.tip));
    d.addEventListener('mouseleave', hideTip);
  });
  $('#curr-prev-page', stage)?.addEventListener('click', () => goPage(pg - 1));
  $('#curr-next-page', stage)?.addEventListener('click', () => goPage(pg + 1));
  $('#curr-theater', stage)?.addEventListener('click', () => setTheater(!S.theater));
  $('#curr-retry-gen', stage)?.addEventListener('click', () => generateLesson(lesson));
  $('#curr-anchor-ask', stage)?.addEventListener('click', () => {
    askTutor('breakdown', `请结合本节的材料锚点「${lesson.anchor}」，精讲第 ${lesson.no} 节《${lesson.title}》的核心内容：先指出该锚点在材料中讲了什么，再串起本节要点。`);
  });
  $('#curr-anchor-inspect', stage)?.addEventListener('click', () => {
    toggleAnchorPopover(stage, p, n, lesson);
  });
  $('#curr-notes-btn', stage)?.addEventListener('click', () => { NOTES.open = !NOTES.open; renderNotes(); });
  if (hasSlides) {
    bindVoiceBar(stage);
    voiceUi();
  }
  renderNotes();
  bindSlideSelection();
}

function goPage(i) {
  const n = curNode();
  const lesson = curLesson(n);
  const total = lesson?.classroom?.scenes?.length || 0;
  if (!total) return false;
  const next = Math.max(0, Math.min(total - 1, i));
  if (next === S.lessonPage) return false;
  S.lessonPage = next;
  DWELL.lastInteract = Date.now();
  saveLessonProgress(S.project, n, lesson);
  sfx('shutter');
  renderV04Stage();
  return true;
}

function renderAnchorHtml(anchor) {
  return esc(anchor).replace(/\[([A-Z]\d{2})\]/g, '<b>$1</b>');
}

function bindGlobalKeys() {
  onDoc('keydown', (e) => {
    if (LPM.open) { if (e.key === 'Escape') { e.preventDefault(); closeProfile(); } return; }
    if (S.step === 2 && S.pv && e.key === 'Escape' && !isTypingTarget(e.target)) { e.preventDefault(); closePv(); return; }
    if (S.step !== 4 || isTypingTarget(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
    if (S.examOpen || e.defaultPrevented || S.pv) return;
    if (e.key === 'f' || e.key === 'F') { e.preventDefault(); setTheater(!S.theater); return; }
    if (e.key === 'Escape' && NOTES.open) { NOTES.open = false; renderNotes(); return; }
    if (e.key === 'Escape' && S.theater) { setTheater(false); return; }
    if (e.key === ' ' || e.code === 'Space') {
      if (!$('#curr-vbar')) return;
      e.preventDefault();
      voiceToggle();
      return;
    }
    let d = 0;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') d = -1;
    else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') d = 1;
    if (!d) return;
    if (goPage(S.lessonPage + d)) e.preventDefault();
  });
}

function renderSlideEmpty(lesson) {
  const gs = lesson.gen?.status || 'idle';
  const failed = gs === 'failed';
  const title = failed ? '生成失败' : gs === 'idle' ? '尚未生成' : '生成中';
  const msg = failed ? (lesson.gen?.error || '生成失败，请重试。')
    : gs === 'idle' ? '微课尚未生成。左侧点「生成当前节微课」或「续生下 3 节」。'
    : (lesson.gen?.message || '排队中…');
  return `<div class="curr-gen-empty"><div class="curr-gen-empty-box">
    <b>${title}</b><p>${esc(msg)}</p>
    ${(lesson.points || []).length ? `<ul class="curr-gen-points">${lesson.points.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
    ${failed ? `<button class="curr-btn curr-solid" id="curr-retry-gen">重试生成</button>` : ''}
  </div></div>`;
}

// 在已消毒的 OpenMAIC HTML 文本框节点内就地渲染 LaTeX（保留原富文本标签与样式，跳过代码与已渲染 KaTeX）
const INLINE_MATH_RE = /\$\$([\s\S]+?)\$\$|\\\\\[([\s\S]+?)\\\\\]|\\\[([\s\S]+?)\\\]|\\\\\(([\s\S]+?)\\\\\)|\\\(([\s\S]+?)\\\)|(^|[^\w$¥￥])\$(?=\S)([^$\n]*?\S)\$(?![\w$])|(^|[^\w$¥￥])\$\s+([^$\n]*\\[^$\n]*?)\s+\$(?![\w$])/g;
function renderMathInEl(root) {
  if (!root || !/\$|\\\(|\\\[/.test(root.textContent || '')) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  let n;
  while ((n = walker.nextNode())) {
    const p = n.parentElement;
    if (!p || p.closest('code,pre,script,style,.katex,.katex-mathml,.katex-html')) continue;
    if (/\$|\\\(|\\\[/.test(n.nodeValue || '')) nodes.push(n);
  }
  for (const tn of nodes) {
    const raw = tn.nodeValue || '';
    INLINE_MATH_RE.lastIndex = 0;
    let last = 0, m, changed = false;
    const frag = document.createDocumentFragment();
    while ((m = INLINE_MATH_RE.exec(raw))) {
      const idx = m.index;
      const pre = m[6] ?? m[8] ?? '';
      if (idx + pre.length > last) {
        frag.appendChild(document.createTextNode(raw.slice(last, idx + pre.length)));
      }
      const displayExpr = m[1] ?? m[2] ?? m[3];
      const inlineExpr = m[4] ?? m[5] ?? m[7] ?? m[9];
      const span = document.createElement('span');
      if (displayExpr != null) {
        span.className = 'curr-math-block';
        span.innerHTML = katexHtml(displayExpr, true);
      } else {
        span.innerHTML = katexHtml(inlineExpr, false);
      }
      frag.appendChild(span);
      last = idx + m[0].length;
      changed = true;
    }
    if (changed) {
      if (last < raw.length) frag.appendChild(document.createTextNode(raw.slice(last)));
      tn.parentNode?.replaceChild(frag, tn);
    }
  }
}

let activeInteractiveBridge: InteractiveBridgeHandle | null = null;
function disposeInteractiveBridge() {
  if (activeInteractiveBridge) {
    activeInteractiveBridge.dispose();
    activeInteractiveBridge = null;
  }
}

// ── 幻灯片核心：1000×562.5 坐标系等比缩放 ──
function renderScene(scene, pg, lesson) {
  disposeInteractiveBridge();
  const wrap = $('#curr-slide-wrap');
  if (!wrap) return;
  const content = scene.content || {};
  if (content.type === 'quiz' || scene.type === 'quiz') { renderQuizScene(wrap, content, scene); return; }
  if ((content.type === 'interactive' || scene.type === 'interactive') && (content.html || scene.html)) { renderInteractiveScene(wrap, { ...content, html: content.html || scene.html }, scene, lesson); return; }
  const canvas = content.canvas;
  if (!canvas) {
    wrap.innerHTML = `<div class="curr-gen-empty"><div class="curr-gen-empty-box"><b>${esc(scene.title || '')}</b><p>此页无画布数据。</p></div></div>`;
    return;
  }
  const CW = canvas.viewportSize || 1000;
  const ratio = canvas.viewportRatio || 0.5625;
  const CH = Math.round(CW * ratio);
  const frame = el('div', 'curr-slide-frame');
  frame.dataset.cw = CW; frame.dataset.ch = CH;
  frame.dataset.page = pg + 1;
  applySlideBackground(frame, canvas.background, safeHttp);
  const elsBox = el('div', 'curr-slide-els');
  const sceneKey = `${lesson?.no || '00'}-${scene?.id || pg}`;
  const renderHelpers = { esc, sanitizeHtml, renderMathInEl, katexHtml, renderRichMd, safeHttp };
  (canvas.elements || []).forEach((e, idx) => {
    elsBox.appendChild(renderSlideElement(e, sceneKey, idx, renderHelpers));
  });
  frame.appendChild(elsBox);
  wrap.innerHTML = '';
  wrap.appendChild(frame);
  fitSlideFrame();
  applySlideFocus(null, null);
}

function fitSlideFrame() {
  const wrap = $('#curr-slide-wrap');
  const frame = wrap && $('.curr-slide-frame', wrap);
  if (!wrap || !frame) return;
  const CW = Number(frame.dataset.cw) || 1000;
  const CH = Number(frame.dataset.ch) || 563;
  const pad = S.theater ? 20 : 28;
  const availW = wrap.clientWidth - pad;
  const availH = wrap.clientHeight - pad;
  if (availW <= 0 || availH <= 0) return;
  const scale = Math.min(availW / CW, availH / CH);
  frame.style.width = `${CW}px`;
  frame.style.height = `${CH}px`;
  frame.style.transform = `scale(${scale})`;
  frame.style.transformOrigin = 'center center';
  frame.style.margin = '0';
  frame.dataset.scale = scale.toFixed(3);
}

// 舞台尺寸变化（剧场切换、伴学展开、窗口缩放）→ 重算 scale
let slideRO = null;
function observeSlideWrap() {
  if (!('ResizeObserver' in window)) return;
  slideRO = new ResizeObserver(() => { if (S.step === 4) fitSlideFrame(); });
  const mo = new MutationObserver(() => {
    const w = $('#curr-slide-wrap');
    if (w && !w.dataset.ro) { w.dataset.ro = '1'; slideRO.observe(w); }
  });
  mo.observe(rootEl, { childList: true, subtree: true }); cleanups.push(() => mo.disconnect());
}

// quiz 场景：支持选择题 + 简答题（含 KaTeX 与伴学导师一键点评）
function renderQuizScene(wrap, content, scene) {
  const qs = content.questions || scene.questions || [];
  const ansOf = (q) => Array.isArray(q.answer) ? q.answer : (q.answer ? [String(q.answer)] : []);
  const isShort = (q) => q.type === 'short_answer' || !(q.options || []).length;
  wrap.innerHTML = `
    <div class="curr-quiz-layer">
      <h3>${esc(scene.title || '随堂小测')}</h3>
      ${qs.map((q, qi) => isShort(q) ? `
        <div class="curr-quiz-q curr-quiz-sa" data-qi="${qi}">
          <div class="curr-quiz-prompt"><span class="curr-quiz-num">${qi + 1}.</span><div class="curr-quiz-qbody">${renderRichMd(q.question || '')}</div></div>
          <textarea class="curr-quiz-ta" data-qi="${qi}" rows="4" placeholder="写下你的完整解答思路…（提交后对照参考解答，也可一键请伴学导师点评）"></textarea>
          <div class="curr-quiz-result" data-qi="${qi}" hidden></div>
        </div>` : `
        <div class="curr-quiz-q" data-qi="${qi}">
          <div class="curr-quiz-prompt"><span class="curr-quiz-num">${qi + 1}.</span><div class="curr-quiz-qbody">${renderRichMd(q.question || '')}</div></div>
          <div class="curr-quiz-opts">
            ${(q.options || []).map((o, oi) => `
              <button class="curr-quiz-opt" data-qi="${qi}" data-oi="${oi}" data-val="${esc(o.value)}">
                <span class="curr-quiz-opt-key">${esc(o.value)}</span>
                <span>${renderRichMd(o.label || '')}</span>
              </button>`).join('')}
          </div>
          <div class="curr-quiz-result" data-qi="${qi}" hidden></div>
        </div>`).join('')}
      <button class="curr-quiz-submit" id="curr-quiz-submit" disabled>提交小测</button>
    </div>`;
  const answers = {};
  const syncReady = () => {
    const allAnswered = qs.every((q, qi) => {
      const v = answers[String(qi)];
      return isShort(q) ? String(v || '').trim().length >= 2 : !!v;
    });
    const btn = $('#curr-quiz-submit', wrap);
    if (btn) btn.disabled = !allAnswered;
  };
  $$('.curr-quiz-opt', wrap).forEach(b => {
    b.addEventListener('click', () => {
      const qi = b.dataset.qi;
      answers[qi] = b.dataset.val;
      $$(`.curr-quiz-opt[data-qi="${qi}"]`, wrap).forEach(x => x.setAttribute('aria-pressed', x === b ? 'true' : 'false'));
      syncReady();
    });
  });
  $$('.curr-quiz-ta', wrap).forEach(ta => {
    ta.addEventListener('input', () => {
      answers[ta.dataset.qi] = ta.value;
      syncReady();
    });
  });
  $('#curr-quiz-submit', wrap)?.addEventListener('click', () => {
    let objTotal = 0, objOk = 0;
    for (const [qi, q] of qs.entries()) {
      const res = $(`.curr-quiz-result[data-qi="${qi}"]`, wrap);
      if (isShort(q)) {
        const ta = $(`.curr-quiz-ta[data-qi="${qi}"]`, wrap);
        if (ta) ta.disabled = true;
        if (res) {
          res.hidden = false;
          res.innerHTML = `<div class="curr-quiz-analysis">
            <strong>参考解答与评分要点</strong>
            ${q.analysis ? `<div class="curr-quiz-md">${renderRichMd(q.analysis)}</div>` : ''}
            ${q.commentPrompt ? `<div class="curr-quiz-rubric"><small>评分口径</small>${renderRichMd(q.commentPrompt)}</div>` : ''}
            <button type="button" class="curr-quiz-ask-btn" data-qask="${qi}">让伴学导师点评我的作答 ↗</button>
          </div>`;
        }
        continue;
      }
      objTotal++;
      const ansArr = ansOf(q);
      const correct = ansArr.includes(answers[String(qi)]);
      if (correct) objOk++;
      $$(`.curr-quiz-opt[data-qi="${qi}"]`, wrap).forEach(b => {
        b.disabled = true;
        const isRight = ansArr.includes(b.dataset.val);
        const isPicked = answers[String(qi)] === b.dataset.val;
        if (isRight) b.dataset.result = 'correct';
        else if (isPicked) b.dataset.result = 'wrong';
      });
      if (res) {
        res.hidden = false;
        res.innerHTML = `<div class="curr-quiz-analysis">
          <strong>${correct ? '✓ 答对' : '✗ 答错'} · 正确答案：${esc(ansArr.join('、'))}</strong>
          <div class="curr-quiz-md">${renderRichMd(q.analysis || '')}</div>
        </div>`;
      }
    }
    $$('[data-qask]', wrap).forEach(btn => btn.addEventListener('click', () => {
      const qi = Number(btn.dataset.qask);
      const q = qs[qi];
      const myAns = String(answers[String(qi)] || '').trim();
      const prompt = `请帮我点评这道随堂小测简答题的作答：\n题目：${q.question}\n我的作答：${myAns}\n请指出对错、漏掉的边界或关键步骤，并给 1 个点拨。`;
      askTutor('practice', prompt, `随堂小测第 ${qi + 1} 题`);
    }));
    $('#curr-quiz-submit', wrap).disabled = true;
    const allOk = objTotal > 0 && objOk === objTotal;
    toast(allOk ? '客观题全对！简答题可对照解析或让导师点评' : '小测已提交，请查看解析', allOk ? 'ok' : '');
  });
}

// interactive 场景：iframe 沙盒 + 双向 widget_* 桥接 + POE 探索任务条 + 通用教具工厂重建
function renderInteractiveScene(wrap, content, scene, lesson) {
  disposeInteractiveBridge();
  const bp = content.blueprint || lesson?.visualBlueprint || null;
  const isFactory = String(scene?.id || '').startsWith('factory-lab-') || lesson?.quality?.interactiveSource === 'factory';
  const srcBadge = isFactory ? '通用教具工厂' : 'OpenMAIC 原生';
  const rawHtml = String(content.html || '');
  const token = `lab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

  const poePredict = bp?.predict || '动手操作前，先猜一下：如果改变最核心的参数，画面会出现什么规律？';
  const poeObserve = bp?.observe || '拖动滑块或点击控件做 2–3 次对比实验，观察关键数值与图形的同步变化。';
  const poeExplain = bp?.explain || '用你自己的话总结刚才看到的规律，并解释为什么会这样。';
  const poeKey = `${S.project?.id || ''}:${curNode()?.id || ''}:${lesson?.no || ''}:${scene?.id || S.lessonPage}`;
  S.poeState = S.poeState || {};
  const st = S.poeState[poeKey] || (S.poeState[poeKey] = { step: 1, collapsed: false, predict: '', obs: [], explain: '' });

  wrap.innerHTML = `
    <div class="curr-lab-shell">
      <div class="curr-lab-bar">
        <span class="curr-lab-kicker">LAB // 交互教具</span>
        <strong class="curr-lab-title">${esc(scene?.title || bp?.objective || '互动实验台')}</strong>
        <span class="curr-lab-badge" data-src="${isFactory ? 'factory' : 'native'}">${esc(srcBadge)}</span>
        <div class="curr-lab-actions">
          <button type="button" class="curr-lab-btn" id="curr-lab-reset" title="重置实验初始状态">重置 ↺</button>
          <button type="button" class="curr-lab-btn curr-lab-rebuild" id="curr-lab-rebuild" title="调用全学科通用教具工厂重新生成交互实验">重做教具 ↻</button>
          <button type="button" class="curr-lab-btn" id="curr-lab-poe-toggle">${st.collapsed ? '展开探索条 ▴' : '收起探索条 ▾'}</button>
        </div>
      </div>
      <div class="curr-lab-err" id="curr-lab-err" hidden>
        <span id="curr-lab-err-msg">交互教具运行遇到脚本异常</span>
        <button type="button" id="curr-lab-err-fix">用通用教具工厂重建 ↻</button>
      </div>
      <div class="curr-lab-stage">
        <iframe class="curr-interact-frame" id="curr-interact-frame" sandbox="allow-scripts"></iframe>
      </div>
      <div class="curr-poe" id="curr-poe" data-step="${st.step}" ${st.collapsed ? 'hidden' : ''}>
        <div class="curr-poe-tabs" role="tablist">
          <button type="button" class="curr-poe-tab" data-pstep="1" aria-selected="${st.step === 1 ? 'true' : 'false'}"><b>① 预测</b><span>Predict</span></button>
          <button type="button" class="curr-poe-tab" data-pstep="2" aria-selected="${st.step === 2 ? 'true' : 'false'}"><b>② 观察</b><span>Observe</span></button>
          <button type="button" class="curr-poe-tab" data-pstep="3" aria-selected="${st.step === 3 ? 'true' : 'false'}"><b>③ 解释</b><span>Explain</span></button>
        </div>
        <div class="curr-poe-body" id="curr-poe-body"></div>
      </div>
    </div>`;

  const frame = $('#curr-interact-frame', wrap);
  const loadHtml = () => {
    const errBox = $('#curr-lab-err', wrap);
    if (errBox) errBox.hidden = true;
    frame.srcdoc = prepareInteractiveHtml(rawHtml, token);
  };

  const renderPoeBody = () => {
    const body = $('#curr-poe-body', wrap);
    const poe = $('#curr-poe', wrap);
    if (!body || !poe) return;
    poe.dataset.step = String(st.step);
    $$('.curr-poe-tab', poe).forEach(t => t.setAttribute('aria-selected', Number(t.dataset.pstep) === st.step ? 'true' : 'false'));
    if (st.step === 1) {
      body.innerHTML = `
        <p class="curr-poe-prompt">${esc(poePredict)}</p>
        <div class="curr-poe-row">
          <input type="text" id="curr-poe-in" value="${esc(st.predict)}" placeholder="写下你的预测（也可以直接点不确定，先动手验证）…"/>
          <button type="button" class="curr-poe-next" id="curr-poe-go2">记录并开始实验 →</button>
          <button type="button" class="curr-poe-ghost" id="curr-poe-unsure">不确定，先试试</button>
        </div>`;
      $('#curr-poe-go2', body)?.addEventListener('click', () => {
        st.predict = ($('#curr-poe-in', body)?.value || '').trim() || '先动手探索观察规律';
        st.step = 2; renderPoeBody();
      });
      $('#curr-poe-unsure', body)?.addEventListener('click', () => {
        st.predict = '不确定（直接实验观察）';
        st.step = 2; renderPoeBody();
      });
    } else if (st.step === 2) {
      const obsList = st.obs.slice(-4);
      body.innerHTML = `
        <p class="curr-poe-prompt">${esc(poeObserve)}</p>
        <div class="curr-poe-row">
          <div class="curr-poe-obslog">${obsList.length ? obsList.map(o => `<em>${esc(o)}</em>`).join('') : '<span>操作上方教具控件，系统会自动记录关键观察…</span>'}</div>
          <button type="button" class="curr-poe-next" id="curr-poe-go3">看清规律了，去解释 →</button>
        </div>`;
      $('#curr-poe-go3', body)?.addEventListener('click', () => { st.step = 3; renderPoeBody(); });
    } else {
      body.innerHTML = `
        <p class="curr-poe-prompt">${esc(poeExplain)}</p>
        <div class="curr-poe-row">
          <input type="text" id="curr-poe-exp" value="${esc(st.explain)}" placeholder="用一句话解释你发现的规律…"/>
          <button type="button" class="curr-poe-next" id="curr-poe-ask">请伴学导师点评我的发现 ↗</button>
        </div>`;
      $('#curr-poe-ask', body)?.addEventListener('click', () => {
        st.explain = ($('#curr-poe-exp', body)?.value || '').trim();
        const prompt = `我在互动实验「${scene?.title || bp?.objective || lesson?.title || ''}」完成了 POE 探索：\n- 我的预测：${st.predict || '（未填）'}\n- 实验观察：${st.obs.slice(-4).join('；') || '（已动手操作）'}\n- 我的解释：${st.explain || '（请引导我总结）'}\n请简明点评我对不对，并点出核心规律。`;
        askTutor('concept', prompt, `POE 实验 · ${scene?.title || ''}`);
      });
    }
  };

  $$('.curr-poe-tab', wrap).forEach(btn => btn.addEventListener('click', () => {
    st.step = Number(btn.dataset.pstep) || 1;
    renderPoeBody();
  }));
  $('#curr-lab-poe-toggle', wrap)?.addEventListener('click', (e) => {
    st.collapsed = !st.collapsed;
    const poe = $('#curr-poe', wrap);
    if (poe) poe.hidden = st.collapsed;
    e.currentTarget.textContent = st.collapsed ? '展开探索条 ▴' : '收起探索条 ▾';
  });
  $('#curr-lab-reset', wrap)?.addEventListener('click', () => {
    loadHtml();
    toast('实验台已重置');
  });

  const doRebuild = async (reason) => {
    const p = S.project;
    const n = curNode();
    if (!p || !n || !lesson) return;
    const btns = [$('#curr-lab-rebuild', wrap), $('#curr-lab-err-fix', wrap)].filter(Boolean);
    btns.forEach(b => { b.disabled = true; b.textContent = '教具工厂生成中…'; });
    try {
      const r = await api('POST', `/api/projects/${p.id}/nodes/${n.id}/lessons/${lesson.no}/interactive/rebuild`, {
        reason: reason || '用户请求通用教具工厂重建更清晰的交互实验',
      });
      if (r.project) S.project = r.project;
      toast('通用教具工厂已生成新版交互实验', 'ok');
      renderV04Stage();
    } catch (e) {
      toast(`教具重建失败：${e.message}`, 'error');
      btns.forEach(b => { b.disabled = false; b.textContent = '重做教具 ↻'; });
    }
  };
  $('#curr-lab-rebuild', wrap)?.addEventListener('click', () => void doRebuild());
  $('#curr-lab-err-fix', wrap)?.addEventListener('click', () => void doRebuild('原生交互教具在浏览器运行报错，需重建离线零外链版本'));

  activeInteractiveBridge = mountInteractiveBridge(frame, token, {
    onEvent: (info) => {
      if (info.summary) {
        st.obs = [...st.obs.slice(-7), info.summary];
        if (st.step === 2) renderPoeBody();
      }
    },
    onError: (msg) => {
      const errBox = $('#curr-lab-err', wrap);
      const errMsg = $('#curr-lab-err-msg', wrap);
      if (errMsg) errMsg.textContent = `交互教具运行异常：${msg}`;
      if (errBox) errBox.hidden = false;
    },
  });
  cleanups.push(disposeInteractiveBridge);
  renderPoeBody();
  loadHtml();
}

async function saveLessonProgress(p, n, lesson) {
  if (!lesson) return;
  const total = lesson.classroom?.scenes?.length || 0;
  if (!total) return;
  // 先本地记录（灯带/书脊即时反映阅读进度），再写回服务端
  const seen = new Set([...(lesson.progress?.seen || []).map(Number), S.lessonPage]);
  lesson.progress = { ...(lesson.progress || {}), page: S.lessonPage, seen: [...seen].sort((x, y) => x - y) };
  try {
    await api('PUT', `/api/projects/${p.id}/nodes/${n.id}/lessons/${lesson.no}/progress`, {
      page: S.lessonPage, seen: [S.lessonPage],
    });
  } catch { /* 静默 */ }
}

// 生成轮询
function startGenPoll(pid, nodeId, lessonNo) {
  const key = `${nodeId}/${lessonNo}`;
  if (S.genPollTimers[key]) clearInterval(S.genPollTimers[key]);
  S.genPollTimers[key] = setInterval(async () => {
    try {
      const r = await api('GET', `/api/projects/${pid}/nodes/${nodeId}/lessons/${lessonNo}`);
      const l = r.lesson;
      if (!l) { clearInterval(S.genPollTimers[key]); delete S.genPollTimers[key]; return; }
      const gs = l.gen?.status;
      // 更新 S.project 里对应 lesson
      const node = S.project?.nodes?.find(x => x.id === nodeId);
      const pl = node?.lessons?.find(x => x.no === lessonNo);
      if (pl && node) {
        pl.gen = l.gen; pl.classroom = l.classroom; pl.progress = l.progress;
        refresh04(nodeId, lessonNo);
        if (S.step === 3) renderV03();
        if (gs === 'succeeded' || gs === 'failed') {
          clearInterval(S.genPollTimers[key]); delete S.genPollTimers[key];
          if (gs === 'succeeded') toast(`第 ${lessonNo} 节微课生成完成`, 'ok');
          else toast('生成失败', 'error');
        }
      }
    } catch { /* 静默 */ }
  }, 2500);
}

// ── 04 有声放映舱：真实口播稿朗读（/api/tts 主引擎 + speechSynthesis 兜底）──
const VOICE_PREF_KEY = 'crv3.voice.pref';
const VOICE_OPTS = [['冰糖', '冰糖 · 女'], ['茉莉', '茉莉 · 女'], ['苏打', '苏打 · 男'], ['白桦', '白桦 · 男']]; // 小米 MiMo V2.5 神经音色
const RATE_OPTS = [0.85, 1, 1.25, 1.5];
const VOICE = (() => {
  let pref = {};
  try { pref = JSON.parse(localStorage.getItem(VOICE_PREF_KEY) || '{}') || {}; } catch { pref = {}; }
  return {
    audio: null, key: '', lines: [], idx: 0, playing: false, paused: false, token: 0,
    engine: 'tts', ttsBroken: false, handoff: false, scriptOpen: false, viewKey: '', viewLines: [], viewMeta: [],
    voice: VOICE_OPTS.some(v => v[0] === pref.voice) ? pref.voice : '冰糖', // 旧 Tingting/Meijia/Reed 等值自动迁移
    rate: RATE_OPTS.includes(pref.rate) ? pref.rate : 1,
    auto: !!pref.auto, sfx: pref.sfx !== false,
  };
})();
if (VOICE_PREF_KEY && (() => { try { const v = JSON.parse(localStorage.getItem(VOICE_PREF_KEY) || "{}")?.voice; return v && v !== VOICE.voice; } catch { return false; } })()) voiceSavePref(); // 旧音色值落盘迁移为 冰糖
function voiceSavePref() {
  try { localStorage.setItem(VOICE_PREF_KEY, JSON.stringify({ voice: VOICE.voice, rate: VOICE.rate, auto: VOICE.auto, sfx: VOICE.sfx })); } catch { /* 忽略 */ }
}

function stripHtml(h) {
  const d = document.createElement('div');
  d.innerHTML = sanitizeHtml(String(h || ''));
  return (d.textContent || '').replace(/\s+/g, ' ').trim();
}
// 本页真实教师口播稿 + 对应的 spotlight/laser/discussion/widget_* 联动
function sceneLineEntries(scene) {
  return parseSceneActionEntries(scene, stripHtml);
}
function sceneLines(scene) {
  return sceneLineEntries(scene).map(x => x.text);
}
function applySlideFocus(elId, fx) {
  const elsBox = $('#curr-slide-wrap .curr-slide-els');
  if (!elsBox) return;
  $$('[data-focus]', elsBox).forEach(n => n.removeAttribute('data-focus'));
  if (!elId) {
    elsBox.removeAttribute('data-dimmed');
    return;
  }
  const target = $(`[data-el-id="${CSS.escape(String(elId))}"]`, elsBox);
  if (!target) {
    elsBox.removeAttribute('data-dimmed');
    return;
  }
  elsBox.dataset.dimmed = '1';
  target.dataset.focus = fx === 'laser' ? 'laser' : 'spotlight';
}
const ttsUrl = (line) => `/api/tts?voice=${encodeURIComponent(VOICE.voice)}&text=${encodeURIComponent(line)}`;

function voiceBarHtml() {
  return `
    <div class="curr-vbar" id="curr-vbar" data-on="0" data-paused="0">
      <button class="curr-vbar-play" id="curr-vplay" title="朗读本页（Space）">▶ 朗读本页</button>
      <span class="curr-vu" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span>
      <span class="curr-vbar-idx" id="curr-vidx">— / ${VOICE.viewLines.length}</span>
      <button class="curr-vbar-sub" id="curr-vsub" aria-expanded="false" title="展开 / 收起本页讲稿"><span id="curr-vsub-text"></span><i>讲稿 ▾</i></button>
      <div class="curr-vbar-ctl">
        <select id="curr-vvoice" aria-label="音色">${VOICE_OPTS.map(([v, l]) => `<option value="${v}" ${VOICE.voice === v ? 'selected' : ''}>${l}</option>`).join('')}</select><i class="curr-vengine" title="小米 MiMo V2.5 神经语音">MiMo V2.5</i>
        <select id="curr-vrate" aria-label="倍速">${RATE_OPTS.map(r => `<option value="${r}" ${VOICE.rate === r ? 'selected' : ''}>${r === 1 ? '1.0' : r}×</option>`).join('')}</select>
        <label class="curr-vauto" title="本页读完自动翻下一页继续讲"><input type="checkbox" id="curr-vauto" ${VOICE.auto ? 'checked' : ''}><span>自动连播</span></label>
        <button class="curr-vsfx" id="curr-vsfx" aria-pressed="${VOICE.sfx ? 'true' : 'false'}" title="机械拟音开关">SFX</button>
      </div>
      <ol class="curr-vscript" id="curr-vscript" hidden>
        ${VOICE.viewLines.map((t, i) => `<li><button data-li="${i}"><em>${String(i + 1).padStart(2, '0')}</em><span>${/\$|\\\(|\\\[/.test(t) ? renderRichMd(t, { inline: true, linkMaterials: false }) : esc(t)}</span></button></li>`).join('')}
      </ol>
    </div>`;
}

function bindVoiceBar(root) {
  $('#curr-vplay', root)?.addEventListener('click', () => voiceToggle());
  $('#curr-vsub', root)?.addEventListener('click', () => { VOICE.scriptOpen = !VOICE.scriptOpen; voiceUi(); });
  $('#curr-vvoice', root)?.addEventListener('change', (e) => {
    VOICE.voice = e.target.value; voiceSavePref();
    if (VOICE.playing && VOICE.key === VOICE.viewKey) voicePlay(VOICE.idx);
  });
  $('#curr-vrate', root)?.addEventListener('change', (e) => {
    VOICE.rate = Number(e.target.value) || 1; voiceSavePref();
    if (VOICE.audio) { VOICE.audio.defaultPlaybackRate = VOICE.rate; VOICE.audio.playbackRate = VOICE.rate; }
    if (VOICE.playing && VOICE.engine === 'speech' && VOICE.key === VOICE.viewKey) voicePlay(VOICE.idx);
  });
  $('#curr-vauto', root)?.addEventListener('change', (e) => { VOICE.auto = e.target.checked; voiceSavePref(); });
  $('#curr-vsfx', root)?.addEventListener('click', (e) => {
    VOICE.sfx = !VOICE.sfx; voiceSavePref();
    e.currentTarget.setAttribute('aria-pressed', VOICE.sfx ? 'true' : 'false');
    if (VOICE.sfx) sfx('shutter');
  });
  $$('#curr-vscript [data-li]', root).forEach(b => {
    b.addEventListener('click', () => voicePlay(Number(b.dataset.li)));
    b.addEventListener('mouseenter', () => {
      if (VOICE.playing && VOICE.key === VOICE.viewKey) return;
      const meta = VOICE.viewMeta?.[Number(b.dataset.li)];
      if (meta?.elId) applySlideFocus(meta.elId, meta.fx);
    });
    b.addEventListener('mouseleave', () => {
      if (VOICE.playing && VOICE.key === VOICE.viewKey) return;
      applySlideFocus(null, null);
    });
  });
  $$('select, input, button', $('#curr-vbar', root) || document.createElement('div')).forEach(x => x.addEventListener('keydown', (e) => {
    if (e.key === ' ' && x.tagName !== 'BUTTON') e.stopPropagation();
  }));
}

function voiceUi() {
  const bar = $('#curr-vbar');
  if (!bar) return;
  const mine = VOICE.key && VOICE.key === VOICE.viewKey;
  const on = mine && VOICE.playing;
  bar.dataset.on = on ? '1' : '0';
  bar.dataset.paused = on && VOICE.paused ? '1' : '0';
  bar.dataset.engine = VOICE.engine;
  const total = VOICE.viewLines.length;
  const idx = mine ? Math.min(VOICE.idx, total - 1) : -1;
  const play = $('#curr-vplay', bar);
  if (play) play.textContent = on && !VOICE.paused ? '⏸ 暂停' : on ? '▶ 继续' : '▶ 朗读本页';
  const ix = $('#curr-vidx', bar);
  if (ix) ix.textContent = idx >= 0 && on ? `${idx + 1} / ${total}` : `— / ${total}`;
  const st = $('#curr-vsub-text', bar);
  if (st) {
    if (idx >= 0 && on) {
      const line = VOICE.viewLines[idx] || '';
      if (/\$|\\\(|\\\[/.test(line)) st.innerHTML = renderRichMd(line, { inline: true, linkMaterials: false });
      else st.textContent = line;
    } else {
      st.textContent = total ? `本页讲稿 ${total} 句 · 点此展开，点任意一句跳读` : '本页暂无讲稿';
    }
  }
  const sub = $('#curr-vsub', bar);
  sub?.setAttribute('aria-expanded', VOICE.scriptOpen ? 'true' : 'false');
  const sc = $('#curr-vscript', bar);
  if (sc) {
    sc.hidden = !VOICE.scriptOpen;
    $$('[data-li]', sc).forEach(b => b.setAttribute('aria-current', on && Number(b.dataset.li) === idx ? 'true' : 'false'));
    if (VOICE.scriptOpen && on) $(`[data-li="${idx}"]`, sc)?.scrollIntoView({ block: 'nearest' });
  }
  if (on && !VOICE.paused && idx >= 0) {
    const meta = VOICE.viewMeta?.[idx];
    applySlideFocus(meta?.elId || null, meta?.fx || null);
    if (meta?.widgetCommands?.length && activeInteractiveBridge) {
      for (const cmd of meta.widgetCommands) activeInteractiveBridge.sendCommand(cmd);
    }
  } else {
    applySlideFocus(null, null);
  }
}

function showDiscussionPrompt(disc, onContinue) {
  const wrap = $('#curr-slide-wrap');
  if (!wrap) return;
  $('.curr-disc-card', wrap)?.remove();
  const card = el('div', 'curr-disc-card');
  card.innerHTML = `
    <div class="curr-disc-head"><span>课堂思考讨论</span>${disc.agentId ? `<em>${esc(disc.agentId)}</em>` : ''}</div>
    <p class="curr-disc-topic">${esc(disc.topic)}</p>
    ${disc.prompt ? `<p class="curr-disc-prompt">${esc(disc.prompt)}</p>` : ''}
    <div class="curr-disc-btns">
      <button type="button" class="curr-disc-ask">向伴学导师讨论 ↗</button>
      <button type="button" class="curr-disc-next">继续讲解 ▶</button>
    </div>`;
  $('.curr-disc-ask', card)?.addEventListener('click', () => {
    card.remove();
    askTutor('concept', `课堂讨论题：${disc.topic}${disc.prompt ? `\n${disc.prompt}` : ''}\n请启发我思考这个问题。`, disc.topic);
  });
  $('.curr-disc-next', card)?.addEventListener('click', () => {
    card.remove();
    onContinue();
  });
  wrap.appendChild(card);
}

function voiceToggle() {
  if (VOICE.key && VOICE.key === VOICE.viewKey && VOICE.playing) {
    if (VOICE.paused) voiceResume(); else voicePause();
    return;
  }
  voicePlay(0);
}

function voicePlay(from) {
  if (!VOICE.viewLines.length) { toast('本页没有可朗读的讲稿'); return; }
  tutorSpeakStop();
  voiceHalt();
  VOICE.key = VOICE.viewKey;
  VOICE.lines = VOICE.viewLines.slice();
  VOICE.idx = Math.max(0, Math.min(VOICE.lines.length - 1, from || 0));
  VOICE.playing = true; VOICE.paused = false;
  VOICE.engine = VOICE.ttsBroken ? 'speech' : 'tts';
  voiceLine(++VOICE.token);
}

function voiceLine(tok) {
  if (tok !== VOICE.token) return;
  if (VOICE.idx >= VOICE.lines.length) { voicePageEnd(); return; }
  voiceUi();
  const line = VOICE.lines[VOICE.idx];
  const meta = VOICE.viewMeta?.[VOICE.idx];
  const next = () => {
    if (tok !== VOICE.token) return;
    if (meta?.discussion) {
      VOICE.paused = true;
      voiceUi();
      showDiscussionPrompt(meta.discussion, () => {
        if (tok !== VOICE.token) return;
        VOICE.paused = false;
        VOICE.idx++;
        voiceLine(tok);
      });
      return;
    }
    VOICE.idx++;
    voiceLine(tok);
  };
  if (VOICE.engine === 'tts') {
    if (!VOICE.audio) { VOICE.audio = new Audio(); VOICE.audio.preload = 'auto'; }
    const a = VOICE.audio;
    a.onended = next;
    a.onerror = () => { if (tok !== VOICE.token) return; voiceFallback(tok); };
    opts.adapter.tts(line, VOICE.voice).then((res) => {
      if (destroyed || tok !== VOICE.token) return;
      const engEl = $(".curr-vengine");
      if (engEl) engEl.textContent = /mimo/i.test(res.engine) ? "MiMo V2.5" : "本机语音";
      a.src = res.url;
      a.defaultPlaybackRate = VOICE.rate;
      a.playbackRate = VOICE.rate;
      a.play().catch((err) => { if (tok === VOICE.token && err?.name !== 'AbortError') voiceFallback(tok); });
      const nxt = VOICE.lines[VOICE.idx + 1];
      if (nxt) opts.adapter.prefetchTts(nxt, VOICE.voice);
    }).catch(() => {
      if (destroyed || tok !== VOICE.token) return;
      voiceFallback(tok);
    });
    return;
  }
  const ss = window.speechSynthesis;
  if (!ss) { toast('本机与浏览器都没有可用的语音合成', 'error'); voiceStop(); return; }
  ss.cancel();
  const u = new SpeechSynthesisUtterance(line);
  u.lang = 'zh-CN';
  u.rate = VOICE.rate;
  const zh = ss.getVoices().find(v => /zh[-_]CN/i.test(v.lang)) || ss.getVoices().find(v => /^zh/i.test(v.lang));
  if (zh) u.voice = zh;
  u.onend = next;
  u.onerror = (e) => { if (tok === VOICE.token && e.error !== 'interrupted' && e.error !== 'canceled') next(); };
  ss.speak(u);
}

function voiceFallback(tok) {
  VOICE.ttsBroken = true;
  VOICE.engine = 'speech';
  toast('本机语音接口不可用，已切换浏览器朗读');
  voiceLine(tok);
}

function voicePageEnd() {
  const n = curNode();
  const total = curLesson(n)?.classroom?.scenes?.length || 0;
  if (VOICE.auto && S.lessonPage < total - 1 && !S.examOpen && S.step === 4) {
    VOICE.handoff = true;
    goPage(S.lessonPage + 1);
    VOICE.handoff = false;
    voicePlay(0);
    return;
  }
  voiceStop();
}

function voicePause() {
  if (!VOICE.playing || VOICE.paused) return;
  VOICE.paused = true;
  if (VOICE.engine === 'tts') VOICE.audio?.pause();
  else { VOICE.token++; window.speechSynthesis?.cancel(); }
  voiceUi();
}
function voiceResume() {
  if (!VOICE.playing || !VOICE.paused) return;
  tutorSpeakStop();
  VOICE.paused = false;
  if (VOICE.engine === 'tts' && VOICE.audio?.src) {
    VOICE.audio.playbackRate = VOICE.rate;
    VOICE.audio.play().catch(() => voiceLine(VOICE.token));
  } else voiceLine(++VOICE.token);
  voiceUi();
}
function voiceHalt() {
  VOICE.token++;
  if (VOICE.audio) { VOICE.audio.onended = null; VOICE.audio.onerror = null; VOICE.audio.pause(); VOICE.audio.removeAttribute('src'); VOICE.audio.load(); }
  try { window.speechSynthesis?.cancel(); } catch { /* 忽略 */ }
}
function voiceStop() {
  if (!VOICE.playing && !VOICE.key) return;
  voiceHalt();
  VOICE.playing = false; VOICE.paused = false; VOICE.key = ''; VOICE.idx = 0;
  voiceUi();
}

// ── 轻量 Web Audio 机械拟音（零外部音频，gain ≤ 0.06）──
let sfxCtx = null;
function sfx(kind) {
  if (!VOICE.sfx) return;
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    sfxCtx = sfxCtx || new AC();
    const c = sfxCtx;
    if (c.state === 'suspended') c.resume();
    const t0 = c.currentTime + 0.005;
    const burst = (at, dur, type, freq, peak) => {
      const len = Math.max(1, Math.floor(c.sampleRate * dur));
      const buf = c.createBuffer(1, len, c.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 2.2);
      const src = c.createBufferSource(); src.buffer = buf;
      const f = c.createBiquadFilter(); f.type = type; f.frequency.value = freq; f.Q.value = 0.9;
      const g = c.createGain(); g.gain.setValueAtTime(Math.min(0.06, peak), at); g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
      src.connect(f).connect(g).connect(c.destination);
      src.start(at); src.stop(at + dur + 0.02);
      return f;
    };
    const thump = (at, freq, peak, dur) => {
      const o = c.createOscillator(); o.type = 'sine';
      o.frequency.setValueAtTime(freq, at); o.frequency.exponentialRampToValueAtTime(freq * 0.45, at + dur);
      const g = c.createGain(); g.gain.setValueAtTime(Math.min(0.06, peak), at); g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
      o.connect(g).connect(c.destination); o.start(at); o.stop(at + dur + 0.02);
    };
    if (kind === 'shutter') {
      burst(t0, 0.018, 'highpass', 3200, 0.045);
      burst(t0 + 0.055, 0.03, 'bandpass', 1800, 0.035);
      thump(t0 + 0.055, 180, 0.025, 0.05);
    } else if (kind === 'tear') {
      const f = burst(t0, 0.32, 'bandpass', 900, 0.05);
      f.frequency.setValueAtTime(700, t0); f.frequency.exponentialRampToValueAtTime(3400, t0 + 0.3);
      thump(t0 + 0.36, 120, 0.06, 0.16);
      burst(t0 + 0.36, 0.05, 'lowpass', 600, 0.04);
    }
  } catch { /* 拟音失败静默 */ }
}

// ── 考前手摘便签（localStorage，按 projectId + nodeId 隔离）──
const NOTES = { open: false };
const notesKey = () => `crv3.notes.${S.project?.id || '-'}.${S.nodeId || '-'}`;
function notesLoad() {
  try { const a = JSON.parse(localStorage.getItem(notesKey()) || '[]'); return Array.isArray(a) ? a : []; } catch { return []; }
}
function notesSave(list) {
  try { localStorage.setItem(notesKey(), JSON.stringify(list.slice(-80))); } catch { toast('便签保存失败（存储已满）', 'error'); }
}
function notesAdd(text) {
  const n = curNode();
  const lesson = curLesson(n);
  const scene = lesson?.classroom?.scenes?.[S.lessonPage];
  const list = notesLoad();
  list.push({ id: `n${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`, text: text.slice(0, 400),
    lessonNo: lesson?.no || '', page: S.lessonPage, title: scene?.title || '', at: new Date().toISOString() });
  notesSave(list);
  toast(`已贴到便签 · 共 ${list.length} 条`, 'ok');
  renderNotes();
}
function renderNotes() {
  const list = notesLoad();
  const btn = $('#curr-notes-btn');
  if (btn) {
    btn.hidden = !list.length;
    btn.setAttribute('aria-pressed', NOTES.open && list.length ? 'true' : 'false');
    const b = $('b', btn); if (b) b.textContent = String(list.length);
  }
  const box = $('#curr-notes');
  if (!box) return;
  if (!list.length) NOTES.open = false;
  box.hidden = !NOTES.open;
  if (!NOTES.open) { box.innerHTML = ''; return; }
  box.innerHTML = `
    <header><b>考前手摘便签</b><small>${list.length} 条 · 仅存本机</small><button class="curr-notes-x" id="curr-notes-x" aria-label="收起便签">✕</button></header>
    <div class="curr-notes-list">
      ${list.slice().reverse().map((x, i) => `
        <article class="curr-note" data-tilt="${i % 3}">
          <p>${esc(x.text)}</p>
          <footer>
            <button class="curr-note-go" data-id="${esc(x.id)}" title="回到原页">第 ${esc(x.lessonNo)} 节 · P${Number(x.page) + 1}${x.title ? ` · ${esc(x.title)}` : ''} ↗</button>
            <button class="curr-note-del" data-id="${esc(x.id)}" aria-label="删除这条便签">✕</button>
          </footer>
        </article>`).join('')}
    </div>`;
  $('#curr-notes-x', box)?.addEventListener('click', () => { NOTES.open = false; renderNotes(); });
  $$('.curr-note-del', box).forEach(b => b.addEventListener('click', () => {
    notesSave(notesLoad().filter(x => x.id !== b.dataset.id));
    renderNotes();
  }));
  $$('.curr-note-go', box).forEach(b => b.addEventListener('click', () => {
    const x = notesLoad().find(y => y.id === b.dataset.id);
    const n = curNode();
    const l = (n?.lessons || []).find(y => y.no === x?.lessonNo);
    if (!x || !l) { toast('原课节已不存在'); return; }
    S.lessonIdx = l.no;
    S.lessonPage = Math.max(0, Math.min((l.classroom?.scenes?.length || 1) - 1, Number(x.page) || 0));
    renderLessonsPanel();
    renderV04Stage();
  }));
}

// ── 伴学：已挂载材料绿灯条 + 单元已生成原理机收纳入口 + 回复中材料编号直弹实物预览 ──
function tutorMountsHtml(p, n) {
  const ids = new Set((p.materials || []).map(m => m.id));
  const bound = [...new Set(n.boundMaterials || [])].filter(id => ids.has(id)).sort();
  const anats = Array.isArray(p.anatomies?.[n.id]) ? p.anatomies[n.id] : [];
  const games = Array.isArray(p.games?.[n.id]) ? p.games[n.id] : [];
  const gameHtml = games.length ? `<button type="button" class="curr-mt-game-btn" title="打开本单元最近的实战关卡">▶ 关卡 (${games.length})</button>` : '';
  const matsHtml = bound.length
    ? `<span class="curr-mt-refs-k">依据</span>${bound.map(id => `<button class="curr-mref curr-mt-ref" data-mid="${esc(id)}" title="打开 ${esc(id)} 实物预览">${esc(id)}</button>`).join('')}`
    : '<span class="curr-mt-refs-k">依据</span><em>本单元未挂载材料</em>';
  if (!anats.length) return gameHtml ? `${matsHtml}<span class="curr-mt-anat-wrap">${gameHtml}</span>` : matsHtml;
  const anatTip = anats.length === 1
    ? `直接打开已保存的互动原理机：${anats[0].title}`
    : `查看本单元已保存的 ${anats.length} 台互动原理剖面机`;
  const listHtml = anats.length > 1
    ? `<div class="curr-mt-anat-pop" id="curr-mt-anat-pop" hidden>
        <div class="curr-mt-anat-pop-hd">本单元已存原理机（${anats.length}）</div>
        ${anats.slice().reverse().map((a, idx) => `
          <button type="button" class="curr-mt-anat-item" data-aid="${esc(a.id)}" data-ai="${anats.length - 1 - idx}">
            <b>${esc(a.title)}</b>
            <small>${esc(a.metaphor || a.concept)}</small>
          </button>`).join('')}
      </div>`
    : '';
  return `${matsHtml}<span class="curr-mt-anat-wrap">${gameHtml}<button type="button" class="curr-mt-anat-btn" aria-expanded="false" title="${esc(anatTip)}">⚙ 原理机 (${anats.length})</button>${listHtml}</span>`;
}

let anchorFetchBusy = false;
function fmtSecMmSs(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function renderAnchorPopoverBody(pop, p, n, lesson) {
  const pack = n.anchors || null;
  const tbs = pack?.textbookAnchors || [];
  const repos = pack?.repoAnchors || [];
  const vids = pack?.videoAnchors || [];
  const warns = pack?.warnings || [];
  const total = tbs.length + repos.length + vids.length;

  const srcTag = (a) => a.source === 'evidence_pack' ? '<span class="curr-ap-loc curr-ap-pack">Evidence Pack</span>' : '';
  const tbHtml = tbs.map((a, i) => `
    <article class="curr-ap-card">
      <header>
        <span class="curr-ap-kind">原书摘录</span>
        <b>${esc(a.sourceTitle || a.materialId)}</b>
        ${a.pageRange ? `<span class="curr-ap-loc">P.${a.pageRange[0]}–${a.pageRange[1]}</span>` : '<span class="curr-ap-loc">正文快照</span>'}
        ${srcTag(a)}
      </header>
      ${a.sectionTitle ? `<div class="curr-ap-sub">${esc(a.sectionTitle)}</div>` : ''}
      <pre class="curr-ap-excerpt">${esc(a.verbatimExcerpt || '')}</pre>
      <footer>
        <button type="button" class="curr-ap-act" data-ap-ask="tb" data-ap-i="${i}">引用此段问导师 ↗</button>
        ${a.materialId ? `<button type="button" class="curr-ap-ghost" data-ap-mid="${esc(a.materialId)}">查看材料 ${esc(a.materialId)}</button>` : ''}
      </footer>
    </article>`).join('');

  const repoHtml = repos.map((a, i) => `
    <article class="curr-ap-card">
      <header>
        <span class="curr-ap-kind" data-k="repo">原始代码</span>
        <b>${esc(a.repo)} · ${esc(a.filePath)}</b>
        <span class="curr-ap-loc">L${a.lineRange?.[0] ?? 1}–${a.lineRange?.[1] ?? 1}</span>
        ${srcTag(a)}
      </header>
      ${a.symbolNotes ? `<div class="curr-ap-sub">${esc(a.symbolNotes)}</div>` : ''}
      <pre class="curr-ap-excerpt curr-ap-code">${esc(a.verbatimCode || '')}</pre>
      <footer>
        <button type="button" class="curr-ap-act" data-ap-ask="repo" data-ap-i="${i}">引用代码问导师 ↗</button>
        ${a.url ? `<a class="curr-ap-ghost" href="${esc(a.url)}" target="_blank" rel="noopener">GitHub 原文 ↗</a>` : ''}
      </footer>
    </article>`).join('');

  const vidHtml = vids.map((a, i) => `
    <article class="curr-ap-card">
      <header>
        <span class="curr-ap-kind" data-k="vid">视频切片</span>
        <b>${esc(a.sourceTitle || a.videoId)}</b>
        <span class="curr-ap-loc">${fmtSecMmSs(a.startSec)}–${fmtSecMmSs(a.endSec)}</span>
        ${srcTag(a)}
      </header>
      ${a.keyTakeaway ? `<div class="curr-ap-sub">${esc(a.keyTakeaway)}</div>` : ''}
      ${a.transcriptSnippet ? `<pre class="curr-ap-excerpt">${esc(a.transcriptSnippet)}</pre>` : ''}
      <footer>
        <button type="button" class="curr-ap-act" data-ap-ask="vid" data-ap-i="${i}">引用此段问导师 ↗</button>
        ${a.url ? `<a class="curr-ap-ghost" href="${esc(a.url)}" target="_blank" rel="noopener">跳转时间点 ↗</a>` : ''}
      </footer>
    </article>`).join('');

  const suppBar = `<div class="curr-ap-supp">
    <small>本单元缺料补件：</small>
    <button type="button" class="curr-ap-ghost" data-node-supp="missing_pdf">+ 补 PDF</button>
    <button type="button" class="curr-ap-ghost" data-node-supp="missing_code">+ 补代码</button>
    <button type="button" class="curr-ap-ghost" data-node-supp="missing_video">+ 补视频</button>
    <button type="button" class="curr-ap-ghost" data-node-supp="missing_exam">+ 补真题</button>
  </div>`;

  const warnHtml = warns.length
    ? `<div class="curr-ap-warns"><b>未抽到项说明（绝不虚构）</b><ul>${warns.map(w => `<li>${esc(w)}</li>`).join('')}</ul></div>`
    : '';

  pop.innerHTML = `
    <header class="curr-ap-head">
      <div>
        <span class="curr-ap-kicker">SOURCE ANCHORS · ${esc(n.id)}</span>
        <b>本单元真实材料原文锚点</b>
        <small>${pack?.extractedAt ? `已于 ${fmtDate(pack.extractedAt)} ${fmtTime(pack.extractedAt)} 核验 · 共 ${total} 条` : '直接从 02 藏书 PDF / GitHub / 视频字幕抽取，禁止模型编造'}</small>
      </div>
      <div class="curr-ap-hd-acts">
        <button type="button" class="curr-ap-refresh" id="curr-ap-refresh" ${anchorFetchBusy ? 'disabled' : ''}>${anchorFetchBusy ? '正在抽取原文…' : (pack ? '↻ 重新抽取' : '抽取真实原文')}</button>
        <button type="button" class="curr-ap-close" id="curr-ap-close" aria-label="关闭原文锚点">×</button>
      </div>
    </header>
    <div class="curr-ap-body">
      ${anchorFetchBusy ? `<div class="curr-ap-empty">正在读取本单元挂载的 02 藏书（优先读取 Evidence Pack 本机快照）…</div>`
        : total ? `${tbHtml}${repoHtml}${vidHtml}${warnHtml}${suppBar}`
        : `<div class="curr-ap-empty">
            <p>${pack ? '本单元挂载的材料未命中可公开拉取的逐字片段（见下方说明）。' : '尚未为本单元抽取真实原文锚点。点击右上角或下方按钮直接从 02 藏书抽取。'}</p>
            ${!pack ? `<button type="button" class="curr-ap-primary" id="curr-ap-extract-now">从 02 藏书抽取真实原文</button>` : ''}
          </div>${warnHtml}${suppBar}`}
    </div>`;

  const triggerExtract = async (force) => {
    if (anchorFetchBusy) return;
    anchorFetchBusy = true;
    renderAnchorPopoverBody(pop, p, n, lesson);
    try {
      const r = await api('POST', `/api/projects/${p.id}/nodes/${n.id}/anchors`, { force: !!force });
      if (r.project && S.project?.id === r.project.id) S.project = r.project;
      const updatedNode = curNode() || n;
      if (r.anchors && updatedNode) updatedNode.anchors = r.anchors;
      const btn = $('#curr-anchor-inspect');
      const ap = updatedNode?.anchors;
      const cnt = ap ? (ap.textbookAnchors?.length || 0) + (ap.repoAnchors?.length || 0) + (ap.videoAnchors?.length || 0) : 0;
      if (btn) btn.textContent = cnt ? `真实原文 (${cnt})` : '真实原文 (0)';
      renderAnchorPopoverBody(pop, S.project || p, updatedNode, lesson);
    } catch (err) {
      toast(`原文锚点抽取失败：${err.message}`, 'error');
      renderAnchorPopoverBody(pop, S.project || p, curNode() || n, lesson);
    } finally {
      anchorFetchBusy = false;
      renderAnchorPopoverBody(pop, S.project || p, curNode() || n, lesson);
    }
  };

  $('#curr-ap-close', pop)?.addEventListener('click', () => { pop.hidden = true; });
  $('#curr-ap-refresh', pop)?.addEventListener('click', () => void triggerExtract(!!pack));
  $('#curr-ap-extract-now', pop)?.addEventListener('click', () => void triggerExtract(false));
  $$('[data-ap-mid]', pop).forEach(b => b.addEventListener('click', () => {
    pop.hidden = true;
    openEvidence(b.dataset.apMid);
  }));
  $$('[data-node-supp]', pop).forEach(b => b.addEventListener('click', async () => {
    const gapKind = b.dataset.nodeSupp;
    b.disabled = true;
    try {
      const r = await api('POST', `/api/projects/${p.id}/scout/supplement`, {
        targetId: n.id,
        gapKind,
        label: `${n.id} · ${n.title}`,
      });
      if (r.project) S.project = r.project;
      startSwarmPolling();
      toast(`已为 ${n.id} 发起单缺口补件（${gapKind}），完成后将自动挂载到本单元`, 'ok');
    } catch (err) {
      toast(`补件失败：${err.message}`, 'error');
    } finally {
      b.disabled = false;
    }
  }));
  $$('[data-ap-ask]', pop).forEach(b => b.addEventListener('click', () => {
    const kind = b.dataset.apAsk;
    const idx = Number(b.dataset.apI);
    let qText = '';
    if (kind === 'tb' && tbs[idx]) {
      const a = tbs[idx];
      const pgLabel = a.pageRange ? `第 ${a.pageRange[0]}–${a.pageRange[1]} 页` : '本地书摘';
      qText = `请精讲《${a.sourceTitle}》（${pgLabel}${a.sectionTitle ? ` · ${a.sectionTitle}` : ''}）中的这段原书摘录，并结合第 ${lesson.no} 节《${lesson.title}》拆解关键推导与直觉：\n\n「${String(a.verbatimExcerpt || '').slice(0, 420)}」`;
    } else if (kind === 'repo' && repos[idx]) {
      const a = repos[idx];
      qText = `请逐行拆解仓库 ${a.repo} 的 ${a.filePath}（L${a.lineRange?.[0]}–${a.lineRange?.[1]}）这段原始代码如何实现本节机制，并指出最容易写错的边界条件：\n\n\`\`\`\n${String(a.verbatimCode || '').slice(0, 480)}\n\`\`\``;
    } else if (kind === 'vid' && vids[idx]) {
      const a = vids[idx];
      qText = `请结合视频《${a.sourceTitle}》(${fmtSecMmSs(a.startSec)}–${fmtSecMmSs(a.endSec)}) 这段讲授要点，帮我核对直觉并给一个反例检验：\n\n「${String(a.transcriptSnippet || a.keyTakeaway || '').slice(0, 400)}」`;
    }
    if (!qText) return;
    pop.hidden = true;
    setTutorCollapsed(false);
    askTutor('breakdown', qText);
  }));
}

function toggleAnchorPopover(stage, p, n, lesson) {
  const pop = $('#curr-anchor-pop', stage);
  if (!pop) return;
  if (!pop.hidden) {
    pop.hidden = true;
    return;
  }
  pop.hidden = false;
  renderAnchorPopoverBody(pop, p, n, lesson);
}

// 页边批注本：单色线性图标
const MT_SVG = (d, w = 14) => `<svg viewBox="0 0 16 16" width="${w}" height="${w}" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const MT_ICON = {
  collapse: MT_SVG('<path d="M3 3v10M7 8h6M10 5l3 3-3 3"/>'),
  expand: MT_SVG('<path d="M13 3v10M9 8H3M6 5L3 8l3 3"/>'),
  send: MT_SVG('<path d="M8 13V3M4 7l4-4 4 4"/>', 15),
  speak: MT_SVG('<path d="M2.5 6h2.2L8 3.2v9.6L4.7 10H2.5z"/><path d="M10.6 5.6a3.4 3.4 0 0 1 0 4.8M12.4 3.9a5.8 5.8 0 0 1 0 8.2"/>'),
  mark: MT_SVG('<path d="M4.5 2.5h7v11L8 10.8 4.5 13.5z"/><path d="M6.4 6.6l1.2 1.2 2.1-2.3"/>'),
  marked: MT_SVG('<path d="M3.5 8.4l2.8 2.8 6.2-6.6"/>', 11),
  file: MT_SVG('<path d="M3.5 2.5h6l3 3v8h-9z"/><path d="M9.5 2.5v3h3M5.8 8.5h4.4M5.8 11h3"/>', 12),
  stop: `<span class="curr-mt-wave" aria-hidden="true"><i></i><i></i><i></i><i></i></span>${MT_SVG('<rect x="4" y="4" width="8" height="8" rx="1"/>', 12)}`,
};
const MT_CHIPS = ['这页讲了什么？', '举个例子', '难点是什么？'];
const MT_STARTERS = ['这页讲了什么？', '能举个具体例子吗？', '我还不明白，换种说法', '本节的难点是什么？'];
function linkMatRefs(html) {
  const ids = new Set((S.project?.materials || []).map(m => m.id));
  if (!ids.size) return html;
  return String(html).replace(/(<[^>]+>)|([^<]+)/g, (all, tag, txt) => tag ? tag
    : txt.replace(/\bM\d{2}\b/g, id => ids.has(id) ? `<button class="curr-mref" data-mid="${id}" title="打开 ${id} 实物预览">${id}</button>` : id));
}

// ── 划词即问导师
let selToolEl = null;
function hideSelTool() { selToolEl?.remove(); selToolEl = null; }

function bindSlideSelection() {
  const wrap = $('#curr-slide-wrap');
  if (!wrap || wrap.dataset.selBound) return;
  wrap.dataset.selBound = '1';
  wrap.addEventListener('mouseup', () => setTimeout(checkSlideSelection, 0));
  wrap.addEventListener('keyup', (e) => { if (e.shiftKey) checkSlideSelection(); });
}

function checkSlideSelection() {
  const sel = window.getSelection();
  const text = sel ? sel.toString().replace(/\s+/g, ' ').trim() : '';
  if (!sel || sel.rangeCount === 0 || text.length < 2) { hideSelTool(); return; }
  const range = sel.getRangeAt(0);
  const host = range.commonAncestorContainer.nodeType === 1 ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement;
  if (!host || !host.closest('#curr-slide-wrap') || !host.closest('.curr-el-text, .curr-quiz-layer')) { hideSelTool(); return; }
  const r = range.getBoundingClientRect();
  if (!r.width && !r.height) { hideSelTool(); return; }
  showSelTool(text.slice(0, 600), r);
}

function showSelTool(text, rect) {
  hideSelTool();
  const t = el('div', 'curr-seltool');
  t.setAttribute('role', 'toolbar');
  t.setAttribute('aria-label', '划词即问');
  t.innerHTML = `
    <button data-k="qa"><i></i>问导师这句</button>
    <button data-k="breakdown">举个反例</button>
    <button data-k="practice">出道小练</button>
    <button data-k="note" class="curr-seltool-note">📌 贴到便签</button>`;
  rootEl.appendChild(t);
  const tw = t.offsetWidth, th = t.offsetHeight;
  let left = rect.left + rect.width / 2 - tw / 2;
  left = Math.max(8, Math.min(window.innerWidth - tw - 8, left));
  let top = rect.top - th - 10;
  if (top < 8) { top = rect.bottom + 10; t.dataset.below = '1'; }
  t.style.left = `${left}px`; t.style.top = `${top}px`;
  t.addEventListener('mousedown', e => e.preventDefault());
  $$('button', t).forEach(b => b.addEventListener('click', () => {
    const k = b.dataset.k;
    if (k === 'note') {
      window.getSelection()?.removeAllRanges();
      hideSelTool();
      notesAdd(text);
      return;
    }
    const q = `「${text}」`;
    const msg = k === 'qa' ? `请解释幻灯片里的这句话：${q}。它在本节中是什么意思、为什么重要？`
      : k === 'breakdown' ? `针对幻灯片里的这句话：${q}，请给出一个反例或易错情形，并说明它为什么不成立/容易混淆。`
      : `围绕幻灯片里的这句话：${q}，出 1 道小练习，先只给题目，不给答案。`;
    window.getSelection()?.removeAllRanges();
    hideSelTool();
    askTutor(k, msg, text);
  }));
  selToolEl = t;
  window.__crSelTool = { text, shown: true };
}

// 展开伴学、切模式、直接发往真实 /tutor
function askTutor(mode, message, quote) {
  if (S.theater) setTheater(false);
  setTutorCollapsed(false);
  setTutorMode(mode);
  sendTutor(message, quote);
}

// ── DeepTutor 伴学
function renderTutorBody() {
  const body = $('#curr-tutor-body');
  if (!body) return;
  const total = S.tutorHistory.length;
  const empty = total === 0;
  body.dataset.empty = empty ? '1' : '0';
  const chips = $('#curr-mt-chips');
  if (chips) chips.hidden = empty;
  const startIdx = !S.tutorShowAll && total > 24 ? total - 24 : 0;
  const hiddenCount = startIdx;
  const foldHtml = hiddenCount > 0
    ? `<div class="curr-mt-fold"><button type="button" id="curr-mt-showall">展开更早 ${hiddenCount} 条对话（共 ${total} 条已落盘）</button></div>`
    : '';
  body.innerHTML = (empty
    ? `<div class="curr-mt-empty">
        <p>在页边写下疑问，或在幻灯片上划选一句话直接问导师。</p>
        <ol>${MT_STARTERS.map(q => `<li><button data-q="${esc(q)}">${esc(q)}</button></li>`).join('')}</ol>
      </div>`
    : foldHtml + S.tutorHistory.slice(startIdx).map((m, relIdx) => { const i = startIdx + relIdx; return m.role === 'sys' ? `
      <div class="curr-mt-sync" role="note"><span>— 已自动同步检查点 · 原始对话已落盘 —</span></div>` : m.role === 'user' ? `
      <div class="curr-mt-q"><b aria-hidden="true">Q</b>
        <div>${m.quote ? `<blockquote>${esc(m.quote)}</blockquote>${m.meta ? `<small>${esc(m.meta)}</small>` : ''}` : `<p>${esc(String(m.text).replace(/\s*（当前正在看第[^）]*）\s*$/, ''))}</p>`}</div>
      </div>` : `
      <article class="curr-mt-a" data-speaking="${TSPEAK.idx === i ? 1 : 0}" data-streaming="${m.streaming ? 1 : 0}">
        <header><span>${m.streaming ? (m.drawingBoard ? '导师正在执笔绘制白板…' : '导师正在流式批注…') : (m.nudge ? '导师主动来问' : '导师批注')}</span><span class="curr-mt-acts">${m.streaming ? '' : `${tutorCpBtn(m, i)}<button class="curr-tspeak" data-ti="${i}" aria-pressed="${TSPEAK.idx === i ? 'true' : 'false'}" title="用 ${esc(VOICE.voice)} 音色朗读这条批注" aria-label="朗读这条批注">${TSPEAK.idx === i ? MT_ICON.stop : MT_ICON.speak}</button>`}</span></header>
        ${tutorWhyHtml(m)}
        <div class="curr-tutor-text">${m.text ? renderRichMd(m.text) : '<div class="curr-chat-typing"><i></i><i></i><i></i></div>'}</div>
        ${tutorNudgeHtml(m, i)}${tutorSuggestHtml(m, i)}
        ${m.whiteboard ? `
          <div class="curr-wb-card">
            <div class="curr-wb-card-top">
              <span class="curr-wb-card-badge">AI 白板</span>
              <b title="${esc(m.whiteboard.title || '导师白板')}">${esc(m.whiteboard.title || '导师白板')}</b>
            </div>
            ${m.whiteboard.reason ? `<p class="curr-wb-card-why">${esc(m.whiteboard.reason)}</p>` : ''}
            <div class="curr-wb-card-foot">
              <span>${m.whiteboard.nodes?.length || 0} 节点 · ${m.whiteboard.edges?.length || 0} 连线</span>
              <button type="button" class="curr-wb-open" data-ti="${i}">打开板书 ↗</button>
            </div>
          </div>` : ''}
        ${m.anatomy ? `
          <div class="curr-wb-card curr-an-card">
            <div class="curr-wb-card-top">
              <span class="curr-wb-card-badge curr-an-badge">ANATOMY</span>
              <b title="${esc(m.anatomy.title)}">${esc(m.anatomy.title)}</b>
            </div>
            ${m.anatomy.metaphor ? `<p class="curr-wb-card-why">装置隐喻：${esc(m.anatomy.metaphor)}</p>` : ''}
            <div class="curr-wb-card-foot">
              <span>等距互动原理剖面机</span>
              <button type="button" class="curr-an-open" data-ti="${i}">打开互动原理机 ↗</button>
            </div>
          </div>` : ''}
      </article>`; }).join('')) +
    `<div id="curr-tutor-typing" ${S.tutorBusy && !S.tutorHistory[S.tutorHistory.length - 1]?.streaming ? '' : 'hidden'}>
      <article class="curr-mt-a"><header><span>导师正在批注…</span></header>
      <div class="curr-chat-typing"><i></i><i></i><i></i></div></article></div>`;
  $('#curr-mt-showall', body)?.addEventListener('click', () => {
    S.tutorShowAll = true;
    renderTutorBody();
  });
  body.scrollTop = body.scrollHeight;
}

// ── 导师批注卡朗读（/api/tts，当前 MiMo 音色；与幻灯片朗读互斥）
const TSPEAK = { idx: -1, token: 0, audio: null };
function tutorSpeechChunks(md) {
  const plain = String(md || '')
    .replace(/```[\s\S]*?```/g, '（代码略）')
    .replace(/\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]/g, '（公式略）')
    .replace(/^\s*\|?\s*:?-{2,}[-|:\s]*$/gm, '')
    .replace(/^\s*([-*_])(\s*\1){2,}\s*$/gm, '')
    .replace(/^\s*(#{1,6}|>|[-*•])\s?/gm, '')
    .replace(/[*`_#|]/g, '').replace(/❌/g, '').replace(/\s+/g, ' ').trim();
  const parts = plain.match(/[^。！？!?；;]+[。！？!?；;]?/g) || [];
  const out = [];
  let buf = '';
  for (const p of parts) {
    if ((buf + p).length > 180 && buf) { out.push(buf); buf = ''; }
    buf += p;
    while (buf.length > 180) { out.push(buf.slice(0, 180)); buf = buf.slice(180); }
  }
  if (buf.trim()) out.push(buf);
  return out.map(x => x.trim()).filter(Boolean);
}
function tutorSpeakUi() {
  $$('.curr-tspeak').forEach(b => {
    const on = Number(b.dataset.ti) === TSPEAK.idx;
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    b.innerHTML = on ? MT_ICON.stop : MT_ICON.speak;
    b.closest('.curr-mt-a')?.setAttribute('data-speaking', on ? '1' : '0');
  });
}
function tutorSpeakStop() {
  TSPEAK.token++;
  const a = TSPEAK.audio;
  if (a) { a.onended = null; a.onerror = null; a.pause(); a.removeAttribute('src'); a.load(); }
  if (TSPEAK.idx !== -1) { TSPEAK.idx = -1; tutorSpeakUi(); }
}
function tutorSpeakToggle(i) {
  if (TSPEAK.idx === i) { tutorSpeakStop(); return; }
  const m = S.tutorHistory[i];
  const chunks = m && m.role !== 'user' ? tutorSpeechChunks(m.text) : [];
  if (!chunks.length) { toast('这条批注没有可朗读的文字'); return; }
  tutorSpeakStop();
  voicePause();
  TSPEAK.idx = i;
  const tok = TSPEAK.token;
  if (!TSPEAK.audio) { TSPEAK.audio = new Audio(); TSPEAK.audio.preload = 'auto'; }
  const a = TSPEAK.audio;
  let k = 0;
  const play = () => {
    if (tok !== TSPEAK.token) return;
    if (k >= chunks.length) { tutorSpeakStop(); return; }
    a.onended = () => { k++; play(); };
    a.onerror = () => { if (tok !== TSPEAK.token) return; toast('朗读服务暂不可用', 'error'); tutorSpeakStop(); };
    opts.adapter.tts(chunks[k], VOICE.voice).then((res) => {
      if (destroyed || tok !== TSPEAK.token) return;
      a.src = res.url;
      a.playbackRate = VOICE.rate;
      a.play().catch((err) => { if (tok === TSPEAK.token && err?.name !== 'AbortError') { toast('浏览器阻止了播放', 'error'); tutorSpeakStop(); } });
      if (chunks[k + 1]) opts.adapter.prefetchTts(chunks[k + 1], VOICE.voice);
    }).catch(() => {
      if (destroyed || tok !== TSPEAK.token) return;
      toast('朗读服务暂不可用', 'error');
      tutorSpeakStop();
    });
  };
  tutorSpeakUi();
  play();
}


// ── 教学导演：教法说明 / 工具推荐 / 主动询问 ──
function tutorWhyHtml(m) {
  const t = m.teaching;
  if (!t || !t.rationale || m.streaming) return '';
  return `<div class="curr-mt-why" title="${esc((t.signals || []).join(' · '))}"><b>教法</b><span>${esc(t.rationale)}</span></div>`;
}
function lastAiIndex() {
  for (let i = S.tutorHistory.length - 1; i >= 0; i--) if (S.tutorHistory[i].role === 'ai') return i;
  return -1;
}
function tutorSuggestHtml(m, i) {
  const sg = m.teaching?.suggest;
  if (!sg || m.suggestDone || m.streaming || i !== lastAiIndex()) return '';
  const icon = sg.tool === 'anatomy' ? '⚙' : '▶';
  const yes = sg.tool === 'anatomy' ? '做一台' : '去闯关';
  return `<div class="curr-mt-suggest"><span>${icon} ${esc(sg.reason)}</span><button type="button" class="curr-sg-yes" data-ti="${i}">${yes}</button><button type="button" class="curr-sg-no" data-ti="${i}">不用</button></div>`;
}
function tutorNudgeHtml(m, i) {
  if (!m.nudge || m.nudgeDone) return '';
  return `<div class="curr-mt-nudge">${(m.nudge.options || []).map((o, oi) => `<button type="button" class="curr-nudge-opt" data-ti="${i}" data-oi="${oi}">${esc(o)}</button>`).join('')}</div>`;
}
function runSlashTool(tool, concept, contextText) {
  const n = curNode();
  if (!n) return;
  if (tool === 'anatomy') {
    const lesson = curLesson(n);
    const c = String(concept || lesson?.title || n.title || '').trim();
    if (c) void buildAnatomy(c, contextText || '', undefined, false);
  } else if (tool === 'game') {
    const saved = Array.isArray(S.project?.games?.[n.id]) ? S.project.games[n.id] : [];
    if (saved.length) {
      const latest = saved[saved.length - 1];
      opts.onOpenGame?.({ artifact: latest, loading: false, unitTitle: `${n.id} · ${n.title}`, focusConcept: latest.focusConcept, progress: null });
    } else {
      void buildGame(concept || '', false);
    }
  }
}

// ── / 召唤：模式、口吻、白板、原理机、闯关（不选就交给教学导演）
const SLASH_CMDS = [
  { k: 'mode', v: 'breakdown', label: '精讲', alias: ['jj', 'concept'], tip: '把概念拆开讲透' },
  { k: 'mode', v: 'practice', label: '练习', alias: ['lx', 'practice'], tip: '出一道紧扣卡点的小题' },
  { k: 'mode', v: 'hint', label: '提示', alias: ['ts', 'hint'], tip: '只给下一步方向，不给答案' },
  { k: 'mode', v: 'qa', label: '问答', alias: ['wd', 'qa'], tip: '围绕问题直接答疑' },
  { k: 'persona', v: 'platonic', label: '柏拉图', alias: ['blt', 'platonic'], tip: '言简意赅、反问引导' },
  { k: 'persona', v: 'direct', label: '直给', alias: ['zg', 'direct'], tip: '零铺垫直接给结论' },
  { k: 'persona', v: 'drill', label: '压测', alias: ['yc', 'drill'], tip: '反手出微题逼出边界' },
  { k: 'tool', v: 'whiteboard', label: '白板', alias: ['bb', 'wb', 'board'], tip: '这一问一定画白板' },
  { k: 'tool', v: 'anatomy', label: '原理机', alias: ['ylj', 'anatomy'], tip: '把概念做成可拨动的原理机' },
  { k: 'tool', v: 'game', label: '闯关', alias: ['cg', 'game'], tip: '打开/生成本单元实战关卡' },
];
const SLASH = { items: [], idx: 0 };
function slashQuery(ta) {
  const before = ta.value.slice(0, ta.selectionStart ?? ta.value.length);
  const m = before.match(/(?:^|\s)\/([^\s/]{0,8})$/);
  return m ? m[1] : null;
}
function renderSlashPop(ta) {
  const pop = $('#curr-slash-pop');
  if (!pop) return;
  const q = slashQuery(ta);
  if (q === null) { pop.hidden = true; SLASH.items = []; return; }
  const ql = q.toLowerCase();
  SLASH.items = SLASH_CMDS.filter(c => !ql || c.label.includes(q) || c.alias.some(a => a.startsWith(ql)));
  if (!SLASH.items.length) { pop.hidden = true; return; }
  SLASH.idx = Math.min(SLASH.idx, SLASH.items.length - 1);
  const GROUP = { mode: '教法', persona: '口吻', tool: '工具' };
  pop.innerHTML = SLASH.items.map((c, i) => `<button type="button" role="option" class="curr-slash-item" data-si="${i}" aria-selected="${i === SLASH.idx ? 'true' : 'false'}"><em>${GROUP[c.k]}</em><b>/${esc(c.label)}</b><small>${esc(c.tip)}</small></button>`).join('');
  pop.hidden = false;
}
function slashChipsHtml() {
  const s = S.slash || {};
  const chips = [];
  if (s.mode) chips.push(['mode', TUTOR_MODE_LABEL[s.mode]]);
  if (s.persona) chips.push(['persona', TUTOR_PERSONAS.find(x => x[0] === s.persona)?.[1] || s.persona]);
  if (s.whiteboard) chips.push(['whiteboard', '白板']);
  if (s.pendingTool) chips.push(['pendingTool', s.pendingTool === 'anatomy' ? '原理机' : '闯关']);
  return chips.map(([k, l]) => `<button type="button" class="curr-slash-chip" data-sk="${k}" title="点击取消">/${esc(l)} ×</button>`).join('');
}
function renderSlashChips() {
  const box = $('#curr-slash-chips');
  if (box) box.innerHTML = slashChipsHtml();
  const h = $('#curr-tutor-hint');
  if (h) h.textContent = tutorHintText();
  const ta = $('#curr-tutor-ta');
  if (ta) {
    ta.placeholder = S.slash?.pendingTool === 'anatomy'
      ? '输入想做成原理机的概念（直接按 Enter 默认用本节主题）…'
      : S.slash?.pendingTool === 'game'
        ? '可选输入闯关聚焦点（直接按 Enter 立即启动本单元关卡）…'
        : '在页边写下你的疑问…（输入 / 召唤 精讲·练习·白板·原理机·闯关）';
  }
}
function parseInlineSlashes(rawText, baseSlash) {
  let rest = String(rawText || '').trim();
  const next = { ...(baseSlash || {}) };
  let directTool = next.pendingTool || null;
  delete next.pendingTool;
  while (rest.startsWith('/')) {
    const m = rest.match(/^\/([^\s/]+)(?:\s+([\s\S]*))?$/);
    if (!m) break;
    const tok = m[1];
    const tl = tok.toLowerCase();
    const cmd = SLASH_CMDS.find(c => c.label === tok || c.alias.includes(tl));
    if (!cmd) break;
    rest = (m[2] || '').trim();
    if (cmd.k === 'mode') next.mode = cmd.v;
    else if (cmd.k === 'persona') next.persona = cmd.v;
    else if (cmd.k === 'tool' && cmd.v === 'whiteboard') next.whiteboard = true;
    else if (cmd.k === 'tool') directTool = cmd.v;
  }
  return { text: rest, slash: next, directTool };
}
function applySlash(ta, cmd) {
  if (!cmd) return;
  const pos = ta.selectionStart ?? ta.value.length;
  const before = ta.value.slice(0, pos).replace(/(^|\s)\/[^\s/]{0,8}$/, '$1');
  ta.value = before + ta.value.slice(pos);
  const pop = $('#curr-slash-pop');
  if (pop) pop.hidden = true;
  if (cmd.k === 'tool' && cmd.v !== 'whiteboard') {
    const rest = ta.value.trim();
    if (rest || cmd.v === 'game') {
      ta.value = '';
      signal({ kind: 'tool_accept', tool: cmd.v });
      runSlashTool(cmd.v, rest, rest);
      return;
    }
    S.slash = { ...(S.slash || {}), pendingTool: cmd.v };
    renderSlashChips();
    ta.focus();
    return;
  }
  if (cmd.k === 'mode') S.slash = { ...(S.slash || {}), mode: cmd.v };
  if (cmd.k === 'persona') S.slash = { ...(S.slash || {}), persona: cmd.v };
  if (cmd.k === 'tool') S.slash = { ...(S.slash || {}), whiteboard: true };
  renderSlashChips();
  ta.focus();
}
function bindSlash(v) {
  const ta = $('#curr-tutor-ta', v);
  if (!ta) return;
  ta.addEventListener('input', () => { SLASH.idx = 0; renderSlashPop(ta); });
  ta.addEventListener('keydown', (e) => {
    const pop = $('#curr-slash-pop');
    const open = !!pop && !pop.hidden && SLASH.items.length > 0;
    if (open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      SLASH.idx = (SLASH.idx + (e.key === 'ArrowDown' ? 1 : -1) + SLASH.items.length) % SLASH.items.length;
      renderSlashPop(ta);
      return;
    }
    if (open && (e.key === 'Enter' || e.key === 'Tab')) { e.preventDefault(); applySlash(ta, SLASH.items[SLASH.idx]); return; }
    if (open && e.key === 'Escape') { e.preventDefault(); pop.hidden = true; return; }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendTutor(); }
  });
  ta.addEventListener('blur', () => setTimeout(() => { const pop = $('#curr-slash-pop'); if (pop) pop.hidden = true; }, 150));
  $('#curr-slash-pop', v)?.addEventListener('mousedown', (e) => {
    const b = e.target.closest('.curr-slash-item');
    if (!b) return;
    e.preventDefault();
    applySlash(ta, SLASH.items[Number(b.dataset.si)]);
  });
  $('#curr-slash-chips', v)?.addEventListener('click', (e) => {
    const b = e.target.closest('.curr-slash-chip');
    if (!b) return;
    const s = { ...(S.slash || {}) };
    delete s[b.dataset.sk];
    S.slash = s;
    renderSlashChips();
  });
}

// ── 学习行为信号（只记行为，批量上报）
const SIG = { queue: [], timer: null };
function signal(ev) {
  const nodeId = ev.nodeId || curNode()?.id;
  if (!S.project || !nodeId) return;
  SIG.queue.push({ ...ev, nodeId });
  clearTimeout(SIG.timer);
  SIG.timer = setTimeout(() => { void flushSignals(); }, 1200);
}
async function flushSignals() {
  clearTimeout(SIG.timer);
  SIG.timer = null;
  const events = SIG.queue.splice(0);
  if (!events.length || !S.project || destroyed) return;
  try {
    const r = await api('POST', `/api/projects/${S.project.id}/signals`, { events });
    if (r?.behavior && S.project?.learnerProfile) S.project.learnerProfile.behavior = r.behavior;
  } catch { /* 行为信号失败不影响学习 */ }
}

// ── 页面停留 + 主动开口（停留 ≥150s 且 2 分钟内没互动）
const DWELL = { key: '', activeMs: 0, lastTick: 0, lastInteract: 0, nudged: new Set(), busy: false };
function dwellKey() {
  return S.step === 4 && !S.examOpen && S.nodeId && S.lessonIdx ? `${S.nodeId}|${S.lessonIdx}|${S.lessonPage}` : '';
}
function flushDwell() {
  if (!DWELL.key) return;
  const sec = Math.round(DWELL.activeMs / 1000);
  if (sec >= 20) {
    const [nodeId, lessonNo, page] = DWELL.key.split('|');
    signal({ kind: 'dwell', nodeId, lessonNo, page: Number(page), sec });
  }
}
function dwellTick() {
  if (destroyed) return;
  const now = Date.now();
  const delta = DWELL.lastTick ? Math.min(10_000, now - DWELL.lastTick) : 0;
  DWELL.lastTick = now;
  const key = dwellKey();
  if (key !== DWELL.key) { flushDwell(); DWELL.key = key; DWELL.activeMs = 0; return; }
  if (!key || document.hidden) return;
  DWELL.activeMs += delta;
  const quietMs = now - (DWELL.lastInteract || 0);
  const narrating = VOICE.playing && VOICE.key === VOICE.viewKey;
  const overlayOpen = !!rootEl.querySelector('.curr-wb-panel');
  if (overlayOpen) return;
  if (DWELL.activeMs >= 150_000 && quietMs >= 120_000 && !DWELL.nudged.has(key) && !DWELL.busy && !S.tutorBusy && !S.theater && !narrating) {
    void maybeNudge(key);
  }
}
async function maybeNudge(key) {
  DWELL.nudged.add(key);
  DWELL.busy = true;
  try {
    const [nodeId, lessonNo, pageStr] = key.split('|');
    const page = Number(pageStr);
    const lesson = curLesson(curNode());
    const scene = lesson?.classroom?.scenes?.[page];
    const r = await api('POST', `/api/projects/${S.project.id}/nodes/${nodeId}/nudge`, {
      lessonNo, page, dwellSec: Math.round(DWELL.activeMs / 1000), pageTitle: scene?.title || '',
    });
    if (!r?.speak || destroyed || dwellKey() !== key) return;
    setTutorCollapsed(false);
    S.tutorHistory.push({ role: 'ai', text: r.text, nudge: { options: r.options || [] }, at: new Date().toISOString() });
    renderTutorBody();
  } catch { /* 主动询问失败就不打扰 */ } finally {
    DWELL.busy = false;
  }
}

async function sendTutor(preset, quote, boardContext) {
  if (S.tutorBusy) { toast('导师正在回答上一问'); return; }
  const ta = $('#curr-tutor-ta');
  const rawInput = (preset ?? ta?.value ?? '').trim();
  const parsed = parseInlineSlashes(rawInput, S.slash);
  if (parsed.directTool) {
    S.slash = {};
    renderSlashChips();
    if (!preset && ta) ta.value = '';
    signal({ kind: 'tool_accept', tool: parsed.directTool });
    runSlashTool(parsed.directTool, parsed.text, parsed.text);
    return;
  }
  const text = parsed.text;
  if (!text) return;
  const p = S.project;
  const n = curNode();
  if (!p || !n) return;
  const lesson = curLesson(n);
  const scene = lesson?.classroom?.scenes?.[S.lessonPage];
  const pageNote = scene ? `（当前正在看第 ${lesson.no} 节第 ${S.lessonPage + 1} 页幻灯片：${scene.title || ''}）` : '';
  const slash = parsed.slash;
  S.slash = {};
  renderSlashChips();
  DWELL.lastInteract = Date.now();
  const slidePage = scene ? S.lessonPage : null;
  const metaBits = [
    slash.mode && `/${TUTOR_MODE_LABEL[slash.mode]}`,
    slash.persona && `/${TUTOR_PERSONAS.find(x => x[0] === slash.persona)?.[1] || ''}`,
    slash.whiteboard && '/白板',
  ].filter(Boolean);
  S.tutorHistory.push({ role: 'user', text, quote, meta: `${metaBits.length ? metaBits.join(' ') : '导演自动'} · 第 ${S.lessonPage + 1} 页` });
  const liveAi = { role: 'ai', text: '', lessonNo: S.lessonIdx, slidePage, whiteboard: null, streaming: true, drawingBoard: false };
  S.tutorHistory.push(liveAi);
  if (!preset && ta) ta.value = '';
  S.tutorBusy = true;
  const send = $('#curr-tutor-send');
  if (send) send.disabled = true;
  renderTutorBody();

  let lastRenderAt = 0;
  let rafPending = false;
  const scheduleTutorRender = () => {
    if (S.nodeId !== n.id) return;
    const now = performance.now();
    if (now - lastRenderAt >= 80) {
      lastRenderAt = now;
      renderTutorBody();
      return;
    }
    if (!rafPending) {
      rafPending = true;
      window.setTimeout(() => {
        rafPending = false;
        lastRenderAt = performance.now();
        if (S.nodeId === n.id) renderTutorBody();
      }, 80);
    }
  };

  let draftBoardId = `wb-draft-${Date.now().toString(36)}`;
  let streamedBoardOpened = false;
  try {
    const payload = {
      message: `${text}\n${pageNote}`.trim(),
      ...(slash.mode ? { mode: TUTOR_MODE_API[slash.mode] || 'read' } : {}),
      ...(slash.persona ? { persona: slash.persona } : {}),
      ...(slash.whiteboard ? { forceWhiteboard: true } : {}),
      ...(S.tutorThreadId ? { threadId: S.tutorThreadId } : {}),
      lessonNo: S.lessonIdx,
      slidePage,
      selectedQuote: quote || undefined,
      boardContext: boardContext || undefined,
    };
    const r = typeof opts.adapter.tutorStream === 'function'
      ? await opts.adapter.tutorStream(n.id, payload, {
          onProse: (proseText) => {
            liveAi.text = proseText;
            scheduleTutorRender();
          },
          onWbStart: (info) => {
            liveAi.drawingBoard = true;
            scheduleTutorRender();
            if (!streamedBoardOpened) {
              streamedBoardOpened = true;
              opts.onOpenWhiteboard?.({
                id: draftBoardId,
                title: info.title || '导师正在绘制白板…',
                reason: info.reason || '边讲边画梳理当前概念结构',
                nodes: [],
                edges: [],
                updatedAt: new Date().toISOString(),
              }, { streaming: true });
            }
          },
          onWbPatch: (wb) => {
            if (wb?.id) draftBoardId = wb.id;
            liveAi.drawingBoard = true;
            liveAi.whiteboard = wb;
            streamedBoardOpened = true;
            opts.onOpenWhiteboard?.(wb, { streaming: true });
          },
        })
      : await api('POST', `/api/projects/${p.id}/nodes/${n.id}/tutor`, payload);

    if (r.project && S.project?.id === r.project.id) { S.project = r.project; syncProfileBadges(); }
    if (r.threadId) S.tutorThreadId = r.threadId;
    else if (S.project?.activeTutorThread?.[n.id]) S.tutorThreadId = S.project.activeTutorThread[n.id];
    renderTutorThreadBar();
    const wb = r.whiteboard || null;
    const savedTurns = r.project?.tutor?.[n.id] || [];
    const lastSavedAi = [...savedTurns].reverse().find((t) => t.role === 'assistant');
    liveAi.text = r.reply || '（模型未回复）';
    liveAi.whiteboard = wb;
    liveAi.teaching = r.teaching || null;
    liveAi.at = lastSavedAi?.at || new Date().toISOString();
    liveAi.streaming = false;
    liveAi.drawingBoard = false;
    if (r.autoCheckpoint) S.tutorHistory.push({ role: 'sys', text: '' });
    if (wb) {
      opts.onOpenWhiteboard?.(wb, { streaming: false });
    } else if (streamedBoardOpened) {
      opts.onOpenWhiteboard?.(null);
    }
    if (r.action && S.nodeId === n.id) {
      if (r.action.type === 'open_anatomy') {
        signal({ kind: 'tool_accept', tool: 'anatomy' });
        runSlashTool('anatomy', r.action.concept || '', liveAi.text || '');
      } else if (r.action.type === 'open_game') {
        signal({ kind: 'tool_accept', tool: 'game' });
        runSlashTool('game', r.action.concept || '', '');
      } else if (r.action.type === 'goto_page' && Number.isFinite(Number(r.action.page))) {
        const moved = goPage(Number(r.action.page) - 1);
        if (moved) toast(`导师已为你翻到第 ${Number(r.action.page)} 页`, 'ok');
      }
    }
    refreshHealth();
  } catch (e) {
    liveAi.text = liveAi.text ? `${liveAi.text}\n\n❌ ${e.message}` : `❌ ${e.message}`;
    liveAi.streaming = false;
    liveAi.drawingBoard = false;
    if (streamedBoardOpened) opts.onOpenWhiteboard?.(null);
  } finally {
    S.tutorBusy = false;
    const s2 = $('#curr-tutor-send');
    if (s2) s2.disabled = false;
  }
  if (S.nodeId === n.id) renderTutorBody();
}

// ── 导师批注 → 学习检查点
function tutorCpBtn(m, i) {
  return m.cpSaved
    ? `<button class="curr-tcp" data-ti="${i}" data-saved="1" disabled title="已记为学习检查点">${MT_ICON.marked}<em>已存点</em></button>`
    : `<button class="curr-tcp" data-ti="${i}" title="记为学习检查点并同步侧写" aria-label="记为学习检查点">${MT_ICON.mark}</button>`;
}
function firstSentence(md) {
  const plain = String(md || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\$\$([\s\S]+?)\$\$/g, '$1')
    .replace(/\\[()[\]]/g, '').replace(/\$([^$\n]+)\$/g, '$1')
    .replace(/^\s*\|?\s*:?-{2,}[-|:\s]*$/gm, '')
    .replace(/^\s*(#{1,6}|>|[-*•]|\d+[.)、])\s?/gm, '')
    .replace(/[*`_#|]/g, '').replace(/❌/g, '').replace(/\s+/g, ' ').trim();
  const s = (plain.match(/^[^。！？!?；;\n]{4,}[。！？!?；;]?/) || [plain])[0];
  return s.length > 140 ? `${s.slice(0, 138)}…` : s;
}
async function tutorCheckpoint(i) {
  const m = S.tutorHistory[i];
  const p = S.project, n = curNode();
  if (!m || m.role !== 'ai' || m.cpSaved || !p || !n) return;
  const summary = firstSentence(m.text);
  if (!summary) { toast('这条批注没有可摘取的要点'); return; }
  const btn = $(`.curr-tcp[data-ti="${i}"]`);
  if (btn) btn.disabled = true;
  try {
    const lessonNo = m.lessonNo || S.lessonIdx || '';
    const slidePage = Number.isInteger(m.slidePage) ? m.slidePage : (curLesson(n)?.classroom ? S.lessonPage : null);
    const r = await api('POST', `/api/projects/${p.id}/checkpoints`, {
      kind: 'tutor_insight', nodeId: n.id, lessonNo, slidePage, summary,
    });
    if (r.project && S.project?.id === r.project.id) S.project = r.project;
    m.cpSaved = r.checkpoint?.id || true;
    if (btn) btn.outerHTML = tutorCpBtn(m, i);
    syncProfileBadges();
    if (LPM.open) renderProfileModal();
    toast('已存为学习检查点 · 侧写已同步', 'ok');
  } catch (e) {
    if (btn) btn.disabled = false;
    toast(`存点失败：${e.message}`, 'error');
  }
}

// ── 《学习者侧写与对话落盘》档案弹窗
const LPM = { open: false, tab: 'profile', busy: false, transcript: null, tload: false, terr: '', from: null };
const CP_KIND = {
  exam: ['考场验收', 'exam'],
  tutor_insight: ['手动顿悟', 'manual'],
  manual: ['手动顿悟', 'manual'],
  auto_tutor: ['自动伴学', 'auto'],
};
const PERSONA_LABEL = Object.fromEntries(TUTOR_PERSONAS.map(x => [x[0], x[1]]));

function openProfile(tab = 'profile', from) {
  LPM.open = true;
  LPM.tab = tab === 'log' ? 'log' : 'profile';
  LPM.from = from || (S.examOpen ? 'exam' : 'tutor');
  hideSelTool(); hideTip();
  renderProfileModal();
  if (LPM.tab === 'log') loadTranscript();
}
function closeProfile() {
  LPM.open = false;
  $('#curr-lp-modal')?.remove();
}
async function loadTranscript() {
  const p = S.project;
  if (!p || LPM.tload) return;
  LPM.tload = true; LPM.terr = '';
  if (LPM.open) renderProfileModal();
  try {
    const r = await api('GET', `/api/projects/${p.id}/transcript`);
    if (S.project?.id === p.id) LPM.transcript = { pid: p.id, ...(r.transcript || {}) };
  } catch (e) { LPM.terr = e.message; }
  LPM.tload = false;
  if (LPM.open) renderProfileModal();
}
async function saveProfile(patch, okMsg) {
  const p = S.project;
  if (!p || LPM.busy) return;
  LPM.busy = true;
  $('#curr-lp-modal')?.setAttribute('data-busy', '1');
  try {
    const r = await api('PUT', `/api/projects/${p.id}/profile`, patch);
    if (r.project && S.project?.id === r.project.id) S.project = r.project;
    syncProfileBadges();
    if (okMsg) toast(okMsg, 'ok');
    if (S.examOpen) renderExam();
  } catch (e) { toast(`侧写保存失败：${e.message}`, 'error'); }
  LPM.busy = false;
  if (LPM.open) renderProfileModal();
}

function lpTranscriptEntries() {
  const t = LPM.transcript;
  return t && t.pid === S.project?.id ? (t.entries || []) : [];
}
function downloadText(name, text, type) {
  const blob = new Blob([text], { type });
  const a = el('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  rootEl.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 400);
}
function exportTranscript(kind) {
  const p = S.project;
  const entries = lpTranscriptEntries();
  if (!p || !entries.length) { toast('暂无已落盘的伴学对话'); return; }
  const stamp = fmtDate(new Date().toISOString()).replace(/-/g, '');
  if (kind === 'jsonl') {
    downloadText(`${p.id}-transcript-${stamp}.jsonl`, entries.map(x => JSON.stringify(x)).join('\n') + '\n', 'application/x-ndjson;charset=utf-8');
    return;
  }
  const lp = lpOf(p);
  const cps = (p.checkpoints || []).slice().reverse();
  const md = [
    `# ${p.subject} · 伴学笔记`,
    '',
    `- 项目：${p.id}`,
    `- 校准难度：${lpDiff(p)} · 深度目标：${lp.targetDepth || '—'}`,
    `- 导出时间：${new Date().toLocaleString('zh-CN')}`,
    '',
    '## 学习检查点',
    '',
    ...(cps.length ? cps.map(c => `- ${fmtDate(c.at)} ${fmtTime(c.at)} · ${(CP_KIND[c.kind] || [c.kind])[0]}${c.nodeId ? ` · ${c.nodeId}` : ''}${c.lessonNo ? ` 第 ${c.lessonNo} 节` : ''}：${c.summary}`) : ['（暂无）']),
    '',
    '## 伴学原始对话',
    '',
    ...entries.flatMap(e => [
      `### ${fmtDate(e.ts)} ${fmtTime(e.ts)} · ${e.nodeId || ''}${e.lessonNo ? ` 第 ${e.lessonNo} 节` : ''}${Number.isInteger(e.slidePage) ? ` 第 ${e.slidePage + 1} 页` : ''} · ${PERSONA_LABEL[e.persona] || e.persona || ''}`,
      '',
      ...(e.selectedQuote ? [`> ${e.selectedQuote}`, ''] : []),
      `**问：** ${String(e.userMsg || '').replace(/\n（当前正在看第[^）]*）\s*$/, '')}`,
      '',
      String(e.aiReply || ''),
      '',
      '---',
      '',
    ]),
  ].join('\n');
  downloadText(`${p.id}-notes-${stamp}.md`, md, 'text/markdown;charset=utf-8');
}

function behaviorPaneHtml(p) {
  const lp = lpOf(p);
  const b = lp.behavior || null;
  const n = curNode();
  const mastery = n && lp.bktMastery?.[n.id] != null ? Math.round(lp.bktMastery[n.id] * 100) : null;
  const hint = n ? lp.hintLevelByNode?.[n.id] : null;
  const lastTeach = [...(p.tutor?.[n?.id] || [])].reverse().filter(t => t.role === 'assistant' && t.teaching?.rationale).slice(0, 3);
  const tools = b?.tools || {};
  const tl = (k, l) => tools[k] && (tools[k].offered || tools[k].accepted || tools[k].declined) ? `<span>${l} 推荐 ${tools[k].offered || 0} · 接受 ${tools[k].accepted || 0} · 跳过 ${tools[k].declined || 0}${tools[k].helped ? ` · 帮上忙 ${tools[k].helped}` : ''}</span>` : '';
  return `<div class="curr-lpm-behavior">
    <div class="curr-lpm-hermes-hd"><div><b>学习行为 · 教学导演的依据</b><small>只记行为，不推断性格</small></div></div>
    <dl class="curr-lpm-bdl">
      <div><dt>本单元掌握度</dt><dd>${mastery != null ? `${mastery}%` : '—'}</dd></div>
      <div><dt>当前提示级别</dt><dd>H${hint || 1}</dd></div>
      <div><dt>连续卡住</dt><dd>${b?.confusionStreak || 0} 轮</dd></div>
      <div><dt>闯关</dt><dd>${b ? `${b.games?.win || 0} 胜 ${b.games?.lose || 0} 负` : '—'}</dd></div>
    </dl>
    <p class="curr-lpm-chips">${tl('whiteboard', '白板')}${tl('anatomy', '原理机')}${tl('game', '闯关')}${b?.nudges?.shown ? `<span>主动询问 ${b.nudges.shown} 次 · 回应 ${b.nudges.replied || 0} · 关掉 ${b.nudges.dismissed || 0}</span>` : ''}</p>
    ${(b?.dwellHotspots || []).length ? `<p class="curr-lpm-bhot"><small>停留最久</small>${b.dwellHotspots.slice(0, 3).map(h => `<span>${esc(h.nodeId)} 第 ${esc(h.lessonNo)} 节第 ${Number(h.page) + 1} 页 · ${Math.max(1, Math.round(h.sec / 60))} 分钟</span>`).join('')}</p>` : ''}
    ${lastTeach.length ? `<h5 class="curr-lpm-why-h">我为什么这样教你</h5><ul class="curr-lpm-why">${lastTeach.map(t => `<li>${esc(t.teaching.rationale)}</li>`).join('')}</ul>` : '<p class="curr-lpm-hermes-note">和导师多聊几轮，这里会出现「我为什么这样教你」。</p>'}
  </div>`;
}

function renderProfileModal() {
  const p = S.project;
  if (!p || !LPM.open) { $('#curr-lp-modal')?.remove(); return; }
  const lp = lpOf(p);
  const d = lpDiff(p);
  const mastered = lp.masteredConcepts || [];
  const blind = lp.recurringBlindSpots || [];
  const cogStyle = lp.cognitiveStyle || [];
  const insights = lp.recentInsights || [];
  const lens = lp.disciplineLens || null;
  const cps = (p.checkpoints || []).slice().reverse();
  let host = $('#curr-lp-modal');
  const fresh = !host;
  if (fresh) { host = el('div', 'curr-lpm-back'); host.id = 'curr-lp-modal'; rootEl.appendChild(host); }
  host.dataset.busy = LPM.busy ? '1' : '0';
  const tabBtn = (k, l, sub) => `<button role="tab" data-lpm-tab="${k}" aria-selected="${LPM.tab === k ? 'true' : 'false'}"><b>${l}</b><small>${sub}</small></button>`;

  const profilePane = `
    <section class="curr-lpm-pane" data-pane="profile">
      <dl class="curr-lpm-dl">
        <div><dt>推断基础</dt><dd>${esc(lp.priorSummary || '未填写基础说明')}</dd></div>
        <div><dt>深度目标</dt><dd>${esc(lp.targetDepth || '—')}${lp.difficultyLocked ? '<em>难度已手动锁定</em>' : '<em>随考场成绩自动微调</em>'}</dd></div>
        ${lens ? `<div><dt>学科教授魂</dt><dd><b>${esc(lens.label)}</b> <em>${esc(lens.focus)}</em></dd></div>` : ''}
      </dl>
      <div class="curr-lpm-hermes">
        <div class="curr-lpm-hermes-hd">
          <div><b>Hermes 后台静默侧写</b><small>${lp.lastDistilledAt ? `最近蒸馏 ${fmtDate(lp.lastDistilledAt).slice(5)} ${fmtTime(lp.lastDistilledAt)}` : '随伴学与交卷自动后台提炼'}</small></div>
          <button type="button" class="curr-lpm-distill" data-distill-profile ${LPM.busy ? 'disabled' : ''}>${LPM.busy ? '蒸馏中…' : '↻ 立即蒸馏侧写'}</button>
        </div>
        <p class="curr-lpm-hermes-note">${esc(lp.profilerNote || '尚未完成首次后台侧写；多聊两轮伴学或点右上角立即蒸馏，即可提炼你的认知偏好与思维盲区。')}</p>
        <div class="curr-lpm-hermes-row">
          <small>认知偏好</small>
          <p class="curr-lpm-chips" data-k="style">${cogStyle.length ? cogStyle.map(x => `<span>${esc(x)}<button data-rm-style="${esc(x)}" title="移除此偏好" ${LPM.busy ? 'disabled' : ''}>×</button></span>`).join('') : '<em>持续观察中…</em>'}</p>
        </div>
        ${insights.length ? `
        <div class="curr-lpm-hermes-row">
          <small>近期关键突破</small>
          <ul class="curr-lpm-insights">${insights.slice().reverse().map(x => `<li><span>${esc(x)}</span><button data-rm-insight="${esc(x)}" title="移除" ${LPM.busy ? 'disabled' : ''}>×</button></li>`).join('')}</ul>
        </div>` : ''}
      </div>
      ${behaviorPaneHtml(p)}
      <h4 class="curr-lpm-h"><b>校准难度</b><small>考官出卷与导师讲解都按此档位</small></h4>
      <div class="curr-lpm-dial" role="radiogroup" aria-label="校准难度">
        ${DIFF_OPTS.map(([k, l, sub]) => `<button role="radio" data-diff="${k}" aria-checked="${d === k ? 'true' : 'false'}" ${LPM.busy ? 'disabled' : ''}><span>${k}</span><b>${l}</b><small>${sub}</small></button>`).join('')}
      </div>
      <div class="curr-lpm-tags">
        <div>
          <h4 class="curr-lpm-h"><b>已掌握概念</b><small>${mastered.length}</small></h4>
          <p class="curr-lpm-chips" data-k="ok">${mastered.length ? mastered.slice().reverse().map(x => `<span>${esc(x)}</span>`).join('') : '<em>暂无，通过考场验收或标记盲区后会出现在这里</em>'}</p>
        </div>
        <div>
          <h4 class="curr-lpm-h"><b>近期盲区 / 卡点</b><small>${blind.length}</small></h4>
          <p class="curr-lpm-chips" data-k="bad">${blind.length ? blind.slice().reverse().map(x => `<span>${esc(x)}<button data-master="${esc(x)}" title="标为已掌握" ${LPM.busy ? 'disabled' : ''}>✓ 已懂</button></span>`).join('') : '<em>暂无记录的卡点</em>'}</p>
        </div>
      </div>
      <form class="curr-lpm-note" id="curr-lpm-note">
        <label for="curr-lpm-note-ta">补充说明</label>
        <textarea id="curr-lpm-note-ta" rows="2" maxlength="400" placeholder="例如：线性代数已熟练，希望少讲矩阵运算，多讲测度直觉…">${esc(lp.manualNote || '')}</textarea>
        <button type="submit" ${LPM.busy ? 'disabled' : ''}>保存说明</button>
      </form>
      <p class="curr-lpm-privacy">隐私边界：考官出卷只读取本侧写的难度档与范围，绝不读取伴学原始对话。</p>
    </section>`;

  const t = LPM.transcript && LPM.transcript.pid === p.id ? LPM.transcript : null;
  const entries = lpTranscriptEntries();
  const recent = entries.slice(-6).reverse();
  const logPane = `
    <section class="curr-lpm-pane" data-pane="log">
      <div class="curr-lpm-file">
        <span><small>落盘路径</small><code>${esc(t?.file || `.data/transcripts/${p.id}.jsonl`)}</code></span>
        <span><small>已落盘</small><b>${t ? t.count : '…'}</b> 轮</span>
        <span><small>检查点</small><b>${cps.length}</b> 条</span>
      </div>
      <h4 class="curr-lpm-h"><b>检查点时间轴</b><small>最新在上</small></h4>
      <ol class="curr-lpm-tl">${cps.length ? cps.slice(0, 24).map(c => {
        const [lab, tone] = CP_KIND[c.kind] || [c.kind || '记录', 'manual'];
        return `<li data-tone="${tone}"><time>${fmtDate(c.at).slice(5)} ${fmtTime(c.at)}</time><span class="curr-lpm-kind">${esc(lab)}</span><p>${renderRichMd(c.summary, { inline: true, linkMaterials: false })}<small>${[c.nodeId, c.lessonNo ? `第 ${c.lessonNo} 节` : '', Number.isInteger(c.slidePage) ? `第 ${c.slidePage + 1} 页` : ''].filter(Boolean).map(esc).join(' · ')}</small></p></li>`;
      }).join('') : '<li class="curr-lpm-none">还没有检查点。在伴学批注右上点书签图标即可记一条。</li>'}</ol>
      <h4 class="curr-lpm-h"><b>最近落盘对话</b><small>JSONL 原文摘要</small></h4>
      <div class="curr-lpm-log">${LPM.tload && !t ? '<p class="curr-lpm-none">读取落盘记录…</p>'
        : LPM.terr ? `<p class="curr-lpm-none">读取失败：${esc(LPM.terr)}</p>`
        : recent.length ? recent.map(e => `<article><header><time>${fmtDate(e.ts).slice(5)} ${fmtTime(e.ts)}</time><span>${esc(e.nodeId || '')}${e.lessonNo ? ` · ${esc(e.lessonNo)}` : ''}</span><em>${esc(PERSONA_LABEL[e.persona] || e.persona || '')} · ${esc(e.mode || '')}</em></header>
            <p class="curr-lpm-u">${esc(String(e.userMsg || '').replace(/\n（当前正在看第[^）]*）\s*$/, '').slice(0, 120))}</p>
            <p class="curr-lpm-r">${esc(firstSentence(e.aiReply))}</p></article>`).join('')
        : '<p class="curr-lpm-none">暂无已落盘的伴学对话。</p>'}</div>
      <div class="curr-lpm-export">
        <button data-export="jsonl" ${entries.length ? '' : 'disabled'}>导出 JSONL</button>
        <button data-export="md" ${entries.length ? '' : 'disabled'}>导出 Markdown 笔记</button>
      </div>
    </section>`;

  host.innerHTML = `
    <div class="curr-lpm" role="dialog" aria-modal="true" aria-label="学习者侧写与对话落盘">
      <header class="curr-lpm-head">
        <div><small>LEARNER FILE · ${esc(p.id)}</small><b>学习者侧写与对话落盘</b></div>
        <span class="curr-lpm-lv">${d}</span>
        <button class="curr-lpm-x" data-lpm-close title="关闭" aria-label="关闭">×</button>
      </header>
      <nav class="curr-lpm-tabs" role="tablist">${tabBtn('profile', '学习者侧写', 'LEARNER PROFILE')}${tabBtn('log', '检查点与原对话落盘', 'CHECKPOINTS · TRANSCRIPT')}</nav>
      <div class="curr-lpm-body">${LPM.tab === 'profile' ? profilePane : logPane}</div>
    </div>`;

  if (fresh) {
    host.addEventListener('mousedown', (e) => { if (e.target === host) closeProfile(); });
    host.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeProfile(); } });
    host.addEventListener('click', (e) => {
      if (e.target.closest('[data-lpm-close]')) { closeProfile(); return; }
      const tb = e.target.closest('[data-lpm-tab]');
      if (tb) {
        LPM.tab = tb.dataset.lpmTab;
        renderProfileModal();
        if (LPM.tab === 'log') loadTranscript();
        return;
      }
      const df = e.target.closest('[data-diff]');
      if (df && !df.disabled) {
        if (df.dataset.diff === lpDiff()) return;
        saveProfile({ calibratedDifficulty: df.dataset.diff }, `校准难度已调为 ${df.dataset.diff}`);
        return;
      }
      const ms = e.target.closest('[data-master]');
      if (ms && !ms.disabled) { saveProfile({ markMastered: ms.dataset.master }, '已移入已掌握概念'); return; }
      const rs = e.target.closest('[data-rm-style]');
      if (rs && !rs.disabled) { saveProfile({ removeCognitiveStyle: rs.dataset.rmStyle }, '已移除认知偏好'); return; }
      const ri = e.target.closest('[data-rm-insight]');
      if (ri && !ri.disabled) { saveProfile({ removeInsight: ri.dataset.rmInsight }, '已移除记忆条目'); return; }
      const dp = e.target.closest('[data-distill-profile]');
      if (dp && !dp.disabled) { void distillProfileNow(); return; }
      const ex = e.target.closest('[data-export]');
      if (ex && !ex.disabled) exportTranscript(ex.dataset.export);
    });
    host.addEventListener('submit', (e) => {
      if (e.target.id !== 'curr-lpm-note') return;
      e.preventDefault();
      saveProfile({ manualNote: $('#curr-lpm-note-ta', host)?.value || '' }, '补充说明已保存');
    });
    setTimeout(() => $('.curr-lpm-x', host)?.focus(), 0);
  }
}

// ── 黑闸肃穆考场 ──────────────────────────────────────────────────────────────
let examState = { examId: null, answers: {}, result: null, busy: false };

function openExam() {
  if (S.theater) setTheater(false);
  voiceStop(); tutorSpeakStop(); NOTES.open = false;
  S.examOpen = true;
  examState.unsealed = false;
  hideSelTool(); hideTip();
  syncShellFlags();
  renderExam();
}
async function closeExam() {
  const p = S.project, n = curNode();
  if (p && n && n.mastery?.phase === 'exam_active') {
    try {
      const r = await api('POST', `/api/projects/${p.id}/nodes/${n.id}/exam/abandon`, {});
      if (r?.project) S.project = r.project;
    } catch { /* ignore */ }
  }
  examTimerStop();
  S.examOpen = false;
  $('#curr-examroom')?.remove();
  syncShellFlags();
  renderV04Stage();
}

function reviewLessonNo(text, n) {
  const m = String(text || '').match(/第\s*0?(\d{1,2})\s*节|(?:^|[^\d])(\d{2})\s*[《节]/);
  const no = m ? String(m[1] || m[2]).padStart(2, '0') : null;
  return (n.lessons || []).some(l => l.no === no) ? no : null;
}

// ── 莱茵监考考核台 · Proctored Examination Desk ──
const XM_ICON = {
  clock: MT_SVG('<circle cx="8" cy="9" r="5.2"/><path d="M8 6.4V9l1.8 1.2M6.4 2.2h3.2"/>', 13),
  pause: MT_SVG('<path d="M6 4.5v7M10 4.5v7"/>', 11),
  lock: MT_SVG('<rect x="3.5" y="7.2" width="9" height="6.3" rx="1"/><path d="M5.6 7.2V5.1a2.4 2.4 0 0 1 4.8 0v2.1"/>', 11),
  eye: MT_SVG('<path d="M1.8 8S4 3.8 8 3.8 14.2 8 14.2 8 12 12.2 8 12.2 1.8 8 1.8 8z"/><circle cx="8" cy="8" r="1.9"/>', 12),
};
const XM_ARCH = {
  human_benchmark: ['人类真题原型', 'bench'],
  concept_probe: ['概念排雷', 'probe'],
  applied_synthesis: ['实战迁移', 'apply'],
};
const XM_ERR = {
  mastered: ['已掌握', 'ok'],
  concept_gap: ['概念未通', 'gap'],
  boundary_miss: ['漏边界前提', 'edge'],
  notation_slip: ['规范记号失误', 'slip'],
  incomplete: ['未作答', 'none'],
};
const examDiffOf = (exam) => ['L1', 'L2', 'L3'].includes(exam?.calibratedDifficulty) ? exam.calibratedDifficulty : null;
function examCalibHtml(exam, cls) {
  const d = examDiffOf(exam);
  const cur = lpDiff();
  const label = DIFF_OPTS.find(x => x[0] === (d || cur))?.[1] || '';
  const note = exam?.calibrationNote || (d ? '' : '本卷生成于侧写校准之前，重出可按当前侧写定难');
  return `<div class="curr-xcal ${cls || ''}" data-stale="${d && d !== cur ? 1 : 0}">
    <span class="curr-xcal-lv"><b>${esc(d || cur)}</b><small>${d ? '侧写定级' : '当前侧写'}</small></span>
    <p><b>${esc(label)}</b>${note ? `<span>${esc(note)}</span>` : ''}${d && d !== cur ? `<em>侧写已调至 ${esc(cur)}，重出即可匹配新难度</em>` : ''}</p>
    <button type="button" class="curr-xcal-btn" data-open-profile="profile">校准侧写</button>
  </div>`;
}
let examTimer = null;
const pad2 = (x) => String(x).padStart(2, '0');
function examClockText(ms) {
  const t = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = t % 60;
  return h ? `${h}:${pad2(m)}:${pad2(s)}` : `${pad2(m)}:${pad2(s)}`;
}
function examElapsed() { return (examState.acc || 0) + (examState.paused ? 0 : Date.now() - (examState.t0 || Date.now())); }
function examTick() {
  const c = $('#curr-xt-clock');
  if (!c) { clearInterval(examTimer); examTimer = null; return; }
  const b = $('b', c);
  if (b) b.textContent = examState.hideClock ? '··:··' : examClockText(examElapsed());
}
function examTimerStart() { clearInterval(examTimer); examTimer = setInterval(examTick, 1000); examTick(); }
function examTimerStop() { clearInterval(examTimer); examTimer = null; }

function examDraftKey(p, n, examId) { return `crv3.examdraft.${p.id}.${n.id}.${examId}`; }
function examLoadDraft(p, n, examId) {
  try { const o = JSON.parse(localStorage.getItem(examDraftKey(p, n, examId)) || '{}'); return o && typeof o === 'object' ? o : {}; } catch { return {}; }
}
function examSaveDraft(p, n) {
  if (!examState.examId || examState.result) return;
  try { localStorage.setItem(examDraftKey(p, n, examState.examId), JSON.stringify({ answers: examState.answers, checks: examState.checks })); } catch { /* 忽略 */ }
}
function examClearDraft(p, n, examId) { try { localStorage.removeItem(examDraftKey(p, n, examId)); } catch { /* 忽略 */ } }
function examFresh(p, n, exam, unsealed) {
  const last = (exam.attempts || []).filter(a => a.examId === exam.id).pop() || null;
  const d = last ? {} : examLoadDraft(p, n, exam.id);
  const st = {
    examId: exam.id, answers: { ...(d.answers || {}) }, checks: d.checks && typeof d.checks === 'object' ? d.checks : {},
    result: last, busy: false, grading: false, unsealed: !!unsealed,
    view: 'focus', cur: 0, t0: Date.now(), acc: 0, paused: false, hideClock: false,
  };
  if (last) for (const a of last.answers || []) st.answers[a.id] = a.answer;
  return st;
}
const examWordCount = (v) => String(v || '').replace(/\s/g, '').length;

// 题干结构化：把 (1)(2)(3) / (a)(b)(c) 子问拆为缩进编号行（跳过 X(1)=X(2) 这类函数调用）
function examPromptHtml(text, linkMaterials = false) {
  const s = String(text || '');
  const md = (t) => renderRichMd(t, { linkMaterials });
  const re = /[（(]\s*([0-9]{1,2}|[a-hA-H])\s*[)）]/g;
  const seq = [];
  let m, kind = null, want = null;
  while ((m = re.exec(s))) {
    if (m.index > 0 && /[A-Za-z0-9_}\])\u0370-\u03ff]/.test(s[m.index - 1])) continue;
    if (/^\s*[=+\-*/^<>≤≥≠]/.test(s.slice(re.lastIndex))) continue;
    const lab = m[1].toLowerCase();
    if (!seq.length) {
      if (lab === '1' || lab === 'a') { kind = lab === '1' ? 'n' : 'a'; want = lab === '1' ? '2' : 'b'; seq.push({ i: m.index, end: re.lastIndex, lab: m[1] }); }
      continue;
    }
    if (lab === want) {
      seq.push({ i: m.index, end: re.lastIndex, lab: m[1] });
      want = kind === 'n' ? String(Number(want) + 1) : String.fromCharCode(want.charCodeAt(0) + 1);
    }
  }
  if (seq.length < 2) return md(s);
  const lead = s.slice(0, seq[0].i).trim();
  const items = seq.map((x, k) => s.slice(x.end, k + 1 < seq.length ? seq[k + 1].i : s.length).trim());
  return `${lead ? `<div class="curr-xq-lead">${md(lead)}</div>` : ''}
    <ol class="curr-xq-subs">${items.map((t, k) => `<li><b>(${esc(seq[k].lab)})</b><div>${md(t)}</div></li>`).join('')}</ol>`;
}

function renderExam() {
  const p = S.project, n = curNode();
  const host = $('#curr-v04');
  if (!p || !n || !host) return;
  let room = $('#curr-examroom');
  if (!room) { room = el('section', 'curr-examroom curr-enter'); room.id = 'curr-examroom'; host.appendChild(room); }
  const exam = p.exams?.[n.id] || null;
  if (exam && examState.examId !== exam.id) examState = examFresh(p, n, exam, examState.unsealed);
  const res = examState.result;
  const passed = !!res?.passed;
  const pct = res ? Math.round((res.ratio ?? (res.max ? res.total / res.max : 0)) * 100) : null;
  const thr = Math.round(((res?.threshold) || 0.8) * 100);
  const nextNode = passed ? (p.nodes || []).find(x => x.id === res.unlocked) || (p.nodes || []).find(x => x.id !== n.id && x.status === 'learning' && (x.prerequisites || []).includes(n.id)) : null;
  const objectives = n.objectives || [];
  const qs = exam?.questions || [];
  const maxSum = qs.reduce((a, q) => a + (Number(q.max) || 0), 0);
  const need = Math.ceil(maxSum * 0.8);
  const matIds = new Set((p.materials || []).map(m => m.id));
  if (examState.cur >= qs.length) examState.cur = 0;
  const cur = examState.cur || 0;
  const view = examState.view === 'all' ? 'all' : 'focus';
  const gradeOf = (q) => res?.results?.find(x => x.id === q.id) || null;
  const okOf = (gr) => gr ? (gr.score / (gr.max || 1) >= 0.8 ? 1 : 0) : '';

  const telemetry = (full) => `
    <header class="curr-xt" id="curr-xt">
      <div class="curr-xt-l"><span class="curr-xt-lamp" aria-hidden="true"></span><b>闭卷盲审 · 伴学已断开</b>${exam ? `<code>${esc(exam.id)}</code>` : ''}</div>
      <div class="curr-xt-c">${full && qs.length ? `
        <nav class="curr-xt-lamps" aria-label="题号导航">${qs.map((q, i) => `<button class="curr-xt-q" data-qi="${i}" data-cur="${i === cur ? 1 : 0}" data-done="${examWordCount(examState.answers[q.id]) >= 10 ? 1 : 0}" data-ok="${okOf(gradeOf(q))}" title="${esc(q.id)} · 满分 ${q.max}"><i></i>${esc(q.id)}</button>`).join('')}</nav>
        ${!res ? `<span class="curr-xt-clock"><button id="curr-xt-clock" data-paused="${examState.paused ? 1 : 0}" title="点按暂停 / 继续计时">${examState.paused ? XM_ICON.pause : XM_ICON.clock}<b>${examState.hideClock ? '··:··' : examClockText(examElapsed())}</b></button><button id="curr-xt-eye" aria-pressed="${examState.hideClock ? 'true' : 'false'}" title="隐藏 / 显示计时数字">${XM_ICON.eye}</button></span>` : `<span class="curr-xt-graded">已交卷 · 红墨批改完成</span>`}` : ''}
      </div>
      <div class="curr-xt-r">${full && qs.length ? `
        <div class="curr-xt-view" role="group" aria-label="版式">
          <button data-view="focus" aria-pressed="${view === 'focus' ? 'true' : 'false'}">${res ? '逐题复盘' : '逐题专注'}</button><button data-view="all" aria-pressed="${view === 'all' ? 'true' : 'false'}">${res ? '全卷复盘' : '全卷展开'}</button>
        </div>` : ''}
        <button class="curr-xt-leave" id="curr-exam-close">退出考场 ×</button>
      </div>
    </header>`;

  room.dataset.sealed = '0';
  const masteryHandled = renderMasteryGateIfNeeded(room, p, n, telemetry(false), {
    esc,
    renderRichMd,
    api,
    toast,
    onProjectUpdate: (proj) => { S.project = proj; renderExam(); },
    onJumpLesson: (lessonNo) => {
      void closeExam();
      S.lessonNo = lessonNo;
      S.lessonPage = 0;
      renderV04();
    },
    onStartTargetedExam: (patchId) => { void examGenerate(p, n, { mode: 'targeted', patchId }); },
    onStartFullExam: () => { void examGenerate(p, n, { mode: 'full', dualGate: true }); },
    onCloseExam: () => { void closeExam(); },
  });
  if (masteryHandled) return;

  if (exam && !res && !examState.unsealed && !examState.busy) {
    examTimerStop();
    room.dataset.sealed = '1';
    room.innerHTML = `${telemetry(false)}
    <div class="curr-packet-stage">
      <article class="curr-packet" id="curr-packet" aria-label="绝密密封考卷袋">
        <div class="curr-packet-flap">
          <span class="curr-packet-cut" aria-hidden="true"><i>✂</i></span>
        </div>
        <div class="curr-packet-body">
          <div class="curr-packet-top">
            <span class="curr-packet-file">FILE · ${esc(exam.id)}</span>
            <span class="curr-packet-file">${esc(n.id)} · SEALED ${fmtDate(exam.createdAt || exam.at || Date.now())}</span>
          </div>
          <h2 class="curr-packet-title"><b>CONFIDENTIAL EXAM</b><small>绝密密封考卷袋 · CONFIDENTIAL EXAM PACKET</small></h2>
          <div class="curr-packet-mid">
            <svg class="curr-packet-seal" viewBox="0 0 120 120" aria-hidden="true">
              <defs><path id="curr-seal-arc" d="M60 60 m-44 0 a44 44 0 1 1 88 0 a44 44 0 1 1 -88 0"/></defs>
              <circle cx="60" cy="60" r="56" fill="none" stroke="currentColor" stroke-width="3"/>
              <circle cx="60" cy="60" r="50" fill="none" stroke="currentColor" stroke-width="1"/>
              <circle cx="60" cy="60" r="30" fill="none" stroke="currentColor" stroke-width="1.5"/>
              <text font-size="9.5" font-weight="700" letter-spacing="2.6" fill="currentColor"><textPath href="#curr-seal-arc">RHINE LAB · EXAMINATION BOARD · 莱茵考务 ·</textPath></text>
              <text x="60" y="57" text-anchor="middle" font-size="13" font-weight="900" fill="currentColor">考务</text>
              <text x="60" y="72" text-anchor="middle" font-size="8" font-weight="700" letter-spacing="1" fill="currentColor">OFFICIAL</text>
            </svg>
            <dl class="curr-packet-dl">
              <div><dt>单元</dt><dd>${esc(n.id)} · ${esc(n.title)}</dd></div>
              <div><dt>题数</dt><dd>${qs.length} 道综合题</dd></div>
              <div><dt>满分</dt><dd>${maxSum} 分</dd></div>
              <div><dt>通关线</dt><dd>≥80% · ${need} 分</dd></div>
            </dl>
          </div>
          ${examCalibHtml(exam, 'curr-xcal-packet')}
          <span class="curr-packet-red">DO NOT COPY · 伴学已隔离</span>
          <p class="curr-packet-rule">启封即开考。考官只依据单元目标与材料池盲审，判分不读取任何伴学对话。</p>
          <button class="curr-packet-open" id="curr-packet-open">✂ 沿虚线启封作答</button>
        </div>
      </article>
    </div>`;
    $('#curr-exam-close', room)?.addEventListener('click', closeExam);
    $('.curr-xcal-btn', room)?.addEventListener('click', () => openProfile('profile', 'exam'));
    $('#curr-packet-open', room)?.addEventListener('click', (e) => {
      e.currentTarget.disabled = true;
      sfx('tear');
      $('#curr-packet', room)?.setAttribute('data-tear', '1');
      setTimeout(() => {
        examState.unsealed = true;
        examState.t0 = Date.now(); examState.acc = 0; examState.paused = false;
        if (!S.examOpen) return;
        room.classList.add('curr-unseal-in');
        renderExam();
      }, 350);
    });
    return;
  }
  room.dataset.view = view;
  room.dataset.graded = res ? '1' : '0';
  const doneCount = () => qs.filter(q => (examState.answers[q.id] || '').trim()).length;

  if (!exam) {
    examTimerStop();
    const readyPatch = activePatchForNode(p, n.id);
    const isTargeted = readyPatch?.status === 'retest_ready' && readyPatch.source === 'practical';
    room.innerHTML = `${telemetry(false)}${renderDualGateStepperHtml(n)}
    <div class="curr-xd-start">
      <div><small>EXAM DESK · ${esc(n.id)}</small><b>${isTargeted ? '准备开启定向闭卷复考' : '尚未生成考卷'}</b>
      <p>${isTargeted ? '已保留你上次通过题目的成绩，考官将针对回炉补洞的薄弱点命制新情境复考题，工作台内严格闭卷。' : '独立考官将依据单元目标与绑定材料命制综合题（附评分细则）。命题与判分都不读取伴学对话，开考后将自动开启工作台闭卷隔离。'}</p>
      <button class="curr-xd-primary" id="curr-exam-gen" ${examState.busy ? 'disabled' : ''}>${examState.busy ? '考官命题中…' : isTargeted ? '开启定向闭卷复考 →' : '请考官命题 →'}</button></div>
    </div>`;
    $('#curr-exam-close', room)?.addEventListener('click', closeExam);
    $('#curr-exam-gen', room)?.addEventListener('click', () =>
      examGenerate(p, n, isTargeted ? { mode: 'targeted', patchId: readyPatch.id } : undefined),
    );
    return;
  }

  // 左栏：评分细则 + 考前自查
  const rubricBlock = (q, qi) => {
    const gr = gradeOf(q);
    return `
    <section class="curr-xr" data-qi="${qi}" data-cur="${qi === cur ? 1 : 0}">
      <header><b>${esc(q.id)}</b><span>满分 ${q.max}</span>${(q.objectiveRefs || []).length ? `<small>目标 ${q.objectiveRefs.join('、')}</small>` : ''}${gr ? `<em data-ok="${okOf(gr)}">${gr.score}/${gr.max}</em>` : ''}</header>
      <ul>${(q.rubric || []).map((r, ri) => {
        const ck = !!examState.checks[`${q.id}:${ri}`];
        const c = gr?.criteria?.[ri];
        return `<li data-checked="${ck ? 1 : 0}"${c ? ` data-full="${c.awarded >= c.max ? 1 : 0}"` : ''}>
          ${res ? `<span class="curr-xr-got">${c ? c.awarded : 0}<small>/${r.points}</small></span>`
            : `<button class="curr-xr-ck" data-ck="${esc(q.id)}:${ri}" role="checkbox" aria-checked="${ck ? 'true' : 'false'}" title="自查：我已回应此要点"><svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 6.4l2.3 2.3 4.7-5"/></svg></button>`}
          <div><p>${renderRichMd(r.criterion, { inline: true, linkMaterials: !!res })}</p><span class="curr-xr-w" style="--w:${q.max ? r.points / q.max : 0}"><i></i></span><em>${r.points} 分</em></div>
        </li>`;
      }).join('')}</ul>
    </section>`;
  };
  const checkedN = (q) => (q.rubric || []).filter((_, ri) => examState.checks[`${q.id}:${ri}`]).length;
  const brief = `
    <aside class="curr-xd-brief">
      ${examCalibHtml(exam, 'curr-xcal-brief')}
      <div class="curr-xb-unit">
        <small>${esc(n.id)} · 单元考核</small>
        <b>${esc(n.title)}</b>
        <p><span>满分 <strong>${maxSum}</strong></span><span>通关线 <strong>≥80% · ${need}/${maxSum}</strong> 分解锁下一单元</span></p>
      </div>
      ${objectives.length ? `<details class="curr-xb-objs"><summary>单元考核目标 · ${objectives.length} 条</summary><ol>${objectives.map(o => `<li>${esc(o)}</li>`).join('')}</ol></details>` : ''}
      <div class="curr-xb-rubhead"><b>${view === 'focus' ? `${esc(qs[cur]?.id || '')} 透明评分细则` : '全卷评分细则'}</b><small>${res ? '红墨逐条得分' : '勾选仅作自查 · 不提交'}</small></div>
      <div class="curr-xb-rubs">${(view === 'focus' ? [qs[cur]] : qs).filter(Boolean).map(q => rubricBlock(q, qs.indexOf(q))).join('')}</div>
      ${!res && view === 'focus' && qs[cur] ? `<p class="curr-xb-self">自查进度 ${checkedN(qs[cur])} / ${(qs[cur].rubric || []).length}</p>` : ''}
      <p class="curr-xb-rule">考官只看单元目标与材料池命题；判分不读取任何伴学对话。空白作答记 0 分。</p>
    </aside>`;

  // 成绩单
  const attempts = (exam.attempts || []);
  const weakAll = res ? [...new Set((res.results || []).flatMap(r => r.weakPoints || []))].slice(0, 6) : [];
  const weakQ = res ? (res.results || []).slice().sort((a, b) => a.score / (a.max || 1) - b.score / (b.max || 1))[0] : null;
  const weakNo = weakQ ? reviewLessonNo(weakQ.review, n) : null;
  const report = res ? `
    <section class="curr-xs-report" data-pass="${passed ? 1 : 0}">
      <header><small>RHINE LAB · 莱茵考务鉴定成绩单</small><span>${esc(exam.id)} · ${fmtDate(res.at)} ${fmtTime(res.at)}</span></header>
      <div class="curr-xs-main">
        <div class="curr-xs-total"><b>${res.total}<small> / ${res.max}</small></b><em>${pct}%</em></div>
        <div class="curr-xs-meter">
          <div class="curr-xs-ruler" style="--v:${pct / 100};--t:${thr / 100}"><i></i><span>${thr}% 通关线</span></div>
          <div class="curr-xs-pills">${(res.results || []).map(r => `<span data-ok="${okOf(r)}">${esc(r.id)} <b>${r.score}/${r.max}</b></span>`).join('')}</div>
          ${weakAll.length ? `<div class="curr-xs-weak"><small>薄弱点</small>${weakAll.map(w => `<span>${esc(w)}</span>`).join('')}</div>` : ''}
        </div>
        <div class="curr-xs-verdict">${passed ? `
          <span class="curr-xs-stamp"><b>MASTERED</b><small>单元脱密通关</small></span>
          ${nextNode ? `<button class="curr-xd-primary" id="curr-exam-next">进入已解锁的下一单元 ${esc(nextNode.id)} →</button>` : `<button class="curr-xd-primary" id="curr-exam-map">回技能地图查看通电 →</button>`}` : `
          <span class="curr-xs-fail">未达 ${thr}% 通关线</span>
          <button class="curr-xd-primary" id="curr-exam-weak" data-no="${esc(weakNo || S.lessonIdx || '')}">按薄弱点回微课复盘${weakNo ? ` · 第 ${esc(weakNo)} 节` : ''} ↗</button>
          <button class="curr-xd-ghost" id="curr-exam-regen" ${examState.busy ? 'disabled' : ''}>${examState.busy ? '考官命题中…' : '重新出卷再战'}</button>`}
        </div>
      </div>
      ${attempts.length > 1 ? `<footer class="curr-xs-trail"><small>历次得分</small>${attempts.map((a, i) => `<span data-pass="${a.passed ? 1 : 0}">第 ${i + 1} 次 <b>${Math.round((a.ratio ?? (a.max ? a.total / a.max : 0)) * 100)}%</b></span>`).join('<i>→</i>')}</footer>` : ''}
    </section>` : '';

  // 答题卡
  const qCard = (q, qi) => {
    const gr = gradeOf(q);
    const reviewNo = gr ? (reviewLessonNo(gr.prescription, n) || reviewLessonNo(gr.review, n)) : null;
    const err = gr ? XM_ERR[gr.errorType] || null : null;
    const mats = (q.materialRefs || []).filter(Boolean);
    const words = examWordCount(examState.answers[q.id]);
    return `
    <article class="curr-xq" data-qi="${qi}" id="curr-xq-${qi}" data-graded="${gr ? 1 : 0}" data-ok="${okOf(gr)}">
      <header class="curr-xq-head">
        <span class="curr-xq-no">ITEM ${pad2(qi + 1)} <small>/ ${pad2(qs.length)}</small></span>
        <span class="curr-xq-pts">${q.max} PTS</span>
        ${XM_ARCH[q.archetype] ? `<span class="curr-xq-arch" data-a="${XM_ARCH[q.archetype][1]}">${XM_ARCH[q.archetype][0]}</span>` : ''}
        ${['L1', 'L2', 'L3'].includes(q.difficultyTag) ? `<span class="curr-xq-lv" title="难度档 ${esc(q.difficultyTag)}">${esc(q.difficultyTag)}</span>` : ''}
        <span class="curr-xq-mats">${mats.map(id => res && matIds.has(id)
          ? `<button class="curr-mref curr-xq-mat" data-mid="${esc(id)}" title="打开 ${esc(id)} 实物预览复盘">${esc(id)}</button>`
          : `<span class="curr-xq-mat" data-locked="1" title="闭卷考核期间已锁闭，交卷后解锁复盘">${XM_ICON.lock}${esc(id)}</span>`).join('')}</span>
        ${gr ? `<span class="curr-xq-ink" aria-label="得分 ${gr.score}/${gr.max}">${gr.score}<small> / ${gr.max}</small></span>` : ''}
      </header>
      ${q.sourceOrigin ? `<div class="curr-xq-origin"><small>原型出处</small><span>${res ? renderRichMd(q.sourceOrigin, { inline: true }) : esc(q.sourceOrigin)}</span></div>` : ''}
      <div class="curr-xq-prompt">${examPromptHtml(q.prompt, !!res)}</div>
      <div class="curr-xq-paper">
        <textarea class="curr-exam-textarea" data-qid="${esc(q.id)}" data-qi="${qi}" rows="9" placeholder="${res ? '（未作答）' : '在横格纸上作答…可分点回应每个子问'}" ${res || examState.busy ? 'disabled' : ''}>${esc(examState.answers[q.id] || '')}</textarea>
        <span class="curr-xq-count" data-qid="${esc(q.id)}">已写 <b>${words}</b> 字${res ? '' : words ? ' · 草稿已暂存' : ''}</span>
      </div>
      ${gr ? `
      <div class="curr-ink">
        <header><span>红墨批注 · 独立考官</span>${err ? `<span class="curr-ink-err" data-e="${err[1]}">${err[0]}</span>` : ''}</header>
        ${(gr.criteria || []).map(c => `<div class="curr-ink-row" data-full="${c.awarded >= c.max ? 1 : 0}"><b>${c.awarded}/${c.max}</b><span>${renderRichMd(c.criterion, { inline: true })}${c.comment ? `<em>${renderRichMd(c.comment, { inline: true })}</em>` : ''}</span></div>`).join('')}
        ${gr.comment ? `<div class="curr-ink-comment"><b>批：</b>${renderRichMd(gr.comment)}</div>` : ''}
        ${gr.nudge ? `<div class="curr-ink-nudge"><small>考官点拨 · 关键反例</small>${renderRichMd(gr.nudge)}</div>` : ''}
        ${gr.prescription ? `<div class="curr-ink-rx"><small>补课处方</small>${renderRichMd(gr.prescription)}</div>` : ''}
        ${(gr.weakPoints || []).length ? `<div class="curr-ink-weak"><b>薄弱点</b>${gr.weakPoints.map(w => `<span>${esc(w)}</span>`).join('')}</div>` : ''}
        <div class="curr-ink-review">
          ${gr.review && gr.review !== gr.prescription ? `<span>${esc(gr.review)}</span>` : '<span></span>'}
          <span class="curr-ink-acts">
            <button class="curr-ink-tutor" data-qi="${qi}" data-no="${esc(reviewNo || S.lessonIdx || '')}">带错因去伴学画图复盘 ↗</button>
            <button class="curr-ink-back" data-no="${esc(reviewNo || S.lessonIdx || '')}">返回${reviewNo ? `第 ${esc(reviewNo)} 节` : ''}微课复习 ↗</button>
          </span>
        </div>
      </div>` : ''}
    </article>`;
  };
  const shown = view === 'focus' ? [qs[cur]].filter(Boolean) : qs;
  const flow = `
    <footer class="curr-xd-flow">
      <div class="curr-xf-nav">${view === 'focus' ? `
        <button class="curr-xd-ghost" id="curr-xf-prev" ${cur <= 0 ? 'disabled' : ''}>← 上一题</button>
        <button class="curr-xd-ghost" id="curr-xf-next" ${cur >= qs.length - 1 ? 'disabled' : ''}>下一题 →</button>` : ''}
        <span class="curr-xf-count" id="curr-exam-count"></span>
      </div>
      <div class="curr-xf-act">${!res ? `
        <button class="curr-xd-link" id="curr-exam-regen" ${examState.busy ? 'disabled' : ''}>重新出卷</button>
        <button class="curr-xd-primary" id="curr-exam-submit" disabled>封卷交考官盲审 →</button>` : `
        <button class="curr-xd-link" id="curr-exam-regen2" ${examState.busy ? 'disabled' : ''}>${examState.busy ? '考官命题中…' : '重新出卷再考'}</button>`}
      </div>
    </footer>`;

  const steps = ['封存考卷', '切断伴学上下文', '逐条比对 Rubric', '生成红墨批注'];
  const scan = examState.grading ? `
    <div class="curr-xg" role="status" aria-live="polite">
      <div class="curr-xg-card">
        <small>BLIND REVIEW · ${esc(exam.id)}</small>
        <b>独立考官盲审阅卷中</b>
        <ol>${steps.map((s, i) => `<li data-st="${i < (examState.gstep || 0) ? 'done' : i === (examState.gstep || 0) ? 'run' : 'wait'}"><i></i>${s}</li>`).join('')}</ol>
        <span class="curr-xg-bar"><i></i></span>
        <p>考官仅读取考卷、单元目标与材料池，不读取任何伴学对话。</p>
      </div>
    </div>` : '';

  room.innerHTML = `${telemetry(true)}
    <div class="curr-xd">
      ${brief}
      <div class="curr-xd-sheet">
        <div class="curr-xd-scroll" id="curr-xd-scroll">
          ${report}
          <div class="curr-xd-qs">${shown.map(q => qCard(q, qs.indexOf(q))).join('')}</div>
        </div>
        ${flow}
      </div>
    </div>
    ${scan}`;

  if (!res && !examState.grading) examTimerStart(); else examTimerStop();

  const updCount = () => {
    const done = doneCount();
    const sub = $('#curr-exam-submit', room);
    if (sub) { sub.disabled = examState.busy || done < qs.length; sub.title = done < qs.length ? `还有 ${qs.length - done} 题未作答` : ''; }
    const c = $('#curr-exam-count', room);
    if (c) c.innerHTML = `已作答 <b>${done}</b> / ${qs.length} 题`;
  };
  $$('.curr-exam-textarea', room).forEach(ta => ta.addEventListener('input', () => {
    const q = ta.dataset.qid;
    examState.answers[q] = ta.value;
    examSaveDraft(p, n);
    const w = examWordCount(ta.value);
    const cnt = $(`.curr-xq-count[data-qid="${CSS.escape(q)}"]`, room);
    if (cnt) cnt.innerHTML = `已写 <b>${w}</b> 字${w ? ' · 草稿已暂存' : ''}`;
    const lamp = $(`.curr-xt-q[data-qi="${ta.dataset.qi}"]`, room);
    if (lamp) lamp.dataset.done = w >= 10 ? '1' : '0';
    updCount();
  }));
  $$('.curr-exam-textarea', room).forEach(ta => ta.addEventListener('focus', () => {
    const qi = Number(ta.dataset.qi);
    if (view === 'all' && qi !== examState.cur) {
      examState.cur = qi;
      $$('.curr-xt-q', room).forEach(b => { b.dataset.cur = Number(b.dataset.qi) === qi ? '1' : '0'; });
      $$('.curr-xr', room).forEach(b => { b.dataset.cur = Number(b.dataset.qi) === qi ? '1' : '0'; });
    }
  }));
  updCount();

  const goQ = (i) => {
    if (i < 0 || i >= qs.length) return;
    examState.cur = i;
    if (view === 'focus') { renderExam(); $('.curr-exam-textarea', room)?.focus({ preventScroll: true }); return; }
    $$('.curr-xt-q', room).forEach(b => { b.dataset.cur = Number(b.dataset.qi) === i ? '1' : '0'; });
    $$('.curr-xr', room).forEach(b => { b.dataset.cur = Number(b.dataset.qi) === i ? '1' : '0'; });
    $(`#curr-xq-${i}`, room)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  $$('.curr-xt-q', room).forEach(b => b.addEventListener('click', () => goQ(Number(b.dataset.qi))));
  $('#curr-xf-prev', room)?.addEventListener('click', () => goQ(cur - 1));
  $('#curr-xf-next', room)?.addEventListener('click', () => goQ(cur + 1));
  $$('.curr-xt-view button', room).forEach(b => b.addEventListener('click', () => {
    if (examState.view === b.dataset.view) return;
    examState.view = b.dataset.view;
    renderExam();
    if (examState.view === 'all') $(`#curr-xq-${examState.cur}`, room)?.scrollIntoView({ block: 'start' });
  }));
  $('#curr-xt-clock', room)?.addEventListener('click', () => {
    if (examState.paused) { examState.paused = false; examState.t0 = Date.now(); }
    else { examState.acc = examElapsed(); examState.paused = true; }
    const btn = $('#curr-xt-clock', room);
    btn.dataset.paused = examState.paused ? '1' : '0';
    btn.innerHTML = `${examState.paused ? XM_ICON.pause : XM_ICON.clock}<b></b>`;
    examTick();
  });
  $('#curr-xt-eye', room)?.addEventListener('click', (e) => {
    examState.hideClock = !examState.hideClock;
    e.currentTarget.setAttribute('aria-pressed', examState.hideClock ? 'true' : 'false');
    examTick();
  });
  $$('.curr-xr-ck', room).forEach(b => b.addEventListener('click', () => {
    const k = b.dataset.ck;
    examState.checks[k] = !examState.checks[k];
    if (!examState.checks[k]) delete examState.checks[k];
    examSaveDraft(p, n);
    const on = !!examState.checks[k];
    b.setAttribute('aria-checked', on ? 'true' : 'false');
    b.closest('li').dataset.checked = on ? '1' : '0';
    const self = $('.curr-xb-self', room);
    if (self && qs[cur]) self.textContent = `自查进度 ${checkedN(qs[cur])} / ${(qs[cur].rubric || []).length}`;
  }));
  room.addEventListener('click', examRoomRefClick);
  $$('.curr-xcal-btn', room).forEach(b => b.addEventListener('click', () => openProfile('profile', 'exam')));

  const regen = () => {
    if (!res && doneCount() && !confirm('重新出卷会作废当前考卷与已写草稿，确定吗？')) return;
    examGenerate(p, n);
  };
  $('#curr-exam-regen', room)?.addEventListener('click', regen);
  $('#curr-exam-regen2', room)?.addEventListener('click', regen);
  $('#curr-exam-submit', room)?.addEventListener('click', () => examSubmit(p, n));
  $('#curr-exam-close', room)?.addEventListener('click', closeExam);
  const backTo = (no) => {
    examTimerStop();
    S.examOpen = false;
    $('#curr-examroom')?.remove();
    if (no) { S.lessonIdx = no; S.lessonPage = 0; }
    renderV04();
  };
  $$('.curr-ink-back', room).forEach(b => b.addEventListener('click', () => backTo(b.dataset.no)));
  $$('.curr-ink-tutor', room).forEach(b => b.addEventListener('click', () => {
    const qi = Number(b.dataset.qi);
    const q = qs[qi];
    const gr = q ? gradeOf(q) : null;
    backTo(b.dataset.no);
    setTutorCollapsed(false);
    if (!q || !gr) return;
    const errLabel = XM_ERR[gr.errorType]?.[0] || gr.errorType || '理解偏差';
    const weakList = (gr.weakPoints || []).join('、');
    const parts = [
      `我在单元《${n.title}》结课考第 ${qi + 1} 题得了 ${gr.score}/${gr.max} 分（错因类型：${errLabel}）。`,
      `原题摘要：${String(q.prompt || '').replace(/\s+/g, ' ').slice(0, 160)}`,
      weakList ? `考官标出的薄弱点：${weakList}` : '',
      gr.nudge ? `考官反例点拨：${gr.nudge}` : '',
      gr.prescription ? `补课处方：${gr.prescription}` : '',
      '请先直接戳破我这道题最关键的误区，并主动在左侧展开一张互动白板，把「我容易犯的错路 vs 正确机制/推导链」对照画出来。',
    ].filter(Boolean);
    setTimeout(() => askTutor('breakdown', parts.join('\n')), 60);
  }));
  $('#curr-exam-weak', room)?.addEventListener('click', (e) => backTo(e.currentTarget.dataset.no));
  $('#curr-exam-next', room)?.addEventListener('click', () => {
    examTimerStop();
    S.examOpen = false; S.nodeId = nextNode.id; S.lessonIdx = null; S.lessonPage = 0;
    renderAll();
  });
  $('#curr-exam-map', room)?.addEventListener('click', () => { examTimerStop(); S.examOpen = false; S.step = 3; renderAll(); });
}

function examRoomRefClick(e) {
  const b = e.target.closest('.curr-mref[data-mid]');
  if (!b || !e.currentTarget.contains(b)) return;
  e.preventDefault();
  openEvidence(b.dataset.mid);
}

async function examGenerate(p, n, extra) {
  examState.busy = true;
  if (S.examOpen) renderExam();
  try {
    toast('考官命题中…');
    const r = await api('POST', `/api/projects/${p.id}/nodes/${n.id}/exam/generate`, extra || {});
    const oldId = examState.examId;
    S.project.exams = S.project.exams || {};
    S.project.exams[n.id] = r.exam;
    if (r.project) S.project = r.project;
    if (oldId) examClearDraft(p, n, oldId);
    examState = examFresh(S.project, n, r.exam, true);
  } catch (e) { toast(`命题失败：${e.message}`, 'error'); examState.busy = false; }
  if (S.examOpen) renderExam();
}

async function examSubmit(p, n) {
  examState.busy = true; examState.grading = true; examState.gstep = 0;
  examTimerStop();
  examState.acc = examElapsed(); examState.paused = true;
  renderExam();
  const stepper = setInterval(() => {
    if (examState.gstep >= 3) return;
    examState.gstep++;
    $$('.curr-xg li').forEach((li, i) => { li.dataset.st = i < examState.gstep ? 'done' : i === examState.gstep ? 'run' : 'wait'; });
  }, 1100);
  try {
    const r = await api('POST', `/api/projects/${p.id}/nodes/${n.id}/exam/submit`, { answers: examState.answers });
    S.project = r.project;
    examClearDraft(p, n, examState.examId);
    examState.result = r.result;
    examState.cur = 0;
    toast(r.result?.passed ? 'MASTERED · 通关点亮！' : '未达通过线，查看红墨批注', r.result?.passed ? 'ok' : 'info');
  } catch (e) { toast(`提交失败：${e.message}`, 'error'); examState.paused = false; examState.t0 = Date.now(); }
  clearInterval(stepper);
  examState.busy = false; examState.grading = false;
  refreshHealth();
  if (S.examOpen) renderExam();
}

// ── renderAll + 主骨架 ────────────────────────────────────────────────────────
function renderAll() {
  if (S.step !== 4) {
    S.examOpen = false;
    if (S.theater) { S.theater = false; S.tutorCollapsed = S.tutorPrevCollapsed; }
    $('#curr-examroom')?.remove(); examTimerStop();
    voiceStop(); NOTES.open = false;
  }
  if (S.step !== 2 && !((S.step === 3 || S.step === 4) && S.pv?.from === S.step)) { S.pv = null; $('#curr-pv-modal')?.remove(); }
  if (S.step === 2 && S.pv?.from >= 3) { S.pv = null; $('#curr-pv-modal')?.remove(); }
  if (S.step !== 3) { BOARD.pvProj = null; BOARD.hov = null; }
  // 离开 03 步：通关态预览自动复位为真实状态
  if (S.step !== 3) { S.mapPreview = false; S.mapPreviewPid = null; S.mapRendered = null; }
  hideSelTool(); hideTip();
  syncShellFlags();
  renderTopbar();
  renderPipeline();
  // 切换视图可见性
  const views = { 0: '#curr-v00', 1: '#curr-v01', 2: '#curr-v02', 3: '#curr-v03', 4: '#curr-v04' };
  for (const [k, sel] of Object.entries(views)) {
    const v = $(sel);
    if (v) v.hidden = Number(k) !== S.step;
  }
  if (S.step === 0) renderV00();
  else if (S.step === 1) renderV01();
  else if (S.step === 2) { renderV02(); if (S.project?.scout && ['running','normalizing'].includes(S.project.scout.status)) startSwarmPolling(); }
  else if (S.step === 3) renderV03();
  else if (S.step === 4) renderV04();
  emitPosition();
  emitUiState();
}

function buildShell() {
  // Topbar, pipeline, and #curr-v01..04 are rendered by LiveCurriculum.tsx (with React shell chrome)
  $('#curr-modelsel')?.addEventListener('change', e => switchModel(e.target.value));

  onWin('resize', () => {
    if (S.step === 4) fitSlideFrame();
    if (S.step === 3) drawMapLines(S.project);
  });
  bindGlobalKeys();
  observeSlideWrap();
  onDoc('mousedown', (e) => {
    if (selToolEl && !e.target.closest('.curr-seltool')) hideSelTool();
  });
  $('#curr-mainview')?.addEventListener('scroll', hideSelTool, true);
}

function resumeGenPolls(p) {
  for (const n of p.nodes || []) {
    for (const l of n.lessons || []) {
      if (['queued', 'running'].includes(l.gen?.status)) startGenPoll(p.id, n.id, l.no);
    }
  }
}

let posTimer = null;
function emitPosition() {
  if (!opts.onPosition || !S.project || destroyed) return;
  const face = S.step >= 1 && S.step <= 4 ? `step0${S.step}` : 'step01';
  const parts = [];
  if (S.nodeId) parts.push(`node=${S.nodeId}`);
  if (S.lessonIdx) parts.push(`lesson=${S.lessonIdx}`);
  if (S.step === 4) parts.push(`page=${S.lessonPage}`);
  const anchor = parts.length ? parts.join('&') : undefined;
  clearTimeout(posTimer);
  posTimer = setTimeout(() => {
    if (destroyed) return;
    try { opts.onPosition(anchor ? { face, anchor } : { face }); } catch {}
  }, 250);
}

function applyInitialResume(p) {
  const r = opts.resume;
  const maxReach = PIPE_STEPS.reduce((m, _s, i) => stepReach(p, i + 1) ? i + 1 : m, 1);
  let targetStep = Math.max(1, Math.min(4, p.step || 1));
  const rawFace = r?.face || r?.surface;
  if (rawFace) {
    const sm = String(rawFace).match(/^step0?([1-4])$/);
    if (sm) {
      const candidate = Number(sm[1]);
      if (candidate <= maxReach || stepReach(p, candidate)) targetStep = candidate;
    }
  }
  S.step = targetStep;
  if (r?.anchor && p.nodes?.length) {
    const qs = new URLSearchParams(String(r.anchor));
    const nid = qs.get('node');
    const lno = qs.get('lesson');
    const pg = Number(qs.get('page'));
    const foundNode = nid ? p.nodes.find(n => n.id === nid && n.status !== 'locked') : null;
    if (foundNode) {
      S.nodeId = foundNode.id;
      if (lno && (foundNode.lessons || []).some(l => l.no === lno)) {
        S.lessonIdx = lno;
        const lesson = foundNode.lessons.find(l => l.no === lno);
        const maxPg = Math.max(0, (lesson?.classroom?.scenes?.length || 1) - 1);
        if (Number.isFinite(pg) && pg >= 0) S.lessonPage = Math.min(pg, maxPg);
      }
    }
  }
  if (S.step === 4 && !S.nodeId && p.nodes?.length) {
    S.nodeId = (p.nodes.find(n => n.status !== 'locked') || p.nodes[0]).id;
  }
}

function emitUiState() {
  if (destroyed || !opts.onUiState) return;
  const p = S.project;
  const maxReach = p ? PIPE_STEPS.reduce((m, _s, i) => stepReach(p, i + 1) ? i + 1 : m, 1) : 1;
  opts.onUiState({
    step: S.step || 1,
    reach: {
      1: true,
      2: !!p && (!!stepReach(p, 2) || 2 <= maxReach),
      3: !!p && (!!stepReach(p, 3) || 3 <= maxReach),
      4: !!p && (!!stepReach(p, 4) || 4 <= maxReach),
    },
    subject: p?.subject || opts.dossierTitle || '',
    health: S.health,
    examOpen: !!S.examOpen,
    theater: !!S.theater,
  });
}

async function distillProfileNow() {
  const p = S.project;
  if (!p || LPM.busy) return;
  LPM.busy = true;
  renderProfileModal();
  try {
    const r = await api('POST', `/api/projects/${p.id}/profile/distill`, { force: true });
    if (r.project && S.project?.id === r.project.id) S.project = r.project;
    syncProfileBadges();
    toast('Hermes 侧写蒸馏已完成', 'ok');
    refreshHealth();
  } catch (e) {
    toast(`侧写蒸馏失败：${e.message}`, 'error');
  } finally {
    LPM.busy = false;
    renderProfileModal();
  }
}

async function buildAnatomy(concept, contextText, turnAt, force, turnIdx) {
  const p = S.project;
  const n = curNode();
  if (!p || !n || !concept) return;
  let lastProgress: AnatomyProgressInfo = {
    stage: 'metaphor',
    label: '构思物理隐喻与等距零件…',
    pct: 10,
    chars: 0,
  };
  opts.onOpenAnatomy?.({
    artifact: null,
    loading: true,
    concept,
    contextText,
    turnAt,
    progress: lastProgress,
  });
  try {
    const payload = {
      concept,
      contextText: contextText || undefined,
      turnAt: turnAt || undefined,
      force: !!force,
    };
    const r =
      typeof opts.adapter?.anatomyStream === 'function'
        ? await opts.adapter.anatomyStream(n.id, payload, {
            onProgress: (info) => {
              if (destroyed) return;
              lastProgress = info;
              opts.onOpenAnatomy?.({
                artifact: null,
                loading: true,
                concept,
                contextText,
                turnAt,
                progress: info,
              });
            },
          })
        : await api('POST', `/api/projects/${p.id}/nodes/${n.id}/anatomy`, payload);
    if (destroyed) return;
    if (r.project && S.project?.id === r.project.id) S.project = r.project;
    const artifact = r.artifact || null;
    if (artifact && Number.isInteger(turnIdx) && S.tutorHistory[turnIdx]) {
      S.tutorHistory[turnIdx].anatomy = artifact;
      if (S.nodeId === n.id) renderTutorBody();
    }
    const mt = $('#curr-tutor-mounts');
    if (mt && S.project && S.nodeId === n.id) {
      mt.innerHTML = tutorMountsHtml(S.project, curNode() || n);
    }
    opts.onOpenAnatomy?.(
      artifact
        ? { artifact, loading: false, concept: artifact.concept, contextText, turnAt, progress: null }
        : null,
    );
    refreshHealth();
  } catch (e) {
    opts.onOpenAnatomy?.(null);
    toast(`原理剖面机生成失败：${e.message}`, 'error');
  }
}

async function buildGame(focusConcept, force) {
  const p = S.project;
  const n = curNode();
  if (!p || !n) return;
  const unitTitle = `${n.id} · ${n.title}`;
  opts.onOpenGame?.({
    artifact: null,
    loading: true,
    unitTitle,
    focusConcept: focusConcept || undefined,
    progress: {
      stage: 'design',
      label: '正在将单元核心规则转译为实战游戏机制…',
      pct: 10,
      chars: 0,
    },
  });
  try {
    const payload = {
      focusConcept: focusConcept || undefined,
      force: !!force,
    };
    const r =
      typeof opts.adapter?.gameStream === 'function'
        ? await opts.adapter.gameStream(n.id, payload, {
            onProgress: (info) => {
              if (destroyed) return;
              opts.onOpenGame?.({
                artifact: null,
                loading: true,
                unitTitle,
                focusConcept: focusConcept || undefined,
                progress: info,
              });
            },
          })
        : await api('POST', `/api/projects/${p.id}/nodes/${n.id}/game`, payload);
    if (destroyed) return;
    if (r.project && S.project?.id === r.project.id) S.project = r.project;
    const artifact = r.artifact || null;
    if (S.step === 4 && S.nodeId === n.id) {
      renderLessonsPanel();
      const mt = $('#curr-tutor-mounts');
      if (mt && S.project) mt.innerHTML = tutorMountsHtml(S.project, curNode() || n);
    }
    opts.onOpenGame?.(
      artifact
        ? { artifact, loading: false, unitTitle, focusConcept: artifact.focusConcept, progress: null }
        : null,
    );
    refreshHealth();
  } catch (e) {
    opts.onOpenGame?.(null);
    toast(`实战关卡编译失败：${e.message}`, 'error');
  }
}

function goStep(step) {
  if (destroyed) return;
  const p = S.project;
  if (!p) return;
  const maxReach = PIPE_STEPS.reduce((m, _s, i) => stepReach(p, i + 1) ? i + 1 : m, 1);
  if (!stepReach(p, step) && step > maxReach) {
    toast('此阶段尚未解锁');
    return;
  }
  if (step !== 4) { opts.onOpenWhiteboard?.(null); opts.onOpenAnatomy?.(null); opts.onOpenGame?.(null); }
  S.step = step;
  if (step === 4 && !S.nodeId && p.nodes?.length) S.nodeId = (p.nodes.find(n => n.status !== 'locked') || p.nodes[0]).id;
  renderAll();
}

async function init() {
  buildShell();
  await refreshHealth();
  emitUiState();
  if (destroyed) return;
  S.healthTimer = setInterval(() => { if (!destroyed) void refreshHealth().then(emitUiState); }, 30_000);
  try {
    const r = await api('GET', `/api/projects/${opts.dossierId}`);
    if (destroyed) return;
    const p = r?.project || r;
    if (p && !p.subject && opts.dossierTitle) p.subject = opts.dossierTitle;
    S.project = p;
    resetProjectUi();
    applyInitialResume(p);
    renderAll();
    emitUiState();
    if (p?.scout && ['running', 'normalizing'].includes(p.scout.status)) startSwarmPolling();
    resumeGenPolls(p);
    opts.onLoaded?.();
  } catch (err) {
    if (destroyed) return;
    toast(`课程载入失败：${err?.message || '请稍后重试'}`, 'error');
    opts.onError?.(err?.message || '课程载入失败');
  }
}

void init();

{
  const dwellTimer = setInterval(dwellTick, 5000);
  const onGameMsg = (ev) => {
    const d = ev?.data;
    if (!d || typeof d !== 'object' || d.type !== 'reinlab:game-result') return;
    signal({
      kind: 'game_result',
      status: d.status === 'win' ? 'win' : 'lose',
      score: d.score,
      maxScore: d.maxScore,
      detail: String(d.ruleViolated || d.mistakeSummary || '').slice(0, 160),
    });
  };
  window.addEventListener('message', onGameMsg);
  cleanups.push(() => {
    clearInterval(dwellTimer);
    window.removeEventListener('message', onGameMsg);
    flushDwell();
    clearTimeout(SIG.timer);
    const events = SIG.queue.splice(0);
    if (events.length && S.project) {
      opts.adapter.rawApi('POST', `/api/projects/${S.project.id}/signals`, { events }).catch(() => {});
    }
  });
}

return {
  goStep,
  switchModel: (id: string) => { void switchModel(id).then(emitUiState); },
  askFromWhiteboard: (prompt: string, boardContext?: string) => {
    if (destroyed) return;
    if (S.theater) setTheater(false);
    setTutorCollapsed(false);
    void sendTutor(prompt, undefined, boardContext);
  },
  buildAnatomy: (concept: string, contextText?: string, turnAt?: string, force?: boolean) => {
    if (destroyed) return;
    void buildAnatomy(concept, contextText, turnAt, force);
  },
  buildGame: (focusConcept?: string, force?: boolean) => {
    if (destroyed) return;
    void buildGame(focusConcept, force);
  },
  destroy() {
  destroyed = true;
  clearTimeout(posTimer);
  if (S.healthTimer) clearInterval(S.healthTimer);
  stopSwarmPolling();
  for (const k of Object.keys(S.genPollTimers || {})) {
    clearInterval(S.genPollTimers[k]);
    delete S.genPollTimers[k];
  }
  try { examTimerStop(); } catch {}
  try { voiceStop(); } catch {}
  try { tutorSpeakStop(); } catch {}
  try { window.speechSynthesis?.cancel(); } catch {}
  for (const fn of cleanups) { try { fn(); } catch {} }
  cleanups.length = 0;
  try { opts.adapter.dispose(); } catch {}
  // Remove any floating overlays mounted under rootEl
  rootEl.querySelectorAll('#curr-examroom, #curr-pv-modal, #curr-lp-modal, .curr-toast-wrap, .curr-seltool, .curr-tip').forEach(n => n.remove());
  },
};

}
