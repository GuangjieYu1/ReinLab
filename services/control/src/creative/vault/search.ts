/**
 * 两级检索：阶段一在本人公共库里做中英扩展的词法匹配，免费；
 * 阶段二只查 Poly Haven 的模型元数据，候选确认后才下载 1k glTF 全包。
 */

import type pg from 'pg';
import { randomUUID } from 'node:crypto';
import type { SearchResult, VaultAsset, VaultSummary, VaultType } from '@reinlab/contracts';
import { ApiFailure } from '../../api/errors';
import { safeFetch, UpstreamFailure, type Lookup } from './net';
import { createVaultAsset, getVaultAsset, summaryOf, type VaultRow } from './assets';
import { mirrorAsset, slugOf, writeAssetFiles, removeAssetFiles } from './files';

const POLYHOSTS = ['api.polyhaven.com', 'dl.polyhaven.org', 'cdn.polyhaven.com'] as const;
const UA = 'ReinLab/1.0 (creative vault; https://github.com/reinlab)';

const DICT: [RegExp, string[]][] = [
  [/灯笼|提灯|马灯|油灯|吊灯|灯/, ['lantern', 'lamp', 'light']],
  [/路灯|街灯/, ['street', 'lamp', 'lantern']],
  [/木箱|货箱|箱子|宝箱/, ['crate', 'chest', 'box', 'wooden']],
  [/木桶|酒桶|桶/, ['barrel', 'cask', 'bucket']],
  [/椅|椅子|扶手椅|座椅|凳/, ['chair', 'armchair', 'stool', 'bench']],
  [/木|木质|木头/, ['wooden', 'wood']],
  [/长椅|板凳/, ['bench', 'wooden']],
  [/桌子|圆桌|木桌|餐桌/, ['table', 'desk', 'wooden']],
  [/书|书架|古籍|卷轴/, ['book', 'bookshelf', 'scroll']],
  [/石头|岩石|礁石|悬崖/, ['rock', 'cliff', 'boulder', 'stone']],
  [/树|松树|植物|盆栽|灌木/, ['tree', 'pine', 'plant', 'bush', 'foliage']],
  [/花瓶|陶罐|罐子|陶瓷/, ['vase', 'pot', 'jar', 'ceramic']],
  [/雕像|石像|半身像/, ['statue', 'bust', 'sculpture']],
  [/柱子|石柱|立柱/, ['pillar', 'column', 'stone']],
  [/拱门|城墙|砖墙|墙/, ['arch', 'wall', 'brick', 'stone']],
  [/火炉|壁炉|炉子|篝火/, ['stove', 'fireplace', 'lantern']],
  [/柜子|衣柜|橱柜/, ['cabinet', 'chest', 'drawer', 'cupboard']],
  [/钟|挂钟|怀表|时钟/, ['clock', 'watch', 'brass']],
  [/船|小舟|帆船|码头/, ['boat', 'pier', 'wooden', 'barrel', 'crate', 'lantern']],
  [/剑|刀|盾|武器/, ['sword', 'weapon', 'metal']],
  [/车|马车|推车/, ['cart', 'wheelbarrow', 'wheel']],
  [/咖啡|杯子|酒瓶|瓶子/, ['bottle', 'cup', 'mug', 'goblet']],
  [/港口|海港|码头/, ['barrel', 'crate', 'lantern', 'rock', 'coast', 'rope']],
  [/中世纪|复古|古风|奇幻/, ['vintage', 'antique', 'gothic', 'wooden', 'brass', 'medieval']],
];

export function expandKeywords(query: string): string[] {
  const text = String(query ?? '').trim();
  const words = new Set<string>();
  for (const [pattern, expansions] of DICT) if (pattern.test(text)) for (const word of expansions) words.add(word);
  for (const token of text.toLowerCase().match(/[a-z0-9_-]{2,}/g) ?? []) words.add(token);
  return [...words];
}

const tokensOf = (query: string): string[] => {
  const text = String(query ?? '').toLowerCase();
  const zh = (text.match(/[\u4e00-\u9fa5]{2,}/g) ?? []).flatMap((run) => {
    const out = [run];
    for (let index = 0; index < run.length - 1; index += 1) out.push(run.slice(index, index + 2));
    return out;
  });
  return [...new Set([...zh, ...expandKeywords(text)])];
};

const scoreText = (query: string, haystack: string): number => {
  const tokens = tokensOf(query);
  if (!tokens.length) return 25;
  const hay = haystack.toLowerCase();
  const hits = tokens.filter((token) => hay.includes(token));
  return Math.min(96, Math.round((hits.length / Math.max(2, Math.min(6, tokens.length))) * 88) + (hits.length ? 12 : 0));
};

export function scoreLocal(query: string, asset: VaultSummary & { prompt?: string }): number {
  return scoreText(query, `${asset.name} ${asset.type} ${(asset.tags ?? []).join(' ')} ${asset.prompt ?? ''}`);
}

export async function searchLocal(
  client: pg.PoolClient,
  input: { account: string; query: string; type?: VaultType; limit: number },
): Promise<{ local: { asset: VaultSummary; score: number }[] }> {
  const params: unknown[] = [input.account];
  let sql = `select account_id,id,type,name,tags,prompt,payload,source,source_key,status,files,thumb_path,updated_at
               from vault_asset where account_id=$1 and status='active'`;
  if (input.type) {
    params.push(input.type);
    sql += ` and type=$2`;
  }
  sql += ' order by updated_at desc limit 500';
  const rows = (await client.query<VaultRow & { prompt: string }>(sql, params)).rows;
  return {
    local: rows
      .map((row) => {
        const asset = summaryOf(row);
        return { asset, score: scoreLocal(input.query, { ...asset, prompt: row.prompt }) };
      })
      .filter((hit) => hit.score > 0)
      .sort((a, b) => b.score - a.score || b.asset.updatedAt.localeCompare(a.asset.updatedAt))
      .slice(0, input.limit),
  };
}

export type PolyHavenDeps = {
  transport?: typeof fetch;
  lookup?: Lookup;
  cacheTtlMs?: number;
};

type PolyItem = { slug: string; name: string; categories: string[]; tags: string[]; downloadCount: number };
let cache: { at: number; items: PolyItem[] } = { at: 0, items: [] };

export async function polyHavenCatalog(deps: PolyHavenDeps = {}): Promise<PolyItem[]> {
  const ttl = deps.cacheTtlMs ?? 30 * 60 * 1000;
  if (cache.items.length && ttl > 0 && Date.now() - cache.at < ttl) return cache.items;
  let result: Awaited<ReturnType<typeof safeFetch>>;
  try {
    result = await safeFetch('https://api.polyhaven.com/assets?t=models', {
      allowedHosts: POLYHOSTS,
      userAgent: UA,
      ...(deps.transport ? { transport: deps.transport } : {}),
      ...(deps.lookup ? { lookup: deps.lookup } : {}),
      timeoutMs: 15_000,
      maxBytes: 8 * 1024 * 1024,
    });
  } catch (error) {
    throw error instanceof ApiFailure ? error : new ApiFailure('UPSTREAM_FAILED', 502, String((error as Error)?.message ?? error).slice(0, 160));
  }
  let raw: Record<string, { name?: string; categories?: string[]; tags?: string[]; download_count?: number }>;
  try {
    raw = JSON.parse(result.bytes.toString('utf8'));
  } catch {
    throw new ApiFailure('UPSTREAM_FAILED', 502, 'Poly Haven 目录不是有效 JSON。');
  }
  if (!raw || typeof raw !== 'object') throw new ApiFailure('UPSTREAM_FAILED', 502, 'Poly Haven 目录格式不对。');
  const items = Object.entries(raw).map(([slug, info]) => ({
    slug,
    name: info?.name || slug,
    categories: Array.isArray(info?.categories) ? info.categories.map(String) : [],
    tags: Array.isArray(info?.tags) ? info.tags.map(String) : [],
    downloadCount: Number(info?.download_count) || 0,
  }));
  cache = { at: Date.now(), items };
  return items;
}

export async function searchWeb(
  input: { query: string; type?: VaultType; limit: number },
  deps: PolyHavenDeps = {},
): Promise<SearchResult['web']> {
  if (input.type && input.type !== 'model3d') return [];
  const items = await polyHavenCatalog(deps);
  const keywords = [...new Set([...expandKeywords(input.query), ...tokensOf(input.query)])].filter((word) => word.length >= 2);
  if (!keywords.length) return [];
  return items
    .map((item) => {
      let score = 0;
      for (const keyword of keywords) {
        if (item.slug.toLowerCase().includes(keyword)) score += 35;
        else if (item.name.toLowerCase().includes(keyword)) score += 30;
        else if (item.tags.some((tag) => tag.toLowerCase().includes(keyword))) score += 22;
        else if (item.categories.some((category) => category.toLowerCase().includes(keyword))) score += 15;
      }
      return { item, score };
    })
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score || b.item.downloadCount - a.item.downloadCount)
    .slice(0, input.limit)
    .map(({ item }) => ({
      slug: item.slug,
      name: item.name,
      source: 'Poly Haven' as const,
      license: 'CC0' as const,
      pageUrl: `https://polyhaven.com/a/${encodeURIComponent(item.slug)}`,
    }));
}

const EXT_MIME: Record<string, string> = {
  gltf: 'model/gltf+json',
  bin: 'application/octet-stream',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  ktx2: 'image/ktx2',
};

const extOf = (path: string): string => path.toLowerCase().split('.').pop() ?? '';

const fetchUpstream = async (url: string, deps: PolyHavenDeps, maxBytes = 64 * 1024 * 1024) => {
  try {
    return await safeFetch(url, {
      allowedHosts: POLYHOSTS,
      userAgent: UA,
      ...(deps.transport ? { transport: deps.transport } : {}),
      ...(deps.lookup ? { lookup: deps.lookup } : {}),
      timeoutMs: 30_000,
      maxBytes,
    });
  } catch (error) {
    if (error instanceof UpstreamFailure)
      throw new ApiFailure('UPSTREAM_FAILED', 502, String(error.message).slice(0, 160));
    throw error;
  }
};

const normalizeGltfUri = (uri: string): string | null => {
  let decoded = uri;
  try {
    decoded = decodeURIComponent(uri);
  } catch {
    return null;
  }
  if (decoded.startsWith('data:')) return null;
  if (/^[a-z]+:/i.test(decoded) || decoded.startsWith('/') || decoded.includes('\\')) return null;
  return decoded;
};

export async function importPolyHaven(
  client: pg.PoolClient,
  input: { account: string; slug: string; root: string; mirrorRoot: string; deps?: PolyHavenDeps },
): Promise<{ created: boolean; asset: VaultAsset }> {
  const slug = input.slug.trim();
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(slug)) throw new ApiFailure('INVALID_INPUT', 400, 'Poly Haven 的 slug 不合法。');
  const sourceKey = `polyhaven/${slug}/1k`;
  const existing = (
    await client.query<VaultRow & { prompt: string }>(
      'select account_id,id,type,name,tags,prompt,payload,source,source_key,status,files,thumb_path,updated_at from vault_asset where account_id=$1 and source_key=$2',
      [input.account, sourceKey],
    )
  ).rows[0];
  if (existing) {
    if (existing.status === 'deleted')
      throw new ApiFailure('ASSET_DELETED', 409, '这份 Poly Haven 模型已回收，请先恢复公共资产再导入。');
    return { created: false, asset: await getVaultAsset(client, { account: input.account, id: existing.id }) };
  }

  const deps = input.deps ?? {};
  const catalog = await polyHavenCatalog(deps).catch((error) => {
    if (error instanceof ApiFailure) throw error;
    throw new ApiFailure('UPSTREAM_FAILED', 502, 'Poly Haven 目录取不到。');
  });
  const info = catalog.find((item) => item.slug === slug);
  if (!info) throw new ApiFailure('UPSTREAM_FAILED', 502, 'Poly Haven 没有这个 slug。');

  let filesPayload: any;
  try {
    const response = await fetchUpstream(`https://api.polyhaven.com/files/${encodeURIComponent(slug)}`, deps, 8 * 1024 * 1024);
    filesPayload = JSON.parse(response.bytes.toString('utf8'));
  } catch (error) {
    throw error instanceof ApiFailure ? error : new ApiFailure('UPSTREAM_FAILED', 502, `Poly Haven 文件清单取不到：${String((error as Error)?.message ?? error).slice(0, 120)}`);
  }
  const spec = filesPayload?.gltf?.['1k']?.gltf;
  if (!spec?.url) throw new ApiFailure('UPSTREAM_FAILED', 502, '这个 Poly Haven 模型没有 1k glTF 包。');
  const mainUrl = String(spec.url);
  const include = spec.include && typeof spec.include === 'object' ? spec.include : {};

  const staged: { path: string; bytes: Uint8Array; mime: string }[] = [];
  const downloads: { url: string; path?: string }[] = [{ url: mainUrl }];
  const includeByPath = new Map<string, { url: string }>();
  for (const [rawPath, rawFile] of Object.entries(include)) {
    const path = rawPath.replace(/^\.\//, '');
    const safe = path.split('/');
    if (!path || path.startsWith('/') || path.includes('\\') || safe.some((part) => !part || part === '.' || part === '..'))
      throw new ApiFailure('UPSTREAM_FAILED', 502, 'Poly Haven 包内路径不安全。');
    const url = (rawFile as { url?: unknown })?.url;
    if (typeof url !== 'string' || !url) throw new ApiFailure('UPSTREAM_FAILED', 502, 'Poly Haven 包内文件缺少地址。');
    if (includeByPath.has(path)) throw new ApiFailure('UPSTREAM_FAILED', 502, 'Poly Haven 包内路径重复。');
    includeByPath.set(path, { url });
    downloads.push({ url, path });
  }

  let total = 0;
  const main = await fetchUpstream(mainUrl, deps, 16 * 1024 * 1024);
  total += main.bytes.byteLength;
  const mainPath = 'model.gltf';
  staged.push({ path: mainPath, bytes: main.bytes, mime: 'model/gltf+json' });

  let gltf: { buffers?: { uri?: string }[]; images?: { uri?: string }[] };
  try {
    gltf = JSON.parse(main.bytes.toString('utf8'));
  } catch {
    throw new ApiFailure('UPSTREAM_FAILED', 502, 'Poly Haven 的 glTF 不是有效 JSON。');
  }
  const external = [...(gltf.buffers ?? []), ...(gltf.images ?? [])]
    .map((item) => item?.uri)
    .filter((uri): uri is string => typeof uri === 'string');
  for (const uri of external) {
    const normalized = normalizeGltfUri(uri);
    if (normalized === null) {
      if (uri.startsWith('data:')) continue;
      throw new ApiFailure('UPSTREAM_FAILED', 502, 'glTF 含绝对/越界的外部 URI。');
    }
    if (!includeByPath.has(normalized))
      throw new ApiFailure('UPSTREAM_FAILED', 502, `glTF 依赖不在 1k 包内：${normalized}`);
  }
  for (const download of downloads.slice(1)) {
    const path = download.path!;
    const result = await fetchUpstream(download.url, deps, 64 * 1024 * 1024);
    total += result.bytes.byteLength;
    if (total > 120 * 1024 * 1024) throw new ApiFailure('UPSTREAM_FAILED', 502, 'Poly Haven 包超过大小上限。');
    staged.push({
      path,
      bytes: result.bytes,
      mime: result.mime.startsWith('image/') || result.mime === 'model/gltf+json' ? result.mime : EXT_MIME[extOf(path)] ?? 'application/octet-stream',
    });
  }

  const thumbPath = 'thumb.png';
  try {
    const thumb = await fetchUpstream(
      `https://cdn.polyhaven.com/asset_img/thumbs/${encodeURIComponent(slug)}.png?height=240`,
      deps,
      2 * 1024 * 1024,
    );
    staged.push({ path: thumbPath, bytes: thumb.bytes, mime: 'image/png' });
  } catch {
    // 缩略图不是发布必需。
  }

  const id = randomUUID();
  let files: Awaited<ReturnType<typeof writeAssetFiles>> = [];
  try {
    files = await writeAssetFiles(input.root, input.account, id, staged);
    const manifest = files.map((file) => ({ path: file.path, mime: file.mime, bytes: file.bytes }));
    const thumb = files.find((file) => file.path === thumbPath);
    const asset = await createVaultAsset(client, {
      account: input.account,
      id,
      source: 'polyhaven',
      sourceKey,
      files: manifest,
      thumbPath: thumb ? thumbPath : null,
      data: {
        name: info.name.slice(0, 80),
        tags: [...new Set(['model3d', 'cc0', 'polyhaven', slug, ...info.categories, ...info.tags])].slice(0, 16).map((tag) => tag.slice(0, 40)),
        prompt: `Poly Haven CC0 1k PBR glTF 模型（${slug}）；分类：${info.categories.join('、') || 'props'}。`,
        content: { type: 'model3d', entryPath: mainPath },
      },
    });
    if (asset.id !== id) {
      await removeAssetFiles(input.root, input.account, id);
      return { created: false, asset };
    }
    const row = (
      await client.query<VaultRow & { prompt: string }>(
        'select account_id,id,type,name,tags,prompt,payload,source,source_key,status,files,thumb_path,updated_at from vault_asset where account_id=$1 and id=$2',
        [input.account, id],
      )
    ).rows[0]!;
    await mirrorAsset({
      mirrorRoot: input.mirrorRoot,
      root: input.root,
      account: input.account,
      id,
      type: 'model3d',
      name: slugOf(slug, 'model'),
      files,
      meta: {
        id,
        type: 'model3d',
        name: row.name,
        tags: row.tags,
        prompt: row.prompt,
        content: row.payload,
        source: row.source,
        sourceKey: row.source_key,
        status: row.status,
        updatedAt: row.updated_at,
        license: 'CC0',
        credit: { source: 'Poly Haven', slug },
      },
    });
    return { created: true, asset: await getVaultAsset(client, { account: input.account, id }) };
  } catch (error) {
    await removeAssetFiles(input.root, input.account, id);
    if (error instanceof ApiFailure) throw error;
    if ((error as { code?: string }).code === '23505') {
      const raced = (
        await client.query<VaultRow & { prompt: string }>(
          'select account_id,id,type,name,tags,prompt,payload,source,source_key,status,files,thumb_path,updated_at from vault_asset where account_id=$1 and source_key=$2',
          [input.account, sourceKey],
        )
      ).rows[0];
      if (raced) {
        if (raced.status === 'deleted') throw new ApiFailure('ASSET_DELETED', 409, '这份 Poly Haven 模型已回收，请先恢复公共资产再导入。');
        return { created: false, asset: await getVaultAsset(client, { account: input.account, id: raced.id }) };
      }
    }
    throw error;
  }
}
