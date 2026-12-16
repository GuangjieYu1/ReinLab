/**
 * 设置页 · 模型：供应商（key 加密）、型号、价格、默认与各助手型号。
 * 契约：packages/contracts/src/settings.ts；brief：design/prd/39-settings-models-brief.md。
 */
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import type {
  AssistantRole,
  ModelEntry,
  ModelRef,
  ModelSettings,
  Provider,
  ProviderApi,
  ProviderCreate,
  ProviderTestResult,
} from "@reinlab/contracts";
import { ApiFailure } from "../api/errors";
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
];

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

const sameGatewaySession = (baseURL: string, deps: SettingsDeps): boolean => {
  if (!deps.local?.session || !deps.local.baseURL) return false;
  try {
    return new URL(normalizeProviderBase(baseURL)).host === new URL(normalizeProviderBase(deps.local.baseURL)).host;
  } catch {
    return false;
  }
};

const slugify = (label: string) => {
  const base = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
  return `${base || "provider"}-${randomBytes(3).toString("hex")}`;
};

const hintOf = (key: string) => "…" + key.slice(-4);

const sanitizeError = (message: string, key: string | null) =>
  (key ? message.split(key).join("[redacted]") : message).slice(0, 380);

const priceFor = async (client: pg.PoolClient, account: string, providerId: string, modelId: string): Promise<ModelEntry["price"]> => {
  const row = (
    await client.query<{ price: ModelEntry["price"] }>(
      "select price from settings_model_price where account_id=$1 and provider_id=$2 and model_id=$3",
      [account, providerId, modelId],
    )
  ).rows[0];
  return row?.price ?? null;
};

const withPrice = (entry: ModelEntry, price: ModelEntry["price"]): ModelEntry => ({
  ...entry,
  price: price ?? entry.price,
});

let magpieCache: { at: number; provider: Provider | null } | null = null;

/** 动态探测本机 Magpie 网关（只读 loopback 地址与 /v1/models 清单，不读任何凭据）。 */
export async function discoverMagpieProvider(): Promise<Provider | null> {
  if (process.env.REINLAB_DISABLE_MAGPIE === "1") return null;
  if (magpieCache && Date.now() - magpieCache.at < 15_000) return magpieCache.provider;
  try {
    const raw = await readFile(join(homedir(), ".config/magpie/gateway.json"), "utf8");
    const parsed = JSON.parse(raw) as { addr?: unknown };
    const addr = typeof parsed.addr === "string" ? parsed.addr.trim() : "";
    if (!/^(127\.0\.0\.1|localhost):\d{2,5}$/.test(addr)) {
      magpieCache = { at: Date.now(), provider: null };
      return null;
    }
    const baseURL = `http://${addr}/v1`;
    const res = await fetch(`${baseURL}/models`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) {
      magpieCache = { at: Date.now(), provider: null };
      return null;
    }
    const json = (await res.json()) as { data?: { id?: unknown }[] };
    const ids = (json.data ?? [])
      .map((item) => (typeof item?.id === "string" ? item.id.trim() : ""))
      .filter(Boolean);
    if (!ids.length) {
      magpieCache = { at: Date.now(), provider: null };
      return null;
    }
    const provider: Provider = {
      id: "magpie",
      label: "Magpie（本机网关）",
      api: "openai-chat",
      baseURL,
      source: "local_env",
      keyState: "set",
      keyHint: "local",
      models: ids.map((id) => ({
        id,
        name: id,
        contextWindow: null,
        vision: /gpt-6|gpt-5|gpt-4o|claude|gemini|kimi|mimo|vision|vl|seed/i.test(id) && !/asr/i.test(id),
        reasoning: /gpt-6|gpt-5|astra|sol|reason|think|pro|opus|sonnet/i.test(id),
        price: null,
      })),
    };
    magpieCache = { at: Date.now(), provider };
    return provider;
  } catch {
    magpieCache = { at: Date.now(), provider: null };
    return null;
  }
}

export async function listProviders(client: pg.PoolClient, account: string, deps: SettingsDeps): Promise<Provider[]> {
  const out: Provider[] = [];
  if (deps.local) {
    const models = await Promise.all(
      deps.local.models.map(async (entry) => withPrice(entry, await priceFor(client, account, deps.local!.id, entry.id))),
    );
    out.push({
      id: deps.local.id,
      label: deps.local.label,
      api: deps.local.api,
      baseURL: deps.local.baseURL,
      source: "local_env",
      keyState: deps.local.apiKey ? "set" : "missing",
      keyHint: deps.local.apiKey ? hintOf(deps.local.apiKey) : null,
      models,
    });
  }
  const magpie = await discoverMagpieProvider();
  if (magpie) {
    const models = await Promise.all(
      magpie.models.map(async (entry) => withPrice(entry, await priceFor(client, account, magpie.id, entry.id))),
    );
    out.push({ ...magpie, models });
  }
  const rows = (
    await client.query<{
      id: string; label: string; api: ProviderApi; base_url: string; api_key_enc: string | null; key_hint: string | null; models: ModelEntry[];
    }>("select id,label,api,base_url,api_key_enc,key_hint,models from settings_provider where account_id=$1 order by created_at", [account])
  ).rows;
  for (const row of rows) {
    const models = await Promise.all(
      (row.models ?? []).map(async (entry) => withPrice(entry, await priceFor(client, account, row.id, entry.id))),
    );
    out.push({
      id: row.id,
      label: row.label,
      api: row.api,
      baseURL: row.base_url,
      source: "account",
      keyState: row.api_key_enc ? "set" : "missing",
      keyHint: row.key_hint,
      models,
    });
  }
  return out;
}

const findProvider = async (client: pg.PoolClient, account: string, deps: SettingsDeps, id: string) => {
  const providers = await listProviders(client, account, deps);
  const provider = providers.find((item) => item.id === id);
  if (!provider) throw new ApiFailure("PROVIDER_NOT_FOUND", 404, "没有这个供应商。");
  return provider;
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
  return {
    default: (def as ModelRef | undefined) ?? (`${localId}/${fallback}` as ModelRef),
    providers,
    roles,
  };
}

export async function createProvider(
  client: pg.PoolClient,
  account: string,
  deps: SettingsDeps,
  input: ProviderCreate,
): Promise<Provider> {
  if (!deps.secretsKey) throw new ApiFailure("SECRETS_KEY_MISSING", 503, "没有配置 REINLAB_SECRETS_KEY，暂时不能保存 key。");
  const id = slugify(input.label);
  await client.query(
    "insert into settings_provider(account_id,id,label,api,base_url,api_key_enc,key_hint,models) values($1,$2,$3,$4,$5,$6,$7,$8::jsonb)",
    [account, id, input.label, inferProviderApi(input.baseURL, input.api), normalizeProviderBase(input.baseURL), encryptKey(deps.secretsKey, input.apiKey), hintOf(input.apiKey), JSON.stringify(input.models)],
  );
  return findProvider(client, account, deps, id);
}

export async function patchProvider(
  client: pg.PoolClient,
  account: string,
  deps: SettingsDeps,
  id: string,
  input: Partial<ProviderCreate> & { apiKey?: string },
): Promise<Provider> {
  const existing = (
    await client.query("select id from settings_provider where account_id=$1 and id=$2", [account, id])
  ).rows[0];
  // local.env 的供应商只读，但允许在页面上填价格：只存价格，不动 key/地址。
  if (!existing && deps.local?.id === id) {
    for (const entry of input.models ?? []) {
      if (entry.price)
        await client.query(
          `insert into settings_model_price(account_id,provider_id,model_id,price,updated_at) values($1,$2,$3,$4::jsonb,now())
           on conflict (account_id,provider_id,model_id) do update set price=excluded.price, updated_at=now()`,
          [account, id, entry.id, JSON.stringify(entry.price)],
        );
      else await client.query("delete from settings_model_price where account_id=$1 and provider_id=$2 and model_id=$3", [account, id, entry.id]);
    }
    return findProvider(client, account, deps, id);
  }
  if (!existing) throw new ApiFailure("PROVIDER_NOT_FOUND", 404, "没有这个供应商。");
  if (input.apiKey && !deps.secretsKey) throw new ApiFailure("SECRETS_KEY_MISSING", 503, "没有配置 REINLAB_SECRETS_KEY，暂时不能保存 key。");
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
  await client.query(`update settings_provider set ${sets.join(",")} where account_id=$1 and id=$2`, values);
  return findProvider(client, account, deps, id);
}

export async function deleteProvider(
  client: pg.PoolClient,
  account: string,
  deps: SettingsDeps,
  id: string,
): Promise<void> {
  const provider = (await client.query("select id from settings_provider where account_id=$1 and id=$2", [account, id])).rows[0];
  if (!provider) throw new ApiFailure("PROVIDER_NOT_FOUND", 404, "没有这个供应商。");
  const usedBy: string[] = [];
  const defaultRow = (await client.query<{ model: string }>("select model from settings_default_model where account_id=$1", [account])).rows[0];
  if (defaultRow?.model?.startsWith(`${id}/`)) usedBy.push("默认模型");
  const roleRows = (
    await client.query<{ bench: string; role: string }>(
      "select bench, role from settings_role_model where account_id=$1 and model like $2",
      [account, `${id}/%`],
    )
  ).rows;
  for (const row of roleRows) {
    const label = ROLES.find((role) => role.bench === row.bench && role.role === row.role)?.label ?? row.role;
    usedBy.push(label);
  }
  if (usedBy.length)
    throw new ApiFailure("PROVIDER_IN_USE", 409, `${usedBy.join("、")}正在用它，先把它们换成别的型号再删。`, { usedBy });
  await client.query("delete from settings_provider where account_id=$1 and id=$2", [account, id]);
  await client.query("delete from settings_model_price where account_id=$1 and provider_id=$2", [account, id]);
}

/** 一键获取供应商的可用型号（OpenAI /v1/models；Anthropic /v1/models）。 */
export async function fetchProviderModels(
  client: pg.PoolClient,
  account: string,
  deps: SettingsDeps,
  id: string,
): Promise<{ id: string; name: string }[]> {
  const provider = await findProvider(client, account, deps, id);
  let key: string | null = null;
  if (provider.source === "local_env") key = deps.local?.apiKey ?? null;
  else {
    if (!deps.secretsKey) throw new ApiFailure("SECRETS_KEY_MISSING", 503, "没有配置 REINLAB_SECRETS_KEY，解不开 key。");
    const row = (await client.query<{ api_key_enc: string | null }>(
      "select api_key_enc from settings_provider where account_id=$1 and id=$2",
      [account, id],
    )).rows[0];
    if (row?.api_key_enc) key = decryptKey(deps.secretsKey, row.api_key_enc);
  }
  if (!key) throw new ApiFailure("PROVIDER_KEY_MISSING", 400, "这个供应商没有 key。");
  const base = normalizeProviderBase(provider.baseURL);
  const target = base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
  const response = await fetch(target, {
    headers: {
      authorization: `Bearer ${key}`,
      ...(provider.api === "anthropic-messages" ? { "x-api-key": key, "anthropic-version": "2023-06-01" } : {}),
      ...(sameGatewaySession(provider.baseURL, deps) && deps.local?.session ? { "x-opencode-session": deps.local.session } : {}),
    },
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
      "select models from settings_provider where account_id=$1 and id=$2",
      [account, id],
    )
  ).rows[0];
  if (!row) throw new ApiFailure("PROVIDER_NOT_FOUND", 404, "local.env 的供应商只读，不能加型号。");
  const existing = new Set((row.models ?? []).map((entry) => entry.id));
  const added = models
    .filter((model) => model.id && !existing.has(model.id))
    .map((model) => ({
      id: model.id, name: model.name ?? model.id, contextWindow: null,
      vision: /vision|vl|4o|seed|pro/i.test(model.id), reasoning: /reason|think|r1/i.test(model.id), price: null,
    }));
  if (!added.length) return 0;
  await client.query("update settings_provider set models=$3::jsonb, updated_at=now() where account_id=$1 and id=$2", [
    account, id, JSON.stringify([...(row.models ?? []), ...added]),
  ]);
  return added.length;
}

export async function testProvider(
  client: pg.PoolClient,
  account: string,
  deps: SettingsDeps,
  id: string,
  modelId: string,
): Promise<ProviderTestResult> {
  const provider = await findProvider(client, account, deps, id);
  let key: string | null = null;
  if (provider.source === "local_env") key = deps.local?.apiKey ?? null;
  else {
    if (!deps.secretsKey) throw new ApiFailure("SECRETS_KEY_MISSING", 503, "没有配置 REINLAB_SECRETS_KEY，解不开 key。");
    const row = (await client.query<{ api_key_enc: string | null }>(
      "select api_key_enc from settings_provider where account_id=$1 and id=$2",
      [account, id],
    )).rows[0];
    if (row?.api_key_enc) key = decryptKey(deps.secretsKey, row.api_key_enc);
  }
  const started = Date.now();
  const model = provider.models.find((entry) => entry.id === modelId)?.id ?? modelId;
  try {
    if (!key) throw new Error("这个供应商没有 key。");
    const base = normalizeProviderBase(provider.baseURL);
    const isOpenAi = provider.api === "openai-responses" || provider.api === "openai-chat";
    const path = provider.api === "openai-responses" ? "/responses" : provider.api === "openai-chat" ? "/chat/completions" : "/messages";
    const target = base.endsWith("/v1") ? `${base}${path}` : `${base}/v1${path}`;
    const response = await fetch(target, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(isOpenAi ? { authorization: `Bearer ${key}` } : { "x-api-key": key, "anthropic-version": "2023-06-01" }),
        ...(sameGatewaySession(provider.baseURL, deps) && deps.local?.session ? { "x-opencode-session": deps.local.session } : {}),
      },
      body: JSON.stringify(
        provider.api === "openai-responses"
          ? { model, input: "ping", max_output_tokens: 16 }
          : provider.api === "openai-chat"
            ? { model, max_tokens: 16, messages: [{ role: "user", content: "ping" }] }
            : { model, max_tokens: 16, messages: [{ role: "user", content: "ping" }] },
      ),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await response.text();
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

/** 解析任意 `providerId/modelId` 到可执行通道（支持账号供应商、本机 local_env 与动态 Magpie 网关）。 */
export async function resolveModelRef(
  client: pg.PoolClient,
  account: string,
  deps: SettingsDeps,
  ref: string,
): Promise<ResolvedModel> {
  const localId = deps.local?.id ?? "deepseek-official";
  const parsed = parseRef(ref, localId);
  const provider = await findProvider(client, account, deps, parsed.providerId);
  let apiKey: string | null = null;
  if (provider.id === "magpie") apiKey = null;
  else if (provider.source === "local_env") apiKey = deps.local?.apiKey ?? null;
  else if (deps.secretsKey) {
    const row = (await client.query<{ api_key_enc: string | null }>(
      "select api_key_enc from settings_provider where account_id=$1 and id=$2",
      [account, provider.id],
    )).rows[0];
    if (row?.api_key_enc) apiKey = decryptKey(deps.secretsKey, row.api_key_enc);
  }
  const entry = provider.models.find((model) => model.id === parsed.modelId);
  return {
    ref: `${provider.id}/${parsed.modelId}`,
    providerId: provider.id,
    modelId: parsed.modelId,
    api: provider.api,
    baseURL: provider.baseURL,
    apiKey,
    price: entry?.price ? (await priceFor(client, account, provider.id, parsed.modelId)) ?? entry.price : await priceFor(client, account, provider.id, parsed.modelId),
    vision: Boolean(entry?.vision),
    session: sameGatewaySession(provider.baseURL, deps) ? (deps.local?.session ?? null) : null,
  };
}

/** 起 run 的型号：请求带的 > 助手选的 > 默认。 */
export async function resolveRunModel(
  client: pg.PoolClient,
  account: string,
  runId: string,
  deps: SettingsDeps,
): Promise<ResolvedModel | null> {
  const run = (
    await client.query<{ mode: string; input: Record<string, unknown> }>(
      "select mode, input from run where account_id=$1 and id=$2",
      [account, runId],
    )
  ).rows[0];
  if (!run) return null;
  const localId = deps.local?.id ?? "deepseek-official";
  let ref = typeof run.input.model === "string" ? run.input.model : "";
  if (!ref) {
    const bench = run.mode === "creative" ? "creative" : run.mode === "explore" ? "exploration" : "research";
    const role = run.mode === "creative" ? String(run.input.role ?? "advisor") : run.mode === "explore" ? "plan" : run.mode;
    const row = (
      await client.query<{ model: string | null }>(
        "select model from settings_role_model where account_id=$1 and bench=$2 and role=$3",
        [account, bench, role],
      )
    ).rows[0];
    ref = row?.model ?? "";
  }
  if (!ref) {
    const def = (await client.query<{ model: string }>("select model from settings_default_model where account_id=$1", [account])).rows[0];
    ref = def?.model ?? `${localId}/${deps.local?.models[0]?.id ?? "deepseek-v4.1-flash"}`;
  }
  const parsed = parseRef(ref, localId);
  let providerId = parsed.providerId;
  const modelId = parsed.modelId;
  let provider: Provider;
  try {
    provider = await findProvider(client, account, deps, providerId);
  } catch {
    provider = {
      id: localId, label: deps.local?.label ?? "local", api: deps.local?.api ?? "anthropic-messages",
      baseURL: deps.local?.baseURL ?? "", source: "local_env", keyState: "set", keyHint: null,
      models: deps.local?.models ?? [],
    };
    providerId = localId;
  }
  let apiKey: string | null = null;
  if (provider.id === "magpie") apiKey = null;
  else if (provider.source === "local_env") apiKey = deps.local?.apiKey ?? null;
  else if (deps.secretsKey) {
    const row = (await client.query<{ api_key_enc: string | null }>(
      "select api_key_enc from settings_provider where account_id=$1 and id=$2",
      [account, providerId],
    )).rows[0];
    if (row?.api_key_enc) apiKey = decryptKey(deps.secretsKey, row.api_key_enc);
  }
  const entry = provider.models.find((model) => model.id === modelId);
  return {
    ref: `${providerId}/${modelId}`,
    providerId,
    modelId,
    api: provider.api,
    baseURL: provider.baseURL,
    apiKey,
    price: entry?.price ? await priceFor(client, account, providerId, modelId) ?? entry.price : await priceFor(client, account, providerId, modelId),
    vision: Boolean(entry?.vision),
    session: sameGatewaySession(provider.baseURL, deps) ? (deps.local?.session ?? null) : null,
  };
}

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
