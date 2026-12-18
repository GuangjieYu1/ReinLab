// 计划书用的地图快照（契约第 7 节）：离屏地图、矢量底图，按 key 适配范围后导出 PNG。
// key = 'overview'（全程）或某个停留点 id（局部）。不动用户正在看的地图。
import maplibregl from 'maplibre-gl';
import type { ExplorePlan } from '../../../../../packages/contracts/src/explore';
import type { MapConfig } from './adapter';
import { rhineStyle, withKey } from './mapStyle';
import { addOverlays, fillOverlays, planBounds } from './LiveMap';
import { boundsOf, center, dest } from './overlays';

const SIZE = { overview: [1600, 1000], stop: [1200, 900] } as const;

/** ratio：像素倍数。默认 2（打印清楚）；密集城区 PNG 可能超过服务端 4 MB 上限，调用方会降到 1.4 重出。 */
export async function renderSnapshot(cfg: MapConfig, plan: ExplorePlan, key: string, ratio = 2): Promise<Blob> {
  const stop = key === 'overview' ? undefined : plan.stops.find(s => s.id === key);
  if (key !== 'overview' && !stop) throw Error(`计划里没有这个停留点：${key}`);
  const [w, h] = stop ? SIZE.stop : SIZE.overview;
  const div = document.createElement('div');
  div.style.cssText = `position:fixed;left:-10000px;top:0;width:${w / 2}px;height:${h / 2}px;`;
  document.body.appendChild(div);
  let bounds = stop ? null : planBounds(plan);
  if (stop) {
    const c = center(stop);
    bounds = stop.geometry.type === 'Polygon' ? boundsOf(stop.geometry.coordinates[0] as [number, number][]) : boundsOf([dest(c, 315, 350), dest(c, 135, 350)]);
  }
  const map = new maplibregl.Map({
    container: div, style: rhineStyle(cfg, 'vector'), transformRequest: withKey(cfg), pixelRatio: ratio, interactive: false, attributionControl: false,
    canvasContextAttributes: { preserveDrawingBuffer: true },
    // 点名标在点的右侧：右边多留，靠边的点名不被截（地图宽 800 / 600 CSS 像素）
    ...(bounds ? { bounds, fitBoundsOptions: { padding: { top: 60, bottom: 60, left: 60, right: stop ? 200 : 240 }, maxZoom: 17 } } : { center: plan.destination?.center ?? [0, 0], zoom: 13 }),
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(Error('地图加载超时，没能导出快照')), 30000);
      map.once('style.load', () => { addOverlays(map); fillOverlays(map, plan, [], stop?.id ?? null, null); });
      map.once('idle', () => { window.clearTimeout(timer); resolve(); });
      map.once('error', e => { window.clearTimeout(timer); reject(e.error ?? Error('地图加载失败')); });
    });
    // 等一帧，确保最后的图层也画进了缓冲区
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    return await new Promise<Blob>((resolve, reject) => map.getCanvas().toBlob(b => b ? resolve(b) : reject(Error('导出图片失败')), 'image/png'));
  } finally {
    map.remove(); div.remove();
  }
}

/** 计划书需要哪些快照：精简版只要总览，详细版加每个已确认停留点。 */
export const neededKeys = (plan: ExplorePlan, variant: 'brief' | 'full') =>
  ['overview', ...(variant === 'full' ? plan.stops.filter(s => s.state === 'confirmed').map(s => s.id) : [])];

const groundCache = new Map<string, HTMLCanvasElement>();

/**
 * 为白模地面渲染一张米制精确对齐（上北下南、右东左西）的矢量底图纹理：
 * 让海边/山地机位也能一眼看出海面、岸线、道路与指北方向，不再只剩零散灰块。
 */
export async function renderGroundTile(cfg: MapConfig, origin: [number, number], spanMeters: number): Promise<HTMLCanvasElement> {
  const key = `${origin[0].toFixed(4)},${origin[1].toFixed(4)},${Math.round(spanMeters)}`;
  const cached = groundCache.get(key);
  if (cached) return cached;

  const cssSize = 512;
  const div = document.createElement('div');
  div.style.cssText = `position:fixed;left:-10000px;top:0;width:${cssSize}px;height:${cssSize}px;`;
  document.body.appendChild(div);

  // MapLibre GL 512px 世界宽度 = 40075016.686 * cos(lat) / 2^zoom
  const zoom = Math.max(10, Math.min(18, Math.log2((40075016.686 * Math.cos((origin[1] * Math.PI) / 180)) / Math.max(100, spanMeters))));
  const map = new maplibregl.Map({
    container: div,
    style: rhineStyle(cfg, 'vector'),
    transformRequest: withKey(cfg),
    pixelRatio: 2,
    interactive: false,
    attributionControl: false,
    canvasContextAttributes: { preserveDrawingBuffer: true },
    center: origin,
    zoom,
    bearing: 0,
    pitch: 0,
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => resolve(), 10000);
      map.once('idle', () => { window.clearTimeout(timer); resolve(); });
      map.once('error', () => { window.clearTimeout(timer); reject(Error('ground_tile_failed')); });
    });
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const out = document.createElement('canvas');
    out.width = out.height = 1024;
    const ctx = out.getContext('2d')!;
    ctx.drawImage(map.getCanvas(), 0, 0, 1024, 1024);
    // 柔化对比度，让 3D 白模建筑块和阴影更突出
    ctx.fillStyle = 'rgba(232, 229, 221, 0.24)';
    ctx.fillRect(0, 0, 1024, 1024);
    // 细刻度指北参考环（居中于 origin，半径约 160m）
    const cx = 512, cy = 512;
    const ringR = Math.max(64, Math.min(220, (160 / Math.max(100, spanMeters)) * 1024));
    ctx.strokeStyle = 'rgba(20, 18, 19, 0.28)';
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 6]);
    ctx.beginPath(); ctx.arc(cx, cy, ringR, 0, Math.PI * 2); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#141213';
    ctx.font = '700 22px monospace';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText('N ↑', cx, cy - ringR - 18);
    ctx.fillStyle = 'rgba(20, 18, 19, 0.55)';
    ctx.font = '600 18px monospace';
    ctx.fillText('E', cx + ringR + 18, cy);
    ctx.fillText('S', cx, cy + ringR + 18);
    ctx.fillText('W', cx - ringR - 18, cy);

    groundCache.set(key, out);
    return out;
  } finally {
    map.remove();
    div.remove();
  }
}
