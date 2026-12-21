/**
 * 自研实验状态机与 Worker（55a §5）。
 *
 * - createAutoLabRun：严格校验 LabInput，从本案卷 vault 解析 seedRefs（去凭据、
 *   不自动 clone），把不可变初始文件快照存入 kernelHome/lab-cas/<account>/<sha256>，
 *   再在短事务内复核权限并插入 queued（同账号单活跃实验，冲突 409 LAB_BUSY）。
 * - Worker：独立 3s 轮询 reinlab_research_due_accounts()，FOR UPDATE SKIP LOCKED
 *   领 queued 或租约过期 running（generation+1，30s 租约每 10s 续租）。
 * - 第 0 轮只跑基线；后续每轮以当前最佳快照为 parent，调本机 Magpie 生成
 *   {hypothesis, files:[{path,beforeHash,content}]}，只允许修改 src/ 下已有
 *   .py/.js/.mjs（最多 8 文件 128 KiB），生成 unified diff 后送隔离容器评测；
 *   严格解析末行 METRIC=<number> 或单行 JSON {[metricName]:number}，按方向比较。
 * - 轮数/时间耗尽且已有基线 → completed 并生成准确结论；无基线/隔离失效 →
 *   failed；取消 → cancelling → 停进程清临时目录 → cancelled。
 * - completed 且 autoFuseMaster 或 fuseRequested 时调 notifySourcePublished
 *   自动触发首页定稿重整。
 */
import type pg from "pg";
import { randomUUID } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { mkdir, open, readFile, chmod } from "node:fs/promises";
import path from "node:path";
import type { Research } from "@reinlab/contracts";
import { ApiFailure } from "../api/errors";
import type { Database } from "../db/database";
import {
  base64UrlCursor,
  canonicalJson,
  decodeSourceKey,
  isUuid,
  isoOf,
  pageLimit,
  parseCursor,
  parseJsonArray,
  parseJsonObject,
  sha256Hex,
  withResearchClient,
  type DbOrClient,
} from "./common";
import { resolveCanonicalCase } from "./cases";
import { queryCaseVault } from "./vault";
import { notifySourcePublished } from "./master-compiler";
import { magpieChatJson, parseMagpieJsonContent } from "./magpie";
import { openPackItem } from "../swarm/archive";
import {
  cleanupLabContainers,
  isSafeLabRelativePath,
  LabSandboxUnavailableError,
  normalizeLabEvalCommand,
  runLabExec,
  validateLabFiles,
  validateLabExecInput,
  type LabExecFile,
  type LabExecResult,
  type LabExecRunner,
} from "../kernel/lab-exec";

export type AutoLabDeps = {
  db: Database;
  /** 宿主 kernelHome；CAS 存放 lab-cas/<account>/<sha256>。 */
  kernelHome?: string;
  /** 本机 Magpie JSON 通道；缺省固定 research/magpie。 */
  magpieChatJson?: typeof magpieChatJson;
  chatJson?: typeof magpieChatJson;
  /** 注入自定义执行器（单测可无 Docker）；缺省用 lab-exec 一次性隔离容器。 */
  execRunner?: LabExecRunner;
  labExecRunner?: LabExecRunner;
  dockerHost?: string;
  wakeAutoLabWorker?: () => void | Promise<void>;
  wakeMasterWorker?: () => void | Promise<void>;
};

export type AutoLabWorkerOptions = AutoLabDeps & {
  pollMs?: number;
  leaseMs?: number;
  renewMs?: number;
  now?: () => number;
  logger?: (entry: Record<string, unknown>) => void;
};

const MAX_GOAL_CHARS = 4000;
const MAX_SEED_REFS = 64;
const MAX_PATCH_FILES = 8;
const MAX_PATCH_BYTES = 128 * 1024;
const MAX_SEARCH_FILES = 200;
const MAX_SEARCH_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_TEXT_SEED_BYTES = 512 * 1024;
const METRIC_RE = /^METRIC=(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/;
const METRIC_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const EVAL_TARGET: Record<string, string> = {
  python3: "eval.py",
  node: "eval.mjs",
};

function labKernelHome(deps: { kernelHome?: string }): string {
  if (!deps.kernelHome || typeof deps.kernelHome !== "string")
    throw new ApiFailure(
      "LAB_SANDBOX_UNAVAILABLE",
      503,
      "实验室缺少隔离存储根（kernelHome）。",
    );
  return path.resolve(deps.kernelHome);
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string" || !value) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 去掉 URL 里的凭据，保留 HTTPS/HTTP 元数据；不做任何 clone。 */
export function sanitizeSeedUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    // 非 URL 文本里的 http(s) 链接也去凭据，绝不保留 user:pass@。
    return value.replace(
      /(https?:\/\/)([^/\s@]+)@/gi,
      "$1",
    );
  }
}

function sanitizeText(value: unknown, max = 2000): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/(https?:\/\/)([^/\s@]+)@/gi, "$1")
    .replace(/\u0000/g, "")
    .slice(0, max);
}

// ── LabInput 校验与序列化 ──────────────────────────────────────────

export function validateLabInput(raw: unknown): Research.LabInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new ApiFailure("INVALID_INPUT", 400, "实验输入必须是 JSON 对象。");
  const input = raw as Record<string, unknown>;
  const allowed = new Set([
    "goal",
    "metricName",
    "direction",
    "evalCommand",
    "budgetCny",
    "maxIterations",
    "maxSeconds",
    "timeoutSeconds",
    "seedRefs",
    "autoFuseMaster",
    "files",
  ]);
  for (const key of Object.keys(input))
    if (!allowed.has(key))
      throw new ApiFailure("INVALID_INPUT", 400, `不支持的实验字段：${key}。`);
  const goal = typeof input.goal === "string" ? input.goal.trim() : "";
  if (!goal || goal.length > MAX_GOAL_CHARS)
    throw new ApiFailure("INVALID_INPUT", 400, "goal 不能为空且不超过 4000 字。");
  const metricName = typeof input.metricName === "string" ? input.metricName.trim() : "";
  if (!METRIC_NAME_RE.test(metricName))
    throw new ApiFailure(
      "INVALID_INPUT",
      400,
      "metricName 必须是 ASCII 标识符（字母/下划线开头，字母数字下划线，最多 64 字符）。",
    );
  const direction = input.direction;
  if (direction !== "max" && direction !== "min")
    throw new ApiFailure("INVALID_INPUT", 400, "direction 只能是 max 或 min。");
  const evalCommand = normalizeLabEvalCommand(input.evalCommand);
  if (!evalCommand)
    throw new ApiFailure(
      "INVALID_INPUT",
      400,
      "evalCommand 只允许 [\"python3\",\"-I\",\"-B\",\"eval.py\"] 或 [\"node\",\"eval.mjs\"]。",
    );
  if (input.budgetCny !== 0)
    throw new ApiFailure("INVALID_INPUT", 400, "自研实验预算上限必须为 0。");
  const maxIterations = Number(input.maxIterations);
  if (!Number.isSafeInteger(maxIterations) || maxIterations < 1 || maxIterations > 50)
    throw new ApiFailure("INVALID_INPUT", 400, "maxIterations 必须是 1–50 的整数。");
  const maxSeconds = Number(input.maxSeconds);
  if (!Number.isSafeInteger(maxSeconds) || maxSeconds < 10 || maxSeconds > 3600)
    throw new ApiFailure("INVALID_INPUT", 400, "maxSeconds 必须是 10–3600 的整数。");
  const timeoutSeconds = Number(input.timeoutSeconds);
  if (
    !Number.isSafeInteger(timeoutSeconds) ||
    timeoutSeconds < 1 ||
    timeoutSeconds > 120 ||
    timeoutSeconds > maxSeconds
  )
    throw new ApiFailure(
      "INVALID_INPUT",
      400,
      "timeoutSeconds 必须是 1–120 的整数且不超过 maxSeconds。",
    );
  if (!Array.isArray(input.seedRefs))
    throw new ApiFailure("INVALID_INPUT", 400, "seedRefs 必须是数组。");
  if (input.seedRefs.length > MAX_SEED_REFS)
    throw new ApiFailure("INVALID_INPUT", 400, "seedRefs 最多 64 项。");
  const seedRefs: Research.Seed[] = [];
  const seenSeedKeys = new Set<string>();
  for (const rawRef of input.seedRefs) {
    if (!rawRef || typeof rawRef !== "object" || Array.isArray(rawRef))
      throw new ApiFailure("INVALID_INPUT", 400, "seedRefs 每一项必须是对象。");
    const entry = rawRef as { key?: unknown; description?: unknown };
    for (const key of Object.keys(entry))
      if (key !== "key" && key !== "description")
        throw new ApiFailure("INVALID_INPUT", 400, "seedRefs 包含不支持的字段。");
    if (typeof entry.key !== "string" || !entry.key || entry.key.length > 4096)
      throw new ApiFailure("INVALID_INPUT", 400, "种子引用 key 无效。");
    if (!decodeSourceKey(entry.key))
      throw new ApiFailure("INVALID_INPUT", 400, "种子引用 key 不是有效的来源键。");
    if (seenSeedKeys.has(entry.key))
      throw new ApiFailure("INVALID_INPUT", 400, "seedRefs 不能重复引用同一个 key。");
    seenSeedKeys.add(entry.key);
    if (
      entry.description !== undefined &&
      (typeof entry.description !== "string" || entry.description.length > 500)
    )
      throw new ApiFailure("INVALID_INPUT", 400, "种子引用 description 无效。");
    seedRefs.push({
      key: entry.key,
      ...(typeof entry.description === "string" && entry.description
        ? { description: entry.description }
        : {}),
    });
  }
  const autoFuseMaster =
    input.autoFuseMaster === undefined ? true : input.autoFuseMaster;
  if (typeof autoFuseMaster !== "boolean")
    throw new ApiFailure("INVALID_INPUT", 400, "autoFuseMaster 必须是布尔值。");
  let files: LabExecFile[];
  try {
    files = validateLabFiles(input.files);
  } catch (error) {
    throw new ApiFailure("INVALID_INPUT", 400, `初始文件无效：${messageOf(error)}。`);
  }
  if (!files.length)
    throw new ApiFailure("LAB_SEED_INCOMPLETE", 422, "缺少可执行的基线文件。");
  const evalTarget = EVAL_TARGET[evalCommand[0]!]!;
  const otherEval = evalTarget === "eval.py" ? "eval.mjs" : "eval.py";
  for (const file of files) {
    const p = file.path;
    const allowedPath =
      p === "eval.py" ||
      p === "eval.mjs" ||
      p.startsWith("src/") ||
      p.startsWith("data/");
    if (!allowedPath || p === "seed.json")
      throw new ApiFailure(
        "INVALID_INPUT",
        400,
        `初始文件只允许 eval.py / eval.mjs、src/ 与 data/，且 seed.json 保留：${p}。`,
      );
    if (p === otherEval)
      throw new ApiFailure(
        "INVALID_INPUT",
        400,
        `evalCommand 与评测入口不一致：${otherEval} 不是本次入口。`,
      );
    if (p.startsWith("src/")) {
      const ext = path.posix.extname(p).toLowerCase();
      if (![".py", ".js", ".mjs"].includes(ext))
        throw new ApiFailure(
          "INVALID_INPUT",
          400,
          `src/ 下只允许 .py/.js/.mjs：${p}。`,
        );
    }
  }
  if (!files.some((file) => file.path === evalTarget))
    throw new ApiFailure(
      "LAB_SEED_INCOMPLETE",
      422,
      `缺少可执行基线入口 ${evalTarget}。`,
    );
  return {
    goal,
    metricName,
    direction,
    evalCommand,
    budgetCny: 0,
    maxIterations,
    maxSeconds,
    timeoutSeconds,
    seedRefs,
    autoFuseMaster,
    files: files.map((file) => ({ path: file.path, content: file.content })),
  };
}

export function labRowToDomain(row: Record<string, unknown>): Research.Lab {
  const evalRaw = parseJsonArray(row.eval_command);
  const evalCommand =
    normalizeLabEvalCommand(evalRaw) ??
    (["python3", "-I", "-B", "eval.py"] as const);
  const seedRefs: Research.Seed[] = parseJsonArray(row.seed_refs)
    .map(parseJsonObject)
    .filter((entry): entry is Record<string, unknown> => Boolean(entry))
    .filter((entry) => typeof entry.key === "string")
    .map((entry) => ({
      key: String(entry.key),
      ...(typeof entry.description === "string" && entry.description
        ? { description: entry.description }
        : {}),
    }));
  const bestIteration =
    row.best_iteration === null || row.best_iteration === undefined
      ? null
      : Number(row.best_iteration);
  const bestMetric =
    row.best_metric === null || row.best_metric === undefined
      ? null
      : Number(row.best_metric);
  return {
    labRunId: String(row.lab_run_id),
    dossierId: String(row.dossier_id),
    goal: String(row.goal ?? ""),
    metricName: String(row.metric_name ?? ""),
    direction: row.direction === "min" ? "min" : "max",
    evalCommand: [...evalCommand] as Research.LabInput["evalCommand"],
    budgetCny: 0,
    maxIterations: Number(row.max_iterations ?? 1),
    maxSeconds: Number(row.max_seconds ?? 10),
    timeoutSeconds: Number(row.timeout_seconds ?? 1),
    seedRefs,
    autoFuseMaster: Boolean(row.auto_fuse_master),
    fuseRequested: Boolean(row.fuse_requested),
    state: String(row.state) as Research.Lab["state"],
    bestIteration,
    bestMetric,
    conclusion:
      row.conclusion === null || row.conclusion === undefined
        ? null
        : String(row.conclusion),
    errorCode:
      row.error_code === null || row.error_code === undefined
        ? null
        : String(row.error_code),
    createdAt: isoOf(row.created_at) ?? new Date(0).toISOString(),
    startedAt: isoOf(row.started_at),
    endedAt: isoOf(row.ended_at),
  };
}

function iterationRowToDomain(row: Record<string, unknown>): Research.Iteration {
  return {
    iteration: Number(row.iteration),
    parentIteration:
      row.parent_iteration === null || row.parent_iteration === undefined
        ? null
        : Number(row.parent_iteration),
    hypothesis: String(row.hypothesis ?? ""),
    codeDiff: String(row.code_diff ?? ""),
    stdout: String(row.stdout ?? ""),
    stderr: String(row.stderr ?? ""),
    metric:
      row.metric === null || row.metric === undefined ? null : Number(row.metric),
    decision: String(row.decision ?? "error") as Research.Iteration["decision"],
    snapshotHash:
      row.snapshot_hash === null || row.snapshot_hash === undefined
        ? null
        : String(row.snapshot_hash),
    durationMs: Number(row.duration_ms ?? 0),
    errorCode:
      row.error_code === null || row.error_code === undefined
        ? null
        : String(row.error_code),
    createdAt: isoOf(row.created_at) ?? new Date(0).toISOString(),
  };
}

// ── 不可变 CAS 快照（kernelHome/lab-cas/<account>/<sha256>）─────────

export function labCasFilePath(
  kernelHome: string,
  account: string,
  hash: string,
): string {
  if (!isUuid(account) || !/^[0-9a-f]{64}$/.test(hash))
    throw new Error("LAB_CAS_KEY_INVALID");
  const root = path.resolve(kernelHome, "lab-cas");
  const file = path.resolve(root, account.toLowerCase(), hash);
  if (!file.startsWith(root + path.sep)) throw new Error("LAB_CAS_PATH_INVALID");
  return file;
}

export function normalizeSnapshotFiles(files: readonly LabExecFile[]): LabExecFile[] {
  return [...files]
    .map((file) => ({ path: file.path, content: file.content }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function snapshotCanonical(files: readonly LabExecFile[]): string {
  return canonicalJson({ files: normalizeSnapshotFiles(files) });
}

export function snapshotHashOf(files: readonly LabExecFile[]): string {
  return sha256Hex(snapshotCanonical(files));
}

export async function storeLabSnapshot(
  kernelHome: string,
  account: string,
  files: readonly LabExecFile[],
): Promise<{ hash: string; files: LabExecFile[] }> {
  const normalized = normalizeSnapshotFiles(files);
  const canonicalText = canonicalJson({ files: normalized });
  const hash = sha256Hex(canonicalText);
  const file = labCasFilePath(kernelHome, account, hash);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    await chmod(path.dirname(file), 0o700).catch(() => undefined);
    const handle = await open(file, "wx", 0o600);
    try {
      await handle.writeFile(canonicalText, "utf8");
      await handle.sync().catch(() => undefined);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as { code?: string })?.code !== "EEXIST") throw error;
    const existing = await readFile(file, "utf8");
    if (sha256Hex(existing) !== hash)
      throw new ApiFailure("ARCHIVE_CONFLICT", 409, "实验室快照 CAS 内容冲突。");
  }
  return { hash, files: normalized };
}

export async function readLabSnapshot(
  kernelHome: string,
  account: string,
  hash: string,
): Promise<LabExecFile[]> {
  if (!/^[0-9a-f]{64}$/.test(hash))
    throw new Error("LAB_SNAPSHOT_HASH_INVALID");
  const file = labCasFilePath(kernelHome, account, hash);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    throw new Error("LAB_SNAPSHOT_MISSING");
  }
  if (sha256Hex(text) !== hash) throw new Error("LAB_SNAPSHOT_CORRUPT");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("LAB_SNAPSHOT_CORRUPT");
  }
  const object = parseJsonObject(parsed);
  if (!object || !Array.isArray(object.files))
    throw new Error("LAB_SNAPSHOT_CORRUPT");
  const files: LabExecFile[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const raw of object.files as unknown[]) {
    const entry = parseJsonObject(raw);
    if (!entry || typeof entry.path !== "string" || typeof entry.content !== "string")
      throw new Error("LAB_SNAPSHOT_CORRUPT");
    if (seen.has(entry.path)) throw new Error("LAB_SNAPSHOT_CORRUPT");
    seen.add(entry.path);
    total += Buffer.byteLength(entry.content, "utf8");
    if (total > MAX_SEARCH_TOTAL_BYTES) throw new Error("LAB_SNAPSHOT_CORRUPT");
    files.push({ path: entry.path, content: entry.content });
  }
  const normalized = normalizeSnapshotFiles(files);
  if (snapshotHashOf(normalized) !== hash)
    throw new Error("LAB_SNAPSHOT_CORRUPT");
  return normalized;
}

// ── 种子解析（从 vault 拉真实结论/原件，去凭据，不自动 clone）──────

type SeedMaterial = {
  key: string;
  kind: string;
  description?: string;
  data: Record<string, unknown>;
};

function safeSeedFilename(raw: string, fallback: string): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 80);
  if (!cleaned || cleaned === "." || cleaned === "..") return fallback;
  if (/^\.env/i.test(cleaned) || /^\.git/i.test(cleaned)) return fallback;
  return cleaned;
}

function looksLikeZip(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)
  );
}

/**
 * 安全解包 UTF-8 普通文件 ZIP：拒绝链接、重复规范化路径、嵌套包、.git/.env/凭据文件，
 * 最多 200 文件、解包总大小 32 MiB。
 */
export function extractSafeSeedZip(bytes: Uint8Array): LabExecFile[] {
  if (!looksLikeZip(bytes)) throw new Error("ZIP_INVALID");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65_557); i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("ZIP_INVALID");
  const entryCount = view.getUint16(eocd + 10, true);
  const centralSize = view.getUint32(eocd + 12, true);
  const centralOffset = view.getUint32(eocd + 16, true);
  if (
    entryCount > MAX_SEARCH_FILES ||
    centralOffset + centralSize > bytes.length
  )
    throw new Error("ZIP_INVALID");
  let cursor = centralOffset;
  const out: LabExecFile[] = [];
  const seen = new Set<string>();
  let total = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > bytes.length || view.getUint32(cursor, true) !== 0x02014b50)
      throw new Error("ZIP_INVALID");
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const externalAttrs = view.getUint32(cursor + 38, true);
    const localOffset = view.getUint32(cursor + 42, true);
    if (cursor + 46 + nameLen > bytes.length) throw new Error("ZIP_INVALID");
    if (flags & 0x1) throw new Error("ZIP_ENCRYPTED");
    let name: string;
    try {
      name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLen));
    } catch {
      throw new Error("ZIP_NAME_INVALID");
    }
    cursor += 46 + nameLen + extraLen + commentLen;
    const unixMode = (externalAttrs >>> 16) & 0xffff;
    if ((unixMode & 0xf000) === 0xa000) throw new Error("ZIP_SYMLINK_FORBIDDEN");
    if (name.endsWith("/")) continue;
    if (!isSafeLabRelativePath(name)) throw new Error("ZIP_PATH_FORBIDDEN");
    if (name.toLowerCase().endsWith(".zip")) throw new Error("ZIP_NESTED_FORBIDDEN");
    if (seen.has(name)) throw new Error("ZIP_DUPLICATE_PATH");
    seen.add(name);
    const lower = name.toLowerCase();
    const segments = lower.split("/");
    if (
      segments.some(
        (segment) =>
          segment === ".git" ||
          segment === ".env" ||
          segment.startsWith(".env.") ||
          segment === ".ssh" ||
          segment === ".aws" ||
          segment === ".npmrc" ||
          segment === ".netrc" ||
          segment === ".git-credentials" ||
          segment === "id_rsa" ||
          segment === "id_ed25519",
      )
    )
      throw new Error("ZIP_PATH_FORBIDDEN");
    if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50)
      throw new Error("ZIP_INVALID");
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compressedSize > bytes.length) throw new Error("ZIP_INVALID");
    if (uncompressedSize > MAX_SEARCH_TOTAL_BYTES || total + uncompressedSize > MAX_SEARCH_TOTAL_BYTES)
      throw new Error("ZIP_TOO_LARGE");
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize);
    let data: Uint8Array;
    if (method === 0) data = compressed;
    else if (method === 8) {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: MAX_SEARCH_TOTAL_BYTES });
      } catch {
        throw new Error("ZIP_CORRUPT");
      }
    } else throw new Error("ZIP_METHOD_FORBIDDEN");
    if (data.length > MAX_SEARCH_TOTAL_BYTES || data.length < 0)
      throw new Error("ZIP_TOO_LARGE");
    total += data.length;
    if (total > MAX_SEARCH_TOTAL_BYTES) throw new Error("ZIP_TOO_LARGE");
    let content: string;
    try {
      content = decoder.decode(data);
    } catch {
      throw new Error("ZIP_NOT_UTF8");
    }
    if (content.includes("\u0000")) throw new Error("ZIP_BINARY_FORBIDDEN");
    out.push({ path: name, content });
  }
  return out;
}

type SeedResolution = {
  entries: SeedMaterial[];
  files: LabExecFile[];
};

async function resolveSeedMaterials(
  db: Database,
  account: string,
  rootDossierId: string,
  seedRefs: readonly Research.Seed[],
  options: { client?: pg.PoolClient } = {},
): Promise<SeedResolution> {
  const entries: SeedMaterial[] = [];
  const files: LabExecFile[] = [];
  let zipCounter = 0;
  for (let index = 0; index < seedRefs.length; index += 1) {
    const ref = seedRefs[index]!;
    const page = await queryCaseVault(
      options.client ?? db,
      account,
      rootDossierId,
      { key: ref.key, limit: 100 },
    );
    const match = page.items.find((entry) => entry.key === ref.key) ?? page.items[0];
    if (!match)
      throw new ApiFailure(
        "LAB_SEED_INCOMPLETE",
        422,
        `种子引用不存在或不可访问：${ref.key.slice(0, 24)}…。`,
      );
    if (match.kind === "junk")
      throw new ApiFailure("LAB_SEED_INCOMPLETE", 422, "废料不能作为实验种子。");
    if (match.kind === "claim") {
      const claim = match.claim;
      entries.push({
        key: ref.key,
        kind: "claim",
        ...(ref.description ? { description: ref.description } : {}),
        data: {
          id: claim.id,
          version: claim.version,
          text: sanitizeText(claim.text, 4000),
          status: claim.status,
          group: match.group,
          conditions: (claim.conditions ?? []).map((entry) => sanitizeText(entry, 500)),
          ...(claim.scope ? { scope: sanitizeText(claim.scope, 500) } : {}),
          evidenceKeys: match.evidenceKeys.slice(0, 40),
        },
      });
      continue;
    }
    if (match.kind === "evidence") {
      const evidence = match.evidence;
      entries.push({
        key: ref.key,
        kind: "evidence",
        ...(ref.description ? { description: ref.description } : {}),
        data: {
          id: evidence.id,
          source: {
            kind: evidence.source?.kind ?? "other",
            title: sanitizeText(evidence.source?.title, 500),
            ref: sanitizeSeedUrl(evidence.source?.ref) ?? sanitizeText(evidence.source?.ref, 500),
            ...(evidence.source?.version
              ? { version: sanitizeText(evidence.source.version, 120) }
              : {}),
          },
          access: evidence.access,
          how: sanitizeText(evidence.how, 500),
          locator: evidence.locator
            ? {
                ...(evidence.locator.page !== undefined
                  ? { page: evidence.locator.page }
                  : {}),
                ...(evidence.locator.section
                  ? { section: sanitizeText(evidence.locator.section, 500) }
                  : {}),
                ...(evidence.locator.lines
                  ? { lines: sanitizeText(evidence.locator.lines, 500) }
                  : {}),
                ...(evidence.locator.quote
                  ? { quote: sanitizeText(evidence.locator.quote, 2000) }
                  : {}),
              }
            : null,
          packKeys: match.packKeys.slice(0, 20),
        },
      });
      continue;
    }
    if (match.kind === "pack") {
      const item = match.item;
      const parts = decodeSourceKey(ref.key)!;
      let streamed: { body: ReadableStream<Uint8Array>; mime: string; bytes: number; sha256: string };
      try {
        streamed = await openPackItem(
          { account, runId: parts.runId, version: parts.deliveryVersion },
          item.itemId,
        );
      } catch {
        throw new ApiFailure(
          "LAB_SEED_INCOMPLETE",
          422,
          `种子原件未归档或不可校验：${sanitizeText(item.sourceUrl ?? item.finalUrl ?? item.itemId, 120)}。`,
        );
      }
      if (streamed.bytes > 8 * 1024 * 1024)
        throw new ApiFailure("LAB_SEED_INCOMPLETE", 422, "种子原件超过实验室导入上限。");
      const reader = streamed.body.getReader();
      const chunks: Uint8Array[] = [];
      let readBytes = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            readBytes += value.byteLength;
            if (readBytes > 8 * 1024 * 1024) {
              await reader.cancel().catch(() => undefined);
              throw new ApiFailure("LAB_SEED_INCOMPLETE", 422, "种子原件超过实验室导入上限。");
            }
            chunks.push(value);
          }
        }
      } finally {
        reader.releaseLock?.();
      }
      const bytes = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
      const sha = sha256Hex(bytes);
      if (sha !== item.sha256 || (item.bytes !== undefined && item.bytes !== bytes.length))
        throw new ApiFailure("ARCHIVE_CONFLICT", 409, "种子原件摘要或大小不匹配。");
      const mime = (item.mime || streamed.mime || "").toLowerCase();
      const importedFiles: string[] = [];
      if (looksLikeZip(bytes)) {
        let extracted: LabExecFile[];
        try {
          extracted = extractSafeSeedZip(bytes);
        } catch (error) {
          throw new ApiFailure(
            "LAB_SEED_INCOMPLETE",
            422,
            `种子压缩包不安全或损坏：${messageOf(error)}。`,
          );
        }
        zipCounter += 1;
        const prefix = `data/seed-${index + 1}-zip${zipCounter}`;
        for (const entry of extracted) {
          const packed = `${prefix}/${entry.path}`;
          if (!isSafeLabRelativePath(packed))
            throw new ApiFailure("LAB_SEED_INCOMPLETE", 422, "种子压缩包路径越界。");
          if (files.some((file) => file.path === packed))
            throw new ApiFailure("LAB_SEED_INCOMPLETE", 422, "种子压缩包存在重复路径。");
          files.push({ path: packed, content: entry.content });
          importedFiles.push(packed);
        }
      } else if (
        bytes.length <= MAX_TEXT_SEED_BYTES &&
        !bytes.includes(0) &&
        (mime.startsWith("text/") ||
          mime.includes("json") ||
          mime.includes("xml") ||
          mime.includes("markdown") ||
          mime.includes("csv") ||
          mime.includes("javascript") ||
          mime.includes("python"))
      ) {
        let content: string | null = null;
        try {
          content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          content = null;
        }
        if (content !== null && content.length <= MAX_TEXT_SEED_BYTES) {
          const name = safeSeedFilename(
            item.sourceUrl ?? item.finalUrl ?? item.itemId,
            `item-${index + 1}.txt`,
          );
          const filePath = `data/seed-${index + 1}-${name}`;
          if (files.some((file) => file.path === filePath))
            throw new ApiFailure("LAB_SEED_INCOMPLETE", 422, "种子文件名冲突。");
          files.push({ path: filePath, content });
          importedFiles.push(filePath);
        }
      }
      entries.push({
        key: ref.key,
        kind: "pack",
        ...(ref.description ? { description: ref.description } : {}),
        data: {
          itemId: item.itemId,
          kind: item.kind,
          tag: item.tag ?? null,
          sourceUrl: sanitizeSeedUrl(item.sourceUrl),
          finalUrl: sanitizeSeedUrl(item.finalUrl),
          landingUrl: sanitizeSeedUrl(item.landingUrl),
          sha256: item.sha256,
          bytes: item.bytes,
          mime: item.mime,
          autoClone: false,
          importedFiles,
        },
      });
      continue;
    }
    if (match.kind === "lab") {
      entries.push({
        key: ref.key,
        kind: "lab",
        ...(ref.description ? { description: ref.description } : {}),
        data: {
          labRunId: match.runId,
          iteration: match.iteration,
          metric: match.metric,
          conclusion: sanitizeText(match.conclusion, 2000),
        },
      });
      continue;
    }
    throw new ApiFailure("LAB_SEED_INCOMPLETE", 422, "不支持的种子类型。");
  }
  return { entries, files };
}

// ── 初始输入准备（预检 + CAS）与事务插入 ───────────────────────────

export type PreparedAutoLabRun = {
  input: Research.LabInput;
  account: string;
  rootDossierId: string;
  initialFiles: LabExecFile[];
  snapshotHash: string;
  seedJsonText: string;
  resolvedSeedEntries: SeedMaterial[];
};

export async function prepareAutoLabRunInput(
  deps: AutoLabDeps,
  account: string,
  dossierId: string,
  rawInput: unknown,
): Promise<PreparedAutoLabRun> {
  const kernelHome = labKernelHome(deps);
  if (!isUuid(account))
    throw new ApiFailure("AUTH_INVALID", 401, "账户身份无效。");
  if (!isUuid(dossierId))
    throw new ApiFailure("DOSSIER_NOT_FOUND", 404, "找不到这份案卷。");
  const input = validateLabInput(rawInput);
  const resolved = await resolveCanonicalCase(deps.db, account, dossierId);
  if (resolved.deletion === "deleted" || resolved.deletion === "stopping")
    throw new ApiFailure("CASE_DELETED", 410, "案卷已删除。");
  const { entries, files: seedFiles } = await resolveSeedMaterials(
    deps.db,
    account,
    resolved.rootDossierId,
    input.seedRefs,
  );
  const userFiles = input.files;
  const usedPaths = new Set(userFiles.map((file) => file.path));
  if (usedPaths.has("seed.json"))
    throw new ApiFailure("INVALID_INPUT", 400, "seed.json 为保留文件，不能由请求覆盖。");
  for (const file of seedFiles) {
    if (usedPaths.has(file.path))
      throw new ApiFailure(
        "INVALID_INPUT",
        400,
        `种子导入文件与初始文件重名：${file.path}。`,
      );
  }
  const seedJsonObject = {
    version: 1,
    authorization: {
      source: "research_case_vault",
      readOnly: true,
      autoClone: false,
    },
    seedRefs: input.seedRefs.map((ref) => ({
      key: ref.key,
      ...(ref.description ? { description: ref.description } : {}),
    })),
    materials: entries,
  };
  const seedJsonText = canonicalJson(seedJsonObject);
  const initialFiles = normalizeSnapshotFiles([
    ...userFiles.map((file) => ({ path: file.path, content: file.content })),
    { path: "seed.json", content: seedJsonText },
    ...seedFiles,
  ]);
  validateLabExecInput({
    files: initialFiles,
    evalCommand: input.evalCommand,
    timeoutSeconds: input.timeoutSeconds,
  });
  const stored = await storeLabSnapshot(kernelHome, account, initialFiles);
  return {
    input,
    account,
    rootDossierId: resolved.rootDossierId,
    initialFiles: stored.files,
    snapshotHash: stored.hash,
    seedJsonText,
    resolvedSeedEntries: entries,
  };
}

export async function insertPreparedAutoLabRun(
  client: pg.PoolClient,
  account: string,
  dossierId: string,
  prepared: PreparedAutoLabRun,
): Promise<Research.Lab> {
  const resolved = await resolveCanonicalCase(client, account, dossierId);
  if (resolved.deletion === "deleted" || resolved.deletion === "stopping")
    throw new ApiFailure("CASE_DELETED", 410, "案卷已删除。");
  if (resolved.rootDossierId !== prepared.rootDossierId)
    throw new ApiFailure("STALE_REVISION", 409, "案卷归属已变化，请重试。");
  // 事务内复核种子权限：每个引用仍能按本案卷 key 精确命中。
  for (const ref of prepared.input.seedRefs) {
    const page = await queryCaseVault(client, account, resolved.rootDossierId, {
      key: ref.key,
      limit: 20,
    });
    if (!page.items.some((entry) => entry.key === ref.key))
      throw new ApiFailure(
        "LAB_SEED_INCOMPLETE",
        422,
        `种子权限复核失败：${ref.key.slice(0, 24)}…。`,
      );
  }
  const active = (
    await client.query(
      `select lab_run_id, state from research_auto_lab_run
        where account_id=$1 and state in ('queued','running','cancelling')
        limit 1`,
      [account],
    )
  ).rows[0] as { lab_run_id?: string; state?: string } | undefined;
  if (active?.lab_run_id)
    throw new ApiFailure("LAB_BUSY", 409, "同账号已有实验在进行，请等它结束后重试。", {
      activeLabRunId: String(active.lab_run_id),
    });
  const labRunId = randomUUID();
  try {
    const row = (
      await client.query(
        `insert into research_auto_lab_run(
           account_id, lab_run_id, dossier_id, goal, metric_name, direction,
           eval_command, budget_cny, max_iterations, max_seconds, timeout_seconds,
           seed_refs, seed_hash, auto_fuse_master, fuse_requested, state
         ) values($1,$2,$3,$4,$5,$6,$7::jsonb,0,$8,$9,$10,$11::jsonb,$12,$13,false,'queued')
         returning *`,
        [
          account,
          labRunId,
          resolved.rootDossierId,
          prepared.input.goal,
          prepared.input.metricName,
          prepared.input.direction,
          JSON.stringify(prepared.input.evalCommand),
          prepared.input.maxIterations,
          prepared.input.maxSeconds,
          prepared.input.timeoutSeconds,
          JSON.stringify(prepared.input.seedRefs),
          prepared.snapshotHash,
          prepared.input.autoFuseMaster,
        ],
      )
    ).rows[0] as Record<string, unknown>;
    return labRowToDomain(row);
  } catch (error) {
    if ((error as { code?: string })?.code === "23505")
      throw new ApiFailure("LAB_BUSY", 409, "同账号已有实验在进行，请等它结束后重试。");
    throw error;
  }
}

export async function createAutoLabRun(
  deps: AutoLabDeps,
  account: string,
  dossierId: string,
  input: unknown,
): Promise<Research.Lab> {
  const prepared = await prepareAutoLabRunInput(deps, account, dossierId, input);
  const created = await withResearchClient(deps.db, account, async (client) =>
    insertPreparedAutoLabRun(client, account, dossierId, prepared),
  );
  try {
    await deps.wakeAutoLabWorker?.();
  } catch {
    /* wake 失败由 3s 轮询兜底 */
  }
  return created;
}

// ── 读 / 取消 / 请求融合 ──────────────────────────────────────────

export async function listAutoLabRuns(
  dbOrClient: DbOrClient,
  account: string,
  dossierId: string,
  query: { cursor?: string; limit?: number | string } = {},
): Promise<Research.Page<Research.Lab>> {
  if (!isUuid(dossierId))
    throw new ApiFailure("DOSSIER_NOT_FOUND", 404, "找不到这份案卷。");
  const limit = pageLimit(query.limit, 30, 100);
  return withResearchClient(
    dbOrClient,
    account,
    async (client) => {
      const resolved = await resolveCanonicalCase(client, account, dossierId);
      if (resolved.deletion === "deleted" || resolved.deletion === "stopping")
        throw new ApiFailure("CASE_DELETED", 410, "案卷已删除。");
      const params: unknown[] = [account, resolved.rootDossierId];
      let where = `account_id=$1 and dossier_id=$2`;
      if (query.cursor) {
        const parsed = parseCursor(query.cursor);
        if (
          !Array.isArray(parsed) ||
          parsed.length !== 2 ||
          typeof parsed[0] !== "string" ||
          !Number.isFinite(Date.parse(parsed[0])) ||
          !isUuid(parsed[1])
        )
          throw new ApiFailure("INVALID_INPUT", 400, "游标无效。");
        params.push(parsed[0], parsed[1]);
        where += ` and (created_at, lab_run_id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
      }
      params.push(limit + 1);
      const rows = (
        await client.query(
          `select *, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_ts
             from research_auto_lab_run
            where ${where}
            order by created_at desc, lab_run_id desc
            limit $${params.length}`,
          params,
        )
      ).rows as Array<Record<string, unknown>>;
      const pageRows = rows.slice(0, limit);
      const items = pageRows.map((row) => labRowToDomain(row));
      const next =
        rows.length > limit && pageRows.length
          ? base64UrlCursor([
              String(pageRows[pageRows.length - 1]!.cursor_ts),
              String(pageRows[pageRows.length - 1]!.lab_run_id),
            ])
          : null;
      return { items, next };
    },
    { snapshot: true },
  );
}

export async function getAutoLabRun(
  dbOrClient: DbOrClient,
  account: string,
  dossierId: string,
  labRunId: string,
): Promise<Research.Lab> {
  if (!isUuid(dossierId))
    throw new ApiFailure("DOSSIER_NOT_FOUND", 404, "找不到这份案卷。");
  if (!isUuid(labRunId))
    throw new ApiFailure("RESOURCE_NOT_FOUND", 404, "找不到这次实验。");
  return withResearchClient(
    dbOrClient,
    account,
    async (client) => {
      const resolved = await resolveCanonicalCase(client, account, dossierId);
      if (resolved.deletion === "deleted" || resolved.deletion === "stopping")
        throw new ApiFailure("CASE_DELETED", 410, "案卷已删除。");
      const row = (
        await client.query(
          `select * from research_auto_lab_run
            where account_id=$1 and lab_run_id=$2 and dossier_id=$3`,
          [account, labRunId, resolved.rootDossierId],
        )
      ).rows[0] as Record<string, unknown> | undefined;
      if (!row) throw new ApiFailure("RESOURCE_NOT_FOUND", 404, "找不到这次实验。");
      return labRowToDomain(row);
    },
    { snapshot: true },
  );
}

export async function listAutoLabIterations(
  dbOrClient: DbOrClient,
  account: string,
  dossierId: string,
  labRunId: string,
  afterRaw: unknown = -1,
): Promise<{ items: Research.Iteration[] }> {
  if (!isUuid(dossierId))
    throw new ApiFailure("DOSSIER_NOT_FOUND", 404, "找不到这份案卷。");
  if (!isUuid(labRunId))
    throw new ApiFailure("RESOURCE_NOT_FOUND", 404, "找不到这次实验。");
  const after =
    afterRaw === undefined || afterRaw === null || afterRaw === ""
      ? -1
      : Number(afterRaw);
  if (!Number.isSafeInteger(after) || after < -1)
    throw new ApiFailure("INVALID_INPUT", 400, "after 必须是 >= -1 的整数。");
  return withResearchClient(
    dbOrClient,
    account,
    async (client) => {
      const resolved = await resolveCanonicalCase(client, account, dossierId);
      if (resolved.deletion === "deleted" || resolved.deletion === "stopping")
        throw new ApiFailure("CASE_DELETED", 410, "案卷已删除。");
      const exists = (
        await client.query(
          `select 1 from research_auto_lab_run
            where account_id=$1 and lab_run_id=$2 and dossier_id=$3`,
          [account, labRunId, resolved.rootDossierId],
        )
      ).rowCount;
      if (!exists) throw new ApiFailure("RESOURCE_NOT_FOUND", 404, "找不到这次实验。");
      const rows = (
        await client.query(
          `select * from research_auto_lab_iteration
            where account_id=$1 and lab_run_id=$2 and iteration > $3
            order by iteration asc`,
          [account, labRunId, after],
        )
      ).rows as Array<Record<string, unknown>>;
      return { items: rows.map(iterationRowToDomain) };
    },
    { snapshot: true },
  );
}

export async function cancelAutoLabRun(
  deps: AutoLabDeps,
  account: string,
  dossierId: string,
  labRunId: string,
): Promise<Research.Lab> {
  if (!isUuid(dossierId))
    throw new ApiFailure("DOSSIER_NOT_FOUND", 404, "找不到这份案卷。");
  if (!isUuid(labRunId))
    throw new ApiFailure("RESOURCE_NOT_FOUND", 404, "找不到这次实验。");
  const updated = await withResearchClient(deps.db, account, async (client) => {
    const resolved = await resolveCanonicalCase(client, account, dossierId);
    if (resolved.deletion === "deleted" || resolved.deletion === "stopping")
      throw new ApiFailure("CASE_DELETED", 410, "案卷已删除。");
    const row = (
      await client.query(
        `select * from research_auto_lab_run
          where account_id=$1 and lab_run_id=$2 and dossier_id=$3
          for update`,
        [account, labRunId, resolved.rootDossierId],
      )
    ).rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new ApiFailure("RESOURCE_NOT_FOUND", 404, "找不到这次实验。");
    const state = String(row.state ?? "");
    if (state === "queued") {
      const next = (
        await client.query(
          `update research_auto_lab_run
              set state='cancelled', ended_at=now(), lease_until=null
            where account_id=$1 and lab_run_id=$2
            returning *`,
          [account, labRunId],
        )
      ).rows[0] as Record<string, unknown>;
      return labRowToDomain(next);
    }
    if (state === "running") {
      const next = (
        await client.query(
          `update research_auto_lab_run
              set state='cancelling'
            where account_id=$1 and lab_run_id=$2
            returning *`,
          [account, labRunId],
        )
      ).rows[0] as Record<string, unknown>;
      return labRowToDomain(next);
    }
    return labRowToDomain(row);
  });
  try {
    await deps.wakeAutoLabWorker?.();
  } catch {
    /* ignore */
  }
  return updated;
}

export async function requestLabFuse(
  deps: AutoLabDeps,
  account: string,
  dossierId: string,
  labRunId: string,
): Promise<{ labRunId: string; fuseRequested: true }> {
  if (!isUuid(dossierId))
    throw new ApiFailure("DOSSIER_NOT_FOUND", 404, "找不到这份案卷。");
  if (!isUuid(labRunId))
    throw new ApiFailure("RESOURCE_NOT_FOUND", 404, "找不到这次实验。");
  await withResearchClient(deps.db, account, async (client) => {
    const resolved = await resolveCanonicalCase(client, account, dossierId);
    if (resolved.deletion === "deleted" || resolved.deletion === "stopping")
      throw new ApiFailure("CASE_DELETED", 410, "案卷已删除。");
    const row = (
      await client.query(
        `select state from research_auto_lab_run
          where account_id=$1 and lab_run_id=$2 and dossier_id=$3
          for update`,
        [account, labRunId, resolved.rootDossierId],
      )
    ).rows[0] as { state?: string } | undefined;
    if (!row) throw new ApiFailure("RESOURCE_NOT_FOUND", 404, "找不到这次实验。");
    if (String(row.state) !== "completed")
      throw new ApiFailure("LAB_NOT_COMPLETED", 409, "实验尚未完成，不能融合进定稿。");
    await client.query(
      `update research_auto_lab_run
          set fuse_requested=true, master_notified=false
        where account_id=$1 and lab_run_id=$2`,
      [account, labRunId],
    );
  });
  try {
    await notifySourcePublished(deps.db, account, "lab", labRunId);
  } catch (error) {
    console.error(
      JSON.stringify({
        code: "LAB_FUSE_NOTIFY_FAILED",
        labRunId,
        message: messageOf(error).slice(0, 200),
      }),
    );
  }
  try {
    await deps.wakeMasterWorker?.();
  } catch {
    /* ignore */
  }
  return { labRunId, fuseRequested: true };
}

// ── 结果解析 / diff / 评测 ───────────────────────────────────────

export type MetricParseResult =
  | { ok: true; metric: number }
  | { ok: false; errorCode: string };

export function parseEvalMetric(
  stdout: string,
  metricName: string,
): MetricParseResult {
  const lines = stdout
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  if (!lines.length) return { ok: false, errorCode: "METRIC_MISSING" };
  const last = lines[lines.length - 1]!.trim();
  const candidateIndexes: number[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index]!.trim();
    if (trimmed.startsWith("METRIC=")) {
      candidateIndexes.push(index);
      continue;
    }
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (
          parsed &&
          typeof parsed === "object" &&
          !Array.isArray(parsed) &&
          Object.prototype.hasOwnProperty.call(parsed, metricName)
        ) {
          candidateIndexes.push(index);
        }
      } catch {
        /* 不是 JSON 结果行，当普通日志 */
      }
    }
  }
  if (candidateIndexes.length > 1)
    return { ok: false, errorCode: "MULTIPLE_METRICS" };
  if (candidateIndexes.length === 1 && candidateIndexes[0] !== lines.length - 1)
    return { ok: false, errorCode: "METRIC_NOT_LAST_LINE" };
  const metricMatch = METRIC_RE.exec(last);
  if (metricMatch) {
    const metric = Number(metricMatch[1]);
    if (!Number.isFinite(metric)) return { ok: false, errorCode: "METRIC_NOT_FINITE" };
    return { ok: true, metric };
  }
  if (last.startsWith("{") && last.endsWith("}")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(last);
    } catch {
      return { ok: false, errorCode: "METRIC_INVALID" };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return { ok: false, errorCode: "METRIC_INVALID" };
    const record = parsed as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length !== 1 || keys[0] !== metricName)
      return { ok: false, errorCode: "METRIC_INVALID" };
    const value = record[metricName];
    if (typeof value !== "number" || !Number.isFinite(value))
      return { ok: false, errorCode: "METRIC_NOT_FINITE" };
    return { ok: true, metric: value };
  }
  return { ok: false, errorCode: "METRIC_INVALID" };
}

export function evaluateLabExecResult(
  result: LabExecResult,
  metricName: string,
): MetricParseResult {
  if (result.errorCode === "LAB_CANCELLED")
    return { ok: false, errorCode: "LAB_CANCELLED" };
  if (result.timedOut || result.errorCode === "LAB_TIMEOUT" || result.errorCode === "TIMEOUT")
    return { ok: false, errorCode: "TIMEOUT" };
  if (result.errorCode === "OUTPUT_LIMIT")
    return { ok: false, errorCode: "OUTPUT_LIMIT" };
  if (result.errorCode && result.errorCode !== "LAB_EXEC_FAILED")
    return { ok: false, errorCode: result.errorCode };
  if (result.errorCode === "LAB_EXEC_FAILED")
    return { ok: false, errorCode: "LAB_EXEC_FAILED" };
  if (result.exitCode !== 0)
    return { ok: false, errorCode: "EXIT_NONZERO" };
  return parseEvalMetric(result.stdout ?? "", metricName);
}

type LineDiffOp = { type: "equal" | "delete" | "insert"; line: string };

function diffLines(oldLines: string[], newLines: string[]): {
  ops: LineDiffOp[];
  oldIndexAtOp: number[];
  newIndexAtOp: number[];
} {
  const n = oldLines.length;
  const m = newLines.length;
  if (n * m > 1_000_000) {
    const ops: LineDiffOp[] = [
      ...oldLines.map((line) => ({ type: "delete" as const, line })),
      ...newLines.map((line) => ({ type: "insert" as const, line })),
    ];
    const oldIndexAtOp: number[] = [];
    const newIndexAtOp: number[] = [];
    for (let i = 0; i < n; i += 1) {
      oldIndexAtOp.push(i);
      newIndexAtOp.push(0);
    }
    for (let j = 0; j < m; j += 1) {
      oldIndexAtOp.push(n);
      newIndexAtOp.push(j);
    }
    return { ops, oldIndexAtOp, newIndexAtOp };
  }
  const dp: Uint32Array[] = Array.from(
    { length: n + 1 },
    () => new Uint32Array(m + 1),
  );
  for (let i = n - 1; i >= 0; i -= 1)
    for (let j = m - 1; j >= 0; j -= 1)
      dp[i]![j] =
        oldLines[i] === newLines[j]
          ? dp[i + 1]![j + 1]! + 1
          : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const ops: LineDiffOp[] = [];
  const oldIndexAtOp: number[] = [];
  const newIndexAtOp: number[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ type: "equal", line: oldLines[i]! });
      oldIndexAtOp.push(i);
      newIndexAtOp.push(j);
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      ops.push({ type: "delete", line: oldLines[i]! });
      oldIndexAtOp.push(i);
      newIndexAtOp.push(j);
      i += 1;
    } else {
      ops.push({ type: "insert", line: newLines[j]! });
      oldIndexAtOp.push(i);
      newIndexAtOp.push(j);
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ type: "delete", line: oldLines[i]! });
    oldIndexAtOp.push(i);
    newIndexAtOp.push(j);
    i += 1;
  }
  while (j < m) {
    ops.push({ type: "insert", line: newLines[j]! });
    oldIndexAtOp.push(i);
    newIndexAtOp.push(j);
    j += 1;
  }
  return { ops, oldIndexAtOp, newIndexAtOp };
}

function splitDiffLines(content: string): string[] {
  const normalized = content.replace(/\r\n?/g, "\n");
  if (!normalized) return [];
  const lines = normalized.split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function buildUnifiedDiffForFile(
  filePath: string,
  before: string,
  after: string,
): string {
  if (before === after) return "";
  const oldLines = splitDiffLines(before);
  const newLines = splitDiffLines(after);
  const { ops, oldIndexAtOp, newIndexAtOp } = diffLines(oldLines, newLines);
  const changed: number[] = [];
  for (let index = 0; index < ops.length; index += 1)
    if (ops[index]!.type !== "equal") changed.push(index);
  if (!changed.length) return "";
  const out: string[] = [`--- a/${filePath}`, `+++ b/${filePath}`];
  const context = 3;
  const hunks: Array<{ start: number; end: number }> = [];
  let hStart = Math.max(0, changed[0]! - context);
  let hEnd = Math.min(ops.length - 1, changed[0]! + context);
  for (const idx of changed.slice(1)) {
    if (idx - context <= hEnd + 1) {
      hEnd = Math.min(ops.length - 1, idx + context);
    } else {
      hunks.push({ start: hStart, end: hEnd });
      hStart = Math.max(0, idx - context);
      hEnd = Math.min(ops.length - 1, idx + context);
    }
  }
  hunks.push({ start: hStart, end: hEnd });
  for (const hunk of hunks) {
    const slice = ops.slice(hunk.start, hunk.end + 1);
    const oldStart = oldIndexAtOp[hunk.start] ?? 0;
    const newStart = newIndexAtOp[hunk.start] ?? 0;
    const oldCount = slice.filter((op) => op.type !== "insert").length;
    const newCount = slice.filter((op) => op.type !== "delete").length;
    out.push(
      `@@ -${oldCount === 0 ? oldStart : oldStart + 1},${oldCount} +${
        newCount === 0 ? newStart : newStart + 1
      },${newCount} @@`,
    );
    for (const op of slice)
      out.push(
        `${op.type === "equal" ? " " : op.type === "delete" ? "-" : "+"}${op.line}`,
      );
  }
  return out.join("\n") + "\n";
}

export function buildCandidateUnifiedDiff(
  bestFiles: readonly LabExecFile[],
  nextFiles: readonly LabExecFile[],
): string {
  const before = new Map(bestFiles.map((file) => [file.path, file.content]));
  const after = new Map(nextFiles.map((file) => [file.path, file.content]));
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort();
  const chunks: string[] = [];
  for (const file of paths) {
    const oldText = before.get(file) ?? "";
    const newText = after.get(file) ?? "";
    if (oldText === newText) continue;
    const diff = buildUnifiedDiffForFile(file, oldText, newText);
    if (diff) chunks.push(diff);
  }
  return chunks.join("");
}

type PatchProposal = {
  hypothesis: string;
  files: Array<{ path: string; beforeHash: string; content: string }>;
};

function parsePatchProposal(raw: unknown): PatchProposal {
  let value = raw;
  if (typeof value === "string") value = parseMagpieJsonContent(value);
  const object = parseJsonObject(value);
  if (!object) throw new Error("PATCH_INVALID");
  const hypothesis =
    typeof object.hypothesis === "string" ? object.hypothesis.trim().slice(0, 4000) : "";
  if (typeof object.hypothesis !== "string")
    throw new Error("PATCH_HYPOTHESIS_MISSING");
  const rawFiles = object.files;
  if (!Array.isArray(rawFiles) || rawFiles.length < 1 || rawFiles.length > MAX_PATCH_FILES)
    throw new Error("PATCH_FILES_INVALID");
  const files: PatchProposal["files"] = [];
  const seen = new Set<string>();
  for (const entryRaw of rawFiles) {
    const entry = parseJsonObject(entryRaw);
    if (!entry) throw new Error("PATCH_FILE_INVALID");
    const p = entry.path;
    const beforeHash = entry.beforeHash;
    const content = entry.content;
    if (typeof p !== "string" || typeof beforeHash !== "string" || typeof content !== "string")
      throw new Error("PATCH_FILE_INVALID");
    if (!isSafeLabRelativePath(p)) throw new Error("PATCH_PATH_FORBIDDEN");
    if (!p.startsWith("src/")) throw new Error("PATCH_PATH_FORBIDDEN");
    const ext = path.posix.extname(p).toLowerCase();
    if (![".py", ".js", ".mjs"].includes(ext)) throw new Error("PATCH_PATH_FORBIDDEN");
    if (seen.has(p)) throw new Error("PATCH_DUPLICATE_PATH");
    seen.add(p);
    files.push({ path: p, beforeHash, content });
  }
  return { hypothesis, files };
}

function validateAndApplyProposal(
  proposal: PatchProposal,
  bestFiles: readonly LabExecFile[],
): { nextFiles: LabExecFile[]; diff: string } {
  const byPath = new Map(bestFiles.map((file) => [file.path, file]));
  let totalBytes = 0;
  const replacements = new Map<string, string>();
  for (const change of proposal.files) {
    const current = byPath.get(change.path);
    if (!current) throw new Error("PATCH_FILE_NOT_FOUND");
    if (sha256Hex(current.content) !== change.beforeHash)
      throw new Error("PATCH_BEFORE_HASH_MISMATCH");
    const bytes = Buffer.byteLength(change.content, "utf8");
    totalBytes += bytes;
    if (totalBytes > MAX_PATCH_BYTES) throw new Error("PATCH_TOO_LARGE");
    replacements.set(change.path, change.content);
  }
  const nextFiles = normalizeSnapshotFiles(
    bestFiles.map((file) =>
      replacements.has(file.path)
        ? { path: file.path, content: replacements.get(file.path)! }
        : { path: file.path, content: file.content },
    ),
  );
  for (const locked of nextFiles) {
    if (
      locked.path.startsWith("src/") ||
      locked.path === "eval.py" ||
      locked.path === "eval.mjs" ||
      locked.path === "seed.json" ||
      locked.path.startsWith("data/")
    )
      continue;
    throw new Error("PATCH_PATH_FORBIDDEN");
  }
  const beforeEval = bestFiles.find(
    (file) => file.path === "eval.py" || file.path === "eval.mjs",
  );
  const afterEval = nextFiles.find(
    (file) => file.path === beforeEval?.path,
  );
  if (!beforeEval || !afterEval || beforeEval.content !== afterEval.content)
    throw new Error("PATCH_LOCKED_FILE");
  const beforeSeed = bestFiles.find((file) => file.path === "seed.json");
  const afterSeed = nextFiles.find((file) => file.path === "seed.json");
  if (beforeSeed?.content !== afterSeed?.content) throw new Error("PATCH_LOCKED_FILE");
  const diff = buildCandidateUnifiedDiff(bestFiles, nextFiles);
  return { nextFiles, diff: diff.slice(0, 200_000) };
}

// ── Worker 实现 ──────────────────────────────────────────────────

type ClaimedLabRow = Record<string, unknown>;

function labContainerPrefix(labRunId: string): string {
  return `reinlab-lab-${labRunId.replace(/-/g, "").slice(0, 16)}`;
}

function asFiniteNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function clampDuration(ms: number): number {
  if (!Number.isFinite(ms) || ms < 0) return 0;
  return Math.min(2_147_483_647, Math.round(ms));
}

type WorkerContext = {
  deps: AutoLabWorkerOptions;
  db: Database;
  kernelHome: string;
  chatJson: typeof magpieChatJson;
  log: (entry: Record<string, unknown>) => void;
};

async function loadRunFresh(
  db: Database,
  account: string,
  labRunId: string,
): Promise<Record<string, unknown> | null> {
  return db.withAccountSnapshot(account, async (client) => {
    const row = (
      await client.query(
        `select * from research_auto_lab_run where account_id=$1 and lab_run_id=$2`,
        [account, labRunId],
      )
    ).rows[0] as Record<string, unknown> | undefined;
    return row ?? null;
  });
}

async function listIterationsForRun(
  db: Database,
  account: string,
  labRunId: string,
): Promise<Research.Iteration[]> {
  return db.withAccountSnapshot(account, async (client) => {
    const rows = (
      await client.query(
        `select * from research_auto_lab_iteration
          where account_id=$1 and lab_run_id=$2
          order by iteration asc`,
        [account, labRunId],
      )
    ).rows as Array<Record<string, unknown>>;
    return rows.map(iterationRowToDomain);
  });
}

async function updateTerminal(
  db: Database,
  account: string,
  labRunId: string,
  generation: string,
  values: {
    state: "completed" | "failed" | "cancelled";
    conclusion?: string | null;
    errorCode?: string | null;
  },
): Promise<Record<string, unknown> | null> {
  return db.withAccount(account, async (client) => {
    const row = (
      await client.query(
        `update research_auto_lab_run
            set state=$4, conclusion=$5, error_code=$6,
                ended_at=now(), lease_until=null
          where account_id=$1 and lab_run_id=$2 and generation=$3
            and state='running' and ended_at is null
          returning *`,
        [
          account,
          labRunId,
          generation,
          values.state,
          values.conclusion ?? null,
          values.errorCode ?? null,
        ],
      )
    ).rows[0] as Record<string, unknown> | undefined;
    return row ?? null;
  });
}

async function transitionCancelledIfNeeded(
  db: Database,
  account: string,
  labRunId: string,
  generation: string,
): Promise<void> {
  await db.withAccount(account, async (client) => {
    const current = (
      await client.query(
        `select state, generation from research_auto_lab_run
          where account_id=$1 and lab_run_id=$2`,
        [account, labRunId],
      )
    ).rows[0] as { state?: string; generation?: unknown } | undefined;
    if (!current) return;
    if (String(current.generation) !== String(generation)) return;
    if (current.state === "cancelling" || current.state === "running") {
      if (current.state === "cancelling")
        await client.query(
          `update research_auto_lab_run
              set state='cancelled', ended_at=now(), lease_until=null
            where account_id=$1 and lab_run_id=$2 and generation=$3
              and state='cancelling'`,
          [account, labRunId, generation],
        );
    }
  });
}

function remainingMs(deadlineMs: number): number {
  return deadlineMs - Date.now();
}

function stepTimeoutSeconds(configured: number, deadlineMs: number): number | null {
  const leftMs = remainingMs(deadlineMs);
  if (leftMs <= 0) return null;
  const leftSeconds = Math.max(1, Math.floor(leftMs / 1000));
  return Math.max(1, Math.min(configured, leftSeconds));
}

function cleanOutputText(value: string, max = 64 * 1024): string {
  if (typeof value !== "string") return "";
  return value.length > max ? value.slice(0, max) : value;
}

/**
 * 运行一个已领取的实验直到终态。每步检查 generation/state；取消时通过 AbortSignal
 * 中止评测并 rm -f 临时容器，随后写 cancelled。
 */
async function runClaimedLab(
  ctx: WorkerContext,
  account: string,
  claimed: ClaimedLabRow,
  wasStale: boolean,
): Promise<void> {
  const { db } = ctx;
  const deps = ctx.deps;
  const labRunId = String(claimed.lab_run_id);
  const generation = String(claimed.generation);
  const controller = new AbortController();
  let stopReason: "cancelled" | "lost" | "deadline" | null = null;
  let renewTimer: ReturnType<typeof setInterval> | null = null;
  let watchTimer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;

  const stopTimers = () => {
    if (renewTimer) {
      clearInterval(renewTimer);
      renewTimer = null;
    }
    if (watchTimer) {
      clearInterval(watchTimer);
      watchTimer = null;
    }
  };
  const abortWith = (reason: "cancelled" | "lost") => {
    if (controller.signal.aborted) return;
    stopReason = stopReason ?? reason;
    controller.abort(reason);
  };
  const onCancelState = async () => {
    if (stopped) return;
    try {
      const row = await db.withAccountSnapshot(account, async (client) => {
        const found = (
          await client.query(
            `select state, generation from research_auto_lab_run
              where account_id=$1 and lab_run_id=$2`,
            [account, labRunId],
          )
        ).rows[0] as { state?: string; generation?: unknown } | undefined;
        return found ?? null;
      });
      if (!row || String(row.generation) !== generation) {
        abortWith("lost");
        return;
      }
      if (row.state === "cancelling") abortWith("cancelled");
      else if (row.state !== "running" && row.state !== "queued") abortWith("lost");
    } catch {
      /* 临时 DB 抖动不误杀，下轮再看 */
    }
  };
  const renewLease = async () => {
    if (stopped) return;
    try {
      const row = await db.withAccount(account, async (client) => {
        const updated = (
          await client.query(
            `update research_auto_lab_run
                set lease_until=now() + interval '30 seconds'
              where account_id=$1 and lab_run_id=$2 and generation=$3
                and state in ('running','cancelling') and ended_at is null
              returning state`,
            [account, labRunId, generation],
          )
        ).rows[0] as { state?: string } | undefined;
        return updated ?? null;
      });
      if (!row) abortWith("lost");
      else if (row.state === "cancelling") abortWith("cancelled");
    } catch {
      /* ignore */
    }
  };

  const finishCancelled = async () => {
    stopTimers();
    if (!(deps.execRunner ?? deps.labExecRunner))
      await cleanupLabContainers(labContainerPrefix(labRunId), {
        ...(deps.dockerHost ? { dockerHost: deps.dockerHost } : {}),
      }).catch(() => undefined);
    await transitionCancelledIfNeeded(db, account, labRunId, generation).catch(
      () => undefined,
    );
  };
  const finishFailed = async (errorCode: string) => {
    stopTimers();
    if (!(deps.execRunner ?? deps.labExecRunner))
      await cleanupLabContainers(labContainerPrefix(labRunId), {
        ...(deps.dockerHost ? { dockerHost: deps.dockerHost } : {}),
      }).catch(() => undefined);
    const failed = await updateTerminal(db, account, labRunId, generation, {
      state: "failed",
      errorCode,
      conclusion: null,
    }).catch(() => null);
    if (!failed) await transitionCancelledIfNeeded(db, account, labRunId, generation).catch(() => undefined);
  };

  try {
    if (wasStale && !(deps.execRunner ?? deps.labExecRunner)) {
      await cleanupLabContainers(labContainerPrefix(labRunId), {
        ...(deps.dockerHost ? { dockerHost: deps.dockerHost } : {}),
      }).catch(() => undefined);
    }
    const initialRow = (await loadRunFresh(db, account, labRunId)) ?? claimed;
    const stateNow = String(initialRow.state ?? "running");
    if (stateNow === "cancelling") {
      await finishCancelled();
      return;
    }
    if (stateNow !== "running") return;
    const controllerRef = controller;
    renewTimer = setInterval(() => void renewLease(), deps.renewMs ?? 10_000);
    renewTimer.unref?.();
    watchTimer = setInterval(() => void onCancelState(), 500);
    watchTimer.unref?.();

    const run = initialRow;
    const goal = String(run.goal ?? "");
    const metricName = String(run.metric_name ?? "");
    const direction = run.direction === "min" ? "min" : "max";
    const evalCommandRaw = parseJsonArray(run.eval_command);
    const evalCommand = normalizeLabEvalCommand(evalCommandRaw);
    if (!evalCommand) {
      await finishFailed("LAB_INVALID_CONFIG");
      return;
    }
    const maxIterations = Number(run.max_iterations ?? 1);
    const maxSeconds = Number(run.max_seconds ?? 10);
    const timeoutSeconds = Number(run.timeout_seconds ?? 1);
    const autoFuseMaster = Boolean(run.auto_fuse_master);
    const fuseRequested = Boolean(run.fuse_requested);
    const startedAtRaw = run.started_at;
    const startedMs =
      startedAtRaw instanceof Date
        ? startedAtRaw.getTime()
        : Date.parse(String(startedAtRaw ?? "")) || Date.now();
    const deadlineMs = startedMs + maxSeconds * 1000;
    if (remainingMs(deadlineMs) <= 0) {
      await finishFailed("LAB_TIMEOUT");
      return;
    }
    const seedHash = String(run.seed_hash ?? "");
    if (!/^[0-9a-f]{64}$/.test(seedHash)) {
      await finishFailed("LAB_SNAPSHOT_MISSING");
      return;
    }

    let iterations = await listIterationsForRun(db, account, labRunId);
    let bestIteration =
      run.best_iteration === null || run.best_iteration === undefined
        ? iterations[0]?.decision === "baseline"
          ? 0
          : null
        : Number(run.best_iteration);
    let bestMetric =
      asFiniteNumberOrNull(run.best_metric) ??
      (bestIteration !== null
        ? (iterations.find((entry) => entry.iteration === bestIteration)?.metric ?? null)
        : null);

    const buildFeedback = (): Record<string, unknown> | null => {
      const last = iterations[iterations.length - 1];
      if (!last) return null;
      return {
        iteration: last.iteration,
        decision: last.decision,
        metric: last.metric,
        errorCode: last.errorCode,
        hypothesis: last.hypothesis.slice(0, 600),
        stdout: last.stdout.slice(-1200),
        stderr: last.stderr.slice(-1200),
      };
    };

    const runEval = async (
      files: LabExecFile[],
      iteration: number,
    ): Promise<{ result: LabExecResult; elapsedMs: number; timeoutSec: number } | "cancelled" | "deadline"> => {
      const timeoutSec = stepTimeoutSeconds(timeoutSeconds, deadlineMs);
      if (timeoutSec === null) return "deadline";
      const started = Date.now();
      try {
        const result = await runLabExec(
          {
            files,
            evalCommand,
            timeoutSeconds: timeoutSec,
            signal: controllerRef.signal,
            containerName: `${labContainerPrefix(labRunId)}-g${generation}-i${iteration}`,
          },
          {
            ...((deps.execRunner ?? deps.labExecRunner)
              ? { execRunner: deps.execRunner ?? deps.labExecRunner }
              : {}),
            ...(deps.dockerHost ? { dockerHost: deps.dockerHost } : {}),
          },
        );
        if (result.errorCode === "LAB_CANCELLED" || controllerRef.signal.aborted) {
          return "cancelled";
        }
        const elapsedMs = Date.now() - started;
        return {
          result,
          elapsedMs,
          timeoutSec: timeoutSec * 1000 + elapsedMs,
        };
      } catch (error) {
        if (error instanceof LabSandboxUnavailableError) throw error;
        if (controllerRef.signal.aborted) return "cancelled";
        const elapsedMs = Date.now() - started;
        return {
          result: {
            exitCode: null,
            stdout: "",
            stderr: messageOf(error).slice(0, 4096),
            timedOut: false,
            durationMs: elapsedMs,
            errorCode:
              messageOf(error).startsWith("LAB_")
                ? messageOf(error)
                : "LAB_EXEC_FAILED",
          },
          elapsedMs,
          timeoutSec,
        };
      }
    };

    const writeIterationTx = async (input: {
      iteration: number;
      parentIteration: number | null;
      hypothesis: string;
      codeDiff: string;
      stdout: string;
      stderr: string;
      metric: number | null;
      decision: "baseline" | "kept" | "reverted" | "error";
      snapshotHash: string | null;
      durationMs: number;
      errorCode: string | null;
      updateBest: boolean;
    }): Promise<"ok" | "cancelled" | "lost"> => {
      const outcome = await db.withAccount(account, async (client) => {
        const current = (
          await client.query(
            `select state, generation from research_auto_lab_run
              where account_id=$1 and lab_run_id=$2
              for update`,
            [account, labRunId],
          )
        ).rows[0] as { state?: string; generation?: unknown } | undefined;
        if (!current || String(current.generation) !== generation)
          return "lost" as const;
        if (current.state === "cancelling" || current.state === "cancelled")
          return "cancelled" as const;
        if (current.state !== "running") return "lost" as const;
        await client.query(
          `insert into research_auto_lab_iteration(
             account_id, lab_run_id, iteration, parent_iteration, hypothesis,
             code_diff, stdout, stderr, metric, decision, snapshot_hash,
             duration_ms, error_code
           ) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [
            account,
            labRunId,
            input.iteration,
            input.parentIteration,
            input.hypothesis.slice(0, 4000),
            input.codeDiff,
            cleanOutputText(input.stdout),
            cleanOutputText(input.stderr),
            input.metric,
            input.decision,
            input.snapshotHash,
            clampDuration(input.durationMs),
            input.errorCode,
          ],
        );
        if (input.updateBest) {
          await client.query(
            `update research_auto_lab_run
                set best_iteration=$3, best_metric=$4
              where account_id=$1 and lab_run_id=$2
                and generation=$5 and state='running'`,
            [
              account,
              labRunId,
              input.iteration,
              input.metric,
              generation,
            ],
          );
        }
        return "ok" as const;
      });
      return outcome;
    };

    // 1) 第 0 轮：原始基线
    if (!iterations.some((entry) => entry.iteration === 0)) {
      let baselineFiles: LabExecFile[];
      try {
        baselineFiles = await readLabSnapshot(ctx.kernelHome, account, seedHash);
      } catch (error) {
        await finishFailed(
          messageOf(error).startsWith("LAB_") ? messageOf(error) : "LAB_SNAPSHOT_MISSING",
        );
        return;
      }
      if (controller.signal.aborted) {
        if (stopReason === "cancelled") await finishCancelled();
        return;
      }
      let evalOutcome: Awaited<ReturnType<typeof runEval>>;
      try {
        evalOutcome = await runEval(baselineFiles, 0);
      } catch (error) {
        if (error instanceof LabSandboxUnavailableError) {
          const durationMs = Math.max(0, Date.now() - startedMs);
          await writeIterationTx({
            iteration: 0,
            parentIteration: null,
            hypothesis: "基线评估",
            codeDiff: "",
            stdout: "",
            stderr: error.message.slice(0, 4000),
            metric: null,
            decision: "error",
            snapshotHash: null,
            durationMs: Math.min(durationMs, 2_147_483_647),
            errorCode: "LAB_SANDBOX_UNAVAILABLE",
            updateBest: false,
          }).catch(() => undefined);
          await finishFailed("LAB_SANDBOX_UNAVAILABLE");
          return;
        }
        await finishFailed("LAB_EXEC_FAILED");
        return;
      }
      if (evalOutcome === "cancelled") {
        if (stopReason === "cancelled") await finishCancelled();
        return;
      }
      const baselineResult =
        evalOutcome === "deadline"
          ? {
              result: {
                exitCode: null,
                stdout: "",
                stderr: "",
                timedOut: true,
                durationMs: 0,
                errorCode: "LAB_TIMEOUT",
              },
              elapsedMs: Math.max(0, Date.now() - startedMs),
            }
          : evalOutcome;
      const parsed = evaluateLabExecResult(baselineResult.result, metricName);
      const decision = parsed.ok ? "baseline" : "error";
      let wrote: "ok" | "cancelled" | "lost";
      try {
        wrote = await writeIterationTx({
          iteration: 0,
          parentIteration: null,
          hypothesis: "基线评估",
          codeDiff: "",
          stdout: baselineResult.result.stdout,
          stderr: baselineResult.result.stderr,
          metric: parsed.ok ? parsed.metric : null,
          decision,
          snapshotHash: parsed.ok ? seedHash : null,
          durationMs: baselineResult.elapsedMs,
          errorCode: parsed.ok ? null : parsed.errorCode,
          updateBest: parsed.ok,
        });
      } catch {
        await finishFailed("LAB_BASELINE_WRITE_FAILED");
        return;
      }
      if (wrote === "cancelled") {
        await finishCancelled();
        return;
      }
      if (wrote === "lost") return;
      if (!parsed.ok) {
        await finishFailed(parsed.errorCode);
        return;
      }
      bestIteration = 0;
      bestMetric = parsed.metric;
      iterations = await listIterationsForRun(db, account, labRunId);
    } else if (!iterations.some((entry) => entry.decision === "baseline")) {
      await finishFailed(
        iterations.find((entry) => entry.iteration === 0)?.errorCode ?? "BASELINE_FAILED",
      );
      return;
    }

    // 2) 迭代 1..maxIterations
    let nextIteration =
      (iterations.length ? Math.max(...iterations.map((entry) => entry.iteration)) : 0) + 1;
    while (nextIteration <= maxIterations) {
      if (controller.signal.aborted) {
        if (stopReason === "cancelled") await finishCancelled();
        return;
      }
      if (remainingMs(deadlineMs) <= 0) break;
      if (bestIteration === null || bestMetric === null) {
        await finishFailed("BASELINE_MISSING");
        return;
      }
      const bestRow = iterations.find((entry) => entry.iteration === bestIteration);
      const bestHash =
        bestRow?.snapshotHash ??
        (bestIteration === 0 ? seedHash : null);
      if (!bestHash) {
        await finishFailed("LAB_SNAPSHOT_MISSING");
        return;
      }
      let bestFiles: LabExecFile[];
      try {
        bestFiles = await readLabSnapshot(ctx.kernelHome, account, bestHash);
      } catch (error) {
        await finishFailed(
          messageOf(error).startsWith("LAB_") ? messageOf(error) : "LAB_SNAPSHOT_MISSING",
        );
        return;
      }
      const modelStarted = Date.now();
      const leftMs = remainingMs(deadlineMs);
      if (leftMs <= 0) break;
      const srcFiles = bestFiles.filter((file) => file.path.startsWith("src/"));
      const evalFile = bestFiles.find((file) => file.path === "eval.py" || file.path === "eval.mjs");
      const seedFile = bestFiles.find((file) => file.path === "seed.json");
      const modelPrompt = {
        goal,
        metricName,
        direction,
        baselineMetric: iterations.find((entry) => entry.iteration === 0)?.metric ?? null,
        bestIteration,
        bestMetric,
        nextIteration,
        maxIterations,
        ...(evalFile
          ? {
              evalScriptReadOnly: {
                path: evalFile.path,
                content: evalFile.content.slice(0, 4000),
              },
            }
          : {}),
        ...(seedFile
          ? {
              seedReadOnly: seedFile.content.slice(0, 2000),
            }
          : {}),
        files: srcFiles.map((file) => ({
          path: file.path,
          beforeHash: sha256Hex(file.content),
          content:
            file.content.length > 8000
              ? file.content.slice(0, 8000)
              : file.content,
        })),
        lastFeedback: buildFeedback(),
      };
      let proposalRaw: unknown = null;
      let modelErrorCode: string | null = null;
      try {
        const response = await ctx.chatJson(
          {
            system:
              "你是自研实验的代码优化助手。根据目标、指标方向、基线/最佳指标与当前 src/ 源码，提出一轮可验证的代码修改。只输出严格 JSON 对象：{\"hypothesis\":string,\"files\":[{\"path\":string,\"beforeHash\":string,\"content\":string}]}。限制：只允许修改 src/ 下已存在的 .py/.js/.mjs 文件；最多 8 个文件且总内容不超过 128 KiB；beforeHash 必须是当前文件内容的 SHA-256；禁止修改或新增 eval.py/eval.mjs、seed.json、data/ files；禁止安装依赖、改变评测命令或输出格式；hypothesis 用一两句话说明假设。",
            user: JSON.stringify(modelPrompt),
            maxTokens: 4096,
            temperature: 0,
            timeoutMs: Math.max(1000, Math.min(30_000, leftMs)),
            ...(controller.signal ? { signal: controller.signal } : {}),
          },
          {
            account,
            dossier: typeof claimed.dossier_id === "string" ? claimed.dossier_id : null,
            bench: "research",
            role: "assist",
            purpose: "research_json",
          },
        );
        proposalRaw =
          response && typeof response === "object" && "json" in response
            ? (response as { json?: unknown }).json
            : response;
      } catch (error) {
        if (controller.signal.aborted) {
          if (stopReason === "cancelled") await finishCancelled();
          return;
        }
        const name = (error as { name?: string })?.name ?? "";
        modelErrorCode =
          name === "TimeoutError" || name === "AbortError"
            ? "MODEL_TIMEOUT"
            : "MODEL_FAILED";
      }
      const modelDuration = Math.max(0, Date.now() - modelStarted);
      if (controller.signal.aborted) {
        if (stopReason === "cancelled") await finishCancelled();
        return;
      }
      if (modelErrorCode) {
        let wrote: "ok" | "cancelled" | "lost";
        try {
          wrote = await writeIterationTx({
            iteration: nextIteration,
            parentIteration: bestIteration,
            hypothesis: "模型未返回有效修改",
            codeDiff: "",
            stdout: "",
            stderr: modelErrorCode,
            metric: null,
            decision: "error",
            snapshotHash: null,
            durationMs: modelDuration,
            errorCode: modelErrorCode,
            updateBest: false,
          });
        } catch {
          await finishFailed("ITERATION_WRITE_FAILED");
          return;
        }
        if (wrote === "cancelled") {
          await finishCancelled();
          return;
        }
        if (wrote === "lost") return;
        iterations = await listIterationsForRun(db, account, labRunId);
        nextIteration += 1;
        continue;
      }
      let proposal: PatchProposal;
      let candidateFiles: LabExecFile[] = [];
      let codeDiff = "";
      try {
        proposal = parsePatchProposal(proposalRaw);
        const applied = validateAndApplyProposal(proposal, bestFiles);
        candidateFiles = applied.nextFiles;
        codeDiff = applied.diff;
      } catch (error) {
        const code =
          messageOf(error).startsWith("PATCH_") ? messageOf(error) : "PATCH_INVALID";
        const hypothesis =
          proposalRaw &&
          typeof proposalRaw === "object" &&
          !Array.isArray(proposalRaw) &&
          typeof (proposalRaw as { hypothesis?: unknown }).hypothesis === "string"
            ? String((proposalRaw as { hypothesis?: unknown }).hypothesis).slice(0, 1000)
            : "";
        let wrote: "ok" | "cancelled" | "lost";
        try {
          wrote = await writeIterationTx({
            iteration: nextIteration,
            parentIteration: bestIteration,
            hypothesis: hypothesis || "补丁无效",
            codeDiff: "",
            stdout: "",
            stderr: code,
            metric: null,
            decision: "error",
            snapshotHash: null,
            durationMs: modelDuration,
            errorCode: code,
            updateBest: false,
          });
        } catch {
          await finishFailed("ITERATION_WRITE_FAILED");
          return;
        }
        if (wrote === "cancelled") {
          await finishCancelled();
          return;
        }
        if (wrote === "lost") return;
        iterations = await listIterationsForRun(db, account, labRunId);
        nextIteration += 1;
        continue;
      }

      if (controller.signal.aborted) {
        if (stopReason === "cancelled") await finishCancelled();
        return;
      }
      let evalOutcome: Awaited<ReturnType<typeof runEval>>;
      try {
        evalOutcome = await runEval(candidateFiles, nextIteration);
      } catch (error) {
        if (error instanceof LabSandboxUnavailableError) {
          let wrote: "ok" | "cancelled" | "lost";
          try {
            wrote = await writeIterationTx({
              iteration: nextIteration,
              parentIteration: bestIteration,
              hypothesis: proposal.hypothesis,
              codeDiff,
              stdout: "",
              stderr: error.message.slice(0, 4000),
              metric: null,
              decision: "error",
              snapshotHash: null,
              durationMs: modelDuration,
              errorCode: "LAB_SANDBOX_UNAVAILABLE",
              updateBest: false,
            });
          } catch {
            wrote = "lost";
          }
          if (wrote === "cancelled") await finishCancelled();
          else await finishFailed("LAB_SANDBOX_UNAVAILABLE");
          return;
        }
        await finishFailed("LAB_EXEC_FAILED");
        return;
      }
      if (evalOutcome === "cancelled") {
        if (stopReason === "cancelled") await finishCancelled();
        return;
      }
      const evaluated =
        evalOutcome === "deadline"
          ? {
              result: {
                exitCode: null,
                stdout: "",
                stderr: "",
                timedOut: true,
                durationMs: 0,
                errorCode: "LAB_TIMEOUT",
              },
              elapsedMs: Math.max(0, Date.now() - startedMs),
            }
          : evalOutcome;
      if (controller.signal.aborted) {
        if (stopReason === "cancelled") await finishCancelled();
        return;
      }
      const parsed = evaluateLabExecResult(evaluated.result, metricName);
      const durationTotal = modelDuration + evaluated.elapsedMs;
      if (!parsed.ok) {
        let wrote: "ok" | "cancelled" | "lost";
        try {
          wrote = await writeIterationTx({
            iteration: nextIteration,
            parentIteration: bestIteration,
            hypothesis: proposal.hypothesis,
            codeDiff,
            stdout: evaluated.result.stdout,
            stderr: evaluated.result.stderr,
            metric: null,
            decision: "error",
            snapshotHash: null,
            durationMs: durationTotal,
            errorCode: parsed.errorCode,
            updateBest: false,
          });
        } catch {
          await finishFailed("ITERATION_WRITE_FAILED");
          return;
        }
        if (wrote === "cancelled") {
          await finishCancelled();
          return;
        }
        if (wrote === "lost") return;
        iterations = await listIterationsForRun(db, account, labRunId);
        nextIteration += 1;
        continue;
      }
      const improved =
        direction === "max"
          ? parsed.metric > bestMetric
          : parsed.metric < bestMetric;
      if (improved) {
        let candidateSnapshotHash: string;
        try {
          const stored = await storeLabSnapshot(
            ctx.kernelHome,
            account,
            candidateFiles,
          );
          candidateSnapshotHash = stored.hash;
        } catch {
          let wrote: "ok" | "cancelled" | "lost";
          try {
            wrote = await writeIterationTx({
              iteration: nextIteration,
              parentIteration: bestIteration,
              hypothesis: proposal.hypothesis,
              codeDiff,
              stdout: evaluated.result.stdout,
              stderr: evaluated.result.stderr,
              metric: null,
              decision: "error",
              snapshotHash: null,
              durationMs: durationTotal,
              errorCode: "LAB_SNAPSHOT_STORE_FAILED",
              updateBest: false,
            });
          } catch {
            wrote = "lost";
          }
          if (wrote === "cancelled") {
            await finishCancelled();
            return;
          }
          if (wrote === "lost") return;
          iterations = await listIterationsForRun(db, account, labRunId);
          nextIteration += 1;
          continue;
        }
        let wrote: "ok" | "cancelled" | "lost";
        try {
          wrote = await writeIterationTx({
            iteration: nextIteration,
            parentIteration: bestIteration,
            hypothesis: proposal.hypothesis,
            codeDiff,
            stdout: evaluated.result.stdout,
            stderr: evaluated.result.stderr,
            metric: parsed.metric,
            decision: "kept",
            snapshotHash: candidateSnapshotHash,
            durationMs: durationTotal,
            errorCode: null,
            updateBest: true,
          });
        } catch {
          await finishFailed("ITERATION_WRITE_FAILED");
          return;
        }
        if (wrote === "cancelled") {
          await finishCancelled();
          return;
        }
        if (wrote === "lost") return;
        bestIteration = nextIteration;
        bestMetric = parsed.metric;
      } else {
        let wrote: "ok" | "cancelled" | "lost";
        try {
          wrote = await writeIterationTx({
            iteration: nextIteration,
            parentIteration: bestIteration,
            hypothesis: proposal.hypothesis,
            codeDiff,
            stdout: evaluated.result.stdout,
            stderr: evaluated.result.stderr,
            metric: parsed.metric,
            decision: "reverted",
            snapshotHash: null,
            durationMs: durationTotal,
            errorCode: null,
            updateBest: false,
          });
        } catch {
          await finishFailed("ITERATION_WRITE_FAILED");
          return;
        }
        if (wrote === "cancelled") {
          await finishCancelled();
          return;
        }
        if (wrote === "lost") return;
      }
      iterations = await listIterationsForRun(db, account, labRunId);
      nextIteration += 1;
    }

    // 3) 终态
    if (controller.signal.aborted) {
      if (stopReason === "cancelled") await finishCancelled();
      return;
    }
    const fresh = await loadRunFresh(db, account, labRunId);
    if (!fresh || String(fresh.generation) !== generation) return;
    if (fresh.state === "cancelling") {
      await finishCancelled();
      return;
    }
    if (fresh.state !== "running") return;
    const finalIterations = await listIterationsForRun(db, account, labRunId);
    const baseline = finalIterations.find((entry) => entry.iteration === 0);
    if (!baseline || baseline.decision !== "baseline" || baseline.metric === null) {
      await finishFailed(baseline?.errorCode ?? "BASELINE_FAILED");
      return;
    }
    const finalBestIteration =
      fresh.best_iteration === null || fresh.best_iteration === undefined
        ? bestIteration
        : Number(fresh.best_iteration);
    const finalBestMetric =
      asFiniteNumberOrNull(fresh.best_metric) ?? bestMetric;
    if (finalBestIteration === null || finalBestMetric === null) {
      await finishFailed("BASELINE_MISSING");
      return;
    }
    const keptCount = finalIterations.filter((entry) => entry.decision === "kept").length;
    const errorCount = finalIterations.filter((entry) => entry.decision === "error").length;
    const attempted = Math.max(0, finalIterations.length - 1);
    const directionLabel = direction === "max" ? "越大越好" : "越小越好";
    const changeValue = Number((finalBestMetric - baseline.metric).toFixed(6));
    const changeText =
      changeValue > 0 ? `+${changeValue}` : String(changeValue);
    const conclusion =
      finalBestIteration === 0
        ? `未验证改进：目标「${goal.slice(0, 120)}」，指标 ${metricName}（${directionLabel}）基线 ${baseline.metric}；在 ${maxIterations} 轮预算内尝试 ${attempted} 轮，有效改进 0 轮、失败 ${errorCount} 轮，最佳仍为第 0 轮基线 ${finalBestMetric}；结论仅代表该基准，不宣称泛化。`
        : `目标「${goal.slice(0, 120)}」在 ${maxIterations} 轮预算内尝试 ${attempted} 轮：指标 ${metricName}（${directionLabel}）从基线 ${baseline.metric} 改进至最佳 ${finalBestMetric}（第 ${finalBestIteration} 轮，改变量 ${changeText}），有效改进 ${keptCount} 轮、失败 ${errorCount} 轮；结论仅代表该基准，不宣称泛化。`;
    const completed = await updateTerminal(db, account, labRunId, generation, {
      state: "completed",
      conclusion,
      errorCode: null,
    });
    if (!completed) {
      const latest = await loadRunFresh(db, account, labRunId);
      if (latest && String(latest.generation) === generation && latest.state === "cancelling")
        await finishCancelled();
      return;
    }
    stopTimers();
    if (autoFuseMaster || fuseRequested) {
      try {
        await notifySourcePublished(db, account, "lab", labRunId);
      } catch (error) {
        ctx.log({
          code: "AUTO_LAB_NOTIFY_FAILED",
          account,
          labRunId,
          message: messageOf(error).slice(0, 200),
        });
      }
      try {
        await deps.wakeMasterWorker?.();
      } catch {
        /* ignore */
      }
    }
  } catch (error) {
    if (error instanceof LabSandboxUnavailableError) {
      await finishFailed("LAB_SANDBOX_UNAVAILABLE");
      return;
    }
    ctx.log({
      code: "AUTO_LAB_RUN_FAILED",
      account,
      labRunId,
      message: messageOf(error).slice(0, 300),
    });
    if (!controller.signal.aborted) await finishFailed("LAB_INTERNAL_ERROR");
  } finally {
    stopped = true;
    stopTimers();
  }
}

export type AutoLabWorker = {
  start(): Promise<void>;
  stop(): void;
  tick(): Promise<void>;
  runOnce(): Promise<void>;
};

/** 30s 租约每 10s 续租；独立 3s 轮询 due accounts。 */
export function createAutoLabWorker(
  options: AutoLabWorkerOptions,
): AutoLabWorker {
  const db = options.db;
  const kernelHome = labKernelHome(options);
  const chatJson = options.magpieChatJson ?? options.chatJson ?? magpieChatJson;
  const pollMs = options.pollMs ?? 3_000;
  const log =
    options.logger ??
    ((entry: Record<string, unknown>) => console.error(JSON.stringify(entry)));
  const ctx: WorkerContext = { deps: options, db, kernelHome, chatJson, log };
  let timer: ReturnType<typeof setInterval> | null = null;
  let active = true;
  let scanning = false;

  const claimNext = async (
    account: string,
  ): Promise<{ row: ClaimedLabRow; wasStale: boolean } | null> => {
    return db.withAccount(account, async (client) => {
      const row = (
        await client.query(
          `select * from research_auto_lab_run
            where account_id=$1 and ended_at is null
              and (
                state='queued'
                or (state in ('running','cancelling')
                    and (lease_until is null or lease_until <= now()))
              )
            order by created_at asc, lab_run_id asc
            limit 1
            for update skip locked`,
          [account],
        )
      ).rows[0] as Record<string, unknown> | undefined;
      if (!row) return null;
      const wasStale = String(row.state) !== "queued";
      const nextGeneration = BigInt(String(row.generation ?? 0)) + 1n;
      const nextState = String(row.state) === "cancelling" ? "cancelling" : "running";
      const updated = (
        await client.query(
          `update research_auto_lab_run
              set state=$3,
                  generation=$4::bigint,
                  lease_until=now() + interval '30 seconds',
                  started_at=coalesce(started_at, now())
            where account_id=$1 and lab_run_id=$2
            returning *`,
          [account, row.lab_run_id, nextState, nextGeneration.toString()],
        )
      ).rows[0] as Record<string, unknown>;
      return { row: updated, wasStale };
    });
  };

  const processAccount = async (account: string): Promise<void> => {
    for (let step = 0; step < 4; step += 1) {
      if (!active) break;
      let claimed: { row: ClaimedLabRow; wasStale: boolean } | null;
      try {
        claimed = await claimNext(account);
      } catch (error) {
        log({
          code: "AUTO_LAB_CLAIM_FAILED",
          account,
          message: messageOf(error).slice(0, 200),
        });
        return;
      }
      if (!claimed) return;
      await runClaimedLab(ctx, account, claimed.row, claimed.wasStale);
    }
  };

  const scan = async (): Promise<void> => {
    if (scanning) return;
    scanning = true;
    try {
      const accounts = (
        await db.withSystem(async (client) =>
          (
            await client.query(
              "select account_id from reinlab_research_due_accounts()",
            )
          ).rows.map((row) => String(row.account_id)),
        )
      ).filter((account) => Boolean(account));
      for (const account of accounts) {
        if (!active) break;
        await processAccount(account);
      }
    } catch (error) {
      log({
        code: "AUTO_LAB_TICK_FAILED",
        message: messageOf(error).slice(0, 200),
      });
    } finally {
      scanning = false;
    }
  };

  return {
    async start() {
      if (timer) return;
      active = true;
      await scan();
      if (!active || timer) return;
      timer = setInterval(() => {
        if (!active) return;
        void scan();
      }, pollMs);
      timer.unref?.();
    },
    stop() {
      active = false;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
    tick: scan,
    runOnce: scan,
  };
}

export {
  canonicalJson as canonicalLabJson,
  base64UrlCursor as labCursor,
  sha256Hex as labSha256,
};
