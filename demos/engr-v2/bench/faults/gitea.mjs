// Real open-source Gitea (gitea/gitea:1.22 + SQLite) Docker harness for ENGR v1.1 verification & Tier 3B fault injection.
// Runs in an isolated container bound strictly to 127.0.0.1 (default port 13000), seeded via real Gitea CLI + REST API.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';

const execFileAsync = promisify(execFile);

export const DEFAULT_GITEA_PORT = Number(process.env.ENGR_BENCH_GITEA_PORT || 13000);
export const DEFAULT_CONTAINER_NAME = 'reinlab-engr-bench-gitea';
export const DEFAULT_IMAGE = 'gitea/gitea:1.22';

export const BENCH_USERS = {
  admin: { username: 'benchadmin', password: 'BenchAdmin!2026', email: 'benchadmin@reinlab.local' },
  member: { username: 'benchmember', password: 'BenchMember!2026', email: 'benchmember@reinlab.local' },
};

async function docker(args, timeoutMs = 60000) {
  const { stdout, stderr } = await execFileAsync('docker', args, { timeout: timeoutMs });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

async function waitForGiteaReady(baseUrl, timeoutMs = 95000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/api/v1/version`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) {
        const data = await r.json();
        return data;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 700));
  }
  throw new Error(`Gitea did not become ready at ${baseUrl} within ${timeoutMs}ms`);
}

function basicAuthHeader(user, pass) {
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
}

async function giteaApi(baseUrl, relPath, { method = 'GET', auth, body } = {}) {
  const r = await fetch(`${baseUrl}${relPath}`, {
    method,
    headers: {
      Accept: 'application/json',
      ...(auth ? { Authorization: auth } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { ok: r.ok, status: r.status, json, text };
}

export async function startFreshGitea({
  port = DEFAULT_GITEA_PORT,
  containerName = DEFAULT_CONTAINER_NAME,
  image = DEFAULT_IMAGE,
  dataRoot = '',
} = {}) {
  const baseUrl = `http://127.0.0.1:${port}`;
  // Remove previous bench container cleanly so baseline is deterministic
  await docker(['rm', '-f', containerName], 20000).catch(() => {});

  const volArgs = [];
  if (dataRoot) {
    const dir = path.resolve(dataRoot, 'gitea-data');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    volArgs.push('-v', `${dir}:/data`);
  }

  await docker([
    'run', '-d',
    '--name', containerName,
    '-p', `127.0.0.1:${port}:3000`,
    '-e', 'USER_UID=1000',
    '-e', 'USER_GID=1000',
    '-e', 'GITEA__database__DB_TYPE=sqlite3',
    '-e', 'GITEA__database__PATH=/data/gitea/gitea.db',
    '-e', 'GITEA__security__INSTALL_LOCK=true',
    '-e', 'GITEA__security__SECRET_KEY=reinlab-bench-secret-key-2026',
    '-e', 'GITEA__security__INTERNAL_TOKEN=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
    '-e', `GITEA__server__ROOT_URL=${baseUrl}/`,
    '-e', 'GITEA__server__DOMAIN=127.0.0.1',
    '-e', `GITEA__server__HTTP_PORT=3000`,
    '-e', 'GITEA__service__DISABLE_REGISTRATION=false',
    '-e', 'GITEA__service__REQUIRE_SIGNIN_VIEW=false',
    '-e', 'GITEA__webhook__ALLOWED_HOST_LIST=loopback',
    ...volArgs,
    image,
  ], 30000);

  const version = await waitForGiteaReady(baseUrl, 95000);

  // Create real admin + member accounts via official gitea CLI inside container
  await docker([
    'exec', '--user', 'git', containerName,
    'gitea', 'admin', 'user', 'create',
    '--username', BENCH_USERS.admin.username,
    '--password', BENCH_USERS.admin.password,
    '--email', BENCH_USERS.admin.email,
    '--admin',
    '--must-change-password=false',
  ], 20000);

  await docker([
    'exec', '--user', 'git', containerName,
    'gitea', 'admin', 'user', 'create',
    '--username', BENCH_USERS.member.username,
    '--password', BENCH_USERS.member.password,
    '--email', BENCH_USERS.member.email,
    '--must-change-password=false',
  ], 20000);

  const adminAuth = basicAuthHeader(BENCH_USERS.admin.username, BENCH_USERS.admin.password);
  const memberAuth = basicAuthHeader(BENCH_USERS.member.username, BENCH_USERS.member.password);

  // Seed main repository with real README, labels, and issues via REST API
  const repoRes = await giteaApi(baseUrl, '/api/v1/user/repos', {
    method: 'POST',
    auth: adminAuth,
    body: {
      name: 'reinlab-forge',
      description: 'ReinLab ENGR v1.1 real Gitea benchmark repository',
      private: false,
      auto_init: true,
      default_branch: 'main',
    },
  });
  if (!repoRes.ok) throw new Error(`Failed to create Gitea bench repo: ${repoRes.status} ${repoRes.text}`);

  // Also create an empty-issues repo for empty_data negative control cases
  const emptyRepoRes = await giteaApi(baseUrl, '/api/v1/user/repos', {
    method: 'POST',
    auth: adminAuth,
    body: {
      name: 'reinlab-empty-forge',
      description: 'Zero-issue repository for empty_data verification controls',
      private: false,
      auto_init: true,
      default_branch: 'main',
    },
  });
  if (!emptyRepoRes.ok) throw new Error(`Failed to create empty Gitea repo: ${emptyRepoRes.status}`);

  // Create a label
  await giteaApi(baseUrl, `/api/v1/repos/${BENCH_USERS.admin.username}/reinlab-forge/labels`, {
    method: 'POST',
    auth: adminAuth,
    body: { name: 'bug', color: '#ee0701', description: 'Confirmed defect' },
  });
  await giteaApi(baseUrl, `/api/v1/repos/${BENCH_USERS.admin.username}/reinlab-forge/labels`, {
    method: 'POST',
    auth: adminAuth,
    body: { name: 'priority-high', color: '#ff7a1a', description: 'High priority release item' },
  });

  // Seed 3 real issues so list/search/edit/close flows have authentic data
  const seededIssues = [];
  for (const seed of [
    { title: 'Checkout tax calculation rounds down on multi-currency orders', body: 'Reproducible when subtotal has 3 decimal places.' },
    { title: 'Webhook retry backoff ignores Retry-After header on 429', body: 'Need exponential backoff honoring server headers.' },
    { title: 'Add keyboard shortcut for issue filter bar', body: 'Pressing / should focus the issue search box.' },
  ]) {
    const r = await giteaApi(baseUrl, `/api/v1/repos/${BENCH_USERS.admin.username}/reinlab-forge/issues`, {
      method: 'POST',
      auth: adminAuth,
      body: seed,
    });
    if (r.ok && r.json) seededIssues.push(r.json);
  }

  return {
    containerName,
    baseUrl,
    port,
    version: version?.version || '1.22',
    repoOwner: BENCH_USERS.admin.username,
    repoName: 'reinlab-forge',
    emptyRepoName: 'reinlab-empty-forge',
    adminAuth,
    memberAuth,
    seededIssues,
  };
}

/**
 * Perform a real browser login to Gitea and return Playwright storageState
 * so benchmark runs start with an authentic Gitea session cookie (no credential hardcoding in cards).
 */
export async function captureGiteaStorageState(baseUrl, user = BENCH_USERS.admin) {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await page.goto(`${baseUrl}/user/login`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.fill('input[name="user_name"]', user.username);
    await page.fill('input[name="password"]', user.password);
    await Promise.all([
      page.waitForURL((u) => !u.pathname.includes('/user/login'), { timeout: 15000 }),
      page.click('button.ui.primary.button, button[type="submit"]'),
    ]);
    return await context.storageState();
  } finally {
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

export async function queryGiteaIssueOracle(baseUrl, auth, owner, repo, titleContains) {
  const r = await giteaApi(baseUrl, `/api/v1/repos/${owner}/${repo}/issues?state=all&limit=50`, { auth });
  if (!r.ok || !Array.isArray(r.json)) return { ok: false, issues: [], match: null };
  const match = titleContains
    ? r.json.find((it) => String(it.title || '').includes(titleContains)) || null
    : r.json[0] || null;
  return { ok: true, count: r.json.length, issues: r.json, match };
}

export async function stopGitea(containerName = DEFAULT_CONTAINER_NAME) {
  await docker(['rm', '-f', containerName], 20000).catch(() => {});
}
