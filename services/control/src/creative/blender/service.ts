/**
 * PRD 51 §1 & §4：地点的 Blender 场景发布服务（短事务校验 → 无锁无头建景 → 短事务原子换指针）。
 * 构建期间绝不持有 world 行锁；版本冲突回 409；任何失败保留上一版原件与代理。
 */

import type { BlenderSceneMeta, CreativeOp, Shot, V3, WaypointInput } from '@reinlab/contracts';
import type { Database } from '../../db/database';
import { ApiFailure } from '../../api/errors';
import { readImage, saveImage } from '../image/store';
import { applyBatch, loadWorld } from '../service';
import { sanitizeCastPath } from '../stage-nav';
import { DEFAULT_PREVIEW_MAX_BYTES, runBlenderBuild, type BlenderLookdevPreset, type ResolvedSpaceType, type RunBlenderBuildInput, type RunBlenderBuildResult } from './runner';

export type BlenderBuildDeps = {
  db: Database;
  /** 可选注入执行器（单测用；生产默认走本机无头 Blender）。 */
  runBuild?: (input: RunBlenderBuildInput) => Promise<RunBlenderBuildResult>;
};

export function decorateBlenderScene(dossier: string, placeId: string, scene: BlenderSceneMeta): BlenderSceneMeta {
  return {
    ...scene,
    previewGlbUrl: `/v1/creative/assets/files/${scene.previewGlbFileId}`,
    checkUrl: `/v1/creative/assets/files/${scene.checkFileId}`,
    blendDownloadUrl: `/v1/creative/worlds/${dossier}/places/${placeId}/blender/download`,
  };
}

export async function buildPlaceBlenderScene(
  deps: BlenderBuildDeps,
  input: {
    account: string;
    dossier: string;
    placeId: string;
    mode: 'create' | 'edit';
    expectedVersion: number;
    script: string;
    previewMaxBytes?: number;
    lookdev?: BlenderLookdevPreset;
    spaceType?: ResolvedSpaceType;
  },
): Promise<{ revision: number; blenderScene: BlenderSceneMeta; checkUrl: string; costCny: 0 }> {
  const { db } = deps;
  const previewMaxBytes = input.previewMaxBytes ?? DEFAULT_PREVIEW_MAX_BYTES;

  // 1) 短事务预检地点存在性与版本号，并读出 edit 模式的上一版 .blend
  const precheck = await db.withAccount(input.account, async (client) => {
    const state = await loadWorld(client, input.account, input.dossier);
    const place = state.document.entities.find((e) => e.id === input.placeId && e.kind === 'place');
    if (!place || !place.place) {
      throw new ApiFailure('PLACE_NOT_FOUND', 404, '这个地点不存在，无法构建 Blender 场景。');
    }
    const current = place.place.blenderScene ?? null;
    const curVer = current?.version ?? 0;
    // create 只允许从零建景；已有场景必须 edit（即使调用方把 expectedVersion 写成当前版本也不能覆盖）。
    if (input.mode === 'create' && (curVer > 0 || input.expectedVersion !== 0)) {
      throw new ApiFailure(
        'BLENDER_VERSION_CONFLICT',
        409,
        curVer > 0
          ? `该地点已有 Blender 场景（v${curVer}），改景请使用 edit 模式并传入 expectedVersion=${curVer}。`
          : 'create 只能从版本 0 开始建景。',
      );
    }
    if (input.expectedVersion !== curVer) {
      throw new ApiFailure('BLENDER_VERSION_CONFLICT', 409, `Blender 场景版本已变更（期望 v${input.expectedVersion}，当前 v${curVer}）。`);
    }
    if (input.mode === 'edit' && !current) {
      throw new ApiFailure('BLENDER_SCENE_NOT_FOUND', 409, '该地点还没有 Blender 场景，请先用 create 模式建景。');
    }
    let baseBlendBytes: Uint8Array | null = null;
    if (input.mode === 'edit' && current) {
      const baseFile = await readImage(client, { account: input.account, fileId: current.blendFileId });
      baseBlendBytes = new Uint8Array(baseFile.bytes);
    }
    return { curVer, placeName: place.name, baseBlendBytes };
  });

  // 2) 无锁执行无头 Blender 建景 + 双轨导出
  const executor = deps.runBuild ?? runBlenderBuild;
  const built = await executor({
    mode: input.mode,
    script: input.script,
    baseBlendBytes: precheck.baseBlendBytes,
    previewMaxBytes,
    ...(input.lookdev ? { lookdev: input.lookdev } : {}),
    ...(input.spaceType ? { spaceType: input.spaceType } : {}),
  });

  // 3) 短事务落盘文件 + 再次校验 expectedVersion + 原子替换地点 blenderScene 指针
  const scriptBytes = new Uint8Array(Buffer.from(input.script, 'utf8'));
  return db.withAccount(input.account, async (client) => {
    const state = await loadWorld(client, input.account, input.dossier, { lock: true });
    const place = state.document.entities.find((e) => e.id === input.placeId && e.kind === 'place');
    if (!place || !place.place) {
      throw new ApiFailure('PLACE_NOT_FOUND', 404, '这个地点在建景期间被删掉了。');
    }
    const curVer = place.place.blenderScene?.version ?? 0;
    if (curVer !== input.expectedVersion) {
      throw new ApiFailure('BLENDER_VERSION_CONFLICT', 409, `建景期间该地点已被其他操作更新到 v${curVer}，本次结果未覆盖。`);
    }

    const [blendFile, glbFile, scriptFile, checkFile] = await Promise.all([
      saveImage(client, { account: input.account, dossier: input.dossier, bytes: built.blendBytes, mime: 'application/octet-stream', width: null, height: null }),
      saveImage(client, { account: input.account, dossier: input.dossier, bytes: built.previewGlbBytes, mime: 'model/gltf-binary', width: null, height: null }),
      saveImage(client, { account: input.account, dossier: input.dossier, bytes: scriptBytes, mime: 'text/x-python', width: null, height: null }),
      saveImage(client, { account: input.account, dossier: input.dossier, bytes: built.checkJpgBytes, mime: 'image/jpeg', width: null, height: null }),
    ]);

    const stored: BlenderSceneMeta = {
      blendFileId: blendFile.fileId,
      previewGlbFileId: glbFile.fileId,
      scriptFileId: scriptFile.fileId,
      checkFileId: checkFile.fileId,
      version: curVer + 1,
      baseVersion: input.mode === 'create' ? 0 : curVer,
      updatedAt: new Date().toISOString(),
      sourcePolyCount: built.sourcePolyCount,
      previewPolyCount: built.previewPolyCount,
      bounds: built.bounds,
      ...(built.stageMeta ? { stageMeta: built.stageMeta } : {}),
      previewMaxBytes,
      previewBytes: built.previewBytes,
    };

    const dto = decorateBlenderScene(input.dossier, input.placeId, stored);
    // 走既有 applyBatch：同一事务里写 revision、检查结果、creative_op 与刷新事件；
    // 传入已加锁的 state，避免再次 loadWorld 或释放锁。
    const outcome = await applyBatch(
      client,
      input.account,
      input.dossier,
      {
        ops: [
          {
            op: 'entity.update',
            id: input.placeId,
            patch: { place: { ...place.place, blenderScene: stored } },
          },
        ],
        actor: 'agent',
        note: `Blender 建景：${place.name} v${stored.version}`,
      },
      state,
    );
    return { revision: outcome.revision, blenderScene: dto, checkUrl: dto.checkUrl!, costCny: 0 };
  });
}

export async function importPlaceBlenderScene(
  deps: BlenderBuildDeps,
  input: {
    account: string;
    dossier: string;
    placeId: string;
    blendBytes: Uint8Array;
    filename?: string;
    expectedVersion?: number;
    previewMaxBytes?: number;
    spaceType?: 'auto' | 'indoor' | 'outdoor';
    lookdev?: 'auto' | 'daylight' | 'golden' | 'blue_hour' | 'interior' | 'none';
  },
): Promise<{ revision: number; blenderScene: BlenderSceneMeta; checkUrl: string; costCny: 0 }> {
  const { db } = deps;
  const previewMaxBytes = input.previewMaxBytes ?? DEFAULT_PREVIEW_MAX_BYTES;

  const precheck = await db.withAccount(input.account, async (client) => {
    const state = await loadWorld(client, input.account, input.dossier);
    const place = state.document.entities.find((e) => e.id === input.placeId && e.kind === 'place');
    if (!place || !place.place) {
      throw new ApiFailure('PLACE_NOT_FOUND', 404, '这个地点不存在，无法导入 Blender 工程。');
    }
    const curVer = place.place.blenderScene?.version ?? 0;
    if (typeof input.expectedVersion === 'number' && input.expectedVersion !== curVer) {
      throw new ApiFailure('BLENDER_VERSION_CONFLICT', 409, `Blender 场景版本已变更（期望 v${input.expectedVersion}，当前 v${curVer}）。`);
    }
    return { curVer, placeName: place.name };
  });

  const executor = deps.runBuild ?? runBlenderBuild;
  const built = await executor({
    mode: 'import',
    baseBlendBytes: input.blendBytes,
    previewMaxBytes,
    lookdev: input.lookdev ?? 'none',
    ...(input.spaceType ? { spaceType: input.spaceType } : {}),
  });

  const label = (input.filename || 'external.blend').replace(/[^\w.\-\u4e00-\u9fa5]/g, '_').slice(0, 80);
  const scriptStub = new Uint8Array(Buffer.from(`# Imported external Blender scene: ${label}\n`, 'utf8'));

  return db.withAccount(input.account, async (client) => {
    const state = await loadWorld(client, input.account, input.dossier, { lock: true });
    const place = state.document.entities.find((e) => e.id === input.placeId && e.kind === 'place');
    if (!place || !place.place) {
      throw new ApiFailure('PLACE_NOT_FOUND', 404, '这个地点在导入期间被删掉了。');
    }
    const curVer = place.place.blenderScene?.version ?? 0;
    if (curVer !== precheck.curVer) {
      throw new ApiFailure('BLENDER_VERSION_CONFLICT', 409, `导入期间该地点已被其他操作更新到 v${curVer}，本次结果未覆盖。`);
    }

    const [blendFile, glbFile, scriptFile, checkFile] = await Promise.all([
      saveImage(client, { account: input.account, dossier: input.dossier, bytes: built.blendBytes, mime: 'application/octet-stream', width: null, height: null }),
      saveImage(client, { account: input.account, dossier: input.dossier, bytes: built.previewGlbBytes, mime: 'model/gltf-binary', width: null, height: null }),
      saveImage(client, { account: input.account, dossier: input.dossier, bytes: scriptStub, mime: 'text/x-python', width: null, height: null }),
      saveImage(client, { account: input.account, dossier: input.dossier, bytes: built.checkJpgBytes, mime: 'image/jpeg', width: null, height: null }),
    ]);

    const stored: BlenderSceneMeta = {
      blendFileId: blendFile.fileId,
      previewGlbFileId: glbFile.fileId,
      scriptFileId: scriptFile.fileId,
      checkFileId: checkFile.fileId,
      version: curVer + 1,
      baseVersion: curVer,
      updatedAt: new Date().toISOString(),
      sourcePolyCount: built.sourcePolyCount,
      previewPolyCount: built.previewPolyCount,
      bounds: built.bounds,
      ...(built.stageMeta ? { stageMeta: built.stageMeta } : {}),
      previewMaxBytes,
      previewBytes: built.previewBytes,
    };

    const dto = decorateBlenderScene(input.dossier, input.placeId, stored);
    const outcome = await applyBatch(
      client,
      input.account,
      input.dossier,
      {
        ops: [
          {
            op: 'entity.update',
            id: input.placeId,
            patch: { place: { ...place.place, blenderScene: stored } },
          },
        ],
        actor: 'user',
        note: `导入外部 .blend：${place.name} v${stored.version}（${label}）`,
      },
      state,
    );
    return { revision: outcome.revision, blenderScene: dto, checkUrl: dto.checkUrl!, costCny: 0 };
  });
}

export async function downloadPlaceBlend(
  db: Database,
  input: { account: string; dossier: string; placeId: string },
): Promise<{ bytes: Buffer; filename: string; version: number }> {
  return db.withAccount(input.account, async (client) => {
    const state = await loadWorld(client, input.account, input.dossier);
    const place = state.document.entities.find((e) => e.id === input.placeId && e.kind === 'place');
    const scene = place?.place?.blenderScene;
    if (!place || !scene) {
      throw new ApiFailure('BLENDER_SCENE_NOT_FOUND', 404, '这个地点还没有可下载的 Blender 原件。');
    }
    const file = await readImage(client, { account: input.account, fileId: scene.blendFileId });
    return { bytes: file.bytes, filename: 'scene.blend', version: scene.version };
  });
}

const r2s = (n: number): number => Math.round(n * 100) / 100;

/**
 * 零费等比校准已有 Blender 场景的真实物理比例尺（不重建几何），自动重烘 navGrid / obstacles / preview.glb / check.jpg，
 * 并可选把该地点所有镜头的水平走位与机位坐标按同倍率等比对齐（同时保持人眼机位高度自然）。
 */
export async function rescalePlaceBlenderScene(
  deps: BlenderBuildDeps,
  input: {
    account: string;
    dossier: string;
    placeId: string;
    scaleFactor?: number;
    targetHeightM?: number;
    rescaleShots?: boolean;
    spaceType?: ResolvedSpaceType;
  },
): Promise<{
  revision: number;
  blenderScene: BlenderSceneMeta;
  scaleFactor: number;
  beforeHeightM: number;
  afterHeightM: number;
  rescaledShotCount: number;
  checkUrl: string;
  costCny: 0;
}> {
  const { db } = deps;
  const precheck = await db.withAccount(input.account, async (client) => {
    const state = await loadWorld(client, input.account, input.dossier);
    const place = state.document.entities.find((e) => e.id === input.placeId && e.kind === 'place');
    const current = place?.place?.blenderScene ?? null;
    if (!place || !place.place || !current) {
      throw new ApiFailure('BLENDER_SCENE_NOT_FOUND', 404, '该地点还没有 Blender 3D 场景，无法校准比例尺。');
    }
    const beforeHeightM = Math.max(0.5, (current.bounds.max[1] ?? 4) - (current.bounds.min[1] ?? 0));
    const floorY = current.bounds.min[1] ?? 0;
    const rawK =
      typeof input.scaleFactor === 'number' && Number.isFinite(input.scaleFactor)
        ? input.scaleFactor
        : typeof input.targetHeightM === 'number' && Number.isFinite(input.targetHeightM)
          ? input.targetHeightM / beforeHeightM
          : NaN;
    if (!Number.isFinite(rawK) || rawK < 0.25 || rawK > 4.0) {
      throw new ApiFailure('INVALID_INPUT', 400, '请提供有效的 scaleFactor（0.25–4.0）或 targetHeightM。');
    }
    if (Math.abs(rawK - 1) < 0.02) {
      throw new ApiFailure('INVALID_INPUT', 400, `当前层高已约 ${beforeHeightM.toFixed(2)}m，无需微幅缩放。`);
    }
    const baseFile = await readImage(client, { account: input.account, fileId: current.blendFileId });
    const inferredSpace: ResolvedSpaceType =
      input.spaceType ?? (place.place.level === 'room' || place.place.level === 'floor' ? 'indoor' : 'outdoor');
    return {
      curVer: current.version,
      placeName: place.name,
      previewMaxBytes: current.previewMaxBytes || DEFAULT_PREVIEW_MAX_BYTES,
      baseBlendBytes: new Uint8Array(baseFile.bytes),
      scaleFactor: Math.round(rawK * 1000) / 1000,
      beforeHeightM: r2s(beforeHeightM),
      floorY,
      spaceType: inferredSpace,
    };
  });

  const executor = deps.runBuild ?? runBlenderBuild;
  const built = await executor({
    mode: 'rescale',
    baseBlendBytes: precheck.baseBlendBytes,
    scaleFactor: precheck.scaleFactor,
    previewMaxBytes: precheck.previewMaxBytes,
    lookdev: 'none',
    spaceType: precheck.spaceType,
  });

  const scriptStub = new Uint8Array(
    Buffer.from(`# Rescaled Blender scene by ${precheck.scaleFactor}x (${precheck.beforeHeightM}m -> ${(built.bounds.max[1] - built.bounds.min[1]).toFixed(2)}m)\n`, 'utf8'),
  );

  return db.withAccount(input.account, async (client) => {
    const state = await loadWorld(client, input.account, input.dossier, { lock: true });
    const place = state.document.entities.find((e) => e.id === input.placeId && e.kind === 'place');
    if (!place || !place.place) {
      throw new ApiFailure('PLACE_NOT_FOUND', 404, '这个地点在校准比例尺期间被删掉了。');
    }
    const curVer = place.place.blenderScene?.version ?? 0;
    if (curVer !== precheck.curVer) {
      throw new ApiFailure('BLENDER_VERSION_CONFLICT', 409, `校准期间该地点已被其他操作更新到 v${curVer}，本次结果未覆盖。`);
    }

    const [blendFile, glbFile, scriptFile, checkFile] = await Promise.all([
      saveImage(client, { account: input.account, dossier: input.dossier, bytes: built.blendBytes, mime: 'application/octet-stream', width: null, height: null }),
      saveImage(client, { account: input.account, dossier: input.dossier, bytes: built.previewGlbBytes, mime: 'model/gltf-binary', width: null, height: null }),
      saveImage(client, { account: input.account, dossier: input.dossier, bytes: scriptStub, mime: 'text/x-python', width: null, height: null }),
      saveImage(client, { account: input.account, dossier: input.dossier, bytes: built.checkJpgBytes, mime: 'image/jpeg', width: null, height: null }),
    ]);

    const afterHeightM = r2s(Math.max(0.5, (built.bounds.max[1] ?? 4) - (built.bounds.min[1] ?? 0)));
    const stored: BlenderSceneMeta = {
      blendFileId: blendFile.fileId,
      previewGlbFileId: glbFile.fileId,
      scriptFileId: scriptFile.fileId,
      checkFileId: checkFile.fileId,
      version: curVer + 1,
      baseVersion: curVer,
      updatedAt: new Date().toISOString(),
      sourcePolyCount: built.sourcePolyCount,
      previewPolyCount: built.previewPolyCount,
      bounds: built.bounds,
      ...(built.stageMeta ? { stageMeta: built.stageMeta } : {}),
      previewMaxBytes: precheck.previewMaxBytes,
      previewBytes: built.previewBytes,
    };

    const k = precheck.scaleFactor;
    const fy = precheck.floorY;
    const scaleGround = (p: V3): V3 => [r2s(p[0] * k), r2s(p[1]), r2s(p[2] * k)];
    const scaleLook = (p: V3): V3 => [r2s(p[0] * k), r2s(fy + (p[1] - fy) * k), r2s(p[2] * k)];
    // 人眼高度机位（<= 2.2m）保持自然人眼高度，高机位/俯拍才按比例升
    const scaleCamPt = (p: V3): V3 => [
      r2s(p[0] * k),
      p[1] <= fy + 2.25 ? r2s(p[1]) : r2s(fy + (p[1] - fy) * k),
      r2s(p[2] * k),
    ];

    const ops: CreativeOp[] = [
      {
        op: 'entity.update',
        id: input.placeId,
        patch: {
          place: {
            ...place.place,
            ...(place.place.room ? { room: { ...place.place.room, height: r2s(Math.max(place.place.room.height, afterHeightM)) } } : {}),
            blenderScene: stored,
          },
        },
      },
    ];

    let rescaledShotCount = 0;
    if (input.rescaleShots !== false) {
      const placeShots = ((state.document.shots ?? []) as Shot[]).filter((s) => s.placeId === input.placeId);
      for (const shot of placeShots) {
        const nextCast = shot.cast.map((m) => {
          const scaledWps: WaypointInput[] | null | undefined = m.waypoints
            ? m.waypoints.map((wp) =>
                Array.isArray(wp)
                  ? scaleGround(wp)
                  : {
                      ...wp,
                      at: scaleGround(wp.at),
                      ...(wp.lookAt ? { lookAt: scaleLook(wp.lookAt) } : {}),
                    },
              )
            : m.waypoints;
          const scaledAt = scaleGround(m.at);
          const scaledTo = m.to ? scaleGround(m.to) : null;
          if (stored.stageMeta?.navGrid) {
            const clean = sanitizeCastPath({
              at: scaledAt,
              waypoints: scaledWps ?? null,
              to: scaledTo,
              stageMeta: stored.stageMeta,
              bounds: stored.bounds,
            });
            return {
              ...m,
              at: clean.at,
              to: clean.to,
              ...(clean.waypoints !== undefined ? { waypoints: clean.waypoints } : {}),
            };
          }
          return {
            ...m,
            at: scaledAt,
            ...(scaledTo ? { to: scaledTo } : {}),
            ...(scaledWps !== undefined ? { waypoints: scaledWps } : {}),
          };
        });
        const nextCam: Shot['camera'] = {
          ...shot.camera,
          eye: scaleCamPt(shot.camera.eye),
          target: scaleCamPt(shot.camera.target),
          ...(shot.camera.end
            ? {
                end: {
                  eye: scaleCamPt(shot.camera.end.eye),
                  target: scaleCamPt(shot.camera.end.target),
                },
              }
            : {}),
        };
        ops.push({ op: 'shot.update', id: shot.id, patch: { cast: nextCast, camera: nextCam } });
        rescaledShotCount += 1;
      }
    }

    const dto = decorateBlenderScene(input.dossier, input.placeId, stored);
    const outcome = await applyBatch(
      client,
      input.account,
      input.dossier,
      {
        ops,
        actor: 'agent',
        note: `校准场景比例尺：${place.name} ×${k}（${precheck.beforeHeightM}m → ${afterHeightM}m，同步校准 ${rescaledShotCount} 镜）`,
      },
      state,
    );
    return {
      revision: outcome.revision,
      blenderScene: dto,
      scaleFactor: k,
      beforeHeightM: precheck.beforeHeightM,
      afterHeightM,
      rescaledShotCount,
      checkUrl: dto.checkUrl!,
      costCny: 0,
    };
  });
}
