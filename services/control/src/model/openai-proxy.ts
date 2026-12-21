/**
 * OpenAI 协议代理：DSH 的内核按 OpenAI Responses / Chat Completions 直接连这里，
 * 由控制面按 run 解析供应商、解密 key、转发并记用量。
 * key 不出宿主；路由只接受 run token。
 */
import { randomUUID } from "node:crypto";
import type { Hono } from "hono";
import type { KernelAuth } from "../kernel/auth";
import type { Database } from "../db/database";
import { normalizeProviderBase } from "../settings/service";
import { recordRateLimitHeaders } from "../settings/gateway";

export type OpenAiSpendGuard = {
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
    usage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number };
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

function estimateOpenAiReservation(
  price: { input: number; output: number; cacheRead: number | null } | null,
  body: string,
  outputTokensUpper: number,
): { reservedCny: number | null; inputTokensUpper: number; outputTokensUpper: number } {
  const inputTokensUpper = Math.ceil(body.length / 3) + 1500;
  const outputTokens =
    Number.isSafeInteger(outputTokensUpper) && outputTokensUpper > 0
      ? Math.min(outputTokensUpper, MAX_OUTPUT_TOKENS_FALLBACK)
      : MAX_OUTPUT_TOKENS_FALLBACK;
  if (!price || !Number.isFinite(price.input) || !Number.isFinite(price.output))
    return { reservedCny: null, inputTokensUpper, outputTokensUpper: outputTokens };
  const reservedCny = (inputTokensUpper * price.input + outputTokens * price.output) / 1_000_000;
  if (!Number.isFinite(reservedCny) || reservedCny < 0)
    return { reservedCny: null, inputTokensUpper, outputTokensUpper: outputTokens };
  return { reservedCny: Number(reservedCny.toFixed(6)), inputTokensUpper, outputTokensUpper: outputTokens };
}

export type OpenAiProxyDeps = {
  auth: KernelAuth;
  now: () => number;
  resolve: (input: { account: string; run: string; model: string; protocol?: "openai-responses" | "openai-chat" }) => Promise<{
    api: string;
    baseURL: string;
    apiKey: string | null;
    modelId: string;
    providerId?: string;
    price: { input: number; output: number; cacheRead: number | null } | null;
    session?: string | null;
  } | null>;
  record: (input: {
    account: string; dossier: string; run: string; provider: string; model: string;
    known: boolean; inputTokens: number | null; outputTokens: number | null;
    cacheReadTokens: number | null; cacheWriteTokens: number | null; costCny: string | null;
    purpose: "planning" | "vision" | null;
  }) => Promise<void>;
  /** 费用预留/结算钩子：不传时完全保持旧行为。 */
  spendGuard?: OpenAiSpendGuard;
  /** 运行时状态快照写入（收到上游响应立即记录限流/冷却）。 */
  gateway?: { db: Database; now?: () => Date | number };
};

const tokenOf = (request: Request) => {
  const key = request.headers.get("x-api-key");
  if (key) return key.trim();
  return request.headers.get("authorization")?.match(/^Bearer (\S+)$/)?.[1];
};

const costOf = (price: { input: number; output: number; cacheRead: number | null } | null, usage: Record<string, number | undefined>) => {
  if (!price) return null;
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  const cache = usage.cacheReadTokens ?? 0;
  return (((input * price.input) + (output * price.output) + (cache * (price.cacheRead ?? 0))) / 1_000_000).toFixed(6);
};

/** OpenAI Responses / Chat Completions 的 usage 字段。 */
export function extractOpenAiUsage(text: string): { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number } | undefined {
  let seen = false;
  const usage: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number } = {};
  const absorb = (raw: { input_tokens?: number; output_tokens?: number; prompt_tokens?: number; completion_tokens?: number; input_tokens_details?: { cached_tokens?: number }; prompt_tokens_details?: { cached_tokens?: number } } | undefined) => {
    if (!raw) return;
    const input = raw.input_tokens ?? raw.prompt_tokens;
    const output = raw.output_tokens ?? raw.completion_tokens;
    const cached = raw.input_tokens_details?.cached_tokens ?? raw.prompt_tokens_details?.cached_tokens;
    // OpenAI 协议的 prompt_tokens / input_tokens 已包含 cached_tokens：必须扣掉已缓存部分，
    // 否则缓存命中的 token 会被叠加按 110% 重复计费（93% 缓存命中时虚增 6 倍预算）。
    if (typeof input === "number") {
      usage.inputTokens =
        typeof cached === "number" && cached > 0 ? Math.max(0, input - cached) : input;
      seen = true;
    }
    if (typeof output === "number") (usage.outputTokens = output), (seen = true);
    if (typeof cached === "number") (usage.cacheReadTokens = cached), (seen = true);
  };
  for (const line of text.split(/\r?\n/)) {
    const data = line.startsWith("data:") ? line.slice(5).trim() : line.trim();
    if (!data || data === "[DONE]" || !data.startsWith("{")) continue;
    try {
      const event = JSON.parse(data) as Record<string, any>;
      if (event.usage) absorb(event.usage);
      if (event.response?.usage) absorb(event.response.usage);
    } catch {
      continue;
    }
  }
  return seen ? usage : undefined;
}

export function registerOpenAiProxy(app: Hono<any>, deps: OpenAiProxyDeps) {
  const handler = async (c: any, kind: "responses" | "chat") => {
    const token = tokenOf(c.req.raw);
    let claims: { account: string; dossier: string; run: string };
    try {
      claims = deps.auth.verify(token ?? "", deps.now());
    } catch {
      return c.json({ error: { code: "KERNEL_TOKEN_INVALID", message: "run token 无效。" } }, 401);
    }
    const raw = await c.req.text();
    let parsed: Record<string, any>;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return c.json({ error: { code: "BODY_INVALID", message: "请求体不是 JSON。" } }, 400);
    }
    const requested = typeof parsed.model === "string" ? parsed.model : "";
    const resolved = await deps.resolve({
      account: claims.account,
      run: claims.run,
      model: requested,
      protocol: kind === "responses" ? "openai-responses" : "openai-chat",
    }).catch(() => null);
    if (!resolved) return c.json({ error: { code: "MODEL_NOT_FOUND", message: "这个型号没有可用的供应商。" } }, 400);
    if (resolved.api !== "openai-responses" && resolved.api !== "openai-chat")
      return c.json({ error: { code: "MODEL_PROTOCOL_UNSUPPORTED", message: `这个供应商是 ${resolved.api}，不能走 OpenAI 代理。` } }, 400);
    const body = JSON.stringify({ ...parsed, model: resolved.modelId });
    const guard = deps.spendGuard;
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
    const settleGuard = async (
      usage: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number } | undefined,
      costHint: string | null,
    ) => {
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
        // 结算失败不影响已返回的响应。
      }
    };
    const releaseGuard = async () => {
      if (!guard || guardSettled) return;
      guardSettled = true;
      try {
        await guard.release(guardBase());
      } catch {
        // 释放失败不影响响应。
      }
    };
    if (guard) {
      const declaredMax = [
        parsed.max_output_tokens,
        parsed.max_tokens,
        parsed.max_completion_tokens,
      ]
        .filter(
          (value): value is number =>
            typeof value === "number" && Number.isSafeInteger(value) && value > 0,
        )
        .reduce((max, value) => Math.max(max, value), MAX_OUTPUT_TOKENS_FALLBACK);
      const estimate = estimateOpenAiReservation(resolved.price, body, declaredMax);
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
        return c.json({ error: { code: "BUDGET_EXCEEDED", message }, code: "BUDGET_EXCEEDED", message }, 402);
      }
    }
    const base = normalizeProviderBase(resolved.baseURL);
    const path = resolved.api === "openai-responses" ? "/responses" : "/chat/completions";
    const target = new URL(base.endsWith("/v1") ? base + path : base + "/v1" + path);
    const upstream = new Request(target, {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        accept: c.req.header("accept") ?? "text/event-stream",
        ...(resolved.apiKey ? { authorization: `Bearer ${resolved.apiKey}` } : {}),
        ...(resolved.session ? { "x-opencode-session": resolved.session } : {}),
      },
      signal: c.req.raw.signal,
    });
    let response: Response;
    try {
      response = await fetch(upstream.clone());
    } catch (error) {
      await releaseGuard();
      return c.json({ error: { code: "MODEL_UPSTREAM_UNAVAILABLE", message: String((error as Error).message).slice(0, 200) } }, 503);
    }
    const recordedProvider =
      resolved.providerId ?? (resolved.api === "openai-responses" ? "openai-responses" : "openai-chat");
    if (deps.gateway) {
      await recordRateLimitHeaders(
        {
          db: deps.gateway.db,
          account: claims.account,
          ...(deps.gateway.now ? { now: deps.gateway.now } : {}),
        },
        recordedProvider,
        response.status,
        response.headers,
      ).catch(() => undefined);
    }
    if (!response.ok) await releaseGuard();
    const headers = new Headers();
    headers.set("content-type", response.headers.get("content-type") ?? "application/json");
    headers.set("cache-control", "no-store");
    if (!response.body) {
      if (response.ok) await settleGuard(undefined, null);
      else await releaseGuard();
      return new Response(null, { status: response.status, headers });
    }
    const streamed = (response.headers.get("content-type") ?? "").includes("event-stream") || parsed.stream === true;
    if (!streamed) {
      const text = await response.text();
      const usage = extractOpenAiUsage(text);
      const cost = usage ? costOf(resolved.price, usage) : null;
      await deps.record({
        account: claims.account, dossier: claims.dossier, run: claims.run,
        provider: recordedProvider,
        model: resolved.modelId, known: Boolean(usage),
        inputTokens: usage?.inputTokens ?? null, outputTokens: usage?.outputTokens ?? null,
        cacheReadTokens: usage?.cacheReadTokens ?? null, cacheWriteTokens: null,
        costCny: cost, purpose: kind === "chat" ? "planning" : "planning",
      });
      if (response.ok) await settleGuard(usage, cost);
      else await releaseGuard();
      return new Response(text, { status: response.status, headers });
    }
    const decoder = new TextDecoder();
    let captured = "";
    let bytesForwarded = 0;
    const settleFromCaptured = async () => {
      const usage = extractOpenAiUsage(captured);
      if (usage) {
        const cost = costOf(resolved.price, usage);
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
        const usage = extractOpenAiUsage(captured);
        const cost = usage ? costOf(resolved.price, usage) : null;
        // 先按真实用量结算预留再落 usage_record，避免对端提前 cancel() 导致 reserved 泄漏或错记 unknown。
        if (response.ok) await settleGuard(usage, cost);
        else await releaseGuard();
        await deps.record({
          account: claims.account, dossier: claims.dossier, run: claims.run,
          provider: recordedProvider,
          model: resolved.modelId, known: Boolean(usage),
          inputTokens: usage?.inputTokens ?? null, outputTokens: usage?.outputTokens ?? null,
          cacheReadTokens: usage?.cacheReadTokens ?? null, cacheWriteTokens: null,
          costCny: cost, purpose: kind === "chat" ? "planning" : "planning",
        });
      },
    });
    const relayed = response.body.pipeThrough(transform);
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
        } catch {
          await settleFromCaptured();
          finish();
        }
      },
      cancel() {
        void settleFromCaptured();
      },
    });
    return new Response(guarded, { status: response.status, headers });
  };
  app.post("/llm/openai/v1/responses", (c) => handler(c, "responses"));
  app.post("/llm/openai/v1/chat/completions", (c) => handler(c, "chat"));
}
