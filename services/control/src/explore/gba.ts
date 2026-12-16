/**
 * GlobalBuildingAtlas LoD1（慕尼黑工大 TUM / Source Cooperative）全轮廓 + 卫星反演楼高融合。
 *
 * 实测背景：国内城市在 OSM 上不仅大量缺楼高，还漏画了大量建筑轮廓（如棒棰岛 OSM 仅 4 栋 vs GBA 33 栋、
 * 东港会议中心 OSM 144 栋 vs GBA 244 栋）。
 * 本模块按 5°×5° 瓦片命名通过合并并发 HTTP Range 只读命中分区，同时提取 `geometry`（WKB 多边形）与 `height`：
 * 1) 对 OSM 已有但 `heightSource === "unknown"` 的楼栋补齐卫星反演楼高（绝不覆盖 OSM 已有实测标签）；
 * 2) 对 OSM 漏画的真实建筑直接把 GBA LoD1 多边形轮廓 + 楼高补进场景，让白模呈现完整的周边楼群。
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import type { Building, LngLat } from "@reinlab/contracts";

const execFileAsync = promisify(execFile);

const GBA_BASE = "https://data.source.coop/tge-labs/globalbuildingatlas-lod1";
const METERS_PER_DEGREE = 111_320;

export type GbaBox = {
  id?: string;
  minLng: number;
  minLat: number;
  maxLng: number;
  maxLat: number;
  heightM: number;
  variance: number | null;
  /** 可选：WGS84 外环多边形 [lng, lat][]（闭合环），用于补全 OSM 漏画的整栋楼。 */
  ring?: [number, number][];
};

export type GbaLookup = (origin: LngLat, radiusM: number) => Promise<GbaBox[]>;

/** 按经纬度算出 GlobalBuildingAtlas 5°×5° GeoParquet 瓦片名（如 e120_n40_e125_n35.parquet）。 */
export function gbaTileName(origin: LngLat): string {
  const [lng, lat] = origin;
  const w = Math.floor(lng / 5) * 5;
  const e = w + 5;
  const s = Math.floor(lat / 5) * 5;
  const n = s + 5;
  const fmtLon = (v: number) => `${v >= 0 ? "e" : "w"}${String(Math.abs(v)).padStart(3, "0")}`;
  const fmtLat = (v: number) => `${v >= 0 ? "n" : "s"}${String(Math.abs(v)).padStart(2, "0")}`;
  return `${fmtLon(w)}_${fmtLat(n)}_${fmtLon(e)}_${fmtLat(s)}.parquet`;
}

function resolvePythonBin(): string {
  const candidates = [
    process.env.REINLAB_PYTHON,
    "/Users/guangjieyu/miniconda3/bin/python3",
    "/opt/homebrew/bin/python3",
    "python3",
  ].filter((x): x is string => Boolean(x));
  for (const c of candidates) {
    if (c === "python3" || existsSync(c)) return c;
  }
  return "python3";
}

const PY_RANGE_QUERY = `
import concurrent.futures, io, json, struct, sys, urllib.request
import pyarrow.parquet as pq

url = sys.argv[1]
minx, miny, maxx, maxy = map(float, sys.argv[2:6])

def http_get(u, start, end):
    for attempt in range(3):
        try:
            req = urllib.request.Request(u, headers={"Range": f"bytes={start}-{end}", "User-Agent": "ReinLab/1.0"})
            with urllib.request.urlopen(req, timeout=25) as r:
                return r.read()
        except Exception:
            if attempt == 2:
                raise

def parse_wkb_ring(wkb):
    if not wkb or len(wkb) < 9:
        return None
    try:
        bo = "<" if wkb[0] == 1 else ">"
        gtype = struct.unpack_from(bo + "I", wkb, 1)[0] & 0xFFFF
        off = 5
        if gtype == 6:
            npoly = struct.unpack_from(bo + "I", wkb, off)[0]
            off += 4
            if npoly < 1:
                return None
            bo = "<" if wkb[off] == 1 else ">"
            gtype = struct.unpack_from(bo + "I", wkb, off + 1)[0] & 0xFFFF
            off += 5
        if gtype != 3:
            return None
        nrings = struct.unpack_from(bo + "I", wkb, off)[0]
        off += 4
        if nrings < 1:
            return None
        npts = struct.unpack_from(bo + "I", wkb, off)[0]
        off += 4
        if npts < 4 or npts > 256 or off + npts * 16 > len(wkb):
            return None
        pts = []
        for _ in range(npts):
            x, y = struct.unpack_from(bo + "dd", wkb, off)
            off += 16
            pts.append([round(x, 6), round(y, 6)])
        return pts
    except Exception:
        return None

class CoalescedHttpFile(io.RawIOBase):
    def __init__(self, u):
        self.url = u
        req = urllib.request.Request(u, method="HEAD", headers={"User-Agent": "ReinLab/1.0"})
        with urllib.request.urlopen(req, timeout=12) as r:
            self.size = int(r.headers["Content-Length"])
        self.pos = 0
        self.spans = []
    def prefetch(self, ranges):
        if not ranges:
            return
        ranges = sorted(ranges)
        merged = [list(ranges[0])]
        for s, e in ranges[1:]:
            if s <= merged[-1][1] + 256 * 1024:
                merged[-1][1] = max(merged[-1][1], e)
            else:
                merged.append([s, e])
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
            futs = [(s, ex.submit(http_get, self.url, s, e)) for s, e in merged]
            for s, f in futs:
                data = f.result()
                self.spans.append((s, s + len(data) - 1, data))
    def readable(self): return True
    def seekable(self): return True
    def tell(self): return self.pos
    def seek(self, offset, whence=io.SEEK_SET):
        if whence == io.SEEK_SET: self.pos = offset
        elif whence == io.SEEK_CUR: self.pos += offset
        elif whence == io.SEEK_END: self.pos = self.size + offset
        return self.pos
    def read(self, n=-1):
        if n == 0 or self.pos >= self.size: return b""
        end = self.size - 1 if n < 0 else min(self.size - 1, self.pos + n - 1)
        for s, e, buf in self.spans:
            if s <= self.pos and end <= e:
                out = buf[self.pos - s : end - s + 1]
                self.pos += len(out)
                return out
        data = http_get(self.url, self.pos, end)
        self.spans.append((self.pos, self.pos + len(data) - 1, data))
        self.pos += len(data)
        return data
    def readinto(self, b):
        data = self.read(len(b))
        b[:len(data)] = data
        return len(data)

hf = CoalescedHttpFile(url)
hf.prefetch([(max(0, hf.size - 384 * 1024), hf.size - 1)])
pf = pq.ParquetFile(hf)
matched = []
for i in range(pf.num_row_groups):
    rg = pf.metadata.row_group(i)
    st = {}
    for c in range(rg.num_columns):
        col = rg.column(c)
        if col.path_in_schema in ("bbox.xmin", "bbox.xmax", "bbox.ymin", "bbox.ymax") and col.statistics:
            st[col.path_in_schema] = (col.statistics.min, col.statistics.max)
    if len(st) == 4:
        if st["bbox.xmax"][1] >= minx and st["bbox.xmin"][0] <= maxx and st["bbox.ymax"][1] >= miny and st["bbox.ymin"][0] <= maxy:
            matched.append(i)

out = []
if matched:
    want_paths = {"id", "height", "var", "geometry", "bbox.xmin", "bbox.ymin", "bbox.xmax", "bbox.ymax"}
    ranges = []
    for i in matched[:6]:
        rg = pf.metadata.row_group(i)
        for c in range(rg.num_columns):
            col = rg.column(c)
            if col.path_in_schema in want_paths:
                off = min(x for x in [col.data_page_offset, col.dictionary_page_offset] if x is not None and x > 0)
                ranges.append((off, off + col.total_compressed_size - 1))
    hf.prefetch(ranges)
    cols = [c for c in ["id", "height", "bbox", "var", "geometry"] if c in pf.schema_arrow.names]
    tbl = pf.read_row_groups(matched[:6], columns=cols)
    ids = tbl["id"].to_pylist() if "id" in cols else [None] * tbl.num_rows
    hs = tbl["height"].to_pylist()
    bs = tbl["bbox"].to_pylist()
    vs = tbl["var"].to_pylist() if "var" in cols else [None] * tbl.num_rows
    gs = tbl["geometry"].to_pylist() if "geometry" in cols else [None] * tbl.num_rows
    for gid, h, b, v, g in zip(ids, hs, bs, vs, gs):
        if h is None or b is None or h <= 0 or h > 1500:
            continue
        if b["xmax"] >= minx and b["xmin"] <= maxx and b["ymax"] >= miny and b["ymin"] <= maxy:
            ring = parse_wkb_ring(g) if g is not None else None
            out.append([
                round(float(b["xmin"]), 6),
                round(float(b["ymin"]), 6),
                round(float(b["xmax"]), 6),
                round(float(b["ymax"]), 6),
                round(float(h), 2),
                round(float(v), 2) if v is not None else None,
                str(gid) if gid is not None else "",
                ring,
            ])
            if len(out) >= 3000:
                break
print(json.dumps(out))
`;

/** 拉取机位半径内 GlobalBuildingAtlas LoD1 的楼高与多边形轮廓（失败静默退回空数组，不影响 OSM 主链路）。 */
export async function fetchGbaHeights(origin: LngLat, radiusM: number): Promise<GbaBox[]> {
  const [lng, lat] = origin;
  const dLat = radiusM / METERS_PER_DEGREE;
  const dLng = radiusM / (METERS_PER_DEGREE * Math.max(0.1, Math.cos((lat * Math.PI) / 180)));
  const url = `${GBA_BASE}/${gbaTileName(origin)}`;
  try {
    const { stdout } = await execFileAsync(
      resolvePythonBin(),
      [
        "-c",
        PY_RANGE_QUERY,
        url,
        String(lng - dLng),
        String(lat - dLat),
        String(lng + dLng),
        String(lat + dLat),
      ],
      { timeout: 65_000, maxBuffer: 24 * 1024 * 1024 },
    );
    const rows = JSON.parse(stdout.trim() || "[]") as [
      number,
      number,
      number,
      number,
      number,
      number | null,
      string?,
      [number, number][] | null?,
    ][];
    return rows
      .filter((r) => Array.isArray(r) && r.length >= 5 && Number.isFinite(r[4]) && r[4] > 0)
      .map((r) => ({
        minLng: r[0],
        minLat: r[1],
        maxLng: r[2],
        maxLat: r[3],
        heightM: r[4],
        variance: typeof r[5] === "number" && Number.isFinite(r[5]) && r[5] >= 0 ? r[5] : null,
        ...(r[6] ? { id: String(r[6]) } : {}),
        ...(Array.isArray(r[7]) && r[7].length >= 4 ? { ring: r[7] } : {}),
      }));
  } catch {
    return [];
  }
}

function polygonArea(ring: [number, number][]): number {
  let sum = 0;
  for (let i = 0; i < ring.length - 1; i += 1) {
    sum += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
  }
  return Math.abs(sum) / 2;
}

/**
 * 把 GlobalBuildingAtlas LoD1 融合进 OSM 建筑场景：
 * 1) 优先为 OSM 已有但楼高未知的楼栋补全卫星反演高度（不覆盖 OSM 原有实测标签）；
 * 2) 对 OSM 漏画的真实楼栋（与任何已有 OSM 轮廓无显著重叠），直接补进 GBA LoD1 多边形轮廓与楼高。
 */
export function enrichBuildingsWithGba(
  buildings: Building[],
  origin: LngLat,
  gbaItems: GbaBox[],
  options: { addMissingFootprints?: boolean; maxBuildings?: number } = {},
): { buildings: Building[]; filled: number; added: number; remainingUnknown: number } {
  const addMissing = options.addMissingFootprints !== false;
  const maxBuildings = options.maxBuildings ?? 3000;
  if (!gbaItems.length) {
    return {
      buildings,
      filled: 0,
      added: 0,
      remainingUnknown: buildings.filter((b) => b.heightM === null).length,
    };
  }
  const [lng0, lat0] = origin;
  const mPerDegLat = METERS_PER_DEGREE;
  const mPerDegLng = METERS_PER_DEGREE * Math.cos((lat0 * Math.PI) / 180);

  const toLocal = (lng: number, lat: number): [number, number] => [
    Math.round((lng - lng0) * mPerDegLng * 100) / 100,
    Math.round((lat - lat0) * mPerDegLat * 100) / 100,
  ];

  const localGba = gbaItems.map((g, idx) => {
    const x1 = (g.minLng - lng0) * mPerDegLng;
    const x2 = (g.maxLng - lng0) * mPerDegLng;
    const y1 = (g.minLat - lat0) * mPerDegLat;
    const y2 = (g.maxLat - lat0) * mPerDegLat;
    return {
      idx,
      id: g.id || `b${idx}`,
      x1: Math.min(x1, x2),
      x2: Math.max(x1, x2),
      y1: Math.min(y1, y2),
      y2: Math.max(y1, y2),
      cx: (x1 + x2) / 2,
      cy: (y1 + y2) / 2,
      heightM: g.heightM,
      variance: g.variance,
      ring: g.ring,
      area: Math.max(1, Math.abs(x2 - x1) * Math.abs(y2 - y1)),
    };
  });

  // 记录已有 OSM 建筑的包围盒，方便两件事：匹配补高 + 去重判断哪些 GBA 楼是 OSM 漏画的。
  const osmBoxes: { x1: number; x2: number; y1: number; y2: number; cx: number; cy: number }[] = [];
  for (const b of buildings) {
    let bx1 = Infinity,
      bx2 = -Infinity,
      by1 = Infinity,
      by2 = -Infinity;
    for (const [x, y] of b.footprint) {
      if (x < bx1) bx1 = x;
      if (x > bx2) bx2 = x;
      if (y < by1) by1 = y;
      if (y > by2) by2 = y;
    }
    osmBoxes.push({ x1: bx1, x2: bx2, y1: by1, y2: by2, cx: (bx1 + bx2) / 2, cy: (by1 + by2) / 2 });
  }

  let filled = 0;
  const matchedGbaIdx = new Set<number>();
  const enriched = buildings.map((b, bi) => {
    const box = osmBoxes[bi];
    // 先标记所有与这栋 OSM 楼显著重叠的 GBA 轮廓（即使这栋 OSM 楼本身已有高度，也不重复立两遍）
    let bestOverlap = 0;
    let bestOverlapItem: (typeof localGba)[number] | null = null;
    let bestDist = 28;
    let bestNearItem: (typeof localGba)[number] | null = null;

    for (const g of localGba) {
      if (Math.abs(g.cx - box.cx) > 160 || Math.abs(g.cy - box.cy) > 160) continue;
      const ox = Math.min(box.x2, g.x2) - Math.max(box.x1, g.x1);
      const oy = Math.min(box.y2, g.y2) - Math.max(box.y1, g.y1);
      if (ox > 0 && oy > 0) {
        const area = ox * oy;
        if (area / g.area >= 0.25) matchedGbaIdx.add(g.idx);
        if (area > bestOverlap) {
          bestOverlap = area;
          bestOverlapItem = g;
        }
      }
      const d = Math.hypot(g.cx - box.cx, g.cy - box.cy);
      if (d < bestDist) {
        bestDist = d;
        bestNearItem = g;
      }
    }

    if (b.heightM !== null) return b;
    const match = bestOverlapItem ?? bestNearItem;
    if (!match) return b;
    matchedGbaIdx.add(match.idx);
    filled += 1;
    const heightM = Math.round(match.heightM * 10) / 10;
    const sigma =
      match.variance !== null && match.variance > 0
        ? `（估算误差 ±${Math.sqrt(match.variance).toFixed(1)} m）`
        : "";
    return {
      ...b,
      heightM,
      heightSource: "gba" as const,
      basis: `GlobalBuildingAtlas LoD1 卫星反演 ${heightM} m${sigma}`,
    };
  });

  // 把 OSM 漏画的 GBA LoD1 楼栋（带真实多边形轮廓）补进场景！
  let added = 0;
  const extra: Building[] = [];
  if (addMissing) {
    const existingIds = new Set(enriched.map((b) => b.id));
    for (const g of localGba) {
      if (matchedGbaIdx.has(g.idx)) continue;
      if (!g.ring || g.ring.length < 4) continue;
      const footprint = g.ring.map(([lng, lat]) => toLocal(lng, lat));
      const first = footprint[0];
      const last = footprint[footprint.length - 1];
      if (first[0] !== last[0] || first[1] !== last[1]) footprint.push([first[0], first[1]]);
      if (polygonArea(footprint) < 6) continue;
      const id = `gba/${g.id}`;
      if (existingIds.has(id)) continue;
      existingIds.add(id);
      const heightM = Math.round(g.heightM * 10) / 10;
      const sigma =
        g.variance !== null && g.variance > 0
          ? `（估算误差 ±${Math.sqrt(g.variance).toFixed(1)} m）`
          : "";
      extra.push({
        id,
        osm: id,
        footprint,
        baseM: 0,
        heightM,
        minHeightM: 0,
        heightSource: "gba",
        basis: `GlobalBuildingAtlas LoD1 补全轮廓与楼高 ${heightM} m${sigma}`,
      });
      added += 1;
      if (enriched.length + extra.length >= maxBuildings) break;
    }
  }

  const combined = extra.length ? [...enriched, ...extra] : enriched;
  return {
    buildings: combined,
    filled,
    added,
    remainingUnknown: combined.filter((b) => b.heightM === null).length,
  };
}
