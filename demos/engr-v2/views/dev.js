// 04 开发 DEV · 极简五列看板（3 行清爽卡片 + 悬浮 1 拆 N 血缘透视 + 精简原地审阅抽屉）
import { esc } from './overall.js';

const COLUMNS = [
  { id: 'to_spec', label: 'ToSpec' },
  { id: 'to_tdd', label: 'ToTDD' },
  { id: 'in_dev', label: '开发中' },
  { id: 'to_review', label: 'ToReview' },
  { id: 'to_test', label: 'ToTest' },
];

const devLocal = {
  hoverCardId: null,
  drawerTab: null, // 'diff' | 'tests' | 'spec'
  prdOpen: false,
  diffCache: {},
  commentTarget: null, // { file, line }
};

function ensureDevStyles() {
  if (document.getElementById('engr-dev-minimal-css')) return;
  const st = document.createElement('style');
  st.id = 'engr-dev-minimal-css';
  st.textContent = `
    .dv-wrap { display:grid; grid-template-rows:42px minmax(0,1fr); height:100%; min-height:0; background:#f4f2ed; color:#141213; position:relative; }
    .dv-bar { display:flex; align-items:center; justify-content:space-between; padding:0 18px; background:#fbfbf9; border-bottom:1px solid #e0ddd6; }
    .dv-legend { display:flex; align-items:center; gap:14px; font:500 11.5px/1 var(--rh-f-ui); color:#6b6865; }
    .dv-legend span { display:inline-flex; align-items:center; gap:5px; }
    .dv-dot { width:7px; height:7px; border-radius:50%; display:inline-block; flex:none; }
    .dv-dot.green { background:#1f6f4a; }
    .dv-dot.red { background:#d6402b; }
    .dv-dot.amber { background:#ff7a1a; }
    .dv-dot.gray { background:#9a9792; }

    .dv-board-wrap { position:relative; min-height:0; overflow:auto; padding:16px 18px 42px; }
    .dv-svg { position:absolute; inset:0; width:100%; height:100%; pointer-events:none; z-index:4; overflow:visible; }
    .dv-board { display:grid; grid-template-columns:repeat(5, minmax(210px, 1fr)); gap:12px; min-height:100%; align-items:start; position:relative; z-index:2; }
    .dv-col { background:#eeece6; padding:10px; display:grid; gap:9px; min-width:0; }
    .dv-col-hd { display:flex; justify-content:space-between; align-items:center; padding:2px 4px 6px; font:600 12px/1 var(--rh-f-ui); color:#3d3b38; }
    .dv-col-hd small { font:500 11px/1 var(--rh-f-mono); color:#8c8882; }

    .dv-card { background:#fff; border:1px solid #e2dfd7; border-left:3px solid #9a9792; padding:11px 12px; text-align:left; display:grid; gap:7px; cursor:pointer; transition:opacity 140ms, border-color 140ms, box-shadow 140ms; color:#141213; }
    .dv-card[data-sig="green"] { border-left-color:#1f6f4a; }
    .dv-card[data-sig="red"] { border-left-color:#d6402b; }
    .dv-card[data-sig="amber"] { border-left-color:#ff7a1a; }
    .dv-card:hover { border-color:#bdb8ae; box-shadow:0 3px 10px rgba(0,0,0,.05); }
    .dv-card.dim { opacity:.22; filter:grayscale(.7); }
    .dv-card.lin { border-color:#ff7a1a; box-shadow:0 0 0 1px rgba(255,122,26,.45); }
    .dv-card-top { display:flex; align-items:center; gap:6px; font:500 10.5px/1 var(--rh-f-mono); color:#7d7973; }
    .dv-card-ttl { font:600 13px/1.38 var(--rh-f-ui); color:#141213; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
    .dv-card-foot { display:flex; justify-content:space-between; align-items:center; font:500 10.5px/1 var(--rh-f-mono); color:#8c8882; }

    .dv-backdrop { position:fixed; inset:0; background:rgba(20,18,19,.24); z-index:40; display:flex; justify-content:flex-end; }
    .dv-drawer { width:min(580px, 92vw); height:100%; background:#fbfbf9; border-left:1.5px solid #141213; display:flex; flex-direction:column; color:#141213; box-shadow:-12px 0 32px rgba(0,0,0,.14); }
    .dv-dhead { padding:14px 18px; border-bottom:1px solid #e0ddd6; background:#fff; display:flex; align-items:center; gap:10px; }
    .dv-dhead h3 { margin:0; font:700 15px/1.3 var(--rh-f-ui); flex:1; min-width:0; }
    .dv-prd-strip { padding:9px 18px; background:#fff8f1; border-bottom:1px solid #f2d5b8; display:grid; gap:6px; }
    .dv-prd-row { display:flex; align-items:center; gap:8px; font-size:12px; }
    .dv-act-bar { padding:10px 18px; background:#f2f0eb; border-bottom:1px solid #e0ddd6; display:flex; align-items:center; gap:7px; flex-wrap:wrap; }
    .dv-dtabs { display:flex; gap:18px; padding:10px 18px 0; border-bottom:1px solid #e0ddd6; background:#fff; }
    .dv-dtab { border:0; background:none; padding:0 0 9px; font:600 12px/1 var(--rh-f-ui); color:#7d7973; border-bottom:2px solid transparent; cursor:pointer; }
    .dv-dtab.on { color:#141213; border-bottom-color:#ff7a1a; }
    .dv-dbody { flex:1; min-height:0; overflow:auto; padding:16px 18px; display:grid; align-content:start; gap:12px; }

    .dv-btn { border:1px solid #d5d1c8; background:#fff; color:#2b2927; padding:5px 10px; font:500 11.5px/1.2 var(--rh-f-ui); cursor:pointer; }
    .dv-btn:hover { border-color:#141213; color:#141213; }
    .dv-btn.solid { background:#141213; border-color:#141213; color:#fff; }
    .dv-btn.accent { background:#ff7a1a; border-color:#ff7a1a; color:#141213; font-weight:600; }
    .dv-btn.ok { background:#1f6f4a; border-color:#1f6f4a; color:#fff; }

    .dv-diff-box { border:1px solid #e0ddd6; background:#fff; }
    .dv-diff-hd { padding:7px 10px; background:#f4f2ed; border-bottom:1px solid #e0ddd6; font:600 11px/1 var(--rh-f-mono); display:flex; justify-content:space-between; }
    .dv-dline { display:grid; grid-template-columns:34px 16px minmax(0,1fr) auto; font:400 11.5px/1.5 var(--rh-f-mono); padding:1px 8px; }
    .dv-dline.add { background:#e8f6ec; }
    .dv-dline.del { background:#fce8e4; }
    .dv-dline pre { margin:0; white-space:pre-wrap; word-break:break-all; }
    .dv-dline .cbtn { opacity:0; border:0; background:#ff7a1a; color:#141213; font-size:10px; padding:0 6px; cursor:pointer; }
    .dv-dline:hover .cbtn { opacity:1; }
    .dv-ut { display:flex; justify-content:space-between; align-items:center; padding:9px 11px; border:1px solid #e4e1da; background:#fff; font-size:12.5px; }
  `;
  document.head.appendChild(st);
}

function getLineageSet(cards, focusId) {
  if (!focusId) return { ids: new Set(), pairs: [] };
  const byId = new Map(cards.map((c) => [c.id, c]));
  const focus = byId.get(focusId);
  if (!focus) return { ids: new Set(), pairs: [] };
  const ids = new Set([focus.id]);
  for (const c of cards) {
    if (
      (focus.parentReqId && c.parentReqId === focus.parentReqId) ||
      (focus.parentPrdSectionId && c.parentPrdSectionId === focus.parentPrdSectionId) ||
      c.parentCardId === focus.id ||
      focus.parentCardId === c.id ||
      (focus.childCardIds || []).includes(c.id)
    ) {
      ids.add(c.id);
    }
  }
  const pairs = [];
  for (const c of cards) {
    if (!ids.has(c.id)) continue;
    if (c.parentCardId && ids.has(c.parentCardId)) {
      pairs.push([c.parentCardId, c.id]);
    }
  }
  return { ids, pairs };
}

function drawLineageSvg(root, cards, focusId) {
  const wrap = root.querySelector('.dv-board-wrap');
  const svg = root.querySelector('.dv-svg');
  if (!wrap || !svg) return;
  const { pairs } = getLineageSet(cards, focusId);
  if (!pairs.length) { svg.innerHTML = ''; return; }
  const wr = wrap.getBoundingClientRect();
  const sx = wrap.scrollLeft, sy = wrap.scrollTop;

  const paths = pairs.map(([fromId, toId], idx) => {
    const aEl = root.querySelector(`.dv-card[data-card-id="${CSS.escape(fromId)}"]`);
    const bEl = root.querySelector(`.dv-card[data-card-id="${CSS.escape(toId)}"]`);
    if (!aEl || !bEl) return '';
    const a = aEl.getBoundingClientRect(), b = bEl.getBoundingClientRect();
    const x1 = a.left - wr.left + sx + a.width * (0.42 + idx * 0.08);
    const y1 = a.bottom - wr.top + sy;
    const x2 = b.left - wr.left + sx + b.width * 0.5;
    const y2 = b.bottom - wr.top + sy;
    const dip = Math.max(y1, y2) + 26 + idx * 14;
    const d = `M ${x1} ${y1} C ${x1} ${dip}, ${x2} ${dip}, ${x2} ${y2}`;
    return `
      <path d="${d}" fill="none" stroke="#ff7a1a" stroke-width="1.8" stroke-dasharray="5 3"/>
      <circle cx="${x1}" cy="${y1}" r="3" fill="#141213" stroke="#ff7a1a" stroke-width="1.5"/>
      <circle cx="${x2}" cy="${y2}" r="3.5" fill="#ff7a1a"/>`;
  }).join('');
  svg.innerHTML = paths;
}

export function renderDev(state) {
  ensureDevStyles();
  const proj = state.project;
  const cards = proj.kanban?.cards || [];
  const repos = proj.repos || [];
  const sections = proj.prd?.sections || [];
  const drawerId = state.devDrawerCardId || null;
  const drawerCard = drawerId ? cards.find((c) => c.id === drawerId) : null;
  const focusId = devLocal.hoverCardId || state.devPinnedLineageId || null;
  const lineage = getLineageSet(cards, focusId);

  const repoName = (rid) => repos.find((r) => r.id === rid)?.name || String(rid || '').replace(/^repo_/, '');
  const cardMetric = (c) => {
    if (c.childCardIds?.length) return `1 拆 ${c.childCardIds.length}`;
    if (c.column === 'to_review') return '待 Review';
    if (c.unitTests?.length) {
      const ok = c.unitTests.filter((u) => u.passed).length;
      return `${ok === c.unitTests.length ? '✓' : '✕'} ${ok}/${c.unitTests.length}`;
    }
    return c.worktreePath ? 'Worktree' : '待启动';
  };

  let drawerHtml = '';
  if (drawerCard) {
    const tab = devLocal.drawerTab || (drawerCard.column === 'to_review' ? 'diff' : drawerCard.column === 'to_test' ? 'tests' : 'spec');
    const prdBlk = sections.find((s) => s.id === drawerCard.parentPrdSectionId)
      || sections.find((s) => (drawerCard.parentReqId || '').includes(s.code))
      || sections[0];
    const diff = devLocal.diffCache[drawerCard.id] || state.taskDiff || { files: [], violations: [] };
    const unitTests = drawerCard.unitTests || [];
    const engine = state.devEngine || 'dsh';

    drawerHtml = `
    <div class="dv-backdrop" id="dv-backdrop">
      <div class="dv-drawer" id="dv-drawer">
        <div class="dv-dhead">
          <span class="dv-dot ${esc(drawerCard.signal || 'gray')}"></span>
          <h3>${esc(drawerCard.id)} · ${esc(drawerCard.title)}</h3>
          <select id="sel-dv-col" style="border:1px solid #d5d1c8;background:#f7f6f2;padding:4px 6px;font-size:11.5px">
            ${COLUMNS.map((col) => `<option value="${col.id}" ${drawerCard.column === col.id ? 'selected' : ''}>${col.label}</option>`).join('')}
          </select>
          <button class="dv-btn" id="btn-dv-close" style="padding:4px 8px">×</button>
        </div>

        ${prdBlk ? `
          <div class="dv-prd-strip">
            <div class="dv-prd-row">
              <strong style="color:#c45b0a;font-family:var(--rh-f-mono)">PRD §${esc(prdBlk.code)}</strong>
              <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(prdBlk.title)}</span>
              <button class="dv-btn" id="btn-dv-toggle-prd" style="padding:2px 7px;font-size:11px">${devLocal.prdOpen ? '收起' : '原文'}</button>
              <button class="dv-btn" id="btn-dv-jump-prd" style="padding:2px 7px;font-size:11px">↗ 跳转 PRD</button>
            </div>
            ${devLocal.prdOpen ? `<div style="font:400 12.5px/1.65 var(--rh-f-read);color:#3d3b38">${esc(prdBlk.body)}</div>` : ''}
          </div>` : ''}

        <div class="dv-act-bar">
          ${!drawerCard.worktreePath
            ? `<button class="dv-btn accent" id="btn-dv-wt">⎇ 拉起 Worktree</button>`
            : `<span style="font:600 11px/1 var(--rh-f-mono);color:#1f6f4a">✓ Worktree 就绪</span>`}
          <button class="dv-btn" data-dv-run="to_spec">ToSpec</button>
          <button class="dv-btn" data-dv-run="to_tdd">ToTDD</button>
          <button class="dv-btn solid" data-dv-run="to_impl">执行实现</button>
          ${drawerCard.worktreePath ? `<button class="dv-btn ok" id="btn-dv-merge">⇄ 合并分支</button>` : ''}
          <select id="sel-dv-engine" style="margin-left:auto;border:1px solid #d5d1c8;background:#fff;padding:4px 6px;font:500 11px/1 var(--rh-f-mono)">
            <option value="dsh" ${engine === 'dsh' ? 'selected' : ''}>DSH</option>
            <option value="fast_llm" ${engine === 'fast_llm' ? 'selected' : ''}>LLM</option>
          </select>
        </div>

        ${diff.violations?.length ? `
          <div style="padding:8px 18px;background:#fff1ef;border-bottom:1px solid #ebb2aa;color:#b42d1e;font-size:12px">
            ⛔ 越界告警：${diff.violations.map((v) => `${esc(v.path)} (${esc(v.reason)})`).join('；')}
          </div>` : ''}

        <div class="dv-dtabs">
          <button class="dv-dtab ${tab === 'diff' ? 'on' : ''}" data-dv-tab="diff">Diff 审阅 (${diff.files?.length || 0})</button>
          <button class="dv-dtab ${tab === 'tests' ? 'on' : ''}" data-dv-tab="tests">单元测试 (${unitTests.length})</button>
          <button class="dv-dtab ${tab === 'spec' ? 'on' : ''}" data-dv-tab="spec">规格与日志</button>
        </div>

        <div class="dv-dbody">
          ${tab === 'diff' ? `
            <div style="display:flex;justify-content:space-between;align-items:center">
              <span style="font-size:11.5px;color:#7d7973">悬停代码行可添加批注，直接打回修改</span>
              <div style="display:flex;gap:6px">
                <button class="dv-btn" id="btn-dv-refresh-diff">刷新 Diff</button>
                ${drawerCard.comments?.length ? `<button class="dv-btn accent" data-dv-run="fix_comment">按 ${drawerCard.comments.length} 条批注返工</button>` : ''}
              </div>
            </div>
            ${drawerCard.comments?.length ? `
              <div style="padding:9px 11px;background:#fff8f1;border:1px solid #f0c294;font-size:12px;display:grid;gap:4px">
                ${drawerCard.comments.map((c) => `<div><b>${esc(c.file)}:${c.line}</b> — ${esc(c.text)}</div>`).join('')}
              </div>` : ''}
            ${devLocal.commentTarget ? `
              <div style="padding:10px;background:#f2f0eb;border:1px solid #141213;display:flex;gap:6px">
                <input id="inp-dv-cmt" style="flex:1;border:1px solid #ccc8be;background:#fff;padding:5px 8px;font-size:12px" placeholder="批注 ${esc(devLocal.commentTarget.file)}:${devLocal.commentTarget.line} ...">
                <button class="dv-btn solid" id="btn-dv-cmt-save">添加</button>
                <button class="dv-btn" id="btn-dv-cmt-cancel">取消</button>
              </div>` : ''}
            ${diff.files?.length ? diff.files.map((f) => `
              <div class="dv-diff-box">
                <div class="dv-diff-hd"><span>${esc(f.path)}</span><span><b style="color:#1f6f4a">+${f.additions}</b> <b style="color:#d6402b">-${f.deletions}</b></span></div>
                ${(f.hunks || []).map((h) => (h.lines || []).slice(0, 80).map((ln) => `
                  <div class="dv-dline ${ln.type}">
                    <span style="color:#9a9792">${ln.newLine ?? ln.oldLine ?? ''}</span>
                    <span>${ln.type === 'add' ? '+' : ln.type === 'del' ? '-' : ''}</span>
                    <pre>${esc(ln.text)}</pre>
                    <button class="cbtn" data-dv-cmt-file="${esc(f.path)}" data-dv-cmt-line="${ln.newLine || ln.oldLine || 1}">+ 批注</button>
                  </div>`).join('')).join('')}
              </div>`).join('') : '<div style="font-size:12.5px;color:#8c8882">当前 Worktree 暂无未合并代码差异。</div>'}
          ` : tab === 'tests' ? `
            ${unitTests.length ? unitTests.map((u) => `
              <div class="dv-ut">
                <div style="display:flex;align-items:center;gap:8px">
                  <span style="color:${u.passed ? '#1f6f4a' : '#d6402b'};font-weight:700">${u.passed ? '✓' : '✕'}</span>
                  <span>${esc(u.name)}</span>
                </div>
                <span style="font:500 11px/1 var(--rh-f-mono);color:#8c8882">${u.ms ?? 0}ms</span>
              </div>`).join('') : '<div style="font-size:12.5px;color:#8c8882">尚无单元测试结果，点击上方 ToTDD 或执行实现。</div>'}
          ` : `
            <div style="font:500 11.5px/1.5 var(--rh-f-mono);color:#6b6865">
              分支：${esc(drawerCard.branch)} · 范围允许：${esc((drawerCard.scope?.allowPaths || []).join(', ') || '全部')} · 禁动：${esc((drawerCard.scope?.forbidPaths || []).join(', ') || '无')}
            </div>
            <pre style="margin:0;padding:12px;background:#fff;border:1px solid #e4e1da;font:400 12px/1.6 var(--rh-f-mono);white-space:pre-wrap">${esc(drawerCard.specDoc || '点击上方 ToSpec 生成本任务严格规格书。')}</pre>
            ${(drawerCard.logs || []).slice(-4).reverse().map((l) => `
              <div style="padding:10px;background:#fff;border:1px solid #e4e1da;font-size:11.5px">
                <div style="font:600 10.5px/1 var(--rh-f-mono);color:#c45b0a;margin-bottom:4px">${esc(l.step).toUpperCase()} · ${esc(l.engine)}</div>
                <pre style="margin:0;white-space:pre-wrap;font-family:var(--rh-f-mono);max-height:160px;overflow:auto">${esc(l.text)}</pre>
              </div>`).join('')}
          `}
        </div>
      </div>
    </div>`;
  }

  return `
  <div class="dv-wrap">
    <div class="dv-bar">
      <div style="font:600 12.5px/1 var(--rh-f-ui);color:#3d3b38">开发流水线 · 悬浮任意卡片查看 1 拆 N 血缘</div>
      <div class="dv-legend">
        <span><i class="dv-dot green"></i>执行中</span>
        <span><i class="dv-dot amber"></i>待 Review</span>
        <span><i class="dv-dot red"></i>失败/越界</span>
        <span><i class="dv-dot gray"></i>已完成</span>
      </div>
    </div>

    <div class="dv-board-wrap">
      <svg class="dv-svg"></svg>
      <div class="dv-board">
        ${COLUMNS.map((col) => {
          const list = cards.filter((c) => c.column === col.id);
          return `
            <div class="dv-col">
              <div class="dv-col-hd"><span>${col.label}</span><small>${list.length}</small></div>
              ${list.map((c) => {
                const dim = focusId && !lineage.ids.has(c.id);
                const lin = focusId && lineage.ids.has(c.id);
                return `
                  <button class="dv-card ${dim ? 'dim' : ''} ${lin ? 'lin' : ''}" data-card-id="${esc(c.id)}" data-sig="${esc(c.signal || 'gray')}">
                    <div class="dv-card-top">
                      <span class="dv-dot ${esc(c.signal || 'gray')}"></span>
                      <span>${esc(c.id)}</span>
                      <span style="margin-left:auto">${esc(repoName(c.repoId))}</span>
                    </div>
                    <div class="dv-card-ttl">${esc(c.title)}</div>
                    <div class="dv-card-foot">
                      <span>${esc(c.parentReqId || '')}</span>
                      <span>${esc(cardMetric(c))}</span>
                    </div>
                  </button>`;
              }).join('')}
            </div>`;
        }).join('')}
      </div>
    </div>

    ${drawerHtml}
  </div>`;
}

export function bindDev(root, ctx) {
  const { state, api, render, showToast } = ctx;
  const pid = state.project?.id;
  if (!pid) return;
  const cards = state.project.kanban?.cards || [];

  async function loadDiff(cardId) {
    try {
      const j = await api(`/api/projects/${pid}/tasks/${encodeURIComponent(cardId)}/diff`);
      devLocal.diffCache[cardId] = j.diff || j;
      state.taskDiff = devLocal.diffCache[cardId];
      render();
    } catch {}
  }

  const focusId = devLocal.hoverCardId || state.devPinnedLineageId || null;
  if (focusId) requestAnimationFrame(() => drawLineageSvg(root, cards, focusId));

  // Auto-load diff when drawer opens on diff tab
  if (state.devDrawerCardId) {
    const dc = cards.find((c) => c.id === state.devDrawerCardId);
    if (dc?.worktreePath && !devLocal.diffCache[dc.id]) loadDiff(dc.id);
  }

  // Smooth hover lineage without full re-render flicker
  root.querySelectorAll('.dv-card').forEach((el) => {
    const cid = el.dataset.cardId;
    el.addEventListener('mouseenter', () => {
      devLocal.hoverCardId = cid;
      const { ids } = getLineageSet(cards, cid);
      root.querySelectorAll('.dv-card').forEach((c) => {
        c.classList.toggle('dim', !ids.has(c.dataset.cardId));
        c.classList.toggle('lin', ids.has(c.dataset.cardId));
      });
      drawLineageSvg(root, cards, cid);
    });
    el.addEventListener('mouseleave', () => {
      devLocal.hoverCardId = null;
      const keep = state.devPinnedLineageId || null;
      const { ids } = getLineageSet(cards, keep);
      root.querySelectorAll('.dv-card').forEach((c) => {
        c.classList.toggle('dim', Boolean(keep && !ids.has(c.dataset.cardId)));
        c.classList.toggle('lin', Boolean(keep && ids.has(c.dataset.cardId)));
      });
      drawLineageSvg(root, cards, keep);
    });
    el.addEventListener('click', () => {
      state.devDrawerCardId = cid;
      state.activeDevCardId = cid;
      devLocal.drawerTab = null;
      devLocal.commentTarget = null;
      devLocal.prdOpen = false;
      render();
    });
  });

  const drawerCard = state.devDrawerCardId ? cards.find((c) => c.id === state.devDrawerCardId) : null;
  if (!drawerCard) return;

  const closeDrawer = () => { state.devDrawerCardId = null; devLocal.commentTarget = null; render(); };
  root.querySelector('#btn-dv-close')?.addEventListener('click', closeDrawer);
  root.querySelector('#dv-backdrop')?.addEventListener('click', (e) => { if (e.target.id === 'dv-backdrop') closeDrawer(); });
  root.querySelector('#btn-dv-toggle-prd')?.addEventListener('click', () => { devLocal.prdOpen = !devLocal.prdOpen; render(); });
  root.querySelector('#btn-dv-jump-prd')?.addEventListener('click', () => {
    const sections = state.project.prd?.sections || [];
    const blk = sections.find((s) => s.id === drawerCard.parentPrdSectionId) || sections[0];
    state.devDrawerCardId = null;
    if (blk) ctx.jumpToPrdBlock?.(blk.id, { openTrace: true });
  });

  root.querySelector('#sel-dv-col')?.addEventListener('change', async (e) => {
    const j = await api(`/api/projects/${pid}/tasks/${encodeURIComponent(drawerCard.id)}`, {
      method: 'PATCH', body: JSON.stringify({ column: e.target.value }),
    });
    if (j.project) state.project = j.project;
    render();
  });
  root.querySelector('#sel-dv-engine')?.addEventListener('change', (e) => { state.devEngine = e.target.value; });
  root.querySelectorAll('[data-dv-tab]').forEach((b) => {
    b.addEventListener('click', () => { devLocal.drawerTab = b.dataset.dvTab; render(); });
  });
  root.querySelector('#btn-dv-wt')?.addEventListener('click', async () => {
    const j = await api(`/api/projects/${pid}/tasks/${encodeURIComponent(drawerCard.id)}/worktree`, { method: 'POST', body: '{}' });
    if (j.project) state.project = j.project;
    showToast('真实 Git Worktree 已激活');
    await loadDiff(drawerCard.id);
  });
  root.querySelector('#btn-dv-refresh-diff')?.addEventListener('click', () => loadDiff(drawerCard.id));
  root.querySelectorAll('[data-dv-run]').forEach((b) => {
    b.addEventListener('click', async () => {
      const step = b.dataset.dvRun;
      const j = await api(`/api/projects/${pid}/tasks/${encodeURIComponent(drawerCard.id)}/run`, {
        method: 'POST', body: JSON.stringify({ step, engine: state.devEngine || 'dsh' }),
      });
      if (j.project) state.project = j.project;
      if (j.diff) devLocal.diffCache[drawerCard.id] = j.diff;
      showToast(`${step} 执行完成`);
      render();
    });
  });
  root.querySelector('#btn-dv-merge')?.addEventListener('click', async () => {
    if (!window.confirm('确认合并该 Worktree 分支并自动刷新 Archify？')) return;
    const j = await api(`/api/projects/${pid}/tasks/${encodeURIComponent(drawerCard.id)}/merge`, { method: 'POST', body: '{}' });
    if (j.project) state.project = j.project;
    delete devLocal.diffCache[drawerCard.id];
    showToast('已合并回主分支并刷新 Archify');
    render();
  });
  root.querySelectorAll('[data-dv-cmt-file]').forEach((b) => {
    b.addEventListener('click', () => {
      devLocal.commentTarget = { file: b.dataset.dvCmtFile, line: Number(b.dataset.dvCmtLine || 1) };
      render();
    });
  });
  root.querySelector('#btn-dv-cmt-cancel')?.addEventListener('click', () => { devLocal.commentTarget = null; render(); });
  root.querySelector('#btn-dv-cmt-save')?.addEventListener('click', async () => {
    const text = root.querySelector('#inp-dv-cmt')?.value?.trim();
    if (!text || !devLocal.commentTarget) return;
    const j = await api(`/api/projects/${pid}/tasks/${encodeURIComponent(drawerCard.id)}/comments`, {
      method: 'POST', body: JSON.stringify({ ...devLocal.commentTarget, text }),
    });
    if (j.project) state.project = j.project;
    devLocal.commentTarget = null;
    showToast('已添加行内批注');
    render();
  });
}
