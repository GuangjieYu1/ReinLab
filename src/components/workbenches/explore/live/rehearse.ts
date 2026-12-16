// 地图「预演」编排纯逻辑：顺序、时间、恒速路径采样、跟随运镜、拉远环绕参数计算。
import type { ExplorePlan, LngLat, RefImage, Stop } from '../../../../../packages/contracts/src/explore';
import { center } from './overlays';
import { dateToLocal } from './sunlive';

export type RehearseSpeed = 0.8 | 1 | 1.5;

/** 按地图编号同一顺序遍历停留点：已确认按开拍时间排序在前，候选按顺序在后。 */
export function orderedStops(plan: ExplorePlan): Stop[] {
  const confirmed = plan.stops
    .filter(s => s.state === 'confirmed')
    .sort((a, b) => (a.window?.start ?? '~').localeCompare(b.window?.start ?? '~'));
  const candidates = plan.stops.filter(s => s.state === 'candidate');
  return [...confirmed, ...candidates];
}

/** 停留点拍摄时段的中点（当地分钟）；没有时段时返回 null。 */
export function stopMidMinutes(stop: Stop, day: string, tz: string): number | null {
  if (!stop.window) return null;
  const s = dateToLocal(stop.window.start, day, tz);
  const e = dateToLocal(stop.window.end, day, tz);
  if (!Number.isFinite(s) || !Number.isFinite(e)) return null;
  return Math.round((s + e) / 2);
}

/** 两点间近似球面距离（米）。 */
export function haversineMeters([lng1, lat1]: LngLat, [lng2, lat2]: LngLat): number {
  const R = 6371008.8;
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLng = (lng2 - lng1) * toRad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

/** 从 a 指向 b 的真北顺时针方位角（0..360）。 */
export function bearingBetween([lng1, lat1]: LngLat, [lng2, lat2]: LngLat): number {
  const toRad = Math.PI / 180;
  const p1 = lat1 * toRad, p2 = lat2 * toRad, dl = (lng2 - lng1) * toRad;
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return ((Math.atan2(y, x) * 180 / Math.PI) + 360) % 360;
}

/** 角度归一化到 [-180, 180)，避免镜头绕远路旋转。 */
export function normalizeBearing(deg: number): number {
  return ((((deg + 180) % 360) + 360) % 360) - 180;
}

/** 按最短角路径从 a 平滑插值到 b（alpha ∈ [0,1]）。 */
export function lerpBearing(a: number, b: number, alpha: number): number {
  const delta = normalizeBearing(b - a);
  return normalizeBearing(a + delta * Math.max(0, Math.min(1, alpha)));
}

/** 在两点之间生成轻微弧度的二次贝塞尔折线，用于没有真实道路几何时的丝滑移动路径。 */
export function curvedSegment(from: LngLat, to: LngLat, steps = 28): LngLat[] {
  const dx = to[0] - from[0], dy = to[1] - from[1];
  const dist = Math.hypot(dx, dy);
  if (dist < 1e-6) return [from, to];
  const midX = (from[0] + to[0]) / 2;
  const midY = (from[1] + to[1]) / 2;
  const bend = dist * 0.12;
  const cx = midX - (dy / dist) * bend;
  const cy = midY + (dx / dist) * bend;
  const pts: LngLat[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const u = 1 - t;
    pts.push([
      u * u * from[0] + 2 * u * t * cx + t * t * to[0],
      u * u * from[1] + 2 * u * t * cy + t * t * to[1],
    ]);
  }
  return pts;
}

/** 取两停留点之间的连线坐标：优先用 plan.routes 里的真实道路几何，否则生成平滑弧线。 */
export function legCoordinates(plan: ExplorePlan, from: Stop, to: Stop): {
  coords: LngLat[]; mode: string; durationMin: number | null; distanceM: number | null;
} {
  const match = plan.routes.find(r => r.from === from.id && r.to === to.id && r.geometry && r.geometry.coordinates.length >= 2);
  if (match?.geometry) {
    return {
      coords: match.geometry.coordinates as LngLat[],
      mode: 'route',
      durationMin: match.durationS != null ? Math.max(1, Math.round(match.durationS / 60)) : null,
      distanceM: match.distanceM ?? null,
    };
  }
  const a = center(from), b = center(to);
  return {
    coords: curvedSegment(a, b, 28),
    mode: 'fly',
    durationMin: null,
    distanceM: Math.round(haversineMeters(a, b)),
  };
}

export type PathSample = {
  point: LngLat;
  heading: number;
  prefix: LngLat[];
};

export type PathSampler = {
  totalMeters: number;
  startHeading: number;
  endHeading: number;
  macroBearing: number;
  sampleAt: (progress: number) => PathSample;
};

/** 预计算沿折线的累积真实米数，支持恒速跟随采样与平滑切线朝向。 */
export function buildPathSampler(coords: LngLat[]): PathSampler {
  if (coords.length === 0) {
    return { totalMeters: 0, startHeading: 0, endHeading: 0, macroBearing: 0, sampleAt: () => ({ point: [0, 0], heading: 0, prefix: [] }) };
  }
  if (coords.length === 1) {
    return { totalMeters: 0, startHeading: 0, endHeading: 0, macroBearing: 0, sampleAt: () => ({ point: coords[0], heading: 0, prefix: [coords[0]] }) };
  }
  const cum: number[] = [0];
  let total = 0;
  for (let i = 0; i < coords.length - 1; i += 1) {
    total += haversineMeters(coords[i], coords[i + 1]);
    cum.push(total);
  }
  const pointAtDist = (d: number): { point: LngLat; segIdx: number } => {
    if (total <= 0 || d <= 0) return { point: coords[0], segIdx: 0 };
    if (d >= total) return { point: coords[coords.length - 1], segIdx: coords.length - 2 };
    let lo = 0, hi = cum.length - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] <= d) lo = mid;
      else hi = mid;
    }
    const segLen = cum[lo + 1] - cum[lo];
    const f = segLen > 0 ? (d - cum[lo]) / segLen : 0;
    return {
      point: [
        coords[lo][0] + (coords[lo + 1][0] - coords[lo][0]) * f,
        coords[lo][1] + (coords[lo + 1][1] - coords[lo][1]) * f,
      ],
      segIdx: lo,
    };
  };

  // 用前后一小段窗宽算平滑切线方向，避免转弯时相机朝向突跳
  const headingAtDist = (d: number): number => {
    if (total <= 1) return bearingBetween(coords[0], coords[coords.length - 1]);
    const span = Math.max(15, Math.min(180, total * 0.05));
    const a = pointAtDist(Math.max(0, d - span * 0.35)).point;
    const b = pointAtDist(Math.min(total, d + span * 0.65)).point;
    if (haversineMeters(a, b) < 1) return bearingBetween(coords[0], coords[coords.length - 1]);
    return bearingBetween(a, b);
  };

  const sampleAt = (progress: number): PathSample => {
    const p = Math.max(0, Math.min(1, progress));
    const d = total * p;
    const { point, segIdx } = pointAtDist(d);
    const prefix = p <= 0 ? [coords[0], coords[0]] : [...coords.slice(0, segIdx + 1), point];
    return { point, heading: headingAtDist(d), prefix };
  };

  return {
    totalMeters: total,
    startHeading: headingAtDist(0),
    endHeading: headingAtDist(total),
    macroBearing: bearingBetween(coords[0], coords[coords.length - 1]),
    sampleAt,
  };
}

/**
 * 为某个停留点计算：
 * - closeZoom：人物刚到达时的近距跟拍缩放
 * - orbitZoom：到站后「拉远」并环绕看清周边机位与环境的缩放（明显比 closeZoom 更远）
 * - orbitPitch / bearing / orbitDelta：到站环绕视角
 */
export function targetCameraForStop(stop: Stop, index: number, prevCenter: LngLat | null): {
  center: LngLat;
  closeZoom: number;
  orbitZoom: number;
  zoom: number;
  pitch: number;
  bearing: number;
  orbitDelta: number;
} {
  const c = center(stop);
  const closeZoom = stop.kind === 'area' ? 15.6 : 16.35;
  const orbitZoom = stop.kind === 'area' ? 14.35 : 15.05;
  const pitch = stop.kind === 'area' ? 46 : 52;
  let rawBearing: number;
  if (typeof stop.facing === 'number' && Number.isFinite(stop.facing)) {
    rawBearing = stop.facing - 12;
  } else if (prevCenter && haversineMeters(prevCenter, c) > 80) {
    rawBearing = bearingBetween(prevCenter, c) - 10;
  } else {
    rawBearing = (index % 2 === 0 ? -18 : 22);
  }
  const orbitDelta = index % 2 === 0 ? 34 : -34;
  return {
    center: c,
    closeZoom,
    orbitZoom,
    zoom: orbitZoom,
    pitch,
    bearing: normalizeBearing(rawBearing),
    orbitDelta,
  };
}

/** 跟随人物移动时的中段自适应缩放（直升机稳态视角：视野舒展、拐弯不晕）。 */
export function chaseZoomAt(progress: number, totalMeters: number): number {
  const km = Math.max(0.2, totalMeters / 1000);
  const endZoom = 15.65;
  const cruiseZoom = Math.max(13.3, Math.min(15.1, 15.15 - Math.log2(Math.max(1, km)) * 0.65));
  const arch = Math.sin(Math.PI * Math.max(0, Math.min(1, progress)));
  return endZoom - (endZoom - cruiseZoom) * arch;
}

/** 人物沿路线移动的持续时间（毫秒），按真实路程长度动态平衡节奏。 */
export function travelDurationMs(totalMeters: number, speed: RehearseSpeed): number {
  const km = totalMeters / 1000;
  let base = 2200;
  if (km >= 1 && km < 3.5) base = 2750;
  else if (km >= 3.5 && km < 8) base = 3300;
  else if (km >= 8) base = 3750;
  return Math.round(base / speed);
}

/** 选出最适合展示在确认卡里的停留点参考图（优先同机位实拍）。 */
export function primaryRefForStop(stop: Stop, refs: RefImage[]): RefImage | null {
  const matched = refs
    .filter(r => (stop.refs.includes(r.id) || r.stopId === stop.id) && r.image?.src)
    .sort((a, b) => (a.kind === 'same-spot' ? -1 : 1) - (b.kind === 'same-spot' ? -1 : 1));
  return matched[0] ?? null;
}
