/**
 * 46：一次 save_world 批次的撤销记录。
 *
 * 零数据库迁移：记录挂在批次第一条 creative_op.detail JSONB 里。只存本批动到的
 * 对象/字段前后像（含删除项原来的位置），不整份覆盖文档，避免把路网后台状态碰坏。
 * 这里只做纯计算：生成差异、比对后像、把差异倒回去。
 */

import { isDeepStrictEqual } from 'node:util';
import type { ItemChange, ItemKind, Shot, Whitebox } from '@reinlab/contracts';
import { diffDocuments } from './items';
import type { CreativeDocument } from './world';
import type { WorkDocument } from './work';

export type UndoItem = ItemChange & {
  /** 删除项恢复时插回原来的位置；更新项也按变动前的位置回填。 */
  index: number;
};

export type UndoWorldFields = {
  before: { title: string; artStyle: string | null };
  after: { title: string; artStyle: string | null };
};

export type UndoDocumentChanges = {
  changes: UndoItem[];
  /** 标题/画风这类不属于单条对象的字段。 */
  world?: UndoWorldFields;
};

const RESTORABLE: ItemKind[] = ['entity', 'relation', 'event', 'rule', 'edit', 'mode'];

const listOf = (document: CreativeDocument, kind: ItemKind): { id: string }[] | null => {
  switch (kind) {
    case 'entity':
      return document.entities;
    case 'relation':
      return document.relations;
    case 'event':
      return document.events;
    case 'rule':
      return document.rules;
    case 'edit':
      return document.edits;
    case 'mode':
      return document.modes;
    default:
      return null;
  }
};

const indexOf = (document: CreativeDocument, change: ItemChange): number => {
  const list = listOf(document, change.kind);
  if (!list) return 0;
  const value = (change.before ?? change.after) as { id?: string } | null;
  const id = value?.id;
  if (!id) return 0;
  const index = list.findIndex((item) => item.id === id);
  return index < 0 ? list.length : index;
};

/** 前后两份文档 → 本批撤销记录。只收本批真的动到的对象。 */
export function buildUndoChanges(before: CreativeDocument, after: CreativeDocument): UndoDocumentChanges {
  const changes = diffDocuments(before, after)
    .filter((change) => RESTORABLE.includes(change.kind))
    .map((change) => ({ ...change, index: indexOf(before, change) }));
  const beforeWorld = {
    title: before.title,
    artStyle: before.artStyle ?? null,
  };
  const afterWorld = {
    title: after.title,
    artStyle: after.artStyle ?? null,
  };
  return {
    changes,
    ...(isDeepStrictEqual(beforeWorld, afterWorld) ? {} : { world: { before: beforeWorld, after: afterWorld } }),
  };
}

const ENTITY_LABEL: Record<string, string> = { person: '人物', place: '地点', item: '物件', org: '组织' };
const KIND_LABEL: Record<string, string> = {
  entity: '设定',
  relation: '关系',
  event: '事件',
  rule: '规则',
  edit: '改造',
  mode: '交通方式',
};

const namesOf = (changes: UndoItem[], change: 'add' | 'update' | 'remove', kind: ItemKind): string[] =>
  changes
    .filter((item) => item.change === change && item.kind === kind)
    .map((item) => {
      const value = (item.after ?? item.before) as Record<string, unknown> | null;
      if (!value) return '';
      if (kind === 'entity') return String(value.name ?? '');
      if (kind === 'event') return String(value.title ?? '');
      if (kind === 'rule') return String(value.text ?? '').slice(0, 16);
      if (kind === 'relation') return String(value.label ?? '');
      return String(value.title ?? '');
    })
    .filter(Boolean);

/** 摘要用名字写实际差异，例如「记入《回声》、两个年份和一间放映室」。 */
export function summarizeUndoChanges(undo: UndoDocumentChanges): string {
  const parts: string[] = [];
  if (undo.world && undo.world.before.title !== undo.world.after.title)
    parts.push(`记入《${undo.world.after.title}》`);

  const addedEntities = undo.changes.filter((item) => item.kind === 'entity' && item.change === 'add');
  for (const kind of ['person', 'place', 'item', 'org'] as const) {
    const names = addedEntities
      .map((item) => item.after as { kind?: string; name?: string } | null)
      .filter((item) => item?.kind === kind && item.name)
      .map((item) => `「${item!.name}」`);
    if (names.length) parts.push(`${names.length > 1 ? `${names.length} 个` : '一'}${ENTITY_LABEL[kind]}${names.join('')}`);
  }
  const updatedEntities = namesOf(undo.changes, 'update', 'entity');
  if (updatedEntities.length) parts.push(`改了${updatedEntities.map((name) => `「${name}」`).join('')}`);

  const addedEvents = namesOf(undo.changes, 'add', 'event');
  if (addedEvents.length) parts.push(`${addedEvents.map((title) => `事件「${title}」`).join('')}`);
  const updatedEvents = namesOf(undo.changes, 'update', 'event');
  if (updatedEvents.length) parts.push(`改了${updatedEvents.map((title) => `事件「${title}」`).join('')}`);

  const addedRules = undo.changes.filter((item) => item.kind === 'rule' && item.change === 'add').length;
  const updatedRules = undo.changes.filter((item) => item.kind === 'rule' && item.change === 'update').length;
  if (addedRules) parts.push(`${addedRules} 条规则`);
  if (updatedRules) parts.push(`改了 ${updatedRules} 条规则`);

  const removed = undo.changes.filter((item) => item.change === 'remove');
  if (removed.length) parts.push(`删了 ${removed.length} 项`);
  if (!parts.length) return '没有需要记入的改动';
  const text = parts.join('、');
  return text.length > 300 ? `${text.slice(0, 298)}…` : text;
}

/** 当前文档的「后像」是否还和保存完成时一样：撤销前必须过这一关。 */
export function undoMatches(document: CreativeDocument, undo: UndoDocumentChanges): boolean {
  if (undo.world) {
    const current = { title: document.title, artStyle: document.artStyle ?? null };
    if (!isDeepStrictEqual(current, undo.world.after)) return false;
  }
  for (const change of undo.changes) {
    const list = listOf(document, change.kind);
    if (!list) return false;
    const id = (change.after ?? change.before) as { id?: string } | null;
    if (!id?.id) return false;
    const current = list.find((item) => item.id === id.id);
    if (change.change === 'add') {
      if (!current || !isDeepStrictEqual(current, change.after)) return false;
      continue;
    }
    if (change.change === 'remove') {
      if (current) return false;
      continue;
    }
    if (!current || !isDeepStrictEqual(current, change.after)) return false;
  }
  return true;
}

/** 把撤销记录倒回文档：新增项删掉、删除项按原位置插回、更新项换回前像。 */
export function applyUndoChanges(document: CreativeDocument, undo: UndoDocumentChanges): void {
  if (undo.world) {
    document.title = undo.world.before.title;
    document.artStyle = undo.world.before.artStyle;
  }
  // 先删本批新增的（可能在后面被别的项引用），再回填删除/更新。
  for (const change of undo.changes) {
    if (change.change !== 'add') continue;
    const list = listOf(document, change.kind);
    if (!list) continue;
    const id = (change.after as { id?: string } | null)?.id;
    if (!id) continue;
    const index = list.findIndex((item) => item.id === id);
    if (index >= 0) list.splice(index, 1);
  }
  for (const change of undo.changes) {
    if (change.change === 'add') continue;
    const list = listOf(document, change.kind);
    if (!list) continue;
    const before = change.before as { id?: string } | null;
    if (!before?.id) continue;
    const index = list.findIndex((item) => item.id === before.id);
    if (change.change === 'remove') {
      if (index < 0) list.splice(Math.min(change.index, list.length), 0, before as never);
      continue;
    }
    if (index >= 0) list[index] = before as never;
    else list.splice(Math.min(change.index, list.length), 0, before as never);
  }
}

/** 内部恢复操作：只由服务端撤销接口使用，公开的 ops 入口不认它。 */
export type WorldRestoreOp = { op: 'world.restore'; undo: UndoDocumentChanges };

// ── 48：解语花直存（小说 / 白模镜头）的撤销快照 ─────────────────
//
// 世界观的撤销记录挂在 creative_op.detail.undo 上（46 号结构）。这里补两种同挂载的
// undoKind：novel 存一场正文的前后像，stage 存白模与镜头的前后像。两者都只做纯计算，
// 读写库由 service.ts 在同一个事务里完成。

export type NovelSceneSnapshot = {
  title: string;
  goal: string;
  eventIds: string[];
  text: string;
  textVersion: number;
  words: number;
  state: 'empty' | 'generating' | 'draft' | 'written';
  targetWords: number | null;
  placeId?: string | null;
};

export type NovelUndoSnapshot = {
  undoKind: 'novel';
  token: string;
  turnToken?: string;
  /** 保存时的世界修订（只用于回执/排查，不参与脏判定）。 */
  revision: number;
  /** 保存后的作品修订：任何后续正文改动都会推进它。 */
  workRevision: number;
  summary: string;
  at: string;
  opIds: string[];
  runId?: string | null;
  turn?: number | null;
  workId: string;
  workExisted: boolean;
  workTitle: string;
  chapterId: string;
  chapterExisted: boolean;
  chapterIndex: number;
  chapterTitle: string;
  sceneId: string;
  sceneExisted: boolean;
  sceneIndex: number;
  before: NovelSceneSnapshot | null;
  after: { text: string; textVersion: number; words: number };
};

export type StageUndoSnapshot = {
  undoKind: 'stage';
  token: string;
  turnToken?: string;
  /** 保存后的世界修订（用于单批撤销的严格对比；多批合撤用内容对比）。 */
  revision: number;
  summary: string;
  at: string;
  opIds: string[];
  runId?: string | null;
  turn?: number | null;
  placeId: string | null;
  workId: string | null;
  sceneId: string | null;
  whiteboxTouched: boolean;
  beforeWhitebox: Whitebox | null;
  afterWhitebox: Whitebox | null;
  beforeShots: Shot[];
  afterShots: Shot[];
};

export type CompanionUndoSnapshot = NovelUndoSnapshot | StageUndoSnapshot;

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const sceneOfDocument = (document: WorkDocument, sceneId: string) => {
  for (const chapter of document.chapters) {
    const index = chapter.scenes.findIndex((scene) => scene.id === sceneId);
    if (index >= 0) return { chapter, scene: chapter.scenes[index]!, index };
  }
  return null;
};

/**
 * 小说快照还能不能倒回去：按内容判断（同一轮多批撤销时作品修订会变，不能只比修订号）。
 * 新建作品的那批还要确认作品里只有这一场，避免把后来单独加进来的场一起删掉。
 */
export function novelUndoMatches(document: WorkDocument, revision: number, undo: NovelUndoSnapshot): boolean {
  const found = sceneOfDocument(document, undo.sceneId);
  if (!found) return false;
  if (found.scene.text !== undo.after.text || found.scene.textVersion !== undo.after.textVersion) return false;
  if (undo.workExisted) return true;
  const onlyThis =
    document.chapters.length === 1 &&
    document.chapters[0]!.scenes.length === 1 &&
    document.chapters[0]!.scenes[0]!.id === undo.sceneId;
  return onlyThis || revision === undo.workRevision;
}

/** 把小说快照倒回文档：新建的场/章移除，改过的场恢复前像。 */
export function applyNovelUndo(document: WorkDocument, undo: NovelUndoSnapshot): WorkDocument {
  const next = clone(document);
  const chapter = next.chapters.find((item) => item.id === undo.chapterId);
  if (!chapter) return next;
  if (!undo.sceneExisted) {
    chapter.scenes = chapter.scenes.filter((scene) => scene.id !== undo.sceneId);
    if (!undo.chapterExisted && chapter.scenes.length === 0)
      next.chapters = next.chapters.filter((item) => item.id !== undo.chapterId);
    return next;
  }
  const index = chapter.scenes.findIndex((scene) => scene.id === undo.sceneId);
  if (index < 0) return next;
  const before = undo.before!;
  chapter.scenes[index] = {
    ...chapter.scenes[index]!,
    title: before.title,
    goal: before.goal,
    eventIds: [...before.eventIds],
    text: before.text,
    textVersion: before.textVersion,
    words: before.words,
    state: before.state,
    targetWords: before.targetWords,
    marks: [],
    ...(before.placeId === undefined ? {} : { placeId: before.placeId }),
  };
  return next;
}

const shotsOf = (document: CreativeDocument): Shot[] => (document.shots ?? []) as Shot[];

/** 白模/镜头快照还能不能倒回去：那一次保存之后没人再动过这些件。 */
export function stageUndoMatches(document: CreativeDocument, undo: StageUndoSnapshot): boolean {
  if (undo.whiteboxTouched) {
    const box = ((document.whiteboxes ?? []) as Whitebox[])
      .filter((item) => item.placeId === undo.placeId)
      .sort((a, b) => a.version - b.version)
      .at(-1);
    if (undo.afterWhitebox) {
      if (!box || !isDeepStrictEqual(box.prims, undo.afterWhitebox.prims)) return false;
    } else if (box) return false;
  }
  const current = new Map(shotsOf(document).map((shot) => [shot.id, shot]));
  for (const shot of undo.afterShots) {
    const now = current.get(shot.id);
    if (!now || !isDeepStrictEqual(now, shot)) return false;
  }
  return true;
}

/**
 * 把白模/镜头快照倒回文档：白模恢复成前像（版本继续 +1，客户端才会重取），
 * 新建的镜头移除、改过的镜头换回前像。
 */
export function applyStageUndo(document: CreativeDocument, undo: StageUndoSnapshot, at: string): CreativeDocument {
  const next = clone(document);
  if (undo.whiteboxTouched && undo.placeId) {
    const boxes = (next.whiteboxes ?? []) as Whitebox[];
    const currentVersion = boxes
      .filter((box) => box.placeId === undo.placeId)
      .reduce((latest, box) => Math.max(latest, box.version), 0);
    const kept = boxes.filter((box) => box.placeId !== undo.placeId);
    if (undo.beforeWhitebox) {
      kept.push({
        ...clone(undo.beforeWhitebox),
        version: currentVersion + 1,
        updatedAt: at,
      });
    }
    next.whiteboxes = kept;
    const restoredVersion = undo.beforeWhitebox ? currentVersion + 1 : currentVersion;
    next.shots = shotsOf(next).map((shot) =>
      shot.placeId === undo.placeId && restoredVersion > 0 ? { ...shot, whiteboxVersion: restoredVersion } : shot,
    );
  }
  const before = new Map(undo.beforeShots.map((shot) => [shot.id, shot]));
  const afterIds = new Set(undo.afterShots.map((shot) => shot.id));
  const list: Shot[] = [];
  for (const shot of shotsOf(next)) {
    if (!afterIds.has(shot.id)) {
      list.push(shot);
      continue;
    }
    const previous = before.get(shot.id);
    if (previous) list.push(clone(previous));
  }
  for (const shot of undo.beforeShots)
    if (!list.some((item) => item.id === shot.id)) list.push(clone(shot));
  next.shots = list;
  return next;
}
