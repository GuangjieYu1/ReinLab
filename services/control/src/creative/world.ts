/**
 * 世界观账本（design/prd/20-creative-contract.md §1.1）。
 *
 * 整份账本存成一份 document（jsonb），一个批次在同一个事务里改完，revision +1。
 * 这里只做纯计算：不碰数据库、不碰网络，测试直接拿 fixture 跑。
 *
 * 三类东西不落进 document：路网边（pgRouting 表）、检查结果（creative_check）、版本快照。
 * 它们由服务层带着 revision 写，读的时候再拼回快照。
 */

import { randomUUID } from 'node:crypto';
import type {
  Shot,
  Whitebox,
  WhiteboxPrim,
  CreativeAppliedOp,
  CreativeBasemap,
  Calendar,
  CreativeCny,
  Participation,
  Entity,
  MapEdit,
  NetworkStatus,
  CreativeOp,
  PlaceLevel,
  Proposal,
  Relation,
  CreativeRouteLeg,
  StoryTime,
  TransportMode,
  World,
  WorldEvent,
  WorldRule,
  GeoJSON,
} from '@reinlab/contracts';
import { ApiFailure } from '../api/errors';
import { boundsOf, parseStoryTime, type StoryTimeContext } from './story-time';
import { insideRoom } from './whitebox-layout';
import { applyUndoChanges, type WorldRestoreOp } from './undo';

export type RoutePathEntry = { legId: string; path: GeoJSON.LineString };

export type InferredRoute = {
  legId: string;
  proposalId: string;
  path: GeoJSON.LineString;
  why: string;
  sources: { title: string; url?: string }[];
};

export type CreativeDocument = {
  title: string;
  basemap: CreativeBasemap;
  /** MVP-2：画风（同一世界观共用）。 */
  artStyle?: string | null;
  /** 世界地图的概念美术版本（选用那张在 basemap 的 image 层）。 */
  conceptArts?: import('@reinlab/contracts').ConceptArt[];
  /** PRD 52：待人工认领的实景参考图。 */
  unmatched?: import('@reinlab/contracts').PlaceRefMedia[];
  /** MVP-3：每个地点的白模（历史版本也在，按 version 取）。 */
  whiteboxes?: { placeId: string; version: number; prims: unknown[]; updatedAt: string }[];
  /** MVP-3：镜头（归作品的某一场）。 */
  shots?: unknown[];
  /** MVP-3：每个镜头的出片候选与预演。 */
  takes?: unknown[];
  /** MVP-3：每场的成片。 */
  cuts?: unknown[];
  calendars: Calendar[];
  entities: Entity[];
  relations: Relation[];
  events: WorldEvent[];
  modes: TransportMode[];
  rules: WorldRule[];
  edits: MapEdit[];
  proposals: Proposal[];
  /** 29 号：自然语言规则由模型判定过结果（按事件指纹缓存），检查时并入「疑似」。 */
  ruleJudgements?: {
    ruleId: string;
    fingerprint: string;
    at: string;
    suspects: { eventId: string; why: string; quote?: string }[];
  }[];
  /** 作者手绘或已确认的路线（正式路线）。 */
  manualRoutes: RoutePathEntry[];
  /** AI 推断出来、作者还没确认的路线：立即参与轨迹和检查，画虚线。 */
  inferredRoutes: InferredRoute[];
  /** 算不出路的原因（人话），按 leg 记。 */
  routeFailures: { legId: string; failure: string }[];
  network: NetworkStatus;
  /** 路网状态是什么时候变的：控制面重启后据此判断哪些导入卡死了（1A 遗留 3）。 */
  networkUpdatedAt?: string | null;
  usage: CreativeCny;
};

export const GREGORIAN: Calendar = { id: 'gregorian', name: '公历', kind: 'gregorian' };
export const CUSTOM_ERA: Calendar = { id: 'custom', name: '自定义纪元', kind: 'custom', note: '第 1 日 = 纪元第一天' };
/** 年号历（1B）：明洪武到清宣统，农历按天文算法算，不确定时给候选。 */
export const CHINESE_ERA: Calendar = {
  id: 'chinese_era', name: '年号历', kind: 'chinese_era', note: '年号 + 干支 + 农历，例如「康熙二十三年三月初七」',
};

export function emptyDocument(title: string): CreativeDocument {
  return {
    title,
    basemap: { kind: 'blank', scaleKmPerUnit: null },
    calendars: [{ ...GREGORIAN }, { ...CHINESE_ERA }, { ...CUSTOM_ERA }],
    entities: [],
    relations: [],
    events: [],
    modes: [
      { id: 'walk', name: '步行', kmPerHour: 4.5, network: 'road' },
      { id: 'horse', name: '骑马', kmPerHour: 12, network: 'road' },
      { id: 'cart', name: '马车', kmPerHour: 8, network: 'road' },
      { id: 'boat', name: '乘船', kmPerHour: 6, network: 'water' },
    ],
    rules: [],
    edits: [],
    proposals: [],
    manualRoutes: [],
    inferredRoutes: [],
    routeFailures: [],
    network: { state: 'none', sources: [] },
    usage: { value: 0, known: true },
  };
}

const PLACE_LEVELS: PlaceLevel[] = ['world', 'region', 'city', 'building', 'floor', 'room', 'site'];
const ENTITY_KINDS = ['person', 'place', 'item', 'org'] as const;
const LIFECYCLE_FIELDS = ['start', 'end', 'place', 'died', 'presence', 'narrative', 'parent'] as const;

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const fail = (code: string, status: 400 | 404 | 409 | 422, message: string, extra?: Record<string, unknown>) =>
  new ApiFailure(code, status, message, extra);

/** 原文时间上下文：解析相对时间要能看见已有事件。 */
export function timeContext(document: CreativeDocument, defaultCalendar?: string): StoryTimeContext {
  return {
    calendars: document.calendars,
    events: document.events.map((event) => ({ id: event.id, title: event.title, start: event.start })),
    ...(defaultCalendar ? { defaultCalendar } : {}),
  };
}

function parseInput(
  document: CreativeDocument,
  input: { input: string; calendar?: string },
  field: string,
): StoryTime {
  const parsed = parseStoryTime(input.input, timeContext(document, input.calendar));
  if (!parsed.ok)
    throw fail('TIME_UNPARSED', 422, `${field}：${parsed.failure.message}`, { candidates: [] });
  return parsed.value;
}

/** 改造层的生效时间段：既能接原文写法，也能接已经解析好的 StoryTime，null 就是一直。 */
function parseOptionalTime(
  document: CreativeDocument,
  value: unknown,
  field: string,
): StoryTime | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object' && 'input' in (value as Record<string, unknown>))
    return parseInput(
      document,
      value as { input: string; calendar?: string },
      field,
    );
  if (typeof value === 'object' && 'certainty' in (value as Record<string, unknown>))
    return value as StoryTime;
  throw fail('INVALID_INPUT', 400, `${field}写法不认识。`);
}

function findEntity(document: CreativeDocument, id: string): Entity {
  const found = document.entities.find((item) => item.id === id);
  if (!found) throw fail('ENTITY_NOT_FOUND', 404, '这个人物或地点已经不在了。');
  return found;
}

/**
 * 按名字或别名找实体（导入来的事件用名字引用）。
 * 同一批里刚建出来的实体优先：顾问一条提议里「建人物 + 建地点 + 几条事件」靠它串起来。
 * 还是多个候选就报错，不猜是哪一个。
 */
function entityByName(document: CreativeDocument, name: string, createdHere?: Set<string>): Entity {
  const matched = document.entities.filter(
    (item) => item.name === name || (item.aliases ?? []).includes(name),
  );
  if (matched.length === 1) return matched[0];
  if (matched.length > 1 && createdHere) {
    const fresh = matched.filter((item) => createdHere.has(item.id));
    if (fresh.length === 1) return fresh[0];
  }
  if (matched.length > 1)
    throw fail('ENTITY_AMBIGUOUS', 422, `「${name}」对上了 ${matched.length} 个实体，请先合并或改名。`);
  throw fail('ENTITY_NOT_FOUND', 404, `原文里的「${name}」还没有入账：先把这个人或地点建出来（或接受对应的提议）。`);
}

/** 参与者/地点：给 id 用 id，只给名字就解析。 */
function resolveParticipant(
  document: CreativeDocument,
  participant: { entityId?: string; entityName?: string; as: Participation },
  createdHere?: Set<string>,
): { entityId: string; as: Participation } {
  if (participant.entityId) return { entityId: participant.entityId, as: participant.as };
  if (participant.entityName) {
    const entity = entityByName(document, participant.entityName, createdHere);
    return { entityId: entity.id, as: participant.as };
  }
  throw fail('INVALID_INPUT', 400, '参与者要写人物 id 或名字。');
}

function findEvent(document: CreativeDocument, id: string): WorldEvent {
  const found = document.events.find((item) => item.id === id);
  if (!found) throw fail('EVENT_NOT_FOUND', 404, '这条事件已经不在了。');
  return found;
}

/** 事件缺什么会导致检查做不了：服务端写进 gaps，页面照实显示。 */
export function gapsOf(event: WorldEvent, document: CreativeDocument): string[] {
  const gaps: string[] = [];
  const bounds = { start: boundsOf(event.start).start, end: boundsOf(event.end).end };
  if (bounds.start === null || bounds.end === null) gaps.push('起止时间未定');
  if (!event.placeId && event.kind !== 'travel') gaps.push('地点未定');
  if (event.kind === 'travel' && (!event.travel?.fromId || !event.travel?.toId)) gaps.push('起讫地点未定');
  if (event.participants.length === 0) gaps.push('没有参与者');
  for (const participant of event.participants)
    if (!document.entities.some((item) => item.id === participant.entityId))
      gaps.push('参与者已被删除');
  if (event.placeId && !document.entities.some((item) => item.id === event.placeId && item.kind === 'place'))
    gaps.push('地点已被删除');
  return gaps;
}

/** 地点祖先链（含自己），用于父子地点不算同时异地。 */
export function placeChain(document: CreativeDocument, placeId: string | null): string[] {
  const chain: string[] = [];
  let current = document.entities.find((item) => item.id === placeId && item.kind === 'place');
  let guard = 0;
  while (current && guard++ < 16) {
    chain.push(current.id);
    const parent = current.place?.parentId ?? null;
    current = document.entities.find((item) => item.id === parent && item.kind === 'place');
  }
  return chain;
}

function placesRelated(document: CreativeDocument, a: string, b: string): boolean {
  const chainA = placeChain(document, a);
  const chainB = placeChain(document, b);
  return chainA.includes(b) || chainB.includes(a);
}

/** 这批 op 里被改动到的事件：增量检查只看它们和与它们有关的东西。 */
export type ApplyOutcome = {
  next: CreativeDocument;
  applied: CreativeAppliedOp[];
  touchedEvents: string[];
  redraws: { legId: string; hint?: string }[];
};

export type ApplyOptions = {
  actor: 'user' | 'agent';
  ids?: () => string;
  /** 处理结果的时间：作废、接受、拒绝都要记下是什么时候。 */
  at?: string;
  /** 预览用：名字解析不到的跳过并记下来，不整批报错（契约 §11 的 unresolved）。 */
  tolerant?: boolean;
  unresolved?: Set<string>;
  /** 内部恢复（撤销）：只由服务端 undo 接口打开，公开 ops 一律拒绝。 */
  internal?: boolean;
};

type AnyCreativeOp = CreativeOp | WorldRestoreOp;

function summaryOf(op: AnyCreativeOp, document: CreativeDocument): string {
  switch (op.op) {
    case 'entity.add':
      return `建了${labelKind(op.entity.kind)}「${op.entity.name}」`;
    case 'entity.update': {
      const found = document.entities.find((item) => item.id === op.id);
      return `改了「${found?.name ?? op.id}」`;
    }
    case 'entity.remove': {
      const found = document.entities.find((item) => item.id === op.id);
      return `删了「${found?.name ?? op.id}」`;
    }
    case 'event.add':
      return `记了一条事件「${op.event.title}」`;
    case 'event.update': {
      const found = document.events.find((item) => item.id === op.id);
      return `改了事件「${found?.title ?? op.id}」`;
    }
    case 'event.remove': {
      const found = document.events.find((item) => item.id === op.id);
      return `删了事件「${found?.title ?? op.id}」`;
    }
    case 'mode.set':
      return `交通方式「${op.mode.name}」`;
    case 'mode.remove':
      return '删了一个交通方式';
    case 'rule.set':
      return '改了一条规则';
    case 'rule.remove':
      return '删了一条规则';
    case 'edit.add':
      return `加了改造「${op.edit.title}」`;
    case 'edit.update':
      return '改了改造层';
    case 'edit.remove':
      return '删了改造层';
    case 'route.draw':
      return '画了一段路线';
    case 'route.redraw':
      return '让 AI 重画路线';
    case 'proposal.decide':
      return op.decision === 'accepted' ? '接受了一条提议' : op.decision === 'rejected' ? '拒绝了一条提议' : '暂缓了一条提议';
    case 'constraint.drop':
      return '删掉了一条约束';
    case 'world.set':
      return '改了世界设定';
    default:
      return '改了一处';
  }
}

const labelKind = (kind: Entity['kind']) =>
  ({ person: '人物', place: '地点', item: '物件', org: '组织' })[kind];

/**
 * 同一段路只能有一条结论：手绘或重画以后，这段路原来那条推断提议作废（1A 遗留 1）。
 * 返回作废的提议，调用方写进 applied 让页面知道发生了什么，并且不能再确认它。
 */
export function voidRouteProposals(
  document: CreativeDocument,
  legId: string,
  reason: string,
  at: string,
): Proposal[] {
  const voided: Proposal[] = [];
  document.proposals = document.proposals.map((proposal) => {
    if (proposal.kind !== 'route') return proposal;
    if (proposal.status !== 'pending' && proposal.status !== 'deferred') return proposal;
    const belongs =
      document.inferredRoutes.some((route) => route.proposalId === proposal.id && route.legId === legId) ||
      proposal.ops.some((op) => op.op === 'route.draw' && op.legId === legId);
    if (!belongs) return proposal;
    const next: Proposal = {
      ...proposal,
      status: 'rejected',
      // 系统自动作废（不是作者亲手拒的）：by 必须是 agent（契约 §1.1 补注 2）。
      resolution: { decision: 'rejected', reason, at, by: 'agent' },
    };
    voided.push(next);
    return next;
  });
  return voided;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 公共库绑定字段：缺键是旧数据（跳过），null 是显式解绑，只接受标准 UUID。
 * 非法值必须整次写入失败，所以调用点放在容错几何处理之前。
 */
function validateOptionalUuid(value: unknown, fieldPath: string): void {
  if (value === undefined || value === null) return;
  if (typeof value === 'string' && UUID_RE.test(value)) return;
  throw fail('INVALID_INPUT', 400, `${fieldPath} 必须是合法 UUID 或 null。`);
}

/** 45：参考图选择比动作/运镜多一个明确的「不传」字面值；其余仍只收 UUID / null。 */
function validateOptionalUuidOrNone(value: unknown, fieldPath: string): void {
  if (value === 'none') return;
  if (value === undefined || value === null) return;
  if (typeof value === 'string' && UUID_RE.test(value)) return;
  throw fail('INVALID_INPUT', 400, `${fieldPath} 必须是合法 UUID、'none' 或 null。`);
}

/** 镜头的公共库动作 / 运镜 / 参考图绑定：只校验本次提交的字段，没传的旧值保持浅合并。 */
function validateShotVaultBindings(shot: { cast?: Shot['cast']; camera?: Shot['camera']; vaultSceneId?: string | null; sceneRefId?: string | null }): void {
  if (Array.isArray(shot.cast))
    shot.cast.forEach((member, index) => {
      validateOptionalUuid(member?.motionVaultId, `cast[${index}].motionVaultId`);
      validateOptionalUuidOrNone(member?.vaultCharacterId, `cast[${index}].vaultCharacterId`);
    });
  validateOptionalUuid(shot.camera?.vaultCameraId, 'camera.vaultCameraId');
  validateOptionalUuid(shot.camera?.followEntityId, 'camera.followEntityId');
  if (
    shot.camera?.followMode !== undefined &&
    shot.camera?.followMode !== null &&
    shot.camera.followMode !== 'track' &&
    shot.camera.followMode !== 'look' &&
    shot.camera.followMode !== 'chase' &&
    shot.camera.followMode !== 'lead'
  ) {
    throw fail('INVALID_INPUT', 400, "camera.followMode 只能是 'track'、'look'、'chase'、'lead' 或 null。");
  }
  if (
    shot.camera?.framing !== undefined &&
    shot.camera?.framing !== null &&
    !['center', 'left_third', 'right_third', 'ots_left', 'ots_right'].includes(shot.camera.framing)
  ) {
    throw fail('INVALID_INPUT', 400, "camera.framing 只能是 'center'、'left_third'、'right_third'、'ots_left'、'ots_right' 或 null。");
  }
  if (
    shot.camera?.damping !== undefined &&
    shot.camera?.damping !== null &&
    (!Number.isFinite(Number(shot.camera.damping)) || Number(shot.camera.damping) < 0 || Number(shot.camera.damping) > 1)
  ) {
    throw fail('INVALID_INPUT', 400, 'camera.damping 必须在 0 到 1 之间。');
  }
  if (
    shot.camera?.fstop !== undefined &&
    shot.camera?.fstop !== null &&
    (!Number.isFinite(Number(shot.camera.fstop)) || Number(shot.camera.fstop) < 1.2 || Number(shot.camera.fstop) > 22)
  ) {
    throw fail('INVALID_INPUT', 400, 'camera.fstop 必须在 1.2 到 22 之间。');
  }
  validateOptionalUuidOrNone(shot.vaultSceneId, 'vaultSceneId');
  if (shot.sceneRefId !== undefined && shot.sceneRefId !== null) {
    if (typeof shot.sceneRefId !== 'string' || !/^ref_[a-zA-Z0-9_-]{1,64}$/.test(shot.sceneRefId.trim())) {
      throw fail('INVALID_INPUT', 400, 'sceneRefId 格式不对。');
    }
  }
}

/** 白模部件的几何校验（契约 §13.3：c 是底面中心，cylinder/prism 的 s=[半径,高,0]；不许穿层高、不许出轮廓）。 */
export function validatePrim(room: { outline: [number, number][]; height: number } | null, prim: WhiteboxPrim, outside: boolean): void {
  if (prim.kind === 'cylinder' || prim.kind === 'prism') {
    if (Math.abs(prim.s[2]) > 0.001 || prim.s[0] <= 0 || prim.s[1] <= 0)
      throw fail('INVALID_INPUT', 422, '圆柱/棱柱的 s 要写 [半径, 高, 0]（不是直径，也不要占位 z）。');
  }
  if (prim.s.some((value) => !Number.isFinite(value) || value < 0)) throw fail('INVALID_INPUT', 422, '部件的尺寸要是正数。');
  if (!room) return;
  const top = prim.c[1] + prim.s[1];
  if (top > room.height + 0.05)
    throw fail('PRIM_TOO_TALL', 422, `这个部件高到 ${top.toFixed(2)} 米，超过层高 ${room.height} 米；c 是底面中心（y 一般是 0）。`);
  if (outside || prim.outside) return;
  // 按「底面中心」判：贴墙的墙心本来就压着轮廓线，按四角判会把正常墙体当成出界
  if (!insideRoom(room.outline, prim.c[0], prim.c[2]))
    throw fail('PRIM_OUTSIDE_ROOM', 422, '这个部件出了房间轮廓；本来就在室外（门外街面）的部件请标 outside: true。');
}

/** MVP-3：某个地点当前的白模。 */
export function currentWhitebox(document: CreativeDocument, placeId: string): Whitebox | undefined {
  return ((document.whiteboxes ?? []) as Whitebox[])
    .filter((box) => box.placeId === placeId)
    .sort((a, b) => a.version - b.version)
    .at(-1);
}

/** 写白模：同一批只升一次版本，之后的改动叠在同一版上。 */
function writeWhitebox(
  document: CreativeDocument,
  placeId: string,
  prims: WhiteboxPrim[],
  at: string,
  bumped: Set<string>,
): void {
  const boxes = (document.whiteboxes ?? []) as Whitebox[];
  if (bumped.has(placeId)) {
    const last = currentWhitebox(document, placeId);
    if (last) {
      last.prims = prims;
      last.updatedAt = at;
      return;
    }
  }
  const version = (currentWhitebox(document, placeId)?.version ?? 0) + 1;
  document.whiteboxes = [...boxes, { placeId, version, prims, updatedAt: at }];
  bumped.add(placeId);
}

/** 一个批次的纯计算：要么全成，要么抛错（调用方回滚事务）。 */
export function applyOps(
  document: CreativeDocument,
  ops: AnyCreativeOp[],
  options: ApplyOptions,
): ApplyOutcome {
  const next = clone(document);
  const applied: CreativeAppliedOp[] = [];
  const touchedEvents = new Set<string>();
  const redraws: { legId: string; hint?: string }[] = [];
  const ids = options.ids ?? randomUUID;
  const at = options.at ?? new Date().toISOString();
  /** 这一批里刚建出来的实体 id：同批的后续操作按名字引用时要优先认它们。 */
  const createdHere = new Set<string>();
  /** MVP-3：这一批已经升过版本的地点（同一批的多次部件改动叠在一版上）。 */
  const bumpedWhiteboxes = new Set<string>();
  /** 预览：解析不到的名字记在这里，不抛错。 */
  const unresolved = options.unresolved ?? new Set<string>();
  const tolerant = options.tolerant === true;
  const resolveSoft = <T,>(name: string | undefined, run: () => T, fallback: T): T => {
    try {
      return run();
    } catch (error) {
      if (!tolerant) throw error;
      if (name) unresolved.add(name);
      return fallback;
    }
  };

  for (const op of ops) {
    const summary = summaryOf(op, next);
    const opId = ids();
    const push = (result: CreativeAppliedOp['result'], summaryOverride?: string) =>
      applied.push({
        ...(op as CreativeOp),
        opId,
        actor: options.actor,
        summary: summaryOverride ?? summary,
        result,
      });

    switch (op.op) {
      case 'entity.add': {
        if (!ENTITY_KINDS.includes(op.entity.kind))
          throw fail('INVALID_INPUT', 400, '实体的种类只能是人物、地点、物件或组织。');
        if (!op.entity.name?.trim()) throw fail('INVALID_INPUT', 400, '实体要有名字。');
        // 重名不静默再建一个（验收 B3：重名会让后面按名字引用的整批对不上）。
        const duplicated = next.entities.find(
          (item) => item.name === op.entity.name.trim() || (item.aliases ?? []).includes(op.entity.name!.trim()),
        );
        // 预览：重名不整批报错，记进 unresolved（接受前要合并或改名），其余照画
        if (duplicated && tolerant) {
          unresolved.add(`${op.entity.name.trim()}（已存在，接受前要合并或改名）`);
          continue;
        }
        if (duplicated)
          throw fail(
            'ENTITY_EXISTS',
            409,
            `已经有一个叫「${op.entity.name.trim()}」的实体（${duplicated.kind === 'person' ? '人物' : duplicated.kind === 'place' ? '地点' : '对象'}）：先合并或改名，别重复建。`,
            { entityId: duplicated.id },
          );
        const entity: Entity = {
          ...(op.entity as Entity),
          // save_world 需要提前知道新实体 id（同批父级/合并都按 id 引用）；公开 entity.add 不传就照旧生成。
          id: (op.entity as { id?: string }).id ?? ids(),
          origin: { basis: 'author', by: 'user' },
          status: 'accepted',
          workRefs: [],
        };
        if (entity.kind === 'place') {
          const place = entity.place ?? {
            level: 'site' as PlaceLevel, parentId: null, geo: null, geoCertainty: 'unlocated' as const, connects: [],
          };
          if (!place.parentId) {
            const parentName = (entity as { parentName?: string }).parentName;
            if (parentName)
              place.parentId = tolerant
                ? resolveSoft(parentName, () => entityByName(next, parentName, createdHere).id, null)
                : entityByName(next, parentName, createdHere).id;
          }
          if (!PLACE_LEVELS.includes(place.level))
            throw fail('INVALID_INPUT', 400, '地点层级只能是世界、区域、城市、建筑、楼层、房间或场所。');
          entity.place = {
            ...place,
            connects: Array.isArray(place.connects) ? place.connects : [],
            geoCertainty: place.geo ? place.geoCertainty ?? 'area' : 'unlocated',
          };
        }
        if (entity.kind === 'person' && !entity.person) entity.person = { born: null, died: null };
        next.entities.push(entity);
        createdHere.add(entity.id);
        push({ entity });
        break;
      }
      case 'entity.update': {
        const index = next.entities.findIndex((item) => item.id === op.id);
        if (index < 0) throw fail('ENTITY_NOT_FOUND', 404, '这个人物或地点已经不在了。');
        const prev = next.entities[index]!;
        const patch = clone(op.patch ?? {}) as Partial<Entity> & Record<string, unknown>;
        if (patch.place && prev.place?.blenderScene !== undefined && !('blenderScene' in patch.place)) {
          patch.place = { ...patch.place, blenderScene: clone(prev.place.blenderScene) };
        }
        if (patch.place && prev.place?.refs !== undefined && !('refs' in patch.place)) {
          patch.place = { ...patch.place, refs: clone(prev.place.refs) };
        }
        next.entities[index] = {
          ...prev,
          ...patch,
          id: prev.id,
          origin: prev.origin,
          status: patch.status ?? prev.status,
        };
        push({ entity: next.entities[index] });
        break;
      }
      case 'entity.remove': {
        const entity = findEntity(next, op.id);
        const used: string[] = [];
        for (const event of next.events)
          if (event.placeId === entity.id || event.participants.some((item) => item.entityId === entity.id))
            used.push(`事件「${event.title}」`);
        for (const other of next.entities)
          if (other.place?.parentId === entity.id) used.push(`地点「${other.name}」的上级`);
        for (const relation of next.relations)
          if (relation.a === entity.id || relation.b === entity.id) used.push(`关系「${relation.label}」`);
        if (used.length)
          throw fail('IN_USE', 409, `「${entity.name}」还被引用：${used.slice(0, 5).join('、')}${used.length > 5 ? ` 等 ${used.length} 处` : ''}。先改掉这些再删。`, { references: used.slice(0, 20) });
        next.entities = next.entities.filter((item) => item.id !== entity.id);
        next.edits = next.edits.filter((edit) => edit.target?.placeId !== entity.id);
        push({ removedId: entity.id });
        break;
      }
      case 'relation.add': {
        const relation: Relation = {
          ...(op.relation as Relation),
          id: ids(),
          origin: { basis: 'author', by: 'user' },
          status: 'accepted',
        };
        findEntity(next, relation.a);
        findEntity(next, relation.b);
        next.relations.push(relation);
        push({});
        break;
      }
      case 'relation.update': {
        const index = next.relations.findIndex((item) => item.id === op.id);
        if (index < 0) throw fail('RELATION_NOT_FOUND', 404, '这条关系已经不在了。');
        next.relations[index] = { ...next.relations[index], ...clone(op.patch), id: next.relations[index].id };
        push({});
        break;
      }
      case 'relation.remove': {
        next.relations = next.relations.filter((item) => item.id !== op.id);
        push({ removedId: op.id });
        break;
      }
      case 'event.add': {
        const input = op.event;
        if (!input.title?.trim()) throw fail('INVALID_INPUT', 400, '事件要有标题。');
        if (!input.participants?.length)
          throw fail('INVALID_INPUT', 400, '事件至少要有一个参与者。');
        const participants = input.participants
          .map((participant) => {
            if (!tolerant) return resolveParticipant(next, participant, createdHere);
            const resolved = resolveSoft(participant.entityName, () => resolveParticipant(next, participant, createdHere), null);
            return resolved;
          })
          .filter((item): item is { entityId: string; as: Participation } => item !== null);
        const placeName = input.placeName;
        const placeId =
          input.placeId ??
          (placeName ? resolveSoft(placeName, () => entityByName(next, placeName, createdHere).id, null) : null);
        if (placeId) findEntity(next, placeId);
        const start = parseInput(next, input.start, '开始时间');
        const end = parseInput(next, input.end, '结束时间');
        const event: WorldEvent = {
          ...(input as unknown as WorldEvent),
          participants,
          placeId,
          id: (input as { id?: string }).id ?? ids(),
          start,
          end,
          origin: { basis: 'author', by: 'user' },
          status: 'accepted',
          gaps: [],
          workRefs: [],
        };
        if (boundsOf(start).start !== null && boundsOf(end).end !== null && boundsOf(end).end! < boundsOf(start).start!)
          throw fail('INVALID_INPUT', 400, '结束时间早于开始时间。');
        event.gaps = gapsOf(event, next);
        next.events.push(event);
        touchedEvents.add(event.id);
        push({ event });
        break;
      }
      case 'event.update': {
        const index = next.events.findIndex((item) => item.id === op.id);
        if (index < 0) throw fail('EVENT_NOT_FOUND', 404, '这条事件已经不在了。');
        const patch = clone(op.patch ?? {}) as Record<string, unknown>;
        const startPatch = patch.start as { input: string; calendar?: string } | undefined;
        const endPatch = patch.end as { input: string; calendar?: string } | undefined;
        delete patch.start;
        delete patch.end;
        delete patch.gaps;
        if (Array.isArray(patch.participants))
          patch.participants = (patch.participants as { entityId?: string; entityName?: string; as: Participation }[])
            .map((participant) => {
              if (!tolerant) return resolveParticipant(next, participant, createdHere);
              return resolveSoft(participant.entityName, () => resolveParticipant(next, participant, createdHere), null);
            })
            .filter((item): item is { entityId: string; as: Participation } => item !== null);
        if (typeof patch.placeName === 'string' && !patch.placeId)
          patch.placeId = tolerant
            ? resolveSoft(patch.placeName, () => entityByName(next, patch.placeName as string, createdHere).id, null)
            : entityByName(next, patch.placeName, createdHere).id;
        if (typeof patch.placeId === 'string') findEntity(next, patch.placeId);
        const merged: WorldEvent = {
          ...next.events[index],
          ...(patch as Partial<WorldEvent>),
          id: next.events[index].id,
        };
        if (startPatch) merged.start = parseInput(next, startPatch, '开始时间');
        if (endPatch) merged.end = parseInput(next, endPatch, '结束时间');
        const s = boundsOf(merged.start).start;
        const e = boundsOf(merged.end).end;
        if (s !== null && e !== null && e < s) throw fail('INVALID_INPUT', 400, '结束时间早于开始时间。');
        merged.gaps = gapsOf(merged, next);
        next.events[index] = merged;
        touchedEvents.add(merged.id);
        push({ event: merged });
        break;
      }
      case 'event.remove': {
        next.events = next.events.filter((item) => item.id !== op.id);
        next.proposals = next.proposals.filter(
          (proposal) => !proposal.ops.some((item) => item.op === 'event.add' && (item as { event?: { title?: string } }).event?.title === op.id),
        );
        push({ removedId: op.id });
        break;
      }
      case 'mode.set': {
        if (!op.mode.name?.trim()) throw fail('INVALID_INPUT', 400, '交通方式要有名字。');
        if (!Number.isFinite(op.mode.kmPerHour) || op.mode.kmPerHour <= 0)
          throw fail('INVALID_INPUT', 400, '速度要大于 0（每小时多少公里）。');
        if (!['road', 'water', 'any', 'none'].includes(op.mode.network))
          throw fail('INVALID_INPUT', 400, '交通方式用的路网只能是道路、水路、任意或不用路网。');
        const index = next.modes.findIndex((item) => item.id === op.mode.id);
        if (index >= 0) next.modes[index] = { ...op.mode };
        else next.modes.push({ ...op.mode });
        push({});
        break;
      }
      case 'mode.remove': {
        next.modes = next.modes.filter((item) => item.id !== op.id);
        push({ removedId: op.id });
        break;
      }
      case 'rule.set': {
        if (!op.rule.text?.trim()) throw fail('INVALID_INPUT', 400, '规则要有正文。');
        const rule: WorldRule = {
          ...op.rule,
          origin: { basis: 'author', by: 'user' },
          status: 'accepted',
        };
        const index = next.rules.findIndex((item) => item.id === rule.id);
        if (index >= 0) next.rules[index] = rule;
        else next.rules.push(rule);
        push({});
        break;
      }
      case 'rule.remove': {
        next.rules = next.rules.filter((item) => item.id !== op.id);
        push({ removedId: op.id });
        break;
      }
      case 'edit.add': {
        const raw = op.edit as MapEdit & { valid?: { from?: unknown; to?: unknown } };
        const edit: MapEdit = {
          ...(op.edit as MapEdit),
          valid: {
            from: parseOptionalTime(next, raw.valid?.from, '生效开始时间'),
            to: parseOptionalTime(next, raw.valid?.to, '生效结束时间'),
          },
          id: ids(),
          origin: { basis: 'author', by: 'user' },
          status: 'accepted',
          needsRemap: needsRemap(op.edit.target, op.edit.effect),
        };
        if (edit.effect === 'add' && !edit.geometry)
          throw fail('INVALID_INPUT', 400, '新增改造要有几何。');
        if (edit.target?.placeId) findEntity(next, edit.target.placeId);
        next.edits.push(edit);
        push({ edit });
        break;
      }
      case 'edit.update': {
        const index = next.edits.findIndex((item) => item.id === op.id);
        if (index < 0) throw fail('EDIT_NOT_FOUND', 404, '这条改造已经不在了。');
        const patch = clone(op.patch) as Partial<MapEdit> & { valid?: { from?: unknown; to?: unknown } };
        if (patch.valid)
          patch.valid = {
            from: parseOptionalTime(next, patch.valid.from, '生效开始时间'),
            to: parseOptionalTime(next, patch.valid.to, '生效结束时间'),
          };
        next.edits[index] = {
          ...next.edits[index],
          ...patch,
          id: next.edits[index].id,
          needsRemap: needsRemap(next.edits[index].target, next.edits[index].effect),
        };
        push({ edit: next.edits[index] });
        break;
      }
      case 'edit.remove': {
        next.edits = next.edits.filter((item) => item.id !== op.id);
        push({ removedId: op.id });
        break;
      }
      case 'route.draw': {
        if (op.path?.type !== 'LineString' || op.path.coordinates.length < 2)
          throw fail('INVALID_INPUT', 400, '手绘路线至少要有两个点。');
        const voided = voidRouteProposals(next, op.legId, '作者手绘了新路线', at);
        next.manualRoutes = [...next.manualRoutes.filter((item) => item.legId !== op.legId), { legId: op.legId, path: clone(op.path) }];
        next.inferredRoutes = next.inferredRoutes.filter((item) => item.legId !== op.legId);
        next.routeFailures = next.routeFailures.filter((item) => item.legId !== op.legId);
        push(
          voided[0] ? { proposal: voided[0] } : {},
          voided.length ? `画了一段路线，作废了同一段的 ${voided.length} 条推断提议` : undefined,
        );
        break;
      }
      case 'route.redraw': {
        redraws.push({ legId: op.legId, ...(op.hint ? { hint: op.hint } : {}) });
        const voided = voidRouteProposals(next, op.legId, '作者让 AI 重画了这段路线，旧的推断不作数', at);
        next.inferredRoutes = next.inferredRoutes.filter((item) => item.legId !== op.legId);
        next.routeFailures = next.routeFailures.filter((item) => item.legId !== op.legId);
        push(
          voided[0] ? { proposal: voided[0] } : {},
          voided.length ? `让 AI 重画路线，作废了旧的 ${voided.length} 条推断提议` : undefined,
        );
        break;
      }
      case 'proposal.decide': {
        const index = next.proposals.findIndex((item) => item.id === op.id);
        if (index < 0) throw fail('PROPOSAL_NOT_FOUND', 404, '这条提议已经不在了。');
        const proposal = next.proposals[index];
        if (proposal.status !== 'pending' && proposal.status !== 'deferred')
          throw fail('PROPOSAL_SETTLED', 409, '这条提议已经处理过了。');
        if (proposal.kind === 'text_edit' && op.decision === 'accepted')
          throw fail('INVALID_INPUT', 400, '正文提议要在作品里接受（text.accept），不在世界观批次里。');
        const chosen = op.candidate !== undefined ? proposal.candidates?.[op.candidate] : undefined;
        if (op.candidate !== undefined && !chosen) throw fail('INVALID_INPUT', 400, '没有这个候选。');
        // 页面只发「接受」时，用提议自己带的 ops（路线、经历、合并候选都靠它）。
        let decideOps = op.ops ?? chosen?.ops ?? proposal.ops ?? [];
        next.proposals[index] = {
          ...proposal,
          status: op.decision,
          resolution: {
            decision: op.decision,
            reason:
              op.decision === 'accepted' ? '作者接受了这条提议。' : op.decision === 'rejected' ? '作者拒绝了这条提议。' : '作者暂缓了这条提议。',
            at,
            by: options.actor,
          },
        };
        // 地点已经有房间就别再被提议里的 room 覆盖（契约 §13.8）
        const roomSetTargets = new Set(
          decideOps
            .filter((item) => item.op === 'place.room.set')
            .map((item) => (item as { placeId?: string }).placeId)
            .filter((placeId): placeId is string => Boolean(placeId)),
        );
        for (const placeId of roomSetTargets) {
          const place = next.entities.find((item) => item.id === placeId);
          if (place?.place?.room)
            decideOps = decideOps.filter((item) => !(item.op === 'place.room.set' && (item as { placeId?: string }).placeId === placeId));
        }
        // 接受镜头表：默认替换同一场的现有镜头（契约 §13.8 复验 4），replaceShots:false 才追加
        if (op.decision === 'accepted' && proposal.kind === 'shots' && (op.replaceShots ?? true)) {
          const scenes = new Set(
            decideOps
              .filter((item) => item.op === 'shot.add')
              .map((item) => `${(item as { shot?: { workId?: string; sceneId?: string } }).shot?.workId}|${(item as { shot?: { workId?: string; sceneId?: string } }).shot?.sceneId}`),
          );
          next.shots = ((next.shots ?? []) as { workId?: string; sceneId?: string }[]).filter(
            (shot) => !scenes.has(`${shot.workId}|${shot.sceneId}`),
          );
        }
        // 「修改后接受」：页面改过的 ops 先执行，再把提议标成接受。
        if (op.decision === 'accepted' && decideOps.length) {
          const nested = applyOps(next, decideOps, options);
          Object.assign(next, nested.next);
          applied.push(...nested.applied);
          for (const id of nested.touchedEvents) touchedEvents.add(id);
        }
        if (op.decision === 'accepted' && proposal.kind === 'route') {
          const inferred = next.inferredRoutes.find((item) => item.proposalId === proposal.id);
          if (inferred) {
            next.manualRoutes = [
              ...next.manualRoutes.filter((item) => item.legId !== inferred.legId),
              { legId: inferred.legId, path: inferred.path },
            ];
            next.inferredRoutes = next.inferredRoutes.filter((item) => item.proposalId !== proposal.id);
          }
        }
        push({ proposal: next.proposals[index] });
        break;
      }
      case 'constraint.drop': {
        const event = findEvent(next, op.eventId);
        if (!LIFECYCLE_FIELDS.includes(op.field as (typeof LIFECYCLE_FIELDS)[number]))
          throw fail('INVALID_INPUT', 400, '只能删时间、地点、参与方式、叙述性质、父级这几类约束。');
        const field = op.field;
        if (field === 'start')
          event.start = { t: null, label: '未定', certainty: 'unknown', calendar: event.start.calendar, relative: null };
        else if (field === 'end')
          event.end = { t: null, label: '未定', certainty: 'unknown', calendar: event.end.calendar, relative: null };
        else if (field === 'place') event.placeId = null;
        else if (field === 'parent' && event.placeId) {
          const place = next.entities.find((item) => item.id === event.placeId);
          if (place?.place) place.place = { ...place.place, parentId: null };
        } else if (field === 'narrative') event.narrative = 'hypothetical';
        else if (field === 'presence')
          event.participants = event.participants.map((item) => ({ ...item, as: 'mentioned' as const }));
        else if (field === 'died')
          for (const participant of event.participants) {
            const person = next.entities.find((item) => item.id === participant.entityId);
            if (person?.person) person.person = { ...person.person, died: null };
          }
        event.gaps = gapsOf(event, next);
        touchedEvents.add(event.id);
        push({ event });
        break;
      }
      // ── MVP-3：白模与镜头 ──
      case 'place.map.set': {
        const place = next.entities.find((item) => item.id === op.placeId);
        if (!place || place.kind !== 'place') throw fail('ENTITY_NOT_FOUND', 404, '没有这个地点。');
        if (op.map) {
          const bounds = op.map.bounds;
          if (!Array.isArray(bounds) || bounds.length !== 4 || bounds.some((value) => !Number.isFinite(Number(value))))
            throw fail('INVALID_INPUT', 422, '局部地图范围要四个数。');
          if (bounds[2]! <= bounds[0]! || bounds[3]! <= bounds[1]!) throw fail('INVALID_INPUT', 422, '局部地图范围要对。');
        }
        place.place = { ...(place.place ?? { level: 'room', parentId: null, geo: null, geoCertainty: 'unlocated', connects: [] }), localMap: op.map ? clone(op.map) : null };
        push({ placeId: place.id });
        break;
      }
      case 'place.room.set': {
        const place = next.entities.find((item) => item.id === op.placeId);
        if (!place || place.kind !== 'place') throw fail('ENTITY_NOT_FOUND', 404, '没有这个地点。');
        const room = op.room;
        if (!Array.isArray(room.outline) || room.outline.length < 3)
          throw fail('INVALID_INPUT', 422, '房间轮廓至少要三个点。');
        if (!(room.height > 0.5 && room.height < 30)) throw fail('INVALID_INPUT', 422, '层高要在 0.5–30 米之间。');
        // 只补房间，不动 place.geo / level / parentId 这些
        place.place = { ...(place.place ?? { level: 'room', parentId: null, geo: null, geoCertainty: 'unlocated', connects: [] }), room };
        push({ placeId: op.placeId });
        break;
      }
      case 'whitebox.prim.add':
      case 'whitebox.prim.update':
      case 'whitebox.prim.remove': {
        const placeId = op.placeId;
        const place = next.entities.find((item) => item.id === placeId);
        if (place && place.kind !== 'place') throw fail('INVALID_INPUT', 400, '白模只能挂在地点上。');
        const before = currentWhitebox(next, placeId);
        const prims: WhiteboxPrim[] = JSON.parse(JSON.stringify(before?.prims ?? []));
        if (op.op === 'whitebox.prim.add') {
          const prim = { ...op.prim, id: (op.prim as { id?: string }).id ?? ids() } as WhiteboxPrim;
          // 绑定格式先于容错几何：预览也不能把非法 UUID 放过
          validateOptionalUuid(prim.vaultModelId, 'prim.vaultModelId');
          try {
            validatePrim(place?.place?.room ?? null, prim, Boolean(prim.outside));
          } catch (error) {
            // 预览：几何不合规的部件跳过并记进 unresolved，其余照画
            if (tolerant) {
              unresolved.add(`${String(prim.label ?? prim.kind)}：${(error as Error).message}`);
              continue;
            }
            throw error;
          }
          // 同一个 key 再交一次 = 改这件（改版合并、作者拖过都靠它，不会越堆越多）
          const sameKey = prim.key ? prims.findIndex((item) => item.key === prim.key) : -1;
          if (sameKey >= 0) prims[sameKey] = { ...prims[sameKey], ...prim } as WhiteboxPrim;
          else prims.push(prim);
        } else if (op.op === 'whitebox.prim.update') {
          const index = prims.findIndex((item) => item.id === op.id);
          if (index < 0) throw fail('PRIM_NOT_FOUND', 404, '白模里没有这个部件。');
          validateOptionalUuid(op.patch.vaultModelId, 'prim.vaultModelId');
          const touched = Boolean(op.patch.c || op.patch.s || op.patch.rotY);
          const merged = { ...prims[index], ...op.patch, ...(touched && prims[index].from !== 'shell' ? { from: 'author' as const } : {}) };
          // 作者拖动也要过同一套硬约束（出房间、超高、穿模靠不重叠由前端另外提示）
          try {
            validatePrim(place?.place?.room ?? null, merged, Boolean(merged.outside));
          } catch (error) {
            if (tolerant) unresolved.add(`${merged.label ?? merged.kind}：${(error as Error).message}`);
            else throw error;
          }
          prims[index] = merged;
        } else {
          const index = prims.findIndex((item) => item.id === op.id);
          if (index < 0) throw fail('PRIM_NOT_FOUND', 404, '白模里没有这个部件。');
          prims.splice(index, 1);
        }
        writeWhitebox(next, placeId, prims, at, bumpedWhiteboxes);
        const box = currentWhitebox(next, placeId)!;
        // 先接受镜头、后接受白模：同一地点上引用旧版（含 0）的镜头直接升到新版本，不标旧
        next.shots = ((next.shots ?? []) as Shot[]).map((shot) =>
          // 只把「还没有白模版本（0）」的镜头直接升到这一版；已经有版本的保持原样，由 stale 提示
          shot.placeId === placeId && shot.whiteboxVersion === 0 ? { ...shot, whiteboxVersion: box.version } : shot,
        );
        push({ placeId, version: box.version });
        break;
      }
      case 'shot.add': {
        const raw = { ...op.shot, id: (op.shot as { id?: string }).id ?? ids() } as Shot;
        // 同轮先接受白模、后接受镜头：镜头提议里的 whiteboxVersion=0 自动对齐当前白模版本，不误报「依据旧了」
        const box = raw.placeId && raw.whiteboxVersion === 0 ? currentWhitebox(next, raw.placeId) : null;
        const shot = box ? { ...raw, whiteboxVersion: box.version } : raw;
        validateShotVaultBindings(shot);
        next.shots = [...((next.shots ?? []) as Shot[]), shot];
        push({ shot });
        break;
      }
      case 'shot.update': {
        const list = (next.shots ?? []) as Shot[];
        const index = list.findIndex((item) => item.id === op.id);
        if (index < 0) throw fail('SHOT_NOT_FOUND', 404, '没有这个镜头。');
        validateShotVaultBindings(op.patch);
        list[index] = { ...list[index], ...op.patch };
        next.shots = list;
        push({ shot: list[index] });
        break;
      }
      case 'shot.remove': {
        const list = ((next.shots ?? []) as Shot[]).filter((item) => item.id !== op.id);
        if (list.length === ((next.shots ?? []) as Shot[]).length) throw fail('SHOT_NOT_FOUND', 404, '没有这个镜头。');
        next.shots = list;
        push({ id: op.id });
        break;
      }
      case 'shot.reorder': {
        const list = (next.shots ?? []) as Shot[];
        const sceneIds = new Set(op.order);
        const ordered = op.order.map((id, index) => {
          const shot = list.find((item) => item.id === id);
          if (!shot) throw fail('SHOT_NOT_FOUND', 404, '排序里有不存在的镜头。');
          return { ...shot, n: index + 1 };
        });
        const rest = list.filter((item) => item.sceneId !== list.find((shot) => sceneIds.has(shot.id))?.sceneId);
        next.shots = [...rest, ...ordered];
        push({ sceneId: op.sceneId });
        break;
      }
      case 'world.set': {
        if (op.patch.title !== undefined && !String(op.patch.title).trim())
          throw fail('INVALID_INPUT', 400, '世界观要有名字。');
        if (op.patch.title !== undefined) next.title = String(op.patch.title);
        if (op.patch.basemap !== undefined) next.basemap = clone(op.patch.basemap);
        // MVP-2：画风（同一世界观共用）
        if (op.patch.artStyle !== undefined) next.artStyle = op.patch.artStyle ? String(op.patch.artStyle) : null;
        if (op.patch.conceptArts !== undefined) next.conceptArts = clone(op.patch.conceptArts);
        push({});
        break;
      }
      case 'world.restore': {
        // 46：撤销的内部恢复操作。公开 /ops 入口没有这个 op，进来也一律拒绝。
        if (!options.internal) throw fail('INVALID_INPUT', 400, '这个操作只由服务端的撤销接口使用。');
        applyUndoChanges(next, op.undo);
        push({});
        break;
      }
      case 'text.set':
        // 正文改动只走作品接口（text.accept），世界观账本不管正文。
        throw fail('INVALID_INPUT', 400, '正文改动要在作品里落实（text.accept），这里只改世界观。');
      default:
        throw fail('INVALID_INPUT', 400, '不认识这个操作。');
    }
  }

  return { next, applied, touchedEvents: [...touchedEvents], redraws };
}

/** 目标对不上就显示待确认，不静默改别的（19 §3）。 */
export function needsRemap(target: MapEdit['target'], effect: MapEdit['effect']): boolean {
  if (effect === 'add') return false;
  if (!target) return true;
  return !target.osm && !target.area && !target.placeId;
}

/** 快照里的 World 投影：修订号、版本、时间轴默认范围、路网状态。 */
export function worldOf(
  dossierId: string,
  document: CreativeDocument,
  revision: number,
  versions: { latest: number; draftChanges: number },
): World {
  const timeOf = (time: { t?: number | null } | undefined, edge: 'start' | 'end'): number | null => {
    if (!time) return null;
    if (typeof time.t === 'number') return time.t;
    const bounds = boundsOf(time as never);
    return edge === 'start' ? bounds.start : bounds.end;
  };
  // 最早开始 → 最晚结束（按事件自己的 t；只有区间型事件没有 t 时才用区间端点）
  const withTime = document.events
    .map((event) => ({ event, start: timeOf(event.start, 'start'), end: timeOf(event.end, 'end') }))
    .filter((item): item is { event: (typeof document.events)[number]; start: number; end: number } => item.start !== null && item.end !== null);
  const timeSpan = withTime.length
    ? {
        from: withTime.reduce((first, item) => (item.start < first.start ? item : first)).event.start,
        to: withTime.reduce((last, item) => (item.end > last.end ? item : last)).event.end,
      }
    : null;
  return {
    id: dossierId,
    dossierId,
    title: document.title,
    revision,
    version: versions,
    basemap: document.basemap,
    artStyle: document.artStyle ?? null,
    timeSpan,
    calendars: document.calendars,
    network: document.network,
    ...(document.conceptArts?.length ? { conceptArts: document.conceptArts } : {}),
  };
}

/** 已经被引用到的 id：删之前先看（服务端生成修法也用它）。 */
export function referencesOf(document: CreativeDocument, entityId: string): string[] {
  const used: string[] = [];
  for (const event of document.events) {
    if (event.placeId === entityId) used.push(`事件「${event.title}」的地点`);
    if (event.participants.some((item) => item.entityId === entityId)) used.push(`事件「${event.title}」的参与者`);
    if (event.travel?.fromId === entityId || event.travel?.toId === entityId) used.push(`事件「${event.title}」的起讫`);
  }
  for (const entity of document.entities)
    if (entity.place?.parentId === entityId) used.push(`地点「${entity.name}」的上级`);
  for (const relation of document.relations)
    if (relation.a === entityId || relation.b === entityId) used.push(`关系「${relation.label}」`);
  for (const edit of document.edits)
    if (edit.target?.placeId === entityId) used.push(`改造「${edit.title}」`);
  return used;
}

export function legIdFor(entityId: string, fromEventId: string, toEventId: string): string {
  // 稳定 id：同一段行程每次算出来都一样，页面手绘、AI 重画都按它对齐。
  return `leg_${entityId.replace(/-/g, '').slice(0, 8)}_${fromEventId.replace(/-/g, '').slice(0, 8)}_${toEventId.replace(/-/g, '').slice(0, 8)}`;
}

export function legPathOf(document: CreativeDocument, leg: CreativeRouteLeg): CreativeRouteLeg['path'] {
  const manual = document.manualRoutes.find((item) => item.legId === leg.id);
  if (manual) return manual.path;
  const inferred = document.inferredRoutes.find((item) => item.legId === leg.id);
  return inferred ? inferred.path : null;
}

export function modeOf(document: CreativeDocument, modeId: string | null): TransportMode | null {
  if (!modeId) return null;
  return document.modes.find((item) => item.id === modeId) ?? null;
}

export { fail as creativeFailure };
