/** 41 第二批：旧素材 → 新 asset 表的映射（2a 只演练，不写库）。 */
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import type { AssetKind } from '@reinlab/contracts';

export type PlannedAsset = {
  legacyRef: string;
  assetId: string;
  name: string;
  kind: AssetKind;
  source: 'user' | 'ai' | 'found';
  folder: string;
  versionCount: number;
  refs: { userType: string; userId: string; role: string; label: string }[];
  previewUrl: string | null;
};

const stableUuid = (seed: string): string => {
  const hex = createHash('sha256').update('reinlab-asset:' + seed).digest('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

const kindOfMime = (mime: string): AssetKind =>
  mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : mime.startsWith('audio/') ? 'audio' : 'text';

type Place = { id: string; name: string; place?: { localMap?: { layers?: { image?: string | null } } } };

export async function planLegacyAssets(
  client: pg.PoolClient,
  input: { account: string; dossier: string },
): Promise<{ planned: PlannedAsset[]; counts: Record<string, number>; refs: number }> {
  const world = (
    await client.query<{ document: Record<string, unknown> }>(
      'select document from creative_world where account_id=$1 and dossier_id=$2',
      [input.account, input.dossier],
    )
  ).rows[0]?.document as {
    basemap?: { name?: string; layers?: Record<string, string | null> };
    entities?: Place[];
    takes?: { shotId?: string; url?: string | null }[];
    cuts?: { sceneId?: string; file?: string | null }[];
  } | null;
  const refs: PlannedAsset['refs'] = [];
  const planned: PlannedAsset[] = [];
  const counts: Record<string, number> = { image_files: 0, person_image_files: 0, text_assets: 0, person_versions: 0, person_images: 0, downloads: 0 };
  const personFiles = new Set<string>();
  for (const clue of ((world?.entities ?? []) as unknown[])) void clue;

  // 人物形象的文件先收集：这些文件会折进人物资产的多视图，不再单独建 asset。
  const personRows = await client.query<{ entity_id: string; document: any }>(
    'select entity_id, document from creative_person_asset where account_id=$1 and dossier_id=$2',
    [input.account, input.dossier],
  );
  for (const person of personRows.rows) {
    for (const version of Array.isArray(person.document?.versions) ? person.document.versions : []) {
      for (const view of Object.values(version.views ?? {}) as { url?: string | null }[]) {
        const fileId = view?.url?.split('/').pop();
        if (fileId) personFiles.add(fileId);
      }
    }
  }

  // 1) 图片/视频文件仓
  const files = await client.query<{ file_id: string; mime: string; dossier_id: string }>(
    'select file_id, mime, dossier_id from creative_image_file where account_id=$1 and dossier_id=$2',
    [input.account, input.dossier],
  );
  for (const file of files.rows) {
    counts.image_files += 1;
    if (personFiles.has(file.file_id)) {
      counts.person_image_files += 1;
      continue;
    }
    const layer = world?.basemap?.layers
      ? Object.entries(world.basemap.layers).find(([, value]) => value === file.file_id)?.[0]
      : undefined;
    const place = (world?.entities ?? []).find((item) => item.place?.localMap?.layers?.image === file.file_id);
    const take = (world?.takes ?? []).find((item) => item.url?.includes(file.file_id));
    const cut = (world?.cuts ?? []).find((item) => item.file === file.file_id);
    const folder = layer ? '地图/底图' : place ? `地图/地点/${place.name}` : take || cut ? '视频/出片' : '原画/其他';
    const kind = kindOfMime(file.mime);
    if (layer) refs.push({ userType: 'world', userId: 'world', role: '底图', label: `底图《${world?.basemap?.name ?? ''}》` });
    if (place) refs.push({ userType: 'place', userId: place.id, role: '地点地图', label: `地点 ${place.name}` });
    planned.push({
      legacyRef: `creative_image_file:${file.file_id}`,
      assetId: stableUuid(`creative_image_file:${file.file_id}`),
      name: `${file.mime.startsWith('video/') ? '视频' : '图片'}-${file.file_id.slice(0, 8)}`,
      kind,
      source: 'ai',
      folder,
      versionCount: 1,
      refs: [],
      previewUrl: `/v1/creative/assets/files/${file.file_id}`,
    });
  }

  // 2) 文本/GeoJSON 资产
  const texts = await client.query<{ id: string; name: string; format: string }>(
    'select id, name, format from creative_asset where account_id=$1 and dossier_id=$2',
    [input.account, input.dossier],
  );
  for (const text of texts.rows) {
    counts.text_assets += 1;
    planned.push({
      legacyRef: `creative_asset:${text.id}`,
      assetId: stableUuid(`creative_asset:${text.id}`),
      name: text.name,
      kind: text.format === 'geojson' ? 'geo' : 'text',
      source: 'ai',
      folder: text.format === 'geojson' ? '地图/图层' : '文本/草稿',
      versionCount: 1,
      refs: [],
      previewUrl: `/v1/creative/worlds/${input.dossier}/assets/${text.id}`,
    });
  }

  // 3) 人物形象（document JSON 里的版本）
  for (const person of personRows.rows) {
    const entity = (world?.entities ?? []).find((item) => item.id === person.entity_id) as { name?: string } | undefined;
    const versions = Array.isArray(person.document?.versions) ? person.document.versions : [];
    counts.person_versions += versions.length;
    const images = versions.reduce((sum: number, version: { views?: Record<string, { url?: string | null }> }) => sum + Object.values(version.views ?? {}).filter((view) => view?.url).length, 0);
    counts.person_images += images;
    const portrait = [...versions].reverse().find((item: { views?: Record<string, { url?: string | null }> }) => item.views?.portrait?.url)?.views.portrait;
    planned.push({
      legacyRef: `creative_person_asset:${person.entity_id}`,
      assetId: stableUuid(`creative_person_asset:${person.entity_id}`),
      name: entity?.name ?? person.entity_id,
      kind: 'image',
      source: 'ai',
      folder: '原画/人物',
      versionCount: images || versions.length,
      refs: [],
      previewUrl: portrait?.url ?? null,
    });
  }

  // 4) ~/ReinLab素材 下载
  try {
    const dir = join(homedir(), 'ReinLab素材');
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!/\.(mp4|webm|mov|mkv|json|md)$/i.test(entry.name)) continue;
      counts.downloads += 1;
      planned.push({
        legacyRef: `file:${entry.name}`,
        assetId: stableUuid(`file:${entry.name}`),
        name: entry.name,
        kind: /\.(mp4|webm|mov|mkv)$/i.test(entry.name) ? 'video' : 'text',
        source: 'found',
        folder: '视频/参考',
        versionCount: 1,
        refs: [],
        previewUrl: null,
      });
    }
  } catch {
    // 没有素材文件夹就是 0
  }

  return { planned, counts, refs: refs.length };
}
