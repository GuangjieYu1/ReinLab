/**
 * 研究台统一本机 Magpie JSON 调用（55a §2 唯一模型出口）。
 *
 * 只允许 POST 本机 Magpie（固定 http://127.0.0.1:3425/v1/chat/completions，
 * 固定 deepseek-v4.1-flash）。忽略外部 base/model 覆写；绝不回落到
 * api.deepseek.com 或任何付费代理。失败由调用方按确定性模板兜底。
 */

export const MAGPIE_CHAT_COMPLETIONS_URL = "http://127.0.0.1:3425/v1/chat/completions";
export const MAGPIE_MODEL = "deepseek-v4.1-flash";
export const MAGPIE_DEFAULT_TIMEOUT_MS = 30_000;

export type MagpieChatJsonInput = {
  system?: string;
  user: string;
  history?: Array<{ role: "user" | "assistant"; content: string }>;
  signal?: AbortSignal;
  maxTokens?: number;
  timeoutMs?: number;
  /** 可选的温度；研究通道默认 0（固定可复现）。 */
  temperature?: number;
};

export type MagpieChatJsonResult = {
  json: unknown;
  finishReason?: string | null;
  usage?: { inputTokens: number; outputTokens: number };
  raw?: string;
};

export type MagpieChatContext = {
  account: string;
  dossier?: string | null;
  run?: string | null;
  bench?: string;
  role?: string | null;
  purpose?: import("../run/usage").UsagePurpose;
};

export type MagpieGatewayRunInput = {
  system?: string;
  user: string;
  history?: Array<{ role: "user" | "assistant"; content: string }>;
  maxTokens: number;
  temperature: number;
  responseFormat: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
};

export type MagpieGatewayRunResult = {
  text: string;
  finishReason?: string | null;
  usage?: { inputTokens: number; outputTokens: number } | null;
};

export type MagpieGatewayRun = (
  input: MagpieGatewayRunInput,
  context?: MagpieChatContext,
) => Promise<MagpieGatewayRunResult>;

export type MagpieChatJson = (
  input: MagpieChatJsonInput,
  context?: MagpieChatContext,
) => Promise<MagpieChatJsonResult>;

export class MagpieUnavailableError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "MagpieUnavailableError";
  }
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

function contentToText(content: unknown): string {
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
}

/**
 * 从模型文本中提取最外层 `{...}` 对象：跳过字符串里的括号与转义，遇到最外层的
 * 第一个 `{` 配平后尝试 JSON.parse；若失败再尝试后续 `{` 起点。
 */
export function extractOuterJsonObject(text: string): Record<string, unknown> | null {
  if (typeof text !== "string" || !text) return null;
  let searchFrom = 0;
  for (;;) {
    const start = text.indexOf("{", searchFrom);
    if (start < 0) return null;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const ch = text[index]!;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          const candidate = text.slice(start, index + 1);
          try {
            const parsed: unknown = JSON.parse(candidate);
            if (isPlainObject(parsed)) return parsed;
          } catch {
            // 这个起点不是合法对象，换下一个起点继续。
          }
          break;
        }
        if (depth < 0) break;
      }
    }
    searchFrom = start + 1;
  }
}

/** 解析 Magpie 返回的 message.content 为 JSON；容错代码块、前后说明文字。 */
export function parseMagpieJsonContent(content: unknown): unknown {
  const raw = contentToText(content).trim();
  if (!raw) return null;
  const fenced = /```(?:json|JSON)?\s*([\s\S]*?)```/.exec(raw);
  const candidates = [fenced?.[1]?.trim(), raw].filter(
    (entry): entry is string => typeof entry === "string" && entry.trim() !== "",
  );
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      // 继续尝试提取最外层对象。
    }
    const outer = extractOuterJsonObject(candidate);
    if (outer) return outer;
  }
  return null;
}

function combinedSignal(input: MagpieChatJsonInput): AbortSignal {
  const timeoutMs =
    typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
      ? input.timeoutMs
      : MAGPIE_DEFAULT_TIMEOUT_MS;
  const timeout = AbortSignal.timeout(timeoutMs);
  return input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
}

const isResponseFormatRejected = (error: unknown): boolean => {
  const status = (error as { status?: unknown })?.status;
  const message = error instanceof Error ? error.message : String(error);
  const mentions = /response_format|json_object/i.test(message);
  if (typeof status === "number") {
    if (status === 400) return mentions;
    if (status === 422 || status === 501) return true;
    return mentions && status >= 400;
  }
  return mentions;
};

/**
 * 把任意模型调用（内置网关 / 本机 Magpie）包装成研究台统一的 JSON 调用：
 * 保留 response_format 被拒时去格式重试、JSON 修复与 MagpieUnavailableError。
 */
export function createMagpieChatJson(run: MagpieGatewayRun): MagpieChatJson {
  return async (input, context) => {
    const maxTokens = input.maxTokens ?? 8192;
    const temperature = input.temperature ?? 0;
    const attempt = async (responseFormat: boolean): Promise<MagpieGatewayRunResult> => {
      try {
        return await run(
          {
            ...(input.system !== undefined ? { system: input.system } : {}),
            user: String(input.user ?? ""),
            ...(input.history?.length ? { history: input.history } : {}),
            maxTokens,
            temperature,
            responseFormat,
            ...(input.signal ? { signal: input.signal } : {}),
            ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          },
          context,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const status =
          typeof (error as { status?: unknown })?.status === "number"
            ? ((error as { status: number }).status)
            : undefined;
        throw new MagpieUnavailableError(message.slice(0, 300), status);
      }
    };
    let result: MagpieGatewayRunResult;
    try {
      result = await attempt(true);
    } catch (error) {
      if (!(error instanceof MagpieUnavailableError) || !isResponseFormatRejected(error)) throw error;
      try {
        result = await attempt(false);
      } catch (retryError) {
        throw retryError;
      }
    }
    const raw = contentToText(result.text ?? "");
    const json = parseMagpieJsonContent(raw);
    const usage =
      result.usage &&
      typeof result.usage.inputTokens === "number" &&
      typeof result.usage.outputTokens === "number"
        ? { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens }
        : undefined;
    return {
      json,
      finishReason: result.finishReason ?? null,
      ...(usage ? { usage } : {}),
      raw,
    };
  };
}

async function directMagpieRun(input: MagpieGatewayRunInput): Promise<MagpieGatewayRunResult> {
  if (process.env.REINLAB_DISABLE_MAGPIE === "1")
    throw new MagpieUnavailableError("本机 Magpie 已被禁用。");
  const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [];
  if (input.system !== undefined && input.system !== "") messages.push({ role: "system", content: input.system });
  for (const m of (input.history ?? []).slice(-12)) {
    if ((m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim().length > 0) {
      messages.push({ role: m.role, content: m.content.slice(0, 6000) });
    }
  }
  messages.push({ role: "user", content: String(input.user ?? "") });
  const signal = combinedSignal({
    user: input.user,
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
  });
  let response: Response;
  try {
    response = await fetch(MAGPIE_CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      redirect: "error",
      signal,
      body: JSON.stringify({
        model: MAGPIE_MODEL,
        max_tokens: input.maxTokens,
        temperature: input.temperature,
        thinking: { type: "disabled" },
        ...(input.responseFormat ? { response_format: { type: "json_object" } } : {}),
        messages,
      }),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new MagpieUnavailableError(`Magpie 不可用：${message.slice(0, 200)}`);
  }
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 200);
    throw new MagpieUnavailableError(
      `Magpie ${response.status}${detail ? ": " + detail : ""}`,
      response.status,
    );
  }
  let payload: {
    choices?: Array<{ message?: { content?: unknown }; finish_reason?: string | null }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      input_tokens?: number;
      output_tokens?: number;
    };
  };
  try {
    payload = (await response.json()) as typeof payload;
  } catch {
    throw new MagpieUnavailableError("Magpie 响应不是有效 JSON。");
  }
  const raw = contentToText(payload?.choices?.[0]?.message?.content ?? "");
  const inputTokens = payload?.usage?.prompt_tokens ?? payload?.usage?.input_tokens;
  const outputTokens = payload?.usage?.completion_tokens ?? payload?.usage?.output_tokens;
  const usage =
    typeof inputTokens === "number" && typeof outputTokens === "number"
      ? { inputTokens, outputTokens }
      : null;
  return {
    text: raw,
    finishReason: payload?.choices?.[0]?.finish_reason ?? null,
    usage,
  };
}

const defaultMagpieChatJson = createMagpieChatJson(directMagpieRun);

/**
 * 调一次研究 JSON 通道。默认只连本机 Magpie；生产装配经 createMagpieChatJson
 * 注入绑定账户的内置网关调用函数（无 Magpie 时自动路由到已启用供应商）。
 */
export const magpieChatJson: MagpieChatJson = (input, context) =>
  defaultMagpieChatJson(input, context);

/** 兼容别名：部分调用方按 `callMagpieJson` 引用。 */
export const callMagpieJson = magpieChatJson;
