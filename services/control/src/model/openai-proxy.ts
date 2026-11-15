/**
 * OpenAI 协议代理：DSH 的内核按 OpenAI Responses / Chat Completions 直接连这里，
 * 由控制面按 run 解析供应商、解密 key、转发并记用量。
 * key 不出宿主；路由只接受 run token。
 */
import type { Hono } from "hono";
import type { KernelAuth } from "../kernel/auth";
import { normalizeProviderBase } from "../settings/service";

export type OpenAiProxyDeps = {
  auth: KernelAuth;
  now: () => number;
  resolve: (input: { account: string; run: string; model: string }) => Promise<{
    api: string;
    baseURL: string;
    apiKey: string | null;
    modelId: string;
    price: { input: number; output: number; cacheRead: number | null } | null;
    session?: string | null;
  } | null>;
  record: (input: {
    account: string; dossier: string; run: string; provider: string; model: string;
    known: boolean; inputTokens: number | null; outputTokens: number | null;
    cacheReadTokens: number | null; cacheWriteTokens: number | null; costCny: string | null;
    purpose: "planning" | "vision" | null;
  }) => Promise<void>;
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
    if (typeof input === "number") (usage.inputTokens = input), (seen = true);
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
    const resolved = await deps.resolve({ account: claims.account, run: claims.run, model: requested }).catch(() => null);
    if (!resolved) return c.json({ error: { code: "MODEL_NOT_FOUND", message: "这个型号没有可用的供应商。" } }, 400);
    if (resolved.api !== "openai-responses" && resolved.api !== "openai-chat")
      return c.json({ error: { code: "MODEL_PROTOCOL_UNSUPPORTED", message: `这个供应商是 ${resolved.api}，不能走 OpenAI 代理。` } }, 400);
    if (!resolved.apiKey) return c.json({ error: { code: "PROVIDER_KEY_MISSING", message: "这个供应商没有可用的 key。" } }, 503);
    const body = JSON.stringify({ ...parsed, model: resolved.modelId });
    const base = normalizeProviderBase(resolved.baseURL);
    const path = resolved.api === "openai-responses" ? "/responses" : "/chat/completions";
    const target = new URL(base.endsWith("/v1") ? base + path : base + "/v1" + path);
    const upstream = new Request(target, {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        accept: c.req.header("accept") ?? "text/event-stream",
        authorization: `Bearer ${resolved.apiKey}`,
        ...(resolved.session ? { "x-opencode-session": resolved.session } : {}),
      },
      signal: c.req.raw.signal,
    });
    let response: Response;
    try {
      response = await fetch(upstream.clone());
    } catch (error) {
      return c.json({ error: { code: "MODEL_UPSTREAM_UNAVAILABLE", message: String((error as Error).message).slice(0, 200) } }, 503);
    }
    const headers = new Headers();
    headers.set("content-type", response.headers.get("content-type") ?? "application/json");
    headers.set("cache-control", "no-store");
    if (!response.body) return new Response(null, { status: response.status, headers });
    const streamed = (response.headers.get("content-type") ?? "").includes("event-stream") || parsed.stream === true;
    if (!streamed) {
      const text = await response.text();
      const usage = extractOpenAiUsage(text);
      await deps.record({
        account: claims.account, dossier: claims.dossier, run: claims.run,
        provider: resolved.api === "openai-responses" ? "openai-responses" : "openai-chat",
        model: resolved.modelId, known: Boolean(usage),
        inputTokens: usage?.inputTokens ?? null, outputTokens: usage?.outputTokens ?? null,
        cacheReadTokens: usage?.cacheReadTokens ?? null, cacheWriteTokens: null,
        costCny: costOf(resolved.price, usage ?? {}), purpose: kind === "chat" ? "planning" : "planning",
      });
      return new Response(text, { status: response.status, headers });
    }
    const decoder = new TextDecoder();
    let captured = "";
    const transform = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        captured += decoder.decode(chunk, { stream: true });
        controller.enqueue(chunk);
      },
      async flush() {
        captured += decoder.decode();
        const usage = extractOpenAiUsage(captured);
        await deps.record({
          account: claims.account, dossier: claims.dossier, run: claims.run,
          provider: resolved.api === "openai-responses" ? "openai-responses" : "openai-chat",
          model: resolved.modelId, known: Boolean(usage),
          inputTokens: usage?.inputTokens ?? null, outputTokens: usage?.outputTokens ?? null,
          cacheReadTokens: usage?.cacheReadTokens ?? null, cacheWriteTokens: null,
          costCny: costOf(resolved.price, usage ?? {}), purpose: kind === "chat" ? "planning" : "planning",
        });
      },
    });
    return new Response(response.body.pipeThrough(transform), { status: response.status, headers });
  };
  app.post("/llm/openai/v1/responses", (c) => handler(c, "responses"));
  app.post("/llm/openai/v1/chat/completions", (c) => handler(c, "chat"));
}
