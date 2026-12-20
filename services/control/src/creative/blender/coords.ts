/**
 * PRD 51 §2：Three.js（右手 Y-up，米）↔ Blender（右手 Z-up，米）精确换算。
 *
 * - C(x, y, z) = (x, -z, y)  （绕 +X 旋转 +90°）
 * - C⁻¹(X, Y, Z) = (X, Z, -Y)
 * - facing（度）：0 朝 Three -Z，90 朝 +X → Blender 前向 (sinθ, cosθ, 0)，外层根绕 +Z 旋 -θ
 * - fov（垂直角，度）→ Blender HORIZONTAL sensor fit（sensor_width=36mm）焦距 lens（mm）
 */

import type { StageNavGrid, StageObstacle, V3, WaypointInput } from '@reinlab/contracts';
import { springArmEye } from '../stage-nav';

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
 * PRD 51 §2.4 + 商业影视运镜引擎：逐帧采样 Blender 相机轨，与前端 Viewport3.tsx `camAt` 同源。
 * 支持：
 * - followMode: 'track' | 'look' | 'chase'（背后拐弯跟拍）| 'lead'（斜前方倒退前引拍正脸）
 * - framing: 三分线留白 / 过肩构图
 * - damping: 斯坦尼康稳像惯性阻尼（平滑过弯与看展停顿，杜绝刚性绑脊柱机械感）
 * - springArmEye: 侧滑优先防穿墙
 * - focusDistance: 物理景深逐帧自动追焦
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
  const out: BlenderCameraFrame[] = [];

  const followPoseAt = (t: number) => {
    if (!camera.followEntityId || !followDoll) return null;
    return sampleWaypointPose(
      {
        at: [followDoll.at[0], followDoll.at[1] ?? 0, followDoll.at[2]],
        to: followDoll.to ?? null,
        waypoints: followDoll.waypoints ?? null,
        facing: followDoll.facing ?? 0,
        ownsRootMotion: Boolean(followDoll.ownsRootMotion),
      },
      t,
      durationSec,
    );
  };
  const followStart = followPoseAt(0);
  const followMode: 'track' | 'look' | 'chase' | 'lead' =
    camera.followMode === 'look'
      ? 'look'
      : camera.followMode === 'chase'
        ? 'chase'
        : camera.followMode === 'lead'
          ? 'lead'
          : 'track';

  // lead 模式：若初始 eye 在人物背后，自动镜像到人物斜前方（2.2m 前 + 0.75m 侧）拍正脸与眼神
  let leadRelEye0: V3 | null = null;
  let leadRelTgt0: V3 | null = null;
  if (followMode === 'lead' && followStart) {
    const yaw0Rad = followStart.yawDeg * DEG;
    const fwd0: V3 = [Math.sin(yaw0Rad), 0, -Math.cos(yaw0Rad)];
    const right0: V3 = [Math.cos(yaw0Rad), 0, Math.sin(yaw0Rad)];
    const rawRelEye = sub(camera.eye, followStart.pos);
    const frontDot = rawRelEye[0] * fwd0[0] + rawRelEye[2] * fwd0[2];
    if (frontDot > 0.35) {
      leadRelEye0 = rawRelEye;
      leadRelTgt0 = sub(camera.target, followStart.pos);
    } else {
      const distPref = clamp(Math.hypot(rawRelEye[0], rawRelEye[2]), 1.8, 3.0);
      const eyeY = clamp(camera.eye[1], 1.35, 1.85);
      leadRelEye0 = [
        fwd0[0] * distPref + right0[0] * 0.72,
        eyeY - followStart.pos[1],
        fwd0[2] * distPref + right0[2] * 0.72,
      ];
      leadRelTgt0 = [0, 1.48, 0];
    }
  }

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

  const dampingVal =
    typeof camera.damping === 'number' && Number.isFinite(camera.damping)
      ? clamp(camera.damping, 0, 1)
      : followMode === 'chase' || followMode === 'lead'
        ? 0.72
        : 0;
  const dt = 1 / Math.max(1, fps);
  const tauEye = 0.08 + dampingVal * 0.42;
  const tauTgt = 0.06 + dampingVal * 0.28;
  const alphaEye = dampingVal > 0.01 ? 1 - Math.exp(-dt / tauEye) : 1;
  const alphaTgt = dampingVal > 0.01 ? 1 - Math.exp(-dt / tauTgt) : 1;
  let smoothEye: V3 | null = null;
  let smoothTgt: V3 | null = null;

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
    if (followPose && followStart) {
      if (followMode === 'look') {
        const nextTarget: V3 = [followPose.pos[0], target[1], followPose.pos[2]];
        if (Math.hypot(nextTarget[0] - eye[0], nextTarget[1] - eye[1], nextTarget[2] - eye[2]) > 0.05) {
          target = nextTarget;
        }
      } else if (followMode === 'chase') {
        const relEye = sub(eye, followStart.pos);
        const rawRelTgt = sub(target, followStart.pos);
        // 若初始 target 偏离主角过远（>0.8m），自动回正到主角胸口高度，避免拐弯跟拍时绕空点旋转把人物甩出画面
        const relTgt: V3 =
          Math.hypot(rawRelTgt[0], rawRelTgt[2]) > 0.8
            ? [0, clamp(target[1], 1.15, 1.75) - followStart.pos[1], 0]
            : rawRelTgt;
        const deltaYawRad = -((followPose.yawDeg - followStart.yawDeg) * DEG);
        const rotEye = rotateYThree(relEye, deltaYawRad);
        const rotTgt = rotateYThree(relTgt, deltaYawRad);
        eye = [followPose.pos[0] + rotEye[0], followPose.pos[1] + rotEye[1], followPose.pos[2] + rotEye[2]];
        target = [followPose.pos[0] + rotTgt[0], followPose.pos[1] + rotTgt[1], followPose.pos[2] + rotTgt[2]];
      } else if (followMode === 'lead' && leadRelEye0 && leadRelTgt0) {
        const deltaYawRad = -((followPose.yawDeg - followStart.yawDeg) * DEG);
        const rotEye = rotateYThree(leadRelEye0, deltaYawRad);
        const rotTgt = rotateYThree(leadRelTgt0, deltaYawRad);
        eye = [followPose.pos[0] + rotEye[0], followPose.pos[1] + rotEye[1], followPose.pos[2] + rotEye[2]];
        target = [followPose.pos[0] + rotTgt[0], followPose.pos[1] + rotTgt[1], followPose.pos[2] + rotTgt[2]];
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

    // 三分线 / 过肩构图偏移
    if (camera.framing && camera.framing !== 'center') {
      const framed = applyCameraFraming(eye, target, camera.fov || 45, aspect, camera.framing);
      eye = framed.eye;
      target = framed.target;
    }

    // 锚点：有跟随人物时用人物胸口（必在可通行走廊），否则用 target
    const springAnchor: V3 = followPose
      ? [followPose.pos[0], Math.max(1.1, target[1]), followPose.pos[2]]
      : target;

    // 1) 先把理想机位做侧滑防穿墙，防止阻尼目标落在隔断墙另一侧把相机拖进墙里
    if (obstacles?.length || navGrid) {
      eye = springArmEye(eye, springAnchor, obstacles, 0.35, navGrid);
    }

    // 2) 斯坦尼康稳像惯性阻尼（拐弯与看展停顿时像摄影师手持缓动过渡）
    if (smoothEye === null || smoothTgt === null || dampingVal <= 0.01) {
      smoothEye = eye;
      smoothTgt = target;
    } else {
      smoothEye = lerp3(smoothEye, eye, alphaEye);
      smoothTgt = lerp3(smoothTgt, target, alphaTgt);
    }
    let finalEye = smoothEye;
    const finalTgt = smoothTgt;

    // 3) 阻尼后再过一次防穿墙；若过门洞拐角时阻尼滞后撞墙，立即把安全点回写进 smoothEye 防止持续蹭墙
    if (obstacles?.length || navGrid) {
      const safeEye = springArmEye(finalEye, springAnchor, obstacles, 0.35, navGrid);
      if (len(sub(safeEye, finalEye)) > 0.04) {
        smoothEye = lerp3(smoothEye, safeEye, 0.8);
      }
      finalEye = safeEye;
    }

    // 物理景深焦点：有跟随人物时锁死人物脸/胸口距离，否则锁死 target 距离
    const focusPt: V3 = followPose
      ? [followPose.pos[0], followPose.pos[1] + 1.48, followPose.pos[2]]
      : finalTgt;
    const focusDistance = Math.max(0.5, len(sub(focusPt, finalEye)));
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
