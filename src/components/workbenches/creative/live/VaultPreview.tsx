// 42 右栏 · Three.js 实时预览台：模型转台、Mesh2Motion 连播、实测骨骼回放、运镜轨迹。
// 文件 URL 由适配器换成 /backend 同源地址，GLTFLoader 的 fetch 默认带登录 Cookie。
import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import * as SkeletonUtils from 'three/examples/jsm/utils/SkeletonUtils.js';
import type { CameraKey, Catalog, Segment, Sequence, V3, VaultPose } from '../../../../../packages/contracts/src/vault';
import { acquireGltf, between, buildKimodoDoll, releaseGltf, type ResolvedMotion } from './stage-assets';

export type Stage =
  | { kind: 'model'; url: string }
  | { kind: 'sequence'; seq: Sequence; catalog: Catalog }
  | { kind: 'poses'; poses: VaultPose[] }
  | { kind: 'camera'; keys: CameraKey[] }
  /** 47 本机 Kimodo：GLB 骨架 + 分段（进度条按段界标当前段）。 */
  | { kind: 'kimodo'; motion: Extract<ResolvedMotion, { kind: 'kimodo' }>; segments: Segment[] };
export type StepState = { index: number; t: number; total: number };

type World = {
  camera: THREE.PerspectiveCamera; controls: OrbitControls; content: THREE.Group;
  tick: ((dt: number) => void) | null; mixer: THREE.AnimationMixer | null; trash: { dispose: () => void }[];
  /** 47：按归一化 t 跳到某一时刻（进度条拖动）；不支持的内容为 null。 */ seek: ((u: number) => void) | null;
  /** 从 stage-assets 借的 GLTF 模板：清场时逐一还掉（引用计数归零才真 dispose）。 */ urls: string[];
};
/** 借一份共享模板（03 视口、录制也用同一个缓存）。 */
async function load(w: World, url: string): Promise<GLTF> {
  const g = await acquireGltf(url); w.urls.push(url); return g;
}
function clear(w: World) {
  w.mixer?.stopAllAction(); w.mixer = null; w.tick = null; w.seek = null;
  w.content.clear();
  for (const x of w.trash) x.dispose();
  w.trash = [];
  for (const u of w.urls) releaseGltf(u);
  w.urls = [];
}
function frame(w: World, target: THREE.Vector3, dist: number) {
  w.controls.target.copy(target);
  w.camera.position.set(target.x + dist * .6, target.y + dist * .45, target.z + dist * .8);
  w.controls.update();
}
/** 统一尺度：最长边缩到 size，底部落地、水平居中。 */
function normalize(obj: THREE.Object3D, size: number) {
  const box = new THREE.Box3().setFromObject(obj), dim = box.getSize(new THREE.Vector3()), c = box.getCenter(new THREE.Vector3());
  const s = size / Math.max(.01, dim.x, dim.y, dim.z);
  obj.scale.multiplyScalar(s); obj.position.set(-c.x * s, -box.min.y * s, -c.z * s);
  return dim.y * s;
}
const css = (el: Element, name: string, fallback: string) => getComputedStyle(el).getPropertyValue(name).trim() || fallback;
const lerp = (a: number, b: number, u: number) => a + (b - a) * u;

async function buildModel(w: World, url: string, alive: () => boolean) {
  const gltf = await load(w, url);
  if (!alive()) return;
  const obj = gltf.scene.clone(true), spin = new THREE.Group();
  const h = normalize(obj, 1.5);
  spin.add(obj); w.content.add(spin);
  frame(w, new THREE.Vector3(0, Math.max(.35, h * .48), 0), 2.6);
  w.tick = dt => { spin.rotation.y += dt * .5; };
}

/** Mesh2Motion：rig 模型 + 每段一个 AnimationAction，按段时长到点 crossFadeTo 下一段，整串循环。 */
async function buildSequence(w: World, seq: Sequence, catalog: Catalog, alive: () => boolean, onStep?: (s: StepState) => void) {
  const rig = catalog.rigs.find(r => r.rig === seq.rig);
  if (!rig) throw new Error(`目录里没有 ${seq.rig} 骨架。`);
  const missing = seq.steps.filter(s => !rig.clips.some(c => c.slug === s.slug)).map(s => s.slug);
  if (missing.length) throw new Error(`目录里找不到动作：${missing.join('、')}`);
  const [model, ...clips] = await Promise.all([load(w, rig.modelUrl), ...seq.steps.map(s => load(w, rig.clips.find(c => c.slug === s.slug)!.url))]);
  if (!alive()) return;
  const root = SkeletonUtils.clone(model.scene);
  const h = normalize(root, 1.8);
  w.content.add(root);
  const helper = new THREE.SkeletonHelper(root); w.content.add(helper); w.trash.push(helper);
  frame(w, new THREE.Vector3(0, h * .52, 0), 3.2);
  const mixer = new THREE.AnimationMixer(root); w.mixer = mixer;
  const segs = seq.steps.flatMap((s, i) => {
    const raw = clips[i].animations[0]; if (!raw) return [];
    const clip = raw.clone(); clip.name = `${s.slug}#${i}`; // 同一 slug 出现两次也各自独立
    const action = mixer.clipAction(clip); action.setLoop(THREE.LoopRepeat, Infinity); action.timeScale = s.speed;
    return [{ step: s, action, index: i }];
  });
  if (!segs.length) return;
  const starts: number[] = []; let total = 0;
  for (const s of segs) { starts.push(total); total += Math.max(.1, s.step.durationSec); }
  let t = 0, cur = -1;
  const step = (dt: number) => {
    t = (t + dt) % total;
    let k = starts.findIndex((s, i) => t >= s && t < s + Math.max(.1, segs[i].step.durationSec));
    if (k < 0) k = segs.length - 1;
    if (k !== cur) {
      const next = segs[k].action;
      next.reset(); next.setEffectiveTimeScale(segs[k].step.speed); next.setEffectiveWeight(1); next.play();
      if (cur >= 0 && segs.length > 1) segs[cur].action.crossFadeTo(next, Math.max(.01, segs[k].step.blendSec), true);
      else for (const s of segs) if (s.action !== next) s.action.stop();
      cur = k;
    }
    mixer.update(dt);
    onStep?.({ index: segs[k].index, t, total });
  };
  step(0);
  w.tick = step;
  // 50：进度条拖到任意时刻（与 Kimodo 一致）：停到该段，段内按显示秒定位，再用 mixer 采样一帧
  w.seek = u => {
    t = Math.min(1, Math.max(0, u)) * total;
    let k = starts.findIndex((s, i) => t >= s && t < s + Math.max(.1, segs[i].step.durationSec));
    if (k < 0) k = segs.length - 1;
    const local = Math.max(0, t - starts[k]);
    for (const s of segs) s.action.stop();
    const a = segs[k].action;
    a.reset(); a.setEffectiveTimeScale(segs[k].step.speed); a.setEffectiveWeight(1); a.play();
    a.time = local * segs[k].step.speed;
    cur = k;
    mixer.update(0);
    onStep?.({ index: segs[k].index, t, total });
  };
}

/** 实测骨骼人偶：骨名与 vault-samplers.POSE_BONES 一致，按局部 XYZ 弧度转。 */
function buildPuppet(w: World, poses: VaultPose[], ink: string, accent: string) {
  const mat = new THREE.MeshStandardMaterial({ color: ink, roughness: .8 }), joint = new THREE.MeshStandardMaterial({ color: accent, roughness: .5 });
  w.trash.push(mat, joint);
  const bones = new Map<string, THREE.Object3D>();
  const limb = (name: string, parent: THREE.Object3D, at: V3, len: number, r = .045) => {
    const g = new THREE.Group(); g.name = name; g.position.set(...at); parent.add(g); bones.set(name, g);
    const geo = new THREE.CapsuleGeometry(r, Math.max(.01, len - r * 2), 4, 8); w.trash.push(geo);
    const m = new THREE.Mesh(geo, mat); m.position.y = -len / 2; g.add(m);
    const jg = new THREE.SphereGeometry(r * 1.25, 10, 8); w.trash.push(jg); g.add(new THREE.Mesh(jg, joint));
    return g;
  };
  const hips = new THREE.Group(); hips.position.y = .95; w.content.add(hips);
  const spine = new THREE.Group(); spine.name = 'spine'; hips.add(spine); bones.set('spine', spine);
  const torsoGeo = new THREE.CapsuleGeometry(.12, .34, 4, 10); w.trash.push(torsoGeo);
  const torso = new THREE.Mesh(torsoGeo, mat); torso.position.y = .26; spine.add(torso);
  const head = new THREE.Group(); head.name = 'head'; head.position.y = .56; spine.add(head); bones.set('head', head);
  const headGeo = new THREE.SphereGeometry(.11, 14, 12); w.trash.push(headGeo);
  const skull = new THREE.Mesh(headGeo, mat); skull.position.y = .1; head.add(skull);
  const ra = limb('rightArm', spine, [-.19, .5, 0], .28); limb('rightForeArm', ra, [0, -.28, 0], .26, .04);
  const la = limb('leftArm', spine, [.19, .5, 0], .28); limb('leftForeArm', la, [0, -.28, 0], .26, .04);
  const ru = limb('rightUpLeg', hips, [-.1, 0, 0], .43, .055); limb('rightLeg', ru, [0, -.43, 0], .42, .05);
  const lu = limb('leftUpLeg', hips, [.1, 0, 0], .43, .055); limb('leftLeg', lu, [0, -.43, 0], .42, .05);
  frame(w, new THREE.Vector3(0, .95, 0), 3);
  if (!poses.length) return;
  const last = poses[poses.length - 1].frame, span = Math.max(1, last + 1) / 24;
  let t = 0;
  w.tick = dt => {
    t = (t + dt) % span;
    const [a, b, u] = between(poses, t * 24);
    for (const [name, bone] of bones) {
      const ea = a.euler[name], eb = b.euler[name] ?? ea;
      if (ea) bone.rotation.set(lerp(ea[0], eb[0], u), lerp(ea[1], eb[1], u), lerp(ea[2], eb[2], u));
    }
  };
  w.tick(0);
}

/** 运镜：参考人形 + 轨迹线 + 沿关键帧移动的小相机视锥（CameraHelper），始终看向 target。 */
function buildCamera(w: World, keys: CameraKey[], ink: string, accent: string) {
  const mat = new THREE.MeshStandardMaterial({ color: ink, roughness: .7 }); w.trash.push(mat);
  const bodyGeo = new THREE.CapsuleGeometry(.22, .9, 4, 10); w.trash.push(bodyGeo);
  const body = new THREE.Mesh(bodyGeo, mat); body.position.y = .67; w.content.add(body);
  const pts = keys.map(k => new THREE.Vector3(...k.position));
  const lineGeo = new THREE.BufferGeometry().setFromPoints(pts.length > 1 ? pts : [pts[0], pts[0].clone().add(new THREE.Vector3(0, .001, 0))]);
  const lineMat = new THREE.LineBasicMaterial({ color: accent }); w.trash.push(lineGeo, lineMat);
  w.content.add(new THREE.Line(lineGeo, lineMat));
  const cam = new THREE.PerspectiveCamera(40, 16 / 9, .1, .9);
  const helper = new THREE.CameraHelper(cam); w.trash.push(helper);
  w.content.add(cam, helper);
  const box = new THREE.Box3().setFromPoints([...pts, new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 1.6, 0)]);
  const c = box.getCenter(new THREE.Vector3()), size = box.getSize(new THREE.Vector3()).length();
  frame(w, c, Math.max(4, size * 1.4));
  const last = keys[keys.length - 1].frame, span = Math.max(1, last + 1) / 24;
  let t = 0;
  const look = new THREE.Vector3();
  w.tick = dt => {
    t = (t + dt) % span;
    const [a, b, u] = between(keys, t * 24);
    cam.position.set(lerp(a.position[0], b.position[0], u), lerp(a.position[1], b.position[1], u), lerp(a.position[2], b.position[2], u));
    look.set(lerp(a.target[0], b.target[0], u), lerp(a.target[1], b.target[1], u), lerp(a.target[2], b.target[2], u));
    cam.lookAt(look); cam.updateMatrixWorld(); helper.update();
  };
  w.tick(0);
}

const hexRgb = (c: string): [number, number, number] => { const k = new THREE.Color(c); return [Math.round(k.r * 255), Math.round(k.g * 255), Math.round(k.b * 255)]; };

/**
 * 47 · Kimodo：共享 stage-assets 的骨架人偶（vault 模式保留完整根轨迹），镜头覆盖整段运动范围。
 * 播放按真实时长推进、末帧停住片刻后从头再播；seek 按 t 确定性采样（反向拖动一致）。
 */
async function buildKimodo(w: World, motion: Extract<ResolvedMotion, { kind: 'kimodo' }>, segments: Segment[], color: [number, number, number], alive: () => boolean, onStep?: (s: StepState) => void) {
  const doll = await buildKimodoDoll({ motion, heightM: 1.7, color, mode: 'vault' });
  if (!alive()) { doll.dispose(); return; }
  w.content.add(doll.root); w.trash.push(doll);
  const r = doll.range, c = r.getCenter(new THREE.Vector3()), size = r.getSize(new THREE.Vector3());
  frame(w, new THREE.Vector3(c.x, Math.max(.8, c.y), c.z), Math.max(3.2, Math.hypot(size.x, size.z) * 1.35 + 1.6));
  const total = Math.max(.033, (Math.max(2, motion.frames) - 1) / (motion.fps || 30));
  const ends: number[] = []; let acc = 0;
  for (const g of segments) { acc += g.durationSec; ends.push(acc); }
  const report = (sec: number) => { let k = ends.findIndex(e => sec < e - 1e-6); if (k < 0) k = Math.max(0, ends.length - 1); onStep?.({ index: k, t: sec, total }); };
  const HOLD = .6;
  let t = 0;
  const show = (sec: number) => { const at = Math.min(total, Math.max(0, sec)); doll.sample({ t: at / total, walk: 0, sitting: false }); report(at); };
  w.tick = dt => { t += dt; if (t > total + HOLD) t = 0; show(t); };
  w.seek = u => { t = Math.min(1, Math.max(0, u)) * total; show(t); };
  show(0);
}

/** 预览台：stage 变了就重建内容；playing=false 时停在当前帧，转台仍可拖拽。 */
export default function VaultPreview({ stage, playing = true, seekTo = null, onStep, onError }: { stage: Stage | null; playing?: boolean; /** 47：暂停时拖进度条（0–1）。 */ seekTo?: number | null; onStep?: (s: StepState) => void; onError?: (msg: string) => void }) {
  const host = useRef<HTMLDivElement>(null), world = useRef<World | null>(null);
  const play = useRef(playing); play.current = playing;
  const stepCb = useRef(onStep); stepCb.current = onStep;
  const errCb = useRef(onError); errCb.current = onError;
  useEffect(() => {
    const el = host.current!;
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace; renderer.toneMapping = THREE.ACESFilmicToneMapping;
    el.appendChild(renderer.domElement);
    const scene = new THREE.Scene(); scene.background = new THREE.Color(css(el, '--rh-paper', '#f0eeea'));
    scene.add(new THREE.HemisphereLight(0xffffff, 0x8a867f, 1.6));
    const key = new THREE.DirectionalLight(0xffffff, 1.8); key.position.set(3, 6, 4); scene.add(key);
    const grid = new THREE.GridHelper(8, 16, css(el, '--rh-ink-4', '#9a9792'), css(el, '--rh-line-2', '#dcdad5')); scene.add(grid);
    const camera = new THREE.PerspectiveCamera(42, 1, .05, 200);
    const controls = new OrbitControls(camera, renderer.domElement); controls.enableDamping = true;
    const content = new THREE.Group(); scene.add(content);
    world.current = { camera, controls, content, tick: null, mixer: null, trash: [], urls: [], seek: null };
    const fit = () => { const w = el.clientWidth, h = el.clientHeight; if (w < 10 || h < 10) return; renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix(); };
    const ro = new ResizeObserver(fit); ro.observe(el); fit();
    let raf = 0, last = performance.now();
    const loop = (now: number) => {
      const dt = Math.min(.05, (now - last) / 1000); last = now;
      if (play.current) world.current?.tick?.(dt);
      controls.update(); renderer.render(scene, camera);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => { cancelAnimationFrame(raf); ro.disconnect(); if (world.current) clear(world.current); controls.dispose(); renderer.dispose(); renderer.domElement.remove(); world.current = null; };
  }, []);
  useEffect(() => {
    const w = world.current; if (!w) return;
    let off = false;
    clear(w);
    if (!stage) return;
    const el = host.current!, ink = css(el, '--rh-ink', '#141213'), accent = css(el, '--rh-accent', '#ff7a1a');
    const run = async () => {
      const alive = () => !off;
      if (stage.kind === 'model') await buildModel(w, stage.url, alive);
      else if (stage.kind === 'sequence') await buildSequence(w, stage.seq, stage.catalog, alive, s => stepCb.current?.(s));
      else if (stage.kind === 'poses') buildPuppet(w, stage.poses, ink, accent);
      else if (stage.kind === 'kimodo') await buildKimodo(w, stage.motion, stage.segments, hexRgb(accent), alive, s => stepCb.current?.(s));
      else if (stage.keys.length) buildCamera(w, stage.keys, ink, accent);
    };
    run().catch(e => { if (!off) errCb.current?.(`预览没载入：${(e as Error).message}`); });
    return () => { off = true; };
  }, [stage]);
  useEffect(() => { if (seekTo != null) world.current?.seek?.(seekTo); }, [seekTo]);
  return <div className="vt-stage" ref={host} />;
}
