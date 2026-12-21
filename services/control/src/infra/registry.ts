/**
 * 17 项主机开源依赖注册表、探针、白名单动作与稳定基线快照
 * （design/prd/56a-settings-infra-gateway-arch.md §4）。
 *
 * 探针复用现有实现（probeBlender / kimodoRunner.status / detectLinkReaderStatus /
 * openmaic.health / discoverMagpieProvider / getGatewayStatus），30s 短缓存、
 * 有限并发、每项独立超时；所有外部命令都用 execFile 固定参数，绝不经过 shell。
 */
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { lstat, open, readFile, readdir, stat, writeFile, mkdir, unlink, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type pg from "pg";
import {
  ActionResult as ActionResultSchema,
  Dependency as DependencySchema,
  Dependencies as DependenciesSchema,
  InfraBaseline as InfraBaselineSchema,
  InfraLogs as InfraLogsSchema,
  type ActionResult,
  type BaselineEntry,
  type DepAction,
  type DepConfig,
  type DepId,
  type Dependency,
  type DepStatus,
  type InfraBaseline,
  type InfraLogs,
  type GatewayStatus,
} from "@reinlab/contracts";
import { ApiFailure } from "../api/errors";
import type { Database } from "../db/database";
import { probeBlender, clearBlenderProbeCache } from "../creative/blender/probe";
import { sharedKimodoRunner } from "../creative/vault/kimodo";
import { resetMesh2MotionCache, MESH2MOTION_COMMIT } from "../creative/vault/mesh2motion";
import { detectLinkReaderStatus, type LinkReaderStatus } from "../explore/link-reader";
import { createOpenmaicService } from "../curriculum/openmaic";
import {
  clearMagpieDiscoveryCache,
  discoverMagpieProvider,
  type SettingsDeps,
} from "../settings/service";
import { getGatewayStatus } from "../settings/gateway";
import {
  DEP_IDS,
  REPO_ROOT,
  defaultOpenmaicStateDir,
  depsConfigPath,
  findInPath,
  isDepId,
  normalizeDepConfig,
  readConfig,
  replaceConfig,
  resolveChromeBin,
  resolveDependency,
  resolvePg16Bin,
  type DepsConfigFile,
  type DepsConfigOptions,
  type ResolvedDep,
} from "./deps-config";
import { measurePathBytes, stateRootOf } from "./storage";
import { DepsConfigError } from "./deps-config";

// ── 命令执行（固定参数，禁用 shell） ────────────────────────────────

export type CommandOptions = {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  maxBuffer?: number;
};

export type CommandResult = { code: number; stdout: string; stderr: string };
export type CommandRunner = (
  file: string,
  args: string[],
  options?: CommandOptions,
) => Promise<CommandResult>;

const defaultCommandRunner: CommandRunner = (file, args, options = {}) =>
  new Promise<CommandResult>((resolveCommand) => {
    try {
      execFile(
        file,
        args,
        {
          timeout: options.timeoutMs ?? 8000,
          maxBuffer: options.maxBuffer ?? 2 * 1024 * 1024,
          ...(options.cwd ? { cwd: options.cwd } : {}),
          ...(options.env ? { env: options.env } : {}),
          shell: false,
          encoding: "utf8",
        },
        (error, stdout, stderr) => {
          const code = error
            ? typeof (error as { code?: unknown }).code === "number"
              ? Number((error as { code: number }).code)
              : (error as { killed?: boolean }).killed
                ? 124
                : 127
            : 0;
          resolveCommand({
            code,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
          });
        },
      );
    } catch (error) {
      resolveCommand({ code: 127, stdout: "", stderr: String((error as Error)?.message ?? error) });
    }
  });

// ── 日志脱敏 ───────────────────────────────────────────────────────

const LOG_MAX_LINES = 200;
const LOG_MAX_BYTES = 64 * 1024;

export function sanitizeLogLine(line: string): string {
  let out = String(line ?? "")
    .replace(/\r/g, "")
    .replace(/([?&][A-Za-z0-9_.~%-]+=)[^&\s"']+/g, "$1***")
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 ***")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-***")
    .replace(/\bAKIA[0-9A-Z]{12,}\b/g, "AKIA***")
    .replace(
      /\b(api[_-]?key|apikey|access[_-]?key|secret[_-]?key|secret|token|password|passwd|authorization|credential)\b(\s*[:=]\s*)([^\s,;"']+)/gi,
      "$1$2***",
    );
  if (out.length > 2000) out = out.slice(0, 2000);
  return out;
}

export function sanitizeLogLines(lines: string[]): string[] {
  const out: string[] = [];
  let bytes = 0;
  for (const line of lines) {
    const clean = sanitizeLogLine(line);
    const size = Buffer.byteLength(clean, "utf8") + 1;
    if (out.length >= LOG_MAX_LINES) break;
    if (bytes + size > LOG_MAX_BYTES) break;
    out.push(clean);
    bytes += size;
  }
  return out;
}

async function readFileTail(file: string, maxLines: number, maxBytes = LOG_MAX_BYTES): Promise<string[]> {
  let info;
  try {
    info = await lstat(file);
  } catch {
    return [];
  }
  if (info.isSymbolicLink() || !info.isFile()) return [];
  const size = Math.min(info.size, maxBytes);
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const buffer = Buffer.alloc(size);
    const start = Math.max(0, info.size - size);
    await handle.read(buffer, 0, size, start);
    const text = buffer.toString("utf8");
    const lines = text.split(/\r?\n/);
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    return lines.slice(-Math.max(1, maxLines));
  } catch {
    return [];
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

// ── 定义表 ─────────────────────────────────────────────────────────

export type DepLayer = "core" | "gateway" | "oss_engines" | "sensing";

type DepDefinition = {
  id: DepId;
  layer: DepLayer;
  workbenches: string[];
  repoUrl: string | null;
  pinnedRef: string | null | ((repoRoot: string) => string | null | Promise<string | null>);
  smokeCheckHint: string;
  repairHint: string;
  actions: DepAction[];
  timeoutMs?: number;
};

const ROOT_PACKAGE_HINT: { repoRoot: string; value: Record<string, any> | null } = {
  repoRoot: "",
  value: null,
};
async function rootPackage(repoRoot: string): Promise<Record<string, any> | null> {
  if (ROOT_PACKAGE_HINT.repoRoot === repoRoot) return ROOT_PACKAGE_HINT.value;
  let value: Record<string, any> | null = null;
  try {
    value = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8")) as Record<string, any>;
  } catch {
    value = null;
  }
  ROOT_PACKAGE_HINT.repoRoot = repoRoot;
  ROOT_PACKAGE_HINT.value = value;
  return value;
}

const DEFINITIONS: Record<DepId, DepDefinition> = {
  colima_docker: {
    id: "colima_docker",
    layer: "core",
    workbenches: ["research", "curriculum", "creative", "engineering", "exploration"],
    repoUrl: "https://github.com/abiosoft/colima",
    pinnedRef: null,
    smokeCheckHint: "docker info --format '{{.ServerVersion}}'",
    repairHint: "macOS: colima start --profile reinlab；Linux: 启动 docker daemon",
    actions: ["recheck"],
  },
  supabase: {
    id: "supabase",
    layer: "core",
    workbenches: ["research", "curriculum", "creative", "engineering", "exploration"],
    repoUrl: "https://github.com/supabase/cli",
    pinnedRef: async (repoRoot) => {
      const pkg = await rootPackage(repoRoot);
      const version = pkg?.devDependencies?.supabase;
      return typeof version === "string" && version.trim() ? version.trim() : null;
    },
    smokeCheckHint: "GET http://127.0.0.1:54321/auth/v1/health 或 supabase status --workdir infra -o json",
    repairHint: "supabase start --workdir infra",
    actions: ["recheck"],
  },
  account_image: {
    id: "account_image",
    layer: "core",
    workbenches: ["research", "curriculum", "creative", "engineering", "exploration"],
    repoUrl: null,
    pinnedRef: null,
    smokeCheckHint:
      "docker image inspect reinlab-account:local -f '{{index .Config.Labels \"reinlab.content\"}}'",
    repairHint: "在设置页点「重建镜像」或运行 pnpm local:up22",
    actions: ["recheck", "rebuild", "logs"],
  },
  node: {
    id: "node",
    layer: "core",
    workbenches: ["research", "curriculum", "creative", "engineering", "exploration"],
    repoUrl: "https://github.com/nodejs/node",
    pinnedRef: async (repoRoot) => {
      const pkg = await rootPackage(repoRoot);
      const range = pkg?.engines?.node;
      return typeof range === "string" && range.trim() ? range.trim() : "22.x";
    },
    smokeCheckHint: "node --version（根 package.json engines.node = 22.x）",
    repairHint: "使用 ~/.local/share/reinlab/toolchains/node-v22.* 或设置 REINLAB_NODE_BIN",
    actions: ["recheck"],
  },
  gateway: {
    id: "gateway",
    layer: "gateway",
    workbenches: ["research", "curriculum", "creative", "engineering", "exploration"],
    repoUrl: null,
    pinnedRef: null,
    smokeCheckHint: "GET /v1/settings/gateway/status",
    repairHint: "检查宿主数据库连接与 REINLAB_SECRETS_KEY 配置",
    actions: ["recheck"],
  },
  magpie_external: {
    id: "magpie_external",
    layer: "gateway",
    workbenches: ["research", "curriculum", "creative", "engineering"],
    repoUrl: null,
    pinnedRef: null,
    smokeCheckHint: "GET http://127.0.0.1:3425/v1/models",
    repairHint: "启动本机 Magpie 桌面网关，或设置 REINLAB_MAGPIE_BASE_URL；服务器可设 REINLAB_DISABLE_MAGPIE=1",
    actions: ["recheck"],
  },
  mcp_research: {
    id: "mcp_research",
    layer: "gateway",
    workbenches: ["research"],
    repoUrl: null,
    pinnedRef: null,
    smokeCheckHint: "node tooling/mcp-research/server.mjs（stdio JSON-RPC ping）",
    repairHint: "确认 tooling/mcp-research/server.mjs 存在并在集成面板复制 MCP 配置",
    actions: ["recheck"],
  },
  openmaic: {
    id: "openmaic",
    layer: "oss_engines",
    workbenches: ["curriculum"],
    repoUrl: "https://github.com/THU-MAIC/OpenMAIC",
    pinnedRef: null,
    smokeCheckHint: "GET http://127.0.0.1:3000/api/reinlab/health",
    repairHint: "bash tooling/local/openmaic-up.sh（检查 REINLAB_OPENMAIC_DIR 与 PG16）",
    actions: ["recheck", "start", "stop", "restart", "logs"],
    timeoutMs: 12_000,
  },
  kimodo: {
    id: "kimodo",
    layer: "oss_engines",
    workbenches: ["creative"],
    repoUrl: "https://github.com/localai-org/kimodo.cpp",
    pinnedRef: null,
    smokeCheckHint: "kimodo runner status / 生成一段短动作（vault.test.ts）",
    repairHint: "将 kimodo.cpp 收纳到 ~/.local/share/reinlab/vendor/kimodo.cpp 并构建 build/release/kmd-generate",
    actions: ["recheck", "stop"],
    timeoutMs: 12_000,
  },
  mesh2motion: {
    id: "mesh2motion",
    layer: "oss_engines",
    workbenches: ["creative"],
    repoUrl: "https://github.com/Mesh2Motion/mesh2motion-app",
    pinnedRef: MESH2MOTION_COMMIT,
    smokeCheckHint: "GET /v1/creative/mesh2motion/catalog",
    repairHint: "打开公共资产库或请求 /v1/creative/mesh2motion/catalog 按需缓存清单与动作文件",
    actions: ["recheck"],
  },
  cv_venv: {
    id: "cv_venv",
    layer: "oss_engines",
    workbenches: ["creative"],
    repoUrl: null,
    pinnedRef: null,
    smokeCheckHint: "<cv-venv>/bin/python3 -c 'import cv2; print(cv2.__version__)'",
    repairHint: "重建 ~/.local/share/reinlab/cv-venv 并安装 opencv-python-headless",
    actions: ["recheck"],
  },
  blender: {
    id: "blender",
    layer: "oss_engines",
    workbenches: ["creative"],
    repoUrl: "https://www.blender.org/",
    pinnedRef: null,
    smokeCheckHint: "blender --version / probeBlender(true)",
    repairHint: "安装 Blender 或设置 REINLAB_BLENDER_BIN 指向可执行文件",
    actions: ["recheck"],
    timeoutMs: 40_000,
  },
  chrome_cdp: {
    id: "chrome_cdp",
    layer: "sensing",
    workbenches: ["research", "exploration", "curriculum"],
    repoUrl: "https://www.google.com/chrome/",
    pinnedRef: null,
    smokeCheckHint: "GET http://127.0.0.1:9223/json/version；opencli doctor",
    repairHint: "bash tooling/local/chrome-cdp.sh 或设置 REINLAB_CHROME_BIN",
    actions: ["recheck", "start", "stop", "restart"],
  },
  ffmpeg: {
    id: "ffmpeg",
    layer: "sensing",
    workbenches: ["creative", "research", "curriculum"],
    repoUrl: "https://ffmpeg.org/",
    pinnedRef: null,
    smokeCheckHint: "ffmpeg -version && ffprobe -version",
    repairHint: "安装 ffmpeg/ffprobe 或设置 REINLAB_FFMPEG",
    actions: ["recheck"],
  },
  yt_dlp: {
    id: "yt_dlp",
    layer: "sensing",
    workbenches: ["creative", "research"],
    repoUrl: "https://github.com/yt-dlp/yt-dlp",
    pinnedRef: null,
    smokeCheckHint: "yt-dlp --version",
    repairHint: "安装 yt-dlp 或设置 REINLAB_YTDLP",
    actions: ["recheck"],
  },
  gallery_dl: {
    id: "gallery_dl",
    layer: "sensing",
    workbenches: ["research", "exploration"],
    repoUrl: "https://github.com/mikf/gallery-dl",
    pinnedRef: null,
    smokeCheckHint: "gallery-dl --version",
    repairHint: "安装 gallery-dl 或设置 REINLAB_GALLERY_DL",
    actions: ["recheck"],
  },
  pdftotext: {
    id: "pdftotext",
    layer: "sensing",
    workbenches: ["research", "curriculum", "exploration"],
    repoUrl: "https://gitlab.freedesktop.org/poppler/poppler",
    pinnedRef: null,
    smokeCheckHint: "pdftotext -v",
    repairHint: "安装 poppler（pdftotext）或设置 REINLAB_PDFTOTEXT",
    actions: ["recheck"],
  },
};

export const DEP_DEFINITIONS: readonly DepDefinition[] = DEP_IDS.map((id) => DEFINITIONS[id]);

// ── 探针上下文与结果 ───────────────────────────────────────────────

export type ProbeResult = {
  status: DepStatus;
  detectedVersion: string | null;
  resolvedPath: string | null;
  detail: string | null;
  bytes?: number | null;
  checkedAt?: number;
  meta?: Record<string, unknown>;
};

export type ProbeContext = {
  id: DepId;
  home: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  repoRoot: string;
  fetch: typeof fetch;
  runCommand: CommandRunner;
  now: () => number;
  force: boolean;
  account?: string;
  resolved: ResolvedDep;
  config: DepConfig;
  stateRoot: string;
};

export type RegistryOptions = {
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  repoRoot?: string;
  db?: Database;
  settings?: SettingsDeps;
  gateway?: { fetch?: typeof fetch; now?: () => Date | number; home?: string };
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  concurrency?: number;
  cacheTtlMs?: number;
  probes?: Partial<
    Record<DepId, (ctx: ProbeContext) => Promise<Partial<ProbeResult>> | Partial<ProbeResult>>
  >;
  runCommand?: CommandRunner;
  openmaicHealth?: (baseUrl: string) => Promise<boolean>;
  kimodoStatus?: () => Promise<{
    availableSkeletons: string[];
    worker: string;
    activeSkeleton: string | null;
    reasons: Record<string, string>;
  }>;
  linkReaderStatus?: () => Promise<LinkReaderStatus>;
  magpieDiscover?: typeof discoverMagpieProvider;
  gatewayStatus?: (account: string | undefined) => Promise<GatewayStatus | null>;
  stopKimodo?: () => Promise<void>;
  onConfigChanged?: (id: DepId) => Promise<void> | void;
};

const DEFAULT_CACHE_TTL_MS = 30_000;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_PROBE_TIMEOUT_MS = 10_000;

const firstLine = (text: string): string =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? "";

const truncate = (text: string, max = 300): string =>
  text.replace(/\s+/g, " ").trim().slice(0, max);

const disabledResult = (): ProbeResult => ({
  status: "stopped",
  detectedVersion: null,
  resolvedPath: null,
  detail: "已在 deps.json 中停用。",
});

const missingExplicit = (resolved: ResolvedDep): ProbeResult => ({
  status: "missing",
  detectedVersion: null,
  resolvedPath: resolved.path,
  detail: `显式配置的路径不存在：${resolved.path}`,
});

async function pathExists(path: string, mode: "dir" | "file" | "any" = "any"): Promise<boolean> {
  try {
    const info = await stat(path);
    if (mode === "dir") return info.isDirectory();
    if (mode === "file") return info.isFile();
    return true;
  } catch {
    return false;
  }
}

async function readJson(file: string): Promise<Record<string, any> | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, any>)
      : null;
  } catch {
    return null;
  }
}

async function readGitHead(dir: string): Promise<string | null> {
  try {
    let gitDir = join(dir, ".git");
    const gitInfo = await lstat(gitDir);
    if (gitInfo.isFile()) {
      const text = await readFile(gitDir, "utf8");
      const match = /^gitdir:\s*(.+)$/m.exec(text);
      if (!match) return null;
      gitDir = resolve(dir, match[1]!.trim());
    }
    const head = (await readFile(join(gitDir, "HEAD"), "utf8")).trim();
    if (/^[0-9a-f]{40}$/i.test(head)) return head.slice(0, 12);
    if (head.startsWith("ref:")) {
      const ref = head.slice(4).trim();
      try {
        const hash = (await readFile(join(gitDir, ...ref.split("/")), "utf8")).trim();
        if (/^[0-9a-f]{40}$/i.test(hash)) return hash.slice(0, 12);
      } catch {
        /* packed-refs */
      }
      try {
        const packed = await readFile(join(gitDir, "packed-refs"), "utf8");
        for (const line of packed.split(/\r?\n/)) {
          if (!line || line.startsWith("#") || line.startsWith("^")) continue;
          const [hash, name] = line.trim().split(/\s+/);
          if (name === ref && hash && /^[0-9a-f]{40}$/i.test(hash)) return hash.slice(0, 12);
        }
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* not a git repo */
  }
  return null;
}

async function packageVersion(dir: string): Promise<string | null> {
  const pkg = await readJson(join(dir, "package.json"));
  return typeof pkg?.version === "string" && pkg.version.trim() ? pkg.version.trim() : null;
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolveHash, rejectHash) => {
    const stream = createReadStream(file);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", (error) => rejectHash(error));
    stream.on("end", () => resolveHash());
  });
  return hash.digest("hex");
}

async function verifySidecarDigests(files: string[]): Promise<string[]> {
  const mismatches: string[] = [];
  for (const file of files) {
    let expected: string | null = null;
    for (const sidecar of [`${file}.sha256`, `${file}.sha256sum`]) {
      try {
        const info = await lstat(sidecar);
        if (!info.isFile() || info.isSymbolicLink()) continue;
        const raw = await readFile(sidecar, "utf8");
        const match = /([0-9a-f]{64})/i.exec(raw);
        if (match) {
          expected = match[1]!.toLowerCase();
          break;
        }
      } catch {
        /* no sidecar */
      }
    }
    if (!expected) continue;
    try {
      const actual = await sha256File(file);
      if (actual !== expected) mismatches.push(file.split("/").pop() ?? file);
    } catch {
      mismatches.push(file.split("/").pop() ?? file);
    }
  }
  return mismatches;
}

export const ACCOUNT_IMAGE_INPUTS = [
  "infra/account/Dockerfile",
  "services/control/src/kernel/dsh/shim.mjs",
  "plugins/reinlab-read-plugin/index.js",
  "plugins/reinlab-read-plugin/restrict.patch.yml",
  "plugins/reinlab-read-plugin/container.patch.yml",
  "plugins/reinlab-swarm-plugin/index.js",
  "plugins/reinlab-creative-plugin/index.js",
];

/** 与 tooling/local/up.ts 的 reinlab.content 完全一致的哈希算法。 */
export async function accountImageContentKey(repoRoot: string): Promise<string> {
  const hash = createHash("sha256");
  for (const file of ACCOUNT_IMAGE_INPUTS) {
    hash.update(file);
    hash.update(await readFile(resolve(repoRoot, file)));
  }
  return hash.digest("hex").slice(0, 16);
}

// ── 各组件默认探针 ─────────────────────────────────────────────────

type ProbeImpl = (ctx: ProbeContext) => Promise<Omit<ProbeResult, "checkedAt">>;

const PROBES: Record<DepId, ProbeImpl> = {
  async colima_docker(ctx) {
    if (!ctx.resolved.enabled) return disabledResult();
    const dockerBin = ctx.resolved.path ?? "docker";
    const info = await ctx.runCommand(dockerBin, ["info", "--format", "{{.ServerVersion}}"], {
      timeoutMs: 5000,
      env: commandEnv(ctx),
    });
    if (info.code !== 0) {
      if (!ctx.resolved.path && info.code === 127)
        return {
          status: "missing",
          detectedVersion: null,
          resolvedPath: null,
          detail: "未找到 docker 可执行文件。",
        };
      return {
        status: "stopped",
        detectedVersion: null,
        resolvedPath: ctx.resolved.path,
        detail: `Docker 未运行或不可用：${truncate(info.stderr || info.stdout || `exit ${info.code}`, 160)}`,
      };
    }
    const version = truncate(firstLine(info.stdout), 80) || null;
    if (ctx.platform === "darwin") {
      const colimaBin =
        ctx.env.REINLAB_COLIMA_BIN?.trim() ||
        (await findInPath("colima", { env: ctx.env })) ||
        ((await pathExists("/opt/homebrew/bin/colima")) ? "/opt/homebrew/bin/colima" : null);
      if (colimaBin) {
        const status = await ctx.runCommand(colimaBin, ["status", "--profile", "reinlab"], {
          timeoutMs: 4000,
          env: commandEnv(ctx),
        });
        if (status.code !== 0)
          return {
            status: "degraded",
            detectedVersion: version,
            resolvedPath: ctx.resolved.path ?? dockerBin,
            detail: "Docker 可用，但 colima reinlab profile 未运行。",
          };
      }
    }
    return {
      status: "ready",
      detectedVersion: version,
      resolvedPath: ctx.resolved.path ?? dockerBin,
      detail:
        ctx.platform === "linux"
          ? `Docker 直查就绪（Linux 不依赖 Colima）：${version ?? "unknown"}`
          : `Docker 就绪${version ? `（${version}）` : ""}，colima reinlab profile 已检查。`,
    };
  },

  async supabase(ctx) {
    if (!ctx.resolved.enabled) return disabledResult();
    if (!ctx.resolved.path || !(await pathExists(ctx.resolved.path, "dir")))
      return {
        status: "missing",
        detectedVersion: null,
        resolvedPath: ctx.resolved.path,
        detail: "未找到 Supabase Local 工作目录（infra/）。",
      };
    const workdir = ctx.resolved.path;
    const expectedApi = ctx.resolved.port ?? 54321;
    const cli =
      (await pathExists(join(ctx.repoRoot, "node_modules/.bin/supabase"))) &&
      join(ctx.repoRoot, "node_modules/.bin/supabase");
    const supabaseBin = cli || (await findInPath("supabase", { env: ctx.env }));
    if (supabaseBin) {
      const result = await ctx.runCommand(supabaseBin, ["status", "--workdir", workdir, "-o", "json"], {
        timeoutMs: 7000,
        env: commandEnv(ctx),
      });
      if (result.code === 0) {
        try {
          const payload = JSON.parse(result.stdout) as Record<string, unknown>;
          const apiUrl = typeof payload.API_URL === "string" ? payload.API_URL : "";
          const dbUrl = typeof payload.DB_URL === "string" ? payload.DB_URL : "";
          const apiPort = Number(new URL(apiUrl).port);
          const dbPort = Number(new URL(dbUrl).port);
          if (!Number.isInteger(apiPort) || !Number.isInteger(dbPort))
            throw new Error("bad ports");
          const mismatch = apiPort !== expectedApi;
          return {
            status: mismatch ? "degraded" : "ready",
            detectedVersion: null,
            resolvedPath: workdir,
            detail: `Supabase API :${apiPort} · DB :${dbPort}${mismatch ? `（期望 API :${expectedApi}）` : ""}`,
            meta: { apiPort, dbPort },
          };
        } catch {
          /* fallthrough to HTTP health */
        }
      }
    }
    let healthy = false;
    try {
      const response = await ctx.fetch(`http://127.0.0.1:${expectedApi}/auth/v1/health`, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(1800),
      });
      healthy = response.ok;
      await response.body?.cancel().catch(() => undefined);
    } catch {
      healthy = false;
    }
    return {
      status: healthy ? "ready" : "stopped",
      detectedVersion: null,
      resolvedPath: workdir,
      detail: healthy
        ? `Supabase Local 健康检查通过（:${expectedApi}）`
        : "Supabase Local 未启动（可运行 supabase start --workdir infra）。",
    };
  },

  async account_image(ctx) {
    if (!ctx.resolved.enabled) return disabledResult();
    if (!ctx.resolved.path) {
      /* account_image 无路径配置 */
    }
    let expected: string;
    try {
      expected = await accountImageContentKey(ctx.repoRoot);
    } catch {
      return {
        status: "degraded",
        detectedVersion: null,
        resolvedPath: null,
        detail: "无法计算账户镜像内容哈希（仓库输入文件缺失）。",
      };
    }
    const docker = (await resolveDependency("colima_docker", depsOptionsOf(ctx))).path ?? "docker";
    const inspect = await ctx.runCommand(
      docker,
      ["image", "inspect", "-f", '{{index .Config.Labels "reinlab.content"}}', "reinlab-account:local"],
      { timeoutMs: 6000, env: commandEnv(ctx) },
    );
    if (inspect.code !== 0) {
      return {
        status: "missing",
        detectedVersion: null,
        resolvedPath: "reinlab-account:local",
        detail: "未找到 reinlab-account:local 镜像（或 Docker 不可用）。",
        meta: { expectedContent: expected },
      };
    }
    const actual = truncate(firstLine(inspect.stdout), 80);
    if (actual !== expected) {
      return {
        status: "degraded",
        detectedVersion: actual || null,
        resolvedPath: "reinlab-account:local",
        detail: `镜像内容哈希与源码不一致（镜像 ${actual || "无标签"}，期望 ${expected}），需要重建。`,
        meta: { expectedContent: expected, actualContent: actual || null },
      };
    }
    return {
      status: "ready",
      detectedVersion: actual.slice(0, 12),
      resolvedPath: "reinlab-account:local",
      detail: `镜像内容哈希与源码一致（${expected}）。`,
      meta: { expectedContent: expected, actualContent: actual },
    };
  },

  async node(ctx) {
    if (!ctx.resolved.enabled) return disabledResult();
    if (!ctx.resolved.path)
      return {
        status: "missing",
        detectedVersion: null,
        resolvedPath: null,
        detail: "未找到 Node 22 工具链。",
      };
    const bin = ctx.resolved.path;
    const result = await ctx.runCommand(bin, ["--version"], { timeoutMs: 3000, env: commandEnv(ctx) });
    if (result.code !== 0)
      return {
        status: "degraded",
        detectedVersion: null,
        resolvedPath: bin,
        detail: `Node 探针失败：${truncate(result.stderr || result.stdout || `exit ${result.code}`, 160)}`,
      };
    const version = truncate(firstLine(result.stdout), 80) || null;
    const pkg = await rootPackage(ctx.repoRoot);
    const expectedRange =
      typeof pkg?.engines?.node === "string" && pkg.engines.node.trim() ? pkg.engines.node.trim() : "22.x";
    const major = /^v?(\d+)\./.exec(version ?? "")?.[1];
    const expectedMajor = /^(\d+)/.exec(expectedRange)?.[1];
    const ok = major === "22" || (expectedMajor && major === expectedMajor);
    return {
      status: ok ? "ready" : "degraded",
      detectedVersion: version,
      resolvedPath: bin,
      detail: ok
        ? `Node ${version} 符合基线 ${expectedRange}。`
        : `Node ${version ?? "unknown"} 不符合基线 ${expectedRange}。`,
    };
  },

  async gateway(ctx) {
    if (!ctx.resolved.enabled) return disabledResult();
    try {
      const status =
        ctx.id === "gateway" && stateRegistryHooks.gatewayStatus
          ? await stateRegistryHooks.gatewayStatus(ctx.account)
          : undefined;
      const resolved =
        status ??
        (ctx.account && stateRegistryHooks.db && stateRegistryHooks.settings
          ? await getGatewayStatus(
              {
                db: stateRegistryHooks.db,
                settings: stateRegistryHooks.settings,
                home: ctx.home,
                ...(stateRegistryHooks.gatewayFetch ? { fetch: stateRegistryHooks.gatewayFetch } : {}),
                ...(stateRegistryHooks.gatewayNow ? { now: stateRegistryHooks.gatewayNow } : {}),
              },
              ctx.account,
            )
          : null);
      if (resolved) {
        const enabled = resolved.providers.filter((provider) => provider.enabled).length;
        return {
          status: "ready",
          detectedVersion: "builtin",
          resolvedPath: null,
          detail: `内置轻量模型网关运行中（${resolved.providers.length} 个供应商，${enabled} 个启用）。`,
        };
      }
      return {
        status: "ready",
        detectedVersion: "builtin",
        resolvedPath: null,
        detail: "内置轻量模型网关已装配（未绑定账户上下文）。",
      };
    } catch {
      return {
        status: "degraded",
        detectedVersion: "builtin",
        resolvedPath: null,
        detail: "内置轻量模型网关已装配，但读取账户供应商状态失败。",
      };
    }
  },

  async magpie_external(ctx) {
    if (!ctx.resolved.enabled) return disabledResult();
    if (ctx.env.REINLAB_DISABLE_MAGPIE === "1")
      return {
        status: "not_applicable",
        detectedVersion: null,
        resolvedPath: null,
        detail: "外置 Magpie 已通过 REINLAB_DISABLE_MAGPIE=1 禁用，内置网关独立运行。",
      };
    if (ctx.platform !== "darwin")
      return {
        status: "not_applicable",
        detectedVersion: null,
        resolvedPath: null,
        detail: "无桌面环境（非 macOS），外置 Magpie 桌面网关不适用。",
      };
    const explicitPort = ctx.config.port !== undefined || Boolean(ctx.env.REINLAB_MAGPIE_PORT?.trim());
    const baseURL = explicitPort
      ? `http://127.0.0.1:${ctx.resolved.port ?? 3425}`
      : ctx.env.REINLAB_MAGPIE_BASE_URL?.trim() || null;
    const discover = stateRegistryHooks.magpieDiscover ?? discoverMagpieProvider;
    let provider = null;
    try {
      provider = await discover({
        ...(baseURL ? { baseURL } : {}),
        home: ctx.home,
        fetch: ctx.fetch,
        force: ctx.force,
      });
    } catch {
      provider = null;
    }
    if (provider) {
      return {
        status: "ready",
        detectedVersion: `${provider.models.length} models`,
        resolvedPath: provider.baseURL,
        detail: `外置 Magpie 已连接（${provider.models.length} 个模型）。`,
      };
    }
    const gatewayFile = join(ctx.home, ".config/magpie/gateway.json");
    const configured = await pathExists(gatewayFile, "file");
    return {
      status: configured ? "stopped" : "missing",
      detectedVersion: null,
      resolvedPath: null,
      detail: configured
        ? "已发现 ~/.config/magpie/gateway.json，但本机 Magpie 网关未响应 /v1/models。"
        : "未发现外置 Magpie 网关配置。",
    };
  },

  async mcp_research(ctx) {
    if (!ctx.resolved.enabled) return disabledResult();
    const server = ctx.resolved.path;
    if (!server || !(await pathExists(server, "file")))
      return {
        status: "missing",
        detectedVersion: null,
        resolvedPath: server,
        detail: "缺少 tooling/mcp-research/server.mjs。",
      };
    let version: string | null = null;
    try {
      const text = await readFile(server, "utf8");
      const match = /const\s+VERSION\s*=\s*["']([^"']+)["']/.exec(text);
      if (match) version = match[1]!;
    } catch {
      /* ignore */
    }
    const accountFile = join(ctx.home, ".local/state/reinlab/mcp-research-account.env");
    const initialized = await pathExists(accountFile, "file");
    return {
      status: initialized ? "ready" : "degraded",
      detectedVersion: version,
      resolvedPath: server,
      detail: initialized
        ? "MCP 服务入口与专属账号文件就绪。"
        : "MCP 服务入口就绪；专属账号尚未初始化（首次启动自动创建，也可在 local.env 配 REINLAB_MCP_EMAIL/PASSWORD）。",
    };
  },

  async openmaic(ctx) {
    if (!ctx.resolved.enabled) return disabledResult();
    const dir = ctx.resolved.path;
    if (!dir || !(await pathExists(dir, "dir")))
      return {
        status: "missing",
        detectedVersion: null,
        resolvedPath: dir,
        detail: "未找到 OpenMAIC 目录（可收纳到 ~/.local/share/reinlab/vendor/OpenMAIC）。",
      };
    const port = ctx.resolved.port ?? 3000;
    const baseUrl = `http://127.0.0.1:${port}`;
    let healthy = false;
    try {
      if (stateRegistryHooks.openmaicHealth) {
        healthy = await stateRegistryHooks.openmaicHealth(baseUrl);
      } else {
        const service = createOpenmaicService({
          store: {} as never,
          baseUrl,
          background: false,
          fetch: async (url, init) => {
            const response = await ctx.fetch(url, {
              ...init,
              signal: AbortSignal.timeout(2500),
              redirect: "error",
            });
            return { ok: response.ok, status: response.status, text: () => response.text() };
          },
        });
        healthy = await service.health();
      }
    } catch {
      healthy = false;
    }
    const pgPort = Number(ctx.env.REINLAB_OPENMAIC_PG_PORT) || 55433;
    const pgBin = resolvePg16Bin(depsOptionsOf(ctx));
    const pgIsReady = pgBin
      ? join(pgBin, "pg_isready")
      : await findInPath("pg_isready", { env: ctx.env });
    let pgReady = false;
    if (pgIsReady) {
      const pg = await ctx.runCommand(pgIsReady, ["-h", "127.0.0.1", "-p", String(pgPort)], {
        timeoutMs: 2500,
        env: commandEnv(ctx),
      });
      pgReady = pg.code === 0;
    }
    const version = (await packageVersion(dir)) ?? (await readGitHead(dir));
    const status: DepStatus = healthy && pgReady ? "ready" : healthy || pgReady ? "degraded" : "stopped";
    return {
      status,
      detectedVersion: version,
      resolvedPath: dir,
      detail: healthy
        ? pgReady
          ? `OpenMAIC Next :${port} 与 PG16 :${pgPort} 均就绪。`
          : `OpenMAIC Next :${port} 已响应，但 PG16 :${pgPort} 未就绪。`
        : pgReady
          ? `PG16 :${pgPort} 就绪，OpenMAIC Next :${port} 未启动。`
          : `OpenMAIC 未启动（Next :${port} 无响应，PG16 :${pgPort} 未就绪）。`,
      meta: { healthy, pgReady, port, pgPort },
    };
  },

  async kimodo(ctx) {
    if (!ctx.resolved.enabled) return disabledResult();
    const dir = ctx.resolved.path;
    if (!dir || !(await pathExists(dir, "dir")))
      return {
        status: "missing",
        detectedVersion: null,
        resolvedPath: dir,
        detail: "未找到 kimodo.cpp 目录（可收纳到 ~/.local/share/reinlab/vendor/kimodo.cpp）。",
      };
    let status;
    try {
      status = stateRegistryHooks.kimodoStatus
        ? await stateRegistryHooks.kimodoStatus()
        : await sharedKimodoRunner().status();
    } catch {
      return {
        status: "degraded",
        detectedVersion: null,
        resolvedPath: dir,
        detail: "Kimodo 探针失败。",
      };
    }
    const skeletons = status.availableSkeletons ?? [];
    const reasons = status.reasons ?? {};
    const bin = join(dir, "build/release/kmd-generate");
    const version = await readGitHead(dir);
    const ggufFiles = [
      join(dir, "Llama-3-Kimodo-Q4_K.gguf"),
      join(dir, "tokenizer.gguf"),
      join(dir, "models/kimodo-soma-rp-v1.1-f32.gguf"),
      join(dir, "models/kimodo-g1-rp-v1-f32.gguf"),
    ];
    const mismatches = await verifySidecarDigests(ggufFiles);
    if (mismatches.length)
      return {
        status: "degraded",
        detectedVersion: version,
        resolvedPath: dir,
        detail: `GGUF 摘要校验失败：${mismatches.join("、")}。`,
      };
    if (skeletons.includes("soma") && skeletons.includes("g1"))
      return {
        status: "ready",
        detectedVersion: version,
        resolvedPath: dir,
        detail: `Kimodo 就绪（worker ${status.worker}，soma/g1 权重与二进制可用）。`,
        meta: { worker: status.worker, skeletons },
      };
    const missingReasons = Object.values(reasons).filter(Boolean).join("；");
    return {
      status: "degraded",
      detectedVersion: version,
      resolvedPath: dir,
      detail: truncate(
        `Kimodo 缺少可用骨架（已有 ${skeletons.join("、") || "无"}）：${missingReasons || `检查 ${bin} 与 GGUF 权重`}`,
        260,
      ),
      meta: { worker: status.worker, skeletons },
    };
  },

  async mesh2motion(ctx) {
    if (!ctx.resolved.enabled) return disabledResult();
    const cacheRoot = ctx.resolved.path;
    if (!cacheRoot || !(await pathExists(cacheRoot, "dir")))
      return {
        status: "missing",
        detectedVersion: null,
        resolvedPath: cacheRoot,
        detail: "Mesh2Motion 本地缓存目录不存在。",
      };
    const manifestPath = join(cacheRoot, "manifest.json");
    if (!(await pathExists(manifestPath, "file")))
      return {
        status: "missing",
        detectedVersion: null,
        resolvedPath: cacheRoot,
        detail: "Mesh2Motion 清单尚未缓存（首次访问 /v1/creative/mesh2motion/catalog 会按需拉取）。",
      };
    const manifest = await readJson(manifestPath);
    if (!manifest || typeof manifest.rigs !== "object" || !manifest.rigs)
      return {
        status: "degraded",
        detectedVersion: null,
        resolvedPath: cacheRoot,
        detail: "Mesh2Motion manifest.json 损坏或结构不符。",
      };
    let clips = 0;
    let expectedFiles = 0;
    let presentFiles = 0;
    for (const rig of ["human", "dragon"]) {
      const entry = manifest.rigs?.[rig];
      if (!entry || typeof entry !== "object") continue;
      const files: string[] = [];
      if (typeof entry.model?.file === "string") files.push(entry.model.file);
      if (typeof entry.skeleton?.file === "string") files.push(entry.skeleton.file);
      if (Array.isArray(entry.animations)) {
        clips += entry.animations.length;
        for (const anim of entry.animations)
          if (typeof anim?.file === "string") files.push(anim.file);
      }
      for (const file of files) {
        if (!/^(human|dragon)\/(model|skeleton)\.glb$|^(human|dragon)\/animations\/[A-Za-z0-9._-]+\.glb$/.test(file))
          continue;
        expectedFiles += 1;
        if (await pathExists(join(cacheRoot, ...file.split("/")), "file")) presentFiles += 1;
      }
    }
    const version =
      typeof manifest.commit === "string"
        ? manifest.commit.slice(0, 12)
        : typeof manifest.version === "string"
          ? manifest.version.slice(0, 24)
          : null;
    return {
      status: expectedFiles > 0 && presentFiles >= 2 ? "ready" : "degraded",
      detectedVersion: version,
      resolvedPath: cacheRoot,
      detail: `清单已缓存（${clips} 个动作，本地文件 ${presentFiles}/${expectedFiles}；未缓存文件按需下载）。`,
      meta: { clips, presentFiles, expectedFiles },
    };
  },

  async cv_venv(ctx) {
    if (!ctx.resolved.enabled) return disabledResult();
    const root = ctx.resolved.path;
    if (!root || !(await pathExists(root, "dir")))
      return {
        status: "missing",
        detectedVersion: null,
        resolvedPath: root,
        detail: "未找到 cv-venv 虚拟环境。",
      };
    const pythonCandidates = [
      ctx.env.VAULT_CV_PYTHON?.trim() || "",
      join(root, "bin/python3"),
      join(root, "bin/python"),
    ].filter(Boolean);
    let python = pythonCandidates[0] ?? "";
    for (const candidate of pythonCandidates) {
      if (await pathExists(candidate, "file")) {
        python = candidate;
        break;
      }
    }
    const result = await ctx.runCommand(
      python,
      ["-c", "import sys, cv2; print(sys.version.split()[0], cv2.__version__)"],
      { timeoutMs: 6000, env: commandEnv(ctx) },
    );
    if (result.code !== 0)
      return {
        status: "degraded",
        detectedVersion: null,
        resolvedPath: pyRootOf(python, root),
        detail: `CV 环境探针失败：${truncate(result.stderr || result.stdout || `exit ${result.code}`, 160)}`,
      };
    const parts = firstLine(result.stdout).split(/\s+/).filter(Boolean);
    return {
      status: "ready",
      detectedVersion: parts.length ? `Python ${parts[0]} · cv2 ${parts[1] ?? ""}`.trim() : null,
      resolvedPath: root,
      detail: `cv-venv 可用（Python ${parts[0] ?? "?"}，OpenCV ${parts[1] ?? "?"}）。`,
    };
  },

  async blender(ctx) {
    if (!ctx.resolved.enabled) return disabledResult();
    const { bin, status } = await probeBlender(ctx.force);
    if (bin && status.available)
      return {
        status: "ready",
        detectedVersion: status.version,
        resolvedPath: bin,
        detail: truncate(
          `Blender ${status.version ?? ""}（${status.backend}${status.engines.length ? `，${status.engines.join("/")}` : ""}）`,
          200,
        ),
      };
    return {
      status: status.binPath ? "degraded" : "missing",
      detectedVersion: status.version,
      resolvedPath: bin ?? status.binPath ?? ctx.resolved.path,
      detail: status.reason ? truncate(status.reason, 260) : "未检测到可用的 Blender。",
    };
  },

  async chrome_cdp(ctx) {
    if (!ctx.resolved.enabled) return disabledResult();
    const profile = ctx.resolved.path ?? join(ctx.home, ".local/state/reinlab/chrome-profile");
    const port = ctx.resolved.port ?? 9223;
    const linkStatus = stateRegistryHooks.linkReaderStatus
      ? await stateRegistryHooks.linkReaderStatus()
      : await detectLinkReaderStatus();
    let cdpReady = false;
    let browser: string | null = null;
    try {
      const response = await ctx.fetch(`http://127.0.0.1:${port}/json/version`, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(1200),
      });
      if (response.ok) {
        const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
        if (body && (typeof body.Browser === "string" || typeof body.webSocketDebuggerUrl === "string")) {
          cdpReady = true;
          if (typeof body.Browser === "string") browser = body.Browser;
        }
      }
    } catch {
      cdpReady = false;
    }
    const chromeBin = await resolveChromeBin(depsOptionsOf(ctx));
    const opencli = linkStatus.opencli;
    const opencliSummary = `opencli ${opencli.installed ? `已安装${opencli.version ? ` ${opencli.version}` : ""}${opencli.bridgeConnected ? "（Bridge 已连接）" : "（Bridge 未连接）"}` : "未安装"}`;
    const meta = {
      profile,
      port,
      opencli: {
        installed: opencli.installed,
        version: opencli.version,
        bridgeConnected: opencli.bridgeConnected,
        ...(opencli.hint ? { hint: opencli.hint } : {}),
      },
      endpoint: cdpReady ? `http://127.0.0.1:${port}` : null,
    };
    if (cdpReady) {
      return {
        status: "ready",
        detectedVersion: browser ?? opencli.version,
        resolvedPath: profile,
        detail: `Chrome CDP :${port} 就绪（${browser ?? "Browser 未知"}）；Profile ${profile}；${opencliSummary}。`,
        meta,
      };
    }
    if (ctx.platform !== "darwin" && !chromeBin?.exists) {
      return {
        status: "not_applicable",
        detectedVersion: null,
        resolvedPath: profile,
        detail: `无桌面环境且未安装 Chrome/Chromium（CDP :${port} 不适用）；${opencliSummary}。`,
        meta,
      };
    }
    return {
      status: chromeBin?.exists || ctx.platform === "darwin" ? "stopped" : "missing",
      detectedVersion: opencli.version,
      resolvedPath: profile,
      detail: `专用 Chrome CDP :${port} 未启动；Profile ${profile}；${opencliSummary}。`,
      meta,
    };
  },

  async ffmpeg(ctx) {
    if (!ctx.resolved.enabled) return disabledResult();
    const ffmpegBin = ctx.resolved.path;
    if (!ffmpegBin)
      return {
        status: "missing",
        detectedVersion: null,
        resolvedPath: null,
        detail: "未找到 ffmpeg。",
      };
    const ffprobeBin =
      (await pathExists(join(dirname(ffmpegBin), "ffprobe"), "file"))
        ? join(dirname(ffmpegBin), "ffprobe")
        : await findInPath("ffprobe", { env: ctx.env });
    const [ffmpeg, ffprobe] = await Promise.all([
      ctx.runCommand(ffmpegBin, ["-version"], { timeoutMs: 4000, env: commandEnv(ctx) }),
      ffprobeBin
        ? ctx.runCommand(ffprobeBin, ["-version"], { timeoutMs: 4000, env: commandEnv(ctx) })
        : Promise.resolve({ code: 127, stdout: "", stderr: "" }),
    ]);
    const versionMatch = /ffmpeg version\s+([^\s]+)/i.exec(ffmpeg.stdout || ffmpeg.stderr || "");
    const version = versionMatch?.[1] ?? (ffmpeg.code === 0 ? truncate(firstLine(ffmpeg.stdout), 80) : null);
    if (ffmpeg.code !== 0)
      return {
        status: "missing",
        detectedVersion: null,
        resolvedPath: ffmpegBin,
        detail: "ffmpeg 不可执行或版本探针失败。",
      };
    if (!ffprobeBin || ffprobe.code !== 0)
      return {
        status: "degraded",
        detectedVersion: version,
        resolvedPath: ffmpegBin,
        detail: `ffmpeg ${version ?? ""} 可用，但缺少可用的 ffprobe。`.trim(),
      };
    return {
      status: "ready",
      detectedVersion: version,
      resolvedPath: ffmpegBin,
      detail: `ffmpeg ${version ?? "unknown"} 与 ffprobe 均可用。`,
    };
  },

  async yt_dlp(ctx) {
    return versionProbe(ctx, ["--version"], /yt-dlp\s+([^\s]+)/i);
  },

  async gallery_dl(ctx) {
    return versionProbe(ctx, ["--version"], /gallery-dl\s+([^\s]+)/i);
  },

  async pdftotext(ctx) {
    if (!ctx.resolved.enabled) return disabledResult();
    const bin = ctx.resolved.path;
    if (!bin)
      return { status: "missing", detectedVersion: null, resolvedPath: null, detail: "未找到 pdftotext。" };
    const result = await ctx.runCommand(bin, ["-v"], { timeoutMs: 4000, env: commandEnv(ctx) });
    const output = `${result.stdout}\n${result.stderr}`;
    if (result.code !== 0 && !/pdftotext version/i.test(output))
      return {
        status: "degraded",
        detectedVersion: null,
        resolvedPath: bin,
        detail: `pdftotext 探针失败：${truncate(output || `exit ${result.code}`, 160)}`,
      };
    const match = /pdftotext version\s+([^\s]+)/i.exec(output);
    const version = match?.[1] ?? (truncate(firstLine(output), 80) || null);
    return {
      status: "ready",
      detectedVersion: version,
      resolvedPath: bin,
      detail: `pdftotext ${version ?? "unknown"} 可用。`,
    };
  },
};

async function versionProbe(
  ctx: ProbeContext,
  args: string[],
  pattern: RegExp,
): Promise<Omit<ProbeResult, "checkedAt">> {
  if (!ctx.resolved.enabled) return disabledResult();
  const bin = ctx.resolved.path;
  if (!bin)
    return { status: "missing", detectedVersion: null, resolvedPath: null, detail: `未找到 ${ctx.id}。` };
  const result = await ctx.runCommand(bin, args, { timeoutMs: 4000, env: commandEnv(ctx) });
  if (result.code !== 0)
    return {
      status: "degraded",
      detectedVersion: null,
      resolvedPath: bin,
      detail: `${ctx.id} 探针失败：${truncate(result.stderr || result.stdout || `exit ${result.code}`, 160)}`,
    };
  const output = `${result.stdout}\n${result.stderr}`;
  const match = pattern.exec(output);
  const version = match?.[1] ?? (truncate(firstLine(output), 80) || null);
  return {
    status: "ready",
    detectedVersion: version,
    resolvedPath: bin,
    detail: `${ctx.id} ${version ?? "unknown"} 可用。`,
  };
}

function pyRootOf(python: string, fallback: string): string {
  if (python.endsWith("/bin/python") || python.endsWith("/bin/python3"))
    return dirname(dirname(python));
  return fallback;
}

function depsOptionsOf(ctx: Pick<ProbeContext, "home" | "env" | "platform" | "repoRoot">): DepsConfigOptions {
  return {
    home: ctx.home,
    env: ctx.env,
    platform: ctx.platform,
    repoRoot: ctx.repoRoot,
  };
}

const COMMAND_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "DOCKER_HOST",
  "DOCKER_CONFIG",
  "REINLAB_VENDOR_ROOT",
  "REINLAB_NODE_BIN",
  "REINLAB_KIMODO_DIR",
  "REINLAB_OPENMAIC_DIR",
  "REINLAB_OPENMAIC_SUP",
  "REINLAB_OPENMAIC_PG_DATA",
  "REINLAB_OPENMAIC_PG_PORT",
  "OPENMAIC_APP",
  "REINLAB_PG16_BIN",
  "REINLAB_CHROME_BIN",
  "REINLAB_CHROME_CDP_PORT",
  "REINLAB_CHROME_PROFILE_DIR",
  "REINLAB_CHROME_CDP_URL",
  "REINLAB_FFMPEG",
  "REINLAB_YTDLP",
  "REINLAB_GALLERY_DL",
  "REINLAB_PDFTOTEXT",
  "REINLAB_BLENDER_BIN",
  "REINLAB_MAGPIE_PORT",
  "REINLAB_MAGPIE_BASE_URL",
  "REINLAB_DISABLE_MAGPIE",
  "REINLAB_COLIMA_BIN",
  "REINLAB_SUPABASE_WORKDIR",
  "REINLAB_SUPABASE_DIR",
  "REINLAB_SUPABASE_PORT",
  "REINLAB_LOCAL_STATE_DIR",
  "REINLAB_RUNTIME_CONFIG_FILE",
  "REINLAB_KERNEL_HOME",
  "REINLAB_CREATIVE_VAULT",
  "REINLAB_VAULT_MIRROR",
  "VAULT_CV_PYTHON",
  "COLIMA_HOME",
]);

function commandEnv(ctx: Pick<ProbeContext, "home" | "env">, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(ctx.env)) {
    if (typeof value === "string" && (COMMAND_ENV_KEYS.has(key) || key.startsWith("REINLAB_") || key.startsWith("DOCKER_")))
      env[key] = value;
  }
  const requiredPath = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
  env.PATH = env.PATH ? `${env.PATH}${delimiter}${requiredPath}` : requiredPath;
  env.HOME = ctx.home;
  env.TMPDIR ??= "/tmp";
  return { ...env, ...extra };
}

// 运行时钩子：避免把大量实例状态塞进 ctx（probe 可注入覆盖仍优先）。
const stateRegistryHooks: {
  db?: Database;
  settings?: SettingsDeps;
  gatewayFetch?: typeof fetch;
  gatewayNow?: (() => Date | number) | undefined;
  gatewayStatus?: (account: string | undefined) => Promise<GatewayStatus | null>;
  openmaicHealth?: (baseUrl: string) => Promise<boolean>;
  kimodoStatus?: RegistryOptions["kimodoStatus"];
  linkReaderStatus?: RegistryOptions["linkReaderStatus"];
  magpieDiscover?: RegistryOptions["magpieDiscover"];
} = {};

// ── 缓存 / 探针执行 ────────────────────────────────────────────────

type CacheEntry = { at: number; result: ProbeResult };

export type InspectResult = { dependency: Dependency; meta: Record<string, unknown> };

export class InfraRegistry {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<ProbeResult>>();
  private readonly actionQueues = new Map<DepId, Promise<unknown>>();
  private readonly builds = new Map<string, Promise<void>>();
  private readonly options: RegistryOptions;
  private readonly home: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly repoRoot: string;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly runCommand: CommandRunner;
  private readonly ttlMs: number;
  private readonly concurrency: number;
  private readonly timeoutMs: number;

  constructor(options: RegistryOptions = {}) {
    this.options = options;
    this.home = options.home ?? homedir();
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.repoRoot = options.repoRoot ?? REPO_ROOT;
    this.now = options.now ?? Date.now;
    this.fetchImpl = options.fetch ?? options.settings?.fetch ?? options.gateway?.fetch ?? globalThis.fetch;
    this.runCommand = options.runCommand ?? defaultCommandRunner;
    this.ttlMs =
      typeof options.cacheTtlMs === "number" && options.cacheTtlMs >= 0
        ? options.cacheTtlMs
        : DEFAULT_CACHE_TTL_MS;
    this.concurrency =
      typeof options.concurrency === "number" && options.concurrency > 0
        ? Math.floor(options.concurrency)
        : DEFAULT_CONCURRENCY;
    this.timeoutMs =
      typeof options.timeoutMs === "number" && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_PROBE_TIMEOUT_MS;
    stateRegistryHooks.db = options.db;
    stateRegistryHooks.settings = options.settings;
    stateRegistryHooks.gatewayFetch = options.gateway?.fetch ?? options.fetch;
    stateRegistryHooks.gatewayNow = options.gateway?.now;
    stateRegistryHooks.gatewayStatus = options.gatewayStatus;
    stateRegistryHooks.openmaicHealth = options.openmaicHealth;
    stateRegistryHooks.kimodoStatus = options.kimodoStatus;
    stateRegistryHooks.linkReaderStatus = options.linkReaderStatus;
    stateRegistryHooks.magpieDiscover = options.magpieDiscover;
  }

  private depsOptions(): DepsConfigOptions {
    return {
      home: this.home,
      env: this.env,
      platform: this.platform,
      repoRoot: this.repoRoot,
    };
  }

  private cacheKey(id: DepId, account?: string): string {
    return id === "gateway" ? `gateway:${account ?? ""}` : id;
  }

  clearCache(): void {
    this.cache.clear();
    this.inflight.clear();
  }

  private async runProbe(
    id: DepId,
    resolved: ResolvedDep,
    force: boolean,
    account?: string,
  ): Promise<ProbeResult> {
    const def = DEFINITIONS[id];
    const ctx: ProbeContext = {
      id,
      home: this.home,
      env: this.env,
      platform: this.platform,
      repoRoot: this.repoRoot,
      fetch: this.fetchImpl,
      runCommand: this.runCommand,
      now: this.now,
      force,
      ...(account ? { account } : {}),
      resolved,
      config: resolved.config,
      stateRoot: stateRootOf({
        home: this.home,
        env: this.env,
        platform: this.platform,
        repoRoot: this.repoRoot,
      }),
    };
    const timeoutMs = def.timeoutMs ?? this.timeoutMs;
    const work = (async (): Promise<Omit<ProbeResult, "checkedAt">> => {
      // 显式路径覆写不存在时如实报告缺失，不悄悄回落。
      if (resolved.explicit && !resolved.exists && resolved.path && id !== "magpie_external" && id !== "gateway") {
        return missingExplicit(resolved);
      }
      const override = this.options.probes?.[id];
      if (override) {
        const base: ProbeResult = {
          status: "missing",
          detectedVersion: null,
          resolvedPath: resolved.path,
          detail: null,
        };
        const value = await override(ctx);
        return { ...base, ...value };
      }
      return PROBES[id](ctx);
    })();
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        work,
        new Promise<Omit<ProbeResult, "checkedAt">>((resolveTimeout) => {
          timer = setTimeout(
            () =>
              resolveTimeout({
                status: "error",
                detectedVersion: null,
                resolvedPath: resolved.path,
                detail: `探测超时（>${timeoutMs} ms）。`,
              }),
            timeoutMs,
          );
          timer.unref?.();
        }),
      ]);
      const checkedAt = this.now();
      let bytes: number | null = null;
      const target = result.resolvedPath ?? resolved.path;
      if (target && isAbsolute(target) && (result.status === "ready" || result.status === "degraded" || result.status === "stopped")) {
        const st = await lstat(target).catch(() => null);
        if (st && !st.isSymbolicLink() && (st.isDirectory() || st.isFile())) {
          bytes = await measurePathBytes(target, { timeoutMs: 1200 }).catch(() => null);
        }
      }
      const buildingKey = `account-image:${ctx.stateRoot}`;
      const isBuilding = id === "account_image" && this.builds.has(buildingKey);
      return {
        ...result,
        detail: isBuilding
          ? "镜像正在后台重建中（约 1–3 分钟，点击「日志」查看实时进度）…"
          : result.detail
            ? truncate(result.detail, 400)
            : null,
        bytes,
        checkedAt,
      };
    } catch (error) {
      const checkedAt = this.now();
      return {
        status: "error",
        detectedVersion: null,
        resolvedPath: resolved.path,
        detail: truncate(`探针异常：${String((error as Error)?.message ?? error)}`, 260),
        bytes: null,
        checkedAt,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async getProbe(
    id: DepId,
    resolved: ResolvedDep,
    options: { force?: boolean; account?: string } = {},
  ): Promise<ProbeResult> {
    const key = this.cacheKey(id, options.account);
    const nowMs = this.now();
    if (!options.force) {
      const cached = this.cache.get(key);
      if (cached && nowMs - cached.at < this.ttlMs) return cached.result;
    }
    const running = this.inflight.get(key);
    if (running) return running;
    const promise = this.runProbe(id, resolved, Boolean(options.force), options.account)
      .then((result) => {
        this.cache.set(key, { at: this.now(), result });
        return result;
      })
      .finally(() => {
        if (this.inflight.get(key) === promise) this.inflight.delete(key);
      });
    this.inflight.set(key, promise);
    return promise;
  }

  private async resolveAll(config: DepsConfigFile): Promise<Record<DepId, ResolvedDep>> {
    const entries = await Promise.all(
      DEP_IDS.map(async (id) => {
        const resolved = await resolveDependency(id, { ...this.depsOptions(), config });
        return [id, resolved] as const;
      }),
    );
    return Object.fromEntries(entries) as Record<DepId, ResolvedDep>;
  }

  private async buildDependency(
    id: DepId,
    config: DepsConfigFile,
    resolved: ResolvedDep,
    probe: ProbeResult,
  ): Promise<Dependency> {
    const def = DEFINITIONS[id];
    const pinnedValue =
      typeof def.pinnedRef === "function" ? await def.pinnedRef(this.repoRoot) : def.pinnedRef;
    const entry: BaselineEntry = {
      id,
      repoUrl: def.repoUrl,
      pinnedRef: pinnedValue ?? null,
      detectedVersion: probe.detectedVersion ?? null,
      resolvedPath: probe.resolvedPath ?? resolved.path ?? null,
      status: probe.status,
      workbenches: [...def.workbenches],
      smokeCheckHint: def.smokeCheckHint,
    };
    const dependency: Dependency = {
      ...entry,
      layer: def.layer,
      checkedAt: new Date(probe.checkedAt ?? this.now()).toISOString(),
      bytes: probe.bytes ?? null,
      detail: probe.detail ?? null,
      repairHint: probe.status === "ready" || probe.status === "not_applicable" ? null : def.repairHint,
      actions: [...def.actions],
      config: { ...config.dependencies[id] },
    };
    return DependencySchema.parse(dependency);
  }

  private async mapLimit<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let index = 0;
    const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
      for (;;) {
        const current = index;
        index += 1;
        if (current >= items.length) return;
        results[current] = await work(items[current]!);
      }
    });
    await Promise.all(workers);
    return results;
  }

  async listDependencies(
    account?: string,
    options: { force?: boolean } = {},
  ): Promise<Dependency[]> {
    let config: DepsConfigFile;
    try {
      config = await readConfig(this.depsOptions());
    } catch (error) {
      throw toApiConfigError(error);
    }
    const resolvedById = await this.resolveAll(config);
    const dependencies = await this.mapLimit(DEP_IDS, this.concurrency, async (id) => {
      const resolved = resolvedById[id];
      const probe = await this.getProbe(id, resolved, {
        ...(options.force ? { force: true } : {}),
        ...(account ? { account } : {}),
      });
      return this.buildDependency(id, config, resolved, probe);
    });
    const sorted = [...dependencies].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return DependenciesSchema.parse({ dependencies: sorted }).dependencies;
  }

  /** 返回单个依赖与内部元数据（集成面板等复用同一短缓存）。 */
  async inspectDependency(
    id: DepId,
    account?: string,
    options: { force?: boolean } = {},
  ): Promise<InspectResult> {
    if (!isDepId(id)) throw new ApiFailure("DEPENDENCY_NOT_FOUND", 404, "没有这个依赖组件。");
    let config: DepsConfigFile;
    try {
      config = await readConfig(this.depsOptions());
    } catch (error) {
      throw toApiConfigError(error);
    }
    const resolved = await resolveDependency(id, { ...this.depsOptions(), config });
    const probe = await this.getProbe(id, resolved, {
      ...(options.force ? { force: true } : {}),
      ...(account ? { account } : {}),
    });
    const dependency = await this.buildDependency(id, config, resolved, probe);
    return { dependency, meta: probe.meta ?? {} };
  }

  async getDependency(
    id: DepId,
    account?: string,
    options: { force?: boolean } = {},
  ): Promise<Dependency> {
    return (await this.inspectDependency(id, account, options)).dependency;
  }

  async getBaseline(account?: string, options: { force?: boolean } = {}): Promise<InfraBaseline> {
    const dependencies = await this.listDependencies(account, options);
    const entries: BaselineEntry[] = [...dependencies]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((dep) => ({
        id: dep.id,
        repoUrl: dep.repoUrl,
        pinnedRef: dep.pinnedRef,
        detectedVersion: dep.detectedVersion,
        resolvedPath: dep.resolvedPath,
        status: dep.status,
        workbenches: dep.workbenches,
        smokeCheckHint: dep.smokeCheckHint,
      }));
    return InfraBaselineSchema.parse({
      schemaVersion: 1,
      generatedAt: new Date(this.now()).toISOString(),
      dependencies: entries,
    });
  }

  async updateConfig(
    id: DepId,
    input: DepConfig,
    account?: string,
  ): Promise<Dependency> {
    if (!isDepId(id)) throw new ApiFailure("DEPENDENCY_NOT_FOUND", 404, "没有这个依赖组件。");
    let normalized: DepConfig;
    try {
      normalized = normalizeDepConfig(id, input);
    } catch (error) {
      if (error instanceof DepsConfigError)
        throw new ApiFailure("INVALID_INPUT", 400, error.message);
      throw error;
    }
    let oldConfig: DepsConfigFile;
    try {
      oldConfig = await readConfig(this.depsOptions());
    } catch (error) {
      throw toApiConfigError(error);
    }
    const oldResolved = await resolveDependency(id, { ...this.depsOptions(), config: oldConfig });
    const proposedDependencies = { ...oldConfig.dependencies };
    if (Object.keys(normalized).length === 0) delete proposedDependencies[id];
    else proposedDependencies[id] = normalized;
    const newResolved = await resolveDependency(id, {
      ...this.depsOptions(),
      config: { version: 1, dependencies: proposedDependencies },
    });
    const pathOrPortChanged =
      oldResolved.path !== newResolved.path || oldResolved.port !== newResolved.port;
    if (
      pathOrPortChanged &&
      (id === "openmaic" || id === "chrome_cdp" || id === "supabase")
    ) {
      let running = false;
      try {
        const current = await this.getProbe(id, oldResolved, {
          ...(account ? { account } : {}),
        });
        running = current.status === "ready";
      } catch {
        running = false;
      }
      if (running)
        throw new ApiFailure(
          "DEPENDENCY_RUNNING",
          409,
          "服务正在运行，请先停止后再修改路径或端口。",
        );
    }
    try {
      await replaceConfig(id, normalized, this.depsOptions());
    } catch (error) {
      if (error instanceof DepsConfigError) {
        if (error.code === "DEPS_CONFIG_PATH_INVALID") throw new ApiFailure("INVALID_INPUT", 400, error.message);
        throw new ApiFailure("DEPS_CONFIG_INVALID", 409, error.message);
      }
      throw error;
    }
    this.clearCache();
    clearBlenderProbeCache();
    resetMesh2MotionCache();
    clearMagpieDiscoveryCache();
    await this.options.onConfigChanged?.(id);
    return this.getDependency(id, account, { force: true });
  }

  async getLogs(id: DepId, rawLines: number = 80): Promise<InfraLogs> {
    if (!isDepId(id)) throw new ApiFailure("DEPENDENCY_NOT_FOUND", 404, "没有这个依赖组件。");
    const lines = Number.isInteger(rawLines) ? Math.min(200, Math.max(1, rawLines)) : 80;
    const collected: string[] = [];
    if (id === "openmaic") {
      const sup = defaultOpenmaicStateDir(this.depsOptions());
      const dev = await readFileTail(join(sup, "openmaic-dev.log"), lines);
      const pg = await readFileTail(join(sup, "postgres.log"), lines);
      if (dev.length) collected.push("=== openmaic-dev.log ===", ...dev);
      if (pg.length) collected.push("=== postgres.log ===", ...pg);
      if (!collected.length) collected.push("（暂无 OpenMAIC 日志）");
      return InfraLogsSchema.parse({ id, lines: sanitizeLogLines(collected.slice(-lines)) });
    }
    if (id === "account_image") {
      const logFile = join(
        stateRootOf({
          home: this.home,
          env: this.env,
          platform: this.platform,
          repoRoot: this.repoRoot,
        }),
        "account-image-build.log",
      );
      const tail = await readFileTail(logFile, lines);
      return InfraLogsSchema.parse({
        id,
        lines: sanitizeLogLines(tail.length ? tail : ["（暂无镜像构建日志）"]),
      });
    }
    return InfraLogsSchema.parse({ id, lines: [] });
  }

  private withActionLock<T>(id: DepId, work: () => Promise<T>): Promise<T> {
    const previous = this.actionQueues.get(id) ?? Promise.resolve();
    const next = previous.then(work, work);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.actionQueues.set(id, tail);
    void tail.finally(() => {
      if (this.actionQueues.get(id) === tail) this.actionQueues.delete(id);
    });
    return next;
  }

  async runAction(
    id: DepId,
    action: DepAction,
    account?: string,
  ): Promise<{ result: ActionResult; status: 200 | 202 }> {
    if (!isDepId(id)) throw new ApiFailure("DEPENDENCY_NOT_FOUND", 404, "没有这个依赖组件。");
    const def = DEFINITIONS[id];
    if (!def.actions.includes(action))
      throw new ApiFailure("DEP_ACTION_UNSUPPORTED", 409, "这个组件不支持该动作。");
    return this.withActionLock(id, async () => {
      const stable = (state: "done" | "running", logs?: InfraLogs) => {
        const result = ActionResultSchema.parse({
          id,
          state,
          ...(logs ? { logs } : {}),
        });
        return { result, status: (state === "running" ? 202 : 200) as 200 | 202 };
      };
      if (action === "recheck") {
        await this.inspectDependency(id, account, { force: true });
        return stable("done");
      }
      if (action === "logs") return stable("done", await this.getLogs(id));
      if (id === "openmaic") {
        if (action === "start") {
          await this.startOpenmaic();
          this.clearIdCache("openmaic");
          return stable("done");
        }
        if (action === "stop") {
          await this.stopOpenmaic();
          this.clearIdCache("openmaic");
          return stable("done");
        }
        if (action === "restart") {
          await this.stopOpenmaic();
          await this.startOpenmaic();
          this.clearIdCache("openmaic");
          return stable("done");
        }
      }
      if (id === "chrome_cdp") {
        if (action === "start") {
          await this.startChrome(account);
          this.clearIdCache("chrome_cdp");
          return stable("done");
        }
        if (action === "stop") {
          await this.stopChrome();
          this.clearIdCache("chrome_cdp");
          return stable("done");
        }
        if (action === "restart") {
          await this.stopChrome();
          await this.startChrome(account);
          this.clearIdCache("chrome_cdp");
          return stable("done");
        }
      }
      if (id === "account_image") {
        if (action === "rebuild") {
          const running = this.ensureAccountImageBuild();
          void running;
          return stable("running");
        }
      }
      if (id === "kimodo") {
        if (action === "stop") {
          try {
            if (this.options.stopKimodo) await this.options.stopKimodo();
            else await sharedKimodoRunner().close?.();
          } catch (error) {
            throw new ApiFailure(
              "DEP_ACTION_FAILED",
              503,
              `释放 Kimodo worker 失败：${truncate(String((error as Error)?.message ?? error), 160)}`,
            );
          }
          this.clearIdCache("kimodo");
          return stable("done");
        }
      }
      throw new ApiFailure("DEP_ACTION_UNSUPPORTED", 409, "这个组件不支持该动作。");
    });
  }

  private clearIdCache(id: DepId): void {
    for (const key of [...this.cache.keys()]) {
      if (key === id || key.startsWith(`${id}:`)) this.cache.delete(key);
    }
  }

  private ensureAccountImageBuild(): Promise<void> {
    const stateRoot = stateRootOf({
      home: this.home,
      env: this.env,
      platform: this.platform,
      repoRoot: this.repoRoot,
    });
    const key = `account-image:${stateRoot}`;
    const existing = this.builds.get(key);
    if (existing) return existing;
    const logFile = join(stateRoot, "account-image-build.log");
    const promise = (async () => {
      try {
        await mkdir(stateRoot, { recursive: true, mode: 0o700 });
        const hash = await accountImageContentKey(this.repoRoot);
        const startedAt = new Date(this.now()).toISOString();
        await writeFile(
          logFile,
          `[${startedAt}] rebuilding reinlab-account:local (reinlab.content=${hash})\n`,
          { mode: 0o600 },
        );
        const docker =
          (await resolveDependency("colima_docker", this.depsOptions())).path ?? "docker";
        const buildArgs = [
          "build",
          "--progress=plain",
          "-f",
          "infra/account/Dockerfile",
          "--label",
          `reinlab.content=${hash}`,
          "-t",
          "reinlab-account:local",
          ".",
        ];
        const buildEnv = commandEnv({
          home: this.home,
          env: this.env,
        });
        const exitCode = await new Promise<number>((resolveExit) => {
          const child = spawn(docker, buildArgs, {
            cwd: this.repoRoot,
            env: buildEnv,
            stdio: ["ignore", "pipe", "pipe"],
          });
          let writeChain = Promise.resolve();
          const appendChunk = (chunk: Buffer) => {
            const lines = sanitizeLogLines(chunk.toString("utf8").split(/\r?\n/)).filter(Boolean);
            if (!lines.length) return;
            writeChain = writeChain.then(async () => {
              const handle = await open(logFile, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND, 0o600);
              try {
                await handle.writeFile(`${lines.join("\n")}\n`, "utf8");
              } finally {
                await handle.close();
              }
            }).catch(() => undefined);
          };
          child.stdout?.on("data", appendChunk);
          child.stderr?.on("data", appendChunk);
          const timer = setTimeout(() => {
            child.kill("SIGTERM");
          }, 900_000);
          timer.unref?.();
          child.on("error", (err) => {
            clearTimeout(timer);
            appendChunk(Buffer.from(`spawn error: ${String(err.message ?? err)}`));
            void writeChain.finally(() => resolveExit(1));
          });
          child.on("close", (code) => {
            clearTimeout(timer);
            void writeChain.finally(() => resolveExit(code ?? 1));
          });
        });
        const handle = await open(logFile, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND, 0o600);
        try {
          await handle.writeFile(`[${new Date(this.now()).toISOString()}] build exit=${exitCode}\n`, "utf8");
        } finally {
          await handle.close();
        }
        this.clearIdCache("account_image");
      } catch (error) {
        try {
          const handle = await open(
            logFile,
            constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND,
            0o600,
          );
          try {
            await handle.writeFile(
              `[${new Date(this.now()).toISOString()}] build failed: ${sanitizeLogLine(String((error as Error)?.message ?? error))}\n`,
              "utf8",
            );
          } finally {
            await handle.close();
          }
        } catch {
          /* ignore log failure */
        }
      } finally {
        this.builds.delete(key);
      }
    })();
    this.builds.set(key, promise);
    return promise;
  }

  private openmaicContext(): { app: string; sup: string } {
    return {
      app: join(this.repoRoot, "tooling/local/openmaic-up.sh"),
      sup: defaultOpenmaicStateDir(this.depsOptions()),
    };
  }

  private async startOpenmaic(): Promise<void> {
    const resolved = await resolveDependency("openmaic", this.depsOptions());
    if (!resolved.path || !(await pathExists(resolved.path, "dir")))
      throw new ApiFailure("DEPENDENCY_NOT_READY", 409, "OpenMAIC 目录不存在，无法启动。");
    const script = join(this.repoRoot, "tooling/local/openmaic-up.sh");
    if (!(await pathExists(script, "file")))
      throw new ApiFailure("DEP_ACTION_FAILED", 503, "缺少 tooling/local/openmaic-up.sh。");
    const result = await this.runCommand("bash", [script], {
      cwd: this.repoRoot,
      timeoutMs: 120_000,
      env: commandEnv(
        { home: this.home, env: this.env },
        {
          REINLAB_OPENMAIC_DIR: resolved.path,
          REINLAB_OPENMAIC_SUP: this.openmaicContext().sup,
          ...(resolved.port ? { REINLAB_OPENMAIC_PORT: String(resolved.port) } : {}),
        },
      ),
    });
    if (result.code !== 0)
      throw new ApiFailure(
        "DEP_ACTION_FAILED",
        503,
        `OpenMAIC 启动失败：${sanitizeLogLine(truncate(result.stderr || result.stdout || `exit ${result.code}`, 200))}`,
      );
  }

  private async stopOpenmaic(): Promise<void> {
    const resolved = await resolveDependency("openmaic", this.depsOptions());
    const port = resolved.port ?? 3000;
    const appDir = resolved.path ? resolve(resolved.path) : null;
    const pids = await this.portListenerPids(port);
    for (const pid of pids) {
      const info = await this.processOwnership(pid);
      if (!info.command) continue;
      const cwdMatch = appDir && info.cwd ? resolve(info.cwd) === appDir : false;
      if (!cwdMatch || !/next|node/i.test(info.command))
        throw new ApiFailure(
          "DEP_ACTION_CONFLICT",
          409,
          `端口 ${port} 被非 OpenMAIC 进程占用，拒绝停止（PID ${pid}）。`,
        );
      await this.terminatePid(pid, `Next :${port}`);
    }
    // 停完 Next 再停 PG16；只操作数据目录归属明确的 PostgreSQL 实例。
    const env = this.env;
    const dataDir = env.REINLAB_OPENMAIC_PG_DATA?.trim() && isAbsolute(env.REINLAB_OPENMAIC_PG_DATA.trim())
      ? resolve(env.REINLAB_OPENMAIC_PG_DATA.trim())
      : join(this.openmaicContext().sup, "pg16-data");
    const dataInfo = await lstat(dataDir).catch(() => null);
    if (!dataInfo || dataInfo.isSymbolicLink() || !dataInfo.isDirectory()) return;
    const pgPort = Number(env.REINLAB_OPENMAIC_PG_PORT) || 55433;
    const pgPids = await this.portListenerPids(pgPort);
    for (const pid of pgPids) {
      const info = await this.processOwnership(pid);
      const owned = Boolean(info.command && (info.command.includes(dataDir) || info.command.includes("-D") && info.command.includes(dataDir)));
      if (!owned)
        throw new ApiFailure(
          "DEP_ACTION_CONFLICT",
          409,
          `端口 ${pgPort} 被非 OpenMAIC PG16 实例占用，拒绝停止（PID ${pid}）。`,
        );
    }
    const pgBin = resolvePg16Bin(this.depsOptions());
    const pgCtl = pgBin
      ? join(pgBin, "pg_ctl")
      : await findInPath("pg_ctl", { env: this.env });
    if (!pgCtl) return;
    const status = await this.runCommand(pgCtl, ["-D", dataDir, "status"], {
      timeoutMs: 4000,
      env: commandEnv({ home: this.home, env: this.env }),
    });
    if (status.code !== 0) return;
    const stop = await this.runCommand(pgCtl, ["-D", dataDir, "stop", "-m", "fast"], {
      timeoutMs: 10_000,
      env: commandEnv({ home: this.home, env: this.env }),
    });
    if (stop.code !== 0)
      throw new ApiFailure(
        "DEP_ACTION_FAILED",
        503,
        `PG16 停止失败：${truncate(stop.stderr || stop.stdout || `exit ${stop.code}`, 160)}`,
      );
  }

  private async startChrome(account?: string): Promise<void> {
    const resolved = await resolveDependency("chrome_cdp", this.depsOptions());
    const profile = resolved.path ?? join(this.home, ".local/state/reinlab/chrome-profile");
    const port = resolved.port ?? 9223;
    const script = join(this.repoRoot, "tooling/local/chrome-cdp.sh");
    if (!(await pathExists(script, "file")))
      throw new ApiFailure("DEP_ACTION_FAILED", 503, "缺少 tooling/local/chrome-cdp.sh。");
    const bin = await resolveChromeBin(this.depsOptions());
    if (this.platform !== "darwin" && !bin?.exists)
      throw new ApiFailure("DEP_ACTION_UNSUPPORTED", 409, "当前环境没有可用 Chrome/Chromium，无法启动 CDP。");
    const result = await this.runCommand("bash", [script], {
      cwd: this.repoRoot,
      timeoutMs: 30_000,
      env: commandEnv(
        { home: this.home, env: this.env },
        {
          REINLAB_CHROME_CDP_PORT: String(port),
          REINLAB_CHROME_PROFILE_DIR: profile,
          ...(bin?.exists ? { REINLAB_CHROME_BIN: bin.path } : {}),
        },
      ),
    });
    void account;
    if (result.code !== 0)
      throw new ApiFailure(
        "DEP_ACTION_FAILED",
        503,
        `Chrome CDP 启动失败：${sanitizeLogLine(truncate(result.stderr || result.stdout || `exit ${result.code}`, 200))}`,
      );
  }

  private async stopChrome(): Promise<void> {
    const resolved = await resolveDependency("chrome_cdp", this.depsOptions());
    const rawProfile = resolved.path ?? join(this.home, ".local/state/reinlab/chrome-profile");
    const profile = resolve(rawProfile);
    const userProfileDirs = [
      join(this.home, "Library/Application Support/Google/Chrome"),
      join(this.home, "Library/Application Support/Chromium"),
      join(this.home, ".config/google-chrome"),
      join(this.home, ".config/chromium"),
    ].map((value) => resolve(value));
    if (userProfileDirs.some((dir) => profile === dir || profile.startsWith(dir + sep)))
      throw new ApiFailure("DEP_ACTION_CONFLICT", 409, "拒绝操作用户日常 Chrome/Chromium 配置目录。");
    const port = resolved.port ?? 9223;
    const profileArgs = [`--user-data-dir=${profile}`, `--user-data-dir=${profile}${sep}`];
    const matches = (command: string): boolean => {
      if (!/chrome|chromium/i.test(command)) return false;
      if (!command.includes(`--remote-debugging-port=${port}`)) return false;
      return profileArgs.some((arg) => command.includes(arg)) || command.includes(`--user-data-dir=${rawProfile}`);
    };
    const listing = await this.runCommand("ps", ["-axo", "pid=,command="], {
      timeoutMs: 4000,
      env: commandEnv({ home: this.home, env: this.env }),
    });
    if (listing.code === 0 && listing.stdout.trim()) {
      for (const line of listing.stdout.split(/\r?\n/)) {
        const match = /^\s*(\d+)\s+(.*)$/.exec(line);
        if (!match) continue;
        const pid = Number(match[1]);
        const command = match[2] ?? "";
        if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
        if (!matches(command)) continue;
        await this.terminatePid(pid, "Chrome CDP");
      }
    }
    const listeners = await this.portListenerPids(port);
    for (const pid of listeners) {
      const info = await this.processOwnership(pid);
      if (!info.command || !matches(info.command))
        throw new ApiFailure(
          "DEP_ACTION_CONFLICT",
          409,
          `端口 ${port} 被非专用 Chrome 进程占用，拒绝停止（PID ${pid}）。`,
        );
      await this.terminatePid(pid, "Chrome CDP");
    }
  }

  private async portListenerPids(port: number): Promise<number[]> {
    const result = await this.runCommand(
      "lsof",
      ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"],
      { timeoutMs: 4000, env: commandEnv({ home: this.home, env: this.env }) },
    );
    if (!result.stdout.trim()) return [];
    return result.stdout
      .split(/\s+/)
      .map((value) => Number(value))
      .filter((value) => Number.isInteger(value) && value > 0);
  }

  private async processOwnership(pid: number): Promise<{ command: string | null; cwd: string | null }> {
    const commandResult = await this.runCommand("ps", ["-p", String(pid), "-o", "command="], {
      timeoutMs: 3000,
      env: commandEnv({ home: this.home, env: this.env }),
    });
    const command =
      commandResult.code === 0 && commandResult.stdout.trim() ? commandResult.stdout.trim() : null;
    const cwdResult = await this.runCommand("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], {
      timeoutMs: 3000,
      env: commandEnv({ home: this.home, env: this.env }),
    });
    let cwd: string | null = null;
    if (cwdResult.code === 0) {
      const line = cwdResult.stdout.split(/\r?\n/).find((entry) => entry.startsWith("n"));
      if (line) cwd = line.slice(1);
    }
    return { command, cwd };
  }

  private async terminatePid(pid: number, label: string): Promise<void> {
    const env = commandEnv({ home: this.home, env: this.env });
    await this.runCommand("kill", ["-TERM", String(pid)], { timeoutMs: 3000, env });
    const deadline = Date.now() + 5000;
    for (;;) {
      const alive = await this.runCommand("kill", ["-0", String(pid)], { timeoutMs: 1500, env });
      if (alive.code !== 0) return;
      if (Date.now() >= deadline) break;
      await new Promise((resolveWait) => setTimeout(resolveWait, 120));
    }
    await this.runCommand("kill", ["-KILL", String(pid)], { timeoutMs: 3000, env });
    const gone = await this.runCommand("kill", ["-0", String(pid)], { timeoutMs: 1500, env });
    if (gone.code === 0)
      throw new ApiFailure("DEP_ACTION_FAILED", 503, `${label} 进程 ${pid} 未能停止。`);
  }
}

function toApiConfigError(error: unknown): ApiFailure {
  if (error instanceof DepsConfigError)
    return new ApiFailure(
      error.code === "DEPS_CONFIG_PATH_INVALID" ? "INVALID_INPUT" : "DEPS_CONFIG_INVALID",
      error.code === "DEPS_CONFIG_PATH_INVALID" ? 400 : 409,
      error.message,
    );
  return new ApiFailure("DEPS_CONFIG_INVALID", 409, String((error as Error)?.message ?? error));
}

/** 清理所有全局探针缓存（配置更新时使用）。 */
export function clearInfraProbeCaches(): void {
  clearBlenderProbeCache();
  resetMesh2MotionCache();
  clearMagpieDiscoveryCache();
}

export function depsConfigFile(options: DepsConfigOptions = {}): string {
  return depsConfigPath(options);
}

