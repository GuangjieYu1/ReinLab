// Shared state, API client and small helpers for every plate.
export const S = { health: null, projects: [], project: null, budget: null, face: '01', params: {} };

let renderFn = () => {};
export const setRenderer = (fn) => { renderFn = fn; };
export const rerender = () => renderFn();

export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export async function api(path, { method = 'GET', body } = {}) {
  const init = { method, headers: {} };
  if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
  const r = await fetch(path, init);
  let j = null;
  try { j = await r.json(); } catch { /* non-JSON body */ }
  if (!r.ok) throw new Error(j?.message || `HTTP ${r.status}`);
  if (j?.budget) S.budget = j.budget;
  return j;
}
export const pid = () => S.project?.id || '';
export const papi = (sub, opts) => api(`/api/projects/${encodeURIComponent(pid())}${sub}`, opts);

/** Apply a mutation response (project + budget) and repaint the current plate. */
export function commit(j) {
  if (j?.project) S.project = j.project;
  if (j?.budget) S.budget = j.budget;
  rerender();
  return j;
}

/** Run an async action bound to a button: busy state, error toast, restore. */
export async function act(el, label, fn) {
  if (el?.dataset.busy) return undefined;
  const prev = el ? el.innerHTML : '';
  if (el) {
    el.dataset.busy = '1';
    el.disabled = true;
    el.classList.add('is-busy');
    if (label) el.innerHTML = `<span class="spin"></span>${esc(label)}`;
  }
  try { return await fn(); }
  catch (e) { toast(e.message || String(e), 'bad'); return undefined; }
  finally {
    if (el && el.isConnected) { el.disabled = false; delete el.dataset.busy; el.classList.remove('is-busy'); el.innerHTML = prev; }
  }
}

export function toast(msg, tone = '') {
  const host = $('#toasts');
  if (!host) return;
  const t = document.createElement('div');
  t.className = `toast ${tone}`;
  t.textContent = msg;
  host.append(t);
  setTimeout(() => t.classList.add('out'), 3800);
  setTimeout(() => t.remove(), 4300);
}

export function go(face, params = {}) {
  const clean = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== ''));
  const q = new URLSearchParams(clean).toString();
  const next = `#/${face}${q ? `?${q}` : ''}`;
  if (location.hash === next) rerender(); else location.hash = next;
}
export function parseHash() {
  const h = location.hash.replace(/^#\/?/, '');
  const [f, q] = h.split('?');
  return { face: f || '01', params: Object.fromEntries(new URLSearchParams(q || '')) };
}

/** Delegated click handling: elements carry data-act="name". */
export function bind(root, acts) {
  root.onclick = (e) => {
    const el = e.target.closest('[data-act]');
    if (!el || !root.contains(el)) return;
    const fn = acts[el.dataset.act];
    if (fn) { e.preventDefault(); fn(el, e); }
  };
}

/** Preserve scroll offsets of [data-scroll="key"] containers across a repaint. */
export function keepScroll(root, paint) {
  const saved = {};
  $$('[data-scroll]', root).forEach((n) => { saved[n.dataset.scroll] = n.scrollTop; });
  paint();
  $$('[data-scroll]', root).forEach((n) => { if (saved[n.dataset.scroll] != null) n.scrollTop = saved[n.dataset.scroll]; });
}

export const yuan = (c) => (c == null || Number.isNaN(Number(c)) ? '—' : `¥${(Number(c) / 100).toFixed(2)}`);
export function hhmm(iso) {
  if (!iso) return '';
  const d = new Date(String(iso).includes('T') ? iso : String(iso).replace(' ', 'T'));
  if (Number.isNaN(d.getTime())) return String(iso);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
export const dossierNo = (id) => `X—${String(id || '').replace(/^eng2_/, '').slice(0, 4).toUpperCase()}`;

export const repoById = (id) => (S.project?.repos || []).find((r) => r.id === id);
export const repoByName = (n) => (S.project?.repos || []).find((r) => r.name === n || r.id === n);
export const section = (id) => (S.project?.prd?.sections || []).find((s) => s.id === id);
export const card = (id) => (S.project?.kanban?.cards || []).find((c) => c.id === id);

export function parseRef(ref) {
  const m = String(ref || '').match(/^repo:\/\/([^/]+)\/([^#\s]+)(?:#L(\d+)(?:-L(\d+))?)?/);
  if (!m) return null;
  return { repoName: m[1], path: m[2], start: m[3] ? Number(m[3]) : 0, end: m[4] ? Number(m[4]) : (m[3] ? Number(m[3]) : 0) };
}
export function refLabel(ref) {
  const r = parseRef(ref);
  if (!r) return String(ref);
  const base = r.path.split('/').pop();
  return `${r.repoName}/${base}${r.start ? `:${r.start}${r.end && r.end !== r.start ? `–${r.end}` : ''}` : ''}`;
}
export const citeBtn = (ref) => `<button class="cite" data-cite="${esc(ref)}" title="${esc(ref)}"><i>⌖</i>${esc(refLabel(ref))}</button>`;
