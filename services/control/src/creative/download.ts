/**
 * download_video（契约 §14.7）：yt-dlp 下最高 720p，可只取一段；存进公共素材文件夹
 * `~/ReinLab素材/`，文件名 `<简短描述>__<站点>-<视频号>.mp4`，旁边放 .json；拆解完再放 .md。
 * cookie 只在进程内存里读（契约 §14.1），有 DRM 的直接拒绝。
 */

import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readdir, readFile, rename, rm, writeFile, stat, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const run = promisify(execFile);

/** 跑 yt-dlp 并把百分比透出来（stderr 里是「[download]  12.3% of ...」）。 */
function runWithProgress(command: string, args: string[], onPercent?: (percent: number) => void): Promise<{ stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    let last = -1;
    const feed = (chunk: Buffer) => {
      stderr += chunk.toString();
      if (!onPercent) return;
      const matches = [...stderr.matchAll(/(\d{1,3}(?:\.\d+)?)%/g)];
      const percent = matches.length ? Math.floor(Number(matches.at(-1)![1])) : -1;
      if (percent >= 0 && percent !== last && (last < 0 || percent - last >= 5 || percent >= 100)) {
        last = percent;
        onPercent(percent);
      }
      if (stderr.length > 2_000_000) stderr = stderr.slice(-200_000);
    };
    child.stderr.on('data', feed);
    child.stdout.on('data', feed);
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve({ stderr }) : reject(Object.assign(new Error('yt-dlp 失败'), { stderr }))));
  });
}

export type DownloadResult = {
  name: string;
  path?: string;
  title?: string;
  site?: string;
  videoId?: string;
  durationSec?: number | null;
  description?: string;
  markdown?: string | null;
  usage?: { inputTokens: number | null; outputTokens: number | null } | null;
  shots?: number;
  breakdownState?: 'queued' | 'analyzing';
  failure?: string | null;
  reused?: boolean;
  busy?: boolean;
  done?: number;
  total?: number;
  state?: string;
};

export type DownloadDeps = {
  ytDlpPath?: string;
  folder?: string;
  cookiesFile?: string | null;
  /** 专用素材浏览器的配置目录（yt-dlp 用 --cookies-from-browser 直接读，不导出 cookie）。 */
  browserProfile?: string;
  /** 能看图的模型（拆解描述用）。 */
  vision?: import('./breakdown-vlm').VisionConfig | null;
};

/** 需要作者本人登录（412/403/登录墙）。 */
export class LoginRequiredError extends Error {
  constructor(readonly site: string) {
    super(`${site} 要登录`);
  }
}

export const folderOf = (deps: DownloadDeps) => deps.folder ?? join(homedir(), 'ReinLab素材');
const ytDlpOf = (deps: DownloadDeps) => deps.ytDlpPath ?? '/opt/homebrew/bin/yt-dlp';

const BAD = /[\\/:*?"<>|]/g;
const short = (value: string, max = 20) => value.replace(BAD, '').replace(/\s+/g, '').trim().slice(0, max) || '视频';

const SITE: Record<string, string> = {
  'bilibili.com': 'bilibili',
  'b23.tv': 'bilibili',
  'youtube.com': 'youtube',
  'youtu.be': 'youtube',
  'douyin.com': 'douyin',
  'kuaishou.com': 'kuaishou',
  'xiaohongshu.com': 'xiaohongshu',
};

const siteOf = (url: string): string => {
  const host = (() => {
    try {
      return new URL(url).hostname;
    } catch {
      return '';
    }
  })();
  return Object.entries(SITE).find(([domain]) => host.endsWith(domain))?.[1] ?? host.replace(/^www\./, '') ?? 'web';
};

const idOf = (url: string, title: string, durationSec: number | null): string => {
  const match = /BV[0-9A-Za-z]{10}|[?&]v=([\w-]{6,})/.exec(url);
  if (match) return match[0].replace(/^[?&]v=/, '');
  return `${short(title, 8)}-${Math.round(Date.now() / 1000)}`;
};

/** 下载一个视频到公共素材文件夹；返回文件名和元数据。 */
/** 「前 30 秒」这种写在 note 里的时间段也认。 */
const rangeFromNote = (note?: string): { from?: string; to?: string } => {
  const match = /前\s*(\d+)\s*秒/.exec(note ?? '');
  return match ? { from: '0', to: match[1] } : {};
};

export async function downloadVideo(
  deps: DownloadDeps,
  input: {
    url: string;
    from?: string;
    to?: string;
    note?: string;
    /** 公共资产库只取可播放的视频文件，不走旧的后台视觉拆解（避免重复花钱）。 */
    skipBreakdown?: boolean;
    onProgress?: (info: { step: string; done?: number; total?: number; detail?: string }) => void;
    /** 后台拆解的回调与发起会话（契约 §14.10）。 */
    background?: {
      origin: { account: string; dossier: string; runId: string | null };
      onFocus?: (info: { step: string; done: number; total: number; detail: string }) => void;
      onRef?: (event: import('@reinlab/contracts').RefEvent) => void;
      onUsage?: (usage: { inputTokens: number | null; outputTokens: number | null }) => void | Promise<void>;
    };
  },
): Promise<DownloadResult> {
  const folder = folderOf(deps);
  await mkdir(folder, { recursive: true });
  const readme = join(folder, '说明.md');
  try {
    await stat(readme);
  } catch {
    await writeFile(readme, '# 说明\n\n这里的视频只用于拆解和参考，不放进作品、不外传。\n');
  }
  // 同一段（站点 + 视频 ID + 起止时间）下过就直接复用，不重复下载/拆解
  const seconds = (value: unknown): number | null => {
    if (value === null || value === undefined || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  };
  const sameRange = (meta: { from?: unknown; to?: unknown }) =>
    seconds(meta.from) === seconds(input.from) && seconds(meta.to) === seconds(input.to);
  try {
    for (const name of await readdir(folder)) {
      if (!name.endsWith('.json')) continue;
      // 单个文件坏了就跳过这一个，不影响后面的扫描
      let meta: { url?: string; from?: unknown; to?: unknown; title?: string; durationSec?: number; description?: string };
      try {
        meta = JSON.parse(await readFile(join(folder, name), 'utf8'));
      } catch {
        continue;
      }
      if (name.endsWith('.breakdown.json')) continue;
      if (meta.url !== input.url) continue;
      if (!sameRange(meta)) continue;
      const breakdown = (meta as { breakdown?: { state: string; done: number; total: number } }).breakdown;
      if (breakdown && (breakdown.state === 'queued' || breakdown.state === 'analyzing')) {
        return {
          busy: true,
          name: name.replace(/\.json$/, '.mp4'),
          done: breakdown.done,
          total: breakdown.total,
          state: breakdown.state,
        } satisfies DownloadResult;
      }
      const base = name.replace(/\.json$/, '');
      const mp4 = join(folder, `${base}.mp4`);
      if (!existsSync(mp4)) continue;
      return {
        name: `${base}.mp4`,
        path: mp4,
        title: String(meta.title ?? base),
        site: siteOf(input.url),
        videoId: idOf(input.url, base, null),
        durationSec: meta.durationSec ?? null,
        description: String(meta.description ?? base),
        markdown: existsSync(join(folder, `${base}.md`)) ? join(folder, `${base}.md`) : null,
        usage: null,
        reused: true,
      } as never;
    }
  } catch {
    // 扫不动就照常下载
  }
  const dir = await mkdtemp(join(tmpdir(), 'reinlab-dl-'));
  let cookieFile: string | null = null;
  try {
    // 切片时以文件实际时长为准（平台元数据是全片的）
    const site = siteOf(input.url);
    // 先把素材浏览器里的登录临时导出成 cookies.txt：取信息和下载两步都要带，B 站在取信息这一步就会 412
    let cookieArgs: string[] = [];
    if (deps.browserProfile) {
      const { exportCookiesFile } = await import('./browser');
      let exported: { file: string; count: number };
      try {
        exported = await exportCookiesFile({ profileDir: deps.browserProfile }, input.url);
      } catch (error) {
        const message = String((error as Error)?.message ?? error);
        if (input.skipBreakdown && message.includes('还没有这个站点的登录')) throw new LoginRequiredError(site);
        throw error;
      }
      cookieFile = exported.file;
      cookieArgs = ['--cookies', exported.file];
    } else if (deps.cookiesFile) cookieArgs = ['--cookies', deps.cookiesFile];
    let meta: string;
    try {
      meta = (
        await run(ytDlpOf(deps), ['--no-warnings', '--skip-download', ...cookieArgs, '--print', '%(title)s\t%(duration)s\t%(uploader)s', input.url], {
          maxBuffer: 4 * 1024 * 1024,
        })
      ).stdout.trim();
    } catch (error) {
      const text = String((error as { stderr?: string; message?: string }).stderr ?? (error as Error).message ?? '');
      if (/412|403|login|sign in|登录|风控|Precondition/i.test(text)) throw new LoginRequiredError(site);
      throw new Error(`yt-dlp 取信息失败：${text.split('\n').slice(-2).join(' ').slice(0, 160)}`);
    }
    const [titleRaw, durationRaw, uploader] = meta.split('\t');
    const title = titleRaw ?? '视频';
    const durationSec = Number(durationRaw) || null;
    const range = { ...rangeFromNote(input.note), ...(input.from !== undefined ? { from: input.from } : {}), ...(input.to !== undefined ? { to: input.to } : {}) };
    const section = range.from !== undefined ? `*${range.from}-${range.to ?? ''}` : null;
    const args = ['--no-warnings', '-f', 'bv*[height<=720]+ba/b[height<=720]/b', '-o', join(dir, 'v.%(ext)s'), ...cookieArgs];
    if (input.skipBreakdown) args.push('--merge-output-format', 'mp4');
    if (section) args.push('--download-sections', section, '--force-keyframes-at-cuts');
    args.push(input.url);
    input.onProgress?.({ step: '下载中' });
    try {
      await runWithProgress(ytDlpOf(deps), args, (percent) => input.onProgress?.({ step: `下载中 ${percent}%` }));
    } catch (error) {
      const text = String((error as { stderr?: string; message?: string }).stderr ?? (error as Error).message ?? '');
      if (/412|403|login|sign in|登录|风控|Precondition/i.test(text)) throw new LoginRequiredError(siteOf(input.url));
      throw error;
    }
    const files = await readdir(dir);
    const file = files.find((name) => name.startsWith('v.'));
    if (!file) throw new Error('yt-dlp 没下下来文件。');
    const videoId = idOf(input.url, title, durationSec);
    const description = short(input.note || title, 20);
    let base = `${description}__${site}-${videoId}`;
    const exists = async (candidate: string) => {
      try {
        await stat(join(folder, `${candidate}.mp4`));
        return true;
      } catch {
        return false;
      }
    };
    let suffix = 1;
    while (await exists(base)) base = `${description}-${++suffix}__${site}-${videoId}`;
    const name = `${base}.mp4`;
    const target = join(folder, name);
    await rename(join(dir, file), target);
    // 切片时以文件实际时长为准（平台元数据是全片的）
    const clippedDuration = await (await import('./breakdown')).probeDuration(process.env.REINLAB_FFMPEG ?? '/opt/homebrew/bin/ffmpeg', target).catch(() => null);
    await writeFile(
      join(folder, `${base}.json`),
      JSON.stringify(
        {
          url: input.url,
          site,
          videoId,
          title,
          author: uploader ?? null,
          fetchedAt: new Date().toISOString(),
          durationSec: clippedDuration ?? durationSec,
          from: range.from ?? null,
          to: range.to ?? null,
          description,
          tags: [],
          note: '这里的视频只用于拆解和参考，不放进作品、不外传。',
        },
        null,
        2,
      ),
    );
    // 公共资产库只把可播放文件交给浏览器，不再触发 03 视频的后台视觉拆解。
    if (input.skipBreakdown) {
      return {
        name, path: target, title, site, videoId, durationSec: clippedDuration ?? durationSec, description,
        markdown: null, usage: null,
      };
    }
    // 下载完只切镜头 + 关键帧（约 10–20 秒）；逐镜视觉拆解进后台队列（契约 §14.10）
    const basePath = target.replace(/\.mp4$/i, '');
    const { prepareRef } = await import('./ref-jobs');
    const background = input.background;
    const prepared = await prepareRef(
      {
        folder,
        ffmpegPath: process.env.REINLAB_FFMPEG ?? '/opt/homebrew/bin/ffmpeg',
        ...(deps.vision ? { vision: deps.vision } : {}),
        ...(background?.origin ? { origin: background.origin } : {}),
        ...(background?.onFocus ? { onFocus: background.onFocus } : {}),
        ...(background?.onRef ? { onRef: background.onRef } : {}),
        ...(background?.onUsage ? { onUsage: background.onUsage } : {}),
      },
      { videoPath: target, basePath, title, url: input.url, durationSec: clippedDuration ?? durationSec },
    );
    input.onProgress?.({ step: '已切镜头', done: 0, total: prepared.total });
    return {
      name, path: target, title, site, videoId, durationSec: clippedDuration ?? durationSec, description,
      shots: prepared.total, breakdownState: 'queued' as const, markdown: null, usage: null,
    };
  } finally {
    if (cookieFile) await rm(cookieFile, { force: true });
    await rm(dir, { recursive: true, force: true });
  }
}
