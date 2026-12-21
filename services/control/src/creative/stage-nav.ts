/**
 * 舞台空间导航、刚体防穿墙（Spring Arm）、多点平滑走位与 04 参考镜头空间重映射。
 * 全为纯数学/几何确定性工具：提供给解语花和渲染管线复用，不设任何硬门禁。
 */

import type { CameraGrammar, CameraKey, StageMeta, StageNavGrid, StageObstacle, V3, WaypointInput } from '@reinlab/contracts';

const r2 = (n: number): number => Math.round(n * 100) / 100;
const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

/** 从 04 运镜关键帧提炼简明镜头语法摘要（位移跨度、水平转向、高度变化与运镜类型）。 */
export function summarizeCameraGrammar(keys: CameraKey[]): CameraGrammar {
  if (!keys.length) {
    return { movement: '固定', spanM: 0, yawTurnDeg: 0, elevationDeltaM: 0, summary: '固定机位' };
  }
  const sorted = [...keys].sort((a, b) => a.frame - b.frame);
  const first = sorted[0]!;
  const last = sorted[sorted.length - 1]!;
  let pathLen = 0;
  for (let i = 1; i < sorted.length; i += 1) {
    const a = sorted[i - 1]!.position;
    const b = sorted[i]!.position;
    pathLen += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  }
  const yawOf = (k: CameraKey) =>
    (Math.atan2(k.target[0] - k.position[0], -(k.target[2] - k.position[2])) * 180) / Math.PI;
  let yawTurn = ((yawOf(last) - yawOf(first) + 540) % 360) - 180;
  // 检测环绕（中点与首尾方向反向）
  if (sorted.length >= 3) {
    const mid = sorted[Math.floor(sorted.length / 2)]!;
    const y1 = ((yawOf(mid) - yawOf(first) + 540) % 360) - 180;
    const y2 = ((yawOf(last) - yawOf(mid) + 540) % 360) - 180;
    if (Math.sign(y1) === Math.sign(y2) && Math.abs(y1 + y2) > Math.abs(yawTurn)) {
      yawTurn = y1 + y2;
    }
  }
  const elevDelta = last.position[1] - first.position[1];
  const fwd0x = first.target[0] - first.position[0];
  const fwd0z = first.target[2] - first.position[2];
  const fl = Math.hypot(fwd0x, fwd0z) || 1;
  const dx = last.position[0] - first.position[0];
  const dz = last.position[2] - first.position[2];
  const forwardDot = (dx * fwd0x + dz * fwd0z) / fl;
  const sideDot = Math.abs((-dx * fwd0z + dz * fwd0x) / fl);

  let movement = '固定';
  if (pathLen < 0.25) {
    movement = Math.abs(yawTurn) >= 12 ? '摇镜' : '固定';
  } else if (Math.abs(yawTurn) >= 45 && pathLen >= 1.2) {
    movement = '环绕跟拍';
  } else if (Math.abs(elevDelta) >= 1.0 && Math.abs(elevDelta) >= Math.hypot(dx, dz) * 0.6) {
    movement = elevDelta > 0 ? '升降仰推' : '俯降下摇';
  } else if (Math.abs(forwardDot) >= sideDot * 1.1) {
    movement = forwardDot > 0 ? '前推跟拍' : '后拉退行';
  } else {
    movement = '横移跟拍';
  }
  const spanM = r2(pathLen);
  const yawTurnDeg = Math.round(yawTurn);
  const elevationDeltaM = r2(elevDelta);
  const summary = `${movement}（轨迹约 ${spanM}m，水平转向 ${yawTurnDeg}°，高度变化 ${elevationDeltaM >= 0 ? '+' : ''}${elevationDeltaM}m）`;
  return { movement, spanM, yawTurnDeg, elevationDeltaM, summary };
}

/** 射线 origin -> end 与 AABB 相交的最小 t ∈ (0, 1]；无相交返回 null。 */
function rayAabbHitT(origin: V3, end: V3, min: V3, max: V3): number | null {
  const dir: V3 = [end[0] - origin[0], end[1] - origin[1], end[2] - origin[2]];
  let tmin = 0;
  let tmax = 1;
  for (let i = 0; i < 3; i += 1) {
    const o = origin[i]!;
    const d = dir[i]!;
    const lo = min[i]!;
    const hi = max[i]!;
    if (Math.abs(d) < 1e-8) {
      if (o < lo || o > hi) return null;
    } else {
      let t1 = (lo - o) / d;
      let t2 = (hi - o) / d;
      if (t1 > t2) [t1, t2] = [t2, t1];
      tmin = Math.max(tmin, t1);
      tmax = Math.min(tmax, t2);
      if (tmin > tmax) return null;
    }
  }
  return tmin > 1e-4 && tmin <= 1 ? tmin : null;
}

/**
 * 相机防穿墙弹簧臂（Spring Arm + 电影侧滑避障）：
 * 从目标点（人物胸口）向机位发射射线，遇到刚体障碍或走出 navGrid 走廊时：
 * 1) 若直拉会贴后脑勺过近（< minComfortDist），优先尝试垂直于视线的左右侧滑候选（保留景深与呼吸感）；
 * 2) 若侧滑均无畅通点，再沿视线安全前拉 clearanceM，绝不穿墙。
 */
export function springArmEye(
  eye: V3,
  target: V3,
  obstacles?: StageObstacle[] | null,
  clearanceM = 0.35,
  navGrid?: StageNavGrid | null,
  prevEye?: V3 | null,
): V3 {
  if (!obstacles?.length && !navGrid) return eye;
  const dx = eye[0] - target[0];
  const dy = eye[1] - target[1];
  const dz = eye[2] - target[2];
  const dist = Math.hypot(dx, dy, dz);
  if (dist < 0.4) return eye;

  const grid = navGrid ? decodeNavGrid(navGrid) : null;
  const checkRayHitT = (candEye: V3): number => {
    const cdx = candEye[0] - target[0];
    const cdz = candEye[2] - target[2];
    const cdist = Math.hypot(cdx, candEye[1] - target[1], cdz);
    if (cdist < 0.35) return 1;
    let closest = 1;
    // 有真实 Blender 射线 navGrid 时完全以 navGrid 为准（合并网格的粗 AABB 会把整个 L 形/对角展厅吞成实心幽灵方块）；仅在无 navGrid 时回退粗 AABB
    if (!navGrid && obstacles?.length) {
      for (const obs of obstacles) {
        if (obs.physics !== 'rigid') continue;
        if (obs.max[1] < 0.35) continue;
        const targetInside =
          target[0] > obs.min[0] && target[0] < obs.max[0] &&
          target[1] > obs.min[1] && target[1] < obs.max[1] &&
          target[2] > obs.min[2] && target[2] < obs.max[2];
        if (targetInside) continue;
        const hit = rayAabbHitT(target, candEye, obs.min, obs.max);
        if (hit !== null && hit < closest) closest = hit;
      }
    }
    if (navGrid && grid && candEye[1] < navGrid.floorY + 2.8) {
      const steps = Math.max(4, Math.ceil(cdist / Math.max(0.15, navGrid.cellM * 0.5)));
      let seenWalkable = grid.isWalkableXZ(target[0], target[2]);
      let lastWalkableU = seenWalkable ? 0 : -1;
      for (let i = 1; i <= steps; i += 1) {
        const u = i / steps;
        const ok = grid.isWalkableXZ(target[0] + cdx * u, target[2] + cdz * u);
        if (ok) {
          seenWalkable = true;
          lastWalkableU = u;
        } else if (seenWalkable && u < closest) {
          closest = u;
          break;
        }
      }
      if (!grid.isWalkableXZ(candEye[0], candEye[2]) && closest >= 1) {
        closest = lastWalkableU > 0 ? lastWalkableU : 0.35;
      }
    }
    return closest;
  };

  const closestT = checkRayHitT(eye);
  const eyeInWalkable = !grid || !navGrid || eye[1] >= navGrid.floorY + 2.8 || grid.isWalkableXZ(eye[0], eye[2]);
  if (closestT >= 1 && eyeInWalkable) return eye;

  const pulledDist = Math.max(0.45, dist * closestT - clearanceM);
  // 若直接沿射线前拉会贴人物太近（< 1.4m），优先尝试左右侧滑避开窄门洞/转角墙，并结合 prevEye 保持时序连续不左右乱跳
  const comfortMin = Math.min(1.4, dist * 0.65);
  const horizLen = Math.hypot(dx, dz);
  if (pulledDist < comfortMin && horizLen > 0.3) {
    const px = -dz / horizLen;
    const pz = dx / horizLen;
    const latSteps = [0.55, -0.55, 1.05, -1.05, 1.55, -1.55];
    const radialScales = [0.92, 0.78];
    let bestCand: { pt: V3; score: number } | null = null;
    for (const rScale of radialScales) {
      for (const lat of latSteps) {
        const cand: V3 = [
          target[0] + dx * rScale + px * lat,
          target[1] + dy * rScale,
          target[2] + dz * rScale + pz * lat,
        ];
        if (grid && navGrid && cand[1] < navGrid.floorY + 2.8 && !grid.isWalkableXZ(cand[0], cand[2])) continue;
        const hitT = checkRayHitT(cand);
        const candDist = Math.hypot(cand[0] - target[0], cand[1] - target[1], cand[2] - target[2]);
        const safeCandDist = hitT >= 1 ? candDist : Math.max(0.45, candDist * hitT - clearanceM);
        if (safeCandDist >= Math.max(pulledDist + 0.35, 1.2)) {
          const finalK = hitT >= 1 ? 1 : safeCandDist / Math.max(1e-4, candDist);
          const resolved: V3 = [
            r2(target[0] + (cand[0] - target[0]) * finalK),
            r2(target[1] + (cand[1] - target[1]) * finalK),
            r2(target[2] + (cand[2] - target[2]) * finalK),
          ];
          const prevPenalty = prevEye
            ? Math.hypot(resolved[0] - prevEye[0], resolved[2] - prevEye[2]) * 0.85
            : 0;
          const score = safeCandDist - Math.abs(lat) * 0.25 - prevPenalty;
          if (!bestCand || score > bestCand.score) bestCand = { pt: resolved, score };
        }
      }
      if (bestCand) return bestCand.pt;
    }
  }

  const k = pulledDist / dist;
  let out: V3 = [
    r2(target[0] + dx * k),
    r2(target[1] + dy * k),
    r2(target[2] + dz * k),
  ];
  // 最终硬保底：若缩臂后机位仍因墙厚/转角落在不可通行格内，沿射线回溯最近可通行格，确保 0 穿墙
  if (grid && navGrid && out[1] < navGrid.floorY + 2.8 && !grid.isWalkableXZ(out[0], out[2])) {
    let found: V3 | null = null;
    for (let s = 12; s >= 1; s -= 1) {
      const u = (k * s) / 12;
      const cx = target[0] + dx * u;
      const cz = target[2] + dz * u;
      if (grid.isWalkableXZ(cx, cz)) {
        found = [r2(cx), r2(target[1] + dy * u), r2(cz)];
        break;
      }
    }
    if (found) out = found;
    else {
      const snapped = grid.nearestWalkable([out[0], out[1], out[2]], 1.8);
      if (snapped.snapped) out = [snapped.pt[0], out[1], snapped.pt[2]];
    }
  }
  return out;
}

function pointInPoly2D(x: number, z: number, poly: [number, number][]): boolean {
  if (poly.length < 3) return true;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i]![0], zi = poly[i]![1];
    const xj = poly[j]![0], zj = poly[j]![1];
    const intersect = zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function segmentBlockedXZ(
  ax: number,
  az: number,
  bx: number,
  bz: number,
  rigidBoxes: { minX: number; maxX: number; minZ: number; maxZ: number }[],
  zones: { polygon: [number, number][] }[] = [],
): boolean {
  const steps = Math.max(2, Math.ceil(Math.hypot(bx - ax, bz - az) / 0.2));
  for (let i = 0; i <= steps; i += 1) {
    const u = i / steps;
    const x = ax + (bx - ax) * u;
    const z = az + (bz - az) * u;
    for (const b of rigidBoxes) {
      if (x >= b.minX && x <= b.maxX && z >= b.minZ && z <= b.maxZ) return true;
    }
    if (zones.length > 0 && i > 0 && i < steps && !zones.some((zn) => pointInPoly2D(x, z, zn.polygon))) {
      return true;
    }
  }
  return false;
}

/** 解码 Blender 射线采样的 2D 可通行网格（StageNavGrid）。 */
export function decodeNavGrid(ng: StageNavGrid) {
  const buf = Buffer.from(ng.walkableB64, 'base64');
  const { minX, minZ, cellM, nx, nz, floorY } = ng;
  const isCell = (ix: number, iz: number): boolean => {
    if (ix < 0 || ix >= nx || iz < 0 || iz >= nz) return false;
    const idx = iz * nx + ix;
    return (buf[idx >> 3]! & (1 << (idx & 7))) !== 0;
  };
  const toIx = (x: number) => Math.floor((x - minX) / cellM);
  const toIz = (z: number) => Math.floor((z - minZ) / cellM);
  const centerX = (ix: number) => minX + (ix + 0.5) * cellM;
  const centerZ = (iz: number) => minZ + (iz + 0.5) * cellM;
  const isWalkableXZ = (x: number, z: number): boolean => isCell(toIx(x), toIz(z));

  const nearestWalkable = (pt: V3, maxSearchM = 3.2): { pt: V3; snapped: boolean } => {
    const ix0 = clamp(toIx(pt[0]), 0, nx - 1);
    const iz0 = clamp(toIz(pt[2]), 0, nz - 1);
    if (isCell(ix0, iz0)) {
      return { pt: [r2(pt[0]), pt[1] ?? floorY, r2(pt[2])], snapped: false };
    }
    const maxR = Math.max(2, Math.ceil(maxSearchM / cellM));
    let bestIx = -1;
    let bestIz = -1;
    let bestD2 = Infinity;
    for (let r = 1; r <= maxR; r += 1) {
      for (let dz = -r; dz <= r; dz += 1) {
        for (let dx = -r; dx <= r; dx += 1) {
          if (Math.abs(dx) !== r && Math.abs(dz) !== r) continue;
          const jx = ix0 + dx;
          const jz = iz0 + dz;
          if (!isCell(jx, jz)) continue;
          const cx = centerX(jx);
          const cz = centerZ(jz);
          const d2 = (cx - pt[0]) ** 2 + (cz - pt[2]) ** 2;
          if (d2 < bestD2) {
            bestD2 = d2;
            bestIx = jx;
            bestIz = jz;
          }
        }
      }
      if (bestIx >= 0) break;
    }
    if (bestIx < 0) return { pt: [r2(pt[0]), pt[1] ?? floorY, r2(pt[2])], snapped: false };
    return { pt: [r2(centerX(bestIx)), pt[1] ?? floorY, r2(centerZ(bestIz))], snapped: true };
  };

  const segmentClear = (ax: number, az: number, bx: number, bz: number): boolean => {
    const dist = Math.hypot(bx - ax, bz - az);
    const steps = Math.max(2, Math.ceil(dist / Math.max(0.12, cellM * 0.45)));
    for (let i = 0; i <= steps; i += 1) {
      const u = i / steps;
      if (!isWalkableXZ(ax + (bx - ax) * u, az + (bz - az) * u)) return false;
    }
    return true;
  };

  const planPath = (start: V3, goal: V3): V3[] | null => {
    const sSnap = nearestWalkable(start).pt;
    const gSnap = nearestWalkable(goal).pt;
    if (Math.hypot(gSnap[0] - sSnap[0], gSnap[2] - sSnap[2]) < 0.15) return [sSnap];
    if (segmentClear(sSnap[0], sSnap[2], gSnap[0], gSnap[2])) return [sSnap, gSnap];

    const sx = clamp(toIx(sSnap[0]), 0, nx - 1);
    const sz = clamp(toIz(sSnap[2]), 0, nz - 1);
    const gx = clamp(toIx(gSnap[0]), 0, nx - 1);
    const gz = clamp(toIz(gSnap[2]), 0, nz - 1);
    const startKey = sz * nx + sx;
    const goalKey = gz * nx + gx;

    const total = nx * nz;
    const gScore = new Float64Array(total).fill(Infinity);
    const fScore = new Float64Array(total).fill(Infinity);
    const parent = new Int32Array(total).fill(-1);
    const closed = new Uint8Array(total);
    const open: number[] = [startKey];
    gScore[startKey] = 0;
    fScore[startKey] = Math.hypot(gx - sx, gz - sz);

    const dirs = [
      [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
      [1, 1, 1.414], [1, -1, 1.414], [-1, 1, 1.414], [-1, -1, 1.414],
    ] as const;

    let found = false;
    let guard = 0;
    while (open.length > 0 && guard < 16_000) {
      guard += 1;
      let bestI = 0;
      let bestF = fScore[open[0]!]!;
      for (let i = 1; i < open.length; i += 1) {
        const f = fScore[open[i]!]!;
        if (f < bestF) {
          bestF = f;
          bestI = i;
        }
      }
      const cur = open.splice(bestI, 1)[0]!;
      if (cur === goalKey) {
        found = true;
        break;
      }
      if (closed[cur]) continue;
      closed[cur] = 1;
      const cx = cur % nx;
      const cz = (cur - cx) / nx;
      for (const [dx, dz, cost] of dirs) {
        const tx = cx + dx;
        const tz = cz + dz;
        if (!isCell(tx, tz)) continue;
        // 防止斜向切角蹭墙/蹭展柜：斜走要求两条相邻正交格都可通行
        if (dx !== 0 && dz !== 0 && (!isCell(cx + dx, cz) || !isCell(cx, cz + dz))) continue;
        const next = tz * nx + tx;
        if (closed[next]) continue;
        const ng = gScore[cur]! + cost;
        if (ng < gScore[next]!) {
          parent[next] = cur;
          gScore[next] = ng;
          fScore[next] = ng + Math.hypot(gx - tx, gz - tz);
          open.push(next);
        }
      }
    }
    if (!found) return null;

    const raw: [number, number][] = [];
    for (let cur = goalKey; cur >= 0; cur = parent[cur]!) {
      const cx = cur % nx;
      const cz = (cur - cx) / nx;
      raw.push([centerX(cx), centerZ(cz)]);
      if (cur === startKey) break;
    }
    raw.reverse();
    raw[0] = [sSnap[0], sSnap[2]];
    raw[raw.length - 1] = [gSnap[0], gSnap[2]];

    // 视线拉直：仅保留真正需要绕行的拐角，每段严格保证全线落在绿色可通行格内
    const simplified: [number, number][] = [raw[0]!];
    let anchor = 0;
    while (anchor < raw.length - 1) {
      let far = raw.length - 1;
      while (far > anchor + 1) {
        if (segmentClear(raw[anchor]![0], raw[anchor]![1], raw[far]![0], raw[far]![1])) break;
        far -= 1;
      }
      simplified.push(raw[far]!);
      anchor = far;
    }
    return simplified.map(([x, z], idx) => [
      r2(x),
      idx === simplified.length - 1 ? gSnap[1] : sSnap[1],
      r2(z),
    ]);
  };

  return { isCell, isWalkableXZ, nearestWalkable, segmentClear, planPath, floorY, cellM };
}

/**
 * 在 stageMeta 可通行网格（优先真实射线 navGrid，回落 AABB）中规划平滑无穿模拐弯路径。
 * 找不到绕行路时优雅退回 [start, goal]，绝不抛错卡死创作流。
 */
export function planWalkablePath(
  start: V3,
  goal: V3,
  stageMeta?: StageMeta | null,
  bounds?: { min: V3; max: V3 } | null,
  clearanceM = 0.42,
): V3[] {
  if (stageMeta?.navGrid) {
    const grid = decodeNavGrid(stageMeta.navGrid);
    const res = grid.planPath(start, goal);
    if (res && res.length >= 2) return res;
  }
  const floorY = start[1] ?? 0;
  const s: V3 = [r2(start[0]), floorY, r2(start[2])];
  const g: V3 = [r2(goal[0]), goal[1] ?? floorY, r2(goal[2])];
  if (Math.hypot(g[0] - s[0], g[2] - s[2]) < 0.25) return [s, g];

  const rigidBoxes = (stageMeta?.obstacles ?? [])
    .filter((o) => o.physics === 'rigid' && o.min[1] < floorY + 1.85 && o.max[1] > floorY + 0.2)
    .map((o) => ({
      minX: o.min[0] - clearanceM,
      maxX: o.max[0] + clearanceM,
      minZ: o.min[2] - clearanceM,
      maxZ: o.max[2] + clearanceM,
    }));
  const zones = (stageMeta?.walkableZones ?? []).filter((z) => z.polygon.length >= 3);

  if ((!rigidBoxes.length && !zones.length) || !segmentBlockedXZ(s[0], s[2], g[0], g[2], rigidBoxes, zones)) {
    return [s, g];
  }

  // 确定搜索网格范围
  let minX = Math.min(s[0], g[0]) - 4;
  let maxX = Math.max(s[0], g[0]) + 4;
  let minZ = Math.min(s[2], g[2]) - 4;
  let maxZ = Math.max(s[2], g[2]) + 4;
  if (bounds) {
    minX = Math.min(minX, bounds.min[0]);
    maxX = Math.max(maxX, bounds.max[0]);
    minZ = Math.min(minZ, bounds.min[2]);
    maxZ = Math.max(maxZ, bounds.max[2]);
  }
  const spanX = Math.max(2, maxX - minX);
  const spanZ = Math.max(2, maxZ - minZ);
  const cell = Math.max(0.35, Math.max(spanX, spanZ) / 96);
  const nx = Math.min(110, Math.max(4, Math.ceil(spanX / cell) + 1));
  const nz = Math.min(110, Math.max(4, Math.ceil(spanZ / cell) + 1));
  const toIx = (x: number) => clamp(Math.round((x - minX) / cell), 0, nx - 1);
  const toIz = (z: number) => clamp(Math.round((z - minZ) / cell), 0, nz - 1);
  const toX = (ix: number) => minX + ix * cell;
  const toZ = (iz: number) => minZ + iz * cell;

  const sx = toIx(s[0]), sz = toIz(s[2]);
  const gx = toIx(g[0]), gz = toIz(g[2]);
  const startKey = sz * nx + sx;
  const goalKey = gz * nx + gx;

  const blocked = new Uint8Array(nx * nz);
  for (let iz = 0; iz < nz; iz += 1) {
    const z = toZ(iz);
    for (let ix = 0; ix < nx; ix += 1) {
      const idx = iz * nx + ix;
      if (idx === startKey || idx === goalKey) continue;
      const x = toX(ix);
      let isHit = false;
      for (const b of rigidBoxes) {
        if (x >= b.minX && x <= b.maxX && z >= b.minZ && z <= b.maxZ) {
          isHit = true;
          break;
        }
      }
      if (!isHit && zones.length > 0 && !zones.some((zn) => pointInPoly2D(x, z, zn.polygon))) {
        isHit = true;
      }
      if (isHit) blocked[idx] = 1;
    }
  }

  // 8 邻域 A*
  const gScore = new Float64Array(nx * nz).fill(Infinity);
  const fScore = new Float64Array(nx * nz).fill(Infinity);
  const parent = new Int32Array(nx * nz).fill(-1);
  const closed = new Uint8Array(nx * nz);
  const open: number[] = [startKey];
  gScore[startKey] = 0;
  fScore[startKey] = Math.hypot(gx - sx, gz - sz);

  const dirs = [
    [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
    [1, 1, 1.414], [1, -1, 1.414], [-1, 1, 1.414], [-1, -1, 1.414],
  ] as const;

  let found = false;
  let guard = 0;
  while (open.length > 0 && guard < 12_000) {
    guard += 1;
    let bestI = 0;
    let bestF = fScore[open[0]!]!;
    for (let i = 1; i < open.length; i += 1) {
      const f = fScore[open[i]!]!;
      if (f < bestF) {
        bestF = f;
        bestI = i;
      }
    }
    const cur = open.splice(bestI, 1)[0]!;
    if (cur === goalKey) {
      found = true;
      break;
    }
    if (closed[cur]) continue;
    closed[cur] = 1;
    const cx = cur % nx;
    const cz = (cur - cx) / nx;
    for (const [dx, dz, cost] of dirs) {
      const tx = cx + dx;
      const tz = cz + dz;
      if (tx < 0 || tx >= nx || tz < 0 || tz >= nz) continue;
      const next = tz * nx + tx;
      if (closed[next] || blocked[next]) continue;
      const ng = gScore[cur]! + cost;
      if (ng < gScore[next]!) {
        parent[next] = cur;
        gScore[next] = ng;
        fScore[next] = ng + Math.hypot(gx - tx, gz - tz);
        open.push(next);
      }
    }
  }

  if (!found) return [s, g];

  const raw: [number, number][] = [];
  for (let cur = goalKey; cur >= 0; cur = parent[cur]!) {
    const cx = cur % nx;
    const cz = (cur - cx) / nx;
    raw.push([toX(cx), toZ(cz)]);
    if (cur === startKey) break;
  }
  raw.reverse();
  raw[0] = [s[0], s[2]];
  raw[raw.length - 1] = [g[0], g[2]];

  // 视线拉直（String-pulling），只保留真正拐角点
  const simplified: [number, number][] = [raw[0]!];
  let anchor = 0;
  while (anchor < raw.length - 1) {
    let far = raw.length - 1;
    while (far > anchor + 1) {
      if (!segmentBlockedXZ(raw[anchor]![0], raw[anchor]![1], raw[far]![0], raw[far]![1], rigidBoxes, zones)) break;
      far -= 1;
    }
    simplified.push(raw[far]!);
    anchor = far;
  }

  return simplified.map(([x, z], idx) => [
    r2(x),
    idx === simplified.length - 1 ? g[1] : floorY,
    r2(z),
  ]);
}

/**
 * 走位路径自动防穿模校准（基于真实射线 navGrid）：
 * - 若起终点或任意展点落在展台/斜墙/展厅外，自动吸附到最近的可通行地面（保留 lookAt 与 pauseSec）；
 * - 若相邻两点之间的直连线段穿过墙体/展台/L 形凹角外空域，自动按 navGrid A* 插入无穿模中间拐点。
 */
export function sanitizeCastPath(input: {
  at: V3;
  waypoints?: WaypointInput[] | null;
  to?: V3 | null;
  stageMeta?: StageMeta | null;
  bounds?: { min: V3; max: V3 } | null;
}): {
  at: V3;
  waypoints: WaypointInput[] | null;
  to: V3 | null;
  snappedCount: number;
  detouredLegs: number;
} {
  const ng = input.stageMeta?.navGrid ?? null;
  if (!ng) {
    return {
      at: input.at,
      waypoints: input.waypoints ?? null,
      to: input.to ?? null,
      snappedCount: 0,
      detouredLegs: 0,
    };
  }
  const grid = decodeNavGrid(ng);
  let snappedCount = 0;
  let detouredLegs = 0;

  const snapPt = (p: V3): V3 => {
    const res = grid.nearestWalkable(p);
    if (res.snapped) snappedCount += 1;
    return res.pt;
  };

  const at = snapPt(input.at);
  const rawWps = input.waypoints ?? [];
  const hasWalk = rawWps.length > 0 || Boolean(input.to);
  if (!hasWalk) {
    return { at, waypoints: null, to: null, snappedCount, detouredLegs };
  }

  // 把所有显式停驻点与终点统一按顺序展开，逐段检查并绕障
  type StopItem = { at: V3; lookAt?: V3 | null; pauseSec?: number | null; isStopObj: boolean };
  const targets: StopItem[] = [];
  for (const w of rawWps) {
    if (Array.isArray(w)) {
      targets.push({ at: snapPt(w), isStopObj: false });
    } else {
      targets.push({
        at: snapPt(w.at),
        lookAt: w.lookAt ?? null,
        pauseSec: w.pauseSec ?? null,
        isStopObj: Boolean(w.lookAt || (typeof w.pauseSec === 'number' && w.pauseSec > 0)),
      });
    }
  }
  const finalTo = input.to ? snapPt(input.to) : targets.length ? targets[targets.length - 1]!.at : null;
  if (finalTo) {
    const lastT = targets[targets.length - 1];
    if (!lastT || Math.hypot(finalTo[0] - lastT.at[0], finalTo[2] - lastT.at[2]) > 0.12) {
      targets.push({ at: finalTo, isStopObj: false });
    }
  }

  const outStops: WaypointInput[] = [];
  let prev = at;
  for (let i = 0; i < targets.length; i += 1) {
    const cur = targets[i]!;
    const dist = Math.hypot(cur.at[0] - prev[0], cur.at[2] - prev[2]);
    if (dist > 0.15 && !grid.segmentClear(prev[0], prev[2], cur.at[0], cur.at[2])) {
      const planned = grid.planPath(prev, cur.at);
      if (planned && planned.length > 2) {
        detouredLegs += 1;
        for (const mid of planned.slice(1, -1)) {
          outStops.push(mid);
        }
      }
    }
    const isLast = i === targets.length - 1;
    // 末尾终点如果不是带 lookAt/pauseSec 的停驻点，则只放进 to，避免重复
    if (!isLast || cur.isStopObj) {
      outStops.push(
        cur.isStopObj
          ? {
              at: cur.at,
              ...(cur.lookAt ? { lookAt: cur.lookAt } : {}),
              ...(typeof cur.pauseSec === 'number' ? { pauseSec: cur.pauseSec } : {}),
            }
          : cur.at,
      );
    }
    prev = cur.at;
  }

  return {
    at,
    waypoints: outStops.length ? outStops : null,
    to: finalTo,
    snappedCount,
    detouredLegs,
  };
}

/**
 * 04 参考运镜空间重映射（Spatial Retargeting）：
 * 把任意外景/大尺度拆解镜头（如诺兰运镜）按目标房间的安全跨度、层高与刚体障碍自动等比缩放并避障对齐。
 */
export function retargetVaultCamera(input: {
  keys: CameraKey[];
  grammar?: CameraGrammar | null;
  stageMeta?: StageMeta | null;
  bounds?: { min: V3; max: V3 } | null;
  room?: { outline: [number, number][]; height: number } | null;
  anchorAt?: V3 | null;
  anchorFacingDeg?: number | null;
  preferLandmark?: string | null;
}): {
  eye: V3;
  target: V3;
  end: { eye: V3; target: V3 } | null;
  fov: number;
  followMode: 'track' | 'look' | 'chase' | null;
  safeScale: number;
  grammar: CameraGrammar;
  notes: string[];
} {
  const grammar = input.grammar ?? summarizeCameraGrammar(input.keys);
  const notes: string[] = [];

  // 计算目标空间安全范围
  let minX = -5, maxX = 5, minZ = -4, maxZ = 4, ceiling = 4.5, floorY = 0;
  if (input.bounds) {
    minX = input.bounds.min[0];
    maxX = input.bounds.max[0];
    minZ = input.bounds.min[2];
    maxZ = input.bounds.max[2];
    floorY = Math.max(0, input.bounds.min[1]);
    ceiling = Math.max(floorY + 2.4, input.bounds.max[1]);
  } else if (input.room?.outline?.length) {
    const xs = input.room.outline.map((p) => p[0]);
    const zs = input.room.outline.map((p) => p[1]);
    minX = Math.min(...xs);
    maxX = Math.max(...xs);
    minZ = Math.min(...zs);
    maxZ = Math.max(...zs);
    ceiling = Math.max(2.4, input.room.height);
  }
  const safeSpan = Math.max(2.0, Math.min(maxX - minX, maxZ - minZ) * 0.72);
  const cx = (minX + maxX) / 2;
  const cz = (minZ + maxZ) / 2;

  // 选取焦点（优先指定地标 > 人物位置 > 首个地标 > 房间中心）
  let focus: V3 = [cx, floorY + 1.4, cz];
  const lmHit = input.preferLandmark
    ? input.stageMeta?.landmarks.find((l) => l.name.includes(input.preferLandmark!))
    : null;
  if (lmHit) {
    focus = [lmHit.at[0], clamp(lmHit.at[1], floorY + 0.8, ceiling - 0.5), lmHit.at[2]];
    notes.push(`已对准地标「${lmHit.name}」`);
  } else if (input.anchorAt) {
    focus = [input.anchorAt[0], floorY + 1.35, input.anchorAt[2]];
  } else if (input.stageMeta?.landmarks[0]) {
    const l = input.stageMeta.landmarks[0];
    focus = [l.at[0], clamp(l.at[1], floorY + 0.8, ceiling - 0.5), l.at[2]];
  }

  // 根据原镜头跨度与目标房间安全跨度算等比缩放系数
  const maxTravel = Math.max(1.5, Math.min(safeSpan * 0.65, 8.0));
  const safeScale = grammar.spanM > maxTravel ? r2(maxTravel / grammar.spanM) : 1;
  if (safeScale < 1) {
    notes.push(`原参考运镜位移 ${grammar.spanM}m 超出本空间安全宽度，已自动等比缩放为 ${Math.round(safeScale * 100)}%`);
  }

  // 计算基准机位（站在人物/焦点斜后方安全距离）
  const yawDeg = input.anchorFacingDeg ?? 0;
  const yawRad = (yawDeg * Math.PI) / 180;
  // facing=0 朝 -Z，背后是 +Z -> (-sin, +cos)
  const standDist = clamp(safeSpan * 0.35, 2.2, 5.2);
  const rawEye0: V3 = [
    clamp(focus[0] - Math.sin(yawRad) * standDist, minX + 0.6, maxX - 0.6),
    clamp(floorY + 1.55, floorY + 0.6, ceiling - 0.6),
    clamp(focus[2] + Math.cos(yawRad) * standDist, minZ + 0.6, maxZ - 0.6),
  ];
  const eye = springArmEye(rawEye0, focus, input.stageMeta?.obstacles);

  let end: { eye: V3; target: V3 } | null = null;
  if (input.keys.length >= 2) {
    const sorted = [...input.keys].sort((a, b) => a.frame - b.frame);
    const k0 = sorted[0]!;
    const k1 = sorted[sorted.length - 1]!;
    const dEyeRaw: V3 = [
      (k1.position[0] - k0.position[0]) * safeScale,
      (k1.position[1] - k0.position[1]) * safeScale,
      (k1.position[2] - k0.position[2]) * safeScale,
    ];
    const dTgtRaw: V3 = [
      (k1.target[0] - k0.target[0]) * safeScale,
      (k1.target[1] - k0.target[1]) * safeScale,
      (k1.target[2] - k0.target[2]) * safeScale,
    ];
    const sx = focus[0] - eye[0], sz = focus[2] - eye[2];
    const kx = k0.target[0] - k0.position[0], kz = k0.target[2] - k0.position[2];
    const alignYaw =
      Math.hypot(sx, sz) > 1e-4 && Math.hypot(kx, kz) > 1e-4
        ? Math.atan2(sx, sz) - Math.atan2(kx, kz)
        : 0;
    const rot = (v: V3): V3 => {
      const c = Math.cos(alignYaw), s = Math.sin(alignYaw);
      return [v[0] * c + v[2] * s, v[1], -v[0] * s + v[2] * c];
    };
    const dEye = rot(dEyeRaw);
    const dTgt = rot(dTgtRaw);
    const endTarget: V3 = [
      r2(clamp(focus[0] + dTgt[0], minX + 0.3, maxX - 0.3)),
      r2(clamp(focus[1] + dTgt[1], floorY + 0.3, ceiling - 0.3)),
      r2(clamp(focus[2] + dTgt[2], minZ + 0.3, maxZ - 0.3)),
    ];
    const rawEndEye: V3 = [
      clamp(eye[0] + dEye[0], minX + 0.5, maxX - 0.5),
      clamp(eye[1] + dEye[1], floorY + 0.4, ceiling - 0.4),
      clamp(eye[2] + dEye[2], minZ + 0.5, maxZ - 0.5),
    ];
    const safeEndEye = springArmEye(rawEndEye, endTarget, input.stageMeta?.obstacles);
    if (Math.hypot(safeEndEye[0] - eye[0], safeEndEye[1] - eye[1], safeEndEye[2] - eye[2]) > 0.15) {
      end = { eye: [r2(safeEndEye[0]), r2(safeEndEye[1]), r2(safeEndEye[2])], target: endTarget };
    }
  }

  const followMode: 'track' | 'look' | 'chase' | null =
    grammar.movement.includes('环绕') || grammar.movement.includes('跟拍')
      ? 'chase'
      : grammar.movement === '摇镜'
        ? 'look'
        : null;
  const fov = safeSpan < 8 ? 50 : 42;
  return {
    eye: [r2(eye[0]), r2(eye[1]), r2(eye[2])],
    target: [r2(focus[0]), r2(focus[1]), r2(focus[2])],
    end,
    fov,
    followMode,
    safeScale,
    grammar,
    notes,
  };
}
