import { randomUUID } from "node:crypto";
import type { Hono } from "hono";
import type { KernelAuth } from "../kernel/auth";
import type { Database } from "../db/database";
import { normalizeProviderBase } from "../settings/service";
import { recordRateLimitHeaders } from "../settings/gateway";
import type { UsagePurpose } from "../run/usage";

/** Normalized per-request provider usage; `null` means the provider omitted it. */
export type NormalizedUsage = {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
};

/** 最后一条消息里有没有图片块（这一轮是不是刚把图送进去）。 */
function lastMessageHasImage(body: unknown): boolean {
  const messages = (body as { messages?: unknown })?.messages;
  if (!Array.isArray(messages) || !messages.length) return false;
  const last = messages[messages.length - 1] as { content?: unknown };
  const content = last?.content;
  if (!Array.isArray(content)) return false;
  return content.some((block) => (block as { type?: unknown })?.type === "image");
}

export type RecordedUsage = {
  account: string;
  dossier: string;
  run: string;
  /** 这一请求的用途：带图就是读图，否则按计划编排。 */
  purpose?: UsagePurpose | null;
  provider: string;
  model: string;
  known: boolean;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  costCny: string | null;
};

export type ModelSpendGuard = {
  reserve: (input: {
    account: string;
    dossier: string;
    run: string;
    requestKey: string;
    /** 已知峰值费率算出的预留；未知价格时为 null/省略，由 spendGuard 决定是否兜底或拒绝。 */
    reservedCny?: number | null;
    inputTokensUpper: number;
    outputTokensUpper: number;
  }) => Promise<unknown>;
  settle: (input: {
    account: string;
    dossier: string;
    run: string;
    requestKey: string;
    known: boolean;
    actualCny: number | null;
    usage?: NormalizedUsage;
    reservation?: unknown;
  }) => Promise<unknown>;
  release: (input: {
    account: string;
    dossier: string;
    run: string;
    requestKey: string;
    reservation?: unknown;
  }) => Promise<unknown>;
};

const MAX_OUTPUT_TOKENS_FALLBACK = 4096;
/** 单次预留输出上限：按单轮真实上限 4096 预留，避免 6 路并发按 32768 叠加虚高预留而在实际只花 40% 时提前触发 402；结算仍严格按真实 usage 计费。 */
const MAX_OUTPUT_TOKENS_RESERVE_CAP = 4096;

/** 转发前保守估上界：输入按字符数折算 + 固定余量，输出按本次请求声明与预留上限取较小值。 */
function estimateModelReservation(
  price: { input: number; output: number; cacheRead: number | null } | null,
  body: string,
  maxOutputTokens: number,
): { reservedCny: number | null; inputTokensUpper: number; outputTokensUpper: number } {
  const inputTokensUpper = Math.ceil(body.length / 3) + 1500;
  const outputTokensUpper =
    Number.isSafeInteger(maxOutputTokens) && maxOutputTokens > 0
      ? Math.min(maxOutputTokens, MAX_OUTPUT_TOKENS_RESERVE_CAP)
      : MAX_OUTPUT_TOKENS_FALLBACK;
  if (!price || !Number.isFinite(price.input) || !Number.isFinite(price.output))
    return { reservedCny: null, inputTokensUpper, outputTokensUpper };
  const reservedCny =
    (inputTokensUpper * price.input + outputTokensUpper * price.output) / 1_000_000;
  if (!Number.isFinite(reservedCny) || reservedCny < 0)
    return { reservedCny: null, inputTokensUpper, outputTokensUpper };
  return { reservedCny: Number(reservedCny.toFixed(6)), inputTokensUpper, outputTokensUpper };
}

export type MessagesProxyDependencies = {
  auth: KernelAuth;
  /** Host-only transport: injects the real provider credential and streams back. */
  forward: (request: Request) => Promise<Response>;
  /** The single authoritative usage write. */
  record: (usage: RecordedUsage) => Promise<void>;
  now: () => number;
  providerBaseUrl: string;
  providerKey: string;
  /** 设置页的供应商解析：按 run 的型号选供应商、解密 key、带价格。 */
  resolve?: (input: { account: string; run: string; model: string }) => Promise<{
    api: string; baseURL: string; apiKey: string | null; modelId: string; providerId?: string; price: { input: number; output: number; cacheRead: number | null } | null; session?: string | null;
  } | null>;
  provider?: string;
  /** 有的网关（opencodego）要求带会话 id 才路由。 */
  providerSession?: string;
  /** 费用预留/结算钩子：不传时完全保持旧行为。 */
  spendGuard?: ModelSpendGuard;
  /** 运行时状态快照写入（收到上游响应立即记录限流/冷却）。 */
  gateway?: { db: Database; now?: () => Date | number };
};

export const tokenOf = (request: Request) => {
  const key = request.headers.get("x-api-key");
  if (key) return key.trim();
  const bearer = request.headers.get("authorization")?.match(/^Bearer (\S+)$/)?.[1];
  return bearer;
};

const costFrom = (
  price: { input: number; output: number; cacheRead: number | null } | null,
  usage: NormalizedUsage | undefined,
): string | null => {
  if (!price || !usage) return null;
  const cost =
    ((usage.inputTokens ?? 0) * price.input +
      (usage.outputTokens ?? 0) * price.output +
      (usage.cacheReadTokens ?? 0) * (price.cacheRead ?? 0)) /
    1_000_000;
  return cost.toFixed(6);
};

type RawUsage = {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
};

const count = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/**
 * Read provider usage from either a Messages SSE stream or its JSON body.
 * Returns undefined when the provider reported nothing usable: the caller must
 * record "unknown" instead of writing zero.
 */
export function extractUsage(text: string): NormalizedUsage | undefined {
  const usage: NormalizedUsage = {};
  let seen = false;
  const absorb = (raw: unknown) => {
    if (!raw || typeof raw !== "object") return;
    const value = raw as RawUsage;
    const input = count(value.input_tokens),
      output = count(value.output_tokens),
      cacheRead = count(value.cache_read_input_tokens),
      cacheWrite = count(value.cache_creation_input_tokens);
    if (input !== undefined) (usage.inputTokens = input), (seen = true);
    if (output !== undefined) (usage.outputTokens = output), (seen = true);
    if (cacheRead !== undefined) (usage.cacheReadTokens = cacheRead), (seen = true);
    if (cacheWrite !== undefined) (usage.cacheWriteTokens = cacheWrite), (seen = true);
  };
  for (const line of text.split(/\r?\n/)) {
    const data = line.startsWith("data:") ? line.slice(5).trim() : line.trim();
    if (!data || data === "[DONE]" || !data.startsWith("{")) continue;
    let event: Record<string, any>;
    try {
      event = JSON.parse(data);
    } catch {
      continue;
    }
    if (event.usage) absorb(event.usage);
    if (event.type === "message_start") absorb(event.message?.usage);
    if (event.type === "message_delta") absorb(event.usage);
  }
  return seen ? usage : undefined;
}

/**
 * Thin Messages API passthrough at `/llm/anthropic/v1/messages`.
 *
 * Authenticates a run token, forwards the request body unchanged to the
 * provider conversation endpoint with the host-held credential, relays the
 * response, and records provider usage exactly once. It adds no protocol
 * translation and no budget gate.
 */
export function registerMessagesProxy(
  app: Hono<any>,
  dependencies: MessagesProxyDependencies,
) {
  app.post("/llm/anthropic/v1/messages", async (c) => {
    const raw = tokenOf(c.req.raw);
    let claims: { account: string; dossier: string; run: string };
    try {
      claims = dependencies.auth.verify(raw, dependencies.now());
    } catch {
      return c.json({ error: "KERNEL_TOKEN_INVALID" }, 401);
    }
    if (process.env.REINLAB_DEBUG_MODEL_HEADERS === "1")
      console.error(
        JSON.stringify({
          code: "MODEL_HEADERS",
          headers: Object.fromEntries(
            [...c.req.raw.headers.entries()]
              .filter(([name]) => !["cookie", "authorization", "x-api-key"].includes(name))
              .map(([name, value]) => [name, value.slice(0, 80)]),
          ),
        }),
      );
    const rawBody = await c.req.text();
    let parsed: { model?: unknown; stream?: unknown; max_tokens?: unknown };
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return c.json({ error: "MESSAGES_BODY_INVALID" }, 400);
    }
    // 只转发 Anthropic Messages 认的字段：DSH 会带自己的私有字段（比如 dsh_plugin_packages），
    // 官方网关可能无视，但 opencodego 会直接 400（requires a native Anthropic Messages target）。
    const ALLOWED_FIELDS = new Set([
      "model",
      "messages",
      "system",
      "tools",
      "tool_choice",
      "max_tokens",
      "temperature",
      "top_p",
      "top_k",
      "stop_sequences",
      "stream",
      "metadata",
      "thinking",
      "betas",
      "service_tier",
    ]);
    const dropped = Object.keys(parsed as Record<string, unknown>).filter(
      (key) => !ALLOWED_FIELDS.has(key),
    );
    let body = dropped.length
      ? JSON.stringify(
          Object.fromEntries(
            Object.entries(parsed as Record<string, unknown>).filter(([key]) =>
              ALLOWED_FIELDS.has(key),
            ),
          ),
        )
      : rawBody;
    if (dropped.length)
      console.error(
        JSON.stringify({ code: "MODEL_BODY_FIELDS_DROPPED", fields: dropped.slice(0, 8) }),
      );
    let model = typeof parsed.model === "string" ? parsed.model : "";
    let resolved: { api: string; baseURL: string; apiKey: string | null; modelId: string; providerId?: string; price: { input: number; output: number; cacheRead: number | null } | null; session?: string | null } | null = null;
    if (dependencies.resolve) {
      try {
        resolved = await dependencies.resolve({ account: claims.account, run: claims.run, model });
      } catch {
        resolved = null;
      }
    }
    if (resolved && resolved.api !== "anthropic-messages")
      return c.json(
        { error: "MODEL_PROTOCOL_UNSUPPORTED", message: "这个供应商的协议内核还接不了（目前只支持 anthropic-messages）。" },
        400,
      );
    const effectiveProvider = resolved?.providerId ?? dependencies.provider ?? "deepseek-official";
    const recordUpstreamHeaders = async (account: string, response: Response) => {
      if (!dependencies.gateway) return;
      await recordRateLimitHeaders(
        {
          db: dependencies.gateway.db,
          account,
          ...(dependencies.gateway.now ? { now: dependencies.gateway.now } : {}),
        },
        effectiveProvider,
        response.status,
        response.headers,
      ).catch(() => undefined);
    };
    if (resolved) {
      model = resolved.modelId;
      parsed.model = resolved.modelId;
      if (typeof parsed.model === "string") body = JSON.stringify({ ...(JSON.parse(body) as Record<string, unknown>), model: resolved.modelId });
    }
    // 只把「真正在首次读这几张图」的那一笔算读图：请求里**最后一条消息**带图片内容块才算。
    // 后续步骤会把历史里的图一起回传，那些只是在延续思考，按编排记。
    const purpose = lastMessageHasImage(parsed) ? ("vision" as const) : ("planning" as const);

    const guard = dependencies.spendGuard;
    const requestKey = guard ? `model:${randomUUID()}` : "";
    let reservation: unknown;
    let guardSettled = false;
    const guardBase = () => ({
      account: claims.account,
      dossier: claims.dossier,
      run: claims.run,
      requestKey,
      ...(reservation !== undefined ? { reservation } : {}),
    });
    const settleGuard = async (usage: NormalizedUsage | undefined, costHint: string | null) => {
      if (!guard || guardSettled) return;
      guardSettled = true;
      const known = usage !== undefined && costHint !== null;
      try {
        await guard.settle({
          ...guardBase(),
          known,
          actualCny: known ? Number(costHint) : null,
          ...(usage !== undefined ? { usage } : {}),
        });
      } catch {
        // 结算失败不把已经返回给内核的模型响应变成失败；留待对账。
      }
    };
    const releaseGuard = async () => {
      if (!guard || guardSettled) return;
      guardSettled = true;
      try {
        await guard.release(guardBase());
      } catch {
        // 释放失败同样不影响响应。
      }
    };
    if (guard) {
      const declaredMax =
        typeof parsed.max_tokens === "number" &&
        Number.isSafeInteger(parsed.max_tokens) &&
        parsed.max_tokens > 0
          ? parsed.max_tokens
          : MAX_OUTPUT_TOKENS_FALLBACK;
      const estimate = estimateModelReservation(resolved?.price ?? null, body, declaredMax);
      try {
        const result = await guard.reserve({
          account: claims.account,
          dossier: claims.dossier,
          run: claims.run,
          requestKey,
          reservedCny: estimate.reservedCny,
          inputTokensUpper: estimate.inputTokensUpper,
          outputTokensUpper: estimate.outputTokensUpper,
        });
        const denied =
          result === false ||
          (result !== null &&
            typeof result === "object" &&
            ((result as { allowed?: unknown }).allowed === false ||
              (result as { code?: unknown }).code === "BUDGET_EXCEEDED"));
        if (denied)
          throw Object.assign(new Error("本次群研预算不足，无法预留这次模型调用的费用。"), {
            code: "BUDGET_EXCEEDED",
          });
        reservation = result;
      } catch (error) {
        const message =
          String((error as Error)?.message ?? error).trim() ||
          "本次群研预算不足，无法预留这次模型调用的费用。";
        return c.json({ error: "BUDGET_EXCEEDED", code: "BUDGET_EXCEEDED", message }, 402);
      }
    }

    // 网关的 base 有两种写法：官方 DeepSeek 是 .../anthropic（要补 /v1/messages），
    // opencodego 是 .../v1（只要补 /messages）。按结尾判断，别拼出 /v1/v1。
    const providerBase = resolved?.baseURL ?? dependencies.providerBaseUrl;
    const providerKey = resolved?.apiKey ?? dependencies.providerKey;
    const base = normalizeProviderBase(providerBase);
    const target = new URL(base.endsWith("/v1") ? base + "/messages" : base + "/v1/messages");
    const upstream = new Request(target, {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        "accept": c.req.header("accept") ?? "text/event-stream",
        "anthropic-version": c.req.header("anthropic-version") ?? "2023-06-01",
        ...(providerKey ? { "x-api-key": providerKey } : {}),
        ...(resolved?.session ?? dependencies.providerSession
          ? { "x-opencode-session": resolved?.session ?? dependencies.providerSession ?? "" }
          : {}),
      },
      signal: c.req.raw.signal,
    });
    // 网络抖动先重试：转发层偶发 fetch failed / 上游 5xx 时，这一次请求还没拿到
    // 任何内容（也没记用量），重发同一条请求是安全的；三次都失败才把失败交上去。
    // E3：网关（opencodego）在 6 人并发时会限流。退避重试从 3 次加到 5 次、
    // 间隔 0.5s → 1s → 2s → 4s 并带抖动，避免整队同时重试把限流打得更狠。
    const forwardWithRetry = async (): Promise<Response> => {
      let lastError: unknown;
      const delays = [500, 1000, 2200, 4000];
      for (let attempt = 0; attempt <= delays.length; attempt += 1) {
        try {
          const response = await dependencies.forward(upstream.clone());
          await recordUpstreamHeaders(claims.account, response);
          if (response.status < 500 && response.status !== 429) return response;
          if (response.status === 429) {
            const retryAfter = Number(response.headers.get("retry-after") ?? "");
            lastError = new Error("MODEL_UPSTREAM_429");
            await response.body?.cancel().catch(() => undefined);
            if (attempt < delays.length) {
              const wait = Number.isFinite(retryAfter) && retryAfter > 0
                ? Math.min(retryAfter * 1000, 8000)
                : delays[attempt] + Math.floor(Math.random() * 300);
              await new Promise((resolve) => setTimeout(resolve, wait));
              continue;
            }
            throw lastError;
          }
          lastError = new Error(`MODEL_UPSTREAM_${response.status}`);
          await response.body?.cancel().catch(() => undefined);
        } catch (error) {
          lastError = error;
        }
        if (attempt < delays.length)
          await new Promise((resolve) =>
            setTimeout(resolve, delays[attempt] + Math.floor(Math.random() * 300)),
          );
      }
      throw lastError;
    };
    let response: Response;
    try {
      response = await forwardWithRetry();
    } catch (error) {
      await releaseGuard();
      // 重试也失败：给 DSH 一个明确的、可重试的上游不可用，而不是 500 内部错误。
      console.error(
        JSON.stringify({
          code: "MODEL_UPSTREAM_UNAVAILABLE",
          message: String((error as Error)?.message ?? error).slice(0, 200),
        }),
      );
      return c.json(
        {
          error: "MODEL_UPSTREAM_UNAVAILABLE",
          message: "模型服务暂时连不上（网络或上游 5xx），这次请求没有拿到任何内容。",
        },
        503,
      );
    }
    if (!response.ok) await releaseGuard();
    const streamed = typeof parsed.stream === "boolean" ? parsed.stream : false;
    const headers = new Headers();
    headers.set("content-type", response.headers.get("content-type") ?? (streamed ? "text/event-stream" : "application/json"));
    headers.set("cache-control", "no-store");
    if (!response.body) {
      if (response.ok) await settleGuard(undefined, null);
      else await releaseGuard();
      return new Response(null, { status: response.status, headers });
    }
    if (!streamed) {
      const text = await response.text();
      const usage = extractUsage(text);
      const cost = costFrom(resolved?.price ?? null, usage);
      await recordUsage(dependencies, claims, effectiveProvider, model, usage, purpose, cost);
      if (response.ok) await settleGuard(usage, cost);
      else await releaseGuard();
      return new Response(text, { status: response.status, headers });
    }
    // Relays frames as they arrive and captures usage from the same bytes.
    //
    // 上游中途断开（用户网络或 DeepSeek 侧 ECONNRESET / ETIMEDOUT）时，别让这条
    // 响应「硬断」：DSH 运行时的 undici 会抛 TypeError: terminated，整个运行时以
    // 255 退出（现场见过三次）。这里改成发一个 SSE error 事件再正常收尾，
    // 运行时按「模型这次失败」处理（它的重试策略会接手），进程不会崩。
    const decoder = new TextDecoder();
    let captured = "";
    const encoder = new TextEncoder();
    const settleFromCaptured = async () => {
      const snapshot = captured;
      const usage = extractUsage(snapshot);
      if (usage) {
        const cost = costFrom(resolved?.price ?? null, usage);
        if (response.ok) await settleGuard(usage, cost);
        else await releaseGuard();
        return;
      }
      if (bytesForwarded > 0) await settleGuard(undefined, null);
      else await releaseGuard();
    };
    const transform = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        captured += decoder.decode(chunk, { stream: true });
        controller.enqueue(chunk);
      },
      async flush() {
        captured += decoder.decode();
        const usage = extractUsage(captured);
        const cost = costFrom(resolved?.price ?? null, usage);
        // 先结算预留再落 usage_record，避免对端在收到 message_stop 后立刻 cancel() 抢跑把真实调用记成 unknown。
        if (response.ok) await settleGuard(usage, cost);
        else await releaseGuard();
        await recordUsage(dependencies, claims, effectiveProvider, model, usage, purpose, cost);
      },
    });
    const relayed = response.body.pipeThrough(transform).pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          controller.enqueue(chunk);
        },
        flush(controller) {
          // 上游正常结束：什么也不补。
          void controller;
        },
      }),
    );
    // 上游中途断开时给运行时一个「干净的结束」（SSE error 帧 + close），
    // 而不是把连接硬断。控制器可能已经被对端关掉，所以每一步都要容错。
    let bytesForwarded = 0;
    const guarded = new ReadableStream<Uint8Array>({
      async start(controller) {
        const reader = relayed.getReader();
        let open = true;
        const finish = () => {
          if (!open) return;
          open = false;
          try {
            controller.close();
          } catch {
            /* 已经关了 */
          }
        };
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!open) break;
            if (value) bytesForwarded += value.byteLength;
            try {
              controller.enqueue(value);
            } catch {
              open = false;
              await reader.cancel().catch(() => undefined);
              await settleFromCaptured();
              return;
            }
          }
          finish();
        } catch (error) {
          console.error(
            JSON.stringify({
              code: "MODEL_UPSTREAM_STREAM_BROKEN",
              message: String((error as Error)?.message ?? error).slice(0, 200),
            }),
          );
          // 流中途断开：若已捕获用量则按真实用量结算，否则保守按 unknown 占用（不记 0）。
          await settleFromCaptured();
          if (open) {
            try {
              controller.enqueue(
                encoder.encode(
                  `\n\nevent: error\ndata: ${JSON.stringify({
                    type: "error",
                    error: { type: "upstream_unavailable", message: "模型服务中途断开" },
                  })}\n\n`,
                ),
              );
            } catch {
              /* 对端已经关了：只收尾 */
            }
          }
          finish();
        }
      },
      cancel() {
        // 对端主动断开时先从已捕获的 SSE 流提取真实用量结算，避免把正常收尾的流记成 unknown 虚增预算。
        void settleFromCaptured();
      },
    });
    return new Response(guarded, {
      status: response.status,
      headers,
    });
  });
}

async function recordUsage(
  dependencies: MessagesProxyDependencies,
  claims: { account: string; dossier: string; run: string },
  provider: string,
  model: string,
  usage: NormalizedUsage | undefined,
  purpose: "planning" | "vision" | null = null,
  costHint: string | null = null,
) {
  await dependencies.record({
    account: claims.account,
    dossier: claims.dossier,
    run: claims.run,
    purpose,
    provider,
    model,
    known: usage !== undefined,
    inputTokens: usage?.inputTokens ?? null,
    outputTokens: usage?.outputTokens ?? null,
    cacheReadTokens: usage?.cacheReadTokens ?? null,
    cacheWriteTokens: usage?.cacheWriteTokens ?? null,
    costCny: costHint,
  });
}
