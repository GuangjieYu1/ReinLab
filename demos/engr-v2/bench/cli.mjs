#!/usr/bin/env node
// Unified CLI for ReinLab ENGR v1.1 3-Tier Hardcore Benchmark Suite.
// Usage:
//   node demos/engr-v2/bench/cli.mjs prepare --benchmark web-faults --app gitea
//   node demos/engr-v2/bench/cli.mjs run --benchmark web-faults --subset curated --limit 20 --budget-cny 1.5
//   node demos/engr-v2/bench/cli.mjs validate --latest
//   node demos/engr-v2/bench/cli.mjs export --format tsv --all
import fs from 'node:fs';
import {
  prepareBenchmark,
  runBenchmark,
  listAllScorecards,
  exportAllToTsv,
} from './runner.mjs';
import { validateScorecard } from './scorecard.mjs';

function parseArgs(argv) {
  const cmd = argv[0] || 'help';
  const flags = {};
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        flags[k] = next;
        i += 1;
      } else {
        flags[k] = true;
      }
    }
  }
  return { cmd, flags };
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv.slice(2));

  if (cmd === 'prepare') {
    const res = await prepareBenchmark({
      benchmark: String(flags.benchmark || 'web-faults'),
      subset: String(flags.subset || 'smoke'),
      limit: Number(flags.limit || 1),
      validateGold: Boolean(flags['validate-gold']),
      app: String(flags.app || 'gitea'),
    });
    console.log(JSON.stringify({ ok: true, cmd: 'prepare', result: res }, null, 2));
    return;
  }

  if (cmd === 'run') {
    const benchmark = String(flags.benchmark || 'web-faults');
    const subset = String(flags.subset || 'curated');
    const limit = Number(flags.limit || 20);
    const budgetCny = Number(flags['budget-cny'] ?? 1.5);
    const globalCapCny = flags['global-cap-cny'] !== undefined ? Number(flags['global-cap-cny']) : undefined;
    const workers = Number(flags.workers || 1);
    const instanceIds = flags['instance-ids']
      ? String(flags['instance-ids']).split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    const keepImages = Boolean(flags['keep-images']);
    const model = String(flags.model || (benchmark === 'web-faults' ? 'deterministic-kernel' : 'deepseek-chat'));
    const reasoningEffort = String(flags.effort || (benchmark === 'web-faults' ? 'none' : 'high'));
    const variants = String(flags.variants || flags.variant || 'engr').split(',').map((s) => s.trim()).filter(Boolean);

    const summaries = [];
    for (let vi = 0; vi < variants.length; vi += 1) {
      const variant = variants[vi];
      const isLastVariant = vi === variants.length - 1;
      const res = await runBenchmark({
        benchmark,
        subset,
        limit,
        variant,
        model,
        reasoningEffort,
        budgetCny: variants.length > 1 ? budgetCny / variants.length : budgetCny,
        ...(globalCapCny !== undefined ? { globalCapCny } : {}),
        workers,
        instanceIds,
        cleanupImages: !keepImages && isLastVariant,
      });
      summaries.push({
        runId: res.runId,
        variant,
        schemaValid: res.validation.ok,
        schemaErrors: res.validation.errors,
        metrics: res.scorecard.metrics,
        usage: res.scorecard.usage,
        attributionBreakdown: res.scorecard.attributionBreakdown,
        files: res.files,
      });
      if (!res.validation.ok) process.exitCode = 1;
    }
    console.log(JSON.stringify({ ok: process.exitCode !== 1, runs: summaries }, null, 2));
    return;
  }

  if (cmd === 'validate') {
    let targets = [];
    if (flags.file) {
      targets = [{ path: String(flags.file), scorecard: JSON.parse(fs.readFileSync(String(flags.file), 'utf8')) }];
    } else {
      const all = listAllScorecards();
      if (!all.length) {
        console.error('No scorecards found.');
        process.exit(1);
      }
      targets = flags.latest ? [all[all.length - 1]] : all;
    }
    let allOk = true;
    const report = targets.map((t) => {
      const v = validateScorecard(t.scorecard);
      if (!v.ok) allOk = false;
      return {
        runId: t.scorecard.metadata?.runId,
        path: t.path,
        ok: v.ok,
        errors: v.errors,
      };
    });
    console.log(JSON.stringify({ ok: allOk, checked: report.length, report }, null, 2));
    if (!allOk) process.exit(1);
    return;
  }

  if (cmd === 'export') {
    const out = exportAllToTsv(flags.out ? String(flags.out) : undefined);
    console.log(JSON.stringify({ ok: true, count: out.count, outFile: out.outFile, cols: out.dataTable.cols }, null, 2));
    return;
  }

  console.log('Usage: node demos/engr-v2/bench/cli.mjs <prepare|run|validate|export> [options]');
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
