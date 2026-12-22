/**
 * 主机存储扫描与安全缓存清理（design/prd/56a-settings-infra-gateway-arch.md §4）。
 *
 * 扫描全部用 lstat，不跟随符号链接，按 (dev, ino) 去重，并带时限避免卡死。
 * 清理只处理服务器登记的、当前账户「已结束任务」的 temp/preview 叶文件；
 * 不接收路径或通配符，跳过软链、活动任务、归属不清以及 junk/素材/用户目录。
 */
import { constants } from "node:fs";
import { lstat, open, readFile, readdir, rename, unlink } from "node:fs/promises";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type pg from "pg";
import {
  CleanResult as CleanResultSchema,
  StorageView as StorageViewSchema,
  type CleanResult,
  type StorageView,
} from "@reinlab/contracts";
import { ApiFailure } from "../api/errors";
import type { Database } from "../db/database";
import {
  DEP_IDS,
  REPO_ROOT,
  resolveAllDependencies,
  vendorRootOf,
  type DepsConfigOptions,
} from "./deps-config";

export type StorageDirId =
  | "vendor_root"
  | "vendor_openmaic"
  | "vendor_kimodo"
  | "vendor_mesh2motion"
  | "cv_venv"
  | "creative_vault"
  | "evidence"
  | "junk"
  | "chrome_profile"
  | "papers"
  | "state_root";

export type StorageTaskSnapshot = {
  active: Iterable<string>;
  completed: Iterable<string>;
};

export type StorageDeps = DepsConfigOptions & {
  kernelHome?: string;
  stateRoot?: string;
  cwd?: string;
  dbPort?: number;
  db?: Database;
  timeoutMs?: number;
  /** 测试可注入固定根目录。 */
  tempRoot?: string;
  previewRoot?: string;
  /** 测试/特殊部署可注入任务状态来源；生产从数据库 `run`/`swarm_run`/`creative_job` 读取。 */
  tasks?: (accountId: string) => Promise<StorageTaskSnapshot>;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TASK_ID_RE = /^[A-Za-z0-9_-]{1,120}$/;
const FORBIDDEN_SEGMENTS = new Set([
  "junk",
  "素材",
  "user",
  "users",
  "evidence",
  "creative-vault",
  "creative_vault",
  "photos",
  "dossiers",
  "papers",
]);
const KIND_DIR: Record<"completed_temp" | "completed_preview", string> = {
  completed_temp: "temp",
  completed_preview: "preview",
};

const homeOf = (deps: StorageDeps): string => deps.home ?? homedir();
const envOf = (deps: StorageDeps): Readonly<Record<string, string | undefined>> => deps.env ?? process.env;
const repoRootOf = (deps: StorageDeps): string => deps.repoRoot ?? REPO_ROOT;
const platformOf = (deps: StorageDeps): NodeJS.Platform => deps.platform ?? process.platform;
const configOptions = (deps: StorageDeps): DepsConfigOptions => ({
  ...(deps.home !== undefined ? { home: deps.home } : {}),
  ...(deps.env ? { env: deps.env } : {}),
  ...(deps.platform ? { platform: deps.platform } : {}),
  ...(deps.repoRoot ? { repoRoot: deps.repoRoot } : {}),
});

export function stateRootOf(deps: StorageDeps = {}): string {
  if (deps.stateRoot && isAbsolute(deps.stateRoot)) return resolve(deps.stateRoot);
  const env = envOf(deps);
  const configured = env.REINLAB_LOCAL_STATE_DIR?.trim();
  if (configured && isAbsolute(configured)) return resolve(configured);
  const runtimeFile = env.REINLAB_RUNTIME_CONFIG_FILE?.trim();
  if (runtimeFile && isAbsolute(runtimeFile)) return dirname(resolve(runtimeFile));
  return join(homeOf(deps), ".local/state/reinlab");
}

export function kernelHomeOf(deps: StorageDeps = {}): string {
  const env = envOf(deps);
  const configured = deps.kernelHome ?? env.REINLAB_KERNEL_HOME?.trim();
  if (configured && isAbsolute(configured)) return resolve(configured);
  return join(homeOf(deps), ".local/state/reinlab/kernel");
}

function tempRootOf(deps: StorageDeps): string {
  if (deps.tempRoot) return resolve(deps.tempRoot);
  return join(stateRootOf(deps), "temp");
}

function previewRootOf(deps: StorageDeps): string {
  if (deps.previewRoot) return resolve(deps.previewRoot);
  return join(stateRootOf(deps), "preview");
}

function kindRootOf(kind: "completed_temp" | "completed_preview", deps: StorageDeps): string {
  return kind === "completed_temp" ? tempRootOf(deps) : previewRootOf(deps);
}

// ── 目录占用扫描 ───────────────────────────────────────────────────

export type MeasureOptions = { timeoutMs?: number; deadline?: number };

/**
 * lstat 扫描目录占用：不跟随符号链接，按设备/inode 去重；超时或不可读返回 null。
 * 目录不存在返回 0。
 */
const execFileAsync = promisify(execFile);

async function duFallbackBytes(target: string, timeoutMs = 10_000): Promise<number | null> {
  for (const bin of ["/usr/bin/du", "du"]) {
    try {
      // -P: 绝不跟随符号链接；-s: 汇总；-k: 1024B 块，BSD/GNU du 均自动按 inode 去重硬链。
      const { stdout } = await execFileAsync(bin, ["-skP", target], { timeout: timeoutMs });
      const kb = Number.parseInt(stdout.trim().split(/\s+/)[0] ?? "", 10);
      return Number.isFinite(kb) && kb >= 0 ? kb * 1024 : null;
    } catch {
      // try next
    }
  }
  return null;
}

export async function measurePathBytes(
  target: string,
  options: MeasureOptions = {},
): Promise<number | null> {
  const timeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : 1500;
  const deadline = options.deadline ?? Date.now() + timeoutMs;
  let rootInfo;
  try {
    rootInfo = await lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    return null;
  }
  if (rootInfo.isSymbolicLink()) return 0;
  if (rootInfo.isFile()) return rootInfo.size;
  if (!rootInfo.isDirectory()) return 0;
  const seen = new Set<string>([`${rootInfo.dev}:${rootInfo.ino}`]);
  let total = 0;
  const stack: string[] = [target];
  while (stack.length) {
    if (Date.now() > deadline) return duFallbackBytes(target);
    const dir = stack.pop()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      return null;
    }
    for (const entry of entries) {
      if (Date.now() > deadline) return duFallbackBytes(target);
      const child = join(dir, entry.name);
      let info;
      try {
        info = await lstat(child);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        return null;
      }
      if (info.isSymbolicLink()) continue;
      const key = `${info.dev}:${info.ino}`;
      if (seen.has(key)) continue;
      if (info.isDirectory()) {
        seen.add(key);
        stack.push(child);
      } else if (info.isFile()) {
        seen.add(key);
        total += info.size;
      }
    }
  }
  return total;
}

// ── 存储视图 ───────────────────────────────────────────────────────

export async function getStorageView(
  accountId: string,
  deps: StorageDeps = {},
): Promise<StorageView> {
  if (!UUID_RE.test(accountId)) throw new ApiFailure("INVALID_INPUT", 400, "账户标识无效。");
  const env = envOf(deps);
  const home = homeOf(deps);
  const stateRoot = stateRootOf(deps);
  const kernelHome = kernelHomeOf(deps);
  const resolved = await resolveAllDependencies(configOptions(deps));
  const vendorRoot = vendorRootOf(configOptions(deps));
  const accountRoot = join(kernelHome, "swarm-data", accountId.toLowerCase());
  const creativeVault =
    env.REINLAB_CREATIVE_VAULT?.trim() && isAbsolute(env.REINLAB_CREATIVE_VAULT.trim())
      ? resolve(env.REINLAB_CREATIVE_VAULT.trim())
      : join(home, ".local/state/reinlab/creative-vault");
  const papers =
    env.REINLAB_PAPERS_DIR?.trim() && isAbsolute(env.REINLAB_PAPERS_DIR.trim())
      ? resolve(env.REINLAB_PAPERS_DIR.trim())
      : join(home, ".local/state/reinlab/papers");
  const chromeProfile = resolved.chrome_cdp.path ?? join(home, ".local/state/reinlab/chrome-profile");
  const entries: { id: StorageDirId; path: string; cleanable: boolean }[] = [
    { id: "vendor_root", path: vendorRoot, cleanable: false },
    { id: "vendor_openmaic", path: resolved.openmaic.path ?? join(vendorRoot, "OpenMAIC"), cleanable: false },
    { id: "vendor_kimodo", path: resolved.kimodo.path ?? join(vendorRoot, "kimodo.cpp"), cleanable: false },
    { id: "vendor_mesh2motion", path: resolved.mesh2motion.path ?? join(vendorRoot, "mesh2motion"), cleanable: false },
    { id: "cv_venv", path: resolved.cv_venv.path ?? join(home, ".local/share/reinlab/cv-venv"), cleanable: false },
    { id: "creative_vault", path: creativeVault, cleanable: false },
    { id: "evidence", path: join(accountRoot, "research"), cleanable: false },
    { id: "junk", path: join(accountRoot, "junk"), cleanable: false },
    { id: "chrome_profile", path: chromeProfile, cleanable: false },
    { id: "papers", path: papers, cleanable: false },
    { id: "state_root", path: stateRoot, cleanable: true },
  ];
  const deadline = Date.now() + Math.max(1000, deps.timeoutMs ?? 2000);
  const directories = await Promise.all(
    entries.map(async (entry) => ({
      ...entry,
      bytes: await measurePathBytes(entry.path, { deadline, timeoutMs: deps.timeoutMs }),
    })),
  );
  const dbPort =
    deps.dbPort ??
    (() => {
      const raw = env.DATABASE_URL_APP ?? env.DATABASE_URL ?? "";
      try {
        const parsed = new URL(raw);
        const numeric = Number(parsed.port);
        return Number.isInteger(numeric) && numeric > 0 && numeric <= 65535 ? numeric : 54322;
      } catch {
        return 54322;
      }
    })();
  const mode = env.REINLAB_SERVER_MODE === "1" ? "headless_server" : "local_mac";
  const view: StorageView = {
    cwd: deps.cwd ?? process.cwd(),
    mode,
    dbPort,
    accountId,
    directories,
  };
  return StorageViewSchema.parse(view);
}

// ── 临时文件登记表 ─────────────────────────────────────────────────

type RegistryEntry = {
  taskId: string;
  path: string;
  kind: "completed_temp" | "completed_preview";
};

type TempRegistry = {
  version: 1;
  files: RegistryEntry[];
};

function registryFileOf(kind: "completed_temp" | "completed_preview", accountId: string, deps: StorageDeps): string {
  return join(kindRootOf(kind, deps), accountId, "registry.json");
}

function safeRelativePath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || text.length > 2000 || text.startsWith("/") || text.includes("\\") || text.includes("\0"))
    return null;
  const segments = text.split("/");
  if (!segments.length) return null;
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || segment.includes("\0")) return null;
    if (FORBIDDEN_SEGMENTS.has(segment.toLowerCase())) return null;
  }
  return segments.join("/");
}

const registryQueues = new Map<string, Promise<unknown>>();
function serializeRegistryWrite<T>(file: string, work: () => Promise<T>): Promise<T> {
  const previous = registryQueues.get(file) ?? Promise.resolve();
  const next = previous.then(work, work);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  registryQueues.set(file, tail);
  void tail.finally(() => {
    if (registryQueues.get(file) === tail) registryQueues.delete(file);
  });
  return next;
}

async function readRegistryFile(
  kind: "completed_temp" | "completed_preview",
  accountId: string,
  deps: StorageDeps,
): Promise<TempRegistry> {
  const file = registryFileOf(kind, accountId, deps);
  let info;
  try {
    info = await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, files: [] };
    return { version: 1, files: [] };
  }
  if (info.isSymbolicLink() || !info.isFile() || info.size > 2 * 1024 * 1024)
    throw new ApiFailure("STORAGE_REGISTRY_INVALID", 409, "临时文件登记表不可用。");
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, "utf8"));
  } catch {
    throw new ApiFailure("STORAGE_REGISTRY_INVALID", 409, "临时文件登记表不是有效 JSON。");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new ApiFailure("STORAGE_REGISTRY_INVALID", 409, "临时文件登记表结构无效。");
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1 || !Array.isArray(obj.files))
    throw new ApiFailure("STORAGE_REGISTRY_INVALID", 409, "临时文件登记表结构无效。");
  const files: RegistryEntry[] = [];
  for (const raw of obj.files.slice(0, 5000)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const row = raw as Record<string, unknown>;
    if (typeof row.taskId !== "string" || !TASK_ID_RE.test(row.taskId)) continue;
    const rel = safeRelativePath(row.path);
    if (!rel) continue;
    if (row.kind !== undefined && row.kind !== kind) continue;
    files.push({ taskId: row.taskId, path: rel, kind });
  }
  return { version: 1, files };
}

async function writeRegistryAtomic(file: string, registry: TempRegistry): Promise<void> {
  const dir = dirname(file);
  const dirInfo = await lstat(dir);
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory())
    throw new ApiFailure("STORAGE_REGISTRY_INVALID", 409, "临时文件登记目录不可用。");
  const temp = join(dir, `.registry.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(
      temp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    await handle.writeFile(`${JSON.stringify(registry, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temp, file);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await unlink(temp).catch(() => undefined);
    if (error instanceof ApiFailure) throw error;
    throw new ApiFailure("STORAGE_REGISTRY_INVALID", 409, "写入临时文件登记表失败。");
  }
}

/** 服务器登记一份可清理的临时/预览叶文件（只写登记表，不写业务文件）。 */
export async function registerCleanableFile(input: {
  kind: "completed_temp" | "completed_preview";
  accountId: string;
  taskId: string;
  relativePath: string;
  options?: StorageDeps;
}): Promise<void> {
  if (!UUID_RE.test(input.accountId)) throw new ApiFailure("INVALID_INPUT", 400, "账户标识无效。");
  if (!TASK_ID_RE.test(input.taskId)) throw new ApiFailure("INVALID_INPUT", 400, "任务标识无效。");
  const rel = safeRelativePath(input.relativePath);
  if (!rel) throw new ApiFailure("INVALID_INPUT", 400, "临时文件路径不合法。");
  const deps = input.options ?? {};
  const accountDir = join(kindRootOf(input.kind, deps), input.accountId);
  const file = registryFileOf(input.kind, input.accountId, deps);
  await serializeRegistryWrite(file, async () => {
    const current = await readRegistryFile(input.kind, input.accountId, deps);
    if (!current.files.some((entry) => entry.taskId === input.taskId && entry.path === rel)) {
      current.files.push({ taskId: input.taskId, path: rel, kind: input.kind });
      // 确保账户目录存在且不是符号链接
      let dirInfo;
      try {
        dirInfo = await lstat(accountDir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          await (await import("node:fs/promises")).mkdir(accountDir, { recursive: true, mode: 0o700 });
          dirInfo = await lstat(accountDir);
        } else throw new ApiFailure("STORAGE_REGISTRY_INVALID", 409, "临时文件登记目录不可用。");
      }
      if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory())
        throw new ApiFailure("STORAGE_REGISTRY_INVALID", 409, "临时文件登记目录不可用。");
      await writeRegistryAtomic(file, current);
    }
  });
}

// ── 安全清理 ───────────────────────────────────────────────────────

const RUN_ACTIVE = new Set(["queued", "running", "waiting", "paused_budget"]);
const RUN_TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted"]);
const SWARM_ACTIVE = new Set([
  "clarifying",
  "awaiting_confirm",
  "running",
  "waiting_user",
  "paused",
  "near_limit",
  "finishing",
  "awaiting_review",
]);
const SWARM_TERMINAL = new Set(["done", "partial", "unresolved", "cancelled", "failed"]);
const JOB_ACTIVE = new Set(["queued", "running", "paused"]);
const JOB_TERMINAL = new Set(["done", "completed", "failed", "cancelled"]);

type TaskStatus = { active: Set<string>; completed: Set<string> };

async function queryTaskStatus(client: pg.PoolClient, accountId: string): Promise<TaskStatus> {
  const status: TaskStatus = { active: new Set(), completed: new Set() };
  const classify = (id: string, state: string, active: Set<string>, terminal: Set<string>) => {
    if (active.has(state)) status.active.add(id);
    else if (terminal.has(state)) status.completed.add(id);
  };
  try {
    const runs = (
      await client.query<{ id: string; state: string; parent_run_id: string | null }>(
        "select id::text as id, state, parent_run_id::text as parent_run_id from run where account_id=$1",
        [accountId],
      )
    ).rows;
    for (const row of runs) {
      classify(row.id, row.state, RUN_ACTIVE, RUN_TERMINAL);
      if (RUN_ACTIVE.has(row.state) && row.parent_run_id) status.active.add(row.parent_run_id);
    }
  } catch {
    /* 表缺失或查询失败：按归属不清处理（下面会保守清空 completed） */
    status.completed.clear();
    status.active.clear();
    throw new ApiFailure("STORAGE_TASK_STATE_UNAVAILABLE", 503, "无法确认任务状态，暂不清理。");
  }
  try {
    const swarms = (
      await client.query<{ id: string; state: string }>(
        "select run_id::text as id, state from swarm_run where account_id=$1",
        [accountId],
      )
    ).rows;
    for (const row of swarms) classify(row.id, row.state, SWARM_ACTIVE, SWARM_TERMINAL);
  } catch {
    /* swarm_run 可能尚未迁移：不影响其余任务判断 */
  }
  try {
    const jobs = (
      await client.query<{ id: string; state: string }>(
        "select id::text as id, state from creative_job where account_id=$1",
        [accountId],
      )
    ).rows;
    for (const row of jobs) classify(row.id, row.state, JOB_ACTIVE, JOB_TERMINAL);
  } catch {
    /* creative_job 可能尚未迁移 */
  }
  return status;
}

async function loadTaskStatus(
  accountId: string,
  deps: StorageDeps,
  client?: pg.PoolClient,
): Promise<TaskStatus | null> {
  if (client) return queryTaskStatus(client, accountId);
  if (deps.tasks) {
    const snapshot = await deps.tasks(accountId);
    return {
      active: new Set(Array.from(snapshot.active, String)),
      completed: new Set(Array.from(snapshot.completed, String)),
    };
  }
  return null;
}

async function lstatSafe(target: string) {
  try {
    return await lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** 从固定根目录逐段 lstat：任一层是符号链接或不是目录 → false。 */
async function assertNoSymlinkChain(root: string, segments: string[]): Promise<boolean> {
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    const info = await lstatSafe(current);
    if (!info) return false;
    if (info.isSymbolicLink()) return false;
    const isLeaf = segment === segments[segments.length - 1];
    if (isLeaf ? !info.isFile() : !info.isDirectory()) return false;
  }
  return true;
}

function overlapsPath(target: string, protectedRoots: string[]): boolean {
  for (const root of protectedRoots) {
    if (target === root || target.startsWith(root + sep)) return true;
  }
  return false;
}

function cleanResult(files: number, bytes: number, skipped: number): CleanResult {
  return CleanResultSchema.parse({ files, bytes, skipped });
}

/**
 * 安全清理当前账户已结束任务的 temp/preview 叶文件。
 * 必须在固定 temp/preview 子树内、且经过登记、任务已结束、路径无软链、所有权清晰。
 */
export async function cleanStorage(
  accountId: string,
  kind: "completed_temp" | "completed_preview",
  deps: StorageDeps = {},
  existingClient?: pg.PoolClient,
): Promise<CleanResult> {
  if (!UUID_RE.test(accountId)) throw new ApiFailure("INVALID_INPUT", 400, "账户标识无效。");
  if (kind !== "completed_temp" && kind !== "completed_preview")
    throw new ApiFailure("INVALID_INPUT", 400, "不支持的清理类型。");
  const root = kindRootOf(kind, deps);
  if (!isAbsolute(root)) throw new ApiFailure("STORAGE_PATH_INVALID", 503, "清理根目录配置无效。");
  const accountDir = join(root, accountId);
  const registry = await readRegistryFile(kind, accountId, deps);
  const entries = registry.files.filter((entry) => entry.kind === kind);
  if (!entries.length) return cleanResult(0, 0, 0);

  const protectedRoots = [
    join(kernelHomeOf(deps), "swarm-data"),
    envOf(deps).REINLAB_CREATIVE_VAULT?.trim() || join(homeOf(deps), ".local/state/reinlab/creative-vault"),
    join(homeOf(deps), "ReinLab素材"),
  ]
    .filter((value) => value && isAbsolute(value))
    .map((value) => resolve(value));
  if (overlapsPath(resolve(accountDir), protectedRoots) || accountDir.startsWith(join(homeOf(deps), "ReinLab素材")))
    throw new ApiFailure("STORAGE_PATH_FORBIDDEN", 409, "清理目录位于受保护路径下。");

  const uid = typeof process.getuid === "function" ? process.getuid() : null;

  type Candidate = {
    entry: RegistryEntry;
    target: string;
    first: { dev: number; ino: number; size: number; mtimeMs: number } | null;
  };
  const candidates: Candidate[] = [];
  for (const entry of entries) {
    const rel = safeRelativePath(entry.path);
    if (!rel) continue;
    const target = join(accountDir, ...rel.split("/"));
    const info = await lstatSafe(target).catch(() => null);
    candidates.push({
      entry,
      target,
      first:
        info && !info.isSymbolicLink() && info.isFile()
          ? { dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs }
          : null,
    });
  }

  const run = async (
    client: pg.PoolClient | undefined,
    preStatus: TaskStatus | null,
  ): Promise<CleanResult> => {
    const taskIds = [...new Set(candidates.map((item) => item.entry.taskId))].sort();
    if (client) {
      for (const taskId of taskIds)
        await client.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
          `storage-clean:${accountId}:${taskId}`,
        ]);
    }
    // 取得任务锁后再核对任务状态与文件身份。
    const status = await loadTaskStatus(accountId, deps, client);
    if (!status) return cleanResult(0, 0, 0);
    void preStatus;
    let files = 0;
    let bytes = 0;
    let skipped = 0;
    for (const candidate of candidates) {
      const { entry, target, first } = candidate;
      const rel = safeRelativePath(entry.path);
      if (!rel) {
        skipped += 1;
        continue;
      }
      const segments = [accountId, ...rel.split("/")];
      const current = await lstatSafe(target).catch(() => null);
      if (!current) continue; // 已被清理或不存在：幂等忽略
      if (status.active.has(entry.taskId) || !status.completed.has(entry.taskId)) {
        skipped += 1;
        continue;
      }
      if (overlapsPath(resolve(target), protectedRoots)) {
        skipped += 1;
        continue;
      }
      if (current.isSymbolicLink() || !current.isFile()) {
        skipped += 1;
        continue;
      }
      if (uid !== null && current.uid !== uid) {
        skipped += 1;
        continue;
      }
      if (
        !first ||
        first.dev !== current.dev ||
        first.ino !== current.ino ||
        first.size !== current.size ||
        first.mtimeMs !== current.mtimeMs
      ) {
        skipped += 1;
        continue;
      }
      if (!(await assertNoSymlinkChain(root, segments))) {
        skipped += 1;
        continue;
      }
      try {
        await unlink(target);
        files += 1;
        bytes += current.size;
      } catch {
        skipped += 1;
      }
    }
    return cleanResult(files, bytes, skipped);
  };

  if (existingClient) {
    const pre = await loadTaskStatus(accountId, deps, existingClient);
    return run(existingClient, pre);
  }
  if (deps.db) {
    return deps.db.withAccount(accountId, async (client) => {
      const pre = await loadTaskStatus(accountId, deps, client);
      return run(client, pre);
    });
  }
  return run(undefined, null);
}

export function storageDirectoriesOf(deps: StorageDeps = {}): (id: StorageDirId) => string {
  void deps;
  return (id: StorageDirId) => {
    switch (id) {
      case "state_root":
        return stateRootOf(deps);
      case "vendor_root":
        return vendorRootOf(configOptions(deps));
      default:
        return join(stateRootOf(deps), id);
    }
  };
}

void DEP_IDS;
