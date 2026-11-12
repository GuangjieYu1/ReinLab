/**
 * fetch_map_source（契约 §15.4）：下载 GeoJSON / shapefile zip / 图片，统一转平面 km 四层。
 * 原始文件落 ~/ReinLab素材/地图/；比例查不到就按估算（scaleKnown=false）。
 */

import { inflateRawSync } from 'node:zlib';
import { mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { planify } from './basemap-source';

export type FetchedMap = {
  kind: 'geojson' | 'shapefile' | 'image';
  bounds: [number, number, number, number];
  scaleKnown: boolean;
  layers: { land: object; water: object; relief: object; labels: object; roads?: object };
  image?: { bytes: Uint8Array; mime: string };
  creditUrl: string;
  rawPath: string;
};

const mapFolder = () => join(homedir(), 'ReinLab素材', '地图');

/** 极简 zip 解包：只认 local file header + deflate/store（shapefile zip 都是这两种）。 */
export function unzip(bytes: Uint8Array): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  let offset = 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  while (offset + 30 <= bytes.length) {
    if (view.getUint32(offset, true) !== 0x04034b50) break;
    const method = view.getUint16(offset + 8, true);
    const compressed = view.getUint32(offset + 18, true);
    const nameLength = view.getUint16(offset + 26, true);
    const extraLength = view.getUint16(offset + 28, true);
    const name = new TextDecoder().decode(bytes.subarray(offset + 30, offset + 30 + nameLength));
    const dataStart = offset + 30 + nameLength + extraLength;
    const data = bytes.subarray(dataStart, dataStart + compressed);
    out.set(name, method === 0 ? data : new Uint8Array(inflateRawSync(data)));
    offset = dataStart + compressed;
  }
  return out;
}

/** 极简 .shp 解析：只读 Polygon（type 5）与 PolyLine（3），坐标原样返回。 */
export function parseShp(bytes: Uint8Array): { type: number; rings: [number, number][][] }[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const shapes: { type: number; rings: [number, number][][] }[] = [];
  let offset = 100; // 文件头
  while (offset + 8 <= bytes.length) {
    const contentLength = view.getUint32(offset + 4, true) * 2;
    const shapeStart = offset + 8;
    const shapeType = view.getInt32(shapeStart, true);
    offset = shapeStart + contentLength;
    if (shapeType === 0) continue;
    if (shapeType === 5 || shapeType === 15) {
      const numParts = view.getInt32(shapeStart + 36, true);
      const numPoints = view.getInt32(shapeStart + 40, true);
      const parts: number[] = [];
      for (let index = 0; index < numParts; index += 1) parts.push(view.getInt32(shapeStart + 44 + index * 4, true));
      const pointsStart = shapeStart + 44 + numParts * 4;
      const points: [number, number][] = [];
      for (let index = 0; index < numPoints; index += 1)
        points.push([view.getFloat64(pointsStart + index * 16, true), view.getFloat64(pointsStart + index * 16 + 8, true)]);
      const rings: [number, number][][] = parts.map((start, index) => points.slice(start, index + 1 < parts.length ? parts[index + 1] : points.length));
      shapes.push({ type: shapeType, rings });
    } else if (shapeType === 3) {
      const numParts = view.getInt32(shapeStart + 36, true);
      const numPoints = view.getInt32(shapeStart + 40, true);
      const parts: number[] = [];
      for (let index = 0; index < numParts; index += 1) parts.push(view.getInt32(shapeStart + 44 + index * 4, true));
      const pointsStart = shapeStart + 44 + numParts * 4;
      const points: [number, number][] = [];
      for (let index = 0; index < numPoints; index += 1)
        points.push([view.getFloat64(pointsStart + index * 16, true), view.getFloat64(pointsStart + index * 16 + 8, true)]);
      shapes.push({ type: 3, rings: parts.map((start, index) => points.slice(start, index + 1 < parts.length ? parts[index + 1] : points.length)) });
    }
  }
  return shapes;
}

/** 极简 .dbf：读出每行的字符串字段（取第一个像名字的字段）。 */
export function parseDbfNames(bytes: Uint8Array): string[] {
  if (bytes.length < 32) return [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const recordCount = view.getUint32(4, true);
  const headerLength = view.getUint16(8, true);
  const recordLength = view.getUint16(10, true);
  const fields: { name: string; type: string; length: number }[] = [];
  for (let offset = 32; offset + 32 <= headerLength - 1; offset += 32) {
    const name = new TextDecoder().decode(bytes.subarray(offset, offset + 11)).replace(/\0.*$/, '').trim();
    if (!name) break;
    fields.push({ name, type: String.fromCharCode(bytes[offset + 11]!), length: bytes[offset + 16]! });
  }
  const names: string[] = [];
  for (let row = 0; row < recordCount; row += 1) {
    let offset = headerLength + row * recordLength + 1;
    let name = '';
    for (const field of fields) {
      const value = new TextDecoder().decode(bytes.subarray(offset, offset + field.length)).trim();
      if (field.type === 'C' && !name && /[A-Za-z\u4e00-\u9fa5]/.test(value)) name = value;
      offset += field.length;
    }
    names.push(name);
  }
  return names;
}

export async function fetchMapSource(url: string, options: { timeoutMs?: number } = {}): Promise<FetchedMap> {
  const response = await fetch(url, { signal: AbortSignal.timeout(options.timeoutMs ?? 60_000), redirect: 'follow' });
  if (!response.ok) throw new Error(`下载地图源失败（${response.status}）：${url.slice(0, 120)}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const contentType = response.headers.get('content-type') ?? '';
  const lower = url.toLowerCase();
  await mkdir(mapFolder(), { recursive: true });
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 12);
  const isZip = /zip/.test(contentType) || lower.endsWith('.zip');
  const isImage = /image\//.test(contentType) || /\.(png|jpe?g|webp)(\?|$)/.test(lower);
  const isJson = /json/.test(contentType) || /\.geojson|\.json(\?|$)/.test(lower) || (!isZip && !isImage && bytes[0] === 0x7b);
  // 单个 .shp（ME-GIS 这类仓库是散文件，没有 zip）
  const isShp = lower.includes('.shp') || (bytes.length > 100 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 0x27 && bytes[3] === 0x0a);
  if (isShp) {
    const features = parseShp(bytes).map((shape) => ({
      type: 'Feature',
      properties: { kind: shape.type === 3 ? 'road' : 'land' },
      geometry:
        shape.type === 3
          ? { type: 'LineString', coordinates: shape.rings[0] ?? [] }
          : { type: 'Polygon', coordinates: shape.rings.map((ring) => [...ring, ring[0]!]) },
    }));
    if (!features.length) throw new Error('这份 shapefile 里没有面或线要素。');
    const planar = planify(features as never);
    const rawPath = join(mapFolder(), `${hash}.shp`);
    await writeFile(rawPath, bytes);
    return { kind: 'shapefile', bounds: planar.bounds, scaleKnown: false, layers: planar.layers as never, creditUrl: url, rawPath };
  }
  if (isZip) {
    const files = unzip(bytes);
    const shp = [...files.entries()].find(([name]) => name.toLowerCase().endsWith('.shp'));
    if (!shp) throw new Error('压缩包里没有 .shp（这个 zip 不是 shapefile）。');
    const dbf = [...files.entries()].find(([name]) => name.toLowerCase().endsWith('.dbf'));
    const names = dbf ? parseDbfNames(dbf[1]) : [];
    const features = parseShp(shp[1]).map((shape, index) => ({
      type: 'Feature',
      properties: { kind: shape.type === 3 ? 'road' : 'land', name: names[index] ?? '' },
      geometry:
        shape.type === 3
          ? { type: 'LineString', coordinates: shape.rings[0] ?? [] }
          : { type: 'Polygon', coordinates: shape.rings.map((ring) => [...ring, ring[0]!]) },
    }));
    const planar = planify(features as never);
    const rawPath = join(mapFolder(), `${hash}.zip`);
    await writeFile(rawPath, bytes);
    return { kind: 'shapefile', bounds: planar.bounds, scaleKnown: false, layers: planar.layers as never, creditUrl: url, rawPath };
  }
  if (isImage) {
    const ext = /png/.test(contentType) ? 'png' : /webp/.test(contentType) ? 'webp' : 'jpg';
    const rawPath = join(mapFolder(), `${hash}.${ext}`);
    await writeFile(rawPath, bytes);
    // 比例未知：按 1 km ≈ 10 像素估一个 bounds，前端标「比例估算」
    const width = 1000;
    const height = 750;
    return {
      kind: 'image', bounds: [0, 0, width / 10, height / 10], scaleKnown: false,
      layers: { land: { type: 'FeatureCollection', features: [] }, water: { type: 'FeatureCollection', features: [] }, relief: { type: 'FeatureCollection', features: [] }, labels: { type: 'FeatureCollection', features: [] }, roads: { type: 'FeatureCollection', features: [] } },
      image: { bytes, mime: contentType || `image/${ext}` }, creditUrl: url, rawPath,
    };
  }
  if (!isJson) throw new Error('这个地址既不是 GeoJSON、也不是 shapefile zip 或图片，认不出格式。');
  const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { type?: string; features?: object[] };
  const features = (parsed.type === 'FeatureCollection' ? parsed.features ?? [] : [parsed]) as { geometry?: { type?: string } }[];
  if (!features.length) throw new Error('这份 GeoJSON 里没有要素。');
  const planar = planify(features as never);
  const rawPath = join(mapFolder(), `${hash}.geojson`);
  await writeFile(rawPath, bytes);
  return { kind: 'geojson', bounds: planar.bounds, scaleKnown: false, layers: planar.layers as never, creditUrl: url, rawPath };
}
