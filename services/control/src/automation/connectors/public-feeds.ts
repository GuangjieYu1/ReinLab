/**
 * 56 · AUTO 公开活体数据源连接器（Batch 2）。
 *
 * 固定 HTTPS 主机白名单：opensky-network.org / hacker-news.firebaseio.com / export.arxiv.org。
 * 单请求 8 秒超时、4 MiB 上限、不跟随重定向、尊重 Retry-After；
 * 所有网络调用均由 worker 在 Postgres 事务之外调用，成功响应原文由 worker 固化进
 * input_manifest_cas 与 CAS，回放/样本试跑不再联网。
 */
import { canonicalJson, hashCanonical } from "../common";

export const PUBLIC_CONNECTORS = [
  "opensky",
  "hn",
  "arxiv",
  "baidu_hot",
  "bilibili_hot",
] as const;
export type PublicConnector = (typeof PUBLIC_CONNECTORS)[number];
export type PublicFetchStatus = "ok" | "stale" | "partial" | "failed";

export const PUBLIC_FEED_HOSTS: Record<PublicConnector, string> = {
  opensky: "opensky-network.org",
  hn: "hacker-news.firebaseio.com",
  arxiv: "export.arxiv.org",
  baidu_hot: "top.baidu.com",
  bilibili_hot: "api.bilibili.com",
};

export const OPENSKY_BBOX = {
  lamin: 45.8,
  lomin: 5.9,
  lamax: 47.8,
  lomax: 10.5,
} as const;
export const OPENSKY_URL =
  `https://opensky-network.org/api/states/all?lamin=${OPENSKY_BBOX.lamin}&lomin=${OPENSKY_BBOX.lomin}&lamax=${OPENSKY_BBOX.lamax}&lomax=${OPENSKY_BBOX.lomax}`;
export const HN_NEWSTORIES_URL = "https://hacker-news.firebaseio.com/v0/newstories.json";
export const HN_TOPSTORIES_URL = "https://hacker-news.firebaseio.com/v0/topstories.json";
export const HN_ITEM_URL_PREFIX = "https://hacker-news.firebaseio.com/v0/item/";
export const ARXIV_URL =
  "https://export.arxiv.org/api/query?search_query=cat:cs.AI+OR+cat:cs.LG&sortBy=submittedDate&sortOrder=descending&max_results=12";
export const BAIDU_HOT_URL =
  "https://top.baidu.com/api/board?platform=wise&tab=realtime";
export const BILIBILI_HOT_URL =
  "https://api.bilibili.com/x/web-interface/popular?ps=15&pn=1";

export const DEFAULT_TIMEOUT_MS = 8_000;
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_HN_LIMIT = 15;
export const DEFAULT_HN_CONCURRENCY = 2;
export const DEFAULT_ARXIV_MIN_INTERVAL_MS = 3_000;

export type PublicFetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type PublicFeedOptions = {
  fetch?: PublicFetchLike;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  maxBytes?: number;
  hnLimit?: number;
  hnConcurrency?: number;
  arxivMinIntervalMs?: number;
  respectCooldown?: boolean;
};

export type PublicFeedRequest = {
  url: string;
  host: string;
  statusCode: number | null;
  ok: boolean;
  fetchedAt: string;
  sourceAt: string | null;
  latencyMs: number;
  bytes: number;
  error?: string;
  retryAfterSec?: number;
  bodyText?: string;
  bodyHash?: string;
};

export type PublicFeedRecord = {
  dataset: string;
  sourceKey: string;
  revision: number;
  eventTime: string;
  availableAt: string;
  entityKey: string;
  metric: string;
  value: number;
  unit: string;
  payload: Record<string, unknown>;
  contentHash: string;
};

export type PublicFeedResult = {
  connector: PublicConnector;
  status: PublicFetchStatus;
  fetchedAt: string;
  sourceAt: string | null;
  httpStatus: number | null;
  latencyMs: number;
  retryAfterSec?: number;
  failures: string[];
  requests: PublicFeedRequest[];
  records: PublicFeedRecord[];
  coverage: Record<string, unknown>;
};

export function datasetKeyForConnector(connector: PublicConnector): string {
  return `public:${connector}`;
}

export function defaultPublicFetch(): PublicFetchLike {
  return (input, init) => {
    const real = (globalThis as { fetch?: PublicFetchLike }).fetch;
    if (typeof real !== "function") throw new Error("FETCH_UNAVAILABLE");
    return real(input, init);
  };
}

const cooldownUntilByHost = new Map<string, number>();

export function resetPublicFeedRateLimits(): void {
  cooldownUntilByHost.clear();
}

export function resetPublicFeedState(): void {
  cooldownUntilByHost.clear();
  lastArxivRequestAt = null;
}
let lastArxivRequestAt: number | null = null;

class PublicFeedError extends Error {
  constructor(
    readonly code: string,
    message = code,
  ) {
    super(message);
  }
}

function isoNow(now: () => number): string {
  return new Date(now()).toISOString();
}

function parseRetryAfter(value: string | null, nowMs: number): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) ? Math.max(0, Math.ceil(seconds)) : null;
  }
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.ceil((at - nowMs) / 1000));
}

function allowedUrl(raw: string, connector: PublicConnector): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new PublicFeedError("URL_INVALID", "无法解析目标 URL。");
  }
  if (url.protocol !== "https:")
    throw new PublicFeedError("URL_FORBIDDEN", "公开数据源只允许 HTTPS。");
  if (url.hostname !== PUBLIC_FEED_HOSTS[connector])
    throw new PublicFeedError("HOST_FORBIDDEN", `目标主机不在白名单：${url.hostname}`);
  return url;
}

async function readResponseBody(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; bytes: number }> {
  const declared = Number(response.headers?.get?.("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes)
    throw new PublicFeedError("RESPONSE_TOO_LARGE", `响应超过 ${maxBytes} 字节上限。`);
  const body = response.body as ReadableStream<Uint8Array> | null | undefined;
  if (body && typeof (body as any).getReader === "function") {
    const reader = (body as any).getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            try {
              await reader.cancel();
            } catch {
              /* ignore cancel errors */
            }
            throw new PublicFeedError("RESPONSE_TOO_LARGE", `响应超过 ${maxBytes} 字节上限。`);
          }
          chunks.push(value);
        }
      }
    } finally {
      try {
        reader.releaseLock?.();
      } catch {
        /* ignore */
      }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { text: new TextDecoder("utf-8").decode(merged), bytes: total };
  }
  if (typeof (response as any).arrayBuffer === "function") {
    const buf = await (response as any).arrayBuffer();
    if (buf.byteLength > maxBytes)
      throw new PublicFeedError("RESPONSE_TOO_LARGE", `响应超过 ${maxBytes} 字节上限。`);
    return {
      text: new TextDecoder("utf-8").decode(new Uint8Array(buf)),
      bytes: buf.byteLength,
    };
  }
  const text = await response.text();
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > maxBytes)
    throw new PublicFeedError("RESPONSE_TOO_LARGE", `响应超过 ${maxBytes} 字节上限。`);
  return { text, bytes };
}

async function requestUrl(
  connector: PublicConnector,
  url: string,
  options: PublicFeedOptions & { now: () => number; fetch: PublicFetchLike },
): Promise<PublicFeedRequest> {
  const host = PUBLIC_FEED_HOSTS[connector];
  const now = options.now;
  const maxBytes = options.maxBytes ?? MAX_RESPONSE_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const startedAt = now();
  const fetchedAt = new Date(startedAt).toISOString();
  const parsed = allowedUrl(url, connector);
  const cooldownUntil = cooldownUntilByHost.get(parsed.hostname) ?? 0;
  if (options.respectCooldown !== false && cooldownUntil > startedAt) {
    const retryAfterSec = Math.max(1, Math.ceil((cooldownUntil - startedAt) / 1000));
    return {
      url,
      host,
      statusCode: 429,
      ok: false,
      fetchedAt,
      sourceAt: null,
      latencyMs: 0,
      bytes: 0,
      error: "RATE_LIMITED_COOLDOWN",
      retryAfterSec,
    };
  }
  if (connector === "arxiv") {
    const minInterval = options.arxivMinIntervalMs ?? DEFAULT_ARXIV_MIN_INTERVAL_MS;
    if (lastArxivRequestAt !== null && minInterval > 0) {
      const waitMs = lastArxivRequestAt + minInterval - now();
      if (waitMs > 0) await (options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(waitMs);
    }
    lastArxivRequestAt = now();
  }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new PublicFeedError("TIMEOUT", `单请求超过 ${timeoutMs}ms 超时。`));
    }, timeoutMs);
    (timer as any).unref?.();
  });
  try {
    const response = await Promise.race([
      options.fetch(url, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          Accept: "application/json, application/atom+xml, text/xml, */*",
          "User-Agent": "ReinLab-Automation/1.0",
        },
      }),
      timeoutPromise,
    ]);
    if (response.status >= 300 && response.status < 400)
      throw new PublicFeedError("REDIRECT_BLOCKED", `拒绝跟随重定向 HTTP ${response.status}。`);
    const retryAfterSec = parseRetryAfter(response.headers?.get?.("retry-after") ?? null, now());
    if (retryAfterSec !== null && retryAfterSec > 0 && (response.status === 429 || response.status === 503))
      cooldownUntilByHost.set(parsed.hostname, now() + retryAfterSec * 1000);
    if (!response.ok) {
      let error = `HTTP_${response.status}`;
      if (response.status === 429) error = "RATE_LIMITED";
      return {
        url,
        host,
        statusCode: response.status,
        ok: false,
        fetchedAt,
        sourceAt: response.headers?.get?.("date")
          ? new Date(response.headers.get("date")!).toISOString()
          : null,
        latencyMs: Math.max(0, now() - startedAt),
        bytes: 0,
        error,
        ...(retryAfterSec !== null ? { retryAfterSec } : {}),
      };
    }
    const read = await Promise.race([readResponseBody(response, maxBytes), timeoutPromise]);
    const sourceAtHeader = response.headers?.get?.("date");
    let sourceAt: string | null = null;
    if (sourceAtHeader) {
      const t = Date.parse(sourceAtHeader);
      if (!Number.isNaN(t)) sourceAt = new Date(t).toISOString();
    }
    return {
      url,
      host,
      statusCode: response.status,
      ok: true,
      fetchedAt,
      sourceAt,
      latencyMs: Math.max(0, now() - startedAt),
      bytes: read.bytes,
      bodyText: read.text,
      bodyHash: hashCanonical(read.text),
      ...(retryAfterSec !== null ? { retryAfterSec } : {}),
    };
  } catch (error) {
    const code =
      error instanceof PublicFeedError
        ? error.code
        : (error as { name?: string })?.name === "AbortError"
          ? "ABORTED"
          : "NETWORK_ERROR";
    return {
      url,
      host,
      statusCode: null,
      ok: false,
      fetchedAt,
      sourceAt: null,
      latencyMs: Math.max(0, now() - startedAt),
      bytes: 0,
      error: code,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function combineStatus(statuses: PublicFetchStatus[]): PublicFetchStatus {
  if (!statuses.length) return "failed";
  if (statuses.every((s) => s === "ok")) return "ok";
  if (statuses.every((s) => s === "stale")) return "stale";
  if (statuses.every((s) => s === "failed")) return "failed";
  if (statuses.some((s) => s === "ok")) return "partial";
  if (statuses.some((s) => s === "partial")) return "partial";
  if (statuses.some((s) => s === "stale")) return "stale";
  return "failed";
}

function makeRecord(input: {
  connector: PublicConnector;
  sourceKey: string;
  revision?: number;
  eventTime: string;
  availableAt: string;
  entityKey: string;
  metric: string;
  value: number;
  unit: string;
  payload: Record<string, unknown>;
}): PublicFeedRecord {
  const dataset = datasetKeyForConnector(input.connector);
  const record = {
    dataset,
    sourceKey: input.sourceKey,
    revision: input.revision ?? 1,
    eventTime: input.eventTime,
    availableAt: input.availableAt,
    entityKey: input.entityKey,
    metric: input.metric,
    value: input.value,
    unit: input.unit,
    payload: input.payload,
  };
  return {
    ...record,
    contentHash: hashCanonical(record),
  };
}

function finiteOrNull(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number(dec);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function stripTags(input: string): string {
  return decodeXmlEntities(input.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

function canonicalizeHttpsUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (!/^https?:$/.test(url.protocol)) return raw.trim();
    url.hash = "";
    url.hostname = url.hostname.toLowerCase().replace(/^www\./, "");
    const drop = new Set([
      "utm_source",
      "utm_medium",
      "utm_campaign",
      "utm_term",
      "utm_content",
      "ref",
      "fbclid",
      "gclid",
    ]);
    for (const key of [...url.searchParams.keys()]) {
      if (drop.has(key.toLowerCase()) || /^utm_/i.test(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, "");
    url.protocol = "https:";
    return url.toString();
  } catch {
    return raw.trim();
  }
}

export function canonicalizeUrl(raw: string): string {
  return canonicalizeHttpsUrl(raw);
}

export type OpenSkyStandardizeInput = {
  payload: unknown;
  fetchedAt: string;
  observedAtMs: number;
};

export function standardizeOpenSky(input: OpenSkyStandardizeInput): {
  records: PublicFeedRecord[];
  coverage: Record<string, unknown>;
} {
  const raw = input.payload as { time?: unknown; states?: unknown } | null;
  const responseTimeSec = finiteOrNull(raw?.time) ?? Math.floor(input.observedAtMs / 1000);
  const states = Array.isArray(raw?.states) ? (raw!.states as unknown[]) : [];
  const records: PublicFeedRecord[] = [];
  const seen = new Set<string>();
  let invalidPosition = 0;
  let staleCount = 0;
  let duplicateCount = 0;
  const aircraftPositions = new Map<string, { time: number; lat: number; lon: number }[]>();
  for (const rawState of states) {
    if (!Array.isArray(rawState)) continue;
    const icao24 = String(rawState[0] ?? "").trim().toLowerCase();
    if (!icao24) continue;
    const callsign = rawState[1] === null || rawState[1] === undefined ? "" : String(rawState[1]).trim();
    const originCountry =
      rawState[2] === null || rawState[2] === undefined ? null : String(rawState[2]);
    const timePosition = finiteOrNull(rawState[3]);
    const lastContact = finiteOrNull(rawState[4]);
    const longitude = finiteOrNull(rawState[5]);
    const latitude = finiteOrNull(rawState[6]);
    const baroAltitude = finiteOrNull(rawState[7]);
    const onGround = typeof rawState[8] === "boolean" ? rawState[8] : null;
    const velocity = finiteOrNull(rawState[9]);
    const trueTrack = finiteOrNull(rawState[10]);
    const verticalRate = finiteOrNull(rawState[11]);
    const geoAltitude = finiteOrNull(rawState[13]);
    const positionValid =
      longitude !== null &&
      latitude !== null &&
      longitude >= -180 &&
      longitude <= 180 &&
      latitude >= -90 &&
      latitude <= 90;
    const positionMs = timePosition !== null ? timePosition * 1000 : null;
    const ageSec = positionMs !== null ? responseTimeSec - positionMs / 1000 : null;
    const fresh =
      positionValid && positionMs !== null && Number.isFinite(ageSec!)
        ? ageSec! <= 120 && ageSec! >= -60
        : false;
    if (!positionValid) invalidPosition += 1;
    else if (!fresh) staleCount += 1;
    const positionTimeIso =
      positionMs !== null && Number.isFinite(positionMs)
        ? new Date(positionMs).toISOString()
        : null;
    const eventTime =
      positionTimeIso ??
      new Date(
        (lastContact !== null ? lastContact * 1000 : responseTimeSec * 1000),
      ).toISOString();
    const sourceKey = `opensky:${icao24}:${timePosition ?? "na"}:${lastContact ?? "na"}`;
    if (seen.has(sourceKey)) {
      duplicateCount += 1;
      continue;
    }
    seen.add(sourceKey);
    const rawEvidence = JSON.stringify({
      icao24,
      callsign,
      time_position: timePosition,
      last_contact: lastContact,
      longitude,
      latitude,
      on_ground: onGround,
      velocity,
      true_track: trueTrack,
      vertical_rate: verticalRate,
      geo_altitude: geoAltitude,
      baro_altitude: baroAltitude,
      origin_country: originCountry,
      response_time: responseTimeSec,
    }).slice(0, 2000);
    const record = makeRecord({
      connector: "opensky",
      sourceKey,
      eventTime,
      availableAt: input.fetchedAt,
      entityKey: icao24,
      metric: "velocity",
      value: velocity ?? 0,
      unit: "m/s",
      payload: {
        icao24,
        callsign,
        originCountry,
        positionTime: positionTimeIso,
        longitude,
        latitude,
        onGround,
        velocity,
        trueTrack,
        verticalRate,
        geoAltitude,
        baroAltitude,
        positionValid,
        fresh,
        raw_evidence: rawEvidence,
        region: "central-europe",
      },
    });
    records.push(record);
    if (positionValid && positionMs !== null) {
      const list = aircraftPositions.get(icao24) ?? [];
      list.push({ time: positionMs, lat: latitude!, lon: longitude! });
      aircraftPositions.set(icao24, list);
    }
  }
  const totalAircraft = aircraftPositions.size;
  let trackedAircraft = 0;
  for (const points of aircraftPositions.values()) {
    const sorted = [...points].sort((a, b) => a.time - b.time);
    if (sorted.length < 2) continue;
    let contiguous = true;
    for (let i = 1; i < sorted.length; i += 1) {
      if ((sorted[i]!.time - sorted[i - 1]!.time) / 1000 > 120) {
        contiguous = false;
        break;
      }
    }
    if (contiguous) trackedAircraft += 1;
  }
  const trajectoryCoverage =
    totalAircraft === 0 || trackedAircraft === 0
      ? "unknown"
      : Math.round((trackedAircraft / totalAircraft) * 10_000) / 10_000;
  return {
    records,
    coverage: {
      responseTime: new Date(responseTimeSec * 1000).toISOString(),
      statesReturned: states.length,
      parsed: records.length,
      validPositions: records.filter((r) => r.payload.positionValid === true).length,
      freshPositions: records.filter((r) => r.payload.positionValid === true && r.payload.fresh === true).length,
      invalidPositions: invalidPosition,
      staleOrMissingPosition: staleCount,
      duplicates: duplicateCount,
      distinctAircraft: new Set(records.map((r) => r.entityKey)).size,
      trajectoryCoverage,
      trajectory: {
        aircraft: totalAircraft,
        trackedAircraft,
        minPointsForTrack: 2,
        maxGapSec: 120,
        status: trajectoryCoverage === "unknown" ? "unknown" : "sampled",
      },
      bbox: OPENSKY_BBOX,
      areaKm2: Math.round(
        (OPENSKY_BBOX.lamax - OPENSKY_BBOX.lamin) *
          (OPENSKY_BBOX.lomax - OPENSKY_BBOX.lomin) *
          111.32 *
          Math.cos(((OPENSKY_BBOX.lamax + OPENSKY_BBOX.lamin) / 2) * (Math.PI / 180)) *
          111.32 *
          100,
      ) / 100,
    },
  };
}

function parseHackerNewsItem(
  raw: unknown,
  fetchedAt: string,
): PublicFeedRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  if (item.type && item.type !== "story" && item.type !== "job" && item.type !== "poll")
    return null;
  const id = finiteOrNull(item.id);
  const title = typeof item.title === "string" ? item.title.trim() : "";
  if (id === null || !title) return null;
  const url =
    typeof item.url === "string" && item.url.trim()
      ? canonicalizeHttpsUrl(item.url.trim())
      : `https://news.ycombinator.com/item?id=${id}`;
  const timeSec = finiteOrNull(item.time) ?? Math.floor(Date.parse(fetchedAt) / 1000);
  const eventTime = new Date(timeSec * 1000).toISOString();
  const points = finiteOrNull(item.score) ?? finiteOrNull(item.descendants) ?? 0;
  const descendants = finiteOrNull(item.descendants) ?? 0;
  const author = typeof item.by === "string" ? item.by : null;
  const heatScore = Math.round(
    Math.min(99, Math.max(38, 42 + Math.log10(Math.max(1, points + 10)) * 22 + Math.min(12, descendants * 0.12))) * 100,
  ) / 100;
  const controversyScore = Math.round(
    Math.min(96, Math.max(18, 22 + (descendants / Math.max(points, 10)) * 42 + (descendants > 40 ? 18 : 0))) * 100,
  ) / 100;
  const rawEvidence = JSON.stringify({ title, url, points: finiteOrNull(item.score) ?? 0, descendants, author }).slice(0, 2000);
  return makeRecord({
    connector: "hn",
    sourceKey: `hn:${id}`,
    eventTime,
    availableAt: fetchedAt,
    entityKey: `hn:${id}`,
    metric: "points",
    value: Math.max(0, points),
    unit: "points",
    payload: {
      source: "hn",
      platform: "HackerNews",
      title,
      canonicalUrl: url,
      topic: "hn",
      heatScore,
      controversyScore,
      viewCount: Math.max(100, Math.round(points * 180 + descendants * 65)),
      replyCount: Math.max(0, Math.round(descendants)),
      danmakuCount: 0,
      raw_evidence: rawEvidence,
      points: finiteOrNull(item.score),
      author,
      hnId: id,
    },
  });
}

export function parseBaiduHotRecords(
  payload: unknown,
  fetchedAt: string,
  limit = 12,
): PublicFeedRecord[] {
  const root = payload as Record<string, any> | null;
  const card = root?.data?.cards?.[0];
  const rawList: unknown[] =
    (Array.isArray(card?.content?.[0]?.content) ? card.content[0].content : null) ??
    (Array.isArray(card?.content) ? card.content : []);
  const out: PublicFeedRecord[] = [];
  const fetchedMs = Date.parse(fetchedAt) || Date.now();
  const nonPinned = rawList.filter(
    (entry) => entry && typeof entry === "object" && (entry as any).isTop !== true,
  );
  const items = (nonPinned.length > 0 ? nonPinned : rawList).slice(0, Math.max(1, limit));

  const maxRawScore = Math.max(
    1,
    ...items
      .map((entry) => Number((entry as any)?.hotScore ?? Number.NaN))
      .filter((n) => Number.isFinite(n) && n > 0),
  );

  items.forEach((rawEntry, idx) => {
    if (!rawEntry || typeof rawEntry !== "object") return;
    const item = rawEntry as Record<string, any>;
    const word = String(item.word ?? item.query ?? "").trim();
    if (!word) return;
    const rank = finiteOrNull(item.index) ?? idx + 1;
    const desc = typeof item.desc === "string" ? item.desc.trim() : "";
    const rawScore = Number(item.hotScore ?? Number.NaN);
    const hotTag = String(item.hotTag ?? "0");
    const hotName = typeof item.newHotName === "string" ? item.newHotName.trim() : "";
    const isSurging = hotTag === "3" || hotTag === "1" || /爆|沸|热|新/.test(hotName);

    const heatScore =
      Number.isFinite(rawScore) && rawScore > 0
        ? Math.round(Math.min(99, Math.max(40, 48 + (rawScore / maxRawScore) * 50)) * 100) / 100
        : Math.round(
            Math.min(99, Math.max(42, 95 - (rank - 1) * 3.6 + (isSurging ? 4.5 : 0))) * 100,
          ) / 100;

    const urgencyBoost = /[！!？?]|跳水|大跌|大涨|突发|回应|争议|首次|曝光|翻车|崩/.test(word)
      ? 14
      : 0;
    const controversyScore =
      Math.round(
        Math.min(
          96,
          Math.max(
            24,
            34 + (isSurging ? 26 : 0) + urgencyBoost + Math.max(0, 14 - rank * 1.4),
          ),
        ) * 100,
      ) / 100;

    const viewCount =
      Number.isFinite(rawScore) && rawScore > 0
        ? Math.round(rawScore)
        : Math.round(heatScore * 54_000);
    const replyCount = Math.max(120, Math.round(viewCount * (controversyScore / 9500)));
    const rawUrl =
      typeof item.url === "string" && item.url.trim()
        ? item.url.trim()
        : `https://www.baidu.com/s?wd=${encodeURIComponent(word)}`;
    const canonicalUrl = canonicalizeHttpsUrl(rawUrl);
    const topic = word.slice(0, 32);
    const eventTime = new Date(fetchedMs - idx * 15_000).toISOString();
    const rawEvidence = JSON.stringify({
      rank,
      word,
      desc: desc.slice(0, 180),
      hotTag,
      hotName,
      url: canonicalUrl,
    }).slice(0, 2000);

    out.push(
      makeRecord({
        connector: "baidu_hot",
        sourceKey: `baidu:${rank}:${word.slice(0, 20)}`,
        eventTime,
        availableAt: fetchedAt,
        entityKey: `baidu:${rank}:${word.slice(0, 24)}`,
        metric: "heatScore",
        value: heatScore,
        unit: "pts",
        payload: {
          source: "baidu_hot",
          platform: "百度热搜",
          topic,
          title: word,
          desc,
          rank,
          hotTag,
          hotName,
          canonicalUrl,
          heatScore,
          controversyScore,
          viewCount,
          replyCount,
          danmakuCount: 0,
          raw_evidence: rawEvidence,
        },
      }),
    );
  });
  return out;
}

export function parseBilibiliHotRecords(
  payload: unknown,
  fetchedAt: string,
  limit = 12,
): PublicFeedRecord[] {
  const root = payload as Record<string, any> | null;
  const rawList: unknown[] = Array.isArray(root?.data?.list) ? root.data.list : [];
  const out: PublicFeedRecord[] = [];
  const fetchedMs = Date.parse(fetchedAt) || Date.now();

  rawList.slice(0, Math.max(1, limit)).forEach((rawEntry, idx) => {
    if (!rawEntry || typeof rawEntry !== "object") return;
    const item = rawEntry as Record<string, any>;
    const bvid = String(item.bvid ?? "").trim();
    const title = String(item.title ?? "").trim();
    if (!bvid || !title) return;
    const tname = typeof item.tname === "string" ? item.tname.trim() : "综合";
    const ownerName = typeof item.owner?.name === "string" ? item.owner.name.trim() : "";
    const stat = (item.stat && typeof item.stat === "object" ? item.stat : {}) as Record<
      string,
      unknown
    >;
    const viewCount = Math.max(0, Math.round(finiteOrNull(stat.view) ?? 0));
    const replyCount = Math.max(0, Math.round(finiteOrNull(stat.reply) ?? 0));
    const danmakuCount = Math.max(0, Math.round(finiteOrNull(stat.danmaku) ?? 0));
    const likeCount = Math.max(0, Math.round(finiteOrNull(stat.like) ?? 0));
    const shareCount = Math.max(0, Math.round(finiteOrNull(stat.share) ?? 0));

    // Real 0-100 heat score from views + likes + shares (balanced 48..96 alongside Baidu Hot)
    const viewNorm = Math.log10(Math.max(100, viewCount)) - 2; // 10k->2, 100k->3, 1M->4, 10M->5
    const likeRatio = likeCount / Math.max(viewCount, 1);
    const heatScore =
      Math.round(
        Math.min(
          96,
          Math.max(44, 34 + viewNorm * 11.8 + Math.min(10, likeRatio * 72) + Math.min(5, shareCount / 6000)),
        ) * 100,
      ) / 100;

    // Real controversy / polarization density from (reply + danmaku) / view
    const interactionPerK = ((replyCount * 3 + danmakuCount) / Math.max(viewCount, 1)) * 1000;
    const controversyScore =
      Math.round(Math.min(98, Math.max(18, 22 + interactionPerK * 2.4)) * 100) / 100;

    const canonicalUrl = `https://www.bilibili.com/video/${bvid}`;
    const topic = title.slice(0, 32);
    const eventTime = new Date(fetchedMs - idx * 20_000).toISOString();
    const rawEvidence = JSON.stringify({
      bvid,
      title,
      tname,
      owner: ownerName,
      view: viewCount,
      reply: replyCount,
      danmaku: danmakuCount,
      like: likeCount,
    }).slice(0, 2000);

    out.push(
      makeRecord({
        connector: "bilibili_hot",
        sourceKey: `bili:${bvid}`,
        eventTime,
        availableAt: fetchedAt,
        entityKey: `bili:${bvid}`,
        metric: "heatScore",
        value: heatScore,
        unit: "pts",
        payload: {
          source: "bilibili_hot",
          platform: "B站热门",
          topic,
          title,
          tname,
          owner: ownerName,
          canonicalUrl,
          heatScore,
          controversyScore,
          viewCount,
          replyCount,
          danmakuCount,
          raw_evidence: rawEvidence,
        },
      }),
    );
  });
  return out;
}

type ArxivEntry = {
  id: string;
  baseId: string;
  version: number;
  title: string;
  summary: string;
  published: string | null;
  categories: string[];
  link: string;
};

export function parseArxivAtom(xml: string): ArxivEntry[] {
  const entries: ArxivEntry[] = [];
  const re = /<\s*entry\b[^>]*>([\s\S]*?)<\s*\/\s*entry\s*>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml))) {
    const body = match[1] ?? "";
    const tag = (name: string): string => {
      const m = new RegExp(`<\\s*${name}\\b[^>]*>([\\s\\S]*?)<\\s*\\/\\s*${name}\\s*>`, "i").exec(body);
      return m ? stripTags(m[1] ?? "") : "";
    };
    const rawId = tag("id") || tag("guid");
    const absMatch = /arxiv\.org\/abs\/([^<\s]+)/i.exec(rawId) ?? /^([0-9]{4}\.[0-9]{4,5}(?:v\d+)?)$/i.exec(rawId);
    if (!absMatch) continue;
    const rawAbs = absMatch[1]!;
    const versionMatch = /v(\d+)$/i.exec(rawAbs);
    const version = versionMatch ? Math.max(1, Number(versionMatch[1])) : 1;
    const baseId = rawAbs.replace(/v\d+$/i, "");
    const title = tag("title");
    if (!baseId || !title) continue;
    const categories: string[] = [];
    const catRe = /<\s*category\b[^>]*\bterm\s*=\s*["']([^"']+)["'][^>]*>/gi;
    let catMatch: RegExpExecArray | null;
    while ((catMatch = catRe.exec(body))) if (catMatch[1]) categories.push(catMatch[1]);
    const publishedRaw = tag("published") || tag("updated");
    let published: string | null = null;
    if (publishedRaw) {
      const t = Date.parse(publishedRaw);
      if (!Number.isNaN(t)) published = new Date(t).toISOString();
    }
    const linkMatch = /<\s*link\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>/i.exec(body);
    const link = linkMatch?.[1] ? decodeXmlEntities(linkMatch[1]) : `https://arxiv.org/abs/${baseId}`;
    entries.push({
      id: rawId,
      baseId,
      version,
      title,
      summary: tag("summary"),
      published,
      categories,
      link,
    });
  }
  return entries;
}

function parseArxivRecords(xml: string, fetchedAt: string): PublicFeedRecord[] {
  const out: PublicFeedRecord[] = [];
  for (const entry of parseArxivAtom(xml)) {
    const topic = entry.categories[0] ?? "cs.AI";
    const canonicalUrl = canonicalizeHttpsUrl(`https://arxiv.org/abs/${entry.baseId}`);
    const eventTime = entry.published ?? fetchedAt;
    const rawEvidence = JSON.stringify({ title: entry.title, url: canonicalUrl, id: entry.baseId }).slice(0, 2000);
    out.push(
      makeRecord({
        connector: "arxiv",
        sourceKey: `arxiv:${entry.baseId}`,
        revision: entry.version,
        eventTime,
        availableAt: fetchedAt,
        entityKey: `arxiv:${entry.baseId}`,
        metric: "papers",
        value: 1,
        unit: "paper",
        payload: {
          source: "arxiv",
          title: entry.title,
          canonicalUrl,
          topic,
          categories: entry.categories,
          raw_evidence: rawEvidence,
          summary: entry.summary.slice(0, 500),
          arxivId: entry.baseId,
        },
      }),
    );
  }
  return out;
}

function baseResult(
  connector: PublicConnector,
  now: () => number,
  startedAt: number,
): PublicFeedResult {
  return {
    connector,
    status: "failed",
    fetchedAt: new Date(startedAt).toISOString(),
    sourceAt: null,
    httpStatus: null,
    latencyMs: 0,
    failures: [],
    requests: [],
    records: [],
    coverage: {},
  };
}

function finalizeFailure(
  result: PublicFeedResult,
  req: PublicFeedRequest,
  now: () => number,
  reason: string,
): PublicFeedResult {
  result.requests.push(req);
  result.failures.push(`${reason}:${req.url}`);
  result.status = req.error === "RATE_LIMITED" || req.error === "RATE_LIMITED_COOLDOWN" || req.statusCode === 429
    ? "stale"
    : "failed";
  result.httpStatus = req.statusCode;
  result.latencyMs = Math.max(0, now() - new Date(result.fetchedAt).getTime());
  if (req.retryAfterSec !== undefined) result.retryAfterSec = req.retryAfterSec;
  result.coverage = {
    ...result.coverage,
    httpStatus: req.statusCode,
    error: req.error ?? reason,
    ...(req.retryAfterSec !== undefined ? { retryAfterSec: req.retryAfterSec } : {}),
    trajectoryCoverage: "unknown",
  };
  return result;
}

async function fetchOpenSky(options: PublicFeedOptions, now: () => number, fetch: PublicFetchLike): Promise<PublicFeedResult> {
  const startedAt = now();
  const result = baseResult("opensky", now, startedAt);
  const req = await requestUrl("opensky", OPENSKY_URL, { ...options, now, fetch });
  if (!req.ok || req.bodyText === undefined) {
    return finalizeFailure(result, req, now, req.error ?? "FETCH_FAILED");
  }
  result.requests.push(req);
  result.httpStatus = req.statusCode;
  result.latencyMs = req.latencyMs;
  if (req.retryAfterSec !== undefined) result.retryAfterSec = req.retryAfterSec;
  result.sourceAt = req.sourceAt;
  let payload: unknown;
  try {
    payload = JSON.parse(req.bodyText);
  } catch {
    result.status = "failed";
    result.failures.push("PARSE_ERROR");
    result.coverage = { error: "PARSE_ERROR", httpStatus: req.statusCode, trajectoryCoverage: "unknown" };
    return result;
  }
  if (!payload || typeof payload !== "object" || !("time" in (payload as object))) {
    result.status = "failed";
    result.failures.push("FORMAT_ERROR");
    result.coverage = { error: "FORMAT_ERROR", httpStatus: req.statusCode, trajectoryCoverage: "unknown" };
    return result;
  }
  const standardized = standardizeOpenSky({
    payload,
    fetchedAt: new Date(now()).toISOString(),
    observedAtMs: now(),
  });
  result.status = "ok";
  const responseTimeSec = finiteOrNull((payload as any).time);
  if (responseTimeSec !== null)
    result.sourceAt = new Date(responseTimeSec * 1000).toISOString();
  result.records = standardized.records;
  result.coverage = {
    ...standardized.coverage,
    request: {
      statusCode: req.statusCode,
      latencyMs: req.latencyMs,
      bytes: req.bytes,
      fetchedAt: req.fetchedAt,
    },
  };
  return result;
}

async function mapConcurrent<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      out[index] = await worker(items[index]!, index);
    }
  });
  await Promise.all(runners);
  return out;
}

async function fetchHackerNews(options: PublicFeedOptions, now: () => number, fetch: PublicFetchLike): Promise<PublicFeedResult> {
  const startedAt = now();
  const result = baseResult("hn", now, startedAt);
  const primary = await requestUrl("hn", HN_NEWSTORIES_URL, { ...options, now, fetch });
  if (!primary.ok || primary.bodyText === undefined) {
    return finalizeFailure(result, primary, now, primary.error ?? "FETCH_FAILED");
  }
  result.requests.push(primary);
  result.httpStatus = primary.statusCode;
  result.latencyMs = primary.latencyMs;
  if (primary.retryAfterSec !== undefined) result.retryAfterSec = primary.retryAfterSec;
  result.sourceAt = primary.sourceAt;
  let ids: unknown;
  try {
    ids = JSON.parse(primary.bodyText);
  } catch {
    result.status = "failed";
    result.failures.push("PARSE_ERROR:newstories");
    result.coverage = { error: "PARSE_ERROR", httpStatus: primary.statusCode };
    return result;
  }
  if (!Array.isArray(ids)) {
    result.status = "failed";
    result.failures.push("FORMAT_ERROR:newstories");
    result.coverage = { error: "FORMAT_ERROR", httpStatus: primary.statusCode };
    return result;
  }
  const limit = Math.max(1, options.hnLimit ?? DEFAULT_HN_LIMIT);
  const selectedIds = ids
    .map((v) => finiteOrNull(v))
    .filter((v): v is number => v !== null && Number.isInteger(v) && v > 0)
    .slice(0, limit);
  const itemRequests = await mapConcurrent(
    selectedIds,
    options.hnConcurrency ?? DEFAULT_HN_CONCURRENCY,
    (id) => requestUrl("hn", `${HN_ITEM_URL_PREFIX}${id}.json`, { ...options, now, fetch }),
  );
  result.requests.push(...itemRequests);
  let itemFailed = 0;
  let itemSucceeded = 0;
  for (let i = 0; i < itemRequests.length; i += 1) {
    const req = itemRequests[i]!;
    if (!req.ok || req.bodyText === undefined) {
      itemFailed += 1;
      result.failures.push(`${req.error ?? "ITEM_FETCH_FAILED"}:${req.url}`);
      continue;
    }
    try {
      const parsed = JSON.parse(req.bodyText);
      const record = parseHackerNewsItem(parsed, new Date(now()).toISOString());
      if (record) {
        result.records.push(record);
        itemSucceeded += 1;
      } else {
        itemFailed += 1;
        result.failures.push(`ITEM_INVALID:${req.url}`);
      }
    } catch {
      itemFailed += 1;
      result.failures.push(`ITEM_PARSE_ERROR:${req.url}`);
    }
  }
  result.status =
    itemFailed === 0
      ? "ok"
      : itemSucceeded > 0
        ? "partial"
        : itemRequests.length > 0 && itemRequests.every((r) => r.statusCode === 429)
          ? "stale"
          : "failed";
  const statuses = new Set(result.records.map((r) => String(r.payload.topic ?? "hn")));
  const sampled = new Set<string>();
  for (const req of result.requests) {
    if (req.ok && req.fetchedAt) sampled.add(req.fetchedAt);
  }
  result.coverage = {
    requestedStoryIds: selectedIds.length,
    itemRequests: itemRequests.length,
    itemSucceeded,
    itemFailed,
    records: result.records.length,
    topics: [...statuses],
    concurrency: options.hnConcurrency ?? DEFAULT_HN_CONCURRENCY,
    fetchedAt: new Date(now()).toISOString(),
    maxStoryId: selectedIds.length ? Math.max(...selectedIds) : null,
  };
  return result;
}

async function fetchArxiv(options: PublicFeedOptions, now: () => number, fetch: PublicFetchLike): Promise<PublicFeedResult> {
  const startedAt = now();
  const result = baseResult("arxiv", now, startedAt);
  const req = await requestUrl("arxiv", ARXIV_URL, { ...options, now, fetch });
  if (!req.ok || req.bodyText === undefined) {
    return finalizeFailure(result, req, now, req.error ?? "FETCH_FAILED");
  }
  result.requests.push(req);
  result.httpStatus = req.statusCode;
  result.latencyMs = req.latencyMs;
  if (req.retryAfterSec !== undefined) result.retryAfterSec = req.retryAfterSec;
  result.sourceAt = req.sourceAt;
  let records: PublicFeedRecord[];
  try {
    records = parseArxivRecords(req.bodyText, new Date(now()).toISOString());
  } catch {
    result.status = "failed";
    result.failures.push("PARSE_ERROR:arxiv");
    result.coverage = { error: "PARSE_ERROR", httpStatus: req.statusCode };
    return result;
  }
  if (!/<feed\b/i.test(req.bodyText) && records.length === 0) {
    result.status = "failed";
    result.failures.push("FORMAT_ERROR:arxiv");
    result.coverage = { error: "FORMAT_ERROR", httpStatus: req.statusCode };
    return result;
  }
  result.status = "ok";
  result.records = records;
  const latest = records
    .map((r) => r.eventTime)
    .sort()
    .slice(-1)[0];
  if (latest) result.sourceAt = latest;
  const topics = new Map<string, number>();
  for (const record of records) {
    const topic = String(record.payload.topic ?? "cs.AI");
    topics.set(topic, (topics.get(topic) ?? 0) + 1);
  }
  result.coverage = {
    entries: records.length,
    topics: Object.fromEntries([...topics.entries()].sort()),
    minRequestIntervalMs: options.arxivMinIntervalMs ?? DEFAULT_ARXIV_MIN_INTERVAL_MS,
    maxResults: 12,
    fetchedAt: new Date(now()).toISOString(),
    request: {
      statusCode: req.statusCode,
      latencyMs: req.latencyMs,
      bytes: req.bytes,
      fetchedAt: req.fetchedAt,
    },
  };
  return result;
}

async function fetchBaiduHot(
  options: PublicFeedOptions,
  now: () => number,
  fetch: PublicFetchLike,
): Promise<PublicFeedResult> {
  const startedAt = now();
  const result = baseResult("baidu_hot", now, startedAt);
  const req = await requestUrl("baidu_hot", BAIDU_HOT_URL, { ...options, now, fetch });
  if (!req.ok || req.bodyText === undefined) {
    return finalizeFailure(result, req, now, req.error ?? "FETCH_FAILED");
  }
  result.requests.push(req);
  result.httpStatus = req.statusCode;
  result.latencyMs = req.latencyMs;
  result.sourceAt = new Date(now()).toISOString();
  let parsed: unknown;
  try {
    parsed = JSON.parse(req.bodyText);
  } catch {
    result.status = "failed";
    result.failures.push("PARSE_ERROR:baidu_hot");
    result.coverage = { error: "PARSE_ERROR", httpStatus: req.statusCode };
    return result;
  }
  const records = parseBaiduHotRecords(parsed, new Date(now()).toISOString(), 12);
  result.status = records.length > 0 ? "ok" : "failed";
  result.records = records;
  result.coverage = {
    entries: records.length,
    platform: "百度热搜",
    fetchedAt: new Date(now()).toISOString(),
  };
  return result;
}

async function fetchBilibiliHot(
  options: PublicFeedOptions,
  now: () => number,
  fetch: PublicFetchLike,
): Promise<PublicFeedResult> {
  const startedAt = now();
  const result = baseResult("bilibili_hot", now, startedAt);
  const req = await requestUrl("bilibili_hot", BILIBILI_HOT_URL, { ...options, now, fetch });
  if (!req.ok || req.bodyText === undefined) {
    return finalizeFailure(result, req, now, req.error ?? "FETCH_FAILED");
  }
  result.requests.push(req);
  result.httpStatus = req.statusCode;
  result.latencyMs = req.latencyMs;
  result.sourceAt = new Date(now()).toISOString();
  let parsed: unknown;
  try {
    parsed = JSON.parse(req.bodyText);
  } catch {
    result.status = "failed";
    result.failures.push("PARSE_ERROR:bilibili_hot");
    result.coverage = { error: "PARSE_ERROR", httpStatus: req.statusCode };
    return result;
  }
  const records = parseBilibiliHotRecords(parsed, new Date(now()).toISOString(), 12);
  result.status = records.length > 0 ? "ok" : "failed";
  result.records = records;
  result.coverage = {
    entries: records.length,
    platform: "B站热门",
    fetchedAt: new Date(now()).toISOString(),
  };
  return result;
}

export async function fetchPublicFeed(
  connector: PublicConnector,
  options: PublicFeedOptions = {},
): Promise<PublicFeedResult> {
  const now = options.now ?? (() => Date.now());
  const fetch = options.fetch ?? defaultPublicFetch();
  try {
    if (connector === "opensky") return await fetchOpenSky(options, now, fetch);
    if (connector === "hn") return await fetchHackerNews(options, now, fetch);
    if (connector === "arxiv") return await fetchArxiv(options, now, fetch);
    if (connector === "baidu_hot") return await fetchBaiduHot(options, now, fetch);
    if (connector === "bilibili_hot") return await fetchBilibiliHot(options, now, fetch);
    throw new Error(`unknown connector: ${String(connector)}`);
  } catch (error) {
    const startedAt = now();
    const result = baseResult(connector, now, startedAt);
    const reason = error instanceof PublicFeedError ? error.code : "CONNECTOR_ERROR";
    result.status = "failed";
    result.failures.push(reason);
    result.coverage = { error: reason, trajectoryCoverage: "unknown" };
    return result;
  }
}

const BETTAFISH_CACHE_TTL_MS = 45_000;
let bettafishCache: {
  fetchedAtMs: number;
  datasets: Record<string, PublicFeedRecord[]>;
} | null = null;

export function clearBettafishLiveCache(): void {
  bettafishCache = null;
}

/**
 * Polite 45s cached parallel live fetcher for BettaFish × TrendRadar:
 * fetches Baidu Hot + Bilibili Popular + HN Top/New concurrently with 6s per-source timeout.
 * Partial failure of 1 source never blocks the remaining 2 live sources.
 */
export async function fetchBettafishLiveDatasets(
  options: PublicFeedOptions & { forceRefresh?: boolean } = {},
): Promise<Record<string, PublicFeedRecord[]>> {
  const now = options.now ?? (() => Date.now());
  const nowMs = now();
  if (
    !options.forceRefresh &&
    bettafishCache &&
    nowMs - bettafishCache.fetchedAtMs < BETTAFISH_CACHE_TTL_MS
  ) {
    return bettafishCache.datasets;
  }

  const perSourceOpts: PublicFeedOptions = {
    ...options,
    timeoutMs: options.timeoutMs ?? 6_000,
    hnLimit: options.hnLimit ?? 8,
    hnConcurrency: options.hnConcurrency ?? 4,
  };

  const [baiduRes, biliRes, hnRes] = await Promise.allSettled([
    fetchPublicFeed("baidu_hot", perSourceOpts),
    fetchPublicFeed("bilibili_hot", perSourceOpts),
    fetchPublicFeed("hn", perSourceOpts),
  ]);

  const datasets: Record<string, PublicFeedRecord[]> = {};
  if (baiduRes.status === "fulfilled" && baiduRes.value.records.length > 0) {
    datasets[datasetKeyForConnector("baidu_hot")] = baiduRes.value.records;
  }
  if (biliRes.status === "fulfilled" && biliRes.value.records.length > 0) {
    datasets[datasetKeyForConnector("bilibili_hot")] = biliRes.value.records;
  }
  if (hnRes.status === "fulfilled" && hnRes.value.records.length > 0) {
    // Use real HN story titles as topic for BettaFish cross-platform constellation
    datasets[datasetKeyForConnector("hn")] = hnRes.value.records.map((rec) => ({
      ...rec,
      payload: {
        ...rec.payload,
        platform: "HackerNews",
        topic: String(rec.payload.title ?? rec.entityKey).slice(0, 32),
      },
    }));
  }

  if (Object.keys(datasets).length > 0) {
    bettafishCache = { fetchedAtMs: nowMs, datasets };
  }
  return datasets;
}

export function combinePublicFeedStatuses(statuses: PublicFetchStatus[]): PublicFetchStatus {
  return combineStatus(statuses);
}

export function aggregatePublicSourceStatus(
  statuses: PublicFetchStatus[],
): { status: PublicFetchStatus; failures: string[] } {
  return { status: combineStatus(statuses), failures: [] };
}

export { canonicalJson };
