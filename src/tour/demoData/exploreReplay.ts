// Walkthrough Demo Mode — Explore Studio (EXPL) LiveExplore Adapter + 10× Fast-Forward Replay
// Zero live backend requests, zero API cost, Dalian Winter Coastline Showcase (大连冬季海岸线旅拍).
import type {
  AppliedOp,
  BuildingScene,
  CanvasObject,
  ExplorePlan,
  LngLat,
  Op,
  Profile,
  RefImage,
  RouteLeg,
  Stop,
  WeatherHour,
  WeatherView,
} from '../../../packages/contracts/src/explore';
import { createMemoryReview } from '../../components/workbenches/explore/live/memoryReview';
import {
  ExploreError,
  type ChatItem,
  type ExploreAdapter,
  type ExploreEvent,
  type ExploreSnapshot,
  type MapConfig,
} from '../../components/workbenches/explore/live/adapter';

export const EXPLORE_REPLAY_DURATION_MS = 5000;

const DAY = '2026-12-26';
const iso = (hhmm: string) => `${DAY}T${hhmm}:00+08:00`;

function svgCard(title: string, subtitle: string, bg1: string, bg2: string, accent: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400" viewBox="0 0 640 400">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${bg1}"/><stop offset="100%" stop-color="${bg2}"/></linearGradient></defs>
    <rect width="640" height="400" fill="url(#g)"/>
    <path d="M0 290 Q160 245 320 278 T640 260 L640 400 L0 400 Z" fill="#141213" opacity="0.22"/>
    <circle cx="520" cy="96" r="34" fill="${accent}" opacity="0.82"/>
    <rect x="34" y="34" width="116" height="24" rx="2" fill="#141213" opacity="0.72"/>
    <text x="46" y="50" fill="#fbfbf9" font-family="sans-serif" font-size="11" font-weight="700" letter-spacing="1.4">DALIAN · SPOT</text>
    <text x="36" y="328" fill="#fbfbf9" font-family="sans-serif" font-size="28" font-weight="700">${title}</text>
    <text x="36" y="358" fill="#e6e2da" font-family="sans-serif" font-size="14">${subtitle}</text>
  </svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

const DEMO_REFS: RefImage[] = [
  {
    id: 'ref-gd5',
    origin: 'web',
    kind: 'same-spot',
    stopId: 's-gd5',
    image: { src: svgCard('港东五街 · 巨轮过街', '70–200mm 长焦压缩 · 07:30 顺侧光', '#334e68', '#9fb3c8', '#ff7a1a'), w: 640, h: 400 },
    author: 'Swarm 实拍归档',
    platform: 'Evidence Pack',
  },
  {
    id: 'ref-xh',
    origin: 'web',
    kind: 'same-spot',
    stopId: 's-xh',
    image: { src: svgCard('星海公园 · 跨海大桥', '35–85mm 低机位礁石前景 · 冬季清透海天', '#1f3a52', '#7da2b8', '#f6ad55'), w: 640, h: 400 },
    author: 'Swarm 实拍归档',
    platform: 'Evidence Pack',
  },
  {
    id: 'ref-dfsc',
    origin: 'web',
    kind: 'same-spot',
    stopId: 's-dfsc',
    image: { src: svgCard('东方水城 · 运河石桥', '50–85mm 欧式拱廊倒影 · 午后柔和侧光', '#4a5568', '#cbd5e0', '#ff7a1a'), w: 640, h: 400 },
    author: 'Swarm 实拍归档',
    platform: 'Evidence Pack',
  },
  {
    id: 'ref-bcd',
    origin: 'web',
    kind: 'same-spot',
    stopId: 's-bcd',
    image: { src: svgCard('棒棰岛 · 日落金时刻海岸', '35–85mm 逆光轮廓 · 16:00 金色低角度日光', '#2c3e50', '#d97742', '#ff7a1a'), w: 640, h: 400 },
    author: 'Swarm 实拍归档',
    platform: 'Evidence Pack',
  },
];

const DALIAN_STOPS: Stop[] = [
  {
    id: 's-gd5',
    kind: 'spot',
    state: 'confirmed',
    name: '港东五街',
    geometry: { type: 'Point', coordinates: [121.6746, 38.9228] },
    day: DAY,
    window: { start: iso('07:30'), end: iso('08:50') },
    reason: '坡道尽头直面渤海湾航道，长焦压缩大型邮轮穿行楼宇间的标志性画面',
    facing: 18,
    focal: [70, 200],
    refs: ['ref-gd5'],
    source: 'agent',
    travelMode: 'driving',
    detail: {
      composition: '站在坡顶人行道安全区，200mm 竖构图将两侧高楼压成天然画框，底部留出斑马线行人比例。',
      guidance: [
        { id: 'gd-1', text: '沿人行道慢步向坡下走，回头看镜头', pose: 'walk' },
        { id: 'gd-2', text: '侧身扶围栏望向海面，大衣下摆随风扬起', pose: 'lean' },
      ],
      settings: { focalMm: 135, aperture: 2.8, shutterS: 1 / 800, iso: 200, snapshot: { body: 'Sony A7R5', lens: '70-200mm f/2.8 GM II' } },
      outfit: { palette: ['#1f2937', '#d6d3d1', '#b45309'], notes: '深色羊绒大衣配暖焦糖色围巾，与冷蓝海面形成冷暖对比' },
      rules: [
        { text: '严禁占用机动车道拍摄，须在两侧安全人行道机位取景', source: { name: '大连交警现场指引' } },
        { text: '冬季晨间海风 4–5 级，长焦手持建议快门不低于 1/800s', source: { name: '中国天气网·大连站' } },
      ],
      fallback: '若海面起雾能见度低于 1 km，转入邻近东港威尼斯建筑拱廊拍近景人像。',
    },
  },
  {
    id: 's-xh',
    kind: 'spot',
    state: 'confirmed',
    name: '星海公园',
    geometry: { type: 'Point', coordinates: [121.5649, 38.8781] },
    day: DAY,
    window: { start: iso('10:15'), end: iso('11:45') },
    reason: '西侧礁石平台正对星海湾跨海大桥与冬日海鸥群，中午前侧顺光海水通透',
    facing: 155,
    focal: [35, 85],
    refs: ['ref-xh'],
    source: 'agent',
    travelMode: 'driving',
    detail: {
      composition: '低机位贴近海岸护栏，35mm 纳入跨海大桥双层悬索曲线，85mm 抓拍海鸥掠过肩头的动态瞬间。',
      guidance: [
        { id: 'xh-1', text: '面向大桥侧逆光站定，抬手整理围巾', pose: 'scarf' },
        { id: 'xh-2', text: '双手插袋沿木栈道走过，自然微笑', pose: 'pockets' },
      ],
      settings: { focalMm: 85, aperture: 2.0, shutterS: 1 / 1000, iso: 160, snapshot: { body: 'Sony A7R5', lens: '85mm f/1.4 GM' } },
      rules: [
        { text: '跨海大桥上层严禁行人滞留，须在星海公园滨海步道取景', source: { name: '星海湾景区公告' } },
        { text: '海边阵风达 6 级，三脚架需挂摄影包配重防倾倒', source: { name: '实拍经验库' } },
      ],
      fallback: '阵风超 7 级时退至星海广场下沉连廊及百年城雕背风侧拍摄。',
    },
  },
  {
    id: 's-dfsc',
    kind: 'area',
    state: 'confirmed',
    name: '东方水城',
    geometry: {
      type: 'Polygon',
      coordinates: [[[121.6778, 38.9278], [121.6822, 38.9278], [121.6822, 38.9252], [121.6778, 38.9252], [121.6778, 38.9278]]],
    },
    day: DAY,
    window: { start: iso('13:30'), end: iso('15:00') },
    reason: '欧式运河石桥与浅暖色建筑立面天然挡风，午后斜射侧光在墙面形成干净几何光影',
    facing: 215,
    focal: [50, 85],
    refs: ['ref-dfsc'],
    source: 'agent',
    travelMode: 'driving',
    detail: {
      composition: '利用石桥拱洞做前景框景，避开午后人流主街，取运河北岸安静水面拍对称倒影。',
      guidance: [
        { id: 'df-1', text: '靠在石桥栏杆回头看镜头，留出运河纵深', pose: 'look-back' },
        { id: 'df-2', text: '坐在临水台阶上，手轻搭膝盖', pose: 'sit' },
      ],
      settings: { focalMm: 50, aperture: 1.8, shutterS: 1 / 640, iso: 100, snapshot: { body: 'Sony A7R5', lens: '50mm f/1.4 GM' } },
      rules: [
        { text: '非商业旅拍个人手持相机免预约；禁止起飞无人机（临近东港禁飞区）', source: { name: '东港水城管理规范' } },
      ],
      fallback: '降温或降雪时转入水城临河欧式拱廊及二楼落地窗咖啡馆内景。',
    },
  },
  {
    id: 's-bcd',
    kind: 'spot',
    state: 'confirmed',
    name: '棒棰岛',
    geometry: { type: 'Point', coordinates: [121.7168, 38.8879] },
    day: DAY,
    window: { start: iso('15:40'), end: iso('17:00') },
    reason: '滨海路东端松林与砾石海湾，日落金色时刻（15:55–16:40）海面泛起冷暖交织晚霞',
    facing: 250,
    focal: [35, 85],
    refs: ['ref-bcd'],
    source: 'agent',
    travelMode: 'driving',
    detail: {
      composition: '16:10 切 85mm 拍日落逆光发丝光与海面金波；16:45 蓝调时刻切 35mm 拍礁石与远处灯塔剪影。',
      guidance: [
        { id: 'bc-1', text: '迎着金色余晖缓步走过砾石滩，自然望向远海', pose: 'walk' },
      ],
      settings: { focalMm: 85, aperture: 1.8, shutterS: 1 / 500, iso: 320, snapshot: { body: 'Sony A7R5', lens: '85mm f/1.4 GM' } },
      rules: [
        { text: '冬季景区 16:30 停止售票入园，务必在 15:40 前进入海滩', source: { name: '棒棰岛景区开放时间' } },
        { text: '海边日落后体感降至 -4°C，提前准备备用电池贴暖宝宝', source: { name: '冬季海岸拍摄实测' } },
      ],
      fallback: '海面风浪过大时改为宾馆松林坡道逆光林荫人像，避开正面海风。',
    },
  },
];

const DALIAN_ROUTES: RouteLeg[] = [
  {
    from: 's-gd5',
    to: 's-xh',
    mode: 'driving',
    geometry: {
      type: 'LineString',
      coordinates: [
        [121.6746, 38.9228],
        [121.648, 38.914],
        [121.612, 38.902],
        [121.584, 38.889],
        [121.5649, 38.8781],
      ],
    },
    distanceM: 12400,
    durationS: 1500,
    source: { name: '大连滨海路演示路网' },
  },
  {
    from: 's-xh',
    to: 's-dfsc',
    mode: 'driving',
    geometry: {
      type: 'LineString',
      coordinates: [
        [121.5649, 38.8781],
        [121.596, 38.896],
        [121.635, 38.912],
        [121.664, 38.922],
        [121.6798, 38.9265],
      ],
    },
    distanceM: 13100,
    durationS: 1620,
    source: { name: '大连滨海路演示路网' },
  },
  {
    from: 's-dfsc',
    to: 's-bcd',
    mode: 'driving',
    geometry: {
      type: 'LineString',
      coordinates: [
        [121.6798, 38.9265],
        [121.693, 38.914],
        [121.706, 38.901],
        [121.7168, 38.8879],
      ],
    },
    distanceM: 7600,
    durationS: 960,
    source: { name: '大连滨海路演示路网' },
  },
];

function makeWeatherHours(windBoost = 0): WeatherHour[] {
  const slots: [string, number, number, number, number][] = [
    ['07:00', 18, 5, 4.8 + windBoost, -1],
    ['09:00', 15, 5, 5.2 + windBoost, 1],
    ['11:00', 12, 8, 5.6 + windBoost, 3],
    ['13:00', 10, 5, 4.9 + windBoost, 4],
    ['15:00', 14, 10, 5.4 + windBoost, 3],
    ['16:00', 20, 12, 6.1 + windBoost, 1],
    ['17:00', 22, 10, 6.4 + windBoost, -1],
  ];
  return slots.map(([hhmm, cloud, precipProb, wind, temp]) => ({
    at: iso(hhmm),
    cloud,
    precipProb,
    precipMm: 0,
    wind: Number(wind.toFixed(1)),
    gust: Number((wind + 2.4).toFixed(1)),
    temp,
  }));
}

function makeWeatherView(stops: Stop[], windBoost = 0): WeatherView {
  const hours = makeWeatherHours(windBoost);
  return {
    state: 'ok',
    byStop: stops.map((s) => ({
      stopId: s.id,
      at: (s.geometry.type === 'Point' ? s.geometry.coordinates : [121.6798, 38.9265]) as LngLat,
      hours,
      state: 'ok',
    })),
    destination: { at: [121.645, 38.905], hours },
    fetchedAt: new Date().toISOString(),
    source: { name: '中央气象台 · 大连冬季海岸（演示快照）' },
    nextCheckAt: iso('16:00'),
  };
}

const DEMO_PROFILES: Profile[] = [
  {
    id: 'pr-model-1',
    type: 'model',
    revision: 1,
    name: '苏晴（冬季人像）',
    height: 168,
    style: '清冷电影感 / 纪实自然',
    wardrobe: '炭黑羊绒长款大衣、浅灰围巾、复古皮靴',
  },
  {
    id: 'pr-gear-1',
    type: 'gear',
    revision: 1,
    name: 'Sony A7R5 + 35/85/70-200mm GM II',
    kind: 'lens',
    focal: [35, 200],
    aperture: 1.4,
    notes: '冬季防风配重脚架 + 3 块低温备用电池',
  },
  {
    id: 'pr-place-1',
    type: 'place',
    revision: 1,
    name: '港东五街坡顶机位',
    at: [121.6746, 38.9228],
    radiusM: 120,
    standpoint: '东侧人行道第二根路灯杆旁',
    observedOn: '2026-12-10',
    season: '冬',
    timeOfDay: '清晨 07:45',
    text: '早班轮船 08:15 左右入画，提前 20 分钟占坡顶右侧安全区，避免逆光眩光。',
    evidence: { photoIds: [], dossierId: 'demo-expl' },
    confirmedBy: 'user',
  },
];

// Clean MapLibre vector config via OpenFreeMap (ZERO /backend/v1/explore/map-config 401 calls!)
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

function makeFullSnapshot(dossierId: string): ExploreSnapshot {
  const plan: ExplorePlan = {
    dossierId,
    revision: 4,
    state: 'ready',
    destination: { name: '大连', center: [121.645, 38.905], timezone: 'Asia/Shanghai' },
    days: [DAY],
    kinds: ['portrait', 'landscape'],
    feel: {
      refIds: DEMO_REFS.map((r) => r.id),
      observations: [
        { aspect: 'light', text: '冬季北方海岸低角度斜射日光，海面冷蓝与落日琥珀金形成高对比层次' },
        { aspect: 'composition', text: '长焦压缩城市海景（港东五街）与广角海岸线纵深（星海/棒棰岛）交替节奏' },
      ],
      guesses: [
        { aspect: 'time', text: '最佳出片窗口集中在 07:30–08:50 与 15:40–16:50' },
        { aspect: 'focal', text: '核心焦段覆盖 35mm / 85mm / 135–200mm' },
      ],
    },
    people: [{ profileId: 'pr-model-1', revision: 1, data: DEMO_PROFILES[0] }],
    gear: [{ profileId: 'pr-gear-1', revision: 1, data: DEMO_PROFILES[1] }],
    stops: structuredClone(DALIAN_STOPS),
    routes: structuredClone(DALIAN_ROUTES),
    conflicts: [],
    updatedAt: new Date().toISOString(),
  };
  return {
    plan,
    canvas: [
      {
        id: 'cv-wind-note',
        kind: 'note',
        geometry: { type: 'Point', coordinates: [121.632, 38.898] },
        text: '滨海路西北风 5 级 · 午后转东方水城避风',
        author: 'agent',
        createdAt: iso('07:00'),
      },
    ],
    refs: structuredClone(DEMO_REFS),
    lastViewport: { center: [121.645, 38.904], zoom: 11.4, bearing: 0, pitch: 20 },
    basemap: 'vector',
  };
}

export interface TourExploreAdapter extends ExploreAdapter {
  triggerReplay: () => void;
  resetReplay: () => void;
}

export function createTourExploreAdapter(dossierId: string): TourExploreAdapter {
  let snap = makeFullSnapshot(dossierId);
  let weatherView = makeWeatherView(snap.plan.stops, 0);
  let seqId = 200;
  let replayTimers: ReturnType<typeof setTimeout>[] = [];
  const profiles = structuredClone(DEMO_PROFILES);
  const subs = new Set<(e: ExploreEvent) => void>();
  const chatListeners = new Set<(items: ChatItem[], busy: boolean) => void>();
  let chatItems: ChatItem[] = [
    { id: 'c0', kind: 'user', text: '帮我规划「大连冬季海岸线旅拍」：涵盖港东五街、星海公园、东方水城与棒棰岛，核验光线、海风和拍摄限制。' },
    {
      id: 'c1',
      kind: 'agent',
      text: '已完成 **大连冬季海岸线 4 站顺光避风动线**（港东五街 → 星海公园 → 东方水城 → 棒棰岛）：清晨 07:30 拍巨轮过街，午后退入东方水城避西北风，15:40 抢拍棒棰岛金色日落。',
    },
    { id: 'c2', kind: 'stops', stopIds: DALIAN_STOPS.map((s) => s.id) },
  ];

  const emit = (ev: ExploreEvent) => {
    for (const fn of subs) fn(ev);
  };
  const emitChat = (busy = false) => {
    for (const fn of chatListeners) fn(chatItems.slice(), busy);
  };
  const nextId = (prefix: string) => `${prefix}-${++seqId}`;

  const clearTimers = () => {
    for (const t of replayTimers) clearTimeout(t);
    replayTimers = [];
  };

  function applyOp(op: Op): AppliedOp['result'] {
    const p = snap.plan;
    switch (op.op) {
      case 'stop.add': {
        const st = { ...op.stop, id: nextId('s'), state: op.stop.state ?? 'candidate', source: 'user' } as Stop;
        snap.plan = { ...p, stops: [...p.stops, st] };
        return { stop: st };
      }
      case 'stop.update': {
        const cur = p.stops.find((s) => s.id === op.id);
        if (!cur) return {};
        const st = { ...cur, ...op.patch, id: op.id } as Stop;
        snap.plan = { ...p, stops: p.stops.map((s) => (s.id === op.id ? st : s)) };
        return { stop: st };
      }
      case 'stop.remove':
        snap.plan = { ...p, stops: p.stops.filter((s) => s.id !== op.id) };
        return { removedStopId: op.id };
      case 'stop.confirm': {
        const stops = p.stops.map((s) => (op.ids.includes(s.id) ? { ...s, state: 'confirmed' as const } : s));
        snap.plan = { ...p, stops };
        return { stops: stops.filter((s) => op.ids.includes(s.id)) };
      }
      case 'plan.confirm': {
        const stops = p.stops.map((s) => ({ ...s, state: 'confirmed' as const }));
        snap.plan = { ...p, stops, state: 'ready' };
        return { stops, plan: { state: 'ready' } };
      }
      case 'plan.finish':
        snap.plan = { ...p, state: 'finished' };
        return { plan: { state: 'finished' } };
      case 'plan.cancel':
        snap.plan = { ...p, state: 'cancelled' };
        return { plan: { state: 'cancelled' } };
      case 'plan.set':
        snap.plan = { ...p, ...op.patch };
        return { plan: op.patch };
      case 'feel.set':
        snap.plan = { ...p, feel: op.feel };
        return { plan: { feel: op.feel } };
      case 'plan.select': {
        const pick = (ids?: string[]) =>
          ids?.map((pid) => {
            const pr = profiles.find((x) => x.id === pid)!;
            return { profileId: pid, revision: pr.revision, data: pr };
          });
        const patch = { ...(op.people ? { people: pick(op.people)! } : {}), ...(op.gear ? { gear: pick(op.gear)! } : {}) };
        snap.plan = { ...p, ...patch };
        return { plan: patch };
      }
      case 'canvas.add': {
        const obj = { ...op.object, id: nextId('cv'), author: 'user', createdAt: new Date().toISOString() } as CanvasObject;
        snap.canvas = [...snap.canvas, obj];
        return { object: obj };
      }
      case 'canvas.update': {
        const cur = snap.canvas.find((c) => c.id === op.id);
        if (!cur) return {};
        const obj = { ...cur, ...op.patch } as CanvasObject;
        snap.canvas = snap.canvas.map((c) => (c.id === op.id ? obj : c));
        return { object: obj };
      }
      case 'canvas.remove':
        snap.canvas = snap.canvas.filter((c) => c.id !== op.id);
        return { removedObjectId: op.id };
      case 'canvas.undo': {
        const last = snap.canvas.at(-1);
        if (!last) return {};
        snap.canvas = snap.canvas.slice(0, -1);
        return { removedObjectId: last.id };
      }
      case 'view.save':
        snap = { ...snap, lastViewport: op.viewport, basemap: op.basemap };
        return {};
    }
  }

  /** 5-second fast-forward scout replay: sequentially probes & pins all 4 Dalian coastal stops, draws routes, updates weather & rule badges. */
  const triggerReplay = () => {
    clearTimers();
    const runId = `demo-probe-${Date.now()}`;
    const baseRev = snap.plan.revision;
    const stepStop = (idx: number, confirm: boolean): Stop => ({
      ...structuredClone(DALIAN_STOPS[idx]),
      state: confirm ? 'confirmed' : 'candidate',
    });

    // t = 0ms: reset to Stop 1 (港东五街) + probe pulse
    const s0 = stepStop(0, true);
    snap = {
      ...snap,
      plan: {
        ...snap.plan,
        revision: baseRev + 1,
        state: 'draft',
        stops: [s0],
        routes: [],
      },
    };
    weatherView = makeWeatherView([s0], 0.4);
    emit({
      type: 'explore.op',
      dossierId,
      revision: snap.plan.revision,
      applied: [
        {
          op: 'stop.confirm',
          ids: [s0.id],
          opId: nextId('op'),
          actor: 'agent',
          summary: '10× 采点推演：锁定首站「港东五街」清晨 07:30 机位',
          result: { stops: [s0], routes: [] },
        },
      ],
    });
    emit({
      type: 'explore.probe',
      dossierId,
      runId,
      phase: 'place',
      place: { name: '港东五街', at: [121.6746, 38.9228], address: '大连市中山区东港商务区' },
    });
    emit({
      type: 'explore.camera',
      dossierId,
      runId,
      viewport: { center: [121.645, 38.904], zoom: 11.3, bearing: -4, pitch: 22 },
    });

    const at = (ms: number, fn: () => void) => replayTimers.push(setTimeout(fn, ms));

    // t = 1100ms: Add 星海公园 + first route leg
    at(1100, () => {
      const s1 = stepStop(1, true);
      snap.plan = { ...snap.plan, revision: snap.plan.revision + 1, stops: [...snap.plan.stops.filter((x) => x.id !== s1.id), s1], routes: [DALIAN_ROUTES[0]] };
      emit({
        type: 'explore.probe',
        dossierId,
        runId,
        phase: 'place',
        place: { name: '星海公园', at: [121.5649, 38.8781], address: '大连市沙河口区星海湾跨海大桥观景台' },
      });
      emit({
        type: 'explore.op',
        dossierId,
        revision: snap.plan.revision,
        applied: [
          {
            op: 'stop.add',
            stop: s1,
            opId: nextId('op'),
            actor: 'agent',
            summary: '新增机位「星海公园」并校验跨海大桥顺光时段',
            result: { stop: s1, routes: [DALIAN_ROUTES[0]] },
          },
        ],
      });
    });

    // t = 2300ms: Add 东方水城 + wind-shelter note
    at(2300, () => {
      const s2 = stepStop(2, true);
      snap.plan = {
        ...snap.plan,
        revision: snap.plan.revision + 1,
        stops: [...snap.plan.stops.filter((x) => x.id !== s2.id), s2],
        routes: DALIAN_ROUTES.slice(0, 2),
      };
      emit({
        type: 'explore.probe',
        dossierId,
        runId,
        phase: 'place',
        place: { name: '东方水城', at: [121.6798, 38.9265], address: '大连市中山区海昌东方水城运河区' },
      });
      emit({
        type: 'explore.op',
        dossierId,
        revision: snap.plan.revision,
        applied: [
          {
            op: 'stop.add',
            stop: s2,
            opId: nextId('op'),
            actor: 'agent',
            summary: '新增午后避风片区「东方水城」并标注禁飞规则',
            result: { stop: s2, routes: DALIAN_ROUTES.slice(0, 2) },
          },
        ],
      });
    });

    // t = 3600ms: Add 棒棰岛 + full coastal route probe + weather refresh
    at(3600, () => {
      const s3 = stepStop(3, true);
      snap.plan = {
        ...snap.plan,
        revision: snap.plan.revision + 1,
        stops: structuredClone(DALIAN_STOPS),
        routes: structuredClone(DALIAN_ROUTES),
      };
      weatherView = makeWeatherView(snap.plan.stops, 0);
      emit({
        type: 'explore.probe',
        dossierId,
        runId,
        phase: 'route',
        mode: 'driving',
        points: [
          { name: '港东五街', at: [121.6746, 38.9228] },
          { name: '星海公园', at: [121.5649, 38.8781] },
          { name: '东方水城', at: [121.6798, 38.9265] },
          { name: '棒棰岛', at: [121.7168, 38.8879] },
        ],
        legs: DALIAN_ROUTES.map((r, i) => ({
          fromName: DALIAN_STOPS[i].name,
          toName: DALIAN_STOPS[i + 1].name,
          mode: 'driving',
          distanceM: r.distanceM,
          durationMin: r.durationS ? Math.round(r.durationS / 60) : null,
          geometry: (r.geometry?.coordinates ?? null) as LngLat[] | null,
        })),
        totalDistanceM: 33_100,
        totalDurationMin: 68,
      });
      emit({
        type: 'explore.op',
        dossierId,
        revision: snap.plan.revision,
        applied: [
          {
            op: 'stop.add',
            stop: s3,
            opId: nextId('op'),
            actor: 'agent',
            summary: '锁定落日终站「棒棰岛」· 15:40–17:00 金时刻',
            result: { stop: s3, routes: structuredClone(DALIAN_ROUTES) },
          },
        ],
      });
      emit({ type: 'explore.weather', dossierId, checkedAt: new Date().toISOString(), state: 'ok' });
    });

    // t = 5000ms: Confirm full plan cleanly
    at(EXPLORE_REPLAY_DURATION_MS, () => {
      snap.plan = { ...snap.plan, revision: snap.plan.revision + 1, state: 'ready' };
      emit({
        type: 'explore.op',
        dossierId,
        revision: snap.plan.revision,
        applied: [
          {
            op: 'plan.confirm',
            opId: nextId('op'),
            actor: 'agent',
            summary: '4 站海岸线动线、海风气象与拍摄规则核验完成',
            result: { stops: structuredClone(DALIAN_STOPS), plan: { state: 'ready' } },
          },
        ],
      });
      chatItems = [
        ...chatItems,
        { id: nextId('note'), kind: 'note', text: '10× 海岸线勘景回放完成：4 站机位、3 段路程与冬季气象规则已就绪。' },
      ];
      emitChat(false);
    });
  };

  const resetReplay = () => {
    clearTimers();
    snap = makeFullSnapshot(dossierId);
    weatherView = makeWeatherView(snap.plan.stops, 0);
  };

  return {
    // Using 'memory' ensures LiveExplore NEVER calls api('/v1/approvals') or backend SSE!
    kind: 'memory',
    triggerReplay,
    resetReplay,
    load: async () => structuredClone(snap),
    async ops(base, ops) {
      if (base !== snap.plan.revision && !ops.every((o) => o.op === 'view.save')) {
        throw new ExploreError('计划刚被改过', 'REVISION_CONFLICT');
      }
      const applied = ops
        .filter((o) => o.op !== 'view.save')
        .map((o) => ({
          ...o,
          opId: nextId('op'),
          actor: 'user' as const,
          summary: o.op,
          result: applyOp(o)!,
        }));
      if (applied.length) snap.plan = { ...snap.plan, revision: snap.plan.revision + 1 };
      return { revision: snap.plan.revision, applied, pending: null };
    },
    saveView(viewport, basemap) {
      snap = { ...snap, lastViewport: viewport, basemap };
    },
    weather: async () => structuredClone(weatherView),
    suggestions: async () => [],
    usage: async () => ({
      byPurpose: [{ purpose: 'planning', calls: 3, input: 6420, output: 2180, cache: 0 }],
      byModel: [{ model: 'deepseek-v4.1-flash', input: 6420, output: 2180 }],
      tools: [{ name: 'amap_route', calls: 3, costCny: 0 }],
      unknownCalls: 0,
    }),
    places: async (query) => {
      const q = query.toLowerCase();
      return DALIAN_STOPS.filter((s) => s.name.toLowerCase().includes(q) || (s.reason ?? '').toLowerCase().includes(q)).map((s) => ({
        name: s.name,
        address: s.reason,
        at: (s.geometry.type === 'Point' ? s.geometry.coordinates : [121.6798, 38.9265]) as LngLat,
        source: { name: '大连演示地标库' },
      }));
    },
    mapConfig: async () => DEMO_MAP_CONFIG,
    profiles: async () => structuredClone(profiles),
    async saveProfile(p) {
      if (p.id) {
        const i = profiles.findIndex((x) => x.id === p.id);
        if (i >= 0) {
          profiles[i] = { ...p, id: p.id, revision: profiles[i].revision + 1 } as Profile;
          return profiles[i];
        }
      }
      const created = { ...p, id: nextId('pr'), revision: 1 } as Profile;
      profiles.push(created);
      return created;
    },
    async deleteProfile(pid) {
      const i = profiles.findIndex((x) => x.id === pid);
      if (i >= 0) profiles.splice(i, 1);
    },
    async uploadRef(file, kind) {
      const r: RefImage = { id: nextId('ref'), origin: 'upload', kind, image: { src: URL.createObjectURL(file) } };
      snap.refs = [...snap.refs, r];
      return r;
    },
    async removeRef(rid) {
      snap.refs = snap.refs.filter((r) => r.id !== rid);
    },
    async uploadSnapshot() {},
    async book() {
      throw new ExploreError('演示模式不导出外部 PDF', 'NOT_AVAILABLE');
    },
    timezone: async () => 'Asia/Shanghai',
    async setTimezone() {},
    async decide() {},
    subscribe(on) {
      subs.add(on);
      return () => {
        subs.delete(on);
      };
    },
    async offlinePack() {
      throw new ExploreError('演示模式不打包离线包', 'NOT_AVAILABLE');
    },
    async getOfflinePack() {
      throw new ExploreError('演示模式不打包离线包', 'NOT_AVAILABLE');
    },
    async postFieldEvents(events) {
      return {
        results: events.map((e) => ({ clientId: e.clientId, serverId: `demo-${e.clientId}`, status: 'ok' as const })),
        planRevision: snap.plan.revision,
      };
    },
    async fieldEvents() {
      return [
        {
          clientId: 'fe-1',
          kind: 'arrived',
          stopId: 's-gd5',
          stopName: '港东五街',
          planRevision: snap.plan.revision,
          at: iso('07:35'),
          tz: 'Asia/Shanghai',
          serverId: 'sfe-1',
          receivedAt: iso('07:35'),
          status: 'ok',
        },
      ];
    },
    async revision() {
      return structuredClone(snap);
    },
    async ping() {
      return true;
    },
    review: createMemoryReview(
      () => snap.plan,
      (part) => {
        const ev: ExploreEvent =
          part === 'photos'
            ? { type: 'explore.photos', dossierId, batchId: '', uploaded: 0, processed: 0, failed: 0 }
            : part === 'clock'
              ? { type: 'explore.clock', dossierId, groupId: '', status: 'confirmed' }
              : { type: 'explore.review', dossierId, part };
        emit(ev);
      },
    ),
    async scene(stopId): Promise<BuildingScene> {
      const st = snap.plan.stops.find((s) => s.id === stopId);
      const origin = (st?.geometry.type === 'Point' ? st.geometry.coordinates : [121.6746, 38.9228]) as LngLat;
      const box = (x: number, y: number, w: number, d: number): [number, number][] => [
        [x, y],
        [x + w, y],
        [x + w, y + d],
        [x, y + d],
        [x, y],
      ];
      return {
        id: `demo-scene-${stopId}`,
        version: 1,
        origin,
        radiusM: 600,
        fetchedAt: new Date().toISOString(),
        source: '大连演示建筑轮廓（零网络）',
        buildings: [
          { id: 'b1', osm: 'way/101', footprint: box(-55, 25, 32, 24), baseM: 0, heightM: 36, minHeightM: 0, heightSource: 'levels', basis: '12 层海岸住宅' },
          { id: 'b2', osm: 'way/102', footprint: box(24, 20, 34, 26), baseM: 0, heightM: 42, minHeightM: 0, heightSource: 'levels', basis: '14 层东港写字楼' },
          { id: 'b3', osm: 'way/103', footprint: box(-18, -50, 44, 18), baseM: 0, heightM: 12, minHeightM: 0, heightSource: 'tag', basis: '观景低矮连廊' },
        ],
        coverage: { status: 'ok', note: '演示白模已就绪' },
      };
    },
    async recomputeLight() {},
    chat(on) {
      chatListeners.add(on);
      return {
        async load() {
          on(chatItems.slice(), false);
        },
        async send(text) {
          chatItems = [
            ...chatItems,
            { id: nextId('u'), kind: 'user', text },
            {
              id: nextId('a'),
              kind: 'agent',
              text: '演示模式已记录你的要求：当前 4 个大连冬季机位已按顺光与避风最优排序，你可以直接点选地图上的任意编号查看机位详情或触发「▶ 预演」。',
            },
          ];
          emitChat(false);
        },
        stop() {
          chatListeners.delete(on);
        },
      };
    },
  };
}
