/**
 * 地图源 → 平面 km 坐标（契约 §15.4 fetch_map_source 的地基）。
 *
 * - 经纬度数据（|x| ≤ 180、|y| ≤ 90）：按中心纬度做等距圆柱投影，转成 km；
 * - 已经是平面坐标（shapefile 投影坐标）就原样用；
 * - 图层按几何类型与属性归类：Point→labels、LineString→water、面→land（带 mountain/forest 属性→relief）。
 */

type Coord = [number, number];
type AnyGeometry = { type: string; coordinates?: unknown };
type AnyFeature = { type: 'Feature'; properties?: Record<string, unknown> | null; geometry: AnyGeometry | null };

export type SourceLayers = { land: object; water: object; relief: object; labels: object; roads: object };
export type PlanarResult = { bounds: [number, number, number, number]; layers: SourceLayers; projected: boolean };

const looksLngLat = (features: AnyFeature[]): boolean => {
  for (const feature of features) {
    const walk = (value: unknown): boolean => {
      if (Array.isArray(value)) {
        if (value.length === 2 && typeof value[0] === 'number' && typeof value[1] === 'number')
          return Math.abs(value[0]) <= 180 && Math.abs(value[1]) <= 90;
        return value.some(walk);
      }
      return false;
    };
    if (walk((feature.geometry as { coordinates?: unknown } | null)?.coordinates)) return true;
  }
  return false;
};

const collectCoords = (geometry: AnyGeometry): Coord[] => {
  const out: Coord[] = [];
  const walk = (value: unknown) => {
    if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'number' && typeof value[1] === 'number')
      out.push([value[0], value[1]]);
    else if (Array.isArray(value)) value.forEach(walk);
  };
  walk((geometry as { coordinates?: unknown }).coordinates);
  return out;
};

/** 经纬度 → 以数据中心为原点的平面 km（等距圆柱；小范围够用，误差 < 0.5%）。 */
export function toPlanarGeometry(geometry: AnyGeometry, origin: Coord): AnyGeometry {
  const kmPerLat = 110.574;
  const kmPerLng = 111.32 * Math.cos((origin[1] * Math.PI) / 180);
  const convert = (value: unknown): unknown => {
    if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'number' && typeof value[1] === 'number')
      return [Number(((value[0] - origin[0]) * kmPerLng).toFixed(3)), Number(((value[1] - origin[1]) * kmPerLat).toFixed(3))];
    return Array.isArray(value) ? value.map(convert) : value;
  };
  return { ...geometry, coordinates: convert((geometry as { coordinates: unknown }).coordinates) } as AnyGeometry;
}

/** 把关卡/属性归到四层（水、地形、地名、其余陆地）。 */
export function classifyLayers(features: AnyFeature[]): SourceLayers {
  const land: AnyFeature[] = [];
  const water: AnyFeature[] = [];
  const relief: AnyFeature[] = [];
  const labels: AnyFeature[] = [];
  const roads: AnyFeature[] = [];
  for (const feature of features) {
    const geometry = feature.geometry;
    if (!geometry) continue;
    const kind = String((feature.properties as { kind?: string; type?: string; class?: string } | null)?.kind ?? (feature.properties as { type?: string } | null)?.type ?? '').toLowerCase();
    if (geometry.type === 'Point' || geometry.type === 'MultiPoint') labels.push(feature);
    else if (/road|highway|street|路|道/.test(kind) && (geometry.type === 'LineString' || geometry.type === 'MultiLineString')) roads.push(feature);
    else if (/water|river|lake|sea|ocean|河|湖|海/.test(kind) || geometry.type === 'LineString' || geometry.type === 'MultiLineString') water.push(feature);
    else if (/mountain|forest|hill|山|林/.test(kind)) relief.push(feature);
    else land.push(feature);
  }
  return {
    land: { type: 'FeatureCollection', features: land },
    water: { type: 'FeatureCollection', features: water },
    relief: { type: 'FeatureCollection', features: relief },
    labels: { type: 'FeatureCollection', features: labels },
    roads: { type: 'FeatureCollection', features: roads },
  };
}

/** 一份 GeoJSON FeatureCollection → 平面 km 坐标与四层。 */
export function planify(features: AnyFeature[]): PlanarResult {
  const projected = looksLngLat(features);
  let planarFeatures = features;
  if (projected) {
    const coords = features.flatMap((feature) => (feature.geometry ? collectCoords(feature.geometry) : []));
    const minX = Math.min(...coords.map((c) => c[0]));
    const maxX = Math.max(...coords.map((c) => c[0]));
    const minY = Math.min(...coords.map((c) => c[1]));
    const maxY = Math.max(...coords.map((c) => c[1]));
    const origin: Coord = [(minX + maxX) / 2, (minY + maxY) / 2];
    planarFeatures = features.map((feature) => ({
      ...feature,
      geometry: feature.geometry ? toPlanarGeometry(feature.geometry, origin) : null,
    }));
  }
  const coords = planarFeatures.flatMap((feature) => (feature.geometry ? collectCoords(feature.geometry) : []));
  const xs = coords.map((c) => c[0]);
  const ys = coords.map((c) => c[1]);
  const bounds: [number, number, number, number] = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  return { bounds, layers: classifyLayers(planarFeatures), projected };
}
