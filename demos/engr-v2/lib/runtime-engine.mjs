// Unified Full-Stack Build, Hot-Restart & Version Alignment Engine.
// Shared by:
//   - to_review -> to_test gate (mode: 'review_gate')
//   - 04 Verify pre-flight & 1-click Align Env (mode: 'align_env')
//   - Ticket Lead Stage 2->3 bridge (convergeAndBootTicket)
// Never hardcodes business repo names; driven strictly by bundle.repos[].runtimeProfile.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { detectRuntimeProfile, ensureRuntimeProfiles } from './runtime-profile.mjs';

const GATEWAY_BASE = process.env.ENGR_GATEWAY_URL || 'http://127.0.0.1:4230';
const JAVA_HOME_DEFAULT = '/Users/guangjieyu/Library/Java/JavaVirtualMachines/corretto-17.0.6/Contents/Home';

const managedProcs = new Map(); // port -> { child, pid, startedAt, instanceId, repoId, repoName, worktreePath }
const alignJobs = new Map(); // jobId -> AlignJob
const activeAlignByChange = new Map(); // `${pid}:${changeId}` -> jobId
let serialChain = Promise.resolve();

function withRuntimeLock(fn) {
  const next = serialChain.then(fn, fn);
  serialChain = next.then(() => {}, () => {});
  return next;
}

function runExec(cmd, args, cwd, extraEnv = {}, timeoutMs = 180000) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 3000).unref();
    }, timeoutMs);
    child.stdout?.on('data', (d) => { stdout += String(d); if (stdout.length > 32768) stdout = stdout.slice(-32768); });
    child.stderr?.on('data', (d) => { stderr += String(d); if (stderr.length > 32768) stderr = stderr.slice(-32768); });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, code: -1, timedOut: false, stdout, stderr: `${stderr}\n${err.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0 && !killed, code: code ?? -1, timedOut: killed, stdout, stderr });
    });
  });
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex');
}

export function computeArtifactHash(artifactPath, kind) {
  try {
    if (!artifactPath || !fs.existsSync(artifactPath)) return null;
    if (kind === 'frontend_spa') {
      const idx = path.join(artifactPath, 'index.html');
      if (!fs.existsSync(idx)) return null;
      const h = crypto.createHash('sha256');
      const visit = (dir) => {
        for (const name of fs.readdirSync(dir).sort()) {
          const file = path.join(dir, name);
          if (file === path.join(artifactPath, '__verify_manifest.json')) continue;
          const st = fs.lstatSync(file);
          if (st.isDirectory()) visit(file);
          else if (st.isFile()) h.update(JSON.stringify([path.relative(artifactPath, file), st.size])).update(fs.readFileSync(file));
          else throw new Error('构建目录包含无法核实的链接或特殊文件');
        }
      };
      visit(artifactPath);
      return 'sha256:' + h.digest('hex');
    }
    // File artifact (e.g. executable jar)
    const st = fs.statSync(artifactPath);
    if (!st.isFile()) return null;
    const h = crypto.createHash('sha256');
    const fd = fs.openSync(artifactPath, 'r');
    try {
      const buf = Buffer.allocUnsafe(65536);
      let n;
      while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
        h.update(buf.subarray(0, n));
      }
    } finally {
      fs.closeSync(fd);
    }
    return `sha256:${h.digest('hex').slice(0, 24)}`;
  } catch {
    return null;
  }
}

function resolveArtifactFromProfile(worktreePath, profile) {
  const cwd = profile?.cwd && profile.cwd !== '.' ? path.join(worktreePath, profile.cwd) : worktreePath;
  const patterns = Array.isArray(profile?.build?.artifacts) ? profile.build.artifacts : [];
  for (const pat of patterns) {
    if (pat.includes('*')) {
      const dir = path.join(cwd, path.dirname(pat));
      const basePat = path.basename(pat);
      if (!fs.existsSync(dir)) continue;
      const rx = new RegExp(`^${basePat.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
      const hits = fs.readdirSync(dir)
        .filter((f) => rx.test(f) && !f.endsWith('.original') && !f.includes('-sources.') && !f.includes('-javadoc.'))
        .map((f) => {
          const full = path.join(dir, f);
          const st = fs.statSync(full);
          return { full, mtimeMs: st.mtimeMs, size: st.size };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs || b.size - a.size);
      if (hits.length) return hits[0].full;
    } else {
      const full = path.join(cwd, pat);
      if (profile.kind === 'frontend_spa') {
        if (fs.existsSync(path.join(full, 'index.html'))) return full;
      } else if (fs.existsSync(full)) {
        return full;
      }
    }
  }
  return null;
}

async function listListeningPidsOnPort(port) {
  const res = await runExec('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], process.cwd(), {}, 5000);
  if (!res.ok) return [];
  return res.stdout.split(/\s+/).map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n > 0);
}

async function getProcessCommand(pidNum) {
  const res = await runExec('ps', ['-ww', '-p', String(pidNum), '-o', 'command='], process.cwd(), {}, 4000);
  return res.ok ? res.stdout.trim() : '';
}

function isOwnedBackendProcess(cmd, repoName, artifactPath) {
  const c = String(cmd || '').toLowerCase();
  if (!c) return false;
  const baseJar = artifactPath ? path.basename(artifactPath).toLowerCase() : '';
  const rn = String(repoName || '').toLowerCase();
  if (baseJar && c.includes(baseJar)) return true;
  if (rn && c.includes(rn)) return true;
  if (c.includes('engr-v2/.data/worktrees') && (c.includes('java') || c.includes('node'))) return true;
  return false;
}

async function waitPortFree(port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pids = await listListeningPidsOnPort(port);
    if (pids.length === 0) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return (await listListeningPidsOnPort(port)).length === 0;
}

async function gatewayFetchJson(urlPath, opts = {}) {
  const res = await fetch(`${GATEWAY_BASE}${urlPath}`, {
    ...opts,
    signal: AbortSignal.timeout(opts.timeoutMs || 5000),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch {}
  return { ok: res.ok, status: res.status, data, raw: text };
}

async function registerWithGateway(payload) {
  return gatewayFetchJson('/api/internal/runtime/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    timeoutMs: 5000,
  });
}

async function unregisterWithGateway(instanceId) {
  if (!instanceId) return;
  try {
    await gatewayFetchJson('/api/internal/runtime/unregister', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instanceId }),
      timeoutMs: 3000,
    });
  } catch {}
}

function resolveJavaBin() {
  const candidate = path.join(JAVA_HOME_DEFAULT, 'bin/java');
  return fs.existsSync(candidate) ? candidate : 'java';
}

function javaBuildEnv() {
  return fs.existsSync(JAVA_HOME_DEFAULT)
    ? { JAVA_HOME: JAVA_HOME_DEFAULT, PATH: `${JAVA_HOME_DEFAULT}/bin:${process.env.PATH}` }
    : {};
}

export function createRuntimeEngine(deps) {
  const {
    WORKTREES_DIR,
    runGit,
    buildWorktreeFrontend,
    convergeRepoGitOnly,
    ensureIntegrationWorktree,
    integrationBranchFor,
    parentTicketOfCard,
    saveProjectBundle,
    loadProjectBundle,
    pushStackLog,
  } = deps;

  function resolveTicketForChange(bundle, chg) {
    if (chg?.parentTicketId) return String(chg.parentTicketId).toUpperCase();
    const linkedIds = new Set(chg?.linkedTaskIds || []);
    for (const c of (bundle.kanban?.cards || [])) {
      if (!c) continue;
      if (c.changeId !== chg?.id && !linkedIds.has(c.id)) continue;
      const pt = parentTicketOfCard(c);
      if (pt) return pt;
    }
    const num = String(chg?.id || '1').replace(/\D+/g, '') || '1';
    return `TSK-${num}`;
  }

  async function resolveRepoBaseRef(repo) {
    const baseBranch = String(repo?.runtimeProfile?.baseBranch || repo?.branch || 'master');
    if (!repo?.path || !fs.existsSync(repo.path)) return { ok: false, baseBranch, baseRef: '', baseSha: '', error: `仓库路径不存在：${repo?.path || repo?.id}` };
    const originRef = `origin/${baseBranch}`;
    const rOrigin = await runGit(repo.path, ['rev-parse', '--verify', `${originRef}^{commit}`], 8000);
    if (rOrigin.ok && rOrigin.stdout.trim()) {
      return { ok: true, baseBranch, baseRef: originRef, baseSha: rOrigin.stdout.trim() };
    }
    const rLocal = await runGit(repo.path, ['rev-parse', '--verify', `${baseBranch}^{commit}`], 8000);
    if (rLocal.ok && rLocal.stdout.trim()) {
      return { ok: true, baseBranch, baseRef: baseBranch, baseSha: rLocal.stdout.trim() };
    }
    return { ok: false, baseBranch, baseRef: '', baseSha: '', error: `无法解析基线分支 ${baseBranch}` };
  }

  async function discoverChangeRepos({ pid, bundle, changeId }) {
    ensureRuntimeProfiles(bundle);
    const chg = (bundle.changes || []).find((c) => c.id === changeId);
    if (!chg) return { ok: false, error: `未找到变更单 ${changeId}`, repos: [], cards: [], errors: [] };

    const ticketId = resolveTicketForChange(bundle, chg);
    const intBranch = integrationBranchFor(ticketId);
    const intPrefix = `int-${ticketId.toLowerCase()}-`;
    const linkedIds = new Set(chg.linkedTaskIds || []);
    const cards = (bundle.kanban?.cards || []).filter((c) => c && !c.archived
      && (c.changeId === chg.id || linkedIds.has(c.id) || parentTicketOfCard(c) === ticketId));

    const repoMap = new Map();
    const errors = [];

    const addDeclaredRepo = (rid, cardObj, explicitWtPath = '') => {
      if (!rid) return;
      const r = (bundle.repos || []).find((x) => x.id === rid || x.name === rid);
      if (!r) {
        errors.push({ repoId: rid, code: 'REPO_NOT_FOUND', message: `声明的仓库不存在：${rid}` });
        return;
      }
      if (!r.path || !fs.existsSync(r.path)) {
        errors.push({ repoId: r.id, code: 'REPO_PATH_MISSING', message: `仓库本地目录丢失：${r.path || r.name}` });
        return;
      }
      if (!r.runtimeProfile) r.runtimeProfile = detectRuntimeProfile(r);
      const entry = repoMap.get(r.id) || { repo: r, cards: [], intWorktreePath: '' };
      if (cardObj && !entry.cards.includes(cardObj)) entry.cards.push(cardObj);
      if (explicitWtPath && fs.existsSync(explicitWtPath)) entry.intWorktreePath = explicitWtPath;
      repoMap.set(r.id, entry);
    };

    for (const c of cards) {
      const rwList = Array.isArray(c.repoWorktrees) ? c.repoWorktrees : [];
      const ids = [...new Set([
        c.repoId,
        ...(Array.isArray(c.targetRepoIds) ? c.targetRepoIds : []),
        ...rwList.map((w) => w.repoId),
      ].filter(Boolean))];
      for (const rid of ids) {
        const matchedRw = rwList.find((w) => w.repoId === rid && w.worktreePath);
        addDeclaredRepo(rid, c, matchedRw?.worktreePath || '');
      }
    }

    // Scan disk worktrees int-tsk-xxx-*
    const wtBase = path.join(WORKTREES_DIR, pid);
    if (fs.existsSync(wtBase)) {
      for (const name of fs.readdirSync(wtBase)) {
        if (!name.toLowerCase().startsWith(intPrefix)) continue;
        const suffix = name.slice(intPrefix.length);
        const r = (bundle.repos || []).find((x) => x.id.toLowerCase() === suffix.toLowerCase());
        if (!r || !r.path || !fs.existsSync(r.path)) continue;
        addDeclaredRepo(r.id, null, path.join(wtBase, name));
      }
    }

    // Scan project repos that actually have refs/heads/<intBranch>
    for (const r of (bundle.repos || [])) {
      if (!r?.path || !fs.existsSync(r.path) || repoMap.has(r.id)) continue;
      const hasRef = await runGit(r.path, ['show-ref', '--verify', '--quiet', `refs/heads/${intBranch}`], 5000);
      if (hasRef.ok) addDeclaredRepo(r.id, null, '');
    }

    const repos = [];
    for (const entry of repoMap.values()) {
      const r = entry.repo;
      const expectedWtDir = path.join(wtBase, `${intPrefix}${r.id}`);
      const intWorktreePath = entry.intWorktreePath && fs.existsSync(entry.intWorktreePath)
        ? entry.intWorktreePath
        : (fs.existsSync(expectedWtDir) ? expectedWtDir : '');
      const hasInt = (await runGit(r.path, ['show-ref', '--verify', '--quiet', `refs/heads/${intBranch}`], 8000)).ok;
      const baseInfo = await resolveRepoBaseRef(r);
      let expectedSha = '';
      if (hasInt) {
        const expRes = await runGit(r.path, ['rev-parse', '--verify', `refs/heads/${intBranch}^{commit}`], 8000);
        if (expRes.ok) expectedSha = expRes.stdout.trim();
      } else if (intWorktreePath) {
        const expRes = await runGit(intWorktreePath, ['rev-parse', '--verify', 'HEAD^{commit}'], 8000);
        if (expRes.ok) expectedSha = expRes.stdout.trim();
      }
      let changed = null;
      let diffError = '';
      if (!baseInfo.ok) {
        diffError = baseInfo.error;
      } else if (expectedSha) {
        const diffRes = await runGit(r.path, ['diff', '--quiet', `${baseInfo.baseSha}...${expectedSha}`, '--'], 12000);
        if (diffRes.code === 0) changed = false;
        else if (diffRes.code === 1) changed = true;
        else diffError = `git diff 失败(${diffRes.code}): ${String(diffRes.stderr || '').slice(0, 160)}`;
      } else {
        // Branch not yet created/converged: check if sub-card branch has commits ahead of base
        let subHasDiff = false;
        for (const c of entry.cards) {
          if (!c.branch) continue;
          const subRef = await runGit(r.path, ['rev-parse', '--verify', `refs/heads/${c.branch}^{commit}`], 6000);
          if (subRef.ok && subRef.stdout.trim()) {
            const d2 = await runGit(r.path, ['diff', '--quiet', `${baseInfo.baseSha}...${subRef.stdout.trim()}`, '--'], 10000);
            if (d2.code === 1) {
              subHasDiff = true;
              expectedSha = subRef.stdout.trim();
              break;
            }
          }
        }
        changed = subHasDiff;
      }
      repos.push({
        repo: r,
        profile: r.runtimeProfile || detectRuntimeProfile(r),
        cards: entry.cards,
        baseBranch: baseInfo.baseBranch,
        baseRef: baseInfo.baseRef,
        baseSha: baseInfo.baseSha || null,
        intBranch,
        hasIntBranch: hasInt,
        expectedSha: expectedSha || null,
        changed,
        diffError: diffError || null,
        intWorktreePath,
      });
    }

    return { ok: errors.length === 0, change: chg, ticketId, intBranch, repos, cards, errors };
  }

  function upsertCardRepoRuntime(cards, repo, intWorktreePath, intBranch, runtimePatch) {
    for (const c of (cards || [])) {
      c.repoWorktrees = Array.isArray(c.repoWorktrees) ? c.repoWorktrees : [];
      let rw = c.repoWorktrees.find((w) => w.repoId === repo.id);
      if (!rw) {
        rw = { repoId: repo.id, repoName: repo.name, worktreePath: intWorktreePath || '', branch: intBranch };
        c.repoWorktrees.push(rw);
      }
      if (intWorktreePath) rw.worktreePath = intWorktreePath;
      if (intBranch) rw.branch = intBranch;
      rw.runtime = { ...(rw.runtime || {}), ...runtimePatch };
    }
  }

  function findStoredRuntime(cards, repoId) {
    for (const c of (cards || [])) {
      const rw = (c.repoWorktrees || []).find((w) => w.repoId === repoId);
      if (rw?.runtime) return rw.runtime;
    }
    return null;
  }

  async function inspectEnvAlignment({ pid, bundle, changeId }) {
    const disc = await discoverChangeRepos({ pid, bundle, changeId });
    if (!disc.change) {
      const err = new Error(disc.error || `未找到变更单 ${changeId}`);
      err.status = 404;
      err.code = 'CHANGE_NOT_FOUND';
      throw err;
    }

    let gwStatus = null;
    let gwError = '';
    try {
      const r = await gatewayFetchJson(`/api/internal/runtime/status?projectId=${encodeURIComponent(pid)}&fresh=1`, { timeoutMs: 5000 });
      if (r.ok && r.data?.ok) gwStatus = r.data;
      else gwError = `代理状态接口异常 (${r.status})`;
    } catch (e) {
      gwError = `4230 代理不可达：${String(e?.message || e)}`;
    }

    const verifyMode = gwStatus?.verifyMode || 'local';
    const routeRevision = Number(gwStatus?.routeRevision || 0);
    const liveItems = Array.isArray(gwStatus?.items) ? gwStatus.items : [];
    const checkedAt = new Date().toISOString();

    const reposOut = [];
    for (const errItem of disc.errors) {
      reposOut.push({
        repoId: errItem.repoId,
        repoName: errItem.repoId,
        kind: 'remote_only',
        surfaceKey: null,
        changed: null,
        baseSha: null,
        expected: null,
        builtSha: null,
        running: null,
        status: 'error',
        reason: errItem.message,
        canAlign: false,
      });
    }

    const authProbeBySurface = new Map();
    for (const r of (bundle.repos || [])) {
      const p = r?.runtimeProfile || detectRuntimeProfile(r);
      if (p?.surfaceKey && p?.authProbe && !authProbeBySurface.has(p.surfaceKey)) {
        authProbeBySurface.set(p.surfaceKey, {
          surfaceKey: p.surfaceKey,
          probe: p.authProbe,
          required: true,
        });
      }
    }

    for (const item of disc.repos) {
      const { repo, profile, baseSha, intBranch, expectedSha, changed, diffError, cards } = item;
      const storedRt = findStoredRuntime(cards, repo.id);
      const expected = expectedSha ? { branch: intBranch, sha: expectedSha } : null;

      // Match active registered runtime in serve.mjs for this repo (or same surfaceKey+kind so we see stale other tickets!)
      const activeForRepo = liveItems.find((x) => x.active && x.projectId === pid && x.repoId === repo.id && x.kind === profile.kind)
        || liveItems.find((x) => x.active && profile.surfaceKey && x.surfaceKey === profile.surfaceKey && x.kind === profile.kind)
        || null;

      const running = activeForRepo
        ? {
          branch: activeForRepo.branch || '',
          sha: activeForRepo.sha || '',
          instanceId: activeForRepo.instanceId || '',
          port: activeForRepo.port ?? null,
          worktreePath: activeForRepo.worktreePath || '',
          builtAt: activeForRepo.builtAt || '',
          live: Boolean(activeForRepo.live),
          actualSource: activeForRepo.actualSource || 'unavailable',
          verified: activeForRepo.verified !== false,
        }
        : null;

      const canAlign = profile.kind === 'frontend_spa' || profile.kind === 'local_backend';
      let status = 'aligned';
      let reason = null;

      if (gwError || diffError) {
        status = 'error';
        reason = gwError || diffError;
      } else if (changed === false) {
        status = 'unchanged';
        reason = '相对基线无代码改动，无需构建';
      } else if (verifyMode === 'remote_control') {
        status = 'remote_control';
        reason = '当前处于远端对照组模式，跳过本地版本对齐';
      } else if (profile.kind === 'remote_only') {
        status = 'remote_unverified';
        reason = profile.reason || '本仓有改动但无本地运行配置，当前验收流量仍走远端旧版本';
      } else if (!expectedSha) {
        status = 'error';
        reason = `集成分支 ${intBranch} 尚未生成或无有效提交`;
      } else if (!running || !running.live || running.actualSource !== 'local') {
        status = 'not_running';
        reason = profile.kind === 'local_backend'
          ? `本地后端未启动或健康检查未通过（端口 ${profile.start?.port || '-'}）`
          : '前端本地产物未挂载到 4230 代理';
      } else if (
        !running.verified
        || activeForRepo.projectId !== pid
        || activeForRepo.repoId !== repo.id
        || activeForRepo.branch !== intBranch
        || activeForRepo.sha !== expectedSha
        || (storedRt?.builtSha === expectedSha && storedRt?.artifactHash && activeForRepo.artifactHash && storedRt.artifactHash !== activeForRepo.artifactHash)
      ) {
        status = 'stale';
        reason = running.sha
          ? `运行版本为 ${running.branch || 'unknown'}@${String(running.sha).slice(0, 8)}，与期望 ${intBranch}@${expectedSha.slice(0, 8)} 不一致`
          : `运行版本为 ${running.branch || '未登记版本'}，与期望 ${intBranch}@${expectedSha.slice(0, 8)} 不一致`;
      } else {
        status = 'aligned';
      }

      reposOut.push({
        repoId: repo.id,
        repoName: repo.name,
        kind: profile.kind,
        surfaceKey: profile.surfaceKey || null,
        changed,
        baseSha,
        expected,
        builtSha: storedRt?.builtSha || null,
        running,
        status,
        reason,
        canAlign: Boolean(canAlign && changed !== false && verifyMode === 'local'),
      });
    }

    const revSeed = JSON.stringify({
      ticketId: disc.ticketId,
      verifyMode,
      routeRevision,
      repos: reposOut.map((r) => ({ id: r.repoId, kind: r.kind, changed: r.changed, exp: r.expected?.sha || '', run: r.running?.sha || '', st: r.status })),
    });
    const revision = `sha256:${sha256Text(revSeed).slice(0, 16)}`;

    const hasHardError = reposOut.some((r) => r.status === 'error');
    const localNeedsAlign = reposOut.some((r) => r.canAlign && (r.status === 'stale' || r.status === 'not_running'));
    const hasRemoteUnverified = reposOut.some((r) => r.status === 'remote_unverified');
    const localReady = verifyMode === 'local' && !hasHardError && !localNeedsAlign;

    const jobKey = `${pid}:${changeId}`;
    const activeJobId = activeAlignByChange.get(jobKey);
    const activeJob = activeJobId ? alignJobs.get(activeJobId) : null;
    const busy = Boolean(activeJob && (activeJob.status === 'queued' || activeJob.status === 'running'));

    return {
      projectId: pid,
      changeId,
      ticketId: disc.ticketId,
      verifyMode,
      checkedAt,
      routeRevision,
      revision,
      repos: reposOut,
      authProbes: [...authProbeBySurface.values()],
      localReady,
      hasRemoteUnverified,
      busy,
      activeJobId: busy ? activeJobId : null,
    };
  }

  async function restartManagedBackend({ pid, changeId, ticketId, repo, profile, artifactPath, artifactHash, branch, sha, worktreePath, builtAt }) {
    const port = Number(profile?.start?.port || 0);
    if (!port) return { ok: false, code: 'INVALID_PORT', error: `${repo.name} 缺少启动端口配置` };
    const healthPath = profile?.start?.healthPath || '/api/health';
    const healthTimeoutMs = Number(profile?.start?.healthTimeoutMs || 60000);

    // 1. Stop our own managed process on this port
    const prev = managedProcs.get(port);
    if (prev?.child && !prev.child.killed) {
      await unregisterWithGateway(prev.instanceId);
      try { prev.child.kill('SIGTERM'); } catch {}
      await waitPortFree(port, 5000);
      if (!prev.child.killed) {
        try { prev.child.kill('SIGKILL'); } catch {}
      }
      managedProcs.delete(port);
    }

    // 2. Check if another process still holds the port — only take over if provably owned by ENGR/this repo!
    const existingPids = await listListeningPidsOnPort(port);
    for (const pNum of existingPids) {
      const cmd = await getProcessCommand(pNum);
      if (!isOwnedBackendProcess(cmd, repo.name, artifactPath)) {
        return {
          ok: false,
          code: 'PORT_OCCUPIED',
          error: `端口 ${port} 被未知进程占用（PID ${pNum}: ${cmd.slice(0, 80)}），拒绝强杀`,
        };
      }
      try { process.kill(pNum, 'SIGTERM'); } catch {}
    }
    if (existingPids.length > 0) {
      const freed = await waitPortFree(port, 8000);
      if (!freed) {
        for (const pNum of existingPids) {
          try { process.kill(pNum, 'SIGKILL'); } catch {}
        }
        if (!(await waitPortFree(port, 4000))) {
          return { ok: false, code: 'PORT_OCCUPIED', error: `端口 ${port} 释放超时` };
        }
      }
    }

    // 3. Build argv from profile.start.argv (spawn directly, no raw shell template!)
    const rawArgv = Array.isArray(profile?.start?.argv) ? profile.start.argv : [];
    if (!rawArgv.length) return { ok: false, code: 'INVALID_START_ARGV', error: `${repo.name} 缺少 start.argv` };
    const exe = rawArgv[0] === 'java' ? resolveJavaBin() : rawArgv[0];
    const args = rawArgv.slice(1).map((a) => String(a)
      .replace(/\$\{artifact\}/g, artifactPath)
      .replace(/\$\{port\}/g, String(port)));

    const instanceId = `rt-${ticketId.toLowerCase()}-${repo.id}-${Date.now().toString(36)}`;
    const startedAt = new Date().toISOString();
    const child = spawn(exe, args, {
      cwd: path.dirname(artifactPath),
      env: { ...process.env, ...javaBuildEnv() },
      detached: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderrTail = '';
    let exitedEarly = false;
    let exitCode = null;
    child.stderr?.on('data', (d) => { stderrTail = (stderrTail + String(d)).slice(-1200); });
    child.stdout?.on('data', (d) => { stderrTail = (stderrTail + String(d)).slice(-1200); });
    const rec = { child, pid: child.pid, startedAt, instanceId, repoId: repo.id, repoName: repo.name, worktreePath };
    managedProcs.set(port, rec);
    child.on('exit', (code) => {
      exitedEarly = true;
      exitCode = code;
      if (managedProcs.get(port) === rec) managedProcs.delete(port);
      unregisterWithGateway(instanceId).catch(() => {});
    });

    // 4. Poll strict HTTP 200 health check
    let healthy = false;
    let lastHealthStatus = null;
    const deadline = Date.now() + healthTimeoutMs;
    while (Date.now() < deadline) {
      if (exitedEarly) break;
      await new Promise((r) => setTimeout(r, 500));
      try {
        const resp = await fetch(`http://127.0.0.1:${port}${healthPath}`, { signal: AbortSignal.timeout(1200) });
        lastHealthStatus = resp.status;
        if (resp.status === 200) {
          healthy = true;
          break;
        }
      } catch {}
    }

    if (!healthy) {
      try { child.kill('SIGTERM'); } catch {}
      if (managedProcs.get(port) === rec) managedProcs.delete(port);
      return {
        ok: false,
        code: 'HEALTH_CHECK_FAILED',
        error: exitedEarly
          ? `${repo.name} 进程提前退出(${exitCode})：${stderrTail.slice(-260)}`
          : `${repo.name} 在 :${port}${healthPath} 健康检查未返回 200（最近状态 ${lastHealthStatus ?? '连接失败'}）`,
      };
    }

    // 5. Verify listening PID on port belongs to our spawned child
    const holders = await listListeningPidsOnPort(port);
    if (child.pid && holders.length > 0 && !holders.includes(child.pid)) {
      try { child.kill('SIGTERM'); } catch {}
      return {
        ok: false,
        code: 'PORT_OWNER_MISMATCH',
        error: `端口 ${port} 持有者 PID(${holders.join(',')}) 与新启动进程 PID(${child.pid}) 不一致`,
      };
    }

    // 6. Register exact SHA & artifactHash with :4230 gateway
    const reg = await registerWithGateway({
      projectId: pid,
      changeId,
      ticketId,
      repoId: repo.id,
      repoName: repo.name,
      surfaceKey: profile.surfaceKey || repo.name,
      kind: 'local_backend',
      branch,
      sha,
      worktreePath,
      artifactPath,
      artifactHash,
      builtAt,
      instanceId,
      port,
      processId: child.pid || null,
      processStartedAt: startedAt,
      healthPath,
      prefix: profile.proxy?.prefix || `/${profile.surfaceKey || repo.id}/api`,
      stripPrefix: profile.proxy?.stripPrefix ?? '',
    });
    if (!reg.ok) {
      return { ok: false, code: 'GATEWAY_REGISTER_FAILED', error: `4230 网关注册失败(${reg.status})：${reg.raw?.slice(0, 160)}` };
    }

    pushStackLog?.(pid, changeId, 'info', `[${repo.name}] 本地后端已热启 :${port} 并登记 ${branch}@${sha.slice(0, 8)}`);
    return { ok: true, instanceId, port, pid: child.pid, startedAt };
  }

  async function ensureChangeRuntime({
    pid,
    bundle: optBundle,
    changeId,
    mode = 'review_gate',
    forceRebuild = false,
    pushProgress,
  }) {
    return withRuntimeLock(async () => {
      const bundle = optBundle || await loadProjectBundle(pid);
      ensureRuntimeProfiles(bundle);
      const disc = await discoverChangeRepos({ pid, bundle, changeId });
      if (!disc.change) {
        return { ok: false, errors: [{ repoId: null, code: 'CHANGE_NOT_FOUND', message: `未找到变更单 ${changeId}` }], reports: [], alignment: null };
      }
      if (!disc.ok) {
        return { ok: false, errors: disc.errors, reports: [], alignment: null };
      }

      const { ticketId, intBranch, repos } = disc;
      const errors = [];
      const builtPlans = []; // { item, wtPath, expectedSha, artifactPath, artifactHash, builtAt, skippedReuse }
      const reports = [];

      // Phase 1: Git convergence (review_gate only) or clean-tree verification (align_env)
      pushProgress?.({ phase: 'discover', pct: 12, repoId: null, message: `已发现 ${repos.length} 个涉事仓，准备核验集成分支 ${intBranch}` });
      for (const item of repos) {
        const { repo, cards, profile } = item;
        if (mode === 'review_gate' && cards.length > 0 && convergeRepoGitOnly) {
          pushProgress?.({ phase: 'diff', pct: 20, repoId: repo.id, message: `[${repo.name}] 合流集成分支 ${intBranch}` });
          const g = await convergeRepoGitOnly({
            bundle,
            pid,
            card: cards[0],
            repo,
            pushProgress: (p) => pushProgress?.({ phase: 'diff', pct: Math.min(32, p.pct || 24), repoId: repo.id, message: `[${repo.name}] ${p.summary || p.phase}` }),
          });
          if (!g.ok) {
            errors.push({ repoId: repo.id, code: 'GIT_CONVERGE_FAILED', message: `[${repo.name}] ${g.error}` });
            reports.push({ repoId: repo.id, repoName: repo.name, kind: profile.kind, ok: false, note: g.error });
            continue;
          }
          item.intWorktreePath = g.integrationWorktreePath || item.intWorktreePath;
          item.hasIntBranch = true;
        } else if (mode === 'align_env') {
          if (!item.intWorktreePath || !fs.existsSync(item.intWorktreePath)) {
            if (item.hasIntBranch && ensureIntegrationWorktree) {
              const ensured = await ensureIntegrationWorktree({ pid, repo, parentTicketId: ticketId });
              if (ensured.ok && ensured.path) item.intWorktreePath = ensured.path;
            }
          }
          if (item.intWorktreePath && fs.existsSync(item.intWorktreePath)) {
            const st = await runGit(item.intWorktreePath, ['status', '--porcelain'], 8000);
            if (st.ok && st.stdout.trim()) {
              errors.push({ repoId: repo.id, code: 'DIRTY_WORKTREE', message: `[${repo.name}] 集成 Worktree 有未提交改动，align-env 拒绝自动提交，请先在 03 落地收口` });
              continue;
            }
            const hd = await runGit(item.intWorktreePath, ['rev-parse', '--abbrev-ref', 'HEAD'], 8000);
            if (hd.ok && hd.stdout.trim() !== intBranch) {
              errors.push({ repoId: repo.id, code: 'BRANCH_MISMATCH', message: `[${repo.name}] 集成 Worktree 当前分支为 ${hd.stdout.trim()}，期望 ${intBranch}` });
              continue;
            }
          }
        }
      }

      if (errors.length > 0) {
        const alignment = await inspectEnvAlignment({ pid, bundle, changeId }).catch(() => null);
        return { ok: false, errors, reports, alignment, ticketId, intBranch };
      }

      // Phase 2: Re-evaluate exact baseSha / expectedSha / real git diff AFTER convergence
      const refreshed = await discoverChangeRepos({ pid, bundle, changeId });
      const activeRepos = refreshed.repos;

      // Phase 3: Build ALL changed local repos BEFORE switching any running service
      const buildCount = activeRepos.filter((x) => x.changed && (x.profile.kind === 'frontend_spa' || x.profile.kind === 'local_backend')).length;
      let builtIdx = 0;
      for (const item of activeRepos) {
        const { repo, profile, baseSha, expectedSha, changed, diffError, cards } = item;
        const wtPath = item.intWorktreePath;
        if (diffError) {
          errors.push({ repoId: repo.id, code: 'DIFF_FAILED', message: `[${repo.name}] ${diffError}` });
          continue;
        }
        if (changed === false) {
          upsertCardRepoRuntime(cards, repo, wtPath, intBranch, {
            baseSha,
            expectedSha: expectedSha || baseSha,
            changed: false,
            buildStatus: 'unchanged',
            error: null,
          });
          reports.push({ repoId: repo.id, repoName: repo.name, kind: profile.kind, ok: true, changed: false, note: '无代码改动，跳过构建' });
          continue;
        }
        if (profile.kind === 'remote_only') {
          upsertCardRepoRuntime(cards, repo, wtPath, intBranch, {
            baseSha,
            expectedSha,
            changed: true,
            builtSha: null,
            builtAt: null,
            artifactPath: null,
            artifactHash: null,
            buildStatus: 'remote_unverified',
            error: null,
          });
          reports.push({
            repoId: repo.id,
            repoName: repo.name,
            kind: 'remote_only',
            ok: true,
            changed: true,
            remoteUnverified: true,
            note: `⚠ 远端仓有改动未本地部署：${profile.reason || 'remote_only'}`,
          });
          continue;
        }

        if (!wtPath || !fs.existsSync(wtPath)) {
          const msg = `[${repo.name}] 缺少集成 Worktree 目录 (${intBranch})`;
          errors.push({ repoId: repo.id, code: 'WORKTREE_MISSING', message: msg });
          upsertCardRepoRuntime(cards, repo, '', intBranch, { baseSha, expectedSha, changed: true, buildStatus: 'failed', error: msg });
          continue;
        }

        // Freeze HEAD SHA before building
        const headBefore = (await runGit(wtPath, ['rev-parse', '--verify', 'HEAD^{commit}'], 8000)).stdout.trim();
        const storedRt = findStoredRuntime(cards, repo.id);
        const existingArtifact = resolveArtifactFromProfile(wtPath, profile);
        const existingHash = existingArtifact ? computeArtifactHash(existingArtifact, profile.kind) : null;
        const canReuseBuild = mode === 'align_env'
          && !forceRebuild
          && storedRt?.buildStatus === 'built'
          && storedRt?.builtSha === headBefore
          && storedRt?.artifactPath === existingArtifact
          && storedRt?.artifactHash
          && storedRt.artifactHash === existingHash;

        builtIdx += 1;
        const pct = Math.min(72, 34 + Math.round((builtIdx / Math.max(1, buildCount)) * 38));

        if (canReuseBuild) {
          pushProgress?.({ phase: 'build', pct, repoId: repo.id, message: `[${repo.name}] 复用已校验产物 (${headBefore.slice(0, 8)})` });
          builtPlans.push({
            item,
            wtPath,
            expectedSha: headBefore,
            artifactPath: existingArtifact,
            artifactHash: existingHash,
            builtAt: storedRt.builtAt || new Date().toISOString(),
            reused: true,
          });
          continue;
        }

        if (profile.kind === 'frontend_spa') {
          pushProgress?.({ phase: 'build', pct, repoId: repo.id, message: `[${repo.name}] 执行前端类型校验与构建…` });
          const cleanBefore = await runGit(wtPath, ['status', '--porcelain', '--untracked-files=normal'], 8000);
          const bRes = await buildWorktreeFrontend({ worktreePath: wtPath, repoPath: repo.path, profile });
          const headAfter = (await runGit(wtPath, ['rev-parse', '--verify', 'HEAD^{commit}'], 8000)).stdout.trim();
          if (!bRes.ok || bRes.skipped) {
            const errMsg = bRes.skipped
              ? `[${repo.name}] 声明为 frontend_spa 但构建被跳过（缺少有效 build 脚本）`
              : `[${repo.name}] 前端构建失败：${String(bRes.log || '').slice(-280)}`;
            errors.push({ repoId: repo.id, code: 'FRONTEND_BUILD_FAILED', message: errMsg });
            upsertCardRepoRuntime(cards, repo, wtPath, intBranch, { baseSha, expectedSha: headBefore, changed: true, buildStatus: 'failed', error: errMsg });
            continue;
          }
          if (headAfter !== headBefore) {
            const errMsg = `[${repo.name}] 构建期间 HEAD 发生变化 (${headBefore.slice(0, 8)} → ${headAfter.slice(0, 8)})`;
            errors.push({ repoId: repo.id, code: 'HEAD_DRIFT', message: errMsg });
            continue;
          }
          const artifactPath = bRes.outDir || resolveArtifactFromProfile(wtPath, profile);
          const artifactHash = computeArtifactHash(artifactPath, 'frontend_spa');
          if (!artifactPath || !artifactHash) {
            const errMsg = `[${repo.name}] 前端构建未生成有效 index.html 产物`;
            errors.push({ repoId: repo.id, code: 'ARTIFACT_MISSING', message: errMsg });
            upsertCardRepoRuntime(cards, repo, wtPath, intBranch, { baseSha, expectedSha: headBefore, changed: true, buildStatus: 'failed', error: errMsg });
            continue;
          }
          const builtAt = new Date().toISOString();
          upsertCardRepoRuntime(cards, repo, wtPath, intBranch, {
            baseSha,
            expectedSha: headBefore,
            changed: true,
            builtSha: headBefore,
            builtAt,
            artifactPath,
            artifactHash,
            buildStatus: 'built',
            error: null,
          });
          for (const c of cards) {
            c.integrationBuilt = true;
            c.integrationBuiltAt = builtAt.slice(0, 19).replace('T', ' ');
            if (c.repoId === repo.id) {
              c.worktreeBuilt = true;
              c.worktreeBuildDir = artifactPath;
              c.worktreeBuiltAt = c.integrationBuiltAt;
            }
          }
          const cleanAfter = await runGit(wtPath, ['status', '--porcelain', '--untracked-files=normal'], 8000);
          if (cleanBefore.ok && !cleanBefore.stdout.trim() && cleanAfter.ok && !cleanAfter.stdout.trim()) {
            writeBuildManifest(artifactPath, { repoId: repo.id, repoName: repo.name, changeId, ticketId, branch: intBranch,
              sha: headBefore, artifactHash, builtAt });
          }
          builtPlans.push({ item, wtPath, expectedSha: headBefore, artifactPath, artifactHash, builtAt, ms: bRes.ms || 0 });
        } else if (profile.kind === 'local_backend') {
          const buildArgv = Array.isArray(profile.build?.argv) ? profile.build.argv : [];
          if (!buildArgv.length) {
            const errMsg = `[${repo.name}] 声明为 local_backend 但缺少 build.argv`;
            errors.push({ repoId: repo.id, code: 'INVALID_BUILD_ARGV', message: errMsg });
            continue;
          }
          pushProgress?.({ phase: 'build', pct, repoId: repo.id, message: `[${repo.name}] 执行后端编译 (${buildArgv.join(' ')})…` });
          const t0 = Date.now();
          const buildCwd = profile.cwd && profile.cwd !== '.' ? path.join(wtPath, profile.cwd) : wtPath;
          const bRes = await runExec(buildArgv[0], buildArgv.slice(1), buildCwd, javaBuildEnv(), Number(profile.build?.timeoutMs || 240000));
          const ms = Date.now() - t0;
          const headAfter = (await runGit(wtPath, ['rev-parse', '--verify', 'HEAD^{commit}'], 8000)).stdout.trim();
          if (!bRes.ok) {
            const errMsg = `[${repo.name}] 后端编译失败：${(bRes.stderr || bRes.stdout).slice(-320)}`;
            errors.push({ repoId: repo.id, code: 'BACKEND_BUILD_FAILED', message: errMsg });
            upsertCardRepoRuntime(cards, repo, wtPath, intBranch, { baseSha, expectedSha: headBefore, changed: true, buildStatus: 'failed', error: errMsg });
            continue;
          }
          if (headAfter !== headBefore) {
            const errMsg = `[${repo.name}] 后端编译期间 HEAD 发生变化 (${headBefore.slice(0, 8)} → ${headAfter.slice(0, 8)})`;
            errors.push({ repoId: repo.id, code: 'HEAD_DRIFT', message: errMsg });
            continue;
          }
          const artifactPath = resolveArtifactFromProfile(wtPath, profile);
          const artifactHash = computeArtifactHash(artifactPath, 'local_backend');
          if (!artifactPath || !artifactHash) {
            const errMsg = `[${repo.name}] 后端编译完成但未找到可执行产物 (${(profile.build?.artifacts || []).join(', ')})`;
            errors.push({ repoId: repo.id, code: 'ARTIFACT_MISSING', message: errMsg });
            upsertCardRepoRuntime(cards, repo, wtPath, intBranch, { baseSha, expectedSha: headBefore, changed: true, buildStatus: 'failed', error: errMsg });
            continue;
          }
          const builtAt = new Date().toISOString();
          upsertCardRepoRuntime(cards, repo, wtPath, intBranch, {
            baseSha,
            expectedSha: headBefore,
            changed: true,
            builtSha: headBefore,
            builtAt,
            artifactPath,
            artifactHash,
            buildStatus: 'built',
            error: null,
          });
          builtPlans.push({ item, wtPath, expectedSha: headBefore, artifactPath, artifactHash, builtAt, ms });
        }
      }

      if (errors.length > 0) {
        await saveProjectBundle(bundle).catch(() => {});
        const alignment = await inspectEnvAlignment({ pid, bundle, changeId }).catch(() => null);
        return { ok: false, errors, reports, alignment, ticketId, intBranch };
      }

      // Phase 4: All builds succeeded — now register frontends & hot-restart backends
      for (const bp of builtPlans) {
        const { item, wtPath, expectedSha, artifactPath, artifactHash, builtAt, ms, reused } = bp;
        const { repo, profile } = item;
        if (profile.kind === 'frontend_spa') {
          pushProgress?.({ phase: 'register', pct: 80, repoId: repo.id, message: `[${repo.name}] 向 4230 代理注册最新前端产物 (${expectedSha.slice(0, 8)})` });
          const instanceId = `fe-${ticketId.toLowerCase()}-${repo.id}-${expectedSha.slice(0, 8)}`;
          const reg = await registerWithGateway({
            projectId: pid,
            changeId,
            ticketId,
            repoId: repo.id,
            repoName: repo.name,
            surfaceKey: profile.surfaceKey || repo.id,
            kind: 'frontend_spa',
            branch: intBranch,
            sha: expectedSha,
            worktreePath: wtPath,
            artifactPath,
            artifactHash,
            builtAt,
            instanceId,
            port: null,
            processId: null,
            processStartedAt: null,
            healthPath: null,
            prefix: profile.proxy?.prefix || `/${profile.surfaceKey || repo.id}`,
            stripPrefix: profile.proxy?.stripPrefix || `/${profile.surfaceKey || repo.id}`,
          });
          if (!reg.ok) {
            errors.push({ repoId: repo.id, code: 'GATEWAY_REGISTER_FAILED', message: `[${repo.name}] 前端网关注册失败(${reg.status})` });
            continue;
          }
          reports.push({
            repoId: repo.id,
            repoName: repo.name,
            kind: 'frontend_spa',
            ok: true,
            changed: true,
            commit: expectedSha.slice(0, 8),
            worktreePath: wtPath,
            note: reused ? `前端产物已复挂 (${expectedSha.slice(0, 8)})` : `前端构建并挂载通过 (${Math.round((ms || 0) / 1000)}s · ${expectedSha.slice(0, 8)})`,
          });
        } else if (profile.kind === 'local_backend') {
          pushProgress?.({ phase: 'boot', pct: 84, repoId: repo.id, message: `[${repo.name}] 热启本地后端 :${profile.start?.port} 并等待 /api/health 200…` });
          const booted = await restartManagedBackend({
            pid,
            changeId,
            ticketId,
            repo,
            profile,
            artifactPath,
            artifactHash,
            branch: intBranch,
            sha: expectedSha,
            worktreePath: wtPath,
            builtAt,
          });
          if (!booted.ok) {
            errors.push({ repoId: repo.id, code: booted.code || 'BACKEND_BOOT_FAILED', message: booted.error });
            upsertCardRepoRuntime(item.cards, repo, wtPath, intBranch, { buildStatus: 'failed', error: booted.error });
            continue;
          }
          reports.push({
            repoId: repo.id,
            repoName: repo.name,
            kind: 'local_backend',
            ok: true,
            changed: true,
            commit: expectedSha.slice(0, 8),
            localUrl: `http://127.0.0.1:${booted.port}`,
            worktreePath: wtPath,
            note: `后端编译并热启成功 :${booted.port} (${Math.round((ms || 0) / 1000)}s · ${expectedSha.slice(0, 8)})`,
          });
        }
      }

      await saveProjectBundle(bundle).catch(() => {});

      // Phase 5: Re-read actual alignment from gateway (verify truth, never assume!)
      pushProgress?.({ phase: 'recheck', pct: 95, repoId: null, message: '重新核对 4230 代理真实运行版本…' });
      const alignment = await inspectEnvAlignment({ pid, bundle, changeId });
      if (alignment.verifyMode === 'local' && !alignment.localReady && errors.length === 0) {
        for (const r of alignment.repos) {
          if (r.canAlign && r.status !== 'aligned' && r.status !== 'unchanged') {
            errors.push({ repoId: r.repoId, code: 'ALIGNMENT_MISMATCH', message: `[${r.repoName}] 启动后对账仍未对齐：${r.reason || r.status}` });
          }
        }
      }

      const ok = errors.length === 0 && (alignment.verifyMode !== 'local' || alignment.localReady);
      if (ok) {
        const okIso = new Date().toISOString();
        const okFmt = okIso.slice(0, 19).replace('T', ' ');
        const okSummary = `✅ 全栈环境已构建并对齐（${intBranch}）：${reports.filter((r) => r.ok).map((r) => `${r.repoName}[${r.commit || 'ok'}]`).join(', ')}`;
        for (const c of (refreshed.cards || [])) {
          c.worktreeBuilt = true;
          c.worktreeBuiltAt = okFmt;
          c.integrationBuiltAt = okFmt;
          if (c.signal === 'red') c.signal = 'green';
          c.logs = (c.logs || []).filter((l) => l.step !== 'in_dev_gate');
          if (!c.lastStageSummary || /门禁拦截|构建失败|超时/.test(String(c.lastStageSummary.summary || c.lastStageSummary.stageLabel || ''))) {
            c.lastStageSummary = {
              stage: c.column || 'to_test',
              stageLabel: '全栈构建对齐通过',
              pct: 100,
              elapsedSec: c.lastStageSummary?.elapsedSec || 0,
              summary: okSummary,
              milestones: [{ at: okIso.slice(11, 19), pct: 100, phase: '全栈对齐', text: okSummary }],
              updatedAt: okIso,
            };
          }
        }
        await saveProjectBundle(bundle).catch(() => {});
      }
      pushProgress?.({ phase: 'finished', pct: 100, repoId: null, message: ok ? '全栈环境已构建并对齐' : `环境对齐受阻：${errors[0]?.message || '未知错误'}` });
      return {
        ok,
        errors,
        reports,
        alignment,
        ticketId,
        intBranch,
        hasRemoteUnverified: alignment.hasRemoteUnverified,
      };
    });
  }

  async function startAlignJob({ pid, bundle, changeId, revision = '', forceRebuild = false }) {
    const current = await inspectEnvAlignment({ pid, bundle, changeId });
    if (current.verifyMode === 'remote_control') {
      const err = new Error('当前处于远端对照组模式，不允许执行本地环境对齐');
      err.status = 409;
      err.code = 'REMOTE_CONTROL_MODE';
      throw err;
    }
    if (revision && current.revision !== revision) {
      const err = new Error('集成分支或代理路由已变化，请先刷新对账后再对齐');
      err.status = 409;
      err.code = 'REVISION_CHANGED';
      throw err;
    }

    const jobKey = `${pid}:${changeId}`;
    const existingId = activeAlignByChange.get(jobKey);
    if (existingId) {
      const existing = alignJobs.get(existingId);
      if (existing && (existing.status === 'queued' || existing.status === 'running')) {
        return { jobId: existingId, status: existing.status, reused: true };
      }
    }

    const jobId = `aln_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const job = {
      jobId,
      projectId: pid,
      changeId,
      status: 'queued',
      phase: 'discover',
      progress: 5,
      repoId: null,
      message: '排队等待执行全栈构建与热启…',
      result: null,
      errors: [],
      startedAt: new Date().toISOString(),
    };
    alignJobs.set(jobId, job);
    activeAlignByChange.set(jobKey, jobId);

    // Run asynchronously so HTTP 202 returns immediately (never hits browser timeout during Maven builds!)
    setImmediate(async () => {
      job.status = 'running';
      try {
        const res = await ensureChangeRuntime({
          pid,
          changeId,
          mode: 'align_env',
          forceRebuild: Boolean(forceRebuild),
          pushProgress: (p) => {
            if (p.phase) job.phase = p.phase;
            if (typeof p.pct === 'number') job.progress = p.pct;
            if (p.repoId !== undefined) job.repoId = p.repoId;
            if (p.message) job.message = p.message;
          },
        });
        job.result = res.alignment || null;
        job.errors = res.errors || [];
        job.phase = 'finished';
        job.progress = 100;
        job.status = res.ok ? 'succeeded' : 'failed';
        job.message = res.ok ? '全栈版本已对齐' : (res.errors?.[0]?.message || '环境对齐失败');
      } catch (e) {
        job.status = 'failed';
        job.phase = 'finished';
        job.progress = 100;
        job.errors = [{ repoId: null, code: e?.code || 'ALIGN_EXCEPTION', message: String(e?.message || e) }];
        job.message = String(e?.message || e);
      } finally {
        if (activeAlignByChange.get(jobKey) === jobId) activeAlignByChange.delete(jobKey);
      }
    });

    return { jobId, status: 'queued', reused: false };
  }

  function getAlignJob(jobId) {
    return alignJobs.get(jobId) || null;
  }

  function writeBuildManifest(artifactPath, info) {
    if (!artifactPath || !fs.existsSync(artifactPath)) return null;
    try {
      const manifest = {
        schemaVersion: 2,
        repoId: String(info.repoId || ''),
        repoName: String(info.repoName || ''),
        changeId: String(info.changeId || ''),
        ticketId: String(info.ticketId || ''),
        branch: String(info.branch || ''),
        commitSha: String(info.sha || ''),
        artifactHash: String(info.artifactHash || ''),
        builtAt: String(info.builtAt || new Date().toISOString()),
        builder: 'engr-runtime',
      };
      fs.writeFileSync(path.join(artifactPath, '__verify_manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
      return manifest;
    } catch {
      return null;
    }
  }

  async function verifyTargetVersionProof({
    pid,
    bundle,
    changeId,
    targetMode = 'local_mock',
    surfaceKey = 'admin',
    targetUrl = '',
    overrideWorktreePath = '',
    branchPushOnly = false,
  }) {
    const disc = await discoverChangeRepos({ pid, bundle, changeId });
    const expectedArtifacts = disc.repos
      .filter((r) => r.changed !== false && r.expectedSha)
      .map((r) => ({
        repoId: r.repo.id,
        repoName: r.repo.name,
        kind: r.profile.kind,
        surfaceKey: r.profile.surfaceKey || null,
        branch: r.intBranch,
        commit: r.expectedSha,
        worktreePath: r.intWorktreePath || '',
      }));

    if (branchPushOnly) {
      return {
        verified: false,
        code: 'MISSING_VERSION_PROOF',
        source: 'branch_push_only',
        expected: expectedArtifacts,
        actual: null,
        missingProof: '仅有分支推送记录不足以证明运行目标版本匹配；需要可信部署清单、构建产物清单或版本接口摘要',
        reason: '仅有分支推送记录，缺少可信部署/产物版本证明，已阻止业务操作',
      };
    }

    // Find the primary frontend repo matching surfaceKey (or first frontend_spa repo)
    const primaryFe = disc.repos.find(r => r.profile.kind === 'frontend_spa' && r.profile.surfaceKey === surfaceKey)
      || disc.repos.find(r => r.profile.kind === 'frontend_spa' && !r.profile.surfaceKey && surfaceKey === 'admin');
    if (targetMode !== 'offline' && !primaryFe?.expectedSha) return { verified:false, code:'NO_TARGET', expected:expectedArtifacts,
      reason:'请为该需求绑定对应的前端与候选提交（' + surfaceKey + '），不使用其他端的最新构建。' };

    if (targetMode === 'offline') {
      return {
        verified: false,
        code: 'OFFLINE_MODE',
        source: 'offline',
        expected: expectedArtifacts,
        actual: null,
        missingProof: '离线模式不连接目标运行环境',
        reason: '当前处于离线检查模式',
      };
    }

    if (targetMode === 'local_mock') {
      const wtDir = overrideWorktreePath || primaryFe?.intWorktreePath || '';
      if (!wtDir || !fs.existsSync(wtDir)) {
        return {
          verified: false,
          code: 'WORKTREE_MISSING',
          source: 'local_build_hash',
          expected: expectedArtifacts,
          actual: null,
          missingProof: '本地候选版本 Worktree 不存在',
          reason: `未找到 ${changeId} 绑定的本地工作区，无法核验版本`,
        };
      }
      const distCandidates = ['dist/build/h5', 'dist', 'build'];
      let artifactDir = '';
      for (const rel of distCandidates) {
        const cand = path.join(wtDir, rel);
        if (fs.existsSync(path.join(cand, 'index.html'))) {
          artifactDir = cand;
          break;
        }
      }
      if (!artifactDir) {
        return {
          verified: false,
          code: 'ARTIFACT_NOT_BUILT',
          source: 'local_build_hash',
          expected: expectedArtifacts,
          actual: { worktreePath: wtDir },
          missingProof: '本地静态构建产物 (index.html) 尚未生成',
          reason: `本地候选工作区缺少已构建产物 (${wtDir})`,
        };
      }

      // Read actual git HEAD of the mounted worktree directory (cannot be spoofed by directory name!)
      const headRes = await runGit(wtDir, ['rev-parse', 'HEAD'], 8000);
      const branchRes = await runGit(wtDir, ['rev-parse', '--abbrev-ref', 'HEAD'], 8000);
      const actualSha = headRes.ok ? headRes.stdout.trim() : '';
      const actualBranch = branchRes.ok ? branchRes.stdout.trim() : '';
      const artifactHash = String(computeArtifactHash(artifactDir, 'frontend_spa') || '');

      // Preflight must never mint a build receipt for an old dist.
      let manifest;
      try { manifest = JSON.parse(fs.readFileSync(path.join(artifactDir, '__verify_manifest.json'), 'utf8')); } catch {}
      const clean = await runGit(wtDir, ['status', '--porcelain', '--untracked-files=normal'], 8000);
      const dirty = !clean.ok || Boolean(clean.stdout.trim());
      const conflicts=clean.stdout.split('\n').filter(x=>/^(UU|AA|AU|UA|UD|DU|DD) /.test(x)).map(x=>x.slice(3)).slice(0,4);
      if (dirty || !artifactHash || manifest?.schemaVersion !== 2 || manifest.repoId !== primaryFe?.repo?.id ||
          manifest.changeId !== changeId || manifest.commitSha !== actualSha || manifest.artifactHash !== artifactHash) {
        return { verified:false, code: dirty ? 'WORKTREE_UNCLEAN' : 'MISSING_VERSION_PROOF', expected:expectedArtifacts,
          source:'local_build_hash', actual:{branch:actualBranch,commit:actualSha,artifactDir,artifactHash}, reason:conflicts.length ?
          '当前集成分支存在合并冲突：'+conflicts.join('、')+'。保留已有构建供本地试跑，解决冲突后请重新构建。' : dirty ?
          '候选工作区有未提交修改、合并冲突或无法读取。请先确认候选提交，保留当前现场，重新构建。' :
          '缺少与当前提交、页面文件内容匹配的构建记录。请在 03 重新构建该端，再回来核验。' };
      }
      const expectedSha = primaryFe?.expectedSha || '';
      const expectedBranch = primaryFe?.intBranch || '';

      if (!actualSha || !expectedSha || actualSha !== expectedSha) {
        return {
          verified: false,
          code: 'VERSION_MISMATCH',
          source: 'local_build_hash',
          expected: expectedArtifacts,
          actual: {
            branch: actualBranch,
            commit: actualSha,
            artifactHash,
            artifactDir,
            worktreePath: wtDir,
          },
          digest: `${actualSha}:${artifactHash}`,
          missingProof: null,
          reason: `目标版本不匹配：期望 ${expectedBranch}@${expectedSha.slice(0, 8)}，实测挂载 ${actualBranch || 'unknown'}@${actualSha.slice(0, 8) || 'missing'}`,
        };
      }

      return {
        verified: true,
        code: 'VERIFIED',
        source: 'local_build_hash',
        expected: expectedArtifacts,
        actual: {
          branch: actualBranch,
          commit: actualSha,
          artifactHash,
          artifactDir,
          worktreePath: wtDir,
          manifest,
        },
        digest: `${actualSha}:${artifactHash}`,
        reason: `已核实本地候选产物 ${actualBranch}@${actualSha.slice(0, 8)} (${artifactHash.slice(0, 14) || 'local'})`,
      };
    }

    // Compare the live build receipt against all affected repositories.
    let liveManifest = null;
    if (targetUrl && /^https?:\/\//i.test(targetUrl)) {
      try {
        const mfUrl = new URL('/__verify_manifest.json', targetUrl).toString();
        const r = await fetch(mfUrl, { redirect: 'error', signal: AbortSignal.timeout(3000) });
        if (r.ok) {
          const parsed = await r.json().catch(() => null);
          if (parsed && (parsed.commitSha || parsed.commit || parsed.version)) {
            liveManifest = parsed;
          }
        }
      } catch {}
    }

    // Worktree metadata alone does not prove what the target serves.
    if (!liveManifest) {
      return {
        verified: false,
        code: 'MISSING_VERSION_PROOF',
        source: 'deploy_manifest',
        expected: expectedArtifacts,
        actual: null,
        missingProof: `${targetUrl || '目标部署'} 缺少 /__verify_manifest.json 或可信部署版本接口`,
        reason: '目标部署缺少可信版本证明（页面可打开或分支已推送不足以证明版本匹配），已阻止业务操作',
      };
    }

    const actualCommit = String(liveManifest.commitSha || liveManifest.commit || '').trim();
    const expectedSha = primaryFe?.expectedSha || '';
    const expectedBranch = primaryFe?.intBranch || '';
    const matched = Boolean(
      actualCommit
      && expectedSha && actualCommit === expectedSha && liveManifest.repoId === primaryFe?.repo?.id
      && expectedArtifacts.every(a => a.repoId === primaryFe.repo.id || liveManifest.artifacts?.some(x => x.repoId === a.repoId && x.commit === a.commit)),
    );

    if (!matched) {
      return {
        verified: false,
        code: 'VERSION_MISMATCH',
        source: liveManifest.source || 'deploy_manifest',
        expected: expectedArtifacts,
        actual: liveManifest,
        digest: actualCommit,
        reason: `测试部署版本不匹配：期望 ${expectedBranch}@${expectedSha.slice(0, 8)}，实测部署 ${liveManifest.branch || 'unknown'}@${actualCommit.slice(0, 8)}`,
      };
    }

    return {
      verified: true,
      code: 'VERIFIED',
      source: liveManifest.source || 'deploy_manifest',
      expected: expectedArtifacts,
      actual: liveManifest,
      digest: actualCommit,
      reason: `已核实测试部署版本 ${liveManifest.branch || expectedBranch}@${actualCommit.slice(0, 8)}`,
    };
  }

  return {
    discoverChangeRepos,
    inspectEnvAlignment,
    ensureChangeRuntime,
    startAlignJob,
    getAlignJob,
    writeBuildManifest,
    verifyTargetVersionProof,
  };
}
