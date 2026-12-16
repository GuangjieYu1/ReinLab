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
    operation: "search" | "fetch";
    url?: string;
  }) => Promise<WebToolsPolicyDecision>;
  /** 费用预留/结算钩子：不传时完全保持旧行为。 */
  spendGuard?: WebToolsSpendGuard;
};

type Operation = "search" | "fetch";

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
 * DeepSeek Search / Fetch API passthrough for the kernel's web tools.
 *
 * The kernel holds only a run token; the host key stays here. The provider's
 * own request/response shape is forwarded unchanged so its validation and error
 * guidance keep working. A successful call records its flat per-request fee.
 */
export function registerWebToolsProxy(
  app: Hono<any>,
  dependencies: WebToolsProxyDependencies,
) {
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
  const handle = (operation: Operation) => async (c: any) => {
    let claims: { account: string; dossier: string; run: string };
    try {
      claims = dependencies.auth.verify(tokenOf(c.req.raw), dependencies.now());
    } catch {
      return c.json({ error: { code: "KERNEL_TOKEN_INVALID", message: "运行令牌缺失或无效。" } }, 401);
    }
    const body = await c.req.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return c.json({ error: { code: "WEB_BODY_INVALID", message: "请求体不是 JSON。" } }, 400);
    }
    const url =
      typeof (parsed as { url?: unknown })?.url === "string" &&
      (parsed as { url: string }).url.trim() !== ""
        ? (parsed as { url: string }).url
        : undefined;
    if (dependencies.checkPolicy) {
      let decision: WebToolsPolicyDecision;
      try {
        decision = await dependencies.checkPolicy({
          account: claims.account,
          run: claims.run,
          operation,
          ...(url !== undefined ? { url } : {}),
        });
      } catch (error) {
        console.error(
          JSON.stringify({
            code: "WEB_POLICY_UNAVAILABLE",
            message: String((error as Error)?.message ?? error).slice(0, 200),
          }),
        );
        return c.json(
          { error: { code: "WEB_POLICY_UNAVAILABLE", message: "策略检查暂不可用，这次请求没有转发。" } },
          503,
        );
      }
      if (!decision.allowed) {
        const code = decision.code ?? "SOFT_WATERMARK_BLOCKED";
        const message =
          decision.message ?? "已进入收尾预算水位：不再新开检索或抓取，请用已有材料完成收尾。";
        const remaining = decision.remaining ?? {};
        const allowedOps = decision.allowedOps ?? [...SOFT_WATERMARK_ALLOWED_OPS];
        return c.json(
          {
            code,
            message,
            remaining,
            allowedOps,
            error: { code, message, remaining, allowedOps },
          },
          409,
        );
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
    const requestCount = queries.length > 1 ? queries.length : 1;
    const target = new URL(
      dependencies.providerBaseUrl.replace(/\/+$/, "") + "/v1/tools/" + operation,
    );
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
        account: claims.account,
        dossier: claims.dossier,
        run: claims.run,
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
          account: claims.account,
          dossier: claims.dossier,
          run: claims.run,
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
          String((error as Error)?.message ?? error).trim() || "本次群研预算不足，无法预留这次调用的费用。";
        return c.json(
          {
            code: "BUDGET_EXCEEDED",
            message,
            error: { code: "BUDGET_EXCEEDED", message },
          },
          402,
        );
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
          signal: c.req.raw.signal,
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
          .map((parsed, index) => (responses[index]?.ok ? parsed : null))
          .filter(Boolean) as Array<{ results?: Array<{ url?: string }> }>;
        if (!okParts.length) response = responses[0];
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
        response = await send(body);
      }
    } catch (error) {
      await finishGuard(0);
      return c.json(
        {
          error: {
            code: "WEB_PROVIDER_ERROR",
            message: `连不上 ${target.origin}：${String((error as Error)?.message ?? error).slice(0, 200)}`,
          },
        },
        502,
      );
    }
    const text = await response.text();
    if (!response.ok) {
      await finishGuard(0);
      const detail = (() => {
        try {
          const parsedBody = JSON.parse(text) as any;
          return String(parsedBody?.error?.message ?? parsedBody?.message ?? "").slice(0, 200);
        } catch {
          return text.slice(0, 200);
        }
      })();
      return c.json(
        {
          error: {
            code: "WEB_PROVIDER_STATUS",
            message: redactSecrets(
              `DeepSeek ${operation} 返回 ${response.status}${detail ? "：" + detail : ""}`,
            ),
          },
        },
        response.status === 401 || response.status === 403 ? 502 : response.status,
      );
    }
    let payload: any;
    try {
      payload = JSON.parse(text);
    } catch {
      await finishGuard(0);
      return c.json(
        { error: { code: "WEB_PROVIDER_ERROR", message: "DeepSeek 返回的不是 JSON。" } },
        502,
      );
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
          account: claims.account,
          dossier: claims.dossier,
          run: claims.run,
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
        .filter((url: string) => url.startsWith("http"));
      if (urls.length)
        await dependencies
          .noteSources?.({ account: claims.account, run: claims.run, urls, kind: "search" })
          .catch(() => {});
    } else {
      const content = String(payload?.content ?? "");
      const links = [...content.matchAll(/https?:\/\/[^\s)"'<>\\]+/g)]
        .map((match) => match[0].replace(/[.,;:]+$/, ""))
        .slice(0, 60);
      if (links.length)
        await dependencies
          .noteSources?.({ account: claims.account, run: claims.run, urls: links, kind: "citation" })
          .catch(() => {});
      const hint = hints(claims.run, content ? String(payload?.url ?? "") : "");
      if (hint) payload = { ...payload, hint };
    }
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  };
  app.post("/llm/deepseek/v1/tools/search", handle("search"));
  app.post("/llm/deepseek/v1/tools/fetch", handle("fetch"));
}
