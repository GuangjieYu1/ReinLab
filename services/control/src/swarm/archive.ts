/**
 * 群研 v2 三层归档：research/ 证据包 + junk/ 中间材料 + active/ 运行期 CAS（54b §6）。
 *
 * 数据根：<kernelHome>/swarm-data/<accountUUID>/，独立于 accounts/ 与容器挂载。
 * 路径只由服务端 UUID / SHA-256 / 相对键重建；拒绝绝对路径、点段、反斜杠、NUL、
 * 编码穿越与符号链接；读取与导入叶文件用 O_NOFOLLOW + fstat 校验。
 */
import type pg from "pg";
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { tmpdir } from "node:os";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import type {
  Cell,
  Claim,
  ContractResult,
  Evidence,
  EvidencePackItem,
  EvidencePackManifest,
  EvidencePackSidecar,
  GapMatrix,
  Lane,
  Review,
  SwarmContract,
  SwarmReport,
} from "@reinlab/contracts";
import { ApiFailure } from "../api/errors";
import type { SwarmAction } from "./driver";
import { canonicalContractJson } from "./contract";
import {
  configuredDocumentStore,
  storeDocumentAsset,
  type DocumentDatabase,
} from "../sensing/documents";
import { PREFLIGHT_RULE_VERSION } from "../sensing/preflight";

export type PackKey = { account: string; runId: string; version: number };

export type JunkEntry = {
  runId: string;
} & {
  archivedAt: string;
  sourceRoot: "active" | "team" | "transcript";
  originalKey: string;
  archiveKey: string;
  sha256: string;
  bytes: number;
  reason: "unreferenced" | "falsified" | "temporary" | "shared";
};

export type Frozen = {
  gapMatrix: GapMatrix;
  lanes: Lane[];
  manifest: EvidencePackManifest;
  claims: { id: string; version: number }[];
  reviewIds: string[];
  objects: { originalKey: string; sha256: string; bytes: number; selected: boolean }[];
  junk: JunkEntry[];
};

type ArchiveDeps = { database: DocumentDatabase; kernelHome: string };
let configuredArchive: ArchiveDeps | null = null;
let serviceArchiveDatabase: DocumentDatabase | null = null;

/** SwarmService 启动时只绑定数据库，实际根优先用显式 configureArchiveStore / documents 配置。 */
export function bindArchiveDatabase(database: DocumentDatabase): void {
  serviceArchiveDatabase = database;
}

export function configureArchiveStore(
  options: { database?: DocumentDatabase; db?: DocumentDatabase; kernelHome: string } | DocumentDatabase,
  maybeKernelHome?: string,
): void {
  let database: DocumentDatabase | undefined;
  let kernelHome: string | undefined;
  if (typeof maybeKernelHome === "string") {
    database = options as DocumentDatabase;
    kernelHome = maybeKernelHome;
  } else {
    const opts = options as { database?: DocumentDatabase; db?: DocumentDatabase; kernelHome: string };
    database = opts.database ?? opts.db;
    kernelHome = opts.kernelHome;
  }
  if (!database || typeof kernelHome !== "string" || !path.isAbsolute(kernelHome))
    throw new ApiFailure("ARCHIVE_CONFIG_INVALID", 500, "归档仓库需要数据库与绝对 kernelHome。");
  configuredArchive = { database, kernelHome: path.resolve(kernelHome) };
}

function archiveDeps(): ArchiveDeps {
  if (configuredArchive) return configuredArchive;
  try {
    const current = configuredDocumentStore();
    return { database: current.database, kernelHome: current.kernelHome };
  } catch {
    if (serviceArchiveDatabase)
      return {
        database: serviceArchiveDatabase,
        kernelHome: path.join(tmpdir(), "reinlab-swarm-archive-fallback"),
      };
    throw new ApiFailure("ARCHIVE_CONFIG_INVALID", 500, "归档仓库需要数据库与 kernelHome。");
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA_RE = /^[0-9a-f]{64}$/;
const UTC_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

function assertUuid(value: unknown, code: string, message: string): string {
  if (typeof value !== "string" || !UUID_RE.test(value))
    throw new ApiFailure(code, 400, message);
  return value.toLowerCase();
}

function assertRunId(value: unknown): string {
  if (typeof value !== "string" || !UUID_RE.test(value))
    throw new ApiFailure("ARCHIVE_RUN_INVALID", 400, "运行标识无效。");
  return value.toLowerCase();
}

function assertVersion(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw new ApiFailure("ARCHIVE_VERSION_INVALID", 400, "版本号无效。");
  return value;
}

function assertSafeRelativeKey(key: unknown): string {
  if (typeof key !== "string" || !key || key.length > 1200)
    throw new ApiFailure("ARCHIVE_PATH_INVALID", 400, "归档相对键无效。");
  if (key.includes("\0") || key.includes("\\") || key.includes("%"))
    throw new ApiFailure("ARCHIVE_PATH_INVALID", 400, "归档相对键包含非法字符。");
  if (path.isAbsolute(key) || key.startsWith("/") || key.startsWith("~"))
    throw new ApiFailure("ARCHIVE_PATH_INVALID", 400, "归档相对键不能是绝对路径。");
  const segments = key.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === ".."))
    throw new ApiFailure("ARCHIVE_PATH_INVALID", 400, "归档相对键不能越界。");
  return segments.join("/");
}

function accountRoot(kernelHome: string, account: string): string {
  return path.resolve(kernelHome, "swarm-data", account.toLowerCase());
}

async function lstatReal(target: string) {
  try {
    const info = await lstat(target);
    return info;
  } catch {
    return null;
  }
}

/** 逐段 lstat/realpath 校验账户根下的目录，拒绝符号链接。 */
async function assertDirInside(root: string, directory: string): Promise<void> {
  const rootInfo = await lstatReal(root);
  if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory())
    throw new ApiFailure("ARCHIVE_PATH_FORBIDDEN", 403, "归档根目录不可用。");
  const rel = path.relative(root, directory);
  if (rel.startsWith("..") || path.isAbsolute(rel))
    throw new ApiFailure("ARCHIVE_PATH_FORBIDDEN", 403, "归档路径越界。");
  let current = root;
  for (const segment of rel.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const info = await lstatReal(current);
    if (!info || info.isSymbolicLink() || !info.isDirectory())
      throw new ApiFailure("ARCHIVE_PATH_FORBIDDEN", 403, "归档目录不可用或为符号链接。");
  }
  const realRoot = await realpath(root);
  const realDir = await realpath(directory);
  if (realDir !== realRoot && !realDir.startsWith(realRoot + path.sep))
    throw new ApiFailure("ARCHIVE_PATH_FORBIDDEN", 403, "归档目录不在数据根内。");
}

/** 在账户根下逐级安全建目录（先验父级，再逐级 mkdir + lstat）。 */
async function ensureDirNoSymlink(root: string, relDir: string): Promise<string> {
  const safe = relDir ? assertSafeRelativeKey(relDir) : "";
  let rootInfo = await lstatReal(root);
  if (!rootInfo) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    rootInfo = await lstatReal(root);
  }
  if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory())
    throw new ApiFailure("ARCHIVE_PATH_FORBIDDEN", 403, "归档根目录不可用。");
  let current = root;
  for (const segment of safe.split("/").filter(Boolean)) {
    current = path.join(current, segment);
    const existing = await lstatReal(current);
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isDirectory())
        throw new ApiFailure("ARCHIVE_PATH_FORBIDDEN", 403, "归档目录不可用或为符号链接。");
      continue;
    }
    await mkdir(current, { mode: 0o700 }).catch((error) => {
      if ((error as { code?: string })?.code !== "EEXIST") throw error;
    });
    const info = await lstatReal(current);
    if (!info || info.isSymbolicLink() || !info.isDirectory())
      throw new ApiFailure("ARCHIVE_PATH_FORBIDDEN", 403, "归档目录不可用或为符号链接。");
  }
  await assertDirInside(root, current);
  return current;
}

async function openRegularNoFollow(
  boundary: string,
  absolute: string,
  options: { allowHardLinks?: boolean; bufferLimit?: number } = {},
): Promise<{
  handle: import("node:fs/promises").FileHandle;
  size: number;
  sha256: string;
  buffer?: Buffer;
}> {
  const rel = path.relative(boundary, absolute);
  if (rel.startsWith("..") || path.isAbsolute(rel))
    throw new ApiFailure("ARCHIVE_PATH_FORBIDDEN", 403, "归档路径越界。");
  await assertDirInside(boundary, path.dirname(absolute));
  const info = await lstatReal(absolute);
  if (!info) throw new ApiFailure("ARCHIVE_MISSING", 404, "归档文件不存在。");
  if (info.isSymbolicLink() || !info.isFile())
    throw new ApiFailure("ARCHIVE_PATH_FORBIDDEN", 403, "归档对象不能是符号链接或特殊文件。");
  let handle: import("node:fs/promises").FileHandle;
  try {
    handle = await open(absolute, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch {
    throw new ApiFailure("ARCHIVE_PATH_FORBIDDEN", 403, "归档对象无法无跟随打开。");
  }
  try {
    const statInfo = await handle.stat();
    if (!statInfo.isFile()) throw new ApiFailure("ARCHIVE_PATH_FORBIDDEN", 403, "归档对象不是普通文件。");
    if (!options.allowHardLinks && statInfo.nlink > 1)
      throw new ApiFailure("ARCHIVE_PATH_FORBIDDEN", 403, "导入对象不允许硬链接。");
    if (statInfo.dev !== info.dev || statInfo.ino !== info.ino)
      throw new ApiFailure("ARCHIVE_PATH_FORBIDDEN", 403, "归档对象在打开期间被替换。");
    // 同一 FD 计算哈希，读回仍用同一 FD；超过缓存上限不保留整件内存。
    const hash = createHash("sha256");
    const chunks: Buffer[] = [];
    const bufferLimit = options.bufferLimit ?? 4 * 1024 * 1024;
    let buffered = 0;
    let total = 0;
    const buffer = Buffer.alloc(64 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, total);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
      total += bytesRead;
      if (bufferLimit > 0 && buffered + bytesRead <= bufferLimit) {
        chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
        buffered += bytesRead;
      } else {
        chunks.length = 0;
        buffered = bufferLimit + 1;
      }
    }
    const sha256 = hash.digest("hex");
    if (bufferLimit > 0 && buffered === total)
      return { handle, size: total, sha256, buffer: Buffer.concat(chunks) };
    return { handle, size: total, sha256 };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

async function readRelativeBuffer(
  boundary: string,
  relKey: string,
  options: { allowHardLinks?: boolean } = {},
): Promise<Buffer> {
  const safe = assertSafeRelativeKey(relKey);
  const abs = path.resolve(boundary, safe);
  if (!abs.startsWith(boundary + path.sep))
    throw new ApiFailure("ARCHIVE_PATH_FORBIDDEN", 403, "归档路径越界。");
  const opened = await openRegularNoFollow(boundary, abs, options);
  try {
    if (opened.buffer) return opened.buffer;
    const chunks: Buffer[] = [];
    const buffer = Buffer.alloc(64 * 1024);
    let position = 0;
    for (;;) {
      const { bytesRead } = await opened.handle.read(buffer, 0, buffer.length, position);
      if (!bytesRead) break;
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
      position += bytesRead;
    }
    return Buffer.concat(chunks);
  } finally {
    await opened.handle.close().catch(() => undefined);
  }
}

function packBaseKey(dossierId: string, runId: string, version: number): string {
  return `research/RSCH-${dossierId}/${runId}/v${version}`;
}
export function junkBaseKey(dossierId: string, runId: string): string {
  return `junk/RSCH-${dossierId}/${runId}`;
}
export function packKeyOf(dossierId: string, runId: string, version: number): string {
  return packBaseKey(dossierId, runId, version);
}

function itemDownloadUrl(runId: string, version: number, itemId: string, sidecar?: string): string {
  const base = `/v1/swarm/runs/${runId}/evidence-packs/${version}/items/${itemId}`;
  return sidecar ? `${base}?sidecar=${encodeURIComponent(sidecar)}` : base;
}

function reportRefOf(runId: string, version: number): string {
  return `/v1/swarm/runs/${runId}/report?version=${version}`;
}

export function evidenceItemId(input: {
  runId: string;
  targetId: string | null;
  requirementId: string | null;
  evidenceId: string | null;
  docId: string | null;
  probeId: string | null;
  kind: string;
  sha256: string;
}): string {
  return createHash("sha256")
    .update(
      canonicalContractJson([
        input.runId,
        input.targetId,
        input.requirementId,
        input.evidenceId,
        input.docId,
        input.probeId,
        input.kind,
        input.sha256,
      ]),
    )
    .digest("hex");
}

const ITEM_KINDS = new Set([
  "direct_pdf",
  "git_repo",
  "captioned_video",
  "high_res_image",
  "geo_point",
  "readable_webpage",
  "document",
  "receipt",
]);
const SIDECAR_NAMES = new Set([
  "toc",
  "pages.jsonl",
  "meta",
  "tree",
  "snippets",
  "transcript",
  "content.md",
  "headings",
]);
const SOURCE_TIERS = new Set(["official", "ota_platform", "user_experience", "academic", "unknown"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validateManifest(
  raw: unknown,
  expected: {
    runId: string;
    dossierId: string;
    version: number;
    freezeSeq: number;
  },
): EvidencePackManifest {
  const fail = (message: string): never => {
    throw new ApiFailure("ARCHIVE_MANIFEST_INVALID", 503, `证据包清单损坏：${message}`);
  };
  if (!isPlainRecord(raw)) fail("manifest 不是对象");
  const manifest = raw as Record<string, unknown>;
  if (manifest.schemaVersion !== 1) fail("schemaVersion 必须为 1");
  if (manifest.runId !== expected.runId) fail("runId 不匹配");
  if (manifest.dossierId !== expected.dossierId) fail("dossierId 不匹配");
  if (
    typeof manifest.version !== "number" ||
    !Number.isSafeInteger(manifest.version) ||
    manifest.version < 1 ||
    manifest.version !== expected.version
  )
    fail("version 不匹配");
  if (
    typeof manifest.freezeSeq !== "number" ||
    !Number.isSafeInteger(manifest.freezeSeq) ||
    manifest.freezeSeq < 0 ||
    manifest.freezeSeq !== expected.freezeSeq
  )
    fail("freezeSeq 不匹配");
  if (typeof manifest.createdAt !== "string" || !UTC_ISO_RE.test(manifest.createdAt) || !Number.isFinite(Date.parse(manifest.createdAt)))
    fail("createdAt 必须是 UTC ISO 时间");
  if (manifest.reportRef !== reportRefOf(expected.runId, expected.version))
    fail("reportRef 不是受控地址");
  if (!Array.isArray(manifest.items)) fail("items 必须是数组");
  const items = manifest.items as unknown[];
  const seenIds = new Set<string>();
  let previousId = "";
  for (let index = 0; index < items.length; index += 1) {
    const rawItem = items[index];
    if (!isPlainRecord(rawItem)) fail(`items[${index}] 不是对象`);
    const item = rawItem as Record<string, unknown>;
    if (typeof item.itemId !== "string" || !SHA_RE.test(item.itemId))
      fail(`items[${index}].itemId 非法`);
    const itemId = item.itemId as string;
    if (seenIds.has(itemId)) fail("itemId 重复");
    if (items.length > 1 && index > 0 && itemId <= previousId)
      fail("items 未按 itemId 排序");
    seenIds.add(itemId);
    previousId = itemId;
    if (typeof item.kind !== "string" || !ITEM_KINDS.has(item.kind))
      fail(`items[${index}].kind 非法`);
    for (const key of ["sourceUrl", "finalUrl", "landingUrl", "publishedAt", "tag"] as const) {
      if (item[key] !== undefined && item[key] !== null && typeof item[key] !== "string")
        fail(`items[${index}].${key} 类型非法`);
    }
    if (
      item.evidenceId === null &&
      item.docId === null &&
      item.probeId === null
    )
      fail(`items[${index}] 三种引用不能全空`);
    for (const key of ["evidenceId", "docId", "probeId", "targetId", "requirementId"] as const) {
      if (item[key] !== null && typeof item[key] !== "string")
        fail(`items[${index}].${key} 必须是字符串或 null`);
    }
    for (const key of ["sourceUrl", "finalUrl", "landingUrl"] as const) {
      const urlVal = item[key];
      if (urlVal && urlVal !== null && urlVal !== undefined) {
        const text = String(urlVal);
        if (!/^https?:\/\//i.test(text)) fail(`${key} 必须是公开 HTTP(S) URL`);
      }
    }
    if (typeof item.sha256 !== "string" || !SHA_RE.test(item.sha256))
      fail(`items[${index}].sha256 非法`);
    if (typeof item.bytes !== "number" || !Number.isSafeInteger(item.bytes) || item.bytes < 0)
      fail(`items[${index}].bytes 非法`);
    if (typeof item.mime !== "string" || !item.mime) fail(`items[${index}].mime 非法`);
    if (typeof item.fetchedAt !== "string" || !UTC_ISO_RE.test(item.fetchedAt) || !Number.isFinite(Date.parse(item.fetchedAt)))
      fail(`items[${index}].fetchedAt 非法`);
    if (item.publishedAt !== undefined && item.publishedAt !== null) {
      if (typeof item.publishedAt !== "string" || !UTC_ISO_RE.test(item.publishedAt) || !Number.isFinite(Date.parse(item.publishedAt)))
        fail(`items[${index}].publishedAt 非法`);
    }
    if (item.sourceTier !== undefined && item.sourceTier !== null) {
      if (typeof item.sourceTier !== "string" || !SOURCE_TIERS.has(item.sourceTier))
        fail(`items[${index}].sourceTier 非法`);
    }
    if (!isPlainRecord(item.measurements)) fail(`items[${index}].measurements 必须是对象`);
    const expectedDownload = itemDownloadUrl(expected.runId, expected.version, String(item.itemId));
    if (item.downloadUrl !== expectedDownload) fail(`items[${index}].downloadUrl 不是受控地址`);
    const computedId = evidenceItemId({
      runId: expected.runId,
      targetId: item.targetId === null ? null : String(item.targetId),
      requirementId: item.requirementId === null ? null : String(item.requirementId),
      evidenceId: item.evidenceId === null ? null : String(item.evidenceId),
      docId: item.docId === null ? null : String(item.docId),
      probeId: item.probeId === null ? null : String(item.probeId),
      kind: String(item.kind),
      sha256: String(item.sha256),
    });
    if (computedId !== itemId) fail(`items[${index}].itemId 与内容摘要不一致`);
    if (item.sidecars !== undefined) {
      if (!Array.isArray(item.sidecars)) fail(`items[${index}].sidecars 必须是数组`);
      const sidecarList = item.sidecars as unknown[];
      const names = new Set<string>();
      for (let sidecarIndex = 0; sidecarIndex < sidecarList.length; sidecarIndex += 1) {
        const rawSidecar = sidecarList[sidecarIndex];
        if (!isPlainRecord(rawSidecar)) fail(`items[${index}].sidecars[${sidecarIndex}] 不是对象`);
        const sidecar = rawSidecar as Record<string, unknown>;
        if (typeof sidecar.name !== "string" || !SIDECAR_NAMES.has(sidecar.name))
          fail(`items[${index}].sidecars[${sidecarIndex}].name 非法`);
        const sidecarName = sidecar.name as string;
        if (names.has(sidecarName)) fail(`items[${index}].sidecars 名称重复`);
        names.add(sidecarName);
        if (typeof sidecar.sha256 !== "string" || !SHA_RE.test(sidecar.sha256))
          fail(`items[${index}].sidecars[${sidecarIndex}].sha256 非法`);
        if (
          typeof sidecar.bytes !== "number" ||
          !Number.isSafeInteger(sidecar.bytes) ||
          sidecar.bytes < 0
        )
          fail(`items[${index}].sidecars[${sidecarIndex}].bytes 非法`);
        if (typeof sidecar.mime !== "string" || !sidecar.mime)
          fail(`items[${index}].sidecars[${sidecarIndex}].mime 非法`);
        if (
          sidecar.downloadUrl !==
          itemDownloadUrl(expected.runId, expected.version, String(item.itemId), String(sidecar.name))
        )
          fail(`items[${index}].sidecars[${sidecarIndex}].downloadUrl 不是受控地址`);
      }
    }
  }
  return manifest as EvidencePackManifest;
}

async function loadPackContext(
  key: PackKey,
): Promise<{
  account: string;
  runId: string;
  dossierId: string;
  version: number;
  delivery: Record<string, unknown>;
  frozen: Frozen;
  manifest: EvidencePackManifest;
  archiveRoot: string;
  packKey: string;
}> {
  const deps = archiveDeps();
  const account = assertUuid(key.account, "ARCHIVE_ACCOUNT_INVALID", "账户标识无效。");
  const runId = assertRunId(key.runId);
  const version = assertVersion(key.version);
  const info = await deps.database.withAccount(account, async (client) => {
    const run = (
      await client.query(
        "select dossier_id from swarm_run where account_id=$1 and run_id=$2",
        [account, runId],
      )
    ).rows[0] as { dossier_id?: string } | undefined;
    if (!run?.dossier_id) throw new ApiFailure("PACK_NOT_FOUND", 404, "找不到这次运行。");
    const dossierId = assertUuid(run.dossier_id, "PACK_NOT_FOUND", "找不到这次运行。");
    const delivery = (
      await client.query(
        `select version, freeze_seq, report, contract_result, frozen, pack_key, junk_key,
                archive_state, published_at
           from swarm_delivery where account_id=$1 and run_id=$2 and version=$3`,
        [account, runId, version],
      )
    ).rows[0] as Record<string, unknown> | undefined;
    if (!delivery) throw new ApiFailure("PACK_NOT_FOUND", 404, "证据包版本不存在。");
    return { dossierId, delivery };
  });
  const expectedPack = packBaseKey(info.dossierId, runId, version);
  if (String(info.delivery.pack_key) !== expectedPack)
    throw new ApiFailure("ARCHIVE_MANIFEST_INVALID", 503, "交付记录里的包键与账本不一致。");
  const rawFrozen = info.delivery.frozen;
  const frozen =
    typeof rawFrozen === "string" ? (JSON.parse(rawFrozen) as Frozen) : (rawFrozen as Frozen);
  if (!isPlainRecord(frozen)) throw new ApiFailure("ARCHIVE_MANIFEST_INVALID", 503, "冻结记录损坏。");
  const manifest = validateManifest(frozen.manifest, {
    runId,
    dossierId: info.dossierId,
    version,
    freezeSeq: Number(info.delivery.freeze_seq ?? frozen.manifest?.freezeSeq ?? -1),
  });
  const root = accountRoot(deps.kernelHome, account);
  return {
    account,
    runId,
    dossierId: info.dossierId,
    version,
    delivery: info.delivery,
    frozen,
    manifest,
    archiveRoot: root,
    packKey: expectedPack,
  };
}

export async function readManifest(key: PackKey): Promise<EvidencePackManifest> {
  const ctx = await loadPackContext(key);
  const manifestPath = `${ctx.packKey}/manifest.json`;
  let rawText: string;
  try {
    const bytes = await readRelativeBuffer(ctx.archiveRoot, manifestPath, { allowHardLinks: true });
    rawText = bytes.toString("utf8");
  } catch (error) {
    if (error instanceof ApiFailure && error.code === "ARCHIVE_MISSING")
      throw new ApiFailure("PACK_MANIFEST_MISSING", 503, "证据包清单文件缺失。");
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new ApiFailure("ARCHIVE_MANIFEST_INVALID", 503, "证据包清单不是有效 JSON。");
  }
  const manifest = validateManifest(parsed, {
    runId: ctx.runId,
    dossierId: ctx.dossierId,
    version: ctx.version,
    freezeSeq: ctx.manifest.freezeSeq,
  });
  // 与冻结快照比对摘要/条目，防止同名不同包被替换。
  if (canonicalContractJson(manifest) !== canonicalContractJson(ctx.frozen.manifest))
    throw new ApiFailure("ARCHIVE_MANIFEST_INVALID", 503, "证据包清单与冻结快照不一致。");
  return manifest;
}

export async function openPackItem(
  key: PackKey,
  itemId: string,
  sidecar?: EvidencePackSidecar["name"],
): Promise<{ body: ReadableStream<Uint8Array>; mime: string; bytes: number; sha256: string }> {
  const manifest = await readManifest(key);
  const item = manifest.items.find((entry) => entry.itemId === itemId);
  if (!item) throw new ApiFailure("PACK_ITEM_NOT_FOUND", 404, "证据包条目不存在。");
  let sha256 = item.sha256;
  let bytes = item.bytes;
  let mime = item.mime;
  if (sidecar) {
    const found = (item.sidecars ?? []).find((entry) => entry.name === sidecar);
    if (!found) throw new ApiFailure("PACK_ITEM_NOT_FOUND", 404, "条目没有这个派生件。");
    sha256 = found.sha256;
    bytes = found.bytes;
    mime = found.mime;
  }
  const ctx = await loadPackContext(key);
  const blobKey = `${ctx.packKey}/blobs/${sha256}`;
  const abs = path.resolve(ctx.archiveRoot, blobKey);
  if (!abs.startsWith(ctx.archiveRoot + path.sep))
    throw new ApiFailure("ARCHIVE_PATH_FORBIDDEN", 403, "归档路径越界。");
  let opened: Awaited<ReturnType<typeof openRegularNoFollow>>;
  try {
    opened = await openRegularNoFollow(ctx.archiveRoot, abs, { allowHardLinks: true, bufferLimit: 0 });
  } catch (error) {
    if (error instanceof ApiFailure && error.code === "ARCHIVE_MISSING")
      throw new ApiFailure("ARCHIVE_CORRUPT", 503, "证据包原件缺失。");
    throw error;
  }
  if (opened.size !== bytes || opened.sha256 !== sha256) {
    await opened.handle.close().catch(() => undefined);
    throw new ApiFailure("ARCHIVE_CORRUPT", 503, "证据包文件摘要或大小不匹配。");
  }
  const stream = opened.handle.createReadStream({ autoClose: true, start: 0 });
  const body = Readable.toWeb(stream) as ReadableStream<Uint8Array>;
  return { body, mime, bytes, sha256 };
}

/** 发布动作前校验 DB 账本；供 API 层判断 published 用。 */
export async function getDeliveryArchiveState(
  account: string,
  runId: string,
  version: number,
): Promise<"pending" | "published" | "failed" | null> {
  const deps = archiveDeps();
  const acct = assertUuid(account, "ARCHIVE_ACCOUNT_INVALID", "账户标识无效。");
  const run = assertRunId(runId);
  const ver = assertVersion(version);
  return deps.database.withAccount(acct, async (client) => {
    const row = (
      await client.query(
        `select archive_state from swarm_delivery
          where account_id=$1 and run_id=$2 and version=$3`,
        [acct, run, ver],
      )
    ).rows[0] as { archive_state?: string } | undefined;
    if (!row?.archive_state) return null;
    return row.archive_state as "pending" | "published" | "failed";
  });
}

// ── 冻结输入：closure / manifest / junk 清单 ───────────────────────────

function isoUtc(value: unknown, fallback = new Date().toISOString()): string {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString();
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return fallback;
}

function jsonSafe(value: unknown, depth = 0): any {
  if (depth > 10) return null;
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map((entry) => jsonSafe(entry, depth + 1));
  if (isPlainRecord(value)) {
    const out: Record<string, any> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue;
      out[key] = jsonSafe(entry, depth + 1);
    }
    return out;
  }
  return null;
}

function sanitizeProbeMeasurements(measurements: Record<string, any>): Record<string, any> {
  const blocked = new Set([
    "files",
    "storageKey",
    "storage_key",
    "snapshotStorageKey",
    "snapshot",
    "treeSnapshot",
    "raw",
    "rawBytes",
    "subtitleSample",
    "transcript",
    "cues",
    "textSample",
    "excerpt",
  ]);
  const out: Record<string, any> = {};
  for (const [key, value] of Object.entries(measurements ?? {})) {
    if (blocked.has(key)) continue;
    if (key === "headings" || key === "toc") {
      out[`${key}Count`] = Array.isArray(value) ? value.length : 0;
      continue;
    }
    out[key] = jsonSafe(value);
  }
  return out;
}

function activeStorageKeyOf(originalKey: string, runId: string): string | null {
  const prefix = `active/${runId}/`;
  if (!originalKey.startsWith(prefix)) return null;
  return assertSafeRelativeKey(originalKey.slice(prefix.length));
}

function sha256HexOf(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function readActiveBytes(
  root: string,
  account: string,
  runId: string,
  storageKey: string,
): Promise<Buffer | null> {
  const safe = assertSafeRelativeKey(storageKey);
  const abs = path.resolve(root, "active", runId, safe);
  const activeRoot = path.resolve(root, "active", runId);
  if (!abs.startsWith(activeRoot + path.sep)) return null;
  const info = await lstatReal(abs);
  if (!info) return null;
  if (info.isSymbolicLink() || !info.isFile())
    throw new ApiFailure("ARCHIVE_PATH_FORBIDDEN", 403, "运行期对象不能是符号链接。");
  try {
    const opened = await openRegularNoFollow(activeRoot, abs);
    try {
      if (opened.buffer) return opened.buffer;
      const chunks: Buffer[] = [];
      const buffer = Buffer.alloc(64 * 1024);
      let position = 0;
      for (;;) {
        const { bytesRead } = await opened.handle.read(buffer, 0, buffer.length, position);
        if (!bytesRead) break;
        chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
        position += bytesRead;
      }
      return Buffer.concat(chunks);
    } finally {
      await opened.handle.close().catch(() => undefined);
    }
  } catch (error) {
    if (error instanceof ApiFailure && error.code === "ARCHIVE_MISSING") return null;
    throw error;
  }
}

async function readPublishedObjectBytes(
  account: string,
  runId: string,
  storageKey: string,
  client?: pg.PoolClient,
): Promise<Buffer | null> {
  const deps = archiveDeps();
  const root = accountRoot(deps.kernelHome, account);
  const active = await readActiveBytes(root, account, runId, storageKey);
  if (active) return active;
  const originalKey = `active/${runId}/${storageKey}`;
  const query = async (inner: pg.PoolClient) => {
    const rows = (
      await inner.query(
        `select version, frozen from swarm_delivery
          where account_id=$1 and run_id=$2 and archive_state='published'
          order by version desc limit 10`,
        [account, runId],
      )
    ).rows as Array<{ version: number; frozen: unknown }>;
    for (const row of rows) {
      const frozen = typeof row.frozen === "string" ? (JSON.parse(row.frozen) as Frozen) : (row.frozen as Frozen);
      const objects = Array.isArray(frozen?.objects) ? frozen.objects : [];
      const found = objects.find((object) => object.originalKey === originalKey);
      if (found) {
        const junk = Array.isArray(frozen?.junk) ? frozen.junk : [];
        const junkEntry = junk.find((entry) => entry.originalKey === originalKey);
        const archiveKey =
          junkEntry?.archiveKey && junkEntry.reason !== "shared"
            ? junkEntry.archiveKey
            : `${packBaseKey(frozen.manifest?.dossierId ?? "", runId, Number(row.version))}/blobs/${found.sha256}`;
        return archiveKey;
      }
    }
    return null;
  };
  const archiveKey = client
    ? await query(client)
    : await deps.database.withAccount(account, (inner) => query(inner));
  if (!archiveKey) return null;
  try {
    return await readRelativeBuffer(root, archiveKey, { allowHardLinks: true });
  } catch (error) {
    if (error instanceof ApiFailure && (error.code === "ARCHIVE_MISSING" || error.code === "PACK_NOT_FOUND"))
      return null;
    throw error;
  }
}

async function listActiveRunFiles(
  root: string,
  runId: string,
): Promise<Array<{ storageKey: string; originalKey: string; absPath: string; bytes: number }>> {
  const activeRoot = path.resolve(root, "active", runId);
  const rootInfo = await lstatReal(activeRoot);
  if (!rootInfo) return [];
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory())
    throw new ApiFailure("ARCHIVE_PATH_FORBIDDEN", 403, "运行期目录不可用或为符号链接。");
  const boundary = path.resolve(root, "active");
  await assertDirInside(boundary, activeRoot);
  const out: Array<{ storageKey: string; originalKey: string; absPath: string; bytes: number }> = [];
  const walk = async (dir: string, relDir: string) => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const info = await lstatReal(abs);
      if (!info) continue;
      if (info.isSymbolicLink())
        throw new ApiFailure("ARCHIVE_PATH_FORBIDDEN", 403, "运行期目录里不允许符号链接。");
      if (info.isDirectory()) {
        await walk(abs, rel);
        continue;
      }
      if (!info.isFile()) continue;
      out.push({
        storageKey: rel,
        originalKey: `active/${runId}/${rel}`,
        absPath: abs,
        bytes: info.size,
      });
    }
  };
  await walk(activeRoot, "");
  return out;
}

async function writeActiveObject(
  root: string,
  account: string,
  runId: string,
  bytes: Buffer,
): Promise<{ hash: string; storageKey: string; mimeType: string; bytes: number }> {
  const hash = sha256HexOf(bytes);
  const relKey = `assets/sha256/${hash.slice(0, 2)}/${hash}.json`;
  const relDir = `active/${runId}/assets/sha256/${hash.slice(0, 2)}`;
  const dir = await ensureDirNoSymlink(root, relDir);
  const target = path.join(dir, `${hash}.json`);
  const existing = await lstatReal(target);
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile())
      throw new ApiFailure("ARCHIVE_PATH_FORBIDDEN", 403, "CAS 对象不可用。");
  } else {
    const temporary = path.join(dir, `.${hash}.${randomUUID()}.tmp`);
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, target);
  }
  return { hash, storageKey: relKey, mimeType: "application/json", bytes: bytes.length };
}

type ManifestBuildItem = Omit<EvidencePackItem, "itemId" | "downloadUrl" | "sidecars"> & {
  sidecars?: Array<Omit<EvidencePackSidecar, "downloadUrl">>;
};

export async function buildFrozenBundle(
  client: pg.PoolClient,
  input: {
    account: string;
    runId: string;
    dossierId: string;
    version: number;
    freezeSeq: number;
    matrix: GapMatrix;
    lanes: Lane[];
    report: SwarmReport;
    contract: SwarmContract;
  },
): Promise<{ frozen: Frozen; items: EvidencePackItem[] }> {
  const deps = archiveDeps();
  const account = assertUuid(input.account, "ARCHIVE_ACCOUNT_INVALID", "账户标识无效。");
  const runId = assertRunId(input.runId);
  const dossierId = assertUuid(input.dossierId, "ARCHIVE_DOSSIER_INVALID", "档案标识无效。");
  const version = assertVersion(input.version);
  const root = accountRoot(deps.kernelHome, account);
  const createdAt = new Date().toISOString();
  const reportRef = reportRefOf(runId, version);
  const packBase = packBaseKey(dossierId, runId, version);
  const junkBase = junkBaseKey(dossierId, runId);

  const claimRows = (
    await client.query(
      `select * from swarm_claim where account_id=$1 and run_id=$2 order by id, version asc`,
      [account, runId],
    )
  ).rows as Array<Record<string, any>>;
  const latestClaims = new Map<string, Record<string, any>>();
  for (const row of claimRows) latestClaims.set(String(row.id), row);
  const includedClaims = [...latestClaims.values()].map((row) => ({
    id: String(row.id),
    version: Number(row.version),
    taskId: row.task_id ? String(row.task_id) : null,
    author: String(row.author ?? "lead"),
    routeId: row.route_id ? String(row.route_id) : null,
    round: Number(row.round ?? 0),
  }));
  const reviewRows = (
    await client.query(
      `select * from swarm_review where account_id=$1 and run_id=$2 order by created_at asc, id asc`,
      [account, runId],
    )
  ).rows as Array<Record<string, any>>;
  const includedReviewRows = reviewRows.filter((row) =>
    latestClaims.has(String(row.claim_id)),
  );
  const reviewIds = includedReviewRows.map((row) => String(row.id));
  // conflictRefs 可能引用另一条 claim 或证据；把引用到的 claim 也纳入闭包。
  const conflictClaimIds = new Set<string>();
  for (const row of includedReviewRows) {
    const refsRaw = row.conflict_refs;
    const parsed = typeof refsRaw === "string" ? JSON.parse(refsRaw || "[]") : refsRaw;
    if (Array.isArray(parsed))
      for (const ref of parsed) {
        if (claimRows.some((claim) => String(claim.id) === String(ref)))
          conflictClaimIds.add(String(ref));
      }
  }
  for (const id of conflictClaimIds) {
    if (!latestClaims.has(id)) {
      const found = claimRows.filter((row) => String(row.id) === id).at(-1);
      if (found) {
        latestClaims.set(id, found);
        includedClaims.push({
          id,
          version: Number(found.version),
          taskId: found.task_id ? String(found.task_id) : null,
          author: String(found.author ?? "lead"),
          routeId: found.route_id ? String(found.route_id) : null,
          round: Number(found.round ?? 0),
        });
      }
    }
  }
  const claimVersionKey = new Set(includedClaims.map((claim) => `${claim.id}:${claim.version}`));
  const links = (
    await client.query(
      `select claim_id, claim_version, evidence_id from swarm_claim_evidence
        where account_id=$1 and run_id=$2`,
      [account, runId],
    )
  ).rows as Array<{ claim_id: string; claim_version: number; evidence_id: string }>;
  const evidenceIds = new Set<string>();
  for (const link of links) {
    if (claimVersionKey.has(`${link.claim_id}:${link.claim_version}`))
      evidenceIds.add(String(link.evidence_id));
  }
  for (const row of includedReviewRows) {
    const list = Array.isArray(row.evidence_ids) ? row.evidence_ids : [];
    for (const id of list) evidenceIds.add(String(id));
    const refsRaw = row.conflict_refs;
    const parsed = typeof refsRaw === "string" ? JSON.parse(refsRaw || "[]") : refsRaw;
    if (Array.isArray(parsed))
      for (const id of parsed) {
        if (String(id).length === 36) evidenceIds.add(String(id));
      }
  }
  const evidenceRows = evidenceIds.size
    ? (
        await client.query(
          `select * from swarm_evidence where account_id=$1 and run_id=$2 and id::text = any($3::text[])`,
          [account, runId, [...evidenceIds]],
        )
      ).rows
    : [];
  const evidenceById = new Map<string, Record<string, any>>();
  for (const row of evidenceRows) evidenceById.set(String(row.id), row);
  const probeIds = new Set<string>();
  for (const row of evidenceRows) if (row.probe_id) probeIds.add(String(row.probe_id));
  const probeRows = probeIds.size
    ? (
        await client.query(
          `select * from swarm_probe where account_id=$1 and run_id=$2 and id::text = any($3::text[])`,
          [account, runId, [...probeIds]],
        )
      ).rows
    : [];
  const probeById = new Map<string, Record<string, any>>();
  for (const row of probeRows) probeById.set(String(row.id), row);
  const requirementsByKind = new Map(
    (input.contract.assetRequirements ?? []).map((req) => [req.id, req]),
  );
  const docIds = new Set<string>();
  for (const row of evidenceRows) if (row.doc_id) docIds.add(String(row.doc_id));
  for (const probe of probeRows) {
    const m = parseJsonObj(probe.measurements);
    if (m.observed?.docId || m.docId) docIds.add(String(m.observed?.docId ?? m.docId));
    if (m.landingDocId) docIds.add(String(m.landingDocId));
  }
  const docRows = docIds.size
    ? (
        await client.query(
          `select * from swarm_document where account_id=$1 and run_id=$2 and doc_id = any($3::text[])`,
          [account, runId, [...docIds]],
        )
      ).rows
    : [];
  const docById = new Map<string, Record<string, any>>();
  for (const row of docRows) docById.set(String(row.doc_id), row);
  const evidenceTiers = new Map<string, string>();
  if (evidenceRows.length) {
    const metaRows = (
      await client.query(
        `select ref_id, data from swarm_meta
          where account_id=$1 and run_id=$2 and kind='evidence'
            and ref_id = any($3::text[])`,
        [account, runId, evidenceRows.map((row) => String(row.id))],
      )
    ).rows as Array<{ ref_id: string; data: unknown }>;
    for (const row of metaRows) {
      const tier = parseJsonObj(row.data).sourceTier;
      if (typeof tier === "string" && SOURCE_TIERS.has(tier))
        evidenceTiers.set(String(row.ref_id), tier);
    }
  }
  const receiptIds = new Set<string>();
  for (const probe of probeRows) if (probe.receipt_id) receiptIds.add(String(probe.receipt_id));
  const receiptRows = receiptIds.size
    ? (
        await client.query(
          `select id, op, member, route_id, task_id, parent_id, normalized_key, observed_at, details
             from swarm_receipt where account_id=$1 and run_id=$2 and id = any($3::text[])`,
          [account, runId, [...receiptIds]],
        )
      ).rows
    : [];
  const receiptById = new Map<string, Record<string, any>>();
  for (const row of receiptRows) receiptById.set(String(row.id), row);

  const selectedObjects = new Map<
    string,
    { originalKey: string; sha256: string; bytes: number; selected: boolean }
  >();
  const manifestBuildItems: EvidencePackItem[] = [];
  const addSelectedObject = (
    storageKey: string,
    sha256: string,
    bytes: number,
  ) => {
    const originalKey = `active/${runId}/${assertSafeRelativeKey(storageKey)}`;
    selectedObjects.set(originalKey, {
      originalKey,
      sha256,
      bytes,
      selected: true,
    });
  };
  const buildItem = (
    spec: Omit<ManifestBuildItem, "sidecars"> & {
      sidecars?: Array<Omit<EvidencePackSidecar, "downloadUrl">>;
    },
  ): EvidencePackItem => {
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
    const sidecars = spec.sidecars?.map((sidecar) => ({
      ...sidecar,
      downloadUrl: itemDownloadUrl(runId, version, itemId, sidecar.name),
    }));
    return {
      ...spec,
      itemId,
      downloadUrl: itemDownloadUrl(runId, version, itemId),
      ...(sidecars && sidecars.length ? { sidecars } : {}),
    } as EvidencePackItem;
  };
  const addReceiptItem = async (
    payload: Record<string, unknown>,
    base: {
      evidenceId: string | null;
      docId: string | null;
      probeId: string | null;
      targetId: string | null;
      requirementId: string | null;
      tag?: string;
      sourceUrl: string | null;
      finalUrl: string | null;
      fetchedAt: string;
      measurements: Record<string, unknown>;
    },
  ) => {
    const bytes = Buffer.from(JSON.stringify(jsonSafe(payload), null, 2), "utf8");
    const stored = await writeActiveObject(root, account, runId, bytes);
    addSelectedObject(stored.storageKey, stored.hash, stored.bytes);
    manifestBuildItems.push(
      buildItem({
        kind: "receipt",
        evidenceId: base.evidenceId,
        docId: base.docId,
        probeId: base.probeId,
        targetId: base.targetId,
        requirementId: base.requirementId,
        ...(base.tag ? { tag: base.tag } : {}),
        sourceUrl: base.sourceUrl,
        finalUrl: base.finalUrl,
        sha256: stored.hash,
        mime: "application/json",
        bytes: stored.bytes,
        fetchedAt: isoUtc(base.fetchedAt, createdAt),
        measurements: jsonSafe(base.measurements),
      }),
    );
  };

  const falsifiedClaimIds = new Set(
    includedClaims
      .filter((claim) => String(latestClaims.get(claim.id)?.status ?? "") === "falsified")
      .map((claim) => claim.id),
  );
  const reviewEvidenceIds = new Set<string>();
  for (const row of includedReviewRows) {
    if (Array.isArray(row.evidence_ids))
      for (const id of row.evidence_ids) reviewEvidenceIds.add(String(id));
    const refsRaw = row.conflict_refs;
    for (const ref of Array.isArray(refsRaw) ? refsRaw : []) reviewEvidenceIds.add(String(ref));
  }
  const falsifiedOnlyEvidence = new Set<string>();
  for (const link of links) {
    if (!claimVersionKey.has(`${link.claim_id}:${link.claim_version}`)) continue;
    if (!falsifiedClaimIds.has(String(link.claim_id))) continue;
    const evidenceId = String(link.evidence_id);
    if (reviewEvidenceIds.has(evidenceId)) continue;
    const hasActiveClaim = links.some(
      (other) =>
        String(other.evidence_id) === evidenceId &&
        claimVersionKey.has(`${other.claim_id}:${other.claim_version}`) &&
        !falsifiedClaimIds.has(String(other.claim_id)),
    );
    if (!hasActiveClaim) falsifiedOnlyEvidence.add(evidenceId);
  }
  const evidenceList = [...evidenceById.values()]
    .filter((row) => !falsifiedOnlyEvidence.has(String(row.id)))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const documentItemDocIds = new Set<string>();
  for (const evidence of evidenceList) {
    const probe = evidence.probe_id ? probeById.get(String(evidence.probe_id)) : undefined;
    const measurements = parseJsonObj(probe?.measurements);
    const observed = parseJsonObj(measurements.observed);
    const requirementId = probe ? String(probe.requirement_id ?? "global") : null;
    const requirement =
      requirementId && requirementId !== "global"
        ? requirementsByKind.get(requirementId)
        : undefined;
    const targetKey = probe ? String(probe.target_key ?? "__global__") : null;
    const targetId = targetKey && targetKey !== "__global__" ? targetKey : null;
    const docId =
      (evidence.doc_id ? String(evidence.doc_id) : null) ??
      (observed.docId ? String(observed.docId) : null) ??
      (measurements.docId ? String(measurements.docId) : null);
    if (docId && !documentItemDocIds.has(docId)) documentItemDocIds.add(docId);
    const fetchedAt = isoUtc(probe?.observed_at ?? evidence.observed_at, createdAt);
    if (probe) {
      const files = parseJsonObj(measurements.files);
      const primary = parseJsonObj(files.primary);
      const sidecarsObj = parseJsonObj(files.sidecars);
      const probeKind = String(measurements.kind ?? "");
      const kindCandidate =
        requirement?.kind ??
        (["direct_pdf", "git_repo", "captioned_video", "high_res_image", "geo_point", "readable_webpage"].includes(
          probeKind,
        )
          ? (probeKind as EvidencePackItem["kind"])
          : null);
      const primaryBytes =
        typeof primary.storageKey === "string" && primary.storageKey
          ? await readPublishedObjectBytes(account, runId, String(primary.storageKey), client)
          : null;
      if (probe.passed && kindCandidate && primaryBytes) {
        const actualSha = sha256HexOf(primaryBytes);
        const actualBytes = primaryBytes.length;
        const mainStorageKey = String(primary.storageKey);
        addSelectedObject(mainStorageKey, actualSha, actualBytes);
        const sidecarNames: EvidencePackSidecar["name"][] = [];
        if (kindCandidate === "direct_pdf") sidecarNames.push("toc", "pages.jsonl");
        else if (kindCandidate === "git_repo") sidecarNames.push("meta", "tree", "snippets");
        else if (kindCandidate === "captioned_video") {
          sidecarNames.push("meta");
          if (measurements.requireCaptions !== false && measurements.timecodeChecked !== false)
            sidecarNames.push("transcript");
        } else if (kindCandidate === "readable_webpage") sidecarNames.push("content.md", "headings");
        const sidecars: Array<Omit<EvidencePackSidecar, "downloadUrl">> = [];
        for (const name of sidecarNames) {
          const sidecarAsset = parseJsonObj(sidecarsObj[name]);
          if (!sidecarAsset || typeof sidecarAsset.storageKey !== "string" || !sidecarAsset.storageKey)
            continue;
          const sidecarBytes =
            sidecarAsset.storageKey === mainStorageKey
              ? primaryBytes
              : await readPublishedObjectBytes(account, runId, String(sidecarAsset.storageKey), client);
          if (!sidecarBytes) continue;
          const sidecarSha = sha256HexOf(sidecarBytes);
          addSelectedObject(String(sidecarAsset.storageKey), sidecarSha, sidecarBytes.length);
          sidecars.push({
            name,
            sha256: sidecarSha,
            bytes: sidecarBytes.length,
            mime: String(sidecarAsset.mimeType ?? "application/octet-stream"),
          });
        }
        const pickHttpUrl = (...candidates: unknown[]): string | null => {
          for (const candidate of candidates) {
            if (typeof candidate === "string" && /^https?:\/\//i.test(candidate.trim())) {
              return candidate.trim();
            }
          }
          return null;
        };
        const sourceUrl = pickHttpUrl(
          measurements.sourceUrl,
          measurements.repoUrl,
          measurements.url,
          measurements.finalUrl,
          evidence.source?.ref,
        );
        const finalUrl = pickHttpUrl(
          measurements.finalUrl,
          measurements.repoUrl,
          measurements.url,
          sourceUrl,
        );
        const landingCandidate = measurements.landingUrl ?? null;
        const landingUrl =
          typeof landingCandidate === "string" &&
          landingCandidate &&
          /^https?:\/\//i.test(landingCandidate)
            ? landingCandidate
            : undefined;
        const publishedAtRaw = measurements.publishedAt ?? observed.publishedAt ?? null;
        const publishedAt =
          typeof publishedAtRaw === "string" && Number.isFinite(Date.parse(publishedAtRaw))
            ? new Date(publishedAtRaw).toISOString()
            : undefined;
        const tierRaw =
          measurements.sourceTier ??
          evidenceTiers.get(String(evidence.id)) ??
          evidence.source_tier ??
          null;
        const sourceTier =
          typeof tierRaw === "string" && SOURCE_TIERS.has(tierRaw)
            ? (tierRaw as EvidencePackItem["sourceTier"])
            : undefined;
        const publicMeasurements: Record<string, any> = {
          passed: true,
          reasonCode: null,
          ruleVersion: String(probe.rule_version ?? ""),
          targetKey,
          requirementId,
          kind: kindCandidate,
          ...sanitizeProbeMeasurements(measurements),
        };
        // 来源 receipt 摘要（脱敏）一并保留在测量里。
        if (probe.receipt_id && receiptById.has(String(probe.receipt_id))) {
          const receipt = receiptById.get(String(probe.receipt_id))!;
          publicMeasurements.sourceReceipt = {
            id: String(receipt.id),
            op: String(receipt.op),
            observedAt: isoUtc(receipt.observed_at, fetchedAt),
            ok: parseJsonObj(receipt.details).ok ?? null,
          };
        }
        manifestBuildItems.push(
          buildItem({
            kind: kindCandidate,
            evidenceId: String(evidence.id),
            docId,
            probeId: String(probe.id),
            targetId,
            requirementId: requirementId === "global" ? null : requirementId,
            ...(requirement?.tag ? { tag: requirement.tag } : {}),
            sourceUrl,
            finalUrl,
            ...(landingUrl ? { landingUrl } : {}),
            sha256: actualSha,
            mime: String(primary.mimeType ?? "application/octet-stream"),
            bytes: actualBytes,
            fetchedAt,
            ...(publishedAt ? { publishedAt } : {}),
            ...(sourceTier ? { sourceTier } : {}),
            measurements: jsonSafe(publicMeasurements),
            sidecars,
          }),
        );
        continue;
      }
      // 失败判据 / 缺件：只用 receipt（脱敏 JSON，measurements 标明 passed=false），不产成功资产。
      const publicMeasurements = {
        passed: Boolean(probe.passed),
        reasonCode: probe.reason ?? null,
        ruleVersion: String(probe.rule_version ?? ""),
        targetKey,
        requirementId,
        kind: probeKind || "receipt",
        ...sanitizeProbeMeasurements(measurements),
      };
      const sourceReceipt = probe.receipt_id ? receiptById.get(String(probe.receipt_id)) : undefined;
      const sourceUrlRaw =
        measurements.sourceUrl ?? measurements.url ?? sourceReceipt?.details?.url ?? null;
      const finalUrlRaw =
        measurements.finalUrl ??
        sourceReceipt?.details?.finalUrl ??
        measurements.sourceUrl ??
        null;
      await addReceiptItem(
        {
          kind: "receipt",
          probeId: String(probe.id),
          evidenceId: String(evidence.id),
          targetKey,
          requirementId,
          ruleVersion: String(probe.rule_version ?? ""),
          passed: Boolean(probe.passed),
          reason: probe.reason ?? null,
          observedAt: fetchedAt,
          measurements: publicMeasurements,
          ...(sourceReceipt
            ? {
                sourceReceipt: {
                  id: String(sourceReceipt.id),
                  op: String(sourceReceipt.op),
                  member: String(sourceReceipt.member ?? ""),
                  observedAt: isoUtc(sourceReceipt.observed_at, fetchedAt),
                  details: jsonSafe(parseJsonObj(sourceReceipt.details)),
                },
              }
            : {}),
        },
        {
          evidenceId: String(evidence.id),
          docId,
          probeId: String(probe.id),
          targetId,
          requirementId: requirementId === "global" ? null : requirementId,
          ...(requirement?.tag ? { tag: requirement.tag } : {}),
          sourceUrl:
            typeof sourceUrlRaw === "string" && /^https?:\/\//i.test(sourceUrlRaw)
              ? sourceUrlRaw
              : null,
          finalUrl:
            typeof finalUrlRaw === "string" && /^https?:\/\//i.test(finalUrlRaw)
              ? finalUrlRaw
              : null,
          fetchedAt,
          measurements: publicMeasurements,
        },
      );
      continue;
    }
    if (docId && docById.has(docId)) continue;
    // 没有 probe/doc 的证据：用 receipt 脱敏 JSON 保留来源和定位。
    const sourceUrl =
      typeof evidence.source?.ref === "string" && /^https?:\/\//i.test(evidence.source.ref)
        ? evidence.source.ref
        : null;
    const publicMeasurements = {
      passed: null,
      reasonCode: null,
      kind: "receipt",
      sourceLevel: evidence.source_level ?? null,
      sourceCriterion: evidence.source_criterion ?? null,
    };
    await addReceiptItem(
      {
        kind: "receipt",
        evidenceId: String(evidence.id),
        source: evidence.source,
        locator: evidence.locator,
        access: evidence.access,
        how: evidence.how,
        observedAt: evidence.observed_at ? isoUtc(evidence.observed_at, fetchedAt) : null,
      },
      {
        evidenceId: String(evidence.id),
        docId: null,
        probeId: null,
        targetId: null,
        requirementId: null,
        sourceUrl,
        finalUrl: sourceUrl,
        fetchedAt,
        measurements: publicMeasurements,
      },
    );
  }
  // 被引用的文档（原文 / 着陆页 / CAS 正文）逐份入包。
  for (const docId of [...documentItemDocIds].sort()) {
    const doc = docById.get(docId);
    if (!doc) continue;
    const storageKey = typeof doc.storage_key === "string" ? doc.storage_key : "";
    const docBytes = storageKey
      ? await readPublishedObjectBytes(account, runId, assertSafeRelativeKey(storageKey), client)
      : null;
    if (docBytes) {
      const sha = sha256HexOf(docBytes);
      addSelectedObject(storageKey, sha, docBytes.length);
      manifestBuildItems.push(
        buildItem({
          kind: "document",
          evidenceId: null,
          docId,
          probeId: null,
          targetId: null,
          requirementId: null,
          sourceUrl: typeof doc.url_key === "string" ? doc.url_key : null,
          finalUrl: typeof doc.final_url === "string" ? doc.final_url : null,
          sha256: sha,
          mime:
            typeof doc.mime_type === "string" && doc.mime_type.trim()
              ? doc.mime_type.trim()
              : "text/markdown",
          bytes: docBytes.length,
          fetchedAt: isoUtc(doc.observed_at, createdAt),
          measurements: jsonSafe({
            passed: true,
            reasonCode: null,
            kind: "document",
            docId,
            urlKey: doc.url_key ?? null,
            pageType: doc.page_type ?? null,
            title: doc.title ?? null,
            httpStatus: doc.http_status ?? null,
            mimeType: doc.mime_type ?? null,
            tocCount: Array.isArray(doc.toc) ? doc.toc.length : 0,
            chainLength: Array.isArray(doc.chain) ? doc.chain.length : 0,
          }),
        }),
      );
    } else {
      await addReceiptItem(
        {
          kind: "receipt",
          docId,
          reasonCode: "document_bytes_missing",
          title: doc.title ?? null,
          finalUrl: doc.final_url ?? null,
        },
        {
          evidenceId: null,
          docId,
          probeId: null,
          targetId: null,
          requirementId: null,
          sourceUrl: typeof doc.url_key === "string" ? doc.url_key : null,
          finalUrl: typeof doc.final_url === "string" ? doc.final_url : null,
          fetchedAt: isoUtc(doc.observed_at, createdAt),
          measurements: {
            passed: false,
            reasonCode: "document_bytes_missing",
            kind: "receipt",
            docId,
          },
        },
      );
    }
  }
  // 胶水：manifest items 去重、排序；补受控 downloadUrl。
  const byId = new Map<string, EvidencePackItem>();
  for (const item of manifestBuildItems) {
    if (!byId.has(item.itemId)) byId.set(item.itemId, item);
  }
  const items = [...byId.values()].sort((a, b) => a.itemId.localeCompare(b.itemId));
  // 扫描 active 目录：未引用/证伪/临时件进 junk，同 hash 以引用优先。
  const activeFiles = await listActiveRunFiles(root, runId);
  const selectedHashes = new Set(
    [...selectedObjects.values()].filter((object) => object.selected).map((object) => object.sha256),
  );
  const falsifiedKeys = new Set<string>();
  for (const claim of includedClaims) {
    const row = latestClaims.get(claim.id);
    if (String(row?.status ?? "") !== "falsified") continue;
    for (const link of links) {
      if (String(link.claim_id) !== claim.id || Number(link.claim_version) !== claim.version) continue;
      const evidence = evidenceById.get(String(link.evidence_id));
      const probe = evidence?.probe_id ? probeById.get(String(evidence.probe_id)) : undefined;
      const m = parseJsonObj(probe?.measurements);
      const files = parseJsonObj(m.files);
      const primary = parseJsonObj(files.primary);
      if (primary.storageKey) falsifiedKeys.add(String(primary.storageKey));
      const sidecars = parseJsonObj(files.sidecars);
      for (const asset of Object.values(sidecars)) {
        const storageKey = parseJsonObj(asset).storageKey;
        if (typeof storageKey === "string") falsifiedKeys.add(storageKey);
      }
      if (evidence?.doc_id) {
        const doc = docById.get(String(evidence.doc_id));
        if (typeof doc?.storage_key === "string") falsifiedKeys.add(String(doc.storage_key));
      }
    }
  }
  const junk: JunkEntry[] = [];
  for (const file of activeFiles.sort((a, b) => a.originalKey.localeCompare(b.originalKey))) {
    if (selectedObjects.has(file.originalKey)) continue;
    const bytes = await readActiveBytes(root, account, runId, file.storageKey);
    if (!bytes) continue;
    const sha = sha256HexOf(bytes);
    const isTemp =
      file.storageKey.split("/").some((segment) => segment.startsWith(".")) ||
      /\.tmp(?:\.|$)/i.test(file.storageKey);
    const reason: JunkEntry["reason"] = isTemp
      ? "temporary"
      : falsifiedKeys.has(file.storageKey)
        ? "falsified"
        : selectedHashes.has(sha)
          ? "shared"
          : "unreferenced";
    const archiveKey =
      reason === "shared"
        ? `${packBase}/blobs/${sha}`
        : `${junkBase}/blobs/${sha}`;
    const entry: JunkEntry = {
      runId,
      archivedAt: createdAt,
      sourceRoot: "active",
      originalKey: file.originalKey,
      archiveKey,
      sha256: sha,
      bytes: bytes.length,
      reason,
    };
    junk.push(entry);
    selectedObjects.set(file.originalKey, {
      originalKey: file.originalKey,
      sha256: sha,
      bytes: bytes.length,
      selected: false,
    });
  }
  const manifest: EvidencePackManifest = {
    schemaVersion: 1,
    runId,
    dossierId,
    version,
    freezeSeq: input.freezeSeq,
    createdAt,
    reportRef,
    items,
  };
  const validated = validateManifest(manifest, {
    runId,
    dossierId,
    version,
    freezeSeq: input.freezeSeq,
  });
  const frozen: Frozen = {
    gapMatrix: input.matrix,
    lanes: input.lanes,
    manifest: validated,
    claims: includedClaims.map((claim) => ({ id: claim.id, version: claim.version })),
    reviewIds,
    objects: [...selectedObjects.values()].sort((a, b) =>
      a.originalKey.localeCompare(b.originalKey),
    ),
    junk,
  };
  return { frozen, items };
}

// ── 三层归档发布（可重入、可续作、源文件保留到校验通过） ──────────────

function parseJsonLoose(value: unknown): any {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function parseJsonObj(value: unknown): Record<string, any> {
  const parsed = parseJsonLoose(value);
  return isPlainRecord(parsed) ? parsed : {};
}

async function fsyncDir(dir: string): Promise<void> {
  try {
    const handle = await open(dir, fsConstants.O_RDONLY);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // 某些文件系统不支持目录 fsync；文件本身已 fsync。
  }
}

async function writeFileAtomic(dir: string, filename: string, bytes: Buffer): Promise<void> {
  const target = path.join(dir, filename);
  const existing = await lstatReal(target);
  if (existing?.isSymbolicLink() || (existing && !existing.isFile()))
    throw new ApiFailure("ARCHIVE_PATH_FORBIDDEN", 403, "归档目标不是普通文件。");
  const temp = path.join(dir, `.${filename}.${randomUUID()}.tmp`);
  const handle = await open(temp, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
  await fsyncDir(dir);
}

async function copyObjectVerified(
  source: { boundary: string; absolute: string; allowHardLinks: boolean },
  targetPath: string,
  expected: { sha256: string; bytes: number },
): Promise<void> {
  let opened: Awaited<ReturnType<typeof openRegularNoFollow>>;
  try {
    opened = await openRegularNoFollow(source.boundary, source.absolute, {
      allowHardLinks: source.allowHardLinks,
    });
  } catch (error) {
    if (error instanceof ApiFailure && error.code === "ARCHIVE_MISSING")
      throw new ApiFailure("ARCHIVE_SOURCE_MISSING", 404, "归档源文件缺失，保留现场等待重试。");
    throw error;
  }
  try {
    if (opened.sha256 !== expected.sha256 || opened.size !== expected.bytes)
      throw new ApiFailure("ARCHIVE_SOURCE_CORRUPT", 409, "源文件哈希或大小与冻结清单不一致，保留源文件。");
    const temp = `${targetPath}.${randomUUID()}.tmp`;
    const handle = await open(temp, "wx", 0o600);
    const hash = createHash("sha256");
    let total = 0;
    try {
      const buffer = Buffer.alloc(64 * 1024);
      let position = 0;
      for (;;) {
        const { bytesRead } = await opened.handle.read(buffer, 0, buffer.length, position);
        if (!bytesRead) break;
        const chunk = buffer.subarray(0, bytesRead);
        await handle.write(chunk);
        hash.update(chunk);
        position += bytesRead;
        total += bytesRead;
      }
      await handle.sync();
      if (total !== expected.bytes || hash.digest("hex") !== expected.sha256)
        throw new ApiFailure("ARCHIVE_WRITE_CORRUPT", 409, "复制后的文件摘要不一致。");
    } catch (error) {
      await handle.close().catch(() => undefined);
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
    await handle.close();
    try {
      await rename(temp, targetPath);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  } finally {
    await opened.handle.close().catch(() => undefined);
  }
}

async function resolveSourceForObject(
  account: string,
  runId: string,
  originalKey: string,
  objectSha: string,
): Promise<{
  boundary: string;
  absolute: string;
  allowHardLinks: boolean;
}> {
  const deps = archiveDeps();
  const root = accountRoot(deps.kernelHome, account);
  const storageKey = activeStorageKeyOf(originalKey, runId);
  if (!storageKey)
    throw new ApiFailure("ARCHIVE_PATH_FORBIDDEN", 403, "归档对象键不在本运行的活动目录。");
  const activeAbs = path.resolve(root, originalKey);
  const activeRoot = path.resolve(root, "active", runId);
  const info = await lstatReal(activeAbs);
  if (info && !info.isSymbolicLink() && info.isFile())
    return { boundary: activeRoot, absolute: activeAbs, allowHardLinks: false };
  // 已发布对象的逻辑索引：按原键映射到 research/junk。
  const archiveKey = await deps.database.withAccount(account, async (client) => {
    const rows = (
      await client.query(
        `select version, frozen from swarm_delivery
          where account_id=$1 and run_id=$2 and archive_state='published'
          order by version desc limit 10`,
        [account, runId],
      )
    ).rows as Array<{ version: number; frozen: unknown }>;
    for (const row of rows) {
      const frozen =
        typeof row.frozen === "string" ? (JSON.parse(row.frozen) as Frozen) : (row.frozen as Frozen);
      const objects = Array.isArray(frozen?.objects) ? frozen.objects : [];
      const found = objects.find((object) => object.originalKey === originalKey);
      if (!found) continue;
      const junkEntry = (frozen.junk ?? []).find(
        (entry) => entry.originalKey === originalKey,
      );
      return junkEntry?.reason && junkEntry.reason !== "shared"
        ? junkEntry.archiveKey
        : `${packBaseKey(frozen.manifest?.dossierId ?? "", runId, Number(row.version))}/blobs/${found.sha256}`;
    }
    return null;
  });
  if (!archiveKey)
    throw new ApiFailure("ARCHIVE_SOURCE_MISSING", 404, "归档源文件缺失，保留现场等待重试。");
  const safe = assertSafeRelativeKey(archiveKey);
  return {
    boundary: root,
    absolute: path.resolve(root, safe),
    allowHardLinks: true,
  };
}

async function verifyOrFillBlob(
  account: string,
  runId: string,
  root: string,
  dir: string,
  sha: string,
  object: { originalKey: string; sha256: string; bytes: number },
): Promise<void> {
  const blobPath = path.join(dir, "blobs", sha);
  const existing = await lstatReal(blobPath);
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile())
      throw new ApiFailure("ARCHIVE_PATH_FORBIDDEN", 403, "包内对象不能是符号链接。");
    const bytes = await readRelativeBuffer(root, path.relative(root, blobPath), { allowHardLinks: true }).catch(
      () => null,
    );
    if (!bytes || sha256HexOf(bytes) !== sha)
      throw new ApiFailure("ARCHIVE_CONFLICT", 409, "已有包内文件摘要不同，保留旧包与源文件。");
    return;
  }
  const ensureBlobDir = await ensureDirNoSymlink(root, path.relative(root, path.join(dir, "blobs")));
  const source = await resolveSourceForObject(account, runId, object.originalKey, object.sha256);
  await copyObjectVerified(source, path.join(ensureBlobDir, sha), {
    sha256: object.sha256,
    bytes: object.bytes,
  });
  await fsyncDir(ensureBlobDir);
}

async function publishResearchPack(
  account: string,
  runId: string,
  dossierId: string,
  version: number,
  frozen: Frozen,
  renewLease: () => Promise<void>,
): Promise<void> {
  const deps = archiveDeps();
  const root = accountRoot(deps.kernelHome, account);
  const packKey = packBaseKey(dossierId, runId, version);
  const parentRel = `research/RSCH-${dossierId}/${runId}`;
  const parentAbs = await ensureDirNoSymlink(root, parentRel);
  const finalAbs = path.join(parentAbs, `v${version}`);
  const manifestBytes = Buffer.from(JSON.stringify(frozen.manifest, null, 2), "utf8");
  const blobsNeeded = new Map<
    string,
    { originalKey: string; sha256: string; bytes: number }
  >();
  for (const object of frozen.objects) {
    if (!object.selected) continue;
    if (!blobsNeeded.has(object.sha256))
      blobsNeeded.set(object.sha256, {
        originalKey: object.originalKey,
        sha256: object.sha256,
        bytes: object.bytes,
      });
  }
  // 清单引用的所有 sha 都必须能在冻结 objects 里找到。
  for (const item of frozen.manifest.items) {
    if (!blobsNeeded.has(item.sha256) && !frozen.objects.some((o) => o.selected && o.sha256 === item.sha256))
      throw new ApiFailure("ARCHIVE_MANIFEST_INVALID", 503, "清单引用的对象不在冻结文件列表。");
    for (const sidecar of item.sidecars ?? []) {
      if (
        !blobsNeeded.has(sidecar.sha256) &&
        !frozen.objects.some((o) => o.selected && o.sha256 === sidecar.sha256)
      )
        throw new ApiFailure("ARCHIVE_MANIFEST_INVALID", 503, "派生件引用的对象不在冻结文件列表。");
    }
  }
  const existingFinal = await lstatReal(finalAbs);
  if (existingFinal) {
    if (existingFinal.isSymbolicLink() || !existingFinal.isDirectory())
      throw new ApiFailure("ARCHIVE_PATH_FORBIDDEN", 403, "目标包路径不可用或为符号链接。");
    await assertDirInside(root, finalAbs);
    const manifestPath = path.join(finalAbs, "manifest.json");
    const existingManifestBytes = await readRelativeBuffer(
      root,
      path.relative(root, manifestPath),
      { allowHardLinks: true },
    ).catch((error) => {
      if (error instanceof ApiFailure && error.code === "ARCHIVE_MISSING") return null;
      throw error;
    });
    if (existingManifestBytes) {
      let existingManifest: unknown;
      try {
        existingManifest = JSON.parse(existingManifestBytes.toString("utf8"));
      } catch {
        throw new ApiFailure("ARCHIVE_CONFLICT", 409, "已有包清单损坏，保留旧包与源文件。");
      }
      const validated = validateManifest(existingManifest, {
        runId,
        dossierId,
        version,
        freezeSeq: frozen.manifest.freezeSeq,
      });
      if (canonicalContractJson(validated) !== canonicalContractJson(frozen.manifest))
        throw new ApiFailure("ARCHIVE_CONFLICT", 409, "同名证据包已存在且摘要不同，保留旧包与源文件。");
    } else {
      await renewLease();
      await writeFileAtomic(finalAbs, "manifest.json", manifestBytes);
    }
    for (const [sha, object] of blobsNeeded) {
      await renewLease();
      await verifyOrFillBlob(account, runId, root, finalAbs, sha, object);
    }
    return;
  }
  const stagingName = `.v${version}.${randomUUID()}.tmp`;
  const stagingAbs = path.join(parentAbs, stagingName);
  await mkdir(stagingAbs, { mode: 0o700 });
  await assertDirInside(root, stagingAbs);
  try {
    const blobsDir = await ensureDirNoSymlink(root, `${parentRel}/${stagingName}/blobs`);
    for (const [sha, object] of blobsNeeded) {
      await renewLease();
      const source = await resolveSourceForObject(account, runId, object.originalKey, object.sha256);
      await copyObjectVerified(source, path.join(blobsDir, sha), {
        sha256: object.sha256,
        bytes: object.bytes,
      });
    }
    if (blobsNeeded.size) await fsyncDir(blobsDir);
    await writeFileAtomic(stagingAbs, "manifest.json", manifestBytes);
    await fsyncDir(stagingAbs);
    try {
      await rename(stagingAbs, finalAbs);
    } catch (error) {
      const raced = await lstatReal(finalAbs);
      if (raced && raced.isDirectory()) {
        // 并发发布：核验已有包内容一致即复用。
        await rm(stagingAbs, { recursive: true, force: true }).catch(() => undefined);
        const verify = await readManifest({ account, runId, version }).catch(() => null);
        if (!verify || canonicalContractJson(verify) !== canonicalContractJson(frozen.manifest))
          throw new ApiFailure("ARCHIVE_CONFLICT", 409, "同名证据包并发写入摘要不同，保留现场。");
        return;
      }
      throw error;
    }
    await fsyncDir(parentAbs);
  } catch (error) {
    await rm(stagingAbs, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

async function publishJunkPack(
  account: string,
  runId: string,
  dossierId: string,
  frozen: Frozen,
  renewLease: () => Promise<void>,
): Promise<void> {
  const deps = archiveDeps();
  const root = accountRoot(deps.kernelHome, account);
  const junkKey = junkBaseKey(dossierId, runId);
  const parentRel = `junk/RSCH-${dossierId}`;
  const parentAbs = await ensureDirNoSymlink(root, parentRel);
  const finalAbs = path.join(parentAbs, runId);
  const existingFinal = await lstatReal(finalAbs);
  const manifestPath = path.join(finalAbs, "manifest.json");
  let existingEntries: JunkEntry[] = [];
  let archivedAt = frozen.manifest.createdAt;
  let existingDir = false;
  if (existingFinal) {
    if (existingFinal.isSymbolicLink() || !existingFinal.isDirectory())
      throw new ApiFailure("ARCHIVE_PATH_FORBIDDEN", 403, "junk 路径不可用或为符号链接。");
    await assertDirInside(root, finalAbs);
    existingDir = true;
    const existingManifestBytes = await readRelativeBuffer(
      root,
      path.relative(root, manifestPath),
      { allowHardLinks: true },
    ).catch((error) => {
      if (error instanceof ApiFailure && error.code === "ARCHIVE_MISSING") return null;
      throw error;
    });
    if (existingManifestBytes) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(existingManifestBytes.toString("utf8"));
      } catch {
        throw new ApiFailure("ARCHIVE_CONFLICT", 409, "已有 junk 清单损坏，保留现场。");
      }
      if (!isPlainRecord(parsed) || parsed.runId !== runId || !Array.isArray(parsed.entries))
        throw new ApiFailure("ARCHIVE_CONFLICT", 409, "已有 junk 清单结构不符，保留现场。");
      existingEntries = parsed.entries as JunkEntry[];
      if (typeof parsed.archivedAt === "string") archivedAt = parsed.archivedAt;
    }
  }
  const merged = [...existingEntries];
  const keyOf = (entry: JunkEntry) => `${entry.archiveKey}|${entry.originalKey}|${entry.sha256}`;
  const existingKeys = new Set(merged.map(keyOf));
  const existingArchiveSha = new Map<string, string>();
  for (const entry of merged) existingArchiveSha.set(entry.archiveKey, entry.sha256);
  const newEntries = frozen.junk.filter((entry) => {
    const existingSha = existingArchiveSha.get(entry.archiveKey);
    if (existingSha && existingSha !== entry.sha256)
      throw new ApiFailure("ARCHIVE_CONFLICT", 409, "junk 同名不同摘要，保留旧包与源文件。");
    existingArchiveSha.set(entry.archiveKey, entry.sha256);
    return !existingKeys.has(keyOf(entry));
  });
  if (!existingDir) {
    const stagingName = `.${runId}.${randomUUID()}.tmp`;
    const stagingAbs = path.join(parentAbs, stagingName);
    await mkdir(stagingAbs, { mode: 0o700 });
    await assertDirInside(root, stagingAbs);
    try {
      const blobsDir = await ensureDirNoSymlink(root, `${parentRel}/${stagingName}/blobs`);
      for (const entry of newEntries) {
        await renewLease();
        if (entry.reason === "shared") continue;
        const source = await resolveSourceForObject(account, runId, entry.originalKey, entry.sha256);
        await copyObjectVerified(source, path.join(blobsDir, entry.sha256), {
          sha256: entry.sha256,
          bytes: entry.bytes,
        });
      }
      const allEntries = [...merged, ...newEntries];
      await writeFileAtomic(
        stagingAbs,
        "manifest.json",
        Buffer.from(JSON.stringify({ runId, archivedAt, entries: allEntries }, null, 2), "utf8"),
      );
      await fsyncDir(stagingAbs);
      try {
        await rename(stagingAbs, finalAbs);
      } catch (error) {
        const raced = await lstatReal(finalAbs);
        if (!raced) throw error;
        await rm(stagingAbs, { recursive: true, force: true }).catch(() => undefined);
      }
      await fsyncDir(parentAbs);
      return;
    } catch (error) {
      await rm(stagingAbs, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }
  // 已有 junk 目录：补齐缺失 blob，按 hash 追加条目，原子替换合并后的 manifest。
  const blobsDir = await ensureDirNoSymlink(root, `junk/RSCH-${dossierId}/${runId}/blobs`);
  const researchBlobs = path.resolve(root, packBaseKey(dossierId, runId, frozen.manifest.version), "blobs");
  for (const entry of merged) {
    if (entry.reason === "shared") continue;
    const blobPath = path.join(blobsDir, entry.sha256);
    const info = await lstatReal(blobPath);
    if (info) {
      if (info.isSymbolicLink() || !info.isFile())
        throw new ApiFailure("ARCHIVE_CONFLICT", 409, "junk 已有对象不可用。");
      continue;
    }
    const bytes = await readActiveBytes(root, account, runId, activeStorageKeyOf(entry.originalKey, runId) ?? "").catch(
      () => null,
    );
    if (bytes && sha256HexOf(bytes) === entry.sha256) {
      await writeFileAtomic(blobsDir, entry.sha256, bytes);
      continue;
    }
    const source = await resolveSourceForObject(account, runId, entry.originalKey, entry.sha256);
    await copyObjectVerified(source, blobPath, { sha256: entry.sha256, bytes: entry.bytes });
  }
  for (const entry of newEntries) {
    await renewLease();
    if (entry.reason === "shared") {
      // shared 指向已发布对象，不重复复制字节。
      const publishedBlob = path.join(researchBlobs, entry.sha256);
      const info = await lstatReal(publishedBlob);
      if (!info) {
        const source = await resolveSourceForObject(account, runId, entry.originalKey, entry.sha256);
        await copyObjectVerified(source, publishedBlob, { sha256: entry.sha256, bytes: entry.bytes });
      }
      continue;
    }
    const blobPath = path.join(blobsDir, entry.sha256);
    const info = await lstatReal(blobPath);
    if (info) {
      if (info.isSymbolicLink() || !info.isFile())
        throw new ApiFailure("ARCHIVE_CONFLICT", 409, "junk 对象不可用。");
      const bytes = await readRelativeBuffer(root, path.relative(root, blobPath), { allowHardLinks: true });
      if (sha256HexOf(bytes) !== entry.sha256)
        throw new ApiFailure("ARCHIVE_CONFLICT", 409, "junk 已有对象哈希不同，保留源文件。");
      continue;
    }
    const source = await resolveSourceForObject(account, runId, entry.originalKey, entry.sha256);
    await copyObjectVerified(source, blobPath, { sha256: entry.sha256, bytes: entry.bytes });
  }
  const allEntries = [...merged, ...newEntries];
  await writeFileAtomic(
    finalAbs,
    "manifest.json",
    Buffer.from(JSON.stringify({ runId, archivedAt, entries: allEntries }, null, 2), "utf8"),
  );
  await fsyncDir(finalAbs);
  void junkKey;
}

async function cleanupActiveSources(
  account: string,
  runId: string,
  frozen: Frozen,
): Promise<void> {
  const deps = archiveDeps();
  const root = accountRoot(deps.kernelHome, account);
  for (const object of frozen.objects) {
    const storageKey = activeStorageKeyOf(object.originalKey, runId);
    if (!storageKey) continue;
    const abs = path.resolve(root, "active", runId, storageKey);
    const activeRoot = path.resolve(root, "active", runId);
    if (!abs.startsWith(activeRoot + path.sep)) continue;
    const info = await lstatReal(abs);
    if (!info) continue;
    if (info.isSymbolicLink() || !info.isFile()) continue;
    try {
      const bytes = await readActiveBytes(root, account, runId, storageKey);
      if (!bytes || sha256HexOf(bytes) !== object.sha256) continue;
      await unlink(abs);
    } catch {
      // 清理可重入：删不掉就留下，下次重领再尝试。
    }
  }
}

export async function publishArchive(action: SwarmAction): Promise<void> {
  if (action.kind !== "publish")
    throw new ApiFailure("ARCHIVE_ACTION_INVALID", 400, "归档动作类型不对。");
  const deps = archiveDeps();
  const account = assertUuid(action.account, "ARCHIVE_ACCOUNT_INVALID", "账户标识无效。");
  const runId = assertRunId(action.runId);
  const payload = isPlainRecord(action.payload) ? action.payload : {};
  const inspected = await deps.database.withAccount(account, async (client) => {
    const actionRow = (
      await client.query(
        `select key, kind, state, generation, payload, lease_until
           from swarm_action where account_id=$1 and run_id=$2 and key=$3`,
        [account, runId, action.key],
      )
    ).rows[0] as
      | { kind?: string; state?: string; generation?: unknown; payload?: unknown }
      | undefined;
    if (
      !actionRow ||
      actionRow.kind !== "publish" ||
      actionRow.state !== "leased" ||
      Number(actionRow.generation) !== Number(action.generation)
    )
      throw new ApiFailure("ARCHIVE_ACTION_STALE", 409, "归档动作租约或代次已失效。");
    const run = (
      await client.query(
        "select dossier_id from swarm_run where account_id=$1 and run_id=$2",
        [account, runId],
      )
    ).rows[0] as { dossier_id?: string } | undefined;
    if (!run?.dossier_id) throw new ApiFailure("PACK_NOT_FOUND", 404, "找不到这次运行。");
    const dossierId = assertUuid(run.dossier_id, "PACK_NOT_FOUND", "找不到这次运行。");
    const versionRaw = payload.version ?? action.payload?.version;
    const delivery = (
      await client.query(
        `select version, freeze_seq, report, contract_result, frozen, pack_key, junk_key,
                archive_state, published_at
           from swarm_delivery
          where account_id=$1 and run_id=$2 and version=$3`,
        [account, runId, Number(versionRaw ?? 0)],
      )
    ).rows[0] as Record<string, unknown> | undefined;
    if (!delivery) {
      const latest = (
        await client.query(
          `select version, freeze_seq, report, contract_result, frozen, pack_key, junk_key,
                  archive_state, published_at
             from swarm_delivery
            where account_id=$1 and run_id=$2 and archive_state <> 'published'
            order by version desc limit 1`,
          [account, runId],
        )
      ).rows[0] as Record<string, unknown> | undefined;
      if (!latest) throw new ApiFailure("PACK_NOT_FOUND", 404, "找不到待发布的交付版本。");
      Object.assign(delivery ?? {}, latest);
    }
    const target = delivery ?? (
      await client.query(
        `select version, freeze_seq, report, contract_result, frozen, pack_key, junk_key,
                archive_state, published_at
           from swarm_delivery
          where account_id=$1 and run_id=$2 and archive_state <> 'published'
          order by version desc limit 1`,
        [account, runId],
      )
    ).rows[0];
    if (!target) throw new ApiFailure("PACK_NOT_FOUND", 404, "找不到待发布的交付版本。");
    const version = Number(target.version);
    if (
      payload.version !== undefined &&
      Number(payload.version) !== version
    )
      throw new ApiFailure("ARCHIVE_ACTION_STALE", 409, "发布动作版本与交付版本不一致。");
    if (
      payload.freezeSeq !== undefined &&
      Number(payload.freezeSeq) !== Number(target.freeze_seq)
    )
      throw new ApiFailure("ARCHIVE_ACTION_STALE", 409, "发布动作冻结序号与交付不一致。");
    const expectedPack = packBaseKey(dossierId, runId, version);
    if (String(target.pack_key) !== expectedPack)
      throw new ApiFailure("ARCHIVE_MANIFEST_INVALID", 503, "交付记录包键不匹配。");
    const rawFrozen = target.frozen;
    const frozen =
      typeof rawFrozen === "string" ? (JSON.parse(rawFrozen) as Frozen) : (rawFrozen as Frozen);
    if (!isPlainRecord(frozen))
      throw new ApiFailure("ARCHIVE_MANIFEST_INVALID", 503, "冻结记录损坏。");
    const manifest = validateManifest(frozen.manifest, {
      runId,
      dossierId,
      version,
      freezeSeq: Number(target.freeze_seq),
    });
    return {
      dossierId,
      version,
      freezeSeq: Number(target.freeze_seq),
      frozen: { ...frozen, manifest },
      manifest,
      delivery: target,
      alreadyPublished: String(target.archive_state) === "published",
    };
  });
  const renewLease = async () => {
    const renewed = await deps.database.withAccount(account, async (client) => {
      const result = await client.query(
        `update swarm_action
            set lease_until = now() + interval '60 seconds', updated_at = now()
          where account_id=$1 and run_id=$2 and key=$3
            and state='leased' and generation=$4`,
        [account, runId, action.key, action.generation],
      );
      return (result.rowCount ?? 0) > 0;
    });
    if (!renewed)
      throw new ApiFailure("ARCHIVE_ACTION_STALE", 409, "归档动作租约已失效。");
  };
  if (!inspected.alreadyPublished) {
    await publishResearchPack(
      account,
      runId,
      inspected.dossierId,
      inspected.version,
      inspected.frozen,
      renewLease,
    );
    await publishJunkPack(
      account,
      runId,
      inspected.dossierId,
      inspected.frozen,
      renewLease,
    );
  }

  const committed = await deps.database.withAccount(account, async (client) => {
    const actionRow = (
      await client.query(
        "select key, kind, state, generation from swarm_action where account_id=$1 and run_id=$2 and key=$3 for update",
        [account, runId, action.key],
      )
    ).rows[0] as
      | { kind?: string; state?: string; generation?: unknown }
      | undefined;
    if (
      !actionRow ||
      actionRow.kind !== "publish" ||
      actionRow.state !== "leased" ||
      Number(actionRow.generation) !== Number(action.generation)
    )
      throw new ApiFailure("ARCHIVE_ACTION_STALE", 409, "归档动作租约或代次已失效。");
    const delivery = (
      await client.query(
        `select * from swarm_delivery
          where account_id=$1 and run_id=$2 and version=$3 for update`,
        [account, runId, inspected.version],
      )
    ).rows[0] as Record<string, any> | undefined;
    if (!delivery) throw new ApiFailure("PACK_NOT_FOUND", 404, "交付版本不存在。");
    if (Number(delivery.freeze_seq) !== inspected.freezeSeq)
      throw new ApiFailure("ARCHIVE_ACTION_STALE", 409, "交付冻结序号在发布期间变化。");
    if (delivery.archive_state === "published")
      return { already: true as const, delivery };
    await client.query(
      `update swarm_delivery
          set archive_state='published', published_at=coalesce(published_at, now())
        where account_id=$1 and run_id=$2 and version=$3`,
      [account, runId, inspected.version],
    );
    const resultRef = {
      researchDossierId: inspected.dossierId,
      runId,
      version: inspected.version,
    };
    const delegations = (
      await client.query(
        `select * from delegation where account_id=$1 and to_run=$2 for update`,
        [account, runId],
      )
    ).rows as Array<Record<string, any>>;
    const report = parseJsonObj(delivery.report);
    const contractResult = parseJsonObj(delivery.contract_result);
    for (const delegation of delegations) {
      await client.query(
        `update delegation
            set result_version=$3, result_ref=$4
          where account_id=$1 and id=$2`,
        [
          account,
          String(delegation.id),
          inspected.version,
          JSON.stringify(resultRef),
        ],
      );
      const effectKey = `delegation_result:${String(delegation.id)}`;
      const existingCard = (
        await client.query(
          `select id, state from approval
            where account_id=$1 and run_id=$2 and effect_key=$3
            order by created_at desc limit 1`,
          [account, runId, effectKey],
        )
      ).rows[0] as { id?: string; state?: string } | undefined;
      if (existingCard && existingCard.state !== "pending") continue;
      const claimSummary = (
        await client.query(
          `select distinct on (id) id, text, status from swarm_claim
            where account_id=$1 and run_id=$2
            order by id, version desc limit 10`,
          [account, runId],
        )
      ).rows.map((row: any) => ({
        id: String(row.id),
        text: String(row.text ?? "").slice(0, 200),
        status: String(row.status ?? ""),
      }));
      const evidenceSummary = (inspected.manifest.items ?? [])
        .filter((item) => item.evidenceId || item.probeId || item.docId)
        .slice(0, 10)
        .map((item) => ({
          id: item.evidenceId ?? item.probeId ?? item.docId ?? item.itemId,
          title: String(item.measurements?.title ?? item.sourceUrl ?? item.kind),
          locator: String(
            item.measurements?.locator ?? item.sourceUrl ?? item.finalUrl ?? "",
          ).slice(0, 160),
        }));
      const card = {
        delegationId: String(delegation.id),
        version: inspected.version,
        researchDossierId: inspected.dossierId,
        runId,
        outcome:
          report.state === "final"
            ? "done"
            : report.state === "unresolved"
              ? "unresolved"
              : "partial",
        resultRef,
        contractResult,
        claims: claimSummary,
        evidence: evidenceSummary,
        artifacts: [],
        limits: Array.isArray(report.limits) ? report.limits.slice(0, 6) : [],
        openQuestions: Array.isArray(report.gaps) ? report.gaps.slice(0, 6) : [],
        href: `/research/swarm/${runId}`,
      };
      if (existingCard?.id) {
        await client.query(
          `update approval set title=$3, effects=$4
            where account_id=$1 and id=$2`,
          [
            account,
            String(existingCard.id),
            `群研结果：第 ${inspected.version} 版`,
            JSON.stringify([card]),
          ],
        );
      } else {
        await client.query(
          `insert into approval(id,account_id,run_id,dossier_id,kind,title,effects,risk,state,effect_key)
           values(gen_random_uuid(),$1,$2,$3,'delegation_result',$4,$5,'read','pending',$6)
           on conflict (account_id,run_id,effect_key) where effect_key is not null and state='pending'
           do update set title=excluded.title, effects=excluded.effects`,
          [
            account,
            runId,
            String(delegation.from_dossier),
            `群研结果：第 ${inspected.version} 版`,
            JSON.stringify([card]),
            effectKey,
          ],
        );
      }
    }
    // 冻结 report 事件（同一 published 提交只发一次）。
    const existingReportEvent = (
      await client.query(
        `select seq from swarm_event
          where account_id=$1 and run_id=$2 and type='report'
            and data->>'state' = $3 and data->>'version' = $4
          limit 1`,
        [account, runId, String(report.state ?? ""), String(report.version ?? inspected.version)],
      )
    ).rows[0];
    if (!existingReportEvent) {
      const dossierRow = (
        await client.query(
          "select dossier_id from swarm_run where account_id=$1 and run_id=$2",
          [account, runId],
        )
      ).rows[0] as { dossier_id?: string } | undefined;
      await client.query(
        `insert into swarm_event(account_id,run_id,dossier_id,type,data,source)
         values($1,$2,$3,'report',$4::jsonb,'control')`,
        [account, runId, String(dossierRow?.dossier_id ?? inspected.dossierId), JSON.stringify(report)],
      );
    }
    return { already: false as const, delivery };
  });

  // 提交后复核可读，确认无误再清理活动副本；失败保留源，清理可重入。
  try {
    const manifest = await readManifest({ account, runId, version: inspected.version });
    if (canonicalContractJson(manifest) !== canonicalContractJson(inspected.manifest))
      throw new ApiFailure("ARCHIVE_VERIFY_FAILED", 503, "发布后的证据包清单不一致。");
    const root = accountRoot(deps.kernelHome, account);
    const packBase = packBaseKey(inspected.dossierId, runId, inspected.version);
    for (const item of manifest.items) {
      const shas = [item.sha256, ...(item.sidecars ?? []).map((entry) => entry.sha256)];
      for (const sha of new Set(shas)) {
        const rel = `${packBase}/blobs/${sha}`;
        const bytes = await readRelativeBuffer(root, rel, { allowHardLinks: true }).catch(() => null);
        if (!bytes || sha256HexOf(bytes) !== sha)
          throw new ApiFailure("ARCHIVE_VERIFY_FAILED", 503, "发布后的包内文件缺失或摘要不符。");
      }
    }
    const junkManifest = await readRelativeBuffer(
      root,
      `${junkBaseKey(inspected.dossierId, runId)}/manifest.json`,
      { allowHardLinks: true },
    ).catch(() => null);
    if (junkManifest) {
      const parsed = parseJsonObj(JSON.parse(junkManifest.toString("utf8")));
      for (const entry of Array.isArray(parsed.entries) ? parsed.entries : []) {
        if (entry.reason === "shared") continue;
        const bytes = await readRelativeBuffer(
          root,
          assertSafeRelativeKey(String(entry.archiveKey)),
          { allowHardLinks: true },
        ).catch(() => null);
        if (!bytes || sha256HexOf(bytes) !== String(entry.sha256))
          throw new ApiFailure("ARCHIVE_VERIFY_FAILED", 503, "junk 归档文件缺失或摘要不符。");
      }
    }
  } catch (error) {
    if (error instanceof ApiFailure && error.code === "ARCHIVE_VERIFY_FAILED") throw error;
    if (error instanceof ApiFailure && error.code === "ARCHIVE_MANIFEST_INVALID")
      throw new ApiFailure("ARCHIVE_VERIFY_FAILED", 503, error.message);
    throw error;
  }
  await cleanupActiveSources(account, runId, inspected.frozen);
  void committed;
}

// ── 废料（junk）安全列举 / 流式打开（55a §4） ─────────────────────────

const STRICT_LOWER_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STRICT_LOWER_SHA_RE = /^[0-9a-f]{64}$/;

export type JunkListItem = {
  junkId: string;
  name: string;
  reason: JunkEntry["reason"];
  sha256: string;
  bytes: number;
  downloadable: boolean;
};

type JunkScope = {
  account: string;
  physicalDossierId: string;
  runId: string;
};

function strictLowerUuid(value: unknown, message: string): string {
  if (typeof value !== "string" || !STRICT_LOWER_UUID_RE.test(value))
    throw new ApiFailure("INVALID_INPUT", 400, message);
  return value;
}

function parseJunkScope(
  account: unknown,
  physicalDossierId: unknown,
  runId: unknown,
): JunkScope {
  return {
    account: strictLowerUuid(account, "账户标识必须是小写 UUID。"),
    physicalDossierId: strictLowerUuid(physicalDossierId, "物理档案标识必须是小写 UUID。"),
    runId: strictLowerUuid(runId, "运行标识必须是小写 UUID。"),
  };
}

function junkIdOf(input: {
  runId: string;
  archiveKey: string;
  originalKey: string;
  sha256: string;
}): string {
  return createHash("sha256")
    .update(canonicalContractJson([input.runId, input.archiveKey, input.originalKey, input.sha256]))
    .digest("hex");
}

function safeJunkBasename(originalKey: string, sha256: string): string {
  const parts = String(originalKey ?? "")
    .split(/[\\/]+/)
    .filter(Boolean);
  const raw = parts[parts.length - 1] ?? "";
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[<>:"|?*]/g, "_")
    .trim()
    .slice(0, 120);
  if (!cleaned || cleaned === "." || cleaned === "..") return `junk-${sha256.slice(0, 12)}`;
  return cleaned;
}

type JunkContext = {
  account: string;
  physicalDossierId: string;
  runId: string;
  version: number;
  dossierId: string;
  archiveRoot: string;
  frozenJunk: JunkEntry[];
};

function parsedFrozen(rawFrozen: unknown): Record<string, unknown> {
  let frozen: unknown = rawFrozen;
  if (typeof rawFrozen === "string") {
    try {
      frozen = JSON.parse(rawFrozen);
    } catch {
      throw new ApiFailure("ARCHIVE_MANIFEST_INVALID", 503, "冻结记录损坏。");
    }
  }
  if (!isPlainRecord(frozen))
    throw new ApiFailure("ARCHIVE_MANIFEST_INVALID", 503, "冻结记录损坏。");
  return frozen;
}

/**
 * 按「会话账户 → 物理研究档案 → 物理 run → 已发布交付版本」查权。
 * 路径只从受信根、UUID 与 hash 拼出，originalKey 绝不用于文件系统。
 */
async function loadPublishedJunkContexts(
  scope: JunkScope,
  deliveryVersion?: number,
): Promise<JunkContext[]> {
  const deps = archiveDeps();
  const { account, physicalDossierId, runId } = scope;
  const rows = await deps.database.withAccount(account, async (client) => {
    const dossier = (
      await client.query(
        "select id, bench from dossier where account_id=$1 and id=$2",
        [account, physicalDossierId],
      )
    ).rows[0] as { id?: string; bench?: string } | undefined;
    if (!dossier?.id || String(dossier.id) !== physicalDossierId)
      throw new ApiFailure("PACK_NOT_FOUND", 404, "找不到这份研究档案。");
    const run = (
      await client.query(
        "select dossier_id from swarm_run where account_id=$1 and run_id=$2",
        [account, runId],
      )
    ).rows[0] as { dossier_id?: string } | undefined;
    if (!run?.dossier_id || String(run.dossier_id) !== physicalDossierId)
      throw new ApiFailure("PACK_NOT_FOUND", 404, "找不到这次运行。");
    const caseRow = (
      await client.query(
        "select dossier_id from research_case where account_id=$1 and dossier_id=$2",
        [account, physicalDossierId],
      )
    ).rows[0] as { dossier_id?: string } | undefined;
    if (!caseRow?.dossier_id)
      throw new ApiFailure("PACK_NOT_FOUND", 404, "找不到对应的研究案卷。");
    const deliveries = deliveryVersion !== undefined
      ? (
          await client.query(
            `select version, frozen, pack_key, junk_key, archive_state
               from swarm_delivery
              where account_id=$1 and run_id=$2 and version=$3`,
            [account, runId, deliveryVersion],
          )
        ).rows
      : (
          await client.query(
            `select version, frozen, pack_key, junk_key, archive_state
               from swarm_delivery
              where account_id=$1 and run_id=$2 and archive_state='published'
              order by version desc`,
            [account, runId],
          )
        ).rows;
    if (!deliveries.length)
      throw new ApiFailure("PACK_NOT_FOUND", 404, "找不到待发布的交付版本。");
    const out: Array<{
      version: number;
      junk: JunkEntry[];
    }> = [];
    for (const rawDelivery of deliveries as Array<Record<string, unknown>>) {
      const version = assertVersion(Number(rawDelivery.version));
      if (String(rawDelivery.archive_state) !== "published")
        throw new ApiFailure("PACK_NOT_FOUND", 404, "证据包尚未发布。");
      if (String(rawDelivery.pack_key) !== packBaseKey(physicalDossierId, runId, version))
        throw new ApiFailure("ARCHIVE_MANIFEST_INVALID", 503, "交付记录里的包键与账本不一致。");
      if (String(rawDelivery.junk_key) !== junkBaseKey(physicalDossierId, runId))
        throw new ApiFailure("ARCHIVE_MANIFEST_INVALID", 503, "交付记录里的废料键与账本不一致。");
      const frozen = parsedFrozen(rawDelivery.frozen);
      const junk = Array.isArray(frozen.junk) ? (frozen.junk as JunkEntry[]) : [];
      out.push({ version, junk });
    }
    return out;
  });
  const archiveRoot = accountRoot(deps.kernelHome, account);
  return rows.map((row) => ({
    account,
    physicalDossierId,
    runId,
    version: row.version,
    dossierId: physicalDossierId,
    archiveRoot,
    frozenJunk: row.junk,
  }));
}

type MatchedJunk = {
  entry: JunkEntry;
  junkId: string;
  name: string;
  downloadable: boolean;
  expectedArchiveKey: string;
};

async function readJunkIntersection(ctx: JunkContext): Promise<MatchedJunk[]> {
  const junkBase = junkBaseKey(ctx.physicalDossierId, ctx.runId);
  let manifestBytes: Buffer | null = null;
  try {
    manifestBytes = await readRelativeBuffer(
      ctx.archiveRoot,
      `${junkBase}/manifest.json`,
      { allowHardLinks: true },
    );
  } catch (error) {
    if (error instanceof ApiFailure && error.code === "ARCHIVE_MISSING") return [];
    if (error instanceof ApiFailure && error.code === "ARCHIVE_PATH_FORBIDDEN") throw error;
    if (error instanceof ApiFailure && error.code === "ARCHIVE_CONFIG_INVALID") throw error;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestBytes.toString("utf8"));
  } catch {
    throw new ApiFailure("ARCHIVE_MANIFEST_INVALID", 503, "废料清单不是有效 JSON。");
  }
  if (!isPlainRecord(parsed) || !Array.isArray(parsed.entries))
    throw new ApiFailure("ARCHIVE_MANIFEST_INVALID", 503, "废料清单结构不符合要求。");
  const manifestEntries = parsed.entries.filter(isPlainRecord) as Array<Record<string, unknown>>;
  const keyOf = (entry: { archiveKey?: unknown; originalKey?: unknown; sha256?: unknown }) =>
    `${String(entry.archiveKey ?? "")}\u0000${String(entry.originalKey ?? "")}\u0000${String(entry.sha256 ?? "")}`;
  const manifestByKey = new Map<string, Record<string, unknown>>();
  for (const entry of manifestEntries) {
    if (typeof entry.runId === "string" && entry.runId !== ctx.runId) continue;
    manifestByKey.set(keyOf(entry), entry);
  }
  const out: MatchedJunk[] = [];
  for (const frozen of ctx.frozenJunk) {
    if (!isPlainRecord(frozen)) continue;
    const archiveKey = String(frozen.archiveKey ?? "");
    const originalKey = String(frozen.originalKey ?? "");
    const sha256 = String(frozen.sha256 ?? "");
    if (!STRICT_LOWER_SHA_RE.test(sha256)) continue;
    const manifestEntry = manifestByKey.get(keyOf(frozen));
    if (!manifestEntry) continue;
    if (
      typeof manifestEntry.sha256 === "string" &&
      manifestEntry.sha256 !== sha256
    )
      continue;
    if (
      manifestEntry.bytes !== undefined &&
      Number(manifestEntry.bytes) !== Number(frozen.bytes)
    )
      continue;
    const bytes = Number(frozen.bytes);
    if (!Number.isSafeInteger(bytes) || bytes < 0) continue;
    const reason = String(frozen.reason ?? "") as JunkEntry["reason"];
    if (!["unreferenced", "falsified", "temporary", "shared"].includes(reason)) continue;
    const expectedArchiveKey = `${junkBase}/blobs/${sha256}`;
    const downloadable = reason !== "shared" && archiveKey === expectedArchiveKey;
    const junkId = junkIdOf({ runId: ctx.runId, archiveKey, originalKey, sha256 });
    out.push({
      entry: { ...frozen, reason, bytes } as JunkEntry,
      junkId,
      name: safeJunkBasename(originalKey, sha256),
      downloadable,
      expectedArchiveKey,
    });
  }
  return out;
}

/**
 * 列出指定已发布交付版本的废料：只返回 frozen.junk 与
 * junk/RSCH-{物理dossierId}/{runId}/manifest.json 条目的交集。
 */
export async function listJunk(
  account: string,
  physicalDossierId: string,
  runId: string,
  deliveryVersion: number,
): Promise<JunkListItem[]> {
  const scope = parseJunkScope(account, physicalDossierId, runId);
  if (
    typeof deliveryVersion !== "number" ||
    !Number.isSafeInteger(deliveryVersion) ||
    deliveryVersion < 1
  )
    throw new ApiFailure("INVALID_INPUT", 400, "交付版本号必须是正整数。");
  const contexts = await loadPublishedJunkContexts(scope, deliveryVersion);
  const entries = await readJunkIntersection(contexts[0]!);
  return entries.map(({ entry, junkId, name, downloadable }) => ({
    junkId,
    name,
    reason: entry.reason,
    sha256: entry.sha256,
    bytes: entry.bytes,
    downloadable,
  }));
}

/**
 * 打开一条可下载废料：校验 junkId 为 64 位小写 hex，按已发布冻结记录定位
 * archiveKey 严格等于 junkBaseKey + /blobs/ + sha256 的对象，逐级拒绝符号链接，
 * O_NOFOLLOW 打开同一 fd 流式校验 SHA256 后从 offset 0 流式响应。
 */
export async function openJunk(
  account: string,
  physicalDossierId: string,
  runId: string,
  junkId: string,
): Promise<{
  body: ReadableStream<Uint8Array>;
  mime: string;
  bytes: number;
  sha256: string;
  name: string;
}> {
  const scope = parseJunkScope(account, physicalDossierId, runId);
  if (typeof junkId !== "string" || !STRICT_LOWER_SHA_RE.test(junkId))
    throw new ApiFailure("INVALID_INPUT", 400, "废料编号必须是 64 位小写十六进制。");
  const contexts = await loadPublishedJunkContexts(scope);
  let ctx: JunkContext | null = null;
  let found: MatchedJunk | null = null;
  for (const candidate of contexts) {
    const entries = await readJunkIntersection(candidate);
    const matched = entries.find((entry) => entry.junkId === junkId) ?? null;
    if (matched) {
      ctx = candidate;
      found = matched;
      break;
    }
  }
  if (!ctx || !found) throw new ApiFailure("RESOURCE_NOT_FOUND", 404, "废料不存在。");
  if (found.entry.reason === "shared")
    throw new ApiFailure("ARCHIVE_CONFLICT", 409, "共享废料只保留归档引用，不提供下载。");
  if (found.entry.archiveKey !== found.expectedArchiveKey)
    throw new ApiFailure("ARCHIVE_PATH_FORBIDDEN", 403, "废料归档路径不合法。");
  const relKey = `${junkBaseKey(ctx.physicalDossierId, ctx.runId)}/blobs/${found.entry.sha256}`;
  const abs = path.resolve(ctx.archiveRoot, relKey);
  if (!abs.startsWith(ctx.archiveRoot + path.sep))
    throw new ApiFailure("ARCHIVE_PATH_FORBIDDEN", 403, "废料路径越界。");
  let opened: Awaited<ReturnType<typeof openRegularNoFollow>>;
  try {
    opened = await openRegularNoFollow(ctx.archiveRoot, abs, {
      allowHardLinks: true,
      bufferLimit: 0,
    });
  } catch (error) {
    if (error instanceof ApiFailure && error.code === "ARCHIVE_MISSING")
      throw new ApiFailure("RESOURCE_NOT_FOUND", 404, "废料文件不存在。");
    throw error;
  }
  if (opened.size !== found.entry.bytes || opened.sha256 !== found.entry.sha256) {
    await opened.handle.close().catch(() => undefined);
    throw new ApiFailure("ARCHIVE_CONFLICT", 409, "废料文件摘要或大小不符，保留现场。");
  }
  const stream = opened.handle.createReadStream({ autoClose: true, start: 0 });
  const body = Readable.toWeb(stream) as ReadableStream<Uint8Array>;
  return {
    body,
    mime: "application/octet-stream",
    bytes: opened.size,
    sha256: opened.sha256,
    name: found.name,
  };
}
