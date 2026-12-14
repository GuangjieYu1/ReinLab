/**
 * 探索台外链阅读器（小红书 / B站 / 马蜂窝 / 携程 / 公开游记攻略）。
 *
 * 设计原则：
 * 1) B站视频链接直接走公开 web-interface/view 接口（200ms 拿标题/简介/UP主/封面，免开浏览器）；
 * 2) 公开攻略页优先轻 fetch 提正文与大图；
 * 3) 小红书等强前端渲染或需登录站点，复用仓里现成的本地持久化素材浏览器配置目录
 *    （~/.config/reinlab/browser-profile，由用户自己登录一次；凭据不出本地，绝不绕过验证码或登录墙）。
 *    遇到登录墙/验证页时立刻停下并如实提示用户，不尝试绕过。
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { assertFetchableUrl, extractHtmlImageCandidates, fetchWebRef, REF_IMAGE_MAX_BYTES, REF_IMAGE_TYPES } from "./refs";

export type ReadLinkImage = {
  url: string;
  bytes: Buffer;
  mime: string;
};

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
    }
  | {
      ok: false;
      url: string;
      platform: string;
      needsLogin?: boolean;
      captchaBlocked?: boolean;
      message: string;
    };

export function detectPlatform(url: string): string {
  const h = new URL(url).hostname.toLowerCase();
  if (h.includes("xiaohongshu.com") || h.includes("xhslink.com")) return "小红书";
  if (h.includes("bilibili.com") || h.includes("b23.tv")) return "B站";
  if (h.includes("mafengwo.cn")) return "马蜂窝";
  if (h.includes("ctrip.com")) return "携程";
  if (h.includes("zhihu.com")) return "知乎";
  if (h.includes("douyin.com")) return "抖音";
  if (h.includes("flickr.com")) return "Flickr";
  if (h.includes("weibo.com") || h.includes("weibo.cn")) return "微博";
  return h.replace(/^www\./, "");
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
  const og = /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i.exec(html)?.[1]
    ?? /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i.exec(html)?.[1];
  if (og) return og.trim().slice(0, 180);
  const t = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  return t ? t.replace(/\s+/g, " ").trim().slice(0, 180) : "";
}

const LOGIN_OR_CAPTCHA_RE =
  /(扫码登录|手机号登录|登录后查看|请先登录|安全验证|拖动滑块|人机验证|verify you are human|captcha|recaptcha|turnstile)/i;

/** B站公开视频页快路径：支持 bilibili.com/video/BV... 和 b23.tv 短链，免开浏览器。 */
async function tryReadBilibili(url: string, saveImages: boolean): Promise<ReadLinkResult | null> {
  const parsed = new URL(url);
  const host = parsed.hostname.toLowerCase();
  if (!host.includes("bilibili.com") && !host.includes("b23.tv")) return null;

  let resolvedUrl = url;
  let bvid = /\/video\/(BV[0-9A-Za-z]+)/i.exec(parsed.pathname)?.[1] ?? "";
  if (!bvid && host.includes("b23.tv")) {
    try {
      const r = await fetch(url, {
        redirect: "manual",
        headers: { "user-agent": "ReinLab/1.0 (local travel-plan tool)" },
        signal: AbortSignal.timeout(8_000),
      });
      const loc = r.headers.get("location");
      if (loc) {
        const next = assertFetchableUrl(new URL(loc, url).href);
        resolvedUrl = next.href;
        bvid = /\/video\/(BV[0-9A-Za-z]+)/i.exec(next.pathname)?.[1] ?? "";
      }
    } catch {
      // fall through
    }
  }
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
        duration?: number;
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

/** 用用户本地持久化素材浏览器（~/.config/reinlab/browser-profile）读取小红书/SPA 渲染正文与图片。 */
async function readWithUserBrowser(
  url: string,
  platform: string,
  profileDir: string,
  saveImages: boolean,
  maxImages: number,
): Promise<ReadLinkResult> {
  const hasProfile = existsSync(profileDir);
  if (!hasProfile && (platform === "小红书" || platform === "抖音")) {
    return {
      ok: false,
      url,
      platform,
      needsLogin: true,
      message: `${platform}需要登录才能查看完整原文与实拍图。当前本地素材浏览器（~/.config/reinlab/browser-profile）还没有登录记录，请先在「设置 / 素材浏览器」自行登录一次 ${platform}，或者直接把笔记文字和截图粘贴/拖进对话框。`,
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
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 25_000 });
    await page.waitForTimeout(2_500);

    const finalUrl = page.url();
    const extracted = await page.evaluate(() => {
      const title =
        document.querySelector('meta[property="og:title"]')?.getAttribute("content") ||
        document.querySelector("h1, #detail-title, .title")?.textContent ||
        document.title ||
        "";
      const author =
        document.querySelector(".author-wrapper .username, .user-name, [class*='author'] a, meta[name='author']")?.textContent ||
        document.querySelector("meta[name='author']")?.getAttribute("content") ||
        "";
      // 小红书笔记正文优先抓 #detail-desc / .note-content，其余站点抓 main/article/body
      const noteEl =
        document.querySelector("#detail-desc, .note-content, .desc, article, main") ?? document.body;
      const bodyText = (noteEl?.textContent || document.body?.innerText || "").replace(/\s+\n/g, "\n").trim();
      const fullVisible = (document.body?.innerText || "").slice(0, 2000);
      const imgs: string[] = [];
      for (const img of Array.from(document.querySelectorAll("img"))) {
        const src = img.currentSrc || img.getAttribute("src") || img.getAttribute("data-src") || "";
        if (!/^https?:\/\//i.test(src)) continue;
        const rect = img.getBoundingClientRect();
        const w = Math.max(img.naturalWidth || 0, rect.width || 0);
        const h = Math.max(img.naturalHeight || 0, rect.height || 0);
        if (w < 240 || h < 180) continue;
        if (/(?:avatar|logo|icon|qrcode|emoji|badge)/i.test(src)) continue;
        if (!imgs.includes(src)) imgs.push(src);
        if (imgs.length >= 8) break;
      }
      return {
        title: title.trim().slice(0, 180),
        author: author.trim().slice(0, 80),
        bodyText: bodyText.slice(0, 6000),
        fullVisible,
        imgs,
      };
    });

    // 若页面明确被登录墙或人机验证挡住，绝不尝试绕过，如实停下告知用户
    const tooShort = extracted.bodyText.length < 100;
    const hitGate =
      LOGIN_OR_CAPTCHA_RE.test(extracted.fullVisible) &&
      (tooShort || /login|passport|captcha|verify/i.test(finalUrl));
    if (hitGate) {
      const isCaptcha = /(安全验证|滑块|人机验证|captcha|recaptcha|turnstile)/i.test(
        `${extracted.fullVisible} ${finalUrl}`,
      );
      return {
        ok: false,
        url,
        platform,
        needsLogin: !isCaptcha,
        captchaBlocked: isCaptcha,
        message: isCaptcha
          ? `${platform}弹出了人机/安全验证，已停止访问（不绕过验证）。请你在自己的浏览器查看后直接把文字和截图拖进对话框。`
          : `${platform}当前要求登录才能查看完整内容。请先在本地素材浏览器里自行登录一次 ${platform}，或者直接把文字与截图拖进对话框。`,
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
          // 单张图失败跳过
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
      imageUrls: extracted.imgs.slice(0, 6),
      downloadedImages,
      sourceNote: `已通过本地素材浏览器读取 ${platform} 渲染原文${downloadedImages.length ? `并保存 ${downloadedImages.length} 张原帖实拍图` : ""}。`,
    };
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

/** 统一外链阅读入口：B站走公开接口，小红书/SPA 走本地已登录素材浏览器，其余公开页先轻 fetch 再按需走浏览器。 */
export async function readExploreLink(input: {
  url: string;
  browserProfileDir?: string;
  saveImages?: boolean;
  maxImages?: number;
}): Promise<ReadLinkResult> {
  const parsed = assertFetchableUrl(input.url);
  const url = parsed.href;
  const platform = detectPlatform(url);
  const saveImages = input.saveImages !== false;
  const maxImages = Math.min(Math.max(input.maxImages ?? 3, 0), 6);
  const profileDir =
    input.browserProfileDir ??
    process.env.REINLAB_BROWSER_PROFILE ??
    join(homedir(), ".config/reinlab/browser-profile");

  // 1) B站视频快路径
  const bili = await tryReadBilibili(url, saveImages);
  if (bili) return bili;

  // 2) 小红书 / 抖音直接走本地已登录素材浏览器（绝不绕过登录墙/验证码）
  if (platform === "小红书" || platform === "抖音") {
    return readWithUserBrowser(url, platform, profileDir, saveImages, maxImages);
  }

  // 3) 其余公开网页：先用轻 fetch 读静态 HTML
  try {
    const res = await fetch(url, {
      headers: {
        "user-agent": "ReinLab/1.0 (local travel-plan tool)",
        accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
      },
      signal: AbortSignal.timeout(10_000),
      redirect: "follow",
    });
    const finalUrl = assertFetchableUrl(res.url || url).href;
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    if (res.ok && ct.includes("html")) {
      const html = (await res.text()).slice(0, 512_000);
      const title = extractTitle(html);
      const text = stripHtmlText(html).slice(0, 6000);
      const imgs = extractHtmlImageCandidates(html, finalUrl);
      if (text.length >= 160 && !LOGIN_OR_CAPTCHA_RE.test(text.slice(0, 800))) {
        const downloadedImages: ReadLinkImage[] = [];
        if (saveImages && imgs.length > 0) {
          for (const imgUrl of imgs.slice(0, maxImages)) {
            const mat = await fetchWebRef(imgUrl, { timeoutMs: 8_000 }).catch(() => null);
            if (mat?.image) downloadedImages.push({ url: imgUrl, bytes: mat.image.bytes, mime: mat.image.mime });
          }
        }
        return {
          ok: true,
          url,
          finalUrl,
          platform,
          title: title || platform,
          author: null,
          text,
          imageUrls: imgs.slice(0, 6),
          downloadedImages,
          sourceNote: `已读取 ${platform} 公开页面原文${downloadedImages.length ? `并保存 ${downloadedImages.length} 张实拍图` : ""}。`,
        };
      }
    }
  } catch {
    // fallback to user browser below
  }

  // 4) SPA / 静态抓取为空时，尝试本地素材浏览器渲染读取
  return readWithUserBrowser(url, platform, profileDir, saveImages, maxImages);
}
