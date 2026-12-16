import { useRef, useState } from 'react';
import type { ExplorePlan, WeatherHour, WeatherView } from '../../../../../packages/contracts/src/explore';
import { center, stopLabels } from './overlays';
import { dateToLocal, dayLight, hm, localToDate, localToIso, sunPos } from './sunlive';

// 真实的一天：光线带 + 太阳高度曲线（按选中停留点或目的地的位置）、逐时天气（按停留点归属）、停留点时段。
// 支持直接拖拽行程块平移时段，以及拖拽左右边缘拉伸/缩短拍摄时长（5 分钟吸附，松手直接落盘）。

function range(plan: ExplorePlan, day: string, tz: string): [number, number] {
  let a = 4 * 60, b = 21 * 60;
  for (const s of plan.stops) if (s.window && s.day === day) {
    a = Math.min(a, dateToLocal(s.window.start, day, tz) - 60);
    b = Math.max(b, dateToLocal(s.window.end, day, tz) + 60);
  }
  return [Math.floor(a / 60) * 60, Math.ceil(b / 60) * 60];
}

const cond = (w: WeatherHour) => (w.precipProb ?? 0) >= 40 || (w.precipMm ?? 0) >= 0.5 ? '╎' : (w.cloud ?? 0) >= 70 ? '●' : (w.cloud ?? 0) >= 30 ? '◐' : '○';
const MIN_SPAN = 15;
const STEP = 5;

type DragState = {
  id: string;
  mode: 'move' | 'start' | 'end';
  startX: number;
  origA: number;
  origB: number;
  a: number;
  b: number;
  moved: boolean;
};

export default function LiveDayLine({ plan, day, tz, selected, onSelect, t, onT, weather, onUpdateWindow }: {
  plan: ExplorePlan; day: string; tz: string; selected: string | null; onSelect: (id: string) => void;
  t: number; onT: (t: number) => void; weather: WeatherView | null;
  onUpdateWindow?: (stopId: string, startIso: string, endIso: string) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const dragRef = useRef<DragState | null>(null);
  dragRef.current = drag;

  const [T0, T1] = range(plan, day, tz);
  const X = (m: number) => `${(m - T0) / (T1 - T0) * 100}%`, W = (d: number) => `${d / (T1 - T0) * 100}%`;
  const sel = plan.stops.find(s => s.id === (drag?.id ?? selected));
  const at = sel ? center(sel) : plan.destination?.center ?? null;
  const trackRect = () => box.current?.querySelector('.dl-track')?.getBoundingClientRect();
  const toT = (cx: number) => {
    const r = trackRect(); if (!r || r.width <= 0) return t;
    return Math.round(Math.max(T0, Math.min(T1, T0 + (cx - r.left) / r.width * (T1 - T0))) / STEP) * STEP;
  };
  const pxToDeltaMin = (dx: number) => {
    const r = trackRect(); if (!r || r.width <= 0) return 0;
    return Math.round((dx / r.width * (T1 - T0)) / STEP) * STEP;
  };

  const dl = at ? dayLight(day, tz, at[0], at[1]) : null;
  const curve = at ? Array.from({ length: 61 }, (_, i) => { const m = T0 + i * (T1 - T0) / 60, a = sunPos(localToDate(day, m, tz), at[0], at[1]).alt; return `${i ? 'L' : 'M'}${(i / 60 * 100).toFixed(2)} ${(30 - Math.max(-6, a) / 60 * 26).toFixed(2)}`; }).join(' ') : '';
  const bands: [number, number, string, string][] = [];
  if (dl) {
    const push = (r: [number, number] | null, k: string, l: string) => { if (r) bands.push([r[0], r[1], k, l]); };
    push(dl.blueAm, 'blue', '蓝调'); push(dl.goldAm, 'gold', '金色时刻'); push(dl.goldPm, 'gold', '金色时刻'); push(dl.bluePm, 'blue', '蓝调');
    if (dl.goldAm && dl.goldPm) bands.push([dl.goldAm[1], dl.goldPm[0], 'day', '']);
  }

  // 天气：选中停留点就用它那一组，否则用第一组 / 目的地
  const group = weather?.byStop.find(g => g.stopId === (drag?.id ?? selected)) ?? weather?.byStop[0] ?? (weather?.destination ? { hours: weather.destination.hours } : null);
  const hours = (group?.hours ?? []).map(w => ({ w, m: dateToLocal(w.at, day, tz) })).filter(x => x.m >= T0 && x.m < T1);
  const labels = stopLabels(plan);
  const stops = plan.stops.filter(s => s.window && s.day === day).sort((a, b) => a.window!.start.localeCompare(b.window!.start));
  // 时段重叠的停留点分行排开（含拖拽中的实时预览，避免拉长时段时压住相邻块），最多 3 行
  const lanes = new Map<string, number>(), ends: number[] = [];
  const timedStops = stops.map(st => {
    const isDrag = drag?.id === st.id && drag.moved;
    const a = isDrag ? drag!.a : dateToLocal(st.window!.start, day, tz);
    const b = isDrag ? drag!.b : Math.max(dateToLocal(st.window!.end, day, tz), a + MIN_SPAN);
    return { st, a, b };
  }).sort((x, y) => x.a - y.a);
  for (const { st, a, b } of timedStops) {
    let lane = ends.findIndex(e => e <= a);
    if (lane < 0) lane = ends.length < 3 ? ends.length : ends.indexOf(Math.min(...ends));
    ends[lane] = b; lanes.set(st.id, lane);
  }
  const laneCount = Math.max(1, ends.length);
  const hours24 = Array.from({ length: (T1 - T0) / 60 + 1 }, (_, i) => T0 + i * 60);

  const startSpotDrag = (e: React.PointerEvent<HTMLElement>, id: string, mode: 'move' | 'start' | 'end', origA: number, origB: number) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    const initial: DragState = { id, mode, startX: e.clientX, origA, origB, a: origA, b: origB, moved: false };
    setDrag(initial);

    const onMove = (ev: PointerEvent) => {
      const cur = dragRef.current;
      if (!cur) return;
      const dx = ev.clientX - cur.startX;
      if (!cur.moved && Math.abs(dx) < 4) return;
      if (!onUpdateWindow) return;
      const delta = pxToDeltaMin(dx);
      let nextA = cur.origA, nextB = cur.origB;
      if (cur.mode === 'move') {
        const span = Math.max(MIN_SPAN, cur.origB - cur.origA);
        nextA = Math.max(T0, Math.min(T1 - span, cur.origA + delta));
        nextB = nextA + span;
      } else if (cur.mode === 'start') {
        nextA = Math.max(T0, Math.min(cur.origB - MIN_SPAN, cur.origA + delta));
      } else {
        nextB = Math.min(T1, Math.max(cur.origA + MIN_SPAN, cur.origB + delta));
      }
      const next: DragState = { ...cur, a: nextA, b: nextB, moved: true };
      dragRef.current = next;
      setDrag(next);
      onT(Math.round((nextA + nextB) / 2));
    };

    const finish = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      const final = dragRef.current;
      dragRef.current = null;
      setDrag(null);
      if (!final) return;
      if (!final.moved) {
        onSelect(final.id);
        onT(Math.round((final.origA + final.origB) / 2));
      } else if (onUpdateWindow && (final.a !== final.origA || final.b !== final.origB)) {
        onUpdateWindow(final.id, localToIso(day, final.a, tz), localToIso(day, final.b, tz));
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
  };

  return <div className="dl exl-dl" ref={box} data-dragging={drag?.moved || undefined}
    onPointerDown={e => { if ((e.target as HTMLElement).closest('.dl-spot')) return; onT(toT(e.clientX)); (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); }}
    onPointerMove={e => { if (e.buttons === 1 && !dragRef.current && !(e.target as HTMLElement).closest('.dl-spot')) onT(toT(e.clientX)); }}>
    <div className="dl-labels"><span /><span>光线</span><span>天气</span><span>停留</span></div>
    <div className="dl-track">
      <div className="dl-ruler">{hours24.map(m => <i key={m} style={{ left: X(m) }}>{hm(m).slice(0, 2)}</i>)}</div>
      <div className="dl-light">
        {bands.map(([a, b, k, l], i) => <span key={i} data-k={k} style={{ left: X(Math.max(a, T0)), width: W(Math.max(0, Math.min(b, T1) - Math.max(a, T0))) }}>{l && <em>{l}</em>}</span>)}
        {at && <svg viewBox="0 0 100 32" preserveAspectRatio="none" aria-hidden="true"><path d={curve} /><line x1="0" x2="100" y1="30" y2="30" /></svg>}
        {dl?.sunrise != null && <b className="dl-rise" style={{ left: X(dl.sunrise) }}>日出 {hm(dl.sunrise)}</b>}
        {dl?.sunset != null && <b className="dl-set" style={{ left: X(dl.sunset) }}>日落 {hm(dl.sunset)}</b>}
        {!at && <em className="exl-dl-empty">先定目的地，才能算光线</em>}
      </div>
      <div className="dl-wx">
        {(group as { state?: string } | null)?.state === 'out_of_range' || (!group && weather?.state === 'out_of_range') ? <em className="exl-dl-empty">还没进入预报范围{(group as { fromDate?: string } | null)?.fromDate ? `，约 ${(group as { fromDate?: string }).fromDate} 起可查` : ''}，进入后自动拉取</em>
          : !at ? <em className="exl-dl-empty">先定目的地，才能查天气</em>
          : weather?.state === 'failed' ? <em className="exl-dl-empty">这次没取到天气，后台会再试</em>
          : hours.length === 0 ? <em className="exl-dl-empty">{weather ? '这个时段没有预报数据' : '天气读取中…'}</em>
          : hours.map(({ w, m }) => <span key={w.at} style={{ left: X(m), width: W(60) }} data-rain={(w.precipProb ?? 0) >= 40 || undefined}
              title={`云量 ${w.cloud ?? '未知'}% · 降水 ${w.precipProb ?? '未知'}% / ${w.precipMm ?? '未知'} mm/h · 风 ${w.wind ?? '未知'} m/s 阵风 ${w.gust ?? '未知'} m/s`}>
              <i>{cond(w)}</i><b>{w.temp == null ? '—' : `${Math.round(w.temp)}°`}</b>{(w.precipProb ?? 0) > 0 && <u style={{ height: `${Math.min(100, w.precipProb!)}%` }} />}<small>{w.precipProb ? `${w.precipProb}%` : ''}</small>
            </span>)}
      </div>
      <div className="dl-spots">
        {stops.map(s => {
          const origA = dateToLocal(s.window!.start, day, tz);
          const origB = Math.max(dateToLocal(s.window!.end, day, tz), origA + MIN_SPAN);
          const isThisDrag = drag?.id === s.id && drag.moved;
          const a = isThisDrag ? drag!.a : origA;
          const b = isThisDrag ? drag!.b : origB;
          const lane = lanes.get(s.id) ?? 0;
          return (
            <div
              key={s.id}
              role="button"
              tabIndex={0}
              className="dl-spot exl-dl-drag"
              data-kind={s.kind === 'spot' ? 'portrait' : 'street'}
              data-cand={s.state === 'candidate' || undefined}
              data-dragging={isThisDrag || undefined}
              aria-pressed={s.id === selected}
              style={{
                left: X(a),
                width: W(Math.max(12, b - a)),
                top: `calc(${lane} * 100% / ${laneCount} + 2px)`,
                bottom: 'auto',
                height: `calc(100% / ${laneCount} - 4px)`,
              }}
              title={`${labels[s.id]} ${s.name} · ${hm(a)}–${hm(b)}${onUpdateWindow ? '（拖动可挪时间，拖两侧边缘可改时长）' : ''}`}
              onPointerDown={e => startSpotDrag(e, s.id, 'move', origA, origB)}
              onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(s.id); onT(Math.round((origA + origB) / 2)); } }}
            >
              {onUpdateWindow && (
                <i
                  className="dl-spot-edge is-l"
                  title="拖动调整开始时间"
                  onPointerDown={e => startSpotDrag(e, s.id, 'start', origA, origB)}
                />
              )}
              <b>{labels[s.id]}</b><span>{s.name}</span>
              {onUpdateWindow && (
                <i
                  className="dl-spot-edge is-r"
                  title="拖动调整结束时间"
                  onPointerDown={e => startSpotDrag(e, s.id, 'end', origA, origB)}
                />
              )}
            </div>
          );
        })}
        {drag?.moved && (
          <div className="exl-dl-dragtip" style={{ left: X(Math.round((drag.a + drag.b) / 2)) }}>
            {hm(drag.a)}–{hm(drag.b)}（{drag.b - drag.a}分）
          </div>
        )}
        {plan.state === 'draft' && plan.conflicts.map(c => { const s = plan.stops.find(x => x.id === c.stopId); if (!s?.window) return null; return <em key={c.stopId} className="dl-change exl-conflict" style={{ left: X(dateToLocal(s.window.start, day, tz)) }} title={c.text}>!</em>; })}
      </div>
      <div className="dl-head" style={{ left: X(t) }}><b>{hm(t)}</b></div>
    </div>
  </div>;
}
