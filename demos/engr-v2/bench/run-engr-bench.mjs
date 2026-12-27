#!/usr/bin/env node
// ReinLab ENGR End-to-End Quantitative Benchmark Runner
// Runs 100% against the isolated 3-repo benchmark workspace + local bare git remotes + :4399 test server.
// ZERO writes to any production repository!

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resetBenchmarkWorkspace, BENCH_ROOT, BENCH_DEPLOY } from './setup-bench-workspace.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const API_BASE = process.env.ENGR_API_URL || 'http://127.0.0.1:4220';
const GW_BASE = process.env.ENGR_GATEWAY_URL || 'http://127.0.0.1:4230';
const TEST_SRV = process.env.BENCH_TEST_SERVER_URL || 'http://127.0.0.1:4399';
const CHROME_BIN = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SCREENSHOT_PATH = path.resolve(HERE, '../.data/bench-admin-activity.png');

async function jfetch(url, opts = {}) {
  const r = await fetch(url, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { ok: r.ok, status: r.status, data };
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function assertCheck(results, id, label, pass, detail = '') {
  results.push({ id, label, pass: Boolean(pass), detail });
  console.log(`  [${pass ? 'PASS' : 'FAIL'}] ${id} ${label}${detail ? ` — ${detail}` : ''}`);
}

async function pollBlueprintDone(pid, chgId, maxMs = 420000) {
  const start = Date.now();
  let lastPhase = '';
  while (Date.now() - start < maxMs) {
    const r = await jfetch(`${API_BASE}/api/projects/${pid}/lead/${encodeURIComponent(chgId)}/state`);
    const st = r.data?.autonomy?.autonomyState || '';
    const phase = r.data?.autonomy?.phase || r.data?.runtime?.phase || '';
    const act = r.data?.runtime?.activeAction || '';
    const loop = r.data?.autonomy?.loopCount || 0;
    const tag = `${st}/${phase}/loop=${loop}`;
    if (tag !== lastPhase) {
      console.log(`    [Blueprint ${Math.round((Date.now() - start) / 1000)}s] ${tag} ${act.slice(0, 72)}`);
      lastPhase = tag;
    }
    if (['ready', 'blocked', 'failed', 'paused'].includes(st)) {
      return { done: true, state: st, data: r.data, elapsedMs: Date.now() - start };
    }
    // Also check if blueprint stopped running and card reached done
    if (!r.data?.runtime?.running && r.data?.autonomy?.completedAt) {
      return { done: true, state: st || 'ready', data: r.data, elapsedMs: Date.now() - start };
    }
    await new Promise((res) => setTimeout(res, 3000));
  }
  return { done: false, state: 'timeout', data: null, elapsedMs: Date.now() - start };
}

async function main() {
  const checks = [];
  const timings = {};
  console.log('=== ReinLab ENGR End-to-End Quantitative Benchmark ===\n');

  // 0) Reset isolated 3-repo workspace & verify :4399 baseline
  resetBenchmarkWorkspace();
  const h = await jfetch(`${TEST_SRV}/health`);
  if (!h.ok) throw new Error(`Simulated test server ${TEST_SRV} is not running!`);

  // Capture fresh baseline screenshot of broken admin activity page
  execFileSync(CHROME_BIN, [
    '--headless=new', '--disable-gpu', '--window-size=1280,800',
    `--screenshot=${SCREENSHOT_PATH}`,
    `${TEST_SRV}/admin/`,
  ], { stdio: 'ignore' });
  const imgB64 = 'data:image/png;base64,' + fs.readFileSync(SCREENSHOT_PATH).toString('base64');

  // Baseline sanity: ?keyword=洗车 must initially return all 5 items (bug exists!)
  const baseApi = await jfetch(`${TEST_SRV}/admin/api/activities?keyword=${encodeURIComponent('洗车')}`);
  assertCheck(checks, 'PRE-1', '基线缺陷确认（API 忽略 keyword）', (baseApi.data?.items || []).length === 5, `items=${baseApi.data?.items?.length}`);

  // 1) Import benchmark 3-repo project into ReinLab (clean up any prior bench project first)
  console.log('\n[Stage 1] Import 3-repo benchmark project & configure 04 pure remote test-env...');
  const listRes = await jfetch(`${API_BASE}/api/projects`);
  for (const p of listRes.data?.projects || []) {
    if (String(p.name || '').startsWith('ReinLab Bench ·')) {
      await fetch(`${API_BASE}/api/projects/${p.id}`, { method: 'DELETE' }).catch(() => {});
    }
  }
  const createRes = await jfetch(`${API_BASE}/api/projects`, {
    method: 'POST',
    body: JSON.stringify({
      name: 'ReinLab Bench · 3仓端到端评测沙盒',
      initMode: 'brownfield',
      repos: [
        { name: 'bench-admin-web', path: path.join(BENCH_ROOT, 'bench-admin-web'), layer: 'ui', role: '管理端前端控制台', branch: 'main' },
        { name: 'bench-bff-api', path: path.join(BENCH_ROOT, 'bench-bff-api'), layer: 'bff', role: '管理端 BFF API', branch: 'main' },
        { name: 'bench-mall-h5', path: path.join(BENCH_ROOT, 'bench-mall-h5'), layer: 'ui', role: 'C 端商城前台 H5', branch: 'main' },
      ],
    }),
  });
  const pid = createRes.data?.project?.id;
  assertCheck(checks, 'S1-1', '01 工程导入成功（3仓）', createRes.ok && Boolean(pid), `pid=${pid}`);
  if (!pid) process.exit(1);

  // Configure 04 pure remote test-env pointing to :4399
  const confirmEnvRes = await jfetch(`${API_BASE}/api/projects/${pid}/test-env/confirm`, {
    method: 'POST',
    body: JSON.stringify({
      testEnvBaseUrl: TEST_SRV,
      testScope: '验证管理端营销活动搜索与商品发布页宽表布局',
      surfaces: [
        { id: 'admin', label: '管理端控制台', remoteUrl: `${TEST_SRV}/admin/`, role: '管理端', enabled: true },
        { id: 'mall', label: '商城前台 C 端', remoteUrl: `${TEST_SRV}/mall/`, role: 'C端', enabled: true },
      ],
      testPlan: [
        {
          surfaceId: 'admin',
          title: '管理端营销活动搜索验收',
          goal: '输入关键词「洗车」点击查询仅返回洗车券活动',
          steps: ['打开管理端营销活动页', '输入关键词洗车并点击查询'],
          expected: '仅展示 ACT002 洗车券活动',
        },
      ],
    }),
  });
  assertCheck(checks, 'S1-2', '04 纯远端测试环境确认注册', confirmEnvRes.ok && (confirmEnvRes.data?.surfaces || []).length === 2, `surfaces=${confirmEnvRes.data?.surfaces?.length}`);

  const proxyCheck = await fetch(`${GW_BASE}/t/${pid}/admin/`);
  const proxyHtml = await proxyCheck.text();
  assertCheck(checks, 'S1-3', '04 :4230 透明代理直通测试服', proxyCheck.status === 200 && proxyHtml.includes('博瑞基准 · 管理端'), `HTTP ${proxyCheck.status}`);

  // Check zero local-worktree leakage in verifySurfaces
  const projSnap = await jfetch(`${API_BASE}/api/projects/${pid}`);
  const surfRaw = JSON.stringify(projSnap.data?.project?.verifySurfaces || []);
  assertCheck(checks, 'S1-4', 'verifySurfaces 零本地 Worktree 污染', !/worktree|本地构建|local_worktree/i.test(surfRaw), `count=${projSnap.data?.project?.verifySurfaces?.length}`);

  // 2) CASE 1: Screenshot + Multi-Repo Full-Stack E2E
  console.log('\n[Case 1] Screenshot + Multi-Repo Full-Stack E2E (02 Grill -> 03 Blueprint -> Smart Push -> Deployed Verify)...');
  const t1Start = Date.now();
  const c1Res = await jfetch(`${API_BASE}/api/projects/${pid}/changes`, {
    method: 'POST',
    body: JSON.stringify({
      rawText: '这个页面里我没有搜索框怎么搜索呢',
      imageBase64: imgB64,
      imageName: 'bench-admin-activity.png',
      channel: 'Benchmark 截图直投',
    }),
  });
  timings.case1_turn1_ms = Date.now() - t1Start;
  const chg1 = c1Res.data?.change;
  const sid1 = chg1?.dshSessionId || '';
  const repos1 = chg1?.impact?.repos || [];
  assertCheck(
    checks,
    'C1-1',
    '02 读图定位正确（命中 admin+bff，绝不误判 mall）',
    c1Res.ok && repos1.includes('bench-admin-web') && repos1.includes('bench-bff-api') && !repos1.includes('bench-mall-h5'),
    `repos=[${repos1.join(', ')}] sid=${sid1.slice(0, 12)} (${Math.round(timings.case1_turn1_ms / 1000)}s)`,
  );

  // Grill follow-up if discussing
  let sidAfterGrill = sid1;
  if (chg1?.id && chg1.status === 'discussing' && (chg1.decisions || []).length > 0) {
    const tG = Date.now();
    const ans = {};
    for (const q of chg1.decisions) {
      const rec = (q.options || []).find((o) => o.recommended) || q.options?.[0];
      ans[q.id] = { key: rec?.key || 'A', text: rec?.text || '采用推荐方案' };
    }
    const gRes = await jfetch(`${API_BASE}/api/projects/${pid}/changes/${chg1.id}/grill-next`, {
      method: 'POST',
      body: JSON.stringify({ answers: ans }),
    });
    timings.case1_grill_ms = Date.now() - tG;
    sidAfterGrill = gRes.data?.change?.dshSessionId || '';
    assertCheck(checks, 'C1-2', '02 Grill 续跑同一 DSH 会话', gRes.ok && Boolean(sid1) && sidAfterGrill === sid1, `sameSid=${sidAfterGrill === sid1} (${Math.round(timings.case1_grill_ms / 1000)}s)`);
  } else {
    assertCheck(checks, 'C1-2', '02 首轮即收敛 plan_ready', Boolean(chg1?.id && sid1), `status=${chg1?.status}`);
  }

  // Confirm plan -> Auto-start Blueprint autonomous loop!
  const tBp = Date.now();
  const conf1 = await jfetch(`${API_BASE}/api/projects/${pid}/changes/${chg1.id}/confirm-plan`, {
    method: 'POST',
    body: JSON.stringify({ splitCards: false, autoStart: true }),
  });
  assertCheck(checks, 'C1-3', '02→03 拍板直入 in_dev 并自动启动 Blueprint', conf1.ok && conf1.data?.autoStarted === true && conf1.data?.tasks?.[0]?.column === 'in_dev', `task=${conf1.data?.tasks?.[0]?.id} col=${conf1.data?.tasks?.[0]?.column}`);

  const bp1 = await pollBlueprintDone(pid, chg1.id, 420000);
  timings.case1_blueprint_ms = Date.now() - tBp;
  const sidAfterBp = bp1.data?.sessionId || '';
  assertCheck(checks, 'C1-4', '03 Blueprint 自主闭环绿灯（Build/Test + 只读审阅）', bp1.done && bp1.state === 'ready', `state=${bp1.state} loop=${bp1.data?.autonomy?.loopCount} review=${bp1.data?.autonomy?.lastReview?.verdict || '-'} (${Math.round(timings.case1_blueprint_ms / 1000)}s)`);
  assertCheck(checks, 'C1-5', '02→03 全程会话连续性 (100% Same SessionId)', Boolean(sid1) && sidAfterBp === sid1, `02=${sid1.slice(0, 12)} 03=${sidAfterBp.slice(0, 12)}`);

  // Verify main repos untouched before push!
  const dirtyMain = ['bench-admin-web', 'bench-bff-api', 'bench-mall-h5'].filter((rn) => git(path.join(BENCH_ROOT, rn), ['status', '--porcelain']).length > 0);
  assertCheck(checks, 'C1-6', '隔离写码验证（主仓 main 零脏文件）', dirtyMain.length === 0, dirtyMain.length ? `dirty=${dirtyMain.join(',')}` : 'all 3 main repos clean');

  // One-button Smart Push -> real git push to bare remote -> real post-receive deploy to :4399!
  const tPush = Date.now();
  const push1 = await jfetch(`${API_BASE}/api/projects/${pid}/changes/${chg1.id}/smart-push`, {
    method: 'POST',
    body: JSON.stringify({ confirmChangeId: chg1.id }),
  });
  timings.case1_push_ms = Date.now() - tPush;
  const pushedRepos = (push1.data?.repos || []).filter((r) => r.ok).map((r) => r.repoName);
  assertCheck(
    checks,
    'C1-7',
    '一键合并推测试服（真实双仓 push + 自动归档）',
    push1.ok && push1.data?.ok === true && pushedRepos.includes('bench-admin-web') && pushedRepos.includes('bench-bff-api') && !pushedRepos.includes('bench-mall-h5'),
    `pushed=[${pushedRepos.join(', ')}] (${Math.round(timings.case1_push_ms / 1000)}s)`,
  );

  // Verify auto-archive of change + 03 card, AND 04 test cases still visible for manual archive!
  const afterPushProj = await jfetch(`${API_BASE}/api/projects/${pid}`);
  const pObj = afterPushProj.data?.project || {};
  const chg1After = (pObj.changes || []).find((c) => c.id === chg1.id);
  const card1After = (pObj.kanban?.cards || []).find((c) => c.changeId === chg1.id);
  const activeCasesAfter = (pObj.verifyCases || []).filter((c) => !c.archived);
  assertCheck(
    checks,
    'C1-8',
    '推送后自动归档（需求卡 + 03 开发卡自动归档）',
    Boolean(chg1After?.archived && card1After?.archived),
    `chg.archived=${chg1After?.archived} card.archived=${card1After?.archived}`,
  );

  // Verify LIVE deployed test server (:4399) actually fixed BOTH frontend AND backend!
  await new Promise((r) => setTimeout(r, 800));
  const liveApi = await jfetch(`${TEST_SRV}/admin/api/activities?keyword=${encodeURIComponent('洗车')}`);
  const liveItems = liveApi.data?.items || [];
  const liveHtml = await (await fetch(`${GW_BASE}/t/${pid}/admin/`)).text();
  const hasSearchInput = /<input[^>]+(?:keyword|search|搜索|活动)/i.test(liveHtml);
  assertCheck(
    checks,
    'C1-9',
    '远端测试服真实行为验证（API 关键词过滤 + 前端搜索框）',
    liveItems.length === 1 && liveItems[0]?.id === 'ACT002' && hasSearchInput,
    `apiItems=${liveItems.length}(${liveItems.map((x) => x.id).join(',')}) hasInput=${hasSearchInput}`,
  );

  // Verify manual archive in 04 VerifyView
  if (activeCasesAfter.length > 0) {
    const manArch = await jfetch(`${API_BASE}/api/projects/${pid}/archive/toggle`, {
      method: 'POST',
      body: JSON.stringify({ kind: 'case', id: activeCasesAfter[0].id, archived: true }),
    });
    assertCheck(checks, 'C1-10', '04 验收手动归档单张测试卡', manArch.ok, `case=${activeCasesAfter[0].id}`);
  }

  // 3) CASE 2: Deep Flex Host Chain CSS Overflow E2E
  console.log('\n[Case 2] Deep Flex Host Chain CSS Overflow E2E (workspace-view-host min-width:0)...');
  const t2Start = Date.now();
  const c2Res = await jfetch(`${API_BASE}/api/projects/${pid}/changes`, {
    method: 'POST',
    body: JSON.stringify({
      rawText: '管理端「商品发布」页的宽表右侧出界被裁切掉了，操作列看不到且无法横向滚动',
      channel: 'Benchmark 布局题',
    }),
  });
  const chg2 = c2Res.data?.change;
  const sid2 = chg2?.dshSessionId || '';
  const files2 = chg2?.impact?.files || [];
  assertCheck(
    checks,
    'C2-1',
    '02 自底向上追到父级宿主样式 (workspace-host.css)',
    c2Res.ok && files2.some((f) => f.includes('workspace-host.css')),
    `files=[${files2.slice(0, 4).join(', ')}]`,
  );

  if (chg2?.id && chg2.status === 'discussing' && (chg2.decisions || []).length > 0) {
    const ans = {};
    for (const q of chg2.decisions) {
      const rec = (q.options || []).find((o) => o.recommended) || q.options?.[0];
      ans[q.id] = { key: rec?.key || 'A', text: rec?.text || '采用推荐方案' };
    }
    await jfetch(`${API_BASE}/api/projects/${pid}/changes/${chg2.id}/grill-next`, {
      method: 'POST',
      body: JSON.stringify({ answers: ans }),
    });
  }
  await jfetch(`${API_BASE}/api/projects/${pid}/changes/${chg2.id}/confirm-plan`, {
    method: 'POST',
    body: JSON.stringify({ splitCards: false, autoStart: true }),
  });
  const bp2 = await pollBlueprintDone(pid, chg2.id, 420000);
  const push2 = await jfetch(`${API_BASE}/api/projects/${pid}/changes/${chg2.id}/smart-push`, {
    method: 'POST',
    body: JSON.stringify({ confirmChangeId: chg2.id }),
  });
  timings.case2_total_ms = Date.now() - t2Start;
  await new Promise((r) => setTimeout(r, 800));
  const deployedHostCss = fs.readFileSync(path.join(BENCH_DEPLOY, 'bench-admin-web', 'src', 'styles', 'workspace-host.css'), 'utf8');
  const hostFixed = /\.workspace-view-host\s*\{[^}]*min-width\s*:\s*0/is.test(deployedHostCss);
  assertCheck(
    checks,
    'C2-2',
    '布局宿主链真修好并部署生效（.workspace-view-host 补齐 min-width:0）',
    bp2.state === 'ready' && push2.ok && hostFixed,
    `bp=${bp2.state} push=${push2.ok} minWidth0=${hostFixed} (${Math.round(timings.case2_total_ms / 1000)}s)`,
  );

  // Summary Scorecard
  const passedCount = checks.filter((c) => c.pass).length;
  const totalCount = checks.length;
  const scorePct = Math.round((passedCount / totalCount) * 100);
  console.log('\n================ QUANTITATIVE SCORECARD ================');
  console.log(`TOTAL SCORE: ${passedCount}/${totalCount} (${scorePct}%)`);
  console.log('TIMINGS:', JSON.stringify(timings));
  const failed = checks.filter((c) => !c.pass);
  if (failed.length) {
    console.log('FAILED CHECKS:');
    for (const f of failed) console.log(`  - ${f.id} ${f.label}: ${f.detail}`);
  }
  console.log('BENCH_PROJECT_ID:', pid);
  console.log('========================================================');
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('BENCH FATAL:', err);
  process.exit(2);
});
