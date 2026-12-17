/**
 * 共用感知层 · 地理搜索与算路（54-swarm-v2-core §3）。
 *
 * 复用 explore/providers 的只读能力，保持探索台原导出与行程编排不变。
 * 所有结果统一补充：provider、POI ID（有则带）、原始坐标系与 WGS84 换算说明、
 * 查询时间；业务坐标 at / geometry 一律为 WGS84。
 */
import type { LngLat } from "@reinlab/contracts";
import {
  configureGeoProviders,
  drivingRoute as baseDrivingRoute,
  geoProviderStatus,
  multiStopRoute as baseMultiStopRoute,
  providerFor,
  searchAmapSpotPhotos as baseSearchAmapSpotPhotos,
  searchPlaces as baseSearchPlaces,
  transitRoute as baseTransitRoute,
  walkingRoute as baseWalkingRoute,
  type GeoProviderKind,
  type GeoProviders,
  type MultiRouteLegSummary,
  type PlaceHit,
  type PlacePhoto,
  type WalkResult,
} from "../explore/providers";
import { wgs84ToGcj02 } from "../explore/geo";

export { configureGeoProviders, geoProviderStatus, providerFor };
export type { GeoProviderKind, GeoProviders, MultiRouteLegSummary, PlaceHit, PlacePhoto };

export type CoordinateSystem = "WGS84" | "GCJ-02";

const wgs84Note = (provider: GeoProviderKind, rawCrs: CoordinateSystem): string =>
  rawCrs === "GCJ-02"
    ? `${provider} 原始坐标为 GCJ-02，已在宿主机换算为 WGS84（迭代纠偏，米级误差）；返回的 at / geometry 均为 WGS84。`
    : `${provider} 直接返回 WGS84，未做偏移换算；返回的 at / geometry 均为 WGS84。`;

export type PlacePrecision = "spot" | "poi" | "area";

export type SensedPlaceHit = PlaceHit & {
  provider: GeoProviderKind;
  poiId: string | null;
  district: string | null;
  rawAt: LngLat;
  rawCrs: CoordinateSystem;
  rawDatum: CoordinateSystem;
  rawCoords: LngLat;
  coordinateSystem: "WGS84";
  at: LngLat;
  wgs84: LngLat;
  precision: PlacePrecision;
  coordinateNote: string;
  queriedAt: string;
};

function precisionFor(
  raw: Record<string, unknown>,
  provider: GeoProviderKind,
  poiId: string | null,
): PlacePrecision {
  const explicit = raw.precision;
  if (explicit === "spot" || explicit === "poi" || explicit === "area") return explicit;
  if (raw.spot === true) return "spot";
  if (provider === "amap") return poiId ? "poi" : "area";
  // ORS / 地理编码返回的是粗中心，不能证明点精度时按 area。
  return "area";
}

/** 只读地点搜索：保留原始坐标与 WGS84 换算值，带 provider、POI ID 与查询时间。 */
export async function searchPlaces(input: Parameters<typeof baseSearchPlaces>[0]): Promise<SensedPlaceHit[]> {
  const queriedAt = new Date().toISOString();
  const hits = await baseSearchPlaces(input);
  return hits.map((hit) => {
    const rawHit = hit as unknown as Record<string, unknown>;
    const provider: GeoProviderKind =
      hit.provider ?? (hit.source?.name?.includes("高德") ? "amap" : "ors");
    const rawCrs: CoordinateSystem = hit.rawCrs ?? (provider === "amap" ? "GCJ-02" : "WGS84");
    // 高德：保留 provider 给的 rawAt 与已换算 hit.at，绝不二次偏移或反推原值。
    const rawAt: LngLat = hit.rawAt ?? hit.at;
    const poiId = hit.poiId ?? null;
    const districtRaw = rawHit.district ?? rawHit.adname ?? rawHit.administrativeArea ?? null;
    const district =
      districtRaw === null || districtRaw === undefined || String(districtRaw).trim() === ""
        ? null
        : String(districtRaw).trim();
    const wgs84 = hit.at;
    return {
      ...hit,
      provider,
      poiId,
      district,
      at: hit.at,
      rawAt,
      rawCrs,
      rawDatum: rawCrs,
      rawCoords: rawAt,
      coordinateSystem: "WGS84",
      wgs84,
      precision: precisionFor(rawHit, provider, poiId),
      coordinateNote: wgs84Note(provider, rawCrs),
      queriedAt: hit.queriedAt ?? queriedAt,
    };
  });
}

export type SensedSpotPhoto = {
  imageUrl: string;
  pageUrl: string;
  title: string;
  platform: string;
  provider: GeoProviderKind;
  poiId: string | null;
  rawAt: LngLat | null;
  rawCrs: CoordinateSystem;
  coordinateSystem: "WGS84";
  coordinateNote: string;
  queriedAt: string;
};

/** 高德实景照片候选：只读，标注 provider / POI ID / 原始坐标系 / 查询时间。 */
export async function searchAmapSpotPhotos(
  input: Parameters<typeof baseSearchAmapSpotPhotos>[0],
): Promise<SensedSpotPhoto[]> {
  const queriedAt = new Date().toISOString();
  const photos = await baseSearchAmapSpotPhotos(input);
  return photos.map((photo) => {
    const provider: GeoProviderKind = photo.provider ?? "amap";
    const rawCrs: CoordinateSystem = photo.rawCrs ?? "GCJ-02";
    const rawAt = photo.rawAt ?? null;
    return {
      ...photo,
      provider,
      poiId: photo.poiId ?? null,
      rawAt,
      rawCrs,
      coordinateSystem: "WGS84",
      coordinateNote: wgs84Note(provider, rawCrs),
      queriedAt: photo.queriedAt ?? queriedAt,
    };
  });
}

export type SensedRouteResult = {
  state: "ok" | "unavailable";
  provider: GeoProviderKind;
  /** 返回几何使用的坐标系。 */
  coordinateSystem: "WGS84";
  /** 上游返回的原始坐标系（高德 GCJ-02 已在宿主机换算为 WGS84）。 */
  providerCoordinateSystem: CoordinateSystem;
  coordinateNote: string;
  queriedAt: string;
  /** 与 explore/WalkResult 一致的字段。 */
  mode?: "walking" | "driving" | "transit";
  geometry?: LngLat[];
  distanceM?: number;
  durationS?: number;
  taxiCostCny?: number | null;
  source?: { name: string; url?: string; fetchedAt?: string };
  reason?: string;
};

function enrichRoute(
  result: WalkResult,
  input: { from: LngLat; provider?: string; timezone?: string | null },
  queriedAt: string,
): SensedRouteResult {
  const provider = providerFor({
    provider: input.provider,
    timezone: input.timezone,
    near: input.from,
  });
  const providerCoordinateSystem: CoordinateSystem = provider === "amap" ? "GCJ-02" : "WGS84";
  const base = {
    provider,
    coordinateSystem: "WGS84" as const,
    providerCoordinateSystem,
    coordinateNote: wgs84Note(provider, providerCoordinateSystem),
    queriedAt,
  };
  if (result.state === "ok") {
    return {
      ...base,
      state: "ok",
      ...(result.mode ? { mode: result.mode } : {}),
      geometry: result.geometry,
      distanceM: result.distanceM,
      durationS: result.durationS,
      ...(result.taxiCostCny !== undefined ? { taxiCostCny: result.taxiCostCny } : {}),
      source: result.source,
    };
  }
  return {
    ...base,
    state: "unavailable",
    reason: result.reason,
    source: result.source,
  };
}

export async function walkingRoute(
  input: Parameters<typeof baseWalkingRoute>[0],
): Promise<SensedRouteResult> {
  const queriedAt = new Date().toISOString();
  return enrichRoute(await baseWalkingRoute(input), input, queriedAt);
}

export async function drivingRoute(
  input: Parameters<typeof baseDrivingRoute>[0],
): Promise<SensedRouteResult> {
  const queriedAt = new Date().toISOString();
  return enrichRoute(await baseDrivingRoute(input), input, queriedAt);
}

export async function transitRoute(
  input: Parameters<typeof baseTransitRoute>[0],
): Promise<SensedRouteResult> {
  const queriedAt = new Date().toISOString();
  return enrichRoute(await baseTransitRoute(input), input, queriedAt);
}

export type SensedMultiStopRoute = Awaited<ReturnType<typeof baseMultiStopRoute>> & {
  provider: GeoProviderKind;
  coordinateSystem: "WGS84";
  providerCoordinateSystem: CoordinateSystem;
  coordinateNote: string;
  queriedAt: string;
};

export async function multiStopRoute(
  input: Parameters<typeof baseMultiStopRoute>[0],
): Promise<SensedMultiStopRoute> {
  const queriedAt = new Date().toISOString();
  const result = await baseMultiStopRoute(input);
  const first = input.points[0]?.at;
  const provider: GeoProviderKind = providerFor({
    timezone: input.timezone,
    near: first ?? null,
  });
  const providerCoordinateSystem: CoordinateSystem = provider === "amap" ? "GCJ-02" : "WGS84";
  return {
    ...result,
    provider,
    coordinateSystem: "WGS84",
    providerCoordinateSystem,
    coordinateNote: wgs84Note(provider, providerCoordinateSystem),
    queriedAt,
  };
}
