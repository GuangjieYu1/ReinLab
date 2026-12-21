// 43 Batch 2 · 共享 Three.js 资产层（PRD 43 §2）：GLTF 单例加载 + 引用计数、Mesh2Motion / kalidokit 动作采样、model3d 装配。
// 04 预览台（VaultPreview）、03 在线视口（Viewport3）和离屏录预演共用这一份；所有采样都按 t ∈ [0,1] 确定性求值，
// 拖到同一个 t 永远是同一个姿态（倒拖、跳播、重录都从段起点重放到目标时刻）。
import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import * as SkeletonUtils from 'three/examples/jsm/utils/SkeletonUtils.js';
import type { CameraKey, Catalog, KimodoMotion, Rig, Sequence, Skeleton, V3, VaultAsset, VaultPose } from '../../../../../packages/contracts/src/vault';

export type RGB = [number, number, number];

// ── GLTF 缓存与引用计数 ──
// 文件 URL 由适配器换成 /backend 同源地址；glTF 的外置 buffer / 纹理是相对入口的路径，
// GLTFLoader 会相对入口 URL 解析，正好落回同一个 files/ 目录（服务端支持相对路径读取）。
const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
type Held = { p: Promise<GLTF>; n: number };
const held = new Map<string, Held>();

function disposeTree(root: THREE.Object3D) {
  const seen = new Set<THREE.Material | THREE.Texture>();
  root.traverse(o => {
    const m = o as THREE.Mesh;
    if (m.geometry) m.geometry.dispose();
    const list = Array.isArray(m.material) ? m.material : m.material ? [m.material] : [];
    for (const mat of list) {
      if (seen.has(mat)) continue; seen.add(mat);
      for (const v of Object.values(mat as unknown as Record<string, unknown>)) {
        const tex = v as THREE.Texture;
        if (tex && (tex as { isTexture?: boolean }).isTexture && !seen.has(tex)) { seen.add(tex); tex.dispose(); }
      }
      mat.dispose();
    }
  });
}

/** 取一份模板（同一 URL 的并发请求合并，失败移出缓存可重试）。拿到就要 releaseGltf 还。 */
export function acquireGltf(url: string): Promise<GLTF> {
  let e = held.get(url);
  if (!e) {
    const p = loader.loadAsync(url);
    e = { p, n: 0 }; held.set(url, e);
    p.catch(() => { if (held.get(url) === e) held.delete(url); });
  }
  e.n++;
  return e.p;
}
/** 还一份；最后一个使用者还完就逐出并 dispose 几何、材质、纹理。 */
export function releaseGltf(url: string) {
  const e = held.get(url); if (!e) return;
  if (--e.n > 0) return;
  held.delete(url);
  e.p.then(g => disposeTree(g.scene), () => { /* 加载本来就失败了 */ });
}
/** 现在还活着的模板数（排查泄漏用）。 */
export const heldGltfCount = () => held.size;

// ── Mesh2Motion 目录 ──
let catalogP: Promise<Catalog> | null = null;
/** 目录只取一次；失败清空缓存，允许重试。 */
export function catalogOf(fetch: () => Promise<Catalog>): Promise<Catalog> {
  return (catalogP ??= fetch().catch(e => { catalogP = null; throw e as Error; }));
}

// ── model3d 装配 ──
/** 详情里的 entryPath 必须命中 files[].path，取同源 URL。 */
export function modelUrlOf(a: VaultAsset): string | null {
  if (a.content.type !== 'model3d') return null;
  const entry = a.content.entryPath;
  return a.files.find(f => f.path === entry)?.url ?? null;
}
/** prim 的目标外框（米）：box 取 s，cylinder / prism 取 [直径, 高, 直径]。 */
export const primBox = (kind: string, s: V3): V3 => kind === 'box' ? [s[0], s[1], s[2]] : [s[0] * 2, s[1], s[0] * 2];

/**
 * 把模板等比缩放到目标外框里最大可容纳的尺寸，底面中心落到 c，再绕 Y 轴旋 rotY（度）。
 * 零尺寸或没有可见 mesh 返回 null（调用方回退白模）。
 */
export function fitModel(template: THREE.Object3D, box: V3, c: V3, rotY: number): THREE.Group | null {
  let meshes = 0;
  template.traverse(o => { if ((o as THREE.Mesh).isMesh) meshes++; });
  if (!meshes) return null;
  const obj = SkeletonUtils.clone(template);
  const bb = new THREE.Box3().setFromObject(obj);
  if (bb.isEmpty()) return null;
  const dim = bb.getSize(new THREE.Vector3());
  if (Math.max(dim.x, dim.y, dim.z) < 1e-4) return null;
  const s = Math.min(box[0] / Math.max(1e-4, dim.x), box[1] / Math.max(1e-4, dim.y), box[2] / Math.max(1e-4, dim.z));
  if (!isFinite(s) || s <= 0) return null;
  obj.traverse(o => { const m = o as THREE.Mesh; if (m.isMesh) { m.castShadow = true; m.receiveShadow = true; } });
  // 缩放、对齐都加在外层，模板根节点自带的偏移原样保留（直接改 obj.position 会把它抹掉）
  const ctr = bb.getCenter(new THREE.Vector3());
  const fitBox = new THREE.Group();
  fitBox.add(obj); fitBox.scale.setScalar(s); fitBox.position.set(-ctr.x * s, -bb.min.y * s, -ctr.z * s);
  const g = new THREE.Group();
  g.add(fitBox); g.position.set(c[0], c[1], c[2]); g.rotation.y = (rotY * Math.PI) / 180;
  return g;
}

// ── 动作：Mesh2Motion Sequence、kalidokit VaultPose[]、47 本机 Kimodo 骨架 GLB ──
export type ResolvedMotion =
  | { kind: 'sequence'; seq: Sequence }
  | { kind: 'poses'; poses: VaultPose[] }
  | { kind: 'kimodo'; skeleton: Skeleton; url: string; frames: number; fps: number };
/** 47 · 按 entryPath 从本资产 files 里取同源 GLB URL（不依赖 Mesh2Motion catalog）。 */
export function kimodoMotionOf(a: VaultAsset): { kind: 'kimodo'; skeleton: Skeleton; url: string; frames: number; fps: number } | null {
  if (a.content.type !== 'motion') return null;
  const m = a.content.motion as KimodoMotion;
  if (m.engine !== 'kimodo') return null;
  const url = a.files.find(f => f.path === m.entryPath)?.url;
  if (!url) return null;
  return { kind: 'kimodo', skeleton: m.skeleton, url, frames: m.frames, fps: m.fps || 30 };
}
/** 人偶每帧的驱动量：t 是镜头进度，walk 是走路权重（0 停、1 走），sitting 是坐姿。 */
export type Drive = { t: number; walk: number; sitting: boolean };
export type RigDoll = {
  root: THREE.Group; heightM: number; sample: (d: Drive) => void; dispose: () => void;
  /** 47 Kimodo：root 本地空间的根关节相对首帧位移（XZ 平面），供相机跟随读取真实根轨迹。 */
  rootOffsetAt?: (t: number) => V3;
};

/** 骨名映射：vault-samplers.POSE_BONES 的逻辑骨名 → rig 里的实际骨头。 */
const BONE_ALIASES: Record<string, string[]> = {
  spine: ['spine', 'spine1', 'spine_01', 'chest', 'torso', 'upperchest'],
  head: ['head', 'neck'],
  leftArm: ['leftarm', 'arm_l', 'upperarm_l', 'leftupperarm', 'armleft', 'upperarmleft', 'shoulder_l'],
  leftForeArm: ['leftforearm', 'forearm_l', 'lowerarm_l', 'leftlowerarm', 'forearmleft'],
  rightArm: ['rightarm', 'arm_r', 'upperarm_r', 'rightupperarm', 'armright', 'upperarmright', 'shoulder_r'],
  rightForeArm: ['rightforearm', 'forearm_r', 'lowerarm_r', 'rightlowerarm', 'forearmright'],
  leftUpLeg: ['leftupleg', 'thigh_l', 'upleg_l', 'leftthigh', 'upperleg_l', 'leftupperleg'],
  leftLeg: ['leftleg', 'shin_l', 'leg_l', 'leftshin', 'lowerleg_l', 'leftlowerleg'],
  rightUpLeg: ['rightupleg', 'thigh_r', 'upleg_r', 'rightthigh', 'upperleg_r', 'rightupperleg'],
  rightLeg: ['rightleg', 'shin_r', 'leg_r', 'rightshin', 'lowerleg_r', 'rightlowerleg'],
};
const flat = (s: string) => s.toLowerCase().replace(/mixamorig:?/g, '').replace(/[\s_.:-]/g, '');
function findBone(root: THREE.Object3D, logical: string): THREE.Object3D | null {
  const aliases = (BONE_ALIASES[logical] ?? [logical]).map(flat);
  let exact: THREE.Object3D | null = null, loose: THREE.Object3D | null = null;
  root.traverse(o => {
    if (exact || !o.name) return;
    const n = flat(o.name);
    if (aliases.includes(n)) exact = o;
    else if (!loose && aliases.some(a => n.endsWith(a) || n.startsWith(a))) loose = o;
  });
  return exact ?? loose;
}

/** 去掉水平根位移（坐标系无关：按父骨世界旋转算出骨局部的「竖直向上」轴，只保留沿竖直轴的起伏，水平分量钉回首帧，避免 Z-up 骨架被归零沉地）。 */
function stripRootMotion(clip: THREE.AnimationClip, rigRoot: THREE.Object3D): THREE.AnimationClip {
  const c = clip.clone();
  rigRoot.updateMatrixWorld(true);
  const invRoot = new THREE.Quaternion();
  rigRoot.getWorldQuaternion(invRoot).invert();
  const up = new THREE.Vector3(), p0 = new THREE.Vector3(), p = new THREE.Vector3(), pq = new THREE.Quaternion();
  for (const tr of c.tracks) {
    if (!tr.name.endsWith('.position')) continue;
    const rawName = tr.name.slice(0, tr.name.lastIndexOf('.'));
    const node = flat(rawName);
    if (!/hips|pelvis|root|armature/.test(node)) continue;
    const v = tr.values as unknown as Float32Array;
    if (v.length < 3) continue;
    // 找该骨的父级世界旋转，把世界 +Y 旋到该骨的局部空间
    const obj = rigRoot.getObjectByName(rawName);
    if (obj?.parent) {
      obj.parent.getWorldQuaternion(pq).premultiply(invRoot).invert();
      up.set(0, 1, 0).applyQuaternion(pq).normalize();
    } else {
      up.set(0, 1, 0);
    }
    p0.set(v[0], v[1], v[2]);
    for (let i = 0; i + 2 < v.length; i += 3) {
      p.set(v[i] - p0.x, v[i + 1] - p0.y, v[i + 2] - p0.z);
      const lift = p.dot(up);
      v[i] = p0.x + up.x * lift;
      v[i + 1] = p0.y + up.y * lift;
      v[i + 2] = p0.z + up.z * lift;
    }
  }
  return c;
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

// ── 47 · Kimodo 骨架人偶 ──
/** Kimodo GLB 只有节点层级（SOMA 30 / G1 34 关节）；这里沿父子边挂连杆，按骨架表加头与躯干辨识体。 */
export type KimodoDoll = RigDoll & { /** 全程根轨迹覆盖的范围（root 本地空间，04 取景用） */ range: THREE.Box3 };
const HEAD_RE = /^(head|head_link|neck)$/i, NECK_RE = /neck/i;
const TORSO_RE = /^(chest|spine|spine1|spine2|torso|torso_link|waist|waist_pitch_skel|waist_roll_skel|waist_yaw_skel|pelvis_link|pelvis_skel)$/i;

/**
 * 本机 Kimodo 动作人偶：克隆节点层级、独立 mixer，按归一化 t 确定性采样（末帧停住，反向拖动一致）。
 * mode='stage' 时内部相对首帧根位置做水平归零（保留首帧之后的真实迈步与转身，不经过 stripRootMotion）；
 * mode='vault' 保留完整根轨迹，range 给镜头覆盖整段运动范围。
 */
export async function buildKimodoDoll(o: {
  motion: { kind: 'kimodo'; skeleton: Skeleton; url: string; frames: number; fps: number };
  heightM: number; color?: RGB | null; mode?: 'stage' | 'vault'; stripRootXY?: boolean;
}): Promise<KimodoDoll> {
  const gltf = await acquireGltf(o.motion.url);
  const url = o.motion.url;
  const geos: THREE.BufferGeometry[] = [], mats: THREE.Material[] = [];
  let mixer: THREE.AnimationMixer | null = null;
  try {
    const clip = gltf.animations[0];
    if (!clip) throw new Error('这个动作文件里没有动画轨。');
    const inner = SkeletonUtils.clone(gltf.scene);
    // 关节节点：根节点及其全部后代（GLB 里没有 mesh）
    const joints: THREE.Object3D[] = [];
    inner.traverse(n => { if (n !== inner) joints.push(n); });
    if (!joints.length) throw new Error('这个动作文件里没有骨架节点。');
    // 1) 先在未采样的中立绑定姿态量身形与「上」轴，避免首帧下蹲/俯卧把人偶错误放大或误判 Z-up
    inner.updateMatrixWorld(true);
    const restPts = joints.map(j => j.getWorldPosition(new THREE.Vector3()));
    const boxRest = new THREE.Box3().setFromPoints(restPts), sizeRest = boxRest.getSize(new THREE.Vector3());
    const upAxis = sizeRest.z > sizeRest.y * 1.2 ? 'z' : 'y';
    const upFix = new THREE.Quaternion();
    if (upAxis === 'z') upFix.setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2); // Z-up → Y-up
    const span = Math.max(0.05, upAxis === 'z' ? sizeRest.z : sizeRest.y);

    // 2) 中立姿态下挂几何：连杆挂在父关节上，随姿势一起动
    const body = new THREE.MeshStandardMaterial({ color: o.color ? new THREE.Color(o.color[0] / 255, o.color[1] / 255, o.color[2] / 255) : 0x2a2826, roughness: .8 });
    const joint = new THREE.MeshStandardMaterial({ color: body.color.clone().multiplyScalar(.72), roughness: .55 });
    mats.push(body, joint);
    const jr = span * .022;
    const jg = new THREE.SphereGeometry(jr, 10, 8); geos.push(jg);
    const dir = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0), q = new THREE.Quaternion();
    for (const j of joints) {
      j.add(new THREE.Mesh(jg, joint));
      const p = j.parent;
      if (!p || p === inner) continue; // 根节点下的第一段没有可画的父子边
      const len = j.position.length();
      if (len < 1e-4) continue; // 零长度边略去
      const g = new THREE.CapsuleGeometry(Math.min(len * .34, span * .028), Math.max(.004, len - jr), 3, 8); geos.push(g);
      const m = new THREE.Mesh(g, body);
      dir.copy(j.position).normalize();
      m.quaternion.copy(q.setFromUnitVectors(up, dir));
      m.position.copy(dir).multiplyScalar(len / 2);
      p.add(m);
    }
    // 头与躯干辨识体（中立姿态下把「竖直向上」换到该关节局部空间；无独立 Head 的 G1 挂在躯干上方）
    const byName = (re: RegExp) => joints.find(j => re.test(j.name)) ?? null;
    const headNode = byName(HEAD_RE) ?? joints.filter(j => NECK_RE.test(j.parent?.name ?? '')).at(-1) ?? null;
    const torsoNode = byName(TORSO_RE);
    const upIn = (n: THREE.Object3D) => {
      const wq = n.getWorldQuaternion(new THREE.Quaternion()).invert();
      return new THREE.Vector3(0, 1, 0).applyQuaternion(upFix.clone().invert()).applyQuaternion(wq).normalize();
    };
    if (torsoNode) {
      const g = new THREE.CapsuleGeometry(span * .072, span * .14, 4, 10); geos.push(g);
      const m = new THREE.Mesh(g, body), u = upIn(torsoNode);
      m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), u); m.position.copy(u.multiplyScalar(span * .07));
      torsoNode.add(m);
    }
    if (headNode) {
      const g = new THREE.SphereGeometry(span * .062, 14, 12); geos.push(g);
      const m = new THREE.Mesh(g, body); m.position.copy(upIn(headNode).multiplyScalar(span * .045)); headNode.add(m);
    } else if (torsoNode) {
      const g = new THREE.SphereGeometry(span * .062, 14, 12); geos.push(g);
      const m = new THREE.Mesh(g, body); m.position.copy(upIn(torsoNode).multiplyScalar(span * .24)); torsoNode.add(m);
    }
    inner.traverse(x => { const m = x as THREE.Mesh; if (m.isMesh) { m.castShadow = true; m.receiveShadow = true; m.frustumCulled = false; } });

    // 3) 绑定 AnimationMixer：每次采样先解除 clampWhenFinished 置上的 paused，确保任意帧数可来回拖动
    mixer = new THREE.AnimationMixer(inner);
    const action = mixer.clipAction(clip);
    action.setLoop(THREE.LoopOnce, 1); action.clampWhenFinished = true; action.enabled = true; action.play();
    const dur = clip.duration > 0 ? clip.duration : Math.max(0.033, (Math.max(2, o.motion.frames) - 1) / (o.motion.fps || 30));
    const setT = (t: number) => { action.paused = false; mixer!.setTime(clamp01(t) * dur); };
    setT(0);
    inner.updateMatrixWorld(true);

    // 4) 首帧定朝向（左右关节均值校准到 facing=0 → -Z，右手系里「左」= -X）
    const pts = joints.map(j => j.getWorldPosition(new THREE.Vector3()));
    const side = (re: RegExp) => {
      const v = new THREE.Vector3(); let n = 0;
      joints.forEach((j, i) => { if (re.test(j.name)) { v.add(pts[i]); n++; } });
      return n ? v.multiplyScalar(1 / n) : null;
    };
    const left = side(/(^|[_.\s])l($|[_.\s0-9])|left/i), right = side(/(^|[_.\s])r($|[_.\s0-9])|right/i);
    const yaw = new THREE.Quaternion();
    if (left && right) {
      const lat = left.clone().sub(right).applyQuaternion(upFix);
      if (Math.hypot(lat.x, lat.z) > 1e-4) yaw.setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.atan2(lat.z, lat.x) - Math.PI);
    }

    // 层级：root（03 放到 cast.at）→ align（朝向、缩放、一次性地面基准）→ shift（舞台模式归零首帧根位移）→ inner
    const shift = new THREE.Group(); shift.add(inner);
    const align = new THREE.Group(); align.add(shift);
    const root = new THREE.Group(); root.add(align);
    align.quaternion.copy(yaw).multiply(upFix);
    const rootNode = joints[0]?.parent === inner ? joints[0] : null;
    if ((o.mode ?? 'stage') === 'stage' && rootNode) {
      const p0 = rootNode.position.clone();
      if (upAxis === 'z') shift.position.set(-p0.x, -p0.y, 0); else shift.position.set(-p0.x, 0, -p0.z);
    }
    const setTWithStrip = (t: number) => {
      setT(t);
      if (o.stripRootXY && rootNode) {
        if (upAxis === 'z') shift.position.set(-rootNode.position.x, -rootNode.position.y, 0);
        else shift.position.set(-rootNode.position.x, 0, -rootNode.position.z);
      }
    };
    setTWithStrip(0);
    // 统一按中立身形 span 缩放到 heightM，再按首帧最低点设一次地面基准（保留跳跃与下蹲起伏）
    align.scale.setScalar((o.heightM || 1.7) / span);
    root.updateMatrixWorld(true);
    align.position.y = -new THREE.Box3().setFromPoints(joints.map(j => j.getWorldPosition(new THREE.Vector3()))).min.y;

    // 全程覆盖范围 + 根轨迹采样：04 预览据此取景，03 镜头跟随据此追踪 Kimodo 真实根位移
    const range = new THREE.Box3();
    const STEPS = 48;
    const rootSamples: V3[] = [];
    const rootJoint = joints[0] ?? null;
    let p0: THREE.Vector3 | null = null;
    for (let i = 0; i <= STEPS; i++) {
      setTWithStrip(i / STEPS); root.updateMatrixWorld(true);
      for (const j of joints) range.expandByPoint(j.getWorldPosition(new THREE.Vector3()));
      if (rootJoint) {
        const w = rootJoint.getWorldPosition(new THREE.Vector3());
        if (!p0) p0 = w.clone();
        rootSamples.push(o.stripRootXY ? [0, 0, 0] : [w.x - p0.x, 0, w.z - p0.z]);
      }
    }
    const rootOffsetAt = (t: number): V3 => {
      if (o.stripRootXY || rootSamples.length < 2) return [0, 0, 0];
      const f = clamp01(t) * (rootSamples.length - 1);
      const i0 = Math.min(rootSamples.length - 1, Math.floor(f));
      const i1 = Math.min(rootSamples.length - 1, i0 + 1);
      const u = f - i0;
      const a = rootSamples[i0], b = rootSamples[i1];
      return [a[0] + (b[0] - a[0]) * u, 0, a[2] + (b[2] - a[2]) * u];
    };
    const sample = (d: Drive) => { setTWithStrip(d.t); };
    sample({ t: 0, walk: 0, sitting: false });
    return {
      root, heightM: o.heightM, range, sample, rootOffsetAt,
      dispose: () => {
        mixer!.stopAllAction(); mixer!.uncacheRoot(inner);
        root.removeFromParent(); root.clear();
        for (const g of geos) g.dispose();
        for (const m of mats) m.dispose();
        releaseGltf(url);
      },
    };
  } catch (e) {
    mixer?.stopAllAction();
    for (const g of geos) g.dispose();
    for (const m of mats) m.dispose();
    releaseGltf(url);
    throw e as Error;
  }
}

/** 按帧号找相邻两帧与比例（帧号已升序去重）。 */
export function between<T extends { frame: number }>(xs: T[], f: number): [T, T, number] {
  let k = xs.findIndex(x => x.frame > f);
  if (k < 0) k = xs.length - 1;
  const a = xs[Math.max(0, k - 1)], b = xs[k];
  return [a, b, b.frame === a.frame ? 0 : clamp01((f - a.frame) / (b.frame - a.frame))];
}
/** 运镜关键帧：按 frame 升序、同帧取末项；少于一帧返回 null。 */
export function cleanCamKeys(keys?: CameraKey[] | null): CameraKey[] | null {
  if (!keys?.length) return null;
  const by = new Map<number, CameraKey>();
  for (const k of [...keys].sort((a, b) => a.frame - b.frame)) {
    if (!Number.isFinite(k.frame) || !k.position || !k.target) continue;
    by.set(k.frame, k); // 同帧取末
  }
  const out = [...by.values()].sort((a, b) => a.frame - b.frame);
  return out.length ? out : null;
}

const pickSlug = (clips: { slug: string }[], want: string) =>
  clips.find(c => c.slug === want)?.slug ?? clips.find(c => new RegExp(want, 'i').test(c.slug))?.slug ?? null;

/**
 * 真骨骼人偶：按 Sequence.rig 取模型与 clips（human、dragon 各自骨架），没有绑定时用目录里的 walk / idle / sit。
 * 返回的 sample 按 t 确定性求值：顺播、倒拖、跳播都是从段起点按同一组段界重放到目标时刻。
 */
export async function buildRigDoll(o: {
  catalog: Catalog; motion?: ResolvedMotion | null; rig?: Rig; heightM: number; color?: RGB | null; durationSec: number;
  /** 47 Kimodo：'stage' 归零首帧根位移（03），'vault' 保留完整根轨迹（04）。 */ mode?: 'stage' | 'vault';
  /** 有显式 waypoints/to 时剥离 Kimodo 水平根位移，让动作与路径共存。 */ stripRootXY?: boolean;
}): Promise<RigDoll> {
  // 47：本机 Kimodo 动作自带骨架 GLB，不走 Mesh2Motion 目录与 stripRootMotion
  if (o.motion?.kind === 'kimodo') return buildKimodoDoll({ motion: o.motion, heightM: o.heightM, color: o.color, mode: o.mode, stripRootXY: o.stripRootXY });
  const want: Rig = o.motion?.kind === 'sequence' ? o.motion.seq.rig : o.rig ?? 'human';
  const rigEntry = o.catalog.rigs.find(r => r.rig === want);
  if (!rigEntry) throw new Error(`目录里没有 ${want} 骨架。`);
  const seq = o.motion?.kind === 'sequence' ? o.motion.seq : null;
  if (seq) {
    const missing = seq.steps.filter(s => !rigEntry.clips.some(c => c.slug === s.slug)).map(s => s.slug);
    if (missing.length) throw new Error(`目录里找不到动作：${missing.join('、')}`);
  }
  const poses = o.motion?.kind === 'poses' ? o.motion.poses : null;
  if (poses && !poses.length) throw new Error('这条动作没有姿态帧。');
  // 没有绑定：走位段播 walk、停下播 idle、坐姿播 sit（目录里没有 sit 就回退 idle）
  const fb = seq || poses ? null : {
    walk: pickSlug(rigEntry.clips, 'walk'),
    idle: pickSlug(rigEntry.clips, 'idle') ?? pickSlug(rigEntry.clips, 'stand'),
    sit: pickSlug(rigEntry.clips, 'sit'),
  };
  // 回退动作按 key 逐条列（walk 与 idle 解析到同一个 slug 时两边各持一个 action）
  const fbList: { key: 'walk' | 'idle' | 'sit'; slug: string }[] = fb
    ? (['walk', 'idle', 'sit'] as const).flatMap(key => { const slug = fb[key]; return slug ? [{ key, slug }] : []; })
    : [];
  const slugs = seq ? seq.steps.map(s => s.slug) : fbList.map(x => x.slug);
  const urls = [rigEntry.modelUrl, ...slugs.map(s => rigEntry.clips.find(c => c.slug === s)!.url)];
  const taken: string[] = [];
  const loaded: GLTF[] = [];
  try {
    for (const u of urls) { taken.push(u); loaded.push(await acquireGltf(u)); }
  } catch (e) {
    for (const u of taken) releaseGltf(u);
    throw e as Error;
  }
  const [model, ...clipFiles] = loaded;
  const inner = SkeletonUtils.clone(model.scene);
  // 静止包围盒高度缩到 heightM，脚底落地
  const bb = new THREE.Box3().setFromObject(inner), span = Math.max(.05, bb.max.y - bb.min.y);
  const k = (o.heightM || 1.7) / span;
  // 同样加在外层：inner 的 position 要留给动作 clip 的根轨道；Mesh2Motion 原生朝 +Z，旋 180° 对齐本舞台 facing=0 → -Z
  const scaled = new THREE.Group();
  scaled.add(inner); scaled.scale.setScalar(k); scaled.position.y = -bb.min.y * k; scaled.rotation.y = Math.PI;
  // 着色前克隆材质：保留红衣 / 蓝衣的辨识度，几何与纹理仍共享
  const mats: THREE.Material[] = [];
  if (o.color) {
    const col = new THREE.Color(o.color[0] / 255, o.color[1] / 255, o.color[2] / 255);
    inner.traverse(x => {
      const m = x as THREE.Mesh; if (!m.isMesh) return;
      const list = Array.isArray(m.material) ? m.material : [m.material];
      const next = list.map(src => { const c = (src as THREE.Material).clone(); const s = c as THREE.MeshStandardMaterial; if (s.color) s.color.copy(col); mats.push(c); return c; });
      m.material = Array.isArray(m.material) ? next : next[0];
    });
  }
  inner.traverse(x => { const m = x as THREE.Mesh; if (m.isMesh) { m.castShadow = true; m.receiveShadow = true; m.frustumCulled = false; } });
  const root = new THREE.Group(); root.add(scaled);

  const mixer = new THREE.AnimationMixer(inner);
  const act = (g: GLTF, name: string) => {
    const raw = g.animations[0]; if (!raw) return null;
    const clip = stripRootMotion(raw, inner); clip.name = name;
    const a = mixer.clipAction(clip); a.setLoop(THREE.LoopRepeat, Infinity); a.enabled = true;
    return a;
  };
  // Sequence：同一 slug 的不同 step 各自持有 action
  const segs = seq ? seq.steps.flatMap((s, i) => { const a = act(clipFiles[i], `${s.slug}#${i}`); return a ? [{ step: s, action: a, dur: Math.max(.1, s.durationSec) }] : []; }) : [];
  const starts: number[] = []; let total = 0;
  for (const s of segs) { starts.push(total); total += s.dur; }
  const fbAct: Partial<Record<'walk' | 'idle' | 'sit', THREE.AnimationAction | null>> = {};
  fbList.forEach((x, i) => { fbAct[x.key] = act(clipFiles[i], `${x.slug}@${x.key}`); });

  // kalidokit：骨名映射 + 绑定姿态做基准，按真实帧间隔采样
  const bones = poses ? (Object.keys(BONE_ALIASES).map(name => { const b = findBone(inner, name); return b ? { name, bone: b, rest: b.quaternion.clone() } : null; }).filter(Boolean) as { name: string; bone: THREE.Object3D; rest: THREE.Quaternion }[]) : [];
  if (poses && !bones.length) {
    mixer.stopAllAction(); mixer.uncacheRoot(inner);
    for (const m of mats) m.dispose();
    for (const u of taken) releaseGltf(u);
    throw new Error('这条动作的骨名对不上 rig。');
  }
  const frames = poses ? [...poses].sort((a, b) => a.frame - b.frame) : [];
  const qa = new THREE.Quaternion(), qb = new THREE.Quaternion(), ea = new THREE.Euler(), eb = new THREE.Euler();

  /** Sequence：从头按段界确定性推进到 T（含 crossFadeTo）。 */
  const seekSeq = (T: number) => {
    for (const s of segs) { s.action.stop(); s.action.reset(); }
    mixer.setTime(0);
    const end = Math.max(0, Math.min(total - 1e-4, T));
    let cur = -1;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i], at = starts[i];
      s.action.reset(); s.action.setEffectiveTimeScale(s.step.speed || 1); s.action.setEffectiveWeight(1); s.action.play();
      if (cur >= 0) {
        const blend = Math.min(Math.max(0, s.step.blendSec), s.dur);
        if (blend > 0) segs[cur].action.crossFadeTo(s.action, blend, true);
        else segs[cur].action.stop();
      }
      cur = i;
      const step = Math.min(end, at + s.dur) - at;
      mixer.update(Math.max(0, step));
      if (end <= at + s.dur) break;
    }
  };
  const sample = (d: Drive) => {
    const t = clamp01(d.t);
    if (segs.length) { seekSeq(t * total); return; }
    if (frames.length) {
      const f0 = frames[0].frame, f1 = frames[frames.length - 1].frame;
      const [a, b, u] = between(frames, f0 + (f1 - f0) * t);
      for (const { name, bone, rest } of bones) {
        const va = a.euler[name], vb = b.euler[name] ?? va;
        if (!va) { bone.quaternion.copy(rest); continue; } // 缺失关节取静止姿态
        ea.set(va[0], va[1], va[2]); eb.set(vb[0], vb[1], vb[2]);
        qa.setFromEuler(ea); qb.setFromEuler(eb); qa.slerp(qb, u);
        bone.quaternion.copy(rest).multiply(qa);
      }
      return;
    }
    // 回退动作：走路 → 停下用权重平滑衔接（crossFade 的等效做法，但对任意 t 都是同一个结果）。
    // 三条都一直 play，只改权重；mixer.setTime 会把每个 action 的时间归零再推到 t，拖回同一个 t 姿态一致。
    const w = clamp01(d.walk);
    const walk = fbAct.walk ?? null;
    const still = (d.sitting ? fbAct.sit ?? null : null) ?? fbAct.idle ?? null;
    for (const key of ['walk', 'idle', 'sit'] as const) {
      const a = fbAct[key] ?? null; if (!a) continue;
      if (!a.isRunning()) a.play();
      a.setEffectiveWeight(a === walk ? (still ? w : 1) : a === still ? (walk ? 1 - w : 1) : 0);
    }
    mixer.setTime(Math.max(0, t) * Math.max(.1, o.durationSec));
  };
  sample({ t: 0, walk: 0, sitting: false });
  return {
    root, heightM: o.heightM,
    sample,
    dispose: () => {
      mixer.stopAllAction(); mixer.uncacheRoot(mixer.getRoot() as THREE.Object3D);
      root.removeFromParent(); root.clear();
      for (const m of mats) m.dispose();
      for (const u of taken) releaseGltf(u);
    },
  };
}
