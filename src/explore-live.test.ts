import { describe, expect, it } from 'vitest';
import { buildViewing, viewingKind, viewingLabel } from './components/workbenches/explore/live/viewing';
import { planHasLocation } from './components/workbenches/explore/live/state';
import { visibleUserText } from './data/explore-live';
import {
  buildPathSampler, chaseZoomAt, legCoordinates, lerpBearing, orderedStops, stopMidMinutes, targetCameraForStop,
} from './components/workbenches/explore/live/rehearse';
import { localToIso } from './components/workbenches/explore/live/sunlive';
import { routeMidFeatures } from './components/workbenches/explore/live/overlays';
import type { ExplorePlan, Stop } from '../packages/contracts/src/explore';

const stop = {
  id: 's1', kind: 'spot', state: 'candidate', name: '故宫博物院',
  geometry: { type: 'Point', coordinates: [116.397, 39.918] }, day: '2026-12-15', window: null, refs: [],
} as unknown as Stop;

const plan = { destination: { name: '故宫', center: [116.397, 39.918], timezone: 'Asia/Shanghai' }, stops: [stop] } as unknown as ExplorePlan;

describe('explore viewing', () => {
  it('选中停留点时带 stop 引用、时间线和地图视野', () => {
    const viewing = buildViewing({ face: 'plan', view: 'map', stop, day: '2026-12-15', minutes: 16 * 60 + 30, dossierId: 'd1', viewport: { center: [116.397, 39.918], zoom: 15.5, bearing: 0, pitch: 0 } });
    expect(viewing).toEqual({
      face: 'plan',
      ref: { kind: 'stop', id: 's1', label: '故宫博物院' },
      timeLabel: '16:30',
      mapView: [116.397, 39.918, 15.5, 0],
    });
    expect(viewingLabel(viewing)).toBe('停留点「故宫博物院」· 16:30');
    expect(viewingKind(viewing)).toBe('计划');
  });

  it('计划书面用 book 引用；回顾面不塞时间线', () => {
    expect(buildViewing({ face: 'plan', view: 'doc', day: '2026-12-15', minutes: 720, dossierId: 'd1' })).toMatchObject({ ref: { kind: 'book', id: 'd1:book' }, timeLabel: '12:00' });
    const review = buildViewing({ face: 'review', view: 'doc', day: '2026-12-15', minutes: 720 });
    expect(review.ref).toEqual({ kind: 'day', id: '2026-12-15', label: '2026-12-15' });
    expect(review.timeLabel).toBeUndefined();
    expect(viewingKind(review)).toBe('回顾');
  });

  it('空计划不请求天气：没目的地也没停留点', () => {
    expect(planHasLocation(null)).toBe(false);
    expect(planHasLocation({ destination: null, stops: [] })).toBe(false);
    expect(planHasLocation({ destination: plan.destination, stops: [] })).toBe(true);
    expect(planHasLocation({ destination: null, stops: [stop] })).toBe(true);
  });

  it('用户气泡只显示标记后的原文，不把注入的页面操作刷成用户消息', () => {
    const injected = '你本轮之前在页面上直接做的操作：\n- 改「A」\n\n用户正在看：计划面\n\n[[ReinLab:用户消息]]\n这里几点拍最好？';
    expect(visibleUserText(injected)).toBe('这里几点拍最好？');
    expect(visibleUserText('原句')).toBe('原句');
  });

  it('预演按开拍时间排好停留点，算中点时间、平滑弧线和落地镜头', () => {
    const sLate = {
      id: 's2', kind: 'spot', state: 'confirmed', name: '东港', facing: 30,
      geometry: { type: 'Point', coordinates: [121.68, 38.92] }, day: '2026-12-16',
      window: { start: '2026-12-16T15:00:00+08:00', end: '2026-12-16T16:00:00+08:00' }, refs: [],
    } as unknown as Stop;
    const sEarly = {
      id: 's1', kind: 'spot', state: 'confirmed', name: '星海公园',
      geometry: { type: 'Point', coordinates: [121.57, 38.88] }, day: '2026-12-16',
      window: { start: '2026-12-16T07:00:00+08:00', end: '2026-12-16T08:00:00+08:00' }, refs: [],
    } as unknown as Stop;
    const sCand = { ...stop, id: 's3', state: 'candidate' } as unknown as Stop;
    const tourPlan = { destination: plan.destination, stops: [sCand, sLate, sEarly], routes: [] } as unknown as ExplorePlan;
    expect(orderedStops(tourPlan).map(s => s.id)).toEqual(['s1', 's2', 's3']);
    expect(stopMidMinutes(sEarly, '2026-12-16', 'Asia/Shanghai')).toBe(7 * 60 + 30);
    const leg = legCoordinates(tourPlan, sEarly, sLate);
    expect(leg.coords.length).toBeGreaterThan(2);
    expect(leg.coords[0]).toEqual([121.57, 38.88]);
    expect(leg.coords[leg.coords.length - 1]).toEqual([121.68, 38.92]);
    const cam = targetCameraForStop(sLate, 1, [121.57, 38.88]);
    expect(cam.pitch).toBeGreaterThan(40);
    expect(cam.bearing).toBe(18);
    expect(cam.orbitZoom).toBeLessThan(cam.closeZoom);

    const sampler = buildPathSampler(leg.coords);
    expect(sampler.totalMeters).toBeGreaterThan(5000);
    const mid = sampler.sampleAt(0.5);
    expect(mid.prefix.length).toBeGreaterThan(2);
    expect(chaseZoomAt(0.5, sampler.totalMeters)).toBeLessThan(chaseZoomAt(1, sampler.totalMeters));
    expect(lerpBearing(170, -170, 0.5)).toBe(-180);

    expect(localToIso('2026-12-16', 8 * 60 + 15, 'Asia/Shanghai')).toBe('2026-12-16T08:15:00+08:00');
    const mids = routeMidFeatures({
      ...tourPlan,
      routes: [{
        from: 's1', to: 's2', mode: 'driving',
        geometry: { type: 'LineString', coordinates: [[121.57, 38.88], [121.62, 38.90], [121.68, 38.92]] },
        distanceM: 6400, durationS: 1080, source: { name: '高德驾车' },
      }],
    });
    expect(mids.features).toHaveLength(1);
    expect(mids.features[0].properties.label).toBe('打车 18分');
  });
});
