/**
 * 设置页 · 模型与内置轻量网关的供应商配置。
 * 契约：packages/contracts/src/settings.ts；架构：design/prd/56a-settings-infra-gateway-arch.md。
 *
 * 供应商来源：
 * - account：用户保存的供应商，key 用 AES-256-GCM 加密存库（只进不出）；
 * - local_env：从 ~/.config/reinlab/local.env 读出的本机供应商，实时描述 + 数据库策略/价格覆写；
 * - external_magpie：本机 Magpie（:3425 / 显式 loopback）实时发现，无 key，同样支持策略/价格覆写。
 */
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import {
  QuotaConfig,
  type AssistantRole,
  type ModelEntry,
  type ModelRef,
  type ModelSettings,
  type Provider,
  type ProviderApi,
  type ProviderCreate,
  type ProviderTestResult,
  type QuotaConfig as QuotaConfigType,
} from "@reinlab/contracts";
import { ApiFailure } from "../api/errors";
import { recordUsage } from "../run/usage";
import { decryptKey, encryptKey } from "./crypto";

export type LocalProviderConfig = {
  id: string;
  label: string;
  api: ProviderApi;
  baseURL: string;
  apiKey: string | null;
  /** 网关（opencodego）要带会话头才路由。 */
  session?: string | null;
  models: ModelEntry[];
};

export type SettingsDeps = {
  secretsKey: string | null;
  local: LocalProviderConfig | null;
  /** 显式配置的 external_magpie loopback base（如 REINLAB_MAGPIE_BASE_URL）。 */
  magpieBaseURL?: string | null;
  /** 测试/特殊部署可覆盖 home 与 fetch；生产默认走真实主目录与全局 fetch。 */
  home?: string;
  fetch?: typeof fetch;
};

export const ROLES: { bench: string; role: string; label: string; needsVision: boolean }[] = [
  { bench: "research", role: "read", label: "研究精读", needsVision: false },
  { bench: "research", role: "assist", label: "研究助手", needsVision: false },
  { bench: "research", role: "swarm", label: "群研", needsVision: false },
  { bench: "research", role: "clarify", label: "澄清", needsVision: false },
  { bench: "exploration", role: "plan", label: "旅拍规划", needsVision: false },
  { bench: "creative", role: "advisor", label: "创作顾问", needsVision: true },
  { bench: "creative", role: "writer", label: "创作写作", needsVision: false },
  { bench: "creative", role: "director", label: "创作导演", needsVision: false },
  { bench: "creative", role: "companion", label: "创作解语花", needsVision: false },
  { bench: "creative", role: "blender", label: "Blender 建景", needsVision: true },
  { bench: "creative", role: "vision", label: "看板截图", needsVision: true },
  { bench: "curriculum", role: "lecturer", label: "课程主讲", needsVision: false },
  { bench: "curriculum", role: "examiner", label: "课程考官", needsVision: false },
  { bench: "engineering", role: "assistant", label: "工程助手", needsVision: false },
];

export const DEFAULT_PRIORITY = 100;
export const DEFAULT_QUOTA_CONFIG: QuotaConfigType = { probeKind: "none" };

/** 允许页面直接贴完整接口地址：统一去掉 /chat/completions、/responses、/messages 后缀。 */
export const normalizeProviderBase = (raw: string): string =>
  raw.trim().replace(/\/+$/, "").replace(/\/(chat\/completions|responses|messages)$/i, "");

/** 页面贴完整接口地址时，按后缀推断协议（比默认的 anthropic-messages 准）。 */
export const inferProviderApi = (raw: string, fallback: ProviderApi): ProviderApi => {
  if (/\/chat\/completions$/i.test(raw.trim())) return "openai-chat";
  if (/\/responses$/i.test(raw.trim())) return "openai-responses";
  if (/\/messages$/i.test(raw.trim())) return "anthropic-messages";
  return fallback;
};

export const isLoopbackHost = (hostname: string): boolean => {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
};

export const isLoopbackBaseURL = (raw: string): boolean => {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    return isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
};

const sameGatewaySession = (baseURL: string, deps: SettingsDeps): string | null => {
  if (!deps.local?.session || !deps.local.baseURL) return null;
  try {
    return new URL(normalizeProviderBase(baseURL)).host === new URL(normalizeProviderBase(deps.local.baseURL)).host
      ? deps.local.session
      : null;
  } catch {
    return null;
  }
};

const slugify = (label: string) => {
  const base = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
  return `${base || "provider"}-${randomBytes(3).toString("hex")}`;
};

const hintOf = (key: string) => "…" + key.slice(-4);

const sanitizeError = (message: string, key: string | null) =>
  (key ? message.split(key).join("[redacted]") : message).slice(0, 380);

const parseQuotaConfig = (raw: unknown, fallback: QuotaConfigType): QuotaConfigType => {
  const parsed = QuotaConfig.safeParse(raw);
  return parsed.success ? parsed.data : fallback;
};

const inferQuotaConfig = (baseURL: string): QuotaConfigType => {
  try {
    const host = new URL(normalizeProviderBase(baseURL)).hostname.toLowerCase();
    if (host === "api.deepseek.com") return { probeKind: "deepseek" };
    if (host === "openrouter.ai") return { probeKind: "openrouter" };
    if (host === "api.moonshot.cn") return { probeKind: "moonshot" };
    if (host === "api.siliconflow.cn") return { probeKind: "siliconflow" };
  } catch {
    /* fallthrough */
  }
  return DEFAULT_QUOTA_CONFIG;
};

type RawProviderRow = {
  id: string;
  label: string;
  api: ProviderApi;
  base_url: string;
  api_key_enc: string | null;
  key_hint: string | null;
  models: ModelEntry[] | null;
  source: "account" | "local_env" | "external_magpie";
  enabled: boolean;
  priority: number;
  fallback_provider_id: string | null;
  quota_config: unknown;
  created_at?: string;
};

type PolicyFields = {
  enabled: boolean;
  priority: number;
  fallbackProviderId: string | null;
  quotaConfig: QuotaConfigType;
};

export type ProviderAccess = {
  provider: Provider;
  apiKey: string | null;
  session: string | null;
};

export type ProviderPolicyMapEntry = PolicyFields & { source: string };

type ProviderState = {
  access: ProviderAccess[];
  byId: Map<string, ProviderAccess>;
  policies: Map<string, ProviderPolicyMapEntry>;
  accountIds: Set<string>;
};

const policyOf = (
  row: RawProviderRow | undefined,
  defaults: { enabled: boolean; priority: number; quotaConfig: QuotaConfigType },
): PolicyFields => ({
  enabled: row?.enabled ?? defaults.enabled,
  priority: row?.priority ?? defaults.priority,
  fallbackProviderId: row?.fallback_provider_id ?? null,
  quotaConfig: parseQuotaConfig(row?.quota_config, defaults.quotaConfig),
});

const providerFrom = (
  base: {
    id: string;
    label: string;
    api: ProviderApi;
    baseURL: string;
    source: Provider["source"];
    keyState: Provider["keyState"];
    keyHint: string | null;
    models: ModelEntry[];
  },
  policy: PolicyFields,
): Provider => ({
  ...base,
  ...policy,
  source: base.source,
  keyState: base.keyState,
  keyHint: base.keyHint,
  models: base.models,
});

const applyPriceOverrides = (
  models: ModelEntry[],
  providerId: string,
  prices: Map<string, ModelEntry["price"]>,
): ModelEntry[] =>
  models.map((entry) => {
    const override = prices.get(`${providerId}\u0000${entry.id}`);
    return override ? { ...entry, price: override } : entry;
  });

const priceRowsOf = async (
  client: pg.PoolClient,
  account: string,
): Promise<Map<string, ModelEntry["price"]>> => {
  const rows = (
    await client.query<{ provider_id: string; model_id: string; price: ModelEntry["price"] }>(
      "select provider_id, model_id, price from settings_model_price where account_id=$1",
      [account],
    )
  ).rows;
  const map = new Map<string, ModelEntry["price"]>();
  for (const row of rows) map.set(`${row.provider_id}\u0000${row.model_id}`, row.price);
  return map;
};

let magpieCache = new Map<string, { at: number; provider: Provider | null }>();

export const clearMagpieDiscoveryCache = () => {
  magpieCache = new Map();
};

export type DiscoverMagpieOptions = {
  baseURL?: string | null;
  home?: string;
  fetch?: typeof fetch;
  force?: boolean;
};

const normalizeMagpieBase = (raw: string): string | null => {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  if (!isLoopbackBaseURL(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    const path = url.pathname.replace(/\/+$/, "");
    if (!path.endsWith("/v1")) url.pathname = `${path}/v1`.replace(/\/+/g, "/");
    return url.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
};

/** 动态探测本机 Magpie 网关（只读 loopback 地址与 /v1/models 清单，不读任何凭据）。 */
export async function discoverMagpieProvider(options: DiscoverMagpieOptions = {}): Promise<Provider | null> {
  if (process.env.REINLAB_DISABLE_MAGPIE === "1") return null;
  const explicitBase = options.baseURL ? normalizeMagpieBase(String(options.baseURL)) : null;
  const home = options.home ?? homedir();
  const cacheKey = `${options.home ?? ""}\u0000${explicitBase ?? ""}`;
  const cacheable = !options.force && !options.fetch;
  if (cacheable) {
    const cached = magpieCache.get(cacheKey);
    if (cached && Date.now() - cached.at < 15_000) return cached.provider;
  }
  const remember = (provider: Provider | null) => {
    if (cacheable) magpieCache.set(cacheKey, { at: Date.now(), provider });
    return provider;
  };
  try {
    let baseURL: string | null = null;
    if (options.baseURL) {
      baseURL = explicitBase;
      if (!baseURL) return remember(null);
    } else {
      const raw = await readFile(join(home, ".config/magpie/gateway.json"), "utf8");
      const parsed = JSON.parse(raw) as { addr?: unknown };
      const addr = typeof parsed.addr === "string" ? parsed.addr.trim() : "";
      if (!/^(127\.0\.0\.1|localhost):\d{2,5}$/.test(addr)) return remember(null);
      baseURL = normalizeMagpieBase(`http://${addr}`);
      if (!baseURL) return remember(null);
    }
    const fetcher = options.fetch ?? globalThis.fetch;
    const res = await fetcher(`${baseURL}/models`, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return remember(null);
    const json = (await res.json()) as { data?: { id?: unknown }[] };
    const ids = (json.data ?? [])
      .map((item) => (typeof item?.id === "string" ? item.id.trim() : ""))
      .filter(Boolean);
    if (!ids.length) return remember(null);
    const provider: Provider = {
      id: "magpie",
      label: "Magpie（本机网关）",
      api: "openai-chat",
      baseURL,
      source: "external_magpie",
      enabled: true,
      priority: DEFAULT_PRIORITY,
      fallbackProviderId: null,
      quotaConfig: { probeKind: "external_magpie" },
      keyState: "set",
      keyHint: null,
      models: ids.map((id) => ({
        id,
        name: id,
        contextWindow: null,
        vision: /deepseek-v4|gpt-6|gpt-5|gpt-4o|claude|gemini|kimi|mimo|vision|vl|seed/i.test(id) && !/asr/i.test(id),
        reasoning: /deepseek-v4|gpt-6|gpt-5|astra|sol|reason|think|pro|opus|sonnet|r1/i.test(id),
        price: null,
      })),
    };
    return remember(provider);
  } catch {
    return remember(null);
  }
}

async function loadProviderState(
  client: pg.PoolClient,
  account: string,
  deps: SettingsDeps,
): Promise<ProviderState> {
  const rows = (
    await client.query<RawProviderRow>(
      `select id,label,api,base_url,api_key_enc,key_hint,models,source,enabled,priority,
              fallback_provider_id,quota_config,created_at
         from settings_provider where account_id=$1 order by created_at asc, id asc`,
      [account],
    )
  ).rows;
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const prices = await priceRowsOf(client, account);
  const access: ProviderAccess[] = [];
  const byId = new Map<string, ProviderAccess>();
  const policies = new Map<string, ProviderPolicyMapEntry>();
  const accountIds = new Set<string>();

  for (const row of rows) {
    if (row.source === "account") {
      accountIds.add(row.id);
      policies.set(row.id, { ...policyOf(row, { enabled: true, priority: DEFAULT_PRIORITY, quotaConfig: DEFAULT_QUOTA_CONFIG }), source: "account" });
    } else {
      policies.set(row.id, {
        ...policyOf(row, {
          enabled: true,
          priority: DEFAULT_PRIORITY,
          quotaConfig:
            row.source === "external_magpie"
              ? { probeKind: "external_magpie" }
              : inferQuotaConfig(row.base_url),
        }),
        source: row.source,
      });
    }
  }

  const logConflict = (id: string, kind: string) => {
    console.error(JSON.stringify({ code: "SETTINGS_PROVIDER_ID_CONFLICT", providerId: id, kind }));
  };

  const addAccess = (entry: ProviderAccess) => {
    access.push(entry);
    byId.set(entry.provider.id, entry);
  };

  // 1) local_env 合成源
  if (deps.local) {
    const id = deps.local.id;
    if (accountIds.has(id)) {
      logConflict(id, "local_env_account_row_preserved");
    } else if (!byId.has(id)) {
      const row = rowById.get(id);
      const policy = policyOf(row, {
        enabled: true,
        priority: DEFAULT_PRIORITY,
        quotaConfig: inferQuotaConfig(deps.local.baseURL),
      });
      const models = applyPriceOverrides(deps.local.models, id, prices);
      const provider = providerFrom(
        {
          id,
          label: deps.local.label,
          api: deps.local.api,
          baseURL: deps.local.baseURL,
          source: "local_env",
          keyState: deps.local.apiKey ? "set" : "missing",
          keyHint: deps.local.apiKey ? hintOf(deps.local.apiKey) : null,
          models,
        },
        policy,
      );
      policies.set(id, { ...policy, source: "local_env" });
      addAccess({
        provider,
        apiKey: deps.local.apiKey ?? null,
        session: sameGatewaySession(deps.local.baseURL, deps),
      });
    }
  }

  // 2) external_magpie 合成源（实时发现，失败/禁用时不出现；覆写行留在库里）
  const magpie = await discoverMagpieProvider({
    baseURL: deps.magpieBaseURL ?? null,
    ...(deps.home ? { home: deps.home } : {}),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });
  if (magpie) {
    if (accountIds.has(magpie.id)) {
      logConflict(magpie.id, "external_magpie_account_row_preserved");
    } else if (!byId.has(magpie.id)) {
      const row = rowById.get(magpie.id);
      const policy = policyOf(row, {
        enabled: magpie.enabled,
        priority: magpie.priority,
        quotaConfig: magpie.quotaConfig,
      });
      const models = applyPriceOverrides(magpie.models, magpie.id, prices);
      policies.set(magpie.id, { ...policy, source: "external_magpie" });
      addAccess({
        provider: providerFrom(
          {
            id: magpie.id,
            label: magpie.label,
            api: magpie.api,
            baseURL: magpie.baseURL,
            source: "external_magpie",
            keyState: "set",
            keyHint: null,
            models,
          },
          policy,
        ),
        apiKey: null,
        session: null,
      });
    }
  }

  // 3) 账户供应商（source='account'）
  for (const row of rows) {
    if (row.source !== "account") continue;
    let apiKey: string | null = null;
    if (row.api_key_enc && deps.secretsKey) {
      try {
        apiKey = decryptKey(deps.secretsKey, row.api_key_enc);
      } catch {
        apiKey = null;
      }
    }
    const policy = policyOf(row, { enabled: true, priority: DEFAULT_PRIORITY, quotaConfig: DEFAULT_QUOTA_CONFIG });
    const models = applyPriceOverrides(row.models ?? [], row.id, prices);
    addAccess({
      provider: providerFrom(
        {
          id: row.id,
          label: row.label,
          api: row.api,
          baseURL: row.base_url,
          source: "account",
          keyState: row.api_key_enc ? "set" : "missing",
          keyHint: row.key_hint,
          models,
        },
        policy,
      ),
      apiKey,
      session: sameGatewaySession(row.base_url, deps),
    });
  }

  return { access, byId, policies, accountIds };
}

export async function listProviderAccess(
  client: pg.PoolClient,
  account: string,
  deps: SettingsDeps,
): Promise<ProviderAccess[]> {
  return (await loadProviderState(client, account, deps)).access;
}

export async function listProviders(client: pg.PoolClient, account: string, deps: SettingsDeps): Promise<Provider[]> {
  return (await listProviderAccess(client, account, deps)).map((entry) => entry.provider);
}

const findProvider = async (client: pg.PoolClient, account: string, deps: SettingsDeps, id: string) => {
  const state = await loadProviderState(client, account, deps);
  const access = state.byId.get(id);
  if (!access) throw new ApiFailure("PROVIDER_NOT_FOUND", 404, "没有这个供应商。");
  return access.provider;
};

/** 解析 `供应商id/模型id`；裸型号按 local_env 的供应商。 */
export function parseRef(ref: string, localId: string): { providerId: string; modelId: string } {
  const slash = ref.indexOf("/");
  if (slash < 0) return { providerId: localId, modelId: ref };
  return { providerId: ref.slice(0, slash), modelId: ref.slice(slash + 1) };
}

export async function modelSettings(client: pg.PoolClient, account: string, deps: SettingsDeps): Promise<ModelSettings> {
  const providers = await listProviders(client, account, deps);
  const localId = deps.local?.id ?? "deepseek-official";
  const def = (
    await client.query<{ model: string }>("select model from settings_default_model where account_id=$1", [account])
  ).rows[0]?.model;
  const roleRows = (
    await client.query<{ bench: string; role: string; model: string | null }>(
      "select bench, role, model from settings_role_model where account_id=$1",
      [account],
    )
  ).rows;
  const roleMap = new Map(roleRows.map((row) => [`${row.bench}:${row.role}`, row.model]));
  const roles: AssistantRole[] = ROLES.map((role) => ({
    ...role,
    model: (roleMap.get(`${role.bench}:${role.role}`) as ModelRef | null | undefined) ?? null,
  }));
  const fallback = deps.local?.models[0]?.id ?? "deepseek-v4.1-flash";
  let defaultRef: ModelRef | undefined = def as ModelRef | undefined;
  if (!defaultRef) {
    const first =
      providers.find(
        (provider) =>
          provider.enabled &&
          provider.models.length > 0 &&
          (provider.source === "external_magpie" || provider.keyState === "set"),
      ) ?? providers.find((provider) => provider.models.length > 0);
    defaultRef = first
      ? (`${first.id}/${first.models[0]!.id}` as ModelRef)
      : (`${localId}/${fallback}` as ModelRef);
  }
  return {
    default: defaultRef,
    providers,
    roles,
  };
}

const acquireProviderLock = async (client: pg.PoolClient, account: string) => {
  await client.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [`settings:providers:${account}`]);
};

const validateFallback = async (
  client: pg.PoolClient,
  account: string,
  deps: SettingsDeps,
  currentId: string,
  fallbackProviderId: string | null,
  currentPolicy: PolicyFields,
) => {
  if (fallbackProviderId === null) return;
  if (fallbackProviderId === currentId)
    throw new ApiFailure("INVALID_INPUT", 400, "备用供应商不能指向自己。");
  const state = await loadProviderState(client, account, deps);
  if (!state.byId.has(fallbackProviderId))
    throw new ApiFailure("INVALID_INPUT", 400, "备用供应商不存在。");
  const policyOfId = (id: string): string | null => {
    if (id === currentId) return currentPolicy.fallbackProviderId;
    const access = state.byId.get(id);
    if (access) return access.provider.fallbackProviderId;
    return state.policies.get(id)?.fallbackProviderId ?? null;
  };
  const seen = new Set<string>();
  let cursor: string | null = fallbackProviderId;
  while (cursor) {
    if (cursor === currentId)
      throw new ApiFailure("INVALID_INPUT", 400, "备用供应商链路不能成环。");
    if (seen.has(cursor))
      throw new ApiFailure("INVALID_INPUT", 400, "备用供应商链路不能成环。");
    seen.add(cursor);
    cursor = policyOfId(cursor);
  }
};

export async function createProvider(
  client: pg.PoolClient,
  account: string,
  deps: SettingsDeps,
  input: ProviderCreate,
): Promise<Provider> {
  if (!deps.secretsKey) throw new ApiFailure("SECRETS_KEY_MISSING", 503, "没有配置 REINLAB_SECRETS_KEY，暂时不能保存 key。");
  await acquireProviderLock(client, account);
  const reserved = new Set<string>(["magpie", ...(deps.local?.id ? [deps.local.id] : [])]);
  const existingIds = new Set(
    (await client.query<{ id: string }>("select id from settings_provider where account_id=$1", [account])).rows.map(
      (row) => row.id,
    ),
  );
  let id = slugify(input.label);
  for (let attempt = 0; attempt < 20 && (reserved.has(id) || existingIds.has(id)); attempt += 1) id = slugify(input.label);
  if (reserved.has(id) || existingIds.has(id))
    throw new ApiFailure("INVALID_INPUT", 400, "供应商 id 冲突，请重试。");
  const policy: PolicyFields = {
    enabled: input.enabled ?? true,
    priority: input.priority ?? DEFAULT_PRIORITY,
    fallbackProviderId: input.fallbackProviderId ?? null,
    quotaConfig: input.quotaConfig ?? DEFAULT_QUOTA_CONFIG,
  };
  await validateFallback(client, account, deps, id, policy.fallbackProviderId, policy);
  await client.query(
    `insert into settings_provider(
       account_id,id,label,api,base_url,api_key_enc,key_hint,models,source,enabled,priority,fallback_provider_id,quota_config
     ) values($1,$2,$3,$4,$5,$6,$7,$8::jsonb,'account',$9,$10,$11,$12::jsonb)`,
    [
      account,
      id,
      input.label,
      inferProviderApi(input.baseURL, input.api),
      normalizeProviderBase(input.baseURL),
      encryptKey(deps.secretsKey, input.apiKey),
      hintOf(input.apiKey),
      JSON.stringify(input.models),
      policy.enabled,
      policy.priority,
      policy.fallbackProviderId,
      JSON.stringify(policy.quotaConfig),
    ],
  );
  return findProvider(client, account, deps, id);
}

const applySyntheticPrices = async (
  client: pg.PoolClient,
  account: string,
  provider: Provider,
  models: ModelEntry[],
) => {
  for (const entry of models) {
    if (!provider.models.some((model) => model.id === entry.id))
      throw new ApiFailure("MODEL_NOT_ALLOWED", 400, "这个型号不在供应商的清单里。");
    if (entry.price) {
      await client.query(
        `insert into settings_model_price(account_id,provider_id,model_id,price,updated_at)
         values($1,$2,$3,$4::jsonb,now())
         on conflict (account_id,provider_id,model_id)
         do update set price=excluded.price, updated_at=now()`,
        [account, provider.id, entry.id, JSON.stringify(entry.price)],
      );
    } else {
      await client.query(
        "delete from settings_model_price where account_id=$1 and provider_id=$2 and model_id=$3",
        [account, provider.id, entry.id],
      );
    }
  }
};

export async function patchProvider(
  client: pg.PoolClient,
  account: string,
  deps: SettingsDeps,
  id: string,
  input: Partial<ProviderCreate> & { apiKey?: string },
): Promise<Provider> {
  await acquireProviderLock(client, account);
  const state = await loadProviderState(client, account, deps);
  const access = state.byId.get(id);
  if (!access) throw new ApiFailure("PROVIDER_NOT_FOUND", 404, "没有这个供应商。");
  const existing = access.provider;

  if (existing.source !== "account") {
    if (
      input.label !== undefined ||
      input.api !== undefined ||
      input.baseURL !== undefined ||
      input.apiKey !== undefined
    )
      throw new ApiFailure("INVALID_INPUT", 400, "本机来源供应商只允许修改路由策略、额度及已发现型号的价格。");
    const nextPolicy: PolicyFields = {
      enabled: input.enabled ?? existing.enabled,
      priority: input.priority ?? existing.priority,
      fallbackProviderId:
        input.fallbackProviderId !== undefined ? input.fallbackProviderId : existing.fallbackProviderId,
      quotaConfig: input.quotaConfig ?? existing.quotaConfig,
    };
    if (input.fallbackProviderId !== undefined)
      await validateFallback(client, account, deps, id, nextPolicy.fallbackProviderId, nextPolicy);
    const existingOverride = (
      await client.query<{ id: string }>(
        "select id from settings_provider where account_id=$1 and id=$2 and source=$3",
        [account, id, existing.source],
      )
    ).rows[0];
    if (!existingOverride) {
      await client.query(
        `insert into settings_provider(
           account_id,id,label,api,base_url,api_key_enc,key_hint,models,source,enabled,priority,fallback_provider_id,quota_config
         ) values($1,$2,$3,$4,$5,null,null,'[]'::jsonb,$6,$7,$8,$9,$10::jsonb)`,
        [
          account,
          id,
          existing.label,
          existing.api,
          existing.baseURL,
          existing.source,
          nextPolicy.enabled,
          nextPolicy.priority,
          nextPolicy.fallbackProviderId,
          JSON.stringify(nextPolicy.quotaConfig),
        ],
      );
    } else {
      await client.query(
        `update settings_provider
            set enabled=$3, priority=$4, fallback_provider_id=$5, quota_config=$6::jsonb, updated_at=now()
          where account_id=$1 and id=$2 and source=$7`,
        [
          account,
          id,
          nextPolicy.enabled,
          nextPolicy.priority,
          nextPolicy.fallbackProviderId,
          JSON.stringify(nextPolicy.quotaConfig),
          existing.source,
        ],
      );
    }
    if (input.models !== undefined) await applySyntheticPrices(client, account, existing, input.models);
    return findProvider(client, account, deps, id);
  }

  const row = (
    await client.query<{ id: string }>(
      "select id from settings_provider where account_id=$1 and id=$2 and source='account'",
      [account, id],
    )
  ).rows[0];
  if (!row) throw new ApiFailure("PROVIDER_NOT_FOUND", 404, "没有这个供应商。");
  if (input.apiKey && !deps.secretsKey) throw new ApiFailure("SECRETS_KEY_MISSING", 503, "没有配置 REINLAB_SECRETS_KEY，暂时不能保存 key。");
  if (input.fallbackProviderId !== undefined) {
    const nextPolicy: PolicyFields = {
      enabled: input.enabled ?? existing.enabled,
      priority: input.priority ?? existing.priority,
      fallbackProviderId: input.fallbackProviderId,
      quotaConfig: input.quotaConfig ?? existing.quotaConfig,
    };
    await validateFallback(client, account, deps, id, nextPolicy.fallbackProviderId, nextPolicy);
  }
  const sets: string[] = ["updated_at=now()"];
  const values: unknown[] = [account, id];
  const add = (column: string, value: unknown) => {
    values.push(value);
    sets.push(`${column}=$${values.length}`);
  };
  if (input.label !== undefined) add("label", input.label);
  if (input.api !== undefined) add("api", input.api);
  if (input.baseURL !== undefined) add("base_url", normalizeProviderBase(input.baseURL));
  if (input.models !== undefined) sets.push(`models=$${values.push(JSON.stringify(input.models))}::jsonb`);
  if (input.apiKey !== undefined) {
    sets.push(`api_key_enc=$${values.push(encryptKey(deps.secretsKey!, input.apiKey))}`);
    sets.push(`key_hint=$${values.push(hintOf(input.apiKey))}`);
  }
  if (input.enabled !== undefined) add("enabled", input.enabled);
  if (input.priority !== undefined) add("priority", input.priority);
  if (input.fallbackProviderId !== undefined) add("fallback_provider_id", input.fallbackProviderId);
  if (input.quotaConfig !== undefined) sets.push(`quota_config=$${values.push(JSON.stringify(input.quotaConfig))}::jsonb`);
  await client.query(`update settings_provider set ${sets.join(",")} where account_id=$1 and id=$2`, values);
  if (input.models !== undefined)
    await client.query("delete from settings_model_price where account_id=$1 and provider_id=$2", [account, id]);
  return findProvider(client, account, deps, id);
}

export async function deleteProvider(
  client: pg.PoolClient,
  account: string,
  deps: SettingsDeps,
  id: string,
): Promise<void> {
  void deps;
  await acquireProviderLock(client, account);
  const provider = (
    await client.query<{ id: string }>(
      "select id from settings_provider where account_id=$1 and id=$2 and source='account'",
      [account, id],
    )
  ).rows[0];
  if (!provider) throw new ApiFailure("PROVIDER_NOT_FOUND", 404, "没有这个供应商。");
  const prefix = `${id}/%`;
  await client.query(
    "update settings_provider set fallback_provider_id=null, updated_at=now() where account_id=$1 and fallback_provider_id=$2",
    [account, id],
  );
  await client.query("delete from settings_model_price where account_id=$1 and provider_id=$2", [account, id]);
  await client.query("delete from provider_runtime_state where account_id=$1 and provider_id=$2", [account, id]);
  await client.query(
    "update settings_role_model set model=null, updated_at=now() where account_id=$1 and model like $2",
    [account, prefix],
  );
  await client.query("delete from settings_default_model where account_id=$1 and model like $2", [account, prefix]);
  await client.query("delete from settings_provider where account_id=$1 and id=$2 and source='account'", [account, id]);
}

const keyFor = async (
  client: pg.PoolClient,
  account: string,
  deps: SettingsDeps,
  provider: Provider,
): Promise<{ key: string | null; session: string | null }> => {
  if (provider.source === "external_magpie") return { key: null, session: null };
  if (provider.source === "local_env") {
    return { key: deps.local?.apiKey ?? null, session: sameGatewaySession(provider.baseURL, deps) };
  }
  if (!deps.secretsKey) return { key: null, session: sameGatewaySession(provider.baseURL, deps) };
  const row = (
    await client.query<{ api_key_enc: string | null }>(
      "select api_key_enc from settings_provider where account_id=$1 and id=$2 and source='account'",
      [account, provider.id],
    )
  ).rows[0];
  if (!row?.api_key_enc) return { key: null, session: sameGatewaySession(provider.baseURL, deps) };
  try {
    return { key: decryptKey(deps.secretsKey, row.api_key_enc), session: sameGatewaySession(provider.baseURL, deps) };
  } catch {
    return { key: null, session: sameGatewaySession(provider.baseURL, deps) };
  }
};

const modelsUrlOf = (baseURL: string): string => {
  const base = normalizeProviderBase(baseURL);
  return base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
};

/** 一键获取供应商的可用型号（OpenAI /v1/models；Anthropic /v1/models）。 */
export async function fetchProviderModels(
  client: pg.PoolClient,
  account: string,
  deps: SettingsDeps,
  id: string,
): Promise<{ id: string; name: string }[]> {
  const provider = await findProvider(client, account, deps, id);
  const { key, session } = await keyFor(client, account, deps, provider);
  if (provider.source === "external_magpie") {
    if (!isLoopbackBaseURL(provider.baseURL))
      throw new ApiFailure("PROVIDER_BASE_INVALID", 400, "外部 Magpie 只允许本机 loopback 地址。");
  } else if (!key) {
    if (provider.source === "account" && !deps.secretsKey)
      throw new ApiFailure("SECRETS_KEY_MISSING", 503, "没有配置 REINLAB_SECRETS_KEY，解不开 key。");
    throw new ApiFailure("PROVIDER_KEY_MISSING", 400, "这个供应商没有 key。");
  }
  const target = modelsUrlOf(provider.baseURL);
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const response = await fetchImpl(target, {
    headers: {
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...(key && provider.api === "anthropic-messages"
        ? { "x-api-key": key, "anthropic-version": "2023-06-01" }
        : {}),
      ...(session ? { "x-opencode-session": session } : {}),
    },
    ...(provider.source === "external_magpie" ? { redirect: "error" as const } : {}),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  if (!response.ok) throw new ApiFailure("PROVIDER_MODELS_FAILED", 503, sanitizeError(`上游 ${response.status}：${text}`, key));
  const body = JSON.parse(text) as { data?: { id?: string; display_name?: string }[] };
  return (body.data ?? [])
    .filter((item): item is { id: string } => typeof item.id === "string")
    .map((item) => ({ id: item.id, name: (item as { display_name?: string }).display_name ?? item.id }));
}

/** 把一键获取到的型号加进供应商（已有型号跳过）。 */
export async function addProviderModels(
  client: pg.PoolClient,
  account: string,
  id: string,
  models: { id: string; name?: string }[],
): Promise<number> {
  const row = (
    await client.query<{ models: ModelEntry[] }>(
      "select models from settings_provider where account_id=$1 and id=$2 and source='account'",
      [account, id],
    )
  ).rows[0];
  if (!row) throw new ApiFailure("PROVIDER_NOT_FOUND", 404, "本机来源的供应商不能在页面加型号。");
  const existing = new Set((row.models ?? []).map((entry) => entry.id));
  const added = models
    .filter((model) => model.id && !existing.has(model.id))
    .map((model) => ({
      id: model.id, name: model.name ?? model.id, contextWindow: null,
      vision: /deepseek-v4|gpt-6|gpt-5|claude|gemini|kimi|mimo|vision|vl|4o|seed|pro/i.test(model.id) && !/asr/i.test(model.id),
      reasoning: /deepseek-v4|gpt-6|gpt-5|astra|sol|reason|think|opus|sonnet|r1/i.test(model.id), price: null,
    }));
  if (!added.length) return 0;
  await client.query("update settings_provider set models=$3::jsonb, updated_at=now() where account_id=$1 and id=$2", [
    account, id, JSON.stringify([...(row.models ?? []), ...added]),
  ]);
  return added.length;
}

type ChatUsage = { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number };

const finiteNonNeg = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

const extractTestUsage = (api: ProviderApi, raw: unknown): ChatUsage | undefined => {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, any>) : null;
  if (!obj) return undefined;
  const usage = obj.usage && typeof obj.usage === "object" ? (obj.usage as Record<string, any>) : null;
  if (!usage) return undefined;
  const out: ChatUsage = {};
  if (api === "anthropic-messages") {
    const input = finiteNonNeg(usage.input_tokens);
    const output = finiteNonNeg(usage.output_tokens);
    const cacheRead = finiteNonNeg(usage.cache_read_input_tokens);
    if (input !== undefined) out.inputTokens = input;
    if (output !== undefined) out.outputTokens = output;
    if (cacheRead !== undefined) out.cacheReadTokens = cacheRead;
  } else {
    const rawInput = finiteNonNeg(usage.input_tokens ?? usage.prompt_tokens);
    const output = finiteNonNeg(usage.output_tokens ?? usage.completion_tokens);
    const cached = finiteNonNeg(
      usage.input_tokens_details?.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens,
    );
    if (rawInput !== undefined)
      out.inputTokens = cached !== undefined && cached > 0 ? Math.max(0, rawInput - cached) : rawInput;
    if (output !== undefined) out.outputTokens = output;
    if (cached !== undefined) out.cacheReadTokens = cached;
  }
  return out.inputTokens !== undefined || out.outputTokens !== undefined || out.cacheReadTokens !== undefined
    ? out
    : undefined;
};

/** 用量计价：每百万 token 的人民币价；没价格返回 null（不记 0）。 */
export const costOf = (
  price: ModelEntry["price"],
  usage: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number },
): number | null => {
  if (!price) return null;
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  const cache = usage.cacheReadTokens ?? 0;
  const cost =
    (input * price.input + output * price.output + (price.cacheRead ? cache * price.cacheRead : 0)) / 1_000_000;
  return Number(cost.toFixed(6));
};

export async function testProvider(
  client: pg.PoolClient,
  account: string,
  deps: SettingsDeps,
  id: string,
  modelId: string,
): Promise<ProviderTestResult> {
  const provider = await findProvider(client, account, deps, id);
  const { key, session } = await keyFor(client, account, deps, provider);
  const started = Date.now();
  const model = modelId;
  try {
    if (provider.source === "external_magpie" && !isLoopbackBaseURL(provider.baseURL))
      throw new Error("外部 Magpie 只允许本机 loopback 地址。");
    if (provider.source !== "external_magpie" && !key) throw new Error("这个供应商没有 key。");
    const base = normalizeProviderBase(provider.baseURL);
    const isOpenAi = provider.api === "openai-responses" || provider.api === "openai-chat";
    const path = provider.api === "openai-responses" ? "/responses" : provider.api === "openai-chat" ? "/chat/completions" : "/messages";
    const target = base.endsWith("/v1") ? `${base}${path}` : `${base}/v1${path}`;
    const fetchImpl = deps.fetch ?? globalThis.fetch;
    const response = await fetchImpl(target, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(key
          ? isOpenAi
            ? { authorization: `Bearer ${key}` }
            : { "x-api-key": key, "anthropic-version": "2023-06-01" }
          : {}),
        ...(session ? { "x-opencode-session": session } : {}),
      },
      ...(provider.source === "external_magpie" ? { redirect: "error" as const } : {}),
      body: JSON.stringify(
        provider.api === "openai-responses"
          ? { model, input: "ping", max_output_tokens: 16 }
          : { model, max_tokens: 16, messages: [{ role: "user", content: "ping" }] },
      ),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await response.text();
    try {
      const { recordRateLimitHeadersWithClient } = await import("./gateway");
      await recordRateLimitHeadersWithClient(client, account, provider.id, response.status, response.headers, Date.now());
    } catch {
      /* 限流快照失败不影响测通结果 */
    }
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    const usage = extractTestUsage(provider.api, parsed);
    const known = usage?.inputTokens !== undefined && usage?.outputTokens !== undefined;
    const price = provider.models.find((entry) => entry.id === model)?.price ?? null;
    const cost = known && price ? costOf(price, usage!) : null;
    await recordUsage(client, {
      account,
      dossier: null,
      run: null,
      purpose: "provider_test",
      provider: provider.id,
      model,
      known,
      inputTokens: known ? usage!.inputTokens! : null,
      outputTokens: known ? usage!.outputTokens! : null,
      cacheReadTokens: known ? (usage!.cacheReadTokens ?? null) : null,
      cacheWriteTokens: null,
      costCny: cost === null ? null : cost.toFixed(6),
    }).catch(() => undefined);
    if (!response.ok)
      return { ok: false, ms: Date.now() - started, model, error: sanitizeError(`上游 ${response.status}：${text}`, key) };
    return { ok: true, ms: Date.now() - started, model };
  } catch (error) {
    return { ok: false, ms: Date.now() - started, model, error: sanitizeError(String((error as Error).message ?? error), key) };
  }
}

export async function setDefaultModel(client: pg.PoolClient, account: string, deps: SettingsDeps, ref: string): Promise<void> {
  const localId = deps.local?.id ?? "deepseek-official";
  const { providerId, modelId } = parseRef(ref, localId);
  const provider = await findProvider(client, account, deps, providerId);
  if (!provider.models.some((entry) => entry.id === modelId))
    throw new ApiFailure("MODEL_NOT_ALLOWED", 400, "这个型号不在供应商的清单里。");
  await client.query(
    "insert into settings_default_model(account_id,model,updated_at) values($1,$2,now()) on conflict (account_id) do update set model=excluded.model, updated_at=now()",
    [account, ref],
  );
}

export async function setRoleModel(
  client: pg.PoolClient,
  account: string,
  deps: SettingsDeps,
  input: { bench: string; role: string; model: string | null },
): Promise<void> {
  if (!ROLES.some((role) => role.bench === input.bench && role.role === input.role))
    throw new ApiFailure("ROLE_UNKNOWN", 400, "没有这个助手。");
  if (input.model) {
    const localId = deps.local?.id ?? "deepseek-official";
    const { providerId, modelId } = parseRef(input.model, localId);
    const provider = await findProvider(client, account, deps, providerId);
    if (!provider.models.some((entry) => entry.id === modelId))
      throw new ApiFailure("MODEL_NOT_ALLOWED", 400, "这个型号不在供应商的清单里。");
  }
  await client.query(
    `insert into settings_role_model(account_id,bench,role,model,updated_at) values($1,$2,$3,$4,now())
     on conflict (account_id,bench,role) do update set model=excluded.model, updated_at=now()`,
    [account, input.bench, input.role, input.model],
  );
}

export type ResolvedModel = {
  ref: string;
  providerId: string;
  modelId: string;
  api: ProviderApi;
  baseURL: string;
  apiKey: string | null;
  price: ModelEntry["price"];
  vision: boolean;
  /** 网关会话头（opencodego 需要；同域名才带）。 */
  session: string | null;
};

const toResolvedModel = (
  route: {
    ref: string;
    providerId: string;
    modelId: string;
    api: ProviderApi;
    baseURL: string;
    apiKey: string | null;
    price: ModelEntry["price"];
    vision: boolean;
    session: string | null;
  },
): ResolvedModel => ({
  ref: route.ref,
  providerId: route.providerId,
  modelId: route.modelId,
  api: route.api,
  baseURL: route.baseURL,
  apiKey: route.apiKey,
  price: route.price,
  vision: route.vision,
  session: route.session,
});

/** 解析任意 `providerId/modelId` 到可执行通道（支持账户供应商、本机 local_env 与外部 Magpie）。 */
export async function resolveModelRef(
  client: pg.PoolClient,
  account: string,
  deps: SettingsDeps,
  ref: string,
): Promise<ResolvedModel> {
  const state = await loadProviderState(client, account, deps);
  const localId = deps.local?.id ?? "deepseek-official";
  const parsed = parseRef(ref, localId);
  const access = state.byId.get(parsed.providerId);
  if (!access) throw new ApiFailure("PROVIDER_NOT_FOUND", 404, "没有这个供应商。");
  const entry = access.provider.models.find((model) => model.id === parsed.modelId);
  return toResolvedModel({
    ref: `${access.provider.id}/${parsed.modelId}`,
    providerId: access.provider.id,
    modelId: parsed.modelId,
    api: access.provider.api,
    baseURL: access.provider.baseURL,
    apiKey: access.apiKey,
    price: entry?.price ?? null,
    vision: Boolean(entry?.vision),
    session: access.session,
  });
}

/** 起 run 的型号：请求带的 > 助手选的 > 默认；统一交给网关候选解析器（含备用/优先级/冷却）。 */
export async function resolveRunModel(
  client: pg.PoolClient,
  account: string,
  runId: string,
  deps: SettingsDeps,
  options: { protocol?: ProviderApi | null; needVision?: boolean } = {},
): Promise<ResolvedModel | null> {
  const run = (
    await client.query<{ mode: string; input: Record<string, unknown> }>(
      "select mode, input from run where account_id=$1 and id=$2",
      [account, runId],
    )
  ).rows[0];
  if (!run) return null;
  const input = run.input && typeof run.input === "object" ? run.input : {};
  const explicitRef = typeof input.model === "string" && input.model.trim() ? input.model.trim() : undefined;
  const mode = String(run.mode ?? "");
  const bench =
    mode === "creative" ? "creative" : mode === "explore" ? "exploration" : mode === "curriculum" ? "curriculum" : "research";
  const role =
    typeof input.role === "string" && input.role.trim()
      ? input.role.trim()
      : mode === "creative"
        ? "advisor"
        : mode === "explore"
          ? "plan"
          : mode === "curriculum"
            ? "lecturer"
            : mode === "auto"
              ? "read"
              : mode || "read";
  const { resolveRouteWithFallback } = await import("./gateway");
  const routes = await resolveRouteWithFallback(
    {
      client,
      settings: deps,
      account,
      bench,
      role,
      purpose: "planning",
    },
    {
      ...(explicitRef ? { ref: explicitRef } : {}),
      bench,
      role,
      ...(options.protocol ? { protocol: options.protocol } : {}),
      ...(options.needVision ? { needVision: true } : {}),
    },
  );
  const route = routes[0];
  if (!route) return null;
  return toResolvedModel(route);
}
