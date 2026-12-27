// 03 设计 DESIGN · 极简研发视角（左：分配给我的 JIRA 任务卡 | 右：1行 PRD 背景条 + 宽敞知识图谱 & 极简设计副驾）
import { esc } from './overall.js';

const desLocal = {
  prdExpanded: false,
  showRuleForm: false,
  hoverNodeId: '',
  newRuleTitle: '',
  newRuleText: '',
};

function ensureDesignStyles() {
  if (document.getElementById('engr-des-minimal-css')) return;
  const st = document.createElement('style');
  st.id = 'engr-des-minimal-css';
  st.textContent = `
    .ds-wrap { display:grid; grid-template-columns:240px minmax(0,1fr); height:100%; min-height:0; background:#f7f6f2; color:#141213; }
    .ds-left { border-right:1px solid #e0ddd6; background:#f2f0eb; display:flex; flex-direction:column; min-width:0; min-height:0; }
    .ds-lhead { padding:13px 14px 10px; border-bottom:1px solid #e0ddd6; display:flex; justify-content:space-between; align-items:center; font:600 12px/1 var(--rh-f-ui); color:#141213; }
    .ds-list { flex:1; overflow:auto; padding:10px; display:grid; align-content:start; gap:8px; }
    .ds-ticket { width:100%; border:1px solid #e2dfd7; border-left:3px solid #9a9792; background:#fff; padding:10px 11px; text-align:left; display:grid; gap:5px; cursor:pointer; color:#141213; }
    .ds-ticket.P0 { border-left-color:#d6402b; }
    .ds-ticket.P1 { border-left-color:#ff7a1a; }
    .ds-ticket:hover { border-color:#bdb8ae; }
    .ds-ticket.on { background:#141213; border-color:#141213; border-left-color:#ff7a1a; color:#f7f6f2; }
    .ds-ticket-top { display:flex; justify-content:space-between; align-items:center; font:600 10.5px/1 var(--rh-f-mono); color:#8c8882; }
    .ds-ticket.on .ds-ticket-top { color:#a8a49d; }
    .ds-ticket-title { font:600 12.5px/1.35 var(--rh-f-ui); }
    .ds-ticket-sub { display:flex; justify-content:space-between; font:500 10.5px/1 var(--rh-f-mono); color:#7d7973; }
    .ds-ticket.on .ds-ticket-sub { color:#c2f63a; }

    .ds-main { display:grid; grid-template-rows:auto minmax(0,1fr); min-width:0; min-height:0; }
    .ds-prd-bar { background:#fff; border-bottom:1px solid #e0ddd6; padding:10px 18px; display:grid; gap:8px; }
    .ds-prd-row { display:flex; align-items:center; gap:10px; min-width:0; }
    .ds-prd-pill { background:#fff3e8; color:#c45b0a; border:1px solid #f5cfa8; padding:3px 7px; font:700 10.5px/1 var(--rh-f-mono); flex:none; }
    .ds-prd-ttl { font:600 13.5px/1.25 var(--rh-f-ui); color:#141213; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; flex:1; min-width:0; }
    .ds-prd-expand { padding:10px 12px; background:#fbfbf9; border:1px solid #e6e3dc; font:400 13px/1.7 var(--rh-f-read); color:#2b2927; display:grid; gap:6px; }
    .ds-btn { border:1px solid #d5d1c8; background:#fff; color:#2b2927; padding:5px 10px; font:500 11.5px/1.2 var(--rh-f-ui); cursor:pointer; white-space:nowrap; }
    .ds-btn:hover { border-color:#141213; color:#141213; }
    .ds-btn.solid { background:#141213; border-color:#141213; color:#fff; }
    .ds-btn.solid:hover { background:#ff7a1a; border-color:#ff7a1a; color:#141213; }

    .ds-split { display:grid; grid-template-columns:minmax(0,1.25fr) minmax(300px,0.95fr); min-height:0; min-width:0; overflow:hidden; }
    .ds-graph { background:#121112; color:#ecebe7; display:flex; flex-direction:column; min-width:0; min-height:0; background-image:radial-gradient(rgba(255,255,255,.06) 1px, transparent 1px); background-size:24px 24px; }
    .ds-ghd { display:flex; align-items:center; justify-content:space-between; padding:10px 16px; border-bottom:1px solid #262426; font:500 11px/1 var(--rh-f-mono); color:#9a9792; }
    .ds-gsvg-wrap { flex:1; min-height:0; overflow:auto; padding:14px; }
    .ds-gnode { cursor:pointer; }
    .ds-gnode rect.box { fill:#1b191b; stroke:#3d3a3c; stroke-width:1.3; transition:stroke 140ms; }
    .ds-gnode.in-ticket rect.box { stroke:#ff7a1a; stroke-dasharray:4 2; }
    .ds-gnode.sel rect.box { fill:#242122; stroke:#c2f63a; stroke-width:2; stroke-dasharray:none; }
    .ds-gnode.dim { opacity:.32; }

    .ds-copilot { border-left:1px solid #e0ddd6; background:#fbfbf9; display:flex; flex-direction:column; min-width:0; min-height:0; }
    .ds-chd { padding:12px 16px; border-bottom:1px solid #eceae4; display:flex; justify-content:space-between; align-items:center; gap:8px; }
    .ds-feed { flex:1; min-height:0; overflow:auto; padding:14px 16px; display:grid; align-content:start; gap:10px; }
    .ds-msg { padding:10px 12px; background:#fff; border:1px solid #e6e3dc; font-size:12.5px; line-height:1.6; color:#2b2927; white-space:pre-wrap; word-break:break-word; }
    .ds-msg.user { background:#f2f0eb; }
    .ds-trade { padding:9px 11px; border:1px solid #dbd8d0; background:#fff; display:grid; gap:3px; font-size:12px; }
    .ds-grill { padding:9px 11px; border-left:2px solid #ff7a1a; background:#fff8f2; font-size:12px; }
    .ds-cfoot { border-top:1px solid #e6e3dc; background:#fff; padding:10px 14px; display:grid; gap:8px; }
    .ds-rule-box { padding:10px; background:#f7f6f2; border:1px solid #141213; display:grid; gap:6px; }
    .ds-rule-box input { border:1px solid #ccc8be; background:#fff; padding:6px 8px; font-size:12px; color:#141213; }
  `;
  document.head.appendChild(st);
}

function truncVis(str, max) {
  let w = 0, out = '';
  for (const ch of String(str || '')) {
    const cw = /[\u2e80-\uffff]/.test(ch) ? 2 : 1;
    if (w + cw > max) return `${out}…`;
    w += cw; out += ch;
  }
  return out;
}

function renderGraphSvg(graph, ticket, selectedNodeId) {
  const nodes = graph?.nodes || [];
  const edges = graph?.edges || [];
  const ticketNodes = new Set(ticket?.linkedGraphNodeIds || []);
  const cols = {
    boundary: nodes.filter((n) => n.kind === 'service' || n.kind === 'boundary'),
    entity: nodes.filter((n) => n.kind === 'entity'),
    rule: nodes.filter((n) => n.kind === 'rule'),
  };
  const colKeys = ['boundary', 'entity', 'rule'];
  const titles = { boundary: '服务与边界', entity: '核心实体', rule: '铁律约束' };
  const nodeW = 176, nodeH = 60, gapX = 36, gapY = 20, padX = 18, padY = 40;
  const maxR = Math.max(1, ...colKeys.map((k) => cols[k].length));
  const W = padX * 2 + 3 * nodeW + 2 * gapX;
  const H = Math.max(360, padY + maxR * (nodeH + gapY) + 28);

  const pos = new Map();
  colKeys.forEach((k, ci) => {
    const x = padX + ci * (nodeW + gapX);
    cols[k].forEach((n, ri) => {
      const y = padY + ri * (nodeH + gapY);
      pos.set(n.id, { x, y, cx: x + nodeW / 2, cy: y + nodeH / 2, node: n });
    });
  });

  const focusId = desLocal.hoverNodeId || selectedNodeId;
  const neighbors = new Set(focusId ? [focusId] : []);
  if (focusId) {
    for (const e of edges) {
      if (e.from === focusId) neighbors.add(e.to);
      if (e.to === focusId) neighbors.add(e.from);
    }
  }

  return `
  <svg viewBox="0 0 ${W} ${H}" style="width:100%;height:100%;min-height:360px;display:block">
    <defs>
      ${[...pos.values()].map(({ x, y, node }) => `<clipPath id="dc-${esc(node.id)}"><rect x="${x + 10}" y="${y}" width="${nodeW - 18}" height="${nodeH}"/></clipPath>`).join('')}
    </defs>
    ${colKeys.map((k, ci) => `<text x="${padX + ci * (nodeW + gapX)}" y="24" fill="#7d7973" font-family="IBM Plex Mono,monospace" font-size="10.5" font-weight="600">${titles[k]}</text>`).join('')}
    ${edges.map((e) => {
      const a = pos.get(e.from), b = pos.get(e.to);
      if (!a || !b) return '';
      const x1 = a.x < b.x ? a.x + nodeW : a.x;
      const x2 = a.x < b.x ? b.x : b.x + nodeW;
      const mx = (x1 + x2) / 2;
      const hi = focusId && (e.from === focusId || e.to === focusId);
      return `
        <path d="M ${x1} ${a.cy} C ${mx} ${a.cy}, ${mx} ${b.cy}, ${x2} ${b.cy}" fill="none"
          stroke="${hi ? '#ff7a1a' : '#333033'}" stroke-width="${hi ? 1.8 : 1.1}" opacity="${focusId && !hi ? 0.25 : 0.9}"/>
        ${hi && e.label ? `<text x="${mx}" y="${(a.cy + b.cy) / 2 - 4}" text-anchor="middle" fill="#ff7a1a" font-family="IBM Plex Mono,monospace" font-size="9.5">${esc(e.label)}</text>` : ''}`;
    }).join('')}
    ${[...pos.values()].map(({ x, y, node }) => {
      const isSel = node.id === selectedNodeId;
      const inT = ticketNodes.has(node.id);
      const dim = desLocal.hoverNodeId && !neighbors.has(node.id);
      const accent = node.kind === 'rule' ? '#c2f63a' : node.kind === 'entity' ? '#ecebe7' : '#ff7a1a';
      return `
        <g class="ds-gnode ${isSel ? 'sel' : ''} ${inT ? 'in-ticket' : ''} ${dim ? 'dim' : ''}" data-ds-node="${esc(node.id)}">
          <title>${esc(node.label)} — ${esc(node.summary || '')}</title>
          <rect class="box" x="${x}" y="${y}" width="${nodeW}" height="${nodeH}"/>
          <rect x="${x}" y="${y}" width="3" height="${nodeH}" fill="${accent}"/>
          <g clip-path="url(#dc-${esc(node.id)})">
            <text x="${x + 12}" y="${y + 24}" fill="#fbfbf9" font-family="sans-serif" font-size="12.5" font-weight="600">${node.kind === 'rule' ? '🔒 ' : ''}${esc(truncVis(node.label, 20))}</text>
            <text x="${x + 12}" y="${y + 44}" fill="#8c8882" font-family="IBM Plex Mono,monospace" font-size="10">${esc(truncVis(node.summary || '', 26))}</text>
          </g>
        </g>`;
    }).join('')}
  </svg>`;
}

export function renderDesign(state) {
  ensureDesignStyles();
  const proj = state.project;
  const tickets = proj.designTickets || [];
  const activeTid = state.activeDesignTicketId || state.selectedDesignTicketId || tickets[0]?.id || '';
  const ticket = tickets.find((t) => t.id === activeTid) || tickets[0] || null;
  const sections = proj.prd?.sections || [];
  const prdBlock = ticket
    ? sections.find((s) => (ticket.linkedPrdBlockIds || []).includes(s.id)) || sections[0]
    : sections[0];
  const graph = proj.graph || { nodes: [], edges: [], consultations: [] };
  const selNodeId = state.selectedGraphNodeId || ticket?.linkedGraphNodeIds?.[0] || graph.nodes[0]?.id || '';
  const selNode = graph.nodes.find((n) => n.id === selNodeId) || graph.nodes[0] || null;
  const consults = (graph.consultations || []).filter((c) => !selNode || c.nodeId === selNode.id).slice(-8);

  return `
  <div class="ds-wrap">
    <!-- 左：极简分配给我的 JIRA 任务卡 -->
    <aside class="ds-left">
      <div class="ds-lhead">
        <span>分配给我的任务</span>
        <span style="font:500 10.5px/1 var(--rh-f-mono);color:#8c8882">${tickets.length}</span>
      </div>
      <div class="ds-list">
        ${tickets.map((t) => {
          const blk = sections.find((s) => (t.linkedPrdBlockIds || []).includes(s.id));
          return `
            <button class="ds-ticket ${esc(t.priority || 'P1')} ${t.id === ticket?.id ? 'on' : ''}" data-ds-ticket="${esc(t.id)}">
              <div class="ds-ticket-top">
                <span>${esc(t.id)} · ${esc(t.priority || 'P1')}</span>
                <span>${blk ? `§${esc(blk.code)}` : ''}</span>
              </div>
              <div class="ds-ticket-title">${esc(t.title)}</div>
              <div class="ds-ticket-sub">
                <span>${esc(t.assignee || '我')}</span>
                <span>${esc((t.repoIds || []).join(', ').replace(/repo_/g, ''))}</span>
              </div>
            </button>`;
        }).join('') || '<div style="font-size:12px;color:#8c8882;padding:8px">暂无分配的设计任务</div>'}
      </div>
    </aside>

    <!-- 右：1行精简 PRD 上下文 + 宽敞图谱与副驾 -->
    <section class="ds-main">
      ${prdBlock ? `
        <div class="ds-prd-bar">
          <div class="ds-prd-row">
            <span class="ds-prd-pill">PRD §${esc(prdBlock.code)}</span>
            <span class="ds-prd-ttl">${esc(prdBlock.title)}</span>
            <button class="ds-btn" id="btn-ds-toggle-prd">${desLocal.prdExpanded ? '收起原文' : '展开 PRD 原文'}</button>
            <button class="ds-btn" id="btn-ds-jump-prd">↗ 跳转 PRD</button>
            ${ticket ? `<button class="ds-btn solid" id="btn-ds-dispatch">→ 派发到开发</button>` : ''}
          </div>
          ${desLocal.prdExpanded ? `
            <div class="ds-prd-expand">
              <div>${esc(prdBlock.body)}</div>
              ${(prdBlock.acceptance || []).length ? `<div style="font-size:12px;color:#1f6f4a">${prdBlock.acceptance.map((a) => `✓ ${esc(a)}`).join(' &nbsp;·&nbsp; ')}</div>` : ''}
            </div>` : ''}
        </div>` : ''}

      <div class="ds-split">
        <div class="ds-graph">
          <div class="ds-ghd">
            <span>工程知识图谱 · ${graph.nodes.length} 节点</span>
            <span>橙虚线 = 本任务相关 · 点击节点进入讨论</span>
          </div>
          <div class="ds-gsvg-wrap">${renderGraphSvg(graph, ticket, selNode?.id)}</div>
        </div>

        <div class="ds-copilot">
          <div class="ds-chd">
            <div>
              <div style="font:700 13.5px/1.2 var(--rh-f-ui)">${esc(selNode?.label || '设计副驾')}</div>
              <div style="font-size:11.5px;color:#7d7973;margin-top:2px">${esc(selNode?.summary || '点击左侧节点分析权衡与边界')}</div>
            </div>
          </div>

          <div class="ds-feed" id="ds-feed">
            ${consults.length ? consults.map((c) => `
              <div class="ds-msg ${c.role === 'user' ? 'user' : ''}">
                <div>${esc(c.text)}</div>
                ${(c.tradeoffs || []).length ? `
                  <div style="display:grid;gap:6px;margin-top:8px">
                    ${c.tradeoffs.map((tr) => `
                      <div class="ds-trade">
                        <strong>${esc(tr.name || tr.title)}</strong>
                        <div style="color:#1f6f4a">利：${esc(tr.pros || '')}</div>
                        <div style="color:#8c2216">弊：${esc(tr.cons || '')}</div>
                      </div>`).join('')}
                  </div>` : ''}
                ${(c.grillQuestions || []).length ? `
                  <div style="display:grid;gap:6px;margin-top:8px">
                    ${c.grillQuestions.map((g) => `<div class="ds-grill"><b>追问：</b>${esc(typeof g === 'string' ? g : g.question)}</div>`).join('')}
                  </div>` : ''}
              </div>`).join('') : `
              <div class="ds-msg" style="color:#6b6865">
                针对「<b>${esc(selNode?.label || '当前节点')}</b>」，可直接点击下方「方案权衡」或「/grill-me」排查需求未提的工程隐含边界，拍板后固化为图谱铁律。
              </div>`}
          </div>

          <div class="ds-cfoot">
            ${desLocal.showRuleForm ? `
              <div class="ds-rule-box">
                <div style="display:flex;justify-content:space-between;font:600 11px/1 var(--rh-f-mono)">
                  <span>🔒 固化为图谱铁律</span>
                  <button class="ds-btn" id="btn-ds-cancel-rule" style="padding:2px 6px">取消</button>
                </div>
                <input id="inp-ds-rtitle" value="${esc(desLocal.newRuleTitle)}" placeholder="铁律短标题（如：0元单跳过支付网关）">
                <input id="inp-ds-rtext" value="${esc(desLocal.newRuleText)}" placeholder="不可违背的具体约束细则">
                <button class="ds-btn solid" id="btn-ds-commit-rule">确认固化回图谱</button>
              </div>` : ''}

            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button class="ds-btn" data-ds-mode="tradeoff">⚖ 方案权衡</button>
              <button class="ds-btn" data-ds-mode="grill">🔥 /grill-me</button>
              <button class="ds-btn" id="btn-ds-open-rule" style="margin-left:auto">🔒 + 固化铁律</button>
            </div>
            <div style="display:flex;gap:6px">
              <input id="inp-ds-chat" style="flex:1;border:1px solid #d5d1c8;background:#fbfbf9;padding:7px 9px;font-size:12.5px" placeholder="讨论设计细节或追问边界...">
              <button class="ds-btn solid" id="btn-ds-send">发送</button>
            </div>
          </div>
        </div>
      </div>
    </section>
  </div>`;
}

export function bindDesign(root, ctx) {
  const { state, api, render, showToast } = ctx;
  const pid = state.project?.id;
  if (!pid) return;
  const tickets = state.project.designTickets || [];
  const ticket = tickets.find((t) => t.id === (state.activeDesignTicketId || state.selectedDesignTicketId)) || tickets[0] || null;
  const sections = state.project.prd?.sections || [];
  const prdBlock = ticket ? sections.find((s) => (ticket.linkedPrdBlockIds || []).includes(s.id)) || sections[0] : sections[0];
  const graph = state.project.graph || { nodes: [] };
  const selNodeId = state.selectedGraphNodeId || ticket?.linkedGraphNodeIds?.[0] || graph.nodes[0]?.id || '';

  root.querySelectorAll('[data-ds-ticket]').forEach((b) => {
    b.addEventListener('click', () => {
      const tid = b.dataset.dsTicket;
      const t = tickets.find((x) => x.id === tid);
      state.activeDesignTicketId = tid;
      state.selectedDesignTicketId = tid;
      if (t?.linkedGraphNodeIds?.[0]) state.selectedGraphNodeId = t.linkedGraphNodeIds[0];
      desLocal.prdExpanded = false;
      render();
    });
  });

  root.querySelector('#btn-ds-toggle-prd')?.addEventListener('click', () => { desLocal.prdExpanded = !desLocal.prdExpanded; render(); });
  root.querySelector('#btn-ds-jump-prd')?.addEventListener('click', () => {
    if (prdBlock) ctx.jumpToPrdBlock?.(prdBlock.id, { openTrace: true });
  });
  root.querySelector('#btn-ds-dispatch')?.addEventListener('click', async () => {
    if (!ticket) return;
    const j = await api(`/api/projects/${pid}/design-tickets/${encodeURIComponent(ticket.id)}/dispatch-dev`, { method: 'POST', body: '{}' });
    if (j.project) state.project = j.project;
    showToast(`已派发至 04 开发看板（${j.card?.id || ticket.id}）`);
    if (j.card?.id) ctx.jumpToDevTask?.(j.card.id);
    else render();
  });

  root.querySelectorAll('[data-ds-node]').forEach((g) => {
    g.addEventListener('click', () => { state.selectedGraphNodeId = g.dataset.dsNode; render(); });
  });

  async function consult(mode, msg = '') {
    const j = await api(`/api/projects/${pid}/graph/consult`, {
      method: 'POST',
      body: JSON.stringify({ nodeId: selNodeId, ticketId: ticket?.id, mode, message: msg }),
    });
    if (j.project) state.project = j.project;
    render();
    const f = root.querySelector('#ds-feed');
    if (f) f.scrollTop = f.scrollHeight;
  }

  root.querySelectorAll('[data-ds-mode]').forEach((b) => {
    b.addEventListener('click', () => consult(b.dataset.dsMode, b.dataset.dsMode === 'grill' ? '请对我做 /grill-me 边界拷问' : '请做多方案架构权衡分析'));
  });
  const sendChat = () => {
    const val = root.querySelector('#inp-ds-chat')?.value?.trim();
    if (!val) return;
    consult('chat', val);
  };
  root.querySelector('#btn-ds-send')?.addEventListener('click', sendChat);
  root.querySelector('#inp-ds-chat')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); sendChat(); }
  });

  root.querySelector('#btn-ds-open-rule')?.addEventListener('click', () => { desLocal.showRuleForm = !desLocal.showRuleForm; render(); });
  root.querySelector('#btn-ds-cancel-rule')?.addEventListener('click', () => { desLocal.showRuleForm = false; render(); });
  root.querySelector('#btn-ds-commit-rule')?.addEventListener('click', async () => {
    const title = root.querySelector('#inp-ds-rtitle')?.value?.trim();
    const rule = root.querySelector('#inp-ds-rtext')?.value?.trim();
    if (!title || !rule) return showToast('请填写铁律标题和细则', true);
    const j = await api(`/api/projects/${pid}/graph/commit-rule`, {
      method: 'POST',
      body: JSON.stringify({ nodeId: selNodeId, ticketId: ticket?.id, title, rule, severity: 'P0' }),
    });
    if (j.project) state.project = j.project;
    desLocal.showRuleForm = false;
    desLocal.newRuleTitle = '';
    desLocal.newRuleText = '';
    showToast('🔒 已固化为知识图谱铁律');
    render();
  });
}
