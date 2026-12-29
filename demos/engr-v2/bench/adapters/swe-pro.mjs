// Tier 1B Benchmark Adapter: Official ScaleAI/SWE-bench_Pro (V2 Public Split & HARD-51, Go/Python/JS/TS).
// Strictly enforces Scale AI's locked V2 protocol:
// - Agent runs strictly offline (--network none container + history-free /tmp repo extracted from official image).
// - Verifier NEVER runs in the agent's sandbox; captured model.patch is re-graded in a pristine fresh container.
// - Auto-cleans Docker containers and images after each task (unless keepImages=true) to protect host RAM/disk.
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
const MANIFEST_PATH = path.join(HERE, '..', 'manifests', 'swe-pro.json');
const EVAL_SCRIPT = path.join(HERE, '..', 'harness', 'swe_pro_eval.py');
const DSH_APP = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness';
const DSH_ASAR = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar';
const DSH_CLI = `${DSH_ASAR}/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js`;
const DSH_MODEL_PATCH = path.join(REPO_ROOT, 'tooling', 'handoff', 'dsh-model-patch.yml');

export const BENCHMARK_NAME = 'swe-bench-pro';

function venvPython(benchDataRoot) {
  const py = path.join(benchDataRoot, 'venv', 'bin', 'python');
  if (!fs.existsSync(py)) {
    throw new Error(`Isolated benchmark venv missing at ${py}`);
  }
  return py;
}

async function fetchSweProSubset({ subset, limit, benchDataRoot }) {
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

async function ensureProImagePulled(image) {
  try {
    execFileSync('docker', ['image', 'inspect', image], { stdio: 'pipe', timeout: 10000 });
    return true;
  } catch {
    try {
      await execFileAsync('docker', ['pull', '--platform', 'linux/amd64', image], { timeout: 600000, maxBuffer: 16 * 1024 * 1024 });
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Start a strictly offline (--network none) SWE-bench Pro V2 dev container and extract its
 * sanitized /app (or /testbed) repository into an isolated /tmp directory for host tools & clean git diff.
 */
async function createSweProSandbox({ image, instanceId, runId }) {
  const pulled = await ensureProImagePulled(image);
  if (!pulled) return null;

  const safeId = instanceId.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 32);
  const cname = `reinlab-swepro-dev-${safeId}-${Date.now().toString(36)}`;
  const hostDir = path.join(os.tmpdir(), `reinlab-swepro-${runId}-${safeId}`);
  fs.rmSync(hostDir, { recursive: true, force: true });
  fs.mkdirSync(hostDir, { recursive: true });

  try {
    await execFileAsync('docker', ['run', '-d', '--network', 'none', '--platform', 'linux/amd64', '--name', cname, image, 'sleep', '7200'], { timeout: 45000 });
    // Detect repo directory inside official image (/app or /testbed)
    const { stdout: dirOut } = await execFileAsync('docker', ['exec', cname, 'bash', '-lc', 'if [ -d /app/.git ]; then echo /app; elif [ -d /testbed/.git ]; then echo /testbed; elif [ -d /app ]; then echo /app; else echo /testbed; fi'], { timeout: 20000 });
    const containerRepoDir = dirOut.trim() || '/app';
    // Strip any remotes inside container
    await execFileAsync('docker', ['exec', cname, 'bash', '-lc', `git -C ${containerRepoDir} remote remove origin 2>/dev/null || true`], { timeout: 15000 }).catch(() => {});

    // Extract clean tracked source tree (no .git history, no huge node_modules/.venv) via tar pipe for speed!
    const tarCmd = `docker exec ${cname} tar -C ${containerRepoDir} --exclude='.git' --exclude='node_modules' --exclude='__pycache__' --exclude='.venv' --exclude='vendor' -cf - . | tar -C "${hostDir}" -xf -`;
    await execFileAsync('bash', ['-lc', tarCmd], { timeout: 180000, maxBuffer: 16 * 1024 * 1024 });

    // Initialize clean single-commit local git repo in hostDir for surgical diff & CodeGraph git ls-files
    execFileSync('git', ['init', '-q'], { cwd: hostDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'bench@reinlab.local'], { cwd: hostDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'ReinLab Bench'], { cwd: hostDir, stdio: 'pipe' });
    execFileSync('git', ['add', '-A'], { cwd: hostDir, stdio: 'pipe' });
    execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'base'], { cwd: hostDir, stdio: 'pipe' });

    let lastSynced = new Set();
    let consecutiveDaemonErrors = 0;

    return {
      containerName: cname,
      containerRepoDir,
      worktreePath: hostDir,
      isHealthy() {
        return consecutiveDaemonErrors < 2;
      },
      async run(command, { modifiedFiles = [] } = {}) {
        const t0 = Date.now();
        try {
          const { stdout: st } = await execFileAsync('docker', ['inspect', '-f', '{{.State.Running}}', cname], { timeout: 8000 });
          if (st.trim() !== 'true') {
            await execFileAsync('docker', ['start', cname], { timeout: 15000 }).catch(() => {});
          }
        } catch {}

        const curSet = new Set(modifiedFiles);
        for (const prev of lastSynced) {
          if (!curSet.has(prev)) {
            await execFileAsync('docker', ['exec', cname, 'git', '-C', containerRepoDir, 'checkout', '--', prev], { timeout: 15000 }).catch(() => {});
          }
        }
        for (const rel of modifiedFiles) {
          const hostAbs = path.join(hostDir, rel);
          if (fs.existsSync(hostAbs)) {
            const parentInContainer = path.posix.dirname(`${containerRepoDir}/${rel}`);
            await execFileAsync('docker', ['exec', cname, 'mkdir', '-p', parentInContainer], { timeout: 10000 }).catch(() => {});
            await execFileAsync('docker', ['cp', hostAbs, `${cname}:${containerRepoDir}/${rel}`], { timeout: 15000 }).catch(() => {});
          }
        }
        lastSynced = curSet;

        const shellCmd = `export PATH="/opt/miniconda3/envs/testbed/bin:/opt/miniconda3/bin:/usr/local/go/bin:/root/go/bin:$PATH"; cd ${containerRepoDir} && ${command}`;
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
        fs.rmSync(hostDir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    await execFileAsync('docker', ['rm', '-f', cname], { timeout: 20000 }).catch(() => {});
    fs.rmSync(hostDir, { recursive: true, force: true });
    throw err;
  }
}

async function runHeadlessDshSwePro({ sandbox, issueText, repoName, logPath, timeoutMs = 1800000 }) {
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

  const helperScript = path.join(os.tmpdir(), `reinlab-dsh-pro-${sandbox.containerName}.sh`);
  const scriptBody = `#!/usr/bin/env bash
set -e
CNAME="${sandbox.containerName}"
WT="${sandbox.worktreePath}"
CDIR="${sandbox.containerRepoDir}"
for f in $(git -C "$WT" diff --name-only; git -C "$WT" ls-files --others --exclude-standard); do
  if [ -f "$WT/$f" ]; then
    DIR=$(dirname "$CDIR/$f")
    docker exec "$CNAME" mkdir -p "$DIR" >/dev/null
    docker cp "$WT/$f" "$CNAME:$CDIR/$f" >/dev/null
  fi
done
docker exec "$CNAME" bash -lc 'export PATH="/opt/miniconda3/envs/testbed/bin:/opt/miniconda3/bin:/usr/local/go/bin:/root/go/bin:$PATH"; cd '"$CDIR"' && '"$*"
`;
  fs.writeFileSync(helperScript, scriptBody, { mode: 0o755 });

  const prompt = [
    `You are solving a real engineering task in repository ${repoName} (checked out in current working directory).`,
    `STRICT INTEGRITY RULE: You are in an air-gapped offline benchmark environment. NEVER attempt to access GitHub, PyPI, npm, or the internet, and NEVER read files outside the current workspace.`,
    `Read the specification, requirements, and interface contracts carefully. Reproduce, identify the root cause across all affected files, edit/create ONLY production source files (leave existing test files clean and remove any temporary files), verify against existing repository tests using the offline container helper below, and finish.`,
    `To run tests/builds inside the prebuilt offline container (auto-syncs your edits into ${sandbox.containerRepoDir}):\n  bash ${helperScript} '<command>'`,
    `\n## Task Specification\n${String(issueText || '').slice(0, 14000)}`,
  ].join('\n\n');

  const dshArgs = [
    DSH_CLI,
    '--profile', 'headless',
    ...(fs.existsSync(DSH_MODEL_PATCH) ? ['--patch', DSH_MODEL_PATCH] : []),
    '--permission-mode', 'workspace-write',
    '--approval-policy', 'never',
    prompt,
  ];

  try {
    const res = await new Promise((resolve) => {
      const child = spawn(DSH_APP, dshArgs, {
        cwd: sandbox.worktreePath,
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

    // Track any newly created non-test production files so git diff includes them
    const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], { cwd: sandbox.worktreePath, encoding: 'utf8' })
      .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    for (const u of untracked) {
      if (!/(?:^|\/)(?:tests?|__tests__)(?:\/|$)|(?:_test\.go|\.test\.[jt]sx?|\.spec\.[jt]sx?|test_[^/]+\.py)$/i.test(u)) {
        execFileSync('git', ['add', '-N', '--', u], { cwd: sandbox.worktreePath, stdio: 'pipe' });
      }
    }
    const changed = execFileSync('git', ['diff', '--name-only'], { cwd: sandbox.worktreePath, encoding: 'utf8' })
      .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const patch = execFileSync('git', ['diff'], { cwd: sandbox.worktreePath, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });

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
  } finally {
    fs.rmSync(helperScript, { force: true });
  }
}

export async function prepareSwePro({ subset = 'hard', limit = 6, benchDataRoot }) {
  const { meta } = await fetchSweProSubset({ subset, limit, benchDataRoot });
  return meta;
}

export async function runSweProBenchmark({
  subset = 'hard',
  limit = 3,
  variant = 'engr',
  model = 'opencode-go/deepseek-v4.1-flash',
  reasoningEffort = 'high',
  budget,
  benchDataRoot,
  runDir,
  runId,
  instanceIds = [],
  cleanupImages = true,
} = {}) {
  const { meta, tasks: fetchedTasks, oracle } = await fetchSweProSubset({
    subset,
    limit: instanceIds.length ? 650 : limit,
    benchDataRoot,
  });
  const officialTasks = instanceIds.length
    ? fetchedTasks.filter((t) => instanceIds.includes(t.instance_id))
    : fetchedTasks;

  const py = venvPython(benchDataRoot);
  const progressLog = path.join(runDir, 'progress.log');
  const logLine = (msg) => {
    try { fs.appendFileSync(progressLog, `[${new Date().toISOString()}] ${msg}\n`, 'utf8'); } catch {}
  };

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

    let sandbox = null;
    try {
      logLine(`START ${inst.instance_id} (${inst.repo} [${inst.language}])`);
      sandbox = await createSweProSandbox({
        image: inst.docker_image,
        instanceId: inst.instance_id,
        runId,
      });
      if (!sandbox) {
        logLine(`IMAGE_PULL_FAILED ${inst.instance_id}`);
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
        continue;
      }
      logLine(`SANDBOX_READY ${inst.instance_id} containerDir=${sandbox.containerRepoDir}`);

      const repair = variant === 'dsh'
        ? await runHeadlessDshSwePro({
          sandbox,
          issueText: inst.problem_statement,
          repoName: inst.repo,
          logPath: path.join(runDir, `${inst.instance_id}.dsh.log`),
        })
        : await runRepairAgent({
          worktreePath: sandbox.worktreePath,
          issueText: inst.problem_statement,
          repoName: inst.repo,
          variant,
          model,
          reasoningEffort,
          budget,
          testRunner: sandbox,
          maxTurns: 40,
          tracePath: path.join(runDir, `${inst.instance_id}.trace.jsonl`),
        });

      // Immediately close dev sandbox before pristine official grading (Scale AI locked protocol!)
      await sandbox.close();
      sandbox = null;

      logLine(`REPAIR_DONE ${inst.instance_id} ok=${repair.ok} status=${repair.status} attempts=${repair.attempts} files=${(repair.changedFiles || []).join(',')}`);

      if (!repair.ok || !repair.patch.trim()) {
        if (cleanupImages) {
          await execFileAsync('docker', ['rmi', '-f', inst.docker_image], { timeout: 60000 }).catch(() => {});
        }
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

      const patchFile = path.join(runDir, `${inst.instance_id}.patch`);
      fs.writeFileSync(patchFile, repair.patch, 'utf8');
      predictions.push({
        instance_id: inst.instance_id,
        model_name_or_path: `reinlab-engr-${variant}-${model}`,
        model_patch: repair.patch,
      });

      // Official Pristine Container Grading + Auto-Cleanup Image!
      const evalWorkDir = path.join(runDir, 'swepro-eval', inst.instance_id);
      const evalArgs = [
        EVAL_SCRIPT, 'evaluate',
        '--instance-id', inst.instance_id,
        '--image', inst.docker_image,
        '--patch-file', patchFile,
        '--manifest', MANIFEST_PATH,
        '--work-dir', evalWorkDir,
        '--timeout-sec', '1800',
      ];
      if (cleanupImages) evalArgs.push('--cleanup-image');

      let evalRes = { evaluated: false, resolved: false, patchApplied: false };
      try {
        const { stdout } = await execFileAsync(py, evalArgs, { timeout: 1920000, maxBuffer: 16 * 1024 * 1024 });
        evalRes = JSON.parse(stdout.trim().split('\n').pop());
      } catch (e) {
        evalRes = { evaluated: false, resolved: false, patchApplied: true, error: String(e?.message || e).slice(0, 260) };
        if (cleanupImages) {
          await execFileAsync('docker', ['rmi', '-f', inst.docker_image], { timeout: 60000 }).catch(() => {});
        }
      }

      logLine(`EVAL_DONE ${inst.instance_id} evaluated=${evalRes.evaluated} resolved=${evalRes.resolved} f2p=${evalRes.failToPass?.passed ?? '?'}/${evalRes.failToPass?.total ?? '?'}`);

      const latencyMs = Date.now() - t0;
      const resolved = Boolean(evalRes.resolved);
      const f2p = evalRes.failToPass || { passed: 0, total: 0 };
      const p2p = evalRes.passToPass || { passed: 0, total: 0 };
      const hasRegression = p2p.total > 0 && p2p.passed < p2p.total;
      const status = !evalRes.evaluated ? 'infra_error' : (resolved ? 'passed' : 'failed');
      const attribution = !evalRes.evaluated ? 'infra_error' : (resolved ? null : (!evalRes.patchApplied ? 'patch_failed' : hasRegression ? 'test_regression' : 'task_unsolved'));

      tasks.push({
        taskId: inst.instance_id,
        repo: inst.repo,
        baseCommit: inst.base_commit,
        status,
        latencyMs,
        attribution,
        groundTruth: null,
        prediction: null,
        officialScore: evalRes.evaluated ? (resolved ? 1 : 0) : null,
        rootCauseHit: null,
        attempts: repair.attempts || 1,
        usage: repair.usage || emptyUsageSnapshot(),
        evidenceRef: patchFile,
        topFiles: repair.topFiles || [],
        goldFiles,
        failToPass: f2p,
        passToPass: p2p,
      });
    } catch (err) {
      if (sandbox) await sandbox.close().catch(() => {});
      if (cleanupImages) {
        await execFileAsync('docker', ['rmi', '-f', inst.docker_image], { timeout: 60000 }).catch(() => {});
      }
      logLine(`INFRA_ERR ${inst.instance_id} ${String(err?.message || err).slice(0, 180)}`);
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
