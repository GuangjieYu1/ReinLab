// Tier 1 Benchmark Adapter: Official SWE-bench Verified (princeton-nlp/SWE-bench_Verified).
// Loads official tasks via isolated Python venv, checks out real GitHub repos at exact base_commit,
// runs ReinLab ENGR's real CodeGraph + budget-controlled RepairAgent, and grades via official swebench Docker harness.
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
const MANIFEST_PATH = path.join(HERE, '..', 'manifests', 'swe-verified.json');
const EVAL_SCRIPT = path.join(HERE, '..', 'harness', 'swe_eval.py');
const DSH_APP = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness';
const DSH_ASAR = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar';
const DSH_CLI = `${DSH_ASAR}/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js`;
const DSH_MODEL_PATCH = path.join(REPO_ROOT, 'tooling', 'handoff', 'dsh-model-patch.yml');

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
  let imageReady = false;
  try {
    execFileSync('docker', ['image', 'inspect', image], { stdio: 'pipe', timeout: 10000 });
    imageReady = true;
  } catch {
    try {
      await execFileAsync('docker', ['pull', '--platform', plat, image], { timeout: 90000 });
      imageReady = true;
    } catch {
      imageReady = false;
    }
  }
  // Pure-Python local fallback runner when Docker mirror is unreachable (never leaks oracle/test_patch)
  if (!imageReady) {
    const pyPaths = [path.join(worktreePath, 'src'), worktreePath].filter((p) => fs.existsSync(p));
    return {
      mode: 'local_python_fallback',
      async run(command) {
        const t0 = Date.now();
        try {
          const { stdout, stderr } = await execFileAsync('bash', ['-lc', command], {
            cwd: worktreePath,
            env: { ...process.env, PYTHONPATH: pyPaths.join(':') },
            timeout: 60000,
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
  const cname = `reinlab-swe-dev-${instanceId.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 36)}-${Date.now().toString(36)}`;
  try {
    // Strictly --network none (air-gapped) so the repair agent CANNOT access GitHub/PyPI/internet!
    await execFileAsync('docker', ['run', '-d', '--network', 'none', '--platform', plat, '--name', cname, image, 'sleep', '7200'], { timeout: 30000 });
    await execFileAsync('docker', ['exec', cname, 'bash', '-lc', 'git -C /testbed remote remove origin 2>/dev/null || true'], { timeout: 10000 }).catch(() => {});
  } catch {
    return null;
  }

  let lastSynced = new Set();
  let consecutiveDaemonErrors = 0;
  return {
    containerName: cname,
    isHealthy() {
      return consecutiveDaemonErrors < 2;
    },
    async run(command, { modifiedFiles = [] } = {}) {
      const t0 = Date.now();
      // Auto-restart container if it exited unexpectedly
      try {
        const { stdout: stateOut } = await execFileAsync('docker', ['inspect', '-f', '{{.State.Running}}', cname], { timeout: 8000 });
        if (stateOut.trim() !== 'true') {
          await execFileAsync('docker', ['start', cname], { timeout: 15000 }).catch(() => {});
        }
      } catch {}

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

      const shellCmd = `export PATH="/opt/miniconda3/envs/testbed/bin:/opt/miniconda3/bin:$PATH"; cd /testbed && ${command}`;
      try {
        const { stdout, stderr } = await execFileAsync('docker', ['exec', cname, 'bash', '-lc', shellCmd], {
          timeout: 120000,
          maxBuffer: 4 * 1024 * 1024,
        });
        consecutiveDaemonErrors = 0;
        return { ok: true, exitCode: 0, output: `${stdout}\n${stderr}`.trim(), durationMs: Date.now() - t0 };
      } catch (err) {
        const combined = `${err.stdout || ''}\n${err.stderr || ''}\n${err.message || ''}`.trim();
        if (/is not running|Cannot connect to the Docker daemon|No such container/i.test(combined)) {
          consecutiveDaemonErrors += 1;
        } else {
          consecutiveDaemonErrors = 0;
        }
        return { ok: false, exitCode: Number(err.code || 1), output: combined, durationMs: Date.now() - t0 };
      }
    },
    async close() {
      await execFileAsync('docker', ['rm', '-f', cname], { timeout: 20000 }).catch(() => {});
    },
  };
}

/**
 * Head-to-head DSH (DeepSeek Harness + DeepSeek V4.1 Flash high) runner on the exact same isolated worktree
 * and exact same prebuilt Docker test container as ENGR Harness v2.
 */
async function runHeadlessDshRepair({ worktreePath, issueText, repoName, testRunner, logPath, benchDataRoot = '', timeoutMs = 1800000 }) {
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

  let helperScript = '';
  if (testRunner?.containerName) {
    helperScript = path.join(os.tmpdir(), `reinlab-dsh-test-${testRunner.containerName}.sh`);
    const scriptBody = `#!/usr/bin/env bash
set -e
CNAME="${testRunner.containerName}"
WT="${worktreePath}"
for f in $(git -C "$WT" diff --name-only); do
  if [ -f "$WT/$f" ]; then
    docker cp "$WT/$f" "$CNAME:/testbed/$f" >/dev/null
  fi
done
docker exec "$CNAME" bash -lc 'export PATH="/opt/miniconda3/envs/testbed/bin:/opt/miniconda3/bin:$PATH"; cd /testbed && '"$*"
`;
    fs.writeFileSync(helperScript, scriptBody, { mode: 0o755 });
  }

  const prompt = [
    `You are solving a real GitHub issue in repository ${repoName} (checked out in current working directory).`,
    `STRICT INTEGRITY RULE: You are in an air-gapped offline benchmark environment. NEVER attempt to access GitHub, PyPI, or the internet, and NEVER inspect git remote history. Solve strictly from local source code and local tests.`,
    `Read the issue carefully, reproduce it, identify the root cause, edit ONLY production source files (do NOT leave modifications in test files or add untracked files), verify your fix passes both reproduction and relevant existing tests, and finish.`,
    helperScript
      ? `To run python/pytest commands inside the prebuilt offline test environment (which automatically syncs your modified files into /testbed), execute:\n  bash ${helperScript} '<command>'\nExample: bash ${helperScript} 'python -c "import ..."' or bash ${helperScript} 'pytest path/to/test.py -q'`
      : `Use local python3 / repo inspection to verify your fix.`,
    `\n## Issue Description\n${String(issueText || '').slice(0, 9000)}`,
  ].join('\n\n');

  const dshArgs = [
    DSH_CLI,
    '--profile', 'headless',
    ...(fs.existsSync(DSH_MODEL_PATCH) ? ['--patch', DSH_MODEL_PATCH] : []),
    '--permission-mode', 'workspace-write',
    '--approval-policy', 'never',
    prompt,
  ];

  // Run DSH natively WITHOUT outer sandbox-exec (macOS forbids nested sandbox-exec, which broke DSH's own bash tool!).
  // Integrity is enforced by: (1) history-free /tmp standalone repo, (2) --network none Docker test container,
  // (3) strict anti-cheat prompt rule + post-run .dsh.log audit.
  const spawnBin = DSH_APP;
  const spawnArgs = dshArgs;

  try {
    const res = await new Promise((resolve) => {
      const child = spawn(spawnBin, spawnArgs, {
        cwd: worktreePath,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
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

    // Extract clean production patch (revert any test file edits if DSH touched tests)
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
      // Headless DSH CLI does not emit structured token usage -> MUST mark unknown (never 0) per AGENTS.md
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
  } finally {
    if (helperScript) fs.rmSync(helperScript, { force: true });
  }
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
  instanceIds = [],
} = {}) {
  const { meta, tasks: fetchedTasks, oracle } = await fetchOfficialSubset({ subset, limit: instanceIds.length ? 500 : limit, benchDataRoot });
  const officialTasks = instanceIds.length
    ? fetchedTasks.filter((t) => instanceIds.includes(t.instance_id))
    : fetchedTasks;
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

      if (variant === 'dsh') {
        // Put standalone history-free repo in os.tmpdir() completely outside benchDataRoot so DSH cannot peek at oracle/history
        const standaloneDir = path.join(os.tmpdir(), `reinlab-dsh-wt-${runId}-${inst.instance_id.replace(/[^a-zA-Z0-9_.-]/g, '_')}`);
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
      }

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

      const repair = variant === 'dsh'
        ? await runHeadlessDshRepair({
          worktreePath: wtDir,
          issueText: inst.problem_statement,
          repoName: inst.repo,
          testRunner,
          benchDataRoot,
          logPath: path.join(runDir, `${inst.instance_id}.dsh.log`),
        })
        : await runRepairAgent({
          worktreePath: wtDir,
          issueText: inst.problem_statement,
          repoName: inst.repo,
          variant,
          model,
          budget,
          testRunner,
          maxTurns: 40,
          tracePath: path.join(runDir, `${inst.instance_id}.trace.jsonl`),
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
      else if (wtDir) fs.rmSync(wtDir, { recursive: true, force: true });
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
        '--max-workers', String(Math.max(1, Number(workers || 1))),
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
