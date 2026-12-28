/**
 * 课程台的模型目录、模型选择和单会话预算。
 *
 * 凭据只在构造时从 ~/.config/reinlab/local.env 读进进程内存（或由测试直接注入
 * secrets），绝不写 process.env / argv / 日志 / 错误消息 / 响应。模型目录优先
 * 探测本机 Magpie :3425，DeepSeek 官方只作兜底。预算按账户 + 服务端会话隔离，
 * 落盘在 <kernelHome>/curriculum/_budget/，重启不重置；并发调用先按峰值费率
 * 预留最坏成本，完成后按真实 token 结算，用量未知则保留保守占额并记 unknownCalls。
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { readRuntimeConfiguration } from "../configuration";
import { ApiFailure } from "../api/errors";
import type { ModelEntry, ProviderApi } from "@reinlab/contracts";
import { buildGatewayRequest, parseGatewayResponseBody } from "../settings/gateway";
import {
  CURRICULUM_BUDGET_CNY,
  isRecord,
  text,
  type ModelUsage,
} from "./types";

export const MAGPIE_BASE_URL = "http://127.0.0.1:3425";
export const DEEPSEEK_CHAT_URL = "https://api.deepseek.com/v1/chat/completions";
export const DEFAULT_SESSION_BUDGET_CNY = CURRICULUM_BUDGET_CNY;
export const DEFAULT_MODEL_PRICING = Object.freeze({
  inputPerM: 2,
  outputPerM: 3,
  currency: "CNY",
});

export interface ModelPricing {
  inputPerM: number;
  outputPerM: number;
  currency: "CNY";
}

/** Magpie 的 OpenCode Go 目录；/v1/models 返回的条目会继续并进来。 */
export const MAGPIE_FALLBACK_MODELS = [
  "deepseek-v4.1-flash",
  "kimi-k2.5",
  "glm-5",
  "minimax-m2.7",
  "gemini-4-argon-contributor",
  "claude-haiku-5-5",
  "kimi-k3.1-pro",
] as const;

export interface ModelCatalogItem {
  id: string;
  provider: string;
  providerLabel: string;
  model: string;
  available: boolean;
}

export interface PublicModelCatalogItem {
  id: string;
  provider: string;
  providerLabel: string;
  model: string;
  selected: boolean;
}

export interface ModelHealth {
  ok: boolean;
  deepseekReady: boolean;
  deepseekConfigured: boolean;
  magpieReady: boolean;
  openmaicReady?: boolean;
  model: string;
  modelId: string;
  provider: string;
  providerLabel: string;
  models: PublicModelCatalogItem[];
  pricing: ModelPricing;
  budgetCny: number;
  spentCny: number;
  reservedCny: number;
  remainingCny: number;
  estUnknownCny: number;
  usageKnown: boolean;
  unknownCalls: number;
  calls: number;
  promptTokens: number;
  completionTokens: number;
  exhausted: boolean;
}

export interface BudgetView {
  budgetCny: number;
  spentCny: number;
  reservedCny: number;
  remainingCny: number;
  estUnknownCny: number;
  usageKnown: boolean;
  unknownCalls: number;
  calls: number;
  promptTokens: number;
  completionTokens: number;
  exhausted: boolean;
}

export interface BudgetReservation {
  id: string;
  accountId: string;
  sessionId: string;
  cny: number;
  purpose?: string;
}

export interface BudgetReservationOptions {
  cny: number;
  sessionId?: string;
  purpose?: string;
}

export interface BudgetSettlement {
  /** 已知真实成本；不传代表用量未知，保留预留额作为保守占额。 */
  costCny?: number | null;
  usageKnown?: boolean;
  promptTokens?: number;
  completionTokens?: number;
  /** 默认一次结算算一次调用；TTS 等也走这里。 */
  calls?: number;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ModelTransportResponse {
  ok: boolean;
  status: number;
  text: () => Promise<string>;
  body?: ReadableStream<Uint8Array> | null;
  headers?: Headers;
}

export type ModelTransport = (
  url: string,
  init: RequestInit,
) => Promise<ModelTransportResponse>;

export interface CallLLMOptions {
  system?: string;
  messages: ChatMessage[];
  json?: boolean;
  temperature?: number;
  maxTokens?: number;
  purpose?: string;
  reserveCny?: number;
  sessionId?: string;
  /** 优先走强推理/高文笔模型（仅在当前所选为 flash 轻模型且网关有可用 Pro 模型时自动升级）。 */
  preferStrong?: boolean;
  /** 优先走高编码力且真流式秒出字的互动模型（适合 Game-Anything / Anatomy 实时生成）。 */
  preferFastInteractive?: boolean;
  /** 可选增量流回调；传入且非 json 模式时自动启用 SSE 真流式输出。 */
  onDelta?: (delta: string) => void;
  transport?: ModelTransport;
  signal?: AbortSignal;
}

export interface CallLLMResult<T = unknown> {
  content: T;
  usage: ModelUsage;
  model: string;
  provider: string;
  costCny: number | null;
  usageKnown: boolean;
}

export interface ModelService {
  getHealth: (accountId: string, sessionId?: string) => Promise<ModelHealth>;
  selectModel: (
    accountId: string,
    modelId: string,
    sessionId?: string,
  ) => Promise<{
    ok: true;
    modelId: string;
    model: string;
    provider: string;
    providerLabel: string;
    models: PublicModelCatalogItem[];
  }>;
  callLLM: <T = unknown>(
    accountId: string,
    options: CallLLMOptions,
  ) => Promise<CallLLMResult<T>>;
  getBudget: (accountId: string, sessionId?: string) => Promise<BudgetView>;
  reserveBudget: (
    accountId: string,
    options: BudgetReservationOptions,
  ) => Promise<BudgetReservation>;
  settleBudget: (
    reservation: BudgetReservation,
    settlement?: BudgetSettlement,
  ) => Promise<void>;
  releaseBudget: (reservation: BudgetReservation) => Promise<void>;
  /** 测试可注入的 Magpie 探测；生产不需要调用。 */
  probeMagpie: () => Promise<boolean>;
}

export type CurriculumGatewayCandidate = {
  ref: string;
  providerId: string;
  modelId: string;
  providerLabel: string;
  modelName?: string;
  api: ProviderApi;
  baseURL: string;
  apiKey: string | null;
  session?: string | null;
  price: ModelEntry["price"];
  vision: boolean;
  source?: string;
};

export type CurriculumGatewaySelection = {
  ref?: string | null;
  bench?: string;
  role?: string | null;
  needVision?: boolean;
  preferStrong?: boolean;
  preferFastInteractive?: boolean;
};

export type CurriculumGateway = {
  catalog: (accountId: string) => Promise<{
    defaultRef: string | null;
    entries: CurriculumGatewayCandidate[];
  }>;
  resolve: (
    accountId: string,
    selection: CurriculumGatewaySelection,
  ) => Promise<CurriculumGatewayCandidate[]>;
  record?: (input: {
    account: string;
    dossier: string | null;
    run: string | null;
    provider: string;
    model: string;
    known: boolean;
    inputTokens: number | null;
    outputTokens: number | null;
    cacheReadTokens: number | null;
    cacheWriteTokens: number | null;
    costCny: string | null;
    purpose: "curriculum_chat";
  }) => Promise<void>;
  onResponseHeaders?: (input: {
    account: string;
    providerId: string;
    status: number;
    headers: Headers;
  }) => Promise<void> | void;
};

export interface ModelServiceOptions {
  kernelHome: string;
  envFile?: string;
  /** 测试直接用内存凭据，避免碰用户主目录。 */
  secrets?: Readonly<Record<string, string>>;
  transport?: ModelTransport;
  pricing?: Partial<ModelPricing>;
  budgetCny?: number;
  now?: () => Date;
  /** false 时 getHealth/selectModel 不探测网关（单元测试用）。 */
  probe?: boolean;
  /** 生产装配注入：从全局设置/内置网关列目录与解析路由（按角色）。 */
  gateway?: CurriculumGateway;
}

interface InternalModel {
  id: string;
  provider: string;
  providerLabel: string;
  model: string;
  apiModel: string;
  url: string;
  key: string;
  session: string;
  isLocalGateway: boolean;
  gateway?: CurriculumGatewayCandidate;
}

interface LedgerReservation {
  cny: number;
  at: string;
  purpose?: string;
}

interface Ledger {
  schemaVersion: 1;
  accountId: string;
  sessionId: string;
  modelId?: string;
  spentCny: number;
  estUnknownCny: number;
  calls: number;
  unknownCalls: number;
  promptTokens: number;
  completionTokens: number;
  reservations: Record<string, LedgerReservation>;
  updatedAt: string;
}

const ACCOUNT_RE = /^[0-9a-f-]{36}$/;
const SESSION_MAX = 200;
const STALE_RESERVATION_MS = 30 * 60 * 1000;
const DEFAULT_SESSION = "default";
const USER_AGENT = "ReinLab-CURR-Control/1.0";

function assertAccount(accountId: string): string {
  if (typeof accountId !== "string" || !ACCOUNT_RE.test(accountId))
    throw new ApiFailure("ACCOUNT_ID_INVALID", 400, "账户标识格式不正确。");
  return accountId;
}

function normalizeSession(sessionId?: string): string {
  const value = text(sessionId, SESSION_MAX) || DEFAULT_SESSION;
  if (value.length > SESSION_MAX || value.includes("\u0000"))
    throw new ApiFailure("SESSION_ID_INVALID", 400, "会话标识格式不正确。");
  return value;
}

function nonNegative(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

const roundCny = (value: number): number =>
  Math.round((Number.isFinite(value) ? value : 0) * 1_000_000) / 1_000_000;

function sumReserved(ledger: Ledger): number {
  return Object.values(ledger.reservations).reduce(
    (total, reservation) => total + nonNegative(reservation.cny),
    0,
  );
}

function ledgerView(ledger: Ledger, budgetCny: number): BudgetView {
  const reserved = sumReserved(ledger);
  const spent = nonNegative(ledger.spentCny);
  const unknown = nonNegative(ledger.estUnknownCny);
  const remaining = Math.max(0, budgetCny - spent - unknown - reserved);
  return {
    budgetCny,
    spentCny: roundCny(spent),
    reservedCny: roundCny(reserved),
    remainingCny: roundCny(remaining),
    estUnknownCny: roundCny(unknown),
    usageKnown: ledger.unknownCalls === 0,
    unknownCalls: ledger.unknownCalls,
    calls: ledger.calls,
    promptTokens: ledger.promptTokens,
    completionTokens: ledger.completionTokens,
    exhausted: spent + unknown + reserved >= budgetCny - 1e-9,
  };
}

function parseJsonLoose(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    const match = value.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch {
      return null;
    }
  }
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  );
}

export function createModelService(options: ModelServiceOptions): ModelService {
  if (!path.isAbsolute(options.kernelHome))
    throw new ApiFailure(
      "CURRICULUM_STORAGE_INVALID",
      503,
      "课程存储目录必须使用绝对路径。",
    );

  const now = options.now ?? (() => new Date());
  const pricing: ModelPricing = {
    inputPerM: options.pricing?.inputPerM ?? DEFAULT_MODEL_PRICING.inputPerM,
    outputPerM: options.pricing?.outputPerM ?? DEFAULT_MODEL_PRICING.outputPerM,
    currency: "CNY",
  };
  const budgetCny =
    options.budgetCny && options.budgetCny > 0
      ? options.budgetCny
      : DEFAULT_SESSION_BUDGET_CNY;
  const transport: ModelTransport =
    options.transport ??
    ((url, init) => fetch(url, init) as unknown as Promise<ModelTransportResponse>);
  const probeEnabled = options.probe !== false;

  const secrets: Readonly<Record<string, string>> = (() => {
    if (options.secrets) return Object.freeze({ ...options.secrets });
    const file =
      options.envFile ?? path.join(homedir(), ".config", "reinlab", "local.env");
    try {
      return Object.freeze({ ...readRuntimeConfiguration(file) });
    } catch {
      return Object.freeze({});
    }
  })();

  const secretValues = new Set(
    [
      secrets.DEEPSEEK_API_KEY,
      secrets.MAGPIE_API_KEY,
      secrets.REINLAB_MODEL_SESSION,
    ].filter((value): value is string => !!value),
  );
  const scrub = (value: unknown): string => {
    let result = String(value ?? "");
    for (const secret of secretValues)
      result = result.split(secret).join("[redacted]");
    return result
      .replace(/sk-[A-Za-z0-9*_-]{6,}/g, "[redacted]")
      .replace(/Bearer\s+\S+/gi, "Bearer [redacted]");
  };

  const magpieKey = secrets.MAGPIE_API_KEY ?? "";
  const deepseekKey = secrets.DEEPSEEK_API_KEY ?? "";
  const gatewaySession = secrets.REINLAB_MODEL_SESSION ?? "";
  const gateway = options.gateway;
  let gatewayEntries: InternalModel[] = [];
  let gatewayDefaultRef: string | null = null;
  let gatewayLoadedFor: string | null = null;
  let gatewayLoadedAt = 0;
  let gatewayInFlight: Promise<void> | null = null;

  const gatewayInternal = (entry: CurriculumGatewayCandidate): InternalModel => ({
    id: entry.ref,
    provider: entry.providerId,
    providerLabel: entry.providerLabel || entry.providerId,
    model: entry.modelId,
    apiModel: entry.modelId,
    url: entry.baseURL,
    key: entry.apiKey ?? "",
    session: entry.session ?? "",
    isLocalGateway: entry.source === "external_magpie",
    gateway: entry,
  });

  const refreshGatewayCatalog = async (accountId: string, force = false): Promise<void> => {
    if (!gateway) return;
    if (!force && gatewayLoadedFor === accountId && Date.now() - gatewayLoadedAt < 5_000) return;
    if (gatewayInFlight) {
      await gatewayInFlight.catch(() => undefined);
      if (!force && gatewayLoadedFor === accountId) return;
    }
    gatewayInFlight = (async () => {
      try {
        const result = await gateway.catalog(accountId);
        gatewayDefaultRef = result.defaultRef ?? null;
        gatewayEntries = result.entries.map(gatewayInternal);
      } catch {
        gatewayEntries = [];
        gatewayDefaultRef = null;
      } finally {
        gatewayLoadedFor = accountId;
        gatewayLoadedAt = Date.now();
      }
    })();
    try {
      await gatewayInFlight;
    } finally {
      gatewayInFlight = null;
    }
  };

  let magpieReady = false;
  let magpieCheckedAt = 0;
  let magpieProbe: Promise<boolean> | null = null;
  let discovered: InternalModel[] = [];

  const magpieEntry = (model: string): InternalModel => ({
    id: `opencode-go/${model}`,
    provider: "opencode-go",
    providerLabel: "OpenCode Go (Magpie :3425)",
    model,
    apiModel: `opencode-go/${model}`,
    url: `${MAGPIE_BASE_URL}/v1/chat/completions`,
    key: magpieKey,
    session: gatewaySession,
    isLocalGateway: true,
  });

  const officialEntries = (): InternalModel[] => {
    if (!deepseekKey) return [];
    return [
      {
        id: "deepseek-official/deepseek-chat",
        provider: "deepseek-official",
        providerLabel: "DeepSeek 官方",
        model: "deepseek-chat",
        apiModel: "deepseek-chat",
        url: DEEPSEEK_CHAT_URL,
        key: deepseekKey,
        session: "",
        isLocalGateway: false,
      },
      {
        id: "deepseek-official/deepseek-reasoner",
        provider: "deepseek-official",
        providerLabel: "DeepSeek 官方",
        model: "deepseek-reasoner",
        apiModel: "deepseek-reasoner",
        url: DEEPSEEK_CHAT_URL,
        key: deepseekKey,
        session: "",
        isLocalGateway: false,
      },
    ];
  };

  const legacyCatalog = (): InternalModel[] => {
    const entries: InternalModel[] = MAGPIE_FALLBACK_MODELS.map(magpieEntry);
    const seen = new Set(entries.map((entry) => entry.id));
    for (const entry of discovered) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      entries.push(entry);
    }
    for (const entry of officialEntries()) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      entries.push(entry);
    }
    return entries;
  };

  const catalog = (): InternalModel[] => {
    if (gateway) return gatewayEntries;
    return legacyCatalog();
  };

  const available = (entry: InternalModel): boolean => {
    if (entry.gateway) return true;
    return entry.isLocalGateway ? magpieReady : !!entry.key;
  };

  const publicModels = (selectedId: string): PublicModelCatalogItem[] =>
    catalog().map((entry) => ({
      id: entry.id,
      provider: entry.provider,
      providerLabel: entry.providerLabel,
      model: entry.model,
      selected: entry.id === selectedId,
    }));

  const probeMagpie = async (force = false): Promise<boolean> => {
    if (process.env.REINLAB_DISABLE_MAGPIE === "1") {
      magpieReady = false;
      magpieCheckedAt = Date.now();
      return false;
    }
    if (!probeEnabled) return magpieReady;
    if (!force && Date.now() - magpieCheckedAt < 5_000) return magpieReady;
    if (magpieProbe) return magpieProbe;
    magpieProbe = (async () => {
      try {
        const response = await transport(`${MAGPIE_BASE_URL}/v1/models`, {
          method: "GET",
          headers: { accept: "application/json", "user-agent": USER_AGENT },
          signal: AbortSignal.timeout(2_500),
        });
        if (!response.ok) {
          magpieReady = false;
          return false;
        }
        magpieReady = true;
        const raw = await response.text();
        let data: unknown = null;
        try {
          data = JSON.parse(raw);
        } catch {
          return true;
        }
        const list = isRecord(data) && Array.isArray(data.data) ? data.data : [];
        const next: InternalModel[] = [];
        const seen = new Set<string>();
        for (const item of list.slice(0, 200)) {
          if (!isRecord(item)) continue;
          const rawId = text(item.id, 200);
          if (!rawId || !/^[A-Za-z0-9._/-]+$/.test(rawId)) continue;
          const id = rawId.includes("/") ? rawId : `opencode-go/${rawId}`;
          if (seen.has(id) || MAGPIE_FALLBACK_MODELS.some((m) => `opencode-go/${m}` === id))
            continue;
          seen.add(id);
          const provider =
            text(item.owned_by, 80) ||
            (rawId.includes("/") ? rawId.split("/")[0] : "opencode-go");
          const model = rawId.includes("/")
            ? rawId.slice(rawId.indexOf("/") + 1)
            : rawId;
          next.push({
            id,
            provider,
            providerLabel:
              provider === "opencode-go"
                ? "OpenCode Go (Magpie :3425)"
                : `Magpie · ${provider}`,
            model,
            apiModel: id,
            url: `${MAGPIE_BASE_URL}/v1/chat/completions`,
            key: magpieKey,
            session: gatewaySession,
            isLocalGateway: true,
          });
        }
        discovered = next;
        return true;
      } catch {
        magpieReady = false;
        return false;
      } finally {
        magpieCheckedAt = Date.now();
        magpieProbe = null;
      }
    })();
    return magpieProbe;
  };

  const budgetRoot = path.join(options.kernelHome, "curriculum", "_budget");
  const ledgerLocks = new Map<string, Promise<void>>();

  const ledgerPath = (accountId: string, sessionId: string): string => {
    const digest = createHash("sha256").update(sessionId).digest("hex").slice(0, 24);
    return path.join(budgetRoot, `${accountId}-${digest}.json`);
  };

  const withLedgerLock = async <T>(
    key: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const previous = ledgerLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.catch(() => {}).then(() => gate);
    ledgerLocks.set(key, tail);
    await previous.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (ledgerLocks.get(key) === tail) ledgerLocks.delete(key);
    }
  };

  const freshLedger = (accountId: string, sessionId: string): Ledger => ({
    schemaVersion: 1,
    accountId,
    sessionId,
    spentCny: 0,
    estUnknownCny: 0,
    calls: 0,
    unknownCalls: 0,
    promptTokens: 0,
    completionTokens: 0,
    reservations: {},
    updatedAt: now().toISOString(),
  });

  const loadLedger = async (
    accountId: string,
    sessionId: string,
  ): Promise<Ledger> => {
    const file = ledgerPath(accountId, sessionId);
    const raw = await readFile(file, "utf8").catch((error: unknown) => {
      if (
        error instanceof Error &&
        "code" in error &&
        (error as NodeJS.ErrnoException).code === "ENOENT"
      )
        return null;
      throw error;
    });
    if (raw === null) return freshLedger(accountId, sessionId);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new ApiFailure(
        "BUDGET_LEDGER_CORRUPT",
        500,
        "预算账本损坏，已停止调用模型以保护上限；请修复账本后再继续。",
      );
    }
    if (!isRecord(parsed))
      throw new ApiFailure(
        "BUDGET_LEDGER_CORRUPT",
        500,
        "预算账本损坏，已停止调用模型以保护上限；请修复账本后再继续。",
      );
    const reservations: Record<string, LedgerReservation> = {};
    if (isRecord(parsed.reservations)) {
      for (const [id, rawReservation] of Object.entries(parsed.reservations)) {
        if (!isRecord(rawReservation) || !rawReservation.at) continue;
        const cny = nonNegative(rawReservation.cny);
        if (cny <= 0) continue;
        reservations[id] = {
          cny,
          at: text(rawReservation.at, 40),
          purpose: rawReservation.purpose
            ? text(rawReservation.purpose, 120)
            : undefined,
        };
      }
    }
    const ledger: Ledger = {
      schemaVersion: 1,
      accountId,
      sessionId,
      modelId: parsed.modelId ? text(parsed.modelId, 200) : undefined,
      spentCny: nonNegative(parsed.spentCny),
      estUnknownCny: nonNegative(parsed.estUnknownCny),
      calls: Math.max(0, Math.floor(nonNegative(parsed.calls))),
      unknownCalls: Math.max(0, Math.floor(nonNegative(parsed.unknownCalls))),
      promptTokens: Math.max(0, Math.floor(nonNegative(parsed.promptTokens))),
      completionTokens: Math.max(
        0,
        Math.floor(nonNegative(parsed.completionTokens)),
      ),
      reservations,
      updatedAt: text(parsed.updatedAt, 40) || now().toISOString(),
    };
    // 进程崩溃留下的在途预留不能悄悄消失；超过 30 分钟按未知用量保守吃掉。
    const cutoff = now().getTime() - STALE_RESERVATION_MS;
    for (const [id, reservation] of Object.entries(ledger.reservations)) {
      const at = Date.parse(reservation.at);
      if (!Number.isFinite(at) || at < cutoff) {
        ledger.estUnknownCny += reservation.cny;
        ledger.unknownCalls += 1;
        delete ledger.reservations[id];
      }
    }
    return ledger;
  };

  const saveLedger = async (ledger: Ledger): Promise<void> => {
    const file = ledgerPath(ledger.accountId, ledger.sessionId);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = path.join(
      path.dirname(file),
      `.${path.basename(file)}.${randomUUID()}.tmp`,
    );
    ledger.updatedAt = now().toISOString();
    const handle = await open(temporary, "w", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(ledger, null, 2)}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file).catch(async (error) => {
      await rm(temporary, { force: true }).catch(() => {});
      throw error;
    });
  };

  const withLedger = async <T>(
    accountId: string,
    sessionId: string,
    fn: (ledger: Ledger) => T | Promise<T>,
  ): Promise<T> => {
    const file = ledgerPath(accountId, sessionId);
    return withLedgerLock(file, async () => {
      const ledger = await loadLedger(accountId, sessionId);
      const result = await fn(ledger);
      await saveLedger(ledger);
      return result;
    });
  };

  const selectedModel = async (
    accountId: string,
    sessionId: string,
  ): Promise<{
    entry: InternalModel | null;
    ledger: Ledger;
  }> => {
    if (gateway) await refreshGatewayCatalog(accountId);
    const ledger = await loadLedger(accountId, sessionId);
    const entries = catalog();
    const selected =
      entries.find((entry) => entry.id === ledger.modelId) ??
      (gatewayDefaultRef ? entries.find((entry) => entry.id === gatewayDefaultRef) : undefined) ??
      entries[0] ?? null;
    return { entry: selected, ledger };
  };

  const getBudget = async (
    accountId: string,
    sessionId = DEFAULT_SESSION,
  ): Promise<BudgetView> => {
    assertAccount(accountId);
    const session = normalizeSession(sessionId);
    const ledger = await loadLedger(accountId, session);
    return ledgerView(ledger, budgetCny);
  };

  const reserveBudget = async (
    accountId: string,
    reservationOptions: BudgetReservationOptions,
  ): Promise<BudgetReservation> => {
    assertAccount(accountId);
    const sessionId = normalizeSession(reservationOptions.sessionId);
    const requested = nonNegative(reservationOptions.cny);
    if (!Number.isFinite(requested) || requested < 0)
      throw new ApiFailure("BUDGET_INVALID", 400, "预留金额不合法。");
    return withLedger(accountId, sessionId, (ledger) => {
      const view = ledgerView(ledger, budgetCny);
      if (
        view.exhausted ||
        view.spentCny + view.estUnknownCny + view.reservedCny + requested >
          budgetCny + 1e-9
      )
        throw new ApiFailure(
          "BUDGET_EXCEEDED",
          402,
          `本会话模型费用已达硬上限 ¥${budgetCny.toFixed(1)}，拒绝继续调用。`,
        );
      const id = randomUUID();
      ledger.reservations[id] = {
        cny: roundCny(requested),
        at: now().toISOString(),
        purpose: reservationOptions.purpose
          ? text(reservationOptions.purpose, 120)
          : undefined,
      };
      return {
        id,
        accountId,
        sessionId,
        cny: roundCny(requested),
        purpose: reservationOptions.purpose,
      };
    });
  };

  const settleBudget = async (
    reservation: BudgetReservation,
    settlement: BudgetSettlement = {},
  ): Promise<void> => {
    return withLedger(reservation.accountId, reservation.sessionId, (ledger) => {
      const held = ledger.reservations[reservation.id];
      if (!held) return;
      delete ledger.reservations[reservation.id];
      const cost = settlement.costCny;
      const known =
        settlement.usageKnown !== false &&
        typeof cost === "number" &&
        Number.isFinite(cost) &&
        cost >= 0;
      if (known) ledger.spentCny += cost;
      else {
        ledger.estUnknownCny += held.cny;
        ledger.unknownCalls += 1;
      }
      ledger.calls += Math.max(0, Math.floor(settlement.calls ?? 1));
      if (Number.isFinite(settlement.promptTokens))
        ledger.promptTokens += Math.max(0, Math.floor(Number(settlement.promptTokens)));
      if (Number.isFinite(settlement.completionTokens))
        ledger.completionTokens += Math.max(
          0,
          Math.floor(Number(settlement.completionTokens)),
        );
    });
  };

  const releaseBudget = async (
    reservation: BudgetReservation,
  ): Promise<void> => {
    return withLedger(reservation.accountId, reservation.sessionId, (ledger) => {
      delete ledger.reservations[reservation.id];
    });
  };

  /** 切换候选时在会话锁内一次性调整预留（先释放旧预留再按新候选峰值价重算）。 */
  const rebookBudget = async (
    previous: BudgetReservation,
    accountId: string,
    sessionId: string,
    cny: number,
    purpose?: string,
  ): Promise<BudgetReservation> => {
    const requested = roundCny(nonNegative(cny));
    return withLedger(accountId, sessionId, (ledger) => {
      const held = ledger.reservations[previous.id];
      const transferred = held ? nonNegative(held.cny) : 0;
      const spent = nonNegative(ledger.spentCny);
      const unknown = nonNegative(ledger.estUnknownCny);
      const reservedOthers = Math.max(0, sumReserved(ledger) - transferred);
      if (
        !Number.isFinite(requested) ||
        requested < 0 ||
        spent + unknown + reservedOthers + requested > budgetCny + 1e-9
      )
        throw new ApiFailure(
          "BUDGET_EXCEEDED",
          402,
          `本会话模型费用已达硬上限 ¥${budgetCny.toFixed(1)}，拒绝继续调用。`,
        );
      if (held) delete ledger.reservations[previous.id];
      const id = randomUUID();
      ledger.reservations[id] = {
        cny: requested,
        at: now().toISOString(),
        purpose: purpose ? text(purpose, 120) : undefined,
      };
      return { id, accountId, sessionId, cny: requested, purpose };
    });
  };

  const callLLMWithGateway = async <T = unknown>(
    accountId: string,
    sessionId: string,
    system: string,
    messages: ChatMessage[],
    callOptions: CallLLMOptions,
  ): Promise<CallLLMResult<T>> => {
    if (!gateway)
      throw new ApiFailure("MODEL_NOT_CONFIGURED", 503, "未配置全局模型网关。");
    const ledger = await loadLedger(accountId, sessionId);
    const purposeTag = text(callOptions.purpose, 120);
    const role = /^exam-(generate|grade)/i.test(purposeTag) ? "examiner" : "lecturer";
    const routes = await gateway.resolve(accountId, {
      ...(ledger.modelId ? { ref: ledger.modelId } : {}),
      bench: "curriculum",
      role,
      needVision: false,
      ...(callOptions.preferStrong ? { preferStrong: true } : {}),
      ...(callOptions.preferFastInteractive ? { preferFastInteractive: true } : {}),
    });
    if (!routes.length)
      throw new ApiFailure(
        "MODEL_NOT_CONFIGURED",
        503,
        "未找到可用的模型供应商，请先在设置中启用供应商并配置默认/角色模型。",
      );

    const requestedMax = Math.max(
      1,
      Math.min(65_536, Math.floor(callOptions.maxTokens ?? 2_400)),
    );
    const wantJson = !!callOptions.json;
    const wantStream = typeof callOptions.onDelta === "function" && !wantJson;
    const transportCall = callOptions.transport ?? transport;
    const chatMessages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
      ...(system ? [{ role: "system" as const, content: system }] : []),
      ...messages,
    ];

    const estimateReservation = (
      candidate: CurriculumGatewayCandidate,
      maxTokens: number,
    ): number => {
      const promptBytes = Buffer.byteLength(`${system}\n${JSON.stringify(messages)}`, "utf8");
      const promptTokens = Math.max(1, Math.ceil(promptBytes / 2));
      const rate =
        candidate.price ?? {
          input: pricing.inputPerM,
          output: pricing.outputPerM,
          cacheRead: null,
        };
      const computed =
        (promptTokens * rate.input + maxTokens * rate.output) / 1_000_000;
      const requested = Math.max(
        nonNegative(callOptions.reserveCny),
        computed * (wantJson ? 2 : 1),
      );
      if (!Number.isFinite(requested) || requested < 0)
        throw new ApiFailure("BUDGET_INVALID", 400, "预留金额不合法。");
      return requested;
    };

    const costOfCandidate = (
      candidate: CurriculumGatewayCandidate,
      usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number | null } | null,
    ): { number: number; text: string } | null => {
      if (!usage) return null;
      const rate =
        candidate.price ?? {
          input: pricing.inputPerM,
          output: pricing.outputPerM,
          cacheRead: null,
        };
      const cost =
        (usage.inputTokens * rate.input +
          usage.outputTokens * rate.output +
          (usage.cacheReadTokens ?? 0) * (rate.cacheRead ?? 0)) /
        1_000_000;
      if (!Number.isFinite(cost) || cost < 0) return null;
      const rounded = Number(cost.toFixed(6));
      return { number: rounded, text: rounded.toFixed(6) };
    };

    const readStream = async (
      response: ModelTransportResponse,
      candidate: CurriculumGatewayCandidate,
    ): Promise<{
      content: string;
      usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number | null } | null;
      finishReason: string | null;
    }> => {
      const stream = response.body;
      if (!stream || typeof stream.getReader !== "function") {
        const raw = await response.text();
        const parsed = parseGatewayResponseBody(candidate.api, raw);
        return {
          content: parsed.text,
          usage: parsed.usage
            ? {
                inputTokens: parsed.usage.inputTokens,
                outputTokens: parsed.usage.outputTokens,
                cacheReadTokens: parsed.usage.cacheReadTokens ?? null,
              }
            : null,
          finishReason: parsed.finishReason,
        };
      }
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let content = "";
      let finishReason: string | null = null;
      let usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number | null } | null = null;
      const processLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith(":") || !trimmed.startsWith("data:")) return;
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === "[DONE]") return;
        let chunk: unknown;
        try {
          chunk = JSON.parse(payload);
        } catch {
          return;
        }
        if (!chunk || typeof chunk !== "object" || Array.isArray(chunk)) return;
        const record = chunk as Record<string, any>;
        if (record.usage && typeof record.usage === "object") {
          try {
            const parsedChunk = parseGatewayResponseBody(
              "openai-chat",
              JSON.stringify({ choices: [], usage: record.usage }),
            );
            if (parsedChunk.usage)
              usage = {
                inputTokens: parsedChunk.usage.inputTokens,
                outputTokens: parsedChunk.usage.outputTokens,
                cacheReadTokens: parsedChunk.usage.cacheReadTokens ?? null,
              };
          } catch {
            /* ignore malformed usage chunk */
          }
        }
        const choices = Array.isArray(record.choices) ? record.choices : [];
        const first = choices[0];
        if (first && typeof first === "object") {
          if (typeof first.finish_reason === "string") finishReason = first.finish_reason;
          const deltaContent = first.delta?.content;
          if (typeof deltaContent === "string" && deltaContent) {
            content += deltaContent;
            callOptions.onDelta?.(deltaContent);
          }
        }
      };
      while (true) {
        const { value, done } = await reader.read();
        if (value) {
          buf += decoder.decode(value, { stream: !done });
          let idx = buf.indexOf("\n");
          while (idx !== -1) {
            processLine(buf.slice(0, idx));
            buf = buf.slice(idx + 1);
            idx = buf.indexOf("\n");
          }
        }
        if (done) break;
      }
      if (buf.trim()) processLine(buf);
      return { content, usage, finishReason };
    };

    let activeReservation: BudgetReservation | null = null;
    let resolvedReservation = false;
    let attempts = 0;
    let lastError: unknown = null;
    try {
      for (let index = 0; index < routes.length && attempts < 2; index += 1) {
        const candidate = routes[index]!;
        const isReasoningModel =
          candidate.source === "external_magpie" ||
          /deepseek|r1|thinking|reasoner|o1|o3|o4|gpt-6/i.test(candidate.modelId);
        const effectiveMax = isReasoningModel
          ? Math.max(requestedMax, candidate.source === "external_magpie" ? 24_576 : 16_384)
          : requestedMax;
        const requestedCny = estimateReservation(candidate, effectiveMax);
        const purpose = callOptions.purpose ?? "chat";
        if (!activeReservation) {
          activeReservation = await reserveBudget(accountId, {
            cny: requestedCny,
            sessionId,
            purpose,
          });
        } else {
          activeReservation = await rebookBudget(
            activeReservation,
            accountId,
            sessionId,
            requestedCny,
            purpose,
          );
        }
        const request = buildGatewayRequest(
          {
            api: candidate.api,
            baseURL: candidate.baseURL,
            apiKey: candidate.apiKey,
            session: candidate.session ?? null,
            modelId: candidate.modelId,
          },
          {
            messages: chatMessages,
            maxOutputTokens: effectiveMax,
            temperature:
              typeof callOptions.temperature === "number"
                ? callOptions.temperature
                : 0.4,
            responseFormat: wantJson,
            stream: wantStream && candidate.api === "openai-chat",
          },
        );
        const headers = {
          ...request.headers,
          connection: "close",
          "user-agent": USER_AGENT,
        };
        attempts += 1;
        let response: ModelTransportResponse | null = null;
        let lastTransportErr: unknown = null;
        const maxTransientAttempts = 2;
        for (let transientTry = 0; transientTry < maxTransientAttempts; transientTry += 1) {
          const signal = callOptions.signal ?? AbortSignal.timeout(180_000);
          try {
            const candidateResp = await transportCall(request.url, {
              method: "POST",
              headers,
              body: JSON.stringify(request.body),
              signal,
            });
            if (
              (candidateResp.status === 502 || candidateResp.status === 503 || candidateResp.status === 504) &&
              transientTry + 1 < maxTransientAttempts &&
              !callOptions.signal?.aborted
            ) {
              await candidateResp.body?.cancel?.().catch(() => undefined);
              await new Promise((resolve) => setTimeout(resolve, 1200));
              continue;
            }
            response = candidateResp;
            lastTransportErr = null;
            break;
          } catch (error) {
            lastTransportErr = error;
            if (
              !callOptions.signal?.aborted &&
              !isAbortError(error) &&
              transientTry + 1 < maxTransientAttempts
            ) {
              await new Promise((resolve) => setTimeout(resolve, 1200));
              continue;
            }
            break;
          }
        }
        if (!response) {
          const error = lastTransportErr;
          lastError = error;
          if (callOptions.signal?.aborted || isAbortError(error)) {
            await settleBudget(activeReservation, { usageKnown: false });
            resolvedReservation = true;
            const reason = isAbortError(error)
              ? "超时"
              : scrub(
                  (error as { cause?: { code?: unknown } })?.cause?.code ??
                    (error as Error)?.message ??
                    error,
                );
            throw new ApiFailure(
              "MODEL_UNREACHABLE",
              502,
              `${candidate.providerLabel}（${candidate.modelId}）不可达（${reason || "网络错误"}）。`,
            );
          }
          const more = index + 1 < routes.length && attempts < 2;
          if (more) continue;
          await releaseBudget(activeReservation);
          resolvedReservation = true;
          const reason = scrub(
            (error as { cause?: { code?: unknown } })?.cause?.code ??
              (error as Error)?.message ??
              error,
          );
          throw new ApiFailure(
            "MODEL_UNREACHABLE",
            502,
            `${candidate.providerLabel}（${candidate.modelId}）不可达（${reason || "网络错误"}）。`,
          );
        }
        if (response.headers && gateway.onResponseHeaders) {
          try {
            await gateway.onResponseHeaders({
              account: accountId,
              providerId: candidate.providerId,
              status: response.status,
              headers: response.headers,
            });
          } catch {
            /* 限流快照失败不影响调用 */
          }
        }
        if (response.status === 429) {
          await response.body?.cancel?.().catch(() => undefined);
          const more = index + 1 < routes.length && attempts < 2;
          if (more) continue;
          await releaseBudget(activeReservation);
          resolvedReservation = true;
          throw new ApiFailure(
            "MODEL_ERROR",
            502,
            `${candidate.providerLabel}（${candidate.modelId}）返回 429 限流。`,
          );
        }
        if (!response.ok) {
          const raw = await response.text().catch(() => "");
          let parsedError: ReturnType<typeof parseGatewayResponseBody> | null = null;
          try {
            parsedError = parseGatewayResponseBody(candidate.api, raw);
          } catch {
            parsedError = null;
          }
          const usage = parsedError?.usage
            ? {
                inputTokens: parsedError.usage.inputTokens,
                outputTokens: parsedError.usage.outputTokens,
                cacheReadTokens: parsedError.usage.cacheReadTokens ?? null,
              }
            : null;
          const cost = costOfCandidate(candidate, usage);
          if (usage && cost) {
            await settleBudget(activeReservation, {
              costCny: cost.number,
              usageKnown: true,
              promptTokens: usage.inputTokens,
              completionTokens: usage.outputTokens,
            });
          } else if (response.status >= 500) {
            await settleBudget(activeReservation, { usageKnown: false });
          } else {
            await releaseBudget(activeReservation);
          }
          resolvedReservation = true;
          if (gateway.record) {
            await gateway
              .record({
                account: accountId,
                dossier: null,
                run: null,
                provider: candidate.providerId,
                model: candidate.modelId,
                known: usage !== null,
                inputTokens: usage?.inputTokens ?? null,
                outputTokens: usage?.outputTokens ?? null,
                cacheReadTokens: usage?.cacheReadTokens ?? null,
                cacheWriteTokens: null,
                costCny: cost?.text ?? null,
                purpose: "curriculum_chat",
              })
              .catch(() => undefined);
          }
          const message = scrub(raw.slice(0, 200));
          throw new ApiFailure(
            "MODEL_ERROR",
            response.status === 401 ? 503 : 502,
            `${candidate.providerLabel}（${candidate.modelId}）返回 ${response.status}${message ? `：${message}` : ""}`,
          );
        }

        let content: string;
        let usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number | null } | null;
        let finishReason: string | null;
        try {
          if (wantStream && candidate.api === "openai-chat" && response.body) {
            const streamed = await readStream(response, candidate);
            content = streamed.content;
            usage = streamed.usage;
            finishReason = streamed.finishReason;
          } else {
            const raw = await response.text();
            const parsed = parseGatewayResponseBody(candidate.api, raw);
            content = parsed.text;
            usage = parsed.usage
              ? {
                  inputTokens: parsed.usage.inputTokens,
                  outputTokens: parsed.usage.outputTokens,
                  cacheReadTokens: parsed.usage.cacheReadTokens ?? null,
                }
              : null;
            finishReason = parsed.finishReason;
            if (wantStream) callOptions.onDelta?.(content);
          }
        } catch (error) {
          await settleBudget(activeReservation, { usageKnown: false });
          resolvedReservation = true;
          if (gateway.record) {
            await gateway
              .record({
                account: accountId,
                dossier: null,
                run: null,
                provider: candidate.providerId,
                model: candidate.modelId,
                known: false,
                inputTokens: null,
                outputTokens: null,
                cacheReadTokens: null,
                cacheWriteTokens: null,
                costCny: null,
                purpose: "curriculum_chat",
              })
              .catch(() => undefined);
          }
          if (isAbortError(error) || callOptions.signal?.aborted)
            throw new ApiFailure(
              "MODEL_UNREACHABLE",
              502,
              `${candidate.providerLabel}（${candidate.modelId}）不可达（超时）。`,
            );
          throw new ApiFailure(
            "MODEL_BAD_RESPONSE",
            502,
            `${candidate.providerLabel}（${candidate.modelId}）没有返回合法响应。`,
          );
        }
        void finishReason;
        const usageKnown = usage !== null;
        const cost = costOfCandidate(candidate, usage);
        if (usageKnown && cost) {
          await settleBudget(activeReservation, {
            costCny: cost.number,
            usageKnown: true,
            promptTokens: usage!.inputTokens,
            completionTokens: usage!.outputTokens,
          });
        } else if (usageKnown) {
          await settleBudget(activeReservation, { usageKnown: false });
        } else {
          await settleBudget(activeReservation, { usageKnown: false });
        }
        resolvedReservation = true;
        if (gateway.record) {
          await gateway
            .record({
              account: accountId,
              dossier: null,
              run: null,
              provider: candidate.providerId,
              model: candidate.modelId,
              known: usageKnown,
              inputTokens: usage?.inputTokens ?? null,
              outputTokens: usage?.outputTokens ?? null,
              cacheReadTokens: usage?.cacheReadTokens ?? null,
              cacheWriteTokens: null,
              costCny: cost?.text ?? null,
              purpose: "curriculum_chat",
            })
            .catch(() => undefined);
        }
        const modelUsage: ModelUsage = usageKnown
          ? { prompt: usage!.inputTokens, completion: usage!.outputTokens }
          : "unknown";
        if (!wantJson) {
          return {
            content: content as T,
            usage: modelUsage,
            model: candidate.ref,
            provider: candidate.providerId,
            costCny: cost?.number ?? null,
            usageKnown,
          };
        }
        const parsedJson = parseJsonLoose(content);
        if (parsedJson === null)
          throw new ApiFailure(
            "MODEL_BAD_JSON",
            502,
            `模型（${candidate.modelId} · ${purposeTag || "chat"}）没有返回可解析的 JSON，请重试。`,
          );
        return {
          content: parsedJson as T,
          usage: modelUsage,
          model: candidate.ref,
          provider: candidate.providerId,
          costCny: cost?.number ?? null,
          usageKnown,
        };
      }
      if (lastError instanceof ApiFailure) throw lastError;
      throw new ApiFailure(
        "MODEL_UNREACHABLE",
        502,
        "所有候选模型均不可用。",
      );
    } finally {
      if (activeReservation && !resolvedReservation)
        await releaseBudget(activeReservation).catch(() => {});
    }
  };

  const getHealth = async (
    accountId: string,
    sessionId = DEFAULT_SESSION,
  ): Promise<ModelHealth> => {
    assertAccount(accountId);
    const session = normalizeSession(sessionId);
    if (gateway) await refreshGatewayCatalog(accountId);
    await probeMagpie();
    const { entry, ledger } = await selectedModel(accountId, session);
    const view = ledgerView(ledger, budgetCny);
    const selectedId = entry?.id ?? "";
    const configured = entry ? available(entry) : false;
    const ready = configured && !view.exhausted;
    return {
      ok: ready,
      deepseekReady: ready,
      deepseekConfigured: configured,
      magpieReady,
      model: entry?.model ?? "deepseek-chat",
      modelId: selectedId,
      provider: entry?.provider ?? "deepseek-official",
      providerLabel: entry?.providerLabel ?? "DeepSeek 官方",
      models: publicModels(selectedId),
      pricing,
      budgetCny,
      spentCny: view.spentCny,
      reservedCny: view.reservedCny,
      remainingCny: view.remainingCny,
      estUnknownCny: view.estUnknownCny,
      usageKnown: view.usageKnown,
      unknownCalls: view.unknownCalls,
      calls: view.calls,
      promptTokens: view.promptTokens,
      completionTokens: view.completionTokens,
      exhausted: view.exhausted,
    };
  };

  const selectModel = async (
    accountId: string,
    modelId: string,
    sessionId = DEFAULT_SESSION,
  ): Promise<{
    ok: true;
    modelId: string;
    model: string;
    provider: string;
    providerLabel: string;
    models: PublicModelCatalogItem[];
  }> => {
    assertAccount(accountId);
    const session = normalizeSession(sessionId);
    if (gateway) await refreshGatewayCatalog(accountId, true);
    await probeMagpie();
    const id = text(modelId, 200);
    const entries = catalog();
    const found = entries.find((entry) => entry.id === id);
    if (!found)
      throw new ApiFailure("MODEL_NOT_FOUND", 400, `未找到模型：${id}`);
    await withLedger(accountId, session, (ledger) => {
      ledger.modelId = found.id;
    });
    return {
      ok: true,
      modelId: found.id,
      model: found.model,
      provider: found.provider,
      providerLabel: found.providerLabel,
      models: publicModels(found.id),
    };
  };

  const reserveForCall = async (
    accountId: string,
    sessionId: string,
    system: string,
    messages: ChatMessage[],
    outputTokens: number,
    json: boolean,
    explicitReserve?: number,
  ): Promise<BudgetReservation> => {
    const promptBytes = Buffer.byteLength(
      `${system}\n${JSON.stringify(messages)}`,
      "utf8",
    );
    const promptTokens = Math.max(1, Math.ceil(promptBytes / 2));
    const computed =
      (promptTokens * pricing.inputPerM + outputTokens * pricing.outputPerM) /
      1_000_000;
    // json 模式可能因上游不支持 response_format 再发一次；预留两次最坏成本。
    const requested = Math.max(
      nonNegative(explicitReserve),
      computed * (json ? 2 : 1),
    );
    return reserveBudget(accountId, {
      cny: requested,
      sessionId,
      purpose: "chat",
    });
  };

  const callLLM = async <T = unknown>(
    accountId: string,
    callOptions: CallLLMOptions,
  ): Promise<CallLLMResult<T>> => {
    assertAccount(accountId);
    const sessionId = normalizeSession(callOptions.sessionId);
    const system = text(callOptions.system, 20_000);
    const messages = Array.isArray(callOptions.messages)
      ? callOptions.messages
          .filter(
            (message): message is ChatMessage =>
              isRecord(message) &&
              ["system", "user", "assistant"].includes(text(message.role, 20)) &&
              typeof message.content === "string",
          )
          .slice(-40)
          .map((message) => ({
            role: message.role,
            content: message.content.slice(0, 40_000),
          }))
      : [];
    if (!messages.length)
      throw new ApiFailure("MODEL_MESSAGES_EMPTY", 400, "缺少要发送给模型的消息。");

    if (gateway)
      return callLLMWithGateway<T>(accountId, sessionId, system, messages, callOptions);

    const { entry: baseEntry } = await selectedModel(accountId, sessionId);
    let entry = baseEntry;
    if ((callOptions.preferFastInteractive || callOptions.preferStrong) && probeEnabled && !discovered.length) {
      await probeMagpie().catch(() => false);
    }
    if (callOptions.preferFastInteractive && entry) {
      const fastOrder = [
        "opencode-go/claude-haiku-5-5",
        "xiaomi/mimo-v2.6-flash",
        "codex/gpt-6.2-sol",
      ];
      const all = catalog();
      for (const wanted of fastOrder) {
        const hit = all.find(
          (item) =>
            available(item) &&
            (item.id === wanted || item.apiModel === wanted || item.id === `magpie:${wanted}` || item.model === wanted),
        );
        if (hit) {
          entry = hit;
          break;
        }
      }
    } else if (callOptions.preferStrong && entry && /flash/i.test(entry.model)) {
      const strongOrder = [
        "codex/gpt-6.2-sol",
        "opencode-go/kimi-k3.1-pro",
        "xiaomi/mimo-v2.6-pro",
        "codex/gpt-6.2-astra",
      ];
      const all = catalog();
      for (const wanted of strongOrder) {
        const hit = all.find(
          (item) =>
            available(item) &&
            (item.apiModel === wanted || item.id === `magpie:${wanted}` || item.model === wanted),
        );
        if (hit) {
          entry = hit;
          break;
        }
      }
    }
    if (!entry)
      throw new ApiFailure(
        "MODEL_NOT_CONFIGURED",
        503,
        "未找到可用的 Magpie 网关或 DeepSeek 密钥，无法调用真实模型。",
      );
    if (!entry.isLocalGateway && !entry.key)
      throw new ApiFailure(
        "MODEL_NOT_CONFIGURED",
        503,
        "DeepSeek 官方密钥未配置。",
      );

    const requestedMax = Math.max(
      1,
      Math.min(65_536, Math.floor(callOptions.maxTokens ?? 2_400)),
    );
    const effectiveMax = entry.isLocalGateway
      ? Math.max(requestedMax, 24_576)
      : requestedMax;
    const wantJson = !!callOptions.json;
    const wantStream = typeof callOptions.onDelta === "function" && !wantJson;
    const reservation = await reserveForCall(
      accountId,
      sessionId,
      system,
      messages,
      effectiveMax,
      wantJson,
      callOptions.reserveCny,
    );

    const headers: Record<string, string> = {
      "content-type": "application/json",
      connection: "close",
      "user-agent": USER_AGENT,
    };
    if (entry.key) headers.authorization = `Bearer ${entry.key}`;
    if (entry.session) headers["x-opencode-session"] = entry.session;

    const bodyFor = (withJsonFormat: boolean): Record<string, unknown> => {
      const body: Record<string, unknown> = {
        model: entry.apiModel || entry.model,
        temperature:
          typeof callOptions.temperature === "number"
            ? callOptions.temperature
            : 0.4,
        max_tokens: effectiveMax,
        stream: wantStream,
        messages: [
          ...(system ? [{ role: "system", content: system }] : []),
          ...messages,
        ],
      };
      if (withJsonFormat) body.response_format = { type: "json_object" };
      return body;
    };

    const transportCall =
      callOptions.transport ?? transport;

    const readSseResponse = async (
      response: ModelTransportResponse,
    ): Promise<{ content: string; usageRaw: Record<string, unknown> | null }> => {
      const stream = response.body;
      if (!stream || typeof stream.getReader !== "function") {
        const raw = await response.text();
        let parsed: Record<string, unknown> | null = null;
        try {
          const obj = JSON.parse(raw);
          parsed = isRecord(obj) ? obj : null;
        } catch {
          parsed = null;
        }
        const choice = Array.isArray(parsed?.choices) ? parsed.choices[0] : null;
        const content =
          isRecord(choice) && isRecord(choice.message) && typeof choice.message.content === "string"
            ? choice.message.content
            : "";
        if (content) callOptions.onDelta?.(content);
        return {
          content,
          usageRaw: isRecord(parsed?.usage) ? parsed.usage : null,
        };
      }
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let content = "";
      let usageRaw: Record<string, unknown> | null = null;
      const processLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith(":") || !trimmed.startsWith("data:")) return;
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === "[DONE]") return;
        let chunk: unknown;
        try {
          chunk = JSON.parse(payload);
        } catch {
          return;
        }
        if (!isRecord(chunk)) return;
        if (isRecord(chunk.usage)) usageRaw = chunk.usage;
        const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
        const first = choices[0];
        if (isRecord(first) && isRecord(first.delta) && typeof first.delta.content === "string") {
          const piece = first.delta.content;
          if (piece) {
            content += piece;
            callOptions.onDelta?.(piece);
          }
        }
      };
      while (true) {
        const { value, done } = await reader.read();
        if (value) {
          buf += decoder.decode(value, { stream: !done });
          let idx = buf.indexOf("\n");
          while (idx !== -1) {
            processLine(buf.slice(0, idx));
            buf = buf.slice(idx + 1);
            idx = buf.indexOf("\n");
          }
        }
        if (done) break;
      }
      if (buf.trim()) processLine(buf);
      return { content, usageRaw };
    };

    const doFetch = async (
      withJsonFormat: boolean,
    ): Promise<{
      response: ModelTransportResponse;
      raw: string;
      streamed?: { content: string; usageRaw: Record<string, unknown> | null };
      body: Record<string, unknown>;
    }> => {
      const body = bodyFor(withJsonFormat);
      let lastError: unknown = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const signal = callOptions.signal ?? AbortSignal.timeout(180_000);
          const response = await transportCall(entry.url, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal,
          });
          if (wantStream && response.ok) {
            const streamed = await readSseResponse(response);
            return { response, raw: "", streamed, body };
          }
          return { response, raw: await response.text(), body };
        } catch (error) {
          lastError = error;
          if (attempt === 0 && !isAbortError(error)) {
            await new Promise((resolve) => setTimeout(resolve, 800));
            continue;
          }
          break;
        }
      }
      throw lastError ?? new Error("model transport failed");
    };

    let settled = false;
    const settleUnknown = async () => {
      if (settled) return;
      settled = true;
      await settleBudget(reservation, { usageKnown: false });
    };
    const release = async () => {
      if (settled) return;
      settled = true;
      await releaseBudget(reservation);
    };

    try {
      let fetched: Awaited<ReturnType<typeof doFetch>>;
      try {
        fetched = await doFetch(wantJson);
      } catch (error) {
        await settleUnknown().catch(() => {});
        const reason = isAbortError(error)
          ? "超时"
          : scrub(
              (error as { cause?: { code?: unknown } })?.cause?.code ??
                (error as Error)?.message ??
                error,
            );
        throw new ApiFailure(
          "MODEL_UNREACHABLE",
          502,
          `${entry.providerLabel}（${entry.model}）不可达（${reason || "网络错误"}）。`,
        );
      }

      // 部分 OpenCode Go 模型不支持 response_format=json_object，400 时退回纯提示。
      if (!fetched.response.ok && fetched.response.status === 400 && wantJson) {
        try {
          fetched = await doFetch(false);
        } catch (error) {
          await settleUnknown().catch(() => {});
          throw new ApiFailure(
            "MODEL_UNREACHABLE",
            502,
            `${entry.providerLabel}（${entry.model}）不可达（${scrub(
              (error as Error)?.message ?? error,
            )}）。`,
          );
        }
      }

      let data: Record<string, unknown> | null = null;
      if (!fetched.streamed) {
        try {
          const parsed = JSON.parse(fetched.raw);
          data = isRecord(parsed) ? parsed : null;
        } catch {
          data = null;
        }
      }

      const usageRaw = fetched.streamed
        ? fetched.streamed.usageRaw
        : isRecord(data?.usage)
          ? data.usage
          : null;
      const promptTokens = Number(usageRaw?.prompt_tokens);
      const completionTokens = Number(usageRaw?.completion_tokens);
      const usageKnown =
        Number.isFinite(promptTokens) && Number.isFinite(completionTokens);
      let costCny: number | null = null;
      if (usageKnown) {
        costCny =
          (promptTokens * pricing.inputPerM +
            completionTokens * pricing.outputPerM) /
          1_000_000;
        settled = true;
        await settleBudget(reservation, {
          costCny,
          usageKnown: true,
          promptTokens,
          completionTokens,
        });
      } else if (fetched.response.ok || fetched.response.status >= 500) {
        await settleUnknown();
      } else {
        await release();
      }

      if (!fetched.response.ok) {
        const message = scrub(
          (isRecord(data?.error) ? data.error.message : undefined) ??
            data?.message ??
            fetched.raw.slice(0, 200),
        );
        throw new ApiFailure(
          "MODEL_ERROR",
          fetched.response.status === 401 ? 503 : 502,
          `${entry.providerLabel}（${entry.model}）返回 ${fetched.response.status}${message ? `：${message}` : ""}`,
        );
      }
      if (fetched.streamed) {
        const usage: ModelUsage = usageKnown
          ? { prompt: promptTokens, completion: completionTokens }
          : "unknown";
        return {
          content: fetched.streamed.content as T,
          usage,
          model: entry.id,
          provider: entry.provider,
          costCny,
          usageKnown,
        };
      }
      if (!data)
        throw new ApiFailure(
          "MODEL_BAD_RESPONSE",
          502,
          `${entry.providerLabel}（${entry.model}）没有返回合法 JSON。`,
        );

      const choice = Array.isArray(data.choices) ? data.choices[0] : null;
      const content = isRecord(choice) && isRecord(choice.message)
        ? choice.message.content
        : "";
      if (typeof content !== "string")
        throw new ApiFailure(
          "MODEL_BAD_RESPONSE",
          502,
          `${entry.providerLabel}（${entry.model}）没有返回文本。`,
        );

      const usage: ModelUsage = usageKnown
        ? { prompt: promptTokens, completion: completionTokens }
        : "unknown";

      if (!wantJson) {
        return {
          content: content as T,
          usage,
          model: entry.id,
          provider: entry.provider,
          costCny,
          usageKnown,
        };
      }
      const parsedJson = parseJsonLoose(content);
      if (parsedJson === null)
        throw new ApiFailure(
          "MODEL_BAD_JSON",
          502,
          `模型（${entry.model} · ${text(callOptions.purpose, 80) || "chat"}）没有返回可解析的 JSON，请重试。`,
        );
      return {
        content: parsedJson as T,
        usage,
        model: entry.id,
        provider: entry.provider,
        costCny,
        usageKnown,
      };
    } finally {
      if (!settled) await release().catch(() => {});
    }
  };

  return {
    getHealth,
    selectModel,
    callLLM,
    getBudget,
    reserveBudget,
    settleBudget,
    releaseBudget,
    probeMagpie: () => probeMagpie(true),
  };
}
