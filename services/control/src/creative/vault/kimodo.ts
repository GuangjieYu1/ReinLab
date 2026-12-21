/**
 * 47 · 本机 Kimodo worker 与 GLB 导出。
 *
 * 进程模型：全进程最多一个常驻 `kmd-generate --server`，FIFO 串行；同骨架复用，
 * 换骨架必须等在途请求结束、关 stdin、等旧进程真正退出后才启动新骨架。
 * GLB 完全由 TS 打包，运行时不依赖 demo 的 Go 二进制。
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomInt, randomUUID } from 'node:crypto';
import type { KimodoMotion, KimodoStatus, Segment, Skeleton } from '@reinlab/contracts';
import { ApiFailure } from '../../api/errors';
import { resolveDependency } from '../../infra/deps-config';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
/** services/control/src/creative/vault → 仓库根（不依赖启动 cwd）。 */
const REPO_ROOT = resolve(MODULE_DIR, '../../../../..');

export const KIMODO_TEXT_FILE = 'Llama-3-Kimodo-Q4_K.gguf';
export const KIMODO_TOKENIZER_FILE = 'tokenizer.gguf';
export const KIMODO_MOTION_FILES: Record<Skeleton, string> = {
  soma: 'models/kimodo-soma-rp-v1.1-f32.gguf',
  g1: 'models/kimodo-g1-rp-v1-f32.gguf',
};

/** 统一走 deps.json → REINLAB_KIMODO_DIR → vendor/kimodo.cpp → 历史仓库目录。 */
export const defaultKimodoDir = async (): Promise<string> => {
  try {
    const resolved = await resolveDependency('kimodo');
    if (resolved.path) return resolved.path;
  } catch {
    /* 配置文件损坏时退回旧解析，保证业务侧仍可访问历史目录 */
  }
  return process.env.REINLAB_KIMODO_DIR?.trim() || join(REPO_ROOT, 'experiments/kimodo.cpp');
};
export const defaultKimodoBin = (dir: string): string => process.env.REINLAB_KIMODO_BIN?.trim() || join(dir, 'build/release/kmd-generate');

export type KimodoPaths = {
  dir: string;
  bin: string;
  text: string;
  tokenizer: string;
  motions: Record<Skeleton, string>;
};

export function kimodoPathsOf(dir: string, bin?: string): KimodoPaths {
  const base = resolve(dir);
  return {
    dir: base,
    bin: bin ? resolve(bin) : defaultKimodoBin(base),
    text: join(base, KIMODO_TEXT_FILE),
    tokenizer: join(base, KIMODO_TOKENIZER_FILE),
    motions: { soma: join(base, KIMODO_MOTION_FILES.soma), g1: join(base, KIMODO_MOTION_FILES.g1) },
  };
}

/* ── 骨架表：原序复制 demo/skeletons_extra.go 的 soma30 / g1skel34 ── */

export type KimodoSkeletonDefinition = {
  key: 'soma30' | 'g1skel34';
  skeleton: Skeleton;
  names: readonly string[];
  parents: readonly number[];
  offsets: readonly (readonly [number, number, number])[];
};

export const KIMODO_SKELETONS: Record<Skeleton, KimodoSkeletonDefinition> = {
  soma: {
    key: 'soma30',
    skeleton: 'soma',
    names: [
      'Hips', 'Spine1', 'Spine2', 'Chest', 'Neck1', 'Neck2', 'Head', 'Jaw', 'LeftEye', 'RightEye',
      'LeftShoulder', 'LeftArm', 'LeftForeArm', 'LeftHand', 'LeftHandThumbEnd', 'LeftHandMiddleEnd',
      'RightShoulder', 'RightArm', 'RightForeArm', 'RightHand', 'RightHandThumbEnd', 'RightHandMiddleEnd',
      'LeftLeg', 'LeftShin', 'LeftFoot', 'LeftToeBase', 'RightLeg', 'RightShin', 'RightFoot', 'RightToeBase',
    ],
    parents: [-1, 0, 1, 2, 3, 4, 5, 6, 6, 6, 3, 10, 11, 12, 13, 13, 3, 16, 17, 18, 19, 19, 0, 22, 23, 24, 0, 26, 27, 28],
    offsets: [
      [0, 0, 0],
      [-0.00013727, 0.0500376256, -0.00053726669],
      [-1.86574103e-9, 0.0712530139, -0.000298248546],
      [-5.75188398e-9, 0.0755006305, -0.00815970992],
      [-0.00181676517, 0.263112953, -0.00553348292],
      [-2.85102231e-8, 0.0770939664, 0.0230258546],
      [-4.5975437e-8, 0.0612891595, 0.0195370861],
      [2.63687901e-5, 0.0047559225, 0.0309494062],
      [0.0320638079, 0.0538020513, 0.0758688308],
      [-0.0322244017, 0.05361869, 0.0755823359],
      [0.0162165175, 0.232371641, 0.0511341324],
      [0.149198457, 2.19397873e-8, -0.0550232576],
      [0.287393078, 2.50268389e-9, -2.58787737e-5],
      [0.270939812, -7.06625108e-9, 2.60897248e-5],
      [0.122686267, -0.0322017573, 0.0483306876],
      [0.190119595, -0.00312878387, -0.000339570373],
      [-0.0138011824, 0.231803086, 0.0521415786],
      [-0.150371962, 1.17387901e-7, -0.0554560437],
      [-0.287366393, 1.87628082e-8, -2.59709359e-5],
      [-0.271336198, -1.16767401e-9, 2.61269368e-5],
      [-0.122642483, -0.0321145448, 0.0480403904],
      [-0.190005945, -0.00306615542, -0.0003157343],
      [0.10043214, -0.0843452671, 0.0259565473],
      [-1e-8, -0.432217537, -0.00802912805],
      [1e-8, -0.421550959, -0.0348152298],
      [0, -0.0505947206, 0.132315294],
      [-0.10047278, -0.0829525995, 0.0262031695],
      [1e-8, -0.433622059, -0.00805555828],
      [2e-8, -0.421173943, -0.0347839785],
      [-3.42907669e-9, -0.0507960932, 0.132841956],
    ],
  },
  g1: {
    key: 'g1skel34',
    skeleton: 'g1',
    names: [
      'pelvis_skel', 'left_hip_pitch_skel', 'left_hip_roll_skel', 'left_hip_yaw_skel',
      'left_knee_skel', 'left_ankle_pitch_skel', 'left_ankle_roll_skel', 'left_toe_base',
      'right_hip_pitch_skel', 'right_hip_roll_skel', 'right_hip_yaw_skel', 'right_knee_skel',
      'right_ankle_pitch_skel', 'right_ankle_roll_skel', 'right_toe_base', 'waist_yaw_skel',
      'waist_roll_skel', 'waist_pitch_skel', 'left_shoulder_pitch_skel', 'left_shoulder_roll_skel',
      'left_shoulder_yaw_skel', 'left_elbow_skel', 'left_wrist_roll_skel', 'left_wrist_pitch_skel',
      'left_wrist_yaw_skel', 'left_hand_roll_skel', 'right_shoulder_pitch_skel', 'right_shoulder_roll_skel',
      'right_shoulder_yaw_skel', 'right_elbow_skel', 'right_wrist_roll_skel', 'right_wrist_pitch_skel',
      'right_wrist_yaw_skel', 'right_hand_roll_skel',
    ],
    parents: [-1, 0, 1, 2, 3, 4, 5, 6, 0, 8, 9, 10, 11, 12, 13, 0, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 17, 26, 27, 28, 29, 30, 31, 32],
    offsets: [
      [0, 0, 0],
      [0.064452, -0.1027, 0],
      [0.052, -0.030465, 0],
      [0, -0.12412, 0.025001],
      [0.0021489, -0.17734, -0.078273],
      [-0.000094445, -0.30001, 0],
      [0, -0.017558, 0],
      [0, -0.035, 0.14],
      [-0.064452, -0.1027, 0],
      [-0.052, -0.030465, 0],
      [0, -0.12412, 0.025001],
      [-0.0021489, -0.17734, -0.078273],
      [0.000094445, -0.30001, 0],
      [0, -0.017558, 0],
      [0, -0.035, 0.14],
      [0, 0, 0],
      [0, 0.044, -0.0039635],
      [0, 0, 0],
      [0.10022, 0.24778, 0.0039563],
      [0.038, -0.013831, 0],
      [0.00624, -0.1032, 0],
      [0, -0.080518, 0.015783],
      [0.00188791, -0.01, 0.1],
      [0, 0, 0.038],
      [0, 0, 0.046],
      [0, 0, 0.1],
      [-0.10021, 0.24778, 0.0039563],
      [-0.038, -0.013831, 0],
      [-0.00624, -0.1032, 0],
      [0, -0.080518, 0.015783],
      [-0.00188791, -0.01, 0.1],
      [0, 0, 0.038],
      [0, 0, 0.046],
      [0, 0, 0.1],
    ],
  },
};

/* ── 分段与过渡校验（HTTP / 拆解 / 资产入库共用） ── */

export type KimodoPlan = {
  segments: Segment[];
  segmentFrames: number[];
  frames: number;
  transitionFrames: number;
};

const badPlan = (message: string): ApiFailure => new ApiFailure('INVALID_INPUT', 422, message);

const asText = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** 段帧数 = 累计秒数 × 30 四舍五入后作相邻差；总帧数 = round(总秒数 × 30)。 */
export function segmentFramesOf(segments: Segment[]): number[] {
  let cumulative = 0;
  let previous = 0;
  return segments.map((segment) => {
    cumulative += segment.durationSec;
    const frame = Math.round(cumulative * 30);
    const delta = frame - previous;
    previous = frame;
    return delta;
  });
}

export function validateKimodoPlan(segments: unknown, transitionFrames?: unknown): KimodoPlan {
  if (!Array.isArray(segments) || segments.length < 1 || segments.length > 6)
    throw badPlan('动作需要 1–6 段。');
  const normalized: Segment[] = segments.map((item, index) => {
    if (!item || typeof item !== 'object') throw badPlan(`第 ${index + 1} 段格式不对。`);
    const raw = item as Record<string, unknown>;
    const promptEn = asText(raw.promptEn);
    const labelZh = asText(raw.labelZh);
    const durationSec = Number(raw.durationSec);
    if (!promptEn || promptEn.length > 4000) throw badPlan(`第 ${index + 1} 段的英文提示为空或过长。`);
    if (!labelZh || labelZh.length > 80) throw badPlan(`第 ${index + 1} 段的中文短标为空或过长。`);
    if (!Number.isFinite(durationSec) || durationSec < 0.5 || durationSec > 6)
      throw badPlan(`第 ${index + 1} 段时长必须在 0.5–6 秒之间。`);
    return { promptEn, labelZh, durationSec };
  });
  const totalSec = normalized.reduce((sum, segment) => sum + segment.durationSec, 0);
  if (totalSec > 12 + 1e-9) throw badPlan('动作总时长不能超过 12 秒。');

  const segmentFrames = segmentFramesOf(normalized);
  const frames = segmentFrames.reduce((sum, value) => sum + value, 0);
  if (frames < 1 || frames > 360) throw badPlan('动作总帧数必须在 1–360 帧之间。');

  let transition: number;
  if (normalized.length === 1) {
    // 单段协议固定传 1；资产保存实际值。
    transition = 1;
  } else {
    const upper = Math.min(60, segmentFrames[0]!, ...segmentFrames.slice(1).map((value) => value - 1));
    if (transitionFrames === undefined || transitionFrames === null) {
      transition = Math.min(15, upper);
    } else {
      const requested = Number(transitionFrames);
      if (!Number.isInteger(requested) || requested < 1 || requested > upper)
        throw badPlan(`多段过渡帧必须是 1–${upper} 之间的整数。`);
      transition = requested;
    }
  }
  return { segments: normalized, segmentFrames, frames, transitionFrames: transition };
}

export const randomSeed = (): number => randomInt(0, 0x7fffffff);

/* ── 纯 TS GLB ── */

type GltfBufferView = { buffer: number; byteOffset?: number; byteLength: number };
type GltfAccessor = {
  bufferView: number;
  componentType: 5126;
  count: number;
  type: 'SCALAR' | 'VEC3' | 'VEC4';
  min?: number[];
  max?: number[];
};
type GltfNode = { name: string; translation?: number[]; children?: number[] };

const f32Bytes = (values: ArrayLike<number>): Uint8Array => {
  const out = new Uint8Array(values.length * 4);
  const view = new DataView(out.buffer);
  for (let index = 0; index < values.length; index += 1) view.setFloat32(index * 4, Number(values[index]), true);
  return out;
};

const u32 = (value: number): Uint8Array => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, true);
  return out;
};

const concatBytes = (chunks: Uint8Array[]): Uint8Array => {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

/**
 * 移植 demo/main.go 的 writeSkeletonGLB：节点只有命名关节，一个 KimodoMotion clip，
 * 根 translation + 每关节 rotation；JSON/BIN 块四字节对齐，小端 FLOAT。
 */
export function writeSkeletonGlb(skeleton: Skeleton, roots: ArrayLike<number>, rotations: ArrayLike<number>, fps = 30): Uint8Array {
  const definition = KIMODO_SKELETONS[skeleton];
  if (!definition) throw new Error(`unsupported skeleton ${String(skeleton)}`);
  if (fps !== 30) throw new Error('Kimodo GLB 只支持 30fps。');
  const frames = Math.floor(roots.length / 3);
  const joints = definition.parents.length;
  if (
    frames < 1 ||
    definition.names.length !== joints ||
    definition.offsets.length !== joints ||
    roots.length !== frames * 3 ||
    rotations.length !== frames * joints * 4
  )
    throw new Error(`invalid ${definition.key} motion for GLB export`);
  for (let index = 0; index < roots.length; index += 1) {
    if (!Number.isFinite(Number(roots[index]))) throw new Error('根轨迹包含非有限数值。');
  }
  for (let index = 0; index < rotations.length; index += 1) {
    if (!Number.isFinite(Number(rotations[index]))) throw new Error('旋转包含非有限数值。');
  }

  const times = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame += 1) times[frame] = frame / 30;
  const rootValues = new Float32Array(frames * 3);
  for (let index = 0; index < rootValues.length; index += 1) rootValues[index] = Number(roots[index]);

  const chunks: Uint8Array[] = [];
  const views: GltfBufferView[] = [];
  const addView = (values: ArrayLike<number>): number => {
    const chunk = f32Bytes(values);
    const byteOffset = chunks.reduce((sum, item) => sum + item.byteLength, 0);
    chunks.push(chunk);
    views.push({ buffer: 0, ...(byteOffset ? { byteOffset } : {}), byteLength: chunk.byteLength });
    return views.length - 1;
  };
  const timeView = addView(times);
  const rootView = addView(rootValues);
  const rotationViews: number[] = [];
  for (let joint = 0; joint < joints; joint += 1) {
    const track = new Float32Array(frames * 4);
    for (let frame = 0; frame < frames; frame += 1) {
      const source = (frame * joints + joint) * 4;
      track[frame * 4] = Number(rotations[source]);
      track[frame * 4 + 1] = Number(rotations[source + 1]);
      track[frame * 4 + 2] = Number(rotations[source + 2]);
      track[frame * 4 + 3] = Number(rotations[source + 3]);
    }
    rotationViews.push(addView(track));
  }

  const accessors: GltfAccessor[] = [
    { bufferView: timeView, componentType: 5126, count: frames, type: 'SCALAR', min: [0], max: [(frames - 1) / 30] },
    { bufferView: rootView, componentType: 5126, count: frames, type: 'VEC3' },
  ];
  for (const view of rotationViews) accessors.push({ bufferView: view, componentType: 5126, count: frames, type: 'VEC4' });

  const nodes: GltfNode[] = definition.names.map((name, joint) => {
    const node: GltfNode = { name };
    if (joint !== 0) node.translation = [...definition.offsets[joint]!];
    const children: number[] = [];
    definition.parents.forEach((parent, child) => {
      if (parent === joint) children.push(child);
    });
    if (children.length) node.children = children;
    return node;
  });

  const samplers: { input: number; output: number; interpolation: 'LINEAR' }[] = [];
  const channels: { sampler: number; target: { node: number; path: 'translation' | 'rotation' } }[] = [];
  const addChannel = (node: number, output: number, path: 'translation' | 'rotation') => {
    samplers.push({ input: 0, output, interpolation: 'LINEAR' });
    channels.push({ sampler: samplers.length - 1, target: { node, path } });
  };
  addChannel(0, 1, 'translation');
  for (let joint = 0; joint < joints; joint += 1) addChannel(joint, joint + 2, 'rotation');

  const document = {
    asset: { version: '2.0', generator: 'kimodo.cpp skeleton exporter' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes,
    buffers: [{ byteLength: chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0) }],
    bufferViews: views,
    accessors,
    animations: [{ name: 'KimodoMotion', samplers, channels }],
    extras: { skeleton: definition.key, fps: 30, rotation_order: 'xyzw' },
  };
  let json = new TextEncoder().encode(JSON.stringify(document));
  if (json.byteLength % 4) json = concatBytes([json, new Uint8Array(4 - (json.byteLength % 4)).fill(0x20)]);
  let bin = concatBytes(chunks);
  if (bin.byteLength % 4) bin = concatBytes([bin, new Uint8Array(4 - (bin.byteLength % 4))]);
  const total = 12 + 8 + json.byteLength + 8 + bin.byteLength;
  return concatBytes([
    u32(0x46546c67),
    u32(2),
    u32(total),
    u32(json.byteLength),
    u32(0x4e4f534a),
    json,
    u32(bin.byteLength),
    u32(0x004e4942),
    bin,
  ]);
}

export const kimodoMotionOf = (plan: KimodoPlan, skeleton: Skeleton, seed: number, entryPath: string): KimodoMotion => ({
  engine: 'kimodo',
  skeleton,
  fps: 30,
  entryPath,
  segments: plan.segments,
  transitionFrames: plan.transitionFrames,
  steps: 10,
  seed,
  frames: plan.frames,
});

/* ── 能力探测 ── */

const readable = async (path: string): Promise<boolean> => {
  try {
    await access(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
};

const executable = async (path: string): Promise<boolean> => {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

export type KimodoProbe = {
  paths: KimodoPaths;
  availableSkeletons: Skeleton[];
  reasons: Partial<Record<Skeleton, string>>;
  binOk: boolean;
  textOk: boolean;
};

export async function probeKimodo(dir?: string, bin?: string): Promise<KimodoProbe> {
  const paths = kimodoPathsOf(dir ?? (await defaultKimodoDir()), bin);
  const [binOk, text, tokenizer] = await Promise.all([executable(paths.bin), readable(paths.text), readable(paths.tokenizer)]);
  const textOk = text && tokenizer;
  const common = !binOk
    ? `找不到可执行的 kmd-generate（${paths.bin}）`
    : !textOk
      ? `缺文本模型 ${KIMODO_TEXT_FILE} 或同级 ${KIMODO_TOKENIZER_FILE}`
      : '';
  const availableSkeletons: Skeleton[] = [];
  const reasons: Partial<Record<Skeleton, string>> = {};
  for (const skeleton of ['soma', 'g1'] as const) {
    const motionOk = await readable(paths.motions[skeleton]);
    if (!common && motionOk) availableSkeletons.push(skeleton);
    else reasons[skeleton] = common || `缺动作权重 ${KIMODO_MOTION_FILES[skeleton]}`;
  }
  return { paths, availableSkeletons, reasons, binOk, textOk };
}

export const kimodoUnavailableMessage = (skeleton: Skeleton, reason?: string | null): string =>
  `本机 Kimodo（${skeleton}）不可用：${reason?.trim() || '本机模型未就绪'}。请检查模型配置，或改用 Mesh2Motion。`;

/* ── worker ── */

export type KimodoSynthesizeRequest = {
  skeleton: Skeleton;
  segments: Segment[];
  transitionFrames?: number;
  steps?: number;
  seed: number;
  /** 由服务端生成的独立临时目录；runner 读完输出后会清掉。 */
  outputDir: string;
};

export type KimodoSynthesizeResult = {
  bytes: Uint8Array;
  frames: number;
  joints: number;
  skeleton: Skeleton;
  transitionFrames: number;
  steps: number;
  seed: number;
};

export type KimodoRunner = {
  status(): Promise<KimodoStatus>;
  synthesize(input: KimodoSynthesizeRequest): Promise<KimodoSynthesizeResult>;
  close?(): Promise<void>;
  dispose?(): void;
};

export type KimodoRunnerOptions = {
  dir?: string;
  bin?: string;
  env?: NodeJS.ProcessEnv;
  /** 单个请求（含冷启动加载模型）的上限。 */
  timeoutMs?: number;
  /** 换骨架时等旧进程自行退出的时间。 */
  switchTimeoutMs?: number;
  /** SIGKILL 之后确认退出的时间。 */
  killTimeoutMs?: number;
};

class WorkerFault extends Error {}

const delay = (ms: number): Promise<void> => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));

const errorMessage = (error: unknown): string => String((error as Error)?.message ?? error).slice(0, 240);

const decodedF32 = (bytes: Uint8Array): Float32Array => {
  if (bytes.byteLength % 4 !== 0) throw new WorkerFault('输出文件长度不是 4 字节的整数倍。');
  const out = new Float32Array(bytes.byteLength / 4);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let index = 0; index < out.length; index += 1) out[index] = view.getFloat32(index * 4, true);
  return out;
};

type LineWaiter = { resolve: (line: string) => void; reject: (error: unknown) => void };

class KimodoWorker implements KimodoRunner {
  private paths: KimodoPaths | null = null;
  private readonly explicitDir?: string;
  private readonly explicitBin?: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly switchTimeoutMs: number;
  private readonly killTimeoutMs: number;
  private child: ChildProcessWithoutNullStreams | null = null;
  private active: Skeleton | null = null;
  private stuck: ChildProcessWithoutNullStreams | null = null;
  private switching = false;
  private busy = 0;
  private closed = false;
  private queueTail: Promise<unknown> = Promise.resolve();
  private stdoutBuffer = '';
  private lines: string[] = [];
  private waiters: LineWaiter[] = [];
  private stderrTail = '';

  constructor(options: KimodoRunnerOptions = {}) {
    if (options.dir) this.explicitDir = options.dir;
    if (options.bin) this.explicitBin = options.bin;
    this.env = options.env ?? {};
    this.timeoutMs = options.timeoutMs ?? (Number(process.env.REINLAB_KIMODO_TIMEOUT_MS) || 15 * 60_000);
    this.switchTimeoutMs = options.switchTimeoutMs ?? 5_000;
    this.killTimeoutMs = options.killTimeoutMs ?? 2_000;
    process.once('exit', () => this.dispose());
  }

  private async resolvePaths(): Promise<KimodoPaths> {
    if (this.explicitDir) {
      this.paths ??= kimodoPathsOf(this.explicitDir, this.explicitBin);
      return this.paths;
    }
    this.paths = kimodoPathsOf(await defaultKimodoDir(), this.explicitBin);
    return this.paths;
  }

  async status(): Promise<KimodoStatus> {
    const paths = await this.resolvePaths();
    const probe = await probeKimodo(paths.dir, paths.bin);
    return {
      availableSkeletons: probe.availableSkeletons,
      worker: this.switching ? 'switching' : this.busy > 0 ? 'busy' : this.child ? 'idle' : 'stopped',
      activeSkeleton: this.active,
      reasons: probe.reasons,
    };
  }

  async synthesize(input: KimodoSynthesizeRequest): Promise<KimodoSynthesizeResult> {
    if (this.closed) throw new ApiFailure('KIMODO_UNAVAILABLE', 503, kimodoUnavailableMessage(input.skeleton, '服务正在退出'));
    const plan = validateKimodoPlan(input.segments, input.transitionFrames);
    if (input.skeleton !== 'soma' && input.skeleton !== 'g1') throw badPlan('骨架只能是 soma 或 g1。');
    if (!Number.isSafeInteger(input.seed) || input.seed < 0) throw badPlan('seed 必须是非负安全整数。');
    const seed = input.seed;
    const steps = input.steps ?? 10;
    if (!Number.isInteger(steps) || steps < 1 || steps > 100) throw badPlan('steps 不合法。');
    const task = () => this.runSynthesis({ ...input, seed, steps }, plan);
    const result = this.queueTail.then(task, task);
    this.queueTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async runSynthesis(
    input: KimodoSynthesizeRequest,
    plan: KimodoPlan,
  ): Promise<KimodoSynthesizeResult> {
    if (this.closed) throw new ApiFailure('KIMODO_UNAVAILABLE', 503, kimodoUnavailableMessage(input.skeleton, '服务正在退出'));
    this.busy += 1;
    const outputDir = resolve(input.outputDir);
    try {
      await this.ensureWorker(input.skeleton);
      await mkdir(outputDir, { recursive: true });
      const promptPaths: string[] = [];
      for (const [index, segment] of plan.segments.entries()) {
        const promptPath = join(outputDir, `prompt-${index + 1}.txt`);
        await writeFile(promptPath, segment.promptEn, 'utf8');
        promptPaths.push(promptPath);
      }
      const fields = [
        String(plan.transitionFrames),
        String(input.steps ?? 10),
        String(input.seed),
        outputDir,
        ...plan.segmentFrames.flatMap((frames, index) => [String(frames), promptPaths[index]!]),
      ];
      const proc = this.child;
      if (!proc || proc.exitCode !== null) throw new WorkerFault('worker 未就绪。');
      this.lines = [];
      this.stdoutBuffer = '';
      this.stderrTail = '';
      proc.stdin.write(fields.join('\t') + '\n');
      const reply = await this.readLine();
      if (reply.startsWith('ERR\t'))
        throw new ApiFailure('KIMODO_FAILED', 502, `Kimodo 合成失败：${reply.slice(4).trim() || 'worker 返回错误'}`);
      const ok = /^OK\t(\d+)\t(\d+)$/.exec(reply);
      if (!ok) throw new WorkerFault(`协议失步：收到意外输出 ${reply.slice(0, 80)}`);
      const frames = Number(ok[1]);
      const joints = Number(ok[2]);
      const expectedJoints = KIMODO_SKELETONS[input.skeleton].parents.length;
      if (!Number.isInteger(frames) || frames !== plan.frames)
        throw new WorkerFault(`输出帧数 ${ok[1]} 与计划 ${plan.frames} 不符。`);
      if (!Number.isInteger(joints) || joints !== expectedJoints)
        throw new WorkerFault(`输出关节数 ${ok[2]} 与 ${input.skeleton} 的 ${expectedJoints} 不符。`);

      const rootBytes = await readFile(join(outputDir, 'root_positions.f32'));
      const rotationBytes = await readFile(join(outputDir, 'local_rotations_xyzw.f32'));
      if (rootBytes.byteLength !== frames * 3 * 4)
        throw new WorkerFault(`root_positions.f32 长度 ${rootBytes.byteLength} 不符。`);
      if (rotationBytes.byteLength !== frames * joints * 4 * 4)
        throw new WorkerFault(`local_rotations_xyzw.f32 长度 ${rotationBytes.byteLength} 不符。`);
      const roots = decodedF32(rootBytes);
      const rotations = decodedF32(rotationBytes);
      for (let index = 0; index < roots.length; index += 1) {
        if (!Number.isFinite(roots[index])) throw new WorkerFault('root_positions.f32 包含非有限数值。');
      }
      for (let index = 0; index < rotations.length; index += 1) {
        if (!Number.isFinite(rotations[index])) throw new WorkerFault('local_rotations_xyzw.f32 包含非有限数值。');
      }
      let bytes: Uint8Array;
      try {
        bytes = writeSkeletonGlb(input.skeleton, roots, rotations, 30);
      } catch (error) {
        throw new WorkerFault(errorMessage(error));
      }
      return {
        bytes,
        frames,
        joints,
        skeleton: input.skeleton,
        transitionFrames: plan.transitionFrames,
        steps: input.steps ?? 10,
        seed: input.seed,
      };
    } catch (error) {
      if (error instanceof WorkerFault) {
        await this.stopWorker().catch(() => undefined);
        throw new ApiFailure('KIMODO_FAILED', 502, `Kimodo 合成失败：${errorMessage(error)}`);
      }
      if (error instanceof ApiFailure) throw error;
      throw new ApiFailure('KIMODO_FAILED', 502, `Kimodo 合成失败：${errorMessage(error)}`);
    } finally {
      this.busy -= 1;
      await rm(outputDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async ensureWorker(skeleton: Skeleton): Promise<void> {
    if (
      this.child &&
      this.active === skeleton &&
      this.child.exitCode === null &&
      this.child.signalCode === null
    )
      return;
    if (this.stuck) {
      const gone = await this.waitClose(this.stuck, this.killTimeoutMs);
      if (!gone) throw new ApiFailure('KIMODO_UNAVAILABLE', 503, kimodoUnavailableMessage(skeleton, '上一个 worker 未能退出'));
      this.stuck = null;
    }
    const paths = await this.resolvePaths();
    this.paths = paths;
    const probe = await probeKimodo(paths.dir, paths.bin);
    if (!probe.availableSkeletons.includes(skeleton))
      throw new ApiFailure('KIMODO_UNAVAILABLE', 503, kimodoUnavailableMessage(skeleton, probe.reasons[skeleton]));
    this.switching = true;
    try {
      await this.stopWorker();
      const proc = spawn(paths.bin, ['--server', paths.motions[skeleton], paths.text], {
        cwd: paths.dir,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          ...this.env,
          KIMODO_TEXT_LAYER_CHUNK: '32',
          KIMODO_TEXT_RESIDENT_LIMIT_MIB: '6000',
        },
      }) as ChildProcessWithoutNullStreams;
      this.attach(proc, skeleton);
      await new Promise<void>((resolveSpawn, rejectSpawn) => {
        const cleanup = () => {
          proc.off('spawn', onSpawn);
          proc.off('error', onError);
        };
        const onSpawn = () => {
          cleanup();
          resolveSpawn();
        };
        const onError = (error: Error) => {
          cleanup();
          rejectSpawn(error);
        };
        proc.once('spawn', onSpawn);
        proc.once('error', onError);
      });
    } catch (error) {
      if (error instanceof ApiFailure) throw error;
      throw new ApiFailure('KIMODO_UNAVAILABLE', 503, kimodoUnavailableMessage(skeleton, errorMessage(error)));
    } finally {
      this.switching = false;
    }
  }

  private attach(proc: ChildProcessWithoutNullStreams, skeleton: Skeleton): void {
    this.child = proc;
    this.active = skeleton;
    this.stdoutBuffer = '';
    this.lines = [];
    this.waiters = [];
    this.stderrTail = '';
    proc.stdout.on('data', (chunk: Buffer) => {
      if (this.child !== proc) return;
      this.onStdout(chunk);
    });
    proc.stderr.on('data', (chunk: Buffer) => {
      if (this.child !== proc) return;
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-600);
    });
    proc.stdin.on('error', (error: Error) => {
      if (this.child !== proc) return;
      this.rejectWaiters(new WorkerFault(`worker 输入中断：${errorMessage(error)}`));
    });
    proc.on('error', (error: Error) => {
      if (this.child !== proc) return;
      this.child = null;
      this.active = null;
      this.rejectWaiters(new WorkerFault(`worker 启动失败：${errorMessage(error)}`));
    });
    proc.on('exit', () => {
      if (this.child !== proc) return;
      this.child = null;
      this.active = null;
      const detail = this.stderrTail.trim().split(/\r?\n/).filter(Boolean).at(-1);
      this.rejectWaiters(new WorkerFault(`worker 意外退出${detail ? `：${detail}` : ''}`));
    });
  }

  private onStdout(chunk: Buffer): void {
    this.stdoutBuffer += chunk.toString('utf8');
    for (;;) {
      const index = this.stdoutBuffer.indexOf('\n');
      if (index < 0) break;
      let line = this.stdoutBuffer.slice(0, index);
      this.stdoutBuffer = this.stdoutBuffer.slice(index + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      const waiter = this.waiters.shift();
      if (waiter) waiter.resolve(line);
      else this.lines.push(line);
    }
  }

  private readLine(): Promise<string> {
    if (this.lines.length) return Promise.resolve(this.lines.shift()!);
    if (!this.child) return Promise.reject(new WorkerFault('worker 未启动。'));
    return new Promise<string>((resolveLine, rejectLine) => {
      const waiter: LineWaiter = {
        resolve: (line) => {
          clearTimeout(timer);
          resolveLine(line);
        },
        reject: (error) => {
          clearTimeout(timer);
          rejectLine(error);
        },
      };
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        rejectLine(new WorkerFault(`等待输出超时（${Math.round(this.timeoutMs / 1000)} 秒）。`));
      }, this.timeoutMs);
      this.waiters.push(waiter);
    });
  }

  private rejectWaiters(error: unknown): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) waiter.reject(error);
  }

  private async waitClose(proc: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
    if (proc.exitCode !== null || proc.signalCode !== null) return true;
    return new Promise<boolean>((resolveClose) => {
      let settled = false;
      const finish = (closed: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        proc.off('close', onClose);
        resolveClose(closed);
      };
      const onClose = () => finish(true);
      const timer = setTimeout(() => finish(false), timeoutMs);
      proc.once('close', onClose);
    });
  }

  private async stopWorker(): Promise<void> {
    const proc = this.child;
    this.child = null;
    this.active = null;
    this.stdoutBuffer = '';
    this.lines = [];
    this.rejectWaiters(new WorkerFault('worker 正在切换骨架。'));
    if (!proc) return;
    try {
      proc.stdin.end();
    } catch {
      // 已经退出
    }
    let closed = await this.waitClose(proc, this.switchTimeoutMs);
    if (!closed) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // 已经退出
      }
      closed = await this.waitClose(proc, this.killTimeoutMs);
    }
    if (!closed) {
      this.stuck = proc;
      throw new ApiFailure('KIMODO_UNAVAILABLE', 503, '本机 Kimodo worker 未退出，已阻止启动第二个模型。');
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.stopWorker();
    } finally {
      await this.queueTail.catch(() => undefined);
    }
  }

  dispose(): void {
    const proc = this.child ?? this.stuck;
    if (!proc) return;
    try {
      proc.stdin.end();
    } catch {
      // ignore
    }
    try {
      proc.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
}

/** 进程级共享 runner：API 与拆解共用，任何时刻只有一个模型 worker。 */
let sharedRunner: KimodoRunner | null = null;

export function sharedKimodoRunner(): KimodoRunner {
  if (!sharedRunner) sharedRunner = new KimodoWorker();
  return sharedRunner;
}

export function createKimodoRunner(options: KimodoRunnerOptions = {}): KimodoRunner {
  return new KimodoWorker(options);
}
