/**
 * 原创架空地图生成（契约 §15.4 generate_map）：自写生成器，不依赖 Azgaar。
 * 理由：Azgaar 要无头浏览器 + 版本稳定问题；这里只需要「陆地/水/地形/地名」四层可画的 GeoJSON，
 * 自写确定性强（同一个 seed 出同一张图）、能直接测。坐标是平面 km。
 */

export type Direction = 'north' | 'south' | 'east' | 'west' | 'northeast' | 'northwest' | 'southeast' | 'southwest';
export type MapPlace = { name: string; direction?: Direction; at?: [number, number]; kind?: 'city' | 'landmark' | 'region' };
export type MapSpec = {
  name: string;
  widthKm: number;
  heightKm: number;
  seed?: number;
  sea?: number;
  /** 山脉：数字=数量，或方位（把山放在那一侧）。 */
  mountains?: number | Direction | Direction[];
  /** 海/水：方位（海放在那一侧的边缘）。 */
  seaSide?: Direction;
  cities?: (string | MapPlace)[];
  /** 道路：生成连接主要地点的道路（默认 true）。 */
  roads?: boolean;
};

const rand = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0xffffffff;
  };
};

const ring = (points: [number, number][]) => ({ type: 'Polygon' as const, coordinates: [[...points, points[0]!]] });

const anchorOf = (direction: Direction | undefined, width: number, height: number): [number, number] => {
  const cx = width / 2;
  const cy = height / 2;
  const ax = width * 0.3;
  const ay = height * 0.3;
  switch (direction) {
    case 'north': return [cx, cy + ay];
    case 'south': return [cx, cy - ay];
    case 'east': return [cx + ax, cy];
    case 'west': return [cx - ax, cy];
    case 'northeast': return [cx + ax, cy + ay];
    case 'northwest': return [cx - ax, cy + ay];
    case 'southeast': return [cx + ax, cy - ay];
    case 'southwest': return [cx - ax, cy - ay];
    default: return [cx, cy];
  }
};

export function generateMap(spec: MapSpec): {
  bounds: [number, number, number, number];
  layers: { land: object; water: object; relief: object; labels: object; roads: object };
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
    const anchor = spec.seaSide ? anchorOf(spec.seaSide, width, height) : null;
    const cx = anchor ? Math.min(width * 0.85, Math.max(width * 0.15, anchor[0] + (random() - 0.5) * width * 0.2)) : width * (0.2 + random() * 0.6);
    const cy = anchor ? Math.min(height * 0.85, Math.max(height * 0.15, anchor[1] + (random() - 0.5) * height * 0.2)) : height * (0.2 + random() * 0.6);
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
  const mountainDirs: Direction[] = Array.isArray(spec.mountains)
    ? spec.mountains
    : typeof spec.mountains === 'string'
      ? [spec.mountains]
      : [];
  const ranges = Array.from({ length: Array.isArray(spec.mountains) || typeof spec.mountains === 'string' ? Math.max(1, mountainDirs.length) : 1 + Math.round((spec.mountains ?? 0.4) * 3) }, (_, index) => {
    const anchor = mountainDirs.length ? anchorOf(mountainDirs[index % mountainDirs.length], width, height) : null;
    const cx = anchor ? Math.min(width * 0.85, Math.max(width * 0.15, anchor[0] + (random() - 0.5) * width * 0.12)) : width * (0.2 + random() * 0.6);
    const cy = anchor ? Math.min(height * 0.85, Math.max(height * 0.15, anchor[1] + (random() - 0.5) * height * 0.12)) : height * (0.2 + random() * 0.6);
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
  const places: MapPlace[] = (spec.cities?.length ? spec.cities : ['临川城', '北山关', '渡口镇', '西岭寨', '南浦港']).map((item, index) =>
    typeof item === 'string' ? { name: item, kind: index === 0 ? 'city' : 'city' } : item,
  );
  const labelPoints = places.map((place, index) => {
    const base = place.at ?? anchorOf(place.direction, width, height);
    // 没给坐标也没给方位时随机撒；给了方位的只加一点点抖动，保证「在北边」还在北边
    const jitter = place.at || place.direction ? 0 : 1;
    const x = Number(Math.min(width * 0.95, Math.max(width * 0.05, base[0] + (jitter ? (random() - 0.5) * width * 0.5 : (random() - 0.5) * width * 0.04))).toFixed(2));
    const y = Number(Math.min(height * 0.95, Math.max(height * 0.05, base[1] + (jitter ? (random() - 0.5) * height * 0.5 : (random() - 0.5) * height * 0.04))).toFixed(2));
    return { place, index, point: [x, y] as [number, number] };
  });
  const labels = {
    type: 'FeatureCollection',
    features: labelPoints.map(({ place, index, point }) => ({
      type: 'Feature',
      properties: { name: place.name, kind: place.kind ?? (index === 0 ? 'city' : 'city') },
      geometry: { type: 'Point', coordinates: point },
    })),
  };
  // 道路：主要地点之间连一条折线（弯曲一点，避免全直线）
  const roadFeatures: object[] = [];
  if (spec.roads !== false && labelPoints.length > 1) {
    // 网，不是一条链：每个地点连到最近的 2 个相邻地点（去重），中间点放在两地之间
    const pairs = new Set<string>();
    for (const [index, point] of labelPoints.entries()) {
      const others = labelPoints
        .map((other, otherIndex) => ({ other, otherIndex, distance: Math.hypot(other.point[0] - point.point[0], other.point[1] - point.point[1]) }))
        .filter((item) => item.otherIndex !== index)
        .sort((a, b) => a.distance - b.distance)
        .slice(0, 2);
      for (const { other, otherIndex } of others) {
        const key = [index, otherIndex].sort((a, b) => a - b).join('-');
        if (pairs.has(key)) continue;
        pairs.add(key);
        const a = point.point;
        const b = other.point;
        const mid: [number, number] = [
          Number(((a[0] + b[0]) / 2 + (random() - 0.5) * width * 0.03).toFixed(2)),
          Number(((a[1] + b[1]) / 2 + (random() - 0.5) * height * 0.03).toFixed(2)),
        ];
        roadFeatures.push({
          type: 'Feature',
          properties: { kind: 'road', name: `${point.place.name}—${other.place.name}` },
          geometry: { type: 'LineString', coordinates: [a, mid, b] },
        });
      }
    }
  }
  const roads = { type: 'FeatureCollection', features: roadFeatures };
  return { bounds, layers: { land, water, relief, labels, roads }, name: spec.name };
}

/** 平面坐标里算出这个底图的推荐比例（km 每单位 = 1，因为本身就是 km）。 */
export const scaleKmPerUnit = 1;
