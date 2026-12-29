// Unified Benchmark Runner orchestrating Tier 1 (SWE-bench Verified), Tier 2 (Multi-SWE-bench),
// Tier 3A (WebArena), and Tier 3B (Real Gitea Fault Injection) with shared budget & standardized scorecards.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createBudgetController, GLOBAL_SESSION_CAP_CNY } from './budget.mjs';
import {
  buildScorecard,
  validateScorecard,
  exportScorecardBundle,
  readGitMetadata,
  toDataTable,
  toTsv,
} from './scorecard.mjs';
import { prepareWebFaults, runWebFaultsBenchmark } from './adapters/web-faults.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');
export const BENCH_DATA_ROOT = path.join(HERE, '..', '.data', 'bench');
export const RUNS_DIR = path.join(BENCH_DATA_ROOT, 'runs');
export const LEDGER_PATH = path.join(BENCH_DATA_ROOT, 'budget-ledger.json');
export const HARNESS_VERSION = 'reinlab-engr-v1.1.0';

async function loadOptionalAdapter(name) {
  if (name === 'swe-verified') return import('./adapters/swe-verified.mjs');
  if (name === 'swe-pro') return import('./adapters/swe-pro.mjs');
  if (name === 'multi-swe') return import('./adapters/multi-swe.mjs');
  if (name === 'webarena') return import('./adapters/webarena.mjs');
  return null;
}

export async function prepareBenchmark({ benchmark, subset = 'smoke', limit = 1, validateGold = false, app = 'gitea' }) {
  fs.mkdirSync(BENCH_DATA_ROOT, { recursive: true });
  if (benchmark === 'web-faults') {
    return prepareWebFaults({ app });
  }
  if (benchmark === 'swe-verified') {
    const mod = await loadOptionalAdapter('swe-verified');
    if (!mod) throw new Error('swe-verified adapter not yet installed (Batch 3)');
    return mod.prepareSweVerified({ subset, limit, validateGold, benchDataRoot: BENCH_DATA_ROOT });
  }
  if (benchmark === 'swe-pro') {
    const mod = await loadOptionalAdapter('swe-pro');
    if (!mod) throw new Error('swe-pro adapter not yet installed');
    return mod.prepareSwePro({ subset, limit, benchDataRoot: BENCH_DATA_ROOT });
  }
  if (benchmark === 'multi-swe') {
    const mod = await loadOptionalAdapter('multi-swe');
    if (!mod) throw new Error('multi-swe adapter not yet installed (Batch 4)');
    return mod.prepareMultiSwe({ subset, limit, benchDataRoot: BENCH_DATA_ROOT });
  }
  if (benchmark === 'webarena') {
    const mod = await loadOptionalAdapter('webarena');
    if (!mod) throw new Error('webarena adapter not yet installed (Batch 4)');
    return mod.prepareWebArena({ subset, limit, benchDataRoot: BENCH_DATA_ROOT });
  }
  throw new Error(`Unknown benchmark: ${benchmark}`);
}

export async function runBenchmark({
  benchmark,
  subset = 'curated',
  limit = 20,
  variant = 'engr',
  model = 'deterministic-kernel',
  reasoningEffort = 'none',
  budgetCny = 1.5,
  globalCapCny = GLOBAL_SESSION_CAP_CNY,
  workers = 1,
  instanceIds = [],
  cleanupImages = true,
} = {}) {
  fs.mkdirSync(RUNS_DIR, { recursive: true });
  const runId = `${benchmark}_${variant}_${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}_${crypto.randomBytes(2).toString('hex')}`;
  const runDir = path.join(RUNS_DIR, runId);
  fs.mkdirSync(runDir, { recursive: true });

  const budget = createBudgetController({
    ledgerPath: LEDGER_PATH,
    runBudgetCny: Number(budgetCny),
    globalCapCny: Number(globalCapCny),
  });

  let outcome;
  if (benchmark === 'web-faults') {
    outcome = await runWebFaultsBenchmark({
      limit,
      subset,
      dataDir: path.join(HERE, '..', '.data'),
      runId,
    });
  } else if (benchmark === 'swe-verified') {
    const mod = await loadOptionalAdapter('swe-verified');
    if (!mod) throw new Error('swe-verified adapter not yet installed (Batch 3)');
    outcome = await mod.runSweVerifiedBenchmark({
      subset,
      limit,
      variant,
      model,
      reasoningEffort,
      budget,
      benchDataRoot: BENCH_DATA_ROOT,
      runDir,
      runId,
      workers,
      instanceIds,
    });
  } else if (benchmark === 'swe-pro') {
    const mod = await loadOptionalAdapter('swe-pro');
    if (!mod) throw new Error('swe-pro adapter not yet installed');
    outcome = await mod.runSweProBenchmark({
      subset,
      limit,
      variant,
      model,
      reasoningEffort,
      budget,
      benchDataRoot: BENCH_DATA_ROOT,
      runDir,
      runId,
      instanceIds,
      cleanupImages,
    });
  } else if (benchmark === 'multi-swe') {
    const mod = await loadOptionalAdapter('multi-swe');
    if (!mod) throw new Error('multi-swe adapter not yet installed (Batch 4)');
    outcome = await mod.runMultiSweBenchmark({
      subset,
      limit,
      variant,
      model,
      reasoningEffort,
      budget,
      benchDataRoot: BENCH_DATA_ROOT,
      runDir,
      runId,
      workers,
      instanceIds,
    });
  } else if (benchmark === 'webarena') {
    const mod = await loadOptionalAdapter('webarena');
    if (!mod) throw new Error('webarena adapter not yet installed (Batch 4)');
    outcome = await mod.runWebArenaBenchmark({
      subset,
      limit,
      variant,
      model,
      reasoningEffort,
      budget,
      benchDataRoot: BENCH_DATA_ROOT,
      runDir,
      runId,
    });
  } else {
    throw new Error(`Unknown benchmark: ${benchmark}`);
  }

  const git = readGitMetadata(REPO_ROOT);
  const anyNotStarted = (outcome.tasks || []).some((t) => t.status === 'not_started' || t.status === 'budget_exhausted');
  const status = budget.isTripped() || anyNotStarted ? 'partial' : 'completed';

  const scorecard = buildScorecard({
    metadata: {
      runId,
      timestamp: new Date().toISOString(),
      gitCommit: git.gitCommit,
      branch: git.branch,
      tier: outcome.tier,
      benchmarkName: outcome.benchmarkName,
      subset: ['smoke', 'curated', 'hard', 'full'].includes(subset) ? subset : 'curated',
      variant: ['baseline', 'engr', 'dsh', 'codex'].includes(variant) ? variant : 'engr',
      datasetRevision: outcome.datasetRevision || 'unknown',
      harnessVersion: HARNESS_VERSION,
      model: outcome.model || model,
      reasoningEffort: outcome.reasoningEffort || reasoningEffort,
      budgetCapUsd: null,
      budgetCapCny: Number(budgetCny),
      architecture: `${os.platform()}/${os.arch()}`,
      status,
    },
    tasks: outcome.tasks || [],
    usage: outcome.usage || null,
  });

  const validation = validateScorecard(scorecard);
  const files = exportScorecardBundle(runDir, scorecard);
  return { runId, runDir, scorecard, validation, files };
}

export function listAllScorecards() {
  if (!fs.existsSync(RUNS_DIR)) return [];
  const entries = fs.readdirSync(RUNS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => path.join(RUNS_DIR, d.name, 'scorecard.json'))
    .filter((p) => fs.existsSync(p));
  const out = [];
  for (const p of entries) {
    try {
      const sc = JSON.parse(fs.readFileSync(p, 'utf8'));
      out.push({ path: p, scorecard: sc });
    } catch {}
  }
  return out.sort((a, b) => String(a.scorecard.metadata?.timestamp || '').localeCompare(String(b.scorecard.metadata?.timestamp || '')));
}

export function exportAllToTsv(outFile = path.join(BENCH_DATA_ROOT, 'leaderboard.tsv')) {
  const list = listAllScorecards().map((x) => x.scorecard);
  const dt = toDataTable(list);
  const tsv = toTsv(dt.cols, dt.rows);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, tsv, 'utf8');
  return { outFile, count: list.length, dataTable: dt };
}
