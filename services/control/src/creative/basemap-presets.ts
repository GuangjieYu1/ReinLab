/**
 * 简化地图预设（用户 2026-11-13 定：网络取不到 ME-GIS 大文件时，用简化替代）。
 * 中土示意：自绘的粗略海岸线/河流/山脉/地名，平面 km；不是官方数据，credit 写清。
 */

export type Preset = {
  name: string;
  bounds: [number, number, number, number];
  layers: { land: object; water: object; relief: object; labels: object };
  credit: { title: string; url: string | null; license: string | null; note: string | null };
};

const feature = (kind: string, name: string, geometry: object) => ({ type: 'Feature', properties: { kind, name }, geometry });
const poly = (points: [number, number][]) => ({ type: 'Polygon', coordinates: [[...points, points[0]!]] });
const line = (points: [number, number][]) => ({ type: 'LineString', coordinates: points });

export const MIDDLE_EARTH: Preset = {
  name: '中土 · 第三纪元（简化示意）',
  bounds: [0, 0, 1200, 900],
  layers: {
    land: {
      type: 'FeatureCollection',
      features: [
        feature('land', '中土大陆', poly([[60, 700], [300, 820], [640, 840], [980, 800], [1140, 640], [1100, 420], [980, 240], [760, 180], [520, 200], [300, 280], [140, 440], [40, 560]])),
      ],
    },
    water: {
      type: 'FeatureCollection',
      features: [
        feature('river', '安都因河', line([[760, 840], [740, 700], [700, 560], [700, 420], [760, 300], [800, 200]])),
        feature('river', '布兰迪万河', line([[420, 660], [470, 600], [520, 560]])),
        feature('lake', '长湖', poly([[820, 700], [860, 710], [855, 690], [815, 685]])),
      ],
    },
    relief: {
      type: 'FeatureCollection',
      features: [
        feature('mountain', '迷雾山脉', poly([[600, 780], [660, 760], [680, 620], [650, 500], [610, 520], [590, 660]])),
        feature('mountain', '蓝色山脉', poly([[180, 760], [230, 740], [220, 620], [170, 640]])),
        feature('forest', '黑森林', poly([[700, 660], [780, 650], [790, 560], [710, 570]])),
      ],
    },
    labels: {
      type: 'FeatureCollection',
      features: [
        feature('city', '夏尔', { type: 'Point', coordinates: [320, 640] }),
        feature('city', '布理', { type: 'Point', coordinates: [450, 590] }),
        feature('city', '瑞文戴尔', { type: 'Point', coordinates: [590, 610] }),
        feature('city', '艾辛格', { type: 'Point', coordinates: [540, 470] }),
        feature('city', '洛汗', { type: 'Point', coordinates: [640, 380] }),
        feature('city', '刚铎', { type: 'Point', coordinates: [820, 300] }),
        feature('region', '魔多', { type: 'Point', coordinates: [980, 330] }),
        feature('city', '孤山', { type: 'Point', coordinates: [830, 720] }),
        feature('city', '灰港', { type: 'Point', coordinates: [150, 600] }),
      ],
    },
  },
  credit: {
    title: '中土简化示意图（自绘，参考公开资料）',
    url: null,
    license: '非官方数据；托尔金遗产版权，仅供自用参考',
    note: '网络取不到 ME-GIS 大文件，按用户决定用简化替代；位置为示意，不等于原作精确比例。',
  },
};

export const PRESETS: Record<string, Preset> = {
  '中土': MIDDLE_EARTH,
  'middle-earth': MIDDLE_EARTH,
};
