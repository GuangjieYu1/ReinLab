/**
 * Mesh2Motion CC0：固定上游版本的动作目录与按需原子缓存。
 *
 * 只暴露 human / dragon 两个 rig，只接受固定清单里的 model / skeleton / animations。
 * 第一次请求从 raw.githubusercontent.com/<pinned commit> 下载，写同卷临时文件后 rename；
 * 之后直接读缓存。编译严格校验 rig/slug/正时长/速度/相邻融合时长。
 */

import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { Catalog, Rig, Sequence } from '@reinlab/contracts';
import { ApiFailure } from '../../api/errors';
import { resolveDependency, type DepsConfigOptions } from '../../infra/deps-config';
import { safeFetch, UpstreamFailure, type Lookup } from './net';

export const MESH2MOTION_COMMIT = '2609e0345371763c4c390f751d79021285da04b1';
export const MESH2MOTION_UPSTREAM = `https://raw.githubusercontent.com/Mesh2Motion/mesh2motion-app/${MESH2MOTION_COMMIT}/static/assets`;

type UpstreamAnimation = {
  name?: string;
  file?: string;
  duration?: number;
  frame_count?: number;
  fps?: number;
  loop?: boolean;
  tags?: string[];
};
type UpstreamRig = {
  fps?: number;
  model?: { file?: string };
  skeleton?: { file?: string };
  animations?: UpstreamAnimation[];
};
type UpstreamManifest = { rigs?: Record<string, UpstreamRig> };

export type Mesh2MotionDeps = {
  manifest?: unknown;
  transport?: typeof fetch;
  lookup?: Lookup;
  cacheRoot?: string;
  /** 生产装配的兜底缓存目录（当前 vault mirror 下的 mesh2motion）；仍让位给 deps.json/env/vendor。 */
  vaultCacheRoot?: string;
  upstreamBase?: string;
};

export type Mesh2MotionCacheOptions = DepsConfigOptions & {
  explicit?: string | null;
  vaultCacheRoot?: string;
};

/**
 * 缓存根目录解析：调用者显式 cacheRoot > deps.json > REINLAB_MESH2MOTION_DIR >
 * REINLAB_VENDOR_ROOT/mesh2motion > 当前 vault cacheRoot。
 */
export async function resolveMesh2MotionCacheRoot(
  options: Mesh2MotionCacheOptions = {},
): Promise<string> {
  const explicit = options.explicit?.trim();
  if (explicit) return resolve(explicit);
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  try {
    const resolved = await resolveDependency('mesh2motion', {
      ...(options.home !== undefined ? { home: options.home } : {}),
      env,
      ...(options.platform ? { platform: options.platform } : {}),
      ...(options.repoRoot ? { repoRoot: options.repoRoot } : {}),
      legacy: false,
    });
    if (resolved.path) {
      if (resolved.explicit && !resolved.exists)
        throw new ApiFailure('MESH2MOTION_PATH_MISSING', 503, `Mesh2Motion 配置路径不存在：${resolved.path}`);
      return resolve(resolved.path);
    }
  } catch (error) {
    if (error instanceof ApiFailure) throw error;
    /* 配置文件损坏时继续走 vault 兜底，不阻断素材库 */
  }
  const fallback = options.vaultCacheRoot?.trim();
  if (fallback && isAbsolute(fallback)) return resolve(fallback);
  if (fallback) return resolve(fallback);
  const mirror = env.REINLAB_VAULT_MIRROR?.trim() || join(home, 'ReinLab素材/_公共资产库');
  return resolve(join(mirror, 'mesh2motion'));
}

async function effectiveCacheRoot(deps: Mesh2MotionDeps): Promise<string> {
  return resolveMesh2MotionCacheRoot({
    ...(deps.cacheRoot !== undefined ? { explicit: deps.cacheRoot } : {}),
    ...(deps.vaultCacheRoot !== undefined ? { vaultCacheRoot: deps.vaultCacheRoot } : {}),
  });
}

type LoadedClip = { slug: string; file: string; durationSec: number; loop: boolean; tags: string[] };
type Loaded = {
  rigs: Record<Rig, { model: string; skeleton: string | null; animations: LoadedClip[] }>;
  files: Set<string>;
};

const RIGS: Rig[] = ['human', 'dragon'];

const loadRaw = async (deps: Mesh2MotionDeps): Promise<UpstreamManifest> => {
  if (deps.manifest) return deps.manifest as UpstreamManifest;
  const cacheRoot = await effectiveCacheRoot(deps);
  const manifestPath = join(cacheRoot, 'manifest.json');
  try {
    return JSON.parse(await readFile(manifestPath, 'utf8')) as UpstreamManifest;
  } catch {
    // 往下走：首次按需拉清单。
  }
  const base = (deps.upstreamBase ?? MESH2MOTION_UPSTREAM).replace(/\/+$/, '');
  let bytes: Buffer;
  try {
    const result = await safeFetch(`${base}/manifest.json`, {
      allowedHosts: ['raw.githubusercontent.com'],
      userAgent: 'ReinLab/1.0 (mesh2motion catalog)',
      ...(deps.transport ? { transport: deps.transport } : {}),
      ...(deps.lookup ? { lookup: deps.lookup } : {}),
      timeoutMs: 20_000,
      maxBytes: 8 * 1024 * 1024,
    });
    bytes = result.bytes;
  } catch (error) {
    throw new ApiFailure('UPSTREAM_FAILED', 502, `Mesh2Motion 清单取不到：${String((error as Error)?.message ?? error).slice(0, 120)}`);
  }
  let parsed: UpstreamManifest;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new ApiFailure('UPSTREAM_FAILED', 502, 'Mesh2Motion 清单不是有效 JSON。');
  }
  await mkdir(cacheRoot, { recursive: true });
  const temp = join(cacheRoot, `.manifest.${process.pid}.${Date.now()}.tmp`);
  await writeFile(temp, bytes, { mode: 0o600 });
  await rename(temp, manifestPath);
  return parsed;
};

let loadedCache: { deps: Mesh2MotionDeps; value: Loaded } | null = null;

const load = async (deps: Mesh2MotionDeps): Promise<Loaded> => {
  if (loadedCache && loadedCache.deps === deps) return loadedCache.value;
  if (loadedCache && loadedCache.deps.manifest === deps.manifest && deps.manifest) return loadedCache.value;
  const raw = await loadRaw(deps);
  const rigs = {} as Loaded['rigs'];
  const files = new Set<string>();
  for (const rig of RIGS) {
    const source = raw?.rigs?.[rig];
    if (!source?.model?.file) continue;
    const model = source.model.file;
    if (!/^(human|dragon)\/model\.glb$/.test(model)) continue;
    files.add(model);
    const skeleton = source.skeleton?.file && /^(human|dragon)\/skeleton\.glb$/.test(source.skeleton.file) ? source.skeleton.file : null;
    if (skeleton) files.add(skeleton);
    const animations: LoadedClip[] = [];
    for (const animation of source.animations ?? []) {
      const file = String(animation.file ?? '');
      if (!new RegExp(`^${rig}/animations/[a-zA-Z0-9._-]+\\.glb$`).test(file)) continue;
      const slug = file.split('/').pop()!.replace(/\.glb$/i, '').toLowerCase();
      if (!slug) continue;
      const duration = Number(animation.duration);
      const fps = Number(animation.fps ?? source.fps ?? 24);
      const frameCount = Number(animation.frame_count);
      const durationSec =
        Number.isFinite(duration) && duration > 0
          ? duration
          : Number.isFinite(frameCount) && frameCount > 0
            ? frameCount / (Number.isFinite(fps) && fps > 0 ? fps : 24)
            : 1.5;
      animations.push({
        slug,
        file,
        durationSec: Number(durationSec.toFixed(4)),
        loop: Boolean(animation.loop),
        tags: Array.isArray(animation.tags) ? animation.tags.map((tag) => String(tag).trim()).filter(Boolean) : [],
      });
      files.add(file);
    }
    animations.sort((a, b) => a.slug.localeCompare(b.slug));
    rigs[rig] = { model, skeleton, animations };
  }
  if (!rigs.human && !rigs.dragon) throw new ApiFailure('UPSTREAM_FAILED', 502, 'Mesh2Motion 清单里没有可用 rig。');
  const value = { rigs, files };
  loadedCache = { deps, value };
  return value;
};

export async function meshCatalog(deps: Mesh2MotionDeps): Promise<Catalog> {
  const loaded = await load(deps);
  return {
    rigs: RIGS.filter((rig) => loaded.rigs[rig]).map((rig) => ({
      rig,
      modelUrl: `/v1/creative/mesh2motion/files/${loaded.rigs[rig].model}`,
      clips: loaded.rigs[rig].animations.map((clip) => ({
        slug: clip.slug,
        url: `/v1/creative/mesh2motion/files/${clip.file}`,
        durationSec: clip.durationSec,
        loop: clip.loop,
      })),
    })),
  };
}

const promptDuration = (value: number): string => `${Number(value.toFixed(2))}s`;

/**
 * 给 VLM Call B 的 Mesh2Motion 清单：按 rig 分组，再按首个语义 tag 分组。
 * 每个条目只给精确的 slug、秒数和播放方式（loop / 1x）。
 */
export async function formatMeshCatalogForPrompt(deps: Mesh2MotionDeps): Promise<string> {
  const loaded = await load(deps);
  const lines: string[] = [];
  for (const rig of RIGS) {
    const entry = loaded.rigs[rig];
    if (!entry?.animations.length) continue;
    lines.push(rig);
    const groups = new Map<string, LoadedClip[]>();
    for (const clip of entry.animations) {
      const group = clip.tags[0] ?? 'other';
      const clips = groups.get(group) ?? [];
      clips.push(clip);
      groups.set(group, clips);
    }
    for (const [group, clips] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`  ${group}`);
      for (const clip of [...clips].sort((a, b) => a.slug.localeCompare(b.slug)))
        lines.push(`    ${clip.slug}(${promptDuration(clip.durationSec)}, ${clip.loop ? 'loop' : '1x'})`);
    }
  }
  return lines.join('\n');
}

/** 按 42-V2 原型限制单次播放时长：loop ≤ 6s；非循环 1x ≤ min(4.5, max(1.8, 1.4 × 原片秒数))。 */
export function capClipDurationSec(durationSec: number, clip: { durationSec: number; loop: boolean }): number {
  const source = Number.isFinite(clip.durationSec) && clip.durationSec > 0 ? clip.durationSec : 0;
  const cap = clip.loop ? 6 : Math.min(4.5, Math.max(1.8, 1.4 * source));
  const requested = Number.isFinite(durationSec) ? Math.max(0, durationSec) : 0;
  return Math.min(requested, cap);
}

export async function meshFile(deps: Mesh2MotionDeps, relativePath: string): Promise<{ path: string; bytes: Buffer }> {
  const loaded = await load(deps);
  const path = String(relativePath ?? '');
  if (!loaded.files.has(path) || !/^(human|dragon)\/(model|skeleton)\.glb$|^(human|dragon)\/animations\/[a-zA-Z0-9._-]+\.glb$/.test(path))
    throw new ApiFailure('FILE_NOT_FOUND', 404, '这个 Mesh2Motion 文件不在固定清单内。');
  const cacheRoot = await effectiveCacheRoot(deps);
  const target = join(cacheRoot, ...path.split('/'));
  try {
    const info = await stat(target);
    if (info.isFile() && info.size > 1000) return { path: target, bytes: await readFile(target) };
  } catch {
    // 未缓存
  }
  const base = (deps.upstreamBase ?? MESH2MOTION_UPSTREAM).replace(/\/+$/, '');
  let bytes: Buffer;
  try {
    const result = await safeFetch(`${base}/${path}`, {
      allowedHosts: ['raw.githubusercontent.com'],
      userAgent: 'ReinLab/1.0 (mesh2motion file)',
      ...(deps.transport ? { transport: deps.transport } : {}),
      ...(deps.lookup ? { lookup: deps.lookup } : {}),
      timeoutMs: 20_000,
      maxBytes: 32 * 1024 * 1024,
    });
    bytes = result.bytes;
  } catch (error) {
    if (error instanceof UpstreamFailure)
      throw new ApiFailure('UPSTREAM_FAILED', 502, `Mesh2Motion 文件下载失败：${error.message.slice(0, 120)}`);
    throw error;
  }
  if (bytes.byteLength <= 1000) throw new ApiFailure('UPSTREAM_FAILED', 502, 'Mesh2Motion 文件内容不完整。');
  await mkdir(dirname(target), { recursive: true });
  const temp = join(dirname(target), `.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`);
  try {
    await writeFile(temp, bytes, { mode: 0o600 });
    await rename(temp, target);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
  return { path: target, bytes };
}

export async function compileMesh2Motion(
  deps: Mesh2MotionDeps,
  input: Sequence,
): Promise<Sequence> {
  if (input.engine !== 'mesh2motion') throw new ApiFailure('COMPILE_INVALID', 422, '只支持 Mesh2Motion 编排。');
  if (input.rig !== 'human' && input.rig !== 'dragon') throw new ApiFailure('COMPILE_INVALID', 422, 'rig 只能是 human 或 dragon。');
  if (!Array.isArray(input.steps) || !input.steps.length || input.steps.length > 32)
    throw new ApiFailure('COMPILE_INVALID', 422, '动作编排要有 1–32 段。');
  const loaded = await load(deps);
  const rig = loaded.rigs[input.rig];
  if (!rig) throw new ApiFailure('COMPILE_INVALID', 422, '这份固定清单里没有这个 rig。');
  const bySlug = new Map(rig.animations.map((clip) => [clip.slug, clip]));
  let total = 0;
  const steps = input.steps.map((step, index) => {
    const clip = bySlug.get(step.slug);
    if (!clip) throw new ApiFailure('COMPILE_INVALID', 422, `第 ${index + 1} 段的 slug 不在 ${input.rig} 清单里：${step.slug}`);
    if (!Number.isFinite(step.durationSec) || step.durationSec <= 0 || step.durationSec > 60)
      throw new ApiFailure('COMPILE_INVALID', 422, `第 ${index + 1} 段时长不合法。`);
    if (!Number.isFinite(step.speed) || step.speed <= 0 || step.speed > 4)
      throw new ApiFailure('COMPILE_INVALID', 422, `第 ${index + 1} 段速度不合法。`);
    if (!Number.isFinite(step.blendSec) || step.blendSec < 0)
      throw new ApiFailure('COMPILE_INVALID', 422, `第 ${index + 1} 段融合时长不合法。`);
    if (step.blendSec > step.durationSec)
      throw new ApiFailure('COMPILE_INVALID', 422, `第 ${index + 1} 段融合时长超过本段时长。`);
    if (index > 0 && step.blendSec > Math.min(input.steps[index - 1]!.durationSec, step.durationSec))
      throw new ApiFailure('COMPILE_INVALID', 422, `第 ${index + 1} 段融合时长超过相邻片段时长。`);
    if (!step.label?.trim()) throw new ApiFailure('COMPILE_INVALID', 422, `第 ${index + 1} 段缺少中文短标。`);
    total += step.durationSec;
    return { ...step, label: step.label.trim().slice(0, 80) };
  });
  if (!Number.isFinite(total) || total <= 0 || total > 120)
    throw new ApiFailure('COMPILE_INVALID', 422, '整段动作总时长不合法。');
  return { engine: 'mesh2motion', rig: input.rig, steps };
}

/** 测试/重建用：清掉内存里的固定清单。 */
export const resetMesh2MotionCache = (): void => {
  loadedCache = null;
};
