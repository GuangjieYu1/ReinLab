// 42 · 浏览器端采样（design/prd/42-shared-vault-decompose.md §数据从哪里来 2）。
// 视频留在浏览器：这里只产出契约形状的数值与 1–6 张裸 base64 JPEG，原视频不上传。
// 依赖全部从同源 /vendor/vault/... 按需动态加载（MediaPipe WASM + .task、Kalidokit），不碰任何本机磁盘路径。
// 光流运镜算法移植自 motion-previs-studio 的 cameraMotion（金字塔 LK + RANSAC 相似变换），去掉原型的文件系统依赖。
import type { CameraKey, V3, VaultPose } from '../../../../../packages/contracts/src/vault';

const MP_BUNDLE = '/vendor/vault/mediapipe/vision_bundle.mjs';
const MP_WASM = '/vendor/vault/mediapipe/wasm';
const POSE_MODEL = '/vendor/vault/mediapipe/models/pose_landmarker_heavy.task';
const FACE_MODEL = '/vendor/vault/mediapipe/models/face_landmarker.task';
const KALIDOKIT = '/vendor/vault/kalidokit.es.js';
/** 同源示例视频（授权随应用分发）。 */
export const SAMPLE_VIDEO = '/vendor/vault/sample-harbor.mp4';

export type Progress = (ratio: number, note: string) => void;
/** 契约 Decompose.frames 的一项：jpegBase64 不带 data: 前缀。 */
export type SampleFrame = { frame: number; jpegBase64: string; face: { name: string; score: number }[] | null; energy: number };
export type Performance = { frames: SampleFrame[]; durationSec: number; faceFrames: number };

const FPS24 = 24;
const MAX_KEYS = 240;      // 契约：运镜与实测骨骼各至多 240 个时间点
const MAX_FRAMES = 6;      // 契约：首帧及拐点共 1–6 张
const MAX_EDGE = 480;      // 契约：长边 ≤480px
const MAX_DECODED = 256 * 1024;  // 契约：单张解码 ≤256 KiB
const MAX_BASE64 = 400_000;      // 契约：单张 base64 字符数上限

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : lo));
/** 24fps 帧号范围：0 .. ceil(durationSec*24)-1。 */
export const lastFrameOf = (durationSec: number) => Math.max(0, Math.ceil(durationSec * FPS24) - 1);

function videoEl(url: string) {
  const video = document.createElement('video');
  video.crossOrigin = 'anonymous'; video.muted = true; video.playsInline = true; video.preload = 'auto'; video.src = url;
  return video;
}
function release(video: HTMLVideoElement) {
  try { video.pause(); } catch { /* 已经停了 */ }
  video.removeAttribute('src'); video.src = '';
  try { video.load(); } catch { /* 忽略 */ }
  video.remove();
}
function metadata(video: HTMLVideoElement) {
  return new Promise<void>((resolve, reject) => {
    if (video.readyState >= 1 && Number.isFinite(video.duration)) return resolve();
    const ok = () => { off(); resolve(); }, bad = () => { off(); reject(new Error('读不出这个视频的元数据，换一个文件试试。')); };
    const off = () => { video.removeEventListener('loadedmetadata', ok); video.removeEventListener('error', bad); };
    video.addEventListener('loadedmetadata', ok); video.addEventListener('error', bad);
  });
}
function seek(video: HTMLVideoElement, sec: number) {
  return new Promise<void>((resolve, reject) => {
    const target = clamp(sec, 0, Math.max(0, (video.duration || 0) - 0.002));
    if (Math.abs(video.currentTime - target) < 0.008 && video.readyState >= 2) return resolve();
    const timer = setTimeout(() => { off(); resolve(); }, 2500);
    const ok = () => { off(); resolve(); }, bad = () => { off(); reject(new Error(`视频定位到 ${target.toFixed(2)} 秒失败。`)); };
    const off = () => { clearTimeout(timer); video.removeEventListener('seeked', ok); video.removeEventListener('error', bad); };
    video.addEventListener('seeked', ok); video.addEventListener('error', bad);
    video.currentTime = target;
  });
}
function aborted(signal?: AbortSignal) {
  if (signal?.aborted) throw Object.assign(new Error('采样已取消。'), { name: 'AbortError' });
}
async function openVideo(url: string) {
  const video = videoEl(url);
  await metadata(video);
  const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 1;
  return { video, duration };
}

/** 读时长（秒），提交拆解前给 durationSec 用。 */
export async function videoDuration(url: string) {
  const { video, duration } = await openVideo(url);
  release(video);
  return duration;
}

// ── 同源依赖按需加载（同一页只加载一次，失败允许重试） ──
// Vite 开发服会拦截指向 public/ 的原生 import() 并弹红框；通过 fetch + Blob URL 绕过开发期转译，开发与生产行为一致。
async function importPublicEsm(path: string): Promise<any> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const res = await fetch(path);
  if (!res.ok) throw new Error(`加载同源依赖失败（${res.status}）：${path}`);
  const blobUrl = URL.createObjectURL(new Blob([await res.text()], { type: 'text/javascript' }));
  try { return await import(/* @vite-ignore */ blobUrl); } finally { URL.revokeObjectURL(blobUrl); }
}

type Mp = any; // eslint-disable-line @typescript-eslint/no-explicit-any
let mpPromise: Promise<{ mp: Mp; vision: unknown }> | null = null;
function mediapipe() {
  mpPromise ??= (async () => {
    const mp = await importPublicEsm(MP_BUNDLE);
    return { mp, vision: await mp.FilesetResolver.forVisionTasks(MP_WASM) };
  })().catch(e => { mpPromise = null; throw e; });
  return mpPromise;
}
async function createTask(kind: 'PoseLandmarker' | 'FaceLandmarker', options: Record<string, unknown>, model: string) {
  const { mp, vision } = await mediapipe();
  let last: unknown = null;
  for (const delegate of ['GPU', 'CPU']) {
    try { return await mp[kind].createFromOptions(vision, { ...options, baseOptions: { modelAssetPath: model, delegate } }); }
    catch (e) { last = e; }
  }
  throw new Error(`MediaPipe ${kind} 没能初始化：${(last as Error)?.message ?? last}`);
}
let posePromise: Promise<Mp> | null = null, facePromise: Promise<Mp> | null = null, kalidokitPromise: Promise<Mp> | null = null;
const poseTask = () => (posePromise ??= createTask('PoseLandmarker', { runningMode: 'VIDEO', numPoses: 1, minPoseDetectionConfidence: .4, minPosePresenceConfidence: .4, minTrackingConfidence: .4 }, POSE_MODEL).catch(e => { posePromise = null; throw e; }));
const faceTask = () => (facePromise ??= createTask('FaceLandmarker', { runningMode: 'VIDEO', numFaces: 1, outputFaceBlendshapes: true, minFaceDetectionConfidence: .35, minFacePresenceConfidence: .35, minTrackingConfidence: .35 }, FACE_MODEL).catch(e => { facePromise = null; throw e; }));
const kalidokit = () => (kalidokitPromise ??= importPublicEsm(KALIDOKIT).catch(e => { kalidokitPromise = null; throw e; }));
// detectForVideo 要求时间戳在同一个任务上单调递增：每次扫描往后挪一整段。
let tsCursor = 1000;
const nextBase = (durationSec: number) => { const base = tsCursor; tsCursor += Math.ceil(durationSec * 1000) + 2000; return base; };

/** 按 24fps 帧号去重并保持严格升序（后来者同帧丢弃）。 */
function strictlyAscending<T extends { frame: number }>(xs: T[]) {
  const out: T[] = [];
  for (const x of xs) if (!out.length || x.frame > out[out.length - 1].frame) out.push(x);
  return out;
}
/** 采样时刻：总数 ≤ cap，覆盖首尾。 */
function sampleTimes(duration: number, fps: number, cap: number) {
  const n = clamp(Math.ceil(duration * fps), 1, cap);
  return Array.from({ length: n }, (_, i) => n === 1 ? 0 : Math.min((i / (n - 1)) * duration, Math.max(0, duration - 0.01)));
}
const frameAt = (sec: number, duration: number) => Math.min(lastFrameOf(duration), Math.max(0, Math.round(sec * FPS24)));
const r4 = (v: number) => Math.round(v * 1e4) / 1e4;

// ── 1. 光流运镜 → CameraKey[] ──
type Gray = { width: number; height: number; data: Float32Array };
type Match = { x0: number; y0: number; x1: number; y1: number };
type Similarity = { tx: number; ty: number; scale: number; rotation: number; inlierRatio: number };
const CORNERS = 150, LEVELS = 3, LK_WINDOW = 21, LK_ITER = 8, RANSAC_ITER = 220, RANSAC_PX = 1.6;

function toGray(img: ImageData): Gray {
  const out = new Float32Array(img.width * img.height);
  for (let i = 0, c = 0; i < img.data.length; i += 4, c++) out[c] = img.data[i] * .299 + img.data[i + 1] * .587 + img.data[i + 2] * .114;
  return { width: img.width, height: img.height, data: out };
}
function half(src: Gray): Gray {
  const w = Math.max(1, src.width >> 1), h = Math.max(1, src.height >> 1), data = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const sy = y * 2, sy1 = Math.min(sy + 1, src.height - 1);
    for (let x = 0; x < w; x++) {
      const sx = x * 2, sx1 = Math.min(sx + 1, src.width - 1);
      data[y * w + x] = (src.data[sy * src.width + sx] + src.data[sy * src.width + sx1] + src.data[sy1 * src.width + sx] + src.data[sy1 * src.width + sx1]) * .25;
    }
  }
  return { width: w, height: h, data };
}
function pyramid(base: Gray) { const p = [base]; for (let l = 1; l < LEVELS; l++) p.push(half(p[l - 1])); return p; }
function at(f: Gray, x: number, y: number) {
  const cx = clamp(x, 0, f.width - 1.001), cy = clamp(y, 0, f.height - 1.001), x0 = Math.floor(cx), y0 = Math.floor(cy), fx = cx - x0, fy = cy - y0, w = f.width;
  return f.data[y0 * w + x0] * (1 - fx) * (1 - fy) + f.data[y0 * w + x0 + 1] * fx * (1 - fy) + f.data[(y0 + 1) * w + x0] * (1 - fx) * fy + f.data[(y0 + 1) * w + x0 + 1] * fx * fy;
}
function minEigen(f: Gray, x: number, y: number) {
  let ixx = 0, iyy = 0, ixy = 0;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const gx = at(f, x + dx + 1, y + dy) - at(f, x + dx - 1, y + dy), gy = at(f, x + dx, y + dy + 1) - at(f, x + dx, y + dy - 1);
    ixx += gx * gx; iyy += gy * gy; ixy += gx * gy;
  }
  const tr = ixx + iyy, det = ixx * iyy - ixy * ixy;
  return (tr - Math.sqrt(Math.max(0, tr * tr - 4 * det))) / 2;
}
/** 角点偏向画面边缘：主体多在中间，边缘更能代表机位运动。 */
function corners(f: Gray) {
  const { width: w, height: h } = f, scored: { x: number; y: number; s: number }[] = [];
  for (let y = 3; y < h - 3; y++) for (let x = 3; x < w - 3; x++) {
    const s = minEigen(f, x, y); if (s <= 0) continue;
    const edge = Math.max(Math.abs(x / w - .5), Math.abs(y / h - .5)) * 2;
    scored.push({ x, y, s: s * (edge > .45 ? 1.25 : .5) });
  }
  scored.sort((a, b) => b.s - a.s || a.y - b.y || a.x - b.x);
  const cell = Math.max(3, Math.round(Math.min(w, h) / 18)), cols = Math.ceil(w / cell), rows = Math.ceil(h / cell), used = new Uint8Array(cols * rows);
  const out: { x: number; y: number }[] = [];
  for (const c of scored) {
    const cx = Math.floor(c.x / cell), cy = Math.floor(c.y / cell);
    let near = false;
    for (let gy = -1; gy <= 1 && !near; gy++) for (let gx = -1; gx <= 1; gx++) { const nx = cx + gx, ny = cy + gy; if (nx >= 0 && ny >= 0 && nx < cols && ny < rows && used[ny * cols + nx]) { near = true; break; } }
    if (near) continue;
    used[cy * cols + cx] = 1; out.push({ x: c.x, y: c.y });
    if (out.length >= CORNERS) break;
  }
  return out;
}
/** 金字塔 Lucas–Kanade 跟踪。 */
function track(prev: Gray[], next: Gray[], pts: { x: number; y: number }[]) {
  const out: Match[] = [], levels = Math.min(prev.length, next.length), r = (LK_WINDOW - 1) / 2;
  for (const p of pts) {
    let fx = 0, fy = 0, lost = false;
    for (let l = levels - 1; l >= 0 && !lost; l--) {
      const s = 1 << l, px = p.x / s, py = p.y / s, A = prev[l], B = next[l];
      if (l === levels - 1) { fx = 0; fy = 0; } else { fx *= 2; fy *= 2; }
      for (let it = 0; it < LK_ITER; it++) {
        let gxx = 0, gyy = 0, gxy = 0, ex = 0, ey = 0;
        for (let wy = -r; wy <= r; wy++) for (let wx = -r; wx <= r; wx++) {
          const sx = px + wx, sy = py + wy;
          const ix = (at(A, sx + 1, sy) - at(A, sx - 1, sy)) * .5, iy = (at(A, sx, sy + 1) - at(A, sx, sy - 1)) * .5, dt = at(B, sx + fx, sy + fy) - at(A, sx, sy);
          gxx += ix * ix; gyy += iy * iy; gxy += ix * iy; ex += ix * dt; ey += iy * dt;
        }
        const det = gxx * gyy - gxy * gxy;
        if (Math.abs(det) < 1e-6) { lost = true; break; }
        const dx = -(gyy * ex - gxy * ey) / det, dy = -(gxx * ey - gxy * ex) / det;
        fx += dx; fy += dy;
        if (dx * dx + dy * dy < 1e-4) break;
      }
    }
    if (lost) continue;
    const nx = p.x + fx, ny = p.y + fy, maxFlow = Math.min(prev[0].width, prev[0].height) * .5;
    if (nx < 0 || ny < 0 || nx >= prev[0].width || ny >= prev[0].height || Math.abs(fx) > maxFlow || Math.abs(fy) > maxFlow) continue;
    out.push({ x0: p.x, y0: p.y, x1: nx, y1: ny });
  }
  return out;
}
function fromTwo(a: Match, b: Match): Similarity | null {
  const dx0 = b.x0 - a.x0, dy0 = b.y0 - a.y0, dx1 = b.x1 - a.x1, dy1 = b.y1 - a.y1, l2 = dx0 * dx0 + dy0 * dy0;
  if (l2 < 1e-6) return null;
  const c = (dx1 * dx0 + dy1 * dy0) / l2, s = (dy1 * dx0 - dx1 * dy0) / l2, scale = Math.hypot(c, s);
  if (scale < 1e-6) return null;
  return { tx: a.x1 - (c * a.x0 - s * a.y0), ty: a.y1 - (s * a.x0 + c * a.y0), scale, rotation: Math.atan2(s, c), inlierRatio: 0 };
}
function residual2(m: Similarity, p: Match) {
  const c = m.scale * Math.cos(m.rotation), s = m.scale * Math.sin(m.rotation);
  const ex = c * p.x0 - s * p.y0 + m.tx - p.x1, ey = s * p.x0 + c * p.y0 + m.ty - p.y1;
  return ex * ex + ey * ey;
}
function leastSquares(ms: Match[]): Similarity {
  const n = ms.length; let mx0 = 0, my0 = 0, mx1 = 0, my1 = 0;
  for (const m of ms) { mx0 += m.x0; my0 += m.y0; mx1 += m.x1; my1 += m.y1; }
  mx0 /= n; my0 /= n; mx1 /= n; my1 /= n;
  let sxx = 0, syy = 0, sxy = 0, syx = 0, v0 = 0;
  for (const m of ms) { const ax = m.x0 - mx0, ay = m.y0 - my0, bx = m.x1 - mx1, by = m.y1 - my1; sxx += ax * bx; syy += ay * by; sxy += ax * by; syx += ay * bx; v0 += ax * ax + ay * ay; }
  const num = sxy - syx, den = sxx + syy, rotation = Math.atan2(num, den), scale = v0 > 1e-6 ? Math.hypot(num, den) / v0 : 1;
  const c = scale * Math.cos(rotation), s = scale * Math.sin(rotation);
  return { tx: mx1 - (c * mx0 - s * my0), ty: my1 - (s * mx0 + c * my0), scale, rotation, inlierRatio: 1 };
}
function lcg(seed: number) { let st = seed >>> 0; return () => { st = (Math.imul(st, 1103515245) + 12345) & 0x7fffffff; return st / 0x80000000; }; }
/** RANSAC 相似变换：平移、缩放（推拉）、旋转（滚转）。种子固定，同一视频结果可复现。 */
function similarity(ms: Match[], w: number, h: number): Similarity {
  if (ms.length < 3) return { tx: 0, ty: 0, scale: 1, rotation: 0, inlierRatio: ms.length ? .15 : 0 };
  const rand = lcg(2654435769), n = ms.length, th2 = RANSAC_PX * RANSAC_PX;
  let best: number[] = [];
  for (let it = 0; it < RANSAC_ITER; it++) {
    const i = Math.floor(rand() * n); let j = Math.floor(rand() * n); if (j === i) j = (j + 1) % n;
    const m = fromTwo(ms[i], ms[j]); if (!m) continue;
    const inl: number[] = []; for (let k = 0; k < n; k++) if (residual2(m, ms[k]) <= th2) inl.push(k);
    if (inl.length > best.length) best = inl;
  }
  if (best.length < 3) {
    const med = (xs: number[]) => { xs.sort((a, b) => a - b); const m = xs.length >> 1; return xs.length % 2 ? xs[m] : (xs[m - 1] + xs[m]) / 2; };
    return { tx: med(ms.map(m => m.x1 - m.x0)), ty: med(ms.map(m => m.y1 - m.y0)), scale: 1, rotation: 0, inlierRatio: .2 };
  }
  const r = leastSquares(best.map(k => ms[k])), maxT = Math.max(w, h) * .6;
  return { tx: clamp(r.tx, -maxT, maxT), ty: clamp(r.ty, -maxT, maxT), scale: clamp(r.scale, .8, 1.25), rotation: clamp(r.rotation, -.2, .2), inlierRatio: best.length / n };
}

/**
 * 光流估计机位：画面整体右移 = 镜头左摇；缩放 >1 = 前推。
 * 输出 Three.js 右手系、Y 向上、相对单位：起点 (0,1.5,4) 看向 (0,1,0)，
 * 摇/俯仰按假定水平 60° 视场换成角度，推拉沿视线移动。滚转无法用 position/target 表达，丢弃。
 */
export async function sampleCamera(url: string, opts: { fps?: number; signal?: AbortSignal; onProgress?: Progress } = {}): Promise<CameraKey[]> {
  const { video, duration } = await openVideo(url);
  try {
    const times = sampleTimes(duration, clamp(opts.fps ?? 8, 2, 12), MAX_KEYS);
    const vw = video.videoWidth || 640, vh = video.videoHeight || 360, edge = 192;
    const w = vw >= vh ? edge : Math.max(48, Math.round(vw / vh * edge)), h = vw >= vh ? Math.max(48, Math.round(vh / vw * edge)) : edge;
    const canvas = document.createElement('canvas'); canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('浏览器没给出画布，没法做光流。');
    const hfov = Math.PI / 3, vfov = 2 * Math.atan(Math.tan(hfov / 2) * h / w);
    const start: V3 = [0, 1.5, 4], look: V3 = [0, 1, 0];
    const d0 = Math.hypot(look[0] - start[0], look[1] - start[1], look[2] - start[2]);
    const yaw0 = Math.atan2(look[0] - start[0], -(look[2] - start[2])), pitch0 = Math.asin((look[1] - start[1]) / d0);
    let prev: Gray[] | null = null, cx = 0, cy = 0, zoom = 1;
    const keys: CameraKey[] = [];
    for (let i = 0; i < times.length; i++) {
      aborted(opts.signal);
      await seek(video, times[i]);
      ctx.drawImage(video, 0, 0, w, h);
      const pyr = pyramid(toGray(ctx.getImageData(0, 0, w, h)));
      if (prev) { const s = similarity(track(prev, pyr, corners(prev[0])), w, h); cx += s.tx; cy += s.ty; zoom *= s.scale; }
      prev = pyr;
      const yaw = yaw0 - (cx / w) * hfov, pitch = clamp(pitch0 + (cy / h) * vfov, -1.4, 1.4);
      const dir: V3 = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)];
      const push = d0 - d0 / clamp(zoom, .25, 4);
      const pos: V3 = [start[0] + dir[0] * push, start[1] + dir[1] * push, start[2] + dir[2] * push];
      keys.push({ frame: frameAt(times[i], duration), position: pos.map(r4) as V3, target: [pos[0] + dir[0] * d0, pos[1] + dir[1] * d0, pos[2] + dir[2] * d0].map(r4) as V3 });
      opts.onProgress?.((i + 1) / times.length, `光流运镜 ${i + 1}/${times.length}`);
    }
    return strictlyAscending(keys);
  } finally { release(video); }
}

// ── 2. MediaPipe Heavy + Kalidokit → VaultPose[] ──
/** 预览人偶与服务端认的骨名（局部 XYZ 弧度）。 */
export const POSE_BONES = ['spine', 'head', 'rightArm', 'rightForeArm', 'leftArm', 'leftForeArm', 'rightUpLeg', 'rightLeg', 'leftUpLeg', 'leftLeg'] as const;
type Bone = typeof POSE_BONES[number];

/** One-Euro 低通（Casiez 等）：去抖不拖尾。 */
class OneEuro {
  private prev: number | null = null; private dPrev = 0;
  constructor(private freq: number, private minCutoff = .9, private beta = .03, private dCutoff = 1) { this.freq = Math.max(1, freq); }
  private alpha(cutoff: number) { const tau = 1 / (2 * Math.PI * Math.max(1e-4, cutoff)); return 1 / (1 + tau * this.freq); }
  filter(x: number) {
    if (this.prev === null) { this.prev = x; return x; }
    const dx = (x - this.prev) * this.freq, aD = this.alpha(this.dCutoff), dHat = aD * dx + (1 - aD) * this.dPrev;
    const a = this.alpha(this.minCutoff + this.beta * Math.abs(dHat)), xHat = a * x + (1 - a) * this.prev;
    this.prev = xHat; this.dPrev = dHat; return xHat;
  }
}
type Lm = { x: number; y: number; z: number; visibility?: number };
const vis = (lms: Lm[], i: number) => typeof lms[i]?.visibility === 'number' ? lms[i].visibility! : 0;
function bodyScore(lms: Lm[]) {
  let sum = 0, n = 0;
  for (const i of [0, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28]) if (lms[i]) { sum += typeof lms[i].visibility === 'number' ? lms[i].visibility! : .7; n++; }
  return n ? sum / n : 0;
}
type Euler3 = { x: number; y: number; z: number };

/**
 * Heavy 世界坐标 → Kalidokit Pose.solve → 按可见度逐关节取值、防左右肩一帧翻转、解剖活动范围限幅、
 * 每帧角速度 ≤0.34 rad、One-Euro 平滑。遮挡的肢体缓慢回到静止而不是跳变。
 */
export async function samplePoses(url: string, opts: { fps?: number; signal?: AbortSignal; onProgress?: Progress } = {}): Promise<VaultPose[]> {
  opts.onProgress?.(0, '加载 MediaPipe Heavy（约 30 MB）与 Kalidokit…');
  const [task, kd] = await Promise.all([poseTask(), kalidokit()]);
  const solver = kd.Pose ?? kd.default?.Pose;
  if (!solver?.solve) throw new Error('Kalidokit 没加载成功。');
  const { video, duration } = await openVideo(url);
  try {
    const times = sampleTimes(duration, clamp(opts.fps ?? 10, 2, 24), MAX_KEYS);
    const rate = times.length / duration, base = nextBase(duration);
    const filters = Object.fromEntries(POSE_BONES.map(b => [b, [0, 1, 2].map(() => new OneEuro(rate))])) as Record<Bone, OneEuro[]>;
    const prev = Object.fromEntries(POSE_BONES.map(b => [b, [0, 0, 0]])) as Record<Bone, V3>;
    let shSign: number | null = null, detected = 0;
    const out: VaultPose[] = [];
    for (let i = 0; i < times.length; i++) {
      aborted(opts.signal);
      const t = times[i];
      await seek(video, t);
      const res = task.detectForVideo(video, base + Math.round(t * 1000) + i);
      const wl: Lm[] | null = res.worldLandmarks?.[0] ?? null, lms: Lm[] | null = res.landmarks?.[0] ?? null;
      const target = Object.fromEntries(POSE_BONES.map(b => [b, prev[b].map(v => v * .86)])) as Record<Bone, V3>;
      if (wl && lms && bodyScore(lms) >= .35) {
        const dx = lms[11].x - lms[12].x, sign: number | null = Math.abs(dx) > .04 ? (dx >= 0 ? 1 : -1) : shSign;
        const flip = shSign !== null && sign !== null && sign !== shSign && Math.abs(dx) > .07;
        if (!flip) {
          if (sign !== null) shSign = sign;
          const rig = solver.solve(wl, lms, { runtime: 'mediapipe', video, enableLegs: true }) as Record<string, Euler3> | undefined;
          if (rig) {
            detected++;
            if (rig.Spine && vis(lms, 11) > .45 && vis(lms, 12) > .45) target.spine = [clamp(rig.Spine.x * .65, -.3, .45), clamp(rig.Spine.y * .55, -.45, .45), clamp(rig.Spine.z * .55, -.35, .35)];
            if (rig.RightUpperArm && vis(lms, 12) > .5 && vis(lms, 14) > .5) target.rightArm = [clamp(-Math.abs(rig.RightUpperArm.y) * .65 + rig.RightUpperArm.x * .5, -1.65, .45), 0, clamp(rig.RightUpperArm.z + 1.15, -2.35, .25)];
            if (rig.RightLowerArm && vis(lms, 14) > .5 && vis(lms, 16) > .5) { const bend = clamp(Math.hypot(rig.RightLowerArm.y || 0, rig.RightLowerArm.z || 0) * .85, .05, 2.05); target.rightForeArm = [-bend * .72, 0, -bend * .32]; }
            if (rig.LeftUpperArm && vis(lms, 11) > .5 && vis(lms, 13) > .5) target.leftArm = [clamp(-Math.abs(rig.LeftUpperArm.y) * .65 + rig.LeftUpperArm.x * .5, -1.65, .45), 0, clamp(rig.LeftUpperArm.z - 1.15, -.25, 2.35)];
            if (rig.LeftLowerArm && vis(lms, 13) > .5 && vis(lms, 15) > .5) { const bend = clamp(Math.hypot(rig.LeftLowerArm.y || 0, rig.LeftLowerArm.z || 0) * .85, .05, 2.05); target.leftForeArm = [-bend * .72, 0, bend * .32]; }
            // 腿要求可见度 ≥0.62：长衣下摆遮住时不乱抖；膝只沿 X 单轴弯。
            if (rig.RightUpperLeg && vis(lms, 24) > .62 && vis(lms, 26) > .62) target.rightUpLeg = [clamp(-Math.abs(rig.RightUpperLeg.x) * .75, -1.25, .35), 0, clamp(rig.RightUpperLeg.z * .45, -.4, .2)];
            if (rig.RightLowerLeg && vis(lms, 26) > .62 && vis(lms, 28) > .62) target.rightLeg = [clamp(Math.abs(rig.RightLowerLeg.x) * .85, 0, 1.7), 0, 0];
            if (rig.LeftUpperLeg && vis(lms, 23) > .62 && vis(lms, 25) > .62) target.leftUpLeg = [clamp(-Math.abs(rig.LeftUpperLeg.x) * .75, -1.25, .35), 0, clamp(rig.LeftUpperLeg.z * .45, -.2, .4)];
            if (rig.LeftLowerLeg && vis(lms, 25) > .62 && vis(lms, 27) > .62) target.leftLeg = [clamp(Math.abs(rig.LeftLowerLeg.x) * .85, 0, 1.7), 0, 0];
          }
        }
      }
      const euler: Record<string, V3> = {};
      for (const b of POSE_BONES) {
        const v = [0, 1, 2].map(ax => r4(filters[b][ax].filter(prev[b][ax] + clamp(target[b][ax] - prev[b][ax], -.34, .34)))) as V3;
        prev[b] = v; euler[b] = v;
      }
      out.push({ frame: frameAt(t, duration), euler });
      opts.onProgress?.((i + 1) / times.length, `Heavy + Kalidokit 解算 ${i + 1}/${times.length}`);
    }
    if (!detected) throw new Error('整段视频里都没认出人体，换一段人物完整入镜的视频，或不选实测动作。');
    return strictlyAscending(out);
  } finally { release(video); }
}

// ── 3. 动作能量拐点 + FaceLandmarker 52 维 ARKit 系数 → 1–6 张帧图 ──
/** 拐点打分时看的表情通道（AU 变化量）。 */
const AU_KEYS = ['browInnerUp', 'browDownLeft', 'browDownRight', 'browOuterUpLeft', 'browOuterUpRight', 'eyeSquintLeft', 'eyeSquintRight', 'eyeWideLeft', 'eyeWideRight', 'eyeBlinkLeft', 'eyeBlinkRight', 'jawOpen', 'mouthSmileLeft', 'mouthSmileRight', 'mouthFrownLeft', 'mouthFrownRight', 'mouthPucker', 'mouthPressLeft', 'mouthPressRight', 'noseSneerLeft', 'noseSneerRight', 'cheekSquintLeft', 'cheekSquintRight'];

function blobOf(canvas: HTMLCanvasElement, quality: number) {
  return new Promise<Blob>((resolve, reject) => canvas.toBlob(b => b ? resolve(b) : reject(new Error('帧图编码失败。')), 'image/jpeg', quality));
}
function base64Of(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => { const s = String(r.result); resolve(s.slice(s.indexOf(',') + 1)); };
    r.onerror = () => reject(new Error('帧图读取失败。'));
    r.readAsDataURL(blob);
  });
}
/** 裸 base64 JPEG：先按 0.82 编码，超过 256 KiB 或 400,000 字符就逐级降质量。 */
async function jpeg(canvas: HTMLCanvasElement) {
  for (const q of [.82, .72, .6, .48, .36]) {
    const blob = await blobOf(canvas, q);
    if (blob.size > MAX_DECODED) continue;
    const b64 = await base64Of(blob);
    if (b64.length <= MAX_BASE64) return b64;
  }
  throw new Error('帧图压不到 256 KiB 以内。');
}

/**
 * 约 6fps 扫描：画面亮度差 = 动作能量；有脸时再叠 AU 变化量。
 * 固定首尾两帧，其余按拐点分数从高到低、间隔足够远地选，凑满 maxFrames（≤6）张；太静的视频均匀补帧。
 * withFace=false（没选表演轨）时不加载 FaceLandmarker，face 一律 null。
 */
export async function samplePerformance(url: string, opts: { withFace: boolean; maxFrames?: number; signal?: AbortSignal; onProgress?: Progress }): Promise<Performance> {
  let face: Mp = null;
  if (opts.withFace) {
    opts.onProgress?.(0, '加载 FaceLandmarker（52 维表情系数）…');
    try { face = await faceTask(); } catch { face = null; } // 加载不了就只按动作能量选帧，face 全为 null
  }
  const { video, duration } = await openVideo(url);
  try {
    const want = clamp(opts.maxFrames ?? MAX_FRAMES, 1, MAX_FRAMES);
    const times = sampleTimes(duration, 6, 36), base = nextBase(duration);
    const small = document.createElement('canvas'); small.width = 64; small.height = 36;
    const sctx = small.getContext('2d', { willReadFrequently: true });
    if (!sctx) throw new Error('浏览器没给出画布。');
    let prevPx: Uint8ClampedArray | null = null, prevAu: Record<string, number> | null = null;
    const line: { i: number; t: number; frame: number; energy: number; score: number; face: SampleFrame['face'] }[] = [];
    for (let i = 0; i < times.length; i++) {
      aborted(opts.signal);
      const t = times[i];
      await seek(video, t);
      sctx.drawImage(video, 0, 0, 64, 36);
      const px = sctx.getImageData(0, 0, 64, 36).data;
      let energy = 0;
      if (prevPx) { let d = 0; for (let p = 0; p < px.length; p += 4) d += Math.abs(px[p] - prevPx[p]) + Math.abs(px[p + 1] - prevPx[p + 1]) + Math.abs(px[p + 2] - prevPx[p + 2]); energy = Math.min(1, d / (64 * 36 * 3 * 45)); }
      prevPx = new Uint8ClampedArray(px);
      let shapes: SampleFrame['face'] = null, au = 0;
      if (face) {
        try {
          const cats = face.detectForVideo(video, base + Math.round(t * 1000) + i).faceBlendshapes?.[0]?.categories as { categoryName: string; score: number }[] | undefined;
          if (cats?.length) {
            shapes = cats.filter(c => c.categoryName).slice(0, 52).map(c => ({ name: c.categoryName.slice(0, 40), score: r4(clamp(c.score, 0, 1)) }));
            const map = Object.fromEntries(shapes.map(s => [s.name, s.score]));
            if (prevAu) au = Math.min(1, AU_KEYS.reduce((s, k) => s + Math.abs((map[k] ?? 0) - (prevAu![k] ?? 0)), 0) / 2.2);
            prevAu = map;
          }
        } catch { /* 单帧检测失败按未检出算 */ }
      }
      line.push({ i, t, frame: frameAt(t, duration), energy: r4(energy), score: energy * .58 + au * .42 + (shapes ? .12 : 0), face: shapes });
      opts.onProgress?.((i + 1) / times.length * .8, `动作能量与表情扫描 ${i + 1}/${times.length}`);
    }
    const picked = new Set<number>([0]);
    if (want > 1 && line.length > 1) picked.add(line.length - 1);
    const gap = Math.max(1, Math.floor(line.length / (want + 1)));
    for (const c of line.slice(1, -1).sort((a, b) => b.score - a.score)) {
      if (picked.size >= want) break;
      if (![...picked].some(k => Math.abs(k - c.i) < gap)) picked.add(c.i);
    }
    while (picked.size < Math.min(want, line.length)) {
      let best = -1, dist = -1;
      for (let i = 1; i < line.length - 1; i++) { if (picked.has(i)) continue; const d = Math.min(...[...picked].map(s => Math.abs(s - i))); if (d > dist) { dist = d; best = i; } }
      if (best < 0) break;
      picked.add(best);
    }
    const vw = video.videoWidth || 640, vh = video.videoHeight || 360, k = Math.min(1, MAX_EDGE / Math.max(vw, vh));
    const cap = document.createElement('canvas'); cap.width = Math.max(1, Math.round(vw * k)); cap.height = Math.max(1, Math.round(vh * k));
    const cctx = cap.getContext('2d');
    if (!cctx) throw new Error('浏览器没给出画布。');
    const chosen = strictlyAscending([...picked].sort((a, b) => a - b).map(i => line[i]));
    const frames: SampleFrame[] = [];
    for (let n = 0; n < chosen.length; n++) {
      aborted(opts.signal);
      const c = chosen[n];
      await seek(video, c.t);
      cctx.drawImage(video, 0, 0, cap.width, cap.height);
      frames.push({ frame: c.frame, jpegBase64: await jpeg(cap), face: c.face, energy: c.energy });
      opts.onProgress?.(.8 + (n + 1) / chosen.length * .2, `提取拐点帧 F${c.frame}`);
    }
    return { frames, durationSec: duration, faceFrames: frames.filter(f => f.face).length };
  } finally { release(video); }
}
