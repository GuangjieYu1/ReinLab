// MVP-3 白模视口（契约 §13.6 · PRD 43 §2–4）：Three.js WebGL 3D 舞台。
// 同一套场景装配与 sample(t) 既画屏幕上的视口，也画「录预演」的离屏画面，编辑辅助物（网格、标签、手柄、虚影、剖墙）只在视口里开。
// 坐标：米；x 向右、y 向上、z 向镜头外。白模部件 c 是底面中心；box 的 s 是长宽高；cylinder / prism 的 s 是 [半径, 高, 0]。
// facing / yaw：度，0 = 朝 -z，顺时针（从上往下看）；Three 里 rotation.y = -yaw。
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import type { Shot, StageNavGrid, StageObstacle, V3, WaypointInput, WhiteboxPrim } from '../../../../../packages/contracts/src/creative';
import type { CameraKey, Catalog } from '../../../../../packages/contracts/src/vault';
import { furnitureOf, type Part } from './furniture';
import { acquireGltf, between, buildRigDoll, cleanCamKeys, fitModel, primBox, releaseGltf, type ResolvedMotion, type RigDoll } from './stage-assets';

export type Doll = { id: string; name: string; at: V3; to?: V3 | null; waypoints?: WaypointInput[] | null; facing: number; heightM: number; build: 'slim' | 'average' | 'heavy' | null; ghost?: boolean; hi?: boolean; ai?: boolean;
  /** 衣服颜色（取立绘主色；没有立绘按人分一个固定色）。 */ color?: [number, number, number];
  /** 契约里的姿态：没有动作绑定时按它选回退 clip。 */ pose?: 'stand' | 'sit' | 'walk';
  /** 公共库动作（已解析）；null / 缺省按走位自动选。 */ motion?: ResolvedMotion | null };
export type Cam = Shot['camera'];
/** liveK：拖缩放滑杆时的临时等比倍率（相对已提交的 s），只走 sample，不进装配键。 */
export type Mark = { ghost?: boolean; hi?: boolean; ai?: boolean; liveK?: number };
type View = { eye: V3; target: V3; fov: number };
export type Scene3 = {
  room: { outline: [number, number][]; height: number } | null; prims: (WhiteboxPrim & Mark)[]; dolls: Doll[];
  /** PRD 51：地点的 Blender 低模代理 GLB（由全精度 .blend 自动减面导出）；存在时代替旧积木白模显示。 */
  blenderProxyUrl?: string | null;
  blenderVersion?: number;
  blenderBounds?: { min: V3; max: V3 } | null;
  /** 空间类型：indoor 时编辑视角默认落在室内（不从屋顶外向内硬滚放大）。 */
  blenderSpaceType?: 'indoor' | 'outdoor';
  /** 场景刚体/软体障碍清单（供机位弹簧臂防穿墙，与服务端 coords.ts 一致）。 */
  stageObstacles?: StageObstacle[] | null;
  /** Blender 射线采样 2D 可通行网格（防 L 形墙体/展厅外穿墙）。 */
  stageNavGrid?: StageNavGrid | null;
  /** 公共库 3D 模型：vaultModelId → 已解析的入口文件 URL（只放可用的）。 */ vaultModels?: Record<string, string>;
  /** 公共库运镜关键帧（已解析）；null 走原 eye/target → end 插值。 */ vaultCamKeys?: CameraKey[] | null;
  /** 镜头时长：回退动作按它算播放速度。 */ durationSec?: number;
  /** Mesh2Motion 目录：真骨骼人偶要它取模型与 clips。 */ catalog?: Catalog | null;
};

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];
export const lerp3 = (a: V3, b: V3, t: number): V3 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const smooth = (t: number) => { const x = Math.max(0, Math.min(1, t)); return x * x * (3 - 2 * x); };
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const ACCENT = 0xff7a1a;
/** 动作的轻量指纹：kalidokit 的 poses 可能上千帧，不进 JSON 比对。 */
// 47 Kimodo 把新版文件 URL 写进指纹：04 重算后 03 立刻换成新动画。
const motionKey = (m?: ResolvedMotion | null) => !m ? ''
  : m.kind === 'sequence' ? `seq:${m.seq.rig}:${m.seq.steps.map(s => `${s.slug}/${s.durationSec}/${s.blendSec}/${s.speed}`).join(',')}`
  : m.kind === 'kimodo' ? `kimodo:${m.skeleton}:${m.frames}/${m.fps}:${m.url}`
  : `pose:${m.poses.length}:${m.poses[0]?.frame ?? 0}:${m.poses[m.poses.length - 1]?.frame ?? 0}`;
/** 47：绑定 Kimodo 且无显式走位路径时由 Kimodo 自己驱动根位移；若已有 to/waypoints 则自动剥离水平根位移沿路径走。 */
const ownsRootMotion = (d: Doll) => d.motion?.kind === 'kimodo' && !d.to && !(d.waypoints && d.waypoints.length > 0);

/** 绕 Y 轴水平旋转向量（右手系，rad > 0 将 +Z 转往 +X）。 */
const rotateY = (v: V3, rad: number): V3 => {
  const c = Math.cos(rad), s = Math.sin(rad);
  return [v[0] * c + v[2] * s, v[1], -v[0] * s + v[2] * c];
};
/** 把公共库运镜首帧的水平朝向对齐到当前镜头 eye → target 的水平朝向。 */
const vaultCamYaw = (c: Cam, k0: CameraKey): number => {
  const sx = c.target[0] - c.eye[0], sz = c.target[2] - c.eye[2];
  const kx = k0.target[0] - k0.position[0], kz = k0.target[2] - k0.position[2];
  if (Math.hypot(sx, sz) < 1e-4 || Math.hypot(kx, kz) < 1e-4) return 0;
  return Math.atan2(sx, sz) - Math.atan2(kx, kz);
};

const navGridWalkable = (ng: StageNavGrid, x: number, z: number): boolean => {
  const ix = Math.floor((x - ng.minX) / ng.cellM), iz = Math.floor((z - ng.minZ) / ng.cellM);
  if (ix < 0 || ix >= ng.nx || iz < 0 || iz >= ng.nz) return false;
  try {
    const raw = atob(ng.walkableB64);
    const idx = iz * ng.nx + ix;
    return (raw.charCodeAt(idx >> 3) & (1 << (idx & 7))) !== 0;
  } catch {
    return true;
  }
};

/** 相机弹簧臂防穿墙 + 侧滑优先避障（与服务端 stage-nav.ts springArmEye 同源）。 */
function springArmClient(eye: V3, target: V3, obstacles?: StageObstacle[] | null, clearanceM = 0.35, navGrid?: StageNavGrid | null): V3 {
  if (!obstacles?.length && !navGrid) return eye;
  const dx = eye[0] - target[0], dy = eye[1] - target[1], dz = eye[2] - target[2];
  const dist = Math.hypot(dx, dy, dz);
  if (dist < 0.4) return eye;
  const checkHit = (cand: V3): number => {
    const cdx = cand[0] - target[0], cdy = cand[1] - target[1], cdz = cand[2] - target[2];
    const cdist = Math.hypot(cdx, cdy, cdz);
    if (cdist < 0.35) return 1;
    let closest = 1;
    if (!navGrid && obstacles?.length) for (const obs of obstacles) {
      if (obs.physics !== 'rigid' || obs.max[1] < 0.35) continue;
      if (
        target[0] > obs.min[0] && target[0] < obs.max[0] &&
        target[1] > obs.min[1] && target[1] < obs.max[1] &&
        target[2] > obs.min[2] && target[2] < obs.max[2]
      ) continue;
      let tmin = 0, tmax = 1, hit = true;
      for (let i = 0; i < 3; i++) {
        const o = target[i], d = cand[i] - target[i], lo = obs.min[i], hi = obs.max[i];
        if (Math.abs(d) < 1e-8) { if (o < lo || o > hi) { hit = false; break; } }
        else {
          let t1 = (lo - o) / d, t2 = (hi - o) / d;
          if (t1 > t2) [t1, t2] = [t2, t1];
          tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2);
          if (tmin > tmax) { hit = false; break; }
        }
      }
      if (hit && tmin > 1e-4 && tmin < closest) closest = tmin;
    }
    if (navGrid && cand[1] < navGrid.floorY + 2.8) {
      const steps = Math.max(4, Math.ceil(cdist / Math.max(0.15, navGrid.cellM * 0.5)));
      let seenWalkable = navGridWalkable(navGrid, target[0], target[2]);
      let lastOkU = seenWalkable ? 0 : -1;
      for (let i = 1; i <= steps; i++) {
        const u = i / steps;
        const ok = navGridWalkable(navGrid, target[0] + cdx * u, target[2] + cdz * u);
        if (ok) { seenWalkable = true; lastOkU = u; }
        else if (seenWalkable && u < closest) { closest = u; break; }
      }
      if (!navGridWalkable(navGrid, cand[0], cand[2]) && closest >= 1) {
        closest = lastOkU > 0 ? lastOkU : 0.35;
      }
    }
    return closest;
  };
  const closestT = checkHit(eye);
  const eyeOk = !navGrid || eye[1] >= navGrid.floorY + 2.8 || navGridWalkable(navGrid, eye[0], eye[2]);
  if (closestT >= 1 && eyeOk) return eye;
  const pulledDist = Math.max(0.45, dist * closestT - clearanceM);
  const comfortMin = Math.min(1.4, dist * 0.65);
  const horizLen = Math.hypot(dx, dz);
  if (pulledDist < comfortMin && horizLen > 0.3) {
    const px = -dz / horizLen, pz = dx / horizLen;
    let best: { pt: V3; score: number } | null = null;
    for (const rScale of [0.92, 0.78]) {
      for (const lat of [0.55, -0.55, 1.05, -1.05, 1.55, -1.55]) {
        const cand: V3 = [target[0] + dx * rScale + px * lat, target[1] + dy * rScale, target[2] + dz * rScale + pz * lat];
        if (navGrid && cand[1] < navGrid.floorY + 2.8 && !navGridWalkable(navGrid, cand[0], cand[2])) continue;
        const hitT = checkHit(cand);
        const candDist = Math.hypot(cand[0] - target[0], cand[1] - target[1], cand[2] - target[2]);
        const safeCandDist = hitT >= 1 ? candDist : Math.max(0.45, candDist * hitT - clearanceM);
        if (safeCandDist >= Math.max(pulledDist + 0.35, 1.2)) {
          const fk = hitT >= 1 ? 1 : safeCandDist / Math.max(1e-4, candDist);
          const resolved: V3 = [target[0] + (cand[0] - target[0]) * fk, target[1] + (cand[1] - target[1]) * fk, target[2] + (cand[2] - target[2]) * fk];
          const score = safeCandDist - Math.abs(lat) * 0.25;
          if (!best || score > best.score) best = { pt: resolved, score };
        }
      }
      if (best) return best.pt;
    }
  }
  const k = pulledDist / dist;
  return [target[0] + dx * k, target[1] + dy * k, target[2] + dz * k];
}

function applyFramingClient(eye: V3, target: V3, fov: number, framing?: Cam['framing']): { eye: V3; target: V3 } {
  if (!framing || framing === 'center') return { eye, target };
  const fx = target[0] - eye[0], fy = target[1] - eye[1], fz = target[2] - eye[2];
  const dist = Math.hypot(fx, fy, fz), hLen = Math.hypot(fx, fz);
  if (dist < 0.25 || hLen < 0.05) return { eye, target };
  const rx = -fz / hLen, rz = fx / hLen;
  const halfW = dist * (16 / 9) * Math.tan((Math.max(5, Math.min(165, fov || 45)) * Math.PI) / 360);
  let es = 0, ts = 0;
  if (framing === 'left_third') ts = 0.26 * halfW;
  else if (framing === 'right_third') ts = -0.26 * halfW;
  else if (framing === 'ots_left') { es = -0.36; ts = 0.20 * halfW; }
  else if (framing === 'ots_right') { es = 0.36; ts = -0.20 * halfW; }
  return {
    eye: [eye[0] + rx * es, eye[1], eye[2] + rz * es],
    target: [target[0] + rx * ts, target[1], target[2] + rz * ts],
  };
}

/**
 * 镜头在进度 t（0–1）时的机位。
 * 有公共库运镜：以当前镜头的 eye / target 为 t=0 锚点，把公共库首末帧间的相对位移绕 Y 轴对齐到当前镜头朝向，
 * 让首帧精准落在本镜机位与看向点（不会因绝对朝向/绝对距离直接拍到房间墙面），同时保留原运镜的推拉摇移轨迹。
 * 没有运镜：沿用原来的平滑 eye/target → end 插值，没有 end 就固定。
 * 开启 camera.followEntityId 时叠加人物跟随：
 * - 'track'（跟拍平移，默认）：eye 与 target 一起叠加人物相对 t=0 的位移
 * - 'look'（摇镜盯人）：eye 走原机位/运镜，target 水平锁定跟随人物实时位置
 * - 'chase'（拐弯跟拍）：eye 与 target 随人物转弯角度同步绕人物旋转并平移
 */
export function camAt(
  c: Cam,
  t: number,
  vaultKeys?: CameraKey[] | null,
  dolls?: Doll[] | null,
  followPos?: ((entityId: string, t: number) => V3 | null) | null,
  stageObstacles?: StageObstacle[] | null,
  durationSec = 6,
  stageNavGrid?: StageNavGrid | null,
): View {
  let eye: V3 = c.eye;
  let target: V3 = c.target;
  const keys = cleanCamKeys(vaultKeys);
  if (keys) {
    const k0 = keys[0], f0 = k0.frame, f1 = keys[keys.length - 1].frame;
    if (keys.length > 1 && f1 > f0) {
      const yaw = vaultCamYaw(c, k0);
      const [a, b, u] = between(keys, f0 + (f1 - f0) * clamp01(t));
      const dEye = rotateY(sub(lerp3(a.position, b.position, u), k0.position), yaw);
      const dTgt = rotateY(sub(lerp3(a.target, b.target, u), k0.target), yaw);
      eye = add(c.eye, dEye);
      target = add(c.target, dTgt);
    }
  } else if (c.end) {
    const k = smooth(t);
    eye = lerp3(c.eye, c.end.eye, k);
    target = lerp3(c.target, c.end.target, k);
  }
  if (c.followEntityId) {
    const d = dolls?.find(x => x.id === c.followEntityId);
    const resolvePos = (tt: number): V3 | null => {
      if (followPos) {
        const p = followPos(c.followEntityId!, tt);
        if (p) return p;
      }
      return d ? dollPose(d, tt, durationSec).at : null;
    };
    const p0 = resolvePos(0), pt = resolvePos(t);
    if (p0 && pt) {
      if (c.followMode === 'look') {
        const nextTarget: V3 = [pt[0], target[1], pt[2]];
        if (Math.hypot(nextTarget[0] - eye[0], nextTarget[1] - eye[1], nextTarget[2] - eye[2]) > 0.05) {
          target = nextTarget;
        }
      } else if (c.followMode === 'chase' && d) {
        const yaw0 = dollPose(d, 0, durationSec).yaw;
        const yawt = dollPose(d, t, durationSec).yaw;
        const rawRelTgt = sub(target, p0);
        const relTgt: V3 = Math.hypot(rawRelTgt[0], rawRelTgt[2]) > 0.8
          ? [0, Math.max(1.15, Math.min(1.75, target[1])) - p0[1], 0]
          : rawRelTgt;
        const deltaRad = -((yawt - yaw0) * Math.PI) / 180;
        const rotEye = rotateY(sub(eye, p0), deltaRad);
        const rotTgt = rotateY(relTgt, deltaRad);
        eye = add(pt, rotEye);
        target = add(pt, rotTgt);
      } else if (c.followMode === 'lead' && d) {
        const yaw0 = dollPose(d, 0, durationSec).yaw;
        const yawt = dollPose(d, t, durationSec).yaw;
        const yaw0Rad = (yaw0 * Math.PI) / 180;
        const fwd0: V3 = [Math.sin(yaw0Rad), 0, -Math.cos(yaw0Rad)];
        const right0: V3 = [Math.cos(yaw0Rad), 0, Math.sin(yaw0Rad)];
        // 仅按 t=0 的 c.eye / c.target 判定一次前后关系，避免叠 end/运镜中途跨阈值瞬间镜像跳变
        const rawRel = sub(c.eye, p0);
        const frontDot = rawRel[0] * fwd0[0] + rawRel[2] * fwd0[2];
        const baseRelEye: V3 = frontDot > 0.35
          ? rawRel
          : [
              fwd0[0] * Math.max(1.8, Math.min(3.0, Math.hypot(rawRel[0], rawRel[2]))) + right0[0] * 0.72,
              Math.max(1.35, Math.min(1.85, c.eye[1])) - p0[1],
              fwd0[2] * Math.max(1.8, Math.min(3.0, Math.hypot(rawRel[0], rawRel[2]))) + right0[2] * 0.72,
            ];
        const baseRelTgt: V3 = frontDot > 0.35 ? sub(c.target, p0) : [0, 1.48, 0];
        const deltaRad = -((yawt - yaw0) * Math.PI) / 180;
        eye = add(pt, rotateY(baseRelEye, deltaRad));
        target = add(pt, rotateY(baseRelTgt, deltaRad));
      } else {
        const delta = sub(pt, p0);
        eye = add(eye, delta);
        target = add(target, delta);
      }
    }
  }
  if (c.framing && c.framing !== 'center') {
    const framed = applyFramingClient(eye, target, c.fov || 45, c.framing);
    eye = framed.eye;
    target = framed.target;
  }
  if (stageObstacles?.length || stageNavGrid) {
    const fPt = c.followEntityId ? (followPos?.(c.followEntityId, t) ?? (dolls?.find(x => x.id === c.followEntityId) ? dollPose(dolls.find(x => x.id === c.followEntityId)!, t, durationSec).at : null)) : null;
    const anchor: V3 = fPt ? [fPt[0], Math.max(1.1, target[1]), fPt[2]] : target;
    eye = springArmClient(eye, anchor, stageObstacles, 0.35, stageNavGrid);
  }
  return { eye, target, fov: c.fov };
}

type RGB = [number, number, number];
/** 按部件名认材质上色（契约里还没有材质字段，先按名字里的字认）。 */
const MATERIALS: [RegExp, RGB][] = [
  [/河|水面|池|井/, [72, 122, 158]],
  [/城墙|垛|城楼|城门洞|墙身/, [126, 124, 118]],
  [/顶棚|屋顶|屋面|檐|瓦/, [78, 72, 70]],
  [/石|阶|街|路|地坪|巷/, [146, 146, 140]],
  [/门|窗|框|槛/, [128, 66, 46]],
  [/墙|壁|隔断/, [222, 212, 192]],
  [/柜|桌|椅|凳|床|架|案|箱|榻|台(?!阶)/, [152, 106, 66]],
  [/地面|地板|楼板/, [176, 140, 98]],
  [/树|草|花|竹|苔/, [88, 124, 72]],
  [/布|帘|幡|旗|灯笼/, [176, 62, 50]],
  [/屋|房|铺|排/, [168, 150, 128]],
];
const BY_MATERIAL: Record<NonNullable<WhiteboxPrim['material']>, RGB> = { plaster: [222, 212, 192], wood: [152, 106, 66], stone: [146, 146, 140], tile: [78, 72, 70], water: [72, 122, 158], plant: [88, 124, 72], cloth: [176, 62, 50], brick: [126, 124, 118] };
const hex = (c?: string | null): RGB | null => { const m = c && /^#?([0-9a-f]{6})$/i.exec(c.trim()); if (!m) return null; const n = parseInt(m[1], 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; };
/** 颜色：部件自带 color > material > 按名字认。 */
export const matOf = (label?: string | null, p?: Pick<WhiteboxPrim, 'material' | 'color'>): RGB => hex(p?.color) ?? (p?.material ? BY_MATERIAL[p.material] : null) ?? MATERIALS.find(([re]) => label && re.test(label))?.[1] ?? [194, 190, 182];
const isWall = (p: WhiteboxPrim) => !p.outside && ((p.from === 'shell' && p.s[1] > 1.5) || /墙|壁|隔断/.test(p.label ?? '') || p.material === 'plaster' || (p.kind === 'box' && p.s[1] > 2 && Math.min(p.s[0], p.s[2]) < .4));
const isRoof = (p: WhiteboxPrim) => /顶棚|屋顶|屋面|天花/.test(p.label ?? '') || (p.from === 'shell' && p.s[1] <= .3 && p.c[1] > 1.5);
const isGround = (p: WhiteboxPrim) => p.s[1] <= .06;
const col3 = (c: RGB) => new THREE.Color(c[0] / 255, c[1] / 255, c[2] / 255);
const roughOf = (p: WhiteboxPrim) => p.material === 'water' ? .15 : p.material === 'tile' ? .55 : p.material === 'wood' ? .7 : .9;

const lerpDeg = (a: number, b: number, u: number) => {
  let diff = ((b - a + 540) % 360) - 180;
  if (diff < -180) diff += 360;
  return a + diff * u;
};

const wpPos = (w: WaypointInput): V3 => (Array.isArray(w) ? w : w.at);
const wpLookAt = (w: WaypointInput): V3 | null => (!Array.isArray(w) && w.lookAt ? w.lookAt : null);
const segYaw = (a: V3, b: V3, fallback: number) => {
  const dx = b[0] - a[0], dz = b[2] - a[2];
  return Math.hypot(dx, dz) > 0.04 ? (Math.atan2(dx, -dz) * 180) / Math.PI : fallback;
};

/** 人偶在进度 t（0–1）时的姿态：支持直线 at→to、多拐点 waypoints 以及停驻看展 lookAt + pauseSec（与后端 coords.ts 同源）。 */
export function dollPose(d: Doll, t: number, durationSec = 6): { at: V3; yaw: number; phase: number; walking: boolean; sitting: boolean } {
  // 47：Kimodo 动作自带真实根位移与转身，起点钉在 at、朝向用 facing；to 只当走位参考点
  if (ownsRootMotion(d)) return { at: d.at, yaw: d.facing, phase: 0, walking: false, sitting: false };
  const stops: { at: V3; lookAt: V3 | null; pauseSec: number }[] = [{ at: d.at, lookAt: null, pauseSec: 0 }];
  const push = (pt: V3, lookAt: V3 | null, pauseSec: number) => {
    const prev = stops[stops.length - 1]!;
    if (Math.hypot(pt[0] - prev.at[0], pt[2] - prev.at[2]) > 0.04) {
      stops.push({ at: pt, lookAt, pauseSec: Math.max(0, Math.min(4, pauseSec)) });
    } else if (lookAt || pauseSec > 0) {
      if (lookAt) prev.lookAt = lookAt;
      if (pauseSec > prev.pauseSec) prev.pauseSec = Math.max(0, Math.min(4, pauseSec));
    }
  };
  if (d.waypoints?.length) {
    for (const wp of d.waypoints) {
      if (Array.isArray(wp)) push(wp, null, 0);
      else push(wp.at, wp.lookAt ?? null, typeof wp.pauseSec === 'number' ? wp.pauseSec : wp.lookAt ? 1.0 : 0);
    }
  }
  if (d.to) push(d.to, null, 0);
  if (stops.length < 2) { const walk = d.pose === 'walk'; return { at: d.at, yaw: d.facing, phase: walk ? clamp01(t) * Math.PI * 6 : 0, walking: walk, sitting: d.pose === 'sit' }; }
  const segLens: number[] = [], yaws: number[] = [];
  let totalLen = 0;
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i]!.at, b = stops[i + 1]!.at;
    const l = Math.hypot(b[0] - a[0], b[2] - a[2]);
    segLens.push(l);
    yaws.push(segYaw(a, b, d.facing));
    totalLen += l;
  }
  if (totalLen <= 0.05) return { at: d.at, yaw: d.facing, phase: 0, walking: false, sitting: d.pose === 'sit' };
  const hasStops = stops.some(s => s.pauseSec > 0.05);
  const walkEnd = stops.length > 2 ? (hasStops ? 0.92 : 0.78) : 0.7;
  const turnEnd = stops.length > 2 ? (hasStops ? 0.98 : 0.92) : 0.85;
  const lastStop = stops[stops.length - 1]!;
  const lastYaw = (lastStop.lookAt ? segYaw(lastStop.at, lastStop.lookAt, d.facing) : null) ?? yaws[yaws.length - 1] ?? d.facing;

  if (!hasStops) {
    const cum: number[] = [0];
    for (const l of segLens) cum.push(cum[cum.length - 1]! + l);
    if (t <= walkEnd) {
      const p = smooth(t / walkEnd), dist = p * totalLen;
      let seg = 0;
      while (seg < yaws.length - 1 && cum[seg + 1]! < dist) seg++;
      const segLen = Math.max(1e-6, cum[seg + 1]! - cum[seg]!);
      const localU = clamp01((dist - cum[seg]!) / segLen);
      const at = lerp3(stops[seg]!.at, stops[seg + 1]!.at, localU);
      let yaw = yaws[seg]!;
      if (seg < yaws.length - 1 && localU > 0.75) yaw = lerpDeg(yaw, yaws[seg + 1]!, ((localU - 0.75) / 0.25) * 0.5);
      else if (seg > 0 && localU < 0.25) yaw = lerpDeg(yaws[seg - 1]!, yaw, 0.5 + (localU / 0.25) * 0.5);
      return { at, yaw, phase: (dist / 1.3) * Math.PI * 2, walking: true, sitting: false };
    }
    const turnU = clamp01((t - walkEnd) / (turnEnd - walkEnd));
    return { at: lastStop.at, yaw: lerpDeg(lastYaw, d.facing, smooth(turnU)), phase: (totalLen / 1.3) * Math.PI * 2, walking: false, sitting: false };
  }

  const safeDur = Math.max(2, durationSec);
  const rawPause = stops.reduce((acc, s) => acc + s.pauseSec, 0);
  const maxPause = safeDur * walkEnd * 0.48;
  const scale = rawPause > maxPause ? maxPause / rawPause : 1;
  const pauseFracs = stops.map(s => (s.pauseSec * scale) / safeDur);
  const walkBudget = Math.max(0.15, walkEnd - pauseFracs.reduce((a, b) => a + b, 0));
  type Span = { kind: 'pause'; stopIdx: number; t0: number; t1: number; dist: number } | { kind: 'walk'; segIdx: number; t0: number; t1: number; dist0: number; dist1: number };
  const spans: Span[] = [];
  let cursor = 0, distAcc = 0;
  for (let i = 0; i < stops.length; i++) {
    const pf = pauseFracs[i]!;
    if (pf > 1e-4) { spans.push({ kind: 'pause', stopIdx: i, t0: cursor, t1: cursor + pf, dist: distAcc }); cursor += pf; }
    if (i < segLens.length) {
      const wf = walkBudget * (segLens[i]! / totalLen);
      spans.push({ kind: 'walk', segIdx: i, t0: cursor, t1: cursor + wf, dist0: distAcc, dist1: distAcc + segLens[i]! });
      cursor += wf; distAcc += segLens[i]!;
    }
  }
  if (t <= cursor) {
    const active = spans.find(sp => t >= sp.t0 && t <= sp.t1 + 1e-6) ?? spans[spans.length - 1]!;
    const u = active.t1 > active.t0 ? clamp01((t - active.t0) / (active.t1 - active.t0)) : 1;
    if (active.kind === 'pause') {
      const st = stops[active.stopIdx]!;
      const inYaw = active.stopIdx > 0 ? yaws[active.stopIdx - 1]! : yaws[0] ?? d.facing;
      const outYaw = active.stopIdx < yaws.length ? yaws[active.stopIdx]! : d.facing;
      const watchYaw = st.lookAt ? segYaw(st.at, st.lookAt, inYaw) : outYaw;
      let yaw = watchYaw;
      if (u < 0.25) yaw = lerpDeg(inYaw, watchYaw, smooth(u / 0.25));
      else if (u > 0.78 && active.stopIdx < yaws.length) yaw = lerpDeg(watchYaw, outYaw, smooth((u - 0.78) / 0.22));
      return { at: st.at, yaw, phase: (active.dist / 1.3) * Math.PI * 2, walking: false, sitting: false };
    }
    const seg = active.segIdx, su = smooth(u);
    const at = lerp3(stops[seg]!.at, stops[seg + 1]!.at, su);
    let yaw = yaws[seg]!;
    if (seg < yaws.length - 1 && pauseFracs[seg + 1]! <= 1e-4 && u > 0.75) yaw = lerpDeg(yaw, yaws[seg + 1]!, ((u - 0.75) / 0.25) * 0.5);
    else if (seg > 0 && pauseFracs[seg]! <= 1e-4 && u < 0.25) yaw = lerpDeg(yaws[seg - 1]!, yaw, 0.5 + (u / 0.25) * 0.5);
    const curDist = active.dist0 + (active.dist1 - active.dist0) * su;
    return { at, yaw, phase: (curDist / 1.3) * Math.PI * 2, walking: true, sitting: false };
  }
  const turnU = clamp01((t - cursor) / Math.max(1e-4, turnEnd - cursor));
  return { at: lastStop.at, yaw: lerpDeg(lastYaw, d.facing, smooth(turnU)), phase: (totalLen / 1.3) * Math.PI * 2, walking: false, sitting: false };
}
// ── 舞台：装配一次，sample(t) 只更新变换 ──
const RADIUS = { slim: .16, average: .2, heavy: .25 } as const;
const SKIN: RGB = [226, 192, 162], HAIR: RGB = [42, 38, 36], SHOE: RGB = [40, 36, 34];

/** 分节人偶（首屏立刻能看、目录断开也在）：头、发髻、躯干、长袍下摆、四肢、鼻尖。 */
function blockDoll(d: Doll, track: Trash): { root: THREE.Group; sample: (t: number, live?: Doll) => void } {
  const H = d.heightM || 1.7, r = RADIUS[d.build ?? 'average'], cloth = d.color ?? [120, 128, 120] as RGB;
  const dark: RGB = [cloth[0] * .78, cloth[1] * .78, cloth[2] * .78], pants: RGB = [cloth[0] * .5, cloth[1] * .5, cloth[2] * .5];
  const mat = (c: RGB) => track.mat(new THREE.MeshStandardMaterial({ color: col3(c), roughness: .85 }));
  const clothM = mat(cloth), darkM = mat(dark), pantsM = mat(pants), skinM = mat(SKIN), hairM = mat(HAIR), shoeM = mat(SHOE);
  const mesh = (g: THREE.BufferGeometry, m: THREE.Material, y: number, parent: THREE.Object3D) => {
    track.geo(g); const x = new THREE.Mesh(g, m); x.position.y = y; x.castShadow = true; x.receiveShadow = true; parent.add(x); return x;
  };
  const root = new THREE.Group();
  const hipL = new THREE.Group(); hipL.position.set(-r * .5, H * .5, 0); root.add(hipL);
  const hipR = new THREE.Group(); hipR.position.set(r * .5, H * .5, 0); root.add(hipR);
  const leg = H * .47;
  for (const hip of [hipL, hipR]) { mesh(new THREE.CapsuleGeometry(r * .33, leg * .8, 3, 8), pantsM, -leg / 2, hip); mesh(new THREE.BoxGeometry(r * .62, r * .3, .24), shoeM, -leg, hip).position.z = -.05; }
  const shL = new THREE.Group(); shL.position.set(-r * 1.1, H * .79, 0); root.add(shL);
  const shR = new THREE.Group(); shR.position.set(r * 1.1, H * .79, 0); root.add(shR);
  const arm = H * .34;
  for (const sh of [shL, shR]) { mesh(new THREE.CapsuleGeometry(r * .28, arm * .78, 3, 8), clothM, -arm / 2, sh); mesh(new THREE.SphereGeometry(r * .26, 8, 6), skinM, -arm, sh); }
  mesh(new THREE.CylinderGeometry(r * 1.06, r * 1.25, H * .24, 12), darkM, H * .28 + H * .12, root);  // 长袍下摆
  mesh(new THREE.CylinderGeometry(r * .92, r, H * .31, 12), clothM, H * .5 + H * .155, root);          // 躯干
  mesh(new THREE.CylinderGeometry(H * .062, H * .062, H * .12, 12), skinM, H * .83 + H * .06, root);
  mesh(new THREE.SphereGeometry(H * .066, 12, 8), hairM, H * .96, root).position.z = -.01;
  mesh(new THREE.ConeGeometry(.018, .05, 6), skinM, H * .89, root).rotation.x = -Math.PI / 2;           // 鼻尖：看得出朝哪边（本地正面是 -z）
  const sample = (t: number, live?: Doll, dur = 6) => {
    const { at, yaw, phase, walking, sitting } = dollPose(live ?? d, t, dur), sw = walking ? Math.sin(phase) : 0;
    // 坐：腿朝正面（本地 -z）抬平，整体下沉到约 0.46 m 的坐高
    root.position.set(at[0], sitting ? Math.min(0, .46 - H * .5) : 0, at[2]); root.rotation.y = -(yaw * Math.PI) / 180;
    hipL.rotation.x = sitting ? Math.PI / 2 : .45 * sw; hipR.rotation.x = sitting ? Math.PI / 2 : -.45 * sw; shL.rotation.x = -.35 * sw; shR.rotation.x = .35 * sw;
  };
  sample(0);
  return { root, sample };
}

/** 本次装配借到的几何、材质、GLTF 引用：卸场时一次还清。 */
class Trash {
  private geos = new Set<THREE.BufferGeometry>(); private mats = new Set<THREE.Material>();
  private urls: string[] = []; private extra: (() => void)[] = [];
  geo<T extends THREE.BufferGeometry>(g: T) { this.geos.add(g); return g; }
  mat<T extends THREE.Material>(m: T) { this.mats.add(m); return m; }
  gltf(url: string) { this.urls.push(url); }
  also(f: () => void) { this.extra.push(f); }
  dispose() {
    for (const f of this.extra) f(); this.extra = [];
    for (const g of this.geos) g.dispose(); this.geos.clear();
    for (const m of this.mats) m.dispose(); this.mats.clear();
    for (const u of this.urls) releaseGltf(u); this.urls = [];
  }
}

/** 家具子部件：真实 PBR 木料、铁件、纸面。 */
const partMesh = (q: Part, track: Trash) => {
  const geo = track.geo(q.k === 'cyl' ? new THREE.CylinderGeometry(q.w / 2, q.w / 2, q.h, 14) : new THREE.BoxGeometry(q.w, q.h, q.d));
  const m = new THREE.Mesh(geo, track.mat(new THREE.MeshStandardMaterial({ color: col3(q.col), roughness: .75, metalness: .05 })));
  m.position.set(q.x, q.y + q.h / 2, q.z); m.castShadow = true; m.receiveShadow = true;
  return m;
};
/** 一件白模：认得出的家具按 furniture.ts 拆成木板、腿、面；其余画 box / cylinder / prism（局部坐标，位置与朝向挂在外层 group 上）。 */
function primGroup(p: WhiteboxPrim, track: Trash): THREE.Group {
  const g = new THREE.Group();
  const fur = p.from === 'shell' ? null : furnitureOf(p.label);
  if (fur) {
    const w = p.kind === 'box' ? p.s[0] : p.s[0] * 2, d = p.kind === 'box' ? p.s[2] : p.s[0] * 2;
    for (const q of fur.make(w, p.s[1], d)) g.add(partMesh(q, track));
    return g;
  }
  const geo = p.kind === 'box'
    ? new THREE.BoxGeometry(p.s[0], p.s[1], p.s[2])
    : new THREE.CylinderGeometry(p.s[0], p.s[0], p.s[1], p.kind === 'cylinder' ? 24 : Math.max(3, p.sides ?? 6));
  track.geo(geo);
  const m = new THREE.Mesh(geo, track.mat(new THREE.MeshStandardMaterial({ color: col3(matOf(p.label, p)), roughness: roughOf(p), transparent: false })));
  m.position.y = p.s[1] / 2; m.castShadow = !isGround(p); m.receiveShadow = true;
  g.add(m);
  return g;
}
/** 橙色描边高亮（hi / ai / selPrim）：给每个子网格挂一层略外扩的线框壳（挂在本地，跟着原变换走）。 */
function outline(src: THREE.Object3D, track: Trash, editOnly: THREE.Object3D[]) {
  const mat = track.mat(new THREE.MeshBasicMaterial({ color: ACCENT, wireframe: true, transparent: true, opacity: .8, depthWrite: false }));
  const list: THREE.Mesh[] = [];
  src.traverse(o => { const m = o as THREE.Mesh; if (m.isMesh) list.push(m); });
  for (const m of list) { const e = new THREE.Mesh(m.geometry, mat); e.scale.setScalar(1.015); e.userData.editOnly = true; m.add(e); editOnly.push(e); }
}
/** 提议虚影：橙色半透明面 + 线框。 */
function ghostify(src: THREE.Object3D, track: Trash, editOnly: THREE.Object3D[]) {
  src.userData.editOnly = true; editOnly.push(src); // 虚影整件只在编辑区出现
  const face = track.mat(new THREE.MeshStandardMaterial({ color: ACCENT, transparent: true, opacity: .2, roughness: .6, depthWrite: false }));
  const wire = track.mat(new THREE.MeshBasicMaterial({ color: ACCENT, wireframe: true, transparent: true, opacity: .55 }));
  const add2: THREE.Mesh[] = [];
  src.traverse(o => { const m = o as THREE.Mesh; if (!m.isMesh) return; m.material = face; m.castShadow = false; m.receiveShadow = false; add2.push(m); });
  for (const m of add2) m.add(new THREE.Mesh(m.geometry, wire));
}
export type StageOpts = {
  /** 编辑辅助物：网格、剖墙、虚影、描边。录制时全关。 */ edit: boolean;
  /** 高亮的部件 id（selPrim）。 */ selPrim?: string | null;
  /** 真骨骼人偶、公共库模型就绪后回调一次，让视口重画。 */ onReady?: () => void;
};
/** white 是当前实际在画的那一份：白模，或换入后的公共库模型（剖开、投影都按它调）。 */
type PrimNode = { p: WhiteboxPrim & Mark; group: THREE.Group; white: THREE.Group; /** 换成公共库模型了：材质是共享模板的，剖开不碰它。 */ model?: boolean };
export type Stage = {
  scene: THREE.Scene; prims: PrimNode[]; dolls: { d: Doll; root: THREE.Group; sample: (t: number, live?: Doll) => void; rootOffsetAt?: (t: number) => V3 }[];
  /** 拾取用：mesh → prim.id。 */ pickable: THREE.Object3D[]; pickOf: Map<THREE.Object3D, string>;
  /** 按 t 取样；live 传当前这帧的位置（拖人偶、拖家具只走这条路，不重装场景）。 */
  sample: (t: number, live?: Scene3) => void;
  /** 人物在进度 t 的世界位置（含普通走位与 Kimodo 真实根位移），供镜头跟随使用。 */
  dollPos: (id: string, t: number, live?: Scene3) => V3 | null;
  /** eye = null：撤掉剖墙，墙与顶棚恢复实体（机位监视器那一遍用）。 */
  cutaway: (eye: V3 | null) => void; ready: Promise<void>; dispose: () => void;
  /** 45：编辑辅助物（网格、房间轮廓、橙色描边、提议虚影）；机位监视器那一遍临时隐藏。 */
  editOnly: THREE.Object3D[];
  /** 47：绑定 Kimodo 动作的人物各自的 GLB 就绪情况；录制前据此报人报因，不录占位人偶。 */
  kimodoReady: Promise<{ name: string; why: string }[]>;
  /** 代理 GLB 加载后测得的真实主体包围盒（过滤超大 5km 海面/远景地坪）。 */
  heroBounds?: { min: V3; max: V3 } | null;
};

/** 柔和暗灰工作室背景 + 半球光 + 投柔影主方向光 + 补光。返回主光与半球光以便加载大尺度 Blender 场景时动态适配阴影盒。 */
function studio(scene: THREE.Scene, track: Trash) {
  const c = document.createElement('canvas'); c.width = 4; c.height = 256;
  const g = c.getContext('2d')!, grad = g.createLinearGradient(0, 0, 0, 256);
  grad.addColorStop(0, '#3a3d42'); grad.addColorStop(.55, '#2a2b2e'); grad.addColorStop(1, '#1e1d1c');
  g.fillStyle = grad; g.fillRect(0, 0, 4, 256);
  const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace;
  scene.background = tex; track.also(() => tex.dispose());
  const hemi = new THREE.HemisphereLight(0xdfe4ea, 0x2a2724, 1.1);
  scene.add(hemi);
  const key = new THREE.DirectionalLight(0xfff3e2, 2.1);
  key.position.set(-4.5, 8.5, 4); key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048); key.shadow.camera.near = .5; key.shadow.camera.far = 40;
  key.shadow.camera.left = -12; key.shadow.camera.right = 12; key.shadow.camera.top = 12; key.shadow.camera.bottom = -12;
  key.shadow.bias = -.0008; key.shadow.normalBias = .03;
  scene.add(key); scene.add(key.target); track.also(() => key.shadow.map?.dispose());
  const fill = new THREE.DirectionalLight(0xc8d4e4, .55); fill.position.set(5, 3.5, -5); scene.add(fill);
  return { key, hemi, fill };
}

/**
 * 装配舞台：同步先出白模、分节人偶（首屏不黑），异步换入 Mesh2Motion 真骨骼人偶与公共库模型。
 * ready 等到本次所有异步替换都落地（或各自回退），录制用它判是否可以开录。
 */
export function buildStage(sc: Scene3, o: StageOpts): Stage {
  const track = new Trash(), scene = new THREE.Scene(), editOnly: THREE.Object3D[] = [];
  const editAid = <T extends THREE.Object3D>(x: T) => { x.userData.editOnly = true; editOnly.push(x); return x; };
  let alive = true;
  const lights = studio(scene, track);
  // 接影地面（Blender 代理自带完整地坪/海面，不叠 80m 小方片避免阴影条纹）
  const floorGeo = track.geo(new THREE.PlaneGeometry(80, 80));
  const floor = new THREE.Mesh(floorGeo, track.mat(new THREE.ShadowMaterial({ opacity: .32 })));
  floor.rotation.x = -Math.PI / 2; floor.receiveShadow = true; floor.visible = !sc.blenderProxyUrl; scene.add(floor);
  if (o.edit) { const grid = new THREE.GridHelper(48, 48, 0x6e6a64, 0x3c3a37); (grid.material as THREE.Material).transparent = true; (grid.material as THREE.Material).opacity = .35; grid.position.y = .002; scene.add(editAid(grid)); track.also(() => grid.dispose()); }
  // 房间木地板 + 轮廓线（使用 Blender 低模代理时不铺木地板，仅保留编辑轮廓线辅助对齐）
  if (sc.room) {
    if (!sc.blenderProxyUrl) {
      const shape = new THREE.Shape(sc.room.outline.map(([x, z]) => new THREE.Vector2(x, -z)));
      const fg = track.geo(new THREE.ShapeGeometry(shape));
      const f = new THREE.Mesh(fg, track.mat(new THREE.MeshStandardMaterial({ color: col3([150, 118, 84]), roughness: .85, side: THREE.DoubleSide })));
      f.rotation.x = -Math.PI / 2; f.position.y = .004; f.receiveShadow = true; scene.add(f);
    }
    if (o.edit) {
      const ring = (y: number, opacity: number) => {
        const pts = sc.room!.outline.map(([x, z]) => new THREE.Vector3(x, y, z)); pts.push(pts[0].clone());
        const g = track.geo(new THREE.BufferGeometry().setFromPoints(pts));
        scene.add(editAid(new THREE.Line(g, track.mat(new THREE.LineBasicMaterial({ color: 0x78aadc, transparent: true, opacity })))));
      };
      ring(.006, .8); ring(sc.room.height, .3);
    }
  }
  // 白模部件 / PRD 51 Blender 低模代理
  const prims: PrimNode[] = [], pickable: THREE.Object3D[] = [], pickOf = new Map<THREE.Object3D, string>();
  const pending: Promise<unknown>[] = [];
  let stageRef: Stage | null = null;
  if (sc.blenderProxyUrl) {
    const proxyUrl = sc.blenderProxyUrl;
    pending.push(acquireGltf(proxyUrl).then(g => {
      if (!alive) { releaseGltf(proxyUrl); return; }
      track.gltf(proxyUrl);
      const clone = g.scene.clone(true);
      const hBox = new THREE.Box3(), fBox = new THREE.Box3(), tmp = new THREE.Box3();
      clone.updateMatrixWorld(true);
      clone.traverse(x => {
        const m = x as THREE.Mesh;
        if (!m.isMesh) return;
        // 双面渲染：Blender 默认双面，Three.js 默认 FrontSide 会把薄曲壳/法线翻转的屋面完全剔除成破洞
        const mats = Array.isArray(m.material) ? m.material : m.material ? [m.material] : [];
        for (const mt of mats) {
          if (mt && 'side' in mt) (mt as THREE.Material).side = THREE.DoubleSide;
        }
        tmp.setFromObject(m);
        if (tmp.isEmpty()) return;
        fBox.union(tmp);
        const sz = tmp.getSize(new THREE.Vector3());
        const isHugeBackdrop = Math.max(sz.x, sz.z) > 420 && sz.y <= 12;
        m.castShadow = !isHugeBackdrop && sc.blenderSpaceType !== 'indoor';
        m.receiveShadow = sc.blenderSpaceType !== 'indoor';
        // 过滤 >420m 的超大背景海面/远景草坪，确保相机与阴影盒精确围绕主建筑而非 5 公里海面
        if (!isHugeBackdrop) hBox.union(tmp);
      });
      const chosen = !hBox.isEmpty() ? hBox : !fBox.isEmpty() ? fBox : null;
      if (chosen) {
        const c = chosen.getCenter(new THREE.Vector3());
        const sz = chosen.getSize(new THREE.Vector3());
        const span = Math.max(12, sz.x, sz.z);
        if (sc.blenderSpaceType === 'indoor') {
          // 室内展厅关闭外部太阳硬投影，避免屋顶投影把室内切黑，适当提升环境与补光看清展品
          lights.key.castShadow = false;
          lights.key.intensity = 1.25;
          lights.hemi.intensity = 1.45;
          lights.fill.intensity = 0.85;
        } else if (span > 60) {
          // 超大室外建筑（>60m）在 WebGL 预演中关闭单层双面薄壳自投影，彻底根治广场与屋面上的斜向斑马阴影条纹
          lights.key.castShadow = false;
          lights.key.position.set(c.x - span * 0.75, c.y + span * 1.05, c.z + span * 0.65);
          lights.key.target.position.copy(c);
          lights.key.target.updateMatrixWorld();
          lights.key.intensity = 2.0;
          lights.hemi.intensity = 1.35;
          lights.fill.intensity = 0.75;
          clone.traverse(x => {
            const m = x as THREE.Mesh;
            if (m.isMesh) { m.castShadow = false; m.receiveShadow = false; }
          });
        } else {
          const r = Math.max(24, span * 0.72);
          lights.key.position.set(c.x - r * 0.75, c.y + r * 1.15, c.z + r * 0.65);
          lights.key.target.position.copy(c);
          lights.key.target.updateMatrixWorld();
          lights.key.shadow.camera.left = -r;
          lights.key.shadow.camera.right = r;
          lights.key.shadow.camera.top = r;
          lights.key.shadow.camera.bottom = -r;
          lights.key.shadow.camera.near = Math.max(1, r * 0.05);
          lights.key.shadow.camera.far = r * 4.5;
          lights.key.shadow.camera.updateProjectionMatrix();
          lights.key.shadow.normalBias = Math.max(0.06, r * 0.0022);
          lights.key.shadow.bias = -0.0005;
        }
        if (stageRef) {
          stageRef.heroBounds = {
            min: [chosen.min.x, chosen.min.y, chosen.min.z],
            max: [chosen.max.x, chosen.max.y, chosen.max.z],
          };
        }
      }
      scene.add(clone);
      o.onReady?.();
    }, () => { /* 加载失败时不阻塞人物与机位交互 */ }));
  }
  for (const p of sc.blenderProxyUrl ? [] : sc.prims) {
    const group = new THREE.Group(), white = primGroup(p, track);
    group.position.set(p.c[0], p.c[1], p.c[2]); group.rotation.y = ((p.rotY ?? 0) * Math.PI) / 180;
    group.add(white); scene.add(group);
    const node: PrimNode = { p, group, white };
    if (p.ghost) { ghostify(group, track, editOnly); }
    else {
      const draggable = p.from !== 'shell' && p.s[1] > .06;
      if (draggable) white.traverse(x => { if ((x as THREE.Mesh).isMesh) { pickable.push(x); pickOf.set(x, p.id); } });
      if (o.edit && (p.hi || p.ai || p.id === o.selPrim)) outline(white, track, editOnly);
      // 公共库模型：加载中或失败都留着白模
      const url = p.vaultModelId ? sc.vaultModels?.[p.vaultModelId] : null;
      if (url) pending.push(acquireGltf(url).then(g => {
        if (!alive) { releaseGltf(url); return; }
        track.gltf(url);
        // group 已经带着 prim.c 与 rotY（底面中心就是旋转枢轴，架上道具的 c.y 原样保留），这里只要局部对齐
        const fitted = fitModel(g.scene, primBox(p.kind, p.s), [0, 0, 0], 0);
        if (!fitted) return; // 零尺寸或没有可见 mesh：回退白模
        group.remove(white);
        group.add(fitted);
        node.white = fitted; node.model = true;
        if (o.edit && (p.hi || p.ai || p.id === o.selPrim)) outline(fitted, track, editOnly);
        o.onReady?.(); // 换入模型后立即重画（主视口与机位监视器）
        if (draggable) { for (const [k, v] of [...pickOf]) if (v === p.id) { pickOf.delete(k); const i = pickable.indexOf(k); if (i >= 0) pickable.splice(i, 1); }
          fitted.traverse(x => { if ((x as THREE.Mesh).isMesh) { pickable.push(x); pickOf.set(x, p.id); } }); }
      }, () => { /* 失败：白模照旧 */ }));
    }
    prims.push(node);
  }
  // 人偶：先分节占位，真骨骼就绪后在当前 t 整体换入
  const dolls: Stage['dolls'] = [];
  const kimodoPending: Promise<{ name: string; why: string } | null>[] = [];
  for (const d of sc.dolls) {
    const holder = new THREE.Group(); scene.add(holder);
    const block = blockDoll(d, track);
    if (d.ghost) ghostify(block.root, track, editOnly);
    else if (o.edit && (d.hi || d.ai)) outline(block.root, track, editOnly);
    holder.add(block.root);
    const entry: Stage['dolls'][number] = { d, root: holder, sample: block.sample };
    dolls.push(entry);
    // 47：Kimodo 动作自带骨架 GLB，不需要 Mesh2Motion 目录也能换入真骨骼
    const kimodo = d.motion?.kind === 'kimodo';
    if ((sc.catalog || kimodo) && !d.ghost) {
      const dur = sc.durationSec ?? 3;
      const stripRootXY = kimodo && !ownsRootMotion(d);
      const job = buildRigDoll({ catalog: sc.catalog ?? { rigs: [] }, motion: d.motion ?? null, heightM: d.heightM || 1.7, color: d.color ?? null, durationSec: dur, mode: 'stage', stripRootXY })
        .then((rig: RigDoll) => {
          if (!alive) { rig.dispose(); return null; }  // 迟到的实例直接丢弃并释放引用
          track.also(() => rig.dispose());
          holder.remove(block.root);
          holder.add(rig.root);
          entry.rootOffsetAt = rig.rootOffsetAt;
          entry.sample = (t: number, live?: Doll, liveDur?: number) => {
            const { at, yaw, walking, sitting } = dollPose(live ?? entry.d, t, liveDur ?? dur);
            rig.root.position.set(at[0], 0, at[2]); rig.root.rotation.y = -(yaw * Math.PI) / 180;
            rig.sample({ t, walk: walking ? 1 : 0, sitting });
          };
          return null;
        }, (e: unknown) => ({ name: d.name || d.id, why: (e as Error).message || '动作没载入' }));
      pending.push(job.then(() => { /* 目录或动作不可用：保留同色分节人偶、走位和朝向 */ }));
      if (kimodo) kimodoPending.push(job);
    }
  }
  /** 取样：live 是这一帧最新的变换（拖动中逐帧更新，不重装场景）。 */
  const sample = (t: number, live?: Scene3) => {
    const curDur = live?.durationSec ?? sc.durationSec ?? 6;
    for (const e of dolls) (e.sample as (t: number, live?: Doll, dur?: number) => void)(t, live?.dolls.find(x => x.id === e.d.id), curDur);
    if (!live) return;
    for (const n of prims) {
      const p = live.prims.find(x => x.id === n.p.id); if (!p) continue;
      n.group.position.set(p.c[0], p.c[1], p.c[2]); n.group.rotation.y = ((p.rotY ?? 0) * Math.PI) / 180;
      // 等比缩放：外层 group 统一倍率，白模与异步换入的 GLB 一起变，枢轴仍是底面中心
      n.group.scale.setScalar(p.liveK ?? 1);
    }
  };
  sample(0);
  // 剖开：编辑视角下，墙心在房间中心靠镜头这一侧的墙、以及顶棚半透明；机位和录制始终实体
  const ctr: V3 = sc.room ? [sc.room.outline.reduce((s, p) => s + p[0], 0) / sc.room.outline.length, 0, sc.room.outline.reduce((s, p) => s + p[1], 0) / sc.room.outline.length] : [0, 0, 0];
  const cutaway = (eye: V3 | null) => {
    if (!o.edit) return;
    const dx = eye ? eye[0] - ctr[0] : 0, dz = eye ? eye[2] - ctr[2] : 0, l = Math.hypot(dx, dz) || 1;
    for (const n of prims) {
      if (n.p.ghost || n.model) continue; // 公共库模型的材质是共享模板的，不能就地改（会串到 04 预览）
      const want = !eye ? 1 : isRoof(n.p) ? .12 : isWall(n.p) && ((n.p.c[0] - ctr[0]) * dx + (n.p.c[2] - ctr[2]) * dz) / l > .5 ? .18 : 1;
      n.white.traverse(x => {
        const m = x as THREE.Mesh; if (!m.isMesh) return;
        const mat = m.material as THREE.MeshStandardMaterial; if (!mat || Array.isArray(m.material)) return;
        mat.transparent = want < 1; mat.opacity = want; mat.depthWrite = want >= 1; m.castShadow = want >= 1 && !isGround(n.p);
      });
    }
  };
  const ready = Promise.allSettled(pending).then(() => { if (alive) o.onReady?.(); });
  const kimodoReady = Promise.all(kimodoPending).then(xs => xs.filter((x): x is { name: string; why: string } => !!x));
  const dollPos = (id: string, t: number, live?: Scene3): V3 | null => {
    const e = dolls.find(x => x.d.id === id);
    const liveDoll = live?.dolls.find(x => x.id === id) ?? e?.d;
    if (!liveDoll) return null;
    const pose = dollPose(liveDoll, t, live?.durationSec ?? sc.durationSec ?? 6);
    if (e?.rootOffsetAt) {
      const localOff = e.rootOffsetAt(t);
      const worldOff = rotateY(localOff, -(pose.yaw * Math.PI) / 180);
      return add(pose.at, worldOff);
    }
    return pose.at;
  };
  const stageObj: Stage = { scene, prims, dolls, pickable, pickOf, sample, dollPos, cutaway, ready, kimodoReady, editOnly, heroBounds: null, dispose: () => { alive = false; track.dispose(); scene.clear(); } };
  stageRef = stageObj;
  return stageObj;
}
/**
 * 录预演：独立的离屏 1280×720 WebGLRenderer，按 N = max(1, round(durationSec × 24)) 逐帧推进 t = i / max(1, N−1)。
 * 成片只含地面、实体、人偶和道具：标签、手柄、网格、轨迹、视锥、遮幅、虚影、剖开透明一律关掉。
 * 资源最多等 10 秒，超时就按分节人偶 / 白模回退继续录，绝不卡死；finally 里把 mixer、GLTF 引用、几何材质、
 * renderer 和 canvas 全部释放（forceContextLoss），连录十次也不会耗尽 WebGL 上下文，不影响在线视口与 04 预览。
 */
export async function recordShot(sc: Scene3, cam: Cam, durationSec: number, onTick?: (t: number) => void): Promise<{ video: Blob; poster: Blob | null }> {
  const W = 1280, H = 720, FPS = 24;
  const canvas = document.createElement('canvas'); canvas.width = W; canvas.height = H;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true, alpha: false });
  renderer.setPixelRatio(1); renderer.setSize(W, H, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace; renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.toneMappingExposure = 1;
  renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  // 冻结输入：虚影、高亮、选中都不进成片
  const frozen: Scene3 = { ...sc, prims: sc.prims.filter(p => !p.ghost).map(p => ({ ...p, ghost: false, hi: false, ai: false })), dolls: sc.dolls.filter(d => !d.ghost).map(d => ({ ...d, ghost: false, hi: false, ai: false })) };
  const stage = buildStage(frozen, { edit: false });
  const keys = cleanCamKeys(sc.vaultCamKeys);
  const camera = new THREE.PerspectiveCamera(cam.fov, 16 / 9, .08, 8000);
  let rec: MediaRecorder | null = null, stream: MediaStream | null = null;
  try {
    // 等必要资源就绪（真骨骼人偶、公共库模型），超时按回退继续
    await Promise.race([stage.ready, new Promise(r => window.setTimeout(r, 10_000))]);
    // 47：绑定了 Kimodo 动作就必须等它的 GLB 真就绪，失败或超时报出具体人物与原因，不录占位人偶
    if (frozen.dolls.some(d => d.motion?.kind === 'kimodo')) {
      const TIMEOUT = Symbol('timeout');
      const r = await Promise.race([stage.kimodoReady, new Promise<typeof TIMEOUT>(res => window.setTimeout(() => res(TIMEOUT), 30_000))]);
      if (r === TIMEOUT) throw new Error('本机 Kimodo 动作还没加载完（超过 30 秒），没有开录。请稍后重录预演。');
      if (r.length) throw new Error(`这些人物的 Kimodo 动作没加载成功，没有开录：${r.map(x => `${x.name}（${x.why}）`).join('；')}。修好后重录预演。`);
    }
    const frame = (t: number) => {
      const v = camAt(cam, t, keys, frozen.dolls, (id, tt) => stage.dollPos(id, tt), frozen.stageObstacles, durationSec, frozen.stageNavGrid);
      camera.fov = v.fov; camera.position.set(...v.eye); camera.lookAt(v.target[0], v.target[1], v.target[2]); camera.updateProjectionMatrix();
      stage.sample(t);
      renderer.render(stage.scene, camera);
    };
    frame(0);
    const poster = await new Promise<Blob | null>(res => canvas.toBlob(res, 'image/png'));
    stream = canvas.captureStream(FPS);
    const vtrack = stream.getVideoTracks()[0] as MediaStreamTrack & { requestFrame?: () => void };
    const mime = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find(m => MediaRecorder.isTypeSupported(m)) ?? '';
    rec = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 6_000_000 } : undefined);
    const chunks: Blob[] = []; rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
    const done = new Promise<void>(res => { rec!.onstop = () => res(); });
    rec.start(200);
    const N = Math.max(1, Math.round(durationSec * FPS)), span = 1000 / FPS;
    for (let i = 0; i < N; i++) {
      const t0 = performance.now();
      const t = i / Math.max(1, N - 1);
      frame(t);
      if (typeof vtrack?.requestFrame === 'function') vtrack.requestFrame(); // 支持手动送帧就按 24fps 精确送
      onTick?.(t);
      const wait = span - (performance.now() - t0);
      await new Promise<void>(r => window.setTimeout(r, Math.max(1, wait)));
    }
    rec.stop(); await done;
    const video = new Blob(chunks, { type: (mime || 'video/webm').split(';')[0] });
    if (!video.size) throw new Error('录出来是空的，请重录预演。');
    return { video, poster };
  } finally {
    try { if (rec && rec.state !== 'inactive') rec.stop(); } catch { /* 已经停了 */ }
    stream?.getTracks().forEach(tr => tr.stop());
    stage.dispose();
    renderer.dispose(); renderer.forceContextLoss(); canvas.remove();
  }
}

// ── 在线视口 ──
export type ViewportHandle = { fit: () => void };
/** 画布逻辑像素矩形，左上原点。 */
type Rect = { x: number; y: number; w: number; h: number };
/** 机位视角的 16:9 取景框（与录制 1280×720 同比例，宽高比不符时留边）。 */
const frame16 = (w: number, h: number): Rect => {
  const fw = Math.round(Math.min(w - 24, (h - 24) * 16 / 9)), fh = Math.round(fw * 9 / 16);
  return { x: Math.round((w - fw) / 2), y: Math.round((h - fh) / 2), w: fw, h: fh };
};
const aim = (c: THREE.PerspectiveCamera, v: View, aspect: number) => {
  c.fov = v.fov; c.aspect = aspect; c.position.set(...v.eye); c.lookAt(v.target[0], v.target[1], v.target[2]); c.updateProjectionMatrix();
};
const stop = (e: React.SyntheticEvent) => e.stopPropagation();
export const Viewport3 = forwardRef<ViewportHandle, {
  scene: Scene3; cam: Cam | null; mode: 'editor' | 'camera'; t: number; selDoll: string | null; editable: boolean;
  onSelDoll: (id: string | null) => void; onMoveDoll: (id: string, p: V3, which?: 'at' | 'to') => void; onMoveWaypoint?: (id: string, index: number, p: V3) => void; onMoveCam: (which: 'eye' | 'target' | 'end', p: V3) => void;
  /** 拖家具（房间壳、虚影不能拖）。 */ onMovePrim?: (id: string, c: V3) => void;
  /** 点选中的白模道具：右栏按它显示「公共库 3D 模型」绑定控件。 */ selPrim?: string | null;
  onSelPrim?: (id: string | null) => void;
  /** 松手时：拖过人偶或机位就提交一次。 */ onCommit: () => void;
  /** 45：机位监视器里的「机位视角」一键切换。 */ onCameraView?: () => void;
}>(function Viewport3(props, ref) {
  const host = useRef<HTMLDivElement>(null), overlay = useRef<HTMLCanvasElement>(null), pipEl = useRef<HTMLDivElement>(null);
  const [pipOpen, setPipOpen] = useState(true);
  /** 监视器矩形直接量 DOM（与 CSS 同一个框，缩放窗口、高 DPR 下都对齐）；折叠或不显示时 null。 */
  const pipRect = (): Rect | null => { const e = pipEl.current; return e?.dataset.open ? { x: e.offsetLeft, y: e.offsetTop, w: e.offsetWidth, h: e.offsetHeight } : null; };
  const orbit = useRef({ yaw: .55, pitch: .62, dist: 13, target: [0, .8, 0] as V3 });
  const last = useRef<{ view: View; w: number; h: number } | null>(null);
  const drag = useRef<{ kind: 'orbit' | 'pan' | 'doll' | 'waypoint' | 'cam' | 'prim'; to?: boolean; wpIndex?: number; id?: string; which?: 'eye' | 'target' | 'end'; x: number; y: number; plane?: number; moved?: boolean } | null>(null);
  const P = useRef(props); P.current = props;
  const gl = useRef<{ renderer: THREE.WebGLRenderer; camera: THREE.PerspectiveCamera; pip: THREE.PerspectiveCamera; helpers: THREE.Group; stage: Stage | null; envRT: THREE.WebGLRenderTarget } | null>(null);
  const helperTrash = useRef<Trash | null>(null);
  const raf = useRef(0);
  const stageDollPos = (id: string, tt: number) => gl.current?.stage?.dollPos(id, tt, P.current.scene) ?? null;
  const viewOf = (): View => {
    const p = P.current, o = orbit.current;
    const editorFov = p.scene.blenderProxyUrl && p.scene.blenderSpaceType === 'indoor' ? 58 : 45;
    return p.mode === 'camera' && p.cam ? camAt(p.cam, p.t, p.scene.vaultCamKeys, p.scene.dolls, stageDollPos, p.scene.stageObstacles, p.scene.durationSec ?? 6, p.scene.stageNavGrid)
      : { eye: add(o.target, [Math.cos(o.pitch) * Math.sin(o.yaw) * o.dist, Math.sin(o.pitch) * o.dist, Math.cos(o.pitch) * Math.cos(o.yaw) * o.dist]), target: o.target, fov: editorFov };
  };
  const request = () => { cancelAnimationFrame(raf.current); raf.current = requestAnimationFrame(draw); };
  // WebGL：抗锯齿、ACESFilmic、sRGB、PCFSoftShadow（far=8000 支持大尺度室外建筑与海面不裁切）
  useEffect(() => {
    const el = host.current!;
    const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: false, logarithmicDepthBuffer: true });
    renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace; renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.domElement.className = 'lv-gl';
    el.insertBefore(renderer.domElement, el.firstChild);
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envRT = pmrem.fromScene(new RoomEnvironment(), 0.04);
    pmrem.dispose();
    const camera = new THREE.PerspectiveCamera(45, 1, .08, 8000);
    gl.current = { renderer, camera, pip: new THREE.PerspectiveCamera(45, 16 / 9, .08, 8000), helpers: new THREE.Group(), stage: null, envRT };
    const ro = new ResizeObserver(request); ro.observe(el);
    request();
    return () => {
      cancelAnimationFrame(raf.current); ro.disconnect();
      gl.current?.stage?.dispose(); helperTrash.current?.dispose(); helperTrash.current = null;
      envRT.dispose();
      renderer.dispose(); renderer.forceContextLoss(); renderer.domElement.remove(); gl.current = null;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // 场景变了（白模、人物、绑定、模式）就重新装配；同一份数据只装一次，拖时间条只刷新 t
  // 只认影响几何装配的东西：位置、朝向、走位都走 sample 的 live 分支，拖动时不重装（不然会反复重载 GLB）
  const sceneKey = JSON.stringify([
    props.mode, props.scene.room, props.scene.durationSec, props.selPrim, !!props.scene.catalog,
    props.scene.blenderProxyUrl ?? null, props.scene.blenderVersion ?? 0, props.scene.blenderSpaceType ?? null,
    props.scene.prims.map(p => [p.id, p.kind, p.s, p.sides, p.label, p.material, p.color, p.from, p.vaultModelId ?? null, !!p.ghost, !!p.hi, !!p.ai]),
    props.scene.dolls.map(d => [d.id, d.name, d.heightM, d.build, d.color, motionKey(d.motion), ownsRootMotion(d), !!d.ghost, !!d.hi, !!d.ai]),
    props.scene.vaultModels ?? null,
  ]);
  const fitNow = () => {
    const sc = P.current.scene;
    const loadedHero = gl.current?.stage?.heroBounds ?? null;
    const activeBounds = loadedHero ?? (sc.blenderProxyUrl ? sc.blenderBounds ?? null : null);
    if (sc.blenderProxyUrl && activeBounds) {
      const lo = activeBounds.min, hi = activeBounds.max;
      const dx = Math.max(2, hi[0] - lo[0]), dy = Math.max(2, hi[1] - lo[1]), dz = Math.max(2, hi[2] - lo[2]);
      const cx = (lo[0] + hi[0]) / 2, cz = (lo[2] + hi[2]) / 2;
      const span = Math.max(dx, dz);
      // 室内模式：初始编辑视角直接落在展厅内部（人视高度，看向中央展陈），不必从屋顶外使劲滚轮放大
      if (sc.blenderSpaceType === 'indoor') {
        const innerDist = Math.max(4.5, Math.min(Math.min(dx, dz) * 0.42, 16));
        orbit.current = {
          yaw: 0.72,
          pitch: 0.16,
          dist: innerDist,
          target: [cx, lo[1] + Math.min(3.2, dy * 0.30), cz],
        };
        request();
        return;
      }
      // 室外模式：过滤极端 5km 海面残值，把默认拉远距离稳控在主建筑 1.05x（<=360m）
      const clampedSpan = span > 500 ? 280 : span;
      orbit.current = {
        yaw: 0.62,
        pitch: 0.48,
        dist: Math.max(18, Math.min(360, clampedSpan * 1.05)),
        target: [cx, lo[1] + Math.min(14, dy * 0.32), cz],
      };
      request();
      return;
    }
    const pts: V3[] = [...(sc.room?.outline.map(([x, z]) => [x, 0, z] as V3) ?? []), ...(sc.blenderProxyUrl ? [] : sc.prims.flatMap(p => [[p.c[0] - p.s[0] / 2, p.c[1], p.c[2] - (p.kind === 'box' ? p.s[2] : p.s[0]) / 2], [p.c[0] + p.s[0] / 2, p.c[1] + p.s[1], p.c[2] + (p.kind === 'box' ? p.s[2] : p.s[0]) / 2]] as V3[])), ...sc.dolls.map(d => d.at)];
    if (!pts.length) { orbit.current = { yaw: .55, pitch: .62, dist: 13, target: [0, .8, 0] }; request(); return; }
    const lo = [0, 1, 2].map(i => Math.min(...pts.map(p => p[i]))), hi = [0, 1, 2].map(i => Math.max(...pts.map(p => p[i])));
    const size = Math.max(hi[0] - lo[0], hi[2] - lo[2], 4);
    orbit.current = { yaw: .55, pitch: .62, dist: size * 1.25, target: [(lo[0] + hi[0]) / 2, Math.min(1.2, (lo[1] + hi[1]) / 2), (lo[2] + hi[2]) / 2] };
    request();
  };
  const fittedProxyRef = useRef<string | null>(null);
  useEffect(() => {
    const g = gl.current; if (!g) return;
    g.stage?.dispose();
    const curProxy = P.current.scene.blenderProxyUrl ? `${P.current.scene.blenderProxyUrl}#v${P.current.scene.blenderVersion ?? 0}` : null;
    g.stage = buildStage(P.current.scene, {
      edit: P.current.mode === 'editor',
      selPrim: P.current.selPrim,
      onReady: () => {
        if (curProxy && fittedProxyRef.current !== curProxy && g.stage?.heroBounds) {
          fittedProxyRef.current = curProxy;
          fitNow();
          return;
        }
        request();
      },
    });
    // 挂载轻量 RoomEnvironment IBL，让金属铝板、玻璃幕墙与海面正常反射环境光而非发黑
    g.stage.scene.environment = g.envRT.texture;
    g.stage.scene.environmentIntensity = 0.85;
    g.stage.scene.add(g.helpers);
    request();
    return () => { /* 下一次装配前统一 dispose */ };
  }, [sceneKey]); // eslint-disable-line react-hooks/exhaustive-deps

  /** 编辑辅助物：机位视锥、运镜轨迹、随 t 更新的 CameraHelper。每帧重建（都是几十条线，便宜）。 */
  const editHelpers = () => {
    const g = gl.current!, p = P.current;
    helperTrash.current?.dispose(); g.helpers.clear();
    if (p.mode !== 'editor' || !p.cam) return;
    const track = new Trash(); helperTrash.current = track;
    const line = (pts: V3[], color: number, opacity = 1, dashed = false) => {
      const geo = track.geo(new THREE.BufferGeometry().setFromPoints(pts.map(q => new THREE.Vector3(...q))));
      const mat = track.mat(dashed ? new THREE.LineDashedMaterial({ color, transparent: true, opacity, dashSize: .18, gapSize: .12 })
        : new THREE.LineBasicMaterial({ color, transparent: true, opacity }));
      const l = new THREE.Line(geo, mat); if (dashed) l.computeLineDistances();
      g.helpers.add(l);
    };
    const keys = cleanCamKeys(p.scene.vaultCamKeys);
    const dur = p.scene.durationSec ?? 6;
    const v = camAt(p.cam, p.t, keys, p.scene.dolls, stageDollPos, p.scene.stageObstacles, dur, p.scene.stageNavGrid);
    if (keys) {
      // 锚定并对齐朝向后的橙色轨迹（若同时开启跟随则叠加实时跟随轨迹）
      if (p.cam.followEntityId) {
        const pts: V3[] = [];
        for (let i = 0; i <= 24; i++) pts.push(camAt(p.cam, i / 24, keys, p.scene.dolls, stageDollPos, p.scene.stageObstacles, dur, p.scene.stageNavGrid).eye);
        line(pts, ACCENT, .9);
      } else {
        const yaw = vaultCamYaw(p.cam, keys[0]);
        line(keys.map(k => add(p.cam!.eye, rotateY(sub(k.position, keys[0].position), yaw))), ACCENT, .9);
      }
      const shot = new THREE.PerspectiveCamera(p.cam.fov, 16 / 9, .3, 1.6);
      shot.position.set(...v.eye); shot.lookAt(v.target[0], v.target[1], v.target[2]); shot.updateMatrixWorld();
      const helper = new THREE.CameraHelper(shot); helper.update();
      (helper.material as THREE.Material & { color?: THREE.Color }).color?.setHex(ACCENT);
      g.helpers.add(shot, helper); track.also(() => helper.dispose());
    } else {
      const shot = new THREE.PerspectiveCamera(p.cam.fov, 16 / 9, .3, 1.6);
      shot.position.set(...v.eye); shot.lookAt(v.target[0], v.target[1], v.target[2]); shot.updateMatrixWorld();
      const helper = new THREE.CameraHelper(shot); helper.update();
      (helper.material as THREE.Material & { color?: THREE.Color }).color?.setHex(ACCENT);
      g.helpers.add(shot, helper); track.also(() => helper.dispose());
      line([v.eye, v.target], ACCENT, .35);
      if (p.cam.followEntityId) {
        const pts: V3[] = [];
        for (let i = 0; i <= 16; i++) pts.push(camAt(p.cam, i / 16, null, p.scene.dolls, stageDollPos, p.scene.stageObstacles, dur, p.scene.stageNavGrid).eye);
        const span = Math.hypot(pts[pts.length - 1][0] - pts[0][0], pts[pts.length - 1][1] - pts[0][1], pts[pts.length - 1][2] - pts[0][2]);
        if (span > 0.05) line(pts, ACCENT, .85, true);
      } else if (p.cam.end) {
        line([p.cam.eye, p.cam.end.eye], ACCENT, .8, true); line([p.cam.end.eye, p.cam.end.target], ACCENT, .25, true);
      }
    }
  };

  /** 2D 叠层：人偶 / 家具标签、朝向短线、走位虚线、机位文字手柄、机位视角的 16:9 遮幅。 */
  const drawOverlay = (w: number, h: number, pr: Rect | null) => {
    const c = overlay.current!, dpr = Math.min(1.5, window.devicePixelRatio || 1), p = P.current;
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    const ctx = c.getContext('2d')!; ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, w, h);
    const cam = gl.current!.camera, v3 = new THREE.Vector3();
    const P2 = (q: V3): [number, number] | null => {
      v3.set(q[0], q[1], q[2]);
      const z = v3.clone().sub(cam.position).dot(cam.getWorldDirection(new THREE.Vector3()));
      if (z < .05) return null;
      v3.project(cam);
      return [(v3.x * .5 + .5) * w, (-v3.y * .5 + .5) * h];
    };
    const seg = (a: V3, b: V3, style: string, width = 1, dash: number[] = []) => {
      const A = P2(a), B = P2(b); if (!A || !B) return;
      ctx.setLineDash(dash); ctx.strokeStyle = style; ctx.lineWidth = width;
      ctx.beginPath(); ctx.moveTo(A[0], A[1]); ctx.lineTo(B[0], B[1]); ctx.stroke(); ctx.setLineDash([]);
    };
    if (p.mode === 'editor') {
      ctx.font = '500 11px "IBM Plex Mono", "Noto Sans SC", monospace';
      for (const d of p.scene.dolls) {
        const { at, yaw } = dollPose(d, p.t, p.scene.durationSec ?? 6), a = (yaw * Math.PI) / 180;
        seg([at[0], .012, at[2]], [at[0] + Math.sin(a) * .5, .012, at[2] - Math.cos(a) * .5], 'rgba(255,214,150,.9)', 2);
        const pathPts: V3[] = [d.at, ...(d.waypoints ?? []).map(wpPos), ...(d.to ? [d.to] : [])];
        if (pathPts.length > 1) {
          for (let i = 0; i < pathPts.length - 1; i++) {
            const a = pathPts[i]!, b = pathPts[i + 1]!;
            seg([a[0], .02, a[2]], [b[0], .02, b[2]], 'rgba(255,122,26,.85)', 1.6, [4, 4]);
          }
          (d.waypoints ?? []).forEach((wp, wi) => {
            const pos = wpPos(wp);
            const look = wpLookAt(wp);
            if (look) seg([pos[0], .04, pos[2]], [look[0], .04, look[2]], 'rgba(96,165,250,.85)', 1.4, [3, 3]);
            const wpPt = P2([pos[0], .04, pos[2]]);
            if (!wpPt) return;
            ctx.fillStyle = look ? '#60a5fa' : '#fbbf24'; ctx.strokeStyle = '#ff7a1a'; ctx.lineWidth = 1.5;
            ctx.beginPath(); ctx.arc(wpPt[0], wpPt[1], 5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
            ctx.fillStyle = look ? 'rgba(147,197,253,.95)' : 'rgba(251,191,36,.95)';
            ctx.fillText(look ? `展点${wi + 1}` : `拐点${wi + 1}`, wpPt[0] + 8, wpPt[1] + 4);
          });
          if (d.to) {
            const toPt = P2([d.to[0], .04, d.to[2]]);
            if (toPt) {
              ctx.strokeStyle = '#ff7a1a'; ctx.lineWidth = 1.5;
              ctx.beginPath(); ctx.arc(toPt[0], toPt[1], 5, 0, Math.PI * 2); ctx.stroke();
              ctx.fillStyle = 'rgba(255,160,90,.95)'; ctx.fillText(`${d.name}终点`, toPt[0] + 8, toPt[1] + 4);
            }
          }
        }
        const q = P2([at[0], (d.heightM || 1.7) + .15, at[2]]); if (!q) continue;
        ctx.fillStyle = d.id === p.selDoll || d.hi || d.ai ? '#ff7a1a' : d.ghost ? 'rgba(255,160,90,.95)' : '#f4f1ea';
        ctx.fillText(d.name + (d.ghost ? ' · 提议' : ''), q[0] + 6, q[1]);
      }
      if (!p.scene.blenderProxyUrl) {
        for (const q of p.scene.prims) {
          if (!q.label) continue;
          const s = P2([q.c[0], q.c[1] + q.s[1], q.c[2]]); if (!s) continue;
          ctx.fillStyle = q.ghost ? 'rgba(255,160,90,.85)' : q.id === p.selPrim ? '#ff7a1a' : q.hi ? '#ff7a1a' : 'rgba(236,232,224,.7)';
          ctx.fillText(q.label, s[0] + 4, s[1] - 3);
        }
      }
      if (p.cam) {
        const e = p.cam;
        const dot = (q: V3, label: string, filled: boolean) => {
          const s = P2(q); if (!s) return;
          ctx.fillStyle = '#ff7a1a'; ctx.strokeStyle = '#ff7a1a'; ctx.lineWidth = 1.5;
          ctx.beginPath(); ctx.arc(s[0], s[1], 6, 0, Math.PI * 2); filled ? ctx.fill() : ctx.stroke();
          ctx.fillStyle = '#ff7a1a'; ctx.fillText(label, s[0] + 9, s[1] + 4);
        };
        dot(e.eye, '机位', true); dot(e.target, '看向', false);
        if (e.end) dot(e.end.eye, p.scene.vaultCamKeys?.length ? '终点（备用）' : '终点', false);
      }
    }
    if (p.mode === 'camera') {
      const fw = Math.min(w - 24, (h - 24) * 16 / 9), fh = fw * 9 / 16, x0 = (w - fw) / 2, y0 = (h - fh) / 2;
      ctx.fillStyle = 'rgba(13,11,14,.72)';
      ctx.fillRect(0, 0, w, y0); ctx.fillRect(0, y0 + fh, w, h - y0 - fh); ctx.fillRect(0, y0, x0, fh); ctx.fillRect(x0 + fw, y0, w - x0 - fw, fh);
      ctx.strokeStyle = 'rgba(236,235,231,.55)'; ctx.lineWidth = 1; ctx.strokeRect(x0 + .5, y0 + .5, fw, fh);
    }
    // 机位监视器区域不画编辑标签（成片里没有它们）
    if (pr) ctx.clearRect(pr.x, pr.y, pr.w, pr.h);
  };

  function draw() {
    const g = gl.current, el = host.current; if (!g || !el || !g.stage) return;
    const w = el.clientWidth, h = el.clientHeight; if (w < 10 || h < 10) return;
    const p = P.current, view = viewOf(), r = g.renderer, st = g.stage;
    // 机位视角按录制的 16:9 取景：只在居中 16:9 框里画，框外清成底色留边；拾取、投影也按这个框
    const box = p.mode === 'camera' ? frame16(w, h) : { x: 0, y: 0, w, h };
    last.current = { view, w, h };
    r.setSize(w, h, false);
    aim(g.camera, view, box.w / box.h);
    st.sample(p.t, p.scene); // 每帧只取样一次，两遍共用
    st.cutaway(view.eye);
    editHelpers();
    r.setScissorTest(false); r.setViewport(0, 0, w, h); r.clear();
    if (p.mode === 'camera') { r.setViewport(box.x, h - box.y - box.h, box.w, box.h); r.setScissor(box.x, h - box.y - box.h, box.w, box.h); r.setScissorTest(true); }
    r.render(st.scene, g.camera);
    // 第二遍：右下 16:9 机位监视器（同一 renderer / canvas / rAF）；setViewport / setScissor 用逻辑像素，three 内部乘 DPR，原点在左下
    const pr = p.mode === 'editor' && p.cam ? pipRect() : null;
    if (pr && pr.w > 8 && pr.h > 8) {
      aim(g.pip, camAt(p.cam!, p.t, p.scene.vaultCamKeys, p.scene.dolls, stageDollPos, p.scene.stageObstacles, p.scene.durationSec ?? 6, p.scene.stageNavGrid), pr.w / pr.h);
      const hidden = [g.helpers, ...st.editOnly].filter(x => x.visible);
      for (const x of hidden) x.visible = false;
      st.cutaway(null); // 墙、顶棚恢复实体、深度写入与投影，和 recordShot 看到的一样
      const y = h - pr.y - pr.h;
      r.setViewport(pr.x, y, pr.w, pr.h); r.setScissor(pr.x, y, pr.w, pr.h); r.setScissorTest(true);
      r.clear(true, true, false);
      r.render(st.scene, g.pip);
      for (const x of hidden) x.visible = true;
      st.cutaway(view.eye);
    }
    r.setScissorTest(false); r.setViewport(0, 0, w, h);
    drawOverlay(w, h, pr);
  }
  useEffect(request);
  // 看全部：按室内/室外 Blender 主体包围盒或房间白模范围摆编辑视角
  useImperativeHandle(ref, () => ({ fit: fitNow }));

  // ── 拾取与拖动 ──
  const ndc = (x: number, y: number) => { const L = last.current!; return new THREE.Vector2((x / L.w) * 2 - 1, -(y / L.h) * 2 + 1); };
  const ray = new THREE.Raycaster();
  /** 屏幕点打到高度 h 的水平面上。 */
  const onPlane = (x: number, y: number, h: number): V3 | null => {
    const g = gl.current!; ray.setFromCamera(ndc(x, y), g.camera);
    const hit = ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), -h), new THREE.Vector3());
    return hit ? [hit.x, hit.y, hit.z] : null;
  };
  const screen = (q: V3): [number, number] | null => {
    const g = gl.current!, L = last.current!, v = new THREE.Vector3(q[0], q[1], q[2]);
    if (v.clone().sub(g.camera.position).dot(g.camera.getWorldDirection(new THREE.Vector3())) < .05) return null;
    v.project(g.camera);
    return [(v.x * .5 + .5) * L.w, (-v.y * .5 + .5) * L.h];
  };
  const round = (p: V3): V3 => [Math.round(p[0] * 100) / 100, Math.round(p[1] * 100) / 100, Math.round(p[2] * 100) / 100];
  const down = (e: React.PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect(), x = e.clientX - rect.left, y = e.clientY - rect.top;
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* 合成事件没有真指针 */ }
    const p = P.current, g = gl.current; if (!g || !last.current) return;
    if (p.mode !== 'editor') return;
    // 命中次序：机位手柄 → 人物走位终点 → 人物 → 家具
    if (p.editable && p.cam) for (const which of ['end', 'eye', 'target'] as const) {
      const q = which === 'eye' ? p.cam.eye : which === 'target' ? p.cam.target : p.cam.end?.eye; if (!q) continue;
      const s = screen(q); if (s && Math.hypot(s[0] - x, s[1] - y) < 12) { drag.current = { kind: 'cam', which, x, y, plane: q[1] }; return; }
    }
    if (p.editable) for (const d of p.scene.dolls) {
      if (d.ghost) continue;
      if (d.waypoints?.length && p.onMoveWaypoint) {
        for (let wi = 0; wi < d.waypoints.length; wi++) {
          const wp = wpPos(d.waypoints[wi]!);
          const s = screen([wp[0], .04, wp[2]]);
          if (s && Math.hypot(s[0] - x, s[1] - y) < 14) { p.onSelDoll(d.id); drag.current = { kind: 'waypoint', id: d.id, wpIndex: wi, x, y }; return; }
        }
      }
      if (!d.to) continue;
      const s = screen([d.to[0], .04, d.to[2]]);
      if (s && Math.hypot(s[0] - x, s[1] - y) < 14) { p.onSelDoll(d.id); drag.current = { kind: 'doll', id: d.id, x, y, to: true }; return; }
    }
    let best: { id: string; d: number } | null = null;
    for (const d of p.scene.dolls) {
      if (d.ghost) continue;
      const s = screen([d.at[0], (d.heightM || 1.7) * .65, d.at[2]]); if (!s) continue;
      const dd = Math.hypot(s[0] - x, s[1] - y); if (dd < 28 && (!best || dd < best.d)) best = { id: d.id, d: dd };
    }
    if (best) { p.onSelDoll(best.id); drag.current = { kind: 'doll', id: best.id, x, y, to: e.shiftKey }; return; }
    // 家具：Raycaster 只打已登记的实体子网格（不打高亮线框壳），映射到所属 prim.id；点中就同时选中（右栏显示绑定控件）
    if (g.stage) {
      ray.setFromCamera(ndc(x, y), g.camera);
      const hits = ray.intersectObjects(g.stage.pickable, false);
      const id = hits.length ? g.stage.pickOf.get(hits[0].object) : undefined;
      if (id) {
        p.onSelPrim?.(id);
        const prim = p.scene.prims.find(q => q.id === id);
        if (p.onMovePrim && prim) { drag.current = { kind: 'prim', id, x, y, plane: prim.c[1] }; return; }
      } else p.onSelPrim?.(null);
    }
    drag.current = { kind: e.shiftKey || e.button === 2 ? 'pan' : 'orbit', x, y };
  };
  const move = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current; if (!d) return;
    const rect = e.currentTarget.getBoundingClientRect(), x = e.clientX - rect.left, y = e.clientY - rect.top, o = orbit.current, p = P.current;
    if (p.mode !== 'editor') return;
    if (d.kind === 'orbit') {
      const minPitch = p.scene.blenderSpaceType === 'indoor' ? -0.45 : 0.04;
      o.yaw -= (x - d.x) * .008;
      o.pitch = Math.max(minPitch, Math.min(1.5, o.pitch + (y - d.y) * .006));
      request();
    }
    else if (d.kind === 'pan') {
      const L = last.current!, f = new THREE.Vector3(...sub(L.view.target, L.view.eye)).normalize();
      const r = new THREE.Vector3().crossVectors(f, new THREE.Vector3(0, 1, 0)).normalize();
      const k = o.dist / (L.h / 2 / Math.tan((L.view.fov * Math.PI / 180) / 2));
      o.target = add(o.target, add(mul([r.x, r.y, r.z], -(x - d.x) * k), [0, (y - d.y) * k, 0])); request();
    }
    else if (d.kind === 'doll' && d.id && p.editable) { const q = onPlane(x, y, 0); if (q) { d.moved = true; p.onMoveDoll(d.id, round([q[0], 0, q[2]]), d.to ? 'to' : 'at'); } }
    else if (d.kind === 'waypoint' && d.id && d.wpIndex != null && p.editable) { const q = onPlane(x, y, 0); if (q) { d.moved = true; p.onMoveWaypoint?.(d.id, d.wpIndex, round([q[0], 0, q[2]])); } }
    else if (d.kind === 'prim' && d.id) { const q = onPlane(x, y, d.plane ?? 0); if (q) { d.moved = true; p.onMovePrim?.(d.id, round([q[0], d.plane ?? 0, q[2]])); } }
    else if (d.kind === 'cam' && d.which) { const q = onPlane(x, y, d.plane ?? 1.5); if (q) { d.moved = true; p.onMoveCam(d.which, round([q[0], d.plane ?? 1.5, q[2]])); } }
    d.x = x; d.y = y;
  };
  const up = () => { const d = drag.current; drag.current = null; if (d?.moved && (d.kind === 'doll' || d.kind === 'waypoint' || d.kind === 'cam' || d.kind === 'prim')) P.current.onCommit(); };
  const wheel = (e: React.WheelEvent) => {
    if (P.current.mode !== 'editor') return;
    const o = orbit.current;
    const sc = P.current.scene;
    const isIndoor = sc.blenderSpaceType === 'indoor';
    const hb = gl.current?.stage?.heroBounds ?? sc.blenderBounds;
    const span = hb ? Math.min(600, Math.max(hb.max[0] - hb.min[0], hb.max[2] - hb.min[2], 12)) : 30;
    const minDist = isIndoor ? 1.2 : 2.5;
    const maxDist = isIndoor ? Math.max(45, span * 2.2) : Math.max(160, span * 4.0);
    // 指数平滑放大/缩小（比旧版 0.001 灵敏 ~4x，且室外不再被死锁在 40m）
    const step = Math.max(-0.5, Math.min(0.5, e.deltaY * 0.004));
    o.dist = Math.max(minDist, Math.min(maxDist, o.dist * Math.exp(step)));
    request();
  };
  return <div ref={host} className="lv-canvas" data-tour-viewport="3d" data-mode={props.mode} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onWheel={wheel} onContextMenu={e => e.preventDefault()} aria-label="白模视口">
    <canvas ref={overlay} className="lv-labels" aria-hidden="true" />
    {/* 45：右下 16:9 机位监视器。画面由同一 WebGL 画布第二遍绘制，这个框只量矩形、放按钮、拦截指针（不挪动舞台） */}
    {props.mode === 'editor' && props.cam && <div ref={pipEl} className="lv-pip" data-open={pipOpen ? '1' : undefined}
      onPointerDown={stop} onPointerMove={stop} onPointerUp={stop} onPointerCancel={stop} onWheel={stop} onTouchStart={stop} onDoubleClick={stop}>
      {pipOpen ? <div className="lv-pip-bar">
        <span>机位 · 16:9</span>
        {props.onCameraView && <button type="button" onClick={props.onCameraView}>机位视角</button>}
        <button type="button" aria-label="折叠机位监视器" title="折叠" onClick={() => setPipOpen(false)}>—</button>
      </div> : <button type="button" className="lv-pip-open" onClick={() => setPipOpen(true)}>▣ 机位监视</button>}
    </div>}
  </div>;
});
