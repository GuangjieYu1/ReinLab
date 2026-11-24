/** 地点局部地图 + 地图概念美术：范围派生、提示词拼接。 */
import type { CreativeBasemap, LocalMap, ConceptArt } from '@reinlab/contracts';
import type { CreativeDocument } from './world';

type Place = CreativeDocument['entities'][number];
type Point = [number, number];

const pointOf = (place: Place): Point | null => {
  const geometry = place.place?.geo;
  if (!geometry) return null;
  if (geometry.type === 'Point') return geometry.coordinates as Point;
  return null;
};

/** 地点没有自己的局部地图时，从世界底图和地点坐标派生一个范围给前端预览。 */
export function deriveLocalMap(document: CreativeDocument, place: Place): LocalMap {
  const basemap = document.basemap;
  if (basemap.kind === 'fictional') {
    const point = pointOf(place) ?? [
      (basemap.bounds[0] + basemap.bounds[2]) / 2,
      (basemap.bounds[1] + basemap.bounds[3]) / 2,
    ];
    const halfX = Math.max(5, (basemap.bounds[2] - basemap.bounds[0]) * 0.06);
    const halfY = Math.max(5, (basemap.bounds[3] - basemap.bounds[1]) * 0.06);
    return {
      name: place.name,
      kind: 'fictional',
      bounds: [
        Math.max(basemap.bounds[0], point[0] - halfX),
        Math.max(basemap.bounds[1], point[1] - halfY),
        Math.min(basemap.bounds[2], point[0] + halfX),
        Math.min(basemap.bounds[3], point[1] + halfY),
      ],
      scaleKnown: basemap.scaleKnown,
      source: 'derived',
      layers: { land: null, water: null, relief: null, labels: null, roads: null, image: null },
      credit: null,
      arts: [],
    };
  }
  if (basemap.kind === 'real') {
    const point = pointOf(place) ?? [
      (basemap.bbox[0] + basemap.bbox[2]) / 2,
      (basemap.bbox[1] + basemap.bbox[3]) / 2,
    ];
    const half = 0.12;
    return {
      name: place.name,
      kind: 'real',
      bounds: [point[0] - half, point[1] - half, point[0] + half, point[1] + half],
      scaleKnown: true,
      source: 'derived',
      layers: { land: null, water: null, relief: null, labels: null, roads: null, image: null },
      credit: null,
      arts: [],
    };
  }
  return {
    name: place.name,
    kind: 'fictional',
    bounds: [0, 0, 40, 30],
    scaleKnown: false,
    source: 'derived',
    layers: { land: null, water: null, relief: null, labels: null, roads: null, image: null },
    credit: null,
    arts: [],
  };
}

export function localMapOf(document: CreativeDocument, place: Place): LocalMap {
  return place.place?.localMap ?? deriveLocalMap(document, place);
}

/** 概念美术提示词：强调俯视地图，不要把比例尺/字画进去（字由前端叠加）。 */
export function conceptPrompt(input: {
  name: string;
  description: string;
  style?: string | null;
  worldStyle?: string | null;
  kind: 'world' | 'place';
}): string {
  return [
    input.kind === 'world' ? '一张架空世界地图的俯视概念美术，' : '一张地点局部地图的俯视概念美术，',
    `地图名：${input.name}。`,
    `描述：${input.description}。`,
    input.style ?? input.worldStyle ? `风格：${input.style ?? input.worldStyle}。` : '',
    '只画地形、海岸、山脉、河流、道路、聚落等地图元素；不要画比例尺、图例、边框、文字标注；',
    '画面清晰、可以从正上方阅读，光线柔和，细节丰富。',
  ].filter(Boolean).join('\n');
}

export function appendConceptArt(arts: ConceptArt[], art: ConceptArt): ConceptArt[] {
  return [...arts, art].slice(-40);
}
