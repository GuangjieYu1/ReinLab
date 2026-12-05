/**
 * 公共资产库的文件仓与镜像。
 *
 * 文件仓：<root>/<accountId>/<assetId>/<relativePath>
 * 镜像：<mirrorRoot>/<accountId>/<type>/<slug>__<id>/（硬链，失败复制；meta.json 由 DB 导出）
 *
 * 写：先在同卷的 .staging 暂存并校验 manifest，再整目录 rename；提交 DB 后才对外可见。
 * 读：先按解码后的路径分段校验，再按 manifest 精确匹配，最后 realpath 确认没越界。
 */

import { createReadStream, type ReadStream } from 'node:fs';
import { copyFile, link, lstat, mkdir, readdir, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { VaultFile } from '@reinlab/contracts';
import { ApiFailure } from '../../api/errors';

export const vaultRootOf = (override?: string): string =>
  override ?? process.env.REINLAB_CREATIVE_VAULT ?? join(homedir(), '.local/state/reinlab/creative-vault');

export const mirrorRootOf = (override?: string): string =>
  override ?? process.env.REINLAB_VAULT_MIRROR ?? join(homedir(), 'ReinLab素材', '_公共资产库');

export const assetDirOf = (root: string, account: string, assetId: string): string =>
  join(root, account, assetId);

export const vaultFileUrl = (assetId: string, relativePath: string): string =>
  `/v1/creative/vault/files/${assetId}/${relativePath.split('/').map(encodeURIComponent).join('/')}`;

/** 相对路径逐段校验：拒绝绝对路径、空段、点段、反斜线、NUL。 */
export function safeRelativePath(value: string): string | null {
  const text = String(value ?? '');
  if (!text || text.length > 512 || text.includes('\0') || text.includes('\\')) return null;
  if (text.startsWith('/')) return null;
  const segments = text.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return null;
  return segments.join('/');
}

/** 把 URL 通配段解成 manifest 相对路径；解码后仍按段校验。 */
export function decodeWildcardPath(raw: string): string {
  const segments = raw.split('/').map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      throw new ApiFailure('INVALID_INPUT', 400, '文件路径编码不合法。');
    }
  });
  if (segments.some((segment) => !segment || segment === '.' || segment === '..' || segment.includes('/') || segment.includes('\\') || segment.includes('\0')))
    throw new ApiFailure('FILE_NOT_FOUND', 404, '文件不存在。');
  return segments.join('/');
}

export type StagedFile = { path: string; bytes: Uint8Array; mime: string };

/**
 * 先在 .staging/<uuid> 写全包，再 rename 到 <root>/<account>/<assetId>。
 * 已存在同 id 目录时（重试/并发）删掉本次暂存、沿用先落盘的包。
 */
export async function writeAssetFiles(root: string, account: string, assetId: string, files: StagedFile[]): Promise<VaultFile[]> {
  if (files.length > 256) throw new ApiFailure('INVALID_INPUT', 400, '文件数量超过上限。');
  const seen = new Set<string>();
  const manifest: VaultFile[] = [];
  for (const file of files) {
    const path = safeRelativePath(file.path);
    if (!path || seen.has(path)) throw new ApiFailure('INVALID_INPUT', 400, '文件路径重复或越界。');
    seen.add(path);
    manifest.push({ path, url: vaultFileUrl(assetId, path), mime: file.mime, bytes: file.bytes.byteLength });
  }
  const staging = join(root, account, '.staging', randomUUID());
  try {
    for (const file of files) {
      const path = safeRelativePath(file.path)!;
      const target = join(staging, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, file.bytes, { mode: 0o600 });
    }
    const final = assetDirOf(root, account, assetId);
    await mkdir(dirname(final), { recursive: true });
    try {
      await rename(staging, final);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' || (error as NodeJS.ErrnoException).code === 'ENOTEMPTY') {
        await rm(staging, { recursive: true, force: true });
      } else {
        throw error;
      }
    }
    return manifest;
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function removeAssetFiles(root: string, account: string, assetId: string): Promise<void> {
  await rm(assetDirOf(root, account, assetId), { recursive: true, force: true }).catch(() => undefined);
}

/**
 * 往已经存在的资产目录写新版本文件（重算用）：每个文件先写同目录临时名再 rename，
 * 不整目录替换，旧版本文件与旧 manifest 在事务提交前完全不受影响。
 */
export async function writeVersionedAssetFiles(
  root: string,
  account: string,
  assetId: string,
  files: StagedFile[],
): Promise<VaultFile[]> {
  if (files.length > 256) throw new ApiFailure('INVALID_INPUT', 400, '文件数量超过上限。');
  const seen = new Set<string>();
  const manifest: VaultFile[] = [];
  const base = assetDirOf(root, account, assetId);
  for (const file of files) {
    const path = safeRelativePath(file.path);
    if (!path || seen.has(path)) throw new ApiFailure('INVALID_INPUT', 400, '文件路径重复或越界。');
    seen.add(path);
    manifest.push({ path, url: vaultFileUrl(assetId, path), mime: file.mime, bytes: file.bytes.byteLength });
  }
  for (const file of files) {
    const path = safeRelativePath(file.path)!;
    const target = join(base, ...path.split('/'));
    const folder = dirname(target);
    await mkdir(folder, { recursive: true });
    const temp = join(folder, `.${basename(target)}.${randomUUID()}.tmp`);
    try {
      await writeFile(temp, file.bytes, { mode: 0o600 });
      await rename(temp, target);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }
  return manifest;
}

/** 按 manifest 精确匹配后返回可读流；任何越界/符号链接/清单外路径都是 404。 */
export async function openAssetFile(
  root: string,
  account: string,
  assetId: string,
  manifest: { path: string; mime: string; bytes: number }[],
  relativePath: string,
): Promise<{ stream: ReadStream; mime: string; bytes: number }> {
  const path = safeRelativePath(relativePath);
  if (!path) throw new ApiFailure('FILE_NOT_FOUND', 404, '文件不存在。');
  const entry = manifest.find((file) => file.path === path);
  if (!entry) throw new ApiFailure('FILE_NOT_FOUND', 404, '文件不存在。');
  const base = assetDirOf(root, account, assetId);
  const target = join(base, ...path.split('/'));
  let info;
  try {
    info = await lstat(target);
  } catch {
    throw new ApiFailure('FILE_MISSING', 410, '文件在磁盘上找不到了。');
  }
  if (!info.isFile() || info.isSymbolicLink()) throw new ApiFailure('FILE_NOT_FOUND', 404, '文件不存在。');
  const resolvedBase = await realpath(base).catch(() => null);
  const resolved = await realpath(target).catch(() => null);
  if (!resolvedBase || !resolved || (resolved !== resolvedBase && !resolved.startsWith(resolvedBase + sep)))
    throw new ApiFailure('FILE_NOT_FOUND', 404, '文件不存在。');
  return { stream: createReadStream(resolved), mime: entry.mime || 'application/octet-stream', bytes: entry.bytes };
}

export const slugOf = (value: string, fallback = 'asset'): string => {
  const slug = String(value ?? '')
    .trim()
    .replace(/[\\/:*?"<>|.\s]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return slug || fallback;
};

export const mirrorDirOf = (mirrorRoot: string, account: string, type: string, name: string, id: string): string =>
  join(mirrorRoot, account, type, `${slugOf(name, type)}__${id}`);

/**
 * 把资产文件硬链进镜像，并写一份由 DB 导出的 meta.json。
 * 失败只记日志，不挡主流程；随时可用同一函数重建。
 */
export async function mirrorAsset(input: {
  mirrorRoot: string;
  root: string;
  account: string;
  id: string;
  type: string;
  name: string;
  meta: Record<string, unknown>;
  files: VaultFile[];
}): Promise<number> {
  const dir = mirrorDirOf(input.mirrorRoot, input.account, input.type, input.name, input.id);
  const source = assetDirOf(input.root, input.account, input.id);
  let linked = 0;
  try {
    await mkdir(dir, { recursive: true });
    const expected = new Set<string>();
    for (const file of input.files) {
      const path = safeRelativePath(file.path);
      if (!path) continue;
      const from = join(source, ...path.split('/'));
      const to = join(dir, ...path.split('/'));
      expected.add(path);
      try {
        await mkdir(dirname(to), { recursive: true });
        await unlink(to).catch(() => undefined);
        await link(from, to).catch(async () => copyFile(from, to));
        linked += 1;
      } catch {
        // 单个文件链不上就跳过，meta 仍写，后面可重建。
      }
    }
    // 清掉镜像里已不在 manifest 的旧文件（保留 meta.json）。
    const walk = async (current: string): Promise<void> => {
      const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const full = join(current, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
          const left = await readdir(full).catch(() => []);
          if (!left.length) await rm(full, { recursive: true, force: true }).catch(() => undefined);
        } else if (entry.isFile()) {
          const rel = relative(dir, full).split(sep).join('/');
          if (rel !== 'meta.json' && !expected.has(rel)) await unlink(full).catch(() => undefined);
        }
      }
    };
    await walk(dir);
    const temp = join(dir, `.meta.${randomUUID()}.json`);
    await writeFile(temp, JSON.stringify(input.meta, null, 2), 'utf8');
    await rename(temp, join(dir, 'meta.json'));
  } catch (error) {
    console.error(
      JSON.stringify({
        code: 'VAULT_MIRROR_FAILED',
        assetId: input.id,
        message: String((error as Error)?.message ?? error).slice(0, 160),
      }),
    );
  }
  return linked;
}
