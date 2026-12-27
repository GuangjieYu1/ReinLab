// Tier 2 Benchmark Adapter: Official ByteDance-Seed/Multi-SWE-bench (Go + TypeScript).
// Supports controlled A/B comparison (`baseline` lexical localization vs `engr` CodeGraph 2-hop dependency expansion)
// under identical tasks, model, and budget protocol.
import fs from 'node:fs';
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
} = {}) {
  const { meta, tasks: officialTasks, oracle } = await fetchMultiSweSubset({ subset, limit, benchDataRoot });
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

      const repair = await runRepairAgent({
        worktreePath: wtDir,
        issueText: inst.problem_statement,
        repoName: inst.repo,
        variant,
        model,
        budget,
        maxRounds: 2,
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

      // Reset worktree to clean base_commit before official patch + test_patch evaluation
      execFileSync('git', ['checkout', '--', '.'], { cwd: wtDir, stdio: 'pipe' });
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
