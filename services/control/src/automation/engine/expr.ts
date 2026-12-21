import { Automation } from "@reinlab/contracts";
import { ApiFailure } from "../../api/errors";
import { sha256Hex, type AutomationRow } from "../common";

export type ExprResult = {
  value: Automation.Scalar;
  steps: Automation.CellTransformStep[];
  unit?: string;
  error?: string;
};

const ARITY: Record<string, [number, number]> = {
  add: [2, 2],
  sub: [2, 2],
  mul: [2, 2],
  div: [2, 2],
  abs: [1, 1],
  gt: [2, 2],
  gte: [2, 2],
  lt: [2, 2],
  lte: [2, 2],
  eq: [2, 2],
  and: [2, 16],
  or: [2, 16],
  not: [1, 1],
  coalesce: [1, 16],
  lower: [1, 1],
  trim: [1, 1],
  if: [3, 3],
};

const MAX_DEPTH = 16;
const MAX_NODES = 256;

export function validateExpr(expr: Automation.Expr): number {
  let count = 0;
  const walk = (node: Automation.Expr, depth: number): void => {
    count += 1;
    if (depth > MAX_DEPTH)
      throw new ApiFailure("EXPR_TOO_DEEP", 422, `表达式深度超过 ${MAX_DEPTH}。`);
    if (count > MAX_NODES)
      throw new ApiFailure("EXPR_TOO_LARGE", 422, `表达式节点数超过 ${MAX_NODES}。`);
    if ("fn" in node) {
      const range = ARITY[node.fn];
      if (!range || node.args.length < range[0] || node.args.length > range[1])
        throw new ApiFailure("EXPR_ARITY_INVALID", 422, `函数 ${node.fn} 参数个数不合法。`);
      for (const arg of node.args) walk(arg, depth + 1);
    }
  };
  walk(expr, 0);
  return count;
}

function stepIdOf(nodeId: string, field: string, path: string): string {
  return `s_${sha256Hex(`${nodeId}\u0000${field}\u0000${path}`).slice(0, 24)}`;
}

function dedupeParents(
  parents: Automation.CellTransformStep["parents"],
): Automation.CellTransformStep["parents"] {
  const seen = new Set<string>();
  const out: Automation.CellTransformStep["parents"] = [];
  for (const p of parents) {
    const key = `${p.nodeId}\u0000${p.uid}\u0000${p.field}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
    if (out.length >= 64) break;
  }
  return out;
}

function mergeUnit(a?: string, b?: string): string | undefined {
  if (a && b) return a === b ? a : undefined;
  return a ?? b;
}

type EvalContext = {
  nodeId: string;
  parentNodeId: string;
  row: AutomationRow;
  field: string;
  units: Record<string, string | undefined>;
  steps: Automation.CellTransformStep[];
  rootUnit?: string;
};

function record(
  ctx: EvalContext,
  path: string,
  op: string,
  args: Automation.Scalar[],
  result: Automation.Scalar,
  options: {
    unit?: string;
    parents?: Automation.CellTransformStep["parents"];
    baseline?: Automation.CellTransformStep["baseline"];
    error?: string;
    field?: string;
  } = {},
): void {
  const step: Automation.CellTransformStep = {
    stepId: stepIdOf(ctx.nodeId, ctx.field, path),
    nodeId: ctx.nodeId,
    _row_uid: ctx.row.uid,
    field: options.field ?? ctx.field,
    op,
    args,
    result,
    parents: dedupeParents(options.parents ?? []),
  };
  if (options.unit !== undefined) step.unit = options.unit;
  if (options.baseline !== undefined) step.baseline = options.baseline;
  if (options.error !== undefined) step.error = options.error;
  ctx.steps.push(step);
}

function evalNode(
  node: Automation.Expr,
  ctx: EvalContext,
  path: string,
): { value: Automation.Scalar; unit?: string; error?: string; parents: Automation.CellTransformStep["parents"] } {
  if ("lit" in node) {
    record(ctx, path, "lit", [node.lit], node.lit, {});
    return { value: node.lit, parents: [] };
  }
  if ("col" in node) {
    const raw = ctx.row.values[node.col];
    const value: Automation.Scalar = raw === undefined ? null : raw;
    const unit = ctx.units[node.col];
    const parents = [{ nodeId: ctx.parentNodeId, uid: ctx.row.uid, field: node.col }];
    const error = raw === undefined ? `UNKNOWN_COLUMN:${node.col}` : undefined;
    record(ctx, path, "col", [value], value, {
      ...(unit !== undefined ? { unit } : {}),
      parents,
      ...(error ? { error } : {}),
      field: node.col,
    });
    return {
      value: error ? null : value,
      ...(unit !== undefined ? { unit } : {}),
      ...(error ? { error } : {}),
      parents,
    };
  }
  const args = node.args;
  const fn = node.fn;
  const evaluated = args.map((arg, index) => evalNode(arg, ctx, `${path}.${index}`));
  const vals = evaluated.map((entry) => entry.value);
  // 以子式列引用为父引用，形成可回溯的表达式路径。
  const parents: Automation.CellTransformStep["parents"] = [];
  for (const child of evaluated) parents.push(...child.parents);
  if (!parents.length)
    parents.push({ nodeId: ctx.parentNodeId, uid: ctx.row.uid, field: ctx.field });
  const allParents = dedupeParents(parents);
  const firstError = evaluated.find((e) => e.error)?.error;

  const fail = (error: string, unit?: string): { value: null; unit?: string; error: string; parents: typeof allParents } => {
    record(ctx, path, fn, vals, null, {
      ...(unit !== undefined ? { unit } : {}),
      parents: allParents,
      error,
    });
    return { value: null, ...(unit !== undefined ? { unit } : {}), error, parents: allParents };
  };
  const asNumber = (v: Automation.Scalar): number | null =>
    typeof v === "number" && Number.isFinite(v) ? v : null;

  if (fn === "and" || fn === "or") {
    const bools = vals.map((v) => (typeof v === "boolean" ? v : v === null ? null : null));
    let result: Automation.Scalar;
    if (fn === "and") {
      if (bools.some((v) => v === false)) result = false;
      else if (bools.some((v) => v === null)) result = null;
      else result = true;
    } else {
      if (bools.some((v) => v === true)) result = true;
      else if (bools.some((v) => v === null)) result = null;
      else result = false;
    }
    const error = result === null ? (firstError ?? "NULL_LOGIC") : undefined;
    record(ctx, path, fn, vals, result, {
      parents: allParents,
      ...(error ? { error } : {}),
    });
    return { value: result, ...(error ? { error } : {}), parents: allParents };
  }
  if (fn === "coalesce") {
    const foundIndex = vals.findIndex((v) => v !== null);
    const value = foundIndex >= 0 ? vals[foundIndex]! : null;
    const unit = foundIndex >= 0 ? evaluated[foundIndex]!.unit : undefined;
    record(ctx, path, fn, vals, value, {
      ...(unit !== undefined ? { unit } : {}),
      parents: allParents,
      ...(value === null ? { error: firstError ?? "ALL_NULL" } : {}),
    });
    return {
      value,
      ...(unit !== undefined ? { unit } : {}),
      ...(value === null ? { error: firstError ?? "ALL_NULL" } : {}),
      parents: allParents,
    };
  }
  if (fn === "if") {
    const cond = vals[0];
    if (cond === null) {
      record(ctx, path, fn, vals, null, { parents: allParents, error: "CONDITION_NULL" });
      return { value: null, error: "CONDITION_NULL", parents: allParents };
    }
    const chosen = cond === true ? evaluated[1]! : evaluated[2]!;
    record(ctx, path, fn, [cond, chosen.value], chosen.value, {
      ...(chosen.unit !== undefined ? { unit: chosen.unit } : {}),
      parents: allParents,
      ...(chosen.error ? { error: chosen.error } : {}),
    });
    return {
      value: chosen.value,
      ...(chosen.unit !== undefined ? { unit: chosen.unit } : {}),
      ...(chosen.error ? { error: chosen.error } : {}),
      parents: allParents,
    };
  }
  if (fn === "not") {
    const v = vals[0];
    if (v === null || typeof v !== "boolean") {
      return fail(typeof v === "boolean" ? "NOT_NULL" : "TYPE_ERROR");
    }
    const result = !v;
    record(ctx, path, fn, vals, result, { parents: allParents });
    return { value: result, parents: allParents };
  }
  if (fn === "lower" || fn === "trim") {
    const v = vals[0];
    if (v === null) return fail("NULL_STRING");
    if (typeof v !== "string") return fail("TYPE_ERROR");
    const result = fn === "lower" ? v.toLowerCase() : v.trim();
    record(ctx, path, fn, vals, result, { parents: allParents });
    return { value: result, parents: allParents };
  }
  if (fn === "abs") {
    const n = asNumber(vals[0]);
    if (n === null) return fail(firstError ?? "TYPE_ERROR");
    const result = Math.abs(n);
    const unit = evaluated[0]?.unit;
    record(ctx, path, fn, vals, result, {
      ...(unit !== undefined ? { unit } : {}),
      parents: allParents,
    });
    return { value: result, ...(unit !== undefined ? { unit } : {}), parents: allParents };
  }
  if (fn === "gt" || fn === "gte" || fn === "lt" || fn === "lte") {
    const a = asNumber(vals[0]);
    const b = asNumber(vals[1]);
    if (a === null || b === null) return fail(firstError ?? "TYPE_ERROR");
    const result =
      fn === "gt" ? a > b : fn === "gte" ? a >= b : fn === "lt" ? a < b : a <= b;
    const unit = mergeUnit(evaluated[0]?.unit, evaluated[1]?.unit);
    record(ctx, path, fn, [a, b], result, {
      ...(unit !== undefined ? { unit } : {}),
      parents: allParents,
    });
    return { value: result, parents: allParents };
  }
  if (fn === "eq") {
    const a = vals[0];
    const b = vals[1];
    if (a === null || b === null) return fail("NULL_EQ");
    const result = a === b;
    record(ctx, path, fn, [a, b], result, { parents: allParents });
    return { value: result, parents: allParents };
  }
  if (fn === "add" || fn === "sub" || fn === "mul" || fn === "div") {
    const a = asNumber(vals[0]);
    const b = asNumber(vals[1]);
    if (a === null || b === null) return fail(firstError ?? "TYPE_ERROR");
    let result: number;
    if (fn === "add") result = a + b;
    else if (fn === "sub") result = a - b;
    else if (fn === "mul") result = a * b;
    else if (b === 0) {
      return fail("DIVISION_BY_ZERO");
    } else result = a / b;
    if (!Number.isFinite(result)) return fail("NON_FINITE", mergeUnit(evaluated[0]?.unit, evaluated[1]?.unit));
    if (
      (fn === "add" || fn === "sub" || fn === "mul") &&
      Number.isInteger(a) &&
      Number.isInteger(b) &&
      !Number.isSafeInteger(result)
    )
      return fail("INTEGER_OVERFLOW", mergeUnit(evaluated[0]?.unit, evaluated[1]?.unit));
    const unit = fn === "div" || fn === "mul" ? mergeUnit(evaluated[0]?.unit, evaluated[1]?.unit) : mergeUnit(evaluated[0]?.unit, evaluated[1]?.unit);
    record(ctx, path, fn, [a, b], result, {
      ...(unit !== undefined ? { unit } : {}),
      parents: allParents,
    });
    return { value: result, ...(unit !== undefined ? { unit } : {}), parents: allParents };
  }
  throw new ApiFailure("EXPR_FN_UNSUPPORTED", 422, `不支持的表达式函数：${String(fn)}`);
}

export function evaluateExpr(
  expr: Automation.Expr,
  input: {
    nodeId: string;
    row: AutomationRow;
    field: string;
    units?: Record<string, string | undefined>;
    rootUnit?: string;
  },
): ExprResult {
  validateExpr(expr);
  const steps: Automation.CellTransformStep[] = [];
  const ctx: EvalContext = {
    nodeId: input.nodeId,
    parentNodeId: input.row.nodeId ?? input.nodeId,
    row: input.row,
    field: input.field,
    units: input.units ?? {},
    steps,
    ...(input.rootUnit ? { rootUnit: input.rootUnit } : {}),
  };
  const out = evalNode(expr, ctx, "0");
  if (input.rootUnit !== undefined && steps.length) {
    const last = steps[steps.length - 1]!;
    if (last.unit === undefined) last.unit = input.rootUnit;
  }
  return {
    value: out.value,
    steps,
    ...(out.unit !== undefined ? { unit: out.unit } : {}),
    ...(out.error ? { error: out.error } : {}),
  };
}

/** 三值逻辑：true 才通过 filter，false / null 分开计因。 */
export function truthOf(value: Automation.Scalar): true | false | null {
  if (value === true) return true;
  if (value === false) return false;
  return null;
}

export function coalesceNumber(value: Automation.Scalar): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

