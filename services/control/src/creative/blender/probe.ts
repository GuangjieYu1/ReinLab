/**
 * PRD 51 §3：本机 Blender 自动探测与能力缓存。
 * 依次查找 REINLAB_BLENDER_BIN → /Applications/Blender.app/Contents/MacOS/Blender → PATH 中的 blender。
 * 适配 Blender 4.x（BLENDER_EEVEE_NEXT）与 Blender 5.x（BLENDER_EEVEE），缺安装时优雅降级不崩溃。
 */

import { execFile } from 'node:child_process';
import { access, realpath } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { platform, arch } from 'node:os';
import { promisify } from 'node:util';
import type { BlenderStatus } from '@reinlab/contracts';

const execFileAsync = promisify(execFile);

let cached: { at: number; bin: string | null; status: BlenderStatus } | null = null;
const CACHE_TTL_MS = 60_000;

export function clearBlenderProbeCache(): void {
  cached = null;
}

const isExecutable = async (p: string): Promise<string | null> => {
  try {
    await access(p, fsConstants.X_OK);
    return await realpath(p).catch(() => p);
  } catch {
    return null;
  }
};

export async function resolveBlenderBin(): Promise<string | null> {
  const candidates: string[] = [];
  const envBin = process.env.REINLAB_BLENDER_BIN?.trim();
  if (envBin) candidates.push(envBin);
  if (platform() === 'darwin') {
    candidates.push('/Applications/Blender.app/Contents/MacOS/Blender');
    candidates.push('/opt/homebrew/bin/blender');
    candidates.push('/usr/local/bin/blender');
  }
  for (const c of candidates) {
    const resolved = await isExecutable(c);
    if (resolved) return resolved;
  }
  try {
    const { stdout } = await execFileAsync('which', ['blender'], { timeout: 3000 });
    const found = stdout.trim().split(/\r?\n/)[0];
    if (found) return await isExecutable(found);
  } catch {
    /* not on PATH */
  }
  return null;
}

export function cleanBlenderEnv(workDir: string): Record<string, string> {
  return {
    PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
    HOME: workDir,
    TMPDIR: workDir,
    BLENDER_USER_CONFIG: `${workDir}/config`,
    BLENDER_USER_DATAFILES: `${workDir}/data`,
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
  };
}

export async function probeBlender(force = false): Promise<{ bin: string | null; status: BlenderStatus }> {
  if (!force && cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return { bin: cached.bin, status: cached.status };
  }
  const bin = await resolveBlenderBin();
  if (!bin) {
    const status: BlenderStatus = {
      available: false,
      version: null,
      binPath: null,
      backend: 'unknown',
      engines: [],
      preferredEevee: null,
      canBuild: false,
      canRender: false,
      reason: '本机未检测到 Blender（可安装 Blender 或设置 REINLAB_BLENDER_BIN）。旧白模与已有代理不受影响。',
    };
    cached = { at: Date.now(), bin: null, status };
    return { bin: null, status };
  }

  try {
    const { stdout: verOut } = await execFileAsync(bin, ['--version'], {
      timeout: 8000,
      env: cleanBlenderEnv('/tmp'),
    });
    const verMatch = /Blender\s+([0-9]+\.[0-9]+(?:\.[0-9]+)?)/i.exec(verOut);
    const version = verMatch ? verMatch[1]! : verOut.split(/\r?\n/)[0]?.trim() || 'unknown';

    const probeExpr = [
      'import bpy, json',
      "engines = [e.identifier for e in bpy.types.RenderSettings.bl_rna.properties['engine'].enum_items]",
      "has_exp = hasattr(bpy.ops.export_scene, 'gltf')",
      "has_imp = hasattr(bpy.ops.import_scene, 'gltf')",
      "gpu_backend = str(getattr(bpy.context.preferences.system, 'gpu_backend', '') or '')",
      "print('__REINLAB_PROBE__' + json.dumps({'engines': engines, 'gltfExport': has_exp, 'gltfImport': has_imp, 'gpuBackend': gpu_backend}))",
    ].join('; ');
    const { stdout: capOut } = await execFileAsync(
      bin,
      ['--background', '--factory-startup', '--disable-autoexec', '--python-expr', probeExpr],
      { timeout: 15_000, env: cleanBlenderEnv('/tmp') },
    );
    const markerLine = capOut
      .split(/\r?\n/)
      .find((l) => l.includes('__REINLAB_PROBE__'));
    const caps = markerLine
      ? (JSON.parse(markerLine.slice(markerLine.indexOf('__REINLAB_PROBE__') + '__REINLAB_PROBE__'.length)) as {
          engines: string[];
          gltfExport: boolean;
          gltfImport: boolean;
          gpuBackend?: string;
        })
      : { engines: [], gltfExport: false, gltfImport: false, gpuBackend: '' };

    const preferredEevee =
      caps.engines.find((e) => e === 'BLENDER_EEVEE_NEXT') ??
      caps.engines.find((e) => e === 'BLENDER_EEVEE') ??
      null;
    const reportedBackend = (caps.gpuBackend ?? '').toLowerCase();
    const backend: BlenderStatus['backend'] =
      reportedBackend.includes('metal')
        ? 'metal'
        : reportedBackend.includes('opengl') || reportedBackend.includes('gl')
          ? 'opengl'
          : platform() === 'darwin' && arch() === 'arm64'
            ? 'metal'
            : platform() === 'darwin'
              ? 'opengl'
              : 'cpu';

    const canBuild = Boolean(caps.gltfExport);
    const canRender = Boolean(preferredEevee);
    const reason = !canBuild
      ? 'Blender 缺少 glTF 导出插件，无法生成网页代理。'
      : !canRender
        ? 'Blender 未检测到可用的 EEVEE 渲染引擎。'
        : null;

    const status: BlenderStatus = {
      available: canBuild && canRender,
      version,
      binPath: bin,
      backend,
      engines: caps.engines,
      preferredEevee,
      canBuild,
      canRender,
      reason,
    };
    cached = { at: Date.now(), bin, status };
    return { bin, status };
  } catch (err) {
    const status: BlenderStatus = {
      available: false,
      version: null,
      binPath: bin,
      backend: 'unknown',
      engines: [],
      preferredEevee: null,
      canBuild: false,
      canRender: false,
      reason: `Blender 探测失败：${String((err as Error)?.message ?? err).slice(0, 160)}`,
    };
    cached = { at: Date.now(), bin: null, status };
    return { bin: null, status };
  }
}
