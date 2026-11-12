/**
 * 原创架空地图生成（契约 §15.4 generate_map）：自写生成器，不依赖 Azgaar。
 * 理由：Azgaar 要无头浏览器 + 版本稳定问题；这里只需要「陆地/水/地形/地名」四层可画的 GeoJSON，
 * 自写确定性强（同一个 seed 出同一张图）、能直接测。坐标是平面 km。
 */

export type MapSpec = {
  name: string;
  widthKm: number;
  heightKm: number;
  seed?: number;
  /** 0–1：水域占比基调（越大海越多）。 */
  sea?: number;
  mountains?: number;
  cities?: string[];
};

const rand = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0xffffffff;
  };
};

const ring = (points: [number, number][]) => ({ type: 'Polygon' as const, coordinates: [[...points, points[0]!]] });

export function generateMap(spec: MapSpec): {
  bounds: [number, number, number, number];
  layers: { land: object; water: object; relief: object; labels: object };
  name: string;
} {
  const width = Math.max(20, spec.widthKm);
  const height = Math.max(20, spec.heightKm);
  const seed = spec.seed ?? Math.floor(Math.random() * 1e9);
  const random = rand(seed);
  const bounds: [number, number, number, number] = [0, 0, width, height];
  // 陆地：矩形内收一点，海岸线用折线抖动
  const inset = Math.min(width, height) * 0.06;
  const coast: [number, number][] = [];
  const steps = 48;
  for (let i = 0; i < steps; i += 1) {
    const t = i / steps;
    const around = t * Math.PI * 2;
    const wobble = 0.86 + random() * 0.14;
    coast.push([
      Number((width / 2 + Math.cos(around) * (width / 2 - inset) * wobble).toFixed(2)),
      Number((height / 2 + Math.sin(around) * (height / 2 - inset) * wobble).toFixed(2)),
    ]);
  }
  const land = { type: 'FeatureCollection', features: [{ type: 'Feature', properties: { kind: 'land' }, geometry: ring(coast) }] };
  // 水：内部湖泊 + 一条大河
  const sea = spec.sea ?? 0.25;
  const lakes = Array.from({ length: 1 + Math.round(sea * 3) }, () => {
    const cx = width * (0.2 + random() * 0.6);
    const cy = height * (0.2 + random() * 0.6);
    const r = Math.min(width, height) * (0.03 + random() * 0.05);
    return {
      type: 'Feature',
      properties: { kind: 'lake' },
      geometry: ring(Array.from({ length: 16 }, (_, i) => [Number((cx + Math.cos((i / 16) * 6.283) * r).toFixed(2)), Number((cy + Math.sin((i / 16) * 6.283) * r).toFixed(2))] as [number, number])),
    };
  });
  const river: [number, number][] = Array.from({ length: 8 }, (_, i) => [
    Number(((width * 0.15 + (width * 0.7 * i) / 7) + (random() - 0.5) * width * 0.04).toFixed(2)),
    Number((height * 0.25 + (height * 0.5 * i) / 7 + (random() - 0.5) * height * 0.05).toFixed(2)),
  ]);
  const water = {
    type: 'FeatureCollection',
    features: [...lakes, { type: 'Feature', properties: { kind: 'river' }, geometry: { type: 'LineString', coordinates: river } }],
  };
  // 地形：几条山脉带
  const ranges = Array.from({ length: 1 + Math.round((spec.mountains ?? 0.4) * 3) }, () => {
    const cx = width * (0.2 + random() * 0.6);
    const cy = height * (0.2 + random() * 0.6);
    const rx = width * (0.08 + random() * 0.1);
    const ry = height * (0.03 + random() * 0.05);
    return {
      type: 'Feature',
      properties: { kind: 'mountain' },
      geometry: ring(Array.from({ length: 20 }, (_, i) => {
        const t = (i / 20) * Math.PI * 2;
        const wobble = 0.8 + random() * 0.4;
        return [Number((cx + Math.cos(t) * rx * wobble).toFixed(2)), Number((cy + Math.sin(t) * ry * wobble).toFixed(2))] as [number, number];
      })),
    };
  });
  const relief = { type: 'FeatureCollection', features: ranges };
  const cityNames = spec.cities?.length ? spec.cities : ['临川城', '北山关', '渡口镇', '西岭寨', '南浦港'];
  const labels = {
    type: 'FeatureCollection',
    features: cityNames.map((name, index) => ({
      type: 'Feature',
      properties: { name, kind: index === 0 ? 'city' : index === 1 ? 'landmark' : 'city' },
      geometry: { type: 'Point', coordinates: [Number((width * (0.15 + random() * 0.7)).toFixed(2)), Number((height * (0.15 + random() * 0.7)).toFixed(2))] },
    })),
  };
  return { bounds, layers: { land, water, relief, labels }, name: spec.name };
}

/** 平面坐标里算出这个底图的推荐比例（km 每单位 = 1，因为本身就是 km）。 */
export const scaleKmPerUnit = 1;
