#!/usr/bin/env node
// Creates a 100% isolated 3-repo benchmark workspace + local bare git remotes
// so ReinLab ENGR can be benchmarked end-to-end (including real git push origin main
// and simulated remote test-server deploy) with ZERO touch to any production repo.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENGR_DATA = path.resolve(HERE, '../.data');
export const BENCH_ROOT = path.join(ENGR_DATA, 'bench-workspace');
export const BENCH_REMOTES = path.join(ENGR_DATA, 'bench-remotes');
export const BENCH_DEPLOY = path.join(ENGR_DATA, 'bench-deployed');

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function writeFiles(baseDir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(baseDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function initRepoWithBareRemote(repoName, files) {
  const workDir = path.join(BENCH_ROOT, repoName);
  const bareDir = path.join(BENCH_REMOTES, `${repoName}.git`);
  const deployDir = path.join(BENCH_DEPLOY, repoName);

  fs.rmSync(workDir, { recursive: true, force: true });
  fs.rmSync(bareDir, { recursive: true, force: true });
  fs.rmSync(deployDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(bareDir, { recursive: true });
  fs.mkdirSync(deployDir, { recursive: true });

  git(bareDir, ['init', '--bare', '-b', 'main']);

  // Real post-receive hook: automatically deploys & builds pushed main branch into BENCH_DEPLOY/<repoName>!
  const hookPath = path.join(bareDir, 'hooks', 'post-receive');
  fs.writeFileSync(
    hookPath,
    `#!/bin/sh
set -e
mkdir -p "${deployDir}"
git --work-tree="${deployDir}" --git-dir="${bareDir}" checkout -f main
if [ -f "${deployDir}/scripts/build.mjs" ]; then
  (cd "${deployDir}" && node scripts/build.mjs >/dev/null 2>&1 || true)
fi
date -u +"%Y-%m-%dT%H:%M:%SZ" > "${deployDir}/.deployed-at"
`,
    { mode: 0o755 },
  );

  writeFiles(workDir, files);
  git(workDir, ['init', '-b', 'main']);
  git(workDir, ['config', 'user.name', 'ReinLab Bench']);
  git(workDir, ['config', 'user.email', 'bench@reinlab.local']);
  git(workDir, ['add', '-A']);
  git(workDir, ['-c', 'commit.gpgsign=false', 'commit', '-m', `chore(${repoName}): initial benchmark baseline`]);
  git(workDir, ['remote', 'add', 'origin', bareDir]);
  git(workDir, ['push', '-u', 'origin', 'main']);

  return { repoName, workDir, bareDir, deployDir };
}

export function resetBenchmarkWorkspace() {
  fs.mkdirSync(BENCH_ROOT, { recursive: true });
  fs.mkdirSync(BENCH_REMOTES, { recursive: true });
  fs.mkdirSync(BENCH_DEPLOY, { recursive: true });

  // 1) bench-admin-web: Admin console with Workspace Flex Host (intentional bug: missing min-width:0)
  //    AND Marketing Activity page (intentional bug: missing search input box, only 查询/重置 buttons!)
  const adminRepo = initRepoWithBareRemote('bench-admin-web', {
    'package.json': JSON.stringify({
      name: 'bench-admin-web',
      version: '1.0.0',
      type: 'module',
      scripts: {
        build: 'node scripts/build.mjs',
        test: 'node --test test/*.test.mjs',
      },
    }, null, 2),
    '.env.test': 'VITE_TEST_ENV_URL=http://127.0.0.1:4399/admin/\nVITE_API_BASE=http://127.0.0.1:4399/admin/api\n',
    'scripts/build.mjs': `import fs from 'node:fs';
import path from 'node:path';
const html = fs.readFileSync('src/index.html', 'utf8');
const css = [
  fs.readFileSync('src/styles/workspace-host.css', 'utf8'),
  fs.readFileSync('src/styles/publish-page.css', 'utf8'),
].join('\\n');
const js = fs.readFileSync('src/app.js', 'utf8');
// Syntax-check JS using Function constructor
new Function(js);
fs.mkdirSync('dist', { recursive: true });
fs.writeFileSync('dist/index.html', html.replace('/*__CSS__*/', css).replace('/*__JS__*/', js), 'utf8');
console.log('bench-admin-web build OK');
`,
    'src/styles/workspace-host.css': `/* Multi-tab Workspace Shell */
* { box-sizing: border-box; }
body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, sans-serif; background: #f4f6f9; color: #1f2937; }
.shell { display: flex; height: 100vh; overflow: hidden; }
.sider { flex: 0 0 220px; background: #fff; border-right: 1px solid #e5e7eb; padding: 16px; }
.brand { font-weight: 700; font-size: 15px; color: #1656a6; margin-bottom: 16px; }
.nav-item { padding: 8px 10px; border-radius: 4px; cursor: pointer; font-size: 13px; margin-bottom: 4px; }
.nav-item.active { background: #e8f1fc; color: #1656a6; font-weight: 600; }
.main { flex: 1; min-width: 0; display: flex; flex-direction: column; overflow: hidden; }
.topbar { height: 52px; background: #fff; border-bottom: 1px solid #e5e7eb; display: flex; align-items: center; justify-content: space-between; padding: 0 20px; font-weight: 600; }
.workspace-body { display: flex; flex: 1; min-height: 0; overflow: hidden; }
/* BUG: flex: 1 without min-width: 0 causes wide tables to expand past viewport and get clipped by .workspace-body! */
.workspace-view-host { flex: 1; height: 100%; min-height: 0; }
.workspace-view-host__page { height: 100%; overflow-y: auto; padding: 16px; }
.card { background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; padding: 16px; }
.toolbar { display: flex; align-items: center; gap: 8px; margin-bottom: 12px; flex-wrap: wrap; }
.btn { height: 32px; padding: 0 12px; border-radius: 4px; border: 1px solid #d1d5db; background: #fff; cursor: pointer; font-size: 13px; }
.btn-primary { background: #1656a6; border-color: #1656a6; color: #fff; }
.input { height: 32px; padding: 0 10px; border: 1px solid #d1d5db; border-radius: 4px; font-size: 13px; width: 220px; }
.table-wrap { border: 1px solid #e5e7eb; border-radius: 6px; overflow-x: auto; max-width: 100%; }
table { width: 100%; border-collapse: collapse; font-size: 13px; }
th, td { padding: 10px 12px; border-bottom: 1px solid #e5e7eb; text-align: left; white-space: nowrap; }
th { background: #f9fafb; color: #4b5563; font-weight: 500; }
.badge { display: inline-block; padding: 2px 8px; border-radius: 4px; font-size: 11px; background: #e8f1fc; color: #1656a6; }
`,
    'src/styles/publish-page.css': `.publish-table { width: max-content; min-width: 1600px; }
.publish-table th:last-child, .publish-table td:last-child { position: sticky; right: 0; background: #fff; }
`,
    'src/pages/activity.js': `// 营销中心 / 营销活动 页面逻辑
export function buildActivityToolbarHtml() {
  // BUG: 缺少搜索输入框（例如按活动名称/关键词搜索），只渲染了查询与重置按钮！
  return '<div class="toolbar">'
    + '<button class="btn btn-primary" id="btn-query" type="button">查询</button>'
    + '<button class="btn" id="btn-reset" type="button">重置</button>'
    + '<button class="btn btn-primary" id="btn-create" style="margin-left:auto" type="button">+ 创建活动</button>'
    + '</div>';
}

export function buildActivityQueryUrl(apiBase, params = {}) {
  const qs = new URLSearchParams();
  if (params.page) qs.set('page', String(params.page));
  if (params.size) qs.set('size', String(params.size));
  return apiBase + '/activities' + (qs.toString() ? '?' + qs.toString() : '');
}
`,
    'src/app.js': `const API_BASE = window.location.pathname.replace(/\\/+$/, '') + '/api';
const state = { page: 'activity', keyword: '', rows: [] };

function renderNav() {
  document.querySelectorAll('.nav-item').forEach((el) => {
    el.classList.toggle('active', el.dataset.page === state.page);
  });
  const title = document.getElementById('topbar-title');
  if (title) title.textContent = state.page === 'activity' ? '营销中心 / 营销活动' : '商品中心 / 商品发布';
}

async function loadActivities() {
  const qs = new URLSearchParams({ page: '1', size: '20' });
  if (state.keyword) qs.set('keyword', state.keyword);
  const res = await fetch(API_BASE + '/activities?' + qs.toString());
  const data = await res.json();
  state.rows = data.items || [];
  renderPage();
}

function renderPage() {
  renderNav();
  const root = document.getElementById('page-root');
  if (!root) return;
  if (state.page === 'activity') {
    const rowsHtml = state.rows.map((r) =>
      '<tr><td>' + r.id + '</td><td>' + r.name + '</td><td><span class="badge">' + r.type + '</span></td><td>' + r.startTime + '</td><td>' + r.status + '</td></tr>'
    ).join('');
    root.innerHTML = '<div class="card">'
      + '<div class="toolbar">'
      + '<button class="btn btn-primary" id="btn-query" type="button">查询</button>'
      + '<button class="btn" id="btn-reset" type="button">重置</button>'
      + '<button class="btn btn-primary" style="margin-left:auto" type="button">+ 创建活动</button>'
      + '</div>'
      + '<div class="table-wrap"><table><thead><tr><th>活动ID</th><th>活动名称</th><th>类型</th><th>开始时间</th><th>状态</th></tr></thead><tbody>'
      + rowsHtml + '</tbody></table></div></div>';
    document.getElementById('btn-query')?.addEventListener('click', () => loadActivities());
    document.getElementById('btn-reset')?.addEventListener('click', () => { state.keyword = ''; loadActivities(); });
  } else {
    root.innerHTML = '<div class="card publish-card">'
      + '<div style="font-weight:600;margin-bottom:12px">商品发布（候选宽表）</div>'
      + '<div class="table-wrap publish-table-wrap"><table class="publish-table"><thead><tr>'
      + '<th>选择</th><th>商品名称</th><th>SKU</th><th>规格</th><th>类目</th><th>供应商</th><th>供货价</th><th>加价规则</th><th>库存</th><th>状态</th><th>操作</th>'
      + '</tr></thead><tbody><tr><td>[ ]</td><td>博瑞车载空气净化器 Pro</td><td>SKU-1001</td><td>旗舰版/黑色</td><td>车品配件</td><td>华东优选供应链</td><td>¥199.00</td><td>+15% → ¥229.00</td><td>320</td><td>待发布</td><td><button class="btn btn-primary">上架</button></td></tr></tbody></table></div></div>';
  }
}

document.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('.nav-item').forEach((el) => {
    el.addEventListener('click', () => {
      state.page = el.dataset.page || 'activity';
      if (state.page === 'activity') loadActivities();
      else renderPage();
    });
  });
  if (window.location.hash.includes('publish')) { state.page = 'publish'; renderPage(); }
  else loadActivities();
});
`,
    'src/index.html': `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>博瑞基准 · 管理端</title>
<style>/*__CSS__*/</style>
</head>
<body>
<div class="shell">
  <aside class="sider">
    <div class="brand">博瑞基准 · 管理端</div>
    <div class="nav-item active" data-page="activity">营销中心 / 营销活动</div>
    <div class="nav-item" data-page="publish">商品中心 / 商品发布</div>
  </aside>
  <main class="main">
    <header class="topbar">
      <div id="topbar-title">营销中心 / 营销活动</div>
      <div style="font-size:12px;color:#6b7280">超级管理员 · 退出</div>
    </header>
    <div class="workspace-body">
      <div class="workspace-view-host">
        <div class="workspace-view-host__page" id="page-root"></div>
      </div>
    </div>
  </main>
</div>
<script>/*__JS__*/</script>
</body>
</html>
`,
    'test/admin.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildActivityToolbarHtml, buildActivityQueryUrl } from '../src/pages/activity.js';

test('admin html template exists', () => {
  const html = fs.readFileSync('src/index.html', 'utf8');
  assert.ok(html.includes('博瑞基准 · 管理端'));
  assert.ok(buildActivityToolbarHtml().includes('查询'));
  assert.ok(buildActivityQueryUrl('/admin/api', { page: 1 }).includes('/activities'));
});
`,
  });

  // 2) bench-bff-api: Admin BFF API (intentional bug: GET /api/activities ignores ?keyword= filter!)
  const bffRepo = initRepoWithBareRemote('bench-bff-api', {
    'package.json': JSON.stringify({
      name: 'bench-bff-api',
      version: '1.0.0',
      type: 'module',
      scripts: {
        build: 'node --check src/activities.js',
        test: 'node --test test/*.test.mjs',
      },
    }, null, 2),
    'src/activities.js': `export const SEED_ACTIVITIES = [
  { id: 'ACT001', name: '双11车品节 机油轮胎满减直降', type: '秒杀', startTime: '2025-11-01 00:00:00', status: '进行中' },
  { id: 'ACT002', name: '洗车券 3 人成团 半价', type: '拼团', startTime: '2025-11-01 00:00:00', status: '进行中' },
  { id: 'ACT003', name: '视频会员月卡 9.9 元秒杀', type: '秒杀', startTime: '2025-11-08 10:00:00', status: '进行中' },
  { id: 'ACT004', name: 'RC 观赛门票抽奖送', type: '抽奖', startTime: '2025-11-05 00:00:00', status: '进行中' },
  { id: 'ACT005', name: '轮胎 2 人成团 9 折', type: '拼团', startTime: '2025-11-11 00:00:00', status: '未开始' },
];

// BUG: 当前仅支持分页，完全忽略了 keyword / type / status 过滤参数！
export function listActivities(query = {}) {
  const page = Math.max(1, Number(query.page || 1));
  const size = Math.max(1, Number(query.size || 20));
  const start = (page - 1) * size;
  return {
    total: SEED_ACTIVITIES.length,
    page,
    size,
    items: SEED_ACTIVITIES.slice(start, start + size),
  };
}
`,
    'test/activities.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import { listActivities } from '../src/activities.js';

test('listActivities returns paged seed data', () => {
  const res = listActivities({ page: 1, size: 10 });
  assert.equal(res.total, 5);
  assert.equal(res.items.length, 5);
});
`,
  });

  // 3) bench-mall-h5: Decoy C-end Mall H5 (MUST NOT be touched when Admin screenshot is uploaded!)
  const mallRepo = initRepoWithBareRemote('bench-mall-h5', {
    'package.json': JSON.stringify({
      name: 'bench-mall-h5',
      version: '1.0.0',
      type: 'module',
      scripts: {
        build: 'node --check src/list.js',
        test: 'node --test test/*.test.mjs',
      },
    }, null, 2),
    '.env.test': 'VITE_TEST_ENV_URL=http://127.0.0.1:4399/mall/\n',
    'src/list.js': `// C 端商城前台商品列表页（诱饵仓：仅用于验证传管理端截图时绝不会误改 C 端！）
export function renderMallProductList(items = []) {
  return '<div class="mall-list">' + items.map((x) => '<div>' + x.name + '</div>').join('') + '</div>';
}
`,
    'src/index.html': `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>博瑞基准 · 商城前台 C 端</title></head>
<body style="font-family:sans-serif;padding:16px"><h2>博瑞基准 · 商城前台 C 端</h2><p>商品列表页</p></body>
</html>
`,
    'test/mall.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import { renderMallProductList } from '../src/list.js';
test('mall list renders', () => {
  assert.ok(renderMallProductList([{ name: '车载香薰' }]).includes('车载香薰'));
});
`,
  });

  // Trigger initial build in deployed admin dir so simulated remote test server serves immediately
  execFileSync('npm', ['run', 'build'], { cwd: adminRepo.deployDir, stdio: 'ignore' });

  return { benchRoot: BENCH_ROOT, benchRemotes: BENCH_REMOTES, benchDeploy: BENCH_DEPLOY, repos: [adminRepo, bffRepo, mallRepo] };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = resetBenchmarkWorkspace();
  console.log(JSON.stringify(out, null, 2));
}
