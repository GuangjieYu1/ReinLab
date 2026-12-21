/**
 * PRD 51 §3：无头 Blender 受控子进程执行器。
 * - 干净环境变量（绝不透传密钥/DB URL）
 * - 无 shell spawn + 独立进程组，超时整组终止并清理临时目录
 * - 本机重任务串行队列
 * - 产物格式魔数与字节上限校验
 */

import { spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import type { BlenderSceneBounds, StageMeta, StageNavGrid, V3 } from '@reinlab/contracts';
import { ApiFailure } from '../../api/errors';
import { validateBlenderScript } from './guard';
import { cleanBlenderEnv, probeBlender } from './probe';

const HERE = dirname(fileURLToPath(import.meta.url));
const POST_EXPORT_PY = join(HERE, 'post_export.py');

export const DEFAULT_PREVIEW_MAX_BYTES = 16 * 1024 * 1024;
export const DEFAULT_PREVIEW_MAX_TRIS = 100_000;
export const DEFAULT_PREVIEW_MAX_TEX = 1024;
export const MAX_BLEND_BYTES = 256 * 1024 * 1024;
export const MAX_CHECK_JPEG_BYTES = 4 * 1024 * 1024;
export const BUILD_TIMEOUT_MS = 120_000;

/** 本机 Blender 重任务串行队列，避免多任务抢占 GPU / 内存。 */
let queueTail: Promise<unknown> = Promise.resolve();
export function enqueueBlenderJob<T>(fn: () => Promise<T>): Promise<T> {
  const run = queueTail.then(fn, fn);
  queueTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export type BlenderLookdevPreset = 'auto' | 'daylight' | 'golden' | 'blue_hour' | 'interior' | 'none';
export type BlenderSpaceType = 'auto' | 'indoor' | 'outdoor';
export type ResolvedSpaceType = 'indoor' | 'outdoor';

export type RunBlenderBuildInput = {
  mode: 'create' | 'edit' | 'import' | 'rescale';
  script?: string;
  baseBlendBytes?: Uint8Array | null;
  /** rescale 模式等比缩放倍率（0.25–4.0）。 */
  scaleFactor?: number;
  previewMaxBytes?: number;
  previewMaxTris?: number;
  previewMaxTex?: number;
  timeoutMs?: number;
  /** 可选：额外渲染 4 视角（室外绕飞 / 室内切顶+内部广角）用于强模型视觉自检拼图。 */
  renderQuad?: boolean;
  /** 可选：固化 AgX 色彩管理与 Compositor Fog Glow 氛围预设（默认 auto）。 */
  lookdev?: BlenderLookdevPreset;
  /** 可选：空间类型（indoor 将校验与自检相机置于室内并启用切顶俯视）。 */
  spaceType?: ResolvedSpaceType;
};

export type RunBlenderBuildResult = {
  blendBytes: Uint8Array;
  previewGlbBytes: Uint8Array;
  checkJpgBytes: Uint8Array;
  quadJpgBytes?: Uint8Array[];
  sourcePolyCount: number;
  previewPolyCount: number;
  previewBytes: number;
  bounds: BlenderSceneBounds;
  stageMeta?: StageMeta | null;
  engine: string;
};

export async function execBlenderPython(input: {
  bin: string;
  driverScript: string;
  driverArgs: string[];
  workDir: string;
  timeoutMs: number;
  onStdoutLine?: (line: string) => void;
}): Promise<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean }> {
  await mkdir(join(input.workDir, 'config'), { recursive: true });
  await mkdir(join(input.workDir, 'data'), { recursive: true });
  const args = [
    '--background',
    '--factory-startup',
    '--disable-autoexec',
    '--python-exit-code',
    '1',
    '--python',
    input.driverScript,
    '--',
    ...input.driverArgs,
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(input.bin, args, {
      cwd: input.workDir,
      env: cleanBlenderEnv(input.workDir),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    let stdout = '';
    let stderr = '';
    let lineBuf = '';
    let timedOut = false;
    const cap = 512 * 1024;
    child.stdout.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      if (stdout.length < cap) stdout += text;
      if (input.onStdoutLine) {
        lineBuf += text;
        let nl = lineBuf.indexOf('\n');
        while (nl >= 0) {
          const line = lineBuf.slice(0, nl).replace(/\r$/, '');
          lineBuf = lineBuf.slice(nl + 1);
          try { input.onStdoutLine(line); } catch { /* ignore */ }
          nl = lineBuf.indexOf('\n');
        }
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < cap) stderr += chunk.toString('utf8');
    });
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
            /* ignore */
          }
        }
      }
    }, input.timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: code, timedOut });
    });
  });
}

function parseDriverResult(stdout: string): Record<string, unknown> | null {
  const lines = stdout.split(/\r?\n/).reverse();
  for (const line of lines) {
    const idx = line.indexOf('__REINLAB_RESULT__');
    if (idx >= 0) {
      try {
        return JSON.parse(line.slice(idx + '__REINLAB_RESULT__'.length)) as Record<string, unknown>;
      } catch {
        return null;
      }
    }
  }
  return null;
}

export async function runBlenderBuild(input: RunBlenderBuildInput): Promise<RunBlenderBuildResult> {
  if (input.mode !== 'import' && input.mode !== 'rescale') {
    await validateBlenderScript(input.script ?? '');
  }
  const { bin, status } = await probeBlender();
  if (!bin || !status.available || !status.canBuild) {
    throw new ApiFailure('BLENDER_UNAVAILABLE', 503, status.reason || '本机未配置可用的 Blender。');
  }
  if ((input.mode === 'edit' || input.mode === 'import' || input.mode === 'rescale') && (!input.baseBlendBytes || input.baseBlendBytes.byteLength === 0)) {
    throw new ApiFailure('BASE_BLEND_MISSING', 409, input.mode === 'import' ? '请上传有效的 .blend 原件。' : '该操作需要先有已发布的 Blender 原件。');
  }
  if (input.mode === 'import' && input.baseBlendBytes) {
    if (input.baseBlendBytes.byteLength > MAX_BLEND_BYTES) {
      throw new ApiFailure('BLEND_TOO_LARGE', 413, `上传的 .blend 超过上限（${Math.round(MAX_BLEND_BYTES / (1024 * 1024))} MB）。`);
    }
    const magic = Buffer.from(input.baseBlendBytes.subarray(0, 7)).toString('ascii');
    const zstd =
      input.baseBlendBytes[0] === 0x28 &&
      input.baseBlendBytes[1] === 0xb5 &&
      input.baseBlendBytes[2] === 0x2f &&
      input.baseBlendBytes[3] === 0xfd;
    const gzip = input.baseBlendBytes[0] === 0x1f && input.baseBlendBytes[1] === 0x8b;
    if (input.baseBlendBytes.byteLength < 12 || (magic !== 'BLENDER' && !zstd && !gzip)) {
      throw new ApiFailure('BLEND_INVALID', 415, '上传的文件不是有效的 Blender (.blend) 工程文件。');
    }
  }

  const maxBytes = Math.max(1024, Math.min(64 * 1024 * 1024, input.previewMaxBytes ?? DEFAULT_PREVIEW_MAX_BYTES));
  const maxTris = Math.max(500, Math.min(500_000, input.previewMaxTris ?? DEFAULT_PREVIEW_MAX_TRIS));
  const maxTex = Math.max(128, Math.min(2048, input.previewMaxTex ?? DEFAULT_PREVIEW_MAX_TEX));
  const timeoutMs = input.timeoutMs ?? (input.mode === 'import' ? 240_000 : BUILD_TIMEOUT_MS);

  return enqueueBlenderJob(async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'reinlab-blender-build-'));
    try {
      let scriptPath = '';
      const outDir = join(workDir, 'out');
      if (input.mode !== 'import' && input.mode !== 'rescale') {
        scriptPath = join(workDir, 'user_scene.py');
        await writeFile(scriptPath, input.script ?? '', 'utf8');
      }
      let basePath = '';
      if ((input.mode === 'edit' || input.mode === 'import' || input.mode === 'rescale') && input.baseBlendBytes) {
        basePath = join(workDir, 'base.blend');
        await writeFile(basePath, input.baseBlendBytes);
      }

      const execRes = await execBlenderPython({
        bin,
        driverScript: POST_EXPORT_PY,
        driverArgs: [
          '--mode',
          input.mode,
          '--base-blend',
          basePath,
          '--script',
          scriptPath,
          '--out-dir',
          outDir,
          '--max-bytes',
          String(maxBytes),
          '--max-tris',
          String(maxTris),
          '--max-tex',
          String(maxTex),
          '--lookdev',
          input.lookdev ?? (input.mode === 'import' || input.mode === 'rescale' ? 'none' : 'auto'),
          '--space-type',
          input.spaceType ?? 'outdoor',
          ...(input.mode === 'rescale' && typeof input.scaleFactor === 'number' ? ['--scale-factor', String(input.scaleFactor)] : []),
          ...(input.renderQuad ? ['--render-quad'] : []),
        ],
        workDir,
        timeoutMs,
      });

      if (execRes.timedOut) {
        throw new ApiFailure('BLENDER_TIMEOUT', 504, `Blender 建景超过 ${Math.round(timeoutMs / 1000)} 秒超时，已终止。`);
      }

      const parsed = parseDriverResult(execRes.stdout);
      if (execRes.exitCode !== 0 || !parsed || parsed.ok !== true) {
        const code = typeof parsed?.code === 'string' ? parsed.code : 'BLENDER_BUILD_FAILED';
        const msg =
          typeof parsed?.message === 'string'
            ? parsed.message
            : `Blender 建景失败（退出码 ${execRes.exitCode}）：${(execRes.stderr || execRes.stdout).slice(-300)}`;
        const httpStatus = code === 'PREVIEW_TOO_LARGE' || code === 'BLENDER_SCRIPT_RUNTIME_ERROR' ? 422 : 500;
        throw new ApiFailure(code, httpStatus, msg);
      }

      const blendPath = join(outDir, 'scene.blend');
      const glbPath = join(outDir, 'preview.glb');
      const checkPath = join(outDir, 'check.jpg');

      // 严格路径边界：固定文件名、普通文件（拒绝符号链接）、解析后仍在任务 out/ 内。
      const outRoot = await realpath(outDir);
      const safeStat = async (path: string, label: string) => {
        const info = await lstat(path).catch(() => null);
        if (!info || !info.isFile() || info.isSymbolicLink())
          throw new ApiFailure('BLENDER_OUTPUT_INVALID', 500, `Blender 产物 ${label} 不是任务目录内的普通文件。`);
        const resolved = await realpath(path);
        const rel = relative(outRoot, resolved);
        if (!rel || rel.startsWith('..') || isAbsolute(rel))
          throw new ApiFailure('BLENDER_OUTPUT_ESCAPE', 500, `Blender 产物 ${label} 越出了任务目录。`);
        return info;
      };
      const [blendStat, glbStat, checkStat] = await Promise.all([
        safeStat(blendPath, 'scene.blend'),
        safeStat(glbPath, 'preview.glb'),
        safeStat(checkPath, 'check.jpg'),
      ]);
      if (blendStat.size > MAX_BLEND_BYTES) {
        throw new ApiFailure('BLEND_TOO_LARGE', 422, `全精度 .blend 超过上限（${blendStat.size} > ${MAX_BLEND_BYTES} 字节）。`);
      }
      if (glbStat.size > maxBytes) {
        throw new ApiFailure('PREVIEW_TOO_LARGE', 422, `网页代理 preview.glb 超过上限（${glbStat.size} > ${maxBytes} 字节）。`);
      }
      if (checkStat.size > MAX_CHECK_JPEG_BYTES) {
        throw new ApiFailure('CHECK_IMAGE_TOO_LARGE', 422, `校验图超过上限（${checkStat.size} > ${MAX_CHECK_JPEG_BYTES} 字节）。`);
      }

      const [blendBytes, previewGlbBytes, checkJpgBytes] = await Promise.all([
        readFile(blendPath),
        readFile(glbPath),
        readFile(checkPath),
      ]);

      // 格式魔数校验：BLEND（未压缩）或 zstd 压缩头 / GLB = 'glTF' / JPEG = 0xFF 0xD8
      const blendMagic = blendBytes.subarray(0, 7).toString('ascii');
      const zstdMagic = blendBytes[0] === 0x28 && blendBytes[1] === 0xb5 && blendBytes[2] === 0x2f && blendBytes[3] === 0xfd;
      if (blendBytes.byteLength < 12 || (blendMagic !== 'BLENDER' && !zstdMagic)) {
        throw new ApiFailure('BLEND_INVALID', 500, '导出的 scene.blend 不是有效的 Blender 文件。');
      }
      if (previewGlbBytes.byteLength < 12 || previewGlbBytes.subarray(0, 4).toString('ascii') !== 'glTF') {
        throw new ApiFailure('PREVIEW_GLB_INVALID', 500, '导出的 preview.glb 不是有效的 glTF 二进制文件。');
      }
      if (checkJpgBytes.byteLength < 4 || checkJpgBytes[0] !== 0xff || checkJpgBytes[1] !== 0xd8) {
        throw new ApiFailure('CHECK_IMAGE_INVALID', 500, '渲染的 check.jpg 不是有效的 JPEG 文件。');
      }

      let quadJpgBytes: Uint8Array[] | undefined;
      if (input.renderQuad) {
        const quadNames = ['quad_1_hero.jpg', 'quad_2_top.jpg', 'quad_3_front.jpg', 'quad_4_rear.jpg'];
        const loadedQuads: Uint8Array[] = [];
        for (const name of quadNames) {
          const qp = join(outDir, name);
          const qStat = await safeStat(qp, name).catch(() => null);
          if (!qStat || qStat.size > MAX_CHECK_JPEG_BYTES) break;
          const qBytes = await readFile(qp);
          if (qBytes.byteLength < 4 || qBytes[0] !== 0xff || qBytes[1] !== 0xd8) break;
          loadedQuads.push(new Uint8Array(qBytes));
        }
        if (loadedQuads.length === 4) quadJpgBytes = loadedQuads;
      }

      const rawBounds = parsed.bounds as { min?: unknown; max?: unknown } | undefined;
      const toV3 = (v: unknown, fallback: [number, number, number]): [number, number, number] =>
        Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n))
          ? [v[0] as number, v[1] as number, v[2] as number]
          : fallback;

      const stageMeta = parseStageMeta(parsed.stageMeta);

      return {
        blendBytes: new Uint8Array(blendBytes),
        previewGlbBytes: new Uint8Array(previewGlbBytes),
        checkJpgBytes: new Uint8Array(checkJpgBytes),
        ...(quadJpgBytes ? { quadJpgBytes } : {}),
        sourcePolyCount: Number(parsed.sourcePolyCount) || 0,
        previewPolyCount: Number(parsed.previewPolyCount) || 0,
        previewBytes: previewGlbBytes.byteLength,
        bounds: {
          min: toV3(rawBounds?.min, [-1, 0, -1]),
          max: toV3(rawBounds?.max, [1, 2, 1]),
        },
        ...(stageMeta ? { stageMeta } : {}),
        engine: typeof parsed.engine === 'string' ? parsed.engine : status.preferredEevee || 'BLENDER_EEVEE',
      };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
}

function parseStageMeta(raw: unknown): StageMeta | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const v3 = (x: unknown): [number, number, number] | null =>
    Array.isArray(x) && x.length === 3 && x.every((n) => typeof n === 'number' && Number.isFinite(n))
      ? [x[0] as number, x[1] as number, x[2] as number]
      : null;
  const walkableZones = Array.isArray(obj.walkableZones)
    ? obj.walkableZones
        .filter((z): z is Record<string, unknown> => Boolean(z) && typeof z === 'object')
        .map((z) => ({
          name: typeof z.name === 'string' && z.name.trim() ? z.name.trim() : '可通行区',
          polygon: Array.isArray(z.polygon)
            ? z.polygon.filter(
                (p): p is [number, number] =>
                  Array.isArray(p) && p.length === 2 && typeof p[0] === 'number' && typeof p[1] === 'number',
              )
            : [],
          ...(typeof z.floorY === 'number' && Number.isFinite(z.floorY) ? { floorY: z.floorY } : {}),
        }))
        .filter((z) => z.polygon.length >= 3)
    : [];
  const obstacles = Array.isArray(obj.obstacles)
    ? obj.obstacles
        .filter((o): o is Record<string, unknown> => Boolean(o) && typeof o === 'object')
        .flatMap((o) => {
          const min = v3(o.min);
          const max = v3(o.max);
          if (!min || !max) return [];
          return [
            {
              name: typeof o.name === 'string' && o.name.trim() ? o.name.trim() : '障碍物',
              min,
              max,
              physics: (o.physics === 'soft' ? 'soft' : 'rigid') as 'rigid' | 'soft',
            },
          ];
        })
    : [];
  const landmarks = Array.isArray(obj.landmarks)
    ? obj.landmarks
        .filter((l): l is Record<string, unknown> => Boolean(l) && typeof l === 'object')
        .flatMap((l) => {
          const at = v3(l.at ?? l.pos);
          if (!at) return [];
          return [
            {
              name: typeof l.name === 'string' && l.name.trim() ? l.name.trim() : '地标',
              at,
              ...(typeof l.note === 'string' && l.note.trim() ? { note: l.note.trim() } : {}),
            },
          ];
        })
    : [];
  const rawGrid = obj.navGrid as Record<string, unknown> | undefined;
  const navGrid: StageNavGrid | undefined =
    rawGrid &&
    typeof rawGrid === 'object' &&
    typeof rawGrid.minX === 'number' &&
    typeof rawGrid.minZ === 'number' &&
    typeof rawGrid.cellM === 'number' &&
    rawGrid.cellM > 0.05 &&
    typeof rawGrid.nx === 'number' &&
    rawGrid.nx >= 2 &&
    typeof rawGrid.nz === 'number' &&
    rawGrid.nz >= 2 &&
    typeof rawGrid.floorY === 'number' &&
    typeof rawGrid.walkableB64 === 'string' &&
    rawGrid.walkableB64.length > 0
      ? {
          minX: rawGrid.minX,
          minZ: rawGrid.minZ,
          cellM: rawGrid.cellM,
          nx: Math.round(rawGrid.nx),
          nz: Math.round(rawGrid.nz),
          floorY: rawGrid.floorY,
          walkableB64: rawGrid.walkableB64,
        }
      : undefined;
  if (!walkableZones.length && !obstacles.length && !landmarks.length && !navGrid) return null;
  return {
    walkableZones,
    obstacles,
    landmarks,
    source: obj.source === 'llm' ? 'llm' : 'auto_bounds',
    ...(navGrid ? { navGrid } : {}),
    ...(typeof obj.mapFileId === 'string' && obj.mapFileId.trim() ? { mapFileId: obj.mapFileId.trim() } : {}),
    ...(typeof obj.mapSummary === 'string' && obj.mapSummary.trim() ? { mapSummary: obj.mapSummary.trim() } : {}),
  };
}

type TopdownMeta = {
  width: number;
  height: number;
  centerThree: [number, number];
  viewW: number;
  viewH: number;
};

/** 在 Blender 切顶俯视图上叠加 Three.js 米制 2m/4m 网格、四向方位与地标编号。 */
async function annotateTopdownFloorplan(
  rawJpeg: Buffer,
  meta: TopdownMeta,
  stageMeta: StageMeta | null,
): Promise<Buffer> {
  const W = meta.width;
  const H = meta.height;
  const [cx, cz] = meta.centerThree;
  const minX = cx - meta.viewW / 2;
  const maxX = cx + meta.viewW / 2;
  const minZ = cz - meta.viewH / 2;
  const maxZ = cz + meta.viewH / 2;
  const toPx = (x: number) => ((x - minX) / meta.viewW) * W;
  const toPy = (z: number) => ((z - minZ) / meta.viewH) * H;
  const step = meta.viewW > 40 ? 4 : meta.viewW > 18 ? 2 : 1;
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  const lines: string[] = [];
  for (let x = Math.ceil(minX / step) * step; x <= maxX; x += step) {
    const px = toPx(x).toFixed(1);
    const isAxis = Math.abs(x) < 1e-4;
    lines.push(
      `<line x1="${px}" y1="0" x2="${px}" y2="${H}" stroke="${isAxis ? 'rgba(255,180,70,0.65)' : 'rgba(255,255,255,0.28)'}" stroke-width="${isAxis ? 1.5 : 1}" />`,
    );
    lines.push(
      `<text x="${Number(px) + 3}" y="16" fill="#fef08a" font-family="Menlo,monospace" font-size="12" font-weight="700">X=${x}</text>`,
      `<text x="${Number(px) + 3}" y="${H - 6}" fill="#fef08a" font-family="Menlo,monospace" font-size="12" font-weight="700">X=${x}</text>`,
    );
  }
  for (let z = Math.ceil(minZ / step) * step; z <= maxZ; z += step) {
    const py = toPy(z).toFixed(1);
    const isAxis = Math.abs(z) < 1e-4;
    lines.push(
      `<line x1="0" y1="${py}" x2="${W}" y2="${py}" stroke="${isAxis ? 'rgba(255,180,70,0.65)' : 'rgba(255,255,255,0.28)'}" stroke-width="${isAxis ? 1.5 : 1}" />`,
    );
    lines.push(
      `<text x="6" y="${Number(py) - 3}" fill="#93c5fd" font-family="Menlo,monospace" font-size="12" font-weight="700">Z=${z}</text>`,
      `<text x="${W - 56}" y="${Number(py) - 3}" fill="#93c5fd" font-family="Menlo,monospace" font-size="12" font-weight="700">Z=${z}</text>`,
    );
  }
  // 有真实射线 navGrid 时画清晰的半透明绿色「可安全行走走廊」覆盖层，彻底替代叠死一片红的粗略 AABB
  if (stageMeta?.navGrid) {
    const ng = stageMeta.navGrid;
    const buf = Buffer.from(ng.walkableB64, 'base64');
    const isWalk = (ix: number, iz: number) => {
      const idx = iz * ng.nx + ix;
      return (buf[idx >> 3]! & (1 << (idx & 7))) !== 0;
    };
    const cellW = (ng.cellM / meta.viewW) * W;
    const cellH = (ng.cellM / meta.viewH) * H;
    // 按行合并连续可通行格，SVG 极轻量且边界锐利
    for (let iz = 0; iz < ng.nz; iz += 1) {
      const py = toPy(ng.minZ + iz * ng.cellM);
      let runStart = -1;
      for (let ix = 0; ix <= ng.nx; ix += 1) {
        const w = ix < ng.nx && isWalk(ix, iz);
        if (w && runStart < 0) runStart = ix;
        else if (!w && runStart >= 0) {
          const px = toPx(ng.minX + runStart * ng.cellM);
          const rw = (ix - runStart) * cellW;
          lines.push(
            `<rect x="${px.toFixed(1)}" y="${py.toFixed(1)}" width="${(rw + 0.5).toFixed(1)}" height="${(cellH + 0.5).toFixed(1)}" fill="rgba(34,197,94,0.34)" />`,
          );
          runStart = -1;
        }
      }
    }
  } else {
    // 兜底：无 navGrid 时仅画薄虚线轮廓
    const rigid = (stageMeta?.obstacles ?? []).filter((o) => o.physics === 'rigid').slice(0, 16);
    for (const o of rigid) {
      const x1 = toPx(o.min[0]);
      const x2 = toPx(o.max[0]);
      const y1 = toPy(o.min[2]);
      const y2 = toPy(o.max[2]);
      const rw = Math.max(2, x2 - x1);
      const rh = Math.max(2, y2 - y1);
      lines.push(
        `<rect x="${x1.toFixed(1)}" y="${y1.toFixed(1)}" width="${rw.toFixed(1)}" height="${rh.toFixed(1)}" fill="none" stroke="rgba(248,113,113,0.75)" stroke-width="1.2" stroke-dasharray="4,3" />`,
      );
    }
  }
  const landmarks = (stageMeta?.landmarks ?? []).slice(0, 12);
  landmarks.forEach((l, idx) => {
    const px = toPx(l.at[0]);
    const py = toPy(l.at[2]);
    if (px < 10 || px > W - 10 || py < 10 || py > H - 10) return;
    lines.push(
      `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="10" fill="#f97316" stroke="#ffffff" stroke-width="1.5" />`,
      `<text x="${px.toFixed(1)}" y="${(py + 4).toFixed(1)}" text-anchor="middle" fill="#ffffff" font-family="Menlo,sans-serif" font-size="11" font-weight="700">${idx + 1}</text>`,
    );
  });
  // 四向方位标 + 网格说明
  lines.push(
    `<rect x="${W / 2 - 70}" y="22" width="140" height="22" rx="4" fill="rgba(15,23,42,0.8)" />`,
    `<text x="${W / 2}" y="37" text-anchor="middle" fill="#f8fafc" font-family="PingFang SC,sans-serif" font-size="12" font-weight="700">北 (-Z) · 网格 ${step}m</text>`,
    `<rect x="${W / 2 - 42}" y="${H - 42}" width="84" height="20" rx="4" fill="rgba(15,23,42,0.8)" />`,
    `<text x="${W / 2}" y="${H - 28}" text-anchor="middle" fill="#f8fafc" font-family="PingFang SC,sans-serif" font-size="12" font-weight="700">南 (+Z)</text>`,
    `<rect x="8" y="${H / 2 - 11}" width="56" height="22" rx="4" fill="rgba(15,23,42,0.8)" />`,
    `<text x="36" y="${H / 2 + 4}" text-anchor="middle" fill="#f8fafc" font-family="PingFang SC,sans-serif" font-size="12" font-weight="700">西 (-X)</text>`,
    `<rect x="${W - 64}" y="${H / 2 - 11}" width="56" height="22" rx="4" fill="rgba(15,23,42,0.8)" />`,
    `<text x="${W - 36}" y="${H / 2 + 4}" text-anchor="middle" fill="#f8fafc" font-family="PingFang SC,sans-serif" font-size="12" font-weight="700">东 (+X)</text>`,
  );
  const svg = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">${lines.join('')}</svg>`;
  const annotated = await sharp(rawJpeg, { failOn: 'none' })
    .composite([{ input: Buffer.from(svg), left: 0, top: 0 }])
    .jpeg({ quality: 86 })
    .toBuffer();

  if (!landmarks.length) return annotated;
  const legendH = 26 + Math.ceil(landmarks.length / 3) * 18;
  let lsvg = `<svg width="${W}" height="${H + legendH}" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="#0f172a"/>`;
  lsvg += `<text x="12" y="${H + 18}" fill="#94a3b8" font-family="PingFang SC,sans-serif" font-size="12" font-weight="600">亮绿区=射线实测可安全行走走廊（无绿底即墙/展台/展厅外）｜橙点地标（Three.js [x,z] 米）：</text>`;
  landmarks.forEach((l, idx) => {
    const col = idx % 3;
    const row = Math.floor(idx / 3);
    const lx = 12 + col * 316;
    const ly = H + 36 + row * 18;
    const label = `${idx + 1}. ${l.name.slice(0, 16)} (${l.at[0]}, ${l.at[2]})`;
    lsvg += `<text x="${lx}" y="${ly}" fill="#f8fafc" font-family="PingFang SC,Menlo,sans-serif" font-size="11">${esc(label)}</text>`;
  });
  lsvg += '</svg>';
  return sharp(Buffer.from(lsvg))
    .composite([{ input: annotated, left: 0, top: 0 }])
    .jpeg({ quality: 86 })
    .toBuffer();
}

/** 从已有 .blend 文件快速提取 stageMeta、bounds 与带坐标网格的切顶俯视图（~2 秒，不重导 GLB）。 */
export async function extractBlendStageMeta(
  blendBytes: Uint8Array,
  spaceType: ResolvedSpaceType = 'indoor',
): Promise<{ stageMeta: StageMeta | null; bounds: { min: V3; max: V3 } | null; topdownMapJpeg: Buffer | null }> {
  const { bin, status } = await probeBlender();
  if (!bin || !status.available) return { stageMeta: null, bounds: null, topdownMapJpeg: null };
  return enqueueBlenderJob(async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'reinlab-blender-meta-'));
    try {
      const basePath = join(workDir, 'base.blend');
      const outDir = join(workDir, 'out');
      await mkdir(outDir, { recursive: true });
      await writeFile(basePath, blendBytes);
      const result = await execBlenderPython({
        bin,
        driverScript: POST_EXPORT_PY,
        driverArgs: ['--mode', 'extract_meta', '--base-blend', basePath, '--out-dir', outDir, '--space-type', spaceType],
        workDir,
        timeoutMs: 45_000,
      });
      const marker = '__REINLAB_RESULT__';
      const line = result.stdout.split(/\r?\n/).reverse().find((l) => l.startsWith(marker));
      if (!line) return { stageMeta: null, bounds: null, topdownMapJpeg: null };
      const parsed = JSON.parse(line.slice(marker.length)) as {
        ok?: boolean;
        stageMeta?: unknown;
        bounds?: unknown;
        topdownMeta?: TopdownMeta | null;
      };
      if (!parsed.ok) return { stageMeta: null, bounds: null, topdownMapJpeg: null };
      const b = parsed.bounds as { min?: unknown; max?: unknown } | undefined;
      const bounds =
        b && Array.isArray(b.min) && b.min.length === 3 && Array.isArray(b.max) && b.max.length === 3
          ? { min: [Number(b.min[0]), Number(b.min[1]), Number(b.min[2])] as V3, max: [Number(b.max[0]), Number(b.max[1]), Number(b.max[2])] as V3 }
          : null;
      const stageMeta = parseStageMeta(parsed.stageMeta);
      let topdownMapJpeg: Buffer | null = null;
      if (parsed.topdownMeta) {
        try {
          const raw = await readFile(join(outDir, 'topdown.jpg'));
          topdownMapJpeg = await annotateTopdownFloorplan(raw, parsed.topdownMeta, stageMeta);
        } catch {
          topdownMapJpeg = null;
        }
      }
      return { stageMeta, bounds, topdownMapJpeg };
    } catch {
      return { stageMeta: null, bounds: null, topdownMapJpeg: null };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
}
