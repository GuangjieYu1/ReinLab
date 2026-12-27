// 05 验收 VERIFY · 极简录像回放 + 人类可读 PGlite 表行变更 + 瘦身统一帧级时间轴
import { esc } from './overall.js';

const verLocal = {
  showRawSql: false,
  playTimer: null,
};

function ensureVerifyStyles() {
  if (document.getElementById('engr-ver-minimal-css')) return;
  const st = document.createElement('style');
  st.id = 'engr-ver-minimal-css';
  st.textContent = `
    .vf-wrap { display:grid; grid-template-rows:46px minmax(0,1fr) 104px; height:100%; min-height:0; background:#f4f2ed; color:#141213; }
    .vf-bar { display:flex; align-items:center; gap:10px; padding:0 16px; background:#fbfbf9; border-bottom:1px solid #e0ddd6; min-width:0; }
    .vf-sel { max-width:420px; flex:1; min-width:180px; border:1px solid #d5d1c8; background:#fff; padding:6px 10px; font:600 12px/1.2 var(--rh-f-ui); color:#141213; }
    .vf-seg { display:inline-flex; border:1px solid #d5d1c8; background:#f2f0eb; }
    .vf-seg button { border:0; background:none; padding:5px 10px; font:500 11.5px/1 var(--rh-f-ui); color:#6b6865; cursor:pointer; }
    .vf-seg button.on { background:#141213; color:#fff; }
    .vf-btn { border:1px solid #d5d1c8; background:#fff; color:#2b2927; padding:6px 11px; font:500 12px/1 var(--rh-f-ui); cursor:pointer; white-space:nowrap; }
    .vf-btn:hover { border-color:#141213; color:#141213; }
    .vf-btn.accent { background:#ff7a1a; border-color:#ff7a1a; color:#141213; font-weight:600; }
    .vf-btn.solid { background:#141213; border-color:#141213; color:#fff; }
    .vf-btn.on { background:#1f6f4a; border-color:#1f6f4a; color:#fff; }

    .vf-mid { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); min-height:0; min-width:0; overflow:hidden; }
    .vf-left { background:#191819; display:flex; flex-direction:column; min-width:0; min-height:0; overflow:hidden; }
    .vf-step-cap { padding:9px 16px; background:#121112; border-bottom:1px solid #2b292b; color:#ecebe7; display:flex; align-items:center; justify-content:space-between; gap:10px; font-size:12px; }
    .vf-canvas { flex:1; min-height:0; overflow:auto; display:grid; place-items:center; padding:14px; }
    .vf-frame { position:relative; background:#fff; border:1px solid #3a383a; overflow:hidden; display:flex; flex-direction:column; }
    .vf-frame.desktop { width:100%; height:100%; min-height:340px; }
    .vf-frame.phone { width:336px; height:100%; min-height:420px; max-height:560px; border:6px solid #0d0c0d; border-radius:14px; box-shadow:0 16px 36px rgba(0,0,0,.45); }
    .vf-frame iframe { flex:1; width:100%; border:0; background:#fff; }
    .vf-reticle { position:absolute; pointer-events:none; border:2px solid #c2f63a; background:rgba(194,246,58,.14); box-shadow:0 0 0 3px rgba(20,18,19,.5); transition:all 260ms ease; }
    .vf-reticle.fail { border-color:#d6402b; background:rgba(214,64,43,.16); }

    .vf-right { background:#fbfbf9; border-left:1px solid #e0ddd6; display:flex; flex-direction:column; min-width:0; min-height:0; }
    .vf-rhead { padding:10px 16px; border-bottom:1px solid #eceae4; display:flex; align-items:center; justify-content:space-between; gap:8px; }
    .vf-rbody { flex:1; min-height:0; overflow:auto; padding:14px 16px; display:grid; align-content:start; gap:10px; }
    .vf-diff-card { padding:11px 13px; background:#fff; border:1px solid #e4e1da; border-left:3px solid #1f6f4a; display:grid; gap:5px; }
    .vf-diff-card.UPDATE { border-left-color:#ff7a1a; }
    .vf-diff-card.DELETE { border-left-color:#d6402b; }
    .vf-diff-hd { display:flex; justify-content:space-between; align-items:center; font:600 11.5px/1 var(--rh-f-mono); }
    .vf-diff-kv { font-size:12.5px; color:#2b2927; display:grid; gap:3px; }
    .vf-old { color:#a03427; text-decoration:line-through; margin-right:6px; font-family:var(--rh-f-mono); }
    .vf-new { color:#1f6f4a; font-weight:700; font-family:var(--rh-f-mono); }

    .vf-timeline { background:#fff; border-top:1px solid #dcd9d0; padding:0 16px; display:flex; align-items:center; gap:14px; min-width:0; }
    .vf-ctrl { display:flex; align-items:center; gap:6px; flex:none; }
    .vf-track { flex:1; min-width:0; display:flex; align-items:center; gap:8px; overflow-x:auto; padding:6px 0; }
    .vf-step { flex:1; min-width:140px; max-width:240px; border:1px solid #e2dfd7; background:#fbfbf9; padding:8px 10px; text-align:left; cursor:pointer; display:grid; gap:4px; color:#2b2927; }
    .vf-step.on { border-color:#141213; background:#141213; color:#fff; }
    .vf-step-top { display:flex; justify-content:space-between; font:600 10.5px/1 var(--rh-f-mono); color:#8c8882; }
    .vf-step.on .vf-step-top { color:#c2f63a; }
    .vf-step-lbl { font:500 11.5px/1.25 var(--rh-f-ui); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }

    .vf-verdict-box { flex:none; display:flex; align-items:center; gap:8px; }
    .vf-vpill { padding:6px 11px; font:700 11.5px/1 var(--rh-f-mono); }
    .vf-vpill.PASS { background:#e3f5e9; color:#1f6f4a; border:1px solid #a8dcba; }
    .vf-vpill.EXPECTED_FAIL { background:#fff3e5; color:#b85309; border:1px solid #f2c48d; }
    .vf-vpill.UNEXPECTED_PASS, .vf-vpill.FAIL { background:#fce8e5; color:#b82a1a; border:1px solid #e8aca4; }
  `;
  document.head.appendChild(st);
}

function fmtMoneyVal(col, val) {
  if (/cents$/i.test(col) && typeof val === 'number') return `¥${(val / 100).toFixed(2)}`;
  if (typeof val === 'object' && val !== null) return JSON.stringify(val).slice(0, 68);
  return String(val ?? '');
}

const COL_LABEL = {
  status: '状态',
  balance_cents: '钱包余额',
  final_cents: '实付金额',
  amount_cents: '原价',
  discount_cents: '优惠抵扣',
  coupon_code: '优惠券',
  order_no: '订单号',
  action: '审计动作',
  user_id: '用户',
};

function renderHumanDiffCard(d) {
  const op = String(d.op || 'UPDATE').toUpperCase();
  const opLabel = op === 'INSERT' ? '新增记录' : op === 'UPDATE' ? '状态更新' : '删除记录';
  const opColor = op === 'INSERT' ? '#1f6f4a' : op === 'UPDATE' ? '#c45b0a' : '#d6402b';
  let lines = '';

  if (op === 'UPDATE') {
    const cols = (d.changedCols || []).filter((c) => c !== 'updated_at');
    const showCols = cols.length ? cols : (d.changedCols || []);
    lines = showCols.map((c) => `
      <div>
        <span style="color:#7d7973">${esc(COL_LABEL[c] || c)}：</span>
        <span class="vf-old">${esc(fmtMoneyVal(c, d.before?.[c]))}</span>→
        <span class="vf-new">${esc(fmtMoneyVal(c, d.after?.[c]))}</span>
      </div>`).join('');
  } else if (op === 'INSERT') {
    const row = d.after || {};
    const keys = Object.keys(row).filter((k) => !['id', 'created_at', 'updated_at', 'detail'].includes(k)).slice(0, 4);
    lines = keys.map((k) => `<div><span style="color:#7d7973">${esc(COL_LABEL[k] || k)}：</span><b>${esc(fmtMoneyVal(k, row[k]))}</b></div>`).join('');
  } else {
    lines = `<div style="color:#a03427">已删除主键 #${esc(d.pk)}</div>`;
  }

  return `
    <div class="vf-diff-card ${esc(op)}">
      <div class="vf-diff-hd">
        <span>${esc(d.table)} #${esc(d.pk)}</span>
        <span style="color:${opColor}">${opLabel}</span>
      </div>
      <div class="vf-diff-kv">${lines}</div>
    </div>`;
}

export function renderVerify(state) {
  ensureVerifyStyles();
  const proj = state.project;
  const vf = proj.verify || { deviceMode: 'ios', targetUrl: `/sandbox-app/${proj.id}`, scenarios: [], reflections: [] };
  const scenarios = vf.scenarios || [];
  const activeScId = state.activeScenarioId || state.verifyScenarioId || scenarios[0]?.id || '';
  const sc = scenarios.find((s) => s.id === activeScId) || scenarios[0] || null;
  const run = sc?.lastRun || null;
  const frames = run?.frames || [];
  const fIdx = Math.min(Math.max(0, state.activeFrameIdx || 0), Math.max(0, frames.length - 1));
  const curFrame = frames[fIdx] || null;
  const device = vf.deviceMode === 'desktop' ? 'desktop' : 'phone';
  const takeover = Boolean(state.verifyTakeover);

  const activeDiffs = takeover
    ? (state.liveFrameDiff?.changes || state.liveMutations?.[0]?.diff?.changes || [])
    : (curFrame?.pgDiffs || []);
  const activeTrace = takeover
    ? (state.liveMutations?.[0]?.trace || [])
    : (curFrame?.httpTrace || []);
  const snap = state.pgSnapshot || { schemaName: vf.isolatedSchema || 'pglite', tables: {} };

  const verdictLabel = (v) => ({
    PASS: '✓ 达标通过',
    EXPECTED_FAIL: '⚠ 需求已演化 · 预期失效',
    UNEXPECTED_PASS: '⛔ 意外通过 · 危险',
    FAIL: '✕ 未达预期状态',
  }[v] || '待运行');

  return `
  <div class="vf-wrap">
    <!-- 顶部单行极简控制栏 -->
    <div class="vf-bar">
      <select class="vf-sel" id="sel-vf-sc">
        ${scenarios.map((s) => `<option value="${esc(s.id)}" ${s.id === sc?.id ? 'selected' : ''}>${esc(s.id)} · ${esc(s.title)}${s.expectedOutcome === 'EXPECT_FAIL' ? ' ⚡[需求已演化]' : ''}</option>`).join('')}
      </select>
      <button class="vf-btn accent" id="btn-vf-run">▶ 运行验收</button>
      <div class="vf-seg">
        <button class="${device === 'desktop' ? 'on' : ''}" data-vf-dev="desktop">桌面</button>
        <button class="${device === 'phone' ? 'on' : ''}" data-vf-dev="ios">手机</button>
      </div>
      <button class="vf-btn ${takeover ? 'on' : ''}" id="btn-vf-takeover">${takeover ? '✓ 接管操作中' : '✋ 接管操作'}</button>
      <button class="vf-btn" id="btn-vf-reset" title="重置隔离 PGlite 数据库">↺ 重置库</button>
    </div>

    <!-- 中间 50/50：左录像回放/实时接管 | 右人类可读 PGlite 表行变更 -->
    <div class="vf-mid">
      <div class="vf-left">
        <div class="vf-step-cap">
          <span>${takeover ? '✋ 实时接管模式：直接点击页面，右侧同步捕捉 PGlite 变更' : curFrame ? `STEP ${fIdx + 1}/${frames.length} · ${esc(curFrame.stepLabel)}` : '点击「运行验收」开始拟人化回放，或点「接管操作」亲自测试'}</span>
          <span style="font:500 10.5px/1 var(--rh-f-mono);color:#9a9792">${device === 'phone' ? 'iOS H5' : 'DESKTOP'}</span>
        </div>
        <div class="vf-canvas">
          <div class="vf-frame ${device}">
            <iframe id="vf-iframe" src="${esc(vf.targetUrl || `/sandbox-app/${proj.id}`)}"></iframe>
            ${!takeover && curFrame?.coord ? `
              <div class="vf-reticle ${curFrame.status === 'fail' ? 'fail' : ''}"
                style="left:${curFrame.coord.x}%;top:${curFrame.coord.y}%;width:${curFrame.coord.w || 22}%;height:${curFrame.coord.h || 10}%">
              </div>` : ''}
          </div>
        </div>
      </div>

      <div class="vf-right">
        <div class="vf-rhead">
          <div style="display:flex;align-items:center;gap:8px">
            <span style="width:7px;height:7px;border-radius:50%;background:#1f6f4a"></span>
            <strong style="font-size:13px">数据库真实变更</strong>
            <span style="font:500 10.5px/1 var(--rh-f-mono);color:#8c8882">PGlite · ${esc(snap.schemaName || 'isolated')}</span>
          </div>
          <button class="vf-btn" id="btn-vf-raw" style="padding:3px 8px;font-size:11px">${verLocal.showRawSql ? '隐藏 SQL/全表' : '查看 SQL 与全表'}</button>
        </div>

        <div class="vf-rbody">
          ${activeDiffs.length ? activeDiffs.map(renderHumanDiffCard).join('') : `
            <div style="padding:22px 14px;border:1px dashed #d5d1c8;color:#7d7973;font-size:12.5px;text-align:center">
              ${run ? '该步骤为只读浏览，未产生数据库写入；点击下方时间轴切到写入步骤。' : '运行验收或接管操作后，每一步触发的 PostgreSQL 行级变化将实时显示在此。'}
            </div>`}

          ${verLocal.showRawSql ? `
            <div style="padding:10px 12px;background:#141213;color:#d8d5cf;font:400 11px/1.55 var(--rh-f-mono);overflow:auto">
              <div style="color:#ff7a1a;margin-bottom:4px">SQL & HTTP TRACE</div>
              ${activeTrace.length ? activeTrace.map((t) => `<div>&gt; ${esc(t)}</div>`).join('') : '<div style="color:#777">暂无追踪日志</div>'}
            </div>
            ${Object.entries(snap.tables || {}).map(([tbl, rows]) => `
              <div style="border:1px solid #e0ddd6;background:#fff;overflow:auto">
                <div style="padding:5px 9px;background:#f2f0eb;font:600 11px/1 var(--rh-f-mono)">${esc(tbl)} (${rows.length} 行)</div>
                <pre style="margin:0;padding:8px;font:400 10.5px/1.45 var(--rh-f-mono);max-height:130px;overflow:auto">${esc(JSON.stringify(rows.slice(-4), null, 2))}</pre>
              </div>`).join('')}
          ` : ''}
        </div>
      </div>
    </div>

    <!-- 底部瘦身统一帧级时间轴 -->
    <div class="vf-timeline">
      <div class="vf-ctrl">
        <button class="vf-btn solid" id="btn-vf-play" ${frames.length ? '' : 'disabled'}>${state.verifyPlaying ? '⏸ 暂停' : '▶ 回放'}</button>
        <button class="vf-btn" id="btn-vf-prev" ${fIdx > 0 ? '' : 'disabled'}>‹</button>
        <button class="vf-btn" id="btn-vf-next" ${fIdx < frames.length - 1 ? '' : 'disabled'}>›</button>
      </div>

      <div class="vf-track">
        ${frames.length ? frames.map((fr, i) => `
          <button class="vf-step ${i === fIdx ? 'on' : ''}" data-vf-frame="${i}">
            <div class="vf-step-top">
              <span>STEP ${i + 1}</span>
              <span>${fr.pgDiffs?.length ? `+${fr.pgDiffs.length} 行` : '只读'}</span>
            </div>
            <div class="vf-step-lbl">${esc(fr.stepLabel)}</div>
          </button>`).join('') : `<div style="font-size:12px;color:#8c8882">点击上方「▶ 运行验收」生成帧级同步回放轨道</div>`}
      </div>

      <div class="vf-verdict-box">
        ${run ? `<span class="vf-vpill ${esc(run.verdict)}">${esc(verdictLabel(run.verdict))}</span>` : ''}
        ${run?.verdict === 'EXPECTED_FAIL' ? `<button class="vf-btn accent" id="btn-vf-migrate">迁移新版用例</button>` : ''}
        ${run && (run.verdict === 'FAIL' || run.verdict === 'UNEXPECTED_PASS') ? `<button class="vf-btn solid" id="btn-vf-bounce">反思并打回开发</button>` : ''}
      </div>
    </div>
  </div>`;
}

export function bindVerify(root, ctx) {
  const { state, api, render, showToast } = ctx;
  const pid = state.project?.id;
  if (!pid) return;
  const scenarios = state.project.verify?.scenarios || [];
  const sc = scenarios.find((s) => s.id === (state.activeScenarioId || state.verifyScenarioId)) || scenarios[0] || null;
  const frames = sc?.lastRun?.frames || [];

  state.onLiveMutated = (diff, snapshot) => {
    state.liveFrameDiff = diff;
    if (snapshot) state.pgSnapshot = snapshot;
    const body = root.querySelector('.vf-rbody');
    if (body && state.verifyTakeover) {
      const changes = diff?.changes || [];
      body.innerHTML = changes.length ? changes.map(renderHumanDiffCard).join('') : '<div style="font-size:12px;color:#8c8882">无变更</div>';
    }
  };

  function stopPlay() {
    clearInterval(verLocal.playTimer);
    verLocal.playTimer = null;
    state.verifyPlaying = false;
  }

  root.querySelector('#sel-vf-sc')?.addEventListener('change', (e) => {
    stopPlay();
    state.activeScenarioId = e.target.value;
    state.verifyScenarioId = e.target.value;
    state.activeFrameIdx = 0;
    render();
  });
  root.querySelectorAll('[data-vf-dev]').forEach((b) => {
    b.addEventListener('click', async () => {
      const j = await api(`/api/projects/${pid}/verify/config`, { method: 'PATCH', body: JSON.stringify({ deviceMode: b.dataset.vfDev }) });
      if (j.project) state.project = j.project;
      render();
    });
  });
  root.querySelector('#btn-vf-takeover')?.addEventListener('click', () => {
    stopPlay();
    state.verifyTakeover = !state.verifyTakeover;
    render();
  });
  root.querySelector('#btn-vf-raw')?.addEventListener('click', () => { verLocal.showRawSql = !verLocal.showRawSql; render(); });
  root.querySelector('#btn-vf-reset')?.addEventListener('click', async () => {
    stopPlay();
    const j = await api(`/api/projects/${pid}/verify/reset`, { method: 'POST', body: '{}' });
    if (j.snapshot) state.pgSnapshot = j.snapshot;
    state.liveFrameDiff = null;
    showToast('隔离 PGlite 数据库已重置');
    render();
  });
  root.querySelector('#btn-vf-run')?.addEventListener('click', async () => {
    if (!sc) return;
    stopPlay();
    state.verifyTakeover = false;
    const j = await api(`/api/projects/${pid}/verify/scenarios/${encodeURIComponent(sc.id)}/run`, { method: 'POST', body: '{}' });
    if (j.project) state.project = j.project;
    if (j.snapshot) state.pgSnapshot = j.snapshot;
    const newFrames = j.run?.frames || [];
    state.activeFrameIdx = Math.max(0, newFrames.length - 1);
    showToast(`${sc.id}：${j.run?.label || j.run?.verdict}`, j.run?.verdict === 'FAIL' || j.run?.verdict === 'UNEXPECTED_PASS');
    render();
  });
  root.querySelectorAll('[data-vf-frame]').forEach((b) => {
    b.addEventListener('click', () => { stopPlay(); state.verifyTakeover = false; state.activeFrameIdx = Number(b.dataset.vfFrame || 0); render(); });
  });
  root.querySelector('#btn-vf-prev')?.addEventListener('click', () => { stopPlay(); state.activeFrameIdx = Math.max(0, (state.activeFrameIdx || 0) - 1); render(); });
  root.querySelector('#btn-vf-next')?.addEventListener('click', () => { stopPlay(); state.activeFrameIdx = Math.min(frames.length - 1, (state.activeFrameIdx || 0) + 1); render(); });
  root.querySelector('#btn-vf-play')?.addEventListener('click', () => {
    if (state.verifyPlaying) { stopPlay(); render(); return; }
    state.verifyTakeover = false;
    state.verifyPlaying = true;
    state.activeFrameIdx = 0;
    render();
    verLocal.playTimer = setInterval(() => {
      if ((state.activeFrameIdx || 0) >= frames.length - 1) { stopPlay(); render(); return; }
      state.activeFrameIdx += 1;
      render();
    }, 1300);
  });
  root.querySelector('#btn-vf-migrate')?.addEventListener('click', async () => {
    if (!sc) return;
    const j = await api(`/api/projects/${pid}/verify/scenarios/${encodeURIComponent(sc.id)}/migrate`, { method: 'POST', body: '{}' });
    if (j.project) state.project = j.project;
    showToast('已按最新需求迁移验收断言');
    render();
  });
  root.querySelector('#btn-vf-bounce')?.addEventListener('click', async () => {
    if (!sc?.lastRun?.id) return;
    const refRes = await api(`/api/projects/${pid}/verify/reflect`, { method: 'POST', body: JSON.stringify({ runId: sc.lastRun.id }) });
    const refId = refRes.reflection?.id;
    const bRes = await api(`/api/projects/${pid}/verify/bounce-to-dev`, { method: 'POST', body: JSON.stringify({ reflectionId: refId }) });
    if (bRes.project) state.project = bRes.project;
    showToast('已生成根因反思并打回 04 开发看板');
    if (bRes.task?.id || bRes.card?.id) ctx.jumpToDevTask?.(bRes.task?.id || bRes.card?.id);
  });
}
