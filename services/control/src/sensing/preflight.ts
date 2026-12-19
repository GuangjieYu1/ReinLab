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
import type {
  AssetFilters,
  EvidencePackSidecar,
  SourceTier,
  SwarmAssetKind,
  SwarmContract,
} from "@reinlab/contracts";
import { ApiFailure } from "../api/errors";
import { publicAddress } from "../mcp/paper-http";
import type { ProbeAssetInput } from "./bus";
import { assertPublicHttpUrl, classifyLinkSource, extractPublishedAt } from "./links";
import {
  detectPageType,
  extractHtmlCandidates,
  extractHtmlTitle,
  extractMarkdownHeadings,
  getDocument,
  htmlToMarkdown,
  normalizeUrl,
  readDocumentAsset,
  storeDocument,
  storeDocumentAsset,
  type DocumentDatabase,
  type StoredDocument,
  type TocItem,
} from "./documents";

export const PREFLIGHT_RULE_VERSION = "preflight-v2";
export const GLOBAL_TARGET_KEY = "__global__";

export type PreflightKind = "url" | SwarmAssetKind;

export type Requirement = SwarmContract["assetRequirements"][number];
export type ProbeFilters = AssetFilters &
  Pick<Requirement, "minWidth" | "minHeight" | "language">;

export type ProbeFiles = {
  primary: StoredAsset;
  sidecars: Partial<Record<EvidencePackSidecar["name"], StoredAsset>>;
};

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
  /** 宿主产出的可精读文档引用（如 direct_pdf 自动建档后的 docId）。 */
  evidence?: { docId?: string; [key: string]: unknown };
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
  evidence?: { docId?: string; [key: string]: unknown };
};

export type PublicFetchOptions = {
  maxBytes?: number;
  timeoutMs?: number;
  headers?: Record<string, string>;
  parentReceiptId?: string | null;
  beforeRead?: (url: string, parentReceiptId: string | null) => Promise<void>;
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
  /** 每次真实公网读取（首读、深链、逐跳重定向）前由 bus 注入守卫复核。 */
  beforeRead?: (url: string, parentReceiptId: string | null) => Promise<void>;
};

export type PreflightRequest = {
  account: string;
  runId: string;
  /** 本次探针回执 id（swarm_receipt.id），失败观测也挂在它下面。 */
  receiptId: string;
  kind: PreflightKind;
  targetKey?: string | null;
  requirementId?: string;
  dimensionId?: string;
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
  maxBytes?: number;
  maxAspectRatio?: number;
  minChars?: number;
  maxCount?: number;
  requireCaptions?: boolean;
  language?: string;
  tag?: string;
  // 来源帖元信息（high_res_image）
  pageUrl?: string;
  pageTitle?: string;
  author?: string;
  platform?: string;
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
  // 内部：可见性与独立阶段裁剪（由 bus 注入，不来自模型参数）
  member?: string;
  role?: string;
  routeId?: string | null;
  independent?: boolean;
  parentReceiptId?: string;
  sourceReceiptId?: string;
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
  "readable_webpage",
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

const READ_LIMIT = 200 * 1024 * 1024;
const IMAGE_LIMIT = 25 * 1024 * 1024;
const PDF_LIMIT = 200 * 1024 * 1024;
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

/** 本机 TUN 代理（Clash / Mihomo / Surge）的 Fake-IP 网段（RFC 2544 198.18.0.0/15）。仅允许域名 DNS 解析结果命中，绝不允许直连字面 IP。 */
export function isTunFakeIp(address: string): boolean {
  const normalized = address.startsWith("::ffff:") ? address.slice(7) : address;
  const parts = normalized.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => Number(part));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  return octets[0] === 198 && (octets[1] === 18 || octets[1] === 19);
}

/** 公共 HTTP(S) 抓取：逐跳校验协议/主机/解析地址与守卫，不跟随到私网。 */
export async function fetchPublicBytes(url: string, options: PublicFetchOptions = {}): Promise<PublicFetchResponse> {
  const maxBytes = Math.max(1, Math.min(Number(options.maxBytes ?? READ_LIMIT), READ_LIMIT));
  const timeoutMs = Math.max(1_000, Math.min(Number(options.timeoutMs ?? 20_000), 120_000));
  let current = assertPublicHttpUrl(url).href;
  const chain: PublicFetchHop[] = [];
  for (let hop = 0; hop < REDIRECT_LIMIT; hop += 1) {
    const parsed = assertPublicHttpUrl(current);
    if (hop > 0 && !options.beforeRead)
      throw new ApiFailure("PREFLIGHT_EGRESS_DENIED", 403, "缺少读取守卫，禁止跟随重定向。");
    if (options.beforeRead) await options.beforeRead(parsed.href, options.parentReceiptId ?? null);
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
      if (
        !addresses.length ||
        addresses.some((entry) => !publicAddress(entry.address) && !isTunFakeIp(entry.address))
      )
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

const transportOf = (deps: PreflightDeps, parentReceiptId: string | null = null): PreflightTransport =>
  deps.fetch
    ? async (url, opts) => {
        if (deps.beforeRead) await deps.beforeRead(url, parentReceiptId);
        return deps.fetch!(url, { ...opts, parentReceiptId });
      }
    : (url, opts) =>
        fetchPublicBytes(url, {
          ...opts,
          parentReceiptId,
          ...(deps.beforeRead ? { beforeRead: deps.beforeRead } : {}),
        });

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

const SIDECAR_META: Record<EvidencePackSidecar["name"], { mime: string; ext: string }> = {
  toc: { mime: "application/json", ext: "json" },
  "pages.jsonl": { mime: "application/x-ndjson", ext: "jsonl" },
  meta: { mime: "application/json", ext: "json" },
  tree: { mime: "application/json", ext: "json" },
  snippets: { mime: "application/json", ext: "json" },
  transcript: { mime: "application/json", ext: "json" },
  "content.md": { mime: "text/markdown", ext: "md" },
  headings: { mime: "application/json", ext: "json" },
};

async function storeProbeAsset(
  deps: PreflightDeps,
  input: PreflightRequest,
  bytes: Buffer,
  options: { mimeType?: string | null; ext?: string } = {},
): Promise<StoredAsset> {
  const store = deps.storeAsset ?? storeDocumentAsset;
  return store(input.account, input.runId, bytes, options);
}

/** 落主件与派生件：写失败一律抛错，由调用方转成 storage_failed，禁止吞错通过。 */
export async function saveProbeFiles(
  deps: PreflightDeps,
  input: PreflightRequest,
  primary: StoredAsset,
  parts: Partial<Record<EvidencePackSidecar["name"], Buffer>>,
): Promise<ProbeFiles> {
  const sidecars: ProbeFiles["sidecars"] = {};
  for (const [rawName, bytes] of Object.entries(parts)) {
    if (!bytes) continue;
    const name = rawName as EvidencePackSidecar["name"];
    const meta = SIDECAR_META[name];
    if (!meta)
      throw new ApiFailure("PREFLIGHT_STORAGE_INVALID", 400, `不支持的派生件名：${rawName}`);
    const digest = sha256Hex(bytes);
    if (name === "content.md" && primary.hash === digest && primary.mimeType === meta.mime) {
      sidecars[name] = primary;
      continue;
    }
    if (name === "meta" && primary.hash === digest && primary.mimeType === meta.mime) {
      sidecars[name] = primary;
      continue;
    }
    sidecars[name] = await storeProbeAsset(deps, input, bytes, {
      mimeType: meta.mime,
      ext: meta.ext,
    });
  }
  return { primary, sidecars };
}

function storageFailure(
  kind: PreflightKind,
  path: string,
  error: unknown,
  input: PreflightRequest,
): PreflightOutcome {
  return failure(kind, path, "storage_failed", {
    url: input.url ?? null,
    stage: "storage",
    reason: String((error as Error)?.message ?? error).slice(0, 240),
    code: (error as { code?: string })?.code ?? null,
  });
}

const FILTER_KEYS = [
  "minWidth",
  "minHeight",
  "maxBytes",
  "maxAspectRatio",
  "minChars",
  "maxCount",
  "requireCaptions",
  "language",
  "tag",
] as const;

function probeInputError(path: string, message: string): never {
  throw new ApiFailure("PROBE_INPUT_INVALID", 422, message, {
    path,
    reasonCode: "probe_input_conflict",
    errors: [{ path, message }],
  });
}

/**
 * 按契约、任务与契约要求归一探针入参：
 * - discovery 统一用 GLOBAL_TARGET_KEY；audit/supplement 核目标在契约里；
 * - 显式 requirementId/kind/dimensionId/targetKey 冲突 422；
 * - 无歧义才补唯一要求，并强制契约门槛（禁止降标）；
 * - 拒绝模型传规则版本、storageKey 或非 Buffer bytes。
 */
export function resolveProbe(
  contract: SwarmContract,
  task: { targetId?: string | null; dimensionIds?: string[]; routeId?: string | null; owner?: string | null; id?: string } | null,
  input: ProbeAssetInput,
): ProbeAssetInput {
  const src: Record<string, unknown> = { ...(input as Record<string, unknown>) };
  if (Object.prototype.hasOwnProperty.call(src, "storageKey") && src.storageKey !== undefined)
    probeInputError("storageKey", "探针不接受 storageKey 注入。");
  if (Object.prototype.hasOwnProperty.call(src, "ruleVersion") && src.ruleVersion !== undefined)
    probeInputError("ruleVersion", "探针不接受调用方传入 ruleVersion。");
  if (src.bytes !== undefined && !Buffer.isBuffer(src.bytes))
    probeInputError("bytes", "探针只接受宿主本地 Buffer 字节，不接受模型注入。");
  const kind = String(src.kind ?? "") as PreflightKind;
  if (!VALID_KINDS.has(kind)) probeInputError("kind", "不支持的探针类型。");
  const mode = contract.mode;
  const targetIds = new Set((contract.targets ?? []).map((target) => target.targetId));
  const dimensionIds = new Set(contract.coverageDimensions.map((dim) => dim.id));

  const explicitTargetRaw = src.targetKey;
  let explicitTarget: string | null = null;
  if (typeof explicitTargetRaw === "string" && explicitTargetRaw.trim() !== "") {
    const value = explicitTargetRaw.trim();
    if (value.length <= 200 && value !== GLOBAL_TARGET_KEY && targetIds.has(value)) {
      explicitTarget = value;
    }
  }
  const taskTarget =
    typeof task?.targetId === "string" && task.targetId.trim() && targetIds.has(task.targetId.trim())
      ? task.targetId.trim()
      : null;
  let targetKey: string;
  if (mode === "discovery") {
    targetKey = GLOBAL_TARGET_KEY;
  } else {
    targetKey =
      taskTarget ??
      explicitTarget ??
      ((contract.targets ?? []).length === 1 ? contract.targets![0].targetId : GLOBAL_TARGET_KEY);
  }

  const explicitDimRaw = src.dimensionId;
  let explicitDimension: string | undefined;
  if (typeof explicitDimRaw === "string" && dimensionIds.has(explicitDimRaw.trim())) {
    explicitDimension = explicitDimRaw.trim();
  }
  const taskDims = Array.isArray(task?.dimensionIds)
    ? task!.dimensionIds
        .filter((dim): dim is string => typeof dim === "string" && dimensionIds.has(dim.trim()))
        .map((dim) => dim.trim())
    : [];

  const requirements = contract.assetRequirements ?? [];
  const reqsForTarget = (req: Requirement): boolean => {
    if (mode === "discovery" || targetKey === GLOBAL_TARGET_KEY) return true;
    const target = (contract.targets ?? []).find((entry) => entry.targetId === targetKey);
    if (!target) return false;
    const required = target.requiredDimensions?.length
      ? new Set(target.requiredDimensions)
      : dimensionIds;
    return required.has(req.dimensionId);
  };

  let requirement: Requirement | undefined;
  if (src.requirementId !== undefined && src.requirementId !== null && String(src.requirementId).trim() !== "") {
    const reqId = String(src.requirementId).trim();
    const matched = requirements.find((req) => req.id === reqId);
    if (matched && matched.kind === kind && reqsForTarget(matched)) {
      requirement = matched;
    }
  }
  if (!requirement && kind !== "url") {
    const narrowCandidates = requirements.filter((req) => {
      if (req.kind !== kind) return false;
      if (!reqsForTarget(req)) return false;
      if (explicitDimension && req.dimensionId !== explicitDimension) return false;
      if (taskDims.length > 0 && !taskDims.includes(req.dimensionId)) return false;
      return true;
    });
    if (narrowCandidates.length === 1) {
      requirement = narrowCandidates[0];
    } else if (narrowCandidates.length === 0) {
      const broadCandidates = requirements.filter((req) => req.kind === kind && reqsForTarget(req));
      if (broadCandidates.length === 1) requirement = broadCandidates[0];
    }
  }

  const out: ProbeAssetInput = { ...(input as ProbeAssetInput), targetKey };
  if (explicitDimension) out.dimensionId = explicitDimension;
  else delete out.dimensionId;
  if (requirement) {
    out.requirementId = requirement.id;
    out.dimensionId = requirement.dimensionId;
    const checkMin = (key: "minWidth" | "minHeight" | "minCount") => {
      const required = Number(requirement![key]);
      const provided = (input as Record<string, unknown>)[key];
      if (!(Number.isFinite(required) && required > 0)) return;
      if (provided === undefined) {
        (out as Record<string, unknown>)[key] = required;
        return;
      }
      if (typeof provided !== "number" || !Number.isFinite(provided) || provided < required)
        probeInputError(key, `${key} 不能低于契约要求（${required}），禁止降标。`);
    };
    checkMin("minWidth");
    checkMin("minHeight");
    // minChars 作为质量提示，不在探针读页前拒绝。
    const reqMinChars = Number(requirement.minChars);
    if (Number.isFinite(reqMinChars) && reqMinChars > 0) {
      const providedMinChars = (input as Record<string, unknown>).minChars;
      out.minChars =
        typeof providedMinChars === "number" && Number.isFinite(providedMinChars) && providedMinChars > 0
          ? Math.max(providedMinChars, reqMinChars)
          : reqMinChars;
    }
    const checkMax = (key: "maxBytes" | "maxAspectRatio" | "maxCount") => {
      const required = (requirement as Record<string, unknown>)[key];
      const provided = (input as Record<string, unknown>)[key];
      if (required === undefined) return;
      if (provided === undefined) {
        (out as Record<string, unknown>)[key] = required;
        return;
      }
      if (
        typeof provided !== "number" ||
        !Number.isFinite(provided) ||
        provided > Number(required)
      )
        probeInputError(key, `${key} 不能放宽契约上限（${String(required)}），禁止降标。`);
    };
    checkMax("maxBytes");
    checkMax("maxAspectRatio");
    checkMax("maxCount");
    const requiredCaptions = requirement.requireCaptions === false ? false : true;
    if (input.requireCaptions !== undefined) {
      if (typeof input.requireCaptions !== "boolean" || input.requireCaptions !== requiredCaptions)
        probeInputError("requireCaptions", "requireCaptions 与契约要求冲突。");
    }
    if (requirement.requireCaptions !== undefined) out.requireCaptions = requirement.requireCaptions;
    else delete out.requireCaptions;
    const requestedLanguage = input.language?.trim();
    if (requirement.language !== undefined) {
      if (
        requestedLanguage &&
        requestedLanguage.toLowerCase() !== requirement.language.trim().toLowerCase()
      )
        probeInputError("language", "language 与契约要求冲突。");
      out.language = requirement.language;
    } else if (requestedLanguage) {
      if (requiredCaptions === false)
        probeInputError("language", "requireCaptions=false 时不能要求字幕语言。");
      out.language = requestedLanguage;
    } else {
      delete out.language;
    }
    const requestedTag = input.tag?.trim();
    if (requirement.tag !== undefined) {
      if (requestedTag && requestedTag !== requirement.tag)
        probeInputError("tag", "tag 与契约要求冲突。");
      out.tag = requirement.tag;
    } else if (requestedTag) {
      out.tag = requestedTag;
    }
  } else if (src.requireCaptions === false && src.language !== undefined) {
    const requestedLanguage = typeof src.language === "string" ? src.language.trim() : "";
    if (requestedLanguage) probeInputError("language", "requireCaptions=false 时不能要求字幕语言。");
  }
  delete out.storageKey;
  delete out.ruleVersion;
  return out;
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
      `select id,op,doc_id,route_id,details,observed_at from swarm_receipt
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
  // 独立阶段：只认本路线（或全局/负责人无路线）的回执；别的路线的文档/回执不能授权。
  const routeVisibleReceipts = input.independent
    ? snapshot.receipts.filter((row: any) => {
        const route = row.route_id ? String(row.route_id) : null;
        return !route || !input.routeId || route === String(input.routeId);
      })
    : snapshot.receipts;
  const hiddenDocs = new Set<string>();
  if (input.independent && input.routeId) {
    const visibleDocIds = new Set<string>(
      routeVisibleReceipts.filter((row: any) => row.doc_id).map((row: any) => String(row.doc_id)),
    );
    for (const row of snapshot.receipts as any[]) {
      if (!row.doc_id) continue;
      const route = row.route_id ? String(row.route_id) : null;
      if (route && route !== String(input.routeId) && !visibleDocIds.has(String(row.doc_id)))
        hiddenDocs.add(String(row.doc_id));
    }
  }
  const visibleDocs =
    hiddenDocs.size > 0 ? docs.filter((doc) => !hiddenDocs.has(doc.docId)) : docs;
  snapshot.docs = visibleDocs;
  const docById = new Map(visibleDocs.map((doc) => [doc.docId, doc]));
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

  for (const doc of visibleDocs) {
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

  for (const row of routeVisibleReceipts as any[]) {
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
  const isHub = Boolean(
    entry.hub || resolvedDoc?.pageType === "hub_index" || resolvedDoc?.pageType === "aggregator",
  );
  const warnings: string[] = isHub ? ["hub_only"] : [];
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
      pageType: resolvedDoc?.pageType ?? (isHub ? "hub_index" : "article"),
      docId: resolvedDoc?.docId ?? null,
      httpStatus: entry.httpStatus ?? resolvedDoc?.httpStatus ?? null,
      matchedSources: [...entry.sources],
      ...(warnings.length ? { warnings } : {}),
    },
    {
      url: targetNorm,
      finalUrl,
      pageType: resolvedDoc?.pageType ?? (isHub ? "hub_index" : "article"),
      docId: resolvedDoc?.docId ?? null,
      title: resolvedDoc?.title ?? null,
      httpStatus: entry.httpStatus ?? resolvedDoc?.httpStatus ?? null,
      observedAt: resolvedDoc?.observedAt ?? null,
      chain: resolvedDoc?.chain ?? [],
      bodyHash: resolvedDoc?.bodyHash ?? null,
      hash: resolvedDoc?.bodyHash ?? resolvedDoc?.assetHash ?? null,
      matchedSources: [...entry.sources],
      ...(warnings.length ? { warnings } : {}),
    },
    candidates,
  );
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const isGuardError = (error: unknown): boolean =>
  error instanceof ApiFailure &&
  (error.code === "SOFT_WATERMARK_BLOCKED" ||
    error.code === "DOMAIN_READ_LIMIT" ||
    Boolean((error.extra as { guard?: unknown } | undefined)?.guard));

async function acquireBytes(
  input: PreflightRequest,
  deps: PreflightDeps,
  options: {
    maxBytes: number;
    timeoutMs: number;
    headers?: Record<string, string>;
    urlPath: string;
    allowNetwork: boolean;
    allowHttpErrors?: boolean;
    parentReceiptId?: string | null;
  },
): Promise<{
  bytes: Buffer;
  source: "bytes" | "cas" | "fetch";
  url: string | null;
  finalUrl: string;
  httpStatus: number | null;
  chain: PublicFetchHop[];
  mime: string | null;
}> {
  if (Buffer.isBuffer(input.bytes) && input.bytes.length > 0) {
    if (input.bytes.length > options.maxBytes)
      throw new ApiFailure("PREFLIGHT_TOO_LARGE", 413, "本地字节超过大小上限。");
    const sourceUrl =
      typeof input.sourceUrl === "string" ? input.sourceUrl : typeof input.url === "string" ? input.url : "";
    return {
      bytes: input.bytes,
      source: "bytes",
      url: sourceUrl || null,
      finalUrl: sourceUrl,
      httpStatus: typeof input.httpStatus === "number" ? input.httpStatus : null,
      chain: [],
      mime: typeof input.mimeType === "string" ? input.mimeType : null,
    };
  }
  const readAssetFn = deps.readAsset ?? readDocumentAsset;
  if (input.docId) {
    const doc: StoredDocument | null = await getDocument(input.account, input.runId, input.docId);
    if (!doc) throw new ApiFailure("PREFLIGHT_SOURCE_MISSING", 404, "指定的本地文档不在本 run。");
    const candidates = Array.isArray(doc.candidates) ? doc.candidates : [];
    const wanted = input.url ? safeNormalize(input.url) : null;
    const camel = candidates.find(
      (candidate) =>
        typeof candidate.storageKey === "string" &&
        (!wanted || safeNormalize(candidate.url) === wanted),
    );
    const matchesCandidateUrl =
      !!wanted && candidates.some((candidate) => safeNormalize(candidate.url) === wanted);
    if (
      wanted &&
      wanted !== safeNormalize(doc.urlKey) &&
      wanted !== safeNormalize(doc.finalUrl) &&
      !camel &&
      !matchesCandidateUrl
    ) {
      throw new ApiFailure("PREFLIGHT_SOURCE_MISMATCH", 409, "探针 URL 与 docId 所指文档路径/查询不一致。");
    }
    const storageKey =
      (camel?.storageKey as string | undefined) ||
      (typeof input.url === "string" &&
      input.url.trim() &&
      safeNormalize(input.url) !== safeNormalize(doc.urlKey) &&
      safeNormalize(input.url) !== safeNormalize(doc.finalUrl)
        ? undefined
        : doc.storageKey) ||
      undefined;
    if (storageKey && readAssetFn) {
      const bytes = await readAssetFn(input.account, input.runId, storageKey);
      if (bytes && bytes.length > 0) {
        if (bytes.length > options.maxBytes)
          throw new ApiFailure("PREFLIGHT_TOO_LARGE", 413, "本地字节超过大小上限。");
        const distinctUrl =
          typeof input.url === "string" &&
          safeNormalize(input.url) &&
          safeNormalize(input.url) !== safeNormalize(doc.urlKey) &&
          safeNormalize(input.url) !== safeNormalize(doc.finalUrl)
            ? input.url
            : null;
        return {
          bytes,
          source: "cas",
          url: input.url ?? camel?.url ?? doc.finalUrl ?? doc.urlKey ?? null,
          finalUrl: camel?.url ?? distinctUrl ?? doc.finalUrl ?? doc.urlKey ?? "",
          httpStatus: doc.httpStatus ?? null,
          chain: Array.isArray(doc.chain) ? (doc.chain as PublicFetchHop[]) : [],
          mime: doc.mimeType ?? null,
        };
      }
      throw new ApiFailure("PREFLIGHT_SOURCE_MISSING", 404, "文档字节不在本机 CAS 中。");
    }
  }
  if (!input.url) throw new ApiFailure("PREFLIGHT_SOURCE_MISSING", 400, "没有可用的 URL 或本地字节。");
  if (!options.allowNetwork) throw new ApiFailure("PREFLIGHT_NETWORK_BLOCKED", 409, "软水位后只允许本地字节/元数据。");
  const response = await transportOf(deps, options.parentReceiptId ?? null)(input.url, {
    maxBytes: options.maxBytes,
    timeoutMs: options.timeoutMs,
    ...(options.headers ? { headers: options.headers } : {}),
  });
  if (!options.allowHttpErrors && (response.status < 200 || response.status >= 300))
    throw new ApiFailure(
      "PREFLIGHT_HTTP_STATUS",
      response.status === 404 || response.status === 403 || response.status === 401 || response.status === 409 || response.status === 422
        ? response.status
        : 502,
      `上游返回 ${response.status}`,
    );
  if (!response.bytes.length && response.status >= 200 && response.status < 300)
    throw new ApiFailure("PREFLIGHT_EMPTY_BODY", 422, "上游返回空正文。");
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

async function readReceiptDetails(
  deps: PreflightDeps,
  account: string,
  runId: string,
  receiptId: string | null | undefined,
): Promise<Record<string, unknown> | null> {
  const id = typeof receiptId === "string" ? receiptId.trim() : "";
  if (!id) return null;
  const row = await deps.database.withAccount(account, async (client) => {
    const result = await client.query(
      `select details from swarm_receipt
        where account_id=$1 and run_id=$2 and id=$3 limit 1`,
      [account, runId, id],
    );
    return result.rows[0] ?? null;
  });
  if (!row) return null;
  const raw = row.details;
  const parsed = typeof raw === "string" ? safeJsonParse(raw) : raw;
  return asRecord(parsed);
}

async function resolveSourcePostMeta(
  input: PreflightRequest,
  deps: PreflightDeps,
): Promise<{ pageUrl: string | null; pageTitle: string | null; author: string | null; platform: string | null }> {
  const text = (value: unknown): string | null =>
    typeof value === "string" && value.trim() ? value.trim() : null;
  let pageUrl = text(input.pageUrl);
  let pageTitle = text(input.pageTitle);
  let author = text(input.author);
  let platform = text(input.platform);
  if (!pageUrl || !pageTitle || !author || !platform) {
    const parentId = text(input.sourceReceiptId) ?? text(input.parentReceiptId);
    const details = await readReceiptDetails(deps, input.account, input.runId, parentId);
    if (details) {
      const resultRaw =
        typeof details.result === "object" && details.result
          ? (details.result as Record<string, unknown>)
          : {};
      const merged = { ...resultRaw, ...details };
      pageUrl = pageUrl ?? text(merged.pageUrl) ?? text(merged.finalUrl) ?? text(merged.url);
      pageTitle = pageTitle ?? text(merged.title) ?? text(merged.pageTitle);
      author = author ?? text(merged.author);
      platform = platform ?? text(merged.platform);
    }
  }
  return { pageUrl, pageTitle, author, platform };
}

function isPublicHttp(raw: string): string | null {
  try {
    const url = assertPublicHttpUrl(raw);
    return url.href;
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

function extractPdfStreamText(content: string): string {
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
  return textParts.join(" ").replace(/\s+/g, " ").trim();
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
  const objects = new Map<string, string>();
  for (const match of latin.matchAll(/(\d+)\s+\d+\s+obj\b([\s\S]*?)endobj/g)) {
    objects.set(match[1] ?? "", match[2] ?? "");
  }
  const streamTextOf = (objId: string): string => {
    const body = objects.get(objId);
    if (!body) return "";
    const stream = /stream\r?\n?([\s\S]*?)endstream/.exec(body);
    if (!stream) return "";
    let content = stream[1] ?? "";
    if (/\/FlateDecode/.test(body.slice(0, 400))) {
      try {
        content = inflateSync(Buffer.from(content, "latin1")).toString("latin1");
      } catch {
        return "";
      }
    }
    return extractPdfStreamText(content);
  };
  const pageTexts: string[] = [];
  // 按页对象 /Contents 引用提取逐页正文；提取不到时按内容流顺序分摊，绝不把全文塞进第 1 页。
  for (const [, bodyRaw] of [...objects.entries()].sort((a, b) => Number(a[0]) - Number(b[0]))) {
    if (!/\/Type\s*\/Page(?!s)\b/.test(bodyRaw)) continue;
    const contents = /\/Contents\s*(\[([^\]]*)\]|(\d+)\s+\d+\s+R)/.exec(bodyRaw);
    const ids: string[] = [];
    if (contents) {
      if (contents[3]) ids.push(contents[3]);
      for (const match of (contents[2] ?? "").matchAll(/(\d+)\s+\d+\s+R/g)) ids.push(match[1] ?? "");
    }
    const pageText = ids
      .map((id) => streamTextOf(id.trim()))
      .filter(Boolean)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    pageTexts.push(pageText);
  }
  if (pageTexts.length < pages) {
    const chunks: string[] = [];
    for (const [, bodyRaw] of objects) {
      const stream = /stream\r?\n?([\s\S]*?)endstream/.exec(bodyRaw);
      if (!stream) continue;
      let content = stream[1] ?? "";
      if (/\/FlateDecode/.test(bodyRaw)) {
        try {
          content = inflateSync(Buffer.from(content, "latin1")).toString("latin1");
        } catch {
          continue;
        }
      }
      const text = extractPdfStreamText(content);
      if (text) chunks.push(text);
    }
    while (pageTexts.length < pages) {
      const index = pageTexts.length;
      pageTexts.push(chunks[index] ?? "");
    }
  }
  while (pageTexts.length > pages && pages > 0) pageTexts.pop();
  if (pages <= 0) {
    const fallback = pageTexts.filter(Boolean);
    if (fallback.length) return { pages: fallback.length, pageTexts: fallback, text: fallback.join("\n") };
  }
  const text = pageTexts.filter(Boolean).join("\n").replace(/\s+/g, " ").trim();
  return { pages, pageTexts, text };
}

async function parsePdf(
  bytes: Buffer,
  deps: Pick<PreflightDeps, "runCommand">,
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
    if (count === 1 && !aligned.some((t) => t.trim()) && js.text) aligned[0] = js.text;
    pageTexts = aligned;
    tool = "js-fallback";
  }
  let pages = infoPages ?? pageTexts.length;
  if (pageTexts.length > pages) pages = pageTexts.length;
  if (!Number.isFinite(pages) || pages <= 0) throw new Error("PDF 页数不是正数");
  while (pageTexts.length < pages) pageTexts.push("");
  if (pageTexts.length > pages) pageTexts = pageTexts.slice(0, pages);
  const text = pageTexts.filter((entry) => entry.trim()).join("\n").trim();
  return { pages, pageTexts, text, tool };
}

/** 供 webFetch / 零费用公网抓取复用的 PDF 按页文本提取（pdftotext + JS 兜底）。 */
export async function extractPdfPages(
  bytes: Buffer,
  deps: Pick<PreflightDeps, "runCommand"> = {},
): Promise<{
  pages: number;
  pageTexts: string[];
  text: string;
  tool: string;
}> {
  return parsePdf(bytes, deps);
}

function pdfCandidatesFromHtml(html: string, finalUrl: string): { candidates: PreflightCandidate[]; picked: string | null } {
  const raw = extractHtmlCandidates(html, finalUrl);
  const selfNorm = safeNormalize(finalUrl);
  const seen = new Set<string>();
  const candidates: PreflightCandidate[] = [];
  for (const candidate of raw) {
    const url = typeof candidate.url === "string" ? candidate.url : "";
    if (!url) continue;
    const publicUrl = isPublicHttp(url);
    if (!publicUrl) continue;
    let parsed: URL;
    try {
      parsed = new URL(publicUrl);
    } catch {
      continue;
    }
    if (!/\.pdf$/i.test(parsed.pathname)) continue;
    const norm = safeNormalize(publicUrl);
    if (!norm || norm === selfNorm || seen.has(norm)) continue;
    seen.add(norm);
    candidates.push({
      id: candidate.id ?? `pdf-${candidates.length + 1}`,
      kind: "direct_pdf",
      url: publicUrl,
      ...(candidate.title ? { title: candidate.title } : {}),
    });
  }
  return { candidates, picked: candidates[0]?.url ?? null };
}

async function writeProbeReceiptRow(
  deps: PreflightDeps,
  input: PreflightRequest,
  row: {
    id: string;
    op: string;
    normalizedKey: string;
    parentId: string | null;
    docId?: string | null;
    details: Record<string, unknown>;
  },
): Promise<void> {
  await deps.database.withAccount(input.account, async (client) => {
    await client.query(
      `insert into swarm_receipt(
         account_id, run_id, id, member, session_id, task_id, route_id, parent_id,
         op, normalized_key, doc_id, observed_at, details
       ) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now(),$12::jsonb)`,
      [
        input.account,
        input.runId,
        row.id,
        typeof input.member === "string" && input.member ? input.member : "unknown",
        null,
        null,
        typeof input.routeId === "string" ? input.routeId : null,
        row.parentId,
        row.op,
        row.normalizedKey.slice(0, 4000),
        row.docId ?? null,
        JSON.stringify(row.details),
      ],
    );
  });
}

async function validateDirectPdf(input: PreflightRequest, deps: PreflightDeps): Promise<PreflightOutcome> {
  const urlPath = pathOf(input, "url", "url");
  const allowNetwork = input.allowNetwork !== false;
  const sourceReceiptParent =
    (typeof input.sourceReceiptId === "string" && input.sourceReceiptId) ||
    (typeof input.parentReceiptId === "string" && input.parentReceiptId) ||
    null;
  let acquired: Awaited<ReturnType<typeof acquireBytes>>;
  try {
    acquired = await acquireBytes(input, deps, {
      maxBytes: PDF_LIMIT,
      timeoutMs: 25_000,
      headers: { accept: "application/pdf,*/*;q=0.5" },
      urlPath,
      allowNetwork,
      allowHttpErrors: true,
      parentReceiptId: sourceReceiptParent,
    });
  } catch (error) {
    if (isGuardError(error)) throw error;
    const err = error as ApiFailure & { message?: string };
    return failure("direct_pdf", urlPath, "unreadable_pdf", {
      stage: "fetch",
      url: input.url ?? null,
      reason: err?.message ?? String(error),
      code: err?.code ?? null,
    });
  }
  let bytes = acquired.bytes;
  const initialFinalUrl = acquired.finalUrl;
  let finalUrl = acquired.finalUrl;
  let sourceUrl = typeof input.sourceUrl === "string" && input.sourceUrl ? input.sourceUrl : input.url ?? null;
  let landingUrl: string | null = null;
  let landingChain: PublicFetchHop[] = [];
  let pdfChain: PublicFetchHop[] = acquired.chain;
  let chain = acquired.chain;
  let httpStatus = acquired.httpStatus;
  let mime = acquired.mime;
  let landingReceiptId: string | null = null;
  let childReceiptId: string | null = null;
  let firstCandidates: PreflightCandidate[] = [];
  let landingDocId: string | null = null;
  let landingStored: { docId?: string } | null = null;
  let initialHtml = looksLikeHtml(bytes, acquired.mime);
  const magicOk = (value: Buffer) => value.length >= 5 && value.subarray(0, 5).toString("ascii") === "%PDF-";

  if (!magicOk(bytes) && initialHtml) {
    if (acquired.httpStatus !== null && (acquired.httpStatus < 200 || acquired.httpStatus >= 300)) {
      return failure(
        "direct_pdf",
        urlPath,
        "unreadable_pdf",
        {
          stage: "fetch",
          url: sourceUrl,
          finalUrl: initialFinalUrl,
          httpStatus: acquired.httpStatus,
          mimeType: acquired.mime,
          bytes: bytes.length,
          sha256: sha256Hex(bytes),
          htmlDetected: true,
        },
        [],
        { source: acquired.source, chain: acquired.chain },
      );
    }
    const html = bytes.toString("utf8");
    const landingSourceUrl =
      (typeof input.url === "string" && input.url.trim()) ||
      (typeof input.sourceUrl === "string" && input.sourceUrl.trim()) ||
      (initialFinalUrl || "").trim();
    if (!landingSourceUrl) {
      return failure(
        "direct_pdf",
        urlPath,
        "html_instead_of_pdf",
        {
          url: null,
          sourceUrl: null,
          landingUrl: null,
          finalUrl: null,
          httpStatus: acquired.httpStatus,
          mimeType: acquired.mime,
          bytes: bytes.length,
          sha256: sha256Hex(bytes),
          htmlDetected: true,
          candidates: [],
        },
        [],
        { source: acquired.source, chain: acquired.chain },
      );
    }
    landingUrl = initialFinalUrl || landingSourceUrl;
    const extracted = pdfCandidatesFromHtml(html, landingUrl);
    firstCandidates = extracted.candidates;
    const landingHtmlHash = sha256Hex(bytes);
    landingChain = acquired.chain;
    const landingTitle = extractHtmlTitle(html) || landingUrl || "";
    landingReceiptId = randomUUID();
    try {
      const storedDoc = await storeDocument({
        account: input.account,
        runId: input.runId,
        url: landingSourceUrl,
        urlKey: landingSourceUrl,
        finalUrl: landingUrl ?? landingSourceUrl,
        title: landingTitle.slice(0, 300),
        html,
        candidates: extracted.candidates.map((candidate, index) => ({
          id: String(candidate.id ?? `pdf-${index + 1}`),
          kind: "direct_pdf",
          url: String(candidate.url ?? ""),
          ...(candidate.title ? { title: String(candidate.title) } : {}),
        })),
        chain: landingChain,
        httpStatus: 200,
        mimeType: acquired.mime ?? "text/html",
      });
      landingDocId = storedDoc.id;
      landingStored = { docId: storedDoc.id };
    } catch (error) {
      return storageFailure("direct_pdf", urlPath, error, input);
    }
    await writeProbeReceiptRow(deps, input, {
      id: landingReceiptId,
      op: "direct_pdf_landing",
      normalizedKey: `direct_pdf_landing:${safeNormalize(landingSourceUrl)}`,
      parentId: input.receiptId ?? null,
      docId: landingDocId,
      details: {
        ok: true,
        duplicate: false,
        url: sourceUrl,
        finalUrl: landingUrl,
        httpStatus: 200,
        mimeType: acquired.mime ?? "text/html",
        bytes: bytes.length,
        sha256: landingHtmlHash,
        chain: landingChain,
        candidates: firstCandidates,
      },
    });
    if (!extracted.picked) {
      return failure(
        "direct_pdf",
        urlPath,
        "html_instead_of_pdf",
        {
          url: sourceUrl,
          sourceUrl,
          landingUrl,
          finalUrl: landingUrl,
          httpStatus: acquired.httpStatus,
          mimeType: acquired.mime,
          bytes: bytes.length,
          sha256: landingHtmlHash,
          htmlDetected: true,
          candidates: firstCandidates,
        },
        firstCandidates,
        {
          source: acquired.source,
          sourceUrl,
          landingUrl,
          landingChain,
          chain: landingChain,
          landingDocId,
          landingReceiptId,
        },
      );
    }
    const candidateUrl = extracted.picked;
    childReceiptId = randomUUID();
    await writeProbeReceiptRow(deps, input, {
      id: childReceiptId,
      op: "direct_pdf_fetch",
      normalizedKey: `direct_pdf_fetch:${safeNormalize(candidateUrl)}`,
      parentId: landingReceiptId,
      details: { ok: null, status: "running", url: candidateUrl, duplicate: false },
    });
    let second: Awaited<ReturnType<typeof acquireBytes>>;
    try {
      second = await acquireBytes(
        {
          ...input,
          url: candidateUrl,
          docId: undefined,
          bytes: undefined,
          sourceUrl: input.sourceUrl ?? input.url ?? candidateUrl,
        },
        deps,
        {
          maxBytes: PDF_LIMIT,
          timeoutMs: 25_000,
          headers: { accept: "application/pdf,*/*;q=0.5" },
          urlPath,
          allowNetwork,
          allowHttpErrors: true,
          parentReceiptId: landingReceiptId,
        },
      );
    } catch (error) {
      if (isGuardError(error)) throw error;
      await deps.database
        .withAccount(input.account, (client) =>
          client.query(
            `update swarm_receipt set details=$4::jsonb where account_id=$1 and run_id=$2 and id=$3`,
            [
              input.account,
              input.runId,
              childReceiptId,
              JSON.stringify({
                ok: false,
                duplicate: false,
                url: candidateUrl,
                error: { code: (error as { code?: string })?.code ?? "PREFLIGHT_FETCH_FAILED", message: String((error as Error)?.message ?? error).slice(0, 240) },
              }),
            ],
          ),
        )
        .catch(() => undefined);
      return failure(
        "direct_pdf",
        urlPath,
        "unreadable_pdf",
        {
          stage: "fetch",
          url: sourceUrl,
          sourceUrl,
          landingUrl,
          finalUrl: candidateUrl,
          candidates: firstCandidates,
          reason: String((error as Error)?.message ?? error).slice(0, 200),
        },
        firstCandidates,
        { source: acquired.source, sourceUrl, landingUrl, landingChain, chain: landingChain, landingReceiptId, childReceiptId },
      );
    }
    pdfChain = second.chain;
    chain = [...landingChain, ...second.chain];
    httpStatus = second.httpStatus;
    mime = second.mime;
    finalUrl = second.finalUrl;
    bytes = second.bytes;
    const secondHtml = looksLikeHtml(bytes, second.mime) && (second.httpStatus === null || (second.httpStatus >= 200 && second.httpStatus < 300));
    await deps.database
      .withAccount(input.account, (client) =>
        client.query(
          `update swarm_receipt set details=$4::jsonb where account_id=$1 and run_id=$2 and id=$3`,
          [
            input.account,
            input.runId,
            childReceiptId,
            JSON.stringify({
              ok: magicOk(bytes),
              duplicate: false,
              url: candidateUrl,
              finalUrl,
              httpStatus: second.httpStatus,
              mimeType: second.mime,
              bytes: bytes.length,
              sha256: sha256Hex(bytes),
              chain: second.chain,
              htmlDetected: secondHtml,
            }),
          ],
        ),
      )
      .catch(() => undefined);
    if (!magicOk(bytes) && secondHtml) {
      const secondExtract = pdfCandidatesFromHtml(bytes.toString("utf8"), second.finalUrl);
      const secondCandidates = secondExtract.candidates;
      return failure(
        "direct_pdf",
        urlPath,
        "html_instead_of_pdf",
        {
          url: sourceUrl,
          sourceUrl,
          landingUrl,
          finalUrl,
          httpStatus: second.httpStatus,
          mimeType: second.mime,
          bytes: bytes.length,
          sha256: sha256Hex(bytes),
          htmlDetected: true,
          reason: "candidate_is_again_html_no_recursive_follow",
          candidates: secondCandidates,
          firstCandidates,
        },
        secondCandidates,
        {
          source: acquired.source,
          sourceUrl,
          landingUrl,
          finalUrl,
          httpStatus: second.httpStatus,
          mimeType: second.mime,
          bytes: bytes.length,
          sha256: sha256Hex(bytes),
          landingChain,
          pdfChain,
          chain,
          landingDocId,
          landingReceiptId,
          childReceiptId,
        },
      );
    }
    if (second.httpStatus !== null && (second.httpStatus < 200 || second.httpStatus >= 300)) {
      return failure(
        "direct_pdf",
        urlPath,
        "unreadable_pdf",
        {
          url: sourceUrl,
          sourceUrl,
          landingUrl,
          finalUrl,
          httpStatus: second.httpStatus,
          mimeType: second.mime,
          bytes: bytes.length,
          sha256: sha256Hex(bytes),
          candidates: firstCandidates,
        },
        firstCandidates,
        {
          source: acquired.source,
          sourceUrl,
          landingUrl,
          finalUrl,
          httpStatus: second.httpStatus,
          landingChain,
          pdfChain,
          chain,
          landingReceiptId,
          childReceiptId,
        },
      );
    }
  } else if (!magicOk(bytes) && acquired.httpStatus !== null && (acquired.httpStatus < 200 || acquired.httpStatus >= 300)) {
    return failure(
      "direct_pdf",
      urlPath,
      "unreadable_pdf",
      {
        stage: "fetch",
        url: sourceUrl,
        finalUrl,
        httpStatus: acquired.httpStatus,
        mimeType: acquired.mime,
        bytes: bytes.length,
        sha256: sha256Hex(bytes),
      },
      [],
      { source: acquired.source, chain: acquired.chain },
    );
  }

  const digest = sha256Hex(bytes);
  if (!magicOk(bytes)) {
    const html = looksLikeHtml(bytes, mime);
    return failure(
      "direct_pdf",
      urlPath,
      html ? "html_instead_of_pdf" : "unreadable_pdf",
      {
        url: sourceUrl,
        sourceUrl,
        ...(landingUrl ? { landingUrl } : {}),
        finalUrl,
        httpStatus,
        mimeType: mime,
        bytes: bytes.length,
        sha256: digest,
        magic: bytes.subarray(0, 8).toString("latin1"),
        htmlDetected: html,
        candidates: firstCandidates,
      },
      firstCandidates,
      {
        source: acquired.source,
        sourceUrl,
        ...(landingUrl ? { landingUrl, landingChain } : {}),
        finalUrl,
        ...(landingReceiptId ? { landingReceiptId } : {}),
        ...(childReceiptId ? { childReceiptId } : {}),
        ...(landingUrl ? { pdfChain, chain } : { chain }),
      },
    );
  }
  let parsed: Awaited<ReturnType<typeof parsePdf>>;
  try {
    parsed = await parsePdf(bytes, deps);
  } catch (error) {
    return failure(
      "direct_pdf",
      urlPath,
      "unreadable_pdf",
      {
        url: sourceUrl,
        finalUrl,
        httpStatus,
        mimeType: mime,
        bytes: bytes.length,
        sha256: digest,
        stage: "parse",
        reason: String((error as Error)?.message ?? error).slice(0, 200),
        ...(landingUrl ? { sourceUrl, landingUrl } : {}),
      },
      firstCandidates,
      {
        source: acquired.source,
        ...(landingUrl ? { sourceUrl, landingUrl, landingChain, pdfChain, chain } : { chain }),
      },
    );
  }
  const nonEmptyPages = parsed.pageTexts
    .map((text, index) => ({ page: index + 1, text }))
    .filter((entry) => entry.text.trim().length > 0);
  const pageTextLengths = parsed.pageTexts.map((text) => text.length);
  const toc = Array.from({ length: parsed.pages }, (_, index) => ({
    id: `page-${index + 1}`,
    title: `第 ${index + 1} 页`,
    page: index + 1,
  }));
  const pagesJsonl = parsed.pageTexts
    .map((text, index) => JSON.stringify({ page: index + 1, text }))
    .join("\n");
  const baseMeasurements = {
    url: sourceUrl,
    sourceUrl,
    ...(landingUrl ? { landingUrl, landingChain, pdfChain, chain, landingDocId, landingReceiptId, childReceiptId } : { chain }),
    finalUrl,
    httpStatus,
    source: acquired.source,
    mimeType: "application/pdf",
    bytes: bytes.length,
    sha256: digest,
    pages: parsed.pages,
    tool: parsed.tool,
    toc,
    pageLocators: nonEmptyPages.map((entry) => ({
      page: entry.page,
      chars: entry.text.length,
      excerpt: entry.text.slice(0, 160),
    })),
    pageTextLengths,
    textLength: parsed.text.length,
    textSample: parsed.text.slice(0, 500),
    nonEmptyPages: nonEmptyPages.map((entry) => entry.page),
  };
  if (nonEmptyPages.length === 0) {
    return failure(
      "direct_pdf",
      urlPath,
      "no_text_layer",
      {
        url: sourceUrl,
        ...(landingUrl ? { sourceUrl, landingUrl } : {}),
        finalUrl,
        bytes: bytes.length,
        sha256: digest,
        pages: parsed.pages,
        tool: parsed.tool,
        textLength: 0,
        pageLocators: [],
      },
      firstCandidates,
      baseMeasurements,
    );
  }
  try {
    const primary = await storeProbeAsset(deps, input, bytes, {
      mimeType: "application/pdf",
      ext: "pdf",
    });
    const files = await saveProbeFiles(deps, input, primary, {
      toc: Buffer.from(JSON.stringify(toc), "utf8"),
      "pages.jsonl": Buffer.from(pagesJsonl + "\n", "utf8"),
    });
    const pdfMarkdown = parsed.pageTexts
      .map((text, index) => `## 第 ${index + 1} 页\n\n${text}`)
      .join("\n\n");
    const storedPdfDoc = await storeDocument({
      account: input.account,
      runId: input.runId,
      url: sourceUrl ?? finalUrl,
      urlKey: finalUrl,
      finalUrl,
      readProfile: "direct_pdf",
      title:
        (typeof input.pageTitle === "string" && input.pageTitle.trim()) ||
        sourceUrl ||
        finalUrl,
      markdown: pdfMarkdown,
      toc,
      pageType: "primary_asset",
      httpStatus,
      mimeType: "application/pdf",
      assetHash: primary.hash,
    });
    const measurements = { ...baseMeasurements, files, docId: storedPdfDoc.id };
    const outcome = success(
      "direct_pdf",
      urlPath,
      {
        url: sourceUrl,
        ...(landingUrl ? { sourceUrl, landingUrl } : {}),
        finalUrl,
        httpStatus,
        bytes: bytes.length,
        pages: parsed.pages,
        sha256: digest,
        textLength: parsed.text.length,
        nonEmptyPages: nonEmptyPages.map((entry) => entry.page),
        toc,
        files,
        docId: storedPdfDoc.id,
      },
      measurements,
      firstCandidates,
    );
    outcome.evidence = { docId: storedPdfDoc.id };
    return outcome;
  } catch (error) {
    return storageFailure("direct_pdf", urlPath, error, input);
  }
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
const BUILD_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  "vendor",
  "coverage",
  "__pycache__",
  ".git",
  ".next",
  ".nuxt",
  ".cache",
  ".venv",
  "venv",
  ".idea",
  ".vscode",
  ".turbo",
  "tmp",
  "temp",
]);
const LOCKFILES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "cargo.lock",
  "poetry.lock",
  "pipfile.lock",
  "gemfile.lock",
  "composer.lock",
  "go.sum",
  "flake.lock",
  "uv.lock",
]);

function isExcludedRepoPath(raw: string): boolean {
  const pathValue = raw.replace(/\\/g, "/");
  const segments = pathValue.split("/").filter(Boolean);
  if (!segments.length) return true;
  if (segments.some((segment) => BUILD_DIRS.has(segment.toLowerCase()))) return true;
  const base = (segments.at(-1) ?? "").toLowerCase();
  if (LOCKFILES.has(base)) return true;
  if (base.endsWith(".lock") || base.endsWith(".lockb")) return true;
  return false;
}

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
  parentReceiptId: string | null = null,
): Promise<{ status: number; data: any; bytes: Buffer; finalUrl: string; chain: PublicFetchHop[] }> {
  const response = await transportOf(deps, parentReceiptId)(url, {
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
  return { status: response.status, data, bytes: response.bytes, finalUrl: response.finalUrl, chain: response.chain };
}

async function validateGitRepoHtmlFallback(
  parsed: { owner: string; repo: string },
  raw: string,
  urlPath: string,
  deps: PreflightDeps,
  input: PreflightRequest,
  parentId: string | null,
  apiStatus: number,
): Promise<PreflightOutcome> {
  const htmlUrl = `https://github.com/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`;
  let pageResponse: { status: number; bytes: Buffer; finalUrl: string; chain: PublicFetchHop[] };
  try {
    pageResponse = await transportOf(deps, parentId)(htmlUrl, {
      maxBytes: 2 * 1024 * 1024,
      timeoutMs: 20_000,
      headers: {
        accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
        "user-agent": "Mozilla/5.0 (compatible; ReinLabPreflight/2.0)",
      },
    });
  } catch (error) {
    if (isGuardError(error)) throw error;
    return failure("git_repo", urlPath, "not_repository", {
      url: raw,
      stage: "github_html_fallback",
      status: apiStatus,
      providerError: true,
      reason: String((error as Error)?.message ?? error).slice(0, 200),
    });
  }
  if (pageResponse.status === 404) {
    return failure("git_repo", urlPath, "not_repository", {
      url: raw,
      stage: "github_html_fallback",
      status: 404,
      reason: "github_repository_not_found",
    });
  }
  if (pageResponse.status < 200 || pageResponse.status >= 300 || !pageResponse.bytes.length) {
    return failure("git_repo", urlPath, "not_repository", {
      url: raw,
      stage: "github_html_fallback",
      status: pageResponse.status,
      providerError: true,
      reason: `github_html_returned_${pageResponse.status}`,
    });
  }
  const html = pageResponse.bytes.toString("utf8");
  const resolved = parseGitHubRepo(pageResponse.finalUrl) ?? parsed;
  const fullName = `${resolved.owner}/${resolved.repo}`;
  const canonicalHtmlUrl = `https://github.com/${fullName}`;

  const escapedOwner = resolved.owner.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const escapedRepo = resolved.repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let defaultBranch = "main";
  const branchMatch =
    html.match(/"defaultBranch"\s*:\s*"([^"\\]{1,120})"/) ??
    html.match(new RegExp(`href="/${escapedOwner}/${escapedRepo}/(?:blob|tree)/([^/"?#]+)/`, "i"));
  if (branchMatch?.[1]) {
    try {
      defaultBranch = decodeURIComponent(branchMatch[1]);
    } catch {
      defaultBranch = branchMatch[1];
    }
  }
  const oidMatch = html.match(/"currentOid"\s*:\s*"([a-f0-9]{40})"/i);
  const commitSha = oidMatch?.[1] ?? defaultBranch;

  const licenseMatch =
    html.match(/([A-Z0-9][A-Za-z0-9._-]{1,32})\s+license\b/) ??
    html.match(/"licenseInfo"\s*:\s*\{[^}]*"spdxId"\s*:\s*"([^"]+)"/);
  const license =
    licenseMatch?.[1] && licenseMatch[1] !== "NOASSERTION" ? licenseMatch[1] : null;

  const entryMap = new Map<string, { path: string; type: "tree" | "blob" }>();
  const itemJsonRe = /"name"\s*:\s*"([^"\\]{1,200})"\s*,\s*"path"\s*:\s*"([^"\\]{1,260})"\s*,\s*"contentType"\s*:\s*"(file|directory)"/g;
  for (const m of html.matchAll(itemJsonRe)) {
    const p = m[2]!;
    if (!p || isExcludedRepoPath(p)) continue;
    entryMap.set(p, { path: p, type: m[3] === "directory" ? "tree" : "blob" });
  }
  const linkRe = new RegExp(
    `href="/${escapedOwner}/${escapedRepo}/(blob|tree)/[^/"?#]+/([^"?#]+)"`,
    "gi",
  );
  for (const m of html.matchAll(linkRe)) {
    const kind = m[1]?.toLowerCase() === "tree" ? "tree" : "blob";
    let p = m[2] ?? "";
    try {
      p = decodeURIComponent(p);
    } catch {
      // ignore malformed percent encoding
    }
    p = p.replace(/^\/+|\/+$/g, "");
    if (!p || isExcludedRepoPath(p)) continue;
    if (!entryMap.has(p)) entryMap.set(p, { path: p, type: kind });
  }

  const filteredTree = [...entryMap.values()].slice(0, 500).map((entry) => ({
    path: entry.path,
    type: entry.type,
    sha: "",
    ...(entry.type === "blob"
      ? { url: `https://github.com/${fullName}/blob/${commitSha}/${entry.path}` }
      : {}),
  }));
  const projectFileRe =
    /(^|\/)(pyproject\.toml|setup\.py|setup\.cfg|package\.json|Cargo\.toml|go\.mod|Makefile|CMakeLists\.txt|requirements\.txt|environment\.yml)$/i;
  const sourceFiles = filteredTree.filter(
    (entry) =>
      entry.type === "blob" && (SOURCE_EXT_RE.test(entry.path) || projectFileRe.test(entry.path)),
  );
  const sourceItems = filteredTree
    .filter((entry) => {
      if (entry.type === "blob")
        return SOURCE_EXT_RE.test(entry.path) || projectFileRe.test(entry.path);
      const lower = entry.path.toLowerCase();
      if (DOC_ONLY_DIRS.has(lower)) return false;
      return !/^(readme|license|licence|changelog|contributing|notice|authors|code_of_conduct|\.github)/i.test(
        lower,
      );
    })
    .slice(0, 200)
    .map((entry) => ({
      ...entry,
      kind: entry.type === "tree" ? "source_dir" : "source_file",
      locator: `${fullName}@${commitSha}:${entry.path}`,
    }));

  const fetchedAt = (deps.now?.() ?? new Date()).toISOString();
  if (sourceItems.length === 0 && filteredTree.length === 0) {
    return failure("git_repo", urlPath, "no_source_tree", {
      url: raw,
      canonicalRepo: fullName,
      repoUrl: canonicalHtmlUrl,
      defaultBranch,
      stage: "github_html_fallback",
      reason: "no_locatable_source_items_in_html",
    });
  }

  const snippets: Array<{ path: string; startLine: number; endLine: number; text: string }> = [];
  const rawCandidates = [
    ...sourceFiles.slice(0, 3).map((e) => e.path),
    ...filteredTree
      .filter((e) => e.type === "blob" && /^readme/i.test(e.path))
      .slice(0, 1)
      .map((e) => e.path),
  ].slice(0, 3);
  for (const relPath of rawCandidates) {
    const encodedPath = relPath.split("/").map(encodeURIComponent).join("/");
    try {
      const rawResponse = await transportOf(deps, parentId)(
        `https://raw.githubusercontent.com/${fullName}/${encodeURIComponent(defaultBranch)}/${encodedPath}`,
        { maxBytes: 128 * 1024, timeoutMs: 12_000 },
      );
      if (rawResponse.status < 200 || rawResponse.status >= 300 || !rawResponse.bytes.length) continue;
      const lines = rawResponse.bytes.toString("utf8").replace(/\r\n?/g, "\n").split("\n").slice(0, 100);
      const text = lines.join("\n").slice(0, 12_000);
      if (!text.trim()) continue;
      snippets.push({
        path: relPath,
        startLine: 1,
        endLine: Math.max(1, lines.length),
        text,
      });
    } catch (error) {
      if (isGuardError(error)) throw error;
    }
  }

  const effectiveSourceItems = sourceItems.length
    ? sourceItems
    : filteredTree.slice(0, 50).map((entry) => ({
        ...entry,
        kind: entry.type === "tree" ? "source_dir" : "source_file",
        locator: `${fullName}@${commitSha}:${entry.path}`,
      }));

  const meta = {
    provider: "github",
    fallback: "github_html",
    apiRateLimitStatus: apiStatus,
    canonicalRepo: fullName,
    repoUrl: canonicalHtmlUrl,
    defaultBranch,
    commitSha,
    license,
    fetchedAt,
    sourceFileCount: sourceFiles.length,
    sourceItemCount: effectiveSourceItems.length,
    treeTruncated: true,
  };
  const treeSnapshot = {
    provider: "github",
    fallback: "github_html",
    canonicalRepo: fullName,
    commitSha,
    defaultBranch,
    truncated: true,
    entries: filteredTree,
    sourceItems: effectiveSourceItems,
  };
  const metaBytes = Buffer.from(JSON.stringify(meta, null, 2), "utf8");
  const treeBytes = Buffer.from(JSON.stringify(treeSnapshot), "utf8");
  const snippetBytes = Buffer.from(JSON.stringify(snippets), "utf8");
  try {
    const primary = await storeProbeAsset(deps, input, metaBytes, {
      mimeType: "application/json",
      ext: "json",
    });
    const files = await saveProbeFiles(deps, input, primary, {
      meta: metaBytes,
      tree: treeBytes,
      snippets: snippetBytes,
    });
    return success(
      "git_repo",
      urlPath,
      {
        url: raw,
        canonicalRepo: fullName,
        repoUrl: canonicalHtmlUrl,
        defaultBranch,
        commitSha,
        license,
        sourceItemCount: effectiveSourceItems.length,
        sourceFileCount: sourceFiles.length,
        fallback: "github_html",
        files,
      },
      {
        ...meta,
        requested: { owner: parsed.owner, repo: parsed.repo },
        topLevelCount: filteredTree.length,
        snippetCount: snippets.length,
      },
    );
  } catch (error) {
    if (isGuardError(error)) throw error;
    return failure("git_repo", urlPath, "not_repository", {
      url: raw,
      canonicalRepo: fullName,
      stage: "store_fallback",
      reason: String((error as Error)?.message ?? error).slice(0, 180),
    });
  }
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
  const parentId =
    (typeof input.sourceReceiptId === "string" && input.sourceReceiptId) ||
    (typeof input.parentReceiptId === "string" && input.parentReceiptId) ||
    null;
  let repoResponse: { status: number; data: any; bytes: Buffer; finalUrl: string; chain: PublicFetchHop[] };
  try {
    repoResponse = await fetchJsonFromUrl(
      `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`,
      deps,
      3 * 1024 * 1024,
      parentId,
    );
  } catch (error) {
    if (isGuardError(error)) throw error;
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
  if (repoResponse.status === 403 || repoResponse.status === 429) {
    return validateGitRepoHtmlFallback(
      parsed,
      raw,
      urlPath,
      deps,
      input,
      parentId,
      repoResponse.status,
    );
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
  let commitResponse: { status: number; data: any; bytes: Buffer; finalUrl: string; chain: PublicFetchHop[] };
  try {
    commitResponse = await fetchJsonFromUrl(
      `https://api.github.com/repos/${fullName}/commits/${encodeURIComponent(defaultBranch)}`,
      deps,
      2 * 1024 * 1024,
      parentId,
    );
  } catch (error) {
    if (isGuardError(error)) throw error;
    return failure("git_repo", urlPath, "not_repository", {
      url: raw,
      canonicalRepo: fullName,
      stage: "commit",
      providerError: true,
      reason: String((error as Error)?.message ?? error).slice(0, 180),
    });
  }
  if (commitResponse.status === 403 || commitResponse.status === 429) {
    return validateGitRepoHtmlFallback(
      parsed,
      raw,
      urlPath,
      deps,
      input,
      parentId,
      commitResponse.status,
    );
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
  const commitDate =
    typeof commitResponse.data?.commit?.committer?.date === "string" &&
    Number.isFinite(Date.parse(commitResponse.data.commit.committer.date))
      ? new Date(commitResponse.data.commit.committer.date).toISOString()
      : null;
  if (!/^[a-f0-9]{40}$/i.test(commitSha) || !/^[a-f0-9]{40}$/i.test(treeSha))
    return failure("git_repo", urlPath, "not_repository", {
      url: raw,
      canonicalRepo: fullName,
      stage: "commit",
      reason: "missing_commit_or_tree_sha",
    });
  let treeResponse: { status: number; data: any; bytes: Buffer; finalUrl: string; chain: PublicFetchHop[] };
  try {
    treeResponse = await fetchJsonFromUrl(
      `https://api.github.com/repos/${fullName}/git/trees/${treeSha}?recursive=1`,
      deps,
      5 * 1024 * 1024,
      parentId,
    );
  } catch (error) {
    if (isGuardError(error)) throw error;
    return failure("git_repo", urlPath, "no_source_tree", {
      url: raw,
      canonicalRepo: fullName,
      commitSha,
      stage: "tree",
      providerError: true,
      reason: String((error as Error)?.message ?? error).slice(0, 180),
    });
  }
  if (treeResponse.status === 403 || treeResponse.status === 429) {
    return validateGitRepoHtmlFallback(
      parsed,
      raw,
      urlPath,
      deps,
      input,
      parentId,
      treeResponse.status,
    );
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
  const filteredTree = treeEntries
    .filter((entry) => typeof entry?.path === "string" && !isExcludedRepoPath(String(entry.path)))
    .slice(0, 5000)
    .map((entry) => ({
      path: String(entry.path),
      type: entry.type === "tree" ? "tree" : "blob",
      sha: String(entry.sha ?? ""),
      ...(typeof entry.size === "number" ? { size: entry.size } : {}),
      ...(entry.type === "blob"
        ? { url: `https://github.com/${fullName}/blob/${commitSha}/${String(entry.path)}` }
        : {}),
    }));
  const topLevel = filteredTree
    .filter((entry) => !entry.path.includes("/"))
    .slice(0, 200);
  const sourceFiles = filteredTree.filter(
    (entry) => entry.type === "blob" && SOURCE_EXT_RE.test(entry.path),
  );
  const sourceItems = filteredTree
    .filter((entry) => {
      if (entry.type === "blob") return SOURCE_EXT_RE.test(entry.path);
      const lower = entry.path.toLowerCase();
      if (DOC_ONLY_DIRS.has(lower)) return false;
      if (SOURCE_DIRS.has(lower)) return true;
      return !/^(readme|license|licence|changelog|contributing|notice|authors|code_of_conduct)/i.test(lower);
    })
    .slice(0, 500)
    .map((entry) => ({
      ...entry,
      kind: entry.type === "tree" ? "source_dir" : "source_file",
      locator: `${fullName}@${commitSha}:${entry.path}`,
    }));
  const htmlUrl = typeof repo.html_url === "string" ? repo.html_url : `https://github.com/${fullName}`;
  const licenseRaw = repo.license ?? null;
  const licenseName =
    licenseRaw && typeof licenseRaw === "object"
      ? String(licenseRaw.spdx_id ?? licenseRaw.name ?? "").trim()
      : "";
  const license =
    licenseRaw && typeof licenseRaw === "object" && licenseName && licenseName !== "NOASSERTION"
      ? String(licenseRaw.spdx_id && licenseRaw.spdx_id !== "NOASSERTION" ? licenseRaw.spdx_id : licenseName)
      : null;
  const fetchedAt = (deps.now?.() ?? new Date()).toISOString();
  if (sourceFiles.length === 0) {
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
        license,
        topLevel: topLevel.map((entry) => entry.path).slice(0, 100),
        reason: "no_locatable_source_items",
      },
      topLevel.slice(0, 20).map((entry) => ({
        id: entry.path,
        kind: entry.type === "tree" ? "source_dir" : "file",
        title: entry.path,
      })),
      {
        topLevelCount: topLevel.length,
        treeTruncated: Boolean(treeResponse.data?.truncated),
        fetchedAt,
      },
    );
  }
  const meta = {
    provider: "github",
    canonicalRepo: fullName,
    repoUrl: htmlUrl,
    defaultBranch,
    commitSha,
    treeSha,
    license,
    ...(commitDate ? { commitDate } : {}),
    fetchedAt,
    sourceFileCount: sourceFiles.length,
    sourceItemCount: sourceItems.length,
    treeTruncated: Boolean(treeResponse.data?.truncated),
  };
  const treeSnapshot = {
    provider: "github",
    canonicalRepo: fullName,
    commitSha,
    defaultBranch,
    truncated: Boolean(treeResponse.data?.truncated),
    entries: filteredTree,
    sourceItems,
  };
  const snippets: Array<{ path: string; startLine: number; endLine: number; text: string }> = [];
  const toFetch = sourceFiles
    .filter((entry) => typeof entry.size !== "number" || entry.size <= 256 * 1024)
    .slice(0, 5);
  for (const entry of toFetch) {
    const encodedPath = entry.path.split("/").map(encodeURIComponent).join("/");
    try {
      const rawResponse = await transportOf(deps, parentId)(
        `https://raw.githubusercontent.com/${fullName}/${commitSha}/${encodedPath}`,
        { maxBytes: 256 * 1024, timeoutMs: 15_000 },
      );
      if (rawResponse.status < 200 || rawResponse.status >= 300 || !rawResponse.bytes.length) continue;
      const lines = rawResponse.bytes.toString("utf8").replace(/\r\n?/g, "\n").split("\n").slice(0, 120);
      const text = lines.join("\n").slice(0, 16_000);
      if (!text.trim()) continue;
      snippets.push({
        path: entry.path,
        startLine: 1,
        endLine: Math.max(1, lines.length),
        text,
      });
    } catch (error) {
      if (isGuardError(error)) throw error;
      // 单个源码片段读不到不拖垮仓库探针。
    }
  }
  const metaBytes = Buffer.from(JSON.stringify(meta, null, 2), "utf8");
  const treeBytes = Buffer.from(JSON.stringify(treeSnapshot), "utf8");
  const snippetBytes = Buffer.from(JSON.stringify(snippets), "utf8");
  try {
    const primary = await storeProbeAsset(deps, input, metaBytes, {
      mimeType: "application/json",
      ext: "json",
    });
    const files = await saveProbeFiles(deps, input, primary, {
      meta: metaBytes,
      tree: treeBytes,
      snippets: snippetBytes,
    });
    return success(
      "git_repo",
      urlPath,
      {
        url: raw,
        canonicalRepo: fullName,
        repoUrl: htmlUrl,
        defaultBranch,
        commitSha,
        license,
        sourceItemCount: sourceItems.length,
        sourceFileCount: sourceFiles.length,
        files,
      },
      {
        ...meta,
        requested: { owner: parsed.owner, repo: parsed.repo },
        topLevelCount: topLevel.length,
        topLevel: topLevel.map((entry) => entry.path).slice(0, 200),
        sourceItems,
        snippetsCount: snippets.length,
        files,
        chains: {
          repo: repoResponse.chain,
          commit: commitResponse.chain,
          tree: treeResponse.chain,
        },
      },
    );
  } catch (error) {
    return storageFailure("git_repo", urlPath, error, input);
  }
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
  const seen = new Set<string>();
  const addEntries = (rawObj: unknown, automatic: boolean) => {
    const obj = asRecord(rawObj);
    for (const [language, entries] of Object.entries(obj)) {
      const list = Array.isArray(entries) ? entries : [];
      const first = list.find((entry) => typeof entry?.url === "string" && entry.url) as
        | { url?: string }
        | undefined;
      const baseUrl = typeof first?.url === "string" ? first.url : undefined;
      const key = `${language}:${automatic ? "auto" : "manual"}`;
      if (!language || seen.has(key)) continue;
      if (!list.length) continue;
      seen.add(key);
      tracks.push({ language, automatic, ...(baseUrl ? { baseUrl } : {}) });
    }
  };
  addEntries(meta.subtitles, false);
  addEntries(meta.automatic_captions, true);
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

async function fetchSubtitleUrl(
  rawUrl: string,
  deps: PreflightDeps,
  parentReceiptId: string | null,
): Promise<{ raw: string; cues: CaptionCue[] } | null> {
  if (!rawUrl) return null;
  const publicUrl = isPublicHttp(rawUrl);
  if (!publicUrl) return null;
  const response = await transportOf(deps, parentReceiptId)(publicUrl, {
    maxBytes: 2 * 1024 * 1024,
    timeoutMs: 20_000,
    headers: { accept: "text/xml,text/vtt,application/xml,*/*;q=0.5" },
  });
  if (response.status < 200 || response.status >= 300) return null;
  const raw = response.bytes.toString("utf8");
  const cues = parseCaptionText(raw);
  return cues.length ? { raw, cues } : null;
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
  parentReceiptId: string | null,
): Promise<{
  ok: boolean;
  reason?: string;
  reasonCode?: "captions_missing" | "language_mismatch" | "video_unreachable";
  language?: string;
  automatic?: boolean;
  cues?: CaptionCue[];
  raw?: string;
  available?: string[];
  videoId?: string;
}> {
  try {
    const page = await transportOf(deps, parentReceiptId)(
      `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
      {
        maxBytes: 4 * 1024 * 1024,
        timeoutMs: 20_000,
        headers: {
          accept: "text/html,application/xhtml+xml",
          "accept-language": "en-US,en;q=0.8",
        },
      },
    );
    if (page.status < 200 || page.status >= 300)
      return {
        ok: false,
        reason: `youtube watch page 返回 ${page.status}`,
        reasonCode: page.status === 404 ? "video_unreachable" : "captions_missing",
      };
    const html = page.bytes.toString("utf8");
    const player =
      extractBalancedJson(html, "ytInitialPlayerResponse") ??
      extractBalancedJson(html, '"ytInitialPlayerResponse"');
    const playerVideoId = String(player?.videoDetails?.videoId ?? "");
    if (playerVideoId && playerVideoId !== videoId)
      return {
        ok: false,
        reason: `视频标识与请求不一致：请求 ${videoId}，页面 ${playerVideoId}`,
        reasonCode: "video_unreachable",
        videoId: playerVideoId,
      };
    const status = String(player?.playabilityStatus?.status ?? "");
    if (status && !["OK", "LIVE_STREAM"].includes(status))
      return {
        ok: false,
        reason: `视频不可播放：${String(player?.playabilityStatus?.reason ?? status).slice(0, 120)}`,
        reasonCode: "video_unreachable",
        videoId: playerVideoId || videoId,
      };
    if (!player?.videoDetails?.title && !html.includes(videoId))
      return {
        ok: false,
        reason: "视频页缺少可播放元数据",
        reasonCode: "video_unreachable",
        videoId: playerVideoId || videoId,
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
    const subtitle = await transportOf(deps, parentReceiptId)(selected.baseUrl ?? "", {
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
    if (isGuardError(error)) throw error;
    return {
      ok: false,
      reason: `YouTube 公开字幕接口失败：${String((error as Error)?.message ?? error).slice(0, 180)}`,
      reasonCode: "captions_missing",
    };
  }
}

const BAD_AVAILABILITY = new Set([
  "private",
  "premium_only",
  "subscriber_only",
  "needs_auth",
  "unlisted",
  "deleted",
  "unavailable",
]);

function validateVideoMeta(meta: Record<string, any>, ref: VideoRef): { ok: boolean; reason?: string; videoId?: string } {
  const id = String(meta?.id ?? "").trim();
  const title = String(meta?.title ?? "").trim();
  if (meta?.error || meta?.is_unavailable === true || meta?.playable === false)
    return { ok: false, reason: "video_unreachable_metadata" };
  const availability = String(meta?.availability ?? "").toLowerCase();
  if (BAD_AVAILABILITY.has(availability))
    return { ok: false, reason: `video_${availability}` };
  if (!id || !title) return { ok: false, reason: "missing_video_metadata" };
  if (ref.videoId && id !== ref.videoId) {
    const normalizeBv = (value: string) => value.toLowerCase().startsWith("bv") ? value.toLowerCase() : value;
    if (normalizeBv(id) !== normalizeBv(ref.videoId))
      return { ok: false, reason: "video_id_mismatch", videoId: id };
  }
  return { ok: true, videoId: id };
}

async function validateCaptionedVideo(input: PreflightRequest, deps: PreflightDeps): Promise<PreflightOutcome> {
  const urlPath = pathOf(input, "url", "url");
  const raw = typeof input.url === "string" ? input.url.trim() : "";
  if (!raw)
    return failure("captioned_video", urlPath, "video_unreachable", { url: null, reason: "missing_url" });
  const publicUrl = isPublicHttp(raw);
  if (!publicUrl)
    return failure("captioned_video", urlPath, "video_unreachable", { url: raw, reason: "not_public_http_url" });
  if (input.allowNetwork === false) {
    throw new ApiFailure("PREFLIGHT_NETWORK_BLOCKED", 409, "软水位后只允许本地字节/元数据，不能新建视频字幕联网探测。");
  }
  const ref = parseVideoRef(publicUrl);
  if (!ref.videoId || (ref.platform !== "youtube" && ref.platform !== "bilibili")) {
    return failure("captioned_video", urlPath, "video_unreachable", {
      url: raw,
      platform: ref.platform,
      videoId: ref.videoId,
      reason: "unsupported_or_invalid_video_url",
    });
  }
  const requested = typeof input.language === "string" && input.language.trim() ? input.language.trim() : undefined;
  const requireCaptions = input.requireCaptions !== false;
  const parentId =
    (typeof input.sourceReceiptId === "string" && input.sourceReceiptId) ||
    (typeof input.parentReceiptId === "string" && input.parentReceiptId) ||
    null;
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
  let meta: Record<string, any> | null = null;
  let metaError: string | null = null;

  try {
    meta = await ytDlpMetadata(publicUrl, run);
    const checked = validateVideoMeta(meta, ref);
    if (!checked.ok) {
      return failure("captioned_video", urlPath, "video_unreachable", {
        url: raw,
        videoId: ref.videoId,
        metadataVideoId: checked.videoId ?? meta?.id ?? null,
        provider: "yt-dlp",
        reason: checked.reason,
      });
    }
  } catch (error) {
    metaError = String((error as Error)?.message ?? error).slice(0, 180);
    attempts.push({ provider: "yt-dlp", error: metaError });
    meta = null;
  }

  if (!requireCaptions) {
    // 显式 requireCaptions=false：只校验有效视频页与白名单元数据，不选轨、不下原视频流。
    if (!meta) {
      if (ref.platform === "youtube") {
        try {
          const page = await transportOf(deps, parentId)(
            `https://www.youtube.com/watch?v=${encodeURIComponent(ref.videoId)}`,
            { maxBytes: 4 * 1024 * 1024, timeoutMs: 20_000, headers: { accept: "text/html" } },
          );
          if (page.status >= 200 && page.status < 300) {
            const html = page.bytes.toString("utf8");
            const player =
              extractBalancedJson(html, "ytInitialPlayerResponse") ??
              extractBalancedJson(html, '"ytInitialPlayerResponse"');
            const pageId = String(player?.videoDetails?.videoId ?? "");
            const title = String(player?.videoDetails?.title ?? "");
            if (pageId === ref.videoId && title && String(player?.playabilityStatus?.status ?? "OK") === "OK")
              meta = {
                id: pageId,
                title,
                uploader: player?.videoDetails?.author ?? "",
                duration: player?.videoDetails?.lengthSeconds,
                webpage_url: publicUrl,
              };
          }
        } catch (error) {
          if (isGuardError(error)) throw error;
        }
      }
    }
    if (!meta) {
      return failure("captioned_video", urlPath, "video_unreachable", {
        url: raw,
        videoId: ref.videoId,
        reason: metaError ?? "video_page_not_verified",
        attempts,
      });
    }
    const checked = validateVideoMeta(meta, ref);
    if (!checked.ok)
      return failure("captioned_video", urlPath, "video_unreachable", {
        url: raw,
        videoId: ref.videoId,
        metadataVideoId: checked.videoId ?? null,
        reason: checked.reason,
      });
    const fetchedAt = (deps.now?.() ?? new Date()).toISOString();
    const videoId = checked.videoId || ref.videoId || "";
    const metaDoc = {
      provider: "yt-dlp",
      platform: ref.platform,
      videoId,
      url: publicUrl,
      webpageUrl: typeof meta.webpage_url === "string" && isPublicHttp(meta.webpage_url) ? meta.webpage_url : publicUrl,
      title: String(meta.title ?? "").slice(0, 300),
      uploader: typeof meta.uploader === "string" ? meta.uploader.slice(0, 120) : null,
      channel: typeof meta.channel === "string" ? meta.channel.slice(0, 120) : null,
      durationSeconds: Number.isFinite(Number(meta.duration)) ? Number(meta.duration) : null,
      uploadDate: typeof meta.upload_date === "string" ? meta.upload_date : null,
      fetchedAt,
      requireCaptions: false,
      timecodeChecked: false,
      language: null,
      track: null,
      cueCount: 0,
    };
    const metaBytes = Buffer.from(JSON.stringify(metaDoc, null, 2), "utf8");
    try {
      const primary = await storeProbeAsset(deps, input, metaBytes, {
        mimeType: "application/json",
        ext: "json",
      });
      const files = await saveProbeFiles(deps, input, primary, { meta: metaBytes });
      const measurements = {
        provider: "yt-dlp",
        url: publicUrl,
        platform: ref.platform,
        videoId,
        title: metaDoc.title,
        uploader: metaDoc.uploader,
        channel: metaDoc.channel,
        durationSeconds: metaDoc.durationSeconds,
        uploadDate: metaDoc.uploadDate,
        requireCaptions: false,
        timecodeChecked: false,
        language: null,
        track: null,
        cueCount: 0,
        firstCue: null,
        transcript: null,
        files,
        fetchedAt,
        attempts,
      };
      return success(
        "captioned_video",
        urlPath,
        {
          url: publicUrl,
          videoId,
          provider: "yt-dlp",
          title: metaDoc.title,
          requireCaptions: false,
          timecodeChecked: false,
          cueCount: 0,
          files,
        },
        measurements,
      );
    } catch (error) {
      return storageFailure("captioned_video", urlPath, error, input);
    }
  }

  if (meta) {
    const tracks = tracksFromYtDlp(meta);
    const chosenList = requested
      ? [selectTrack(tracks, requested)].filter(Boolean) as SubtitleTrack[]
      : [...tracks.filter((track) => !track.automatic), ...tracks.filter((track) => track.automatic)];
    if (!chosenList.length) {
      if (tracks.length && requested) {
        languageMismatch = { available: [...new Set(tracks.map((track) => track.language))], requested };
      } else {
        attempts.push({ provider: "yt-dlp", error: "元数据里没有字幕轨" });
      }
    } else {
      for (const chosen of chosenList) {
        if (requested && !languageMatches(chosen.language, requested)) {
          languageMismatch = { available: [...new Set(tracks.map((track) => track.language))], requested };
          continue;
        }
        let downloaded: { raw: string; cues: CaptionCue[]; file?: string } | null = null;
        try {
          downloaded = await downloadYtDlpSubtitle(publicUrl, chosen, run);
        } catch (error) {
          attempts.push({
            provider: "yt-dlp",
            error: String((error as Error)?.message ?? error).slice(0, 180),
          });
        }
        if (!downloaded?.cues.length && chosen.baseUrl) {
          try {
            downloaded = await fetchSubtitleUrl(chosen.baseUrl, deps, parentId);
          } catch (error) {
            if (isGuardError(error)) throw error;
            attempts.push({ provider: "subtitle-url", error: String((error as Error)?.message ?? error).slice(0, 180) });
          }
        }
        if (downloaded?.cues.length) {
          selected = {
            provider: "yt-dlp",
            videoId: String(meta.id ?? ref.videoId ?? ""),
            language: chosen.language,
            automatic: chosen.automatic,
            cues: downloaded.cues,
            raw: downloaded.raw,
          };
          break;
        }
        attempts.push({ provider: "yt-dlp", error: "字幕轨下载后没有带时间码的非空字幕" });
      }
    }
  }

  let fallbackVideoUnreachable: { reason?: string; videoId?: string } | null = null;
  if (!selected && !languageMismatch && ref.videoId && ref.platform === "youtube") {
    const fallback = await youtubeFallbackCaptions(ref.videoId, requested, deps, parentId);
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
      if (fallback.reasonCode === "video_unreachable")
        fallbackVideoUnreachable = { reason: fallback.reason, videoId: fallback.videoId };
      else if (fallback.reasonCode === "language_mismatch" && fallback.available && requested)
        languageMismatch = { available: fallback.available, requested };
      else if (fallback.reasonCode === "captions_missing" && fallback.videoId && fallback.videoId !== ref.videoId)
        fallbackVideoUnreachable = { reason: "video_id_mismatch", videoId: fallback.videoId };
    }
  }

  if (!selected && fallbackVideoUnreachable) {
    return failure("captioned_video", urlPath, "video_unreachable", {
      url: raw,
      videoId: ref.videoId,
      metadataVideoId: fallbackVideoUnreachable.videoId ?? null,
      provider: "youtube-public-captions",
      reason: fallbackVideoUnreachable.reason ?? "video_unreachable",
      attempts,
    });
  }
  if (!selected && !languageMismatch && !meta) {
    return failure("captioned_video", urlPath, "video_unreachable", {
      url: raw,
      videoId: ref.videoId,
      provider: "yt-dlp",
      reason: metaError ?? "video_page_not_verified",
      attempts,
    });
  }
  if (!selected && languageMismatch) {
    return failure(
      "captioned_video",
      pathOf(input, "language", "url"),
      "language_mismatch",
      {
        url: publicUrl,
        videoId: ref.videoId,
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
        url: publicUrl,
        videoId: ref.videoId ?? meta?.id ?? null,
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
        url: publicUrl,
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
    return failure("captioned_video", urlPath, "video_unreachable", {
      url: raw,
      videoId: ref.videoId,
      metadataVideoId: selected.videoId,
      provider: selected.provider,
      reason: "video_id_mismatch",
    });
  }
  const fetchedAt = (deps.now?.() ?? new Date()).toISOString();
  const videoId = selected.videoId || ref.videoId || "";
  const metaDoc = {
    provider: selected.provider,
    platform: ref.platform,
    videoId,
    url: publicUrl,
    title: String(meta?.title ?? "").slice(0, 300),
    uploader: typeof meta?.uploader === "string" ? meta.uploader.slice(0, 120) : null,
    channel: typeof meta?.channel === "string" ? meta.channel.slice(0, 120) : null,
    durationSeconds: Number.isFinite(Number(meta?.duration)) ? Number(meta?.duration) : null,
    uploadDate: typeof meta?.upload_date === "string" ? meta.upload_date : null,
    fetchedAt,
    requireCaptions: true,
    timecodeChecked: true,
    language: selected.language,
    track: selected.automatic ? "auto" : "manual",
    cueCount: selected.cues.length,
  };
  const transcript = selected.cues.map((cue) => ({ start: cue.start, end: cue.end, text: cue.text }));
  const metaBytes = Buffer.from(JSON.stringify(metaDoc, null, 2), "utf8");
  const transcriptBytes = Buffer.from(JSON.stringify(transcript), "utf8");
  try {
    const primary = await storeProbeAsset(deps, input, metaBytes, {
      mimeType: "application/json",
      ext: "json",
    });
    const files = await saveProbeFiles(deps, input, primary, {
      meta: metaBytes,
      transcript: transcriptBytes,
    });
    const measurements = {
      provider: selected.provider,
      url: publicUrl,
      platform: ref.platform,
      videoId,
      title: metaDoc.title,
      uploader: metaDoc.uploader,
      channel: metaDoc.channel,
      durationSeconds: metaDoc.durationSeconds,
      uploadDate: metaDoc.uploadDate,
      language: selected.language,
      track: selected.automatic ? "auto" : "manual",
      requestedLanguage: requested ?? null,
      timecodeChecked: true,
      cueCount: transcript.length,
      transcript,
      firstCue: transcript[0] ?? null,
      files,
      fetchedAt,
      attempts,
    };
    return success(
      "captioned_video",
      urlPath,
      {
        url: publicUrl,
        videoId,
        provider: selected.provider,
        title: metaDoc.title,
        language: selected.language,
        track: selected.automatic ? "auto" : "manual",
        timecodeChecked: true,
        cueCount: transcript.length,
        firstCue: transcript[0] ?? null,
        files,
      },
      measurements,
    );
  } catch (error) {
    return storageFailure("captioned_video", urlPath, error, input);
  }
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
  const declaredMaxBytes =
    typeof input.maxBytes === "number" && Number.isFinite(input.maxBytes) && input.maxBytes > 0
      ? Math.floor(input.maxBytes)
      : undefined;
  const maxBytesLimit = Math.min(IMAGE_LIMIT, declaredMaxBytes ?? IMAGE_LIMIT);
  const parentId =
    (typeof input.sourceReceiptId === "string" && input.sourceReceiptId) ||
    (typeof input.parentReceiptId === "string" && input.parentReceiptId) ||
    null;
  if (Buffer.isBuffer(input.bytes) && input.bytes.length > maxBytesLimit) {
    return failure("high_res_image", urlPath, "file_too_large", {
      stage: "bytes",
      url: input.url ?? null,
      bytes: input.bytes.length,
      maxBytes: maxBytesLimit,
    });
  }
  let acquired: Awaited<ReturnType<typeof acquireBytes>>;
  try {
    acquired = await acquireBytes(input, deps, {
      maxBytes: maxBytesLimit,
      timeoutMs: 25_000,
      headers: { accept: "image/*,*/*;q=0.5" },
      urlPath,
      allowNetwork: input.allowNetwork !== false,
      allowHttpErrors: true,
      parentReceiptId: parentId,
    });
  } catch (error) {
    if (isGuardError(error)) throw error;
    const err = error as ApiFailure & { message?: string; code?: string };
    if (err?.code === "PREFLIGHT_TOO_LARGE" || err?.code === "PREFLIGHT_HTTP_413") {
      return failure("high_res_image", urlPath, "file_too_large", {
        stage: "fetch",
        url: input.url ?? null,
        maxBytes: maxBytesLimit,
        reason: err?.message ?? String(error),
      });
    }
    return failure("high_res_image", urlPath, "decode_failed", {
      stage: "fetch",
      url: input.url ?? null,
      reason: err?.message ?? String(error),
      code: err?.code ?? null,
    });
  }
  const bytes = acquired.bytes;
  if (bytes.length > maxBytesLimit) {
    return failure("high_res_image", urlPath, "file_too_large", {
      stage: "size",
      url: input.url ?? null,
      finalUrl: acquired.finalUrl,
      bytes: bytes.length,
      maxBytes: maxBytesLimit,
    });
  }
  if (acquired.httpStatus !== null && (acquired.httpStatus < 200 || acquired.httpStatus >= 300)) {
    return failure("high_res_image", urlPath, "decode_failed", {
      stage: "fetch",
      url: input.url ?? null,
      finalUrl: acquired.finalUrl,
      httpStatus: acquired.httpStatus,
      reason: `upstream_http_${acquired.httpStatus}`,
    });
  }
  const digest = sha256Hex(bytes);
  let meta: {
    width?: number;
    height?: number;
    format?: string;
    space?: string;
    channels?: number;
    pages?: number;
    orientation?: number;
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
  const rawWidth = Number(meta.width);
  const rawHeight = Number(meta.height);
  const orientation = Number.isFinite(Number(meta.orientation)) ? Number(meta.orientation) : 1;
  const rotated = orientation >= 5 && orientation <= 8;
  const width = rotated ? rawHeight : rawWidth;
  const height = rotated ? rawWidth : rawHeight;
  const format = String(meta.format ?? "").toLowerCase();
  const canonicalFormat = format === "jpg" ? "jpeg" : format;
  const mimeType = canonicalFormat === "jpeg" ? "image/jpeg" : `image/${canonicalFormat}`;
  const ext = IMAGE_EXT[format] ?? IMAGE_EXT[canonicalFormat] ?? format;
  const longEdge = Math.max(width, height);
  const shortEdge = Math.max(1, Math.min(width, height));
  const aspectRatio = Number((longEdge / shortEdge).toFixed(4));
  const minWidth =
    typeof input.minWidth === "number" && Number.isFinite(input.minWidth) && input.minWidth > 0
      ? Math.floor(input.minWidth)
      : null;
  const minHeight =
    typeof input.minHeight === "number" && Number.isFinite(input.minHeight) && input.minHeight > 0
      ? Math.floor(input.minHeight)
      : null;
  const maxAspectRatio =
    typeof input.maxAspectRatio === "number" &&
    Number.isFinite(input.maxAspectRatio) &&
    input.maxAspectRatio >= 1
      ? input.maxAspectRatio
      : null;
  const requiredLongEdge = minWidth === null ? 800 : null;
  const tooLow =
    (minWidth !== null && width < minWidth) ||
    (minHeight !== null && height < minHeight) ||
    (requiredLongEdge !== null && longEdge < requiredLongEdge);
  const metaSource = await resolveSourcePostMeta(input, deps);
  const pageUrl = metaSource.pageUrl;
  const pageTitle = metaSource.pageTitle;
  const author = metaSource.author;
  const platform = metaSource.platform;
  const baseMeasurements = {
    url: input.url ?? null,
    finalUrl: acquired.finalUrl,
    httpStatus: acquired.httpStatus,
    source: acquired.source,
    bytes: bytes.length,
    sha256: digest,
    mimeType,
    width,
    height,
    rawWidth,
    rawHeight,
    orientation,
    longEdge,
    aspectRatio,
    format,
    space: meta.space ?? null,
    channels: meta.channels ?? null,
    pages: meta.pages ?? 1,
    decoded: true,
    minWidth,
    minHeight,
    maxBytes: maxBytesLimit,
    maxAspectRatio,
    requiredLongEdge,
    pageUrl,
    pageTitle,
    author,
    platform,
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
        mimeType,
        minWidth,
        minHeight,
        requiredLongEdge,
        sha256: digest,
      },
      [],
      baseMeasurements,
    );
  }
  if (maxAspectRatio !== null && aspectRatio > maxAspectRatio) {
    return failure(
      "high_res_image",
      urlPath,
      "aspect_ratio_exceeded",
      {
        url: input.url ?? null,
        finalUrl: acquired.finalUrl,
        width,
        height,
        aspectRatio,
        maxAspectRatio,
        sha256: digest,
      },
      [],
      baseMeasurements,
    );
  }
  try {
    const primary = await storeProbeAsset(deps, input, bytes, {
      mimeType,
      ...(ext ? { ext } : {}),
    });
    const files = await saveProbeFiles(deps, input, primary, {});
    const measurements = { ...baseMeasurements, files };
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
        mimeType,
        sha256: digest,
        bytes: bytes.length,
        pageUrl,
        pageTitle,
        author,
        platform,
        files,
      },
      measurements,
    );
  } catch (error) {
    return storageFailure("high_res_image", urlPath, error, input);
  }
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

type PlacePrecision = "spot" | "poi" | "area";
type PoiRecord = {
  provider: string;
  poiId: string | null;
  name: string;
  address: string | null;
  district: string | null;
  province: string | null;
  city: string | null;
  rawAt: [number, number] | null;
  rawCoords: [number, number] | null;
  rawCrs: string;
  rawDatum: "GCJ-02" | "WGS84";
  coordinateSystem: "WGS84";
  at: [number, number];
  wgs84: [number, number];
  precision: PlacePrecision;
  queriedAt: string;
  photos?: unknown;
  source?: unknown;
};

function precisionOfPoi(raw: Record<string, unknown>, provider: string, poiId: string | null): PlacePrecision {
  const explicit = raw.precision;
  if (explicit === "spot" || explicit === "poi" || explicit === "area") return explicit;
  if (raw.spot === true) return "spot";
  if (provider === "amap") return poiId ? "poi" : "area";
  return "area";
}

function normalizePoi(raw: unknown, fallbackQueriedAt: string): PoiRecord | null {
  const obj = asRecord(raw);
  const provider = String(obj.provider ?? "unknown");
  const wgs84 = parsePoint(obj.wgs84 ?? obj.at ?? [obj.longitude, obj.latitude]);
  if (!wgs84) return null;
  const rawDatumRaw = String(obj.rawDatum ?? obj.rawCrs ?? "").trim();
  const rawDatum: "GCJ-02" | "WGS84" =
    rawDatumRaw === "GCJ-02" || rawDatumRaw === "WGS84"
      ? rawDatumRaw
      : provider === "amap"
        ? "GCJ-02"
        : "WGS84";
  // 高德等 provider 的原始坐标直接用回执原值，不从换算后的 wgs84 反推。
  const rawAt = parsePoint(obj.rawCoords ?? obj.rawAt);
  const poiIdRaw = obj.poiId ?? obj.poi_id ?? obj.id ?? null;
  const poiId =
    poiIdRaw === null || poiIdRaw === undefined || String(poiIdRaw).trim() === ""
      ? null
      : String(poiIdRaw).trim();
  const queriedAt =
    typeof obj.queriedAt === "string" && obj.queriedAt ? obj.queriedAt : fallbackQueriedAt;
  const name = String(obj.name ?? "").trim();
  const districtRaw = obj.district ?? obj.adname ?? obj.administrativeArea ?? null;
  const cityRaw = obj.city ?? obj.cityName ?? null;
  const provinceRaw = obj.province ?? obj.pname ?? null;
  return {
    provider,
    poiId,
    name,
    address: obj.address === null || obj.address === undefined ? null : String(obj.address),
    district: districtRaw === null || districtRaw === undefined ? null : String(districtRaw),
    province: provinceRaw === null || provinceRaw === undefined ? null : String(provinceRaw),
    city: cityRaw === null || cityRaw === undefined ? null : String(cityRaw),
    rawAt,
    rawCoords: rawAt,
    rawCrs: rawDatum,
    rawDatum,
    coordinateSystem: "WGS84",
    at: wgs84,
    wgs84,
    precision: precisionOfPoi(obj, provider, poiId),
    queriedAt,
    ...(obj.photos !== undefined ? { photos: obj.photos } : {}),
    ...(obj.source !== undefined ? { source: obj.source } : {}),
  };
}

function poiSummary(poi: PoiRecord, receiptId: string): Record<string, unknown> {
  return {
    receiptId,
    provider: poi.provider,
    poiId: poi.poiId,
    name: poi.name,
    district: poi.district,
    address: poi.address,
    queriedAt: poi.queriedAt,
    rawDatum: poi.rawDatum,
    rawCoords: poi.rawCoords,
    rawAt: poi.rawAt,
    rawCrs: poi.rawCrs,
    wgs84: poi.wgs84,
    at: poi.at,
    coordinateSystem: "WGS84",
    precision: poi.precision,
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
    queriedAt: poi.queriedAt,
    rawDatum: poi.rawDatum,
    rawCoords: poi.rawCoords,
    wgs84: poi.wgs84,
    rawAt: poi.rawAt,
    rawCrs: poi.rawCrs,
    at: poi.at,
    precision: poi.precision,
  }));
}

function poiSearchText(poi: PoiRecord): string {
  return [poi.name, poi.address, poi.district, poi.city, poi.province].filter(Boolean).join(" ").toLowerCase();
}

async function validateGeoPoint(input: PreflightRequest, deps: PreflightDeps): Promise<PreflightOutcome> {
  const receiptPath = pathOf(input, "placeReceiptId", "geo_point");
  const placeReceiptId = String(input.placeReceiptId ?? input.geoReceiptId ?? "").trim();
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
  if (!lookup || String(lookup.op ?? "") !== "sense_geo_places") {
    return failure("geo_point", receiptPath, "missing_geo_receipt", {
      placeReceiptId,
      found: Boolean(lookup),
      op: lookup ? String(lookup.op ?? "") : null,
      reason: lookup ? "receipt_is_not_sense_geo_places" : "receipt_not_in_run",
    });
  }
  const details = typeof lookup.details === "string" ? safeJsonParse(lookup.details) : lookup.details;
  const detailsObj = asRecord(details);
  if (detailsObj.ok === false) {
    return failure("geo_point", receiptPath, "missing_geo_receipt", {
      placeReceiptId,
      reason: "geo_receipt_not_successful",
    });
  }
  const rawPlaces = Array.isArray(detailsObj.results)
    ? detailsObj.results
    : Array.isArray(detailsObj.candidates)
      ? detailsObj.candidates
      : Array.isArray(detailsObj.places)
        ? detailsObj.places
        : [];
  const fallbackTime = new Date(lookup.observed_at ?? Date.now()).toISOString();
  const allPlaces = rawPlaces
    .map((entry) => normalizePoi(entry, fallbackTime))
    .filter((entry): entry is PoiRecord => Boolean(entry));
  const missingRawOrId = allPlaces.some((poi) => !poi.rawAt || !poi.poiId);
  // 缺原值或 poiId 的回执不算有效原始观测；但保留给候选提示。
  const places = allPlaces.filter((poi) => Boolean(poi.rawAt) && Boolean(poi.poiId));
  if (!places.length) {
    return failure("geo_point", receiptPath, "missing_geo_receipt", {
      placeReceiptId,
      reason: missingRawOrId ? "receipt_missing_raw_coordinates_or_poi_id" : "receipt_has_no_poi",
      resultCount: rawPlaces.length,
    });
  }
  const candidates = poiCandidates(allPlaces.length ? allPlaces : places);
  const receiptTargetKey =
    typeof detailsObj.targetKey === "string" && detailsObj.targetKey
      ? detailsObj.targetKey
      : typeof detailsObj.targetId === "string" && detailsObj.targetId
        ? detailsObj.targetId
        : null;
  if (receiptTargetKey && input.targetKey && receiptTargetKey !== input.targetKey) {
    return failure(
      "geo_point",
      pathOf(input, "targetKey", "geo_point"),
      "coordinate_mismatch",
      {
        placeReceiptId,
        receiptTargetKey,
        requestedTargetKey: input.targetKey,
        reason: "receipt_target_scope_mismatch",
      },
      candidates,
    );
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
      return failure(
        "geo_point",
        pathOf(input, "poiId", "geo_point"),
        "ambiguous_place",
        {
          placeReceiptId,
          requestedPoiId: wanted,
          reason: "poi_id_not_among_receipt_candidates",
          candidatesCount: places.length,
        },
        candidates,
      );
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
      return failure(
        "geo_point",
        pathOf(input, "poiId", "geo_point"),
        "ambiguous_place",
        {
          placeReceiptId,
          targetName: targetText || null,
          reason: "multiple_or_unmatched_poi_candidates",
          candidatesCount: places.length,
        },
        candidates,
      );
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
          rawCoords: poi.rawCoords,
          rawDatum: poi.rawDatum,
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
  const summary = poiSummary(poi, placeReceiptId);
  const poiJson = JSON.stringify(
    {
      provider: poi.provider,
      poiId: poi.poiId,
      name: poi.name,
      district: poi.district,
      address: poi.address,
      province: poi.province,
      city: poi.city,
      queriedAt: poi.queriedAt,
      rawDatum: poi.rawDatum,
      rawCoords: poi.rawCoords,
      rawAt: poi.rawAt,
      rawCrs: poi.rawCrs,
      wgs84: poi.wgs84,
      at: poi.at,
      coordinateSystem: "WGS84",
      precision: poi.precision,
    },
    null,
    2,
  );
  try {
    const primary = await storeProbeAsset(deps, input, Buffer.from(poiJson, "utf8"), {
      mimeType: "application/json",
      ext: "json",
    });
    const files = await saveProbeFiles(deps, input, primary, {});
    return success(
      "geo_point",
      pathOf(input, "placeReceiptId", "geo_point"),
      { ...summary, files },
      {
        ...summary,
        administrativeArea: {
          province: poi.province,
          city: poi.city,
          district: poi.district,
        },
        receiptObservedAt: fallbackTime,
        targetKey: input.targetKey ?? null,
        targetId: input.targetId ?? null,
        targetName: input.targetName ?? input.query ?? null,
        query: input.query ?? input.targetName ?? null,
        candidatesCount: places.length,
        claimed: claimed ?? null,
        files,
      },
    );
  } catch (error) {
    return storageFailure("geo_point", pathOf(input, "placeReceiptId", "geo_point"), error, input);
  }
}

// ── 7 · readable_webpage ──────────────────────────────────────────

const WEBPAGE_HTML_LIMIT = 8 * 1024 * 1024;

function countReadableCodePoints(markdown: string): number {
  const stripped = markdown
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^```[^\n]*$/gm, "")
    .replace(/`{1,3}/g, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^>\s?/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/[*_~]+/g, "");
  return Array.from(stripped.replace(/\s+/gu, "")).length;
}

function looksLikeHtmlText(text: string): boolean {
  const sample = text.slice(0, 1024).trimStart().toLowerCase();
  return (
    sample.startsWith("<!doctype html") ||
    sample.startsWith("<html") ||
    sample.startsWith("<head") ||
    sample.startsWith("<body") ||
    sample.includes("<html") ||
    sample.includes("<head")
  );
}

function webpageGateStatus(input: {
  status: number | null;
  finalUrl: string;
  html: string;
  title: string;
}): { reasonCode: string | null; observed: Record<string, unknown> } {
  const { status, finalUrl, html, title } = input;
  const text = html
    ? decodeBasicEntities(
        html
          .slice(0, 40_000)
          .replace(/<script[\s\S]*?<\/script>/gi, " ")
          .replace(/<style[\s\S]*?<\/style>/gi, " ")
          .replace(/<[^>]+>/g, " "),
      )
    : "";
  const blob = `${title}\n${text}`;
  const cleanTextLen = countReadableCodePoints(text);
  const challengeRe =
    /captcha|recaptcha|turnstile|verify you are human|人机验证|验证码|安全验证|安全限制|拖动滑块|滑块验证|just a moment|cf-challenge|challenge-platform|checking your browser|access denied|ddos-guard/i;
  const paywallRe =
    /paywall|subscribe to (?:continue|read)|付费阅读|订阅后查看|开通会员|升级会员|会员专享|premium content|members[- ]only|购买后查看/i;
  const loginRe =
    /please (?:log|sign) in|sign in to (?:continue|view|read)|log in to (?:continue|view|read)|登录后(?:查看|继续|阅读)|请先登录|请登录|会员登录|login required|authentication required/i;
  const urlLogin = /\/(?:login|signin|sign-in|accounts\/login|passport)(?:\/|$|\?)/i.test(finalUrl);
  if (status === 401) return { reasonCode: "login_required", observed: { httpStatus: status, loginRequired: true } };
  if (status === 402) return { reasonCode: "paywall", observed: { httpStatus: status, paywall: true } };
  if (status !== null && status !== 200) {
    if (challengeRe.test(blob))
      return { reasonCode: "captcha_blocked", observed: { httpStatus: status, captchaBlocked: true } };
    if (urlLogin || loginRe.test(blob))
      return { reasonCode: "login_required", observed: { httpStatus: status, loginRequired: true } };
    return {
      reasonCode: "unreachable",
      observed: { httpStatus: status, reason: status === 403 ? "forbidden" : `http_${status}` },
    };
  }
  // 200 正文页仅在标题命中或页面极短（典型拦截/门禁页）时判定门禁，避免正文偶然提及关键词误杀真实文章。
  if (paywallRe.test(title) || (cleanTextLen < 1500 && paywallRe.test(blob)))
    return { reasonCode: "paywall", observed: { httpStatus: status, paywall: true } };
  if (challengeRe.test(title) || (cleanTextLen < 1200 && challengeRe.test(blob)))
    return { reasonCode: "captcha_blocked", observed: { httpStatus: status, captchaBlocked: true } };
  if (urlLogin || loginRe.test(title) || (cleanTextLen < 1200 && loginRe.test(blob)))
    return { reasonCode: "login_required", observed: { httpStatus: status, loginRequired: true } };
  return { reasonCode: null, observed: {} };
}

async function validateReadableWebpage(input: PreflightRequest, deps: PreflightDeps): Promise<PreflightOutcome> {
  const basePath = basePathOf(input, "url");
  const minChars =
    typeof input.minChars === "number" && Number.isFinite(input.minChars) && input.minChars > 0
      ? Math.floor(input.minChars)
      : 400;
  const parentId =
    (typeof input.sourceReceiptId === "string" && input.sourceReceiptId) ||
    (typeof input.parentReceiptId === "string" && input.parentReceiptId) ||
    null;
  let acquired: Awaited<ReturnType<typeof acquireBytes>>;
  try {
    acquired = await acquireBytes(input, deps, {
      maxBytes: WEBPAGE_HTML_LIMIT,
      timeoutMs: 25_000,
      headers: { accept: "text/html,application/xhtml+xml,text/plain;q=0.8,*/*;q=0.5" },
      urlPath: basePath,
      allowNetwork: input.allowNetwork !== false,
      allowHttpErrors: true,
      parentReceiptId: parentId,
    });
  } catch (error) {
    if (isGuardError(error)) throw error;
    return failure("readable_webpage", basePath, "unreachable", {
      stage: "fetch",
      url: input.url ?? null,
      reason: String((error as Error)?.message ?? error).slice(0, 240),
      code: (error as { code?: string })?.code ?? null,
    });
  }
  // 旧 readLink 合成的 200 不作为可达证明：状态未知时必须有受控实读。
  if (acquired.source === "cas" && acquired.httpStatus === null) {
    if (input.allowNetwork !== false && (input.url || acquired.finalUrl)) {
      try {
        acquired = await acquireBytes(
          {
            ...input,
            docId: undefined,
            bytes: undefined,
            url: input.url ?? acquired.finalUrl ?? undefined,
          },
          deps,
          {
            maxBytes: WEBPAGE_HTML_LIMIT,
            timeoutMs: 25_000,
            headers: { accept: "text/html,application/xhtml+xml,text/plain;q=0.8,*/*;q=0.5" },
            urlPath: basePath,
            allowNetwork: true,
            allowHttpErrors: true,
            parentReceiptId: parentId,
          },
        );
      } catch (error) {
        if (isGuardError(error)) throw error;
        return failure("readable_webpage", basePath, "unreachable", {
          stage: "controlled_read",
          url: input.url ?? acquired.finalUrl ?? null,
          reason: String((error as Error)?.message ?? error).slice(0, 240),
        });
      }
    } else {
      return failure("readable_webpage", basePath, "unreachable", {
        stage: "controlled_read",
        url: input.url ?? acquired.finalUrl ?? null,
        docId: input.docId ?? null,
        httpStatus: null,
        reason: "reachability_unknown_requires_controlled_read",
      });
    }
  }
  const bytes = acquired.bytes;
  const mime = (acquired.mime ?? "").toLowerCase();
  const rawText = bytes.toString("utf8").replace(/^\uFEFF/, "");
  const htmlDetected = looksLikeHtml(bytes, acquired.mime) || looksLikeHtmlText(rawText);
  const effectiveStatus =
    acquired.httpStatus ?? (acquired.source === "bytes" ? 200 : null);
  const finalUrl = acquired.finalUrl ?? input.url ?? "";
  const title = htmlDetected ? extractHtmlTitle(rawText) : "";
  const gate = webpageGateStatus({
    status: effectiveStatus,
    finalUrl,
    html: htmlDetected ? rawText : "",
    title,
  });
  const chain = acquired.chain;
  const digest = sha256Hex(bytes);
  const observedBase = {
    url: input.url ?? finalUrl,
    finalUrl,
    httpStatus: effectiveStatus,
    mimeType: acquired.mime ?? (htmlDetected ? "text/html" : "text/plain"),
    title,
    bytes: bytes.length,
    sha256: digest,
    chain,
  };
  if (gate.reasonCode) {
    return failure("readable_webpage", basePath, gate.reasonCode, {
      ...observedBase,
      ...gate.observed,
    });
  }
  if (!htmlDetected) {
    const textMimeOk =
      !mime ||
      mime.includes("text/plain") ||
      mime.includes("text/markdown") ||
      mime.includes("application/json") === false && mime.startsWith("text/");
    if (!textMimeOk)
      return failure("readable_webpage", basePath, "unreachable", {
        ...observedBase,
        reason: "non_text_response",
      });
  }
  const html = htmlDetected ? rawText : "";
  const candidates = html ? extractHtmlCandidates(html, finalUrl).map((candidate, index) => ({
    id: candidate.id ?? `cand-${index + 1}`,
    kind: candidate.kind ?? "link",
    url: candidate.url,
    ...(candidate.title ? { title: candidate.title } : {}),
  })) : [];
  const markdownRaw = html ? htmlToMarkdown(html, finalUrl) : rawText;
  const markdown = markdownRaw.replace(/\r\n?/g, "\n").trim();
  const headings = extractMarkdownHeadings(markdown);
  const pageType = detectPageType({
    html,
    text: markdown,
    finalUrl,
    title,
    mimeType: acquired.mime,
    httpStatus: effectiveStatus,
    toc: headings,
    candidates,
  });
  const charCount = countReadableCodePoints(markdown);
  if (charCount === 0) {
    return failure(
      "readable_webpage",
      basePath,
      "content_too_short",
      {
        ...observedBase,
        pageType,
        charCount: 0,
        minChars,
        headingsCount: headings.length,
      },
      candidates,
      {
        url: input.url ?? finalUrl,
        finalUrl,
        httpStatus: effectiveStatus,
        charCount: 0,
        minChars,
      },
    );
  }
  const warnings: string[] = [];
  if (pageType === "hub_index" || pageType === "aggregator") warnings.push("hub_only");
  if (charCount < minChars) warnings.push("content_too_short");
  const publishedAt = html ? extractPublishedAt(html) : null;
  const source = classifyLinkSource(finalUrl, html);
  const contentBytes = Buffer.from(markdown, "utf8");
  const headingsBytes = Buffer.from(JSON.stringify(headings), "utf8");
  try {
    const primary = await storeProbeAsset(deps, input, contentBytes, {
      mimeType: "text/markdown",
      ext: "md",
    });
    const files = await saveProbeFiles(deps, input, primary, {
      "content.md": contentBytes,
      headings: headingsBytes,
    });
    const treatise = {
      url: input.url ?? finalUrl,
      finalUrl,
      httpStatus: effectiveStatus,
      chain,
      title,
      pageType,
      mimeType: "text/markdown",
      sourceMimeType: acquired.mime ?? (htmlDetected ? "text/html" : "text/plain"),
      bytes: contentBytes.length,
      sha256: sha256Hex(contentBytes),
      rawBytes: bytes.length,
      rawSha256: digest,
      charCount,
      minChars,
      headings,
      toc: headings,
      ...(publishedAt ? { publishedAt } : {}),
      ...(warnings.length ? { warnings } : {}),
      sourceTier: source.sourceTier,
      sourceCriterion: source.sourceCriterion,
      files,
    };
    return success(
      "readable_webpage",
      basePath,
      {
        url: input.url ?? finalUrl,
        finalUrl,
        httpStatus: effectiveStatus,
        title,
        pageType,
        charCount,
        minChars,
        headings,
        ...(publishedAt ? { publishedAt } : {}),
        ...(warnings.length ? { warnings } : {}),
        sourceTier: source.sourceTier,
        sourceCriterion: source.sourceCriterion,
        files,
      },
      treatise,
      candidates,
    );
  } catch (error) {
    return storageFailure("readable_webpage", basePath, error, input);
  }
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
    case "readable_webpage":
      return validateReadableWebpage(input, deps);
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
    case "readable_webpage":
      return "unreachable";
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
  const ruleVersion = PREFLIGHT_RULE_VERSION;
  let outcome: PreflightOutcome;
  try {
    outcome = await runValidator(input, deps);
  } catch (error) {
    if (isGuardError(error) || (error instanceof ApiFailure && error.code === "PREFLIGHT_NETWORK_BLOCKED"))
      throw error;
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
    const inserted = await client.query(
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
       where swarm_probe.passed = false and excluded.passed = true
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
    if (inserted.rows[0]) return inserted.rows[0] as { id: string; observed_at: Date | string };
    // 幂等冲突：保留原观测行（不覆盖旧结果）。
    const existing = await client.query(
      `select id, observed_at from swarm_probe
        where account_id=$1 and run_id=$2 and receipt_id=$3
          and target_key=$4 and requirement_id=$5 and rule_version=$6
        limit 1`,
      [
        input.account,
        input.runId,
        input.receiptId.slice(0, 200),
        targetKey.slice(0, 200),
        requirementId.slice(0, 200),
        ruleVersion.slice(0, 120),
      ],
    );
    return (existing.rows[0] ?? { id: randomUUID(), observed_at: new Date() }) as {
      id: string;
      observed_at: Date | string;
    };
  });
  const id = String(row?.id ?? randomUUID());
  const observedAt = row?.observed_at ? new Date(row.observed_at).toISOString() : new Date().toISOString();
  return {
    id,
    probeId: id,
    ...(outcome.evidence ? { evidence: outcome.evidence } : {}),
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
  if (input.allowNetwork === false) return false;
  // docId 可能命中本地 CAS，也可能未命中转公网；一律按可能需要网络处理，真正读取仍由 beforeRead 守卫逐跳裁决。
  return true;
}
