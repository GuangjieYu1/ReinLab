// 02 需求 REQ · 极简低认知负担版（安静目录树 + 居中可编辑规范 PRD/草稿门禁 + 右侧极简 DSH 对话助手 / 一条线溯源）
import { esc } from './overall.js';

const CHANNEL_MAP = {
  wechat: { label: '微信', color: '#1f6f4a' },
  feishu: { label: '飞书', color: '#2458b8' },
  meeting: { label: '会议', color: '#5c4b37' },
  customer: { label: '客户', color: '#c45b0a' },
  ticket: { label: '工单', color: '#c93b2b' },
  issue: { label: 'Issue', color: '#5b3ea8' },
  url: { label: 'URL', color: '#1f6f4a' },
  pdf: { label: 'PDF', color: '#b43426' },
  verbal: { label: '口述', color: '#6b6865' },
};

const reqLocal = {
  editingId: null,
  draftTitle: '',
  draftBody: '',
  draftAcc: '',
  draftWhy: '',
  rightTab: 'agent', // 'agent' | 'trace'
  rightOpen: true,
  inputMode: 'text', // 'text' | 'url' | 'pdf'
  showMeta: false,
  channelType: 'feishu',
  author: '我',
  receivedAt: '',
  pendingFile: null,
  pendingUrl: '',
  lineageCache: {},
  forecastCache: {},
  lastAgentData: null,
  collapsedGroups: new Set(),
};

function ensureReqStyles() {
  if (document.getElementById('engr-req-minimal-css')) return;
  const st = document.createElement('style');
  st.id = 'engr-req-minimal-css';
  st.textContent = `
    .rq-wrap { display:grid; grid-template-columns:228px minmax(0,1fr) 332px; height:100%; min-height:0; background:#f7f6f2; color:#141213; }
    .rq-wrap.no-right { grid-template-columns:228px minmax(0,1fr); }
    .rq-left { border-right:1px solid #e0ddd6; background:#f2f0eb; display:flex; flex-direction:column; min-width:0; min-height:0; }
    .rq-tabs { display:flex; gap:14px; padding:12px 14px 0; border-bottom:1px solid #e0ddd6; }
    .rq-tab { border:0; background:none; padding:0 0 9px; font:600 12px/1 var(--rh-f-ui); color:#7d7973; border-bottom:2px solid transparent; cursor:pointer; }
    .rq-tab.on { color:#141213; border-bottom-color:#ff7a1a; }
    .rq-tree { flex:1; overflow:auto; padding:10px 8px 16px; }
    .rq-grp { margin-bottom:10px; }
    .rq-grp-hd { width:100%; border:0; background:none; display:flex; align-items:center; justify-content:space-between; padding:4px 8px; font:600 10.5px/1.2 var(--rh-f-mono); color:#8b8780; letter-spacing:.04em; cursor:pointer; }
    .rq-grp-hd:hover { color:#141213; }
    .rq-item { width:100%; border:0; background:none; text-align:left; padding:7px 8px 7px 10px; border-left:2px solid transparent; display:flex; align-items:flex-start; gap:7px; color:#3d3b38; font-size:12.5px; line-height:1.35; cursor:pointer; }
    .rq-item:hover { background:#e9e6df; }
    .rq-item.on { background:#fff; border-left-color:#ff7a1a; color:#141213; font-weight:600; }
    .rq-dot { width:6px; height:6px; border-radius:50%; margin-top:5px; flex:none; background:#1f6f4a; }
    .rq-dot.draft { background:#ff7a1a; }
    .rq-dot.blocked { background:#d6402b; }
    .rq-item-txt { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; }
    .rq-item-cnt { font:500 10px/1 var(--rh-f-mono); color:#9a9792; margin-top:2px; flex:none; }

    .rq-intake-row { width:100%; border:0; border-bottom:1px solid #e6e3dc; background:none; text-align:left; padding:9px 8px; display:grid; gap:4px; cursor:pointer; }
    .rq-intake-row:hover { background:#fff; }
    .rq-intake-top { display:flex; align-items:center; justify-content:space-between; gap:6px; min-width:0; }
    .rq-ch { font:600 10px/1.2 var(--rh-f-mono); padding:2px 5px; color:#fff; flex:0 1 auto; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .rq-time { font:400 10px/1 var(--rh-f-mono); color:#8c8882; flex:none; white-space:nowrap; }
    .rq-intake-ttl { font:600 12px/1.35 var(--rh-f-ui); color:#1f1d1b; }
    .rq-intake-sub { display:flex; justify-content:space-between; font:400 10.5px/1 var(--rh-f-mono); color:#7d7973; }

    .rq-center { min-width:0; min-height:0; overflow:auto; background:#fbfbf9; position:relative; }
    .rq-sheet { max-width:740px; margin:0 auto; padding:28px 36px 80px; }
    .rq-sheet-hd { display:flex; align-items:baseline; justify-content:space-between; gap:12px; padding-bottom:18px; border-bottom:1px solid #e6e3dc; margin-bottom:24px; }
    .rq-sheet-hd h1 { margin:0; font:700 22px/1.25 var(--rh-f-display); letter-spacing:-.01em; color:#141213; }
    .rq-sheet-meta { display:flex; align-items:center; gap:10px; font:500 11px/1 var(--rh-f-mono); color:#8c8882; }
    .rq-sec { padding:18px 0 22px; border-bottom:1px solid #eceae4; transition:background 220ms; }
    .rq-sec.is-active { background:linear-gradient(90deg, rgba(255,122,26,.04), transparent 65%); margin:0 -14px; padding:18px 14px 22px; }
    .rq-sec.is-jumped { outline:1.5px solid #ff7a1a; background:#fff7f0; margin:0 -14px; padding:18px 14px 22px; }
    .rq-sec-top { display:flex; align-items:center; gap:8px; margin-bottom:8px; }
    .rq-code { font:700 11px/1 var(--rh-f-mono); color:#ff7a1a; }
    .rq-sec-top h2 { margin:0; font:700 15.5px/1.3 var(--rh-f-ui); color:#141213; flex:1; min-width:0; }
    .rq-actions { display:flex; align-items:center; gap:6px; opacity:.78; }
    .rq-sec:hover .rq-actions, .rq-sec.is-active .rq-actions { opacity:1; }
    .rq-link-btn { border:1px solid transparent; background:none; padding:3px 7px; font:500 11px/1.2 var(--rh-f-mono); color:#6b6865; cursor:pointer; }
    .rq-link-btn:hover { border-color:#d5d1c8; color:#141213; background:#f2f0eb; }
    .rq-link-btn.accent { color:#c45b0a; background:#fff3e8; border-color:#f5cfa8; }
    .rq-prose { margin:0; font:400 14.5px/1.85 var(--rh-f-read); color:#2b2927; }
    .rq-acc { list-style:none; margin:12px 0 0; padding:0; display:grid; gap:5px; }
    .rq-acc li { font-size:12.5px; color:#524f4b; padding-left:16px; position:relative; }
    .rq-acc li::before { content:'✓'; position:absolute; left:0; color:#1f6f4a; font-weight:700; font-size:11px; }

    .rq-draft-box { margin-top:14px; padding:12px 14px; background:#fff9f2; border:1px solid #f0c294; border-left:3px solid #ff7a1a; display:grid; gap:8px; }
    .rq-draft-box.blocked { background:#fff5f4; border-color:#ebb2aa; border-left-color:#d6402b; }
    .rq-edit-form { margin-top:12px; padding:14px; background:#f7f6f2; border:1px solid #d9d6ce; display:grid; gap:10px; }
    .rq-edit-form input, .rq-edit-form textarea { width:100%; border:1px solid #ccc8be; background:#fff; padding:8px 10px; font-size:13px; color:#141213; }
    .rq-edit-form textarea { min-height:84px; resize:vertical; font-family:var(--rh-f-read); line-height:1.65; }

    .rq-right { border-left:1px solid #e0ddd6; background:#f7f6f2; display:flex; flex-direction:column; min-width:0; min-height:0; }
    .rq-rhead { display:flex; align-items:center; justify-content:space-between; padding:10px 14px 0; border-bottom:1px solid #e0ddd6; background:#f2f0eb; }
    .rq-rbody { flex:1; min-height:0; overflow:auto; padding:14px; display:grid; align-content:start; gap:10px; }
    .rq-msg { padding:10px 12px; font-size:12.5px; line-height:1.55; background:#fff; border:1px solid #e4e1da; color:#1f1d1b; white-space:pre-wrap; word-break:break-word; }
    .rq-msg.user { background:#eceae3; border-color:#d5d1c8; }
    .rq-chip-row { display:flex; flex-wrap:wrap; gap:6px; margin-top:6px; }
    .rq-opt-chip { border:1px solid #d5d1c8; background:#fbfbf9; padding:5px 9px; font-size:11.5px; color:#2b2927; cursor:pointer; text-align:left; }
    .rq-opt-chip:hover { border-color:#ff7a1a; background:#fff6ee; color:#141213; }

    .rq-composer { border-top:1px solid #e0ddd6; background:#fff; padding:10px 12px; display:grid; gap:8px; }
    .rq-composer textarea, .rq-composer input[type="text"], .rq-composer input[type="url"] { width:100%; border:1px solid #dbd8d0; background:#fbfbf9; padding:8px 10px; font-size:12.5px; color:#141213; resize:none; }
    .rq-composer-bar { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
    .rq-icon-btn { border:1px solid #dbd8d0; background:#f7f6f2; padding:4px 8px; font:500 11px/1.2 var(--rh-f-mono); color:#4a4743; cursor:pointer; }
    .rq-icon-btn.on { background:#141213; border-color:#141213; color:#fff; }
    .rq-send { margin-left:auto; border:0; background:#141213; color:#fff; padding:6px 12px; font:600 11.5px/1 var(--rh-f-ui); cursor:pointer; }
    .rq-send:hover { background:#ff7a1a; color:#141213; }
    .rq-meta-strip { display:grid; grid-template-columns:1fr 1fr; gap:6px; padding-top:4px; }
    .rq-meta-strip select, .rq-meta-strip input { border:1px solid #dbd8d0; background:#fbfbf9; padding:4px 6px; font-size:11px; color:#141213; }

    .rq-chain { display:flex; flex-wrap:wrap; align-items:center; gap:5px; padding:10px; background:#141213; color:#ecebe7; }
    .rq-hop { border:1px solid #3c3937; background:#222021; color:#ecebe7; padding:3px 7px; font:500 10.5px/1.2 var(--rh-f-mono); cursor:pointer; }
    .rq-hop:hover { border-color:#ff7a1a; color:#ff7a1a; }
    .rq-hop.cur { background:#ff7a1a; border-color:#ff7a1a; color:#141213; font-weight:700; }
    .rq-ev-card { padding:10px 12px; background:#fff; border:1px solid #e4e1da; display:grid; gap:6px; }
    .rq-why { font-size:11.5px; color:#524f4b; padding:6px 8px; background:#f5f3ee; border-left:2px solid #141213; }
    .rq-primary-btn { border:0; background:#141213; color:#fff; padding:6px 11px; font:600 11.5px/1.2 var(--rh-f-ui); cursor:pointer; }
    .rq-primary-btn:hover { background:#2d2a2b; }
    .rq-accent-btn { border:0; background:#ff7a1a; color:#141213; padding:6px 11px; font:600 11.5px/1.2 var(--rh-f-ui); cursor:pointer; }
    .rq-ghost-btn { border:1px solid #d5d1c8; background:#fff; color:#3d3b38; padding:5px 10px; font:500 11.5px/1.2 var(--rh-f-ui); cursor:pointer; }
    .rq-ghost-btn:hover { border-color:#141213; color:#141213; }
    .rq-open-right { position:fixed; right:18px; top:104px; z-index:20; border:1px solid #141213; background:#fff; color:#141213; padding:6px 11px; font:600 11.5px/1 var(--rh-f-mono); box-shadow:0 4px 12px rgba(0,0,0,.08); }
  `;
  document.head.appendChild(st);
}

function fmtShortTime(iso) {
  const s = String(iso || '').replace('T', ' ');
  return s.length >= 16 ? s.slice(5, 16) : s.slice(0, 16) || '刚刚';
}

function groupSections(sections) {
  const map = new Map();
  for (const s of sections) {
    const g = s.group || '未分组';
    if (!map.has(g)) map.set(g, []);
    map.get(g).push(s);
  }
  return [...map.entries()];
}

function renderTracePanel(state, activeSec) {
  const proj = state.project;
  const evList = proj.evidence || [];
  const secEv = activeSec
    ? evList.filter((e) => (activeSec.evidenceIds || []).includes(e.id) || (e.linkedBlockIds || []).includes(activeSec.id))
    : [];
  const lineage = activeSec ? reqLocal.lineageCache[activeSec.id] : null;
  const forecast = activeSec ? reqLocal.forecastCache[activeSec.id] : null;

  return `
    ${activeSec ? `
      <div style="font:600 12.5px/1.3 var(--rh-f-ui);color:#141213">§${esc(activeSec.code)} ${esc(activeSec.title)}</div>
      <div class="rq-chain">
        <span style="font:600 10px/1 var(--rh-f-mono);color:#9a9792;width:100%;margin-bottom:2px">一条线全链路溯源（点击跨面跳转）</span>
        <span class="rq-hop">源需求 ${secEv.length}</span><span style="color:#666">▸</span>
        <span class="rq-hop cur">PRD §${esc(activeSec.code)}</span><span style="color:#666">▸</span>
        ${(lineage?.designTickets || []).map((t) => `<button class="rq-hop" data-jump-ticket="${esc(t.id)}">设计 ${esc(t.id)}</button>`).join('') || '<span class="rq-hop">设计 —</span>'}
        <span style="color:#666">▸</span>
        ${(lineage?.devTasks || []).slice(0, 2).map((t) => `<button class="rq-hop" data-jump-task="${esc(t.id)}">开发 ${esc(t.id)}</button>`).join('') || '<span class="rq-hop">开发 —</span>'}
        <span style="color:#666">▸</span>
        ${(lineage?.wikiPages || []).slice(0, 2).map((w) => `<button class="rq-hop" data-jump-wiki="${esc(w.id || w.slug)}">Wiki ${esc(w.title?.slice(0, 6) || w.slug)}</button>`).join('') || '<span class="rq-hop">Wiki —</span>'}
        <span style="color:#666">▸</span>
        ${(lineage?.verifyScenarios || []).slice(0, 1).map((v) => `<button class="rq-hop" data-jump-verify="${esc(v.id)}">验收 ${esc(v.id)}</button>`).join('') || '<span class="rq-hop">验收 —</span>'}
      </div>

      <div style="display:flex;justify-content:space-between;align-items:center">
        <span style="font:600 11px/1 var(--rh-f-mono);color:#7d7973">原始依据 (${secEv.length})</span>
        <button class="rq-link-btn accent" id="btn-rq-forecast">✦ AI 预判后续需求</button>
      </div>

      ${forecast?.predictions?.length ? `
        <div style="display:grid;gap:6px">
          ${forecast.predictions.map((p) => `
            <div style="padding:9px 10px;background:#141213;color:#ecebe7;font-size:11.5px;display:grid;gap:3px">
              <div style="display:flex;justify-content:space-between;gap:6px">
                <strong style="color:#c2f63a">${esc(p.title)}</strong>
                <span style="font:600 10px/1 var(--rh-f-mono);color:#ff7a1a">${esc(p.horizon || '短期')}</span>
              </div>
              <div style="color:#bdbab4;line-height:1.45">${esc(p.rationale)}</div>
            </div>`).join('')}
        </div>` : ''}

      ${secEv.map((e) => {
        const ch = CHANNEL_MAP[e.channelType || e.kind] || { label: e.channelLabel || '来源', color: '#555' };
        return `
          <div class="rq-ev-card">
            <div class="rq-intake-top">
              <span class="rq-ch" style="background:${ch.color}" title="${esc(e.channelLabel || ch.label)}">${esc(e.channelLabel || ch.label)}</span>
              <span class="rq-time">${esc(fmtShortTime(e.receivedAt || e.at))}</span>
            </div>
            <div style="font-weight:600;font-size:12px">${esc(e.title || e.author || '原始记录')}</div>
            <div style="font-size:12px;color:#3d3b38;line-height:1.5">${esc(e.quote || e.rawText || '')}</div>
            ${e.why ? `<div class="rq-why"><b>Why：</b>${esc(e.why)}</div>` : ''}
          </div>`;
      }).join('') || '<div style="font-size:12px;color:#8c8882">该条款暂无源证据记录。</div>'}
    ` : '<div style="font-size:12px;color:#8c8882">点击任意条款旁的「溯源」查看完整链路。</div>'}
  `;
}

function renderAgentPanel(state) {
  const proj = state.project;
  const logs = proj.reqAgentLog || [];
  const last = reqLocal.lastAgentData;
  const chMeta = CHANNEL_MAP[reqLocal.channelType] || CHANNEL_MAP.feishu;

  return `
    <div class="rq-rbody" id="rq-agent-stream">
      ${logs.length === 0 ? `
        <div class="rq-msg">
          把原始需求直接扔给我——聊天记录、网页 URL 或 PDF 都行。<br><br>
          我会先识别模糊点向你确认，再整理成规范 PRD 草稿并过本体门禁。
        </div>` : logs.slice(-12).map((m) => `
        <div class="rq-msg ${m.role === 'user' ? 'user' : ''}">${esc(m.text).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')}</div>`).join('')}

      ${last?.clarifyingQuestions?.length ? `
        <div style="padding:10px;background:#fff9f2;border:1px solid #f0c294;display:grid;gap:8px">
          <div style="font:600 10.5px/1 var(--rh-f-mono);color:#c45b0a">待你确认的细节</div>
          ${last.clarifyingQuestions.map((q) => `
            <div style="font-size:12px">
              <div style="font-weight:600;margin-bottom:4px">${esc(q.question)}</div>
              <div class="rq-chip-row">
                ${(q.options || []).map((opt) => `<button class="rq-opt-chip" data-clarify-opt="${esc(`${q.question} → ${opt}`)}">${esc(opt)}</button>`).join('')}
              </div>
            </div>`).join('')}
        </div>` : ''}

      ${last?.proposedDraft ? `
        <div style="padding:10px 12px;background:#fff;border:1px solid #141213;display:grid;gap:6px">
          <div style="display:flex;justify-content:space-between;align-items:center">
            <strong style="font-size:12px">规范化草稿 · ${esc(last.proposedDraft.title || '')}</strong>
            ${last.ontologyPrecheck?.conflicts?.length
              ? `<span style="font:600 10px/1 var(--rh-f-mono);color:#d6402b">⚠ ${last.ontologyPrecheck.conflicts.length} 冲突</span>`
              : `<span style="font:600 10px/1 var(--rh-f-mono);color:#1f6f4a">✓ 本体通过</span>`}
          </div>
          <div style="font-size:12px;color:#3d3b38;line-height:1.5">${esc((last.proposedDraft.body || '').slice(0, 180))}${(last.proposedDraft.body || '').length > 180 ? '…' : ''}</div>
          <button class="rq-accent-btn" id="btn-apply-agent-draft">写入 PRD 草稿区</button>
        </div>` : ''}
    </div>

    <div class="rq-composer" id="rq-dropzone">
      ${reqLocal.inputMode === 'url' ? `
        <input type="url" id="inp-rq-url" value="${esc(reqLocal.pendingUrl)}" placeholder="粘贴文档或需求链接 https://...">
      ` : reqLocal.inputMode === 'pdf' ? `
        <label style="border:1px dashed #bdb8ae;padding:12px;text-align:center;font-size:12px;color:#524f4b;cursor:pointer;background:#fbfbf9">
          ${reqLocal.pendingFile ? `已选文件：<b>${esc(reqLocal.pendingFile.name)}</b>（点击重选）` : '点击选择或拖入 PDF / Markdown / TXT 需求文档'}
          <input type="file" id="inp-rq-file" accept=".pdf,.md,.txt,.json" style="display:none">
        </label>
      ` : `
        <textarea id="inp-rq-text" rows="2" placeholder="粘贴原始需求、聊细节，或点下方切换 URL / PDF..."></textarea>
      `}

      ${reqLocal.showMeta ? `
        <div class="rq-meta-strip">
          <select id="sel-rq-channel">
            <option value="feishu" ${reqLocal.channelType === 'feishu' ? 'selected' : ''}>飞书</option>
            <option value="wechat" ${reqLocal.channelType === 'wechat' ? 'selected' : ''}>微信群</option>
            <option value="meeting" ${reqLocal.channelType === 'meeting' ? 'selected' : ''}>会议纪要</option>
            <option value="customer" ${reqLocal.channelType === 'customer' ? 'selected' : ''}>客户访谈</option>
            <option value="ticket" ${reqLocal.channelType === 'ticket' ? 'selected' : ''}>线上工单</option>
            <option value="issue" ${reqLocal.channelType === 'issue' ? 'selected' : ''}>GitHub Issue</option>
          </select>
          <input id="inp-rq-author" value="${esc(reqLocal.author)}" placeholder="提出人">
          <input type="datetime-local" id="inp-rq-time" value="${esc(reqLocal.receivedAt || new Date().toISOString().slice(0, 16))}" style="grid-column:span 2">
        </div>` : ''}

      <div class="rq-composer-bar">
        <button class="rq-icon-btn ${reqLocal.inputMode === 'text' ? 'on' : ''}" data-mm="text">文本</button>
        <button class="rq-icon-btn ${reqLocal.inputMode === 'url' ? 'on' : ''}" data-mm="url">🔗 URL</button>
        <button class="rq-icon-btn ${reqLocal.inputMode === 'pdf' ? 'on' : ''}" data-mm="pdf">📄 PDF</button>
        <button class="rq-icon-btn" id="btn-rq-meta" title="设置来源渠道与上报时间">${esc(chMeta.label)} · ${esc(reqLocal.author)} ▾</button>
        <button class="rq-send" id="btn-rq-send">发送</button>
      </div>
    </div>
  `;
}

export function renderRequirements(state) {
  ensureReqStyles();
  const proj = state.project;
  const prd = proj.prd || { title: '规范 PRD', version: 'v1.0', sections: [] };
  const sections = prd.sections || [];
  const activeId = state.activePrdBlockId || state.activePrdSectionId || sections[0]?.id || '';
  const activeSec = sections.find((s) => s.id === activeId) || sections[0] || null;
  if (state.activeTraceSectionId) {
    reqLocal.rightTab = 'trace';
    reqLocal.rightOpen = true;
  }
  const leftTab = state.reqLeftTab || 'prd';
  const groups = groupSections(sections);
  const evidence = proj.evidence || [];

  return `
  <div class="rq-wrap ${reqLocal.rightOpen ? '' : 'no-right'}">
    <!-- 左：极简 PRD 目录 / 源需求台账 -->
    <aside class="rq-left">
      <div class="rq-tabs">
        <button class="rq-tab ${leftTab === 'prd' ? 'on' : ''}" data-rq-ltab="prd">PRD 目录 (${sections.length})</button>
        <button class="rq-tab ${leftTab === 'intake' ? 'on' : ''}" data-rq-ltab="intake">源台账 (${evidence.length})</button>
      </div>
      <div class="rq-tree">
        ${leftTab === 'prd' ? groups.map(([gName, list]) => {
          const closed = reqLocal.collapsedGroups.has(gName);
          return `
            <div class="rq-grp">
              <button class="rq-grp-hd" data-rq-grp="${esc(gName)}">
                <span>${closed ? '▸' : '▾'} ${esc(gName)}</span>
                <span>${list.length}</span>
              </button>
              ${closed ? '' : list.map((s) => {
                const dotCls = s.status === 'blocked' ? 'blocked' : (s.draft || s.status === 'draft') ? 'draft' : '';
                return `
                  <button class="rq-item ${s.id === activeId ? 'on' : ''}" data-rq-sec="${esc(s.id)}">
                    <span class="rq-dot ${dotCls}"></span>
                    <span class="rq-item-txt">${esc(s.code)} ${esc(s.title)}</span>
                    <span class="rq-item-cnt">${(s.evidenceIds || []).length || ''}</span>
                  </button>`;
              }).join('')}
            </div>`;
        }).join('') : evidence.map((e) => {
          const ch = CHANNEL_MAP[e.channelType || e.kind] || { label: e.channelLabel || '来源', color: '#555' };
          const blkId = e.linkedBlockIds?.[0] || '';
          const blk = sections.find((x) => x.id === blkId);
          return `
            <button class="rq-intake-row" data-rq-ev="${esc(blkId)}">
              <div class="rq-intake-top">
                <span class="rq-ch" style="background:${ch.color}" title="${esc(e.channelLabel || ch.label)}">${esc(ch.label)}</span>
                <span class="rq-time">${esc(fmtShortTime(e.receivedAt || e.at))}</span>
              </div>
              <div class="rq-intake-ttl">${esc(e.title || (e.quote || '').slice(0, 32))}</div>
              <div class="rq-intake-sub">
                <span>${esc(e.author || '未知')}</span>
                <span>${blk ? `→ §${esc(blk.code)}` : '待归档'}</span>
              </div>
            </button>`;
        }).join('')}
      </div>
    </aside>

    <!-- 中：纯净可编辑规范 PRD 正文 -->
    <section class="rq-center">
      ${!reqLocal.rightOpen ? `<button class="rq-open-right" id="btn-rq-open-right">◈ DSH 助手</button>` : ''}
      <article class="rq-sheet">
        <header class="rq-sheet-hd">
          <div>
            <h1>${esc(prd.title || proj.name)}</h1>
            <div class="rq-sheet-meta" style="margin-top:6px">
              <span>${esc(prd.version || 'v1.0')}</span>
              <span>·</span>
              <span>${sections.length} 条规范条款</span>
              <span>·</span>
              <span>点击任意条款可直接编辑，提交前自动过 Ontology 门禁</span>
            </div>
          </div>
          <button class="rq-ghost-btn" id="btn-rq-evolve-demo" title="演示一次需求演化">⚡ 演练 v2 演化</button>
        </header>

        ${sections.map((s) => {
          const isEditing = reqLocal.editingId === s.id;
          const isActive = s.id === activeId;
          const isJumped = state.highlightPrdBlockId === s.id;
          const evCnt = (s.evidenceIds || []).length;
          const gate = s.draft?.gateResult;
          const isBlocked = s.status === 'blocked' || (gate && gate.passed === false);
          return `
            <div class="en-prd-section rq-sec ${isActive ? 'is-active' : ''} ${isJumped ? 'is-jumped' : ''}" data-section-id="${esc(s.id)}">
              <div class="rq-sec-top">
                <span class="rq-code">${esc(s.code)}</span>
                <h2>${esc(s.title)}</h2>
                <div class="rq-actions">
                  ${s.draft ? `<span style="font:600 10px/1 var(--rh-f-mono);color:${isBlocked ? '#d6402b' : '#c45b0a'}">${isBlocked ? '门禁拦截' : '草稿'}</span>` : ''}
                  <button class="rq-link-btn" data-rq-edit="${esc(s.id)}">✎ 编辑</button>
                  <button class="rq-link-btn ${state.activeTraceSectionId === s.id ? 'accent' : ''}" data-rq-trace="${esc(s.id)}">↗ 溯源${evCnt ? ` (${evCnt})` : ''}</button>
                </div>
              </div>

              ${isEditing ? `
                <div class="rq-edit-form">
                  <input id="ed-rq-title" value="${esc(reqLocal.draftTitle)}" placeholder="条款标题">
                  <textarea id="ed-rq-body" placeholder="规范正文">${esc(reqLocal.draftBody)}</textarea>
                  <textarea id="ed-rq-acc" style="min-height:58px;font-family:var(--rh-f-ui);font-size:12.5px" placeholder="验收标准（每行一条）">${esc(reqLocal.draftAcc)}</textarea>
                  <input id="ed-rq-why" value="${esc(reqLocal.draftWhy)}" placeholder="本次修改原因（Why，将写入溯源记录）">
                  <div style="display:flex;gap:8px;justify-content:flex-end">
                    <button class="rq-ghost-btn" id="btn-ed-cancel">取消</button>
                    <button class="rq-primary-btn" data-ed-save="${esc(s.id)}">保存为草稿</button>
                  </div>
                </div>
              ` : `
                <p class="rq-prose">${esc(s.body)}</p>
                ${(s.acceptance || []).length ? `
                  <ul class="rq-acc">
                    ${s.acceptance.map((a) => `<li>${esc(a)}</li>`).join('')}
                  </ul>` : ''}
              `}

              ${s.draft && !isEditing ? `
                <div class="rq-draft-box ${isBlocked ? 'blocked' : ''}">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
                    <strong style="font-size:12px;color:${isBlocked ? '#d6402b' : '#b85309'}">
                      ${isBlocked ? `⛔ Ontology 门禁拦截（${gate?.conflicts?.length || 1} 项冲突）` : 'DRAFT · 草稿待提交（已生效正文暂未覆盖）'}
                    </strong>
                    <div style="display:flex;gap:6px">
                      <button class="rq-primary-btn" data-rq-submit-draft="${esc(s.id)}">过本体门禁提交</button>
                      <button class="rq-ghost-btn" data-rq-discard-draft="${esc(s.id)}">放弃</button>
                    </div>
                  </div>
                  <div style="font-size:12.5px;color:#2b2927;line-height:1.55">${esc(s.draft.body)}</div>
                  ${isBlocked && gate?.conflicts?.length ? `
                    <div style="display:grid;gap:5px;border-top:1px solid #ebb2aa;padding-top:8px">
                      ${gate.conflicts.map((c) => `
                        <div style="font-size:12px;color:#8c2216">
                          <b>· ${esc(c.ruleTitle || c.ruleId || '铁律冲突')}：</b>${esc(c.message)}
                          ${c.suggestedFix ? `<div style="color:#4a4743;margin-top:2px">建议：${esc(c.suggestedFix)}</div>` : ''}
                        </div>`).join('')}
                      <div style="display:flex;gap:8px;margin-top:4px;flex-wrap:wrap">
                        ${gate.suggestedDraft ? `<button class="rq-accent-btn" data-rq-adopt-fix="${esc(s.id)}">✦ 一键采纳建议修改并提交</button>` : ''}
                        <button class="rq-ghost-btn" data-rq-force-submit="${esc(s.id)}">修订本体并放行</button>
                      </div>
                    </div>` : ''}
                </div>` : ''}
            </div>`;
        }).join('')}
      </article>
    </section>

    <!-- 右：精简 DSH 需求助手 / 一条线溯源 -->
    ${reqLocal.rightOpen ? `
      <aside class="rq-right">
        <div class="rq-rhead">
          <div style="display:flex;gap:14px">
            <button class="rq-tab ${reqLocal.rightTab === 'agent' ? 'on' : ''}" data-rq-rtab="agent">◈ DSH 需求助手</button>
            <button class="rq-tab ${reqLocal.rightTab === 'trace' ? 'on' : ''}" data-rq-rtab="trace">↗ 一条线溯源</button>
          </div>
          <button class="rq-link-btn" id="btn-rq-close-right" style="margin-bottom:6px">×</button>
        </div>
        ${reqLocal.rightTab === 'trace'
          ? `<div class="rq-rbody">${renderTracePanel(state, activeSec)}</div>`
          : renderAgentPanel(state)}
      </aside>` : ''}
  </div>`;
}

export function bindRequirements(root, ctx) {
  const { state, api, render, showToast } = ctx;
  const pid = state.project?.id;
  if (!pid) return;
  const sections = state.project.prd?.sections || [];

  async function ensureLineage(blockId) {
    if (!blockId || reqLocal.lineageCache[blockId]) return;
    try {
      const j = await api(`/api/projects/${pid}/lineage?blockId=${encodeURIComponent(blockId)}`);
      reqLocal.lineageCache[blockId] = j.lineage || j;
      render();
    } catch {}
  }

  const curSecId = state.activePrdBlockId || state.activePrdSectionId || sections[0]?.id;
  if (reqLocal.rightTab === 'trace' && curSecId && !reqLocal.lineageCache[curSecId]) {
    ensureLineage(curSecId);
  }

  root.querySelectorAll('[data-rq-ltab]').forEach((b) => {
    b.addEventListener('click', () => { state.reqLeftTab = b.dataset.rqLtab; render(); });
  });
  root.querySelectorAll('[data-rq-grp]').forEach((b) => {
    b.addEventListener('click', () => {
      const g = b.dataset.rqGrp;
      if (reqLocal.collapsedGroups.has(g)) reqLocal.collapsedGroups.delete(g);
      else reqLocal.collapsedGroups.add(g);
      render();
    });
  });
  root.querySelectorAll('[data-rq-sec]').forEach((b) => {
    b.addEventListener('click', () => {
      const id = b.dataset.rqSec;
      state.activePrdBlockId = id;
      state.activePrdSectionId = id;
      render();
      root.querySelector(`.en-prd-section[data-section-id="${CSS.escape(id)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });
  root.querySelectorAll('[data-rq-ev]').forEach((b) => {
    b.addEventListener('click', () => {
      const id = b.dataset.rqEv;
      if (!id) return;
      state.activePrdBlockId = id;
      state.activeTraceSectionId = id;
      reqLocal.rightTab = 'trace';
      reqLocal.rightOpen = true;
      render();
      ensureLineage(id);
      root.querySelector(`.en-prd-section[data-section-id="${CSS.escape(id)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  });

  // 演练 v2 演化
  root.querySelector('#btn-rq-evolve-demo')?.addEventListener('click', async () => {
    const j = await api(`/api/projects/${pid}/prd/evolve-demo`, { method: 'POST', body: '{}' });
    if (j.project) state.project = j.project;
    reqLocal.lineageCache = {};
    showToast('已演练 v2 需求演化（FREE100 允许 0 元单），下游验收用例已同步标记');
    render();
  });

  // 直接编辑 → 草稿 → Ontology 门禁
  root.querySelectorAll('[data-rq-edit]').forEach((b) => {
    b.addEventListener('click', () => {
      const s = sections.find((x) => x.id === b.dataset.rqEdit);
      if (!s) return;
      const src = s.draft || s;
      reqLocal.editingId = s.id;
      reqLocal.draftTitle = src.title || s.title;
      reqLocal.draftBody = src.body || s.body;
      reqLocal.draftAcc = (src.acceptance || s.acceptance || []).join('\n');
      reqLocal.draftWhy = s.draft?.why || '';
      state.activePrdBlockId = s.id;
      render();
    });
  });
  root.querySelector('#btn-ed-cancel')?.addEventListener('click', () => { reqLocal.editingId = null; render(); });
  root.querySelector('[data-ed-save]')?.addEventListener('click', async (e) => {
    const id = e.currentTarget.dataset.edSave;
    const title = root.querySelector('#ed-rq-title')?.value?.trim() || '';
    const body = root.querySelector('#ed-rq-body')?.value?.trim() || '';
    const acceptance = (root.querySelector('#ed-rq-acc')?.value || '').split('\n').map((x) => x.trim()).filter(Boolean);
    const why = root.querySelector('#ed-rq-why')?.value?.trim() || '直接修订规范文档';
    const j = await api(`/api/projects/${pid}/prd/blocks/${encodeURIComponent(id)}/draft`, {
      method: 'PUT', body: JSON.stringify({ title, body, acceptance, why }),
    });
    if (j.project) state.project = j.project;
    reqLocal.editingId = null;
    showToast('已暂存为草稿，请过本体门禁后提交生效');
    render();
  });
  root.querySelectorAll('[data-rq-discard-draft]').forEach((b) => {
    b.addEventListener('click', async () => {
      const j = await api(`/api/projects/${pid}/prd/blocks/${encodeURIComponent(b.dataset.rqDiscardDraft)}/draft`, { method: 'DELETE' });
      if (j.project) state.project = j.project;
      showToast('已放弃草稿');
      render();
    });
  });
  root.querySelectorAll('[data-rq-submit-draft]').forEach((b) => {
    b.addEventListener('click', async () => {
      const id = b.dataset.rqSubmitDraft;
      const j = await api(`/api/projects/${pid}/prd/blocks/${encodeURIComponent(id)}/submit-draft`, { method: 'POST', body: '{}' });
      if (j.project) state.project = j.project;
      reqLocal.lineageCache = {};
      showToast(j.gateResult?.passed ? '✓ 本体门禁通过，PRD 已更新生效' : '⛔ 本体门禁检测到冲突，请查看修改建议', !j.gateResult?.passed);
      render();
    });
  });
  root.querySelectorAll('[data-rq-adopt-fix]').forEach((b) => {
    b.addEventListener('click', async () => {
      const id = b.dataset.rqAdoptFix;
      const sec = sections.find((x) => x.id === id);
      const sug = sec?.draft?.gateResult?.suggestedDraft;
      if (!sug) return;
      await api(`/api/projects/${pid}/prd/blocks/${encodeURIComponent(id)}/draft`, {
        method: 'PUT',
        body: JSON.stringify({ title: sug.title || sec.title, body: sug.body, acceptance: sug.acceptance || sec.acceptance, why: sec.draft?.why || '采纳本体门禁修改建议' }),
      });
      const j2 = await api(`/api/projects/${pid}/prd/blocks/${encodeURIComponent(id)}/submit-draft`, { method: 'POST', body: '{}' });
      if (j2.project) state.project = j2.project;
      reqLocal.lineageCache = {};
      showToast(j2.gateResult?.passed ? '✓ 已采纳建议并通过本体门禁，正式生效' : '仍存在冲突，请微调草稿', !j2.gateResult?.passed);
      render();
    });
  });
  root.querySelectorAll('[data-rq-force-submit]').forEach((b) => {
    b.addEventListener('click', async () => {
      const id = b.dataset.rqForceSubmit;
      const j = await api(`/api/projects/${pid}/prd/blocks/${encodeURIComponent(id)}/submit-draft`, {
        method: 'POST', body: JSON.stringify({ forceOverride: true, overrideRationale: '人工确认修订本体规则放行' }),
      });
      if (j.project) state.project = j.project;
      showToast('已修订本体并提交生效');
      render();
    });
  });

  // 溯源与右侧面板切换
  root.querySelectorAll('[data-rq-trace]').forEach((b) => {
    b.addEventListener('click', () => {
      const id = b.dataset.rqTrace;
      state.activePrdBlockId = id;
      state.activeTraceSectionId = id;
      reqLocal.rightTab = 'trace';
      reqLocal.rightOpen = true;
      render();
      ensureLineage(id);
    });
  });
  root.querySelectorAll('[data-rq-rtab]').forEach((b) => {
    b.addEventListener('click', () => {
      reqLocal.rightTab = b.dataset.rqRtab;
      if (reqLocal.rightTab === 'agent') state.activeTraceSectionId = null;
      else if (curSecId) ensureLineage(curSecId);
      render();
    });
  });
  root.querySelector('#btn-rq-close-right')?.addEventListener('click', () => { reqLocal.rightOpen = false; state.activeTraceSectionId = null; render(); });
  root.querySelector('#btn-rq-open-right')?.addEventListener('click', () => { reqLocal.rightOpen = true; render(); });

  // 跨面跳转与 AI 预判
  root.querySelectorAll('[data-jump-ticket]').forEach((b) => b.addEventListener('click', () => ctx.jumpToDesignTicket?.(b.dataset.jumpTicket)));
  root.querySelectorAll('[data-jump-task]').forEach((b) => b.addEventListener('click', () => ctx.jumpToDevTask?.(b.dataset.jumpTask)));
  root.querySelectorAll('[data-jump-wiki]').forEach((b) => b.addEventListener('click', () => ctx.jumpToWiki?.(b.dataset.jumpWiki)));
  root.querySelectorAll('[data-jump-verify]').forEach((b) => b.addEventListener('click', () => ctx.jumpToVerifyScenario?.(b.dataset.jumpVerify)));
  root.querySelector('#btn-rq-forecast')?.addEventListener('click', async () => {
    if (!curSecId) return;
    const j = await api(`/api/projects/${pid}/lineage/forecast`, { method: 'POST', body: JSON.stringify({ blockId: curSecId }) });
    reqLocal.forecastCache[curSecId] = j;
    render();
  });

  // DSH 需求助手多模态输入
  root.querySelectorAll('[data-mm]').forEach((b) => {
    b.addEventListener('click', () => { reqLocal.inputMode = b.dataset.mm; render(); });
  });
  root.querySelector('#btn-rq-meta')?.addEventListener('click', () => { reqLocal.showMeta = !reqLocal.showMeta; render(); });
  root.querySelector('#sel-rq-channel')?.addEventListener('change', (e) => { reqLocal.channelType = e.target.value; });
  root.querySelector('#inp-rq-author')?.addEventListener('input', (e) => { reqLocal.author = e.target.value; });
  root.querySelector('#inp-rq-time')?.addEventListener('change', (e) => { reqLocal.receivedAt = e.target.value; });
  root.querySelector('#inp-rq-file')?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const base64 = String(reader.result || '').split(',')[1] || '';
      reqLocal.pendingFile = { name: file.name, base64 };
      render();
    };
    reader.readAsDataURL(file);
  });

  async function submitAgentIntake() {
    const mode = reqLocal.inputMode;
    const payload = {
      inputKind: mode,
      channelType: mode === 'url' ? 'url' : mode === 'pdf' ? 'pdf' : reqLocal.channelType,
      channelLabel: (CHANNEL_MAP[reqLocal.channelType]?.label || '来源'),
      author: reqLocal.author || '我',
      receivedAt: reqLocal.receivedAt || new Date().toISOString().slice(0, 16),
      targetSectionId: curSecId || '',
    };
    if (mode === 'url') {
      payload.url = root.querySelector('#inp-rq-url')?.value?.trim() || '';
      if (!payload.url) return showToast('请先输入 URL', true);
      reqLocal.pendingUrl = '';
    } else if (mode === 'pdf') {
      if (!reqLocal.pendingFile) return showToast('请先选择 PDF 或文本文件', true);
      payload.fileName = reqLocal.pendingFile.name;
      payload.fileBase64 = reqLocal.pendingFile.base64;
      reqLocal.pendingFile = null;
    } else {
      payload.rawText = root.querySelector('#inp-rq-text')?.value?.trim() || '';
      if (!payload.rawText) return showToast('请输入原始需求或问题', true);
    }
    const j = await api(`/api/projects/${pid}/prd/agent-intake`, { method: 'POST', body: JSON.stringify(payload) });
    if (j.project) state.project = j.project;
    reqLocal.lastAgentData = j;
    showToast('DSH 需求助手已归档并完成识别');
    render();
    const st = root.querySelector('#rq-agent-stream');
    if (st) st.scrollTop = st.scrollHeight;
  }

  root.querySelector('#btn-rq-send')?.addEventListener('click', submitAgentIntake);
  root.querySelector('#inp-rq-text')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submitAgentIntake(); }
  });

  root.querySelectorAll('[data-clarify-opt]').forEach((b) => {
    b.addEventListener('click', async () => {
      const j = await api(`/api/projects/${pid}/prd/agent-clarify`, {
        method: 'POST',
        body: JSON.stringify({ message: b.dataset.clarifyOpt, currentDraft: reqLocal.lastAgentData?.proposedDraft }),
      });
      if (j.project) state.project = j.project;
      reqLocal.lastAgentData = j;
      render();
    });
  });

  root.querySelector('#btn-apply-agent-draft')?.addEventListener('click', async () => {
    const d = reqLocal.lastAgentData?.proposedDraft;
    if (!d) return;
    const j = await api(`/api/projects/${pid}/prd/agent-clarify`, {
      method: 'POST',
      body: JSON.stringify({ message: '写入草稿区', currentDraft: d, applyAsDraft: true }),
    });
    if (j.project) state.project = j.project;
    if (d.targetSectionId) state.activePrdBlockId = d.targetSectionId;
    showToast('已写入 PRD 草稿区，请在正文确认并过本体门禁');
    render();
  });
}
