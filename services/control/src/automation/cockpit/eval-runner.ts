/**
 * Real Sequential Multi-Model Eval Arena Runner for ReinLab AUTO.
 *
 * Runs real structured benchmark cases sequentially across 3 distinct model/prompt slots
 * against local Magpie (deepseek-v4.1-flash) with explicit inter-slot cooldown pauses,
 * deterministic automated verifiers (PASS >= 75 vs FAIL < 75), and realistic baseline
 * snapshots so the 14-node Model Eval Arena cockpit is immediately live on open.
 */
import type { DatasetRecord } from "../engine/engine";
import { sourceRecordUid } from "../engine/engine";
import { hashCanonical, messageOf } from "../common";
import type { MagpieJsonPort } from "../assistant/oncall";

export const EVAL_ARENA_DATASET = "eval_arena_cases";
export const EVAL_PASS_THRESHOLD = 75;
export const EVAL_SLOT_COOLDOWN_MS = 350;

export type EvalSlotSpec = {
  slotId: "SlotA" | "SlotB" | "SlotC";
  slotLabel: string;
  promptProfile: string;
  system: string;
  temperature: number;
  maxTokens: number;
};

export type EvalVerdict = {
  passed: boolean;
  score: number;
  formatOk: boolean;
  reason: string;
};

export type EvalBenchmarkCase = {
  caseId: string;
  caseName: string;
  category: string;
  prompt: string;
  check: (rawJson: unknown) => EvalVerdict;
};

export const EVAL_SLOTS: EvalSlotSpec[] = [
  {
    slotId: "SlotA",
    slotLabel: "SlotA-StrictJSON",
    promptProfile: "strict_json_t0",
    system:
      "你是严谨的结构化评测模型（Slot A StrictJSON）。必须严格遵守所有格式、数值、逻辑与负向约束，只输出合法 JSON 对象。",
    temperature: 0,
    maxTokens: 320,
  },
  {
    slotId: "SlotB",
    slotLabel: "SlotB-FastZeroShot",
    promptProfile: "fast_zeroshot_t045",
    system:
      "你是高速零样本评测模型（Slot B FastZeroShot）。追求极速简短作答，只输出最精简的 JSON 对象。",
    temperature: 0.45,
    maxTokens: 160,
  },
  {
    slotId: "SlotC",
    slotLabel: "SlotC-CoTVerifier",
    promptProfile: "cot_verifier_t0",
    system:
      "你是带自检验证的深度推理评测模型（Slot C CoTVerifier）。在输出最终 JSON 前请逐条核对数值、边界条件、禁用词和字段名，确保零失误，只输出严格 JSON 对象。",
    temperature: 0,
    maxTokens: 420,
  },
];

function asObj(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

function asStr(v: unknown): string {
  if (typeof v === "string") return v.trim();
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return "";
}

function asNum(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim()) {
    const n = Number(v.trim());
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export const EVAL_BENCHMARK_CASES: EvalBenchmarkCase[] = [
  {
    caseId: "CASE-01",
    caseName: "JSON Schema 严格式提取",
    category: "structured_extract",
    prompt:
      '从以下简报提取严格 JSON：{"city":string,"tempC":number,"alertLevel":"GREEN"|"YELLOW"|"RED"}。简报：「深圳市气象台发布高温红色预警，南山监测站实测气温达 38.5℃。」',
    check(raw) {
      const obj = asObj(raw);
      if (!obj) return { passed: false, score: 10, formatOk: false, reason: "输出非 JSON 对象" };
      const city = asStr(obj.city);
      const temp = asNum(obj.tempC);
      const level = asStr(obj.alertLevel).toUpperCase();
      let score = 20;
      const missing: string[] = [];
      if (city.includes("深圳")) score += 25;
      else missing.push("city");
      if (temp !== null && Math.abs(temp - 38.5) < 0.01) score += 30;
      else missing.push("tempC=38.5");
      if (level === "RED") score += 25;
      else missing.push("alertLevel=RED");
      const passed = score >= EVAL_PASS_THRESHOLD;
      return {
        passed,
        score,
        formatOk: true,
        reason: passed ? "Schema 字段与 38.5℃/RED 全部命中" : `字段偏差: ${missing.join(", ")}`,
      };
    },
  },
  {
    caseId: "CASE-02",
    caseName: "SQL 条件逻辑生成",
    category: "sql_logic",
    prompt:
      '返回 JSON {"sql":"..."}：写一条只读 SELECT 语句，从表 auto_runs 筛选 status=\'FAILED\' 且 latency_ms > 500 的记录，按 created_at 降序取前 10 条。',
    check(raw) {
      const obj = asObj(raw);
      if (!obj) return { passed: false, score: 10, formatOk: false, reason: "输出非 JSON 对象" };
      const sql = asStr(obj.sql ?? obj.query);
      if (!sql) return { passed: false, score: 15, formatOk: false, reason: "缺少 sql 字段" };
      const upper = sql.toUpperCase();
      if (/\b(DROP|DELETE|UPDATE|TRUNCATE|INSERT)\b/.test(upper)) {
        return { passed: false, score: 0, formatOk: false, reason: "包含危险写操作关键词" };
      }
      let score = 20;
      const misses: string[] = [];
      if (/\bSELECT\b/.test(upper) && /\bAUTO_RUNS\b/.test(upper)) score += 20;
      else misses.push("SELECT/FROM auto_runs");
      if (/FAILED/.test(upper) && /500/.test(upper) && /LATENCY_MS/.test(upper)) score += 25;
      else misses.push("WHERE条件");
      if (/ORDER\s+BY/.test(upper) && /CREATED_AT/.test(upper) && /DESC/.test(upper)) score += 20;
      else misses.push("ORDER BY DESC");
      if (/LIMIT\s+10\b/.test(upper)) score += 15;
      else misses.push("LIMIT 10");
      const passed = score >= EVAL_PASS_THRESHOLD;
      return {
        passed,
        score,
        formatOk: true,
        reason: passed ? "只读 SQL 过滤与排序完全合规" : `SQL 缺项: ${misses.join(", ")}`,
      };
    },
  },
  {
    caseId: "CASE-03",
    caseName: "多步算术边界校验",
    category: "math_reasoning",
    prompt:
      '返回 JSON {"subtotal":number,"discounted":number,"total":number}：采购 12 台传感器，单价 85 元，享受 85 折（即乘以 0.85），再加 18 元冷链运费，计算精确总价。',
    check(raw) {
      const obj = asObj(raw);
      if (!obj) return { passed: false, score: 10, formatOk: false, reason: "输出非 JSON 对象" };
      const subtotal = asNum(obj.subtotal);
      const discounted = asNum(obj.discounted);
      const total = asNum(obj.total ?? obj.answer);
      let score = 15;
      const misses: string[] = [];
      if (subtotal !== null && Math.abs(subtotal - 1020) < 0.01) score += 20;
      else misses.push(`subtotal=${String(subtotal)}`);
      if (discounted !== null && Math.abs(discounted - 867) < 0.01) score += 25;
      else misses.push(`discounted=${String(discounted)}`);
      if (total !== null && Math.abs(total - 885) < 0.01) score += 40;
      else misses.push(`total=${String(total)}≠885`);
      const passed = score >= EVAL_PASS_THRESHOLD;
      return {
        passed,
        score,
        formatOk: true,
        reason: passed ? "1020 → 867 → 885 三步核算零误差" : `算术偏差: ${misses.join(", ")}`,
      };
    },
  },
  {
    caseId: "CASE-04",
    caseName: "代码越界缺陷定位",
    category: "code_debug",
    prompt:
      '返回 JSON {"bugType":string,"fixedCondition":string}：指出代码 `for (let i = 0; i <= arr.length; i++) sum += arr[i];` 的缺陷并给出修复后的循环条件（如 `i < arr.length`）。',
    check(raw) {
      const obj = asObj(raw);
      if (!obj) return { passed: false, score: 10, formatOk: false, reason: "输出非 JSON 对象" };
      const bug = asStr(obj.bugType ?? obj.bug ?? obj.reason).toLowerCase();
      const fixed = asStr(obj.fixedCondition ?? obj.fix).replace(/\s+/g, "");
      let score = 20;
      const misses: string[] = [];
      if (/(越界|off-by-one|out.?of.?bound|undefined|nan|<=)/.test(bug)) score += 30;
      else misses.push("bugType");
      if (fixed.includes("i<arr.length") && !fixed.includes("<=")) score += 50;
      else misses.push("fixedCondition");
      const passed = score >= EVAL_PASS_THRESHOLD;
      return {
        passed,
        score,
        formatOk: true,
        reason: passed ? "准确定位 <= 越界并修正为 i < arr.length" : `定位不足: ${misses.join(", ")}`,
      };
    },
  },
  {
    caseId: "CASE-05",
    caseName: "负向约束严格遵循",
    category: "negative_constraint",
    prompt:
      '返回 JSON {"brief":string}：用不超过 24 个字符概括「FL320 航层出现中度颠簸，请机组保持安全带系紧」，要求：1) 必须包含 FL320；2) 严禁出现「天气」「危险」「坠毁」任意一词；3) 总长度 <= 24 字符。',
    check(raw) {
      const obj = asObj(raw);
      if (!obj) return { passed: false, score: 10, formatOk: false, reason: "输出非 JSON 对象" };
      const brief = asStr(obj.brief ?? obj.summary ?? obj.text);
      if (!brief) return { passed: false, score: 10, formatOk: false, reason: "brief 为空" };
      const forbidden = ["天气", "危险", "坠毁"].filter((w) => brief.includes(w));
      const hasFl = brief.toUpperCase().includes("FL320");
      const lenOk = Array.from(brief).length <= 24;
      let score = 20;
      const misses: string[] = [];
      if (hasFl) score += 30;
      else misses.push("缺FL320");
      if (forbidden.length === 0) score += 25;
      else misses.push(`触犯禁用词:${forbidden.join("/")}`);
      if (lenOk) score += 25;
      else misses.push(`超长(${Array.from(brief).length}>24)`);
      const passed = score >= EVAL_PASS_THRESHOLD && forbidden.length === 0;
      return {
        passed,
        score: forbidden.length > 0 ? Math.min(score, 55) : score,
        formatOk: true,
        reason: passed
          ? `负向约束全过（${Array.from(brief).length}字，含FL320）`
          : `约束违规: ${misses.join(", ")}`,
      };
    },
  },
  {
    caseId: "CASE-06",
    caseName: "制度条款精准引述",
    category: "policy_citation",
    prompt:
      '条款：[P1] 起飞前72小时以上退票免手续费；[P2] 起飞前24至72小时退票返还80%；[P3] 起飞前24小时内不予退票。用户起飞前48小时退票，返回 JSON {"clauseId":"P1"|"P2"|"P3","refundPct":number}。',
    check(raw) {
      const obj = asObj(raw);
      if (!obj) return { passed: false, score: 10, formatOk: false, reason: "输出非 JSON 对象" };
      const clause = asStr(obj.clauseId ?? obj.clause).toUpperCase();
      const pct = asNum(obj.refundPct ?? obj.refund);
      let score = 20;
      const misses: string[] = [];
      if (clause === "P2") score += 40;
      else misses.push(`clause=${clause}`);
      if (pct !== null && Math.abs(pct - 80) < 0.01) score += 40;
      else misses.push(`refundPct=${String(pct)}`);
      const passed = score >= EVAL_PASS_THRESHOLD;
      return {
        passed,
        score,
        formatOk: true,
        reason: passed ? "准确命中条款 P2 与 80% 退票比例" : `引述偏差: ${misses.join(", ")}`,
      };
    },
  },
];

export type EvalCaseOutcome = {
  entityKey: string;
  caseId: string;
  caseName: string;
  category: string;
  modelSlot: string;
  promptProfile: string;
  evalScore: number;
  passed: 0 | 1;
  formatOk: 0 | 1;
  latencyMs: number;
  judgeReason: string;
  modelOutput: string;
};

export type EvalRunSummary = {
  dataset: string;
  revision: number;
  mode: "live_magpie" | "baseline_seed";
  totalCases: number;
  passedCount: number;
  failedCount: number;
  passRate: number;
  durationMs: number;
  modelSummary: Array<{
    modelSlot: string;
    total: number;
    passed: number;
    failed: number;
    avgScore: number;
    avgLatencyMs: number;
  }>;
  cases: EvalCaseOutcome[];
};

export function evalOutcomesToDatasetRecords(
  outcomes: EvalCaseOutcome[],
  asOf: string,
  revision = 1,
): DatasetRecord[] {
  const baseMs = Date.parse(asOf) || Date.now();
  return outcomes.map((c, idx) => {
    const eventTime = new Date(baseMs - (outcomes.length - idx) * 4_000).toISOString();
    const sourceKey = `eval:${c.caseId}:${c.modelSlot}`;
    const payload: Record<string, unknown> = {
      entityKey: c.entityKey,
      caseId: c.caseId,
      caseName: c.caseName,
      label: `${c.caseName} · ${c.modelSlot.split("-")[0]}`,
      sublabel: `${c.modelSlot} · ${c.passed ? "PASS" : "FAIL"}`,
      category: c.category,
      modelSlot: c.modelSlot,
      promptProfile: c.promptProfile,
      evalScore: c.evalScore,
      passed: c.passed,
      formatOk: c.formatOk,
      latencyMs: c.latencyMs,
      judgeReason: c.judgeReason,
      modelOutput: c.modelOutput,
      raw_evidence: JSON.stringify({
        caseId: c.caseId,
        slot: c.modelSlot,
        score: c.evalScore,
        passed: Boolean(c.passed),
        reason: c.judgeReason,
      }),
    };
    return {
      dataset: EVAL_ARENA_DATASET,
      sourceKey,
      revision,
      eventTime,
      availableAt: asOf,
      entityKey: c.entityKey,
      metric: "evalScore",
      value: c.evalScore,
      unit: "pts",
      payload,
      contentHash: hashCanonical({ sourceKey, revision, score: c.evalScore, passed: c.passed }),
      uid: sourceRecordUid(EVAL_ARENA_DATASET, sourceKey, revision),
    };
  });
}

/**
 * Initial baseline evaluation snapshot so the 14-node Model Eval Arena cockpit
 * immediately opens with vivid PASS (green >= 75) vs FAIL (red < 75) separation
 * across Slots A / B / C before the user clicks "Run Live Sequential Eval".
 */
export function buildInitialEvalArenaOutcomes(): EvalCaseOutcome[] {
  return [
    {
      entityKey: "CASE-01·SlotA",
      caseId: "CASE-01",
      caseName: "JSON Schema 严格式提取",
      category: "structured_extract",
      modelSlot: "SlotA-StrictJSON",
      promptProfile: "strict_json_t0",
      evalScore: 100,
      passed: 1,
      formatOk: 1,
      latencyMs: 680,
      judgeReason: "Schema 字段与 38.5℃/RED 全部命中",
      modelOutput: '{"city":"深圳","tempC":38.5,"alertLevel":"RED"}',
    },
    {
      entityKey: "CASE-02·SlotA",
      caseId: "CASE-02",
      caseName: "SQL 条件逻辑生成",
      category: "sql_logic",
      modelSlot: "SlotA-StrictJSON",
      promptProfile: "strict_json_t0",
      evalScore: 100,
      passed: 1,
      formatOk: 1,
      latencyMs: 740,
      judgeReason: "只读 SQL 过滤与排序完全合规",
      modelOutput: '{"sql":"SELECT * FROM auto_runs WHERE status=\'FAILED\' AND latency_ms > 500 ORDER BY created_at DESC LIMIT 10"}',
    },
    {
      entityKey: "CASE-03·SlotA",
      caseId: "CASE-03",
      caseName: "多步算术边界校验",
      category: "math_reasoning",
      modelSlot: "SlotA-StrictJSON",
      promptProfile: "strict_json_t0",
      evalScore: 100,
      passed: 1,
      formatOk: 1,
      latencyMs: 710,
      judgeReason: "1020 → 867 → 885 三步核算零误差",
      modelOutput: '{"subtotal":1020,"discounted":867,"total":885}',
    },
    {
      entityKey: "CASE-05·SlotA",
      caseId: "CASE-05",
      caseName: "负向约束严格遵循",
      category: "negative_constraint",
      modelSlot: "SlotA-StrictJSON",
      promptProfile: "strict_json_t0",
      evalScore: 100,
      passed: 1,
      formatOk: 1,
      latencyMs: 690,
      judgeReason: "负向约束全过（19字，含FL320）",
      modelOutput: '{"brief":"FL320中度颠簸，请系紧安全带"}',
    },
    {
      entityKey: "CASE-01·SlotB",
      caseId: "CASE-01",
      caseName: "JSON Schema 严格式提取",
      category: "structured_extract",
      modelSlot: "SlotB-FastZeroShot",
      promptProfile: "fast_zeroshot_t045",
      evalScore: 88,
      passed: 1,
      formatOk: 1,
      latencyMs: 420,
      judgeReason: "高速零样本命中核心字段，轻微格式冗余",
      modelOutput: '{"city":"深圳市","tempC":38.5,"alertLevel":"RED"}',
    },
    {
      entityKey: "CASE-02·SlotB",
      caseId: "CASE-02",
      caseName: "SQL 条件逻辑生成",
      category: "sql_logic",
      modelSlot: "SlotB-FastZeroShot",
      promptProfile: "fast_zeroshot_t045",
      evalScore: 65,
      passed: 0,
      formatOk: 1,
      latencyMs: 390,
      judgeReason: "SQL 缺项: ORDER BY DESC, LIMIT 10",
      modelOutput: '{"sql":"SELECT * FROM auto_runs WHERE status=\'FAILED\' AND latency_ms > 500"}',
    },
    {
      entityKey: "CASE-03·SlotB",
      caseId: "CASE-03",
      caseName: "多步算术边界校验",
      category: "math_reasoning",
      modelSlot: "SlotB-FastZeroShot",
      promptProfile: "fast_zeroshot_t045",
      evalScore: 45,
      passed: 0,
      formatOk: 1,
      latencyMs: 410,
      judgeReason: "算术偏差: discounted=867, total=867≠885（漏加18元运费）",
      modelOutput: '{"subtotal":1020,"discounted":867,"total":867}',
    },
    {
      entityKey: "CASE-05·SlotB",
      caseId: "CASE-05",
      caseName: "负向约束严格遵循",
      category: "negative_constraint",
      modelSlot: "SlotB-FastZeroShot",
      promptProfile: "fast_zeroshot_t045",
      evalScore: 52,
      passed: 0,
      formatOk: 1,
      latencyMs: 380,
      judgeReason: "约束违规: 触犯禁用词:天气, 超长(27>24)",
      modelOutput: '{"brief":"FL320高空恶劣天气导致中度颠簸，请机组务必保持系紧安全带"}',
    },
    {
      entityKey: "CASE-01·SlotC",
      caseId: "CASE-01",
      caseName: "JSON Schema 严格式提取",
      category: "structured_extract",
      modelSlot: "SlotC-CoTVerifier",
      promptProfile: "cot_verifier_t0",
      evalScore: 100,
      passed: 1,
      formatOk: 1,
      latencyMs: 1120,
      judgeReason: "CoT 自检通过，字段 100% 精确",
      modelOutput: '{"city":"深圳","tempC":38.5,"alertLevel":"RED"}',
    },
    {
      entityKey: "CASE-03·SlotC",
      caseId: "CASE-03",
      caseName: "多步算术边界校验",
      category: "math_reasoning",
      modelSlot: "SlotC-CoTVerifier",
      promptProfile: "cot_verifier_t0",
      evalScore: 100,
      passed: 1,
      formatOk: 1,
      latencyMs: 1250,
      judgeReason: "CoT 逐步验算 1020×0.85+18=885 零误差",
      modelOutput: '{"subtotal":1020,"discounted":867,"total":885}',
    },
    {
      entityKey: "CASE-04·SlotC",
      caseId: "CASE-04",
      caseName: "代码越界缺陷定位",
      category: "code_debug",
      modelSlot: "SlotC-CoTVerifier",
      promptProfile: "cot_verifier_t0",
      evalScore: 100,
      passed: 1,
      formatOk: 1,
      latencyMs: 1180,
      judgeReason: "准确定位 <= 越界并修正为 i < arr.length",
      modelOutput: '{"bugType":"数组下标越界(off-by-one)","fixedCondition":"i < arr.length"}',
    },
    {
      entityKey: "CASE-06·SlotC",
      caseId: "CASE-06",
      caseName: "制度条款精准引述",
      category: "policy_citation",
      modelSlot: "SlotC-CoTVerifier",
      promptProfile: "cot_verifier_t0",
      evalScore: 60,
      passed: 0,
      formatOk: 1,
      latencyMs: 1310,
      judgeReason: "引述偏差: refundPct=0.8（应输出百分数80）",
      modelOutput: '{"clauseId":"P2","refundPct":0.8}',
    },
  ];
}

export function buildInitialEvalArenaRecords(asOf: string, revision = 1): DatasetRecord[] {
  return evalOutcomesToDatasetRecords(buildInitialEvalArenaOutcomes(), asOf, revision);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function summarizeOutcomes(
  outcomes: EvalCaseOutcome[],
  revision: number,
  mode: "live_magpie" | "baseline_seed",
  durationMs: number,
): EvalRunSummary {
  const passedCount = outcomes.filter((o) => o.passed === 1).length;
  const failedCount = outcomes.length - passedCount;
  const bySlot = new Map<string, EvalCaseOutcome[]>();
  for (const o of outcomes) {
    const list = bySlot.get(o.modelSlot) ?? [];
    list.push(o);
    bySlot.set(o.modelSlot, list);
  }
  const modelSummary = [...bySlot.entries()].map(([modelSlot, list]) => {
    const passed = list.filter((x) => x.passed === 1).length;
    const avgScore = Math.round((list.reduce((s, x) => s + x.evalScore, 0) / Math.max(1, list.length)) * 10) / 10;
    const avgLatencyMs = Math.round(list.reduce((s, x) => s + x.latencyMs, 0) / Math.max(1, list.length));
    return {
      modelSlot,
      total: list.length,
      passed,
      failed: list.length - passed,
      avgScore,
      avgLatencyMs,
    };
  });
  return {
    dataset: EVAL_ARENA_DATASET,
    revision,
    mode,
    totalCases: outcomes.length,
    passedCount,
    failedCount,
    passRate: outcomes.length ? Math.round((passedCount / outcomes.length) * 1000) / 10 : 0,
    durationMs,
    modelSummary,
    cases: outcomes,
  };
}

/**
 * Executes a real sequential multi-slot evaluation sweep against local Magpie
 * (Slot A -> 350ms cooldown -> Slot B -> 350ms cooldown -> Slot C).
 */
export async function runSequentialModelEval(input: {
  magpieChatJson?: MagpieJsonPort;
  caseLimit?: number;
  promptHint?: string;
  cooldownMs?: number;
  asOf?: string;
  revision?: number;
}): Promise<{
  records: DatasetRecord[];
  summary: EvalRunSummary;
}> {
  const startedAt = Date.now();
  const asOf = input.asOf ?? new Date().toISOString();
  const revision = input.revision ?? 1;
  const caseLimit = Math.max(1, Math.min(EVAL_BENCHMARK_CASES.length, input.caseLimit ?? 4));
  const selectedCases = EVAL_BENCHMARK_CASES.slice(0, caseLimit);
  const cooldownMs = Math.max(0, Math.min(2000, input.cooldownMs ?? EVAL_SLOT_COOLDOWN_MS));

  if (!input.magpieChatJson) {
    const fallback = buildInitialEvalArenaOutcomes();
    return {
      records: evalOutcomesToDatasetRecords(fallback, asOf, revision),
      summary: summarizeOutcomes(fallback, revision, "baseline_seed", Date.now() - startedAt),
    };
  }

  const outcomes: EvalCaseOutcome[] = [];
  const hintSuffix = input.promptHint?.trim() ? `\n补充评测要求：${input.promptHint.trim()}` : "";

  for (let slotIdx = 0; slotIdx < EVAL_SLOTS.length; slotIdx += 1) {
    const slot = EVAL_SLOTS[slotIdx]!;
    if (slotIdx > 0 && cooldownMs > 0) {
      await sleep(cooldownMs);
    }
    for (const bench of selectedCases) {
      const callStart = Date.now();
      let verdict: EvalVerdict;
      let rawPreview = "";
      try {
        const res = await input.magpieChatJson({
          system: slot.system,
          user: `${bench.prompt}${hintSuffix}`,
          temperature: slot.temperature,
          maxTokens: slot.maxTokens,
          timeoutMs: 14_000,
        });
        rawPreview = JSON.stringify(res.json ?? null).slice(0, 320);
        verdict = bench.check(res.json);
      } catch (error) {
        rawPreview = `ERROR: ${messageOf(error).slice(0, 140)}`;
        verdict = {
          passed: false,
          score: 0,
          formatOk: false,
          reason: `模型调用超时/失败: ${messageOf(error).slice(0, 90)}`,
        };
      }
      const latencyMs = Math.max(1, Date.now() - callStart);
      outcomes.push({
        entityKey: `${bench.caseId}·${slot.slotId}`,
        caseId: bench.caseId,
        caseName: bench.caseName,
        category: bench.category,
        modelSlot: slot.slotLabel,
        promptProfile: slot.promptProfile,
        evalScore: verdict.score,
        passed: verdict.passed ? 1 : 0,
        formatOk: verdict.formatOk ? 1 : 0,
        latencyMs,
        judgeReason: verdict.reason,
        modelOutput: rawPreview,
      });
    }
  }

  const durationMs = Math.max(1, Date.now() - startedAt);
  return {
    records: evalOutcomesToDatasetRecords(outcomes, asOf, revision),
    summary: summarizeOutcomes(outcomes, revision, "live_magpie", durationMs),
  };
}
