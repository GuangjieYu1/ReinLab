/**
 * 五轨视频拆解：浏览器只传采样帧，服务端校验、估上界、原子预留，
 * 再按「帧号/遥测/图」交错发给视觉模型；逐轨结构校验通过后一次事务入库。
 */

import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import sharp from 'sharp';
import type {
  Beat,
  CameraKey,
  Cost,
  Decompose,
  DecomposeFrame,
  Job,
  JobProgress,
  KimodoMotion,
  Motion,
  Segment,
  Sequence,
  Skeleton,
  V3,
  VaultAsset,
  VaultError,
  VaultJobAsset,
  VaultPose as Pose,
  VaultRefImage,
  VaultTrack as Track,
} from '@reinlab/contracts';
import { ApiFailure } from '../../api/errors';
import type { Database } from '../../db/database';
import { currentPeriod } from '../../budget';
import { extractJson } from '../model-call';
import { describeFrames, type VisionConfig, type VisionPart, type VisionPricing, type VisionUsage } from '../breakdown-vlm';
import { createVaultAsset } from './assets';
import { summarizeCameraGrammar } from '../stage-nav';
import { mirrorAsset, removeAssetFiles, safeRelativePath, vaultFileUrl, writeAssetFiles, type StagedFile } from './files';
import { compileMesh2Motion, meshCatalog, capClipDurationSec, formatMeshCatalogForPrompt, type Mesh2MotionDeps } from './mesh2motion';
import { openDownloadedSource, safeSourceName } from './source-file';
import {
  KIMODO_SKELETONS,
  kimodoMotionOf,
  kimodoUnavailableMessage,
  randomSeed,
  validateKimodoPlan,
  type KimodoRunner,
} from './kimodo';

export type CvRefImage = {
  view_bucket?: string;
  view_zh?: string;
  path: string;
  raw_path?: string | null;
  cutout_path?: string | null;
  frame24?: number;
  timestamp?: number;
  yaw_deg?: number | null;
  framing?: string | null;
};

export type CvCharacter = {
  char_id: string;
  mark_id?: string;
  color_zh?: string;
  dominant_framing?: string;
  ref_images?: CvRefImage[];
  appearances?: unknown[];
};

export type CvShot = { shot_id: string; scene_id?: string; start_sec?: number; end_sec?: number };
export type CvScene = {
  scene_id: string;
  shot_ids?: string[];
  time_ranges?: [number, number][];
  rep_frames?: string[];
};

export type CvSomFrame = {
  shot_id?: string;
  scene_id?: string;
  frame24?: number;
  timestamp?: number;
  path: string;
  marks?: { char_id: string; mark_id?: string; color_zh?: string; bbox?: number[] }[];
};

export type CvQuality = {
  characters_found?: number;
  white_backdrop_ratio?: number;
  split_screen_suspected?: boolean;
  warnings?: string[];
};

/** cv-decompose.py 的输出（stdout 最后一行的 JSON）。 */
export type CvDecomposeResult = {
  shots_scenes: { video?: string; shots?: CvShot[]; scenes?: CvScene[]; [key: string]: unknown };
  characters: { contact_sheet?: string | null; characters?: CvCharacter[]; cannot_merge?: [string, string][] };
  som: { frames?: CvSomFrame[] };
  camera_keys?: CameraKey[];
  quality?: CvQuality;
};

export type CvRunner = (input: {
  videoPath: string;
  outDir: string;
  needCameraKeys?: boolean;
  onProgress?: (ratio: number, stage: string) => void;
}) => Promise<CvDecomposeResult>;

export type DecomposeDeps = {
  root: string;
  mirrorRoot: string;
  vision: VisionConfig | null;
  mesh2motion: Mesh2MotionDeps;
  /** V2 sourceName 模式：~/ReinLab素材/ 的下载目录。 */
  downloadDir?: string;
  /** 测试注入；生产缺省按 VAULT_CV_PYTHON 解析本机 CV。 */
  cvRunner?: CvRunner;
  cvPython?: string;
  /** 47：本机 Kimodo worker；生产由 HTTP 层注入同一个进程级 runner。 */
  kimodoRunner?: KimodoRunner;
};

const PROCESS_STARTED_AT = Date.now();
const RUNNING = new Set<string>();
const JOB_PROGRESS = new Map<string, JobProgress>();

const setJobProgress = (id: string, ratio: number, stage: string): void => {
  JOB_PROGRESS.set(id, { ratio: Math.max(0, Math.min(1, ratio)), stage });
};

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
    motionEngine: z.enum(['kimodo', 'mesh2motion', 'kalidokit', 'posecode']).optional(),
    sourceName: z.string().trim().min(1).max(200).optional(),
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
      .max(6)
      .optional(),
    camera: z.array(cameraKey).min(1).max(240).optional(),
    poses: z.array(pose).min(1).max(240).optional(),
  })
  .strict()
  .refine((value) => Boolean(value.sourceName) || Boolean(value.frames?.length), {
    message: '要么给 sourceName（V2 本地视频），要么给 frames（V1 采样帧）。',
  });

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
  sourceName?: string;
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
  assets: VaultJobAsset[] | null;
  error: VaultError | null;
  started_at: string | null;
  finished_at: string | null;
};

const trackSet = (tracks: Track[]) => new Set(tracks);

const costOfRow = (row: Row): Cost =>
  row.cost_known && row.cost_cny !== null ? { value: Number(row.cost_cny), known: true } : { value: null, known: false };

export const jobOf = (row: Row): Job => {
  const active = row.status === 'queued' || row.status === 'running';
  const progress = active
    ? (JOB_PROGRESS.get(row.id) ?? (row.status === 'queued' ? { ratio: 0.04, stage: '等待调度…' } : { ratio: 0.1, stage: '拆解执行中…' }))
    : undefined;
  return {
    id: row.id,
    status: row.status,
    tracks: row.tracks,
    assetIds: row.asset_ids ?? {},
    ...(row.assets?.length ? { assets: row.assets } : {}),
    ...(progress ? { progress } : {}),
    cost: costOfRow(row),
    error: row.error ?? null,
  };
};

const pricingOf = (vision: VisionConfig | null): VisionPricing | null => {
  if (!vision) return null;
  const direct = vision.pricing;
  if (direct && Number.isFinite(direct.inputPerMillion) && Number.isFinite(direct.outputPerMillion)) return direct;
  if (Number.isFinite(vision.pricePerMillionInput) && Number.isFinite(vision.pricePerMillionOutput))
    return { inputPerMillion: vision.pricePerMillionInput!, outputPerMillion: vision.pricePerMillionOutput! };
  return null;
};

const maxFrameOf = (durationSec: number) => Math.ceil(durationSec * 24) - 1;

/** 运镜/骨骼采样校验（V1、V2 共用；V2 本地视频模式允许省略 camera，由后端 OpenCV 自动算光流）。 */
export function validateTelemetry(input: DecomposeInput, maxFrame = maxFrameOf(input.durationSec)): void {
  if (input.tracks.includes('camera')) {
    if (!input.camera?.length) {
      if (!input.sourceName) throw new ApiFailure('INVALID_INPUT', 400, '运镜轨缺 CameraKey 采样，请重采或取消该轨。');
    } else {
      let prev = -1;
      for (const key of input.camera) {
        if (key.frame <= prev || key.frame > maxFrame) throw new ApiFailure('INVALID_INPUT', 400, 'CameraKey 帧号必须升序且在视频时长内。');
        prev = key.frame;
      }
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
}

export async function validateDecompose(input: DecomposeInput): Promise<{ frames: { frame: number; bytes: Buffer; face: DecomposeFrame['face']; energy: number; width: number; height: number }[] }> {
  const maxFrame = maxFrameOf(input.durationSec);
  const frames: { frame: number; bytes: Buffer; face: DecomposeFrame['face']; energy: number; width: number; height: number }[] = [];
  let previous = -1;
  for (const item of input.frames ?? []) {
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
  validateTelemetry(input, maxFrame);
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

const CV_SCRIPT = 'cv-decompose.py';
const CV_TIMEOUT_MS = 240_000;
const CV_MAX_STDOUT_BYTES = 25 * 1024 * 1024;

const defaultCvPython = (): string => process.env.VAULT_CV_PYTHON ?? join(homedir(), '.local/share/reinlab/cv-venv/bin/python');

/** 源码目录（tsx）和 dist/ 回退都找一遍，随 control 打包的脚本在哪都能定位。 */
const cvScriptCandidates = (python: string): string[] => {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  return [
    join(moduleDir, CV_SCRIPT),
    join(dirname(python), CV_SCRIPT),
    join(process.cwd(), 'services/control/src/creative/vault', CV_SCRIPT),
    join(moduleDir, '../../../src/creative/vault', CV_SCRIPT),
  ];
};

const parseCvStdout = (stdout: string): CvDecomposeResult => {
  const line = String(stdout ?? '')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .at(-1);
  if (!line) throw new ApiFailure('DECOMPOSE_FAILED', 502, '本地 CV 没有输出结果。');
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new ApiFailure('DECOMPOSE_FAILED', 502, '本地 CV 输出的最后一行不是 JSON。');
  }
  const value = parsed as Partial<CvDecomposeResult> | null;
  if (!value || typeof value !== 'object' || !value.shots_scenes || !value.characters || !value.som)
    throw new ApiFailure('DECOMPOSE_FAILED', 502, '本地 CV 返回的结构不完整。');
  return value as CvDecomposeResult;
};

const parseCvProgressLine = (line: string): JobProgress | null => {
  if (!line.includes('[cv-v2]')) return null;
  if (/Video opened|Loading YOLOX|Loading OpenCV/i.test(line)) return { ratio: 0.14, stage: '本地 CV：载入模型与读取视频…' };
  if (/Step 1\/3/i.test(line)) return { ratio: 0.2, stage: '本地 CV (1/3)：镜头切分与场景聚类…' };
  if (/Step 1 done/i.test(line)) return { ratio: 0.34, stage: '本地 CV (1/3)：场景聚类完成' };
  if (/Step 2\/3/i.test(line)) return { ratio: 0.4, stage: '本地 CV (2/3)：人物追踪与人脸特征聚类…' };
  if (/Initializing rembg/i.test(line)) return { ratio: 0.48, stage: '本地 CV (2/3)：人物单人净抠中…' };
  if (/Step 2 done/i.test(line)) return { ratio: 0.56, stage: '本地 CV (2/3)：人物拆分与净抠完成' };
  if (/Step 3\/3/i.test(line)) return { ratio: 0.6, stage: '本地 CV (3/3)：生成角色标注帧…' };
  if (/Step 3b:/i.test(line)) return { ratio: 0.61, stage: '本地 CV：计算后端光流运镜轨迹…' };
  if (/Pipeline complete|All done/i.test(line)) return { ratio: 0.64, stage: '本地 CV 完成，准备视觉模型复核…' };
  return null;
};

const createPythonRunner = (python: string, script: string): CvRunner => async ({ videoPath, outDir, needCameraKeys, onProgress }) => {
  await mkdir(outDir, { recursive: true });
  const cliArgs = [script, videoPath, outDir, ...(needCameraKeys ? ['--camera-keys'] : [])];
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn(python, cliArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrTail = '';
    let stderrBuf = '';
    let settled = false;

    const finish = (err: unknown, out?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(out ?? '');
    };

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new ApiFailure('DECOMPOSE_FAILED', 502, '本地 CV 拆解超时（超过 4 分钟）。'));
    }, CV_TIMEOUT_MS);

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > CV_MAX_STDOUT_BYTES) {
        child.kill('SIGKILL');
        finish(new ApiFailure('DECOMPOSE_FAILED', 502, '本地 CV 输出超过上限。'));
        return;
      }
      chunks.push(chunk);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stderrTail = (stderrTail + text).slice(-600);
      stderrBuf += text;
      const lines = stderrBuf.split(/\r?\n/);
      stderrBuf = lines.pop() ?? '';
      for (const line of lines) {
        const hit = parseCvProgressLine(line);
        if (hit) onProgress?.(hit.ratio, hit.stage);
      }
    });

    child.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        finish(new ApiFailure('CV_UNAVAILABLE', 503, '本机 CV 解释器在任务运行时不可用。'));
      } else {
        finish(new ApiFailure('DECOMPOSE_FAILED', 502, `本地 CV 拆解失败：${String(error.message ?? error).slice(0, 200)}`));
      }
    });

    child.on('close', (code, signal) => {
      if (stderrBuf) {
        const hit = parseCvProgressLine(stderrBuf);
        if (hit) onProgress?.(hit.ratio, hit.stage);
      }
      if (code === 0) {
        finish(null, Buffer.concat(chunks).toString('utf8'));
      } else {
        const detail = stderrTail.trim().split(/\r?\n/).at(-1) ?? `exit ${code ?? signal ?? 'unknown'}`;
        finish(new ApiFailure('DECOMPOSE_FAILED', 502, `本地 CV 拆解失败：${detail.slice(0, 200)}`));
      }
    });
  });
  return parseCvStdout(stdout);
};

export type ResolvedCv = { run: CvRunner; python?: string; script?: string };

/** 入队前/worker 复核：注入 runner 直接用；生产检查解释器与脚本存在，缺失即 CV_UNAVAILABLE。 */
export async function resolveCvRunner(deps: DecomposeDeps): Promise<ResolvedCv> {
  if (deps.cvRunner) return { run: deps.cvRunner };
  const python = deps.cvPython ?? defaultCvPython();
  let script: string | null = null;
  for (const candidate of cvScriptCandidates(python)) {
    try {
      await access(candidate);
      script = candidate;
      break;
    } catch {
      // 继续找下一个。
    }
  }
  if (!script) throw new ApiFailure('CV_UNAVAILABLE', 503, '本机没找到 cv-decompose.py，V2 本地拆解不可用。');
  try {
    await access(python, constants.X_OK);
  } catch {
    throw new ApiFailure('CV_UNAVAILABLE', 503, '本机 CV 解释器不可用，V2 本地拆解不可用。');
  }
  return { run: createPythonRunner(python, script), python, script };
}

const V2_IMAGE_TOKENS = Math.ceil((480 * 480) / 750) + 300;
const V2_CALL_A_IMAGES = 10;
const V2_CALL_B_IMAGES = 6;
/** 文本上界按提示词 + 角色映射 + 分类 Mesh2Motion 清单留足余量。 */
const V2_CALL_A_TEXT_TOKENS = 3000;
const V2_CALL_B_TEXT_TOKENS = 8000;

/**
 * V2 双段预算：Call A 最多 10 张 ≤480px 图 + 文本 + 4096 输出；
 * Call B 最多 6 张 ≤480px SoM 图 + 角色映射/清单 + 6144 输出。两段相加一次预留。
 */
export function estimateDecompositionV2(
  tracks: Track[],
  motionEngine: Motion['engine'] | undefined,
  pricing: VisionPricing,
): {
  inputTokensUpper: number;
  outputTokensUpper: number;
  costCny: number;
  callA: { used: boolean; inputTokensUpper: number; outputTokensUpper: number };
  callB: { used: boolean; inputTokensUpper: number; outputTokensUpper: number };
} {
  const engine = motionEngine ?? 'mesh2motion';
  // 47：V2 只要选了动作轨、且不是本地实测 Kalidokit，就必须先识别人物再按人物编排；
  // 仅选 motion 也要走 CALL_A + CALL_B，最终引擎以受理时持久化的值为准。
  const motionNeedsPlanning = tracks.includes('motion') && engine !== 'kalidokit';
  const callAUsed = tracks.includes('scene') || tracks.includes('character') || motionNeedsPlanning;
  const callBUsed = motionNeedsPlanning || tracks.includes('performance');
  const aIn = callAUsed ? V2_CALL_A_IMAGES * V2_IMAGE_TOKENS + V2_CALL_A_TEXT_TOKENS : 0;
  const bIn = callBUsed ? V2_CALL_B_IMAGES * V2_IMAGE_TOKENS + V2_CALL_B_TEXT_TOKENS : 0;
  const aOut = callAUsed ? 4096 : 0;
  const bOut = callBUsed ? 6144 : 0;
  const inputTokensUpper = aIn + bIn;
  const outputTokensUpper = aOut + bOut;
  const cost = (inputTokensUpper * pricing.inputPerMillion + outputTokensUpper * pricing.outputPerMillion) / 1_000_000;
  return {
    inputTokensUpper,
    outputTokensUpper,
    costCny: Math.ceil(cost * 1_000_000) / 1_000_000,
    callA: { used: callAUsed, inputTokensUpper: aIn, outputTokensUpper: aOut },
    callB: { used: callBUsed, inputTokensUpper: bIn, outputTokensUpper: bOut },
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

const SELECT_ROW = `id,status,title,tracks,input,budget,reserved_cny::text,cost_known,cost_cny::text,asset_ids,assets,error,started_at,finished_at`;

async function insertDecompositionRow(
  client: import('pg').PoolClient,
  input: {
    account: string;
    id: string;
    title: string;
    tracks: Track[];
    stored: StoredInput;
    budget: Record<string, unknown>;
    estimateCny: number;
  },
): Promise<Row> {
  return (
    await client.query<Row>(
      `insert into vault_decomposition(account_id,id,status,title,tracks,input,budget,reserved_cny)
       values($1,$2,'queued',$3,$4,$5::jsonb,$6::jsonb,$7)
       returning ${SELECT_ROW}`,
      [input.account, input.id, input.title, input.tracks, JSON.stringify(input.stored), JSON.stringify(input.budget), input.estimateCny],
    )
  ).rows[0]!;
}

/** 47：受理时一次性决定有效引擎，之后预估、预留、执行与恢复都读 persisted input.motionEngine。 */
export async function resolveEffectiveMotionEngine(
  deps: DecomposeDeps,
  input: DecomposeInput,
): Promise<Motion['engine'] | undefined> {
  if (!input.tracks.includes('motion')) return input.motionEngine;
  if (input.motionEngine) return input.motionEngine;
  try {
    const status = await deps.kimodoRunner?.status();
    if (status?.availableSkeletons.length) return 'kimodo';
  } catch {
    // 探测失败按不可用处理，回退 Mesh2Motion。
  }
  return 'mesh2motion';
}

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
  const engine = await resolveEffectiveMotionEngine(deps, input);
  const effective: DecomposeInput = engine ? { ...input, motionEngine: engine } : input;
  if (effective.sourceName) return createV2Decomposition(client, deps, account, effective, pricing);
  return createV1Decomposition(client, deps, account, effective, pricing);
}

async function createV1Decomposition(
  client: import('pg').PoolClient,
  deps: DecomposeDeps,
  account: string,
  input: DecomposeInput,
  pricing: VisionPricing,
): Promise<{ id: string; job: Job }> {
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
    const row = await insertDecompositionRow(client, {
      account,
      id,
      title: input.title,
      tracks: input.tracks,
      stored: storedInput,
      budget: {
        estimatedCny: reserved.estimatedCny,
        maxCostCny: input.maxCostCny,
        availableCny: reserved.availableCny,
        inputTokensUpper: estimate.inputTokensUpper,
        outputTokensUpper: estimate.outputTokensUpper,
        pricing,
      },
      estimateCny: estimate.costCny,
    });
    return { id, job: jobOf(row) };
  } catch (error) {
    await rm(join(accountDir, '_decompositions', id), { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/** V2：只校验 sourceName 与本地 CV 可用性，不在这里跑 CV、不调 VLM。 */
async function createV2Decomposition(
  client: import('pg').PoolClient,
  deps: DecomposeDeps,
  account: string,
  input: DecomposeInput,
  pricing: VisionPricing,
): Promise<{ id: string; job: Job }> {
  const safeName = safeSourceName(String(input.sourceName ?? ''));
  if (!safeName) throw new ApiFailure('INVALID_INPUT', 400, 'sourceName 只能是下载目录里的单个 MP4 文件名。');
  if (!deps.downloadDir) throw new ApiFailure('SOURCE_NOT_FOUND', 404, '找不到这个视频文件。');
  await openDownloadedSource(deps.downloadDir, safeName);
  await resolveCvRunner(deps);
  validateTelemetry(input);
  const estimate = estimateDecompositionV2(input.tracks, input.motionEngine, pricing);
  const id = randomUUID();
  const storedInput: StoredInput = {
    frames: [],
    durationSec: input.durationSec,
    sourceName: safeName,
    ...(input.camera ? { camera: input.camera } : {}),
    ...(input.poses ? { poses: input.poses } : {}),
    ...(input.motionEngine ? { motionEngine: input.motionEngine } : {}),
  };
  try {
    const reserved = await reserve(client, { account, estimateCny: estimate.costCny, maxCostCny: input.maxCostCny });
    const row = await insertDecompositionRow(client, {
      account,
      id,
      title: input.title,
      tracks: input.tracks,
      stored: storedInput,
      budget: {
        estimatedCny: reserved.estimatedCny,
        maxCostCny: input.maxCostCny,
        availableCny: reserved.availableCny,
        inputTokensUpper: estimate.inputTokensUpper,
        outputTokensUpper: estimate.outputTokensUpper,
        pricing,
        calls: { a: estimate.callA, b: estimate.callB },
      },
      estimateCny: estimate.costCny,
    });
    return { id, job: jobOf(row) };
  } catch (error) {
    await rm(join(deps.root, account, '_decompositions', id), { recursive: true, force: true }).catch(() => undefined);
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

const SYSTEM_BASE = `你是 ReinLab 的视频拆解与资产入库专家。你会收到按真实 24fps 帧号交错排列的采样帧图像和前端遥测。
只针对 requestedTracks 里的轨道输出严格 JSON；不要输出 Markdown。看不清就写「看不清」，不要编。
performance 轨遵循 daVinci-MagiHuman 可执行的动力学写法 + M-ACM 五维（肢体动作、微表情、视线、环境交互、动机），
禁止「开心/紧张/优雅」这类抽象情绪词；中远景没有近脸细节时必须如实写「中远景未见近脸细节」。
frameSchedule 用 Deforum 24fps 帧号表：0: "..." , 24: "..."。
camera 轨的数值以输入采样为准，不要改；只需要给 title/prompt。`;

const KIMODO_RULES = `motion 轨如果 requestedMotionEngine 是 kimodo：按画面可分辨主体分项，每个主体返回一条 motions 项，禁止靠数组顺序盲配。
人类默认 skeleton "soma"，具身机器人、机甲人形用 "g1"；每人 1~6 段，单段 0.5~6 秒，总计不超过 12 秒。
promptEn 描述可见肢体、方向和动作时序；labelZh 给编辑用中文短标；遮挡与推断写入 framingNote。
明确非人形时该主体改为 {"subject":"...","kind":"nonhumanoid","rigHint":"dragon","actionHint":"fly"}，不要编人形动作。
Kimodo motions 示例：
{"motions":[{"subject":"C1 双马尾少女","title":"两步回头","prompt":"","framingNote":"下肢短暂遮挡","skeleton":"soma","segments":[{"durationSec":2,"labelZh":"前行两步","promptEn":"Take two steps forward."},{"durationSec":3,"labelZh":"停步回头","promptEn":"Stop and look back over the left shoulder."}]}]}
V1 的 subject 取画面里可分辨的人物称呼或编号；V2 用 characterId/markId。`;

const MESH_RULES = `motion 轨如果 requestedMotionEngine 是 mesh2motion，必须声明 "rig":"human"|"dragon"（默认 "human"），并严格只从该 rig 对应清单里选 1~4 段，绝不混用另一骨架的 slug。`;

function systemFor(engine: Motion['engine'], meshSlugs: string): string {
  if (engine === 'kimodo') return `${SYSTEM_BASE}\n${KIMODO_RULES}`;
  if (engine === 'mesh2motion')
    return `${SYSTEM_BASE}\n${MESH_RULES}\n${meshSlugs ? `可选 Mesh2Motion 清单：\n${meshSlugs}` : ''}`;
  if (engine === 'kalidokit')
    return `${SYSTEM_BASE}\n动作轨使用前端实测 Pose，不需要模型编动作；只给 title/prompt。`;
  return SYSTEM_BASE;
}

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
  const kimodoStatus = tracks.includes('motion') && engine === 'kimodo' ? await deps.kimodoRunner?.status().catch(() => null) : null;
  const skeletonHint = kimodoStatus?.availableSkeletons.length
    ? `本机可用骨架：${kimodoStatus.availableSkeletons.join(', ')}。\n`
    : engine === 'kimodo'
      ? '本机没有探测到可用骨架；仍按 soma 输出，执行时会明确报不可用。\n'
      : '';
  const jsonHint =
    engine === 'kimodo'
      ? '"motions":[...]'
      : '"motion":{"title":"","prompt":"","sequence":[...]}';
  content.push({
    type: 'text',
    text: `${systemFor(engine, meshSlugs)}\n\n视频标题：${title}\nrequestedTracks：${tracks.join(', ')}\nrequestedMotionEngine：${tracks.includes('motion') ? engine : 'none'}\n${
      meshSlugs ? `可选 Mesh2Motion slug：\n${meshSlugs}\n` : ''
    }${skeletonHint}${input.camera ? `运镜采样（CameraKey）：${JSON.stringify(input.camera)}\n` : ''}${
      input.poses ? `骨骼采样（Pose）共 ${input.poses.length} 个时间点，已由服务端保留，不需要你重写数值。\n` : ''
    }JSON 形状：{"character":{"title":"","prompt":""},"scene":{"title":"","prompt":""},${jsonHint},"camera":{"title":"","prompt":""},"performance":{"title":"","beats":[{"startFrame":0,"endFrame":23,"bodyAction":"","facialMuscleCue":"","gaze":"","envInteraction":"","motivation":"","beatPrompt":""}],"frameSchedule":""}}`,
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
  subject?: string | null;
};

const planError = (subject: string, error: unknown): ApiFailure => {
  if (error instanceof ApiFailure)
    return new ApiFailure('DECOMPOSE_INVALID', 422, `${subject} 的动作分段无效：${error.message}`);
  return new ApiFailure('DECOMPOSE_INVALID', 422, `${subject} 的动作分段无效。`);
};

/** V1/V2 共用：从 VLM 的 motions 项生成一份 KimodoMotion（entryPath 在入库时固定）。 */
function kimodoMotionFromEntry(raw: any, subject: string): KimodoMotion {
  const skeletonText = String(raw?.skeleton ?? '').trim().toLowerCase();
  if (skeletonText && skeletonText !== 'soma' && skeletonText !== 'g1')
    throw new ApiFailure('DECOMPOSE_INVALID', 422, `${subject} 的骨架只能是 soma 或 g1。`);
  const skeleton: Skeleton = skeletonText === 'g1' ? 'g1' : 'soma';
  let plan;
  try {
    plan = validateKimodoPlan(raw?.segments, raw?.transitionFrames);
  } catch (error) {
    throw planError(subject, error);
  }
  const rawSeed = Number(raw?.seed);
  const seed = Number.isSafeInteger(rawSeed) && rawSeed >= 0 ? rawSeed : randomSeed();
  return kimodoMotionOf(plan, skeleton, seed, 'animation.glb');
}

const segmentPromptOf = (segments: Segment[]): string =>
  segments.map((segment) => `${segment.labelZh}：${segment.promptEn}`).join('\n');

type MeshFallback = { sequence: Sequence; detail: string; label: string };

/** 明确非人形：只为这个主体加载 Mesh2Motion 目录，按 rigHint/actionHint 找 rig/clip 再走现有 compile。 */
async function meshFallbackFromEntry(deps: DecomposeDeps, raw: any, subject: string): Promise<MeshFallback> {
  const rigHint = str(raw?.rigHint, 80);
  const actionHint = str(raw?.actionHint, 200);
  const hint = `${rigHint} ${actionHint}`.toLowerCase();
  const catalog = await meshCatalog(deps.mesh2motion);
  const clipsOf = (rig: 'human' | 'dragon') => catalog.rigs.find((item) => item.rig === rig)?.clips ?? [];
  const matchClip = (rig: 'human' | 'dragon') =>
    clipsOf(rig).find((clip) => hint.includes(clip.slug.toLowerCase()));
  let rig: 'human' | 'dragon' | null = /dragon|龙|翼|飞龙/.test(hint)
    ? 'dragon'
    : /human|人形|人类|双足|g1|robot|机甲/.test(hint)
      ? 'human'
      : null;
  if (!rig) {
    for (const candidate of ['human', 'dragon'] as const) {
      if (matchClip(candidate)) {
        rig = candidate;
        break;
      }
    }
  }
  if (!rig)
    throw new ApiFailure(
      'DECOMPOSE_INVALID',
      422,
      `${subject} 是非人形，但 rigHint「${rigHint || '空'}」对不上 Mesh2Motion 的 human/dragon 骨架。`,
    );
  const clips = clipsOf(rig);
  if (!clips.length)
    throw new ApiFailure('DECOMPOSE_INVALID', 422, `${subject} 是非人形，但 Mesh2Motion 的 ${rig} 清单为空。`);
  let clip = matchClip(rig);
  if (!clip) {
    const keyword = /飞|fly|flap/.test(hint)
      ? 'fly-flap'
      : /走|walk|run|跑/.test(hint)
        ? 'walk'
        : /站|待机|idle|wait/.test(hint)
          ? 'idle'
          : null;
    if (keyword) clip = clips.find((item) => item.slug.toLowerCase().includes(keyword));
  }
  if (!clip) clip = clips.find((item) => item.slug === (rig === 'dragon' ? 'fly-flap' : 'idle')) ?? clips[0];
  if (!clip)
    throw new ApiFailure(
      'DECOMPOSE_INVALID',
      422,
      `${subject} 是非人形，但 Mesh2Motion 的 ${rig} 清单没有匹配 actionHint「${actionHint || '空'}」的动作。`,
    );
  const label = str(actionHint, 80) || clip.slug;
  const durationSec = Number(
    Math.max(0.3, Math.min(clip.loop ? 6 : 4.5, clip.durationSec > 0 ? clip.durationSec : 1.5)).toFixed(2),
  );
  const sequence = await compileMesh2Motion(deps.mesh2motion, {
    engine: 'mesh2motion',
    rig,
    steps: [{ slug: clip.slug, durationSec, blendSec: 0, speed: 1, label }],
  });
  return {
    sequence,
    label,
    detail: `非人形降级 Mesh2Motion（${rig}/${clip.slug}）：${actionHint || '按骨架匹配'}`,
  };
}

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
        content: { type: 'camera', keys: input.camera, grammar: summarizeCameraGrammar(input.camera) },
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
      } else if (engine === 'kimodo') {
        const rawMotions = Array.isArray(parsed?.motions) ? parsed.motions : [];
        if (!rawMotions.length) throw new ApiFailure('DECOMPOSE_INVALID', 422, 'Kimodo 动作轨没有返回 motions。');
        if (rawMotions.length > 12) throw new ApiFailure('DECOMPOSE_INVALID', 422, 'Kimodo 动作轨返回的人物过多。');
        const seen = new Set<string>();
        for (const raw of rawMotions) {
          const subject = str(raw?.subject ?? raw?.characterId ?? raw?.markId, 80);
          if (!subject) throw new ApiFailure('DECOMPOSE_INVALID', 422, 'Kimodo 动作项缺少 subject，无法归属人物。');
          if (seen.has(subject)) throw new ApiFailure('DECOMPOSE_INVALID', 422, `人物 ${subject} 的动作重复归属。`);
          seen.add(subject);
          const title = str(raw?.title, 80) || 'Kimodo 动作';
          const framingNote = str(raw?.framingNote, 1000);
          if (String(raw?.kind ?? '').trim() === 'nonhumanoid') {
            const fallback = await meshFallbackFromEntry(deps, raw, subject);
            results.push({
              track,
              name: `${subject} · ${title}`.slice(0, 80),
              prompt: str(raw?.prompt, 20_000) || `${fallback.detail}；${fallback.label}`,
              content: {
                type: 'motion',
                motion: fallback.sequence,
                subject,
                framingNote: [fallback.detail, framingNote].filter(Boolean).join('；').slice(0, 1000),
              },
              files: [],
              subject,
            });
            continue;
          }
          const motion = kimodoMotionFromEntry(raw, subject);
          results.push({
            track,
            name: `${subject} · ${title}`.slice(0, 80),
            prompt: str(raw?.prompt, 20_000) || segmentPromptOf(motion.segments),
            content: {
              type: 'motion',
              motion,
              subject,
              ...(framingNote ? { framingNote } : {}),
            },
            files: [],
            subject,
          });
        }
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

/* ── V2：本地 CV + 双段 VLM + 多资产原子发布 ───────────────────── */

type V2Scene = { sceneId: string; title: string; prompt: string; reps: string[]; timeRanges: [number, number][] };
type V2Character = { charId: string; markId: string; markIds: string[]; roleName: string; title: string; prompt: string; refs: CvRefImage[]; framing?: string };
type V2MotionPlan = {
  subject: string;
  title: string;
  prompt: string;
  framingNote: string;
  motion: Motion;
  files: StagedFile[];
};
type V2Performance = { title: string; prompt: string; beats: Beat[]; files: StagedFile[]; frameSchedule: string; thumbPath: string | null };
type V2Asset = {
  track: Track;
  name: string;
  prompt: string;
  content: VaultAsset['content'];
  files: StagedFile[];
  thumbPath?: string | null;
  subject?: string | null;
};

const mimeOfPath = (path: string): string => (/\.png$/i.test(path) ? 'image/png' : 'image/jpeg');

async function readCvFile(cvDir: string, relative: unknown): Promise<Buffer | null> {
  const safe = safeRelativePath(String(relative ?? ''));
  if (!safe) return null;
  try {
    return await readFile(join(cvDir, ...safe.split('/')));
  } catch {
    return null;
  }
}

/** VLM 只看 ≤480px 的 JPEG；落盘仍然用 CV 目录里的原高清文件。 */
async function shrunkImagePart(bytes: Buffer): Promise<VisionPart | null> {
  try {
    const jpg = await sharp(bytes).resize({ width: 480, height: 480, fit: 'inside' }).jpeg({ quality: 80 }).toBuffer();
    return { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpg.toString('base64')}` } };
  } catch {
    return null;
  }
}

const parseTimeRanges = (raw: unknown): [number, number][] => {
  if (!Array.isArray(raw)) return [];
  const out: [number, number][] = [];
  for (const item of raw) {
    if (!Array.isArray(item) || item.length < 2) continue;
    const a = Number(item[0]);
    const b = Number(item[1]);
    if (Number.isFinite(a) && Number.isFinite(b) && a >= 0 && b >= a) out.push([a, b]);
  }
  return out;
};

const baseScenes = (result: CvDecomposeResult): V2Scene[] =>
  (result.shots_scenes.scenes ?? []).map((scene, index) => ({
    sceneId: String(scene.scene_id ?? `scene_${index + 1}`),
    title: String(scene.scene_id ?? `场景 ${index + 1}`),
    prompt: '',
    reps: Array.isArray(scene.rep_frames) ? scene.rep_frames.map(String) : [],
    timeRanges: parseTimeRanges(scene.time_ranges),
  }));

const baseCharacters = (result: CvDecomposeResult): V2Character[] =>
  (result.characters.characters ?? []).map((character, index) => {
    const charId = String(character.char_id ?? `char_${index + 1}`);
    const markId = String(character.mark_id ?? `C${index + 1}`);
    return {
      charId,
      markId,
      markIds: [markId],
      roleName: charId,
      title: charId,
      prompt: '',
      refs: Array.isArray(character.ref_images) ? character.ref_images : [],
      framing: String(character.dominant_framing ?? ''),
    };
  });

async function buildCallAContent(result: CvDecomposeResult, cvDir: string): Promise<VisionPart[]> {
  const scenes = result.shots_scenes.scenes ?? [];
  const characters = result.characters.characters ?? [];
  const content: VisionPart[] = [
    {
      type: 'text',
      text: [
        'CALL_A：复核本地 CV 的多场景聚类与跨镜人物身份。逐场景给场景名与 3D 粗模布局 Prompt，逐人物给角色称呼 roleName 与建模 Prompt。',
        '【场景 prompt 必须写成可直接搭建 3D 粗模/白模的空间几何规格】：',
        '1) 空间类型与大致尺寸（宽×长×高，单位米，如「室内狭长教学楼走廊，宽约 3m × 长约 15m × 高约 3.2m」）；',
        '2) 地面、天花板与纵深延伸走向（如浅灰水磨石地面沿纵深向前延伸，顶面平吊顶带成排长条荧光灯）；',
        '3) 左/右/前/后四面边界结构（哪侧是整排窗台玻璃、哪侧是教室推拉门与墙裙、尽头是楼梯口还是墙面）；',
        '4) 前景/中景/远景的核心大型体块与道具方位（课桌排布、栏杆、储物柜、立柱等相对位置）；',
        '5) 主光源方向与时段（如左侧窗外冷白日光照入、室内顶灯关闭）。少写抽象情绪或虚化形容词，画面未交代的方位明确写「画面未交代」。',
        '场景 title 用简短具体的空间名（如「教学楼走廊」「教室后排」「雨夜巷口」）。',
        '人物看不清就写「看不清」，不要编。疑似同一个场景/人物，在 duplicateOf 里填目标 scene_id/char_id。',
        'marks 给出标记（C1/C2…）到最终 char_id 的映射。只输出严格 JSON，不要 Markdown：',
        '{"scenes":[{"scene_id":"","title":"","prompt":"","duplicateOf":null}],',
        ' "characters":[{"char_id":"","roleName":"","title":"","prompt":"","duplicateOf":null}],',
        ' "marks":{"C1":"char_01"}}',
        `场景列表：${JSON.stringify(scenes.map((scene) => ({ scene_id: scene.scene_id, shots: scene.shot_ids ?? [] })))}`,
        `人物列表：${JSON.stringify(characters.map((character) => ({ char_id: character.char_id, mark_id: character.mark_id ?? null })))}`,
        ...(result.characters.cannot_merge?.length
          ? [`同框互斥人物对（在同一帧同时出现，绝不能通过 duplicateOf 合并为同一人）：${JSON.stringify(result.characters.cannot_merge)}`]
          : []),
      ].join('\n'),
    },
  ];
  let images = 0;
  const push = async (label: string, relative: unknown): Promise<void> => {
    if (images >= 10) return;
    const bytes = await readCvFile(cvDir, relative);
    if (!bytes) return;
    const part = await shrunkImagePart(bytes);
    if (!part) return;
    content.push({ type: 'text', text: label });
    content.push(part);
    images += 1;
  };
  for (const scene of scenes.slice(0, 6)) await push(`场景 ${scene.scene_id} 代表帧`, scene.rep_frames?.[0]);
  await push('人物 contact sheet', result.characters.contact_sheet);
  for (const character of characters.slice(0, 3)) {
    const ref = character.ref_images?.[0];
    await push(`人物 ${character.mark_id ?? character.char_id} 参考图`, ref?.path ?? ref?.raw_path);
  }
  return content;
}

function mergeCallA(
  parsed: any,
  baseSceneList: V2Scene[],
  baseCharacterList: V2Character[],
  baseMarks: Map<string, string>,
  cannotMergePairs: [string, string][] = [],
): { scenes: V2Scene[]; characters: V2Character[]; marks: Map<string, string>; sceneIdMap: Map<string, string> } {
  const scenes = baseSceneList.map((scene) => ({
    ...scene,
    reps: [...scene.reps],
    timeRanges: scene.timeRanges.map(([a, b]): [number, number] => [a, b]),
  }));
  const characters = baseCharacterList.map((character) => ({ ...character, refs: [...character.refs], markIds: [...character.markIds] }));
  const sceneById = new Map(scenes.map((scene) => [scene.sceneId, scene]));
  const sceneIdMap = new Map(scenes.map((scene) => [scene.sceneId, scene.sceneId]));
  const removedScenes = new Set<string>();
  for (const raw of Array.isArray(parsed?.scenes) ? parsed.scenes : []) {
    const scene = sceneById.get(String(raw?.scene_id ?? ''));
    if (!scene) continue;
    const title = str(raw?.title, 80);
    if (title) scene.title = title;
    const prompt = str(raw?.prompt, 20_000);
    if (prompt) scene.prompt = prompt;
    const duplicateOf = String(raw?.duplicateOf ?? '');
    if (duplicateOf && duplicateOf !== scene.sceneId && sceneById.has(duplicateOf)) {
      const target = sceneById.get(duplicateOf)!;
      target.reps = [...new Set([...target.reps, ...scene.reps])];
      target.timeRanges = [...target.timeRanges, ...scene.timeRanges].sort((a, b) => a[0] - b[0]);
      if (!target.prompt && scene.prompt) target.prompt = scene.prompt;
      removedScenes.add(scene.sceneId);
      sceneIdMap.set(scene.sceneId, target.sceneId);
    }
  }

  const characterById = new Map(characters.map((character) => [character.charId, character]));
  const removedCharacters = new Set<string>();
  const charMembers = new Map(characters.map((character) => [character.charId, new Set([character.charId])]));
  const cannotMerge = new Set<string>();
  for (const pair of cannotMergePairs) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const a = String(pair[0]);
    const b = String(pair[1]);
    if (a && b && a !== b) cannotMerge.add(a < b ? `${a}\0${b}` : `${b}\0${a}`);
  }
  const canMergeChars = (srcId: string, dstId: string): boolean => {
    const srcSet = charMembers.get(srcId);
    const dstSet = charMembers.get(dstId);
    if (!srcSet || !dstSet) return false;
    for (const u of srcSet) {
      for (const v of dstSet) {
        const key = u < v ? `${u}\0${v}` : `${v}\0${u}`;
        if (cannotMerge.has(key)) return false;
      }
    }
    return true;
  };
  for (const raw of Array.isArray(parsed?.characters) ? parsed.characters : []) {
    const character = characterById.get(String(raw?.char_id ?? ''));
    if (!character) continue;
    const roleName = str(raw?.roleName, 40);
    if (roleName) character.roleName = roleName;
    const title = str(raw?.title, 80);
    if (title) character.title = title;
    const prompt = str(raw?.prompt, 20_000);
    if (prompt) character.prompt = prompt;
    const duplicateOf = String(raw?.duplicateOf ?? '');
    if (
      duplicateOf &&
      duplicateOf !== character.charId &&
      characterById.has(duplicateOf) &&
      !removedCharacters.has(duplicateOf) &&
      canMergeChars(character.charId, duplicateOf)
    ) {
      const target = characterById.get(duplicateOf)!;
      const seen = new Set(target.refs.map((ref) => String(ref.raw_path ?? ref.path)));
      for (const ref of character.refs) {
        const key = String(ref.raw_path ?? ref.path);
        if (key && !seen.has(key)) {
          seen.add(key);
          target.refs.push(ref);
        }
      }
      target.markIds = [...new Set([...target.markIds, ...character.markIds])];
      for (const member of charMembers.get(character.charId) ?? []) charMembers.get(target.charId)!.add(member);
      if (!target.prompt && character.prompt) target.prompt = character.prompt;
      removedCharacters.add(character.charId);
    }
  }

  const finalCharacters = characters.filter((character) => !removedCharacters.has(character.charId));
  const marks = new Map(baseMarks);
  for (const character of finalCharacters) for (const mark of character.markIds) marks.set(mark, character.charId);
  const remap = (charId: string): string | null => {
    if (finalCharacters.some((character) => character.charId === charId)) return charId;
    return null;
  };
  const rawMarks = parsed?.marks;
  if (rawMarks && typeof rawMarks === 'object' && !Array.isArray(rawMarks)) {
    for (const [mark, charId] of Object.entries(rawMarks)) {
      const mapped = remap(String(charId));
      if (mapped) marks.set(String(mark), mapped);
    }
  }
  for (const character of finalCharacters) marks.set(character.markId, character.charId);
  return {
    scenes: scenes.filter((scene) => !removedScenes.has(scene.sceneId)),
    characters: finalCharacters,
    marks,
    sceneIdMap,
  };
}

async function buildCallBContent(
  deps: DecomposeDeps,
  characters: V2Character[],
  marks: Map<string, string>,
  som: CvSomFrame[],
  cvDir: string,
  engine: Motion['engine'],
): Promise<VisionPart[]> {
  const mapping = JSON.stringify(
    characters.map((character) => ({
      charId: character.charId,
      markId: character.markId,
      marks: character.markIds,
      name: character.roleName,
      framing: character.framing ?? null,
    })),
  );
  const somText = JSON.stringify(
    som.map((frame, index) => ({
      somIndex: index,
      frame24: frame.frame24 ?? null,
      marks: (frame.marks ?? []).map((mark) => ({
        mark: mark.mark_id ?? null,
        charId: marks.get(String(mark.mark_id ?? '')) ?? mark.char_id,
      })),
    })),
  );
  const header: string[] = [];
  const shape: string[] = [];
  if (engine === 'kimodo') {
    const status = await deps.kimodoRunner?.status().catch(() => null);
    const available = status?.availableSkeletons ?? [];
    header.push(
      'CALL_B：按 Set-of-Mark 帧为每位出镜人物各编 1 份本机 Kimodo 3D 动作，并为整段表演写节拍。',
      '每个 C1/C2 标记对应一位人物，先核对标记归属再拆动作；禁止按 motions 数组顺序盲配。',
      '人类默认 skeleton "soma"，具身机器人、机甲人形用 "g1"；每人 1~6 段，单段 0.5~6 秒，总计不超过 12 秒。',
      'promptEn 描述可见肢体、方向和动作时序；labelZh 给编辑用中文短标；半身/特写时在 framingNote 写明遮挡与推断。',
      `可用本机骨架：${available.length ? available.join(', ') : '（未探测到；先按 soma 输出）'}`,
      '明确非人形时该人物改用 nonhumanoid 项，并给出 rigHint/actionHint，服务端会降级到 Mesh2Motion。',
      `人物映射：${mapping}`,
      `SoM 帧：${somText}`,
      '只输出严格 JSON，不要 Markdown：',
    );
    shape.push(
      '{"motions":[{"characterId":"char_01","title":"两步回头","prompt":"","framingNote":"下肢短暂遮挡","skeleton":"soma",',
      ' "segments":[{"durationSec":2,"labelZh":"前行两步","promptEn":"Take two steps forward."},{"durationSec":3,"labelZh":"停步回头","promptEn":"Stop and look back over the left shoulder."}]},',
      ' {"characterId":"char_02","kind":"nonhumanoid","rigHint":"dragon","actionHint":"fly"}],',
      ' "performance":{"title":"","beats":[{"startFrame":0,"endFrame":23,"somIndex":0,"bodyAction":"",',
      ' "facialMuscleCue":"","gaze":"","envInteraction":"","motivation":"","beatPrompt":""}],"frameSchedule":""}}',
    );
  } else {
    const catalogText = await formatMeshCatalogForPrompt(deps.mesh2motion);
    header.push(
      'CALL_B：按 Set-of-Mark 帧为每位出镜人物各编 1 份 Mesh2Motion，并为整段表演写节拍。',
      '每个 C1/C2 标记对应一位人物，先核对标记归属再拆动作；半身/特写时在 framingNote 写明遮挡与推断。',
      '只能使用清单里的 slug；1x 段单次播放，loop 段最多 6 秒，服务端会再次按原型上限收紧。',
      `人物映射：${mapping}`,
      `Mesh2Motion 分类清单：\n${catalogText}`,
      `SoM 帧：${somText}`,
      '只输出严格 JSON，不要 Markdown：',
    );
    shape.push(
      '{"motions":[{"characterId":"char_01","title":"","prompt":"","framingNote":"",',
      ' "rig":"human","sequence":[{"slug":"walk","durationSec":2,"blendSec":0.2,"speed":1,"label":"中文短标"}]}],',
      ' "performance":{"title":"","beats":[{"startFrame":0,"endFrame":23,"somIndex":0,"bodyAction":"",',
      ' "facialMuscleCue":"","gaze":"","envInteraction":"","motivation":"","beatPrompt":""}],"frameSchedule":""}}',
    );
  }
  const content: VisionPart[] = [{ type: 'text', text: [...header, ...shape].join('\n') }];
  for (const [index, frame] of som.slice(0, 6).entries()) {
    const bytes = await readCvFile(cvDir, frame.path);
    if (!bytes) continue;
    const part = await shrunkImagePart(bytes);
    if (!part) continue;
    content.push({ type: 'text', text: `SoM #${index} @ F${frame.frame24 ?? 0}` });
    content.push(part);
  }
  return content;
}

async function normalizeCallB(
  deps: DecomposeDeps,
  parsed: any,
  characters: V2Character[],
  marks: Map<string, string>,
  som: CvSomFrame[],
  tracks: Track[],
  maxFrame: number,
  cvDir: string,
  engine: Motion['engine'],
): Promise<{ motions: V2MotionPlan[]; performance: V2Performance | null }> {
  const onCamera = characters.filter((character) =>
    som.some((frame) => (frame.marks ?? []).some((mark) => (marks.get(String(mark.mark_id ?? '')) ?? String(mark.char_id)) === character.charId)),
  );
  const targets = onCamera.length ? onCamera : characters;
  const rawMotions = Array.isArray(parsed?.motions) ? parsed.motions : [];
  const motions: V2MotionPlan[] = [];

  if (tracks.includes('motion') && engine !== 'kalidokit') {
    if (!targets.length) throw new ApiFailure('DECOMPOSE_INVALID', 422, 'Call B 没有可归属的出镜人物。');
    if (engine === 'kimodo') {
      // 只按 characterId / 唯一 mark 归属；数组下标只用于错误信息，不做盲配。
      const byChar = new Map<string, any>();
      for (const raw of rawMotions) {
        const rawCharId = str(raw?.characterId ?? raw?.charId, 80);
        const markId = str(raw?.markId ?? raw?.mark, 80);
        const byMark = markId ? marks.get(markId) : undefined;
        if (rawCharId && byMark && byMark !== rawCharId)
          throw new ApiFailure('DECOMPOSE_INVALID', 422, `人物 ${markId} 的标记归属与 characterId ${rawCharId} 冲突。`);
        const charId = rawCharId || byMark || '';
        if (!charId) throw new ApiFailure('DECOMPOSE_INVALID', 422, '动作编排缺少 characterId 或唯一 mark，无法归属人物。');
        const known = characters.find((character) => character.charId === charId);
        if (!known) throw new ApiFailure('DECOMPOSE_INVALID', 422, `动作编排引用了不属于本任务人物的角色 ${charId}。`);
        if (byChar.has(charId))
          throw new ApiFailure('DECOMPOSE_INVALID', 422, `人物 ${known.markId} ${known.roleName} 的动作重复归属。`);
        byChar.set(charId, raw);
      }
      for (const character of targets) {
        const subject = `${character.markId} ${character.roleName}`.trim();
        const entry = byChar.get(character.charId);
        if (!entry) throw new ApiFailure('DECOMPOSE_INVALID', 422, `缺少 ${subject} 的动作编排。`);
        const title = str(entry?.title, 80);
        const framingNote = str(entry?.framingNote, 1000);
        if (String(entry?.kind ?? '').trim() === 'nonhumanoid') {
          const fallback = await meshFallbackFromEntry(deps, entry, subject);
          motions.push({
            subject,
            title: title || `${subject} 非人形编排`,
            prompt: str(entry?.prompt, 20_000) || `${fallback.detail}；${fallback.label}`,
            framingNote: [fallback.detail, framingNote].filter(Boolean).join('；').slice(0, 1000),
            motion: fallback.sequence,
            files: [],
          });
          continue;
        }
        const motion = kimodoMotionFromEntry(entry, subject);
        motions.push({
          subject,
          title: title || 'Kimodo 动作',
          prompt: str(entry?.prompt, 20_000) || segmentPromptOf(motion.segments),
          framingNote,
          motion,
          files: [],
        });
      }
    } else {
      const catalog = await meshCatalog(deps.mesh2motion);
      type Clip = { slug: string; durationSec: number; loop: boolean };
      const byRig = new Map<'human' | 'dragon', Map<string, Clip>>();
      for (const rig of catalog.rigs) byRig.set(rig.rig, new Map(rig.clips.map((clip) => [clip.slug, clip])));
      for (const character of targets) {
        const subject = `${character.markId} ${character.roleName}`.trim();
        const matches = rawMotions.filter((item: any) => {
          const charId = String(item?.characterId ?? item?.charId ?? '').trim();
          if (charId) return charId === character.charId;
          const markId = String(item?.markId ?? item?.mark ?? '').trim();
          return Boolean(markId) && marks.get(markId) === character.charId;
        });
        if (matches.length > 1)
          throw new ApiFailure('DECOMPOSE_INVALID', 422, `人物 ${subject} 的动作重复归属。`);
        const entry = matches[0];
        if (!entry) throw new ApiFailure('DECOMPOSE_INVALID', 422, `缺少 ${subject} 的动作编排。`);
        const rig: 'human' | 'dragon' = entry?.rig === 'dragon' && byRig.has('dragon') ? 'dragon' : 'human';
        const clips = byRig.get(rig) ?? byRig.get('human')!;
        const fallbackSlug = ['idle', 'walk', 'fly-flap', ...clips.keys()].find((slug) => clips.has(slug)) ?? [...clips.keys()][0];
        if (!fallbackSlug) throw new ApiFailure('UPSTREAM_FAILED', 502, 'Mesh2Motion 清单为空，编不出动作。');
        const rawSteps = Array.isArray(entry?.sequence) ? entry.sequence : [];
        if (!rawSteps.length) throw new ApiFailure('DECOMPOSE_INVALID', 422, `${subject} 没有动作 sequence。`);
        let previous = 60;
        const steps = rawSteps.slice(0, 8).map((step: any, stepIndex: number) => {
          const clip = clips.get(String(step?.slug ?? '').trim()) ?? clips.get(fallbackSlug)!;
          const requested = Number(step?.durationSec);
          const base = Number.isFinite(requested) && requested > 0 ? requested : clip.durationSec;
          // 原型限制：1x 单次播放 ≤ min(4.5, max(1.8, 1.4×clip))；loop ≤ 6s。
          const durationSec = Math.max(0.3, capClipDurationSec(base, { durationSec: clip.durationSec, loop: clip.loop }));
          const speedRaw = Number(step?.speed);
          const speed = Number.isFinite(speedRaw) && speedRaw > 0 ? Math.min(4, Math.max(0.25, speedRaw)) : 1;
          const maxBlend = stepIndex === 0 ? Math.min(durationSec, 1) : Math.min(previous, durationSec);
          const blendRaw = Number(step?.blendSec);
          const blendSec = Number.isFinite(blendRaw) && blendRaw >= 0 ? Math.min(maxBlend, blendRaw) : Math.min(0.25, maxBlend);
          previous = durationSec;
          return {
            slug: clip.slug,
            durationSec: Number(durationSec.toFixed(2)),
            blendSec: Number(blendSec.toFixed(2)),
            speed: Number(speed.toFixed(2)),
            label: str(step?.label, 80) || clip.slug,
          };
        });
        const sequence = await compileMesh2Motion(deps.mesh2motion, { engine: 'mesh2motion', rig, steps });
        motions.push({
          subject,
          title: str(entry?.title, 80) || 'Mesh2Motion 动作',
          prompt: str(entry?.prompt, 20_000) || `按人物拆分的动作：${sequence.steps.map((step) => step.slug).join(' → ')}`,
          framingNote: str(entry?.framingNote, 1000),
          motion: sequence,
          files: [],
        });
      }
    }
  }

  let performance: V2Performance | null = null;
  if (tracks.includes('performance')) {
    const rawPerformance = parsed?.performance;
    const rawBeats = rawPerformance?.beats;
    if (!Array.isArray(rawBeats) || !rawBeats.length) throw new ApiFailure('DECOMPOSE_INVALID', 422, '表演轨没有返回 beats。');
    if (!som.length) throw new ApiFailure('DECOMPOSE_INVALID', 422, '没有可绑定节拍的 SoM 帧。');
    const beats: Beat[] = [];
    const files: StagedFile[] = [];
    let previousEnd = -1;
    for (const [index, raw] of rawBeats.entries()) {
      const startFrame = Number(raw?.startFrame);
      const endFrame = Number(raw?.endFrame);
      if (!Number.isInteger(startFrame) || !Number.isInteger(endFrame) || startFrame < 0 || endFrame < startFrame || endFrame > maxFrame)
        throw new ApiFailure('DECOMPOSE_INVALID', 422, `表演第 ${index + 1} 个节拍的帧范围不合法。`);
      if (startFrame <= previousEnd) throw new ApiFailure('DECOMPOSE_INVALID', 422, '表演节拍必须按帧号递增且不重叠。');
      previousEnd = endFrame;
      let somIndex = Number(raw?.somIndex);
      if (!Number.isInteger(somIndex) || somIndex < 0 || somIndex >= som.length) {
        let best = 0;
        let bestDelta = Number.POSITIVE_INFINITY;
        som.forEach((frame, frameIndex) => {
          const delta = Math.abs(Number(frame.frame24 ?? 0) - startFrame);
          if (delta < bestDelta) {
            bestDelta = delta;
            best = frameIndex;
          }
        });
        somIndex = best;
      }
      const sample = som[somIndex]!;
      const frame24 = Number.isFinite(Number(sample.frame24)) ? Number(sample.frame24) : startFrame;
      const imagePath = `beats/${String(index).padStart(2, '0')}-F${frame24}.jpg`;
      const bytes = await readCvFile(cvDir, sample.path);
      if (!bytes) throw new ApiFailure('DECOMPOSE_FAILED', 502, `SoM 帧 ${String(sample.path)} 读不到。`);
      files.push({ path: imagePath, bytes, mime: mimeOfPath(String(sample.path)) });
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
    const frameSchedule =
      str(rawPerformance?.frameSchedule, 20_000) ||
      beats.map((beat) => `${beat.startFrame}: "${beat.beatPrompt.replaceAll('"', "'")}"`).join(',\n');
    performance = {
      title: str(rawPerformance?.title, 80) || '拆解表演',
      prompt: frameSchedule,
      beats,
      files,
      frameSchedule,
      thumbPath: beats[0]?.imagePath ?? null,
    };
  }
  return { motions, performance };
}

const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

/** 把单镜头内的光流关键帧重新居中到起点 [0, 1.5, 4]，避免继承前面镜头切镜累积的漂移。 */
function recenterCameraSlice(keys: CameraKey[]): CameraKey[] {
  if (!keys.length) return [];
  const p0 = keys[0]!.position;
  const dx = 0 - p0[0];
  const dy = 1.5 - p0[1];
  const dz = 4 - p0[2];
  return keys.map((key) => ({
    frame: key.frame,
    position: [round4(key.position[0] + dx), round4(key.position[1] + dy), round4(key.position[2] + dz)] as V3,
    target: [round4(key.target[0] + dx), round4(key.target[1] + dy), round4(key.target[2] + dz)] as V3,
  }));
}

/** 按 CV 切镜区间拆分连续运镜；每个镜头独立一份，最多保留最长的 8 个镜头（按时间排序）。 */
function splitCameraByShots(
  keys: CameraKey[],
  scenes: V2Scene[],
  cvShots: CvShot[] | undefined,
  sceneIdMap: Map<string, string>,
): V2Asset[] {
  const titleBySceneId = new Map(scenes.map((scene) => [scene.sceneId, scene.title || scene.sceneId]));
  type Segment = { startSec: number; endSec: number; sceneTitle: string };
  const rawSegments: Segment[] = [];
  if (Array.isArray(cvShots) && cvShots.length) {
    for (const shot of cvShots) {
      const startSec = Number(shot.start_sec);
      const endSec = Number(shot.end_sec);
      if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) continue;
      const mapped = sceneIdMap.get(String(shot.scene_id ?? '')) ?? String(shot.scene_id ?? '');
      rawSegments.push({ startSec, endSec, sceneTitle: titleBySceneId.get(mapped) ?? '未命名场景' });
    }
  } else {
    for (const scene of scenes) {
      for (const [startSec, endSec] of scene.timeRanges) {
        if (endSec > startSec) rawSegments.push({ startSec, endSec, sceneTitle: scene.title || scene.sceneId });
      }
    }
  }
  rawSegments.sort((a, b) => a.startSec - b.startSec);

  const valid = rawSegments
    .map((segment) => {
      const lo = Math.max(0, Math.floor(segment.startSec * 24));
      const hi = Math.ceil(segment.endSec * 24);
      const slice = keys.filter((key) => key.frame >= lo && key.frame <= hi);
      return { ...segment, slice };
    })
    .filter((item) => item.slice.length >= 2);

  if (valid.length <= 1) return [];

  const picked =
    valid.length <= 8
      ? valid
      : [...valid]
          .sort((a, b) => b.endSec - b.startSec - (a.endSec - a.startSec))
          .slice(0, 8)
          .sort((a, b) => a.startSec - b.startSec);

  return picked.map((item, index) => {
    const centered = recenterCameraSlice(item.slice);
    return {
      track: 'camera' as const,
      name: `镜头 ${index + 1} · ${item.sceneTitle}`.slice(0, 80),
      prompt: `镜头 ${index + 1}（${item.startSec.toFixed(1)}–${item.endSec.toFixed(1)}s，场景：${item.sceneTitle}）的连续运镜，共 ${centered.length} 个关键帧。`,
      content: { type: 'camera' as const, keys: centered, grammar: summarizeCameraGrammar(centered) },
      files: [],
      subject: item.sceneTitle,
    };
  });
}

async function buildV2Assets(
  cvDir: string,
  tracks: Track[],
  scenes: V2Scene[],
  characters: V2Character[],
  motions: V2MotionPlan[],
  performance: V2Performance | null,
  input: StoredInput,
  cvShots?: CvShot[],
  sceneIdMap: Map<string, string> = new Map(),
): Promise<V2Asset[]> {
  const assets: V2Asset[] = [];
  for (const track of tracks) {
    if (track === 'scene') {
      if (!scenes.length) throw new ApiFailure('DECOMPOSE_FAILED', 502, '本地 CV 没有产出场景。');
      for (const scene of scenes) {
        const files: StagedFile[] = [];
        const refs: VaultRefImage[] = [];
        for (const [position, relative] of scene.reps.slice(0, 8).entries()) {
          const bytes = await readCvFile(cvDir, relative);
          if (!bytes) continue;
          const path = `refs/rep-${String(position).padStart(2, '0')}.jpg`;
          files.push({ path, bytes, mime: 'image/jpeg' });
          refs.push({ path, view: position === 0 ? 'representative' : 'alternate' });
        }
        if (!refs.length) throw new ApiFailure('DECOMPOSE_FAILED', 502, `场景 ${scene.sceneId} 没有可读代表帧。`);
        assets.push({
          track: 'scene',
          name: (scene.title || scene.sceneId).slice(0, 80),
          prompt: scene.prompt || `从视频拆解的场景：${scene.title}`,
          content: { type: 'scene', refs },
          files,
          thumbPath: refs[0]!.path,
        });
      }
      continue;
    }
    if (track === 'character') {
      if (!characters.length) throw new ApiFailure('DECOMPOSE_FAILED', 502, '本地 CV 没有产出人物。');
      for (const character of characters) {
        const files: StagedFile[] = [];
        const refs: VaultRefImage[] = [];
        const seen = new Set<string>();
        for (const [index, ref] of character.refs.slice(0, 8).entries()) {
          const key = String(ref.raw_path ?? ref.path ?? '');
          if (!key || seen.has(key)) continue;
          seen.add(key);
          const bucket = String(ref.view_bucket ?? `view-${index}`).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);
          const base = `refs/${String(index).padStart(2, '0')}-${bucket}`;
          const cutoutBytes = ref.cutout_path ? await readCvFile(cvDir, ref.cutout_path) : null;
          const rawBytes = ref.raw_path ? await readCvFile(cvDir, ref.raw_path) : null;
          let chosen: string | null = null;
          let rawPath: string | null = null;
          if (cutoutBytes) {
            chosen = `${base}.png`;
            files.push({ path: chosen, bytes: cutoutBytes, mime: 'image/png' });
          }
          if (rawBytes) {
            rawPath = `${base}_raw.jpg`;
            files.push({ path: rawPath, bytes: rawBytes, mime: 'image/jpeg' });
          }
          if (!chosen && rawPath) chosen = rawPath;
          if (!chosen) continue;
          const yaw = Number(ref.yaw_deg);
          refs.push({
            path: chosen,
            rawPath,
            view: String(ref.view_zh ?? ref.view_bucket ?? '参考'),
            yawDeg: Number.isFinite(yaw) ? yaw : null,
            framing: ref.framing ?? null,
          });
        }
        if (!refs.length) throw new ApiFailure('DECOMPOSE_FAILED', 502, `人物 ${character.charId} 没有可读参考图。`);
        assets.push({
          track: 'character',
          name: (character.roleName || character.title || character.charId).slice(0, 80),
          prompt: character.prompt || `从视频拆解的人物：${character.roleName}`,
          content: { type: 'character', refs },
          files,
          thumbPath: refs.find((ref) => ref.path.endsWith('.png'))?.path ?? refs[0]!.path,
        });
      }
      continue;
    }
    if (track === 'motion') {
      const engine = input.motionEngine ?? 'mesh2motion';
      if (engine === 'kalidokit') {
        if (!input.poses?.length) throw new ApiFailure('DECOMPOSE_INVALID', 422, '实测动作轨缺少骨骼采样。');
        const primary = characters[0];
        assets.push({
          track: 'motion',
          name: '实测骨骼动作',
          prompt: `从视频提取的骨骼动作，共 ${input.poses.length} 个时间点。`,
          content: {
            type: 'motion',
            motion: { engine: 'kalidokit', poses: input.poses },
            ...(primary ? { subject: `${primary.markId} ${primary.roleName}` } : {}),
          },
          files: [],
        });
      } else {
        if (!motions.length) throw new ApiFailure('DECOMPOSE_INVALID', 422, '没有可发布的人物动作。');
        for (const motion of motions) {
          assets.push({
            track: 'motion',
            name: `${motion.subject} · ${motion.title}`.slice(0, 80),
            prompt: motion.prompt,
            content: { type: 'motion', motion: motion.motion, subject: motion.subject, framingNote: motion.framingNote || null },
            files: motion.files,
            subject: motion.subject,
          });
        }
      }
      continue;
    }
    if (track === 'camera') {
      if (!input.camera?.length) throw new ApiFailure('DECOMPOSE_INVALID', 422, '运镜轨没有可保留的采样。');
      const perShot = splitCameraByShots(input.camera, scenes, cvShots, sceneIdMap);
      if (perShot.length) {
        assets.push(...perShot);
      } else {
        assets.push({
          track: 'camera',
          name: '拆解运镜',
          prompt: `从视频拆解的运镜，共 ${input.camera.length} 个关键帧。`,
          content: { type: 'camera', keys: input.camera, grammar: summarizeCameraGrammar(input.camera) },
          files: [],
        });
      }
      continue;
    }
    if (track === 'performance') {
      if (!performance) throw new ApiFailure('DECOMPOSE_INVALID', 422, '表演轨没有可发布的节拍。');
      assets.push({
        track: 'performance',
        name: performance.title,
        prompt: performance.prompt,
        content: { type: 'performance', beats: performance.beats, frameSchedule: performance.frameSchedule },
        files: performance.files,
        thumbPath: performance.thumbPath,
      });
    }
  }
  return assets;
}

/** 逐人串行调用本机 runner；返回带 StagedFile 的 motion，后面统一走 writeAssetFiles。 */
async function synthesizeKimodoMotion(
  deps: DecomposeDeps,
  account: string,
  jobId: string,
  motion: KimodoMotion,
): Promise<{ motion: KimodoMotion; file: StagedFile }> {
  const runner = deps.kimodoRunner;
  if (!runner)
    throw new ApiFailure('KIMODO_UNAVAILABLE', 503, kimodoUnavailableMessage(motion.skeleton, '本机 Kimodo worker 未配置'));
  const status = await runner.status().catch(() => null);
  if (!status || !status.availableSkeletons.includes(motion.skeleton))
    throw new ApiFailure(
      'KIMODO_UNAVAILABLE',
      503,
      kimodoUnavailableMessage(motion.skeleton, status?.reasons[motion.skeleton]),
    );
  const outputDir = join(deps.root, account, '_decompositions', jobId, 'kimodo', randomUUID());
  const started = Date.now();
  let result;
  try {
    result = await runner.synthesize({
      skeleton: motion.skeleton,
      segments: motion.segments,
      transitionFrames: motion.transitionFrames,
      steps: motion.steps,
      seed: motion.seed,
      outputDir,
    });
  } catch (error) {
    if (error instanceof ApiFailure) throw error;
    throw new ApiFailure('KIMODO_FAILED', 502, `Kimodo 合成失败：${String((error as Error)?.message ?? error).slice(0, 200)}`);
  } finally {
    await rm(outputDir, { recursive: true, force: true }).catch(() => undefined);
  }
  const expectedJoints = KIMODO_SKELETONS[motion.skeleton].parents.length;
  if (result.frames !== motion.frames || result.joints !== expectedJoints)
    throw new ApiFailure(
      'KIMODO_FAILED',
      502,
      `Kimodo 合成失败：输出 ${result.frames} 帧 / ${result.joints} 关节，与计划 ${motion.frames} 帧 / ${expectedJoints} 关节不符。`,
    );
  console.log(
    JSON.stringify({
      code: 'KIMODO_SYNTHESIZED',
      jobId,
      skeleton: motion.skeleton,
      frames: result.frames,
      ms: Date.now() - started,
    }),
  );
  return {
    motion: { ...motion, frames: result.frames },
    file: { path: motion.entryPath, bytes: result.bytes, mime: 'model/gltf-binary' },
  };
}

const costOfUsages = (
  usages: (VisionUsage | null)[],
  pricing: VisionPricing,
  options: { vlmCalled?: boolean } = {},
): { known: boolean; cost: number | null } => {
  if (!usages.length) return options.vlmCalled === false ? { known: true, cost: 0 } : { known: false, cost: null };
  let inputTokens = 0;
  let outputTokens = 0;
  for (const usage of usages) {
    if (
      !usage ||
      usage.inputTokens === null ||
      usage.outputTokens === null ||
      !Number.isFinite(usage.inputTokens) ||
      !Number.isFinite(usage.outputTokens)
    )
      return { known: false, cost: null };
    inputTokens += usage.inputTokens;
    outputTokens += usage.outputTokens;
  }
  const cost = Math.ceil(((inputTokens * pricing.inputPerMillion + outputTokens * pricing.outputPerMillion) / 1_000_000) * 1_000_000) / 1_000_000;
  return { known: true, cost };
};

const markFailed = async (
  database: Database,
  deps: DecomposeDeps,
  account: string,
  id: string,
  error: unknown,
  usages: (VisionUsage | null)[],
  pricing: VisionPricing,
  options: { vlmCalled?: boolean } = {},
): Promise<void> => {
  const { known, cost } = costOfUsages(usages, pricing, options);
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

const mirrorDecomposedAsset = async (deps: DecomposeDeps, account: string, jobId: string, asset: VaultAsset): Promise<void> => {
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
      sourceJob: jobId,
    },
  });
};

async function executeV1(
  database: Database,
  deps: DecomposeDeps,
  account: string,
  id: string,
  claimed: Row,
  pricing: VisionPricing,
): Promise<void> {
  let usage: VisionUsage | null = null;
  const writtenAssets: string[] = [];
  try {
    const input = claimed.input;
    setJobProgress(id, 0.15, '整理浏览器采样帧…');
    const content = await buildContent(deps, account, input, claimed.title, claimed.tracks, input.motionEngine);
    setJobProgress(id, 0.35, '视觉模型分析采样帧与各轨 Prompt…');
    const reply = await describeFrames(deps.vision!, { content, maxTokens: 8192 });
    usage = { inputTokens: reply.inputTokens, outputTokens: reply.outputTokens };
    setJobProgress(id, 0.78, '校验各轨结构与编译动作…');
    const parsed = extractJson(reply.text);
    if (!parsed || typeof parsed !== 'object') throw new ApiFailure('DECOMPOSE_INVALID', 422, '视觉模型返回的不是 JSON。');
    const tracks = await validateTrackResults(deps, account, input, claimed.tracks, parsed);
    const kimodoResults = tracks.filter(
      (track) => track.content.type === 'motion' && track.content.motion.engine === 'kimodo',
    );
    for (const [index, track] of kimodoResults.entries()) {
      setJobProgress(
        id,
        0.8 + (0.1 * (index + 1)) / kimodoResults.length,
        `本机合成（人物 ${index + 1}/${kimodoResults.length}，含排队或换骨架）…`,
      );
      const content = track.content as Extract<VaultAsset['content'], { type: 'motion' }>;
      const synthesized = await synthesizeKimodoMotion(deps, account, id, content.motion as KimodoMotion);
      track.content = { ...content, motion: synthesized.motion };
      track.files = [synthesized.file];
    }
    const { known, cost } = costOfUsages([usage], pricing);
    setJobProgress(id, 0.93, '写入公共资产库与本地镜像…');

    const published = await database.withAccount(account, async (client) => {
      const current = (
        await client.query<Row>(`select ${SELECT_ROW} from vault_decomposition where account_id=$1 and id=$2 for update`, [account, id])
      ).rows[0];
      if (!current || current.status !== 'running') return [] as VaultAsset[];
      const assetIds: Partial<Record<Track, string>> = {};
      const jobAssets: VaultJobAsset[] = [];
      const out: VaultAsset[] = [];
      for (const track of tracks) {
        const assetId = randomUUID();
        let files: { path: string; mime: string; bytes: number }[] = [];
        if (track.files?.length) {
          const manifestFiles = await writeAssetFiles(deps.root, account, assetId, track.files);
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
        if (!assetIds[track.track]) assetIds[track.track] = asset.id;
        jobAssets.push({ id: asset.id, track: track.track, name: asset.name, ...(track.subject ? { subject: track.subject } : {}) });
        out.push(asset);
      }
      await client.query(
        `update vault_decomposition
            set status='succeeded', asset_ids=$3::jsonb, assets=$4::jsonb, cost_known=$5, cost_cny=$6,
                reserved_cny=case when $5 then $6 else reserved_cny end,
                finished_at=now(), updated_at=now(), error=null
          where account_id=$1 and id=$2`,
        [account, id, JSON.stringify(assetIds), JSON.stringify(jobAssets), Boolean(known), cost],
      );
      return out;
    });
    for (const asset of published) await mirrorDecomposedAsset(deps, account, id, asset);
  } catch (error) {
    for (const assetId of writtenAssets) await removeAssetFiles(deps.root, account, assetId);
    await markFailed(database, deps, account, id, error, usage ? [usage] : [], pricing);
  } finally {
    await rm(join(deps.root, account, '_decompositions', id), { recursive: true, force: true }).catch(() => undefined);
  }
}

async function executeV2(
  database: Database,
  deps: DecomposeDeps,
  account: string,
  id: string,
  claimed: Row,
  pricing: VisionPricing,
): Promise<void> {
  const usages: (VisionUsage | null)[] = [];
  let vlmCalled = false;
  const writtenAssets: string[] = [];
  const cvDir = join(deps.root, account, '_decompositions', id, 'cv');
  try {
    if (!deps.vision) throw new ApiFailure('VISION_UNAVAILABLE', 503, '视觉模型或峰值费率没配好。');
    const input = claimed.input;
    if (!input.sourceName) throw new ApiFailure('SOURCE_NOT_FOUND', 404, '这个任务没有本地视频来源。');
    if (!deps.downloadDir) throw new ApiFailure('SOURCE_NOT_FOUND', 404, '找不到这个视频文件。');
    // worker 消费前再复核一次下载目录：删了/换成符号链接都不再跑。
    setJobProgress(id, 0.08, '校验本地视频与 CV 环境…');
    const source = await openDownloadedSource(deps.downloadDir, input.sourceName);
    const cv = await resolveCvRunner(deps);
    await rm(cvDir, { recursive: true, force: true });
    await mkdir(cvDir, { recursive: true });
    const needBackendCamera = claimed.tracks.includes('camera') && !input.camera?.length;
    setJobProgress(id, 0.12, '本地 CV：准备分析视频…');
    const cvResult = await cv.run({
      videoPath: source.path,
      outDir: cvDir,
      needCameraKeys: needBackendCamera,
      onProgress: (ratio, stage) => setJobProgress(id, ratio, stage),
    });

    const tracks = claimed.tracks;
    const engine = input.motionEngine ?? 'mesh2motion';
    const maxFrame = maxFrameOf(input.durationSec);
    const effectiveInput: StoredInput =
      needBackendCamera && cvResult.camera_keys?.length ? { ...input, camera: cvResult.camera_keys } : input;
    if (tracks.includes('camera') && !effectiveInput.camera?.length)
      throw new ApiFailure('DECOMPOSE_FAILED', 502, '后端光流采样没产出可用的运镜关键帧，请换一段有清晰画面运动的片段。');

    let scenes = baseScenes(cvResult);
    let characters = baseCharacters(cvResult);
    let marks = new Map<string, string>();
    let sceneIdMap = new Map(scenes.map((scene) => [scene.sceneId, scene.sceneId]));
    for (const character of characters) for (const mark of character.markIds) marks.set(mark, character.charId);

    const motionNeedsPlanning = tracks.includes('motion') && engine !== 'kalidokit';
    const needCharacters = tracks.includes('character') || motionNeedsPlanning;
    // 50：拆前 0 费体检短路——没检出人物时绝不调用付费视觉模型，立刻释放全额预留并给出换片建议
    if (needCharacters && characters.length === 0) {
      const q = cvResult.quality;
      const hints: string[] = [];
      if (q?.split_screen_suspected) hints.push('画面疑似分屏拼贴');
      if ((q?.white_backdrop_ratio ?? 0) > 0.65) hints.push('大面积纯白棚拍底');
      const reason = hints.length ? `（${hints.join('、')}）` : '';
      throw new ApiFailure(
        'NO_CHARACTER_DETECTED',
        422,
        `素材体检未检出可归属的单机位出镜人物${reason}；已提前中止，未调用视觉模型（本次 ¥0），建议换一段单机位实拍人物视频。`,
      );
    }

    const needCallA = tracks.includes('scene') || tracks.includes('character') || motionNeedsPlanning;
    const needCallB = motionNeedsPlanning || tracks.includes('performance');

    if (needCallA) {
      setJobProgress(id, 0.68, '视觉模型 (1/2)：复核场景粗模布局与人物身份…');
      const contentA = await buildCallAContent(cvResult, cvDir);
      vlmCalled = true;
      const replyA = await describeFrames(deps.vision, { content: contentA, maxTokens: 4096 });
      usages.push({ inputTokens: replyA.inputTokens, outputTokens: replyA.outputTokens });
      const parsedA = extractJson(replyA.text);
      if (!parsedA || typeof parsedA !== 'object') throw new ApiFailure('DECOMPOSE_INVALID', 422, 'Call A 返回的不是 JSON。');
      ({ scenes, characters, marks, sceneIdMap } = mergeCallA(
        parsedA,
        scenes,
        characters,
        marks,
        cvResult.characters.cannot_merge ?? [],
      ));
    }

    const somFrames = (cvResult.som.frames ?? []).slice(0, 6);
    let motions: V2MotionPlan[] = [];
    let performance: V2Performance | null = null;
    if (needCallB) {
      if (!somFrames.length) throw new ApiFailure('DECOMPOSE_INVALID', 422, '本地 CV 没有产出 Set-of-Mark 帧。');
      setJobProgress(id, 0.82, '视觉模型 (2/2)：按人物编排动作与表演分帧…');
      const contentB = await buildCallBContent(deps, characters, marks, somFrames, cvDir, engine);
      vlmCalled = true;
      const replyB = await describeFrames(deps.vision, { content: contentB, maxTokens: 6144 });
      usages.push({ inputTokens: replyB.inputTokens, outputTokens: replyB.outputTokens });
      const parsedB = extractJson(replyB.text);
      if (!parsedB || typeof parsedB !== 'object') throw new ApiFailure('DECOMPOSE_INVALID', 422, 'Call B 返回的不是 JSON。');
      ({ motions, performance } = await normalizeCallB(
        deps,
        parsedB,
        characters,
        marks,
        somFrames,
        tracks,
        maxFrame,
        cvDir,
        engine,
      ));
    }

    const kimodoMotions = motions.filter((motion) => motion.motion.engine === 'kimodo');
    for (const [index, plan] of kimodoMotions.entries()) {
      setJobProgress(
        id,
        0.84 + (0.1 * (index + 1)) / kimodoMotions.length,
        `本机合成（人物 ${index + 1}/${kimodoMotions.length}，含排队或换骨架）…`,
      );
      const synthesized = await synthesizeKimodoMotion(deps, account, id, plan.motion as KimodoMotion);
      plan.motion = synthesized.motion;
      plan.files = [synthesized.file];
    }

    setJobProgress(id, 0.95, '整理拆解资产与镜头运镜切片…');
    const assets = await buildV2Assets(
      cvDir,
      tracks,
      scenes,
      characters,
      motions,
      performance,
      effectiveInput,
      cvResult.shots_scenes.shots,
      sceneIdMap,
    );
    const { known, cost } = costOfUsages(usages, pricing, { vlmCalled });
    setJobProgress(id, 0.96, '写入公共资产库与本地镜像…');

    const published = await database.withAccount(account, async (client) => {
      const current = (
        await client.query<Row>(`select ${SELECT_ROW} from vault_decomposition where account_id=$1 and id=$2 for update`, [account, id])
      ).rows[0];
      if (!current || current.status !== 'running') return [] as VaultAsset[];
      const assetIds: Partial<Record<Track, string>> = {};
      const jobAssets: VaultJobAsset[] = [];
      const out: VaultAsset[] = [];
      for (const item of assets) {
        const assetId = randomUUID();
        let files: { path: string; mime: string; bytes: number }[] = [];
        if (item.files.length) {
          const manifestFiles = await writeAssetFiles(deps.root, account, assetId, item.files);
          writtenAssets.push(assetId);
          files = manifestFiles.map((file) => ({ path: file.path, mime: file.mime, bytes: file.bytes }));
        }
        const asset = await createVaultAsset(client, {
          account,
          id: assetId,
          source: 'decomposition',
          files,
          thumbPath: item.thumbPath ?? null,
          data: {
            name: item.name.slice(0, 80),
            tags: [item.track, '拆解'].slice(0, 16),
            prompt: item.prompt.slice(0, 20_000),
            content: item.content,
          },
        });
        if (!assetIds[item.track]) assetIds[item.track] = asset.id;
        jobAssets.push({ id: asset.id, track: item.track, name: asset.name, ...(item.subject ? { subject: item.subject } : {}) });
        out.push(asset);
      }
      await client.query(
        `update vault_decomposition
            set status='succeeded', asset_ids=$3::jsonb, assets=$4::jsonb, cost_known=$5, cost_cny=$6,
                reserved_cny=case when $5 then $6 else reserved_cny end,
                finished_at=now(), updated_at=now(), error=null
          where account_id=$1 and id=$2`,
        [account, id, JSON.stringify(assetIds), JSON.stringify(jobAssets), Boolean(known), cost],
      );
      return out;
    });
    for (const asset of published) await mirrorDecomposedAsset(deps, account, id, asset);
  } catch (error) {
    for (const assetId of writtenAssets) await removeAssetFiles(deps.root, account, assetId);
    await markFailed(database, deps, account, id, error, usages, pricing, { vlmCalled });
  } finally {
    await rm(cvDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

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
  try {
    const claimed = await database.withAccount(account, async (client) => {
      const row = (
        await client.query<Row>(
          `update vault_decomposition
              set status='running', started_at=now(), updated_at=now()
            where account_id=$1 and id=$2 and status='queued'
            returning ${SELECT_ROW}`,
          [account, id],
        )
      ).rows[0];
      return row ?? null;
    });
    if (!claimed) return;
    if (!pricing || !deps.vision) throw new ApiFailure('VISION_UNAVAILABLE', 503, '视觉模型或峰值费率没配好。');
    if (claimed.input.sourceName) await executeV2(database, deps, account, id, claimed, pricing);
    else await executeV1(database, deps, account, id, claimed, pricing);
  } catch (error) {
    if (pricing) await markFailed(database, deps, account, id, error, [], pricing);
    else await markFailed(database, deps, account, id, error, [], { inputPerMillion: 0, outputPerMillion: 0 });
  } finally {
    RUNNING.delete(key);
    JOB_PROGRESS.delete(id);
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
        `select ${SELECT_ROW} from vault_decomposition where account_id=$1 and id=$2`,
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
          `select ${SELECT_ROW} from vault_decomposition where account_id=$1 and id=$2`,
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
  JOB_PROGRESS.clear();
};

// 保持这些类型在 d.ts 里有名字，避免契约收窄时悄悄漂移。
export type DecomposeContract = Decompose;
export type SequenceContract = Sequence;
export type VaultAssetContract = VaultAsset;
export type CostContract = Cost;
export const vaultFilePath = vaultFileUrl;
export const cleanupAssetFiles = removeAssetFiles;
