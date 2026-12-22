/**
 * PRD 49：解语花补齐 04 公共素材与出图/出片全工具。
 *
 * 零费 / 本机工具直接执行；花钱工具统一交给 autonomy.paidGate：
 * 模式 B 出 pending 确认卡，模式 A（¥5 托管）额度内自动执行，
 * 确认卡的 approve 与模式 A 自动放行走同一套 executePaidTool。
 */

import { randomUUID } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { mkdir, rename as renameFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type pg from 'pg';
import sharp from 'sharp';
import type { BoardRef, CreativeCny, CreativeDirectorCommandEvent, NextStepAction, VaultAsset, VaultType, WorldSaveReceipt } from '@reinlab/contracts';
import { ApiFailure } from '../api/errors';
import type { Database } from '../db/database';
import { paidGate, type PaidGateSpec, type ProgressReporter } from './autonomy';
import { appendEvents } from './events';
import type { ImageProvider } from './image/provider';
import { imagePriceOf } from './image/ark';
import { downloadVideo, folderOf, LoginRequiredError, type DownloadDeps, type DownloadResult } from './download';
import { createVaultRef, getVaultAsset, lockVaultRow, vaultRowsForMirror, type VaultRow } from './vault/assets';
import { assertKimodoContent, createVaultAsset } from './vault/assets';
import { assetDirOf, mirrorAsset, vaultFileUrl, writeAssetFiles, writeVersionedAssetFiles } from './vault/files';
import { importPolyHaven, searchLocal, searchWeb, type PolyHavenDeps } from './vault/search';
import { createDecomposition, estimateDecompositionV2, readDecomposition, startDecomposition, type DecomposeDeps } from './vault/decompose';
import { KIMODO_SKELETONS, kimodoMotionOf, kimodoUnavailableMessage, randomSeed, validateKimodoPlan, type KimodoRunner } from './vault/kimodo';
import { visionChat, type VisionConfig, type VisionPart } from './breakdown-vlm';
import { readImage, saveImage } from './image/store';
import type { VideoDeps } from './video/pipeline';
import { applyBatch, loadWorld } from './service';
import { startAssetVersion, runAssetVersion, readAsset } from './asset-service';
import { cutScene, runTake, selectTake, startTake } from './takes';
import {
  buildPlaceBlenderScene,
  extractBlendStageMeta,
  generatePlaceBlenderScene,
  renderShotContactSheet,
  renderShotWithBlender,
  rescalePlaceBlenderScene,
  type BlenderModelPreset,
} from './blender';
import { planWalkablePath, retargetVaultCamera, summarizeCameraGrammar } from './stage-nav';
import { getScoutJob, startScoutWebJob } from './scout';
import {
  applyPlaceScoutDelegation,
  listCreativeSwarmDelegations,
  startCreativeCustomResearchSwarm,
  startCreativePlaceScoutSwarm,
  type PlaceSpaceType,
} from './swarm-bridge';
import type { Shot, StageMeta, V3 } from '@reinlab/contracts';
import type { Mesh2MotionDeps } from './vault/mesh2motion';

export type CompanionVaultDeps = {
  root: string;
  mirrorRoot: string;
  mesh2motion?: Mesh2MotionDeps;
  /** download_video（~/ReinLab素材/）。 */
  download?: DownloadDeps;
  /** 测试可注入，不真的调 yt-dlp。 */
  downloadFn?: typeof downloadVideo;
  /** 视觉模型（V2 拆解 / 峰值费率）。 */
  vision?: VisionConfig | null;
  polyhaven?: PolyHavenDeps;
  /** 出图平台（立绘 / 三视图）。 */
  imageProvider?: ImageProvider | null;
  /** 出片平台（Seedance + TOS + ffmpeg）。 */
  video?: VideoDeps;
  /** 本机 Kimodo runner。 */
  kimodoRunner?: KimodoRunner;
  /** 设置页模型与动态 Magpie 网关依赖（供 Blender 自动建景选模型）。 */
  settings?: import('../settings/service').SettingsDeps | null;
  /** Swarm v2 通用群研底座依赖（供解语花派发 creative.place_scout 并回写 Evidence Pack）。 */
  swarm?: import('../swarm/service').SwarmService;
  swarmDriver?: import('../swarm/driver').SwarmDriver;
};

export type CompanionToolContext = {
  client: pg.PoolClient;
  db?: Database;
  account: string;
  dossier: string;
  runId: string;
  context: {
    workId?: string | null;
    sceneId?: string | null;
    placeId?: string | null;
    shotId?: string | null;
    entityId?: string | null;
    assetId?: string | null;
    autonomyMode?: 'ask' | 'auto';
  };
  vault: CompanionVaultDeps;
  /** 50：长耗时花钱工具透出实时阶段进度给审批卡。 */
  onProgress?: ProgressReporter;
};

export type CompanionToolResult = {
  ok?: boolean;
  text: string;
  refs: BoardRef[];
  step?: string;
  worldSave?: WorldSaveReceipt;
  nextStep?: NextStepAction;
  image?: { mime: string; base64: string };
};

const ZERO_FEE = new Set([
  'vault_browse',
  'vault_import_model',
  'vault_pull_video',
  'vault_quote_and_bind',
  'kimodo_synthesize',
  'blender_build_scene',
  'blender_rescale_scene',
  'blender_render_preview',
  'scout_real_location',
  'swarm_custom_research',
  'inspect_place_refs',
  'read_stage_space',
  'retarget_reference_shot',
  'preview_shot_frames',
  'record_scene_previews',
  'cut_scene',
]);
const PAID = new Set(['vault_decompose_video', 'generate_portrait', 'generate_concept_preview', 'vault_turnaround', 'generate_take']);

export const isCompanionVaultTool = (name: string): boolean => ZERO_FEE.has(name) || PAID.has(name);

const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const uid = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

const refOf = (asset: { id: string; name: string; type: string }): string => `${asset.name}（${asset.type} · vaultId=${asset.id}）`;

const mirrorById = async (deps: CompanionVaultDeps, client: pg.PoolClient, account: string, id: string): Promise<void> => {
  const row = await vaultRowsForMirror(client, account, id);
  if (!row) return;
  await mirrorAsset({
    mirrorRoot: deps.mirrorRoot,
    root: deps.root,
    account,
    id: row.id,
    type: row.type,
    name: row.name,
    files: (row.files ?? []).map((file) => ({ ...file, url: vaultFileUrl(row.id, file.path) })),
    meta: {
      id: row.id,
      type: row.type,
      name: row.name,
      tags: row.tags,
      prompt: row.prompt,
      content: row.payload,
      source: row.source,
      sourceKey: row.source_key,
      status: row.status,
      updatedAt: row.updated_at,
    },
  });
};

const personOf = async (
  client: pg.PoolClient,
  account: string,
  dossier: string,
  name: string,
): Promise<{ id: string; name: string; look: string }> => {
  const world = await loadWorld(client, account, dossier);
  const found = world.document.entities.find((item) => item.kind === 'person' && item.name === name);
  if (!found) throw new ApiFailure('ENTITY_NOT_FOUND', 404, `世界观里没有叫「${name}」的人物。`);
  return { id: found.id, name: found.name, look: String(found.person?.look ?? '') };
};

const shotsOfDocument = (document: { shots?: unknown[] }): Shot[] => (document.shots ?? []) as Shot[];

const parseShotNumber = (raw: string): number | null => {
  const m = /^(?:(?:第\s*)?(?:镜\s*)?0*(\d+)(?:\s*镜)?|shot\s*#?\s*0*(\d+))$/i.exec(raw.trim());
  if (!m) return null;
  const n = Number(m[1] ?? m[2]);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

/**
 * 解析镜头：优先精确 shotId（UUID），其次支持「镜 1 / 第 1 镜 / 01 / 1 / shot 1」按当前场或全档案唯一序号匹配。
 * explicitScope 表示调用方显式指定了 workId/sceneId；只来自画布 context 的软范围不会误拒显式 UUID。
 */
const findShot = (
  document: { shots?: unknown[] },
  rawShot: string,
  scope: { workId?: string; sceneId?: string; explicitScope?: boolean },
): Shot => {
  const all = shotsOfDocument(document);
  const exact = all.find((item) => item.id === rawShot);
  if (exact) {
    if (scope.explicitScope && scope.workId && exact.workId !== scope.workId)
      throw new ApiFailure('SHOT_NOT_FOUND', 404, '这一镜不属于指定作品。');
    if (scope.explicitScope && scope.sceneId && exact.sceneId !== scope.sceneId)
      throw new ApiFailure('SHOT_NOT_FOUND', 404, '这一镜不属于指定场景。');
    return exact;
  }
  const num = parseShotNumber(rawShot);
  if (num !== null) {
    const scoped = all.filter(
      (item) =>
        item.n === num &&
        (!scope.workId || item.workId === scope.workId) &&
        (!scope.sceneId || item.sceneId === scope.sceneId),
    );
    if (scoped.length === 1) return scoped[0]!;
    const global = scoped.length > 1 ? scoped : all.filter((item) => item.n === num);
    if (global.length === 1) return global[0]!;
    if (global.length > 1)
      throw new ApiFailure(
        'SHOT_AMBIGUOUS',
        422,
        `档案里有 ${global.length} 场都有第 ${num} 镜，请指定 shotId：${global.map((item) => item.id).join(' / ')}。`,
      );
  }
  const hints = all.slice(0, 6).map((item) => `镜 ${item.n}（shotId=${item.id}）`).join('、');
  throw new ApiFailure(
    'SHOT_NOT_FOUND',
    404,
    hints ? `这个世界观里没有「${rawShot}」。当前已有镜头：${hints}。` : '这个世界观里还没有镜头。',
  );
};

/** 推断本轮要操作的作品与场次：优先入参 → 画布 context → 全档案唯一有镜头的场次。 */
const resolveSceneScope = (
  document: { shots?: unknown[] },
  input: Record<string, unknown>,
  context: CompanionToolContext['context'],
): { workId: string; sceneId: string; shots: Shot[] } => {
  const all = shotsOfDocument(document);
  const workId = str(input.workId) || context.workId || '';
  const sceneId = str(input.sceneId) || context.sceneId || '';
  if (workId && sceneId) {
    const shots = all.filter((s) => s.workId === workId && s.sceneId === sceneId).sort((a, b) => a.n - b.n);
    return { workId, sceneId, shots };
  }
  const byScene = new Map<string, Shot[]>();
  for (const shot of all) {
    if (workId && shot.workId !== workId) continue;
    if (sceneId && shot.sceneId !== sceneId) continue;
    const key = `${shot.workId}|${shot.sceneId}`;
    const list = byScene.get(key) ?? [];
    list.push(shot);
    byScene.set(key, list);
  }
  if (byScene.size === 1) {
    const [[key, shots]] = [...byScene.entries()];
    const [w, s] = key.split('|');
    return { workId: w!, sceneId: s!, shots: shots.sort((a, b) => a.n - b.n) };
  }
  if (byScene.size === 0) throw new ApiFailure('SHOT_NOT_FOUND', 404, '当前还没有可操作的分镜，请先用 save_stage 拆出镜头。');
  throw new ApiFailure('SCENE_AMBIGUOUS', 422, `档案里有 ${byScene.size} 场都有镜头，请指明 workId 和 sceneId（或先在 03 分镜打开那一场）。`);
};

/** 50：支持单镜（shotId）或多镜批量（shotIds[] / allShots:true）。 */
const resolveTargetShots = (
  document: { shots?: unknown[] },
  input: Record<string, unknown>,
  context: CompanionToolContext['context'],
): Shot[] => {
  if (input.allShots === true) {
    const scope = resolveSceneScope(document, input, context);
    if (!scope.shots.length) throw new ApiFailure('SHOT_NOT_FOUND', 404, '这一场还没有镜头。');
    return scope.shots;
  }
  if (Array.isArray(input.shotIds) && input.shotIds.length) {
    const explicitScope = Boolean(str(input.workId) || str(input.sceneId));
    const scope = {
      ...(str(input.workId) || context.workId ? { workId: str(input.workId) || context.workId || undefined } : {}),
      ...(str(input.sceneId) || context.sceneId ? { sceneId: str(input.sceneId) || context.sceneId || undefined } : {}),
      explicitScope,
    };
    const seen = new Set<string>();
    const out: Shot[] = [];
    for (const raw of input.shotIds) {
      const id = str(raw);
      if (!id) continue;
      const shot = findShot(document, id, scope);
      if (!seen.has(shot.id)) {
        seen.add(shot.id);
        out.push(shot);
      }
    }
    if (!out.length) throw new ApiFailure('INVALID_INPUT', 400, 'shotIds 里没有有效的镜头编号。');
    return out.sort((a, b) => a.n - b.n);
  }
  const shotId = str(input.shotId) || context.shotId || '';
  if (!shotId) throw new ApiFailure('INVALID_INPUT', 400, '要指定 shotId / shotIds / allShots（或先在左侧选中一镜）。');
  return [
    findShot(document, shotId, {
      ...(str(input.workId) || context.workId ? { workId: str(input.workId) || context.workId || undefined } : {}),
      ...(str(input.sceneId) || context.sceneId ? { sceneId: str(input.sceneId) || context.sceneId || undefined } : {}),
      explicitScope: Boolean(str(input.workId) || str(input.sceneId)),
    }),
  ];
};

const latestPrim = (
  document: { whiteboxes?: unknown[] },
  placeId: string,
  primId: string,
): { box: { placeId: string; version: number; prims: { id?: string; label?: string }[] }; index: number } => {
  const boxes = (document.whiteboxes ?? []) as { placeId: string; version: number; prims: { id?: string; label?: string }[] }[];
  const box = boxes.filter((item) => item.placeId === placeId).sort((a, b) => b.version - a.version)[0];
  if (!box) throw new ApiFailure('WHITEBOX_NOT_FOUND', 404, '这个地点还没有白模。');
  const index = (box.prims ?? []).findIndex((item) => item.id === primId);
  if (index < 0) throw new ApiFailure('PRIM_NOT_FOUND', 404, '白模里没有这个部件。');
  return { box, index };
};

// ── 零费工具 ─────────────────────────────────────

async function browse(ctx: CompanionToolContext, input: Record<string, unknown>): Promise<CompanionToolResult> {
  const query = str(input.query);
  const type = str(input.type) as VaultType | '';
  const source = str(input.source) || (input.includeWeb === true ? 'all' : 'local');
  const includeWeb = input.includeWeb === true || source === 'web' || (source === 'all' && Boolean(query));
  const includeVideos = input.includeVideos !== false;
  const lines: string[] = [];

  if (source !== 'web') {
    const found = await searchLocal(ctx.client, {
      account: ctx.account,
      query,
      ...(type ? { type } : {}),
      limit: 20,
    });
    lines.push(`本地公共库（${found.local.length}）：`);
    if (!found.local.length) lines.push('- 没有匹配的资产。');
    for (const hit of found.local)
      lines.push(`- ${refOf(hit.asset)}｜标签 ${hit.asset.tags.slice(0, 6).join('、') || '无'}｜更新 ${hit.asset.updatedAt.slice(0, 10)}`);
  }

  if (includeVideos) {
    const folder = folderOf(ctx.vault.download ?? {});
    let names: string[] = [];
    try {
      names = (await readdir(folder)).filter((name) => /\.mp4$/i.test(name)).slice(0, 30);
    } catch {
      names = [];
    }
    lines.push(`已拉取视频（${folder}，${names.length}）：`);
    if (!names.length) lines.push('- 还没有拉取过视频。');
    for (const name of names) {
      try {
        const info = await stat(join(folder, name));
        lines.push(`- ~/ReinLab素材/${name}（${(info.size / 1024 / 1024).toFixed(1)} MB）`);
      } catch {
        lines.push(`- ~/ReinLab素材/${name}`);
      }
    }
  }

  if (includeWeb) {
    if (!query) lines.push('Poly Haven：给一个中文或英文关键词（如「木桶」「crate」）才好搜 CC0 模型。');
    else {
      try {
        const web = await searchWeb({ query, type: type || 'model3d', limit: 12 }, ctx.vault.polyhaven ?? {});
        lines.push(`Poly Haven CC0 模型（${web.length}）：`);
        if (!web.length) lines.push('- 没搜到匹配的模型。');
        for (const item of web) lines.push(`- ${item.name}（slug=${item.slug}，CC0，${item.pageUrl}）`);
      } catch (error) {
        lines.push(`Poly Haven 这次没连上：${String((error as Error)?.message ?? error).slice(0, 120)}`);
      }
    }
  }
  return { ok: true, text: lines.join('\n'), refs: [], step: '查公共素材' };
}

async function importModel(ctx: CompanionToolContext, input: Record<string, unknown>): Promise<CompanionToolResult> {
  const slug = str(input.slug);
  if (!slug) return { ok: false, text: '要给 Poly Haven 模型的 slug（例如 barrel_01）。', refs: [] };
  try {
    const result = await importPolyHaven(ctx.client, {
      account: ctx.account,
      slug,
      root: ctx.vault.root,
      mirrorRoot: ctx.vault.mirrorRoot,
      ...(ctx.vault.polyhaven ? { deps: ctx.vault.polyhaven } : {}),
    });
    return {
      ok: true,
      text: `${result.created ? '已导入' : '库里已经有'} Poly Haven CC0 模型「${result.asset.name}」（vaultId=${result.asset.id}）。`,
      refs: [],
      step: `导入模型：${result.asset.name}`,
    };
  } catch (error) {
    const message = error instanceof ApiFailure ? error.message : String((error as Error)?.message ?? error);
    return { ok: false, text: `模型没导进来：${message.slice(0, 200)}`, refs: [] };
  }
}

async function pullVideo(ctx: CompanionToolContext, input: Record<string, unknown>): Promise<CompanionToolResult> {
  const url = str(input.url);
  if (!url) return { ok: false, text: '要给视频链接。', refs: [] };
  if (!ctx.vault.download)
    return { ok: false, text: '本机还没配置下载器（yt-dlp），拉不了视频；可以先让对方把文件放进 ~/ReinLab素材/。', refs: [] };
  const from = input.startSec !== undefined && Number.isFinite(Number(input.startSec)) ? String(input.startSec) : undefined;
  const to = input.endSec !== undefined && Number.isFinite(Number(input.endSec)) ? String(input.endSec) : undefined;
  try {
    const result: DownloadResult = await (ctx.vault.downloadFn ?? downloadVideo)(ctx.vault.download, {
      url,
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      ...(str(input.title) ? { note: str(input.title) } : {}),
      skipBreakdown: true,
    });
    return {
      ok: true,
      text: `已拉到 ~/ReinLab素材/${result.name}${result.title ? `（${result.title}）` : ''}，之后可用 vault_decompose_video 按 sourceName=${result.name} 拆解。`,
      refs: [],
      step: '拉参考视频',
    };
  } catch (error) {
    if (error instanceof LoginRequiredError)
      return { ok: false, text: `${error.site} 要登录：先在页面上的素材浏览器登录，再让我拉。`, refs: [] };
    return { ok: false, text: `视频没拉成：${String((error as Error)?.message ?? error).slice(0, 200)}`, refs: [] };
  }
}

async function quoteAndBind(ctx: CompanionToolContext, input: Record<string, unknown>): Promise<CompanionToolResult> {
  const vaultId = str(input.vaultAssetId);
  const target = str(input.target);
  if (!vaultId) return { ok: false, text: '要给公共库资产的 vaultId。', refs: [] };
  if (!['dossier', 'shot_cast_motion', 'shot_camera', 'whitebox_prim', 'shot_ref'].includes(target))
    return { ok: false, text: 'target 只能是 dossier / shot_cast_motion / shot_camera / whitebox_prim / shot_ref。', refs: [] };

  const ref = await createVaultRef(ctx.client, { account: ctx.account, dossier: ctx.dossier, vaultId });
  const asset = await getVaultAsset(ctx.client, { account: ctx.account, id: vaultId });
  if (target === 'dossier')
    return { ok: true, text: `已把「${asset.name}」引用到当前档案（本地素材 ${ref.assetId}）。`, refs: [], step: '引用公共素材' };

  const world = await loadWorld(ctx.client, ctx.account, ctx.dossier);
  const workId = str(input.workId) || ctx.context.workId || '';
  const sceneId = str(input.sceneId) || ctx.context.sceneId || '';
  const shotId = str(input.shotId) || ctx.context.shotId || '';

  if (target === 'whitebox_prim') {
    if (asset.type !== 'model3d') return { ok: false, text: `「${asset.name}」不是 3D 模型，不能绑到白模部件。`, refs: [] };
    const placeId = str(input.placeId) || ctx.context.placeId || '';
    const primId = str(input.primId);
    if (!placeId || !primId) return { ok: false, text: '绑白模部件要给 placeId 和 primId。', refs: [] };
    latestPrim(world.document, placeId, primId);
    await applyBatch(ctx.client, ctx.account, ctx.dossier, {
      baseRevision: world.revision,
      actor: 'agent',
      note: `解语花：把「${asset.name}」绑到白模部件`,
      ops: [{ op: 'whitebox.prim.update', placeId, id: primId, patch: { vaultModelId: vaultId } }],
    });
    return { ok: true, text: `已把「${asset.name}」引到档案，并绑到白模部件（${primId}）。`, refs: [{ kind: 'entity', id: placeId }], step: '引用并绑白模' };
  }

  if (!shotId) return { ok: false, text: '绑镜头要给 shotId 或镜头序号（如「镜 1」），或先在左侧选中某一镜。', refs: [] };
  const shot = findShot(world.document, shotId, {
    ...(workId ? { workId } : {}),
    ...(sceneId ? { sceneId } : {}),
    explicitScope: Boolean(str(input.workId) || str(input.sceneId)),
  });
  let patch: Partial<Shot>;
  let label: string;
  if (target === 'shot_camera') {
    if (asset.type !== 'camera') return { ok: false, text: `「${asset.name}」不是运镜资产，不能绑到机位。`, refs: [] };
    patch = { camera: { ...shot.camera, vaultCameraId: vaultId } };
    label = '机位运镜';
  } else if (target === 'shot_cast_motion') {
    if (asset.type !== 'motion') return { ok: false, text: `「${asset.name}」不是动作资产，不能绑到角色动作。`, refs: [] };
    const entityName = str(input.entityName);
    const index = entityName
      ? shot.cast.findIndex((member) => {
          const entity = world.document.entities.find((item) => item.id === member.entityId);
          return entity?.name === entityName || member.entityId === entityName;
        })
      : shot.cast.length === 1
        ? 0
        : -1;
    if (index < 0)
      return { ok: false, text: entityName ? `这一镜里没有「${entityName}」。` : '这一镜有多个演员，要指定 entityName。', refs: [] };
    patch = { cast: shot.cast.map((member, at) => (at === index ? { ...member, motionVaultId: vaultId } : member)) };
    label = `角色动作（${entityName || '唯一演员'}）`;
  } else {
    if (asset.type === 'scene') {
      patch = { vaultSceneId: vaultId };
      label = '场景参考图';
    } else if (asset.type === 'character') {
      const entityName = str(input.entityName);
      const index = entityName
        ? shot.cast.findIndex((member) => {
            const entity = world.document.entities.find((item) => item.id === member.entityId);
            return entity?.name === entityName || member.entityId === entityName;
          })
        : shot.cast.length === 1
          ? 0
          : -1;
      if (index < 0)
        return { ok: false, text: entityName ? `这一镜里没有「${entityName}」。` : '这一镜有多个演员，要指定 entityName。', refs: [] };
      patch = { cast: shot.cast.map((member, at) => (at === index ? { ...member, vaultCharacterId: vaultId } : member)) };
      label = `人物参考图（${entityName || '唯一演员'}）`;
    } else {
      return { ok: false, text: '镜头参考图只能绑人物（character）或场景（scene）资产。', refs: [] };
    }
  }
  await applyBatch(ctx.client, ctx.account, ctx.dossier, {
    baseRevision: world.revision,
    actor: 'agent',
    note: `解语花：把「${asset.name}」绑到镜头 ${shot.n} 的${label}`,
    ops: [{ op: 'shot.update', id: shot.id, patch }],
  });
  return {
    ok: true,
    text: `已把「${asset.name}」引到档案，并绑到第 ${shot.n} 镜的${label}。`,
    refs: [{ kind: 'scene', workId: shot.workId, sceneId: shot.sceneId }],
    step: `引用并绑${label}`,
  };
}

const kimodoPromptOf = (segments: { labelZh: string; promptEn: string }[]): string =>
  segments.map((segment) => `${segment.labelZh}：${segment.promptEn}`).join('\n').slice(0, 20_000);

const nextMotionRevision = (files: { path: string }[]): string => {
  let max = 0;
  for (const file of files) {
    const hit = /^v(\d+)\/animation\.glb$/.exec(file.path);
    if (hit) max = Math.max(max, Number(hit[1]));
  }
  return `v${max + 1}`;
};

async function synthesizeKimodo(ctx: CompanionToolContext, input: Record<string, unknown>): Promise<CompanionToolResult> {
  const runner = ctx.vault.kimodoRunner;
  if (!runner) return { ok: false, text: '本机 Kimodo runner 没接上，动作合成不了（这一步不花钱）。', refs: [] };
  const plan = validateKimodoPlan(input.segments, input.transitionFrames);
  const status = await runner.status();
  const oldId = str(input.assetId);
  let skeleton = (str(input.skeleton) || 'soma') as 'soma' | 'g1';
  let seed = input.seed !== undefined ? Number(input.seed) : randomSeed();
  let oldMotion: { segments: unknown; transitionFrames: number; skeleton: 'soma' | 'g1'; seed: number } | null = null;
  let row: VaultRow | null = null;
  if (oldId) {
    row = await lockVaultRow(ctx.client, ctx.account, oldId);
    if (row.status !== 'active') return { ok: false, text: '这份动作已回收，先恢复再重算。', refs: [] };
    if (row.type !== 'motion' || row.payload.type !== 'motion' || row.payload.motion.engine !== 'kimodo')
      return { ok: false, text: '只有本机 Kimodo 动作资产能修改分段或切骨架重算。', refs: [] };
    oldMotion = row.payload.motion;
    if (input.skeleton === undefined) skeleton = oldMotion.skeleton;
    if (input.seed === undefined) seed = oldMotion.seed;
  }
  if (!Number.isSafeInteger(seed) || seed < 0) return { ok: false, text: 'seed 必须是非负整数。', refs: [] };
  if (!status.availableSkeletons.includes(skeleton))
    return { ok: false, text: kimodoUnavailableMessage(skeleton, status.reasons[skeleton]), refs: [] };

  const tempDir = join(ctx.vault.root, ctx.account, '_kimodo', randomUUID());
  let clip;
  try {
    clip = await runner.synthesize({
      skeleton,
      segments: plan.segments,
      transitionFrames: plan.transitionFrames,
      steps: 10,
      seed,
      outputDir: tempDir,
    });
  } catch (error) {
    return { ok: false, text: `Kimodo 合成失败：${String((error as Error)?.message ?? error).slice(0, 200)}`, refs: [] };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
  if (clip.frames !== plan.frames || clip.joints !== KIMODO_SKELETONS[skeleton].parents.length)
    return {
      ok: false,
      text: `Kimodo 输出 ${clip.frames} 帧 / ${clip.joints} 关节，和计划 ${plan.frames} 帧 / ${KIMODO_SKELETONS[skeleton].parents.length} 关节对不上。`,
      refs: [],
    };

  const prompt = kimodoPromptOf(plan.segments);
  if (oldId && row && oldMotion) {
    const revision = nextMotionRevision(row.files ?? []);
    const relative = `${revision}/animation.glb`;
    const manifest = await writeVersionedAssetFiles(ctx.vault.root, ctx.account, oldId, [
      { path: relative, bytes: clip.bytes, mime: 'model/gltf-binary' },
    ]);
    const motion = kimodoMotionOf(plan, skeleton, seed, relative);
    const oldContent = row.payload;
    const content = {
      type: 'motion' as const,
      motion,
      ...(oldContent.type === 'motion' && oldContent.subject !== undefined ? { subject: oldContent.subject } : {}),
      ...(oldContent.type === 'motion' && oldContent.framingNote !== undefined ? { framingNote: oldContent.framingNote } : {}),
    };
    assertKimodoContent(content, manifest);
    try {
      await ctx.client.query(
        'update vault_asset set payload=$3::jsonb, files=$4::jsonb, prompt=$5, updated_at=now() where account_id=$1 and id=$2',
        [
          ctx.account,
          oldId,
          JSON.stringify(content),
          JSON.stringify(manifest.map((file) => ({ path: file.path, mime: file.mime, bytes: file.bytes }))),
          prompt,
        ],
      );
    } catch (error) {
      await rm(join(assetDirOf(ctx.vault.root, ctx.account, oldId), revision), { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
    await mirrorById(ctx.vault, ctx.client, ctx.account, oldId);
    return {
      ok: true,
      text: `已用本机 Kimodo 重算「${row.name}」：${skeleton.toUpperCase()} · ${plan.frames} 帧（v${revision.slice(1)}），零 API 费。`,
      refs: [],
      step: '重算动作',
    };
  }

  const name = str(input.name);
  if (!name) return { ok: false, text: '新动作要给一个名字（name）。', refs: [] };
  const assetId = randomUUID();
  const relative = 'v1/animation.glb';
  const manifest = await writeAssetFiles(ctx.vault.root, ctx.account, assetId, [
    { path: relative, bytes: clip.bytes, mime: 'model/gltf-binary' },
  ]);
  try {
    const asset = await createVaultAsset(ctx.client, {
      account: ctx.account,
      id: assetId,
      files: manifest.map((file) => ({ path: file.path, mime: file.mime, bytes: file.bytes })),
      data: {
        name,
        tags: ['motion', 'kimodo'],
        prompt,
        content: { type: 'motion', motion: kimodoMotionOf(plan, skeleton, seed, relative) },
      },
    });
    await mirrorById(ctx.vault, ctx.client, ctx.account, asset.id);
    return {
      ok: true,
      text: `已用本机 Kimodo 合成「${asset.name}」（${skeleton.toUpperCase()} · ${plan.frames} 帧，vaultId=${asset.id}），零 API 费。`,
      refs: [],
      step: '合成动作',
    };
  } catch (error) {
    await rm(assetDirOf(ctx.vault.root, ctx.account, assetId), { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

// ── 花钱工具的峰值估算与执行 ─────────────────────

const visionPricingOf = (vision: VisionConfig | null | undefined): { inputPerMillion: number; outputPerMillion: number } => {
  const direct = vision?.pricing;
  if (direct && Number.isFinite(direct.inputPerMillion) && Number.isFinite(direct.outputPerMillion)) return direct;
  if (vision && Number.isFinite(vision.pricePerMillionInput) && Number.isFinite(vision.pricePerMillionOutput))
    return { inputPerMillion: vision.pricePerMillionInput!, outputPerMillion: vision.pricePerMillionOutput! };
  throw new ApiFailure('VISION_UNAVAILABLE', 503, '视觉模型的峰值费率没配好，估不出这次拆解的最高费用，先不自动花钱。');
};

/** Seedance 峰值：按 720p / 24fps / 视频 token 计费，取带参考视频的 ¥28 每百万 token（绝不低估）。 */
export function estimateTakeCny(durationSec: number, pricePerMillion = 28): number {
  const tokens = Math.ceil((1280 * 720 * 24 * Math.max(0, durationSec)) / 1024);
  return Math.ceil(((tokens / 1_000_000) * pricePerMillion) * 1_000_000) / 1_000_000;
}

const sourceDurationSec = async (folder: string, sourceName: string): Promise<number> => {
  try {
    const base = sourceName.replace(/\.mp4$/i, '');
    const meta = JSON.parse(await readFile(join(folder, `${base}.json`), 'utf8')) as { durationSec?: unknown };
    const value = Number(meta.durationSec);
    if (Number.isFinite(value) && value > 0) return Math.min(3600, value);
  } catch {
    // 没元数据就按 60 秒保守估。
  }
  return 60;
};

const paidSpecOf = async (ctx: CompanionToolContext, tool: string, input: Record<string, unknown>): Promise<PaidGateSpec> => {
  if (tool === 'vault_decompose_video') {
    const sourceName = str(input.sourceName);
    if (!sourceName) throw new ApiFailure('INVALID_INPUT', 400, '要指定 sourceName（~/ReinLab素材/ 里的 mp4 文件名）。');
    const tracks = Array.isArray(input.tracks) ? (input.tracks.map(String) as ('character' | 'scene' | 'motion' | 'camera' | 'performance')[]) : [];
    if (!tracks.length) throw new ApiFailure('INVALID_INPUT', 400, '要选至少一条拆解轨（character/scene/motion/camera/performance）。');
    const engine = str(input.motionEngine) === 'mesh2motion' ? 'mesh2motion' : 'kimodo';
    const estimate = estimateDecompositionV2(tracks, engine, visionPricingOf(ctx.vault.vision));
    return {
      tool,
      title: `拆解视频《${str(input.title) || sourceName.replace(/\.mp4$/i, '')}》`,
      detail: `视频 ${sourceName}；轨道 ${tracks.join('、')}；动作引擎 ${engine}；预计最高 ¥${estimate.costCny.toFixed(2)}`,
      estimatedMaxCny: estimate.costCny,
      args: { ...input, tracks, motionEngine: engine },
    };
  }
  if (tool === 'generate_concept_preview') {
    const prompt = str(input.prompt);
    if (!prompt) throw new ApiFailure('INVALID_INPUT', 400, '要给出试画的画面描述（prompt）。');
    const ratio = str(input.aspectRatio) || '16:9';
    const [w, h] = ratio === '1:1' ? [1536, 1536] : ratio === '9:16' ? [1152, 2048] : [2048, 1152];
    const hasRef = Boolean(str(input.referenceEntityName));
    const estimate = imagePriceOf({ width: w, height: h, references: hasRef ? 1 : 0 });
    const title = str(input.title) || '画风/概念试画';
    return {
      tool,
      title: `生成试画《${title}》`,
      detail: `画面：${prompt.slice(0, 90)}${str(input.style) ? `；试画画风：${str(input.style).slice(0, 50)}` : ''}；预计最高 ¥${estimate.value.toFixed(2)}`,
      estimatedMaxCny: estimate.value,
      args: input,
    };
  }
  if (tool === 'generate_portrait') {
    const name = str(input.entityName);
    if (!name) throw new ApiFailure('INVALID_INPUT', 400, '要指定人物名字（entityName）。');
    const person = await personOf(ctx.client, ctx.account, ctx.dossier, name);
    if (!person.look) throw new ApiFailure('LOOK_MISSING', 422, `「${person.name}」还没写外貌，先补一句外貌再出立绘。`);
    const estimate = imagePriceOf({ width: 2048, height: 2048, references: 0 });
    return {
      tool,
      title: `给「${person.name}」生成立绘`,
      detail: `人物 ${person.name}；风格备注 ${str(input.styleNote) || '无'}；预计最高 ¥${estimate.value.toFixed(2)}`,
      estimatedMaxCny: estimate.value,
      args: input,
    };
  }
  if (tool === 'vault_turnaround') {
    const id = str(input.vaultAssetId);
    if (!id) throw new ApiFailure('INVALID_INPUT', 400, '要指定公共库人物资产的 vaultAssetId。');
    const asset = await getVaultAsset(ctx.client, { account: ctx.account, id });
    if (asset.type !== 'character') throw new ApiFailure('INVALID_INPUT', 400, '只有人物资产能生成三视图。');
    const estimate = imagePriceOf({ width: 2048, height: 1152, references: 1 });
    return {
      tool,
      title: `给「${asset.name}」生成标准三视图`,
      detail: `公共库人物 ${asset.name}（vaultId=${id}）；预计最高 ¥${estimate.value.toFixed(2)}`,
      estimatedMaxCny: estimate.value,
      args: input,
    };
  }
  if (tool === 'generate_take') {
    const seedance = ctx.vault.video?.seedance;
    if (!seedance) throw new ApiFailure('VIDEO_UNAVAILABLE', 503, '本机没配置出片平台（缺 ARK_API_KEY），这一镜现在出不了。');
    const world = await loadWorld(ctx.client, ctx.account, ctx.dossier);
    const shots = resolveTargetShots(world.document, input, ctx.context);
    const missingPreview = shots.filter((shot) => !shot.preview?.url);
    if (missingPreview.length)
      throw new ApiFailure(
        'PREVIEW_MISSING',
        422,
        `${missingPreview.map((s) => `镜 ${s.n}`).join('、')}还没有 3D 预演片段，请先调 record_scene_previews 录好预演再出片。`,
      );
    const unitPrice = seedance.priceWithVideo ?? 28;
    const estimate = shots.reduce((sum, shot) => sum + estimateTakeCny(shot.durationSec, unitPrice), 0);
    const totalSec = shots.reduce((sum, shot) => sum + shot.durationSec, 0);
    const label = shots.length === 1 ? `为第 ${shots[0]!.n} 镜生成 Seedance 视频` : `批量为 ${shots.length} 镜（${shots.map((s) => `镜 ${s.n}`).join('、')}）生成 Seedance 视频`;
    const sameScene = shots.every((s) => s.workId === shots[0]!.workId && s.sceneId === shots[0]!.sceneId);
    const { allShots: _dropAll, workId: _dropWork, sceneId: _dropScene, ...restInput } = input;
    return {
      tool,
      title: label,
      detail: `${shots.length} 镜合计 ${totalSec} 秒；模型 ${str(input.model) || seedance.model || '默认'}；按 720p 峰值估最高 ¥${estimate.toFixed(2)}`,
      estimatedMaxCny: estimate,
      args: {
        ...restInput,
        allShots: false,
        shotId: shots[0]!.id,
        shotIds: shots.map((s) => s.id),
        ...(sameScene ? { workId: shots[0]!.workId, sceneId: shots[0]!.sceneId } : {}),
      },
    };
  }
  throw new ApiFailure('INVALID_INPUT', 400, '这个工具不走花钱闸门。');
};

async function executePaid(ctx: CompanionToolContext, tool: string, input: Record<string, unknown>): Promise<{ ok?: boolean; text: string; refs?: BoardRef[]; resultSummary?: string; cost?: CreativeCny | null; step?: string }> {
  if (tool === 'generate_concept_preview') return executeConceptPreview(ctx, input);
  if (tool === 'generate_portrait') return executePortrait(ctx, input);
  if (tool === 'vault_turnaround') return executeTurnaround(ctx, input);
  if (tool === 'vault_decompose_video') return executeDecompose(ctx, input);
  if (tool === 'generate_take') return executeTake(ctx, input);
  if (tool === 'scout_real_location') return executeScoutRealLocationPaid(ctx, input);
  if (tool === 'swarm_custom_research') return executeCustomResearchPaid(ctx, input);
  return { ok: false, text: '没有这个花钱工具。', refs: [] };
}

async function executeConceptPreview(
  ctx: CompanionToolContext,
  input: Record<string, unknown>,
): Promise<{ ok?: boolean; text: string; refs?: BoardRef[]; resultSummary?: string; cost?: CreativeCny | null; step?: string }> {
  const provider = ctx.vault.imageProvider;
  if (!provider?.available()) return { ok: false, text: '出图的平台还没配好（缺 ARK_API_KEY），试画暂时出不了。', refs: [] };
  if (!ctx.db) return { ok: false, text: '控制面数据库连接没接上，试画暂时出不了。', refs: [] };

  const prompt = str(input.prompt);
  if (!prompt) return { ok: false, text: '缺少试画画面描述（prompt）。', refs: [] };
  const title = str(input.title) || '概念试画';
  const styleOverride = str(input.style);
  const ratio = str(input.aspectRatio) || '16:9';
  const [w, h] = ratio === '1:1' ? [1536, 1536] : ratio === '9:16' ? [1152, 2048] : [2048, 1152];
  const size = `${w}x${h}`;
  const refEntityName = str(input.referenceEntityName);
  const placeNameOrId = str(input.placeName) || str(input.placeId);
  const saveToPlaceRefs = input.saveToPlaceRefs === true;

  const { worldStyle, reference, refEntityId, targetPlace } = await ctx.db.withAccountSnapshot(ctx.account, async (client) => {
    const state = await loadWorld(client, ctx.account, ctx.dossier);
    let refImg: { bytes: Uint8Array; mime: string } | null = null;
    let refId: string | null = null;
    if (refEntityName) {
      const entity = state.document.entities.find(
        (e) => e.id === refEntityName || e.name === refEntityName || (e.aliases ?? []).includes(refEntityName),
      );
      if (entity) {
        refId = entity.id;
        const portraitUrl = entity.person?.portrait?.url;
        const fileId = portraitUrl ? portraitUrl.split('/').pop() ?? '' : '';
        if (fileId) {
          const loaded = await readImage(client, { account: ctx.account, fileId }).catch(() => null);
          if (loaded) refImg = { bytes: loaded.bytes, mime: loaded.mime };
        }
      }
    }
    const foundPlace = placeNameOrId
      ? state.document.entities.find(
          (e) => e.kind === 'place' && (e.id === placeNameOrId || e.name === placeNameOrId || (e.aliases ?? []).includes(placeNameOrId)),
        ) ?? null
      : null;
    return {
      worldStyle: state.document.artStyle?.trim() || '',
      reference: refImg,
      refEntityId: refId,
      targetPlace: foundPlace ? { id: foundPlace.id, name: foundPlace.name } : null,
    };
  });

  const activeStyle = styleOverride || worldStyle;
  const fullPrompt = [
    prompt,
    activeStyle ? `画风与质感：${activeStyle}` : '',
    reference ? '保持参考图人物的五官、发型与核心服饰特征。' : '',
    '电影概念关键帧，构图完整，无文字水印、无边框。',
  ]
    .filter(Boolean)
    .join('\n');

  ctx.onProgress?.(`正在生成试画《${title}》…`, 0.3);
  const quote = imagePriceOf({ width: w, height: h, references: reference ? 1 : 0 });
  const output = await provider.generate({ prompt: fullPrompt, size, ...(reference ? { reference } : {}) });
  ctx.onProgress?.('试画已返回，正在保存到本档案…', 0.85);

  const saved = await ctx.db.withAccount(ctx.account, async (client) => {
    const file = await saveImage(client, {
      account: ctx.account,
      dossier: ctx.dossier,
      bytes: output.bytes,
      mime: output.mime,
      width: output.width ?? w,
      height: output.height ?? h,
    });
    let attachedPlaceName: string | null = null;
    if (saveToPlaceRefs && targetPlace) {
      const state = await loadWorld(client, ctx.account, ctx.dossier, { lock: true });
      const nextDoc = structuredClone(state.document);
      const placeEntity = nextDoc.entities.find((e) => e.id === targetPlace.id && e.kind === 'place');
      if (placeEntity?.place) {
        placeEntity.place.refs = [
          ...(placeEntity.place.refs ?? []),
          {
            id: `ref_${randomUUID().slice(0, 12)}`,
            fileId: file.fileId,
            url: file.url,
            kind: 'photo',
            source: 'upload',
            title,
            caption: `${title}${styleOverride ? `（试画画风：${styleOverride.slice(0, 40)}）` : ''}`,
            role: 'concept_preview',
            width: output.width ?? w,
            height: output.height ?? h,
            createdAt: new Date().toISOString(),
          },
        ];
        const nextRev = state.revision + 1;
        await client.query(
          'update creative_world set document=$1, revision=$2, updated_at=now() where account_id=$3 and dossier_id=$4',
          [JSON.stringify(nextDoc), nextRev, ctx.account, ctx.dossier],
        );
        await appendEvents(client, { account: ctx.account, dossier: ctx.dossier }, [
          { type: 'creative.world', data: { revision: nextRev, kind: 'concept_preview_ref', placeId: targetPlace.id } },
        ]);
        attachedPlaceName = targetPlace.name;
      }
    }
    return { ...file, attachedPlaceName };
  });

  const refs: BoardRef[] = [];
  if (refEntityId) refs.push({ kind: 'entity', id: refEntityId });
  if (targetPlace) refs.push({ kind: 'entity', id: targetPlace.id });

  return {
    ok: true,
    text: `已生成试画《${title}》（fileId=${saved.fileId}，url=${saved.url}${saved.attachedPlaceName ? `，已收入地点「${saved.attachedPlaceName}」参考墙` : ''}）。请在回复里直接贴出 ![${title}](photo:${saved.fileId}) 让作者看图定感觉。`,
    refs,
    resultSummary: `试画：${title}`,
    cost: output.cost ?? quote,
    step: `试画：${title}`,
  };
}

async function executePortrait(ctx: CompanionToolContext, input: Record<string, unknown>): Promise<{ ok?: boolean; text: string; refs?: BoardRef[]; resultSummary?: string; cost?: CreativeCny | null; step?: string }> {
  const provider = ctx.vault.imageProvider;
  if (!provider?.available()) return { ok: false, text: '出图的平台还没配好（缺 ARK_API_KEY），立绘出不了。', refs: [] };
  if (!ctx.db) return { ok: false, text: '控制面数据库连接没接上，出不了图。', refs: [] };
  const name = str(input.entityName);
  const person = await personOf(ctx.client, ctx.account, ctx.dossier, name);
  ctx.onProgress?.(`正在给「${person.name}」生成立绘…`, 0.25);
  const started = await ctx.db.withAccount(ctx.account, (client) =>
    startAssetVersion(client, ctx.account, ctx.dossier, person.id, {
      views: ['portrait'],
      ...(str(input.styleNote) ? { note: str(input.styleNote) } : {}),
    }),
  );
  await runAssetVersion({ db: ctx.db!, provider }, ctx.account, ctx.dossier, person.id, started.version.id, { views: ['portrait'] });
  ctx.onProgress?.(`立绘已返回，正在写入资产库…`, 0.9);
  const after = await ctx.db.withAccount(ctx.account, (client) => readAsset(client, ctx.account, ctx.dossier, person.id));
  const version = after.versions.find((item) => item.id === started.version.id);
  const saved = version?.views.portrait?.state === 'saved' && Boolean(version?.views.portrait?.url);
  if (!saved)
    return {
      ok: false,
      text: `「${person.name}」的立绘没出成：${version?.views.portrait?.failure ?? '出图平台没返回图片。'}`,
      refs: [{ kind: 'entity', id: person.id }],
      cost: version?.cost ?? { value: null, known: false },
    };
  return {
    ok: true,
    text: `已给「${person.name}」生成一版立绘（v${version!.n}），并选为当前形象。`,
    refs: [{ kind: 'entity', id: person.id }],
    resultSummary: `立绘 v${version!.n}：${person.name}`,
    cost: version!.cost ?? null,
    step: `出立绘：${person.name}`,
  };
}

async function executeTurnaround(ctx: CompanionToolContext, input: Record<string, unknown>): Promise<{ ok?: boolean; text: string; refs?: BoardRef[]; resultSummary?: string; cost?: CreativeCny | null; step?: string }> {
  const provider = ctx.vault.imageProvider;
  if (!provider?.available()) return { ok: false, text: '出图的平台还没配好（缺 ARK_API_KEY），三视图生成不了。', refs: [] };
  const id = str(input.vaultAssetId);
  const row = await lockVaultRow(ctx.client, ctx.account, id);
  if (row.type !== 'character' || row.payload.type !== 'character')
    return { ok: false, text: '只有人物资产能生成三视图。', refs: [] };
  if (row.status !== 'active') return { ok: false, text: '这份公共资产已回收，先恢复再生成三视图。', refs: [] };
  const files = row.files ?? [];
  const byPath = new Map(files.map((file) => [file.path, file]));
  const candidates = [
    ...(row.payload.refs ?? []).map((ref) => ref.path),
    ...(row.payload.refs ?? []).map((ref) => ref.rawPath).filter((path): path is string => Boolean(path)),
    ...(row.thumb_path ? [row.thumb_path] : []),
  ];
  let reference: { mime: string; bytes: Buffer } | null = null;
  for (const candidate of candidates) {
    const path = candidate.replace(/^\.\//, '');
    const file = byPath.get(path);
    if (!file) continue;
    try {
      reference = { mime: file.mime || 'image/png', bytes: await readFile(join(assetDirOf(ctx.vault.root, ctx.account, id), ...path.split('/'))) };
      break;
    } catch {
      // 继续找下一张可读参考图。
    }
  }
  if (!reference) return { ok: false, text: '这份人物资产还没有可用的参考图，先补一张立绘或裁剪图。', refs: [] };

  const quote = imagePriceOf({ width: 2048, height: 1152, references: 1 });
  const prompt = [
    '角色三视图设定图：同一个角色的正面、左侧、背面三个视角。',
    '全身、正交 A-Pose、同一个人、同一套服饰、同一尺度，纯白背景，无文字、无边框、无阴影。',
    `角色：${row.name}`,
    row.prompt ? `设定：${row.prompt.slice(0, 1200)}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  let output;
  ctx.onProgress?.(`正在给「${row.name}」生成标准三视图…`, 0.3);
  try {
    output = await provider.generate({ prompt, size: '2048x1152', reference });
  } catch (error) {
    return { ok: false, text: `三视图出图失败：${String((error as Error)?.message ?? error).slice(0, 160)}`, refs: [] };
  }
  let png: Buffer;
  try {
    png = await sharp(Buffer.from(output.bytes)).png().toBuffer();
    const metadata = await sharp(png).metadata();
    if (metadata.format !== 'png' || !metadata.width || !metadata.height) throw new Error('not png');
  } catch {
    return { ok: false, text: '三视图出图结果不是有效图片。', refs: [] };
  }
  const relative = 'refs/turnaround.png';
  const dir = assetDirOf(ctx.vault.root, ctx.account, id);
  await mkdir(join(dir, 'refs'), { recursive: true });
  const temp = join(dir, 'refs', `.turnaround.${process.pid}.${Date.now()}.tmp`);
  await writeFile(temp, png, { mode: 0o600 });
  await renameFile(temp, join(dir, ...relative.split('/')));
  const nextFiles = files.filter((file) => file.path !== relative).concat({ path: relative, mime: 'image/png', bytes: png.byteLength });
  await ctx.client.query('update vault_asset set files=$3::jsonb, payload=$4::jsonb, updated_at=now() where account_id=$1 and id=$2', [
    ctx.account,
    id,
    JSON.stringify(nextFiles),
    JSON.stringify({ ...row.payload, turnaroundPath: relative }),
  ]);
  await mirrorById(ctx.vault, ctx.client, ctx.account, id);
  const cost: CreativeCny =
    output.cost?.known && typeof output.cost.value === 'number' ? { value: output.cost.value, known: true } : quote;
  return {
    ok: true,
    text: `已给「${row.name}」生成标准三视图（已写回公共库）。`,
    refs: [],
    resultSummary: `三视图：${row.name}`,
    cost,
    step: `出三视图：${row.name}`,
  };
}

async function executeDecompose(ctx: CompanionToolContext, input: Record<string, unknown>): Promise<{ ok?: boolean; text: string; refs?: BoardRef[]; resultSummary?: string; cost?: CreativeCny | null; step?: string }> {
  const db = ctx.db;
  if (!db) return { ok: false, text: '控制面数据库连接没接上，拆解跑不起来。', refs: [] };
  if (!ctx.vault.vision) return { ok: false, text: '本机没配置视觉模型，V2 拆解跑不了。', refs: [] };
  const sourceName = str(input.sourceName);
  const tracks = Array.isArray(input.tracks) ? (input.tracks.map(String) as ('character' | 'scene' | 'motion' | 'camera' | 'performance')[]) : [];
  const engine = str(input.motionEngine) === 'mesh2motion' ? 'mesh2motion' : 'kimodo';
  const pricing = visionPricingOf(ctx.vault.vision);
  const estimate = estimateDecompositionV2(tracks, engine, pricing);
  const decomposeDeps: DecomposeDeps = {
    root: ctx.vault.root,
    mirrorRoot: ctx.vault.mirrorRoot,
    vision: ctx.vault.vision,
    mesh2motion: { vaultCacheRoot: join(ctx.vault.mirrorRoot, 'mesh2motion') },
    downloadDir: folderOf(ctx.vault.download ?? {}),
    ...(ctx.vault.kimodoRunner ? { kimodoRunner: ctx.vault.kimodoRunner } : {}),
  };
  const durationSec = await sourceDurationSec(decomposeDeps.downloadDir!, sourceName);
  let jobId = '';
  try {
    const created = await db.withAccount(ctx.account, (client) =>
      createDecomposition(client, decomposeDeps, ctx.account, {
        title: str(input.title) || sourceName.replace(/\.mp4$/i, ''),
        tracks,
        durationSec,
        maxCostCny: estimate.costCny,
        motionEngine: engine,
        sourceName,
      }),
    );
    jobId = created.id;
  } catch (error) {
    const message = error instanceof ApiFailure ? error.message : String((error as Error)?.message ?? error);
    return { ok: false, text: `拆解没开始：${message.slice(0, 240)}`, refs: [] };
  }
  startDecomposition(db, decomposeDeps, ctx.account, jobId);
  const started = Date.now();
  let job = await readDecomposition(db, decomposeDeps, ctx.account, jobId);
  if (job.progress?.stage) ctx.onProgress?.(job.progress.stage, job.progress.ratio);
  while (job.status === 'queued' || job.status === 'running') {
    if (Date.now() - started > 15 * 60 * 1000)
      return {
        ok: false,
        text: `拆解还在跑（${job.progress?.stage ?? '处理中'}），超过 15 分钟先不等了；稍后可以用任务 ${jobId} 查。`,
        refs: [],
        cost: job.cost?.known ? job.cost : { value: null, known: false },
      };
    await new Promise((done) => setTimeout(done, 1200));
    job = await readDecomposition(db, decomposeDeps, ctx.account, jobId);
    if (job.progress?.stage) ctx.onProgress?.(job.progress.stage, job.progress.ratio);
  }
  if (job.status !== 'succeeded')
    return {
      ok: false,
      text: `拆解没成：${job.error?.message ?? '未知原因'}`,
      refs: [],
      // 拆解中途可能已经调过视觉模型：费用未知就保留峰值预留，不按 0 退。
      cost: job.cost.known ? job.cost : { value: null, known: false },
    };
  const ids = Object.values(job.assetIds).filter((id): id is string => Boolean(id));
  return {
    ok: true,
    text: `拆解完成（任务 ${jobId}），产出 ${ids.length} 份公共库资产：${ids.map((id) => `vaultId=${id}`).join('、') || '没有新资产'}。`,
    refs: [],
    resultSummary: `拆解 ${sourceName} → ${ids.length} 份资产`,
    cost: job.cost,
    step: '拆解视频',
  };
}

async function executeTake(ctx: CompanionToolContext, input: Record<string, unknown>): Promise<{ ok?: boolean; text: string; refs?: BoardRef[]; resultSummary?: string; cost?: CreativeCny | null; step?: string }> {
  const video = ctx.vault.video;
  if (!video?.seedance) return { ok: false, text: '本机没配置出片平台（缺 ARK_API_KEY），这一镜现在出不了。', refs: [] };
  if (!ctx.db) return { ok: false, text: '控制面数据库连接没接上，出不了片。', refs: [] };
  const targetShots = await ctx.db.withAccount(ctx.account, async (client) => {
    const world = await loadWorld(client, ctx.account, ctx.dossier);
    return resolveTargetShots(world.document, input, ctx.context);
  });

  const savedLabels: string[] = [];
  const failedLabels: string[] = [];
  let costKnown = true;
  let totalCost = 0;
  let ranAny = false;

  for (const [index, shot] of targetShots.entries()) {
    ctx.onProgress?.(
      targetShots.length > 1
        ? `Seedance 批量出片（${index + 1}/${targetShots.length} · 镜 ${shot.n}）…`
        : `Seedance 正在生成第 ${shot.n} 镜…`,
      (index + 0.15) / targetShots.length,
    );
    try {
      const take = await ctx.db.withAccount(ctx.account, (client) => startTake(client, ctx.account, ctx.dossier, shot.id, {}));
      ranAny = true;
      await runTake({ db: ctx.db!, ...video }, ctx.account, ctx.dossier, take.id);
      const state = await ctx.db.withAccount(ctx.account, (client) => loadWorld(client, ctx.account, ctx.dossier));
      const final = ((state.document.takes ?? []) as typeof take[]).find((item) => item.id === take.id);
      if (final?.cost?.known && final.cost.value !== null) {
        totalCost += Number(final.cost.value);
      } else {
        costKnown = false;
      }
      if (!final || final.state !== 'saved') {
        failedLabels.push(`镜 ${shot.n}（${final?.failure ?? '出片平台没返回成片'}）`);
        continue;
      }
      // 50：刚出好的候选自动选为该镜当前片，紧接着就能直接拼成片
      await ctx.db
        .withAccount(ctx.account, (client) => selectTake(client, ctx.account, ctx.dossier, shot.id, final.id))
        .catch(() => undefined);
      savedLabels.push(`镜 ${shot.n}（候选 ${final.n}）`);
      ctx.onProgress?.(
        targetShots.length > 1
          ? `已完成 ${index + 1}/${targetShots.length} 镜（镜 ${shot.n} 已自动选片）`
          : `第 ${shot.n} 镜已完成并自动选片`,
        (index + 0.95) / targetShots.length,
      );
    } catch (error) {
      costKnown = false;
      const msg = error instanceof ApiFailure ? error.message : String((error as Error)?.message ?? error);
      failedLabels.push(`镜 ${shot.n}（${msg.slice(0, 140)}）`);
    }
  }

  const finalCost: CreativeCny = ranAny && costKnown ? { value: Math.round(totalCost * 1_000_000) / 1_000_000, known: true } : { value: null, known: false };
  const first = targetShots[0];
  const refs: BoardRef[] = first ? [{ kind: 'scene', workId: first.workId, sceneId: first.sceneId }] : [];
  if (!savedLabels.length)
    return {
      ok: false,
      text: `出片没成：${failedLabels.join('；')}`,
      refs,
      cost: finalCost,
    };
  if (failedLabels.length)
    return {
      ok: true,
      text: `已出好并自动选片：${savedLabels.join('、')}；以下未成：${failedLabels.join('；')}。`,
      refs,
      resultSummary: `出片：${savedLabels.join('、')}（${failedLabels.length} 镜失败）`,
      cost: finalCost,
      step: '批量镜头出片',
    };
  return {
    ok: true,
    text:
      savedLabels.length === 1
        ? `第 ${first!.n} 镜的 Seedance 视频出好了（已自动选片），可以播放或直接拼成片。`
        : `批量出片完成并已自动选片（${savedLabels.join('、')}），可以调 cut_scene 拼成整场粗剪。`,
    refs,
    resultSummary: `出片：${savedLabels.join('、')}`,
    cost: finalCost,
    step: savedLabels.length === 1 ? '镜头出片' : '批量镜头出片',
  };
}

// ── 50：多镜批量 3D 预演录制 + 零费拼成片 ───────────────

async function recordScenePreviews(ctx: CompanionToolContext, input: Record<string, unknown>): Promise<CompanionToolResult> {
  if (!ctx.db) return { ok: false, text: '控制面数据库连接没接上，录不了预演。', refs: [] };
  const world = await ctx.db.withAccount(ctx.account, (client) => loadWorld(client, ctx.account, ctx.dossier));
  const force = input.force === true;
  let scopeWorkId: string;
  let scopeSceneId: string;
  let wanted: Shot[];
  if (Array.isArray(input.shotIds) && input.shotIds.length) {
    wanted = resolveTargetShots(world.document, input, ctx.context);
    const scenes = new Set(wanted.map((s) => `${s.workId}|${s.sceneId}`));
    if (scenes.size > 1)
      return { ok: false, text: '一次批量录预演只能录同一场的镜头，请分场调用 record_scene_previews。', refs: [] };
    scopeWorkId = wanted[0]!.workId;
    scopeSceneId = wanted[0]!.sceneId;
  } else {
    const scope = resolveSceneScope(world.document, input, ctx.context);
    if (!scope.shots.length) return { ok: false, text: '这一场还没有镜头，先用 save_stage 拆出镜头。', refs: [] };
    scopeWorkId = scope.workId;
    scopeSceneId = scope.sceneId;
    wanted = scope.shots;
  }
  const toRecord = force ? wanted : wanted.filter((shot) => !shot.preview?.url);
  if (!toRecord.length) {
    return {
      ok: true,
      text: `这一场的 ${wanted.map((s) => `镜 ${s.n}`).join('、')} 都已经有 3D 预演片段了，可以直接出片。`,
      refs: [{ kind: 'scene', workId: scopeWorkId, sceneId: scopeSceneId }],
      step: '预演已就位',
    };
  }

  // PRD 51：按每镜所属地点分流——有 Blender 原件的镜头直接后台 EEVEE 全精度渲染（无需开 03 前台），旧白模镜头再交浏览器录屏
  const blenderPlaceIds = new Set(
    world.document.entities
      .filter((e) => e.kind === 'place' && Boolean(e.place?.blenderScene))
      .map((e) => e.id),
  );
  const blenderShots = toRecord.filter((shot) => blenderPlaceIds.has(shot.placeId));
  const webglShots = toRecord.filter((shot) => !blenderPlaceIds.has(shot.placeId));

  const blenderEngine: 'eevee' | 'cycles' = input.engine === 'cycles' ? 'cycles' : 'eevee';
  const blenderOutput: 'video' | 'still' = input.output === 'still' ? 'still' : 'video';
  const mesh2motion = ctx.vault.mesh2motion ?? { vaultCacheRoot: join(ctx.vault.mirrorRoot, 'mesh2motion') };
  const blenderDone: string[] = [];
  const blenderFailed: string[] = [];
  for (const shot of blenderShots) {
    try {
      await renderShotWithBlender(
        {
          db: ctx.db,
          vaultRoot: ctx.vault.root,
          mesh2motion,
          ...(ctx.vault.video?.ffmpegPath ? { ffmpegPath: ctx.vault.video.ffmpegPath } : {}),
        },
        { account: ctx.account, dossier: ctx.dossier, shotId: shot.id, engine: blenderEngine, output: blenderOutput, force },
      );
      blenderDone.push(`镜 ${shot.n}`);
    } catch (err) {
      blenderFailed.push(`镜 ${shot.n}（${String((err as Error)?.message ?? err).slice(0, 60)}）`);
    }
  }

  if (!webglShots.length) {
    const ok = blenderFailed.length === 0;
    const parts = [];
    if (blenderDone.length) parts.push(`Blender 全精度预演已完成：${blenderDone.join('、')}`);
    if (blenderFailed.length) parts.push(`失败：${blenderFailed.join('、')}`);
    return {
      ok,
      text: `${parts.join('；')}。`,
      refs: [{ kind: 'scene', workId: scopeWorkId, sceneId: scopeSceneId }],
      step: ok ? `Blender 预演 ${blenderDone.length} 镜` : '部分 Blender 预演失败',
    };
  }

  const beforeUrls = new Map(webglShots.map((shot) => [shot.id, shot.preview?.url ?? null]));
  const beforeAt = new Map(webglShots.map((shot) => [shot.id, shot.preview?.at ?? null]));
  const commandId = randomUUID();
  const cmd: CreativeDirectorCommandEvent = {
    runId: ctx.runId,
    commandId,
    action: 'record_previews',
    workId: scopeWorkId,
    sceneId: scopeSceneId,
    shotIds: webglShots.map((shot) => shot.id),
  };
  await ctx.db.withAccount(ctx.account, (client) =>
    appendEvents(client, { account: ctx.account, dossier: ctx.dossier }, [
      { type: 'creative.canvas', data: { face: 'video', workId: scopeWorkId, sceneId: scopeSceneId, shotId: webglShots[0]!.id, reason: '自动录制本场 3D 预演', runId: ctx.runId } },
      { type: 'creative.director_cmd', data: cmd },
    ]),
  );

  // 等待前端浏览器里的 03 分镜 3D 视口逐镜录完并上传（最多 110 秒）
  const deadline = Date.now() + 110_000;
  let pending = webglShots;
  while (Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 1500));
    const latest = await ctx.db.withAccount(ctx.account, (client) => loadWorld(client, ctx.account, ctx.dossier));
    const byId = new Map(shotsOfDocument(latest.document).map((shot) => [shot.id, shot]));
    pending = webglShots.filter((shot) => {
      const cur = byId.get(shot.id);
      const url = cur?.preview?.url ?? null;
      if (!url) return true;
      if (!force) return false;
      const at = cur?.preview?.at ?? null;
      return url === beforeUrls.get(shot.id) && at === beforeAt.get(shot.id);
    });
    if (!pending.length) {
      const allLabels = [...blenderDone, ...webglShots.map((s) => `镜 ${s.n}`)];
      const suffix = blenderFailed.length ? `；另有 Blender 失败：${blenderFailed.join('、')}` : '';
      return {
        ok: blenderFailed.length === 0,
        text: `已自动录完 ${allLabels.length} 镜的 3D 预演片段（${allLabels.join('、')}）${suffix}，现在可以直接批量出片。`,
        refs: [{ kind: 'scene', workId: scopeWorkId, sceneId: scopeSceneId }],
        step: `已录 ${allLabels.length} 镜预演`,
      };
    }
  }
  const doneCount = webglShots.length - pending.length + blenderDone.length;
  return {
    ok: false,
    text: `浏览器端 3D 录制超时（已录 ${doneCount}/${toRecord.length} 镜，还差 ${pending.map((s) => `镜 ${s.n}`).join('、')}）；请确认 03 分镜页保持在前台，或手动点顶栏「录未录预演」。`,
    refs: [{ kind: 'scene', workId: scopeWorkId, sceneId: scopeSceneId }],
  };
}

async function cutSceneTool(ctx: CompanionToolContext, input: Record<string, unknown>): Promise<CompanionToolResult> {
  if (!ctx.db) return { ok: false, text: '控制面数据库连接没接上，拼不了成片。', refs: [] };
  if (!ctx.vault.video) return { ok: false, text: '本机没配置视频合成通道（ffmpeg），拼不了成片。', refs: [] };
  const world = await ctx.db.withAccount(ctx.account, (client) => loadWorld(client, ctx.account, ctx.dossier));
  const scope = resolveSceneScope(world.document, input, ctx.context);
  const cut = await cutScene({ db: ctx.db, ...ctx.vault.video }, ctx.account, ctx.dossier, scope.workId, scope.sceneId);
  if (cut.file?.state !== 'saved' || !cut.file.url) {
    return {
      ok: false,
      text: `拼成片没成：${cut.file?.failure ?? '未知原因'}`,
      refs: [{ kind: 'scene', workId: scope.workId, sceneId: scope.sceneId }],
    };
  }
  const sec = cut.file.durationSec ? `（共 ${cut.file.durationSec.toFixed(1)} 秒）` : '';
  return {
    ok: true,
    text: `整场粗剪成片已拼好${sec}，包含 ${cut.shots.length} 个镜头，可在 03 分镜底部直接播放或下载。`,
    refs: [{ kind: 'scene', workId: scope.workId, sceneId: scope.sceneId }],
    step: '已拼成片',
  };
}

/** 确认卡 approve 与模式 A 自动放行共用这一套真实执行函数。 */
export function executePaidTool(
  ctx: CompanionToolContext,
  tool: string,
  args: Record<string, unknown>,
): Promise<{ ok?: boolean; text: string; refs?: BoardRef[]; resultSummary?: string; cost?: CreativeCny | null; step?: string }> {
  return executePaid(ctx, tool, args);
}

async function blenderBuildSceneTool(ctx: CompanionToolContext, input: Record<string, unknown>): Promise<CompanionToolResult> {
  if (!ctx.db) return { ok: false, text: '控制面数据库连接没接上，无法建 Blender 场景。', refs: [] };
  const world = await ctx.db.withAccount(ctx.account, (client) => loadWorld(client, ctx.account, ctx.dossier));
  const rawPlace = String(input.placeId ?? input.placeName ?? ctx.context.placeId ?? '').trim();
  const place = world.document.entities.find(
    (e) => e.kind === 'place' && (e.id === rawPlace || e.name === rawPlace || e.aliases.includes(rawPlace)),
  );
  if (!place || !place.place) return { ok: false, text: `找不到地点「${rawPlace || '未指定'}」，请先在世界观里建好该地点。`, refs: [] };
  const script = typeof input.script === 'string' ? input.script.trim() : '';
  const preset = input.preset === 'strong' ? ('strong' as BlenderModelPreset) : input.preset === 'normal' ? ('normal' as BlenderModelPreset) : undefined;
  const model = typeof input.model === 'string' && input.model.trim() ? input.model.trim() : undefined;
  const instructions = typeof input.instructions === 'string' && input.instructions.trim() ? input.instructions.trim() : undefined;
  if (!script || input.useBlenderModel === true || preset || model) {
    if (!ctx.vault.settings) {
      return { ok: false, text: '本机模型设置未就绪，无法委托专用建景大模型，请直接传入 script。', refs: [] };
    }
    const generated = await generatePlaceBlenderScene(
      { db: ctx.db, settings: ctx.vault.settings, vision: ctx.vault.vision ?? null },
      {
        account: ctx.account,
        dossier: ctx.dossier,
        placeId: place.id,
        ...(preset ? { preset } : {}),
        ...(model ? { model } : {}),
        ...(instructions ? { instructions } : {}),
      },
    );
    const s = generated.blenderScene;
    return {
      ok: true,
      text: `已用建景模型 ${generated.modelRef}（结合地点信息与实景参考）+ 本机 Blender 构建「${place.name}」高精度 3D 场景 v${s.version}（原件 ${s.sourcePolyCount} 面，网页低模代理 ${s.previewPolyCount} 面 / ${(s.previewBytes / 1024).toFixed(0)} KB）。校验图：${generated.checkUrl}，原件可随时下载。`,
      refs: [{ kind: 'entity', id: place.id }],
      step: `Blender 建景 v${s.version}（${generated.modelRef.split('/').pop()}）`,
    };
  }
  const curVer = place.place.blenderScene?.version ?? 0;
  const mode: 'create' | 'edit' = input.mode === 'edit' ? 'edit' : input.mode === 'create' ? 'create' : curVer > 0 ? 'edit' : 'create';
  const expectedVersion = typeof input.expectedVersion === 'number' ? input.expectedVersion : mode === 'create' ? 0 : curVer;
  const built = await buildPlaceBlenderScene(
    { db: ctx.db },
    { account: ctx.account, dossier: ctx.dossier, placeId: place.id, mode, expectedVersion, script },
  );
  const s = built.blenderScene;
  return {
    ok: true,
    text: `已用本机 Blender 构建「${place.name}」高精度 3D 场景 v${s.version}（原件 ${s.sourcePolyCount} 面，网页低模代理 ${s.previewPolyCount} 面 / ${(s.previewBytes / 1024).toFixed(0)} KB，零费用）。校验图：${built.checkUrl}，原件可随时下载。`,
    refs: [{ kind: 'entity', id: place.id }],
    step: `Blender 建景 v${s.version}`,
  };
}

async function blenderRenderPreviewTool(ctx: CompanionToolContext, input: Record<string, unknown>): Promise<CompanionToolResult> {
  if (!ctx.db) return { ok: false, text: '控制面数据库连接没接上，无法渲染预演。', refs: [] };
  const world = await ctx.db.withAccount(ctx.account, (client) => loadWorld(client, ctx.account, ctx.dossier));
  const engine = input.engine === 'cycles' ? 'cycles' : 'eevee';
  const output = input.output === 'still' ? 'still' : 'video';
  const force = input.force === true;

  const mesh2motion = ctx.vault.mesh2motion ?? { vaultCacheRoot: join(ctx.vault.mirrorRoot, 'mesh2motion') };
  if (input.shotId) {
    const targets = resolveTargetShots(world.document, { shotId: input.shotId, workId: input.workId, sceneId: input.sceneId }, ctx.context);
    const shot = targets[0]!;
    const res = await renderShotWithBlender(
      {
        db: ctx.db,
        vaultRoot: ctx.vault.root,
        mesh2motion,
        ...(ctx.vault.video?.ffmpegPath ? { ffmpegPath: ctx.vault.video.ffmpegPath } : {}),
      },
      { account: ctx.account, dossier: ctx.dossier, shotId: shot.id, engine, output, force },
    );
    return {
      ok: true,
      text:
        output === 'still'
          ? `已用 Blender（${res.engine}）渲染第 ${res.shotN} 镜单帧校验图：${res.stillUrl}（¥0）。`
          : `已用 Blender（${res.engine}）从全精度原件渲染第 ${res.shotN} 镜预演视频并写入 03 分镜（¥0），可直接用于 Seedance 出片。`,
      refs: [{ kind: 'scene', workId: shot.workId, sceneId: shot.sceneId }],
      step: `Blender 渲染镜 ${res.shotN}`,
    };
  }
  return await recordScenePreviews(ctx, { ...input, engine, output, force });
}

async function executeScoutRealLocationPaid(
  ctx: CompanionToolContext,
  input: Record<string, unknown>,
): Promise<{ ok?: boolean; text: string; refs?: BoardRef[]; resultSummary?: string; cost?: CreativeCny | null; step?: string }> {
  if (!ctx.db) return { ok: false, text: '控制面数据库连接没接上，无法启动群研采景。', refs: [] };
  const query = typeof input.query === 'string' ? input.query.trim() : undefined;
  const placeIds = Array.isArray(input.placeIds)
    ? [...new Set(input.placeIds.map((x) => String(x).trim()).filter(Boolean))]
    : undefined;
  const includeVideo = input.includeVideo === true;
  const videoUrls = Array.isArray(input.videoUrls)
    ? input.videoUrls.map((x) => String(x).trim()).filter(Boolean)
    : undefined;
  const maxImagesPerPlace = typeof input.maxImagesPerPlace === 'number' ? input.maxImagesPerPlace : undefined;
  const requestedCost =
    typeof input.maxCostCny === 'number' && Number.isFinite(input.maxCostCny) && input.maxCostCny > 0
      ? Math.min(50, input.maxCostCny)
      : 12;
  const engine = input.engine === 'legacy' ? 'legacy' : input.engine === 'swarm_v2' ? 'swarm_v2' : 'auto';
  const mode = input.mode === 'supplement' ? 'supplement' : 'discovery';
  const missingAngles = Array.isArray(input.missingAngles)
    ? input.missingAngles.map((x) => String(x).trim()).filter(Boolean)
    : undefined;
  const spaceType: PlaceSpaceType | undefined =
    input.spaceType === 'indoor' || input.spaceType === 'outdoor' || input.spaceType === 'mixed'
      ? input.spaceType
      : undefined;

  const useSwarmV2 =
    Boolean(ctx.vault.swarm) &&
    engine !== 'legacy' &&
    !(videoUrls && videoUrls.length > 0) &&
    (engine === 'swarm_v2' || mode === 'supplement' || Boolean(missingAngles?.length));

  if (useSwarmV2) {
    const started = await startCreativePlaceScoutSwarm(
      {
        db: ctx.db,
        swarm: ctx.vault.swarm!,
        ...(ctx.vault.swarmDriver ? { driver: ctx.vault.swarmDriver } : {}),
      },
      {
        account: ctx.account,
        dossier: ctx.dossier,
        mode,
        ...(placeIds?.length ? { placeIds } : {}),
        ...(query ? { query } : {}),
        ...(spaceType ? { spaceType } : {}),
        ...(missingAngles?.length ? { missingAngles } : {}),
        includeVideo,
        ...(maxImagesPerPlace !== undefined ? { maxImagesPerPlace } : {}),
        maxCny: requestedCost,
      },
    );
    const summary = `已派出群研 v2「creative.place_scout（${started.mode}）」委托（delegationId=${started.delegationId}，runId=${started.runId}，上限 ¥${requestedCost.toFixed(2)}）`;
    return {
      ok: true,
      text: `${summary}，将复用社媒总线、高德 POI 与机械探针采集平面/尺度 PDF（若有）、高清多视角实拍图与漫游视频；完成后可调用 applyDelegationId="${started.delegationId}" 直接从本机 Evidence Pack 流式回写入厅。`,
      resultSummary: summary,
      refs: [],
      step: `群研 v2 采景（${started.mode}）`,
    };
  }

  const started = await startScoutWebJob(
    {
      db: ctx.db,
      vision: requestedCost > 0 ? (ctx.vault.vision ?? null) : null,
      ...(ctx.vault.video?.ffmpegPath ? { ffmpegPath: ctx.vault.video.ffmpegPath } : {}),
      ...(ctx.vault.download ? { download: ctx.vault.download } : {}),
      ...(ctx.vault.downloadFn ? { downloadFn: ctx.vault.downloadFn } : {}),
    },
    {
      account: ctx.account,
      dossier: ctx.dossier,
      ...(query ? { query } : {}),
      ...(placeIds?.length ? { placeIds } : {}),
      includeVideo,
      ...(videoUrls?.length ? { videoUrls } : {}),
      ...(maxImagesPerPlace !== undefined ? { maxImagesPerPlace } : {}),
      maxCostCny: requestedCost,
    },
  );
  const summary = `已派出 ${started.job.workers.length} 组采景任务（jobId=${started.jobId}）`;
  return {
    ok: true,
    text: `${summary}，正在后台搜集公开实景图${includeVideo || videoUrls?.length ? '与视频抽帧' : ''}并自动归类到对应地点。`,
    resultSummary: summary,
    refs: [],
    step: `群研采景（${started.job.workers.length} 组）`,
  };
}

async function executeCustomResearchPaid(
  ctx: CompanionToolContext,
  input: Record<string, unknown>,
): Promise<{ ok?: boolean; text: string; refs?: BoardRef[]; resultSummary?: string; cost?: CreativeCny | null; step?: string }> {
  if (!ctx.db || !ctx.vault.swarm) {
    return { ok: false, text: '群研 v2 服务尚未接上，无法发起定制群研。', refs: [] };
  }
  const objective = str(input.objective);
  if (!objective) return { ok: false, text: '缺少调研目标（objective）。', refs: [] };
  const mode = input.mode === 'audit' || input.mode === 'supplement' ? input.mode : 'discovery';
  const expectedOutput = str(input.expectedOutput) || undefined;
  const allowedAssetKinds = new Set([
    'direct_pdf',
    'git_repo',
    'captioned_video',
    'high_res_image',
    'geo_point',
    'readable_webpage',
  ]);
  const assetKinds = Array.isArray(input.assetKinds)
    ? (input.assetKinds.filter((k): k is string => typeof k === 'string' && allowedAssetKinds.has(k)) as any[])
    : undefined;
  const maxCny =
    typeof input.maxCostCny === 'number' && Number.isFinite(input.maxCostCny) && input.maxCostCny > 0
      ? Math.min(50, input.maxCostCny)
      : 15;
  const minutes =
    typeof input.minutes === 'number' && Number.isFinite(input.minutes) && input.minutes >= 5
      ? Math.min(60, Math.round(input.minutes))
      : undefined;

  const started = await startCreativeCustomResearchSwarm(
    {
      db: ctx.db,
      swarm: ctx.vault.swarm,
      ...(ctx.vault.swarmDriver ? { driver: ctx.vault.swarmDriver } : {}),
    },
    {
      account: ctx.account,
      dossier: ctx.dossier,
      objective,
      mode,
      ...(expectedOutput ? { expectedOutput } : {}),
      ...(assetKinds?.length ? { assetKinds } : {}),
      maxCny,
      ...(minutes !== undefined ? { minutes } : {}),
    },
  );
  const summary = `已立定制群研契约（${started.contractSource} · ${started.mode}，delegationId=${started.delegationId}，runId=${started.runId}，上限 ¥${maxCny.toFixed(2)}）`;
  return {
    ok: true,
    text: `${summary}，正在后台全自动执行；完成后可调用 swarm_custom_research(action="status", delegationId="${started.delegationId}") 读取完整结构化交付与证据包。`,
    resultSummary: summary,
    refs: [],
    step: `定制群研（${started.mode}）`,
  };
}

async function swarmCustomResearchTool(
  ctx: CompanionToolContext,
  input: Record<string, unknown>,
): Promise<CompanionToolResult> {
  if (!ctx.db || !ctx.vault.swarm) {
    return { ok: false, text: '群研 v2 服务尚未接上，无法查询或发起定制群研。', refs: [] };
  }
  const action = input.action === 'status' ? 'status' : 'start';
  if (action === 'status') {
    const listed = await listCreativeSwarmDelegations(
      {
        db: ctx.db,
        swarm: ctx.vault.swarm,
        ...(ctx.vault.swarmDriver ? { driver: ctx.vault.swarmDriver } : {}),
      },
      ctx.account,
      ctx.dossier,
    );
    const wantedId = str(input.delegationId);
    const picked = wantedId ? listed.items.filter((x) => x.delegationId === wantedId) : listed.items.slice(0, 5);
    if (!picked.length) {
      return { ok: true, text: '当前创作档案还没有群研委托记录。', refs: [] };
    }
    const lines = picked.map((it) => {
      const hasData = it.contractResult?.data != null;
      const errs = it.contractResult?.schemaErrors ?? [];
      const dataPreview = hasData ? JSON.stringify(it.contractResult!.data).slice(0, 1200) : '暂无结构化交付';
      return `- delegationId=${it.delegationId}｜runId=${it.runId ?? 'none'}｜state=${it.state}/${it.runState ?? '?'}｜archive=${it.archiveState ?? 'none'}｜schemaErrors=${errs.length}\n  交付预览：${dataPreview}`;
    });
    return { ok: true, text: lines.join('\n'), refs: [], step: '查群研委托进度' };
  }

  const objective = str(input.objective);
  if (!objective) return { ok: false, text: '缺少调研目标（objective）。', refs: [] };
  const budgetCny =
    typeof input.maxCostCny === 'number' && Number.isFinite(input.maxCostCny) && input.maxCostCny > 0
      ? Math.min(50, input.maxCostCny)
      : 15;
  const mode = input.mode === 'audit' || input.mode === 'supplement' ? input.mode : 'discovery';
  const outcome = await paidGate(
    { client: ctx.client, db: ctx.db, account: ctx.account, dossier: ctx.dossier, runId: ctx.runId },
    {
      tool: 'swarm_custom_research',
      title: `定制群研契约（${mode} · 上限 ¥${budgetCny.toFixed(2)}）`,
      detail: `通过 create_contract 现场定制 Swarm v2 契约并执行：${objective.slice(0, 120)}`,
      estimatedMaxCny: budgetCny,
      args: { ...input, mode, maxCostCny: budgetCny },
    },
    async () => executeCustomResearchPaid(ctx, { ...input, mode, maxCostCny: budgetCny }),
  );
  return { ok: outcome.ok, text: outcome.text, refs: outcome.refs, ...(outcome.step ? { step: outcome.step } : {}) };
}

async function scoutRealLocationTool(ctx: CompanionToolContext, input: Record<string, unknown>): Promise<CompanionToolResult> {
  if (!ctx.db) return { ok: false, text: '控制面数据库连接没接上，无法启动群研采景。', refs: [] };

  // Swarm v2 回写：直接消费已完成委托的 ContractResult + Evidence Pack 本机图片流写入地点
  const applyDelegationId = typeof input.applyDelegationId === 'string' ? input.applyDelegationId.trim() : '';
  if (applyDelegationId) {
    if (!ctx.vault.swarm) return { ok: false, text: '群研 v2 服务未启用，无法回写证据包。', refs: [] };
    const applied = await applyPlaceScoutDelegation(
      {
        db: ctx.db,
        swarm: ctx.vault.swarm,
        ...(ctx.vault.swarmDriver ? { driver: ctx.vault.swarmDriver } : {}),
        ...(ctx.vault.download ? { download: ctx.vault.download } : {}),
        ...(ctx.vault.downloadFn ? { downloadFn: ctx.vault.downloadFn } : {}),
        ...(ctx.vault.video?.ffmpegPath ? { ffmpegPath: ctx.vault.video.ffmpegPath } : {}),
      },
      {
        account: ctx.account,
        dossier: ctx.dossier,
        delegationId: applyDelegationId,
        relayVideos: input.includeVideo === true,
      },
    );
    return {
      ok: true,
      text: `已从群研 v2 证据包（v${applied.version}）零外网重抓回写：入厅 ${applied.imagesImported} 张实景图（按 sha256 去重 ${applied.imagesDeduplicated} 张，待认领 ${applied.unmatchedImported} 张），更新房间尺度 ${applied.roomsUpdated.length} 处、地理坐标 ${applied.geosUpdated.length} 处${applied.videosRelayed ? `，接力抽帧视频 ${applied.videosRelayed} 条` : ''}。`,
      refs: [],
      step: `回写实景 ${applied.imagesImported} 张`,
    };
  }

  const query = typeof input.query === 'string' ? input.query.trim() : undefined;
  const placeIds = Array.isArray(input.placeIds)
    ? [...new Set(input.placeIds.map((x) => String(x).trim()).filter(Boolean))]
    : undefined;
  const includeVideo = input.includeVideo === true;
  const videoUrls = Array.isArray(input.videoUrls)
    ? input.videoUrls.map((x) => String(x).trim()).filter(Boolean)
    : undefined;
  const maxImagesPerPlace = typeof input.maxImagesPerPlace === 'number' ? input.maxImagesPerPlace : undefined;
  const requestedCost = typeof input.maxCostCny === 'number' && Number.isFinite(input.maxCostCny) && input.maxCostCny > 0 ? Math.min(50, input.maxCostCny) : 0;
  const engine = input.engine === 'legacy' ? 'legacy' : input.engine === 'swarm_v2' ? 'swarm_v2' : 'auto';
  const mode = input.mode === 'supplement' ? 'supplement' : 'discovery';
  const missingAngles = Array.isArray(input.missingAngles)
    ? input.missingAngles.map((x) => String(x).trim()).filter(Boolean)
    : undefined;
  const spaceType: PlaceSpaceType | undefined =
    input.spaceType === 'indoor' || input.spaceType === 'outdoor' || input.spaceType === 'mixed'
      ? input.spaceType
      : undefined;

  // 优先走 Swarm v2（当底座启用且未指定 legacy / 明确直传 videoUrls 时）
  const useSwarmV2 =
    Boolean(ctx.vault.swarm) &&
    engine !== 'legacy' &&
    !(videoUrls && videoUrls.length > 0) &&
    (engine === 'swarm_v2' || mode === 'supplement' || Boolean(missingAngles?.length));
  if (useSwarmV2) {
    const budgetCny = requestedCost > 0 ? requestedCost : 3;
    const launchSwarm = async (approvedBudget: number) => {
      const started = await startCreativePlaceScoutSwarm(
        {
          db: ctx.db!,
          swarm: ctx.vault.swarm!,
          ...(ctx.vault.swarmDriver ? { driver: ctx.vault.swarmDriver } : {}),
        },
        {
          account: ctx.account,
          dossier: ctx.dossier,
          mode,
          ...(placeIds?.length ? { placeIds } : {}),
          ...(query ? { query } : {}),
          ...(spaceType ? { spaceType } : {}),
          ...(missingAngles?.length ? { missingAngles } : {}),
          includeVideo,
          ...(maxImagesPerPlace !== undefined ? { maxImagesPerPlace } : {}),
          maxCny: approvedBudget,
        },
      );
      return {
        ok: true,
        text: `已通过群研 v2 底座派出「creative.place_scout（${started.mode}）」委托（delegationId=${started.delegationId}，runId=${started.runId}，上限 ¥${approvedBudget.toFixed(2)}），将复用社媒总线、高德 POI 与机械探针采集高清实景图、地理定位和建筑尺度，完成后可调用 applyDelegationId="${started.delegationId}" 直接从本机 Evidence Pack 流式回写入厅。`,
        refs: [],
        step: `群研 v2 采景（${started.mode}）`,
      };
    };
    const outcome = await paidGate(
      { client: ctx.client, db: ctx.db, account: ctx.account, dossier: ctx.dossier, runId: ctx.runId },
      {
        tool: 'scout_real_location',
        title: `群研 v2 实景采景（${mode} · 上限 ¥${budgetCny.toFixed(2)}）`,
        detail: `派出 Swarm v2 采集${query ? `「${query}」` : '当前地点'}高清多视角实拍图、定位与尺度`,
        estimatedMaxCny: budgetCny,
        args: { ...input, engine: 'swarm_v2', mode, maxCostCny: budgetCny },
      },
      async () => launchSwarm(budgetCny),
    );
    return { ok: outcome.ok, text: outcome.text, refs: outcome.refs, ...(outcome.step ? { step: outcome.step } : {}) };
  }

  const launch = async (approvedBudget: number) => {
    const started = await startScoutWebJob(
      {
        db: ctx.db!,
        vision: approvedBudget > 0 ? (ctx.vault.vision ?? null) : null,
        ...(ctx.vault.video?.ffmpegPath ? { ffmpegPath: ctx.vault.video.ffmpegPath } : {}),
        ...(ctx.vault.download ? { download: ctx.vault.download } : {}),
        ...(ctx.vault.downloadFn ? { downloadFn: ctx.vault.downloadFn } : {}),
      },
      {
        account: ctx.account,
        dossier: ctx.dossier,
        ...(query ? { query } : {}),
        ...(placeIds?.length ? { placeIds } : {}),
        includeVideo,
        ...(videoUrls?.length ? { videoUrls } : {}),
        ...(maxImagesPerPlace !== undefined ? { maxImagesPerPlace } : {}),
        maxCostCny: approvedBudget,
      },
    );
    return {
      ok: true,
      text: `已派出 ${started.job.workers.length} 个群研采景 worker（jobId=${started.jobId}），正在后台搜集公开实景图${includeVideo || videoUrls?.length ? '与视频抽帧' : ''}并自动归类到对应地点（${approvedBudget > 0 ? `VLM 视觉归类上限 ¥${approvedBudget.toFixed(2)}` : '免费检索与按地名降级归类'}）。`,
      refs: [],
      step: `群研采景（${started.job.workers.length} 组）`,
    };
  };

  // 付费视觉归类必须过 paidGate；未批准或超限时退回免费检索（不绕过预算门）
  if (requestedCost > 0) {
    const outcome = await paidGate(
      { client: ctx.client, db: ctx.db, account: ctx.account, dossier: ctx.dossier, runId: ctx.runId },
      {
        tool: 'scout_real_location',
        title: `群研实景采集与视觉归类（上限 ¥${requestedCost.toFixed(2)}）`,
        detail: `搜集${query ? `「${query}」` : '当前世界地点'}公开实拍图并用视觉模型归类`,
        estimatedMaxCny: requestedCost,
        args: { ...input, maxCostCny: requestedCost },
      },
      async () => launch(requestedCost),
    );
    return { ok: outcome.ok, text: outcome.text, refs: outcome.refs, ...(outcome.step ? { step: outcome.step } : {}) };
  }
  return launch(0);
}

async function inspectPlaceRefsTool(ctx: CompanionToolContext, input: Record<string, unknown>): Promise<CompanionToolResult> {
  const world = await loadWorld(ctx.client, ctx.account, ctx.dossier);
  const lines: string[] = [];

  const jobId = typeof input.jobId === 'string' ? input.jobId.trim() : '';
  if (jobId) {
    const job = getScoutJob(ctx.account, ctx.dossier, jobId);
    if (!job) {
      lines.push(`采景任务 ${jobId}：未找到（可能已清理或后端重启过）。`);
    } else {
      const workerSummary = job.workers
        .map((w) => `${w.name || w.placeId || 'worker'}: ${w.phase}（已归类 ${w.matched} / 待认领 ${w.unmatched} / 重复 ${w.duplicates}${w.error ? ` / 错误：${w.error}` : ''}）`)
        .join('；');
      lines.push(`采景任务 ${job.jobId} 状态：${job.status}${workerSummary ? `｜${workerSummary}` : ''}${job.warnings.length ? `｜提示：${job.warnings.join('；')}` : ''}`);
    }
  }

  const places = world.document.entities.filter((e) => e.kind === 'place');
  const rawPlace = String(input.placeId ?? input.placeName ?? ctx.context.placeId ?? '').trim();
  const place = rawPlace
    ? places.find((e) => e.id === rawPlace || e.name === rawPlace || e.aliases.includes(rawPlace))
    : undefined;
  const unmatchedCount = world.document.unmatched?.length ?? 0;

  if (!place || !place.place) {
    if (rawPlace) lines.push(`找不到地点「${rawPlace}」。当前世界观地点与实景参考统计：`);
    else lines.push('当前世界观各地点实景参考统计（可传 placeId 或地名查看具体图片）：');
    for (const p of places) {
      const n = p.place?.refs?.length ?? 0;
      const bv = p.place?.blenderScene ? `Blender v${p.place.blenderScene.version}` : '暂无 Blender';
      lines.push(`- ${p.name}（placeId=${p.id}）：实景参考 ${n} 张，${bv}`);
    }
    if (unmatchedCount > 0) lines.push(`- 待认领图集：${unmatchedCount} 张`);
    return { ok: true, text: lines.join('\n'), refs: [], step: '查实景参考清单' };
  }

  const refs = place.place.refs ?? [];
  const bs = place.place.blenderScene;
  lines.push(
    `地点「${place.name}」（placeId=${place.id}，${bs ? `Blender v${bs.version}` : '暂无 Blender 3D 场景'}）：实景参考 ${refs.length} 张${unmatchedCount > 0 ? `（全档案另有待认领 ${unmatchedCount} 张）` : ''}。`,
  );
  if (!refs.length) {
    const othersWithRefs = places.filter((p) => p.id !== place.id && (p.place?.refs?.length ?? 0) > 0);
    if (othersWithRefs.length) {
      lines.push(`其他已有实景参考的地点：${othersWithRefs.map((p) => `${p.name}(${p.place!.refs!.length}张)`).join('、')}。`);
    }
    return {
      ok: true,
      text: lines.join('\n'),
      refs: [{ kind: 'entity', id: place.id }],
      step: `查实景参考：${place.name}（0 张）`,
    };
  }

  refs.forEach((r, idx) => {
    const meta = [
      r.kind === 'video' ? `完整实拍视频${r.durationSec ? `(${Math.round(r.durationSec)}s)` : ''}` : r.kind === 'video_frame' ? '视频抽帧' : '照片',
      r.angle ? `视角:${r.angle}` : '',
      r.lighting ? `光线:${r.lighting}` : '',
      r.width && r.height ? `${r.width}×${r.height}` : '',
    ]
      .filter(Boolean)
      .join(' · ');
    lines.push(`${idx + 1}. [${r.id}] ${r.caption || r.title || '未命名实景图'}（${meta}）`);
    if (r.architectureNotes) lines.push(`   建筑笔记：${r.architectureNotes}`);
  });

  const includeVisual = input.includeVisual !== false;
  const maxImages = Math.min(4, Math.max(1, Number(input.maxImages ?? 3) || 3));
  const direct = input.__directImage === true;
  if (includeVisual && (direct || ctx.vault.vision)) {
    const loaded: { idx: number; caption: string; buf: Buffer }[] = [];
    for (let i = 0; i < Math.min(refs.length, maxImages); i++) {
      const ref = refs[i]!;
      const imgFileId = ref.kind === 'video' ? ref.posterFileId : ref.fileId;
      if (!imgFileId) continue;
      try {
        const raw = await readImage(ctx.client, { account: ctx.account, fileId: imgFileId });
        const thumb = await sharp(raw.bytes, { failOn: 'none' })
          .resize({ width: 768, height: 768, fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 82 })
          .toBuffer();
        loaded.push({ idx: i + 1, caption: ref.caption || ref.title || `图 ${i + 1}`, buf: thumb });
      } catch {
        // 单张缺盘跳过，不阻断其余参考图
      }
    }
    if (direct && loaded.length > 0) {
      return {
        ok: true,
        text: lines.join('\n'),
        refs: [{ kind: 'entity', id: place.id }],
        step: `看实景参考：${place.name}`,
        image: { mime: 'image/jpeg', base64: loaded[0]!.buf.toString('base64') },
      };
    }
    if (ctx.vault.vision && loaded.length > 0) {
      const question = typeof input.question === 'string' && input.question.trim()
        ? input.question.trim()
        : '请面向 Blender 3D 场景重建，逐项精准拆解画面中的真实建筑/空间结构：1) 整体体量、轮廓与翼楼/屋顶几何形态；2) 立面材质、开窗/幕墙肌理与主色调；3) 场地布局（广场、水面、栈道、绿化、入口台阶、周边环境）与相对尺度比例；4) 标志性视觉锚点与光影氛围。严格只写图里看得到的内容，不要编造。';
      const content: VisionPart[] = [
        { type: 'text', text: `你正在为地点「${place.name}」读取 ${loaded.length} 张实景参考图，请简明准确地输出可直接指导 3D 建模的视觉拆解：\n要求：${question}` },
      ];
      for (const item of loaded) {
        content.push({ type: 'text', text: `参考图 ${item.idx}（${item.caption}）：` });
        content.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${item.buf.toString('base64')}` } });
      }
      try {
        const vis = await visionChat(ctx.vault.vision, {
          content,
          maxTokens: 900,
          temperature: 0.2,
          timeoutMs: 45_000,
          noThink: true,
        });
        const known = vis.inputTokens !== null && vis.outputTokens !== null;
        await ctx.client
          .query(
            `insert into usage_record(id,account_id,dossier_id,run_id,provider,model,known,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_cny,purpose,note)
             values(gen_random_uuid(),$1,$2,$3,'volcengine-ark',$4,$5,$6,$7,null,null,null,'creative_image',$8)`,
            [
              ctx.account,
              ctx.dossier,
              ctx.runId || null,
              ctx.vault.vision.model ?? 'doubao-seed-2-1-pro-260915',
              known,
              vis.inputTokens,
              vis.outputTokens,
              `看实景参考：${place.name}`,
            ],
          )
          .catch(() => undefined);
        if (vis.text.trim()) {
          lines.push('', '【实景图视觉拆解】', vis.text.trim());
        }
      } catch (err) {
        lines.push(`（视觉读图暂时失败：${String((err as Error)?.message ?? err).slice(0, 120)}，以上为已存文字标注）`);
      }
    }
  }

  return {
    ok: true,
    text: lines.join('\n'),
    refs: [{ kind: 'entity', id: place.id }],
    step: `看实景参考：${place.name}`,
  };
}

// ── 空间导航 / 参考运镜重映射 / 三帧快速视觉自检 ──────────────

async function resolveStagePlace(
  ctx: CompanionToolContext,
  input: Record<string, unknown>,
  world: Awaited<ReturnType<typeof loadWorld>>,
) {
  const places = world.document.entities.filter((e) => e.kind === 'place');
  let rawPlace = str(input.placeId) || str(input.placeName);
  if (!rawPlace && (str(input.shotId) || ctx.context.shotId)) {
    const shotRef = str(input.shotId) || ctx.context.shotId || '';
    try {
      const sh = findShot(world.document, shotRef, {
        ...(ctx.context.workId ? { workId: ctx.context.workId } : {}),
        ...(ctx.context.sceneId ? { sceneId: ctx.context.sceneId } : {}),
      });
      rawPlace = sh.placeId;
    } catch {
      // fall through
    }
  }
  if (!rawPlace) rawPlace = ctx.context.placeId || '';
  const place = rawPlace
    ? places.find((e) => e.id === rawPlace || e.name === rawPlace || e.aliases.includes(rawPlace))
    : places.find((e) => Boolean(e.place?.blenderScene)) ?? places[0];
  return place ?? null;
}

async function ensurePlaceStageMeta(
  ctx: CompanionToolContext,
  world: Awaited<ReturnType<typeof loadWorld>>,
  place: NonNullable<Awaited<ReturnType<typeof resolveStagePlace>>>,
  opts: { needMap?: boolean } = {},
): Promise<{
  stageMeta: StageMeta | null;
  bounds: { min: V3; max: V3 } | null;
  room: { outline: [number, number][]; height: number } | null;
  extractedNow: boolean;
  topdownBase64: string | null;
}> {
  const placeDetail = place.place;
  if (!placeDetail) {
    return { stageMeta: null, bounds: null, room: null, extractedNow: false, topdownBase64: null };
  }
  const bs = placeDetail.blenderScene ?? null;
  const room = placeDetail.room ?? null;
  if (!bs) {
    return { stageMeta: null, bounds: null, room, extractedNow: false, topdownBase64: null };
  }
  const hasMap = Boolean(bs.stageMeta?.mapFileId && bs.stageMeta?.navGrid);
  if (bs.stageMeta && bs.stageMeta.navGrid && (!opts.needMap || hasMap)) {
    let topdownBase64: string | null = null;
    if (opts.needMap && bs.stageMeta.mapFileId) {
      try {
        const img = await readImage(ctx.client, { account: ctx.account, fileId: bs.stageMeta.mapFileId });
        topdownBase64 = img.bytes.toString('base64');
      } catch {
        topdownBase64 = null;
      }
    }
    return { stageMeta: bs.stageMeta, bounds: bs.bounds ?? null, room, extractedNow: false, topdownBase64 };
  }
  try {
    const file = await readImage(ctx.client, { account: ctx.account, fileId: bs.blendFileId });
    const spaceType =
      room || /展厅|大厅|馆内|室内|序厅|走廊|教室|书房|卧室|客厅|餐厅/.test(place.name) ? 'indoor' : 'outdoor';
    const extracted = await extractBlendStageMeta(new Uint8Array(file.bytes), spaceType);
    const baseMeta = extracted.stageMeta ?? bs.stageMeta ?? null;
    if (baseMeta) {
      let mapFileId = extracted.topdownMapJpeg ? null : (baseMeta.mapFileId ?? null);
      let mapSummary = extracted.topdownMapJpeg ? null : (baseMeta.mapSummary ?? null);
      let topdownBase64: string | null = null;
      if (extracted.topdownMapJpeg) {
        topdownBase64 = extracted.topdownMapJpeg.toString('base64');
        const saved = await saveImage(ctx.client, {
          account: ctx.account,
          dossier: ctx.dossier,
          bytes: new Uint8Array(extracted.topdownMapJpeg),
          mime: 'image/jpeg',
          width: 960,
          height: 820,
        }).catch(() => null);
        if (saved) mapFileId = saved.fileId;
        if (!mapSummary && ctx.vault.vision) {
          try {
            const vis = await visionChat(ctx.vault.vision, {
              content: [
                {
                  type: 'text',
                  text: `这是一张带米制坐标网格（X 东西向、Z 南北向，单位米，红虚框=刚体展台/墙柱，橙色圆点=地标编号）的「${place.name}」切顶俯视平面图。请用 4–6 行极简中文直接给出可供导演排人物长走位的空间导览：1) 哪几条地面走廊完全畅通、大致 X/Z 坐标范围（避开红框与展台）；2) 沿走廊从一端到另一端依次能看到哪几个核心展品/展柜（标出展品名与大约 [x, z] 坐标，供人物停驻 lookAt）；3) 推荐的一条不穿模从头走到尾的安全走位坐标序列（3–5 个关键坐标点）。只读图上清晰可见的走廊与刻度，绝不编造。`,
                },
                { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${topdownBase64}` } },
              ],
              maxTokens: 420,
              temperature: 0.1,
              timeoutMs: 35_000,
              noThink: true,
            });
            if (vis.text.trim()) mapSummary = vis.text.trim();
          } catch {
            // 视觉读平面图可选
          }
        }
      }
      const nextMeta: StageMeta = {
        ...baseMeta,
        ...(mapFileId ? { mapFileId } : {}),
        ...(mapSummary ? { mapSummary } : {}),
      };
      const nextBs = {
        ...bs,
        ...(extracted.bounds ? { bounds: extracted.bounds } : {}),
        stageMeta: nextMeta,
      };
      await applyBatch(ctx.client, ctx.account, ctx.dossier, {
        baseRevision: world.revision,
        actor: 'agent',
        note: `自动提取 ${place.name} 的俯视网格图与物理障碍元数据`,
        ops: [{ op: 'entity.update', id: place.id, patch: { place: { ...placeDetail, blenderScene: nextBs } } }],
      }).catch(() => undefined);
      return {
        stageMeta: nextMeta,
        bounds: extracted.bounds ?? bs.bounds ?? null,
        room,
        extractedNow: true,
        topdownBase64,
      };
    }
  } catch {
    // 忽略懒提取失败，退回 bounds/room
  }
  return { stageMeta: bs.stageMeta ?? null, bounds: bs.bounds ?? null, room, extractedNow: false, topdownBase64: null };
}

async function readStageSpaceTool(ctx: CompanionToolContext, input: Record<string, unknown>): Promise<CompanionToolResult> {
  const world = await loadWorld(ctx.client, ctx.account, ctx.dossier);
  const place = await resolveStagePlace(ctx, input, world);
  if (!place || !place.place) {
    return { ok: false, text: '找不到要查看空间结构的地点（请传 placeName 或 placeId）。', refs: [] };
  }
  const { stageMeta, bounds, room, extractedNow, topdownBase64 } = await ensurePlaceStageMeta(ctx, world, place, { needMap: true });
  const lines: string[] = [
    `地点「${place.name}」（placeId=${place.id}，${place.place.blenderScene ? `Blender v${place.place.blenderScene.version}` : '网页白模'}）空间结构（Three.js 米制 [x, y, z]）：`,
  ];
  if (bounds) {
    const sx = (bounds.max[0] - bounds.min[0]).toFixed(1);
    const syNum = Math.max(0.1, bounds.max[1] - bounds.min[1]);
    const sy = syNum.toFixed(2);
    const sz = (bounds.max[2] - bounds.min[2]).toFixed(1);
    const ratioPct = Math.round((1.68 / syNum) * 100);
    const scaleHint =
      syNum < 4.6
        ? `（注意：1.68m 真人已占总高 ${ratioPct}%，展厅可能偏矮；若体感压抑可直接调 blender_rescale_scene 把目标层高校准到 5.8–6.5m，零费不重建几何）`
        : `（1.68m 真人占总高约 ${ratioPct}%，建筑人尺度自然）`;
    lines.push(
      `- 空间范围：X=[${bounds.min[0]}, ${bounds.max[0]}]（宽 ${sx}m），Z=[${bounds.min[2]}, ${bounds.max[2]}]（深 ${sz}m），Y=[${bounds.min[1]}, ${bounds.max[1]}]（高 ${sy}m）${scaleHint}`,
    );
  } else if (room?.outline?.length) {
    const xs = room.outline.map((p) => p[0]);
    const zs = room.outline.map((p) => p[1]);
    lines.push(
      `- 房间轮廓：X=[${Math.min(...xs)}, ${Math.max(...xs)}]，Z=[${Math.min(...zs)}, ${Math.max(...zs)}]，层高 ${room.height}m`,
    );
  }
  if (stageMeta) {
    lines.push(`- 空间标注来源：${stageMeta.source === 'llm' ? '建景时自标注' : '从 3D 网格自动解析'}${extractedNow ? '（已生成俯视坐标图并缓存）' : ''}`);
    if (stageMeta.mapFileId) {
      lines.push(`![${place.name} 切顶俯视平面图（带米制网格）](photo:${stageMeta.mapFileId})`);
    }
    if (stageMeta.mapSummary) {
      lines.push('【俯视平面图·畅通走廊与展品导览】', stageMeta.mapSummary);
    }
    if (stageMeta.walkableZones.length) {
      lines.push(`- 可通行区（${stageMeta.walkableZones.length}）：`);
      for (const z of stageMeta.walkableZones.slice(0, 6)) {
        const xs = z.polygon.map((p) => p[0]);
        const zs = z.polygon.map((p) => p[1]);
        lines.push(`  · ${z.name}：X∈[${Math.min(...xs)}, ${Math.max(...xs)}], Z∈[${Math.min(...zs)}, ${Math.max(...zs)}], 地面 Y=${z.floorY}`);
      }
    }
    const rigid = stageMeta.obstacles.filter((o) => o.physics === 'rigid');
    const soft = stageMeta.obstacles.filter((o) => o.physics === 'soft');
    lines.push(`- 刚体障碍 rigid（不可穿过，相机自动弹簧臂防穿墙，共 ${rigid.length} 处）：`);
    for (const o of rigid.slice(0, 12)) {
      lines.push(`  · ${o.name}：min=${JSON.stringify(o.min)} max=${JSON.stringify(o.max)}`);
    }
    if (soft.length) {
      lines.push(`- 软体/半透 soft（可穿过，共 ${soft.length} 处）：${soft.slice(0, 8).map((o) => o.name).join('、')}`);
    }
    if (stageMeta.landmarks.length) {
      lines.push(`- 地标锚点（${stageMeta.landmarks.length}）：`);
      for (const l of stageMeta.landmarks.slice(0, 12)) {
        lines.push(`  · ${l.name}：at=${JSON.stringify(l.at)}${l.note ? `（${l.note}）` : ''}`);
      }
    }
  } else {
    lines.push('- 当前暂无详细障碍清单，可直接按房间/模型范围规划走位。');
  }
  lines.push(
    '【导演排镜提示】1) 优先电影感人眼机位（eye.y ≈ 1.52–1.72m，target.y ≈ 1.38–1.48m，fov ≈ 45–54°）；2) 跟随模式支持 chase（背后斯坦尼康拐弯跟拍）与 lead（斜前方倒退前引拍正脸神态），可叠 framing（left_third / right_third / ots_left / ots_right）做三分线留白或过肩构图，并自带物理景深追焦；3) 沿途看展点在 cast[].waypoints 写 { "at": [x,0,z], "lookAt": [展品x,1.4,展品z], "pauseSec": 1.2 }，人物会自动预判转头并自然停顿看展。',
  );
  return {
    ok: true,
    text: lines.join('\n'),
    refs: [{ kind: 'entity', id: place.id }],
    step: `读空间与俯视图：${place.name}`,
    ...(topdownBase64 ? { image: { mime: 'image/jpeg', base64: topdownBase64 } } : {}),
  };
}

async function retargetReferenceShotTool(ctx: CompanionToolContext, input: Record<string, unknown>): Promise<CompanionToolResult> {
  const world = await loadWorld(ctx.client, ctx.account, ctx.dossier);
  const place = await resolveStagePlace(ctx, input, world);
  if (!place || !place.place) {
    return { ok: false, text: '找不到目标场景地点（请传 placeName 或 placeId）。', refs: [] };
  }

  // 解析 04 公共库运镜资产
  let camAsset: VaultAsset | null = null;
  const rawCamId = str(input.vaultCameraId);
  if (rawCamId) {
    camAsset = await getVaultAsset(ctx.client, { account: ctx.account, id: rawCamId }).catch(() => null);
  }
  if (!camAsset) {
    const query = str(input.query);
    const found = await searchLocal(ctx.client, { account: ctx.account, query, type: 'camera', limit: 6 });
    const hitId = found.local[0]?.asset.id;
    if (hitId) {
      camAsset = await getVaultAsset(ctx.client, { account: ctx.account, id: hitId }).catch(() => null);
    }
  }
  if (!camAsset || camAsset.content.type !== 'camera') {
    return {
      ok: false,
      text: '在 04 公共素材库里没找到匹配的运镜资产（可先用 vault_browse 查 type="camera" 或先拆解一段参考视频）。',
      refs: [],
    };
  }

  const { stageMeta, bounds, room } = await ensurePlaceStageMeta(ctx, world, place);
  const rawShot = str(input.shotId) || ctx.context.shotId || '';
  let shot: Shot | null = null;
  if (rawShot) {
    try {
      shot = findShot(world.document, rawShot, {
        ...(ctx.context.workId ? { workId: ctx.context.workId } : {}),
        ...(ctx.context.sceneId ? { sceneId: ctx.context.sceneId } : {}),
      });
    } catch {
      shot = null;
    }
  }

  const charName = str(input.characterName);
  const charEntity = charName
    ? world.document.entities.find((e) => e.kind === 'person' && (e.name === charName || e.aliases.includes(charName)))
    : shot?.cast[0]
      ? world.document.entities.find((e) => e.id === shot!.cast[0]!.entityId)
      : undefined;
  const castMember = shot && charEntity ? shot.cast.find((c) => c.entityId === charEntity.id) : shot?.cast[0];

  const parseV3 = (val: unknown): V3 | null => {
    if (!Array.isArray(val) || !val.every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
    if (val.length === 2) return [val[0]!, 0, val[1]!];
    if (val.length === 3) return [val[0]!, val[1]!, val[2]!];
    return null;
  };
  const startAt = parseV3(input.startAt) ?? castMember?.at ?? null;
  const goalAt = parseV3(input.goalAt) ?? castMember?.to ?? null;

  const grammar = camAsset.content.grammar ?? summarizeCameraGrammar(camAsset.content.keys);
  const retargeted = retargetVaultCamera({
    keys: camAsset.content.keys,
    grammar,
    stageMeta,
    bounds,
    room,
    anchorAt: startAt,
    anchorFacingDeg: castMember?.facing ?? 0,
    preferLandmark: str(input.preferLandmark) || null,
  });

  let plannedWaypoints: V3[] | null = null;
  if (startAt && goalAt) {
    const path = planWalkablePath(startAt, goalAt, stageMeta, bounds);
    if (path.length > 2) plannedWaypoints = path.slice(1, -1);
  }

  let appliedNote = '';
  if (input.apply === true && shot) {
    // 若空间跨度缩小（safeScale < 1），改用已缩放到本房间的 eye/target/end，避免未缩放原始 keys 穿墙
    const useRawVault = retargeted.safeScale >= 0.98 && camAsset.content.keys.length >= 2;
    const nextCamera: Shot['camera'] = {
      ...shot.camera,
      eye: retargeted.eye,
      target: retargeted.target,
      fov: retargeted.fov,
      end: useRawVault ? null : retargeted.end,
      vaultCameraId: useRawVault ? camAsset.id : null,
      ...(charEntity && retargeted.followMode
        ? { followEntityId: charEntity.id, followMode: retargeted.followMode }
        : {}),
    };
    const nextCast = shot.cast.map((m) => {
      if (charEntity && m.entityId === charEntity.id && startAt && goalAt) {
        return { ...m, at: startAt, to: goalAt, waypoints: plannedWaypoints };
      }
      return m;
    });
    const latestWorld = await loadWorld(ctx.client, ctx.account, ctx.dossier);
    await applyBatch(ctx.client, ctx.account, ctx.dossier, {
      baseRevision: latestWorld.revision,
      actor: 'agent',
      note: `套用参考运镜「${camAsset.name}」到镜 ${shot.n}`,
      ops: [{ op: 'shot.update', id: shot.id, patch: { camera: nextCamera, cast: nextCast } }],
    });
    appliedNote = `\n已直接应用到「镜 ${shot.n}」（shotId=${shot.id}）${useRawVault ? '（保留完整关键帧曲线 + 刚体防穿墙）' : '（按本空间尺度重映射起止机位）'}。`;
  }

  const lines = [
    `参考运镜「${camAsset.name}」（vaultId=${camAsset.id}）→ 已按「${place.name}」空间重映射：`,
    `- 原运镜语法：${retargeted.grammar.summary}`,
    `- 适配结果：eye=${JSON.stringify(retargeted.eye)}，target=${JSON.stringify(retargeted.target)}，fov=${retargeted.fov}${retargeted.end ? `，end.eye=${JSON.stringify(retargeted.end.eye)}，end.target=${JSON.stringify(retargeted.end.target)}` : ''}${retargeted.followMode ? `，推荐跟随=${retargeted.followMode}` : ''}`,
    ...(retargeted.notes.length ? [`- 空间适配说明：${retargeted.notes.join('；')}`] : []),
    ...(plannedWaypoints ? [`- 避障绕行拐点（waypoints）：${JSON.stringify(plannedWaypoints)}`] : []),
    ...(appliedNote ? [appliedNote.trim()] : ['提示：可传 apply:true 直接写入镜头，或把以上参数传入 save_stage 搭配人物走位。']),
  ];
  return {
    ok: true,
    text: lines.join('\n'),
    refs: [{ kind: 'entity', id: place.id }],
    step: `重映射参考运镜：${camAsset.name}`,
  };
}

async function previewShotFramesTool(ctx: CompanionToolContext, input: Record<string, unknown>): Promise<CompanionToolResult> {
  if (!ctx.db) {
    return { ok: false, text: '当前会话未绑定数据库连接，无法渲染三帧自检条。', refs: [] };
  }
  const world = await loadWorld(ctx.client, ctx.account, ctx.dossier);
  const rawShot = str(input.shotId) || ctx.context.shotId || '';
  if (!rawShot) return { ok: false, text: '请指定要自检的镜头（如 shotId 或「镜 1」）。', refs: [] };
  const shot = findShot(world.document, rawShot, {
    ...(str(input.workId) || ctx.context.workId ? { workId: str(input.workId) || ctx.context.workId || undefined } : {}),
    ...(str(input.sceneId) || ctx.context.sceneId ? { sceneId: str(input.sceneId) || ctx.context.sceneId || undefined } : {}),
    explicitScope: Boolean(str(input.workId) || str(input.sceneId)),
  });

  const res = await renderShotContactSheet(
    {
      db: ctx.db,
      vaultRoot: ctx.vault.root,
      ...(ctx.vault.mesh2motion ? { mesh2motion: ctx.vault.mesh2motion } : {}),
    },
    { account: ctx.account, dossier: ctx.dossier, shotId: shot.id },
  );

  let visualCheck = '';
  const direct = input.__directImage === true;
  if (!direct && ctx.vault.vision) {
    try {
      const vis = await visionChat(ctx.vault.vision, {
        content: [
          {
            type: 'text',
            text: `这是一条 3D 分镜预演的三帧自检图（从左到右分别是 0% 起帧、50% 中段、100% 落帧；镜头说明：${shot.action || '无'}）。请用 2–3 句简明中文判断：1) 人物人偶是否在画面合适位置、走位方向自然；2) 人物或相机是否穿进墙体/展台或被展柜严重遮挡；3) 如果有问题给出简短的坐标/机位修正建议。只说真实看到的，不废话。`,
          },
          { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${res.base64}` } },
        ],
        maxTokens: 280,
        temperature: 0.1,
        timeoutMs: 30_000,
        noThink: true,
      });
      if (vis.text.trim()) visualCheck = `\n【视觉自检】${vis.text.trim()}`;
    } catch {
      // 视觉诊断可选，失败不影响返回三帧图
    }
  }

  const warnBlock = res.warnings.length ? `\n【配置冲突警告】\n- ${res.warnings.join('\n- ')}` : '';
  return {
    ok: true,
    text: `已渲染「镜 ${res.shotN}」三帧快速自检条（0% 起帧 / 50% 中段 / 100% 落帧，零费，与正式 3D 预演完全同源）：\n![镜 ${res.shotN} 三帧自检](photo:${res.fileId})${warnBlock}${visualCheck}\n若画面有穿模、遮挡或构图偏差，可用 save_stage 调整后重看；满意后可直接回复给作者（可贴出上面的 photo 链接）或录完整预演。`,
    refs: [{ kind: 'scene', workId: shot.workId, sceneId: shot.sceneId }],
    step: `三帧自检：镜 ${res.shotN}`,
    image: { mime: res.mime, base64: res.base64 },
  };
}

async function blenderRescaleSceneTool(ctx: CompanionToolContext, input: Record<string, unknown>): Promise<CompanionToolResult> {
  if (!ctx.db) return { ok: false, text: '控制面数据库连接未就绪，暂时无法校准场景比例尺。', refs: [] };
  const world = await loadWorld(ctx.client, ctx.account, ctx.dossier);
  const place = await resolveStagePlace(ctx, input, world);
  if (!place || !place.place) {
    return { ok: false, text: '找不到要校准比例尺的地点（请传 placeName 或 placeId）。', refs: [] };
  }
  const scaleFactor = typeof input.scaleFactor === 'number' && Number.isFinite(input.scaleFactor) ? input.scaleFactor : undefined;
  const targetHeightM = typeof input.targetHeightM === 'number' && Number.isFinite(input.targetHeightM) ? input.targetHeightM : undefined;
  if (scaleFactor === undefined && targetHeightM === undefined) {
    return { ok: false, text: '请传 targetHeightM（目标层高米数，如 6.0）或 scaleFactor（等比倍率，如 1.4）。', refs: [] };
  }
  const res = await rescalePlaceBlenderScene(
    { db: ctx.db },
    {
      account: ctx.account,
      dossier: ctx.dossier,
      placeId: place.id,
      ...(scaleFactor !== undefined ? { scaleFactor } : {}),
      ...(targetHeightM !== undefined ? { targetHeightM } : {}),
      rescaleShots: input.rescaleShots !== false,
    },
  );
  return {
    ok: true,
    text: `已将「${place.name}」的 Blender 3D 场景等比校准 ×${res.scaleFactor}（层高 ${res.beforeHeightM}m → ${res.afterHeightM}m，升至 v${res.blenderScene.version}），重新烘焙了真实 navGrid 走廊与代理模型，并同步等比校准了该地点 ${res.rescaledShotCount} 个镜头的走位与机位（零费）。`,
    refs: [{ kind: 'entity', id: place.id }],
    step: `校准比例尺：${place.name} → ${res.afterHeightM}m`,
  };
}

// ── 统一入口 ─────────────────────────────────────

export async function runCompanionVaultTool(ctx: CompanionToolContext, call: { name: string; input: Record<string, unknown> }): Promise<CompanionToolResult> {
  const input = call.input ?? {};
  try {
    if (call.name === 'vault_browse') return await browse(ctx, input);
    if (call.name === 'vault_import_model') return await importModel(ctx, input);
    if (call.name === 'vault_pull_video') return await pullVideo(ctx, input);
    if (call.name === 'vault_quote_and_bind') return await quoteAndBind(ctx, input);
    if (call.name === 'kimodo_synthesize') return await synthesizeKimodo(ctx, input);
    if (call.name === 'blender_build_scene') return await blenderBuildSceneTool(ctx, input);
    if (call.name === 'blender_rescale_scene') return await blenderRescaleSceneTool(ctx, input);
    if (call.name === 'blender_render_preview') return await blenderRenderPreviewTool(ctx, input);
    if (call.name === 'scout_real_location') return await scoutRealLocationTool(ctx, input);
  if (call.name === 'swarm_custom_research') return await swarmCustomResearchTool(ctx, input);
    if (call.name === 'inspect_place_refs') return await inspectPlaceRefsTool(ctx, input);
    if (call.name === 'read_stage_space') return await readStageSpaceTool(ctx, input);
    if (call.name === 'retarget_reference_shot') return await retargetReferenceShotTool(ctx, input);
    if (call.name === 'preview_shot_frames') return await previewShotFramesTool(ctx, input);
    if (call.name === 'record_scene_previews') return await recordScenePreviews(ctx, input);
    if (call.name === 'cut_scene') return await cutSceneTool(ctx, input);

    if (isCompanionVaultTool(call.name)) {
      const spec = await paidSpecOf(ctx, call.name, input);
      const outcome = await paidGate(
        { client: ctx.client, ...(ctx.db ? { db: ctx.db } : {}), account: ctx.account, dossier: ctx.dossier, runId: ctx.runId },
        spec,
        (report) => executePaid(report ? { ...ctx, onProgress: report } : ctx, call.name, input),
      );
      return {
        ok: outcome.ok,
        text: outcome.text,
        refs: outcome.refs,
        ...(outcome.step ? { step: outcome.step } : {}),
      };
    }
    return { ok: false, text: '没有这个工具。', refs: [] };
  } catch (error) {
    const message = error instanceof ApiFailure ? error.message : String((error as Error)?.message ?? error);
    return { ok: false, text: `这一步没成：${message.slice(0, 240)}`, refs: [] };
  }
}
