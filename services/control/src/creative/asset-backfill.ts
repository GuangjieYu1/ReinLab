/** 41 第二批：旧素材 → 新 asset 表的映射（2a 只演练，不写库）。 */
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { assetRoot } from './image/store';
import type pg from 'pg';
import type { AssetKind } from '@reinlab/contracts';

export type PlannedVersion = {
  n: number;
  storage: 'inline' | 'file';
  fileId?: string;
  body?: string;
  mime?: string;
  view?: string | null;
};

export type PlannedAsset = {
  legacyRef: string;
  assetId: string;
  name: string;
  kind: AssetKind;
  source: 'user' | 'ai' | 'found';
  folder: string;
  versionCount: number;
  versions: PlannedVersion[];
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
    const itemRefs: PlannedAsset['refs'] = [];
    if (layer) {
      refs.push({ userType: 'world', userId: 'world', role: '底图', label: `底图《${world?.basemap?.name ?? ''}》` });
      itemRefs.push({ userType: 'world', userId: 'world', role: '底图', label: `底图《${world?.basemap?.name ?? ''}》` });
    }
    if (place) {
      refs.push({ userType: 'place', userId: place.id, role: '地点地图', label: `地点 ${place.name}` });
      itemRefs.push({ userType: 'place', userId: place.id, role: '地点地图', label: `地点 ${place.name}` });
    }
    if (take?.shotId) itemRefs.push({ userType: 'shot', userId: take.shotId, role: '出片', label: '镜头候选' });
    if (cut?.sceneId) itemRefs.push({ userType: 'scene', userId: cut.sceneId, role: '成片', label: '场景成片' });
    planned.push({
      legacyRef: `creative_image_file:${file.file_id}`,
      assetId: stableUuid(`${input.dossier}:creative_image_file:${file.file_id}`),
      name: `${file.mime.startsWith('video/') ? '视频' : '图片'}-${file.file_id.slice(0, 8)}`,
      kind,
      source: 'ai',
      folder,
      versionCount: 1,
      versions: [{ n: 1, storage: 'file', fileId: file.file_id, mime: file.mime }],
      refs: itemRefs,
      previewUrl: `/v1/creative/assets/files/${file.file_id}`,
    });
  }

  // 2) 文本/GeoJSON 资产
  const texts = await client.query<{ id: string; name: string; format: string; content: string }>(
    'select id, name, format, content from creative_asset where account_id=$1 and dossier_id=$2',
    [input.account, input.dossier],
  );
  for (const text of texts.rows) {
    counts.text_assets += 1;
    planned.push({
      legacyRef: `creative_asset:${text.id}`,
      assetId: stableUuid(`${input.dossier}:creative_asset:${text.id}`),
      name: text.name,
      kind: text.format === 'geojson' ? 'geo' : 'text',
      source: 'ai',
      folder: text.format === 'geojson' ? '地图/图层' : '文本/草稿',
      versionCount: 1,
      versions: [{ n: 1, storage: 'inline', body: text.content, mime: 'text/plain; charset=utf-8' }],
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
    const viewLabel: Record<string, string> = { portrait: '立绘', front: '前', side: '侧', back: '背' };
    const versionRows: PlannedVersion[] = [];
    for (const version of versions as { views?: Record<string, { url?: string | null }> }[]) {
      for (const [view, cell] of Object.entries(version.views ?? {})) {
        const fileId = cell?.url?.split('/').pop();
        if (!fileId) continue;
        versionRows.push({ n: versionRows.length + 1, storage: 'file', fileId, mime: 'image/png', view: viewLabel[view] ?? view });
      }
    }
    planned.push({
      legacyRef: `creative_person_asset:${person.entity_id}`,
      assetId: stableUuid(`${input.dossier}:creative_person_asset:${person.entity_id}`),
      name: entity?.name ?? person.entity_id,
      kind: 'image',
      source: 'ai',
      folder: '原画/人物',
      versionCount: images || versions.length,
      versions: versionRows,
      refs: [{ userType: 'entity', userId: person.entity_id, role: '立绘', label: `人物 ${entity?.name ?? ''}` }],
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
        assetId: stableUuid(`${input.dossier}:file:${entry.name}`),
        name: entry.name,
        kind: /\.(mp4|webm|mov|mkv)$/i.test(entry.name) ? 'video' : 'text',
        source: 'found',
        folder: '视频/参考',
        versionCount: 1,
        versions: [{ n: 1, storage: 'file', fileId: `fs:${entry.name}`, mime: /mp4/.test(entry.name) ? 'video/mp4' : 'text/plain' }],
        refs: [],
        previewUrl: null,
      });
    }
  } catch {
    // 没有素材文件夹就是 0
  }

  return { planned, counts, refs: refs.length };
}

/** 2b：真正写库（幂等：按 legacy_ref 跳过已迁移的资产）。 */
export async function applyLegacyAssets(
  client: pg.PoolClient,
  input: { account: string; dossier: string; title: string },
  planned: PlannedAsset[],
): Promise<{ folders: number; assets: number; versions: number; refs: number }> {
  const FIXED: Record<string, AssetKind[]> = {
    原画: ['image'],
    地图: ['geo', 'image'],
    视频: ['video', 'image'],
    文本: ['text'],
    导入: ['image', 'geo', 'text', 'video', 'audio', 'model'],
  };
  const folderIdByPath = new Map<string, string>();
  let folders = 0;
  const ensureFolder = async (path: string): Promise<string> => {
    const existing = folderIdByPath.get(path);
    if (existing) return existing;
    const segments = path.split('/');
    let parentId: string | null = null;
    for (let depth = 1; depth <= segments.length; depth += 1) {
      const currentPath = segments.slice(0, depth).join('/');
      const cached = folderIdByPath.get(currentPath);
      if (cached) continue;
      const label = segments[depth - 1]!;
      const fixed = depth === 1 && Boolean(FIXED[label]);
      const accepts = fixed ? FIXED[label]! : [];
      const row = (
        await client.query<{ id: string }>(
          `insert into asset_folder(dossier_id,bench,path,label,depth,fixed,accepts)
           values($1,'creative',$2,$3,$4,$5,$6::text[])
           on conflict (dossier_id,path) do update set label=excluded.label
           returning id`,
          [input.dossier, currentPath, label, depth, fixed, accepts],
        )
      ).rows[0]!;
      folderIdByPath.set(currentPath, row.id);
      folders += 1;
      parentId = row.id;
    }
    return folderIdByPath.get(path)!;
  };

  let assets = 0;
  let versions = 0;
  let refs = 0;
  for (const item of planned) {
    const migrated = (
      await client.query<{ id: string }>(
        'select id from asset where dossier_id=$1 and legacy_ref=$2',
        [input.dossier, item.legacyRef],
      )
    ).rows[0];
    if (migrated) continue;
    const folderId = await ensureFolder(item.folder);
    let name = item.name;
    for (let attempt = 2; ; attempt += 1) {
      const clash = await client.query('select 1 from asset where dossier_id=$1 and folder_id=$2 and name=$3 and status=$4', [
        input.dossier,
        folderId,
        name,
        'active',
      ]);
      if (!clash.rowCount) break;
      name = `${item.name} (${attempt})`;
    }
    await client.query(
      `insert into asset(id,dossier_id,folder_id,name,kind,source,legacy_ref,created_by)
       values($1,$2,$3,$4,$5,$6,$7,'system')`,
      [item.assetId, input.dossier, folderId, name, item.kind, item.source, item.legacyRef],
    );
    assets += 1;
    let lastVersionId: string | null = null;
    for (const version of item.versions) {
      const row = (
        await client.query<{ id: string }>(
          `insert into asset_version(asset_id,n,storage,body,file_id,mime,view,actor,op_seq)
           values($1,$2,$3,$4,$5,$6,$7,'system',null) returning id`,
          [item.assetId, version.n, version.storage, version.body ?? null, version.fileId ?? null, version.mime ?? null, version.view ?? null],
        )
      ).rows[0]!;
      lastVersionId = row.id;
      versions += 1;
    }
    if (lastVersionId)
      await client.query('update asset set current_version_id=$2 where id=$1', [item.assetId, lastVersionId]);
    for (const ref of item.refs) {
      await client.query(
        'insert into asset_ref(asset_id,version_id,user_type,user_id,role,label) values($1,null,$2,$3,$4,$5)',
        [item.assetId, ref.userType, ref.userId, ref.role, ref.label],
      );
      refs += 1;
    }
  }
  return { folders, assets, versions, refs };
}

/** 把每份文件硬链接到人能看懂的目录树（失败退回复制）。 */
export async function mirrorAssets(
  client: pg.PoolClient,
  input: { account: string; dossier: string; title: string },
  planned: PlannedAsset[],
): Promise<{ files: number; root: string; skipped: number }> {
  const { mkdir, link, copyFile, unlink, readdir } = await import('node:fs/promises');
  const { dirname, extname } = await import('node:path');
  const { extOf } = await import('./image/store');
  const root = join(homedir(), 'ReinLab素材', input.title.replace(/[\/\\:*?"<>|]/g, '_'));
  const safe = (value: string) => value.replace(/[\/\\:*?"<>|]/g, '_').slice(0, 120);
  let files = 0;
  let skipped = 0;
  const dirCache = new Map<string, string[]>();
  for (const item of planned) {
    const folder = join(root, item.folder);
    for (const version of item.versions) {
      if (version.storage !== 'file' || !version.fileId) continue;
      let source: string;
      if (version.fileId.startsWith('fs:')) source = join(homedir(), 'ReinLab素材', version.fileId.slice(3));
      else {
        const dir = join(assetRoot(), input.account, input.dossier);
        let names = dirCache.get(dir);
        if (!names) {
          names = await readdir(dir).catch(() => []);
          dirCache.set(dir, names);
        }
        const found = names.find((name) => name.startsWith(`${version.fileId}.`));
        source = found
          ? join(dir, found)
          : join(dir, `${version.fileId}.${extOf(version.mime ?? 'image/png')}`);
      }
      const ext = extname(source) || '.bin';
      const suffix = version.view ? `.${version.view}` : '';
      const dest = join(folder, `${safe(item.name)}.v${version.n}${suffix}${ext}`);
      try {
        await mkdir(dirname(dest), { recursive: true });
        await unlink(dest).catch(() => undefined);
        await link(source, dest).catch(async () => {
          await copyFile(source, dest);
        });
        files += 1;
      } catch {
        skipped += 1;
      }
    }
  }
  return { files, root, skipped };
}
