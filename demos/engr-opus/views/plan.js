// 02 拍板 · Plan — calm single-axis change-order studio.
// Rail: change list. Stage (820px axis): header → 原始素材 strip → 影响面 bar (+collapsed details) → 拍板与开干 hero.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const local = { composer: false, draft: '', channel: '飞书', image: null, file: null, answers: {}, lightbox: null, busy: '', more: false };
const STATUS = { discussing: '研讨中', ready: '已就绪', building: '落地中', review: '待审阅' };
const TONE = { 研讨中: 'talk', 已就绪: 'ready', 落地中: 'build', 待审阅: 'review' };
const CHANNELS = ['飞书', '微信', '会议', '工单', '自测'];
const label = (s) => STATUS[s] || s || '研讨中';
const optKey = (o) => String(o?.id ?? o?.label ?? o);
const optText = (o) => (typeof o === 'object' ? o.label ?? o.title ?? o.id : o);
const repoName = (r) => String(r ?? '').replace(/^borui[a-z]*-/, '');
const fmt = (t) => { const d = new Date(t); return isNaN(d) ? esc(t || '') : `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const pidOf = (state) => encodeURIComponent(state.project?.id || '');
function imagesOf(chg, state) {
  const imgs = (chg.attachments || []).filter((a) => a.kind === 'image' && a.url);
  if (!imgs.length && chg.id === 'CHG-001') imgs.push({ kind: 'image', name: 'chg-001-screenshot.png', url: `/api/projects/${pidOf(state)}/assets/chg-001-screenshot.png` });
  return imgs;
}
const chosenOf = (chg) => ({ ...Object.fromEntries((chg.decisions || []).filter((d) => d.chosen != null).map((d) => [d.id, optKey(d.chosen)])), ...(local.answers[chg.id] || {}) });

const CSS = `<style>
.pl-root{height:100%;display:grid;grid-template-columns:248px minmax(0,1fr);background:var(--ox-bg);color:var(--ox-fg);font-family:var(--ox-f-ui);overflow:hidden}
.pl-rail{border-right:1px solid var(--ox-rule-2);display:flex;flex-direction:column;min-height:0;background:var(--ox-sunken)}
.pl-rail__top{display:flex;align-items:center;justify-content:space-between;padding:16px 14px 10px}
.pl-eyebrow{font:600 10.5px/1 var(--ox-f-mono);letter-spacing:.14em;text-transform:uppercase;color:var(--ox-fg-4)}
.pl-new{padding:5px 10px;border-radius:var(--ox-r-sm);border:1px solid var(--ox-rule);background:var(--ox-surface);color:var(--ox-fg);font:600 12px var(--ox-f-ui);cursor:pointer}.pl-new:hover{border-color:var(--ox-fg-4)}
.pl-list{flex:1;overflow:auto;padding:4px 8px 12px}
.pl-item{display:block;width:100%;text-align:left;padding:10px;margin-bottom:2px;border-radius:var(--ox-r-sm);border:0;background:none;cursor:pointer;color:inherit;font:inherit}
.pl-item:hover{background:var(--ox-hover)}.pl-item.is-active{background:var(--ox-surface);box-shadow:var(--ox-sh-1)}
.pl-item__row{display:flex;align-items:center;gap:7px;font:500 11px var(--ox-f-mono);color:var(--ox-fg-4)}
.pl-item__t{margin:5px 0 0;font-size:13px;line-height:1.45;color:var(--ox-fg-3);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.pl-item.is-active .pl-item__t{color:var(--ox-fg)}
.pl-dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--ox-fg-4)}
.pl-dot--talk{background:var(--ox-accent)}.pl-dot--ready{background:var(--ox-ok)}.pl-dot--build{background:var(--ox-live)}.pl-dot--review{background:#c48a12}
.pl-grow{flex:1}.pl-hint{font:11.5px var(--ox-f-mono);color:var(--ox-fg-4)}
.pl-stage{overflow:auto;min-height:0}.pl-canvas{max-width:820px;margin:0 auto;padding:24px 28px 40px}
.pl-head{display:flex;align-items:flex-start;gap:14px;margin-bottom:20px}.pl-head__main{flex:1;min-width:0}
.pl-head__id{display:flex;align-items:center;gap:8px;font:600 11.5px var(--ox-f-mono);color:var(--ox-fg-4);letter-spacing:.06em}
.pl-title{margin:6px 0 0;font:600 21px/1.35 var(--ox-f-ui);letter-spacing:-.01em;outline:none;border-radius:6px}.pl-title:focus{box-shadow:0 0 0 2px var(--ox-accent-wash)}
.pl-badge{padding:2px 8px;border-radius:var(--ox-r-pill);font:500 11px var(--ox-f-mono);letter-spacing:0;color:var(--ox-fg-3);background:var(--ox-sunken)}
.pl-badge--talk{color:var(--ox-accent-text);background:var(--ox-accent-wash)}.pl-badge--ready{color:var(--ox-ok);background:var(--ox-ok-wash)}.pl-badge--build{color:var(--ox-live);background:var(--ox-live-wash)}.pl-badge--review{color:#8a5d00;background:#fbf1d9}
.pl-links{display:flex;gap:2px;flex-wrap:wrap;justify-content:flex-end;padding-top:2px}
.pl-link{border:0;background:none;color:var(--ox-fg-3);font:500 12px var(--ox-f-mono);padding:4px 7px;border-radius:6px;cursor:pointer;text-decoration:none}.pl-link:hover{background:var(--ox-hover);color:var(--ox-accent-text)}
.pl-band{padding:16px 0;border-top:1px solid var(--ox-rule-2)}
.pl-band__k{font:600 10.5px/1 var(--ox-f-mono);letter-spacing:.12em;color:var(--ox-fg-4);margin-bottom:10px}
.pl-mat{display:flex;gap:18px;align-items:center;min-height:84px}.pl-mat__txt{flex:1;min-width:0}
.pl-quote{margin:0;font:15px/1.6 var(--ox-f-read);color:var(--ox-fg-2);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.pl-ai{margin:6px 0 0;font-size:12.5px;color:var(--ox-fg-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.pl-ai b{color:var(--ox-accent-text);font:600 11px var(--ox-f-mono);margin-right:6px}
.pl-thumb{position:relative;flex:none;width:180px;height:84px;padding:0;border:1px solid var(--ox-rule);border-radius:var(--ox-r-sm);overflow:hidden;cursor:zoom-in;background:var(--ox-sunken)}
.pl-thumb img{width:100%;height:100%;object-fit:cover;object-position:top;display:block}
.pl-thumb span{position:absolute;inset:auto 6px 6px auto;padding:2px 7px;border-radius:var(--ox-r-pill);background:rgba(15,16,18,.72);color:#fff;font:500 11px var(--ox-f-ui);opacity:0;transition:opacity var(--ox-d1)}.pl-thumb:hover span{opacity:1}
.pl-imp{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.pl-pill{display:inline-flex;align-items:center;padding:3px 9px;border-radius:var(--ox-r-pill);border:1px solid var(--ox-rule);font:500 11.5px var(--ox-f-mono);color:var(--ox-fg-2);background:var(--ox-surface);white-space:nowrap;text-decoration:none}
.pl-ok{font-size:12.5px;color:var(--ox-ok)}.pl-warn{font-size:12.5px;color:#8a5d00}
.pl-more{margin-top:10px}.pl-more summary{cursor:pointer;list-style:none;font-size:12.5px;color:var(--ox-fg-4)}.pl-more summary::-webkit-details-marker{display:none}.pl-more summary:hover{color:var(--ox-fg-2)}
.pl-more[open] summary{margin-bottom:12px}.pl-more[open] .pl-arrow{display:inline-block;transform:rotate(90deg)}
.pl-sub{font:600 11px var(--ox-f-mono);color:var(--ox-fg-4);margin:14px 0 6px}
.pl-files{margin:0;padding:0;list-style:none;font:12px/1.9 var(--ox-f-mono);color:var(--ox-fg-3)}
.pl-line{font-size:12.5px;line-height:1.65;color:var(--ox-fg-2);margin:4px 0}
.pl-msg{font-size:13px;line-height:1.6;margin:8px 0}.pl-msg__who{font:600 10.5px var(--ox-f-mono);color:var(--ox-fg-4);margin-bottom:2px}.pl-msg--ai .pl-msg__who{color:var(--ox-accent-text)}
.pl-hero{margin-top:4px;padding:22px 24px;border:1px solid var(--ox-rule);border-radius:var(--ox-r);background:var(--ox-surface);box-shadow:var(--ox-sh-1)}
.pl-hero__h{display:flex;align-items:baseline;justify-content:space-between;margin-bottom:16px}.pl-hero__h b{font-size:15px;font-weight:600}
.pl-q{margin:0 0 10px;font-size:14px;font-weight:600;line-height:1.5}.pl-q span{font:600 11px var(--ox-f-mono);color:var(--ox-accent-text);margin-right:8px}
.pl-opts{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px;margin-bottom:20px}
.pl-opt{position:relative;text-align:left;padding:12px 34px 12px 14px;border:1px solid var(--ox-rule);border-radius:var(--ox-r-sm);background:var(--ox-bg);color:var(--ox-fg-2);font:13px/1.55 var(--ox-f-ui);cursor:pointer;transition:border-color var(--ox-d1),background var(--ox-d1)}
.pl-opt:hover{border-color:var(--ox-fg-4)}.pl-opt.is-chosen{border-color:var(--ox-accent);background:var(--ox-accent-wash);color:var(--ox-fg);box-shadow:0 0 0 1px var(--ox-accent)}
.pl-opt.is-chosen::after{content:'✓';position:absolute;right:12px;top:11px;color:var(--ox-accent-text);font-weight:700}
.pl-sumk{font:600 11px var(--ox-f-mono);color:var(--ox-fg-4);margin:4px 0 8px}
.pl-check{margin:0 0 18px;padding:0;list-style:none;font-size:13.5px;line-height:1.8;color:var(--ox-fg-2)}.pl-check li::before{content:'✓  ';color:var(--ox-ok);font-weight:700}
.pl-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding-top:16px;border-top:1px solid var(--ox-rule-2)}
.pl-ask{display:flex;gap:6px;flex:1;min-width:240px}
.pl-input{flex:1;min-width:0;padding:8px 12px;border:1px solid var(--ox-rule);border-radius:var(--ox-r-sm);background:var(--ox-bg);color:var(--ox-fg);font:13px var(--ox-f-ui);outline:none}.pl-input:focus{border-color:var(--ox-accent)}
.pl-btn{padding:8px 13px;border-radius:var(--ox-r-sm);border:1px solid var(--ox-rule);background:var(--ox-surface);color:var(--ox-fg);font:600 13px var(--ox-f-ui);cursor:pointer;white-space:nowrap}
.pl-btn:hover{background:var(--ox-hover)}.pl-btn:disabled{opacity:.5;cursor:progress}
.pl-btn--quiet{border-color:transparent;background:none;color:var(--ox-fg-3)}
.pl-btn--ink{background:var(--ox-fg);color:var(--ox-bg);border-color:transparent}.pl-btn--ink:hover{background:var(--ox-fg-2)}
.pl-btn--go{background:var(--ox-accent);color:#fff;border-color:transparent;padding:10px 18px;font-size:14px}.pl-btn--go:hover{background:var(--ox-accent);box-shadow:var(--ox-glow)}
.pl-composer{margin:0 0 22px;border:1.5px dashed var(--ox-fg-4);border-radius:var(--ox-r);padding:14px 16px;background:var(--ox-surface);animation:plDown var(--ox-d2) var(--ox-ease)}
.pl-composer.is-over{border-color:var(--ox-accent);background:var(--ox-accent-wash)}
.pl-composer textarea{width:100%;min-height:64px;resize:vertical;border:0;outline:none;background:none;color:var(--ox-fg);font:15px/1.7 var(--ox-f-read)}
.pl-composer__bar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:8px}.pl-composer__prev{max-height:96px;border-radius:6px;border:1px solid var(--ox-rule);display:block;margin-top:6px}
.pl-chan{padding:3px 10px;border-radius:var(--ox-r-pill);border:1px solid var(--ox-rule);background:none;color:var(--ox-fg-3);font:12px var(--ox-f-ui);cursor:pointer}.pl-chan.is-on{background:var(--ox-fg);color:var(--ox-bg);border-color:transparent}
.pl-empty{display:grid;place-items:center;height:100%;color:var(--ox-fg-4);font-size:14px;text-align:center;line-height:1.8}
.pl-lb{position:fixed;inset:0;z-index:80;display:grid;place-items:center;background:rgba(15,16,18,.82);backdrop-filter:blur(6px);cursor:zoom-out;animation:plFade var(--ox-d2) var(--ox-ease)}
.pl-lb img{max-width:92vw;max-height:88vh;border-radius:var(--ox-r);box-shadow:var(--ox-sh-2)}
@keyframes plFade{from{opacity:0}}@keyframes plDown{from{opacity:0;transform:translateY(-6px)}}
</style>`;
function railHTML(changes, active) {
  const items = changes.map((c) => {
    const s = label(c.status);
    return `<button class="pl-item${c.id === active?.id ? ' is-active' : ''}" data-pick="${esc(c.id)}" data-change-id="${esc(c.id)}">
      <div class="pl-item__row"><span class="pl-dot pl-dot--${TONE[s] || 'talk'}"></span>${esc(c.id)}<span class="pl-grow"></span>${(c.impact?.repos || []).length} repo</div>
      <p class="pl-item__t">${esc(c.title || c.rawText)}</p></button>`;
  }).join('');
  return `<aside class="pl-rail"><div class="pl-rail__top"><div class="pl-eyebrow">02 拍板</div>
    <button class="pl-new" data-act="compose">${local.composer ? '× 收起' : '+ 新建变更单'}</button></div>
    <div class="pl-list">${items || '<p class="pl-hint" style="padding:10px">还没有变更单。</p>'}</div></aside>`;
}
function composerHTML() {
  if (!local.composer) return '';
  const att = local.image ? `<img class="pl-composer__prev" src="${esc(local.image.dataUrl)}" alt="">` : local.file ? `<span class="pl-pill">📎 ${esc(local.file.name)}</span>` : '';
  return `<div class="pl-composer" data-drop>
    <textarea data-f="draft" placeholder="一句话 + 截图：例「结算页优惠券叠加后金额显示错了，红框那块…」">${esc(local.draft)}</textarea>${att}
    <div class="pl-composer__bar">${CHANNELS.map((c) => `<button class="pl-chan${c === local.channel ? ' is-on' : ''}" data-chan="${c}">${c}</button>`).join('')}
      <span class="pl-grow"></span><label class="pl-btn pl-btn--quiet" style="cursor:pointer">📎 附件<input type="file" data-f="file" hidden></label>
      <button class="pl-btn pl-btn--ink" data-act="submit" ${local.busy ? 'disabled' : ''}>${local.busy === 'create' ? 'AI 解析中…' : '投喂 → 生成'}</button></div>
    <div class="pl-hint" style="margin-top:6px">⌘V 粘贴截图 · ⌘↵ 提交</div></div>`;
}
function linksHTML(chg) {
  const tasks = (chg.linkedTaskIds || []).map((id) => `<button class="pl-link" data-task="${esc(id)}">${esc(id)}</button>`).join('');
  return `<div class="pl-links">${tasks}<button class="pl-link" data-act="verify">04 验收 →</button></div>`;
}
function materialHTML(chg, state) {
  const img = imagesOf(chg, state)[0];
  const meta = [chg.channel, chg.author, fmt(chg.createdAt)].filter(Boolean).map(esc).join(' · ');
  return `<section class="pl-band"><div class="pl-band__k">原始素材</div><div class="pl-mat"><div class="pl-mat__txt">
    <p class="pl-quote">${esc(chg.rawText || '—')}</p>
    <div class="pl-hint" style="margin:7px 0 0">${meta}</div>
    ${chg.aiSummary ? `<p class="pl-ai"><b>AI</b>${esc(chg.aiSummary)}</p>` : ''}</div>
    ${img ? `<button class="pl-thumb" data-zoom="${esc(img.url)}" title="${esc(img.name)}"><img src="${esc(img.url)}" alt="${esc(img.name)}" loading="lazy"><span>🔍 放大</span></button>` : ''}</div></section>`;
}
function impactHTML(chg) {
  const im = chg.impact || {};
  const repos = (im.repos || []).map((r) => `<span class="pl-pill">${esc(repoName(r))}</span>`).join('') || '<span class="pl-hint">待分析</span>';
  const warns = im.ruleWarnings || [];
  const bad = warns.find((w) => String(w.severity).toLowerCase() !== 'pass');
  const status = bad ? `<span class="pl-warn">⚠ ${esc(bad.text || bad.ruleId)}</span>` : warns.length ? '<span class="pl-ok">✓ 铁律合规</span>' : '';
  const files = im.files || [], risks = im.sharedRisks || [], msgs = chg.messages || [];
  const hasMore = files.length || risks.length || warns.length || msgs.length;
  const details = hasMore ? `<details class="pl-more"${local.more ? ' open' : ''} data-more>
    <summary><span class="pl-arrow">▸</span> 文件 (${files.length}) · 研讨 (${msgs.length})</summary>
    ${files.length ? `<div class="pl-sub">受影响文件</div><ul class="pl-files">${files.map((f) => `<li>▸ ${esc(f)}</li>`).join('')}</ul>` : ''}
    ${risks.map((r) => `<p class="pl-line pl-warn">⚠ ${esc(r)}</p>`).join('')}
    ${warns.map((w) => { const ok = String(w.severity).toLowerCase() === 'pass'; return `<p class="pl-line ${ok ? 'pl-ok' : 'pl-warn'}">${ok ? '✓' : '⚠'} ${esc(w.ruleId)} · ${esc(w.text)}</p>`; }).join('')}
    ${msgs.length ? `<div class="pl-sub">AI 研讨记录</div>${msgs.map((m) => `<div class="pl-msg pl-msg--${m.role === 'user' ? 'user' : 'ai'}"><div class="pl-msg__who">${m.role === 'user' ? 'YOU' : 'AI'} · ${fmt(m.at)}</div>${esc(m.text)}</div>`).join('')}` : ''}
  </details>` : '';
  return `<section class="pl-band"><div class="pl-band__k">影响面摘要</div>
    <div class="pl-imp">${repos}<span class="pl-grow"></span>${status}</div>${details}</section>`;
}
function heroHTML(chg) {
  const ds = chg.decisions || [], picked = chosenOf(chg), dirty = Object.keys(local.answers[chg.id] || {}).length;
  const p = chg.plan || {}, tasks = chg.linkedTaskIds || [];
  const decs = ds.map((d, i) => `<p class="pl-q"><span>${esc(d.id || `D${i + 1}`)}</span>${esc(d.question)}</p>
    <div class="pl-opts">${(d.options || []).map((o) => `<button class="pl-opt${picked[d.id] === optKey(o) ? ' is-chosen' : ''}" data-dec="${esc(d.id)}" data-opt="${esc(optKey(o))}">${esc(optText(o))}</button>`).join('')}</div>`).join('');
  const confirm = dirty ? `<button class="pl-btn pl-btn--ink" data-act="decide" ${local.busy ? 'disabled' : ''}>${local.busy === 'decide' ? '收敛中…' : '确认拍板并收敛'}</button>` : '';
  const plan = (p.summary || (p.checklist || []).length) ? `<div class="pl-sumk">执行摘要</div>
    ${p.summary ? `<p class="pl-line" style="font-size:13.5px;margin-bottom:10px">${esc(p.summary)}</p>` : ''}
    ${(p.checklist || []).length ? `<ul class="pl-check">${p.checklist.slice(0, 3).map((c) => `<li>${esc(c)}</li>`).join('')}</ul>` : ''}` : '';
  const cta = tasks.length
    ? `<button class="pl-btn pl-btn--go" data-act="to-build">→ 去 03 落地推进 (${tasks.length})</button><button class="pl-btn pl-btn--quiet" data-act="approve" ${local.busy ? 'disabled' : ''}>追加拆仓</button>`
    : `<button class="pl-btn pl-btn--go" data-act="approve" ${local.busy ? 'disabled' : ''}>${local.busy === 'approve' ? '拉 Worktree 中…' : '⚡ 拍板开干 → 去 03 落地'}</button>`;
  const distilled = (chg.lockedRuleIds || []).length
    ? `<button class="pl-link" data-act="rules">✦ 自动提炼铁律 (${chg.lockedRuleIds.length})</button>` : '';
  return `<section class="pl-band" style="border-top:0"><div class="pl-band__k">拍板与开干</div><div class="pl-hero">
    ${decs}${confirm ? `<div style="margin-bottom:18px">${confirm}</div>` : ''}${plan}
    <div class="pl-bar"><form class="pl-ask" data-ask><input class="pl-input" data-f="ask" placeholder="补充一句话要求…" autocomplete="off">
      <button class="pl-btn" ${local.busy ? 'disabled' : ''}>${local.busy === 'ask' ? '…' : '发送'}</button></form>
      <span class="pl-grow"></span>${distilled}
      ${cta}</div></div></section>`;
}
export function renderPlan(state) {
  const changes = state.project?.changes || [];
  const chg = changes.find((c) => c.id === state.activeChangeId) || changes[0];
  if (chg) state.activeChangeId = chg.id;
  const s = chg ? label(chg.status) : '';
  const stage = chg ? `<div class="pl-canvas">${composerHTML()}
    <header class="pl-head"><div class="pl-head__main">
      <div class="pl-head__id">${esc(chg.id)}<span class="pl-badge pl-badge--${TONE[s] || 'talk'}">${esc(s)}</span></div>
      <h1 class="pl-title" contenteditable="plaintext-only" spellcheck="false" data-title>${esc(chg.title || '未命名变更')}</h1></div>
      ${linksHTML(chg)}</header>
    ${materialHTML(chg, state)}${impactHTML(chg)}${heroHTML(chg)}</div>`
    : local.composer ? `<div class="pl-canvas">${composerHTML()}</div>` : `<div class="pl-empty"><div>没有 PRD，没有评审会。<br>一张截图 + 一句话 → <b>+ 新建变更单</b></div></div>`;
  const lb = local.lightbox ? `<div class="pl-lb" data-lb><img src="${esc(local.lightbox)}" alt=""></div>` : '';
  return `${CSS}<div class="pl-root">${railHTML(changes, chg)}<main class="pl-stage">${stage}</main>${lb}</div>`;
}
export function bindPlan(root, ctx) {
  const pl = root.querySelector('.pl-root');
  if (!pl) return;
  const { state, api, showToast } = ctx;
  const changes = () => state.project?.changes || [];
  const active = () => changes().find((c) => c.id === state.activeChangeId);
  const rerender = () => {
    const top = root.querySelector('.pl-stage')?.scrollTop || 0;
    ctx.render();
    const st = root.querySelector('.pl-stage'); if (st) st.scrollTop = top;
  };
  const apply = (r) => {
    if (r?.project) Object.assign(state.project, r.project);
    else if (r?.change) { const list = changes(); const i = list.findIndex((c) => c.id === r.change.id); i >= 0 ? (list[i] = r.change) : list.unshift(r.change); }
    if (r?.change?.id) state.activeChangeId = r.change.id;
  };
  const post = async (kind, path, body, busyLabel) => {
    if (local.busy) return null;
    local.busy = kind; rerender();
    try { const r = await api(`/api/projects/${pidOf(state)}${path}`, { method: 'POST', body, busy: busyLabel }); apply(r); return r; }
    catch { return null; } finally { local.busy = ''; rerender(); }
  };
  const readFile = (file) => {
    if (!file) return;
    if (!file.type.startsWith('image/')) { local.file = { name: file.name }; local.image = null; return rerender(); }
    const fr = new FileReader();
    fr.onload = () => { local.image = { dataUrl: fr.result, name: file.name || `paste-${Date.now()}.png` }; local.file = null; rerender(); };
    fr.readAsDataURL(file);
  };
  const submit = async () => {
    const rawText = local.draft.trim();
    if (!rawText && !local.image && !local.file) return showToast('一句话、一张截图或一个文件，至少给一样', 'warn');
    const r = await post('create', '/changes', { rawText, channel: local.channel, author: state.user?.name || 'me',
      imageBase64: local.image?.dataUrl, imageName: local.image?.name, fileName: local.file?.name }, 'AI 解析变更');
    if (!r) return;
    Object.assign(local, { composer: false, draft: '', image: null, file: null });
    rerender(); showToast(`${r.change?.id || '变更单'} 已生成 · AI 已完成影响面初判`);
  };

  pl.addEventListener('click', async (e) => {
    const t = e.target.closest('[data-pick],[data-act],[data-chan],[data-dec],[data-zoom],[data-task],[data-lb]');
    if (!t) return;
    const chg = active();
    if (t.dataset.lb != null) { local.lightbox = null; return rerender(); }
    if (t.dataset.pick) { state.activeChangeId = t.dataset.pick; local.more = false; return rerender(); }
    if (t.dataset.zoom) { local.lightbox = t.dataset.zoom; return rerender(); }
    if (t.dataset.task) return ctx.jumpToDevTask(t.dataset.task);
    if (t.dataset.chan) { local.channel = t.dataset.chan; return rerender(); }
    if (t.dataset.dec && chg) { (local.answers[chg.id] ||= {})[t.dataset.dec] = t.dataset.opt; return rerender(); }
    const act = t.dataset.act;
    if (act === 'compose') { local.composer = !local.composer; rerender(); return root.querySelector('[data-f="draft"]')?.focus(); }
    if (act === 'submit') return submit();
    if (act === 'verify') return ctx.jumpToVerify();
    if (act === 'to-build') return (chg?.linkedTaskIds?.[0] ? ctx.jumpToDevTask(chg.linkedTaskIds[0]) : ctx.switchFace('03'));
    if (!chg) return;
    if (act === 'decide') {
      const r = await post('decide', `/changes/${encodeURIComponent(chg.id)}/decide`, { answers: chosenOf(chg) }, 'AI 收敛方案');
      if (r) { delete local.answers[chg.id]; rerender(); showToast('已拍板 · 方案已收敛'); }
    } else if (act === 'approve') {
      const r = await post('approve', `/changes/${encodeURIComponent(chg.id)}/approve`, { createWorktree: true }, '拆仓拉 Worktree');
      if (r) showToast(`已拆出 ${(r.tasks || []).length} 个任务${r.distilledRule ? ` · 自动提炼「${r.distilledRule.label}」` : ''}`);
    } else if (act === 'rules') {
      ctx.jumpToMapRules?.();
    }
  });
  pl.addEventListener('toggle', (e) => { if (e.target.matches('[data-more]')) local.more = e.target.open; }, true);
  pl.addEventListener('submit', async (e) => {
    if (!e.target.matches('[data-ask]')) return;
    e.preventDefault();
    const chg = active(); const input = e.target.querySelector('[data-f="ask"]');
    const message = input.value.trim();
    if (!chg || !message) return;
    const r = await post('ask', `/changes/${encodeURIComponent(chg.id)}/decide`, { answers: chosenOf(chg), message }, 'AI 研讨');
    if (!r) { const again = root.querySelector('[data-f="ask"]'); if (again) again.value = message; }
  });
  pl.addEventListener('input', (e) => { if (e.target.dataset.f === 'draft') local.draft = e.target.value; });
  pl.addEventListener('change', (e) => { if (e.target.dataset.f === 'file') readFile(e.target.files?.[0]); });
  pl.addEventListener('keydown', (e) => {
    if (e.target.dataset.f === 'draft' && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); }
    if (e.target.matches('[data-title]') && e.key === 'Enter') { e.preventDefault(); e.target.blur(); }
    if (e.key === 'Escape' && local.lightbox) { local.lightbox = null; rerender(); }
  });
  pl.addEventListener('focusout', (e) => {
    if (!e.target.matches('[data-title]')) return;
    const chg = active(); const v = e.target.textContent.trim();
    if (chg && v && v !== chg.title) { chg.title = v; showToast('标题已更新（本地）'); }
  });
  pl.addEventListener('paste', (e) => {
    const img = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'));
    if (!img) return;
    e.preventDefault(); local.composer = true; readFile(img.getAsFile());
  });
  pl.addEventListener('dragover', (e) => { const d = e.target.closest('[data-drop]'); if (d) { e.preventDefault(); d.classList.add('is-over'); } });
  pl.addEventListener('dragleave', (e) => e.target.closest('[data-drop]')?.classList.remove('is-over'));
  pl.addEventListener('drop', (e) => { const d = e.target.closest('[data-drop]'); if (!d) return; e.preventDefault(); readFile(e.dataTransfer.files?.[0]); });
}
