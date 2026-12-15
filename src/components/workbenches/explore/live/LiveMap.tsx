import { useEffect, useRef } from 'react';
import maplibregl, { type Map as MLMap, type GeoJSONSource } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import type { Basemap, CanvasObject, ExplorePlan, LngLat, Viewport } from '../../../../../packages/contracts/src/explore';
import type { MapConfig, ProbeOverlay } from './adapter';
import { CARD, FONT, FONT_BOLD, INK, MUTED, ORANGE, rhineStyle, withKey } from './mapStyle';
import { boundsOf, canvasFeatures, center, routeFeatures, stopFeatures, sunFeatures } from './overlays';
import { localToDate, sunPos } from './sunlive';

const EMPTY = { type: 'FeatureCollection' as const, features: [] };
const CJK = '"PingFang SC", "Hiragino Sans", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif';

/** 箭头头部：一个朝上的三角，按末段方位旋转。 */
function arrowImage() {
  const n = 24, c = document.createElement('canvas'); c.width = c.height = n;
  const g = c.getContext('2d')!; g.beginPath(); g.moveTo(n / 2, 2); g.lineTo(n - 4, n - 3); g.lineTo(4, n - 3); g.closePath(); g.fillStyle = '#ffffff'; g.fill();
  return g.getImageData(0, 0, n, n);
}

/** 计划图层：停留点、街区、路线、画布、太阳线。换底图后要重新挂。 */
export function addOverlays(map: MLMap) {
  if (!map.hasImage('rh-arrow')) map.addImage('rh-arrow', arrowImage(), { sdf: true });
  for (const id of [
    'areas', 'routes', 'cv-fills', 'cv-lines', 'cv-heads', 'cv-notes', 'sun', 'stops', 'me',
    'probe-route-base', 'probe-route-active', 'probe-comet', 'probe-leg-mid', 'probe-rings', 'probe-pts',
  ]) if (!map.getSource(id)) map.addSource(id, { type: 'geojson', data: EMPTY });
  const add = (l: maplibregl.AddLayerObject) => { if (!map.getLayer(l.id)) map.addLayer(l); };
  add({ id: 'area-fill', type: 'fill', source: 'areas', paint: { 'fill-color': ['case', ['==', ['get', 'state'], 'candidate'], ORANGE, INK], 'fill-opacity': ['case', ['get', 'sel'], 0.14, 0.06] } });
  add({ id: 'area-line-c', type: 'line', source: 'areas', filter: ['==', ['get', 'state'], 'candidate'], paint: { 'line-color': ORANGE, 'line-width': 1.6, 'line-dasharray': [3, 2] } });
  add({ id: 'area-line', type: 'line', source: 'areas', filter: ['==', ['get', 'state'], 'confirmed'], paint: { 'line-color': INK, 'line-width': 1.6 } });
  add({ id: 'route', type: 'line', source: 'routes', paint: { 'line-color': INK, 'line-width': 2.2, 'line-dasharray': [2, 1.4] }, layout: { 'line-cap': 'round', 'line-join': 'round' } });
  add({ id: 'cv-fill', type: 'fill', source: 'cv-fills', paint: { 'fill-color': ['case', ['==', ['get', 'author'], 'agent'], ORANGE, INK], 'fill-opacity': 0.08 } });
  add({ id: 'cv-line', type: 'line', source: 'cv-lines', paint: { 'line-color': ['case', ['==', ['get', 'author'], 'agent'], ORANGE, INK], 'line-width': 2.6 }, layout: { 'line-cap': 'round', 'line-join': 'round' } });
  add({ id: 'cv-head', type: 'symbol', source: 'cv-heads', layout: { 'icon-image': 'rh-arrow', 'icon-size': 0.7, 'icon-rotate': ['get', 'rot'], 'icon-rotation-alignment': 'map', 'icon-allow-overlap': true }, paint: { 'icon-color': ['case', ['==', ['get', 'author'], 'agent'], ORANGE, INK] } });
  add({ id: 'sun-fov', type: 'fill', source: 'sun', filter: ['==', ['get', 'k'], 'fov'], paint: { 'fill-color': INK, 'fill-opacity': 0.09 } });
  add({ id: 'sun-line', type: 'line', source: 'sun', filter: ['!=', ['get', 'k'], 'fov'], layout: { 'line-cap': 'round' },
    paint: { 'line-color': ['match', ['get', 'k'], 'sun', ORANGE, 'rise', ORANGE, 'sun-blocked', MUTED, INK],
      'line-width': ['match', ['get', 'k'], 'sun', 3, 'shadow', 2.2, 1.4],
      'line-opacity': ['match', ['get', 'k'], 'shadow', 0.55, 'set', 0.6, 'rise', 0.7, 1],
      'line-dasharray': ['match', ['get', 'k'], 'sun', ['literal', [1, 0]], ['literal', [2, 2]]] } });
  add({ id: 'cv-note', type: 'symbol', source: 'cv-notes', layout: { 'text-field': ['get', 'text'], 'text-font': FONT, 'text-size': 11.5, 'text-max-width': 12, 'text-anchor': 'top', 'text-offset': [0, 0.6], 'text-allow-overlap': true },
    paint: { 'text-color': ['case', ['==', ['get', 'author'], 'agent'], '#b84d00', INK], 'text-halo-color': CARD, 'text-halo-width': 3 } });
  add({ id: 'cv-dot', type: 'circle', source: 'cv-notes', paint: { 'circle-radius': 4, 'circle-color': ['case', ['==', ['get', 'author'], 'agent'], ORANGE, INK], 'circle-stroke-color': CARD, 'circle-stroke-width': 1.5 } });
  add({ id: 'stop-pt', type: 'circle', source: 'stops',
    paint: { 'circle-radius': ['case', ['get', 'sel'], 14, 12],
      'circle-color': ['case', ['get', 'sel'], ORANGE, ['==', ['get', 'state'], 'confirmed'], INK, CARD],
      'circle-stroke-color': ['case', ['all', ['==', ['get', 'state'], 'candidate'], ['!', ['get', 'sel']]], ORANGE, INK], 'circle-stroke-width': 2 } });
  add({ id: 'stop-no', type: 'symbol', source: 'stops', layout: { 'text-field': ['get', 'label'], 'text-font': FONT_BOLD, 'text-size': 12, 'text-allow-overlap': true },
    paint: { 'text-color': ['case', ['all', ['==', ['get', 'state'], 'confirmed'], ['!', ['get', 'sel']]], CARD, INK] } });
  // 现场定位：我的位置（精度圈 + 点）；只在内存，不存轨迹
  add({ id: 'me-acc', type: 'circle', source: 'me', paint: { 'circle-radius': ['interpolate', ['exponential', 2], ['zoom'], 10, ['/', ['get', 'acc'], 150], 20, ['*', ['get', 'acc'], 7]], 'circle-color': '#2f7bff', 'circle-opacity': 0.12, 'circle-stroke-color': '#2f7bff', 'circle-stroke-width': 1 } });
  add({ id: 'me-dot', type: 'circle', source: 'me', paint: { 'circle-radius': 6, 'circle-color': '#2f7bff', 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2 } });
  add({ id: 'stop-name', type: 'symbol', source: 'stops', layout: { 'text-field': ['get', 'name'], 'text-font': FONT_BOLD, 'text-size': 12, 'text-anchor': 'left', 'text-offset': [1.5, 0], 'text-max-width': 10 },
    paint: { 'text-color': INK, 'text-halo-color': CARD, 'text-halo-width': 3 } });
  // 智能推演层：助手实时拆点、画线、算路时的丝滑动态叠加
  add({ id: 'probe-base-line', type: 'line', source: 'probe-route-base', layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': INK, 'line-width': 1.6, 'line-opacity': 0.22, 'line-dasharray': [2, 3] } });
  add({ id: 'probe-active-glow', type: 'line', source: 'probe-route-active', layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': ['match', ['get', 'mode'], 'walking', '#0d9488', ORANGE], 'line-width': 10, 'line-opacity': 0.22, 'line-blur': 4 } });
  add({ id: 'probe-active-line', type: 'line', source: 'probe-route-active', layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': ['match', ['get', 'mode'], 'walking', '#0d9488', ORANGE], 'line-width': 3.4, 'line-opacity': 0.95 } });
  add({ id: 'probe-comet-glow', type: 'circle', source: 'probe-comet',
    paint: { 'circle-radius': 11, 'circle-color': ORANGE, 'circle-opacity': 0.28, 'circle-blur': 0.6 } });
  add({ id: 'probe-comet-dot', type: 'circle', source: 'probe-comet',
    paint: { 'circle-radius': 4.8, 'circle-color': '#ffffff', 'circle-stroke-color': ORANGE, 'circle-stroke-width': 2.5 } });
  add({ id: 'probe-ring-layer', type: 'circle', source: 'probe-rings',
    paint: { 'circle-radius': ['get', 'r'], 'circle-color': ORANGE, 'circle-opacity': ['*', ['get', 'op'], 0.14], 'circle-stroke-color': ORANGE, 'circle-stroke-width': 1.8, 'circle-stroke-opacity': ['get', 'op'] } });
  add({ id: 'probe-pt-dot', type: 'circle', source: 'probe-pts',
    paint: { 'circle-radius': 10.5, 'circle-color': INK, 'circle-stroke-color': ORANGE, 'circle-stroke-width': 2.2 } });
  add({ id: 'probe-pt-idx', type: 'symbol', source: 'probe-pts', layout: { 'text-field': ['get', 'idx'], 'text-font': FONT_BOLD, 'text-size': 10.5, 'text-allow-overlap': true },
    paint: { 'text-color': '#ffffff' } });
  add({ id: 'probe-pt-name', type: 'symbol', source: 'probe-pts', layout: { 'text-field': ['get', 'name'], 'text-font': FONT_BOLD, 'text-size': 11.5, 'text-anchor': 'left', 'text-offset': [1.35, 0], 'text-max-width': 11, 'text-allow-overlap': false },
    paint: { 'text-color': INK, 'text-halo-color': CARD, 'text-halo-width': 3 } });
  add({ id: 'probe-leg-badge', type: 'symbol', source: 'probe-leg-mid', layout: { 'text-field': ['get', 'label'], 'text-font': FONT_BOLD, 'text-size': 10.5, 'text-allow-overlap': false },
    paint: { 'text-color': '#b84d00', 'text-halo-color': '#fbfbf9ee', 'text-halo-width': 3.5 } });
}

/** 把计划数据灌进图层。 */
export function fillOverlays(map: MLMap, plan: ExplorePlan, canvas: CanvasObject[], selected: string | null, sun: ReturnType<typeof sunFeatures> | null) {
  const set = (id: string, data: unknown) => (map.getSource(id) as GeoJSONSource | undefined)?.setData(data as never);
  const s = stopFeatures(plan, selected), cv = canvasFeatures(canvas);
  set('stops', s.points); set('areas', s.areas); set('routes', routeFeatures(plan));
  set('cv-lines', cv.lines); set('cv-fills', cv.fills); set('cv-notes', cv.notes); set('cv-heads', cv.heads);
  set('sun', sun ?? EMPTY);
}

export function planBounds(plan: ExplorePlan) {
  const pts: LngLat[] = plan.stops.map(center);
  for (const r of plan.routes) if (r.geometry) pts.push(...(r.geometry.coordinates as LngLat[]));
  if (!pts.length && plan.destination) pts.push(plan.destination.center);
  return boundsOf(pts);
}

type Props = {
  cfg: MapConfig; plan: ExplorePlan; canvas: CanvasObject[];
  basemap: Basemap; selected: string | null; onSelect: (id: string) => void;
  day: string; tz: string; minutes: number; horizonAlt: (stopId: string, az: number) => number | null;
  initialView: Viewport | null; camera: { viewport: Viewport; basemap?: Basemap; n: number } | null;
  focus?: { at: LngLat; n: number; place?: { name: string; address?: string; source?: string } } | null;   // 页面要求飞到某处（搜索结果）：飞完在那里弹出操作
  following: boolean; onFollow: (v: boolean) => void; onBasemap: (b: Basemap) => void;
  onView: (v: Viewport) => void;
  onMapClick: (at: LngLat, screen: { x: number; y: number }, place?: { name: string; address?: string; source?: string }) => void;
  me?: { at: LngLat; accuracyM: number } | null;
  probe?: ProbeOverlay | null;
  probeBusy?: boolean;
  onClearProbe?: () => void;
};

/** 沿一条折线按比例 0..1 截取已绘制的前缀段与当前前端光点位置。 */
function slicePolyline(coords: LngLat[], progress: number): { line: LngLat[]; head: LngLat } {
  if (coords.length < 2) return { line: coords, head: coords[0] ?? [0, 0] };
  if (progress <= 0) return { line: [coords[0], coords[0]], head: coords[0] };
  if (progress >= 1) return { line: coords, head: coords[coords.length - 1] };
  const segs: number[] = [];
  let total = 0;
  for (let i = 0; i < coords.length - 1; i += 1) {
    const d = Math.hypot(coords[i + 1][0] - coords[i][0], coords[i + 1][1] - coords[i][1]);
    segs.push(d);
    total += d;
  }
  if (total <= 0) return { line: [coords[0], coords[coords.length - 1]], head: coords[coords.length - 1] };
  const target = total * progress;
  let acc = 0;
  const out: LngLat[] = [coords[0]];
  for (let i = 0; i < segs.length; i += 1) {
    if (acc + segs[i] >= target) {
      const f = segs[i] > 0 ? (target - acc) / segs[i] : 0;
      const head: LngLat = [
        coords[i][0] + (coords[i + 1][0] - coords[i][0]) * f,
        coords[i][1] + (coords[i + 1][1] - coords[i][1]) * f,
      ];
      out.push(head);
      return { line: out, head };
    }
    acc += segs[i];
    out.push(coords[i + 1]);
  }
  return { line: coords, head: coords[coords.length - 1] };
}

function fmtLegBadge(mode: string, distanceM: number | null, durationMin: number | null): string {
  const m = mode === 'walking' ? '步行' : mode === 'transit' ? '公交' : '驾车';
  const d = distanceM != null ? (distanceM >= 1000 ? `${(distanceM / 1000).toFixed(1)}km` : `${distanceM}m`) : '';
  const t = durationMin != null ? `${durationMin}分` : '';
  return [m, d, t].filter(Boolean).join(' ');
}

export default function LiveMap(p: Props) {
  const box = useRef<HTMLDivElement>(null), mapRef = useRef<MLMap | null>(null), ready = useRef(false);
  const latest = useRef(p); latest.current = p;

  const refresh = () => {
    const map = mapRef.current, q = latest.current; if (!map || !ready.current) return;
    const stop = q.plan.stops.find(s => s.id === q.selected);
    let sun = null;
    if (stop) {
      // 时间线的分钟数相对当前选中的那天；山影按此刻太阳方位查地平线
      const c = center(stop), az = sunPos(localToDate(q.day, q.minutes, q.tz), c[0], c[1]).az;
      sun = sunFeatures(stop, q.day, q.tz, q.minutes, map.getZoom(), q.horizonAlt(stop.id, az));
    }
    fillOverlays(map, q.plan, q.canvas, q.selected, sun);
    (map.getSource('me') as GeoJSONSource | undefined)?.setData((q.me ? { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: q.me.at }, properties: { acc: q.me.accuracyM } }] } : EMPTY) as never);
  };

  useEffect(() => {
    const q = latest.current;
    const fit = planBounds(q.plan);
    // 窄地图（现场页侧栏、手机）里固定 80px 留白会塞不下，按尺寸缩
    const pad = Math.max(16, Math.min(80, Math.min(box.current!.clientWidth, box.current!.clientHeight) / 6));
    const map = new maplibregl.Map({
      container: box.current!, style: rhineStyle(q.cfg, q.basemap), transformRequest: withKey(q.cfg), localIdeographFontFamily: CJK,
      attributionControl: { compact: true },
      ...(q.initialView ? { center: q.initialView.center, zoom: q.initialView.zoom, bearing: q.initialView.bearing, pitch: q.initialView.pitch }
        : fit ? { bounds: fit, fitBoundsOptions: { padding: pad, maxZoom: 16 } } : { center: [116.39, 39.9], zoom: 3 }),
    });
    mapRef.current = map;
    map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');
    map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');
    map.on('style.load', () => { addOverlays(map); ready.current = true; refresh(); });
    // 一加载就报一次视野：页面搜地点要用地图中心
    map.once('load', () => { const c = map.getCenter(); latest.current.onView({ center: [c.lng, c.lat], zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch() }); });
    map.on('zoomend', refresh);
    // 用户自己动了地图：不再跟随助手（助手的视野变化没有 originalEvent）
    map.on('movestart', e => { if ((e as { originalEvent?: unknown }).originalEvent) latest.current.onFollow(false); });
    map.on('moveend', () => { const c = map.getCenter(); if (box.current) box.current.dataset.center = `${c.lng.toFixed(4)},${c.lat.toFixed(4)},${map.getZoom().toFixed(1)}`; latest.current.onView({ center: [c.lng, c.lat], zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch() }); });
    map.on('click', e => {
      const hit = map.queryRenderedFeatures(e.point, { layers: ['stop-pt', 'stop-no', 'area-fill'] })[0];
      if (hit?.properties?.id) latest.current.onSelect(String(hit.properties.id));
      else latest.current.onMapClick([e.lngLat.lng, e.lngLat.lat], { x: e.point.x, y: e.point.y });
    });
    for (const l of ['stop-pt', 'area-fill']) { map.on('mouseenter', l, () => { map.getCanvas().style.cursor = 'pointer'; }); map.on('mouseleave', l, () => { map.getCanvas().style.cursor = ''; }); }
    return () => { ready.current = false; map.remove(); mapRef.current = null; };
  }, [p.cfg]); // eslint-disable-line react-hooks/exhaustive-deps

  // 换底图：整份样式换掉，style.load 时重新挂计划图层
  const lastBase = useRef(p.basemap);
  useEffect(() => {
    const map = mapRef.current; if (!map || lastBase.current === p.basemap) return;
    lastBase.current = p.basemap; ready.current = false;
    map.setStyle(rhineStyle(p.cfg, p.basemap));
  }, [p.basemap, p.cfg]);

  useEffect(refresh, [p.plan, p.canvas, p.selected, p.minutes, p.day, p.tz, p.me]); // eslint-disable-line react-hooks/exhaustive-deps

  // 计划第一次有了停留点 / 刚定了目的地：跟随状态下飞过去对准（助手没发视野事件时也不至于停在全国图）
  const had = useRef({ stops: p.plan.stops.length, dest: p.plan.destination?.name ?? null });
  useEffect(() => {
    const map = mapRef.current; if (!map) return;
    const prev = had.current, dest = p.plan.destination?.name ?? null;
    had.current = { stops: p.plan.stops.length, dest };
    if (!p.following) return;
    if (prev.stops === 0 && p.plan.stops.length > 0) { const b = planBounds(p.plan); if (b) { const c = map.getContainer(); map.fitBounds(b, { padding: Math.max(16, Math.min(90, Math.min(c.clientWidth, c.clientHeight) / 6)), maxZoom: 16, duration: 900 }); } }
    else if (!prev.dest && dest && p.plan.stops.length === 0 && p.plan.destination) map.flyTo({ center: p.plan.destination.center, zoom: 12, duration: 900 });
  }, [p.plan.stops.length, p.plan.destination?.name]); // eslint-disable-line react-hooks/exhaustive-deps

  // 选中的停留点落在右侧卡片底下或画面外：把它挪到左边可见处（卡片约 300px 宽）
  useEffect(() => {
    const map = mapRef.current, st = p.plan.stops.find(s => s.id === p.selected);
    if (!map || !st) return;
    const pt = map.project(center(st)), w = map.getCanvas().clientWidth, h = map.getCanvas().clientHeight;
    if (pt.x > 40 && pt.x < w - 320 && pt.y > 40 && pt.y < h - 40) return;
    map.easeTo({ center: center(st), offset: [-160, 0], duration: 500 });
  }, [p.selected]); // eslint-disable-line react-hooks/exhaustive-deps

  // 助手移动视野：跟随时平滑飞过去；不跟随就不动用户的镜头
  useEffect(() => {
    const map = mapRef.current, c = p.camera; if (!map || !c) return;
    if (c.basemap && c.basemap !== p.basemap) p.onBasemap(c.basemap);
    if (!p.following) return;
    map.easeTo({ center: c.viewport.center, zoom: c.viewport.zoom, bearing: c.viewport.bearing, pitch: c.viewport.pitch, duration: 800 });
  }, [p.camera?.n]); // eslint-disable-line react-hooks/exhaustive-deps

  // 重新点「跟随助手」：立刻飞到助手最后一次设定的视野
  const wasFollowing = useRef(p.following);
  useEffect(() => {
    const map = mapRef.current, c = p.camera;
    if (map && p.following && !wasFollowing.current && c) map.easeTo({ center: c.viewport.center, zoom: c.viewport.zoom, bearing: c.viewport.bearing, pitch: c.viewport.pitch, duration: 800 });
    wasFollowing.current = p.following;
  }, [p.following]); // eslint-disable-line react-hooks/exhaustive-deps

  // 搜索结果：飞过去，到了在那个位置弹出「设为目的地 / 加候选点 / 加笔记」，并带上 POI 名称与地址
  useEffect(() => {
    const map = mapRef.current, f = p.focus; if (!map || !f) return;
    map.flyTo({ center: f.at, zoom: Math.max(map.getZoom(), 15.5), duration: 900 });
    map.once('moveend', () => { const pt = map.project(f.at); latest.current.onMapClick(f.at, { x: pt.x, y: pt.y }, f.place); });
  }, [p.focus?.n]); // eslint-disable-line react-hooks/exhaustive-deps

  // 智能推演动态层：画点脉冲 + 真实高德道路逐段绘制 + 流动光点 + 丝滑聚焦镜头
  const lastFitSig = useRef('');
  useEffect(() => {
    const map = mapRef.current;
    const probe = p.probe;
    const clearSources = () => {
      if (!map || !ready.current) return;
      for (const id of ['probe-route-base', 'probe-route-active', 'probe-comet', 'probe-leg-mid', 'probe-rings', 'probe-pts']) {
        (map.getSource(id) as GeoJSONSource | undefined)?.setData(EMPTY as never);
      }
    };
    if (!probe || (!probe.places.length && !probe.route)) {
      clearSources();
      lastFitSig.current = '';
      return;
    }

    const displayPts = probe.route?.points?.length
      ? probe.route.points.map((pt, i) => ({ name: pt.name, at: pt.at, addedAt: probe.route!.startedAt + i * 90 }))
      : probe.places.map((pt, i) => ({ name: pt.name, at: pt.at, addedAt: pt.addedAt ?? (Date.now() - (probe.places.length - i) * 120) }));

    // 丝滑镜头：新点落位或路线算出时自动框住整条路线
    const fitCoords: LngLat[] = displayPts.map(pt => pt.at);
    if (probe.route) {
      for (const l of probe.route.legs) if (l.geometry?.length) fitCoords.push(...l.geometry);
    }
    const sig = `${probe.runId}:${displayPts.length}:${probe.route?.startedAt ?? 0}`;
    if (map && ready.current && p.following && fitCoords.length >= 2 && sig !== lastFitSig.current) {
      lastFitSig.current = sig;
      const b = boundsOf(fitCoords);
      if (b) map.fitBounds(b, { padding: { top: 86, bottom: 56, left: 48, right: 64 }, maxZoom: 14.8, duration: 850 });
    } else if (map && ready.current && p.following && fitCoords.length === 1 && sig !== lastFitSig.current) {
      lastFitSig.current = sig;
      map.easeTo({ center: fitCoords[0], zoom: Math.max(map.getZoom(), 13.5), duration: 750 });
    }

    const legsWithGeom = (probe.route?.legs ?? []).map((leg, i) => {
      const fromPt = probe.route?.points?.[i]?.at;
      const toPt = probe.route?.points?.[i + 1]?.at;
      const coords = leg.geometry && leg.geometry.length >= 2
        ? leg.geometry
        : fromPt && toPt ? [fromPt, toPt] : [];
      return { ...leg, coords };
    }).filter(l => l.coords.length >= 2);

    const flatRoute: LngLat[] = [];
    for (const l of legsWithGeom) {
      for (let i = 0; i < l.coords.length; i += 1) {
        if (flatRoute.length && i === 0) continue;
        flatRoute.push(l.coords[i]);
      }
    }

    let raf = 0;
    const renderFrame = (now: number) => {
      if (!map || !ready.current) { raf = requestAnimationFrame(renderFrame); return; }
      const set = (id: string, data: unknown) => (map.getSource(id) as GeoJSONSource | undefined)?.setData(data as never);

      // 1) 点位 + 雷达扩散波纹
      set('probe-pts', {
        type: 'FeatureCollection',
        features: displayPts.map((pt, i) => ({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: pt.at },
          properties: { idx: String(i + 1), name: pt.name },
        })),
      });
      const rings: unknown[] = [];
      displayPts.forEach((pt, i) => {
        const age = Math.max(0, Date.now() - pt.addedAt);
        if (age < 1500) {
          const k = age / 1500;
          rings.push({
            type: 'Feature',
            geometry: { type: 'Point', coordinates: pt.at },
            properties: { r: 10 + k * 28, op: Math.max(0, (1 - k) * 0.9) },
          });
        }
        // 最新点在计算期间持续发微弱雷达波
        if (p.probeBusy && i === displayPts.length - 1) {
          const cyc = (now % 1400) / 1400;
          rings.push({
            type: 'Feature',
            geometry: { type: 'Point', coordinates: pt.at },
            properties: { r: 11 + cyc * 26, op: (1 - cyc) * 0.65 },
          });
        }
      });
      set('probe-rings', { type: 'FeatureCollection', features: rings });

      // 2) 真实高德道路逐段绘制 + 流动光点
      if (legsWithGeom.length > 0 && probe.route) {
        set('probe-route-base', {
          type: 'FeatureCollection',
          features: legsWithGeom.map(l => ({
            type: 'Feature',
            geometry: { type: 'LineString', coordinates: l.coords },
            properties: { mode: l.mode },
          })),
        });
        const elapsed = Math.max(0, Date.now() - probe.route.startedAt);
        const totalDrawMs = Math.min(2600, Math.max(1200, legsWithGeom.length * 360));
        const rawProgress = Math.min(1, elapsed / totalDrawMs);
        const eased = 1 - Math.pow(1 - rawProgress, 3);
        const legSpan = 1 / legsWithGeom.length;

        const activeFeats: unknown[] = [];
        const midFeats: unknown[] = [];
        let cometPt: LngLat | null = null;

        legsWithGeom.forEach((l, i) => {
          const localP = Math.max(0, Math.min(1, (eased - i * legSpan) / legSpan));
          if (localP <= 0) return;
          const sliced = slicePolyline(l.coords, localP);
          activeFeats.push({
            type: 'Feature',
            geometry: { type: 'LineString', coordinates: sliced.line },
            properties: { mode: l.mode },
          });
          if (localP < 1 || i === legsWithGeom.length - 1) cometPt = sliced.head;
          if (localP >= 0.85) {
            const mid = l.coords[Math.floor(l.coords.length / 2)];
            midFeats.push({
              type: 'Feature',
              geometry: { type: 'Point', coordinates: mid },
              properties: { label: fmtLegBadge(l.mode, l.distanceM, l.durationMin) },
            });
          }
        });

        // 绘制完成后，光点每 3.6 秒沿整条真实路线巡航一遍
        if (rawProgress >= 1 && flatRoute.length >= 2) {
          const glide = (now % 3600) / 3600;
          cometPt = slicePolyline(flatRoute, glide).head;
        }

        set('probe-route-active', { type: 'FeatureCollection', features: activeFeats });
        set('probe-leg-mid', { type: 'FeatureCollection', features: midFeats });
        set('probe-comet', cometPt
          ? { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: cometPt }, properties: {} }] }
          : EMPTY);
      } else {
        set('probe-route-base', EMPTY);
        set('probe-route-active', EMPTY);
        set('probe-leg-mid', EMPTY);
        set('probe-comet', EMPTY);
      }

      raf = requestAnimationFrame(renderFrame);
    };

    raf = requestAnimationFrame(renderFrame);
    return () => cancelAnimationFrame(raf);
  }, [p.probe, p.probeBusy, p.following]); // eslint-disable-line react-hooks/exhaustive-deps

  const probe = p.probe;
  return <div className="exl-map" ref={box}>
    {probe && (probe.places.length > 0 || probe.route) && (
      <div className="exl-probe-hud" data-busy={p.probeBusy || undefined} role="status" aria-live="polite">
        <i className="exl-probe-dot" aria-hidden="true" />
        <div className="exl-probe-body">
          <b>
            {probe.route
              ? `高德实测串联 · ${probe.route.points.length} 点 · ${(probe.route.totalDistanceM / 1000).toFixed(1)} km / ${probe.route.totalDurationMin} 分`
              : `正在拆点定位 · ${probe.places.length} 处`}
          </b>
          <span>
            {p.probeBusy
              ? (probe.lastLabel ?? '计算最优顺序与转场耗时…')
              : (probe.route
                  ? probe.route.legs.map(l => `${l.fromName.slice(0, 5)}→${l.toName.slice(0, 5)} ${l.durationMin ?? '—'}分`).slice(0, 3).join(' · ')
                  : probe.places.map(x => x.name).slice(-3).join(' · '))}
          </span>
        </div>
        {p.onClearProbe && <button type="button" className="exl-probe-clear" title="清除推演轨迹" onClick={p.onClearProbe}>×</button>}
      </div>
    )}
  </div>;
}
