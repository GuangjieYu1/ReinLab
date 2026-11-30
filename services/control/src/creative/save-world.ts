/**
 * 46：把顾问这一轮已经定下的内容合成一次 save_world 批次。
 *
 * 纯计算：按 id → 名字/别名解析实体，先建父级再挂子级，同名同批可互相引用；
 * 规则按 id / 唯一文本关键词替换；mergeFrom 先重连引用再删副项。
 * 解析不了或多义时抛错，调用方整批回滚，不写半批。
 */

import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  CreativeOp,
  Entity,
  EntityKind,
  LngLat,
  PlaceLevel,
  Relation,
  WorldEvent,
  WorldRule,
} from '@reinlab/contracts';
import { ApiFailure } from '../api/errors';
import type { CreativeDocument } from './world';

export type SaveWorldInput = {
  worldTitle?: unknown;
  artStyle?: unknown;
  entities?: unknown;
  removeEntities?: unknown;
  events?: unknown;
  removeEvents?: unknown;
  rules?: unknown;
  removeRules?: unknown;
};

export type SaveWorldPlan = {
  ops: CreativeOp[];
  /** 没法自动并入、原样保留的差异（给回复用）。 */
  warnings: string[];
};

const fail = (status: 400 | 404 | 409 | 422, message: string, extra?: Record<string, unknown>) =>
  new ApiFailure('SAVE_WORLD_INVALID', status, message, extra);

const textOf = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const unique = (values: string[]): string[] => [...new Set(values.map((item) => item.trim()).filter(Boolean))];

const ENTITY_KINDS: EntityKind[] = ['person', 'place', 'item', 'org'];
const PLACE_LEVELS: PlaceLevel[] = ['world', 'region', 'city', 'building', 'floor', 'room', 'site'];
const PARTICIPATION = ['actor', 'present', 'remote', 'mentioned'];
const EVENT_KINDS = ['stay', 'travel', 'interaction', 'birth', 'death', 'other'];
const NARRATIVES = ['fact', 'hearsay', 'dream', 'hypothetical', 'flashback'];
const MACHINE_KINDS = ['teleport', 'remote_presence', 'resurrection', 'custom'];

const entityLabel = (kind: EntityKind): string =>
  ({ person: '人物', place: '地点', item: '物件', org: '组织' })[kind];

const candidatesOf = (entities: { id: string; name: string; kind: EntityKind }[]) =>
  entities.map((item) => `${item.name}（${entityLabel(item.kind)}，${item.id}）`).join('、');

type RoomPlan = {
  outline: [number, number][];
  height: number;
  origin: LngLat | null;
  heading: number;
};

const parseRoom = (raw: unknown, existing: Entity | undefined): RoomPlan => {
  if (!raw || typeof raw !== 'object') throw fail(422, 'room 要写 { widthM, depthM, heightM }（米）。');
  const row = raw as Record<string, unknown>;
  const width = Number(row.widthM);
  const depth = Number(row.depthM);
  const height = Number(row.heightM);
  if (![width, depth, height].every((value) => Number.isFinite(value) && value > 0))
    throw fail(422, '房间的宽、深、高都要是正数（米）。');
  if (!(height > 0.5 && height < 30)) throw fail(422, '层高要在 0.5–30 米之间。');
  const current = existing?.place?.room ?? null;
  return {
    outline: [
      [-width / 2, -depth / 2],
      [width / 2, -depth / 2],
      [width / 2, depth / 2],
      [-width / 2, depth / 2],
    ],
    height,
    origin: current?.origin ?? null,
    heading: current?.heading ?? 0,
  };
};

type EntityPlan = {
  id: string;
  exists: boolean;
  doc?: Entity;
  kind: EntityKind;
  name: string;
  aliases: string[];
  summary?: string;
  look?: string;
  level?: PlaceLevel;
  parentProvided: boolean;
  parentName: string | null;
  parentId?: string | null;
  room?: RoomPlan;
  mergeFrom: string[];
};

const planMatches = (plan: EntityPlan, name: string): boolean =>
  plan.name === name || plan.aliases.includes(name);

const docMatches = (entity: Entity, name: string): boolean =>
  entity.name === name || (entity.aliases ?? []).includes(name);

const resolvePlace = (
  document: CreativeDocument,
  plans: EntityPlan[],
  name: string,
  field: string,
): { id: string; name: string } => {
  const map = new Map<string, { id: string; name: string; kind: EntityKind }>();
  for (const entity of document.entities)
    if (entity.kind === 'place' && docMatches(entity, name)) map.set(entity.id, entity);
  for (const plan of plans)
    if (plan.kind === 'place' && planMatches(plan, name)) map.set(plan.id, plan);
  const found = [...map.values()];
  if (!found.length) throw fail(404, `${field}「${name}」还没有入账：先把它建出来，或换一个现有地点。`);
  if (found.length > 1)
    throw fail(422, `${field}「${name}」对上了 ${found.length} 个地点，请消歧：${candidatesOf(found)}。`);
  return found[0];
};

const machineOf = (value: unknown): WorldRule['machine'] => {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  const kind = textOf(row.kind);
  if (!MACHINE_KINDS.includes(kind)) return null;
  return {
    kind: kind as NonNullable<WorldRule['machine']>['kind'],
    params: row.params && typeof row.params === 'object' ? (row.params as Record<string, unknown>) : {},
  };
};

const participantsOf = (value: unknown): WorldEvent['participants'] =>
  listOf(value).map((item) => {
    const row = (item ?? {}) as Record<string, unknown>;
    const as = textOf(row.as);
    return {
      entityId: textOf(row.entityId),
      ...(textOf(row.name) ? { entityName: textOf(row.name) } : {}),
      as: (PARTICIPATION.includes(as) ? as : 'actor') as WorldEvent['participants'][number]['as'],
    };
  });

const placeIdFor = (document: CreativeDocument, plans: EntityPlan[], raw: unknown, field: string): string | null => {
  if (raw === null || raw === undefined) return null;
  const name = textOf(raw);
  if (!name) return null;
  return resolvePlace(document, plans, name, field).id;
};

/** 主流程：现有文档 + 工具入参 → 一批 op。任一步解析不了就抛错，不返回半批。 */
export function planSaveWorld(document: CreativeDocument, input: SaveWorldInput): SaveWorldPlan {
  const warnings: string[] = [];
  const ops: CreativeOp[] = [];

  // 标题/画风先写入，后面的 op 都以新世界名为准（diff 也能看到）。
  {
    const patch: Record<string, unknown> = {};
    if (input.worldTitle !== undefined) {
      const title = textOf(input.worldTitle);
      if (!title) throw fail(400, '世界观标题不能为空。');
      if (title !== document.title) patch.title = title;
    }
    if (input.artStyle !== undefined) {
      const style = input.artStyle === null ? null : textOf(input.artStyle) || null;
      if (style !== (document.artStyle ?? null)) patch.artStyle = style;
    }
    if (Object.keys(patch).length) ops.push({ op: 'world.set', patch: patch as never });
  }

  // ── 1 实体解析（id → 名字/别名；本批新建也能被后面的条目引用）──
  const plans: EntityPlan[] = [];
  for (const raw of listOf(input.entities)) {
    const row = (raw ?? {}) as Record<string, unknown>;
    const kind = textOf(row.kind) as EntityKind;
    const name = textOf(row.name);
    if (!ENTITY_KINDS.includes(kind)) throw fail(400, '实体的种类只能是人物、地点、物件或组织。');
    if (!name) throw fail(400, '实体要有名字。');
    const inputId = textOf(row.id) || null;
    let matches: { id: string; name: string; kind: EntityKind; plan?: EntityPlan; doc?: Entity }[] = [];

    if (inputId) {
      const plan = plans.find((item) => item.id === inputId);
      const doc = document.entities.find((item) => item.id === inputId);
      if (plan) matches = [{ id: plan.id, name: plan.name, kind: plan.kind, plan }];
      else if (doc) matches = [{ id: doc.id, name: doc.name, kind: doc.kind, doc }];
      else throw fail(404, `找不到 id 为「${inputId}」的实体。`);
    } else {
      const byId = new Map<string, { id: string; name: string; kind: EntityKind; plan?: EntityPlan; doc?: Entity }>();
      for (const entity of document.entities)
        if (docMatches(entity, name)) byId.set(entity.id, { id: entity.id, name: entity.name, kind: entity.kind, doc: entity });
      for (const plan of plans)
        if (planMatches(plan, name)) byId.set(plan.id, { id: plan.id, name: plan.name, kind: plan.kind, plan });
      matches = [...byId.values()];
    }

    if (matches.length) {
      if (matches.some((item) => item.kind !== kind))
        throw fail(422, `「${name}」对上了不同种类的实体，请消歧：${candidatesOf(matches)}。`, {
          candidates: matches.map((item) => ({ id: item.id, name: item.name, kind: item.kind })),
        });
      if (matches.length > 1)
        throw fail(422, `「${name}」对上了 ${matches.length} 个同类实体，请用 id 或更准确的名字：${candidatesOf(matches)}。`, {
          candidates: matches.map((item) => ({ id: item.id, name: item.name, kind: item.kind })),
        });
    }

    let plan = matches[0]?.plan;
    if (!plan && matches[0]?.doc) {
      const doc = matches[0].doc;
      plan = {
        id: doc.id,
        exists: true,
        doc,
        kind: doc.kind,
        name: doc.name,
        aliases: unique(doc.aliases ?? []).filter((alias) => alias !== doc.name),
        ...(doc.summary !== undefined ? { summary: doc.summary } : {}),
        ...(doc.kind === 'person' && doc.person?.look ? { look: doc.person.look } : {}),
        ...(doc.place?.level ? { level: doc.place.level } : {}),
        parentProvided: false,
        parentName: doc.place?.parentId ?? null,
        ...(doc.place ? { parentId: doc.place.parentId ?? null } : {}),
        mergeFrom: [],
      };
      plans.push(plan);
    }
    if (!plan) {
      plan = {
        id: randomUUID(),
        exists: false,
        kind,
        name,
        aliases: [],
        parentProvided: false,
        parentName: null,
        mergeFrom: [],
      };
      plans.push(plan);
    }

    // 改名：用别名指到它时保留正名；用新名字时才换正名，旧名留作别名。
    if (name !== plan.name && plan.aliases.includes(name)) {
      // 作者用别名指代；正名不动。
    } else if (name !== plan.name) {
      plan.aliases = unique([...plan.aliases, plan.name]);
      plan.name = name;
    }
    plan.aliases = unique([...plan.aliases, ...listOf(row.aliases).map(textOf)]).filter(
      (alias) => alias && alias !== plan.name,
    );
    if (row.summary !== undefined) plan.summary = textOf(row.summary);
    if (row.look !== undefined && plan.kind === 'person') plan.look = textOf(row.look);
    if (row.level !== undefined) {
      if (plan.kind !== 'place') throw fail(400, '只有地点能设层级。');
      const level = textOf(row.level) as PlaceLevel;
      if (!PLACE_LEVELS.includes(level)) throw fail(400, '地点层级不认识。');
      plan.level = level;
    }
    if (Object.prototype.hasOwnProperty.call(row, 'parentName')) {
      if (plan.kind !== 'place') throw fail(400, '只有地点能设上级地点。');
      plan.parentProvided = true;
      plan.parentName = row.parentName === null ? null : textOf(row.parentName) || null;
    }
    if (row.room !== undefined) {
      if (plan.kind !== 'place') throw fail(400, '只有地点能设房间。');
      plan.room = parseRoom(row.room, plan.doc);
    }
    if (row.mergeFrom !== undefined) {
      plan.mergeFrom = unique([...plan.mergeFrom, ...listOf(row.mergeFrom).map(textOf)]);
    }
  }

  // ── 2 父级解析与环检测（先建父级再挂子级；同批新建按名字引用）──
  const parentById = new Map<string, string | null>();
  for (const entity of document.entities) parentById.set(entity.id, entity.place?.parentId ?? null);
  for (const plan of plans) {
    if (plan.kind !== 'place') continue;
    if (plan.parentProvided) {
      if (plan.parentName === null) plan.parentId = null;
      else {
        const parent = resolvePlace(document, plans, plan.parentName, '上级地点');
        if (parent.id === plan.id) throw fail(422, `「${plan.name}」不能把自己设为上级。`);
        plan.parentId = parent.id;
      }
    } else if (!plan.exists) {
      plan.parentId = null;
    }
    if (plan.parentId !== undefined) parentById.set(plan.id, plan.parentId);
  }
  for (const plan of plans) {
    if (plan.kind !== 'place') continue;
    let cursor = parentById.get(plan.id) ?? null;
    const seen = new Set<string>([plan.id]);
    let guard = 0;
    while (cursor && guard++ < 64) {
      if (seen.has(cursor)) throw fail(422, `地点「${plan.name}」的上级成环了，请改成真正的地点层级。`);
      seen.add(cursor);
      cursor = parentById.get(cursor) ?? null;
    }
  }

  // ── 3 mergeFrom：先重连事件/关系/父子/改造，再删副项；无法迁移的保留两项 ──
  const removedEntities = new Set<string>();
  const entityUpdates = new Map<string, Record<string, unknown>>();
  const relationUpdates = new Map<string, Partial<Relation>>();
  const eventUpdates = new Map<string, Partial<WorldEvent>>();
  const editUpdates = new Map<string, Record<string, unknown>>();
  const roomOps: CreativeOp[] = [];

  const patchEntity = (id: string, patch: Record<string, unknown>) => {
    entityUpdates.set(id, { ...(entityUpdates.get(id) ?? {}), ...patch });
  };

  for (const plan of plans) {
    if (!plan.mergeFrom.length) continue;
    for (const secondaryRef of plan.mergeFrom) {
      const byId = document.entities.find((item) => item.id === secondaryRef);
      const byName = document.entities.filter((item) => docMatches(item, secondaryRef));
      const secondary = byId ?? (byName.length === 1 ? byName[0] : null);
      if (!secondary) {
        if (byName.length > 1)
          throw fail(422, `要并入的「${secondaryRef}」对上了 ${byName.length} 个实体，请用 id：${candidatesOf(byName)}。`);
        throw fail(404, `要并入的「${secondaryRef}」还没有入账。`);
      }
      if (secondary.id === plan.id) throw fail(422, `「${plan.name}」不能并入自己。`);
      if (secondary.kind !== plan.kind)
        throw fail(422, `「${plan.name}」和「${secondary.name}」种类不同，不能合并。`);
      if (removedEntities.has(secondary.id)) continue;

      // 作品/白模/立绘绑定无法可靠迁移：保留两项，说明差异，不假装合并。
      const primBound = ((document.whiteboxes ?? []) as { prims?: { entityId?: string | null }[] }[]).some((box) =>
        (box.prims ?? []).some((prim) => prim.entityId === secondary.id),
      );
      const shotBound = ((document.shots ?? []) as { cast?: { entityId?: string }[] }[]).some((shot) =>
        (shot.cast ?? []).some((member) => member.entityId === secondary.id),
      );
      if (secondary.workRefs?.length || primBound || shotBound || secondary.person?.portrait) {
        warnings.push(
          `「${plan.name}」和「${secondary.name}」都保留了：后者有作品/白模/立绘绑定，自动并入会丢引用，请手动确认差异。`,
        );
        continue;
      }

      plan.aliases = unique([...plan.aliases, secondary.name, ...(secondary.aliases ?? [])]).filter(
        (alias) => alias !== plan.name,
      );
      if (!plan.summary && secondary.summary) plan.summary = secondary.summary;
      if (!plan.look && secondary.person?.look) plan.look = secondary.person.look;
      if (!plan.level && secondary.place?.level) plan.level = secondary.place.level;
      if (!plan.parentProvided && secondary.place?.parentId) plan.parentId = secondary.place.parentId;
      if (!plan.room && secondary.place?.room)
        plan.room = {
          outline: secondary.place.room.outline,
          height: secondary.place.room.height,
          origin: secondary.place.room.origin ?? null,
          heading: secondary.place.room.heading ?? 0,
        };

      for (const other of document.entities) {
        if (other.id === secondary.id || other.id === plan.id) continue;
        if (other.place?.parentId === secondary.id)
          patchEntity(other.id, { place: { ...other.place, parentId: plan.id } });
      }
      for (const relation of document.relations) {
        if (relation.a !== secondary.id && relation.b !== secondary.id) continue;
        const patch = relationUpdates.get(relation.id) ?? {};
        if (relation.a === secondary.id) patch.a = plan.id;
        if (relation.b === secondary.id) patch.b = plan.id;
        relationUpdates.set(relation.id, patch);
      }
      for (const event of document.events) {
        const participantHit = event.participants.some((item) => item.entityId === secondary.id);
        const placeHit = event.placeId === secondary.id;
        const travelHit = event.travel?.fromId === secondary.id || event.travel?.toId === secondary.id;
        if (!participantHit && !placeHit && !travelHit) continue;
        const patch = eventUpdates.get(event.id) ?? {};
        if (participantHit)
          patch.participants = event.participants.map((item) =>
            item.entityId === secondary.id ? { ...item, entityId: plan.id } : item,
          );
        if (placeHit) patch.placeId = plan.id;
        if (travelHit)
          patch.travel = {
            ...(event.travel ?? { fromId: null, toId: null, modeId: null }),
            fromId: event.travel?.fromId === secondary.id ? plan.id : event.travel?.fromId ?? null,
            toId: event.travel?.toId === secondary.id ? plan.id : event.travel?.toId ?? null,
          };
        eventUpdates.set(event.id, patch);
      }
      for (const edit of document.edits) {
        if (edit.target?.placeId !== secondary.id) continue;
        editUpdates.set(edit.id, { target: { ...edit.target, placeId: plan.id } });
      }
      removedEntities.add(secondary.id);
    }
  }

  // ── 4 实体 op：先新建，再按批次更新（父级 id 已在上面解析好）──
  for (const plan of plans) {
    if (plan.exists || removedEntities.has(plan.id)) continue;
    const entity: Record<string, unknown> = {
      id: plan.id,
      kind: plan.kind,
      name: plan.name,
      aliases: plan.aliases,
      ...(plan.summary ? { summary: plan.summary } : {}),
    };
    if (plan.kind === 'person')
      entity.person = { born: null, died: null, ...(plan.look ? { look: plan.look } : {}) };
    if (plan.kind === 'place')
      entity.place = {
        level: plan.level ?? 'site',
        parentId: plan.parentId ?? null,
        geo: null,
        geoCertainty: 'unlocated',
        connects: [],
        ...(plan.room ? { room: plan.room } : {}),
      };
    ops.push({ op: 'entity.add', entity: entity as never });
  }

  for (const plan of plans) {
    if (!plan.exists || removedEntities.has(plan.id)) continue;
    const before = plan.doc!;
    const patch: Record<string, unknown> = {};
    if (plan.name !== before.name) patch.name = plan.name;
    if (!isDeepStrictEqual(plan.aliases, before.aliases ?? [])) patch.aliases = plan.aliases;
    if (plan.summary !== undefined && plan.summary !== before.summary) patch.summary = plan.summary;
    if (plan.kind === 'person' && plan.look !== undefined && plan.look !== (before.person?.look ?? '')) {
      patch.person = { ...(before.person ?? {}), look: plan.look };
    }
    if (plan.kind === 'place') {
      const beforePlace = before.place;
      const parentId =
        plan.parentProvided || plan.parentId !== undefined ? plan.parentId ?? null : beforePlace?.parentId ?? null;
      const level = plan.level ?? beforePlace?.level;
      if (
        !beforePlace ||
        (plan.parentProvided && parentId !== beforePlace.parentId) ||
        (plan.level && level !== beforePlace.level)
      )
        patch.place = {
          ...(beforePlace ?? { level: 'site', parentId: null, geo: null, geoCertainty: 'unlocated', connects: [] }),
          ...(level ? { level } : {}),
          parentId,
        };
      if (plan.room) {
        const current = beforePlace?.room ?? null;
        if (
          !current ||
          !isDeepStrictEqual(
            { outline: current.outline, height: current.height, origin: current.origin ?? null, heading: current.heading ?? 0 },
            plan.room,
          )
        )
          roomOps.push({ op: 'place.room.set', placeId: plan.id, room: plan.room });
      }
    }
    if (Object.keys(patch).length) ops.push({ op: 'entity.update', id: plan.id, patch: patch as never });
  }

  for (const [id, patch] of entityUpdates) {
    if (removedEntities.has(id)) continue;
    if (Object.keys(patch).length) ops.push({ op: 'entity.update', id, patch: patch as never });
  }
  ops.push(...roomOps);
  for (const [id, patch] of relationUpdates) {
    if (Object.keys(patch).length) ops.push({ op: 'relation.update', id, patch });
  }
  for (const [id, patch] of eventUpdates) {
    if (Object.keys(patch).length) ops.push({ op: 'event.update', id, patch: patch as never });
  }
  for (const [id, patch] of editUpdates) {
    if (Object.keys(patch).length) ops.push({ op: 'edit.update', id, patch: patch as never });
  }

  // ── 5 事件：id 或唯一标题 upsert；改标题用 id；删除按 id 或唯一标题 ──
  type PlannedEvent = { id: string; title: string; raw: Record<string, unknown> };
  const plannedEvents: PlannedEvent[] = [];
  const eventAdds: CreativeOp[] = [];
  const eventUpdateOps: CreativeOp[] = [];
  const eventRemoveOps: CreativeOp[] = [];

  const eventMatches = (raw: string) => {
    const byId =
      document.events.find((item) => item.id === raw) ?? plannedEvents.find((item) => item.id === raw) ?? null;
    if (byId) return { event: byId, planned: plannedEvents.find((item) => item.id === raw), matches: [byId] };
    const docMatchesList = document.events.filter((item) => item.title.trim() === raw);
    const plannedMatches = plannedEvents.filter((item) => item.title.trim() === raw);
    return {
      event: docMatchesList.length + plannedMatches.length === 1 ? docMatchesList[0] ?? plannedMatches[0] : null,
      planned: plannedMatches.length === 1 && !docMatchesList.length ? plannedMatches[0] : undefined,
      matches: [...docMatchesList, ...plannedMatches],
    };
  };

  for (const raw of listOf(input.events)) {
    const row = (raw ?? {}) as Record<string, unknown>;
    const inputId = textOf(row.id) || null;
    const title = textOf(row.title);
    if (!title) throw fail(400, '事件要有标题。');
    let existing: WorldEvent | null = null;
    let planned: PlannedEvent | undefined;
    if (inputId) {
      existing =
        document.events.find((item) => item.id === inputId) ?? plannedEvents.find((item) => item.id === inputId)?.raw as never;
      planned = plannedEvents.find((item) => item.id === inputId);
      if (!existing && !planned) throw fail(404, `找不到 id 为「${inputId}」的事件。`);
    } else {
      const found = eventMatches(title);
      if (found.matches.length > 1)
        throw fail(422, `事件标题「${title}」不唯一，请带 id：${found.matches.map((item) => item.id).join('、')}。`);
      existing = found.event;
      planned = found.planned;
      if (existing && existing.title !== title)
        throw fail(422, `改事件标题要带事件 id（「${existing.title}」→「${title}」）。`);
    }

    const participants = row.participants !== undefined ? participantsOf(row.participants) : undefined;
    const placeRaw = row.placeName !== undefined ? row.placeName : row.place;
    let placeId: string | null | undefined;
    if (placeRaw !== undefined) placeId = placeIdFor(document, plans, placeRaw, '事件地点');
    const fromName = textOf(row.from ?? row.fromName);
    const toName = textOf(row.to ?? row.toName);
    const fromId = fromName ? resolvePlace(document, plans, fromName, '出发地点').id : null;
    const toId = toName ? resolvePlace(document, plans, toName, '到达地点').id : null;

    if (planned) {
      if (row.what !== undefined) planned.raw.what = textOf(row.what) || planned.raw.what;
      if (title !== planned.title) planned.raw.title = planned.title = title;
      if (row.kind !== undefined) {
        if (!EVENT_KINDS.includes(textOf(row.kind))) throw fail(400, '事件种类不认识。');
        planned.raw.kind = textOf(row.kind);
      }
      if (participants) planned.raw.participants = participants;
      if (placeId !== undefined || toId) planned.raw.placeId = toId ?? placeId ?? null;
      if (row.narrative !== undefined) {
        if (!NARRATIVES.includes(textOf(row.narrative))) throw fail(400, '叙述性质不认识。');
        planned.raw.narrative = textOf(row.narrative);
      }
      if (row.start !== undefined) planned.raw.start = { input: textOf(row.start) || '未定' };
      if (row.end !== undefined) planned.raw.end = { input: textOf(row.end) || '未定' };
      if (fromName || toName) planned.raw.travel = { fromId, toId, modeId: null };
      continue;
    }
    if (existing) {
      const patch: Record<string, unknown> = {};
      if (title !== existing.title) patch.title = title;
      if (row.what !== undefined) patch.what = textOf(row.what);
      if (row.kind !== undefined) {
        if (!EVENT_KINDS.includes(textOf(row.kind))) throw fail(400, '事件种类不认识。');
        patch.kind = textOf(row.kind);
      }
      if (participants) patch.participants = participants;
      if (placeId !== undefined || toId) patch.placeId = toId ?? placeId ?? null;
      if (row.narrative !== undefined) {
        if (!NARRATIVES.includes(textOf(row.narrative))) throw fail(400, '叙述性质不认识。');
        patch.narrative = textOf(row.narrative);
      }
      if (row.start !== undefined) patch.start = { input: textOf(row.start) || '未定' };
      if (row.end !== undefined) patch.end = { input: textOf(row.end) || '未定' };
      if (fromName || toName) patch.travel = { fromId, toId, modeId: null };
      if (Object.keys(patch).length) eventUpdateOps.push({ op: 'event.update', id: existing.id, patch: patch as never });
      continue;
    }

    if (!participants?.length) throw fail(400, '新事件至少要有一个参与者。');
    const kind = EVENT_KINDS.includes(textOf(row.kind)) ? (textOf(row.kind) as WorldEvent['kind']) : 'stay';
    const narrative = NARRATIVES.includes(textOf(row.narrative))
      ? (textOf(row.narrative) as WorldEvent['narrative'])
      : 'fact';
    const id = randomUUID();
    const event: Record<string, unknown> = {
      id,
      title,
      what: textOf(row.what) || title,
      kind,
      participants,
      placeId: kind === 'travel' && toId ? toId : placeId ?? null,
      ...(fromName || toName ? { travel: { fromId, toId, modeId: null } } : {}),
      narrative,
      start: { input: textOf(row.start) || '未定' },
      end: { input: textOf(row.end) || '未定' },
    };
    plannedEvents.push({ id, title, raw: event });
    eventAdds.push({ op: 'event.add', event: event as never });
  }

  for (const raw of listOf(input.removeEvents).map(textOf).filter(Boolean)) {
    const found = eventMatches(raw);
    if (!found.event && !found.planned) {
      if (found.matches.length > 1) throw fail(422, `要删的事件「${raw}」不唯一，请用 id。`);
      throw fail(404, `要删的事件「${raw}」还没有入账。`);
    }
    if (found.planned) {
      const index = plannedEvents.indexOf(found.planned);
      if (index >= 0) plannedEvents.splice(index, 1);
      const addIndex = eventAdds.findIndex(
        (op) => op.op === 'event.add' && (op as { event: { id?: string } }).event.id === found.planned!.id,
      );
      if (addIndex >= 0) eventAdds.splice(addIndex, 1);
      continue;
    }
    if (found.event) eventRemoveOps.push({ op: 'event.remove', id: found.event.id });
  }
  ops.push(...eventAdds, ...eventUpdateOps, ...eventRemoveOps);

  // ── 6 规则：同文去重；replaces 先 id 再唯一文本关键词；原地更新保留 id ──
  const plannedRules: WorldRule[] = [];
  const ruleAdds: CreativeOp[] = [];
  const resolveRule = (raw: string, field: string): WorldRule | null => {
    const byId = document.rules.find((item) => item.id === raw) ?? plannedRules.find((item) => item.id === raw);
    if (byId) return byId;
    const keyword = raw.trim();
    const matches = [
      ...document.rules.filter((item) => item.text.includes(keyword)),
      ...plannedRules.filter((item) => item.text.includes(keyword)),
    ];
    if (matches.length === 1) return matches[0];
    if (matches.length > 1)
      throw fail(
        422,
        `${field}「${raw}」对上了 ${matches.length} 条规则，请用 id：${matches.map((item) => `${item.id}「${item.text.slice(0, 20)}」`).join('、')}。`,
      );
    return null;
  };
  for (const raw of listOf(input.rules)) {
    const row = (raw ?? {}) as Record<string, unknown>;
    const text = textOf(row.text);
    if (!text) throw fail(400, '规则要有正文。');
    const machine = row.machine !== undefined ? machineOf(row.machine) : undefined;
    const machineNote = textOf(row.machineNote);
    const replaces = textOf(row.replaces);
    if (replaces) {
      const target = resolveRule(replaces, '要替换的规则');
      if (!target) throw fail(404, `要替换的规则「${replaces}」找不到；显式目标缺失时整批不写。`);
      if (plannedRules.includes(target)) {
        target.text = text;
        if (machine !== undefined) target.machine = machine;
        continue;
      }
      const nextMachine = machine !== undefined ? machine : target.machine;
      if (target.text === text && isDeepStrictEqual(target.machine, nextMachine)) continue;
      const rule: Record<string, unknown> = { id: target.id, text, machine: nextMachine };
      if (machineNote) rule.machineNote = machineNote;
      ops.push({ op: 'rule.set', rule: rule as never });
      continue;
    }
    const same = [...document.rules, ...plannedRules].find((item) => item.text.trim() === text);
    if (same) {
      if (plannedRules.includes(same)) {
        if (machine !== undefined) same.machine = machine;
        continue;
      }
      if (machine !== undefined && !isDeepStrictEqual(same.machine, machine)) {
        const rule: Record<string, unknown> = { id: same.id, text, machine };
        if (machineNote) rule.machineNote = machineNote;
        ops.push({ op: 'rule.set', rule: rule as never });
      }
      continue;
    }
    const rule = {
      id: `rule_${randomUUID().slice(0, 8)}`,
      text,
      machine: machine ?? null,
      ...(machineNote ? { machineNote } : {}),
    } as unknown as WorldRule;
    plannedRules.push(rule);
    ruleAdds.push({ op: 'rule.set', rule: rule as never });
  }

  for (const raw of listOf(input.removeRules).map(textOf).filter(Boolean)) {
    const target = resolveRule(raw, '要删的规则');
    if (!target) throw fail(404, `要删的规则「${raw}」找不到。`);
    if (plannedRules.includes(target)) {
      const index = plannedRules.indexOf(target);
      plannedRules.splice(index, 1);
      const addIndex = ruleAdds.findIndex(
        (op) => op.op === 'rule.set' && (op as { rule: { id?: string } }).rule.id === target.id,
      );
      if (addIndex >= 0) ruleAdds.splice(addIndex, 1);
      continue;
    }
    ops.push({ op: 'rule.remove', id: target.id });
  }
  ops.push(...ruleAdds);

  // ── 7 显式删实体放最后：IN_USE 由 applyOps 保持原契约；并入的副项也在最后删 ──
  for (const raw of listOf(input.removeEntities).map(textOf).filter(Boolean)) {
    const plan = plans.find((item) => item.id === raw);
    const doc = document.entities.find((item) => item.id === raw);
    const matches = document.entities.filter((item) => docMatches(item, raw));
    if (!plan && !doc) {
      if (matches.length > 1) throw fail(422, `要删的「${raw}」对上了 ${matches.length} 个实体，请用 id。`);
      throw fail(404, `要删的「${raw}」还没有入账。`);
    }
    if (plan && !plan.exists) {
      const index = ops.findIndex(
        (op) => op.op === 'entity.add' && (op as { entity: { id?: string } }).entity.id === plan.id,
      );
      if (index >= 0) ops.splice(index, 1);
      continue;
    }
    removedEntities.add((plan?.id ?? doc!.id) as string);
  }
  for (const id of removedEntities) ops.push({ op: 'entity.remove', id });

  return { ops, warnings };
}
