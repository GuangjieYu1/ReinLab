// Walkthrough Demo Mode — Creative Studio (CRTV) LiveCreative Adapter + 10× Fast-Forward Replay
// Zero live backend requests, zero API cost, Project: 「国家海洋博物馆宣传片」.
import type {
  AutonomyState,
  CheckRun,
  CreativeAppliedOp,
  CreativeOp,
  Entity,
  PaidApproval,
  Proposal,
  SceneCut,
  Shot,
  TakeRefs,
  Whitebox,
  Work,
  WorldEvent,
  WorldSnapshot,
} from '../../../packages/contracts/src/creative';
import type { AssetTree, KernelCommand } from '../../../packages/contracts/src/asset';
import type { Catalog, KimodoStatus, VaultAsset, VaultSummary } from '../../../packages/contracts/src/vault';
import {
  CreativeError,
  type CreativeAdapter,
  type CreativeStreamEvent,
  type VaultAdapter,
} from '../../components/workbenches/creative/live/adapter';
import type { MapConfig } from '../../components/workbenches/explore/live/adapter';

export const CREATIVE_REPLAY_DURATION_MS = 5000;

const PROJECT_TITLE = '国家海洋博物馆宣传片';
const WORK_ID = 'demo-work-ocean-film';
const CH_ID = 'demo-ch-01';
const RUN_ID = 'demo-companion-ocean-01';
const BASE_TS = Date.UTC(2026, 11, 22, 8, 0, 0);
const isoAt = (min: number) => new Date(BASE_TS + min * 60_000).toISOString();

function museumSvg(title: string, spec: string, c1: string, c2: string, motif: 'whale' | 'fossil' | 'deck' | 'person1' | 'person2'): string {
  const art =
    motif === 'whale'
      ? `<path d="M120 170 Q280 95 450 148 Q510 165 550 132 Q535 178 492 186 Q340 218 120 170 Z" fill="#e6f1f8" opacity="0.88"/><line x1="220" y1="0" x2="220" y2="128" stroke="#9cc5de" stroke-dasharray="4 4"/><line x1="380" y1="0" x2="380" y2="142" stroke="#9cc5de" stroke-dasharray="4 4"/>`
      : motif === 'fossil'
        ? `<circle cx="320" cy="185" r="88" fill="none" stroke="#ff7a1a" stroke-width="2.5" opacity="0.8"/><circle cx="320" cy="185" r="56" fill="none" stroke="#cbd5e0" stroke-width="2" stroke-dasharray="6 4"/><path d="M250 185 Q320 120 390 185 Q320 250 250 185 Z" fill="#90cdf4" opacity="0.35"/>`
        : motif === 'deck'
          ? `<path d="M40 240 L260 170 L600 220 L600 270 L40 270 Z" fill="#f7fafc" opacity="0.86"/><path d="M0 270 Q180 252 360 272 T640 264 L640 400 L0 400 Z" fill="#0d2538" opacity="0.72"/><circle cx="510" cy="96" r="32" fill="#ff7a1a" opacity="0.85"/>`
          : motif === 'person1'
            ? `<circle cx="320" cy="140" r="46" fill="#edf2f7" opacity="0.92"/><path d="M242 292 C242 224 398 224 398 292 Z" fill="#cbd5e0" opacity="0.88"/><rect x="294" y="218" width="52" height="10" rx="5" fill="#ff7a1a"/>`
            : `<circle cx="320" cy="140" r="46" fill="#e2e8f0" opacity="0.92"/><path d="M236 292 C236 222 404 222 404 292 Z" fill="#94a3b8" opacity="0.88"/><rect x="355" y="168" width="44" height="28" rx="4" fill="#141213" stroke="#ff7a1a" stroke-width="2"/>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400" viewBox="0 0 640 400">
    <defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${c1}"/><stop offset="100%" stop-color="${c2}"/></linearGradient></defs>
    <rect width="640" height="400" fill="url(#bg)"/>
    ${art}
    <rect x="28" y="26" width="164" height="24" rx="2" fill="#141213" opacity="0.72"/>
    <text x="40" y="42" fill="#fbfbf9" font-family="sans-serif" font-size="11" font-weight="700" letter-spacing="1.2">MARITIME MUSEUM</text>
    <text x="32" y="334" fill="#fbfbf9" font-family="sans-serif" font-size="26" font-weight="700">${title}</text>
    <text x="32" y="364" fill="#d7e4ef" font-family="sans-serif" font-size="14">${spec}</text>
  </svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

const IMG_ATRIUM = museumSvg('中央大厅 · 深海穹顶', '36.0 × 22.0 × 18.5 m · 悬吊蓝鲸标本与双层幕墙', '#0b2545', '#1d4e89', 'whale');
const IMG_ANCIENT = museumSvg('远古海洋展厅', '28.0 × 16.0 × 9.2 m · 化石长廊与蓝黑聚焦顶光', '#111827', '#1e3a5f', 'fossil');
const IMG_DECK = museumSvg('海湾观景甲板', '42.0 × 14.0 × 6.0 m · 渤海湾亲水双翼立面', '#1b365d', '#4c7c9b', 'deck');
const IMG_LINXI = museumSvg('林汐 · 青年海洋策展人', '身高 1.68m · 深蓝西装外套与白色衬衫', '#1e293b', '#475569', 'person1');
const IMG_CHENYUAN = museumSvg('陈远 · 摄影指导', '身高 1.79m · 炭灰机能夹克 · 斯坦尼康稳像', '#18181b', '#3f3f46', 'person2');

const ORIGIN_AUTHOR = { basis: 'author' as const, by: 'user' as const };

const BASE_ENTITIES: Entity[] = [
  {
    id: 'p-atrium',
    kind: 'place',
    name: '中央大厅·深海穹顶',
    aliases: ['中庭', '蓝鲸大厅'],
    summary: '国家海洋博物馆主中庭，18.5 米通高流线型白钢穹顶悬挂等比巨型蓝鲸骨架，二层挑空环廊可俯拍全厅动线。',
    origin: ORIGIN_AUTHOR,
    status: 'accepted',
    place: {
      level: 'room',
      parentId: null,
      geo: { type: 'Point', coordinates: [117.7984, 39.1562] },
      geoCertainty: 'exact',
      connects: [{ to: 'p-ancient', passable: true, note: '西侧坡道直通远古海洋展厅' }, { to: 'p-deck', passable: true, note: '南侧玻璃幕墙直出亲水甲板' }],
      room: { outline: [[-18, -11], [18, -11], [18, 11], [-18, 11]], height: 18.5, origin: [117.7984, 39.1562], heading: 0 },
      refs: [
        {
          id: 'pref-atrium-1',
          fileId: 'demo-atrium-1',
          url: IMG_ATRIUM,
          kind: 'photo',
          source: 'scout',
          title: '中央大厅·蓝鲸穹顶实景参考',
          caption: '18.5m 挑空蓝鲸标本与二层挑空环廊',
          angle: '广角仰拍 24mm',
          lighting: '天窗漫射冷蓝自然光',
          architectureNotes: '跨度 36m × 进深 22m × 净高 18.5m',
          createdAt: isoAt(5),
        },
      ],
    },
    workRefs: [{ workId: WORK_ID, chapterId: CH_ID }],
  },
  {
    id: 'p-ancient',
    kind: 'place',
    name: '远古海洋展厅',
    aliases: ['化石长廊'],
    summary: '46 亿年海洋演化叙事长廊，深蓝吸光墙面配合精准冷暖顶光突出三叶虫、鱼龙与恐龙时代海生爬行动物化石。',
    origin: ORIGIN_AUTHOR,
    status: 'accepted',
    place: {
      level: 'room',
      parentId: null,
      geo: { type: 'Point', coordinates: [117.7979, 39.1566] },
      geoCertainty: 'exact',
      connects: [{ to: 'p-atrium', passable: true }],
      room: { outline: [[-14, -8], [14, -8], [14, 8], [-14, 8]], height: 9.2, origin: [117.7979, 39.1566], heading: 15 },
      refs: [
        {
          id: 'pref-ancient-1',
          fileId: 'demo-ancient-1',
          url: IMG_ANCIENT,
          kind: 'photo',
          source: 'scout',
          title: '远古海洋展厅·化石主展台',
          caption: '斜置玻璃展柜与深蓝顶光阵列',
          angle: '平视滑轨 50mm',
          lighting: '低照度博物馆焦点射灯（3200K/5600K 混合）',
          architectureNotes: '跨度 28m × 进深 16m × 净高 9.2m',
          createdAt: isoAt(8),
        },
      ],
    },
    workRefs: [{ workId: WORK_ID, chapterId: CH_ID }],
  },
  {
    id: 'p-deck',
    kind: 'place',
    name: '海湾观景甲板',
    aliases: ['外立面亲水栈道'],
    summary: '面向渤海湾的白色双翼挑檐观景平台，建筑轮廓如跃海巨鲸，适合开篇航拍建置与黄昏逆光收官。',
    origin: ORIGIN_AUTHOR,
    status: 'accepted',
    place: {
      level: 'site',
      parentId: null,
      geo: { type: 'Point', coordinates: [117.7996, 39.1554] },
      geoCertainty: 'exact',
      connects: [{ to: 'p-atrium', passable: true }],
      room: { outline: [[-21, -7], [21, -7], [21, 7], [-21, 7]], height: 6.0, origin: [117.7996, 39.1554], heading: 165 },
      refs: [
        {
          id: 'pref-deck-1',
          fileId: 'demo-deck-1',
          url: IMG_DECK,
          kind: 'photo',
          source: 'scout',
          title: '海湾观景甲板·建筑双翼立面',
          caption: '黄金时刻亲水栈道与海平线倒影',
          angle: '航拍低飞 35mm',
          lighting: '日落侧逆金光',
          architectureNotes: '平台跨度 42m × 进深 14m，无遮挡 180° 海景',
          createdAt: isoAt(12),
        },
      ],
    },
    workRefs: [{ workId: WORK_ID, chapterId: CH_ID }],
  },
  {
    id: 'e-linxi',
    kind: 'person',
    name: '林汐',
    aliases: ['青年策展人'],
    summary: '国家海洋博物馆青年策展人，宣传片主叙事引导者，串联深海穹顶、远古化石与当代海洋保护三条主线。',
    origin: ORIGIN_AUTHOR,
    status: 'accepted',
    person: {
      look: '28岁，齐肩黑发，身着剪裁利落的深海军蓝西装外套与白衬衫，佩戴博物馆金属徽章，气质沉静知性。',
      body: { heightM: 1.68, build: 'slim' },
      portrait: { assetId: 'ast-linxi', url: IMG_LINXI },
    },
    workRefs: [{ workId: WORK_ID, chapterId: CH_ID }],
  },
  {
    id: 'e-chenyuan',
    kind: 'person',
    name: '陈远',
    aliases: ['摄影指导'],
    summary: '纪录片导演兼摄影指导，负责博物馆挑空稳像跟拍与海湾双翼航拍调度。',
    origin: ORIGIN_AUTHOR,
    status: 'accepted',
    person: {
      look: '34岁，短发，深灰防风摄影机能夹克，手持轻量化电影摄影机与监视器。',
      body: { heightM: 1.79, build: 'average' },
      portrait: { assetId: 'ast-chenyuan', url: IMG_CHENYUAN },
    },
    workRefs: [{ workId: WORK_ID, chapterId: CH_ID }],
  },
];

const BASE_EVENTS: WorldEvent[] = [
  {
    id: 'ev-open',
    title: '晨光建置·海湾双翼航拍',
    what: '朝阳掠过渤海湾海面，无人机低空掠过亲水甲板拉升呈现国家海洋博物馆双翼建筑全貌。',
    kind: 'stay',
    participants: [{ entityId: 'e-chenyuan', as: 'actor' }],
    placeId: 'p-deck',
    start: { t: 420, label: '07:00', certainty: 'exact' },
    end: { t: 480, label: '08:00', certainty: 'exact' },
    narrative: 'fact',
    origin: ORIGIN_AUTHOR,
    status: 'accepted',
    gaps: [],
    workRefs: [{ workId: WORK_ID, chapterId: CH_ID, sceneId: 'sc-01' }],
  },
  {
    id: 'ev-atrium',
    title: '巨鲸悬影·中庭一镜到底',
    what: '林汐步入 18.5 米挑空中央大厅，镜头从低机位仰摇穿越蓝鲸标本腹下并平滑推进至二层环廊。',
    kind: 'interaction',
    participants: [{ entityId: 'e-linxi', as: 'actor' }, { entityId: 'e-chenyuan', as: 'present' }],
    placeId: 'p-atrium',
    start: { t: 540, label: '09:00', certainty: 'exact' },
    end: { t: 660, label: '11:00', certainty: 'exact' },
    narrative: 'fact',
    origin: ORIGIN_AUTHOR,
    status: 'accepted',
    gaps: [],
    workRefs: [{ workId: WORK_ID, chapterId: CH_ID, sceneId: 'sc-02' }],
  },
  {
    id: 'ev-ancient',
    title: '亿年回响·远古海洋展厅',
    what: '滑轨横移掠过鱼龙与三叶虫化石玻璃展柜，微距光斑在深蓝空间里勾勒海洋生命演化时间线。',
    kind: 'stay',
    participants: [{ entityId: 'e-linxi', as: 'actor' }],
    placeId: 'p-ancient',
    start: { t: 780, label: '13:00', certainty: 'exact' },
    end: { t: 900, label: '15:00', certainty: 'exact' },
    narrative: 'fact',
    origin: ORIGIN_AUTHOR,
    status: 'accepted',
    gaps: [],
    workRefs: [{ workId: WORK_ID, chapterId: CH_ID, sceneId: 'sc-03' }],
  },
];

const EXTRA_FINALE_EVENT: WorldEvent = {
  id: 'ev-finale',
  title: '黄金时刻·望海双翼收官',
  what: '16:30 日落金时刻，林汐回到海湾观景甲板远眺渤海湾，斯坦尼康后退拉远定格人与大海的诗意剪影。',
  kind: 'interaction',
  participants: [{ entityId: 'e-linxi', as: 'actor' }, { entityId: 'e-chenyuan', as: 'present' }],
  placeId: 'p-deck',
  start: { t: 990, label: '16:30', certainty: 'exact' },
  end: { t: 1050, label: '17:30', certainty: 'exact' },
  narrative: 'fact',
  origin: ORIGIN_AUTHOR,
  status: 'accepted',
  gaps: [],
  workRefs: [{ workId: WORK_ID, chapterId: CH_ID, sceneId: 'sc-02' }],
};

const BASE_CHECK: CheckRun = {
  id: 'chk-ocean-1',
  at: isoAt(20),
  revision: 1,
  conflicts: [],
  insufficient: [],
  uncovered: [],
  clean: ['double_location', 'travel_time', 'dead_appearance', 'presence', 'place_hierarchy'],
};

const DEMO_WORK: Work = {
  id: WORK_ID,
  worldId: 'world-ocean',
  kind: 'novel',
  title: '国家海洋博物馆 · 宣传片分场脚本',
  baseVersion: 1,
  revision: 2,
  targetWords: 1200,
  words: 680,
  outline: {
    state: 'confirmed',
    logline: '跟随青年海洋策展人林汐的脚步，在一天光影流转间穿越渤海湾建筑双翼、蓝鲸深海穹顶与远古海洋化石长廊。',
    pov: '电影纪实第三人称 + 策展人克制旁白',
    ending: '黄昏金色海湾甲板大远景，呼应“看见蔚蓝的过去与未来”。',
    chapters: [
      {
        id: CH_ID,
        title: '第一幕 · 潮汐与深蓝记忆',
        scenes: [
          { id: 'sc-01', title: 'S01 潮汐序幕·海湾甲板', goal: '航拍建立博物馆双翼入海地标意象', eventIds: ['ev-open'], targetWords: 220 },
          { id: 'sc-02', title: 'S02 巨鲸悬影·中央大厅', goal: '18.5m 挑空一镜到底呈现空间尺度与人文温度', eventIds: ['ev-atrium'], targetWords: 260 },
          { id: 'sc-03', title: 'S03 亿年回响·远古海洋展厅', goal: '深蓝光影与化石微距展现 46 亿年海洋演化', eventIds: ['ev-ancient'], targetWords: 200 },
        ],
      },
    ],
    proposalIds: [],
  },
  chapters: [
    {
      id: CH_ID,
      no: 1,
      title: '第一幕 · 潮汐与深蓝记忆',
      scenes: [
        {
          id: 'sc-01',
          title: 'S01 潮汐序幕·海湾甲板',
          goal: '航拍建立博物馆双翼入海地标意象',
          placeId: 'p-deck',
          eventIds: ['ev-open'],
          textVersion: 1,
          words: 196,
          targetWords: 220,
          state: 'written',
          marks: [{ para: 0, from: 6, to: 12, kind: 'place' as any, refId: 'p-deck' }].filter(() => false),
          text: '清晨七点的渤海湾还覆着一层微凉薄雾。白色流线型展馆像一双展开的鲸翼，从海岸线轻轻探入平静水面。\n\n摄影指导陈远站在海湾观景甲板北端，指挥航拍机贴近海面三米低空滑过，随后缓缓拉升，让晨光在玻璃幕墙上划出一道柔和的琥珀色反光。',
        },
        {
          id: 'sc-02',
          title: 'S02 巨鲸悬影·中央大厅',
          goal: '18.5m 挑空一镜到底呈现空间尺度与人文温度',
          placeId: 'p-atrium',
          eventIds: ['ev-atrium'],
          textVersion: 1,
          words: 248,
          targetWords: 260,
          state: 'written',
          marks: [],
          text: '推开厚重的玻璃门，十八米半挑空的中央大厅瞬间把喧嚣隔绝在外。天窗洒下的漫射蓝光照亮悬吊在空中的巨型蓝鲸标本，仿佛整座展厅沉潜于安静的深海。\n\n策展人林汐缓步穿过中庭中轴线，在鲸骨投影边缘微微驻足仰望。摄影机以低机位斯坦尼康贴地跟拍，顺着她的视线缓缓上摇，将双层挑空环廊与巨鲸骨架收入同一幅电影画幅。',
        },
        {
          id: 'sc-03',
          title: 'S03 亿年回响·远古海洋展厅',
          goal: '深蓝光影与化石微距展现 46 亿年海洋演化',
          placeId: 'p-ancient',
          eventIds: ['ev-ancient'],
          textVersion: 1,
          words: 236,
          targetWords: 200,
          state: 'written',
          marks: [],
          text: '步入远古海洋展厅，环境照度骤然收敛。深蓝吸光墙面退成静谧背景，只有一束束精准切光落在三叶虫与鱼龙化石展柜之上。\n\n林汐轻声解说：“每一块岩石里的涟漪，都是几亿年前潮汐写下的日记。”滑轨横移掠过玻璃折射面，将她的侧影与远古海洋生物叠印在同一帧里。',
        },
      ],
    },
  ],
};

function makeWhitebox(placeId: string): Whitebox {
  if (placeId === 'p-ancient') {
    return {
      placeId,
      version: 1,
      updatedAt: isoAt(15),
      prims: [
        { id: 'wb-a1', kind: 'box', c: [0, 0, 0], s: [8.5, 1.1, 3.2], label: '鱼龙主化石展台', material: 'stone', color: '#2b3d52' },
        { id: 'wb-a2', kind: 'box', c: [-7.5, 0, -4.5], s: [3.2, 2.4, 1.2], label: '三叶虫玻璃展柜', material: 'tile', color: '#1f364d' },
        { id: 'wb-a3', kind: 'box', c: [7.5, 0, -4.5], s: [3.2, 2.4, 1.2], label: '海生爬行动物展墙', material: 'plaster', color: '#1b2b3d' },
        { id: 'wb-a4', kind: 'cylinder', c: [0, 0, 5.2], s: [1.4, 4.2, 0], label: '演化时间柱', material: 'stone', color: '#3b4f66' },
      ],
    };
  }
  if (placeId === 'p-deck') {
    return {
      placeId,
      version: 1,
      updatedAt: isoAt(15),
      prims: [
        { id: 'wb-d1', kind: 'box', c: [0, 0, -4.5], s: [34, 5.4, 4.0], label: '博物馆双翼白色立面', material: 'plaster', color: '#e9ecef' },
        { id: 'wb-d2', kind: 'box', c: [0, 0, 2.5], s: [36, 0.35, 8.0], label: '海湾亲水木栈道', material: 'wood', color: '#8d7b68' },
        { id: 'wb-d3', kind: 'box', c: [0, -0.3, 9.5], s: [44, 0.2, 8.0], label: '渤海湾水面', material: 'water', color: '#2b5876', outside: true },
      ],
    };
  }
  return {
    placeId,
    version: 1,
    updatedAt: isoAt(15),
    prims: [
      { id: 'wb-1', kind: 'box', c: [0, 7.6, 0], s: [16.0, 2.2, 3.4], label: '悬吊蓝鲸骨架标本', material: 'plaster', color: '#d9e6f2' },
      { id: 'wb-2', kind: 'box', c: [0, 0, -7.2], s: [24.0, 4.6, 3.8], label: '二层挑空环廊平台', material: 'stone', color: '#d4d0c8' },
      { id: 'wb-3', kind: 'box', c: [-11, 0, 2.4], s: [4.2, 1.1, 2.4], label: '中庭导览服务台', material: 'wood', color: '#7a6855' },
      { id: 'wb-4', kind: 'cylinder', c: [10.5, 0, 3.0], s: [1.6, 3.8, 0], label: '深海光影互动柱', material: 'tile', color: '#355c7d' },
    ],
  };
}

const BASE_SHOTS: Shot[] = [
  {
    id: 'sh-1',
    n: 1,
    workId: WORK_ID,
    sceneId: 'sc-02',
    para: 0,
    durationSec: 5,
    placeId: 'p-atrium',
    whiteboxVersion: 1,
    cast: [{ entityId: 'e-linxi', assetVersionId: null, at: [0, 0, 6.2], facing: 0, pose: 'walk', to: [0, 0, 1.5] }],
    camera: { eye: [-4.5, 1.35, 9.2], target: [0, 4.2, 0], fov: 32, end: { eye: [-1.8, 1.75, 5.2], target: [0, 6.2, -1.0] }, followEntityId: 'e-linxi', followMode: 'track', framing: 'left_third', damping: 0.72, dof: true, fstop: 2.8 },
    action: '林汐步入 18.5m 挑空中央大厅，低机位稳像前推并缓缓仰摇至悬吊蓝鲸骨架。',
    dialogue: '旁白（林汐）：推开这扇门，城市退后，深海浮现。',
    light: '天窗冷蓝漫射自然光（5600K），地面轻柔反射鲸影',
    sceneRefId: 'pref-atrium-1',
  },
  {
    id: 'sh-2',
    n: 2,
    workId: WORK_ID,
    sceneId: 'sc-02',
    para: 1,
    durationSec: 4,
    placeId: 'p-atrium',
    whiteboxVersion: 1,
    cast: [{ entityId: 'e-linxi', assetVersionId: null, at: [0, 0, 1.4], facing: -20, pose: 'stand' }],
    camera: { eye: [2.8, 1.6, 3.6], target: [0, 1.5, 1.2], fov: 42, end: { eye: [3.4, 1.7, 2.0], target: [0, 1.55, 1.0] }, followEntityId: 'e-linxi', followMode: 'look', framing: 'right_third', damping: 0.8, dof: true, fstop: 2.0 },
    action: '林汐在鲸骨投影边缘微微驻足仰望，中景弧线环绕展现眼神与空间纵深。',
    dialogue: null,
    light: '侧逆冷蓝轮廓光，背景二层挑空走廊柔焦虚化',
    sceneRefId: 'pref-atrium-1',
  },
  {
    id: 'sh-3',
    n: 3,
    workId: WORK_ID,
    sceneId: 'sc-02',
    para: 1,
    durationSec: 5,
    placeId: 'p-atrium',
    whiteboxVersion: 1,
    cast: [{ entityId: 'e-linxi', assetVersionId: null, at: [-2.2, 0, -2.5], facing: 45, pose: 'walk', to: [3.2, 0, -2.5] }],
    camera: { eye: [0, 8.8, 9.5], target: [0, 1.2, -1.5], fov: 38, end: { eye: [4.2, 7.6, 8.2], target: [2.4, 1.2, -2.2] }, framing: 'center', damping: 0.75, dof: true, fstop: 4.0 },
    action: '二层挑空环廊俯拍，人物沿中庭光束斜向穿行，建筑对称几何尽收眼底。',
    dialogue: '旁白（林汐）：四十六亿年的潮汐记忆，在此刻安静呼吸。',
    light: '高位穹顶天光切割出清晰斜向光带',
    sceneRefId: 'pref-atrium-1',
  },
];

const REPLAY_SHOT_4: Shot = {
  id: 'sh-4',
  n: 4,
  workId: WORK_ID,
  sceneId: 'sc-02',
  para: 1,
  durationSec: 6,
  placeId: 'p-atrium',
  whiteboxVersion: 1,
  cast: [
    { entityId: 'e-linxi', assetVersionId: null, at: [2.8, 0, -1.8], facing: 180, pose: 'stand' },
    { entityId: 'e-chenyuan', assetVersionId: null, at: [-1.8, 0, 2.2], facing: 15, pose: 'walk', to: [-0.8, 0, 0.8] },
  ],
  camera: { eye: [0.6, 2.2, 7.5], target: [1.5, 2.8, -2.0], fov: 28, end: { eye: [0, 5.4, 12.2], target: [0, 4.8, -1.5] }, framing: 'center', damping: 0.85, dof: true, fstop: 2.8 },
  action: '【10× 排镜新增】长焦慢拉后退镜：从林汐侧影平滑拉升至中央大厅蓝鲸全景，完成第一幕史诗收尾。',
  dialogue: '旁白（林汐）：看见蔚蓝的过去，也看见我们的未来。',
  light: '黄金时刻夕阳斜穿南幕墙，与中庭深蓝形成冷暖交响',
  sceneRefId: 'pref-atrium-1',
};

const DEMO_VAULT_ASSETS: VaultAsset[] = [
  {
    id: 'va-char-linxi',
    type: 'character',
    name: '林汐 · 青年海洋策展人',
    tags: ['策展人', '海洋博物馆', '纪实'],
    source: 'user',
    status: 'active',
    thumbUrl: IMG_LINXI,
    prompt: '国家海洋博物馆青年策展人，深蓝西装外套与白衬衫，35mm 电影纪实光影',
    files: [{ path: 'portrait.svg', url: IMG_LINXI, mime: 'image/svg+xml', bytes: 1420 }],
    refs: [],
    content: { type: 'character', refs: [{ path: 'portrait.svg', view: 'front', framing: 'medium' }] },
    updatedAt: isoAt(10),
  },
  {
    id: 'va-scene-atrium',
    type: 'scene',
    name: '中央大厅 · 深海蓝鲸穹顶',
    tags: ['建筑', '中庭', '挑空'],
    source: 'user',
    status: 'active',
    thumbUrl: IMG_ATRIUM,
    prompt: '18.5m 挑空中央大厅与等比蓝鲸骨架，天窗漫射冷蓝自然光',
    files: [{ path: 'atrium.svg', url: IMG_ATRIUM, mime: 'image/svg+xml', bytes: 1640 }],
    refs: [],
    content: { type: 'scene', refs: [{ path: 'atrium.svg', view: 'wide' }] },
    updatedAt: isoAt(12),
  },
  {
    id: 'va-cam-crane',
    type: 'camera',
    name: '斯坦尼康低机位仰摇推镜',
    tags: ['运镜', '一镜到底', '建筑空间'],
    source: 'user',
    status: 'active',
    thumbUrl: IMG_DECK,
    prompt: '低机位平稳前推并缓缓仰摇至穹顶蓝鲸标本',
    files: [],
    refs: [],
    content: {
      type: 'camera',
      keys: [
        { frame: 0, position: [-4.5, 1.35, 9.2], target: [0, 4.2, 0] },
        { frame: 120, position: [-1.8, 1.75, 5.2], target: [0, 6.2, -1.0] },
      ],
    },
    updatedAt: isoAt(12),
  },
];

const DEMO_MAP_CONFIG: MapConfig = {
  vector: {
    tilejson: 'https://tiles.openfreemap.org/planet',
    glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
    attribution: '© OpenMapTiles © OpenStreetMap contributors · OpenFreeMap',
  },
  satellite: null,
  contours: null,
  publicKey: null,
};

function createDemoVaultAdapter(): VaultAdapter {
  const assets = structuredClone(DEMO_VAULT_ASSETS);
  const toSummary = (a: VaultAsset): VaultSummary => ({
    id: a.id,
    type: a.type,
    name: a.name,
    tags: a.tags,
    source: a.source,
    status: a.status,
    thumbUrl: a.thumbUrl,
    updatedAt: a.updatedAt,
  });

  return {
    async vaultAssets(q) {
      const list = assets.filter((a) => (!q?.type || a.type === q.type) && (!q?.status || a.status === q.status));
      return { assets: list.map(toSummary) };
    },
    async vaultAsset(id) {
      const hit = assets.find((a) => a.id === id);
      if (!hit) throw new CreativeError('未找到资产', 'NOT_FOUND');
      return structuredClone(hit);
    },
    async vaultCreate(body) {
      const a: VaultAsset = {
        id: `va-${Date.now().toString(36)}`,
        type: body.content.type,
        name: body.name,
        tags: body.tags ?? [],
        source: 'user',
        status: 'active',
        thumbUrl: IMG_ATRIUM,
        prompt: body.prompt,
        files: [],
        refs: [],
        content: body.content,
        updatedAt: new Date().toISOString(),
      };
      assets.unshift(a);
      return structuredClone(a);
    },
    async vaultPatch(id, patch) {
      const i = assets.findIndex((a) => a.id === id);
      if (i < 0) throw new CreativeError('未找到资产', 'NOT_FOUND');
      assets[i] = { ...assets[i], ...patch, updatedAt: new Date().toISOString() } as VaultAsset;
      return structuredClone(assets[i]);
    },
    async vaultDelete(id) {
      const i = assets.findIndex((a) => a.id === id);
      if (i >= 0) assets[i].status = 'deleted';
      return { ok: true };
    },
    async vaultRestore(id) {
      const i = assets.findIndex((a) => a.id === id);
      if (i < 0) throw new CreativeError('未找到资产', 'NOT_FOUND');
      assets[i].status = 'active';
      return structuredClone(assets[i]);
    },
    async vaultRefToDossier(dossierId, vaultId) {
      return { assetId: `ref-${vaultId}`, versionId: 'v1', dossierId, vaultId } as any;
    },
    async vaultSearch() {
      return { local: assets.map((a) => ({ asset: toSummary(a), score: 0.92 })), web: [] } as any;
    },
    async vaultImportWeb() {
      return structuredClone(assets[0]);
    },
    async mesh2motionCatalog(): Promise<Catalog> {
      return { rigs: [] };
    },
    async mesh2motionCompile() {
      return structuredClone(assets[0]);
    },
    async vaultDecompose() {
      return { id: 'demo-decomp' };
    },
    async vaultTurnaround(assetId) {
      return { asset: await this.vaultAsset(assetId), cost: { value: 0, known: true } };
    },
    async vaultDecomposition() {
      return { id: 'demo-decomp', state: 'done', progress: { done: 1, total: 1 }, assets: [] } as any;
    },
    async vaultSources() {
      return { sources: [] };
    },
    async vaultFetchSource() {
      throw new CreativeError('演示模式不拉取外部视频', 'NOT_AVAILABLE');
    },
    async kimodoStatus(): Promise<KimodoStatus> {
      return {
        availableSkeletons: [],
        worker: 'stopped',
        activeSkeleton: null,
        reasons: { soma: '演示模式未挂载本机动作合成模型' },
      };
    },
    async synthesizeKimodoMotion() {
      throw new CreativeError('演示模式未挂载动作合成', 'KIMODO_UNAVAILABLE');
    },
    async resynthesizeKimodoMotion() {
      throw new CreativeError('演示模式未挂载动作合成', 'KIMODO_UNAVAILABLE');
    },
  };
}

export interface TourCreativeAdapter extends CreativeAdapter {
  triggerReplay: () => void;
  resetReplay: () => void;
}

export function createTourCreativeAdapter(dossierId: string): TourCreativeAdapter {
  const vault = createDemoVaultAdapter();
  let seq = 10;
  let replayTimers: ReturnType<typeof setTimeout>[] = [];
  let autonomy: AutonomyState = { mode: 'ask', budgetCny: 5, spentCny: 0.35, remainingCny: 4.65, enabledAt: null };
  const approvals: PaidApproval[] = [];
  const subs = new Set<(e: CreativeStreamEvent) => void>();

  let snap: WorldSnapshot = {
    world: {
      id: 'world-ocean',
      dossierId,
      title: PROJECT_TITLE,
      revision: 3,
      version: { latest: 1, draftChanges: 0 },
      basemap: { kind: 'blank', scaleKmPerUnit: null },
      artStyle: '纪实人文电影摄影，35mm 胶片质感、海洋博物馆深蓝穹顶自然光影、克制低饱和电影调色',
      timeSpan: { from: { t: 420, label: '07:00', certainty: 'exact' }, to: { t: 1050, label: '17:30', certainty: 'exact' } },
      calendars: [{ id: 'greg', name: '拍摄日程', kind: 'gregorian' }],
      network: { state: 'none', sources: [] },
    },
    entities: structuredClone(BASE_ENTITIES),
    relations: [
      { id: 'rel-1', a: 'e-linxi', b: 'e-chenyuan', label: '策展人与摄影指导搭档', origin: ORIGIN_AUTHOR, status: 'accepted' },
    ],
    events: structuredClone(BASE_EVENTS),
    modes: [{ id: 'm-walk', name: '展厅步行', kmPerHour: 4.5, network: 'any' }],
    rules: [
      { id: 'ru-1', text: '全部博物馆展厅严禁使用闪光灯，须依赖展厅原生冷暖混合顶光与自然天光。', machine: null, origin: ORIGIN_AUTHOR, status: 'accepted' },
      { id: 'ru-2', text: '蓝鲸标本悬吊高度 7.6m，斯坦尼康仰摇机位距地不超过 2.2m 以最大化穹顶压迫感。', machine: null, origin: ORIGIN_AUTHOR, status: 'accepted' },
    ],
    edits: [],
    legs: [],
    unmatched: [],
    proposals: [],
    check: structuredClone(BASE_CHECK),
    versions: [{ n: 1, at: isoAt(18), summary: '国家海洋博物馆宣传片 v1 · 3 大主展区 + 2 位角色 + 分场脚本', changes: 9 }],
    cursor: seq,
  };

  let work: Work = structuredClone(DEMO_WORK);
  let shots: Shot[] = structuredClone(BASE_SHOTS);
  let runEventsLog: { seq: number; action: string; payload: Record<string, any> }[] = [
    { seq: 1, action: 'user/message', payload: { id: 'm1', content: '帮我搭建《国家海洋博物馆宣传片》的世界观定妆墙、分场脚本和中央大厅 3D 白模分镜。' } },
    {
      seq: 2,
      action: 'assistant/message',
      payload: {
        message: {
          id: 'm2',
          content:
            '已完成《国家海洋博物馆宣传片》三面联动底座：\n- **01 世界**：建立「中央大厅·深海穹顶」「远古海洋展厅」「海湾观景甲板」3 座实测尺度空间与 2 位主创人物定妆卡；\n- **02 正文**：完成第一幕 3 场纪实分场脚本（680 字）；\n- **03 分镜**：搭建蓝鲸中庭 3D 白模舞台与 3 镜斯坦尼康运镜方案，可随时切面预览或触发 10× 排镜回放。',
        },
      },
    },
  ];

  const emit = (type: CreativeStreamEvent['type'], data: unknown) => {
    seq += 1;
    snap.cursor = seq;
    const ev = { seq, type, data } as CreativeStreamEvent;
    for (const fn of subs) fn(ev);
  };

  const clearTimers = () => {
    for (const t of replayTimers) clearTimeout(t);
    replayTimers = [];
  };

  /** 5-second fast-forward beat & shot progression replay. */
  const triggerReplay = () => {
    clearTimers();
    const at = (ms: number, fn: () => void) => replayTimers.push(setTimeout(fn, ms));

    // Reset to baseline 3 events / 3 shots so the 5s progression is visibly fresh
    snap.events = structuredClone(BASE_EVENTS);
    shots = structuredClone(BASE_SHOTS);
    snap.world.revision += 1;

    // t = 0ms: Focus on Central Atrium & Lin Xi
    emit('creative.focus', {
      runId: RUN_ID,
      mode: 'creative_companion',
      step: '校准中央大厅蓝鲸穹顶尺度',
      refs: [{ kind: 'entity', id: 'p-atrium' }, { kind: 'entity', id: 'e-linxi' }],
      progress: { done: 1, total: 4 },
      detail: '核对 36×22×18.5 m 空间净高与天窗漫射光方向',
    });

    // t = 1200ms: Focus on Ancient Ocean Hall + beat sync
    at(1200, () => {
      emit('creative.focus', {
        runId: RUN_ID,
        mode: 'creative_companion',
        step: '串联远古海洋化石长廊节拍',
        refs: [{ kind: 'entity', id: 'p-ancient' }, { kind: 'event', id: 'ev-ancient' }],
        progress: { done: 2, total: 4 },
        detail: '校验无闪光灯规范与 50mm 滑轨横移路径',
      });
    });

    // t = 2500ms: Add Golden-Hour Finale Event beat to World
    at(2500, () => {
      if (!snap.events.some((e) => e.id === EXTRA_FINALE_EVENT.id)) {
        snap.events = [...snap.events, structuredClone(EXTRA_FINALE_EVENT)];
      }
      snap.world.revision += 1;
      const applied: CreativeAppliedOp[] = [
        {
          op: 'event.add',
          event: {
            title: EXTRA_FINALE_EVENT.title,
            what: EXTRA_FINALE_EVENT.what,
            kind: EXTRA_FINALE_EVENT.kind,
            participants: EXTRA_FINALE_EVENT.participants,
            placeId: EXTRA_FINALE_EVENT.placeId,
            start: { ...EXTRA_FINALE_EVENT.start, input: '16:30' },
            end: { ...EXTRA_FINALE_EVENT.end, input: '17:30' },
            narrative: 'fact',
          },
          opId: `op-fin-${Date.now()}`,
          actor: 'agent',
          summary: '新增日落收官节拍「黄金时刻·望海双翼收官」',
          result: { event: EXTRA_FINALE_EVENT },
        },
      ];
      emit('creative.op', { revision: snap.world.revision, applied });
      emit('creative.focus', {
        runId: RUN_ID,
        mode: 'creative_companion',
        step: '写入海湾甲板黄昏收官节拍',
        refs: [{ kind: 'entity', id: 'p-deck' }, { kind: 'event', id: 'ev-finale' }],
        progress: { done: 3, total: 4 },
      });
    });

    // t = 3800ms: Add Shot #4 to Storyboard
    at(3800, () => {
      if (!shots.some((s) => s.id === REPLAY_SHOT_4.id)) {
        shots = [...shots, structuredClone(REPLAY_SHOT_4)];
      }
      emit('creative.shot', { workId: WORK_ID, sceneId: 'sc-02', shots: structuredClone(shots) });
      emit('creative.focus', {
        runId: RUN_ID,
        mode: 'creative_companion',
        step: '生成镜 4 · 蓝鲸全景慢拉收尾',
        refs: [{ kind: 'entity', id: 'p-atrium' }],
        progress: { done: 4, total: 4 },
        detail: '28mm 长焦后退升格，已通过空间与规则碰撞检测',
      });
    });

    // t = 5000ms: Final clean check + focus done
    at(CREATIVE_REPLAY_DURATION_MS, () => {
      snap.check = { ...BASE_CHECK, id: `chk-${Date.now()}`, at: new Date().toISOString(), revision: snap.world.revision };
      emit('creative.check', snap.check);
      emit('creative.focus', {
        runId: RUN_ID,
        mode: 'creative_companion',
        step: '完成排镜与一致性检查',
        refs: [{ kind: 'entity', id: 'p-atrium' }],
        done: true,
      });
    });
  };

  const resetReplay = () => {
    clearTimers();
    snap.events = [...structuredClone(BASE_EVENTS), structuredClone(EXTRA_FINALE_EVENT)];
    shots = [...structuredClone(BASE_SHOTS), structuredClone(REPLAY_SHOT_4)];
  };

  // Start with full rich state (including finale beat & 4 shots) so Takeover mode feels complete immediately
  resetReplay();

  return {
    kind: 'live',
    dossierId,
    vault,
    triggerReplay,
    resetReplay,
    async works() {
      return [structuredClone(work)];
    },
    async work() {
      return structuredClone(work);
    },
    async createWork(title, targetWords) {
      work = { ...structuredClone(work), id: `work-${Date.now().toString(36)}`, title, targetWords: targetWords ?? 1200, revision: 1 };
      return structuredClone(work);
    },
    async workOps(_id, _baseRev, ops) {
      work = { ...work, revision: work.revision + 1 };
      for (const op of ops) {
        if (op.op === 'text.set') {
          for (const ch of work.chapters) {
            for (const sc of ch.scenes) {
              if (sc.id === op.sceneId) {
                sc.text = op.text;
                sc.textVersion += 1;
                sc.words = op.text.replace(/\s+/g, '').length;
              }
            }
          }
        }
      }
      return { revision: work.revision, work: structuredClone(work) };
    },
    async proposals() {
      return { proposals: [] as Proposal[], nextCursor: null };
    },
    async generate(id, req) {
      return { id: 'demo-gen', workId: id, sceneIds: req.sceneIds, done: req.sceneIds, state: 'done', cost: { value: 0, known: true } };
    },
    async generation(id, job) {
      return { id: job, workId: id, sceneIds: [], done: [], state: 'done', cost: { value: 0, known: true } };
    },
    async importText(id) {
      return { id: 'demo-imp', workId: id, state: 'done', chapters: { total: 1, done: 1 }, proposals: 0, cost: { value: 0, known: true } };
    },
    async importPreview(_id, text) {
      return { chapters: [{ index: 0, title: '导入章节', chars: text.length, paragraphs: 2, preview: text.slice(0, 120) }] };
    },
    async importJob(id) {
      return { id, workId: WORK_ID, state: 'done', chapters: { total: 1, done: 1 }, proposals: 0, cost: { value: 0, known: true } };
    },
    async exportWork() {},
    async models() {
      return {
        default: 'deepseek-v4.1-flash',
        groups: [
          {
            provider: 'opencode',
            label: 'OpenCode Go',
            models: [{ id: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash', reasoning: true, tier: 'mid' }],
          },
        ],
      };
    },
    async modelPrefs() {
      return { prefs: { companion: 'deepseek-v4.1-flash', blender: 'deepseek-v4.1-flash' } };
    },
    async setModelPref() {
      return { ok: true };
    },
    async startAssistant() {
      return { id: RUN_ID };
    },
    async companionTurn(body) {
      const nextSeq = runEventsLog.length + 1;
      runEventsLog.push(
        { seq: nextSeq, action: 'user/message', payload: { id: `u-${nextSeq}`, content: body.query } },
        {
          seq: nextSeq + 1,
          action: 'assistant/message',
          payload: {
            message: {
              id: `a-${nextSeq + 1}`,
              content: `已收到你的导演指令「${body.query.slice(0, 32)}」（演示模式）。你可以切换左侧「世界 / 正文 / 分镜 / 素材」检查国家海洋博物馆全案。`,
            },
          },
        },
      );
      return { id: RUN_ID, role: 'companion', reused: true };
    },
    async assistantAutonomy() {
      return { runId: RUN_ID, autonomy: structuredClone(autonomy), approvals: structuredClone(approvals) };
    },
    async setAssistantAutonomy(body) {
      autonomy = {
        ...autonomy,
        mode: body.mode,
        ...(body.budgetCny ? { budgetCny: body.budgetCny, remainingCny: Math.max(0, body.budgetCny - autonomy.spentCny) } : {}),
        enabledAt: body.mode === 'auto' ? new Date().toISOString() : autonomy.enabledAt,
      };
      return { runId: RUN_ID, autonomy: structuredClone(autonomy), approvals: structuredClone(approvals) };
    },
    async decidePaidApproval(approvalId) {
      const hit = approvals.find((a) => a.id === approvalId) ?? {
        id: approvalId,
        runId: RUN_ID,
        tool: 'demo',
        title: '演示确认',
        detail: '',
        estimatedMaxCny: 0,
        args: {},
        status: 'executed' as const,
        createdAt: new Date().toISOString(),
      };
      return { runId: RUN_ID, autonomy: structuredClone(autonomy), approval: hit };
    },
    async sayAssistant(_id, query) {
      await this.companionTurn({ query });
      return { id: RUN_ID, state: 'completed' };
    },
    async preview(proposalId) {
      return {
        proposalId,
        baseRevision: snap.world.revision,
        added: { entities: [], events: [], relations: [], rules: [] },
        changed: [],
        removed: [],
        legs: [],
        tracks: [],
        conflictsNew: [],
        conflictsGone: [],
        unresolved: [],
      };
    },
    async judgeRules() {
      return { judged: snap.rules.length, skipped: 0, cost: { value: 0, known: true }, check: structuredClone(snap.check!) };
    },
    async browserOpen() {
      return { ok: true };
    },
    async browserSites() {
      return { sites: [] };
    },
    async browserClear() {
      return { ok: true };
    },
    async whitebox(placeId) {
      return makeWhitebox(placeId);
    },
    async shots(workId, sceneId) {
      const cut: SceneCut = { workId, sceneId, shots: shots.map((s) => ({ shotId: s.id, takeId: null })), file: null };
      return { shots: structuredClone(shots), cut, takes: [] };
    },
    async drawTake(shotId, req) {
      return {
        id: `tk-${Date.now()}`,
        shotId,
        n: 1,
        createdAt: new Date().toISOString(),
        state: 'saved',
        url: null,
        posterUrl: IMG_ATRIUM,
        durationSec: req.durationSec ?? 5,
        resolution: req.resolution ?? '720p',
        basis: { shotHash: 'demo', whiteboxVersion: 1, refImages: [], previewId: null, mode: 'reference_image_only', prompt: '海洋博物馆演示分镜' },
        provider: 'demo',
        model: 'demo-director',
        cost: { value: 0, known: true },
      };
    },
    async retryTake() {
      return { ok: true };
    },
    async takeRefs(shotId): Promise<TakeRefs> {
      const sh = shots.find((s) => s.id === shotId) ?? shots[0];
      const place = snap.entities.find((e) => e.id === sh?.placeId) ?? snap.entities[0];
      const thumb = place.place?.refs?.[0]?.url ?? IMG_ATRIUM;
      return {
        artStyle: snap.world.artStyle ?? null,
        refs: [
          { index: 1, kind: 'character', entityId: 'e-linxi', thumbUrl: IMG_LINXI },
          { index: 2, kind: 'scene', entityId: place.id, thumbUrl: thumb },
        ],
        cast: [
          { entityId: 'e-linxi', name: '林汐', inFrame: true, source: 'portrait', vaultAssetId: null, thumbs: [{ index: 1, thumbUrl: IMG_LINXI }] },
        ],
        scene: {
          placeName: place.name,
          source: 'place_ref',
          vaultAssetId: null,
          sceneRefId: place.place?.refs?.[0]?.id ?? null,
          thumbUrl: thumb,
          sceneCandidates: (place.place?.refs ?? []).map((r) => ({
            refId: r.id,
            thumbUrl: r.url ?? thumb,
            caption: r.caption,
            architectureNotes: r.architectureNotes ?? null,
          })),
        },
      };
    },
    async selectTake() {
      return { ok: true };
    },
    async cutScene(sceneId) {
      return { workId: WORK_ID, sceneId, shots: shots.map((s) => ({ shotId: s.id, takeId: null })), file: null };
    },
    async uploadPreview() {
      return { previewId: 'demo-prev', url: '', posterUrl: IMG_ATRIUM };
    },
    async asset(entityId) {
      const url = entityId === 'e-chenyuan' ? IMG_CHENYUAN : IMG_LINXI;
      return {
        id: `pa-${entityId}`,
        entityId,
        selectedVersionId: 'v1',
        versions: [
          {
            id: 'v1',
            n: 1,
            createdAt: isoAt(5),
            basis: { revision: 1, look: '纪实电影造型', artStyle: snap.world.artStyle ?? null },
            views: { portrait: { state: 'saved', url, width: 640, height: 400 } },
            provider: 'demo',
            model: 'demo-art',
            cost: { value: 0, known: true },
          },
        ],
      };
    },
    async drawAsset(entityId) {
      const a = await this.asset(entityId);
      return { asset: a, version: a.versions[0] };
    },
    async assetVersion() {
      return { ok: true };
    },
    async selectAsset() {
      return { ok: true };
    },
    async runs() {
      return { runs: [{ id: RUN_ID, mode: 'creative_companion', state: 'completed' }] };
    },
    async runEvents(_id, after) {
      return { events: runEventsLog.filter((e) => e.seq > after), hasMore: false };
    },
    async runState() {
      return { state: 'completed' };
    },
    async load() {
      return structuredClone(snap);
    },
    async ops(_baseRevision, ops: CreativeOp[]) {
      snap.world.revision += 1;
      for (const op of ops) {
        if (op.op === 'world.set') {
          snap.world = { ...snap.world, ...op.patch };
        } else if (op.op === 'shot.update') {
          shots = shots.map((s) => (s.id === op.id ? { ...s, ...op.patch } : s));
        }
      }
      return { revision: snap.world.revision, applied: [], check: structuredClone(snap.check!) };
    },
    async undoWorld() {
      return { revision: snap.world.revision, check: structuredClone(snap.check!) };
    },
    async tracks() {
      return { tracks: [], legs: [] };
    },
    async editsAt() {
      return { type: 'FeatureCollection', features: [] };
    },
    async networkGeo() {
      return { type: 'FeatureCollection', features: [] };
    },
    async check() {
      return structuredClone(snap.check!);
    },
    async importNetwork() {
      return { jobId: 'demo-net' };
    },
    async uploadAsset() {
      return { assetId: 'demo-ast' };
    },
    async assetGeo() {
      return { type: 'FeatureCollection', features: [] };
    },
    async paintBasemap() {
      return { revision: snap.world.revision, fileId: 'demo', url: IMG_DECK, cost: { value: 0, known: true } };
    },
    async placeMap(placeId) {
      const p = snap.entities.find((e) => e.id === placeId);
      return {
        map: {
          name: p?.name ?? '展厅平面',
          kind: 'fictional',
          bounds: [-20, -15, 20, 15],
          scaleKnown: true,
          source: 'derived',
          layers: { land: null, water: null, relief: null, labels: null, roads: null, image: null },
          credit: null,
          arts: [],
        },
      };
    },
    async conceptArt(target, description, style) {
      return {
        revision: snap.world.revision,
        art: { id: `art-${Date.now()}`, target, description, style: style ?? null, image: IMG_ATRIUM, createdAt: new Date().toISOString(), cost: { value: 0, known: true } },
        url: IMG_ATRIUM,
        cost: { value: 0, known: true },
      };
    },
    async selectArt() {
      return { revision: snap.world.revision };
    },
    async saveVersion(summary) {
      const n = snap.versions.length + 1;
      const v = { n, at: new Date().toISOString(), summary, changes: 2 };
      snap.versions = [v, ...snap.versions];
      snap.world.version = { latest: n, draftChanges: 0 };
      return v;
    },
    async version(n) {
      return snap.versions.find((v) => v.n === n) ?? snap.versions[0];
    },
    async draftDiff() {
      return { items: [] };
    },
    async impact(from, to) {
      return { fromVersion: from, toVersion: to, items: [], maybeScan: { state: 'done', cost: { value: 0, known: true } } };
    },
    async impactScan() {
      return { state: 'done', cost: { value: 0, known: true } };
    },
    async effective() {
      return structuredClone(snap);
    },
    async mapConfig() {
      return DEMO_MAP_CONFIG;
    },
    async assetTree(): Promise<AssetTree> {
      return {
        folders: [{ id: 'f-root', path: '国家海洋博物馆/', parentId: null, depth: 1, count: 2 }],
        assets: [
          {
            id: 'da-1',
            dossierId,
            folderId: 'f-root',
            kind: 'image',
            name: '中央大厅·深海穹顶参考图',
            status: 'active',
            usedBy: 2,
            current: { versionId: 'v1', n: 1, url: IMG_ATRIUM, createdAt: isoAt(5) },
          },
          {
            id: 'da-2',
            dossierId,
            folderId: 'f-root',
            kind: 'image',
            name: '林汐·策展人定妆立绘',
            status: 'active',
            usedBy: 3,
            current: { versionId: 'v1', n: 1, url: IMG_LINXI, createdAt: isoAt(6) },
          },
        ],
      } as unknown as AssetTree;
    },
    async assetDetail(assetId) {
      return {
        id: assetId,
        dossierId,
        kind: 'image',
        name: '海洋博物馆演示资产',
        status: 'active',
        versions: [{ versionId: 'v1', n: 1, url: IMG_ATRIUM, createdAt: isoAt(5) }],
      } as any;
    },
    async setAssetCurrent() {
      return { ok: true };
    },
    async deleteAsset() {
      return { ok: true };
    },
    async restoreAsset() {
      return { ok: true };
    },
    async commands(): Promise<{ commands: KernelCommand[] }> {
      return { commands: [] };
    },
    subscribe(_after, on) {
      subs.add(on);
      return () => {
        subs.delete(on);
      };
    },
  };
}
