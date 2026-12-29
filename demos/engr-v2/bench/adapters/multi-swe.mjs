// Tier 2 Benchmark Adapter: Official ByteDance-Seed/Multi-SWE-bench (Go + TypeScript).
// Supports controlled A/B comparison (`baseline` lexical localization vs `engr` CodeGraph 2-hop dependency expansion)
// under identical tasks, model, and budget protocol.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { runRepairAgent } from '../../lib/repair-agent.mjs';
import { emptyUsageSnapshot, RATE_VERSION } from '../budget.mjs';

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../../..');
const MANIFEST_PATH = path.join(HERE, '..', 'manifests', 'multi-swe.json');
const EVAL_SCRIPT = path.join(HERE, '..', 'harness', 'multi_eval.py');
const DSH_APP = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness';
const DSH_ASAR = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar';
const DSH_CLI = `${DSH_ASAR}/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js`;
const DSH_MODEL_PATCH = path.join(REPO_ROOT, 'tooling', 'handoff', 'dsh-model-patch.yml');
const CODEX_BIN = process.env.CODEX_BIN || '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';

export const BENCHMARK_NAME = 'multi-swe-bench';

function pythonBin(benchDataRoot) {
  const py = path.join(benchDataRoot, 'venv', 'bin', 'python');
  return fs.existsSync(py) ? py : 'python3';
}

async function fetchMultiSweSubset({ subset, limit, benchDataRoot }) {
  const py = pythonBin(benchDataRoot);
  const cacheDir = path.join(benchDataRoot, 'datasets');
  const outDir = path.join(benchDataRoot, 'datasets', 'extracted');
  const { stdout } = await execFileAsync(py, [
    EVAL_SCRIPT, 'fetch',
    '--subset', subset,
    '--limit', String(limit || 2),
    '--manifest', MANIFEST_PATH,
    '--cache-dir', cacheDir,
    '--out-dir', outDir,
  ], { timeout: 180000, maxBuffer: 16 * 1024 * 1024 });
  const meta = JSON.parse(stdout.trim().split('\n').pop());
  const tasks = JSON.parse(fs.readFileSync(meta.agentPath, 'utf8'));
  const oracle = JSON.parse(fs.readFileSync(meta.oraclePath, 'utf8'));
  return { meta, tasks, oracle };
}

function ensureMultiRepoWorktree({ repo, baseCommit, instanceId, benchDataRoot, runId }) {
  const safeRepo = repo.replace('/', '__');
  const repoCacheDir = path.join(benchDataRoot, 'repositories', safeRepo);
  fs.mkdirSync(path.dirname(repoCacheDir), { recursive: true });
  if (!fs.existsSync(path.join(repoCacheDir, '.git'))) {
    execFileSync('git', ['clone', '--filter=blob:none', `https://github.com/${repo}.git`, repoCacheDir], {
      stdio: 'pipe',
      timeout: 300000,
    });
  }
  try {
    execFileSync('git', ['cat-file', '-e', `${baseCommit}^{commit}`], { cwd: repoCacheDir, stdio: 'pipe' });
  } catch {
    execFileSync('git', ['fetch', '--depth', '1', 'origin', baseCommit], { cwd: repoCacheDir, stdio: 'pipe', timeout: 180000 });
  }
  const wtDir = path.join(benchDataRoot, 'worktrees', runId, instanceId);
  fs.rmSync(wtDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(wtDir), { recursive: true });
  execFileSync('git', ['worktree', 'add', '--detach', wtDir, baseCommit], { cwd: repoCacheDir, stdio: 'pipe', timeout: 120000 });
  return { repoCacheDir, wtDir };
}

function cleanupWorktree(repoCacheDir, wtDir) {
  try {
    execFileSync('git', ['worktree', 'remove', '--force', wtDir], { cwd: repoCacheDir, stdio: 'pipe', timeout: 30000 });
  } catch {
    fs.rmSync(wtDir, { recursive: true, force: true });
  }
}

export async function prepareMultiSwe({ subset = 'smoke', limit = 2, benchDataRoot }) {
  const { meta } = await fetchMultiSweSubset({ subset, limit, benchDataRoot });
  return meta;
}

function prewarmDeps({ language, worktreePath, repo, baseCommit, benchDataRoot }) {
  const safeKey = `${repo.replace('/', '__')}-${String(baseCommit || '').slice(0, 10)}`;
  if (language === 'go') {
    try {
      execFileSync('bash', ['-lc', 'export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"; go mod download'], {
        cwd: worktreePath,
        stdio: 'pipe',
        timeout: 180000,
      });
    } catch {}
    return '';
  }
  if (language === 'ts') {
    const nodeBinDir = path.dirname(process.execPath);
    const fullPath = `${nodeBinDir}:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ''}`;
    // Monorepo / pnpm repos (e.g. vuejs/core) use pnpm's global hardlink store: install directly in worktree in seconds!
    if (fs.existsSync(path.join(worktreePath, 'pnpm-lock.yaml')) || fs.existsSync(path.join(worktreePath, 'pnpm-workspace.yaml'))) {
      try {
        execFileSync('bash', ['-lc', 'CI=true COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install --ignore-scripts --no-frozen-lockfile </dev/null || CI=true COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install --ignore-scripts </dev/null'], {
          cwd: worktreePath,
          env: { ...process.env, PATH: fullPath, CI: 'true', COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' },
          stdio: 'pipe',
          timeout: 300000,
        });
        return '';
      } catch {}
    }
    const cacheDir = path.join(os.tmpdir(), 'reinlab-bench-dep-cache', safeKey);
    const cachedNm = path.join(cacheDir, 'node_modules');
    if (!fs.existsSync(cachedNm)) {
      fs.mkdirSync(cacheDir, { recursive: true });
      for (const f of ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', '.npmrc']) {
        const src = path.join(worktreePath, f);
        if (fs.existsSync(src)) fs.copyFileSync(src, path.join(cacheDir, f));
      }
      try {
        execFileSync('bash', ['-lc', 'npm install --ignore-scripts --no-audit --no-fund'], {
          cwd: cacheDir,
          env: { ...process.env, PATH: fullPath },
          stdio: 'pipe',
          timeout: 300000,
        });
      } catch {}
    }
    if (fs.existsSync(cachedNm)) {
      const targetNm = path.join(worktreePath, 'node_modules');
      if (!fs.existsSync(targetNm)) {
        try { fs.symlinkSync(cachedNm, targetNm, 'dir'); } catch {}
      }
      return cachedNm;
    }
  }
  return '';
}

function createMultiSweTestRunner({ language, worktreePath, benchDataRoot = '', allowedReadPaths = [] }) {
  const isMac = process.platform === 'darwin';
  const nodeBinDir = path.dirname(process.execPath);
  const denyBench = benchDataRoot ? `(deny file-read* (subpath "${benchDataRoot.replace(/"/g, '')}"))` : '';
  const allowDeps = allowedReadPaths
    .filter(Boolean)
    .map((p) => `(allow file-read* (subpath "${p.replace(/"/g, '')}"))`)
    .join('');
  const seatbeltProfile = `(version 1)(allow default)(deny network-outbound)${denyBench}${allowDeps}`;
  return {
    isHealthy: () => true,
    async run(command) {
      const t0 = Date.now();
      const shellCmd = `export PATH="${nodeBinDir}:/opt/homebrew/bin:/usr/local/bin:$PATH"; ${command}`;
      try {
        const { stdout, stderr } = isMac
          ? await execFileAsync('sandbox-exec', ['-p', seatbeltProfile, 'bash', '-lc', shellCmd], {
            cwd: worktreePath,
            timeout: 120000,
            maxBuffer: 4 * 1024 * 1024,
          })
          : await execFileAsync('bash', ['-lc', shellCmd], {
            cwd: worktreePath,
            timeout: 120000,
            maxBuffer: 4 * 1024 * 1024,
          });
        return { ok: true, exitCode: 0, output: `${stdout}\n${stderr}`.trim(), durationMs: Date.now() - t0 };
      } catch (err) {
        const combined = `${err.stdout || ''}\n${err.stderr || ''}\n${err.message || ''}`.trim();
        return { ok: false, exitCode: Number(err.code || 1), output: combined, durationMs: Date.now() - t0 };
      }
    },
    async close() {},
  };
}

async function runHeadlessDshMultiSwe({ worktreePath, issueText, repoName, language, logPath, timeoutMs = 1200000 }) {
  if (!fs.existsSync(DSH_APP) || !fs.existsSync(DSH_ASAR)) {
    return {
      ok: false,
      status: 'infra_error',
      reason: 'DSH app not installed on host',
      patch: '',
      topFiles: [],
      changedFiles: [],
      usage: { usageStatus: 'unknown', tokens: null, estimatedCostCny: null, reservedCny: 0, rateVersion: RATE_VERSION, budgetTripped: false, calls: 0 },
      attempts: 0,
    };
  }

  const testHint = language === 'go'
    ? 'Run `go test ./pkg/...` directly in the workspace (dependencies are pre-downloaded).'
    : 'Run `npx jest ...` or `npx vitest ...` directly in the workspace (`node_modules` is pre-installed).';

  const prompt = [
    `You are solving a real GitHub issue in ${language.toUpperCase()} repository ${repoName} (checked out in current working directory).`,
    `STRICT INTEGRITY RULE: You are in an air-gapped offline benchmark environment. NEVER access GitHub, npm, go proxy, or the internet, and NEVER inspect files outside the current working directory.`,
    `Read the issue carefully, reproduce it, identify the root cause across all affected files, edit/create ONLY production source files (do NOT leave modifications in test files or untracked temporary files), verify with local tests, and finish.`,
    testHint,
    `\n## Issue Description\n${String(issueText || '').slice(0, 11000)}`,
  ].join('\n\n');

  const dshArgs = [
    DSH_CLI,
    '--profile', 'headless',
    ...(fs.existsSync(DSH_MODEL_PATCH) ? ['--patch', DSH_MODEL_PATCH] : []),
    '--permission-mode', 'workspace-write',
    '--approval-policy', 'never',
    prompt,
  ];

  const nodeBinDir = path.dirname(process.execPath);
  const res = await new Promise((resolve) => {
    const child = spawn(DSH_APP, dshArgs, {
      cwd: worktreePath,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', PATH: `${nodeBinDir}:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ''}` },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000).unref();
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n${err.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });

  if (logPath) {
    fs.writeFileSync(logPath, `EXIT=${res.code}\n=== STDOUT ===\n${res.stdout}\n=== STDERR ===\n${res.stderr}\n`, 'utf8');
  }

  // Track newly created production files (ignore node_modules and test files)
  const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], { cwd: worktreePath, encoding: 'utf8' })
    .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  for (const u of untracked) {
    if (u === 'node_modules' || u.startsWith('node_modules/')) continue;
    if (!/(?:^|\/)(?:tests?|__tests__)(?:\/|$)|(?:_test\.go|\.test\.[jt]sx?|\.spec\.[jt]sx?)$/i.test(u)) {
      execFileSync('git', ['add', '-N', '--', u], { cwd: worktreePath, stdio: 'pipe' });
    }
  }
  const changed = execFileSync('git', ['diff', '--name-only'], { cwd: worktreePath, encoding: 'utf8' })
    .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const patch = execFileSync('git', ['diff'], { cwd: worktreePath, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });

  return {
    ok: Boolean(patch.trim()),
    status: patch.trim() ? 'patched' : 'patch_failed',
    rootCause: `DSH headless exit=${res.code}`,
    patch,
    topFiles: changed,
    changedFiles: changed,
    usage: {
      usageStatus: 'unknown',
      tokens: null,
      estimatedCostCny: null,
      reservedCny: 0,
      rateVersion: RATE_VERSION,
      budgetTripped: false,
      calls: 1,
    },
    attempts: 1,
  };
}

async function runHeadlessCodexMultiSwe({
  worktreePath,
  issueText,
  repoName,
  language,
  model = 'gpt-6.3-astra',
  reasoningEffort = 'high',
  logPath,
  timeoutMs = 1200000,
}) {
  if (!fs.existsSync(CODEX_BIN)) {
    return {
      ok: false,
      status: 'infra_error',
      reason: `Codex CLI not found at ${CODEX_BIN}`,
      patch: '',
      topFiles: [],
      changedFiles: [],
      usage: { usageStatus: 'unknown', tokens: null, estimatedCostCny: null, reservedCny: 0, rateVersion: RATE_VERSION, budgetTripped: false, calls: 0 },
      attempts: 0,
    };
  }

  const codexModel = String(model || 'gpt-6.3-astra').replace(/^codex\//i, '');
  const effort = ['low', 'medium', 'high'].includes(String(reasoningEffort || '').toLowerCase())
    ? String(reasoningEffort).toLowerCase()
    : 'high';
  const testHint = language === 'go'
    ? 'Run `go test ./pkg/...` directly in the workspace (dependencies are pre-downloaded).'
    : 'Run `./node_modules/.bin/vitest run ...` or `npx jest ...` directly in the workspace (`node_modules` is pre-installed).';

  const prompt = [
    `You are solving a real GitHub issue in ${language.toUpperCase()} repository ${repoName} (checked out in current working directory).`,
    `STRICT INTEGRITY RULE: You are in an air-gapped offline benchmark environment. NEVER access GitHub, npm, go proxy, or the internet, and NEVER inspect files outside the current working directory.`,
    `Read the issue carefully, reproduce it, identify the root cause across all affected files, edit/create ONLY production source files (do NOT leave modifications in test files or untracked temporary files), verify with local tests, and finish.`,
    testHint,
    `\n## Issue Description\n${String(issueText || '').slice(0, 11000)}`,
  ].join('\n\n');

  const codexArgs = [
    'exec',
    '--skip-git-repo-check',
    '--web-search', 'disabled',
    '-C', worktreePath,
    '-s', 'workspace-write',
    '-m', codexModel,
    '-c', `model_reasoning_effort="${effort}"`,
    prompt,
  ];

  const nodeBinDir = path.dirname(process.execPath);
  const goCacheDir = path.join(os.tmpdir(), 'reinlab-codex-gocache');
  fs.mkdirSync(goCacheDir, { recursive: true });

  const res = await new Promise((resolve) => {
    const child = spawn(CODEX_BIN, codexArgs, {
      cwd: worktreePath,
      env: {
        ...process.env,
        PATH: `${nodeBinDir}:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ''}`,
        GOCACHE: goCacheDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000).unref();
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n${err.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });

  if (logPath) {
    fs.writeFileSync(logPath, `EXIT=${res.code}\n=== STDOUT ===\n${res.stdout}\n=== STDERR ===\n${res.stderr}\n`, 'utf8');
  }

  // Keep only production code edits so test edits never collide with official test_patch apply
  const TEST_RE = /(?:^|\/)(?:tests?|__tests__)(?:\/|$)|(?:_test\.go|\.test\.[jt]sx?|\.spec\.[jt]sx?)$/i;
  const preChanged = execFileSync('git', ['diff', '--name-only'], { cwd: worktreePath, encoding: 'utf8' })
    .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  for (const f of preChanged) {
    if (TEST_RE.test(f)) {
      execFileSync('git', ['checkout', '--', f], { cwd: worktreePath, stdio: 'pipe' });
    }
  }
  const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], { cwd: worktreePath, encoding: 'utf8' })
    .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  for (const u of untracked) {
    if (u === 'node_modules' || u.startsWith('node_modules/')) continue;
    if (!TEST_RE.test(u)) {
      execFileSync('git', ['add', '-N', '--', u], { cwd: worktreePath, stdio: 'pipe' });
    }
  }
  const changed = execFileSync('git', ['diff', '--name-only'], { cwd: worktreePath, encoding: 'utf8' })
    .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const patch = execFileSync('git', ['diff'], { cwd: worktreePath, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });

  return {
    ok: Boolean(patch.trim()),
    status: patch.trim() ? 'patched' : 'patch_failed',
    rootCause: `Codex CLI exit=${res.code}`,
    patch,
    topFiles: changed,
    changedFiles: changed,
    // Codex CLI prints only aggregate token count (not input/output split) -> mark unknown per AGENTS.md (never 0)
    usage: {
      usageStatus: 'unknown',
      tokens: null,
      estimatedCostCny: null,
      reservedCny: 0,
      rateVersion: RATE_VERSION,
      budgetTripped: false,
      calls: 1,
    },
    attempts: 1,
  };
}

export async function runMultiSweBenchmark({
  subset = 'smoke',
  limit = 2,
  variant = 'engr',
  model = 'deepseek-chat',
  reasoningEffort = 'high',
  budget,
  benchDataRoot,
  runDir,
  runId,
  instanceIds = [],
} = {}) {
  const { meta, tasks: fetchedTasks, oracle } = await fetchMultiSweSubset({ subset, limit: instanceIds.length ? 100 : limit, benchDataRoot });
  const officialTasks = instanceIds.length
    ? fetchedTasks.filter((t) => instanceIds.includes(t.instance_id))
    : fetchedTasks;
  const py = pythonBin(benchDataRoot);
  const predictions = [];
  const tasks = [];

  for (const inst of officialTasks) {
    const t0 = Date.now();
    const goldFiles = oracle[inst.instance_id]?.gold_files || [];
    if (budget.isTripped()) {
      tasks.push({
        taskId: inst.instance_id,
        repo: inst.repo,
        baseCommit: inst.base_commit,
        status: 'budget_exhausted',
        latencyMs: 0,
        attribution: 'budget_exhausted',
        groundTruth: null,
        prediction: null,
        officialScore: null,
        rootCauseHit: null,
        attempts: 0,
        usage: emptyUsageSnapshot(),
        evidenceRef: null,
        topFiles: [],
        goldFiles,
      });
      continue;
    }

    let repoCacheDir = '';
    let wtDir = '';
    try {
      const wt = ensureMultiRepoWorktree({
        repo: inst.repo,
        baseCommit: inst.base_commit,
        instanceId: inst.instance_id,
        benchDataRoot,
        runId,
      });
      repoCacheDir = wt.repoCacheDir;
      wtDir = wt.wtDir;

      // Copy to standalone history-free dir in os.tmpdir() so agent cannot inspect future git history or .data/bench
      const standaloneDir = path.join(os.tmpdir(), `reinlab-multiswe-${runId}-${inst.instance_id.replace(/[^a-zA-Z0-9_.-]/g, '_')}`);
      fs.rmSync(standaloneDir, { recursive: true, force: true });
      fs.cpSync(wtDir, standaloneDir, { recursive: true, filter: (src) => path.basename(src) !== '.git' });
      execFileSync('git', ['init', '-q'], { cwd: standaloneDir, stdio: 'pipe' });
      execFileSync('git', ['config', 'user.email', 'bench@reinlab.local'], { cwd: standaloneDir, stdio: 'pipe' });
      execFileSync('git', ['config', 'user.name', 'ReinLab Bench'], { cwd: standaloneDir, stdio: 'pipe' });
      execFileSync('git', ['add', '-A'], { cwd: standaloneDir, stdio: 'pipe' });
      execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'base'], { cwd: standaloneDir, stdio: 'pipe' });
      cleanupWorktree(repoCacheDir, wtDir);
      repoCacheDir = '';
      wtDir = standaloneDir;

      const cachedNm = prewarmDeps({
        language: inst.language,
        worktreePath: wtDir,
        repo: inst.repo,
        baseCommit: inst.base_commit,
        benchDataRoot,
      });

      const testRunner = createMultiSweTestRunner({
        language: inst.language,
        worktreePath: wtDir,
        benchDataRoot,
        allowedReadPaths: cachedNm ? [cachedNm] : [],
      });
      const repair = variant === 'dsh'
        ? await runHeadlessDshMultiSwe({
          worktreePath: wtDir,
          issueText: inst.problem_statement,
          repoName: inst.repo,
          language: inst.language,
          logPath: path.join(runDir, `${inst.instance_id}.dsh.log`),
        })
        : variant === 'codex'
          ? await runHeadlessCodexMultiSwe({
            worktreePath: wtDir,
            issueText: inst.problem_statement,
            repoName: inst.repo,
            language: inst.language,
            model,
            reasoningEffort,
            logPath: path.join(runDir, `${inst.instance_id}.codex.log`),
          })
          : await runRepairAgent({
            worktreePath: wtDir,
            issueText: inst.problem_statement,
            repoName: inst.repo,
            variant,
            model,
            reasoningEffort,
            budget,
            testRunner,
            maxTurns: 36,
            tracePath: path.join(runDir, `${inst.instance_id}.trace.jsonl`),
          });

      if (!repair.ok || !repair.patch.trim()) {
        const attr = repair.status === 'budget_exhausted' ? 'budget_exhausted' : repair.status === 'infra_error' ? 'infra_error' : 'patch_failed';
        tasks.push({
          taskId: inst.instance_id,
          repo: inst.repo,
          baseCommit: inst.base_commit,
          status: attr === 'budget_exhausted' ? 'budget_exhausted' : attr === 'infra_error' ? 'infra_error' : 'failed',
          latencyMs: Date.now() - t0,
          attribution: attr,
          groundTruth: null,
          prediction: null,
          officialScore: attr === 'patch_failed' ? 0 : null,
          rootCauseHit: null,
          attempts: repair.attempts || 0,
          usage: repair.usage || emptyUsageSnapshot(),
          evidenceRef: null,
          topFiles: repair.topFiles || [],
          goldFiles,
        });
        continue;
      }

      predictions.push({
        org: inst.org,
        repo: inst.repo_short,
        number: inst.number,
        fix_patch: repair.patch,
      });

      // Reset worktree cleanly (including any newly created files) while preserving prewarmed node_modules (root & monorepo packages)
      execFileSync('git', ['reset', '--hard', 'HEAD'], { cwd: wtDir, stdio: 'pipe' });
      execFileSync('git', ['clean', '-fd', '-e', 'node_modules', '-e', '**/node_modules'], { cwd: wtDir, stdio: 'pipe' });
      const fixPatchFile = path.join(runDir, `${inst.instance_id}.fix.patch`);
      const testPatchFile = path.join(runDir, `${inst.instance_id}.test.patch`);
      fs.writeFileSync(fixPatchFile, repair.patch, 'utf8');
      fs.writeFileSync(testPatchFile, oracle[inst.instance_id]?.test_patch || '', 'utf8');

      let evalRes = { evaluated: false, resolved: false, patchApplied: false };
      try {
        const { stdout } = await execFileAsync(py, [
          EVAL_SCRIPT, 'eval-patch',
          '--worktree', wtDir,
          '--language', inst.language,
          '--fix-patch', fixPatchFile,
          '--test-patch', testPatchFile,
          '--timeout-sec', '420',
        ], { timeout: 450000, maxBuffer: 8 * 1024 * 1024 });
        evalRes = JSON.parse(stdout.trim().split('\n').pop());
      } catch (e) {
        evalRes = { evaluated: false, resolved: false, patchApplied: true, error: String(e?.message || e).slice(0, 200) };
      }

      const latencyMs = Date.now() - t0;
      const status = !evalRes.evaluated ? 'infra_error' : (evalRes.resolved ? 'passed' : 'failed');
      const attribution = !evalRes.evaluated ? 'infra_error' : (evalRes.resolved ? null : (evalRes.patchApplied ? 'task_unsolved' : 'patch_failed'));

      tasks.push({
        taskId: inst.instance_id,
        repo: inst.repo,
        baseCommit: inst.base_commit,
        status,
        latencyMs,
        attribution,
        groundTruth: null,
        prediction: null,
        officialScore: evalRes.evaluated ? (evalRes.resolved ? 1 : 0) : null,
        rootCauseHit: null,
        attempts: repair.attempts || 1,
        usage: repair.usage || emptyUsageSnapshot(),
        evidenceRef: fixPatchFile,
        topFiles: repair.topFiles || [],
        goldFiles,
      });
    } catch (err) {
      tasks.push({
        taskId: inst.instance_id,
        repo: inst.repo,
        baseCommit: inst.base_commit,
        status: 'infra_error',
        latencyMs: Date.now() - t0,
        attribution: 'infra_error',
        groundTruth: null,
        prediction: null,
        officialScore: null,
        rootCauseHit: null,
        attempts: 0,
        usage: emptyUsageSnapshot(),
        evidenceRef: null,
        topFiles: [],
        goldFiles,
      });
    } finally {
      if (repoCacheDir && wtDir) cleanupWorktree(repoCacheDir, wtDir);
      else if (wtDir) fs.rmSync(wtDir, { recursive: true, force: true });
    }
  }

  const predPath = path.join(runDir, 'predictions.jsonl');
  fs.writeFileSync(predPath, predictions.map((p) => JSON.stringify(p)).join('\n') + (predictions.length ? '\n' : ''), 'utf8');

  return {
    tier: 2,
    benchmarkName: BENCHMARK_NAME,
    subset,
    datasetRevision: meta.datasetRevision,
    model,
    reasoningEffort,
    tasks,
  };
}
