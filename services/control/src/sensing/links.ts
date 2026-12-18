/**
 * 探索台一站式多平台外链与社媒阅读器（小红书 / B站 / Instagram / Flickr / 500px / 知乎 / X / 马蜂窝 / 携程）。
 *
 * 四档自动路由（凭据与登录态只留在宿主机本机，永不进模型上下文，绝不绕过验证码或登录墙）：
 * 1) OpenCLI（@jackwener/opencli，通过用户 Chrome Browser Bridge 扩展结构化读帖/下原图/搜帖）；
 * 2) 媒体/图集快路径（B站公开视频接口 + gallery-dl / yt-dlp 拿 Ins/Flickr/500px/X/Pixiv 高清图集与元数据）；
 * 3) 本机真实 Chrome CDP（Chrome 144+ 原生 chrome://inspect/#remote-debugging 或 9222 端口，
 *    复用用户平时已登录的全部站点，后台开临时标签页读完立刻关掉，不关用户浏览器）；
 * 4) 公开静态页轻 fetch + 本地独立素材浏览器（~/.config/reinlab/browser-profile）兜底。
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { promisify } from "node:util";
import type { SourceTier } from "@reinlab/contracts";
import { assertFetchableUrl, extractHtmlImageCandidates, fetchWebRef, REF_IMAGE_MAX_BYTES, REF_IMAGE_TYPES } from "../explore/refs";

const execFileAsync = promisify(execFile);

export type ReadLinkImage = {
  url: string;
  bytes: Buffer;
  mime: string;
};

export type LinkChainHop = { url: string; status?: number; location?: string };

export type ReadLinkResult =
  | {
      ok: true;
      url: string;
      finalUrl: string;
      platform: string;
      title: string;
      author: string | null;
      text: string;
      imageUrls: string[];
      downloadedImages: ReadLinkImage[];
      sourceNote: string;
      /** 真实 HTTP 状态与重定向链；宿主未观察到时保持 null/缺省，绝不伪造 200。 */
      httpStatus?: number | null;
      chain?: LinkChainHop[];
      publishedAt?: string | null;
      sourceTier?: SourceTier;
      sourceCriterion?: string | null;
      pageUrl?: string;
      needsLogin?: boolean;
      paywall?: boolean;
      captchaBlocked?: boolean;
      mimeType?: string;
    }
  | {
      ok: false;
      url: string;
      platform: string;
      needsLogin?: boolean;
      captchaBlocked?: boolean;
      paywall?: boolean;
      httpStatus?: number | null;
      chain?: LinkChainHop[];
      mimeType?: string;
      message: string;
    };

export type SocialSearchHit = {
  title: string;
  author?: string | null;
  url?: string | null;
  likes?: string | number | null;
  publishedAt?: string | null;
  snippet?: string | null;
};

export type SocialSearchResult =
  | { ok: true; platform: string; query: string; items: SocialSearchHit[]; sourceNote: string }
  | { ok: false; platform: string; query: string; needsBridge?: boolean; message: string };

/** 公共 HTTP(S) 目的地校验：只允许公网 http/https，拒绝本机与内网地址（防 SSRF）。 */
export function assertPublicHttpUrl(raw: string): URL {
  return assertFetchableUrl(raw);
}

/** 兼容别名：公共 URL 校验。 */
export const assertPublicUrl = assertPublicHttpUrl;

const EXT_TO_MIME: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const LOGIN_OR_CAPTCHA_RE =
  /(扫码登录|手机号登录|登录后查看|请先登录|安全验证|安全限制|当前网络存在风险|请切换可靠网络|拖动滑块|人机验证|verify you are human|captcha|recaptcha|turnstile|log in to instagram|login_required|website-login\/error|error_code=300012)/i;
const LOGIN_PROMPT_RE =
  /(扫码登录|手机号登录|验证码登录|短信验证码登录|登录后查看|请先登录|请登录|登录以继续|登录才能|login required|sign in to (?:continue|view)|log in to (?:continue|view)|please (?:log|sign) in|accounts\/login)/i;
// 严格匹配真反爬/人机验证页：排除国内正常登录页的“短信验证码/获取验证码/验证码登录”，只扫去脚本可见文本。
const CAPTCHA_PROMPT_RE =
  /(安全验证|安全限制|当前网络存在风险|请切换可靠网络|拖动滑块|滑块验证|滑动拼图|人机验证|点击下方完成验证|访问过于频繁|recaptcha|hcaptcha|turnstile|verify you are human|just a moment|error_code=300012)/i;
const CAPTCHA_URL_RE = /(?:^|\/)(?:captcha|verify|challenge|waf|hip\.ke\.com)(?:[/?#]|$)/i;
const LOGIN_URL_RE = /\/login|\/clogin|\/signin|\/passport|accounts\/login/i;

const MEDIA_GALLERY_PLATFORMS = new Set(["Instagram", "Flickr", "500px", "Pixiv", "X", "Pinterest", "Reddit"]);

export function detectPlatform(url: string): string {
  const h = new URL(url).hostname.toLowerCase();
  if (h.includes("xiaohongshu.com") || h.includes("xhslink.com")) return "小红书";
  if (h.includes("bilibili.com") || h.includes("b23.tv")) return "B站";
  if (h.includes("instagram.com") || h.includes("instagr.am")) return "Instagram";
  if (h.includes("flickr.com") || h.includes("flic.kr")) return "Flickr";
  if (h.includes("500px.com")) return "500px";
  if (h.includes("pixiv.net")) return "Pixiv";
  if (h.includes("x.com") || h.includes("twitter.com")) return "X";
  if (h.includes("pinterest.com") || h.includes("pin.it")) return "Pinterest";
  if (h.includes("reddit.com")) return "Reddit";
  if (h.includes("mafengwo.cn")) return "马蜂窝";
  if (h.includes("ctrip.com")) return "携程";
  if (h.includes("dianping.com")) return "大众点评";
  if (h.includes("zhihu.com")) return "知乎";
  if (h.includes("douyin.com")) return "抖音";
  if (h.includes("weibo.com") || h.includes("weibo.cn")) return "微博";
  if (h.includes("youtube.com") || h.includes("youtu.be")) return "YouTube";
  return h.replace(/^www\./, "");
}

function extraBinDirs(): string[] {
  const dirs = [
    dirname(process.execPath),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(homedir(), ".local/bin"),
    join(homedir(), ".local/share/reinlab/toolchains/node-v22.23.3-darwin-arm64/bin"),
  ];
  const envPath = (process.env.PATH ?? "").split(":").filter(Boolean);
  return [...new Set([...dirs, ...envPath])];
}

function findBinary(name: string): string | null {
  for (const dir of extraBinDirs()) {
    const full = join(dir, name);
    if (existsSync(full)) return full;
  }
  return null;
}

function execEnv(): NodeJS.ProcessEnv {
  return { ...process.env, PATH: extraBinDirs().join(":") };
}

function stripHtmlText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, "\n")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractTitle(html: string): string {
  const og =
    /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i.exec(html)?.[1] ??
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i.exec(html)?.[1];
  if (og) return og.trim().slice(0, 180);
  const t = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  return t ? t.replace(/\s+/g, " ").trim().slice(0, 180) : "";
}

/** 跟随短链重定向拿到最终完整 URL（例如 xhslink.com → xiaohongshu.com/explore/...?xsec_token=...），每跳都验内网拦截。 */
async function resolveShortUrl(rawUrl: string): Promise<string> {
  let current = assertFetchableUrl(rawUrl).href;
  const host = new URL(current).hostname.toLowerCase();
  if (!/(xhslink\.com|b23\.tv|t\.co|pin\.it|flic\.kr|youtu\.be)/i.test(host)) return current;
  for (let hop = 0; hop < 3; hop += 1) {
    try {
      const r = await fetch(current, {
        redirect: "manual",
        headers: { "user-agent": "ReinLab/1.0 (local travel-plan tool)" },
        signal: AbortSignal.timeout(8_000),
      });
      const loc = r.headers.get("location");
      if (!loc || r.status < 300 || r.status >= 400) break;
      const next = assertFetchableUrl(new URL(loc, current).href).href;
      // 跳过直接跳到风控/错误页的重定向，把带 redirectPath 的原帖地址捞出来
      if (/website-login\/error/i.test(next)) {
        const rp = new URL(next).searchParams.get("redirectPath");
        if (rp) {
          current = assertFetchableUrl(rp).href;
          break;
        }
      }
      current = next;
    } catch {
      break;
    }
  }
  return current;
}

/**
 * 探测 ReinLab 专用无弹窗 Chrome CDP 地址：
 * 1) 显式 REINLAB_CHROME_CDP_URL；
 * 2) 专用端口 REINLAB_CHROME_CDP_PORT（默认 9223）或显式 9222；
 * 3) 默认不再读日常 Chrome 的 DevToolsActivePort（避免 Chrome 136+ 反复弹出「要允许远程调试吗？」），
 *    仅在显式设置 REINLAB_CHROME_ALLOW_DEFAULT_PROFILE=1 时才回退默认 Profile。
 */
async function discoverChromeCdpEndpoint(): Promise<string | null> {
  const envUrl = (process.env.REINLAB_CHROME_CDP_URL ?? "").trim();
  if (envUrl) return envUrl;

  const preferredPort = Number(process.env.REINLAB_CHROME_CDP_PORT ?? 9223);
  const candidatePorts = [
    ...(Number.isFinite(preferredPort) && preferredPort > 0 ? [preferredPort] : [9223]),
    9222,
  ].filter((port, idx, arr) => arr.indexOf(port) === idx);

  for (const port of candidatePorts) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(800) });
      if (r.ok) {
        const j = (await r.json()) as { webSocketDebuggerUrl?: string };
        if (j.webSocketDebuggerUrl) return `http://127.0.0.1:${port}`;
      }
    } catch {
      // port not listening
    }
  }

  if (process.env.REINLAB_CHROME_ALLOW_DEFAULT_PROFILE !== "1") return null;

  // 仅在显式允许默认 Profile 时才读 Chrome 144+ DevToolsActivePort
  const activePortFiles = [
    join(homedir(), "Library/Application Support/Google/Chrome/DevToolsActivePort"),
    join(homedir(), "Library/Application Support/Google/Chrome Canary/DevToolsActivePort"),
    join(homedir(), "Library/Application Support/Chromium/DevToolsActivePort"),
    join(homedir(), ".config/google-chrome/DevToolsActivePort"),
  ];
  for (const f of activePortFiles) {
    if (!existsSync(f)) continue;
    try {
      const lines = (await readFile(f, "utf8")).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const port = Number(lines[0]);
      const wsPath = lines[1];
      if (Number.isFinite(port) && port > 0 && wsPath?.startsWith("/")) {
        const probe = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(700) }).catch(() => null);
        if (probe?.ok) return `http://127.0.0.1:${port}`;
        return `ws://127.0.0.1:${port}${wsPath}`;
      }
    } catch {
      // ignore stale file
    }
  }
  return null;
}

/** 本机真实 Chrome 远程调试是否在线（9222 / DevToolsActivePort / 显式环境变量）。 */
export async function detectRealChromeCdp(): Promise<boolean> {
  try {
    return Boolean(await discoverChromeCdpEndpoint());
  } catch {
    return false;
  }
}

function sniffImageMime(bytes: Buffer, fallbackExt: string): string | null {
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 6 && bytes.subarray(0, 4).toString("ascii") === "GIF8") return "image/gif";
  return EXT_TO_MIME[fallbackExt] ?? null;
}

/** 扫描临时目录里下载下来的实拍图并转成 Buffer 列表。 */
async function readDownloadedImagesFromDir(dir: string, maxImages: number, sourceUrl: string): Promise<ReadLinkImage[]> {
  const out: ReadLinkImage[] = [];
  const walk = async (cur: string) => {
    const entries = (await readdir(cur, { withFileTypes: true }).catch(() => []))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    for (const ent of entries) {
      if (out.length >= maxImages) return;
      const full = join(cur, ent.name);
      if (ent.isDirectory()) {
        await walk(full);
        continue;
      }
      const ext = extname(ent.name).toLowerCase();
      if (!EXT_TO_MIME[ext]) continue;
      const bytes = await readFile(full).catch(() => null);
      if (!bytes || !bytes.length || bytes.length > REF_IMAGE_MAX_BYTES) continue;
      const mime = sniffImageMime(bytes, ext);
      if (mime) out.push({ url: sourceUrl, bytes, mime });
    }
  };
  await walk(dir);
  return out;
}

/** 档位 1：通过 OpenCLI + Chrome Browser Bridge 读取小红书/Instagram 结构化原文与原图。 */
async function tryReadWithOpenCli(
  url: string,
  platform: string,
  saveImages: boolean,
  maxImages: number,
): Promise<ReadLinkResult | null> {
  const bin = findBinary("opencli");
  if (!bin) return null;
  if (platform !== "小红书" && platform !== "Instagram") return null;

  const parseJsonStdout = (stdout: string) => {
    const trimmed = stdout.trim();
    const start = trimmed.indexOf("{");
    const arrStart = trimmed.indexOf("[");
    const cut = start >= 0 && arrStart >= 0 ? Math.min(start, arrStart) : Math.max(start, arrStart);
    if (cut < 0) return null;
    try {
      return JSON.parse(trimmed.slice(cut));
    } catch {
      return null;
    }
  };

  if (platform === "小红书") {
    try {
      const { stdout } = await execFileAsync(bin, ["xiaohongshu", "note", url, "-f", "json"], {
        timeout: 22_000,
        env: execEnv(),
        maxBuffer: 2 * 1024 * 1024,
      });
      const parsed = parseJsonStdout(stdout);
      if (!parsed || parsed.ok === false) return null;
      const rows = Array.isArray(parsed) ? parsed : Array.isArray(parsed.data) ? parsed.data : [];
      const map: Record<string, string> = {};
      if (Array.isArray(rows) && rows.length > 0 && rows[0]?.field !== undefined) {
        for (const r of rows) {
          if (r?.field) map[String(r.field).toLowerCase()] = String(r.value ?? "");
        }
      } else if (parsed && typeof parsed === "object") {
        const d = parsed.data && typeof parsed.data === "object" ? parsed.data : parsed;
        for (const [k, v] of Object.entries(d)) map[k.toLowerCase()] = typeof v === "string" ? v : JSON.stringify(v);
      }
      const title = (map.title ?? map["标题"] ?? "").trim();
      const body = (map.desc ?? map.content ?? map.body ?? map["正文"] ?? map["内容"] ?? "").trim();
      const author = (map.author ?? map.nickname ?? map["作者"] ?? "").trim() || null;
      const combined = [title ? `标题：${title}` : "", author ? `作者：${author}` : "", body].filter(Boolean).join("\n\n");
      if (!combined || combined.length < 15 || LOGIN_OR_CAPTCHA_RE.test(combined)) return null;

      let downloadedImages: ReadLinkImage[] = [];
      if (saveImages && maxImages > 0) {
        const tmp = await mkdtemp(join(tmpdir(), "reinlab-xhs-"));
        try {
          await execFileAsync(bin, ["xiaohongshu", "download", url, "--output", tmp, "-f", "json"], {
            timeout: 45_000,
            env: execEnv(),
            maxBuffer: 2 * 1024 * 1024,
          }).catch(() => undefined);
          downloadedImages = await readDownloadedImagesFromDir(tmp, maxImages, url);
        } finally {
          await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
        }
      }
      return {
        ok: true,
        url,
        finalUrl: url,
        platform: "小红书",
        title: title || "小红书笔记",
        author,
        text: combined.slice(0, 6000),
        imageUrls: downloadedImages.map((i) => i.url),
        downloadedImages,
        sourceNote: `已通过 OpenCLI（Chrome Browser Bridge）读取小红书原帖正文${downloadedImages.length ? `并保存 ${downloadedImages.length} 张原帖高清图` : ""}。`,
      };
    } catch {
      return null;
    }
  }

  if (platform === "Instagram" && saveImages && maxImages > 0) {
    const tmp = await mkdtemp(join(tmpdir(), "reinlab-ig-"));
    try {
      const { stdout } = await execFileAsync(bin, ["instagram", "download", url, "--path", tmp, "-f", "json"], {
        timeout: 25_000,
        env: execEnv(),
        maxBuffer: 1024 * 1024,
      });
      const parsed = parseJsonStdout(stdout);
      const downloadedImages = await readDownloadedImagesFromDir(tmp, maxImages, url);
      if (downloadedImages.length > 0) {
        const caption = String(parsed?.caption ?? parsed?.data?.caption ?? "").trim();
        const author = String(parsed?.author ?? parsed?.username ?? parsed?.data?.author ?? "").trim() || null;
        return {
          ok: true,
          url,
          finalUrl: url,
          platform: "Instagram",
          title: caption ? caption.slice(0, 120) : "Instagram 帖子",
          author,
          text: caption || `Instagram 帖子（已获取 ${downloadedImages.length} 张原图）`,
          imageUrls: downloadedImages.map((i) => i.url),
          downloadedImages,
          sourceNote: `已通过 OpenCLI（Chrome Browser Bridge）获取 Instagram 原帖并保存 ${downloadedImages.length} 张原图。`,
        };
      }
    } catch {
      return null;
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  return null;
}

/** 档位 2a：B站公开视频页快路径（支持 bilibili.com/video/BV... 和 b23.tv 短链，免开浏览器）。 */
async function tryReadBilibili(url: string, saveImages: boolean): Promise<ReadLinkResult | null> {
  const parsed = new URL(url);
  const host = parsed.hostname.toLowerCase();
  if (!host.includes("bilibili.com") && !host.includes("b23.tv")) return null;

  const resolvedUrl = await resolveShortUrl(url);
  const bvid = /\/video\/(BV[0-9A-Za-z]+)/i.exec(new URL(resolvedUrl).pathname)?.[1] ?? "";
  if (!bvid) return null;

  try {
    const apiRes = await fetch(
      `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`,
      {
        headers: {
          "user-agent": "ReinLab/1.0 (local travel-plan tool)",
          referer: "https://www.bilibili.com/",
        },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!apiRes.ok) return null;
    const body = (await apiRes.json()) as {
      code?: number;
      data?: {
        title?: string;
        desc?: string;
        pic?: string;
        tname?: string;
        pubdate?: number;
        owner?: { name?: string };
        pages?: { part?: string }[];
      };
    };
    if (body?.code !== 0 || !body.data) return null;
    const d = body.data;
    const parts = (d.pages ?? []).map((p, i) => `P${i + 1}: ${p.part}`).filter(Boolean);
    const pub = d.pubdate ? new Date(d.pubdate * 1000).toISOString().slice(0, 10) : "";
    const text = [
      d.title ? `标题：${d.title}` : "",
      d.owner?.name ? `UP主：${d.owner.name}${pub ? ` · 发布于 ${pub}` : ""}${d.tname ? ` · 分区 ${d.tname}` : ""}` : "",
      d.desc ? `视频简介：\n${d.desc}` : "",
      parts.length > 1 ? `分 P 目录：\n${parts.slice(0, 20).join("\n")}` : "",
    ]
      .filter(Boolean)
      .join("\n\n")
      .slice(0, 6000);

    const picUrl = typeof d.pic === "string" && /^https?:\/\//i.test(d.pic) ? d.pic : "";
    const downloadedImages: ReadLinkImage[] = [];
    if (saveImages && picUrl) {
      const mat = await fetchWebRef(picUrl, { timeoutMs: 8_000 }).catch(() => null);
      if (mat?.image) downloadedImages.push({ url: picUrl, bytes: mat.image.bytes, mime: mat.image.mime });
    }
    return {
      ok: true,
      url,
      finalUrl: resolvedUrl,
      platform: "B站",
      title: String(d.title ?? bvid).slice(0, 180),
      author: d.owner?.name ?? null,
      text,
      imageUrls: picUrl ? [picUrl] : [],
      downloadedImages,
      sourceNote: "通过 B站公开视频元数据接口读取原文简介与封面。",
    };
  } catch {
    return null;
  }
}

/** 档位 2b：gallery-dl 图集快路径（Instagram / Flickr / 500px / Pixiv / X / Pinterest / Reddit）。 */
async function tryReadWithGalleryDl(
  url: string,
  platform: string,
  saveImages: boolean,
  maxImages: number,
): Promise<ReadLinkResult | null> {
  if (!MEDIA_GALLERY_PLATFORMS.has(platform)) return null;
  const bin = findBinary("gallery-dl");
  if (!bin) return null;

  try {
    const { stdout } = await execFileAsync(bin, ["--dump-json", "--range", `1-${Math.max(1, maxImages)}`, url], {
      timeout: 18_000,
      env: execEnv(),
      maxBuffer: 2 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout) as unknown[];
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    const imageUrls: string[] = [];
    let title = "";
    let author: string | null = null;
    let desc = "";
    for (const item of parsed) {
      if (!Array.isArray(item)) continue;
      // gallery-dl dump-json 条目：[2, metadata] 或 [3, mediaUrl, metadata]
      if (item[0] === 2 && item[1] && typeof item[1] === "object") {
        const m = item[1] as Record<string, any>;
        title ||= String(m.title ?? m.description ?? m.content ?? "").trim();
        desc ||= String(m.description ?? m.content ?? m.caption ?? "").trim();
        author ||= String(m.username ?? m.author?.name ?? m.user?.name ?? m.owner?.username ?? "").trim() || null;
      } else if (item[0] === 3 && typeof item[1] === "string") {
        const imgUrl = item[1];
        if (/^https?:\/\//i.test(imgUrl) && !imageUrls.includes(imgUrl)) imageUrls.push(imgUrl);
        if (item[2] && typeof item[2] === "object") {
          const m = item[2] as Record<string, any>;
          title ||= String(m.title ?? m.description ?? m.content ?? "").trim();
          desc ||= String(m.description ?? m.content ?? m.caption ?? "").trim();
          author ||= String(m.username ?? m.author?.name ?? m.user?.name ?? m.owner?.username ?? "").trim() || null;
        }
      }
    }
    if (!imageUrls.length && !desc && !title) return null;

    const downloadedImages: ReadLinkImage[] = [];
    if (saveImages && imageUrls.length > 0) {
      for (const imgUrl of imageUrls.slice(0, maxImages)) {
        const mat = await fetchWebRef(imgUrl, { timeoutMs: 10_000 }).catch(() => null);
        if (mat?.image) downloadedImages.push({ url: imgUrl, bytes: mat.image.bytes, mime: mat.image.mime });
      }
    }
    const text = [title ? `标题：${title}` : "", author ? `作者：${author}` : "", desc && desc !== title ? desc : ""]
      .filter(Boolean)
      .join("\n\n")
      .slice(0, 6000);
    return {
      ok: true,
      url,
      finalUrl: url,
      platform,
      title: (title || platform).slice(0, 180),
      author,
      text: text || `${platform} 图集（${imageUrls.length} 张原图）`,
      imageUrls: imageUrls.slice(0, 6),
      downloadedImages,
      sourceNote: `已通过 gallery-dl 解析 ${platform} 原帖${downloadedImages.length ? `并保存 ${downloadedImages.length} 张高清原图` : ""}。`,
    };
  } catch {
    return null;
  }
}

/** 公共 DOM 抽取与风控/登录墙诚实拦截判定（真实 Chrome CDP 与独立素材浏览器共用）。 */
async function extractFromPage(
  page: any,
  context: any,
  url: string,
  platform: string,
  saveImages: boolean,
  maxImages: number,
  sourceLabel: string,
): Promise<ReadLinkResult> {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 25_000 });
  await page.waitForTimeout(2_500);

  const finalUrl = page.url();
  const extracted = await page.evaluate(() => {
    const win: any = globalThis;
    const doc: any = (globalThis as any).document;
    const loc: any = (globalThis as any).location;
    const isXhs = loc.hostname.toLowerCase().includes("xiaohongshu.com");
    const imgs: string[] = [];
    const pushImg = (raw: string) => {
      const normalized = raw.startsWith("//") ? `https:${raw}` : raw.replace(/^http:\/\//i, "https://");
      if (!/^https?:\/\//i.test(normalized)) return;
      if (/(?:avatar|logo|icon|qrcode|emoji|badge)/i.test(normalized)) return;
      if (!imgs.includes(normalized)) imgs.push(normalized);
    };

    let xhsTitle = "";
    let xhsAuthor = "";
    let xhsDesc = "";
    if (isXhs) {
      try {
        const state: any = win.__INITIAL_STATE__;
        const detailMap = state?.note?.noteDetailMap;
        if (detailMap && typeof detailMap === "object") {
          const noteId = /\/(?:explore|discovery\/item)\/([a-f0-9]+)/i.exec(loc.pathname)?.[1] ?? "";
          const entry = (noteId && detailMap[noteId]) || Object.values(detailMap).find((v: any) => v?.note?.imageList?.length);
          const note = (entry as any)?.note;
          if (note) {
            xhsTitle = String(note.title ?? "").trim();
            xhsDesc = String(note.desc ?? "").trim();
            xhsAuthor = String(note.user?.nickname ?? "").trim();
            if (Array.isArray(note.imageList)) {
              for (const item of note.imageList) {
                const candidate =
                  item?.urlDefault ||
                  item?.urlPre ||
                  (Array.isArray(item?.infoList) ? (item.infoList.find((x: any) => x?.imageScene === "WB_DFT")?.url || item.infoList[0]?.url) : "");
                if (typeof candidate === "string" && candidate) pushImg(candidate);
                if (imgs.length >= 20) break;
              }
            }
          }
        }
      } catch {
        // fallback to scoped DOM below
      }
    }

    const title =
      xhsTitle ||
      doc.querySelector('meta[property="og:title"]')?.getAttribute("content") ||
      doc.querySelector("#detail-title, h1, .title")?.textContent ||
      doc.title ||
      "";
    const author =
      xhsAuthor ||
      doc.querySelector("#noteContainer .author-wrapper .username, .author-wrapper .username, .user-name, [class*='author'] a, meta[name='author']")?.textContent ||
      doc.querySelector("meta[name='author']")?.getAttribute("content") ||
      "";
    const noteEl =
      doc.querySelector("#detail-desc, .note-content, .desc, article, main") ?? doc.body;
    const bodyText = xhsDesc || (noteEl?.textContent || doc.body?.innerText || "").replace(/\s+\n/g, "\n").trim();
    const fullVisible = (doc.body?.innerText || "").slice(0, 2000);

    // 若 __INITIAL_STATE__ 没拿到原帖图：严格限定在主帖容器内抓图，绝不抓背景推荐流/侧边栏无关图片
    if (imgs.length === 0) {
      const scopedNodes = isXhs
        ? Array.from(
            doc.querySelectorAll(
              "#noteContainer .swiper-slide:not(.swiper-slide-duplicate) img, .media-container .swiper-slide:not(.swiper-slide-duplicate) img, .note-slider-img, #noteContainer .img-container img",
            ),
          )
        : Array.from(doc.querySelectorAll("article img, main img"));
      const pool: any[] = scopedNodes.length > 0 ? scopedNodes : isXhs ? [] : Array.from(doc.querySelectorAll("img"));
      for (const img of pool as any[]) {
        const src = (img as any).currentSrc || img.getAttribute("src") || img.getAttribute("data-src") || "";
        if (!/^https?:\/\//i.test(src)) continue;
        const rect = img.getBoundingClientRect();
        const w = Math.max((img as any).naturalWidth || 0, rect.width || 0);
        const h = Math.max((img as any).naturalHeight || 0, rect.height || 0);
        if (w < 240 || h < 180) continue;
        pushImg(src);
        if (imgs.length >= 20) break;
      }
    }
    return {
      title: title.trim().slice(0, 180),
      author: author.trim().slice(0, 80),
      bodyText: bodyText.slice(0, 6000),
      fullVisible,
      imgs,
    };
  });

  // 严格拦截登录墙、安全限制页（如小红书 website-login/error?error_code=300012）与人机验证——绝不伪装成 ok:true，绝不绕过
  const gateBlob = `${finalUrl} ${extracted.title} ${extracted.fullVisible}`;
  const isErrorUrl = /website-login\/error|error_code=300012|\/accounts\/login|\/login|captcha|verify/i.test(finalUrl);
  const hitGate =
    isErrorUrl ||
    (LOGIN_OR_CAPTCHA_RE.test(gateBlob) && (extracted.bodyText.length < 160 || extracted.imgs.length === 0));
  if (hitGate) {
    const isCaptcha = /(安全验证|安全限制|当前网络存在风险|滑块|人机验证|captcha|recaptcha|turnstile|error_code=300012)/i.test(
      gateBlob,
    );
    return {
      ok: false,
      url,
      platform,
      needsLogin: !isCaptcha,
      captchaBlocked: isCaptcha,
      message: isCaptcha
        ? `${platform}返回了安全限制或人机验证页（已停止访问，绝不绕过）。建议运行 pnpm chrome:cdp 在专用 9223 窗口一次性登录该平台后再重试，或直接把帖子文字和截图拖进对话框。`
        : `${platform}当前要求登录才能查看完整内容。请在你的 Chrome 里登录 ${platform} 并开启远程调试 / OpenCLI 扩展，或者直接把文字与截图拖进对话框。`,
    };
  }

  const downloadedImages: ReadLinkImage[] = [];
  if (saveImages && extracted.imgs.length > 0) {
    for (const imgUrl of extracted.imgs.slice(0, maxImages)) {
      try {
        assertFetchableUrl(imgUrl);
        const resp = await context.request.get(imgUrl, {
          headers: { referer: finalUrl },
          timeout: 8_000,
        });
        if (!resp.ok()) continue;
        const ct = (resp.headers()["content-type"] || "").split(";")[0].trim().toLowerCase();
        if (!REF_IMAGE_TYPES[ct]) continue;
        const buf = Buffer.from(await resp.body());
        if (buf.length > 0 && buf.length <= REF_IMAGE_MAX_BYTES) {
          downloadedImages.push({ url: imgUrl, bytes: buf, mime: ct });
        }
      } catch {
        // skip single failed image
      }
    }
  }

  return {
    ok: true,
    url,
    finalUrl,
    platform,
    title: extracted.title || platform,
    author: extracted.author || null,
    text: extracted.bodyText,
    imageUrls: extracted.imgs.slice(0, 18),
    downloadedImages,
    sourceNote: `已通过${sourceLabel}读取 ${platform} 渲染原文${downloadedImages.length ? `并保存 ${downloadedImages.length} 张原帖实拍图` : ""}。`,
  };
}

/** 档位 3：直连用户本机真实 Chrome（CDP），复用用户平时已登录的全部站点；只关自己开的临时标签页，不关用户浏览器。 */
export async function tryReadWithRealChromeCdp(
  url: string,
  platform: string,
  saveImages: boolean,
  maxImages: number,
): Promise<ReadLinkResult | null> {
  const endpoint = await discoverChromeCdpEndpoint();
  if (!endpoint) return null;

  let browser: any = null;
  let page: any = null;
  try {
    const { chromium } = await import("playwright");
    browser = await chromium.connectOverCDP(endpoint, { timeout: 5_000 });
    const context = browser.contexts()[0];
    if (!context) return null;
    page = await context.newPage();
    return await extractFromPage(page, context, url, platform, saveImages, maxImages, "本机真实 Chrome");
  } catch {
    return null;
  } finally {
    await page?.close?.().catch(() => undefined);
    // connectOverCDP 下 close() 只断开 CDP 会话，不关闭用户的 Chrome 窗口
    await browser?.close?.().catch(() => undefined);
  }
}

/** 档位 4：独立本地持久化素材浏览器（~/.config/reinlab/browser-profile）兜底。 */
async function readWithUserBrowser(
  url: string,
  platform: string,
  profileDir: string,
  saveImages: boolean,
  maxImages: number,
): Promise<ReadLinkResult> {
  const hasProfile = existsSync(profileDir);
  if (!hasProfile && (platform === "小红书" || platform === "抖音" || platform === "Instagram")) {
    return {
      ok: false,
      url,
      platform,
      needsLogin: true,
      message: `${platform}需要登录才能查看完整原文与实拍图。请运行 pnpm chrome:cdp 在 ReinLab 专用 9223 窗口（无远程调试弹窗）一次性登录该平台后再重试，或直接把帖子文字和截图拖进对话框。`,
    };
  }

  let context: any = null;
  try {
    const { chromium } = await import("playwright");
    context = await chromium.launchPersistentContext(profileDir, {
      headless: true,
      viewport: { width: 1280, height: 900 },
      args: ["--no-first-run", "--no-default-browser-check"],
    });
    const page = context.pages()[0] ?? (await context.newPage());
    return await extractFromPage(page, context, url, platform, saveImages, maxImages, "本地素材浏览器");
  } catch (error) {
    const msg = String((error as Error)?.message ?? error);
    if (/lock|SingletonLock|already in use|user data directory/i.test(msg)) {
      return {
        ok: false,
        url,
        platform,
        message: "本地素材浏览器的登录窗口正开着（配置目录被占用），请先关掉那个登录窗口后再让我重读这个链接。",
      };
    }
    return {
      ok: false,
      url,
      platform,
      message: `没能打开 ${platform} 页面（${msg.slice(0, 100)}）；你也可以直接把原文和截图拖进对话框。`,
    };
  } finally {
    await context?.close?.().catch(() => undefined);
  }
}

/** 提取来源发布日期（meta / JSON-LD），没有就是 null。 */
export function extractPublishedAt(html: string): string | null {
  const patterns = [
    /<meta[^>]+property=["']article:published_time["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']article:published_time["']/i,
    /<meta[^>]+name=["'](?:pubdate|publishdate|date|article:published_time)["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+itemprop=["']datePublished["'][^>]+content=["']([^"']+)["']/i,
    /"datePublished"\s*:\s*"([^"]+)"/i,
  ];
  for (const pattern of patterns) {
    const raw = pattern.exec(html)?.[1];
    if (!raw) continue;
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return null;
}

/** 只按可复核的域名/页面判据给来源分级；判不出来就是 unknown（不猜）。 */
export function classifyLinkSource(
  url: string,
  html = "",
): { sourceTier: SourceTier; sourceCriterion: string | null } {
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    host = "";
  }
  if (
    /\.gov(?:\.cn)?$/.test(host) ||
    host.endsWith(".edu") ||
    host.endsWith(".edu.cn") ||
    /(?:官方|政府|官网|official site)/i.test(html.slice(0, 4000))
  ) {
    if (/\.gov(?:\.cn)?$/.test(host) || host.endsWith(".edu") || host.endsWith(".edu.cn"))
      return { sourceTier: "official", sourceCriterion: "official_or_education_domain" };
  }
  if (
    /(?:^|\.)(?:arxiv\.org|doi\.org|ieee\.org|acm\.org|springer\.com|sciencedirect\.com|nature\.com|cnki\.net|wanfangdata\.com\.cn)$/.test(
      host,
    )
  )
    return { sourceTier: "academic", sourceCriterion: "academic_domain" };
  if (
    /(?:^|\.)(?:ctrip\.com|qunar\.com|mafengwo\.cn|meituan\.com|dianping\.com|tripadvisor\.com|booking\.com|fliggy\.com|tuniu\.com)$/.test(
      host,
    )
  )
    return { sourceTier: "ota_platform", sourceCriterion: "ota_platform_domain" };
  if (
    /(?:^|\.)(?:xiaohongshu\.com|xhslink\.com|zhihu\.com|bilibili\.com|weibo\.com|weibo\.cn|douban\.com|tieba\.baidu\.com|instagram\.com|x\.com|twitter\.com|reddit\.com|youtube\.com|youtu\.be|flickr\.com|500px\.com|pixiv\.net|pinterest\.com|douyin\.com)$/.test(
      host,
    )
  )
    return { sourceTier: "user_experience", sourceCriterion: "user_experience_platform_domain" };
  return { sourceTier: "unknown", sourceCriterion: null };
}

/** 统一外链阅读入口：OpenCLI → 媒体快路径（B站API / gallery-dl）→ 真实 Chrome CDP → 公开静态页 / 素材浏览器兜底。 */
export async function readExploreLink(input: {
  url: string;
  browserProfileDir?: string;
  saveImages?: boolean;
  maxImages?: number;
  /** 可选注入：测试或调用方自定义本机 Chrome CDP 探测/读取（不传则用真实本机 Chrome）。 */
  detectChromeCdp?: () => Promise<boolean>;
  readWithChromeCdp?: typeof tryReadWithRealChromeCdp;
  fetchImpl?: typeof fetch;
}): Promise<ReadLinkResult> {
  const parsed = assertPublicHttpUrl(input.url);
  const url = await resolveShortUrl(parsed.href);
  const platform = detectPlatform(url);
  const saveImages = input.saveImages !== false;
  const maxImages = Math.min(Math.max(input.maxImages ?? 6, 0), 18);
  const profileDir =
    input.browserProfileDir ??
    process.env.REINLAB_BROWSER_PROFILE ??
    join(homedir(), ".config/reinlab/browser-profile");

  // 1) B站视频公开快路径（200ms 免浏览器）
  const bili = await tryReadBilibili(url, saveImages);
  if (bili) return bili;

  // 2) OpenCLI 结构化通道（小红书 / Instagram，走用户 Chrome Browser Bridge）
  const viaOpenCli = await tryReadWithOpenCli(url, platform, saveImages, maxImages);
  if (viaOpenCli) return viaOpenCli;

  // 3) gallery-dl 图集快路径（Instagram / Flickr / 500px / Pixiv / X / Pinterest / Reddit）
  const viaGallery = await tryReadWithGalleryDl(url, platform, saveImages, maxImages);
  if (viaGallery) return viaGallery;

  // 4) 强登录/强前端渲染站：优先直连本机真实 Chrome CDP（复用用户平时已登录态），未开再退回独立素材浏览器
  if (platform === "小红书" || platform === "抖音" || platform === "Instagram" || platform === "大众点评") {
    const viaCdp = await tryReadWithRealChromeCdp(url, platform, saveImages, maxImages);
    if (viaCdp) return viaCdp;
    return readWithUserBrowser(url, platform, profileDir, saveImages, maxImages);
  }

  // 5) 其余公开网页：先受控轻 fetch 读静态 HTML（手动跟随重定向，保留真实状态与链）
  const cdpDetect = input.detectChromeCdp ?? detectRealChromeCdp;
  const cdpReader = input.readWithChromeCdp ?? tryReadWithRealChromeCdp;
  const tryCdpForLoginWall = async (): Promise<ReadLinkResult | null> => {
    let online = false;
    try {
      online = await cdpDetect();
    } catch {
      online = false;
    }
    if (!online) return null;
    return cdpReader(url, platform, saveImages, maxImages);
  };
  let page:
    | {
        finalUrl: string;
        httpStatus: number;
        ct: string;
        html: string;
        title: string;
        text: string;
        imgs: string[];
        chain: LinkChainHop[];
      }
    | null = null;
  try {
    const fetchFn = input.fetchImpl ?? fetch;
    let current = assertFetchableUrl(url).href;
    const chain: LinkChainHop[] = [];
    let res: Response | null = null;
    for (let hop = 0; hop < 6; hop += 1) {
      const parsed = assertFetchableUrl(current);
      res = await fetchFn(parsed.href, {
        headers: {
          "user-agent": "ReinLab/1.0 (local travel-plan tool)",
          accept: "text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.8",
        },
        signal: AbortSignal.timeout(10_000),
        redirect: "manual",
      });
      const location = res.headers.get("location") ?? undefined;
      chain.push({ url: parsed.href, status: res.status, ...(location ? { location } : {}) });
      if ([301, 302, 303, 307, 308].includes(res.status) && location) {
        current = new URL(location, parsed.href).href;
        continue;
      }
      break;
    }
    if (!res) throw new Error("no response");
    const finalUrl = assertFetchableUrl(current).href;
    const httpStatus = res.status;
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    if (httpStatus >= 200 && httpStatus < 300 && ct.includes("application/pdf")) {
      return {
        ok: false,
        url,
        platform,
        httpStatus,
        chain,
        mimeType: "application/pdf",
        message: "PDF 文档需要由宿主按页提取文本。",
      };
    }
    const html = (await res.text().catch(() => "")).slice(0, 512_000);
    page = {
      finalUrl,
      httpStatus,
      ct,
      html,
      title: extractTitle(html),
      text: stripHtmlText(html).slice(0, 6000),
      imgs: extractHtmlImageCandidates(html, finalUrl),
      chain,
    };
  } catch {
    // fallback below
  }
  if (page) {
    const { finalUrl, httpStatus, ct, html, title, text, imgs, chain } = page;
    const urlIsCaptcha =
      CAPTCHA_URL_RE.test(finalUrl) ||
      chain.some(
        (hop) =>
          CAPTCHA_URL_RE.test(hop.url) ||
          (Boolean(hop.location) && CAPTCHA_URL_RE.test(hop.location!)),
      );
    const urlIsLogin =
      !urlIsCaptcha &&
      (LOGIN_URL_RE.test(finalUrl) ||
        chain.some(
          (hop) =>
            LOGIN_URL_RE.test(hop.url) || (Boolean(hop.location) && LOGIN_URL_RE.test(hop.location!)),
        ));
    // 只扫标题与去脚本可见文本，避免国内登录页里 JS 字段名 "captcha" 或“短信验证码登录”误判成人机验证。
    const visibleSample = `${title}\n${text.slice(0, 4000)}`;
    const visibleWithoutSmsLogin = visibleSample.replace(/(?:短信|手机|获取)?验证码(?:登录)?/g, "");
    const titleIsCaptcha = /^\s*(?:captcha|安全验证|人机验证|just a moment)\s*$/i.test(title);
    const bodyCaptcha =
      urlIsCaptcha || titleIsCaptcha || CAPTCHA_PROMPT_RE.test(visibleWithoutSmsLogin);
    const bodyLogin = LOGIN_PROMPT_RE.test(visibleSample);
    const gateInBody = LOGIN_OR_CAPTCHA_RE.test(text.slice(0, 800));
    if (httpStatus === 401 || httpStatus === 402 || httpStatus === 403 || httpStatus === 429) {
      const captcha = httpStatus === 429 || bodyCaptcha;
      const paywall =
        httpStatus === 402 ||
        /(?:paywall|subscribe to (?:continue|read)|付费阅读|订阅后查看|开通会员|members[- ]only)/i.test(
          visibleSample,
        );
      const needsLogin =
        !captcha &&
        !paywall &&
        (bodyLogin || urlIsLogin || /(?:login|sign in|登录|请登录)/i.test(visibleSample));
      if (!captcha && !paywall && (httpStatus === 401 || httpStatus === 403 || needsLogin)) {
        const viaCdp = await tryCdpForLoginWall();
        if (viaCdp) return viaCdp;
      }
      return {
        ok: false,
        url,
        platform,
        httpStatus,
        chain,
        ...(captcha ? { captchaBlocked: true } : needsLogin ? { needsLogin: true } : paywall ? { paywall: true } : {}),
        message: captcha
          ? `${platform}返回了反爬验证页（HTTP ${httpStatus}），已停止访问，绝不绕过。`
          : paywall
            ? `${platform}的页面需要付费/订阅才能继续阅读（HTTP ${httpStatus}）。`
            : needsLogin
              ? `${platform}要求登录才能查看完整内容（HTTP ${httpStatus}）。`
              : `${platform}拒绝读取（HTTP ${httpStatus}）。`,
      };
    }
    if (httpStatus >= 400) {
      return {
        ok: false,
        url,
        platform,
        httpStatus,
        chain,
        message: `${platform}返回 HTTP ${httpStatus}，无法读取页面。`,
      };
    }
    if (httpStatus >= 200 && httpStatus < 300 && ct.includes("html")) {
      const readable = text.length >= 160 && !gateInBody;
      if (readable && !urlIsLogin && !bodyCaptcha) {
        const downloadedImages: ReadLinkImage[] = [];
        if (saveImages && imgs.length > 0) {
          for (const imgUrl of imgs.slice(0, maxImages)) {
            const mat = await fetchWebRef(imgUrl, { timeoutMs: 8_000 }).catch(() => null);
            if (mat?.image) downloadedImages.push({ url: imgUrl, bytes: mat.image.bytes, mime: mat.image.mime });
          }
        }
        const source = classifyLinkSource(finalUrl, html);
        return {
          ok: true,
          url,
          finalUrl,
          platform,
          title: title || platform,
          author: null,
          text,
          imageUrls: imgs.slice(0, 18),
          downloadedImages,
          sourceNote: `已读取 ${platform} 公开页面原文${downloadedImages.length ? `并保存 ${downloadedImages.length} 张实拍图` : ""}。`,
          httpStatus,
          chain,
          publishedAt: extractPublishedAt(html),
          sourceTier: source.sourceTier,
          sourceCriterion: source.sourceCriterion,
          pageUrl: finalUrl,
        };
      }
      // 纯人机验证码页：立刻停止，绝不走 Chrome 绕过。
      if (bodyCaptcha) {
        return {
          ok: false,
          url,
          platform,
          httpStatus,
          chain,
          captchaBlocked: true,
          message: `${platform}返回了安全限制或人机验证页（已停止访问，绝不绕过）。`,
        };
      }
      if (urlIsLogin || bodyLogin || (gateInBody && text.length < 160)) {
        const viaCdp = await tryCdpForLoginWall();
        if (viaCdp) return viaCdp;
        if (urlIsLogin || bodyLogin) {
          return {
            ok: false,
            url,
            platform,
            httpStatus,
            chain,
            needsLogin: true,
            message: `${platform}要求登录才能查看完整内容（HTTP ${httpStatus}）。`,
          };
        }
      }
    }
  }

  // 6) SPA 静态为空：先探测本机真实 Chrome CDP，再退回本地素材浏览器
  const viaCdp = await tryCdpForLoginWall();
  if (viaCdp) return viaCdp;
  return readWithUserBrowser(url, platform, profileDir, saveImages, maxImages);
}

const SOCIAL_ADAPTERS: Record<string, { adapter: string; label: string; subcmd: string }> = {
  xiaohongshu: { adapter: "xiaohongshu", label: "小红书", subcmd: "search" },
  xhs: { adapter: "xiaohongshu", label: "小红书", subcmd: "search" },
  rednote: { adapter: "xiaohongshu", label: "小红书", subcmd: "search" },
  "小红书": { adapter: "xiaohongshu", label: "小红书", subcmd: "search" },
  bilibili: { adapter: "bilibili", label: "B站", subcmd: "search" },
  bili: { adapter: "bilibili", label: "B站", subcmd: "search" },
  "b站": { adapter: "bilibili", label: "B站", subcmd: "search" },
  zhihu: { adapter: "zhihu", label: "知乎", subcmd: "search" },
  "知乎": { adapter: "zhihu", label: "知乎", subcmd: "search" },
  ctrip: { adapter: "ctrip", label: "携程", subcmd: "search" },
  "携程": { adapter: "ctrip", label: "携程", subcmd: "search" },
  twitter: { adapter: "twitter", label: "X", subcmd: "search" },
  x: { adapter: "twitter", label: "X", subcmd: "search" },
  reddit: { adapter: "reddit", label: "Reddit", subcmd: "search" },
  instagram: { adapter: "instagram", label: "Instagram", subcmd: "search" },
  ins: { adapter: "instagram", label: "Instagram", subcmd: "search" },
};

/** 社媒主动搜索（基于本机 OpenCLI + Chrome Browser Bridge）：支持小红书 / B站 / 知乎 / 携程 / X / Reddit / Instagram。 */
export async function searchSocialPosts(input: {
  platform: string;
  query: string;
  limit?: number;
}): Promise<SocialSearchResult> {
  const key = input.platform.trim().toLowerCase();
  const cfg = SOCIAL_ADAPTERS[key] ?? SOCIAL_ADAPTERS[input.platform.trim()];
  if (!cfg) {
    return {
      ok: false,
      platform: input.platform,
      query: input.query,
      message: `暂不支持社媒平台「${input.platform}」，目前支持：xiaohongshu（小红书）、bilibili（B站）、zhihu（知乎）、ctrip（携程）、instagram、twitter、reddit。`,
    };
  }
  const bin = findBinary("opencli");
  if (!bin) {
    return {
      ok: false,
      platform: cfg.label,
      query: input.query,
      needsBridge: true,
      message: "本机尚未安装 @jackwener/opencli，无法直接检索社媒帖子。",
    };
  }
  const limit = Math.min(Math.max(Number(input.limit ?? 8) || 8, 1), 15);
  try {
    const { stdout, stderr } = await execFileAsync(
      bin,
      [cfg.adapter, cfg.subcmd, input.query.trim(), "--limit", String(limit), "-f", "json"],
      { timeout: 25_000, env: execEnv(), maxBuffer: 2 * 1024 * 1024 },
    );
    const trimmed = stdout.trim();
    const cut = Math.min(
      ...[trimmed.indexOf("["), trimmed.indexOf("{")].filter((i) => i >= 0),
    );
    if (!Number.isFinite(cut) || cut < 0) {
      const hint = `${stderr} ${stdout}`.slice(0, 160);
      return {
        ok: false,
        platform: cfg.label,
        query: input.query,
        needsBridge: /bridge|extension|connect/i.test(hint),
        message: `未能从 ${cfg.label} 拿到搜索结果（${hint || "请确认 Chrome 已连接 OpenCLI Browser Bridge 扩展"}）。`,
      };
    }
    const parsed = JSON.parse(trimmed.slice(cut));
    const list: any[] = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.data)
        ? parsed.data
        : Array.isArray(parsed?.items)
          ? parsed.items
          : [];
    const items: SocialSearchHit[] = list.slice(0, limit).map((row) => ({
      title: String(row.title ?? row.name ?? row.text ?? "").trim().slice(0, 140),
      author: row.author ?? row.username ?? row.user ?? null,
      url: row.url ?? row.link ?? null,
      likes: row.likes ?? row.score ?? row.plays ?? null,
      publishedAt: row.published_at ?? row.date ?? null,
      snippet: row.desc ?? row.snippet ?? null,
    })).filter((x) => x.title || x.url);

    return {
      ok: true,
      platform: cfg.label,
      query: input.query,
      items,
      sourceNote: `已通过 OpenCLI（Chrome Browser Bridge）在 ${cfg.label} 检索到 ${items.length} 条结果。`,
    };
  } catch (error) {
    const stdoutMsg = String((error as any)?.stdout ?? "");
    const stderrMsg = String((error as any)?.stderr ?? "");
    const rawMsg = `${stdoutMsg} ${stderrMsg} ${String((error as Error)?.message ?? error)}`;
    const needsAuth = /AUTH_REQUIRED|cookie missing|not logged in|请先登录|log in/i.test(rawMsg);
    const needsBridge = /bridge|extension|not connected|daemon/i.test(rawMsg);
    return {
      ok: false,
      platform: cfg.label,
      query: input.query,
      needsBridge,
      message: needsAuth
        ? `当前 Google Chrome 里尚未登录 ${cfg.label}，请先在 Chrome 打开 ${cfg.label} 登录一次后再让我搜。`
        : needsBridge
          ? `OpenCLI 还没连上你的 Chrome 浏览器扩展（Browser Bridge）。请先在 Chrome 加载 OpenCLI Browser Bridge 扩展后再让我搜 ${cfg.label}。`
          : `搜索 ${cfg.label} 失败：${(stderrMsg || stdoutMsg || rawMsg).slice(0, 160)}`,
    };
  }
}
