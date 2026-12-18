/**
 * 地点搜索与步行路线（06 §2.1、§4、07 契约第 2、3 节）。
 *
 * 国内用高德（GCJ-02，进出边界转换），海外用 openrouteservice（WGS84）。
 * 凭据只在宿主的配置里读，**不发给浏览器**；没有配置就明确说缺哪项，
 * 不换成别的来源、也不把直线距离当步行路线。
 */
import type { Conflict, LngLat, RouteLeg, Source, Stop } from "@reinlab/contracts";
import { ApiFailure } from "../api/errors";
import { chinaTimezone, gcj02ToWgs84, likelyMainlandChina, wgs84ToGcj02 } from "./geo";

export type GeoProviderKind = "amap" | "ors";

export type GeoTransport = (url: string, init?: { method?: string; body?: string }) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<any>;
}>;

export type GeoProviders = {
  amapKey: string | null;
  orsKey: string | null;
  /** openrouteservice 的自建/官方地址，默认官方。 */
  orsBaseUrl?: string;
  transport?: GeoTransport;
};

let current: GeoProviders = { amapKey: null, orsKey: null };
const AMAP_BASE = "https://restapi.amap.com";
const ORS_BASE_DEFAULT = "https://api.openrouteservice.org";

export function configureGeoProviders(providers: GeoProviders) {
  current = providers;
}

export async function searchAmapSpotPhotos(input: {
  q: string;
  near?: LngLat | null;
  limit?: number;
}): Promise<{
  imageUrl: string;
  pageUrl: string;
  title: string;
  platform: string;
  provider?: GeoProviderKind;
  poiId?: string | null;
  rawAt?: LngLat;
  rawCrs?: "GCJ-02" | "WGS84";
  queriedAt?: string;
}[]> {
  if (!current.amapKey) return [];
  const limit = Math.min(Math.max(input.limit ?? 3, 1), 6);
  const hits = await searchPlaces({ q: input.q, near: input.near, provider: "amap", limit: 5 }).catch(() => []);
  const out: {
    imageUrl: string;
    pageUrl: string;
    title: string;
    platform: string;
    provider?: GeoProviderKind;
    poiId?: string | null;
    rawAt?: LngLat;
    rawCrs?: "GCJ-02" | "WGS84";
    queriedAt?: string;
  }[] = [];
  const seen = new Set<string>();
  for (const hit of hits) {
    for (const p of hit.photos ?? []) {
      if (seen.has(p.url)) continue;
      seen.add(p.url);
      out.push({
        imageUrl: p.url,
        pageUrl: `https://ditu.amap.com/search?query=${encodeURIComponent(hit.name)}`,
        title: p.title ? `${hit.name} · ${p.title}` : hit.name,
        platform: "高德地图实景",
        provider: "amap",
        poiId: hit.poiId ?? null,
        ...(hit.rawAt ? { rawAt: hit.rawAt } : {}),
        rawCrs: hit.rawCrs ?? "GCJ-02",
        queriedAt: hit.queriedAt ?? new Date().toISOString(),
      });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

export function geoProviderStatus() {
  return { amap: Boolean(current.amapKey), ors: Boolean(current.orsKey) };
}

const transportOf = (): GeoTransport =>
  current.transport ?? ((url, init) => fetch(url, { ...(init ?? {}), signal: AbortSignal.timeout(12_000) }) as any);

const orsBase = () => (current.orsBaseUrl ?? ORS_BASE_DEFAULT).replace(/\/+$/, "");

/** 选哪个来源：显式指定 > 目的地时区 > 坐标粗判断。 */
export function providerFor(options: { provider?: string; timezone?: string | null; near?: LngLat | null }): GeoProviderKind {
  if (options.provider === "amap" || options.provider === "ors") return options.provider;
  if (chinaTimezone(options.timezone)) return "amap";
  if (options.near && likelyMainlandChina(options.near)) return "amap";
  return "ors";
}

const amapSource = (): Source => ({ name: "高德", url: "https://lbs.amap.com/", fetchedAt: new Date().toISOString() });
const orsSource = (): Source => ({ name: "openrouteservice", url: "https://openrouteservice.org/", fetchedAt: new Date().toISOString() });

const amapPoint = (value: unknown): LngLat | null => {
  if (typeof value !== "string") return null;
  const [lng, lat] = value.split(",").map(Number);
  return Number.isFinite(lng) && Number.isFinite(lat) ? [lng, lat] : null;
};

export type PlacePhoto = { url: string; title?: string };
export type PlaceHit = {
  name: string;
  address?: string;
  at: LngLat;
  source: Source;
  photos?: PlacePhoto[];
  /** 数据来源与原始坐标信息（供感知层统一回执；业务层 at 仍是 WGS84）。 */
  provider?: GeoProviderKind;
  poiId?: string | null;
  rawAt?: LngLat;
  rawCrs?: "GCJ-02" | "WGS84";
  queriedAt?: string;
};

/** 查地点。缺配置时抛 PLACES_NOT_CONFIGURED，页面照实显示「没配置」。 */
export async function searchPlaces(input: {
  q: string;
  near?: LngLat | null;
  provider?: string;
  timezone?: string | null;
  limit?: number;
}): Promise<PlaceHit[]> {
  const q = input.q.trim();
  if (!q) return [];
  // 没有任何地点上下文时别猜来源：国内还是海外取决于目的地/地图中心。
  // 否则一句「雷峰塔」会被说成"海外不做"，等于答错题。
  if (!input.provider && !input.near && !input.timezone)
    throw new ApiFailure(
      "PLACES_NEED_LOCATION",
      409,
      "先确定拍摄地点或地图中心，才知道用国内还是海外的地点来源。",
    );
  const kind = providerFor(input);
  const limit = Math.min(Math.max(input.limit ?? 8, 1), 20);
  const queriedAt = new Date().toISOString();

  if (kind === "amap") {
    if (!current.amapKey)
      throw new ApiFailure(
        "PLACES_NOT_CONFIGURED",
        503,
        "国内地点搜索要配高德 Web 服务 key（AMAP_KEY），现在没有配。",
        // 页面据此显示「没配置」而不是报错弹窗；助手据此照实转述。
        { provider: "amap", missing: ["AMAP_KEY"] },
      );
    const params = new URLSearchParams({
      key: current.amapKey,
      keywords: q,
      offset: String(limit),
      page: "1",
      extensions: "all",
    });
    if (input.near) {
      const [lng, lat] = wgs84ToGcj02(input.near);
      params.set("location", `${lng},${lat}`);
    }
    const response = await transportOf()(`${AMAP_BASE}/v3/place/text?${params.toString()}`);
    if (!response.ok) throw new ApiFailure("PLACES_UPSTREAM", 503, `高德返回 ${response.status}，没查到地点。`);
    const body = await response.json();
    if (String(body?.status ?? "1") !== "1")
      throw new ApiFailure("PLACES_UPSTREAM", 503, `高德说：${String(body?.info ?? "查询失败").slice(0, 80)}`);
    const pois = Array.isArray(body?.pois) ? body.pois : [];
    return pois.flatMap((poi: any) => {
      const gcj = amapPoint(poi?.location);
      if (!gcj) return [];
      const photos: PlacePhoto[] = Array.isArray(poi?.photos)
        ? poi.photos
            .map((p: any) => {
              const url = typeof p?.url === "string" ? p.url.trim() : "";
              if (!/^https?:\/\//i.test(url)) return null;
              const title = typeof p?.title === "string" && p.title.trim() ? p.title.trim().slice(0, 100) : undefined;
              return { url, ...(title ? { title } : {}) };
            })
            .filter((x: PlacePhoto | null): x is PlacePhoto => !!x)
            .slice(0, 6)
        : [];
      return [
        {
          name: String(poi?.name ?? "未命名地点").slice(0, 120),
          ...(poi?.address ? { address: String(poi.address).slice(0, 200) } : {}),
          // 高德给的是 GCJ-02：进业务层立刻转回 WGS84，之后不再重复偏移。
          at: gcj02ToWgs84(gcj),
          source: amapSource(),
          provider: "amap",
          poiId: poi?.id != null && String(poi.id).trim() ? String(poi.id).trim() : null,
          rawAt: gcj,
          rawCrs: "GCJ-02",
          queriedAt,
          ...(photos.length ? { photos } : {}),
        },
      ];
    });
  }

  if (!current.orsKey)
    throw new ApiFailure(
      "PLACES_NOT_CONFIGURED",
      503,
      // 用户 2026-10-31 定：openrouteservice 在本机不可达，海外地点/路线 v1 不做。
      "海外地点/路线第一版不做（openrouteservice 在本机连不上）；国内用高德。",
      { provider: "ors", missing: ["ORS_KEY"], outOfScope: true },
    );
  const params = new URLSearchParams({ api_key: current.orsKey, text: q, size: String(limit) });
  if (input.near) params.set("focus.point.lat", String(input.near[1])), params.set("focus.point.lon", String(input.near[0]));
  const response = await transportOf()(`${orsBase()}/geocode/search?${params.toString()}`);
  if (!response.ok) throw new ApiFailure("PLACES_UPSTREAM", 503, `openrouteservice 返回 ${response.status}，没查到地点。`);
  const body = await response.json();
  const features = Array.isArray(body?.features) ? body.features : [];
  return features.flatMap((feature: any) => {
    const coordinates = feature?.geometry?.coordinates;
    if (!Array.isArray(coordinates) || coordinates.length < 2) return [];
    const properties = feature?.properties ?? {};
    return [
      {
        name: String(properties.name ?? properties.label ?? "未命名地点").slice(0, 120),
        ...(properties.label ? { address: String(properties.label).slice(0, 200) } : {}),
        at: [Number(coordinates[0]), Number(coordinates[1])] as LngLat,
        source: orsSource(),
        provider: "ors",
        poiId:
          properties.osm_id != null
            ? String(properties.osm_id)
            : feature?.id != null
              ? String(feature.id)
              : null,
        rawAt: [Number(coordinates[0]), Number(coordinates[1])] as LngLat,
        rawCrs: "WGS84",
        queriedAt,
      },
    ];
  });
}

const AMAP_LEG = (polyline: string): LngLat[] =>
  polyline
    .split(";")
    .map((pair) => amapPoint(pair))
    .filter((point): point is LngLat => point !== null)
    .map((point) => gcj02ToWgs84(point));

const orsLeg = (coordinates: unknown): LngLat[] =>
  Array.isArray(coordinates)
    ? coordinates.flatMap((pair: any) =>
        Array.isArray(pair) && pair.length >= 2 && Number.isFinite(pair[0]) && Number.isFinite(pair[1])
          ? [[Number(pair[0]), Number(pair[1])] as LngLat]
          : [],
      )
    : [];

export type WalkResult =
  | {
      state: "ok";
      mode?: "walking" | "driving" | "transit";
      geometry: LngLat[];
      distanceM: number;
      durationS: number;
      taxiCostCny?: number | null;
      source: Source;
    }
  | { state: "unavailable"; reason: string; source: Source };

/** 高德驾车/打车路线：支持一次传最多 16 个途经点（waypoints），适合多机位串联估时。 */
export async function drivingRoute(input: {
  from: LngLat;
  to: LngLat;
  waypoints?: LngLat[];
  provider?: string;
  timezone?: string | null;
}): Promise<WalkResult> {
  const kind = providerFor({ provider: input.provider, timezone: input.timezone, near: input.from });
  if (kind !== "amap") {
    return {
      state: "unavailable",
      reason: "海外驾车路线第一版不做；国内走高德。",
      source: { name: "高德（仅国内）" },
    };
  }
  if (!current.amapKey) {
    return {
      state: "unavailable",
      reason: "没配高德 Web 服务 key（AMAP_KEY），驾车路线没取。",
      source: { name: "高德（未配置）" },
    };
  }
  const origin = wgs84ToGcj02(input.from);
  const destination = wgs84ToGcj02(input.to);
  const params = new URLSearchParams({
    key: current.amapKey,
    origin: `${origin[0].toFixed(6)},${origin[1].toFixed(6)}`,
    destination: `${destination[0].toFixed(6)},${destination[1].toFixed(6)}`,
    extensions: "base",
  });
  const wps = (input.waypoints ?? []).slice(0, 16);
  if (wps.length > 0) {
    params.set(
      "waypoints",
      wps
        .map((pt) => {
          const g = wgs84ToGcj02(pt);
          return `${g[0].toFixed(6)},${g[1].toFixed(6)}`;
        })
        .join(";"),
    );
  }
  try {
    const response = await transportOf()(`${AMAP_BASE}/v3/direction/driving?${params.toString()}`);
    const body = await response.json().catch(() => ({}));
    const path = body?.route?.paths?.[0];
    if (!response.ok || String(body?.status ?? "") !== "1" || !path) {
      return {
        state: "unavailable",
        reason: `高德没给出驾车路线（${String(body?.info ?? body?.errmsg ?? response.status).slice(0, 60)}）。`,
        source: { name: "高德（驾车）" },
      };
    }
    const steps = Array.isArray(path.steps) ? path.steps : [];
    const geometry = steps.flatMap((step: any) => AMAP_LEG(String(step?.polyline ?? "")));
    const taxiRaw = Number(body?.route?.taxi_cost);
    return {
      state: "ok",
      mode: "driving",
      geometry: geometry.length >= 2 ? geometry : [input.from, ...wps, input.to],
      distanceM: Math.round(Number(path.distance ?? 0)),
      durationS: Math.round(Number(path.duration ?? 0)),
      taxiCostCny: Number.isFinite(taxiRaw) && taxiRaw > 0 ? Math.round(taxiRaw) : null,
      source: { ...amapSource(), name: "高德（驾车/打车）" },
    };
  } catch (error) {
    return {
      state: "unavailable",
      reason: `高德驾车路线请求失败：${String((error as Error)?.message ?? error).slice(0, 80)}`,
      source: { name: "高德（驾车）" },
    };
  }
}

/** 高德公交/地铁综合路线（需要城市名；未传时尝试按起点逆地理自动识别城市）。 */
export async function transitRoute(input: {
  from: LngLat;
  to: LngLat;
  city?: string;
  timezone?: string | null;
}): Promise<WalkResult> {
  if (!current.amapKey) {
    return {
      state: "unavailable",
      reason: "没配高德 Web 服务 key（AMAP_KEY），公交路线没取。",
      source: { name: "高德（未配置）" },
    };
  }
  const origin = wgs84ToGcj02(input.from);
  const destination = wgs84ToGcj02(input.to);
  let city = (input.city ?? "").trim();
  if (!city) {
    try {
      const rp = new URLSearchParams({
        key: current.amapKey,
        location: `${origin[0].toFixed(6)},${origin[1].toFixed(6)}`,
      });
      const rr = await transportOf()(`${AMAP_BASE}/v3/geocode/regeo?${rp.toString()}`);
      const rb = await rr.json().catch(() => ({}));
      const ac = rb?.regeocode?.addressComponent;
      city = (typeof ac?.city === "string" && ac.city) || (typeof ac?.province === "string" ? ac.province : "");
    } catch {
      city = "";
    }
  }
  if (!city) {
    return {
      state: "unavailable",
      reason: "没识别出城市名，暂时无法查高德公交/地铁；可传 city 或改用打车/驾车模式。",
      source: { name: "高德（公交）" },
    };
  }
  const params = new URLSearchParams({
    key: current.amapKey,
    origin: `${origin[0].toFixed(6)},${origin[1].toFixed(6)}`,
    destination: `${destination[0].toFixed(6)},${destination[1].toFixed(6)}`,
    city,
  });
  try {
    const response = await transportOf()(`${AMAP_BASE}/v3/direction/transit/integrated?${params.toString()}`);
    const body = await response.json().catch(() => ({}));
    const transit = body?.route?.transits?.[0];
    if (!response.ok || String(body?.status ?? "") !== "1" || !transit) {
      return {
        state: "unavailable",
        reason: `高德没给出公交路线（${String(body?.info ?? response.status).slice(0, 60)}）。`,
        source: { name: "高德（公交）" },
      };
    }
    return {
      state: "ok",
      mode: "transit",
      geometry: [input.from, input.to],
      distanceM: Math.round(Number(transit.distance ?? body?.route?.distance ?? 0)),
      durationS: Math.round(Number(transit.duration ?? 0)),
      source: { ...amapSource(), name: "高德（公交/地铁）" },
    };
  } catch (error) {
    return {
      state: "unavailable",
      reason: `高德公交路线请求失败：${String((error as Error)?.message ?? error).slice(0, 80)}`,
      source: { name: "高德（公交）" },
    };
  }
}

function downsampleLine(coords: LngLat[], maxPoints = 64): LngLat[] {
  if (coords.length <= maxPoints) return coords;
  const out: LngLat[] = [];
  const step = (coords.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints - 1; i += 1) out.push(coords[Math.round(i * step)]);
  out.push(coords[coords.length - 1]);
  return out;
}

export type MultiRouteLegSummary = {
  fromName: string;
  toName: string;
  mode: "walking" | "driving" | "transit" | "unavailable";
  distanceM: number | null;
  durationMin: number | null;
  taxiCostCny?: number | null;
  reason?: string;
};

/**
 * 多点串联路线估算：利用高德原生 waypoints（最多 16 个中途点）算出整条路线总距与总车程，
 * 同时返回每相邻两点的推荐转场方式与耗时，交给大模型自己做可行性判断与取舍。
 */
export async function multiStopRoute(input: {
  points: { name: string; at: LngLat }[];
  mode?: "auto" | "walking" | "driving" | "transit";
  city?: string;
  timezone?: string | null;
}): Promise<{
  mode: string;
  totalDistanceM: number;
  totalDurationMin: number;
  totalTaxiCostCny: number | null;
  amapWaypointsSummary?: { distanceM: number; durationMin: number; taxiCostCny: number | null } | null;
  legs: MultiRouteLegSummary[];
  legGeometries: (LngLat[] | null)[];
  source: Source;
}> {
  const mode = input.mode ?? "auto";
  const pts = input.points.slice(0, 18);
  const [first, ...rest] = pts;
  const last = rest[rest.length - 1];
  const mid = rest.slice(0, -1).map((p) => p.at);

  // 1) 当为 auto / driving 且 ≥3 点时，同时调一次高德原生多途经点 driving（单次请求覆盖最多 16 个中途点）
  const combinedDriving =
    (mode === "driving" || mode === "auto") && pts.length >= 2 && last
      ? await drivingRoute({ from: first.at, to: last.at, waypoints: mid, timezone: input.timezone })
      : null;

  // 2) 并行算每相邻两点明细（auto 模式下直线 ≤ 2 km 走步行，> 2 km 走打车/驾车）
  const legPairs = await Promise.all(
    pts.slice(0, -1).map(async (from, i): Promise<{ leg: MultiRouteLegSummary; geometry: LngLat[] | null }> => {
      const to = pts[i + 1];
      const straight = haversineM(from.at, to.at);
      const legMode =
        mode === "auto" ? (straight <= 2000 ? "walking" : "driving") : mode;
      const res =
        legMode === "walking"
          ? await walkingRoute({ from: from.at, to: to.at, timezone: input.timezone })
          : legMode === "transit"
            ? await transitRoute({ from: from.at, to: to.at, city: input.city, timezone: input.timezone })
            : await drivingRoute({ from: from.at, to: to.at, timezone: input.timezone });
      if (res.state === "ok") {
        return {
          leg: {
            fromName: from.name,
            toName: to.name,
            mode: res.mode ?? legMode,
            distanceM: res.distanceM,
            durationMin: Math.max(1, Math.round(res.durationS / 60)),
            ...(res.taxiCostCny ? { taxiCostCny: res.taxiCostCny } : {}),
          },
          geometry: res.geometry.length >= 2 ? downsampleLine(res.geometry, 64) : [from.at, to.at],
        };
      }
      return {
        leg: {
          fromName: from.name,
          toName: to.name,
          mode: "unavailable",
          distanceM: null,
          durationMin: null,
          reason: res.reason,
        },
        geometry: null,
      };
    }),
  );
  const legs = legPairs.map((p) => p.leg);
  const legGeometries = legPairs.map((p) => p.geometry);

  const totalDistanceM = legs.reduce((s, l) => s + (l.distanceM ?? 0), 0);
  const totalDurationMin = legs.reduce((s, l) => s + (l.durationMin ?? 0), 0);
  const taxiSum = legs.reduce((s, l) => s + (l.taxiCostCny ?? 0), 0);

  return {
    mode,
    totalDistanceM:
      mode === "driving" && combinedDriving?.state === "ok"
        ? combinedDriving.distanceM
        : totalDistanceM,
    totalDurationMin:
      mode === "driving" && combinedDriving?.state === "ok"
        ? Math.max(1, Math.round(combinedDriving.durationS / 60))
        : totalDurationMin,
    totalTaxiCostCny:
      combinedDriving?.state === "ok" && combinedDriving.taxiCostCny
        ? combinedDriving.taxiCostCny
        : taxiSum > 0
          ? taxiSum
          : null,
    amapWaypointsSummary:
      combinedDriving?.state === "ok"
        ? {
            distanceM: combinedDriving.distanceM,
            durationMin: Math.max(1, Math.round(combinedDriving.durationS / 60)),
            taxiCostCny: combinedDriving.taxiCostCny ?? null,
          }
        : null,
    legs,
    legGeometries,
    source: amapSource(),
  };
}

/** 两点之间的真实步行路线。取不到就如实说「未取得」，不拿直线顶替。 */
export async function walkingRoute(input: {
  from: LngLat;
  to: LngLat;
  provider?: string;
  timezone?: string | null;
}): Promise<WalkResult> {
  const kind = providerFor({ provider: input.provider, timezone: input.timezone, near: input.from });

  if (kind === "amap") {
    if (!current.amapKey)
      return {
        state: "unavailable",
        reason: "没配高德 Web 服务 key（AMAP_KEY），步行路线没取。",
        source: { name: "高德（未配置）" },
      };
    const origin = wgs84ToGcj02(input.from);
    const destination = wgs84ToGcj02(input.to);
    const params = new URLSearchParams({
      key: current.amapKey,
      origin: `${origin[0]},${origin[1]}`,
      destination: `${destination[0]},${destination[1]}`,
    });
    try {
      // 用 v3 步行导航：v4 接口对当前这类 Web 服务 key 返回 SERVICE_NOT_AVAILABLE（实测）。
      const response = await transportOf()(`${AMAP_BASE}/v3/direction/walking?${params.toString()}`);
      const body = await response.json().catch(() => ({}));
      const path = body?.route?.paths?.[0];
      if (!response.ok || String(body?.status ?? "") !== "1" || !path)
        return {
          state: "unavailable",
          reason: `高德没给出步行路线（${String(
            body?.info ?? body?.errmsg ?? body?.errcode ?? response.status,
          ).slice(0, 60)}）。`,
          source: { name: "高德" },
        };
      const steps = Array.isArray(path.steps) ? path.steps : [];
      const geometry = steps.flatMap((step: any) => AMAP_LEG(String(step?.polyline ?? "")));
      if (geometry.length < 2)
        return { state: "unavailable", reason: "高德返回的路线没有可用顶点。", source: { name: "高德" } };
      return {
        state: "ok",
        geometry,
        distanceM: Math.round(Number(path.distance ?? 0)),
        durationS: Math.round(Number(path.duration ?? 0)),
        source: amapSource(),
      };
    } catch (error) {
      return {
        state: "unavailable",
        reason: `高德路线请求失败：${String((error as Error)?.message ?? error).slice(0, 80)}`,
        source: { name: "高德" },
      };
    }
  }

  if (!current.orsKey)
    return {
      state: "unavailable",
      // 海外路线 v1 不做（用户 2026-10-31 定）：本机连不上 openrouteservice。
      reason: "海外步行路线第一版不做（openrouteservice 在本机连不上）；国内用高德。",
      source: { name: "openrouteservice（v1 不做）" },
    };
  try {
    const response = await transportOf()(
      `${orsBase()}/v2/directions/foot-walking/geojson?api_key=${encodeURIComponent(current.orsKey)}`,
      { method: "POST", body: JSON.stringify({ coordinates: [input.from, input.to] }) },
    );
    const body = await response.json().catch(() => ({}));
    const feature = Array.isArray(body?.features) ? body.features[0] : null;
    if (!response.ok || !feature)
      return {
        state: "unavailable",
        reason: `openrouteservice 没给出步行路线（${String(body?.error?.message ?? response.status).slice(0, 60)}）。`,
        source: { name: "openrouteservice" },
      };
    const geometry = orsLeg(feature?.geometry?.coordinates);
    if (geometry.length < 2)
      return { state: "unavailable", reason: "openrouteservice 返回的路线没有可用顶点。", source: { name: "openrouteservice" } };
    const summary = feature?.properties?.summary ?? {};
    return {
      state: "ok",
      geometry,
      distanceM: Math.round(Number(summary.distance ?? 0)),
      durationS: Math.round(Number(summary.duration ?? 0)),
      source: orsSource(),
    };
  } catch (error) {
    return {
      state: "unavailable",
      reason: `openrouteservice 路线请求失败：${String((error as Error)?.message ?? error).slice(0, 80)}`,
      source: { name: "openrouteservice" },
    };
  }
}

/** 停留点的代表坐标（点用它自己，区域用重心）。 */
export function stopPoint(stop: Stop): LngLat {
  if (stop.geometry.type === "Point") return stop.geometry.coordinates as LngLat;
  const ring = (stop.geometry as { coordinates: number[][][] }).coordinates?.[0] ?? [];
  if (!ring.length) return [0, 0];
  const sum = ring.reduce<[number, number]>((acc, point) => [acc[0] + point[0], acc[1] + point[1]], [0, 0]);
  return [sum[0] / ring.length, sum[1] / ring.length];
}

function inferLegMode(leg: RouteLeg): "walking" | "driving" | "transit" {
  if (leg.mode) return leg.mode;
  const name = leg.source?.name ?? "";
  if (/公交|地铁/.test(name)) return "transit";
  if (/驾车|打车/.test(name)) return "driving";
  return "walking";
}

/**
 * 已确认停留点之间的路线：按日期与时段排序，逐段取真实路线。
 * 支持单段显式 travelMode（步行/驾车/公交），未变动的已有路段直接复用，避免改一段重算整条线。
 */
export async function walkLegs(
  stops: Stop[],
  options: {
    timezone?: string | null;
    provider?: string;
    deadline?: number;
    existing?: RouteLeg[];
    forceToIds?: Set<string>;
    city?: string;
  } = {},
): Promise<RouteLeg[]> {
  const ordered = [...stops].sort((a, b) => {
    if (a.day !== b.day) return a.day.localeCompare(b.day);
    return (a.window?.start ?? "").localeCompare(b.window?.start ?? "");
  });
  const existingByPair = new Map((options.existing ?? []).map((leg) => [`${leg.from}|${leg.to}`, leg]));
  const legs: RouteLeg[] = [];
  for (let index = 0; index < ordered.length - 1; index += 1) {
    const from = ordered[index];
    const to = ordered[index + 1];
    const straight = Math.round(haversineM(stopPoint(from), stopPoint(to)));
    const desiredMode: "walking" | "driving" | "transit" =
      to.travelMode ?? (straight > WALKING_REALISTIC_M ? "driving" : "walking");

    const cached = existingByPair.get(`${from.id}|${to.id}`);
    const pairDirty = Boolean(options.forceToIds?.has(from.id) || options.forceToIds?.has(to.id));
    if (cached && cached.geometry && !pairDirty && inferLegMode(cached) === desiredMode) {
      legs.push({ ...cached, mode: desiredMode });
      continue;
    }

    // 这一批的取数有总预算：路线和地形都在计划行被锁住时算，别让慢接口把页面卡死。
    if (options.deadline !== undefined && Date.now() > options.deadline) {
      legs.push({
        from: from.id,
        to: to.id,
        mode: desiredMode,
        geometry: null,
        distanceM: null,
        durationS: null,
        source: { name: "未取" },
        ...({ reason: "这次取路线超时，先按未知处理；稍后重试。" } as Record<string, unknown>),
      } as RouteLeg);
      continue;
    }

    const res =
      desiredMode === "driving"
        ? await drivingRoute({
            from: stopPoint(from),
            to: stopPoint(to),
            timezone: options.timezone,
            ...(options.provider ? { provider: options.provider } : {}),
          })
        : desiredMode === "transit"
          ? await transitRoute({
              from: stopPoint(from),
              to: stopPoint(to),
              city: options.city,
              timezone: options.timezone,
            })
          : await walkingRoute({
              from: stopPoint(from),
              to: stopPoint(to),
              timezone: options.timezone,
              ...(options.provider ? { provider: options.provider } : {}),
            });

    legs.push(
      res.state === "ok"
        ? {
            from: from.id,
            to: to.id,
            mode: desiredMode,
            geometry: { type: "LineString", coordinates: res.geometry },
            distanceM: res.distanceM,
            durationS: res.durationS,
            source: res.source,
          }
        : ({
            from: from.id,
            to: to.id,
            mode: desiredMode,
            geometry: null,
            distanceM: null,
            durationS: null,
            source: res.source,
            ...({ reason: res.reason } as Record<string, unknown>),
          } as RouteLeg),
    );
  }
  return legs;
}

/** 步行路线只在合理范围内取：超过这个直线距离就不当作步行安排。 */
export const WALKING_REALISTIC_M = 3000;

function haversineM(a: [number, number], b: [number, number]): number {
  const R = 6_371_000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b[1] - a[1]);
  const dLng = toRad(b[0] - a[0]);
  const lat1 = toRad(a[1]);
  const lat2 = toRad(b[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** 把时刻写成拍摄地点当地钟点（用时段自己的偏移，不受服务器时区影响）。 */
function clockWithOffset(instant: number, offset: string): string {
  const sign = offset.startsWith("-") ? -1 : 1;
  const [hours, minutes] = offset.slice(1).split(":").map(Number);
  const local = new Date(instant + sign * (hours * 60 + minutes) * 60000);
  return local.toISOString().slice(11, 16);
}

const offsetOf = (iso: string): string => /([+-]\d{2}:\d{2})$/.exec(iso)?.[1] ?? "+00:00";

/** 按日期与时段排序的已确认停留点。 */
export function orderedConfirmedStops(stops: Stop[]): Stop[] {
  return stops
    .filter((stop) => stop.state === "confirmed")
    .sort((a, b) => {
      if (a.day !== b.day) return a.day.localeCompare(b.day);
      return (a.window?.start ?? "").localeCompare(b.window?.start ?? "");
    });
}

/**
 * 赶不上拍摄窗口：按上一段结束 + 真实步行时间推算到达时刻。
 * 缺路线或缺时段就不猜（不把未知说成冲突）。
 */
export function conflictsOf(stops: Stop[], legs: RouteLeg[]): Conflict[] {
  const ordered = orderedConfirmedStops(stops);
  const byPair = new Map(legs.map((leg) => [leg.from + "|" + leg.to, leg]));
  const conflicts: Conflict[] = [];
  let departure: number | null = null;
  for (const [index, stop] of ordered.entries()) {
    const start = stop.window ? new Date(stop.window.start).getTime() : null;
    const end = stop.window ? new Date(stop.window.end).getTime() : null;
    if (index > 0) {
      const leg = byPair.get(ordered[index - 1].id + "|" + stop.id);
      const travel = leg?.durationS === null || leg?.durationS === undefined ? null : leg.durationS * 1000;
      if (departure !== null && travel !== null && start !== null) {
        const arrival = departure + travel;
        const offset = stop.window ? offsetOf(stop.window.start) : "+00:00";
        if (Math.floor(arrival / 60000) > Math.floor(start / 60000)) {
          const isDrive = /驾车|打车/.test(leg?.source?.name ?? "");
          conflicts.push({
            stopId: stop.id,
            text: `按${isDrive ? "打车/驾车" : "步行"}时间约 ${clockWithOffset(arrival, offset)} 才到这，赶不上 ${clockWithOffset(start, offset)} 的拍摄窗口。`,
          });
        }
      }
    }
    departure = end;
  }
  return conflicts;
}
