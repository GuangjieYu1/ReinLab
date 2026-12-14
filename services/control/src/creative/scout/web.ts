/**
 * PRD 52 §2：公网实景采集（Wikimedia Commons / Bing 公开图搜 / 可选 Bilibili 公开视频）与逐跳 SSRF 防护。
 */

import { isIP } from 'node:net';
import { defaultLookup, isPublicAddress, type Lookup, type LookupResult } from '../vault/net';

export type ScoutCandidate = {
  imageUrl: string;
  sourceUrl: string;
  title: string;
  source: 'scout' | 'video_url';
  provider: 'wikimedia' | 'bing' | 'bilibili';
};

export type ScoutWebDeps = {
  transport?: typeof fetch;
  lookup?: Lookup;
};

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const WIKI_USER_AGENT = 'ReinLabScout/1.0 (https://reinlab.local; contact@reinlab.local)';

const isFakeIpTunnel = (address: string): boolean => {
  if (isIP(address) !== 4) return false;
  const parts = address.split('.').map(Number);
  return parts[0] === 198 && (parts[1] === 18 || parts[1] === 19);
};

async function assertPublicHttpUrl(raw: string, lookup: Lookup): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('地址不是合法 URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('公网采集只允许 http/https');
  }
  if (url.username || url.password) {
    throw new Error('地址不允许包含凭据');
  }
  const host = url.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`拒绝访问本地域名 ${host}`);
  }
  if (isIP(host)) {
    if (!isPublicAddress(host) && !isFakeIpTunnel(host)) throw new Error(`拒绝访问私网地址 ${host}`);
    return url;
  }
  const addrs = await lookup(host).catch(() => [] as LookupResult[]);
  if (!addrs.length) throw new Error(`域名 ${host} 无法解析`);
  if (addrs.some((a) => !isPublicAddress(a.address) && !isFakeIpTunnel(a.address))) {
    throw new Error(`拒绝访问解析到私网的域名 ${host}`);
  }
  return url;
}

/** 逐跳校检 DNS 与公网地址、限制超时和最大响应字节数的公网拉取。 */
export async function scoutSafeFetch(
  input: string,
  options: {
    transport?: typeof fetch;
    lookup?: Lookup;
    timeoutMs?: number;
    maxBytes?: number;
    maxRedirects?: number;
    accept?: string;
    userAgent?: string;
  } = {},
): Promise<{ bytes: Buffer; mime: string; finalUrl: string }> {
  const transport = options.transport ?? fetch;
  const lookup = options.lookup ?? defaultLookup;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const maxBytes = options.maxBytes ?? 20 * 1024 * 1024;
  const maxRedirects = options.maxRedirects ?? 6;

  let current = await assertPublicHttpUrl(input, lookup);
  for (let hop = 0; ; hop += 1) {
    const res = await transport(current.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'user-agent': options.userAgent ?? USER_AGENT,
        accept: options.accept ?? '*/*',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc || hop >= maxRedirects) throw new Error('重定向次数超限或缺少目标');
      current = await assertPublicHttpUrl(new URL(loc, current).toString(), lookup);
      continue;
    }
    if (!res.ok) throw new Error(`上游返回 HTTP ${res.status}`);
    const cl = Number(res.headers.get('content-length') ?? 0);
    if (Number.isFinite(cl) && cl > maxBytes) throw new Error(`响应超过大小上限（${maxBytes} 字节）`);
    const reader = res.body?.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error(`响应流超过大小上限（${maxBytes} 字节）`);
          }
          chunks.push(Buffer.from(value));
        }
      }
    } else {
      const ab = await res.arrayBuffer();
      if (ab.byteLength > maxBytes) throw new Error(`响应超过大小上限（${maxBytes} 字节）`);
      chunks.push(Buffer.from(ab));
    }
    const mime = (res.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    return { bytes: Buffer.concat(chunks), mime, finalUrl: current.toString() };
  }
}

/** 源 1：Wikimedia Commons 公开图片搜索（零 key，建筑/博物馆高分辨率实拍丰富）。 */
export async function searchWikimediaImages(
  query: string,
  limit: number,
  deps: ScoutWebDeps = {},
): Promise<ScoutCandidate[]> {
  const url =
    `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrlimit=${Math.max(1, Math.min(20, limit))}` +
    `&gsrsearch=${encodeURIComponent(query)}&prop=imageinfo&iiprop=url|mime|size&iiurlwidth=1280&format=json`;
  const res = await scoutSafeFetch(url, {
    ...deps,
    timeoutMs: 12_000,
    maxBytes: 2 * 1024 * 1024,
    accept: 'application/json',
    userAgent: WIKI_USER_AGENT,
  });
  const data = JSON.parse(res.bytes.toString('utf8')) as {
    query?: {
      pages?: Record<
        string,
        {
          title?: string;
          imageinfo?: { url?: string; thumburl?: string; descriptionurl?: string; mime?: string; width?: number; height?: number }[];
        }
      >;
    };
  };
  const pages = Object.values(data.query?.pages ?? {});
  const out: ScoutCandidate[] = [];
  for (const page of pages) {
    const info = page.imageinfo?.[0];
    if (!info) continue;
    const mime = (info.mime ?? '').toLowerCase();
    if (!mime.startsWith('image/') || mime.includes('svg') || mime.includes('gif')) continue;
    if ((info.width ?? 0) < 320 || (info.height ?? 0) < 200) continue;
    const imageUrl = info.thumburl || info.url;
    if (!imageUrl) continue;
    out.push({
      imageUrl,
      sourceUrl: info.descriptionurl || imageUrl,
      title: (page.title ?? '').replace(/^File:/i, '').replace(/\.[^.]+$/, '').slice(0, 120),
      source: 'scout',
      provider: 'wikimedia',
    });
    if (out.length >= limit) break;
  }
  return out;
}

/** 源 2：Bing 公开图片检索（中文地标/展厅实拍覆盖广，解析公开结果卡片 murl/purl/t）。 */
export async function searchBingImages(
  query: string,
  limit: number,
  deps: ScoutWebDeps = {},
): Promise<ScoutCandidate[]> {
  const url = `https://www.bing.com/images/search?q=${encodeURIComponent(query)}&form=HDRSC2&first=1`;
  const res = await scoutSafeFetch(url, {
    ...deps,
    timeoutMs: 12_000,
    maxBytes: 4 * 1024 * 1024,
    accept: 'text/html',
  });
  const html = res.bytes.toString('utf8');
  const out: ScoutCandidate[] = [];
  const seen = new Set<string>();
  // Bing 图片卡片把元数据放在 m="{&quot;murl&quot;:&quot;...&quot;,&quot;purl&quot;:&quot;...&quot;,&quot;t&quot;:&quot;...&quot;}"
  const re = /m="(\{[^"]*?&quot;murl&quot;[^"]*?\})"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const decoded = m[1]!
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&#39;/g, "'");
    try {
      const obj = JSON.parse(decoded) as { murl?: string; purl?: string; t?: string };
      const imageUrl = typeof obj.murl === 'string' ? obj.murl.trim() : '';
      if (!imageUrl || (!imageUrl.startsWith('http://') && !imageUrl.startsWith('https://'))) continue;
      if (seen.has(imageUrl)) continue;
      seen.add(imageUrl);
      out.push({
        imageUrl,
        sourceUrl: typeof obj.purl === 'string' && obj.purl.startsWith('http') ? obj.purl : imageUrl,
        title: (typeof obj.t === 'string' ? obj.t : query).trim().slice(0, 120),
        source: 'scout',
        provider: 'bing',
      });
      if (out.length >= limit) break;
    } catch {
      /* skip malformed card */
    }
  }
  return out;
}

/** 源 3（可选）：Bilibili 公开视频搜索，返回可交 yt-dlp 拉取的公开页面链接。 */
export async function searchBilibiliVideos(
  query: string,
  limit: number,
  deps: ScoutWebDeps = {},
): Promise<{ url: string; title: string }[]> {
  const url = `https://api.bilibili.com/x/web-interface/search/type?search_type=video&page=1&page_size=${Math.max(1, Math.min(6, limit))}&keyword=${encodeURIComponent(query)}`;
  const res = await scoutSafeFetch(url, {
    ...deps,
    timeoutMs: 10_000,
    maxBytes: 1024 * 1024,
    accept: 'application/json',
  });
  const data = JSON.parse(res.bytes.toString('utf8')) as {
    code?: number;
    data?: { result?: { bvid?: string; title?: string; arcurl?: string }[] };
  };
  const items = data.data?.result ?? [];
  const out: { url: string; title: string }[] = [];
  for (const it of items) {
    const videoUrl = it.bvid ? `https://www.bilibili.com/video/${it.bvid}` : it.arcurl;
    if (!videoUrl || !videoUrl.startsWith('http')) continue;
    const title = String(it.title ?? query).replace(/<[^>]+>/g, '').trim().slice(0, 120);
    out.push({ url: videoUrl, title });
    if (out.length >= limit) break;
  }
  return out;
}
