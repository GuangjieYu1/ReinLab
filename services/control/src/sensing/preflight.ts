/**
 * 共用感知层 · 确定性机械质检（54-swarm-v2-core §4 A）。
 *
 * probe 与 submit 共用同一校验器；失败观测同样写入 swarm_probe，
 * 按 (account_id, run_id, receipt_id, target_key, requirement_id, rule_version)
 * 幂等，运行级目标统一使用保留键 `__global__`。所有退回都带字段路径、
 * reasonCode、observed 与可追一跳候选。网络读取只走公网 HTTP(S) 并逐跳复验。
 */
import { createHash, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { inflateSync } from "node:zlib";
import type { SwarmAssetKind } from "@reinlab/contracts";
import { ApiFailure } from "../api/errors";
import { publicAddress } from "../mcp/paper-http";
import { assertPublicHttpUrl } from "./links";
import {
  getDocument,
  normalizeUrl,
  readDocumentAsset,
  storeDocumentAsset,
  type DocumentDatabase,
  type StoredDocument,
} from "./documents";

export const PREFLIGHT_RULE_VERSION = "preflight-v1";
export const GLOBAL_TARGET_KEY = "__global__";

export type PreflightKind = "url" | SwarmAssetKind;

export type PreflightCandidate = {
  id?: string;
  kind: string;
  url?: string;
  title?: string;
  [key: string]: unknown;
};

export type PreflightFieldError = {
  path: string;
  reasonCode: string;
  observed: Record<string, unknown>;
  candidates: PreflightCandidate[];
};

export type PreflightOutcome = {
  passed: boolean;
  reasonCode: string | null;
  reason: string | null;
  fieldPath: string;
  observed: Record<string, unknown>;
  measurements: Record<string, unknown>;
  candidates: PreflightCandidate[];
  fieldErrors: PreflightFieldError[];
};

export type PreflightResult = {
  id: string;
  probeId: string;
  passed: boolean;
  kind: PreflightKind;
  receiptId: string;
  targetKey: string;
  requirementId: string;
  ruleVersion: string;
  fieldPath: string;
  reasonCode: string | null;
  reason: string | null;
  observed: Record<string, unknown>;
  measurements: Record<string, unknown>;
  candidates: PreflightCandidate[];
  fieldErrors: PreflightFieldError[];
  observedAt: string;
};

export type PublicFetchOptions = {
  maxBytes?: number;
  timeoutMs?: number;
  headers?: Record<string, string>;
};

export type PublicFetchHop = { url: string; status: number; location?: string };

export type PublicFetchResponse = {
  status: number;
  headers: Record<string, string>;
  bytes: Buffer;
  finalUrl: string;
  chain: PublicFetchHop[];
};

export type PreflightTransport = (
  url: string,
  options: PublicFetchOptions,
) => Promise<PublicFetchResponse>;

export type CommandResult = { stdout: string; stderr: string };
export type PreflightCommandRunner = (
  file: string,
  args: string[],
  options?: { timeoutMs?: number; cwd?: string; maxBuffer?: number; env?: NodeJS.ProcessEnv },
) => Promise<CommandResult>;

export type StoredAsset = {
  hash: string;
  storageKey: string;
  mimeType: string;
  bytes: number;
};

export type PreflightDeps = {
  database: DocumentDatabase;
  now?: () => Date;
  fetch?: PreflightTransport;
  runCommand?: PreflightCommandRunner;
  storeAsset?: (
    account: string,
    runId: string,
    bytes: Buffer,
    options?: { mimeType?: string | null; ext?: string },
  ) => Promise<StoredAsset>;
  /** 读取已落 CAS 的本地字节；软水位后探针只能从这里或 input.bytes 取字节。 */
  readAsset?: (account: string, runId: string, storageKey: string) => Promise<Buffer | null>;
};

export type PreflightRequest = {
  account: string;
  runId: string;
  /** 本次探针回执 id（swarm_receipt.id），失败观测也挂在它下面。 */
  receiptId: string;
  kind: PreflightKind;
  targetKey?: string | null;
  requirementId?: string;
  ruleVersion?: string;
  /** 精确字段路径前缀，例如 `materials[0]`；内部补 `.url` / `.bytes` / `.language` 等。 */
  fieldPath?: string;
  url?: string;
  docId?: string;
  sourceUrl?: string;
  bytes?: Buffer;
  allowNetwork?: boolean;
  // 契约门槛
  minWidth?: number;
  minHeight?: number;
  language?: string;
  // geo_point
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
  [key: string]: unknown;
};

export type PreflightService = {
  validate(input: PreflightRequest): Promise<PreflightResult>;
};

const VALID_KINDS: ReadonlySet<string> = new Set([
  "url",
  "direct_pdf",
  "git_repo",
  "captioned_video",
  "high_res_image",
  "geo_point",
]);

const sha256Hex = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");

const execFileAsync = promisify(execFile);

const defaultRunCommand: PreflightCommandRunner = async (file, args, options = {}) => {
  const { stdout, stderr } = await execFileAsync(file, args, {
    encoding: "utf8",
    timeout: options.timeoutMs ?? 20_000,
    maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    env: {
      PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
      ...process.env,
      ...(options.env ?? {}),
    },
  });
  return { stdout: String(stdout), stderr: String(stderr) };
};

const READ_LIMIT = 32 * 1024 * 1024;
const IMAGE_LIMIT = 25 * 1024 * 1024;
const PDF_LIMIT = 30 * 1024 * 1024;
const TEXT_SNAPSHOT_LIMIT = 512 * 1024;
const REDIRECT_LIMIT = 5;

async function readBoundedBody(response: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes)
    throw new ApiFailure("PREFLIGHT_TOO_LARGE", 413, `响应超过 ${maxBytes} 字节上限。`);
  if (!response.body) {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > maxBytes) throw new ApiFailure("PREFLIGHT_TOO_LARGE", 413, "响应超过大小上限。");
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new ApiFailure("PREFLIGHT_TOO_LARGE", 413, `响应超过 ${maxBytes} 字节上限。`);
        }
        chunks.push(Buffer.from(value));
      }
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks);
}

/** 公共 HTTP(S) 抓取：逐跳校验协议/主机/解析地址，不跟随到私网。 */
export async function fetchPublicBytes(url: string, options: PublicFetchOptions = {}): Promise<PublicFetchResponse> {
  const maxBytes = Math.max(1, Math.min(Number(options.maxBytes ?? READ_LIMIT), READ_LIMIT));
  const timeoutMs = Math.max(1_000, Math.min(Number(options.timeoutMs ?? 20_000), 60_000));
  let current = assertPublicHttpUrl(url).href;
  const chain: PublicFetchHop[] = [];
  for (let hop = 0; hop < REDIRECT_LIMIT; hop += 1) {
    const parsed = assertPublicHttpUrl(current);
    const host = parsed.hostname;
    if (!isIP(host)) {
      let addresses: Array<{ address: string; family: number }> = [];
      try {
        addresses = await lookup(host, { all: true });
      } catch (error) {
        throw new ApiFailure(
          "PREFLIGHT_UNREACHABLE",
          502,
          `解析不出 ${host} 的公网地址：${String((error as Error)?.message ?? error).slice(0, 120)}`,
        );
      }
      if (!addresses.length || addresses.some((entry) => !publicAddress(entry.address)))
        throw new ApiFailure("PREFLIGHT_EGRESS_DENIED", 403, "目的地解析到私网/保留地址，拒绝读取。");
    } else if (!publicAddress(host)) {
      throw new ApiFailure("PREFLIGHT_EGRESS_DENIED", 403, "目的地不是公网地址，拒绝读取。");
    }
    let response: Response;
    try {
      response = await fetch(parsed.href, {
        method: "GET",
        redirect: "manual",
        headers: {
          "user-agent": "ReinLab/1.0 (swarm sensing preflight)",
          ...(options.headers ?? {}),
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new ApiFailure(
        "PREFLIGHT_UNREACHABLE",
        502,
        `请求 ${parsed.origin} 失败：${String((error as Error)?.message ?? error).slice(0, 160)}`,
      );
    }
    const location = response.headers.get("location") ?? undefined;
    chain.push({ url: parsed.href, status: response.status, ...(location ? { location } : {}) });
    if ([301, 302, 303, 307, 308].includes(response.status) && location) {
      try {
        current = new URL(location, parsed.href).href;
      } catch {
        throw new ApiFailure("PREFLIGHT_UNREACHABLE", 502, "重定向目标读不出来。");
      }
      continue;
    }
    if (response.status < 200 || response.status >= 300) {
      // 非 2xx 也把状态与少量正文交回调用方，由其按对象类型分类。
      const bytes = await readBoundedBody(response, Math.min(maxBytes, 64 * 1024)).catch(() => Buffer.alloc(0));
      return {
        status: response.status,
        headers: {
          "content-type": response.headers.get("content-type") ?? "",
          ...(location ? { location } : {}),
        },
        bytes,
        finalUrl: parsed.href,
        chain,
      };
    }
    const bytes = await readBoundedBody(response, maxBytes);
    return {
      status: response.status,
      headers: {
        "content-type": response.headers.get("content-type") ?? "",
        ...(location ? { location } : {}),
      },
      bytes,
      finalUrl: parsed.href,
      chain,
    };
  }
  throw new ApiFailure("PREFLIGHT_REDIRECT_LIMIT", 502, "重定向次数过多。");
}

const transportOf = (deps: PreflightDeps): PreflightTransport => deps.fetch ?? ((url, opts) => fetchPublicBytes(url, opts));

async function storeAssetSafe(
  deps: PreflightDeps,
  account: string,
  runId: string,
  bytes: Buffer,
  options: { mimeType?: string | null; ext?: string } = {},
): Promise<{ asset: StoredAsset | null; storageError?: string }> {
  try {
    const store = deps.storeAsset ?? storeDocumentAsset;
    const asset = await store(account, runId, bytes, options);
    return { asset };
  } catch (error) {
    return {
      asset: null,
      storageError: `${(error as { code?: string })?.code ?? "STORE_ERROR"}: ${String((error as Error)?.message ?? error).slice(0, 160)}`,
    };
  }
}

function basePathOf(input: PreflightRequest, fallback: string): string {
  const raw = typeof input.fieldPath === "string" ? input.fieldPath.trim().replace(/\.$/, "") : "";
  return raw || fallback;
}

function pathOf(input: PreflightRequest, suffix: string, fallback = ""): string {
  const base = basePathOf(input, fallback);
  return base ? `${base}.${suffix}` : suffix;
}

function failure(
  kind: PreflightKind,
  fieldPath: string,
  reasonCode: string,
  observed: Record<string, unknown>,
  candidates: PreflightCandidate[] = [],
  measurements: Record<string, unknown> = {},
): PreflightOutcome {
  const fieldErrors: PreflightFieldError[] = [
    { path: fieldPath, reasonCode, observed, candidates },
  ];
  return {
    passed: false,
    reasonCode,
    reason: reasonCode,
    fieldPath,
    observed,
    measurements: { ...measurements, kind, fieldErrors },
    candidates,
    fieldErrors,
  };
}

function success(
  kind: PreflightKind,
  fieldPath: string,
  observed: Record<string, unknown>,
  measurements: Record<string, unknown>,
  candidates: PreflightCandidate[] = [],
): PreflightOutcome {
  return {
    passed: true,
    reasonCode: null,
    reason: null,
    fieldPath,
    observed,
    measurements: { ...measurements, kind },
    candidates,
    fieldErrors: [],
  };
}

function mapDocCandidates(doc: { candidates?: unknown } | null | undefined): PreflightCandidate[] {
  if (!doc || !Array.isArray(doc.candidates)) return [];
  return doc.candidates.slice(0, 50).map((raw, index) => {
    const item = raw as Record<string, unknown>;
    return {
      id: typeof item.id === "string" && item.id ? item.id : `candidate-${index + 1}`,
      kind: typeof item.kind === "string" && item.kind ? item.kind : "link",
      ...(typeof item.url === "string" && item.url ? { url: item.url } : {}),
      ...(typeof item.title === "string" && item.title ? { title: item.title } : {}),
      ...(typeof item.storageKey === "string" ? { storageKey: item.storageKey } : {}),
      ...(typeof item.assetHash === "string" ? { assetHash: item.assetHash } : {}),
    };
  });
}

// ── 1 · URL / 页面校验 ─────────────────────────────────────────────

type VisibleDoc = {
  docId: string;
  urlKey: string;
  finalUrl: string;
  pageType: string;
  title: string | null;
  httpStatus: number | null;
  mimeType: string | null;
  bodyHash: string | null;
  assetHash: string | null;
  observedAt: string;
  chain: unknown[];
  toc: unknown[];
  candidates: unknown[];
};

type VisibleEntry = {
  sources: Set<string>;
  doc: VisibleDoc | null;
  successFetch: boolean;
  loginRequired: boolean;
  paywall: boolean;
  hub: boolean;
  failure: string | null;
  finalUrl: string | null;
  httpStatus: number | null;
};

const URL_KEYS = new Set([
  "url",
  "urls",
  "finalUrl",
  "final_url",
  "requestUrl",
  "targetUrl",
  "pageUrl",
  "imageUrl",
  "sourceUrl",
  "href",
  "endpoint",
  "location",
  "source",
  "uri",
  "link",
  "links",
  "baseUrl",
]);

const CONTAINER_KEYS = new Set([
  "urls",
  "results",
  "items",
  "candidates",
  "hits",
  "papers",
  "images",
  "imageUrls",
  "photos",
  "links",
  "tracks",
  "subtitles",
  "tree",
  "sourceItems",
  "citations",
  "result",
  "data",
  "metadata",
  "details",
  "place",
  "poi",
  "places",
  "video",
  "repo",
  "observed",
]);

function collectUrls(value: unknown, out: string[], depth = 0): void {
  if (depth > 6 || out.length > 800) return;
  if (typeof value === "string") {
    if (/^https?:\/\//i.test(value)) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectUrls(item, out, depth + 1);
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (URL_KEYS.has(key) || CONTAINER_KEYS.has(key)) collectUrls(entry, out, depth + 1);
    }
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function receiptFlags(details: unknown): {
  failed: boolean;
  loginRequired: boolean;
  paywall: boolean;
  hub: boolean;
  finalUrl: string | null;
  httpStatus: number | null;
  pageType: string | null;
  message: string | null;
} {
  const top = asRecord(details);
  const result = asRecord(top.result);
  const merged = { ...top, ...result };
  const status = Number(merged.httpStatus ?? merged.status ?? merged.statusCode ?? 0);
  const pageType = typeof merged.pageType === "string" ? merged.pageType : null;
  const okFalse = merged.ok === false || merged.success === false || top.ok === false || top.success === false;
  const reachableFalse = merged.reachable === false || merged.fetched === false;
  const needsLogin =
    merged.needsLogin === true ||
    merged.loginRequired === true ||
    merged.captchaBlocked === true ||
    merged.needsBridge === true;
  const paywall = merged.paywall === true || pageType === "paywall";
  const hub = pageType === "hub_index" || pageType === "aggregator";
  return {
    failed: okFalse || reachableFalse || (Number.isFinite(status) && status >= 400),
    loginRequired: needsLogin,
    paywall,
    hub,
    finalUrl: typeof merged.finalUrl === "string" ? merged.finalUrl : null,
    httpStatus: Number.isFinite(status) && status > 0 ? status : null,
    pageType,
    message: typeof merged.message === "string" ? merged.message : null,
  };
}

const SEARCH_OPS = new Set(["web_search", "sense_social_search", "sense_paper_search"]);
const FETCH_OPS = new Set(["web_fetch", "read_link", "sense_read_link", "probe_asset", "research_probe_asset"]);

async function validateUrlPage(input: PreflightRequest, deps: PreflightDeps): Promise<PreflightOutcome> {
  const urlPath = basePathOf(input, "url");
  const requestedUrl = typeof input.url === "string" ? input.url.trim() : "";
  const docId = typeof input.docId === "string" ? input.docId.trim() : "";
  if (!requestedUrl && !docId)
    return failure("url", urlPath, "unseen_url", { url: null, docId: null, reason: "missing_url_and_doc" });

  const snapshot = await deps.database.withAccount(input.account, async (client) => {
    const docsResult = await client.query(
      `select doc_id,url_key,final_url,page_type,title,http_status,mime_type,
              body_hash,asset_hash,observed_at,chain,toc,candidates
         from swarm_document where account_id=$1 and run_id=$2`,
      [input.account, input.runId],
    );
    const hitsResult = await client.query(
      `select url,kind from swarm_source_hit where account_id=$1 and run_id=$2`,
      [input.account, input.runId],
    );
    const receiptsResult = await client.query(
      `select id,op,doc_id,details,observed_at from swarm_receipt
        where account_id=$1 and run_id=$2 order by observed_at desc limit 1500`,
      [input.account, input.runId],
    );
    return { docs: docsResult.rows, hits: hitsResult.rows, receipts: receiptsResult.rows };
  });

  const docs: VisibleDoc[] = snapshot.docs.map((row: any) => ({
    docId: String(row.doc_id),
    urlKey: String(row.url_key),
    finalUrl: String(row.final_url),
    pageType: String(row.page_type ?? "article"),
    title: row.title === null || row.title === undefined ? null : String(row.title),
    httpStatus: row.http_status === null || row.http_status === undefined ? null : Number(row.http_status),
    mimeType: row.mime_type ?? null,
    bodyHash: row.body_hash ?? null,
    assetHash: row.asset_hash ?? null,
    observedAt: new Date(row.observed_at).toISOString(),
    chain: Array.isArray(row.chain) ? row.chain : [],
    toc: Array.isArray(row.toc) ? row.toc : [],
    candidates: Array.isArray(row.candidates) ? row.candidates : [],
  }));
  const docById = new Map(docs.map((doc) => [doc.docId, doc]));
  const visible = new Map<string, VisibleEntry>();
  const ensure = (url: string): VisibleEntry | null => {
    let norm: string;
    try {
      norm = normalizeUrl(url);
    } catch {
      return null;
    }
    let entry = visible.get(norm);
    if (!entry) {
      entry = {
        sources: new Set(),
        doc: null,
        successFetch: false,
        loginRequired: false,
        paywall: false,
        hub: false,
        failure: null,
        finalUrl: null,
        httpStatus: null,
      };
      visible.set(norm, entry);
    }
    return entry;
  };

  for (const doc of docs) {
    const statusOk = doc.httpStatus === null || (doc.httpStatus >= 200 && doc.httpStatus < 400);
    for (const raw of [doc.urlKey, doc.finalUrl]) {
      const entry = ensure(raw);
      if (!entry) continue;
      entry.sources.add("document");
      entry.doc = entry.doc ?? doc;
      entry.successFetch = entry.successFetch || statusOk;
      if (doc.finalUrl) entry.finalUrl = doc.finalUrl;
      if (doc.httpStatus !== null) entry.httpStatus = doc.httpStatus;
      if (doc.pageType === "paywall") entry.paywall = true;
      if (doc.pageType === "hub_index" || doc.pageType === "aggregator") entry.hub = true;
      if (!statusOk) entry.failure = entry.failure ?? `http_${doc.httpStatus}`;
    }
    for (const candidate of doc.candidates) {
      const c = asRecord(candidate);
      const candidateUrl = typeof c.url === "string" ? c.url : "";
      if (!candidateUrl) continue;
      const entry = ensure(candidateUrl);
      if (entry) {
        entry.sources.add("candidate");
        if (doc.finalUrl) entry.finalUrl = entry.finalUrl ?? null;
      }
    }
  }

  for (const row of snapshot.hits as any[]) {
    const entry = ensure(String(row.url ?? ""));
    if (!entry) continue;
    entry.sources.add(String(row.kind ?? "search"));
  }

  for (const row of snapshot.receipts as any[]) {
    const op = String(row.op ?? "");
    const details = typeof row.details === "string" ? safeJsonParse(row.details) : row.details;
    const flags = receiptFlags(details);
    const isProbeOp = op === "probe_asset" || op === "research_probe_asset";
    // 失败的探针回执（例如 unseen_url / 探测失败）绝不能把未见过或未通过的 URL 洗白成可见来源。
    if (isProbeOp && (flags.failed || details?.ok !== true || details?.passed === false)) continue;
    const urls: string[] = [];
    collectUrls(details, urls);
    if (row.doc_id) {
      const doc = docById.get(String(row.doc_id));
      if (doc) for (const raw of [doc.urlKey, doc.finalUrl]) urls.push(raw);
    }
    const isFetch = FETCH_OPS.has(op) || op.includes("fetch") || op.includes("read_link");
    const isSearch = SEARCH_OPS.has(op) || op.includes("search");
    const isProvider = op.includes("geo") || op.includes("weather");
    for (const raw of urls) {
      const entry = ensure(raw);
      if (!entry) continue;
      if (isFetch) entry.sources.add("fetch");
      else if (isSearch) entry.sources.add("search");
      else if (isProvider) entry.sources.add("provider");
      else entry.sources.add("receipt");
      if (isFetch) {
        if (flags.finalUrl) {
          entry.finalUrl = flags.finalUrl;
          const finalEntry = ensure(flags.finalUrl);
          if (finalEntry) {
            finalEntry.sources.add("fetch");
            finalEntry.finalUrl = flags.finalUrl;
            if (!flags.failed) finalEntry.successFetch = true;
          }
        }
        if (!flags.failed) entry.successFetch = true;
        else entry.failure = entry.failure ?? flags.message ?? "fetch_failed";
        if (flags.httpStatus !== null) entry.httpStatus = flags.httpStatus;
      }
      if (flags.loginRequired) entry.loginRequired = true;
      if (flags.paywall) entry.paywall = true;
      if (flags.hub) entry.hub = true;
      if (flags.pageType === "paywall") entry.paywall = true;
      if (flags.pageType === "hub_index" || flags.pageType === "aggregator") entry.hub = true;
    }
  }

  let targetRaw = requestedUrl;
  let doc: VisibleDoc | null = null;
  if (docId) {
    doc = docById.get(docId) ?? null;
    if (!doc) {
      return failure("url", urlPath, "unseen_url", { url: targetRaw || null, docId, reason: "doc_not_in_run" });
    }
    if (targetRaw) {
      let requestedNorm = "";
      try {
        requestedNorm = normalizeUrl(targetRaw);
      } catch {
        requestedNorm = "";
      }
      const matchesDoc =
        requestedNorm === normalizeUrl(doc.urlKey) || requestedNorm === normalizeUrl(doc.finalUrl);
      if (!matchesDoc) {
        return failure("url", urlPath, "unseen_url", {
          url: targetRaw,
          docId,
          docUrl: doc.finalUrl,
          reason: "doc_url_mismatch",
        });
      }
    } else {
      targetRaw = doc.finalUrl || doc.urlKey;
    }
  }
  let targetNorm = "";
  try {
    targetNorm = normalizeUrl(targetRaw);
  } catch {
    return failure("url", urlPath, "unseen_url", { url: targetRaw, reason: "invalid_url" });
  }
  const entry = visible.get(targetNorm);
  if (!entry) {
    return failure("url", urlPath, "unseen_url", {
      url: targetRaw,
      normalized: targetNorm,
      matched: false,
      visibleCount: visible.size,
    });
  }
  const resolvedDoc = doc ?? entry.doc;
  const candidates = mapDocCandidates(resolvedDoc);

  if (entry.loginRequired) {
    return failure("url", urlPath, "login_required", {
      url: targetNorm,
      finalUrl: entry.finalUrl ?? resolvedDoc?.finalUrl ?? targetNorm,
      loginRequired: true,
      sources: [...entry.sources],
    }, candidates);
  }
  if (entry.paywall || resolvedDoc?.pageType === "paywall") {
    return failure("url", urlPath, "paywall", {
      url: targetNorm,
      finalUrl: entry.finalUrl ?? resolvedDoc?.finalUrl ?? targetNorm,
      pageType: resolvedDoc?.pageType ?? "paywall",
      paywall: true,
      sources: [...entry.sources],
    }, candidates);
  }
  if (entry.hub || resolvedDoc?.pageType === "hub_index" || resolvedDoc?.pageType === "aggregator") {
    return failure("url", urlPath, "hub_only", {
      url: targetNorm,
      finalUrl: entry.finalUrl ?? resolvedDoc?.finalUrl ?? targetNorm,
      pageType: resolvedDoc?.pageType ?? "hub_index",
      reason: "introduction_or_index_page_cannot_be_primary_asset",
      candidateCount: candidates.length,
      sources: [...entry.sources],
    }, candidates);
  }
  if (!entry.successFetch) {
    return failure("url", urlPath, "unreachable", {
      url: targetNorm,
      matched: true,
      fetched: false,
      failure: entry.failure,
      sources: [...entry.sources],
    }, []);
  }
  if (entry.httpStatus !== null && (entry.httpStatus < 200 || entry.httpStatus >= 400)) {
    return failure("url", urlPath, "unreachable", {
      url: targetNorm,
      matched: true,
      httpStatus: entry.httpStatus,
      sources: [...entry.sources],
    }, []);
  }
  const finalUrl = entry.finalUrl ?? resolvedDoc?.finalUrl ?? targetNorm;
  return success(
    "url",
    urlPath,
    {
      url: targetNorm,
      finalUrl,
      pageType: resolvedDoc?.pageType ?? "article",
      docId: resolvedDoc?.docId ?? null,
      httpStatus: entry.httpStatus ?? resolvedDoc?.httpStatus ?? null,
      matchedSources: [...entry.sources],
    },
    {
      url: targetNorm,
      finalUrl,
      pageType: resolvedDoc?.pageType ?? "article",
      docId: resolvedDoc?.docId ?? null,
      title: resolvedDoc?.title ?? null,
      httpStatus: entry.httpStatus ?? resolvedDoc?.httpStatus ?? null,
      observedAt: resolvedDoc?.observedAt ?? null,
      chain: resolvedDoc?.chain ?? [],
      bodyHash: resolvedDoc?.bodyHash ?? null,
      hash: resolvedDoc?.bodyHash ?? resolvedDoc?.assetHash ?? null,
      matchedSources: [...entry.sources],
    },
  );
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// ── 2 · direct_pdf ─────────────────────────────────────────────────

function pdfUnescape(value: string): string {
  return value
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\b/g, "\b")
    .replace(/\\f/g, "\f")
    .replace(/\\\(/g, "(")
    .replace(/\\\)/g, ")")
    .replace(/\\\\/g, "\\")
    .replace(/\\([0-7]{1,3})/g, (_m, octal: string) => String.fromCharCode(Number.parseInt(octal, 8) & 0xff));
}

function extractPdfTextJs(bytes: Buffer): { pages: number; pageTexts: string[]; text: string } {
  const latin = bytes.toString("latin1");
  const pageMatches = latin.match(/\/Type\s*\/Page(?!s)\b/g)?.length ?? 0;
  let countFromHeader = 0;
  for (const match of latin.matchAll(/\/Count\s+(\d+)/g)) {
    const n = Number(match[1]);
    if (Number.isFinite(n) && n > countFromHeader) countFromHeader = n;
  }
  const pages = pageMatches > 0 ? pageMatches : countFromHeader;
  const chunks: string[] = [];
  for (const match of latin.matchAll(/stream\r?\n?([\s\S]*?)endstream/g)) {
    const raw = match[1] ?? "";
    const dictStart = Math.max(0, (match.index ?? 0) - 400);
    const dict = latin.slice(dictStart, match.index ?? 0);
    let content = raw;
    if (/\/FlateDecode/.test(dict)) {
      try {
        content = inflateSync(Buffer.from(raw, "latin1")).toString("latin1");
      } catch {
        continue;
      }
    }
    const textParts: string[] = [];
    const pushLiteral = (literal: string) => {
      const decoded = pdfUnescape(literal);
      const trimmed = decoded.replace(/\s+/g, " ").trim();
      if (trimmed) textParts.push(trimmed);
    };
    for (const m of content.matchAll(/\(((?:\\.|[^()\\])*)\)\s*(?:Tj|'|")/g)) pushLiteral(m[1] ?? "");
    for (const m of content.matchAll(/\[((?:[^\[\]]|\\.)*)\]\s*TJ/g)) {
      for (const inner of (m[1] ?? "").matchAll(/\(((?:\\.|[^()\\])*)\)/g)) pushLiteral(inner[1] ?? "");
    }
    if (textParts.length) chunks.push(textParts.join(" "));
  }
  const text = chunks.join("\n").replace(/\s+/g, " ").trim();
  const pageTexts = Array.from({ length: Math.max(0, pages) }, () => "");
  if (text && pageTexts.length) pageTexts[0] = text;
  return { pages, pageTexts, text };
}

async function parsePdf(
  bytes: Buffer,
  deps: PreflightDeps,
): Promise<{
  pages: number;
  pageTexts: string[];
  text: string;
  tool: string;
}> {
  const dir = await mkdtemp(path.join(tmpdir(), "reinlab-preflight-pdf-"));
  const file = path.join(dir, "source.pdf");
  await writeFile(file, bytes, { mode: 0o600 });
  const run: PreflightCommandRunner = deps.runCommand ?? defaultRunCommand;
  let infoPages: number | null = null;
  try {
    const info = await run("pdfinfo", [file], { timeoutMs: 15_000 });
    const m = /^Pages:\s+(\d+)/m.exec(info.stdout);
    if (m) infoPages = Number(m[1]);
  } catch {
    // pdfinfo 不可用或 PDF 结构损坏：继续走 pdftotext / JS 兜底。
  }
  let pageTexts: string[] | null = null;
  let tool = "js-fallback";
  try {
    const textResult = await run(
      "pdftotext",
      ["-q", "-layout", "-enc", "UTF-8", file, "-"],
      { timeoutMs: 20_000, maxBuffer: 16 * 1024 * 1024 },
    );
    const parts = textResult.stdout.split("\f");
    if (parts.length && parts.at(-1) === "") parts.pop();
    if (parts.length) {
      pageTexts = parts.map((part) => part.trim());
      tool = "pdftotext";
    }
  } catch {
    // pdftotext 不可用或解析失败：继续 JS 兜底。
  }
  if (!pageTexts) {
    const js = extractPdfTextJs(bytes);
    if (infoPages === null && !js.pages) throw new Error("无法解析 PDF 页数");
    const count = infoPages ?? js.pages;
    if (!Number.isFinite(count) || count <= 0) throw new Error("PDF 页数不是正数");
    const aligned = Array.from({ length: count }, (_, i) => js.pageTexts[i] ?? "");
    if (!aligned.some((t) => t.trim()) && js.text) aligned[0] = js.text;
    pageTexts = aligned;
    tool = "js-fallback";
  }
  let pages = infoPages ?? pageTexts.length;
  if (pageTexts.length > pages) pages = pageTexts.length;
  if (!Number.isFinite(pages) || pages <= 0) throw new Error("PDF 页数不是正数");
  const text = pageTexts.join("\n").trim();
  return { pages, pageTexts, text, tool };
}

async function acquireBytes(
  input: PreflightRequest,
  deps: PreflightDeps,
  options: {
    maxBytes: number;
    timeoutMs: number;
    headers?: Record<string, string>;
    urlPath: string;
    allowNetwork: boolean;
  },
): Promise<{
  bytes: Buffer;
  source: "bytes" | "cas" | "fetch";
  url: string | null;
  finalUrl: string | null;
  httpStatus: number | null;
  chain: PublicFetchHop[];
  mime: string | null;
}> {
  if (Buffer.isBuffer(input.bytes) && input.bytes.length > 0) {
    if (input.bytes.length > options.maxBytes)
      throw new ApiFailure("PREFLIGHT_TOO_LARGE", 413, "本地字节超过大小上限。");
    return {
      bytes: input.bytes,
      source: "bytes",
      url: typeof input.sourceUrl === "string" ? input.sourceUrl : input.url ?? null,
      finalUrl: typeof input.sourceUrl === "string" ? input.sourceUrl : input.url ?? null,
      httpStatus: null,
      chain: [],
      mime: null,
    };
  }
  const readAssetFn = deps.readAsset ?? readDocumentAsset;
  if (input.docId && readAssetFn) {
    const doc: StoredDocument | null = await getDocument(input.account, input.runId, input.docId);
    const candidates = Array.isArray(doc?.candidates) ? doc.candidates : [];
    const camel = candidates.find(
      (candidate) =>
        typeof candidate.storageKey === "string" &&
        (!input.url || safeNormalize(candidate.url) === safeNormalize(input.url)),
    );
    if (camel?.storageKey) {
      const bytes = await readAssetFn(input.account, input.runId, String(camel.storageKey));
      if (bytes && bytes.length > 0 && bytes.length <= options.maxBytes) {
        return {
          bytes,
          source: "cas",
          url: input.url ?? doc?.finalUrl ?? null,
          finalUrl: doc?.finalUrl ?? input.url ?? null,
          httpStatus: doc?.httpStatus ?? null,
          chain: [],
          mime: doc?.mimeType ?? null,
        };
      }
    }
  }
  if (!input.url) throw new ApiFailure("PREFLIGHT_SOURCE_MISSING", 400, "没有可用的 URL 或本地字节。");
  if (!options.allowNetwork) throw new ApiFailure("PREFLIGHT_NETWORK_BLOCKED", 409, "软水位后只允许本地字节/元数据。");
  const response = await transportOf(deps)(input.url, {
    maxBytes: options.maxBytes,
    timeoutMs: options.timeoutMs,
    ...(options.headers ? { headers: options.headers } : {}),
  });
  if (response.status < 200 || response.status >= 300)
    throw new ApiFailure(
      "PREFLIGHT_HTTP_STATUS",
      response.status === 404 || response.status === 403 || response.status === 401 || response.status === 409 || response.status === 422
        ? response.status
        : 502,
      `上游返回 ${response.status}`,
    );
  if (!response.bytes.length) throw new ApiFailure("PREFLIGHT_EMPTY_BODY", 422, "上游返回空正文。");
  return {
    bytes: response.bytes,
    source: "fetch",
    url: input.url,
    finalUrl: response.finalUrl,
    httpStatus: response.status,
    chain: response.chain,
    mime: response.headers["content-type"] ?? null,
  };
}

function safeNormalize(raw: unknown): string {
  if (typeof raw !== "string") return "";
  try {
    return normalizeUrl(raw);
  } catch {
    return raw;
  }
}

function looksLikeHtml(bytes: Buffer, mime: string | null): boolean {
  const lowerMime = String(mime ?? "").toLowerCase();
  if (lowerMime.includes("text/html") || lowerMime.includes("application/xhtml")) return true;
  const sample = bytes.subarray(0, 1024).toString("utf8").trimStart().toLowerCase();
  return (
    sample.startsWith("<!doctype html") ||
    sample.startsWith("<html") ||
    sample.startsWith("<head") ||
    sample.startsWith("<body") ||
    sample.includes("<html") ||
    sample.includes("<head")
  );
}

async function validateDirectPdf(input: PreflightRequest, deps: PreflightDeps): Promise<PreflightOutcome> {
  const urlPath = pathOf(input, "url", "url");
  const allowNetwork = input.allowNetwork !== false;
  let acquired: Awaited<ReturnType<typeof acquireBytes>>;
  try {
    acquired = await acquireBytes(input, deps, {
      maxBytes: PDF_LIMIT,
      timeoutMs: 25_000,
      headers: { accept: "application/pdf,*/*;q=0.5" },
      urlPath,
      allowNetwork,
    });
  } catch (error) {
    const err = error as ApiFailure & { message?: string };
    return failure("direct_pdf", urlPath, "unreadable_pdf", {
      stage: "fetch",
      url: input.url ?? null,
      reason: err?.message ?? String(error),
      code: err?.code ?? null,
    });
  }
  const bytes = acquired.bytes;
  const digest = sha256Hex(bytes);
  const magicOk = bytes.length >= 5 && bytes.subarray(0, 5).toString("ascii") === "%PDF-";
  if (!magicOk) {
    const html = looksLikeHtml(bytes, acquired.mime);
    const reasonCode = html ? "html_instead_of_pdf" : "unreadable_pdf";
    return failure(
      "direct_pdf",
      urlPath,
      reasonCode,
      {
        url: input.url ?? null,
        finalUrl: acquired.finalUrl,
        httpStatus: acquired.httpStatus,
        mimeType: acquired.mime,
        bytes: bytes.length,
        sha256: digest,
        magic: bytes.subarray(0, 8).toString("latin1"),
        htmlDetected: html,
      },
      [],
      { source: acquired.source, chain: acquired.chain },
    );
  }
  const stored = await storeAssetSafe(deps, input.account, input.runId, bytes, {
    mimeType: "application/pdf",
    ext: "pdf",
  });
  let parsed: Awaited<ReturnType<typeof parsePdf>>;
  try {
    parsed = await parsePdf(bytes, deps);
  } catch (error) {
    return failure(
      "direct_pdf",
      urlPath,
      "unreadable_pdf",
      {
        url: input.url ?? null,
        finalUrl: acquired.finalUrl,
        httpStatus: acquired.httpStatus,
        mimeType: acquired.mime,
        bytes: bytes.length,
        sha256: digest,
        stage: "parse",
        reason: String((error as Error)?.message ?? error).slice(0, 200),
        storageKey: stored.asset?.storageKey ?? null,
        ...(stored.storageError ? { storageError: stored.storageError } : {}),
      },
      [],
      { source: acquired.source, chain: acquired.chain },
    );
  }
  const pageLocators = parsed.pageTexts
    .map((text, index) => ({ page: index + 1, text }))
    .filter((entry) => entry.text.trim().length > 0)
    .map((entry) => ({
      page: entry.page,
      chars: entry.text.length,
      excerpt: entry.text.slice(0, 160),
    }));
  const pageTextLengths = parsed.pageTexts.map((text) => text.length);
  const baseMeasurements = {
    url: input.url ?? null,
    finalUrl: acquired.finalUrl,
    httpStatus: acquired.httpStatus,
    source: acquired.source,
    mimeType: "application/pdf",
    bytes: bytes.length,
    sha256: digest,
    pages: parsed.pages,
    tool: parsed.tool,
    pageLocators,
    pageTextLengths,
    textLength: parsed.text.length,
    textSample: parsed.text.slice(0, 500),
    storageKey: stored.asset?.storageKey ?? null,
    assetHash: stored.asset?.hash ?? digest,
    ...(stored.storageError ? { storageError: stored.storageError } : {}),
  };
  if (!parsed.text || parsed.text.trim().length === 0) {
    return failure(
      "direct_pdf",
      urlPath,
      "no_text_layer",
      {
        url: input.url ?? null,
        finalUrl: acquired.finalUrl,
        bytes: bytes.length,
        sha256: digest,
        pages: parsed.pages,
        tool: parsed.tool,
        textLength: 0,
        pageLocators: [],
        storageKey: stored.asset?.storageKey ?? null,
        ...(stored.storageError ? { storageError: stored.storageError } : {}),
      },
      [],
      baseMeasurements,
    );
  }
  return success(
    "direct_pdf",
    urlPath,
    {
      url: input.url ?? null,
      finalUrl: acquired.finalUrl,
      httpStatus: acquired.httpStatus,
      bytes: bytes.length,
      pages: parsed.pages,
      sha256: digest,
      textLength: parsed.text.length,
      nonEmptyPages: pageLocators.map((entry) => entry.page),
      storageKey: stored.asset?.storageKey ?? null,
    },
    baseMeasurements,
  );
}

// ── 3 · git_repo ───────────────────────────────────────────────────

function parseGitHubRepo(raw: string): { owner: string; repo: string } | null {
  const value = raw.trim();
  const scp = /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(value);
  if (scp) return { owner: scp[1], repo: scp[2].replace(/\.git$/i, "") };
  let url: URL;
  try {
    url = new URL(value.includes("://") ? value : `https://${value}`);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (host !== "github.com" && host !== "www.github.com") return null;
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length < 2) return null;
  const owner = decodeURIComponent(segments[0]);
  let repo = decodeURIComponent(segments[1]).replace(/\.git$/i, "");
  if (!owner || !repo) return null;
  if (["search", "explore", "topics", "login", "settings", "orgs", "users", "marketplace", "sponsors", "features"].includes(owner.toLowerCase()))
    return null;
  // 允许 /owner/repo、/tree/...、/blob/... 等合法路径；个人页只有 owner 一段已拒绝。
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) return null;
  return { owner, repo };
}

const SOURCE_EXT_RE =
  /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|kts|swift|php|c|cc|cpp|cxx|h|hh|hpp|cs|scala|ex|exs|erl|hs|lua|r|jl|dart|vue|svelte|astro|sql|sh|bash|zsh|ps1|zig|nim|clj|cljs|fs|fsx|ml|mli|groovy|gradle)$/i;
const SOURCE_DIRS = new Set([
  "src",
  "source",
  "lib",
  "app",
  "apps",
  "packages",
  "pkg",
  "cmd",
  "internal",
  "server",
  "client",
  "web",
  "frontend",
  "backend",
  "core",
  "modules",
  "components",
  "api",
  "services",
  "scripts",
  "include",
  "engine",
  "runtime",
  "sdk",
  "test",
  "tests",
  "__tests__",
]);
const DOC_ONLY_DIRS = new Set([
  "docs",
  "doc",
  "documentation",
  "wiki",
  "media",
  "images",
  "image",
  "img",
  "assets",
  "public",
  "static",
  "screenshots",
  "screenshot",
  "promo",
  "marketing",
  "examples",
  "design",
  "art",
  "brand",
]);

function githubHeaders(): Record<string, string> {
  return {
    accept: "application/vnd.github+json",
    "user-agent": "ReinLab/1.0 (swarm sensing preflight)",
    "x-github-api-version": "2022-11-28",
  };
}

async function fetchJsonFromUrl(
  url: string,
  deps: PreflightDeps,
  maxBytes = 3 * 1024 * 1024,
): Promise<{ status: number; data: any; bytes: Buffer; finalUrl: string }> {
  const response = await transportOf(deps)(url, {
    maxBytes,
    timeoutMs: 20_000,
    headers: githubHeaders(),
  });
  let data: any = null;
  if (response.bytes.length) {
    try {
      data = JSON.parse(response.bytes.toString("utf8"));
    } catch {
      if (response.status >= 200 && response.status < 300)
        throw new ApiFailure("PREFLIGHT_BAD_JSON", 502, "上游返回的不是 JSON。");
    }
  }
  return { status: response.status, data, bytes: response.bytes, finalUrl: response.finalUrl };
}

async function validateGitRepo(input: PreflightRequest, deps: PreflightDeps): Promise<PreflightOutcome> {
  const urlPath = pathOf(input, "url", "url");
  const raw = typeof input.url === "string" ? input.url.trim() : "";
  const parsed = raw ? parseGitHubRepo(raw) : null;
  if (!parsed) {
    return failure("git_repo", urlPath, "not_repository", {
      url: raw || null,
      reason: "not_a_github_owner_repo_url",
    });
  }
  if (input.allowNetwork === false) {
    throw new ApiFailure("PREFLIGHT_NETWORK_BLOCKED", 409, "软水位后只允许本地字节/元数据，不能新建 GitHub 联网探测。");
  }
  let repoResponse: { status: number; data: any; bytes: Buffer; finalUrl: string };
  try {
    repoResponse = await fetchJsonFromUrl(
      `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`,
      deps,
    );
  } catch (error) {
    return failure("git_repo", urlPath, "not_repository", {
      url: raw,
      stage: "github_repo",
      providerError: true,
      reason: String((error as Error)?.message ?? error).slice(0, 200),
    });
  }
  if (repoResponse.status === 404) {
    return failure("git_repo", urlPath, "not_repository", {
      url: raw,
      stage: "github_repo",
      status: 404,
      reason: "github_repository_not_found",
    });
  }
  if (repoResponse.status < 200 || repoResponse.status >= 300 || !repoResponse.data)
    return failure("git_repo", urlPath, "not_repository", {
      url: raw,
      stage: "github_repo",
      status: repoResponse.status,
      providerError: true,
      reason: String(repoResponse.data?.message ?? `github returned ${repoResponse.status}`).slice(0, 200),
    });
  const repo = repoResponse.data as Record<string, any>;
  const fullName = typeof repo.full_name === "string" ? repo.full_name : "";
  const defaultBranch = typeof repo.default_branch === "string" ? repo.default_branch : "";
  if (!/^[^/\s]+\/[^/\s]+$/.test(fullName) || !defaultBranch)
    return failure("git_repo", urlPath, "not_repository", {
      url: raw,
      stage: "github_repo",
      reason: "missing_full_name_or_default_branch",
    });
  let commitResponse: { status: number; data: any; bytes: Buffer; finalUrl: string };
  try {
    commitResponse = await fetchJsonFromUrl(
      `https://api.github.com/repos/${fullName}/commits/${encodeURIComponent(defaultBranch)}`,
      deps,
      2 * 1024 * 1024,
    );
  } catch (error) {
    return failure("git_repo", urlPath, "not_repository", {
      url: raw,
      canonicalRepo: fullName,
      stage: "commit",
      providerError: true,
      reason: String((error as Error)?.message ?? error).slice(0, 180),
    });
  }
  if (commitResponse.status < 200 || commitResponse.status >= 300 || !commitResponse.data)
    return failure("git_repo", urlPath, "not_repository", {
      url: raw,
      canonicalRepo: fullName,
      stage: "commit",
      status: commitResponse.status,
      providerError: true,
    });
  const commitSha = String(commitResponse.data?.sha ?? "");
  const treeSha = String(commitResponse.data?.commit?.tree?.sha ?? "");
  if (!/^[a-f0-9]{40}$/i.test(commitSha) || !/^[a-f0-9]{40}$/i.test(treeSha))
    return failure("git_repo", urlPath, "not_repository", {
      url: raw,
      canonicalRepo: fullName,
      stage: "commit",
      reason: "missing_commit_or_tree_sha",
    });
  let treeResponse: { status: number; data: any; bytes: Buffer; finalUrl: string };
  try {
    treeResponse = await fetchJsonFromUrl(
      `https://api.github.com/repos/${fullName}/git/trees/${treeSha}`,
      deps,
      3 * 1024 * 1024,
    );
  } catch (error) {
    return failure("git_repo", urlPath, "no_source_tree", {
      url: raw,
      canonicalRepo: fullName,
      commitSha,
      stage: "tree",
      providerError: true,
      reason: String((error as Error)?.message ?? error).slice(0, 180),
    });
  }
  if (treeResponse.status < 200 || treeResponse.status >= 300 || !treeResponse.data)
    return failure("git_repo", urlPath, "no_source_tree", {
      url: raw,
      canonicalRepo: fullName,
      commitSha,
      stage: "tree",
      status: treeResponse.status,
      providerError: true,
    });
  const treeEntries: any[] = Array.isArray(treeResponse.data?.tree) ? treeResponse.data.tree : [];
  const topLevel = treeEntries.slice(0, 200).map((entry) => ({
    path: String(entry.path ?? ""),
    type: entry.type === "tree" ? "tree" : "blob",
    sha: String(entry.sha ?? ""),
    ...(typeof entry.size === "number" ? { size: entry.size } : {}),
  }));
  const sourceItems = topLevel
    .filter((entry) => {
      const name = entry.path;
      const lower = name.toLowerCase();
      if (!name || lower.startsWith(".")) return false;
      if (entry.type === "blob") return SOURCE_EXT_RE.test(name);
      if (DOC_ONLY_DIRS.has(lower)) return false;
      if (SOURCE_DIRS.has(lower)) return true;
      return !/^(readme|license|licence|changelog|contributing|notice|authors|code_of_conduct)/i.test(lower);
    })
    .map((entry) => ({
      ...entry,
      kind: entry.type === "tree" ? "source_dir" : "source_file",
      locator: `${fullName}@${commitSha}:${entry.path}`,
      url: `https://github.com/${fullName}/${entry.type === "tree" ? "tree" : "blob"}/${commitSha}/${entry.path}`,
    }));
  const htmlUrl = typeof repo.html_url === "string" ? repo.html_url : `https://github.com/${fullName}`;
  const fetchedAt = (deps.now?.() ?? new Date()).toISOString();
  if (sourceItems.length === 0) {
    return failure(
      "git_repo",
      urlPath,
      "no_source_tree",
      {
        url: raw,
        canonicalRepo: fullName,
        repoUrl: htmlUrl,
        defaultBranch,
        commitSha,
        treeSha,
        topLevel: topLevel.map((entry) => entry.path).slice(0, 100),
        reason: "no_locatable_source_items",
      },
      topLevel.slice(0, 20).map((entry) => ({
        id: entry.path,
        kind: entry.type === "tree" ? "source_dir" : "file",
        title: entry.path,
      })),
      { topLevelCount: topLevel.length, treeTruncated: Boolean(treeResponse.data?.truncated) },
    );
  }
  const snapshotBytes = Buffer.from(
    JSON.stringify(
      {
        provider: "github",
        canonicalRepo: fullName,
        repoUrl: htmlUrl,
        defaultBranch,
        commitSha,
        treeSha,
        fetchedAt,
        truncated: Boolean(treeResponse.data?.truncated),
        tree: topLevel,
        sourceItems,
      },
      null,
      2,
    ),
    "utf8",
  );
  const stored = await storeAssetSafe(deps, input.account, input.runId, snapshotBytes, {
    mimeType: "application/json",
    ext: "json",
  });
  const measurements = {
    provider: "github",
    requested: { owner: parsed.owner, repo: parsed.repo },
    canonicalRepo: fullName,
    repoUrl: htmlUrl,
    defaultBranch,
    commitSha,
    treeSha,
    treeTruncated: Boolean(treeResponse.data?.truncated),
    topLevelCount: topLevel.length,
    topLevel: topLevel.map((entry) => entry.path).slice(0, 200),
    sourceItems,
    treeSnapshot: {
      sha256: sha256Hex(snapshotBytes),
      bytes: snapshotBytes.length,
      storageKey: stored.asset?.storageKey ?? null,
      assetHash: stored.asset?.hash ?? null,
      ...(stored.storageError ? { storageError: stored.storageError } : {}),
    },
    fetchedAt,
  };
  return success(
    "git_repo",
    urlPath,
    {
      url: raw,
      canonicalRepo: fullName,
      repoUrl: htmlUrl,
      defaultBranch,
      commitSha,
      sourceItemCount: sourceItems.length,
      treeStorageKey: stored.asset?.storageKey ?? null,
    },
    measurements,
  );
}

// ── 4 · captioned_video ────────────────────────────────────────────

type VideoRef = { url: string; platform: string; videoId: string | null };

function parseVideoRef(raw: string): VideoRef {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { url: raw, platform: "unknown", videoId: null };
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  if (host === "youtu.be") {
    const id = url.pathname.split("/").filter(Boolean)[0] ?? "";
    return { url: raw, platform: "youtube", videoId: /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null };
  }
  if (host.endsWith("youtube.com") || host.endsWith("youtube-nocookie.com")) {
    let id = url.searchParams.get("v");
    if (!id) {
      const parts = url.pathname.split("/").filter(Boolean);
      if (["shorts", "embed", "live", "v"].includes(parts[0] ?? "")) id = parts[1] ?? null;
    }
    return {
      url: raw,
      platform: "youtube",
      videoId: id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null,
    };
  }
  if (host.endsWith("bilibili.com") || host === "b23.tv") {
    const match = /(BV[0-9A-Za-z]{10,})/i.exec(url.pathname) ?? /(BV[0-9A-Za-z]{10,})/i.exec(raw);
    const av = /\/video\/av(\d+)/i.exec(url.pathname);
    return {
      url: raw,
      platform: "bilibili",
      videoId: match ? match[1] : av ? `av${av[1]}` : null,
    };
  }
  return { url: raw, platform: host, videoId: null };
}

type SubtitleTrack = { language: string; automatic: boolean; baseUrl?: string };

function languageBase(language: string): string {
  return language.trim().toLowerCase().replace(/_/g, "-").split("-")[0] ?? "";
}

function languageMatches(trackLanguage: string, requested: string): boolean {
  const a = trackLanguage.trim().toLowerCase().replace(/_/g, "-");
  const b = requested.trim().toLowerCase().replace(/_/g, "-");
  if (a === b) return true;
  return languageBase(a) === languageBase(b) && Boolean(languageBase(a));
}

function selectTrack(tracks: SubtitleTrack[], requested?: string): SubtitleTrack | null {
  if (!tracks.length) return null;
  if (!requested) return tracks.find((track) => !track.automatic) ?? tracks[0] ?? null;
  const exact = tracks.find((track) => track.language.toLowerCase() === requested.trim().toLowerCase());
  if (exact) return exact;
  const base = tracks.find((track) => languageMatches(track.language, requested));
  if (base) return base;
  return null;
}

type CaptionCue = { start: number; end: number; text: string };

function parseTimestamp(value: string): number {
  const normalized = value.trim().replace(",", ".");
  const parts = normalized.split(":").map(Number);
  if (parts.some((part) => !Number.isFinite(part))) return NaN;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 1) return parts[0];
  return NaN;
}

function decodeBasicEntities(text: string): string {
  return text
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(Number(d)))
    .replace(/\s+/g, " ")
    .trim();
}

function parseCaptionText(text: string): CaptionCue[] {
  const normalized = text.replace(/\r/g, "");
  if (normalized.includes("-->")) {
    const lines = normalized.split("\n");
    const cues: CaptionCue[] = [];
    let index = 0;
    while (index < lines.length) {
      const line = lines[index] ?? "";
      if (line.includes("-->")) {
        const [left, right] = line.split("-->");
        const start = parseTimestamp((left ?? "").trim().split(/\s+/).pop() ?? "");
        const end = parseTimestamp((right ?? "").trim().split(/\s+/)[0] ?? "");
        const textParts: string[] = [];
        index += 1;
        while (index < lines.length && (lines[index] ?? "").trim() !== "") {
          const cleaned = decodeBasicEntities(lines[index] ?? "");
          if (cleaned) textParts.push(cleaned);
          index += 1;
        }
        const cueText = textParts.join(" ").trim();
        if (Number.isFinite(start) && cueText)
          cues.push({ start, end: Number.isFinite(end) ? end : start, text: cueText });
      } else {
        index += 1;
      }
    }
    return cues;
  }
  if (/<text\b/i.test(normalized)) {
    const cues: CaptionCue[] = [];
    for (const match of normalized.matchAll(
      /<text\b[^>]*\bstart="([^"]+)"[^>]*\bdur="([^"]+)"[^>]*>([\s\S]*?)<\/text>/gi,
    )) {
      const start = Number(match[1]);
      const duration = Number(match[2]);
      const cueText = decodeBasicEntities(match[3] ?? "");
      if (Number.isFinite(start) && cueText)
        cues.push({ start, end: start + (Number.isFinite(duration) ? duration : 0), text: cueText });
    }
    return cues;
  }
  return [];
}

async function ytDlpMetadata(
  url: string,
  run: PreflightCommandRunner,
): Promise<Record<string, any>> {
  const { stdout } = await run(
    "yt-dlp",
    ["--no-warnings", "--skip-download", "--dump-single-json", "--no-playlist", url],
    { timeoutMs: 35_000, maxBuffer: 10 * 1024 * 1024 },
  );
  const start = stdout.indexOf("{");
  if (start < 0) throw new Error("yt-dlp 没有返回 JSON");
  return JSON.parse(stdout.slice(start)) as Record<string, any>;
}

function tracksFromYtDlp(meta: Record<string, any>): SubtitleTrack[] {
  const tracks: SubtitleTrack[] = [];
  const manual = asRecord(meta.subtitles);
  for (const [language, entries] of Object.entries(manual)) {
    if (Array.isArray(entries) && entries.length)
      tracks.push({ language, automatic: false });
  }
  const auto = asRecord(meta.automatic_captions);
  for (const [language, entries] of Object.entries(auto)) {
    if (Array.isArray(entries) && entries.length)
      tracks.push({ language, automatic: true, ...(tracks.some((t) => t.language === language && !t.automatic) ? {} : {}) });
  }
  return tracks;
}

async function downloadYtDlpSubtitle(
  url: string,
  track: SubtitleTrack,
  run: PreflightCommandRunner,
): Promise<{ raw: string; cues: CaptionCue[]; file: string } | null> {
  const dir = await mkdtemp(path.join(tmpdir(), "reinlab-preflight-captions-"));
  const template = path.join(dir, "cap.%(ext)s");
  const args = [
    "--no-warnings",
    "--skip-download",
    "--no-playlist",
    track.automatic ? "--write-auto-subs" : "--write-subs",
    "--sub-langs",
    track.language,
    "--sub-format",
    "vtt",
    "--output",
    template,
    url,
  ];
  await run("yt-dlp", args, { timeoutMs: 45_000, maxBuffer: 8 * 1024 * 1024 });
  const files = (await readdir(dir)).filter((name) => /\.(vtt|srt)$/i.test(name));
  for (const name of files) {
    const raw = await readFile(path.join(dir, name), "utf8");
    const cues = parseCaptionText(raw);
    if (cues.length) return { raw, cues, file: name };
  }
  return null;
}

function extractBalancedJson(html: string, marker: string): any | null {
  const markerIndex = html.indexOf(marker);
  if (markerIndex < 0) return null;
  const start = html.indexOf("{", markerIndex);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

async function youtubeFallbackCaptions(
  videoId: string,
  requested: string | undefined,
  deps: PreflightDeps,
): Promise<{
  ok: boolean;
  reason?: string;
  reasonCode?: "captions_missing" | "language_mismatch";
  language?: string;
  automatic?: boolean;
  cues?: CaptionCue[];
  raw?: string;
  available?: string[];
  videoId?: string;
}> {
  try {
    const page = await transportOf(deps)(`https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`, {
      maxBytes: 4 * 1024 * 1024,
      timeoutMs: 20_000,
      headers: {
        accept: "text/html,application/xhtml+xml",
        "accept-language": "en-US,en;q=0.8",
      },
    });
    if (page.status < 200 || page.status >= 300)
      return { ok: false, reason: `youtube watch page 返回 ${page.status}`, reasonCode: "captions_missing" };
    const html = page.bytes.toString("utf8");
    const player =
      extractBalancedJson(html, "ytInitialPlayerResponse") ??
      extractBalancedJson(html, '"ytInitialPlayerResponse"');
    const playerVideoId = String(player?.videoDetails?.videoId ?? "");
    if (playerVideoId && playerVideoId !== videoId)
      return {
        ok: false,
        reason: `视频标识与字幕轨不一致：请求 ${videoId}，页面 ${playerVideoId}`,
        reasonCode: "captions_missing",
        videoId: playerVideoId,
      };
    const rawTracks = player?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
    const tracks: SubtitleTrack[] = Array.isArray(rawTracks)
      ? rawTracks.flatMap((entry: any) => {
          const language = String(entry?.languageCode ?? entry?.lang ?? "");
          const baseUrl = typeof entry?.baseUrl === "string" ? entry.baseUrl : "";
          if (!language || !baseUrl) return [];
          const automatic = entry?.kind === "asr" || /auto/i.test(String(entry?.name?.simpleText ?? ""));
          return [{ language, automatic, baseUrl }];
        })
      : [];
    if (!tracks.length)
      return {
        ok: false,
        reason: "YouTube 页面没有公开字幕轨",
        reasonCode: "captions_missing",
        videoId: playerVideoId || videoId,
        available: [],
      };
    const selected = selectTrack(tracks, requested);
    if (!selected)
      return {
        ok: false,
        reason: `没有请求的语言字幕（要求 ${requested}）`,
        reasonCode: "language_mismatch",
        videoId: playerVideoId || videoId,
        available: [...new Set(tracks.map((track) => track.language))],
      };
    const subtitle = await transportOf(deps)(selected.baseUrl ?? "", {
      maxBytes: 2 * 1024 * 1024,
      timeoutMs: 20_000,
      headers: { accept: "text/xml,text/vtt,application/xml,*/*;q=0.5" },
    });
    if (subtitle.status < 200 || subtitle.status >= 300)
      return {
        ok: false,
        reason: `字幕轨返回 ${subtitle.status}`,
        reasonCode: "captions_missing",
        videoId: playerVideoId || videoId,
      };
    const raw = subtitle.bytes.toString("utf8");
    const cues = parseCaptionText(raw);
    if (!cues.length)
      return {
        ok: false,
        reason: "字幕轨没有带时间码的非空字幕",
        reasonCode: "captions_missing",
        videoId: playerVideoId || videoId,
        available: [...new Set(tracks.map((track) => track.language))],
      };
    return {
      ok: true,
      language: selected.language,
      automatic: selected.automatic,
      cues,
      raw,
      videoId: playerVideoId || videoId,
    };
  } catch (error) {
    return {
      ok: false,
      reason: `YouTube 公开字幕接口失败：${String((error as Error)?.message ?? error).slice(0, 180)}`,
      reasonCode: "captions_missing",
    };
  }
}

async function validateCaptionedVideo(input: PreflightRequest, deps: PreflightDeps): Promise<PreflightOutcome> {
  const urlPath = pathOf(input, "url", "url");
  const raw = typeof input.url === "string" ? input.url.trim() : "";
  if (!raw)
    return failure("captioned_video", urlPath, "captions_missing", { url: null, reason: "missing_url" });
  if (input.allowNetwork === false) {
    throw new ApiFailure("PREFLIGHT_NETWORK_BLOCKED", 409, "软水位后只允许本地字节/元数据，不能新建视频字幕联网探测。");
  }
  const ref = parseVideoRef(raw);
  const requested = typeof input.language === "string" && input.language.trim() ? input.language.trim() : undefined;
  const run = deps.runCommand ?? defaultRunCommand;
  const attempts: Array<{ provider: string; error: string }> = [];
  let selected: {
    provider: string;
    videoId: string;
    language: string;
    automatic: boolean;
    cues: CaptionCue[];
    raw: string;
  } | null = null;
  let languageMismatch: { available: string[]; requested: string } | null = null;
  let ytDlpMetaId: string | null = null;

  let meta: Record<string, any> | null = null;
  try {
    meta = await ytDlpMetadata(raw, run);
    ytDlpMetaId = String(meta?.id ?? "") || null;
    if (ref.videoId && ytDlpMetaId && !ytDlpMetaId.includes(ref.videoId) && !ref.videoId.includes(ytDlpMetaId)) {
      return failure("captioned_video", urlPath, "captions_missing", {
        url: raw,
        videoId: ref.videoId,
        trackVideoId: ytDlpMetaId,
        provider: "yt-dlp",
        reason: "video_id_mismatch",
        attempts,
      });
    }
    const tracks = tracksFromYtDlp(meta);
    const chosen = selectTrack(tracks, requested);
    if (chosen) {
      if (requested && !languageMatches(chosen.language, requested))
        languageMismatch = { available: [...new Set(tracks.map((track) => track.language))], requested };
      else {
        const downloaded = await downloadYtDlpSubtitle(raw, chosen, run);
        if (downloaded?.cues.length) {
          selected = {
            provider: "yt-dlp",
            videoId: ytDlpMetaId ?? ref.videoId ?? String(meta?.id ?? ""),
            language: chosen.language,
            automatic: chosen.automatic,
            cues: downloaded.cues,
            raw: downloaded.raw,
          };
        } else {
          attempts.push({ provider: "yt-dlp", error: "字幕轨下载后没有带时间码的非空字幕" });
        }
      }
    } else if (tracks.length === 0) {
      attempts.push({ provider: "yt-dlp", error: "元数据里没有字幕轨" });
    } else if (requested) {
      languageMismatch = { available: [...new Set(tracks.map((track) => track.language))], requested };
    } else {
      attempts.push({ provider: "yt-dlp", error: "没有可选字幕轨" });
    }
  } catch (error) {
    attempts.push({
      provider: "yt-dlp",
      error: String((error as Error)?.message ?? error).slice(0, 180),
    });
  }

  if (!selected && !languageMismatch && ref.videoId && ref.platform === "youtube") {
    const fallback = await youtubeFallbackCaptions(ref.videoId, requested, deps);
    if (fallback.ok && fallback.cues && fallback.language) {
      if (requested && !languageMatches(fallback.language, requested)) {
        languageMismatch = {
          available: [...new Set(fallback.cues ? [fallback.language] : [])],
          requested,
        };
      } else {
        selected = {
          provider: "youtube-public-captions",
          videoId: fallback.videoId ?? ref.videoId,
          language: fallback.language,
          automatic: Boolean(fallback.automatic),
          cues: fallback.cues,
          raw: fallback.raw ?? "",
        };
      }
    } else {
      attempts.push({ provider: "youtube-public-captions", error: fallback.reason ?? "没有可用字幕" });
      if (fallback.reasonCode === "language_mismatch" && fallback.available && requested)
        languageMismatch = { available: fallback.available, requested };
      else if (fallback.reasonCode === "captions_missing" && fallback.videoId && fallback.videoId !== ref.videoId) {
        return failure("captioned_video", urlPath, "captions_missing", {
          url: raw,
          videoId: ref.videoId,
          trackVideoId: fallback.videoId,
          provider: "youtube-public-captions",
          reason: "video_id_mismatch",
          attempts,
        });
      }
    }
  }

  if (!selected && languageMismatch) {
    return failure(
      "captioned_video",
      pathOf(input, "language", "url"),
      "language_mismatch",
      {
        url: raw,
        videoId: ref.videoId ?? ytDlpMetaId,
        provider: "yt-dlp",
        requestedLanguage: languageMismatch.requested,
        availableLanguages: languageMismatch.available,
        reason: "requested_language_not_in_subtitle_tracks",
      },
      languageMismatch.available.slice(0, 20).map((language) => ({
        id: language,
        kind: "subtitle_track",
        title: language,
        language,
      })),
    );
  }
  if (!selected) {
    return failure(
      "captioned_video",
      urlPath,
      "captions_missing",
      {
        url: raw,
        videoId: ref.videoId ?? ytDlpMetaId,
        providerError: attempts.length > 0,
        reason: "no_non_empty_timed_captions",
        attempts,
      },
      [],
    );
  }
  if (requested && !languageMatches(selected.language, requested)) {
    return failure(
      "captioned_video",
      pathOf(input, "language", "url"),
      "language_mismatch",
      {
        url: raw,
        videoId: selected.videoId,
        provider: selected.provider,
        requestedLanguage: requested,
        selectedLanguage: selected.language,
        reason: "requested_language_not_in_subtitle_tracks",
      },
      [{ id: selected.language, kind: "subtitle_track", title: selected.language, language: selected.language }],
    );
  }
  if (ref.videoId && selected.videoId && selected.videoId !== ref.videoId) {
    return failure("captioned_video", urlPath, "captions_missing", {
      url: raw,
      videoId: ref.videoId,
      trackVideoId: selected.videoId,
      provider: selected.provider,
      reason: "video_id_mismatch",
    });
  }
  const fetchedAt = (deps.now?.() ?? new Date()).toISOString();
  const snapshot = {
    provider: selected.provider,
    url: raw,
    platform: ref.platform,
    videoId: selected.videoId || ref.videoId,
    language: selected.language,
    track: selected.automatic ? "auto" : "manual",
    fetchedAt,
    cueCount: selected.cues.length,
    cues: selected.cues.slice(0, 200),
    subtitleSample: selected.raw.slice(0, 8000),
  };
  const snapshotBytes = Buffer.from(JSON.stringify(snapshot), "utf8");
  const stored = await storeAssetSafe(deps, input.account, input.runId, snapshotBytes, {
    mimeType: "application/json",
    ext: "json",
  });
  const measurements = {
    provider: selected.provider,
    url: raw,
    platform: ref.platform,
    videoId: selected.videoId || ref.videoId,
    language: selected.language,
    track: selected.automatic ? "auto" : "manual",
    requestedLanguage: requested ?? null,
    timecodeChecked: true,
    cueCount: selected.cues.length,
    cuesSample: selected.cues.slice(0, 5),
    firstCue: selected.cues[0],
    snapshot: {
      sha256: sha256Hex(snapshotBytes),
      bytes: snapshotBytes.length,
      storageKey: stored.asset?.storageKey ?? null,
      assetHash: stored.asset?.hash ?? null,
      ...(stored.storageError ? { storageError: stored.storageError } : {}),
    },
    fetchedAt,
    attempts,
  };
  return success(
    "captioned_video",
    urlPath,
    {
      url: raw,
      videoId: selected.videoId || ref.videoId,
      provider: selected.provider,
      language: selected.language,
      track: selected.automatic ? "auto" : "manual",
      cueCount: selected.cues.length,
      firstCue: selected.cues[0],
      snapshotStorageKey: stored.asset?.storageKey ?? null,
    },
    measurements,
  );
}

// ── 5 · high_res_image ─────────────────────────────────────────────

const IMAGE_EXT: Record<string, string> = {
  jpeg: "jpg",
  jpg: "jpg",
  png: "png",
  webp: "webp",
  gif: "gif",
  avif: "avif",
  tiff: "tiff",
  svg: "svg",
  heif: "heif",
};

async function validateHighResImage(input: PreflightRequest, deps: PreflightDeps): Promise<PreflightOutcome> {
  const urlPath = pathOf(input, "url", "url");
  let acquired: Awaited<ReturnType<typeof acquireBytes>>;
  try {
    acquired = await acquireBytes(input, deps, {
      maxBytes: IMAGE_LIMIT,
      timeoutMs: 25_000,
      headers: { accept: "image/*,*/*;q=0.5" },
      urlPath,
      allowNetwork: input.allowNetwork !== false,
    });
  } catch (error) {
    const err = error as ApiFailure & { message?: string };
    return failure("high_res_image", urlPath, "decode_failed", {
      stage: "fetch",
      url: input.url ?? null,
      reason: err?.message ?? String(error),
      code: err?.code ?? null,
    });
  }
  const bytes = acquired.bytes;
  const digest = sha256Hex(bytes);
  let meta: {
    width?: number;
    height?: number;
    format?: string;
    space?: string;
    channels?: number;
    pages?: number;
  };
  try {
    const sharpModule = await import("sharp");
    const sharp = sharpModule.default;
    meta = await sharp(bytes, { failOn: "error", limitInputPixels: 268_402_689 }).metadata();
    if (!meta.width || !meta.height || !meta.format) throw new Error("解码后缺少宽高或格式");
    // 实际完整解码一遍，避免只读到伪造文件头。
    await sharp(bytes, { failOn: "error", limitInputPixels: 268_402_689 })
      .rotate()
      .resize({ width: 1, height: 1, fit: "inside" })
      .raw()
      .toBuffer();
  } catch (error) {
    return failure("high_res_image", urlPath, "decode_failed", {
      stage: "decode",
      url: input.url ?? null,
      finalUrl: acquired.finalUrl,
      bytes: bytes.length,
      sha256: digest,
      reason: String((error as Error)?.message ?? error).slice(0, 200),
    });
  }
  const width = Number(meta.width);
  const height = Number(meta.height);
  const format = String(meta.format ?? "").toLowerCase();
  const stored = await storeAssetSafe(deps, input.account, input.runId, bytes, {
    mimeType: `image/${format === "jpg" ? "jpeg" : format}`,
    ...(IMAGE_EXT[format] ? { ext: IMAGE_EXT[format] } : {}),
  });
  const minWidth =
    typeof input.minWidth === "number" && Number.isFinite(input.minWidth) && input.minWidth > 0
      ? Math.floor(input.minWidth)
      : null;
  const minHeight =
    typeof input.minHeight === "number" && Number.isFinite(input.minHeight) && input.minHeight > 0
      ? Math.floor(input.minHeight)
      : null;
  const longEdge = Math.max(width, height);
  const requiredLongEdge = minWidth === null && minHeight === null ? 1600 : null;
  const tooLow =
    (minWidth !== null && width < minWidth) ||
    (minHeight !== null && height < minHeight) ||
    (requiredLongEdge !== null && longEdge < requiredLongEdge);
  const baseMeasurements = {
    url: input.url ?? null,
    finalUrl: acquired.finalUrl,
    httpStatus: acquired.httpStatus,
    source: acquired.source,
    bytes: bytes.length,
    sha256: digest,
    width,
    height,
    longEdge,
    format,
    space: meta.space ?? null,
    channels: meta.channels ?? null,
    pages: meta.pages ?? 1,
    decoded: true,
    minWidth,
    minHeight,
    requiredLongEdge,
    storageKey: stored.asset?.storageKey ?? null,
    assetHash: stored.asset?.hash ?? digest,
    ...(stored.storageError ? { storageError: stored.storageError } : {}),
  };
  if (tooLow) {
    return failure(
      "high_res_image",
      urlPath,
      "resolution_too_low",
      {
        url: input.url ?? null,
        finalUrl: acquired.finalUrl,
        width,
        height,
        longEdge,
        format,
        minWidth,
        minHeight,
        requiredLongEdge,
        sha256: digest,
        storageKey: stored.asset?.storageKey ?? null,
      },
      [],
      baseMeasurements,
    );
  }
  return success(
    "high_res_image",
    urlPath,
    {
      url: input.url ?? null,
      finalUrl: acquired.finalUrl,
      width,
      height,
      longEdge,
      format,
      sha256: digest,
      storageKey: stored.asset?.storageKey ?? null,
    },
    baseMeasurements,
  );
}

// ── 6 · geo_point ──────────────────────────────────────────────────

function parsePoint(value: unknown): [number, number] | null {
  if (Array.isArray(value) && value.length >= 2) {
    const lng = Number(value[0]);
    const lat = Number(value[1]);
    return Number.isFinite(lng) && Number.isFinite(lat) ? [lng, lat] : null;
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (obj.at !== undefined) {
      const nested = parsePoint(obj.at);
      if (nested) return nested;
    }
    if (obj.wgs84 !== undefined) {
      const nested = parsePoint(obj.wgs84);
      if (nested) return nested;
    }
    const lngRaw = obj.lng ?? obj.lon ?? obj.longitude;
    const latRaw = obj.lat ?? obj.latitude;
    const lng = Number(lngRaw);
    const lat = Number(latRaw);
    if (Number.isFinite(lng) && Number.isFinite(lat)) return [lng, lat];
  }
  return null;
}

function haversineM(a: [number, number], b: [number, number]): number {
  const R = 6_371_000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b[1] - a[1]);
  const dLng = toRad(b[0] - a[0]);
  const lat1 = toRad(a[1]);
  const lat2 = toRad(b[1]);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

function parseBounds(value: unknown): [number, number, number, number] | null {
  if (Array.isArray(value) && value.length >= 4) {
    const nums = value.slice(0, 4).map(Number);
    if (nums.every((n) => Number.isFinite(n))) return [nums[0], nums[1], nums[2], nums[3]];
    return null;
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const minLng = Number(obj.minLng ?? obj.west ?? obj.w);
    const minLat = Number(obj.minLat ?? obj.south ?? obj.s);
    const maxLng = Number(obj.maxLng ?? obj.east ?? obj.e);
    const maxLat = Number(obj.maxLat ?? obj.north ?? obj.n);
    if ([minLng, minLat, maxLng, maxLat].every((n) => Number.isFinite(n)))
      return [minLng, minLat, maxLng, maxLat];
  }
  return null;
}

type PoiRecord = {
  provider: string;
  poiId: string | null;
  name: string;
  address: string | null;
  district: string | null;
  province: string | null;
  city: string | null;
  rawAt: [number, number] | null;
  rawCrs: string;
  coordinateSystem: "WGS84";
  wgs84: [number, number];
  queriedAt: string;
  photos?: unknown;
  source?: unknown;
};

function normalizePoi(raw: unknown, fallbackQueriedAt: string): PoiRecord | null {
  const obj = asRecord(raw);
  const provider = String(obj.provider ?? "unknown");
  const wgs84 = parsePoint(obj.wgs84 ?? obj.at ?? [obj.longitude, obj.latitude]);
  if (!wgs84) return null;
  const rawAt = parsePoint(obj.rawAt) ?? wgs84;
  const rawCrs =
    typeof obj.rawCrs === "string" && obj.rawCrs
      ? obj.rawCrs
      : provider === "amap"
        ? "GCJ-02"
        : "WGS84";
  const queriedAt =
    typeof obj.queriedAt === "string" && obj.queriedAt ? obj.queriedAt : fallbackQueriedAt;
  const name = String(obj.name ?? "").trim();
  const districtRaw = obj.district ?? obj.adname ?? obj.administrativeArea ?? null;
  const cityRaw = obj.city ?? obj.cityName ?? null;
  const provinceRaw = obj.province ?? obj.pname ?? null;
  return {
    provider,
    poiId: obj.poiId === null || obj.poiId === undefined ? null : String(obj.poiId),
    name,
    address:
      obj.address === null || obj.address === undefined ? null : String(obj.address),
    district: districtRaw === null || districtRaw === undefined ? null : String(districtRaw),
    province: provinceRaw === null || provinceRaw === undefined ? null : String(provinceRaw),
    city: cityRaw === null || cityRaw === undefined ? null : String(cityRaw),
    rawAt,
    rawCrs,
    coordinateSystem: "WGS84",
    wgs84,
    queriedAt,
    ...(obj.photos !== undefined ? { photos: obj.photos } : {}),
    ...(obj.source !== undefined ? { source: obj.source } : {}),
  };
}

function poiCandidates(places: PoiRecord[]): PreflightCandidate[] {
  return places.slice(0, 20).map((poi, index) => ({
    id: poi.poiId ?? `poi-${index + 1}`,
    kind: "geo_point",
    title: poi.name,
    poiId: poi.poiId,
    name: poi.name,
    provider: poi.provider,
    address: poi.address,
    district: poi.district,
    wgs84: poi.wgs84,
    rawAt: poi.rawAt,
    rawCrs: poi.rawCrs,
    queriedAt: poi.queriedAt,
  }));
}

function poiSearchText(poi: PoiRecord): string {
  return [poi.name, poi.address, poi.district, poi.city, poi.province].filter(Boolean).join(" ").toLowerCase();
}

async function validateGeoPoint(input: PreflightRequest, deps: PreflightDeps): Promise<PreflightOutcome> {
  const receiptPath = pathOf(input, "placeReceiptId", "geo_point");
  const placeReceiptId = String(
    input.placeReceiptId ?? input.geoReceiptId ?? "",
  ).trim();
  if (!placeReceiptId) {
    return failure("geo_point", receiptPath, "missing_geo_receipt", {
      placeReceiptId: null,
      claimedCoordinates: parsePoint(input.claimedAt ?? input.coordinates ?? input.at ?? input.wgs84 ?? input.rawAt),
      reason: "raw_coordinates_not_accepted_without_sense_geo_places_receipt",
    });
  }
  const lookup = await deps.database.withAccount(input.account, async (client) => {
    const row = (
      await client.query(
        `select id,op,details,observed_at,member,route_id,parent_id
           from swarm_receipt
          where account_id=$1 and run_id=$2 and id=$3
          limit 1`,
        [input.account, input.runId, placeReceiptId],
      )
    ).rows[0];
    return row ?? null;
  });
  const geoOps = new Set(["sense_geo_places", "geo_places", "geoPlaces"]);
  if (!lookup || !geoOps.has(String(lookup.op ?? ""))) {
    return failure("geo_point", receiptPath, "missing_geo_receipt", {
      placeReceiptId,
      found: Boolean(lookup),
      op: lookup ? String(lookup.op ?? "") : null,
      reason: lookup ? "receipt_is_not_sense_geo_places" : "receipt_not_in_run",
    });
  }
  const details = typeof lookup.details === "string" ? safeJsonParse(lookup.details) : lookup.details;
  const detailsObj = asRecord(details);
  const rawPlaces = Array.isArray(detailsObj.results)
    ? detailsObj.results
    : Array.isArray(detailsObj.candidates)
      ? detailsObj.candidates
      : Array.isArray(detailsObj.places)
        ? detailsObj.places
        : [];
  const fallbackTime = new Date(lookup.observed_at ?? Date.now()).toISOString();
  const places = rawPlaces
    .map((entry) => normalizePoi(entry, fallbackTime))
    .filter((entry): entry is PoiRecord => Boolean(entry));
  if (!places.length) {
    return failure("geo_point", receiptPath, "missing_geo_receipt", {
      placeReceiptId,
      reason: "receipt_has_no_poi",
      resultCount: rawPlaces.length,
    });
  }
  const candidates = poiCandidates(places);
  const receiptTargetKey =
    typeof detailsObj.targetKey === "string"
      ? detailsObj.targetKey
      : typeof detailsObj.targetId === "string"
        ? detailsObj.targetId
        : null;
  if (receiptTargetKey && input.targetKey && receiptTargetKey !== input.targetKey) {
    return failure("geo_point", pathOf(input, "targetKey", "geo_point"), "coordinate_mismatch", {
      placeReceiptId,
      receiptTargetKey,
      requestedTargetKey: input.targetKey,
      reason: "receipt_target_scope_mismatch",
    }, candidates);
  }
  let selected: PoiRecord | null = null;
  if (typeof input.poiIndex === "number" && Number.isFinite(input.poiIndex)) {
    const index = Math.trunc(input.poiIndex);
    if (index >= 0 && index < places.length) selected = places[index] ?? null;
  }
  if (!selected && input.poiId !== undefined && input.poiId !== null && String(input.poiId).trim() !== "") {
    const wanted = String(input.poiId).trim();
    selected = places.find((poi) => poi.poiId === wanted) ?? null;
    if (!selected) {
      return failure("geo_point", pathOf(input, "poiId", "geo_point"), "ambiguous_place", {
        placeReceiptId,
        requestedPoiId: wanted,
        reason: "poi_id_not_among_receipt_candidates",
        candidatesCount: places.length,
      }, candidates);
    }
  }
  if (!selected) {
    const targetText = String(input.targetName ?? input.query ?? "").trim().toLowerCase();
    if (places.length === 1) {
      selected = places[0] ?? null;
    } else if (targetText) {
      const tokens = targetText.split(/\s+/).filter(Boolean);
      const scored = places.map((poi) => {
        const text = poiSearchText(poi);
        let score = 0;
        if (poi.name.toLowerCase() === targetText) score = 100;
        else if (poi.name.toLowerCase().includes(targetText) || targetText.includes(poi.name.toLowerCase()))
          score = 60;
        else {
          const hits = tokens.filter((token) => text.includes(token)).length;
          if (hits > 0) score = 20 + hits * 10;
        }
        return { poi, score };
      });
      const maxScore = Math.max(...scored.map((entry) => entry.score));
      const top = scored.filter((entry) => entry.score === maxScore && maxScore > 0).map((entry) => entry.poi);
      if (top.length === 1) selected = top[0] ?? null;
    }
    if (!selected) {
      return failure("geo_point", pathOf(input, "poiId", "geo_point"), "ambiguous_place", {
        placeReceiptId,
        targetName: targetText || null,
        reason: "multiple_or_unmatched_poi_candidates",
        candidatesCount: places.length,
      }, candidates);
    }
  }
  const poi = selected;
  const claimed = parsePoint(
    input.claimedAt ?? input.coordinates ?? input.at ?? input.wgs84 ?? input.rawAt,
  );
  if (claimed) {
    const distanceM = Math.round(haversineM(claimed, poi.wgs84));
    if (distanceM > 200) {
      return failure(
        "geo_point",
        pathOf(input, "claimedAt", "geo_point"),
        "coordinate_mismatch",
        {
          placeReceiptId,
          claimed,
          expectedWgs84: poi.wgs84,
          rawAt: poi.rawAt,
          rawCrs: poi.rawCrs,
          distanceM,
          toleranceM: 200,
          reason: "claimed_coordinate_differs_from_receipt_poi",
          note: "geo_point 只接受宿主按 receiptId 取回的 WGS84 坐标，不接受模型手填裸坐标。",
        },
        candidates,
      );
    }
  }
  const bounds = parseBounds(input.bounds);
  if (bounds) {
    const [minLng, minLat, maxLng, maxLat] = bounds;
    const inBounds =
      poi.wgs84[0] >= minLng && poi.wgs84[0] <= maxLng && poi.wgs84[1] >= minLat && poi.wgs84[1] <= maxLat;
    if (!inBounds) {
      return failure(
        "geo_point",
        pathOf(input, "bounds", "geo_point"),
        "coordinate_mismatch",
        {
          placeReceiptId,
          wgs84: poi.wgs84,
          bounds: { minLng, minLat, maxLng, maxLat },
          reason: "poi_outside_requested_bounds",
        },
        candidates,
      );
    }
  }
  const observed = {
    receiptId: placeReceiptId,
    provider: poi.provider,
    poiId: poi.poiId,
    name: poi.name,
    address: poi.address,
    district: poi.district,
    coordinateSystem: "WGS84",
    rawCrs: poi.rawCrs,
    rawAt: poi.rawAt,
    wgs84: poi.wgs84,
    queriedAt: poi.queriedAt,
  };
  return success(
    "geo_point",
    pathOf(input, "placeReceiptId", "geo_point"),
    observed,
    {
      ...observed,
      administrativeArea: {
        province: poi.province,
        city: poi.city,
        district: poi.district,
      },
      at: poi.wgs84,
      receiptObservedAt: fallbackTime,
      targetKey: input.targetKey ?? null,
      targetId: input.targetId ?? null,
      targetName: input.targetName ?? input.query ?? null,
      query: input.query ?? input.targetName ?? null,
      candidatesCount: places.length,
      claimed: claimed ?? null,
    },
  );
}

// ── 统一校验 + 落库 ────────────────────────────────────────────────

async function runValidator(input: PreflightRequest, deps: PreflightDeps): Promise<PreflightOutcome> {
  switch (input.kind) {
    case "url":
      return validateUrlPage(input, deps);
    case "direct_pdf":
      return validateDirectPdf(input, deps);
    case "git_repo":
      return validateGitRepo(input, deps);
    case "captioned_video":
      return validateCaptionedVideo(input, deps);
    case "high_res_image":
      return validateHighResImage(input, deps);
    case "geo_point":
      return validateGeoPoint(input, deps);
    default:
      return failure(input.kind, basePathOf(input, "target"), "unseen_url", {
        kind: input.kind,
        reason: "unsupported_preflight_kind",
      });
  }
}

const fallbackReasonByKind = (kind: PreflightKind): string => {
  switch (kind) {
    case "url":
      return "unreachable";
    case "direct_pdf":
      return "unreadable_pdf";
    case "git_repo":
      return "not_repository";
    case "captioned_video":
      return "captions_missing";
    case "high_res_image":
      return "decode_failed";
    case "geo_point":
      return "missing_geo_receipt";
    default:
      return "unseen_url";
  }
};

export async function runPreflight(input: PreflightRequest, deps: PreflightDeps): Promise<PreflightResult> {
  if (!VALID_KINDS.has(String(input.kind)))
    throw new ApiFailure("PREFLIGHT_KIND_INVALID", 400, "不认识的预检对象类型。");
  if (!input.account || !input.runId || !input.receiptId)
    throw new ApiFailure("PREFLIGHT_ARGUMENT_INVALID", 400, "预检需要 account、runId 与 receiptId。");
  const targetKey = (typeof input.targetKey === "string" && input.targetKey.trim()) || GLOBAL_TARGET_KEY;
  const requirementId =
    (typeof input.requirementId === "string" && input.requirementId.trim()) || "global";
  const ruleVersion =
    (typeof input.ruleVersion === "string" && input.ruleVersion.trim()) || PREFLIGHT_RULE_VERSION;
  let outcome: PreflightOutcome;
  try {
    outcome = await runValidator(input, deps);
  } catch (error) {
    const message = String((error as Error)?.message ?? error).slice(0, 240);
    const fieldPath = basePathOf(input, input.kind === "url" ? "url" : input.kind);
    outcome = failure(input.kind, fieldPath, fallbackReasonByKind(input.kind), {
      error: message,
      code: (error as { code?: string })?.code ?? null,
    });
  }
  const measurements = {
    ...outcome.measurements,
    kind: input.kind,
    fieldPath: outcome.fieldPath,
    passed: outcome.passed,
    reasonCode: outcome.reasonCode,
    observed: outcome.observed,
    fieldErrors: outcome.fieldErrors,
  };
  const row = await deps.database.withAccount(input.account, async (client) => {
    const result = await client.query(
      `insert into swarm_probe (
         account_id, run_id, receipt_id, target_key, requirement_id, rule_version,
         passed, reason, measurements, candidates
       ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb)
       on conflict (account_id, run_id, receipt_id, target_key, requirement_id, rule_version)
       do update set
         passed = excluded.passed,
         reason = excluded.reason,
         measurements = excluded.measurements,
         candidates = excluded.candidates,
         observed_at = now()
       returning id, observed_at`,
      [
        input.account,
        input.runId,
        input.receiptId.slice(0, 200),
        targetKey.slice(0, 200),
        requirementId.slice(0, 200),
        ruleVersion.slice(0, 120),
        outcome.passed,
        outcome.reasonCode,
        JSON.stringify(measurements),
        JSON.stringify(outcome.candidates),
      ],
    );
    return result.rows[0] as { id: string; observed_at: Date | string };
  });
  const id = String(row?.id ?? randomUUID());
  const observedAt = row?.observed_at ? new Date(row.observed_at).toISOString() : new Date().toISOString();
  return {
    id,
    probeId: id,
    passed: outcome.passed,
    kind: input.kind,
    receiptId: input.receiptId,
    targetKey,
    requirementId,
    ruleVersion,
    fieldPath: outcome.fieldPath,
    reasonCode: outcome.reasonCode,
    reason: outcome.reasonCode,
    observed: outcome.observed,
    measurements,
    candidates: outcome.candidates,
    fieldErrors: outcome.fieldErrors,
    observedAt,
  };
}

export function createPreflightService(deps: PreflightDeps): PreflightService {
  return { validate: (input) => runPreflight(input, deps) };
}

/** 软水位后该探针是否仍需公网读取（只有本地字节或纯元数据校验可继续）。 */
export function preflightNeedsNetwork(input: PreflightRequest): boolean {
  if (input.kind === "url" || input.kind === "geo_point") return false;
  if (Buffer.isBuffer(input.bytes) && input.bytes.length > 0) return false;
  if (input.docId) return false;
  if (input.allowNetwork === false) return false;
  return Boolean(input.url || input.sourceUrl || input.kind === "git_repo" || input.kind === "captioned_video");
}
