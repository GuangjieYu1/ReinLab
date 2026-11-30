/**
 * 46：一次 save_world 批次的撤销记录。
 *
 * 零数据库迁移：记录挂在批次第一条 creative_op.detail JSONB 里。只存本批动到的
 * 对象/字段前后像（含删除项原来的位置），不整份覆盖文档，避免把路网后台状态碰坏。
 * 这里只做纯计算：生成差异、比对后像、把差异倒回去。
 */

import { isDeepStrictEqual } from 'node:util';
import type { ItemChange, ItemKind } from '@reinlab/contracts';
import { diffDocuments } from './items';
import type { CreativeDocument } from './world';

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
