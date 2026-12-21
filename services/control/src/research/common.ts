import type pg from "pg";
import { createHash } from "node:crypto";
import type { Research } from "@reinlab/contracts";
import { ApiFailure } from "../api/errors";
import type { Database } from "../db/database";

export type DbOrClient = Database | pg.PoolClient;

export function isPoolClient(value: unknown): value is pg.PoolClient {
  return Boolean(value) && typeof (value as { query?: unknown }).query === "function";
}

export async function withResearchClient<T>(
  dbOrClient: DbOrClient,
  account: string,
  work: (client: pg.PoolClient) => Promise<T>,
  options: { snapshot?: boolean } = {},
): Promise<T> {
  if (isPoolClient(dbOrClient)) return work(dbOrClient);
  return options.snapshot
    ? dbOrClient.withAccountSnapshot(account, work)
    : dbOrClient.withAccount(account, work);
}

export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const LOWER_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const LOWER_SHA256_RE = /^[0-9a-f]{64}$/;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

export function assertUuidParam(value: unknown, message = "档案不存在。"): string {
  if (!isUuid(value)) throw new ApiFailure("DOSSIER_NOT_FOUND", 404, message);
  return value;
}

export function parseJsonValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

export function parseJsonObject(value: unknown): Record<string, unknown> | null {
  const parsed = parseJsonValue(value);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

export function parseJsonArray(value: unknown): unknown[] {
  const parsed = parseJsonValue(value);
  return Array.isArray(parsed) ? parsed : [];
}

export function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

/** 稳定规范化 JSON（对象键排序）；用于哈希与来源键。 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new ApiFailure("INVALID_INPUT", 400, "数字必须是有限值。");
    return JSON.stringify(value);
  }
  if (Array.isArray(value))
    return `[${value.map((entry) => (entry === undefined ? "null" : canonicalJson(entry))).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  throw new ApiFailure("INVALID_INPUT", 400, "包含不支持的 JSON 值。");
}

export type SourceKeyKind = "claim" | "evidence" | "pack" | "lab" | "junk";

export type SourceKeyParts = {
  runId: string;
  deliveryVersion: number;
  kind: SourceKeyKind | string;
  id: string;
  version: number;
};

/**
 * 研究台统一来源键（55a §4）：
 * base64url(UTF8(JSON.stringify([runId, deliveryVersion, kind, id, version])))，
 * 无版本用 0。
 */
export function sourceKeyOf(
  runId: string,
  deliveryVersion: number,
  kind: SourceKeyKind | string,
  id: string,
  version = 0,
): string {
  const payload = JSON.stringify([
    String(runId),
    Number.isFinite(Number(deliveryVersion)) ? Number(deliveryVersion) : 0,
    String(kind),
    String(id),
    Number.isFinite(Number(version)) ? Number(version) : 0,
  ]);
  return Buffer.from(payload, "utf8").toString("base64url");
}

export function decodeSourceKey(key: unknown): SourceKeyParts | null {
  if (typeof key !== "string" || !/^[A-Za-z0-9_-]+$/.test(key)) return null;
  try {
    const raw = Buffer.from(key, "base64url").toString("utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 5) return null;
    const [runId, deliveryVersion, kind, id, version] = parsed;
    if (
      typeof runId !== "string" ||
      !isUuid(runId) ||
      typeof kind !== "string" ||
      typeof id !== "string" ||
      typeof Number(deliveryVersion) !== "number" ||
      !Number.isSafeInteger(Number(deliveryVersion)) ||
      Number(deliveryVersion) < 0 ||
      typeof Number(version) !== "number" ||
      !Number.isSafeInteger(Number(version)) ||
      Number(version) < 0
    )
      return null;
    return {
      runId,
      deliveryVersion: Number(deliveryVersion),
      kind,
      id,
      version: Number(version),
    };
  } catch {
    return null;
  }
}

export function base64UrlCursor(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

export function parseCursor(value: unknown): unknown {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value) || value.length > 4096)
    throw new ApiFailure("INVALID_INPUT", 400, "游标无效。");
  try {
    const raw = Buffer.from(value, "base64url").toString("utf8");
    return JSON.parse(raw);
  } catch {
    throw new ApiFailure("INVALID_INPUT", 400, "游标无效。");
  }
}

export function pageLimit(value: unknown, fallback = 30, max = 100): number {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1)
    throw new ApiFailure("INVALID_INPUT", 400, "limit 必须是 1–100 的整数。");
  return Math.min(parsed, max);
}

export function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : value === null || value === undefined ? fallback : String(value);
}

export function isoOf(value: unknown): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export type ResearchPage<T> = Research.Page<T>;
