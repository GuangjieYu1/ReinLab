/**
 * 外围集成与密钥状态（design/prd/56a-settings-infra-gateway-arch.md §4）。
 *
 * 只扫描 ~/.config/reinlab/local.env 白名单键：只回传 configured 与可选末四位 hint，
 * 短值与主密钥 REINLAB_SECRETS_KEY 不给 hint，绝不回传明文。
 * 高德/方舟连通探测只发固定上游只读请求；报错不包含 key、URL 查询串与上游响应体。
 */
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  Integrations as IntegrationsSchema,
  Integration as IntegrationSchema,
  type DepStatus,
  type Integration,
  type IntegrationId,
  type Integrations,
} from "@reinlab/contracts";
import { ApiFailure } from "../api/errors";
import { readRuntimeConfiguration } from "../configuration";
import {
  REPO_ROOT,
  resolveDependency,
  type DepsConfigOptions,
} from "./deps-config";
import type { InfraRegistry, InspectResult } from "./registry";

export const LOCAL_ENV_WHITELIST = [
  "AMAP_KEY",
  "ARK_API_KEY",
  "TOS_ACCESS_KEY",
  "TOS_SECRET_KEY",
  "TOS_BUCKET",
  "TOS_REGION",
  "HF_TOKEN",
  "REINLAB_SECRETS_KEY",
] as const;

export const INTEGRATION_IDS: readonly IntegrationId[] = [
  "amap",
  "ark",
  "tos",
  "hf",
  "secrets",
  "chrome_cdp",
  "opencli",
  "mcp_research",
];

export type IntegrationsDeps = DepsConfigOptions & {
  registry: InfraRegistry;
  fetch?: typeof fetch;
  now?: () => number;
  localEnvFile?: string;
  timeoutMs?: number;
};

const SECRET_KEY_NAME = "REINLAB_SECRETS_KEY";
const HINT_MIN_LENGTH = 8;

function homeOf(deps: DepsConfigOptions): string {
  return deps.home ?? homedir();
}

function envOf(deps: DepsConfigOptions): Readonly<Record<string, string | undefined>> {
  return deps.env ?? process.env;
}

function repoRootOf(deps: DepsConfigOptions): string {
  return deps.repoRoot ?? REPO_ROOT;
}

function localEnvPathOf(deps: IntegrationsDeps): string {
  if (deps.localEnvFile) return resolve(deps.localEnvFile);
  return join(homeOf(deps), ".config/reinlab/local.env");
}

async function localEnvExists(file: string): Promise<boolean> {
  try {
    const info = await lstat(file);
    return info.isFile() && !info.isSymbolicLink();
  } catch {
    return false;
  }
}

/** 只返回白名单键；任何异常/权限不符都当作未配置，绝不把内容带出。 */
export async function readWhitelistedLocalEnv(
  deps: IntegrationsDeps,
): Promise<Record<(typeof LOCAL_ENV_WHITELIST)[number], string | undefined>> {
  const empty = Object.fromEntries(LOCAL_ENV_WHITELIST.map((key) => [key, undefined])) as Record<
    (typeof LOCAL_ENV_WHITELIST)[number],
    string | undefined
  >;
  const file = localEnvPathOf(deps);
  if (!isAbsolute(file) || !(await localEnvExists(file))) return empty;
  try {
    const values = readRuntimeConfiguration(file);
    for (const key of LOCAL_ENV_WHITELIST) {
      const value = values[key];
      if (typeof value === "string" && value.trim()) empty[key] = value.trim();
    }
  } catch {
    return Object.fromEntries(LOCAL_ENV_WHITELIST.map((key) => [key, undefined])) as typeof empty;
  }
  return empty;
}

function keyStatus(
  name: (typeof LOCAL_ENV_WHITELIST)[number],
  values: Record<(typeof LOCAL_ENV_WHITELIST)[number], string | undefined>,
): { name: string; configured: boolean; hint: string | null } {
  const value = values[name];
  const configured = typeof value === "string" && value.trim().length > 0;
  if (!configured) return { name, configured: false, hint: null };
  if (name === SECRET_KEY_NAME || value!.length < HINT_MIN_LENGTH)
    return { name, configured: true, hint: null };
  return { name, configured: true, hint: `…${value!.slice(-4)}` };
}

function redactKnown(text: string, values: Record<string, string | undefined>): string {
  let out = text;
  for (const value of Object.values(values)) {
    if (typeof value === "string" && value.length >= 4) out = out.split(value).join("***");
  }
  return out;
}

function keysOf(
  names: readonly (typeof LOCAL_ENV_WHITELIST)[number][],
  values: Record<(typeof LOCAL_ENV_WHITELIST)[number], string | undefined>,
): Integration["keys"] {
  return names.map((name) => keyStatus(name, values));
}

function keyIntegration(
  id: IntegrationId,
  names: readonly (typeof LOCAL_ENV_WHITELIST)[number][],
  values: Record<(typeof LOCAL_ENV_WHITELIST)[number], string | undefined>,
): Integration {
  const keys = keysOf(names, values);
  const configured = keys.filter((key) => key.configured).length;
  let status: DepStatus;
  if (configured === keys.length) status = "ready";
  else if (configured === 0) status = "missing";
  else status = "degraded";
  const missingNames = keys.filter((key) => !key.configured).map((key) => key.name);
  let detail: string;
  if (status === "ready") detail = "已在 local.env 中配置。";
  else if (status === "missing") detail = `未配置 ${names.join(" / ")}（写入 ~/.config/reinlab/local.env）。`;
  else detail = `部分配置，仍缺 ${missingNames.join(" / ")}。`;
  if (id === "secrets" && status === "ready")
    detail = "主密钥已配置，用于 AES-256-GCM 加密保存页面添加的供应商 API Key。";
  return IntegrationSchema.parse({ id, status, detail, keys });
}

const CHROME_DETAIL_STATUS: Record<string, DepStatus> = {
  ready: "ready",
  degraded: "degraded",
  stopped: "stopped",
  missing: "missing",
  not_applicable: "not_applicable",
  error: "error",
};

function chromeIntegration(
  inspection: InspectResult,
  values: Record<(typeof LOCAL_ENV_WHITELIST)[number], string | undefined>,
): Integration {
  const dep = inspection.dependency;
  return IntegrationSchema.parse({
    id: "chrome_cdp",
    status: CHROME_DETAIL_STATUS[dep.status] ?? "error",
    detail: dep.detail ? redactKnown(dep.detail, values) : null,
    keys: [],
  });
}

type OpencliMeta = {
  installed?: boolean;
  version?: string | null;
  bridgeConnected?: boolean;
  hint?: string;
};

function opencliIntegration(
  inspection: InspectResult,
  values: Record<(typeof LOCAL_ENV_WHITELIST)[number], string | undefined>,
): Integration {
  const meta = (inspection.meta.opencli ?? {}) as OpencliMeta;
  const installed = Boolean(meta.installed);
  const bridgeConnected = Boolean(meta.bridgeConnected);
  const status: DepStatus = !installed ? "missing" : bridgeConnected ? "ready" : "degraded";
  const bits: string[] = [];
  bits.push(installed ? `opencli 已安装${meta.version ? `（${meta.version}）` : ""}` : "opencli 未安装");
  bits.push(`Bridge ${bridgeConnected ? "已连接" : "未连接"}`);
  if (meta.hint) bits.push(String(meta.hint));
  return IntegrationSchema.parse({
    id: "opencli",
    status,
    detail: redactKnown(bits.join(" · "), values),
    keys: [],
  });
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

export function buildMcpSnippets(input: { nodeBin: string; serverPath: string }): {
  codex: string;
  claude: string;
  antigravity: string;
} {
  const nodeBin = resolve(input.nodeBin);
  const serverPath = resolve(input.serverPath);
  const config = {
    mcpServers: {
      "reinlab-research": {
        command: nodeBin,
        args: [serverPath],
      },
    },
  };
  const json = JSON.stringify(config, null, 2);
  const codex = [
    "# Codex（~/.codex/config.toml）",
    `# 等价 JSON: ${JSON.stringify(config)}`,
    "[mcp_servers.reinlab-research]",
    `command = ${tomlString(nodeBin)}`,
    `args = [${tomlString(serverPath)}]`,
    "",
  ].join("\n");
  return { codex, claude: json, antigravity: json };
}

function mcpIntegration(
  inspection: InspectResult,
  deps: IntegrationsDeps,
  values: Record<(typeof LOCAL_ENV_WHITELIST)[number], string | undefined>,
): Integration {
  const dep = inspection.dependency;
  const options: DepsConfigOptions = {
    ...(deps.home !== undefined ? { home: deps.home } : {}),
    ...(deps.env ? { env: deps.env } : {}),
    ...(deps.platform ? { platform: deps.platform } : {}),
    ...(deps.repoRoot ? { repoRoot: deps.repoRoot } : {}),
  };
  // 片段生成走真实解析路径（同步构造，避免额外 IO 拖慢列表）；节点与入口路径由调用处保证已解析。
  return IntegrationSchema.parse({
    id: "mcp_research",
    status: CHROME_DETAIL_STATUS[dep.status] ?? "error",
    detail: dep.detail ? redactKnown(dep.detail, values) : null,
    keys: [],
    snippets: buildMcpSnippets({
      nodeBin: resolveNodePlaceholder(options),
      serverPath: dep.resolvedPath ?? join(repoRootOf(deps), "tooling/mcp-research/server.mjs"),
    }),
  });
}

function resolveNodePlaceholder(options: DepsConfigOptions): string {
  // 同步近似：环境变量/工具链路径由调用方提供；真实路径在 listIntegrations 中已解析并注入。
  const env = envOf(options);
  const configured = env.REINLAB_NODE_BIN?.trim();
  if (configured && isAbsolute(configured)) return configured;
  return process.execPath;
}

/** 异步生成真实绝对路径的 MCP 片段（供列表与探测共用）。 */
async function resolveMcpPaths(
  deps: IntegrationsDeps,
  inspection: InspectResult,
): Promise<{ nodeBin: string; serverPath: string }> {
  const options: DepsConfigOptions = {
    ...(deps.home !== undefined ? { home: deps.home } : {}),
    ...(deps.env ? { env: deps.env } : {}),
    ...(deps.platform ? { platform: deps.platform } : {}),
    ...(deps.repoRoot ? { repoRoot: deps.repoRoot } : {}),
  };
  const node = await resolveDependency("node", options);
  const server = await resolveDependency("mcp_research", options);
  return {
    nodeBin: node.path ?? process.execPath,
    serverPath:
      inspection.dependency.resolvedPath ??
      server.path ??
      join(repoRootOf(deps), "tooling/mcp-research/server.mjs"),
  };
}

async function mcpIntegrationAsync(
  inspection: InspectResult,
  deps: IntegrationsDeps,
  values: Record<(typeof LOCAL_ENV_WHITELIST)[number], string | undefined>,
): Promise<Integration> {
  const dep = inspection.dependency;
  const paths = await resolveMcpPaths(deps, inspection);
  return IntegrationSchema.parse({
    id: "mcp_research",
    status: CHROME_DETAIL_STATUS[dep.status] ?? "error",
    detail: dep.detail ? redactKnown(dep.detail, values) : null,
    keys: [],
    snippets: buildMcpSnippets(paths),
  });
}

export async function listIntegrations(
  deps: IntegrationsDeps,
  account?: string,
): Promise<Integrations> {
  const values = await readWhitelistedLocalEnv(deps);
  const [chromeInspect, mcpInspect] = await Promise.all([
    deps.registry.inspectDependency("chrome_cdp", account),
    deps.registry.inspectDependency("mcp_research", account),
  ]);
  const items: Integration[] = [
    keyIntegration("amap", ["AMAP_KEY"], values),
    keyIntegration("ark", ["ARK_API_KEY"], values),
    keyIntegration("tos", ["TOS_ACCESS_KEY", "TOS_SECRET_KEY", "TOS_BUCKET", "TOS_REGION"], values),
    keyIntegration("hf", ["HF_TOKEN"], values),
    keyIntegration("secrets", ["REINLAB_SECRETS_KEY"], values),
    chromeIntegration(chromeInspect, values),
    opencliIntegration(chromeInspect, values),
    await mcpIntegrationAsync(mcpInspect, deps, values),
  ];
  return IntegrationsSchema.parse({ items });
}

async function probeAmap(
  key: string,
  deps: IntegrationsDeps,
  values: Record<(typeof LOCAL_ENV_WHITELIST)[number], string | undefined>,
): Promise<{ status: DepStatus; detail: string }> {
  const fetcher = deps.fetch ?? globalThis.fetch;
  const timeoutMs = deps.timeoutMs ?? 5000;
  const url = `https://restapi.amap.com/v3/geocode/geo?address=${encodeURIComponent("北京市天安门")}&key=${encodeURIComponent(key)}`;
  let response: Response;
  try {
    response = await fetcher(url, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const timedOut = (error as { name?: string })?.name === "TimeoutError" || (error as { name?: string })?.name === "AbortError";
    return { status: "error", detail: timedOut ? "高德探测超时。" : "高德探测网络失败。" };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { status: "error", detail: `高德返回 HTTP ${response.status}。` };
  }
  let payload: Record<string, unknown> | null = null;
  try {
    payload = (await response.json()) as Record<string, unknown>;
  } catch {
    payload = null;
  }
  if (!payload || String(payload.status) !== "1") {
    const status = payload && payload.status !== undefined ? String(payload.status).slice(0, 20) : "unknown";
    const info = payload && typeof payload.info === "string" ? redactKnown(payload.info, values).slice(0, 80) : "";
    return {
      status: "error",
      detail: `高德业务状态异常（status=${status}${info ? `，${info}` : ""}）。`,
    };
  }
  return { status: "ready", detail: "高德地理编码连通（业务 status=1）。" };
}

async function probeArk(
  key: string,
  deps: IntegrationsDeps,
  values: Record<(typeof LOCAL_ENV_WHITELIST)[number], string | undefined>,
): Promise<{ status: DepStatus; detail: string }> {
  const fetcher = deps.fetch ?? globalThis.fetch;
  const timeoutMs = deps.timeoutMs ?? 5000;
  let response: Response;
  try {
    response = await fetcher("https://ark.cn-beijing.volces.com/api/v3/models", {
      method: "GET",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${key}`,
      },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const timedOut = (error as { name?: string })?.name === "TimeoutError" || (error as { name?: string })?.name === "AbortError";
    return { status: "error", detail: timedOut ? "方舟探测超时。" : "方舟探测网络失败。" };
  }
  if (response.status === 401) {
    await response.body?.cancel().catch(() => undefined);
    return { status: "error", detail: "方舟认证失败（HTTP 401）。" };
  }
  if (response.status === 403) {
    await response.body?.cancel().catch(() => undefined);
    return { status: "error", detail: "方舟权限不足（HTTP 403）。" };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { status: "error", detail: `方舟只读探测返回 HTTP ${response.status}。` };
  }
  let count: number | null = null;
  try {
    const payload = (await response.json()) as Record<string, unknown>;
    if (Array.isArray(payload?.data)) count = payload.data.length;
  } catch {
    count = null;
  }
  void values;
  return {
    status: "ready",
    detail: `方舟 /api/v3/models 只读探测连通${count !== null ? `（${count} 个模型）` : ""}。`,
  };
}

export async function testIntegration(
  id: IntegrationId,
  deps: IntegrationsDeps,
  account?: string,
): Promise<Integration> {
  if (!INTEGRATION_IDS.includes(id))
    throw new ApiFailure("INTEGRATION_NOT_FOUND", 404, "没有这个集成。");
  const values = await readWhitelistedLocalEnv(deps);
  if (id === "amap" || id === "ark") {
    const names = id === "amap" ? (["AMAP_KEY"] as const) : (["ARK_API_KEY"] as const);
    const base = keyIntegration(id, names, values);
    const key = values[names[0]];
    if (!key) return IntegrationSchema.parse({ ...base, status: "missing", detail: "未配置所需密钥。" });
    const result =
      id === "amap" ? await probeAmap(key, deps, values) : await probeArk(key, deps, values);
    return IntegrationSchema.parse({ ...base, status: result.status, detail: result.detail });
  }
  if (id === "chrome_cdp" || id === "opencli") {
    const inspection = await deps.registry.inspectDependency("chrome_cdp", account, { force: true });
    return id === "chrome_cdp"
      ? chromeIntegration(inspection, values)
      : opencliIntegration(inspection, values);
  }
  throw new ApiFailure("INTEGRATION_TEST_UNSUPPORTED", 409, "这个集成不支持主动连通检测。");
}

void mcpIntegration;
