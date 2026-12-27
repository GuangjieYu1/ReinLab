/**
 * 结构化契约交付与统一结算入口（54b §5）。
 *
 * - 负责交付草稿的绑定校验、缺值降级、schema 校验与冻结；
 * - 冻结时按目标/要求和资产指纹组装 Evidence Pack 清单；
 * - 统一结算入口只为 v2（driver_version >= 2 && contract.version === 2）开新版本。
 */
import type pg from "pg";
import { createHash, randomUUID } from "node:crypto";
import Ajv, { type ErrorObject } from "ajv";
import type {
  Cell,
  Claim,
  ContractResult,
  Evidence,
  EvidencePackItem,
  EvidencePackManifest,
  GapMatrix,
  Lane,
  SwarmContract,
  SwarmEndReason,
  SwarmJson,
  SwarmReport,
  SwarmRunState,
  ValidWindow,
} from "@reinlab/contracts";
import { ApiFailure } from "../api/errors";
import {
  buildReport,
  claimEvidenceIds,
  claimRow,
  evaluateClaimGate,
  findSubmission,
  loadClaim,
  putClaim,
  putEvidence,
  readClaim,
  recordSubmission,
  type EvidenceInput,
  type SubmissionResult,
} from "./blackboard";
import { computeProjection, type Cut, type Projection, type RunKey } from "./coverage";
import { buildFrozenBundle, evidenceItemId, type Frozen } from "./archive";
import { enqueueAction, type SwarmAction } from "./driver";
import { canonicalContractJson, validateDeliverySchema } from "./contract";
import {
  configuredDocumentStore,
  readDocumentAsset,
  storeDocumentAsset,
} from "../sensing/documents";
import { PREFLIGHT_RULE_VERSION } from "../sensing/preflight";
import { loadFold } from "./project";

type Client = pg.PoolClient;

export type FinishCause =
  | "answered"
  | "limit"
  | "all_blocked"
  | "user_finished"
  | "user_wrote_disputes"
  | "error"
  | "cancelled";

export type DraftBinding = {
  pointer: string;
  targetId: string | null;
  claimId?: string;
  claimVersion?: number;
  evidenceIds?: string[];
  probeIds?: string[];
  from:
    | "claim.text"
    | "evidence.quote"
    | "record"
    | "sourceUrl"
    | "finalUrl"
    | "landingUrl"
    | "wgs84"
    | "assetId"
    | "evidenceId"
    | "probeId"
    | "poiId"
    | "measurement";
  field?: string;
};
export type DeliveryDraft = { data: SwarmJson; bindings: DraftBinding[] };
export type Exhaust = {
  targetId: string | null;
  dimensionId: string;
  scope: string;
  from: string;
  to: string;
};
export type Candidate = {
  taskId: string;
  targetId: string | null;
  dimensionIds: string[];
  text: string;
  scope: string;
  conditions: string[];
  validWindow: ValidWindow;
  evidenceIds: string[];
  locator: NonNullable<Evidence["locator"]>;
};
export type Binding = ContractResult["bindings"][number];

export type DeliveryRuntime = {
  database: {
    withAccount<T>(account: string, work: (client: Client) => Promise<T>): Promise<T>;
  };
  dossierOf?: (client: Client, account: string, runId: string) => Promise<string | null>;
  extractCandidates?: (input: {
    account?: string;
    dossier?: string | null;
    text: string;
    evidence: Evidence[];
    signal: AbortSignal;
  }) => Promise<{ json: unknown; usage?: { inputTokens: number; outputTokens: number } }>;
  /** 冻结前单轮结构化收敛抽取（默认走本机 Magpie，零费用；超时/离线平滑降级）。 */
  extractDelivery?: (input: {
    account: string;
    runId: string;
    contract: SwarmContract;
    claims: unknown[];
    evidence: unknown[];
    probes: unknown[];
    items?: EvidencePackItem[];
    documents?: unknown[];
    narrative: string | null;
  }) => Promise<{ data: SwarmJson; bindings?: unknown[] } | null>;
  spendGuard?: {
    reserve: (input: {
      account: string;
      dossier: string;
      run: string;
      requestKey: string;
      reservedCny?: number | null;
      inputTokensUpper?: number;
      outputTokensUpper?: number;
    }) => Promise<any>;
    settle: (input: {
      account: string;
      dossier: string;
      run: string;
      requestKey: string;
      known: boolean;
      actualCny: number | null;
      usage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number };
      reservation?: unknown;
    }) => Promise<any>;
    release: (input: {
      account: string;
      dossier: string;
      run: string;
      requestKey: string;
      reservation?: unknown;
    }) => Promise<any>;
  };
  settleTerminal?: (client: Client, account: string, runId: string, reason: string) => Promise<void>;
  emitRun?: (client: Client, account: string, runId: string) => Promise<void>;
  createDivergenceCard?: (client: Client, account: string, row: Record<string, any>) => Promise<void>;
  validateBackfillEvidence?: (
    client: Client,
    context: { account: string; runId: string; member: string; targetKey?: string },
    evidenceId: string,
    index: number,
  ) => Promise<void>;
  extractTimeoutMs?: number;
};

let runtime: DeliveryRuntime | null = null;
export function configureDeliveryRuntime(next: DeliveryRuntime | null): void {
  runtime = next;
}

function requireRuntime(): DeliveryRuntime {
  if (!runtime) throw new ApiFailure("DELIVERY_RUNTIME_MISSING", 503, "交付运行时尚未配置。");
  return runtime;
}

const sha256Text = (value: string) => createHash("sha256").update(value).digest("hex");
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const asRecord = (value: unknown): Record<string, any> =>
  isPlainObject(value) ? value : {};
const asText = (value: unknown): string => (typeof value === "string" ? value : "");
const parseJsonObj = (value: unknown): Record<string, any> => {
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return isPlainObject(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return isPlainObject(value) ? value : {};
};
const hasOwn = (target: object, key: PropertyKey) =>
  Object.prototype.hasOwnProperty.call(target, key);

function bindingFailure(path: string, message: string): never {
  throw new ApiFailure("BINDING_INVALID", 422, `${path}：${message}`, {
    path,
    errors: [{ path, message }],
  });
}

type PointerSegment = string;
function parseJsonPointer(pointer: unknown, path: string): PointerSegment[] {
  if (typeof pointer !== "string") bindingFailure(path, "pointer 必须是字符串。");
  if (pointer === "") return [];
  if (!pointer.startsWith("/")) bindingFailure(path, "pointer 必须以 / 开头。");
  const rawSegments = pointer.slice(1).split("/");
  return rawSegments.map((raw) => {
    if (/~(?![01])/.test(raw)) bindingFailure(path, "JSON Pointer 转义非法（只允许 ~0/~1）。");
    return raw.replace(/~1/g, "/").replace(/~0/g, "~");
  });
}

function escapePointerSegment(segment: string): string {
  return segment.replace(/~/g, "~0").replace(/\//g, "~1");
}

function pointerOf(segments: PointerSegment[]): string {
  return segments.length ? "/" + segments.map(escapePointerSegment).join("/") : "";
}

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function expandBindingPointers(
  data: unknown,
  segments: PointerSegment[],
  bindingPath: string,
): PointerSegment[][] {
  let branches: PointerSegment[][] = [[]];
  for (const segment of segments) {
    const next: PointerSegment[][] = [];
    for (const branch of branches) {
      let current: unknown = data;
      let valid = true;
      for (const part of branch) {
        if (Array.isArray(current)) {
          const index = Number(part);
          if (!Number.isSafeInteger(index) || index < 0 || index >= current.length) {
            valid = false;
            break;
          }
          current = current[index];
        } else if (isPlainObject(current)) {
          if (DANGEROUS_KEYS.has(part) || !hasOwn(current, part)) {
            valid = false;
            break;
          }
          current = current[part];
        } else {
          valid = false;
          break;
        }
      }
      if (!valid) continue;
      if (segment === "*") {
        if (!Array.isArray(current)) bindingFailure(bindingPath, "星号通配只能用于数组。");
        for (let index = 0; index < current.length; index += 1) {
          next.push([...branch, String(index)]);
        }
        continue;
      }
      if (DANGEROUS_KEYS.has(segment)) bindingFailure(bindingPath, "pointer 不能指向危险原型键。");
      if (Array.isArray(current)) {
        if (!/^(?:0|[1-9]\d*)$/.test(segment))
          bindingFailure(bindingPath, `数组下标非法：${segment}。`);
        const index = Number(segment);
        if (!Number.isSafeInteger(index) || index < 0 || index >= current.length)
          bindingFailure(bindingPath, `数组下标越界：${segment}。`);
      } else if (isPlainObject(current)) {
        if (!hasOwn(current, segment))
          bindingFailure(bindingPath, `路径不存在：${segment}。`);
      } else {
        bindingFailure(bindingPath, "pointer 指向了不可展开的值。");
      }
      next.push([...branch, segment]);
    }
    branches = next;
    if (!branches.length) break;
  }
  return branches;
}

function readPointerValue(data: unknown, segments: string[]): unknown {
  let current: unknown = data;
  for (const segment of segments) {
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isSafeInteger(index) || index < 0 || index >= current.length) return undefined;
      current = current[index];
    } else if (isPlainObject(current)) {
      if (DANGEROUS_KEYS.has(segment) || !hasOwn(current, segment)) return undefined;
      current = current[segment];
    } else return undefined;
  }
  return current;
}

function writePointerValue(data: unknown, segments: string[], value: unknown): boolean {
  if (!segments.length) return false;
  let current: unknown = data;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const segment = segments[i];
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isSafeInteger(index) || index < 0 || index >= current.length) return false;
      current = current[index];
    } else if (isPlainObject(current)) {
      if (DANGEROUS_KEYS.has(segment) || !hasOwn(current, segment)) return false;
      current = current[segment];
    } else return false;
  }
  const last = segments[segments.length - 1];
  if (Array.isArray(current)) {
    const index = Number(last);
    if (!Number.isSafeInteger(index) || index < 0 || index >= current.length) return false;
    current[index] = value;
    return true;
  }
  if (isPlainObject(current)) {
    if (DANGEROUS_KEYS.has(last) || !hasOwn(current, last)) return false;
    current[last] = value;
    return true;
  }
  return false;
}

function deletePointerValue(data: unknown, segments: string[]): boolean {
  if (!segments.length) return false;
  let current: unknown = data;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const segment = segments[i];
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isSafeInteger(index) || index < 0 || index >= current.length) return false;
      current = current[index];
    } else if (isPlainObject(current)) {
      if (DANGEROUS_KEYS.has(segment) || !hasOwn(current, segment)) return false;
      current = current[segment];
    } else return false;
  }
  const last = segments[segments.length - 1];
  if (isPlainObject(current) && !DANGEROUS_KEYS.has(last) && hasOwn(current, last)) {
    delete current[last];
    return true;
  }
  return false;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((entry, index) => deepEqual(entry, b[index]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((key) => hasOwn(b, key) && deepEqual(a[key], b[key]));
  }
  return false;
}

/** a 是 b 的逐字段深等子集（数组也必须逐元素深等）。 */
function isSubsetOf(a: unknown, b: unknown): boolean {
  if (isPlainObject(a) && isPlainObject(b)) {
    for (const [key, value] of Object.entries(a)) {
      if (!hasOwn(b, key)) return false;
      if (!isSubsetOf(value, b[key])) return false;
    }
    return true;
  }
  return deepEqual(a, b);
}

function resolveLocalSchema(
  root: Record<string, any>,
  schema: Record<string, any> | null,
  depth = 0,
): Record<string, any> | null {
  if (!schema || depth > 16) return schema;
  if (typeof schema.$ref === "string" && schema.$ref.startsWith("#/")) {
    const parts = schema.$ref
      .slice(2)
      .split("/")
      .map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
    let current: any = root;
    for (const part of parts) {
      if (!isPlainObject(current) || !hasOwn(current, part)) return schema;
      current = current[part];
    }
    if (isPlainObject(current)) return resolveLocalSchema(root, current, depth + 1);
  }
  return schema;
}

function schemaForSegments(
  root: Record<string, any>,
  segments: string[],
  current: Record<string, any> | null = root,
): Record<string, any> | null {
  let schema: Record<string, any> | null = current;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    schema = resolveLocalSchema(root, schema);
    if (!schema) return null;
    if (isPlainObject(schema)) {
      if (isPlainObject(schema.properties) && hasOwn(schema.properties, segment)) {
        schema = schema.properties[segment] as Record<string, any>;
        continue;
      }
      if (isPlainObject(schema.additionalProperties)) {
        schema = schema.additionalProperties as Record<string, any>;
        continue;
      }
      if (schema.type === "array" || schema.items) {
        schema = Array.isArray(schema.items)
          ? (schema.items[0] ?? null)
          : isPlainObject(schema.items)
            ? schema.items
            : null;
        continue;
      }
      for (const combo of ["anyOf", "oneOf", "allOf"] as const) {
        if (Array.isArray(schema[combo])) {
          const rest = segments.slice(i);
          for (const entry of schema[combo]) {
            if (!isPlainObject(entry)) continue;
            const resolved = resolveLocalSchema(root, entry);
            if (!resolved || resolved === schema) continue;
            const found = schemaForSegments(root, rest, resolved);
            if (found) return found;
          }
          return null;
        }
      }
      return null;
    }
    return null;
  }
  return resolveLocalSchema(root, schema);
}

function schemaAllowsNull(schema: Record<string, any> | null): boolean {
  if (!schema) return false;
  if (schema.nullable === true) return true;
  if (schema.type === "null") return true;
  if (Array.isArray(schema.type) && schema.type.includes("null")) return true;
  if (Array.isArray(schema.enum) && schema.enum.includes(null)) return true;
  if (Array.isArray(schema.anyOf) && schema.anyOf.some((entry: any) => schemaAllowsNull(entry)))
    return true;
  if (Array.isArray(schema.oneOf) && schema.oneOf.some((entry: any) => schemaAllowsNull(entry)))
    return true;
  if (
    Array.isArray(schema.allOf) &&
    schema.allOf.length > 0 &&
    schema.allOf.every((entry: any) => schemaAllowsNull(entry))
  )
    return true;
  return false;
}

function schemaIsRequired(root: Record<string, any>, segments: string[]): boolean {
  if (!segments.length) return true;
  const parent = schemaForSegments(root, segments.slice(0, -1));
  if (!parent) return false;
  return Array.isArray(parent.required) && parent.required.includes(segments.at(-1) as string);
}

function schemaAtPath(root: Record<string, any>, segments: string[]): Record<string, any> | null {
  return schemaForSegments(root, segments);
}

function isControlKey(key: string, value: unknown, contract: SwarmContract): boolean {
  if (
    ["targetId", "dimensionId", "dimensionIds", "status", "verdict", "state", "kind", "type"].includes(
      key,
    )
  ) {
    if (key === "targetId" || key === "dimensionId")
      return typeof value === "string" && contractValueAllowed(contract, value);
    if (key === "dimensionIds")
      return Array.isArray(value) && value.every((entry) => contractValueAllowed(contract, entry));
    return true;
  }
  return false;
}

function contractValueAllowed(contract: SwarmContract, value: unknown): boolean {
  if (typeof value !== "string") return false;
  return (
    contract.coverageDimensions.some((dim) => dim.id === value) ||
    (contract.targets ?? []).some((target) => target.targetId === value)
  );
}

const URL_RE = /https?:\/\/[^\s)"'\]}`]+/gi;
function tryNormalizeUrlValue(raw: string): string {
  try {
    const url = new URL(raw.replace(/[.,;:!?。，；：！？]+$/g, ""));
    url.protocol = url.protocol.toLowerCase();
    url.hostname = url.hostname.toLowerCase();
    if (url.protocol === "https:" && url.port === "443") url.port = "";
    if (url.protocol === "http:" && url.port === "80") url.port = "";
    url.hash = "";
    return url.href;
  } catch {
    return raw;
  }
}

function matchedUrls(value: string): string[] {
  return [...value.matchAll(URL_RE)]
    .map((match) => tryNormalizeUrlValue(match[0]))
    .filter(Boolean);
}

function extractUrlsDeep(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === "string") {
    for (const url of matchedUrls(value)) out.add(url);
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) extractUrlsDeep(entry, out, depth + 1);
    return;
  }
  if (isPlainObject(value))
    for (const entry of Object.values(value)) extractUrlsDeep(entry, out, depth + 1);
}

function isCoordinatePair(value: unknown): value is [number, number] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === "number" &&
    typeof value[1] === "number" &&
    Number.isFinite(value[0]) &&
    Number.isFinite(value[1]) &&
    Math.abs(value[0]) <= 180 &&
    Math.abs(value[1]) <= 90
  );
}

const SAFE_MEASUREMENT_FIELDS: Record<string, Set<string>> = {
  direct_pdf: new Set([
    "kind",
    "passed",
    "reasonCode",
    "pages",
    "tool",
    "textLength",
    "nonEmptyPages",
    "pageLocators",
    "pageTextLengths",
    "sha256",
    "bytes",
    "mimeType",
    "sourceUrl",
    "landingUrl",
    "finalUrl",
    "httpStatus",
  ]),
  high_res_image: new Set([
    "kind",
    "passed",
    "reasonCode",
    "width",
    "height",
    "longEdge",
    "aspectRatio",
    "format",
    "mimeType",
    "sha256",
    "bytes",
    "url",
    "sourceUrl",
    "pageUrl",
    "pageTitle",
    "author",
    "platform",
    "finalUrl",
    "httpStatus",
  ]),
  readable_webpage: new Set([
    "kind",
    "passed",
    "reasonCode",
    "title",
    "charCount",
    "minChars",
    "httpStatus",
    "publishedAt",
    "sourceTier",
    "headingsCount",
    "mimeType",
    "sha256",
    "bytes",
    "url",
    "sourceUrl",
    "finalUrl",
  ]),
  captioned_video: new Set([
    "kind",
    "passed",
    "reasonCode",
    "provider",
    "platform",
    "videoId",
    "title",
    "language",
    "track",
    "timecodeChecked",
    "cueCount",
    "durationSeconds",
    "publishedAt",
    "fetchedAt",
    "url",
    "sourceUrl",
    "finalUrl",
  ]),
  geo_point: new Set([
    "kind",
    "passed",
    "reasonCode",
    "provider",
    "poiId",
    "name",
    "district",
    "queriedAt",
    "rawDatum",
    "rawCoords",
    "wgs84",
    "precision",
  ]),
  git_repo: new Set([
    "kind",
    "passed",
    "reasonCode",
    "canonicalRepo",
    "repoUrl",
    "defaultBranch",
    "commitSha",
    "treeSha",
    "license",
    "sourceItemCount",
    "sourceFileCount",
    "provider",
  ]),
  document: new Set([
    "kind",
    "passed",
    "reasonCode",
    "docId",
    "urlKey",
    "pageType",
    "title",
    "httpStatus",
    "mimeType",
    "tocCount",
    "chainLength",
  ]),
  receipt: new Set([
    "kind",
    "passed",
    "reasonCode",
    "ruleVersion",
    "targetKey",
    "requirementId",
    "sourceLevel",
    "sourceCriterion",
  ]),
};

function allowedMeasurementField(kind: string, field: string): boolean {
  const set = SAFE_MEASUREMENT_FIELDS[kind];
  if (set) return set.has(field);
  return Object.values(SAFE_MEASUREMENT_FIELDS).some((entry) => entry.has(field));
}

function normalizeUtcIso(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

function formatAjvError(error: ErrorObject): string {
  const instancePath = String(error.instancePath || "");
  const keyword = String(error.keyword || "");
  const message = String(error.message || "").replace(/\s+/g, " ").trim();
  if (keyword === "required") {
    const missing = String((error.params as { missingProperty?: unknown })?.missingProperty ?? "");
    const path = `${instancePath}/${missing}`.replace(/\/+/g, "/");
    return `${path || "/"} required missingProperty`;
  }
  if (keyword === "additionalProperties") {
    const extra = String(
      (error.params as { additionalProperty?: unknown })?.additionalProperty ?? "",
    );
    const path = extra ? `${instancePath}/${extra}` : instancePath || "/";
    return `${path} additionalProperties ${message}`;
  }
  return `${instancePath || "/"} ${keyword} ${message}`;
}

type ProbeDbRow = {
  id: string;
  receiptId: string;
  targetKey: string;
  requirementId: string;
  ruleVersion: string;
  passed: boolean;
  reason: string | null;
  measurements: Record<string, any>;
  observedAt: string;
};

type BuildCredentialContext = {
  claim: Claim | null;
  evidences: Evidence[];
  probes: ProbeDbRow[];
  docs: Array<Record<string, any>>;
  items: EvidencePackItem[];
  evidenceIds: string[];
  probeIds: string[];
  allItemIds: Set<string>;
};

function readProbeDb(row: Record<string, any>): ProbeDbRow {
  const raw = row.measurements;
  const measurements =
    typeof raw === "string"
      ? (() => {
          try {
            return JSON.parse(raw);
          } catch {
            return {};
          }
        })()
      : isPlainObject(raw)
        ? raw
        : {};
  return {
    id: String(row.id),
    receiptId: String(row.receipt_id ?? ""),
    targetKey: String(row.target_key ?? "__global__"),
    requirementId: String(row.requirement_id ?? "global"),
    ruleVersion: String(row.rule_version ?? ""),
    passed: row.passed === true,
    reason: row.reason === null || row.reason === undefined ? null : String(row.reason),
    measurements,
    observedAt: new Date(row.observed_at ?? Date.now()).toISOString(),
  };
}

function probeFilesStructurallyComplete(probe: ProbeDbRow): boolean {
  const files = asRecord(probe.measurements.files);
  const primary = asRecord(files.primary);
  if (typeof primary.storageKey !== "string" || !primary.storageKey) return false;
  if (typeof primary.hash !== "string" || !/^[0-9a-f]{64}$/i.test(primary.hash)) return false;
  if (typeof primary.bytes !== "number" || !Number.isFinite(primary.bytes) || primary.bytes < 0)
    return false;
  return true;
}

function publicProbeRecord(probe: ProbeDbRow): Record<string, any> {
  const out: Record<string, any> = {
    id: probe.id,
    receiptId: probe.receiptId,
    targetKey: probe.targetKey,
    requirementId: probe.requirementId,
    ruleVersion: probe.ruleVersion,
    passed: probe.passed,
    reason: probe.reason,
    observedAt: probe.observedAt,
  };
  const m = probe.measurements;
  for (const key of [
    "kind",
    "sha256",
    "bytes",
    "mimeType",
    "width",
    "height",
    "pages",
    "canonicalRepo",
    "commitSha",
    "platform",
    "videoId",
    "language",
    "track",
    "cueCount",
    "provider",
    "poiId",
    "name",
    "district",
    "rawDatum",
    "rawCoords",
    "wgs84",
    "precision",
    "charCount",
    "minChars",
    "title",
    "publishedAt",
    "sourceTier",
    "url",
    "sourceUrl",
    "landingUrl",
    "finalUrl",
    "httpStatus",
  ]) {
    if (m[key] !== undefined) out[key] = m[key];
  }
  return out;
}

async function loadCredentialContext(
  client: Client,
  cut: RunKey,
  contract: SwarmContract,
  binding: DraftBinding,
  items: EvidencePackItem[],
  pathBase = "bindings",
): Promise<BuildCredentialContext> {
  const claimId = typeof binding.claimId === "string" && binding.claimId ? binding.claimId : null;
  const claimVersion =
    binding.claimVersion !== undefined && binding.claimVersion !== null
      ? Number(binding.claimVersion)
      : null;
  let claim: Claim | null = null;
  let claimEvidence: string[] = [];
  if (claimId) {
    const rows = (
      await client.query(
        `select * from swarm_claim where account_id=$1 and run_id=$2 and id::text=$3
          order by version desc`,
        [cut.account, cut.runId, claimId],
      )
    ).rows as Array<Record<string, any>>;
    if (!rows.length) bindingFailure(`${pathBase}.claimId`, "claimId 不属于本次运行。");
    const latest = rows[0];
    if (claimVersion === null || claimVersion !== Number(latest.version))
      bindingFailure(`${pathBase}.claimVersion`, "claimId 与 claimVersion 必须是当前版。");
    const exact = rows.find((row) => Number(row.version) === claimVersion);
    if (!exact) bindingFailure(`${pathBase}.claimVersion`, "claim 版本不存在。");
    claim = claimRow(exact);
    claimEvidence = await claimEvidenceIds(client, cut.account, cut.runId, claim.id, claim.version);
    claim.evidenceIds = claimEvidence;
  }
  const explicitEvidence = Array.isArray(binding.evidenceIds)
    ? binding.evidenceIds.map(String)
    : null;
  if (claim && explicitEvidence) {
    for (const id of explicitEvidence) {
      if (!claimEvidence.includes(id))
        bindingFailure(`${pathBase}.evidenceIds`, `证据 ${id} 不属于该 claim 当前版。`);
    }
  }
  const evidenceIds = claimEvidence.length
    ? explicitEvidence ?? claimEvidence
    : explicitEvidence ?? [];
  if (claim && explicitEvidence && claimEvidence.length === 0 && explicitEvidence.length > 0)
    bindingFailure(`${pathBase}.evidenceIds`, "该 claim 当前版没有这些证据。");
  const evidenceRows = evidenceIds.length
    ? (
        await client.query(
          `select * from swarm_evidence where account_id=$1 and run_id=$2 and id::text = any($3::text[])`,
          [cut.account, cut.runId, evidenceIds],
        )
      ).rows
    : [];
  const evidenceById = new Map(evidenceRows.map((row) => [String(row.id), row]));
  for (const id of evidenceIds) {
    if (!evidenceById.has(id)) bindingFailure(`${pathBase}.evidenceIds`, `证据 ${id} 不属于本次运行。`);
  }
  const evidences: Evidence[] = [];
  for (const id of evidenceIds) {
    const row = evidenceById.get(id)!;
    const locatorRaw = row.locator;
    let locator = locatorRaw;
    if (typeof locatorRaw === "string") {
      try {
        locator = JSON.parse(locatorRaw);
      } catch {
        locator = null;
      }
    }
    const sourceRaw = row.source;
    let source = sourceRaw;
    if (typeof sourceRaw === "string") {
      try {
        source = JSON.parse(sourceRaw);
      } catch {
        source = {};
      }
    }
    evidences.push({
      id,
      source: source as any,
      locator: locator as any,
      access: row.access,
      how: row.how,
      discovery: row.discovery ?? undefined,
      docId: row.doc_id ?? undefined,
      probeId: row.probe_id ?? undefined,
      sourceLevel: row.source_level ?? undefined,
      sourceCriterion: row.source_criterion ?? undefined,
      observedAt: row.observed_at ? new Date(row.observed_at).toISOString() : undefined,
      verified: false,
      createdAt: new Date(row.created_at ?? Date.now()).toISOString(),
    } as Evidence);
  }
  const explicitProbes = Array.isArray(binding.probeIds)
    ? binding.probeIds.map(String)
    : [];
  const derivedProbeIds = evidences
    .map((evidence) => evidence.probeId)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  if (
    explicitProbes.length &&
    evidenceIds.length &&
    explicitProbes.some((id) => !derivedProbeIds.includes(id))
  )
    bindingFailure(`${pathBase}.probeIds`, "probeIds 必须由所绑定的证据追到。");
  const probeIds = [...new Set([...derivedProbeIds, ...explicitProbes])];
  const probeRows = probeIds.length
    ? (
        await client.query(
          `select * from swarm_probe where account_id=$1 and run_id=$2 and id::text = any($3::text[])`,
          [cut.account, cut.runId, probeIds],
        )
      ).rows.map((row) => readProbeDb(row as Record<string, any>))
    : [];
  const probeById = new Map(probeRows.map((probe) => [probe.id, probe]));
  for (const id of probeIds) {
    if (!probeById.has(id)) bindingFailure(`${pathBase}.probeIds`, `探针 ${id} 不属于本次运行。`);
  }
  const docs: Array<Record<string, any>> = [];
  const docIds = new Set<string>();
  for (const evidence of evidences) if (evidence.docId) docIds.add(evidence.docId);
  for (const probe of probeRows) {
    const observed = asRecord(probe.measurements.observed);
    const docId =
      probe.measurements.docId ?? observed.docId ?? probe.measurements.landingDocId ?? null;
    if (typeof docId === "string" && docId) docIds.add(docId);
  }
  for (const item of items) if (item.docId) docIds.add(item.docId);
  if (docIds.size) {
    const rows = (
      await client.query(
        `select * from swarm_document where account_id=$1 and run_id=$2 and doc_id = any($3::text[])`,
        [cut.account, cut.runId, [...docIds]],
      )
    ).rows;
    docs.push(...rows);
  }
  const matchingItems = items.filter(
    (item) =>
      (item.evidenceId && evidenceIds.includes(item.evidenceId)) ||
      (item.probeId && probeIds.includes(item.probeId)) ||
      (item.docId && docIds.has(item.docId)),
  );
  if (!claim && !evidences.length && !probeRows.length)
    bindingFailure(pathBase, "绑定缺少同源主张/证据/探针凭证。");
  if (!claim && !evidenceIds.length && !probeIds.length)
    bindingFailure(pathBase, "纯资产观察绑定必须有实际 evidenceId 或 probeId。");
  return {
    claim,
    evidences,
    probes: probeRows,
    docs,
    items: matchingItems,
    evidenceIds,
    probeIds,
    allItemIds: new Set(items.map((item) => item.itemId)),
  };
}

function validateBindingTargetAndCredentials(
  contract: SwarmContract,
  binding: DraftBinding,
  context: BuildCredentialContext,
  pathBaseIn: string,
  lenient = false,
): { degraded: boolean } {
  const targetId = binding.targetId;
  const pathBase = pathBaseIn;
  let degraded = false;
  if (targetId !== null && typeof targetId !== "string")
    bindingFailure(`${pathBase}.targetId`, "targetId 必须是字符串或 null。");
  const targetIds = (contract.targets ?? []).map((target) => target.targetId);
  if (contract.mode === "discovery") {
    if (targetId !== null && targetId !== undefined && !targetIds.includes(String(targetId))) {
      if (!lenient) bindingFailure(`${pathBase}.targetId`, "targetId 不在契约 targets 内。");
      degraded = true;
    }
  } else {
    if (!targetId || !targetIds.includes(String(targetId))) {
      if (!lenient)
        bindingFailure(`${pathBase}.targetId`, "audit/supplement 绑定必须显式给出合法 targetId，不能按次序对齐。");
      degraded = true;
    }
  }
  if (targetId === "__global__") bindingFailure(`${pathBase}.targetId`, "targetId 不能使用 __global__。");
  if (context.claim) {
    const expectedClaimTarget = contract.mode === "discovery" ? null : String(targetId);
    const claimTarget =
      context.claim.targetId === undefined || context.claim.targetId === null
        ? null
        : String(context.claim.targetId);
    if (contract.mode !== "discovery" && claimTarget !== expectedClaimTarget) {
      if (!lenient) bindingFailure(`${pathBase}.targetId`, "绑定 targetId 与 claim 所属目标不一致。");
      degraded = true;
    }
    if (context.claim.status === "falsified")
      bindingFailure(`${pathBase}.claimId`, "证伪的 claim 不能作为成功事实绑定。");
  }
  const expectedProbeTarget =
    contract.mode === "discovery" ? "__global__" : String(targetId);
  for (const probe of context.probes) {
    if (contract.mode !== "discovery" && probe.targetKey !== expectedProbeTarget) {
      if (!lenient) bindingFailure(`${pathBase}.probeIds`, "探针目标与绑定目标不一致。");
      degraded = true;
    }
    if (contract.mode === "discovery" && probe.targetKey !== "__global__" && probe.targetKey !== String(targetId)) {
      if (!lenient) bindingFailure(`${pathBase}.probeIds`, "探针目标与绑定目标不一致。");
      degraded = true;
    }
    const req = (contract.assetRequirements ?? []).find(
      (entry) => entry.id === probe.requirementId,
    );
    if (probe.requirementId !== "global" && !req) {
      if (!lenient) bindingFailure(`${pathBase}.requirementId`, "探针要求不在当前契约内。");
      degraded = true;
    }
    if (probe.ruleVersion !== PREFLIGHT_RULE_VERSION) {
      if (!lenient) bindingFailure(`${pathBase}.probeIds`, "探针规则版本不是当前规则。");
      degraded = true;
    }
  }
  return { degraded };
}

function bindingSourceCount(context: BuildCredentialContext): number {
  const hasProbes = new Set(context.probes.map((probe) => probe.id));
  if (hasProbes.size) return hasProbes.size;
  const hasEvidences = new Set(context.evidences.map((evidence) => evidence.id));
  if (hasEvidences.size) return hasEvidences.size;
  return context.claim ? 1 : 0;
}

function bindingConflictRefs(
  claim: Claim | null,
  context: BuildCredentialContext,
): { conflict: boolean; refs: string[] } {
  if (!claim) return { conflict: false, refs: [] };
  // 在 buildContractResult 内由调用方预先查询并塞到 claim 上（内部字段）。
  const stored = (claim as unknown as { __conflict?: { conflict: boolean; refs: string[] } })
    .__conflict;
  if (stored) return stored;
  return { conflict: claim.status === "disputed", refs: claim.evidenceIds ?? [] };
}

function resolveBindingValues(
  contract: SwarmContract,
  binding: DraftBinding,
  context: BuildCredentialContext,
  pathBase: string,
): {
  values: any[];
  records?: unknown[];
  recordField?: string;
  kinds: string[];
} {
  const from = binding.from;
  const field = binding.field;
  const probes = context.probes;
  const items = context.items;
  const docs = context.docs;
  const evidences = context.evidences;
  if (from === "measurement") {
    if (typeof field !== "string" || !field.trim())
      bindingFailure(`${pathBase}.field`, "measurement 绑定必须给 field。");
    const kinds = new Set<string>();
    for (const probe of probes) if (probe.measurements.kind) kinds.add(String(probe.measurements.kind));
    for (const item of items) kinds.add(item.kind);
    for (const req of contract.assetRequirements ?? []) {
      if (probes.some((probe) => probe.requirementId === req.id)) kinds.add(req.kind);
    }
    if (!kinds.size) kinds.add("receipt");
    for (const kind of kinds) {
      if (!allowedMeasurementField(kind, field))
        bindingFailure(`${pathBase}.field`, `measurement 字段 ${field} 不属于该资产种类的公开字段。`);
    }
    const values: any[] = [];
    for (const probe of probes) {
      const value = probe.measurements[field];
      if (value !== undefined) values.push(value);
    }
    for (const item of items) {
      const measurements = item.measurements ?? {};
      if (hasOwn(measurements, field)) values.push(measurements[field]);
    }
    return { values, kinds: [...kinds] };
  }
  const values: any[] = [];
  switch (from) {
    case "claim.text":
      if (context.claim) values.push(context.claim.text);
      break;
    case "evidence.quote":
      for (const evidence of evidences) {
        const quote = evidence.locator?.quote;
        if (typeof quote === "string" && quote) values.push(quote);
      }
      break;
    case "sourceUrl": {
      for (const item of items)
        if (typeof item.sourceUrl === "string" && item.sourceUrl) values.push(item.sourceUrl);
      for (const probe of probes) {
        const m = probe.measurements;
        for (const candidate of [m.sourceUrl, m.url, m.finalUrl])
          if (typeof candidate === "string" && candidate) values.push(candidate);
      }
      for (const doc of docs)
        for (const candidate of [doc.final_url, doc.url_key])
          if (typeof candidate === "string" && candidate) values.push(candidate);
      break;
    }
    case "finalUrl": {
      for (const item of items)
        if (typeof item.finalUrl === "string" && item.finalUrl) values.push(item.finalUrl);
      for (const probe of probes) {
        const m = probe.measurements;
        for (const candidate of [m.finalUrl, m.url])
          if (typeof candidate === "string" && candidate) values.push(candidate);
      }
      for (const doc of docs)
        if (typeof doc.final_url === "string" && doc.final_url) values.push(doc.final_url);
      break;
    }
    case "landingUrl": {
      for (const item of items)
        if (typeof item.landingUrl === "string" && item.landingUrl) values.push(item.landingUrl);
      for (const probe of probes)
        if (typeof probe.measurements.landingUrl === "string" && probe.measurements.landingUrl)
          values.push(probe.measurements.landingUrl);
      break;
    }
    case "wgs84": {
      for (const probe of probes)
        if (probe.measurements.wgs84 !== undefined) values.push(probe.measurements.wgs84);
      for (const item of items)
        if (item.measurements?.wgs84 !== undefined) values.push(item.measurements.wgs84);
      break;
    }
    case "assetId": {
      for (const item of items) values.push(item.itemId);
      break;
    }
    case "evidenceId": {
      for (const id of context.evidenceIds) values.push(id);
      break;
    }
    case "probeId": {
      for (const id of context.probeIds) values.push(id);
      break;
    }
    case "poiId": {
      for (const probe of probes)
        if (probe.measurements.poiId !== undefined && probe.measurements.poiId !== null)
          values.push(probe.measurements.poiId);
      for (const item of items)
        if (item.measurements?.poiId !== undefined && item.measurements.poiId !== null)
          values.push(item.measurements.poiId);
      break;
    }
    case "record": {
      const records: unknown[] = [];
      if (context.claim) {
        records.push({
          id: context.claim.id,
          version: context.claim.version,
          text: context.claim.text,
          basis: context.claim.basis,
          conditions: context.claim.conditions,
          scope: context.claim.scope ?? null,
          validWindow: context.claim.validWindow ?? null,
          negative: context.claim.negative ?? null,
          status: context.claim.status,
          author: context.claim.author,
          targetId: context.claim.targetId ?? null,
          dimensionIds: context.claim.dimensionIds ?? [],
        });
      }
      for (const evidence of evidences)
        records.push({
          id: evidence.id,
          source: evidence.source,
          locator: evidence.locator,
          access: evidence.access,
          how: evidence.how,
          docId: evidence.docId ?? null,
          probeId: evidence.probeId ?? null,
          sourceLevel: evidence.sourceLevel ?? null,
          sourceCriterion: evidence.sourceCriterion ?? null,
          sourceTier: evidence.sourceTier ?? null,
          observedAt: evidence.observedAt ?? null,
        });
      for (const probe of probes) records.push(publicProbeRecord(probe));
      for (const item of items) records.push(item);
      for (const doc of docs)
        records.push({
          docId: doc.doc_id,
          urlKey: doc.url_key,
          finalUrl: doc.final_url,
          pageType: doc.page_type,
          title: doc.title,
          bodyHash: doc.body_hash,
          toc: doc.toc,
          chain: doc.chain,
        });
      return { values: [], records, recordField: field, kinds: [] };
    }
    default:
      bindingFailure(`${pathBase}.from`, `不支持的绑定来源 ${String(from)}。`);
  }
  return { values, kinds: [] };
}

async function loadClaimConflict(
  client: Client,
  account: string,
  runId: string,
  claim: Claim,
): Promise<{ conflict: boolean; refs: string[] }> {
  const rows = (
    await client.query(
      `select * from swarm_review
        where account_id=$1 and run_id=$2 and claim_id=$3 and claim_version=$4
          and kind='refute'
        order by created_at asc, id asc`,
      [account, runId, claim.id, claim.version],
    )
  ).rows as Array<Record<string, any>>;
  const latest = rows.at(-1);
  if (!latest) return { conflict: false, refs: [] };
  if (String(latest.verdict ?? "") !== "upheld") return { conflict: false, refs: [] };
  const conflictRaw = latest.conflict_refs;
  let conflictRefs: string[] = [];
  if (Array.isArray(conflictRaw)) conflictRefs = conflictRaw.map(String);
  else if (typeof conflictRaw === "string") {
    try {
      const parsed = JSON.parse(conflictRaw);
      if (Array.isArray(parsed)) conflictRefs = parsed.map(String);
    } catch {
      conflictRefs = [];
    }
  }
  const reviewEvidence = Array.isArray(latest.evidence_ids)
    ? latest.evidence_ids.map(String)
    : [];
  const refs = [
    ...new Set([...conflictRefs, ...reviewEvidence, ...(claim.evidenceIds ?? [])]),
  ];
  const bothSides =
    conflictRefs.length >= 2 ||
    ((claim.evidenceIds?.length ?? 0) > 0 &&
      reviewEvidence.some((id: string) => !(claim.evidenceIds ?? []).includes(id)));
  if (!bothSides && claim.status !== "disputed") return { conflict: false, refs: [] };
  return { conflict: bothSides, refs: bothSides ? refs : [] };
}

function collectDraftItems(
  contract: SwarmContract,
  evidenceRows: Array<Record<string, any>>,
  probeRows: ProbeDbRow[],
  docRows: Array<Record<string, any>>,
  runId: string,
  version: number,
): EvidencePackItem[] {
  const probeById = new Map(probeRows.map((probe) => [probe.id, probe]));
  const docById = new Map(docRows.map((doc) => [String(doc.doc_id), doc]));
  const reqById = new Map((contract.assetRequirements ?? []).map((req) => [req.id, req]));
  const items: EvidencePackItem[] = [];
  const add = (spec: Omit<EvidencePackItem, "itemId" | "downloadUrl">) => {
    const itemId = evidenceItemId({
      runId,
      targetId: spec.targetId,
      requirementId: spec.requirementId,
      evidenceId: spec.evidenceId,
      docId: spec.docId,
      probeId: spec.probeId,
      kind: spec.kind,
      sha256: spec.sha256,
    });
    items.push({
      ...spec,
      itemId,
      downloadUrl: `/v1/swarm/runs/${runId}/evidence-packs/${version}/items/${itemId}`,
    });
  };
  const docIdsAdded = new Set<string>();
  const addDoc = (docId: string) => {
    if (docIdsAdded.has(docId)) return;
    const doc = docById.get(docId);
    if (!doc) return;
    docIdsAdded.add(docId);
    const sha = String(doc.body_hash ?? "");
    if (!/^[0-9a-f]{64}$/i.test(sha)) return;
    add({
      kind: "document",
      evidenceId: null,
      docId,
      probeId: null,
      targetId: null,
      requirementId: null,
      sha256: sha,
      mime: "text/markdown",
      bytes: 0,
      sourceUrl: typeof doc.url_key === "string" ? doc.url_key : null,
      finalUrl: typeof doc.final_url === "string" ? doc.final_url : null,
      fetchedAt: new Date(doc.observed_at ?? Date.now()).toISOString(),
      measurements: { passed: true, kind: "document", docId },
    });
  };
  for (const row of evidenceRows) {
    const probeId = row.probe_id ? String(row.probe_id) : null;
    const probe = probeId ? probeById.get(probeId) : undefined;
    const evidenceId = String(row.id);
    const docId =
      (row.doc_id ? String(row.doc_id) : null) ??
      (probe ? String(probe.measurements.observed?.docId ?? probe.measurements.docId ?? "") || null : null);
    if (docId) addDoc(docId);
    if (probe) {
      const files = asRecord(probe.measurements.files);
      const primary = asRecord(files.primary);
      const requirement = reqById.get(probe.requirementId);
      const probeKind = String(probe.measurements.kind ?? "");
      const kindCandidate =
        requirement?.kind ??
        (["direct_pdf", "git_repo", "captioned_video", "high_res_image", "geo_point", "readable_webpage"].includes(
          probeKind,
        )
          ? (probeKind as EvidencePackItem["kind"])
          : "receipt");
      if (
        probe.passed &&
        kindCandidate !== "receipt" &&
        typeof primary.hash === "string" &&
        /^[0-9a-f]{64}$/i.test(primary.hash) &&
        typeof primary.bytes === "number"
      ) {
        add({
          kind: kindCandidate,
          evidenceId,
          docId,
          probeId: probe.id,
          targetId: probe.targetKey === "__global__" ? null : probe.targetKey,
          requirementId: probe.requirementId === "global" ? null : probe.requirementId,
          ...(requirement?.tag ? { tag: requirement.tag } : {}),
          sha256: primary.hash,
          mime: String(primary.mimeType ?? "application/octet-stream"),
          bytes: primary.bytes,
          sourceUrl:
            (typeof probe.measurements.sourceUrl === "string" && probe.measurements.sourceUrl) ||
            (typeof probe.measurements.url === "string" && probe.measurements.url) ||
            (typeof probe.measurements.finalUrl === "string" && probe.measurements.finalUrl) ||
            null,
          finalUrl:
            (typeof probe.measurements.finalUrl === "string" && probe.measurements.finalUrl) ||
            (typeof probe.measurements.url === "string" && probe.measurements.url) ||
            null,
          ...(typeof probe.measurements.landingUrl === "string" && probe.measurements.landingUrl
            ? { landingUrl: probe.measurements.landingUrl }
            : {}),
          fetchedAt: probe.observedAt,
          measurements: { passed: true, kind: kindCandidate },
        });
        continue;
      }
    }
    add({
      kind: "receipt",
      evidenceId,
      docId,
      probeId,
      targetId: probe && probe.targetKey !== "__global__" ? probe.targetKey : null,
      requirementId: probe && probe.requirementId !== "global" ? probe.requirementId : null,
      sha256: sha256Text(`${evidenceId}:receipt`),
      mime: "application/json",
      bytes: 2,
      sourceUrl: null,
      finalUrl: null,
      fetchedAt: probe?.observedAt ?? new Date().toISOString(),
      measurements: { passed: probe?.passed ?? false, kind: "receipt", reasonCode: probe?.reason ?? null },
    });
  }
  return items;
}

type PreparedBinding = {
  index: number;
  pointer: string;
  segments: string[];
  binding: DraftBinding;
  context: BuildCredentialContext;
  status: Binding["status"];
  evidenceIds: string[];
  probeIds: string[];
  valid: boolean;
};

function stripBinding(binding: DraftBinding): DraftBinding {
  return {
    pointer: binding.pointer,
    targetId: binding.targetId,
    ...(binding.claimId !== undefined ? { claimId: binding.claimId } : {}),
    ...(binding.claimVersion !== undefined ? { claimVersion: binding.claimVersion } : {}),
    ...(binding.evidenceIds !== undefined ? { evidenceIds: binding.evidenceIds } : {}),
    ...(binding.probeIds !== undefined ? { probeIds: binding.probeIds } : {}),
    from: binding.from,
    ...(binding.field !== undefined ? { field: binding.field } : {}),
  };
}

function validateBindingDraftShape(
  raw: unknown,
  index: number,
): DraftBinding {
  if (!isPlainObject(raw)) bindingFailure(`bindings[${index}]`, "绑定必须是对象。");
  const pathBase = `bindings[${index}]`;
  const pointer = raw.pointer;
  if (typeof pointer !== "string") bindingFailure(`${pathBase}.pointer`, "pointer 必须是字符串。");
  const from = raw.from;
  const allowedFrom = [
    "claim.text",
    "evidence.quote",
    "record",
    "sourceUrl",
    "finalUrl",
    "landingUrl",
    "wgs84",
    "assetId",
    "evidenceId",
    "probeId",
    "poiId",
    "measurement",
  ];
  if (typeof from !== "string" || !allowedFrom.includes(from))
    bindingFailure(`${pathBase}.from`, "from 不在允许列表。");
  const field = raw.field;
  if (field !== undefined && (typeof field !== "string" || !field.trim()))
    bindingFailure(`${pathBase}.field`, "field 必须是非空字符串。");
  if (from === "measurement" && (typeof field !== "string" || !field.trim()))
    bindingFailure(`${pathBase}.field`, "measurement 绑定必须给 field。");
  const targetIdRaw = raw.targetId !== undefined ? raw.targetId : raw.target_id;
  const targetId =
    targetIdRaw === undefined || targetIdRaw === null
      ? null
      : typeof targetIdRaw === "string"
        ? targetIdRaw
        : bindingFailure(`${pathBase}.targetId`, "targetId 必须是字符串或 null。");
  const claimIdRaw = raw.claimId !== undefined ? raw.claimId : raw.claim_id;
  const claimVersionRaw = raw.claimVersion !== undefined ? raw.claimVersion : raw.claim_version;
  const claimId =
    claimIdRaw === undefined || claimIdRaw === null
      ? undefined
      : typeof claimIdRaw === "string" && claimIdRaw.trim()
        ? claimIdRaw
        : bindingFailure(`${pathBase}.claimId`, "claimId 必须是非空字符串。");
  let claimVersion: number | undefined;
  if (claimVersionRaw !== undefined && claimVersionRaw !== null) {
    const numeric = Number(claimVersionRaw);
    if (!Number.isSafeInteger(numeric) || numeric < 1)
      bindingFailure(`${pathBase}.claimVersion`, "claimVersion 必须是正整数。");
    claimVersion = numeric;
  }
  if ((claimId === undefined) !== (claimVersion === undefined))
    bindingFailure(
      `${pathBase}.${claimId === undefined ? "claimId" : "claimVersion"}`,
      "claimId 与 claimVersion 必须成对出现。",
    );
  const readIdList = (value: unknown, key: string): string[] | undefined => {
    if (value === undefined || value === null) return undefined;
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim()))
      bindingFailure(`${pathBase}.${key}`, `${key} 必须是非空字符串数组。`);
    return [...new Set(value.map(String))];
  };
  const evidenceIds = readIdList(
    raw.evidenceIds !== undefined ? raw.evidenceIds : raw.evidence_ids,
    "evidenceIds",
  );
  const probeIds = readIdList(
    raw.probeIds !== undefined ? raw.probeIds : raw.probe_ids,
    "probeIds",
  );
  return {
    pointer,
    targetId,
    ...(claimId !== undefined ? { claimId } : {}),
    ...(claimVersion !== undefined ? { claimVersion } : {}),
    ...(evidenceIds !== undefined ? { evidenceIds } : {}),
    ...(probeIds !== undefined ? { probeIds } : {}),
    from: from as DraftBinding["from"],
    ...(field !== undefined ? { field: String(field) } : {}),
  };
}

export async function buildContractResult(
  client: Client,
  cut: Cut,
  version: number,
  contract: SwarmContract,
  draftRaw: unknown,
  matrix: GapMatrix,
  items: EvidencePackItem[],
  options: { lenient?: boolean } = {},
): Promise<ContractResult> {
  const lenient = options.lenient === true;
  const reportRef = `/v1/swarm/runs/${cut.runId}/report?version=${version}`;
  const evidencePackRef = `/v1/swarm/runs/${cut.runId}/evidence-packs/${version}`;
  const baseGaps = (): Cell[] =>
    matrix.cells
      .filter((cell) => cell.state !== "met")
      .map((cell) => ({
        ...cell,
        assets: cell.assets.map((entry) => ({ ...entry })),
        reasons: [...cell.reasons],
      }));
  if (draftRaw === null || draftRaw === undefined) {
    return {
      runId: cut.runId,
      version,
      reportRef,
      evidencePackRef,
      data: null,
      gaps: baseGaps(),
      schemaErrors: ["/ draft missing"],
      bindings: [],
    };
  }
  if (!isPlainObject(draftRaw)) bindingFailure("draft", "交付草稿必须是对象。");
  const draft = draftRaw as Record<string, unknown>;
  if (!hasOwn(draft, "data")) bindingFailure("data", "交付草稿缺少 data。");
  const data = structuredClone(draft.data) as SwarmJson;
  const rawBindings = draft.bindings === undefined ? [] : draft.bindings;
  if (!Array.isArray(rawBindings)) bindingFailure("bindings", "bindings 必须是数组。");
  const schemaRoot = contract.deliverySchema as Record<string, any>;
  const damaged: Array<{ targetId: string | null; dimensionId: string | null; pointer: string }> = [];
  const validPointerMap: Array<{ segments: string[]; binding: PreparedBinding }> = [];
  const seenPointers = new Set<string>();
  const prepared: PreparedBinding[] = [];

  for (let index = 0; index < rawBindings.length; index += 1) {
    let binding: DraftBinding;
    let pathSegments: string[];
    let expanded: string[][];
    try {
      binding = validateBindingDraftShape(rawBindings[index], index);
      pathSegments = parseJsonPointer(binding.pointer, `bindings[${index}].pointer`);
      expanded = expandBindingPointers(data, pathSegments, `bindings[${index}].pointer`);
    } catch (error) {
      if (!lenient) throw error;
      continue;
    }
    for (const branch of expanded) {
      const pointer = pointerOf(branch);
      if (seenPointers.has(pointer)) {
        if (!lenient) bindingFailure(`bindings[${index}].pointer`, "绑定 pointer 重复或展开后重叠。");
        continue;
      }
      // 互相覆盖：宽松模式下自动跳过重叠的重复绑定，不整批报错。
      let overlaps = false;
      for (const existing of validPointerMap) {
        const min = Math.min(existing.segments.length, branch.length);
        if (
          existing.segments.slice(0, min).every((seg, i) => seg === branch[i]) &&
          min > 0
        ) {
          overlaps = true;
          break;
        }
      }
      if (overlaps) {
        if (!lenient) bindingFailure(`bindings[${index}].pointer`, "绑定 pointer 互相覆盖。");
        continue;
      }
      seenPointers.add(pointer);
      const expandedBinding: DraftBinding = { ...binding, pointer };
      const pathBase = `bindings[${index}]`;
      let context: BuildCredentialContext;
      let bindingDegraded = false;
      try {
        context = await loadCredentialContext(client, cut, contract, expandedBinding, items, pathBase);
        const targetCheck = validateBindingTargetAndCredentials(
          contract,
          expandedBinding,
          context,
          pathBase,
          lenient,
        );
        bindingDegraded = targetCheck.degraded;
      } catch (error) {
        if (!lenient) throw error;
        if (!(error instanceof ApiFailure)) throw error;
        // 冻结时绑定失效：记录受损但保留合理候选数据（真实伪值由 walkSemantics 独立清理）。
        const pointerTarget = binding.targetId ?? null;
        damaged.push({
          targetId: pointerTarget,
          dimensionId: null,
          pointer,
        });
        continue;
      }
      if (context.claim) {
        const conflict = await loadClaimConflict(client, cut.account, cut.runId, context.claim);
        (context.claim as unknown as { __conflict?: { conflict: boolean; refs: string[] } }).__conflict =
          conflict;
      }
      const conflictInfo = bindingConflictRefs(context.claim, context);
      let status: Binding["status"] = "insufficient_evidence";
      let outputEvidenceIds = [...new Set(context.evidenceIds)];
      let outputProbeIds = [...new Set(context.probeIds)];
      if (context.claim) {
        if (conflictInfo.conflict) {
          status = "conflicting";
          outputEvidenceIds = [
            ...new Set([...outputEvidenceIds, ...conflictInfo.refs.filter((ref) => typeof ref === "string" && ref)]),
          ];
        } else if (context.claim.status === "falsified" || bindingDegraded) {
          status = "insufficient_evidence";
        } else {
          const gate = await evaluateClaimGate(client, {
            account: cut.account,
            runId: cut.runId,
            claim: context.claim,
            strict: true,
          });
          status = gate.passed
            ? "verified"
            : context.claim.status === "disputed"
              ? "conflicting"
              : "insufficient_evidence";
        }
      }
      // 解析绑定来源并比对值：
      // - 概括性研究文本与 record 记录级溯源允许经过概括的表述（其中的 URL/坐标/资产 ID 由 walkSemantics 独立严检）；
      // - 精确硬值（wgs84 / measurement / URL / 资产 ID）严格比对并真正置 valueOk=false！
      let valueOk = true;
      let valueError: string | null = null;
      const strictExactFrom = new Set([
        "wgs84",
        "measurement",
        "sourceUrl",
        "finalUrl",
        "landingUrl",
        "assetId",
        "evidenceId",
        "probeId",
        "poiId",
      ]);
      try {
        const pathBase = `bindings[${index}]`;
        const resolved = resolveBindingValues(contract, expandedBinding, context, pathBase);
        const dataValue = readPointerValue(data, branch);
        const sourceCount = bindingSourceCount(context);
        if (expandedBinding.from === "record") {
          if (sourceCount === 0) {
            valueOk = false;
            valueError = "record 绑定缺少任何真实来源凭证。";
          }
        } else if (strictExactFrom.has(expandedBinding.from)) {
          if (dataValue === null) {
            if (sourceCount !== 1) {
              valueOk = false;
              valueError = "多个来源时不能用 null 占位投影。";
            }
          } else if (resolved.values.length === 0) {
            valueOk = false;
            valueError = "凭证没有可投影的来源值。";
          } else if (!resolved.values.some((value) => deepEqual(dataValue, value))) {
            valueOk = false;
            valueError =
              expandedBinding.from === "wgs84" || expandedBinding.from === "measurement"
                ? "绑定值与凭证测量不严格相等。"
                : "绑定值与凭证来源不相等。";
          }
        } else {
          // claim.text / evidence.quote：允许经过概括的研究文本，只要求绑定确实存在来源凭证。
          if (sourceCount === 0) {
            valueOk = false;
            valueError = "文本绑定缺少来源凭证。";
          }
        }
      } catch (error) {
        if (!lenient) throw error;
        valueOk = false;
        valueError = (error as Error)?.message ?? String(error);
      }
      if (!valueOk) {
        if (!lenient) bindingFailure(`bindings[${index}]`, valueError ?? "绑定校验失败。");
        damaged.push({
          targetId: expandedBinding.targetId,
          dimensionId:
            context.probes
              .map((probe) =>
                (contract.assetRequirements ?? []).find((req) => req.id === probe.requirementId)
                  ?.dimensionId,
              )
              .find(Boolean) ?? null,
          pointer,
        });
        if (strictExactFrom.has(expandedBinding.from)) {
          repairInvalidPointer(data, schemaRoot, branch);
        }
        continue;
      }
      const preparedBinding: PreparedBinding = {
        index,
        pointer,
        segments: branch,
        binding: stripBinding(expandedBinding),
        context,
        status,
        evidenceIds: outputEvidenceIds,
        probeIds: outputProbeIds,
        valid: true,
      };
      prepared.push(preparedBinding);
      validPointerMap.push({ segments: branch, binding: preparedBinding });
    }
  }

  // 事实叶子必须有绑定；控制字段/枚举/ null 除外。
  const forbidden: string[] = [];
  const walkLeaves = (
    value: unknown,
    segments: string[],
    inheritedKey: string,
  ): void => {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1)
        walkLeaves(value[index], [...segments, String(index)], inheritedKey);
      return;
    }
    if (isPlainObject(value)) {
      for (const [key, entry] of Object.entries(value)) {
        if (DANGEROUS_KEYS.has(key)) {
          forbidden.push(pointerOf([...segments, key]));
          continue;
        }
        walkLeaves(entry, [...segments, key], key);
      }
      return;
    }
    const pointer = pointerOf(segments);
    if (value === null || value === undefined) return;
    const key = segments.at(-1) ?? inheritedKey;
    const schema = schemaAtPath(schemaRoot, segments);
    if (schema) {
      if (Array.isArray(schema.enum) && schema.enum.some((entry) => deepEqual(entry, value)))
        return;
      if (hasOwn(schema, "const") && deepEqual(schema.const, value)) return;
    }
    if (isControlKey(key, value, contract)) return;
    if (validPointerMap.some((entry) => entry.segments.every((seg, i) => segments[i] === seg)))
      return;
    forbidden.push(pointer);
  };
  walkLeaves(data, [], "");

  // 逐层检查 URL（含正文链接）、坐标对与资产标识，即使已有 record 绑定。
  const credentialUrls = new Set<string>();
  const credentialCoords: Array<[number, number]> = [];
  const credentialIds = {
    assetId: new Set<string>(),
    evidenceId: new Set<string>(),
    probeId: new Set<string>(),
    itemId: new Set<string>(),
  };
  for (const preparedBinding of prepared) {
    const context = preparedBinding.context;
    for (const evidence of context.evidences) credentialIds.evidenceId.add(evidence.id);
    for (const probe of context.probes) credentialIds.probeId.add(probe.id);
    for (const item of context.items) {
      credentialIds.itemId.add(item.itemId);
      credentialIds.assetId.add(item.itemId);
      for (const candidate of [item.sourceUrl, item.finalUrl, item.landingUrl]) {
        const raw = typeof candidate === "string" ? candidate : "";
        for (const url of matchedUrls(raw)) credentialUrls.add(url);
      }
      if (isCoordinatePair(item.measurements?.wgs84))
        credentialCoords.push(item.measurements.wgs84 as [number, number]);
    }
    for (const probe of context.probes) {
      const m = probe.measurements;
      for (const key of ["sourceUrl", "url", "finalUrl", "landingUrl", "pageUrl", "htmlUrl", "repoUrl"]) {
        const value = m[key];
        if (typeof value === "string")
          for (const url of matchedUrls(value)) credentialUrls.add(url);
      }
      if (typeof m.canonicalRepo === "string" && /^[^/\s]+\/[^/\s]+$/.test(m.canonicalRepo.trim())) {
        credentialUrls.add(tryNormalizeUrlValue(`https://github.com/${m.canonicalRepo.trim()}`));
      }
      if (isCoordinatePair(m.wgs84)) credentialCoords.push(m.wgs84 as [number, number]);
      if (isCoordinatePair(m.rawCoords)) credentialCoords.push(m.rawCoords as [number, number]);
      credentialIds.itemId.add(probe.id); // 不用于 itemId 校验，仅避免未使用警告
    }
    for (const doc of context.docs) {
      if (typeof doc.doc_id === "string" && doc.doc_id.trim()) {
        credentialIds.itemId.add(doc.doc_id.trim());
      }
      for (const key of ["url_key", "final_url"]) {
        const raw = doc[key];
        if (typeof raw === "string")
          for (const url of matchedUrls(raw)) credentialUrls.add(url);
      }
      const candidatesRaw = doc.candidates;
      let candidates: unknown = candidatesRaw;
      if (typeof candidatesRaw === "string") {
        try {
          candidates = JSON.parse(candidatesRaw);
        } catch {
          candidates = [];
        }
      }
      if (Array.isArray(candidates)) {
        for (const candidate of candidates) {
          if (typeof candidate === "string")
            for (const url of matchedUrls(candidate)) credentialUrls.add(url);
          else if (isPlainObject(candidate) && typeof candidate.url === "string")
            credentialUrls.add(tryNormalizeUrlValue(candidate.url));
        }
      }
      const chainRaw = doc.chain;
      let chain: unknown = chainRaw;
      if (typeof chainRaw === "string") {
        try {
          chain = JSON.parse(chainRaw);
        } catch {
          chain = [];
        }
      }
      if (Array.isArray(chain)) {
        for (const hop of chain) {
          if (isPlainObject(hop) && typeof hop.url === "string")
            credentialUrls.add(tryNormalizeUrlValue(hop.url));
          if (
            isPlainObject(hop) &&
            typeof hop.location === "string" &&
            typeof hop.url === "string"
          ) {
            try {
              credentialUrls.add(tryNormalizeUrlValue(new URL(hop.location, hop.url).href));
            } catch {
              // ignore
            }
          }
        }
      }
    }
  }
  // 本次运行宿主实际抓取并落盘到 swarm_document 的页面均属一手观测凭证；避免收尾抽取器
  // 引用已抓到的名校课程页/代码仓却因未建 swarm_claim 而被误判为「无凭证 URL」。
  const runDocs = (
    await client.query(
      `select url_key, final_url from swarm_document where account_id=$1 and run_id=$2 limit 200`,
      [cut.account, cut.runId],
    )
  ).rows as Array<{ url_key?: string; final_url?: string }>;
  for (const doc of runDocs) {
    for (const raw of [doc.url_key, doc.final_url]) {
      if (typeof raw === "string") for (const url of matchedUrls(raw)) credentialUrls.add(url);
    }
  }
  // 本次运行通过宿主机真探针（passed=true）的地理坐标与资产 URL 同样属于本轮一手观测凭证，
  // 避免记录绑定了同目标其他探针或主结论时，合法探针坐标被误判为无凭证。
  const runPassedProbes = (
    await client.query(
      `select id, measurements from swarm_probe
        where account_id=$1 and run_id=$2 and passed=true limit 200`,
      [cut.account, cut.runId],
    )
  ).rows as Array<{ id?: string; measurements?: unknown }>;
  for (const rp of runPassedProbes) {
    if (typeof rp.id === "string" && rp.id.trim()) credentialIds.probeId.add(rp.id.trim());
    const m = parseJsonObj(rp.measurements);
    if (isCoordinatePair(m.wgs84)) credentialCoords.push(m.wgs84 as [number, number]);
    if (isCoordinatePair(m.rawCoords)) credentialCoords.push(m.rawCoords as [number, number]);
    for (const key of ["url", "sourceUrl", "finalUrl", "landingUrl", "pageUrl", "htmlUrl", "repoUrl"]) {
      const raw = m[key];
      if (typeof raw === "string") for (const url of matchedUrls(raw)) credentialUrls.add(url);
    }
    if (typeof m.canonicalRepo === "string" && /^[^/\s]+\/[^/\s]+$/.test(m.canonicalRepo.trim())) {
      credentialUrls.add(tryNormalizeUrlValue(`https://github.com/${m.canonicalRepo.trim()}`));
    }
  }
  // 仅在非宽松草稿校验且有显式禁用键时拦截；宽松冻结改为记录级溯源，不再因普通描述叶子未单独绑定而删数据。
  for (const forbiddenPointer of forbidden) {
    const segs = parsePointerSegmentsUnsafe(forbiddenPointer);
    const isDangerous = segs.some((seg) => DANGEROUS_KEYS.has(seg));
    if (isDangerous) {
      if (!lenient) bindingFailure(forbiddenPointer, "包含非法对象键。");
      repairInvalidPointer(data, schemaRoot, segs);
      damaged.push({ targetId: null, dimensionId: null, pointer: forbiddenPointer });
      continue;
    }
    if (!lenient) {
      // 草稿模式放宽为记录级：若同对象已有任一字段绑定或祖先有绑定，不因未绑每个文本叶子报错。
      const parentHasBinding =
        segs.length >= 2 &&
        validPointerMap.some(
          (entry) =>
            entry.segments.length >= segs.length - 1 &&
            segs.slice(0, segs.length - 1).every((seg, i) => entry.segments[i] === seg),
        );
      if (!parentHasBinding && validPointerMap.length === 0) {
        bindingFailure(forbiddenPointer, "事实记录必须有同源绑定。");
      }
    }
  }
  const allCredentialAssetIds = new Set<string>([
    ...credentialIds.assetId,
    ...credentialIds.evidenceId,
    ...credentialIds.probeId,
    ...credentialIds.itemId,
  ]);
  const semanticViolations: Array<{ pointer: string; message: string }> = [];
  const walkSemantics = (value: unknown, segments: string[]): void => {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1)
        walkSemantics(value[index], [...segments, String(index)]);
      return;
    }
    if (isPlainObject(value)) {
      for (const [key, entry] of Object.entries(value)) {
        const next = [...segments, key];
        if (key === "coordinates" || key === "wgs84" || key === "at") {
          if (isCoordinatePair(entry)) {
            if (!credentialCoords.some((pair) => deepEqual(pair, entry)))
              semanticViolations.push({ pointer: pointerOf(next), message: "坐标对没有对应宿主凭证。" });
          }
        }
        if (
          ["assetId", "evidenceId", "probeId", "itemId"].includes(key) &&
          typeof entry === "string" &&
          entry.length > 0
        ) {
          if (!allCredentialAssetIds.has(entry))
            semanticViolations.push({ pointer: pointerOf(next), message: "资产标识没有对应凭证。" });
        }
        walkSemantics(entry, next);
      }
      return;
    }
    if (typeof value === "string") {
      for (const normalized of matchedUrls(value)) {
        if (!credentialUrls.has(normalized))
          semanticViolations.push({ pointer: pointerOf(segments), message: "URL 没有对应凭证来源。" });
      }
    }
  };
  walkSemantics(data, []);
  // 局部剔除损坏数组记录的辅助：优先在最内层数组（如 /places/0/media/3）精准剔除坏子项，
  // 避免一条坏子媒体把整条父记录（/places/0）连锅端导致 minItems 失败；同步重排对应指针。
  const pruneBadArrayElements = (
    targetData: SwarmJson,
    badPointers: string[],
  ): boolean => {
    if (!isPlainObject(targetData)) return false;
    // key = pointerOf(arrayParentSegments), value = { parentSegs, indices }
    const toRemoveByArray = new Map<string, { parentSegs: string[]; indices: Set<number> }>();
    for (const ptr of badPointers) {
      const segs = parsePointerSegmentsUnsafe(ptr);
      let deepestParentSegs: string[] | null = null;
      let deepestIdx = -1;
      for (let i = 1; i < segs.length; i += 1) {
        if (!/^(?:0|[1-9]\d*)$/.test(segs[i]!)) continue;
        const parentSegs = segs.slice(0, i);
        const container = readPointerValue(targetData, parentSegs);
        const idx = Number(segs[i]);
        if (Array.isArray(container) && idx >= 0 && idx < container.length) {
          deepestParentSegs = parentSegs;
          deepestIdx = idx;
        }
      }
      if (deepestParentSegs && deepestIdx >= 0) {
        const key = pointerOf(deepestParentSegs);
        let bucket = toRemoveByArray.get(key);
        if (!bucket) {
          bucket = { parentSegs: deepestParentSegs, indices: new Set() };
          toRemoveByArray.set(key, bucket);
        }
        bucket.indices.add(deepestIdx);
      }
    }
    if (!toRemoveByArray.size) return false;
    // 先剪最深层的数组，避免外层重排打乱内层路径。
    const sortedBuckets = [...toRemoveByArray.values()].sort(
      (a, b) => b.parentSegs.length - a.parentSegs.length,
    );
    let prunedAny = false;
    for (const { parentSegs, indices: removed } of sortedBuckets) {
      const arr = readPointerValue(targetData, parentSegs);
      if (!Array.isArray(arr)) continue;
      const oldToNew = new Map<number, number>();
      const nextArr: SwarmJson[] = [];
      for (let i = 0; i < arr.length; i += 1) {
        if (removed.has(i)) {
          prunedAny = true;
          continue;
        }
        oldToNew.set(i, nextArr.length);
        nextArr.push(arr[i]);
      }
      const ownerSegs = parentSegs.slice(0, -1);
      const lastKey = parentSegs.at(-1)!;
      const owner = ownerSegs.length ? readPointerValue(targetData, ownerSegs) : targetData;
      if (isPlainObject(owner)) {
        owner[lastKey] = nextArr;
      } else if (Array.isArray(owner) && /^(?:0|[1-9]\d*)$/.test(lastKey)) {
        owner[Number(lastKey)] = nextArr;
      } else {
        continue;
      }
      const depth = parentSegs.length;
      for (let p = prepared.length - 1; p >= 0; p -= 1) {
        const entry = prepared[p]!;
        if (
          entry.segments.length > depth &&
          parentSegs.every((seg, idx) => entry.segments[idx] === seg) &&
          /^(?:0|[1-9]\d*)$/.test(entry.segments[depth]!)
        ) {
          const oldIdx = Number(entry.segments[depth]);
          const mapped = oldToNew.get(oldIdx);
          if (mapped === undefined) {
            prepared.splice(p, 1);
          } else if (mapped !== oldIdx) {
            const nextSegs = [...entry.segments];
            nextSegs[depth] = String(mapped);
            entry.segments = nextSegs;
            entry.pointer = pointerOf(nextSegs);
            entry.binding = { ...entry.binding, pointer: entry.pointer };
          }
        }
      }
    }
    return prunedAny;
  };

  const unrepairablePointers: string[] = [];
  for (const violation of semanticViolations) {
    if (!lenient) bindingFailure(violation.pointer || "/", violation.message);
    const repaired = repairInvalidPointer(
      data,
      schemaRoot,
      parsePointerSegmentsUnsafe(violation.pointer),
    );
    if (!repaired) unrepairablePointers.push(violation.pointer || "/");
    damaged.push({
      targetId: null,
      dimensionId: null,
      pointer: violation.pointer || "/",
    });
  }
  let unrepairableSemanticViolation = false;
  if (unrepairablePointers.length) {
    const pruned = pruneBadArrayElements(data, unrepairablePointers);
    if (!pruned) {
      unrepairableSemanticViolation = true;
    } else {
      // 剔除坏记录后再复查一次语义，确保残留记录中无伪值。
      const remainingViolations: Array<{ pointer: string; message: string }> = [];
      const recheck = (value: unknown, segments: string[]): void => {
        if (Array.isArray(value)) {
          for (let i = 0; i < value.length; i += 1) recheck(value[i], [...segments, String(i)]);
          return;
        }
        if (isPlainObject(value)) {
          for (const [k, v] of Object.entries(value)) {
            const next = [...segments, k];
            if ((k === "coordinates" || k === "wgs84" || k === "at") && isCoordinatePair(v)) {
              if (!credentialCoords.some((pair) => deepEqual(pair, v)))
                remainingViolations.push({ pointer: pointerOf(next), message: "坐标对没有对应宿主凭证。" });
            }
            if (["assetId", "evidenceId", "probeId", "itemId"].includes(k) && typeof v === "string" && v) {
              if (!allCredentialAssetIds.has(v))
                remainingViolations.push({ pointer: pointerOf(next), message: "资产标识没有对应凭证。" });
            }
            recheck(v, next);
          }
          return;
        }
        if (typeof value === "string") {
          for (const normalized of matchedUrls(value)) {
            if (!credentialUrls.has(normalized))
              remainingViolations.push({ pointer: pointerOf(segments), message: "URL 没有对应凭证来源。" });
          }
        }
      };
      recheck(data, []);
      if (remainingViolations.length) unrepairableSemanticViolation = true;
    }
  }

  // schema 编译校验（宽松模式下若仅个别数组记录违反 schema，局部剔除坏记录后重验，保留其余合法记录）。
  let schemaErrors: string[] = [];
  let finalData: SwarmJson | null = data;
  if (unrepairableSemanticViolation) {
    schemaErrors = [
      ...new Set(
        semanticViolations.map((v) => `${v.pointer || "/"} ${v.message}`),
      ),
    ].sort();
    finalData = null;
  } else {
    try {
      const validate = validateDeliverySchema(contract.deliverySchema);
      let ok = validate(finalData);
      if (!ok && lenient && finalData && isPlainObject(finalData)) {
        const errPtrs = (validate.errors ?? [])
          .map((e) => String(e.instancePath ?? ""))
          .filter(Boolean);
        let repairedAny = false;
        for (const errPtr of errPtrs) {
          if (repairInvalidPointer(finalData, schemaRoot, parsePointerSegmentsUnsafe(errPtr))) {
            repairedAny = true;
          }
        }
        if (repairedAny) ok = validate(finalData);
        if (!ok) {
          const remainingErrPtrs = (validate.errors ?? [])
            .map((e) => String(e.instancePath ?? ""))
            .filter(Boolean);
          if (pruneBadArrayElements(finalData, remainingErrPtrs)) {
            ok = validate(finalData);
          }
        }
      }
      if (!ok) {
        const errors = (validate.errors ?? []).map(formatAjvError);
        schemaErrors = [...new Set(errors)].sort();
        finalData = null;
      }
    } catch (error) {
      schemaErrors = [`/ deliverySchema ${String((error as Error)?.message ?? error)}`];
      finalData = null;
    }
  }
  const bindings: Binding[] = prepared.map((entry) => ({
    pointer: entry.pointer,
    targetId: entry.binding.targetId,
    ...(entry.binding.claimId ? { claimId: entry.binding.claimId } : {}),
    ...(entry.binding.claimVersion !== undefined
      ? { claimVersion: entry.binding.claimVersion }
      : {}),
    status: entry.status,
    evidenceIds: entry.evidenceIds,
    probeIds: entry.probeIds,
  }));
  const gapByKey = new Map<string, Cell>();
  for (const gap of baseGaps()) {
    gapByKey.set(`${gap.targetId ?? "__global__"}:${gap.dimensionId}`, gap);
  }
  for (const damage of damaged) {
    // 找到匹配单元格；受损的 met 格追加副本，非 met 格附带字段路径。
    // 同一单元格最多保留 5 条明细指针，避免数组级大表产生上千条重复 binding 噪音。
    const matchingCells = matrix.cells.filter(
      (cell) =>
        (damage.targetId === null || cell.targetId === damage.targetId) &&
        (damage.dimensionId === null || cell.dimensionId === damage.dimensionId),
    );
    const targets = matchingCells.length ? matchingCells : matrix.cells.filter((cell) => cell.state === "met");
    for (const cell of targets) {
      const key = `${cell.targetId ?? "__global__"}:${cell.dimensionId}`;
      const reason = `binding:${damage.pointer}`;
      const existing = gapByKey.get(key);
      if (existing) {
        const bindingCount = existing.reasons.filter((r) => r.startsWith("binding:")).length;
        if (!existing.reasons.includes(reason)) {
          if (bindingCount < 5) {
            existing.reasons.push(reason);
          } else {
            const summaryIdx = existing.reasons.findIndex((r) => r.startsWith("binding_more:"));
            const prevMore =
              summaryIdx >= 0 ? Number(existing.reasons[summaryIdx]!.split(":")[1] ?? 0) : 0;
            const label = `binding_more:${prevMore + 1}`;
            if (summaryIdx >= 0) existing.reasons[summaryIdx] = label;
            else existing.reasons.push(label);
          }
        }
      } else {
        gapByKey.set(key, {
          ...cell,
          assets: cell.assets.map((entry) => ({ ...entry })),
          reasons: [...cell.reasons, reason],
        });
      }
    }
  }
  return {
    runId: cut.runId,
    version,
    reportRef,
    evidencePackRef,
    data: finalData,
    gaps: [...gapByKey.values()],
    schemaErrors,
    bindings,
  };
}

function parsePointerSegmentsUnsafe(pointer: string): string[] {
  if (!pointer) return [];
  if (pointer.startsWith("/")) return pointer.slice(1).split("/").map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
  return pointer.split(".").filter(Boolean);
}

function repairInvalidPointer(
  data: unknown,
  schemaRoot: Record<string, any>,
  segments: string[],
): boolean {
  if (!segments.length) return false;
  // 从坏叶子向上查找最近的可删/可置空可选对象属性（如 /targetResults/0/stopPatch/geometry/coordinates
  // -> 删除可选的 geometry，完整保留 targetResults[0]）；遇到数组边界时停止，交给 pruneBadArrayElements。
  for (let len = segments.length; len >= 1; len -= 1) {
    const cur = segments.slice(0, len);
    const parentSegments = cur.slice(0, -1);
    const last = cur.at(-1) as string;
    const parent = parentSegments.length ? readPointerValue(data, parentSegments) : data;
    if (Array.isArray(parent)) {
      const index = Number(last);
      if (Number.isSafeInteger(index) && index >= 0 && index < parent.length) {
        if (schemaAllowsNull(schemaAtPath(schemaRoot, cur))) {
          parent[index] = null;
          return true;
        }
      }
      break;
    }
    if (isPlainObject(parent) && hasOwn(parent, last)) {
      const schema = schemaAtPath(schemaRoot, cur);
      const required = schemaIsRequired(schemaRoot, cur);
      if (!required) {
        delete parent[last];
        return true;
      }
      if (schemaAllowsNull(schema)) {
        parent[last] = null;
        return true;
      }
      if (schema && (schema.type === "array" || schema.items) && Array.isArray(parent[last])) {
        parent[last] = [];
        return true;
      }
    }
  }
  return false;
}

// ── 草稿交付 / 统一结算冻结 ────────────────────────────────────────────

const TERMINAL_STATES = new Set(["done", "partial", "unresolved", "cancelled", "failed"]);
const TIMED_STATES = new Set(["running", "near_limit", "finishing"]);

function isJsonValue(value: unknown, depth = 0): boolean {
  if (depth > 60) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.length <= 10000 && value.every((entry) => isJsonValue(entry, depth + 1));
  if (isPlainObject(value)) {
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
      return false;
    return Object.values(value).every((entry) => isJsonValue(entry, depth + 1));
  }
  return false;
}

async function collectDraftItemsForRun(
  client: Client,
  account: string,
  runId: string,
  contract: SwarmContract,
  version: number,
): Promise<EvidencePackItem[]> {
  const evidenceRows = (
    await client.query(
      "select * from swarm_evidence where account_id=$1 and run_id=$2 order by id",
      [account, runId],
    )
  ).rows as Array<Record<string, any>>;
  const probeRows = (
    await client.query(
      "select * from swarm_probe where account_id=$1 and run_id=$2 order by observed_at, id",
      [account, runId],
    )
  ).rows.map((row) => readProbeDb(row as Record<string, any>));
  const docRows = (
    await client.query(
      "select * from swarm_document where account_id=$1 and run_id=$2 order by doc_id",
      [account, runId],
    )
  ).rows as Array<Record<string, any>>;
  return collectDraftItems(contract, evidenceRows, probeRows, docRows, runId, version);
}

export type DeliveryReviewIssue = {
  severity: "blocker" | "major" | "minor";
  area: string;
  detail: string;
  suggestion?: string;
};

export type DeliveryReviewRecord = {
  id: string;
  draftVersion: number;
  member: string;
  role: "critic" | "verifier";
  verdict: "revise" | "approved";
  summary: string;
  issues: DeliveryReviewIssue[];
  createdAt: string;
};

export async function deliverContractResult(
  account: string,
  runId: string,
  input: unknown,
): Promise<{
  accepted: true;
  draftVersion: number;
  schemaErrors: string[];
  criticReviewStatus?: "pending" | "approved";
  nextAction?: string;
}> {
  const rt = requireRuntime();
  return rt.database.withAccount(account, async (client) => {
    const row = (
      await client.query(
        `select run_id, dossier_id, state, phase, round, plan_version, contract,
                delivery_draft, limit_rounds, limit_minutes, active_ms, active_since,
                barrier_crossed_at, state_reason
           from swarm_run where account_id=$1 and run_id=$2 for update`,
        [account, runId],
      )
    ).rows[0] as Record<string, any> | undefined;
    if (!row) throw new ApiFailure("RUN_NOT_FOUND", 404, "找不到这次群研。");
    if (TERMINAL_STATES.has(String(row.state)))
      throw new ApiFailure("RUN_ENDED", 409, "这次群研已经结束，不能再交草稿。");
    const contract = parseJsonObj(row.contract) as SwarmContract;
    if (!contract || contract.version !== 2)
      throw new ApiFailure("CONTRACT_REQUIRED", 409, "只有 v2 契约运行可以交结构化草稿。");
    const frozen = (
      await client.query(
        "select version from swarm_delivery where account_id=$1 and run_id=$2 limit 1",
        [account, runId],
      )
    ).rows[0];
    if (frozen) throw new ApiFailure("DELIVERY_FROZEN", 409, "交付已经冻结，不再受理草稿。");
    if (!isPlainObject(input))
      bindingFailure("data", "research_deliver 需要 {data, bindings} 对象。");
    if (!hasOwn(input, "data")) bindingFailure("data", "缺少 data。");
    if (!isJsonValue(input.data)) bindingFailure("data", "data 必须是合法 JSON 值。");
    if (input.bindings !== undefined && !Array.isArray(input.bindings))
      bindingFailure("bindings", "bindings 必须是数组。");
    if (input.bindings !== undefined && !isJsonValue(input.bindings))
      bindingFailure("bindings", "bindings 必须是合法 JSON 值。");
    const root = parseJsonObj(row.delivery_draft);
    const previousDraft = isPlainObject(root.draft) ? root.draft : null;
    let mergedData: unknown = input.data;
    if (
      previousDraft &&
      isPlainObject(previousDraft.data) &&
      isPlainObject(input.data)
    ) {
      mergedData = { ...previousDraft.data, ...input.data };
    }
    const explicitBindings =
      input.bindings !== undefined
        ? input.bindings
        : Array.isArray(previousDraft?.bindings)
          ? previousDraft.bindings
          : [];
    // 若负责人省略 bindings 或仅写了重点绑定，宿主按真实黑板/证据/探针自动补齐未覆盖分支的绑定；
    // 已显式传入的 bindings 原样保留并参与严格校验（非法 pointer/凭证仍返 422 BINDING_INVALID），
    // 且 walkSemantics 仍强制校验每个 URL / wgs84 / assetId / evidenceId 的真实性。
    let mergedBindings: unknown[] = explicitBindings;
    if (isPlainObject(mergedData)) {
      const grounding = await loadRunGroundingRows(client, account, runId);
      if (
        grounding.claimRows.length > 0 ||
        grounding.evidenceRows.length > 0 ||
        grounding.probeRows.length > 0
      ) {
        mergedBindings = autoCompleteDeliveryBindings({
          contract,
          data: mergedData,
          initialBindings: explicitBindings,
          preserveRawInitial: true,
          ...grounding,
        });
      }
    }
    const mergedDraft = { data: mergedData, bindings: mergedBindings };
    const cut: Cut = {
      account,
      runId,
      planVersion: Number(row.plan_version ?? 1),
      round: Number(row.round ?? 1),
      seq: Number(
        (
          await client.query(
            "select coalesce(max(seq),0)::bigint as seq from swarm_event where account_id=$1 and run_id=$2",
            [account, runId],
          )
        ).rows[0]?.seq ?? 0,
      ),
    };
    const previewVersion = await nextDeliveryVersion(client, account, runId);
    const projection = await computeProjection(client, cut);
    const items = await collectDraftItemsForRun(
      client,
      account,
      runId,
      contract,
      previewVersion,
    );
    let schemaErrors: string[] = [];
    try {
      const built = await buildContractResult(
        client,
        cut,
        previewVersion,
        contract,
        mergedDraft,
        projection.gapMatrix,
        items,
        { lenient: false },
      );
      schemaErrors = built.schemaErrors;
    } catch (error) {
      if (error instanceof ApiFailure && error.code === "BINDING_INVALID") throw error;
      throw error;
    }
    const prevVersion = Number(root.draftVersion ?? (previousDraft ? 1 : 0));
    const draftVersion = (Number.isFinite(prevVersion) && prevVersion >= 0 ? prevVersion : 0) + 1;
    const nextRoot = {
      ...root,
      draft: mergedDraft,
      draftVersion,
      draftUpdatedAt: new Date().toISOString(),
      reviews: Array.isArray(root.reviews) ? root.reviews : [],
      exhausted: Array.isArray(root.exhausted) ? root.exhausted : [],
    };
    await client.query(
      "update swarm_run set delivery_draft=$3::jsonb, updated_at=now() where account_id=$1 and run_id=$2",
      [account, runId, JSON.stringify(nextRoot)],
    );
    const deepDiscovery =
      contract.mode === "discovery" && Number(row.limit_rounds ?? 0) >= 3;
    if (deepDiscovery && schemaErrors.length === 0) {
      const reviews = Array.isArray(nextRoot.reviews) ? nextRoot.reviews : [];
      const latestByReviewer = new Map<string, string>();
      for (const rawRev of reviews) {
        if (!isPlainObject(rawRev)) continue;
        if (
          (rawRev.role === "critic" || rawRev.role === "verifier") &&
          Number(rawRev.draftVersion ?? 0) >= draftVersion &&
          typeof rawRev.member === "string"
        ) {
          latestByReviewer.set(rawRev.member, String(rawRev.verdict ?? ""));
        }
      }
      const verdicts = [...latestByReviewer.values()];
      const approved = verdicts.includes("approved") && !verdicts.includes("revise");
      if (!approved) {
        return {
          accepted: true as const,
          draftVersion,
          schemaErrors,
          criticReviewStatus: "pending" as const,
          nextAction: `第 v${draftVersion} 版结构化草稿已暂存，但整案 Critic 系统审查尚未通过。请立刻用 send_message 通知独立反驳者（critic）调用 research_query(include="draft") 通读第 v${draftVersion} 版草稿，审查广度与深度缺口（直链 PDF、开源代码栈、带字幕视频、真题与官方解析、学科迷思反例）、时长/先修自洽性与付费材料渗漏，并调用 research_review_delivery(verdict="revise"|"approved", summary, issues) 给出正式裁决；若收到 revise，请先补齐缺口并再次调用 research_deliver 提交新版草稿，审查通过后再提交终版成稿。`,
        };
      }
      return {
        accepted: true as const,
        draftVersion,
        schemaErrors,
        criticReviewStatus: "approved" as const,
      };
    }
    return { accepted: true as const, draftVersion, schemaErrors };
  });
}

async function nextDeliveryVersion(
  client: Client,
  account: string,
  runId: string,
): Promise<number> {
  const deliveryMax = Number(
    (
      await client.query(
        "select coalesce(max(version),0)::int as v from swarm_delivery where account_id=$1 and run_id=$2",
        [account, runId],
      )
    ).rows[0]?.v ?? 0,
  );
  const delegationMax = Number(
    (
      await client.query(
        "select coalesce(max(result_version),0)::int as v from delegation where account_id=$1 and to_run=$2",
        [account, runId],
      )
    ).rows[0]?.v ?? 0,
  );
  return Math.max(deliveryMax, delegationMax, 0) + 1;
}

const AUTO_BINDING_FROM = new Set([
  "claim.text",
  "evidence.quote",
  "record",
  "sourceUrl",
  "finalUrl",
  "landingUrl",
  "wgs84",
  "assetId",
  "evidenceId",
  "probeId",
  "poiId",
  "measurement",
]);

function hasNonEmptyDeliveryData(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainObject(value)) return Object.keys(value).length > 0;
  if (typeof value === "string") return value.trim().length > 0;
  return true;
}

function deliveryDraftHasConsumableData(
  root: Record<string, any>,
  contract: SwarmContract,
): boolean {
  const draft = isPlainObject(root.draft) ? root.draft : null;
  if (!draft || !hasNonEmptyDeliveryData(draft.data)) return false;
  try {
    const validate = validateDeliverySchema(contract.deliverySchema);
    return Boolean(validate(draft.data));
  } catch {
    return false;
  }
}

function countPrimaryArrayItems(data: unknown): number {
  if (!isPlainObject(data)) return 0;
  let objectArraySum = 0;
  let maxAnyArray = 0;
  for (const val of Object.values(data)) {
    if (!Array.isArray(val)) continue;
    if (val.length > maxAnyArray) maxAnyArray = val.length;
    if (val.some((entry) => isPlainObject(entry))) {
      objectArraySum += val.length;
    }
  }
  return objectArraySum > 0 ? objectArraySum : maxAnyArray;
}

function hasStubSummary(data: unknown): boolean {
  if (!isPlainObject(data)) return false;
  const summary = typeof data.summary === "string" ? data.summary.trim() : "";
  if (!summary) return false;
  return /\b(binding\s+probe|test\s+record|probe\s+test|stub|dummy)\b/i.test(summary) ||
    summary.includes("测试桩");
}

function isSuspiciouslySmallStubDraft(
  root: Record<string, any>,
  stats: { passedProbes: number; claims: number; narrativeLen: number },
): boolean {
  const draft = isPlainObject(root.draft) ? root.draft : null;
  if (!draft || !isPlainObject(draft.data)) return false;
  if (hasStubSummary(draft.data)) return true;
  const itemCount = countPrimaryArrayItems(draft.data);
  const richRun =
    stats.passedProbes >= 6 || stats.claims >= 12 || stats.narrativeLen >= 3000;
  return richRun && itemCount <= 2;
}

async function loadRunGroundingRows(
  client: Client,
  account: string,
  runId: string,
): Promise<{
  claimRows: Record<string, any>[];
  claimEvidenceMap: Map<string, string[]>;
  evidenceRows: Record<string, any>[];
  probeRows: Record<string, any>[];
}> {
  const claimRows = (
    await client.query(
      `select * from swarm_claim where account_id=$1 and run_id=$2
         and version=(select max(c2.version) from swarm_claim c2
                       where c2.account_id=swarm_claim.account_id and c2.run_id=swarm_claim.run_id
                         and c2.id=swarm_claim.id)
         and status <> 'falsified'
        order by created_at, id limit 250`,
      [account, runId],
    )
  ).rows;
  const claimEvidenceMap = new Map<string, string[]>();
  if (claimRows.length) {
    const linkRows = (
      await client.query(
        `select claim_id, claim_version, evidence_id from swarm_claim_evidence
          where account_id=$1 and run_id=$2`,
        [account, runId],
      )
    ).rows as Array<{ claim_id: string; claim_version: number; evidence_id: string }>;
    for (const lr of linkRows) {
      const k = `${lr.claim_id}:${lr.claim_version}`;
      const list = claimEvidenceMap.get(k) ?? [];
      list.push(String(lr.evidence_id));
      claimEvidenceMap.set(k, list);
    }
  }
  const evidenceRows = (
    await client.query(
      `select * from swarm_evidence where account_id=$1 and run_id=$2
        order by created_at, id limit 250`,
      [account, runId],
    )
  ).rows;
  const probeRows = (
    await client.query(
      `select * from swarm_probe where account_id=$1 and run_id=$2
        order by observed_at, id limit 160`,
      [account, runId],
    )
  ).rows;
  return { claimRows, claimEvidenceMap, evidenceRows, probeRows };
}

function autoCompleteDeliveryBindings(input: {
  contract: SwarmContract;
  data: unknown;
  initialBindings: unknown[];
  preserveRawInitial: boolean;
  claimRows: Record<string, any>[];
  claimEvidenceMap: Map<string, string[]>;
  evidenceRows: Record<string, any>[];
  probeRows: Record<string, any>[];
}): Record<string, unknown>[] {
  const {
    contract,
    data,
    initialBindings,
    preserveRawInitial,
    claimRows,
    claimEvidenceMap,
    evidenceRows,
    probeRows,
  } = input;
  const sanitizedExisting = sanitizeAutoBindings(initialBindings).filter((binding) =>
    pointerExistsInData(data, String(binding.pointer ?? "")),
  );
  if (!isPlainObject(data)) {
    return preserveRawInitial ? (initialBindings as Record<string, unknown>[]) : sanitizedExisting;
  }
  const validTargetIds = new Set(
    (contract.targets ?? []).map((t) => String(t.targetId)),
  );
  const probeById = new Map<string, Record<string, any>>(
    probeRows.map((p) => [String(p.id), p]),
  );
  const evidenceProbeMap = new Map<string, string>();
  for (const e of evidenceRows) {
    if (typeof e.probe_id === "string" && e.probe_id.trim()) {
      evidenceProbeMap.set(String(e.id), String(e.probe_id));
    }
  }
  const passedProbeIds = probeRows
    .filter((p) => p.passed === true)
    .map((p) => String(p.id));
  const allEvidenceIds = evidenceRows.map((e) => String(e.id));
  const fallbackTarget = (candidateTarget: unknown): string | null => {
    const clean =
      typeof candidateTarget === "string" &&
      candidateTarget.trim() &&
      candidateTarget !== "__global__"
        ? candidateTarget.trim()
        : null;
    if (contract.mode === "discovery") {
      return clean && validTargetIds.has(clean) ? clean : null;
    }
    if (clean && validTargetIds.has(clean)) return clean;
    return contract.targets?.[0]?.targetId ?? null;
  };
  const validReqIds = new Set(
    (contract.assetRequirements ?? []).map((r) => String(r.id)),
  );
  const probeAllowedForTarget = (probeId: string, targetId: string | null): boolean => {
    const p = probeById.get(probeId);
    if (!p) return false;
    const reqId = String(p.requirement_id ?? "");
    if (reqId && reqId !== "global" && !validReqIds.has(reqId)) return false;
    if (p.rule_version && String(p.rule_version) !== PREFLIGHT_RULE_VERSION) return false;
    const tk = String(p.target_key ?? "__global__");
    if (contract.mode === "discovery") {
      return tk === "__global__" || (targetId !== null && tk === targetId);
    }
    return targetId !== null && tk === targetId;
  };
  const collectEntryUrls = (node: unknown): Set<string> => {
    const urls = new Set<string>();
    const walk = (v: unknown) => {
      if (typeof v === "string") {
        for (const u of matchedUrls(v)) urls.add(u);
      } else if (Array.isArray(v)) {
        for (const item of v) walk(item);
      } else if (isPlainObject(v)) {
        for (const item of Object.values(v)) walk(item);
      }
    };
    walk(node);
    return urls;
  };
  const buildRecordBinding = (
    pointer: string,
    preferredTarget: string | null,
    entryValue?: unknown,
  ): Record<string, unknown> | null => {
    const entryUrls = entryValue !== undefined ? collectEntryUrls(entryValue) : new Set<string>();
    const matchedEvidences = entryUrls.size
      ? evidenceRows
          .filter((e) => {
            const src = parseJsonObj(e.source);
            const refUrls = matchedUrls(String(src.ref ?? ""));
            return refUrls.some((u) => entryUrls.has(u));
          })
          .map((e) => String(e.id))
      : [];
    const matchedProbes = entryUrls.size
      ? probeRows
          .filter((p) => {
            if (p.passed !== true) return false;
            const m = parseJsonObj(p.measurements);
            const repoUrl =
              typeof m.canonicalRepo === "string" && m.canonicalRepo.includes("/")
                ? `https://github.com/${m.canonicalRepo}`
                : undefined;
            const pUrls = [m.url, m.finalUrl, m.sourceUrl, repoUrl]
              .filter((u): u is string => typeof u === "string")
              .flatMap((u) => matchedUrls(u));
            return pUrls.some((u) => entryUrls.has(u));
          })
          .map((p) => String(p.id))
      : [];
    const matchedProbeSet = new Set(matchedProbes);
    const matchedProbeEvIds = matchedProbes.length
      ? evidenceRows
          .filter((e) => typeof e.probe_id === "string" && matchedProbeSet.has(String(e.probe_id)))
          .map((e) => String(e.id))
      : [];
    const matchedClaim =
      (preferredTarget
        ? claimRows.find((c) => String(c.target_id ?? "") === preferredTarget)
        : null) ??
      (matchedProbeEvIds.length
        ? claimRows.find((c) => {
            const cEv = claimEvidenceMap.get(`${c.id}:${c.version}`) ?? [];
            return cEv.some((id: string) => matchedProbeEvIds.includes(id));
          })
        : null) ??
      (matchedEvidences.length
        ? claimRows.find((c) => {
            const cEv = claimEvidenceMap.get(`${c.id}:${c.version}`) ?? [];
            return cEv.some((id: string) => matchedEvidences.includes(id));
          })
        : null) ??
      claimRows[0];
    let bindingTargetId = fallbackTarget(preferredTarget ?? matchedClaim?.target_id);
    // 严格遵守 buildContractResult 约束：
    // 1) 若绑定了 claimId，所附 evidenceIds 必须 100% 属于该 claim 当前版（绝不混入别的 claim 的 evidence）；
    // 2) 非 discovery 模式下，所附 probeIds 必须属于同一 targetId；discovery 模式下只能是 __global__ 或 bindingTargetId；
    // 3) 若同时存在有效 evidenceIds 与显式 probeIds，probeIds 必须 100% 由所绑定的证据 probe_id 追到（delivery.ts:928-933）。
    const claimEvs = matchedClaim
      ? (claimEvidenceMap.get(`${matchedClaim.id}:${matchedClaim.version}`) ?? [])
      : [];
    const claimEvSet = new Set(claimEvs);
    const evList = matchedClaim
      ? (() => {
          const matchedOwnProbe = matchedProbeEvIds.filter((id) => claimEvSet.has(id));
          if (matchedOwnProbe.length) return matchedOwnProbe.slice(0, 24);
          const matchedOwn = matchedEvidences.filter((id) => claimEvSet.has(id));
          return matchedOwn.length ? matchedOwn.slice(0, 24) : claimEvs.slice(0, 24);
        })()
      : matchedEvidences.length
        ? matchedEvidences.slice(0, 24)
        : allEvidenceIds.slice(0, 6);
    const effectiveEvIds = evList.length ? evList : claimEvs;
    const derivedProbesFromEv = [
      ...new Set(
        effectiveEvIds
          .map((id) => evidenceProbeMap.get(id))
          .filter((pid): pid is string => typeof pid === "string" && pid.length > 0),
      ),
    ];
    // discovery 模式下若证据衍生探针都归属同一个契约 targetId，顺手对齐 bindingTargetId，避免探针目标校验冲突。
    if (contract.mode === "discovery" && bindingTargetId === null && derivedProbesFromEv.length) {
      const nonGlobalTargets = [
        ...new Set(
          derivedProbesFromEv
            .map((pid) => String(probeById.get(pid)?.target_key ?? "__global__"))
            .filter((tk) => tk !== "__global__" && validTargetIds.has(tk)),
        ),
      ];
      if (nonGlobalTargets.length === 1) bindingTargetId = nonGlobalTargets[0]!;
    }
    const scopedMatchedProbes = matchedProbes.filter((pid) =>
      probeAllowedForTarget(pid, bindingTargetId),
    );
    // 若条目带真实 URL 且命中了已通过探针，但所选 claim 的证据并未关联该探针，
    // 直接退为纯探针绑定（不附带不相关的 claimId/evidenceIds），既满足 walkSemantics URL 核验又绝不触发 probeIds 追溯报错。
    if (
      scopedMatchedProbes.length > 0 &&
      effectiveEvIds.length > 0 &&
      !scopedMatchedProbes.some((pid) => derivedProbesFromEv.includes(pid))
    ) {
      let probeOnlyTarget = bindingTargetId;
      if (contract.mode === "discovery" && probeOnlyTarget === null) {
        const tk = String(probeById.get(scopedMatchedProbes[0]!)?.target_key ?? "__global__");
        if (tk !== "__global__" && validTargetIds.has(tk)) probeOnlyTarget = tk;
      }
      const alignedProbes = scopedMatchedProbes.filter((pid) =>
        probeAllowedForTarget(pid, probeOnlyTarget),
      );
      if (alignedProbes.length > 0) {
        return {
          pointer,
          targetId: probeOnlyTarget,
          probeIds: alignedProbes.slice(0, 24),
          from: "record",
        };
      }
    }
    let probeList: string[];
    if (effectiveEvIds.length > 0) {
      // 有有效 evidenceIds 时，显式 probeIds 必须是证据衍生探针的子集（且通过 target 校验）。
      probeList = derivedProbesFromEv
        .filter((pid) => probeAllowedForTarget(pid, bindingTargetId))
        .slice(0, 24);
    } else {
      const targetProbes = preferredTarget
        ? probeRows
            .filter(
              (p) =>
                p.passed === true &&
                (String(p.target_key ?? "") === preferredTarget ||
                  String(p.target_key ?? "") === "__global__"),
            )
            .map((p) => String(p.id))
        : passedProbeIds;
      const scopedTargetProbes = targetProbes.filter((pid) =>
        probeAllowedForTarget(pid, bindingTargetId),
      );
      probeList = scopedMatchedProbes.length
        ? scopedMatchedProbes.slice(0, 24)
        : scopedTargetProbes.length
          ? scopedTargetProbes.slice(0, 6)
          : passedProbeIds
              .filter((pid) => probeAllowedForTarget(pid, bindingTargetId))
              .slice(0, 6);
    }
    if (!matchedClaim && probeList.length === 0 && evList.length === 0) return null;
    return {
      pointer,
      targetId: bindingTargetId,
      ...(matchedClaim
        ? { claimId: String(matchedClaim.id), claimVersion: Number(matchedClaim.version ?? 1) }
        : {}),
      ...(evList.length ? { evidenceIds: evList.slice(0, 24) } : {}),
      ...(probeList.length ? { probeIds: probeList.slice(0, 24) } : {}),
      from: "record",
    };
  };

  const boundPrefixes = sanitizedExisting.map((b) =>
    parsePointerSegmentsUnsafe(String(b.pointer ?? "")),
  );
  const isCovered = (pointer: string): boolean => {
    const segs = parsePointerSegmentsUnsafe(pointer);
    return boundPrefixes.some(
      (prefix) =>
        prefix.length > 0 &&
        prefix.length <= segs.length &&
        prefix.every((seg, idx) => seg === "*" || segs[idx] === seg),
    );
  };
  const addedBindings: Record<string, unknown>[] = [];
  for (const [key, val] of Object.entries(data)) {
    if (val === null || val === undefined) continue;
    const pointer = `/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`;
    if (isCovered(pointer)) continue;
    if (typeof val === "string" && val) {
      const matchedClaim = claimRows.find((c) => String(c.text) === val);
      if (matchedClaim) {
        addedBindings.push({
          pointer,
          targetId: fallbackTarget(matchedClaim.target_id),
          claimId: String(matchedClaim.id),
          claimVersion: Number(matchedClaim.version ?? 1),
          from: "claim.text",
        });
        boundPrefixes.push(parsePointerSegmentsUnsafe(pointer));
        continue;
      }
      if (/^https?:\/\//i.test(val)) {
        const matchedProbe = probeRows.find((p) => {
          const m = parseJsonObj(p.measurements);
          return m.url === val || m.sourceUrl === val || m.finalUrl === val;
        });
        if (matchedProbe) {
          addedBindings.push({
            pointer,
            targetId: fallbackTarget(
              matchedProbe.target_key && matchedProbe.target_key !== "__global__"
                ? String(matchedProbe.target_key)
                : null,
            ),
            probeIds: [String(matchedProbe.id)],
            from: "sourceUrl",
          });
          boundPrefixes.push(parsePointerSegmentsUnsafe(pointer));
          continue;
        }
      }
    }
    if (Array.isArray(val) && val.length > 0) {
      const hasWildcard = sanitizedExisting.some(
        (b) => String(b.pointer ?? "") === `${pointer}/*` || String(b.pointer ?? "").startsWith(`${pointer}/*/`),
      );
      if (hasWildcard) continue;
      for (let idx = 0; idx < val.length; idx += 1) {
        const entry = val[idx];
        const entryPtr = `${pointer}/${idx}`;
        if (isCovered(entryPtr)) continue;
        const hasChildBinding = sanitizedExisting.some((b) =>
          String(b.pointer ?? "").startsWith(`${entryPtr}/`),
        );
        if (hasChildBinding) continue;
        const entryObj = isPlainObject(entry) ? entry : null;
        const preferredTarget =
          typeof entryObj?.targetId === "string"
            ? entryObj.targetId
            : typeof entryObj?.placeId === "string"
              ? entryObj.placeId
              : null;
        const rec = buildRecordBinding(entryPtr, preferredTarget, entry);
        if (rec) {
          addedBindings.push(rec);
          boundPrefixes.push(parsePointerSegmentsUnsafe(entryPtr));
        }
      }
      continue;
    }
    const hasChildBinding = sanitizedExisting.some((b) =>
      String(b.pointer ?? "").startsWith(`${pointer}/`),
    );
    if (!hasChildBinding) {
      const rec = buildRecordBinding(pointer, null, val);
      if (rec) {
        addedBindings.push(rec);
        boundPrefixes.push(parsePointerSegmentsUnsafe(pointer));
      }
    }
  }
  const cleanAdded = sanitizeAutoBindings(addedBindings).filter((binding) =>
    pointerExistsInData(data, String(binding.pointer ?? "")),
  );
  if (preserveRawInitial) {
    return [...(initialBindings as Record<string, unknown>[]), ...cleanAdded];
  }
  return [...sanitizedExisting, ...cleanAdded];
}

function pointerExistsInData(data: unknown, pointer: string): boolean {
  if (pointer === "") return true;
  if (!pointer.startsWith("/") || /~(?![01])/.test(pointer)) return false;
  const segments = pointer
    .slice(1)
    .split("/")
    .map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
  if (segments.some((segment) => DANGEROUS_KEYS.has(segment) || segment === "*")) return false;
  let current: unknown = data;
  for (const segment of segments) {
    if (Array.isArray(current)) {
      if (!/^(?:0|[1-9]\d*)$/.test(segment)) return false;
      const index = Number(segment);
      if (!Number.isSafeInteger(index) || index < 0 || index >= current.length) return false;
      current = current[index];
    } else if (isPlainObject(current)) {
      if (!hasOwn(current, segment)) return false;
      current = current[segment];
    } else {
      return false;
    }
  }
  return true;
}

function sanitizeAutoBindings(raw: unknown[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) continue;
    const pointer = entry.pointer;
    if (typeof pointer !== "string" || !pointer.startsWith("/")) continue;
    const from = entry.from;
    if (typeof from !== "string" || !AUTO_BINDING_FROM.has(from)) continue;
    const field = entry.field !== undefined ? entry.field : undefined;
    if (from === "measurement" && (typeof field !== "string" || !field.trim())) continue;
    if (field !== undefined && (typeof field !== "string" || !field.trim())) continue;
    const targetRaw =
      entry.targetId !== undefined ? entry.targetId : (entry as Record<string, unknown>).target_id;
    if (targetRaw !== undefined && targetRaw !== null && typeof targetRaw !== "string") continue;
    const claimIdRaw = entry.claimId !== undefined ? entry.claimId : entry.claim_id;
    const claimVersionRaw =
      entry.claimVersion !== undefined ? entry.claimVersion : entry.claim_version;
    if (claimIdRaw !== undefined && claimIdRaw !== null) {
      if (typeof claimIdRaw !== "string" || !claimIdRaw.trim()) continue;
      const version = Number(claimVersionRaw);
      if (!Number.isSafeInteger(version) || version < 1) continue;
    } else if (claimVersionRaw !== undefined && claimVersionRaw !== null) continue;
    const readIdList = (value: unknown): string[] | undefined | null => {
      if (value === undefined || value === null) return undefined;
      if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim()))
        return null;
      return value.map(String);
    };
    const evidenceIds = readIdList(entry.evidenceIds ?? entry.evidence_ids);
    const probeIds = readIdList(entry.probeIds ?? entry.probe_ids);
    if (evidenceIds === null || probeIds === null) continue;
    // 去重并剔除父子前缀重叠 pointer，避免 lenient 校验时抛出重叠加冲突。
    const segs = parsePointerSegmentsUnsafe(pointer);
    const overlapsExisting = out.some((prev) => {
      const prevPtr = String(prev.pointer ?? "");
      if (prevPtr === pointer) return true;
      const prevSegs = parsePointerSegmentsUnsafe(prevPtr);
      const minLen = Math.min(prevSegs.length, segs.length);
      if (minLen === 0) return true;
      for (let idx = 0; idx < minLen; idx += 1) {
        if (prevSegs[idx] !== segs[idx]) return false;
      }
      return true;
    });
    if (overlapsExisting) continue;
    out.push({
      pointer,
      targetId: targetRaw === undefined ? null : targetRaw,
      ...(claimIdRaw !== undefined && claimIdRaw !== null
        ? { claimId: claimIdRaw, claimVersion: Number(claimVersionRaw) }
        : {}),
      ...(evidenceIds !== undefined ? { evidenceIds } : {}),
      ...(probeIds !== undefined ? { probeIds } : {}),
      from,
      ...(typeof field === "string" ? { field } : {}),
    });
  }
  return out;
}

function withHardTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(Object.assign(new Error("DELIVERY_EXTRACT_TIMEOUT"), { code: "DELIVERY_EXTRACT_TIMEOUT" }));
    }, Math.max(1, timeoutMs));
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * 冻结前宿主单轮结构化收敛抽取（54c §1）：
 * - 只在 v2、有契约、delivery_draft.draft.data 缺失/空对象、且本轮有可用材料时调用；
 * - 同一 run 最多调用一次（标记 delivery_draft.autoExtracted）；
 * - 结果必须经过 buildContractResult(lenient) 严格校验后才落回 delivery_draft；
 * - Magpie 离线/超时平滑降级，不阻塞终态冻结。
 */
export async function maybeExtractDeliveryBeforeFreeze(
  client: Client,
  account: string,
  runId: string,
): Promise<boolean> {
  const rt = runtime;
  if (!rt?.extractDelivery) return false;
  const row = (
    await client.query(
      `select driver_version, contract, delivery_draft, narrative, plan_version, round
         from swarm_run where account_id=$1 and run_id=$2 for update`,
      [account, runId],
    )
  ).rows[0] as Record<string, any> | undefined;
  if (!row) return false;
  if (Number(row.driver_version ?? 0) < 2) return false;
  const contract = parseJsonObj(row.contract) as SwarmContract;
  if (!contract || contract.version !== 2) return false;
  const root = parseJsonObj(row.delivery_draft);
  if (root.autoExtracted === true) return false;
  const { claimRows, claimEvidenceMap, evidenceRows, probeRows } = await loadRunGroundingRows(
    client,
    account,
    runId,
  );
  const docRows = (
    await client.query(
      `select doc_id, url_key, final_url, page_type, title
         from swarm_document where account_id=$1 and run_id=$2
        order by doc_id asc limit 160`,
      [account, runId],
    )
  ).rows;
  const narrative =
    typeof row.narrative === "string" && row.narrative.trim() ? row.narrative : null;
  const passedProbesCount = probeRows.filter((probe) => probe.passed === true).length;
  const hasPassedAsset = passedProbesCount > 0;
  const existingConsumable = deliveryDraftHasConsumableData(root, contract);
  const existingStub =
    existingConsumable &&
    isSuspiciouslySmallStubDraft(root, {
      passedProbes: passedProbesCount,
      claims: claimRows.length,
      narrativeLen: narrative?.length ?? 0,
    });
  if (existingConsumable && !existingStub) return false;
  if (!claimRows.length && !narrative && !hasPassedAsset && !docRows.length) return false;

  const markerRoot = { ...root, autoExtracted: true };
  let extractedData: SwarmJson | null = null;
  let extractedBindings: Record<string, unknown>[] = [];
  try {
    const version = await nextDeliveryVersion(client, account, runId);
    const seq = Number(
      (
        await client.query(
          "select coalesce(max(seq),0)::bigint as seq from swarm_event where account_id=$1 and run_id=$2",
          [account, runId],
        )
      ).rows[0]?.seq ?? 0,
    );
    const cut: Cut = {
      account,
      runId,
      planVersion: Number(row.plan_version ?? 1),
      round: Number(row.round ?? 1),
      seq,
    };
    const items = await collectDraftItemsForRun(client, account, runId, contract, version);
    const timeoutMs = rt.extractTimeoutMs ?? 240_000;
    const extracted = await withHardTimeout(
      rt.extractDelivery({
        account,
        runId,
        contract,
        claims: claimRows,
        evidence: evidenceRows,
        probes: probeRows,
        items,
        documents: docRows,
        narrative,
      }),
      timeoutMs,
    );
    if (extracted && isJsonValue(extracted.data)) {
      const rawBindings = Array.isArray(extracted.bindings) ? extracted.bindings : [];
      const candidateBindings = autoCompleteDeliveryBindings({
        contract,
        data: extracted.data,
        initialBindings: rawBindings,
        preserveRawInitial: false,
        claimRows,
        claimEvidenceMap,
        evidenceRows,
        probeRows,
      });
      const projection = await computeProjection(client, cut);
      const built = await buildContractResult(
        client,
        cut,
        version,
        contract,
        { data: extracted.data, bindings: candidateBindings },
        projection.gapMatrix,
        items,
        { lenient: true },
      );
      const existingData = isPlainObject(root.draft) ? root.draft.data : null;
      const beatsExisting =
        !existingStub ||
        hasStubSummary(existingData) ||
        countPrimaryArrayItems(built.data) > countPrimaryArrayItems(existingData);
      if (built.data !== null && hasNonEmptyDeliveryData(built.data) && beatsExisting) {
        const surviving = new Set(built.bindings.map((binding) => binding.pointer));
        extractedData = built.data;
        extractedBindings = candidateBindings.filter(
          (binding) =>
            surviving.has(String(binding.pointer)) &&
            pointerExistsInData(built.data, String(binding.pointer)),
        );
      } else {
        console.warn(
          "[swarm.extractDelivery] rejected",
          JSON.stringify({
            runId,
            beatsExisting,
            schemaErrors: built.schemaErrors.slice(0, 8),
          }),
        );
      }
    } else {
      console.warn(
        "[swarm.extractDelivery] empty_or_invalid",
        JSON.stringify({ runId, hasExtracted: Boolean(extracted) }),
      );
    }
  } catch (error) {
    // 本机 Magpie 离线、超时或输出不可用：平滑降级继续冻结，不阻塞终态。
    console.warn(
      "[swarm.extractDelivery] failed",
      JSON.stringify({ runId, message: String((error as Error)?.message ?? error).slice(0, 180) }),
    );
  }
  const nextRoot =
    extractedData !== null
      ? { ...markerRoot, draft: { data: extractedData, bindings: extractedBindings } }
      : markerRoot;
  await client.query(
    "update swarm_run set delivery_draft=$3::jsonb, updated_at=now() where account_id=$1 and run_id=$2",
    [account, runId, JSON.stringify(nextRoot)],
  );
  return extractedData !== null;
}

function stableContentHash(input: {
  report: SwarmReport;
  contractResult: ContractResult;
  frozen: Frozen;
  matrix: GapMatrix;
}): string {
  const report = { ...(input.report as Record<string, any>) };
  delete report.updatedAt;
  delete report.version;
  const contractResult = { ...(input.contractResult as Record<string, any>) };
  delete contractResult.version;
  delete contractResult.reportRef;
  delete contractResult.evidencePackRef;
  const items = input.frozen.manifest.items.map((item) => ({
    itemId: item.itemId,
    kind: item.kind,
    evidenceId: item.evidenceId,
    docId: item.docId,
    probeId: item.probeId,
    targetId: item.targetId,
    requirementId: item.requirementId,
    sha256: item.sha256,
    bytes: item.bytes,
    mime: item.mime,
    sidecars: (item.sidecars ?? []).map((sidecar) => ({
      name: sidecar.name,
      sha256: sidecar.sha256,
      bytes: sidecar.bytes,
      mime: sidecar.mime,
    })),
  }));
  return sha256Text(
    canonicalContractJson({
      report,
      data: contractResult.data,
      gaps: contractResult.gaps,
      bindings: contractResult.bindings,
      schemaErrors: contractResult.schemaErrors,
      claims: input.frozen.claims,
      reviewIds: input.frozen.reviewIds,
      items,
      matrix: {
        cells: input.matrix.cells.map((cell) => ({
          targetId: cell.targetId,
          dimensionId: cell.dimensionId,
          required: cell.required,
          verified: cell.verified,
          assets: cell.assets,
          state: cell.state,
        })),
      },
    }),
  );
}

export async function settleAndFreeze(
  client: Client,
  key: RunKey,
  cause: FinishCause,
  action?: SwarmAction,
): Promise<{ version: number; freezeSeq: number } | null> {
  const rt = requireRuntime();
  const { account, runId } = key;
  const row = (
    await client.query(
      `select * from swarm_run where account_id=$1 and run_id=$2 for update`,
      [account, runId],
    )
  ).rows[0] as Record<string, any> | undefined;
  if (!row) return null;
  const contract = parseJsonObj(row.contract) as SwarmContract;
  if (!contract || contract.version !== 2 || Number(row.driver_version ?? 0) < 2) return null;
  const existing = (
    await client.query(
      `select version, freeze_seq, archive_state, report, contract_result, content_hash
         from swarm_delivery where account_id=$1 and run_id=$2 order by version desc limit 1`,
      [account, runId],
    )
  ).rows[0] as Record<string, any> | undefined;
  if (existing && TERMINAL_STATES.has(String(row.state)))
    return { version: Number(existing.version), freezeSeq: Number(existing.freeze_seq) };
  const freezeSeq = Number(
    (
      await client.query(
        "select coalesce(max(seq),0)::bigint as seq from swarm_event where account_id=$1 and run_id=$2",
        [account, runId],
      )
    ).rows[0]?.seq ?? 0,
  );
  if (existing && Number(existing.freeze_seq) === freezeSeq)
    return { version: Number(existing.version), freezeSeq: Number(existing.freeze_seq) };
  // 冻结前先给最后机会把空 delivery_draft 收敛成合法结构化 data（幂等，失败不阻塞）。
  if (!existing)
    await maybeExtractDeliveryBeforeFreeze(client, account, runId).catch(() => false);
  const dossierId = String(row.dossier_id);
  const cut: Cut = {
    account,
    runId,
    planVersion: Number(row.plan_version ?? 1),
    round: Number(row.round ?? 1),
    seq: freezeSeq,
  };
  const projection: Projection & { canAnswer: boolean } = await computeProjection(
    client,
    cut,
  );
  const matrix = projection.gapMatrix;
  const lanes = projection.lanes;
  const interactive = (contract.interactionPolicy ?? "autonomous") !== "autonomous";
  const verifiedTotal = matrix.cells.reduce((sum, cell) => sum + cell.verified, 0);
  const hasConflict = matrix.cells.some((cell) => cell.state === "conflicting");
  const allMet = projection.canAnswer;
  const allExhausted =
    matrix.cells.length > 0 &&
    matrix.cells.every((cell) => cell.state === "exhausted_not_found");
  const simulatedCauses = new Set<FinishCause>([
    "cancelled",
    "error",
    "user_finished",
    "user_wrote_disputes",
  ]);
  if (
    interactive &&
    hasConflict &&
    !simulatedCauses.has(cause) &&
    cause !== "all_blocked" &&
    rt.createDivergenceCard
  ) {
    await rt.createDivergenceCard(client, account, row);
    await client.query(
      `update swarm_run
          set state='awaiting_review', state_reason=$3, active_since=null, updated_at=now()
        where account_id=$1 and run_id=$2`,
      [account, runId, "报告前还有分歧，等你裁决后再出稿。"],
    );
    if (rt.emitRun) await rt.emitRun(client, account, runId);
    return null;
  }
  let finalState: SwarmRunState;
  let endReason: SwarmEndReason;
  let reason: string;
  const existingReason =
    typeof row.state_reason === "string" && row.state_reason.trim()
      ? row.state_reason.trim()
      : null;
  switch (cause) {
    case "cancelled":
      finalState = "cancelled";
      endReason = "cancelled";
      reason = existingReason ?? "用户取消了这次群研。";
      break;
    case "error":
      finalState = "failed";
      endReason = "error";
      reason = existingReason ?? "运行遇到不可重试的致命错误；已得材料保留。";
      break;
    case "user_finished":
      finalState = "partial";
      endReason = "user_finished";
      reason = existingReason ?? "用户提前结束了这次群研。";
      break;
    case "user_wrote_disputes":
      finalState = "partial";
      endReason = "user_wrote_disputes";
      reason = "按「有争议」写入：有分歧的结论照实列在报告的争议一节。";
      break;
    default: {
      if (allMet) {
        finalState = "done";
        endReason = "answered";
        reason = `问题已回答并通过核实（${verifiedTotal} 条已核实结论）。`;
      } else if (allExhausted && verifiedTotal === 0) {
        finalState = "unresolved";
        endReason = "all_blocked";
        reason = "剩余缺口已穷尽或路线阻塞，没有可交付结论。";
      } else {
        const routes = (
          await client.query(
            "select state from swarm_approach where account_id=$1 and run_id=$2",
            [account, runId],
          )
        ).rows as Array<{ state?: string }>;
        const routesBlocked =
          routes.length > 0 &&
          routes.every((entry) => ["blocked", "stopped", "merged"].includes(String(entry.state)));
        const allJudged = matrix.cells.every((cell) => cell.state !== "open");
        finalState = "partial";
        if (cause === "all_blocked" || allJudged || routesBlocked) {
          endReason = "all_blocked";
          reason = "全格已判且余缺穷尽或确无可推进路线，按部分结果交付。";
        } else {
          endReason = "limit";
          reason = "到达额度或预算上限，已保存已有结论与缺口。";
        }
      }
      break;
    }
  }
  const version = await nextDeliveryVersion(client, account, runId);
  const report = await buildReport(client, {
    account,
    runId,
    version,
    stateReason: reason,
    runState: finalState,
    narrative: row.narrative ?? null,
    limits: {
      rounds: Number(row.limit_rounds ?? contract.budget.rounds ?? 0),
      minutes: Number(row.limit_minutes ?? contract.budget.minutes ?? 0),
    },
    used: {
      rounds: Number(row.round ?? 0),
      activeMs: (() => {
        const base = Number(row.active_ms ?? 0);
        if (!row.active_since || !TIMED_STATES.has(String(row.state))) return base;
        return base + Math.max(0, Date.now() - new Date(row.active_since).getTime());
      })(),
    },
  });
  report.version = version;
  if (finalState === "done") report.state = "final";
  else if (finalState === "partial") report.state = "partial";
  else if (finalState === "unresolved") report.state = "unresolved";
  const { frozen, items } = await buildFrozenBundle(client, {
    account,
    runId,
    dossierId,
    version,
    freezeSeq,
    matrix,
    lanes,
    report,
    contract,
  });
  const freshDraftRow = (
    await client.query(
      "select delivery_draft from swarm_run where account_id=$1 and run_id=$2",
      [account, runId],
    )
  ).rows[0] as { delivery_draft?: unknown } | undefined;
  const root = parseJsonObj(freshDraftRow?.delivery_draft ?? row.delivery_draft);
  const draft = isPlainObject(root.draft) ? root.draft : null;
  const contractResult = await buildContractResult(
    client,
    cut,
    version,
    contract,
    draft,
    matrix,
    items,
    { lenient: true },
  );
  const contentHash = stableContentHash({
    report,
    contractResult,
    frozen,
    matrix,
  });
  const packKey = `research/RSCH-${dossierId}/${runId}/v${version}`;
  const junkKey = `junk/RSCH-${dossierId}/${runId}`;
  const inserted = await client.query(
    `insert into swarm_delivery(
       account_id, run_id, version, freeze_seq, report, contract_result, content_hash,
       frozen, pack_key, junk_key, archive_state
     ) values($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8::jsonb,$9,$10,'pending')
     on conflict (account_id, run_id, freeze_seq) do nothing
     returning version`,
    [
      account,
      runId,
      version,
      freezeSeq,
      JSON.stringify(report),
      JSON.stringify(contractResult),
      contentHash,
      JSON.stringify(frozen),
      packKey,
      junkKey,
    ],
  );
  if (!inserted.rows[0]) {
    const existingByFreeze = (
      await client.query(
        `select version, freeze_seq from swarm_delivery
          where account_id=$1 and run_id=$2 and freeze_seq=$3`,
        [account, runId, freezeSeq],
      )
    ).rows[0] as { version?: unknown; freeze_seq?: unknown } | undefined;
    if (existingByFreeze)
      return {
        version: Number(existingByFreeze.version),
        freezeSeq: Number(existingByFreeze.freeze_seq),
      };
  }
  const activeMs = (() => {
    const base = Number(row.active_ms ?? 0);
    if (!row.active_since || !TIMED_STATES.has(String(row.state))) return base;
    return base + Math.max(0, Date.now() - new Date(row.active_since).getTime());
  })();
  await client.query(
    `update swarm_run
        set state=$3, state_reason=$4, end_reason=$5,
            finish_reason=coalesce(finish_reason,$6),
            active_ms=$7, active_since=null,
            ended_at=coalesce(ended_at, now()), updated_at=now()
      where account_id=$1 and run_id=$2`,
    [account, runId, finalState, reason, endReason, cause, activeMs],
  );
  if (rt.settleTerminal) await rt.settleTerminal(client, account, runId, reason);
  await client.query(
    `insert into swarm_event(account_id, run_id, dossier_id, type, data, source)
     values($1,$2,$3,'report',$4::jsonb,'control')`,
    [account, runId, dossierId, JSON.stringify(report)],
  );
  if (rt.emitRun) await rt.emitRun(client, account, runId);
  await enqueueAction(client, {
    account,
    runId,
    key: `publish:${freezeSeq}`,
    kind: "publish",
    payload: { version, freezeSeq },
  });
  void action;
  return { version, freezeSeq };
}

// ── 无今日黑板兜底：抽取候选 / 本地观察 / 空集原因 ────────────────────

const SOURCE_TIERS = new Set(["official", "ota_platform", "user_experience", "academic", "unknown"]);
const backfillAjv = new Ajv({ allErrors: true, strict: true });
const backfillCandidateSchema = {
  type: "object",
  additionalProperties: false,
  required: ["candidates"],
  properties: {
    candidates: {
      type: "array",
      minItems: 1,
      maxItems: 20,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "taskId",
          "targetId",
          "dimensionIds",
          "text",
          "scope",
          "conditions",
          "validWindow",
          "evidenceIds",
          "locator",
        ],
        properties: {
          taskId: { type: "string", minLength: 1, maxLength: 200 },
          targetId: { anyOf: [{ type: "string", minLength: 1, maxLength: 200 }, { type: "null" }] },
          dimensionIds: {
            type: "array",
            minItems: 1,
            maxItems: 32,
            items: { type: "string", minLength: 1, maxLength: 200 },
          },
          text: { type: "string", minLength: 2, maxLength: 4000 },
          scope: { type: "string", minLength: 1, maxLength: 500 },
          conditions: {
            type: "array",
            maxItems: 12,
            items: { type: "string", minLength: 1, maxLength: 300 },
          },
          validWindow: {
            type: "object",
            additionalProperties: false,
            properties: {
              from: { type: "string", minLength: 1, maxLength: 80 },
              to: { type: "string", minLength: 1, maxLength: 80 },
              asOf: { type: "string", minLength: 1, maxLength: 80 },
              open: { type: "boolean" },
              reason: { type: "string", maxLength: 300 },
            },
          },
          evidenceIds: {
            type: "array",
            minItems: 1,
            maxItems: 20,
            items: { type: "string", minLength: 1, maxLength: 200 },
          },
          locator: {
            type: "object",
            additionalProperties: false,
            properties: {
              page: { type: "integer", minimum: 1 },
              section: { type: "string", minLength: 1, maxLength: 300 },
              lines: { type: "string", minLength: 1, maxLength: 120 },
              quote: { type: "string", minLength: 1, maxLength: 1200 },
            },
          },
        },
      },
    },
  },
};
const validateBackfillCandidates = backfillAjv.compile(backfillCandidateSchema);

function parseBackfillCandidates(raw: unknown): Candidate[] | null {
  let parsed = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!validateBackfillCandidates(parsed)) return null;
  const list = (parsed as { candidates: Candidate[] }).candidates;
  for (const candidate of list) {
    const locator = candidate.locator ?? {};
    const hasLocator = ["page", "section", "lines", "quote"].some((key) => {
      const value = (locator as Record<string, unknown>)[key];
      return value !== undefined && value !== null && String(value).trim() !== "";
    });
    if (!hasLocator) return null;
    if (!candidate.text.trim() || !candidate.scope.trim()) return null;
    if (!candidate.evidenceIds.length) return null;
    if (!candidate.dimensionIds.length) return null;
    for (const dim of candidate.dimensionIds)
      if (!dim.trim()) return null;
    try {
      const window = readClaim({
        text: candidate.text,
        basis: "source_claim",
        conditions: candidate.conditions,
        validWindow: candidate.validWindow,
      }).validWindow;
      if (window === null || window === undefined) {
        // 允许空窗口对象，但要求是合法结构。
      }
    } catch {
      return null;
    }
  }
  return list;
}

function locatorMatches(
  claimed: Evidence["locator"],
  actual: Evidence["locator"],
): boolean {
  if (!claimed) return false;
  const hasClaimed = Boolean(claimed.page || claimed.section || claimed.lines || claimed.quote);
  if (!hasClaimed) return false;
  if (!actual) return true;
  const norm = (value: unknown) =>
    String(value ?? "")
      .normalize("NFKC")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim();
  if (claimed.page !== undefined && actual.page !== undefined && Number(claimed.page) !== Number(actual.page))
    return false;
  if (
    claimed.section &&
    actual.section &&
    norm(claimed.section) !== norm(actual.section) &&
    !norm(actual.section).includes(norm(claimed.section)) &&
    !norm(claimed.section).includes(norm(actual.section))
  )
    return false;
  if (
    claimed.lines &&
    actual.lines &&
    norm(claimed.lines) !== norm(actual.lines)
  )
    return false;
  if (
    claimed.quote &&
    actual.quote &&
    !norm(actual.quote).includes(norm(claimed.quote)) &&
    !norm(claimed.quote).includes(norm(actual.quote))
  )
    return false;
  return true;
}

function probeLocatorFromMeasurements(measurements: Record<string, any>): Evidence["locator"] {
  const kind = String(measurements.kind ?? "");
  if (kind === "direct_pdf") {
    const first = Array.isArray(measurements.pageLocators) ? measurements.pageLocators[0] : null;
    if (first && typeof first === "object") {
      return {
        page: Number(first.page ?? 1) || 1,
        section: `第 ${Number(first.page ?? 1) || 1} 页`,
        quote: String(first.excerpt ?? "").slice(0, 1200) || undefined,
      } as Evidence["locator"];
    }
    return { page: 1, section: "第 1 页" };
  }
  if (kind === "readable_webpage") {
    const heading = Array.isArray(measurements.headings) ? measurements.headings[0] : null;
    const title = typeof heading?.title === "string" ? heading.title : "正文";
    return {
      section: title.slice(0, 300),
      ...(typeof measurements.title === "string" ? { quote: measurements.title.slice(0, 1200) } : {}),
    };
  }
  if (kind === "captioned_video") {
    const cue =
      measurements.firstCue ??
      (Array.isArray(measurements.transcript) ? measurements.transcript[0] : null);
    if (cue && typeof cue === "object") {
      const start = Number(cue.start ?? 0);
      const end = Number(cue.end ?? start);
      return {
        section: `t=${Number.isFinite(start) ? start : 0}-${Number.isFinite(end) ? end : 0}`,
        ...(typeof cue.text === "string" ? { quote: cue.text.slice(0, 1200) } : {}),
      };
    }
    return { section: "transcript" };
  }
  if (kind === "geo_point") {
    return {
      section: String(measurements.name ?? measurements.poiId ?? "POI").slice(0, 300),
      ...(measurements.poiId
        ? { quote: `${String(measurements.provider ?? "")}:${String(measurements.poiId)}` }
        : {}),
    };
  }
  if (kind === "git_repo") {
    return {
      section: String(measurements.commitSha ?? "repository").slice(0, 300),
      ...(typeof measurements.canonicalRepo === "string"
        ? { quote: measurements.canonicalRepo.slice(0, 1200) }
        : {}),
    };
  }
  if (kind === "high_res_image") {
    return {
      section: String(measurements.pageTitle ?? measurements.pageUrl ?? "image").slice(0, 300),
      ...(typeof measurements.title === "string"
        ? { quote: measurements.title.slice(0, 1200) }
        : typeof measurements.sha256 === "string"
          ? { quote: measurements.sha256 }
          : {}),
    };
  }
  const firstText =
    typeof measurements.title === "string"
      ? measurements.title
      : typeof measurements.sourceUrl === "string"
        ? measurements.sourceUrl
        : "observation";
  return { section: firstText.slice(0, 300), quote: firstText.slice(0, 1200) };
}

function sourceKindForProbe(kind: string): EvidenceInput["source"]["kind"] {
  if (kind === "geo_point") return "geo_point" as EvidenceInput["source"]["kind"];
  if (kind === "git_repo") return "code";
  if (kind === "direct_pdf" || kind === "readable_webpage" || kind === "captioned_video" || kind === "high_res_image")
    return "web";
  return "web";
}

async function materializeProbeEvidence(
  client: Client,
  account: string,
  runId: string,
  probe: ProbeDbRow,
): Promise<{ id: string; created: boolean }> {
  const m = probe.measurements;
  const kind = String(m.kind ?? "");
  const sourceUrl =
    (typeof m.sourceUrl === "string" && m.sourceUrl) ||
    (typeof m.url === "string" && m.url) ||
    (typeof m.finalUrl === "string" && m.finalUrl) ||
    null;
  const ref =
    sourceUrl ||
    (typeof m.canonicalRepo === "string" && m.canonicalRepo) ||
    (typeof m.poiId === "string" && `${String(m.provider ?? "geo")}:${m.poiId}`) ||
    `probe:${probe.id}`;
  const title =
    (typeof m.title === "string" && m.title) ||
    (typeof m.name === "string" && m.name) ||
    (typeof m.canonicalRepo === "string" && m.canonicalRepo) ||
    sourceUrl ||
    "宿主观察资产";
  const locator = probeLocatorFromMeasurements(m);
  if (locator && !locator.quote) {
    // locator 至少要有 section/page；若只有 page 即可。
  }
  const tier = typeof m.sourceTier === "string" && SOURCE_TIERS.has(m.sourceTier) ? m.sourceTier : undefined;
  const stored = await putEvidence(client, {
    account,
    runId,
    submissionId: `backfill:materialize:${probe.id}`,
    evidence: {
      source: {
        kind: sourceKindForProbe(kind),
        title: title.slice(0, 300),
        ref,
        ...(typeof m.commitSha === "string" ? { version: m.commitSha } : {}),
      } as Evidence["source"],
      locator,
      access: "full_text",
      how: `宿主机械探针观察（${kind || "probe"}，passed）`,
      docId:
        (typeof m.docId === "string" && m.docId) ||
        (typeof m.observed?.docId === "string" && m.observed.docId) ||
        (typeof m.landingDocId === "string" && m.landingDocId) ||
        null,
      probeId: probe.id,
      sourceLevel: "primary",
      sourceCriterion: `host_preflight_passed:${kind || "probe"}`,
      ...(tier ? { sourceTier: tier as Evidence["sourceTier"] } : {}),
      observedAt: probe.observedAt,
    },
  });
  if (stored.created) {
    await client.query(
      `insert into swarm_event(account_id,run_id,dossier_id,type,data,source)
       select account_id,run_id,dossier_id,'evidence',$3::jsonb,'control'
         from swarm_run where account_id=$1 and run_id=$2`,
      [account, runId, JSON.stringify(stored.evidence)],
    ).catch(() => undefined);
  }
  return { id: stored.id, created: stored.created };
}

async function ensureBackfillCatalog(
  client: Client,
  account: string,
  runId: string,
): Promise<{ evidence: Evidence[]; evidenceIds: Set<string> }> {
  const count = Number(
    (
      await client.query(
        "select count(*)::int as n from swarm_evidence where account_id=$1 and run_id=$2",
        [account, runId],
      )
    ).rows[0]?.n ?? 0,
  );
  const probes = (
    await client.query(
      "select * from swarm_probe where account_id=$1 and run_id=$2 order by observed_at, id",
      [account, runId],
    )
  ).rows.map((row) => readProbeDb(row as Record<string, any>));
  if (count === 0) {
    const passed = probes.filter(
      (probe) =>
        probe.passed &&
        probe.ruleVersion === PREFLIGHT_RULE_VERSION &&
        probeFilesStructurallyComplete(probe),
    );
    for (const probe of passed) await materializeProbeEvidence(client, account, runId, probe);
    // 可见文档（尚未被证据引用的）按真实 CAS 定位物化。
    const coveredDocs = new Set(
      probes
        .filter((probe) => probe.passed)
        .map((probe) => {
          const m = probe.measurements;
          return (
            (typeof m.docId === "string" && m.docId) ||
            (typeof m.observed?.docId === "string" && m.observed.docId) ||
            (typeof m.landingDocId === "string" && m.landingDocId) ||
            ""
          );
        })
        .filter(Boolean),
    );
    const docs = (
      await client.query(
        "select * from swarm_document where account_id=$1 and run_id=$2 order by doc_id",
        [account, runId],
      )
    ).rows as Array<Record<string, any>>;
    for (const doc of docs) {
      if (coveredDocs.has(String(doc.doc_id))) continue;
      const toc = Array.isArray(doc.toc)
        ? doc.toc
        : (() => {
            try {
              return JSON.parse(String(doc.toc ?? "[]"));
            } catch {
              return [];
            }
          })();
      const firstHeading = Array.isArray(toc) && toc[0] ? String(toc[0].title ?? "") : "";
      const title = String(doc.title ?? doc.final_url ?? "页面");
      const stored = await putEvidence(client, {
        account,
        runId,
        submissionId: `backfill:materialize:doc:${String(doc.doc_id)}`,
        evidence: {
          source: {
            kind: "web",
            title: title.slice(0, 300),
            ref: String(doc.final_url ?? doc.url_key ?? `doc:${String(doc.doc_id)}`),
            ...(doc.body_hash ? { version: String(doc.body_hash) } : {}),
          },
          locator: {
            section: (firstHeading || "正文").slice(0, 300),
            quote: (firstHeading || title).slice(0, 1200),
          },
          access: "full_text",
          how: "宿主 CAS 文档观察",
          docId: String(doc.doc_id),
          sourceLevel: "primary",
          sourceCriterion: "host_cas_document",
          observedAt: doc.observed_at ? new Date(doc.observed_at).toISOString() : new Date().toISOString(),
        },
      });
      if (stored.created) {
        await client.query(
          `insert into swarm_event(account_id,run_id,dossier_id,type,data,source)
           select account_id,run_id,dossier_id,'evidence',$3::jsonb,'control'
             from swarm_run where account_id=$1 and run_id=$2`,
          [account, runId, JSON.stringify(stored.evidence)],
        ).catch(() => undefined);
      }
    }
  }
  const rows = (
    await client.query(
      "select * from swarm_evidence where account_id=$1 and run_id=$2 order by created_at, id",
      [account, runId],
    )
  ).rows as Array<Record<string, any>>;
  const evidence: Evidence[] = [];
  const evidenceIds = new Set<string>();
  for (const row of rows) {
    let source = row.source;
    if (typeof source === "string") {
      try {
        source = JSON.parse(source);
      } catch {
        source = {};
      }
    }
    let locator = row.locator;
    if (typeof locator === "string") {
      try {
        locator = JSON.parse(locator);
      } catch {
        locator = null;
      }
    }
    const entry = {
      id: String(row.id),
      source,
      locator,
      access: row.access,
      how: row.how,
      docId: row.doc_id ?? undefined,
      probeId: row.probe_id ?? undefined,
      sourceLevel: row.source_level ?? undefined,
      sourceCriterion: row.source_criterion ?? undefined,
      observedAt: row.observed_at ? new Date(row.observed_at).toISOString() : undefined,
      verified: false,
      createdAt: new Date(row.created_at ?? Date.now()).toISOString(),
    } as Evidence;
    evidence.push(entry);
    evidenceIds.add(entry.id);
  }
  return { evidence, evidenceIds };
}

async function validateBackfillEvidenceLocal(
  client: Client,
  input: {
    account: string;
    runId: string;
    contract: SwarmContract;
    candidate: Candidate;
    evidenceId: string;
    index: number;
  },
): Promise<void> {
  const row = (
    await client.query(
      "select * from swarm_evidence where account_id=$1 and run_id=$2 and id::text=$3",
      [input.account, input.runId, input.evidenceId],
    )
  ).rows[0] as Record<string, any> | undefined;
  if (!row) bindingFailure(`candidates[${input.index}].evidenceIds`, "证据不在本次运行。");
  let locator = row.locator;
  if (typeof locator === "string") {
    try {
      locator = JSON.parse(locator);
    } catch {
      locator = null;
    }
  }
  if (!locatorMatches(input.candidate.locator, locator)) {
    bindingFailure(`candidates[${input.index}].locator`, "候选定位与证据 locator 不一致。");
    return;
  }
  if (row.probe_id) {
    const probe = (
      await client.query(
        "select * from swarm_probe where account_id=$1 and run_id=$2 and id::text=$3",
        [input.account, input.runId, String(row.probe_id)],
      )
    ).rows[0] as Record<string, any> | undefined;
    if (!probe) bindingFailure(`candidates[${input.index}].evidenceIds`, "探针不存在。");
    const parsedProbe = readProbeDb(probe!);
    if (!parsedProbe.passed || !probeFilesStructurallyComplete(parsedProbe))
      bindingFailure(`candidates[${input.index}].evidenceIds`, "失败或缺件的探针不能作为资产证据。");
    if (parsedProbe.ruleVersion !== PREFLIGHT_RULE_VERSION)
      bindingFailure(`candidates[${input.index}].evidenceIds`, "探针规则版本不是当前规则。");
    const expectedTarget =
      input.contract.mode === "discovery"
        ? "__global__"
        : input.candidate.targetId ?? "__global__";
    if (
      input.contract.mode !== "discovery" &&
      parsedProbe.targetKey !== expectedTarget
    )
      bindingFailure(`candidates[${input.index}].targetId`, "探针目标与候选目标不一致。");
    if (
      input.contract.mode === "discovery" &&
      parsedProbe.targetKey !== "__global__" &&
      parsedProbe.targetKey !== String(input.candidate.targetId ?? "__global__")
    )
      bindingFailure(`candidates[${input.index}].targetId`, "探针目标与候选目标不一致。");
    const requirement = (input.contract.assetRequirements ?? []).find(
      (req) => req.id === parsedProbe.requirementId,
    );
    if (parsedProbe.requirementId !== "global") {
      if (!requirement)
        bindingFailure(`candidates[${input.index}].evidenceIds`, "探针要求不在契约内。");
      if (requirement && !input.candidate.dimensionIds.includes(requirement.dimensionId))
        bindingFailure(`candidates[${input.index}].dimensionIds`, "探针所属维度不在候选维度内。");
      if (requirement && String(parsedProbe.measurements.kind ?? "") !== requirement.kind)
        bindingFailure(`candidates[${input.index}].evidenceIds`, "探针种类与要求不一致。");
    }
  } else if (row.doc_id) {
    const doc = (
      await client.query(
        "select 1 from swarm_document where account_id=$1 and run_id=$2 and doc_id=$3",
        [input.account, input.runId, String(row.doc_id)],
      )
    ).rows[0];
    if (!doc) bindingFailure(`candidates[${input.index}].evidenceIds`, "证据文档不存在。");
  } else {
    bindingFailure(`candidates[${input.index}].evidenceIds`, "证据缺少探针/文档凭证。");
  }
}

async function submitBackfillCandidate(
  client: Client,
  input: {
    account: string;
    runRow: Record<string, any>;
    contract: SwarmContract;
    candidate: Candidate;
    origin: "extract" | "fallback";
    catalog: { evidence: Evidence[]; evidenceIds: Set<string> };
    allowMissingTask?: boolean;
  },
): Promise<SubmissionResult | null> {
  const rt = requireRuntime();
  const { account, runRow, contract, candidate, origin, catalog } = input;
  const runId = String(runRow.run_id);
  const targetId =
    contract.mode === "discovery"
      ? null
      : candidate.targetId && candidate.targetId !== "__global__"
        ? candidate.targetId
        : null;
  if (contract.mode !== "discovery") {
    if (!targetId || !(contract.targets ?? []).some((target) => target.targetId === targetId))
      return null;
    const target = (contract.targets ?? []).find((entry) => entry.targetId === targetId);
    const allowedDims = new Set(
      target?.requiredDimensions?.length
        ? target.requiredDimensions
        : contract.coverageDimensions.map((dim) => dim.id),
    );
    if (!candidate.dimensionIds.length || candidate.dimensionIds.some((dim) => !allowedDims.has(dim)))
      return null;
  } else {
    if (candidate.dimensionIds.some((dim) => !contract.coverageDimensions.some((entry) => entry.id === dim)))
      return null;
  }
  for (const evidenceId of candidate.evidenceIds) {
    if (!catalog.evidenceIds.has(evidenceId)) return null;
  }
  try {
    for (let index = 0; index < candidate.evidenceIds.length; index += 1) {
      const evidenceId = candidate.evidenceIds[index];
      if (rt.validateBackfillEvidence) {
        await rt.validateBackfillEvidence(
          client,
          {
            account,
            runId,
            member: "lead",
            targetKey:
              contract.mode === "discovery" ? "__global__" : targetId ?? "__global__",
          },
          evidenceId as string,
          index,
        );
      }
      await validateBackfillEvidenceLocal(client, {
        account,
        runId,
        contract,
        candidate,
        evidenceId: evidenceId as string,
        index,
      });
    }
  } catch {
    return null;
  }
  const fold = await loadFold(client, account, runId);
  let taskId: string | null = null;
  let author = "lead";
  let routeId: string | null = null;
  if (candidate.taskId) {
    const task = fold.tasks.get(candidate.taskId);
    const meta = fold.taskMeta.get(candidate.taskId);
    if (task || meta) {
      taskId = candidate.taskId;
      author = task?.owner ?? author;
      routeId = task?.routeId ?? meta?.routeId ?? null;
    } else if (!input.allowMissingTask) {
      return null;
    }
  } else if (!input.allowMissingTask) {
    return null;
  }
  if (!taskId) {
    const matchingTask = [...fold.tasks.values()].find(
      (task) =>
        (targetId === null || task.targetId === targetId) &&
        (!task.dimensionIds?.length ||
          task.dimensionIds.some((dim) => candidate.dimensionIds.includes(dim))),
    );
    if (matchingTask) {
      taskId = matchingTask.id;
      author = matchingTask.owner ?? author;
      routeId = matchingTask.routeId ?? null;
    }
  }
  const submissionId = `backfill:${sha256Text(
    canonicalContractJson({
      taskId: candidate.taskId ?? "",
      targetId,
      dimensionIds: [...candidate.dimensionIds].sort(),
      text: candidate.text,
      scope: candidate.scope,
      conditions: candidate.conditions,
      validWindow: candidate.validWindow,
      evidenceIds: candidate.evidenceIds,
      locator: candidate.locator,
    }),
  )}`;
  const existing = await findSubmission(client, account, runId, submissionId);
  if (existing) return existing;
  const claimInput = readClaim({
    text: candidate.text,
    basis: origin === "fallback" ? "observation" : "source_claim",
    conditions: candidate.conditions,
    targetId,
    dimensionIds: candidate.dimensionIds,
    scope: candidate.scope,
    validWindow: candidate.validWindow,
  });
  const put = await putClaim(client, {
    account,
    runId,
    submissionId,
    member: author,
    taskId,
    routeId,
    round: Number(runRow.round ?? 0),
    claim: claimInput,
    evidenceIds: candidate.evidenceIds,
    barrierCrossedAt: runRow.barrier_crossed_at ?? null,
    contractMode: contract.mode,
  });
  const result: SubmissionResult = {
    submissionId,
    claimIds: [put.claim.id],
    evidenceIds: candidate.evidenceIds,
    postIds: [],
  };
  await recordSubmission(client, {
    account,
    runId,
    submissionId,
    member: author,
    kind: "claim",
    result,
  });
  await client.query(
    `insert into swarm_event(account_id,run_id,dossier_id,type,data,source)
     select account_id,run_id,dossier_id,'claim',$3::jsonb,'control'
       from swarm_run where account_id=$1 and run_id=$2`,
    [account, runId, JSON.stringify(put.claim)],
  );
  await client.query(
    `insert into swarm_event(account_id,run_id,dossier_id,type,data,source)
     select account_id,run_id,dossier_id,'bus',$3::jsonb,'control'
       from swarm_run where account_id=$1 and run_id=$2`,
    [
      account,
      runId,
      JSON.stringify({
        seq: 0,
        at: new Date().toISOString(),
        type: "system",
        from: "system",
        to: "user",
        text:
          origin === "fallback"
            ? `（收尾兜底：根据宿主已观测资产补记一条观察：${candidate.text.slice(0, 80)}）`
            : `（收尾抽取：从既有材料补记一条候选：${candidate.text.slice(0, 80)}）`,
        refs: { claimId: put.claim.id },
      }),
    ],
  );
  return result;
}

export async function localObservationBackfill(
  client: Client,
  account: string,
  runId: string,
): Promise<{ submissionIds: string[]; reason: string | null }> {
  const runRow = (
    await client.query(
      "select * from swarm_run where account_id=$1 and run_id=$2",
      [account, runId],
    )
  ).rows[0] as Record<string, any> | undefined;
  if (!runRow) return { submissionIds: [], reason: "run_missing" };
  const contract = parseJsonObj(runRow.contract) as SwarmContract;
  if (!contract || contract.version !== 2)
    return { submissionIds: [], reason: "contract_missing" };
  const catalog = await ensureBackfillCatalog(client, account, runId);
  const probes = (
    await client.query(
      "select * from swarm_probe where account_id=$1 and run_id=$2 order by target_key, requirement_id, observed_at, id",
      [account, runId],
    )
  ).rows.map((row) => readProbeDb(row as Record<string, any>));
  const evidenceByProbe = new Map<string, string>();
  for (const evidence of catalog.evidence) {
    if (evidence.probeId && !evidenceByProbe.has(evidence.probeId))
      evidenceByProbe.set(evidence.probeId, evidence.id);
  }
  const reqById = new Map((contract.assetRequirements ?? []).map((req) => [req.id, req]));
  const candidates: Candidate[] = [];
  const seenProbeIds = new Set<string>();
  for (const probe of probes) {
    if (!probe.passed || probe.ruleVersion !== PREFLIGHT_RULE_VERSION) continue;
    if (!probeFilesStructurallyComplete(probe)) continue;
    if (seenProbeIds.has(probe.id)) continue;
    seenProbeIds.add(probe.id);
    const requirement = reqById.get(probe.requirementId);
    if (!requirement) continue;
    let evidenceId = evidenceByProbe.get(probe.id);
    if (!evidenceId) {
      const materialized = await materializeProbeEvidence(client, account, runId, probe);
      evidenceId = materialized.id;
      evidenceByProbe.set(probe.id, evidenceId);
    }
    const targetId =
      contract.mode === "discovery" || probe.targetKey === "__global__"
        ? null
        : probe.targetKey;
    const evidenceRow = catalog.evidence.find((entry) => entry.id === evidenceId);
    const locator =
      evidenceRow?.locator && locatorMatches(evidenceRow.locator, evidenceRow.locator)
        ? evidenceRow.locator
        : probeLocatorFromMeasurements(probe.measurements);
    const title =
      (typeof probe.measurements.title === "string" && probe.measurements.title) ||
      (typeof probe.measurements.name === "string" && probe.measurements.name) ||
      (typeof probe.measurements.canonicalRepo === "string" && probe.measurements.canonicalRepo) ||
      (typeof probe.measurements.sourceUrl === "string" && probe.measurements.sourceUrl) ||
      `${requirement.kind}:${probe.id}`;
    candidates.push({
      taskId: "",
      targetId,
      dimensionIds: [requirement.dimensionId],
      text: `已观察到此资产：${requirement.id}/${requirement.kind} — ${String(title).slice(0, 160)}`,
      scope: `host-observation:${requirement.id}`,
      conditions: [],
      validWindow: {
        asOf: probe.observedAt,
        open: true,
        reason: "宿主收尾时对已有通过探针的直接观察",
      },
      evidenceIds: [evidenceId as string],
      locator: locator ?? { section: "observation" },
    });
  }
  const submissionIds: string[] = [];
  for (const candidate of candidates) {
    const stored = await submitBackfillCandidate(client, {
      account,
      runRow,
      contract,
      candidate,
      origin: "fallback",
      catalog,
      allowMissingTask: true,
    });
    if (stored) submissionIds.push(stored.submissionId);
  }
  if (!submissionIds.length) {
    return {
      submissionIds,
      reason: probes.some((probe) => probe.passed)
        ? "no_qualified_candidates"
        : "no_evidence_assets",
    };
  }
  return { submissionIds, reason: null };
}

async function collectBackfillText(
  client: Client,
  account: string,
  runId: string,
): Promise<string> {
  const runRow = (
    await client.query(
      "select narrative from swarm_run where account_id=$1 and run_id=$2",
      [account, runId],
    )
  ).rows[0] as { narrative?: string | null } | undefined;
  const parts: string[] = [];
  if (typeof runRow?.narrative === "string" && runRow.narrative.trim())
    parts.push(runRow.narrative.trim());
  const eventRows = (
    await client.query(
      `select kind, action, payload, session_id from event
        where account_id=$1 and run_id=$2 and kind='dsh'
          and action in ('assistant/message','member_log')
        order by seq asc limit 400`,
      [account, runId],
    )
  ).rows as Array<Record<string, any>>;
  for (const row of eventRows) {
    const payload = parseJsonObj(row.payload);
    if (row.action === "assistant/message") {
      const content = Array.isArray(payload.message?.content)
        ? payload.message.content
        : Array.isArray(payload.content)
          ? payload.content
          : [];
      for (const block of content) {
        if (block && typeof block === "object" && typeof block.text === "string" && block.text.trim())
          parts.push(block.text.trim());
      }
      if (typeof payload.message?.text === "string" && payload.message.text.trim())
        parts.push(payload.message.text.trim());
    } else if (row.action === "member_log") {
      if (typeof payload.text === "string" && payload.text.trim()) parts.push(payload.text.trim());
    }
  }
  const busRows = (
    await client.query(
      `select data from swarm_event
        where account_id=$1 and run_id=$2 and type='bus'
          and data->>'type'='deliver'
        order by seq desc limit 40`,
      [account, runId],
    )
  ).rows as Array<{ data?: any }>;
  for (const row of busRows) {
    const data = parseJsonObj(row.data);
    if (typeof data.text === "string" && data.text.trim()) parts.push(data.text.trim());
  }
  return [...new Set(parts)].join("\n\n").slice(0, 80_000);
}

function estimateInputTokensUpper(text: string): number {
  // 峰值费率保守：按每个 UTF-8 字节最多 1 token 近似上界，另加系统提示余量。
  return Math.min(200_000, Buffer.byteLength(text, "utf8") + 4096);
}

export async function backfillOnce(
  action: SwarmAction,
): Promise<{ submissionIds: string[]; reason: string | null; mode: string }> {
  const rt = requireRuntime();
  const account = action.account;
  const runId = action.runId;
  const prepared = await rt.database.withAccount(account, async (client) => {
    const actionRow = (
      await client.query(
        `select key, kind, state, generation, payload from swarm_action
          where account_id=$1 and run_id=$2 and key=$3`,
        [account, runId, action.key],
      )
    ).rows[0] as Record<string, any> | undefined;
    if (
      !actionRow ||
      actionRow.kind !== "finish" ||
      actionRow.state !== "leased" ||
      Number(actionRow.generation) !== Number(action.generation)
    )
      throw new ApiFailure("BACKFILL_ACTION_STALE", 409, "兜底动作租约或代次已失效。");
    const payload = parseJsonObj(actionRow.payload);
    if (payload.op !== "backfill" && action.key !== "backfill:v2")
      throw new ApiFailure("BACKFILL_ACTION_INVALID", 400, "不是兜底动作。");
    const runRow = (
      await client.query(
        "select * from swarm_run where account_id=$1 and run_id=$2 for update",
        [account, runId],
      )
    ).rows[0] as Record<string, any> | undefined;
    if (!runRow) throw new ApiFailure("RUN_NOT_FOUND", 404, "找不到这次群研。");
    const frozen = (
      await client.query(
        "select version from swarm_delivery where account_id=$1 and run_id=$2 limit 1",
        [account, runId],
      )
    ).rows[0];
    if (frozen) return { skipped: "already_frozen" as const };
    const started = payload.started === true;
    const storedCandidates = Array.isArray(payload.candidates) ? payload.candidates : null;
    if (!started) {
      const nextPayload = {
        ...payload,
        op: "backfill",
        started: true,
        startedAt: new Date().toISOString(),
      };
      await client.query(
        `update swarm_action
            set payload=$4::jsonb, updated_at=now()
          where account_id=$1 and run_id=$2 and key=$3
            and state='leased' and generation=$5`,
        [account, runId, action.key, JSON.stringify(nextPayload), action.generation],
      );
    }
    return {
      skipped: null,
      runRow,
      contract: parseJsonObj(runRow.contract) as SwarmContract,
      wasStarted: started,
      storedCandidates,
      dossierId: String(runRow.dossier_id),
    };
  });
  if (prepared.skipped) return { submissionIds: [], reason: prepared.skipped, mode: "none" };
  const { runRow, contract } = prepared;
  let candidates: Candidate[] | null = null;
  let mode = prepared.wasStarted ? "stored" : "model";
  if (Array.isArray(prepared.storedCandidates)) {
    candidates = parseBackfillCandidates({ candidates: prepared.storedCandidates });
    mode = "stored";
  } else if (!prepared.wasStarted) {
    // 出网前再读一次目录（没有 evidence 时先物化）。
    const catalog = await rt.database.withAccount(account, async (client) => {
      const ensured = await ensureBackfillCatalog(client, account, runId);
      const text = await collectBackfillText(client, account, runId);
      return { evidence: ensured.evidence, text };
    });
    let reason: string | null = null;
    if (!rt.extractCandidates) {
      reason = "extractor_unavailable";
    } else if (!catalog.text.trim()) {
      reason = "no_text";
    } else {
      const requestKey = "backfill:v2";
      let reservation: unknown = undefined;
      let allowed = true;
      if (rt.spendGuard) {
        try {
          const reserved = await rt.spendGuard.reserve({
            account,
            dossier: prepared.dossierId,
            run: runId,
            requestKey,
            inputTokensUpper: estimateInputTokensUpper(catalog.text),
            outputTokensUpper: 8192,
          });
          reservation = reserved;
        } catch (error) {
          allowed = false;
          reason =
            error instanceof ApiFailure && error.code === "BUDGET_EXCEEDED"
              ? "budget_exceeded"
              : "spend_guard_rejected";
        }
      }
      if (allowed) {
        try {
          const timeoutMs = rt.extractTimeoutMs ?? 30_000;
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          let extracted: { json: unknown; usage?: { inputTokens: number; outputTokens: number } };
          try {
            extracted = await rt.extractCandidates({
              account,
              dossier: prepared.dossierId,
              text: catalog.text,
              evidence: catalog.evidence,
              signal: controller.signal,
            });
          } finally {
            clearTimeout(timer);
          }
          const parsed = parseBackfillCandidates(extracted.json);
          if (parsed) {
            candidates = parsed;
            mode = "model";
            if (rt.spendGuard) {
              const known =
                typeof extracted.usage?.inputTokens === "number" &&
                typeof extracted.usage?.outputTokens === "number";
              await rt.spendGuard
                .settle({
                  account,
                  dossier: prepared.dossierId,
                  run: runId,
                  requestKey,
                  known,
                  actualCny: null,
                  ...(known ? { usage: extracted.usage } : {}),
                  reservation,
                })
                .catch(() => undefined);
            }
            // 提交前把候选存入动作 payload，崩溃重领后不再发第二次模型请求。
            await rt.database.withAccount(account, async (client) => {
              await client.query(
                `update swarm_action
                    set payload = jsonb_set(payload, '{candidates}', $4::jsonb, true),
                        updated_at=now()
                  where account_id=$1 and run_id=$2 and key=$3
                    and state='leased' and generation=$5`,
                [account, runId, action.key, JSON.stringify(candidates), action.generation],
              );
            });
          } else {
            reason = "invalid_extraction";
            if (rt.spendGuard) {
              const known =
                typeof extracted.usage?.inputTokens === "number" &&
                typeof extracted.usage?.outputTokens === "number";
              await rt.spendGuard
                .settle({
                  account,
                  dossier: prepared.dossierId,
                  run: runId,
                  requestKey,
                  known,
                  actualCny: null,
                  ...(known ? { usage: extracted.usage } : {}),
                  reservation,
                })
                .catch(() => undefined);
            }
          }
        } catch (error) {
          reason = error instanceof ApiFailure ? error.code : "extract_failed";
          if (rt.spendGuard)
            await rt.spendGuard
              .release({ account, dossier: prepared.dossierId, run: runId, requestKey, reservation })
              .catch(() => undefined);
        }
      }
    }
    if (!candidates && reason) {
      // 抽取未成功：后续走本地观察兜底。
    }
  }
  const submitted = await rt.database.withAccount(account, async (client) => {
    const catalog = await ensureBackfillCatalog(client, account, runId);
    const submissionIds: string[] = [];
    let failedReason: string | null = null;
    if (candidates && candidates.length) {
      for (const candidate of candidates) {
        const actual = {
          ...candidate,
          targetId:
            contract.mode === "discovery"
              ? candidate.targetId && candidate.targetId !== "__global__"
                ? candidate.targetId
                : null
              : candidate.targetId,
        };
        const stored = await submitBackfillCandidate(client, {
          account,
          runRow,
          contract,
          candidate: actual,
          origin: "extract",
          catalog,
        });
        if (stored) submissionIds.push(stored.submissionId);
      }
      if (!submissionIds.length) failedReason = "no_qualified_candidates";
    }
    if (!submissionIds.length) {
      const local = await localObservationBackfill(client, account, runId);
      submissionIds.push(...local.submissionIds);
      if (!submissionIds.length) failedReason = local.reason;
      mode = "local";
    }
    const planVersion = Number(runRow.plan_version ?? 1);
    const round = Number(runRow.round ?? 1);
    await enqueueAction(client, {
      account,
      runId,
      key: "finish:freeze",
      kind: "finish",
      payload: { op: "freeze", planVersion, round },
    });
    return { submissionIds, reason: failedReason };
  });
  return { submissionIds: submitted.submissionIds, reason: submitted.reason, mode };
}
