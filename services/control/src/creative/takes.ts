/**
 * 出片候选（契约 §13.9 3B）：预演转 mp4 → TOS 签名 → Seedance → 取回存本机；选用与拼片。
 */

import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { SceneCut, Shot, ShotTake } from '@reinlab/contracts';
import { ApiFailure } from '../api/errors';
import { recordCreativeAction } from './action-log';
import { addAssetFileVersion, mirrorAssetById, upsertAsset } from './asset-library-store';
import { appendEvents } from './events';
import { loadWorld } from './service';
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
import { assetDirOf, safeRelativePath, vaultRootOf } from './vault/files';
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
  /** 说明和走位矛盾时不附 action。 */
  dropAction?: boolean;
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
    ? `场景氛围、真实室内材质与光影质感参考 @图片${input.sceneRefIndex}，把 @视频1 中的白模房间与家具渲染为同等真实的实拍质感。`
    : '';
  const action = !input.dropAction && input.shot.action?.trim() ? `导演写的动作：${input.shot.action.replace(/[。；;]?$/, '')}。` : '';
  const dialogue = input.shot.dialogue ? `对白：「${input.shot.dialogue.replace(/[。；;]?$/, '')}」。` : '';
  const styleLine = input.artStyle?.trim()
    ? `画风：${input.artStyle.replace(/[。；;]?$/, '')}。`
    : '画风：真实电影实拍质感，35mm 胶片摄影、自然皮肤与织物纹理、真实室内暗部光影；仅参考 @视频1 的机位构图与空间关系，将白模与人偶彻底替换为真实演员与实景道具，不要出现 3D 渲染、CG 动画或塑料人偶质感。';
  return [
    `完全参考 @视频1 的机位、构图、镜头推进、家具位置和人物走位：@视频1 是白模预演`,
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

/** 镜头说明和 cast 走位矛盾时提醒作者（不回退，只提示）。 */
export function contradictionsOf(shot: Shot, prims: { label?: string; c?: number[] }[]): string[] {
  const out: string[] = [];
  const words = String(shot.action ?? '');
  for (const member of shot.cast) {
    const near = positionWord(member.at as [number, number, number], prims);
    for (const place of ['门', '柜台', '窗口', '桌'])
      if (words.includes(place) && !near.includes(place)) out.push(`镜头说明里提到「${place}」，但这一镜的人站在${near}——按走位生成提示词，说明只作补充`);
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
    const portraits = await selectedPortraits(client, account, dossier);
    const versions = await selectedVersions(client, account, dossier);
    const workRow = (
      await client.query<{ document: WorkDocument }>(
        'select document from creative_work where account_id=$1 and dossier_id=$2 and work_id=$3',
        [account, dossier, shot.workId],
      )
    ).rows[0];
    // 44 补强：查当前档案已钉入的公共库人物/场景资产，出片时直接复用其高清参考图，免去重复画立绘。
    const pinnedVault = (
      await client.query<{
        id: string;
        type: 'character' | 'scene';
        name: string;
        payload: { turnaroundPath?: string | null; refs?: { path: string; rawPath?: string | null; view?: string }[] };
        files: { path: string; mime: string }[];
      }>(
        `select v.id, v.type, v.name, v.payload, v.files
           from vault_ref r
           join vault_asset v on v.account_id = r.account_id and v.id = r.vault_id
          where r.account_id = $1 and r.dossier_id = $2
            and v.status = 'active' and v.type in ('character', 'scene')
          order by r.created_at desc`,
        [account, dossier],
      ).catch(() => ({ rows: [] }))
    ).rows;
    const scene = workRow?.document.chapters.flatMap((chapter) => chapter.scenes).find((item) => item.id === shot.sceneId);
    const eventTimes = state.document.events
      .filter((event) => (scene?.eventIds ?? []).includes(event.id))
      .map((event) => `${event.start?.label ?? ''} ${event.start?.t ?? ''}`);
    return { state, take, shot, prims: current?.prims ?? [], portraits, versions, pinnedVault, sceneText: scene?.text ?? '', eventTimes };
  });
  const { state, take, shot, prims, portraits, pinnedVault, sceneText, eventTimes } = context;
  try {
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
    // 3) 参考图：画内人物优先用 01 立绘，没画立绘则直连本档案钉入的 04 公共库人物参考图/三视图；再附 1 张 04 公共库场景参考图压实拍质感
    const readVaultRefImage = async (
      asset: (typeof pinnedVault)[number],
      relPath: string | null | undefined,
    ): Promise<{ mime: string; bytes: Uint8Array } | null> => {
      const safe = safeRelativePath(relPath ?? '');
      if (!safe) return null;
      const manifest = (asset.files ?? []).find((f) => f.path === safe);
      const mime = manifest?.mime ?? (safe.endsWith('.png') ? 'image/png' : 'image/jpeg');
      if (!mime.startsWith('image/')) return null;
      try {
        const bytes = new Uint8Array(await readFile(join(assetDirOf(vaultRootOf(), account, asset.id), safe)));
        return bytes.byteLength > 0 ? { mime, bytes } : null;
      } catch {
        return null;
      }
    };
    const matchVaultChar = (name: string, aliases: string[]) => {
      const pool = pinnedVault.filter((v) => v.type === 'character');
      const names = [name, ...aliases].map((s) => s.trim()).filter(Boolean);
      return (
        pool.find((v) => names.includes(v.name.trim())) ??
        pool.find((v) => names.some((n) => v.name.includes(n) || n.includes(v.name)))
      );
    };
    const matchVaultScene = (placeName: string) => {
      const pool = pinnedVault.filter((v) => v.type === 'scene');
      if (!pool.length) return null;
      const exact = pool.find((v) => v.name === placeName || v.name.includes(placeName) || placeName.includes(v.name));
      if (exact) return exact;
      const chars = [...new Set([...placeName].filter((ch) => /[\u4e00-\u9fff]/.test(ch)))];
      let best: { asset: (typeof pool)[number]; score: number } | null = null;
      for (const asset of pool) {
        const score = chars.filter((ch) => asset.name.includes(ch)).length;
        if (score >= 2 && (!best || score > best.score)) best = { asset, score };
      }
      if (best) return best.asset;
      return pool.length === 1 ? pool[0]! : null;
    };

    const refImages: { mime: string; bytes: Uint8Array }[] = [];
    const castFrames = shot.cast.map((member) =>
      castInView(shot.camera as never, member.at as [number, number, number], (member.to ?? null) as [number, number, number] | null),
    );
    const anyInFrame = castFrames.some(Boolean);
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
    let index = 0;
    for (const member of shot.cast) {
      const entity = state.document.entities.find((item) => item.id === member.entityId);
      const name = entity?.name ?? '人物';
      const inFrame = anyInFrame ? castFrames[index]! : true;
      const portrait = portraits.get(member.entityId);
      let colorRgb: RGB = fallbackClothColor(member.entityId, index);
      const imageIndexes: number[] = [];
      if (inFrame) {
        if (portrait) {
          const pid = portrait.url.split('/').pop() ?? '';
          try {
            const image = await db.withAccount(account, (client) => readImage(client, { account, fileId: pid }));
            const bytes = new Uint8Array(image.bytes);
            colorRgb = await clothColorOf(deps, bytes, image.mime, member.entityId, index);
            if (refImages.length < 9) {
              refImages.push({ mime: image.mime, bytes });
              imageIndexes.push(refImages.length);
            }
          } catch {
            // 读图失败回退
          }
        } else {
          // 没画 01 立绘：自动直连 04 公共库同名人物的三视图或前两张主参考图（3D 预演仍用 fallback 色，所以 colorRgb 保持与人偶一致）
          const vchar = matchVaultChar(name, entity?.aliases ?? []);
          if (vchar) {
            const paths: string[] = [];
            if (vchar.payload?.turnaroundPath) paths.push(vchar.payload.turnaroundPath);
            for (const ref of vchar.payload?.refs ?? []) {
              if (paths.length >= 2) break;
              if (ref.path && !paths.includes(ref.path)) paths.push(ref.path);
            }
            for (const rel of paths.slice(0, 2)) {
              if (refImages.length >= 8) break; // 留 1 槽给场景参考图
              const img = await readVaultRefImage(vchar, rel);
              if (img) {
                refImages.push(img);
                imageIndexes.push(refImages.length);
              }
            }
          }
        }
      }
      cast.push({
        name,
        index: imageIndexes[0] ?? null,
        imageIndexes,
        color: colorName(colorRgb),
        at: member.at as [number, number, number],
        to: (member.to ?? null) as [number, number, number] | null,
        facing: member.facing,
        inFrame,
      });
      index += 1;
    }
    // 场景参考图（04 公共库 scene）：把白模房间的材质、光照与真实氛围锚定到实拍图
    let sceneRefIndex: number | null = null;
    const placeEntity = state.document.entities.find((item) => item.id === shot.placeId);
    const vscene = matchVaultScene(placeEntity?.name ?? '');
    if (vscene && refImages.length < 9) {
      const scenePath = vscene.payload?.refs?.[0]?.path ?? vscene.files?.[0]?.path;
      const img = await readVaultRefImage(vscene, scenePath);
      if (img) {
        refImages.push(img);
        sceneRefIndex = refImages.length;
      }
    }

    const doors = prims.map((prim) => prim.label ?? '').filter((label) => /门/.test(label));
    const visiblePrims = prims.filter((prim) => {
      if ((prim as { from?: string }).from === 'shell') return false;
      const c = (prim as { c?: [number, number, number] }).c;
      return !c || primInView(shot.camera as never, c);
    });
    const contradictions = contradictionsOf(
      { ...shot, cast: shot.cast.filter((_, i) => !anyInFrame || castFrames[i]) },
      prims,
    );
    const prompt = promptOfTake({
      shot,
      prims,
      cast,
      visiblePrims,
      artStyle: (state.document as { artStyle?: string | null }).artStyle ?? null,
      doors: doors.length ? ['南墙正中（镜头背后）'] : [],
      lightText: lightWordsOf({ light: shot.light, sceneText, eventTimes }),
      sceneRefIndex,
      dropAction: contradictions.length > 0,
    });
    // 4) 提交 + 轮询
    const submitted = await submitSeedance(seedance, {
      prompt,
      refImages: refImages.slice(0, 9),
      referenceVideoUrl: videoUrl,
      resolution: take.resolution,
      durationSec: take.durationSec,
    });
    await patchTake(db, account, dossier, takeId, {
      state: 'generating',
      provider: 'volcengine-ark',
      model: seedance.model ?? 'doubao-seedance-2-0-260128',
      taskId: submitted.taskId,
      basis: {
        ...take.basis,
        refImages: shot.cast
          .filter((member) => portraits.get(member.entityId))
          .map((member) => ({ assetVersionId: (context.versions.get(member.entityId)?.versionId ?? '') as string, view: 'portrait' as const })),
        prompt,
        mode: 'reference_video',
      },
    });
    let result = await pollSeedance(seedance, submitted.taskId);
    const started = Date.now();
    while (result.state === 'running' && Date.now() - started < 12 * 60 * 1000) {
      await new Promise((done) => setTimeout(done, 8000));
      result = await pollSeedance(seedance, submitted.taskId);
    }
    if (result.state === 'failed') throw new Error(result.error);
    if (result.state === 'running') throw new Error('等太久还没出（超过 12 分钟）。');
    // 5) 取回存本机（取不回来就记下平台地址，重试只重新取回、不再付费）
    const videoResponse = await fetch(result.videoUrl, { signal: AbortSignal.timeout(180_000) });
    if (!videoResponse.ok) {
      const reason = `片子取不回来（${videoResponse.status}）。`;
      throw new Error(`UNSAVED:${JSON.stringify({ url: result.videoUrl, reason })}`);
    }
    const bytes = new Uint8Array(await videoResponse.arrayBuffer());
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
    await recordUsage(db, account, dossier, 'volcengine-ark', seedance.model ?? 'doubao-seedance-2-0-260128', { value: 0, known: true }, '平台未收费：这一镜没出成');
  }
}

/** 重试：只重新取回 unsaved 的片子，不重新出片。 */
export async function retryTake(
  deps: VideoDeps & { db: import('../db/database').Database },
  account: string,
  dossier: string,
  takeId: string,
): Promise<ShotTake | null> {
  const db = deps.db;
  const state = await db.withAccount(account, (client) => loadWorld(client, account, dossier));
  const take = takesOf(state.document).find((item) => item.id === takeId);
  if (!take || take.state !== 'unsaved') return take ?? null;
  const pendingUrl = (state.document as { pendingUrls?: Record<string, string> }).pendingUrls?.[takeId];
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
    const saved = await patchTake(db, account, dossier, takeId, { state: 'saved', url: file.url, posterUrl });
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
      });
    return saved;
  } catch (error) {
    return patchTake(db, account, dossier, takeId, { failure: (error instanceof Error ? error.message : String(error)).slice(0, 300) });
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
