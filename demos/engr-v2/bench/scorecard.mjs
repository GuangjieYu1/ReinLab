// Standardized Benchmark Scorecard Builder, Ajv 2020-12 Validator, Cross-Field Verifier,
// and zero-modification DATA workbench leaderboard (results.tsv / tasks.tsv / DataTable) exporter.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { mergeUsageSnapshots, RATE_VERSION } from './budget.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = path.join(HERE, 'scorecard.schema.json');

let cachedValidator = null;
function getSchemaValidator() {
  if (cachedValidator) return cachedValidator;
  const schema = JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8'));
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  cachedValidator = ajv.compile(schema);
  return cachedValidator;
}

export const LEADERBOARD_COLUMNS = [
  'runId',
  'timestamp',
  'model',
  'reasoningEffort',
  'tier',
  'benchmarkName',
  'subset',
  'variant',
  'datasetRevision',
  'harnessVersion',
  'planned',
  'evaluated',
  'passRate',
  'trueBugRecall',
  'falsePositiveRate',
  'authJitterSeparationAccuracy',
  'rootCauseAccuracy',
  'hitAt5',
  'fileRecallAt5',
  'avgLatencyMs',
  'p95LatencyMs',
  'usageStatus',
  'totalTokens',
  'estimatedCostCny',
  'budgetTripped',
  'coverage',
  'gitCommit',
];

export const TASK_TABLE_COLUMNS = [
  'runId',
  'benchmarkName',
  'variant',
  'taskId',
  'repo',
  'status',
  'groundTruth',
  'prediction',
  'attribution',
  'officialScore',
  'rootCauseHit',
  'latencyMs',
  'attempts',
  'usageStatus',
  'totalTokens',
  'estimatedCostCny',
];

const round4 = (n) => (n === null || n === undefined || !Number.isFinite(n) ? null : Math.round(n * 10000) / 10000);

export function percentileNearestRank(values = [], p = 95) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return null;
  const rank = Math.ceil((p / 100) * nums.length);
  return round4(nums[Math.min(nums.length - 1, Math.max(0, rank - 1))]);
}

export function readGitMetadata(cwd) {
  try {
    const gitCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
    return { gitCommit, branch };
  } catch {
    return { gitCommit: '0'.repeat(40), branch: 'unknown' };
  }
}

export function computeMetricsFromTasks(tasks = [], { tier = 3, benchmarkName = '' } = {}) {
  const planned = tasks.length;
  const started = tasks.filter((t) => t.status !== 'not_started').length;
  const invalidOrInfra = new Set(['infra_error', 'invalid_sample', 'not_started', 'budget_exhausted']);
  const evaluatedTasks = tasks.filter((t) => !invalidOrInfra.has(t.status));
  const evaluated = evaluatedTasks.length;
  const passed = evaluatedTasks.filter((t) => t.status === 'passed').length;

  const passRate = evaluated > 0 ? round4(passed / evaluated) : null;
  const coverage = planned > 0 ? round4(evaluated / planned) : null;

  const latencies = tasks
    .filter((t) => t.status !== 'not_started' && typeof t.latencyMs === 'number' && Number.isFinite(t.latencyMs))
    .map((t) => t.latencyMs);
  const avgLatencyMs = latencies.length ? round4(latencies.reduce((a, b) => a + b, 0) / latencies.length) : null;
  const p95LatencyMs = percentileNearestRank(latencies, 95);

  // Fault-injection confusion matrix (positive class = business_bug)
  const labeled = evaluatedTasks.filter((t) => t.groundTruth !== null && t.groundTruth !== undefined);
  let confusionMatrix = null;
  let trueBugRecall = null;
  let falsePositiveRate = null;
  let authJitterSeparationAccuracy = null;
  let rootCauseAccuracy = null;

  if (labeled.length > 0) {
    let tp = 0;
    let fp = 0;
    let tn = 0;
    let fn = 0;
    for (const t of labeled) {
      const actualPos = t.groundTruth === 'business_bug';
      const predPos = t.prediction === 'business_bug';
      if (actualPos && predPos) tp += 1;
      else if (actualPos && !predPos) fn += 1;
      else if (!actualPos && predPos) fp += 1;
      else tn += 1;
    }
    confusionMatrix = { tp, fp, tn, fn };
    trueBugRecall = (tp + fn) > 0 ? round4(tp / (tp + fn)) : null;
    falsePositiveRate = (fp + tn) > 0 ? round4(fp / (fp + tn)) : null;

    const authJitter = labeled.filter((t) => t.groundTruth === 'auth_expired' || t.groundTruth === 'env_jitter');
    if (authJitter.length > 0) {
      const correctAj = authJitter.filter((t) => t.prediction === t.groundTruth).length;
      authJitterSeparationAccuracy = round4(correctAj / authJitter.length);
    }

    const withRc = labeled.filter((t) => t.groundTruth === 'business_bug' && typeof t.rootCauseHit === 'boolean');
    if (withRc.length > 0) {
      rootCauseAccuracy = round4(withRc.filter((t) => t.rootCauseHit === true).length / withRc.length);
    }
  }

  // Code localization metrics (Tier 1 / Tier 2)
  let hitAt5 = null;
  let fileRecallAt5 = null;
  let crossModuleRecall = null;
  const withGold = evaluatedTasks.filter((t) => Array.isArray(t.goldFiles) && t.goldFiles.length > 0);
  if (withGold.length > 0) {
    let hitTasks = 0;
    let totalGold = 0;
    let matchedGold = 0;
    let totalModules = 0;
    let matchedModules = 0;
    for (const t of withGold) {
      const top5 = (t.topFiles || []).slice(0, 5);
      const topSet = new Set(top5);
      const hits = t.goldFiles.filter((gf) => topSet.has(gf) || top5.some((tf) => tf.endsWith(gf) || gf.endsWith(tf)));
      if (hits.length > 0) hitTasks += 1;
      totalGold += t.goldFiles.length;
      matchedGold += hits.length;

      const goldMods = new Set(t.goldFiles.map((f) => f.split('/').slice(0, 2).join('/')));
      const topMods = new Set(top5.map((f) => f.split('/').slice(0, 2).join('/')));
      totalModules += goldMods.size;
      for (const m of goldMods) {
        if (topMods.has(m)) matchedModules += 1;
      }
    }
    hitAt5 = round4(hitTasks / withGold.length);
    fileRecallAt5 = totalGold > 0 ? round4(matchedGold / totalGold) : null;
    crossModuleRecall = totalModules > 0 ? round4(matchedModules / totalModules) : null;
  }

  // Attribution breakdown
  const attributionBreakdown = {};
  for (const t of tasks) {
    if (t.attribution) {
      attributionBreakdown[t.attribution] = (attributionBreakdown[t.attribution] || 0) + 1;
    }
  }

  return {
    metrics: {
      planned,
      started,
      passed,
      evaluated,
      passRate,
      coverage,
      trueBugRecall,
      falsePositiveRate,
      authJitterSeparationAccuracy,
      rootCauseAccuracy,
      avgLatencyMs,
      p95LatencyMs,
      hitAt5,
      fileRecallAt5,
      crossModuleRecall,
      confusionMatrix,
    },
    attributionBreakdown,
  };
}

export function buildScorecard({ metadata, tasks = [], usage = null }) {
  const { metrics, attributionBreakdown } = computeMetricsFromTasks(tasks, {
    tier: metadata.tier,
    benchmarkName: metadata.benchmarkName,
  });
  const mergedUsage = usage || mergeUsageSnapshots(tasks.map((t) => t.usage), { rateVersion: RATE_VERSION });
  return {
    schemaVersion: 'reinlab.bench.scorecard.v1',
    metadata,
    metrics,
    usage: mergedUsage,
    attributionBreakdown,
    tasks,
  };
}

export function validateScorecard(scorecard) {
  const validate = getSchemaValidator();
  const schemaOk = Boolean(validate(scorecard));
  const errors = schemaOk
    ? []
    : (validate.errors || []).map((e) => `${e.instancePath || '/'} ${e.message}`);

  if (scorecard && typeof scorecard === 'object' && Array.isArray(scorecard.tasks) && scorecard.metrics) {
    if (scorecard.metrics.planned !== scorecard.tasks.length) {
      errors.push(`metrics.planned (${scorecard.metrics.planned}) !== tasks.length (${scorecard.tasks.length})`);
    }
    const ids = new Set();
    for (const t of scorecard.tasks) {
      if (ids.has(t.taskId)) errors.push(`duplicate taskId: ${t.taskId}`);
      ids.add(t.taskId);
      if (t.usage?.usageStatus === 'known' && t.usage.tokens) {
        if (t.usage.tokens.total !== t.usage.tokens.input + t.usage.tokens.output) {
          errors.push(`task ${t.taskId} tokens.total mismatch`);
        }
      }
    }
    const { passed, evaluated, started, planned } = scorecard.metrics;
    if (!(passed <= evaluated && evaluated <= started && started <= planned)) {
      errors.push(`invalid counts ordering: passed=${passed}, evaluated=${evaluated}, started=${started}, planned=${planned}`);
    }
    const anyTaskUnknown = scorecard.tasks.some((t) => t.usage?.usageStatus === 'unknown');
    if (anyTaskUnknown && scorecard.usage?.usageStatus !== 'unknown') {
      errors.push('run usage.usageStatus MUST be "unknown" whenever any task has unknown usage');
    }
  }

  return { ok: errors.length === 0, errors };
}

function flatCell(val) {
  if (val === null || val === undefined) return '';
  return val;
}

export function toDataTableRow(sc) {
  const m = sc.metadata;
  const k = sc.metrics;
  const u = sc.usage;
  return {
    runId: m.runId,
    timestamp: m.timestamp,
    model: m.model,
    reasoningEffort: m.reasoningEffort,
    tier: m.tier,
    benchmarkName: m.benchmarkName,
    subset: m.subset,
    variant: m.variant,
    datasetRevision: m.datasetRevision,
    harnessVersion: m.harnessVersion,
    planned: k.planned,
    evaluated: k.evaluated,
    passRate: flatCell(k.passRate),
    trueBugRecall: flatCell(k.trueBugRecall),
    falsePositiveRate: flatCell(k.falsePositiveRate),
    authJitterSeparationAccuracy: flatCell(k.authJitterSeparationAccuracy),
    rootCauseAccuracy: flatCell(k.rootCauseAccuracy),
    hitAt5: flatCell(k.hitAt5),
    fileRecallAt5: flatCell(k.fileRecallAt5),
    avgLatencyMs: flatCell(k.avgLatencyMs),
    p95LatencyMs: flatCell(k.p95LatencyMs),
    usageStatus: u.usageStatus,
    totalTokens: u.usageStatus === 'known' && u.tokens ? u.tokens.total : '',
    estimatedCostCny: u.usageStatus === 'known' ? flatCell(u.estimatedCostCny) : '',
    budgetTripped: Boolean(u.budgetTripped),
    coverage: flatCell(k.coverage),
    gitCommit: m.gitCommit,
  };
}

export function toDataTable(scorecards = []) {
  return {
    name: 'results.tsv',
    cols: [...LEADERBOARD_COLUMNS],
    rows: scorecards.map(toDataTableRow),
    derived: [],
  };
}

export function toTsv(cols, rows) {
  const esc = (v) => String(v ?? '').replace(/[\t\r\n]+/g, ' ');
  return [
    cols.join('\t'),
    ...rows.map((r) => cols.map((c) => esc(r[c])).join('\t')),
  ].join('\n') + '\n';
}

export function exportScorecardBundle(runDir, scorecard) {
  fs.mkdirSync(runDir, { recursive: true });
  const scPath = path.join(runDir, 'scorecard.json');
  fs.writeFileSync(scPath, JSON.stringify(scorecard, null, 2), 'utf8');

  const dt = toDataTable([scorecard]);
  const resultsTsvPath = path.join(runDir, 'results.tsv');
  fs.writeFileSync(resultsTsvPath, toTsv(dt.cols, dt.rows), 'utf8');

  const taskRows = (scorecard.tasks || []).map((t) => ({
    runId: scorecard.metadata.runId,
    benchmarkName: scorecard.metadata.benchmarkName,
    variant: scorecard.metadata.variant,
    taskId: t.taskId,
    repo: flatCell(t.repo),
    status: t.status,
    groundTruth: flatCell(t.groundTruth),
    prediction: flatCell(t.prediction),
    attribution: flatCell(t.attribution),
    officialScore: flatCell(t.officialScore),
    rootCauseHit: flatCell(t.rootCauseHit),
    latencyMs: flatCell(t.latencyMs),
    attempts: t.attempts,
    usageStatus: t.usage?.usageStatus || 'known',
    totalTokens: t.usage?.usageStatus === 'known' && t.usage?.tokens ? t.usage.tokens.total : '',
    estimatedCostCny: t.usage?.usageStatus === 'known' ? flatCell(t.usage?.estimatedCostCny) : '',
  }));
  const tasksTsvPath = path.join(runDir, 'tasks.tsv');
  fs.writeFileSync(tasksTsvPath, toTsv(TASK_TABLE_COLUMNS, taskRows), 'utf8');

  return { scPath, resultsTsvPath, tasksTsvPath };
}
