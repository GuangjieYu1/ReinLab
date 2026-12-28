// Tier 2 Benchmark Adapter: Official ByteDance-Seed/Multi-SWE-bench (Go + TypeScript).
// Supports controlled A/B comparison (`baseline` lexical localization vs `engr` CodeGraph 2-hop dependency expansion)
// under identical tasks, model, and budget protocol.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { runRepairAgent } from '../../lib/repair-agent.mjs';
import { emptyUsageSnapshot } from '../budget.mjs';

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST_PATH = path.join(HERE, '..', 'manifests', 'multi-swe.json');
const EVAL_SCRIPT = path.join(HERE, '..', 'harness', 'multi_eval.py');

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
    const cacheDir = path.join(os.tmpdir(), 'reinlab-bench-dep-cache', safeKey);
    const cachedNm = path.join(cacheDir, 'node_modules');
    if (!fs.existsSync(cachedNm)) {
      fs.mkdirSync(cacheDir, { recursive: true });
      for (const f of ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', '.npmrc']) {
        const src = path.join(worktreePath, f);
        if (fs.existsSync(src)) fs.copyFileSync(src, path.join(cacheDir, f));
      }
      try {
        execFileSync('bash', ['-lc', 'export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"; npm install --ignore-scripts --no-audit --no-fund'], {
          cwd: cacheDir,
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
      const shellCmd = `export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"; ${command}`;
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
      const repair = await runRepairAgent({
        worktreePath: wtDir,
        issueText: inst.problem_statement,
        repoName: inst.repo,
        variant,
        model,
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

      // Reset worktree cleanly (including any newly created files) while preserving prewarmed node_modules symlink
      execFileSync('git', ['reset', '--hard', 'HEAD'], { cwd: wtDir, stdio: 'pipe' });
      execFileSync('git', ['clean', '-fd', '-e', 'node_modules'], { cwd: wtDir, stdio: 'pipe' });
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
