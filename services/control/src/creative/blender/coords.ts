/**
 * PRD 51 §2：Three.js（右手 Y-up，米）↔ Blender（右手 Z-up，米）精确换算。
 *
 * - C(x, y, z) = (x, -z, y)  （绕 +X 旋转 +90°）
 * - C⁻¹(X, Y, Z) = (X, Z, -Y)
 * - facing（度）：0 朝 Three -Z，90 朝 +X → Blender 前向 (sinθ, cosθ, 0)，外层根绕 +Z 旋 -θ
 * - fov（垂直角，度）→ Blender HORIZONTAL sensor fit（sensor_width=36mm）焦距 lens（mm）
 */

import type { StageNavGrid, StageObstacle, V3, WaypointInput } from '@reinlab/contracts';
import { decodeNavGrid, springArmEye } from '../stage-nav';

const DEG = Math.PI / 180;
const SENSOR_WIDTH_MM = 36;

export const threeToBlender = ([x, y, z]: V3): V3 => [x, -z, y];

export const blenderToThree = ([x, y, z]: V3): V3 => [x, z, -y];

/** Three facing（度，0 = -Z，顺时针）→ Blender 外层根绕 +Z 旋转弧度（模型已对齐 +Y 前向）。 */
export const threeFacingToBlenderRotZ = (facingDeg: number): number => -(facingDeg * DEG);

/** Three 垂直 FOV（度）+ 画面宽高比 aspect（默认 16/9）→ Blender 水平 36mm sensor 焦距（mm）。 */
export const threeFovToBlenderLensMm = (verticalFovDeg: number, aspect = 16 / 9): number => {
  const clamped = Math.max(5, Math.min(165, verticalFovDeg));
  const vRad = clamped * DEG;
  const tanHalfH = aspect * Math.tan(vRad / 2);
  return SENSOR_WIDTH_MM / (2 * tanHalfH);
};

/** 逆推：Blender 36mm 水平 sensor 焦距（mm）→ Three 垂直 FOV（度）。 */
export const blenderLensMmToThreeFov = (lensMm: number, aspect = 16 / 9): number => {
  const safeLens = Math.max(1, lensMm);
  const vRad = 2 * Math.atan(SENSOR_WIDTH_MM / (2 * safeLens * aspect));
  return vRad / DEG;
};

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const len = (v: V3): number => Math.hypot(v[0], v[1], v[2]);
const norm = (v: V3): V3 => {
  const l = len(v);
  return l > 1e-8 ? [v[0] / l, v[1] / l, v[2] / l] : [0, 0, 1];
};

export type BlenderCameraFrame = {
  /** Blender 世界坐标下的相机位置 C(eye) */
  location: V3;
  /** Blender 世界 3×3 正交相机旋转矩阵（按行存：[[r00,r01,r02],[r10,r11,r12],[r20,r21,r22]]） */
  matrix3: [V3, V3, V3];
  /** Blender 水平 36mm sensor 焦距（mm） */
  lensMm: number;
  /** 物理景深自动追焦距离（米，跟随人物或看向点） */
  focusDistance?: number;
};

/**
 * 与 Three.js `camera.lookAt(target)` 严格一致的 Blender 相机世界位姿（含正俯视奇异角兜底）。
 * Three 相机局部：-Z 指向 target，+Y 尽量朝世界 +Y；换基到 Blender 即每列乘 C。
 */
export function threeCameraToBlender(eye: V3, target: V3, fovDeg: number, aspect = 16 / 9): BlenderCameraFrame {
  const zThree = norm(sub(eye, target)); // Three 局部 +Z（从 target 指向 eye）
  if (len(sub(eye, target)) < 1e-6) {
    throw new Error('CAMERA_DEGENERATE: eye 与 target 重合，无法定朝向。');
  }
  // Three.js Matrix4.lookAt 在几乎垂直朝上/下时回退到 +Z 辅轴，这里同步复现
  const upThree: V3 = Math.abs(dot(zThree, [0, 1, 0])) > 0.9999 ? [0, 0, 1] : [0, 1, 0];
  const xThree = norm(cross(upThree, zThree));
  const yThree = norm(cross(zThree, xThree));

  const xB = threeToBlender(xThree);
  const yB = threeToBlender(yThree);
  const zB = threeToBlender(zThree);

  return {
    location: threeToBlender(eye),
    // 列向量 [xB, yB, zB] 写成行主序 3×3
    matrix3: [
      [xB[0], yB[0], zB[0]],
      [xB[1], yB[1], zB[1]],
      [xB[2], yB[2], zB[2]],
    ],
    lensMm: threeFovToBlenderLensMm(fovDeg, aspect),
  };
}

export type VaultCamKeyLike = { frame: number; position: V3; target: V3 };

const lerp3 = (a: V3, b: V3, t: number): V3 => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];
const smoothstep = (t: number): number => {
  const x = Math.max(0, Math.min(1, t));
  return x * x * (3 - 2 * x);
};
const rotateYThree = (v: V3, rad: number): V3 => {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [v[0] * c + v[2] * s, v[1], -v[0] * s + v[2] * c];
};

/** 清洗公共库运镜关键帧：按 frame 升序，同帧取最后一条（与 Viewport3/stage-assets 一致）。 */
export function cleanVaultCamKeys(keys?: VaultCamKeyLike[] | null): VaultCamKeyLike[] {
  if (!keys?.length) return [];
  const sorted = [...keys]
    .filter((k) => Number.isFinite(k.frame) && Array.isArray(k.position) && Array.isArray(k.target))
    .sort((a, b) => a.frame - b.frame);
  const dedup: VaultCamKeyLike[] = [];
  for (const k of sorted) {
    if (dedup.length && dedup[dedup.length - 1]!.frame === k.frame) dedup[dedup.length - 1] = k;
    else dedup.push(k);
  }
  return dedup;
}

const lerpDeg = (a: number, b: number, u: number): number => {
  let diff = ((b - a + 540) % 360) - 180;
  if (diff < -180) diff += 360;
  return a + diff * u;
};

const segYawDeg = (a: V3, b: V3, fallback: number): number => {
  const dx = b[0] - a[0];
  const dz = b[2] - a[2];
  return Math.hypot(dx, dz) > 0.04 ? (Math.atan2(dx, -dz) * 180) / Math.PI : fallback;
};

export type NormalizedStop = {
  at: V3;
  lookAt: V3 | null;
  pauseSec: number;
};

/** 解析 WaypointInput（兼容纯 V3 与 { at, lookAt, pauseSec }）。 */
export function waypointPosOf(wp: WaypointInput): V3 | null {
  if (Array.isArray(wp) && wp.length >= 3) return [wp[0], wp[1], wp[2]];
  if (wp && typeof wp === 'object' && 'at' in wp && Array.isArray(wp.at) && wp.at.length >= 3) {
    return [wp.at[0], wp.at[1], wp.at[2]];
  }
  return null;
}

/** 组装人物走位停驻序列（起点 at → 可选 waypoints（含看展停顿） → 终点 to），去重近邻点。 */
export function buildDollStops(input: {
  at: V3;
  to?: V3 | null;
  waypoints?: WaypointInput[] | null;
  ownsRootMotion?: boolean;
}): NormalizedStop[] {
  const atGround: V3 = [input.at[0], input.at[1] ?? 0, input.at[2]];
  if (input.ownsRootMotion) return [{ at: atGround, lookAt: null, pauseSec: 0 }];
  const stops: NormalizedStop[] = [{ at: atGround, lookAt: null, pauseSec: 0 }];
  const push = (pt: V3, lookAt: V3 | null, pauseSec: number) => {
    const p: V3 = [pt[0], pt[1] ?? atGround[1], pt[2]];
    const prev = stops[stops.length - 1]!;
    if (Math.hypot(p[0] - prev.at[0], p[2] - prev.at[2]) > 0.04) {
      stops.push({ at: p, lookAt, pauseSec: Math.max(0, Math.min(4, pauseSec)) });
    } else if (lookAt || pauseSec > 0) {
      if (lookAt) prev.lookAt = lookAt;
      if (pauseSec > prev.pauseSec) prev.pauseSec = Math.max(0, Math.min(4, pauseSec));
    }
  };
  if (Array.isArray(input.waypoints) && input.waypoints.length) {
    for (const wp of input.waypoints) {
      if (Array.isArray(wp)) {
        if (wp.length >= 3) push([wp[0], wp[1], wp[2]], null, 0);
      } else if (wp && typeof wp === 'object' && Array.isArray(wp.at) && wp.at.length >= 3) {
        const lookAt =
          Array.isArray(wp.lookAt) && wp.lookAt.length >= 3
            ? ([wp.lookAt[0], wp.lookAt[1], wp.lookAt[2]] as V3)
            : null;
        const pauseSec =
          typeof wp.pauseSec === 'number' && Number.isFinite(wp.pauseSec)
            ? wp.pauseSec
            : lookAt
              ? 1.0
              : 0;
        push([wp.at[0], wp.at[1], wp.at[2]], lookAt, pauseSec);
      }
    }
  }
  if (input.to) push(input.to, null, 0);
  return stops;
}

/** 兼容导出：返回走位折线坐标列表。 */
export function buildDollPath(input: {
  at: V3;
  to?: V3 | null;
  waypoints?: WaypointInput[] | null;
  ownsRootMotion?: boolean;
}): V3[] {
  return buildDollStops(input).map((s) => s.at);
}

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));
const wrapDeg = (d: number): number => {
  let x = ((d + 540) % 360) - 180;
  if (x < -180) x += 360;
  return x;
};
const lookPitchDeg = (from: V3, to: V3, eyeY = 1.55): number => {
  const horiz = Math.hypot(to[0] - from[0], to[2] - from[2]);
  if (horiz < 0.08) return 0;
  const dy = (to[1] ?? eyeY) - (from[1] + eyeY);
  return clamp((Math.atan2(dy, horiz) * 180) / Math.PI, -24, 38);
};

export type WaypointPoseSample = {
  pos: V3;
  yawDeg: number;
  walking: boolean;
  /** 相对躯干朝向的头部水平转角（度，正=右转，负=左转，±58°） */
  headYawDeg: number;
  /** 头部仰俯角（度，正=抬头仰望，负=低头俯看） */
  headPitchDeg: number;
  /** 相对骨盆的上身微转角（度） */
  torsoTwistDeg: number;
  /** 当前正在注视的展品/目标点（若有） */
  lookTarget: V3 | null;
};

/**
 * 统一人物位姿采样（Three.js 坐标系，支持直线 at→to、多拐点平滑转向 waypoints，以及停驻看展 lookAt + pauseSec + 预判转头表演）。
 * sampleDollFrames 与 sampleShotCameraFrames（含 chase/lead 跟拍）共享此函数。
 */
export function sampleWaypointPose(
  input: { at: V3; to?: V3 | null; waypoints?: WaypointInput[] | null; facing: number; ownsRootMotion?: boolean },
  tRaw: number,
  durationSec = 6,
): WaypointPoseSample {
  const t = Math.max(0, Math.min(1, tRaw));
  const stops = buildDollStops(input);
  if (stops.length < 2) {
    return { pos: stops[0]!.at, yawDeg: input.facing, walking: false, headYawDeg: 0, headPitchDeg: 0, torsoTwistDeg: 0, lookTarget: null };
  }
  const segLens: number[] = [];
  const segYaws: number[] = [];
  let totalLen = 0;
  for (let i = 0; i < stops.length - 1; i += 1) {
    const a = stops[i]!.at;
    const b = stops[i + 1]!.at;
    const l = Math.hypot(b[0] - a[0], b[2] - a[2]);
    segLens.push(l);
    segYaws.push(segYawDeg(a, b, input.facing));
    totalLen += l;
  }
  if (totalLen <= 0.05) {
    return { pos: stops[0]!.at, yawDeg: input.facing, walking: false, headYawDeg: 0, headPitchDeg: 0, torsoTwistDeg: 0, lookTarget: null };
  }

  const hasStops = stops.some((s) => s.pauseSec > 0.05);
  const walkEnd = stops.length > 2 ? (hasStops ? 0.92 : 0.78) : 0.7;
  const turnEnd = stops.length > 2 ? (hasStops ? 0.98 : 0.92) : 0.85;
  const lastPt = stops[stops.length - 1]!.at;
  const lastStop = stops[stops.length - 1]!;
  const lastLookYaw = lastStop.lookAt ? segYawDeg(lastStop.at, lastStop.lookAt, input.facing) : null;
  const lastYaw = lastLookYaw ?? segYaws[segYaws.length - 1] ?? input.facing;

  // 若无停顿点，保持原连续平滑弧长推进，同时在拐角前叠加自然预判转头
  if (!hasStops) {
    const cum: number[] = [0];
    for (const l of segLens) cum.push(cum[cum.length - 1]! + l);
    if (t <= walkEnd) {
      const u = smoothstep(t / walkEnd);
      const dist = u * totalLen;
      let seg = 0;
      while (seg < segYaws.length - 1 && cum[seg + 1]! < dist) seg += 1;
      const segLen = Math.max(1e-6, cum[seg + 1]! - cum[seg]!);
      const localU = Math.max(0, Math.min(1, (dist - cum[seg]!) / segLen));
      const pos = lerp3(stops[seg]!.at, stops[seg + 1]!.at, localU);
      let yaw = segYaws[seg]!;
      let headYawDeg = 0;
      if (seg < segYaws.length - 1 && localU > 0.65) {
        const leadW = smoothstep((localU - 0.65) / 0.35);
        const turnDelta = wrapDeg(segYaws[seg + 1]! - segYaws[seg]!);
        headYawDeg = clamp(turnDelta * 0.45 * leadW, -28, 28);
      }
      if (seg < segYaws.length - 1 && localU > 0.75) {
        yaw = lerpDeg(yaw, segYaws[seg + 1]!, ((localU - 0.75) / 0.25) * 0.5);
      } else if (seg > 0 && localU < 0.25) {
        yaw = lerpDeg(segYaws[seg - 1]!, yaw, 0.5 + (localU / 0.25) * 0.5);
      }
      return { pos, yawDeg: yaw, walking: true, headYawDeg, headPitchDeg: 0, torsoTwistDeg: headYawDeg * 0.32, lookTarget: null };
    }
    if (t <= turnEnd) {
      const u = smoothstep((t - walkEnd) / (turnEnd - walkEnd));
      return { pos: lastPt, yawDeg: lerpDeg(lastYaw, input.facing, u), walking: false, headYawDeg: 0, headPitchDeg: 0, torsoTwistDeg: 0, lookTarget: null };
    }
    return { pos: lastPt, yawDeg: input.facing, walking: false, headYawDeg: 0, headPitchDeg: 0, torsoTwistDeg: 0, lookTarget: null };
  }

  // 带展览点停顿的时间轴：将 [0, walkEnd] 按比例分给各段行走 + 各停驻点看展
  const safeDur = Math.max(2, durationSec);
  const rawPauseTotal = stops.reduce((acc, s) => acc + s.pauseSec, 0);
  const maxPauseTotal = safeDur * walkEnd * 0.48;
  const pauseScale = rawPauseTotal > maxPauseTotal ? maxPauseTotal / rawPauseTotal : 1;
  const pauseFracs = stops.map((s) => (s.pauseSec * pauseScale) / safeDur);
  const totalPauseFrac = pauseFracs.reduce((a, b) => a + b, 0);
  const walkBudget = Math.max(0.15, walkEnd - totalPauseFrac);

  type Span =
    | { kind: 'pause'; stopIdx: number; t0: number; t1: number }
    | { kind: 'walk'; segIdx: number; t0: number; t1: number };
  const spans: Span[] = [];
  let cursor = 0;
  for (let i = 0; i < stops.length; i += 1) {
    const pf = pauseFracs[i]!;
    if (pf > 1e-4) {
      spans.push({ kind: 'pause', stopIdx: i, t0: cursor, t1: cursor + pf });
      cursor += pf;
    }
    if (i < segLens.length) {
      const wf = walkBudget * (segLens[i]! / totalLen);
      spans.push({ kind: 'walk', segIdx: i, t0: cursor, t1: cursor + wf });
      cursor += wf;
    }
  }

  if (t <= cursor) {
    const active = spans.find((sp) => t >= sp.t0 && t <= sp.t1 + 1e-6) ?? spans[spans.length - 1]!;
    const u = active.t1 > active.t0 ? Math.max(0, Math.min(1, (t - active.t0) / (active.t1 - active.t0))) : 1;
    if (active.kind === 'pause') {
      const st = stops[active.stopIdx]!;
      const inYaw = active.stopIdx > 0 ? segYaws[active.stopIdx - 1]! : segYaws[0] ?? input.facing;
      const outYaw = active.stopIdx < segYaws.length ? segYaws[active.stopIdx]! : input.facing;
      const watchYaw = st.lookAt ? segYawDeg(st.at, st.lookAt, inYaw) : outYaw;
      // 身体转约 65% 朝向展品，剩余角度由头颈与上身自然补足（避免像木头桩子生硬整体旋转）
      const bodyWatchYaw = st.lookAt ? lerpDeg(inYaw, watchYaw, 0.65) : watchYaw;
      let yaw = bodyWatchYaw;
      let headYawDeg = 0;
      let headPitchDeg = 0;
      const targetPitch = st.lookAt ? lookPitchDeg(st.at, st.lookAt) : 0;
      if (u < 0.28) {
        const w = smoothstep(u / 0.28);
        yaw = lerpDeg(inYaw, bodyWatchYaw, w);
        const headDesired = st.lookAt ? clamp(wrapDeg(watchYaw - yaw), -58, 58) : 0;
        headYawDeg = headDesired * smoothstep(Math.min(1, u / 0.20));
        headPitchDeg = targetPitch * smoothstep(Math.min(1, u / 0.22));
      } else if (u > 0.74 && active.stopIdx < segYaws.length) {
        const w = smoothstep((u - 0.74) / 0.26);
        // 离开前头先回正并预看下一段前进方向，身体随后跟上
        yaw = lerpDeg(bodyWatchYaw, outYaw, w);
        const leadOut = clamp(wrapDeg(outYaw - yaw), -40, 40);
        const fromHead = st.lookAt ? clamp(wrapDeg(watchYaw - bodyWatchYaw), -58, 58) : 0;
        headYawDeg = fromHead * (1 - w) + leadOut * w * 0.5;
        headPitchDeg = targetPitch * (1 - w);
      } else {
        headYawDeg = st.lookAt ? clamp(wrapDeg(watchYaw - yaw), -58, 58) : 0;
        headPitchDeg = targetPitch;
      }
      return {
        pos: st.at,
        yawDeg: yaw,
        walking: false,
        headYawDeg,
        headPitchDeg,
        torsoTwistDeg: headYawDeg * 0.35,
        lookTarget: st.lookAt,
      };
    }
    const seg = active.segIdx;
    const pos = lerp3(stops[seg]!.at, stops[seg + 1]!.at, smoothstep(u));
    let yaw = segYaws[seg]!;
    let headYawDeg = 0;
    let headPitchDeg = 0;
    let lookTarget: V3 | null = null;
    if (seg < segYaws.length - 1 && pauseFracs[seg + 1]! <= 1e-4 && u > 0.75) {
      yaw = lerpDeg(yaw, segYaws[seg + 1]!, ((u - 0.75) / 0.25) * 0.5);
    } else if (seg > 0 && pauseFracs[seg]! <= 1e-4 && u < 0.25) {
      yaw = lerpDeg(segYaws[seg - 1]!, yaw, 0.5 + (u / 0.25) * 0.5);
    }
    // 预判看展：到达带 lookAt 的下一停驻点前约 0.6s（u >= 0.65），视线和头部先自然偏向展品
    const nextStop = stops[seg + 1];
    if (nextStop?.lookAt && u > 0.62) {
      const w = smoothstep((u - 0.62) / 0.38);
      const aimYaw = segYawDeg(pos, nextStop.lookAt, yaw);
      headYawDeg = clamp(wrapDeg(aimYaw - yaw), -52, 52) * w;
      headPitchDeg = lookPitchDeg(pos, nextStop.lookAt) * w;
      lookTarget = nextStop.lookAt;
    } else if (seg < segYaws.length - 1 && u > 0.68) {
      const w = smoothstep((u - 0.68) / 0.32);
      headYawDeg = clamp(wrapDeg(segYaws[seg + 1]! - yaw) * 0.4 * w, -26, 26);
    }
    return { pos, yawDeg: yaw, walking: true, headYawDeg, headPitchDeg, torsoTwistDeg: headYawDeg * 0.32, lookTarget };
  }
  if (t <= turnEnd) {
    const u = smoothstep((t - cursor) / Math.max(1e-4, turnEnd - cursor));
    const endPitch = lastStop.lookAt ? lookPitchDeg(lastPt, lastStop.lookAt) * (1 - u) : 0;
    return { pos: lastPt, yawDeg: lerpDeg(lastYaw, input.facing, u), walking: false, headYawDeg: 0, headPitchDeg: endPitch, torsoTwistDeg: 0, lookTarget: lastStop.lookAt };
  }
  return { pos: lastPt, yawDeg: input.facing, walking: false, headYawDeg: 0, headPitchDeg: 0, torsoTwistDeg: 0, lookTarget: null };
}

/** 商业电影构图偏移（三分线留白 / 过肩构图），保持 Three.js 与 Blender 渲染同源。 */
export function applyCameraFraming(
  eye: V3,
  target: V3,
  fovDeg: number,
  aspect: number,
  framing?: 'center' | 'left_third' | 'right_third' | 'ots_left' | 'ots_right' | null,
): { eye: V3; target: V3 } {
  if (!framing || framing === 'center') return { eye, target };
  const fwd = sub(target, eye);
  const dist = len(fwd);
  if (dist < 0.25) return { eye, target };
  const horizFwd: V3 = [fwd[0], 0, fwd[2]];
  const hLen = len(horizFwd);
  if (hLen < 0.05) return { eye, target };
  // Three.js 右手系：right = normalize(horizFwd × +Y)
  const right = norm(cross(horizFwd, [0, 1, 0]));
  const vRad = Math.max(5, Math.min(165, fovDeg || 45)) * DEG;
  const halfW = dist * aspect * Math.tan(vRad / 2);

  let eyeShift = 0;
  let tgtShift = 0;
  if (framing === 'left_third') tgtShift = 0.26 * halfW;
  else if (framing === 'right_third') tgtShift = -0.26 * halfW;
  else if (framing === 'ots_left') {
    eyeShift = -0.36;
    tgtShift = 0.20 * halfW;
  } else if (framing === 'ots_right') {
    eyeShift = 0.36;
    tgtShift = -0.20 * halfW;
  }
  return {
    eye: [eye[0] + right[0] * eyeShift, eye[1], eye[2] + right[2] * eyeShift],
    target: [target[0] + right[0] * tgtShift, target[1], target[2] + right[2] * tgtShift],
  };
}

/**
 * 沿人物走位折线构建弧长参数化走廊轨（用于电影斯坦尼康后跟 chase 与前引倒退 lead）：
 * - 摄影师沿人物实际走过的无穿模走廊滑行，过门洞与 90° 转角时自然顺着走廊拐弯，绝不甩 2.5m 刚性吊臂穿墙；
 * - 人物停下转头看展品时，相机保持沉稳匀速微移并轻缓带出展品，彻底消除看展甩头眩晕。
 */
function buildWalkTrail(stops: NormalizedStop[]) {
  const pts = stops.map((s) => s.at);
  const cum: number[] = [0];
  for (let i = 0; i < pts.length - 1; i += 1) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    cum.push(cum[cum.length - 1]! + Math.hypot(b[0] - a[0], b[2] - a[2]));
  }
  const totalLen = cum[cum.length - 1] ?? 0;

  const sampleAtArc = (s: number): { pos: V3; tangent: V3 } => {
    if (pts.length < 2 || totalLen < 0.05) {
      return { pos: pts[0] ?? [0, 0, 0], tangent: [0, 0, -1] };
    }
    if (s <= 0) {
      const a = pts[0]!;
      const b = pts[1]!;
      const l = Math.max(1e-5, Math.hypot(b[0] - a[0], b[2] - a[2]));
      const tan: V3 = [(b[0] - a[0]) / l, 0, (b[2] - a[2]) / l];
      return {
        pos: [a[0] + tan[0] * s, a[1], a[2] + tan[2] * s],
        tangent: tan,
      };
    }
    if (s >= totalLen) {
      const a = pts[pts.length - 2]!;
      const b = pts[pts.length - 1]!;
      const l = Math.max(1e-5, Math.hypot(b[0] - a[0], b[2] - a[2]));
      const tan: V3 = [(b[0] - a[0]) / l, 0, (b[2] - a[2]) / l];
      const extra = s - totalLen;
      return {
        pos: [b[0] + tan[0] * extra, b[1], b[2] + tan[2] * extra],
        tangent: tan,
      };
    }
    let seg = 0;
    while (seg < cum.length - 2 && cum[seg + 1]! < s) seg += 1;
    const segLen = Math.max(1e-5, cum[seg + 1]! - cum[seg]!);
    const u = clamp((s - cum[seg]!) / segLen, 0, 1);
    const a = pts[seg]!;
    const b = pts[seg + 1]!;
    const pos = lerp3(a, b, u);
    // 用前后各 0.35m 弦向算平滑切线，拐角处摄影师自然弧线过弯
    const sLo = Math.max(0, s - 0.35);
    const sHi = Math.min(totalLen, s + 0.35);
    const ptOf = (ss: number): V3 => {
      let k = 0;
      while (k < cum.length - 2 && cum[k + 1]! < ss) k += 1;
      const sl = Math.max(1e-5, cum[k + 1]! - cum[k]!);
      return lerp3(pts[k]!, pts[k + 1]!, clamp((ss - cum[k]!) / sl, 0, 1));
    };
    const pLo = ptOf(sLo);
    const pHi = ptOf(sHi);
    const tl = Math.hypot(pHi[0] - pLo[0], pHi[2] - pLo[2]);
    const tangent: V3 =
      tl > 1e-4
        ? [(pHi[0] - pLo[0]) / tl, 0, (pHi[2] - pLo[2]) / tl]
        : [(b[0] - a[0]) / segLen, 0, (b[2] - a[2]) / segLen];
    return { pos, tangent };
  };

  /** 把人物当前位置投影回折线累计弧长（单调近似，支持停驻与多拐点）。 */
  const arcOfPos = (pos: V3, hintS: number): number => {
    if (pts.length < 2 || totalLen < 0.05) return 0;
    let bestS = clamp(hintS, 0, totalLen);
    let bestD2 = Infinity;
    for (let i = 0; i < pts.length - 1; i += 1) {
      const a = pts[i]!;
      const b = pts[i + 1]!;
      const vx = b[0] - a[0];
      const vz = b[2] - a[2];
      const len2 = vx * vx + vz * vz;
      const u = len2 > 1e-6 ? clamp(((pos[0] - a[0]) * vx + (pos[2] - a[2]) * vz) / len2, 0, 1) : 0;
      const px = a[0] + vx * u;
      const pz = a[2] + vz * u;
      const candS = cum[i]! + Math.sqrt(len2) * u;
      const d2 = (pos[0] - px) ** 2 + (pos[2] - pz) ** 2 + (candS - hintS) ** 2 * 0.004;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestS = candS;
      }
    }
    return bestS;
  };

  return { totalLen, sampleAtArc, arcOfPos };
}

/** 零相位高斯轨迹平滑（保留首尾连续并校验可通行格，彻底消除单帧跳变与机械折角）。 */
function smoothTrajectory(
  pts: V3[],
  passes: number,
  navGrid?: StageNavGrid | null,
): V3[] {
  if (pts.length < 3 || passes <= 0) return pts;
  const grid = navGrid ? decodeNavGrid(navGrid) : null;
  let cur = pts.map((p) => [p[0], p[1], p[2]] as V3);
  for (let pass = 0; pass < passes; pass += 1) {
    const next = cur.map((p) => [p[0], p[1], p[2]] as V3);
    for (let i = 1; i < cur.length - 1; i += 1) {
      const a = cur[i - 1]!;
      const b = cur[i]!;
      const c = cur[i + 1]!;
      const cand: V3 = [
        a[0] * 0.22 + b[0] * 0.56 + c[0] * 0.22,
        a[1] * 0.22 + b[1] * 0.56 + c[1] * 0.22,
        a[2] * 0.22 + b[2] * 0.56 + c[2] * 0.22,
      ];
      if (grid && navGrid && cand[1] < navGrid.floorY + 2.8 && !grid.isWalkableXZ(cand[0], cand[2])) {
        next[i] = b;
      } else {
        next[i] = cand;
      }
    }
    cur = next;
  }
  return cur;
}

/**
 * PRD 51 §2.4 + 商业影视运镜引擎（走廊轨迹斯坦尼康）：逐帧采样 Blender 相机轨，与前端 Viewport3.tsx `camAt` 同源。
 * 核心升级：
 * - chase（背后斯坦尼康）：摄影师沿人物实际走过的无穿模走廊轨迹尾随（s_actor - followDist），过门洞与转角丝滑顺弯不甩臂穿墙；人物看展停顿时相机沉稳缓移并柔和带出展品。
 * - lead（前引倒退拍正脸）：摄影师沿人物前方走廊轨迹倒退滑行（s_actor + followDist）持续拍正脸神态。
 * - 全局零相位高斯轨迹平滑 + 时序连续防穿墙弹簧臂 + 物理景深自动追焦。
 */
export function sampleShotCameraFrames(
  camera: {
    eye: V3;
    target: V3;
    fov: number;
    end?: { eye: V3; target: V3 } | null;
    followEntityId?: string | null;
    followMode?: 'track' | 'look' | 'chase' | 'lead' | null;
    framing?: 'center' | 'left_third' | 'right_third' | 'ots_left' | 'ots_right' | null;
    damping?: number | null;
  },
  durationSec: number,
  vaultCamKeys?: VaultCamKeyLike[] | null,
  fps = 24,
  aspect = 16 / 9,
  followDoll?: { at: V3; to?: V3 | null; waypoints?: WaypointInput[] | null; facing?: number; ownsRootMotion?: boolean } | null,
  obstacles?: StageObstacle[] | null,
  navGrid?: StageNavGrid | null,
): BlenderCameraFrame[] {
  const n = Math.max(1, Math.round(Math.max(1, durationSec) * fps));
  const keys = cleanVaultCamKeys(vaultCamKeys);

  const followInput =
    camera.followEntityId && followDoll
      ? {
          at: [followDoll.at[0], followDoll.at[1] ?? 0, followDoll.at[2]] as V3,
          to: followDoll.to ?? null,
          waypoints: followDoll.waypoints ?? null,
          facing: followDoll.facing ?? 0,
          ownsRootMotion: Boolean(followDoll.ownsRootMotion),
        }
      : null;

  const followPoseAt = (t: number) => (followInput ? sampleWaypointPose(followInput, t, durationSec) : null);
  const followStart = followPoseAt(0);
  const followMode: 'track' | 'look' | 'chase' | 'lead' =
    camera.followMode === 'look'
      ? 'look'
      : camera.followMode === 'chase'
        ? 'chase'
        : camera.followMode === 'lead'
          ? 'lead'
          : 'track';

  // 若有走位路径，为 chase / lead 建走廊弧长轨迹
  const stops = followInput ? buildDollStops(followInput) : [];
  const trail = stops.length >= 2 ? buildWalkTrail(stops) : null;
  const hasTrailFollow = Boolean(trail && trail.totalLen > 0.3 && (followMode === 'chase' || followMode === 'lead'));

  // 计算斯坦尼康理想跟拍距离与自然人眼高度（不受极远/极近初始坐标干扰）
  const initDistRaw = followStart
    ? Math.hypot(camera.eye[0] - followStart.pos[0], camera.eye[2] - followStart.pos[2])
    : 2.35;
  const followDist = clamp(initDistRaw > 0.5 ? initDistRaw : 2.35, 1.95, 2.75);
  const camEyeY = clamp(camera.eye[1], 1.38, 2.05);
  const camTgtY = clamp(camera.target[1], 1.22, 1.62);
  // 轻微肩部偏置（避免叠加过多把人推向画面边缘）
  const latBias =
    camera.framing === 'left_third' || camera.framing === 'ots_right'
      ? 0.22
      : camera.framing === 'right_third' || camera.framing === 'ots_left'
        ? -0.22
        : followMode === 'lead'
          ? 0.35
          : 0.14;

  // 电影走廊斯坦尼康核心：先确定 100% 畅通、不断视线、绝不瞬移的平滑机位轨 finalEyes，
  // 再基于最终机位算黄金三分线与看展视线引导的 finalTargets，彻底消除甩臂穿墙、跨墙瞬移与主角出画。
  const grid = navGrid ? decodeNavGrid(navGrid) : null;
  const isEyeClear = (cand: V3, actorPos: V3, minDistM = 1.15): boolean => {
    if (Math.hypot(cand[0] - actorPos[0], cand[2] - actorPos[2]) < minDistM) return false;
    if (grid && navGrid && cand[1] < navGrid.floorY + 2.8) {
      if (!grid.isWalkableXZ(cand[0], cand[2])) return false;
      if (!grid.segmentClear(actorPos[0], actorPos[2], cand[0], cand[2])) return false;
      return true;
    }
    if (!navGrid && obstacles?.length) {
      const anchor: V3 = [actorPos[0], camTgtY, actorPos[2]];
      const safe = springArmEye(cand, anchor, obstacles, 0.3, null);
      if (Math.hypot(safe[0] - cand[0], safe[2] - cand[2]) > 0.25) return false;
    }
    return true;
  };

  // 为起止端找一个 100% 畅通且有完整视线的端位，直接拼入走廊轨首尾，实现整段单轨零接缝斯坦尼康滑行
  const findClearEndpointEye = (basePos: V3, dirTan: V3, sign: -1 | 1): V3 => {
    const baseDir: V3 = [dirTan[0] * sign, 0, dirTan[2] * sign];
    const angles = [0, 18, -18, 36, -36, 55, -55, 78, -78, 105, -105, 135, -135, 165, -165];
    const dists = [followDist, Math.max(1.85, followDist * 0.82), 1.6, 1.35];
    for (const d of dists) {
      for (const deg of angles) {
        const dir = rotateYThree(baseDir, deg * DEG);
        const cand: V3 = [basePos[0] + dir[0] * d, camEyeY, basePos[2] + dir[2] * d];
        if (isEyeClear(cand, basePos, Math.min(1.25, d * 0.85))) return cand;
      }
    }
    const fallback: V3 = [basePos[0] + baseDir[0] * 1.6, camEyeY, basePos[2] + baseDir[2] * 1.6];
    return obstacles?.length || navGrid ? springArmEye(fallback, [basePos[0], camTgtY, basePos[2]], obstacles, 0.35, navGrid) : fallback;
  };
  const startTrailEye: V3 | null =
    hasTrailFollow && trail
      ? findClearEndpointEye(stops[0]!.at, trail.sampleAtArc(0.1).tangent, followMode === 'chase' ? -1 : 1)
      : null;
  const endTrailEye: V3 | null =
    hasTrailFollow && trail
      ? findClearEndpointEye(
          stops[stops.length - 1]!.at,
          trail.sampleAtArc(Math.max(0, trail.totalLen - 0.1)).tangent,
          followMode === 'lead' ? 1 : -1,
        )
      : null;

  // 把起幅/落幅畅通端位拼成单条连续扩展走廊轨（chase 拼在起点前，lead 拼在终点后），彻底消除起点接缝与回头穿人
  const extStops: NormalizedStop[] = [...stops];
  let actorArcOffset = 0;
  if (hasTrailFollow && followMode === 'chase' && startTrailEye) {
    const pStart: V3 = [startTrailEye[0], stops[0]!.at[1], startTrailEye[2]];
    const d0 = Math.hypot(stops[0]!.at[0] - pStart[0], stops[0]!.at[2] - pStart[2]);
    if (d0 > 0.4) {
      extStops.unshift({ at: pStart, lookAt: null, pauseSec: 0 });
      actorArcOffset = d0;
    }
  } else if (hasTrailFollow && followMode === 'lead' && endTrailEye) {
    const pEnd: V3 = [endTrailEye[0], stops[stops.length - 1]!.at[1], endTrailEye[2]];
    const d1 = Math.hypot(pEnd[0] - stops[stops.length - 1]!.at[0], pEnd[2] - stops[stops.length - 1]!.at[2]);
    if (d1 > 0.4) {
      extStops.push({ at: pEnd, lookAt: null, pauseSec: 0 });
    }
  }
  const camTrail = hasTrailFollow ? buildWalkTrail(extStops) : null;

  let yawAlpha = 0;
  if (keys.length >= 2) {
    const k0 = keys[0]!;
    const sx = camera.target[0] - camera.eye[0];
    const sz = camera.target[2] - camera.eye[2];
    const kx = k0.target[0] - k0.position[0];
    const kz = k0.target[2] - k0.position[2];
    if (Math.hypot(sx, sz) >= 1e-4 && Math.hypot(kx, kz) >= 1e-4) {
      yawAlpha = Math.atan2(sx, sz) - Math.atan2(kx, kz);
    }
  }

  const poses: (WaypointPoseSample | null)[] = [];
  const rawEyes: V3[] = [];
  const baseTargets: V3[] = [];
  const anchors: V3[] = [];
  const focusPts: V3[] = [];
  let arcHint = 0;
  let prevSafeEye: V3 | null = null;
  let smoothFollowD = followDist;

  for (let i = 0; i < n; i += 1) {
    const t = n > 1 ? i / (n - 1) : 0;
    let eye: V3 = camera.eye;
    let target: V3 = camera.target;
    if (keys.length >= 2) {
      const k0 = keys[0]!;
      const kLast = keys[keys.length - 1]!;
      const f = k0.frame + t * (kLast.frame - k0.frame);
      let seg = 0;
      while (seg < keys.length - 2 && keys[seg + 1]!.frame < f) seg += 1;
      const a = keys[seg]!;
      const b = keys[seg + 1]!;
      const span = b.frame - a.frame;
      const u = span > 1e-6 ? Math.max(0, Math.min(1, (f - a.frame) / span)) : 0;
      const p = lerp3(a.position, b.position, u);
      const q = lerp3(a.target, b.target, u);
      const dp = rotateYThree(sub(p, k0.position), yawAlpha);
      const dq = rotateYThree(sub(q, k0.target), yawAlpha);
      eye = [camera.eye[0] + dp[0], camera.eye[1] + dp[1], camera.eye[2] + dp[2]];
      target = [camera.target[0] + dq[0], camera.target[1] + dq[1], camera.target[2] + dq[2]];
    } else if (keys.length === 0 && camera.end) {
      const s = smoothstep(t);
      eye = lerp3(camera.eye, camera.end.eye, s);
      target = lerp3(camera.target, camera.end.target, s);
    }

    const followPose = followPoseAt(t);
    poses.push(followPose);
    if (followPose && followStart) {
      if (followMode === 'look') {
        const nextTarget: V3 = [followPose.pos[0], target[1], followPose.pos[2]];
        if (Math.hypot(nextTarget[0] - eye[0], nextTarget[1] - eye[1], nextTarget[2] - eye[2]) > 0.05) {
          target = nextTarget;
        }
      } else if (hasTrailFollow && trail && camTrail) {
        const sActor = trail.arcOfPos(followPose.pos, arcHint);
        arcHint = sActor;
        const sActorExt = sActor + actorArcOffset;
        const tSec = t * Math.max(1, durationSec);
        const breathY = 0.012 * Math.sin(tSec * Math.PI * 0.9);
        const breathLat = 0.01 * Math.sin(tSec * Math.PI * 0.55);

        const evalTrailEye = (distAlong: number, latScale: number): V3 => {
          const sCam = clamp(
            followMode === 'chase' ? sActorExt - distAlong : sActorExt + distAlong,
            0,
            camTrail.totalLen,
          );
          const tr = camTrail.sampleAtArc(sCam);
          const rightTan: V3 = [-tr.tangent[2], 0, tr.tangent[0]];
          return [
            tr.pos[0] + rightTan[0] * (latBias * latScale + breathLat),
            camEyeY + breathY,
            tr.pos[2] + rightTan[2] * (latBias * latScale + breathLat),
          ];
        };

        // 沿单条扩展走廊轨找最接近理想 followDist 且对主角保持 >=1.25m 舒适景别与 100% 畅通视线的跟拍距离
        let desiredD = followDist;
        let chosenLatScale = 1;
        let foundClear = false;
        for (const frac of [1.0, 1.15, 0.88, 1.3, 0.76, 0.64]) {
          const candD = clamp(followDist * frac, 1.35, 3.3);
          for (const ls of [1.0, 0.4, 0.0]) {
            const candPt = evalTrailEye(candD, ls);
            if (isEyeClear(candPt, followPose.pos, 1.25)) {
              desiredD = candD;
              chosenLatScale = ls;
              foundClear = true;
              break;
            }
          }
          if (foundClear) break;
        }
        const dAlpha = desiredD < smoothFollowD ? 0.28 : 0.14;
        smoothFollowD = i === 0 ? desiredD : smoothFollowD + (desiredD - smoothFollowD) * dAlpha;
        let candEye = evalTrailEye(smoothFollowD, chosenLatScale);
        if (!isEyeClear(candEye, followPose.pos, 1.15)) {
          candEye = evalTrailEye(desiredD, chosenLatScale);
          smoothFollowD = desiredD;
        }
        // 发卡弯兜底：若轨迹上找不到 >=1.15m 的畅通点，沿前帧连续方向轻退半步
        if (!isEyeClear(candEye, followPose.pos, 1.15) && prevSafeEye && isEyeClear(prevSafeEye, followPose.pos, 1.15)) {
          candEye = prevSafeEye;
        }
        eye = candEye;

        const baseTgt: V3 = [followPose.pos[0], followPose.pos[1] + camTgtY, followPose.pos[2]];
        if (followPose.lookTarget) {
          const ex = followPose.lookTarget;
          const exDist = Math.hypot(ex[0] - baseTgt[0], ex[2] - baseTgt[2]);
          const wLook = exDist > 0.4 ? Math.min(0.18, 0.6 / Math.max(2.0, exDist)) : 0;
          target = [
            baseTgt[0] + (ex[0] - baseTgt[0]) * wLook,
            clamp(baseTgt[1] + ((ex[1] ?? baseTgt[1]) - baseTgt[1]) * wLook * 0.4, 1.15, 1.75),
            baseTgt[2] + (ex[2] - baseTgt[2]) * wLook,
          ];
        } else {
          target = baseTgt;
        }
      } else if (followMode === 'chase') {
        const relEye = sub(eye, followStart.pos);
        const rawRelTgt = sub(target, followStart.pos);
        const relTgt: V3 =
          Math.hypot(rawRelTgt[0], rawRelTgt[2]) > 0.8
            ? [0, clamp(target[1], 1.15, 1.75) - followStart.pos[1], 0]
            : rawRelTgt;
        const deltaYawRad = -((followPose.yawDeg - followStart.yawDeg) * DEG);
        const rotEye = rotateYThree(relEye, deltaYawRad);
        const rotTgt = rotateYThree(relTgt, deltaYawRad);
        eye = [followPose.pos[0] + rotEye[0], followPose.pos[1] + rotEye[1], followPose.pos[2] + rotEye[2]];
        target = [followPose.pos[0] + rotTgt[0], followPose.pos[1] + rotTgt[1], followPose.pos[2] + rotTgt[2]];
      } else if (followMode === 'lead') {
        const yawRad = followPose.yawDeg * DEG;
        const fwd: V3 = [Math.sin(yawRad), 0, -Math.cos(yawRad)];
        const right: V3 = [Math.cos(yawRad), 0, Math.sin(yawRad)];
        eye = [
          followPose.pos[0] + fwd[0] * followDist + right[0] * 0.65,
          camEyeY,
          followPose.pos[2] + fwd[2] * followDist + right[2] * 0.65,
        ];
        target = [followPose.pos[0], followPose.pos[1] + 1.48, followPose.pos[2]];
      } else {
        const d: V3 = [
          followPose.pos[0] - followStart.pos[0],
          followPose.pos[1] - followStart.pos[1],
          followPose.pos[2] - followStart.pos[2],
        ];
        eye = [eye[0] + d[0], eye[1] + d[1], eye[2] + d[2]];
        target = [target[0] + d[0], target[1] + d[1], target[2] + d[2]];
      }
    }

    const anchor: V3 = followPose
      ? [followPose.pos[0], Math.max(1.1, target[1]), followPose.pos[2]]
      : target;
    if ((obstacles?.length || navGrid) && !isEyeClear(eye, followPose ? followPose.pos : target)) {
      eye = springArmEye(eye, anchor, obstacles, 0.35, navGrid, prevSafeEye);
    }
    prevSafeEye = eye;
    rawEyes.push(eye);
    baseTargets.push(target);
    anchors.push(anchor);
    focusPts.push(followPose ? [followPose.pos[0], followPose.pos[1] + 1.48, followPose.pos[2]] : target);
  }

  // 1) 对机位轨迹做全局零相位高斯平滑（逐点验证可通行且视线不断，彻底消除生硬折弯）
  const dampingVal =
    typeof camera.damping === 'number' && Number.isFinite(camera.damping)
      ? clamp(camera.damping, 0, 1)
      : followMode === 'chase' || followMode === 'lead'
        ? 0.72
        : 0;
  const smoothPasses = dampingVal > 0.05 ? Math.max(4, Math.round(dampingVal * 16 * (fps / 12))) : 0;
  let finalEyes = rawEyes.map((p) => [p[0], p[1], p[2]] as V3);
  if (smoothPasses > 0 && finalEyes.length >= 3) {
    for (let pass = 0; pass < smoothPasses; pass += 1) {
      const next = finalEyes.map((p) => [p[0], p[1], p[2]] as V3);
      for (let i = 1; i < finalEyes.length - 1; i += 1) {
        const a = finalEyes[i - 1]!;
        const b = finalEyes[i]!;
        const c = finalEyes[i + 1]!;
        const cand: V3 = [
          a[0] * 0.24 + b[0] * 0.52 + c[0] * 0.24,
          a[1] * 0.24 + b[1] * 0.52 + c[1] * 0.24,
          a[2] * 0.24 + b[2] * 0.52 + c[2] * 0.24,
        ];
        const refPos = poses[i] ? poses[i]!.pos : anchors[i]!;
        if (isEyeClear(cand, refPos, 0.95)) next[i] = cand;
      }
      finalEyes = next;
    }
  }

  // 2) 基于最终平滑机位计算三分线/过肩构图目标并锁紧黄金构图张角，再对看向点做零相位平滑
  const framedTargets: V3[] = [];
  const halfHRad = Math.atan(aspect * Math.tan(((camera.fov || 45) * DEG) / 2));
  for (let i = 0; i < n; i += 1) {
    const fe = finalEyes[i]!;
    let tgt = baseTargets[i]!;
    if (camera.framing && camera.framing !== 'center') {
      // 过肩构图仅在无墙阻挡时微偏机位，三分线构图只微偏 target 绝不破坏已验证平滑机位
      const framed = applyCameraFraming(fe, tgt, camera.fov || 45, aspect, camera.framing);
      tgt = framed.target;
      if ((camera.framing === 'ots_left' || camera.framing === 'ots_right') && isEyeClear(framed.eye, poses[i]?.pos ?? anchors[i]!)) {
        finalEyes[i] = framed.eye;
      }
    }
    const fp = poses[i];
    if (fp) {
      const toActor: V3 = [fp.pos[0] - finalEyes[i]![0], 0, fp.pos[2] - finalEyes[i]![2]];
      const toTgt: V3 = [tgt[0] - finalEyes[i]![0], 0, tgt[2] - finalEyes[i]![2]];
      const la = Math.hypot(toActor[0], toActor[2]);
      const lt = Math.hypot(toTgt[0], toTgt[2]);
      if (la > 0.3 && lt > 0.3) {
        const aAng = Math.atan2(toActor[0], -toActor[2]);
        const tAng = Math.atan2(toTgt[0], -toTgt[2]);
        let diff = tAng - aAng;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        const maxOff = halfHRad * 0.34;
        if (Math.abs(diff) > maxOff) {
          const clampedAng = aAng + Math.sign(diff) * maxOff;
          tgt = [finalEyes[i]![0] + Math.sin(clampedAng) * lt, tgt[1], finalEyes[i]![2] - Math.cos(clampedAng) * lt];
        }
      }
    }
    framedTargets.push(tgt);
  }
  const finalTargets = smoothPasses > 0 ? smoothTrajectory(framedTargets, Math.max(4, smoothPasses), null) : framedTargets;

  const out: BlenderCameraFrame[] = [];
  for (let i = 0; i < n; i += 1) {
    const finalEye = finalEyes[i]!;
    let finalTgt = finalTargets[i]!;
    // 二次黄金构图张角保护：保证平滑后主角仍稳稳停留在黄金三分线内，不偏出画面
    const fp = poses[i];
    if (fp) {
      const toActor: V3 = [fp.pos[0] - finalEye[0], 0, fp.pos[2] - finalEye[2]];
      const toTgt: V3 = [finalTgt[0] - finalEye[0], 0, finalTgt[2] - finalEye[2]];
      const la = Math.hypot(toActor[0], toActor[2]);
      const lt = Math.hypot(toTgt[0], toTgt[2]);
      if (la > 0.3 && lt > 0.3) {
        const aAng = Math.atan2(toActor[0], -toActor[2]);
        const tAng = Math.atan2(toTgt[0], -toTgt[2]);
        let diff = tAng - aAng;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        const maxOff = halfHRad * 0.38;
        if (Math.abs(diff) > maxOff) {
          const clampedAng = aAng + Math.sign(diff) * maxOff;
          finalTgt = [finalEye[0] + Math.sin(clampedAng) * lt, finalTgt[1], finalEye[2] - Math.cos(clampedAng) * lt];
        }
      }
    }
    const focusDistance = Math.max(0.5, len(sub(focusPts[i]!, finalEye)));
    const frame = threeCameraToBlender(finalEye, finalTgt, camera.fov || 45, aspect);
    frame.focusDistance = Math.round(focusDistance * 1000) / 1000;
    out.push(frame);
  }
  return out;
}

export type DollFrame = {
  location: V3;
  rotZ: number;
  walking: boolean;
  /** 瞬时地面行走速度（m/s，用于驱动真实步频与动作融合） */
  speedMps: number;
  /** 速度耦合步态相位（弧度，由实际水平位移 ds 积分，彻底杜绝滑步） */
  stridePhase: number;
  /** 相对躯干的头部水平转角（度，预判看展） */
  headYawDeg: number;
  /** 头部仰俯角（度，仰望大型展品/俯看文物） */
  headPitchDeg: number;
  /** 上身相对骨盆微转角（度） */
  torsoTwistDeg: number;
};

/**
 * PRD 51 §3 + 商业表演层：人物走位采样（与前端 dollPose 同源）：
 * - ownsRootMotion=true（无走位路径的纯 Kimodo 动作）：固定在起点 at & facing。
 * - 否则：支持直线 at→to、多拐点平滑转向 waypoints、停驻预判看展（headYawDeg/headPitchDeg）与速度耦合步态相位。
 */
export function sampleDollFrames(
  input: { at: V3; to?: V3 | null; waypoints?: WaypointInput[] | null; facing: number; ownsRootMotion: boolean },
  durationSec: number,
  fps = 24,
): DollFrame[] {
  const n = Math.max(1, Math.round(Math.max(1, durationSec) * fps));
  const dt = 1 / Math.max(1, fps);
  const out: DollFrame[] = [];
  let prevPos: V3 | null = null;
  let accumDist = 0;
  const strideLen = 1.32;
  for (let i = 0; i < n; i += 1) {
    const t = n > 1 ? i / (n - 1) : 0;
    const pose = sampleWaypointPose(
      {
        at: [input.at[0], 0, input.at[2]],
        to: input.to ? [input.to[0], 0, input.to[2]] : null,
        waypoints: input.waypoints?.map((w) =>
          Array.isArray(w)
            ? ([w[0], 0, w[2]] as V3)
            : { ...w, at: [w.at[0], 0, w.at[2]] as V3 },
        ) ?? null,
        facing: input.facing,
        ownsRootMotion: input.ownsRootMotion,
      },
      t,
      durationSec,
    );
    const ds = prevPos ? Math.hypot(pose.pos[0] - prevPos[0], pose.pos[2] - prevPos[2]) : 0;
    accumDist += ds;
    prevPos = pose.pos;
    const speedMps = i === 0 ? (pose.walking ? 1.0 : 0) : ds / dt;
    out.push({
      location: threeToBlender(pose.pos),
      rotZ: threeFacingToBlenderRotZ(pose.yawDeg),
      walking: pose.walking && speedMps > 0.08,
      speedMps: Math.round(speedMps * 1000) / 1000,
      stridePhase: Math.round(((accumDist / strideLen) * Math.PI * 2) * 1000) / 1000,
      headYawDeg: Math.round(pose.headYawDeg * 100) / 100,
      headPitchDeg: Math.round(pose.headPitchDeg * 100) / 100,
      torsoTwistDeg: Math.round(pose.torsoTwistDeg * 100) / 100,
    });
  }
  return out;
}
