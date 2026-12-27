// Design workspace: JIRA ticket rail + PRD context bar + knowledge graph + LLM co-pilot.
const local = { ticketId: null, nodeId: null, prdOpen: false, lockOpen: false, busy: false, draft: '' };
const COLS = [
  { title: '服务与边界', kinds: ['service', 'boundary'] },
  { title: '核心实体', kinds: ['entity'] },
  { title: '铁律约束', kinds: ['rule'] },
];
const NW = 156, NH = 40, GAP = 18, TOP = 44, VW = 600;
const PRI = { P0: '#ff5c5c', P1: '#ff9f43', P2: '#6b7280' };

const e = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// CJK-safe truncation: wide chars count as 2 units.
function clip(s, max) {
  let w = 0, out = '';
  for (const ch of String(s ?? '')) {
    const cw = /[ᄀ-￿]/.test(ch) ? 2 : 1;
    if (w + cw > max) return out + '…';
    w += cw; out += ch;
  }
  return out;
}
const tickets = (st) => st.project?.designTickets || [];
const sections = (st) => st.project?.prd?.sections || [];
const graph = (st) => st.project?.graph || { nodes: [], edges: [], consultations: [] };
function current(st) {
  const ts = tickets(st);
  const t = ts.find((x) => x.id === local.ticketId) || ts[0] || null;
  if (t) local.ticketId = t.id;
  const g = graph(st);
  if (!g.nodes.some((n) => n.id === local.nodeId)) local.nodeId = t?.linkedGraphNodeIds?.[0] || g.nodes[0]?.id || null;
  const block = t ? sections(st).find((s) => t.linkedPrdBlockIds?.includes(s.id)) : null;
  return { t, g, block, node: g.nodes.find((n) => n.id === local.nodeId) || null };
}

const CSS = `<style>
.dz{display:grid;grid-template-columns:236px 1fr;height:100%;min-height:0;font-size:13px}
.dz-rail{border-right:1px solid rgba(127,127,127,.18);overflow:auto;padding:10px;display:flex;flex-direction:column;gap:8px}
.dz-rail h4{margin:2px 4px 4px;font-size:11px;letter-spacing:.08em;opacity:.55;font-weight:600}
.dz-card{position:relative;padding:9px 10px 9px 14px;border-radius:8px;border:1px solid rgba(127,127,127,.18);cursor:pointer;background:rgba(127,127,127,.04)}
.dz-card.on{border-color:#c6ff3d;background:rgba(198,255,61,.07)}
.dz-card i{position:absolute;left:0;top:8px;bottom:8px;width:3px;border-radius:2px}
.dz-card .k{display:flex;gap:6px;font:11px ui-monospace,monospace;opacity:.7}
.dz-card .t{margin:4px 0;font-weight:600;line-height:1.35}
.dz-card .m{font-size:11px;opacity:.55;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dz-main{display:flex;flex-direction:column;min-width:0;min-height:0}
.dz-bar{display:flex;align-items:center;gap:10px;padding:8px 14px;border-bottom:1px solid rgba(127,127,127,.18)}
.dz-bar .ttl{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dz-bar code{opacity:.6;margin-right:6px}
.dz-btn{border:1px solid rgba(127,127,127,.3);background:transparent;color:inherit;border-radius:6px;padding:4px 10px;font-size:12px;cursor:pointer}
.dz-btn.pri{background:#c6ff3d;color:#111;border-color:#c6ff3d;font-weight:600}
.dz-btn:disabled{opacity:.45;cursor:default}
.dz-prd{padding:10px 16px;border-bottom:1px solid rgba(127,127,127,.18);line-height:1.6;max-height:220px;overflow:auto;white-space:pre-wrap}
.dz-prd ul{margin:6px 0 0;padding-left:18px}
.dz-split{flex:1;display:grid;grid-template-columns:56% 44%;min-height:0}
.dz-graph{background:#0d0f12;overflow-y:auto;overflow-x:hidden;padding:6px}
.dz-graph svg{width:100%;height:auto;display:block}
.dz-e text{opacity:0;transition:opacity .15s}.dz-e:hover text,.dz-e.f text{opacity:1}
.dz-e:hover path.v{stroke:#c6ff3d}
.dz-n{cursor:pointer}.dz-n:hover rect.b{stroke:#c6ff3d}
.dz-cp{display:flex;flex-direction:column;min-height:0;border-left:1px solid rgba(127,127,127,.18)}
.dz-head{padding:12px 14px;border-bottom:1px solid rgba(127,127,127,.18)}
.dz-head b{display:block;font-size:14px}.dz-head p{margin:4px 0 0;opacity:.65;line-height:1.5}
.dz-feed{flex:1;overflow:auto;padding:12px 14px;display:flex;flex-direction:column;gap:10px}
.dz-msg{padding:8px 10px;border-radius:8px;line-height:1.55;white-space:pre-wrap;background:rgba(127,127,127,.07)}
.dz-msg.user{align-self:flex-end;max-width:85%;background:rgba(198,255,61,.12)}
.dz-msg .to{margin-top:6px;padding:6px 8px;border-radius:6px;background:rgba(127,127,127,.08);font-size:12px}
.dz-empty{opacity:.45;text-align:center;margin:auto}
.dz-comp{border-top:1px solid rgba(127,127,127,.18);padding:10px 12px;display:flex;flex-direction:column;gap:8px}
.dz-comp textarea,.dz-comp input{width:100%;box-sizing:border-box;background:transparent;color:inherit;border:1px solid rgba(127,127,127,.3);border-radius:6px;padding:6px 8px;font:inherit;resize:none}
.dz-row{display:flex;gap:6px;flex-wrap:wrap}.dz-row .sp{flex:1}
.dz-lock{display:flex;flex-direction:column;gap:6px;padding:8px;border:1px dashed #ff9f43;border-radius:8px}
</style>`;

function renderRail(state, t) {
  const rMap = new Map((state.project?.repos || []).map((r) => [r.id, r.name.replace(/^borui[a-z]*-/, '')]));
  return tickets(state).map((x) => {
    const code = sections(state).find((s) => x.linkedPrdBlockIds?.includes(s.id))?.code;
    const reposText = (x.repoIds || []).map((id) => rMap.get(id) || id).join(', ') || '—';
    return `<div class="dz-card ${x.id === t?.id ? 'on' : ''}" data-act="ticket" data-id="${e(x.id)}">
      <i style="background:${PRI[x.priority] || PRI.P2}"></i>
      <div class="k"><span>${e(x.id)}</span><span style="color:${PRI[x.priority] || PRI.P2}">${e(x.priority)}</span>${code ? `<span>§${e(code)}</span>` : ''}</div>
      <div class="t">${e(x.title)}</div>
      <div class="m">${e(x.assignee || '未分配')} · ${e(reposText)}</div></div>`;
  }).join('');
}

function renderGraph(g, t, repos = []) {
  const rMap = new Map(repos.map((r) => [r.id, r.name.replace(/^borui[a-z]*-/, '')]));
  const linked = new Set(t?.linkedGraphNodeIds || []);
  const pos = {}; let rows = 1;
  const colW = VW / 3;
  COLS.forEach((c, ci) => {
    const ns = g.nodes.filter((n) => c.kinds.includes(n.kind));
    rows = Math.max(rows, ns.length);
    ns.forEach((n, ri) => { pos[n.id] = { x: ci * colW + (colW - NW) / 2, y: TOP + ri * (NH + GAP), n }; });
  });
  const VH = TOP + rows * (NH + GAP) + 10;
  const heads = COLS.map((c, ci) => `<text x="${ci * colW + colW / 2}" y="22" text-anchor="middle" fill="#7d8590" font-size="11" letter-spacing="1">${c.title}</text>`).join('');
  const edges = (g.edges || []).map((ed) => {
    const a = pos[ed.from], b = pos[ed.to]; if (!a || !b) return '';
    const x1 = a.x + NW, y1 = a.y + NH / 2, x2 = b.x, y2 = b.y + NH / 2;
    const [sx, ex] = x2 >= x1 ? [x1, x2] : [a.x, b.x + NW];
    const mx = (sx + ex) / 2, d = `M${sx},${y1} C${mx},${y1} ${mx},${y2} ${ex},${y2}`;
    const f = ed.from === local.nodeId || ed.to === local.nodeId;
    return `<g class="dz-e ${f ? 'f' : ''}"><path d="${d}" stroke="transparent" stroke-width="12" fill="none"/>
      <path class="v" d="${d}" stroke="${f ? '#c6ff3d' : '#3a4048'}" stroke-width="${f ? 1.6 : 1}" fill="none" marker-end="url(#dzArr)"/>
      ${ed.label ? `<text x="${mx}" y="${(y1 + y2) / 2 - 4}" text-anchor="middle" fill="#c9d1d9" font-size="10" paint-order="stroke" stroke="#0d0f12" stroke-width="3">${e(clip(ed.label, 16))}</text>` : ''}</g>`;
  }).join('');
  const nodes = Object.values(pos).map(({ x, y, n }, i) => {
    const on = n.id === local.nodeId, ln = linked.has(n.id);
    const stroke = on ? '#c6ff3d' : ln ? '#ff9f43' : '#2b3138';
    return `<g class="dz-n" data-act="node" data-id="${e(n.id)}"><title>${e(n.label)}${n.summary ? '\n' + e(n.summary) : ''}</title>
      <clipPath id="dzc${i}"><rect x="${x}" y="${y}" width="${NW - 8}" height="${NH}"/></clipPath>
      <rect class="b" x="${x}" y="${y}" width="${NW}" height="${NH}" rx="8" fill="${on ? 'rgba(198,255,61,.12)' : '#161a1f'}" stroke="${stroke}" stroke-width="${on || ln ? 1.6 : 1}" ${ln && !on ? 'stroke-dasharray="5 3"' : ''}/>
      <g clip-path="url(#dzc${i})"><text x="${x + 10}" y="${y + 17}" fill="${on ? '#c6ff3d' : '#e6edf3'}" font-size="12" font-weight="600">${n.locked ? '🔒 ' : ''}${e(clip(n.label, 18))}</text>
      <text x="${x + 10}" y="${y + 31}" fill="#7d8590" font-size="10">${e(n.kind)}${n.repoId ? ' · ' + e(clip(rMap.get(n.repoId) || n.repoId, 16)) : ''}</text></g></g>`;
  }).join('');
  return `<svg viewBox="0 0 ${VW} ${VH}" preserveAspectRatio="xMidYMin meet"><defs><marker id="dzArr" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0L8,4L0,8z" fill="#4a525c"/></marker></defs>${heads}${edges}${nodes}</svg>`;
}

function renderMsg(c) {
  const to = (c.tradeoffs || []).map((x) => `<div class="to"><b>${e(x.name)}</b><div>✓ ${e(x.pros)}</div><div>✗ ${e(x.cons)}</div></div>`).join('');
  const gq = (c.grillQuestions || []).length ? `<ol style="margin:6px 0 0;padding-left:18px">${c.grillQuestions.map((q) => `<li>${e(typeof q === 'string' ? q : (q?.question || q?.text || ''))}</li>`).join('')}</ol>` : '';
  return `<div class="dz-msg ${c.role === 'user' ? 'user' : ''}">${e(c.text)}${to}${gq}</div>`;
}

export function renderDesign(state) {
  if (!state.project) return '<div class="dz-empty">未载入工程</div>';
  const { t, g, block, node } = current(state);
  const feed = (g.consultations || []).filter((c) => c.nodeId === local.nodeId);
  const dis = local.busy || !node ? 'disabled' : '';
  return `${CSS}<div class="dz">
  <aside class="dz-rail"><h4>ASSIGNED TO ME</h4>${renderRail(state, t) || '<div class="dz-empty">暂无设计任务</div>'}</aside>
  <section class="dz-main">
    <div class="dz-bar"><div class="ttl">${block ? `<code>PRD §${e(block.code)}</code>${e(block.title)}` : '<span style="opacity:.5">未关联 PRD</span>'}</div>
      ${block ? `<button class="dz-btn" data-act="prd-toggle">${local.prdOpen ? '收起原文' : '展开原文'}</button><button class="dz-btn" data-act="prd-jump">↗ 跳转 PRD</button>` : ''}
      <button class="dz-btn pri" data-act="dispatch" ${t && !local.busy ? '' : 'disabled'}>→ 派发到开发</button></div>
    ${block && local.prdOpen ? `<div class="dz-prd">${e(block.body)}${block.acceptance?.length ? `<ul>${block.acceptance.map((a) => `<li>${e(a)}</li>`).join('')}</ul>` : ''}</div>` : ''}
    <div class="dz-split">
      <div class="dz-graph">${g.nodes.length ? renderGraph(g, t, state.project?.repos || []) : '<div class="dz-empty" style="color:#7d8590;padding:40px">暂无知识图谱</div>'}</div>
      <div class="dz-cp">
        <div class="dz-head"><b>${node ? e(node.label) : '选择一个节点'}</b>${node?.summary ? `<p>${e(node.summary)}</p>` : ''}</div>
        <div class="dz-feed">${feed.length ? feed.map(renderMsg).join('') : '<div class="dz-empty">向 Co-Pilot 询问该节点的设计取舍</div>'}</div>
        <div class="dz-comp">
          ${local.lockOpen ? `<div class="dz-lock"><input data-f="rule-title" placeholder="铁律标题"/><input data-f="rule-body" placeholder="约束内容，例如：订单金额必须服务端重算"/>
            <div class="dz-row"><span class="sp"></span><button class="dz-btn" data-act="lock-toggle">取消</button><button class="dz-btn pri" data-act="commit" ${dis}>固化为 P0</button></div></div>` : ''}
          <textarea data-f="msg" rows="2" placeholder="就当前节点提问…（⌘↵ 发送）">${e(local.draft)}</textarea>
          <div class="dz-row"><button class="dz-btn" data-act="consult" data-mode="tradeoff" ${dis}>⚖ 方案权衡</button>
            <button class="dz-btn" data-act="consult" data-mode="grill" ${dis}>🔥 /grill-me</button>
            <button class="dz-btn" data-act="lock-toggle" ${node ? '' : 'disabled'}>🔒 + 固化铁律</button><span class="sp"></span>
            <button class="dz-btn pri" data-act="consult" data-mode="chat" ${dis}>发送</button></div>
        </div></div></div></section></div>`;
}

export function bindDesign(root, ctx) {
  const { state, api, render, showToast, jumpToPrdBlock, jumpToDevTask } = ctx;
  if (!root || root.__dzBound) return; root.__dzBound = true;
  const pid = () => encodeURIComponent(state.project.id);
  const post = async (path, body) => {
    local.busy = true; render();
    try {
      const r = await api(`/api/projects/${pid()}${path}`, { method: 'POST', body });
      if (r?.project) Object.assign(state.project, r.project);
      return r || {};
    } catch (err) { showToast?.(`请求失败：${err?.message || err}`); return null; }
    finally { local.busy = false; render(); }
  };
  const consult = async (mode) => {
    const box = root.querySelector('[data-f="msg"]');
    const message = (box?.value || '').trim() || (mode === 'tradeoff' ? '给出该节点的方案权衡' : mode === 'grill' ? '/grill-me' : '');
    if (!message) return;
    local.draft = '';
    const r = await post('/graph/consult', { nodeId: local.nodeId, ticketId: local.ticketId, mode, message });
    if (!r) local.draft = box?.value || '';
    render();
  };
  root.addEventListener('input', (ev) => { if (ev.target.closest?.('.dz') && ev.target.dataset?.f === 'msg') local.draft = ev.target.value; });
  root.addEventListener('keydown', (ev) => {
    if (ev.target.closest?.('.dz') && ev.target.dataset?.f === 'msg' && ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) { ev.preventDefault(); consult('chat'); }
  });
  root.addEventListener('click', async (ev) => {
    const el = ev.target.closest('.dz [data-act]'); if (!el || !root.contains(el) || el.disabled) return;
    const { t, block } = current(state);
    switch (el.dataset.act) {
      case 'ticket': {
        local.ticketId = el.dataset.id;
        const tk = tickets(state).find((x) => x.id === local.ticketId);
        local.nodeId = tk?.linkedGraphNodeIds?.[0] || local.nodeId; local.lockOpen = false;
        return render();
      }
      case 'node': local.nodeId = el.dataset.id; return render();
      case 'prd-toggle': local.prdOpen = !local.prdOpen; return render();
      case 'prd-jump': return block && jumpToPrdBlock?.(block.id, { openTrace: true });
      case 'lock-toggle': local.lockOpen = !local.lockOpen; return render();
      case 'consult': return consult(el.dataset.mode);
      case 'dispatch': {
        if (!t) return;
        const r = await post(`/design-tickets/${encodeURIComponent(t.id)}/dispatch-dev`, {});
        if (r?.card) { showToast?.(`${t.id} 已派发到开发`); jumpToDevTask?.(r.card.id); }
        return;
      }
      case 'commit': {
        const title = root.querySelector('[data-f="rule-title"]')?.value.trim();
        const rule = root.querySelector('[data-f="rule-body"]')?.value.trim();
        if (!title || !rule) return showToast?.('请填写铁律标题与内容');
        const r = await post('/graph/commit-rule', { nodeId: local.nodeId, ticketId: local.ticketId, title, rule, severity: 'P0' });
        if (r) { local.lockOpen = false; showToast?.('铁律已固化'); render(); }
      }
    }
  });
}
