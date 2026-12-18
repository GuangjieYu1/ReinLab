import { constants } from "node:fs";
import {
  mkdir,
  open,
  realpath,
  lstat,
  mkdtemp,
  writeFile,
  rm,
  rename,
} from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";
import type { Database } from "../db/database";
import { ApiFailure } from "../api/errors";
import { scrub } from "../ledger";
import { PaperHttp } from "./paper-http";
import type { AuthorizedCapability } from "./handler";
import type { CapabilityHandler } from "./handler";
const exec = promisify(execFile),
  MAX_PDF = 8 * 1024 * 1024;
const Work = z
  .object({
    id: z.string(),
    title: z.string().nullable().optional(),
    open_access: z.object({ is_oa: z.boolean() }).optional(),
    best_oa_location: z
      .object({
        is_oa: z.boolean(),
        pdf_url: z.string().nullable(),
        license: z.string().nullable(),
      })
      .nullable()
      .optional(),
    locations: z
      .array(
        z.object({
          is_oa: z.boolean(),
          pdf_url: z.string().nullable(),
          license: z.string().nullable().optional(),
        }),
      )
      .max(50)
      .optional(),
    abstract_inverted_index: z
      .record(z.array(z.number().int().min(0).max(200000)))
      .nullable()
      .optional(),
  })
  .passthrough();
const sha = (v: Buffer) => createHash("sha256").update(v).digest("hex");
const deny = () =>
  new ApiFailure(
    "PAPER_SCOPE_DENIED",
    403,
    "论文不属于本档案，或来源不在允许范围。"
  );
/**
 * Canonical paper handle: `W…` (OpenAlex), `arxiv:…` (version stripped, so
 * `2302.04761` and `2302.04761v1` are the same paper) or `doi:…`. A bare id or
 * DOI is normalized the same way, so a model quoting only the identifier reads.
 */
export function paperHandle(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (/^W[0-9]{1,30}$/.test(value)) return value;
  const arxiv = value
    .replace(/^arxiv:/i, "")
    .replace(/^https?:\/\/arxiv\.org\/(abs|pdf)\//i, "")
    .replace(/\.pdf$/i, "")
    .replace(/v[0-9]+$/i, "");
  if (/^[0-9]{4}\.[0-9]{4,5}$/.test(arxiv)) return "arxiv:" + arxiv;
  const doi = value.replace(/^doi:/i, "").replace(/^https?:\/\/(dx\.)?doi\.org\//i, "");
  if (/^10\.[0-9]{4,9}\/\S{1,200}$/i.test(doi)) return "doi:" + doi.toLowerCase();
  return null;
}
function paperId(raw: unknown) {
  const handle = paperHandle(raw);
  if (!handle) throw deny();
  return handle;
}
/** OpenAlex now meters anonymous traffic per IP budget; a key restores it. */
function openAlexKey() {
  return (process.env.OPENALEX_API_KEY ?? "").trim();
}
function abstract(work: z.infer<typeof Work>) {
  const words = new Map<number, string>();
  for (const [word, positions] of Object.entries(
    work.abstract_inverted_index ?? {}
  ))
    for (const i of positions) words.set(i, word);
  const text = [...words]
    .sort(([a], [b]) => a - b)
    .map(([, word]) => word)
    .join(" ");
  if (Buffer.byteLength(text) > 262144)
    throw new ApiFailure("PAPER_TOO_LARGE", 413, "论文摘要超过大小限制。");
  return text;
}
const ARXIV_API = "https://export.arxiv.org/api/query";
/** One paper as `papers.fetch` sees it, whatever upstream produced it. */
type PaperRecord = {
  bytes: Buffer | null;
  fileUrl: string;
  recordUrl: string;
  license: string | null;
  isOpenAccess: boolean;
  abstractText: string;
  viewMetadata: {
    title: string | null;
    authors: string[];
    venue: string | null;
    sizeBytes: number | null;
  };
};
const decodeXml = (value: string) =>
  value
    .replace(/<[^>]*>/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
type ArxivEntry = { id: string; title: string; summary: string; abs: string; authors: string[] };
/** arXiv answers in Atom, so the fields we need are read without an XML dependency. */
function atomEntries(xml: string): ArxivEntry[] {
  const entries: ArxivEntry[] = [];
  for (const [, body] of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const pick = (tag: string) =>
      decodeXml(body.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`))?.[1] ?? "");
    const abs = pick("id"),
      id = abs.replace(/^.*\/abs\//, "");
    if (!/^[0-9]{4}\.[0-9]{4,5}(v[0-9]+)?$/i.test(id)) continue;
    entries.push({
      id,
      abs,
      title: pick("title").slice(0, 1000),
      summary: pick("summary"),
      authors: [...body.matchAll(/<name>([\s\S]*?)<\/name>/g)]
        .map(([, name]) => decodeXml(name).slice(0, 300))
        .filter(Boolean)
        .slice(0, 50),
    });
  }
  return entries;
}
/** arXiv throttles abrupt sequences: one short retry keeps a reading session moving. */
async function arxivGet(http: PaperHttp, egress: string[], url: string, maximum: number) {
  let response = await http.get(url, egress, maximum);
  if (response.status === 429 || response.status === 503) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    response = await http.get(url, egress, maximum);
  }
  return response;
}
async function arxivPapers(
  http: PaperHttp,
  egress: string[],
  query: string,
  limit: number,
) {
  // arXiv reads `all:` as AND over terms; punctuation would be parsed as syntax,
  // and function words only narrow the result set.
  const stop = new Set(["a", "an", "the", "of", "to", "in", "on", "for", "and", "with", "is", "are", "how", "what", "why", "does", "do", "themselves", "its", "their", "we", "can", "using"]);
  const terms = query
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter((term) => term.length > 1 && !stop.has(term.toLowerCase()))
    .slice(0, 12);
  if (!terms.length) throw new ApiFailure("PAPERS_QUERY_EMPTY", 400, "检索词为空。");
  // A long question is all-AND and easily matches nothing, so the search narrows
  // from the full phrase to its head terms instead of answering "没找到" too early.
  const ladder = [...new Set([Math.min(terms.length, 8), 3, 1])]
    .filter((size) => size <= terms.length)
    .sort((a, b) => b - a);
  for (const [attempt, size] of ladder.entries()) {
    const url = new URL(ARXIV_API);
    url.searchParams.set(
      "search_query",
      terms.slice(0, size).map((term) => "all:" + term).join(" AND "),
    );
    url.searchParams.set("start", "0");
    url.searchParams.set("max_results", String(Math.min(limit, 20)));
    url.searchParams.set("sortBy", "relevance");
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 1200));
    const response = await arxivGet(http, egress, url.href, 1024 * 1024);
    if (response.status !== 200)
      throw new ApiFailure("PAPERS_UPSTREAM_STATUS", 503, `检索来源返回 ${response.status}，暂不可用。`);
    const papers = atomEntries(response.bytes.toString("utf8")).map((entry) => ({
      paperId: "arxiv:" + entry.id,
      title: entry.title,
      source: entry.abs || "https://arxiv.org/abs/" + entry.id,
      isOpenAccess: true,
    }));
    if (papers.length) return papers;
  }
  return [];
}
async function arxivRecord(
  http: PaperHttp,
  egress: string[],
  id: string,
): Promise<PaperRecord> {
  const url = new URL(ARXIV_API);
  url.searchParams.set("id_list", id);
  const response = await arxivGet(http, egress, url.href, 1024 * 1024);
  if (response.status !== 200)
    throw new ApiFailure("PAPERS_UNAVAILABLE", 503, "论文元数据暂不可用。");
  const entry = atomEntries(response.bytes.toString("utf8"))[0];
  if (!entry) throw deny();
  const fileUrl = "https://arxiv.org/pdf/" + id;
  let bytes: Buffer | null = null;
  try {
    const pdf = await arxivGet(http, egress, fileUrl, MAX_PDF);
    if (pdf.status === 200 && pdf.bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
      await pdfPages(pdf.bytes);
      bytes = pdf.bytes;
    }
  } catch (error) {
    if (error instanceof ApiFailure && error.code === "PAPERS_EGRESS_DENIED") throw error;
  }
  return {
    bytes,
    fileUrl,
    recordUrl: entry.abs || "https://arxiv.org/abs/" + id,
    // arXiv preprints carry no per-item licence URL; openness is stated, terms are not invented.
    license: null,
    isOpenAccess: true,
    abstractText: entry.summary,
    viewMetadata: {
      title: entry.title,
      authors: entry.authors,
      venue: "arXiv",
      sizeBytes: bytes?.length ?? null,
    },
  };
}
async function openAlexPapers(
  http: PaperHttp,
  egress: string[],
  query: string,
  limit: number,
) {
  const url = new URL("https://api.openalex.org/works");
  url.searchParams.set("search", query);
  url.searchParams.set("per-page", String(limit));
  // 共享额度下匿名也能查；有 key 才带上，空的 api_key 会被上游当成无效参数。
  if (openAlexKey()) url.searchParams.set("api_key", openAlexKey());
  const response = await http.get(url.href, egress, 1024 * 1024);
  if (response.status !== 200)
    throw new ApiFailure(
      "PAPERS_UPSTREAM_STATUS",
      503,
      `OpenAlex 返回 ${response.status}${response.status === 429 ? "（共享额度用尽；可改用 arXiv 或 Crossref，或稍后再试）" : ""}。`,
    );
  let body: unknown;
  try {
    body = JSON.parse(response.bytes.toString("utf8"));
  } catch {
    throw new ApiFailure("PAPERS_UPSTREAM_INVALID", 503, "检索来源返回的不是 JSON，暂不可用。");
  }
  const parsed = z.object({ results: z.array(Work).max(20) }).safeParse(body);
  if (!parsed.success) {
    const detail =
      typeof (body as { message?: unknown })?.message === "string"
        ? String((body as { message?: string }).message).slice(0, 120)
        : "缺少 results 字段";
    throw new ApiFailure("PAPERS_UPSTREAM_INVALID", 503, `检索来源返回异常：${detail}`);
  }
  return parsed.data.results.map((work) => ({
    paperId: paperId(work.id.split("/").at(-1)),
    title: work.title ?? "",
    source: work.id,
    isOpenAccess: work.open_access?.is_oa === true,
  }));
}
async function openAlexRecord(
  http: PaperHttp,
  egress: string[],
  id: string,
): Promise<PaperRecord> {
  const url = new URL("https://api.openalex.org/works/" + id);
  if (openAlexKey()) url.searchParams.set("api_key", openAlexKey());
  const response = await http.get(url.href, egress, 1024 * 1024);
  if (response.status !== 200)
    throw new ApiFailure("PAPERS_UNAVAILABLE", 503, "论文元数据暂不可用。");
  const work = Work.parse(JSON.parse(response.bytes.toString("utf8")));
  if (work.id !== "https://openalex.org/" + id) throw deny();
  // `best_oa_location` is not always downloadable: OpenAlex may point it at a
  // non-OA record while another listed location has the arXiv PDF. Prefer the
  // first location that is openly available with a PDF, then fall back.
  const location =
    (work.locations ?? []).find((entry) => entry.is_oa && entry.pdf_url) ?? work.best_oa_location;
  let bytes: Buffer | null = null;
  const abstractText = abstract(work);
  // A licensed re-use statement is recorded when the source states one, but it
  // is not a precondition for reading an openly available PDF: a missing
  // license is stored as null instead of silently downgrading to abstract-only.
  if (work.open_access?.is_oa && location?.is_oa && location.pdf_url) {
    try {
      const pdf = await http.get(location.pdf_url, egress, MAX_PDF);
      if (pdf.status === 200 && pdf.bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
        await pdfPages(pdf.bytes);
        bytes = pdf.bytes;
      }
    } catch (error) {
      if (error instanceof ApiFailure && error.code === "PAPERS_EGRESS_DENIED") throw error;
    }
  }
  const rawWork = work as Record<string, any>;
  return {
    bytes,
    fileUrl: location?.pdf_url ?? work.id,
    recordUrl: work.id,
    license: location?.license ?? null,
    isOpenAccess: work.open_access?.is_oa === true,
    abstractText,
    viewMetadata: {
      title: typeof work.title === "string" ? work.title.slice(0, 1000) : null,
      authors: Array.isArray(rawWork.authorships)
        ? rawWork.authorships.slice(0, 50).flatMap((a: any) =>
            typeof a?.author?.display_name === "string"
              ? [a.author.display_name.slice(0, 300)]
              : [],
          )
        : [],
      venue:
        typeof rawWork.primary_location?.source?.display_name === "string"
          ? rawWork.primary_location.source.display_name.slice(0, 500)
          : null,
      sizeBytes: bytes?.length ?? null,
    },
  };
}
const CROSSREF_API = "https://api.crossref.org/works";
const UNPAYWALL_API = "https://api.unpaywall.org/v2/";
/** Unpaywall asks for a contact address; it is a courtesy field, not a credential. */
const unpaywallEmail = () =>
  (process.env.REINLAB_UNPAYWALL_EMAIL ?? "research@reinlab.app").trim();
const stripTags = (value: string) =>
  decodeXml(value.replace(/<[^>]*>/g, " ")).slice(0, 262144);
export type PaperSearchCandidate = {
  paperId: string;
  title: string;
  source: string;
  isOpenAccess: boolean;
};
type Candidate = PaperSearchCandidate;

const SEARCH_SOURCES = ["arxiv", "openalex", "crossref"] as const;
/** Crossref keeps metadata only: a candidate there is readable as abstract text. */
async function crossrefPapers(
  http: PaperHttp,
  egress: string[],
  query: string,
  limit: number,
): Promise<Candidate[]> {
  const url = new URL(CROSSREF_API);
  url.searchParams.set("query", query);
  url.searchParams.set("rows", String(Math.min(limit, 20)));
  url.searchParams.set("select", "DOI,title,author,container-title,issued,abstract");
  url.searchParams.set("mailto", unpaywallEmail());
  const response = await http.get(url.href, egress, 1024 * 1024);
  if (response.status !== 200)
    throw new ApiFailure(
      "PAPERS_UPSTREAM_STATUS",
      503,
      `Crossref 返回 ${response.status}${response.status === 429 ? "（被限流，稍后或换 arXiv / OpenAlex）" : ""}。`,
    );
  const body = JSON.parse(response.bytes.toString("utf8")) as {
    message?: { items?: Array<Record<string, any>> };
  };
  return (body.message?.items ?? []).flatMap((item) => {
    const doi = typeof item.DOI === "string" ? item.DOI : "";
    if (!doi) return [];
    const title = Array.isArray(item.title) ? String(item.title[0] ?? "") : "";
    return [
      {
        paperId: "doi:" + doi.toLowerCase(),
        title: title.slice(0, 1000),
        source: "https://doi.org/" + doi,
        isOpenAccess: false,
      },
    ];
  });
}

/** Crossref metadata plus the first openly licensed PDF Unpaywall can find. */
async function crossrefRecord(
  http: PaperHttp,
  egress: string[],
  doi: string,
): Promise<PaperRecord> {
  const url = new URL(CROSSREF_API + "/" + encodeURIComponent(doi));
  const response = await http.get(url.href, egress, 1024 * 1024);
  if (response.status !== 200)
    throw new ApiFailure("PAPERS_UNAVAILABLE", 503, `Crossref 返回 ${response.status}。`);
  const message = (JSON.parse(response.bytes.toString("utf8")) as { message?: Record<string, any> })
    .message ?? {};
  const title = Array.isArray(message.title) ? String(message.title[0] ?? "") : "";
  const authors = Array.isArray(message.author)
    ? message.author
        .slice(0, 50)
        .flatMap((author: any) => {
          const name = [author?.given, author?.family].filter((part) => typeof part === "string" && part).join(" ");
          return name ? [name.slice(0, 300)] : [];
        })
    : [];
  const venue = Array.isArray(message["container-title"])
    ? String(message["container-title"][0] ?? "")
    : "";
  const metadataUrl = "https://doi.org/" + doi;
  const abstractText = typeof message.abstract === "string" ? stripTags(message.abstract) : "";
  let bytes: Buffer | null = null,
    fileUrl = metadataUrl,
    license: string | null = null,
    isOpenAccess = false;
  try {
    const unpaywall = await http.get(
      UNPAYWALL_API + encodeURIComponent(doi) + "?email=" + encodeURIComponent(unpaywallEmail()),
      egress,
      1024 * 1024,
    );
    if (unpaywall.status === 200) {
      const found = JSON.parse(unpaywall.bytes.toString("utf8")) as {
        is_oa?: boolean;
        best_oa_location?: { url_for_pdf?: string | null; license?: string | null } | null;
        oa_locations?: Array<{ url_for_pdf?: string | null; license?: string | null }>;
      };
      const location =
        [found.best_oa_location, ...(found.oa_locations ?? [])].find(
          (entry) => entry && typeof entry.url_for_pdf === "string" && entry.url_for_pdf,
        ) ?? undefined;
      if (found.is_oa === true && location?.url_for_pdf) {
        isOpenAccess = true;
        license = location.license ?? null;
        const pdf = await http.get(location.url_for_pdf, egress, MAX_PDF);
        if (pdf.status === 200 && pdf.bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
          await pdfPages(pdf.bytes);
          bytes = pdf.bytes;
          fileUrl = location.url_for_pdf;
        }
      }
    }
  } catch (error) {
    if (error instanceof ApiFailure && error.code === "PAPERS_EGRESS_DENIED") throw error;
  }
  return {
    bytes,
    fileUrl,
    recordUrl: metadataUrl,
    license,
    isOpenAccess,
    abstractText:
      abstractText ||
      (bytes ? "" : "Crossref 没有这篇的摘要；拿到的是书目信息，正文需要另外下载。"),
    viewMetadata: {
      title: title.slice(0, 1000) || null,
      authors,
      venue: venue.slice(0, 500) || null,
      sizeBytes: bytes?.length ?? null,
    },
  };
}

/** One source's failure is data for the model, not a reason to fail the call. */
const describeFailure = (error: unknown) => ({
  code: error instanceof ApiFailure ? error.code : "PAPERS_UPSTREAM_ERROR",
  message: String((error as Error)?.message ?? error).slice(0, 300),
});
/** 同一查询在 60 秒内只打一次上游：连续追问时不会被自己打成 429。 */
export type PaperSearchCache = Map<string, { at: number; papers: Candidate[] }>;
type SearchCache = PaperSearchCache;
const SEARCH_CACHE_MS = 60_000;
/** 限流/超时/连不上值得再试一次；参数或来源错了不重试。 */
const TRANSIENT = new Set([
  "PAPERS_UPSTREAM_STATUS",
  "PAPERS_UNAVAILABLE",
  "PAPERS_TIMEOUT",
]);
async function withRetry<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof ApiFailure) || !TRANSIENT.has(error.code)) throw error;
    await new Promise((resolve) => setTimeout(resolve, 900));
    return run();
  }
}
async function searchSource(
  http: PaperHttp,
  egress: string[],
  source: string,
  query: string,
  limit: number,
  searchCache: SearchCache,
): Promise<{ source: string; papers: Candidate[] }> {
  if (!(SEARCH_SOURCES as readonly string[]).includes(source))
    throw new ApiFailure(
      "PAPERS_SOURCE_UNKNOWN",
      400,
      `不认识的来源 ${source}；可用 arxiv、openalex、crossref。`,
    );
  const key = `${source}|${limit}|${query.trim().toLowerCase()}`,
    cached = searchCache.get(key);
  if (cached && Date.now() - cached.at < SEARCH_CACHE_MS)
    return { source, papers: cached.papers };
  const papers = await withRetry(async () => {
    if (source === "arxiv") return arxivPapers(http, egress, query, limit);
    if (source === "crossref") return crossrefPapers(http, egress, query, limit);
    return openAlexPapers(http, egress, query, limit);
  });
  searchCache.set(key, { at: Date.now(), papers });
  return { source, papers };
}
export type PaperSearchSourceStatus = {
  source: string;
  ok: boolean;
  count: number;
  error?: { code: string; message: string };
};

export type PaperSearchResult = {
  papers: PaperSearchCandidate[];
  sources: PaperSearchSourceStatus[];
};

export type PaperSearchInput = {
  query: string;
  limit?: number;
  source?: string;
};

export type PaperSearchOptions = {
  http?: PaperHttp;
  cache?: PaperSearchCache;
  egress?: string[];
};

const defaultPaperSearchCache: PaperSearchCache = new Map();

/**
 * 只读论文检索辅助：复用 papers.search 的 arxiv / OpenAlex / Crossref 通道、去重与错误语义。
 * SensingBus.paperSearch 直接调用这里，不触碰 paperHandle 审批与下载接口。
 */
export async function searchPapers(
  input: PaperSearchInput,
  options: PaperSearchOptions = {},
): Promise<PaperSearchResult> {
  const http = options.http ?? new PaperHttp();
  const egress = options.egress ?? [];
  const searchCache = options.cache ?? defaultPaperSearchCache;
  const query = String(input.query ?? "");
  const limit = Number(input.limit ?? 10);
  const requested =
    typeof input.source === "string" ? input.source.trim().toLowerCase() : "";
  const sources =
    requested && requested !== "auto" ? [requested] : [...SEARCH_SOURCES];
  const results = await Promise.all(
    sources.map(async (source) => {
      try {
        return {
          ...(await searchSource(http, egress, source, query, limit, searchCache)),
          ok: true as const,
        };
      } catch (error) {
        return {
          source,
          papers: [] as Candidate[],
          ok: false as const,
          error: describeFailure(error),
        };
      }
    }),
  );
  const seen = new Set<string>();
  const papers = results
    .flatMap((result) => result.papers)
    .filter((candidate) => {
      if (!candidate.paperId || seen.has(candidate.paperId)) return false;
      seen.add(candidate.paperId);
      return true;
    })
    .slice(0, Math.min(limit, 20));
  const statuses: PaperSearchSourceStatus[] = results.map(
    ({ source, ok, papers: found, ...rest }) => ({
      source,
      ok,
      count: found.length,
      ...(rest.error ? { error: rest.error } : {}),
    }),
  );
  if (!papers.length && results.every((entry) => !entry.ok))
    throw new ApiFailure(
      "PAPERS_UNAVAILABLE",
      503,
      `所有来源都失败了：${results
        .map((entry) => `${entry.source}=${entry.error?.code}`)
        .join("，")}`,
    );
  return { papers, sources: statuses };
}

/** 绑定一个独立检索缓存的只读检索器（供 Bus 长生命周期复用）。 */
export function createPaperSearch(options: PaperSearchOptions = {}) {
  const http = options.http ?? new PaperHttp();
  const cache = options.cache ?? new Map() as PaperSearchCache;
  return (input: PaperSearchInput) =>
    searchPapers(input, { ...options, http, cache });
}

export async function pdfPages(bytes: Buffer): Promise<string[]> {
  if (
    bytes.length > MAX_PDF ||
    !bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))
  )
    throw new ApiFailure("PAPER_PDF_INVALID", 400, "全文不是有效的有界 PDF。");
  const dir = await mkdtemp(path.join(tmpdir(), "reinlab-paper-text-"));
  try {
    const file = path.join(dir, "source.pdf");
    await writeFile(file, bytes, { mode: 0o600 });
    const { stdout } = await exec(
      "pdftotext",
      ["-q", "-layout", "-enc", "UTF-8", file, "-"],
      {
        encoding: "utf8",
        timeout: 15000,
        maxBuffer: 8 * 1024 * 1024,
        env: { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin" },
      }
    );
    const pages = stdout.split("\f");
    if (pages.at(-1) === "") pages.pop();
    if (!pages.length || pages.length > 1000) throw new Error();
    return pages.map((p) => p.trim());
  } catch {
    throw new ApiFailure(
      "PAPER_TEXT_UNAVAILABLE",
      503,
      "PDF 文本层暂无法解析。"
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
export type PaperDeposit = (
  context: AuthorizedCapability,
  assetId: string,
  bytes: Buffer | null,
  metadata: Record<string, unknown>
) => Promise<void>;
export function paperHandlers(
  db: Database,
  cacheRoot: string,
  deposit: PaperDeposit,
  http = new PaperHttp()
): Record<string, CapabilityHandler> {
  const cache = async (bytes: Buffer) => {
    await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
    if (
      (await realpath(cacheRoot)) !== cacheRoot ||
      (await lstat(cacheRoot)).mode & 0o077
    )
      throw deny();
    const name = sha(bytes),
      file = path.join(cacheRoot, name + ".pdf");
    let existing;
    try {
      existing = await open(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      );
      const st = await existing.stat();
      if (!st.isFile() || st.nlink !== 1 || st.size > MAX_PDF) throw deny();
      if (sha(await existing.readFile()) === name) return name;
      // A truncated old cache is repaired only from the newly validated public PDF.
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    } finally {
      await existing?.close();
    }
    const temporary = path.join(cacheRoot, "." + randomUUID() + ".pending");
    try {
      const h = await open(temporary, "wx", 0o600);
      try {
        await h.writeFile(bytes);
        await h.sync();
      } finally {
        await h.close();
      }
      await rename(temporary, file);
      const directory = await open(
        cacheRoot,
        constants.O_RDONLY | constants.O_DIRECTORY
      );
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    } finally {
      await rm(temporary, { force: true });
    }
    return name;
  };
  // 缓存跟着这组 handler 走：换一个 handler（测试或换源）不会串结果。
  const searchCache: SearchCache = new Map();
  const handlers: Record<string, CapabilityHandler> = {};
  handlers["papers.search"] = async (context, args) => {
    const egress = context.catalog.capabilities["papers.search"].egress;
    const requested =
      typeof args.source === "string" ? args.source.trim().toLowerCase() : "";
    return searchPapers(
      {
        query: String(args.query),
        limit: Number(args.limit ?? 10),
        ...(requested ? { source: requested } : {}),
      },
      { http, cache: searchCache, egress },
    );
  };
  handlers["papers.fetch"] = async (context, args) => {
    const id = paperId(args.paperId),
      cap = context.catalog.capabilities["papers.fetch"],
      record = id.startsWith("arxiv:")
        ? await arxivRecord(http, cap.egress, id.slice("arxiv:".length))
        : id.startsWith("doi:")
          ? await crossrefRecord(http, cap.egress, id.slice("doi:".length))
          : await openAlexRecord(http, cap.egress, id),
      assetId = randomUUID(),
      digest = record.bytes ? await cache(record.bytes) : null,
      status = record.bytes ? "full_text" : "abstract_only",
      source = record.bytes ? record.fileUrl : record.recordUrl,
      metadata = {
        paperId: id,
        source,
        license: record.license,
        isOpenAccess: record.isOpenAccess,
        status,
        abstract: record.abstractText,
        sha256: digest,
      };
    // The shared server never receives a user's volume. Only the control-plane port deposits files.
    await deposit(context, assetId, record.bytes, {
      ...metadata,
      ...(scrub(record.viewMetadata) as object),
    });
    const file = "papers/" + assetId + (record.bytes ? ".pdf" : ".json");
    await db.withAccount(context.claims.account, (c) =>
      c.query(
        "insert into paper_asset(id,account_id,dossier_id,run_id,paper_id,source,license,status,is_open_access,sha256,path,abstract,view_metadata) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)",
        [
          assetId,
          context.claims.account,
          context.claims.dossier,
          context.claims.run,
          id,
          source,
          record.license,
          status,
          metadata.isOpenAccess,
          digest,
          file,
          record.abstractText,
          JSON.stringify(scrub(record.viewMetadata)),
        ]
      )
    );
    return {
      assetId,
      status,
      source,
      license: record.license,
      isOpenAccess: metadata.isOpenAccess,
      path: file,
    };
  };
  handlers["papers.pages"] = async (context, args) => {
    if (!z.string().uuid().safeParse(args.assetId).success)
      throw new ApiFailure("PAPER_ASSET_ID_INVALID", 400,
        "读页需要已入档论文的资产 ID，不能使用文件路径、DOI 或 arXiv 编号。请使用下载或登记返回的 assetId；本地 PDF 可先通过 papers_register 登记。");
    const asset = await db.withAccount(
      context.claims.account,
      async (c) =>
        (
          await c.query(
            "select * from paper_asset where id=$1 and dossier_id=$2",
            [args.assetId, context.claims.dossier]
          )
        ).rows[0]
    );
    if (!asset) throw deny();
    if (asset.status !== "full_text")
      return { assetId: asset.id, status: "abstract_only", pages: [] };
    const root = await realpath(cacheRoot);
    if (root !== cacheRoot || !/^([a-f0-9]{64})$/.test(asset.sha256))
      throw deny();
    const h = await open(
      path.join(root, asset.sha256 + ".pdf"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    let bytes: Buffer;
    try {
      const s = await h.stat();
      if (!s.isFile() || s.nlink !== 1 || s.size > MAX_PDF) throw deny();
      bytes = await h.readFile();
    } finally {
      await h.close();
    }
    if (sha(bytes) !== asset.sha256) throw deny();
    const all = await pdfPages(bytes);
    const requested = z
      .array(z.number().int().positive())
      .min(1)
      .max(20)
      .parse(args.pages);
    if (requested.some((p) => p > all.length))
      throw new ApiFailure("PAPER_PAGE_INVALID", 400, "页码超出原始 PDF。");
    return {
      assetId: asset.id,
      status: "full_text",
      pages: requested.map((page) => ({
        page,
        anchor: "paper:" + asset.id + "#page=" + page,
        text: all[page - 1],
      })),
    };
  };
  return handlers;
}
