// Universal DSH-Driven Docker Sandbox Engine for ReinLab ENGR Workbench.
// ENGR owns the contract, project isolation, secrets vault, and :4230 same-origin mounting;
// DSH freely authors .engr/sandbox/ (Dockerfile, docker-compose.yml, seed/mock scripts)
// and .engr/sandbox-manifest.json for any imported repository.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  ensureProjectSecretsTemplate,
  getProjectSecretsStatus,
  loadProjectSecretsForRuntime,
  openProjectSecretsFile,
  updateProjectSecrets,
} from './sandbox-secrets.mjs';

const GATEWAY_BASE = process.env.ENGR_GATEWAY_URL || 'http://127.0.0.1:4230';

export function isLegacyBoriqProject(bundle) {
  if (!bundle) return false;
  if (bundle.sandboxMode === 'docker-hybrid') return false;
  if (bundle.sandboxMode === 'legacy-boriq') return true;
  if (bundle.id === 'eng2_d2fecb68') return true;
  return (bundle.repos || []).some((r) => /^boruiake-/i.test(String(r?.name || '')));
}

export function canSwitchLegacyHybridMode(bundle) {
  if (!bundle) return false;
  return bundle.id === 'eng2_d2fecb68'
    || (bundle.repos || []).some((r) => /^boruiake-/i.test(String(r?.name || '')))
    || (bundle.repos || []).length > 3;
}

function envKeyForRepo(repoName) {
  return 'ENGR_WT_' + String(repoName || 'REPO').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
}

function deterministicBasePort(pid) {
  const h = crypto.createHash('sha1').update(String(pid || 'p')).digest();
  // Allocate deterministic loopback ports in 4420..4860 (step 10 per project to avoid collisions)
  const slot = h.readUInt16BE(0) % 44;
  return 4420 + slot * 10;
}

function composeProjectName(pid) {
  const clean = String(pid || 'engr').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 18) || 'proj';
  return `engr_${clean}`;
}

function spawnCapture(argv, { cwd, env, timeoutMs = 300000, secretValues = [], onLine = null } = {}) {
  return new Promise((resolve) => {
    if (!Array.isArray(argv) || !argv.length) {
      return resolve({ ok: false, code: -1, stdout: '', stderr: '空命令 argv', timedOut: false });
    }
    const scrubLocal = (text) => {
      let out = String(text || '');
      for (const s of secretValues) {
        if (s && s.length >= 4) out = out.split(s).join('[redacted]');
      }
      return out.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
    };
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd,
        env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      return resolve({ ok: false, code: -1, stdout: '', stderr: scrubLocal(err?.message || err), timedOut: false });
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const emitLines = (chunk) => {
      if (!onLine) return;
      for (const raw of String(chunk || '').split(/\r?\n/)) {
        const line = scrubLocal(raw).trim();
        if (line) {
          try { onLine(line); } catch {}
        }
      }
    };
    child.stdout?.on('data', (d) => { stdout = (stdout + String(d)).slice(-40000); emitLines(d); });
    child.stderr?.on('data', (d) => { stderr = (stderr + String(d)).slice(-40000); emitLines(d); });
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 3000).unref();
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, code: -1, stdout: scrubLocal(stdout), stderr: scrubLocal(err?.message || err), timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        ok: code === 0 && !timedOut,
        code: code ?? -1,
        stdout: scrubLocal(stdout),
        stderr: scrubLocal(stderr + (timedOut ? `\n[超时终止: ${Math.round(timeoutMs / 1000)}s]` : '')),
        timedOut,
      });
    });
  });
}

let dockerProbeCache = { ts: 0, available: false, version: '', composeAvailable: false };

export async function probeDocker(force = false) {
  if (!force && Date.now() - dockerProbeCache.ts < 5000) return dockerProbeCache;
  const info = await spawnCapture(['docker', 'info', '--format', '{{.ServerVersion}}|{{.MemTotal}}'], { timeoutMs: 4000 });
  const comp = info.ok ? await spawnCapture(['docker', 'compose', 'version', '--short'], { timeoutMs: 4000 }) : { ok: false, stdout: '' };
  const [verRaw = '', memRaw = '0'] = String(info.stdout || '').trim().split('|');
  const memMb = Math.round((Number(memRaw) || 0) / (1024 * 1024));
  dockerProbeCache = {
    ts: Date.now(),
    available: info.ok && Boolean(verRaw.trim()),
    version: verRaw.trim(),
    memMb: memMb > 0 ? memMb : null,
    composeAvailable: comp.ok,
    composeVersion: comp.stdout.trim(),
  };
  return dockerProbeCache;
}

function probeLoopbackHttp(port, healthPath = '/', timeoutMs = 3000) {
  return new Promise((resolve) => {
    const p = Number(port);
    if (!p || p < 1024 || p > 65535) return resolve({ ok: false, status: 0 });
    const req = http.request({
      hostname: '127.0.0.1',
      port: p,
      path: healthPath.startsWith('/') ? healthPath : `/${healthPath}`,
      method: 'GET',
      timeout: timeoutMs,
    }, (res) => {
      res.resume();
      const status = res.statusCode || 0;
      resolve({ ok: status >= 200 && status < 400, status });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, status: 0 }); });
    req.on('error', () => resolve({ ok: false, status: 0 }));
    req.end();
  });
}

async function waitSurfaceHealthy(port, healthPath = '/', maxWaitMs = 90000) {
  const deadline = Date.now() + maxWaitMs;
  let last = { ok: false, status: 0 };
  while (Date.now() < deadline) {
    last = await probeLoopbackHttp(port, healthPath, 3000);
    if (last.ok) return last;
    await new Promise((r) => setTimeout(r, 1500));
  }
  return last;
}

export function validateSandboxManifest(raw) {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'manifest 必须是 JSON 对象' };
  const mode = String(raw.mode || 'docker');
  if (!['docker', 'host', 'legacy-boriq'].includes(mode)) {
    return { ok: false, error: `非法 mode: ${mode}` };
  }
  const surfaces = Array.isArray(raw.surfaces) ? raw.surfaces : [];
  if (!surfaces.length) return { ok: false, error: 'manifest.surfaces 不能为空' };

  const cleanSurfaces = [];
  const seenIds = new Set();
  for (const s of surfaces) {
    const id = String(s?.id || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    const kind = ['web', 'api_cli', 'native_app'].includes(s?.kind) ? s.kind : 'web';
    const port = Number(s?.port || 0);
    if (kind === 'web' && (!port || port < 1024 || port > 65535)) {
      return { ok: false, error: `web surface "${id}" 必须声明有效的本机映射端口 port (1024-65535)` };
    }
    const routes = Array.isArray(s?.routes)
      ? s.routes
        .filter((r) => r?.prefix && Number(r?.port) >= 1024 && Number(r?.port) <= 65535)
        .map((r) => ({
          prefix: String(r.prefix).startsWith('/') ? String(r.prefix) : `/${r.prefix}`,
          service: String(r.service || ''),
          port: Number(r.port),
          stripPrefix: Boolean(r.stripPrefix),
        }))
      : [];
    const checks = Array.isArray(s?.checks)
      ? s.checks
        .filter((c) => c?.id && Array.isArray(c?.argv) && c.argv.length > 0)
        .map((c) => ({
          id: String(c.id),
          label: String(c.label || c.id),
          argv: c.argv.map(String),
        }))
      : [];
    cleanSurfaces.push({
      id,
      label: String(s?.label || id),
      kind,
      service: String(s?.service || ''),
      port: port || null,
      entry: String(s?.entry || '/'),
      healthPath: String(s?.healthPath || '/'),
      authProbe: s?.authProbe && typeof s.authProbe === 'object' ? s.authProbe : null,
      routes,
      checks,
      buildCmd: Array.isArray(s?.buildCmd) ? s.buildCmd.map(String) : null,
      artifactPath: String(s?.artifactPath || ''),
    });
  }
  if (!cleanSurfaces.length) return { ok: false, error: 'manifest.surfaces 缺少有效条目' };

  const cleanCmd = (c) => (Array.isArray(c) && c.length > 0 && c.every((x) => typeof x === 'string') ? c : null);
  const upCmd = cleanCmd(raw.upCmd);
  if (mode === 'docker' && !upCmd && !raw.composeFile) {
    return { ok: false, error: 'docker 模式必须提供 composeFile 或 upCmd' };
  }

  const requiredSecrets = Array.isArray(raw.requiredSecrets)
    ? raw.requiredSecrets
      .filter((x) => x?.key && /^[A-Z][A-Z0-9_]{0,63}$/.test(String(x.key).trim().toUpperCase()))
      .map((x) => ({
        key: String(x.key).trim().toUpperCase(),
        label: String(x.label || x.key),
        kind: String(x.kind || (/pass|secret|key|token|url|dsn/i.test(String(x.key)) ? 'secret' : 'account')),
        required: x.required !== false,
        hint: String(x.hint || x.defaultHint || ''),
        services: Array.isArray(x.services) ? x.services.map(String) : [],
      }))
    : [];

  return {
    ok: true,
    manifest: {
      schemaVersion: 1,
      mode,
      summary: String(raw.summary || ''),
      composeFile: String(raw.composeFile || '.engr/sandbox/docker-compose.yml'),
      upCmd: upCmd || ['docker', 'compose', '-f', 'docker-compose.yml', 'up', '-d', '--build'],
      downCmd: cleanCmd(raw.downCmd) || ['docker', 'compose', '-f', 'docker-compose.yml', 'down'],
      rebuildCmd: cleanCmd(raw.rebuildCmd) || ['docker', 'compose', '-f', 'docker-compose.yml', 'up', '-d', '--build', '--force-recreate'],
      resetDataCmd: cleanCmd(raw.resetDataCmd),
      worktreeMount: Array.isArray(raw.worktreeMount) ? raw.worktreeMount : [],
      requiredSecrets,
      surfaces: cleanSurfaces,
      snapshot: {
        strategy: ['adapter', 'http_replay', 'none'].includes(raw.snapshot?.strategy) ? raw.snapshot.strategy : 'http_replay',
        exportCmd: cleanCmd(raw.snapshot?.exportCmd),
        importCmd: cleanCmd(raw.snapshot?.importCmd),
      },
      generatedAt: String(raw.generatedAt || new Date().toISOString()),
    },
  };
}

export function createSandboxEngine({
  projectsDataDir,
  loadProjectBundle,
  saveProjectBundle,
  runDshHeadless,
  runGit,
  recordUserOp,
  pushStackLog,
}) {
  const jobs = new Map(); // jobId -> JobState
  const activeJobByPid = new Map(); // pid -> jobId
  const runtimeStateByPid = new Map(); // pid -> { phase, instanceId, error, startedAt, versions, surfaceHealth }

  function projectEngrDir(pid) {
    return path.join(projectsDataDir, pid, '.engr');
  }
  function sandboxDir(pid) {
    return path.join(projectEngrDir(pid), 'sandbox');
  }
  function manifestPath(pid) {
    return path.join(projectEngrDir(pid), 'sandbox-manifest.json');
  }

  function readManifest(pid) {
    const p = manifestPath(pid);
    if (!fs.existsSync(p)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      const v = validateSandboxManifest(parsed);
      return v.ok ? v.manifest : { _invalid: true, _error: v.error, raw: parsed };
    } catch (err) {
      return { _invalid: true, _error: String(err?.message || err) };
    }
  }

  function checkComposeSecurity(pid) {
    const sDir = sandboxDir(pid);
    if (!fs.existsSync(sDir)) return { ok: true };
    for (const fname of fs.readdirSync(sDir)) {
      if (!/\.ya?ml$/i.test(fname)) continue;
      try {
        const text = fs.readFileSync(path.join(sDir, fname), 'utf8');
        if (/privileged\s*:\s*true/i.test(text)) {
          return { ok: false, error: `${fname} 禁止使用 privileged: true` };
        }
        if (/docker\.sock/i.test(text)) {
          return { ok: false, error: `${fname} 禁止挂载 docker.sock` };
        }
      } catch {}
    }
    return { ok: true };
  }

  async function resolveActiveWorktreeInfo(bundle, targetChangeId = '') {
    const repos = Array.isArray(bundle?.repos) ? bundle.repos : [];
    const primaryRepo = repos[0];
    if (!primaryRepo) {
      return {
        repoPath: '', worktreePath: '', branch: '', sha: '', repoName: '',
        repoWorktrees: [], changedRepos: [], workspaceRoot: '', changeId: '', availableTargets: [],
      };
    }
    const allCards = (bundle?.kanban?.cards || []).filter((c) => !c.archived);
    const activeChanges = (bundle?.changes || []).filter((c) => !c.archived);
    const cleanTargetChgId = (targetChangeId && targetChangeId !== '__general__' && targetChangeId !== '__skill__')
      ? String(targetChangeId).trim()
      : '';

    const cardsForChange = (chgId) => {
      if (!chgId) return allCards;
      const chg = activeChanges.find((c) => c.id === chgId);
      const linked = new Set(chg?.linkedTaskIds || []);
      const matched = allCards.filter((c) => c.changeId === chgId || linked.has(c.id));
      return matched.length ? matched : allCards;
    };

    const pickCards = cleanTargetChgId ? cardsForChange(cleanTargetChgId) : allCards;
    // Sort cards newest-first by worktree mtime / createdAt so latest card wins when unspecified
    const orderedCards = [...pickCards].sort((a, b) => {
      const ma = (a.worktreePath && fs.existsSync(a.worktreePath)) ? (fs.statSync(a.worktreePath).mtimeMs || 0) : 0;
      const mb = (b.worktreePath && fs.existsSync(b.worktreePath)) ? (fs.statSync(b.worktreePath).mtimeMs || 0) : 0;
      return mb - ma;
    });

    // Map EVERY repo in multi-repo projects to its active worktree (scoped to targetChangeId if requested!)
    const repoWorktrees = [];
    const changedRepos = [];
    let resolvedChangeId = cleanTargetChgId;
    for (const r of repos) {
      let wtPath = '';
      let taskId = '';
      let cardChgId = '';
      for (const c of orderedCards) {
        const subWt = (c.repoWorktrees || []).find((w) => w.repoId === r.id && w.worktreePath && fs.existsSync(w.worktreePath));
        if (subWt) { wtPath = subWt.worktreePath; taskId = c.id; cardChgId = c.changeId || ''; break; }
        if (c.repoId === r.id && c.worktreePath && fs.existsSync(c.worktreePath)) { wtPath = c.worktreePath; taskId = c.id; cardChgId = c.changeId || ''; break; }
      }
      if (!resolvedChangeId && cardChgId) resolvedChangeId = cardChgId;
      const effectivePath = wtPath || r.path || '';
      const usingWorktree = Boolean(wtPath && wtPath !== r.path);
      if (usingWorktree) changedRepos.push(r.name);
      repoWorktrees.push({
        repoId: r.id,
        repoName: r.name,
        envKey: envKeyForRepo(r.name),
        repoPath: r.path || '',
        worktreePath: effectivePath,
        usingWorktree,
        taskId,
        changeId: cardChgId || resolvedChangeId,
      });
    }

    const primaryEntry = repoWorktrees.find((w) => w.usingWorktree) || repoWorktrees[0];
    const targetPath = primaryEntry?.worktreePath || primaryRepo.path;
    let branch = primaryRepo.branch || '';
    let sha = '';
    let treeFingerprint = '';
    if (targetPath && typeof runGit === 'function') {
      const b = await runGit(targetPath, ['rev-parse', '--abbrev-ref', 'HEAD'], 5000).catch(() => ({ ok: false }));
      if (b.ok) branch = b.stdout.trim();
      const s = await runGit(targetPath, ['rev-parse', '--short=8', 'HEAD'], 5000).catch(() => ({ ok: false }));
      if (s.ok) sha = s.stdout.trim();
      const st = await runGit(targetPath, ['status', '--porcelain'], 5000).catch(() => ({ ok: false }));
      const diffStat = await runGit(targetPath, ['diff', '--stat'], 5000).catch(() => ({ ok: false }));
      const rawFp = `${targetPath}\n${sha}\n${st.ok ? st.stdout : ''}\n${diffStat.ok ? diffStat.stdout : ''}`;
      treeFingerprint = crypto.createHash('sha1').update(rawFp).digest('hex').slice(0, 10);
    }

    // Build list of all switchable per-change Worktree targets for UI selector
    const availableTargets = [];
    for (const chg of activeChanges.slice(0, 12)) {
      const chgCards = cardsForChange(chg.id);
      const wtCard = chgCards.find((c) => c.worktreePath && fs.existsSync(c.worktreePath))
        || chgCards.find((c) => (c.repoWorktrees || []).some((w) => w.worktreePath && fs.existsSync(w.worktreePath)));
      const wtP = wtCard?.worktreePath || (wtCard?.repoWorktrees || []).find((w) => w.worktreePath && fs.existsSync(w.worktreePath))?.worktreePath || '';
      if (!wtP) continue;
      let tBranch = wtCard?.integrationBranch || wtCard?.branch || '';
      let tSha = '';
      if (typeof runGit === 'function') {
        const tb = await runGit(wtP, ['rev-parse', '--abbrev-ref', 'HEAD'], 3000).catch(() => ({ ok: false }));
        if (tb.ok) tBranch = tb.stdout.trim();
        const ts = await runGit(wtP, ['rev-parse', '--short=8', 'HEAD'], 3000).catch(() => ({ ok: false }));
        if (ts.ok) tSha = ts.stdout.trim();
      }
      availableTargets.push({
        changeId: chg.id,
        title: chg.title || chg.id,
        taskId: wtCard?.id || '',
        branch: tBranch,
        sha: tSha,
      });
    }

    const workspaceRoot = primaryRepo.path ? path.dirname(primaryRepo.path) : '';
    return {
      repoId: primaryEntry?.repoId || primaryRepo.id,
      repoName: primaryEntry?.repoName || primaryRepo.name,
      repoPath: primaryEntry?.repoPath || primaryRepo.path,
      worktreePath: targetPath,
      usingWorktree: Boolean(primaryEntry?.usingWorktree),
      taskId: primaryEntry?.taskId || '',
      changeId: resolvedChangeId || '',
      branch,
      sha,
      treeFingerprint,
      workspaceRoot,
      repoWorktrees,
      changedRepos,
      availableTargets,
    };
  }

  async function registerSurfacesWithGateway(pid, manifest, wtInfo, instanceId) {
    const registered = [];
    for (const sf of (manifest.surfaces || [])) {
      if (sf.kind !== 'web' || !sf.port) continue;
      const payload = {
        projectId: pid,
        surfaceId: sf.id,
        label: sf.label,
        kind: sf.kind,
        upstreamUrl: `http://127.0.0.1:${sf.port}`,
        entry: sf.entry || '/',
        healthPath: sf.healthPath || '/',
        routes: (sf.routes || []).map((r) => ({
          prefix: r.prefix,
          upstreamUrl: `http://127.0.0.1:${r.port}`,
          stripPrefix: Boolean(r.stripPrefix),
        })),
        sha: wtInfo.sha || '',
        branch: wtInfo.branch || '',
        instanceId,
      };
      const r = await fetch(`${GATEWAY_BASE}/api/internal/sandbox/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000),
      });
      if (!r.ok) {
        throw new Error(`注册同源反代 /s/${pid}/${sf.id}/ 失败 (HTTP ${r.status})`);
      }
      registered.push(payload);
    }
    return registered;
  }

  async function unregisterProjectOnGateway(pid) {
    try {
      await fetch(`${GATEWAY_BASE}/api/internal/sandbox/unregister`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: pid }),
        signal: AbortSignal.timeout(3000),
      });
    } catch {}
  }

  function buildVerifySurfacesFromManifest(pid, manifest) {
    if (!manifest || manifest._invalid) return [];
    return (manifest.surfaces || []).map((sf) => {
      const entry = sf.entry && sf.entry !== '/' ? sf.entry : '/';
      const mountUrl = sf.kind === 'web'
        ? `/s/${pid}/${sf.id}${entry.startsWith('/') ? entry : `/${entry}`}`
        : '';
      return {
        id: `sb-${sf.id}`,
        sandboxSurfaceId: sf.id,
        kind: sf.kind,
        surfaceKey: sf.id,
        label: sf.label,
        sub: sf.kind === 'web'
          ? `Docker 沙箱 :${sf.port} → 同源反代`
          : sf.kind === 'api_cli'
            ? `无前端接口/CLI 实测面${sf.port ? ` (:${sf.port})` : ''}`
            : `本地应用 (${sf.artifactPath || 'native'})`,
        badge: manifest.mode === 'docker' ? 'DOCKER SANDBOX' : 'HOST SANDBOX',
        sourceMode: 'sandbox',
        device: 'desktop',
        url: mountUrl,
        externalUrl: sf.port ? `http://127.0.0.1:${sf.port}${entry}` : '',
        port: sf.port,
        healthPath: sf.healthPath || '/',
        checks: sf.checks || [],
        routes: sf.routes || [],
        authProbe: sf.authProbe || null,
      };
    });
  }

  async function buildSubprocessEnv(pid, manifest, wtInfo) {
    const { env: secretEnv, secretValues, filePath: envFilePath } = loadProjectSecretsForRuntime(pid, manifest.requiredSecrets || []);
    const primaryWeb = (manifest.surfaces || []).find((s) => s.kind === 'web') || manifest.surfaces?.[0];
    const basePath = primaryWeb ? `/s/${pid}/${primaryWeb.id}/` : `/s/${pid}/main/`;
    const perRepoEnv = {};
    for (const rw of (wtInfo.repoWorktrees || [])) {
      if (rw.envKey && rw.worktreePath) perRepoEnv[rw.envKey] = rw.worktreePath;
    }
    const basePort = deterministicBasePort(pid);
    const controlledDbUrl = `postgresql://postgres:engr_local@127.0.0.1:${basePort + 5}/engr_sandbox`;
    const env = {
      ...process.env,
      ...secretEnv,
      ...perRepoEnv,
      COMPOSE_PROJECT_NAME: composeProjectName(pid),
      ENGR_PROJECT_ID: pid,
      ENGR_WORKSPACE_ROOT: wtInfo.workspaceRoot || '',
      ENGR_REPO_PATH: wtInfo.repoPath || '',
      ENGR_WORKTREE_PATH: wtInfo.worktreePath || wtInfo.repoPath || '',
      ENGR_CHANGED_REPOS: (wtInfo.changedRepos || []).join(','),
      ENGR_CONTROLLED_DB_URL: secretEnv.ENGR_CONTROLLED_DB_URL || controlledDbUrl,
      ENGR_BASE_PATH: basePath,
      ENGR_SECRETS_FILE: fs.existsSync(envFilePath) ? envFilePath : '',
    };
    delete env.DEEPSEEK_API_KEY;
    delete env.DATABASE_URL_APP;
    return { env, secretValues, envFilePath };
  }

  async function executeUpOrRebuild({ pid, bundle, mode = 'up', targetChangeId = '', pushProgress }) {
    const manifest = readManifest(pid);
    if (!manifest || manifest._invalid) {
      throw new Error(manifest?._error || '尚未生成 .engr/sandbox-manifest.json，请先点击「🐳 DSH 搭建沙箱」');
    }
    const secCheck = checkComposeSecurity(pid);
    if (!secCheck.ok) throw new Error(secCheck.error);

    ensureProjectSecretsTemplate(pid, manifest.requiredSecrets || []);
    const secStatus = getProjectSecretsStatus(pid, manifest.requiredSecrets || []);
    if (!secStatus.ready) {
      const err = new Error(`缺少必填沙箱凭据：${secStatus.missingKeys.join(', ')}，请先填写或打开本地凭据文件`);
      err.code = 'MISSING_SECRETS';
      err.status = 409;
      err.missingKeys = secStatus.missingKeys;
      runtimeStateByPid.set(pid, { phase: 'needs_secrets', error: err.message, updatedAt: new Date().toISOString() });
      throw err;
    }

    if (manifest.mode === 'docker') {
      const dk = await probeDocker(true);
      if (!dk.available) {
        throw new Error('Docker 守护进程未运行，请先打开 Docker Desktop 后重试');
      }
    }

    const wtInfo = await resolveActiveWorktreeInfo(bundle, targetChangeId);
    const { env: baseEnv, secretValues, envFilePath } = await buildSubprocessEnv(pid, manifest, wtInfo);
    const env = { ...baseEnv, BUILDKIT_PROGRESS: 'plain' };
    const cwd = sandboxDir(pid);
    fs.mkdirSync(cwd, { recursive: true });

    let argv = [...(mode === 'rebuild' ? manifest.rebuildCmd : manifest.upCmd)];
    // Inject --env-file for docker compose if secrets file exists and not already specified
    if (argv[0] === 'docker' && argv[1] === 'compose' && fs.existsSync(envFilePath) && !argv.includes('--env-file')) {
      argv.splice(2, 0, '--env-file', envFilePath);
    }

    runtimeStateByPid.set(pid, { phase: 'starting', error: '', updatedAt: new Date().toISOString() });
    pushProgress?.(25, mode === 'rebuild' ? '按当前 Worktree 重建 Docker 沙箱…' : '正在拉起 Docker 沙箱容器…');
    pushStackLog?.(pid, 'SANDBOX', 'info', `执行 ${argv.join(' ')} (source=${wtInfo.usingWorktree ? `worktree:${wtInfo.branch}@${wtInfo.sha}` : `repo:${wtInfo.branch}@${wtInfo.sha}`})`);

    let buildStepPct = 30;
    const res = await spawnCapture(argv, {
      cwd,
      env,
      timeoutMs: 420000,
      secretValues,
      onLine: (line) => {
        if (/^#\d+\s+\[/.test(line) || /\b(Creating|Starting|Started|Running|Built|Healthy)\b/i.test(line)) {
          buildStepPct = Math.min(70, buildStepPct + 2);
          pushProgress?.(buildStepPct, `Docker: ${line.replace(/^#\d+\s+/, '').slice(0, 96)}`);
        }
      },
    });
    if (!res.ok) {
      const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
      const tail = (combined || '启动命令失败').slice(-6000);
      runtimeStateByPid.set(pid, { phase: 'failed', error: tail, updatedAt: new Date().toISOString() });
      pushStackLog?.(pid, 'SANDBOX', 'error', `沙箱启动失败 (exit=${res.code})：${tail.slice(-400)}`);
      throw new Error(`沙箱启动失败 (exit=${res.code})：${tail.slice(-480)}`);
    }

    // Probe health of all web & port-bearing api_cli surfaces
    pushProgress?.(72, '容器已启动，正在等待服务健康探活 (HTTP 200)…');
    const surfaceHealth = {};
    for (const sf of (manifest.surfaces || [])) {
      if (!sf.port) continue;
      const h = await waitSurfaceHealthy(sf.port, sf.healthPath || '/', 90000);
      surfaceHealth[sf.id] = h;
      if (!h.ok) {
        const logsRes = await collectSandboxLogs(pid, manifest, env, secretValues);
        const msg = `服务 ${sf.label} (127.0.0.1:${sf.port}${sf.healthPath || '/'}) 90s 内探活失败 (HTTP ${h.status || 'unreachable'})`;
        runtimeStateByPid.set(pid, { phase: 'failed', error: `${msg}\n${logsRes.slice(-500)}`, updatedAt: new Date().toISOString() });
        throw new Error(msg);
      }
    }

    // Register same-origin reverse proxy on :4230
    pushProgress?.(90, '探活通过，正在挂载 :4230 同源反代入口…');
    const instanceId = `sb-${Date.now().toString(36)}`;
    await registerSurfacesWithGateway(pid, manifest, wtInfo, instanceId);

    // Refresh bundle.verifySurfaces with manifest surfaces
    bundle.verifySurfaces = buildVerifySurfacesFromManifest(pid, manifest);
    await saveProjectBundle(bundle);

    const deployedVersions = [{
      repoId: wtInfo.repoId,
      repoName: wtInfo.repoName,
      branch: wtInfo.branch,
      sha: wtInfo.sha,
      treeFingerprint: wtInfo.treeFingerprint || '',
      worktreePath: wtInfo.worktreePath || '',
      usingWorktree: wtInfo.usingWorktree,
      taskId: wtInfo.taskId,
      changeId: wtInfo.changeId || targetChangeId || '',
    }];
    const rtState = {
      phase: 'ready',
      instanceId,
      error: '',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      surfaceHealth,
      targetChangeId: wtInfo.changeId || targetChangeId || '',
      versions: deployedVersions,
    };
    runtimeStateByPid.set(pid, rtState);
    try {
      const metaPath = path.join(sandboxDir(pid), 'runtime-meta.json');
      fs.writeFileSync(metaPath, JSON.stringify({
        instanceId,
        startedAt: rtState.startedAt,
        targetChangeId: rtState.targetChangeId,
        versions: deployedVersions,
      }, null, 2), 'utf8');
    } catch {}
    pushProgress?.(100, 'Docker 沙箱已就绪并同源挂载到 04 验收');
    recordUserOp?.(bundle, `SANDBOX ${mode.toUpperCase()} READY (${manifest.surfaces.length} surfaces, ${wtInfo.branch}@${wtInfo.sha})`);
    return {
      ok: true,
      instanceId,
      manifest,
      versions: deployedVersions,
      surfaceHealth,
      project: bundle,
    };
  }

  async function collectSandboxLogs(pid, manifest, env, secretValues = []) {
    const cwd = sandboxDir(pid);
    if (!fs.existsSync(cwd)) return '';
    if (manifest?.mode === 'docker') {
      const r = await spawnCapture(['docker', 'compose', '-f', 'docker-compose.yml', 'logs', '--tail=80', '--no-color'], {
        cwd,
        env,
        timeoutMs: 12000,
        secretValues,
      });
      return `${r.stdout}\n${r.stderr}`.trim().slice(-4000);
    }
    return '';
  }

  async function executeBootstrap({ pid, bundle, pushProgress }) {
    const dk = await probeDocker(true);
    const sDir = sandboxDir(pid);
    fs.mkdirSync(sDir, { recursive: true });
    const wtInfo = await resolveActiveWorktreeInfo(bundle);
    const basePort = deterministicBasePort(pid);
    const reposList = (bundle.repos || []).map((r) => `- ${r.name} (${r.path}, branch=${r.branch || 'main'}, stack=${(r.stack || []).join('/')})`).join('\n');
    const primaryRepoPath = wtInfo.repoPath || bundle.repos?.[0]?.path || '';
    const projectRoot = primaryRepoPath ? path.dirname(primaryRepoPath) : '';

    pushProgress?.(15, '唤醒 DSH (1214) 分析仓库并设计 Docker 沙箱与凭据清单…');

    const isMultiRepo = (bundle.repos || []).length > 3;
    const dockerMemHint = dk.memMb ? `${Math.round(dk.memMb / 1024 * 10) / 10} GB (${dk.memMb} MB)` : '未知';
    const perRepoEnvHint = (wtInfo.repoWorktrees || [])
      .slice(0, 12)
      .map((rw) => `  - ${rw.envKey}=${rw.worktreePath}${rw.usingWorktree ? ' [活跃Worktree]' : ''}`)
      .join('\n');
    const multiRepoGuidance = isMultiRepo ? [
      `## 【多仓微服务混合隔离架构硬约束 — 严禁 OOM！】`,
      `- 本项目共有 ${(bundle.repos || []).length} 个仓库，但本机 Docker 可用内存仅 **${dockerMemHint}**！`,
      `- 绝对禁止一次性启动全部微服务！必须遵循 **「改谁启谁，其余借壳，写库强隔离」** 原则：`,
      `  1. 编排 1 个轻量 \`nginx:alpine\` 统一入口网关托管本地构建的改动前端静态产物，并把未改动前端与后端 API 透传到远端测试环境（由凭据 \`REMOTE_UPSTREAM_URL\` 提供）；**务必在 nginx 中配置 \`resolver 127.0.0.11 valid=5s ipv6=off;\` 并通过变量 \`set $remote_upstream "${REMOTE_UPSTREAM_URL}"; proxy_pass $remote_upstream;\` 动态解析域名**，防止 macOS 本地代理 Fake-IP 轮换后出现 502 Bad Gateway；`,
      `  2. **多前端全端面识别铁律（极其重要）**：必须扫描仓库列表中的所有前端应用（如管理后台 admin、C 端商城/小程序 mall/miniapp、门店端 store、供应商端 supplier 等），在 \`manifest.surfaces[]\` 中为**每一个前端端面分别登记独立的 web surface**（用不同的 \`id\` 与本机端口 \`${basePort}\`, \`${basePort + 1}\`, \`${basePort + 2}\`, \`${basePort + 3}\` 映射到同一个 \`nginx:alpine\` 容器内的多个 \`server { listen ... }\` 块）。有活跃 Worktree 改动的前端用本地构建产物托管；未改动的前端直接由对应 nginx 端口同源透传到 \`\${REMOTE_UPSTREAM_URL}\`（设好对应 \`entry\` 与 \`healthPath\`，零额外构建耗时且零内存开销），确保 04 验收可以跨端切换全链路实测！`,
      `  3. 如需本地运行改动的后端微服务，**只起本次有活跃 Worktree 改动的 1～2 个仓**（JVM 限 \`-Xmx512m\`），并通过 \`SPRING_DATASOURCE_URL\` 强行指向 compose 内独立的轻量 \`postgres:16-alpine\` 受控数据库容器（约 80MB 内存，绝不直连远端测试库！）；`,
      `  4. 每个仓的源码路径都通过按仓环境变量传入（例如：\n${perRepoEnvHint}\n     ），这样 03 落地改完任意仓 Worktree 后一键 rebuild 即可生效；`,
      `  5. \`requiredSecrets\` 必须主动声明 \`REMOTE_UPSTREAM_URL\`（远端测试环境地址，如 https://test.boriq.cn）、各主要端面测试账密，以及可选的 \`REMOTE_RO_DATABASE_URL\`（用于一键拉取脱敏基线子集）。`,
    ].join('\n') : '';

    const prompt = [
      `你是 ReinLab ENGR 工程台的「通用测试沙箱架构师（DSH 1214）」。你的任务是为刚导入的新项目在隔离目录中搭建一套可一键启动、可挂载 Worktree 重编、可被 04 验收台同源反代接管的 Docker 本地测试环境。`,
      ``,
      `## 项目信息`,
      `- Project ID: ${pid}`,
      `- Project Name: ${bundle.name}`,
      `- 仓库列表（你拥有只读视野，严禁直接修改用户主仓库文件！）：\n${reposList}`,
      `- 沙箱配置输出目录（只写入这里）：${sDir}`,
      `- 清单文件输出路径（必须写入有效 JSON）：${manifestPath(pid)}`,
      `- 为本项目分配的专用本机端口段：${basePort} ~ ${basePort + 8}（主 Web 入口建议映射 127.0.0.1:${basePort}，本地受控 Postgres 可映射 127.0.0.1:${basePort + 5}）`,
      `- 当前 Docker 状态：${dk.available ? `Docker ${dk.version} + Compose ${dk.composeVersion} 在线，可用内存 ${dockerMemHint}（请务必生成 mode="docker"）` : 'Docker 未运行（请优先生成 docker 配置或 host 兜底）'}`,
      multiRepoGuidance ? `\n${multiRepoGuidance}` : '',
      ``,
      `## 你必须完成的 4 件事（自由发挥最简洁稳妥的方案）`,
      `1. **深度分析仓库**：读取仓库的 package.json、vite.config.*、Dockerfile、pyproject.toml、requirements.txt、pom.xml、.env.example、README 等，弄清它有哪些前端/后端服务、如何构建、监听什么端口、依赖什么环境变量或账号密码。`,
      `2. **主动识别凭据 (\`requiredSecrets[]\`)**：如果项目需要管理员账密、数据库连接串或第三方 API Key，全部列出到 manifest 的 \`requiredSecrets\` 数组中（含 \`key\`, \`label\`, \`kind\`, \`required\`, \`hint\`, \`services\`）。注意：如果页面本身不需要外部 API Key 也能正常打开与交互测试（例如纯前端界面/本地种子库/mock API），对应第三方 Key 请设为 \`required: false\`，这样用户不填外部 Key 也能先跑通全链路！`,
      `3. **编写 \`${sDir}/docker-compose.yml\` 与 \`Dockerfile\`**（严禁使用 privileged: true 或挂载 docker.sock）：`,
      `   - 源码目录必须通过环境变量 \`\${ENGR_WORKTREE_PATH:-${primaryRepoPath}}\` 传入（作为 build context 或 volume 挂载），这样 03 落地改完 Worktree 代码后一键 rebuild 即可生效！`,
      `   - 对前端 Vite/React/Vue SPA：优先用轻快的多阶段构建（\`node:20-alpine\` 或已有依赖构建静态产物 + \`nginx:alpine\` 托管 SPA，或预览服务），并注意：\n     * 若 Vite 支持 \`--base=\${ENGR_BASE_PATH:-/}\` 或在 build 时注入 \`ENGR_BASE_PATH\`，优先使用它；即使不改源码，ENGR 网关也会在 \`/s/${pid}/<surfaceId>/\` 帮静态 HTML/CSS 做同源重写，只要容器内 \`127.0.0.1:${basePort}\` 能 200 返回 \`index.html\` 与静态资源即可！\n     * 若前端打包后输出不在 \`dist/\`（例如输出到 \`py-src/.../static\` 或 \`build/\`），请在 Dockerfile 里明确拷到 nginx 根目录 \`/usr/share/nginx/html\`，别假设一定是 \`dist/\`！\n     * 若仓库带后端（Python/Node/Java）且需要跑起来给前端供 API，可以在 compose 里一起起或用 nginx 静态 + 轻量后端/种子服务；尽量让构建快速稳定（<2分钟，国内网络可用常规镜像或合理缓存，避免安装巨型 GPU/ML 包）。`,
      `   - 端口绑定必须明确写 \`"127.0.0.1:${basePort}:<containerPort>"\`。`,
      `4. **写入严格符合契约的 \`${manifestPath(pid)}\`**（禁止任何真实密钥值）：`,
      `\`\`\`json`,
      `{`,
      `  "schemaVersion": 1,`,
      `  "mode": "docker",`,
      `  "summary": "一句话说明沙箱里起了哪些服务与端口",`,
      `  "composeFile": "docker-compose.yml",`,
      `  "upCmd": ["docker", "compose", "-f", "docker-compose.yml", "up", "-d", "--build"],`,
      `  "downCmd": ["docker", "compose", "-f", "docker-compose.yml", "down"],`,
      `  "rebuildCmd": ["docker", "compose", "-f", "docker-compose.yml", "up", "-d", "--build", "--force-recreate"],`,
      `  "resetDataCmd": null,`,
      `  "requiredSecrets": [`,
      `    { "key": "EXAMPLE_KEY", "label": "中文说明", "kind": "secret", "required": false, "hint": "不填则用内置演示模式", "services": ["web"] }`,
      `  ],`,
      `  "surfaces": [`,
      `    {`,
      `      "id": "main",`,
      `      "label": "应用主界面",`,
      `      "kind": "web",`,
      `      "service": "web",`,
      `      "port": ${basePort},`,
      `      "entry": "/",`,
      `      "healthPath": "/",`,
      `      "routes": []`,
      `    }`,
      `  ],`,
      `  "snapshot": { "strategy": "http_replay" }`,
      `}`,
      `\`\`\``,
      ``,
      `注意：写完 \`${sDir}/docker-compose.yml\`、\`Dockerfile\` 和 \`${manifestPath(pid)}\` 后即可立刻结束，不要自己运行 \`docker compose up\`（由 ENGR 引擎负责生成凭据模板并执行启动与健康探活）。最后用 1 句话总结生成的服务与凭据清单。`,
    ].join('\n');

    const extraAddDirs = [projectEngrDir(pid), ...(bundle.repos || []).map((r) => r.path).filter(Boolean)];
    const dshRes = await runDshHeadless({
      cwd: sDir,
      prompt,
      permissionMode: 'workspace-write',
      reasoningEffort: 'high',
      extraAddDirs,
      idleTimeoutMs: 240000,
      maxWallMs: 600000,
      onEvent: (ev) => {
        if (ev.type === 'tool_call') {
          const inp = ev.input || {};
          const t = String(inp.file_path || inp.path || inp.description || ev.tool || '').split('/').slice(-2).join('/').slice(0, 40);
          pushProgress?.(40, `DSH 正在分析与生成沙箱配置 (${t})…`);
        }
      },
    });

    if (!dshRes.ok) {
      throw new Error(`DSH 搭建沙箱配置失败 (exit=${dshRes.code})：${String(dshRes.stderr || dshRes.stdout || '').slice(-320)}`);
    }

    const manifest = readManifest(pid);
    if (!manifest || manifest._invalid) {
      throw new Error(`DSH 未产出有效的 sandbox-manifest.json：${manifest?._error || '文件不存在'}`);
    }

    // Scaffold local 0600 secrets file (~/.config/reinlab/projects/<pid>.env)
    ensureProjectSecretsTemplate(pid, manifest.requiredSecrets || []);
    const secStatus = getProjectSecretsStatus(pid, manifest.requiredSecrets || []);

    // Persist discovered surfaces immediately even if secrets still need user input
    bundle.verifySurfaces = buildVerifySurfacesFromManifest(pid, manifest);
    await saveProjectBundle(bundle);

    if (!secStatus.ready) {
      runtimeStateByPid.set(pid, {
        phase: 'needs_secrets',
        error: '',
        updatedAt: new Date().toISOString(),
      });
      pushProgress?.(100, `沙箱配置已生成！需填写 ${secStatus.missingKeys.length} 项必填凭据后启动`);
      return {
        ok: true,
        needsSecrets: true,
        manifest,
        secrets: secStatus,
        project: bundle,
      };
    }

    // All required secrets satisfied -> immediately boot Docker sandbox!
    pushProgress?.(55, '沙箱配置与凭据就绪，正在自动拉起 Docker 容器…');
    return executeUpOrRebuild({ pid, bundle, mode: 'up', pushProgress });
  }

  async function executeHeal({ pid, bundle, note = '', pushProgress }) {
    const manifest = readManifest(pid);
    const sDir = sandboxDir(pid);
    const wtInfo = await resolveActiveWorktreeInfo(bundle);
    const { env, secretValues } = manifest && !manifest._invalid
      ? await buildSubprocessEnv(pid, manifest, wtInfo)
      : { env: process.env, secretValues: [] };
    const logs = await collectSandboxLogs(pid, manifest, env, secretValues);
    const prevErr = runtimeStateByPid.get(pid)?.error || '';

    pushProgress?.(20, '收集容器日志，唤醒 DSH 自动诊断修复沙箱…');
    const prompt = [
      `项目 ${bundle.name} (${pid}) 的 Docker 测试沙箱启动或运行异常，请你直接检查并修复 ${sDir} 下的配置文件与 ${manifestPath(pid)}。`,
      note ? `用户补充说明：${note}` : '',
      prevErr ? `最近报错（plain 构建日志尾部）：\n${prevErr.slice(-4500)}` : '',
      logs ? `容器日志 (tail 80)：\n${logs.slice(-2500)}` : '',
      `要求：只修改 ${sDir} 和 ${manifestPath(pid)}，不要修改用户源码仓库；不要自己运行耗时的 docker build 或 docker compose up（你改完配置保存后立即结束，ENGR 引擎会立刻统一执行构建并实时回传日志），改完用 1 句话总结修法。`,
    ].filter(Boolean).join('\n\n');

    const extraAddDirs = [projectEngrDir(pid), ...(bundle.repos || []).map((r) => r.path).filter(Boolean)];
    let healPct = 22;
    const dshRes = await runDshHeadless({
      cwd: sDir,
      prompt,
      permissionMode: 'workspace-write',
      reasoningEffort: 'high',
      extraAddDirs,
      idleTimeoutMs: 240000,
      maxWallMs: 600000,
      onEvent: (ev) => {
        if (ev.type === 'tool_call') {
          healPct = Math.min(50, healPct + 2);
          const inp = ev.input || {};
          const t = String(inp.file_path || inp.path || inp.description || ev.tool || '').split('/').slice(-2).join('/').slice(0, 44);
          pushProgress?.(healPct, `DSH 正在诊断并修复沙箱配置 (${t})…`);
        }
      },
    });
    if (!dshRes.ok) {
      throw new Error(`DSH 修复沙箱失败：${String(dshRes.stderr || '').slice(-260)}`);
    }
    pushProgress?.(55, 'DSH 已修复沙箱配置，正在重新构建并拉起容器…');
    return executeUpOrRebuild({ pid, bundle, mode: 'rebuild', pushProgress });
  }

  function startAsyncJob(pid, kind, fn) {
    const existingId = activeJobByPid.get(pid);
    if (existingId) {
      const ex = jobs.get(existingId);
      if (ex && (ex.status === 'queued' || ex.status === 'running')) {
        return { jobId: ex.jobId, status: ex.status, reused: true };
      }
    }
    const jobId = `sbj_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const job = {
      jobId,
      projectId: pid,
      kind,
      status: 'running',
      pct: 5,
      message: '任务已启动…',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: null,
      result: null,
    };
    jobs.set(jobId, job);
    activeJobByPid.set(pid, jobId);

    const pushProgress = (pct, message) => {
      job.pct = Math.max(job.pct, Math.min(99, Number(pct) || job.pct));
      if (message) job.message = String(message).slice(0, 180);
    };

    Promise.resolve()
      .then(() => fn(pushProgress))
      .then((result) => {
        job.status = 'succeeded';
        job.pct = 100;
        job.message = result?.needsSecrets ? '配置完成，等待填写凭据' : '沙箱任务执行成功';
        job.finishedAt = new Date().toISOString();
        job.result = result;
      })
      .catch((err) => {
        job.status = 'failed';
        job.pct = 100;
        job.error = String(err?.message || err).slice(0, 600);
        job.message = job.error;
        job.finishedAt = new Date().toISOString();
      });

    return { jobId, status: 'running', reused: false };
  }

  async function downSandbox({ pid, bundle }) {
    const manifest = readManifest(pid);
    await unregisterProjectOnGateway(pid);
    if (manifest && !manifest._invalid && manifest.downCmd) {
      const wtInfo = await resolveActiveWorktreeInfo(bundle);
      const { env, secretValues } = await buildSubprocessEnv(pid, manifest, wtInfo);
      await spawnCapture(manifest.downCmd, { cwd: sandboxDir(pid), env, timeoutMs: 60000, secretValues });
    }
    runtimeStateByPid.set(pid, { phase: 'stopped', error: '', updatedAt: new Date().toISOString() });
    return { ok: true, phase: 'stopped' };
  }

  async function resetSandboxData({ pid, bundle }) {
    const manifest = readManifest(pid);
    if (!manifest || manifest._invalid) return { ok: false, error: '未找到沙箱清单' };
    if (!manifest.resetDataCmd) {
      return { ok: true, skipped: true, note: '该沙箱未声明 resetDataCmd，仅使用 HTTP 快照还原' };
    }
    const wtInfo = await resolveActiveWorktreeInfo(bundle);
    const { env, secretValues, envFilePath } = await buildSubprocessEnv(pid, manifest, wtInfo);
    const cwd = sandboxDir(pid);
    const res = await spawnCapture(manifest.resetDataCmd, { cwd, env, timeoutMs: 90000, secretValues });
    let restarted = false;
    if (res.ok && manifest.mode === 'docker') {
      const surfaces = (manifest.surfaces || []).filter((s) => s.port);
      const stillHealthy = surfaces.length > 0
        ? (await Promise.all(surfaces.map((s) => probeLoopbackHttp(s.port, s.healthPath || '/', 2000)))).every((h) => h.ok)
        : true;
      if (!stillHealthy) {
        const upNoBuild = (manifest.upCmd || ['docker', 'compose', '-f', 'docker-compose.yml', 'up', '-d'])
          .filter((arg) => arg !== '--build');
        if (upNoBuild[0] === 'docker' && upNoBuild[1] === 'compose' && fs.existsSync(envFilePath) && !upNoBuild.includes('--env-file')) {
          upNoBuild.splice(2, 0, '--env-file', envFilePath);
        }
        const upRes = await spawnCapture(upNoBuild, { cwd, env, timeoutMs: 90000, secretValues });
        restarted = upRes.ok;
        for (const sf of surfaces) {
          await waitSurfaceHealthy(sf.port, sf.healthPath || '/', 45000);
        }
      }
    }
    return { ok: res.ok, restarted, code: res.code, log: (res.stdout || res.stderr || '').slice(-600) };
  }

  async function runApiCliCheck({ pid, bundle, surfaceId, checkId }) {
    const manifest = readManifest(pid);
    if (!manifest || manifest._invalid) return { ok: false, error: '未找到沙箱清单' };
    const sf = (manifest.surfaces || []).find((s) => s.id === surfaceId);
    if (!sf) return { ok: false, error: `未知端面 ${surfaceId}` };
    const chk = (sf.checks || []).find((c) => c.id === checkId);
    if (!chk) return { ok: false, error: `未知检查项 ${checkId}` };
    const wtInfo = await resolveActiveWorktreeInfo(bundle);
    const { env, secretValues } = await buildSubprocessEnv(pid, manifest, wtInfo);
    const t0 = Date.now();
    const res = await spawnCapture(chk.argv, { cwd: sandboxDir(pid), env, timeoutMs: 120000, secretValues });
    return {
      ok: res.ok,
      code: res.code,
      ms: Date.now() - t0,
      stdout: res.stdout.slice(-3000),
      stderr: res.stderr.slice(-1500),
    };
  }

  async function setSandboxMode({ pid, mode }) {
    const bundle = await loadProjectBundle(pid);
    if (!bundle) throw Object.assign(new Error('项目不存在'), { status: 404 });
    const cleanMode = mode === 'docker-hybrid' ? 'docker-hybrid' : 'legacy-boriq';
    bundle.sandboxMode = cleanMode;
    if (cleanMode === 'docker-hybrid') {
      const m = readManifest(pid);
      if (m && !m._invalid) {
        bundle.verifySurfaces = buildVerifySurfacesFromManifest(pid, m);
      }
    }
    await saveProjectBundle(bundle);
    recordUserOp?.(bundle, `SWITCH SANDBOX MODE -> ${cleanMode}`);
    return { ok: true, mode: cleanMode, status: await getSandboxStatus({ pid, bundle }), project: bundle };
  }

  async function collectRecentSandboxLogs({ pid, sinceSec = 25, tail = 45 } = {}) {
    const manifest = readManifest(pid);
    if (!manifest || manifest._invalid || manifest.mode !== 'docker') return '';
    const cwd = sandboxDir(pid);
    if (!fs.existsSync(cwd)) return '';
    try {
      const { secretValues } = loadProjectSecretsForRuntime(pid, manifest.requiredSecrets || []);
      const env = { ...process.env, COMPOSE_PROJECT_NAME: composeProjectName(pid) };
      const r = await spawnCapture(
        ['docker', 'compose', '-f', 'docker-compose.yml', 'logs', `--since=${Math.max(5, Math.min(180, Number(sinceSec) || 25))}s`, `--tail=${Math.max(10, Math.min(120, Number(tail) || 45))}`, '--no-color'],
        { cwd, env, timeoutMs: 4000, secretValues },
      );
      return `${r.stdout || ''}\n${r.stderr || ''}`.trim().slice(-3200);
    } catch {
      return '';
    }
  }

  async function getSandboxStatus({ pid, bundle, targetChangeId = '' }) {
    const legacy = isLegacyBoriqProject(bundle);
    const canSwitchMode = canSwitchLegacyHybridMode(bundle);
    const rt = runtimeStateByPid.get(pid) || null;
    const readPersistedMeta = () => {
      try {
        const metaPath = path.join(sandboxDir(pid), 'runtime-meta.json');
        if (!fs.existsSync(metaPath)) return null;
        return JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      } catch {
        return null;
      }
    };
    const persistedMeta = readPersistedMeta();
    const runningVersions = (rt?.versions && rt.versions.length) ? rt.versions : (Array.isArray(persistedMeta?.versions) ? persistedMeta.versions : []);
    const runningVersion = runningVersions[0] || null;
    const runningChangeId = rt?.targetChangeId || runningVersion?.changeId || persistedMeta?.targetChangeId || '';
    // When no explicit targetChangeId is passed (e.g., status bar poll), compare against the currently deployed change card's own worktree!
    const effectiveTargetCid = (targetChangeId && targetChangeId !== '__general__' && targetChangeId !== '__skill__')
      ? String(targetChangeId).trim()
      : runningChangeId;
    const wtPreview = await resolveActiveWorktreeInfo(bundle, effectiveTargetCid).catch(() => ({ changedRepos: [], repoWorktrees: [], availableTargets: [] }));
    const docker = await probeDocker(false);
    const manifest = readManifest(pid);
    const hasManifest = Boolean(manifest && !manifest._invalid);
    const secrets = getProjectSecretsStatus(pid, hasManifest ? manifest.requiredSecrets : []);
    const activeJobId = activeJobByPid.get(pid);
    const activeJob = activeJobId ? jobs.get(activeJobId) : null;
    const jobRunning = Boolean(activeJob && (activeJob.status === 'queued' || activeJob.status === 'running'));

    // Query live gateway sandbox registration for this project
    let gwSurfaces = [];
    try {
      const r = await fetch(`${GATEWAY_BASE}/api/internal/sandbox/status?projectId=${encodeURIComponent(pid)}`, {
        signal: AbortSignal.timeout(2500),
      });
      if (r.ok) {
        const j = await r.json();
        gwSurfaces = Array.isArray(j?.surfaces) ? j.surfaces : [];
      }
    } catch {}

    // Live health check on registered web/api surfaces
    const surfaceHealth = {};
    let allLive = hasManifest && (manifest.surfaces || []).length > 0;
    if (hasManifest) {
      for (const sf of manifest.surfaces) {
        if (sf.port) {
          const h = await probeLoopbackHttp(sf.port, sf.healthPath || '/', 1500);
          surfaceHealth[sf.id] = h;
          if (!h.ok) allLive = false;
        }
      }
    } else {
      allLive = false;
    }

    // Re-register with gateway transparently if Docker container is already running after :4230 restart!
    if (hasManifest && allLive && gwSurfaces.length === 0 && (manifest.surfaces || []).some((s) => s.kind === 'web' && s.port)) {
      try {
        const wtInfo = await resolveActiveWorktreeInfo(bundle);
        gwSurfaces = await registerSurfacesWithGateway(pid, manifest, wtInfo, rt?.instanceId || `sb-auto-${Date.now().toString(36)}`);
      } catch {}
    }

    const expectedVersion = wtPreview?.sha ? {
      repoId: wtPreview.repoId || '',
      repoName: wtPreview.repoName || '',
      branch: wtPreview.branch || '',
      sha: wtPreview.sha || '',
      treeFingerprint: wtPreview.treeFingerprint || '',
      worktreePath: wtPreview.worktreePath || '',
      usingWorktree: Boolean(wtPreview.usingWorktree),
      taskId: wtPreview.taskId || '',
      changeId: wtPreview.changeId || '',
    } : null;
    const cleanTargetCid = (targetChangeId && targetChangeId !== '__general__' && targetChangeId !== '__skill__') ? String(targetChangeId).trim() : '';
    const worktreeDiffers = Boolean(
      expectedVersion?.worktreePath
      && runningVersion?.worktreePath
      && runningVersion.worktreePath !== expectedVersion.worktreePath
    );
    const fingerprintDiffers = Boolean(
      expectedVersion?.treeFingerprint
      && runningVersion?.treeFingerprint
      && runningVersion.treeFingerprint !== expectedVersion.treeFingerprint
    );
    const changeIdDiffers = Boolean(
      cleanTargetCid
      && runningChangeId
      && runningChangeId !== cleanTargetCid
    );
    const shaDiffers = Boolean(
      expectedVersion?.sha
      && runningVersion?.sha
      && String(runningVersion.sha) !== String(expectedVersion.sha)
    );
    const needsRebuild = Boolean(
      !legacy
      && hasManifest
      && allLive
      && (
        worktreeDiffers
        || fingerprintDiffers
        || changeIdDiffers
        || shaDiffers
        // If explicit targetChangeId is requested and container has no recorded changeId/worktreePath yet, sync to it!
        || (cleanTargetCid && (!runningChangeId || !runningVersion?.worktreePath))
      )
    );
    const staleReason = needsRebuild
      ? `容器当前为 ${runningChangeId || runningVersion?.branch || '未知版本'}，需切换同步至 ${expectedVersion?.changeId || cleanTargetCid || ''} (${expectedVersion?.branch || ''}@${expectedVersion?.sha || ''})`
      : '';

    let phase = 'unconfigured';
    if (legacy) phase = 'legacy-boriq';
    else if (jobRunning) phase = 'starting';
    else if (!hasManifest) phase = 'unconfigured';
    else if (!secrets.ready) phase = 'needs_secrets';
    else if (allLive) phase = 'ready';
    else if (rt?.phase === 'failed') phase = 'failed';
    else phase = 'stopped';

    return {
      projectId: pid,
      legacyBoriq: legacy,
      canSwitchMode,
      sandboxMode: bundle?.sandboxMode || (legacy ? 'legacy-boriq' : 'docker-hybrid'),
      isMultiRepo: (bundle?.repos || []).length > 3,
      changedRepos: wtPreview.changedRepos || [],
      repoWorktreeCount: (wtPreview.repoWorktrees || []).filter((w) => w.usingWorktree).length,
      docker,
      phase,
      hasManifest,
      manifestError: manifest?._invalid ? manifest._error : null,
      manifest: hasManifest ? manifest : null,
      secrets,
      surfaceHealth,
      gatewaySurfaces: gwSurfaces,
      versions: runningVersions,
      runningVersion,
      expectedVersion,
      runningChangeId,
      availableTargets: wtPreview.availableTargets || [],
      needsRebuild,
      staleReason,
      error: rt?.error || (activeJob?.status === 'failed' ? activeJob.error : ''),
      activeJob: activeJob ? {
        jobId: activeJob.jobId,
        kind: activeJob.kind,
        status: activeJob.status,
        pct: activeJob.pct,
        message: activeJob.message,
        error: activeJob.error,
      } : null,
    };
  }

  async function ensureSandboxReady({ pid, bundle, targetChangeId = '', autoHealOnFailure = true }) {
    const status = await getSandboxStatus({ pid, bundle, targetChangeId });
    if (status.legacyBoriq) {
      return { ok: true, action: 'legacy', status };
    }
    if (status.phase === 'unconfigured' || status.phase === 'needs_secrets') {
      return { ok: false, action: 'needs_user', phase: status.phase, status };
    }
    if (status.phase === 'starting' && status.activeJob?.jobId) {
      return { ok: true, action: 'joined', jobId: status.activeJob.jobId, status };
    }
    if (status.phase === 'ready' && !status.needsRebuild) {
      return { ok: true, action: 'noop', status };
    }
    const mode = status.needsRebuild ? 'rebuild' : 'up';
    const job = startAsyncJob(pid, mode, async (pushProgress) => {
      try {
        return await executeUpOrRebuild({ pid, bundle, mode, targetChangeId, pushProgress });
      } catch (err) {
        if (!autoHealOnFailure || err?.code === 'MISSING_SECRETS') throw err;
        pushProgress?.(55, '容器启动异常，自动唤醒 DSH 诊断自愈并重试…');
        return await executeHeal({
          pid,
          bundle,
          note: `开测前环境自动预检失败：${String(err?.message || err).slice(0, 320)}`,
          pushProgress,
        });
      }
    });
    return {
      ok: true,
      action: mode,
      jobId: job.jobId,
      reused: job.reused,
      reason: status.staleReason || (status.phase === 'stopped' ? '沙箱已停止，自动启动' : '沙箱异常，自动重启/自愈'),
      status,
    };
  }

  return {
    isLegacyBoriqProject,
    canSwitchLegacyHybridMode,
    readManifest,
    buildVerifySurfacesFromManifest,
    getSandboxStatus,
    ensureSandboxReady,
    collectRecentSandboxLogs,
    setSandboxMode,
    resolveActiveWorktreeInfo,
    getJob: (jobId) => jobs.get(jobId) || null,
    getSecrets: (pid) => {
      const m = readManifest(pid);
      return getProjectSecretsStatus(pid, m && !m._invalid ? m.requiredSecrets : []);
    },
    putSecrets: (pid, updates) => {
      const m = readManifest(pid);
      return updateProjectSecrets(pid, updates, m && !m._invalid ? m.requiredSecrets : []);
    },
    openSecrets: (pid) => {
      const m = readManifest(pid);
      return openProjectSecretsFile(pid, m && !m._invalid ? m.requiredSecrets : []);
    },
    startBootstrapJob: ({ pid, bundle }) => startAsyncJob(pid, 'bootstrap', (p) => executeBootstrap({ pid, bundle, pushProgress: p })),
    startUpJob: ({ pid, bundle, targetChangeId = '' }) => startAsyncJob(pid, 'up', (p) => executeUpOrRebuild({ pid, bundle, mode: 'up', targetChangeId, pushProgress: p })),
    startRebuildJob: ({ pid, bundle, targetChangeId = '' }) => startAsyncJob(pid, 'rebuild', (p) => executeUpOrRebuild({ pid, bundle, mode: 'rebuild', targetChangeId, pushProgress: p })),
    startHealJob: ({ pid, bundle, note }) => startAsyncJob(pid, 'heal', (p) => executeHeal({ pid, bundle, note, pushProgress: p })),
    downSandbox,
    resetSandboxData,
    runApiCliCheck,
  };
}
