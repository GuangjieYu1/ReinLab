// 03 落地 · Build — 6-stage multi-repo execution board + lineage arcs + "ask matt" zero-decision drawer (← 上一步 / 下一步 →).
const LANES = [
  { key: 'to_spec', name: 'ToSpec', hint: '规格确认' },
  { key: 'to_tdd', name: 'ToTDD', hint: '单测先行' },
  { key: 'in_dev', name: '开发中', hint: 'Worktree 编码' },
  { key: 'to_review', name: 'ToReview', hint: '代码审阅' },
  { key: 'to_test', name: 'ToTest', hint: '集成单测' },
  { key: 'done', name: '已合入', hint: '已落地' },
];
const DEFAULT_TAB = { to_spec: 'meta', to_tdd: 'tests', in_dev: 'diff', to_review: 'diff', to_test: 'tests', done: 'diff' };
const LEGEND = [['green', '运行中 / 通过'], ['amber', '待审阅'], ['red', '阻塞 / 越界'], ['gray', '已合入']];
const ENGINE = 'dsh';
const local = { tab: 'diff', busy: false, diff: {}, loading: {}, composer: null, note: '' };

const e = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const cards = (st) => st.project?.kanban?.cards || [];
const section = (st, id) => (st.project?.prd?.sections || []).find((s) => s.id === id);
const repoName = (st, id) => {
  const r = (st.project?.repos || []).find((x) => x.id === id);
  const raw = String(r?.name || r?.path || id || '').split('/').filter(Boolean).pop() || '';
  return raw.replace(/^borui[a-z]*-/i, '');
};
const chgLabel = (c) => c.changeId || c.parentReqId || 'CHG-001';
const chgTarget = (c) => c.changeId || 'CHG-001';
// Backend merge parks cards at to_test + gray (PATCH cannot set 'done'), so treat that as merged.
const laneOf = (c) => {
  if (c.column === 'done' || c.merged || (c.column === 'to_test' && c.signal === 'gray')) return 'done';
  if (c.column === 'in_progress') return 'in_dev';
  return LANES.some((l) => l.key === c.column) ? c.column : 'to_spec';
};
const violations = (c) => local.diff[c.id]?.violations || [];
const sigOf = (c) => {
  const lane = laneOf(c);
  if (lane === 'done') return 'gray';
  if (c.signal === 'red' || violations(c).some((v) => v.severity === 'critical')) return 'red';
  if (['green', 'amber'].includes(c.signal)) return c.signal;
  return lane === 'to_review' || lane === 'to_test' ? 'amber' : 'green';
};
const prevStep = (c) => ({
  to_spec: { label: '← 退回 02 拍板', jump: 'change' },
  to_tdd: { label: '← 退回 ToSpec', patch: { column: 'to_spec', signal: 'amber' } },
  in_dev: { label: '← 退回 ToTDD', patch: { column: 'to_tdd', signal: 'amber' } },
  to_review: { label: '← 打回开发中', patch: { column: 'in_dev', signal: 'red' }, danger: true },
  to_test: { label: '← 退回 ToReview', patch: { column: 'to_review', signal: 'amber' } },
  done: { label: '← 退回 ToTest', patch: { column: 'to_test', signal: 'amber' } },
}[laneOf(c)]);
const NEXT_LABEL = {
  to_spec: '下一步：生成规格并进入 ToTDD →',
  to_tdd: '下一步：编写单测并进入开发中 →',
  in_dev: '下一步：送审代码 (ToReview) →',
  to_review: '下一步：审阅通过 → 进入 ToTest →',
  to_test: '下一步：测试通过 · 合入主干 →',
  done: '下一步：前往 04 真机验收 →',
};
const testState = (x) => {
  const s = String(x.status || '').toLowerCase();
  if (x.blocked || ['blocked', 'skipped', 'skip', 'todo', 'pending'].includes(s)) return 'blocked';
  return x.passed || s === 'pass' || s === 'passed' ? 'pass' : 'fail';
};
function metric(c) {
  if (c.childCardIds?.length) return ['', `1 拆 ${c.childCardIds.length}`];
  const t = c.unitTests || [];
  if (t.length) { const p = t.filter((x) => testState(x) === 'pass').length; return [p === t.length ? 'ok' : 'bad', `${p === t.length ? '✓' : '✗'} ${p}/${t.length}`]; }
  if (c.comments?.length) return ['', `💬 ${c.comments.length}`];
  return ['', ''];
}

/* ── diff normalisation: accepts {diff:{files,raw}}, bare {files,raw}, and files with hunks or patch ── */
function parseHunks(text) {
  const hunks = []; let h = null, o = 0, n = 0;
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (m) { o = +m[1]; n = +m[2]; h = { header: line, lines: [] }; hunks.push(h); continue; }
    if (!h || line === '' || line.startsWith('\\')) continue;
    const ch = line[0];
    if (ch === '+') h.lines.push({ type: 'add', oldLine: null, newLine: n++, text: line.slice(1) });
    else if (ch === '-') h.lines.push({ type: 'del', oldLine: o++, newLine: null, text: line.slice(1) });
    else h.lines.push({ type: 'ctx', oldLine: o++, newLine: n++, text: line.slice(1) });
  }
  return hunks;
}
function filesFromRaw(raw) {
  const out = [];
  for (const chunk of String(raw || '').split(/^diff --git /m).slice(1)) {
    const m = chunk.match(/ b\/(\S+)/);
    const hunks = parseHunks(chunk);
    const ls = hunks.flatMap((h) => h.lines);
    out.push({ path: m?.[1] || '(unknown)', hunks, additions: ls.filter((l) => l.type === 'add').length, deletions: ls.filter((l) => l.type === 'del').length });
  }
  return out;
}
function normDiff(r) {
  const d = r?.diff && typeof r.diff === 'object' ? r.diff : (r || {});
  let files = Array.isArray(d.files) ? d.files : [];
  files = files.map((f) => {
    const hunks = f.hunks?.length ? f.hunks : parseHunks(f.patch);
    const ls = hunks.flatMap((h) => h.lines || []);
    return {
      path: f.path || f.file || '(unknown)',
      hunks,
      additions: f.additions ?? f.added ?? ls.filter((l) => l.type === 'add').length,
      deletions: f.deletions ?? f.deleted ?? ls.filter((l) => l.type === 'del').length,
    };
  });
  if (!files.length && d.raw) files = filesFromRaw(d.raw);
  return { files, raw: d.raw || '', violations: d.violations || [], scope: r?.scope || d.scope || null, worktreePath: r?.worktreePath || '' };
}

const STYLE = `<style>
.dv{display:flex;flex-direction:column;gap:16px;height:100%;min-height:0;overflow:hidden;padding:20px 24px 16px;box-sizing:border-box}
.dv-head{display:flex;align-items:flex-end;justify-content:space-between;gap:16px;flex:none}
.dv-head h2{margin:0;font:600 17px/1.2 var(--ox-f-display);letter-spacing:-.01em;color:var(--ox-fg)}
.dv-head p{margin:4px 0 0;font-size:12px;color:var(--ox-fg-3)}
.dv-legend{display:flex;gap:16px;font-size:11.5px;color:var(--ox-fg-3)}
.dv-dot{display:inline-block;width:8px;height:8px;border-radius:50%;flex:none;vertical-align:middle}
.dv-legend .dv-dot{margin-right:6px}
.dv-dot.green{background:#22a061;box-shadow:0 0 0 3px rgba(34,160,97,.14)}
.dv-dot.amber{background:#e8930c;box-shadow:0 0 0 3px rgba(232,147,12,.16)}
.dv-dot.red{background:#d6402b;box-shadow:0 0 0 3px rgba(214,64,43,.15)}
.dv-dot.gray{background:#a19d95}
.dv-scroll{flex:1;min-height:0;overflow-x:auto;overflow-y:hidden}
.dv-board{position:relative;display:grid;grid-template-columns:repeat(6,minmax(195px,1fr));gap:12px;height:100%;min-height:0}
@media (max-width:1260px){.dv-board{min-width:1242px}}
.dv-lane{display:flex;flex-direction:column;min-height:0;background:var(--ox-sunken);border:1px solid var(--ox-rule-2);border-radius:10px}
.dv-lane>header{display:flex;align-items:center;gap:7px;padding:11px 12px;border-bottom:1px solid var(--ox-rule-2);flex:none}
.dv-lane>header b{font:600 13px/1 var(--ox-f-ui);color:var(--ox-fg)}
.dv-lane>header small{font:500 10.5px/1 var(--ox-f-ui);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;color:var(--ox-fg-4);letter-spacing:.02em}
.dv-lane>header em{margin-left:auto;flex:none;font:600 11px/1 var(--ox-f-mono);font-style:normal;color:var(--ox-fg-3);background:var(--ox-surface);border:1px solid var(--ox-rule-2);border-radius:999px;padding:4px 9px}
.dv-list{flex:1;min-height:0;overflow:auto;padding:10px 10px 40px;display:flex;flex-direction:column;gap:9px}
.dv-empty{font-size:12px;color:var(--ox-fg-4);text-align:center;padding:28px 0}
.dv-card{position:relative;z-index:1;cursor:pointer;background:var(--ox-surface);border:1px solid var(--ox-rule-2);border-radius:10px;padding:11px 12px;box-shadow:var(--ox-sh-1);transition:opacity .18s,filter .18s,box-shadow .18s,border-color .18s,transform .18s}
.dv-card:hover{border-color:var(--ox-rule);transform:translateY(-1px);box-shadow:var(--ox-sh-hover)}
.dv-card.is-open{border-color:rgba(234,88,12,.5)}
.dv-card .r1{display:flex;align-items:center;gap:7px;min-width:0;font-size:11px;color:var(--ox-fg-3)}
.dv-card .r1 b{font:600 11.5px/1 var(--ox-f-mono);color:var(--ox-fg)}
.dv-card .r2{margin:7px 0 9px;font:500 13px/1.45 var(--ox-f-ui);color:var(--ox-fg);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.dv-card .r3{display:flex;align-items:center;gap:5px;flex-wrap:wrap;font-size:11px;color:var(--ox-fg-3)}
.dv-card .r3 .m{margin-left:auto;font:600 11px/1 var(--ox-f-mono)}
.dv-card .r3 .m.ok{color:var(--ox-ok)}.dv-card .r3 .m.bad{color:var(--ox-bad)}
.dv-pill{display:inline-flex;align-items:center;gap:5px;height:20px;padding:0 8px;border-radius:999px;font:600 10.5px/1 var(--ox-f-mono);white-space:nowrap;border:1px solid var(--ox-rule-2);background:var(--ox-sunken);color:var(--ox-fg-2)}
.dv-pill.repo{background:transparent;color:var(--ox-fg-2)}
.dv-pill.stage{background:var(--ox-ink,#141413);color:#f3f1ec;border-color:transparent}
.dv-pill.ok{background:var(--ox-ok-wash);color:var(--ox-ok);border-color:transparent}
.dv-pill.warn{background:#fdf1dc;color:#9a5b00;border-color:transparent}
.dv-pill.bad{background:var(--ox-bad-wash);color:var(--ox-bad);border-color:transparent}
.dv-pill.mono{font-weight:500;max-width:240px;overflow:hidden;text-overflow:ellipsis}
.dv-chg{display:inline-flex;align-items:center;gap:4px;height:20px;padding:0 8px;border-radius:999px;font:600 10.5px/1 var(--ox-f-mono);color:var(--ox-accent-text);background:var(--ox-accent-wash);border:1px solid rgba(234,88,12,.22);cursor:pointer;transition:background .15s,border-color .15s}
.dv-chg:hover{border-color:rgba(234,88,12,.55);background:#fbe0cc}
.dv.hovering .dv-card{opacity:.22;filter:grayscale(.7)}
.dv.hovering .dv-card.fam{opacity:1;filter:none}
.dv.hovering .dv-card.focus{border-color:rgba(234,88,12,.6);box-shadow:var(--ox-sh-hover),0 0 0 3px rgba(234,88,12,.12)}
.dv-arcs{position:absolute;inset:0;pointer-events:none;z-index:3;overflow:visible}
.dv-arcs path.glow{fill:none;stroke:rgba(249,115,22,.28);stroke-width:7;stroke-linecap:round;filter:blur(3px)}
.dv-arcs path.line{fill:none;stroke:var(--ox-orange-hi,#f97316);stroke-width:1.8;stroke-linecap:round;stroke-dasharray:var(--len,600);stroke-dashoffset:var(--len,600);animation:dvDraw .45s ease-out forwards}
.dv-arcs circle{fill:var(--ox-surface);stroke:var(--ox-orange-hi,#f97316);stroke-width:1.8}
@keyframes dvDraw{to{stroke-dashoffset:0}}
.dv-mask{position:fixed;inset:0;background:rgba(20,18,16,.28);backdrop-filter:blur(2px);z-index:40;animation:dvFade .18s ease-out}
.dv-drawer{--ox-surface:#fcfbf8;--ox-sunken:#f3f0e9;--ox-fg:#141413;--ox-fg-2:#363532;--ox-fg-3:#5e5b55;--ox-fg-4:#8b877f;--ox-rule:rgba(20,19,17,.12);--ox-rule-2:rgba(20,19,17,.08);--ox-ok:#177a4f;--ox-ok-wash:#e0f1e8;--ox-bad:#a8301f;--ox-bad-wash:#f9e5e0;--ox-accent-text:#b0430a;--ox-accent-wash:#fdeee3;--ox-ink:#141413;
  position:fixed;top:12px;right:12px;bottom:12px;width:min(820px,calc(100vw - 24px));z-index:41;background:#f7f5f0;color:#141413;border:1px solid rgba(20,19,17,.1);border-radius:12px;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 28px 72px -20px rgba(15,14,12,.35),0 2px 6px rgba(15,14,12,.06);animation:dvIn .22s cubic-bezier(.2,.8,.2,1)}
@keyframes dvIn{from{transform:translateX(28px);opacity:0}}@keyframes dvFade{from{opacity:0}}
.dv-dh{padding:16px 20px 14px;background:#fcfbf8;border-bottom:1px solid var(--ox-rule-2);display:flex;flex-direction:column;gap:10px;flex:none}
.dv-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.dv-dh>.dv-row:first-child{flex-wrap:nowrap;min-width:0}
.dv-dh>.dv-row:first-child>*{flex:none}
.dv-dh>.dv-row:first-child>.sp{flex:1 1 0;min-width:0}
.dv-dh .dv-pill.mono{max-width:200px;flex:0 1 auto!important;min-width:0}
.dv-dh .id{font:600 13px/1 var(--ox-f-mono);color:var(--ox-fg)}
.dv-dh h3{margin:0;font:600 16px/1.35 var(--ox-f-ui);color:var(--ox-fg);letter-spacing:-.005em}
.dv-dh .sp{flex:1}
.dv-x{flex:none;width:30px;height:30px;padding:0;display:inline-flex;align-items:center;justify-content:center;border-radius:8px;border:1px solid var(--ox-rule);background:#fff;color:var(--ox-fg-2);font-size:16px;line-height:1;cursor:pointer}
.dv-x:hover{background:var(--ox-sunken);color:var(--ox-fg)}
.dv-drawer .ox-btn{height:32px;font-size:12.5px;padding:0 13px;border-radius:8px}
.dv-drawer .ox-btn--line{--b-bg:#fff;--b-fg:#141413;--b-bd:rgba(20,19,17,.14)}
.dv-drawer .ox-btn--danger{--b-fg:#a8301f;--b-bd:rgba(168,48,31,.35)}
.dv-tabs{display:flex;gap:4px;padding:8px 20px 0;background:#fcfbf8;border-bottom:1px solid var(--ox-rule-2);flex:none}
.dv-tabs a{cursor:pointer;font:500 12.5px/1 var(--ox-f-ui);color:var(--ox-fg-3);padding:9px 12px 11px;border-bottom:2px solid transparent;display:flex;gap:6px;align-items:center}
.dv-tabs a:hover{color:var(--ox-fg)}
.dv-tabs a.on{color:var(--ox-fg);font-weight:600;border-bottom-color:var(--ox-orange,#ea580c)}
.dv-tabs a i{font:600 10.5px/1 var(--ox-f-mono);font-style:normal;color:var(--ox-fg-4)}
.dv-body{flex:1;min-height:0;overflow:auto;padding:16px 20px 20px;font-size:12.5px;color:var(--ox-fg)}
.dv-scope{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 12px;margin-bottom:14px;border-radius:10px;background:#fff;border:1px solid var(--ox-rule-2);font-size:12px;color:var(--ox-fg-3)}
.dv-scope code{font:500 11px/1 var(--ox-f-mono);color:var(--ox-fg-2);background:var(--ox-sunken);padding:3px 6px;border-radius:5px}
.dv-viol{margin:0 0 14px;padding:10px 12px;border-radius:10px;background:var(--ox-bad-wash);color:var(--ox-bad);font-size:12px;line-height:1.6}
.dv-file{margin-bottom:14px;border:1px solid var(--ox-rule-2);border-radius:10px;overflow:hidden;background:#fff;box-shadow:0 1px 2px rgba(15,14,12,.04)}
.dv-file>h4{margin:0;padding:9px 12px;font:600 12px/1.2 var(--ox-f-mono);background:#f6f4ef;border-bottom:1px solid var(--ox-rule-2);display:flex;gap:10px;align-items:center;color:var(--ox-fg)}
.dv-file>h4 span:first-child{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dv-file>h4 .a{color:#177a4f}.dv-file>h4 .d{color:#b42d1e}
.dv-ln{display:grid;grid-template-columns:40px 40px 14px 1fr auto;font:400 11.5px/1.65 var(--ox-f-mono);color:#2b2a27}
.dv-ln>span{white-space:pre-wrap;word-break:break-all}
.dv-ln>span:nth-child(-n+2){color:#a4a097;text-align:right;padding-right:8px;user-select:none;background:#faf9f6}
.dv-ln>span:nth-child(3){color:#a4a097;text-align:center;user-select:none}
.dv-ln.add{background:#e9f6ee}.dv-ln.add>span:nth-child(-n+3){background:#d7efe0;color:#177a4f}
.dv-ln.del{background:#fcebe7}.dv-ln.del>span:nth-child(-n+3){background:#f7d8d1;color:#b42d1e}
.dv-ln button{visibility:hidden;margin:1px 6px;font:600 10.5px/1 var(--ox-f-ui);background:#ea580c;border:0;color:#fff;border-radius:5px;padding:3px 7px;cursor:pointer}
.dv-ln:hover button{visibility:visible}
.dv-hunk{color:#5e5b55;background:#f1eee7;padding:4px 12px;font:500 11px/1.4 var(--ox-f-mono)}
.dv-cmt{margin:0;padding:8px 12px 8px 94px;background:#fff6ed;border-top:1px solid #f3d9bf;border-bottom:1px solid #f3d9bf;font-size:12px;color:#363532}
.dv-cmt textarea,.dv-compose textarea{width:100%;box-sizing:border-box;min-height:56px;margin-bottom:8px;border:1px solid var(--ox-rule);border-radius:8px;padding:8px 10px;font:400 12.5px/1.5 var(--ox-f-ui);background:#fff;color:#141413;resize:vertical}
.dv-cmt textarea:focus,.dv-compose textarea:focus{outline:0;border-color:rgba(234,88,12,.6);box-shadow:0 0 0 3px rgba(234,88,12,.1)}
.dv-note{color:var(--ox-fg-3);font-size:12.5px;padding:24px 0;text-align:center}
.dv-raw{margin:0;padding:12px;background:#fff;border:1px solid var(--ox-rule-2);border-radius:10px;font:400 11.5px/1.6 var(--ox-f-mono);white-space:pre-wrap;color:#2b2a27}
.dv-test{display:grid;grid-template-columns:auto 1fr auto;gap:4px 12px;align-items:center;padding:12px 14px;background:#fff;border:1px solid var(--ox-rule-2);border-radius:10px;margin-bottom:8px}
.dv-test .n{font:500 12.5px/1.4 var(--ox-f-ui);color:var(--ox-fg)}
.dv-test .ms{font:500 11px/1 var(--ox-f-mono);color:var(--ox-fg-4)}
.dv-test .dt{grid-column:2/4;font:400 11.5px/1.5 var(--ox-f-mono);color:var(--ox-fg-3);white-space:pre-wrap;word-break:break-word}
.dv-sum{display:flex;gap:8px;margin-bottom:12px}
.dv-sec{margin-bottom:18px}
.dv-sec h5{margin:0 0 8px;font:600 11px/1 var(--ox-f-ui);letter-spacing:.06em;text-transform:uppercase;color:var(--ox-fg-4)}
.dv-clist .it{padding:10px 12px;background:#fff;border:1px solid var(--ox-rule-2);border-radius:10px;margin-bottom:6px}
.dv-clist .it small{display:block;font:500 10.5px/1.4 var(--ox-f-mono);color:var(--ox-fg-4);margin-bottom:3px}
.dv-compose{padding:12px;background:#fff;border:1px solid var(--ox-rule-2);border-radius:10px}
.dv-log{padding:8px 0;color:var(--ox-fg-2);border-bottom:1px solid var(--ox-rule-2);white-space:pre-wrap;line-height:1.55}
.dv-log b{display:block;font:500 10.5px/1.4 var(--ox-f-mono);color:var(--ox-fg-4)}
.dv-spec{margin:0;padding:12px;background:#fff;border:1px solid var(--ox-rule-2);border-radius:10px;white-space:pre-wrap;font:400 12.5px/1.6 var(--ox-f-ui);color:var(--ox-fg-2)}
.dv-steps{display:flex;align-items:center;gap:0;padding:12px 20px 0;background:#fcfbf8;flex:none}
.dv-steps span{display:flex;align-items:center;gap:6px;font:500 11.5px/1 var(--ox-f-ui);color:var(--ox-fg-4);white-space:nowrap}
.dv-steps span i{width:18px;height:18px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;font:600 10px/1 var(--ox-f-mono);font-style:normal;background:var(--ox-sunken);border:1px solid var(--ox-rule-2);color:var(--ox-fg-4)}
.dv-steps span.past{color:var(--ox-fg-3)}
.dv-steps span.past i{background:var(--ox-ok-wash);color:var(--ox-ok);border-color:transparent}
.dv-steps span.cur{color:var(--ox-fg);font-weight:600}
.dv-steps span.cur i{background:var(--ox-orange,#ea580c);color:#fff;border-color:transparent;box-shadow:0 0 0 3px rgba(234,88,12,.15)}
.dv-steps b{flex:1;min-width:10px;height:1px;margin:0 8px;background:var(--ox-rule)}
.dv-steps b.past{background:rgba(23,122,79,.4)}
.dv-foot{flex:none;display:flex;align-items:center;gap:10px;padding:12px 20px;background:#fcfbf8;border-top:1px solid var(--ox-rule-2)}
.dv-foot .sp{flex:1}
.dv-foot .busy{font-size:12px;color:#5e5b55}
.dv-foot .why{font-size:11.5px;color:var(--ox-bad);max-width:260px;text-align:right}
.dv-drawer .dv-foot .ox-btn{height:36px;font-size:13px;padding:0 16px}
.dv-drawer .dv-foot .ox-btn--signal{font-weight:600}
</style>`;
const chgBadge = (c) => `<span class="dv-chg" data-act="chg" data-chg="${e(chgTarget(c))}" title="回到 02 拍板单">⌁ ${e(chgLabel(c))}</span>`;

function ticket(st, c, open) {
  const [mc, mt] = metric(c);
  return `<div class="dv-card${open ? ' is-open' : ''}" data-card="${e(c.id)}">
    <div class="r1"><span class="dv-dot ${sigOf(c)}"></span><b>${e(c.id)}</b><span style="flex:1"></span>${chgBadge(c)}</div>
    <div class="r2" title="${e(c.title)}">${e(c.title)}</div>
    <div class="r3"><span class="dv-pill repo">${e(repoName(st, c.repoId) || '—')}</span>${c.worktreePath ? '<span class="dv-pill ok">⎇ WT</span>' : ''}<span class="m ${mc}">${e(mt)}</span></div></div>`;
}

function scopeBar(c, d) {
  const sc = d?.scope || c.scope || {}, allow = sc.allowPaths || [], v = d?.violations || [];
  const crit = v.some((x) => x.severity === 'critical');
  const pill = !d ? '<span class="dv-pill">Scope 待检</span>'
    : crit ? `<span class="dv-pill bad">✗ Scope 越界 ${v.length}</span>`
      : v.length ? `<span class="dv-pill warn">! 超出 allowPaths ${v.length}</span>`
        : '<span class="dv-pill ok">✓ Scope 合规</span>';
  return `<div class="dv-scope">${pill}<span>scope.json allowPaths</span>${allow.length ? allow.map((p) => `<code>${e(p)}</code>`).join('') : '<code>未声明</code>'}</div>
    ${v.length ? `<div class="dv-viol">${v.map((x) => `${x.severity === 'critical' ? '✗' : '!'} <b>${e(x.path)}</b> · ${e(x.reason)}`).join('<br>')}</div>` : ''}`;
}

function diffTab(c) {
  const d = local.diff[c.id];
  if (!c.worktreePath) return `${scopeBar(c, null)}<p class="dv-note">尚未拉起 Worktree。进入开发中后点「下一步」会自动拉起 Worktree 并生成真实 Git Diff。</p>`;
  if (!d) return `${scopeBar(c, null)}<p class="dv-note">正在读取 Worktree Diff…</p>`;
  const cm = c.comments || [];
  if (!d.files.length) return scopeBar(c, d) + (d.raw ? `<pre class="dv-raw">${e(d.raw)}</pre>` : '<p class="dv-note">Worktree 暂无改动。</p>');
  return scopeBar(c, d) + d.files.map((f) => `<div class="dv-file"><h4><span title="${e(f.path)}">${e(f.path)}</span><span class="a">+${f.additions}</span><span class="d">−${f.deletions}</span></h4>
    ${(f.hunks || []).map((h) => `<div class="dv-hunk">${e(h.header)}</div>${(h.lines || []).map((l) => {
      const ln = l.newLine ?? l.oldLine;
      const notes = cm.filter((x) => x.file === f.path && x.line === ln).map((x) => `<div class="dv-cmt">💬 ${e(x.text)}</div>`).join('');
      const open = local.composer && local.composer.file === f.path && local.composer.line === ln;
      const sign = l.type === 'add' ? '+' : l.type === 'del' ? '−' : '';
      return `<div class="dv-ln ${e(l.type)}"><span>${l.oldLine ?? ''}</span><span>${l.newLine ?? ''}</span><span>${sign}</span><span>${e(l.text)}</span><button data-act="compose" data-file="${e(f.path)}" data-line="${ln ?? 0}">+ 批注</button></div>${notes}${open ? `<div class="dv-cmt"><textarea data-f="cmt" placeholder="针对 ${e(f.path)}:${ln} 写下批注…"></textarea><div class="dv-row"><button class="ox-btn" data-act="cmt-save">保存批注</button><button class="ox-btn ox-btn--line" data-act="cmt-cancel">取消</button></div></div>` : ''}`;
    }).join('')}`).join('')}</div>`).join('');
}

function testTab(c) {
  const t = c.unitTests || [];
  if (!t.length) return '<p class="dv-note">尚无构建与单测结果。执行 TDD / 实现后会回填真实 <code>node --test</code> 结果。</p>';
  const n = { pass: 0, blocked: 0, fail: 0 }; t.forEach((x) => n[testState(x)]++);
  const P = { pass: ['ok', 'PASS'], blocked: ['warn', 'BLOCKED'], fail: ['bad', 'FAIL'] };
  return `<div class="dv-sum"><span class="dv-pill ok">PASS ${n.pass}</span>${n.blocked ? `<span class="dv-pill warn">BLOCKED ${n.blocked}</span>` : ''}${n.fail ? `<span class="dv-pill bad">FAIL ${n.fail}</span>` : ''}</div>`
    + t.map((x) => { const [k, lbl] = P[testState(x)]; return `<div class="dv-test"><span class="dv-pill ${k}">${lbl}</span><span class="n">${e(x.name)}</span><span class="ms">${x.ms ?? '–'} ms</span>${x.detail ? `<div class="dt">${e(x.detail)}</div>` : ''}</div>`; }).join('');
}

function reviewTab(c, st) {
  const cm = c.comments || [], s = section(st, c.parentPrdSectionId);
  return `<div class="dv-sec"><h5>评审批注 · ${cm.length}</h5><div class="dv-clist">${cm.map((x) => `<div class="it"><small>${e(x.file ? `${x.file}:${x.line}` : '整体')} · ${e(x.status || 'open')}</small>${e(x.text)}</div>`).join('') || '<p class="dv-note" style="padding:8px 0;text-align:left">暂无批注。可在 Diff 行上点「+ 批注」，或在下方写整体意见。</p>'}</div>
      <div class="dv-compose"><textarea data-f="note" placeholder="整体评审意见…">${e(local.note)}</textarea><div class="dv-row"><button class="ox-btn" data-act="note-save" ${local.busy ? 'disabled' : ''}>提交批注</button>${cm.length ? `<button class="ox-btn ox-btn--line" data-act="fix" ${local.busy ? 'disabled' : ''}>按批注返工 (${cm.length})</button>` : ''}</div></div></div>
    ${s ? `<div class="dv-sec"><h5>PRD §${e(s.code)} · ${e(s.title)}</h5><pre class="dv-spec">${e(s.body)}</pre></div>` : ''}
    <div class="dv-sec"><h5>Spec</h5><pre class="dv-spec">${e(c.specDoc || '（尚未生成规格）')}</pre></div>
    <div class="dv-sec"><h5>执行日志</h5>${(c.logs || []).slice().reverse().map((l) => `<div class="dv-log"><b>${e(l.at)} · ${e(l.step)} · ${e(l.engine)}</b>${e(String(l.text || '').slice(0, 1200))}</div>`).join('') || '<p class="dv-note">暂无日志。</p>'}</div>`;
}
function stepper(c) {
  const i = LANES.findIndex((l) => l.key === laneOf(c));
  return `<div class="dv-steps">${LANES.map((l, k) => `${k ? `<b class="${k <= i ? 'past' : ''}"></b>` : ''}<span class="${k < i ? 'past' : k === i ? 'cur' : ''}"><i>${k < i ? '✓' : k + 1}</i>${l.name}</span>`).join('')}</div>`;
}
function drawer(st, c) {
  const d = local.diff[c.id], t = c.unitTests || [], lane = laneOf(c), prev = prevStep(c);
  const crit = (d?.violations || []).some((x) => x.severity === 'critical');
  const blockNext = lane === 'to_test' && crit;
  const nFail = t.filter((x) => testState(x) !== 'pass').length;
  const tabs = [['meta', '评审批注 · Spec', (c.comments || []).length || ''], ['tests', '构建与单测', t.length ? `${t.length - nFail}/${t.length}` : ''], ['diff', '真实 Git Diff', d ? d.files.length : '']];
  const body = local.tab === 'tests' ? testTab(c) : local.tab === 'meta' ? reviewTab(c, st) : diffTab(c);
  const dis = local.busy ? 'disabled' : '';
  return `<div class="dv-mask" data-act="close"></div><aside class="dv-drawer" role="dialog" aria-label="${e(c.id)} 审阅">
    <div class="dv-dh">
      <div class="dv-row"><span class="dv-dot ${sigOf(c)}"></span><span class="id">${e(c.id)}</span>
        <span class="dv-pill repo">${e(repoName(st, c.repoId) || '—')}</span>
        ${c.branch ? `<span class="dv-pill mono" title="${e(c.branch)}">⎇ ${e(c.branch)}</span>` : ''}
        ${c.worktreePath ? `<span class="dv-pill ok" title="${e(c.worktreePath)}">● Worktree</span>` : lane === 'done' ? '' : '<span class="dv-pill warn">○ 无 Worktree</span>'}
        <span class="sp"></span>${chgBadge(c)}
        <button class="dv-x" data-act="close" aria-label="关闭">×</button></div>
      <h3>${e(c.title)}</h3></div>
    ${stepper(c)}
    <nav class="dv-tabs">${tabs.map(([k, n, b]) => `<a data-tab="${k}" class="${local.tab === k ? 'on' : ''}">${n}${b !== '' ? `<i>${e(b)}</i>` : ''}</a>`).join('')}</nav>
    <div class="dv-body">${body}</div>
    <footer class="dv-foot">
      <button class="ox-btn ${prev.danger ? 'ox-btn--danger' : 'ox-btn--line'}" data-act="prev" ${dis}>${e(prev.label)}</button>
      <span class="sp"></span>
      ${local.busy ? '<span class="busy">执行中…</span>' : blockNext ? '<span class="why">Scope 越界，禁止合入。请先「← 退回 ToReview」修正。</span>' : ''}
      <button class="ox-btn ox-btn--signal" data-act="next" ${dis || (blockNext ? 'disabled' : '')}>${e(NEXT_LABEL[lane])}</button>
    </footer></aside>`;
}

export function renderDev(state) {
  const all = cards(state);
  const open = all.find((c) => c.id === state.devDrawerCardId);
  const repos = new Set(all.map((c) => c.repoId).filter(Boolean)).size;
  return `${STYLE}<div class="dv"><div class="dv-head"><div><h2>落地 · 多仓执行与审阅</h2><p>${all.length} 个任务 · ${repos} 个仓库 · 悬停卡片查看 1→N 拆分血缘</p></div>
    <div class="dv-legend">${LEGEND.map(([k, n]) => `<span><span class="dv-dot ${k}"></span>${n}</span>`).join('')}</div></div>
    <div class="dv-scroll"><div class="dv-board"><svg class="dv-arcs"></svg>${LANES.map((l) => {
      const cs = all.filter((c) => laneOf(c) === l.key);
      return `<section class="dv-lane" data-lane="${l.key}"><header><b>${l.name}</b><small>${l.hint}</small><em>${cs.length}</em></header>
        <div class="dv-list">${cs.map((c) => ticket(state, c, c.id === state.devDrawerCardId)).join('') || '<div class="dv-empty">暂无任务</div>'}</div></section>`;
    }).join('')}</div></div></div>${open ? drawer(state, open) : ''}`;
}

function family(all, c) {
  const ids = new Set([c.id, c.parentCardId, ...(c.childCardIds || [])].filter(Boolean));
  const parent = all.find((x) => x.id === c.parentCardId);
  (parent?.childCardIds || []).forEach((k) => ids.add(k));
  for (const x of all) if (x.parentCardId === c.id || (x.childCardIds || []).includes(c.id)) ids.add(x.id);
  return ids;
}
export function bindDev(root, ctx) {
  const { state, api, render, showToast } = ctx;
  if (!root || root.__devBound) return; root.__devBound = true;
  const base = (tid) => `/api/projects/${encodeURIComponent(state.project.id)}/tasks/${encodeURIComponent(tid)}`;
  const cur = () => cards(state).find((c) => c.id === state.devDrawerCardId);
  // quiet: return { error } instead of toasting, so callers can fall back or phrase the message themselves.
  const call = async (tid, path, method, body, quiet) => {
    local.busy = true; render();
    try {
      const r = await api(base(tid) + path, { method, body, quiet });
      if (r?.project) Object.assign(state.project, r.project);
      if (r?.diff) local.diff[tid] = normDiff(r);
      return r || {};
    } catch (err) {
      if (quiet) return { error: err?.message || String(err) };
      showToast?.(`请求失败：${err?.message || err}`, 'error'); return null;
    } finally { local.busy = false; render(); }
  };
  const ok = (r) => r && !r.error;
  const patch = (c, body) => call(c.id, '', 'PATCH', body);
  // Run an engine step; if the engine is unavailable, still advance the card by PATCH.
  const runOrAdvance = async (c, step, fallback) => {
    const r = await call(c.id, '/run', 'POST', { step, engine: ENGINE }, true);
    if (ok(r)) return true;
    showToast?.(`引擎执行未完成（${r?.error || '未知错误'}），已直接推进阶段`, 'warn');
    return ok(await patch(c, fallback));
  };
  const goPrev = async (c) => {
    const p = prevStep(c);
    if (p.jump === 'change') { state.devDrawerCardId = null; return ctx.jumpToChange?.(c.changeId || 'CHG-001'); }
    if (ok(await patch(c, p.patch))) { showToast?.(`${c.id} ${p.label.replace('← ', '')}`); reopen(c.id); }
  };
  const goNext = async (c) => {
    const lane = laneOf(c);
    if (lane === 'done') { state.devDrawerCardId = null; return ctx.jumpToVerify?.(); }
    if (lane === 'to_spec') { if (await runOrAdvance(c, 'to_spec', { column: 'to_tdd', signal: 'green' })) { showToast?.(`${c.id} 规格已生成 → ToTDD`); reopen(c.id); } return; }
    if (lane === 'to_tdd') { if (await runOrAdvance(c, 'to_tdd', { column: 'in_dev', signal: 'green' })) { showToast?.(`${c.id} 单测已就绪 → 开发中`); reopen(c.id); } return; }
    if (lane === 'in_dev') {
      if (!cur()?.worktreePath) {
        const w = await call(c.id, '/worktree', 'POST', {}, true);
        if (!ok(w)) showToast?.(`Worktree 未能拉起：${w?.error}`, 'warn');
      }
      const r = await call(c.id, '/run', 'POST', { step: 'to_impl', engine: ENGINE }, true);
      if (!ok(r)) showToast?.(`实现步骤未完成（${r.error}），仍送审当前改动`, 'warn');
      if (laneOf(cur() || c) !== 'to_review' && !ok(await patch(c, { column: 'to_review', signal: 'amber' }))) return;
      showToast?.(`${c.id} 已送审 → ToReview`); reopen(c.id); loadDiff(cur(), true); return;
    }
    if (lane === 'to_review') { if (ok(await patch(c, { column: 'to_test', signal: 'green' }))) { showToast?.(`${c.id} 审阅通过 → ToTest`); reopen(c.id); } return; }
    if (lane === 'to_test') {
      const r = await call(c.id, '/merge', 'POST', {}, true);
      if (ok(r)) { showToast?.(`${c.id} 已合入主干`); return reopen(c.id); }
      if (/already|已合并|merged|up.to.date/i.test(r.error) && ok(await patch(c, { column: 'to_test', signal: 'gray' }))) { showToast?.(`${c.id} 已在主干，标记为已合入`); return reopen(c.id); }
      showToast?.(`合入未完成：${r.error}`, 'error');
    }
  };
  const loadDiff = async (c, force) => {
    if (!c?.worktreePath || local.loading[c.id] || (!force && local.diff[c.id])) return;
    local.loading[c.id] = true;
    try { local.diff[c.id] = normDiff(await api(base(c.id) + '/diff', { quiet: true })); }
    catch (err) { showToast?.(`Diff 加载失败：${err?.message || err}`, 'error'); local.diff[c.id] = normDiff({}); }
    finally { local.loading[c.id] = false; render(); }
  };
  const open = (id) => {
    state.devDrawerCardId = id; state.activeDevCardId = id; local.composer = null;
    local.tab = DEFAULT_TAB[laneOf(cur() || {})] || 'diff'; render(); loadDiff(cur());
  };
  // After a stage move, re-pick the tab that fits the new stage.
  const reopen = (id) => { if (state.devDrawerCardId === id) open(id); };
  if (cur()) loadDiff(cur());

  /* ── 1-to-N lineage arcs ── */
  const clearHover = () => {
    const dv = root.querySelector('.dv'); if (!dv) return;
    dv.classList.remove('hovering');
    dv.querySelectorAll('.dv-card.fam,.dv-card.focus').forEach((n) => n.classList.remove('fam', 'focus'));
    const svg = dv.querySelector('.dv-arcs'); if (svg) svg.innerHTML = '';
  };
  const hover = (el) => {
    const dv = root.querySelector('.dv'), board = dv?.querySelector('.dv-board'), svg = board?.querySelector('.dv-arcs');
    const all = cards(state), c = all.find((x) => x.id === el.dataset.card);
    if (!c || !svg) return;
    clearHover();
    const fam = family(all, c);
    if (fam.size < 2) return;
    dv.classList.add('hovering'); el.classList.add('focus');
    const nodes = {};
    board.querySelectorAll('.dv-card').forEach((n) => { if (fam.has(n.dataset.card)) { n.classList.add('fam'); nodes[n.dataset.card] = n; } });
    const b = board.getBoundingClientRect();
    const box = (n) => { const r = n.getBoundingClientRect(); return { l: r.left - b.left, r: r.right - b.left, y: r.top + r.height / 2 - b.top }; };
    const out = [];
    for (const p of all) {
      if (!nodes[p.id]) continue;
      for (const kid of p.childCardIds || []) {
        if (!nodes[kid]) continue;
        const A = box(nodes[p.id]), B = box(nodes[kid]);
        let d, x1, x2;
        if (Math.abs(A.l - B.l) < 8) { // same lane: bow out to the right edge
          x1 = A.r; x2 = B.r; const bow = x1 + 26 + Math.min(40, Math.abs(B.y - A.y) / 6);
          d = `M${x1},${A.y} C${bow},${A.y} ${bow},${B.y} ${x2},${B.y}`;
        } else {
          const ltr = A.l < B.l; x1 = ltr ? A.r : A.l; x2 = ltr ? B.l : B.r; const mx = (x1 + x2) / 2;
          d = `M${x1},${A.y} C${mx},${A.y} ${mx},${B.y} ${x2},${B.y}`;
        }
        const len = Math.round(Math.hypot(x2 - x1, B.y - A.y) * 1.6 + 80);
        out.push(`<path class="glow" d="${d}"/><path class="line" style="--len:${len}" d="${d}"/><circle cx="${x1}" cy="${A.y}" r="3.2"/><circle cx="${x2}" cy="${B.y}" r="3.2"/>`);
      }
    }
    svg.setAttribute('width', b.width); svg.setAttribute('height', b.height);
    svg.innerHTML = out.join('');
  };
  root.addEventListener('mouseover', (ev) => {
    const t = ev.target.closest?.('.dv .dv-card');
    if (t && !t.classList.contains('focus')) hover(t);
  });
  root.addEventListener('mouseout', (ev) => {
    const t = ev.target.closest?.('.dv .dv-card');
    if (t && !t.contains(ev.relatedTarget)) clearHover();
  });
  root.addEventListener('scroll', (ev) => { if (ev.target.classList?.contains('dv-list') || ev.target.classList?.contains('dv-scroll')) clearHover(); }, true);

  root.addEventListener('input', (ev) => { if (ev.target.dataset?.f === 'note') local.note = ev.target.value; });

  root.addEventListener('click', async (ev) => {
    if (!ev.target.closest?.('.dv, .dv-drawer, .dv-mask')) return;
    const chg = ev.target.closest('[data-act="chg"]');
    if (chg) { ev.stopPropagation(); clearHover(); state.devDrawerCardId = null; return ctx.jumpToChange?.(chg.dataset.chg || 'CHG-001'); }
    const tab = ev.target.closest('[data-tab]');
    if (tab) { local.tab = tab.dataset.tab; render(); if (local.tab === 'diff') loadDiff(cur()); return; }
    const tk = ev.target.closest('.dv-card');
    if (tk) { clearHover(); return open(tk.dataset.card); }
    const a = ev.target.closest('[data-act]'); if (!a) return;
    const c = cur(); const act = a.dataset.act;
    if (act === 'close') { state.devDrawerCardId = null; local.composer = null; return render(); }
    if (!c || local.busy) return;
    if (act === 'compose') { local.composer = { file: a.dataset.file, line: Number(a.dataset.line) }; render(); return root.querySelector('[data-f="cmt"]')?.focus(); }
    if (act === 'cmt-cancel') { local.composer = null; return render(); }
    if (act === 'cmt-save') {
      const text = (root.querySelector('[data-f="cmt"]')?.value || '').trim();
      if (!text || !local.composer) return;
      if (await call(c.id, '/comments', 'POST', { ...local.composer, text })) { local.composer = null; showToast?.('批注已保存'); render(); }
      return;
    }
    if (act === 'note-save') {
      const text = local.note.trim(); if (!text) return;
      if (await call(c.id, '/comments', 'POST', { file: '', line: 0, text })) { local.note = ''; showToast?.('批注已提交'); render(); }
      return;
    }
    if (act === 'fix') { if (await call(c.id, '/run', 'POST', { step: 'fix_comment', engine: ENGINE })) { showToast?.('已按批注返工'); reopen(c.id); } return; }
    if (act === 'prev') return goPrev(c);
    if (act === 'next') return goNext(c);
  });
  root.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && state.devDrawerCardId && root.querySelector('.dv-drawer')) { state.devDrawerCardId = null; local.composer = null; render(); }
  });
}
