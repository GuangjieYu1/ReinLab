import { createHash } from "node:crypto";
import type { Automation } from "@reinlab/contracts";
import { ApiFailure } from "../../api/errors";
import {
  LabSandboxUnavailableError,
  runLabExec,
  type LabExecResult,
  type LabExecRunner,
} from "../../kernel/lab-exec";
import { canonicalJson, type AutomationRow } from "../common";

const EVAL_PY = `import json, sys, importlib.util
payload = json.load(open('input.json', encoding='utf-8'))
spec = importlib.util.spec_from_file_location('program', 'program.py')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
if not hasattr(mod, 'transform'):
    raise SystemExit('PROGRAM_TRANSFORM_MISSING')
result = mod.transform(payload['rows'])
if not isinstance(result, list):
    raise SystemExit('PROGRAM_OUTPUT_NOT_LIST')
sys.stdout.write(json.dumps({'rows': result}, ensure_ascii=False, separators=(',', ':')))
`;

const FORBIDDEN_PROGRAM = [
  /\bimport\s+(?:os|sys|subprocess|socket|shutil|pathlib|glob|tempfile|requests|urllib|http|ftplib|ctypes|multiprocessing|threading|signal)\b/,
  /\bfrom\s+(?:os|sys|subprocess|socket|shutil|pathlib|glob|tempfile|requests|urllib|http|ctypes)\b/,
  /\b(?:eval|exec|compile|open|input|__import__|getattr|setattr|globals|locals)\s*\(/,
  /__builtins__|__class__|__subclasses__|__mro__/,
];

export function validateProgramSource(source: string): void {
  if (typeof source !== "string" || !source.trim())
    throw new ApiFailure("PROGRAM_INVALID", 422, "程序源码不能为空。");
  if (Buffer.byteLength(source, "utf8") > 64 * 1024)
    throw new ApiFailure("PROGRAM_TOO_LARGE", 413, "程序源码最长 64 KiB。");
  for (const re of FORBIDDEN_PROGRAM) {
    if (re.test(source))
      throw new ApiFailure("PROGRAM_FORBIDDEN", 422, "程序源码包含被禁止的导入或调用。");
  }
  if (!/\bdef\s+transform\s*\(/.test(source))
    throw new ApiFailure("PROGRAM_INVALID", 422, "程序必须定义 transform(rows) 函数。");
}

export function programHashOf(source: string): string {
  return createHash("sha256").update(source, "utf8").digest("hex");
}

export type PythonSandboxRuntime = {
  execRunner?: LabExecRunner;
  dockerHost?: string;
  imageDigest?: string;
  replay?: boolean;
};

type CacheEntry = { inputHash: string; digest: string; rows: Automation.Scalar[][]; stdoutBytes: number };

const pythonCache = new Map<string, CacheEntry>();

const OUTPUT_ROW_LIMIT_ROWS = 1024;
const STDOUT_CHUNK_LIMIT = 60 * 1024;

function coerceOutputValue(
  field: Automation.Field,
  raw: unknown,
): Automation.Scalar {
  if (raw === null || raw === undefined) {
    if (!field.nullable)
      throw new ApiFailure("SANDBOX_OUTPUT_NULL", 422, `输出列 ${field.id} 不可为空。`);
    return null;
  }
  if (field.type === "float" || field.type === "int") {
    if (typeof raw !== "number" || !Number.isFinite(raw))
      throw new ApiFailure("SANDBOX_OUTPUT_TYPE", 422, `输出列 ${field.id} 必须是有限数字。`);
    if (field.type === "int" && !Number.isInteger(raw))
      throw new ApiFailure("SANDBOX_OUTPUT_TYPE", 422, `输出列 ${field.id} 必须是整数。`);
    return raw;
  }
  if (field.type === "bool") {
    if (typeof raw !== "boolean")
      throw new ApiFailure("SANDBOX_OUTPUT_TYPE", 422, `输出列 ${field.id} 必须是布尔值。`);
    return raw;
  }
  if (field.type === "timestamp") {
    if (typeof raw !== "string" || Number.isNaN(new Date(raw).getTime()))
      throw new ApiFailure("SANDBOX_OUTPUT_TYPE", 422, `输出列 ${field.id} 必须是时间字符串。`);
    return raw;
  }
  if (typeof raw !== "string")
    throw new ApiFailure("SANDBOX_OUTPUT_TYPE", 422, `输出列 ${field.id} 必须是字符串。`);
  return raw;
}

export async function runPythonSandbox(input: {
  nodeId: string;
  programHash: string;
  source: string;
  rows: AutomationRow[];
  outputs: Automation.Field[];
  inputs: string[];
  timeoutSec: number;
  runtime: PythonSandboxRuntime;
}): Promise<{ rows: AutomationRow[]; stepsFor: (uid: string) => Automation.CellTransformStep[] }> {
  validateProgramSource(input.source);
  if (programHashOf(input.source) !== input.programHash)
    throw new ApiFailure("PROGRAM_HASH_MISMATCH", 422, "程序源码与登记摘要不一致。");
  const timeoutSec = Math.max(1, Math.min(30, input.timeoutSec));
  const outputRows: AutomationRow[] = [];
  const chunkSize = Math.min(OUTPUT_ROW_LIMIT_ROWS, Math.max(1, input.rows.length));
  for (let start = 0; start < input.rows.length; start += chunkSize) {
    const chunk = input.rows.slice(start, start + chunkSize);
    const inputPayload = chunk.map((row) => ({
      _row_uid: row.uid,
      values: Object.fromEntries(
        input.inputs
          .filter((col) => row.values[col] !== undefined)
          .map((col) => [col, row.values[col]]),
      ),
    }));
    const inputText = canonicalJson({ rows: inputPayload });
    const cacheKey = createHash("sha256")
      .update(`${input.programHash}\u0000${input.runtime.imageDigest ?? "local"}\u0000${inputText}`)
      .digest("hex");
    const files = [
      { path: "eval.py", content: EVAL_PY },
      { path: "program.py", content: input.source },
      { path: "input.json", content: inputText },
    ];
    const runOnce = async (): Promise<{ rows: Automation.Scalar[][]; stdoutBytes: number }> => {
      let result: LabExecResult;
      try {
        result = await runLabExec(
          {
            files,
            evalCommand: ["python3", "-I", "-B", "eval.py"],
            timeoutSeconds: timeoutSec,
          },
          {
            ...(input.runtime.dockerHost ? { dockerHost: input.runtime.dockerHost } : {}),
            ...(input.runtime.execRunner ? { execRunner: input.runtime.execRunner } : {}),
          },
        );
      } catch (error) {
        if (error instanceof LabSandboxUnavailableError)
          throw new ApiFailure("LAB_SANDBOX_UNAVAILABLE", 503, error.message);
        throw error;
      }
      if (result.timedOut || result.errorCode === "LAB_TIMEOUT")
        throw new ApiFailure("SANDBOX_TIMEOUT", 422, "python_sandbox 超时失败。");
      if (result.errorCode === "LAB_CANCELLED")
        throw new ApiFailure("SANDBOX_CANCELLED", 422, "python_sandbox 已取消。");
      if (result.errorCode)
        throw new ApiFailure("SANDBOX_EXEC_FAILED", 422, `python_sandbox 执行失败：${result.errorCode}`);
      if (result.exitCode !== 0)
        throw new ApiFailure(
          "SANDBOX_EXEC_FAILED",
          422,
          `python_sandbox 退出码 ${String(result.exitCode)}：${result.stderr.slice(0, 200)}`,
        );
      const stdout = result.stdout.trim();
      if (!stdout) throw new ApiFailure("SANDBOX_OUTPUT_EMPTY", 422, "python_sandbox 没有输出。");
      const stdoutBytes = Buffer.byteLength(stdout, "utf8");
      if (stdoutBytes > STDOUT_CHUNK_LIMIT)
        throw new ApiFailure("SANDBOX_OUTPUT_TOO_LARGE", 422, "python_sandbox 单块输出超过 60 KiB。");
      let parsed: unknown;
      try {
        parsed = JSON.parse(stdout);
      } catch {
        throw new ApiFailure("SANDBOX_OUTPUT_INVALID", 422, "python_sandbox 输出不是单份合法 JSON。");
      }
      if (
        !parsed ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        !Array.isArray((parsed as { rows?: unknown }).rows)
      )
        throw new ApiFailure("SANDBOX_OUTPUT_INVALID", 422, "python_sandbox 输出必须为 {rows:[...]}。");
      const parsedRows = (parsed as { rows: unknown[] }).rows;
      if (parsedRows.length !== chunk.length)
        throw new ApiFailure("SANDBOX_ROWS_ALTERED", 422, "python_sandbox 不得丢行或增行。");
      const wave: Automation.Scalar[][] = [];
      for (let i = 0; i < chunk.length; i += 1) {
        const entry = parsedRows[i];
        if (!entry || typeof entry !== "object" || Array.isArray(entry))
          throw new ApiFailure("SANDBOX_OUTPUT_INVALID", 422, "python_sandbox 行格式无效。");
        const { _row_uid, values } = entry as { _row_uid?: unknown; values?: unknown };
        if (_row_uid !== chunk[i]!.uid)
          throw new ApiFailure("SANDBOX_ROW_ORDER", 422, "python_sandbox 不得重排或替换行 uid。");
        if (!values || typeof values !== "object" || Array.isArray(values))
          throw new ApiFailure("SANDBOX_OUTPUT_INVALID", 422, "python_sandbox 输出缺少 values。");
        const record = values as Record<string, unknown>;
        const outputIds = input.outputs.map((f) => f.id);
        for (const key of Object.keys(record)) {
          if (!outputIds.includes(key))
            throw new ApiFailure("SANDBOX_OUTPUT_COLUMNS", 422, `python_sandbox 输出了未声明列 ${key}。`);
        }
        const ordered = input.outputs.map((field) => {
          if (!(field.id in record))
            throw new ApiFailure("SANDBOX_OUTPUT_COLUMNS", 422, `python_sandbox 缺少输出列 ${field.id}。`);
          return coerceOutputValue(field, record[field.id]);
        });
        wave.push(ordered);
      }
      return { rows: wave, stdoutBytes };
    };

    const cached = pythonCache.get(cacheKey);
    let wave: Automation.Scalar[][];
    let stdoutBytes: number;
    if (cached && input.runtime.replay) {
      const again = await runOnce();
      const digest = createHash("sha256")
        .update(canonicalJson(again.rows))
        .digest("hex");
      if (digest !== cached.digest)
        throw new ApiFailure("SANDBOX_OUTPUT_DRIFT", 422, "回放时 python_sandbox 输出漂移，阻断发布。");
      wave = again.rows;
      stdoutBytes = again.stdoutBytes;
    } else if (cached) {
      wave = cached.rows;
      stdoutBytes = cached.stdoutBytes;
    } else {
      const ran = await runOnce();
      wave = ran.rows;
      stdoutBytes = ran.stdoutBytes;
      pythonCache.set(cacheKey, {
        inputHash: inputText,
        digest: createHash("sha256").update(canonicalJson(wave)).digest("hex"),
        rows: wave,
        stdoutBytes,
      });
    }
    void stdoutBytes;
    for (let i = 0; i < chunk.length; i += 1) {
      const sourceRow = chunk[i]!;
      const values: Record<string, Automation.Scalar> = {};
      input.outputs.forEach((field, index) => {
        values[field.id] = wave[i]![index]!;
      });
      outputRows.push({
        uid: sourceRow.uid,
        values,
        isNew: sourceRow.isNew,
        nodeId: input.nodeId,
        sourceKey: sourceRow.sourceKey,
        revision: sourceRow.revision,
        parents: [{ nodeId: sourceRow.nodeId ?? input.nodeId, uid: sourceRow.uid, field: input.outputs[0]!.id }],
      });
    }
  }
  return {
    rows: outputRows,
    stepsFor: (uid: string) => {
      const row = outputRows.find((r) => r.uid === uid);
      if (!row) return [];
      return input.outputs.map((field, index) => ({
        stepId: `s_${createHash("sha256")
          .update(`${input.nodeId}\u0000${field.id}\u0000python`)
          .digest("hex")
          .slice(0, 24)}_${index}`,
        nodeId: input.nodeId,
        _row_uid: uid,
        field: field.id,
        op: "python_sandbox",
        args: [],
        result: row.values[field.id] ?? null,
        ...(field.unit ? { unit: field.unit } : {}),
        parents: [],
      }));
    },
  };
}
