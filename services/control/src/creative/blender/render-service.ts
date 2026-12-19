/**
 * PRD 51 §3 & §4：Blender 镜头预演渲染服务（单镜同步 / 整场异步 202 批任务 + 混合场分流）。
 * 自动解析人物 Kimodo GLB / Mesh2Motion 动作、立绘衣色与公共库运镜关键帧，
 * 用全精度 .blend 渲染 EEVEE/Cycles 帧序列并经 FFmpeg 编码 H.264 MP4 写入 shot.preview。
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import sharp, { type OverlayOptions } from 'sharp';
import { fallbackClothColor, type Shot, type StageNavGrid, type StageObstacle, type V3, type WaypointInput } from '@reinlab/contracts';
import type { Database } from '../../db/database';
import { ApiFailure } from '../../api/errors';
import { appendEvents } from '../events';
import { readImage, saveImage } from '../image/store';
import { loadWorld } from '../service';
import { getVaultAsset } from '../vault/assets';
import { assetDirOf } from '../vault/files';
import { meshCatalog, meshFile, type Mesh2MotionDeps } from '../vault/mesh2motion';
import { sampleDollFrames, sampleShotCameraFrames, type VaultCamKeyLike } from './coords';
import { probeBlender } from './probe';
import { enqueueBlenderJob, execBlenderPython } from './runner';

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const RENDER_SHOT_PY = join(HERE, 'render_shot.py');

export const RENDER_TIMEOUT_MS = 300_000;
export const MAX_RENDER_MP4_BYTES = 64 * 1024 * 1024;

export type BlenderRenderDeps = {
  db: Database;
  vaultRoot?: string;
  mesh2motion?: Mesh2MotionDeps;
  ffmpegPath?: string;
};

export type BlenderShotRenderResult = {
  shotId: string;
  shotN: number;
  engine: string;
  output: 'video' | 'still';
  preview?: { previewId: string; url: string; posterUrl: string | null; at: string; mime: string };
  stillUrl?: string;
  costCny: 0;
};

export type SceneBlenderJobItem = {
  shotId: string;
  shotN: number;
  status: 'pending' | 'running' | 'rendered' | 'skipped' | 'needsWebGL' | 'failed';
  stage?: 'queued' | 'rendering' | 'encoding';
  doneFrames?: number;
  totalFrames?: number;
  preview?: { previewId: string; url: string; posterUrl: string | null; at: string; mime: string };
  reason?: string;
};

export type SceneBlenderJob = {
  jobId: string;
  account: string;
  dossier: string;
  workId: string;
  sceneId: string;
  state: 'running' | 'completed' | 'failed';
  createdAt: string;
  updatedAt: string;
  items: SceneBlenderJobItem[];
};

const SCENE_JOBS = new Map<string, SceneBlenderJob>();

export function getSceneBlenderJob(account: string, dossier: string, jobId: string): SceneBlenderJob | null {
  const job = SCENE_JOBS.get(jobId);
  if (!job || job.account !== account || job.dossier !== dossier) return null;
  return job;
}

function resolveFfmpegBin(preferred?: string): string {
  if (preferred) return preferred;
  for (const cand of ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg']) {
    if (existsSync(cand)) return cand;
  }
  return 'ffmpeg';
}

function parseResultJson(stdout: string): Record<string, unknown> | null {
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

export async function renderShotWithBlender(
  deps: BlenderRenderDeps,
  input: {
    account: string;
    dossier: string;
    shotId: string;
    engine?: 'eevee' | 'cycles';
    output?: 'video' | 'still';
    stillFrame?: number;
    width?: number;
    height?: number;
    fps?: number;
    samples?: number;
    force?: boolean;
    onProgress?: (p: { doneFrames: number; totalFrames: number; stage: 'rendering' | 'encoding' }) => void;
  },
): Promise<BlenderShotRenderResult> {
  const { bin, status } = await probeBlender();
  if (!bin || !status.available || !status.canRender) {
    throw new ApiFailure('BLENDER_UNAVAILABLE', 503, status.reason || '本机未配置可用的 Blender 渲染环境。');
  }

  const outputMode = input.output ?? 'video';
  // 视频预演对齐 WebGL 预演档位（960x540 · 12fps · 4 samples，10s 长镜约 60–120s）；单帧校验图保留 1280x720 · 16 samples
  const fps = Math.max(12, Math.min(30, input.fps ?? (outputMode === 'video' ? 12 : 24)));
  const width = Math.max(320, Math.min(1920, input.width ?? (outputMode === 'video' ? 960 : 1280)));
  const height = Math.max(180, Math.min(1080, input.height ?? (outputMode === 'video' ? 540 : 720)));

  // 1) 短事务冻结本镜输入快照（地点原件、人物动作、运镜关键帧）
  const frozen = await deps.db.withAccount(input.account, async (client) => {
    const state = await loadWorld(client, input.account, input.dossier);
    const shots = (state.document.shots ?? []) as Shot[];
    const shot = shots.find((s) => s.id === input.shotId);
    if (!shot) throw new ApiFailure('SHOT_NOT_FOUND', 404, '镜头不存在。');
    const place = state.document.entities.find((e) => e.id === shot.placeId && e.kind === 'place');
    const bs = place?.place?.blenderScene ?? null;
    if (!place || !bs) {
      throw new ApiFailure('BLENDER_SCENE_NOT_FOUND', 409, '该镜头所在地点还没有 Blender 场景原件（可改走网页白模录预演）。');
    }
    // 已有视频预演且显式 force=false 时直接返回现有预演，避免重复渲染
    if (outputMode === 'video' && input.force === false && shot.preview?.url) {
      return {
        shortCircuit: {
          shotId: shot.id,
          shotN: shot.n,
          engine: status.preferredEevee ?? 'BLENDER_EEVEE',
          output: 'video' as const,
          preview: shot.preview,
          costCny: 0 as const,
        },
      };
    }

    const blendFile = await readImage(client, { account: input.account, fileId: bs.blendFileId });

    // 解析公共库运镜关键帧
    let vaultCamKeys: VaultCamKeyLike[] | null = null;
    if (shot.camera.vaultCameraId && deps.vaultRoot) {
      const camAsset = await getVaultAsset(client, { account: input.account, id: shot.camera.vaultCameraId }).catch(() => null);
      if (camAsset && camAsset.content.type === 'camera' && Array.isArray(camAsset.content.keys)) {
        vaultCamKeys = camAsset.content.keys as VaultCamKeyLike[];
      }
    }

    // 事务内仅冻结元数据，外网/磁盘 Mesh2Motion 拉取移到事务外执行
    const castEntries: {
      entityId: string;
      name: string;
      heightM: number;
      color: [number, number, number];
      at: [number, number, number];
      to: [number, number, number] | null;
      waypoints: WaypointInput[] | null;
      facing: number;
      pose: 'stand' | 'sit' | 'walk';
      ownsRootMotion: boolean;
      kimodoGlbSrc?: string;
      mesh2motionPlan?: { rig: 'human' | 'dragon'; steps: { slug: string; durationSec: number; speed: number }[] };
    }[] = [];

    for (let idx = 0; idx < shot.cast.length; idx += 1) {
      const member = shot.cast[idx]!;
      const person = state.document.entities.find((e) => e.id === member.entityId);
      const heightM = person?.person?.body?.heightM ?? 1.68;
      const rgb = fallbackClothColor(member.entityId, idx);
      const normColor: [number, number, number] = [rgb[0] / 255, rgb[1] / 255, rgb[2] / 255];

      let ownsRootMotion = false;
      let kimodoGlbSrc: string | undefined;
      let mesh2motionPlan: { rig: 'human' | 'dragon'; steps: { slug: string; durationSec: number; speed: number }[] } | undefined;
      if (member.motionVaultId && deps.vaultRoot) {
        const mAsset = await getVaultAsset(client, { account: input.account, id: member.motionVaultId }).catch(() => null);
        if (mAsset && mAsset.content.type === 'motion') {
          if (mAsset.content.motion.engine === 'kimodo') {
            const glbPath = join(assetDirOf(deps.vaultRoot, input.account, mAsset.id), mAsset.content.motion.entryPath);
            ownsRootMotion = true;
            kimodoGlbSrc = glbPath;
          } else if (mAsset.content.motion.engine === 'mesh2motion') {
            mesh2motionPlan = {
              rig: mAsset.content.motion.rig,
              steps: mAsset.content.motion.steps.map((s) => ({
                slug: s.slug,
                durationSec: s.durationSec,
                speed: s.speed,
              })),
            };
          }
        }
      }

      castEntries.push({
        entityId: member.entityId,
        name: person?.name ?? `Actor_${idx + 1}`,
        heightM,
        color: normColor,
        at: member.at,
        to: member.to ?? null,
        waypoints: member.waypoints ?? null,
        facing: member.facing,
        pose: member.pose ?? 'stand',
        ownsRootMotion,
        ...(kimodoGlbSrc ? { kimodoGlbSrc } : {}),
        ...(mesh2motionPlan ? { mesh2motionPlan } : {}),
      });
    }

    return {
      shortCircuit: null,
      shot,
      sceneVersion: bs.version,
      blendBytes: new Uint8Array(blendFile.bytes),
      vaultCamKeys,
      castEntries,
      stageObstacles: (bs.stageMeta?.obstacles ?? null) as StageObstacle[] | null,
      stageNavGrid: (bs.stageMeta?.navGrid ?? null) as StageNavGrid | null,
      prevPreviewId: shot.preview?.previewId ?? null,
    };
  });

  if (frozen.shortCircuit) return frozen.shortCircuit;

  // 1.5) 在数据库事务外拉取 Mesh2Motion 模型与动作段 GLB（命中本机缓存或按需拉取）
  const resolvedMeshByActor = new Map<
    number,
    { modelBytes: Uint8Array; animSteps: { bytes: Uint8Array; durationSec: number; speed: number }[] }
  >();
  if (deps.mesh2motion && frozen.castEntries.some((c) => c.mesh2motionPlan)) {
    const cat = await meshCatalog(deps.mesh2motion).catch(() => null);
    if (cat) {
      for (let i = 0; i < frozen.castEntries.length; i += 1) {
        const plan = frozen.castEntries[i]?.mesh2motionPlan;
        if (!plan) continue;
        const rigInfo = cat.rigs.find((r) => r.rig === plan.rig);
        const modelRel = rigInfo?.modelUrl.replace(/^\/v1\/creative\/mesh2motion\/files\//, '');
        if (!rigInfo || !modelRel) continue;
        const mf = await meshFile(deps.mesh2motion, modelRel).catch(() => null);
        if (!mf?.bytes) continue;
        const animSteps: { bytes: Uint8Array; durationSec: number; speed: number }[] = [];
        for (const st of plan.steps) {
          const clipInfo = rigInfo.clips.find((a) => a.slug === st.slug);
          const clipRel = clipInfo?.url.replace(/^\/v1\/creative\/mesh2motion\/files\//, '');
          if (!clipRel) continue;
          const af = await meshFile(deps.mesh2motion, clipRel).catch(() => null);
          if (af?.bytes) {
            animSteps.push({ bytes: new Uint8Array(af.bytes), durationSec: st.durationSec, speed: st.speed });
          }
        }
        // 仅在至少拿到一段真实动作轨时启用蒙皮 GLB，否则回退人偶避免 T-pose 滑行
        if (animSteps.length > 0) {
          resolvedMeshByActor.set(i, { modelBytes: new Uint8Array(mf.bytes), animSteps });
        }
      }
    }
  }

  // 2) 串行执行无头 Blender 渲染 + FFmpeg 压制 MP4
  const rendered = await enqueueBlenderJob(async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'reinlab-blender-render-'));
    try {
      const blendPath = join(workDir, 'scene.blend');
      const specPath = join(workDir, 'spec.json');
      const outDir = join(workDir, 'out');
      await writeFile(blendPath, frozen.blendBytes);

      const followEntry = frozen.shot.camera.followEntityId
        ? frozen.castEntries.find((c) => c.entityId === frozen.shot.camera.followEntityId) ?? null
        : null;
      const cameraFrames = sampleShotCameraFrames(
        frozen.shot.camera,
        frozen.shot.durationSec,
        frozen.vaultCamKeys,
        fps,
        width / height,
        followEntry,
        frozen.stageObstacles,
        frozen.stageNavGrid,
      );

      const specCast = [];
      for (let i = 0; i < frozen.castEntries.length; i += 1) {
        const c = frozen.castEntries[i]!;
        let motion: Record<string, unknown> = { kind: 'mannequin' };
        if (c.kimodoGlbSrc) {
          const localGlb = join(workDir, `kimodo_${i}.glb`);
          try {
            await copyFile(c.kimodoGlbSrc, localGlb);
            motion = { kind: 'kimodo', glbPath: localGlb };
          } catch {
            motion = { kind: 'mannequin' };
          }
        } else if (resolvedMeshByActor.has(i)) {
          const rm = resolvedMeshByActor.get(i)!;
          const localGlb = join(workDir, `mesh_${i}.glb`);
          await writeFile(localGlb, rm.modelBytes);
          const animSteps = [];
          for (let j = 0; j < rm.animSteps.length; j += 1) {
            const st = rm.animSteps[j]!;
            const animPath = join(workDir, `mesh_${i}_anim_${j}.glb`);
            await writeFile(animPath, st.bytes);
            animSteps.push({ glbPath: animPath, durationSec: st.durationSec, speed: st.speed });
          }
          motion = { kind: 'glb', glbPath: localGlb, animSteps };
        }
        specCast.push({
          name: c.name,
          heightM: c.heightM,
          color: c.color,
          pose: c.pose,
          motion,
          frames: sampleDollFrames(
            { at: c.at, to: c.to, waypoints: c.waypoints, facing: c.facing, ownsRootMotion: c.ownsRootMotion },
            frozen.shot.durationSec,
            fps,
          ),
        });
      }

      const spec = {
        engine: input.engine ?? 'eevee',
        output: outputMode,
        stillFrame: input.stillFrame ?? 1,
        fps,
        width,
        height,
        samples: input.samples ?? (input.engine === 'cycles' ? 16 : outputMode === 'video' ? 4 : 16),
        cameraFrames,
        cast: specCast,
      };
      await writeFile(specPath, JSON.stringify(spec), 'utf8');

      const totalFrames = Math.max(1, cameraFrames.length);
      input.onProgress?.({ doneFrames: 0, totalFrames, stage: 'rendering' });

      const execRes = await execBlenderPython({
        bin,
        driverScript: RENDER_SHOT_PY,
        driverArgs: ['--blend', blendPath, '--spec', specPath, '--out-dir', outDir],
        workDir,
        timeoutMs: RENDER_TIMEOUT_MS,
        onStdoutLine: (line) => {
          const idx = line.indexOf('__REINLAB_PROGRESS__');
          if (idx < 0) return;
          try {
            const p = JSON.parse(line.slice(idx + '__REINLAB_PROGRESS__'.length)) as { done?: number; total?: number };
            if (typeof p.done === 'number' && typeof p.total === 'number') {
              input.onProgress?.({ doneFrames: p.done, totalFrames: Math.max(1, p.total), stage: 'rendering' });
            }
          } catch { /* ignore */ }
        },
      });

      if (execRes.timedOut) {
        throw new ApiFailure('BLENDER_RENDER_TIMEOUT', 504, `Blender 镜头渲染超过 ${Math.round(RENDER_TIMEOUT_MS / 1000)} 秒超时，已终止。`);
      }
      const parsed = parseResultJson(execRes.stdout);
      if (execRes.exitCode !== 0 || !parsed || parsed.ok !== true) {
        const msg =
          typeof parsed?.message === 'string'
            ? parsed.message
            : `Blender 渲染失败（退出码 ${execRes.exitCode}）：${(execRes.stderr || execRes.stdout).slice(-300)}`;
        throw new ApiFailure('BLENDER_RENDER_FAILED', 500, msg);
      }

      const engine = typeof parsed.engine === 'string' ? parsed.engine : 'BLENDER_EEVEE';
      if (outputMode === 'still') {
        const stillBytes = new Uint8Array(await readFile(join(outDir, 'still.jpg')));
        return { output: 'still' as const, engine, stillBytes };
      }

      // FFmpeg 将帧序列编码为兼容 Seedance 的 H.264/yuv420p MP4
      input.onProgress?.({ doneFrames: totalFrames, totalFrames, stage: 'encoding' });
      const mp4Path = join(outDir, 'previz.mp4');
      const framesPattern = join(outDir, 'frames', 'f_%04d.jpg');
      const ffmpegBin = resolveFfmpegBin(deps.ffmpegPath);
      await execFileAsync(
        ffmpegBin,
        [
          '-y',
          '-framerate',
          String(fps),
          '-i',
          framesPattern,
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '21',
          '-pix_fmt',
          'yuv420p',
          '-movflags',
          '+faststart',
          mp4Path,
        ],
        { timeout: 60_000, maxBuffer: 10 * 1024 * 1024 },
      );

      const [mp4Bytes, posterBytes] = await Promise.all([
        readFile(mp4Path),
        readFile(join(outDir, 'frames', 'f_0001.jpg')),
      ]);
      if (mp4Bytes.byteLength > MAX_RENDER_MP4_BYTES) {
        throw new ApiFailure('BLENDER_MP4_TOO_LARGE', 422, `渲染预演视频超过 64 MiB 上限。`);
      }
      return {
        output: 'video' as const,
        engine,
        mp4Bytes: new Uint8Array(mp4Bytes),
        posterBytes: new Uint8Array(posterBytes),
      };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  // 3) 短事务保存产物并写入 shot.preview（单帧模式不覆盖视频预演）
  return deps.db.withAccount(input.account, async (client) => {
    if (rendered.output === 'still') {
      const file = await saveImage(client, {
        account: input.account,
        dossier: input.dossier,
        bytes: rendered.stillBytes,
        mime: 'image/jpeg',
        width,
        height,
      });
      return {
        shotId: frozen.shot.id,
        shotN: frozen.shot.n,
        engine: rendered.engine,
        output: 'still',
        stillUrl: file.url,
        costCny: 0,
      };
    }

    const [videoFile, posterFile] = await Promise.all([
      saveImage(client, {
        account: input.account,
        dossier: input.dossier,
        bytes: rendered.mp4Bytes,
        mime: 'video/mp4',
        width,
        height,
      }),
      saveImage(client, {
        account: input.account,
        dossier: input.dossier,
        bytes: rendered.posterBytes,
        mime: 'image/jpeg',
        width,
        height,
      }),
    ]);

    const state = await loadWorld(client, input.account, input.dossier, { lock: true });
    const shots = (state.document.shots ?? []) as Shot[];
    const shot = shots.find((s) => s.id === input.shotId);
    if (!shot) throw new ApiFailure('SHOT_NOT_FOUND', 404, '渲染期间镜头已被删除。');
    const latestPlace = state.document.entities.find((e) => e.id === shot.placeId && e.kind === 'place');
    const latestSceneVer = latestPlace?.place?.blenderScene?.version ?? 0;
    const sameInputs =
      latestSceneVer === frozen.sceneVersion &&
      shot.durationSec === frozen.shot.durationSec &&
      (shot.preview?.previewId ?? null) === frozen.prevPreviewId &&
      JSON.stringify(shot.camera) === JSON.stringify(frozen.shot.camera) &&
      JSON.stringify(shot.cast) === JSON.stringify(frozen.shot.cast);
    if (!sameInputs) {
      throw new ApiFailure('BLENDER_RENDER_STALE', 409, '渲染期间镜头机位、人物或场景已被修改，本次过期结果未覆盖新编辑。');
    }
    const preview = {
      previewId: `pv_${videoFile.fileId.slice(0, 12)}`,
      url: videoFile.url,
      posterUrl: posterFile.url,
      at: new Date().toISOString(),
      mime: 'video/mp4',
    };
    shot.preview = preview;
    const revision = state.revision + 1;
    await client.query(
      'update creative_world set revision=$3, document=$4::jsonb, updated_at=now() where account_id=$1 and dossier_id=$2',
      [input.account, input.dossier, revision, JSON.stringify(state.document)],
    );
    const sceneShots = shots
      .filter((s) => s.workId === shot.workId && s.sceneId === shot.sceneId)
      .sort((a, b) => a.n - b.n);
    await appendEvents(client, { account: input.account, dossier: input.dossier }, [
      { type: 'creative.shot', data: { workId: shot.workId, sceneId: shot.sceneId, shots: sceneShots } },
    ]);

    return {
      shotId: shot.id,
      shotN: shot.n,
      engine: rendered.engine,
      output: 'video',
      preview,
      costCny: 0,
    };
  });
}

/** 整场异步批量渲染（202 + jobId/statusUrl）：混合场自动把无 Blender 原件的镜标为 needsWebGL。 */
export async function startSceneBlenderRenderJob(
  deps: BlenderRenderDeps,
  input: {
    account: string;
    dossier: string;
    workId: string;
    sceneId: string;
    shotIds?: string[];
    force?: boolean;
    engine?: 'eevee' | 'cycles';
  },
): Promise<{ jobId: string; statusUrl: string; job: SceneBlenderJob }> {
  const world = await deps.db.withAccount(input.account, (client) => loadWorld(client, input.account, input.dossier));
  const allShots = ((world.document.shots ?? []) as Shot[])
    .filter((s) => s.workId === input.workId && s.sceneId === input.sceneId)
    .sort((a, b) => a.n - b.n);
  const selected = input.shotIds?.length ? allShots.filter((s) => input.shotIds!.includes(s.id)) : allShots;
  if (!selected.length) throw new ApiFailure('SHOTS_EMPTY', 404, '这一场还没有可渲染的镜头。');

  const placeHasBlender = new Set(
    world.document.entities
      .filter((e) => e.kind === 'place' && Boolean(e.place?.blenderScene))
      .map((e) => e.id),
  );

  const items: SceneBlenderJobItem[] = selected.map((s) => {
    if (!placeHasBlender.has(s.placeId)) {
      return { shotId: s.id, shotN: s.n, status: 'needsWebGL', reason: '该地点无 Blender 原件，请走网页白模录预演。' };
    }
    if (!input.force && s.preview?.url) {
      return { shotId: s.id, shotN: s.n, status: 'skipped', preview: s.preview, reason: '已有预演片段' };
    }
    return { shotId: s.id, shotN: s.n, status: 'pending' };
  });

  const jobId = randomUUID();
  const now = new Date().toISOString();
  const job: SceneBlenderJob = {
    jobId,
    account: input.account,
    dossier: input.dossier,
    workId: input.workId,
    sceneId: input.sceneId,
    state: items.some((x) => x.status === 'pending') ? 'running' : 'completed',
    createdAt: now,
    updatedAt: now,
    items,
  };
  SCENE_JOBS.set(jobId, job);

  // 后台串行渲染所有 pending 镜头，单镜失败不中断其他镜头
  if (job.state === 'running') {
    void (async () => {
      for (const item of job.items) {
        if (item.status !== 'pending') continue;
        item.status = 'running';
        item.stage = 'rendering';
        item.doneFrames = 0;
        job.updatedAt = new Date().toISOString();
        try {
          const res = await renderShotWithBlender(deps, {
            account: input.account,
            dossier: input.dossier,
            shotId: item.shotId,
            ...(input.engine ? { engine: input.engine } : {}),
            output: 'video',
            force: input.force,
            onProgress: (p) => {
              item.stage = p.stage;
              item.doneFrames = p.doneFrames;
              item.totalFrames = p.totalFrames;
              job.updatedAt = new Date().toISOString();
            },
          });
          item.status = 'rendered';
          if (res.preview) item.preview = res.preview;
        } catch (err) {
          item.status = 'failed';
          item.reason = String((err as Error)?.message ?? err).slice(0, 200);
        }
        job.updatedAt = new Date().toISOString();
      }
      job.state = 'completed';
      job.updatedAt = new Date().toISOString();
    })();
  }

  return {
    jobId,
    statusUrl: `/v1/creative/worlds/${input.dossier}/blender/jobs/${jobId}`,
    job,
  };
}

export type ShotContactSheetResult = {
  shotId: string;
  shotN: number;
  fileId: string;
  url: string;
  base64: string;
  mime: 'image/jpeg';
  width: number;
  height: number;
  warnings: string[];
};

/**
 * 零费快速三帧自检条（0% 起帧 / 50% 中段 / 100% 落帧）：
 * 与正式 renderShotWithBlender 完全同源（同步识别 Kimodo ownsRootMotion 与公共库运镜，绝不“自检与预演两张皮”），
 * 单次 Blender 进程仅渲 3 帧 640×360 EEVEE（~3 秒），横向拼成 1920×388 标注图落盘。
 */
export async function renderShotContactSheet(
  deps: BlenderRenderDeps,
  input: {
    account: string;
    dossier: string;
    shotId: string;
  },
): Promise<ShotContactSheetResult> {
  const { bin, status } = await probeBlender();
  if (!bin || !status.available || !status.canRender) {
    throw new ApiFailure('BLENDER_UNAVAILABLE', 503, status.reason || '本机未配置可用的 Blender 渲染环境。');
  }

  const frozen = await deps.db.withAccount(input.account, async (client) => {
    const state = await loadWorld(client, input.account, input.dossier);
    const shots = (state.document.shots ?? []) as Shot[];
    const shot = shots.find((s) => s.id === input.shotId);
    if (!shot) throw new ApiFailure('SHOT_NOT_FOUND', 404, '镜头不存在。');
    const place = state.document.entities.find((e) => e.id === shot.placeId && e.kind === 'place');
    const bs = place?.place?.blenderScene ?? null;
    if (!place || !bs) {
      throw new ApiFailure('BLENDER_SCENE_NOT_FOUND', 409, '该镜头所在地点还没有 Blender 3D 场景。');
    }
    const blendFile = await readImage(client, { account: input.account, fileId: bs.blendFileId });
    const warnings: string[] = [];
    let vaultCamKeys: VaultCamKeyLike[] | null = null;
    if (shot.camera.vaultCameraId && deps.vaultRoot) {
      const camAsset = await getVaultAsset(client, { account: input.account, id: shot.camera.vaultCameraId }).catch(() => null);
      if (camAsset && camAsset.content.type === 'camera' && Array.isArray(camAsset.content.keys)) {
        vaultCamKeys = camAsset.content.keys as VaultCamKeyLike[];
        if (shot.camera.followEntityId) {
          warnings.push(`当前镜头仍绑定公共库运镜「${camAsset.name}」，会与跟随模式叠加；若只要跟随请将 camera.vaultCameraId 设为 "" 或 null。`);
        }
      }
    }
    const castEntries: {
      entityId: string;
      name: string;
      heightM: number;
      color: [number, number, number];
      at: V3;
      to: V3 | null;
      waypoints: WaypointInput[] | null;
      facing: number;
      pose: 'stand' | 'sit' | 'walk';
      ownsRootMotion: boolean;
      kimodoGlbSrc?: string;
    }[] = [];
    for (let idx = 0; idx < shot.cast.length; idx += 1) {
      const member = shot.cast[idx]!;
      const person = state.document.entities.find((e) => e.id === member.entityId);
      const heightM = person?.person?.body?.heightM ?? 1.68;
      const rgb = fallbackClothColor(member.entityId, idx);
      let ownsRootMotion = false;
      let kimodoGlbSrc: string | undefined;
      if (member.motionVaultId && deps.vaultRoot) {
        const mAsset = await getVaultAsset(client, { account: input.account, id: member.motionVaultId }).catch(() => null);
        if (mAsset && mAsset.content.type === 'motion' && mAsset.content.motion.engine === 'kimodo') {
          ownsRootMotion = true;
          kimodoGlbSrc = join(assetDirOf(deps.vaultRoot, input.account, mAsset.id), mAsset.content.motion.entryPath);
          if (member.waypoints?.length || member.to) {
            warnings.push(`人物「${person?.name ?? member.entityId}」仍绑定 Kimodo 动作「${mAsset.name}」（自带根位移，会忽略 waypoints/to）；若需沿多拐点长距离行走，请在 save_stage 里把该人物 motionVaultId 设为 "" 或 null。`);
          }
        }
      }
      castEntries.push({
        entityId: member.entityId,
        name: person?.name ?? `Actor_${idx + 1}`,
        heightM,
        color: [rgb[0] / 255, rgb[1] / 255, rgb[2] / 255] as [number, number, number],
        at: member.at,
        to: member.to ?? null,
        waypoints: member.waypoints ?? null,
        facing: member.facing,
        pose: member.pose ?? 'stand',
        ownsRootMotion,
        ...(kimodoGlbSrc ? { kimodoGlbSrc } : {}),
      });
    }
    return {
      shot,
      blendBytes: new Uint8Array(blendFile.bytes),
      vaultCamKeys,
      castEntries,
      stageObstacles: (bs.stageMeta?.obstacles ?? null) as StageObstacle[] | null,
      stageNavGrid: (bs.stageMeta?.navGrid ?? null) as StageNavGrid | null,
      warnings,
    };
  });

  const W = 640;
  const H = 360;
  const pick3 = <T>(arr: T[]): T[] => {
    if (arr.length <= 3) return arr;
    return [arr[0]!, arr[Math.floor((arr.length - 1) / 2)]!, arr[arr.length - 1]!];
  };

  const sheetBuf = await enqueueBlenderJob(async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'reinlab-blender-sheet-'));
    try {
      const blendPath = join(workDir, 'scene.blend');
      const specPath = join(workDir, 'spec.json');
      const outDir = join(workDir, 'out');
      await writeFile(blendPath, frozen.blendBytes);

      const followEntry = frozen.shot.camera.followEntityId
        ? frozen.castEntries.find((c) => c.entityId === frozen.shot.camera.followEntityId) ?? null
        : null;
      const fullCam = sampleShotCameraFrames(
        frozen.shot.camera,
        frozen.shot.durationSec,
        frozen.vaultCamKeys,
        16,
        W / H,
        followEntry,
        frozen.stageObstacles,
        frozen.stageNavGrid,
      );
      const cameraFrames = pick3(fullCam);
      const specCast = [];
      for (let i = 0; i < frozen.castEntries.length; i += 1) {
        const c = frozen.castEntries[i]!;
        let motion: Record<string, unknown> = { kind: 'mannequin' };
        if (c.kimodoGlbSrc) {
          const localGlb = join(workDir, `kimodo_${i}.glb`);
          try {
            await copyFile(c.kimodoGlbSrc, localGlb);
            motion = { kind: 'kimodo', glbPath: localGlb };
          } catch {
            motion = { kind: 'mannequin' };
          }
        }
        const fullDoll = sampleDollFrames(
          { at: c.at, to: c.to, waypoints: c.waypoints, facing: c.facing, ownsRootMotion: c.ownsRootMotion },
          frozen.shot.durationSec,
          16,
        );
        specCast.push({
          name: c.name,
          heightM: c.heightM,
          color: c.color,
          pose: c.pose,
          motion,
          frames: pick3(fullDoll),
        });
      }

      await writeFile(
        specPath,
        JSON.stringify({
          engine: 'eevee',
          output: 'video',
          stillFrame: 1,
          fps: 16,
          width: W,
          height: H,
          samples: 4,
          cameraFrames,
          cast: specCast,
        }),
        'utf8',
      );

      const execRes = await execBlenderPython({
        bin,
        driverScript: RENDER_SHOT_PY,
        driverArgs: ['--blend', blendPath, '--spec', specPath, '--out-dir', outDir],
        workDir,
        timeoutMs: 90_000,
      });
      const parsed = parseResultJson(execRes.stdout);
      if (execRes.timedOut || execRes.exitCode !== 0 || !parsed || parsed.ok !== true) {
        const msg =
          typeof parsed?.message === 'string'
            ? parsed.message
            : `三帧自检渲染失败：${(execRes.stderr || execRes.stdout).slice(-240)}`;
        throw new ApiFailure('BLENDER_RENDER_FAILED', 500, msg);
      }

      const frames: Buffer[] = [];
      for (let i = 1; i <= cameraFrames.length; i += 1) {
        frames.push(await readFile(join(outDir, 'frames', `f_${String(i).padStart(4, '0')}.jpg`)));
      }
      const labels = ['0% 起帧', '50% 中段', '100% 落帧'];
      const HEADER = 28;
      const totalW = W * frames.length;
      const totalH = H + HEADER;
      let svg = `<svg width="${totalW}" height="${totalH}" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="#0f141a"/>`;
      const comps: OverlayOptions[] = [];
      for (let i = 0; i < frames.length; i += 1) {
        const x = i * W;
        svg += `<text x="${x + 12}" y="19" fill="#f8fafc" font-family="PingFang SC, Helvetica, sans-serif" font-size="14" font-weight="600">镜 ${frozen.shot.n} · ${labels[i] ?? `帧 ${i + 1}`}</text>`;
        comps.push({ input: frames[i]!, left: x, top: HEADER });
      }
      svg += '</svg>';
      return sharp(Buffer.from(svg)).composite(comps).jpeg({ quality: 86 }).toBuffer();
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  const outW = W * 3;
  const outH = H + 28;
  const saved = await deps.db.withAccount(input.account, (client) =>
    saveImage(client, {
      account: input.account,
      dossier: input.dossier,
      bytes: new Uint8Array(sheetBuf),
      mime: 'image/jpeg',
      width: outW,
      height: outH,
    }),
  );
  return {
    shotId: frozen.shot.id,
    shotN: frozen.shot.n,
    fileId: saved.fileId,
    url: saved.url,
    base64: sheetBuf.toString('base64'),
    mime: 'image/jpeg',
    width: outW,
    height: outH,
    warnings: frozen.warnings,
  };
}
