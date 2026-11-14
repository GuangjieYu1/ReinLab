import { z } from "zod";
// 设置页 · 模型（design/prd/39-settings-models-brief.md）。
// key 只进不出：响应里只有 keyState / keyHint，永远不回传明文。

const text = z.string().trim().min(1);
const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
const modelId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/);

/** 供应商的接口协议：决定内核用哪种客户端去调。 */
export const ProviderApi = z.enum(["anthropic-messages", "openai-responses", "openai-chat"]);
export type ProviderApi = z.infer<typeof ProviderApi>;

export const ModelEntry = z
  .object({
    id: modelId,
    name: text.max(120),
    contextWindow: z.number().int().positive().nullable(),
    vision: z.boolean(),
    reasoning: z.boolean(),
    /** 每百万 token 的人民币价；null = 不知道，用量里花费显示「未知」。 */
    price: z
      .object({ input: z.number().nonnegative(), output: z.number().nonnegative(), cacheRead: z.number().nonnegative().nullable() })
      .strict()
      .nullable(),
  })
  .strict();
export type ModelEntry = z.infer<typeof ModelEntry>;

export const Provider = z
  .object({
    id: slug,
    label: text.max(80),
    api: ProviderApi,
    baseURL: z.string().url(),
    /** local_env：来自 ~/.config/reinlab/local.env，页面只读；account：页面里加的，可改可删。 */
    source: z.enum(["local_env", "account"]),
    keyState: z.enum(["set", "missing"]),
    /** 只露末四位，如「…a1b2」；没有 key 时为 null。 */
    keyHint: z.string().max(8).nullable(),
    models: z.array(ModelEntry),
  })
  .strict();
export type Provider = z.infer<typeof Provider>;

/** 模型引用：`供应商id/模型id`，前端当不透明字符串用。 */
export const ModelRef = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}\/[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/);
export type ModelRef = z.infer<typeof ModelRef>;

/** 一个可单独选型号的助手（由后端给清单，前端照着画）。 */
export const AssistantRole = z
  .object({
    bench: text.max(40),
    role: text.max(40),
    label: text.max(40),
    /** 这个助手要不要能看图：要的话，选了不能看图的型号时页面提示。 */
    needsVision: z.boolean(),
    /** null = 跟随默认模型。 */
    model: ModelRef.nullable(),
  })
  .strict();
export type AssistantRole = z.infer<typeof AssistantRole>;

export const ModelSettings = z
  .object({
    default: ModelRef,
    providers: z.array(Provider),
    roles: z.array(AssistantRole),
  })
  .strict();
export type ModelSettings = z.infer<typeof ModelSettings>;

export const ProviderCreate = z
  .object({
    label: text.max(80),
    api: ProviderApi,
    baseURL: z.string().url(),
    apiKey: z.string().min(8).max(400).regex(/^[^\s]+$/),
    models: z.array(ModelEntry).min(1).max(200),
  })
  .strict();
export type ProviderCreate = z.infer<typeof ProviderCreate>;

/** apiKey：给字符串 = 换 key；不给 = 不动。 */
export const ProviderPatch = ProviderCreate.partial().strict();
export type ProviderPatch = z.infer<typeof ProviderPatch>;

export const DefaultModelPut = z.object({ model: ModelRef }).strict();
export const RoleModelPut = z.object({ bench: text.max(40), role: text.max(40), model: ModelRef.nullable() }).strict();

export const ProviderTestResult = z
  .object({ ok: z.boolean(), ms: z.number().int().nonnegative(), model: modelId, error: z.string().max(400).optional() })
  .strict();
export type ProviderTestResult = z.infer<typeof ProviderTestResult>;
