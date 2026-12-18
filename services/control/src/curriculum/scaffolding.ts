/**
 * 共享认知脚手架（PRD 49 §3）：CoMeT 四级确定性提示状态机 + 轻量 BKT。
 *
 * 这里只放纯函数：不读盘、不调模型、不带时间副作用（时间由调用方传入）。
 * 引擎与 API 共用同一套状态转移，保证 H1→H4 升级、takeUp 渐隐和通过锁定
 * 在不同渲染器里表现一致。
 */
import {
  isPedagogicalMode,
  type CometState,
  type PedagogicalMode,
} from "./types";

export const COMET_LEVELS = [1, 2, 3, 4] as const;
export type CometLevel = (typeof COMET_LEVELS)[number];

export const DEFAULT_BKT_PRIOR = 0.35;
export const BKT_P_INIT = 0.35;
export const BKT_P_TRANSIT = 0.12;
export const BKT_P_SLIP = 0.1;
export const BKT_P_GUESS = 0.15;
export const BKT_MIN = 0.05;
export const BKT_MAX = 0.99;

export interface CometEvalResult {
  passed: boolean;
  takeUp: boolean;
  errorTag?: string;
  /** 可选：本次判定反馈，写入 lastFeedback；历史由调用方追加。 */
  feedback?: string;
}

export interface HintContractResult {
  violated: boolean;
  reason?: string;
  /** 违约时可安全替换的引导句（不含标准答案要点）。 */
  safeFeedback: string;
}

const SAFE_HINTS: Record<CometLevel, string> = {
  1: "先别急着算。回到题面：目标是什么？你已经确定了哪个条件、还缺哪一步的理由？",
  2: "先把问题拆小：当前只需要处理哪一个小步骤？写出这一步的已知与待求。",
  3: "给你一个骨架：先写清前提，再补关键那一步的理由；最后检查边界条件。",
  4: "看一个只做了一半的样例：前半步照做，最后一步由你补完，并说明为什么。",
};

const normalizeText = (value: unknown): string =>
  String(value ?? "")
    .replace(/\s+/g, "")
    .replace(/[“”"'`]/g, "")
    .toLowerCase();

/** 标准答案要点是否被 H1/H2 直接说出（去空白后做包含判断）。 */
function leaksKeyPoint(feedback: string, keyPoints: string[]): boolean {
  const haystack = normalizeText(feedback);
  if (!haystack) return false;
  return keyPoints.some((point) => {
    const needle = normalizeText(point);
    return needle.length >= 4 && haystack.includes(needle);
  });
}

/** H1/H2 的整段直给推导：多步等式/换行步骤堆叠。 */
function looksLikeFullDerivation(feedback: string): boolean {
  const steps = feedback
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
  const equationLines = steps.filter((line) => /[=⇒→]/.test(line)).length;
  if (steps.length >= 4 && equationLines >= 2) return true;
  if (
    steps.length >= 4 &&
    /第[一二三四]步|step\s*[1-4][:：.]/i.test(feedback)
  )
    return true;
  return feedback.length >= 320 && steps.length >= 3 && equationLines >= 2;
}

/**
 * 防越级泄题守卫：H1/H2 只能给方向与子目标，不能给完整结论或整段推导。
 * 违约时由调用方换用 safeFeedback（短重写/截断兜底）。
 */
export function validateHintContract(
  level: number,
  feedback: string,
  expectedKeyPoints: string[],
): HintContractResult {
  const safeLevel = ([1, 2, 3, 4].includes(Math.round(level))
    ? Math.round(level)
    : 1) as CometLevel;
  const body = typeof feedback === "string" ? feedback : "";
  const safeFeedback = SAFE_HINTS[safeLevel];
  if (safeLevel > 2) return { violated: false, safeFeedback };
  if (leaksKeyPoint(body, expectedKeyPoints))
    return {
      violated: true,
      reason: "h1_h2_leaks_key_point",
      safeFeedback,
    };
  if (looksLikeFullDerivation(body))
    return {
      violated: true,
      reason: "h1_h2_full_derivation",
      safeFeedback,
    };
  return { violated: false, safeFeedback };
}

export function initialCometState(): CometState {
  return {
    level: 1,
    attempts: 0,
    passed: false,
    takeUpCount: 0,
    history: [],
  };
}

/**
 * 确定性状态转移：
 * - passed=true 锁定通过（不降级、不再改写通过状态）；
 * - 答错且 takeUp=true：渐隐回 H1，并把主动权还给学生；
 * - 答错且 takeUp=false：按需升级，最高 H4。
 */
export function nextCometState(
  prev: CometState,
  evalResult: CometEvalResult,
): CometState {
  const base: CometState = {
    ...prev,
    level: ([1, 2, 3, 4].includes(prev.level) ? prev.level : 1) as CometLevel,
    attempts: Math.max(0, Math.round(Number(prev.attempts) || 0)) + 1,
    takeUpCount: Math.max(0, Math.round(Number(prev.takeUpCount) || 0)),
    passed: !!prev.passed,
    history: Array.isArray(prev.history) ? [...prev.history] : [],
  };
  const feedback =
    typeof evalResult.feedback === "string" ? evalResult.feedback : "";
  if (feedback) base.lastFeedback = feedback;

  if (evalResult.passed) {
    return { ...base, passed: true };
  }
  if (evalResult.takeUp) {
    return {
      ...base,
      level: 1,
      takeUpCount: base.takeUpCount + 1,
    };
  }
  return {
    ...base,
    level: Math.min(4, base.level + 1) as CometLevel,
  };
}

const clampMastery = (value: number): number =>
  Math.min(BKT_MAX, Math.max(BKT_MIN, value));

/**
 * 轻量 BKT：标准正确/错误后验 + 迁移；靠 H3/H4 提示答对只折半吸收，
 * 避免一次高提示完成被记成真掌握。结果 clamp 在 [0.05, 0.99]。
 */
export function updateBkt(
  pPrior: number,
  correct: boolean,
  hintLevel: number,
): number {
  const prior = Number.isFinite(Number(pPrior))
    ? clampMastery(Number(pPrior))
    : DEFAULT_BKT_PRIOR;
  const level = ([1, 2, 3, 4].includes(Math.round(hintLevel))
    ? Math.round(hintLevel)
    : 1) as CometLevel;

  let posterior: number;
  if (correct) {
    const numerator = prior * (1 - BKT_P_SLIP);
    const denominator =
      numerator + (1 - prior) * BKT_P_GUESS || Number.EPSILON;
    posterior = numerator / denominator;
    if (level >= 3) posterior = prior + (posterior - prior) * 0.5;
  } else {
    const numerator = prior * BKT_P_SLIP;
    const denominator =
      numerator + (1 - prior) * (1 - BKT_P_GUESS) || Number.EPSILON;
    posterior = numerator / denominator;
  }
  const transfer =
    BKT_P_TRANSIT * (correct ? 1 : 0.25) * (level >= 3 ? 0.5 : 1);
  return clampMastery(posterior + (1 - posterior) * transfer);
}

/** 编译档位：低掌握给样例、中段先失败、高掌握直接表达/找错。 */
export function selectPedagogicalMode(p: number): PedagogicalMode {
  const value = Number(p);
  if (!Number.isFinite(value)) return "productive_failure";
  if (value <= 0.4) return "worked_first";
  if (value < 0.75) return "productive_failure";
  return "express";
}

/** 从侧写取当前单元的掌握度；缺省 0.35，非法值按缺省处理。 */
export function masteryOf(
  bktMastery: Record<string, number> | undefined,
  nodeId: string,
): number {
  const value = Number(bktMastery?.[nodeId]);
  return Number.isFinite(value)
    ? clampMastery(value)
    : DEFAULT_BKT_PRIOR;
}

export function modeOf(
  bktMastery: Record<string, number> | undefined,
  nodeId: string,
  fallback?: PedagogicalMode,
): PedagogicalMode {
  if (bktMastery && Number.isFinite(Number(bktMastery[nodeId])))
    return selectPedagogicalMode(Number(bktMastery[nodeId]));
  if (isPedagogicalMode(fallback)) return fallback;
  return selectPedagogicalMode(DEFAULT_BKT_PRIOR);
}
