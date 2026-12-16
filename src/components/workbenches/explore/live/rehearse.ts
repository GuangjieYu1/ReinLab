// 地图「预演」编排纯逻辑：顺序、时间、连线几何、镜头视角与时长计算。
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

/** 在两点之间生成轻微弧度的二次贝塞尔折线，用于没有真实道路几何时的丝滑飞行轨迹。 */
export function curvedSegment(from: LngLat, to: LngLat, steps = 20): LngLat[] {
  const dx = to[0] - from[0], dy = to[1] - from[1];
  const dist = Math.hypot(dx, dy);
  if (dist < 1e-6) return [from, to];
  const midX = (from[0] + to[0]) / 2;
  const midY = (from[1] + to[1]) / 2;
  // 垂直偏移 12% 弦长，形成优雅弧线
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
export function legCoordinates(plan: ExplorePlan, from: Stop, to: Stop): { coords: LngLat[]; mode: string; durationMin: number | null; distanceM: number | null } {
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
    coords: curvedSegment(a, b, 22),
    mode: 'fly',
    durationMin: null,
    distanceM: Math.round(haversineMeters(a, b)),
  };
}

/** 为某个停留点计算落地镜头参数（焦距缩放、3D 俯仰角、拍摄朝向/行进方向方位角）。 */
export function targetCameraForStop(stop: Stop, index: number, prevCenter: LngLat | null): {
  center: LngLat; zoom: number; pitch: number; bearing: number; orbitDelta: number;
} {
  const c = center(stop);
  const zoom = stop.kind === 'area' ? 14.9 : 15.85;
  const pitch = stop.kind === 'area' ? 46 : 54;
  let rawBearing: number;
  if (typeof stop.facing === 'number' && Number.isFinite(stop.facing)) {
    // 略偏机位朝向 -12°，便于运镜时自然扫过拍摄朝向
    rawBearing = stop.facing - 12;
  } else if (prevCenter && haversineMeters(prevCenter, c) > 80) {
    rawBearing = bearingBetween(prevCenter, c) - 10;
  } else {
    rawBearing = (index % 2 === 0 ? -18 : 22);
  }
  const orbitDelta = index % 2 === 0 ? 22 : -22;
  return {
    center: c,
    zoom,
    pitch,
    bearing: normalizeBearing(rawBearing),
    orbitDelta,
  };
}

/** 按距离动态计算飞行时间（毫秒），保证远近切换都顺滑不急不慢。 */
export function flyDurationMs(from: LngLat | null, to: LngLat, speed: RehearseSpeed): number {
  const base = !from
    ? 1750
    : (() => {
        const km = haversineMeters(from, to) / 1000;
        if (km < 0.8) return 1550;
        if (km < 3) return 1850;
        if (km < 10) return 2200;
        return 2550;
      })();
  return Math.round(base / speed);
}

/** 选出最适合展示在预演条里的停留点参考图（优先同机位实拍）。 */
export function primaryRefForStop(stop: Stop, refs: RefImage[]): RefImage | null {
  const matched = refs
    .filter(r => (stop.refs.includes(r.id) || r.stopId === stop.id) && r.image?.src)
    .sort((a, b) => (a.kind === 'same-spot' ? -1 : 1) - (b.kind === 'same-spot' ? -1 : 1));
  return matched[0] ?? null;
}
