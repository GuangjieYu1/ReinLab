// Requirements right panel: DSH agent chat + one-line lineage trace.
const STYLE_ID = 'ox-rq-panel-style';
const CSS = `
.ox-rq-panel{display:flex;flex-direction:column;height:100%;min-height:0;position:relative}
.ox-rq-head{display:flex;align-items:center;gap:14px;padding:0 12px;border-bottom:1px solid var(--ox-line,#2a2a2a);position:relative}
#ox-tether-target{position:absolute;left:-4px;top:50%;width:8px;height:8px;margin-top:-4px;border-radius:50%;background:var(--ox-signal,#7cf);box-shadow:0 0 8px var(--ox-signal,#7cf)}
.ox-rq-tab{background:none;border:0;padding:10px 2px;color:inherit;opacity:.6;cursor:pointer;border-bottom:2px solid transparent}
.ox-rq-tab.is-on{opacity:1;border-bottom-color:var(--ox-signal,#7cf)}
.ox-rq-head .ox-rq-x{margin-left:auto}
.ox-rq-body{flex:1;overflow:auto;padding:12px;display:flex;flex-direction:column;gap:10px}
.ox-rq-msg{padding:8px 10px;border-radius:6px;line-height:1.5;white-space:pre-wrap}
.ox-rq-msg.is-user{align-self:flex-end;background:rgba(124,204,255,.08);max-width:85%}
.ox-rq-msg.is-agent{border-left:2px solid var(--ox-signal,#7cf)}
.ox-rq-chips{display:flex;flex-wrap:wrap;gap:6px}
.ox-rq-card{border:1px solid var(--ox-line,#2a2a2a);border-radius:6px;padding:10px;display:flex;flex-direction:column;gap:6px}
.ox-rq-comp{border-top:1px solid var(--ox-line,#2a2a2a);padding:10px 12px;display:flex;flex-direction:column;gap:8px}
.ox-rq-modes{display:flex;gap:4px}
.ox-rq-meta{display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px}
.ox-rq-row{display:flex;gap:6px;align-items:center}
.ox-rq-row .ox-input{flex:1}
.ox-rq-comp textarea.ox-input{min-height:64px;resize:vertical}
.ox-chain .ox-rq-hop{cursor:pointer}
.ox-chain .ox-rq-hop.is-empty{opacity:.4;cursor:default}
.ox-rq-ev .ox-rq-q{font-style:italic;opacity:.9}
`;

function ensureStyle() {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  const s = document.createElement('style');
  s.id = STYLE_ID; s.textContent = CSS; document.head.appendChild(s);
}

const md = (t, esc) => esc(String(t ?? '')).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
const ids = (v) => (Array.isArray(v) ? v : v ? [v] : []).map((x) => (typeof x === 'string' ? x : x?.id || x?.code)).filter(Boolean);

function renderAgent(state, local, esc) {
  const log = state.project?.reqAgentLog || [];
  const d = local.lastAgentData || {};
  const msgs = log.map((m) => {
    const who = m.role === 'user' ? 'is-user' : 'is-agent';
    return `<div class="ox-rq-msg ${who}">${md(m.text ?? m.content, esc)}</div>`;
  }).join('') || `<div class="ox-micro">把原始需求（文本 / URL / PDF）丢进来，DSH 会整理成 PRD 草稿。</div>`;
  const qs = d.clarifyingQuestions || [];
  const chips = qs.length ? `<div class="ox-rq-chips">${qs.map((q, i) =>
    `<button class="ox-btn ox-btn--line ox-btn--sm" data-rq-clarify="${i}">${esc(q.question ?? q)}</button>`).join('')}</div>` : '';
  const draft = d.proposedDraft ? `<div class="ox-rq-card">
      <div class="ox-rq-row"><span class="ox-badge">草稿</span><span class="ox-micro">${esc(d.proposedDraft.title || '')}</span></div>
      <div class="ox-micro">${md(String(d.proposedDraft.body ?? d.proposedDraft.text ?? '').slice(0, 280), esc)}</div>
      <div><button class="ox-btn ox-btn--signal ox-btn--sm" data-rq-apply>写入 PRD 草稿区</button></div></div>` : '';
  const m = local.inputMode || 'text';
  const tab = (k, label) => `<button class="ox-btn ox-btn--sm ${m === k ? 'ox-btn--signal' : 'ox-btn--quiet'}" data-rq-mode="${k}">${label}</button>`;
  const input = m === 'url'
    ? `<input class="ox-input" id="ox-rq-in" type="url" placeholder="https://…">`
    : m === 'pdf'
      ? `<div class="ox-rq-row"><input class="ox-input" id="ox-rq-file" type="file" accept=".pdf,.md,.txt,.json"><span class="ox-micro ox-mono">${esc(local.pendingFile?.name || '')}</span></div>`
      : `<textarea class="ox-input" id="ox-rq-in" placeholder="粘贴需求原文…"></textarea>`;
  const meta = local.showMeta ? `<div class="ox-rq-meta">
      <input class="ox-input" id="ox-rq-ch" placeholder="渠道" value="${esc(local.channelType || '')}">
      <input class="ox-input" id="ox-rq-au" placeholder="提出人" value="${esc(local.author || '')}">
      <input class="ox-input" id="ox-rq-at" type="datetime-local" value="${esc(local.receivedAt || '')}"></div>` : '';
  return `<div class="ox-rq-body">${msgs}${chips}${draft}</div>
    <div class="ox-rq-comp">
      <div class="ox-rq-row"><div class="ox-rq-modes">${tab('text', '文本')}${tab('url', '🔗 URL')}${tab('pdf', '📄 PDF')}</div>
        <button class="ox-btn ox-btn--quiet ox-btn--sm" data-rq-meta style="margin-left:auto">${local.showMeta ? '▾' : '▸'} 来源信息</button></div>
      ${meta}${input}
      <div class="ox-rq-row" style="justify-content:flex-end"><button class="ox-btn ox-btn--signal ox-btn--sm" data-rq-send>发送</button></div>
    </div>`;
}

function renderTrace(state, local, activeSec, esc) {
  if (!activeSec) return `<div class="ox-rq-body"><div class="ox-micro">先在左侧选一个 PRD 章节。</div></div>`;
  const L = local.lineageCache?.[activeSec.id] || {};
  const hop = (kind, label, list) => {
    const v = ids(list);
    return `<span class="ox-rq-hop ${v.length ? '' : 'is-empty'}" data-rq-hop="${kind}" data-rq-id="${esc(v[0] || '')}">${esc(label)}${v.length ? ` <span class="ox-mono">${esc(v.join(', '))}</span>` : ''}</span>`;
  };
  const chain = `<div class="ox-chain">${[
    hop('source', '源需求', L.sources || L.source || L.evidence),
    `<span class="ox-rq-hop" data-rq-hop="prd" data-rq-id="${esc(activeSec.id)}">PRD <span class="ox-mono">§${esc(activeSec.code || activeSec.id)}</span></span>`,
    hop('design', '设计', L.designTickets || L.design || L.tickets),
    hop('dev', '开发', L.devTasks || L.dev || L.tasks),
    hop('wiki', 'Wiki', L.wikiPages || L.wiki),
    hop('verify', '验收', L.verifyScenarios || L.verify || L.scenarios),
  ].join(' ▸ ')}</div>`;
  const fc = local.forecastCache?.[activeSec.id];
  const fcHtml = fc ? `<div class="ox-rq-card">${(fc.predictions || fc.items || fc.forecasts || [fc]).map((f) =>
    `<div class="ox-micro" style="line-height:1.5;color:var(--ox-fg-2)">✦ <b>${esc(f.title ?? f.text ?? f.summary ?? '')}</b>${f.rationale ? ` — ${esc(f.rationale)}` : ''}</div>`).join('')}</div>` : '';
  const ev = (state.project?.evidence || [])
    .filter((e) => (activeSec.evidenceIds || []).includes(e.id) || (e.linkedBlockIds || []).includes(activeSec.id) || e.sectionId === activeSec.id || e.secId === activeSec.id || (e.sections || []).includes(activeSec.id))
    .sort((a, b) => String(a.receivedAt || a.at || '').localeCompare(String(b.receivedAt || b.at || '')));
  const cards = ev.map((e) => `<div class="ox-rq-card ox-rq-ev">
      <div class="ox-rq-row"><span class="ox-badge">${esc(e.channelType || e.channel || '未知渠道')}</span>
        <span class="ox-micro ox-mono">${esc(e.receivedAt || e.at || '时间未知')}</span>
        <span class="ox-micro">${esc(e.author || '未知')}</span></div>
      <div class="ox-rq-q">“${esc(e.quote || e.text || '')}”</div>
      ${e.why ? `<div class="ox-micro"><strong>Why：</strong>${md(e.why, esc)}</div>` : ''}</div>`).join('')
    || `<div class="ox-micro">该章节暂无原始证据。</div>`;
  return `<div class="ox-rq-body">${chain}
    <div><button class="ox-btn ox-btn--line ox-btn--sm" data-rq-forecast>✦ AI 预判后续需求</button></div>
    ${fcHtml}${cards}</div>`;
}

export function renderReqRightPanel(state, local, activeSec, esc) {
  ensureStyle();
  const t = local.rightTab || 'agent';
  return `<div class="ox-rq-panel">
    <div class="ox-rq-head"><span id="ox-tether-target"></span>
      <button class="ox-rq-tab ${t === 'agent' ? 'is-on' : ''}" data-rq-rtab="agent">◈ DSH 助手</button>
      <button class="ox-rq-tab ${t === 'trace' ? 'is-on' : ''}" data-rq-rtab="trace">↗ 一条线溯源</button>
      <button class="ox-btn ox-btn--quiet ox-btn--sm ox-rq-x" id="ox-rq-close-right" title="收起">×</button>
    </div>
    ${t === 'trace' ? renderTrace(state, local, activeSec, esc) : renderAgent(state, local, esc)}
  </div>`;
}

export function bindReqRightPanel(root, ctx, local, activeSec, ensureLineage) {
  const { state, api, render, showToast } = ctx;
  const pid = state.project?.id;
  const $ = (s) => root.querySelector(s);
  const on = (sel, fn) => root.querySelectorAll(sel).forEach((el) => el.addEventListener('click', (e) => fn(el, e)));
  const post = async (path, body) => {
    try { return await api(`/api/projects/${encodeURIComponent(pid)}${path}`, { method: 'POST', body }); }
    catch (err) { showToast?.(`请求失败：${err?.message || err}`); return null; }
  };
  const absorb = (r) => {
    if (!r) return;
    if (r.reqAgentLog) state.project.reqAgentLog = r.reqAgentLog;
    if (r.project) Object.assign(state.project, r.project);
    local.lastAgentData = r.agent || r.data || r;
  };

  on('[data-rq-rtab]', (el) => {
    local.rightTab = el.dataset.rqRtab;
    if (local.rightTab === 'trace' && activeSec) ensureLineage?.(activeSec.id);
    render();
  });
  $('#ox-rq-close-right')?.addEventListener('click', () => { local.rightCollapsed = true; render(); });

  // agent tab
  on('[data-rq-mode]', (el) => { local.inputMode = el.dataset.rqMode; render(); });
  on('[data-rq-meta]', () => {
    local.channelType = $('#ox-rq-ch')?.value ?? local.channelType;
    local.author = $('#ox-rq-au')?.value ?? local.author;
    local.receivedAt = $('#ox-rq-at')?.value ?? local.receivedAt;
    local.showMeta = !local.showMeta; render();
  });
  $('#ox-rq-file')?.addEventListener('change', (e) => { local.pendingFile = e.target.files?.[0] || null; });
  on('[data-rq-clarify]', async (el) => {
    const q = local.lastAgentData?.clarifyingQuestions?.[Number(el.dataset.rqClarify)];
    el.disabled = true;
    absorb(await post('/prd/agent-clarify', { message: q?.question ?? q, question: q?.question ?? q, currentDraft: local.lastAgentData?.proposedDraft, targetSectionId: activeSec?.id }));
    render();
  });
  on('[data-rq-apply]', async (el) => {
    el.disabled = true;
    const r = await post('/prd/agent-clarify', { message: '写入草稿区', applyAsDraft: true, currentDraft: local.lastAgentData?.proposedDraft, targetSectionId: activeSec?.id });
    if (r) { absorb(r); showToast?.('已写入 PRD 草稿区'); }
    render();
  });
  on('[data-rq-send]', async (el) => {
    const mode = local.inputMode || 'text';
    const meta = {
      channelType: $('#ox-rq-ch')?.value ?? local.channelType ?? '',
      author: $('#ox-rq-au')?.value ?? local.author ?? '',
      receivedAt: $('#ox-rq-at')?.value ?? local.receivedAt ?? '',
    };
    Object.assign(local, meta);
    const body = { inputKind: mode, mode, ...meta, targetSectionId: activeSec?.id };
    if (mode === 'pdf') {
      const f = local.pendingFile;
      if (!f) return showToast?.('先选一个文件');
      const buf = new Uint8Array(await f.arrayBuffer());
      let bin = ''; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
      Object.assign(body, { fileName: f.name, mimeType: f.type, fileBase64: btoa(bin) });
    } else {
      const v = $('#ox-rq-in')?.value?.trim();
      if (!v) return showToast?.('内容为空');
      body[mode === 'url' ? 'url' : 'rawText'] = v;
    }
    el.disabled = true; el.textContent = '发送中…';
    const r = await post('/prd/agent-intake', body);
    if (r) { absorb(r); local.pendingFile = null; }
    render();
  });

  // trace tab
  on('[data-rq-hop]', (el) => {
    const id = el.dataset.rqId;
    if (!id || el.classList.contains('is-empty')) return;
    const k = el.dataset.rqHop;
    if (k === 'design') ctx.jumpToDesignTicket?.(id);
    else if (k === 'dev') ctx.jumpToDevTask?.(id);
    else if (k === 'wiki') ctx.jumpToWiki?.(id);
    else if (k === 'verify') ctx.jumpToVerifyScenario?.(id);
    else if (k === 'source') { local.rightTab = 'trace'; root.querySelector('.ox-rq-ev')?.scrollIntoView({ behavior: 'smooth' }); }
  });
  on('[data-rq-forecast]', async (el) => {
    if (!activeSec) return;
    el.disabled = true; el.textContent = '预判中…';
    const r = await post('/lineage/forecast', { blockId: activeSec.id });
    if (r) (local.forecastCache ||= {})[activeSec.id] = r.forecast || r;
    render();
  });
  if (local.rightTab === 'trace' && activeSec && !local.lineageCache?.[activeSec.id]) ensureLineage?.(activeSec.id);
}
