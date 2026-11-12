/**
 * 架空底图「画成手绘风」：把现有图层（陆地/水/山/道路）画成草图，交给出图模型按草图重绘成奇幻地图，
 * 结果作为 layers.image 铺在底下。地名、道路、人物仍由前端按坐标画在上面（出图模型不写字）。
 */
import sharp from 'sharp';
import type { CreativeBasemap } from '@reinlab/contracts';
import type { ImageProvider } from './image/provider';

type Fc = { features?: { geometry?: { type: string; coordinates: unknown } | null; properties?: Record<string, unknown> | null }[] } | null;
export type PaintLayers = { land: Fc; water: Fc; relief: Fc; roads: Fc };

/** 出图尺寸：保持底图长宽比，长边约 2048，取 64 的倍数。 */
export function paintSizeOf(bounds: [number, number, number, number]): { width: number; height: number } {
  const w = Math.max(1, bounds[2] - bounds[0]), h = Math.max(1, bounds[3] - bounds[1]);
  const long = 2048, r = w / h;
  const round = (v: number) => Math.max(1024, Math.round(v / 64) * 64);
  return r >= 1 ? { width: long, height: round(long / r) } : { width: round(long * r), height: long };
}

/** 草图 SVG：海是底色，陆地、湖河、山林、道路按位置画（北在上）。 */
export function sketchSvg(bounds: [number, number, number, number], layers: PaintLayers, size: { width: number; height: number }): string {
  const [w, s, e, n] = bounds;
  const px = (c: number[]) => `${(((c[0]! - w) / (e - w)) * size.width).toFixed(1)},${(((n - c[1]!) / (n - s)) * size.height).toFixed(1)}`;
  const ring = (r: number[][]) => `M${r.map(px).join('L')}Z`;
  const line = (l: number[][]) => `M${l.map(px).join('L')}`;
  const shapes = (fc: Fc, poly: (d: string, p: Record<string, unknown>) => string, ln: (d: string, p: Record<string, unknown>) => string) =>
    (fc?.features ?? []).map((f) => {
      const g = f.geometry, p = f.properties ?? {};
      if (!g) return '';
      if (g.type === 'Polygon') return poly((g.coordinates as number[][][]).map(ring).join(' '), p);
      if (g.type === 'MultiPolygon') return poly((g.coordinates as number[][][][]).flatMap((x) => x.map(ring)).join(' '), p);
      if (g.type === 'LineString') return ln(line(g.coordinates as number[][]), p);
      if (g.type === 'MultiLineString') return ln((g.coordinates as number[][][]).map(line).join(' '), p);
      return '';
    }).join('');
  const land = shapes(layers.land, (d) => `<path d="${d}" fill="#e3d4ae" stroke="#6b5a3a" stroke-width="3"/>`, () => '');
  const relief = shapes(layers.relief, (d, p) => `<path d="${d}" fill="${p.kind === 'forest' ? '#7f9a63' : '#8c7356'}" opacity="0.85"/>`, () => '');
  const water = shapes(layers.water, (d) => `<path d="${d}" fill="#8fb0bf" stroke="#5d7f8f" stroke-width="2"/>`, (d) => `<path d="${d}" fill="none" stroke="#5d7f8f" stroke-width="5" stroke-linecap="round"/>`);
  const roads = shapes(layers.roads, () => '', (d) => `<path d="${d}" fill="none" stroke="#7a4b2a" stroke-width="3" stroke-dasharray="10 7"/>`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size.width}" height="${size.height}"><rect width="100%" height="100%" fill="#8fb0bf"/>${land}${relief}${water}${roads}</svg>`;
}

export function paintPrompt(name: string, note?: string): string {
  return [
    `把这张草图重绘成一张手绘风格的奇幻世界地图《${name}》。`,
    '风格：做旧羊皮纸底色，墨线勾海岸，山脉画成一排排小山符号，森林画成小树丛，河流蜿蜒，海面有细波纹和淡淡的晕染，整体像小说扉页的地图。',
    '严格保持草图里海岸线、山脉、森林、湖泊、河流和道路的位置与形状，构图与比例不变，北在上。',
    '不要写任何文字、字母、地名、图例、比例尺、指北针或边框文字。',
    note ? `作者补充：${note}` : '',
  ].filter(Boolean).join('\n');
}

export async function paintBasemap(
  provider: ImageProvider,
  basemap: Extract<CreativeBasemap, { kind: 'fictional' }>,
  layers: PaintLayers,
  note?: string,
) {
  const size = paintSizeOf(basemap.bounds);
  const sketch = await sharp(Buffer.from(sketchSvg(basemap.bounds, layers, size))).png().toBuffer();
  const output = await provider.generate({
    prompt: paintPrompt(basemap.name, note),
    reference: { bytes: new Uint8Array(sketch), mime: 'image/png' },
    size: `${size.width}x${size.height}`,
  });
  return output;
}
