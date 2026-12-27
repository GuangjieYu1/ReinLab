// 02 需求 · slim directory ⇄ editorial PRD ⇄ agent/trace panel, joined by a glowing SVG tether.
import { renderReqRightPanel, bindReqRightPanel } from './req-panel.js';

const local = {
  rightTab: 'agent', rightCollapsed: false, inputMode: 'text', showMeta: false, channelType: 'feishu', author: '我',
  receivedAt: '', pendingFile: null, lineageCache: {}, forecastCache: {}, lastAgentData: null, editingId: null,
  draftTitle: '', draftBody: '', draftAcc: '', draftWhy: '', collapsedGroups: new Set(),
};
let leftTab = 'toc';
let offResize = null;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const prose = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/\n/g, '<br>');
const STATUS = { published: ['已发布', '#3fb27f'], draft: ['草稿', '#e0a43a'], blocked: ['门禁阻断', '#e5534b'] };
const dot = (st) => { const [l, c] = STATUS[st] || STATUS.published; return `<i title="${l}" style="display:inline-block;width:6px;height:6px;border-radius:50%;background:${c};flex:none"></i>`; };
const CH = { feishu: '飞书', wecom: '企微', email: '邮件', meeting: '会议', ticket: '工单' };
const fmt = (t) => { const d = new Date(t); return t && !Number.isNaN(d.getTime()) ? d.toLocaleString('zh-CN', { hour12: false }) : esc(t || '—'); };
const sections = (state) => state.project?.prd?.sections || [];
const activeOf = (state) => { const ss = sections(state), id = state.activeTraceSectionId || state.activePrdBlockId; return ss.find((s) => s.id === id) || ss[0] || null; };
const evCount = (state, s) => (state.project?.evidence || []).filter((e) => (e.linkedBlockIds || []).includes(s.id) || (s.evidenceIds || []).includes(e.id)).length;
const isBlocked = (s) => s.status === 'blocked' || s.draft?.gateResult?.passed === false;

const STYLE = `<style>
.ox-rq-shell{position:relative;display:grid;grid-template-columns:228px minmax(0,1fr) 340px;height:100%;min-height:0}
.ox-rq-shell.is-collapsed{grid-template-columns:228px minmax(0,1fr)}
.ox-tether{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:5;overflow:visible}
.ox-rq-left{border-right:1px solid var(--ox-line,#2a2f38);overflow:auto;padding:12px 10px;min-height:0}
.ox-rq-ltabs{display:flex;gap:4px;margin-bottom:10px}.ox-rq-ltabs button{flex:1}
.ox-rq-grp{font-size:11px;opacity:.6;margin:10px 4px 4px;cursor:pointer;user-select:none}
.ox-rq-item{display:flex;align-items:center;gap:8px;width:100%;text-align:left;background:none;border:0;color:inherit;padding:5px 6px;border-radius:6px;font-size:12.5px;cursor:pointer}
.ox-rq-item:hover,.ox-rq-item.is-on{background:rgba(127,127,127,.12)}
.ox-rq-ev{display:block;width:100%;text-align:left;background:none;border:0;border-bottom:1px solid var(--ox-line,#2a2f38);color:inherit;padding:8px 4px;cursor:pointer;font-size:12px}
.ox-rq-center{overflow:auto;min-height:0}
.ox-prd{max-width:760px;margin:0 auto;padding:28px 36px 120px}
.ox-prd-head{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap;margin-bottom:24px}
.ox-prd-head h1{font-size:22px;margin:0;font-weight:600;letter-spacing:.01em}
.ox-prd-block{padding:18px 20px;margin:0 -20px 10px;border-radius:10px;border:1px solid transparent;transition:background .3s,border-color .3s}
.ox-prd-block.is-focus{border-color:var(--ox-signal,#7cf);background:rgba(124,204,255,.04)}
.ox-prd-block.is-flash{animation:oxFlash 1.4s ease}@keyframes oxFlash{0%{background:rgba(124,204,255,.22)}100%{background:transparent}}
.ox-prd-block h3{margin:4px 0 8px;font-size:16px;font-weight:600}.ox-prd-body{line-height:1.75;font-size:14px;opacity:.9}
.ox-prd-acc{list-style:none;padding:0;margin:10px 0 0;font-size:13px}.ox-prd-acc li:before{content:'☐ ';opacity:.5}
.ox-prd-tools{display:flex;gap:6px;margin-top:10px;opacity:.55}.ox-prd-block:hover .ox-prd-tools{opacity:1}
.ox-prd-edit{display:grid;gap:8px;margin-top:8px}.ox-prd-edit textarea{min-height:90px;resize:vertical}
.ox-prd-draft{margin-top:12px;padding:10px 12px;border-radius:8px;background:rgba(224,164,58,.08);border-left:2px solid #e0a43a;font-size:12.5px}
.ox-prd-draft.is-blocked{background:rgba(229,83,75,.08);border-left-color:#e5534b}
.ox-prd-draft ul{margin:6px 0;padding-left:18px}.ox-rq-acts{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}
</style>`;

function renderLeft(state, act) {
  const tab = (k, l) => `<button class="ox-btn ox-btn--sm ${leftTab === k ? '' : 'ox-btn--quiet'}" data-rq-ltab="${k}">${l}</button>`;
  let body = '';
  if (leftTab === 'toc') {
    const groups = new Map();
    sections(state).forEach((s) => { const g = s.group || '未分组'; if (!groups.has(g)) groups.set(g, []); groups.get(g).push(s); });
    body = [...groups].map(([g, list]) => {
      const shut = local.collapsedGroups.has(g);
      return `<div class="ox-rq-grp" data-rq-grp="${esc(g)}">${shut ? '▸' : '▾'} ${esc(g)} · ${list.length}</div>` + (shut ? '' : list.map((s) =>
        `<button class="ox-rq-item ${act?.id === s.id ? 'is-on' : ''}" data-rq-goto="${esc(s.id)}">${dot(s.draft && !isBlocked(s) ? 'draft' : isBlocked(s) ? 'blocked' : s.status)}<span class="ox-mono ox-micro">${esc(s.code)}</span><span>${esc(s.title)}</span></button>`).join(''));
    }).join('');
  } else {
    const codeOf = (id) => sections(state).find((s) => s.id === id)?.code || id;
    body = (state.project?.evidence || []).map((e) => { const bid = (e.linkedBlockIds || [])[0];
      return `<button class="ox-rq-ev" ${bid ? `data-rq-ev="${esc(bid)}"` : ''}><span class="ox-badge">${esc(e.channelLabel || CH[e.channelType] || e.channelType || '渠道')}</span> <span class="ox-micro ox-mono">${fmt(e.receivedAt || e.at)}</span>
        <div class="ox-micro" style="margin-top:4px">${esc(e.author || '—')}${bid ? ` <span class="ox-mono">→ §${esc(codeOf(bid))}</span>` : ''}</div>
        <div style="margin-top:4px;opacity:.8">${esc(e.title || e.summary || e.text || '').slice(0, 80)}</div></button>`; }).join('') || '<div class="ox-micro">暂无来源</div>';
  }
  return `<aside class="ox-rq-left"><div class="ox-rq-ltabs">${tab('toc', 'PRD 目录')}${tab('ev', '源台账')}</div>${body}</aside>`;
}

function renderDraftBar(s) {
  if (!s.draft) return '';
  const blocked = isBlocked(s), id = esc(s.id);
  const conflicts = s.draft.gateResult?.conflicts || s.draft.gateResult?.issues || [];
  const list = blocked && conflicts.length ? `<ul>${conflicts.map((c) => `<li>${esc(c.message || c.reason || c.title || c)}</li>`).join('')}</ul>` : '';
  const acts = blocked
    ? `<button class="ox-btn ox-btn--sm" data-rq-adopt="${id}">✦ 一键采纳建议修改并提交</button><button class="ox-btn ox-btn--line ox-btn--sm" data-rq-force="${id}">修订本体并放行</button>`
    : `<button class="ox-btn ox-btn--sm" data-rq-submit="${id}">过本体门禁提交</button>`;
  return `<div class="ox-prd-draft ${blocked ? 'is-blocked' : ''}"><b>${blocked ? '门禁阻断' : '草稿待提交'}</b> · ${esc(s.draft.title || s.title)}${list}
    <div class="ox-rq-acts">${acts}<button class="ox-btn ox-btn--quiet ox-btn--sm" data-rq-discard="${id}">放弃</button></div></div>`;
}

function renderBlock(state, s, act) {
  const id = esc(s.id), cls = `${act?.id === s.id ? ' is-focus' : ''}${state.highlightPrdBlockId === s.id ? ' is-flash' : ''}`;
  const editing = local.editingId === s.id;
  const main = editing ? `<div class="ox-prd-edit">
      <input class="ox-input" id="ox-ed-title" value="${esc(local.draftTitle)}" placeholder="标题">
      <textarea class="ox-input" id="ox-ed-body" placeholder="正文">${esc(local.draftBody)}</textarea>
      <textarea class="ox-input" id="ox-ed-acc" placeholder="验收标准（每行一条）" style="min-height:60px">${esc(local.draftAcc)}</textarea>
      <input class="ox-input" id="ox-ed-why" value="${esc(local.draftWhy)}" placeholder="修改原因">
      <div class="ox-rq-acts"><button class="ox-btn ox-btn--sm" data-rq-save="${id}">保存草稿</button><button class="ox-btn ox-btn--quiet ox-btn--sm" data-rq-cancel>取消</button></div></div>`
    : `<h3>${esc(s.title)}</h3><div class="ox-prd-body">${prose(s.body)}</div>
      ${(s.acceptance || []).length ? `<ul class="ox-prd-acc">${s.acceptance.map((a) => `<li>${esc(a.text ?? a)}</li>`).join('')}</ul>` : ''}
      <div class="ox-prd-tools"><button class="ox-btn ox-btn--quiet ox-btn--sm" data-rq-edit="${id}">✎ 编辑</button><button class="ox-btn ox-btn--quiet ox-btn--sm" data-rq-trace="${id}">↗ 溯源(${evCount(state, s)})</button></div>`;
  return `<section class="ox-prd-block${cls}" data-section-id="${id}"><span class="ox-mono ox-micro">§${esc(s.code)}</span>${main}${renderDraftBar(s)}</section>`;
}

export function renderRequirements(state) {
  if (state.activeTraceSectionId) { local.rightCollapsed = false; local.rightTab = 'trace'; }
  const prd = state.project?.prd || {}, ss = sections(state), act = activeOf(state);
  return `${STYLE}<div class="ox-rq-shell ${local.rightCollapsed ? 'is-collapsed' : ''}"><svg class="ox-tether" id="ox-rq-tether"></svg>
    ${renderLeft(state, act)}
    <main class="ox-rq-center"><article class="ox-prd"><header class="ox-prd-head"><h1>${esc(prd.title || 'PRD')}</h1>
      <span class="ox-micro ox-mono">${esc(prd.version || 'v1')} · ${ss.length} 节</span>
      <span style="margin-left:auto;display:flex;gap:6px"><button class="ox-btn ox-btn--quiet ox-btn--sm" data-rq-evolve>⚡ 演练 v2 演化</button>
      ${local.rightCollapsed ? '<button class="ox-btn ox-btn--line ox-btn--sm" data-rq-open>◈ 助手</button>' : ''}</span></header>
      ${ss.map((s) => renderBlock(state, s, act)).join('') || '<p class="ox-micro">暂无章节</p>'}</article></main>
    ${local.rightCollapsed ? '' : renderReqRightPanel(state, local, act, esc)}</div>`;
}

export function bindRequirements(root, ctx) {
  const { state, api, render, showToast } = ctx;
  const pid = encodeURIComponent(state.project?.id || '');
  const $ = (s) => root.querySelector(s);
  const on = (sel, fn) => root.querySelectorAll(sel).forEach((el) => el.addEventListener('click', (e) => fn(el, e)));
  const sec = (id) => sections(state).find((s) => s.id === id);
  const call = async (method, path, body) => {
    try {
      const r = await api(`/api/projects/${pid}${path}`, { method, body });
      if (r?.project) Object.assign(state.project, r.project); else await ctx.refreshProject?.();
      return r || {};
    } catch (err) { showToast?.(`请求失败：${err?.message || err}`); return null; }
  };
  const blk = (id) => `/prd/blocks/${encodeURIComponent(id)}`;
  const ensureLineage = async (blockId) => {
    if (!blockId || local.lineageCache[blockId]) return;
    try { const res = await api(`/api/projects/${pid}/lineage?blockId=${encodeURIComponent(blockId)}`); local.lineageCache[blockId] = res.lineage || res; render(); }
    catch (err) { showToast?.(`溯源加载失败：${err?.message || err}`); }
  };
  const focus = (id, trace) => {
    state.activePrdBlockId = id;
    if (trace) { state.activeTraceSectionId = id; local.rightCollapsed = false; local.rightTab = 'trace'; ensureLineage(id); }
    render();
    requestAnimationFrame(() => document.querySelector(`.ox-prd-block[data-section-id="${CSS.escape(id)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }));
  };

  on('[data-rq-ltab]', (el) => { leftTab = el.dataset.rqLtab; render(); });
  on('[data-rq-grp]', (el) => { const g = el.dataset.rqGrp; local.collapsedGroups.has(g) ? local.collapsedGroups.delete(g) : local.collapsedGroups.add(g); render(); });
  on('[data-rq-goto]', (el) => focus(el.dataset.rqGoto, false));
  on('[data-rq-ev]', (el) => focus(el.dataset.rqEv, true));
  on('[data-rq-trace]', (el) => focus(el.dataset.rqTrace, true));
  on('[data-rq-open]', () => { local.rightCollapsed = false; render(); });
  on('[data-rq-evolve]', async () => { if (await call('POST', '/prd/evolve-demo')) { showToast?.('已演练 v2 演化'); render(); } });
  on('[data-rq-edit]', (el) => {
    const s = sec(el.dataset.rqEdit); if (!s) return;
    const d = s.draft || s;
    Object.assign(local, { editingId: s.id, draftTitle: d.title || '', draftBody: d.body || '', draftAcc: (d.acceptance || []).map((a) => a.text ?? a).join('\n'), draftWhy: d.why || '' });
    render();
  });
  on('[data-rq-cancel]', () => { local.editingId = null; render(); });
  on('[data-rq-save]', async (el) => {
    const body = { title: $('#ox-ed-title')?.value || '', body: $('#ox-ed-body')?.value || '', acceptance: ($('#ox-ed-acc')?.value || '').split('\n').map((x) => x.trim()).filter(Boolean), why: $('#ox-ed-why')?.value || '' };
    if (await call('PUT', `${blk(el.dataset.rqSave)}/draft`, body)) { local.editingId = null; showToast?.('草稿已保存'); render(); }
  });
  const submit = async (id, extra = {}) => {
    const r = await call('POST', `${blk(id)}/submit-draft`, extra);
    if (r) { showToast?.(r.gateResult?.passed === false ? '门禁未通过' : '已提交'); render(); }
  };
  on('[data-rq-submit]', (el) => submit(el.dataset.rqSubmit));
  on('[data-rq-force]', (el) => submit(el.dataset.rqForce, { forceOverride: true }));
  on('[data-rq-discard]', async (el) => { if (await call('DELETE', `${blk(el.dataset.rqDiscard)}/draft`)) render(); });
  on('[data-rq-adopt]', async (el) => {
    const s = sec(el.dataset.rqAdopt), sug = s?.draft?.gateResult?.suggestedDraft || s?.draft?.suggestedDraft;
    if (!sug) { showToast?.('暂无建议修改'); return; }
    if (await call('PUT', `${blk(s.id)}/draft`, sug)) await submit(s.id);
  });

  const act = activeOf(state);
  if (!local.rightCollapsed) bindReqRightPanel(root, ctx, local, act, ensureLineage);
  if (local.rightTab === 'trace' && act) ensureLineage(act.id);

  // Tether: active block's ↗ button → right panel header target.
  const svg = $('#ox-rq-tether'), center = $('.ox-rq-center'), shell = $('.ox-rq-shell'), stage = document.getElementById('ox-stage');
  const draw = () => {
    if (!svg || !shell) return;
    svg.innerHTML = '';
    const id = state.activeTraceSectionId || state.activePrdBlockId;
    if (local.rightTab !== 'trace' || local.rightCollapsed || !id) return;
    const a = root.querySelector(`.ox-prd-block[data-section-id="${CSS.escape(id)}"] [data-rq-trace]`), b = $('#ox-tether-target');
    if (!a || !b) return;
    const S = shell.getBoundingClientRect(), A = a.getBoundingClientRect(), B = b.getBoundingClientRect();
    const V = (stage || center)?.getBoundingClientRect() || { top: 0, bottom: window.innerHeight };
    if (A.bottom < V.top - 40 || A.top > V.bottom + 40) return;
    const x1 = A.right - S.left + 4, y1 = A.top + A.height / 2 - S.top, x2 = B.left + B.width / 2 - S.left, y2 = B.top + B.height / 2 - S.top, dx = Math.max(60, (x2 - x1) * 0.5);
    svg.innerHTML = `<defs><filter id="oxGlow" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="2.5" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter></defs>
      <path d="M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}" fill="none" stroke="var(--ox-signal,#7cf)" stroke-width="1.5" stroke-linecap="round" filter="url(#oxGlow)" opacity=".9"/>
      <circle cx="${x1}" cy="${y1}" r="3.5" fill="var(--ox-signal,#7cf)" filter="url(#oxGlow)"/><circle cx="${x2}" cy="${y2}" r="3.5" fill="var(--ox-signal,#7cf)" filter="url(#oxGlow)"/>`;
  };
  let raf = 0;
  const schedule = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(draw); };
  center?.addEventListener('scroll', schedule, { passive: true });
  offResize?.();
  stage?.addEventListener('scroll', schedule, { passive: true });
  window.addEventListener('resize', schedule);
  offResize = () => { window.removeEventListener('resize', schedule); stage?.removeEventListener('scroll', schedule); };
  schedule();
  setTimeout(schedule, 320);
}
