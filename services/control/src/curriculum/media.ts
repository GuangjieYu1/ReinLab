/**
 * 课程台的媒体能力：本地 KaTeX 静态资源、公网视频/GitHub 只读预览、MiMo TTS。
 *
 * 预览只允许公网 HTTP(S)，逐跳校验 DNS 与重定向，连接固定到已核验地址；真实
 * 请求走 curl（不经过 shell），30 分钟按规范化 URL 缓存并限制响应字节与超时。
 * TTS 优先 Magpie 的 xiaomi/mimo-v2.5-tts，校验 WAV 头，失败降级 macOS say，
 * 响应头和结果都如实标注实际引擎；文本上限 600 字，按账户/引擎/音色/摘要缓存
 * 并合并在途请求，成功调用计入会话预算。
 */
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { createRequire } from "node:module";
import path from "node:path";
import {
  mkdir,
  lstat,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { ApiFailure } from "../api/errors";
import { isRecord, text } from "./types";

const UUID_RE = /^[0-9a-f-]{36}$/;
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const PREVIEW_TTL_MS = 30 * 60 * 1000;
const PREVIEW_CACHE_MAX = 120;
const MAX_REDIRECTS = 5;
const MAX_FETCH_BYTES = 1_800_000;
const MAX_TTS_CHARS = 600;
const TTS_GATEWAY = "http://127.0.0.1:3425";
const TTS_MODEL = "xiaomi/mimo-v2.5-tts";
export const TTS_VOICES = ["冰糖", "茉莉", "苏打", "白桦"] as const;
export type TtsVoice = (typeof TTS_VOICES)[number];

function within(root: string, target: string): boolean {
  return target === root || target.startsWith(root + path.sep);
}

// ── KaTeX ────────────────────────────────────────────────────────────────

const KATEX_FILES =
  /^(?:katex\.min\.(?:css|js)|fonts\/[A-Za-z0-9_-]+\.(?:woff2|woff|ttf))$/;
const KATEX_MIME: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
};

export interface KatexAsset {
  bytes: Buffer;
  contentType: string;
  cacheControl: string;
}

let katexRootPromise: Promise<string> | null = null;

export function resolveKatexRoot(): Promise<string> {
  if (!katexRootPromise) {
    katexRootPromise = (async () => {
      try {
        const require = createRequire(import.meta.url);
        const packageFile = require.resolve("katex/package.json");
        const root = path.join(path.dirname(packageFile), "dist");
        const real = await realpath(root);
        const info = await stat(real);
        if (!info.isDirectory()) throw new Error("KATEX_DIST_NOT_DIRECTORY");
        return real;
      } catch {
        throw new ApiFailure(
          "KATEX_UNAVAILABLE",
          503,
          "KaTeX 静态资源不可用：控制面未安装 katex 包。",
        );
      }
    })();
  }
  return katexRootPromise;
}

function assertKatexRelative(raw: string): string {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.length > 256 ||
    raw.includes("%") ||
    raw.includes("\\") ||
    raw.includes("\u0000") ||
    raw.includes("?") ||
    raw.includes("#") ||
    raw.startsWith("/")
  )
    throw new ApiFailure("KATEX_NOT_FOUND", 404, "找不到该 KaTeX 资源。");
  const normalized = path.posix.normalize(raw);
  if (
    normalized !== raw ||
    raw.split("/").some((part) => !part || part === "." || part === "..") ||
    !KATEX_FILES.test(raw)
  )
    throw new ApiFailure("KATEX_NOT_FOUND", 404, "找不到该 KaTeX 资源。");
  return raw;
}

/** 白名单 + realpath 边界校验；越界符号链接和编码分隔符都拒绝。 */
export async function loadKatexAsset(
  relativePath: string,
  options?: { root?: string },
): Promise<KatexAsset> {
  const relative = assertKatexRelative(relativePath);
  const root = options?.root
    ? await realpath(options.root).catch(() => {
        throw new ApiFailure("KATEX_NOT_FOUND", 404, "找不到该 KaTeX 资源。");
      })
    : await resolveKatexRoot();
  const candidate = path.join(root, ...relative.split("/"));
  const direct = await lstat(candidate).catch(() => null);
  if (!direct?.isFile() || direct.isSymbolicLink())
    throw new ApiFailure("KATEX_NOT_FOUND", 404, "找不到该 KaTeX 资源。");
  const real = await realpath(candidate).catch(() => null);
  if (!real || !within(root, real))
    throw new ApiFailure("KATEX_NOT_FOUND", 404, "找不到该 KaTeX 资源。");
  const info = await stat(real);
  if (!info.isFile())
    throw new ApiFailure("KATEX_NOT_FOUND", 404, "找不到该 KaTeX 资源。");
  const extension = path.extname(real).toLowerCase();
  const contentType = KATEX_MIME[extension];
  if (!contentType)
    throw new ApiFailure("KATEX_NOT_FOUND", 404, "找不到该 KaTeX 资源。");
  return {
    bytes: await readFile(real),
    contentType,
    cacheControl: "public, max-age=86400, immutable",
  };
}

// ── 公网预览：SSRF 校验 ─────────────────────────────────────────────────

export interface ResolvedAddress {
  address: string;
  family: number;
}

export type DnsResolver = (
  hostname: string,
) => Promise<ReadonlyArray<ResolvedAddress>>;

export interface ValidatedPublicUrl {
  url: URL;
  addresses: ResolvedAddress[];
}

const defaultResolver: DnsResolver = async (hostname) => {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => ({
    address: record.address,
    family: record.family,
  }));
};

function parseIpv4(address: string): number[] | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255))
    return null;
  return octets;
}

function isPublicIpv4(address: string): boolean {
  const octets = parseIpv4(address);
  if (!octets) return false;
  const value =
    ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
  const blocked: Array<[number, number]> = [
    [0x00000000, 8], // 0.0.0.0/8
    [0x0a000000, 8], // 10/8
    [0x64400000, 10], // 100.64/10 CGNAT
    [0x7f000000, 8], // 127/8
    [0xa9fe0000, 16], // 169.254/16
    [0xac100000, 12], // 172.16/12
    [0xc0000000, 24], // 192.0.0/24
    [0xc0000200, 24], // 192.0.2/24
    [0xc0586300, 24], // 192.88.99/24
    [0xc0a80000, 16], // 192.168/16
    [0xc6120000, 15], // 198.18/15
    [0xc6336400, 24], // 198.51.100/24
    [0xcb007100, 24], // 203.0.113/24
    [0xe0000000, 4], // 224/4
    [0xf0000000, 4], // 240/4
  ];
  for (const [base, bits] of blocked) {
    const mask = bits === 32 ? 0xffffffff : (0xffffffff << (32 - bits)) >>> 0;
    if ((value & mask) >>> 0 === (base & mask) >>> 0) return false;
  }
  return true;
}

function expandIpv6(address: string): number[] | null {
  let value = address.toLowerCase().split("%")[0];
  if (!value) return null;
  if (value.includes(".")) {
    const lastColon = value.lastIndexOf(":");
    if (lastColon < 0) return null;
    const embedded = parseIpv4(value.slice(lastColon + 1));
    if (!embedded) return null;
    value =
      value.slice(0, lastColon + 1) +
      `${((embedded[0] << 8) | embedded[1]).toString(16)}:` +
      `${((embedded[2] << 8) | embedded[3]).toString(16)}`;
  }
  const halves = value.split("::");
  if (halves.length > 2) return null;
  const groups = (part: string): number[] =>
    part
      ? part.split(":").map((group) => {
          if (!/^[0-9a-f]{1,4}$/.test(group)) return NaN;
          return parseInt(group, 16);
        })
      : [];
  const left = groups(halves[0]);
  const right = halves.length === 2 ? groups(halves[1]) : [];
  if ([...left, ...right].some((group) => !Number.isFinite(group))) return null;
  const zeros = 8 - left.length - right.length;
  if (zeros < 0) return null;
  return [...left, ...Array.from({ length: zeros }, () => 0), ...right];
}

function isPublicIpv6(address: string): boolean {
  const groups = expandIpv6(address);
  if (!groups || groups.length !== 8) return false;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  if (groups.every((group) => group === 0)) return false; // ::
  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0 &&
    g6 === 0 &&
    g7 === 1
  )
    return false; // ::1
  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0xffff
  )
    return false; // IPv4-mapped
  if (
    g0 === 0x64 &&
    g1 === 0xff9b &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0
  )
    return false; // NAT64
  if (g0 === 0x2002) return false; // 6to4
  if (g0 === 0x2001 && g1 === 0) return false; // Teredo
  if (g0 === 0x2001 && g1 === 0xdb8) return false; // 文档
  if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0010) return false; // ORCHID
  if (g0 === 0x2001 && g1 === 0x0002) return false; // benchmarking
  if (g0 === 0x3fff && (g1 & 0xf000) === 0) return false; // 3fff::/20 文档
  if ((g0 & 0xfe00) === 0xfc00) return false; // fc00::/7
  if ((g0 & 0xffc0) === 0xfe80) return false; // fe80::/10
  if ((g0 & 0xffc0) === 0xfec0) return false; // fec0::/10 旧 site-local
  if ((g0 & 0xff00) === 0xff00) return false; // ff00::/8 multicast
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return false; // 100::/64
  if ((g0 & 0xe000) !== 0x2000) return false; // 只放全球单播 2000::/3
  return true;
}

function isTunFakeIpv4(address: string): boolean {
  const octets = parseIpv4(address);
  if (!octets) return false;
  return octets[0] === 198 && (octets[1] === 18 || octets[1] === 19);
}

function isPublicHostname(host: string): boolean {
  if (!host.includes(".")) return false;
  if (
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa") ||
    host.endsWith(".lan") ||
    host.endsWith(".intranet")
  )
    return false;
  const tld = host.slice(host.lastIndexOf(".") + 1);
  return /^[a-z]{2,24}$/.test(tld);
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isPublicIpv4(address);
  if (family === 6) return isPublicIpv6(address);
  return false;
}

function rejectUrl(message: string): never {
  throw new ApiFailure("BAD_URL", 400, message);
}

export async function assertPublicUrl(
  raw: string,
  resolver: DnsResolver = defaultResolver,
): Promise<ValidatedPublicUrl> {
  const input = typeof raw === "string" ? raw.trim() : "";
  if (!input || input.length > 4_096)
    rejectUrl("仅支持公开的 http/https 链接。");
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    rejectUrl("仅支持公开的 http/https 链接。");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    rejectUrl("仅支持公开的 http/https 链接。");
  if (parsed.username || parsed.password)
    rejectUrl("链接不能包含用户名或密码。");
  if (parsed.port && parsed.port !== "80" && parsed.port !== "443")
    rejectUrl("链接端口只能是 80 或 443。");
  const host = parsed.hostname
    .replace(/^\[/, "")
    .replace(/\]$/, "")
    .replace(/\.$/, "")
    .toLowerCase();
  if (!host || host.includes("%"))
    rejectUrl("仅支持公开的 http/https 链接。");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  )
    rejectUrl("链接指向本机或内网地址。");

  const literalFamily = isIP(host);
  let addresses: ResolvedAddress[];
  if (literalFamily) {
    addresses = [{ address: host, family: literalFamily }];
  } else {
    try {
      addresses = (await resolver(host)).map((record) => ({
        address: String(record.address),
        family: Number(record.family) || isIP(String(record.address)),
      }));
    } catch {
      rejectUrl("无法解析该链接的域名。");
    }
    if (!addresses.length) rejectUrl("无法解析该链接的域名。");
  }
  const allowTunFakeIp = !literalFamily && isPublicHostname(host);
  for (const record of addresses) {
    if (!isPublicAddress(record.address) && !(allowTunFakeIp && isTunFakeIpv4(record.address)))
      rejectUrl("链接指向私网、回环或保留地址，已拒绝。");
  }
  return { url: parsed, addresses };
}

// ── 公网预览：curl 取数与逐跳重定向 ────────────────────────────────────

export interface PreviewRequestInit {
  maxBytes?: number;
  maxTimeSec?: number;
  method?: "GET" | "HEAD";
  headers?: Record<string, string>;
  /** 已核验地址，仅供默认 curl 实现固定连接。 */
  addresses?: ResolvedAddress[];
}

export interface PreviewFetchResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

export type PreviewFetch = (
  url: URL,
  init: PreviewRequestInit,
) => Promise<PreviewFetchResponse>;

interface ParsedCurl {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

function parseCurlOutput(buffer: Buffer): ParsedCurl {
  const crlf = buffer.indexOf(Buffer.from("\r\n\r\n"));
  const lf = buffer.indexOf(Buffer.from("\n\n"));
  let headerEnd = crlf >= 0 ? crlf : lf;
  let bodyStart = headerEnd >= 0 ? headerEnd + (headerEnd === crlf ? 4 : 2) : -1;
  if (headerEnd < 0) {
    headerEnd = buffer.length;
    bodyStart = buffer.length;
  }
  const headerText = buffer.subarray(0, headerEnd).toString("latin1");
  const lines = headerText.split(/\r?\n/);
  let status = 0;
  const headers: Record<string, string> = {};
  for (const line of lines) {
    const statusMatch = line.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/i);
    if (statusMatch) {
      status = Number(statusMatch[1]);
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key) headers[key] = value;
  }
  return { status, headers, body: buffer.subarray(bodyStart) };
}

function curlFetch(target: URL, init: PreviewRequestInit = {}): Promise<PreviewFetchResponse> {
  const maxBytes = Math.max(1, init.maxBytes ?? MAX_FETCH_BYTES);
  const maxTime = Math.max(1, init.maxTimeSec ?? 8);
  const args = [
    "-q",
    "-sS",
    "--proto",
    "=http,https",
    "--max-time",
    String(maxTime),
    "--connect-timeout",
    "5",
    "--compressed",
    "--globoff",
    "--noproxy",
    "*",
    "-A",
    UA,
    "--max-filesize",
    String(maxBytes),
  ];
  if (init.method === "HEAD") args.push("-I");
  else args.push("-i");
  for (const [key, value] of Object.entries(init.headers ?? {}))
    args.push("-H", `${key}: ${value}`);
  const host = target.hostname.replace(/^\[/, "").replace(/\]$/, "");
  if (!isIP(host)) {
    const port = target.port || (target.protocol === "https:" ? "443" : "80");
    for (const record of init.addresses ?? [])
      args.push(
        "--resolve",
        `${host}:${port}:${record.family === 6 ? `[${record.address}]` : record.address}`,
      );
  }
  args.push(target.href);
  return new Promise((resolve) => {
    execFile(
      "curl",
      args,
      {
        encoding: "buffer",
        maxBuffer: maxBytes + 512 * 1024,
        timeout: (maxTime + 3) * 1000,
        killSignal: "SIGKILL",
      },
      (error, stdout) => {
        const buffer = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? "");
        if (!buffer.length) {
          resolve({ status: 0, headers: {}, body: Buffer.alloc(0) });
          return;
        }
        const parsed = parseCurlOutput(buffer);
        if (parsed.body.length > maxBytes)
          parsed.body = parsed.body.subarray(0, maxBytes);
        if (error && parsed.status === 0)
          resolve({ status: 0, headers: {}, body: Buffer.alloc(0) });
        else resolve(parsed);
      },
    );
  });
}

interface ValidatedResponse extends PreviewFetchResponse {
  finalUrl: URL;
}

async function fetchWithRedirects(
  raw: string,
  init: PreviewRequestInit,
  resolver: DnsResolver,
  fetcher: PreviewFetch,
): Promise<ValidatedResponse> {
  let current = raw;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const checked = await assertPublicUrl(current, resolver);
    const response = await fetcher(checked.url, {
      ...init,
      addresses: checked.addresses,
    });
    const location = response.headers.location;
    if (
      [301, 302, 303, 307, 308].includes(response.status) &&
      typeof location === "string" &&
      location
    ) {
      if (hop === MAX_REDIRECTS)
        throw new ApiFailure(
          "PREVIEW_REDIRECT_LIMIT",
          502,
          "预览链接重定向次数过多。",
        );
      try {
        current = new URL(location, checked.url).href;
      } catch {
        throw new ApiFailure("BAD_URL", 400, "预览链接的重定向地址不合法。");
      }
      continue;
    }
    return { ...response, finalUrl: checked.url };
  }
  throw new ApiFailure("PREVIEW_REDIRECT_LIMIT", 502, "预览链接重定向次数过多。");
}

interface PreviewContext {
  resolver: DnsResolver;
  fetcher: PreviewFetch;
  now: () => number;
  cache: Map<string, { at: number; data: unknown }>;
}

function cacheGet<T>(context: PreviewContext, key: string): T | null {
  const hit = context.cache.get(key);
  if (!hit) return null;
  if (context.now() - hit.at >= PREVIEW_TTL_MS) {
    context.cache.delete(key);
    return null;
  }
  return hit.data as T;
}

function cacheSet(context: PreviewContext, key: string, data: unknown): void {
  context.cache.set(key, { at: context.now(), data });
  while (context.cache.size > PREVIEW_CACHE_MAX) {
    const oldest = context.cache.keys().next().value as string | undefined;
    if (!oldest) break;
    context.cache.delete(oldest);
  }
}

function decodeHtmlEntities(value: unknown): string {
  return String(value ?? "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&#x2F;/g, "/")
    .replace(/\\u0026/g, "&")
    .replace(/\\"/g, '"');
}

function plainText(value: unknown, max = 2_000): string {
  return decodeHtmlEntities(value)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function pickMeta(html: string, keys: string[]): string {
  for (const key of keys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const first = new RegExp(
      `<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`,
      "i",
    );
    const second = new RegExp(
      `<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`,
      "i",
    );
    const match = html.match(first) ?? html.match(second);
    if (match?.[1]) return decodeHtmlEntities(match[1]).trim();
  }
  return "";
}

function safeMediaUrl(raw: string, base?: string): string {
  try {
    const url = new URL(decodeHtmlEntities(raw), base);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : "";
  } catch {
    return "";
  }
}

function parseYoutubeRef(url: URL): {
  isYoutube: boolean;
  videoId: string;
  listId: string;
} {  const host = url.hostname
    .toLowerCase()
    .replace(/^www\./, "")
    .replace(/^m\./, "");
  let videoId = "";
  let listId = url.searchParams.get("list") || "";
  if (host === "youtu.be") {
    videoId = url.pathname.split("/").filter(Boolean)[0] || "";
  } else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    if (url.pathname === "/watch") videoId = url.searchParams.get("v") || "";
    else if (
      url.pathname.startsWith("/embed/") ||
      url.pathname.startsWith("/shorts/") ||
      url.pathname.startsWith("/live/")
    )
      videoId = url.pathname.split("/")[2] || "";
  }
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) videoId = "";
  if (!/^[A-Za-z0-9_-]{10,}$/.test(listId)) listId = "";
  return {
    isYoutube:
      host === "youtube.com" ||
      host === "youtu.be" ||
      host === "youtube-nocookie.com",
    videoId,
    listId,
  };
}

/** 锚点抽取复用同一套 YouTube URL 解析；非 YouTube 返回空标识。 */
export function parseYoutubeUrl(raw: string): {
  isYoutube: boolean;
  videoId: string;
  listId: string;
} {
  try {
    return parseYoutubeRef(new URL(raw));
  } catch {
    return { isYoutube: false, videoId: "", listId: "" };
  }
}

function extractPlaylistVideos(html: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  const first =
    /"playlistVideoRenderer":\{"videoId":"([A-Za-z0-9_-]{11})"[\s\S]{0,1600}?"title":\{"runs":\[\{"text":"((?:\\.|[^"\\])+)"\}/g;
  let match: RegExpExecArray | null;
  while ((match = first.exec(html)) && out.length < 30) {
    const videoId = match[1];
    if (seen.has(videoId)) continue;
    seen.add(videoId);
    const slice = html.slice(match.index, match.index + 2_400);
    const duration = Number(
      (slice.match(/"lengthSeconds":"(\d+)"/) || [])[1] || 0,
    );
    out.push({
      videoId,
      title: decodeHtmlEntities(match[2]).slice(0, 140),
      durationSeconds: duration > 0 ? duration : null,
      thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      embedBase: `https://www.youtube-nocookie.com/embed/${videoId}`,
    });
  }
  if (!out.length) {
    const second = /"videoId":"([A-Za-z0-9_-]{11})"/g;
    while ((match = second.exec(html)) && out.length < 30) {
      const videoId = match[1];
      if (seen.has(videoId)) continue;
      seen.add(videoId);
      const back = html.slice(Math.max(0, match.index - 1_200), match.index + 1_600);
      const title = back.match(
        /"title":\{"(?:runs":\[\{"text|simpleText)":"((?:\\.|[^"\\]){3,140})"/,
      );
      const duration = back.match(/"lengthSeconds":"(\d+)"/);
      out.push({
        videoId,
        title: title
          ? decodeHtmlEntities(title[1]).slice(0, 140)
          : `播放列表第 ${out.length + 1} 讲`,
        durationSeconds: duration ? Number(duration[1]) : null,
        thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
        embedBase: `https://www.youtube-nocookie.com/embed/${videoId}`,
      });
    }
  }
  return out;
}

function extractYoutubeChapters(
  html: string,
): Array<{ title: string; startSeconds: number }> {
  const out: Array<{ title: string; startSeconds: number }> = [];
  const seen = new Set<string>();
  const pattern =
    /"chapterRenderer":\{"title":\{"simpleText":"((?:\\.|[^"\\])+)"\}[\s\S]{0,400}?"timeRangeStartMillis":(\d+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) && out.length < 16) {
    const startSeconds = Math.floor(Number(match[2]) / 1000);
    const title = decodeHtmlEntities(match[1]).trim();
    const key = `${startSeconds}:${title}`;
    if (!title || seen.has(key)) continue;
    seen.add(key);
    out.push({ title: title.slice(0, 80), startSeconds });
  }
  return out;
}

async function fetchText(
  context: PreviewContext,
  raw: string,
  init: PreviewRequestInit,
): Promise<{
  ok: boolean;
  status: number;
  contentType: string;
  text: string;
  finalUrl: string;
}> {
  const response = await fetchWithRedirects(
    raw,
    init,
    context.resolver,
    context.fetcher,
  );
  return {
    ok: response.status >= 200 && response.status < 300,
    status: response.status,
    contentType: response.headers["content-type"] ?? "",
    text: response.body.toString("utf8"),
    finalUrl: response.finalUrl.href,
  };
}

function normalizePreviewUrl(raw: string): URL {
  const url = new URL(raw);
  url.hash = "";
  url.hostname = url.hostname.toLowerCase();
  if (url.port === "80" || url.port === "443") url.port = "";
  return url;
}

export interface PreviewService {
  previewVideo: (rawUrl: string) => Promise<Record<string, unknown>>;
  previewGithub: (rawUrl: string) => Promise<Record<string, unknown>>;
  resolvePublicUrl: (rawUrl: string) => Promise<ValidatedPublicUrl>;
  clearCache: () => void;
}

export interface PreviewServiceOptions {
  resolver?: DnsResolver;
  fetcher?: PreviewFetch;
  now?: () => number;
  cacheTtlMs?: number;
  cacheMax?: number;
}

export function createPreviewService(
  options: PreviewServiceOptions = {},
): PreviewService {
  const context: PreviewContext = {
    resolver: options.resolver ?? defaultResolver,
    fetcher: options.fetcher ?? curlFetch,
    now: options.now ?? (() => Date.now()),
    cache: new Map(),
  };

  const previewVideo = async (
    rawUrl: string,
  ): Promise<Record<string, unknown>> => {
    const checked = await assertPublicUrl(rawUrl, context.resolver);
    const url = normalizePreviewUrl(checked.url.href);
    const key = `video:${url.href}`;
    const hit = cacheGet<Record<string, unknown>>(context, key);
    if (hit) return hit;

    const youtube = parseYoutubeRef(url);
    let data: Record<string, unknown>;
    if (youtube.isYoutube && youtube.videoId) {
      const [oembed, page] = await Promise.all([
        fetchText(
          context,
          `https://www.youtube.com/oembed?url=${encodeURIComponent(
            `https://www.youtube.com/watch?v=${youtube.videoId}`,
          )}&format=json`,
          { maxTimeSec: 6, maxBytes: 64_000 },
        ),
        fetchText(context, `https://www.youtube.com/watch?v=${youtube.videoId}`, {
          maxTimeSec: 8,
          maxBytes: MAX_FETCH_BYTES,
        }),
      ]);
      let oembedData: Record<string, unknown> = {};
      if (oembed.ok) {
        try {
          const parsed = JSON.parse(oembed.text);
          if (isRecord(parsed)) oembedData = parsed;
        } catch {
          // 没有 oembed 就用页面元数据。
        }
      }
      const html = page.ok ? page.text : "";
      const duration = Number((html.match(/"lengthSeconds":"(\d+)"/) || [])[1] || 0);
      data = {
        kind: "youtube_video",
        videoId: youtube.videoId,
        title:
          text(oembedData.title, 200) ||
          plainText(pickMeta(html, ["og:title"]), 200) ||
          "",
        author: text(oembedData.author_name, 120),
        thumbnail: `https://i.ytimg.com/vi/${youtube.videoId}/hqdefault.jpg`,
        durationSeconds: duration > 0 ? duration : null,
        chapters: html ? extractYoutubeChapters(html) : [],
        embedBase: `https://www.youtube-nocookie.com/embed/${youtube.videoId}`,
        url: url.href,
      };
    } else if (youtube.isYoutube && youtube.listId) {
      const page = await fetchText(
        context,
        `https://www.youtube.com/playlist?list=${encodeURIComponent(youtube.listId)}`,
        { maxTimeSec: 9, maxBytes: MAX_FETCH_BYTES },
      );
      const html = page.ok ? page.text : "";
      const videos = html ? extractPlaylistVideos(html) : [];
      const title =
        plainText(pickMeta(html, ["og:title"]), 200) ||
        decodeHtmlEntities(
          (html.match(/<title>([^<]+)<\/title>/i) || [])[1] || "",
        )
          .replace(/\s*-\s*YouTube\s*$/i, "")
          .trim()
          .slice(0, 200);
      data = {
        kind: "youtube_playlist",
        listId: youtube.listId,
        title,
        author: "",
        thumbnail:
          text(videos[0]?.thumbnail, 600) ||
          safeMediaUrl(pickMeta(html, ["og:image"])),
        videoCount: videos.length,
        videos,
        embedBase: `https://www.youtube-nocookie.com/embed/videoseries?list=${encodeURIComponent(
          youtube.listId,
        )}`,
        url: url.href,
      };
    } else if (/vimeo\.com$/i.test(url.hostname.replace(/^www\./, ""))) {
      const oembed = await fetchText(
        context,
        `https://vimeo.com/api/oembed.json?url=${encodeURIComponent(url.href)}`,
        { maxTimeSec: 6, maxBytes: 64_000 },
      );
      let oembedData: Record<string, unknown> = {};
      if (oembed.ok) {
        try {
          const parsed = JSON.parse(oembed.text);
          if (isRecord(parsed)) oembedData = parsed;
        } catch {
          // 忽略
        }
      }
      const videoId = text(
        oembedData.video_id ||
          (url.pathname.match(/\/(\d+)/) || [])[1] ||
          "",
        40,
      );
      data = {
        kind: videoId ? "vimeo" : "external_page",
        videoId: videoId || undefined,
        title: text(oembedData.title, 200),
        author: text(oembedData.author_name, 120),
        thumbnail: safeMediaUrl(String(oembedData.thumbnail_url ?? "")),
        durationSeconds: Number(oembedData.duration || 0) || null,
        embedBase: videoId ? `https://player.vimeo.com/video/${videoId}` : "",
        url: url.href,
      };
    } else {
      const page = await fetchText(context, url.href, {
        maxTimeSec: 8,
        maxBytes: 900_000,
      });
      const html = page.ok ? page.text : "";
      const title =
        plainText(
          pickMeta(html, ["og:title", "twitter:title"]) ||
            decodeHtmlEntities(
              (html.match(/<title[^>]*>([\s\S]{1,200}?)<\/title>/i) || [])[1] ||
                "",
            ),
          200,
        ) || "";
      const description = plainText(
        pickMeta(html, ["og:description", "description", "twitter:description"]),
        360,
      );
      const thumbnail = safeMediaUrl(
        pickMeta(html, ["og:image", "twitter:image"]),
        url.href,
      );
      const foundYts: Array<Record<string, unknown>> = [];
      const seen = new Set<string>();
      const youtubePattern =
        /(?:youtube(?:-nocookie)?\.com\/(?:embed\/|watch\?v=|v\/)|youtu\.be\/|i\.ytimg\.com\/vi\/)([A-Za-z0-9_-]{11})/gi;
      let match: RegExpExecArray | null;
      while ((match = youtubePattern.exec(html)) && foundYts.length < 24) {
        const id = match[1];
        if (seen.has(id)) continue;
        seen.add(id);
        foundYts.push({
          videoId: id,
          title: `课程片段 #${foundYts.length + 1}`,
          durationSeconds: null,
          thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
          embedBase: `https://www.youtube-nocookie.com/embed/${id}`,
        });
      }
      const directVideos: string[] = [];
      const mp4Pattern =
        /(?:src|href)=["']([^"']+\.(?:mp4|webm)(?:\?[^"']*)?)["']/gi;
      while ((match = mp4Pattern.exec(html)) && directVideos.length < 6) {
        const absolute = safeMediaUrl(match[1], url.href);
        if (absolute && !directVideos.includes(absolute)) directVideos.push(absolute);
      }
      if (foundYts.length) {
        data = {
          kind: "external_videos",
          title,
          description,
          thumbnail: thumbnail || text(foundYts[0].thumbnail, 600),
          videos: foundYts,
          url: url.href,
        };
      } else if (directVideos.length) {
        data = {
          kind: "direct_video",
          title,
          description,
          thumbnail,
          videoUrls: directVideos,
          url: url.href,
        };
      } else {
        data = {
          kind: "external_page",
          title,
          description,
          thumbnail,
          note: page.ok
            ? "该站外课程页未提供可直接嵌入的公开视频流，可直接打开原页观看。"
            : `无法抓取该站外页面元数据（HTTP ${page.status || "超时"}），请直接前往原页观看。`,
          url: url.href,
        };
      }
    }
    cacheSet(context, key, data);
    return data;
  };

  const previewGithub = async (
    rawUrl: string,
  ): Promise<Record<string, unknown>> => {
    const checked = await assertPublicUrl(rawUrl, context.resolver);
    const url = normalizePreviewUrl(checked.url.href);
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    const segments = url.pathname.split("/").filter(Boolean);
    let owner = "";
    let repo = "";
    if (host === "github.com" && segments.length >= 2) {
      owner = segments[0];
      repo = segments[1].replace(/\.git$/i, "");
    } else if (
      host === "api.github.com" &&
      segments[0]?.toLowerCase() === "repos" &&
      segments.length >= 3
    ) {
      owner = segments[1];
      repo = segments[2].replace(/\.git$/i, "");
    } else if (host === "raw.githubusercontent.com" && segments.length >= 2) {
      owner = segments[0];
      repo = segments[1].replace(/\.git$/i, "");
    } else {
      throw new ApiFailure(
        "BAD_GITHUB_URL",
        400,
        "请提供标准 github.com/<owner>/<repo> 链接。",
      );
    }
    if (
      !/^[A-Za-z0-9_.-]+$/.test(owner) ||
      !/^[A-Za-z0-9_.-]+$/.test(repo)
    )
      throw new ApiFailure("BAD_GITHUB_URL", 400, "请提供标准 github.com/<owner>/<repo> 链接。");
    const key = `gh:${owner}/${repo}`.toLowerCase();
    const hit = cacheGet<Record<string, unknown>>(context, key);
    if (hit) return hit;

    const headers = {
      "user-agent": "ReinLab-CURR-Control",
      accept: "application/vnd.github+json",
    };
    const [repoResponse, treeResponse, readmeResponse] = await Promise.all([
      fetchText(context, `https://api.github.com/repos/${owner}/${repo}`, {
        maxTimeSec: 7,
        maxBytes: 120_000,
        headers,
      }),
      fetchText(context, `https://api.github.com/repos/${owner}/${repo}/contents`, {
        maxTimeSec: 7,
        maxBytes: 240_000,
        headers,
      }),
      fetchText(context, `https://api.github.com/repos/${owner}/${repo}/readme`, {
        maxTimeSec: 7,
        maxBytes: 400_000,
        headers,
      }),
    ]);
    let meta: Record<string, unknown> = {};
    if (repoResponse.ok) {
      try {
        const parsed = JSON.parse(repoResponse.text);
        if (isRecord(parsed)) meta = parsed;
      } catch {
        // 空仓库/限流时按缺项显示。
      }
    }
    const branch = text(meta.default_branch, 120) || "main";
    let tree: Array<{ name: string; type: "dir" | "file"; path: string; size: number }> = [];
    if (treeResponse.ok) {
      try {
        const parsed = JSON.parse(treeResponse.text);
        if (Array.isArray(parsed)) {
          tree = parsed
            .filter(isRecord)
            .map((entry) => ({
              name: text(entry.name, 200),
              type: entry.type === "dir" ? ("dir" as const) : ("file" as const),
              path: text(entry.path, 400),
              size: Number(entry.size) || 0,
            }))
            .sort((a, b) =>
              a.type === b.type
                ? a.name.localeCompare(b.name)
                : a.type === "dir"
                  ? -1
                  : 1,
            )
            .slice(0, 24);
        }
      } catch {
        // 忽略
      }
    }

    let readme = "";
    if (readmeResponse.ok) {
      try {
        const parsed = JSON.parse(readmeResponse.text);
        if (isRecord(parsed) && parsed.content && parsed.encoding === "base64")
          readme = Buffer.from(
            String(parsed.content).replace(/\s+/g, ""),
            "base64",
          ).toString("utf8");
      } catch {
        // 继续尝试 raw。
      }
    }
    if (!readme) {
      for (const candidate of [branch, "main", "master"]) {
        const raw = await fetchText(
          context,
          `https://raw.githubusercontent.com/${owner}/${repo}/${candidate}/README.md`,
          { maxTimeSec: 5, maxBytes: 250_000 },
        );
        if (raw.ok && raw.text.trim()) {
          readme = raw.text;
          break;
        }
      }
    }

    const resolveAsset = (raw: string): string => {
      const value = decodeHtmlEntities(String(raw ?? "").trim()).replace(/^<|>$/g, "");
      if (
        !value ||
        value.startsWith("data:") ||
        value.startsWith("#") ||
        value.startsWith("mailto:")
      )
        return "";
      if (/^https?:\/\//i.test(value)) {
        const blob = value.match(
          /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/i,
        );
        if (blob)
          return `https://raw.githubusercontent.com/${blob[1]}/${blob[2]}/${blob[3]}/${blob[4]}`;
        return value;
      }
      return `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${value.replace(
        /^\.?\//,
        "",
      )}`;
    };

    const videos: Array<Record<string, unknown>> = [];
    const seenVideos = new Set<string>();
    const pushVideo = (video: Record<string, unknown>) => {
      const marker = String(video.url ?? video.embedUrl ?? "");
      if (!marker || seenVideos.has(marker) || videos.length >= 6) return;
      seenVideos.add(marker);
      videos.push(video);
    };
    if (readme) {
      const directPattern =
        /(?:https?:\/\/[^\s"'<>)]+\.(?:mp4|webm|mov)(?:\?[^\s"'<>)]*)?|(?:src)=["']([^"']+\.(?:mp4|webm|mov)(?:\?[^"']*)?)["'])/gi;
      let match: RegExpExecArray | null;
      while ((match = directPattern.exec(readme))) {
        const absolute = resolveAsset(match[1] || match[0]);
        if (absolute)
          pushVideo({ kind: "mp4", url: absolute, label: "仓库宣传视频" });
      }
      const attachmentPattern =
        /https:\/\/github\.com\/user-attachments\/assets\/[0-9a-f-]{20,}/gi;
      const attachments = [
        ...new Set(readme.match(attachmentPattern) ?? []),
      ].slice(0, 4);
      for (const candidate of attachments) {
        try {
          const head = await fetchWithRedirects(
            candidate,
            { method: "HEAD", maxTimeSec: 5, maxBytes: 64_000 },
            context.resolver,
            context.fetcher,
          );
          if (/^video\//i.test(head.headers["content-type"] ?? ""))
            pushVideo({ kind: "mp4", url: candidate, label: "GitHub 演示视频" });
        } catch {
          // 单个附件失效不影响仓库其余预览。
        }
      }
      const youtubePattern =
        /https?:\/\/(?:www\.|m\.)?(?:youtube\.com\/watch\?[^\s"'<>)]*v=([A-Za-z0-9_-]{11})|youtu\.be\/([A-Za-z0-9_-]{11})|youtube\.com\/embed\/([A-Za-z0-9_-]{11}))/gi;
      while ((match = youtubePattern.exec(readme))) {
        const id = match[1] || match[2] || match[3];
        if (id)
          pushVideo({
            kind: "youtube",
            videoId: id,
            url: `https://www.youtube.com/watch?v=${id}`,
            embedUrl: `https://www.youtube-nocookie.com/embed/${id}?rel=0`,
            thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
            label: "YouTube 演示视频",
          });
      }
      const vimeoPattern = /https?:\/\/(?:www\.)?vimeo\.com\/(\d{6,})/gi;
      while ((match = vimeoPattern.exec(readme)))
        pushVideo({
          kind: "vimeo",
          videoId: match[1],
          url: match[0],
          embedUrl: `https://player.vimeo.com/video/${match[1]}`,
          label: "Vimeo 演示视频",
        });
    }

    const badgeHosts =
      /shields\.io|badge\.fury\.io|badgen\.net|travis-ci\.(?:org|com)|codecov\.io|coveralls\.io|circleci\.com|sonarcloud\.io|david-dm\.org|img\.shields|actions\/workflows\/[^/]+\/badge|gitter\.im\/badges|opencollective\.com\/.*\/badge|buymeacoffee\.com|ko-fi\.com/i;
    const images: Array<{ url: string; alt: string; isGif: boolean }> = [];
    const seenImages = new Set<string>();
    const pushImage = (raw: string, alt = "") => {
      const absolute = resolveAsset(raw);
      if (
        !absolute ||
        seenImages.has(absolute) ||
        badgeHosts.test(absolute) ||
        /\.svg(\?|$)/i.test(absolute) ||
        images.length >= 8
      )
        return;
      try {
        const parsed = new URL(absolute);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
      } catch {
        return;
      }
      seenImages.add(absolute);
      images.push({
        url: absolute,
        alt: text(alt, 80),
        isGif: /\.gif(\?|$)/i.test(absolute),
      });
    };
    if (readme) {
      const markdownImage = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;
      let match: RegExpExecArray | null;
      while ((match = markdownImage.exec(readme)))
        pushImage(match[2], match[1]);
      const htmlImage = /<img[^>]+src=["']([^"']+)["'][^>]*>/gi;
      while ((match = htmlImage.exec(readme))) {
        const alt = (match[0].match(/alt=["']([^"']*)["']/i) || [])[1] || "";
        pushImage(match[1], alt);
      }
      images.sort((a, b) => Number(b.isGif) - Number(a.isGif));
    }

    const readmeExcerpt = readme
      .replace(/```[\s\S]*?```/g, "\n[代码块略]\n")
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/^[#>*\-\s]+/gm, (value) => (value.includes("#") ? "\n" : value))
      .replace(/[ \t]+/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
      .slice(0, 1_400);

    const data: Record<string, unknown> = {
      fullName: text(meta.full_name, 200) || `${owner}/${repo}`,
      owner,
      repo,
      description: plainText(meta.description, 500),
      stars:
        typeof meta.stargazers_count === "number" ? meta.stargazers_count : null,
      forks: typeof meta.forks_count === "number" ? meta.forks_count : null,
      language: text(meta.language, 80),
      license:
        text(
          isRecord(meta.license)
            ? meta.license.spdx_id || meta.license.name
            : "",
          80,
        ) || "",
      updatedAt: text(meta.pushed_at || meta.updated_at, 40),
      topics: Array.isArray(meta.topics)
        ? meta.topics.map((topic) => text(topic, 80)).filter(Boolean).slice(0, 8)
        : [],
      homepage: safeMediaUrl(String(meta.homepage ?? "")),
      htmlUrl: text(meta.html_url, 600) || `https://github.com/${owner}/${repo}`,
      branch,
      tree,
      videos,
      images,
      readmeExcerpt,
      hasPromoVideo: videos.length > 0,
      rateLimited: repoResponse.status === 403,
    };
    cacheSet(context, key, data);
    return data;
  };

  return {
    previewVideo,
    previewGithub,
    resolvePublicUrl: (rawUrl) => assertPublicUrl(rawUrl, context.resolver),
    clearCache: () => context.cache.clear(),
  };
}

// ── MiMo V2.5 TTS ───────────────────────────────────────────────────────

export interface TtsBudgetReservation {
  id: string;
  accountId: string;
  sessionId: string;
  cny: number;
}

export interface TtsBudgetPort {
  reserveBudget: (
    accountId: string,
    options: { cny: number; sessionId?: string; purpose?: string },
  ) => Promise<TtsBudgetReservation>;
  settleBudget: (
    reservation: TtsBudgetReservation,
    settlement?: {
      costCny?: number | null;
      usageKnown?: boolean;
      calls?: number;
    },
  ) => Promise<void>;
  releaseBudget: (reservation: TtsBudgetReservation) => Promise<void>;
}

export interface TtsSynthesisResult {
  bytes: Buffer;
  contentType: string;
  engine: "mimo-v2.5-tts" | "macos-say";
  voice: TtsVoice;
  cached: boolean;
  headers: Record<string, string>;
}

export type TtsTransportResponse = {
  ok: boolean;
  status: number;
  text: () => Promise<string>;
};

export type TtsTransport = (
  url: string,
  init: RequestInit,
) => Promise<TtsTransportResponse>;

export interface TtsService {
  synthesize: (
    rawText: string,
    voice: string | undefined,
    options: { accountId: string; sessionId?: string },
  ) => Promise<TtsSynthesisResult>;
  readonly voices: readonly TtsVoice[];
  cacheFile: (
    accountId: string,
    engine: string,
    voice: string,
    digest: string,
    extension: string,
  ) => string;
}

export interface TtsServiceOptions {
  kernelHome: string;
  budget?: TtsBudgetPort;
  transport?: TtsTransport;
  gatewayUrl?: string;
  now?: () => Date;
  /** 测试注入本机语音合成。 */
  say?: (text: string, voice: string, output: string) => Promise<void>;
}

const TTS_CACHE_EXTENSION = {
  "mimo-v2.5-tts": "wav",
  "macos-say": "aiff",
} as const;

/** 一次 TTS 的保守预留（元）；成功与否都按未知成本记，不把预留悄悄放掉。 */
const TTS_RESERVE_CNY = 0.05;

const TTS_MIME = {
  "mimo-v2.5-tts": "audio/wav",
  "macos-say": "audio/aiff",
} as const;

function isWav(bytes: Buffer): boolean {
  return (
    bytes.length >= 44 &&
    bytes.subarray(0, 4).toString("latin1") === "RIFF" &&
    bytes.subarray(8, 12).toString("latin1") === "WAVE"
  );
}

function isAiff(bytes: Buffer): boolean {
  return (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("latin1") === "FORM" &&
    ["AIFF", "AIFC"].includes(bytes.subarray(8, 12).toString("latin1"))
  );
}

function ttsText(raw: string): string {
  const clean = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (!clean) throw new ApiFailure("EMPTY_TEXT", 400, "缺少要朗读的文本。");
  return clean.slice(0, MAX_TTS_CHARS);
}

function ttsVoice(raw?: string): TtsVoice {
  const value = text(raw, 20);
  if (!value) return "冰糖";
  if (!TTS_VOICES.includes(value as TtsVoice))
    throw new ApiFailure(
      "BAD_TTS_VOICE",
      400,
      `音色只能是 ${TTS_VOICES.join(" / ")}。`,
    );
  return value as TtsVoice;
}

export function createTtsService(options: TtsServiceOptions): TtsService {
  if (!path.isAbsolute(options.kernelHome))
    throw new ApiFailure(
      "CURRICULUM_STORAGE_INVALID",
      503,
      "课程存储目录必须使用绝对路径。",
    );
  const root = path.join(options.kernelHome, "curriculum", "_tts-cache");
  const gateway = (options.gatewayUrl ?? TTS_GATEWAY).replace(/\/+$/, "");
  const transport: TtsTransport =
    options.transport ??
    ((url, init) => fetch(url, init) as unknown as Promise<TtsTransportResponse>);
  const inflight = new Map<string, Promise<TtsSynthesisResult>>();

  const cacheFile = (
    accountId: string,
    engine: string,
    voice: string,
    digest: string,
    extension: string,
  ): string => {
    if (!UUID_RE.test(accountId))
      throw new ApiFailure("CURRICULUM_ID_INVALID", 400, "账户标识格式不正确。");
    if (!Object.prototype.hasOwnProperty.call(TTS_CACHE_EXTENSION, engine))
      throw new ApiFailure("TTS_CACHE_INVALID", 400, "TTS 引擎不合法。");
    if (!TTS_VOICES.includes(voice as TtsVoice))
      throw new ApiFailure("TTS_CACHE_INVALID", 400, "TTS 音色不合法。");
    if (!/^[0-9a-f]{64}$/.test(digest) || !/^[a-z0-9]{1,8}$/.test(extension))
      throw new ApiFailure("TTS_CACHE_INVALID", 400, "TTS 缓存键不合法。");
    const target = path.join(
      root,
      accountId,
      engine,
      voice,
      `${digest}.${extension}`,
    );
    if (!within(root, target))
      throw new ApiFailure("CURRICULUM_PATH_INVALID", 400, "TTS 缓存路径越界。");
    return target;
  };

  const readCache = async (
    accountId: string,
    engine: "mimo-v2.5-tts" | "macos-say",
    voice: TtsVoice,
    digest: string,
  ): Promise<Buffer | null> => {
    const extension = TTS_CACHE_EXTENSION[engine];
    const file = cacheFile(accountId, engine, voice, digest, extension);
    const info = await lstat(file).catch(() => null);
    if (!info?.isFile() || info.isSymbolicLink()) return null;
    if (info.size < 12) return null;
    const bytes = await readFile(file).catch(() => null);
    if (!bytes) return null;
    if (engine === "mimo-v2.5-tts" && !isWav(bytes)) return null;
    if (engine === "macos-say" && !isAiff(bytes)) return null;
    return bytes;
  };

  const writeCache = async (
    accountId: string,
    engine: "mimo-v2.5-tts" | "macos-say",
    voice: TtsVoice,
    digest: string,
    bytes: Buffer,
  ): Promise<void> => {
    const extension = TTS_CACHE_EXTENSION[engine];
    const file = cacheFile(accountId, engine, voice, digest, extension);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = path.join(
      path.dirname(file),
      `.${digest}.${randomUUID()}.tmp`,
    );
    const handle = await open(temporary, "w", 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file).catch(async (error) => {
      await rm(temporary, { force: true }).catch(() => {});
      throw error;
    });
  };

  const synthMimo = async (
    accountId: string,
    voice: TtsVoice,
    clean: string,
    digest: string,
  ): Promise<Buffer> => {
    const response = await transport(`${gateway}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        model: TTS_MODEL,
        messages: [{ role: "assistant", content: clean }],
        audio: { format: "wav", voice },
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok)
      throw new Error(`MiMo TTS HTTP ${response.status}`);
    const raw = await response.text();
    let data: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(raw);
      data = isRecord(parsed) ? parsed : null;
    } catch {
      data = null;
    }
    const choices = Array.isArray(data?.choices) ? data.choices : [];
    const first = isRecord(choices[0]) ? choices[0] : null;
    const message = first && isRecord(first.message) ? first.message : null;
    const audio = message && isRecord(message.audio) ? message.audio : null;
    const base64 = typeof audio?.data === "string" ? audio.data : "";
    if (!base64) throw new Error("MiMo TTS 无音频返回");
    const bytes = Buffer.from(
      base64.replace(/^data:[^,]+,/, ""),
      "base64",
    );
    if (!isWav(bytes) || bytes.length < 256)
      throw new Error("MiMo TTS 返回的不是有效 WAV");
    await writeCache(accountId, "mimo-v2.5-tts", voice, digest, bytes);
    return bytes;
  };

  const synthSay = async (
    accountId: string,
    voice: TtsVoice,
    clean: string,
    digest: string,
  ): Promise<Buffer> => {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const temporary = path.join(root, `.say-${randomUUID()}.aiff`);
    try {
      if (options.say) {
        await options.say(clean, "Tingting", temporary);
      } else {
        const speech = clean.startsWith("-") ? ` ${clean}` : clean;
        await new Promise<void>((resolve, reject) => {
          execFile(
            "say",
            ["-v", "Tingting", "-o", temporary, speech],
            { timeout: 25_000, maxBuffer: 64 * 1024 },
            (error) => (error ? reject(error) : resolve()),
          );
        });
      }
      const bytes = await readFile(temporary);
      if (!isAiff(bytes) || bytes.length < 12)
        throw new Error("本机语音输出不是有效 AIFF");
      await writeCache(accountId, "macos-say", voice, digest, bytes);
      return bytes;
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
  };

  const resultOf = (
    engine: "mimo-v2.5-tts" | "macos-say",
    voice: TtsVoice,
    bytes: Buffer,
    cached: boolean,
  ): TtsSynthesisResult => ({
    bytes,
    contentType: TTS_MIME[engine],
    engine,
    voice,
    cached,
    headers: {
      "Content-Type": TTS_MIME[engine],
      "X-TTS-Engine": engine,
      "Cache-Control": "private, max-age=3600",
    },
  });

  const synthesize = async (
    rawText: string,
    rawVoice: string | undefined,
    synthesizeOptions: { accountId: string; sessionId?: string },
  ): Promise<TtsSynthesisResult> => {
    const accountId = text(synthesizeOptions?.accountId, 36);
    if (!UUID_RE.test(accountId))
      throw new ApiFailure("CURRICULUM_ID_INVALID", 400, "账户标识格式不正确。");
    const clean = ttsText(rawText);
    const voice = ttsVoice(rawVoice);
    const digest = createHash("sha256").update(clean, "utf8").digest("hex");
    const cacheKey = `${accountId}\u0000${voice}\u0000${digest}`;

    const existing = inflight.get(cacheKey);
    if (existing) return existing;

    const task = (async (): Promise<TtsSynthesisResult> => {
      const cachedMimo = await readCache(
        accountId,
        "mimo-v2.5-tts",
        voice,
        digest,
      );
      if (cachedMimo) return resultOf("mimo-v2.5-tts", voice, cachedMimo, true);
      const cachedSay = await readCache(accountId, "macos-say", voice, digest);
      if (cachedSay) return resultOf("macos-say", voice, cachedSay, true);

      // 付费尝试先按峰值预留；没有预算端口时（单测/离线）仍然可以降级本机语音。
      const reservation = options.budget
        ? await options.budget.reserveBudget(accountId, {
            cny: TTS_RESERVE_CNY,
            ...(synthesizeOptions?.sessionId
              ? { sessionId: synthesizeOptions.sessionId }
              : {}),
            purpose: "tts",
          })
        : null;

      let mimoFailure: unknown = null;
      let mimoBytes: Buffer | null = null;
      try {
        mimoBytes = await synthMimo(accountId, voice, clean, digest);
      } catch (error) {
        mimoFailure = error;
      }
      if (reservation) {
        // MiMo 不回传费用；成功和“结果不明”都按未知成本保守结算，预留不退回。
        await options.budget!.settleBudget(reservation, {
          usageKnown: false,
          calls: 1,
        });
      }
      if (mimoBytes) return resultOf("mimo-v2.5-tts", voice, mimoBytes, false);

      try {
        const bytes = await synthSay(accountId, voice, clean, digest);
        return resultOf("macos-say", voice, bytes, false);
      } catch (error) {
        throw new ApiFailure(
          "TTS_UNAVAILABLE",
          503,
          `语音合成不可用（MiMo：${
            mimoFailure instanceof Error
              ? text(mimoFailure.message, 160)
              : "未调用"
          }；本机语音：${
            error instanceof Error ? text(error.message, 160) : "失败"
          }）。`,
        );
      }
    })();

    inflight.set(cacheKey, task);
    try {
      return await task;
    } finally {
      if (inflight.get(cacheKey) === task) inflight.delete(cacheKey);
    }
  };

  return {
    synthesize,
    voices: TTS_VOICES,
    cacheFile,
  };
}

// ── 组合 ────────────────────────────────────────────────────────────────

export interface CurriculumMedia {
  loadKatexAsset: typeof loadKatexAsset;
  createPreviewService: typeof createPreviewService;
  createTtsService: typeof createTtsService;
}

export function createCurriculumMedia(): CurriculumMedia {
  return { loadKatexAsset, createPreviewService, createTtsService };
}
