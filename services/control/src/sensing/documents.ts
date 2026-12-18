/**
 * 共用感知层 · CAS 文档与目录卡仓库（54-swarm-v2-core §3/§4/§7/§8）。
 *
 * 宿主机权威数据根：<kernelHome>/swarm-data/<accountUUID>/active/<runId>/
 * 严格在 accounts/ 容器挂载之外；路径只由服务端 UUID / SHA-256 与相对键组成，
 * 拒绝绝对路径、越界与符号链接。正文 Markdown 与原始资产先按 SHA-256 原子落盘
 * （临时文件 + fsync + rename），再写 swarm_document，持久化成功才返回 DocHandle。
 */
import type pg from "pg";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { DocHandle } from "@reinlab/contracts";
import { ApiFailure } from "../api/errors";

export type PageType = DocHandle["pageType"];

export type TocItem = {
  id: string;
  title: string;
  level?: number;
  /** 1-based 行号（内部定位用；toDocHandle 会裁掉）。 */
  line?: number;
  /** 最终 Markdown 标题行首的 0 基 JS UTF-16 偏移。 */
  charOffset?: number;
};

export type Candidate = {
  id: string;
  kind: string;
  url: string;
  title?: string;
  storageKey?: string;
  assetHash?: string;
  [key: string]: unknown;
};

export type DocumentChainHop = {
  url: string;
  status?: number;
  location?: string;
};

export type StoredDocument = {
  accountId: string;
  runId: string;
  docId: string;
  id: string;
  urlKey: string;
  readProfile: string;
  observedAt: string;
  finalUrl: string;
  pageType: PageType;
  chain: unknown[];
  toc: TocItem[];
  candidates: Candidate[];
  bodyHash: string | null;
  assetHash: string | null;
  storageKey: string | null;
  title: string;
  httpStatus: number | null;
  mimeType: string | null;
  createdAt: string;
};

export type DocumentDatabase = {
  withAccount<T>(
    accountId: string,
    work: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T>;
};

export type DocumentStoreDeps = {
  database: DocumentDatabase;
  kernelHome: string;
};

let configuredStore: DocumentStoreDeps | null = null;

/** 配置文档仓库依赖（服务启动时调用）。同时兼容 (db, kernelHome) 位置参数。 */
export function configuredDocumentStore(): DocumentStoreDeps {
  return deps();
}

export function configureDocumentStore(
  optionsOrDatabase: { database?: DocumentDatabase; db?: DocumentDatabase; kernelHome: string } | DocumentDatabase,
  maybeKernelHome?: string,
): void {
  let database: DocumentDatabase | undefined;
  let kernelHome: string | undefined;
  if (typeof maybeKernelHome === "string") {
    database = optionsOrDatabase as DocumentDatabase;
    kernelHome = maybeKernelHome;
  } else {
    const options = optionsOrDatabase as {
      database?: DocumentDatabase;
      db?: DocumentDatabase;
      kernelHome: string;
    };
    database = options.database ?? options.db;
    kernelHome = options.kernelHome;
  }
  if (!database || typeof kernelHome !== "string" || !path.isAbsolute(kernelHome))
    throw new ApiFailure("DOC_STORE_CONFIG_INVALID", 500, "文档仓库需要数据库与绝对 kernelHome。");
  configuredStore = { database, kernelHome: path.resolve(kernelHome) };
}

function deps(): DocumentStoreDeps {
  if (!configuredStore)
    throw new ApiFailure("DOC_STORE_NOT_CONFIGURED", 503, "文档仓库还没配置（需要 database 与 kernelHome）。");
  return configuredStore;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RUN_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;

function assertAccount(account: string): string {
  if (typeof account !== "string" || !UUID_RE.test(account))
    throw new ApiFailure("DOC_ACCOUNT_INVALID", 400, "账户标识无效。");
  return account;
}

function assertRunKey(runId: string): string {
  if (typeof runId !== "string" || !RUN_KEY_RE.test(runId))
    throw new ApiFailure("DOC_RUN_INVALID", 400, "运行标识无效。");
  return runId;
}

function accountDirName(account: string): string {
  return assertAccount(account).toLowerCase();
}

export function accountSwarmDataRoot(kernelHome: string, account: string): string {
  return path.resolve(kernelHome, "swarm-data", accountDirName(account));
}

function runRoot(kernelHome: string, account: string, runId: string): string {
  return path.resolve(kernelHome, "swarm-data", accountDirName(account), "active", assertRunKey(runId));
}

function swarmDataBoundary(kernelHome: string): string {
  return path.resolve(kernelHome, "swarm-data");
}

/** 校验相对键：只允许普通分段，拒绝绝对路径、反斜杠、空段、.. 与编码穿越。 */
function assertSafeRelativeKey(key: string): string {
  if (
    typeof key !== "string" ||
    !key ||
    key.includes("\0") ||
    key.includes("\\") ||
    key.includes("%")
  )
    throw new ApiFailure("DOC_PATH_INVALID", 400, "文档存储键无效。");
  if (path.isAbsolute(key)) throw new ApiFailure("DOC_PATH_INVALID", 400, "文档存储键不能是绝对路径。");
  if (key.startsWith("/") || key.startsWith("~"))
    throw new ApiFailure("DOC_PATH_INVALID", 400, "文档存储键不能是绝对路径。");
  const segments = key.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === ".."))
    throw new ApiFailure("DOC_PATH_INVALID", 400, "文档存储键不能越界。");
  return segments.join("/");
}

async function assertNoSymlinkSegments(boundary: string, directory: string): Promise<void> {
  const rel = path.relative(boundary, directory);
  if (rel.startsWith("..") || path.isAbsolute(rel))
    throw new ApiFailure("DOC_PATH_FORBIDDEN", 403, "文档路径不在运行数据根内。");
  const boundaryStat = await lstat(boundary).catch(() => null);
  if (!boundaryStat || boundaryStat.isSymbolicLink() || !boundaryStat.isDirectory())
    throw new ApiFailure("DOC_PATH_FORBIDDEN", 403, "文档数据根不可用。");
  let current = boundary;
  for (const segment of rel.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const info = await lstat(current).catch(() => null);
    if (!info || info.isSymbolicLink() || !info.isDirectory())
      throw new ApiFailure("DOC_PATH_FORBIDDEN", 403, "文档目录不可用或为符号链接。");
  }
}

async function ensureRunRoot(
  kernelHome: string,
  account: string,
  runId: string,
): Promise<{ root: string; boundary: string }> {
  const boundary = swarmDataBoundary(kernelHome);
  const root = runRoot(kernelHome, account, runId);
  await mkdir(root, { recursive: true, mode: 0o700 });
  await assertNoSymlinkSegments(boundary, root);
  return { root, boundary };
}

function sha256Hex(input: Buffer | string): string {
  return createHash("sha256").update(input).digest("hex");
}

const MIME_EXT: Record<string, string> = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
  "text/html": "html",
  "text/plain": "txt",
  "text/markdown": "md",
  "application/json": "json",
};

function sniffAssetMime(bytes: Buffer, declared?: string | null): { mime: string; ext: string } {
  const declaredMime = (declared ?? "").split(";")[0].trim().toLowerCase();
  if (declaredMime && MIME_EXT[declaredMime])
    return { mime: declaredMime, ext: MIME_EXT[declaredMime] };
  if (bytes.length >= 5 && bytes.subarray(0, 5).toString("ascii").startsWith("%PDF-"))
    return { mime: "application/pdf", ext: "pdf" };
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
    return { mime: "image/png", ext: "png" };
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return { mime: "image/jpeg", ext: "jpg" };
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  )
    return { mime: "image/webp", ext: "webp" };
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString("ascii") === "GIF8")
    return { mime: "image/gif", ext: "gif" };
  return { mime: declaredMime || "application/octet-stream", ext: "bin" };
}

/** 原子写一份 CAS 对象：临时文件（0600）→ fsync → rename；返回相对键。 */
async function writeCasObject(
  kernelHome: string,
  account: string,
  runId: string,
  relKey: string,
  bytes: Buffer,
): Promise<string> {
  const safeKey = assertSafeRelativeKey(relKey);
  const { root, boundary } = await ensureRunRoot(kernelHome, account, runId);
  const target = path.resolve(root, safeKey);
  const rootPrefix = root + path.sep;
  if (!target.startsWith(rootPrefix))
    throw new ApiFailure("DOC_PATH_FORBIDDEN", 403, "文档存储键越界。");
  const parent = path.dirname(target);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await assertNoSymlinkSegments(boundary, parent);
  const realRoot = await realpath(root);
  const realParent = await realpath(parent);
  if (realParent !== realRoot && !realParent.startsWith(realRoot + path.sep))
    throw new ApiFailure("DOC_PATH_FORBIDDEN", 403, "文档目录越界。");
  const existing = await lstat(target).catch(() => null);
  if (existing?.isSymbolicLink() || (existing && !existing.isFile()))
    throw new ApiFailure("DOC_PATH_FORBIDDEN", 403, "文档对象不能是符号链接。");
  const temporary = path.join(parent, `.${path.basename(target)}.${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  return safeKey;
}

/** 读取 CAS 对象：拒绝绝对路径/越界/符号链接，零公网请求。 */
async function readCasObject(
  kernelHome: string,
  account: string,
  runId: string,
  storageKey: string | null,
): Promise<Buffer> {
  if (!storageKey) throw new ApiFailure("DOC_BODY_MISSING", 404, "这份文档没有保存正文存储键。");
  const safeKey = assertSafeRelativeKey(storageKey);
  const boundary = swarmDataBoundary(kernelHome);
  const root = runRoot(kernelHome, account, runId);
  const rootInfo = await lstat(root).catch(() => null);
  if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    const archived = await readPublishedCasObject(kernelHome, account, runId, safeKey);
    if (archived) return archived;
    throw new ApiFailure("DOC_BODY_MISSING", 404, "文档数据目录不存在。");
  }
  await assertNoSymlinkSegments(boundary, root);
  const target = path.resolve(root, safeKey);
  if (!target.startsWith(root + path.sep))
    throw new ApiFailure("DOC_PATH_FORBIDDEN", 403, "文档存储键越界。");
  // 逐段检查目标路径的父目录不是符号链接。
  let current = root;
  for (const segment of path.dirname(safeKey).split("/").filter((s) => s && s !== ".")) {
    current = path.join(current, segment);
    const info = await lstat(current).catch(() => null);
    if (!info || info.isSymbolicLink() || !info.isDirectory())
      throw new ApiFailure("DOC_PATH_FORBIDDEN", 403, "文档目录不可用或为符号链接。");
  }
  const targetInfo = await lstat(target).catch(() => null);
  if (!targetInfo) {
    const archived = await readPublishedCasObject(kernelHome, account, runId, safeKey);
    if (archived) return archived;
    throw new ApiFailure("DOC_BODY_MISSING", 404, "文档正文副本不在磁盘上。");
  }
  if (targetInfo.isSymbolicLink() || !targetInfo.isFile())
    throw new ApiFailure("DOC_PATH_FORBIDDEN", 403, "文档正文不能是符号链接。");
  const realRoot = await realpath(root);
  const realTarget = await realpath(target);
  if (!realTarget.startsWith(realRoot + path.sep))
    throw new ApiFailure("DOC_PATH_FORBIDDEN", 403, "文档正文越界。");
  return readFile(realTarget);
}

/** 已发布归档的逻辑读索引：用 frozen.objects 的原键映射到 research/junk 里的 blob。 */
async function readPublishedCasObject(
  kernelHome: string,
  account: string,
  runId: string,
  safeKey: string,
): Promise<Buffer | null> {
  if (!configuredStore) return null;
  const originalKey = `active/${assertRunKey(runId)}/${safeKey}`;
  const accountId = assertAccount(account);
  let archiveKey: string | null = null;
  try {
    archiveKey = await configuredStore.database.withAccount(accountId, async (client) => {
      const rows = (
        await client.query(
          `select version, frozen from swarm_delivery
            where account_id=$1 and run_id=$2 and archive_state='published'
            order by version desc limit 10`,
          [accountId, runId],
        )
      ).rows as Array<{ version: number; frozen: any }>;
      for (const row of rows) {
        const frozen =
          typeof row.frozen === "string" ? JSON.parse(row.frozen) : row.frozen;
        const objects = Array.isArray(frozen?.objects) ? frozen.objects : [];
        const found = objects.find((entry: any) => entry?.originalKey === originalKey);
        if (!found) continue;
        const junk = Array.isArray(frozen?.junk) ? frozen.junk : [];
        const junkEntry = junk.find((entry: any) => entry?.originalKey === originalKey);
        if (junkEntry?.reason && junkEntry.reason !== "shared" && typeof junkEntry.archiveKey === "string")
          return junkEntry.archiveKey;
        const dossierId = String(frozen?.manifest?.dossierId ?? "");
        if (!UUID_RE.test(dossierId)) return null;
        return `research/RSCH-${dossierId}/${runId}/v${Number(row.version)}/blobs/${String(found.sha256)}`;
      }
      return null;
    });
  } catch {
    return null;
  }
  if (!archiveKey) return null;
  try {
    const safeArchiveKey = assertSafeRelativeKey(archiveKey);
    const root = accountSwarmDataRoot(kernelHome, accountId);
    const target = path.resolve(root, safeArchiveKey);
    if (!target.startsWith(root + path.sep))
      throw new ApiFailure("DOC_PATH_FORBIDDEN", 403, "归档正文越界。");
    let current = root;
    const rootInfo = await lstat(root).catch(() => null);
    if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return null;
    for (const segment of safeArchiveKey.split("/").slice(0, -1)) {
      current = path.join(current, segment);
      const info = await lstat(current).catch(() => null);
      if (!info || info.isSymbolicLink() || !info.isDirectory()) return null;
    }
    const targetInfo = await lstat(target).catch(() => null);
    if (!targetInfo || targetInfo.isSymbolicLink() || !targetInfo.isFile()) return null;
    const realRoot = await realpath(root);
    const realTarget = await realpath(target);
    if (!realTarget.startsWith(realRoot + path.sep)) return null;
    return readFile(realTarget);
  } catch {
    return null;
  }
}

// ── URL 规范化与 HTML 解析辅助 ─────────────────────────────────────

/** 规范化 URL：只做无损项（小写协议/主机、去默认端口），保留路径与查询参数。 */
export function normalizeUrl(raw: string, base?: string): string {
  let url: URL;
  try {
    url = base ? new URL(raw, base) : new URL(raw);
  } catch {
    throw new ApiFailure("URL_INVALID", 400, "链接读不出来。");
  }
  url.protocol = url.protocol.toLowerCase();
  url.hostname = url.hostname.toLowerCase();
  if (url.protocol === "http:" && url.port === "80") url.port = "";
  if (url.protocol === "https:" && url.port === "443") url.port = "";
  url.hash = "";
  return url.href;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  copy: "©",
  reg: "®",
  ldquo: "“",
  rdquo: "”",
  lsquo: "‘",
  rsquo: "’",
};

function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&([a-z][a-z0-9]+);/gi, (match, name) => NAMED_ENTITIES[name.toLowerCase()] ?? match);
}

function stripInlineHtml(fragment: string): string {
  return decodeEntities(fragment.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

/** 在剥离样板之前提取标题层级（TOC）。 */
export function extractHtmlToc(html: string): TocItem[] {
  const cleaned = html.replace(/<(script|style|noscript|template|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
  const toc: TocItem[] = [];
  const seen = new Map<string, number>();
  const pattern = /<h([1-6])\b([^>]*)>([\s\S]*?)<\/h\1>/gi;
  let index = 0;
  for (const match of cleaned.matchAll(pattern)) {
    index += 1;
    const level = Number(match[1]);
    const attrs = match[2] ?? "";
    const title = stripInlineHtml(match[3] ?? "").slice(0, 300);
    if (!title) continue;
    const rawId =
      /\bid\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1] ??
      /\bname\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1] ??
      "";
    let id = rawId.replace(/[^A-Za-z0-9_.:-]+/g, "-").replace(/^-+|-+$/g, "") || `sec-${index}`;
    if (seen.has(id)) {
      const count = (seen.get(id) ?? 0) + 1;
      seen.set(id, count);
      id = `${id}-${count}`;
    } else {
      seen.set(id, 1);
    }
    toc.push({ id, title, level });
  }
  return toc;
}

export function parseMarkdownHeadings(markdown: string): TocItem[] {
  const headings: TocItem[] = [];
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  let offset = 0;
  const seen = new Map<string, number>();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (match) {
      const title = match[2].replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").trim().slice(0, 300);
      if (title) {
        const base = `sec-${i + 1}`;
        const count = (seen.get(base) ?? 0) + 1;
        seen.set(base, count);
        headings.push({
          id: count === 1 ? base : `${base}-${count}`,
          title,
          level: match[1].length,
          line: i + 1,
          charOffset: offset,
        });
      }
    }
    offset += line.length + 1;
  }
  return headings;
}

/** Markdown 标题快照（空白/emoji 偏移按 JS UTF-16 单元计）。 */
export function extractMarkdownHeadings(markdown: string): Array<{
  id: string;
  title: string;
  level: number;
  line: number;
  charOffset: number;
}> {
  return parseMarkdownHeadings(markdown).map((item) => ({
    id: item.id,
    title: item.title,
    level: item.level ?? 1,
    line: item.line ?? 1,
    charOffset: item.charOffset ?? 0,
  }));
}

/** 把页面转成 Markdown 正文：剥离脚本/导航等样板，保留标题、链接、图片与段落。 */
export function htmlToMarkdown(html: string, baseUrl?: string): string {
  const absolute = (raw: string): string => {
    try {
      return normalizeUrl(decodeEntities(raw.trim()), baseUrl);
    } catch {
      return "";
    }
  };
  const inline = (fragment: string): string => {
    let out = fragment;
    out = out.replace(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, inner) => {
      const text = stripInlineHtml(inner);
      const url = absolute(href);
      return url ? `[${text || url}](${url})` : text;
    });
    out = out.replace(/<img\b[^>]*>/gi, (tag) => {
      const src =
        /\bdata-original\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1] ??
        /\bdata-src\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1] ??
        /\bsrc\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1] ??
        "";
      const alt = /\balt\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1] ?? "";
      const url = src ? absolute(src) : "";
      return url ? `![${stripInlineHtml(alt)}](${url})` : "";
    });
    return stripInlineHtml(out);
  };

  let text = html;
  text = text.replace(/<!--[\s\S]*?-->/g, " ");
  text = text.replace(/<(script|style|noscript|template|svg|iframe|canvas|form|button|video|audio)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
  // 样板区域在正文中剥离（TOC 已在前面从原始 HTML 提取）。
  text = text.replace(/<(nav|header|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, "\n");
  text = text.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, inner) => {
    const title = inline(inner);
    return title ? `\n\n${"#".repeat(Number(level))} ${title}\n\n` : "\n\n";
  });
  text = text.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_, inner) => {
    const item = inline(inner);
    return item ? `\n- ${item}` : "\n";
  });
  text = text.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, inner) => {
    const quote = inline(inner);
    return quote ? `\n\n> ${quote}\n\n` : "\n\n";
  });
  text = text.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner) => {
    const code = decodeEntities(inner.replace(/<[^>]+>/g, ""));
    return `\n\n\`\`\`\n${code.trim()}\n\`\`\`\n\n`;
  });
  text = text.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_, inner) => `\`${stripInlineHtml(inner)}\``);
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<hr\b[^>]*>/gi, "\n\n- - -\n\n");
  text = text.replace(/<\/(p|div|section|article|main|tr|table|ul|ol|dl|figure|figcaption)>/gi, "\n\n");
  text = text.replace(/<t[dh]\b[^>]*>/gi, " ");
  text = decodeEntities(text.replace(/<[^>]+>/g, " "));
  return text
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const ASSET_IMAGE_SKIP =
  /(?:logo|icon|avatar|favicon|sprite|qrcode|qr[-_]?code|badge|button|emoji|blank|spacer|pixel|tracking|1x1|\.svg(?:\?|$)|^data:)/i;

function classifyCandidateUrl(url: string, hint: "link" | "image"): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "link";
  }
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname;
  if (hint === "image") return "high_res_image";
  if (/\.pdf$/i.test(pathname) || /\/pdf\//i.test(pathname)) return "direct_pdf";
  if (
    (host === "github.com" || host === "www.github.com") &&
    /^\/[^/]+\/[^/]+\/?$/.test(pathname) &&
    !/^\/(?:features|topics|marketplace|explore|login|signup|pricing|about|orgs|settings|search)\//i.test(pathname)
  )
    return "git_repo";
  if (
    /(?:youtube\.com|youtu\.be)$/i.test(host.replace(/^www\./, "")) ||
    /(?:bilibili\.com|b23\.tv)$/i.test(host.replace(/^www\./, ""))
  ) {
    if (
      host.includes("youtu") ||
      /\/video\/(?:BV[0-9A-Za-z]+|av\d+)/i.test(pathname) ||
      host.includes("b23.tv")
    )
      return "captioned_video";
  }
  return "link";
}

/** 从原始 HTML 提取有价值外链与候选资产（PDF / GitHub 仓库 / 视频 / 高清图）。 */
export function extractHtmlCandidates(html: string, baseUrl: string): Candidate[] {
  const cleaned = html.replace(/<(script|style|noscript|template|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
  const byUrl = new Map<string, Candidate>();
  const add = (rawUrl: string, hint: "link" | "image", title?: string) => {
    const cleanedUrl = decodeEntities(rawUrl.trim());
    if (!cleanedUrl || /^(?:javascript|mailto|tel|data):/i.test(cleanedUrl)) return;
    if (cleanedUrl.startsWith("#")) return;
    let url: string;
    try {
      url = normalizeUrl(cleanedUrl, baseUrl);
    } catch {
      return;
    }
    if (!/^https?:\/\//i.test(url)) return;
    const parsed = new URL(url);
    if (hint === "image" && ASSET_IMAGE_SKIP.test(parsed.pathname + parsed.search)) return;
    const kind = classifyCandidateUrl(url, hint);
    if (hint === "image" && kind === "link") {
      // 不应发生，图片统一归为 high_res_image。
    }
    const existing = byUrl.get(url);
    if (existing) {
      if (title && !existing.title) existing.title = title;
      return;
    }
    const id = `cand_${sha256Hex(url).slice(0, 12)}`;
    byUrl.set(url, {
      id,
      kind: hint === "image" ? "high_res_image" : kind,
      url,
      ...(title ? { title: title.slice(0, 200) } : {}),
    });
  };

  // 图片：og:image / twitter:image / img(data-original, data-src, srcset 最大项, src) / source。
  const metaPatterns = [
    /<meta[^>]+property=["']og:image(?::secure_url)?["'][^>]+content=["']([^"']+)["']/gi,
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image(?::secure_url)?["']/gi,
    /<meta[^>]+name=["']twitter:image(?::src)?["'][^>]+content=["']([^"']+)["']/gi,
  ];
  for (const pattern of metaPatterns) {
    for (const match of cleaned.matchAll(pattern)) add(match[1] ?? "", "image");
  }
  for (const match of cleaned.matchAll(/<img\b[^>]*>/gi)) {
    const tag = match[0];
    const width = Number(/\bwidth\s*=\s*["']?(\d+)/i.exec(tag)?.[1] ?? 0);
    const height = Number(/\bheight\s*=\s*["']?(\d+)/i.exec(tag)?.[1] ?? 0);
    if ((width && width < 80) || (height && height < 80)) continue;
    const srcset = /\bsrcset\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (srcset) {
      const candidates = srcset
        .split(",")
        .map((part) => {
          const bits = part.trim().split(/\s+/);
          const score = Number.parseFloat(bits[1] ?? "1") || 1;
          return { url: bits[0] ?? "", score };
        })
        .filter((item) => item.url)
        .sort((a, b) => b.score - a.score);
      if (candidates[0]) add(candidates[0].url, "image");
    }
    const src =
      /\bdata-original\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1] ??
      /\bdata-src\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1] ??
      /\bsrc\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (src) add(src, "image", /\balt\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1]);
  }

  // 链接：正文与全页外链；保留标题文字。
  for (const match of cleaned.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const attrs = match[1] ?? "";
    const href =
      /\bhref\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1] ??
      /\bhref\s*=\s*([^\s>]+)/i.exec(attrs)?.[1];
    if (!href) continue;
    const title = stripInlineHtml(match[2] ?? "");
    add(href, "link", title || undefined);
  }
  return [...byUrl.values()].slice(0, 200);
}

export type PageTypeInput = {
  html?: string;
  url?: string;
  finalUrl?: string;
  title?: string;
  mimeType?: string | null;
  httpStatus?: number | null;
  text?: string;
  toc?: TocItem[];
  candidates?: Candidate[];
};

/** 判定页面类型：primary_asset / article / hub_index / aggregator / paywall / code_repo。 */
export function detectPageType(input: string | PageTypeInput): PageType {
  const options: PageTypeInput = typeof input === "string" ? { html: input } : input;
  const url = options.finalUrl ?? options.url ?? "";
  let parsed: URL | null = null;
  try {
    parsed = url ? new URL(url) : null;
  } catch {
    parsed = null;
  }
  const mime = (options.mimeType ?? "").toLowerCase();
  if (mime.includes("application/pdf") || (parsed && /\.pdf$/i.test(parsed.pathname)))
    return "primary_asset";
  if (parsed) {
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    if (
      host === "github.com" &&
      /^\/[^/]+\/[^/]+\/?$/.test(parsed.pathname) &&
      !/^\/(?:features|topics|marketplace|explore|login|signup|pricing|about|orgs|settings|search)\//i.test(parsed.pathname)
    )
      return "code_repo";
  }
  const html = options.html ?? "";
  const text = options.text ?? (html ? stripInlineHtml(html) : "");
  const title = options.title ?? (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "");
  const candidates = options.candidates ?? (html && url ? extractHtmlCandidates(html, url) : []);
  const links = candidates.filter((c) => c.kind === "link" || c.kind === "git_repo" || c.kind === "captioned_video");
  const corpus = `${url} ${title} ${text.slice(0, 4000)}`.toLowerCase();
  if (
    /(?:paywall|subscribe to (?:continue|read)|sign in to continue|members[- ]only|premium content|付费阅读|登录后查看|订阅后查看|开通会员)/i.test(
      corpus,
    ) ||
    options.httpStatus === 402
  )
    return "paywall";
  if (options.httpStatus === 401 || options.httpStatus === 403) {
    if (/(?:login|sign in|登录|权限)/i.test(corpus)) return "paywall";
  }
  const linkCount = links.length;
  const domains = new Set<string>();
  for (const link of links) {
    try {
      domains.add(new URL(link.url).hostname.toLowerCase().replace(/^www\./, ""));
    } catch {
      // ignore invalid
    }
  }
  const textLength = text.trim().length;
  const substantiveEduPage =
    textLength >= 1500 &&
    /(?:syllabus|exam|exams|lecture|chapter|book|course|tutorial|notes|problem[- ]?set)/i.test(
      `${title} ${url}`,
    );
  const hubTitle =
    !substantiveEduPage &&
    /(?:^\s*|\b)(?:index|directory|catalog|archive|category|list|hub|目录|索引|分类|合集|导航)/i.test(
      title,
    );
  const aggregatorHint = /(?:aggregator|聚合|热点|排行|news digest|roundup|daily)/i.test(`${title} ${url}`);
  if (aggregatorHint || (linkCount >= 8 && domains.size >= 4 && textLength < 2000)) return "aggregator";
  if (
    hubTitle ||
    (linkCount >= 10 && linkCount * 180 >= Math.max(textLength, 1)) ||
    (options.toc && options.toc.length <= 2 && linkCount >= 12 && textLength < 1500)
  )
    return "hub_index";
  return "article";
}

export function extractHtmlTitle(html: string): string {
  const og =
    /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i.exec(html)?.[1] ??
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i.exec(html)?.[1] ??
    /<meta[^>]+name=["']twitter:title["'][^>]+content=["']([^"']+)["']/i.exec(html)?.[1];
  if (og) return decodeEntities(og).replace(/\s+/g, " ").trim().slice(0, 180);
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  return title ? stripInlineHtml(title).slice(0, 180) : "";
}

function alignToc(toc: TocItem[] | undefined, markdown: string): TocItem[] {
  const headings = parseMarkdownHeadings(markdown);
  const source = toc && toc.length > 0 ? toc : headings;
  const normalizedTitle = (value: string) =>
    value
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  let cursor = 0;
  return source.map((item, index) => {
    let line = typeof item.line === "number" && item.line >= 1 ? item.line : undefined;
    if (!line) {
      const target = normalizedTitle(item.title ?? "");
      let found = -1;
      for (let i = cursor; i < headings.length; i += 1) {
        if (normalizedTitle(headings[i].title) === target) {
          found = i;
          break;
        }
      }
      if (found < 0) {
        for (let i = 0; i < headings.length; i += 1) {
          if (normalizedTitle(headings[i].title) === target) {
            found = i;
            break;
          }
        }
      }
      if (found >= 0) {
        line = headings[found].line;
        cursor = found + 1;
      }
    }
    if (!line) {
      // 样板标题（导航/页眉等）在正文剥离后没有对应行：给它一个稳定锚点，
      // 避免目录卡里出现无法读取的节。
      line = headings[Math.min(cursor, Math.max(headings.length - 1, 0))]?.line ?? 1;
    }
    return {
      id: item.id || `sec-${index + 1}`,
      title: item.title,
      ...(typeof item.level === "number" ? { level: item.level } : {}),
      ...(line ? { line } : {}),
      ...(typeof item.charOffset === "number" ? { charOffset: item.charOffset } : {}),
    };
  });
}

function parseJsonArray<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }
  if (value && typeof value === "object") return [value as T];
  return [];
}

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? value : date.toISOString();
  }
  return new Date(0).toISOString();
}

function normalizeRow(row: any): StoredDocument {
  const docId = String(row.doc_id ?? row.docId ?? "");
  const observed = toIso(row.observed_at ?? row.observedAt ?? new Date().toISOString());
  const created = toIso(row.created_at ?? row.createdAt ?? observed);
  return {
    accountId: String(row.account_id ?? row.accountId ?? ""),
    runId: String(row.run_id ?? row.runId ?? ""),
    docId,
    id: docId,
    urlKey: String(row.url_key ?? row.urlKey ?? ""),
    readProfile: String(row.read_profile ?? row.readProfile ?? "default"),
    observedAt: observed,
    finalUrl: String(row.final_url ?? row.finalUrl ?? ""),
    pageType: (row.page_type ?? row.pageType ?? "article") as PageType,
    chain: parseJsonArray<DocumentChainHop>(row.chain),
    toc: parseJsonArray<TocItem>(row.toc),
    candidates: parseJsonArray<Candidate>(row.candidates),
    bodyHash: row.body_hash ?? row.bodyHash ?? null,
    assetHash: row.asset_hash ?? row.assetHash ?? null,
    storageKey: row.storage_key ?? row.storageKey ?? null,
    title: String(row.title ?? ""),
    httpStatus:
      row.http_status === null || row.http_status === undefined || row.httpStatus === undefined
        ? null
        : Number(row.http_status ?? row.httpStatus),
    mimeType: row.mime_type ?? row.mimeType ?? null,
    createdAt: created,
  };
}

export type AssetInput = {
  bytes: Buffer;
  mimeType?: string | null;
  url?: string;
  ext?: string;
};

export type StoreDocumentInput = {
  account?: string;
  runId?: string;
  docId?: string;
  url?: string;
  urlKey?: string;
  finalUrl?: string;
  readProfile?: string;
  observedAt?: string | Date;
  pageType?: PageType;
  title?: string;
  html?: string;
  markdown?: string;
  body?: string | Buffer;
  chain?: unknown[];
  toc?: TocItem[];
  candidates?: Candidate[];
  assets?: AssetInput[];
  bodyHash?: string;
  assetHash?: string | null;
  httpStatus?: number | null;
  mimeType?: string | null;
};

export type ToDocHandleOptions = {
  tocOffset?: number;
  tocLimit?: number;
  candidateOffset?: number;
  candidateLimit?: number;
  toc?: { offset?: number; limit?: number };
  candidates?: { offset?: number; limit?: number };
};

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(Math.max(Math.trunc(num), min), max);
}

/** 紧凑目录卡：含 id/title/finalUrl/fetchedAt/pageType/hash 与分页 TOC/候选。 */
export function toDocHandle(doc: StoredDocument, options: ToDocHandleOptions = {}): DocHandle {
  const tocOffset = Math.max(
    Number(options.tocOffset ?? options.toc?.offset ?? 0) || 0,
    0,
  );
  const tocLimit = clampInt(options.tocLimit ?? options.toc?.limit, 8, 1, 100);
  const candOffset = Math.max(
    Number(options.candidateOffset ?? options.candidates?.offset ?? 0) || 0,
    0,
  );
  const candLimit = clampInt(options.candidateLimit ?? options.candidates?.limit, 8, 1, 100);
  const tocSlice = doc.toc.slice(tocOffset, tocOffset + tocLimit).map((item) => ({
    id: String(item.id ?? ""),
    title: String(item.title ?? ""),
  }));
  const candidateSlice = doc.candidates.slice(candOffset, candOffset + candLimit).map((item) => ({
    id: String(item.id ?? ""),
    kind: String(item.kind ?? "link"),
    url: String(item.url ?? ""),
  }));
  const more = tocOffset + tocSlice.length < doc.toc.length || candOffset + candidateSlice.length < doc.candidates.length;
  return {
    id: doc.docId,
    title: doc.title,
    finalUrl: doc.finalUrl,
    fetchedAt: doc.observedAt,
    pageType: doc.pageType,
    hash: doc.bodyHash ?? doc.assetHash ?? "",
    toc: tocSlice,
    candidates: candidateSlice,
    more,
  };
}

function parseInputOverload<T extends { account?: string; runId?: string }>(
  accountOrInput: string | T,
  runIdOrUndefined?: string | T,
  maybeInput?: T,
): T & { account: string; runId: string } {
  if (typeof accountOrInput === "string") {
    if (typeof runIdOrUndefined !== "string")
      throw new ApiFailure("DOC_ARGUMENT_INVALID", 400, "需要 account、runId 和输入。");
    return {
      ...((maybeInput ?? {}) as T),
      account: accountOrInput,
      runId: runIdOrUndefined,
    } as T & { account: string; runId: string };
  }
  const input = accountOrInput as T & { account?: string; runId?: string };
  if (!input.account || !input.runId)
    throw new ApiFailure("DOC_ARGUMENT_INVALID", 400, "需要 account 和 runId。");
  return input as T & { account: string; runId: string };
}

/** 把原始资产字节按 SHA-256 原子写入 CAS，返回相对键与摘要。 */
export async function storeDocumentAsset(
  account: string,
  runId: string,
  bytes: Buffer,
  options: { mimeType?: string | null; ext?: string } = {},
): Promise<{ hash: string; storageKey: string; mimeType: string; bytes: number }> {
  assertAccount(account);
  assertRunKey(runId);
  const { kernelHome } = deps();
  if (!Buffer.isBuffer(bytes)) throw new ApiFailure("DOC_ASSET_INVALID", 400, "资产必须是字节。");
  const hash = sha256Hex(bytes);
  const sniffed = sniffAssetMime(bytes, options.mimeType ?? null);
  const ext = (options.ext ?? sniffed.ext).replace(/[^a-z0-9]/gi, "").toLowerCase() || "bin";
  const relKey = `assets/sha256/${hash.slice(0, 2)}/${hash}.${ext}`;
  await writeCasObject(kernelHome, account, runId, relKey, bytes);
  return { hash, storageKey: relKey, mimeType: sniffed.mime, bytes: bytes.length };
}

/** 从本 run 宿主 CAS 安全读取已存资产字节（零公网请求；不存在返回 null）。 */
export async function readDocumentAsset(
  account: string,
  runId: string,
  storageKey: string,
): Promise<Buffer | null> {
  assertAccount(account);
  assertRunKey(runId);
  if (!storageKey) return null;
  const { kernelHome } = deps();
  try {
    return await readCasObject(kernelHome, account, runId, storageKey);
  } catch (error) {
    if (error instanceof ApiFailure && error.code === "DOC_BODY_MISSING") return null;
    throw error;
  }
}

/**
 * 写入一份文档：正文/资产先原子落盘，再入库 swarm_document；持久化成功才返回 DocHandle。
 * 支持 storeDocument(input) 或 storeDocument(account, runId, input)。
 */
export async function storeDocument(input: StoreDocumentInput): Promise<DocHandle>;
export async function storeDocument(
  account: string,
  runId: string,
  input: StoreDocumentInput,
): Promise<DocHandle>;
export async function storeDocument(
  accountOrInput: string | StoreDocumentInput,
  runIdOrInput?: string | StoreDocumentInput,
  maybeInput?: StoreDocumentInput,
): Promise<DocHandle> {
  const input = parseInputOverload<StoreDocumentInput>(
    accountOrInput,
    runIdOrInput as string | StoreDocumentInput | undefined,
    maybeInput,
  );
  const account = assertAccount(input.account);
  const runId = assertRunKey(input.runId);
  const { database, kernelHome } = deps();

  const rawHtml = typeof input.html === "string" ? input.html : "";
  const bodyBuffer: Buffer = Buffer.isBuffer(input.body)
    ? input.body
    : typeof input.body === "string"
      ? Buffer.from(input.body, "utf8")
      : typeof input.markdown === "string"
        ? Buffer.from(input.markdown, "utf8")
        : rawHtml
          ? Buffer.from(htmlToMarkdown(rawHtml, input.finalUrl ?? input.urlKey ?? input.url), "utf8")
          : Buffer.from("", "utf8");
  const markdown = bodyBuffer.toString("utf8");

  const extractedToc = rawHtml ? extractHtmlToc(rawHtml) : [];
  const baseUrl = input.finalUrl ?? input.urlKey ?? input.url ?? "https://invalid.local/";
  const extractedCandidates = rawHtml ? extractHtmlCandidates(rawHtml, baseUrl) : [];
  const toc = alignToc(input.toc ?? (extractedToc.length ? extractedToc : undefined), markdown);
  const candidates: Candidate[] = (input.candidates ?? extractedCandidates).map((c) => ({ ...c }));

  const title = (input.title ?? (rawHtml ? extractHtmlTitle(rawHtml) : "") ?? "").slice(0, 400);
  const normalizedUrlKey = (() => {
    const raw = input.urlKey ?? input.finalUrl ?? input.url ?? "";
    if (!raw) throw new ApiFailure("DOC_URL_MISSING", 400, "文档缺少 URL。");
    try {
      return normalizeUrl(raw);
    } catch {
      return raw;
    }
  })();
  const finalUrl = input.finalUrl ?? input.url ?? normalizedUrlKey;
  const pageType: PageType =
    input.pageType ??
    detectPageType({
      html: rawHtml,
      text: markdown,
      finalUrl,
      title,
      mimeType: input.mimeType,
      httpStatus: input.httpStatus,
      toc,
      candidates,
    });

  // 资产先原子写入 CAS，并把 storageKey 挂回候选（若有同一 URL）。
  const assetHashes: string[] = [];
  for (const asset of input.assets ?? []) {
    const stored = await storeDocumentAsset(account, runId, asset.bytes, {
      mimeType: asset.mimeType,
      ...(asset.ext ? { ext: asset.ext } : {}),
    });
    assetHashes.push(stored.hash);
    if (asset.url) {
      const normalizedAssetUrl = (() => {
        try {
          return normalizeUrl(asset.url);
        } catch {
          return asset.url;
        }
      })();
      const candidate = candidates.find((c) => c.url === normalizedAssetUrl || c.url === asset.url);
      if (candidate) {
        candidate.storageKey = stored.storageKey;
        candidate.assetHash = stored.hash;
      }
    }
  }

  const bodyHash = sha256Hex(bodyBuffer);
  const storageKey = `objects/sha256/${bodyHash.slice(0, 2)}/${bodyHash}.md`;
  await writeCasObject(kernelHome, account, runId, storageKey, bodyBuffer);

  const assetHash =
    input.assetHash ??
    (assetHashes.length === 0
      ? null
      : assetHashes.length === 1
        ? assetHashes[0]
        : sha256Hex(assetHashes.join(":")));
  const docId = input.docId ?? randomUUID();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(docId))
    throw new ApiFailure("DOC_ID_INVALID", 400, "文档标识无效。");
  const readProfile = (input.readProfile ?? "default").slice(0, 80) || "default";
  const observedAt =
    input.observedAt instanceof Date
      ? input.observedAt.toISOString()
      : typeof input.observedAt === "string" && !Number.isNaN(new Date(input.observedAt).getTime())
        ? new Date(input.observedAt).toISOString()
        : new Date().toISOString();

  const row = await database.withAccount(account, async (client) => {
    const result = await client.query(
      `insert into swarm_document (
         account_id, run_id, doc_id, url_key, read_profile, observed_at, final_url, page_type,
         chain, toc, candidates, body_hash, asset_hash, storage_key, title, http_status, mime_type
       ) values (
         $1, $2, $3, $4, $5, $6::timestamptz, $7, $8,
         $9::jsonb, $10::jsonb, $11::jsonb, $12, $13, $14, $15, $16, $17
       )
       returning *`,
      [
        account,
        runId,
        docId,
        normalizedUrlKey,
        readProfile,
        observedAt,
        finalUrl,
        pageType,
        JSON.stringify(input.chain ?? []),
        JSON.stringify(toc),
        JSON.stringify(candidates),
        bodyHash,
        assetHash,
        storageKey,
        title,
        input.httpStatus ?? null,
        input.mimeType ?? null,
      ],
    );
    return result.rows[0];
  });
  return toDocHandle(normalizeRow(row));
}

export function getDocument(account: string, runId: string, docId: string): Promise<StoredDocument | null>;
export function getDocument(input: {
  account: string;
  runId: string;
  docId?: string;
  urlKey?: string;
  readProfile?: string;
}): Promise<StoredDocument | null>;
export async function getDocument(
  accountOrInput: string | { account: string; runId: string; docId?: string; urlKey?: string; readProfile?: string },
  runId?: string,
  docId?: string,
): Promise<StoredDocument | null> {
  const input =
    typeof accountOrInput === "string"
      ? { account: accountOrInput, runId: runId ?? "", docId }
      : accountOrInput;
  const account = assertAccount(input.account);
  const runKey = assertRunKey(input.runId);
  const { database } = deps();
  const row = await database.withAccount(account, async (client) => {
    if (input.docId) {
      const result = await client.query(
        `select * from swarm_document
          where account_id=$1 and run_id=$2 and doc_id=$3
          limit 1`,
        [account, runKey, input.docId],
      );
      return result.rows[0] ?? null;
    }
    if (input.urlKey) {
      const result = await client.query(
        `select * from swarm_document
          where account_id=$1 and run_id=$2 and url_key=$3
            and read_profile=$4
          order by observed_at desc, created_at desc
          limit 1`,
        [account, runKey, input.urlKey, input.readProfile ?? "default"],
      );
      return result.rows[0] ?? null;
    }
    return null;
  });
  return row ? normalizeRow(row) : null;
}

export type ReadSectionOptions = {
  sectionId?: string;
  offset?: number;
  limit?: number;
  cursor?: string;
};

export type DocumentSectionLine = { line: number; number: number; text: string };

export type DocumentSectionSlice = {
  docId: string;
  sectionId: string | null;
  sectionNumber: number | null;
  sectionTitle: string | null;
  offset: number;
  limit: number;
  startLine: number;
  endLine: number;
  lines: DocumentSectionLine[];
  text: string;
  numberedText: string;
  nextOffset: number | null;
  cursor: string | null;
  nextCursor: string | null;
  more: boolean;
  totalLines: number;
};

function findTocLine(toc: TocItem[], item: TocItem, lines: string[]): number | null {
  if (typeof item.line === "number" && item.line >= 1) return item.line;
  const target = item.title.trim().toLowerCase();
  const headingRe = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
  for (let i = 0; i < lines.length; i += 1) {
    const match = headingRe.exec(lines[i]);
    if (!match) continue;
    if (match[2].trim().toLowerCase() === target) return i + 1;
  }
  return null;
}

/** 读取 CAS 正文的指定节/偏移片段，带节号、行号与续页游标；零公网请求。 */
export async function readDocumentSection(
  account: string,
  runId: string,
  docId: string,
  options: ReadSectionOptions = {},
): Promise<DocumentSectionSlice> {
  const accountId = assertAccount(account);
  const runKey = assertRunKey(runId);
  const doc = await getDocument(accountId, runKey, docId);
  if (!doc) throw new ApiFailure("DOC_NOT_FOUND", 404, "文档不存在或不属于这个运行。");
  const { kernelHome } = deps();
  const body = await readCasObject(kernelHome, accountId, runKey, doc.storageKey);
  const lines = body.toString("utf8").split(/\r?\n/);
  const totalLines = lines.length;

  let sectionId: string | null = null;
  let sectionNumber: number | null = null;
  let sectionTitle: string | null = null;
  let rangeStart = 1;
  let rangeEnd = totalLines;
  if (options.sectionId !== undefined) {
    const tocIndex = doc.toc.findIndex((entry) => entry.id === options.sectionId);
    if (tocIndex < 0) throw new ApiFailure("DOC_SECTION_NOT_FOUND", 404, "找不到这一节。");
    const entry = doc.toc[tocIndex];
    const located = findTocLine(doc.toc, entry, lines);
    if (!located) throw new ApiFailure("DOC_SECTION_NOT_FOUND", 404, "正文里找不到这一节的位置。");
    sectionId = entry.id;
    sectionNumber = tocIndex + 1;
    sectionTitle = entry.title;
    const level = entry.level ?? 1;
    rangeStart = located;
    rangeEnd = totalLines;
    for (let i = tocIndex + 1; i < doc.toc.length; i += 1) {
      const next = doc.toc[i];
      const nextLevel = next.level ?? 1;
      if (nextLevel <= level) {
        const nextLine = findTocLine(doc.toc, next, lines);
        if (nextLine) {
          rangeEnd = Math.max(rangeStart, nextLine - 1);
          break;
        }
      }
    }
  }

  const limit = clampInt(options.limit, 40, 1, 200);
  let offset = Math.max(0, Math.trunc(Number(options.offset ?? 0) || 0));
  if (options.cursor && (!Number.isFinite(Number(options.offset)) || options.offset === undefined)) {
    const match = /^line:(\d+)$/.exec(options.cursor);
    if (match) {
      const nextGlobalLine = Number(match[1]);
      offset = Math.max(0, nextGlobalLine - rangeStart);
    }
  }
  const rangeLength = Math.max(0, rangeEnd - rangeStart + 1);
  const startIndex = Math.min(offset, rangeLength);
  const sliceLines: DocumentSectionLine[] = [];
  for (let i = startIndex; i < Math.min(rangeLength, startIndex + limit); i += 1) {
    const lineNumber = rangeStart + i;
    const text = lines[lineNumber - 1] ?? "";
    sliceLines.push({ line: lineNumber, number: lineNumber, text });
  }
  const nextOffset = startIndex + sliceLines.length < rangeLength ? startIndex + sliceLines.length : null;
  const nextGlobalLine = startIndex + sliceLines.length < rangeLength ? rangeStart + startIndex + sliceLines.length : null;
  const cursor = nextGlobalLine !== null ? `line:${nextGlobalLine}` : null;
  const startLine = sliceLines[0]?.line ?? rangeStart;
  const endLine = sliceLines.at(-1)?.line ?? rangeStart - 1;
  return {
    docId: doc.docId,
    sectionId,
    sectionNumber,
    sectionTitle,
    offset: startIndex,
    limit,
    startLine,
    endLine,
    lines: sliceLines,
    text: sliceLines.map((item) => item.text).join("\n"),
    numberedText: sliceLines.map((item) => `${item.line}: ${item.text}`).join("\n"),
    nextOffset,
    cursor,
    nextCursor: cursor,
    more: nextOffset !== null,
    totalLines,
  };
}

export type GrepOptions = {
  query: string;
  regex?: boolean;
  limit?: number;
  context?: number;
  caseSensitive?: boolean;
};

export type GrepMatch = {
  line: number;
  text: string;
  before: string[];
  after: string[];
};

export type GrepResult = {
  docId: string;
  query: string;
  regex: boolean;
  matches: GrepMatch[];
  hits: GrepMatch[];
  total: number;
  truncated: boolean;
  context: number;
};

/** 在 CAS 正文内搜索（普通子串或正则），返回行号与上下文；零公网请求。 */
export async function grepDocument(
  account: string,
  runId: string,
  docId: string,
  options: GrepOptions,
): Promise<GrepResult> {
  const accountId = assertAccount(account);
  const runKey = assertRunKey(runId);
  const query = typeof options?.query === "string" ? options.query : "";
  if (!query) throw new ApiFailure("DOC_GREP_QUERY_INVALID", 400, "搜索词不能为空。");
  const doc = await getDocument(accountId, runKey, docId);
  if (!doc) throw new ApiFailure("DOC_NOT_FOUND", 404, "文档不存在或不属于这个运行。");
  const { kernelHome } = deps();
  const body = await readCasObject(kernelHome, accountId, runKey, doc.storageKey);
  const lines = body.toString("utf8").split(/\r?\n/);
  const regex = Boolean(options.regex);
  const caseSensitive = Boolean(options.caseSensitive);
  let matcher: (line: string) => boolean;
  if (regex) {
    let compiled: RegExp;
    try {
      compiled = new RegExp(query, caseSensitive ? "" : "i");
    } catch {
      throw new ApiFailure("DOC_GREP_REGEX_INVALID", 400, "正则表达式写法无效。");
    }
    matcher = (line) => {
      compiled.lastIndex = 0;
      return compiled.test(line);
    };
  } else {
    const needle = caseSensitive ? query : query.toLowerCase();
    matcher = (line) => (caseSensitive ? line : line.toLowerCase()).includes(needle);
  }
  const context = clampInt(options.context, 2, 0, 10);
  const limit = clampInt(options.limit, 20, 1, 100);
  const all: GrepMatch[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!matcher(lines[i])) continue;
    all.push({
      line: i + 1,
      text: lines[i],
      before: lines.slice(Math.max(0, i - context), i),
      after: lines.slice(i + 1, Math.min(lines.length, i + 1 + context)),
    });
  }
  const matches = all.slice(0, limit);
  return {
    docId: doc.docId,
    query,
    regex,
    matches,
    hits: matches,
    total: all.length,
    truncated: all.length > matches.length,
    context,
  };
}
