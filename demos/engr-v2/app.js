// ENGR v2 · 莱茵生命工程开发台主壳（Topbar + 5-Face Nav + Full-Width Stage + Collapsible ⌘K / Co-Pilot Drawer）
import { renderOverall, bindOverall } from './views/overall.js';
import { renderRequirements, bindRequirements } from './views/requirements.js';
import { renderDesign, bindDesign } from './views/design.js';
import { renderDev, bindDev } from './views/dev.js';
import { renderVerify, bindVerify } from './views/verify.js';

const FACES = [
  { id: '01', label: '概览', en: 'OVERALL · ARCHIFY / WIKI' },
  { id: '02', label: '需求', en: 'REQ · CANONICAL PRD' },
  { id: '03', label: '设计', en: 'DESIGN · KNOWLEDGE GRAPH' },
  { id: '04', label: '开发', en: 'DEV · WORKTREE KANBAN' },
  { id: '05', label: '验收', en: 'VERIFY · REPLAY + PGLITE' },
];

const COLD_START_MODES = [
  {
    id: 'brownfield',
    no: 'MODE 01',
    title: '存量接管 · Brownfield',
    desc: '已有代码仓库，自动扫描 Archify 拓扑与 OpenWiki 文档，反推当前系统规格与基线约束。',
    badge: '已有代码',
  },
  {
    id: 'greenfield',
    no: 'MODE 02',
    title: '白板新建 · Greenfield',
    desc: '从零散微信群聊、口述想法或混沌需求起步，生成工整规范 PRD、知识图谱与任务拆解。',
    badge: '从零建档',
  },
  {
    id: 'hybrid',
    no: 'MODE 03',
    title: '半路对齐 · Hybrid',
    desc: '同时挂载存量代码与既有散落 PRD，自动比对实现偏差、补齐溯源暗线与红线约束。',
    badge: '双向对齐',
  },
];

const SLASH_COMMANDS = [
  { cmd: '/overall', label: '切到 01 概览（Archify / OpenWiki）' },
  { cmd: '/req', label: '切到 02 需求（规范 PRD 与溯源暗线）' },
  { cmd: '/design', label: '切到 03 设计（知识图谱与设计副驾）' },
  { cmd: '/dev', label: '切到 04 开发（五列看板与 1 拆 N 血缘）' },
  { cmd: '/verify', label: '切到 05 验收（录像回放与 PGlite Diff）' },
  { cmd: '/wiki-update', label: '增量刷新 OpenWiki（openwiki --update）' },
  { cmd: '/evolve', label: '模拟一次真实需求演化（放开 FREE100 0元单）' },
  { cmd: '/grill-me', label: '进入 03 设计并对当前节点发起边界拷问' },
  { cmd: '/reset-pg', label: '重置当前工程隔离 PGlite 数据库' },
  { cmd: '/sandbox', label: '一键新建双 Repo 体验工程' },
];

const state = {
  health: null,
  projects: [],
  project: null,
  face: '00', // '00' 建档台 | '01'..'05'

  // Face 01
  overallMode: 'archify',
  overallTab: 'archify',
  activeRepoId: '',
  activeFlowId: '',
  selectedArchNodeId: '',
  inspectedFile: null,
  videoOpen: false,
  activeWikiSlug: '',
  activeWikiId: '',
  ovWikiPageId: '',

  // Face 02
  activePrdSectionId: '',
  activePrdBlockId: '',
  highlightPrdBlockId: '',
  activeTraceSectionId: null,
  reqLeftTab: 'prd', // 'prd' | 'intake'
  showIngestModal: false,

  // Face 03
  selectedGraphNodeId: '',
  activeDesignTicketId: '',
  selectedDesignTicketId: '',

  // Face 04
  devEngine: 'dsh',
  selectedTaskId: '',
  activeDevCardId: '',
  devDrawerCardId: null,
  pinnedLineageId: '',
  taskDiff: null,

  // Face 05
  activeScenarioId: '',
  verifyScenarioId: '',
  activeFrameIdx: 0,
  verifyPlaying: false,
  verifyTakeover: false,
  pgSnapshot: null,
  liveFrameDiff: null,
  liveMutations: [],
  onLiveMutated: null,

  // Overlay Co-Pilot Drawer (CLOSED by default)
  drawerOpen: false,
  assistantMessages: [],
  slashInput: '',
  slashIdx: 0,

  // Face 00 Drafting Table
  initDraft: {
    mode: 'brownfield',
    name: '',
    reposText: '',
    chaosInput: '',
    existingPrd: '',
  },

  busy: false,
  toast: null,
};

function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ============================================================================
// Toast, Busy Indicator, and Rhine Shutter Sweep
// ============================================================================
let toastTimer = null;
function showToast(msg, isErr = false) {
  state.toast = { msg: String(msg || ''), isErr: Boolean(isErr) };
  renderToast();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    state.toast = null;
    renderToast();
  }, 4200);
}

function renderToast() {
  let el = document.getElementById('en-toast');
  if (!state.toast) {
    el?.remove();
    return;
  }
  if (!el) {
    el = document.createElement('div');
    el.id = 'en-toast';
    document.body.appendChild(el);
  }
  el.className = `en-toast${state.toast.isErr ? ' err' : ''}`;
  el.textContent = state.toast.msg;
}

let busyCount = 0;
function setBusy(on) {
  busyCount = Math.max(0, busyCount + (on ? 1 : -1));
  state.busy = busyCount > 0;
  let el = document.getElementById('en-busy');
  if (state.busy && !el) {
    el = document.createElement('div');
    el.id = 'en-busy';
    el.className = 'en-busy';
    document.body.appendChild(el);
  } else if (!state.busy && el) {
    el.remove();
  }
}

let shutterTimer = null;
function triggerShutter(faceId) {
  const f = FACES.find((x) => x.id === faceId);
  if (!f) return;
  document.getElementById('en-shutter')?.remove();
  const el = document.createElement('div');
  el.id = 'en-shutter';
  el.className = 'en-shutter';
  el.innerHTML = `
    <div class="en-shutter-inner">
      <div class="en-shutter-code"><span>${esc(f.id)}</span> ${esc(f.label)}</div>
      <div class="en-shutter-sub">&gt; ${esc(f.en)} · ${esc(state.project?.name || 'ENGR V2')}</div>
    </div>
  `;
  document.body.appendChild(el);
  clearTimeout(shutterTimer);
  shutterTimer = setTimeout(() => el.remove(), 360);
}

// ============================================================================
// API Client & Project Hydration
// ============================================================================
async function api(url, opts = {}) {
  setBusy(true);
  try {
    const fetchOpts = {
      ...opts,
      headers: {
        ...(opts.body != null ? { 'Content-Type': 'application/json' } : {}),
        ...(opts.headers || {}),
      },
    };
    const res = await fetch(url, fetchOpts);
    const data = await res.json().catch(() => ({}));
    if (data && data.budget && state.health) {
      state.health.budget = data.budget;
    }
    if (!res.ok) {
      const msg = data?.message || data?.error || `HTTP ${res.status}`;
      throw new Error(msg);
    }
    return data;
  } catch (err) {
    showToast(err?.message || '请求失败', true);
    throw err;
  } finally {
    setBusy(false);
  }
}

function hydrateProjectDefaults(proj) {
  if (!proj) return;
  const repos = Array.isArray(proj.repos) ? proj.repos : [];
  if (!repos.some((r) => r.id === state.activeRepoId)) {
    state.activeRepoId = repos[0]?.id || '';
  }
  const graphNodes = Array.isArray(proj.graph?.nodes) ? proj.graph.nodes : [];
  if (!graphNodes.some((n) => n.id === state.selectedGraphNodeId)) {
    state.selectedGraphNodeId = graphNodes[0]?.id || '';
  }
  const scenarios = Array.isArray(proj.verify?.scenarios) ? proj.verify.scenarios : [];
  if (!scenarios.some((s) => s.id === state.activeScenarioId)) {
    state.activeScenarioId = scenarios[0]?.id || '';
  }
  const wikiPages = Array.isArray(proj.wiki?.pages) ? proj.wiki.pages : [];
  if (!wikiPages.some((p) => (p.slug || p.id) === state.activeWikiSlug)) {
    state.activeWikiSlug = wikiPages[0]?.slug || wikiPages[0]?.id || '';
  }
  const prdSections = Array.isArray(proj.prd?.sections) ? proj.prd.sections : [];
  if (!prdSections.some((s) => s.id === state.activePrdBlockId)) {
    state.activePrdBlockId = prdSections[0]?.id || '';
  }
  const designTickets = Array.isArray(proj.designTickets) ? proj.designTickets : [];
  if (!designTickets.some((t) => t.id === state.activeDesignTicketId)) {
    state.activeDesignTicketId = designTickets[0]?.id || '';
  }
}

async function refreshProject(projectId = state.project?.id) {
  if (!projectId) {
    const listRes = await api('/api/projects');
    state.projects = listRes.projects || listRes || [];
    render();
    return null;
  }
  const [projRes, listRes] = await Promise.all([
    api(`/api/projects/${encodeURIComponent(projectId)}`),
    fetch('/api/projects').then((r) => r.json()).catch(() => null),
  ]);
  const proj = projRes?.project || projRes;
  if (proj && proj.id) {
    state.project = proj;
    hydrateProjectDefaults(proj);
  }
  if (listRes) {
    state.projects = listRes.projects || listRes || state.projects;
  }
  render();
  return state.project;
}

async function syncVerifyState(projectId) {
  if (!projectId) return;
  try {
    const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/verify/state`).then((r) => r.json());
    if (res && !res.error) {
      state.pgSnapshot = res.snapshot || res.pgSnapshot || res.tables || state.pgSnapshot;
      if (state.face === '05') render();
    }
  } catch {
    // non-fatal during initial boot
  }
}

function switchFace(nextFace, opts = {}) {
  const valid = nextFace === '00' || FACES.some((f) => f.id === nextFace);
  if (!valid) return;
  if (nextFace !== '00' && !state.project) {
    showToast('请先在建档台创建或选择一个工程', true);
    state.face = '00';
    render();
    return;
  }
  const changed = state.face !== nextFace;
  state.face = nextFace;
  state.onLiveMutated = null;
  if (changed && nextFace !== '00' && !opts.silent) {
    triggerShutter(nextFace);
  }
  render();
  if (nextFace === '05' && state.project?.id) {
    syncVerifyState(state.project.id);
  }
}

let prdHighlightTimer = null;
function jumpToPrdBlock(blockId, { openTrace = true } = {}) {
  const sections = Array.isArray(state.project?.prd?.sections) ? state.project.prd.sections : [];
  const resolvedId =
    sections.find((s) => s.id === blockId || s.code === blockId)?.id ||
    blockId ||
    sections[0]?.id ||
    '';
  if (!resolvedId) {
    switchFace('02');
    return;
  }
  state.activePrdBlockId = resolvedId;
  state.activePrdSectionId = resolvedId;
  state.highlightPrdBlockId = resolvedId;
  state.activeTraceSectionId = openTrace ? resolvedId : null;
  state.reqLeftTab = 'prd';

  switchFace('02');

  requestAnimationFrame(() => {
    const el = document.querySelector(`.en-prd-section[data-section-id="${CSS.escape(resolvedId)}"]`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  });

  clearTimeout(prdHighlightTimer);
  prdHighlightTimer = setTimeout(() => {
    if (state.highlightPrdBlockId === resolvedId) {
      state.highlightPrdBlockId = '';
      document.querySelectorAll('.en-prd-section.is-jumped').forEach((node) => {
        node.classList.remove('is-jumped');
      });
    }
  }, 2400);
}

function jumpToWiki(wikiId) {
  const pages = Array.isArray(state.project?.wiki?.pages) ? state.project.wiki.pages : [];
  const matched = pages.find(
    (p) => p.id === wikiId || p.slug === wikiId || p.file === wikiId || p.title === wikiId
  );
  const resolvedId = matched?.id || matched?.slug || wikiId || pages[0]?.id || pages[0]?.slug || '';
  state.overallMode = 'wiki';
  state.overallTab = 'wiki';
  if (resolvedId) {
    state.activeWikiId = resolvedId;
    state.activeWikiSlug = resolvedId;
    state.ovWikiPageId = resolvedId;
  }
  switchFace('01');
}

function jumpToDesignTicket(ticketId, nodeId) {
  const tickets = Array.isArray(state.project?.designTickets) ? state.project.designTickets : [];
  const matched = tickets.find((t) => t.id === ticketId) || null;
  const resolvedTid = matched?.id || ticketId || tickets[0]?.id || '';
  if (resolvedTid) {
    state.activeDesignTicketId = resolvedTid;
    state.selectedDesignTicketId = resolvedTid;
  }
  const resolvedNodeId = nodeId || matched?.linkedGraphNodeIds?.[0] || '';
  if (resolvedNodeId) {
    state.selectedGraphNodeId = resolvedNodeId;
  }
  switchFace('03');
}

function jumpToDevTask(taskId) {
  const cards = Array.isArray(state.project?.kanban?.cards) ? state.project.kanban.cards : [];
  const matched = cards.find((c) => c.id === taskId) || null;
  const resolvedId = matched?.id || taskId || '';
  if (resolvedId) {
    state.activeDevCardId = resolvedId;
    state.selectedTaskId = resolvedId;
    state.devDrawerCardId = resolvedId;
    state.devPinnedLineageId = resolvedId;
    state.devDrawerTab = null;
  }
  switchFace('04');
}

function jumpToVerifyScenario(scenarioId) {
  const scenarios = Array.isArray(state.project?.verify?.scenarios) ? state.project.verify.scenarios : [];
  const matched = scenarios.find((s) => s.id === scenarioId) || null;
  const resolvedId = matched?.id || scenarioId || scenarios[0]?.id || '';
  if (resolvedId) {
    state.activeScenarioId = resolvedId;
    state.verifyScenarioId = resolvedId;
    state.activeFrameIdx = 0;
  }
  switchFace('05');
}

// ============================================================================
// Topbar & 5-Face Navigation Renderers
// ============================================================================
function formatBudget(budget) {
  if (!budget) return { text: '¥0.00 / ¥10.0', cls: '' };
  const cap = Number(budget.capCny ?? budget.limitCny ?? budget.cap ?? 10);
  const spent = Number(budget.spentCny ?? budget.usedCny ?? budget.spent ?? 0);
  const unknown = budget.usageKnown === false || Number(budget.unknownCalls || 0) > 0;
  if (unknown) {
    return {
      text: `¥${spent.toFixed(2)}+未知 / ¥${cap.toFixed(0)}`,
      cls: 'is-unknown',
    };
  }
  const ratio = cap > 0 ? spent / cap : 0;
  return {
    text: `¥${spent.toFixed(2)} / ¥${cap.toFixed(0)}`,
    cls: ratio >= 0.8 ? 'is-warn' : '',
  };
}

function renderTopbar() {
  const h = state.health || {};
  const llmOk = Boolean(h.magpie?.ok || h.magpie?.available || h.llm?.ok || (h.models && h.models.length > 0));
  const dshOk = Boolean(h.dsh?.available || h.dsh?.ok);
  const pgOk = Boolean(h.pglite?.available);
  const pgTitle = pgOk ? `PGlite ${h.pglite?.version || 'ready'}` : 'PGlite 未就绪';
  const budgetInfo = formatBudget(h.budget);

  const projOptions = state.projects.length
    ? state.projects
        .map(
          (p) =>
            `<option value="${esc(p.id)}" ${state.project?.id === p.id ? 'selected' : ''}>${esc(p.name || p.id)}</option>`
        )
        .join('')
    : '<option value="">（尚未建档）</option>';

  const models = Array.isArray(h.models) ? h.models : [];
  const activeModel = h.activeModel || models[0]?.id || '';
  const modelOptions = models.length
    ? models
        .map((m) => {
          const id = typeof m === 'string' ? m : m.id;
          const label = typeof m === 'string' ? m : m.label || m.name || m.id;
          return `<option value="${esc(id)}" ${id === activeModel ? 'selected' : ''}>${esc(label)}</option>`;
        })
        .join('')
    : '<option value="">local-default</option>';

  return `
    <header class="en-topbar">
      <div class="en-topbar-left">
        <button type="button" class="en-brand" id="en-brand-home" title="返回 00 建档台">
          <span>ENGR</span>
          <span class="en-brand-ver">V2</span>
        </button>
        <select id="en-proj-select" class="en-top-select" aria-label="选择工程">
          ${state.project ? '' : '<option value="" selected>选择工程档案…</option>'}
          ${projOptions}
        </select>
        <button type="button" id="en-new-project" class="en-btn is-sm">+ 建档</button>
      </div>
      <div class="en-topbar-right">
        <select id="en-model-select" class="en-top-select en-top-model" aria-label="选择模型">
          ${modelOptions}
        </select>
        <div class="en-lamps" aria-label="本地引擎状态">
          <span class="en-lamp" title="${llmOk ? 'Magpie LLM 在线' : 'Magpie LLM 离线'}">
            <i class="en-dot ${llmOk ? 'is-on' : 'is-bad'}"></i>LLM
          </span>
          <span class="en-lamp" title="${dshOk ? 'DSH Headless 可用' : 'DSH 不可用（降级 Magpie）'}">
            <i class="en-dot ${dshOk ? 'is-on' : 'is-amber'}"></i>DSH
          </span>
          <span class="en-lamp" title="${esc(pgTitle)}">
            <i class="en-dot ${pgOk ? 'is-on' : 'is-bad'}"></i>PGlite
          </span>
        </div>
        <span class="en-budget-pill ${budgetInfo.cls}" title="当前会话真实模型费用上限（硬顶 ¥10）">
          ${esc(budgetInfo.text)}
        </span>
        <button type="button" id="en-copilot-toggle" class="en-copilot-btn ${state.drawerOpen ? 'is-open' : ''}">
          <span class="en-kbd">⌘K</span>
          <span>/ 助手</span>
        </button>
      </div>
    </header>
  `;
}

function getFaceBadge(faceId) {
  const p = state.project;
  if (!p) return null;
  if (faceId === '01') {
    const n = Array.isArray(p.repos) ? p.repos.length : 0;
    return { text: `${n} REPO`, alert: false };
  }
  if (faceId === '02') {
    const v = p.prd?.version || 1;
    return { text: `v${v}`, alert: Number(v) > 1 };
  }
  if (faceId === '03') {
    const rules = (p.graph?.nodes || []).filter((n) => n.kind === 'rule' || n.locked).length;
    return { text: `${rules} 铁律`, alert: false };
  }
  if (faceId === '04') {
    const cards = p.kanban?.cards || [];
    const amber = cards.filter((c) => c.column === 'to_review' || c.signal === 'amber').length;
    return amber > 0 ? { text: `${amber} 待审`, alert: true } : { text: `${cards.length} 卡`, alert: false };
  }
  if (faceId === '05') {
    const scs = p.verify?.scenarios || [];
    const evolved = scs.filter((s) => s.expectedOutcome === 'EXPECT_FAIL').length;
    return evolved > 0 ? { text: `${evolved} 演化`, alert: true } : { text: `${scs.length} 用例`, alert: false };
  }
  return null;
}

function renderFaceNav() {
  const hasProj = Boolean(state.project);
  const tabs = FACES.map((f) => {
    const selected = state.face === f.id;
    const badge = getFaceBadge(f.id);
    return `
      <button
        type="button"
        class="en-face-tab"
        data-face="${f.id}"
        role="tab"
        aria-selected="${selected ? 'true' : 'false'}"
        ${hasProj ? '' : 'disabled'}
      >
        <span class="en-face-no">${f.id}</span>
        <span>${f.label}</span>
        ${badge ? `<span class="en-face-stat ${badge.alert ? 'is-alert' : ''}">${esc(badge.text)}</span>` : ''}
      </button>
    `;
  }).join('');

  const modeLabel = state.project
    ? `${(state.project.initMode || 'sandbox').toUpperCase()} · ${state.project.repos?.length || 0} REPOS`
    : '00 建档台 · COLD-START';

  return `
    <nav class="en-facenav" role="tablist" aria-label="五面工程流水线">
      <div class="en-face-tabs">${tabs}</div>
      <div class="en-facenav-meta">
        <span>${esc(modeLabel)}</span>
      </div>
    </nav>
  `;
}

// ============================================================================
// Face 00: 建档台 (Cold-Start Drafting Table — Inline in app.js)
// ============================================================================
function renderHome() {
  const d = state.initDraft;
  const modeCards = COLD_START_MODES.map(
    (m) => `
      <button
        type="button"
        class="rh-specimen en-coldstart-card ${d.mode === m.id ? 'is-selected' : ''}"
        data-init-mode="${m.id}"
      >
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;">
          <span class="en-coldstart-no">${esc(m.no)}</span>
          <span class="en-pill ${d.mode === m.id ? 'is-accent' : ''}">${esc(m.badge)}</span>
        </div>
        <div class="en-coldstart-title">${esc(m.title)}</div>
        <div class="en-coldstart-desc">${esc(m.desc)}</div>
      </button>
    `
  ).join('');

  const dossiers = state.projects.length
    ? state.projects
        .map(
          (p) => `
        <div class="en-dossier-card">
          <div class="en-dossier-top">
            <div>
              <div class="en-dossier-name">${esc(p.name || p.id)}</div>
              <div class="rh-micro" style="margin-top:4px;">${esc(p.id)}</div>
            </div>
            <span class="en-pill is-dark">${esc((p.initMode || 'sandbox').toUpperCase())}</span>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:6px;">
            <span class="en-pill">${esc(p.repoCount ?? p.repos?.length ?? 0)} Repos</span>
            ${p.prdVersion ? `<span class="en-pill">PRD v${esc(p.prdVersion)}</span>` : ''}
          </div>
          <div class="en-dossier-actions">
            <button type="button" class="en-btn is-solid is-sm" data-open-project="${esc(p.id)}">打开档案 →</button>
            <button type="button" class="en-btn is-ghost is-sm" data-del-project="${esc(p.id)}">删除</button>
          </div>
        </div>
      `
        )
        .join('')
    : `<div class="en-card" style="padding:18px;border:1px dashed var(--rh-line);color:var(--rh-ink-3);background:var(--rh-white);">暂无已保存的工程档案。点击上方「⚡ 一键创建双 Repo 体验工程」或下方冷启动建档开始。</div>`;

  return `
    <div class="en-home">
      <div class="en-home-wrap">
        <section class="en-home-hero">
          <div class="en-home-hero-copy">
            <div class="en-home-hero-kicker">RHINE LAB · ENGINEERING WORKBENCH V2</div>
            <h1 class="en-home-hero-title">一屏一个主角 · 五面全链路工程台</h1>
            <p class="en-home-hero-sub">
              Archify 交互拓扑 · OpenWiki 源码知识库 · 条款级溯源暗线 · 双时态设计图谱 · 五列 1 拆 N 血缘看板 · 真实 PGlite 帧级验收。
            </p>
          </div>
          <div class="en-home-hero-cta">
            <button type="button" id="en-create-sandbox" class="en-sandbox-btn">
              <span>⚡</span>
              <span>一键创建双 Repo 体验工程</span>
            </button>
            <span class="en-sandbox-note">order-api + checkout-web · 真 Git Worktree · 真 PGlite NOTIFY</span>
          </div>
        </section>

        <section style="display:flex;flex-direction:column;gap:14px;">
          <div class="en-section-hd">
            <h2><span class="rh-micro" style="color:var(--rh-accent);">01</span> 三种冷启动建档模式</h2>
            <span class="rh-micro">SELECT COLD-START STRATEGY</span>
          </div>
          <div class="en-coldstart-grid">${modeCards}</div>
          <form id="en-init-form" class="en-init-panel">
            <div class="en-field">
              <label for="en-init-name">工程名称</label>
              <input id="en-init-name" class="en-input" placeholder="例如：结算中台 · Checkout Core" value="${esc(d.name)}">
            </div>
            <div class="en-field">
              <label for="en-init-repos">挂载本地 Repo 路径（每行一个，留空自动初始化）</label>
              <input id="en-init-repos" class="en-input rh-mono" placeholder="/path/to/order-api, /path/to/checkout-web" value="${esc(d.reposText)}">
            </div>
            ${
              d.mode !== 'brownfield'
                ? `
              <div class="en-field is-full">
                <label for="en-init-chaos">${d.mode === 'greenfield' ? '混沌原始输入（微信聊天 / 会议纪要 / 一句话想法）' : '已有散落 PRD / 待对齐规格摘录'}</label>
                <textarea id="en-init-chaos" class="en-textarea" placeholder="粘贴原始需求描述，系统将提炼规范 PRD 并保留不可变溯源证据…">${esc(d.mode === 'greenfield' ? d.chaosInput : d.existingPrd)}</textarea>
              </div>
            `
                : ''
            }
            <div class="en-field is-full" style="flex-direction:row;justify-content:space-between;align-items:center;">
              <span class="rh-micro">当前模式：${esc(d.mode.toUpperCase())} · 落盘于 .engr/ 工程档案</span>
              <button type="submit" class="en-btn is-solid">创建工程并进入 01 概览 →</button>
            </div>
          </form>
        </section>

        <section style="display:flex;flex-direction:column;gap:12px;">
          <div class="en-section-hd">
            <h2><span class="rh-micro" style="color:var(--rh-accent);">02</span> 已有工程档案 (${state.projects.length})</h2>
            <span class="rh-micro">LOCAL DOSSIERS</span>
          </div>
          <div class="en-dossier-grid">${dossiers}</div>
        </section>
      </div>
    </div>
  `;
}

function bindHome(stageEl) {
  stageEl.querySelector('#en-create-sandbox')?.addEventListener('click', async () => {
    try {
      const res = await api('/api/projects', {
        method: 'POST',
        body: JSON.stringify({ createSandbox: true }),
      });
      const proj = res.project || res;
      if (proj?.id) {
        state.project = proj;
        hydrateProjectDefaults(proj);
        await refreshProject(proj.id);
        showToast(`双 Repo 体验工程「${proj.name}」已就绪`);
        switchFace('01');
      }
    } catch {
      // toast already shown by api()
    }
  });

  stageEl.querySelectorAll('[data-init-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.initDraft.mode = btn.dataset.initMode;
      render();
    });
  });

  stageEl.querySelector('#en-init-name')?.addEventListener('input', (e) => {
    state.initDraft.name = e.target.value;
  });
  stageEl.querySelector('#en-init-repos')?.addEventListener('input', (e) => {
    state.initDraft.reposText = e.target.value;
  });
  stageEl.querySelector('#en-init-chaos')?.addEventListener('input', (e) => {
    if (state.initDraft.mode === 'greenfield') state.initDraft.chaosInput = e.target.value;
    else state.initDraft.existingPrd = e.target.value;
  });

  stageEl.querySelector('#en-init-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const d = state.initDraft;
    const name = d.name.trim() || `工程-${d.mode}-${Date.now().toString().slice(-4)}`;
    const repos = d.reposText
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((p) => ({ path: p }));
    try {
      const res = await api('/api/projects', {
        method: 'POST',
        body: JSON.stringify({
          name,
          initMode: d.mode,
          repos,
          chaosInput: d.chaosInput,
          existingPrd: d.existingPrd,
        }),
      });
      const proj = res.project || res;
      if (proj?.id) {
        state.project = proj;
        hydrateProjectDefaults(proj);
        await refreshProject(proj.id);
        showToast(`工程「${proj.name}」建档完成`);
        switchFace('01');
      }
    } catch {
      // handled
    }
  });

  stageEl.querySelectorAll('[data-open-project]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.openProject;
      await refreshProject(id);
      if (state.project) switchFace('01');
    });
  });

  stageEl.querySelectorAll('[data-del-project]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.delProject;
      try {
        await api(`/api/projects/${encodeURIComponent(id)}`, { method: 'DELETE' });
        if (state.project?.id === id) {
          state.project = null;
          state.face = '00';
        }
        await refreshProject(null);
        showToast('已删除工程档案');
      } catch {
        // handled
      }
    });
  });
}

// ============================================================================
// Collapsible Overlay Co-Pilot & `/` Slash Command Drawer
// ============================================================================
function getFilteredSlashCommands(raw) {
  const q = String(raw || '').trim().toLowerCase();
  if (!q.startsWith('/')) return [];
  return SLASH_COMMANDS.filter((c) => c.cmd.includes(q) || c.label.toLowerCase().includes(q));
}

function renderCopilotDrawer() {
  if (!state.drawerOpen) return '';
  const matches = getFilteredSlashCommands(state.slashInput);
  const feedHtml = state.assistantMessages.length
    ? state.assistantMessages
        .map(
          (m) => `
        <div class="en-msg ${m.role === 'user' ? 'is-user' : 'is-assistant'}">
          <div class="en-msg-meta">${m.role === 'user' ? 'YOU' : 'ENGR CO-PILOT'} · ${esc(m.at || '')}</div>
          <div>${esc(m.text)}</div>
        </div>
      `
        )
        .join('')
    : `
      <div class="en-msg is-assistant">
        <div class="en-msg-meta">ENGR CO-PILOT · READY</div>
        <div>输入 <code>/</code> 触发快捷工程指令，或直接询问当前面的架构、PRD 溯源、图谱约束与验收状态。按 <code>ESC</code> 随时收起抽屉，保持主舞台 100% 满宽。</div>
      </div>
    `;

  const slashMenuHtml = matches.length
    ? `
      <div class="en-slash-menu">
        ${matches
          .map(
            (c, idx) => `
          <button type="button" class="en-slash-item ${idx === state.slashIdx ? 'is-active' : ''}" data-run-slash="${esc(c.cmd)}">
            <code>${esc(c.cmd)}</code>
            <span>${esc(c.label)}</span>
          </button>
        `
          )
          .join('')}
      </div>
    `
    : '';

  return `
    <div id="en-drawer-backdrop" class="en-drawer-backdrop"></div>
    <aside class="en-copilot-drawer" aria-label="ENGR Co-Pilot 与斜杠命令抽屉">
      <div class="en-copilot-hd">
        <div class="en-copilot-hd-title">
          <span class="en-dot is-on"></span>
          <span>ENGR CO-PILOT · / COMMANDS</span>
        </div>
        <button type="button" id="en-copilot-close" class="en-copilot-close" aria-label="关闭助手抽屉">✕</button>
      </div>
      <div class="en-copilot-slash-bar">
        ${SLASH_COMMANDS.slice(0, 6)
          .map((c) => `<button type="button" class="en-slash-chip" data-run-slash="${esc(c.cmd)}">${esc(c.cmd)}</button>`)
          .join('')}
      </div>
      <div id="en-copilot-feed" class="en-copilot-feed">${feedHtml}</div>
      <div class="en-copilot-composer">
        ${slashMenuHtml}
        <form id="en-copilot-form" class="en-copilot-row">
          <input
            id="en-copilot-input"
            class="en-input rh-mono"
            placeholder="输入 / 指令或向副驾提问…"
            value="${esc(state.slashInput)}"
            autocomplete="off"
          >
          <button type="submit" class="en-btn is-accent">发送</button>
        </form>
      </div>
    </aside>
  `;
}

async function executeSlashOrChat(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return;
  const now = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  state.assistantMessages.push({ role: 'user', text, at: now });
  state.slashInput = '';
  state.slashIdx = 0;

  const cmd = text.split(/\s+/)[0].toLowerCase();
  const reply = (msg) => {
    state.assistantMessages.push({ role: 'assistant', text: msg, at: new Date().toLocaleTimeString('zh-CN', { hour12: false }) });
    render();
  };

  if (cmd === '/overall' || cmd === '/01') {
    state.drawerOpen = false;
    switchFace('01');
    return;
  }
  if (cmd === '/req' || cmd === '/02') {
    state.drawerOpen = false;
    switchFace('02');
    return;
  }
  if (cmd === '/design' || cmd === '/03') {
    state.drawerOpen = false;
    switchFace('03');
    return;
  }
  if (cmd === '/dev' || cmd === '/04') {
    state.drawerOpen = false;
    switchFace('04');
    return;
  }
  if (cmd === '/verify' || cmd === '/05') {
    state.drawerOpen = false;
    switchFace('05');
    return;
  }
  if (cmd === '/sandbox') {
    const res = await api('/api/projects', { method: 'POST', body: JSON.stringify({ createSandbox: true }) });
    const proj = res.project || res;
    if (proj?.id) {
      await refreshProject(proj.id);
      state.drawerOpen = false;
      showToast(`已创建双 Repo 体验工程：${proj.name}`);
      switchFace('01');
    }
    return;
  }
  if (!state.project) {
    reply('当前尚未打开工程档案。可执行 `/sandbox` 一键创建双 Repo 体验工程。');
    return;
  }
  const pid = encodeURIComponent(state.project.id);
  if (cmd === '/wiki-update') {
    await api(`/api/projects/${pid}/wiki/update`, { method: 'POST', body: '{}' });
    await refreshProject(state.project.id);
    reply('已完成 `openwiki --update` 增量刷新，已同步至 01 概览 · LLM Wiki。');
    return;
  }
  if (cmd === '/evolve') {
    await api(`/api/projects/${pid}/prd/evolve-demo`, { method: 'POST', body: '{}' });
    await refreshProject(state.project.id);
    reply('已触发真实需求演化（放开 FREE100 0元单），PRD 升级并同步标记下游验收用例 EXPECT_FAIL。');
    return;
  }
  if (cmd === '/grill-me') {
    const nodeId = state.selectedGraphNodeId || state.project.graph?.nodes?.[0]?.id || '';
    state.drawerOpen = false;
    switchFace('03');
    if (nodeId) {
      await api(`/api/projects/${pid}/graph/consult`, {
        method: 'POST',
        body: JSON.stringify({ nodeId, message: '请对该核心节点发起 /grill-me 边界拷问', mode: 'grill' }),
      });
      await refreshProject(state.project.id);
      showToast('已在 03 设计触发 /grill-me 边界拷问');
    }
    return;
  }
  if (cmd === '/reset-pg') {
    const res = await api(`/api/projects/${pid}/verify/reset`, { method: 'POST', body: '{}' });
    state.pgSnapshot = res.snapshot || res.pgSnapshot || null;
    state.liveFrameDiff = null;
    state.liveMutations = [];
    reply('隔离 PGlite 数据库已重置回 `.engr/db-seed/` 初始快照。');
    return;
  }

  render();
  try {
    const res = await api(`/api/projects/${pid}/assistant`, {
      method: 'POST',
      body: JSON.stringify({
        message: text,
        viewing: {
          face: state.face,
          repoId: state.activeRepoId,
          nodeId: state.selectedGraphNodeId,
          taskId: state.selectedTaskId,
          scenarioId: state.activeScenarioId,
        },
      }),
    });
    const out = res.reply || res.message || res.text || '已处理指令。';
    reply(out);
    if (res.project?.id) {
      state.project = res.project;
      hydrateProjectDefaults(res.project);
      render();
    }
  } catch {
    // toast already shown
  }
}

function bindCopilotDrawer() {
  if (!state.drawerOpen) return;
  document.getElementById('en-drawer-backdrop')?.addEventListener('click', () => {
    state.drawerOpen = false;
    render();
  });
  document.getElementById('en-copilot-close')?.addEventListener('click', () => {
    state.drawerOpen = false;
    render();
  });
  document.querySelectorAll('[data-run-slash]').forEach((btn) => {
    btn.addEventListener('click', () => executeSlashOrChat(btn.dataset.runSlash));
  });

  const input = document.getElementById('en-copilot-input');
  const feed = document.getElementById('en-copilot-feed');
  if (feed) feed.scrollTop = feed.scrollHeight;

  if (input) {
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    input.addEventListener('input', (e) => {
      state.slashInput = e.target.value;
      state.slashIdx = 0;
      const matches = getFilteredSlashCommands(state.slashInput);
      const menu = document.querySelector('.en-slash-menu');
      const composer = document.querySelector('.en-copilot-composer');
      if (menu) menu.remove();
      if (matches.length && composer) {
        const div = document.createElement('div');
        div.className = 'en-slash-menu';
        div.innerHTML = matches
          .map(
            (c, idx) => `
          <button type="button" class="en-slash-item ${idx === state.slashIdx ? 'is-active' : ''}" data-run-slash="${esc(c.cmd)}">
            <code>${esc(c.cmd)}</code>
            <span>${esc(c.label)}</span>
          </button>
        `
          )
          .join('');
        composer.prepend(div);
        div.querySelectorAll('[data-run-slash]').forEach((b) => {
          b.addEventListener('click', () => executeSlashOrChat(b.dataset.runSlash));
        });
      }
    });

    input.addEventListener('keydown', (e) => {
      const matches = getFilteredSlashCommands(input.value);
      if (matches.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault();
        state.slashIdx = (state.slashIdx + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length;
        document.querySelectorAll('.en-slash-item').forEach((item, idx) => {
          item.classList.toggle('is-active', idx === state.slashIdx);
        });
      } else if (matches.length && e.key === 'Tab') {
        e.preventDefault();
        input.value = matches[state.slashIdx].cmd;
        state.slashInput = input.value;
      }
    });
  }

  document.getElementById('en-copilot-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const val = document.getElementById('en-copilot-input')?.value || '';
    const matches = getFilteredSlashCommands(val);
    if (matches.length && val.trim().startsWith('/') && !SLASH_COMMANDS.some((c) => c.cmd === val.trim().split(/\s+/)[0])) {
      executeSlashOrChat(matches[state.slashIdx]?.cmd || val);
    } else {
      executeSlashOrChat(val);
    }
  });
}

// ============================================================================
// Statusbar & Main Render Pipeline
// ============================================================================
function renderStatusbar() {
  const f = FACES.find((x) => x.id === state.face);
  const faceStr = f ? `${f.id} ${f.label} · ${f.en}` : '00 建档台 · COLD-START';
  const pgVer = state.health?.pglite?.available ? `PGlite ${state.health.pglite.version || 'OK'}` : 'PGlite N/A';
  const liveCount = state.liveMutations.length;
  return `
    <footer class="en-statusbar">
      <div class="en-statusbar-left">
        <span><strong>ENGR V2</strong> · 127.0.0.1:4220</span>
        <span>${esc(faceStr)}</span>
        ${state.project ? `<span>DOSSIER: <strong>${esc(state.project.name)}</strong></span>` : ''}
      </div>
      <div class="en-statusbar-right">
        ${liveCount > 0 ? `<span style="color:var(--rh-signal);">LIVE PG DIFFS: ${liveCount}</span>` : ''}
        <span>${esc(pgVer)}</span>
        <span>按 / 或 ⌘K 呼出副驾</span>
      </div>
    </footer>
  `;
}

function renderActiveStageHtml() {
  if (state.face === '00' || !state.project) {
    return renderHome();
  }
  try {
    if (state.face === '01') return renderOverall(state);
    if (state.face === '02') return renderRequirements(state);
    if (state.face === '03') return renderDesign(state);
    if (state.face === '04') return renderDev(state);
    if (state.face === '05') return renderVerify(state);
  } catch (err) {
    return `
      <div style="padding:32px;max-width:720px;margin:0 auto;">
        <div class="en-code" style="border-color:var(--rh-danger);color:#ffc6bd;">
          视图 ${esc(state.face)} 渲染异常：${esc(err?.message || err)}
        </div>
      </div>
    `;
  }
  return renderHome();
}

const ctx = {
  state,
  api,
  render,
  switchFace,
  jumpToPrdBlock,
  jumpToWiki,
  jumpToDesignTicket,
  jumpToDevTask,
  jumpToVerifyScenario,
  showToast,
  refreshProject,
};

function bindShellControls() {
  document.getElementById('en-brand-home')?.addEventListener('click', () => {
    switchFace('00');
  });
  document.getElementById('en-new-project')?.addEventListener('click', () => {
    switchFace('00');
  });
  document.getElementById('en-proj-select')?.addEventListener('change', async (e) => {
    const id = e.target.value;
    if (!id) {
      switchFace('00');
      return;
    }
    await refreshProject(id);
    if (state.face === '00' && state.project) {
      switchFace('01');
    } else if (state.face === '05' && state.project) {
      syncVerifyState(state.project.id);
    }
  });
  document.getElementById('en-model-select')?.addEventListener('change', async (e) => {
    const modelId = e.target.value;
    if (!modelId) return;
    try {
      const res = await api('/api/model', {
        method: 'PUT',
        body: JSON.stringify({ modelId }),
      });
      if (state.health) {
        state.health.activeModel = res.activeModel || modelId;
      }
      showToast(`已切换模型：${modelId}`);
    } catch {
      // handled
    }
  });
  document.getElementById('en-copilot-toggle')?.addEventListener('click', () => {
    state.drawerOpen = !state.drawerOpen;
    render();
  });

  document.querySelectorAll('.en-face-tab[data-face]').forEach((tab) => {
    tab.addEventListener('click', () => {
      switchFace(tab.dataset.face);
    });
  });
}

function render() {
  const root = document.getElementById('app');
  if (!root) return;

  root.innerHTML = `
    ${renderTopbar()}
    ${renderFaceNav()}
    <main id="en-stage" class="en-stage">${renderActiveStageHtml()}</main>
    ${renderStatusbar()}
    ${renderCopilotDrawer()}
  `;

  bindShellControls();
  bindCopilotDrawer();

  const stageEl = document.getElementById('en-stage');
  if (!stageEl) return;

  try {
    if (state.face === '00' || !state.project) {
      bindHome(stageEl);
    } else if (state.face === '01') {
      bindOverall(stageEl, ctx);
    } else if (state.face === '02') {
      bindRequirements(stageEl, ctx);
    } else if (state.face === '03') {
      bindDesign(stageEl, ctx);
    } else if (state.face === '04') {
      bindDev(stageEl, ctx);
    } else if (state.face === '05') {
      bindVerify(stageEl, ctx);
    }
  } catch (err) {
    showToast(`视图绑定异常：${err?.message || err}`, true);
  }
}

// ============================================================================
// Global Keyboard Shortcuts (⌘K, /, ESC) & Live PGlite postMessage Bridge
// ============================================================================
window.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    state.drawerOpen = !state.drawerOpen;
    render();
    return;
  }
  if (e.key === 'Escape' && state.drawerOpen) {
    e.preventDefault();
    state.drawerOpen = false;
    render();
    return;
  }
  const tag = (e.target?.tagName || '').toLowerCase();
  const editable = tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable;
  if (e.key === '/' && !editable && !e.metaKey && !e.ctrlKey && !e.altKey) {
    e.preventDefault();
    state.drawerOpen = true;
    state.slashInput = '/';
    state.slashIdx = 0;
    render();
  }
});

// Listen for real-time PGlite NOTIFY row mutations from /sandbox-app/:id during Human Takeover
window.addEventListener('message', (ev) => {
  const msg = ev.data;
  if (!msg || msg.type !== 'engr2:live-mutated') return;
  const payload = msg.data || msg;

  const nextSnapshot = payload.snapshot || payload.pgSnapshot || payload.tables || null;
  if (nextSnapshot) {
    state.pgSnapshot = nextSnapshot;
  }

  const diffs = payload.pgDiffs || payload.diffs || payload.mutations || (payload.table ? [payload] : null);
  state.liveFrameDiff = {
    at: payload.at || new Date().toISOString(),
    action: payload.action || payload.label || '人工接管操作',
    httpTrace: payload.httpTrace || [],
    pgDiffs: Array.isArray(diffs) ? diffs : [],
    raw: payload,
  };

  if (Array.isArray(diffs) && diffs.length) {
    state.liveMutations = [...diffs, ...state.liveMutations].slice(0, 60);
  }

  window.dispatchEvent(new CustomEvent('engr2:pg-updated', { detail: state.liveFrameDiff }));

  if (typeof state.onLiveMutated === 'function') {
    state.onLiveMutated(state.liveFrameDiff, state.pgSnapshot);
  } else if (state.face === '05' && !state.verifyTakeover) {
    render();
  }

  const n = state.liveFrameDiff.pgDiffs.length;
  showToast(n > 0 ? `PGlite 实时捕获 ${n} 条行变更` : 'PGlite 状态已同步');
});

// ============================================================================
// Bootstrap
// ============================================================================
async function boot() {
  render();
  try {
    const [health, listRes] = await Promise.all([
      api('/api/health'),
      api('/api/projects'),
    ]);
    state.health = health;
    state.projects = listRes.projects || listRes || [];
    if (state.projects.length > 0) {
      await refreshProject(state.projects[0].id);
      if (state.project) {
        state.face = '01';
      }
    }
    render();
  } catch {
    render();
  }
}

boot();
