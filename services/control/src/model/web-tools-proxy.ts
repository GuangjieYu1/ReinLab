import { randomUUID } from "node:crypto";
import type { Hono } from "hono";
import type { KernelAuth } from "../kernel/auth";
import { tokenOf, type RecordedUsage } from "./messages-proxy";

export const SOFT_WATERMARK_ALLOWED_OPS = [
  "research_query",
  "research_submit",
  "research_review_claim",
  "research_narrative",
];

export type WebToolsPolicyDecision = {
  allowed: boolean;
  code?: string;
  message?: string;
  remaining?: Record<string, unknown>;
  allowedOps?: string[];
};

export type WebToolsSpendGuard = {
  reserve: (input: {
    account: string;
    dossier: string;
    run: string;
    requestKey: string;
    reservedCny: number;
  }) => Promise<unknown>;
  settle: (input: {
    account: string;
    dossier: string;
    run: string;
    requestKey: string;
    known: boolean;
    actualCny: number | null;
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

export type WebToolsProxyDependencies = {
  auth: KernelAuth;
  now: () => number;
  /** Provider origin, e.g. https://api.deepseek.com */
  providerBaseUrl: string;
  providerKey: string;
  /** 每次成功请求的次数费（官方：每千次成功请求 ¥5）。 */
  feeCny: string;
  /** Host-only transport with the real credential. */
  forward: (request: Request) => Promise<Response>;
  record: (usage: RecordedUsage) => Promise<void>;
  /**
   * 记一条来路线索（18 广度返工）：search = 搜索结果里出现过；citation = 已抓页面里的外链。
   * 证据交上来时按这张表判 discovery，不问模型「你是怎么找到的」。
   */
  noteSources?: (input: {
    account: string;
    run: string;
    urls: string[];
    kind: "search" | "citation";
  }) => Promise<void>;
  /** 软水位/预算策略：拒绝时直接回 409，不转发上游。 */
  checkPolicy?: (input: {
    account: string;
    run: string;
    operation: "search" | "fetch" | "submit_fetch";
    url?: string;
  }) => Promise<WebToolsPolicyDecision>;
  /** 费用预留/结算钩子：不传时完全保持旧行为。 */
  spendGuard?: WebToolsSpendGuard;
  /** 零费用公网搜索源（Bing + Brave 备源）；默认走它，不调付费 DeepSeek Web API。 */
  fallbackSearch?: (
    query: string,
    options: { signal?: AbortSignal },
  ) => Promise<{
    results: Array<{ title: string; url: string; snippet?: string }>;
    provider?: string;
  }>;
  /** 零费用公网抓取兜底（readExploreLink + PDF 文本提取）。 */
  fallbackFetch?: (
    url: string,
    options: { signal?: AbortSignal },
  ) => Promise<{
    url: string;
    title?: string;
    content: string;
    status?: number;
    mimeType?: string;
    provider?: string;
  }>;
  /** 默认 true 时完全走零费用通道；显式 false（如 REINLAB_USE_DEEPSEEK_WEB_API=1）才先试付费上游。 */
  preferFreeFallback?: boolean;
};

export type WebToolOperation = "search" | "fetch";

/** 共用核心调用输入：legacy HTTP 代理与 SensingBus 走同一份通道、费率、限流与留档。 */
export type WebToolCoreInput = {
  operation: WebToolOperation;
  policyOperation?: "search" | "fetch" | "submit_fetch";
  account: string;
  dossier: string;
  run: string;
  /** 与旧 /v1/tools/{search,fetch} 完全相同的 JSON 请求体。 */
  body: string;
  signal?: AbortSignal;
};

export type WebToolsCoreOutcome =
  | {
      ok: true;
      status: 200;
      payload: any;
      succeededCount: number;
      targetOrigin: string;
      queries: string[];
    }
  | {
      ok: false;
      status: number;
      code: string;
      message: string;
      body: Record<string, unknown>;
      targetOrigin: string | null;
      queries: string[];
    };

export type WebToolsCore = {
  execute(input: WebToolCoreInput): Promise<WebToolsCoreOutcome>;
  search(input: Omit<WebToolCoreInput, "operation" | "body"> & { query: string; extra?: Record<string, unknown> }): Promise<WebToolsCoreOutcome>;
  fetch(input: Omit<WebToolCoreInput, "operation" | "body"> & { url: string; extra?: Record<string, unknown> }): Promise<WebToolsCoreOutcome>;
  /** Provider 主机名，供探索守卫按域计新增公网读。 */
  providerHost: string;
};

type Operation = WebToolOperation;

/** 上游的报错里会带 key 的碎片（*** 后四位）：一律抹掉，打码的也不留。 */
function redactSecrets(text: string): string {
  return text
    .replace(/\b(sk|oc_sk|op)-[A-Za-z0-9_-]{8,}/g, "<key>")
    .replace(/\*{2,}[A-Za-z0-9_-]{2,}/g, "<key>")
    .replace(/(api key[^:]*:\s*)\S+/gi, "$1<key>");
}

const succeeded = (operation: Operation, body: any) =>
  operation === "search"
    ? Array.isArray(body?.results) && body.results.length > 0
    : typeof body?.content === "string" && body.content.trim().length > 0;

/**
 * 抽出可复用的 fetch/search 核心：与旧代理共用同一份 Provider 通道、次数费、
 * 费用预留、策略检查、来路记录与同域提示。返回结构化的 outcome，由 HTTP 层
 * 转成旧协议（保持 100% 兼容），SensingBus 直接消费。
 */
export function createWebToolsCore(dependencies: WebToolsProxyDependencies): WebToolsCore {
  const providerOrigin = (() => {
    try {
      return new URL(dependencies.providerBaseUrl).origin;
    } catch {
      return dependencies.providerBaseUrl.replace(/\/+$/, "");
    }
  })();
  const providerHost = (() => {
    try {
      return new URL(dependencies.providerBaseUrl).hostname;
    } catch {
      return providerOrigin.replace(/^https?:\/\//, "").split("/")[0] ?? "";
    }
  })();

  // 同一份运行里，某个域名被抓了几次：用来给一句提示（只提示，不拦）。
  const domainHits = new Map<string, number>();
  const domainOf = (url: string): string => {
    try {
      return new URL(url).host;
    } catch {
      return "";
    }
  };
  const hints = (run: string, url: string): string | null => {
    const host = domainOf(url);
    if (!host) return null;
    const key = run + "|" + host;
    const count = (domainHits.get(key) ?? 0) + 1;
    domainHits.set(key, count);
    if (count < 3) return null;
    return `这个域名（${host}）在本次运行里已经抓了第 ${count} 次；如果是在找「还有谁在做这件事」，换用 web_search 或换一个来源更省时间。`;
  };

  const execute = async (input: WebToolCoreInput): Promise<WebToolsCoreOutcome> => {
    const operation = input.operation;
    const failure = (
      status: number,
      code: string,
      message: string,
      body: Record<string, unknown>,
      extra: { targetOrigin?: string | null; queries?: string[] } = {},
    ): WebToolsCoreOutcome => ({
      ok: false,
      status,
      code,
      message,
      body,
      targetOrigin: extra.targetOrigin ?? providerOrigin,
      queries: extra.queries ?? [],
    });

    const parsed = (() => {
      try {
        return JSON.parse(input.body) as any;
      } catch {
        return undefined;
      }
    })();
    if (parsed === undefined) {
      const message = "请求体不是 JSON。";
      return failure(400, "WEB_BODY_INVALID", message, { error: { code: "WEB_BODY_INVALID", message } });
    }
    const url =
      typeof parsed?.url === "string" && parsed.url.trim() !== "" ? String(parsed.url) : undefined;
    if (dependencies.checkPolicy) {
      let decision: WebToolsPolicyDecision;
      try {
        decision = await dependencies.checkPolicy({
          account: input.account,
          run: input.run,
          operation: input.policyOperation ?? operation,
          ...(url !== undefined ? { url } : {}),
        });
      } catch (error) {
        console.error(
          JSON.stringify({
            code: "WEB_POLICY_UNAVAILABLE",
            message: String((error as Error)?.message ?? error).slice(0, 200),
          }),
        );
        const message = "策略检查暂不可用，这次请求没有转发。";
        return failure(503, "WEB_POLICY_UNAVAILABLE", message, {
          error: { code: "WEB_POLICY_UNAVAILABLE", message },
        });
      }
      if (!decision.allowed) {
        const code = decision.code ?? "SOFT_WATERMARK_BLOCKED";
        const message =
          decision.message ?? "已进入收尾预算水位：不再新开检索或抓取，请用已有材料完成收尾。";
        const remaining = decision.remaining ?? {};
        const allowedOps = decision.allowedOps ?? [...SOFT_WATERMARK_ALLOWED_OPS];
        return failure(409, code, message, {
          code,
          message,
          remaining,
          allowedOps,
          error: { code, message, remaining, allowedOps },
        });
      }
    }
    // 一次搜多个 query：上游是单 query 接口，这里并行发、合并去重，结果自然更多。
    const queries: string[] = (() => {
      if (operation !== "search") return [];
      const raw = parsed as { queries?: unknown; query?: unknown };
      const list = Array.isArray(raw.queries) ? raw.queries : [];
      const items = list
        .map((item) => String(item ?? "").trim())
        .filter((item) => item.length > 0)
        .slice(0, 5);
      return items;
    })();
    const singleQuery =
      operation === "search" && typeof parsed?.query === "string"
        ? String(parsed.query).trim()
        : "";
    const freeQueries =
      operation === "search" ? (queries.length ? queries : singleQuery ? [singleQuery] : []) : [];
    const freeAvailable =
      operation === "search"
        ? typeof dependencies.fallbackSearch === "function"
        : typeof dependencies.fallbackFetch === "function";
    const recordFreeUsage = async (succeededCount: number) => {
      if (succeededCount <= 0) return;
      await dependencies
        .record({
          account: input.account,
          dossier: input.dossier,
          run: input.run,
          provider: "public",
          model: "tools-" + operation,
          known: true,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          costCny: "0.000000",
        })
        .catch(() => {});
    };
    const executeFree = async (): Promise<WebToolsCoreOutcome> => {
      if (operation === "search") {
        if (!freeQueries.length)
          return failure(
            400,
            "WEB_QUERY_EMPTY",
            "检索词不能为空。",
            { error: { code: "WEB_QUERY_EMPTY", message: "检索词不能为空。" } },
            { queries: [] },
          );
        const settled = await Promise.all(
          freeQueries.map(async (query) => {
            try {
              return await dependencies.fallbackSearch!(query, {
                ...(input.signal ? { signal: input.signal } : {}),
              });
            } catch {
              return null;
            }
          }),
        );
        let succeededCount = 0;
        let provider = "";
        const flat: Array<{ title: string; url: string; snippet: string }> = [];
        for (const part of settled) {
          if (!part || !Array.isArray(part.results)) continue;
          const valid = part.results.filter(
            (entry) => entry && typeof entry.url === "string" && /^https?:\/\//i.test(entry.url),
          );
          if (!valid.length) continue;
          succeededCount += 1;
          if (!provider && part.provider) provider = String(part.provider);
          for (const entry of valid) {
            flat.push({
              title: String(entry.title ?? ""),
              url: String(entry.url),
              snippet: String(entry.snippet ?? ""),
            });
          }
        }
        const seen = new Set<string>();
        const results = flat.filter((entry) => {
          if (seen.has(entry.url)) return false;
          seen.add(entry.url);
          return true;
        });
        if (!results.length) {
          const message = "所有公网搜索源均不可用或没有返回结果，请稍后重试或改用已知链接。";
          return failure(
            503,
            "WEB_SEARCH_UNAVAILABLE",
            message,
            { error: { code: "WEB_SEARCH_UNAVAILABLE", message } },
            { queries: freeQueries },
          );
        }
        const payload = { results: results.slice(0, 20), provider: provider || "public" };
        await recordFreeUsage(succeededCount);
        await dependencies
          .noteSources?.({
            account: input.account,
            run: input.run,
            urls: payload.results.map((entry) => entry.url),
            kind: "search",
          })
          .catch(() => {});
        return {
          ok: true,
          status: 200,
          payload,
          succeededCount,
          targetOrigin: "public",
          queries: freeQueries,
        };
      }
      const fetchUrl = typeof parsed?.url === "string" ? String(parsed.url).trim() : "";
      if (!fetchUrl)
        return failure(
          400,
          "WEB_FETCH_URL_INVALID",
          "缺少要抓取的 URL。",
          { error: { code: "WEB_FETCH_URL_INVALID", message: "缺少要抓取的 URL。" } },
          { queries: [] },
        );
      let fetched: Awaited<ReturnType<NonNullable<WebToolsProxyDependencies["fallbackFetch"]>>>;
      try {
        fetched = await dependencies.fallbackFetch!(fetchUrl, {
          ...(input.signal ? { signal: input.signal } : {}),
        });
      } catch (error) {
        const code = String((error as { code?: unknown })?.code ?? "WEB_FETCH_UNAVAILABLE");
        const status = ["CAPTCHA_BLOCKED", "LOGIN_REQUIRED", "PAYWALL"].includes(code) ? 409 : 502;
        const message = String((error as Error)?.message ?? error).slice(0, 240);
        return failure(status, code, message, { error: { code, message } }, { queries: [] });
      }
      const payload = {
        url: String(fetched?.url ?? fetchUrl),
        title: String(fetched?.title ?? ""),
        content: String(fetched?.content ?? ""),
        status: Number.isFinite(Number(fetched?.status)) ? Number(fetched?.status) : 200,
        mimeType: String(fetched?.mimeType ?? "text/markdown"),
        provider: String(fetched?.provider ?? "direct"),
      };
      const succeededCount = succeeded("fetch", payload) ? 1 : 0;
      if (!succeededCount) {
        const message = "零费用公网抓取没有返回可用正文。";
        return failure(
          502,
          "WEB_FETCH_UNAVAILABLE",
          message,
          { error: { code: "WEB_FETCH_UNAVAILABLE", message } },
          { queries: [] },
        );
      }
      await recordFreeUsage(succeededCount);
      const content = String(payload.content ?? "");
      const links = [...content.matchAll(/https?:\/\/[^\s)"'<>\\]+/g)]
        .map((match) => match[0].replace(/[.,;:]+$/, ""))
        .slice(0, 60);
      if (links.length)
        await dependencies
          .noteSources?.({ account: input.account, run: input.run, urls: links, kind: "citation" })
          .catch(() => {});
      const hint = hints(input.run, content ? payload.url : "");
      const finalPayload = hint ? { ...payload, hint } : payload;
      return {
        ok: true,
        status: 200,
        payload: finalPayload,
        succeededCount,
        targetOrigin: "public",
        queries: [],
      };
    };
    if (dependencies.preferFreeFallback === true && freeAvailable) return executeFree();
    const requestCount = queries.length > 1 ? queries.length : 1;
    const target = new URL(providerOrigin + "/v1/tools/" + operation);
    const feeNumber = Number(dependencies.feeCny);
    const feeCny = Number.isFinite(feeNumber) && feeNumber >= 0 ? feeNumber : 0;
    const reservedCny = Number((feeCny * requestCount).toFixed(6));
    const requestKey = dependencies.spendGuard ? `web:${operation}:${randomUUID()}` : "";
    let reservation: unknown;
    let guardSettled = false;
    const finishGuard = async (succeededCount: number) => {
      if (!dependencies.spendGuard || guardSettled) return;
      guardSettled = true;
      const base = {
        account: input.account,
        dossier: input.dossier,
        run: input.run,
        requestKey,
        ...(reservation !== undefined ? { reservation } : {}),
      };
      try {
        if (succeededCount > 0)
          await dependencies.spendGuard.settle({
            ...base,
            known: true,
            actualCny: Number((feeCny * succeededCount).toFixed(6)),
          });
        else await dependencies.spendGuard.release(base);
      } catch {
        // 费用钩子自身出错不能把已经拿到结果请求改成失败；交给对账。
      }
    };
    if (dependencies.spendGuard) {
      try {
        const result = await dependencies.spendGuard.reserve({
          account: input.account,
          dossier: input.dossier,
          run: input.run,
          requestKey,
          reservedCny,
        });
        const denied =
          result === false ||
          (result !== null &&
            typeof result === "object" &&
            ((result as { allowed?: unknown }).allowed === false ||
              (result as { code?: unknown }).code === "BUDGET_EXCEEDED"));
        if (denied)
          throw Object.assign(new Error("本次群研预算不足，无法预留这次调用的费用。"), {
            code: "BUDGET_EXCEEDED",
          });
        reservation = result;
      } catch (error) {
        const message =
          String((error as Error)?.message ?? error).trim() ||
          "本次群研预算不足，无法预留这次调用的费用。";
        return failure(402, "BUDGET_EXCEEDED", message, {
          code: "BUDGET_EXCEEDED",
          message,
          error: { code: "BUDGET_EXCEEDED", message },
        }, { queries });
      }
    }
    const send = async (payloadBody: string) =>
      dependencies.forward(
        new Request(target, {
          method: "POST",
          body: payloadBody,
          headers: {
            "content-type": "application/json",
            authorization: "Bearer " + dependencies.providerKey,
          },
          ...(input.signal ? { signal: input.signal } : {}),
        }),
      );
    let response: Response;
    let merged: unknown = null;
    let batchSucceeded = 0;
    try {
      if (queries.length > 1) {
        // 多个 query：每个单独发（上游只吃单 query），合并去重。
        const bodies = queries.map((query) => {
          const clone = { ...(parsed as Record<string, unknown>) };
          delete clone.queries;
          clone.query = query;
          return JSON.stringify(clone);
        });
        const responses = await Promise.all(bodies.map((item) => send(item)));
        const parts = await Promise.all(responses.map((item) => item.text()));
        const rawParsed = parts.map((part) => {
          try {
            return JSON.parse(part) as { results?: Array<{ url?: string }> } | null;
          } catch {
            return null;
          }
        });
        batchSucceeded = responses.filter(
          (item, index) =>
            item.ok &&
            rawParsed[index] !== null &&
            Array.isArray(rawParsed[index]?.results) &&
            (rawParsed[index]?.results?.length ?? 0) > 0,
        ).length;
        const okParts = rawParsed
          .map((parsedPart, index) => (responses[index]?.ok ? parsedPart : null))
          .filter(Boolean) as Array<{ results?: Array<{ url?: string }> }>;
        if (!okParts.length) response = responses[0]!;
        else {
          const seen = new Set<string>();
          const results = okParts.flatMap((part) => part.results ?? []).filter((item) => {
            const key = String(item?.url ?? "");
            if (!key || seen.has(key)) return false;
            seen.add(key);
            return true;
          });
          merged = { ...(okParts[0] as object), results: results.slice(0, 20) };
          response = new Response(JSON.stringify(merged), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
      } else {
        response = await send(input.body);
      }
    } catch (error) {
      await finishGuard(0);
      if (freeAvailable) return executeFree();
      const message = `连不上 ${target.origin}：${String((error as Error)?.message ?? error).slice(0, 200)}`;
      return failure(502, "WEB_PROVIDER_ERROR", message, {
        error: { code: "WEB_PROVIDER_ERROR", message },
      }, { queries });
    }
    const text = await response.text();
    if (!response.ok) {
      await finishGuard(0);
      if (
        freeAvailable &&
        (response.status === 401 ||
          response.status === 402 ||
          response.status === 403 ||
          response.status >= 500)
      )
        return executeFree();
      const detail = (() => {
        try {
          const parsedBody = JSON.parse(text) as any;
          return String(parsedBody?.error?.message ?? parsedBody?.message ?? "").slice(0, 200);
        } catch {
          return text.slice(0, 200);
        }
      })();
      const message = redactSecrets(
        `DeepSeek ${operation} 返回 ${response.status}${detail ? "：" + detail : ""}`,
      );
      return failure(
        response.status === 401 || response.status === 403 ? 502 : response.status,
        "WEB_PROVIDER_STATUS",
        message,
        { error: { code: "WEB_PROVIDER_STATUS", message } },
        { queries },
      );
    }
    let payload: any;
    try {
      payload = JSON.parse(text);
    } catch {
      await finishGuard(0);
      const message = "DeepSeek 返回的不是 JSON。";
      return failure(502, "WEB_PROVIDER_ERROR", message, {
        error: { code: "WEB_PROVIDER_ERROR", message },
      }, { queries });
    }
    const succeededCount =
      queries.length > 1
        ? batchSucceeded
        : succeeded(operation, payload)
          ? 1
          : 0;
    if (succeededCount > 0) {
      await dependencies
        .record({
          account: input.account,
          dossier: input.dossier,
          run: input.run,
          provider: "deepseek",
          model: "tools-" + operation,
          known: true,
          // 次数费不含 token：这里如实记 0 token，费用单列。
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          costCny:
            succeededCount === 1
              ? dependencies.feeCny
              : Number((feeCny * succeededCount).toFixed(6)).toFixed(6),
        })
        .catch(() => {});
    }
    await finishGuard(succeededCount);
    // 来路：搜索记结果 URL；抓取记页面里的外链（citation），并给「同域名反复抓」的提示。
    if (operation === "search") {
      const urls = (Array.isArray(payload?.results) ? payload.results : [])
        .map((item: any) => String(item?.url ?? item?.link ?? ""))
        .filter((link: string) => link.startsWith("http"));
      if (urls.length)
        await dependencies
          .noteSources?.({ account: input.account, run: input.run, urls, kind: "search" })
          .catch(() => {});
    } else {
      const content = String(payload?.content ?? "");
      const links = [...content.matchAll(/https?:\/\/[^\s)"'<>\\]+/g)]
        .map((match) => match[0].replace(/[.,;:]+$/, ""))
        .slice(0, 60);
      if (links.length)
        await dependencies
          .noteSources?.({ account: input.account, run: input.run, urls: links, kind: "citation" })
          .catch(() => {});
      const hint = hints(input.run, content ? String(payload?.url ?? "") : "");
      if (hint) payload = { ...payload, hint };
    }
    return {
      ok: true,
      status: 200,
      payload,
      succeededCount,
      targetOrigin: providerOrigin,
      queries,
    };
  };

  return {
    execute,
    async search(input) {
      return execute({
        operation: "search",
        account: input.account,
        dossier: input.dossier,
        run: input.run,
        body: JSON.stringify({ ...(input.extra ?? {}), query: input.query }),
        ...(input.signal ? { signal: input.signal } : {}),
      });
    },
    async fetch(input) {
      return execute({
        operation: "fetch",
        ...(input.policyOperation ? { policyOperation: input.policyOperation } : {}),
        account: input.account,
        dossier: input.dossier,
        run: input.run,
        body: JSON.stringify({ ...(input.extra ?? {}), url: input.url }),
        ...(input.signal ? { signal: input.signal } : {}),
      });
    },
    providerHost,
  };
}

/**
 * DeepSeek Search / Fetch API passthrough for the kernel's web tools.
 *
 * The kernel holds only a run token; the host key stays here. The provider's
 * own request/response shape is forwarded unchanged so its validation and error
 * guidance keep working. A successful call records its flat per-request fee.
 * 旧端点走与 SensingBus 相同的核心，不绕开软刹车与费用预留。
 */
export function registerWebToolsProxy(
  app: Hono<any>,
  dependencies: WebToolsProxyDependencies,
) {
  const core = createWebToolsCore(dependencies);
  const handle = (operation: Operation) => async (c: any) => {
    let claims: { account: string; dossier: string; run: string };
    try {
      claims = dependencies.auth.verify(tokenOf(c.req.raw), dependencies.now());
    } catch {
      return c.json({ error: { code: "KERNEL_TOKEN_INVALID", message: "运行令牌缺失或无效。" } }, 401);
    }
    const body = await c.req.text();
    const outcome = await core.execute({
      operation,
      account: claims.account,
      dossier: claims.dossier,
      run: claims.run,
      body,
      signal: c.req.raw.signal,
    });
    if (outcome.ok) {
      return new Response(JSON.stringify(outcome.payload), {
        status: 200,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      });
    }
    return new Response(JSON.stringify(outcome.body), {
      status: outcome.status,
      headers: { "content-type": "application/json" },
    });
  };
  app.post("/llm/deepseek/v1/tools/search", handle("search"));
  app.post("/llm/deepseek/v1/tools/fetch", handle("fetch"));
}
