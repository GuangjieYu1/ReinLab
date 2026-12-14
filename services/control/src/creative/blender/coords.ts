/**
 * PRD 51 §2：Three.js（右手 Y-up，米）↔ Blender（右手 Z-up，米）精确换算。
 *
 * - C(x, y, z) = (x, -z, y)  （绕 +X 旋转 +90°）
 * - C⁻¹(X, Y, Z) = (X, Z, -Y)
 * - facing（度）：0 朝 Three -Z，90 朝 +X → Blender 前向 (sinθ, cosθ, 0)，外层根绕 +Z 旋 -θ
 * - fov（垂直角，度）→ Blender HORIZONTAL sensor fit（sensor_width=36mm）焦距 lens（mm）
 */

import type { V3 } from '@reinlab/contracts';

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
