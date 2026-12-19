/**
 * 宿主机统一只读 Sensing Bus + 探索守卫（54-swarm-v2-core §3）。
 *
 * 所有只读能力先经 swarm_receipt 记回执，先落 CAS 再返回；member/session/route
 * 身份只来自外层已鉴权上下文，绝不信任模型参数自报。网页 search/fetch 复用
 * web-tools-proxy 的共用核心（同一 Provider 通道、费率、限流、留档与软刹车）。
 */
import { createHash, randomUUID } from "node:crypto";
import type { DocHandle, LngLat } from "@reinlab/contracts";
import { ApiFailure } from "../api/errors";
import type { WebToolsCore } from "../model/web-tools-proxy";
import { SOFT_WATERMARK_ALLOWED_OPS } from "../model/web-tools-proxy";
import {
  createPaperSearch,
  searchPapers,
  type PaperSearchCache,
  type PaperSearchCandidate,
  type PaperSearchInput,
  type PaperSearchOptions,
  type PaperSearchSourceStatus,
} from "../mcp/papers";
import {
  grepDocument,
  normalizeUrl,
  readDocumentAsset,
  readDocumentSection,
  storeDocument,
  toDocHandle,
  type DocumentDatabase,
  type DocumentSectionSlice,
  type GrepResult,
  type StoredDocument,
} from "./documents";
import {
  detectRealChromeCdp,
  readExploreLink,
  searchSocialPosts,
  type ReadLinkResult,
  type SocialSearchResult,
} from "./links";
import {
  drivingRoute,
  multiStopRoute,
  providerFor,
  searchPlaces,
  transitRoute,
  walkingRoute,
  type SensedMultiStopRoute,
  type SensedPlaceHit,
  type SensedRouteResult,
} from "./geo";
import {
  fetchStopWeather,
  type SensedWeatherResult,
  type WeatherTransport,
} from "./weather";
import {
  extractPdfPages,
  GLOBAL_TARGET_KEY,
  PREFLIGHT_RULE_VERSION,
  preflightNeedsNetwork,
  resolveProbe,
  runPreflight,
  type PreflightCandidate,
  type PreflightDeps,
  type PreflightKind,
  type PreflightRequest,
  type PreflightResult,
} from "./preflight";

export const DEFAULT_DOMAIN_READ_LIMIT = 32;
export const STRUCTURED_API_DOMAIN_READ_LIMIT = 120;
export const VERIFIER_RESERVED_READS = 8;
export const SOURCED_DEEP_LINK_RESERVED_READS = 4;
const STRUCTURED_API_DOMAINS = new Set([
  "restapi.amap.com",
  "api.openrouteservice.org",
  "nominatim.openstreetmap.org",
  "api.open-meteo.com",
  // 搜索与多仓库/学术开放课/视频平台：单次深研会在同一宿主下查几十个不同课程、仓库或检索词
  "web_search",
  "public-search",
  "api.tavily.com",
  "google.serper.dev",
  "api.github.com",
  "github.com",
  "raw.githubusercontent.com",
  "www.youtube.com",
  "youtube.com",
  "youtu.be",
  "www.xiaohongshu.com",
  "xiaohongshu.com",
  "xhslink.com",
  "www.bilibili.com",
  "bilibili.com",
  "api.bilibili.com",
  "search.bilibili.com",
  "m.bilibili.com",
  "ocw.mit.edu",
  "oyc.yale.edu",
  "arxiv.org",
  "export.arxiv.org",
  "openstax.org",
  "assets.openstax.org",
  "web.stanford.edu",
  "see.stanford.edu",
  "cs229.stanford.edu",
  "quantecon.org",
  "python.quantecon.org",
  "intro.quantecon.org",
  "www.coursera.org",
  "www.sec.gov",
  "fred.stlouisfed.org",
]);

export type GuardReasonCode =
  | "duplicate_query"
  | "domain_limit"
  | "soft_watermark"
  | "provider_unavailable"
  | "login_required"
  | null;

/** 回执附带的探索守卫摘要（只含实际计数，不暴露兄弟路线活动）。 */
export type GuardReport = {
  hits: number;
  limit: number;
  duplicate: boolean;
  zeroGainStreak: number;
  remaining: number;
  reasonCode: GuardReasonCode;
};

export type SensingContext = {
  account: string;
  dossier: string;
  run: string;
  member: string;
  sessionId?: string | null;
  taskId?: string | null;
  routeId?: string | null;
  role: string;
};

export type SoftWatermarkDecision = {
  reached: boolean;
  code?: string;
  message?: string;
  remaining?: Record<string, unknown>;
};

export type SoftWatermarkCheck = (input: {
  account: string;
  dossier: string;
  run: string;
  operation?: "search" | "fetch" | "submit_fetch";
  url?: string;
}) =>
  | Promise<SoftWatermarkDecision | boolean>
  | SoftWatermarkDecision
  | boolean;

export type SensingBusDeps = {
  database: DocumentDatabase;
  web: WebToolsCore;
  now?: () => number;
  domainReadLimit?: number;
  verifierReservedReads?: number;
  deepLinkReservedReads?: number;
  /** 软水位策略：reached 时只允许重复命中/缓存精读/本地字节元数据。 */
  softWatermark?: SoftWatermarkCheck;
  preflight?: Omit<PreflightDeps, "database"> & { database?: DocumentDatabase };
  readLink?: typeof readExploreLink;
  /** 本机 Chrome CDP 是否在线（默认探测真实 Chrome；测试可注入）。 */
  detectChromeCdp?: () => Promise<boolean>;
  searchSocial?: typeof searchSocialPosts;
  paperSearch?: (input: PaperSearchInput) => Promise<{
    papers: PaperSearchCandidate[];
    sources: PaperSearchSourceStatus[];
  }>;
  geo?: {
    searchPlaces?: typeof searchPlaces;
    walkingRoute?: typeof walkingRoute;
    drivingRoute?: typeof drivingRoute;
    transitRoute?: typeof transitRoute;
    multiStopRoute?: typeof multiStopRoute;
  };
  weather?: typeof fetchStopWeather;
};

export type BusCandidate = {
  id: string;
  kind: string;
  url?: string;
  title?: string;
  [key: string]: unknown;
};

export type WebSearchInput = {
  query: string;
  /** 可带平台/来源/日期/位置等原始字段；规范化后计重复。 */
  extra?: Record<string, unknown>;
  parentReceiptId?: string;
  sourceReceiptId?: string;
};

export type WebSearchResult = {
  receiptId: string;
  results: any[];
  candidates: BusCandidate[];
  duplicate: boolean;
  guard: GuardReport;
};

export type WebFetchInput = {
  url: string;
  readProfile?: string;
  parentReceiptId?: string;
  sourceReceiptId?: string;
  /** 宿主在提交阶段替模型自动补抓未缓存来源，绕开新搜索限制但仍受总预算与出网安全约束。 */
  submitBackfill?: boolean;
};

export type ReadLinkInput = WebFetchInput & {
  saveImages?: boolean;
  maxImages?: number;
  browserProfileDir?: string;
};

export type DocResult = DocHandle & {
  docId: string;
  excerpt?: string;
  receiptId: string;
  cached: boolean;
  duplicate: boolean;
  guard: GuardReport;
};

export type SectionInput = {
  docId: string;
  sectionId?: string;
  offset?: number;
  limit?: number;
  cursor?: string;
  parentReceiptId?: string;
  probeId?: string;
  sidecar?: string;
};

export type SectionResult = DocumentSectionSlice & {
  receiptId: string;
  guard: GuardReport;
  probeId?: string;
  sidecar?: string;
  locator?: Record<string, unknown>;
};

export type GrepInput = {
  docId: string;
  query: string;
  regex?: boolean;
  limit?: number;
  context?: number;
  caseSensitive?: boolean;
  parentReceiptId?: string;
};

export type GrepDocResult = GrepResult & {
  receiptId: string;
  guard: GuardReport;
};

export type SocialSearchInput = {
  platform: string;
  query: string;
  limit?: number;
  parentReceiptId?: string;
  sourceReceiptId?: string;
};

export type SocialSearchBusResult = SocialSearchResult & {
  receiptId: string;
  duplicate: boolean;
  guard: GuardReport;
};

export type PaperSearchBusInput = {
  query: string;
  limit?: number;
  source?: string;
  parentReceiptId?: string;
  sourceReceiptId?: string;
};

export type PaperSearchBusResult = {
  receiptId: string;
  papers: PaperSearchCandidate[];
  sources: PaperSearchSourceStatus[];
  duplicate: boolean;
  guard: GuardReport;
};

export type GeoPlacesInput = {
  q: string;
  near?: LngLat | null;
  provider?: string;
  timezone?: string | null;
  limit?: number;
  targetKey?: string;
  targetId?: string;
  parentReceiptId?: string;
  sourceReceiptId?: string;
};

export type GeoPlacesResult = {
  receiptId: string;
  results: SensedPlaceHit[];
  candidates: BusCandidate[];
  duplicate: boolean;
  guard: GuardReport;
};

export type GeoRouteInput =
  | {
      kind?: "single";
      mode: "walking" | "driving" | "transit";
      from: LngLat;
      to: LngLat;
      waypoints?: LngLat[];
      city?: string;
      provider?: string;
      timezone?: string | null;
      targetKey?: string;
      parentReceiptId?: string;
      sourceReceiptId?: string;
    }
  | {
      kind?: "multi";
      points: { name: string; at: LngLat }[];
      mode?: "auto" | "walking" | "driving" | "transit";
      city?: string;
      timezone?: string | null;
      targetKey?: string;
      parentReceiptId?: string;
      sourceReceiptId?: string;
    };

export type GeoRouteResult = {
  receiptId: string;
  result: SensedRouteResult | SensedMultiStopRoute;
  duplicate: boolean;
  guard: GuardReport;
};

export type WeatherBusInput = {
  at: LngLat;
  timezone: string;
  window?: { start: string; end: string } | null;
  day: string;
  targetKey?: string;
  parentReceiptId?: string;
  sourceReceiptId?: string;
  transport?: WeatherTransport;
  now?: Date;
  timeoutMs?: number;
};

export type WeatherBusResult = {
  receiptId: string;
  result: SensedWeatherResult;
  duplicate: boolean;
  guard: GuardReport;
};

export type ProbeAssetInput = {
  kind: PreflightKind;
  targetKey?: string | null;
  requirementId?: string;
  dimensionId?: string;
  ruleVersion?: string;
  fieldPath?: string;
  url?: string;
  docId?: string;
  sourceUrl?: string;
  bytes?: Buffer;
  allowNetwork?: boolean;
  minWidth?: number;
  minHeight?: number;
  maxBytes?: number;
  maxAspectRatio?: number;
  minChars?: number;
  maxCount?: number;
  requireCaptions?: boolean;
  language?: string;
  tag?: string;
  pageUrl?: string;
  pageTitle?: string;
  author?: string;
  platform?: string;
  httpStatus?: number;
  mimeType?: string;
  placeReceiptId?: string;
  geoReceiptId?: string;
  poiId?: string | null;
  poiIndex?: number;
  targetName?: string;
  query?: string;
  targetId?: string;
  claimedAt?: unknown;
  coordinates?: unknown;
  at?: unknown;
  wgs84?: unknown;
  rawAt?: unknown;
  bounds?: unknown;
  sourceReceiptId?: string;
  parentReceiptId?: string;
  [key: string]: unknown;
};

export type ProbeAssetResult = PreflightResult & {
  guard: GuardReport;
  docId?: string;
};

// ── 模块级守卫状态（单控制面进程内原子计数） ─────────────────────

type DomainState = { base: number; verifier: number; deepLink: number };
type RouteState = { hits: number; zeroGainStreak: number };

const domainUsage = new Map<string, DomainState>();
const routeUsage = new Map<string, RouteState>();
const seenEvidence = new Map<string, Set<string>>();
const inflightFetches = new Map<string, Promise<{ handle: DocHandle; docId: string; markdown?: string }>>();

const sha256Hex = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");

function redactSignedUrl(raw: string): string {
  try {
    const url = new URL(raw);
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:x-amz-|x-goog-|sig$|signature$|token$|access_token$|auth$|expires$|policy$|key-pair-id$|signed$)/i.test(key))
        url.searchParams.delete(key);
    }
    return url.href;
  } catch {
    return raw;
  }
}

function safeNormalizeUrl(raw: unknown): string {
  if (typeof raw !== "string") return "";
  try {
    return normalizeUrl(raw);
  } catch {
    return raw.trim();
  }
}

function normalizeQueryText(raw: unknown): string {
  return String(raw ?? "")
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`)
    .join(",")}}`;
}

function hostOfUrl(raw: string): string {
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function domainOfSearchPlatform(platform: string): string {
  const key = platform.trim().toLowerCase();
  const map: Record<string, string> = {
    xiaohongshu: "xiaohongshu.com",
    xhs: "xiaohongshu.com",
    rednote: "xiaohongshu.com",
    "小红书": "xiaohongshu.com",
    bilibili: "bilibili.com",
    bili: "bilibili.com",
    "b站": "bilibili.com",
    zhihu: "zhihu.com",
    "知乎": "zhihu.com",
    ctrip: "ctrip.com",
    "携程": "ctrip.com",
    twitter: "x.com",
    x: "x.com",
    reddit: "reddit.com",
    instagram: "instagram.com",
    ins: "instagram.com",
  };
  return map[key] ?? (key || "social");
}

function paperSourceDomain(source: string): string {
  if (source === "arxiv") return "arxiv.org";
  if (source === "openalex") return "api.openalex.org";
  if (source === "crossref") return "api.crossref.org";
  return source || "papers";
}

function asRecord(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, any>)
    : {};
}

function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/**
 * 被拦空壳文档判定（54c §2）：标题是登录/验证页、pageType=paywall，
 * 或 finalUrl 命中登录/验证跳转特征时，readLink 不应直接拿缓存短路。
 */
export function isBlockedShellDocument(doc: {
  title?: string | null;
  pageType?: string | null;
  finalUrl?: string | null;
}): boolean {
  const title = String(doc.title ?? "").trim();
  if (/CAPTCHA|安全验证|请登录|登录/i.test(title)) return true;
  if (String(doc.pageType ?? "") === "paywall") return true;
  const finalUrl = String(doc.finalUrl ?? "");
  if (/login|clogin|signin|passport|captcha|verify|hip\.ke\.com/i.test(finalUrl)) return true;
  return false;
}

function mapStoredDocument(row: any): StoredDocument {
  const observedAt = row.observed_at ? new Date(row.observed_at).toISOString() : new Date().toISOString();
  const createdAt = row.created_at ? new Date(row.created_at).toISOString() : observedAt;
  return {
    accountId: String(row.account_id),
    runId: String(row.run_id),
    docId: String(row.doc_id),
    id: String(row.doc_id),
    urlKey: String(row.url_key),
    readProfile: String(row.read_profile ?? "default"),
    observedAt,
    finalUrl: String(row.final_url),
    pageType: row.page_type as StoredDocument["pageType"],
    chain: Array.isArray(row.chain) ? row.chain : [],
    toc: Array.isArray(row.toc) ? row.toc : [],
    candidates: Array.isArray(row.candidates) ? row.candidates : [],
    bodyHash: row.body_hash ?? null,
    assetHash: row.asset_hash ?? null,
    storageKey: row.storage_key ?? null,
    title: String(row.title ?? ""),
    httpStatus:
      row.http_status === null || row.http_status === undefined ? null : Number(row.http_status),
    mimeType: row.mime_type ?? null,
    createdAt,
  };
}

function extractMarkdownCandidates(markdown: string, baseUrl: string): Array<{ id: string; kind: string; url: string; title?: string }> {
  const out: Array<{ id: string; kind: string; url: string; title?: string }> = [];
  const seen = new Set<string>();
  const push = (raw: string, kind: string) => {
    const value = raw.trim().replace(/[.,;:!?]+$/, "");
    if (!/^https?:\/\//i.test(value)) return;
    let normalized = value;
    try {
      normalized = normalizeUrl(value);
    } catch {
      // keep raw
    }
    if (seen.has(normalized) || normalized === safeNormalizeUrl(baseUrl)) return;
    seen.add(normalized);
    if (out.length >= 60) return;
    out.push({ id: `${kind}-${out.length + 1}`, kind, url: normalized });
  };
  for (const match of markdown.matchAll(/!\[[^\]]*\]\((https?:\/\/[^)\s]+)/g)) push(match[1] ?? "", "image");
  for (const match of markdown.matchAll(/\[[^\]]*\]\((https?:\/\/[^)\s]+)/g)) push(match[1] ?? "", "link");
  for (const match of markdown.matchAll(/https?:\/\/[^\s)"'<>\\]+/g)) push(match[0] ?? "", "link");
  return out;
}

function candidateUrlListFromPayload(payload: any): string[] {
  const out: string[] = [];
  if (Array.isArray(payload?.results)) {
    for (const item of payload.results) {
      const url = String(item?.url ?? item?.link ?? "");
      if (/^https?:\/\//i.test(url)) out.push(url);
    }
  }
  for (const key of ["citations", "references", "images", "links", "urls"]) {
    if (Array.isArray(payload?.[key])) {
      for (const item of payload[key]) {
        const url = typeof item === "string" ? item : String(item?.url ?? item?.link ?? "");
        if (/^https?:\/\//i.test(url)) out.push(url);
      }
    }
  }
  return out;
}

function dedupeCandidates(entries: Array<{ url: string; title?: string; kind?: string; id?: string; [key: string]: unknown }>): Array<BusCandidate & { url: string }> {
  const seen = new Set<string>();
  const out: Array<BusCandidate & { url: string }> = [];
  for (const entry of entries) {
    const norm = safeNormalizeUrl(entry.url);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push({
      id: typeof entry.id === "string" && entry.id ? entry.id : `candidate-${out.length + 1}`,
      kind: typeof entry.kind === "string" && entry.kind ? entry.kind : "link",
      url: norm,
      ...(typeof entry.title === "string" && entry.title ? { title: entry.title } : {}),
      ...Object.fromEntries(
        Object.entries(entry).filter(([key]) => !["id", "kind", "url", "title"].includes(key)),
      ),
    });
  }
  return out;
}

function apiStatusOf(status: number): 400 | 401 | 402 | 403 | 404 | 409 | 410 | 413 | 422 | 500 | 501 | 502 | 503 | 504 {
  const allowed = [400, 401, 402, 403, 404, 409, 410, 413, 422, 500, 501, 502, 503, 504];
  return (allowed.includes(status) ? status : 503) as
    | 400 | 401 | 402 | 403 | 404 | 409 | 410 | 413 | 422 | 500 | 501 | 502 | 503 | 504;
}

export class SensingBus {
  readonly context: SensingContext;
  private readonly deps: SensingBusDeps;
  private readonly paperSearchFn: (input: PaperSearchInput) => Promise<{
    papers: PaperSearchCandidate[];
    sources: PaperSearchSourceStatus[];
  }>;
  private readonly paperCache: PaperSearchCache = new Map();

  constructor(deps: SensingBusDeps, context: SensingContext) {
    for (const field of ["account", "dossier", "run", "member", "role"] as const) {
      if (typeof context?.[field] !== "string" || !String(context[field]).trim())
        throw new ApiFailure("AUTH_CONTEXT_INVALID", 401, "感知总线缺少已鉴权上下文。");
    }
    this.deps = deps;
    this.context = { ...context };
    this.paperSearchFn =
      deps.paperSearch ??
      createPaperSearch({
        ...(deps.paperSearch ? {} : {}),
        cache: this.paperCache,
      } as PaperSearchOptions);
  }

  private get routeKey(): string {
    return `${this.context.account}|${this.context.run}|${this.context.routeId ?? this.context.member}`;
  }

  private get independent(): boolean {
    return (
      this.context.role === "verifier" ||
      this.context.role === "critic" ||
      this.context.role === "reviewer"
    );
  }

  private get baseLimit(): number {
    return this.deps.domainReadLimit ?? DEFAULT_DOMAIN_READ_LIMIT;
  }

  private get verifierReserve(): number {
    return this.deps.verifierReservedReads ?? VERIFIER_RESERVED_READS;
  }

  private get deepLinkReserve(): number {
    return this.deps.deepLinkReservedReads ?? SOURCED_DEEP_LINK_RESERVED_READS;
  }

  private routeState(): RouteState {
    let state = routeUsage.get(this.routeKey);
    if (!state) {
      state = { hits: 0, zeroGainStreak: 0 };
      routeUsage.set(this.routeKey, state);
    }
    return state;
  }

  private domainState(domain: string): DomainState {
    const key = `${this.context.account}|${this.context.run}|${domain}`;
    let state = domainUsage.get(key);
    if (!state) {
      state = { base: 0, verifier: 0, deepLink: 0 };
      domainUsage.set(key, state);
    }
    return state;
  }

  private updateZeroGain(gained: boolean | undefined): void {
    if (gained === undefined) return;
    const route = this.routeState();
    route.zeroGainStreak = gained ? 0 : route.zeroGainStreak + 1;
  }

  private noteNewEvidence(keys: string[]): boolean {
    const runKey = `${this.context.account}|${this.context.run}`;
    let set = seenEvidence.get(runKey);
    if (!set) {
      set = new Set();
      seenEvidence.set(runKey, set);
    }
    let gained = false;
    for (const key of keys) {
      if (!key) continue;
      if (!set.has(key)) {
        set.add(key);
        gained = true;
      }
    }
    return gained;
  }

  private limitFor(domain: string | null): number {
    if (this.deps.domainReadLimit !== undefined) return this.deps.domainReadLimit;
    if (domain && STRUCTURED_API_DOMAINS.has(domain.toLowerCase()))
      return STRUCTURED_API_DOMAIN_READ_LIMIT;
    return DEFAULT_DOMAIN_READ_LIMIT;
  }

  private async reserveDomain(
    domain: string,
    provenance: boolean,
  ): Promise<{ allowed: boolean; guard: GuardReport }> {
    const baseLimit = this.limitFor(domain);
    const isVerifier = this.context.role === "verifier";
    const routeId = this.context.routeId ?? null;
    const member = this.context.member;
    const outcome = await this.deps.database.withAccount(this.context.account, async (client) => {
      const run = await client.query(
        `select run_id, plan_version, round from swarm_run
          where account_id=$1 and run_id=$2 for update`,
        [this.context.account, this.context.run],
      );
      const runRow = run.rows[0] as { plan_version?: unknown; round?: unknown } | undefined;
      const counts = await client.query(
        `select
           count(*) filter (where details->>'bucket'='base')::int base,
           count(*) filter (where details->>'bucket'='verifier')::int verifier,
           count(*) filter (where details->>'bucket'='deep')::int deep,
           count(*) filter (
             where ($4::text is not null and route_id=$4)
                or ($4::text is null and route_id is null and member=$5)
           )::int route_hits
         from swarm_receipt
         where account_id=$1 and run_id=$2 and op='domain_read'
           and details->>'domain'=$3`,
        [this.context.account, this.context.run, domain, routeId, member],
      );
      const row = counts.rows[0] as Record<string, unknown> | undefined;
      const state: DomainState = {
        base: Number(row?.base ?? 0),
        verifier: Number(row?.verifier ?? 0),
        deepLink: Number(row?.deep ?? 0),
      };
      let allowed = false;
      let via: "base" | "verifier" | "deep" | null = null;
      if (state.base < baseLimit) {
        state.base += 1;
        allowed = true;
        via = "base";
      } else if (isVerifier && state.verifier < this.verifierReserve) {
        state.verifier += 1;
        allowed = true;
        via = "verifier";
      } else if (provenance && state.deepLink < this.deepLinkReserve) {
        state.deepLink += 1;
        allowed = true;
        via = "deep";
      }
      if (allowed) {
        const id = randomUUID();
        await client.query(
          `insert into swarm_receipt(
             account_id, run_id, id, member, session_id, task_id, route_id, parent_id,
             op, normalized_key, doc_id, observed_at, details
           ) values($1,$2,$3,$4,$5,$6,$7,$8,'domain_read',$9,null,now(),$10::jsonb)`,
          [
            this.context.account,
            this.context.run,
            id,
            member,
            this.context.sessionId ?? null,
            this.context.taskId ?? null,
            routeId,
            null,
            `domain_read:${domain}`.slice(0, 4000),
            JSON.stringify({
              ok: true,
              domain,
              bucket: via,
              planVersion: runRow?.plan_version ?? null,
              round: runRow?.round ?? null,
            }),
          ],
        );
      }
      // 更新内存提示（只作展示/兼容；唯一真源是 swarm_receipt 持久计数）。
      const hint = this.domainState(domain);
      hint.base = state.base;
      hint.verifier = state.verifier;
      hint.deepLink = state.deepLink;
      const routeHits = Number(row?.route_hits ?? 0) + (allowed ? 1 : 0);
      const route = this.routeState();
      route.hits = routeHits;
      const total = state.base + state.verifier + state.deepLink;
      const effectiveLimit =
        baseLimit + (isVerifier ? this.verifierReserve : 0) + (via === "deep" || state.deepLink > 0 ? this.deepLinkReserve : 0);
      const guard: GuardReport = {
        hits: this.independent ? route.hits : total,
        limit: effectiveLimit,
        duplicate: false,
        zeroGainStreak: route.zeroGainStreak,
        remaining: this.independent
          ? Math.max(0, baseLimit - route.hits)
          : Math.max(0, effectiveLimit - total),
        reasonCode: allowed ? null : "domain_limit",
      };
      return { allowed, guard };
    });
    return outcome;
  }

  private cachedGuard(
    domain: string | null,
    options: { duplicate?: boolean; reasonCode?: GuardReasonCode } = {},
  ): GuardReport {
    const baseLimit = this.limitFor(domain);
    const isVerifier = this.context.role === "verifier";
    const effectiveLimit = baseLimit + (isVerifier ? this.verifierReserve : 0);
    const route = this.routeState();
    const state = domain ? this.domainState(domain) : null;
    const total = state ? state.base + state.verifier + state.deepLink : 0;
    return {
      hits: this.independent ? route.hits : state ? total : route.hits,
      limit: effectiveLimit,
      duplicate: Boolean(options.duplicate),
      zeroGainStreak: route.zeroGainStreak,
      remaining: this.independent
        ? Math.max(0, baseLimit - route.hits)
        : Math.max(0, effectiveLimit - total),
      reasonCode:
        options.reasonCode !== undefined
          ? options.reasonCode
          : options.duplicate
            ? "duplicate_query"
            : null,
    };
  }

  private finalizeGuard(
    base: GuardReport,
    patch: { duplicate?: boolean; reasonCode?: GuardReasonCode; gained?: boolean } = {},
  ): GuardReport {
    this.updateZeroGain(patch.gained);
    const route = this.routeState();
    return {
      ...base,
      duplicate: patch.duplicate !== undefined ? patch.duplicate : base.duplicate,
      zeroGainStreak: route.zeroGainStreak,
      reasonCode: patch.reasonCode !== undefined ? patch.reasonCode : base.reasonCode,
    };
  }

  private async softState(
    opts: { operation?: "search" | "fetch" | "submit_fetch"; url?: string } = {},
  ): Promise<SoftWatermarkDecision> {
    if (!this.deps.softWatermark) return { reached: false };
    const result = await this.deps.softWatermark({
      account: this.context.account,
      dossier: this.context.dossier,
      run: this.context.run,
      ...(opts.operation ? { operation: opts.operation } : {}),
      ...(opts.url ? { url: opts.url } : {}),
    });
    if (typeof result === "boolean") return { reached: result };
    return {
      reached: Boolean(result?.reached),
      ...(result?.code ? { code: result.code } : {}),
      ...(result?.message ? { message: result.message } : {}),
      ...(result?.remaining ? { remaining: result.remaining } : {}),
    };
  }

  private softFailure(soft: SoftWatermarkDecision): ApiFailure {
    const code = soft.code ?? "SOFT_WATERMARK_BLOCKED";
    const message =
      soft.message ?? "已到收尾预算软水位：不再新开检索或抓取，请用已有材料收尾。";
    return new ApiFailure(code, 409, message, {
      code,
      message,
      remaining: soft.remaining ?? {},
      allowedOps: [...SOFT_WATERMARK_ALLOWED_OPS],
    });
  }

  private async writeReceipt(input: {
    id?: string;
    op: string;
    normalizedKey: string;
    docId?: string | null;
    parentId?: string | null;
    details: Record<string, unknown>;
    callKey?: string | null;
    taskId?: string | null;
    routeId?: string | null;
  }): Promise<{ id: string; observedAt: string }> {
    let id = input.id ?? randomUUID();
    const observedAt = new Date(this.deps.now?.() ?? Date.now()).toISOString();
    await this.deps.database.withAccount(this.context.account, async (client) => {
      const run = await client
        .query(
          "select plan_version, round from swarm_run where account_id=$1 and run_id=$2",
          [this.context.account, this.context.run],
        )
        .catch(() => ({ rows: [] as any[] }));
      const stamp = run.rows[0] as { plan_version?: unknown; round?: unknown } | undefined;
      const details = {
        ...input.details,
        planVersion: input.details.planVersion ?? stamp?.plan_version ?? null,
        round: input.details.round ?? stamp?.round ?? null,
        duplicate: input.details.duplicate ?? false,
        taskId: input.taskId ?? input.details.taskId ?? this.context.taskId ?? null,
        routeId: input.routeId ?? input.details.routeId ?? this.context.routeId ?? null,
      };
      const inserted = await client.query(
        `insert into swarm_receipt (
           account_id, run_id, id, member, session_id, task_id, route_id, parent_id,
           op, normalized_key, doc_id, observed_at, details, call_key
         ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::timestamptz,$13::jsonb,$14)
         on conflict (account_id, run_id, call_key) where call_key is not null do nothing
         returning id`,
        [
          this.context.account,
          this.context.run,
          id,
          this.context.member,
          this.context.sessionId ?? null,
          input.taskId ?? this.context.taskId ?? null,
          input.routeId ?? this.context.routeId ?? null,
          input.parentId ? input.parentId.slice(0, 200) : null,
          input.op.slice(0, 120),
          input.normalizedKey.slice(0, 4000),
          input.docId ?? null,
          observedAt,
          JSON.stringify(details),
          input.callKey ?? null,
        ],
      );
      if (!inserted.rowCount && input.callKey) {
        const prev = await client.query(
          `select id, observed_at from swarm_receipt
            where account_id=$1 and run_id=$2 and call_key=$3 limit 1`,
          [this.context.account, this.context.run, input.callKey],
        );
        if (prev.rows[0]?.id) {
          id = String(prev.rows[0].id);
        }
      }
    });
    return { id, observedAt };
  }

  private async updateReceipt(
    id: string,
    details: Record<string, unknown>,
    docId?: string | null,
  ): Promise<void> {
    await this.deps.database.withAccount(this.context.account, async (client) => {
      await client.query(
        `update swarm_receipt
            set details=$4::jsonb,
                doc_id=coalesce($5, doc_id)
          where account_id=$1 and run_id=$2 and id=$3`,
        [this.context.account, this.context.run, id, JSON.stringify(details), docId ?? null],
      );
    });
  }

  private async findCachedReceipt(
    op: string,
    normalizedKey: string,
  ): Promise<{ id: string; details: Record<string, any>; observedAt: string } | null> {
    const rows = await this.deps.database.withAccount(this.context.account, async (client) => {
      const result = await client.query(
        `select id,details,observed_at from swarm_receipt
          where account_id=$1 and run_id=$2 and op=$3 and normalized_key=$4
          order by observed_at desc limit 20`,
        [this.context.account, this.context.run, op, normalizedKey.slice(0, 4000)],
      );
      return result.rows;
    });
    for (const row of rows) {
      const details = asRecord(parseMaybeJson(row.details));
      if (details.ok === false) continue;
      if (details.result === undefined || details.result === null) continue;
      return {
        id: String(row.id),
        details,
        observedAt: new Date(row.observed_at).toISOString(),
      };
    }
    return null;
  }

  private async failReceipt(
    op: string,
    normalizedKey: string,
    guardBase: GuardReport,
    code: string,
    message: string,
    extra: { parentId?: string | null; docId?: string | null; details?: Record<string, unknown> } = {},
  ): Promise<never> {
    const guard = this.finalizeGuard(guardBase, {
      ...(code === "SOFT_WATERMARK_BLOCKED" ? { reasonCode: "soft_watermark" as const } : {}),
    });
    await this.writeReceipt({
      op,
      normalizedKey,
      docId: extra.docId ?? null,
      parentId: extra.parentId ?? null,
      details: {
        ok: false,
        error: { code, message },
        guard,
        ...(extra.details ?? {}),
      },
    }).catch(() => undefined);
    throw new ApiFailure(code, code === "SOFT_WATERMARK_BLOCKED" ? 409 : code === "DOMAIN_READ_LIMIT" ? 409 : 503, message, {
      guard,
      ...(extra.details ?? {}),
    });
  }

  private async loadCachedDocument(
    urlKey: string,
    readProfile: string,
  ): Promise<StoredDocument | null> {
    const row = await this.deps.database.withAccount(this.context.account, async (client) => {
      const result = await client.query(
        `select * from swarm_document
          where account_id=$1 and run_id=$2 and url_key=$3 and read_profile=$4
          order by observed_at desc, created_at desc limit 1`,
        [this.context.account, this.context.run, urlKey.slice(0, 4000), readProfile.slice(0, 80)],
      );
      return result.rows[0] ?? null;
    });
    return row ? mapStoredDocument(row) : null;
  }

  private provenanceOf(input: { parentReceiptId?: string; sourceReceiptId?: string }): boolean {
    return Boolean(
      (input.parentReceiptId && input.parentReceiptId.trim()) ||
        (input.sourceReceiptId && input.sourceReceiptId.trim()),
    );
  }

  // ── 搜索 ──────────────────────────────────────────────────────

  async webSearch(input: WebSearchInput): Promise<WebSearchResult> {
    const query = String(input.query ?? "").trim();
    if (!query) throw new ApiFailure("WEB_QUERY_EMPTY", 400, "检索词不能为空。");
    const extra = input.extra ?? {};
    const normalizedKey = `web_search:${stableStringify({
      query: normalizeQueryText(query),
      queries: Array.isArray((extra as any).queries)
        ? ((extra as any).queries as unknown[]).map(normalizeQueryText).sort()
        : undefined,
      platform: (extra as any).platform ?? null,
      source: (extra as any).source ?? null,
      date: (extra as any).date ?? null,
      timeRange: (extra as any).timeRange ?? null,
      location: (extra as any).location ?? null,
      site: (extra as any).site ?? null,
    })}`;
    const parentId = input.parentReceiptId ?? input.sourceReceiptId ?? null;
    const existing = await this.findCachedReceipt("web_search", normalizedKey);
    if (existing) {
      const guard = this.finalizeGuard(this.cachedGuard(this.deps.web.providerHost, { duplicate: true }), {
        duplicate: true,
        reasonCode: "duplicate_query",
        gained: false,
      });
      const results = Array.isArray(existing.details.result?.results)
        ? existing.details.result.results
        : Array.isArray(existing.details.results)
          ? existing.details.results
          : [];
      const candidates: BusCandidate[] = Array.isArray(existing.details.candidates)
        ? existing.details.candidates
        : dedupeCandidates(
            results
              .map((item: any, index: number) => ({
                id: `result-${index + 1}`,
                kind: "search_result",
                url: String(item?.url ?? item?.link ?? ""),
                title: typeof item?.title === "string" ? item.title : undefined,
              }))
              .filter((item: any) => item.url),
          );
      const receipt = await this.writeReceipt({
        op: "web_search",
        normalizedKey,
        parentId,
        details: {
          ok: true,
          duplicate: true,
          originalReceiptId: existing.id,
          result: existing.details.result,
          results,
          candidates,
          guard,
        },
      });
      return {
        receiptId: receipt.id,
        results,
        candidates,
        duplicate: true,
        guard,
      };
    }
    const soft = await this.softState();
    if (soft.reached) {
      const failure = this.softFailure(soft);
      await this.failReceipt("web_search", normalizedKey, this.cachedGuard(this.deps.web.providerHost, {
        reasonCode: "soft_watermark",
      }), failure.code, failure.message, { parentId, details: failure.extra ?? {} });
      throw failure;
    }
    const searchHost = this.deps.web.providerHost || "web_search";
    const reserved = await this.reserveDomain(
      this.deps.domainReadLimit !== undefined ? searchHost : "web_search",
      this.provenanceOf(input),
    );
    if (!reserved.allowed) {
      const message = `域名 ${this.deps.web.providerHost || "web_search"} 本次运行的新读额度已用完（${reserved.guard.limit} 次）。`;
      await this.failReceipt("web_search", normalizedKey, reserved.guard, "DOMAIN_READ_LIMIT", message, { parentId });
      throw new ApiFailure("DOMAIN_READ_LIMIT", 409, message, { guard: reserved.guard });
    }
    let outcome;
    try {
      outcome = await this.deps.web.search({
        account: this.context.account,
        dossier: this.context.dossier,
        run: this.context.run,
        query,
        extra,
      });
    } catch (error) {
      const message = String((error as Error)?.message ?? error).slice(0, 240);
      await this.failReceipt("web_search", normalizedKey, reserved.guard, "WEB_PROVIDER_ERROR", message, {
        parentId,
        details: { reasonCode: "provider_unavailable" },
      });
      throw error instanceof ApiFailure
        ? error
        : new ApiFailure("WEB_PROVIDER_ERROR", 502, message);
    }
    if (!outcome.ok) {
      const guard = this.finalizeGuard(reserved.guard, {
        reasonCode:
          outcome.code === "SOFT_WATERMARK_BLOCKED"
            ? "soft_watermark"
            : "provider_unavailable",
      });
      await this.writeReceipt({
        op: "web_search",
        normalizedKey,
        parentId,
        details: {
          ok: false,
          error: { code: outcome.code, message: outcome.message },
          guard,
        },
      }).catch(() => undefined);
      throw new ApiFailure(outcome.code, apiStatusOf(outcome.status), outcome.message, { guard });
    }
    const payload = outcome.payload;
    const rawResults: any[] = Array.isArray(payload?.results) ? payload.results : [];
    const candidates = dedupeCandidates(
      rawResults
        .map((item: any, index: number) => ({
          id: `result-${index + 1}`,
          kind: "search_result",
          url: String(item?.url ?? item?.link ?? ""),
          title: typeof item?.title === "string" ? item.title : undefined,
        }))
        .filter((item: any) => item.url),
    );
    const results = rawResults.filter((item: any) => {
      const url = String(item?.url ?? item?.link ?? "");
      return Boolean(url);
    });
    const gained = this.noteNewEvidence(candidates.map((candidate) => `url:${candidate.url}`));
    const guard = this.finalizeGuard(reserved.guard, { gained: candidates.length ? gained : false });
    const receipt = await this.writeReceipt({
      op: "web_search",
      normalizedKey,
      parentId,
      details: {
        ok: true,
        duplicate: false,
        query: normalizeQueryText(query),
        queries: outcome.queries,
        result: payload,
        results,
        candidates,
        guard,
      },
    });
    return { receiptId: receipt.id, results, candidates, duplicate: false, guard };
  }

  async socialSearch(input: SocialSearchInput): Promise<SocialSearchBusResult> {
    const platform = String(input.platform ?? "").trim();
    const query = String(input.query ?? "").trim();
    if (!platform || !query)
      throw new ApiFailure("SOCIAL_QUERY_INVALID", 400, "社媒检索需要平台与检索词。");
    const limit = Math.min(Math.max(Number(input.limit ?? 8) || 8, 1), 15);
    const normalizedKey = `social_search:${stableStringify({
      platform: platform.toLowerCase(),
      query: normalizeQueryText(query),
      limit,
    })}`;
    const parentId = input.parentReceiptId ?? input.sourceReceiptId ?? null;
    const domain = domainOfSearchPlatform(platform);
    const existing = await this.findCachedReceipt("sense_social_search", normalizedKey);
    if (existing) {
      const guard = this.finalizeGuard(this.cachedGuard(domain, { duplicate: true }), {
        duplicate: true,
        reasonCode: "duplicate_query",
        gained: false,
      });
      const result = existing.details.result as SocialSearchResult;
      const receipt = await this.writeReceipt({
        op: "sense_social_search",
        normalizedKey,
        parentId,
        details: { ok: true, duplicate: true, originalReceiptId: existing.id, result, guard },
      });
      return { ...result, receiptId: receipt.id, duplicate: true, guard };
    }
    const soft = await this.softState();
    if (soft.reached) {
      const failure = this.softFailure(soft);
      await this.failReceipt("sense_social_search", normalizedKey, this.cachedGuard(domain, {
        reasonCode: "soft_watermark",
      }), failure.code, failure.message, { parentId, details: failure.extra ?? {} });
      throw failure;
    }
    const reserved = await this.reserveDomain(domain, this.provenanceOf(input));
    if (!reserved.allowed) {
      const message = `域名 ${domain} 本次运行的新读额度已用完（${reserved.guard.limit} 次）。`;
      await this.failReceipt("sense_social_search", normalizedKey, reserved.guard, "DOMAIN_READ_LIMIT", message, { parentId });
      throw new ApiFailure("DOMAIN_READ_LIMIT", 409, message, { guard: reserved.guard });
    }
    let result: SocialSearchResult;
    try {
      const searcher = this.deps.searchSocial ?? searchSocialPosts;
      result = await searcher({ platform, query, limit });
    } catch (error) {
      const message = String((error as Error)?.message ?? error).slice(0, 240);
      await this.failReceipt("sense_social_search", normalizedKey, reserved.guard, "SOCIAL_PROVIDER_ERROR", message, {
        parentId,
        details: { providerUnavailable: true },
      });
      throw new ApiFailure("SOCIAL_PROVIDER_ERROR", 503, message);
    }
    if (!result.ok) {
      const guard = this.finalizeGuard(reserved.guard, {
        reasonCode: (result as any).needsLogin ? "login_required" : "provider_unavailable",
      });
      const receipt = await this.writeReceipt({
        op: "sense_social_search",
        normalizedKey,
        parentId,
        details: {
          ok: false,
          error: { code: (result as any).needsLogin ? "LOGIN_REQUIRED" : "SOCIAL_PROVIDER_UNAVAILABLE", message: result.message },
          result,
          guard,
        },
      });
      return { ...result, receiptId: receipt.id, duplicate: false, guard };
    }
    const urls = (result.items ?? []).map((item) => String(item.url ?? "")).filter(Boolean);
    const candidates = dedupeCandidates(
      (result.items ?? []).map((item, index) => ({
        id: `social-${index + 1}`,
        kind: "social_post",
        url: String(item.url ?? ""),
        title: item.title ?? undefined,
      })).filter((item) => item.url),
    );
    const gained = this.noteNewEvidence(candidates.map((candidate) => `url:${candidate.url}`));
    const guard = this.finalizeGuard(reserved.guard, { gained: urls.length ? gained : false });
    const receipt = await this.writeReceipt({
      op: "sense_social_search",
      normalizedKey,
      parentId,
      details: { ok: true, duplicate: false, result, candidates, urls, guard },
    });
    return { ...result, receiptId: receipt.id, duplicate: false, guard };
  }

  async paperSearch(input: PaperSearchBusInput): Promise<PaperSearchBusResult> {
    const query = String(input.query ?? "").trim();
    if (!query) throw new ApiFailure("PAPERS_QUERY_EMPTY", 400, "检索词为空。");
    const limit = Math.min(Math.max(Number(input.limit ?? 10) || 10, 1), 20);
    const source = typeof input.source === "string" ? input.source.trim().toLowerCase() : "";
    const normalizedKey = `paper_search:${stableStringify({
      query: normalizeQueryText(query),
      limit,
      source: source || "auto",
    })}`;
    const parentId = input.parentReceiptId ?? input.sourceReceiptId ?? null;
    const domains =
      source && source !== "auto" ? [paperSourceDomain(source)] : ["arxiv.org", "api.openalex.org", "api.crossref.org"];
    const existing = await this.findCachedReceipt("sense_paper_search", normalizedKey);
    if (existing) {
      const guard = this.finalizeGuard(this.cachedGuard(domains[0] ?? "papers", { duplicate: true }), {
        duplicate: true,
        reasonCode: "duplicate_query",
        gained: false,
      });
      const result = existing.details.result as {
        papers: PaperSearchCandidate[];
        sources: PaperSearchSourceStatus[];
      };
      const receipt = await this.writeReceipt({
        op: "sense_paper_search",
        normalizedKey,
        parentId,
        details: { ok: true, duplicate: true, originalReceiptId: existing.id, result, guard },
      });
      return {
        receiptId: receipt.id,
        papers: Array.isArray(result?.papers) ? result.papers : [],
        sources: Array.isArray(result?.sources) ? result.sources : [],
        duplicate: true,
        guard,
      };
    }
    const soft = await this.softState();
    if (soft.reached) {
      const failure = this.softFailure(soft);
      await this.failReceipt("sense_paper_search", normalizedKey, this.cachedGuard(domains[0] ?? "papers", {
        reasonCode: "soft_watermark",
      }), failure.code, failure.message, { parentId, details: failure.extra ?? {} });
      throw failure;
    }
    let reservedGuard: GuardReport | null = null;
    for (const domain of domains) {
      const reserved = await this.reserveDomain(domain, this.provenanceOf(input));
      if (!reserved.allowed) {
        const message = `域名 ${domain} 本次运行的新读额度已用完（${reserved.guard.limit} 次）。`;
        await this.failReceipt("sense_paper_search", normalizedKey, reserved.guard, "DOMAIN_READ_LIMIT", message, {
          parentId,
          details: { domain },
        });
        throw new ApiFailure("DOMAIN_READ_LIMIT", 409, message, { guard: reserved.guard });
      }
      reservedGuard = reserved.guard;
    }
    const guardBase = reservedGuard ?? this.cachedGuard(domains[0] ?? "papers");
    let result: { papers: PaperSearchCandidate[]; sources: PaperSearchSourceStatus[] };
    try {
      const searcher =
        this.deps.paperSearch ??
        ((searchInput: PaperSearchInput) =>
          searchPapers(searchInput, { cache: this.paperCache }));
      result = await searcher({
        query,
        limit,
        ...(source ? { source } : {}),
      });
    } catch (error) {
      const message = String((error as Error)?.message ?? error).slice(0, 240);
      const code = error instanceof ApiFailure ? error.code : "PAPERS_UNAVAILABLE";
      await this.failReceipt("sense_paper_search", normalizedKey, guardBase, code, message, {
        parentId,
        details: { providerUnavailable: true },
      });
      throw error instanceof ApiFailure ? error : new ApiFailure(code, 503, message);
    }
    const keys = (result.papers ?? [])
      .map((paper) => `paper:${paper.paperId}`)
      .filter(Boolean);
    const gained = this.noteNewEvidence(keys);
    const guard = this.finalizeGuard(guardBase, {
      gained: result.papers?.length ? gained : false,
      ...(result.sources.length > 0 && result.sources.every((entry) => !entry.ok)
        ? { reasonCode: "provider_unavailable" as const }
        : {}),
    });
    const receipt = await this.writeReceipt({
      op: "sense_paper_search",
      normalizedKey,
      parentId,
      details: { ok: true, duplicate: false, result, guard },
    });
    return {
      receiptId: receipt.id,
      papers: result.papers ?? [],
      sources: result.sources ?? [],
      duplicate: false,
      guard,
    };
  }

  // ── 抓取与阅读 ────────────────────────────────────────────────

  private cachedDocResult(
    doc: StoredDocument,
    domain: string,
    duplicate: boolean,
  ): { handle: DocHandle; guard: GuardReport } {
    const guard = this.finalizeGuard(this.cachedGuard(domain, { duplicate }), {
      duplicate,
      ...(duplicate ? { reasonCode: "duplicate_query" as const } : {}),
      gained: false,
    });
    return { handle: toDocHandle(doc), guard };
  }

  private buildBodyExcerpt(text: string | null | undefined, maxChars = 2400): { excerpt: string; truncated: boolean } {
    const clean = String(text ?? "").replace(/\r\n?/g, "\n").trim();
    if (!clean) return { excerpt: "", truncated: false };
    if (clean.length <= maxChars) return { excerpt: clean, truncated: false };
    return { excerpt: `${clean.slice(0, maxChars).trimEnd()}\n…`, truncated: true };
  }

  private async readCachedExcerpt(doc: StoredDocument, maxChars = 2400): Promise<{ excerpt: string; truncated: boolean }> {
    if (!doc.storageKey) return { excerpt: "", truncated: false };
    try {
      const bytes = await readDocumentAsset(this.context.account, this.context.run, doc.storageKey);
      if (!bytes) return { excerpt: "", truncated: false };
      return this.buildBodyExcerpt(bytes.toString("utf8"), maxChars);
    } catch {
      return { excerpt: "", truncated: false };
    }
  }

  async webFetch(input: WebFetchInput): Promise<DocResult> {
    const rawUrl = String(input.url ?? "").trim();
    if (!rawUrl) throw new ApiFailure("FETCH_URL_INVALID", 400, "缺少要抓取的 URL。");
    const urlKey = normalizeUrl(rawUrl);
    const domain = hostOfUrl(urlKey) || "unknown";
    const readProfile = String(input.readProfile ?? "web_fetch").trim().slice(0, 80) || "web_fetch";
    const parentId = input.parentReceiptId ?? input.sourceReceiptId ?? null;
    const normalizedKey = `${urlKey}|${readProfile}`;
    const cached = await this.loadCachedDocument(urlKey, readProfile);
    if (cached) {
      const { handle, guard } = this.cachedDocResult(cached, domain, true);
      const { excerpt, truncated } = await this.readCachedExcerpt(cached);
      const receipt = await this.writeReceipt({
        op: "web_fetch",
        normalizedKey,
        docId: handle.id,
        parentId,
        details: {
          ok: true,
          duplicate: true,
          cached: true,
          url: urlKey,
          finalUrl: handle.finalUrl,
          pageType: handle.pageType,
          ...(excerpt ? { excerpt: excerpt.slice(0, 800) } : {}),
          guard,
        },
      });
      return {
        ...handle,
        docId: handle.id,
        ...(excerpt ? { excerpt } : {}),
        more: handle.more || truncated,
        receiptId: receipt.id,
        cached: true,
        duplicate: true,
        guard,
      };
    }
    const soft = await this.softState({
      operation: input.submitBackfill ? "submit_fetch" : "fetch",
      url: urlKey,
    });
    if (soft.reached) {
      const failure = this.softFailure(soft);
      await this.failReceipt("web_fetch", normalizedKey, this.cachedGuard(domain, {
        reasonCode: "soft_watermark",
      }), failure.code, failure.message, { parentId, details: { ...failure.extra ?? {}, url: urlKey, cached: false } });
      throw failure;
    }
    const inflightKey = `${this.context.account}|${this.context.run}|${urlKey}|${readProfile}`;
    let shared = inflightFetches.get(inflightKey);
    let initiator = false;
    let reservedGuard = this.cachedGuard(domain);
    if (!shared) {
      const reserved = await this.reserveDomain(domain, this.provenanceOf(input));
      if (!reserved.allowed) {
        const message = `域名 ${domain} 本次运行的新读额度已用完（${reserved.guard.limit} 次）。`;
        await this.failReceipt("web_fetch", normalizedKey, reserved.guard, "DOMAIN_READ_LIMIT", message, { parentId });
        throw new ApiFailure("DOMAIN_READ_LIMIT", 409, message, { guard: reserved.guard });
      }
      reservedGuard = reserved.guard;
      initiator = true;
      shared = (async () => {
        const outcome = await this.deps.web.fetch({
          account: this.context.account,
          dossier: this.context.dossier,
          run: this.context.run,
          url: urlKey,
          ...(input.submitBackfill ? { policyOperation: "submit_fetch" as const } : {}),
        });
        if (!outcome.ok) {
          throw new ApiFailure(outcome.code, apiStatusOf(outcome.status), outcome.message);
        }
        const payload = outcome.payload ?? {};
        const content = typeof payload.content === "string" ? payload.content : "";
        const finalUrl = safeNormalizeUrl(payload.url ?? urlKey) || urlKey;
        const title = typeof payload.title === "string" ? payload.title : "";
        const payloadMime = typeof payload.mimeType === "string" ? payload.mimeType.toLowerCase() : "";
        const isPdf = payloadMime.includes("application/pdf") || content.startsWith("%PDF-");
        let markdown = content;
        let docMimeType = "text/markdown";
        let docPageType: "primary_asset" | undefined;
        if (isPdf) {
          docMimeType = "application/pdf";
          docPageType = "primary_asset";
          if (content.startsWith("%PDF-")) {
            const parsed = await extractPdfPages(Buffer.from(content, "latin1")).catch(() => null);
            if (parsed)
              markdown = parsed.pageTexts
                .map((text, index) => `## 第 ${index + 1} 页\n\n${text}`)
                .join("\n\n");
          }
        }
        const candidates = extractMarkdownCandidates(markdown, finalUrl);
        const handle = await storeDocument({
          account: this.context.account,
          runId: this.context.run,
          url: urlKey,
          urlKey,
          finalUrl,
          readProfile,
          title,
          markdown,
          body: markdown,
          candidates,
          ...(docPageType ? { pageType: docPageType } : {}),
          chain:
            finalUrl !== urlKey
              ? [{ url: urlKey, location: finalUrl }]
              : [],
          httpStatus: typeof payload.status === "number" ? payload.status : null,
          mimeType: docMimeType,
        });
        return { handle, docId: handle.id, markdown };
      })();
      inflightFetches.set(inflightKey, shared);
      shared.finally(() => {
        if (inflightFetches.get(inflightKey) === shared) inflightFetches.delete(inflightKey);
      }).catch(() => undefined);
    }
    let fetched: { handle: DocHandle; docId: string; markdown?: string };
    try {
      fetched = await shared;
    } catch (error) {
      if (initiator) {
        const message = String((error as Error)?.message ?? error).slice(0, 240);
        const code = error instanceof ApiFailure ? error.code : "WEB_PROVIDER_ERROR";
        await this.failReceipt("web_fetch", normalizedKey, reservedGuard, code, message, {
          parentId,
          details: { url: urlKey },
        });
      }
      throw error instanceof ApiFailure ? error : new ApiFailure("WEB_PROVIDER_ERROR", 502, String((error as Error)?.message ?? error));
    }
    const duplicate = !initiator;
    const keys = [`doc:${fetched.docId}`, ...extractMarkdownCandidates("", fetched.handle.finalUrl).map((c) => `url:${c.url}`)];
    const gained = initiator ? this.noteNewEvidence(keys) : false;
    const guard = this.finalizeGuard(reservedGuard, {
      duplicate,
      ...(duplicate ? { reasonCode: "duplicate_query" as const } : {}),
      gained,
    });
    const { excerpt, truncated } = this.buildBodyExcerpt(fetched.markdown);
    const receipt = await this.writeReceipt({
      op: "web_fetch",
      normalizedKey,
      docId: fetched.handle.id,
      parentId,
      details: {
        ok: true,
        duplicate,
        cached: false,
        sharedInFlight: duplicate,
        url: urlKey,
        finalUrl: fetched.handle.finalUrl,
        title: fetched.handle.title,
        pageType: fetched.handle.pageType,
        ...(excerpt ? { excerpt: excerpt.slice(0, 800) } : {}),
        guard,
      },
    });
    return {
      ...fetched.handle,
      docId: fetched.handle.id,
      ...(excerpt ? { excerpt } : {}),
      more: fetched.handle.more || truncated,
      receiptId: receipt.id,
      cached: false,
      duplicate,
      guard,
    };
  }

  async webFetchBatch(input: {
    urls: string[];
    readProfile?: string;
    parentReceiptId?: string | null;
    sourceReceiptId?: string | null;
  }): Promise<{
    items: Array<
      | { url: string; ok: true; doc: DocResult }
      | { url: string; ok: false; code: string; message: string }
    >;
    okCount: number;
    failCount: number;
    truncated: boolean;
  }> {
    const cleaned: string[] = [];
    const seen = new Set<string>();
    for (const raw of input.urls ?? []) {
      const trimmed = typeof raw === "string" ? raw.trim() : "";
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      cleaned.push(trimmed);
    }
    if (!cleaned.length) {
      throw new ApiFailure("FETCH_URL_INVALID", 400, "urls 至少需要 1 个有效的公开 HTTP(S) URL。");
    }
    const maxBatch = 8;
    const truncated = cleaned.length > maxBatch;
    const batch = cleaned.slice(0, maxBatch);
    const items: Array<
      | { url: string; ok: true; doc: DocResult }
      | { url: string; ok: false; code: string; message: string }
    > = new Array(batch.length);
    const concurrency = Math.min(4, batch.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < batch.length) {
        const index = cursor;
        cursor += 1;
        const url = batch[index]!;
        try {
          const doc = await this.webFetch({
            url,
            readProfile: input.readProfile,
            parentReceiptId: input.parentReceiptId ?? undefined,
            sourceReceiptId: input.sourceReceiptId ?? undefined,
          });
          items[index] = { url, ok: true, doc };
        } catch (error) {
          items[index] = {
            url,
            ok: false,
            code: error instanceof ApiFailure ? error.code : "FETCH_FAILED",
            message: String((error as Error)?.message ?? error).slice(0, 240),
          };
        }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    const okCount = items.filter((entry) => entry.ok).length;
    return {
      items,
      okCount,
      failCount: items.length - okCount,
      truncated,
    };
  }

  async readLink(input: ReadLinkInput): Promise<DocResult> {
    const rawUrl = String(input.url ?? "").trim();
    if (!rawUrl) throw new ApiFailure("LINK_URL_INVALID", 400, "缺少要读取的链接。");
    const urlKey = normalizeUrl(rawUrl);
    const domain = hostOfUrl(urlKey) || "unknown";
    const readProfile = String(input.readProfile ?? "read_link").trim().slice(0, 80) || "read_link";
    const parentId = input.parentReceiptId ?? input.sourceReceiptId ?? null;
    const normalizedKey = `read_link:${urlKey}|${readProfile}`;
    const cached = await this.loadCachedDocument(urlKey, readProfile);
    if (cached) {
      let bypassBlockedShell = false;
      if (isBlockedShellDocument(cached)) {
        const detector = this.deps.detectChromeCdp ?? detectRealChromeCdp;
        try {
          bypassBlockedShell = await detector();
        } catch {
          bypassBlockedShell = false;
        }
      }
      if (!bypassBlockedShell) {
        const { handle, guard } = this.cachedDocResult(cached, domain, true);
        const { excerpt, truncated } = await this.readCachedExcerpt(cached);
        const receipt = await this.writeReceipt({
          op: "read_link",
          normalizedKey,
          docId: handle.id,
          parentId,
          details: {
            ok: true,
            duplicate: true,
            cached: true,
            url: urlKey,
            finalUrl: handle.finalUrl,
            platform: "cached",
            ...(excerpt ? { excerpt: excerpt.slice(0, 800) } : {}),
            guard,
          },
        });
        return {
          ...handle,
          docId: handle.id,
          ...(excerpt ? { excerpt } : {}),
          more: handle.more || truncated,
          receiptId: receipt.id,
          cached: true,
          duplicate: true,
          guard,
        };
      }
    }
    const soft = await this.softState({ operation: "fetch", url: urlKey });
    if (soft.reached) {
      const failure = this.softFailure(soft);
      await this.failReceipt("read_link", normalizedKey, this.cachedGuard(domain, {
        reasonCode: "soft_watermark",
      }), failure.code, failure.message, { parentId, details: { ...failure.extra ?? {}, url: urlKey } });
      throw failure;
    }
    const reserved = await this.reserveDomain(domain, this.provenanceOf(input));
    if (!reserved.allowed) {
      const message = `域名 ${domain} 本次运行的新读额度已用完（${reserved.guard.limit} 次）。`;
      await this.failReceipt("read_link", normalizedKey, reserved.guard, "DOMAIN_READ_LIMIT", message, { parentId });
      throw new ApiFailure("DOMAIN_READ_LIMIT", 409, message, { guard: reserved.guard });
    }
    const reader = this.deps.readLink ?? readExploreLink;
    let result: ReadLinkResult;
    try {
      result = await reader({
        url: urlKey,
        ...(input.saveImages !== undefined ? { saveImages: input.saveImages } : {}),
        ...(input.maxImages !== undefined ? { maxImages: input.maxImages } : {}),
        ...(input.browserProfileDir ? { browserProfileDir: input.browserProfileDir } : {}),
      });
    } catch (error) {
      const message = String((error as Error)?.message ?? error).slice(0, 240);
      await this.failReceipt("read_link", normalizedKey, reserved.guard, "LINK_PROVIDER_ERROR", message, {
        parentId,
        details: { url: urlKey, providerUnavailable: true },
      });
      throw error instanceof ApiFailure ? error : new ApiFailure("LINK_PROVIDER_ERROR", 503, message);
    }
    if (!result.ok) {
      const paywall = Boolean((result as { paywall?: boolean }).paywall);
      const code = result.needsLogin
        ? "LOGIN_REQUIRED"
        : result.captchaBlocked
          ? "CAPTCHA_BLOCKED"
          : paywall
            ? "PAYWALL"
            : "LINK_READ_FAILED";
      const guard = this.finalizeGuard(reserved.guard, {
        reasonCode:
          result.needsLogin
            ? "login_required"
            : result.captchaBlocked || paywall
              ? "provider_unavailable"
              : "provider_unavailable",
      });
      await this.writeReceipt({
        op: "read_link",
        normalizedKey,
        parentId,
        details: {
          ok: false,
          duplicate: false,
          url: urlKey,
          platform: result.platform,
          needsLogin: Boolean(result.needsLogin),
          captchaBlocked: Boolean(result.captchaBlocked),
          paywall,
          ...(result.httpStatus !== undefined ? { httpStatus: result.httpStatus } : {}),
          ...(result.chain ? { chain: result.chain } : {}),
          error: { code, message: result.message },
          guard,
        },
      });
      throw new ApiFailure(code, result.needsLogin || result.captchaBlocked || paywall ? 409 : 503, result.message, {
        guard,
      });
    }
    const images = result.imageUrls ?? [];
    const linkCandidates = extractMarkdownCandidates(result.text ?? "", result.finalUrl);
    const candidates = dedupeCandidates([
      ...images.map((url, index) => ({
        id: `image-${index + 1}`,
        kind: "image",
        url,
        title: `${result.title || result.platform} 图 ${index + 1}`,
      })),
      ...linkCandidates,
    ]);
    const markdown = [
      result.title ? `# ${result.title}` : "",
      result.author ? `作者：${result.author}` : "",
      result.sourceNote ?? "",
      result.text ?? "",
    ]
      .filter((part) => part && part.trim())
      .join("\n\n");
    const assets = (result.downloadedImages ?? []).map((image) => ({
      bytes: image.bytes,
      mimeType: image.mime,
      url: image.url,
    }));
    let handle: DocHandle;
    const chain =
      result.chain && result.chain.length
        ? result.chain
        : result.finalUrl && result.finalUrl !== urlKey
          ? [{ url: urlKey, ...(result.httpStatus != null ? { status: result.httpStatus } : {}), location: result.finalUrl }]
          : result.httpStatus != null
            ? [{ url: urlKey, status: result.httpStatus }]
            : [];
    try {
      handle = await storeDocument({
        account: this.context.account,
        runId: this.context.run,
        url: urlKey,
        urlKey,
        finalUrl: result.finalUrl || urlKey,
        readProfile,
        title: result.title || result.platform,
        markdown,
        body: markdown,
        candidates,
        assets,
        chain,
        httpStatus: result.httpStatus ?? null,
        mimeType: "text/markdown",
      });
    } catch (error) {
      const message = String((error as Error)?.message ?? error).slice(0, 240);
      await this.failReceipt("read_link", normalizedKey, reserved.guard, "DOC_STORE_FAILED", message, {
        parentId,
        details: { url: urlKey },
      });
      throw error instanceof ApiFailure ? error : new ApiFailure("DOC_STORE_FAILED", 500, message);
    }
    const gained = this.noteNewEvidence([
      `doc:${handle.id}`,
      ...candidates.map((candidate) => `url:${candidate.url}`).filter(Boolean) as string[],
    ]);
    const guard = this.finalizeGuard(reserved.guard, { gained });
    const resultRecord = result as unknown as Record<string, unknown>;
    const { excerpt, truncated } = this.buildBodyExcerpt(markdown);
    const receipt = await this.writeReceipt({
      op: "read_link",
      normalizedKey,
      docId: handle.id,
      parentId,
      details: {
        ok: true,
        duplicate: false,
        cached: false,
        url: urlKey,
        finalUrl: handle.finalUrl,
        pageUrl: result.finalUrl || urlKey,
        pageTitle: result.title || result.platform,
        title: handle.title,
        author: result.author ?? null,
        platform: result.platform,
        httpStatus: result.httpStatus ?? null,
        chain,
        needsLogin: Boolean(resultRecord.needsLogin),
        paywall: Boolean(resultRecord.paywall),
        captchaBlocked: Boolean(resultRecord.captchaBlocked),
        ...(typeof resultRecord.publishedAt === "string" ? { publishedAt: resultRecord.publishedAt } : {}),
        ...(typeof resultRecord.sourceTier === "string" ? { sourceTier: resultRecord.sourceTier } : {}),
        ...(typeof resultRecord.sourceCriterion === "string"
          ? { sourceCriterion: resultRecord.sourceCriterion }
          : {}),
        ...(excerpt ? { excerpt: excerpt.slice(0, 800) } : {}),
        imageUrls: result.imageUrls ?? [],
        candidateCount: candidates.length,
        guard,
      },
    });
    return {
      ...handle,
      docId: handle.id,
      ...(excerpt ? { excerpt } : {}),
      more: handle.more || truncated,
      receiptId: receipt.id,
      cached: false,
      duplicate: false,
      guard,
    };
  }

  private async runtimeMeta(): Promise<{
    contract: any;
    mode: string | null;
    barrierCrossed: boolean;
    planVersion: number;
    round: number;
    state: string;
  } | null> {
    const row = await this.deps.database.withAccount(this.context.account, async (client) => {
      const result = await client.query(
        `select contract, plan_version, round, phase, state, barrier_crossed_at
           from swarm_run where account_id=$1 and run_id=$2`,
        [this.context.account, this.context.run],
      );
      return result.rows[0] ?? null;
    });
    if (!row) return null;
    const contract = typeof row.contract === "string" ? parseMaybeJson(row.contract) : row.contract;
    return {
      contract: contract ?? null,
      mode: typeof contract?.mode === "string" ? contract.mode : null,
      barrierCrossed:
        Boolean(row.barrier_crossed_at) ||
        row.phase === "cross" ||
        contract?.mode === "audit" ||
        contract?.mode === "supplement",
      planVersion: Number(row.plan_version ?? 0),
      round: Number(row.round ?? 0),
      state: String(row.state ?? ""),
    };
  }

  private async assertDocVisible(docId: string): Promise<void> {
    const meta = await this.runtimeMeta();
    if (!meta || meta.mode !== "discovery" || meta.barrierCrossed) return;
    if (this.context.role !== "researcher") return;
    if (!this.context.routeId) return;
    const rows = await this.deps.database.withAccount(this.context.account, async (client) => {
      const result = await client.query(
        `select distinct route_id from swarm_receipt
          where account_id=$1 and run_id=$2 and doc_id=$3
            and op not in ('domain_read')`,
        [this.context.account, this.context.run, docId],
      );
      return result.rows.map((row) => (row.route_id === null ? null : String(row.route_id)));
    });
    const scoped = rows.filter((route): route is string => Boolean(route));
    if (scoped.length > 0 && !scoped.includes(String(this.context.routeId)))
      throw new ApiFailure(
        "KERNEL_ROUTE_FORBIDDEN",
        403,
        "独立阶段不能读取其他路线的文档；屏障跨过之后才可共享。",
      );
  }

  private async resolveTaskForReceipt(): Promise<{
    taskId: string | null;
    routeId: string | null;
    task: { id?: string; targetId?: string | null; dimensionIds?: string[]; routeId?: string | null; owner?: string | null } | null;
  }> {
    const requested = this.context.taskId?.trim() || null;
    const rows = await this.deps.database.withAccount(this.context.account, async (client) => {
      const meta = await client.query(
        `select ref_id, data from swarm_meta
          where account_id=$1 and run_id=$2 and kind='task'`,
        [this.context.account, this.context.run],
      );
      const events = await client.query(
        `select distinct on (data->>'id') data from swarm_event
          where account_id=$1 and run_id=$2 and type='task'
          order by data->>'id', seq desc`,
        [this.context.account, this.context.run],
      );
      return { meta: meta.rows, events: events.rows.map((row) => asRecord(row.data)) };
    });
    const eventById = new Map<string, Record<string, any>>();
    for (const task of rows.events) {
      const id = typeof task.id === "string" ? task.id : "";
      if (id) eventById.set(id, task);
    }
    const buildTask = (id: string, metaData: Record<string, any>, event?: Record<string, any>) => {
      const targetId =
        (typeof metaData.targetId === "string" && metaData.targetId) ||
        (typeof event?.targetId === "string" && event.targetId) ||
        null;
      const dims = Array.isArray(metaData.dimensionIds)
        ? metaData.dimensionIds.map(String)
        : Array.isArray(event?.dimensionIds)
          ? event.dimensionIds.map(String)
          : [];
      const routeId =
        (typeof metaData.routeId === "string" && metaData.routeId) ||
        (typeof event?.routeId === "string" && event.routeId) ||
        null;
      const owner =
        (typeof metaData.owner === "string" && metaData.owner) ||
        (typeof metaData.member === "string" && metaData.member) ||
        (typeof metaData.assignee === "string" && metaData.assignee) ||
        (typeof event?.owner === "string" && event.owner) ||
        null;
      return { id, targetId, dimensionIds: dims, routeId, owner };
    };
    if (requested) {
      const metaRow = rows.meta.find((row) => String(row.ref_id) === requested);
      const metaData = metaRow ? asRecord(metaRow.data) : {};
      const event = eventById.get(requested);
      if (!metaRow && !event)
        throw new ApiFailure("TASK_NOT_FOUND", 404, `任务 ${requested} 不属于本运行。`);
      const task = buildTask(requested, metaData, event);
      if (task.owner && task.owner !== this.context.member && this.context.role !== "lead" && this.context.role !== "critic" && this.context.role !== "verifier")
        throw new ApiFailure("KERNEL_TASK_FORBIDDEN", 403, "不能冒用其他成员的任务身份。");
      return {
        taskId: requested,
        routeId: task.routeId ?? this.context.routeId ?? null,
        task,
      };
    }
    // 缺失 task_id：只按唯一活跃任务归属（同一成员名下，板未完成且未阻塞/停止）。
    const active: ReturnType<typeof buildTask>[] = [];
    for (const row of rows.meta) {
      const id = String(row.ref_id);
      const event = eventById.get(id);
      const task = buildTask(id, asRecord(row.data), event);
      if (task.owner !== this.context.member) continue;
      const metaData = asRecord(row.data);
      const board = String(
        event?.board ?? event?.status ?? metaData.board ?? metaData.status ?? "pending",
      );
      const state = String(event?.state ?? metaData.state ?? "");
      if (board === "completed" || ["delivered", "blocked", "stopped", "failed", "superseded"].includes(state))
        continue;
      active.push(task);
    }
    if (active.length === 1) {
      const only = active[0];
      return { taskId: only.id ?? null, routeId: only.routeId ?? this.context.routeId ?? null, task: only };
    }
    return { taskId: null, routeId: this.context.routeId ?? null, task: null };
  }

  async readDocSection(input: SectionInput): Promise<SectionResult> {
    const probeIdRaw = typeof input.probeId === "string" ? input.probeId.trim() : "";
    if (probeIdRaw) return this.readProbeSidecar(input, probeIdRaw);
    const docId = String(input.docId ?? "").trim();
    if (!docId) throw new ApiFailure("DOC_NOT_FOUND", 404, "缺少文档标识。");
    await this.assertDocVisible(docId);
    const normalizedKey = `doc_section:${docId}:${input.sectionId ?? ""}:${input.offset ?? ""}:${input.limit ?? ""}:${input.cursor ?? ""}`;
    const guard = this.finalizeGuard(this.cachedGuard(null));
    let slice: DocumentSectionSlice;
    try {
      slice = await readDocumentSection(this.context.account, this.context.run, docId, {
        ...(input.sectionId !== undefined ? { sectionId: input.sectionId } : {}),
        ...(input.offset !== undefined ? { offset: input.offset } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      });
    } catch (error) {
      const message = String((error as Error)?.message ?? error).slice(0, 240);
      const code = error instanceof ApiFailure ? error.code : "DOC_SECTION_FAILED";
      await this.writeReceipt({
        op: "doc_section",
        normalizedKey,
        docId: null,
        parentId: input.parentReceiptId ?? null,
        details: { ok: false, docId, error: { code, message }, guard },
      }).catch(() => undefined);
      throw error instanceof ApiFailure ? error : new ApiFailure(code, 500, message);
    }
    const receipt = await this.writeReceipt({
      op: "doc_section",
      normalizedKey,
      docId,
      parentId: input.parentReceiptId ?? null,
      details: {
        ok: true,
        docId,
        sectionId: slice.sectionId,
        sectionNumber: slice.sectionNumber,
        sectionTitle: slice.sectionTitle,
        offset: slice.offset,
        startLine: slice.startLine,
        endLine: slice.endLine,
        cursor: slice.cursor,
        nextCursor: slice.nextCursor,
        totalLines: slice.totalLines,
        excerpt: slice.text.slice(0, 2000),
        locator: {
          ...(slice.sectionTitle ? { section: slice.sectionTitle } : {}),
          lines: `${slice.startLine}-${slice.endLine}`,
          quote: slice.text.slice(0, 400),
        },
        guard,
      },
    });
    return { ...slice, receiptId: receipt.id, guard };
  }

  private async readProbeSidecar(input: SectionInput, probeId: string): Promise<SectionResult> {
    const probeRow = await this.deps.database.withAccount(this.context.account, async (client) => {
      const result = await client.query(
        `select p.id, p.receipt_id, p.target_key, p.requirement_id, p.rule_version,
                p.passed, p.measurements, r.route_id, r.doc_id as receipt_doc_id
           from swarm_probe p
           left join swarm_receipt r
             on r.account_id=p.account_id and r.run_id=p.run_id and r.id=p.receipt_id
          where p.account_id=$1 and p.run_id=$2 and p.id::text=$3 limit 1`,
        [this.context.account, this.context.run, probeId],
      );
      return result.rows[0] ?? null;
    });
    if (!probeRow) throw new ApiFailure("PROBE_NOT_FOUND", 404, "找不到这个探针。");
    const probeRoute = probeRow.route_id ? String(probeRow.route_id) : null;
    const meta = await this.runtimeMeta();
    if (
      meta?.mode === "discovery" &&
      !meta.barrierCrossed &&
      this.context.role === "researcher" &&
      this.context.routeId &&
      probeRoute &&
      probeRoute !== this.context.routeId
    )
      throw new ApiFailure("KERNEL_ROUTE_FORBIDDEN", 403, "独立阶段不能读取其他路线的探针文件。");
    const measurements = asRecord(
      typeof probeRow.measurements === "string"
        ? parseMaybeJson(probeRow.measurements)
        : probeRow.measurements,
    );
    const files = asRecord(measurements.files);
    const primary = asRecord(files.primary);
    const sidecars = asRecord(files.sidecars);
    const sidecarRaw = typeof input.sidecar === "string" ? input.sidecar.trim() : "";
    const sidecar = sidecarRaw || undefined;
    const asset = sidecar ? asRecord(sidecars[sidecar]) : primary;
    if (!asset || typeof asset.storageKey !== "string" || !asset.storageKey)
      throw new ApiFailure("DOC_BODY_MISSING", 404, "这个探针没有可读的本地文件。");
    const readAssetFn = this.deps.preflight?.readAsset ?? readDocumentAsset;
    const bytes = await readAssetFn(this.context.account, this.context.run, asset.storageKey);
    if (!bytes) throw new ApiFailure("DOC_BODY_MISSING", 404, "探针文件不在本机 CAS 中。");
    const text = bytes.toString("utf8").replace(/\r\n?/g, "\n");
    const limit = Math.min(Math.max(Number(input.limit ?? 40) || 40, 1), 200);
    let offset = Math.max(0, Math.trunc(Number(input.offset ?? 0) || 0));
    if (input.cursor && (!Number.isFinite(Number(input.offset)) || input.offset === undefined)) {
      const match = /^line:(\d+)$/.exec(input.cursor);
      if (match) offset = Math.max(0, Number(match[1]) - 1);
    }
    let lines: { line: number; number: number; text: string }[] = [];
    let locator: Record<string, unknown> = {};
    let sectionTitle: string | null = null;
    if (sidecar === "pages.jsonl") {
      const pages = text
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          try {
            return JSON.parse(line) as { page?: number; text?: string };
          } catch {
            return null;
          }
        })
        .filter(Boolean) as { page?: number; text?: string }[];
      const pageSlice = pages.slice(offset, offset + limit);
      lines = pageSlice.map((entry) => ({
        line: Number(entry.page ?? 1),
        number: Number(entry.page ?? 1),
        text: String(entry.text ?? ""),
      }));
      sectionTitle = pageSlice[0]?.page ? `第 ${pageSlice[0].page} 页` : null;
      locator = {
        ...(pageSlice[0]?.page ? { page: Number(pageSlice[0].page) } : {}),
        ...(sectionTitle ? { section: sectionTitle } : {}),
        quote: String(pageSlice[0]?.text ?? "").slice(0, 400),
      };
    } else if (sidecar === "transcript") {
      const cues = (() => {
        try {
          const parsed = JSON.parse(text);
          return Array.isArray(parsed) ? parsed : [];
        } catch {
          return [];
        }
      })() as Array<{ start?: number; end?: number; text?: string }>;
      const cueSlice = cues.slice(offset, offset + limit);
      lines = cueSlice.map((cue, index) => ({
        line: offset + index + 1,
        number: offset + index + 1,
        text: `[${Number(cue.start ?? 0)}-${Number(cue.end ?? 0)}] ${String(cue.text ?? "")}`,
      }));
      sectionTitle = "transcript";
      locator = {
        section: "transcript",
        lines: `${offset + 1}-${offset + cueSlice.length}`,
        quote: String(cueSlice[0]?.text ?? "").slice(0, 400),
        ...(Number.isFinite(Number(cueSlice[0]?.start))
          ? { start: Number(cueSlice[0]?.start), end: Number(cueSlice[0]?.end) }
          : {}),
      };
    } else if (sidecar && ["toc", "headings", "tree", "snippets", "meta"].includes(sidecar)) {
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
      let display: string;
      if (Array.isArray(parsed)) {
        const slice = parsed.slice(offset, offset + limit);
        lines = slice.map((entry, index) => ({
          line: offset + index + 1,
          number: offset + index + 1,
          text: typeof entry === "string" ? entry : JSON.stringify(entry),
        }));
        display = lines.map((entry) => entry.text).join("\n");
        locator = {
          section: sidecar,
          lines: `${offset + 1}-${offset + lines.length}`,
          quote: lines[0]?.text.slice(0, 400) ?? "",
        };
      } else {
        display = parsed === null ? text : JSON.stringify(parsed, null, 2);
        const allLines = display.split("\n");
        const slice = allLines.slice(offset, offset + limit);
        lines = slice.map((line, index) => ({ line: offset + index + 1, number: offset + index + 1, text: line }));
        locator = { section: sidecar, lines: `${offset + 1}-${offset + lines.length}`, quote: slice[0] ?? "" };
      }
      sectionTitle = sidecar;
    } else {
      const allLines = text.split("\n");
      const firstHeading = allLines
        .map((line) => /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line.trim())?.[1]?.trim() ?? "")
        .find(Boolean);
      const slice = allLines.slice(offset, offset + limit);
      lines = slice.map((line, index) => ({ line: offset + index + 1, number: offset + index + 1, text: line }));
      if (sidecar) {
        sectionTitle = sidecar;
      } else {
        sectionTitle =
          firstHeading ||
          (typeof measurements.title === "string" && measurements.title.trim()) ||
          "正文";
      }
      locator = {
        section: sidecar ?? sectionTitle,
        lines: `${offset + 1}-${offset + lines.length}`,
        quote: slice.join("\n").slice(0, 400),
      };
    }
    const totalLines =
      sidecar === "pages.jsonl"
        ? text.split("\n").filter((line) => line.trim()).length
        : sidecar === "transcript"
          ? (() => {
              try {
                const parsed = JSON.parse(text);
                return Array.isArray(parsed) ? parsed.length : 0;
              } catch {
                return 0;
              }
            })()
          : text.split("\n").length;
    const nextOffset = offset + lines.length < totalLines ? offset + lines.length : null;
    const sliceText = lines.map((entry) => entry.text).join("\n");
    const slice: DocumentSectionSlice = {
      docId: String(
        probeRow.receipt_doc_id ?? measurements.docId ?? measurements.observed?.docId ?? "",
      ),
      sectionId: sidecar ?? "primary",
      sectionNumber: 1,
      sectionTitle,
      offset,
      limit,
      startLine: lines[0]?.line ?? offset + 1,
      endLine: lines.at(-1)?.line ?? offset,
      lines,
      text: sliceText,
      numberedText: lines.map((item) => `${item.line}: ${item.text}`).join("\n"),
      nextOffset,
      cursor: nextOffset !== null ? `line:${nextOffset + 1}` : null,
      nextCursor: nextOffset !== null ? `line:${nextOffset + 1}` : null,
      more: nextOffset !== null,
      totalLines,
    };
    const guard = this.finalizeGuard(this.cachedGuard(null));
    const receipt = await this.writeReceipt({
      op: "doc_section",
      normalizedKey: `probe_section:${probeId}:${sidecar ?? "primary"}:${offset}:${limit}`,
      docId: slice.docId || null,
      parentId: input.parentReceiptId ?? String(probeRow.receipt_id),
      details: {
        ok: true,
        docId: slice.docId || null,
        probeId,
        probe_id: probeId,
        sidecar: sidecar ?? "primary",
        offset,
        limit,
        startLine: slice.startLine,
        endLine: slice.endLine,
        sectionTitle,
        locator,
        excerpt: sliceText.slice(0, 2000),
        guard,
      },
    });
    return {
      ...slice,
      receiptId: receipt.id,
      guard,
      probeId,
      sidecar: sidecar ?? "primary",
      locator,
    } as SectionResult;
  }

  async grepDoc(input: GrepInput): Promise<GrepDocResult> {
    const docId = String(input.docId ?? "").trim();
    if (!docId) throw new ApiFailure("DOC_NOT_FOUND", 404, "缺少文档标识。");
    await this.assertDocVisible(docId);
    const normalizedKey = `doc_grep:${docId}:${normalizeQueryText(input.query)}:${input.regex ? "re" : "sub"}:${input.limit ?? ""}:${input.context ?? ""}:${input.caseSensitive ? "cs" : "ci"}`;
    const guard = this.finalizeGuard(this.cachedGuard(null));
    let result: GrepResult;
    try {
      result = await grepDocument(this.context.account, this.context.run, docId, {
        query: input.query,
        ...(input.regex !== undefined ? { regex: input.regex } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.context !== undefined ? { context: input.context } : {}),
        ...(input.caseSensitive !== undefined ? { caseSensitive: input.caseSensitive } : {}),
      });
    } catch (error) {
      const message = String((error as Error)?.message ?? error).slice(0, 240);
      const code = error instanceof ApiFailure ? error.code : "DOC_GREP_FAILED";
      await this.writeReceipt({
        op: "doc_grep",
        normalizedKey,
        docId: null,
        parentId: input.parentReceiptId ?? null,
        details: { ok: false, docId, error: { code, message }, guard },
      }).catch(() => undefined);
      throw error instanceof ApiFailure ? error : new ApiFailure(code, 500, message);
    }
    const receipt = await this.writeReceipt({
      op: "doc_grep",
      normalizedKey,
      docId,
      parentId: input.parentReceiptId ?? null,
      details: {
        ok: true,
        docId,
        query: result.query,
        regex: result.regex,
        total: result.total,
        returned: result.matches.length,
        truncated: result.truncated,
        lines: result.matches.slice(0, 20).map((match) => match.line),
        excerpt: result.matches[0]?.text?.slice(0, 1000) ?? null,
        guard,
      },
    });
    return { ...result, receiptId: receipt.id, guard };
  }

  // ── 地理与天气 ────────────────────────────────────────────────

  async geoPlaces(input: GeoPlacesInput): Promise<GeoPlacesResult> {
    const q = String(input.q ?? "").trim();
    if (!q) throw new ApiFailure("PLACES_QUERY_EMPTY", 400, "地名不能为空。");
    const providerName = input.provider ? String(input.provider) : undefined;
    const nearKey = Array.isArray(input.near)
      ? input.near.map((n) => Number(n).toFixed(5)).join(",")
      : "";
    const normalizedKey = `geo_places:${stableStringify({
      q: normalizeQueryText(q),
      near: nearKey,
      provider: providerName ?? null,
      timezone: input.timezone ?? null,
      limit: input.limit ?? null,
      targetKey: input.targetKey ?? null,
      targetId: input.targetId ?? null,
    })}`;
    const parentId = input.parentReceiptId ?? input.sourceReceiptId ?? null;
    const kind = providerFor({
      ...(providerName ? { provider: providerName } : {}),
      near: input.near ?? null,
      timezone: input.timezone ?? null,
    });
    const domain = kind === "amap" ? "restapi.amap.com" : "api.openrouteservice.org";
    const existing = await this.findCachedReceipt("sense_geo_places", normalizedKey);
    if (existing) {
      const guard = this.finalizeGuard(this.cachedGuard(domain, { duplicate: true }), {
        duplicate: true,
        reasonCode: "duplicate_query",
        gained: false,
      });
      const results = Array.isArray(existing.details.result)
        ? (existing.details.result as SensedPlaceHit[])
        : Array.isArray(existing.details.results)
          ? (existing.details.results as SensedPlaceHit[])
          : [];
      const candidates = this.poiCandidatesFromResults(results);
      const receipt = await this.writeReceipt({
        op: "sense_geo_places",
        normalizedKey,
        parentId,
        details: {
          ok: true,
          duplicate: true,
          originalReceiptId: existing.id,
          targetKey: input.targetKey ?? null,
          targetId: input.targetId ?? null,
          result: results,
          results,
          candidates,
          guard,
        },
      });
      return { receiptId: receipt.id, results, candidates, duplicate: true, guard };
    }
    const soft = await this.softState();
    if (soft.reached) {
      const failure = this.softFailure(soft);
      await this.failReceipt("sense_geo_places", normalizedKey, this.cachedGuard(domain, {
        reasonCode: "soft_watermark",
      }), failure.code, failure.message, { parentId, details: failure.extra ?? {} });
      throw failure;
    }
    const reserved = await this.reserveDomain(domain, this.provenanceOf(input));
    if (!reserved.allowed) {
      const message = `域名 ${domain} 本次运行的新读额度已用完（${reserved.guard.limit} 次）。`;
      await this.failReceipt("sense_geo_places", normalizedKey, reserved.guard, "DOMAIN_READ_LIMIT", message, { parentId });
      throw new ApiFailure("DOMAIN_READ_LIMIT", 409, message, { guard: reserved.guard });
    }
    const placesFn = this.deps.geo?.searchPlaces ?? searchPlaces;
    let results: SensedPlaceHit[];
    try {
      results = await placesFn({
        q,
        near: input.near ?? undefined,
        ...(providerName ? { provider: providerName } : {}),
        ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      });
    } catch (error) {
      const message = String((error as Error)?.message ?? error).slice(0, 240);
      const code = error instanceof ApiFailure ? error.code : "PLACES_UPSTREAM";
      await this.failReceipt("sense_geo_places", normalizedKey, reserved.guard, code, message, {
        parentId,
        details: { providerUnavailable: true },
      });
      throw error instanceof ApiFailure ? error : new ApiFailure(code, 503, message);
    }
    const candidates = this.poiCandidatesFromResults(results);
    const guard = this.finalizeGuard(reserved.guard, {
      gained: this.noteNewEvidence(results.map((hit) => `poi:${hit.provider}:${hit.poiId ?? hit.name}:${hit.wgs84?.join(",") ?? hit.at.join(",")}`)),
    });
    const receipt = await this.writeReceipt({
      op: "sense_geo_places",
      normalizedKey,
      parentId,
      details: {
        ok: true,
        duplicate: false,
        query: q,
        near: input.near ?? null,
        provider: kind,
        targetKey: input.targetKey ?? null,
        targetId: input.targetId ?? null,
        result: results,
        results,
        candidates,
        guard,
      },
    });
    return { receiptId: receipt.id, results, candidates, duplicate: false, guard };
  }

  private poiCandidatesFromResults(results: SensedPlaceHit[]): BusCandidate[] {
    return results.slice(0, 20).map((hit, index) => ({
      id: hit.poiId ?? `poi-${index + 1}`,
      kind: "geo_point",
      title: hit.name,
      poiId: hit.poiId ?? null,
      name: hit.name,
      provider: hit.provider,
      address: hit.address ?? null,
      district: (hit as any).district ?? (hit as any).adname ?? null,
      administrativeArea: {
        province: (hit as any).province ?? null,
        city: (hit as any).city ?? null,
        district: (hit as any).district ?? (hit as any).adname ?? null,
      },
      coordinateSystem: hit.coordinateSystem ?? "WGS84",
      rawDatum: (hit as any).rawDatum ?? hit.rawCrs ?? "WGS84",
      rawCoords: (hit as any).rawCoords ?? hit.rawAt ?? hit.wgs84 ?? hit.at,
      rawCrs: hit.rawCrs,
      rawAt: hit.rawAt,
      wgs84: hit.wgs84 ?? hit.at,
      at: hit.at,
      precision: (hit as any).precision ?? "area",
      queriedAt: hit.queriedAt,
    }));
  }

  async geoRoute(input: GeoRouteInput): Promise<GeoRouteResult> {
    const isMulti = Boolean((input as any).points) || input.kind === "multi";
    const firstPoint: LngLat | null = isMulti
      ? ((input as any).points?.[0]?.at as LngLat | undefined) ?? null
      : (input as any).from ?? null;
    const providerName = !isMulti && typeof (input as any).provider === "string" ? (input as any).provider : undefined;
    const kind = providerFor({
      ...(providerName ? { provider: providerName } : {}),
      near: firstPoint,
      timezone: input.timezone ?? null,
    });
    const domain = kind === "amap" ? "restapi.amap.com" : "api.openrouteservice.org";
    const parentId = input.parentReceiptId ?? input.sourceReceiptId ?? null;
    const routeKeyPayload = isMulti
      ? {
          mode: "multi",
          points: ((input as any).points ?? []).map((p: any) => ({
            name: p.name ?? "",
            at: Array.isArray(p.at) ? p.at.map((n: any) => Number(n).toFixed(5)) : p.at,
          })),
          travelMode: (input as any).mode ?? "auto",
          city: input.city ?? null,
          timezone: input.timezone ?? null,
        }
      : {
          mode: (input as any).mode,
          from: ((input as any).from ?? []).map((n: any) => Number(n).toFixed(5)),
          to: ((input as any).to ?? []).map((n: any) => Number(n).toFixed(5)),
          waypoints: ((input as any).waypoints ?? []).map((pt: any) => (Array.isArray(pt) ? pt.map((n: any) => Number(n).toFixed(5)) : pt)),
          city: input.city ?? null,
          provider: providerName ?? null,
          timezone: input.timezone ?? null,
        };
    const normalizedKey = `geo_route:${stableStringify(routeKeyPayload)}`;
    const existing = await this.findCachedReceipt("sense_geo_route", normalizedKey);
    if (existing) {
      const guard = this.finalizeGuard(this.cachedGuard(domain, { duplicate: true }), {
        duplicate: true,
        reasonCode: "duplicate_query",
        gained: false,
      });
      const result = existing.details.result as SensedRouteResult | SensedMultiStopRoute;
      const receipt = await this.writeReceipt({
        op: "sense_geo_route",
        normalizedKey,
        parentId,
        details: { ok: true, duplicate: true, originalReceiptId: existing.id, result, guard },
      });
      return { receiptId: receipt.id, result, duplicate: true, guard };
    }
    const soft = await this.softState();
    if (soft.reached) {
      const failure = this.softFailure(soft);
      await this.failReceipt("sense_geo_route", normalizedKey, this.cachedGuard(domain, {
        reasonCode: "soft_watermark",
      }), failure.code, failure.message, { parentId, details: failure.extra ?? {} });
      throw failure;
    }
    const reserved = await this.reserveDomain(domain, this.provenanceOf(input));
    if (!reserved.allowed) {
      const message = `域名 ${domain} 本次运行的新读额度已用完（${reserved.guard.limit} 次）。`;
      await this.failReceipt("sense_geo_route", normalizedKey, reserved.guard, "DOMAIN_READ_LIMIT", message, { parentId });
      throw new ApiFailure("DOMAIN_READ_LIMIT", 409, message, { guard: reserved.guard });
    }
    let result: SensedRouteResult | SensedMultiStopRoute;
    try {
      if (isMulti) {
        const multiInput = input as Extract<GeoRouteInput, { points: unknown }>;
        const fn = this.deps.geo?.multiStopRoute ?? multiStopRoute;
        result = await fn({
          points: multiInput.points,
          ...(multiInput.mode ? { mode: multiInput.mode } : {}),
          ...(multiInput.city ? { city: multiInput.city } : {}),
          ...(multiInput.timezone !== undefined ? { timezone: multiInput.timezone } : {}),
        });
      } else {
        const single = input as Extract<GeoRouteInput, { mode: "walking" | "driving" | "transit" }>;
        const base = {
          from: single.from,
          to: single.to,
          ...(single.provider ? { provider: single.provider } : {}),
          ...(single.timezone !== undefined ? { timezone: single.timezone } : {}),
        };
        if (single.mode === "walking") {
          result = await (this.deps.geo?.walkingRoute ?? walkingRoute)(base);
        } else if (single.mode === "driving") {
          result = await (this.deps.geo?.drivingRoute ?? drivingRoute)({
            ...base,
            ...(single.waypoints ? { waypoints: single.waypoints } : {}),
          });
        } else {
          const transitBase = {
            from: single.from,
            to: single.to,
            ...(single.city ? { city: single.city } : {}),
            ...(single.timezone !== undefined ? { timezone: single.timezone } : {}),
          };
          result = await (this.deps.geo?.transitRoute ?? transitRoute)(transitBase);
        }
      }
    } catch (error) {
      const message = String((error as Error)?.message ?? error).slice(0, 240);
      const code = error instanceof ApiFailure ? error.code : "GEO_ROUTE_FAILED";
      await this.failReceipt("sense_geo_route", normalizedKey, reserved.guard, code, message, {
        parentId,
        details: { providerUnavailable: true },
      });
      throw error instanceof ApiFailure ? error : new ApiFailure(code, 503, message);
    }
    const unavailable = "state" in result && result.state === "unavailable";
    const guard = this.finalizeGuard(reserved.guard, {
      reasonCode: unavailable ? "provider_unavailable" : undefined,
      gained: unavailable ? undefined : true,
    });
    const receipt = await this.writeReceipt({
      op: "sense_geo_route",
      normalizedKey,
      parentId,
      details: { ok: !unavailable, duplicate: false, result, guard },
    });
    return { receiptId: receipt.id, result, duplicate: false, guard };
  }

  async weather(input: WeatherBusInput): Promise<WeatherBusResult> {
    const atKey = Array.isArray(input.at)
      ? input.at.map((n) => Number(n).toFixed(5)).join(",")
      : String(input.at ?? "");
    const normalizedKey = `weather:${stableStringify({
      at: atKey,
      timezone: input.timezone,
      day: input.day,
      window: input.window
        ? { start: String(input.window.start), end: String(input.window.end) }
        : null,
    })}`;
    const domain = "api.open-meteo.com";
    const parentId = input.parentReceiptId ?? input.sourceReceiptId ?? null;
    const existing = await this.findCachedReceipt("sense_weather", normalizedKey);
    if (existing) {
      const guard = this.finalizeGuard(this.cachedGuard(domain, { duplicate: true }), {
        duplicate: true,
        reasonCode: "duplicate_query",
        gained: false,
      });
      const result = existing.details.result as SensedWeatherResult;
      const receipt = await this.writeReceipt({
        op: "sense_weather",
        normalizedKey,
        parentId,
        details: { ok: true, duplicate: true, originalReceiptId: existing.id, result, guard },
      });
      return { receiptId: receipt.id, result, duplicate: true, guard };
    }
    const soft = await this.softState();
    if (soft.reached) {
      const failure = this.softFailure(soft);
      await this.failReceipt("sense_weather", normalizedKey, this.cachedGuard(domain, {
        reasonCode: "soft_watermark",
      }), failure.code, failure.message, { parentId, details: failure.extra ?? {} });
      throw failure;
    }
    const reserved = await this.reserveDomain(domain, this.provenanceOf(input));
    if (!reserved.allowed) {
      const message = `域名 ${domain} 本次运行的新读额度已用完（${reserved.guard.limit} 次）。`;
      await this.failReceipt("sense_weather", normalizedKey, reserved.guard, "DOMAIN_READ_LIMIT", message, { parentId });
      throw new ApiFailure("DOMAIN_READ_LIMIT", 409, message, { guard: reserved.guard });
    }
    const weatherFn = this.deps.weather ?? fetchStopWeather;
    let result: SensedWeatherResult;
    try {
      result = await weatherFn({
        at: input.at,
        timezone: input.timezone,
        window: input.window ?? null,
        day: input.day,
        ...(input.transport ? { transport: input.transport } : {}),
        ...(input.now ? { now: input.now } : {}),
        ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
      });
    } catch (error) {
      const message = String((error as Error)?.message ?? error).slice(0, 240);
      const code = error instanceof ApiFailure ? error.code : "WEATHER_FAILED";
      await this.failReceipt("sense_weather", normalizedKey, reserved.guard, code, message, {
        parentId,
        details: { providerUnavailable: true },
      });
      throw error instanceof ApiFailure ? error : new ApiFailure(code, 503, message);
    }
    const failed = result.state === "failed";
    const guard = this.finalizeGuard(reserved.guard, {
      reasonCode: failed ? "provider_unavailable" : undefined,
      gained: failed ? undefined : true,
    });
    const receipt = await this.writeReceipt({
      op: "sense_weather",
      normalizedKey,
      parentId,
      details: {
        ok: !failed,
        duplicate: false,
        query: normalizedKey,
        targetKey: input.targetKey ?? null,
        provider: "open-meteo",
        observedAt: result.observedAt,
        outOfRange: result.outOfRange,
        result,
        guard,
      },
    });
    return { receiptId: receipt.id, result, duplicate: false, guard };
  }

  // ── 机械探针 ──────────────────────────────────────────────────

  private async assertParentReceiptVisible(input: ProbeAssetInput): Promise<void> {
    const parentId =
      (typeof input.parentReceiptId === "string" && input.parentReceiptId) ||
      (typeof input.sourceReceiptId === "string" && input.sourceReceiptId) ||
      null;
    if (!parentId) return;
    const row = await this.deps.database.withAccount(this.context.account, async (client) => {
      const result = await client.query(
        "select route_id, member, op from swarm_receipt where account_id=$1 and run_id=$2 and id=$3 limit 1",
        [this.context.account, this.context.run, parentId],
      );
      return result.rows[0] ?? null;
    });
    if (!row)
      throw new ApiFailure("PROBE_INPUT_INVALID", 422, "父回执不属于本账户本运行。", {
        path: "parentReceiptId",
        reasonCode: "parent_receipt_not_in_run",
        errors: [{ path: "parentReceiptId", message: "父回执不属于本账户本运行。" }],
      });
    const meta = await this.runtimeMeta();
    const route = row.route_id === null || row.route_id === undefined ? null : String(row.route_id);
    if (
      meta?.mode === "discovery" &&
      !meta.barrierCrossed &&
      this.context.role === "researcher" &&
      this.context.routeId &&
      route &&
      route !== this.context.routeId
    )
      throw new ApiFailure("KERNEL_ROUTE_FORBIDDEN", 403, "独立阶段不能引用其他路线的父回执。");
  }

  private async guardProbeRead(url: string, parentReceiptId: string | null, onNetwork: () => void): Promise<void> {
    onNetwork();
    const domain = hostOfUrl(url) || "unknown";
    const soft = await this.softState({ operation: "fetch", url });
    if (soft.reached) {
      const base = this.softFailure(soft);
      const guard = this.cachedGuard(domain, { reasonCode: "soft_watermark" });
      throw new ApiFailure(base.code, base.status, base.message, { ...(base.extra ?? {}), guard });
    }
    const reserved = await this.reserveDomain(domain, Boolean(parentReceiptId));
    if (!reserved.allowed) {
      const message = `域名 ${domain} 本次运行的新读额度已用完（${reserved.guard.limit} 次）。`;
      throw new ApiFailure("DOMAIN_READ_LIMIT", 409, message, {
        guard: reserved.guard,
        reasonCode: "domain_limit",
      });
    }
  }

  private sanitizeProbeValue(value: unknown, depth = 0): unknown {
    if (depth > 12) return null;
    if (value === null || typeof value !== "object") {
      if (typeof value === "string" && /^https?:\/\//i.test(value)) return redactSignedUrl(value);
      return value;
    }
    if (Buffer.isBuffer(value)) return { bytes: value.length, sha256: sha256Hex(value) };
    if (Array.isArray(value)) return value.map((entry) => this.sanitizeProbeValue(entry, depth + 1));
    const privateKeys = new Set([
      "storageKey",
      "storage_key",
      "storagePath",
      "storage_path",
      "snapshotStorageKey",
      "snapshot",
      "treeSnapshot",
      "subtitleSample",
      "raw",
      "headers",
      "cookies",
      "cookie",
      "authorization",
      "token",
      "accessToken",
      "secret",
      "password",
      "apiKey",
      "credential",
      "signedUrl",
      "signature",
      "sig",
    ]);
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (privateKeys.has(key)) continue;
      if (key === "files") {
        const files = asRecord(entry);
        const summarize = (asset: unknown) => {
          const item = asRecord(asset);
          if (!item.hash && !item.bytes) return null;
          return {
            hash: item.hash ?? null,
            bytes: Number(item.bytes ?? 0),
            mimeType: item.mimeType ?? null,
          };
        };
        const sidecarsObj = asRecord(files.sidecars);
        out.files = {
          primary: summarize(files.primary),
          sidecars: Object.fromEntries(
            Object.entries(sidecarsObj).map(([name, asset]) => [name, summarize(asset)]),
          ),
        };
        continue;
      }
      out[key] = this.sanitizeProbeValue(entry, depth + 1);
    }
    return out;
  }

  async probeAsset(input: ProbeAssetInput): Promise<ProbeAssetResult> {
    const runMeta = await this.runtimeMeta();
    const contract = runMeta?.contract?.version === 2 ? runMeta.contract : null;
    let taskInfo: Awaited<ReturnType<SensingBus["resolveTaskForReceipt"]>> = {
      taskId: null,
      routeId: this.context.routeId ?? null,
      task: null,
    };
    let resolved: ProbeAssetInput = { ...input };
    if (contract) {
      if (resolved.ruleVersion !== undefined || resolved.storageKey !== undefined)
        throw new ApiFailure(
          "PROBE_INPUT_INVALID",
          422,
          "探针不接受调用方传入规则版本或 storageKey。",
          {
            path: resolved.ruleVersion !== undefined ? "ruleVersion" : "storageKey",
            reasonCode: "probe_input_conflict",
            errors: [
              {
                path: resolved.ruleVersion !== undefined ? "ruleVersion" : "storageKey",
                message: "探针不接受调用方传入规则版本或 storageKey。",
              },
            ],
          },
        );
      if (resolved.bytes !== undefined && !Buffer.isBuffer(resolved.bytes))
        throw new ApiFailure("PROBE_INPUT_INVALID", 422, "探针只接受宿主本地 Buffer 字节。", {
          path: "bytes",
          reasonCode: "probe_input_conflict",
          errors: [{ path: "bytes", message: "探针只接受宿主本地 Buffer 字节。" }],
        });
      taskInfo = await this.resolveTaskForReceipt();
      if (
        this.context.routeId &&
        taskInfo.routeId &&
        this.context.routeId !== taskInfo.routeId &&
        this.context.role === "researcher"
      )
        throw new ApiFailure("KERNEL_ROUTE_FORBIDDEN", 403, "任务绑定的路线与当前成员路线不一致。");
      await this.assertParentReceiptVisible(resolved);
      resolved = resolveProbe(contract, taskInfo.task as never, resolved);
      // 把任务上下文注入探针请求，供内部可见性裁剪使用。
      resolved.taskId = taskInfo.taskId ?? undefined;
    } else {
      if (resolved.storageKey !== undefined || resolved.ruleVersion !== undefined)
        throw new ApiFailure("PROBE_INPUT_INVALID", 422, "探针不接受调用方传入规则版本或 storageKey。", {
          path: resolved.ruleVersion !== undefined ? "ruleVersion" : "storageKey",
          reasonCode: "probe_input_conflict",
        });
      if (resolved.bytes !== undefined && !Buffer.isBuffer(resolved.bytes))
        throw new ApiFailure("PROBE_INPUT_INVALID", 422, "探针只接受宿主本地 Buffer 字节。", {
          path: "bytes",
          reasonCode: "probe_input_conflict",
        });
      delete resolved.ruleVersion;
      delete resolved.storageKey;
    }
    const kind = resolved.kind;
    const targetKey =
      (typeof resolved.targetKey === "string" && resolved.targetKey.trim()) ||
      GLOBAL_TARGET_KEY;
    const requirementId =
      (typeof resolved.requirementId === "string" && resolved.requirementId.trim()) || "global";
    const ruleVersion = PREFLIGHT_RULE_VERSION;
    const taskId = taskInfo.taskId ?? this.context.taskId ?? null;
    const routeId = taskInfo.routeId ?? this.context.routeId ?? null;
    const parentId = resolved.sourceReceiptId ?? resolved.parentReceiptId ?? null;
    const candidateUrl =
      typeof resolved.url === "string" && resolved.url.trim()
        ? (() => {
            try {
              return normalizeUrl(resolved.url);
            } catch {
              return resolved.url;
            }
          })()
        : null;
    const bytesDigest = Buffer.isBuffer(resolved.bytes) && resolved.bytes.length
      ? sha256Hex(resolved.bytes)
      : null;
    const ruleDigest = sha256Hex(
      stableStringify({
        kind,
        targetKey,
        requirementId,
        filters: {
          minWidth: resolved.minWidth ?? null,
          minHeight: resolved.minHeight ?? null,
          maxBytes: resolved.maxBytes ?? null,
          maxAspectRatio: resolved.maxAspectRatio ?? null,
          minChars: resolved.minChars ?? null,
          maxCount: resolved.maxCount ?? null,
          requireCaptions: resolved.requireCaptions ?? null,
          language: resolved.language ?? null,
          tag: resolved.tag ?? null,
        },
        url: candidateUrl,
        docId: resolved.docId ?? null,
        sourceUrl: resolved.sourceUrl ?? null,
        placeReceiptId: resolved.placeReceiptId ?? resolved.geoReceiptId ?? null,
        poiId: resolved.poiId ?? null,
        poiIndex: resolved.poiIndex ?? null,
        targetName: resolved.targetName ?? null,
        query: resolved.query ?? null,
        targetId: resolved.targetId ?? null,
        claimedAt: resolved.claimedAt ?? null,
        coordinates: resolved.coordinates ?? null,
        at: resolved.at ?? null,
        wgs84: resolved.wgs84 ?? null,
        rawAt: resolved.rawAt ?? null,
        bounds: resolved.bounds ?? null,
        pageUrl: resolved.pageUrl ?? null,
        pageTitle: resolved.pageTitle ?? null,
        author: resolved.author ?? null,
        platform: resolved.platform ?? null,
        bytes: bytesDigest,
        ruleVersion,
      }),
    );
    const callKey = sha256Hex(
      stableStringify({
        member: this.context.member,
        taskId,
        routeId,
        parent: parentId,
        candidate: {
          url: candidateUrl,
          docId: resolved.docId ?? null,
          placeReceiptId: resolved.placeReceiptId ?? resolved.geoReceiptId ?? null,
          poiId: resolved.poiId ?? null,
          bytes: bytesDigest,
        },
        targetKey,
        requirementId,
        kind,
        ruleDigest,
      }),
    );
    const existing = await this.deps.database.withAccount(this.context.account, async (client) => {
      const result = await client.query(
        `select id, details from swarm_receipt
          where account_id=$1 and run_id=$2 and call_key=$3 limit 1`,
        [this.context.account, this.context.run, callKey],
      );
      return result.rows[0] ?? null;
    });
    if (existing) {
      const details = asRecord(parseMaybeJson(existing.details));
      const stored = asRecord(details.result);
      if (Object.keys(stored).length > 0) {
        const storedEvidence = asRecord(stored.evidence);
        const storedMeasurements = asRecord(stored.measurements);
        const docId =
          (typeof storedEvidence.docId === "string" && storedEvidence.docId) ||
          (typeof storedMeasurements.docId === "string" && storedMeasurements.docId) ||
          undefined;
        return {
          ...(stored as unknown as PreflightResult),
          ...(docId ? { docId } : {}),
          ...(details.guard ? { guard: details.guard as GuardReport } : { guard: this.cachedGuard(null) }),
        } as ProbeAssetResult;
      }
    }
    const identity = String(
      candidateUrl ?? resolved.docId ?? resolved.placeReceiptId ?? resolved.geoReceiptId ?? resolved.sourceUrl ?? bytesDigest ?? "",
    );
    const normalizedKey = `probe_asset:${kind}:${targetKey}:${requirementId}:${ruleVersion}:${identity}`;
    const receiptId = randomUUID();
    const baseGuard = this.cachedGuard(
      candidateUrl ? hostOfUrl(candidateUrl) || "unknown" : null,
    );
    await this.writeReceipt({
      id: receiptId,
      op: "probe_asset",
      normalizedKey,
      parentId,
      callKey,
      taskId,
      routeId,
      details: {
        ok: null,
        status: "running",
        duplicate: false,
        kind,
        targetKey,
        requirementId,
        ruleVersion,
        guard: baseGuard,
      },
    });
    const soft = await this.softState({
      operation: "fetch",
      ...(candidateUrl ? { url: candidateUrl } : {}),
    });
    let networkUsed = false;
    const preflightDeps: PreflightDeps = {
      ...(this.deps.preflight ?? {}),
      database: this.deps.preflight?.database ?? this.deps.database,
      beforeRead: async (url, parentReceipt) => {
        await this.guardProbeRead(url, parentReceipt, () => {
          networkUsed = true;
        });
      },
      ...(this.deps.now ? { now: () => new Date(this.deps.now?.() ?? Date.now()) } : {}),
    };
    let result: PreflightResult;
    try {
      result = await runPreflight(
        {
          ...resolved,
          ...(soft.reached ? { allowNetwork: false } : {}),
          account: this.context.account,
          runId: this.context.run,
          receiptId,
          member: this.context.member,
          role: this.context.role,
          routeId,
          independent: Boolean(
            runMeta?.mode === "discovery" && !runMeta.barrierCrossed,
          ),
        } as PreflightRequest,
        preflightDeps,
      );
    } catch (error) {
      const message = String((error as Error)?.message ?? error).slice(0, 240);
      const code = error instanceof ApiFailure ? error.code : "PREFLIGHT_FAILED";
      const reasonCode =
        code === "SOFT_WATERMARK_BLOCKED" || code === "DOMAIN_READ_LIMIT"
          ? code === "SOFT_WATERMARK_BLOCKED"
            ? ("soft_watermark" as const)
            : ("domain_limit" as const)
          : undefined;
      const guard = this.finalizeGuard(this.cachedGuard(candidateUrl ? hostOfUrl(candidateUrl) || "unknown" : null), {
        ...(reasonCode ? { reasonCode } : {}),
        ...(networkUsed ? { gained: false } : {}),
      });
      const existingGuard = error instanceof ApiFailure ? (error.extra as { guard?: GuardReport } | undefined)?.guard : undefined;
      const finalGuard = existingGuard ?? guard;
      await this.updateReceipt(receiptId, {
        ok: false,
        status: "failed",
        duplicate: false,
        kind,
        targetKey,
        requirementId,
        ruleVersion,
        error: { code, message },
        guard: finalGuard,
      }).catch(() => undefined);
      if (error instanceof ApiFailure) {
        if ((error.extra as { guard?: unknown } | undefined)?.guard) throw error;
        throw new ApiFailure(error.code, error.status, error.message, { ...(error.extra ?? {}), guard: finalGuard });
      }
      throw new ApiFailure(code, 500, message, { guard: finalGuard });
    }
    const domain = candidateUrl ? hostOfUrl(candidateUrl) || "unknown" : null;
    const guard = this.finalizeGuard(this.cachedGuard(domain, { duplicate: false }), {
      ...(networkUsed ? { gained: result.passed } : {}),
    });
    const observedObj =
      result.observed && typeof result.observed === "object"
        ? (result.observed as Record<string, unknown>)
        : {};
    const resolvedFinalUrl =
      typeof observedObj.finalUrl === "string"
        ? observedObj.finalUrl
        : typeof observedObj.url === "string"
          ? observedObj.url
          : typeof resolved.url === "string"
            ? resolved.url
            : undefined;
    const resultEvidence = asRecord(
      (result as { evidence?: unknown }).evidence,
    );
    const resultMeasurements = asRecord(result.measurements);
    const resultDocId =
      (typeof resultEvidence.docId === "string" && resultEvidence.docId) ||
      (typeof resultMeasurements.docId === "string" && resultMeasurements.docId) ||
      undefined;
    const sanitizedResult = this.sanitizeProbeValue({
      ...result,
      guard,
    }) as PreflightResult & { guard: GuardReport };
    await this.updateReceipt(
      receiptId,
      {
        ok: result.passed,
        status: "done",
        duplicate: false,
        kind,
        targetKey,
        requirementId,
        ruleVersion,
        probeId: result.probeId,
        passed: result.passed,
        reasonCode: result.reasonCode,
        fieldPath: result.fieldPath,
        ...(resultDocId ? { docId: resultDocId } : {}),
        ...(typeof resolved.url === "string" ? { url: resolved.url } : {}),
        ...(resolvedFinalUrl ? { finalUrl: resolvedFinalUrl } : {}),
        observed: sanitizedResult.observed,
        fieldErrors: sanitizedResult.fieldErrors,
        candidates: sanitizedResult.candidates,
        result: sanitizedResult,
        guard,
      },
      resultDocId ?? null,
    );
    return {
      ...sanitizedResult,
      ...(resultDocId ? { docId: resultDocId } : {}),
      guard,
    } as ProbeAssetResult & { docId?: string };
  }

}

export function createSensingBus(deps: SensingBusDeps, context: SensingContext): SensingBus {
  return new SensingBus(deps, context);
}
