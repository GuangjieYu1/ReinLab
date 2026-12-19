/**
 * 零费用宿主公网搜索与抓取兜底（54c §3）。
 *
 * - publicWebSearch：Bing 主源 + Brave 备源，零 API Key、零费用；
 * - publicWebFetch：直接走 readExploreLink（逐跳 SSRF 校验 / HTML→Markdown / Chrome CDP
 *   登录态回落），遇到 PDF 用本地 pdftotext/JS 回退按页提取文本。
 */
import { fetchPublicBytes, extractPdfPages } from "../sensing/preflight";
import { extractHtmlTitle, htmlToMarkdown } from "../sensing/documents";
import { readExploreLink } from "../sensing/links";

export type PublicWebSearchItem = { title: string; url: string; snippet: string };
export type PublicWebSearchResponse = {
  results: PublicWebSearchItem[];
  provider: "so360" | "bing" | "brave" | "google_news";
};
export type PublicWebSearchOptions = {
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};
export type PublicWebFetchResponse = {
  url: string;
  title: string;
  content: string;
  status: number;
  mimeType: string;
  provider: "direct";
};
export type PublicWebFetchOptions = {
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  readLink?: typeof readExploreLink;
};

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function stripHtml(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

/** 解包 Bing ck/a 跳转链接：u=a1<base64url> → 真实目标 URL。 */
export function unwrapBingUrl(raw: string): string {
  const href = decodeHtmlEntities(raw).trim();
  if (!href) return "";
  try {
    const parsed = new URL(href);
    if (/(^|\.)bing\.com$/i.test(parsed.hostname) && /\/ck\/a\b/i.test(parsed.pathname)) {
      const u = parsed.searchParams.get("u") ?? "";
      if (/^a1/i.test(u)) {
        const encoded = u.slice(2);
        const decoded = Buffer.from(encoded, "base64url").toString("utf8").trim();
        if (/^https?:\/\//i.test(decoded)) return decoded;
      }
    }
    if (/^https?:\/\//i.test(parsed.href)) return parsed.href;
  } catch {
    // fall through
  }
  return /^https?:\/\//i.test(href) ? href : "";
}

function parseBingResults(html: string): PublicWebSearchItem[] {
  const results: PublicWebSearchItem[] = [];
  const seen = new Set<string>();
  const blocks = html.match(/<li[^>]*class=["'][^"']*\bb_algo\b[^"']*["'][^>]*>[\s\S]*?<\/li>/gi) ?? [];
  for (const block of blocks) {
    const anchor = /<h2[^>]*>[\s\S]*?<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i.exec(block);
    const anyAnchor = anchor ?? /<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!anyAnchor) continue;
    const url = unwrapBingUrl(anyAnchor[1] ?? "");
    if (!url || seen.has(url)) continue;
    const title = stripHtml(anyAnchor[2] ?? "");
    if (!title) continue;
    const snippetMatch =
      /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block) ??
      /<(?:div|span)[^>]*class=["'][^"']*b_caption[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|span)>/i.exec(
        block,
      );
    seen.add(url);
    results.push({
      title,
      url,
      snippet: snippetMatch ? stripHtml(snippetMatch[1] ?? "") : "",
    });
  }
  return results;
}

function parseBraveResults(html: string): PublicWebSearchItem[] {
  const results: PublicWebSearchItem[] = [];
  const seen = new Set<string>();
  const marker = /data-type=["']web["']/gi;
  const positions: number[] = [];
  for (let match = marker.exec(html); match; match = marker.exec(html)) positions.push(match.index);
  for (let i = 0; i < positions.length; i += 1) {
    const start = positions[i]!;
    const end = i + 1 < positions.length ? positions[i + 1]! : Math.min(html.length, start + 16000);
    const slice = html.slice(start, end);
    const anchors = [...slice.matchAll(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)]
      .map((m) => ({ href: decodeHtmlEntities(m[1] ?? ""), inner: m[2] ?? "" }))
      .filter((entry) => /^https?:\/\//i.test(entry.href));
    const picked =
      anchors.find((entry) => !/search\.brave\.com/i.test(entry.href) && stripHtml(entry.inner).length > 0) ??
      anchors.find((entry) => !/search\.brave\.com/i.test(entry.href));
    if (!picked) continue;
    const url = picked.href;
    if (seen.has(url)) continue;
    const title =
      stripHtml(picked.inner) ||
      stripHtml(/<div[^>]*class=["'][^"']*(?:title|snippet-title)[^"']*["'][^>]*>([\s\S]*?)<\/div>/i.exec(slice)?.[1] ?? "");
    if (!title) continue;
    const snippet = stripHtml(
      /(?:class=["'][^"']*(?:snippet-description|snippet-content|description)[^"']*["'][^>]*>|data-type=["']web["'][^>]*>)([\s\S]*?)<\/(?:div|p)>/i.exec(
        slice,
      )?.[1] ??
        /<p[^>]*>([\s\S]*?)<\/p>/i.exec(slice)?.[1] ??
        "",
    );
    seen.add(url);
    results.push({ title, url, snippet });
  }
  return results;
}

function timeoutSignal(options: { signal?: AbortSignal; timeoutMs?: number }): AbortSignal {
  const timeout = AbortSignal.timeout(Math.max(1, options.timeoutMs ?? 12_000));
  return options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
}

function hasCjk(text: string): boolean {
  return /[\u3400-\u9fff]/.test(text);
}

/** 反毒化相关性校验：防止 cn.bing.com 把多词中英文查询截断成单个词（如“未”或“UK”）返回无关页。 */
export function resultsRelevantToQuery(query: string, results: PublicWebSearchItem[]): boolean {
  if (!results.length) return false;
  const normalizedQuery = query.trim().toLowerCase();
  const asciiTokens = normalizedQuery
    .split(/[^a-z0-9]+/i)
    .filter((t) => t.length >= 3);
  const shortAscii = normalizedQuery
    .split(/[^a-z0-9]+/i)
    .filter((t) => t.length === 2);
  const cjkRuns = normalizedQuery.match(/[\u3400-\u9fff]{2,}/g) ?? [];
  const cjkBigrams: string[] = [];
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length - 1; i += 1) cjkBigrams.push(run.slice(i, i + 2));
  }
  const tokens = [...new Set([...asciiTokens, ...cjkBigrams])];
  const fallbackTokens = tokens.length ? tokens : [...new Set(shortAscii)];
  if (!fallbackTokens.length) return true;
  const minTokensPerHit = fallbackTokens.length >= 3 ? 2 : 1;
  let matched = 0;
  for (const item of results) {
    const hay = `${item.title} ${item.snippet} ${item.url}`.toLowerCase();
    let hitCount = 0;
    for (const tok of fallbackTokens) {
      if (hay.includes(tok)) hitCount += 1;
    }
    if (hitCount >= minTokensPerHit) matched += 1;
  }
  return matched / results.length >= 0.3;
}

function parseSo360Results(html: string): PublicWebSearchItem[] {
  const results: PublicWebSearchItem[] = [];
  const seen = new Set<string>();
  const blocks = html.match(/<li[^>]*class=["'][^"']*\bres-list\b[^"']*["'][^>]*>[\s\S]*?<\/li>/gi) ?? [];
  for (const block of blocks) {
    const mdUrl = /data-mdurl=["']([^"']+)["']/i.exec(block)?.[1];
    const anchor =
      /<h3[^>]*>[\s\S]*?<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i.exec(block) ??
      /<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!anchor) continue;
    const rawUrl = decodeHtmlEntities((mdUrl ?? anchor[1] ?? "").trim());
    if (!/^https?:\/\//i.test(rawUrl)) continue;
    if (/(?:^https?:\/\/(?:www\.)?so\.com\/link\b|fanyi\.360\.com|ai\.so\.com)/i.test(rawUrl))
      continue;
    if (seen.has(rawUrl)) continue;
    const title = stripHtml(anchor[2] ?? "");
    if (!title) continue;
    const descMatch =
      /class=["'][^"']*\bres-desc\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:p|div)>/i.exec(block) ??
      /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    seen.add(rawUrl);
    results.push({
      title,
      url: rawUrl,
      snippet: descMatch ? stripHtml(descMatch[1] ?? "") : "",
    });
  }
  return results;
}

function parseGoogleNewsRss(xml: string): PublicWebSearchItem[] {
  const results: PublicWebSearchItem[] = [];
  const seen = new Set<string>();
  const items = xml.match(/<item>[\s\S]*?<\/item>/gi) ?? [];
  for (const item of items) {
    const title = stripHtml(/<title>([\s\S]*?)<\/title>/i.exec(item)?.[1] ?? "");
    const link = decodeHtmlEntities(/<link>([\s\S]*?)<\/link>/i.exec(item)?.[1] ?? "").trim();
    const desc = stripHtml(/<description>([\s\S]*?)<\/description>/i.exec(item)?.[1] ?? "");
    const pubDate = stripHtml(/<pubDate>([\s\S]*?)<\/pubDate>/i.exec(item)?.[1] ?? "");
    if (!title || !/^https?:\/\//i.test(link) || seen.has(link)) continue;
    seen.add(link);
    results.push({
      title,
      url: link,
      snippet: [pubDate, desc].filter(Boolean).join(" · "),
    });
  }
  return results;
}

async function searchSo360(
  query: string,
  options: PublicWebSearchOptions,
): Promise<PublicWebSearchItem[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(
    `https://www.so.com/s?q=${encodeURIComponent(query)}`,
    {
      headers: {
        "user-agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
        accept: "text/html,application/xhtml+xml",
      },
      signal: timeoutSignal(options),
    },
  );
  if (!response.ok) throw new Error(`so360 ${response.status}`);
  const html = (await response.text()).slice(0, 1_500_000);
  return parseSo360Results(html);
}

async function searchBing(
  query: string,
  options: PublicWebSearchOptions,
): Promise<PublicWebSearchItem[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(
    `https://www.bing.com/search?q=${encodeURIComponent(query)}&count=10`,
    {
      headers: {
        "user-agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
        accept: "text/html,application/xhtml+xml",
      },
      signal: timeoutSignal(options),
    },
  );
  if (!response.ok) throw new Error(`bing ${response.status}`);
  const html = (await response.text()).slice(0, 1_500_000);
  const parsed = parseBingResults(html);
  if (parsed.length && !resultsRelevantToQuery(query, parsed)) {
    throw new Error("bing results degraded/irrelevant to query");
  }
  return parsed;
}

async function searchBrave(
  query: string,
  options: PublicWebSearchOptions,
): Promise<PublicWebSearchItem[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(
    `https://search.brave.com/search?q=${encodeURIComponent(query)}`,
    {
      headers: {
        "user-agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
        accept: "text/html,application/xhtml+xml",
      },
      signal: timeoutSignal(options),
    },
  );
  if (!response.ok) throw new Error(`brave ${response.status}`);
  const html = (await response.text()).slice(0, 1_500_000);
  return parseBraveResults(html);
}

async function searchGoogleNews(
  query: string,
  options: PublicWebSearchOptions,
): Promise<PublicWebSearchItem[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const params = hasCjk(query) ? "hl=zh-CN&gl=CN&ceid=CN:zh-Hans" : "hl=en-US&gl=US&ceid=US:en";
  const response = await fetchImpl(
    `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&${params}`,
    {
      headers: {
        "user-agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        accept: "application/rss+xml,application/xml,text/xml",
      },
      signal: timeoutSignal(options),
    },
  );
  if (!response.ok) throw new Error(`google_news ${response.status}`);
  const xml = (await response.text()).slice(0, 1_000_000);
  return parseGoogleNewsRss(xml);
}

/**
 * 零费用公网搜索：
 * - 中文查询优先 so360（防 cn.bing.com 无 Cookie 截断毒化）→ bing（带相关性校验）→ brave → google_news；
 * - 英文/非中文查询优先 bing（带相关性校验）→ so360 → brave → google_news。
 */
export async function publicWebSearch(
  query: string,
  options: PublicWebSearchOptions = {},
): Promise<PublicWebSearchResponse> {
  const trimmed = String(query ?? "").trim();
  if (!trimmed) throw new Error("检索词不能为空。");
  const chain: Array<{
    name: PublicWebSearchResponse["provider"];
    run: () => Promise<PublicWebSearchItem[]>;
  }> = [
    { name: "so360", run: () => searchSo360(trimmed, options) },
    { name: "bing", run: () => searchBing(trimmed, options) },
    { name: "brave", run: () => searchBrave(trimmed, options) },
    { name: "google_news", run: () => searchGoogleNews(trimmed, options) },
  ];
  const errors: string[] = [];
  for (const step of chain) {
    try {
      const results = await step.run();
      if (results.length) return { results: results.slice(0, 10), provider: step.name };
      errors.push(`${step.name}: empty`);
    } catch (error) {
      errors.push(String((error as Error)?.message ?? error).slice(0, 80));
    }
  }
  throw Object.assign(
    new Error(`所有公网搜索源均不可用：${errors.join("; ").slice(0, 180)}`),
    { code: "WEB_SEARCH_UNAVAILABLE" },
  );
}

/** 零费用公网抓取：复用 readExploreLink；PDF 走本地按页文本提取。 */
export async function publicWebFetch(
  url: string,
  options: PublicWebFetchOptions = {},
): Promise<PublicWebFetchResponse> {
  const target = String(url ?? "").trim();
  if (!target) throw Object.assign(new Error("缺少要抓取的 URL。"), { code: "WEB_FETCH_URL_INVALID" });
  const looksPdf = /\.pdf(?:$|[?#])/i.test(target);
  if (!looksPdf) {
    const reader = options.readLink ?? readExploreLink;
    try {
      const result = await reader({ url: target, saveImages: false });
      if (result.ok) {
        return {
          url: result.finalUrl || target,
          title: result.title || result.platform || "",
          content: result.text || "",
          status: result.httpStatus ?? 200,
          mimeType: "text/markdown",
          provider: "direct",
        };
      }
      if (result.captchaBlocked) {
        throw Object.assign(
          new Error(result.message || "页面要求人机验证（已停止访问，绝不绕过）。"),
          { code: "CAPTCHA_BLOCKED" },
        );
      }
      if (result.needsLogin) {
        throw Object.assign(new Error(result.message || "页面需要登录后才能查看。"), {
          code: "LOGIN_REQUIRED",
        });
      }
      if (result.paywall) {
        throw Object.assign(new Error(result.message || "页面需要付费/订阅才能阅读。"), {
          code: "PAYWALL",
        });
      }
      if ((result as { mimeType?: string }).mimeType === "application/pdf") {
        // 落到下面的本地 PDF 直读。
      }
    } catch (error) {
      if ((error as { code?: string })?.code) throw error;
      // readExploreLink 失败：下面用受控公网直读兜底（仍逐跳 SSRF 校验）。
    }
  }
  const bytesResponse = await fetchPublicBytes(target, {
    maxBytes: 200 * 1024 * 1024,
    timeoutMs: options.timeoutMs ?? 60_000,
    headers: {
      accept: "application/pdf,text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
      "user-agent": "ReinLab/1.0 (local research tool)",
    },
  });
  const contentType = String(bytesResponse.headers["content-type"] ?? "").toLowerCase();
  const finalUrl = bytesResponse.finalUrl || target;
  const isPdf =
    contentType.includes("application/pdf") ||
    bytesResponse.bytes.subarray(0, 5).toString("ascii") === "%PDF-";
  if (isPdf) {
    const parsed = await extractPdfPages(bytesResponse.bytes);
    const markdown = parsed.pageTexts
      .map((text, index) => `## 第 ${index + 1} 页\n\n${text}`)
      .join("\n\n");
    const titleGuess = (() => {
      try {
        const pathname = new URL(finalUrl).pathname;
        const last = pathname.split("/").filter(Boolean).at(-1) ?? "";
        return decodeURIComponent(last).replace(/\.pdf$/i, "").slice(0, 200);
      } catch {
        return "";
      }
    })();
    return {
      url: finalUrl,
      title: titleGuess || "PDF 文档",
      content: markdown,
      status: bytesResponse.status,
      mimeType: "application/pdf",
      provider: "direct",
    };
  }
  if (contentType.includes("html") || /^\s*<!doctype html/i.test(bytesResponse.bytes.subarray(0, 64).toString("utf8"))) {
    const html = bytesResponse.bytes.toString("utf8");
    return {
      url: finalUrl,
      title: extractHtmlTitle(html) || finalUrl,
      content: htmlToMarkdown(html, finalUrl),
      status: bytesResponse.status,
      mimeType: "text/html",
      provider: "direct",
    };
  }
  return {
    url: finalUrl,
    title: "",
    content: bytesResponse.bytes.toString("utf8"),
    status: bytesResponse.status,
    mimeType: contentType || "text/plain",
    provider: "direct",
  };
}
