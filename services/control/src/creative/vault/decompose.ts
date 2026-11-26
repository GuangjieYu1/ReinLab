/**
 * 五轨视频拆解：浏览器只传采样帧，服务端校验、估上界、原子预留，
 * 再按「帧号/遥测/图」交错发给视觉模型；逐轨结构校验通过后一次事务入库。
 */

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import sharp from 'sharp';
import type { Beat, CameraKey, Cost, Decompose, Job, Motion, Sequence, VaultAsset, VaultError, VaultPose as Pose, VaultTrack as Track } from '@reinlab/contracts';
import { ApiFailure } from '../../api/errors';
import type { Database } from '../../db/database';
import { currentPeriod } from '../../budget';
import { extractJson } from '../model-call';
import { describeFrames, type VisionConfig, type VisionPart, type VisionPricing, type VisionUsage } from '../breakdown-vlm';
import { createVaultAsset } from './assets';
import { mirrorAsset, removeAssetFiles, vaultFileUrl, writeAssetFiles } from './files';
import { compileMesh2Motion, meshCatalog, type Mesh2MotionDeps } from './mesh2motion';

export type DecomposeDeps = {
  root: string;
  mirrorRoot: string;
  vision: VisionConfig | null;
  mesh2motion: Mesh2MotionDeps;
};

const PROCESS_STARTED_AT = Date.now();
const RUNNING = new Set<string>();

const v3 = z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]);
const cameraKey = z.object({ frame: z.number().int().min(0).max(10_000_000), position: v3, target: v3 }).strict();
const pose = z.object({ frame: z.number().int().min(0).max(10_000_000), euler: z.record(v3) }).strict();
const face = z.object({ name: z.string().trim().min(1).max(40), score: z.number().finite().min(0).max(1) }).strict();

export const DecomposeBody = z
  .object({
    title: z.string().trim().min(1).max(80),
    tracks: z
      .array(z.enum(['character', 'scene', 'motion', 'camera', 'performance']))
      .min(1)
      .max(5)
      .refine((tracks) => new Set(tracks).size === tracks.length, { message: '轨道重复。' }),
    durationSec: z.number().finite().positive().max(3600),
    maxCostCny: z.number().finite().nonnegative(),
    motionEngine: z.enum(['mesh2motion', 'kalidokit', 'posecode']).optional(),
    frames: z
      .array(
        z
          .object({
            frame: z.number().int().min(0).max(10_000_000),
            jpegBase64: z.string().min(1).max(400_000),
            face: z.array(face).max(52).nullable(),
            energy: z.number().finite().nonnegative().max(1_000_000),
          })
          .strict(),
      )
      .min(1)
      .max(6),
    camera: z.array(cameraKey).min(1).max(240).optional(),
    poses: z.array(pose).min(1).max(240).optional(),
  })
  .strict();

export type DecomposeInput = z.infer<typeof DecomposeBody>;

type StagedFrame = {
  frame: number;
  path: string;
  face: { name: string; score: number }[] | null;
  energy: number;
  width: number;
  height: number;
  bytes: number;
};

type StoredInput = {
  frames: StagedFrame[];
  durationSec: number;
  camera?: CameraKey[];
  poses?: Pose[];
  motionEngine?: Motion['engine'];
};

type Row = {
  id: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  title: string;
  tracks: Track[];
  input: StoredInput;
  budget: { estimatedCny?: number; inputTokensUpper?: number; outputTokensUpper?: number };
  reserved_cny: string;
  cost_known: boolean;
  cost_cny: string | null;
  asset_ids: Partial<Record<Track, string>>;
  error: VaultError | null;
  started_at: string | null;
  finished_at: string | null;
};

const trackSet = (tracks: Track[]) => new Set(tracks);

const costOfRow = (row: Row): Cost =>
  row.cost_known && row.cost_cny !== null ? { value: Number(row.cost_cny), known: true } : { value: null, known: false };

export const jobOf = (row: Row): Job => ({
  id: row.id,
  status: row.status,
  tracks: row.tracks,
  assetIds: row.asset_ids ?? {},
  cost: costOfRow(row),
  error: row.error ?? null,
});

const pricingOf = (vision: VisionConfig | null): VisionPricing | null => {
  if (!vision) return null;
  const direct = vision.pricing;
  if (direct && Number.isFinite(direct.inputPerMillion) && Number.isFinite(direct.outputPerMillion)) return direct;
  if (Number.isFinite(vision.pricePerMillionInput) && Number.isFinite(vision.pricePerMillionOutput))
    return { inputPerMillion: vision.pricePerMillionInput!, outputPerMillion: vision.pricePerMillionOutput! };
  return null;
};

const maxFrameOf = (durationSec: number) => Math.ceil(durationSec * 24) - 1;

/**
 * 校验采样：真 JPEG、长边 ≤480、单张解码 ≤256 KiB、24fps 帧号升序去重、范围合法。
 * 返回的元数据只留在服务端；base64 不落库。
 */
export async function validateDecompose(input: DecomposeInput): Promise<{ frames: { frame: number; bytes: Buffer; face: Decompose['frames'][number]['face']; energy: number; width: number; height: number }[] }> {
  const maxFrame = maxFrameOf(input.durationSec);
  const frames: { frame: number; bytes: Buffer; face: Decompose['frames'][number]['face']; energy: number; width: number; height: number }[] = [];
  let previous = -1;
  for (const item of input.frames) {
    if (item.frame <= previous) throw new ApiFailure('INVALID_INPUT', 400, '采样帧号必须按 24fps 升序且不重复。');
    if (item.frame > maxFrame) throw new ApiFailure('INVALID_INPUT', 400, '采样帧号超出视频时长。');
    previous = item.frame;
    const bytes = Buffer.from(item.jpegBase64, 'base64');
    if (!bytes.length || bytes.length > 256 * 1024) throw new ApiFailure('INVALID_INPUT', 400, '单张采样解码后必须在 256 KiB 以内。');
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff || bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9)
      throw new ApiFailure('INVALID_INPUT', 400, '采样必须是真实 JPEG。');
    let metadata;
    try {
      metadata = await sharp(bytes).metadata();
      // 真正解码一次，拒绝只有文件头的假图。
      await sharp(bytes).resize({ width: 8, height: 8, fit: 'inside' }).jpeg({ quality: 40 }).toBuffer();
    } catch {
      throw new ApiFailure('INVALID_INPUT', 400, '采样 JPEG 解码失败。');
    }
    if (metadata.format !== 'jpeg' || !metadata.width || !metadata.height) throw new ApiFailure('INVALID_INPUT', 400, '采样必须是真实 JPEG。');
    if (Math.max(metadata.width, metadata.height) > 480) throw new ApiFailure('INVALID_INPUT', 400, '采样长边不能超过 480px。');
    frames.push({ frame: item.frame, bytes, face: item.face, energy: item.energy, width: metadata.width, height: metadata.height });
  }
  if (input.tracks.includes('camera')) {
    if (!input.camera?.length) throw new ApiFailure('INVALID_INPUT', 400, '运镜轨缺 CameraKey 采样，请重采或取消该轨。');
    let prev = -1;
    for (const key of input.camera) {
      if (key.frame <= prev || key.frame > maxFrame) throw new ApiFailure('INVALID_INPUT', 400, 'CameraKey 帧号必须升序且在视频时长内。');
      prev = key.frame;
    }
  }
  if (input.tracks.includes('motion')) {
    const engine = input.motionEngine ?? 'mesh2motion';
    if (engine === 'posecode') throw new ApiFailure('COMPILE_INVALID', 422, 'Posecode DSL 暂未启用，本批请用 Mesh2Motion 或 Kalidokit。');
    if (engine === 'kalidokit') {
      if (!input.poses?.length) throw new ApiFailure('INVALID_INPUT', 400, '实测动作轨缺骨骼 Pose 采样，请重采或取消该轨。');
      let prev = -1;
      for (const item of input.poses) {
        if (item.frame <= prev || item.frame > maxFrame) throw new ApiFailure('INVALID_INPUT', 400, 'Pose 帧号必须升序且在视频时长内。');
        prev = item.frame;
      }
    }
  }
  return { frames };
}

export function estimateDecomposition(
  frames: { width: number; height: number }[],
  tracks: Track[],
  pricing: VisionPricing,
): { inputTokensUpper: number; outputTokensUpper: number; costCny: number } {
  const imageTokens = frames.reduce((sum, frame) => sum + Math.ceil((frame.width * frame.height) / 750) + 300, 0);
  const inputTokensUpper = imageTokens + 2000 + tracks.length * 400;
  const outputTokensUpper = Math.min(8192, tracks.length * 1200 + 400);
  const cost = (inputTokensUpper * pricing.inputPerMillion + outputTokensUpper * pricing.outputPerMillion) / 1_000_000;
  return {
    inputTokensUpper,
    outputTokensUpper,
    costCny: Math.ceil(cost * 1_000_000) / 1_000_000,
  };
}

const reserve = async (
  client: import('pg').PoolClient,
  input: { account: string; estimateCny: number; maxCostCny: number },
): Promise<{ estimatedCny: number; availableCny: number; inputTokensUpper: number; outputTokensUpper: number }> => {
  await client.query("select pg_advisory_xact_lock(hashtextextended($1,0))", ['ledger:' + input.account]);
  const account = (
    await client.query<{ cap: string }>('select monthly_budget_cny::text cap from account where id=$1', [input.account])
  ).rows[0];
  if (!account) throw new ApiFailure('ACCOUNT_NOT_READY', 404, '账户尚未完成初始化。');
  const period = currentPeriod();
  const occupied = (
    await client.query<{ amount: string }>(
      'select coalesce(sum(greatest(amount_cny,spent_cny)),0)::text amount from budget_allocation where parent_id is null and period=$1',
      [period],
    )
  ).rows[0].amount;
  const reserved = (
    await client.query<{ amount: string }>(
      'select coalesce(sum(reserved_cny),0)::text amount from vault_decomposition where account_id=$1 and reserved_cny>0',
      [input.account],
    )
  ).rows[0].amount;
  const available = Math.max(0, Number(account.cap) - Number(occupied) - Number(reserved));
  if (input.estimateCny > input.maxCostCny || input.estimateCny > available)
    throw new ApiFailure('BUDGET_EXCEEDED', 409, '这次拆解的最高费用超过你设定的上限或账户剩余额度。', {
      details: {
        estimatedCny: input.estimateCny,
        maxCostCny: input.maxCostCny,
        availableCny: Number(available.toFixed(6)),
      },
    });
  return {
    estimatedCny: input.estimateCny,
    availableCny: Number(available.toFixed(6)),
    inputTokensUpper: 0,
    outputTokensUpper: 0,
  };
};

/** POST /decompositions：校验、估上界、原子预留、落临时帧与任务行。 */
export async function createDecomposition(
  client: import('pg').PoolClient,
  deps: DecomposeDeps,
  account: string,
  input: DecomposeInput,
): Promise<{ id: string; job: Job }> {
  const pricing = pricingOf(deps.vision);
  if (!pricing || !deps.vision?.apiKey)
    throw new ApiFailure('VISION_UNAVAILABLE', 503, '视觉模型或峰值费率没配好，不能可靠估算费用。');
  const validated = await validateDecompose(input);
  const estimate = estimateDecomposition(validated.frames, input.tracks, pricing);
  const id = randomUUID();
  const accountDir = join(deps.root, account);
  const relativeDir = `_decompositions/${id}/frames`;
  const frameDir = join(accountDir, '_decompositions', id, 'frames');
  await mkdir(frameDir, { recursive: true });
  const stored: StagedFrame[] = [];
  for (const frame of validated.frames) {
    const relative = `${relativeDir}/${frame.frame}.jpg`;
    await writeFile(join(accountDir, relative), frame.bytes, { mode: 0o600 });
    stored.push({
      frame: frame.frame,
      path: relative,
      face: frame.face,
      energy: frame.energy,
      width: frame.width,
      height: frame.height,
      bytes: frame.bytes.byteLength,
    });
  }
  const storedInput: StoredInput = {
    frames: stored,
    durationSec: input.durationSec,
    ...(input.camera ? { camera: input.camera } : {}),
    ...(input.poses ? { poses: input.poses } : {}),
    ...(input.motionEngine ? { motionEngine: input.motionEngine } : {}),
  };
  try {
    const reserved = await reserve(client, {
      account,
      estimateCny: estimate.costCny,
      maxCostCny: input.maxCostCny,
    });
    const row = (
      await client.query<Row>(
        `insert into vault_decomposition(account_id,id,status,title,tracks,input,budget,reserved_cny)
         values($1,$2,'queued',$3,$4,$5::jsonb,$6::jsonb,$7)
         returning id,status,title,tracks,input,budget,reserved_cny::text,cost_known,cost_cny::text,asset_ids,error,started_at,finished_at`,
        [
          account,
          id,
          input.title,
          input.tracks,
          JSON.stringify(storedInput),
          JSON.stringify({
            estimatedCny: reserved.estimatedCny,
            maxCostCny: input.maxCostCny,
            availableCny: reserved.availableCny,
            inputTokensUpper: estimate.inputTokensUpper,
            outputTokensUpper: estimate.outputTokensUpper,
            pricing,
          }),
          estimate.costCny,
        ],
      )
    ).rows[0]!;
    return { id, job: jobOf(row) };
  } catch (error) {
    await rm(join(accountDir, '_decompositions', id), { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

const frameLabel = (frame: StagedFrame): string => {
  const faces = frame.face?.length
    ? frame.face
        .slice(0, 8)
        .map((item) => `${item.name}:${item.score}`)
        .join(', ')
    : '未检出近脸';
  return `[Frame F${frame.frame} @ ${(frame.frame / 24).toFixed(2)}s | 动作能量=${frame.energy} | 面部AU=${faces}]`;
};

const SYSTEM = `你是 ReinLab 的视频拆解与资产入库专家。你会收到按真实 24fps 帧号交错排列的采样帧图像和前端遥测。
只针对 requestedTracks 里的轨道输出严格 JSON；不要输出 Markdown。看不清就写「看不清」，不要编。
performance 轨遵循 daVinci-MagiHuman 可执行的动力学写法 + M-ACM 五维（肢体动作、微表情、视线、环境交互、动机），
禁止「开心/紧张/优雅」这类抽象情绪词；中远景没有近脸细节时必须如实写「中远景未见近脸细节」。
frameSchedule 用 Deforum 24fps 帧号表：0: "..." , 24: "..."。
motion 轨如果 requestedMotionEngine 是 mesh2motion，必须声明 "rig":"human"|"dragon"（默认 "human"），并严格只从该 rig 对应清单里选 1~4 段，绝不混用另一骨架的 slug，字段为
{"rig":"human","sequence":[{"slug":"...","durationSec":1.5,"blendSec":0.2,"speed":1,"label":"中文短标"}]}。
camera 轨的数值以输入采样为准，不要改；只需要给 title/prompt。
JSON 形状：
{"character":{"title":"","prompt":""},"scene":{"title":"","prompt":""},
"motion":{"title":"","prompt":"","sequence":[...]},"camera":{"title":"","prompt":""},
"performance":{"title":"","beats":[{"startFrame":0,"endFrame":23,"bodyAction":"","facialMuscleCue":"","gaze":"","envInteraction":"","motivation":"","beatPrompt":""}],"frameSchedule":""}}`;

const buildContent = async (
  deps: DecomposeDeps,
  account: string,
  input: StoredInput,
  title: string,
  tracks: Track[],
  motionEngine: Motion['engine'] | undefined,
): Promise<VisionPart[]> => {
  const content: VisionPart[] = [];
  const engine = motionEngine ?? 'mesh2motion';
  const meshSlugs =
    tracks.includes('motion') && engine === 'mesh2motion'
      ? (await meshCatalog(deps.mesh2motion)).rigs
          .filter((rig) => rig.clips.length)
          .map((rig) => `${rig.rig}: ${rig.clips.map((clip) => clip.slug).join(', ')}`)
          .join('\n')
      : '';
  content.push({
    type: 'text',
    text: `${SYSTEM}\n\n视频标题：${title}\nrequestedTracks：${tracks.join(', ')}\nrequestedMotionEngine：${tracks.includes('motion') ? engine : 'none'}\n${
      meshSlugs ? `可选 Mesh2Motion slug：\n${meshSlugs}\n` : ''
    }${input.camera ? `运镜采样（CameraKey）：${JSON.stringify(input.camera)}\n` : ''}${
      input.poses ? `骨骼采样（Pose）共 ${input.poses.length} 个时间点，已由服务端保留，不需要你重写数值。\n` : ''
    }`,
  });
  for (const frame of input.frames) {
    content.push({ type: 'text', text: frameLabel(frame) });
    const bytes = await readFile(join(deps.root, account, frame.path));
    content.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${bytes.toString('base64')}` } });
  }
  return content;
};

const str = (value: unknown, max = 4000): string => (typeof value === 'string' ? value.trim().slice(0, max) : '');

type TrackResult = {
  track: Track;
  name: string;
  prompt: string;
  content: VaultAsset['content'];
  files?: { path: string; bytes: Uint8Array; mime: string }[];
  thumbPath?: string | null;
};

const validateTrackResults = async (
  deps: DecomposeDeps,
  account: string,
  input: StoredInput,
  tracks: Track[],
  parsed: any,
): Promise<TrackResult[]> => {
  const results: TrackResult[] = [];
  const maxFrame = maxFrameOf(input.durationSec);
  for (const track of tracks) {
    if (track === 'character' || track === 'scene') {
      const prompt = str(parsed?.[track]?.prompt, 20_000);
      if (!prompt) throw new ApiFailure('DECOMPOSE_INVALID', 422, `${track} 轨模型没有返回 prompt。`);
      results.push({
        track,
        name: str(parsed?.[track]?.title, 80) || (track === 'character' ? '拆解人物' : '拆解场景'),
        prompt,
        content: { type: track },
      });
      continue;
    }
    if (track === 'camera') {
      if (!input.camera?.length) throw new ApiFailure('DECOMPOSE_INVALID', 422, '运镜轨没有可保留的采样。');
      results.push({
        track,
        name: str(parsed?.camera?.title, 80) || '拆解运镜',
        prompt: str(parsed?.camera?.prompt, 20_000) || `从视频拆解的运镜，共 ${input.camera.length} 个关键帧。`,
        content: { type: 'camera', keys: input.camera },
      });
      continue;
    }
    if (track === 'motion') {
      const engine = input.motionEngine ?? 'mesh2motion';
      if (engine === 'kalidokit') {
        if (!input.poses?.length) throw new ApiFailure('DECOMPOSE_INVALID', 422, '实测动作轨缺少骨骼采样。');
        results.push({
          track,
          name: str(parsed?.motion?.title, 80) || '实测骨骼动作',
          prompt: str(parsed?.motion?.prompt, 20_000) || `从视频提取的骨骼动作，共 ${input.poses.length} 个时间点。`,
          content: { type: 'motion', motion: { engine: 'kalidokit', poses: input.poses } },
        });
      } else {
        const rawSteps = parsed?.motion?.sequence;
        if (!Array.isArray(rawSteps) || !rawSteps.length)
          throw new ApiFailure('DECOMPOSE_INVALID', 422, 'Mesh2Motion 动作轨没有返回可用的 sequence。');
        const catalog = await meshCatalog(deps.mesh2motion);
        const byRig = new Map(catalog.rigs.map((r) => [r.rig, new Set(r.clips.map((c) => c.slug))]));
        const rawSlugs = rawSteps.map((step: any) => String(step?.slug ?? '').trim());
        const humanSet = byRig.get('human') ?? new Set<string>();
        const dragonSet = byRig.get('dragon') ?? new Set<string>();
        const declaredRig = parsed?.motion?.rig === 'dragon' ? 'dragon' : parsed?.motion?.rig === 'human' ? 'human' : null;
        const rig: 'human' | 'dragon' =
          declaredRig ??
          (rawSlugs.every((s) => dragonSet.has(s) && !humanSet.has(s)) ? 'dragon' : 'human');
        const validSet = byRig.get(rig) ?? humanSet;
        const fallbackSlug =
          ['idle', 'walk', 'fly-flap', ...validSet].find((s) => validSet.has(s)) ?? [...validSet][0]!;
        let prevDur = 60;
        const normalizedSteps = rawSteps.slice(0, 8).map((step: any, index: number) => {
          const rawSlug = String(step?.slug ?? '').trim();
          const slug = validSet.has(rawSlug) ? rawSlug : fallbackSlug;
          const durRaw = Number(step?.durationSec);
          const durationSec = Number.isFinite(durRaw) && durRaw > 0 ? Math.min(60, Math.max(0.3, durRaw)) : 1.5;
          const speedRaw = Number(step?.speed);
          const speed = Number.isFinite(speedRaw) && speedRaw > 0 ? Math.min(4, Math.max(0.25, speedRaw)) : 1;
          const blendRaw = Number(step?.blendSec);
          const maxBlend = index === 0 ? Math.min(durationSec, 1) : Math.min(prevDur, durationSec);
          const blendSec =
            Number.isFinite(blendRaw) && blendRaw >= 0 ? Math.min(maxBlend, blendRaw) : Math.min(0.25, maxBlend);
          prevDur = durationSec;
          return {
            slug,
            durationSec: Number(durationSec.toFixed(2)),
            blendSec: Number(blendSec.toFixed(2)),
            speed: Number(speed.toFixed(2)),
            label: str(step?.label, 80) || slug,
          };
        });
        const sequence = await compileMesh2Motion(deps.mesh2motion, {
          engine: 'mesh2motion',
          rig,
          steps: normalizedSteps,
        });
        results.push({
          track,
          name: str(parsed?.motion?.title, 80) || 'Mesh2Motion 动作编排',
          prompt: str(parsed?.motion?.prompt, 20_000) || `Mesh2Motion 编排：${sequence.steps.map((step) => step.slug).join(' → ')}`,
          content: { type: 'motion', motion: sequence },
        });
      }
      continue;
    }
    // performance
    const rawBeats = parsed?.performance?.beats;
    if (!Array.isArray(rawBeats) || !rawBeats.length)
      throw new ApiFailure('DECOMPOSE_INVALID', 422, '表演轨没有返回 beats。');
    const beats: Beat[] = [];
    let previousEnd = -1;
    for (const [index, raw] of rawBeats.entries()) {
      const startFrame = Number(raw?.startFrame);
      const endFrame = Number(raw?.endFrame);
      if (!Number.isInteger(startFrame) || !Number.isInteger(endFrame) || startFrame < 0 || endFrame < startFrame || endFrame > maxFrame)
        throw new ApiFailure('DECOMPOSE_INVALID', 422, `表演第 ${index + 1} 个节拍的帧范围不合法。`);
      if (startFrame <= previousEnd) throw new ApiFailure('DECOMPOSE_INVALID', 422, '表演节拍必须按帧号递增且不重叠。');
      previousEnd = endFrame;
      const sample = input.frames.find((frame) => frame.frame >= startFrame && frame.frame <= endFrame) ?? input.frames[index % input.frames.length]!;
      const imagePath = `beats/${String(index).padStart(2, '0')}-F${sample.frame}.jpg`;
      beats.push({
        startFrame,
        endFrame,
        imagePath,
        bodyAction: str(raw?.bodyAction, 4000),
        facialMuscleCue: str(raw?.facialMuscleCue, 4000),
        gaze: str(raw?.gaze, 2000),
        envInteraction: str(raw?.envInteraction, 3000),
        motivation: str(raw?.motivation, 2000),
        beatPrompt: str(raw?.beatPrompt, 6000),
      });
    }
    const files = [] as { path: string; bytes: Uint8Array; mime: string }[];
    for (const [index, beat] of beats.entries()) {
      const sample = input.frames.find((frame) => frame.frame >= beat.startFrame && frame.frame <= beat.endFrame) ?? input.frames[index % input.frames.length]!;
      files.push({
        path: beat.imagePath,
        bytes: await readFile(join(deps.root, account, sample.path)),
        mime: 'image/jpeg',
      });
    }
    const frameSchedule =
      str(parsed?.performance?.frameSchedule, 20_000) ||
      beats.map((beat) => `${beat.startFrame}: "${beat.beatPrompt.replaceAll('"', "'")}"`).join(',\n');
    results.push({
      track,
      name: str(parsed?.performance?.title, 80) || '拆解表演',
      prompt: frameSchedule,
      content: { type: 'performance', beats, frameSchedule },
      files,
      thumbPath: beats[0]?.imagePath ?? null,
    });
  }
  return results;
};

const markFailed = async (
  database: Database,
  deps: DecomposeDeps,
  account: string,
  id: string,
  error: unknown,
  usage: VisionUsage | null,
  pricing: VisionPricing,
): Promise<void> => {
  const known =
    usage &&
    Number.isFinite(usage.inputTokens) &&
    Number.isFinite(usage.outputTokens) &&
    usage.inputTokens !== null &&
    usage.outputTokens !== null;
  const cost = known
    ? Math.ceil(((usage!.inputTokens! * pricing.inputPerMillion + usage!.outputTokens! * pricing.outputPerMillion) / 1_000_000) * 1_000_000) / 1_000_000
    : null;
  const message = String((error as Error)?.message ?? error).slice(0, 300);
  const code = (error as { code?: string })?.code ?? 'DECOMPOSE_FAILED';
  await database
    .withAccount(account, (client) =>
      client.query(
        `update vault_decomposition
            set status='failed', error=$3::jsonb, finished_at=now(), updated_at=now(),
                cost_known=$4, cost_cny=$5,
                reserved_cny=case when $4 then $5 else reserved_cny end
          where account_id=$1 and id=$2 and status in ('running','queued')`,
        [account, id, JSON.stringify({ code, message }), Boolean(known), cost],
      ),
    )
    .catch(() => undefined);
  void deps;
};

/** 异步跑一份已预留的任务；同一进程内同一 id 只跑一次。 */
export async function runDecomposition(
  database: Database,
  deps: DecomposeDeps,
  account: string,
  id: string,
): Promise<void> {
  const key = `${account}:${id}`;
  if (RUNNING.has(key)) return;
  RUNNING.add(key);
  const pricing = pricingOf(deps.vision);
  let usage: VisionUsage | null = null;
  const writtenAssets: string[] = [];
  try {
    const claimed = await database.withAccount(account, async (client) => {
      const row = (
        await client.query<Row>(
          `update vault_decomposition
              set status='running', started_at=now(), updated_at=now()
            where account_id=$1 and id=$2 and status='queued'
            returning id,status,title,tracks,input,budget,reserved_cny::text,cost_known,cost_cny::text,asset_ids,error,started_at,finished_at`,
          [account, id],
        )
      ).rows[0];
      return row ?? null;
    });
    if (!claimed) return;
    if (!pricing || !deps.vision) throw new ApiFailure('VISION_UNAVAILABLE', 503, '视觉模型或峰值费率没配好。');
    const input = claimed.input;
    const content = await buildContent(deps, account, input, claimed.title, claimed.tracks, input.motionEngine);
    const reply = await describeFrames(deps.vision, { content, maxTokens: 8192 });
    usage = { inputTokens: reply.inputTokens, outputTokens: reply.outputTokens };
    const parsed = extractJson(reply.text);
    if (!parsed || typeof parsed !== 'object') throw new ApiFailure('DECOMPOSE_INVALID', 422, '视觉模型返回的不是 JSON。');
    const tracks = await validateTrackResults(deps, account, input, claimed.tracks, parsed);
    const known = usage.inputTokens !== null && usage.outputTokens !== null;
    const cost = known
      ? Math.ceil(((usage.inputTokens! * pricing.inputPerMillion + usage.outputTokens! * pricing.outputPerMillion) / 1_000_000) * 1_000_000) / 1_000_000
      : null;

    await database.withAccount(account, async (client) => {
      const current = (
        await client.query<Row>(
          `select id,status,title,tracks,input,budget,reserved_cny::text,cost_known,cost_cny::text,asset_ids,error,started_at,finished_at
             from vault_decomposition where account_id=$1 and id=$2 for update`,
          [account, id],
        )
      ).rows[0];
      if (!current || current.status !== 'running') return;
      const assetIds: Partial<Record<Track, string>> = {};
      for (const track of tracks) {
        const assetId = randomUUID();
        let files: { path: string; mime: string; bytes: number }[] = [];
        let manifestFiles: Awaited<ReturnType<typeof writeAssetFiles>> = [];
        if (track.files?.length) {
          manifestFiles = await writeAssetFiles(deps.root, account, assetId, track.files);
          writtenAssets.push(assetId);
          files = manifestFiles.map((file) => ({ path: file.path, mime: file.mime, bytes: file.bytes }));
        }
        const asset = await createVaultAsset(client, {
          account,
          id: assetId,
          source: 'decomposition',
          files,
          thumbPath: track.thumbPath ?? null,
          data: {
            name: track.name.slice(0, 80),
            tags: [track.track, '拆解'].slice(0, 16),
            prompt: track.prompt.slice(0, 20_000),
            content: track.content,
          },
        });
        assetIds[track.track] = asset.id;
        await mirrorAsset({
          mirrorRoot: deps.mirrorRoot,
          root: deps.root,
          account,
          id: asset.id,
          type: asset.type,
          name: asset.name,
          files: asset.files,
          meta: {
            id: asset.id,
            type: asset.type,
            name: asset.name,
            tags: asset.tags,
            prompt: asset.prompt,
            content: asset.content,
            source: asset.source,
            sourceKey: null,
            status: asset.status,
            updatedAt: asset.updatedAt,
            sourceJob: id,
          },
        });
      }
      await client.query(
        `update vault_decomposition
            set status='succeeded', asset_ids=$3::jsonb, cost_known=$4, cost_cny=$5,
                reserved_cny=case when $4 then $5 else reserved_cny end,
                finished_at=now(), updated_at=now(), error=null
          where account_id=$1 and id=$2`,
        [account, id, JSON.stringify(assetIds), Boolean(known), cost],
      );
    });
    await rm(join(deps.root, account, '_decompositions', id), { recursive: true, force: true }).catch(() => undefined);
  } catch (error) {
    for (const assetId of writtenAssets) await removeAssetFiles(deps.root, account, assetId);
    await rm(join(deps.root, account, '_decompositions', id), { recursive: true, force: true }).catch(() => undefined);
    if (pricing) await markFailed(database, deps, account, id, error, usage, pricing);
    else await markFailed(database, deps, account, id, error, null, { inputPerMillion: 0, outputPerMillion: 0 });
  } finally {
    RUNNING.delete(key);
  }
}

/** POST 之后点火；不阻塞响应。 */
export const startDecomposition = (database: Database, deps: DecomposeDeps, account: string, id: string): void => {
  void runDecomposition(database, deps, account, id).catch((error) => {
    console.error(
      JSON.stringify({
        code: 'VAULT_DECOMPOSE_FAILED',
        jobId: id,
        message: String((error as Error)?.message ?? error).slice(0, 200),
      }),
    );
  });
};

/** GET 时续跑 queued；上一个进程遗留的 running 标失败且不重发计费。 */
export async function readDecomposition(
  database: Database,
  deps: DecomposeDeps,
  account: string,
  id: string,
): Promise<Job> {
  const row = await database.withAccount(account, async (client) => {
    const found = (
      await client.query<Row>(
        `select id,status,title,tracks,input,budget,reserved_cny::text,cost_known,cost_cny::text,asset_ids,error,started_at,finished_at
           from vault_decomposition where account_id=$1 and id=$2`,
        [account, id],
      )
    ).rows[0];
    if (!found) return null;
    if (found.status === 'running' && (!found.started_at || new Date(found.started_at).getTime() < PROCESS_STARTED_AT)) {
      await client.query(
        `update vault_decomposition
            set status='failed', error=$3::jsonb, finished_at=now(), updated_at=now()
          where account_id=$1 and id=$2 and status='running'`,
        [account, id, JSON.stringify({ code: 'INTERRUPTED', message: '服务重启时这个任务还在运行，已标失败；不会自动重发计费请求。' })],
      );
      const updated = (
        await client.query<Row>(
          `select id,status,title,tracks,input,budget,reserved_cny::text,cost_known,cost_cny::text,asset_ids,error,started_at,finished_at
             from vault_decomposition where account_id=$1 and id=$2`,
          [account, id],
        )
      ).rows[0]!;
      return updated;
    }
    return found;
  });
  if (!row) throw new ApiFailure('JOB_NOT_FOUND', 404, '找不到这个拆解任务。');
  if (row.status === 'queued') startDecomposition(database, deps, account, id);
  return jobOf(row);
}

/** 供测试/维护：清进程内的运行标记。 */
export const resetDecomposeRuntime = (): void => {
  RUNNING.clear();
};

// 保持这些类型在 d.ts 里有名字，避免契约收窄时悄悄漂移。
export type DecomposeContract = Decompose;
export type SequenceContract = Sequence;
export type VaultAssetContract = VaultAsset;
export type CostContract = Cost;
export const vaultFilePath = vaultFileUrl;
export const cleanupAssetFiles = removeAssetFiles;
