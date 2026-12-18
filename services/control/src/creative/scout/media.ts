/**
 * PRD 52 §2：本地上传与采集媒体的格式校验、JPEG 规范化（长边 ≤1280px）和 FFmpeg 视频关键帧抽取（≤8 帧/段）。
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { ApiFailure } from '../../api/errors';

const execFileAsync = promisify(execFile);

export const MAX_SCOUT_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_SCOUT_VIDEO_BYTES = 200 * 1024 * 1024;
export const MAX_FRAMES_PER_VIDEO = 8;
export const MAX_EDGE_PX = 1280;

export type DetectedMedia =
  | { mediaKind: 'photo'; ext: 'jpg' | 'png' | 'webp' }
  | { mediaKind: 'video'; ext: 'mp4' | 'mov' | 'webm' };

export type NormalizedFrame = {
  jpeg: Uint8Array;
  sha256: string;
  width: number;
  height: number;
  kind: 'photo' | 'video_frame';
  originMediaName: string;
  frameIndex?: number;
};

export function resolveFfmpegBin(preferred?: string): string {
  if (preferred) return preferred;
  for (const cand of ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg']) {
    if (existsSync(cand)) return cand;
  }
  return 'ffmpeg';
}

export function resolveFfprobeBin(preferred?: string): string {
  if (preferred) return preferred.replace(/ffmpeg$/, 'ffprobe');
  for (const cand of ['/opt/homebrew/bin/ffprobe', '/usr/local/bin/ffprobe']) {
    if (existsSync(cand)) return cand;
  }
  return 'ffprobe';
}

/** 仅留安全文件名（去路径与控制字符），避免本地路径泄露。 */
export function safeOriginName(rawName: string): string {
  const base = basename(String(rawName || 'media')).replace(/[\r\n\0/\\]+/g, '_').trim();
  return (base || 'media').slice(0, 120);
}

/** 按文件魔数判定图片/视频格式；拒绝伪装扩展名。 */
export function detectMediaByMagic(bytes: Uint8Array, fileName = ''): DetectedMedia | null {
  if (bytes.byteLength < 12) return null;
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mediaKind: 'photo', ext: 'jpg' };
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mediaKind: 'photo', ext: 'png' };
  }
  // WEBP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mediaKind: 'photo', ext: 'webp' };
  }
  // WebM / Matroska: 1A 45 DF A3
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return { mediaKind: 'video', ext: 'webm' };
  }
  // ISO BMFF (MP4 / MOV): ....ftyp
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = Buffer.from(bytes.subarray(8, 12)).toString('ascii').toLowerCase();
    const ext = brand.startsWith('qt') || fileName.toLowerCase().endsWith('.mov') ? 'mov' : 'mp4';
    return { mediaKind: 'video', ext };
  }
  return null;
}

export function assertUploadValid(bytes: Uint8Array, fileName: string): DetectedMedia {
  const detected = detectMediaByMagic(bytes, fileName);
  if (!detected) {
    throw new ApiFailure('UNSUPPORTED_MEDIA_TYPE', 415, `「${safeOriginName(fileName)}」不是受支持的图片（jpg/png/webp）或视频（mp4/mov/webm）。`);
  }
  const limit = detected.mediaKind === 'photo' ? MAX_SCOUT_IMAGE_BYTES : MAX_SCOUT_VIDEO_BYTES;
  if (bytes.byteLength > limit) {
    const mb = Math.round(limit / (1024 * 1024));
    throw new ApiFailure('PAYLOAD_TOO_LARGE', 413, `「${safeOriginName(fileName)}」超过大小上限（最大 ${mb} MB）。`);
  }
  return detected;
}

/** sharp 自动旋正、等比缩至长边 ≤1280px（不放大）、输出标准 JPEG 与内容散列。 */
export async function normalizePhotoToJpeg(
  bytes: Uint8Array,
  originMediaName: string,
  kind: 'photo' | 'video_frame' = 'photo',
  frameIndex?: number,
): Promise<NormalizedFrame> {
  const { data, info } = await sharp(Buffer.from(bytes))
    .rotate()
    .resize({ width: MAX_EDGE_PX, height: MAX_EDGE_PX, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 86, mozjpeg: true })
    .toBuffer({ resolveWithObject: true });
  const jpeg = new Uint8Array(data);
  const sha256 = createHash('sha256').update(jpeg).digest('hex');
  return {
    jpeg,
    sha256,
    width: info.width,
    height: info.height,
    kind,
    originMediaName: safeOriginName(originMediaName),
    ...(frameIndex !== undefined ? { frameIndex } : {}),
  };
}

async function probeDurationSec(videoPath: string, ffmpegPath?: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync(
      resolveFfprobeBin(ffmpegPath),
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', videoPath],
      { timeout: 15_000, maxBuffer: 1024 * 1024 },
    );
    const val = Number.parseFloat(stdout.trim());
    return Number.isFinite(val) && val > 0 ? val : 0;
  } catch {
    return 0;
  }
}

/**
 * FFmpeg 抽视频代表帧：先尝试场景切换（scene > 0.28），不足时按时长等距补帧，短片至少取首帧；每段最多 maxFrames 帧。
 */
export async function extractVideoKeyframes(
  videoPath: string,
  originMediaName: string,
  options: { ffmpegPath?: string; maxFrames?: number } = {},
): Promise<NormalizedFrame[]> {
  const maxFrames = Math.max(1, Math.min(MAX_FRAMES_PER_VIDEO, options.maxFrames ?? MAX_FRAMES_PER_VIDEO));
  const ffmpegBin = resolveFfmpegBin(options.ffmpegPath);
  const workDir = await mkdtemp(join(tmpdir(), 'reinlab-scout-frames-'));
  try {
    // 1) 场景切换抽帧
    const scenePattern = join(workDir, 'scene_%03d.jpg');
    await execFileAsync(
      ffmpegBin,
      [
        '-y',
        '-i',
        videoPath,
        '-vf',
        `select='gt(scene,0.28)',scale='min(1280,iw)':-2`,
        '-vsync',
        'vfr',
        '-frames:v',
        String(maxFrames),
        '-q:v',
        '3',
        scenePattern,
      ],
      { timeout: 90_000, maxBuffer: 8 * 1024 * 1024 },
    ).catch(() => undefined);

    let files = (await readdir(workDir))
      .filter((f) => f.startsWith('scene_') && f.endsWith('.jpg'))
      .sort();

    // 2) 若场景切换过少（<2 帧），改用按时长等距抽帧
    if (files.length < Math.min(2, maxFrames)) {
      const dur = await probeDurationSec(videoPath, options.ffmpegPath);
      const target = dur > 0 ? Math.max(1, Math.min(maxFrames, Math.ceil(dur / 4))) : 1;
      const fpsVal = dur > 1 ? Math.max(0.05, target / dur) : 1;
      const uniPattern = join(workDir, 'uni_%03d.jpg');
      await execFileAsync(
        ffmpegBin,
        [
          '-y',
          '-i',
          videoPath,
          '-vf',
          `fps=${fpsVal.toFixed(4)},scale='min(1280,iw)':-2`,
          '-frames:v',
          String(maxFrames),
          '-q:v',
          '3',
          uniPattern,
        ],
        { timeout: 90_000, maxBuffer: 8 * 1024 * 1024 },
      ).catch(() => undefined);
      const uni = (await readdir(workDir))
        .filter((f) => f.startsWith('uni_') && f.endsWith('.jpg'))
        .sort();
      if (uni.length > files.length) files = uni;
    }

    // 3) 短片兜底：至少尝试首个可解码帧
    if (!files.length) {
      const firstPath = join(workDir, 'first_001.jpg');
      await execFileAsync(
        ffmpegBin,
        ['-y', '-i', videoPath, '-frames:v', '1', '-q:v', '3', firstPath],
        { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
      );
      if (existsSync(firstPath)) files = ['first_001.jpg'];
    }

    const out: NormalizedFrame[] = [];
    const safeName = safeOriginName(originMediaName);
    for (let i = 0; i < Math.min(files.length, maxFrames); i += 1) {
      const buf = await readFile(join(workDir, files[i]!));
      const norm = await normalizePhotoToJpeg(buf, safeName, 'video_frame', i + 1);
      out.push(norm);
    }
    return out;
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function extractVideoBytesKeyframes(
  videoBytes: Uint8Array,
  originMediaName: string,
  ext: 'mp4' | 'mov' | 'webm',
  options: { ffmpegPath?: string; maxFrames?: number } = {},
): Promise<NormalizedFrame[]> {
  const workDir = await mkdtemp(join(tmpdir(), 'reinlab-scout-vid-'));
  try {
    const vidPath = join(workDir, `input.${ext}`);
    await writeFile(vidPath, videoBytes);
    return await extractVideoKeyframes(vidPath, originMediaName, options);
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
