// ENGR · Opus — app shell for the 4-Face AI Engineering Workbench.
// Ink spine (stage numerals) + frosted telemetry bar + full-bleed stage.
// 01 地图 hosts 工程建档 (overallMode 'projects') here; the map itself and 02 拍板 · 03 落地 · 04 验收 are lazy ES-module views (./views/*).
// ⌘K Co-Pilot overlay, toasts, busy indicator, live PGlite mutations posted from /sandbox-app.

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

const STAGES = [
  { id: '01', name: '地图', title: '工程地图', en: 'Map' },
  { id: '02', name: '拍板', title: '变更拍板', en: 'Plan' },
  { id: '03', name: '落地', title: '执行落地', en: 'Build' },
  { id: '04', name: '验收', title: '真机验收', en: 'Verify' },
];
// Views load on demand (dynamic import) so a missing/broken module degrades to one face, not the shell.
const VIEWS = {
  '01': { mod: './views/overall.js', render: 'renderOverall', bind: 'bindOverall' },
  '02': { mod: './views/plan.js', render: 'renderPlan', bind: 'bindPlan' },
  '03': { mod: './views/dev.js', render: 'renderDev', bind: 'bindDev' },
  '04': { mod: './views/verify.js', render: 'renderVerify', bind: 'bindVerify' },
};
const viewCache = new Map(); // face -> { render, bind } | { error }
function loadView(face) {
  if (viewCache.has(face)) return Promise.resolve(viewCache.get(face));
  const v = VIEWS[face];
  return import(v.mod).then((m) => {
    const hit = typeof m[v.render] === 'function' && typeof m[v.bind] === 'function'
      ? { render: m[v.render], bind: m[v.bind] }
      : { error: new Error(`${v.mod} 缺少导出 ${v.render} / ${v.bind}`) };
    viewCache.set(face, hit);
    return hit;
  }, (error) => { const hit = { error }; viewCache.set(face, hit); return hit; });
}
// Split workspaces own their internal scroll panes; the stage itself must not scroll.
const FIXED_STAGES = new Set(['02', '03', '04']);
const MODES = [
  { id: 'brownfield', num: 'B', name: '存量接管', desc: '导入已有仓库，自动生成地图与活文档。' },
  { id: 'greenfield', num: 'G', name: '从零立项', desc: '甩一句话想法，直接起盘落地。' },
  { id: 'hybrid', num: 'H', name: '混合演进', desc: '已有仓库 + 新诉求，增量演进。' },
];
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const MOD = IS_MAC ? '⌘' : 'Ctrl ';

const state = {
  face: '01',
  health: null, healthError: false,
  projects: [], projectsLoaded: false,
  project: null,
  busy: 0, busyLabel: '',
  intake: { mode: 'brownfield', name: '', repos: '', chaos: '', prd: '' },
  cmdOpen: false, cmdQuery: '', cmdIdx: 0, cmdScope: '',
  chat: [], chatPending: false,
  // cross-view focus (set by jump* helpers, read by views)
  overallMode: 'overview', activeWikiId: null,
  activePrdBlockId: null, highlightPrdBlockId: null, activeTraceSectionId: null,
  activeDesignTicketId: null, selectedGraphNodeId: null, mapFocus: null,
  activeChangeId: null, activeSurfaceId: null,
  devDrawerCardId: null, activeDevCardId: null,
  activeScenarioId: null, activeFrameIdx: 0,
  // live PGlite mutations from the human-takeover iframe
  pgSnapshot: null, liveFrameDiff: null, liveMutations: [], verifyTakeover: false, onLiveMutated: null,
};

/* ── api ──────────────────────────────────────────────────────────────── */
async function api(path, opts = {}) {
  const { quiet = false, busy = '', ...init } = opts;
  const headers = { accept: 'application/json', ...(init.headers || {}) };
  if (init.body && typeof init.body !== 'string') init.body = JSON.stringify(init.body);
  if (init.body) headers['content-type'] = 'application/json';
  if (busy) busyStart(busy);
  try {
    const res = await fetch(path, { ...init, headers });
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    if (!res.ok) {
      const err = new Error(data.error || data.message || `HTTP ${res.status}`);
      err.status = res.status; err.data = data;
      throw err;
    }
    return data;
  } catch (err) {
    if (!quiet) showToast(`${init.method || 'GET'} ${path} · ${err.message}`, 'error');
    throw err;
  } finally {
    if (busy) busyEnd();
  }
}

/* ── toast + busy ─────────────────────────────────────────────────────── */
function showToast(msg, tone = 'ok', ms = 3600) {
  const host = document.querySelector('.ox-toasts');
  if (!host) return;
  const el = document.createElement('div');
  el.className = `ox-toast${tone === 'warn' ? ' ox-toast--warn' : tone === 'error' ? ' ox-toast--error' : ''}`;
  el.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  el.innerHTML = `<span class="ox-dot ${tone === 'error' ? 'is-bad' : tone === 'warn' ? 'is-wait' : 'is-on'}"></span><span class="ox-grow">${esc(msg)}</span>`;
  host.appendChild(el);
  while (host.children.length > 4) host.firstElementChild.remove();
  setTimeout(() => { el.classList.add('is-leaving'); setTimeout(() => el.remove(), 260); }, ms);
}
function busyStart(label) { state.busy += 1; state.busyLabel = label; paintBusy(); }
function busyEnd() { state.busy = Math.max(0, state.busy - 1); if (!state.busy) state.busyLabel = ''; paintBusy(); }
function paintBusy() {
  const el = document.querySelector('[data-busy]');
  if (!el) return;
  el.hidden = !state.busy;
  el.innerHTML = state.busy ? `<span class="ox-dot is-wait"></span><span class="ox-micro">${esc(state.busyLabel || 'working')}…</span>` : '';
}

/* ── data loaders ─────────────────────────────────────────────────────── */
async function loadHealth() {
  try {
    state.health = await api('/api/health', { quiet: true });
    state.healthError = false;
  } catch {
    state.healthError = true;
  }
  paintBar();
}
async function loadProjects() {
  try {
    const data = await api('/api/projects', { quiet: state.healthError });
    state.projects = Array.isArray(data.projects) ? data.projects : [];
  } catch { /* toast shown */ }
  state.projectsLoaded = true;
  if (isIntake()) paintStage();
}
// 工程建档 is a sub-mode of 01 地图; it is also the only thing 01 can show without a project.
const isIntake = () => state.face === '01' && (!state.project || state.overallMode === 'projects');
function adoptProject(project) {
  const changed = state.project?.id !== project?.id;
  state.project = project || null;
  if (changed) {
    state.chat = [];
    state.activeSurfaceId = null; state.activeChangeId = null;
    state.pgSnapshot = null; state.liveFrameDiff = null; state.liveMutations = [];
  }
  try { if (project?.id) localStorage.setItem('engr-opus:project', project.id); } catch { /* private mode */ }
}
async function openProject(id, face = '01') {
  const data = await api(`/api/projects/${encodeURIComponent(id)}`, { busy: '载入工程' });
  adoptProject(data.project);
  state.overallMode = 'overview';
  switchFace(face);
}
async function refreshProject() {
  if (!state.project?.id) return null;
  try {
    const data = await api(`/api/projects/${encodeURIComponent(state.project.id)}`, { quiet: true });
    state.project = data.project || state.project;
    render();
  } catch (err) {
    if (err.status === 404) { adoptProject(null); switchFace('00'); showToast('该工程已不存在', 'warn'); }
  }
  return state.project;
}
async function createSandbox(btn) {
  btn?.classList.add('is-busy');
  try {
    const data = await api('/api/projects', { method: 'POST', body: { createSandbox: true, initMode: 'brownfield' }, busy: '生成双 Repo 体验工程' });
    adoptProject(data.project);
    showToast(`体验工程「${data.project?.name || data.project?.id}」已就绪`);
    loadProjects();
    state.overallMode = 'overview';
    switchFace('01');
  } catch { /* toast shown */ } finally { btn?.classList.remove('is-busy'); }
}
/* ── shell chrome ─────────────────────────────────────────────────────── */
function mountShell() {
  const app = document.getElementById('app');
  app.className = 'ox';
  app.innerHTML = `
    <nav class="ox-spine" aria-label="工程阶段"></nav>
    <header class="ox-bar"></header>
    <main class="ox-stage" id="ox-stage" tabindex="-1"></main>`;
  document.body.insertAdjacentHTML('beforeend', `<div class="ox-toasts" aria-live="polite"></div><div data-cmd-host></div>`);
}
function paintSpine() {
  const el = document.querySelector('.ox-spine');
  if (!el) return;
  const has = !!state.project;
  el.innerHTML = `
    <div class="ox-spine__mark" title="ENGR · Rhine Lab">ENGR<i></i></div>
    <div class="ox-spine__nav" role="tablist">
      ${STAGES.map((s) => `
        <button class="ox-stage-tab${state.face === s.id ? ' is-active' : ''}" role="tab" data-face="${s.id}"
          aria-selected="${state.face === s.id}" title="${esc(`${s.id} ${s.title} · ${s.en}`)}" ${s.id !== '01' && !has ? 'disabled' : ''}>
          <b>${s.id}</b><span>${esc(s.name)}</span>
        </button>`).join('')}
    </div>
    <div class="ox-spine__foot">
      <button class="ox-spine__btn" data-act="cmd" title="Co-Pilot (${MOD}K)" aria-label="打开 Co-Pilot">${IS_MAC ? '⌘K' : '^K'}</button>
    </div>`;
}
function budgetCell(b) {
  if (!b) return '';
  const spent = Number(b.spentCny) || 0;
  const cap = Number(b.budgetCny) || 0;
  const est = b.usageKnown === false || b.unknownCalls ? Number(b.estUnknownCny) || 0 : 0;
  const ratio = cap ? (spent + est) / cap : 0;
  const tone = !b.usageKnown && b.unknownCalls ? 'is-unknown' : ratio >= 1 ? 'is-over' : ratio >= 0.8 ? 'is-warn' : '';
  const title = `已花费 ¥${spent.toFixed(2)} / 预算 ¥${cap.toFixed(2)}${b.unknownCalls ? ` · ${b.unknownCalls} 次调用用量未知（估 ¥${est.toFixed(2)}）` : ''}`;
  return `
    <div class="ox-bar__cell ox-hide-md">
      <div class="ox-budget ${tone}" title="${esc(title)}">
        <span class="ox-budget__val">¥${spent.toFixed(2)}${est ? `<small>+~${est.toFixed(2)}</small>` : ''} <small>/ ${cap ? cap.toFixed(0) : '∞'}</small></span>
        <span class="ox-budget__track"><span class="ox-budget__fill" style="width:${Math.min(100, ratio * 100).toFixed(1)}%"></span></span>
      </div>
    </div>`;
}
function paintBar() {
  const el = document.querySelector('.ox-bar');
  if (!el) return;
  const h = state.health;
  const stage = STAGES.find((s) => s.id === state.face) || STAGES[0];
  const models = Array.isArray(h?.models) ? h.models : [];
  const activeId = h?.activeModel || models.find((m) => m.selected)?.id || '';
  const dot = (on, label, title) => `<span title="${esc(title)}"><i class="ox-dot ${on ? 'is-on' : 'is-bad'}"></i>${label}</span>`;
  el.innerHTML = `
    <button class="ox-switch" data-act="switch-project" title="切换工程">
      <span class="ox-switch__name">${esc(state.project?.name || '未打开工程')}</span><span class="ox-switch__caret">▼</span>
    </button>
    <div class="ox-bar__cell ox-bar__cell--grow">
      <span class="ox-bar__crumb"><b>${stage.id}</b> / ${isIntake() ? '工程建档 · Projects' : `${esc(stage.title)} · ${esc(stage.en)}`}</span>
      <span data-busy hidden class="ox-row"></span>
    </div>
    <div class="ox-bar__cell ox-hide-md">
      <div class="ox-telemetry">
        ${h ? `${dot(h.magpie, 'MAGPIE', 'Magpie 编排器')}${dot(h.dsh, 'DSH', 'DSH 执行器')}${dot(h.pglite?.available, 'PGLITE', `PGlite ${h.pglite?.version || ''}`)}`
          : state.healthError ? `<span><i class="ox-dot is-bad"></i>BACKEND OFFLINE</span>` : `<span><i class="ox-dot is-wait"></i>PROBING</span>`}
      </div>
    </div>
    ${models.length ? `
    <div class="ox-bar__cell">
      <span class="ox-micro">model</span>
      <select class="ox-select" data-act="model" aria-label="切换模型">
        ${models.map((m) => `<option value="${esc(m.id)}"${m.id === activeId ? ' selected' : ''}>${esc(m.model || m.id)}${m.provider ? ` · ${esc(m.provider)}` : ''}</option>`).join('')}
      </select>
    </div>` : ''}
    ${budgetCell(h?.budget)}
    <button class="ox-cmd-trigger" data-act="cmd">Co-Pilot <span class="ox-kbd">${MOD}K</span></button>`;
  paintBusy();
}

/* ── stage ────────────────────────────────────────────────────────────── */
function paintStage() {
  const el = document.getElementById('ox-stage');
  if (!el) return;
  const face = state.face;
  el.classList.toggle('ox-stage--fixed', FIXED_STAGES.has(face));
  el.dataset.face = face;
  if (isIntake()) {
    el.classList.remove('ox-stage--fixed');
    el.innerHTML = renderIntake();
    bindIntake(el);
    return;
  }
  const cached = viewCache.get(face);
  if (cached) return mountView(el, face, cached);
  el.innerHTML = `<div class="ox-page"><div class="ox-col">${'<div class="ox-skel" style="height:96px"></div>'.repeat(3)}</div></div>`;
  loadView(face).then((v) => { if (state.face === face && state.project && !isIntake()) mountView(el, face, v); });
}
function mountView(el, face, v) {
  const stage = STAGES.find((s) => s.id === face);
  const fail = (err) => {
    console.error(err);
    el.innerHTML = `<div class="ox-page"><div class="ox-empty"><span class="ox-h3">${esc(face)} ${esc(stage?.title || '')} 暂不可用</span><code class="ox-mono">${esc(err?.message || err)}</code></div></div>`;
  };
  if (v.error) return fail(v.error);
  try {
    el.innerHTML = v.render(state);
    v.bind(el, ctx);
  } catch (err) { fail(err); }
}
function render() {
  paintSpine();
  paintBar();
  paintStage();
  if (state.cmdOpen) paintCmd();
}
function switchFace(face) {
  if (face === '00') { state.overallMode = 'projects'; face = '01'; } // legacy 建档 → 01 地图 · 工程建档
  if (!STAGES.some((s) => s.id === face)) return;
  if (face !== '01' && !state.project) { showToast('请先创建或打开一个工程', 'warn'); face = '01'; }
  const changed = state.face !== face;
  state.face = face;
  if (location.hash !== `#${face}`) history.replaceState(null, '', `#${face}`);
  render();
  const el = document.getElementById('ox-stage');
  if (changed && el) {
    el.scrollTop = 0;
    el.classList.remove('is-entering'); void el.offsetWidth; el.classList.add('is-entering');
    setTimeout(() => el.classList.remove('is-entering'), 700);
  }
}
/* ── 01 地图 · 工程建档 ────────────────────────────────────────────────────────── */
function fmtTime(t) {
  if (!t) return '—';
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? String(t) : d.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}
function renderIntake() {
  const f = state.intake;
  const mode = f.mode;
  const needRepos = mode !== 'greenfield';
  const needPrd = mode === 'hybrid';
  const cards = !state.projectsLoaded
    ? `<div class="ox-col">${'<div class="ox-skel" style="height:88px"></div>'.repeat(2)}</div>`
    : state.projects.length
      ? `<div class="ox-col">${state.projects.map((p, i) => `
        <div class="ox-card ox-card--hover${state.project?.id === p.id ? ' is-selected' : ''}" data-open="${esc(p.id)}" role="button" tabindex="0">
          <div class="ox-card__eyebrow">
            <span class="ox-micro">${String(i + 1).padStart(2, '0')}</span>
            <span class="ox-badge${p.initMode === 'brownfield' ? ' ox-badge--accent' : p.initMode === 'hybrid' ? ' ox-badge--live' : ''}">${esc(p.initMode || '—')}</span>
          </div>
          <h3 class="ox-card__title">${esc(p.name || p.id)}</h3>
          <div class="ox-card__foot">
            <span><b>${Number(p.repoCount) || 0}</b> REPO</span><span><b>${Number(p.changeCount ?? p.reqCount) || 0}</b> 变更单</span><span><b>${Number(p.taskCount) || 0}</b> 任务</span>
            <span class="ox-spacer"></span><span>${esc(fmtTime(p.updatedAt))}</span>
            <button class="ox-btn ox-btn--quiet ox-btn--sm" data-del="${esc(p.id)}" title="删除工程" aria-label="删除工程 ${esc(p.name || p.id)}">删除</button>
          </div>
        </div>`).join('')}</div>`
      : `<div class="ox-empty"><span>还没有工程档案</span><span class="ox-hint">用左侧一键体验，或在上方按冷启动模式新建。</span></div>`;

  const m = state.overallMode;
  const seg = state.project ? `
  <div class="ox-row" style="gap:var(--ox-s4);padding:var(--ox-s3) var(--ox-s5);border-bottom:1px solid var(--ox-rule-2)">
    <span class="ox-micro">当前工程</span><b>${esc(state.project.name || state.project.id)}</b>
    <span class="ox-spacer"></span>
    <div class="ox-seg" role="tablist" aria-label="01 地图视图">
      ${[['projects', `工程建档 (${state.projects.length})`], ['overview', '架构图'], ['wiki', 'LLM Wiki'], ['rules', '系统铁律']].map(([id, label]) => `
      <button type="button" role="tab" data-ov-mode="${id}" aria-selected="${m === id}" class="${m === id ? 'is-active' : ''}">${esc(label)}</button>`).join('')}
    </div>
  </div>` : '';

  return `${seg}
  <section class="ox-intake">
    <div class="ox-intake__hero">
      <span class="ox-ghost" aria-hidden="true">Intake</span>
      <span class="ox-micro ox-kicker">01 · 工程建档 · ReinLab ENGR Workbench</span>
      <h1 class="ox-display">一句话<br>改动<em>真工程</em></h1>
      <p class="ox-lede">看清地图，拍板变更，盯着落地，在真机上验收。四步，每一步都能回溯到代码与数据。</p>
      <div class="ox-intake__cta">
        <button class="ox-btn ox-btn--signal ox-btn--lg" data-act="focus-intake">导入本地真实仓库 →</button>
        <span class="ox-hint">支持单仓或多仓父目录自动发现，<br>只读扫描，不改原仓库。</span>
      </div>
      <dl class="ox-dl" style="margin-top:auto">
        <dt>Flow</dt><dd class="ox-flow">${STAGES.map((s) => `<span><b>${s.id}</b>${esc(s.name)}</span>`).join('<i>→</i>')}</dd>
        <dt>Shortcut</dt><dd><span class="ox-kbd">${MOD}K</span> <span class="ox-muted">随时唤起 Co-Pilot</span></dd>
      </dl>
    </div>
    <div class="ox-intake__side">
      <section class="ox-col" style="gap:var(--ox-s4)">
        <div class="ox-row"><span class="ox-micro ox-accent">A</span><h2 class="ox-h2">冷启动模式</h2></div>
        <div class="ox-modes" role="radiogroup" aria-label="冷启动模式">
          ${MODES.map((m) => `
          <button class="ox-mode${m.id === mode ? ' is-active' : ''}" data-mode="${m.id}" role="radio" aria-checked="${m.id === mode}">
            <span class="ox-mode__num">${m.num}</span>
            <span class="ox-mode__name">${esc(m.name)}</span>
            <span class="ox-micro">${m.id}</span>
            <span class="ox-mode__desc">${esc(m.desc)}</span>
          </button>`).join('')}
        </div>
        <form class="ox-col" data-intake-form style="gap:var(--ox-s4)">
          <div class="ox-field"><label for="ox-f-name">工程名称</label>
            <input class="ox-input" id="ox-f-name" name="name" required maxlength="80" placeholder="例如：莱茵会员中心" value="${esc(f.name)}"></div>
          ${needRepos ? `<div class="ox-field"><label for="ox-f-repos">仓库路径 · 每行一个</label>
            <textarea class="ox-textarea ox-input--mono" id="ox-f-repos" name="repos" style="min-height:76px" placeholder="/path/to/web&#10;/path/to/api">${esc(f.repos)}</textarea></div>` : ''}
          ${mode !== 'brownfield' ? `<div class="ox-field"><label for="ox-f-chaos">原始输入 · 想法 / 会议纪要 / 聊天记录</label>
            <textarea class="ox-textarea" id="ox-f-chaos" name="chaos" placeholder="随便贴，越乱越好。">${esc(f.chaos)}</textarea></div>` : ''}
          ${needPrd ? `<div class="ox-field"><label for="ox-f-prd">已有 PRD（Markdown）</label>
            <textarea class="ox-textarea" id="ox-f-prd" name="prd" placeholder="# 旧版 PRD …">${esc(f.prd)}</textarea></div>` : ''}
          <div class="ox-row"><span class="ox-spacer"></span><button class="ox-btn" type="submit">建档 →</button></div>
        </form>
      </section>
      <section class="ox-col" style="gap:var(--ox-s4)">
        <div class="ox-row"><span class="ox-micro ox-accent">B</span><h2 class="ox-h2">已有工程</h2><span class="ox-spacer"></span>
          <button class="ox-btn ox-btn--quiet ox-btn--sm" data-act="reload-projects">刷新</button></div>
        ${cards}
      </section>
    </div>
  </section>`;
}
function bindIntake(root) {
  root.querySelectorAll('[data-ov-mode]').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.ovMode === state.overallMode) return;
    state.overallMode = b.dataset.ovMode;
    switchFace('01');
  }));
  root.querySelector('[data-act="focus-intake"]')?.addEventListener('click', () => root.querySelector('#ox-f-name')?.focus());
  root.querySelector('[data-act="reload-projects"]')?.addEventListener('click', () => { state.projectsLoaded = false; paintStage(); loadProjects(); });
  root.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => {
    syncIntakeForm(root);
    state.intake.mode = b.dataset.mode;
    paintStage();
  }));
  const form = root.querySelector('[data-intake-form]');
  form?.addEventListener('input', () => syncIntakeForm(root));
  form?.addEventListener('submit', async (e) => {
    e.preventDefault();
    syncIntakeForm(root);
    const f = state.intake;
    const repos = f.mode === 'greenfield' ? [] : f.repos.split('\n').map((s) => s.trim()).filter(Boolean).map((path) => ({ path }));
    if (f.mode !== 'greenfield' && !repos.length) return showToast('请至少填写一个仓库路径', 'warn');
    if (f.mode === 'greenfield' && !f.chaos.trim()) return showToast('从零立项需要一段原始输入', 'warn');
    const btn = form.querySelector('[type="submit"]');
    btn.classList.add('is-busy'); btn.disabled = true;
    try {
      const body = { name: f.name.trim(), initMode: f.mode, repos };
      if (f.mode !== 'brownfield') body.chaosInput = f.chaos;
      if (f.mode === 'hybrid' && f.prd.trim()) body.existingPrd = f.prd;
      const data = await api('/api/projects', { method: 'POST', body, busy: '建档中' });
      state.intake = { mode: f.mode, name: '', repos: '', chaos: '', prd: '' };
      adoptProject(data.project);
      showToast(`工程「${data.project?.name || body.name}」已建档`);
      loadProjects();
      state.overallMode = 'overview';
      switchFace('01');
    } catch { btn.classList.remove('is-busy'); btn.disabled = false; }
  });
  root.querySelectorAll('[data-open]').forEach((card) => {
    const open = (e) => { if (e.target.closest('[data-del]')) return; openProject(card.dataset.open).catch(() => {}); };
    card.addEventListener('click', open);
    card.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(e); } });
  });
  root.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async (e) => {
    e.stopPropagation();
    const id = b.dataset.del;
    const p = state.projects.find((x) => x.id === id);
    if (!confirm(`删除工程「${p?.name || id}」？此操作不可恢复。`)) return;
    try {
      await api(`/api/projects/${encodeURIComponent(id)}`, { method: 'DELETE', busy: '删除工程' });
      if (state.project?.id === id) adoptProject(null);
      state.projects = state.projects.filter((x) => x.id !== id);
      showToast('工程已删除', 'warn');
      render();
    } catch { /* toast shown */ }
  }));
}
function syncIntakeForm(root) {
  const v = (n) => root.querySelector(`[name="${n}"]`)?.value;
  const f = state.intake;
  for (const k of ['name', 'repos', 'chaos', 'prd']) { const x = v(k); if (x != null) f[k] = x; }
}

/* ── cross-view jumps ─────────────────────────────────────────────────── */
function scrollStageTo(selector) {
  requestAnimationFrame(() => {
    const el = document.getElementById('ox-stage')?.querySelector(selector);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.remove('is-flash'); void el.offsetWidth; el.classList.add('is-flash');
    setTimeout(() => el.classList.remove('is-flash'), 1700);
  });
}
const attr = (s) => (window.CSS?.escape ? CSS.escape(String(s)) : String(s).replace(/["\\]/g, '\\$&'));
function jumpToWiki(wikiId) {
  state.overallMode = 'wiki';
  state.activeWikiId = wikiId;
  switchFace('01');
}
function jumpToMapRules() {
  state.overallMode = 'rules';
  state.mapFocus = 'rules';
  switchFace('01');
}
function jumpToChange(changeId) {
  state.activeChangeId = changeId ?? null;
  switchFace('02');
  if (changeId != null) scrollStageTo(`[data-change-id="${attr(changeId)}"]`);
}
function jumpToDevTask(taskId) {
  state.devDrawerCardId = taskId;
  state.activeDevCardId = taskId;
  switchFace('03');
}
function jumpToVerify(surfaceId) {
  state.activeSurfaceId = surfaceId ?? state.activeSurfaceId ?? null;
  switchFace('04');
}
// Back-compat for views written against the old 5-face shell: PRD & Design both fold into 02 拍板.
const jumpToPrdBlock = () => switchFace('02');
const jumpToDesignTicket = () => switchFace('02');
function openProjectsTab() {
  state.overallMode = 'projects';
  switchFace('01');
}
const jumpToVerifyScenario = (scenarioId) => { state.activeScenarioId = scenarioId; state.activeFrameIdx = 0; jumpToVerify(); };

const ctx = {
  state, api, render, showToast, refreshProject, switchFace, esc,
  jumpToChange, jumpToDevTask, jumpToWiki, jumpToMapRules, jumpToVerify,
  jumpToPrdBlock, jumpToDesignTicket, jumpToVerifyScenario, openProjectsTab,
};
/* ── ⌘K Co-Pilot ──────────────────────────────────────────────────────── */
function cmdItems() {
  const q = state.cmdQuery.trim().toLowerCase();
  const items = [];
  items.push({ group: '跳转', key: '◆', label: '工程建档与切换', hint: isIntake() ? '当前' : '', run: openProjectsTab });
  for (const s of STAGES) {
    if (!state.project) break;
    items.push({ group: '跳转', key: s.id, label: `${s.title} · ${s.en}`, hint: s.id === state.face ? '当前' : '', run: () => switchFace(s.id) });
  }
  for (const p of state.projects) {
    items.push({ group: '工程', key: '◆', label: p.name || p.id, hint: p.initMode || '', run: () => openProject(p.id).catch(() => {}) });
  }
  items.push({ group: '操作', key: '⚡', label: '一键创建双 Repo 体验工程', hint: 'sandbox', run: () => createSandbox() });
  if (state.project) items.push({ group: '操作', key: '↻', label: '刷新当前工程', hint: 'refresh', run: () => refreshProject().then(() => showToast('已刷新')) });
  if (!q) return items;
  return items.filter((it) => `${it.key} ${it.label} ${it.hint} ${it.group}`.toLowerCase().includes(q));
}
function openCmd(scope = '') {
  state.cmdOpen = true; state.cmdQuery = ''; state.cmdIdx = 0; state.cmdScope = scope;
  paintCmd();
  document.querySelector('.ox-cmd__input input')?.focus();
}
function closeCmd() {
  state.cmdOpen = false;
  const host = document.querySelector('[data-cmd-host]');
  if (host) host.innerHTML = '';
  document.getElementById('ox-stage')?.focus({ preventScroll: true });
}
function paintCmd() {
  const host = document.querySelector('[data-cmd-host]');
  if (!host) return;
  if (!state.cmdOpen) { host.innerHTML = ''; return; }
  const items = state.cmdScope === 'projects' ? cmdItems().filter((i) => i.group === '工程' || i.key === '⚡') : cmdItems();
  state.cmdIdx = Math.min(state.cmdIdx, Math.max(0, items.length - 1));
  const canChat = !!state.project;
  let lastGroup = '';
  const list = items.map((it, i) => {
    const head = it.group !== lastGroup ? `<div class="ox-cmd__group">${esc(it.group)}</div>` : '';
    lastGroup = it.group;
    return `${head}<button class="ox-cmd__item${i === state.cmdIdx ? ' is-active' : ''}" data-cmd-idx="${i}"><b>${esc(it.key)}</b><span class="ox-clip">${esc(it.label)}</span><small>${esc(it.hint)}</small></button>`;
  }).join('');
  const chat = state.chat.map((m) => `
    <div class="ox-msg ox-msg--${m.role === 'user' ? 'me' : 'ai'}"><span class="ox-msg__who">${m.role === 'user' ? 'YOU' : 'AI'}</span><div class="ox-msg__body">${esc(m.text)}</div></div>`).join('')
    + (state.chatPending ? `<div class="ox-msg ox-msg--ai"><span class="ox-msg__who">AI</span><span class="ox-typing"><i></i><i></i><i></i></span></div>` : '');
  const input = host.querySelector('.ox-cmd__input input');
  const hadFocus = document.activeElement === input;
  host.innerHTML = `
    <div class="ox-scrim" data-cmd-close></div>
    <div class="ox-cmd" role="dialog" aria-modal="true" aria-label="Co-Pilot">
      <label class="ox-cmd__input">
        <input type="text" autocomplete="off" spellcheck="false" value="${esc(state.cmdQuery)}"
          placeholder="${canChat ? '搜索跳转，或直接向 Co-Pilot 提问 · Enter 发送' : '搜索工程与操作…'}" aria-label="命令或问题">
        <span class="ox-kbd">esc</span>
      </label>
      ${state.chat.length || state.chatPending ? `<div class="ox-cmd__chat" data-cmd-chat>${chat}</div>` : ''}
      <div class="ox-cmd__list">${list || `<div class="ox-cmd__group">${canChat && state.cmdQuery.trim() ? '无匹配命令 · Enter 发送给 Co-Pilot' : '无匹配'}</div>`}</div>
      <div class="ox-cmd__foot"><span>↑↓ 选择</span><span>↵ 执行 / 提问</span><span>⇧↵ 强制提问</span><span class="ox-spacer"></span><span>${esc(state.project?.name || 'NO PROJECT')} · ${esc(state.face)}</span></div>
    </div>`;
  const inp = host.querySelector('.ox-cmd__input input');
  if (hadFocus || !input) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
  const chatEl = host.querySelector('[data-cmd-chat]');
  if (chatEl) chatEl.scrollTop = chatEl.scrollHeight;
  host.querySelector('[data-cmd-close]').addEventListener('click', closeCmd);
  inp.addEventListener('input', () => { state.cmdQuery = inp.value; state.cmdIdx = 0; paintCmd(); });
  inp.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); state.cmdIdx = (state.cmdIdx + 1) % Math.max(1, items.length); paintCmd(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); state.cmdIdx = (state.cmdIdx - 1 + items.length) % Math.max(1, items.length); paintCmd(); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      const text = state.cmdQuery.trim();
      if ((e.shiftKey || !items.length) && text && canChat) return askAssistant(text);
      const it = items[state.cmdIdx];
      if (it) { closeCmd(); it.run(); }
    }
  });
  host.querySelectorAll('[data-cmd-idx]').forEach((b) => b.addEventListener('click', () => { const it = items[Number(b.dataset.cmdIdx)]; closeCmd(); it?.run(); }));
}
async function askAssistant(text) {
  if (state.chatPending || !state.project) return;
  state.chat.push({ role: 'user', text });
  state.cmdQuery = ''; state.chatPending = true;
  paintCmd();
  const viewing = {
    face: state.face,
    prdBlockId: state.activePrdBlockId, wikiId: state.activeWikiId,
    changeId: state.activeChangeId, surfaceId: state.activeSurfaceId, nodeId: state.selectedGraphNodeId,
    taskId: state.activeDevCardId, scenarioId: state.activeScenarioId, frameIdx: state.activeFrameIdx,
  };
  try {
    const res = await api(`/api/projects/${encodeURIComponent(state.project.id)}/assistant`, { method: 'POST', body: { message: text, viewing } });
    state.chat.push({ role: 'assistant', text: res.reply || res.message || res.text || '已处理。' });
    if (res.project?.id === state.project?.id) { state.project = res.project; paintStage(); }
  } catch (err) {
    state.chat.push({ role: 'assistant', text: `请求失败：${err.message}` });
  } finally {
    state.chatPending = false;
    if (state.cmdOpen) paintCmd();
    loadHealth(); // budget moves after LLM calls
  }
}
/* ── global events ────────────────────────────────────────────────────── */
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-face], [data-act="cmd"], [data-act="switch-project"]');
  if (!t || !t.closest('.ox-spine, .ox-bar')) return;
  if (t.dataset.face) return switchFace(t.dataset.face);
  if (t.dataset.act === 'cmd') return openCmd();
  if (t.dataset.act === 'switch-project') return openCmd('projects');
});
document.addEventListener('change', async (e) => {
  const sel = e.target.closest('.ox-bar [data-act="model"]');
  if (!sel) return;
  try {
    await api('/api/model', { method: 'PUT', body: { modelId: sel.value }, busy: '切换模型' });
    showToast(`模型已切换为 ${sel.selectedOptions[0]?.textContent || sel.value}`);
  } catch { /* toast shown */ }
  loadHealth();
});
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    return state.cmdOpen ? closeCmd() : openCmd();
  }
  if (e.key === 'Escape' && state.cmdOpen) { e.preventDefault(); closeCmd(); }
});
window.addEventListener('hashchange', () => {
  const face = location.hash.slice(1);
  if (face === '00') return switchFace('00');
  if (face !== state.face && STAGES.some((s) => s.id === face)) switchFace(face);
});

// Live PGlite row mutations posted by the human-takeover iframe (/sandbox-app/:id, same origin via proxy).
window.addEventListener('message', async (ev) => {
  if (ev.origin !== location.origin) return;
  const msg = ev.data;
  if (!msg || msg.type !== 'engr2:live-mutated') return;
  const payload = msg.data || msg;
  const diffs = payload.pgDiffs || payload.diffs || payload.mutations || (payload.table ? [payload] : []);
  state.liveFrameDiff = {
    at: payload.at || new Date().toISOString(),
    action: payload.action || payload.label || '人工接管操作',
    httpTrace: Array.isArray(payload.httpTrace) ? payload.httpTrace : [],
    pgDiffs: Array.isArray(diffs) ? diffs : [],
    raw: payload,
  };
  if (state.liveFrameDiff.pgDiffs.length) state.liveMutations = [...state.liveFrameDiff.pgDiffs, ...state.liveMutations].slice(0, 60);

  let snapshot = payload.snapshot || payload.pgSnapshot || null;
  if (!snapshot && state.project?.id) {
    try {
      const data = await api(`/api/projects/${encodeURIComponent(state.project.id)}/verify/state`, { quiet: true });
      snapshot = data.snapshot || null;
    } catch { /* keep previous snapshot */ }
  }
  if (snapshot) state.pgSnapshot = snapshot;

  window.dispatchEvent(new CustomEvent('engr2:pg-updated', { detail: { diff: state.liveFrameDiff, snapshot: state.pgSnapshot } }));
  if (typeof state.onLiveMutated === 'function') state.onLiveMutated(state.liveFrameDiff, state.pgSnapshot);
  else if (state.face === '04' && !state.verifyTakeover) paintStage();
  const n = state.liveFrameDiff.pgDiffs.length;
  showToast(`实时变更 · ${state.liveFrameDiff.action}${n ? ` · ${n} 行` : ''}`, 'ok', 2400);
});

/* ── boot ─────────────────────────────────────────────────────────────── */
async function boot() {
  mountShell();
  const want = location.hash.slice(1);
  render();
  await loadHealth();
  await loadProjects();
  let last = null;
  try { last = localStorage.getItem('engr-opus:project'); } catch { /* ignore */ }
  if (last && state.projects.some((p) => p.id === last)) {
    try {
      const data = await api(`/api/projects/${encodeURIComponent(last)}`, { quiet: true });
      adoptProject(data.project);
    } catch { /* stay on intake */ }
  }
  switchFace(!state.project || want === '00' ? '00' : VIEWS[want] ? want : '01');
  setInterval(() => { if (!document.hidden) loadHealth(); }, 30000);
}
boot();