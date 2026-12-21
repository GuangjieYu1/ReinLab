import { createHash, randomUUID } from "node:crypto";
import type { Automation } from "@reinlab/contracts";
import { ApiFailure } from "../api/errors";

export const ENGINE_DIGEST = createHash("sha256")
  .update("reinlab-automation-deterministic-engine-v1")
  .digest("hex");

export const LOWER_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const LOWER_SHA256_RE = /^[0-9a-f]{64}$/;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

export function assertUuid(value: unknown, message = "档案不存在。"): string {
  if (!isUuid(value)) throw new ApiFailure("DOSSIER_NOT_FOUND", 404, message);
  return value;
}

export function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new ApiFailure("INVALID_INPUT", 400, "数字必须是有限值。");
    if (Object.is(value, -0)) return "0";
    return JSON.stringify(value);
  }
  if (Array.isArray(value))
    return `[${value
      .map((entry) => (entry === undefined ? "null" : canonicalJson(entry)))
      .join(",")}]`;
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

export function hashCanonical(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

export function uuidFromSeed(seed: string): string {
  const hex = createHash("sha256").update(seed).digest("hex").slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function isoOf(value: Date | string | number): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new ApiFailure("INVALID_INPUT", 400, "时间无效。");
  return date.toISOString();
}

export function parseIsoMs(value: unknown): number {
  if (typeof value !== "string") return Number.NaN;
  return new Date(value).getTime();
}

export function normalizeEntityKey(value: unknown): string {
  if (typeof value !== "string")
    throw new ApiFailure("INVALID_INPUT", 400, "entityKey 必须是字符串。");
  const trimmed = value;
  if (!trimmed || Buffer.byteLength(trimmed, "utf8") > 160 || /[\u0000-\u001f\u007f]/.test(trimmed))
    throw new ApiFailure(
      "INVALID_INPUT",
      400,
      "entityKey 不能为空、最长 160 UTF-8 字节且禁止控制字符。",
    );
  return trimmed;
}

export function encodeCursor(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

export function decodeCursor(value: string | undefined): unknown {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,4096}$/.test(value))
    throw new ApiFailure("INVALID_INPUT", 400, "游标无效。");
  try {
    return JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    throw new ApiFailure("INVALID_INPUT", 400, "游标无效。");
  }
}

export function pageLimit(raw: string | undefined, fallback = 30, max = 100): number {
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new ApiFailure("INVALID_INPUT", 400, "limit 必须是正整数。");
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > max)
    throw new ApiFailure("INVALID_INPUT", 400, `limit 必须在 1 到 ${max} 之间。`);
  return n;
}

export function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type AutomationRow = {
  uid: string;
  values: Record<string, Automation.Scalar>;
  isNew?: boolean;
  nodeId?: string;
  parents?: { nodeId: string; uid: string; field: string }[];
  /** 聚合父行数量/成员 uid 摘要，用于 A/B 抽样和哨兵。 */
  memberUids?: string[];
  sourceKey?: string;
  revision?: number;
};

export function riskDeepLink(input: {
  dossierId: string;
  runId: string;
  flowVersion: number;
  nodeId: string;
  entityKey: string;
  incidentId: string;
}): string {
  const p = new URLSearchParams();
  p.set("preview", "workbench");
  p.set("studio", "automation");
  p.set("dossier", input.dossierId);
  p.set("run", input.runId);
  p.set("ver", String(input.flowVersion));
  p.set("focusNode", input.nodeId);
  p.set("entity", input.entityKey);
  p.set("incident", input.incidentId);
  p.set("lod", "2");
  p.set("panel", "oncall");
  return "/?" + p.toString();
}

export function newId(): string {
  return randomUUID();
}
