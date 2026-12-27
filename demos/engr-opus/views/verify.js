// 04 验收 · Verify — real-surface live stage (admin / mall / store / supplier iframes) + live API traffic + PGlite row diff.
// The iframe is only rebuilt on surface/device change; polling, tabs and PGlite runs repaint the side panel in place.
const local = { tab: null, url: null, device: null, traffic: null, tErr: '', auto: true, poll: null, open: new Set(), note: '',
  sid: null, frame: 0, timer: null, sql: false, busy: false, pid: undefined, adding: false };
const COLS = { status: '状态', balance_cents: '钱包余额', final_cents: '实付金额', amount_cents: '金额', total_cents: '订单总额',
  discount_cents: '优惠金额', frozen_cents: '冻结金额', order_id: '订单号', user_id: '用户', event_type: '事件类型',
  actor: '操作人', created_at: '创建时间', updated_at: '更新时间', payload: '附加信息', id: 'ID' };
const TABLES = { orders: '订单', wallet_accounts: '钱包账户', audit_events: '审计事件' };
const OPS = { INSERT: ['新增', 'ins'], UPDATE: ['变更', 'upd'], DELETE: ['删除', 'del'] };
const VERDICT = { PASS: ['PASS', 'ok', ''], EXPECTED_FAIL: ['EXPECTED_FAIL', 'warn', '需求已演化·预期失效'],
  UNEXPECTED_PASS: ['UNEXPECTED_PASS', 'warn', '旧用例意外通过'], FAIL: ['FAIL', 'bad', ''] };

const e = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const val = (k, v) => v == null ? '∅' : /_cents$/.test(k) && Number.isFinite(+v) ? `¥${(+v / 100).toFixed(2)}`
  : typeof v === 'object' ? Object.entries(v).map(([a, b]) => `${a}: ${typeof b === 'object' ? '…' : b}`).join('，') : String(v);
const scenarios = (st) => st.project?.verify?.scenarios || [];
function current(st) {
  const ss = scenarios(st);
  const s = ss.find((x) => x.id === local.sid) || ss[0] || null;
  if (s) local.sid = s.id;
  const frames = s?.lastRun?.frames || [];
  if (local.frame >= frames.length) local.frame = Math.max(0, frames.length - 1);
  return { s, run: s?.lastRun || null, frames, f: frames[local.frame] || null };
}
// Project scoping: any switch of project drops every per-project view state so nothing leaks across projects.
function scope(st) {
  const pid = st.project?.id;
  if (pid === local.pid) return;
  local.pid = pid; local.url = null; local.device = null; local.tab = null; local.adding = false;
  local.sid = null; local.frame = 0; local.open.clear(); local.note = '';
}
function surfaces(st) {
  const p = st.project || {}; const list = [...(p.verifySurfaces || [])];
  if (!list.some((x) => x.kind === 'sandbox') && scenarios(st).length > 0) list.push({ id: 'sandbox', kind: 'sandbox', label: 'PGlite 沙箱', sub: '隔离库回放', badge: 'SANDBOX',
    device: p.verify.deviceMode === 'desktop' ? 'desktop' : 'mobile', url: p.verify.targetUrl || `/sandbox-app/${encodeURIComponent(p.id)}` });
  return list;
}
const isReal = (s) => s && s.kind !== 'sandbox';
function active(st) {
  scope(st);
  const ss = surfaces(st);
  const s = ss.find((x) => x.id === st.activeSurfaceId) || ss[0] || null;
  if (s) st.activeSurfaceId = s.id;
  const device = local.device || s?.device || (/mall|h5|mobile/i.test(`${s?.id} ${s?.kind}`) ? 'mobile' : 'desktop');
  const tab = local.tab || (ss.some(isReal) ? 'live' : 'pg');
  return { ss, s, device, tab, url: local.url ?? s?.url ?? '' };
}

const CSS = `<style>
.vf{display:grid;grid-template-rows:auto auto minmax(0,1fr);height:100%;min-height:0;overflow:hidden;font:13px/1.45 var(--ox-f-ui);color:var(--ox-fg);background:var(--ox-bg)}
.vf-sf{display:flex;gap:6px;padding:10px 14px 0;overflow-x:auto;scrollbar-width:none;align-items:stretch}
.vf-tab{position:relative}.vf-x{position:absolute;top:2px;right:4px;font:12px/1 var(--ox-f-ui);color:var(--ox-fg-4);padding:1px 3px;border-radius:3px;opacity:.55}
.vf-tab.cu{padding-right:22px}.vf-x:hover{opacity:1;color:#DC2626;background:rgba(220,38,38,.1)}.vf-tab.on .vf-x{color:#bbb}
.vf-addb{flex:none;margin-left:auto;align-self:center;height:30px;padding:0 12px;border-radius:var(--ox-r-sm);border:1px dashed var(--ox-fg-4);background:var(--ox-bg);color:var(--ox-fg-2);font-weight:600;font-size:12px;cursor:pointer;white-space:nowrap}
.vf-addb:hover,.vf-addb.on{border-style:solid;border-color:var(--ox-carbon);color:var(--ox-fg)}
.vf-add{display:flex;gap:6px;align-items:center;padding:8px 14px 0}.vf-add:empty{display:none}
.vf-add input,.vf-add select{height:28px;padding:0 9px;border-radius:var(--ox-r-sm);border:1px solid var(--ox-rule);background:var(--ox-surface);color:inherit;font-size:12px}
.vf-add input[data-vf-al]{width:160px}.vf-add input[data-vf-au]{flex:1;min-width:0;font-family:var(--ox-f-mono)}.vf-add .ox-btn{height:28px;padding:0 10px;font-size:12px;flex:none}
.vf-ctx{flex:none;font:10.5px var(--ox-f-mono);padding:3px 9px;border-radius:99px;background:var(--ox-sunken);color:var(--ox-fg-2);white-space:nowrap;max-width:280px;overflow:hidden;text-overflow:ellipsis}
.vf-tab{flex:none;display:flex;flex-direction:column;align-items:flex-start;gap:1px;padding:7px 12px;border-radius:var(--ox-r-sm);border:1px solid var(--ox-rule);background:var(--ox-surface);color:var(--ox-fg-2);cursor:pointer;text-align:left}
.vf-tab b{font-weight:600;font-size:12.5px;display:flex;gap:6px;align-items:center}.vf-tab small{font:10px var(--ox-f-mono);color:var(--ox-fg-4);letter-spacing:.04em}
.vf-tab.on{background:var(--ox-carbon);border-color:var(--ox-carbon);color:#fff}.vf-tab.on small{color:var(--ox-lime)}
.vf-ub{display:flex;align-items:center;gap:6px;padding:8px 14px;border-bottom:1px solid var(--ox-rule)}
.vf-ub input{flex:1;min-width:0;padding:6px 10px;border-radius:var(--ox-r-sm);border:1px solid var(--ox-rule);background:var(--ox-surface);color:inherit;font:12px var(--ox-f-mono)}
.vf-main{display:grid;grid-template-columns:minmax(0,1fr) 400px;min-height:0}
.vf-stage{min-height:0;display:flex;align-items:center;justify-content:center;padding:16px;background:radial-gradient(120% 80% at 50% 0,#1c1d21,var(--ox-carbon));overflow:hidden}
.vf-win{width:100%;height:100%;display:flex;flex-direction:column;border-radius:12px;overflow:hidden;background:#fff;box-shadow:0 0 0 1px #2e3035,0 30px 60px -20px #000}
.vf-chrome{flex:none;display:flex;align-items:center;gap:10px;height:34px;padding:0 12px;background:#1b1c20;color:#9e9b95;font:11px var(--ox-f-mono)}
.vf-tl{display:flex;gap:6px}.vf-tl i{width:10px;height:10px;border-radius:50%;background:#3a3b40}.vf-tl i:nth-child(1){background:#ff5f57}.vf-tl i:nth-child(2){background:#febc2e}.vf-tl i:nth-child(3){background:#28c840}
.vf-addr{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:3px 10px;border-radius:6px;background:#26272c;color:#d4d2cd}
.vf-live{display:flex;align-items:center;gap:5px;color:#5fd39a;font-weight:600;letter-spacing:.05em}.vf-live.sb{color:var(--ox-orange-hi)}
.vf-live:before{content:'';width:7px;height:7px;border-radius:50%;background:currentColor;box-shadow:0 0 0 0 currentColor;animation:vfpulse 1.6s infinite}
@keyframes vfpulse{70%{box-shadow:0 0 0 6px transparent}}
.vf-phone{width:410px;height:min(100%,864px);padding:10px;border-radius:52px;background:#0a0a0b;box-shadow:0 0 0 1px #2e3035,0 30px 60px -20px #000;display:flex;flex-direction:column}
.vf-phone .vf-scr{border-radius:42px;overflow:hidden;display:flex;flex-direction:column}
.vf-sbar{flex:none;height:36px;display:flex;align-items:center;justify-content:space-between;padding:0 26px;background:#fff;color:#111;font:600 12px var(--ox-f-ui)}
.vf-scr{position:relative;flex:1;min-height:0;background:#fff}.vf-scr iframe{flex:1;width:100%;height:100%;border:0;display:block;min-height:0}
.vf-ret{position:absolute;z-index:2;pointer-events:none;border:2px solid var(--ox-lime);border-radius:6px;box-shadow:0 0 0 3px rgba(194,246,58,.25),0 0 18px rgba(194,246,58,.6)}
.vf-ret.warn{border-color:#f59e0b}.vf-ret.fail{border-color:#DC2626}
.vf-side{min-height:0;display:flex;flex-direction:column;background:var(--ox-surface);border-left:1px solid var(--ox-rule)}
.vf-st{flex:none;display:grid;grid-template-columns:1fr 1fr;border-bottom:1px solid var(--ox-rule)}
.vf-st button{padding:11px 0;border:0;background:none;color:var(--ox-fg-3);font-weight:600;cursor:pointer;border-bottom:2px solid transparent}
.vf-st button.on{color:var(--ox-fg);border-bottom-color:var(--ox-orange)}
.vf-hd{flex:none;display:flex;align-items:center;gap:6px;flex-wrap:nowrap;padding:8px 12px;border-bottom:1px solid var(--ox-rule-2);overflow:hidden}
.vf-hd .ox-btn{height:28px;padding:0 9px;font-size:12px;flex:none}
.vf-hd select{flex:1;min-width:0;padding:6px 8px;border-radius:var(--ox-r-sm);border:1px solid var(--ox-rule);background:var(--ox-bg);color:inherit}
.vf-sp{flex:1}.vf-pill{font:10.5px var(--ox-f-mono);padding:2px 7px;border-radius:99px;background:var(--ox-sunken);color:var(--ox-fg-3);white-space:nowrap;flex:none}
.vf-tg{display:flex;align-items:center;gap:4px;font-size:11.5px;color:var(--ox-fg-3);cursor:pointer;white-space:nowrap;flex:none}
.vf-body{flex:1;min-height:0;overflow:auto;padding:12px 14px;display:flex;flex-direction:column;gap:8px}
.vf-req{flex:0 0 auto;border:1px solid var(--ox-rule);border-radius:var(--ox-r-sm);background:var(--ox-bg)}
.vf-rh{display:flex;align-items:center;gap:7px;padding:8px 10px;cursor:pointer}.vf-rh code{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:11.5px var(--ox-f-mono)}
.vf-m{flex:none;font:700 10px var(--ox-f-mono);padding:2px 6px;border-radius:4px;background:#e0e7ff;color:#3730a3}.vf-m.POST,.vf-m.PUT{background:#ffedd5;color:#B45309}.vf-m.DELETE{background:#fee2e2;color:#DC2626}
.vf-c{flex:none;font:700 10.5px var(--ox-f-mono);padding:2px 7px;border-radius:99px}.vf-c.s2{background:#d1fae5;color:#047857}.vf-c.s3{background:var(--ox-sunken);color:var(--ox-fg-3)}.vf-c.s4{background:#fef3c7;color:#B45309}.vf-c.s5{background:#fee2e2;color:#DC2626}
.vf-ms{flex:none;font:10.5px var(--ox-f-mono);color:var(--ox-fg-4)}
.vf-pre{margin:0 10px 10px;font:11px/1.5 var(--ox-f-mono);white-space:pre-wrap;word-break:break-all;background:var(--ox-sunken);padding:8px;border-radius:6px;max-height:240px;overflow:auto}
.vf-empty{color:var(--ox-fg-4);text-align:center;padding:36px 0}
.vf-ft{flex:none;padding:12px 14px;border-top:1px solid var(--ox-rule);background:var(--ox-bg);display:flex;flex-direction:column;gap:8px}
.vf-ft input{padding:7px 10px;border-radius:var(--ox-r-sm);border:1px solid var(--ox-rule);background:var(--ox-surface);color:inherit}
.vf-ft div{display:grid;grid-template-columns:1fr 1.4fr;gap:8px}
.vf-ok{background:#047857!important;border-color:#047857!important;color:#fff!important}.vf-bad{color:#DC2626!important;border-color:rgba(220,38,38,.4)!important}
.vf-card{border:1px solid var(--ox-rule);border-radius:var(--ox-r-sm);padding:9px 11px;background:var(--ox-bg)}
.vf-ch{display:flex;align-items:center;gap:8px;margin-bottom:5px;font-weight:600}.vf-ch small{margin-left:auto;font:11px var(--ox-f-mono);color:var(--ox-fg-4)}
.vf-op{font-size:11px;padding:2px 7px;border-radius:4px;font-weight:700}.vf-op.ins{background:#d1fae5;color:#047857}.vf-op.upd{background:#fef3c7;color:#B45309}.vf-op.del{background:#fee2e2;color:#DC2626}
.vf-row{display:grid;grid-template-columns:84px 1fr;gap:8px;padding:2px 0;font-size:12.5px}.vf-row span:first-child{color:var(--ox-fg-3)}
.vf-old{text-decoration:line-through;color:#DC2626;margin-right:6px}.vf-new{color:#047857;font-weight:700}
.vf-scrub{display:flex;align-items:center;gap:6px;width:100%}.vf-scrub input{flex:1;accent-color:var(--ox-orange)}
.vf-cap{width:100%;font:600 11.5px var(--ox-f-mono);color:var(--ox-fg-2)}.vf-cap b{color:var(--ox-orange-ink);margin-right:6px}
.vf-v{font:700 11px var(--ox-f-mono);padding:3px 9px;border-radius:4px}.vf-v.ok{background:#d1fae5;color:#047857}.vf-v.warn{background:#fef3c7;color:#B45309}.vf-v.bad{background:#fee2e2;color:#DC2626}
.vf-sec{font:600 11px var(--ox-f-mono);color:var(--ox-fg-3);letter-spacing:.05em;margin-top:4px}
</style>`;

function stageHTML(st) {
  const { s, device, url, tab } = active(st);
  if (!s) return `<div class="vf-empty">暂无可验收的真实界面（verifySurfaces 为空）</div>`;
  const real = isReal(s);
  const f = !real && tab === 'pg' ? current(st).f : null;
  const badge = `<span class="vf-live ${real ? '' : 'sb'}">${e(s.badge || (real ? 'REAL' : 'SANDBOX'))}</span>`;
  const frame = `<iframe src="${e(url)}" title="${e(s.label)}" data-vf-frame></iframe>${retHTML(f, device === 'mobile')}`;
  if (device === 'mobile') return `<div class="vf-phone"><div class="vf-scr"><div class="vf-sbar"><span>9:41</span>${badge}<span>5G ▮</span></div>${frame}</div></div>`;
  return `<div class="vf-win"><div class="vf-chrome"><span class="vf-tl"><i></i><i></i><i></i></span><span class="vf-addr">${e(url)}</span>${badge}</div><div class="vf-scr">${frame}</div></div>`;
}
function retHTML(f, phone) {
  const c = f?.coord; if (!c) return '';
  const frac = [c.x, c.y, c.w, c.h].every((n) => +n <= 1);
  const [W, H] = frac ? [1, 1] : phone ? [375, 812] : [1280, 800];
  const p = (n, d) => `${((+n || 0) / d * 100).toFixed(2)}%`;
  return `<div class="vf-ret ${e(f.status)}" style="left:${p(c.x, W)};top:${p(c.y, H)};width:${p(c.w, W)};height:${p(c.h, H)}"></div>`;
}
function reqHTML(it) {
  const st = +it.status || 0; const cls = `s${Math.min(5, Math.max(2, Math.floor(st / 100)))}`;
  const open = local.open.has(it.id); const t = it.at ? new Date(it.at).toLocaleTimeString() : '';
  const pv = typeof it.preview === 'string' ? (() => { try { return JSON.stringify(JSON.parse(it.preview), null, 2); } catch { return it.preview; } })()
    : JSON.stringify(it.preview ?? null, null, 2);
  return `<div class="vf-req"><div class="vf-rh" data-act="req" data-id="${e(it.id)}"><span class="vf-m ${e(it.method)}">${e(it.method)}</span>
    <span class="vf-c ${cls}">${e(it.status ?? '—')}</span><code title="${e(it.path)}">${e(it.path)}</code><span class="vf-ms">${e(it.ms ?? '?')}ms</span></div>
    ${open ? `<div class="vf-sec" style="padding:0 10px 4px">${e(it.surface || '')} · ${e(t)}</div><pre class="vf-pre">${e(pv)}</pre>` : ''}</div>`;
}
function liveHTML() {
  const tr = local.traffic; const items = tr?.items || [];
  return `<div class="vf-hd"><span class="vf-pill">${e(tr?.upstream || 'upstream —')}</span>${tr?.worktreeAdminLive ? '<span class="vf-pill" style="color:#047857">WORKTREE LIVE</span>' : ''}
    <span class="vf-sp"></span><label class="vf-tg"><input type="checkbox" data-act="auto" ${local.auto ? 'checked' : ''}>自动监听</label>
    <button class="ox-btn" data-act="tfetch">刷新</button><button class="ox-btn" data-act="tclear">清空</button></div>
  <div class="vf-body">${local.tErr ? `<div class="vf-empty">读取失败：${e(local.tErr)}</div>` : !tr ? '<div class="vf-empty">加载中…</div>'
    : items.length ? items.slice().reverse().map(reqHTML).join('') : '<div class="vf-empty">在左侧真实界面中操作，这里会实时出现后端接口调用</div>'}</div>
  <div class="vf-ft"><input data-vf-note placeholder="（可选）一句话描述发现的问题" value="${e(local.note)}">
    <div><button class="ox-btn vf-ok" data-act="pass">✓ 验收通过</button><button class="ox-btn vf-bad" data-act="bounce" ${local.busy ? 'disabled' : ''}>↩ 发现问题 · 打回 03 落地</button></div></div>`;
}
function cardHTML(ch) {
  const [opName, opCls] = OPS[ch.op] || [ch.op, 'upd'];
  const keys = ch.op === 'UPDATE' && ch.changedCols?.length ? ch.changedCols
    : Object.keys((ch.op === 'DELETE' ? ch.before : ch.after) || {}).filter((k) => k !== 'id');
  const rows = keys.map((k) => {
    const b = e(val(k, ch.before?.[k])), a = e(val(k, ch.after?.[k]));
    const v = ch.op === 'UPDATE' ? `<span class="vf-old">${b}</span>→ <span class="vf-new">${a}</span>` : ch.op === 'DELETE' ? `<span class="vf-old">${b}</span>` : `<span class="vf-new">${a}</span>`;
    return `<div class="vf-row"><span>${e(COLS[k] || k)}</span><span>${v}</span></div>`;
  }).join('');
  return `<div class="vf-card"><div class="vf-ch"><span class="vf-op ${opCls}">${opName}</span>${e(TABLES[ch.table] || ch.table)}<small>#${e(ch.pk)}</small></div>${rows}</div>`;
}
function pgHTML(st) {
  const vf = st.project?.verify;
  if (!vf) return '<div class="vf-body"><div class="vf-empty">此工程未配置 PGlite 沙箱验收</div></div>';
  const { s, run, frames, f } = current(st); const dis = local.busy ? 'disabled' : '';
  const opts = scenarios(st).map((x) => `<option value="${e(x.id)}" ${x.id === s?.id ? 'selected' : ''}>${e(x.title)}${x.expectedOutcome === 'EXPECT_FAIL' || x.evolutionNote ? ' ⚡' : ''}</option>`).join('');
  const [vt, vc, vnote] = VERDICT[run?.verdict] || [];
  const vAct = run?.verdict === 'EXPECTED_FAIL' ? `<button class="ox-btn" data-act="migrate" ${dis}>迁移新版用例</button>`
    : run?.verdict === 'FAIL' || run?.verdict === 'UNEXPECTED_PASS' ? `<button class="ox-btn vf-bad" data-act="reflect" ${dis}>反思打回</button>` : '';
  const changes = (f?.pgDiffs?.length ? f.pgDiffs : st.liveFrameDiff?.pgDiffs) || [];
  const snap = st.pgSnapshot || {};
  let sql = '';
  if (local.sql) {
    sql = `<div class="vf-sec">HTTP 轨迹</div><pre class="vf-pre" style="margin:0">${e((f?.httpTrace || []).map((t) => typeof t === 'string' ? t : JSON.stringify(t)).join('\n') || '（无）')}</pre>`;
    for (const [t, rows] of Object.entries(snap.tables || {})) sql += `<div class="vf-sec">${e(TABLES[t] || t)} · ${rows.length} 行</div><pre class="vf-pre" style="margin:0">${e(JSON.stringify(rows, null, 1))}</pre>`;
  }
  return `<div class="vf-hd"><select data-act="scenario">${opts}</select><button class="ox-btn ox-btn--signal" data-act="run" ${dis || (!s ? 'disabled' : '')}>${local.busy ? '运行中…' : '▶ 运行 PGlite 验收'}</button>
    ${frames.length ? `<div class="vf-scrub"><button class="ox-btn" data-act="play">${local.timer ? '⏸' : '▶'}</button><input type="range" min="0" max="${frames.length - 1}" value="${local.frame}" data-act="scrub"><span class="vf-pill">${local.frame + 1}/${frames.length}</span></div>
    <div class="vf-cap"><b>STEP ${local.frame + 1}</b>${e(f?.stepLabel || f?.action || '')}</div>` : ''}
    ${vt ? `<span class="vf-v ${vc}" title="${e(run.actualDetail)}">${vt}${vnote ? ` · ${vnote}` : ''}</span>${vAct}` : ''}</div>
  <div class="vf-body"><div class="vf-hd" style="padding:0;border:0"><span class="vf-pill">${e(snap.schemaName || vf.isolatedSchema || '—')}</span><span class="vf-sp"></span>
    <button class="ox-btn" data-act="sql">${local.sql ? '收起 SQL' : 'SQL 与全表'}</button><button class="ox-btn" data-act="reset" ${dis}>↺ 重置库</button></div>
    ${changes.length ? changes.map(cardHTML).join('') : `<div class="vf-empty">${f ? '本步只读，无数据变更' : '运行验收后逐帧查看行级变更'}</div>`}${sql}</div>`;
}
function addHTML() {
  if (!local.adding) return '';
  return `<input data-vf-al placeholder="例如：会员列表页" aria-label="页面名称"><input data-vf-au placeholder="http://localhost:5173 或 /admin/#/..." aria-label="访问 URL" spellcheck="false">
    <select data-vf-ad aria-label="端形态"><option value="desktop">桌面后台</option><option value="mobile">手机前台</option></select>
    <button class="ox-btn ox-btn--signal" data-act="add-save" ${local.busy ? 'disabled' : ''}>保存绑定</button><button class="ox-btn" data-act="add-toggle">取消</button>`;
}
const sideHTML = (st) => { const { tab } = active(st);
  return `<div class="vf-st"><button class="${tab === 'live' ? 'on' : ''}" data-act="tab" data-tab="live">实时接口流 · Live API</button><button class="${tab === 'pg' ? 'on' : ''}" data-act="tab" data-tab="pg">PGlite 行级 Diff</button></div>${tab === 'live' ? liveHTML() : pgHTML(st)}`; };

export function renderVerify(state) {
  if (!state.project) return `${CSS}<div class="vf"><div class="vf-empty">请先打开工程</div></div>`;
  const { ss, s, device, url } = active(state);
  const tabs = ss.map((x) => `<button class="vf-tab ${x.id === s?.id ? 'on' : ''} ${x.custom ? 'cu' : ''}" data-act="surface" data-id="${e(x.id)}" title="${e([x.sub, x.repoName || x.url].filter(Boolean).join(' · '))}">
    <b>${x.device === 'mobile' ? '📱' : '🖥️'} ${e(x.label)}</b><small>${e(x.badge || x.kind || '')}${x.apiPrefix ? ` · ${e(x.apiPrefix)}` : ''}</small>${x.custom ? `<span class="vf-x" data-act="del-surface" data-id="${e(x.id)}" title="解除绑定">×</span>` : ''}</button>`).join('');
  const p = state.project; const auto = ss.filter((x) => !x.custom).length; const cu = ss.length - auto;
  const ctx = `${p.name || p.title || p.id} · 自动适配 ${auto} 个端${cu ? ` · 自定义 ${cu}` : ''}`;
  return `${CSS}<div class="vf"><div class="vf-top"><div class="vf-sf">${tabs}<button class="vf-addb ${local.adding ? 'on' : ''}" data-act="add-toggle">+ 绑定页面</button></div><div class="vf-add" data-vf-add>${addHTML()}</div></div>
  <div class="vf-ub"><span class="vf-ctx" title="${e(ctx)}">${e(ctx)}</span><input data-vf-url value="${e(url)}" placeholder="/admin/#/pages/product/candidate" spellcheck="false">
    <button class="ox-btn ox-btn--signal" data-act="go">前往</button><button class="ox-btn" data-act="reload">刷新</button><button class="ox-btn" data-act="open">↗ 新窗打开</button>
    <div class="ox-seg"><button class="${device === 'desktop' ? 'is-active' : ''}" data-act="device" data-d="desktop">🖥️ 桌面</button><button class="${device === 'mobile' ? 'is-active' : ''}" data-act="device" data-d="mobile">📱 手机</button></div></div>
  <div class="vf-main"><div class="vf-stage">${stageHTML(state)}</div><aside class="vf-side" data-vf-side>${sideHTML(state)}</aside></div></div>`;
}

export function bindVerify(root, ctx) {
  const { state, api, render, showToast, jumpToDevTask, switchFace } = ctx;
  local.root = root;
  const mounted = () => state.face === '04' && local.root?.querySelector('.vf');
  const paintSide = () => { const r = local.root?.querySelector('[data-vf-side]'); if (r) r.innerHTML = sideHTML(state); };
  const stopPoll = () => { clearInterval(local.poll); local.poll = null; };
  const fetchTraffic = async () => {
    try { local.traffic = await api('/api/live-traffic', { quiet: true }); local.tErr = ''; } catch (err) { local.tErr = err?.message || String(err); }
    if (mounted() && active(state).tab === 'live' && !local.root.contains(document.activeElement?.closest?.('[data-vf-note]'))) paintSide();
  };
  const syncPoll = () => {
    const want = local.auto && mounted() && active(state).tab === 'live';
    if (want && !local.poll) local.poll = setInterval(() => { if (!mounted()) return stopPoll(); fetchTraffic(); }, 2500);
    if (!want) stopPoll();
  };
  state.onLiveMutated = () => { if (mounted() && active(state).tab === 'pg') paintSide(); };
  if (active(state).tab === 'live') fetchTraffic();
  syncPoll();
  if (!root || root.__vfBound) return; root.__vfBound = true;
  window.addEventListener('hashchange', () => { if (!mounted()) stopPoll(); });

  const base = () => `/api/projects/${encodeURIComponent(state.project.id)}/verify`;
  const stopPlay = () => { clearInterval(local.timer); local.timer = null; };
  const call = async (path, method, body) => {
    local.busy = true; paintSide();
    try {
      const r = await api(base() + path, { method, body });
      if (r?.project) Object.assign(state.project, r.project);
      if (r?.snapshot) state.pgSnapshot = r.snapshot;
      return r || {};
    } catch (err) { showToast?.(`请求失败：${err?.message || err}`, 'error'); return null; }
    finally { local.busy = false; if (mounted()) paintSide(); }
  };
  const go = (i) => {
    local.frame = i; paintSide();
    const scr = root.querySelector('.vf-scr'); if (!scr || isReal(active(state).s)) return;
    scr.querySelector('.vf-ret')?.remove(); scr.insertAdjacentHTML('beforeend', retHTML(current(state).f, active(state).device === 'mobile'));
  };
  root.addEventListener('input', (ev) => {
    if (ev.target.matches?.('[data-vf-note]')) local.note = ev.target.value;
    if (ev.target.dataset?.act === 'scrub') { stopPlay(); go(+ev.target.value); }
  });
  root.addEventListener('change', (ev) => {
    const act = ev.target.dataset?.act; if (!mounted()) return;
    if (act === 'scenario') { stopPlay(); local.sid = ev.target.value; local.frame = 0; paintSide(); }
    if (act === 'auto') { local.auto = ev.target.checked; syncPoll(); }
  });
  root.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter') return;
    if (ev.target.matches?.('[data-vf-url]')) root.querySelector('[data-act="go"]')?.click();
    if (ev.target.closest?.('[data-vf-add]') && ev.target.tagName === 'INPUT') root.querySelector('[data-act="add-save"]')?.click();
  });
  const paintAdd = () => { const r = root.querySelector('[data-vf-add]'); if (r) r.innerHTML = addHTML(); root.querySelector('.vf-addb')?.classList.toggle('on', local.adding); };
  const sfBase = () => `/api/projects/${encodeURIComponent(state.project.id)}/verify/surfaces`;
  const applySurfaces = (r, fallback) => {
    if (r?.project) Object.assign(state.project, r.project);
    else if (Array.isArray(r?.surfaces)) state.project.verifySurfaces = r.surfaces;
    else if (Array.isArray(r?.verifySurfaces)) state.project.verifySurfaces = r.verifySurfaces;
    else fallback();
  };
  root.addEventListener('click', async (ev) => {
    const a = ev.target.closest('[data-act]'); if (!a || !mounted() || ['SELECT', 'INPUT'].includes(a.tagName)) return;
    const act = a.dataset.act; const { s: surf } = active(state); const { s, run, frames } = current(state);
    if (act === 'surface') { stopPlay(); state.activeSurfaceId = a.dataset.id; local.url = null; local.device = null; render(); return syncPoll(); }
    if (act === 'add-toggle') { local.adding = !local.adding; paintAdd(); if (local.adding) root.querySelector('[data-vf-al]')?.focus(); return; }
    if (act === 'add-save') {
      const label = root.querySelector('[data-vf-al]')?.value.trim(); const url = root.querySelector('[data-vf-au]')?.value.trim();
      const device = root.querySelector('[data-vf-ad]')?.value === 'mobile' ? 'mobile' : 'desktop';
      if (!label || !url) return showToast?.('请填写页面名称和访问 URL', 'error');
      const pid = state.project.id; local.busy = true; paintAdd();
      try {
        const r = await api(sfBase(), { method: 'POST', body: { label, url, device, kind: device === 'mobile' ? 'frontend' : 'admin' } });
        if (state.project?.id !== pid) return;
        const added = r?.surface || r?.item || null;
        applySurfaces(r, () => { if (added) state.project.verifySurfaces = [...(state.project.verifySurfaces || []), added]; });
        const id = added?.id || (state.project.verifySurfaces || []).filter((x) => x.custom).at(-1)?.id;
        if (id) state.activeSurfaceId = id;
        local.adding = false; local.url = null; local.device = null; showToast?.(`已绑定页面 · ${label}`);
        stopPlay(); render(); return syncPoll();
      } catch (err) { showToast?.(`绑定失败：${err?.message || err}`, 'error'); }
      finally { local.busy = false; if (mounted() && local.adding) paintAdd(); }
      return;
    }
    if (act === 'del-surface') {
      ev.stopPropagation(); const id = a.dataset.id; const pid = state.project.id;
      try {
        const r = await api(`${sfBase()}/${encodeURIComponent(id)}`, { method: 'DELETE' });
        if (state.project?.id !== pid) return;
        applySurfaces(r, () => { state.project.verifySurfaces = (state.project.verifySurfaces || []).filter((x) => x.id !== id); });
        if (state.activeSurfaceId === id) { state.activeSurfaceId = null; local.url = null; local.device = null; }
        showToast?.('已解除绑定'); stopPlay(); render(); return syncPoll();
      } catch (err) { showToast?.(`删除失败：${err?.message || err}`, 'error'); }
      return;
    }
    if (act === 'device') { local.device = a.dataset.d; return render(); }
    if (act === 'go') { local.url = root.querySelector('[data-vf-url]')?.value.trim() || null; return render(); }
    if (act === 'reload') { const f = root.querySelector('[data-vf-frame]'); if (f) f.src = f.src; return; }
    if (act === 'open') { const u = root.querySelector('[data-vf-url]')?.value.trim(); return window.open(u && u !== surf?.url ? u : surf?.externalUrl || u, '_blank', 'noopener'); }
    if (act === 'tab') { local.tab = a.dataset.tab; paintSide(); if (local.tab === 'live') fetchTraffic(); return syncPoll(); }
    if (act === 'req') { local.open.has(a.dataset.id) ? local.open.delete(a.dataset.id) : local.open.add(a.dataset.id); return paintSide(); }
    if (act === 'tfetch') return fetchTraffic();
    if (act === 'tclear') { try { await api('/api/live-traffic', { method: 'DELETE' }); local.traffic = { ...local.traffic, items: [] }; local.open.clear(); paintSide(); } catch { /* toast via api */ } return; }
    if (act === 'pass') { showToast?.(`✓ 验收通过 · ${surf?.label || ''}`); local.note = ''; return paintSide(); }
    if (act === 'bounce') {
      const title = local.note.trim() || `验收发现问题 · ${surf?.label || ''} · ${root.querySelector('[data-vf-url]')?.value || ''}`;
      const b = await call('/bounce-to-dev', 'POST', { title });
      if (!b) return; local.note = ''; stopPoll(); showToast?.('已打回 03 落地');
      return b.task?.id ? jumpToDevTask?.(b.task.id) : switchFace?.('03');
    }
    if (act === 'sql') { local.sql = !local.sql; return paintSide(); }
    if (act === 'reset') { stopPlay(); if (await call('/reset', 'POST', {})) showToast?.('隔离库已重置'); return; }
    if (act === 'play') {
      if (local.timer) { stopPlay(); return paintSide(); }
      if (local.frame >= frames.length - 1) local.frame = 0;
      local.timer = setInterval(() => { if (!mounted() || local.frame >= current(state).frames.length - 1) { stopPlay(); return mounted() && paintSide(); } go(local.frame + 1); }, 1300);
      return paintSide();
    }
    if (!s) return;
    const sp = `/scenarios/${encodeURIComponent(s.id)}`;
    if (act === 'run') { stopPlay(); const r = await call(sp + '/run', 'POST', {}); if (r) { local.frame = 0; showToast?.(`验收完成：${r.run?.label || r.run?.verdict || ''}`); go(0); } return; }
    if (act === 'migrate') { if (await call(sp + '/migrate', 'POST', {})) showToast?.('已迁移至新版用例'); return; }
    if (act === 'reflect' && run) {
      const r = await call('/reflect', 'POST', { runId: run.id }); const rid = r?.reflection?.id; if (!rid) return;
      const b = await call('/bounce-to-dev', 'POST', { reflectionId: rid });
      if (b?.task) { showToast?.('已反思并打回开发'); jumpToDevTask?.(b.task.id); }
    }
  });
}
