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

/**
 * 统一人物位姿采样（Three.js 坐标系，支持直线 at→to、多拐点平滑转向 waypoints，以及停驻看展 lookAt + pauseSec）。
 * sampleDollFrames 与 sampleShotCameraFrames（含 chase 拐弯跟拍）共享此函数。
 */
export function sampleWaypointPose(
  input: { at: V3; to?: V3 | null; waypoints?: WaypointInput[] | null; facing: number; ownsRootMotion?: boolean },
  tRaw: number,
  durationSec = 6,
): { pos: V3; yawDeg: number; walking: boolean } {
  const t = Math.max(0, Math.min(1, tRaw));
  const stops = buildDollStops(input);
  if (stops.length < 2) {
    return { pos: stops[0]!.at, yawDeg: input.facing, walking: false };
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
    return { pos: stops[0]!.at, yawDeg: input.facing, walking: false };
  }

  const hasStops = stops.some((s) => s.pauseSec > 0.05);
  const walkEnd = stops.length > 2 ? (hasStops ? 0.92 : 0.78) : 0.7;
  const turnEnd = stops.length > 2 ? (hasStops ? 0.98 : 0.92) : 0.85;
  const lastPt = stops[stops.length - 1]!.at;
  const lastStop = stops[stops.length - 1]!;
  const lastLookYaw = lastStop.lookAt ? segYawDeg(lastStop.at, lastStop.lookAt, input.facing) : null;
  const lastYaw = lastLookYaw ?? segYaws[segYaws.length - 1] ?? input.facing;

  // 若无停顿点，保持原连续平滑弧长推进（完全兼容现有直线/多拐点单测）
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
      if (seg < segYaws.length - 1 && localU > 0.75) {
        yaw = lerpDeg(yaw, segYaws[seg + 1]!, ((localU - 0.75) / 0.25) * 0.5);
      } else if (seg > 0 && localU < 0.25) {
        yaw = lerpDeg(segYaws[seg - 1]!, yaw, 0.5 + (localU / 0.25) * 0.5);
      }
      return { pos, yawDeg: yaw, walking: true };
    }
    if (t <= turnEnd) {
      const u = smoothstep((t - walkEnd) / (turnEnd - walkEnd));
      return { pos: lastPt, yawDeg: lerpDeg(lastYaw, input.facing, u), walking: false };
    }
    return { pos: lastPt, yawDeg: input.facing, walking: false };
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
      let yaw = watchYaw;
      if (u < 0.25) yaw = lerpDeg(inYaw, watchYaw, smoothstep(u / 0.25));
      else if (u > 0.78 && active.stopIdx < segYaws.length) yaw = lerpDeg(watchYaw, outYaw, smoothstep((u - 0.78) / 0.22));
      return { pos: st.at, yawDeg: yaw, walking: false };
    }
    const seg = active.segIdx;
    const pos = lerp3(stops[seg]!.at, stops[seg + 1]!.at, smoothstep(u));
    let yaw = segYaws[seg]!;
    if (seg < segYaws.length - 1 && pauseFracs[seg + 1]! <= 1e-4 && u > 0.75) {
      yaw = lerpDeg(yaw, segYaws[seg + 1]!, ((u - 0.75) / 0.25) * 0.5);
    } else if (seg > 0 && pauseFracs[seg]! <= 1e-4 && u < 0.25) {
      yaw = lerpDeg(segYaws[seg - 1]!, yaw, 0.5 + (u / 0.25) * 0.5);
    }
    return { pos, yawDeg: yaw, walking: true };
  }
  if (t <= turnEnd) {
    const u = smoothstep((t - cursor) / Math.max(1e-4, turnEnd - cursor));
    return { pos: lastPt, yawDeg: lerpDeg(lastYaw, input.facing, u), walking: false };
  }
  return { pos: lastPt, yawDeg: input.facing, walking: false };
}

/**
 * PRD 51 §2.4：逐帧采样 Blender 相机轨（24 fps），与前端 Viewport3.tsx `camAt` 完全同源。
 * 支持 camera.followEntityId / followMode（'track' 跟拍平移 / 'look' 摇镜盯人 / 'chase' 拐弯跟拍）及刚体防穿墙 springArm。
 */
export function sampleShotCameraFrames(
  camera: {
    eye: V3;
    target: V3;
    fov: number;
    end?: { eye: V3; target: V3 } | null;
    followEntityId?: string | null;
    followMode?: 'track' | 'look' | 'chase' | null;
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
  const followMode =
    camera.followMode === 'look' ? 'look' : camera.followMode === 'chase' ? 'chase' : 'track';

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
        const relTgt = sub(target, followStart.pos);
        const deltaYawRad = -((followPose.yawDeg - followStart.yawDeg) * DEG);
        const rotEye = rotateYThree(relEye, deltaYawRad);
        const rotTgt = rotateYThree(relTgt, deltaYawRad);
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
    if (obstacles?.length || navGrid) {
      eye = springArmEye(eye, target, obstacles, 0.35, navGrid);
    }
    out.push(threeCameraToBlender(eye, target, camera.fov || 45, aspect));
  }
  return out;
}

export type DollFrame = {
  location: V3;
  rotZ: number;
  walking: boolean;
};

/**
 * PRD 51 §3：人物走位采样（与前端 dollPose 同源）：
 * - ownsRootMotion=true（Kimodo）：固定在起点 at & facing，不叠加 at->to 平移避免滑步。
 * - 否则：支持直线 at→to 与多拐点平滑转向 waypoints。
 */
export function sampleDollFrames(
  input: { at: V3; to?: V3 | null; waypoints?: WaypointInput[] | null; facing: number; ownsRootMotion: boolean },
  durationSec: number,
  fps = 24,
): DollFrame[] {
  const n = Math.max(1, Math.round(Math.max(1, durationSec) * fps));
  const out: DollFrame[] = [];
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
    out.push({
      location: threeToBlender(pose.pos),
      rotZ: threeFacingToBlenderRotZ(pose.yawDeg),
      walking: pose.walking,
    });
  }
  return out;
}
