import { z } from "zod";
// 设置页 · 模型与内置轻量网关（design/prd/56a-settings-infra-gateway-arch.md §3）。
const text = z.string().trim().min(1);
const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
const modelId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/);
export const ProviderApi = z.enum(["anthropic-messages", "openai-responses", "openai-chat"]);
export const ModelEntry = z
  .object({
    id: modelId,
    name: text.max(120),
    contextWindow: z.number().int().positive().nullable(),
    vision: z.boolean(),
    reasoning: z.boolean(),
    price: z
      .object({ input: z.number().nonnegative(), output: z.number().nonnegative(), cacheRead: z.number().nonnegative().nullable() })
      .strict()
      .nullable(),
  })
  .strict();
const count = z.number().int().nonnegative();
const amount = z.number().finite().nonnegative();
const time = z.string().datetime();
export const QuotaConfig = z.object({
  probeKind:z.enum(["none","deepseek","openrouter","moonshot","siliconflow","openai_usage","external_magpie"]),
  monthlyBudgetCny:amount.nullable().optional(), dailyTokenLimit:count.nullable().optional(),
  rolling5hTokenLimit:count.nullable().optional()
}).strict();
const policy = { enabled:z.boolean(), priority:count.max(9999), fallbackProviderId:slug.nullable(), quotaConfig:QuotaConfig };
export const Provider = z
  .object({
    id: slug,
    label: text.max(80),
    api: ProviderApi,
    baseURL: z.string().url(),
    ...policy, source: z.enum(["local_env", "account","external_magpie"]),
    keyState: z.enum(["set", "missing"]),
    keyHint: z.string().max(8).nullable(),
    models: z.array(ModelEntry),
  })
  .strict();
export const ModelRef = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}\/[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/);
export const AssistantRole = z
  .object({
    bench: text.max(40),
    role: text.max(40),
    label: text.max(40),
    needsVision: z.boolean(),
    model: ModelRef.nullable(),
  })
  .strict();
export const ModelSettings = z
  .object({
    default: ModelRef,
    providers: z.array(Provider),
    roles: z.array(AssistantRole),
  })
  .strict();
const baseCreate = z
  .object({
    label: text.max(80),
    api: ProviderApi,
    baseURL: z.string().url(),
    apiKey: z.string().min(8).max(400).regex(/^[^\s]+$/),
    models: z.array(ModelEntry).min(1).max(200),
  })
  .strict();
export const ProviderCreate = baseCreate.merge(z.object(policy).partial()).strict();
export const ProviderPatch = ProviderCreate.partial().strict();
export const DefaultModelPut = z.object({ model: ModelRef }).strict();
export const RoleModelPut = z.object({ bench: text.max(40), role: text.max(40), model: ModelRef.nullable() }).strict();
export const ProviderTestResult = z
  .object({ ok: z.boolean(), ms: z.number().int().nonnegative(), model: modelId, error: z.string().max(400).optional() })
  .strict();
export const UsageTotals = z.object({
 totalCalls:count, unknownCalls:count, totalInputTokens:count.nullable(),
 totalOutputTokens:count.nullable(), totalCacheReadTokens:count.nullable(), totalCostCny:amount.nullable()
}).strict();
export const UsageQuery = z.object({range:z.enum(["24h","7d","30d","all"]).default("7d"),
 groupBy:z.enum(["provider","model","bench","purpose","dossier"]).default("provider")}).strict();
export const UsageSummary = UsageTotals.extend({asOf:time, rows:z.array(UsageTotals.extend({key:z.string().nullable(), label:z.string().nullable().optional()}))});
export const QuotaGroupWindow = z.object({
  label: text.max(40),
  remainingPct: z.number().finite().min(0).max(100).nullable(),
  remainingAmount: z.number().finite().nullable().optional(),
  limitAmount: z.number().finite().nullable().optional(),
  unit: text.max(40).nullable().optional(),
  resetAt: time.nullable(),
}).strict();
export const QuotaGroup = z.object({
  id: text.max(80),
  provider: text.max(40),
  name: text.max(80),
  plan: text.max(40).nullable().optional(),
  windows: z.array(QuotaGroupWindow),
}).strict();
export const QuotaResult = z.object({status:z.enum(["ok","unknown","unsupported","failed"]),
 checkedAt:time, balances:z.array(z.object({unit:text,remaining:z.number().finite(),resetAt:time.nullable()}).strict()),
 groups:z.array(QuotaGroup).optional()}).strict();
export const ProviderRuntime = z.object({id:slug,enabled:z.boolean(),quota:QuotaResult.nullable(),
 headersAt:time.nullable(),remainingRequests:count.nullable(),remainingTokens:count.nullable(),
 resetRequestsAt:time.nullable(),resetTokensAt:time.nullable(),cooldownUntil:time.nullable(),
 lastError:text.nullable(),errorAt:time.nullable(),
 windows:z.object({rolling5h:UsageTotals,day:UsageTotals,month:UsageTotals}).strict()}).strict();
export const GatewayStatus = z.object({asOf:time,providers:z.array(ProviderRuntime)}).strict();
export type ProviderApi = z.infer<typeof ProviderApi>;
export type ModelEntry = z.infer<typeof ModelEntry>;
export type QuotaConfig = z.infer<typeof QuotaConfig>;
export type Provider = z.infer<typeof Provider>;
export type ModelRef = z.infer<typeof ModelRef>;
export type AssistantRole = z.infer<typeof AssistantRole>;
export type ModelSettings = z.infer<typeof ModelSettings>;
export type ProviderCreate = z.infer<typeof ProviderCreate>;
export type ProviderPatch = z.infer<typeof ProviderPatch>;
export type DefaultModelPut = z.infer<typeof DefaultModelPut>;
export type RoleModelPut = z.infer<typeof RoleModelPut>;
export type ProviderTestResult = z.infer<typeof ProviderTestResult>;
export type UsageTotals = z.infer<typeof UsageTotals>;
export type UsageQuery = z.infer<typeof UsageQuery>;
export type UsageSummary = z.infer<typeof UsageSummary>;
export type QuotaGroupWindow = z.infer<typeof QuotaGroupWindow>;
export type QuotaGroup = z.infer<typeof QuotaGroup>;
export type QuotaResult = z.infer<typeof QuotaResult>;
export type ProviderRuntime = z.infer<typeof ProviderRuntime>;
export type GatewayStatus = z.infer<typeof GatewayStatus>;
