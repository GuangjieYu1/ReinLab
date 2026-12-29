// Shared cross-batch Benchmark Budget Controller & Peak-Rate Estimator.
// Strictly enforces AGENTS.md rules:
// - Keys read ONLY in-memory from ~/.config/reinlab/local.env (never env/argv/logs/scorecards).
// - Conservative pre-call reservation against shared total cap (default ¥10.00) and per-run cap.
// - Unknown usage MUST be marked usageStatus: "unknown", tokens: null, estimatedCostCny: null (NEVER 0).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const RATE_VERSION = 'deepseek-peak-cny-v2-cached';
export const PEAK_IN_CNY_PER_M = 2.0;
export const PEAK_CACHE_HIT_CNY_PER_M = 0.2; // DeepSeek official peak cache-hit input rate
export const PEAK_OUT_CNY_PER_M = 8.0; // Conservative peak output rate (covers DeepSeek reasoner/chat peaks)
export const GLOBAL_SESSION_CAP_CNY = 10.0;

const round6 = (n) => Math.round(n * 1e6) / 1e6;

export function readLocalEnvKeyInMemory(name) {
  try {
    const raw = fs.readFileSync(path.join(os.homedir(), '.config', 'reinlab', 'local.env'), 'utf8');
    const re = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=\\s*(.*?)\\s*$`);
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(re);
      if (m) {
        const v = m[1].replace(/^(['"])(.*)\1$/, '$2').trim();
        if (v) return v;
      }
    }
  } catch {}
  return '';
}

export function emptyUsageSnapshot({ rateVersion = RATE_VERSION } = {}) {
  return {
    usageStatus: 'known',
    tokens: { input: 0, output: 0, total: 0 },
    estimatedCostCny: 0,
    reservedCny: 0,
    rateVersion,
    budgetTripped: false,
    calls: 0,
  };
}

export function mergeUsageSnapshots(list = [], { rateVersion = RATE_VERSION } = {}) {
  let calls = 0;
  let anyUnknown = false;
  let input = 0;
  let output = 0;
  let estimatedCostCny = 0;
  let reservedCny = 0;
  let budgetTripped = false;

  for (const u of list) {
    if (!u) continue;
    calls += Number(u.calls || 0);
    reservedCny += Number(u.reservedCny || 0);
    if (u.budgetTripped) budgetTripped = true;
    if (u.usageStatus === 'unknown') {
      anyUnknown = true;
    } else if (u.tokens) {
      input += Number(u.tokens.input || 0);
      output += Number(u.tokens.output || 0);
      estimatedCostCny += Number(u.estimatedCostCny || 0);
    }
  }

  if (anyUnknown) {
    return {
      usageStatus: 'unknown',
      tokens: null,
      estimatedCostCny: null,
      reservedCny: round6(reservedCny),
      rateVersion,
      budgetTripped,
      calls,
    };
  }
  return {
    usageStatus: 'known',
    tokens: { input, output, total: input + output },
    estimatedCostCny: round6(estimatedCostCny),
    reservedCny: round6(reservedCny),
    rateVersion,
    budgetTripped,
    calls,
  };
}

export function createBudgetController({
  ledgerPath,
  runBudgetCny = 1.5,
  globalCapCny = GLOBAL_SESSION_CAP_CNY,
} = {}) {
  function readGlobalLedger() {
    if (!ledgerPath || !fs.existsSync(ledgerPath)) {
      return { spentCny: 0, unknownReservedCny: 0, calls: 0, updatedAt: '' };
    }
    try {
      return JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    } catch {
      return { spentCny: 0, unknownReservedCny: 0, calls: 0, updatedAt: '' };
    }
  }

  function writeGlobalLedger(data) {
    if (!ledgerPath) return;
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    const tmp = `${ledgerPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...data, updatedAt: new Date().toISOString() }, null, 2), 'utf8');
    fs.renameSync(tmp, ledgerPath);
  }

  let runSpentCny = 0;
  let runUnknownReservedCny = 0;
  let runInFlightReservedCny = 0;
  let runCalls = 0;
  let runUnknownCalls = 0;
  let runInputTokens = 0;
  let runOutputTokens = 0;
  let tripped = false;

  function estimateMaxCallCny({ estInputChars = 4000, maxOutputTokens = 2048 } = {}) {
    const estInTokens = Math.ceil(Math.max(100, estInputChars) / 2.2);
    return round6((estInTokens / 1e6) * PEAK_IN_CNY_PER_M + (Math.max(256, maxOutputTokens) / 1e6) * PEAK_OUT_CNY_PER_M);
  }

  function reserve({ estInputChars = 4000, maxOutputTokens = 2048 } = {}) {
    const maxCallCny = estimateMaxCallCny({ estInputChars, maxOutputTokens });
    const globalLedger = readGlobalLedger();
    const projectedRun = runSpentCny + runUnknownReservedCny + runInFlightReservedCny + maxCallCny;
    const projectedGlobal = Number(globalLedger.spentCny || 0) + Number(globalLedger.unknownReservedCny || 0) + runInFlightReservedCny + maxCallCny;
    if (projectedRun > runBudgetCny || projectedGlobal > globalCapCny) {
      tripped = true;
      return {
        ok: false,
        maxCallCny,
        reason: projectedGlobal > globalCapCny
          ? `全局总预算超限 (¥${round6(projectedGlobal)} > ¥${globalCapCny})`
          : `批次预算超限 (¥${round6(projectedRun)} > ¥${runBudgetCny})`,
      };
    }
    runInFlightReservedCny += maxCallCny;
    return { ok: true, maxCallCny, settled: false };
  }

  function settle(reservation, { usage = null, aborted = false } = {}) {
    if (!reservation || reservation.settled) return emptyUsageSnapshot();
    reservation.settled = true;
    runInFlightReservedCny = Math.max(0, runInFlightReservedCny - reservation.maxCallCny);
    if (aborted) return emptyUsageSnapshot();

    runCalls += 1;
    const globalLedger = readGlobalLedger();
    globalLedger.calls = Number(globalLedger.calls || 0) + 1;

    if (usage && typeof usage.prompt_tokens === 'number' && typeof usage.completion_tokens === 'number') {
      const rawCached = Number(
        usage?.prompt_tokens_details?.cached_tokens
          ?? usage?.opencode?.tokens?.cache_read
          ?? 0,
      );
      const cachedIn = Math.max(0, Math.min(usage.prompt_tokens, Number.isFinite(rawCached) ? rawCached : 0));
      const uncachedIn = Math.max(0, usage.prompt_tokens - cachedIn);
      const cost = round6(
        (uncachedIn / 1e6) * PEAK_IN_CNY_PER_M
          + (cachedIn / 1e6) * PEAK_CACHE_HIT_CNY_PER_M
          + (usage.completion_tokens / 1e6) * PEAK_OUT_CNY_PER_M,
      );
      runInputTokens += usage.prompt_tokens;
      runOutputTokens += usage.completion_tokens;
      runSpentCny = round6(runSpentCny + cost);
      globalLedger.spentCny = round6(Number(globalLedger.spentCny || 0) + cost);
      writeGlobalLedger(globalLedger);
      return {
        usageStatus: 'known',
        tokens: {
          input: usage.prompt_tokens,
          output: usage.completion_tokens,
          total: usage.prompt_tokens + usage.completion_tokens,
        },
        estimatedCostCny: cost,
        reservedCny: reservation.maxCallCny,
        rateVersion: RATE_VERSION,
        budgetTripped: tripped,
        calls: 1,
      };
    }

    // Usage unknown -> NEVER record 0; keep conservative reservation for safety and mark unknown
    runUnknownCalls += 1;
    runUnknownReservedCny = round6(runUnknownReservedCny + reservation.maxCallCny);
    globalLedger.unknownReservedCny = round6(Number(globalLedger.unknownReservedCny || 0) + reservation.maxCallCny);
    writeGlobalLedger(globalLedger);
    return {
      usageStatus: 'unknown',
      tokens: null,
      estimatedCostCny: null,
      reservedCny: reservation.maxCallCny,
      rateVersion: RATE_VERSION,
      budgetTripped: tripped,
      calls: 1,
    };
  }

  function summary() {
    if (runUnknownCalls > 0) {
      return {
        usageStatus: 'unknown',
        tokens: null,
        estimatedCostCny: null,
        reservedCny: round6(runUnknownReservedCny + runInFlightReservedCny),
        rateVersion: RATE_VERSION,
        budgetTripped: tripped,
        calls: runCalls,
      };
    }
    return {
      usageStatus: 'known',
      tokens: {
        input: runInputTokens,
        output: runOutputTokens,
        total: runInputTokens + runOutputTokens,
      },
      estimatedCostCny: round6(runSpentCny),
      reservedCny: round6(runInFlightReservedCny),
      rateVersion: RATE_VERSION,
      budgetTripped: tripped,
      calls: runCalls,
    };
  }

  return {
    reserve,
    settle,
    summary,
    isTripped: () => tripped,
    getGlobalLedger: readGlobalLedger,
  };
}
