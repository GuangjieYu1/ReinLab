// Tier 1 Benchmark Adapter: Official SWE-bench Verified (princeton-nlp/SWE-bench_Verified).
// Loads official tasks via isolated Python venv, checks out real GitHub repos at exact base_commit,
// runs ReinLab ENGR's real CodeGraph + budget-controlled RepairAgent, and grades via official swebench Docker harness.
import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { runRepairAgent } from '../../lib/repair-agent.mjs';
import { emptyUsageSnapshot } from '../budget.mjs';

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST_PATH = path.join(HERE, '..', 'manifests', 'swe-verified.json');
const EVAL_SCRIPT = path.join(HERE, '..', 'harness', 'swe_eval.py');

export const BENCHMARK_NAME = 'swe-bench-verified';

function venvPython(benchDataRoot) {
  const py = path.join(benchDataRoot, 'venv', 'bin', 'python');
  if (!fs.existsSync(py)) {
    throw new Error(`Isolated SWE-bench venv missing at ${py}; run pip install -r demos/engr-v2/bench/requirements-swe.txt`);
  }
  return py;
}

async function fetchOfficialSubset({ subset, limit, benchDataRoot }) {
  const py = venvPython(benchDataRoot);
  const cacheDir = path.join(benchDataRoot, 'datasets');
  const outDir = path.join(benchDataRoot, 'datasets', 'extracted');
  const { stdout } = await execFileAsync(py, [
    EVAL_SCRIPT, 'fetch',
    '--subset', subset,
    '--limit', String(limit || 0),
    '--manifest', MANIFEST_PATH,
    '--cache-dir', cacheDir,
    '--out-dir', outDir,
  ], { timeout: 180000, maxBuffer: 16 * 1024 * 1024 });
  const meta = JSON.parse(stdout.trim().split('\n').pop());
  const tasks = JSON.parse(fs.readFileSync(meta.agentPath, 'utf8'));
  const oracle = JSON.parse(fs.readFileSync(meta.oraclePath, 'utf8'));
  return { meta, tasks, oracle };
}

function ensureRepoWorktree({ repo, baseCommit, instanceId, benchDataRoot, runId }) {
  const safeRepo = repo.replace('/', '__');
  const repoCacheDir = path.join(benchDataRoot, 'repositories', safeRepo);
  fs.mkdirSync(path.dirname(repoCacheDir), { recursive: true });

  if (!fs.existsSync(path.join(repoCacheDir, '.git'))) {
    execFileSync('git', ['clone', '--filter=blob:none', `https://github.com/${repo}.git`, repoCacheDir], {
      stdio: 'pipe',
      timeout: 300000,
    });
  }
  // Ensure baseCommit is present locally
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

/**
 * Isolated per-instance Docker test runner for SWE-bench Verified.
 * Uses the instance's prebuilt container (with compiled C extensions in /testbed), syncing ONLY modified files
 * via `docker cp` before each test command — ZERO exposure to hidden test_patch or gold patch.
 */
async function createSweDockerTestRunner({ image, worktreePath, instanceId }) {
  if (!image) return null;
  const plat = image.includes('x86_64') ? 'linux/amd64' : 'linux/arm64';
  // Ensure image is pulled locally
  try {
    execFileSync('docker', ['image', 'inspect', image], { stdio: 'pipe', timeout: 10000 });
  } catch {
    try {
      await execFileAsync('docker', ['pull', '--platform', plat, image], { timeout: 90000 });
    } catch {
      return null;
    }
  }
  const cname = `reinlab-swe-dev-${instanceId.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 36)}-${Date.now().toString(36)}`;
  try {
    await execFileAsync('docker', ['run', '-d', '--platform', plat, '--name', cname, image, 'sleep', '1200'], { timeout: 30000 });
  } catch {
    return null;
  }

  let lastSynced = new Set();
  return {
    async run(command, { modifiedFiles = [] } = {}) {
      const t0 = Date.now();
      // Reset previously modified files that were reverted, and copy current modified files into /testbed
      const curSet = new Set(modifiedFiles);
      for (const prev of lastSynced) {
        if (!curSet.has(prev)) {
          await execFileAsync('docker', ['exec', cname, 'git', '-C', '/testbed', 'checkout', '--', prev], { timeout: 15000 }).catch(() => {});
        }
      }
      for (const rel of modifiedFiles) {
        const hostAbs = path.join(worktreePath, rel);
        if (fs.existsSync(hostAbs)) {
          await execFileAsync('docker', ['cp', hostAbs, `${cname}:/testbed/${rel}`], { timeout: 15000 }).catch(() => {});
        }
      }
      lastSynced = curSet;

      const shellCmd = `source /opt/miniconda3/bin/activate testbed 2>/dev/null || true; cd /testbed && ${command}`;
      try {
        const { stdout, stderr } = await execFileAsync('docker', ['exec', cname, 'bash', '-lc', shellCmd], {
          timeout: 90000,
          maxBuffer: 4 * 1024 * 1024,
        });
        return { ok: true, exitCode: 0, output: `${stdout}\n${stderr}`.trim(), durationMs: Date.now() - t0 };
      } catch (err) {
        const combined = `${err.stdout || ''}\n${err.stderr || ''}\n${err.message || ''}`.trim();
        return { ok: false, exitCode: Number(err.code || 1), output: combined, durationMs: Date.now() - t0 };
      }
    },
    async close() {
      await execFileAsync('docker', ['rm', '-f', cname], { timeout: 20000 }).catch(() => {});
    },
  };
}

export async function prepareSweVerified({ subset = 'smoke', limit = 1, validateGold = false, benchDataRoot }) {
  const { meta, tasks, oracle } = await fetchOfficialSubset({ subset, limit, benchDataRoot });
  let goldValidation = null;
  if (validateGold && tasks.length > 0) {
    const first = tasks[0];
    const goldPatch = oracle[first.instance_id]?.gold_patch || '';
    const workDir = path.join(benchDataRoot, 'gold-check');
    fs.mkdirSync(workDir, { recursive: true });
    const predPath = path.join(workDir, 'gold_predictions.jsonl');
    fs.writeFileSync(predPath, JSON.stringify({
      instance_id: first.instance_id,
      model_name_or_path: 'gold-env-check',
      model_patch: goldPatch,
    }) + '\n', 'utf8');
    const py = venvPython(benchDataRoot);
    const { stdout } = await execFileAsync(py, [
      EVAL_SCRIPT, 'evaluate',
      '--predictions', predPath,
      '--instance-ids', first.instance_id,
      '--run-id', `gold-check-${Date.now().toString(36)}`,
      '--work-dir', workDir,
      '--max-workers', '1',
      '--namespace', '',
    ], { timeout: 1800000, maxBuffer: 16 * 1024 * 1024 });
    goldValidation = JSON.parse(stdout.trim().split('\n').pop());
  }
  return {
    datasetRevision: meta.datasetRevision,
    count: tasks.length,
    instanceIds: meta.instanceIds,
    goldValidation,
  };
}

export async function runSweVerifiedBenchmark({
  subset = 'smoke',
  limit = 2,
  variant = 'engr',
  model = 'deepseek-chat',
  reasoningEffort = 'high',
  budget,
  benchDataRoot,
  runDir,
  runId,
  workers = 1,
} = {}) {
  const { meta, tasks: officialTasks, oracle } = await fetchOfficialSubset({ subset, limit, benchDataRoot });
  const predictions = [];
  const draftResults = new Map();

  for (const inst of officialTasks) {
    const t0 = Date.now();
    if (budget.isTripped()) {
      draftResults.set(inst.instance_id, {
        inst,
        status: 'budget_exhausted',
        attribution: 'budget_exhausted',
        latencyMs: 0,
        topFiles: [],
        usage: emptyUsageSnapshot(),
        attempts: 0,
      });
      continue;
    }

    let repoCacheDir = '';
    let wtDir = '';
    let testRunner = null;
    try {
      const wt = ensureRepoWorktree({
        repo: inst.repo,
        baseCommit: inst.base_commit,
        instanceId: inst.instance_id,
        benchDataRoot,
        runId,
      });
      repoCacheDir = wt.repoCacheDir;
      wtDir = wt.wtDir;

      const progressLog = path.join(runDir, 'progress.log');
      const logLine = (msg) => {
        try { fs.appendFileSync(progressLog, `[${new Date().toISOString()}] ${msg}\n`, 'utf8'); } catch {}
      };
      logLine(`START ${inst.instance_id} (${inst.repo})`);
      testRunner = await createSweDockerTestRunner({
        image: inst.image,
        worktreePath: wtDir,
        instanceId: inst.instance_id,
      });
      logLine(`DOCKER_RUNNER ${inst.instance_id} ready=${Boolean(testRunner)}`);

      const repair = await runRepairAgent({
        worktreePath: wtDir,
        issueText: inst.problem_statement,
        repoName: inst.repo,
        variant,
        model,
        budget,
        testRunner,
        maxTurns: 12,
      });
      logLine(`REPAIR_DONE ${inst.instance_id} ok=${repair.ok} status=${repair.status} attempts=${repair.attempts} files=${(repair.changedFiles || []).join(',')}`);
      const latencyMs = Date.now() - t0;

      if (repair.ok && repair.patch.trim()) {
        predictions.push({
          instance_id: inst.instance_id,
          model_name_or_path: `reinlab-engr-${variant}-${model}`,
          model_patch: repair.patch,
        });
      }
      draftResults.set(inst.instance_id, {
        inst,
        repair,
        latencyMs,
        topFiles: repair.topFiles || [],
        usage: repair.usage || emptyUsageSnapshot(),
        attempts: repair.attempts || 0,
      });
    } catch (err) {
      draftResults.set(inst.instance_id, {
        inst,
        status: 'infra_error',
        attribution: 'infra_error',
        error: String(err?.message || err).slice(0, 240),
        latencyMs: Date.now() - t0,
        topFiles: [],
        usage: emptyUsageSnapshot(),
        attempts: 0,
      });
    } finally {
      if (testRunner) await testRunner.close().catch(() => {});
      if (repoCacheDir && wtDir) cleanupWorktree(repoCacheDir, wtDir);
    }
  }

  // Write official predictions.jsonl
  const predPath = path.join(runDir, 'predictions.jsonl');
  fs.writeFileSync(predPath, predictions.map((p) => JSON.stringify(p)).join('\n') + (predictions.length ? '\n' : ''), 'utf8');

  // Run official swebench Docker evaluator on all generated predictions
  let evalReport = { perInstance: {} };
  if (predictions.length > 0) {
    try {
      const py = venvPython(benchDataRoot);
      const evalWorkDir = path.join(runDir, 'swebench-eval');
      const { stdout } = await execFileAsync(py, [
        EVAL_SCRIPT, 'evaluate',
        '--predictions', predPath,
        '--instance-ids', predictions.map((p) => p.instance_id).join(','),
        '--run-id', runId,
        '--work-dir', evalWorkDir,
        '--max-workers', String(Math.max(2, Number(workers || 2))),
        '--timeout-sec', '3600',
      ], { timeout: 3660000, maxBuffer: 16 * 1024 * 1024 });
      evalReport = JSON.parse(stdout.trim().split('\n').pop());
    } catch (err) {
      evalReport = { error: String(err?.message || err).slice(0, 300), perInstance: {} };
    }
  }

  // Build standardized task records (goldFiles read ONLY now, strictly after predictions are frozen!)
  const tasks = officialTasks.map((inst) => {
    const rec = draftResults.get(inst.instance_id);
    const goldFiles = oracle[inst.instance_id]?.gold_files || [];
    if (!rec || rec.status === 'budget_exhausted' || rec.status === 'infra_error') {
      return {
        taskId: inst.instance_id,
        repo: inst.repo,
        baseCommit: inst.base_commit,
        status: rec?.status || 'not_started',
        latencyMs: rec?.latencyMs ?? null,
        attribution: rec?.attribution || 'unknown',
        groundTruth: null,
        prediction: null,
        officialScore: null,
        rootCauseHit: null,
        attempts: rec?.attempts || 0,
        usage: rec?.usage || emptyUsageSnapshot(),
        evidenceRef: null,
        topFiles: rec?.topFiles || [],
        goldFiles,
      };
    }

    if (!rec.repair?.ok) {
      const attr = rec.repair?.status === 'budget_exhausted' ? 'budget_exhausted' : (rec.repair?.status === 'infra_error' ? 'infra_error' : 'patch_failed');
      return {
        taskId: inst.instance_id,
        repo: inst.repo,
        baseCommit: inst.base_commit,
        status: attr === 'budget_exhausted' ? 'budget_exhausted' : attr === 'infra_error' ? 'infra_error' : 'failed',
        latencyMs: rec.latencyMs,
        attribution: attr,
        groundTruth: null,
        prediction: null,
        officialScore: attr === 'patch_failed' ? 0 : null,
        rootCauseHit: null,
        attempts: rec.attempts,
        usage: rec.usage,
        evidenceRef: null,
        topFiles: rec.topFiles,
        goldFiles,
      };
    }

    const ev = evalReport.perInstance?.[inst.instance_id];
    if (!ev || !ev.evaluated) {
      return {
        taskId: inst.instance_id,
        repo: inst.repo,
        baseCommit: inst.base_commit,
        status: 'infra_error',
        latencyMs: rec.latencyMs,
        attribution: 'infra_error',
        groundTruth: null,
        prediction: null,
        officialScore: null,
        rootCauseHit: null,
        attempts: rec.attempts,
        usage: rec.usage,
        evidenceRef: predPath,
        topFiles: rec.topFiles,
        goldFiles,
      };
    }

    const resolved = Boolean(ev.resolved);
    const f2p = ev.failToPass || { passed: 0, total: 0 };
    const p2p = ev.passToPass || { passed: 0, total: 0 };
    const hasRegression = p2p.total > 0 && p2p.passed < p2p.total;
    const attribution = resolved ? null : (!ev.patchApplied ? 'patch_failed' : hasRegression ? 'test_regression' : 'task_unsolved');

    return {
      taskId: inst.instance_id,
      repo: inst.repo,
      baseCommit: inst.base_commit,
      status: resolved ? 'passed' : 'failed',
      latencyMs: rec.latencyMs,
      attribution,
      groundTruth: null,
      prediction: null,
      officialScore: resolved ? 1 : 0,
      rootCauseHit: null,
      attempts: rec.attempts,
      usage: rec.usage,
      evidenceRef: predPath,
      topFiles: rec.topFiles,
      goldFiles,
      failToPass: f2p,
      passToPass: p2p,
    };
  });

  return {
    tier: 1,
    benchmarkName: BENCHMARK_NAME,
    subset,
    datasetRevision: meta.datasetRevision,
    model,
    reasoningEffort,
    tasks,
  };
}
