import { forwardRef, memo, useImperativeHandle, useLayoutEffect, useRef, type MouseEvent, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { platforms } from '../../model';
import { archiveHeight, BOOT_END, cellX, cellZ, cinematicCamera, clamp, cssCamera, DEFAULT_CELL, decryptionState, interactiveCamera, LANES, lerp, mix3, ROWS, sameCell, STAGE, UNIT, type CameraPose, type Cell } from './timeline';
import { baselineSelectionWave, cinematicField, damp, extraction, idleWave, smooth } from './reference/archive-motion';

export const archiveNames = [
  ['文献与实验', '方法与证据', '研究笔记'],
  ['OpenMAIC 课程档案'],
  ['交互设计', '组件与规范', '验证与交付'],
  ['路线与灵感', '城市观察', '旅途记录'],
];
const wrap = (n: number, m: number) => ((n % m) + m) % m;
export const nameFor = (cell: Cell) => { const names = archiveNames[wrap(cell.lane, archiveNames.length)]; return names[wrap(cell.row, names.length)]; };
/** 无限档案场里列号、行号可以是任意整数：平台按列循环，编号取 001…999 循环。 */
const platformOf = (lane: number) => platforms[wrap(lane, platforms.length)];
const numberOf = (row: number) => String(wrap(row, 999) + 1).padStart(3, '0');
export type FieldFrame = { time: number; elapsed: number; delta: number; film: boolean; detail: boolean; reduced: boolean; portrait: boolean; visible: boolean };
export type FieldStatus = { detail: number; clarity: number; aligned: boolean };
export type ArchiveFieldHandle = { update: (frame: FieldFrame) => FieldStatus; inspect: (angle: number) => void; reset: () => void; pulse?: (cell?: Cell) => void };
// 格位池：有限档案场是固定的 LANES × ROWS；无限档案场用一个稍大的池，在列、行两个方向上循环复用。
type Pool = { lanes: number; rows: number; cells: Cell[] };
const makePool = (lanes: number, rows: number): Pool => ({ lanes, rows, cells: Array.from({ length: lanes * rows }, (_, i) => ({ lane: Math.floor(i / rows), row: i % rows })) });
const FINITE = makePool(LANES, ROWS), ENDLESS = makePool(7, 26);
/** 某一格由哪个格位来画：列、行分别对池的大小取模。有限档案场里就是原来的 lane × ROWS + row。 */
const slotOf = (pool: Pool, cell: Cell) => wrap(cell.lane, pool.lanes) * pool.rows + wrap(cell.row, pool.rows);
const spring = (value = 0) => ({ value, velocity: 0 });
/** 无限档案场：以 base 为起点、长 size 的窗口；格位的基准值 v0 映射到窗口里与它同余的那一个。 */
const inWindow = (v0: number, base: number, size: number) => base + wrap(v0 - base, size);
const windowBase = (center: number, size: number) => Math.round(center) - Math.floor(size / 2);
type Win = { lane: number; row: number };

type Pt2 = [number, number];
type DrawItem = {
  cell: Cell;
  num: string;
  btl: Pt2; btr: Pt2; bbl: Pt2;
  ftl: Pt2; ftr: Pt2; fbl: Pt2;
  minX: number; maxX: number; minY: number; maxY: number;
};

// ── 预烘焙磁带贴图（全应用共享一份 GPU 纹理，避免 181 个 CSS preserve-3d 节点触发 Metal 3D BSP 树爆炸） ──
type CassetteSprites = {
  left: HTMLCanvasElement;
  top: HTMLCanvasElement;
  topLabels: Map<string, HTMLCanvasElement>;
  front: HTMLCanvasElement;
  version: number;
};
let cachedSprites: CassetteSprites | null = null;

function getTopLabelSprite(sprites: CassetteSprites, num: string): HTMLCanvasElement {
  const existing = sprites.topLabels.get(num);
  if (existing) return existing;
  if (sprites.topLabels.size > 64) sprites.topLabels.clear();
  const c = document.createElement('canvas');
  c.width = sprites.top.width; c.height = sprites.top.height;
  const ctx = c.getContext('2d');
  if (ctx) {
    ctx.drawImage(sprites.top, 0, 0);
    const s = c.width / 500;
    ctx.scale(s, s);
    ctx.fillStyle = '#6f6a5c';
    ctx.font = '500 10px "IBM Plex Mono", monospace';
    ctx.textBaseline = 'top';
    ctx.fillText(`RHINE LAB / ${num}`, 35, 10);
  }
  sprites.topLabels.set(num, c);
  return c;
}

function getCassetteSprites(): CassetteSprites | null {
  if (typeof document === 'undefined') return null;
  if (cachedSprites) return cachedSprites;
  const scale = 2;

  // 1) 左侧金属厚边（32 × 370）
  const left = document.createElement('canvas');
  left.width = 32 * scale; left.height = 370 * scale;
  const lctx = left.getContext('2d');
  if (lctx) {
    lctx.scale(scale, scale);
    const g = lctx.createLinearGradient(0, 0, 32, 0);
    g.addColorStop(0, '#9f9a8c');
    g.addColorStop(0.45, '#d9d3c5');
    g.addColorStop(0.8, '#cec8b9');
    g.addColorStop(1, '#8e897b');
    lctx.fillStyle = g;
    lctx.fillRect(0, 0, 32, 370);
    lctx.fillStyle = '#fff9ee';
    lctx.fillRect(0, 0, 32, 1.2);
    lctx.fillStyle = '#c3beb1';
    lctx.fillRect(0, 368.8, 32, 1.2);
  }

  // 2) 顶面金属厚边（500 × 32）
  const top = document.createElement('canvas');
  top.width = 500 * scale; top.height = 32 * scale;
  const tctx = top.getContext('2d');
  if (tctx) {
    tctx.scale(scale, scale);
    const g = tctx.createLinearGradient(0, 0, 0, 32);
    g.addColorStop(0, '#a8a092');
    g.addColorStop(0.2, '#e0d9ca');
    g.addColorStop(0.48, '#f3eee2');
    g.addColorStop(0.8, '#d6cfc0');
    g.addColorStop(1, '#aaa293');
    tctx.fillStyle = g;
    tctx.fillRect(0, 0, 500, 32);
    tctx.strokeStyle = 'rgba(247,241,227,0.72)';
    tctx.lineWidth = 1.2;
    tctx.strokeRect(0.6, 0.6, 498.8, 30.8);
  }

  // 3) 正面贴图（500 × 370）：先铺底色兜底，SVG 异步解码完成后即刻替换为完整蚀刻纹理
  const front = document.createElement('canvas');
  front.width = 500 * scale; front.height = 370 * scale;
  const fctx = front.getContext('2d');
  if (fctx) {
    fctx.save();
    fctx.scale(scale, scale);
    const g = fctx.createLinearGradient(0, 0, 500, 370);
    g.addColorStop(0, '#f8f6ed');
    g.addColorStop(0.4, '#e6e1d4');
    g.addColorStop(1, '#d1c9ba');
    fctx.fillStyle = g;
    fctx.fillRect(0, 0, 500, 370);
    fctx.strokeStyle = '#f6f2e6';
    fctx.lineWidth = 2;
    fctx.strokeRect(1, 1, 498, 368);
    fctx.fillStyle = '#cdb081';
    fctx.fillRect(442, 0, 25, 23);
    fctx.restore();
  }

  const sprites: CassetteSprites = { left, top, topLabels: new Map(), front, version: 1 };
  cachedSprites = sprites;

  const img = new Image();
  img.decoding = 'async';
  img.onload = () => {
    const ctx = sprites.front.getContext('2d');
    if (ctx) {
      ctx.clearRect(0, 0, sprites.front.width, sprites.front.height);
      ctx.drawImage(img, 0, 0, sprites.front.width, sprites.front.height);
      sprites.version++;
    }
  };
  img.src = '/cassette-array.svg';
  return sprites;
}

/** 用 3 个投影顶点将矩形精灵仿射贴到 2D 画布上（透视 20000px 下单片误差 < 0.8%，无 Z-fighting）。 */
function drawQuadSprite(
  ctx: CanvasRenderingContext2D,
  sprite: HTMLCanvasElement,
  w: number,
  h: number,
  p00: Pt2,
  p10: Pt2,
  p01: Pt2,
  resScale: number,
  drawW = w,
  drawH = h,
) {
  const a = (p10[0] - p00[0]) / w;
  const b = (p10[1] - p00[1]) / w;
  const c = (p01[0] - p00[0]) / h;
  const d = (p01[1] - p00[1]) / h;
  ctx.setTransform(a * resScale, b * resScale, c * resScale, d * resScale, p00[0] * resScale, p00[1] * resScale);
  ctx.drawImage(sprite, 0, 0, drawW, drawH);
}

function drawCassetteList(
  ctx: CanvasRenderingContext2D,
  items: DrawItem[],
  sprites: CassetteSprites,
  resScale: number,
) {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  if (items.length === 0) return;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'low';
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    // 1. 左侧厚边（略微多画 0.6px 消除与正面的亚像素接缝）
    drawQuadSprite(ctx, sprites.left, 32, 370, it.btl, it.ftl, it.bbl, resScale, 32.6, 370);
    // 2. 顶面厚边 + 预烘焙编号（纯 GPU 纹理贴图，零每帧 CoreText 矢量路径光栅化）
    drawQuadSprite(ctx, getTopLabelSprite(sprites, it.num), 500, 32, it.btl, it.btr, it.ftl, resScale, 500, 32.6);
    // 3. 正面磨砂玻璃蚀刻面
    drawQuadSprite(ctx, sprites.front, 500, 370, it.ftl, it.ftr, it.fbl, resScale, 500, 370);
  }
}

/** 点是否在平行四边形 (p00, p10, p01) 内，用于点击 Canvas 上的任意非选中磁带。 */
function pointInParallelogram(px: number, py: number, p00: Pt2, p10: Pt2, p01: Pt2): boolean {
  const vx = px - p00[0], vy = py - p00[1];
  const ax = p10[0] - p00[0], ay = p10[1] - p00[1];
  const bx = p01[0] - p00[0], by = p01[1] - p00[1];
  const det = ax * by - ay * bx;
  if (Math.abs(det) < 1e-4) return false;
  const u = (vx * by - vy * bx) / det;
  const v = (ax * vy - ay * vx) / det;
  return u >= 0 && u <= 1 && v >= 0 && v <= 1;
}

const ArchiveField = memo(forwardRef<ArchiveFieldHandle, {
  selected: Cell;
  onSelect: (cell: Cell) => void;
  sharedElementSurface?: 'archive' | 'classroom' | 'both';
  sharedTransitionPhase?: 'opening' | 'returning' | null;
  onSharedTransitionComplete?: () => void;
  content?: { title: string; english: string; nameFor: (cell: Cell) => string };
  selectedFace?: ReactNode;
  /** 行向无限延伸：同一组格位循环复用，离镜头远的行沉入档案海，在另一端重新浮起并换上新的行号。行号从 0 起。 */
  infinite?: boolean;
}>(function ArchiveField({ selected, onSelect, sharedElementSurface = 'archive', sharedTransitionPhase = null, onSharedTransitionComplete, content, selectedFace, infinite = false }, ref) {
  const pool = infinite ? ENDLESS : FINITE; // 同一次挂载内不变
  const projection = useRef<HTMLDivElement>(null);
  const camera = useRef<HTMLDivElement>(null);
  const selectedCard = useRef<HTMLButtonElement>(null);
  const backCanvasRef = useRef<HTMLCanvasElement>(null);
  const frontCanvasRef = useRef<HTMLCanvasElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const hitTargetsRef = useRef<DrawItem[]>([]);
  const resScaleRef = useRef(1);
  const cache = useRef({
    selectedTransform: '',
    clarity: '',
    scan: '',
    camera: '',
    perspective: '',
    canvasSig: '',
  });
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const winRef = useRef<Win>({ lane: windowBase(selected.lane, pool.lanes), row: windowBase(selected.row, pool.rows) });

  // 初始化双层 Canvas 分辨率（1920×1080 舞台原生分辨率，贴图本身 2× 预烘焙，兼顾锐度与 60–120fps 填充率）与选中磁带初始位姿
  useLayoutEffect(() => {
    const res = 1;
    resScaleRef.current = res;
    const cw = Math.round(STAGE.width * res), ch = Math.round(STAGE.height * res);
    for (const c of [backCanvasRef.current, frontCanvasRef.current]) {
      if (c && (c.width !== cw || c.height !== ch)) { c.width = cw; c.height = ch; }
    }
    const el = selectedCard.current;
    if (el && !cache.current.selectedTransform) {
      const c = selectedRef.current;
      const t = `translate3d(${(cellX(c.lane) * UNIT).toFixed(2)}px,460.00px,${(cellZ(c.row) * UNIT).toFixed(2)}px)`;
      el.style.transform = t;
      cache.current.selectedTransform = t;
    }
    getCassetteSprites();
  }, [pool]);

  /** 格位 i 此刻代表的格（无限档案场里随窗口变化）。 */
  const cellOf = (i: number, w: Win): Cell => infinite
    ? { lane: inWindow(pool.cells[i].lane, w.lane, pool.lanes), row: inWindow(pool.cells[i].row, w.row, pool.rows) }
    : pool.cells[i];

  const state = useRef({
    lifts: pool.cells.map(() => spring()),
    angles: pool.cells.map(() => spring()),
    row: spring(DEFAULT_CELL.row), lane: spring(DEFAULT_CELL.lane),
    detail: spring(), targetAngle: 0,
    pose: cinematicCamera(26.56), previous: DEFAULT_CELL,
    pulses: [] as { cell: Cell; at: number }[],
    decryptionAge: 0, lastInteraction: 0, wasFilm: true, elapsed: 0,
  });

  useImperativeHandle(ref, () => ({
    inspect(angle) { state.current.targetAngle = clamp(angle, -38, 38); },
    // Optional: send a selection wave through the field without changing the selection.
    pulse(cell) { const s = state.current; s.pulses.push({ cell: cell ?? selectedRef.current, at: s.elapsed }); s.lastInteraction = s.elapsed; },
    reset() {
      const s = state.current;
      s.lifts.forEach(l => { l.value = 0; l.velocity = 0; });
      s.detail.value = 0; s.detail.velocity = 0;
      s.angles.forEach(a => { a.value = 0; a.velocity = 0; }); s.targetAngle = 0;
      s.decryptionAge = 0; s.pulses = [];
      s.row = spring(DEFAULT_CELL.row); s.lane = spring(DEFAULT_CELL.lane);
      s.previous = DEFAULT_CELL; s.wasFilm = true;
      cache.current.canvasSig = '';
    },
    update(frame) {
      const s = state.current, cell = selectedRef.current, dt = Math.min(.045, frame.delta);
      s.elapsed = frame.elapsed;
      if (!projection.current || !camera.current || !root.current || !frame.visible) return { detail: 0, clarity: 0, aligned: true };
      if (!sameCell(s.previous, cell)) {
        s.pulses.push({ cell, at: frame.elapsed });
        s.previous = { ...cell }; s.lastInteraction = frame.elapsed;
        s.decryptionAge = 0; s.targetAngle = 0;
      }
      s.pulses = s.pulses.filter(p => frame.elapsed - p.at < 3.2);
      const focusIndex = slotOf(pool, cell);
      let pose: CameraPose;
      let scan = decryptionState(frame.time + 5);
      if (frame.film) {
        s.row.value = cell.row; s.lane.value = cell.lane;
        s.detail.value = smooth((frame.time - 27.3) / 6.7);
        s.lifts.forEach((l, i) => { l.value = i === focusIndex ? extraction(frame.time) : 0; l.velocity = 0; });
        s.angles.forEach(a => { a.value = 0; a.velocity = 0; }); s.targetAngle = 0;
        pose = cinematicCamera(frame.time, cell);
        s.pose = pose;
        s.decryptionAge = Math.max(0, (frame.time + 5 - 34.24) / 1.466);
      } else {
        damp(s.row, cell.row, frame.reduced ? 1000 : 4.2, dt);
        damp(s.lane, cell.lane, frame.reduced ? 1000 : 4.2, dt);
        s.angles.forEach((a, i) => {
          damp(a, frame.detail && i === focusIndex ? s.targetAngle : 0, frame.reduced ? 1000 : 7, dt);
          if (Math.abs(a.value) < .02) a.value = 0;
        });
        const aligned = frame.detail || Math.abs(s.angles[focusIndex].value) < .05;
        s.lifts.forEach((l, i) => {
          const target = i === focusIndex ? frame.detail ? 4.05 : .4 : 0;
          if (i === focusIndex ? aligned : Math.abs(s.angles[i].value) < .05) {
            if (frame.reduced) { l.value = target; l.velocity = 0; }
            else damp(l, target, 4.2, dt);
          }
        });
        const detailTarget = frame.detail ? smooth((s.lifts[focusIndex].value - .8) / 2.4) : aligned ? smooth((s.lifts[focusIndex].value - .4) / 3.65) : s.detail.value;
        if (frame.reduced) s.detail.value = frame.detail ? 1 : 0;
        else damp(s.detail, detailTarget, 6, dt);
        if (frame.detail && s.detail.value > .78 && s.lifts[focusIndex].value > 3.3) s.decryptionAge += dt;
        else if (!frame.detail && s.detail.value < .03) s.decryptionAge = 0;
        scan = decryptionState(frame.reduced && frame.detail ? 40 : 34.24 + s.decryptionAge * 1.466);
        const height = archiveHeight(cell.row, cell.lane, s.row.value, s.lane.value) + s.lifts[focusIndex].value;
        const target = interactiveCamera(cell, s.detail.value, height, frame.portrait);
        const blend = frame.reduced ? 1 : 1 - Math.exp(-dt * (s.wasFilm ? 3 : 5));
        pose = {
          aim: mix3(s.pose.aim, target.aim, blend),
          yaw: lerp(s.pose.yaw, target.yaw, blend),
          elevation: lerp(s.pose.elevation, target.elevation, blend),
          distance: lerp(s.pose.distance, target.distance, blend),
          span: lerp(s.pose.span, target.span, blend),
        };
        s.pose = pose;
      }
      s.wasFilm = frame.film;
      const cameraCss = cssCamera(pose);
      const perspective = `${cameraCss.perspective.toFixed(3)}px`;
      if (cache.current.perspective !== perspective) { projection.current.style.perspective = perspective; cache.current.perspective = perspective; }
      if (cache.current.camera !== cameraCss.transform) { camera.current.style.transform = cameraCss.transform; cache.current.camera = cameraCss.transform; }

      const entryZ = frame.film ? -12 * (1 - smooth((frame.time - BOOT_END) / .75)) : 0;
      const idle = !frame.film && !frame.detail && !frame.reduced && s.detail.value < .01 && Math.abs(s.angles[focusIndex].value) < .05 && frame.elapsed - s.lastInteraction > 2.5;
      const scanLine = clamp(scan.line);
      const endless = infinite && !frame.film;
      if (endless) {
        winRef.current = { lane: windowBase(s.lane.value, pool.lanes), row: windowBase(s.row.value, pool.rows) };
      }

      // 1) 更新唯一 1 枚真实 DOM 选中磁带（保持全部印章、小票、引导线、光学解码与开盒动画原汁原味）
      const selEl = selectedCard.current;
      if (selEl) {
        let selH = frame.film ? cinematicField(cell.row, cell.lane, frame.time, cell.row, cell.lane) : archiveHeight(cell.row, cell.lane, s.row.value, s.lane.value);
        if (!frame.film && !frame.detail && !frame.reduced && s.detail.value < .05) {
          const ripple = s.pulses.reduce((sum, p) => sum + baselineSelectionWave(Math.hypot(cell.row - p.cell.row, (cell.lane - p.cell.lane) * 2.2), frame.elapsed - p.at), 0);
          selH += clamp(ripple, -.6, .6);
        }
        if (idle) selH += idleWave(cell.row, cell.lane, frame.elapsed);
        selH += s.lifts[focusIndex].value;
        const sx = cellX(cell.lane) * UNIT, sy = (4.6 - selH) * UNIT, sz = (cellZ(cell.row) + entryZ) * UNIT;
        const angle = s.angles[focusIndex].value;
        const t = angle === 0
          ? `translate3d(${sx.toFixed(2)}px,${sy.toFixed(2)}px,${sz.toFixed(2)}px)`
          : `translate3d(${sx.toFixed(2)}px,${sy.toFixed(2)}px,${sz.toFixed(2)}px) rotateY(${angle.toFixed(2)}deg)`;
        if (cache.current.selectedTransform !== t) { selEl.style.transform = t; cache.current.selectedTransform = t; }
        const clarity = (scan.clarity * clamp(s.lifts[focusIndex].value / .4)).toFixed(3), line = scanLine.toFixed(3);
        if (cache.current.clarity !== clarity) { selEl.style.setProperty('--cassette-clarity', clarity); cache.current.clarity = clarity; }
        if (cache.current.scan !== line) { selEl.style.setProperty('--cassette-scan', line); cache.current.scan = line; }
      }

      // 2) 在双层 2D Canvas（后层 + 前层）精确绘制其余非选中磁带：零 CSS 3D BSP 分裂、零 Metal 丢面、零 UI 瓦片淘汰
      const sprites = getCassetteSprites();
      const backCanvas = backCanvasRef.current, frontCanvas = frontCanvasRef.current;
      if (sprites && backCanvas && frontCanvas) {
        const liftAllBehind = s.lifts[focusIndex].value > 3.5;
        const anyNonSelectedLift = s.lifts.some((l, i) => i !== focusIndex && Math.abs(l.value) > 0.002);
        const canvasSig = (idle || frame.film || s.pulses.length > 0 || anyNonSelectedLift)
          ? '' // 动画期每帧重绘
          : `${cameraCss.transform}|${perspective}|${sprites.version}|${cell.lane},${cell.row}|${winRef.current.lane},${winRef.current.row}|${s.row.value.toFixed(3)}|${s.lane.value.toFixed(3)}|${liftAllBehind ? 1 : 0}`;
        if (!canvasSig || cache.current.canvasSig !== canvasSig) {
          cache.current.canvasSig = canvasSig;
          const m = cameraCss.matrix, p = cameraCss.perspective;
          const proj = (px: number, py: number, pz: number): Pt2 | null => {
            const denom = 1 - (px * m[2] + py * m[6] + pz * m[10] + m[14]) / p;
            if (denom <= .05) return null;
            return [
              960 + (px * m[0] + py * m[4] + pz * m[8] + m[12]) / denom,
              540 + (px * m[1] + py * m[5] + pz * m[9] + m[13]) / denom,
            ];
          };
          const backItems: DrawItem[] = [];
          const frontItems: DrawItem[] = [];
          for (let i = 0; i < pool.cells.length; i++) {
            if (i === focusIndex) continue;
            const c = endless ? cellOf(i, winRef.current) : pool.cells[i];
            let sunk = 0;
            if (endless) sunk = Math.max(
              smooth((Math.abs(c.row - s.row.value) - (pool.rows / 2 - 4.5)) / 4.2),
              smooth((Math.abs(c.lane - s.lane.value) - (pool.lanes / 2 - 1.1)) / .9));
            if (sunk >= .97) continue;
            let height = frame.film ? cinematicField(c.row, c.lane, frame.time, cell.row, cell.lane) : archiveHeight(c.row, c.lane, s.row.value, s.lane.value);
            if (!frame.film && !frame.detail && !frame.reduced && s.detail.value < .05) {
              const ripple = s.pulses.reduce((sum, pulse) => sum + baselineSelectionWave(Math.hypot(c.row - pulse.cell.row, (c.lane - pulse.cell.lane) * 2.2), frame.elapsed - pulse.at), 0);
              height += clamp(ripple, -.6, .6);
            }
            if (idle) height += idleWave(c.row, c.lane, frame.elapsed);
            height -= sunk * 7;
            height += s.lifts[i].value;
            const x = cellX(c.lane) * UNIT, y = (4.6 - height) * UNIT, z = (cellZ(c.row) + entryZ) * UNIT;
            const btl = proj(x - 250, y - 370, z - 16);
            const btr = proj(x + 250, y - 370, z - 16);
            const bbl = proj(x - 250, y, z - 16);
            const ftl = proj(x - 250, y - 370, z + 16);
            const ftr = proj(x + 250, y - 370, z + 16);
            const fbl = proj(x - 250, y, z + 16);
            if (!btl || !btr || !bbl || !ftl || !ftr || !fbl) continue;
            // 估算右下角用于包围盒裁剪
            const fbrX = ftr[0] + (fbl[0] - ftl[0]), fbrY = ftr[1] + (fbl[1] - ftl[1]);
            const minX = Math.min(btl[0], btr[0], bbl[0], ftl[0], ftr[0], fbl[0], fbrX);
            const maxX = Math.max(btl[0], btr[0], bbl[0], ftl[0], ftr[0], fbl[0], fbrX);
            const minY = Math.min(btl[1], btr[1], bbl[1], ftl[1], ftr[1], fbl[1], fbrY);
            const maxY = Math.max(btl[1], btr[1], bbl[1], ftl[1], ftr[1], fbl[1], fbrY);
            if (maxX < -40 || minX > 1960 || maxY < -40 || minY > 1120) continue;
            const item: DrawItem = { cell: c, num: numberOf(c.row), btl, btr, bbl, ftl, ftr, fbl, minX, maxX, minY, maxY };
            // 严格轴对齐网格画家分区：yaw ∈ [0°, 90°] 时 (lane < sel.lane) 或 (lane === sel.lane && row > sel.row) 恒在选中磁带前方
            const inFront = !liftAllBehind && (c.lane < cell.lane || (c.lane === cell.lane && c.row > cell.row));
            if (inFront) frontItems.push(item); else backItems.push(item);
          }
          // 严格拓扑排序：lane 降序（远→近），row 升序（远→近）
          const sortOrder = (a: DrawItem, b: DrawItem) => (b.cell.lane - a.cell.lane) || (a.cell.row - b.cell.row);
          backItems.sort(sortOrder);
          frontItems.sort(sortOrder);
          const bctx = backCanvas.getContext('2d');
          const fctx = frontCanvas.getContext('2d');
          if (bctx) drawCassetteList(bctx, backItems, sprites, resScaleRef.current);
          if (fctx) drawCassetteList(fctx, frontItems, sprites, resScaleRef.current);
          // 记录可见点击目标（从前到后：先 frontItems 逆序，再 backItems 逆序）
          const hits: DrawItem[] = [];
          for (let i = frontItems.length - 1; i >= 0; i--) hits.push(frontItems[i]);
          for (let i = backItems.length - 1; i >= 0; i--) hits.push(backItems[i]);
          hitTargetsRef.current = hits;
        }
      }

      return { detail: clamp(s.detail.value), clarity: scan.clarity, aligned: Math.abs(s.angles[focusIndex].value) < .05 };
    },
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [infinite]);

  const handleFieldClick = (event: MouseEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement | null)?.closest('.cine-cassette.selected')) return;
    const host = root.current;
    if (!host) return;
    const rect = host.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    const sx = ((event.clientX - rect.left) / rect.width) * STAGE.width;
    const sy = ((event.clientY - rect.top) / rect.height) * STAGE.height;
    const targets = hitTargetsRef.current;
    for (let i = 0; i < targets.length; i++) {
      const it = targets[i];
      if (sx < it.minX || sx > it.maxX || sy < it.minY || sy > it.maxY) continue;
      if (
        pointInParallelogram(sx, sy, it.ftl, it.ftr, it.fbl) ||
        pointInParallelogram(sx, sy, it.btl, it.btr, it.ftl) ||
        pointInParallelogram(sx, sy, it.btl, it.ftl, it.bbl)
      ) {
        onSelect(it.cell);
        return;
      }
    }
  };

  return <div className="cine-field" ref={root} onClick={handleFieldClick}>
    <div className="cine-ground-shadow" />
    <canvas className="cine-canvas cine-canvas-back" ref={backCanvasRef} aria-hidden="true" />
    <div className="cine-projection" ref={projection}>
      <div className="cine-camera" ref={camera}>
        <button
          type="button" ref={selectedCard}
          className="cine-cassette selected"
          aria-label={`${content?.title ?? platformOf(selected.lane).title} / ${content?.nameFor(selected) ?? nameFor(selected)} / 档案 ${numberOf(selected.row)}`}
          aria-pressed={true} tabIndex={0}
          onClick={() => onSelect(selected)}>
          <span className="cassette-face cassette-back" />
          <span className="cassette-face cassette-left" />
          <span className="cassette-face cassette-right" />
          <span className="cassette-face cassette-top"><span>RHINE LAB / {numberOf(selected.row)}</span></span>
          <span className="cassette-face cassette-bottom" />
          <span className="cassette-mechanism"><img src="/cassette-internals.svg" alt="" draggable={false} />
            <span className="optic-ring optic-large"><i /><i /><i /></span>
            <span className="optic-ring optic-small"><i /><i /><i /></span>
          </span>
          <AnimatePresence initial={false} mode="sync">
            {sharedElementSurface === 'archive' && <motion.span
              key="archive-study-surface"
              className="cassette-shared-face"
              layoutId="reinlab-study-surface"
              transition={{ layout: { duration: sharedTransitionPhase === 'returning' ? .68 : .42, ease: sharedTransitionPhase === 'returning' ? [.32,.08,.3,1] : [.2,.72,.16,1] } }}
              onLayoutAnimationComplete={sharedTransitionPhase === 'returning' ? onSharedTransitionComplete : undefined}
            >
              <span className="cassette-face cassette-front">
                <span className="cassette-frost" /><span className="cassette-specular" />
                <span className="cassette-border" />
                <span className="cassette-slot" />
                <span className="cassette-screw screw-upper" /><span className="cassette-screw screw-lower" />
                <span className="cassette-etching">RHINE LAB<span>INTERNAL DATABASE</span></span>
                <span className="cassette-serial">X—{numberOf(selected.row)}<span>{content?.english ?? platformOf(selected.lane).english}</span></span>
                <span className="cassette-security-line"><i /><i /></span>
                <span className="cassette-security-tag">CONFIDENTIALITY:<b>GENERAL BUSINESS USE</b></span>
              </span>
            </motion.span>}
          </AnimatePresence>
          {sharedElementSurface !== 'archive' && <span className="cassette-face cassette-front">
            {selectedFace ?? <>
              <span className="cassette-frost" /><span className="cassette-specular" />
              <span className="cassette-border" />
              <span className="cassette-slot" />
              <span className="cassette-screw screw-upper" /><span className="cassette-screw screw-lower" />
              <span className="cassette-etching">RHINE LAB<span>INTERNAL DATABASE</span></span>
              <span className="cassette-serial">X—{numberOf(selected.row)}<span>{content?.english ?? platformOf(selected.lane).english}</span></span>
              <span className="cassette-security-line"><i /><i /></span>
              <span className="cassette-security-tag">CONFIDENTIALITY:<b>GENERAL BUSINESS USE</b></span>
            </>}
          </span>}
        </button>
      </div>
    </div>
    <canvas className="cine-canvas cine-canvas-front" ref={frontCanvasRef} aria-hidden="true" />
    <div className="cine-atmosphere" />
  </div>;
}));

export default ArchiveField;
