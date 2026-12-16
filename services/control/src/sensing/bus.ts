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
  readDocumentSection,
  storeDocument,
  toDocHandle,
  type DocumentDatabase,
  type DocumentSectionSlice,
  type GrepResult,
  type StoredDocument,
} from "./documents";
import {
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
  GLOBAL_TARGET_KEY,
  PREFLIGHT_RULE_VERSION,
  preflightNeedsNetwork,
  runPreflight,
  type PreflightCandidate,
  type PreflightDeps,
  type PreflightKind,
  type PreflightRequest,
  type PreflightResult,
} from "./preflight";

export const DEFAULT_DOMAIN_READ_LIMIT = 8;
export const STRUCTURED_API_DOMAIN_READ_LIMIT = 32;
export const VERIFIER_RESERVED_READS = 4;
export const SOURCED_DEEP_LINK_RESERVED_READS = 1;
const STRUCTURED_API_DOMAINS = new Set([
  "restapi.amap.com",
  "api.openrouteservice.org",
  "nominatim.openstreetmap.org",
  "api.open-meteo.com",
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
};

export type ReadLinkInput = WebFetchInput & {
  saveImages?: boolean;
  maxImages?: number;
  browserProfileDir?: string;
};

export type DocResult = DocHandle & {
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
};

export type SectionResult = DocumentSectionSlice & {
  receiptId: string;
  guard: GuardReport;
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
  ruleVersion?: string;
  fieldPath?: string;
  url?: string;
  docId?: string;
  sourceUrl?: string;
  bytes?: Buffer;
  allowNetwork?: boolean;
  minWidth?: number;
  minHeight?: number;
  language?: string;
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
};

// ── 模块级守卫状态（单控制面进程内原子计数） ─────────────────────

type DomainState = { base: number; verifier: number; deepLink: number };
type RouteState = { hits: number; zeroGainStreak: number };

const domainUsage = new Map<string, DomainState>();
const routeUsage = new Map<string, RouteState>();
const seenEvidence = new Map<string, Set<string>>();
const inflightFetches = new Map<string, Promise<{ handle: DocHandle; docId: string }>>();

const sha256Hex = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");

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

  private reserveDomain(
    domain: string,
    provenance: boolean,
  ): { allowed: boolean; guard: GuardReport } {
    const state = this.domainState(domain);
    const baseLimit = this.limitFor(domain);
    const isVerifier = this.context.role === "verifier";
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
    if (allowed) this.routeState().hits += 1;
    const total = state.base + state.verifier + state.deepLink;
    const effectiveLimit =
      baseLimit + (isVerifier ? this.verifierReserve : 0) + (via === "deep" ? this.deepLinkReserve : 0);
    const route = this.routeState();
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

  private async softState(): Promise<SoftWatermarkDecision> {
    if (!this.deps.softWatermark) return { reached: false };
    const result = await this.deps.softWatermark({
      account: this.context.account,
      dossier: this.context.dossier,
      run: this.context.run,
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
  }): Promise<{ id: string; observedAt: string }> {
    const id = input.id ?? randomUUID();
    const observedAt = new Date(this.deps.now?.() ?? Date.now()).toISOString();
    await this.deps.database.withAccount(this.context.account, async (client) => {
      await client.query(
        `insert into swarm_receipt (
           account_id, run_id, id, member, session_id, task_id, route_id, parent_id,
           op, normalized_key, doc_id, observed_at, details, call_key
         ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::timestamptz,$13::jsonb,$14)`,
        [
          this.context.account,
          this.context.run,
          id,
          this.context.member,
          this.context.sessionId ?? null,
          this.context.taskId ?? null,
          this.context.routeId ?? null,
          input.parentId ? input.parentId.slice(0, 200) : null,
          input.op.slice(0, 120),
          input.normalizedKey.slice(0, 4000),
          input.docId ?? null,
          observedAt,
          JSON.stringify(input.details),
          input.callKey ?? null,
        ],
      );
    });
    return { id, observedAt };
  }

  private async updateReceipt(id: string, details: Record<string, unknown>): Promise<void> {
    await this.deps.database.withAccount(this.context.account, async (client) => {
      await client.query(
        `update swarm_receipt set details=$4::jsonb
          where account_id=$1 and run_id=$2 and id=$3`,
        [this.context.account, this.context.run, id, JSON.stringify(details)],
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
    const reserved = this.reserveDomain(this.deps.web.providerHost || "web_search", this.provenanceOf(input));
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
    const reserved = this.reserveDomain(domain, this.provenanceOf(input));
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
      const reserved = this.reserveDomain(domain, this.provenanceOf(input));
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

  async webFetch(input: WebFetchInput): Promise<DocResult> {
    const rawUrl = String(input.url ?? "").trim();
    if (!rawUrl) throw new ApiFailure("FETCH_URL_INVALID", 400, "缺少要抓取的 URL。");
    const urlKey = normalizeUrl(rawUrl);
    const domain = hostOfUrl(urlKey) || "unknown";
    const readProfile = String(input.readProfile ?? "default").trim().slice(0, 80) || "default";
    const parentId = input.parentReceiptId ?? input.sourceReceiptId ?? null;
    const normalizedKey = `${urlKey}|${readProfile}`;
    const cached = await this.loadCachedDocument(urlKey, readProfile);
    if (cached) {
      const { handle, guard } = this.cachedDocResult(cached, domain, true);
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
          guard,
        },
      });
      return { ...handle, receiptId: receipt.id, cached: true, duplicate: true, guard };
    }
    const soft = await this.softState();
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
      const reserved = this.reserveDomain(domain, this.provenanceOf(input));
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
        });
        if (!outcome.ok) {
          throw new ApiFailure(outcome.code, apiStatusOf(outcome.status), outcome.message);
        }
        const payload = outcome.payload ?? {};
        const content = typeof payload.content === "string" ? payload.content : "";
        const finalUrl = safeNormalizeUrl(payload.url ?? urlKey) || urlKey;
        const title = typeof payload.title === "string" ? payload.title : "";
        const candidates = extractMarkdownCandidates(content, finalUrl);
        const handle = await storeDocument({
          account: this.context.account,
          runId: this.context.run,
          url: urlKey,
          urlKey,
          finalUrl,
          readProfile,
          title,
          markdown: content,
          body: content,
          candidates,
          chain: [{ url: urlKey, status: 200, ...(finalUrl !== urlKey ? { location: finalUrl } : {}) }],
          httpStatus: 200,
          mimeType: "text/markdown",
        });
        return { handle, docId: handle.id };
      })();
      inflightFetches.set(inflightKey, shared);
      shared.finally(() => {
        if (inflightFetches.get(inflightKey) === shared) inflightFetches.delete(inflightKey);
      }).catch(() => undefined);
    }
    let fetched: { handle: DocHandle; docId: string };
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
        guard,
      },
    });
    return {
      ...fetched.handle,
      receiptId: receipt.id,
      cached: false,
      duplicate,
      guard,
    };
  }

  async readLink(input: ReadLinkInput): Promise<DocResult> {
    const rawUrl = String(input.url ?? "").trim();
    if (!rawUrl) throw new ApiFailure("LINK_URL_INVALID", 400, "缺少要读取的链接。");
    const urlKey = normalizeUrl(rawUrl);
    const domain = hostOfUrl(urlKey) || "unknown";
    const readProfile = String(input.readProfile ?? "default").trim().slice(0, 80) || "default";
    const parentId = input.parentReceiptId ?? input.sourceReceiptId ?? null;
    const normalizedKey = `read_link:${urlKey}|${readProfile}`;
    const cached = await this.loadCachedDocument(urlKey, readProfile);
    if (cached) {
      const { handle, guard } = this.cachedDocResult(cached, domain, true);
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
          guard,
        },
      });
      return { ...handle, receiptId: receipt.id, cached: true, duplicate: true, guard };
    }
    const soft = await this.softState();
    if (soft.reached) {
      const failure = this.softFailure(soft);
      await this.failReceipt("read_link", normalizedKey, this.cachedGuard(domain, {
        reasonCode: "soft_watermark",
      }), failure.code, failure.message, { parentId, details: { ...failure.extra ?? {}, url: urlKey } });
      throw failure;
    }
    const reserved = this.reserveDomain(domain, this.provenanceOf(input));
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
      const code = result.needsLogin ? "LOGIN_REQUIRED" : result.captchaBlocked ? "CAPTCHA_BLOCKED" : "LINK_READ_FAILED";
      const guard = this.finalizeGuard(reserved.guard, {
        reasonCode:
          result.needsLogin || result.captchaBlocked ? "login_required" : "provider_unavailable",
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
          error: { code, message: result.message },
          guard,
        },
      });
      throw new ApiFailure(code, result.needsLogin || result.captchaBlocked ? 409 : 503, result.message, {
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
        chain: [{ url: urlKey, status: 200, ...(result.finalUrl ? { location: result.finalUrl } : {}) }],
        httpStatus: 200,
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
        platform: result.platform,
        title: handle.title,
        candidateCount: candidates.length,
        guard,
      },
    });
    return { ...handle, receiptId: receipt.id, cached: false, duplicate: false, guard };
  }

  async readDocSection(input: SectionInput): Promise<SectionResult> {
    const docId = String(input.docId ?? "").trim();
    if (!docId) throw new ApiFailure("DOC_NOT_FOUND", 404, "缺少文档标识。");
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
        guard,
      },
    });
    return { ...slice, receiptId: receipt.id, guard };
  }

  async grepDoc(input: GrepInput): Promise<GrepDocResult> {
    const docId = String(input.docId ?? "").trim();
    if (!docId) throw new ApiFailure("DOC_NOT_FOUND", 404, "缺少文档标识。");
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
    const reserved = this.reserveDomain(domain, this.provenanceOf(input));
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
      rawCrs: hit.rawCrs,
      rawAt: hit.rawAt,
      wgs84: hit.wgs84 ?? hit.at,
      at: hit.at,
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
    const reserved = this.reserveDomain(domain, this.provenanceOf(input));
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
    const reserved = this.reserveDomain(domain, this.provenanceOf(input));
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

  async probeAsset(input: ProbeAssetInput): Promise<ProbeAssetResult> {
    const kind = input.kind;
    const targetKey =
      (typeof input.targetKey === "string" && input.targetKey.trim()) || GLOBAL_TARGET_KEY;
    const requirementId =
      (typeof input.requirementId === "string" && input.requirementId.trim()) || "global";
    const ruleVersion =
      (typeof input.ruleVersion === "string" && input.ruleVersion.trim()) || PREFLIGHT_RULE_VERSION;
    const bytesDigest = Buffer.isBuffer(input.bytes) && input.bytes.length
      ? sha256Hex(input.bytes).slice(0, 16)
      : "";
    const identity = String(
      input.url ?? input.docId ?? input.placeReceiptId ?? input.geoReceiptId ?? input.sourceUrl ?? bytesDigest,
    );
    const normalizedKey = `probe_asset:${kind}:${targetKey}:${requirementId}:${ruleVersion}:${identity}`;
    const parentId = input.sourceReceiptId ?? input.parentReceiptId ?? null;
    const needsNetwork = preflightNeedsNetwork({
      account: this.context.account,
      runId: this.context.run,
      receiptId: "pending",
      ...input,
    } as PreflightRequest);
    const soft = await this.softState();
    let reservedGuard = this.cachedGuard(
      needsNetwork && input.url ? hostOfUrl(input.url) || "unknown" : null,
    );
    if (needsNetwork) {
      const domain = input.url ? hostOfUrl(input.url) || "unknown" : "unknown";
      if (soft.reached) {
        const failure = this.softFailure(soft);
        const guard = this.finalizeGuard(
          this.cachedGuard(domain, { reasonCode: "soft_watermark" }),
          { reasonCode: "soft_watermark", gained: false },
        );
        await this.writeReceipt({
          op: "probe_asset",
          normalizedKey,
          parentId,
          details: { ok: false, kind, targetKey, requirementId, ruleVersion, error: { code: failure.code, message: failure.message }, guard },
        });
        throw failure;
      }
      const reserved = this.reserveDomain(domain, Boolean(parentId));
      if (!reserved.allowed) {
        const message = `域名 ${domain} 本次运行的新读额度已用完（${reserved.guard.limit} 次）。`;
        await this.failReceipt("probe_asset", normalizedKey, reserved.guard, "DOMAIN_READ_LIMIT", message, {
          parentId,
          details: { kind, targetKey, requirementId, ruleVersion },
        });
        throw new ApiFailure("DOMAIN_READ_LIMIT", 409, message, { guard: reserved.guard });
      }
      reservedGuard = reserved.guard;
    }
    const receiptId = randomUUID();
    const baseGuard = this.finalizeGuard(reservedGuard);
    await this.writeReceipt({
      id: receiptId,
      op: "probe_asset",
      normalizedKey,
      parentId,
      details: {
        ok: null,
        status: "running",
        kind,
        targetKey,
        requirementId,
        ruleVersion,
        guard: baseGuard,
      },
    });
    const preflightDeps: PreflightDeps = {
      ...(this.deps.preflight ?? {}),
      database: this.deps.preflight?.database ?? this.deps.database,
      ...(this.deps.now ? { now: () => new Date(this.deps.now?.() ?? Date.now()) } : {}),
    };
    let result: PreflightResult;
    try {
      result = await runPreflight(
        {
          ...input,
          ...(soft.reached ? { allowNetwork: false } : {}),
          account: this.context.account,
          runId: this.context.run,
          receiptId,
        } as PreflightRequest,
        preflightDeps,
      );
    } catch (error) {
      const message = String((error as Error)?.message ?? error).slice(0, 240);
      const code = error instanceof ApiFailure ? error.code : "PREFLIGHT_FAILED";
      const guard = this.finalizeGuard(baseGuard, {
        ...(code === "SOFT_WATERMARK_BLOCKED" ? { reasonCode: "soft_watermark" as const } : {}),
      });
      await this.updateReceipt(receiptId, {
        ok: false,
        kind,
        targetKey,
        requirementId,
        ruleVersion,
        error: { code, message },
        guard,
      }).catch(() => undefined);
      throw error instanceof ApiFailure ? error : new ApiFailure(code, 500, message);
    }
    const guard = this.finalizeGuard(baseGuard, {
      gained: needsNetwork ? result.passed : undefined,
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
          : typeof input.url === "string"
            ? input.url
            : undefined;
    await this.updateReceipt(receiptId, {
      ok: result.passed,
      kind,
      targetKey,
      requirementId,
      ruleVersion,
      probeId: result.probeId,
      passed: result.passed,
      reasonCode: result.reasonCode,
      fieldPath: result.fieldPath,
      ...(typeof input.url === "string" ? { url: input.url } : {}),
      ...(resolvedFinalUrl ? { finalUrl: resolvedFinalUrl } : {}),
      observed: result.observed,
      candidates: result.candidates,
      guard,
    });
    return { ...result, guard };
  }
}

export function createSensingBus(deps: SensingBusDeps, context: SensingContext): SensingBus {
  return new SensingBus(deps, context);
}
