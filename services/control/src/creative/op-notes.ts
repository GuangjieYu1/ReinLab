/** 41：把创作台作者的 creative_op 折成人话，投递给会话。 */
import type { CreativeDocument } from './world';

export type CreativeOpRow = {
  seq: number | string;
  actor: string;
  op: string;
  summary: string;
  detail: {
    id?: string;
    placeId?: string;
    note?: string;
    entity?: { id?: string; name?: string; kind?: string };
    event?: { id?: string; title?: string };
    patch?: { title?: string; basemap?: unknown };
  } | null;
};

const labelOf = (row: CreativeOpRow, patchPlaceGeo: boolean): string => {
  if (row.detail?.note) return row.summary;
  if (row.op === 'world.set') return row.detail?.patch?.basemap ? '换了底图' : '改了世界设定';
  if (row.op === 'entity.update') return patchPlaceGeo ? '挪了地点' : '改了设定';
  if (row.op === 'entity.add') {
    const kind = row.detail?.entity?.kind;
    return kind === 'person' ? '加了人物' : kind === 'place' ? '加了地点' : kind === 'item' ? '加了物件' : kind === 'org' ? '加了组织' : '加了条目';
  }
  if (row.op === 'entity.remove') return '删了条目';
  if (row.op.startsWith('event.')) return '改了事件';
  if (row.op === 'place.room.set' || row.op === 'whitebox.prim.add') return '改了白模';
  if (row.op === 'place.map.set') return '改了地点地图';
  if (row.op === 'proposal.decide') return '处理了提议';
  if (row.op.startsWith('shot.')) return '改了镜头';
  return row.summary || row.op;
};

const targetId = (row: CreativeOpRow): string | null =>
  row.detail?.id ?? row.detail?.placeId ?? row.detail?.entity?.id ?? row.detail?.event?.id ?? null;

/** 连续同类合并：挪了地点：甲、乙、丙；每行最多 8 个名字。 */
export function creativeOpNotes(rows: CreativeOpRow[], document: CreativeDocument | null): string[] {
  const entityNames = new Map((document?.entities ?? []).map((item) => [item.id, item.name]));
  const eventTitles = new Map((document?.events ?? []).map((item) => [item.id, item.title]));
  const groups: { label: string; names: string[] }[] = [];
  for (const row of rows) {
    if (row.actor !== 'user') continue;
    const patchPlaceGeo = Boolean((row.detail as { patch?: { place?: { geo?: unknown } } } | null)?.patch?.place?.geo);
    const label = labelOf(row, patchPlaceGeo);
    const id = targetId(row);
    const name =
      row.detail?.entity?.name ??
      (id ? (entityNames.get(id) ?? eventTitles.get(id) ?? row.detail?.patch?.title) : undefined) ??
      '';
    const last = groups[groups.length - 1];
    if (last && last.label === label) {
      if (name && !last.names.includes(name)) last.names.push(name);
      continue;
    }
    groups.push({ label, names: name ? [name] : [] });
  }
  return groups
    .map((group) =>
      group.names.length
        ? `${group.label}：${group.names.slice(0, 8).join('、')}${group.names.length > 8 ? ` 等 ${group.names.length} 处` : ''}`
        : group.label,
    )
    .slice(-15);
}
