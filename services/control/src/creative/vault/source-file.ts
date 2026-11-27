/**
 * 素材浏览器下载目录里的单个 MP4：文件名白名单 + 真实路径边界校验。
 * 路由（流式播放）与 V2 拆解（本地 CV 入参）共用同一套校验。
 */

import { lstat, realpath, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { ApiFailure } from '../../api/errors';

/** 只接受下载列表里的单文件名 MP4；不合法返回 null（路由转 400）。 */
export const safeSourceName = (raw: string): string | null => {
  if (!raw || raw.includes('/') || raw.includes('\\') || raw.includes('\0')) return null;
  if (raw === '.' || raw === '..' || raw.includes('..')) return null;
  if (!raw.toLowerCase().endsWith('.mp4')) return null;
  return raw;
};

/** 缺失、符号链接、目录或 realpath 越界一律 404 SOURCE_NOT_FOUND。 */
export async function openDownloadedSource(folder: string, safeName: string): Promise<{ path: string; size: number }> {
  const notFound = () => new ApiFailure('SOURCE_NOT_FOUND', 404, '找不到这个视频文件。');
  let realFolder: string;
  try {
    realFolder = await realpath(folder);
  } catch {
    throw notFound();
  }
  const candidate = join(folder, safeName);
  let ls: Awaited<ReturnType<typeof lstat>>;
  try {
    ls = await lstat(candidate);
  } catch {
    throw notFound();
  }
  if (ls.isSymbolicLink() || !ls.isFile()) throw notFound();
  let realFile: string;
  try {
    realFile = await realpath(candidate);
  } catch {
    throw notFound();
  }
  const prefix = realFolder.endsWith(sep) ? realFolder : realFolder + sep;
  if (!realFile.startsWith(prefix)) throw notFound();
  const st = await stat(realFile);
  if (!st.isFile()) throw notFound();
  return { path: realFile, size: st.size };
}
