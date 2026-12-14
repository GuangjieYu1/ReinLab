/**
 * GlobalBuildingAtlas LoD1（慕尼黑工大 TUM / Source Cooperative）卫星反演楼高补全。
 *
 * 实测背景：Overture Maps 公开建筑在中国 99%+ 只有二维轮廓（依赖 OSM 标签），
 * 而 GlobalBuildingAtlas LoD1 覆盖中国大陆 3 m 级卫星反演楼高（大连东港实测命中率 100%）。
 * 本模块按 5°×5° 瓦片命名通过 HTTP Range Row-Group Pushdown 只读命中的 1–3 个分区
 * （约 1.5 MB / 145 MB），仅用于补全 OSM 中 `heightSource === "unknown"` 的楼栋，
 * 并诚实标为 `heightSource: "gba"`，绝不覆盖 OSM 原有实测标签。
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import type { Building, LngLat } from "@reinlab/contracts";

const execFileAsync = promisify(execFile);

const GBA_BASE = "https://data.source.coop/tge-labs/globalbuildingatlas-lod1";
const METERS_PER_DEGREE = 111_320;

export type GbaBox = {
  minLng: number;
  minLat: number;
  maxLng: number;
  maxLat: number;
  heightM: number;
  variance: number | null;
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
import concurrent.futures, io, json, sys, urllib.request
import pyarrow.parquet as pq

url = sys.argv[1]
minx, miny, maxx, maxy = map(float, sys.argv[2:6])

def http_get(u, start, end):
    for attempt in range(3):
        try:
            req = urllib.request.Request(u, headers={"Range": f"bytes={start}-{end}", "User-Agent": "ReinLab/1.0"})
            with urllib.request.urlopen(req, timeout=20) as r:
                return r.read()
        except Exception:
            if attempt == 2:
                raise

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
    want_paths = {"height", "var", "bbox.xmin", "bbox.ymin", "bbox.xmax", "bbox.ymax"}
    ranges = []
    for i in matched[:4]:
        rg = pf.metadata.row_group(i)
        for c in range(rg.num_columns):
            col = rg.column(c)
            if col.path_in_schema in want_paths:
                off = min(x for x in [col.data_page_offset, col.dictionary_page_offset] if x is not None and x > 0)
                ranges.append((off, off + col.total_compressed_size - 1))
    hf.prefetch(ranges)
    cols = ["height", "bbox"]
    if "var" in pf.schema_arrow.names:
        cols.append("var")
    tbl = pf.read_row_groups(matched[:4], columns=cols)
    hs = tbl["height"].to_pylist()
    bs = tbl["bbox"].to_pylist()
    vs = tbl["var"].to_pylist() if "var" in cols else [None] * len(hs)
    for h, b, v in zip(hs, bs, vs):
        if h is None or b is None or h <= 0 or h > 1500:
            continue
        if b["xmax"] >= minx and b["xmin"] <= maxx and b["ymax"] >= miny and b["ymin"] <= maxy:
            out.append([
                round(float(b["xmin"]), 6),
                round(float(b["ymin"]), 6),
                round(float(b["xmax"]), 6),
                round(float(b["ymax"]), 6),
                round(float(h), 2),
                round(float(v), 2) if v is not None else None,
            ])
            if len(out) >= 4000:
                break
print(json.dumps(out))
`;

/** 拉取机位半径内 GlobalBuildingAtlas LoD1 的楼高包围盒（失败静默退回空数组，不影响 OSM 主链路）。 */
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
      { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 },
    );
    const rows = JSON.parse(stdout.trim() || "[]") as [
      number,
      number,
      number,
      number,
      number,
      number | null,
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
      }));
  } catch {
    return [];
  }
}

/** 把 OSM 中高度未知的楼栋按包围盒重叠 / 近邻质心（≤28m）匹配 GlobalBuildingAtlas LoD1 高度。 */
export function enrichBuildingsWithGba(
  buildings: Building[],
  origin: LngLat,
  gbaItems: GbaBox[],
): { buildings: Building[]; filled: number; remainingUnknown: number } {
  if (!gbaItems.length || !buildings.length) {
    return {
      buildings,
      filled: 0,
      remainingUnknown: buildings.filter((b) => b.heightM === null).length,
    };
  }
  const [lng0, lat0] = origin;
  const mPerDegLat = METERS_PER_DEGREE;
  const mPerDegLng = METERS_PER_DEGREE * Math.cos((lat0 * Math.PI) / 180);
  // 预转换 GBA 包围盒到同一套局部米制坐标，匹配极快
  const localGba = gbaItems.map((g) => {
    const x1 = (g.minLng - lng0) * mPerDegLng;
    const x2 = (g.maxLng - lng0) * mPerDegLng;
    const y1 = (g.minLat - lat0) * mPerDegLat;
    const y2 = (g.maxLat - lat0) * mPerDegLat;
    return {
      x1: Math.min(x1, x2),
      x2: Math.max(x1, x2),
      y1: Math.min(y1, y2),
      y2: Math.max(y1, y2),
      cx: (x1 + x2) / 2,
      cy: (y1 + y2) / 2,
      heightM: g.heightM,
      variance: g.variance,
    };
  });

  let filled = 0;
  const enriched = buildings.map((b) => {
    if (b.heightM !== null) return b;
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
    const bcx = (bx1 + bx2) / 2;
    const bcy = (by1 + by2) / 2;

    let bestOverlap = 0;
    let bestOverlapItem: (typeof localGba)[number] | null = null;
    let bestDist = 28; // 最大质心回退距离 28 m
    let bestNearItem: (typeof localGba)[number] | null = null;

    for (const g of localGba) {
      if (Math.abs(g.cx - bcx) > 120 || Math.abs(g.cy - bcy) > 120) continue;
      const ox = Math.min(bx2, g.x2) - Math.max(bx1, g.x1);
      const oy = Math.min(by2, g.y2) - Math.max(by1, g.y1);
      if (ox > 0 && oy > 0) {
        const area = ox * oy;
        if (area > bestOverlap) {
          bestOverlap = area;
          bestOverlapItem = g;
        }
      }
      const d = Math.hypot(g.cx - bcx, g.cy - bcy);
      if (d < bestDist) {
        bestDist = d;
        bestNearItem = g;
      }
    }

    const match = bestOverlapItem ?? bestNearItem;
    if (!match) return b;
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

  return {
    buildings: enriched,
    filled,
    remainingUnknown: enriched.filter((b) => b.heightM === null).length,
  };
}
