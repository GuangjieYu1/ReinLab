/**
 * Pure deterministic 2D pipe geometry + equal-arc-length Lookup Table (LUT) engine.
 * Zero DOM dependencies (never uses SVGPathElement.getPointAtLength) so it runs
 * identically in Node/Vitest and 60fps Canvas 2D browsers with zero per-frame allocations.
 */

export interface Point2D {
  x: number;
  y: number;
}

export interface LineSegment {
  kind: 'line';
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  length: number;
  angle: number;
}

export interface ArcSegment {
  kind: 'arc';
  cx: number;
  cy: number;
  radius: number;
  startAngle: number;
  deltaAngle: number; // > 0 clockwise (SVG sweep=1), < 0 counter-clockwise (SVG sweep=0)
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  length: number;
}

export type PipeSegment = LineSegment | ArcSegment;

export interface LutOptions {
  /** Target spacing between LUT samples in px (default: 3.0). */
  stepPx?: number;
  /** Minimum number of samples for non-zero length paths (default: 32). */
  minSamples?: number;
  /** Maximum number of samples per pipe (default: 512). */
  maxSamples?: number;
  /** Exact sample count override (if >= 2). */
  sampleCount?: number;
}

export interface PipeLutResult {
  svgPath: string;
  segments: PipeSegment[];
  lutXY: Float32Array;
  lutAngle: Float32Array;
  totalLength: number;
  sampleCount: number;
}

export interface LutSample {
  x: number;
  y: number;
  angle: number;
}

const EPS = 1e-6;
const POINT_DEDUP_EPS = 0.05;
const COLLINEAR_CROSS_EPS = 1e-4;

function fmt(n: number): string {
  const rounded = Math.round(n * 100) / 100;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

/**
 * Collapses consecutive near-duplicate points and collinear intermediate points.
 */
export function simplifyWaypoints(waypoints: readonly Point2D[]): Point2D[] {
  if (waypoints.length === 0) return [];
  const deduped: Point2D[] = [{ x: waypoints[0].x, y: waypoints[0].y }];
  for (let i = 1; i < waypoints.length; i++) {
    const p = waypoints[i];
    const prev = deduped[deduped.length - 1];
    if (Math.hypot(p.x - prev.x, p.y - prev.y) > POINT_DEDUP_EPS) {
      deduped.push({ x: p.x, y: p.y });
    }
  }
  if (deduped.length <= 2) return deduped;

  const cleaned: Point2D[] = [deduped[0]];
  for (let i = 1; i < deduped.length - 1; i++) {
    const prev = cleaned[cleaned.length - 1];
    const curr = deduped[i];
    const next = deduped[i + 1];
    const dx1 = curr.x - prev.x;
    const dy1 = curr.y - prev.y;
    const dx2 = next.x - curr.x;
    const dy2 = next.y - curr.y;
    const l1 = Math.hypot(dx1, dy1);
    const l2 = Math.hypot(dx2, dy2);
    if (l1 <= EPS || l2 <= EPS) continue;
    const ux1 = dx1 / l1;
    const uy1 = dy1 / l1;
    const ux2 = dx2 / l2;
    const uy2 = dy2 / l2;
    const cross = ux1 * uy2 - uy1 * ux2;
    const dot = ux1 * ux2 + uy1 * uy2;
    // Skip intermediate point if collinear and continuing forward
    if (Math.abs(cross) < COLLINEAR_CROSS_EPS && dot > 0.999) {
      continue;
    }
    cleaned.push(curr);
  }
  cleaned.push(deduped[deduped.length - 1]);
  return cleaned;
}

/**
 * Converts a sequence of waypoints into exact Line + Circular Arc fillet segments.
 */
export function waypointsToFilletSegments(
  waypoints: readonly Point2D[],
  cornerRadius = 16,
): PipeSegment[] {
  const pts = simplifyWaypoints(waypoints);
  const n = pts.length;
  if (n < 2) return [];

  const rTarget = Math.max(0, cornerRadius);
  if (n === 2 || rTarget <= EPS) {
    const segs: PipeSegment[] = [];
    for (let i = 0; i < n - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      if (len > EPS) {
        segs.push({
          kind: 'line',
          x0: a.x,
          y0: a.y,
          x1: b.x,
          y1: b.y,
          length: len,
          angle: Math.atan2(b.y - a.y, b.x - a.x),
        });
      }
    }
    return segs;
  }

  // Precompute segment vectors & lengths
  const segLen = new Float64Array(n - 1);
  const ux = new Float64Array(n - 1);
  const uy = new Float64Array(n - 1);
  for (let i = 0; i < n - 1; i++) {
    const dx = pts[i + 1].x - pts[i].x;
    const dy = pts[i + 1].y - pts[i].y;
    const l = Math.hypot(dx, dy);
    segLen[i] = l;
    ux[i] = l > EPS ? dx / l : 1;
    uy[i] = l > EPS ? dy / l : 0;
  }

  // Compute desired tangent trim distance at each interior vertex i in [1..n-2]
  const trim = new Float64Array(n);
  const turnTheta = new Float64Array(n);
  const turnSign = new Int8Array(n);
  for (let i = 1; i < n - 1; i++) {
    const dot = Math.max(-1, Math.min(1, ux[i - 1] * ux[i] + uy[i - 1] * uy[i]));
    const cross = ux[i - 1] * uy[i] - uy[i - 1] * ux[i];
    const theta = Math.acos(dot);
    if (theta < 1e-3 || theta > Math.PI - 1e-3 || Math.abs(cross) < 1e-5) {
      trim[i] = 0;
      turnTheta[i] = 0;
      turnSign[i] = 0;
    } else {
      turnTheta[i] = theta;
      turnSign[i] = cross > 0 ? 1 : -1;
      trim[i] = rTarget * Math.tan(theta * 0.5);
    }
  }

  // Clamp trims so adjacent fillets on any shared segment never collide
  for (let j = 0; j < n - 1; j++) {
    const tLeft = trim[j];
    const tRight = trim[j + 1];
    const sum = tLeft + tRight;
    const maxBudget = segLen[j] * 0.96;
    if (sum > maxBudget && sum > EPS) {
      const scale = maxBudget / sum;
      trim[j] = tLeft * scale;
      trim[j + 1] = tRight * scale;
    }
  }

  const segments: PipeSegment[] = [];
  let cursorX = pts[0].x;
  let cursorY = pts[0].y;

  for (let i = 1; i < n - 1; i++) {
    const corner = pts[i];
    const t = trim[i];
    const theta = turnTheta[i];
    const sign = turnSign[i];

    if (t <= 0.1 || theta <= 1e-3 || sign === 0) {
      const len = Math.hypot(corner.x - cursorX, corner.y - cursorY);
      if (len > EPS) {
        segments.push({
          kind: 'line',
          x0: cursorX,
          y0: cursorY,
          x1: corner.x,
          y1: corner.y,
          length: len,
          angle: Math.atan2(corner.y - cursorY, corner.x - cursorX),
        });
      }
      cursorX = corner.x;
      cursorY = corner.y;
      continue;
    }

    const rEff = t / Math.tan(theta * 0.5);
    const tsX = corner.x - ux[i - 1] * t;
    const tsY = corner.y - uy[i - 1] * t;
    const teX = corner.x + ux[i] * t;
    const teY = corner.y + uy[i] * t;

    const lineLen = Math.hypot(tsX - cursorX, tsY - cursorY);
    if (lineLen > EPS) {
      segments.push({
        kind: 'line',
        x0: cursorX,
        y0: cursorY,
        x1: tsX,
        y1: tsY,
        length: lineLen,
        angle: Math.atan2(tsY - cursorY, tsX - cursorX),
      });
    }

    // Center normal from incoming direction (screen coords: +x right, +y down)
    const nx = sign > 0 ? -uy[i - 1] : uy[i - 1];
    const ny = sign > 0 ? ux[i - 1] : -ux[i - 1];
    const cx = tsX + nx * rEff;
    const cy = tsY + ny * rEff;
    const startAngle = Math.atan2(tsY - cy, tsX - cx);
    const deltaAngle = sign > 0 ? theta : -theta;
    const arcLen = rEff * theta;

    segments.push({
      kind: 'arc',
      cx,
      cy,
      radius: rEff,
      startAngle,
      deltaAngle,
      x0: tsX,
      y0: tsY,
      x1: teX,
      y1: teY,
      length: arcLen,
    });

    cursorX = teX;
    cursorY = teY;
  }

  // Final line segment to last waypoint
  const last = pts[n - 1];
  const tailLen = Math.hypot(last.x - cursorX, last.y - cursorY);
  if (tailLen > EPS) {
    segments.push({
      kind: 'line',
      x0: cursorX,
      y0: cursorY,
      x1: last.x,
      y1: last.y,
      length: tailLen,
      angle: Math.atan2(last.y - cursorY, last.x - cursorX),
    });
  }

  return segments;
}

/**
 * Serializes exact Line + Arc segments into an SVG path `d` string.
 */
export function segmentsToSvgPath(
  segments: readonly PipeSegment[],
  fallbackStart?: Point2D,
): string {
  if (segments.length === 0) {
    return fallbackStart ? `M ${fmt(fallbackStart.x)} ${fmt(fallbackStart.y)}` : '';
  }
  const parts: string[] = [`M ${fmt(segments[0].x0)} ${fmt(segments[0].y0)}`];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.kind === 'line') {
      parts.push(`L ${fmt(seg.x1)} ${fmt(seg.y1)}`);
    } else {
      const r = fmt(seg.radius);
      const largeArc = Math.abs(seg.deltaAngle) > Math.PI ? 1 : 0;
      const sweep = seg.deltaAngle > 0 ? 1 : 0;
      parts.push(`A ${r} ${r} 0 ${largeArc} ${sweep} ${fmt(seg.x1)} ${fmt(seg.y1)}`);
    }
  }
  return parts.join(' ');
}

/**
 * Evaluates a single segment at local arc distance `localS` in [0, seg.length].
 */
function evaluateSegment(seg: PipeSegment, localS: number, out: LutSample): void {
  const frac = seg.length > EPS ? Math.max(0, Math.min(1, localS / seg.length)) : 0;
  if (seg.kind === 'line') {
    out.x = seg.x0 + (seg.x1 - seg.x0) * frac;
    out.y = seg.y0 + (seg.y1 - seg.y0) * frac;
    out.angle = seg.angle;
  } else {
    const a = seg.startAngle + seg.deltaAngle * frac;
    out.x = seg.cx + seg.radius * Math.cos(a);
    out.y = seg.cy + seg.radius * Math.sin(a);
    let tangent = a + (seg.deltaAngle >= 0 ? Math.PI * 0.5 : -Math.PI * 0.5);
    // Normalize tangent into (-PI, PI]
    while (tangent > Math.PI) tangent -= Math.PI * 2;
    while (tangent <= -Math.PI) tangent += Math.PI * 2;
    out.angle = tangent;
  }
}

/**
 * Samples PipeSegments into equal-arc-length Float32Array LUTs.
 */
export function bakeSegmentsToLut(
  segments: readonly PipeSegment[],
  options: LutOptions = {},
  fallbackStart?: Point2D,
): PipeLutResult {
  let totalLength = 0;
  for (let i = 0; i < segments.length; i++) {
    totalLength += segments[i].length;
  }

  const svgPath = segmentsToSvgPath(segments, fallbackStart);

  if (segments.length === 0 || totalLength <= EPS) {
    const p = segments[0] ? { x: segments[0].x0, y: segments[0].y0 } : fallbackStart;
    if (!p) {
      return {
        svgPath: '',
        segments: [],
        lutXY: new Float32Array(0),
        lutAngle: new Float32Array(0),
        totalLength: 0,
        sampleCount: 0,
      };
    }
    return {
      svgPath,
      segments: [...segments],
      lutXY: new Float32Array([p.x, p.y]),
      lutAngle: new Float32Array([0]),
      totalLength: 0,
      sampleCount: 1,
    };
  }

  let minArcRadius = Infinity;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.kind === 'arc' && seg.radius > EPS && seg.radius < minArcRadius) {
      minArcRadius = seg.radius;
    }
  }

  const baseStepPx = Math.max(0.5, options.stepPx ?? 3.0);
  // Keep chord-vs-arc error strictly < 0.3% even on tight fillets: (ds / (2r))^2 / 6 < 0.003 => ds <= 0.26 * r
  const stepPx = Number.isFinite(minArcRadius)
    ? Math.max(0.5, Math.min(baseStepPx, minArcRadius * 0.26))
    : baseStepPx;
  const minSamples = Math.max(2, options.minSamples ?? 32);
  const maxSamples = Math.max(minSamples, options.maxSamples ?? 1024);
  const sampleCount =
    options.sampleCount !== undefined && options.sampleCount >= 2
      ? Math.floor(options.sampleCount)
      : Math.max(minSamples, Math.min(maxSamples, Math.ceil(totalLength / stepPx) + 1));

  const lutXY = new Float32Array(sampleCount * 2);
  const lutAngle = new Float32Array(sampleCount);

  // Sweep monotonically through segments for O(N + M) baking
  let segIdx = 0;
  let segStartS = 0;
  const tmp: LutSample = { x: 0, y: 0, angle: 0 };

  for (let i = 0; i < sampleCount; i++) {
    const targetS = i === sampleCount - 1 ? totalLength : (i / (sampleCount - 1)) * totalLength;
    while (segIdx < segments.length - 1 && targetS > segStartS + segments[segIdx].length + EPS) {
      segStartS += segments[segIdx].length;
      segIdx++;
    }
    const seg = segments[segIdx];
    const localS = Math.max(0, Math.min(seg.length, targetS - segStartS));
    evaluateSegment(seg, localS, tmp);
    lutXY[i * 2] = tmp.x;
    lutXY[i * 2 + 1] = tmp.y;
    lutAngle[i] = tmp.angle;
  }

  // Clamp exact endpoints to prevent floating-point drift at t=0 and t=1
  const first = segments[0];
  const last = segments[segments.length - 1];
  lutXY[0] = first.x0;
  lutXY[1] = first.y0;
  lutXY[(sampleCount - 1) * 2] = last.x1;
  lutXY[(sampleCount - 1) * 2 + 1] = last.y1;

  return {
    svgPath,
    segments: [...segments],
    lutXY,
    lutAngle,
    totalLength,
    sampleCount,
  };
}

/**
 * Convenience builder: takes routed orthogonal/polygonal waypoints + fillet radius
 * and produces SVG path `d` + uniform arc-length Float32Array LUTs.
 */
export function buildRoundedPipeGeometry(
  waypoints: readonly Point2D[],
  cornerRadius = 16,
  options?: LutOptions,
): PipeLutResult {
  const simplified = simplifyWaypoints(waypoints);
  const segments = waypointsToFilletSegments(simplified, cornerRadius);
  return bakeSegmentsToLut(segments, options, simplified[0]);
}

/**
 * Zero-allocation equal-arc-length LUT sampler for 60fps Canvas 2D fluid & capsule rendering.
 * Pass a reusable `out` object to avoid any heap allocations in the animation loop.
 */
export function sampleLut(
  lutXY: Float32Array,
  lutAngle: Float32Array,
  tNorm: number,
  out: LutSample = { x: 0, y: 0, angle: 0 },
): LutSample {
  const n = lutAngle.length;
  if (n === 0 || lutXY.length < 2) {
    out.x = 0;
    out.y = 0;
    out.angle = 0;
    return out;
  }
  if (n === 1) {
    out.x = lutXY[0];
    out.y = lutXY[1];
    out.angle = lutAngle[0];
    return out;
  }

  const t = tNorm <= 0 ? 0 : tNorm >= 1 ? 1 : tNorm;
  const scaled = t * (n - 1);
  const i0 = Math.floor(scaled);
  const i1 = i0 < n - 1 ? i0 + 1 : n - 1;
  const frac = scaled - i0;

  const idx0 = i0 * 2;
  const idx1 = i1 * 2;
  out.x = lutXY[idx0] + (lutXY[idx1] - lutXY[idx0]) * frac;
  out.y = lutXY[idx0 + 1] + (lutXY[idx1 + 1] - lutXY[idx0 + 1]) * frac;

  // Shortest-path angular interpolation across the -PI/+PI discontinuity
  const a0 = lutAngle[i0];
  const a1 = lutAngle[i1];
  let da = a1 - a0;
  if (da > Math.PI) da -= Math.PI * 2;
  else if (da < -Math.PI) da += Math.PI * 2;
  let angle = a0 + da * frac;
  if (angle > Math.PI) angle -= Math.PI * 2;
  else if (angle <= -Math.PI) angle += Math.PI * 2;
  out.angle = angle;

  return out;
}
