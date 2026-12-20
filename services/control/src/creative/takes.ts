/**
 * 出片候选（契约 §13.9 3B）：预演转 mp4 → TOS 签名 → Seedance → 取回存本机；选用与拼片。
 */

import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { PlaceRefMedia, SceneCut, Shot, ShotTake, TakeRefSource, TakeRefs } from '@reinlab/contracts';
import { ApiFailure } from '../api/errors';
import { recordCreativeAction } from './action-log';
import { addAssetFileVersion, mirrorAssetById, upsertAsset } from './asset-library-store';
import { appendEvents } from './events';
import { loadWorld, type WorldState } from './service';
import { readImage, saveImage } from './image/store';
import { selectedPortraits, selectedVersions } from './asset-query';
import {
  concatVideos,
  extractPoster,
  pollSeedance,
  submitSeedance,
  transcodeToMp4,
  uploadAndSign,
  videoCost,
  type VideoDeps,
} from './video/pipeline';
import type { WorkDocument } from './work';
import { colorName, fallbackClothColor, type RGB } from '@reinlab/contracts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFile, unlink, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assetDirOf, safeRelativePath, vaultFileUrl, vaultRootOf } from './vault/files';
const execFileAsync = promisify(execFile);

type TakeList = ShotTake[];

const takesOf = (document: { takes?: unknown[] }): TakeList => (document.takes ?? []) as TakeList;
const shotsOf = (document: { shots?: unknown[] }): Shot[] => (document.shots ?? []) as Shot[];

const FURNITURE_LABEL = /桌|凳|椅|案|柜|架|台|炉|屏风|门|窗|灯|坛|匾额|床|沙发|茶几|箱|榻/;

/** 机位能不能看到这个点（按 16:9 横纵视锥精确判断，避免把画左右两侧家具判丢或把镜头后方人物判进画）。 */
export function inViewOf(camera: { eye: [number, number, number]; target: [number, number, number]; fov: number }, point: [number, number, number]): boolean {
  const fx = camera.target[0] - camera.eye[0];
  const fy = camera.target[1] - camera.eye[1];
  const fz = camera.target[2] - camera.eye[2];
  const fl = Math.hypot(fx, fy, fz) || 1;
  const fwd: [number, number, number] = [fx / fl, fy / fl, fz / fl];
  // right = normalize(fwd × up)，up = right × fwd
  const rx0 = -fwd[2], rz0 = fwd[0];
  const rl = Math.hypot(rx0, rz0) || 1;
  const right: [number, number, number] = [rx0 / rl, 0, rz0 / rl];
  const up: [number, number, number] = [
    right[1] * fwd[2] - right[2] * fwd[1],
    right[2] * fwd[0] - right[0] * fwd[2],
    right[0] * fwd[1] - right[1] * fwd[0],
  ];
  const vx = point[0] - camera.eye[0];
  const vy = point[1] - camera.eye[1];
  const vz = point[2] - camera.eye[2];
  const z = vx * fwd[0] + vy * fwd[1] + vz * fwd[2];
  if (z <= 0.15 || z >= 30) return false;
  const x = vx * right[0] + vy * right[1] + vz * right[2];
  const y = vx * up[0] + vy * up[1] + vz * up[2];
  const tanV = Math.tan(((camera.fov || 45) * Math.PI) / 360) * 1.12;
  const tanH = tanV * (16 / 9);
  return Math.abs(x) <= z * tanH && Math.abs(y) <= z * tanV;
}

const primInView = (camera: { eye: [number, number, number]; target: [number, number, number]; fov: number }, c: [number, number, number]): boolean =>
  inViewOf(camera, c) || inViewOf(camera, [c[0], c[1] + 0.85, c[2]]);

const castInView = (
  camera: { eye: [number, number, number]; target: [number, number, number]; fov: number },
  at: [number, number, number],
  to?: [number, number, number] | null,
): boolean => {
  const check = (p: [number, number, number]) => inViewOf(camera, [p[0], p[1] + 1.1, p[2]]) || inViewOf(camera, [p[0], p[1] + 0.4, p[2]]);
  return check(at) || (to ? check(to) : false);
};

const facingWord = (facing: number | undefined, at: [number, number, number], camera: { eye: [number, number, number] }): string => {
  if (facing === undefined || Number.isNaN(facing)) return '面向镜头';
  // facing：0 = 朝 -z，顺时针；换成向量
  const rad = ((facing ?? 0) * Math.PI) / 180;
  const dir = [Math.sin(rad), 0, -Math.cos(rad)];
  const toCam = [camera.eye[0] - at[0], 0, camera.eye[2] - at[2]];
  const len = Math.hypot(...toCam) || 1;
  const cos = (dir[0]! * toCam[0]! + dir[2]! * toCam[2]!) / len;
  if (cos > 0.5) return '面向镜头';
  if (cos < -0.5) return '背对镜头';
  return '侧对镜头';
};

const positionWord = (point: [number, number, number], prims: { label?: string; c?: number[] }[]): string => {
  let best: { label: string; distance: number } | null = null;
  for (const prim of prims) {
    if (!prim.label || !prim.c) continue;
    // 只认家具库里的名字（「凳乙二」这种不是任何一件家具）
    if (!FURNITURE_LABEL.test(prim.label)) continue;
    const distance = Math.hypot(point[0] - Number(prim.c[0]), point[2] - Number(prim.c[2]));
    if (!best || distance < best.distance) best = { label: String(prim.label), distance };
  }
  if (best && best.distance < 2.2) return `${best.label}旁`;
  const x = point[0];
  const z = point[2];
  const where: string[] = [];
  where.push(Math.abs(x) > 2.5 ? (x > 0 ? '东侧' : '西侧') : '屋子中间');
  if (Math.abs(z) > 2.2) where.push(z > 0 ? '靠南' : '靠北');
  return where.join('、');
};

/** 时辰 / 天气 / 光线：shot.light 为空时从正文和事件时间补。 */
export function lightWordsOf(input: { light?: string | null; sceneText: string; eventTimes: string[] }): string {
  if (input.light?.trim()) return input.light.trim();
  const text = `${input.sceneText} ${input.eventTimes.join(' ')}`;
  const words: string[] = [];
  if (/天还没亮|天未亮|未明|五更|凌晨|拂晓/.test(text)) words.push('天还没亮');
  else if (/黎明|清晨|早上/.test(text)) words.push('清晨');
  else if (/黄昏|傍晚|酉时/.test(text)) words.push('黄昏');
  else if (/夜|亥时|子时|灯下/.test(text)) words.push('夜里');
  if (/雨|细雨|下雨/.test(text)) words.push('下着细雨');
  if (/油灯|烛/.test(text)) words.push('屋里点着油灯，暖黄');
  else if (/月光|月色/.test(text)) words.push('月光冷白');
  return words.length ? words.join('，') : '屋里光线偏暗';
}

const CAMERA_TRAVEL_RE = /前推|缓推|推近|推进|拉远|环绕|航拍|跟拍|推移|俯冲|穿梭/;

const FRAMING_LABEL: Record<string, string> = {
  left_third: '主体居左三分线构图（右侧留出展品纵深空间）',
  right_third: '主体居右三分线构图（左侧留出展品纵深空间）',
  ots_left: '左过肩电影跟拍构图',
  ots_right: '右过肩电影跟拍构图',
};

const cameraMovePhrase = (
  camera: Shot['camera'],
  followName?: string | null,
): string | null => {
  const frameNote = camera.framing && FRAMING_LABEL[camera.framing] ? `，${FRAMING_LABEL[camera.framing]}` : '';
  if (camera.followEntityId) {
    const who = followName || '人物';
    if (camera.followMode === 'look') return `固定机位原地摇镜盯住${who}（绝不推近、绝不前移）${frameNote}`;
    if (camera.followMode === 'lead') return `机位在${who}斜前方倒退前引跟拍，持续捕捉人物正脸与眼神反应${frameNote}`;
    if (camera.followMode === 'chase') return `斯坦尼康稳像机位在${who}身后随拐弯平滑跟拍，保持舒适景深距离${frameNote}`;
    return `机位跟随${who}同步平移跟拍${frameNote}`;
  }
  if (camera.end) return `严格按 @视频1 的起止机位平缓运镜${frameNote}`;
  return frameNote ? frameNote.slice(1) : null;
};

/** 按 §13.9 第 3 条的结构拼提示词：人偶↔人物对应、画内/画外分离、场景参考图、默认写实电影质感兜底。 */
export function promptOfTake(input: {
  shot: Shot;
  prims: { label?: string; c?: [number, number, number]; from?: string }[];
  cast: { name: string; index: number | null; imageIndexes?: number[]; color: string; at: [number, number, number]; to?: [number, number, number] | null; facing?: number; inFrame?: boolean }[];
  visiblePrims?: { label?: string; c?: [number, number, number]; from?: string }[];
  artStyle: string | null;
  doors: string[];
  lightText: string;
  /** 04 公共库场景参考图在 refImages 中的 1-based 编号（用于把白模质感替换成真实场景氛围）。 */
  sceneRefIndex?: number | null;
  /** 说明和走位/机位矛盾时不附 action。 */
  dropAction?: boolean;
  /** @视频1 来自真实 Blender 3D 场景渲染（非积木白模），需要最高优先级锁死机位与空间布局。 */
  isBlenderPreview?: boolean;
  /** camera.followEntityId 对应的人物名，用于写明跟拍/摇镜约束。 */
  followName?: string | null;
}): string {
  const visible = (input.visiblePrims ?? input.prims).filter((prim) => prim.from !== 'shell');
  const furniture = [...new Set(visible.map((prim) => prim.label ?? '').filter((label) => FURNITURE_LABEL.test(label)))];
  const visibleCast = input.cast.filter((member) => member.inFrame !== false);
  const offscreenCast = input.cast.filter((member) => member.inFrame === false);
  const people = visibleCast.map((member) => {
    const indexes = member.imageIndexes?.length ? member.imageIndexes : member.index ? [member.index] : [];
    const portrait = indexes.length
      ? `（${indexes.map((n) => `@图片${n}`).join('、')} 是${member.name}，严格还原其真人五官、发型和服装）`
      : '';
    const facing = facingWord(member.facing, member.to ?? member.at, input.shot.camera);
    const walk = member.to
      ? `从${positionWord(member.at, input.prims)}走到${positionWord(member.to, input.prims)}，停下${facing}`
      : `站在${positionWord(member.at, input.prims)}，${facing}`;
    return `${member.color}人偶是${member.name}${portrait}，${walk}`;
  });
  const offscreen = offscreenCast.length
    ? `画外人物：${offscreenCast.map((m) => m.name).join('、')}本镜位于镜头画外，不要强行画进画面。`
    : '';
  const sceneRef = input.sceneRefIndex
    ? input.isBlenderPreview
      ? `场景材质与光影质感参考 @图片${input.sceneRefIndex}，在严格保持 @视频1 原有空间布局与机位构图不变的前提下，将其渲染为同等真实的实拍质感。`
      : `场景氛围、真实室内材质与光影质感参考 @图片${input.sceneRefIndex}，把 @视频1 中的白模房间与家具渲染为同等真实的实拍质感。`
    : '';
  const camMove = cameraMovePhrase(input.shot.camera, input.followName);
  const actionText = input.shot.action?.trim().replace(/[。；;]?$/, '') ?? '';
  const action = !input.dropAction && actionText
    ? input.isBlenderPreview
      ? `氛围与人物表演补充（仅在完全不改动 @视频1 现有空间、机位与运镜的前提下补充细节；禁止新增 @视频1 中不存在的建筑或物体）：${actionText}。`
      : `导演写的动作：${actionText}。`
    : '';
  const dialogue = input.shot.dialogue ? `对白：「${input.shot.dialogue.replace(/[。；;]?$/, '')}」。` : '';
  const styleLine = input.artStyle?.trim()
    ? `画风：${input.artStyle.replace(/[。；;]?$/, '')}。`
    : '画风：真实电影实拍质感，35mm 胶片摄影、自然皮肤与织物纹理、真实室内暗部光影；仅参考 @视频1 的机位构图与空间关系，将白模与人偶彻底替换为真实演员与实景道具，不要出现 3D 渲染、CG 动画或塑料人偶质感。';
  const opening = input.isBlenderPreview
    ? `严格 1:1 复刻 @视频1 的每一帧机位、景别构图、空间建筑布局、展陈道具位置、运镜方式${camMove ? `（${camMove}）` : '（完全按 @视频1 的机位与运动，不擅自推拉）'}和人物走位轨迹：@视频1 是已建好的 3D 实景预演，严禁改成其他空间或新增 @视频1 中不存在的拱门、走廊、悬吊物，也不要擅自改变机位运动方向；只需将 @视频1 的 3D 画面升级为真实电影实拍材质与光影，并将画面中的 3D 人偶精准替换为对应真人`
    : `完全参考 @视频1 的机位、构图、${camMove ?? '镜头推进'}、家具位置和人物走位：@视频1 是白模预演`;
  return [
    opening,
    furniture.length ? `，木色的是家具（画面里的家具：${furniture.join('、')}）` : '',
    '。',
    people.length ? `${people.join('；')}。` : '',
    offscreen,
    sceneRef,
    input.doors.length ? `门在 ${input.doors.join('、')}，画面里的墙上没有门。` : '',
    action,
    dialogue,
    input.lightText ? `${input.lightText.replace(/[。；;]?$/, '')}。` : '',
    styleLine,
    '电影感，镜头稳定，人物五官和服装与参考图一致。',
  ]
    .filter(Boolean)
    .join('');
}

/** 镜头说明和 cast 走位或机位运镜矛盾时提醒作者（不回退，只提示，并在出片提示词里自动弃用冲突文案）。 */
export function contradictionsOf(shot: Shot, prims: { label?: string; c?: number[] }[]): string[] {
  const out: string[] = [];
  const words = String(shot.action ?? '');
  for (const member of shot.cast) {
    const near = positionWord(member.at as [number, number, number], prims);
    for (const place of ['门', '柜台', '窗口', '桌'])
      if (words.includes(place) && !near.includes(place)) out.push(`镜头说明里提到「${place}」，但这一镜的人站在${near}——按走位生成提示词，说明只作补充`);
  }
  const cam = shot.camera;
  const stationaryCam =
    (!cam.vaultCameraId && cam.followEntityId && cam.followMode === 'look') ||
    (!cam.vaultCameraId && !cam.end && !cam.followEntityId);
  if (stationaryCam && CAMERA_TRAVEL_RE.test(words)) {
    out.push('镜头说明里写了推拉/穿梭/环绕等移动运镜，但当前机位是定点机位或原地摇镜——出片提示词以 @视频1 实际机位为准');
  }
  return [...new Set(out)];
}

/** 立绘中段平均色（和前端 useClothColors 同一区域/规则），用 ffmpeg 解像素。 */
async function clothColorOf(deps: VideoDeps, bytes: Uint8Array, mime: string, id: string, index: number): Promise<RGB> {
  const file = join(tmpdir(), `cloth-${process.pid}-${index}.${mime === 'image/png' ? 'png' : 'jpg'}`);
  try {
    await writeFile(file, bytes);
    const { stdout } = await execFileAsync(
      deps.ffmpegPath ?? '/opt/homebrew/bin/ffmpeg',
      ['-v', 'error', '-i', file, '-vf', 'scale=48:72', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
      { encoding: 'buffer', maxBuffer: 4 * 1024 * 1024 },
    );
    let r = 0, g = 0, b = 0, n = 0;
    const W = 48, H = 72;
    for (let y = Math.floor(H * 0.35); y < Math.floor(H * 0.75); y += 1)
      for (let x = Math.floor(W * 0.3); x < Math.floor(W * 0.7); x += 1) {
        const at = (y * W + x) * 3;
        const l = (stdout[at]! + stdout[at + 1]! + stdout[at + 2]!) / 3;
        if (l > 205 || l < 25) continue;
        r += stdout[at]!; g += stdout[at + 1]!; b += stdout[at + 2]!; n += 1;
      }
    if (!n) return fallbackClothColor(id, index);
    return [r / n, g / n, b / n];
  } catch {
    return fallbackClothColor(id, index);
  } finally {
    await unlink(file).catch(() => undefined);
  }
}

export async function startTake(
  client: pg.PoolClient,
  account: string,
  dossier: string,
  shotId: string,
  input: { resolution?: '480p' | '720p'; durationSec?: number; note?: string; draftTakeId?: string | null },
): Promise<ShotTake> {
  const state = await loadWorld(client, account, dossier, { lock: true });
  const shot = shotsOf(state.document).find((item) => item.id === shotId);
  if (!shot) throw new ApiFailure('SHOT_NOT_FOUND', 404, '没有这个镜头。');
  if (!shot.preview?.url) throw new ApiFailure('PREVIEW_MISSING', 422, '先在视口里录一段预演，再出片。');
  if (typeof shot.sceneRefId === 'string' && shot.sceneRefId.trim()) {
    const place = state.document.entities.find((e) => e.id === shot.placeId && e.kind === 'place');
    const exists = (place?.place?.refs ?? []).some((r) => r.id === shot.sceneRefId!.trim());
    if (!exists) {
      throw new ApiFailure('TAKE_REF_UNAVAILABLE', 409, '本镜选中的地点实景参考图已失效或已改派到其他地点，请重新选择场景参考图后再出片。');
    }
  }
  const box = (state.document.whiteboxes ?? []) as { placeId: string; version: number; prims: { label?: string }[] }[];
  const current = box.filter((item) => item.placeId === shot.placeId).sort((a, b) => a.version - b.version).at(-1);
  const takes = takesOf(state.document);
  const draft = input.draftTakeId ? takes.find((item) => item.id === input.draftTakeId) : null;
  const resolution = input.resolution ?? (draft ? '720p' : '480p');
  const take: ShotTake = {
    id: `tk_${randomUUID().slice(0, 12)}`,
    shotId,
    n: takes.filter((item) => item.shotId === shotId).length + 1,
    createdAt: new Date().toISOString(),
    state: 'queued',
    durationSec: input.durationSec ?? shot.durationSec,
    resolution,
    basis: {
      shotHash: String(shot.id),
      whiteboxVersion: current?.version ?? shot.whiteboxVersion,
      refImages: [],
      previewId: shot.preview.previewId,
      mode: shot.preview ? 'reference_video' : 'reference_image_only',
      prompt: '',
      ...(draft ? { draftTakeId: draft.id } : {}),
    },
    provider: 'unknown',
    model: 'unknown',
    cost: null,
  };
  await client.query('update creative_world set revision=$3, document=$4::jsonb, updated_at=now() where account_id=$1 and dossier_id=$2', [
    account,
    dossier,
    state.revision + 1,
    JSON.stringify({ ...state.document, takes: [...takes, take] }),
  ]);
  await appendEvents(client, { account, dossier }, [{ type: 'creative.take', data: take }]);
  return take;
}

// ── 45：出片参考图明牌（GET 与 runTake 共用同一套解析顺序和编号）────────────

const TAKE_REF_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type VaultShotRow = {
  id: string;
  type: string;
  name: string;
  payload: {
    turnaroundPath?: string | null;
    refs?: { path?: string | null; rawPath?: string | null }[];
  } | null;
  files: { path: string; mime: string }[] | null;
};

export type TakeRefFile =
  | { kind: 'creative_file'; fileId: string; mime: string }
  | { kind: 'vault_file'; assetId: string; relPath: string; mime: string };

type SelectedTakeImage = { file: TakeRefFile; thumbUrl: string };

export type ResolvedTakeRef = {
  index: number;
  kind: 'character' | 'scene';
  entityId: string | null;
  thumbUrl: string;
  file: TakeRefFile;
};

export type ResolvedTakeRefs = {
  artStyle: string | null;
  refs: ResolvedTakeRef[];
  cast: {
    entityId: string;
    name: string;
    inFrame: boolean;
    source: TakeRefSource;
    vaultAssetId: string | null;
    thumbs: { index: number; thumbUrl: string }[];
  }[];
  scene: {
    placeName: string;
    source: TakeRefSource;
    vaultAssetId: string | null;
    sceneRefId?: string | null;
    thumbUrl: string | null;
    sceneCandidates?: { refId: string; thumbUrl: string; caption: string; architectureNotes?: string | null }[];
  };
  sceneRefIndex: number | null;
};

/** 04 资产里按顺序可读的图：人物三视图优先，场景参考图优先；同路径去重。 */
const vaultImagePathsOf = (asset: VaultShotRow): string[] => {
  const paths: string[] = [];
  const seen = new Set<string>();
  const add = (value: string | null | undefined) => {
    const safe = safeRelativePath(value ?? '');
    if (safe && !seen.has(safe)) {
      seen.add(safe);
      paths.push(safe);
    }
  };
  if (asset.type === 'character') add(asset.payload?.turnaroundPath);
  for (const ref of asset.payload?.refs ?? []) add(ref.path);
  if (asset.type === 'scene') add(asset.payload?.turnaroundPath);
  if (asset.type === 'scene') for (const file of asset.files ?? []) add(file.path);
  return paths;
};

/** 只读本账号文件仓里的图；清单里有但磁盘缺失/空文件/非图片都当没这张。 */
async function listVaultImages(account: string, asset: VaultShotRow, limit: number): Promise<SelectedTakeImage[]> {
  const out: SelectedTakeImage[] = [];
  const manifest = new Map((asset.files ?? []).map((file) => [file.path, file]));
  for (const relPath of vaultImagePathsOf(asset)) {
    if (out.length >= limit) break;
    const file = manifest.get(relPath);
    const mime = file?.mime || (relPath.endsWith('.png') ? 'image/png' : 'image/jpeg');
    if (!file || !mime.startsWith('image/')) continue;
    try {
      const bytes = await readFile(join(assetDirOf(vaultRootOf(), account, asset.id), ...relPath.split('/')));
      if (!bytes.byteLength) continue;
      out.push({ file: { kind: 'vault_file', assetId: asset.id, relPath, mime }, thumbUrl: vaultFileUrl(asset.id, relPath) });
    } catch {
      // 清单里有、磁盘上没有：继续找下一张可读图。
    }
  }
  return out;
}

async function vaultAssetById(client: pg.PoolClient, account: string, id: string): Promise<VaultShotRow | null> {
  if (!TAKE_REF_UUID.test(id)) return null;
  const row = (
    await client.query<VaultShotRow>(
      `select id, type, name, payload, files from vault_asset
        where account_id=$1 and id=$2 and status='active'`,
      [account, id],
    )
  ).rows[0];
  return row ?? null;
}

async function pinnedVaultRows(client: pg.PoolClient, account: string, dossier: string): Promise<VaultShotRow[]> {
  return (
    await client.query<VaultShotRow>(
      `select v.id, v.type, v.name, v.payload, v.files
         from vault_ref r
         join vault_asset v on v.account_id = r.account_id and v.id = r.vault_id
        where r.account_id = $1 and r.dossier_id = $2
          and v.status = 'active' and v.type in ('character', 'scene')
        order by r.created_at desc`,
      [account, dossier],
    ).catch(() => ({ rows: [] }))
  ).rows;
}

const matchPinnedCharacter = (pool: VaultShotRow[], name: string, aliases: string[]): VaultShotRow | null => {
  const characters = pool.filter((item) => item.type === 'character');
  const names = [name, ...aliases].map((value) => value.trim()).filter(Boolean);
  return (
    characters.find((item) => names.includes(item.name.trim())) ??
    characters.find((item) => names.some((word) => item.name.includes(word) || word.includes(item.name))) ??
    null
  );
};

const matchPinnedScene = (pool: VaultShotRow[], placeName: string): VaultShotRow | null => {
  const scenes = pool.filter((item) => item.type === 'scene');
  if (!scenes.length) return null;
  const exact = scenes.find((item) => item.name === placeName || item.name.includes(placeName) || placeName.includes(item.name));
  if (exact) return exact;
  const chars = [...new Set([...placeName].filter((ch) => /[\u4e00-\u9fff]/.test(ch)))];
  let best: { asset: VaultShotRow; score: number } | null = null;
  for (const asset of scenes) {
    const score = chars.filter((ch) => asset.name.includes(ch)).length;
    if (score >= 2 && (!best || score > best.score)) best = { asset, score };
  }
  if (best) return best.asset;
  return scenes.length === 1 ? scenes[0]! : null;
};

/** 01 选中立绘：从当前档案的文件接口取，账号不对或磁盘缺失都算不可读。 */
async function readablePortrait(
  client: pg.PoolClient,
  account: string,
  portrait: { url: string },
): Promise<SelectedTakeImage | null> {
  const fileId = portrait.url.split('/').pop() ?? '';
  try {
    const image = await readImage(client, { account, fileId });
    if (!image.mime.startsWith('image/') || !image.bytes.byteLength) return null;
    return { file: { kind: 'creative_file', fileId, mime: image.mime }, thumbUrl: portrait.url };
  } catch {
    return null;
  }
}

type CharacterSelection = { source: TakeRefSource; vaultAssetId: string | null; images: SelectedTakeImage[] };
type SceneSelection = { source: TakeRefSource; vaultAssetId: string | null; image: SelectedTakeImage | null };

async function resolveCharacterSelection(
  input: { client: pg.PoolClient; account: string; portraits: Map<string, { assetId: string; url: string }>; pinned: VaultShotRow[] },
  member: Shot['cast'][number],
  name: string,
  aliases: string[],
): Promise<CharacterSelection> {
  const choice = member.vaultCharacterId;
  if (choice === 'none') return { source: 'none', vaultAssetId: null, images: [] };
  if (typeof choice === 'string') {
    const asset = await vaultAssetById(input.client, input.account, choice);
    if (!asset || asset.type !== 'character') return { source: 'unavailable', vaultAssetId: asset?.id ?? null, images: [] };
    const images = await listVaultImages(input.account, asset, 2);
    return images.length
      ? { source: 'vault', vaultAssetId: asset.id, images }
      : { source: 'unavailable', vaultAssetId: asset.id, images: [] };
  }
  if (choice !== undefined && choice !== null) return { source: 'unavailable', vaultAssetId: null, images: [] };
  const portrait = input.portraits.get(member.entityId);
  if (portrait) {
    const image = await readablePortrait(input.client, input.account, portrait);
    if (image) return { source: 'portrait', vaultAssetId: null, images: [image] };
  }
  const matched = matchPinnedCharacter(input.pinned, name, aliases);
  if (matched) {
    const images = await listVaultImages(input.account, matched, 2);
    return images.length
      ? { source: 'vault', vaultAssetId: matched.id, images }
      : { source: 'unavailable', vaultAssetId: matched.id, images: [] };
  }
  return { source: 'unavailable', vaultAssetId: null, images: [] };
}

/** PRD 52：只取当前 shot.placeId 下的实景参考，最多 2 张；建筑说明完整者优先，再按像素面积降序，同分保留原序。 */
function pickSceneCandidates(refs: PlaceRefMedia[] | undefined): { refId: string; thumbUrl: string; caption: string; architectureNotes?: string | null }[] {
  const imageRefs = (refs ?? []).filter((r) => r.kind !== 'video');
  if (!imageRefs.length) return [];
  const indexed = imageRefs.map((ref, order) => ({
    ref,
    order,
    hasArch: ref.architectureNotes && ref.architectureNotes.trim().length > 0 ? 1 : 0,
    area: (ref.width ?? 0) * (ref.height ?? 0),
  }));
  indexed.sort((a, b) => b.hasArch - a.hasArch || b.area - a.area || a.order - b.order);
  return indexed.slice(0, 2).map(({ ref }) => ({
    refId: ref.id,
    thumbUrl: `/v1/creative/assets/files/${ref.fileId}`,
    caption: ref.caption,
    architectureNotes: ref.architectureNotes ?? null,
  }));
}

async function resolveSceneSelection(
  input: { client: pg.PoolClient; account: string; pinned: VaultShotRow[] },
  choice: Shot['vaultSceneId'],
  sceneRefId: Shot['sceneRefId'],
  placeRefs: PlaceRefMedia[] | undefined,
  placeName: string,
): Promise<SceneSelection & { sceneRefId?: string | null }> {
  // PRD 52：显式选中地点实景参考 refId 时，严格只在当前 shot.placeId 的 refs 中查找（跨地点或移除后视为失效要求重选）
  if (typeof sceneRefId === 'string' && sceneRefId.trim()) {
    const ref = (placeRefs ?? []).find((r) => r.id === sceneRefId.trim());
    if (!ref) return { source: 'unavailable', vaultAssetId: null, sceneRefId: sceneRefId.trim(), image: null };
    const imgFileId = ref.kind === 'video' ? (ref.posterFileId ?? null) : ref.fileId;
    if (!imgFileId) return { source: 'unavailable', vaultAssetId: null, sceneRefId: ref.id, image: null };
    return {
      source: 'place_ref',
      vaultAssetId: null,
      sceneRefId: ref.id,
      image: {
        file: { kind: 'creative_file', fileId: imgFileId, mime: 'image/jpeg' },
        thumbUrl: `/v1/creative/assets/files/${imgFileId}`,
      },
    };
  }
  if (choice === 'none') return { source: 'none', vaultAssetId: null, image: null };
  if (typeof choice === 'string') {
    const asset = await vaultAssetById(input.client, input.account, choice);
    if (!asset || asset.type !== 'scene') return { source: 'unavailable', vaultAssetId: asset?.id ?? null, image: null };
    const [image] = await listVaultImages(input.account, asset, 1);
    return image
      ? { source: 'vault', vaultAssetId: asset.id, image }
      : { source: 'unavailable', vaultAssetId: asset.id, image: null };
  }
  if (choice !== undefined && choice !== null) return { source: 'unavailable', vaultAssetId: null, image: null };
  const matched = matchPinnedScene(input.pinned, placeName);
  if (!matched) return { source: 'unavailable', vaultAssetId: null, image: null };
  const [image] = await listVaultImages(input.account, matched, 1);
  return image
    ? { source: 'vault', vaultAssetId: matched.id, image }
    : { source: 'unavailable', vaultAssetId: matched.id, image: null };
}

/**
 * 45：一次解析镜头要发给 Seedance 的参考图。GET 明牌与 runTake 提交共用这份结果：
 * 画内人物按 cast 顺序取图，场景有图时预留最后一席；只对实际可读且入选的图连续编号。
 */
export async function resolveTakeRefs(
  client: pg.PoolClient,
  account: string,
  dossier: string,
  shot: Shot,
  state: Pick<WorldState, 'document'>,
): Promise<ResolvedTakeRefs> {
  const document = state.document;
  const portraits = await selectedPortraits(client, account, dossier);
  const pinned = await pinnedVaultRows(client, account, dossier);
  const place = document.entities.find((item) => item.id === shot.placeId);
  const placeName = place?.name ?? '';
  const sceneCandidates = pickSceneCandidates(place?.place?.refs);

  const sceneSelection = await resolveSceneSelection(
    { client, account, pinned },
    shot.vaultSceneId,
    shot.sceneRefId,
    place?.place?.refs,
    placeName,
  );
  const characterLimit = sceneSelection.image ? 8 : 9;
  const frames = shot.cast.map((member) =>
    (shot.camera.followEntityId === member.entityId && shot.camera.followMode === 'look') ||
    castInView(shot.camera as never, member.at as [number, number, number], (member.to ?? null) as [number, number, number] | null),
  );
  const anyInFrame = frames.some(Boolean);
  const refs: ResolvedTakeRef[] = [];
  const cast: ResolvedTakeRefs['cast'] = [];

  for (let index = 0; index < shot.cast.length; index += 1) {
    const member = shot.cast[index]!;
    const entity = document.entities.find((item) => item.id === member.entityId);
    const name = entity?.name ?? '人物';
    const inFrame = anyInFrame ? Boolean(frames[index]) : true;
    const selection = await resolveCharacterSelection({ client, account, portraits, pinned }, member, name, entity?.aliases ?? []);
    const thumbs: { index: number; thumbUrl: string }[] = [];
    if (inFrame)
      for (const image of selection.images) {
        if (refs.length >= characterLimit) break;
        const refIndex = refs.length + 1;
        refs.push({ index: refIndex, kind: 'character', entityId: member.entityId, thumbUrl: image.thumbUrl, file: image.file });
        thumbs.push({ index: refIndex, thumbUrl: image.thumbUrl });
      }
    cast.push({
      entityId: member.entityId,
      name,
      inFrame,
      source: selection.source,
      vaultAssetId: selection.vaultAssetId,
      thumbs,
    });
  }

  let sceneRefIndex: number | null = null;
  if (sceneSelection.image) {
    sceneRefIndex = refs.length + 1;
    refs.push({
      index: sceneRefIndex,
      kind: 'scene',
      entityId: null,
      thumbUrl: sceneSelection.image.thumbUrl,
      file: sceneSelection.image.file,
    });
  }

  return {
    artStyle: document.artStyle ?? null,
    refs,
    cast,
    scene: {
      placeName,
      source: sceneSelection.source,
      vaultAssetId: sceneSelection.vaultAssetId,
      sceneRefId: sceneSelection.sceneRefId ?? null,
      thumbUrl: sceneSelection.image?.thumbUrl ?? null,
      sceneCandidates,
    },
    sceneRefIndex,
  };
}

/** GET 只序列化展示字段，不泄露磁盘路径、字节或文件仓内部标识。 */
export function publicTakeRefs(resolved: ResolvedTakeRefs): TakeRefs {
  return {
    artStyle: resolved.artStyle,
    refs: resolved.refs.map((ref) => ({ index: ref.index, kind: ref.kind, entityId: ref.entityId, thumbUrl: ref.thumbUrl })),
    cast: resolved.cast.map((member) => ({
      entityId: member.entityId,
      name: member.name,
      inFrame: member.inFrame,
      source: member.source,
      vaultAssetId: member.vaultAssetId,
      thumbs: member.thumbs.map((thumb) => ({ index: thumb.index, thumbUrl: thumb.thumbUrl })),
    })),
    scene: { ...resolved.scene },
  };
}

/** GET /take-refs：镜头不存在 404；只读，不建候选、不转码、不调供应商。 */
export async function getShotTakeRefs(
  client: pg.PoolClient,
  account: string,
  dossier: string,
  shotId: string,
): Promise<TakeRefs> {
  const state = await loadWorld(client, account, dossier);
  const shot = shotsOf(state.document).find((item) => item.id === shotId);
  if (!shot) throw new ApiFailure('SHOT_NOT_FOUND', 404, '没有这个镜头。');
  return publicTakeRefs(await resolveTakeRefs(client, account, dossier, shot, state));
}

/** 提交边界：按已编号顺序读字节；任何一张在提交前失效都中断，避免图号错位。 */
export async function readTakeRefImages(
  client: pg.PoolClient,
  account: string,
  refs: ResolvedTakeRef[],
): Promise<{ mime: string; bytes: Uint8Array }[]> {
  const images: { mime: string; bytes: Uint8Array }[] = [];
  for (const ref of refs) {
    try {
      if (ref.file.kind === 'creative_file') {
        const image = await readImage(client, { account, fileId: ref.file.fileId });
        if (!image.bytes.byteLength) throw new Error('空文件');
        images.push({ mime: image.mime, bytes: new Uint8Array(image.bytes) });
      } else {
        const bytes = new Uint8Array(
          await readFile(join(assetDirOf(vaultRootOf(), account, ref.file.assetId), ...ref.file.relPath.split('/'))),
        );
        if (!bytes.byteLength) throw new Error('空文件');
        images.push({ mime: ref.file.mime, bytes });
      }
    } catch {
      throw new ApiFailure('TAKE_REF_UNAVAILABLE', 409, `第 ${ref.index} 张参考图（@图片${ref.index}）的文件已失效，先刷新参考图再出片。`);
    }
  }
  return images;
}

const patchTake = async (
  db: import('../db/database').Database,
  account: string,
  dossier: string,
  takeId: string,
  patch: Partial<ShotTake>,
): Promise<ShotTake | null> => {
  return db.withAccount(account, async (client) => {
    const state = await loadWorld(client, account, dossier, { lock: true });
    const takes = takesOf(state.document);
    const index = takes.findIndex((item) => item.id === takeId);
    if (index < 0) return null;
    const next = { ...takes[index]!, ...patch } as ShotTake;
    takes[index] = next;
    await client.query('update creative_world set revision=$3, document=$4::jsonb, updated_at=now() where account_id=$1 and dossier_id=$2', [
      account,
      dossier,
      state.revision + 1,
      JSON.stringify({ ...state.document, takes }),
    ]);
    await appendEvents(client, { account, dossier }, [{ type: 'creative.take', data: next }]);
    return next;
  });
};

/**
 * 视频产物统一入素材库：先登记（同一 fileId 只补镜像，不重复加版本），提交后再镜像。
 * 登记或镜像失败都不能掩盖已经落盘的 saved 状态。
 */
const syncVideoAsset = async (
  db: import('../db/database').Database,
  input: {
    account: string;
    dossier: string;
    legacyRef: string;
    folder: string;
    name: string;
    refs: { userType: string; userId: string; role: string; label: string }[];
    fileId: string;
    mime: string;
    cost?: ShotTake['cost'];
  },
): Promise<void> => {
  const assetId = await db
    .withAccount(input.account, async (client) => {
      const assetId = await upsertAsset(client, {
        account: input.account,
        dossier: input.dossier,
        legacyRef: input.legacyRef,
        folder: input.folder,
        name: input.name,
        kind: 'video',
        source: 'ai',
        refs: input.refs,
      });
      const existing = await client.query('select 1 from asset_version where asset_id=$1 and file_id=$2 limit 1', [
        assetId,
        input.fileId,
      ]);
      if (!existing.rowCount)
        await addAssetFileVersion(client, {
          account: input.account,
          dossier: input.dossier,
          assetId,
          fileId: input.fileId,
          mime: input.mime,
          actor: 'ai',
          ...(input.cost?.known && input.cost.value !== null
            ? { costCny: input.cost.value, costKnown: true }
            : { costKnown: Boolean(input.cost?.known) }),
        });
      return assetId;
    })
    .catch(() => null);
  if (!assetId) return;
  await db
    .withAccount(input.account, (client) => mirrorAssetById(client, { account: input.account, dossier: input.dossier, assetId }))
    .catch(() => undefined);
};

const recordUsage = async (
  db: import('../db/database').Database,
  account: string,
  dossier: string,
  provider: string,
  model: string,
  cost: ShotTake['cost'],
  note?: string,
) => {
  await db.withAccount(account, async (client) => {
    await client.query(
      `insert into usage_record(id,account_id,dossier_id,run_id,provider,model,known,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_cny,purpose,note)
       values(gen_random_uuid(),$1,$2,null,$3,$4,$5,null,null,null,null,$6,'creative_video',$7)`,
      [account, dossier, provider, model, Boolean(cost?.known), cost?.known && cost.value !== null ? cost.value.toFixed(6) : null, note ?? null],
    );
  });
};

/** 真出片：转码 → 上传签名 → 提交 → 轮询 → 取回存本机。 */
export async function runTake(
  deps: VideoDeps & { db: import('../db/database').Database },
  account: string,
  dossier: string,
  takeId: string,
): Promise<void> {
  const db = deps.db;
  const seedance = deps.seedance;
  if (!seedance) {
    await patchTake(db, account, dossier, takeId, { state: 'failed', failure: '本机没配置出片平台（缺 ARK_API_KEY）。' });
    return;
  }
  const context = await db.withAccount(account, async (client) => {
    const state = await loadWorld(client, account, dossier);
    const take = takesOf(state.document).find((item) => item.id === takeId);
    if (!take) throw new ApiFailure('TAKE_NOT_FOUND', 404, '这个候选不在了。');
    const shot = shotsOf(state.document).find((item) => item.id === take.shotId);
    if (!shot) throw new ApiFailure('SHOT_NOT_FOUND', 404, '镜头不在了。');
    const box = (state.document.whiteboxes ?? []) as { placeId: string; version: number; prims: { label?: string }[] }[];
    const current = box.filter((item) => item.placeId === shot.placeId).sort((a, b) => a.version - b.version).at(-1);
    const versions = await selectedVersions(client, account, dossier);
    const resolved = await resolveTakeRefs(client, account, dossier, shot, state);
    if (typeof shot.sceneRefId === 'string' && shot.sceneRefId.trim() && resolved.scene.source === 'unavailable') {
      throw new ApiFailure('TAKE_REF_UNAVAILABLE', 409, '本镜选中的地点实景参考图已失效，请重新选择后再出片。');
    }
    const workRow = (
      await client.query<{ document: WorkDocument }>(
        'select document from creative_work where account_id=$1 and dossier_id=$2 and work_id=$3',
        [account, dossier, shot.workId],
      )
    ).rows[0];
    const scene = workRow?.document.chapters.flatMap((chapter) => chapter.scenes).find((item) => item.id === shot.sceneId);
    const eventTimes = state.document.events
      .filter((event) => (scene?.eventIds ?? []).includes(event.id))
      .map((event) => `${event.start?.label ?? ''} ${event.start?.t ?? ''}`);
    return { state, take, shot, prims: current?.prims ?? [], versions, resolved, sceneText: scene?.text ?? '', eventTimes };
  });
  const { state, take, shot, prims, versions, resolved, sceneText, eventTimes } = context;
  try {
    let taskId = (take.state === 'generating' || take.state === 'failed') && take.taskId ? take.taskId : '';
    if (!taskId) {
      // 1) 预演 webm → mp4
      const previewUrl = shot.preview?.url;
      if (!previewUrl) throw new Error('这一镜没有预演片段。');
      const fileId = previewUrl.split('/').pop() ?? '';
      const preview = await db.withAccount(account, (client) => readImage(client, { account, fileId }));
      const mp4 = await transcodeToMp4(deps, new Uint8Array(preview.bytes), shot.durationSec);
      // 2) 上传 TOS 拿签名链接
      if (!deps.tos) throw new Error('本机没配置 TOS（缺 TOS_* 密钥），参考视频传不上去。');
      const key = `creative/${dossier}/${shot.id}/${take.id}-${Date.now()}.mp4`;
      const videoUrl = await uploadAndSign(deps.tos, key, mp4, 'video/mp4');
      // 3) 参考图：GET 明牌与提交共用同一次解析；按编号顺序读字节，失效就中断，避免错号发片
      const refImages = await db.withAccount(account, (client) => readTakeRefImages(client, account, resolved.refs));
      const cast: {
        name: string;
        index: number | null;
        imageIndexes: number[];
        color: string;
        at: [number, number, number];
        to?: [number, number, number] | null;
        facing?: number;
        inFrame: boolean;
      }[] = [];
      const place = state.document.entities.find((entity) => entity.id === shot.placeId);
      const isBlenderPreview = Boolean(place?.place?.blenderScene);
      for (let index = 0; index < resolved.cast.length; index += 1) {
        const member = resolved.cast[index]!;
        const shotMember = shot.cast[index]!;
        // Blender 预演人偶使用 fallbackClothColor；旧 Three.js 白模预演用立绘中段色，确保提示词颜色与 @视频1 画面一致
        let colorRgb: RGB = fallbackClothColor(member.entityId, index);
        if (!isBlenderPreview && member.source === 'portrait' && member.thumbs.length) {
          const image = refImages[member.thumbs[0]!.index - 1];
          if (image) colorRgb = await clothColorOf(deps, image.bytes, image.mime, member.entityId, index);
        }
        cast.push({
          name: member.name,
          index: member.thumbs[0]?.index ?? null,
          imageIndexes: member.thumbs.map((thumb) => thumb.index),
          color: colorName(colorRgb),
          at: shotMember.at as [number, number, number],
          to: (shotMember.to ?? null) as [number, number, number] | null,
          facing: shotMember.facing,
          inFrame: member.inFrame || (shot.camera.followEntityId === member.entityId && shot.camera.followMode === 'look'),
        });
      }

      const doors = prims.map((prim) => prim.label ?? '').filter((label) => /门/.test(label));
      const visiblePrims = prims.filter((prim) => {
        if ((prim as { from?: string }).from === 'shell') return false;
        const c = (prim as { c?: [number, number, number] }).c;
        return !c || primInView(shot.camera as never, c);
      });
      const contradictions = contradictionsOf(
        { ...shot, cast: shot.cast.filter((_, index) => resolved.cast[index]?.inFrame || (shot.camera.followEntityId === shot.cast[index]?.entityId && shot.camera.followMode === 'look')) },
        prims,
      );
      const followName = shot.camera.followEntityId
        ? (resolved.cast.find((member) => member.entityId === shot.camera.followEntityId)?.name ?? null)
        : null;
      const prompt = promptOfTake({
        shot,
        prims,
        cast,
        visiblePrims,
        artStyle: resolved.artStyle,
        doors: doors.length ? ['南墙正中（镜头背后）'] : [],
        lightText: lightWordsOf({ light: shot.light, sceneText, eventTimes }),
        sceneRefIndex: resolved.sceneRefIndex,
        dropAction: contradictions.length > 0,
        isBlenderPreview,
        followName,
      });
      // 4) 提交 + 轮询
      const submitted = await submitSeedance(seedance, {
        prompt,
        refImages,
        referenceVideoUrl: videoUrl,
        resolution: take.resolution,
        durationSec: take.durationSec,
      });
      taskId = submitted.taskId;
      await patchTake(db, account, dossier, takeId, {
        state: 'generating',
        provider: 'volcengine-ark',
        model: seedance.model ?? 'doubao-seedance-2-0-260128',
        taskId,
        basis: {
          ...take.basis,
          // 旧结构只容纳 01 立绘版本：按实际入选的立绘填；04 图靠 prompt 里的图号表达
          refImages: resolved.cast
            .filter((member) => member.source === 'portrait' && member.thumbs.length > 0)
            .map((member) => ({ assetVersionId: (versions.get(member.entityId)?.versionId ?? '') as string, view: 'portrait' as const })),
          prompt,
          mode: 'reference_video',
        },
      });
    }
    const isTransientNetError = (err: unknown): boolean => {
      const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err);
      return /fetch failed|timeout|aborted|econnreset|etimedout|enotfound|socket|network|502|503|504/i.test(msg);
    };
    const pollWithRetry = async (id: string): Promise<Awaited<ReturnType<typeof pollSeedance>>> => {
      let lastErr: unknown;
      for (let attempt = 0; attempt < 6; attempt += 1) {
        try {
          return await pollSeedance(seedance, id);
        } catch (err) {
          lastErr = err;
          if (!isTransientNetError(err) || attempt === 5) throw err;
          await new Promise((done) => setTimeout(done, Math.min(20_000, 3000 * (attempt + 1))));
        }
      }
      throw lastErr;
    };
    let result = await pollWithRetry(taskId);
    const started = Date.now();
    while (result.state === 'running' && Date.now() - started < 12 * 60 * 1000) {
      await new Promise((done) => setTimeout(done, 8000));
      result = await pollWithRetry(taskId);
    }
    if (result.state === 'failed') throw new Error(result.error);
    if (result.state === 'running') throw new Error('等太久还没出（超过 12 分钟）。');
    // 5) 取回存本机（取不回来就记下平台地址，重试只重新取回、不再付费）
    let bytes: Uint8Array | null = null;
    let downloadErr = '';
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const videoResponse = await fetch(result.videoUrl, { signal: AbortSignal.timeout(180_000) });
        if (!videoResponse.ok) {
          downloadErr = `片子取不回来（${videoResponse.status}）。`;
          if (videoResponse.status >= 400 && videoResponse.status < 500) break;
        } else {
          bytes = new Uint8Array(await videoResponse.arrayBuffer());
          break;
        }
      } catch (err) {
        downloadErr = `片子下载中断（${err instanceof Error ? err.message : String(err)}）。`;
      }
      if (attempt < 2) await new Promise((done) => setTimeout(done, 3000 * (attempt + 1)));
    }
    if (!bytes) {
      throw new Error(`UNSAVED:${JSON.stringify({ url: result.videoUrl, reason: downloadErr || '片子取不回来。' })}`);
    }
    const file = await db.withAccount(account, (client) => saveImage(client, { account, dossier, bytes, mime: 'video/mp4', width: null, height: null }));
    let posterUrl: string | null = null;
    try {
      const poster = await extractPoster(deps, bytes);
      const posterFile = await db.withAccount(account, (client) => saveImage(client, { account, dossier, bytes: poster, mime: 'image/jpeg', width: null, height: null }));
      posterUrl = posterFile.url;
    } catch {
      posterUrl = null;
    }
    const cost = videoCost(seedance, result.usage, true);
    await patchTake(db, account, dossier, takeId, { state: 'saved', url: file.url, posterUrl, cost });
    await recordCreativeAction(db, account, dossier, `出片：镜 ${shot.n} → 候选 ${take.n}`, { shotId: shot.id, takeId }).catch(() => undefined);
    const savedFileId = file.url.split('/').pop();
    if (savedFileId)
      await syncVideoAsset(db, {
        account,
        dossier,
        legacyRef: `shot_take:${shot.id}`,
        folder: '视频/出片',
        name: `镜 ${shot.n}`,
        refs: [{ userType: 'shot', userId: shot.id, role: '出片', label: `镜头 ${shot.n}` }],
        fileId: savedFileId,
        mime: 'video/mp4',
        cost,
      });
    await recordUsage(db, account, dossier, 'volcengine-ark', seedance.model ?? 'doubao-seedance-2-0-260128', cost);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith('UNSAVED:')) {
      let pendingUrl = '';
      let reason = '片子还没取回来。';
      try {
        const detail = JSON.parse(message.slice('UNSAVED:'.length)) as { url?: unknown; reason?: unknown };
        if (typeof detail.url === 'string') pendingUrl = detail.url;
        if (typeof detail.reason === 'string') reason = detail.reason;
      } catch {
        // 兼容旧格式：整段只当失败原因，不拿 URL 去拼
      }
      await patchTake(db, account, dossier, takeId, { state: 'unsaved', failure: reason });
      if (pendingUrl)
        await db.withAccount(account, async (client) => {
          const current = await loadWorld(client, account, dossier, { lock: true });
          await client.query('update creative_world set document=$3::jsonb where account_id=$1 and dossier_id=$2', [account, dossier, JSON.stringify({ ...current.document, pendingUrls: { ...(current.document as { pendingUrls?: Record<string, string> }).pendingUrls, [takeId]: pendingUrl } })]);
        });
      return;
    }
    await patchTake(db, account, dossier, takeId, { state: 'failed', failure: message.slice(0, 300) });
    const latestAfterFail = await db.withAccount(account, (client) => loadWorld(client, account, dossier)).catch(() => null);
    const failedTake = latestAfterFail ? takesOf(latestAfterFail.document).find((item) => item.id === takeId) : null;
    const submittedTaskId = failedTake?.taskId ?? take.taskId ?? null;
    await recordUsage(
      db,
      account,
      dossier,
      'volcengine-ark',
      seedance.model ?? 'doubao-seedance-2-0-260128',
      submittedTaskId ? { value: null, known: false } : { value: 0, known: true },
      submittedTaskId ? `任务 ${submittedTaskId} 轮询中断（费用未知，可点重试免费查回）` : '平台未收费：这一镜没出成',
    );
  }
}

/** 重试：重新取回 unsaved 的片子，或对已拿到 taskId 的 failed/generating 候选免费查回结果（不重新付费提交）。 */
export async function retryTake(
  deps: VideoDeps & { db: import('../db/database').Database },
  account: string,
  dossier: string,
  takeId: string,
): Promise<ShotTake | null> {
  const db = deps.db;
  const state = await db.withAccount(account, (client) => loadWorld(client, account, dossier));
  const take = takesOf(state.document).find((item) => item.id === takeId);
  if (!take) return null;
  let pendingUrl = (state.document as { pendingUrls?: Record<string, string> }).pendingUrls?.[takeId] ?? null;
  let rescuedCost: ShotTake['cost'] = take.cost ?? null;
  if (!pendingUrl && take.taskId && (take.state === 'failed' || take.state === 'generating' || take.state === 'unsaved')) {
    if (!deps.seedance) return take;
    try {
      const polled = await pollSeedance(deps.seedance, take.taskId);
      if (polled.state === 'running') {
        const patched = await patchTake(db, account, dossier, takeId, { state: 'generating', failure: null });
        void runTake(deps, account, dossier, takeId).catch(() => undefined);
        return patched;
      }
      if (polled.state === 'failed') {
        return patchTake(db, account, dossier, takeId, { state: 'failed', failure: polled.error.slice(0, 300) });
      }
      pendingUrl = polled.videoUrl;
      rescuedCost = videoCost(deps.seedance, polled.usage, true);
    } catch (error) {
      return patchTake(db, account, dossier, takeId, { failure: (error instanceof Error ? error.message : String(error)).slice(0, 300) });
    }
  }
  if (!pendingUrl) return take;
  try {
    const response = await fetch(pendingUrl, { signal: AbortSignal.timeout(180_000) });
    if (!response.ok) throw new Error(`片子还是取不回来（${response.status}）。`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const file = await db.withAccount(account, (client) => saveImage(client, { account, dossier, bytes, mime: 'video/mp4', width: null, height: null }));
    let posterUrl: string | null = null;
    try {
      const poster = await extractPoster(deps, bytes);
      const posterFile = await db.withAccount(account, (client) => saveImage(client, { account, dossier, bytes: poster, mime: 'image/jpeg', width: null, height: null }));
      posterUrl = posterFile.url;
    } catch {
      posterUrl = null;
    }
    const saved = await patchTake(db, account, dossier, takeId, {
      state: 'saved',
      url: file.url,
      posterUrl,
      failure: null,
      ...(rescuedCost ? { cost: rescuedCost } : {}),
    });
    const shot = shotsOf(state.document).find((item) => item.id === take.shotId);
    const savedFileId = file.url.split('/').pop();
    if (savedFileId)
      await syncVideoAsset(db, {
        account,
        dossier,
        legacyRef: `shot_take:${take.shotId}`,
        folder: '视频/出片',
        name: `镜 ${shot?.n ?? take.n}`,
        refs: [{ userType: 'shot', userId: take.shotId, role: '出片', label: `镜头 ${shot?.n ?? take.n}` }],
        fileId: savedFileId,
        mime: 'video/mp4',
        ...(rescuedCost ? { cost: rescuedCost } : {}),
      });
    if (rescuedCost && deps.seedance) {
      await recordUsage(db, account, dossier, 'volcengine-ark', deps.seedance.model ?? 'doubao-seedance-2-0-260128', rescuedCost, `重试免费取回：${take.taskId ?? takeId}`);
    }
    return saved;
  } catch (error) {
    return patchTake(db, account, dossier, takeId, { state: 'unsaved', failure: (error instanceof Error ? error.message : String(error)).slice(0, 300) });
  }
}

/** 选用；null 取消。 */
export async function selectTake(
  client: pg.PoolClient,
  account: string,
  dossier: string,
  shotId: string,
  takeId: string | null,
): Promise<Shot[]> {
  const state = await loadWorld(client, account, dossier, { lock: true });
  const shots = shotsOf(state.document);
  const index = shots.findIndex((item) => item.id === shotId);
  if (index < 0) throw new ApiFailure('SHOT_NOT_FOUND', 404, '没有这个镜头。');
  if (takeId && !takesOf(state.document).some((item) => item.id === takeId && item.shotId === shotId))
    throw new ApiFailure('TAKE_NOT_FOUND', 404, '没有这个候选。');
  shots[index] = { ...shots[index]!, selectedTakeId: takeId };
  await client.query('update creative_world set revision=$3, document=$4::jsonb, updated_at=now() where account_id=$1 and dossier_id=$2', [
    account,
    dossier,
    state.revision + 1,
    JSON.stringify({ ...state.document, shots }),
  ]);
  await appendEvents(client, { account, dossier }, [{ type: 'creative.shot', data: { workId: shots[index]!.workId, sceneId: shots[index]!.sceneId, shots } }]);
  return shots;
}

/** 拼成片：按镜号顺序硬切拼接选用的候选。 */
export async function cutScene(
  deps: VideoDeps & { db: import('../db/database').Database },
  account: string,
  dossier: string,
  workId: string,
  sceneId: string,
): Promise<SceneCut> {
  const db = deps.db;
  const context = await db.withAccount(account, async (client) => {
    const state = await loadWorld(client, account, dossier);
    const workRow = (
      await client.query<{ document: WorkDocument }>(
        'select document from creative_work where account_id=$1 and dossier_id=$2 and work_id=$3',
        [account, dossier, workId],
      )
    ).rows[0];
    const scene = workRow?.document.chapters.flatMap((chapter) => chapter.scenes).find((item) => item.id === sceneId);
    return { state, sceneTitle: scene?.title?.trim() || '成片' };
  });
  const { state, sceneTitle } = context;
  const shots = shotsOf(state.document)
    .filter((shot) => shot.workId === workId && shot.sceneId === sceneId)
    .sort((a, b) => a.n - b.n);
  const missing = shots.filter((shot) => !shot.selectedTakeId).map((shot) => `第 ${shot.n} 镜`);
  if (!shots.length) throw new ApiFailure('SHOT_NOT_FOUND', 404, '这一场还没有镜头。');
  if (missing.length) throw new ApiFailure('CUT_INCOMPLETE', 422, `这些镜头还没选用候选：${missing.join('、')}`);
  const takes = takesOf(state.document);
  const videos: Uint8Array[] = [];
  let totalSec = 0;
  for (const shot of shots) {
    const take = takes.find((item) => item.id === shot.selectedTakeId);
    if (!take?.url) throw new ApiFailure('CUT_INCOMPLETE', 422, `第 ${shot.n} 镜的候选还没有片子。`);
    const fileId = take.url.split('/').pop() ?? '';
    const file = await db.withAccount(account, (client) => readImage(client, { account, fileId }));
    videos.push(new Uint8Array(file.bytes));
    totalSec += take.durationSec;
  }
  const cut: SceneCut = {
    workId,
    sceneId,
    shots: shots.map((shot) => ({ shotId: shot.id, takeId: shot.selectedTakeId ?? null })),
    file: { state: 'building' },
  };
  await db.withAccount(account, async (client) => {
    const current = await loadWorld(client, account, dossier, { lock: true });
    const cuts = ((current.document.cuts ?? []) as SceneCut[]).filter((item) => !(item.workId === workId && item.sceneId === sceneId));
    await client.query('update creative_world set revision=$3, document=$4::jsonb, updated_at=now() where account_id=$1 and dossier_id=$2', [
      account,
      dossier,
      current.revision + 1,
      JSON.stringify({ ...current.document, cuts: [...cuts, cut] }),
    ]);
    await appendEvents(client, { account, dossier }, [{ type: 'creative.cut', data: cut }]);
  });
  try {
    const merged = await concatVideos(deps, videos);
    const file = await db.withAccount(account, (client) => saveImage(client, { account, dossier, bytes: merged, mime: 'video/mp4', width: null, height: null }));
    cut.file = { state: 'saved', url: file.url, durationSec: totalSec };
  } catch (error) {
    cut.file = { state: 'failed', failure: (error instanceof Error ? error.message : String(error)).slice(0, 300) };
  }
  await db.withAccount(account, async (client) => {
    const current = await loadWorld(client, account, dossier, { lock: true });
    const cuts = ((current.document.cuts ?? []) as SceneCut[]).filter((item) => !(item.workId === workId && item.sceneId === sceneId));
    await client.query('update creative_world set revision=$3, document=$4::jsonb, updated_at=now() where account_id=$1 and dossier_id=$2', [
      account,
      dossier,
      current.revision + 1,
      JSON.stringify({ ...current.document, cuts: [...cuts, cut] }),
    ]);
    await appendEvents(client, { account, dossier }, [{ type: 'creative.cut', data: cut }]);
  });
  const cutFileId = cut.file?.state === 'saved' ? cut.file.url?.split('/').pop() : undefined;
  if (cutFileId)
    await syncVideoAsset(db, {
      account,
      dossier,
      legacyRef: `scene_cut:${workId}:${sceneId}`,
      folder: '视频/成片',
      name: sceneTitle,
      refs: [{ userType: 'scene', userId: sceneId, role: '成片', label: sceneTitle }],
      fileId: cutFileId,
      mime: 'video/mp4',
    });
  return cut;
}
