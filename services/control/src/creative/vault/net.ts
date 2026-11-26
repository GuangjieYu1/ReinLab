/**
 * 公共库的上游取数：只允许列出的 HTTPS 域名和标准端口，每一跳都先解析 DNS
 * 并拒绝私网 / 本机 / 链路本地地址，再发请求。Poly Haven 与 Mesh2Motion 共用。
 */

import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export type LookupResult = { address: string; family: number };
export type Lookup = (hostname: string) => Promise<LookupResult[]>;

export const defaultLookup: Lookup = async (hostname) =>
  dnsLookup(hostname, { all: true, verbatim: true });

const ipv4Private = (ip: string): boolean => {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
};

const ipv6Private = (ip: string): boolean => {
  const value = ip.toLowerCase();
  if (value === '::' || value === '::1') return true;
  if (value.startsWith('::ffff:')) {
    const tail = value.slice('::ffff:'.length);
    return isIP(tail) === 4 ? ipv4Private(tail) : true;
  }
  if (value.startsWith('64:ff9b:')) return true;
  if (value.startsWith('fc') || value.startsWith('fd')) return true;
  if (value.startsWith('fe8') || value.startsWith('fe9') || value.startsWith('fea') || value.startsWith('feb')) return true;
  if (value.startsWith('ff')) return true;
  if (value.startsWith('2001:db8:')) return true;
  return false;
};

export const isPublicAddress = (address: string): boolean => {
  const family = isIP(address);
  if (family === 4) return !ipv4Private(address);
  if (family === 6) return !ipv6Private(address);
  return false;
};

/**
 * 本机 TUN 代理（Clash / Mihomo / Surge 等）的 Fake-IP 网段（RFC 2544 198.18.0.0/15）。
 * safeFetch 已限定硬编码 HTTPS 白名单域名并校验 TLS 证书，放行此网段避免代理开启时上游全部 502。
 */
const isFakeIpTunnel = (address: string): boolean => {
  if (isIP(address) !== 4) return false;
  const parts = address.split('.').map(Number);
  return parts[0] === 198 && (parts[1] === 18 || parts[1] === 19);
};

export class UpstreamFailure extends Error {
  readonly code = 'UPSTREAM_FAILED';
  constructor(message = '上游取数失败。') {
    super(message);
  }
}

export type SafeFetchOptions = {
  allowedHosts: readonly string[];
  userAgent: string;
  transport?: typeof fetch;
  lookup?: Lookup;
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
};

export type SafeFetchResult = { bytes: Buffer; mime: string; finalUrl: string };

const assertUrl = (value: string, allowedHosts: readonly string[]): URL => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new UpstreamFailure('上游地址不是合法 URL。');
  }
  if (url.protocol !== 'https:') throw new UpstreamFailure('上游地址只允许 HTTPS。');
  if (url.username || url.password) throw new UpstreamFailure('上游地址不能带凭据。');
  if (url.port && url.port !== '443') throw new UpstreamFailure('上游地址只允许标准端口。');
  if (!allowedHosts.includes(url.hostname.toLowerCase())) throw new UpstreamFailure('上游域名不在白名单内。');
  return url;
};

const assertPublicDns = async (hostname: string, lookup: Lookup): Promise<void> => {
  const addresses = await lookup(hostname).catch(() => [] as LookupResult[]);
  if (!addresses.length) throw new UpstreamFailure('上游域名解析不到地址。');
  if (addresses.some((item) => !isPublicAddress(item.address) && !isFakeIpTunnel(item.address)))
    throw new UpstreamFailure('上游域名指向私网地址。');
};

export async function safeFetch(input: string, options: SafeFetchOptions): Promise<SafeFetchResult> {
  const transport = options.transport ?? fetch;
  const lookup = options.lookup ?? defaultLookup;
  const maxBytes = options.maxBytes ?? 32 * 1024 * 1024;
  const maxRedirects = options.maxRedirects ?? 3;
  let url = assertUrl(input, options.allowedHosts);
  for (let hop = 0; ; hop += 1) {
    await assertPublicDns(url.hostname, lookup);
    let response: Response;
    try {
      response = await transport(url.toString(), {
        headers: {
          'user-agent': options.userAgent,
          accept: '*/*',
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(options.timeoutMs ?? 20_000),
      });
    } catch (error) {
      throw new UpstreamFailure(`上游请求失败：${String((error as Error)?.message ?? error).slice(0, 120)}`);
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location || hop >= maxRedirects) throw new UpstreamFailure('上游重定向过多或缺少地址。');
      url = assertUrl(new URL(location, url).toString(), options.allowedHosts);
      continue;
    }
    if (!response.ok) throw new UpstreamFailure(`上游返回 ${response.status}。`);
    const declared = Number(response.headers.get('content-length') ?? 0);
    if (Number.isFinite(declared) && declared > maxBytes) throw new UpstreamFailure('上游文件超过上限。');
    let bytes: Buffer;
    try {
      bytes = Buffer.from(await response.arrayBuffer());
    } catch {
      throw new UpstreamFailure('上游响应读取失败。');
    }
    if (bytes.byteLength > maxBytes) throw new UpstreamFailure('上游文件超过上限。');
    return {
      bytes,
      mime: (response.headers.get('content-type') ?? 'application/octet-stream').split(';')[0]!.trim().toLowerCase(),
      finalUrl: url.toString(),
    };
  }
}
