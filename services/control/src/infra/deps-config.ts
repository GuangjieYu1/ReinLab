/**
 * 主机开源依赖 · 统一路径配置解析（design/prd/56a-settings-infra-gateway-arch.md §4）。
 *
 * 配置文件：~/.config/reinlab/deps.json（0600，同目录独占临时文件 + rename 原子替换）。
 * 形状：{ version: 1, dependencies: Partial<Record<DepId, DepConfig>> }。
 * 解析优先级：deps.json 显式覆写 > 组件环境变量 > REINLAB_VENDOR_ROOT 约定子目录 > 历史遗留路径 / PATH。
 * 显式覆写不存在时如实报告缺失，不悄悄回落。
 */
import { constants, existsSync, readdirSync } from "node:fs";
import { access, lstat, mkdir, open, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DepConfig as DepConfigSchema, type DepConfig, type DepId } from "@reinlab/contracts";

export const DEP_IDS = [
  "colima_docker",
  "supabase",
  "account_image",
  "node",
  "gateway",
  "magpie_external",
  "mcp_research",
  "openmaic",
  "kimodo",
  "mesh2motion",
  "cv_venv",
  "blender",
  "chrome_cdp",
  "ffmpeg",
  "yt_dlp",
  "gallery_dl",
  "pdftotext",
] as const satisfies readonly DepId[];

export type DepIdValue = (typeof DEP_IDS)[number];

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
/** services/control/src/infra → 仓库根。 */
export const REPO_ROOT = resolve(MODULE_DIR, "../../../..");

export type DepsEnv = Readonly<Record<string, string | undefined>>;

export type DepsConfigFile = {
  version: 1;
  dependencies: Partial<Record<DepId, DepConfig>>;
};

export type DepsConfigOptions = {
  home?: string;
  env?: DepsEnv;
  platform?: NodeJS.Platform;
  repoRoot?: string;
};

export type ResolvedDep = {
  id: DepId;
  config: DepConfig;
  path: string | null;
  source: "config" | "env" | "vendor" | "legacy" | "path" | "default" | null;
  exists: boolean;
  explicit: boolean;
  port: number | null;
  enabled: boolean;
};

export class DepsConfigError extends Error {
  constructor(
    readonly code: "DEPS_CONFIG_INVALID" | "DEPS_CONFIG_IO" | "DEPS_CONFIG_PATH_INVALID",
    message: string,
  ) {
    super(message);
    this.name = "DepsConfigError";
  }
}

const envOf = (options: DepsConfigOptions): DepsEnv => options.env ?? process.env;
export const homeOf = (options: DepsConfigOptions = {}): string => options.home ?? homedir();
export const repoRootOf = (options: DepsConfigOptions = {}): string => options.repoRoot ?? REPO_ROOT;
export const platformOf = (options: DepsConfigOptions = {}): NodeJS.Platform => options.platform ?? process.platform;

export const depsConfigPath = (options: DepsConfigOptions = {}): string =>
  join(homeOf(options), ".config/reinlab/deps.json");

export function vendorRootOf(options: DepsConfigOptions = {}): string {
  const env = envOf(options);
  const configured = env.REINLAB_VENDOR_ROOT?.trim();
  if (configured && isAbsolute(configured)) return resolve(configured);
  return join(homeOf(options), ".local/share/reinlab/vendor");
}

/** 各组件允许写入 deps.json 的字段（未声明的字段一律 400）。 */
export const DEP_SUPPORTED_FIELDS: Record<DepId, readonly (keyof DepConfig)[]> = {
  colima_docker: ["path", "enabled"],
  supabase: ["path", "port", "enabled"],
  account_image: ["enabled"],
  node: ["path", "enabled"],
  gateway: ["enabled"],
  magpie_external: ["port", "enabled"],
  mcp_research: ["path", "enabled"],
  openmaic: ["path", "port", "enabled"],
  kimodo: ["path", "enabled"],
  mesh2motion: ["path", "enabled"],
  cv_venv: ["path", "enabled"],
  blender: ["path", "enabled"],
  chrome_cdp: ["path", "port", "enabled"],
  ffmpeg: ["path", "enabled"],
  yt_dlp: ["path", "enabled"],
  gallery_dl: ["path", "enabled"],
  pdftotext: ["path", "enabled"],
};

const DEFAULT_PORTS: Partial<Record<DepId, number>> = {
  supabase: 54321,
  openmaic: 3000,
  chrome_cdp: 9223,
  magpie_external: 3425,
};

const PORT_ENV: Partial<Record<DepId, string>> = {
  supabase: "REINLAB_SUPABASE_PORT",
  openmaic: "REINLAB_OPENMAIC_PORT",
  chrome_cdp: "REINLAB_CHROME_CDP_PORT",
  magpie_external: "REINLAB_MAGPIE_PORT",
};

export function isDepId(value: unknown): value is DepId {
  return typeof value === "string" && (DEP_IDS as readonly string[]).includes(value);
}

/** 配置文件损坏或形状不对时拒绝覆盖。 */
function configInvalid(message: string): DepsConfigError {
  return new DepsConfigError("DEPS_CONFIG_INVALID", message);
}

function validateConfigPath(raw: unknown): string {
  if (typeof raw !== "string") throw new DepsConfigError("DEPS_CONFIG_PATH_INVALID", "路径必须是字符串。");
  const value = raw.trim();
  if (!value || value.length > 4096) throw new DepsConfigError("DEPS_CONFIG_PATH_INVALID", "路径不能为空或过长。");
  if (/[\0\r\n]/.test(value) || value.startsWith("~") || /[$`]/.test(value))
    throw new DepsConfigError("DEPS_CONFIG_PATH_INVALID", "路径必须是绝对路径，禁止 shell 展开。");
  if (!isAbsolute(value)) throw new DepsConfigError("DEPS_CONFIG_PATH_INVALID", "路径必须是绝对路径。");
  return resolve(value);
}

export function normalizeDepConfig(id: DepId, input: unknown): DepConfig {
  if (!isDepId(id)) throw new DepsConfigError("DEPS_CONFIG_PATH_INVALID", "未知依赖 id。");
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new DepsConfigError("DEPS_CONFIG_PATH_INVALID", "依赖配置必须是对象。");
  const keys = Object.keys(input as Record<string, unknown>);
  const allowed = DEP_SUPPORTED_FIELDS[id];
  for (const key of keys) {
    if (!allowed.includes(key as keyof DepConfig))
      throw new DepsConfigError("DEPS_CONFIG_PATH_INVALID", `组件 ${id} 不支持配置字段 ${key}。`);
  }
  const parsed = DepConfigSchema.safeParse(input);
  if (!parsed.success) throw new DepsConfigError("DEPS_CONFIG_PATH_INVALID", `组件 ${id} 的配置格式无效。`);
  const out: DepConfig = {};
  if (parsed.data.path !== undefined) out.path = validateConfigPath(parsed.data.path);
  if (parsed.data.port !== undefined) out.port = parsed.data.port;
  if (parsed.data.enabled !== undefined) out.enabled = parsed.data.enabled;
  return out;
}

function validateFileShape(raw: unknown): DepsConfigFile {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw configInvalid("deps.json 顶层必须是对象。");
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== "version" && key !== "dependencies") throw configInvalid("deps.json 包含未知字段。");
  }
  if (obj.version !== 1) throw configInvalid("deps.json 的 version 必须为 1。");
  if (!obj.dependencies || typeof obj.dependencies !== "object" || Array.isArray(obj.dependencies))
    throw configInvalid("deps.json 的 dependencies 必须是对象。");
  const dependencies: Partial<Record<DepId, DepConfig>> = {};
  for (const [id, value] of Object.entries(obj.dependencies as Record<string, unknown>)) {
    if (!isDepId(id)) throw configInvalid(`deps.json 包含未知依赖 ${id}。`);
    try {
      const normalized = normalizeDepConfig(id, value);
      if (Object.keys(normalized).length) dependencies[id] = normalized;
    } catch (error) {
      throw configInvalid((error as Error).message);
    }
  }
  return { version: 1, dependencies };
}

/** 读取配置：文件不存在返回空配置；格式损坏抛出 DEPS_CONFIG_INVALID。 */
export async function readConfig(options: DepsConfigOptions = {}): Promise<DepsConfigFile> {
  const file = depsConfigPath(options);
  let info;
  try {
    info = await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, dependencies: {} };
    throw new DepsConfigError("DEPS_CONFIG_IO", "读取 deps.json 失败。");
  }
  if (info.isSymbolicLink() || !info.isFile()) throw configInvalid("deps.json 必须是普通文件。");
  if (info.size > 256 * 1024) throw configInvalid("deps.json 体积过大。");
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    throw new DepsConfigError("DEPS_CONFIG_IO", "读取 deps.json 失败。");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw configInvalid("deps.json 不是有效 JSON，拒绝覆盖。");
  }
  return validateFileShape(parsed);
}

const writeQueues = new Map<string, Promise<unknown>>();

function serializeWrite<T>(file: string, work: () => Promise<T>): Promise<T> {
  const previous = writeQueues.get(file) ?? Promise.resolve();
  const next = previous.then(work, work);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  writeQueues.set(file, tail);
  void tail.finally(() => {
    if (writeQueues.get(file) === tail) writeQueues.delete(file);
  });
  return next;
}

async function writeConfigAtomic(file: string, config: DepsConfigFile): Promise<void> {
  const dir = dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const parent = await lstat(dir);
  if (parent.isSymbolicLink() || !parent.isDirectory())
    throw new DepsConfigError("DEPS_CONFIG_IO", "deps.json 目录不可用。");
  const temp = join(dir, `.deps.json.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(
      temp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    await handle.writeFile(`${JSON.stringify(config, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temp, file);
    // 目录 fsync 尽力而为；部分平台不支持目录 fd。
    try {
      const dirHandle = await open(dir, constants.O_RDONLY);
      try {
        await dirHandle.sync();
      } finally {
        await dirHandle.close();
      }
    } catch {
      /* ignore */
    }
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await unlink(temp).catch(() => undefined);
    if (error instanceof DepsConfigError) throw error;
    throw new DepsConfigError("DEPS_CONFIG_IO", "写入 deps.json 失败。");
  }
}

/**
 * 全量替换单个组件的配置；`{}` 清除该组件覆写。
 * 串行读改写，配置损坏直接报错且绝不覆盖原文件。
 */
export async function replaceConfig(
  id: DepId,
  input: DepConfig,
  options: DepsConfigOptions = {},
): Promise<DepsConfigFile> {
  if (!isDepId(id)) throw new DepsConfigError("DEPS_CONFIG_PATH_INVALID", "未知依赖 id。");
  const normalized = normalizeDepConfig(id, input);
  const file = depsConfigPath(options);
  return serializeWrite(file, async () => {
    const current = await readConfig(options);
    const dependencies = { ...current.dependencies };
    if (Object.keys(normalized).length === 0) delete dependencies[id];
    else dependencies[id] = normalized;
    const next: DepsConfigFile = { version: 1, dependencies };
    await writeConfigAtomic(file, next);
    return next;
  });
}

// ── 路径解析 ───────────────────────────────────────────────────────

type ResolveContext = {
  home: string;
  env: DepsEnv;
  platform: NodeJS.Platform;
  repoRoot: string;
  vendorRoot: string;
};

type PathSpec = {
  env: readonly string[];
  vendor?: string;
  legacy?: (ctx: ResolveContext) => string[];
  /** PATH 里查找的可执行文件名。 */
  bins?: readonly string[];
  mode?: "any" | "dir" | "file" | "exec";
  /** 没有任何候选命中时仍返回该默认路径（如按需创建的 profile / 缓存目录）。 */
  defaultPath?: (ctx: ResolveContext) => string;
};

const toolchainNodeCandidates = (ctx: ResolveContext): string[] => {
  const root = join(ctx.home, ".local/share/reinlab/toolchains");
  try {
    return readdirSync(root)
      .filter((name) => /^node-v22\.\d+\.\d+-/.test(name))
      .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
      .map((name) => join(root, name, "bin/node"));
  } catch {
    return [];
  }
};

const PATH_SPECS: Record<DepId, PathSpec> = {
  colima_docker: {
    env: ["REINLAB_DOCKER_BIN"],
    legacy: () => ["/opt/homebrew/bin/docker", "/usr/local/bin/docker", "/usr/bin/docker"],
    bins: ["docker"],
    mode: "exec",
  },
  supabase: {
    env: ["REINLAB_SUPABASE_WORKDIR", "REINLAB_SUPABASE_DIR"],
    legacy: (ctx) => [join(ctx.repoRoot, "infra")],
    mode: "dir",
  },
  account_image: { env: [] },
  node: {
    env: ["REINLAB_NODE_BIN"],
    legacy: toolchainNodeCandidates,
    bins: ["node"],
    mode: "exec",
  },
  gateway: { env: [] },
  magpie_external: { env: [] },
  mcp_research: {
    env: ["REINLAB_MCP_RESEARCH_SERVER"],
    legacy: (ctx) => [join(ctx.repoRoot, "tooling/mcp-research/server.mjs")],
    mode: "file",
  },
  openmaic: {
    env: ["REINLAB_OPENMAIC_DIR", "OPENMAIC_APP"],
    vendor: "OpenMAIC",
    legacy: (ctx) => [
      join(ctx.home, "Documents/Codex/2026-09-26/new-chat/outputs/OpenMAIC"),
      join(ctx.repoRoot, "experiments/OpenMAIC"),
    ],
    mode: "dir",
  },
  kimodo: {
    env: ["REINLAB_KIMODO_DIR"],
    vendor: "kimodo.cpp",
    legacy: (ctx) => [join(ctx.repoRoot, "experiments/kimodo.cpp")],
    mode: "dir",
  },
  mesh2motion: {
    env: ["REINLAB_MESH2MOTION_DIR"],
    vendor: "mesh2motion",
    legacy: (ctx) => [
      join(ctx.env.REINLAB_VAULT_MIRROR?.trim() || join(ctx.home, "ReinLab素材/_公共资产库"), "mesh2motion"),
      join(ctx.env.REINLAB_CREATIVE_VAULT?.trim() || join(ctx.home, ".local/state/reinlab/creative-vault"), "mesh2motion"),
    ],
    mode: "dir",
  },
  cv_venv: {
    env: ["REINLAB_CV_VENV"],
    legacy: (ctx) => [
      join(ctx.home, ".local/share/reinlab/cv-venv"),
      join(ctx.repoRoot, "experiments/cv-venv"),
    ],
    mode: "dir",
  },
  blender: {
    env: ["REINLAB_BLENDER_BIN"],
    legacy: (ctx) =>
      ctx.platform === "darwin"
        ? [
            "/Applications/Blender.app/Contents/MacOS/Blender",
            "/opt/homebrew/bin/blender",
            "/usr/local/bin/blender",
          ]
        : ["/opt/homebrew/bin/blender", "/usr/local/bin/blender", "/usr/bin/blender"],
    bins: ["blender"],
    mode: "exec",
  },
  chrome_cdp: {
    env: ["REINLAB_CHROME_PROFILE_DIR"],
    legacy: () => [],
    defaultPath: (ctx) => join(ctx.home, ".local/state/reinlab/chrome-profile"),
    mode: "any",
  },
  ffmpeg: {
    env: ["REINLAB_FFMPEG"],
    legacy: () => ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"],
    bins: ["ffmpeg"],
    mode: "exec",
  },
  yt_dlp: {
    env: ["REINLAB_YTDLP"],
    legacy: (ctx) => [
      "/opt/homebrew/bin/yt-dlp",
      join(ctx.home, ".local/bin/yt-dlp"),
      "/usr/local/bin/yt-dlp",
    ],
    bins: ["yt-dlp"],
    mode: "exec",
  },
  gallery_dl: {
    env: ["REINLAB_GALLERY_DL"],
    legacy: (ctx) => [
      "/opt/homebrew/bin/gallery-dl",
      join(ctx.home, ".local/bin/gallery-dl"),
      "/usr/local/bin/gallery-dl",
    ],
    bins: ["gallery-dl"],
    mode: "exec",
  },
  pdftotext: {
    env: ["REINLAB_PDFTOTEXT"],
    legacy: () => [
      "/opt/homebrew/bin/pdftotext",
      "/opt/homebrew/opt/poppler/bin/pdftotext",
      "/usr/local/bin/pdftotext",
      "/usr/bin/pdftotext",
    ],
    bins: ["pdftotext"],
    mode: "exec",
  },
};

const contextOf = (options: DepsConfigOptions = {}): ResolveContext => ({
  home: homeOf(options),
  env: envOf(options),
  platform: platformOf(options),
  repoRoot: repoRootOf(options),
  vendorRoot: vendorRootOf(options),
});

async function matchesMode(path: string, mode: PathSpec["mode"] = "any"): Promise<boolean> {
  try {
    const info = await stat(path);
    if (mode === "dir") return info.isDirectory();
    if (mode === "file") return info.isFile();
    if (mode === "exec") {
      if (!info.isFile()) return false;
      await access(path, constants.X_OK);
      return true;
    }
    return true;
  } catch {
    return false;
  }
}

export async function findInPath(
  name: string,
  options: DepsConfigOptions | { env?: DepsEnv } = {},
): Promise<string | null> {
  const env = "env" in options && options.env ? options.env : ("env" in options ? process.env : options);
  const pathValue = (env as DepsEnv).PATH ?? "";
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (await matchesMode(candidate, "exec")) return candidate;
  }
  return null;
}

function portOf(id: DepId, config: DepConfig, env: DepsEnv): number | null {
  if (!DEP_SUPPORTED_FIELDS[id].includes("port")) return null;
  if (typeof config.port === "number" && Number.isInteger(config.port) && config.port >= 1 && config.port <= 65535)
    return config.port;
  const envName = PORT_ENV[id];
  if (envName) {
    const raw = env[envName]?.trim();
    if (raw && /^\d+$/.test(raw)) {
      const numeric = Number(raw);
      if (Number.isInteger(numeric) && numeric >= 1 && numeric <= 65535) return numeric;
    }
  }
  return DEFAULT_PORTS[id] ?? null;
}

async function resolveWithConfig(
  id: DepId,
  configFile: DepsConfigFile,
  options: DepsConfigOptions,
  legacy: boolean,
): Promise<ResolvedDep> {
  const ctx = contextOf(options);
  const override = configFile.dependencies[id] ?? {};
  const enabled = override.enabled !== false;
  const port = portOf(id, override, ctx.env);
  if (override.path) {
    return {
      id,
      config: override,
      path: override.path,
      source: "config",
      exists: await matchesMode(override.path, PATH_SPECS[id].mode),
      explicit: true,
      port,
      enabled,
    };
  }
  const spec = PATH_SPECS[id];
  for (const envName of spec.env) {
    const raw = ctx.env[envName]?.trim();
    if (!raw) continue;
    const value = isAbsolute(raw) ? resolve(raw) : raw;
    return {
      id,
      config: override,
      path: value,
      source: "env",
      exists: await matchesMode(value, spec.mode),
      explicit: true,
      port,
      enabled,
    };
  }
  if (spec.vendor) {
    const candidate = join(ctx.vendorRoot, spec.vendor);
    if (await matchesMode(candidate, spec.mode)) {
      return {
        id,
        config: override,
        path: candidate,
        source: "vendor",
        exists: true,
        explicit: false,
        port,
        enabled,
      };
    }
  }
  if (legacy && spec.legacy) {
    for (const candidate of spec.legacy(ctx)) {
      if (!candidate) continue;
      if (await matchesMode(candidate, spec.mode)) {
        return {
          id,
          config: override,
          path: candidate,
          source: "legacy",
          exists: true,
          explicit: false,
          port,
          enabled,
        };
      }
    }
  }
  if (legacy && spec.bins?.length) {
    for (const name of spec.bins) {
      const found = await findInPath(name, { env: ctx.env });
      if (found) {
        return {
          id,
          config: override,
          path: found,
          source: "path",
          exists: true,
          explicit: false,
          port,
          enabled,
        };
      }
    }
  }
  if (spec.defaultPath) {
    const candidate = spec.defaultPath(ctx);
    return {
      id,
      config: override,
      path: candidate,
      source: "default",
      exists: await matchesMode(candidate, spec.mode),
      explicit: false,
      port,
      enabled,
    };
  }
  return {
    id,
    config: override,
    path: null,
    source: null,
    exists: false,
    explicit: false,
    port,
    enabled,
  };
}

export async function resolveDependency(
  id: DepId,
  options: DepsConfigOptions & { config?: DepsConfigFile; legacy?: boolean } = {},
): Promise<ResolvedDep> {
  if (!isDepId(id)) throw new DepsConfigError("DEPS_CONFIG_PATH_INVALID", "未知依赖 id。");
  const configFile = options.config ?? (await readConfig(options));
  return resolveWithConfig(id, configFile, options, options.legacy !== false);
}

export async function resolvePath(
  id: DepId,
  options: DepsConfigOptions & { config?: DepsConfigFile; legacy?: boolean } = {},
): Promise<ResolvedDep> {
  return resolveDependency(id, options);
}

export async function resolveAllDependencies(
  options: DepsConfigOptions & { legacy?: boolean } = {},
): Promise<Record<DepId, ResolvedDep>> {
  const config = await readConfig(options);
  const out = {} as Record<DepId, ResolvedDep>;
  await Promise.all(
    DEP_IDS.map(async (id) => {
      out[id] = await resolveWithConfig(id, config, options, options.legacy !== false);
    }),
  );
  return out;
}

// ── 组件专用辅助（脚本/服务共用） ───────────────────────────────────

export async function resolveChromeBin(
  options: DepsConfigOptions = {},
): Promise<{ path: string; exists: boolean; source: "env" | "legacy" | "path" } | null> {
  const ctx = contextOf(options);
  const envBin = ctx.env.REINLAB_CHROME_BIN?.trim();
  if (envBin) {
    const value = isAbsolute(envBin) ? resolve(envBin) : envBin;
    return { path: value, exists: await matchesMode(value, "exec"), source: "env" };
  }
  const legacy =
    ctx.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
        ]
      : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  for (const candidate of legacy) {
    if (await matchesMode(candidate, "exec")) return { path: candidate, exists: true, source: "legacy" };
  }
  for (const name of ["google-chrome", "chromium", "chromium-browser", "google-chrome-stable"]) {
    const found = await findInPath(name, { env: ctx.env });
    if (found) return { path: found, exists: true, source: "path" };
  }
  return null;
}

export function defaultOpenmaicStateDir(options: DepsConfigOptions = {}): string {
  const env = envOf(options);
  const configured = env.REINLAB_OPENMAIC_SUP?.trim();
  if (configured && isAbsolute(configured)) return resolve(configured);
  if (platformOf(options) === "darwin")
    return join(homeOf(options), "Library/Application Support/ReinLab/OpenMAIC");
  return join(homeOf(options), ".local/state/reinlab/OpenMAIC");
}

export function resolvePg16Bin(options: DepsConfigOptions = {}): string | null {
  const env = envOf(options);
  const configured = env.REINLAB_PG16_BIN?.trim();
  if (configured && isAbsolute(configured)) return resolve(configured);
  const candidates = [
    "/opt/homebrew/opt/postgresql@16/bin",
    "/usr/local/opt/postgresql@16/bin",
    "/usr/lib/postgresql/16/bin",
  ];
  for (const candidate of candidates) {
    if (existsSync(join(candidate, "pg_ctl"))) return candidate;
  }
  return null;
}

/** 校验依赖配置并写入（供测试/上层复用）。 */
export const DEP_CONFIG_RUNTIME_SCHEMA = DepConfigSchema;
