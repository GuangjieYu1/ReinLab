import type { Stop, Viewport } from '../../../../../packages/contracts/src/explore';
import type { ExploreViewing } from './adapter';
import { hm } from './sunlive';

// 探索台的「正在看」：和 AgentDock 输入框上方、随消息发给内核的 viewing 是同一份数据。
// 纯函数，方便单测；页面只负责把当前 face / view / 选中点 / 时间线 / 地图视野传进来。

export type ViewingInput = {
  face: 'plan' | 'spot' | 'field' | 'review';
  view: 'map' | 'doc';
  stop?: Stop | null;
  day: string;
  minutes: number;
  viewport?: Viewport | null;
  dossierId?: string;
};

const FACE_NAME: Record<ViewingInput['face'], string> = { plan: '计划', spot: '机位', field: '现场', review: '回顾' };

/** 构造这一句随带的 viewing（没有计划时只带 face）。 */
export function buildViewing(input: ViewingInput): ExploreViewing {
  const viewing: ExploreViewing = { face: input.face };
  const stop = input.stop;
  if (stop) viewing.ref = { kind: 'stop', id: stop.id, label: stop.name };
  else if (input.face === 'plan' && input.view === 'doc')
    viewing.ref = { kind: 'book', id: `${input.dossierId ?? 'explore'}:book`, label: '计划书' };
  else if (input.day) viewing.ref = { kind: 'day', id: input.day, label: input.day };
  if (input.stop || input.face !== 'review') viewing.timeLabel = hm(input.minutes);
  const v = input.viewport;
  if (v) viewing.mapView = [v.center[0], v.center[1], v.zoom, v.bearing];
  return viewing;
}

/** AgentDock 输入框上方的一行：例如「停留点「故宫博物院」· 16:30」。 */
export function viewingLabel(viewing: ExploreViewing | null | undefined): string {
  if (!viewing) return '';
  const ref = viewing.ref;
  const head = ref
    ? ref.kind === 'stop' ? `停留点「${ref.label}」`
      : ref.kind === 'book' ? '计划书'
        : `日期 ${ref.label}`
    : '地图';
  return viewing.timeLabel && viewing.face !== 'plan' || viewing.timeLabel && ref?.kind === 'stop'
    ? `${head}· ${viewing.timeLabel}`
    : head;
}

export function viewingKind(viewing: ExploreViewing | null | undefined): string {
  return viewing ? FACE_NAME[viewing.face] : '';
}
