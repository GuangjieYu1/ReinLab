/**
 * 内置轻量模型网关（Lite Magpie）与用量计量。
 * 架构：design/prd/56a-settings-infra-gateway-arch.md §2。
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import {
  QuotaResult as QuotaResultSchema,
  UsageQuery as UsageQuerySchema,
  type GatewayStatus,
  type ModelEntry,
  type Provider,
  type ProviderApi,
  type ProviderRuntime,
  type QuotaConfig,
  type QuotaResult,
  type UsageQuery,
  type UsageSummary,
  type UsageTotals,
} from "@reinlab/contracts";
import type { Database } from "../db/database";
import { ApiFailure } from "../api/errors";
import { recordUsage, type UsagePurpose } from "../run/usage";
import {
  isLoopbackBaseURL,
  listProviderAccess,
  normalizeProviderBase,
  parseRef,
  type ProviderAccess,
  type SettingsDeps,
} from "./service";

export type GatewayClock = () => Date | number;

export type GatewayRuntimeOptions = {
  now?: GatewayClock;
  fetch?: typeof fetch;
  home?: string;
};

export type GatewayCoreDeps = {
  db: Database;
  settings: SettingsDeps;
} & GatewayRuntimeOptions;

export type GatewayContext = {
  client?: pg.PoolClient;
  db?: Database;
  settings: SettingsDeps;
  account: string;
  bench?: string;
  role?: string | null;
  dossier?: string | null;
  run?: string | null;
  purpose?: UsagePurpose;
  needVision?: boolean;
  budgetGuard?: GatewayBudgetGuard | null;
  signal?: AbortSignal;
  now?: GatewayClock;
  fetch?: typeof fetch;
  home?: string;
};

export type GatewayBudgetGuard = {
  reserve: (input: {
    account: string;
    dossier: string | null;
    run: string | null;
    requestKey: string;
    reservedCny?: number | null;
    inputTokensUpper: number;
    outputTokensUpper: number;
  }) => Promise<unknown>;
  settle: (input: {
    account: string;
    dossier: string | null;
    run: string | null;
    requestKey: string;
    known: boolean;
    actualCny: number | null;
    usage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number };
    reservation?: unknown;
  }) => Promise<unknown>;
  release: (input: {
    account: string;
    dossier: string | null;
    run: string | null;
    requestKey: string;
    reservation?: unknown;
  }) => Promise<unknown>;
};

export type GatewaySelection = {
  ref?: string | null;
  bench?: string;
  role?: string | null;
  protocol?: ProviderApi | null;
  needVision?: boolean;
};

export type GatewayRoute = {
  ref: string;
  providerId: string;
  modelId: string;
  providerLabel: string;
  modelName: string;
  api: ProviderApi;
  baseURL: string;
  apiKey: string | null;
  session: string | null;
  price: ModelEntry["price"];
  vision: boolean;
  reasoning: boolean;
  source: Provider["source"];
  priority: number;
  fallbackProviderId: string | null;
  quotaConfig: QuotaConfig;
  enabled: boolean;
};

export type GatewayChatMessage = { role: "system" | "user" | "assistant"; content: string };

export type GatewayChatInput = {
  messages: GatewayChatMessage[];
  maxOutputTokens?: number;
  temperature?: number;
  ref?: string | null;
  responseFormat?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  extra?: Record<string, unknown>;
  selection?: GatewaySelection;
};

export type GatewayChatUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
};

export type GatewayChatResult = {
  text: string;
  finishReason: string | null;
  ref: string;
  providerId: string;
  modelId: string;
  usage: GatewayChatUsage | null;
  costCny: number | null;
  raw?: unknown;
};

export class GatewayChatError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
    readonly code = "GATEWAY_ERROR",
  ) {
    super(message);
    this.name = "GatewayChatError";
  }
}

const toMs = (value: Date | number): number => (value instanceof Date ? value.getTime() : Number(value));

export const nowOf = (options: { now?: GatewayClock } = {}): Date => {
  const value = options.now ? options.now() : Date.now();
  const ms = toMs(value);
  return new Date(Number.isFinite(ms) ? ms : Date.now());
};

const isoOrNull = (value: unknown): string | null => {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (typeof value === "string") {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  return null;
};

const toIso = (value: unknown): string | null => isoOrNull(value);

const nonNegInt = (value: unknown): number | null => {
  const numeric = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
  return Number.isSafeInteger(numeric) && numeric >= 0 ? numeric : null;
};

const finiteNumberText = (value: unknown): number | null => {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const text = value.trim();
    if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(text)) return null;
    const numeric = Number(text);
    return Number.isFinite(numeric) ? numeric : null;
  }
  return null;
};

// ── 限流响应头 / 运行时状态快照 ─────────────────────────────────────

export type RateLimitSnapshot = {
  remainingRequests: number | null;
  remainingTokens: number | null;
  resetRequestsAt: string | null;
  resetTokensAt: string | null;
  retryAfterAt?: string | null;
};

export type ParsedRateLimitHeaders = {
  hasHeaders: boolean;
  remainingRequests: number | null;
  remainingTokens: number | null;
  resetRequestsAt: string | null;
  resetTokensAt: string | null;
  retryAfterAt: string | null;
  cooldownUntil: string | null;
  snapshot: RateLimitSnapshot | null;
};

type HeadersLike = Headers | Record<string, string | string[] | undefined>;

const headerGetter = (headers: HeadersLike): ((name: string) => string | null) => {
  if (typeof (headers as Headers).get === "function") {
    const h = headers as Headers;
    return (name) => h.get(name);
  }
  const record = headers as Record<string, string | string[] | undefined>;
  const lowered = new Map<string, string>();
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) continue;
    lowered.set(key.toLowerCase(), Array.isArray(value) ? value.join(", ") : String(value));
  }
  return (name) => lowered.get(name.toLowerCase()) ?? null;
};

const parseResetTime = (raw: string | null, nowMs: number): number | null => {
  if (raw === null) return null;
  const value = raw.trim();
  if (!value) return null;
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return null;
    if (numeric >= 1e12) return numeric;
    if (numeric >= 1e9) return numeric * 1000;
    return nowMs + numeric * 1000;
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(value)) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  // 时长：如 1s / 6m0s / 1.5s / 500ms / 2h / 1d
  const match = /^(?:(\d+(?:\.\d+)?)d)?(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/i.exec(
    value,
  );
  if (!match || match.slice(1).every((part) => part === undefined)) return null;
  const days = Number(match[1] ?? 0);
  const hours = Number(match[2] ?? 0);
  const minutes = Number(match[3] ?? 0);
  const seconds = Number(match[4] ?? 0);
  const millis = Number(match[5] ?? 0);
  const total = (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000 + millis;
  return Number.isFinite(total) ? nowMs + total : null;
};

const parseRetryAfterTime = (raw: string | null, nowMs: number): number | null => {
  if (raw === null) return null;
  const value = raw.trim();
  if (!value) return null;
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    const seconds = Number(value);
    return Number.isFinite(seconds) && seconds >= 0 ? nowMs + seconds * 1000 : null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

export function parseRateLimitHeaders(
  headers: HeadersLike,
  status: number,
  nowMs: number,
): ParsedRateLimitHeaders {
  const get = headerGetter(headers);
  const rawRemainingRequests = get("x-ratelimit-remaining-requests");
  const rawRemainingTokens = get("x-ratelimit-remaining-tokens");
  const rawResetRequests = get("x-ratelimit-reset-requests");
  const rawResetTokens = get("x-ratelimit-reset-tokens");
  const rawRetryAfter = get("retry-after");
  const hasHeaders =
    rawRemainingRequests !== null ||
    rawRemainingTokens !== null ||
    rawResetRequests !== null ||
    rawResetTokens !== null ||
    rawRetryAfter !== null;
  const remainingRequests = nonNegInt(rawRemainingRequests);
  const remainingTokens = nonNegInt(rawRemainingTokens);
  const resetRequestsMs = parseResetTime(rawResetRequests, nowMs);
  const resetTokensMs = parseResetTime(rawResetTokens, nowMs);
  const retryAfterMs = parseRetryAfterTime(rawRetryAfter, nowMs);
  const resetRequestsAt = resetRequestsMs === null ? null : new Date(resetRequestsMs).toISOString();
  const resetTokensAt = resetTokensMs === null ? null : new Date(resetTokensMs).toISOString();
  const retryAfterAt = retryAfterMs === null ? null : new Date(retryAfterMs).toISOString();
  let cooldownUntil: string | null = null;
  if (status === 429) {
    let cooldownMs = retryAfterMs;
    if (cooldownMs === null) {
      const resets = [resetRequestsMs, resetTokensMs].filter((v): v is number => v !== null);
      if (resets.length) cooldownMs = Math.max(...resets);
    }
    if (cooldownMs === null) cooldownMs = nowMs + 60_000;
    cooldownUntil = new Date(cooldownMs).toISOString();
  }
  const snapshot: RateLimitSnapshot | null = hasHeaders
    ? {
        remainingRequests,
        remainingTokens,
        resetRequestsAt,
        resetTokensAt,
        ...(retryAfterAt ? { retryAfterAt } : {}),
      }
    : null;
  return {
    hasHeaders,
    remainingRequests,
    remainingTokens,
    resetRequestsAt,
    resetTokensAt,
    retryAfterAt,
    cooldownUntil,
    snapshot,
  };
}

type RuntimeMemory = {
  headersAt: number | null;
  rateLimits: RateLimitSnapshot | null;
  cooldownUntil: number | null;
  quota: QuotaResult | null;
  quotaAt: number | null;
  lastError: string | null;
  errorAt: number | null;
};

const runtimeMemory = new Map<string, RuntimeMemory>();
const memKey = (account: string, providerId: string) => `${account}\u0000${providerId}`;

export const clearRuntimeMemory = () => {
  runtimeMemory.clear();
};

const memoryOf = (account: string, providerId: string): RuntimeMemory => {
  const key = memKey(account, providerId);
  let entry = runtimeMemory.get(key);
  if (!entry) {
    entry = {
      headersAt: null,
      rateLimits: null,
      cooldownUntil: null,
      quota: null,
      quotaAt: null,
      lastError: null,
      errorAt: null,
    };
    runtimeMemory.set(key, entry);
  }
  return entry;
};

const runtimeErrorCode = (status: number): string | null =>
  Number.isInteger(status) && status >= 400 && status <= 599 ? `HTTP_${status}` : null;

export async function recordRateLimitHeadersWithClient(
  client: pg.PoolClient,
  account: string,
  providerId: string,
  status: number,
  headers: HeadersLike,
  nowMs: number = Date.now(),
): Promise<void> {
  const parsed = parseRateLimitHeaders(headers, status, nowMs);
  const errorCode = runtimeErrorCode(status);
  const cooldownMs = parsed.cooldownUntil ? Date.parse(parsed.cooldownUntil) : null;
  const cooldown = cooldownMs !== null && Number.isFinite(cooldownMs) ? new Date(cooldownMs) : null;
  const shouldWrite = parsed.hasHeaders || status === 429 || errorCode !== null;
  if (!shouldWrite) return;

  const memory = memoryOf(account, providerId);
  if (parsed.hasHeaders && (memory.headersAt === null || nowMs >= memory.headersAt)) {
    memory.headersAt = nowMs;
    memory.rateLimits = parsed.snapshot;
  }
  if (cooldown) {
    const ms = cooldown.getTime();
    memory.cooldownUntil = memory.cooldownUntil === null ? ms : Math.max(memory.cooldownUntil, ms);
  }
  if (errorCode && (memory.errorAt === null || nowMs >= memory.errorAt)) {
    memory.lastError = errorCode;
    memory.errorAt = nowMs;
  }

  await client.query(
    `insert into provider_runtime_state(
       account_id,provider_id,rate_limits,headers_at,cooldown_until,last_error,error_at
     ) values($1,$2,$3::jsonb,$4,$5,$6,$7)
     on conflict(account_id,provider_id) do update set
       rate_limits = case
         when excluded.headers_at is not null
           and (provider_runtime_state.headers_at is null or excluded.headers_at >= provider_runtime_state.headers_at)
         then excluded.rate_limits else provider_runtime_state.rate_limits end,
       headers_at = case
         when excluded.headers_at is not null
           and (provider_runtime_state.headers_at is null or excluded.headers_at >= provider_runtime_state.headers_at)
         then excluded.headers_at else provider_runtime_state.headers_at end,
       cooldown_until = greatest(provider_runtime_state.cooldown_until, excluded.cooldown_until),
       last_error = case
         when excluded.error_at is not null
           and (provider_runtime_state.error_at is null or excluded.error_at >= provider_runtime_state.error_at)
         then excluded.last_error else provider_runtime_state.last_error end,
       error_at = case
         when excluded.error_at is not null
           and (provider_runtime_state.error_at is null or excluded.error_at >= provider_runtime_state.error_at)
         then excluded.error_at else provider_runtime_state.error_at end`,
    [
      account,
      providerId,
      parsed.hasHeaders && parsed.snapshot ? JSON.stringify(parsed.snapshot) : null,
      parsed.hasHeaders ? new Date(nowMs) : null,
      cooldown,
      errorCode,
      errorCode ? new Date(nowMs) : null,
    ],
  );
}

async function withReadClient<T>(
  ctx: Pick<GatewayContext, "client" | "db" | "account">,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  if (ctx.client) return work(ctx.client);
  if (!ctx.db) throw new Error("GATEWAY_DATABASE_MISSING");
  return ctx.db.withAccountSnapshot(ctx.account, work);
}

async function withWriteClient<T>(
  ctx: Pick<GatewayContext, "client" | "db" | "account">,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  if (ctx.client) return work(ctx.client);
  if (!ctx.db) throw new Error("GATEWAY_DATABASE_MISSING");
  return ctx.db.withAccount(ctx.account, work);
}

export async function recordRateLimitHeaders(
  ctx: { db?: Database; client?: pg.PoolClient; account: string; now?: GatewayClock },
  providerId: string,
  status: number,
  headers: HeadersLike,
): Promise<void> {
  const nowMs = nowOf(ctx).getTime();
  if (ctx.client && ctx.db) {
    await recordRateLimitHeadersWithClient(ctx.client, ctx.account, providerId, status, headers, nowMs);
    return;
  }
  if (!ctx.db && !ctx.client) throw new Error("GATEWAY_DATABASE_MISSING");
  if (ctx.client) {
    await recordRateLimitHeadersWithClient(ctx.client, ctx.account, providerId, status, headers, nowMs);
    return;
  }
  await ctx.db!.withAccount(ctx.account, (client) =>
    recordRateLimitHeadersWithClient(client, ctx.account, providerId, status, headers, nowMs),
  );
}

// ── 候选路由解析 ───────────────────────────────────────────────────

const routeFrom = (access: ProviderAccess, entry: ModelEntry): GatewayRoute => ({
  ref: `${access.provider.id}/${entry.id}`,
  providerId: access.provider.id,
  modelId: entry.id,
  providerLabel: access.provider.label,
  modelName: entry.name,
  api: access.provider.api,
  baseURL: access.provider.baseURL,
  apiKey: access.provider.source === "external_magpie" ? null : access.apiKey,
  session: access.session,
  price: entry.price,
  vision: entry.vision,
  reasoning: entry.reasoning,
  source: access.provider.source,
  priority: access.provider.priority,
  fallbackProviderId: access.provider.fallbackProviderId,
  quotaConfig: access.provider.quotaConfig,
  enabled: access.provider.enabled,
});

const memoryCooldownFor = (account: string, providerId: string): number | null =>
  runtimeMemory.get(memKey(account, providerId))?.cooldownUntil ?? null;

export async function resolveRouteWithFallback(
  ctx: GatewayContext,
  selection: GatewaySelection = {},
): Promise<GatewayRoute[]> {
  const nowMs = nowOf(ctx).getTime();
  return withReadClient(ctx, async (client) => {
    const accesses = await listProviderAccess(client, ctx.account, ctx.settings);
    const byId = new Map(accesses.map((entry) => [entry.provider.id, entry]));
    const fallbackById = new Map<string, string | null>();
    for (const access of accesses) fallbackById.set(access.provider.id, access.provider.fallbackProviderId);
    try {
      const rows = (
        await client.query<{ id: string; fallback_provider_id: string | null }>(
          "select id, fallback_provider_id from settings_provider where account_id=$1",
          [ctx.account],
        )
      ).rows;
      for (const row of rows) {
        if (!fallbackById.has(row.id)) fallbackById.set(row.id, row.fallback_provider_id ?? null);
      }
    } catch {
      /* 某些测试替身没有配置表；只按实时供应商链解析 */
    }

    const cooldowns = new Map<string, number>();
    for (const access of accesses) {
      const memoryMs = memoryCooldownFor(ctx.account, access.provider.id);
      if (memoryMs !== null) cooldowns.set(access.provider.id, memoryMs);
    }
    try {
      const rows = (
        await client.query<{ provider_id: string; cooldown_until: Date | string | null }>(
          "select provider_id, cooldown_until from provider_runtime_state where account_id=$1 and cooldown_until is not null",
          [ctx.account],
        )
      ).rows;
      for (const row of rows) {
        const ms = row.cooldown_until instanceof Date ? row.cooldown_until.getTime() : Date.parse(String(row.cooldown_until));
        if (!Number.isFinite(ms)) continue;
        const previous = cooldowns.get(row.provider_id) ?? 0;
        if (ms > previous) cooldowns.set(row.provider_id, ms);
      }
    } catch {
      /* 运行时快照表不存在时降级为内存冷却 */
    }
    const isCooling = (providerId: string) => (cooldowns.get(providerId) ?? 0) > nowMs;

    const bench = selection.bench ?? ctx.bench ?? "research";
    const role = selection.role !== undefined ? selection.role : (ctx.role ?? null);
    let preferredRef: string | null = selection.ref?.trim() ? selection.ref.trim() : null;
    if (!preferredRef && role) {
      const row = (
        await client.query<{ model: string | null }>(
          "select model from settings_role_model where account_id=$1 and bench=$2 and role=$3",
          [ctx.account, bench, role],
        )
      ).rows[0];
      if (row?.model) preferredRef = row.model;
    }
    if (!preferredRef) {
      const row = (
        await client.query<{ model: string }>("select model from settings_default_model where account_id=$1", [ctx.account])
      ).rows[0];
      if (row?.model) preferredRef = row.model;
    }
    const localId = ctx.settings.local?.id ?? "deepseek-official";
    if (!preferredRef)
      preferredRef = `${localId}/${ctx.settings.local?.models[0]?.id ?? "deepseek-v4.1-flash"}`;
    const preferred = parseRef(preferredRef, localId);
    const needVision = selection.needVision ?? ctx.needVision ?? false;
    const protocol = selection.protocol ?? null;
    const modelMatches = (provider: Provider, entry: ModelEntry): boolean => {
      if (protocol && provider.api !== protocol) return false;
      if (needVision && !entry.vision) return false;
      return true;
    };
    const providerEligible = (access: ProviderAccess): boolean => {
      const provider = access.provider;
      if (!provider.enabled) return false;
      if (provider.source === "external_magpie") {
        if (!isLoopbackBaseURL(provider.baseURL)) return false;
      } else if (!access.apiKey) {
        return false;
      }
      if (isCooling(provider.id)) return false;
      return true;
    };

    const ordered: GatewayRoute[] = [];
    const visited = new Set<string>();
    const chainSeen = new Set<string>();
    let chainProviderId: string | null = preferred.providerId;
    let first = true;
    while (chainProviderId && !chainSeen.has(chainProviderId)) {
      chainSeen.add(chainProviderId);
      visited.add(chainProviderId);
      const access = byId.get(chainProviderId);
      if (access && providerEligible(access)) {
        const provider = access.provider;
        let entry: ModelEntry | undefined;
        if (first) {
          entry = provider.models.find((model) => model.id === preferred.modelId && modelMatches(provider, model));
        } else {
          entry =
            provider.models.find((model) => model.id === preferred.modelId && modelMatches(provider, model)) ??
            provider.models.find((model) => modelMatches(provider, model));
        }
        if (entry) ordered.push(routeFrom(access, entry));
      }
      chainProviderId = fallbackById.get(chainProviderId) ?? null;
      first = false;
    }

    const pool = accesses
      .slice()
      .sort((a, b) =>
        a.provider.priority !== b.provider.priority
          ? a.provider.priority - b.provider.priority
          : a.provider.id < b.provider.id
            ? -1
            : a.provider.id > b.provider.id
              ? 1
              : 0,
      );
    for (const access of pool) {
      const provider = access.provider;
      if (visited.has(provider.id)) continue;
      visited.add(provider.id);
      if (!providerEligible(access)) continue;
      const entry = provider.models.find((model) => modelMatches(provider, model));
      if (entry) ordered.push(routeFrom(access, entry));
    }
    return ordered;
  });
}

// ── 请求编码 / 响应提取 ─────────────────────────────────────────────

const contentText = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string")
          return (part as { text: string }).text;
        return "";
      })
      .join("");
  }
  return content === null || content === undefined ? "" : String(content);
};

const requestsUrl = (api: ProviderApi, baseURL: string, suffix: string): string => {
  const base = normalizeProviderBase(baseURL);
  if (api === "anthropic-messages") {
    return base.endsWith("/v1") ? `${base}${suffix}` : `${base}/v1${suffix}`;
  }
  return base.endsWith("/v1") ? `${base}${suffix}` : `${base}/v1${suffix}`;
};

export const gatewayTargetUrl = (route: Pick<GatewayRoute, "api" | "baseURL">): string => {
  if (route.api === "openai-responses") return requestsUrl(route.api, route.baseURL, "/responses");
  if (route.api === "anthropic-messages") return requestsUrl(route.api, route.baseURL, "/messages");
  return requestsUrl(route.api, route.baseURL, "/chat/completions");
};

export const buildGatewayRequest = (
  route: Pick<GatewayRoute, "api" | "baseURL" | "apiKey" | "session" | "modelId">,
  input: {
    messages: GatewayChatMessage[];
    maxOutputTokens: number;
    temperature: number;
    responseFormat?: boolean;
    stream?: boolean;
    extra?: Record<string, unknown>;
  },
): { url: string; headers: Record<string, string>; body: Record<string, unknown> } => {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
  };
  if (route.apiKey) {
    if (route.api === "anthropic-messages") {
      headers["x-api-key"] = route.apiKey;
      headers["anthropic-version"] = "2023-06-01";
    } else {
      headers.authorization = `Bearer ${route.apiKey}`;
    }
  }
  if (route.session) headers["x-opencode-session"] = route.session;
  const messages = input.messages;
  let body: Record<string, unknown>;
  if (route.api === "openai-responses") {
    const system = messages
      .filter((message) => message.role === "system")
      .map((message) => message.content)
      .join("\n\n");
    const rest = messages
      .filter((message) => message.role !== "system")
      .map((message) => ({ role: message.role, content: message.content }));
    body = {
      model: route.modelId,
      max_output_tokens: input.maxOutputTokens,
      temperature: input.temperature,
      ...(system ? { instructions: system } : {}),
      input: rest.length ? rest : [{ role: "user", content: "" }],
      ...(input.responseFormat ? { text: { format: { type: "json_object" } } } : {}),
      ...(input.extra ?? {}),
    };
  } else if (route.api === "anthropic-messages") {
    const system = messages
      .filter((message) => message.role === "system")
      .map((message) => message.content)
      .join("\n\n");
    const rest = messages
      .filter((message) => message.role !== "system")
      .map((message) => ({ role: message.role, content: message.content }));
    body = {
      model: route.modelId,
      max_tokens: input.maxOutputTokens,
      temperature: input.temperature,
      ...(system ? { system } : {}),
      messages: rest,
      ...(input.extra ?? {}),
    };
  } else {
    body = {
      model: route.modelId,
      max_tokens: input.maxOutputTokens,
      temperature: input.temperature,
      messages: messages.map((message) => ({ role: message.role, content: message.content })),
      ...(input.stream ? { stream: true } : {}),
      ...(input.responseFormat ? { response_format: { type: "json_object" } } : {}),
      ...(input.extra ?? {}),
    };
  }
  return { url: gatewayTargetUrl(route), headers, body };
};

export function parseGatewayResponseBody(
  api: ProviderApi,
  rawText: string,
): {
  text: string;
  finishReason: string | null;
  usage: GatewayChatUsage | null;
  raw: unknown;
} {
  let parsed: Record<string, any>;
  try {
    const value = JSON.parse(rawText);
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("not object");
    parsed = value as Record<string, any>;
  } catch {
    throw new GatewayChatError("模型响应不是有效 JSON。", 502, "MODEL_BAD_RESPONSE");
  }
  if (api === "openai-responses") {
    let output = "";
    if (typeof parsed.output_text === "string") output = parsed.output_text;
    if (!output && Array.isArray(parsed.output)) {
      const pieces: string[] = [];
      for (const item of parsed.output) {
        if (!item || typeof item !== "object") continue;
        if (typeof (item as { text?: unknown }).text === "string") pieces.push((item as { text: string }).text);
        const content = (item as { content?: unknown }).content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (!block || typeof block !== "object") continue;
            const type = String((block as { type?: unknown }).type ?? "");
            if (/text/i.test(type) && typeof (block as { text?: unknown }).text === "string")
              pieces.push((block as { text: string }).text);
          }
        }
      }
      output = pieces.join("");
    } else if (!output && Array.isArray(parsed.content)) {
      output = contentText(parsed.content);
    }
    const rawUsage = parsed.usage && typeof parsed.usage === "object" ? parsed.usage : null;
    const input = nonNegInt(rawUsage?.input_tokens ?? rawUsage?.prompt_tokens);
    const outputTokens = nonNegInt(rawUsage?.output_tokens ?? rawUsage?.completion_tokens);
    const cached = nonNegInt(
      rawUsage?.input_tokens_details?.cached_tokens ?? rawUsage?.prompt_tokens_details?.cached_tokens,
    );
    const usage: GatewayChatUsage | null =
      input !== null && outputTokens !== null
        ? {
            inputTokens: cached !== null && cached > 0 ? Math.max(0, input - cached) : input,
            outputTokens,
            cacheReadTokens: cached,
            cacheWriteTokens: null,
          }
        : null;
    const finishReason =
      parsed.incomplete_details?.reason ??
      parsed.stop_reason ??
      parsed.finish_reason ??
      (parsed.status === "completed" ? "stop" : typeof parsed.status === "string" ? parsed.status : null);
    return { text: output, finishReason: finishReason ?? null, usage, raw: parsed };
  }
  if (api === "anthropic-messages") {
    const content = contentText(parsed.content);
    const rawUsage = parsed.usage && typeof parsed.usage === "object" ? parsed.usage : null;
    const input = nonNegInt(rawUsage?.input_tokens);
    const outputTokens = nonNegInt(rawUsage?.output_tokens);
    const cacheRead = nonNegInt(rawUsage?.cache_read_input_tokens);
    const cacheWrite = nonNegInt(rawUsage?.cache_creation_input_tokens);
    const usage: GatewayChatUsage | null =
      input !== null && outputTokens !== null
        ? {
            inputTokens: input,
            outputTokens,
            cacheReadTokens: cacheRead,
            cacheWriteTokens: cacheWrite,
          }
        : null;
    return {
      text: content,
      finishReason: typeof parsed.stop_reason === "string" ? parsed.stop_reason : null,
      usage,
      raw: parsed,
    };
  }
  const choice = Array.isArray(parsed.choices) ? parsed.choices[0] : null;
  const replyText = choice && typeof choice === "object" && choice.message && typeof choice.message === "object"
    ? contentText(choice.message.content)
    : "";
  const rawUsage = parsed.usage && typeof parsed.usage === "object" ? parsed.usage : null;
  const input = nonNegInt(rawUsage?.prompt_tokens ?? rawUsage?.input_tokens);
  const outputTokens = nonNegInt(rawUsage?.completion_tokens ?? rawUsage?.output_tokens);
  const cached = nonNegInt(
    rawUsage?.prompt_tokens_details?.cached_tokens ?? rawUsage?.input_tokens_details?.cached_tokens,
  );
  const usage: GatewayChatUsage | null =
    input !== null && outputTokens !== null
      ? {
          inputTokens: cached !== null && cached > 0 ? Math.max(0, input - cached) : input,
          outputTokens,
          cacheReadTokens: cached,
          cacheWriteTokens: null,
        }
      : null;
  const finishReason =
    choice && typeof choice === "object" && typeof choice.finish_reason === "string"
      ? choice.finish_reason
      : null;
  return { text: replyText, finishReason, usage, raw: parsed };
}

const costOfUsage = (price: ModelEntry["price"], usage: GatewayChatUsage | null): number | null => {
  if (!price || !usage) return null;
  const cost =
    (usage.inputTokens * price.input +
      usage.outputTokens * price.output +
      (usage.cacheReadTokens ?? 0) * (price.cacheRead ?? 0)) /
    1_000_000;
  return Number.isFinite(cost) && cost >= 0 ? Number(cost.toFixed(6)) : null;
};

const isBudgetDenied = (result: unknown): boolean =>
  result === false ||
  (result !== null &&
    typeof result === "object" &&
    ((result as { allowed?: unknown }).allowed === false ||
      (result as { code?: unknown }).code === "BUDGET_EXCEEDED"));

const isAbortError = (error: unknown): boolean => {
  const name = (error as { name?: unknown })?.name;
  return name === "AbortError" || name === "TimeoutError";
};

// ── 统一直接对话出口 ───────────────────────────────────────────────

export async function callGatewayChat(
  ctx: GatewayContext,
  input: GatewayChatInput,
): Promise<GatewayChatResult> {
  const selection: GatewaySelection = {
    ...(input.selection ?? {}),
    ...(input.ref !== undefined ? { ref: input.ref } : {}),
    bench: input.selection?.bench ?? ctx.bench ?? "research",
    role: input.selection?.role !== undefined ? input.selection.role : (ctx.role ?? null),
  };
  const routes = await resolveRouteWithFallback(ctx, selection);
  if (!routes.length) {
    throw new GatewayChatError("没有可用的模型路由。", 503, "MODEL_NOT_AVAILABLE");
  }
  const maxOutputTokens = Math.max(
    1,
    Math.min(65_536, Math.floor(Number(input.maxOutputTokens) > 0 ? Number(input.maxOutputTokens) : 4096)),
  );
  const temperature =
    typeof input.temperature === "number" && Number.isFinite(input.temperature) ? input.temperature : 0;
  const messages = Array.isArray(input.messages) ? input.messages : [];
  const fetchImpl = ctx.fetch ?? ctx.settings.fetch ?? globalThis.fetch;
  const maxAttempts = 2;
  let attempts = 0;
  let lastError: GatewayChatError | null = null;

  for (const route of routes) {
    if (attempts >= maxAttempts) break;
    let reservedCny: number | null = null;
    const bodyPreview = buildGatewayRequest(route, {
      messages,
      maxOutputTokens,
      temperature,
      ...(input.responseFormat ? { responseFormat: true } : {}),
      ...(input.extra ? { extra: input.extra } : {}),
    });
    const inputTokensUpper = Math.ceil(Buffer.byteLength(JSON.stringify(bodyPreview.body), "utf8") / 3) + 1500;
    const outputTokensUpper = maxOutputTokens;
    if (route.price) {
      const computed =
        (inputTokensUpper * route.price.input + outputTokensUpper * route.price.output) / 1_000_000;
      if (Number.isFinite(computed) && computed >= 0) reservedCny = Number(computed.toFixed(6));
    }
    const requestKey = `gateway:${randomUUID()}`;
    let reservation: unknown;
    if (ctx.budgetGuard) {
      try {
        const result = await ctx.budgetGuard.reserve({
          account: ctx.account,
          dossier: ctx.dossier ?? null,
          run: ctx.run ?? null,
          requestKey,
          reservedCny,
          inputTokensUpper,
          outputTokensUpper,
        });
        if (isBudgetDenied(result))
          throw new ApiFailure("BUDGET_EXCEEDED", 402, "本次模型调用预算不足，无法预留费用。");
        reservation = result;
      } catch (error) {
        if (error instanceof ApiFailure) throw error;
        const message =
          String((error as Error)?.message ?? error).trim() || "本次模型调用预算不足，无法预留费用。";
        throw new ApiFailure("BUDGET_EXCEEDED", 402, message);
      }
    }
    const guardBase = () => ({
      account: ctx.account,
      dossier: ctx.dossier ?? null,
      run: ctx.run ?? null,
      requestKey,
      ...(reservation !== undefined ? { reservation } : {}),
    });
    const settleGuard = async (
      usage: GatewayChatUsage | null,
      cost: number | null,
      ambiguous = false,
    ) => {
      if (!ctx.budgetGuard) return;
      const known = !ambiguous && usage !== null && cost !== null;
      try {
        await ctx.budgetGuard.settle({
          ...guardBase(),
          known,
          actualCny: known ? cost : null,
          ...(usage ? { usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cacheReadTokens: usage.cacheReadTokens ?? undefined } } : {}),
        });
      } catch {
        /* 结算失败不影响已返回的响应 */
      }
    };
    const releaseGuard = async () => {
      if (!ctx.budgetGuard) return;
      try {
        await ctx.budgetGuard.release(guardBase());
      } catch {
        /* ignore */
      }
    };

    attempts += 1;
    const timeoutMs =
      typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
        ? Math.min(600_000, input.timeoutMs)
        : 120_000;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onAbort = () => controller.abort();
    ctx.signal?.addEventListener("abort", onAbort, { once: true });
    input.signal?.addEventListener("abort", onAbort, { once: true });
    if (ctx.signal?.aborted || input.signal?.aborted) controller.abort();
    let response: Response;
    try {
      const { url, headers, body } = bodyPreview;
      response = await fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        redirect: "error",
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", onAbort);
      input.signal?.removeEventListener("abort", onAbort);
      if (ctx.signal?.aborted || input.signal?.aborted) {
        await settleGuard(null, null, true);
        throw new GatewayChatError("模型调用已取消。", null, "CANCELED");
      }
      if (timedOut || isAbortError(error)) {
        await settleGuard(null, null, true);
        throw new GatewayChatError("模型响应超时。", 504, "MODEL_TIMEOUT");
      }
      await releaseGuard();
      lastError = new GatewayChatError("模型服务不可达。", 503, "UPSTREAM_UNAVAILABLE");
      if (attempts < maxAttempts) continue;
      throw lastError;
    }
    clearTimeout(timer);
    ctx.signal?.removeEventListener("abort", onAbort);
    input.signal?.removeEventListener("abort", onAbort);

    await recordRateLimitHeaders(
      {
        ...(ctx.db ? { db: ctx.db } : {}),
        ...(ctx.client ? { client: ctx.client } : {}),
        account: ctx.account,
        ...(ctx.now ? { now: ctx.now } : {}),
      },
      route.providerId,
      response.status,
      response.headers,
    ).catch(() => undefined);

    if (response.status === 429) {
      await response.body?.cancel().catch(() => undefined);
      await releaseGuard();
      lastError = new GatewayChatError("模型服务限流（HTTP 429）。", 429, "RATE_LIMITED");
      if (attempts < maxAttempts) continue;
      throw lastError;
    }
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 200);
      const error = new GatewayChatError(
        `上游 ${response.status}${detail ? `：${detail}` : ""}`,
        response.status,
        `HTTP_${response.status}`,
      );
      if (response.status >= 500) await settleGuard(null, null, true);
      else await releaseGuard();
      try {
        await withWriteClient(ctx, (client) =>
          recordUsage(client, {
            account: ctx.account,
            dossier: ctx.dossier ?? null,
            run: ctx.run ?? null,
            purpose: ctx.purpose ?? "research_json",
            provider: route.providerId,
            model: route.modelId,
            known: false,
            inputTokens: null,
            outputTokens: null,
            cacheReadTokens: null,
            cacheWriteTokens: null,
            costCny: null,
          }),
        );
      } catch {
        /* 记账失败不覆盖上游错误 */
      }
      throw error;
    }

    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      await settleGuard(null, null, true);
      if (ctx.signal?.aborted || input.signal?.aborted)
        throw new GatewayChatError("模型调用已取消。", null, "CANCELED");
      if (isAbortError(error) || timedOut)
        throw new GatewayChatError("模型响应超时。", 504, "MODEL_TIMEOUT");
      throw new GatewayChatError("读取模型响应失败。", 502, "MODEL_BAD_RESPONSE");
    }

    let parsed: ReturnType<typeof parseGatewayResponseBody>;
    try {
      parsed = parseGatewayResponseBody(route.api, text);
    } catch (error) {
      await settleGuard(null, null, true);
      try {
        await withWriteClient(ctx, (client) =>
          recordUsage(client, {
            account: ctx.account,
            dossier: ctx.dossier ?? null,
            run: ctx.run ?? null,
            purpose: ctx.purpose ?? "research_json",
            provider: route.providerId,
            model: route.modelId,
            known: false,
            inputTokens: null,
            outputTokens: null,
            cacheReadTokens: null,
            cacheWriteTokens: null,
            costCny: null,
          }),
        );
      } catch {
        /* ignore */
      }
      if (error instanceof GatewayChatError) throw error;
      throw new GatewayChatError("模型响应解析失败。", 502, "MODEL_BAD_RESPONSE");
    }

    const cost = costOfUsage(route.price, parsed.usage);
    await withWriteClient(ctx, (client) =>
      recordUsage(client, {
        account: ctx.account,
        dossier: ctx.dossier ?? null,
        run: ctx.run ?? null,
        purpose: ctx.purpose ?? "research_json",
        provider: route.providerId,
        model: route.modelId,
        known: parsed.usage !== null,
        inputTokens: parsed.usage?.inputTokens ?? null,
        outputTokens: parsed.usage?.outputTokens ?? null,
        cacheReadTokens: parsed.usage?.cacheReadTokens ?? null,
        cacheWriteTokens: parsed.usage?.cacheWriteTokens ?? null,
        costCny: cost !== null ? cost.toFixed(6) : null,
      }),
    );
    await settleGuard(parsed.usage, cost, false);
    return {
      text: parsed.text,
      finishReason: parsed.finishReason,
      ref: route.ref,
      providerId: route.providerId,
      modelId: route.modelId,
      usage: parsed.usage,
      costCny: cost,
      raw: parsed.raw,
    };
  }
  throw lastError ?? new GatewayChatError("模型服务不可用。", 503, "UPSTREAM_UNAVAILABLE");
}

// ── 主动余额 / 额度探针 ─────────────────────────────────────────────

const QUOTA_ORIGINS = {
  deepseek: "https://api.deepseek.com",
  openrouter: "https://openrouter.ai",
  moonshot: "https://api.moonshot.cn",
  siliconflow: "https://api.siliconflow.cn",
} as const;

type QuotaProbeKind = keyof typeof QUOTA_ORIGINS;

const providerOriginOf = (baseURL: string): string | null => {
  try {
    return new URL(normalizeProviderBase(baseURL)).origin;
  } catch {
    return null;
  }
};

const parseQuotaBalances = (
  kind: QuotaProbeKind,
  payload: unknown,
): { unit: string; remaining: number; resetAt: string | null }[] | null => {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const root = payload as Record<string, any>;
  if (kind === "deepseek") {
    const infos = root.balance_infos;
    if (!Array.isArray(infos)) return null;
    const out: { unit: string; remaining: number; resetAt: string | null }[] = [];
    for (const info of infos) {
      if (!info || typeof info !== "object") continue;
      const currency = typeof info.currency === "string" ? info.currency.trim().slice(0, 32) : "";
      const total = finiteNumberText(info.total_balance);
      if (!currency || total === null) continue;
      out.push({ unit: currency, remaining: total, resetAt: null });
    }
    return out.length ? out : null;
  }
  const data = root.data && typeof root.data === "object" && !Array.isArray(root.data) ? root.data : null;
  if (!data) return null;
  if (kind === "openrouter") {
    const credits = finiteNumberText(data.total_credits);
    const used = finiteNumberText(data.total_usage);
    if (credits === null || used === null) return null;
    const remaining = credits - used;
    return Number.isFinite(remaining) ? [{ unit: "USD", remaining, resetAt: null }] : null;
  }
  if (kind === "moonshot") {
    const balance = finiteNumberText(data.available_balance);
    return balance === null ? null : [{ unit: "CNY", remaining: balance, resetAt: null }];
  }
  const balance = finiteNumberText(data.totalBalance);
  return balance === null ? null : [{ unit: "CNY", remaining: balance, resetAt: null }];
};

const quotaResult = (
  status: QuotaResult["status"],
  checkedAt: string,
  balances: QuotaResult["balances"],
): QuotaResult => ({ status, checkedAt, balances });

const WINDOW_LABELS: Record<string, string> = {
  "5 hours": "5h",
  "5h": "5h",
  "7 days": "7d",
  "7d": "7d",
  month: "本月",
  monthly: "本月",
  credits: "积分",
  credit: "积分",
  daily: "今日",
  day: "今日",
};

const PROVIDER_DISPLAY: Record<string, string> = {
  "opencode-go": "OpenCode Go",
  xiaomi: "Xiaomi MiMo",
  codex: "ChatGPT / Codex",
  claude: "Claude",
  gemini: "Gemini",
  deepseek: "DeepSeek",
};

const normalizeWindowLabel = (raw: unknown): string => {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) return "额度";
  return WINDOW_LABELS[s.toLowerCase()] ?? s.slice(0, 24);
};

/** 将 ~/.config/magpie/quotas.json 按平台分组投影为结构化额度卡片（绝不读取/回传邮箱、凭据或原始文件）。 */
export function parseMagpieQuotasGroups(
  payload: unknown,
  nowMs: number,
): NonNullable<QuotaResult["groups"]> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];
  const groups: NonNullable<QuotaResult["groups"]> = [];
  for (const [rawKey, entry] of Object.entries(payload as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const q = (rec.quota && typeof rec.quota === "object" && !Array.isArray(rec.quota)
      ? rec.quota
      : rec) as Record<string, unknown>;
    if (!Array.isArray(q.windows) || !q.windows.length) continue;
    const provider =
      typeof q.provider === "string" && q.provider.trim()
        ? q.provider.trim().slice(0, 40)
        : rawKey.split("/")[0]?.trim().slice(0, 40) || "magpie";
    const explicitName = typeof q.name === "string" ? q.name.trim() : "";
    const name = (explicitName || PROVIDER_DISPLAY[provider.toLowerCase()] || provider).slice(0, 80);
    const plan = typeof q.plan === "string" && q.plan.trim() ? q.plan.trim().slice(0, 40) : null;
    const windows: NonNullable<QuotaResult["groups"]>[number]["windows"] = [];
    for (const item of q.windows) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const w = item as Record<string, unknown>;
      const limit = finiteNumberText(w.limit);
      const amount = finiteNumberText(w.amount);
      const used = finiteNumberText(w.used);
      const explicitRemaining = finiteNumberText(w.remaining ?? w.balance);
      let remainingAmount: number | null = explicitRemaining;
      if (remainingAmount === null && limit !== null && amount !== null) remainingAmount = Math.max(0, limit - amount);
      else if (remainingAmount === null && limit !== null && used !== null && used > 100) remainingAmount = Math.max(0, limit - used);
      let remainingPct: number | null = null;
      if (limit !== null && limit > 0 && remainingAmount !== null) {
        remainingPct = Math.max(0, Math.min(100, Number(((remainingAmount / limit) * 100).toFixed(1))));
      } else if (used !== null && used >= 0 && used <= 100) {
        remainingPct = Math.max(0, Math.min(100, Number((100 - used).toFixed(1))));
      } else if (explicitRemaining !== null && (w.unit === "%" || limit === 100)) {
        remainingPct = Math.max(0, Math.min(100, Number(explicitRemaining.toFixed(1))));
      }
      let resetAt: string | null = null;
      for (const k of ["resetsAt", "resetAt"]) {
        if (typeof w[k] === "string") {
          const parsed = Date.parse(w[k] as string);
          if (Number.isFinite(parsed)) {
            resetAt = new Date(parsed).toISOString();
            break;
          }
        }
      }
      if (!resetAt) {
        const secs = finiteNumberText(w.resetSecs ?? w.resetSeconds);
        if (secs !== null && secs >= 0) resetAt = new Date(nowMs + secs * 1000).toISOString();
      }
      const unit = typeof w.unit === "string" && w.unit.trim() ? w.unit.trim().slice(0, 40) : null;
      if (remainingPct === null && remainingAmount === null) continue;
      windows.push({
        label: normalizeWindowLabel(w.name ?? w.unit),
        remainingPct,
        ...(remainingAmount !== null ? { remainingAmount } : {}),
        ...(limit !== null ? { limitAmount: limit } : {}),
        ...(unit ? { unit } : {}),
        resetAt,
      });
    }
    if (!windows.length) continue;
    groups.push({
      id: `${provider}:${groups.length + 1}`,
      provider,
      name,
      ...(plan ? { plan } : {}),
      windows,
    });
  }
  const order = ["opencode-go", "xiaomi", "codex"];
  groups.sort((a, b) => {
    const ia = order.indexOf(a.provider.toLowerCase());
    const ib = order.indexOf(b.provider.toLowerCase());
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  return groups;
}

async function readLocalMagpieQuotaSnapshot(home: string, asOfMs: number): Promise<QuotaResult | null> {
  try {
    const raw = await readFile(join(home, ".config/magpie/quotas.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    const balances = parseMagpieQuotasSummary(parsed, asOfMs);
    const groups = parseMagpieQuotasGroups(parsed, asOfMs);
    if (!balances.length && !groups.length) return null;
    return {
      status: "ok",
      checkedAt: new Date(asOfMs).toISOString(),
      balances,
      ...(groups.length ? { groups } : {}),
    };
  } catch {
    return null;
  }
}

const MAGPIE_QUOTA_UNIT_MAX = 40;

/** 只投影 ~/.config/magpie/quotas.json 中可识别的额度数字/单位/重置时间，绝不回传文件或凭据。 */
export function parseMagpieQuotasSummary(
  payload: unknown,
  nowMs: number,
): QuotaResult["balances"] {
  const balances: QuotaResult["balances"] = [];
  const visited = new WeakSet<object>();
  const addWindow = (window: Record<string, unknown>) => {
    const explicitRemaining = finiteNumberText(window.remaining ?? window.balance);
    const limit = finiteNumberText(window.limit);
    const amount = finiteNumberText(window.amount);
    const used = finiteNumberText(window.used);
    let remaining: number | null = explicitRemaining;
    let unit =
      typeof window.unit === "string" && window.unit.trim()
        ? window.unit.trim().slice(0, MAGPIE_QUOTA_UNIT_MAX)
        : null;
    if (remaining === null && limit !== null && amount !== null) {
      remaining = limit - amount;
    } else if (remaining === null && limit !== null && used !== null) {
      remaining = limit - used;
    } else if (remaining === null && used !== null) {
      remaining = Math.max(0, 100 - used);
      if (!unit) unit = "%";
    }
    if (remaining === null || !Number.isFinite(remaining) || !unit) return;
    let resetAt: string | null = null;
    for (const key of ["resetsAt", "resetAt"]) {
      if (typeof window[key] === "string") {
        const parsed = Date.parse(window[key] as string);
        if (Number.isFinite(parsed)) {
          resetAt = new Date(parsed).toISOString();
          break;
        }
      }
    }
    if (!resetAt) {
      const resetSecs = finiteNumberText(window.resetSecs ?? window.resetSeconds);
      if (resetSecs !== null && resetSecs >= 0)
        resetAt = new Date(nowMs + resetSecs * 1000).toISOString();
    }
    balances.push({ unit, remaining, resetAt });
  };
  const scan = (value: unknown, depth: number) => {
    if (depth > 8 || value === null || typeof value !== "object") return;
    if (visited.has(value)) return;
    visited.add(value);
    if (Array.isArray(value)) {
      for (const item of value) scan(item, depth + 1);
      return;
    }
    const obj = value as Record<string, unknown>;
    if (Array.isArray(obj.windows)) {
      for (const item of obj.windows) {
        if (item && typeof item === "object" && !Array.isArray(item)) addWindow(item as Record<string, unknown>);
      }
      return;
    }
    if (
      ("remaining" in obj || "balance" in obj || ("limit" in obj && ("amount" in obj || "used" in obj))) &&
      (typeof obj.unit === "string" || typeof obj.used === "number" || typeof obj.unit === "string")
    ) {
      addWindow(obj);
      return;
    }
    for (const child of Object.values(obj)) scan(child, depth + 1);
  };
  scan(payload, 0);
  return balances;
}

const updateRuntimeQuota = async (
  client: pg.PoolClient,
  account: string,
  providerId: string,
  result: QuotaResult,
  sampledMs: number,
): Promise<void> => {
  const memory = memoryOf(account, providerId);
  if (memory.quotaAt === null || sampledMs >= memory.quotaAt) {
    memory.quotaAt = sampledMs;
    memory.quota = result;
  }
  await client.query(
    `insert into provider_runtime_state(account_id,provider_id,quota,quota_at)
     values($1,$2,$3::jsonb,$4)
     on conflict(account_id,provider_id) do update set
       quota = case
         when excluded.quota_at is not null
           and (provider_runtime_state.quota_at is null or excluded.quota_at >= provider_runtime_state.quota_at)
         then excluded.quota else provider_runtime_state.quota end,
       quota_at = case
         when excluded.quota_at is not null
           and (provider_runtime_state.quota_at is null or excluded.quota_at >= provider_runtime_state.quota_at)
         then excluded.quota_at else provider_runtime_state.quota_at end`,
    [account, providerId, JSON.stringify(result), new Date(sampledMs)],
  );
};

const updateRuntimeError = async (
  client: pg.PoolClient,
  account: string,
  providerId: string,
  code: string,
  sampledMs: number,
): Promise<void> => {
  const memory = memoryOf(account, providerId);
  if (memory.errorAt === null || sampledMs >= memory.errorAt) {
    memory.errorAt = sampledMs;
    memory.lastError = code;
  }
  await client.query(
    `insert into provider_runtime_state(account_id,provider_id,last_error,error_at)
     values($1,$2,$3,$4)
     on conflict(account_id,provider_id) do update set
       last_error = case
         when excluded.error_at is not null
           and (provider_runtime_state.error_at is null or excluded.error_at >= provider_runtime_state.error_at)
         then excluded.last_error else provider_runtime_state.last_error end,
       error_at = case
         when excluded.error_at is not null
           and (provider_runtime_state.error_at is null or excluded.error_at >= provider_runtime_state.error_at)
         then excluded.error_at else provider_runtime_state.error_at end`,
    [account, providerId, code, new Date(sampledMs)],
  );
};

export async function probeProviderQuota(
  deps: GatewayCoreDeps,
  account: string,
  providerId: string,
): Promise<QuotaResult> {
  const asOf = nowOf(deps);
  const asOfMs = asOf.getTime();
  const checkedAt = asOf.toISOString();
  const home = deps.home ?? homedir();
  const fetcher = deps.fetch ?? deps.settings.fetch ?? globalThis.fetch;

  const info = await deps.db.withAccountSnapshot(account, async (client) => {
    const accesses = await listProviderAccess(client, account, deps.settings);
    const access = accesses.find((entry) => entry.provider.id === providerId);
    if (!access) throw new ApiFailure("PROVIDER_NOT_FOUND", 404, "没有这个供应商。");
    return {
      provider: access.provider,
      apiKey: access.apiKey,
    };
  });
  const provider = info.provider;
  const kind = provider.quotaConfig.probeKind;

  if (kind === "none" || kind === "openai_usage" || kind === "external_magpie" || kind in QUOTA_ORIGINS) {
    if (kind === "none" || kind === "openai_usage") {
      const result = quotaResult("unsupported", checkedAt, []);
      await deps.db.withAccount(account, (client) => updateRuntimeQuota(client, account, providerId, result, asOfMs));
      return result;
    }
    if (kind === "external_magpie") {
      const snap = await readLocalMagpieQuotaSnapshot(home, asOfMs);
      const result = snap ?? quotaResult("unknown", checkedAt, []);
      await deps.db.withAccount(account, (client) =>
        updateRuntimeQuota(client, account, providerId, result, asOfMs),
      );
      return result;
    }
    const probeKind = kind as QuotaProbeKind;
    const expectedOrigin = QUOTA_ORIGINS[probeKind];
    const origin = providerOriginOf(provider.baseURL);
    if (provider.source === "external_magpie" || origin !== expectedOrigin || !info.apiKey) {
      const code = provider.source === "external_magpie" || origin !== expectedOrigin ? "QUOTA_ORIGIN_MISMATCH" : "QUOTA_KEY_MISSING";
      await deps.db.withAccount(account, (client) => updateRuntimeError(client, account, providerId, code, asOfMs));
      return quotaResult("failed", checkedAt, []);
    }
    const sources: Record<QuotaProbeKind, string> = {
      deepseek: "https://api.deepseek.com/user/balance",
      openrouter: "https://openrouter.ai/api/v1/credits",
      moonshot: "https://api.moonshot.cn/v1/users/me/balance",
      siliconflow: "https://api.siliconflow.cn/v1/user/info",
    };
    let response: Response;
    try {
      response = await fetcher(sources[probeKind], {
        method: "GET",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${info.apiKey}`,
        },
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
    } catch (error) {
      const code = isAbortError(error) ? "QUOTA_TIMEOUT" : "QUOTA_NETWORK";
      await deps.db.withAccount(account, (client) => updateRuntimeError(client, account, providerId, code, asOfMs));
      return quotaResult("failed", checkedAt, []);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      await deps.db.withAccount(account, (client) =>
        updateRuntimeError(client, account, providerId, `QUOTA_HTTP_${response.status}`, asOfMs),
      );
      return quotaResult("failed", checkedAt, []);
    }
    let payload: unknown;
    try {
      payload = JSON.parse(await response.text());
    } catch {
      const result = quotaResult("unknown", checkedAt, []);
      await deps.db.withAccount(account, (client) =>
        updateRuntimeQuota(client, account, providerId, result, asOfMs),
      );
      return result;
    }
    const balances = parseQuotaBalances(probeKind, payload);
    const result = quotaResult(balances ? "ok" : "unknown", checkedAt, balances ?? []);
    await deps.db.withAccount(account, (client) =>
      updateRuntimeQuota(client, account, providerId, result, asOfMs),
    );
    return result;
  }
  const result = quotaResult("unsupported", checkedAt, []);
  await deps.db.withAccount(account, (client) => updateRuntimeQuota(client, account, providerId, result, asOfMs));
  return result;
}

// ── 用量窗口聚合 / 状态总览 ────────────────────────────────────────

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

export const shanghaiDayStart = (asOf: Date | number): Date => {
  const ms = toMs(asOf);
  const local = new Date(ms + SHANGHAI_OFFSET_MS);
  return new Date(
    Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - SHANGHAI_OFFSET_MS,
  );
};

export const shanghaiMonthStart = (asOf: Date | number): Date => {
  const ms = toMs(asOf);
  const local = new Date(ms + SHANGHAI_OFFSET_MS);
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - SHANGHAI_OFFSET_MS);
};

const parseSumNumber = (raw: unknown): number | null => {
  if (raw === null || raw === undefined || raw === "") return null;
  const numeric = typeof raw === "number" ? raw : Number(String(raw));
  return Number.isFinite(numeric) ? numeric : null;
};

const parseSumCount = (raw: unknown): number | null => {
  const numeric = parseSumNumber(raw);
  if (numeric === null || !Number.isFinite(numeric) || numeric < 0) return null;
  return Math.trunc(numeric);
};

const finalizeTotals = (input: {
  totalCalls: unknown;
  unknownCalls: unknown;
  totalInputTokens: unknown;
  totalOutputTokens: unknown;
  totalCacheReadTokens: unknown;
  totalCostCny: unknown;
}): UsageTotals => {
  const totalCalls = parseSumCount(input.totalCalls) ?? 0;
  const unknownCalls = parseSumCount(input.unknownCalls) ?? 0;
  if (totalCalls === 0) {
    return {
      totalCalls: 0,
      unknownCalls: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheReadTokens: 0,
      totalCostCny: 0,
    };
  }
  const cost = parseSumNumber(input.totalCostCny);
  return {
    totalCalls,
    unknownCalls,
    totalInputTokens: parseSumCount(input.totalInputTokens),
    totalOutputTokens: parseSumCount(input.totalOutputTokens),
    totalCacheReadTokens: parseSumCount(input.totalCacheReadTokens),
    totalCostCny: cost === null ? null : Number(cost.toFixed(6)),
  };
};

const ZERO_TOTALS = (): UsageTotals => ({
  totalCalls: 0,
  unknownCalls: 0,
  totalInputTokens: 0,
  totalOutputTokens: 0,
  totalCacheReadTokens: 0,
  totalCostCny: 0,
});

const toDateTime = (value: unknown): string | null => isoOrNull(value);

const parseQuotaFromDb = (value: unknown): QuotaResult | null => {
  if (value === null || value === undefined) return null;
  const parsed = QuotaResultSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
};

const parseRateLimitsFromDb = (value: unknown): RateLimitSnapshot | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  return {
    remainingRequests: nonNegInt(raw.remainingRequests),
    remainingTokens: nonNegInt(raw.remainingTokens),
    resetRequestsAt: toDateTime(raw.resetRequestsAt),
    resetTokensAt: toDateTime(raw.resetTokensAt),
    ...(toDateTime(raw.retryAfterAt) ? { retryAfterAt: toDateTime(raw.retryAfterAt) } : {}),
  };
};

const safeLastError = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().slice(0, 120);
  return trimmed || null;
};

export async function getGatewayStatus(deps: GatewayCoreDeps, account: string): Promise<GatewayStatus> {
  const asOf = nowOf(deps);
  const asOfMs = asOf.getTime();
  const asOfIso = asOf.toISOString();
  const rollingStart = new Date(asOfMs - 5 * 60 * 60 * 1000);
  const dayStart = shanghaiDayStart(asOf);
  const monthStart = shanghaiMonthStart(asOf);
  return deps.db.withAccountSnapshot(account, async (client) => {
    const accesses = await listProviderAccess(client, account, deps.settings);
    const runtimeRows = (
      await client.query<{
        provider_id: string;
        quota: unknown;
        quota_at: Date | string | null;
        rate_limits: unknown;
        headers_at: Date | string | null;
        cooldown_until: Date | string | null;
        last_error: string | null;
        error_at: Date | string | null;
      }>(
        `select provider_id,quota,quota_at,rate_limits,headers_at,cooldown_until,last_error,error_at
           from provider_runtime_state where account_id=$1`,
        [account],
      )
    ).rows;
    const runtimeByProvider = new Map(runtimeRows.map((row) => [row.provider_id, row]));
    const usageRows = (
      await client.query<Record<string, unknown>>(
        `select provider,
           count(*) filter (where recorded_at >= $3 and recorded_at <= $2)::int as rolling_calls,
           count(*) filter (where recorded_at >= $3 and recorded_at <= $2 and (not known or cost_cny is null))::int as rolling_unknown,
           sum(input_tokens) filter (where recorded_at >= $3 and recorded_at <= $2)::text as rolling_input,
           sum(output_tokens) filter (where recorded_at >= $3 and recorded_at <= $2)::text as rolling_output,
           sum(cache_read_tokens) filter (where recorded_at >= $3 and recorded_at <= $2)::text as rolling_cache,
           sum(cost_cny) filter (where recorded_at >= $3 and recorded_at <= $2)::text as rolling_cost,
           count(*) filter (where recorded_at >= $4 and recorded_at <= $2)::int as day_calls,
           count(*) filter (where recorded_at >= $4 and recorded_at <= $2 and (not known or cost_cny is null))::int as day_unknown,
           sum(input_tokens) filter (where recorded_at >= $4 and recorded_at <= $2)::text as day_input,
           sum(output_tokens) filter (where recorded_at >= $4 and recorded_at <= $2)::text as day_output,
           sum(cache_read_tokens) filter (where recorded_at >= $4 and recorded_at <= $2)::text as day_cache,
           sum(cost_cny) filter (where recorded_at >= $4 and recorded_at <= $2)::text as day_cost,
           count(*) filter (where recorded_at >= $5 and recorded_at <= $2)::int as month_calls,
           count(*) filter (where recorded_at >= $5 and recorded_at <= $2 and (not known or cost_cny is null))::int as month_unknown,
           sum(input_tokens) filter (where recorded_at >= $5 and recorded_at <= $2)::text as month_input,
           sum(output_tokens) filter (where recorded_at >= $5 and recorded_at <= $2)::text as month_output,
           sum(cache_read_tokens) filter (where recorded_at >= $5 and recorded_at <= $2)::text as month_cache,
           sum(cost_cny) filter (where recorded_at >= $5 and recorded_at <= $2)::text as month_cost
         from usage_record
        where account_id=$1 and recorded_at <= $2
        group by provider`,
        [account, asOfIso, rollingStart.toISOString(), dayStart.toISOString(), monthStart.toISOString()],
      )
    ).rows;
    const usageByProvider = new Map(usageRows.map((row) => [String(row.provider), row]));

    const localMagpieHome = deps.home ?? homedir();
    let liveMagpieQuota: QuotaResult | null = null;
    if (accesses.some((a) => a.provider.source === "external_magpie")) {
      liveMagpieQuota = await readLocalMagpieQuotaSnapshot(localMagpieHome, asOfMs);
    }

    const providers: ProviderRuntime[] = accesses.map((access) => {
      const provider = access.provider;
      const row = runtimeByProvider.get(provider.id);
      const memory = runtimeMemory.get(memKey(account, provider.id));
      const dbHeadersMs = row?.headers_at ? Date.parse(String(row.headers_at)) : null;
      const headersAtMs =
        memory?.headersAt !== null && memory?.headersAt !== undefined && (dbHeadersMs === null || memory.headersAt >= dbHeadersMs)
          ? memory.headersAt
          : dbHeadersMs;
      const rateLimits =
        memory?.headersAt !== null &&
        memory?.headersAt !== undefined &&
        (dbHeadersMs === null || memory.headersAt >= dbHeadersMs)
          ? memory.rateLimits
          : parseRateLimitsFromDb(row?.rate_limits);
      const dbCooldownMs = row?.cooldown_until ? Date.parse(String(row.cooldown_until)) : null;
      const cooldownCandidates = [dbCooldownMs, memory?.cooldownUntil ?? null].filter(
        (value): value is number => typeof value === "number" && Number.isFinite(value),
      );
      const cooldownMs = cooldownCandidates.length ? Math.max(...cooldownCandidates) : null;
      const dbQuotaAtMs = row?.quota_at ? Date.parse(String(row.quota_at)) : null;
      const memoryQuotaAt = memory?.quotaAt ?? null;
      const storedQuota =
        memory?.quota !== null &&
        memory?.quota !== undefined &&
        (dbQuotaAtMs === null || (memoryQuotaAt ?? 0) >= dbQuotaAtMs)
          ? memory.quota
          : parseQuotaFromDb(row?.quota);
      const quota = provider.source === "external_magpie" && liveMagpieQuota ? liveMagpieQuota : storedQuota;
      const dbErrorAtMs = row?.error_at ? Date.parse(String(row.error_at)) : null;
      const memoryErrorAt = memory?.errorAt ?? null;
      const useMemoryError = memory?.lastError !== null && memory?.lastError !== undefined &&
        (dbErrorAtMs === null || (memoryErrorAt ?? 0) >= dbErrorAtMs);
      const lastError = useMemoryError ? memory!.lastError : safeLastError(row?.last_error);
      const errorAtMs = useMemoryError ? memoryErrorAt : dbErrorAtMs;
      const usage = usageByProvider.get(provider.id);
      return {
        id: provider.id,
        enabled: provider.enabled,
        quota,
        headersAt: headersAtMs !== null && Number.isFinite(headersAtMs) ? new Date(headersAtMs).toISOString() : null,
        remainingRequests: rateLimits?.remainingRequests ?? null,
        remainingTokens: rateLimits?.remainingTokens ?? null,
        resetRequestsAt: rateLimits?.resetRequestsAt ?? null,
        resetTokensAt: rateLimits?.resetTokensAt ?? null,
        cooldownUntil: cooldownMs !== null ? new Date(cooldownMs).toISOString() : null,
        lastError: lastError ?? null,
        errorAt: errorAtMs !== null && Number.isFinite(errorAtMs) ? new Date(errorAtMs).toISOString() : null,
        windows: {
          rolling5h: usage
            ? finalizeTotals({
                totalCalls: usage.rolling_calls,
                unknownCalls: usage.rolling_unknown,
                totalInputTokens: usage.rolling_input,
                totalOutputTokens: usage.rolling_output,
                totalCacheReadTokens: usage.rolling_cache,
                totalCostCny: usage.rolling_cost,
              })
            : ZERO_TOTALS(),
          day: usage
            ? finalizeTotals({
                totalCalls: usage.day_calls,
                unknownCalls: usage.day_unknown,
                totalInputTokens: usage.day_input,
                totalOutputTokens: usage.day_output,
                totalCacheReadTokens: usage.day_cache,
                totalCostCny: usage.day_cost,
              })
            : ZERO_TOTALS(),
          month: usage
            ? finalizeTotals({
                totalCalls: usage.month_calls,
                unknownCalls: usage.month_unknown,
                totalInputTokens: usage.month_input,
                totalOutputTokens: usage.month_output,
                totalCacheReadTokens: usage.month_cache,
                totalCostCny: usage.month_cost,
              })
            : ZERO_TOTALS(),
        },
      };
    });
    return { asOf: asOfIso, providers };
  });
}

export type UsageDeps = {
  db: Database;
  settings?: SettingsDeps;
  now?: GatewayClock;
};

const BENCH_LABELS: Record<string, string> = {
  research: "研究",
  curriculum: "课程",
  engineering: "工程",
  creative: "创作",
  exploration: "探索",
  automation: "自动化",
  data: "数据",
};

const PURPOSE_LABELS: Record<string, string> = {
  planning: "计划编排",
  vision: "读图",
  weather_judge: "天气判断",
  weather_adjust: "天气调整",
  provider_test: "供应商测通",
  research_json: "研究 JSON",
  curriculum_chat: "课程对话",
  creative_route: "创作路线",
  creative_import: "导入抽取",
  creative_generate: "创作生成",
  creative_advisor: "创作顾问",
  creative_scan: "正文扫描",
  creative_assistant: "创作助手",
  creative_judge: "规则判定",
  creative_image: "创作出图",
};

export async function getUsageSummary(
  deps: UsageDeps,
  account: string,
  rawQuery: Partial<UsageQuery> | UsageQuery = {},
): Promise<UsageSummary> {
  const parsedQuery = UsageQuerySchema.safeParse(rawQuery ?? {});
  if (!parsedQuery.success)
    throw new ApiFailure("INVALID_INPUT", 400, "用量查询参数无效。");
  const query = parsedQuery.data;
  const asOf = nowOf(deps);
  const asOfIso = asOf.toISOString();
  const rangeMs: Record<string, number> = {
    "24h": 24 * 60 * 60 * 1000,
    "7d": 7 * 24 * 60 * 60 * 1000,
    "30d": 30 * 24 * 60 * 60 * 1000,
  };
  const since =
    query.range === "all" ? null : new Date(asOf.getTime() - rangeMs[query.range]!).toISOString();

  const groupExpr: Record<UsageQuery["groupBy"], string> = {
    provider: "u.provider",
    model: "u.model",
    bench: "d.bench",
    purpose: "u.purpose",
    dossier: "u.dossier_id::text",
  };
  const expr = groupExpr[query.groupBy];
  const labelExpr = query.groupBy === "dossier" ? "max(d.title)" : "null";

  return deps.db.withAccountSnapshot(account, async (client) => {
    const params: unknown[] = [account, asOfIso];
    let rangeClause = "";
    if (since) {
      params.push(since);
      rangeClause = " and u.recorded_at >= $3";
    }
    const rows = (
      await client.query<Record<string, unknown>>(
        `select ${expr} as key,
                ${labelExpr} as label_raw,
                count(*)::int as total_calls,
                count(*) filter (where not u.known or u.cost_cny is null)::int as unknown_calls,
                sum(u.input_tokens)::text as total_input_tokens,
                sum(u.output_tokens)::text as total_output_tokens,
                sum(u.cache_read_tokens)::text as total_cache_read_tokens,
                sum(u.cost_cny)::text as total_cost_cny
           from usage_record u
           left join dossier d on d.account_id=u.account_id and d.id=u.dossier_id
          where u.account_id=$1 and u.recorded_at <= $2${rangeClause}
          group by ${expr}
          order by ${expr} asc nulls last`,
        params,
      )
    ).rows;

    let providerLabels: Record<string, string> = {};
    const modelNames: Record<string, string> = {};
    try {
      const providerRows = (
        await client.query<{ id: string; label: string; source: string; models: ModelEntry[] | null }>(
          "select id,label,source,models from settings_provider where account_id=$1",
          [account],
        )
      ).rows;
      for (const row of providerRows) {
        if (row.source === "account") providerLabels[row.id] = row.label;
        for (const model of row.models ?? []) {
          if (model?.id && model?.name && !modelNames[model.id]) modelNames[model.id] = model.name;
        }
      }
    } catch {
      /* settings_provider 表缺失时仍可聚合历史用量 */
    }
    if (deps.settings?.local) {
      providerLabels[deps.settings.local.id] = deps.settings.local.label;
      for (const model of deps.settings.local.models) {
        if (model?.id && model?.name && !modelNames[model.id]) modelNames[model.id] = model.name;
      }
    }
    providerLabels = { ...providerLabels };

    const labelOf = (key: string | null, rawLabel: unknown): string | null => {
      if (key === null || key === undefined) return null;
      if (query.groupBy === "provider") return providerLabels[key] ?? key;
      if (query.groupBy === "model") return modelNames[key] ?? key;
      if (query.groupBy === "bench") return BENCH_LABELS[key] ?? key;
      if (query.groupBy === "purpose") return PURPOSE_LABELS[key] ?? key;
      return typeof rawLabel === "string" && rawLabel.trim() ? rawLabel : null;
    };

    const summaryRows = rows.map((row) => {
      const key = row.key === null || row.key === undefined ? null : String(row.key);
      const totals = finalizeTotals({
        totalCalls: row.total_calls,
        unknownCalls: row.unknown_calls,
        totalInputTokens: row.total_input_tokens,
        totalOutputTokens: row.total_output_tokens,
        totalCacheReadTokens: row.total_cache_read_tokens,
        totalCostCny: row.total_cost_cny,
      });
      return {
        ...totals,
        key,
        label: labelOf(key, row.label_raw),
      };
    });

    const totalCalls = summaryRows.reduce((sum, row) => sum + row.totalCalls, 0);
    const unknownCalls = summaryRows.reduce((sum, row) => sum + row.unknownCalls, 0);
    const sumNullable = (field: "totalInputTokens" | "totalOutputTokens" | "totalCacheReadTokens" | "totalCostCny") => {
      if (totalCalls === 0) return 0;
      const values = summaryRows
        .map((row) => row[field])
        .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
      if (!values.length) return null;
      const total = values.reduce((sum, value) => sum + value, 0);
      return field === "totalCostCny" ? Number(total.toFixed(6)) : Math.trunc(total);
    };
    return {
      asOf: asOfIso,
      totalCalls,
      unknownCalls,
      totalInputTokens: sumNullable("totalInputTokens"),
      totalOutputTokens: sumNullable("totalOutputTokens"),
      totalCacheReadTokens: sumNullable("totalCacheReadTokens"),
      totalCostCny: sumNullable("totalCostCny"),
      rows: summaryRows,
    };
  });
}

// ── 课程台等调用方的网关目录/路由适配辅助 ──────────────────────────

export async function listGatewayCatalog(
  deps: GatewayCoreDeps,
  account: string,
): Promise<{ defaultRef: string | null; entries: GatewayRoute[] }> {
  const asOfMs = nowOf(deps).getTime();
  return deps.db.withAccountSnapshot(account, async (client) => {
    const accesses = await listProviderAccess(client, account, deps.settings);
    const entries: GatewayRoute[] = [];
    for (const access of accesses) {
      const provider = access.provider;
      if (!provider.enabled) continue;
      if (provider.source !== "external_magpie" && !access.apiKey) continue;
      const memory = runtimeMemory.get(memKey(account, provider.id));
      if ((memory?.cooldownUntil ?? 0) > asOfMs) continue;
      for (const entry of provider.models) entries.push(routeFrom(access, entry));
    }
    const defaultRow = (
      await client.query<{ model: string }>("select model from settings_default_model where account_id=$1", [account])
    ).rows[0];
    return { defaultRef: defaultRow?.model ?? null, entries };
  });
}
