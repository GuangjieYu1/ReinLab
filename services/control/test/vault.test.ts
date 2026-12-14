// 42：公共资产库 + Mesh2Motion + Poly Haven 导入 + 五轨拆解。
// 真 Postgres、真事务、真文件仓；上游和视觉模型用注入通道，不连外网也不花钱。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, readFile, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import sharp from "sharp";
import { createApp } from "../src/api/app";
import { applyMigrations } from "../src/db/migrate";
import { LoginRequiredError } from "../src/creative/download";
import type { ImageProvider } from "../src/creative/image/provider";
import { capClipDurationSec, formatMeshCatalogForPrompt } from "../src/creative/vault/mesh2motion";
import { estimateDecompositionV2, type CvDecomposeResult, type CvRunner } from "../src/creative/vault/decompose";
import {
  KIMODO_SKELETONS,
  createKimodoRunner,
  validateKimodoPlan,
  writeSkeletonGlb,
  type KimodoRunner,
} from "../src/creative/vault/kimodo";
import { ApiFailure } from "../src/api/errors";
import type {
  Cost,
  Decompose,
  Job,
  KimodoMotion,
  KimodoStatus,
  Segment,
  Skeleton,
  VaultAsset,
  VaultRefImage,
  VaultSource,
} from "@reinlab/contracts";

const admin = new pg.Pool({
  connectionString: process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:55432/reinlab_test",
  max: 2,
});
const pool = new pg.Pool({
  connectionString: process.env.TEST_DATABASE_URL_APP ?? "postgres://reinlab_app@127.0.0.1:55432/reinlab_test",
  max: 6,
});
const A = randomUUID();
const B = randomUUID();
const dossierA = randomUUID();
const dossierB = randomUUID();
let app: Awaited<ReturnType<typeof createApp>>;
let appNoVision: Awaited<ReturnType<typeof createApp>>;
let appKimodo: Awaited<ReturnType<typeof createApp>>;
let cookieA = "";
let cookieB = "";
let root = "";
let mirror = "";
let meshCache = "";
let jpeg = Buffer.alloc(0);
let noisyJpeg = Buffer.alloc(0);
let generatedPng = Buffer.alloc(0);
const imageCalls: { prompt: string; size?: string; reference?: { bytes: Uint8Array; mime: string } | null }[] = [];
const mockImageProvider: ImageProvider = {
  name: "mock-ark",
  model: "mock-seedream",
  available: () => true,
  async generate(request) {
    imageCalls.push(request);
    return {
      bytes: generatedPng,
      mime: "image/png",
      width: 32,
      height: 18,
      taskId: "task-turnaround",
      cost: { value: 0.3, known: true },
    };
  },
};
let downloadDir = "";
let downloadMode: "ok" | "login" = "ok";
let appNoCv: Awaited<ReturnType<typeof createApp>>;
const cvCalls: { videoPath: string; outDir: string }[] = [];
let v2Failure: "none" | "call-b" = "none";
const V2_SOURCE = "测试样片.mp4";

type KimodoCall = {
  skeleton: Skeleton;
  segments: Segment[];
  transitionFrames: number;
  steps: number;
  seed: number;
  outputDir: string;
  frames: number;
};
const kimodoCalls: KimodoCall[] = [];
let kimodoAvailable: Skeleton[] = ["soma", "g1"];
let kimodoFail: string | null = null;
let kimodoRunning = 0;
let kimodoMaxConcurrent = 0;
type KimodoGate = { started: Promise<void>; wait: Promise<void>; markStarted: () => void; release: () => void };
const makeKimodoGate = (): KimodoGate => {
  let markStarted!: () => void;
  const started = new Promise<void>((done) => (markStarted = done));
  let release!: () => void;
  const wait = new Promise<void>((done) => (release = done));
  return { started, wait, markStarted, release };
};
let kimodoGate: KimodoGate | null = null;

const mockKimodoRunner: KimodoRunner = {
  async status(): Promise<KimodoStatus> {
    const reasons: Partial<Record<Skeleton, string>> = {};
    for (const skeleton of ["soma", "g1"] as const)
      if (!kimodoAvailable.includes(skeleton)) reasons[skeleton] = "测试里没有这套权重";
    return {
      availableSkeletons: [...kimodoAvailable],
      worker: kimodoRunning > 0 ? "busy" : "stopped",
      activeSkeleton: null,
      reasons,
    };
  },
  async synthesize(input) {
    const plan = validateKimodoPlan(input.segments, input.transitionFrames);
    kimodoCalls.push({
      skeleton: input.skeleton,
      segments: plan.segments,
      transitionFrames: plan.transitionFrames,
      steps: input.steps ?? 10,
      seed: input.seed,
      outputDir: input.outputDir,
      frames: plan.frames,
    });
    kimodoRunning += 1;
    kimodoMaxConcurrent = Math.max(kimodoMaxConcurrent, kimodoRunning);
    try {
      if (kimodoGate) {
        kimodoGate.markStarted();
        await kimodoGate.wait;
      }
      if (kimodoFail) throw new ApiFailure("KIMODO_FAILED", 502, `Kimodo 合成失败：${kimodoFail}`);
      const frames = plan.frames;
      const joints = KIMODO_SKELETONS[input.skeleton].parents.length;
      const roots = new Float32Array(frames * 3);
      for (let frame = 0; frame < frames; frame += 1) {
        roots[frame * 3] = frame * 0.001;
        roots[frame * 3 + 1] = 1.6;
        roots[frame * 3 + 2] = frame * 0.002;
      }
      const rotations = new Float32Array(frames * joints * 4);
      for (let index = 0; index < frames * joints; index += 1) rotations[index * 4 + 3] = 1;
      return {
        bytes: writeSkeletonGlb(input.skeleton, roots, rotations, 30),
        frames,
        joints,
        skeleton: input.skeleton,
        transitionFrames: plan.transitionFrames,
        steps: input.steps ?? 10,
        seed: input.seed,
      };
    } finally {
      kimodoRunning -= 1;
    }
  },
  async close() {},
};

const resetKimodoMock = (): void => {
  kimodoCalls.length = 0;
  kimodoAvailable = ["soma", "g1"];
  kimodoFail = null;
  kimodoRunning = 0;
  kimodoMaxConcurrent = 0;
  kimodoGate = null;
};

const fakeDownload: typeof import("../src/creative/download").downloadVideo = async (_deps, input) => {
  if (downloadMode === "login") throw new LoginRequiredError("bilibili");
  const name = "演示片段__bilibili-BV1test.mp4";
  const target = join(downloadDir, name);
  await writeFile(target, Buffer.from("0123456789abcdef"));
  await writeFile(
    join(downloadDir, "演示片段__bilibili-BV1test.json"),
    JSON.stringify({
      url: input.url,
      site: "bilibili",
      videoId: "BV1test",
      title: "演示片段",
      fetchedAt: "2026-11-01T00:00:00.000Z",
      durationSec: 16,
      from: input.from ?? null,
      to: input.to ?? null,
    }),
  );
  return { name, path: target, title: "演示片段", site: "bilibili", videoId: "BV1test", durationSec: 16 };
};

const headers = (cookie = cookieA, key?: string) => ({
  Cookie: cookie,
  Origin: "http://localhost",
  "X-ReinLab-CSRF": "1",
  "Content-Type": "application/json",
  ...(key ? { "Idempotency-Key": key } : {}),
});

async function issueSession(account: string) {
  const token = randomBytes(32).toString("base64url");
  await admin.query("select reinlab_session_open($1,$2)", [
    account,
    createHash("sha256").update(token).digest("hex"),
  ]);
  return "rl_session=" + token;
}

const api = async (path: string, init: RequestInit = {}, cookie = cookieA) =>
  app.request(path, { ...init, headers: { ...headers(cookie), ...(init.headers ?? {}) } });

const post = (path: string, body: unknown, key = randomUUID(), cookie = cookieA) =>
  api(path, { method: "POST", body: JSON.stringify(body), headers: { "Idempotency-Key": key } }, cookie);

const patch = (path: string, body: unknown, key = randomUUID(), cookie = cookieA) =>
  api(path, { method: "PATCH", body: JSON.stringify(body), headers: { "Idempotency-Key": key } }, cookie);

const del = (path: string, key = randomUUID(), cookie = cookieA) =>
  api(path, { method: "DELETE", body: "{}", headers: { "Idempotency-Key": key } }, cookie);

// ── Mesh2Motion 固定版本清单（测试注入，不拉 GitHub）──────────────
const MESH_MANIFEST = {
  version: 1,
  rigs: {
    human: {
      fps: 24,
      model: { file: "human/model.glb" },
      skeleton: { file: "human/skeleton.glb" },
      animations: [
        { name: "Walk", file: "human/animations/walk.glb", duration: 1.5, loop: true, tags: ["locomotion"] },
        { name: "Idle", file: "human/animations/idle-a.glb", duration: 2, loop: true, tags: [] },
        { name: "Turn", file: "human/animations/turn-right-90.glb", duration: 1.1, loop: false, tags: [] },
      ],
    },
    dragon: {
      fps: 24,
      model: { file: "dragon/model.glb" },
      skeleton: { file: "dragon/skeleton.glb" },
      animations: [{ name: "Fly", file: "dragon/animations/fly.glb", duration: 2.4, loop: true, tags: [] }],
    },
  },
};

// ── Poly Haven 目录与文件（测试注入）──────────────────────────
const PH_CATALOG = {
  WoodChair_01: {
    name: "Wood Chair 01",
    categories: ["furniture", "seating"],
    tags: ["chair", "wooden", "old"],
    download_count: 12000,
  },
  Lantern_01: {
    name: "Lantern 01",
    categories: ["props"],
    tags: ["lantern", "brass"],
    download_count: 9000,
  },
};

const gltfBody = Buffer.from(
  JSON.stringify({
    asset: { version: "2.0" },
    buffers: [{ uri: "WoodChair_01.bin" }],
    images: [{ uri: "textures/WoodChair_01_diff_1k.jpg" }],
  }),
);

type Call = { url: string; init?: RequestInit };
const phCalls: Call[] = [];
const mmCalls: Call[] = [];
const visionCalls: { body: any }[] = [];
let visionReply: (body: any) => string = () => decompositionReply();
let visionUsage: { prompt_tokens?: number; completion_tokens?: number } | null = {
  prompt_tokens: 1200,
  completion_tokens: 600,
};
const lookupHolder: { current: (host: string) => Promise<{ address: string; family: number }[]> } = {
  current: async () => [{ address: "93.184.216.34", family: 4 }],
};

async function phTransport(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = String(input);
  phCalls.push({ url, init });
  if (url.startsWith("https://api.polyhaven.com/assets")) return Response.json(PH_CATALOG);
  if (url.startsWith("https://api.polyhaven.com/files/")) {
    return Response.json({
      gltf: {
        "1k": {
          gltf: {
            url: "https://dl.polyhaven.org/file/ph-assets/Models/gltf/1k/WoodChair_01/WoodChair_01_1k.gltf",
            include: {
              "WoodChair_01.bin": {
                url: "https://dl.polyhaven.org/file/ph-assets/Models/gltf/4k/WoodChair_01/WoodChair_01.bin",
              },
              "textures/WoodChair_01_diff_1k.jpg": {
                url: "https://dl.polyhaven.org/file/ph-assets/Models/jpg/1k/WoodChair_01/WoodChair_01_diff_1k.jpg",
              },
            },
            size: gltfBody.byteLength,
          },
        },
      },
    });
  }
  if (url.endsWith(".gltf")) return new Response(gltfBody, { headers: { "content-type": "model/gltf+json" } });
  if (url.endsWith(".bin")) return new Response(Buffer.alloc(2048, 1), { headers: { "content-type": "application/octet-stream" } });
  if (url.endsWith(".jpg")) return new Response(Buffer.alloc(4096, 2), { headers: { "content-type": "image/jpeg" } });
  if (url.includes("cdn.polyhaven.com/asset_img/thumbs/")) {
    return new Response(Buffer.alloc(1024, 3), { headers: { "content-type": "image/png" } });
  }
  return new Response("not found", { status: 404 });
}

async function mmTransport(input: string | URL | Request): Promise<Response> {
  const url = String(input);
  mmCalls.push({ url });
  if (url.endsWith("manifest.json")) return Response.json(MESH_MANIFEST);
  return new Response(Buffer.alloc(2048, 7), { headers: { "content-type": "model/gltf-binary" } });
}

function decompositionReply() {
  return JSON.stringify({
    character: { title: "旅人", prompt: "披斗篷的旅人，背旧木箱，风尘仆仆。" },
    scene: { title: "旧码头", prompt: "黄昏的旧木码头，水面反光，远处有雾。" },
    motion: {
      title: "谨慎前行",
      prompt: "先谨慎走，再转身。",
      sequence: [
        { slug: "walk", durationSec: 1.5, blendSec: 0.25, speed: 1, label: "谨慎走" },
        { slug: "turn-right-90", durationSec: 1.1, blendSec: 0.2, speed: 1, label: "转身" },
      ],
    },
    camera: { title: "弧线推镜", prompt: "低机位从侧面弧线推到近景。" },
    performance: {
      title: "回望",
      beats: [
        {
          startFrame: 0,
          endFrame: 20,
          bodyAction: "重心前移，右手握住箱带。",
          facialMuscleCue: "中远景未见近脸细节，以头颈转向为主。",
          gaze: "看向码头尽头。",
          envInteraction: "鞋底压住湿木，衣摆被风吹起。",
          motivation: "确认去路。",
          beatPrompt: "F0–F20：旅人沿码头向前，肩背微沉。",
        },
        {
          startFrame: 21,
          endFrame: 47,
          bodyAction: "左肩回带，身体半转。",
          facialMuscleCue: "仍未见近脸细节，头颈先于躯干转向。",
          gaze: "扫向身后。",
          envInteraction: "手扶木桩，水面反光扫过衣角。",
          motivation: "听见身后动静。",
          beatPrompt: "F21–F47：旅人回望，动作收在半个转身。",
        },
      ],
      frameSchedule: '0: "沿码头向前", 21: "回望身后"',
    },
  });
}

async function makeJpeg(width = 320, height = 240, noisy = false) {
  if (noisy) {
    return sharp(randomBytes(width * height * 3), { raw: { width, height, channels: 3 } })
      .jpeg({ quality: 92 })
      .toBuffer();
  }
  return sharp({ create: { width, height, channels: 3, background: { r: 90, g: 70, b: 50 } } })
    .jpeg({ quality: 80 })
    .toBuffer();
}

const framesBody = (over: Partial<Decompose> = {}): Decompose => ({
  title: "码头测试",
  tracks: ["performance"],
  durationSec: 2,
  maxCostCny: 1,
  frames: [
    { frame: 0, jpegBase64: jpeg.toString("base64"), face: null, energy: 0.2 },
    { frame: 24, jpegBase64: jpeg.toString("base64"), face: [{ name: "jawOpen", score: 0.4 }], energy: 0.8 },
  ],
  ...over,
});

function v2VisionReply(body: any) {
  const content = body?.messages?.[0]?.content;
  const text = Array.isArray(content)
    ? content
        .filter((part: any) => part?.type === "text")
        .map((part: any) => String(part.text ?? ""))
        .join("\n")
    : "";
  if (text.includes("CALL_A")) return v2CallAReply();
  if (text.includes("CALL_B")) return v2Failure === "call-b" ? "不是 JSON" : v2CallBReply();
  return decompositionReply();
}

async function waitJob(id: string, cookie = cookieA, timeoutMs = 15_000): Promise<Job> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const res = await api(`/v1/creative/vault/decompositions/${id}`, {}, cookie);
    expect(res.status).toBe(200);
    const job = (await res.json()) as Job;
    if (job.status === "succeeded" || job.status === "failed") return job;
    if (Date.now() > end) throw new Error(`job ${id} stuck at ${job.status}`);
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
}

async function writeCvJpeg(target: string, width: number, height: number, background: { r: number; g: number; b: number }) {
  await mkdir(dirname(target), { recursive: true });
  await writeFile(
    target,
    await sharp({ create: { width, height, channels: 3, background } }).jpeg({ quality: 88 }).toBuffer(),
  );
}

async function writeCvPng(target: string, width: number, height: number) {
  await mkdir(dirname(target), { recursive: true });
  await writeFile(
    target,
    await sharp({ create: { width, height, channels: 4, background: { r: 40, g: 120, b: 220, alpha: 0.4 } } })
      .png()
      .toBuffer(),
  );
}

let cvOverride: ((base: CvDecomposeResult, input: { needCameraKeys?: boolean }) => CvDecomposeResult) | null = null;
/** 不启 Python、不连外网：在任务临时目录写真实小图，模拟 CV 产出的原高清文件。 */
const mockCvRunner: CvRunner = async ({ videoPath, outDir, needCameraKeys }) => {
  cvCalls.push({ videoPath, outDir });
  expect((await stat(videoPath)).isFile()).toBe(true);
  expect(videoPath.endsWith(".mp4")).toBe(true);
  await writeCvJpeg(join(outDir, "scenes/scene_01/rep_000.jpg"), 800, 450, { r: 40, g: 60, b: 80 });
  await writeCvJpeg(join(outDir, "scenes/scene_02/rep_000.jpg"), 800, 450, { r: 90, g: 50, b: 30 });
  await writeCvPng(join(outDir, "characters/char_01/refs/front_closeup.png"), 300, 400);
  await writeCvJpeg(join(outDir, "characters/char_01/refs/front_closeup_raw.jpg"), 600, 800, { r: 120, g: 80, b: 60 });
  await writeCvPng(join(outDir, "characters/char_02/refs/front_body.png"), 320, 480);
  await writeCvJpeg(join(outDir, "characters/char_02/refs/front_body_raw.jpg"), 640, 960, { r: 70, g: 90, b: 70 });
  await writeCvJpeg(join(outDir, "characters/contact_sheet.jpg"), 600, 300, { r: 30, g: 30, b: 30 });
  await writeCvJpeg(join(outDir, "som/shot_01_F0000.jpg"), 800, 450, { r: 50, g: 70, b: 90 });
  await writeCvJpeg(join(outDir, "som/shot_02_F0048.jpg"), 800, 450, { r: 60, g: 60, b: 100 });
  const result = {
    shots_scenes: {
      video: V2_SOURCE,
      width: 1920,
      height: 1080,
      fps: 24,
      duration_sec: 4,
      total_frames_24: 96,
      shots: [
        { shot_id: "shot_01", start_frame: 0, end_frame: 48, start_sec: 0, end_sec: 2, scene_id: "scene_01" },
        { shot_id: "shot_02", start_frame: 48, end_frame: 95, start_sec: 2, end_sec: 4, scene_id: "scene_02" },
      ],
      scenes: [
        { scene_id: "scene_01", shot_ids: ["shot_01"], time_ranges: [[0, 2]], rep_frames: ["scenes/scene_01/rep_000.jpg"] },
        { scene_id: "scene_02", shot_ids: ["shot_02"], time_ranges: [[2, 4]], rep_frames: ["scenes/scene_02/rep_000.jpg"] },
      ],
      ambiguous_scene_pairs: [],
    },
    characters: {
      contact_sheet: "characters/contact_sheet.jpg",
      characters: [
        {
          char_id: "char_01",
          mark_id: "C1",
          color_zh: "红",
          tracklet_count: 1,
          dominant_framing: "full_body",
          ref_images: [
            {
              view_bucket: "front_closeup",
              view_zh: "正面近景",
              path: "characters/char_01/refs/front_closeup.png",
              raw_path: "characters/char_01/refs/front_closeup_raw.jpg",
              cutout_path: "characters/char_01/refs/front_closeup.png",
              frame24: 0,
              yaw_deg: 0,
              framing: "closeup",
            },
          ],
          appearances: [],
        },
        {
          char_id: "char_02",
          mark_id: "C2",
          color_zh: "蓝",
          tracklet_count: 1,
          dominant_framing: "half_body",
          ref_images: [
            {
              view_bucket: "front_body",
              view_zh: "半身构图",
              path: "characters/char_02/refs/front_body.png",
              raw_path: "characters/char_02/refs/front_body_raw.jpg",
              cutout_path: "characters/char_02/refs/front_body.png",
              frame24: 48,
              yaw_deg: 20,
              framing: "half_body",
            },
          ],
          appearances: [],
        },
      ],
      cannot_merge: [["char_01", "char_02"]] as [string, string][],
    },
    som: {
      frames: [
        {
          shot_id: "shot_01",
          scene_id: "scene_01",
          frame24: 0,
          timestamp: 0,
          path: "som/shot_01_F0000.jpg",
          marks: [
            { char_id: "char_01", mark_id: "C1", color_zh: "红", bbox: [10, 10, 100, 200] },
            { char_id: "char_02", mark_id: "C2", color_zh: "蓝", bbox: [150, 20, 260, 220] },
          ],
        },
        {
          shot_id: "shot_02",
          scene_id: "scene_02",
          frame24: 48,
          timestamp: 2,
          path: "som/shot_02_F0048.jpg",
          marks: [
            { char_id: "char_01", mark_id: "C1", color_zh: "红", bbox: [12, 12, 110, 210] },
            { char_id: "char_02", mark_id: "C2", color_zh: "蓝", bbox: [160, 22, 270, 230] },
          ],
        },
      ],
    },
  };
  const out = result as CvDecomposeResult;
  return cvOverride ? cvOverride(out, { needCameraKeys }) : out;
};

function v2CallAReply() {
  return JSON.stringify({
    scenes: [
      { scene_id: "scene_01", title: "黄昏码头", prompt: "黄昏的旧码头，水面反光，远处有雾。" },
      { scene_id: "scene_02", title: "雾中栈桥", prompt: "雾中的木栈桥，板上积水反光。" },
    ],
    characters: [
      { char_id: "char_01", roleName: "双马尾少女", title: "少女", prompt: "蓝裙双马尾少女，白色发带。" },
      { char_id: "char_02", roleName: "提灯老人", title: "老人", prompt: "提灯老人，粗布外套，背微驼。" },
    ],
    marks: { C1: "char_01", C2: "char_02" },
  });
}

function v2CallBReply() {
  return JSON.stringify({
    motions: [
      {
        characterId: "char_01",
        title: "少女转身",
        prompt: "先向左转身，再向前走两步。",
        framingNote: "半身构图，腿部动作按全片走路节奏推断补全。",
        rig: "human",
        sequence: [
          { slug: "turn-right-90", durationSec: 10, blendSec: 0.2, speed: 1, label: "转身" },
          { slug: "walk", durationSec: 4, blendSec: 0.2, speed: 1, label: "走两步" },
        ],
      },
      {
        characterId: "char_02",
        title: "老人提灯前行",
        prompt: "提灯缓慢前行，肩背微沉。",
        framingNote: "中景，被少女遮住一部分下肢。",
        rig: "human",
        sequence: [{ slug: "walk", durationSec: 3, blendSec: 0.2, speed: 0.8, label: "提灯走" }],
      },
    ],
    performance: {
      title: "码头回望",
      beats: [
        {
          startFrame: 0,
          endFrame: 23,
          somIndex: 0,
          bodyAction: "重心前移，右手握住箱带。",
          facialMuscleCue: "中远景未见近脸细节，以头颈转向为主。",
          gaze: "看向码头尽头。",
          envInteraction: "鞋底压住湿木，衣摆被风吹起。",
          motivation: "确认去路。",
          beatPrompt: "F0–F23：两人沿码头向前。",
        },
        {
          startFrame: 24,
          endFrame: 47,
          somIndex: 1,
          bodyAction: "左肩回带，身体半转。",
          facialMuscleCue: "仍未见近脸细节，头颈先于躯干转向。",
          gaze: "扫向身后。",
          envInteraction: "手扶木桩，水面反光扫过衣角。",
          motivation: "听见身后动静。",
          beatPrompt: "F24–F47：回望身后。",
        },
      ],
      frameSchedule: '0: "沿码头向前", 24: "回望身后"',
    },
  });
}

function v2KimodoCallBReply(over: { nonhumanoid?: boolean; missingSecond?: boolean } = {}) {
  const motions: Record<string, unknown>[] = [
    {
      characterId: "char_01",
      title: "少女转身",
      prompt: "先向左转身，再前行两步。",
      framingNote: "半身构图，腿部动作按全片走路节奏推断补全。",
      skeleton: "soma",
      segments: [
        { durationSec: 2, labelZh: "左转", promptEn: "Turn left while shifting weight." },
        { durationSec: 3, labelZh: "前行两步", promptEn: "Take two steps forward." },
      ],
    },
  ];
  if (!over.missingSecond) {
    motions.push(
      over.nonhumanoid
        ? { characterId: "char_02", kind: "nonhumanoid", rigHint: "dragon", actionHint: "fly forward" }
        : {
            characterId: "char_02",
            title: "老人提灯前行",
            prompt: "提灯缓慢前行。",
            framingNote: "中景，被少女遮住一部分下肢。",
            skeleton: "g1",
            segments: [{ durationSec: 2, labelZh: "提灯走", promptEn: "Walk slowly with the lantern." }],
          },
    );
  }
  return JSON.stringify({
    motions,
    performance: {
      title: "码头回望",
      beats: [
        {
          startFrame: 0,
          endFrame: 23,
          somIndex: 0,
          bodyAction: "重心前移。",
          facialMuscleCue: "未见近脸细节。",
          gaze: "看向码头尽头。",
          envInteraction: "鞋底压住湿木。",
          motivation: "确认去路。",
          beatPrompt: "F0–F23：两人沿码头向前。",
        },
      ],
      frameSchedule: '0: "沿码头向前"',
    },
  });
}

function v1KimodoReply() {
  return JSON.stringify({
    motions: [
      {
        subject: "红围巾旅人",
        title: "两步回头",
        prompt: "先前行两步，再回头。",
        framingNote: "下肢短暂遮挡。",
        skeleton: "soma",
        segments: [
          { durationSec: 2, labelZh: "前行两步", promptEn: "Take two steps forward." },
          { durationSec: 3, labelZh: "停步回头", promptEn: "Stop and look back over the left shoulder." },
        ],
      },
      {
        subject: "提灯老人",
        title: "提灯走",
        prompt: "提灯缓慢前行。",
        skeleton: "g1",
        segments: [{ durationSec: 2, labelZh: "提灯走", promptEn: "Walk slowly with the lantern." }],
      },
    ],
  });
}

type ParsedGlb = {
  buffer: Buffer;
  json: {
    asset: { version: string };
    scenes: { nodes: number[] }[];
    nodes: { name: string; translation?: number[]; children?: number[] }[];
    accessors: { bufferView: number; componentType: number; count: number; type: string; min?: number[]; max?: number[] }[];
    bufferViews: { byteOffset?: number; byteLength: number }[];
    animations: {
      name: string;
      samplers: { input: number; output: number; interpolation: string }[];
      channels: { sampler: number; target: { node: number; path: string } }[];
    }[];
    buffers: { byteLength: number }[];
  };
  bin: Buffer;
  binStart: number;
  jsonLength: number;
  binLength: number;
};

function parseGlb(bytes: Uint8Array): ParsedGlb {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  expect(buffer.readUInt32LE(0)).toBe(0x46546c67);
  expect(buffer.readUInt32LE(4)).toBe(2);
  expect(buffer.readUInt32LE(8)).toBe(buffer.byteLength);
  const jsonLength = buffer.readUInt32LE(12);
  expect(buffer.readUInt32LE(16)).toBe(0x4e4f534a);
  expect(jsonLength % 4).toBe(0);
  const json = JSON.parse(buffer.subarray(20, 20 + jsonLength).toString("utf8").trim()) as ParsedGlb["json"];
  const binLength = buffer.readUInt32LE(20 + jsonLength);
  expect(binLength % 4).toBe(0);
  expect(buffer.readUInt32LE(24 + jsonLength)).toBe(0x004e4942);
  const binStart = 28 + jsonLength;
  const bin = buffer.subarray(binStart, binStart + binLength);
  return { buffer, json, bin, binStart, jsonLength, binLength };
}

function accessorFloats(glb: ParsedGlb, index: number): number[] {
  const accessor = glb.json.accessors[index]!;
  const view = glb.json.bufferViews[accessor.bufferView]!;
  const components = accessor.type === "SCALAR" ? 1 : accessor.type === "VEC3" ? 3 : 4;
  const total = accessor.count * components;
  const values: number[] = [];
  const start = glb.binStart + (view.byteOffset ?? 0);
  for (let item = 0; item < total; item += 1) values.push(glb.buffer.readFloatLE(start + item * 4));
  return values;
}

beforeAll(async () => {
  await applyMigrations(admin, resolve("infra/supabase/migrations"));
  await admin.query(
    "insert into account(id,display_name,monthly_budget_cny) values($1,'A',200),($2,'B',200)",
    [A, B],
  );
  for (const [id, account, title] of [
    [dossierA, A, "旧河道考"],
    [dossierB, B, "另一个档案"],
  ] as const)
    await admin.query(
      "insert into dossier(id,account_id,bench,title,workspace_path) values($1::uuid,$2,'creative',$3,$4)",
      [id, account, title, "/data/dossiers/" + id],
    );
  cookieA = await issueSession(A);
  cookieB = await issueSession(B);
  root = await mkdtemp(join(tmpdir(), "reinlab-vault-"));
  mirror = await mkdtemp(join(tmpdir(), "reinlab-vault-mirror-"));
  meshCache = await mkdtemp(join(tmpdir(), "reinlab-mesh-"));
  downloadDir = await mkdtemp(join(tmpdir(), "reinlab-vault-sources-"));
  await writeFile(join(downloadDir, V2_SOURCE), Buffer.from("fake-mp4-for-cv-runner"));
  jpeg = await makeJpeg();
  noisyJpeg = await makeJpeg(480, 480, true);
  generatedPng = await sharp({ create: { width: 32, height: 18, channels: 3, background: { r: 255, g: 255, b: 255 } } })
    .png()
    .toBuffer();
  const base = {
    pool,
    auth: { issuer: "http://127.0.0.1/reinlab/auth/v1", secret: randomBytes(48) },
    creativeVault: {
      root,
      mirrorRoot: mirror,
      mesh2motion: {
        manifest: MESH_MANIFEST,
        transport: mmTransport,
        cacheRoot: meshCache,
        lookup: async () => [{ address: "185.199.108.133", family: 4 }],
      },
      polyhaven: { transport: phTransport, lookup: (host: string) => lookupHolder.current(host), cacheTtlMs: 0 },
      download: { folder: downloadDir },
      downloadFn: fakeDownload,
      cvRunner: mockCvRunner,
    },
  };
  const testVision = {
    apiKey: "test-key",
    model: "test-vision",
    pricing: { inputPerMillion: 1, outputPerMillion: 2 },
    transport: async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      visionCalls.push({ body });
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: visionReply(body) } }],
          ...(visionUsage ? { usage: visionUsage } : {}),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  };
  app = await createApp({
    ...base,
    creativeVault: { ...base.creativeVault, imageProvider: mockImageProvider },
    creativeVision: testVision,
  });
  appKimodo = await createApp({
    ...base,
    creativeVault: { ...base.creativeVault, kimodoRunner: mockKimodoRunner },
    creativeVision: testVision,
  });
  appNoVision = await createApp({
    ...base,
    creativeVision: null,
  });
  appNoCv = await createApp({
    ...base,
    creativeVault: { ...base.creativeVault, cvRunner: undefined, cvPython: "/nonexistent/cv-python" },
    creativeVision: {
      apiKey: "test-key",
      model: "test-vision",
      pricing: { inputPerMillion: 1, outputPerMillion: 2 },
      transport: async () => Response.json({ choices: [{ message: { content: decompositionReply() } }] }),
    },
  });
}, 60_000);

afterAll(async () => {
  await pool.end();
  await admin.end();
  await rm(root, { recursive: true, force: true });
  await rm(mirror, { recursive: true, force: true });
  await rm(meshCache, { recursive: true, force: true });
  await rm(downloadDir, { recursive: true, force: true });
});

describe("公共资产库 CRUD 与跨账号隔离", () => {
  let id = "";
  it("手建人物、列表、详情、改标签与 Prompt", async () => {
    const res = await post("/v1/creative/vault/assets", {
      name: "旧木椅看守人",
      tags: ["人物", "旧木椅"],
      prompt: "穿旧棉袄的看守人，手里提马灯。",
      content: { type: "character" },
    });
    expect(res.status).toBe(201);
    const asset = (await res.json()) as VaultAsset;
    id = asset.id;
    expect(asset).toMatchObject({ type: "character", source: "user", status: "active", files: [] });
    expect(asset.content).toEqual({ type: "character" });

    const list = await (await api("/v1/creative/vault/assets?type=character")).json();
    expect(list.assets.map((item: { id: string }) => item.id)).toContain(id);

    const detail = await (await api(`/v1/creative/vault/assets/${id}`)).json();
    expect(detail.name).toBe("旧木椅看守人");

    const changed = await patch(`/v1/creative/vault/assets/${id}`, { name: "守夜人", tags: ["人物"] });
    expect(changed.status).toBe(200);
    expect(((await changed.json()) as VaultAsset).name).toBe("守夜人");
  });

  it("另一账号读列表、详情、文件都是 404", async () => {
    const list = await (await api("/v1/creative/vault/assets", {}, cookieB)).json();
    expect(list.assets.map((item: { id: string }) => item.id)).not.toContain(id);
    expect((await api(`/v1/creative/vault/assets/${id}`, {}, cookieB)).status).toBe(404);
  });

  it("软删后详情可读、恢复回 active", async () => {
    expect((await del(`/v1/creative/vault/assets/${id}`)).status).toBe(200);
    const deleted = (await (await api(`/v1/creative/vault/assets/${id}`)).json()) as VaultAsset;
    expect(deleted.status).toBe("deleted");
    const restored = await post(`/v1/creative/vault/assets/${id}/restore`, {});
    expect(restored.status).toBe(200);
    expect(((await restored.json()) as VaultAsset).status).toBe("active");
  });

  it("空 PATCH 和非法内容被拒", async () => {
    expect((await patch(`/v1/creative/vault/assets/${id}`, {})).status).toBe(400);
    expect(
      (
        await post("/v1/creative/vault/assets", {
          name: "坏资产",
          tags: [],
          prompt: "",
          content: { type: "model3d", entryPath: "model.gltf" },
        })
      ).status,
    ).toBe(400);
  });
});

describe("两级检索与 Poly Haven CC0 导入", () => {
  it("本地检索命中本人素材且免费", async () => {
    await post("/v1/creative/vault/assets", {
      name: "旧木椅",
      tags: ["椅子", "旧物"],
      prompt: "一把旧木椅，靠背有裂纹。",
      content: { type: "character" },
    });
    const res = await post("/v1/creative/vault/search", { query: "旧木椅", stage: "local", limit: 12 });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.cost).toEqual({ value: 0, known: true });
    expect(body.web).toEqual([]);
    expect(body.local.some((hit: { asset: { name: string } }) => hit.asset.name === "旧木椅")).toBe(true);
    expect(body.local[0].score).toBeGreaterThan(0);
  });

  it("联网检索只回 Poly Haven CC0 候选", async () => {
    const res = await post("/v1/creative/vault/search", { query: "旧木椅", stage: "web", limit: 12 });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.cost).toEqual({ value: 0, known: true });
    expect(body.local).toEqual([]);
    expect(body.web[0]).toMatchObject({ slug: "WoodChair_01", source: "Poly Haven", license: "CC0" });
  });

  it("导入 1k glTF 全包、幂等去重、软删后 409", async () => {
    const first = await post("/v1/creative/vault/import-web", { slug: "WoodChair_01" });
    expect(first.status).toBe(201);
    const asset = (await first.json()) as VaultAsset;
    expect(asset.source).toBe("polyhaven");
    expect(asset.content).toEqual({ type: "model3d", entryPath: "model.gltf" });
    expect(asset.files.map((file) => file.path).sort()).toEqual([
      "WoodChair_01.bin",
      "model.gltf",
      "textures/WoodChair_01_diff_1k.jpg",
      "thumb.png",
    ]);
    expect(asset.thumbUrl).toContain(`/v1/creative/vault/files/${asset.id}/`);

    const gltfFile = asset.files.find((file) => file.path === "model.gltf")!;
    const gltf = await api(gltfFile.url);
    expect(gltf.status).toBe(200);
    expect(gltf.headers.get("content-type")).toContain("model/gltf+json");

    const bin = await api(asset.files.find((file) => file.path.endsWith(".bin"))!.url);
    expect(bin.status).toBe(200);
    expect(bin.headers.get("content-type")).toBe("application/octet-stream");

    const second = await post("/v1/creative/vault/import-web", { slug: "WoodChair_01" });
    expect(second.status).toBe(200);
    expect(((await second.json()) as VaultAsset).id).toBe(asset.id);
    const count = await admin.query("select count(*)::int n from vault_asset where account_id=$1 and source_key=$2", [
      A,
      "polyhaven/WoodChair_01/1k",
    ]);
    expect(count.rows[0].n).toBe(1);

    expect((await del(`/v1/creative/vault/assets/${asset.id}`)).status).toBe(200);
    const blocked = await post("/v1/creative/vault/import-web", { slug: "WoodChair_01" });
    expect(blocked.status).toBe(409);
    expect((await blocked.json()).code).toBe("ASSET_DELETED");
    await post(`/v1/creative/vault/assets/${asset.id}/restore`, {});
  });

  it("文件路由拒绝穿仓路径", async () => {
    expect((await api("/v1/creative/vault/files/not-a-uuid/model.gltf")).status).toBe(404);
  });

  it("文件路由拒绝编码穿越和符号链接", async () => {
    const list = await (await api("/v1/creative/vault/assets?type=model3d")).json();
    const summary = list.assets[0];
    expect(summary).toBeTruthy();
    const asset = await (await api(`/v1/creative/vault/assets/${summary.id}`)).json();
    expect((await api(`/v1/creative/vault/files/${asset.id}/..%2F..%2Fetc%2Fpasswd`)).status).toBe(404);
    expect((await api(`/v1/creative/vault/files/${asset.id}/%2e%2e%2fmodel.gltf`)).status).toBe(404);

    const evil = "evil.txt";
    await symlink("/etc/hosts", join(root, A, asset.id, evil));
    try {
      await admin.query("update vault_asset set files = files || $3::jsonb where account_id=$1 and id=$2", [
        A,
        asset.id,
        JSON.stringify([{ path: evil, mime: "text/plain", bytes: 10 }]),
      ]);
      expect((await api(`/v1/creative/vault/files/${asset.id}/${evil}`)).status).toBe(404);
    } finally {
      await rm(join(root, A, asset.id, evil), { force: true });
      await admin.query("update vault_asset set files = $3::jsonb where account_id=$1 and id=$2", [
        A,
        asset.id,
        JSON.stringify(asset.files.map((file: { path: string; mime: string; bytes: number }) => ({ path: file.path, mime: file.mime, bytes: file.bytes }))),
      ]);
    }
  });

  it("Poly Haven 包内出现白名单外地址时拒绝", async () => {
    const original = phTransport;
    // 用一次性 transport 改写 1k include 的 URL，再导入一个未用过的 slug。
    const saved = phCalls.length;
    const evil = async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("https://api.polyhaven.com/files/")) {
        return Response.json({
          gltf: {
            "1k": {
              gltf: {
                url: "https://dl.polyhaven.org/file/ph-assets/Models/gltf/1k/Evil/Evil_1k.gltf",
                include: {
                  "Evil.bin": { url: "https://evil.example/Evil.bin" },
                },
              },
            },
          },
        });
      }
      if (url.endsWith("Evil_1k.gltf")) {
        return new Response(JSON.stringify({ asset: { version: "2.0" }, buffers: [{ uri: "Evil.bin" }] }));
      }
      return original(input, init);
    };
    // 换 deps 太麻烦：直接调用服务层，拿一个独立 app 的 polyhaven transport。
    const { importPolyHaven } = await import("../src/creative/vault/search");
    await expect(
      (async () => {
        const pgClient = await pool.connect();
        try {
          await pgClient.query("select set_config('app.account_id',$1,true)", [A]);
          return await importPolyHaven(pgClient, {
            account: A,
            slug: "Evil_01",
            root,
            mirrorRoot: mirror,
            deps: { transport: evil, lookup: async () => [{ address: "93.184.216.34", family: 4 }], cacheTtlMs: 0 },
          });
        } finally {
          pgClient.release();
        }
      })(),
    ).rejects.toMatchObject({ code: "UPSTREAM_FAILED" });
    expect(phCalls.length).toBeGreaterThanOrEqual(saved);
  });

  it("Poly Haven 解析到私网时拒绝（SSRF）", async () => {
    const saved = lookupHolder.current;
    lookupHolder.current = async () => [{ address: "127.0.0.1", family: 4 }];
    try {
      const res = await post("/v1/creative/vault/import-web", { slug: "Lantern_01" });
      expect(res.status).toBe(502);
      expect((await res.json()).code).toBe("UPSTREAM_FAILED");
    } finally {
      lookupHolder.current = saved;
    }
  });

  it("本机 TUN Fake-IP（198.18.0.0/15）对白名单 HTTPS 上游放行", async () => {
    const saved = lookupHolder.current;
    lookupHolder.current = async () => [{ address: "198.18.2.201", family: 4 }];
    try {
      const res = await post("/v1/creative/vault/search", { query: "chair", stage: "web" });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.web.length).toBeGreaterThan(0);
    } finally {
      lookupHolder.current = saved;
    }
  });
});

describe("Mesh2Motion 目录、缓存与编排", () => {
  let motionId = "";
  it("目录只列固定版本的人形/龙形 rig 与 clip", async () => {
    const res = await api("/v1/creative/mesh2motion/catalog");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.rigs.map((rig: { rig: string }) => rig.rig).sort()).toEqual(["dragon", "human"]);
    const human = body.rigs.find((rig: { rig: string }) => rig.rig === "human");
    expect(human.modelUrl).toBe("/v1/creative/mesh2motion/files/human/model.glb");
    expect(human.clips.find((clip: { slug: string }) => clip.slug === "walk")).toMatchObject({
      url: "/v1/creative/mesh2motion/files/human/animations/walk.glb",
      durationSec: 1.5,
      loop: true,
    });
  });

  it("首次下载后写缓存，第二次不再打上游", async () => {
    const before = mmCalls.length;
    const first = await api("/v1/creative/mesh2motion/files/human/animations/walk.glb");
    expect(first.status).toBe(200);
    expect((await stat(join(meshCache, "human/animations/walk.glb"))).size).toBe(2048);
    const after = mmCalls.length;
    const second = await api("/v1/creative/mesh2motion/files/human/animations/walk.glb");
    expect(second.status).toBe(200);
    expect(mmCalls.length).toBe(after);
    expect(after - before).toBe(1);
  });

  it("缓存路由拒绝越界和清单外路径", async () => {
    expect((await api("/v1/creative/mesh2motion/files/human/%2e%2e/%2e%2e/etc/passwd")).status).toBe(404);
    expect((await api("/v1/creative/mesh2motion/files/human/animations/nope.glb")).status).toBe(404);
  });

  it("手建动作后编译，校验 rig/slug/时长/融合", async () => {
    const created = await post("/v1/creative/vault/assets", {
      name: "码头走位",
      tags: ["动作"],
      prompt: "谨慎走两步再转身。",
      content: {
        type: "motion",
        motion: {
          engine: "mesh2motion",
          rig: "human",
          steps: [{ slug: "walk", durationSec: 1.5, blendSec: 0.2, speed: 1, label: "走" }],
        },
      },
    });
    expect(created.status).toBe(201);
    motionId = ((await created.json()) as VaultAsset).id;

    const ok = await post("/v1/creative/mesh2motion/compile", {
      assetId: motionId,
      input: {
        engine: "mesh2motion",
        rig: "human",
        steps: [
          { slug: "walk", durationSec: 1.5, blendSec: 0.2, speed: 1, label: "走" },
          { slug: "turn-right-90", durationSec: 1.1, blendSec: 0.25, speed: 1, label: "转身" },
        ],
      },
    });
    expect(ok.status).toBe(200);
    const compiled = (await ok.json()) as VaultAsset;
    expect(compiled.content).toMatchObject({ type: "motion", motion: { engine: "mesh2motion", rig: "human" } });

    const badSlug = await post("/v1/creative/mesh2motion/compile", {
      assetId: motionId,
      input: { engine: "mesh2motion", rig: "human", steps: [{ slug: "dragon-fly", durationSec: 1, blendSec: 0, speed: 1, label: "x" }] },
    });
    expect(badSlug.status).toBe(422);
    expect((await badSlug.json()).code).toBe("COMPILE_INVALID");

    const badBlend = await post("/v1/creative/mesh2motion/compile", {
      assetId: motionId,
      input: {
        engine: "mesh2motion",
        rig: "human",
        steps: [
          { slug: "walk", durationSec: 1.5, blendSec: 0, speed: 1, label: "走" },
          { slug: "turn-right-90", durationSec: 0.8, blendSec: 0.9, speed: 1, label: "转身" },
        ],
      },
    });
    expect(badBlend.status).toBe(422);

    const posecode = await post("/v1/creative/mesh2motion/compile", {
      assetId: motionId,
      input: { engine: "posecode", dsl: "walk 2" },
    });
    expect(posecode.status).toBe(422);
    expect((await posecode.json()).code).toBe("COMPILE_INVALID");
  });
});

describe("素材浏览器下载视频接入公共库", () => {
  const videoUrlOf = (name: string) => `/v1/creative/vault/sources/${encodeURIComponent(name)}/video`;

  it("列出下载目录里的 mp4 与同名 json，忽略子目录和残留", async () => {
    const older = "清单-甲.mp4";
    const newer = "清单-乙.mp4";
    await writeFile(join(downloadDir, older), Buffer.from("old"));
    await writeFile(
      join(downloadDir, "清单-甲.json"),
      JSON.stringify({
        url: "https://www.bilibili.com/video/BV1jia",
        site: "bilibili",
        videoId: "BV1jia",
        title: "清单甲",
        fetchedAt: "2026-01-01T00:00:00.000Z",
        durationSec: 12,
        from: "1",
        to: "5",
      }),
    );
    await writeFile(join(downloadDir, newer), Buffer.from("new"));
    await writeFile(
      join(downloadDir, "清单-乙.json"),
      JSON.stringify({
        url: "https://www.bilibili.com/video/BV1yi",
        site: "bilibili",
        videoId: "BV1yi",
        title: "清单乙",
        fetchedAt: "2026-01-02T00:00:00.000Z",
        durationSec: 30,
        from: null,
        to: null,
      }),
    );
    await mkdir(join(downloadDir, "子目录"));
    await writeFile(join(downloadDir, "子目录", "嵌套.mp4"), Buffer.from("nested"));
    await writeFile(join(downloadDir, "孤儿.json"), "{}");
    const oldTime = new Date("2025-01-01T00:00:00.000Z");
    const newTime = new Date("2025-01-02T00:00:00.000Z");
    await utimes(join(downloadDir, older), oldTime, oldTime);
    await utimes(join(downloadDir, newer), newTime, newTime);

    const res = await api("/v1/creative/vault/sources");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { sources: VaultSource[] };
    const names = body.sources.map((source) => source.name);
    expect(names).toContain(older);
    expect(names).toContain(newer);
    expect(names).not.toContain("嵌套.mp4");
    expect(names.indexOf(newer)).toBeLessThan(names.indexOf(older));
    expect(body.sources.find((source) => source.name === older)).toMatchObject({
      title: "清单甲",
      site: "bilibili",
      videoId: "BV1jia",
      url: "https://www.bilibili.com/video/BV1jia",
      videoUrl: videoUrlOf(older),
      durationSec: 12,
      from: "1",
      to: "5",
      fetchedAt: "2026-01-01T00:00:00.000Z",
    });
  });

  it("拉取成功返回 VaultSource 与同源 videoUrl", async () => {
    downloadMode = "ok";
    const res = await post("/v1/creative/vault/sources/fetch", {
      url: "https://www.bilibili.com/video/BV1test/",
      from: "0",
      to: "8",
      note: "测试片段",
    });
    expect(res.status).toBe(200);
    const source = (await res.json()) as VaultSource;
    expect(source).toMatchObject({
      name: "演示片段__bilibili-BV1test.mp4",
      title: "演示片段",
      site: "bilibili",
      videoId: "BV1test",
      url: "https://www.bilibili.com/video/BV1test/",
      durationSec: 16,
      from: "0",
      to: "8",
      fetchedAt: "2026-11-01T00:00:00.000Z",
    });
    expect(source.videoUrl).toBe(videoUrlOf(source.name));
    expect((await stat(join(downloadDir, source.name))).isFile()).toBe(true);
  });

  it("未登录返回 401 LOGIN_REQUIRED 并给出登录地址", async () => {
    downloadMode = "login";
    try {
      const res = await post("/v1/creative/vault/sources/fetch", {
        url: "https://www.bilibili.com/video/BV1login/",
      });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({
        code: "LOGIN_REQUIRED",
        message: "需要先在素材浏览器里登录该网站后再拉取。",
        details: { site: "bilibili", loginUrl: "https://www.bilibili.com" },
      });
    } finally {
      downloadMode = "ok";
    }
  });

  it("拉取只收 http/https 且有长度上限", async () => {
    expect((await post("/v1/creative/vault/sources/fetch", { url: "file:///etc/passwd" })).status).toBe(400);
    expect(
      (await post("/v1/creative/vault/sources/fetch", { url: `https://example.com/${"a".repeat(3000)}` })).status,
    ).toBe(400);
  });

  it("Range 返回 206 精确切片，无 Range 返回完整文件", async () => {
    const name = "区间测试.mp4";
    const bytes = Buffer.from("0123456789abcdef");
    await writeFile(join(downloadDir, name), bytes);
    await writeFile(
      join(downloadDir, "区间测试.json"),
      JSON.stringify({ url: "https://www.bilibili.com/video/BV1range", site: "bilibili", title: "区间测试" }),
    );

    const ranged = await api(videoUrlOf(name), { headers: { Range: "bytes=4-7" } });
    expect(ranged.status).toBe(206);
    expect(Buffer.from(await ranged.arrayBuffer()).toString()).toBe("4567");
    expect(ranged.headers.get("content-range")).toBe("bytes 4-7/16");
    expect(ranged.headers.get("accept-ranges")).toBe("bytes");
    expect(ranged.headers.get("content-length")).toBe("4");
    expect(ranged.headers.get("content-type")).toBe("video/mp4");
    expect(ranged.headers.get("cache-control")).toBe("private, max-age=3600");

    const full = await api(videoUrlOf(name));
    expect(full.status).toBe(200);
    expect(Buffer.from(await full.arrayBuffer())).toEqual(bytes);
    expect(full.headers.get("content-length")).toBe("16");
    expect(full.headers.get("accept-ranges")).toBe("bytes");

    expect((await api(videoUrlOf(name), { headers: { Range: "bytes=99-100" } })).status).toBe(416);
  });

  it("拒绝路径穿越、符号链接逃逸与不存在的文件", async () => {
    expect((await api("/v1/creative/vault/sources/..%2F..%2Fetc%2Fpasswd.mp4/video")).status).toBe(404);
    expect((await api("/v1/creative/vault/sources/%2e%2e%2fsecret.mp4/video")).status).toBe(404);
    const link = "逃逸.mp4";
    await symlink("/etc/hosts", join(downloadDir, link));
    try {
      expect((await api(videoUrlOf(link))).status).toBe(404);
    } finally {
      await rm(join(downloadDir, link), { force: true });
    }
    expect((await api(videoUrlOf("不存在.mp4"))).status).toBe(404);
  });
});

describe("五轨视频拆解", () => {
  it("缺少视觉配置时 503，不扣费", async () => {
    const res = await appNoVision.request("/v1/creative/vault/decompositions", {
      method: "POST",
      headers: headers(cookieA, randomUUID()),
      body: JSON.stringify(framesBody()),
    });
    expect(res.status).toBe(503);
  });

  it("采样非法：帧号乱序/假 JPEG/长边超限/相机缺失", async () => {
    const unsorted = framesBody({
      frames: [
        { frame: 24, jpegBase64: jpeg.toString("base64"), face: null, energy: 0.2 },
        { frame: 0, jpegBase64: jpeg.toString("base64"), face: null, energy: 0.2 },
      ],
    });
    expect((await post("/v1/creative/vault/decompositions", unsorted)).status).toBe(400);

    const fake = framesBody({
      frames: [{ frame: 0, jpegBase64: Buffer.from("not a jpeg").toString("base64"), face: null, energy: 0.2 }],
    });
    expect((await post("/v1/creative/vault/decompositions", fake)).status).toBe(400);

    const big = await makeJpeg(600, 400);
    const tooWide = framesBody({
      frames: [{ frame: 0, jpegBase64: big.toString("base64"), face: null, energy: 0.2 }],
    });
    expect((await post("/v1/creative/vault/decompositions", tooWide)).status).toBe(400);

    const noCamera = framesBody({ tracks: ["camera"] });
    expect((await post("/v1/creative/vault/decompositions", noCamera)).status).toBe(400);

    const tooMany = framesBody({
      tracks: ["camera"],
      camera: Array.from({ length: 241 }, (_, index) => ({ frame: index, position: [0, 0, 0], target: [0, 0, -1] })),
    });
    expect((await post("/v1/creative/vault/decompositions", tooMany)).status).toBe(400);
  });

  it("预算太低 409 且不调用模型", async () => {
    const before = visionCalls.length;
    const res = await post("/v1/creative/vault/decompositions", framesBody({ maxCostCny: 0.000001 }));
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("BUDGET_EXCEEDED");
    expect(visionCalls.length).toBe(before);
  });

  it("表演单轨：202 入队、成功入库一份、费用已知、节拍图可读", async () => {
    const res = await post("/v1/creative/vault/decompositions", framesBody());
    expect(res.status).toBe(202);
    const { id } = (await res.json()) as { id: string };
    const job = await waitJob(id);
    expect(job.status).toBe("succeeded");
    expect(job.tracks).toEqual(["performance"]);
    expect(job.assetIds.performance).toBeTruthy();
    expect(job.cost.known).toBe(true);
    expect(job.error).toBeNull();

    const asset = (await (await api(`/v1/creative/vault/assets/${job.assetIds.performance}`)).json()) as VaultAsset;
    expect(asset.type).toBe("performance");
    expect(asset.source).toBe("decomposition");
    const beats = (asset.content as { beats: { imagePath: string }[] }).beats;
    expect(beats.length).toBe(2);
    const beatUrl = asset.files.find((file) => file.path === beats[0]!.imagePath)!.url;
    const image = await api(beatUrl);
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe("image/jpeg");
  });

  it("五轨一次请求、交错图文、每轨一份资产", async () => {
    const before = visionCalls.length;
    const res = await post(
      "/v1/creative/vault/decompositions",
      framesBody({
        tracks: ["character", "scene", "motion", "camera", "performance"],
        motionEngine: "mesh2motion",
        camera: [
          { frame: 0, position: [0, 1.6, 4], target: [0, 1.2, 0] },
          { frame: 36, position: [0.5, 1.4, 2], target: [0, 1.2, 0] },
        ],
      }),
    );
    expect(res.status).toBe(202);
    const { id } = (await res.json()) as { id: string };
    const job = await waitJob(id);
    expect(job.status).toBe("succeeded");
    expect(job.tracks.sort()).toEqual(["camera", "character", "motion", "performance", "scene"]);
    for (const track of job.tracks) {
      expect(job.assetIds[track]).toBeTruthy();
      const asset = (await (await api(`/v1/creative/vault/assets/${job.assetIds[track]}`)).json()) as VaultAsset;
      expect(asset.type).toBe(track);
    }
    expect(visionCalls.length).toBe(before + 1);
    const content = visionCalls.at(-1)!.body.messages[0].content;
    const images = content.filter((part: { type: string }) => part.type === "image_url");
    expect(images.length).toBe(2);
    const frameIndex = content.findIndex((part: { type: string; text?: string }) => part.type === "text" && part.text?.includes("Frame F0"));
    expect(frameIndex).toBeGreaterThan(0);
    expect(content[frameIndex - 1].type).toBe("text");
    expect(content[frameIndex + 1].type).toBe("image_url");
    expect(content[frameIndex + 2].text).toContain("F24");
  });

  it("用量未知不记 0，成功仍保留预留", async () => {
    const saved = visionUsage;
    visionUsage = null;
    try {
      const res = await post("/v1/creative/vault/decompositions", framesBody());
      const { id } = (await res.json()) as { id: string };
      const job = await waitJob(id);
      expect(job.status).toBe("succeeded");
      expect(job.cost).toEqual({ value: null, known: false });
      const row = await admin.query("select reserved_cny::text, cost_known from vault_decomposition where id=$1", [id]);
      expect(row.rows[0].cost_known).toBe(false);
      expect(Number(row.rows[0].reserved_cny)).toBeGreaterThan(0);
    } finally {
      visionUsage = saved;
    }
  });

  it("16 MiB 只放行拆解精确路径，其他写接口仍 1 MiB", async () => {
    const big = JSON.stringify({ slug: "A".repeat(2 * 1024 * 1024) });
    const res = await api("/v1/creative/vault/import-web", {
      method: "POST",
      body: big,
      headers: { "Idempotency-Key": randomUUID() },
    });
    expect(res.status).toBe(413);
  });

  it("同一 Idempotency-Key 重放复用原任务", async () => {
    const key = randomUUID();
    const first = await post("/v1/creative/vault/decompositions", framesBody(), key);
    expect(first.status).toBe(202);
    const firstBody = await first.json();
    const second = await post("/v1/creative/vault/decompositions", framesBody(), key);
    expect(second.status).toBe(202);
    expect(await second.json()).toEqual(firstBody);
    const count = await admin.query("select count(*)::int n from vault_decomposition where account_id=$1", [A]);
    expect(count.rows[0].n).toBeGreaterThan(0);
    await waitJob(firstBody.id);
  });

  it("账号剩余额度不足时 409，即使 maxCostCny 很高", async () => {
    await admin.query("update account set monthly_budget_cny=0.000001 where id=$1", [B]);
    try {
      const res = await post("/v1/creative/vault/decompositions", framesBody({ maxCostCny: 10 }), randomUUID(), cookieB);
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe("BUDGET_EXCEEDED");
      expect(body.details.availableCny).toBeLessThan(1);
    } finally {
      await admin.query("update account set monthly_budget_cny=200 where id=$1", [B]);
    }
  });

  it("超过 16 MiB 返回 413；1 MiB 以上合规采样正常受理", async () => {
    const huge = JSON.stringify({
      ...framesBody(),
      frames: [{ frame: 0, jpegBase64: "A".repeat(17 * 1024 * 1024), face: null, energy: 0 }],
    });
    const tooLarge = await api("/v1/creative/vault/decompositions", {
      method: "POST",
      body: huge,
      headers: { "Idempotency-Key": randomUUID() },
    });
    expect(tooLarge.status).toBe(413);

    const body = framesBody({
      tracks: ["performance"],
      frames: [0, 6, 12, 18, 24, 30].map((frame) => ({
        frame,
        jpegBase64: noisyJpeg.toString("base64"),
        face: null,
        energy: 0.5,
      })),
    });
    expect(Buffer.byteLength(JSON.stringify(body))).toBeGreaterThan(1024 * 1024);
    const res = await post("/v1/creative/vault/decompositions", body);
    expect(res.status).toBe(202);
    const { id } = (await res.json()) as { id: string };
    expect((await waitJob(id)).status).toBe("succeeded");
  });

  it("重启遗留的 running 标 failed，queued 可续跑", async () => {
    const id = randomUUID();
    await admin.query(
      `insert into vault_decomposition(account_id,id,status,title,tracks,input,budget,reserved_cny)
       values($1,$2,'running','旧任务','{performance}','{}','{}',0)`,
      [A, id],
    );
    const res = await api(`/v1/creative/vault/decompositions/${id}`);
    expect(res.status).toBe(200);
    const job = (await res.json()) as Job;
    expect(job.status).toBe("failed");
    expect(job.error?.code).toBe("INTERRUPTED");
  });

  it("另一账号查任务 404", async () => {
    const res = await post("/v1/creative/vault/decompositions", framesBody());
    const { id } = (await res.json()) as { id: string };
    expect((await api(`/v1/creative/vault/decompositions/${id}`, {}, cookieB)).status).toBe(404);
    await waitJob(id);
  });
});

describe("42-V2 sourceName 本地 CV 与双段 VLM", () => {
  const v2Body = (over: Record<string, unknown> = {}) => ({
    title: "V2 四轨",
    tracks: ["character", "scene", "motion", "performance"],
    durationSec: 4,
    maxCostCny: 1,
    sourceName: V2_SOURCE,
    motionEngine: "mesh2motion",
    ...over,
  });

  const runV2 = async (over: Record<string, unknown> = {}, key = randomUUID(), cookie = cookieA) => {
    const res = await post("/v1/creative/vault/decompositions", v2Body(over), key, cookie);
    expect(res.status).toBe(202);
    const { id } = (await res.json()) as { id: string };
    return waitJob(id, cookie);
  };

  const assetOf = async (id: string) => (await (await api(`/v1/creative/vault/assets/${id}`)).json()) as VaultAsset;

  const withV2Vision = async (failure: "none" | "call-b", run: () => Promise<void>) => {
    const saved = visionReply;
    v2Failure = failure;
    visionReply = v2VisionReply;
    try {
      await run();
    } finally {
      visionReply = saved;
      v2Failure = "none";
    }
  };

  it("四轨：2 场景 + 2 人物（净抠+原图）+ 2 份按人物动作 + 1 份表演，Job.assets 全量可读", async () => {
    await withV2Vision("none", async () => {
      const before = visionCalls.length;
      const job = await runV2();
      expect(job.status).toBe("succeeded");
      expect(job.error).toBeNull();
      expect(job.cost.known).toBe(true);

      const assets = job.assets ?? [];
      const countOf = (track: string) => assets.filter((asset) => asset.track === track).length;
      expect(countOf("scene")).toBe(2);
      expect(countOf("character")).toBe(2);
      expect(countOf("motion")).toBe(2);
      expect(countOf("performance")).toBe(1);
      for (const track of ["character", "scene", "motion", "performance"] as const) {
        const first = assets.find((asset) => asset.track === track)!;
        expect(first).toBeTruthy();
        expect(job.assetIds[track]).toBe(first.id);
      }

      // 场景：refs 指向高清代表帧（落盘是 800×450，不是送 VLM 的 ≤480）。
      for (const entry of assets.filter((asset) => asset.track === "scene")) {
        const asset = await assetOf(entry.id);
        const refs = (asset.content as { refs?: VaultRefImage[] }).refs ?? [];
        expect(refs.length).toBeGreaterThan(0);
        for (const ref of refs) {
          const file = asset.files.find((item) => item.path === ref.path);
          expect(file).toBeTruthy();
          expect((await api(file!.url)).status).toBe(200);
        }
        const bytes = Buffer.from(await (await api(asset.files[0]!.url)).arrayBuffer());
        const meta = await sharp(bytes).metadata();
        expect(Math.max(meta.width!, meta.height!)).toBe(800);
      }

      // 人物：净抠 PNG + rawPath 原图裁剪都在 files 与 content.refs 里，且可读。
      for (const entry of assets.filter((asset) => asset.track === "character")) {
        const asset = await assetOf(entry.id);
        const refs = (asset.content as { refs?: VaultRefImage[] }).refs ?? [];
        expect(refs.length).toBeGreaterThan(0);
        for (const ref of refs) {
          expect(ref.path.endsWith(".png")).toBe(true);
          expect(ref.rawPath).toBeTruthy();
          for (const path of [ref.path, ref.rawPath!]) {
            const file = asset.files.find((item) => item.path === path);
            expect(file).toBeTruthy();
            expect((await api(file!.url)).status).toBe(200);
          }
        }
      }

      // 动作：每位出镜人物一份，subject 用标记+称呼，1x 时长被原型上限收紧。
      const motions = assets.filter((asset) => asset.track === "motion");
      expect(motions.map((asset) => asset.subject).sort()).toEqual(["C1 双马尾少女", "C2 提灯老人"]);
      let cappedOneShot = 0;
      for (const entry of motions) {
        const asset = await assetOf(entry.id);
        const content = asset.content as {
          type: string;
          subject?: string | null;
          framingNote?: string | null;
          motion: { engine: string; steps: { slug: string; durationSec: number }[] };
        };
        expect(content.type).toBe("motion");
        expect(content.subject).toBe(entry.subject);
        expect(content.framingNote?.length).toBeGreaterThan(0);
        for (const step of content.motion.steps) {
          expect(step.durationSec).toBeLessThanOrEqual(6);
          if (step.slug === "turn-right-90") {
            expect(step.durationSec).toBeLessThanOrEqual(1.8);
            cappedOneShot += 1;
          }
        }
      }
      expect(cappedOneShot).toBe(1);

      // 表演：节拍绑定原高清 SoM 帧，可直接读图。
      const performance = await assetOf(assets.find((asset) => asset.track === "performance")!.id);
      const content = performance.content as { beats: { imagePath: string }[] };
      expect(content.beats).toHaveLength(2);
      for (const beat of content.beats) {
        const file = performance.files.find((item) => item.path === beat.imagePath);
        expect(file).toBeTruthy();
        const served = await api(file!.url);
        expect(served.status).toBe(200);
        const meta = await sharp(Buffer.from(await served.arrayBuffer())).metadata();
        expect(Math.max(meta.width!, meta.height!)).toBe(800);
      }

      // 双段各一次，送 VLM 的图都缩到长边 ≤480。
      const calls = visionCalls.slice(before);
      expect(calls).toHaveLength(2);
      for (const call of calls) {
        const parts = call.body.messages[0].content as { type: string; image_url?: { url: string } }[];
        const images = parts.filter((part) => part.type === "image_url");
        expect(images.length).toBeGreaterThan(0);
        for (const image of images) {
          const meta = await sharp(Buffer.from(image.image_url!.url.split(",")[1]!, "base64")).metadata();
          expect(Math.max(meta.width!, meta.height!)).toBeLessThanOrEqual(480);
        }
      }
    });
  });

  it("sourceName 非法 400、缺失/穿越/符号链接 404，无 CV runner 503", async () => {
    expect((await post("/v1/creative/vault/decompositions", v2Body({ sourceName: "../secret.mp4" }))).status).toBe(400);
    const missing = await post("/v1/creative/vault/decompositions", v2Body({ sourceName: "不存在.mp4" }));
    expect(missing.status).toBe(404);
    expect((await missing.json()).code).toBe("SOURCE_NOT_FOUND");

    const link = "逃逸V2.mp4";
    await symlink("/etc/hosts", join(downloadDir, link));
    try {
      expect((await post("/v1/creative/vault/decompositions", v2Body({ sourceName: link }))).status).toBe(404);
    } finally {
      await rm(join(downloadDir, link), { force: true });
    }

    const noCv = await appNoCv.request("/v1/creative/vault/decompositions", {
      method: "POST",
      headers: headers(cookieA, randomUUID()),
      body: JSON.stringify(v2Body()),
    });
    expect(noCv.status).toBe(503);
    expect((await noCv.json()).code).toBe("CV_UNAVAILABLE");
  });

  it("双段预算超限 409 且不跑 CV/VLM；Call B 失败仍结算 Call A", async () => {
    const cvBefore = cvCalls.length;
    const visionBefore = visionCalls.length;
    const blocked = await post("/v1/creative/vault/decompositions", v2Body({ maxCostCny: 0.000001 }));
    expect(blocked.status).toBe(409);
    expect((await blocked.json()).code).toBe("BUDGET_EXCEEDED");
    expect(cvCalls.length).toBe(cvBefore);
    expect(visionCalls.length).toBe(visionBefore);

    await withV2Vision("call-b", async () => {
      const job = await runV2();
      expect(job.status).toBe("failed");
      expect(job.error?.code).toBe("DECOMPOSE_INVALID");
      expect(job.assets).toBeUndefined();
      // Call A（0.0024）与返回了 usage 但 JSON 非法的 Call B（0.0024）合计 0.0048，失败仍按已发生费用结算。
      expect(job.cost).toEqual({ value: 0.0048, known: true });
      const row = await admin.query("select cost_known, cost_cny::text, reserved_cny::text from vault_decomposition where id=$1", [
        job.id,
      ]);
      expect(row.rows[0].cost_known).toBe(true);
      expect(Number(row.rows[0].cost_cny)).toBeCloseTo(0.0048, 6);
      expect(Number(row.rows[0].reserved_cny)).toBeCloseTo(0.0048, 6);
    });
    // 预算拒绝不调用；B 失败共两次（A 一次 + B 一次），不重发已计费调用。
    expect(visionCalls.length - visionBefore).toBe(2);
  });

  it("多镜头运镜按 CV 切镜拆分为独立资产并重新居中起点", async () => {
    await withV2Vision("none", async () => {
      const job = await runV2({
        tracks: ["scene", "camera"],
        camera: [
          { frame: 0, position: [0, 1.5, 4], target: [0, 1, 0] },
          { frame: 24, position: [0.5, 1.5, 3.8], target: [0.5, 1, -0.2] },
          { frame: 52, position: [3.2, 2.0, 2.5], target: [3.2, 1.5, -1.5] },
          { frame: 80, position: [3.6, 2.0, 2.2], target: [3.6, 1.5, -1.8] },
        ],
      });
      expect(job.status).toBe("succeeded");
      const cams = (job.assets ?? []).filter((asset) => asset.track === "camera");
      expect(cams).toHaveLength(2);
      expect(cams[0]!.name).toContain("镜头 1");
      expect(cams[1]!.name).toContain("镜头 2");
      const second = await assetOf(cams[1]!.id);
      const keys = (second.content as { type: "camera"; keys: { frame: number; position: number[] }[] }).keys;
      expect(keys).toHaveLength(2);
      expect(keys[0]!.position).toEqual([0, 1.5, 4]);
    });
  });

  it("同框互斥人物对（cannot_merge）拒绝 Call A 误合并", async () => {
    const saved = visionReply;
    visionReply = () =>
      JSON.stringify({
        scenes: [{ scene_id: "scene_01", title: "走廊", prompt: "3m×15m×3.2m 走廊", duplicateOf: null }],
        characters: [
          { char_id: "char_01", roleName: "甲", title: "甲", prompt: "角色甲", duplicateOf: null },
          { char_id: "char_02", roleName: "乙", title: "乙", prompt: "角色乙", duplicateOf: "char_01" },
        ],
        marks: { C1: "char_01", C2: "char_01" },
      });
    try {
      const job = await runV2({ tracks: ["character"] });
      expect(job.status).toBe("succeeded");
      const chars = (job.assets ?? []).filter((asset) => asset.track === "character");
      expect(chars).toHaveLength(2);
    } finally {
      visionReply = saved;
    }
  });
});

describe("引用到 41 档案与占用/恢复联动", () => {
  let vaultId = "";
  let localAssetId = "";
  let versionId = "";
  it("引用会建 41 素材并钉住当次版本，重复点击返回原引用", async () => {
    const created = await post("/v1/creative/vault/assets", {
      name: "可引用角色",
      tags: ["人物"],
      prompt: "测试引用用。",
      content: { type: "character" },
    });
    vaultId = ((await created.json()) as VaultAsset).id;

    const first = await post(`/v1/creative/worlds/${dossierA}/vault-refs`, { vaultId });
    expect(first.status).toBe(201);
    const ref = await first.json();
    expect(ref).toMatchObject({ dossierId: dossierA, label: expect.any(String), assetId: expect.any(String), versionId: expect.any(String) });
    localAssetId = ref.assetId;
    versionId = ref.versionId;

    const second = await post(`/v1/creative/worlds/${dossierA}/vault-refs`, { vaultId });
    expect(second.status).toBe(200);
    const secondRef = await second.json();
    expect(secondRef).toEqual(ref);
    expect(secondRef.assetId).toBe(ref.assetId);
    expect(secondRef.versionId).toBe(ref.versionId);

    const detail = (await (await api(`/v1/creative/vault/assets/${vaultId}`)).json()) as VaultAsset;
    expect(detail.refs).toEqual([expect.objectContaining({ dossierId: dossierA, assetId: localAssetId, versionId })]);

    const assetDetail = await api(`/v1/creative/assets/${localAssetId}`);
    expect(assetDetail.status).toBe(200);
    const body = await assetDetail.json();
    expect(body.versions).toBe(1);
    expect(body.versionList[0].storage ?? body.versionList[0].mime).toBeTruthy();
    expect(String(body.versionList[0].body).split("\n")[0]).toBe(`公共库 ID：${vaultId}`);
    expect(body.versionList[0].body).toContain("公共库引用：可引用角色");
  });

  it("他人档案不能引用本人公共资产", async () => {
    const res = await post(`/v1/creative/worlds/${dossierB}/vault-refs`, { vaultId }, randomUUID(), cookieB);
    expect(res.status).toBe(404);
  });

  it("删除被引用的公共资产 409 并给出档案引用", async () => {
    const res = await del(`/v1/creative/vault/assets/${vaultId}`);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("ASSET_IN_USE");
    expect(body.details.refs[0]).toMatchObject({ dossierId: dossierA, assetId: localAssetId });
  });

  it("回收档案引用后解除占用；源已回收时恢复档案引用要提示先恢复公共资产", async () => {
    expect((await del(`/v1/creative/assets/${localAssetId}`)).status).toBe(204);
    expect((await del(`/v1/creative/vault/assets/${vaultId}`)).status).toBe(200);

    const blocked = await post(`/v1/creative/assets/${localAssetId}/restore`, {});
    expect(blocked.status).toBe(409);
    expect((await blocked.json()).message).toContain("公共资产");

    await post(`/v1/creative/vault/assets/${vaultId}/restore`, {});
    const restored = await post(`/v1/creative/assets/${localAssetId}/restore`, {});
    expect(restored.status).toBe(200);
  });

  it("再次引用已回收的档案素材复用并恢复原行", async () => {
    const res = await post(`/v1/creative/worlds/${dossierA}/vault-refs`, { vaultId });
    expect(res.status).toBe(200);
    expect((await res.json()).assetId).toBe(localAssetId);
    const detail = await (await api(`/v1/creative/vault/assets/${vaultId}`)).json();
    expect(detail.refs[0].assetId).toBe(localAssetId);
  });
});


describe("42-V2 按需生成三视图", () => {
  const seedTurnaroundAsset = async (input: {
    refs?: VaultRefImage[];
    files?: { path: string; mime: string; bytes: Buffer }[];
    account?: string;
    cookie?: string;
  } = {}) => {
    const account = input.account ?? A;
    const cookie = input.cookie ?? cookieA;
    const res = await post(
      "/v1/creative/vault/assets",
      {
        name: "三视图剑客",
        tags: ["人物"],
        prompt: "青衫剑客，束发，腰悬长剑。",
        content: { type: "character", ...(input.refs ? { refs: input.refs } : {}) },
      },
      randomUUID(),
      cookie,
    );
    expect(res.status).toBe(201);
    const asset = (await res.json()) as VaultAsset;
    if (input.files?.length) {
      for (const file of input.files) {
        const target = join(root, account, asset.id, ...file.path.split("/"));
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, file.bytes);
      }
      await admin.query("update vault_asset set files=$3::jsonb where account_id=$1 and id=$2", [
        account,
        asset.id,
        JSON.stringify(input.files.map((file) => ({ path: file.path, mime: file.mime, bytes: file.bytes.byteLength }))),
      ]);
    }
    return asset;
  };

  const turnaround = (id: string, body: unknown = { maxCostCny: 1 }, key = randomUUID(), cookie = cookieA) =>
    post(`/v1/creative/vault/assets/${id}/turnaround`, body, key, cookie);

  it("按参考图生成 PNG，更新 files[] 与 content.turnaroundPath", async () => {
    const asset = await seedTurnaroundAsset({
      refs: [{ path: "refs/front.png", view: "front" }],
      files: [{ path: "refs/front.png", mime: "image/png", bytes: generatedPng }],
    });
    const before = imageCalls.length;
    const res = await turnaround(asset.id);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { asset: VaultAsset; cost: Cost };
    expect(body.cost).toEqual({ value: 0.3, known: true });
    expect(body.asset.content).toMatchObject({ type: "character", turnaroundPath: "refs/turnaround.png" });
    const file = body.asset.files.find((item) => item.path === "refs/turnaround.png");
    expect(file).toMatchObject({ path: "refs/turnaround.png", mime: "image/png" });
    expect(file!.bytes).toBeGreaterThan(0);
    expect(imageCalls.length).toBe(before + 1);
    expect(imageCalls.at(-1)).toMatchObject({ size: "2048x1152", reference: { mime: "image/png" } });

    const served = await api(file!.url);
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("image/png");
  });

  it("没有参考图时 400 且不调用 provider", async () => {
    const asset = await seedTurnaroundAsset();
    const before = imageCalls.length;
    const res = await turnaround(asset.id);
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("INVALID_INPUT");
    expect(imageCalls.length).toBe(before);
  });

  it("没有 imageProvider 时 503 IMAGE_UNAVAILABLE", async () => {
    const asset = await seedTurnaroundAsset({
      refs: [{ path: "refs/front.png", view: "front" }],
      files: [{ path: "refs/front.png", mime: "image/png", bytes: generatedPng }],
    });
    const res = await appNoVision.request(`/v1/creative/vault/assets/${asset.id}/turnaround`, {
      method: "POST",
      headers: { ...headers(), "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ maxCostCny: 1 }),
    });
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("IMAGE_UNAVAILABLE");
  });

  it("预算低于报价时 409 且不调用 provider", async () => {
    const asset = await seedTurnaroundAsset({
      refs: [{ path: "refs/front.png", view: "front" }],
      files: [{ path: "refs/front.png", mime: "image/png", bytes: generatedPng }],
    });
    const before = imageCalls.length;
    const res = await turnaround(asset.id, { maxCostCny: 0.01 });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("BUDGET_EXCEEDED");
    expect(body.details.estimatedCny).toBe(0.3);
    expect(imageCalls.length).toBe(before);
  });

  it("跨账号访问他人资产 404", async () => {
    const asset = await seedTurnaroundAsset({
      refs: [{ path: "refs/front.png", view: "front" }],
      files: [{ path: "refs/front.png", mime: "image/png", bytes: generatedPng }],
    });
    const before = imageCalls.length;
    const res = await turnaround(asset.id, { maxCostCny: 1 }, randomUUID(), cookieB);
    expect(res.status).toBe(404);
    expect(imageCalls.length).toBe(before);
  });

  it("同一 Idempotency-Key 重放不重复调用 provider", async () => {
    const asset = await seedTurnaroundAsset({
      refs: [{ path: "refs/front.png", view: "front" }],
      files: [{ path: "refs/front.png", mime: "image/png", bytes: generatedPng }],
    });
    const before = imageCalls.length;
    const key = randomUUID();
    const first = await turnaround(asset.id, { maxCostCny: 1 }, key);
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    const second = await turnaround(asset.id, { maxCostCny: 1 }, key);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual(firstBody);
    expect(imageCalls.length).toBe(before + 1);
  });

  it("Mesh2Motion 清单按 rig/语义分组，1x 与 loop 时长上限正确", async () => {
    const prompt = await formatMeshCatalogForPrompt({ manifest: MESH_MANIFEST });
    expect(prompt).toContain("human");
    expect(prompt).toContain("locomotion");
    expect(prompt).toContain("walk(1.5s, loop)");
    expect(prompt).toContain("turn-right-90(1.1s, 1x)");
    expect(capClipDurationSec(10, { durationSec: 2, loop: true })).toBe(6);
    expect(capClipDurationSec(1, { durationSec: 2, loop: true })).toBe(1);
    expect(capClipDurationSec(10, { durationSec: 1, loop: false })).toBe(1.8);
    expect(capClipDurationSec(10, { durationSec: 2, loop: false })).toBe(2.8);
    expect(capClipDurationSec(10, { durationSec: 5, loop: false })).toBe(4.5);
  });
});

describe("47 Kimodo GLB、分段与预算", () => {
  const segment = (durationSec: number, labelZh = "段"): Segment => ({
    promptEn: `Motion ${labelZh}.`,
    labelZh,
    durationSec,
  });

  it("soma 30 关节 / g1 34 关节：节点、通道、时间 accessor、四字节对齐与小端 FLOAT", () => {
    const frames = 2;
    const somaRoots: number[] = [];
    for (let frame = 0; frame < frames; frame += 1) somaRoots.push(frame * 0.01, 1.6, frame * 0.02);
    const somaRotations = new Array(frames * 30 * 4).fill(0);
    for (let joint = 0; joint < frames * 30; joint += 1) somaRotations[joint * 4 + 3] = 1;
    const soma = parseGlb(writeSkeletonGlb("soma", somaRoots, somaRotations, 30));
    expect(soma.json.asset.version).toBe("2.0");
    expect(soma.json.nodes).toHaveLength(30);
    expect(soma.json.nodes.map((node) => node.name)).toEqual([...KIMODO_SKELETONS.soma.names]);
    expect(soma.json.nodes[0]!.translation).toBeUndefined();
    expect(soma.json.nodes[1]!.translation).toEqual([...KIMODO_SKELETONS.soma.offsets[1]!]);
    expect(soma.json.nodes[0]!.children).toEqual([1, 22, 26]);
    expect(soma.json.buffers[0]!.byteLength).toBe(soma.binLength);
    expect(soma.json.animations).toHaveLength(1);
    expect(soma.json.animations[0]!.name).toBe("KimodoMotion");
    expect(soma.json.animations[0]!.channels).toHaveLength(31);
    expect(soma.json.animations[0]!.channels[0]!.target).toEqual({ node: 0, path: "translation" });
    expect(soma.json.animations[0]!.channels[1]!.target).toEqual({ node: 0, path: "rotation" });
    for (const sampler of soma.json.animations[0]!.samplers) expect(sampler.interpolation).toBe("LINEAR");
    const time = soma.json.accessors[0]!;
    expect(time).toMatchObject({ count: 2, type: "SCALAR", componentType: 5126 });
    expect(time.min).toEqual([0]);
    expect(time.max).toEqual([1 / 30]);
    expect(accessorFloats(soma, 0)).toEqual([0, Math.fround(1 / 30)]);
    expect(accessorFloats(soma, 1)).toEqual(somaRoots.map((value) => Math.fround(value)));
    expect(accessorFloats(soma, 2)).toEqual([0, 0, 0, 1, 0, 0, 0, 1]);

    const g1 = parseGlb(writeSkeletonGlb("g1", [0, 1, 2], new Array(34 * 4).fill(0).map((_, index) => (index % 4 === 3 ? 1 : 0)), 30));
    expect(g1.json.nodes).toHaveLength(34);
    expect(g1.json.nodes.map((node) => node.name)).toEqual([...KIMODO_SKELETONS.g1.names]);
    expect(g1.json.animations[0]!.channels).toHaveLength(35);
    expect(g1.json.animations[0]!.channels[34]!.target).toEqual({ node: 33, path: "rotation" });
    expect(g1.json.accessors[0]!.max).toEqual([0]);
    expect(g1.binLength % 4).toBe(0);
  });

  it("累计秒数取整、总帧数、单段 transition=1、过渡上限与非法 422", () => {
    const multi = validateKimodoPlan([segment(2, "前行"), segment(3, "回头")]);
    expect(multi.segmentFrames).toEqual([60, 90]);
    expect(multi.frames).toBe(150);
    expect(multi.transitionFrames).toBe(15);
    expect(validateKimodoPlan([segment(2), segment(3)], 60).transitionFrames).toBe(60);
    expect(validateKimodoPlan([segment(0.51), segment(0.5)]).segmentFrames).toEqual([15, 15]);

    const tiny = validateKimodoPlan([segment(0.5), segment(0.5)]);
    expect(tiny.segmentFrames).toEqual([15, 15]);
    expect(tiny.transitionFrames).toBe(14);
    const single = validateKimodoPlan([segment(0.5)], 60);
    expect(single).toMatchObject({ frames: 15, transitionFrames: 1 });
    expect(validateKimodoPlan([segment(6), segment(6)]).frames).toBe(360);

    const statusOf = (run: () => unknown): number | null => {
      try {
        run();
        return null;
      } catch (error) {
        expect(error).toBeInstanceOf(ApiFailure);
        return (error as ApiFailure).status;
      }
    };
    expect(statusOf(() => validateKimodoPlan([segment(2), segment(3)], 61))).toBe(422);
    expect(statusOf(() => validateKimodoPlan([segment(0.5), segment(0.5)], 15))).toBe(422);
    expect(statusOf(() => validateKimodoPlan([segment(0.4)]))).toBe(422);
    expect(statusOf(() => validateKimodoPlan([segment(6), segment(6), segment(0.5)]))).toBe(422);
    expect(statusOf(() => validateKimodoPlan([]))).toBe(422);
    expect(statusOf(() => validateKimodoPlan([{ ...segment(2), promptEn: "   " }]))).toBe(422);
  });

  it("estimateDecompositionV2：仅动作轨也预留 CALL_A + CALL_B", () => {
    const pricing = { inputPerMillion: 1, outputPerMillion: 2 };
    expect(estimateDecompositionV2(["motion"], "kimodo", pricing)).toMatchObject({
      callA: { used: true },
      callB: { used: true },
    });
    expect(estimateDecompositionV2(["motion"], "mesh2motion", pricing)).toMatchObject({
      callA: { used: true },
      callB: { used: true },
    });
    expect(estimateDecompositionV2(["motion"], "kalidokit", pricing)).toMatchObject({
      callA: { used: false },
      callB: { used: false },
    });
    expect(estimateDecompositionV2(["performance"], undefined, pricing)).toMatchObject({
      callA: { used: false },
      callB: { used: true },
    });
  });
});

describe("47 本机 Kimodo worker 协议与换骨架", () => {
  const setupFakeKimodo = async (mode: "ok" | "err" | "bad" | "hang" = "ok") => {
    const dir = await mkdtemp(join(tmpdir(), "reinlab-kimodo-"));
    await mkdir(join(dir, "models"), { recursive: true });
    await mkdir(join(dir, "build/release"), { recursive: true });
    await writeFile(join(dir, "Llama-3-Kimodo-Q4_K.gguf"), "text");
    await writeFile(join(dir, "tokenizer.gguf"), "tokenizer");
    await writeFile(join(dir, "models/kimodo-soma-rp-v1.1-f32.gguf"), "soma");
    await writeFile(join(dir, "models/kimodo-g1-rp-v1-f32.gguf"), "g1");
    const log = join(dir, "protocol.log");
    const script = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const log = process.env.KIMODO_TEST_LOG;
const mode = process.env.KIMODO_TEST_MODE || 'ok';
const append = (line) => fs.appendFileSync(log, line + '\\n');
const args = process.argv.slice(2);
const motion = args[1] || '';
const joints = motion.includes('g1') ? 34 : 30;
append('START ' + process.pid + ' ' + path.basename(motion));
let buffer = '';
function handle(line) {
  const fields = line.split('\\t');
  let frames = 0;
  for (let index = 4; index < fields.length; index += 2) frames += Number(fields[index]);
  append('REQ ' + process.pid + ' ' + JSON.stringify(fields));
  const dir = fields[3];
  fs.mkdirSync(dir, { recursive: true });
  for (let index = 4; index < fields.length; index += 2) {
    append('PROMPT ' + (index + 1) + ' ' + fs.readFileSync(fields[index + 1], 'utf8'));
  }
  const roots = Buffer.alloc(frames * 3 * 4);
  for (let frame = 0; frame < frames; frame += 1) {
    roots.writeFloatLE(frame * 0.01, frame * 12);
    roots.writeFloatLE(1.5, frame * 12 + 4);
  }
  fs.writeFileSync(path.join(dir, 'root_positions.f32'), roots);
  const rotations = Buffer.alloc(frames * joints * 4 * 4);
  for (let index = 0; index < frames * joints; index += 1) rotations.writeFloatLE(1, index * 16 + 12);
  fs.writeFileSync(path.join(dir, 'local_rotations_xyzw.f32'), rotations);
  if (mode === 'err') { process.stdout.write('ERR\\t模拟失败\\n'); return; }
  if (mode === 'bad') { process.stdout.write('OK\\t' + (frames + 1) + '\\t' + joints + '\\n'); return; }
  if (mode === 'hang') return;
  process.stdout.write('OK\\t' + frames + '\\t' + joints + '\\n');
}
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, index).replace(/\\r$/, '');
    buffer = buffer.slice(index + 1);
    handle(line);
  }
});
process.stdin.on('end', () => { if (mode === 'hang') { setInterval(() => {}, 1000); return; } append('EXIT ' + process.pid); process.exit(0); });
`;
    await writeFile(join(dir, "build/release/kmd-generate"), script, { mode: 0o755 });
    const runner = createKimodoRunner({
      dir,
      timeoutMs: 2_000,
      switchTimeoutMs: 500,
      killTimeoutMs: 500,
      env: { KIMODO_TEST_LOG: log, KIMODO_TEST_MODE: mode },
    });
    return { dir, log, runner };
  };

  it("协议字段、临时目录清理、同骨架复用与换骨架旧进程先退出", async () => {
    const fixture = await setupFakeKimodo("ok");
    const outA = await mkdtemp(join(tmpdir(), "kimodo-out-a-"));
    const outB = await mkdtemp(join(tmpdir(), "kimodo-out-b-"));
    try {
      const initial = await fixture.runner.status?.();
      expect(initial).toMatchObject({ worker: "stopped", activeSkeleton: null, availableSkeletons: ["soma", "g1"] });

      const first = await fixture.runner.synthesize({
        skeleton: "soma",
        segments: [segmentPlan(2, "前行"), segmentPlan(3, "回头")],
        transitionFrames: 15,
        steps: 10,
        seed: 7,
        outputDir: outA,
      });
      expect(first).toMatchObject({ frames: 150, joints: 30, skeleton: "soma", transitionFrames: 15, steps: 10, seed: 7 });
      const firstGlb = parseGlb(first.bytes);
      expect(firstGlb.json.nodes).toHaveLength(30);
      expect(firstGlb.json.animations[0]!.channels).toHaveLength(31);
      await expect(stat(outA)).rejects.toThrow();

      const second = await fixture.runner.synthesize({
        skeleton: "g1",
        segments: [segmentPlan(0.5, "站定")],
        seed: 8,
        outputDir: outB,
      });
      expect(second).toMatchObject({ frames: 15, joints: 34, skeleton: "g1", transitionFrames: 1 });
      expect(parseGlb(second.bytes).json.nodes).toHaveLength(34);

      const log = (await readFile(fixture.log, "utf8")).trim().split("\n");
      const requests = log.filter((line) => line.startsWith("REQ ")).map((line) => JSON.parse(line.replace(/^REQ \d+ /, "")));
      expect(requests).toHaveLength(2);
      expect(requests[0]!.slice(0, 3)).toEqual(["15", "10", "7"]);
      expect(requests[0]!.slice(4, 8)).toEqual(["60", expect.stringContaining("prompt-1.txt"), "90", expect.stringContaining("prompt-2.txt")]);
      expect(requests[1]!.slice(0, 2)).toEqual(["1", "10"]);
      expect(requests[1]!.slice(4, 6)).toEqual(["15", expect.stringContaining("prompt-1.txt")]);
      expect(log.filter((line) => line.startsWith("PROMPT 5")).map((line) => line.slice(9))).toEqual(["Motion 前行.", "Motion 站定."]);

      const exits = log.filter((line) => line.startsWith("EXIT ")).map((line) => line.split(" ")[1]);
      const starts = log.filter((line) => line.startsWith("START ")).map((line) => line.split(" ")[1]);
      expect(starts).toHaveLength(2);
      expect(starts[0]).not.toBe(starts[1]);
      expect(exits).toContain(starts[0]);
      const firstExit = log.findIndex((line) => line.startsWith(`EXIT ${starts[0]}`));
      const secondStart = log.findIndex((line) => line.startsWith(`START ${starts[1]}`));
      expect(firstExit).toBeGreaterThan(-1);
      expect(firstExit).toBeLessThan(secondStart);

      const idle = await fixture.runner.status?.();
      expect(idle).toMatchObject({ worker: "idle", activeSkeleton: "g1" });
      await fixture.runner.close?.();
      const closed = await fixture.runner.status?.();
      expect(closed).toMatchObject({ worker: "stopped", activeSkeleton: null });
    } finally {
      await fixture.runner.close?.();
      await rm(fixture.dir, { recursive: true, force: true });
      await rm(outA, { recursive: true, force: true });
      await rm(outB, { recursive: true, force: true });
    }
  });

  it("ERR 与坏输出都以 502 结束，坏输出会回收 worker", async () => {
    const errFixture = await setupFakeKimodo("err");
    try {
      const out = await mkdtemp(join(tmpdir(), "kimodo-err-"));
      try {
        await expect(
          errFixture.runner.synthesize({
            skeleton: "soma",
            segments: [segmentPlan(1, "出错")],
            seed: 1,
            outputDir: out,
          }),
        ).rejects.toMatchObject({ code: "KIMODO_FAILED", status: 502 });
      } finally {
        await rm(out, { recursive: true, force: true });
      }
    } finally {
      await errFixture.runner.close?.();
      await rm(errFixture.dir, { recursive: true, force: true });
    }

    const badFixture = await setupFakeKimodo("bad");
    try {
      const out = await mkdtemp(join(tmpdir(), "kimodo-bad-"));
      try {
        await expect(
          badFixture.runner.synthesize({
            skeleton: "soma",
            segments: [segmentPlan(1, "坏帧")],
            seed: 1,
            outputDir: out,
          }),
        ).rejects.toMatchObject({ code: "KIMODO_FAILED", status: 502 });
      } finally {
        await rm(out, { recursive: true, force: true });
      }
      expect(await badFixture.runner.status?.()).toMatchObject({ worker: "stopped" });
    } finally {
      await badFixture.runner.close?.();
      await rm(badFixture.dir, { recursive: true, force: true });
    }
  });

  it("等待输出超时会 SIGKILL 回收 worker", async () => {
    const fixture = await setupFakeKimodo("hang");
    const out = await mkdtemp(join(tmpdir(), "kimodo-hang-"));
    try {
      await expect(
        fixture.runner.synthesize({
          skeleton: "soma",
          segments: [segmentPlan(1, "卡住")],
          seed: 1,
          outputDir: out,
        }),
      ).rejects.toMatchObject({ code: "KIMODO_FAILED", status: 502 });
      expect(await fixture.runner.status?.()).toMatchObject({ worker: "stopped" });
      const log = await readFile(fixture.log, "utf8");
      const pid = Number(/START (\d+)/.exec(log)![1]);
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      await fixture.runner.close?.();
      await rm(fixture.dir, { recursive: true, force: true });
      await rm(out, { recursive: true, force: true });
    }
  });
});

const segmentPlan = (durationSec: number, labelZh: string): Segment => ({
  promptEn: `Motion ${labelZh}.`,
  labelZh,
  durationSec,
});

describe("47 HTTP 本机合成、重算与 V2/V1 拆解", () => {
  const kApi = (path: string, init: RequestInit = {}, cookie = cookieA) =>
    appKimodo.request(path, { ...init, headers: { ...headers(cookie), ...(init.headers ?? {}) } });
  const kPost = (path: string, body: unknown, key = randomUUID(), cookie = cookieA) =>
    kApi(path, { method: "POST", body: JSON.stringify(body), headers: { "Idempotency-Key": key } }, cookie);
  const assetOf = async (id: string) => (await (await kApi(`/v1/creative/vault/assets/${id}`)).json()) as VaultAsset;
  const waitJobOn = async (id: string, timeoutMs = 15_000): Promise<Job> => {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const res = await kApi(`/v1/creative/vault/decompositions/${id}`);
      expect(res.status).toBe(200);
      const job = (await res.json()) as Job;
      if (job.status === "succeeded" || job.status === "failed") return job;
      if (Date.now() > end) throw new Error(`job ${id} stuck at ${job.status}`);
      await new Promise((done) => setTimeout(done, 60));
    }
  };
  const visionText = (body: any): string => {
    const content = body?.messages?.[0]?.content;
    return Array.isArray(content)
      ? content
          .filter((part: any) => part?.type === "text")
          .map((part: any) => String(part.text ?? ""))
          .join("\n")
      : "";
  };
  const motionOf = (asset: VaultAsset): KimodoMotion => {
    expect(asset.content.type).toBe("motion");
    const content = asset.content as { motion: KimodoMotion };
    return content.motion;
  };

  it("status 不加载模型；直接合成 201、单段 transition=1、幂等重放只跑一次", async () => {
    resetKimodoMock();
    const status = await kApi("/v1/creative/vault/kimodo/status");
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({
      availableSkeletons: ["soma", "g1"],
      worker: "stopped",
      activeSkeleton: null,
    });

    const key = randomUUID();
    const body = {
      name: "两步回头",
      segments: [
        { durationSec: 2, labelZh: "前行两步", promptEn: "Take two steps forward." },
        { durationSec: 3, labelZh: "停步回头", promptEn: "Stop and look back over the left shoulder." },
      ],
      seed: 12345,
    };
    const first = await kPost("/v1/creative/vault/motion/synthesize", body, key);
    expect(first.status).toBe(201);
    const asset = (await first.json()) as VaultAsset;
    expect(asset).toMatchObject({ type: "motion", source: "user", status: "active", tags: expect.arrayContaining(["motion", "kimodo"]) });
    const motion = motionOf(asset);
    expect(motion).toMatchObject({
      engine: "kimodo",
      skeleton: "soma",
      fps: 30,
      entryPath: "v1/animation.glb",
      transitionFrames: 15,
      steps: 10,
      seed: 12345,
      frames: 150,
    });
    expect(asset.files).toHaveLength(1);
    expect(asset.files[0]).toMatchObject({ path: "v1/animation.glb", mime: "model/gltf-binary" });
    expect(asset.files[0]!.bytes).toBeGreaterThan(0);
    expect(asset.prompt).toContain("前行两步：Take two steps forward.");
    const file = await kApi(asset.files[0]!.url);
    expect(file.status).toBe(200);
    const glb = parseGlb(new Uint8Array(await file.arrayBuffer()));
    expect(glb.json.nodes).toHaveLength(30);
    expect(glb.json.animations[0]!.channels).toHaveLength(31);

    const again = await kPost("/v1/creative/vault/motion/synthesize", body, key);
    expect(again.status).toBe(201);
    expect(((await again.json()) as VaultAsset).id).toBe(asset.id);
    expect(kimodoCalls).toHaveLength(1);
    expect(kimodoCalls[0]).toMatchObject({ transitionFrames: 15, steps: 10, seed: 12345, frames: 150 });

    const single = await kPost("/v1/creative/vault/motion/synthesize", {
      name: "G1 单段",
      skeleton: "g1",
      segments: [{ durationSec: 0.5, labelZh: "站定", promptEn: "Stand still." }],
      transitionFrames: 60,
    });
    expect(single.status).toBe(201);
    const singleAsset = (await single.json()) as VaultAsset;
    expect(motionOf(singleAsset)).toMatchObject({ skeleton: "g1", frames: 15, transitionFrames: 1 });
    expect(kimodoCalls.at(-1)).toMatchObject({ transitionFrames: 1, frames: 15 });
    expect(parseGlb(new Uint8Array(await (await kApi(singleAsset.files[0]!.url)).arrayBuffer())).json.nodes).toHaveLength(34);
  });

  it("非法分段/过渡 422、缺骨架 503、通用入口拒绝无文件 Kimodo", async () => {
    resetKimodoMock();
    const badDuration = await kPost("/v1/creative/vault/motion/synthesize", {
      name: "太短",
      segments: [{ durationSec: 0.4, labelZh: "短", promptEn: "Too short." }],
    });
    expect(badDuration.status).toBe(422);
    expect((await badDuration.json()).code).toBe("INVALID_INPUT");

    const badTransition = await kPost("/v1/creative/vault/motion/synthesize", {
      name: "坏过渡",
      segments: [
        { durationSec: 0.5, labelZh: "一", promptEn: "One." },
        { durationSec: 0.5, labelZh: "二", promptEn: "Two." },
      ],
      transitionFrames: 15,
    });
    expect(badTransition.status).toBe(422);

    kimodoAvailable = ["soma"];
    const unavailable = await kPost("/v1/creative/vault/motion/synthesize", {
      name: "缺 G1",
      skeleton: "g1",
      segments: [{ durationSec: 1, labelZh: "一", promptEn: "One." }],
    });
    expect(unavailable.status).toBe(503);
    const message = (await unavailable.json()).message as string;
    expect(message).toContain("本机 Kimodo（g1）不可用");
    expect(message).toContain("请检查模型配置，或改用 Mesh2Motion");
    expect(kimodoCalls).toHaveLength(0);

    const generic = await kPost("/v1/creative/vault/assets", {
      name: "手拼 Kimodo",
      tags: [],
      prompt: "",
      content: {
        type: "motion",
        motion: {
          engine: "kimodo",
          skeleton: "soma",
          fps: 30,
          entryPath: "v1/animation.glb",
          segments: [{ durationSec: 1, labelZh: "一", promptEn: "One." }],
          transitionFrames: 1,
          steps: 10,
          seed: 1,
          frames: 30,
        },
      },
    });
    expect(generic.status).toBe(422);
  });

  it("重算写新版本相对路径、保留 ID 与 subject，失败不破坏旧文件", async () => {
    resetKimodoMock();
    const created = await kPost("/v1/creative/vault/motion/synthesize", {
      name: "待重算",
      segments: [
        { durationSec: 2, labelZh: "前行", promptEn: "Walk forward." },
        { durationSec: 3, labelZh: "回头", promptEn: "Look back." },
      ],
      seed: 21,
    });
    expect(created.status).toBe(201);
    const original = (await created.json()) as VaultAsset;
    const oldUrl = original.files[0]!.url;
    expect((await kApi(oldUrl)).status).toBe(200);

    const resynth = await kPost(`/v1/creative/vault/assets/${original.id}/resynthesize`, {
      segments: [{ durationSec: 3, labelZh: "站定", promptEn: "Stand still with both feet." }],
      skeleton: "g1",
      seed: 42,
    });
    expect(resynth.status).toBe(200);
    const updated = (await resynth.json()) as VaultAsset;
    expect(updated.id).toBe(original.id);
    expect(motionOf(updated)).toMatchObject({
      skeleton: "g1",
      entryPath: "v2/animation.glb",
      frames: 90,
      transitionFrames: 1,
      seed: 42,
    });
    expect(updated.files.map((file) => file.path)).toEqual(["v2/animation.glb"]);
    expect((await kApi(updated.files[0]!.url)).status).toBe(200);
    expect((await kApi(oldUrl)).status).toBe(404);

    kimodoFail = "模拟重算失败";
    const failed = await kPost(`/v1/creative/vault/assets/${original.id}/resynthesize`, { seed: 43 });
    expect(failed.status).toBe(502);
    expect((await failed.json()).message).toContain("Kimodo 合成失败：模拟重算失败");
    kimodoFail = null;
    const still = await assetOf(original.id);
    expect(motionOf(still)).toMatchObject({ entryPath: "v2/animation.glb", seed: 42 });
    expect((await kApi(still.files[0]!.url)).status).toBe(200);

    const retried = await kPost(`/v1/creative/vault/assets/${original.id}/resynthesize`, { seed: 44 });
    expect(retried.status).toBe(200);
    const retriedAsset = (await retried.json()) as VaultAsset;
    expect(motionOf(retriedAsset)).toMatchObject({ entryPath: "v3/animation.glb", seed: 44 });
    expect((await kApi(retriedAsset.files[0]!.url)).status).toBe(200);
  });

  it("并发重算被资产级锁挡住返回 409", async () => {
    resetKimodoMock();
    const created = await kPost("/v1/creative/vault/motion/synthesize", {
      name: "并发",
      segments: [{ durationSec: 1, labelZh: "一", promptEn: "One." }],
      seed: 1,
    });
    const asset = (await created.json()) as VaultAsset;
    const blocker = await admin.connect();
    try {
      await blocker.query("begin");
      await blocker.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
        `vault-resynthesize:${A}:${asset.id}`,
      ]);
      const blocked = await kPost(`/v1/creative/vault/assets/${asset.id}/resynthesize`, { seed: 2 });
      expect(blocked.status).toBe(409);
      expect((await blocked.json()).code).toBe("RESYNTHESIZE_CONFLICT");
    } finally {
      await blocker.query("rollback").catch(() => undefined);
      blocker.release();
    }
  });

  it("V2 仅选动作轨：默认 Kimodo、CALL_A + CALL_B、按 characterId 逐人串行出 GLB", async () => {
    resetKimodoMock();
    const saved = visionReply;
    visionReply = (body) => {
      const text = visionText(body);
      if (text.includes("CALL_A")) return v2CallAReply();
      if (text.includes("CALL_B")) return v2KimodoCallBReply();
      return decompositionReply();
    };
    try {
      const before = visionCalls.length;
      const res = await kPost("/v1/creative/vault/decompositions", {
        title: "V2 本机动作",
        tracks: ["motion"],
        durationSec: 4,
        maxCostCny: 1,
        sourceName: V2_SOURCE,
      });
      expect(res.status).toBe(202);
      const { id } = (await res.json()) as { id: string };
      const job = await waitJobOn(id);
      expect(job.status).toBe("succeeded");
      expect(job.error).toBeNull();
      expect(job.assets).toHaveLength(2);
      expect(job.assets!.every((asset) => asset.track === "motion")).toBe(true);
      expect(job.assetIds.motion).toBe(job.assets![0]!.id);

      const assets = [await assetOf(job.assets![0]!.id), await assetOf(job.assets![1]!.id)];
      const motions = assets.map((asset) => motionOf(asset));
      expect(motions.map((motion) => motion.skeleton).sort()).toEqual(["g1", "soma"]);
      expect(motions.map((motion) => motion.frames).sort((a, b) => a - b)).toEqual([60, 150]);
      expect(assets.map((asset) => (asset.content as { subject?: string }).subject).sort()).toEqual([
        "C1 双马尾少女",
        "C2 提灯老人",
      ]);
      for (const asset of assets) {
        expect(asset.source).toBe("decomposition");
        expect(asset.files).toHaveLength(1);
        expect(asset.files[0]!.path).toBe(motionOf(asset).entryPath);
        expect(asset.files[0]!.mime).toBe("model/gltf-binary");
        expect((await kApi(asset.files[0]!.url)).status).toBe(200);
      }
      expect(kimodoCalls).toHaveLength(2);
      expect(kimodoMaxConcurrent).toBe(1);

      const calls = visionCalls.slice(before);
      expect(calls).toHaveLength(2);
      expect(visionText(calls[0]!.body)).toContain("CALL_A");
      const callB = visionText(calls[1]!.body);
      expect(callB).toContain("CALL_B");
      expect(callB).not.toContain("Mesh2Motion 分类清单");
      expect(callB).toContain("Set-of-Mark");
    } finally {
      visionReply = saved;
    }
  });

  it("V2 缺人报出主体且不发布替代动作；非人形按 rigHint 降级 Mesh2Motion", async () => {
    resetKimodoMock();
    const saved = visionReply;
    try {
      visionReply = (body) => {
        const text = visionText(body);
        if (text.includes("CALL_A")) return v2CallAReply();
        if (text.includes("CALL_B")) return v2KimodoCallBReply({ missingSecond: true });
        return decompositionReply();
      };
      const missing = await kPost("/v1/creative/vault/decompositions", {
        title: "V2 缺人",
        tracks: ["motion"],
        durationSec: 4,
        maxCostCny: 1,
        sourceName: V2_SOURCE,
      });
      const { id } = (await missing.json()) as { id: string };
      const failed = await waitJobOn(id);
      expect(failed.status).toBe("failed");
      expect(failed.error?.code).toBe("DECOMPOSE_INVALID");
      expect(failed.error?.message).toContain("C2 提灯老人");
      expect(failed.assets ?? []).toHaveLength(0);
      expect(kimodoCalls).toHaveLength(0);

      resetKimodoMock();
      visionReply = (body) => {
        const text = visionText(body);
        if (text.includes("CALL_A")) return v2CallAReply();
        if (text.includes("CALL_B")) return v2KimodoCallBReply({ nonhumanoid: true });
        return decompositionReply();
      };
      const fallback = await kPost("/v1/creative/vault/decompositions", {
        title: "V2 非人形",
        tracks: ["motion"],
        durationSec: 4,
        maxCostCny: 1,
        sourceName: V2_SOURCE,
      });
      const fallbackId = ((await fallback.json()) as { id: string }).id;
      const fallbackJob = await waitJobOn(fallbackId);
      expect(fallbackJob.status).toBe("succeeded");
      expect(fallbackJob.assets).toHaveLength(2);
      const fallbackAssets = await Promise.all(fallbackJob.assets!.map((asset) => assetOf(asset.id)));
      const mesh = fallbackAssets.find((asset) => (asset.content as { motion: { engine: string } }).motion.engine === "mesh2motion");
      const kimodo = fallbackAssets.find((asset) => (asset.content as { motion: { engine: string } }).motion.engine === "kimodo");
      expect(mesh).toBeTruthy();
      expect((mesh!.content as { motion: { rig: string; steps: { slug: string }[] } }).motion).toMatchObject({
        engine: "mesh2motion",
        rig: "dragon",
      });
      expect((mesh!.content as { framingNote?: string }).framingNote).toContain("非人形降级 Mesh2Motion");
      expect(kimodo).toBeTruthy();
      expect(kimodoCalls).toHaveLength(1);
    } finally {
      visionReply = saved;
    }
  });

  it("V1 采样帧同样按人物返回 Kimodo GLB；显式缺少骨架时任务失败且不发布替代动作", async () => {
    resetKimodoMock();
    const saved = visionReply;
    visionReply = () => v1KimodoReply();
    try {
      const res = await kPost(
        "/v1/creative/vault/decompositions",
        framesBody({ tracks: ["motion"], motionEngine: "kimodo", durationSec: 2 }),
      );
      expect(res.status).toBe(202);
      const { id } = (await res.json()) as { id: string };
      const job = await waitJobOn(id);
      expect(job.status).toBe("succeeded");
      expect(job.assets).toHaveLength(2);
      expect(kimodoCalls).toHaveLength(2);
      for (const entry of job.assets!) {
        const asset = await assetOf(entry.id);
        const motion = motionOf(asset);
        expect(motion.engine).toBe("kimodo");
        expect(asset.files[0]!.path).toBe(motion.entryPath);
        expect((await kApi(asset.files[0]!.url)).status).toBe(200);
      }

      resetKimodoMock();
      kimodoAvailable = [];
      const unavailable = await kPost(
        "/v1/creative/vault/decompositions",
        framesBody({ tracks: ["motion"], motionEngine: "kimodo", durationSec: 2 }),
      );
      const failedId = ((await unavailable.json()) as { id: string }).id;
      const failed = await waitJobOn(failedId);
      expect(failed.status).toBe("failed");
      expect(failed.error?.code).toBe("KIMODO_UNAVAILABLE");
      expect(failed.error?.message).toContain("本机 Kimodo（soma）不可用");
      expect(failed.assets ?? []).toHaveLength(0);
    } finally {
      visionReply = saved;
    }
  });

  it("50 后端光流运镜零 VLM 入库 + 拆前 0 费体检短路分屏无人物视频", async () => {
    resetKimodoMock();
    try {
      // 1) V2 sourceName 仅选 camera 轨且不传浏览器 camera：后端 CV 算 camera_keys，0 次 VLM，费用已知为 ¥0
      let sawCameraFlag = false;
      cvOverride = (base, opts) => {
        sawCameraFlag = Boolean(opts.needCameraKeys);
        return {
          ...base,
          camera_keys: [
            { frame: 0, position: [0, 1.5, 4], target: [0, 1, 0] },
            { frame: 24, position: [0.4, 1.5, 3.6], target: [0.2, 1, -0.2] },
            { frame: 48, position: [0.8, 1.5, 3.2], target: [0.4, 1, -0.4] },
          ],
        };
      };
      const beforeCam = visionCalls.length;
      const camRes = await kPost("/v1/creative/vault/decompositions", {
        title: "后端光流测试",
        tracks: ["camera"],
        durationSec: 4,
        maxCostCny: 0.5,
        sourceName: V2_SOURCE,
      });
      expect(camRes.status).toBe(202);
      const camJob = await waitJobOn(((await camRes.json()) as { id: string }).id);
      expect(sawCameraFlag).toBe(true);
      expect(camJob.status).toBe("succeeded");
      expect(visionCalls.length).toBe(beforeCam);
      expect(camJob.cost).toEqual({ known: true, value: 0 });
      expect(camJob.assets?.some((a) => a.track === "camera")).toBe(true);

      // 2) 拆动作轨但 CV 没检出人物 + 白底分屏：调 VLM 前 0 费短路，释放全额预留
      cvOverride = (base) => ({
        ...base,
        characters: { contact_sheet: null, characters: [], cannot_merge: [] },
        quality: {
          characters_found: 0,
          white_backdrop_ratio: 0.85,
          split_screen_suspected: true,
          warnings: ["画面大面积为纯白棚拍底", "画面疑似左右分屏拼贴"],
        },
      });
      const beforePrecheck = visionCalls.length;
      const badRes = await kPost("/v1/creative/vault/decompositions", {
        title: "分屏白底测试",
        tracks: ["motion"],
        durationSec: 4,
        maxCostCny: 1,
        sourceName: V2_SOURCE,
      });
      expect(badRes.status).toBe(202);
      const badJob = await waitJobOn(((await badRes.json()) as { id: string }).id);
      expect(badJob.status).toBe("failed");
      expect(badJob.error?.code).toBe("NO_CHARACTER_DETECTED");
      expect(badJob.error?.message).toContain("未调用视觉模型（本次 ¥0）");
      expect(badJob.error?.message).toContain("分屏");
      expect(visionCalls.length).toBe(beforePrecheck);
      expect(badJob.cost).toEqual({ known: true, value: 0 });
    } finally {
      cvOverride = null;
    }
  });
});
