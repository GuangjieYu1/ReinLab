/** 41 第二批：素材表读取（目录树 / 详情 / 索引）。 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import type { AssetDetail, AssetFolder, AssetSummary, AssetTree, AssetVersion } from '@reinlab/contracts';

const fileUrl = (fileId: string | null, kind: string) =>
  fileId && (kind === 'image' || kind === 'video' || kind === 'audio') ? `/v1/creative/assets/files/${fileId}` : null;

const extOf = (mime: string | null) =>
  mime === 'image/png' ? 'png' : mime === 'image/jpeg' ? 'jpg' : mime === 'video/mp4' ? 'mp4' : mime === 'video/webm' ? 'webm' : mime === 'text/plain; charset=utf-8' ? 'txt' : 'bin';

export async function listAssetTree(
  client: pg.PoolClient,
  input: { account: string; dossier: string; status?: 'active' | 'deleted' },
): Promise<AssetTree> {
  const status = input.status ?? 'active';
  const folders = (
    await client.query<AssetFolder & { count: string }>(
      `select f.id, f.path, f.label, f.depth, f.fixed, f.accepts,
              (select count(*) from asset a where a.folder_id=f.id and a.status='active')::text count
         from asset_folder f where f.dossier_id=$1 order by f.depth, f.path`,
      [input.dossier],
    )
  ).rows.map((row) => ({ ...row, count: Number(row.count) })) as AssetFolder[];
  const assets = (
    await client.query<{
      id: string; folder_id: string; name: string; kind: string; source: string; status: string;
      legacy_ref: string | null; updated_at: string; versions: string; used_by: string;
      version_id: string | null; n: number | null; view: string | null; mime: string | null; summary: string | null;
    }>(
      `select a.id, a.folder_id, a.name, a.kind, a.source, a.status, a.legacy_ref, a.updated_at,
              (select count(*) from asset_version v where v.asset_id=a.id)::text versions,
              (select count(*) from asset_ref r where r.asset_id=a.id)::text used_by,
              v.id version_id, v.n, v.view, v.mime, v.summary
         from asset a
         left join asset_version v on v.id = coalesce(a.current_version_id,
              (select v2.id from asset_version v2 where v2.asset_id=a.id order by v2.n desc limit 1))
        where a.dossier_id=$1 and a.status=$2
        order by a.updated_at desc`,
      [input.dossier, status],
    )
  ).rows.map((row) => ({
    id: row.id,
    folderId: row.folder_id,
    name: row.name,
    kind: row.kind,
    source: row.source,
    status: row.status,
    current: row.version_id
      ? {
          versionId: row.version_id,
          n: Number(row.n ?? 1),
          view: row.view,
          mime: row.mime,
          url: fileUrl(row.version_id && row.mime ? row.id : null, row.kind) ? null : null,
          thumbUrl: null,
        }
      : null,
    versions: Number(row.versions),
    summary: row.summary,
    usedBy: Number(row.used_by),
    updatedAt: row.updated_at,
    legacyRef: row.legacy_ref,
  })) as AssetSummary[];
  // 当前版本的 url 用文件 id 另查（file_id 不在上面 join 里，避免宽表）
  const currentIds = assets.map((item) => item.current?.versionId).filter(Boolean) as string[];
  if (currentIds.length) {
    const files = (
      await client.query<{ id: string; file_id: string | null }>(
        'select id, file_id from asset_version where id = any($1::uuid[])',
        [currentIds],
      )
    ).rows;
    const byId = new Map(files.map((row) => [row.id, row.file_id]));
    for (const item of assets)
      if (item.current) {
        const fileId = byId.get(item.current.versionId) ?? null;
        item.current.url = fileUrl(fileId, item.kind);
        item.current.thumbUrl = item.kind === 'image' ? fileUrl(fileId, 'image') : null;
      }
  }
  const title = (
    await client.query<{ title: string }>("select document->>'title' title from creative_world where dossier_id=$1", [input.dossier])
  ).rows[0]?.title;
  return {
    dossierId: input.dossier,
    mirrorRoot: title ? join(homedir(), 'ReinLab素材', title.replace(/[\/\\:*?"<>|]/g, '_')) : null,
    folders,
    assets,
  };
}

export async function getAssetDetail(
  client: pg.PoolClient,
  input: { account: string; dossier: string; assetId: string },
): Promise<AssetDetail> {
  const asset = (
    await client.query<{ id: string; dossier_id: string; folder_id: string; name: string; kind: string; source: string; status: string; legacy_ref: string | null; updated_at: string; current_version_id: string | null }>(
      'select id, dossier_id, folder_id, name, kind, source, status, legacy_ref, updated_at, current_version_id from asset where id=$1 and dossier_id=$2',
      [input.assetId, input.dossier],
    )
  ).rows[0];
  if (!asset) throw Object.assign(new Error('找不到这份素材。'), { code: 'ASSET_NOT_FOUND', status: 404 });
  const folder = (
    await client.query<{ path: string; label: string }>('select path, label from asset_folder where id=$1', [asset.folder_id])
  ).rows[0];
  const versions = (
    await client.query<{ id: string; n: number; parent_version_id: string | null; view: string | null; mime: string | null; bytes: string | null; body: string | null; summary: string | null; cost_cny: string | null; cost_known: boolean; actor: string; created_at: string; file_id: string | null }>(
      'select id,n,parent_version_id,view,mime,bytes,body,summary,cost_cny,cost_known,actor,created_at,file_id from asset_version where asset_id=$1 order by n',
      [asset.id],
    )
  ).rows;
  const refs = (
    await client.query<{ user_type: string; user_id: string; role: string; label: string; version_id: string | null }>(
      'select user_type,user_id,role,label,version_id from asset_ref where asset_id=$1',
      [asset.id],
    )
  ).rows;
  const versionList: AssetVersion[] = versions.map((version) => ({
    id: version.id,
    n: version.n,
    parentVersionId: version.parent_version_id,
    view: version.view,
    mime: version.mime,
    bytes: version.bytes === null ? null : Number(version.bytes),
    url: fileUrl(version.file_id, asset.kind),
    thumbUrl: asset.kind === 'image' ? fileUrl(version.file_id, 'image') : null,
    body: version.body ? version.body.slice(0, 20_000) : null,
    truncated: Boolean(version.body && version.body.length > 20_000),
    summary: version.summary,
    cost: { value: version.cost_cny === null ? null : Number(version.cost_cny), known: version.cost_known },
    actor: version.actor as AssetVersion['actor'],
    createdAt: version.created_at,
  }));
  const current = versionList.find((version) => version.id === asset.current_version_id) ?? versionList.at(-1) ?? null;
  const title = (
    await client.query<{ title: string }>("select document->>'title' title from creative_world where dossier_id=$1", [input.dossier])
  ).rows[0]?.title;
  const mirrorPath =
    title && current && current.mime
      ? join(
          homedir(),
          'ReinLab素材',
          title.replace(/[\/\\:*?"<>|]/g, '_'),
          folder?.path ?? '',
          `${asset.name.replace(/[\/\\:*?"<>|]/g, '_')}.v${current.n}${current.view ? `.${current.view}` : ''}.${extOf(current.mime)}`,
        )
      : null;
  return {
    id: asset.id,
    folderId: asset.folder_id,
    name: asset.name,
    kind: asset.kind as AssetDetail['kind'],
    source: asset.source as AssetDetail['source'],
    status: asset.status as AssetDetail['status'],
    current: current
      ? { versionId: current.id, n: current.n, view: current.view, mime: current.mime, url: current.url, thumbUrl: current.thumbUrl }
      : null,
    versions: versionList.length,
    summary: current?.summary ?? null,
    usedBy: refs.length,
    updatedAt: asset.updated_at,
    legacyRef: asset.legacy_ref,
    path: `${folder?.path ?? ''}/${asset.name}`,
    mirrorPath,
    versionList,
    refs: refs.map((ref) => ({
      userType: ref.user_type as AssetDetail['refs'][number]['userType'],
      userId: ref.user_id,
      role: ref.role,
      label: ref.label,
      pinnedVersionId: ref.version_id,
    })),
  };
}

/** 每轮常驻索引，≤2000 字。 */
export async function assetIndexText(
  client: pg.PoolClient,
  input: { dossier: string; focusId?: string | null },
): Promise<string> {
  const rows = (
    await client.query<{ id: string; name: string; kind: string; folder: string; summary: string | null; used: string; updated_at: string; folder_id: string }>(
      `select a.id,a.name,a.kind,f.path folder,a.updated_at,
              (select count(*) from asset_ref r where r.asset_id=a.id)::text used,
              (select v.summary from asset_version v where v.id=coalesce(a.current_version_id,(select v2.id from asset_version v2 where v2.asset_id=a.id order by v2.n desc limit 1))) summary,
              a.folder_id
         from asset a join asset_folder f on f.id=a.folder_id
        where a.dossier_id=$1 and a.status='active'
        order by (a.id=$2) desc, a.updated_at desc
        limit 60`,
      [input.dossier, input.focusId ?? null],
    )
  ).rows;
  const LIMIT = 2000;
  const lines = ['素材索引：'];
  let total = lines[0]!.length;
  let truncated = false;
  for (const row of rows) {
    const line = `${row.folder}/${row.name}（${row.kind}，${row.used === '0' ? '未用' : `被引用${row.used}处`}，${row.summary ? row.summary.slice(0, 36) : '未生成摘要'}）`;
    if (total + line.length + 1 > LIMIT - 40) {
      truncated = true;
      break;
    }
    lines.push(line);
    total += line.length + 1;
  }
  if (truncated) lines.push(`…还有 ${rows.length - (lines.length - 1)} 份，按文件夹查看`);
  while (lines.join('\n').length > LIMIT && lines.length > 1) lines.pop();
  return lines.join('\n');
}

export async function assetDossier(client: pg.PoolClient, account: string, assetId: string): Promise<string> {
  const row = (
    await client.query<{ dossier_id: string }>(
      'select a.dossier_id from asset a join creative_world w on w.dossier_id=a.dossier_id and w.account_id=$2 where a.id=$1',
      [assetId, account],
    )
  ).rows[0];
  if (!row) throw Object.assign(new Error('找不到这份素材。'), { code: 'ASSET_NOT_FOUND', status: 404 });
  return row.dossier_id;
}

export async function setCurrentVersion(client: pg.PoolClient, input: { dossier: string; assetId: string; versionId: string }): Promise<void> {
  const version = (
    await client.query('select 1 from asset_version where id=$1 and asset_id=$2', [input.versionId, input.assetId])
  ).rows[0];
  if (!version) throw Object.assign(new Error('这一版不在这份素材里。'), { code: 'VERSION_NOT_FOUND', status: 404 });
  await client.query('update asset set current_version_id=$2, updated_at=now() where id=$1 and dossier_id=$3', [
    input.assetId,
    input.versionId,
    input.dossier,
  ]);
}

export async function renameAsset(
  client: pg.PoolClient,
  input: { dossier: string; assetId: string; name?: string; folderId?: string },
): Promise<void> {
  const asset = (
    await client.query<{ folder_id: string; name: string }>('select folder_id,name from asset where id=$1 and dossier_id=$2', [input.assetId, input.dossier])
  ).rows[0];
  if (!asset) throw Object.assign(new Error('找不到这份素材。'), { code: 'ASSET_NOT_FOUND', status: 404 });
  const name = input.name?.trim() || asset.name;
  const folderId = input.folderId ?? asset.folder_id;
  const clash = await client.query('select 1 from asset where dossier_id=$1 and folder_id=$2 and name=$3 and status=$4 and id<>$5', [
    input.dossier,
    folderId,
    name,
    'active',
    input.assetId,
  ]);
  if (clash.rowCount) throw Object.assign(new Error('这个文件夹里已经有同名素材。'), { code: 'ASSET_NAME_TAKEN', status: 409 });
  await client.query('update asset set name=$2, folder_id=$3, updated_at=now() where id=$1', [input.assetId, name, folderId]);
}

export async function softDeleteAsset(client: pg.PoolClient, assetId: string, force: boolean): Promise<{ refs: { label: string; role: string }[] } | null> {
  const refs = (
    await client.query<{ label: string; role: string }>('select label, role from asset_ref where asset_id=$1', [assetId])
  ).rows;
  if (refs.length && !force) return { refs };
  await client.query("update asset set status='deleted', updated_at=now() where id=$1", [assetId]);
  return null;
}

export async function restoreAsset(client: pg.PoolClient, assetId: string): Promise<void> {
  await client.query("update asset set status='active', updated_at=now() where id=$1", [assetId]);
}

export async function createAssetFolder(
  client: pg.PoolClient,
  input: { dossier: string; parentId: string | null; label: string },
): Promise<AssetFolder> {
  const label = input.label.trim();
  if (!label) throw Object.assign(new Error('文件夹要有名字。'), { code: 'INVALID_INPUT', status: 400 });
  const parent = input.parentId
    ? (
        await client.query<{ path: string; depth: number }>('select path,depth from asset_folder where id=$1 and dossier_id=$2', [input.parentId, input.dossier])
      ).rows[0]
    : null;
  const depth = (parent?.depth ?? 0) + 1;
  if (depth > 3) throw Object.assign(new Error('最多三层。'), { code: 'FOLDER_TOO_DEEP', status: 400 });
  const path = parent ? `${parent.path}/${label}` : label;
  const row = (
    await client.query<AssetFolder>(
      `insert into asset_folder(dossier_id,bench,path,label,depth,fixed,accepts)
       values($1,'creative',$2,$3,$4,false,'{}') returning id,path,label,depth,fixed,accepts,0 count`,
      [input.dossier, path, label, depth],
    )
  ).rows[0]!;
  return row;
}

/** 41：人物出新版后，把新视图同步进已迁移的 asset（旧写入路径也能出现在素材库）。 */
export async function syncPersonAssetVersion(
  client: pg.PoolClient,
  input: { dossier: string; entityId: string; version: { id: string; n: number; views: Record<string, { url?: string | null; state?: string }> } },
): Promise<void> {
  const asset = (
    await client.query<{ id: string; current_version_id: string | null }>(
      'select id, current_version_id from asset where dossier_id=$1 and legacy_ref=$2',
      [input.dossier, `creative_person_asset:${input.entityId}`],
    )
  ).rows[0];
  if (!asset) return;
  const label: Record<string, string> = { portrait: '立绘', front: '前', side: '侧', back: '背' };
  let last = asset.current_version_id;
  for (const [view, cell] of Object.entries(input.version.views)) {
    if (cell?.state !== 'saved' || !cell.url) continue;
    const fileId = cell.url.split('/').pop();
    if (!fileId) continue;
    const next = Number(
      (
        await client.query<{ n: string }>('select coalesce(max(n),0)+1 n from asset_version where asset_id=$1', [asset.id])
      ).rows[0]?.n ?? 1,
    );
    const row = (
      await client.query<{ id: string }>(
        `insert into asset_version(asset_id,n,parent_version_id,storage,file_id,mime,view,actor)
         values($1,$2,$3,'file',$4,'image/png',$5,'system') returning id`,
        [asset.id, next, last, fileId, label[view] ?? view],
      )
    ).rows[0]!;
    last = row.id;
  }
  if (last) await client.query('update asset set current_version_id=$2, updated_at=now() where id=$1', [asset.id, last]);
}

/** 把一份素材的所有文件版本硬链接进镜像目录（失败退回复制）。 */
export async function mirrorAssetById(
  client: pg.PoolClient,
  input: { account: string; dossier: string; assetId: string },
): Promise<number> {
  const { mkdir, link, copyFile, unlink, readdir } = await import('node:fs/promises');
  const { dirname } = await import('node:path');
  const { assetRoot } = await import('./image/store');
  const row = (
    await client.query<{ name: string; title: string; folder: string; kind: string }>(
      `select a.name, w.document->>'title' title, f.path folder, a.kind
         from asset a join creative_world w on w.dossier_id=a.dossier_id join asset_folder f on f.id=a.folder_id
        where a.id=$1 and a.dossier_id=$2`,
      [input.assetId, input.dossier],
    )
  ).rows[0];
  if (!row) return 0;
  const versions = (
    await client.query<{ n: number; view: string | null; mime: string | null; file_id: string | null }>(
      'select n,view,mime,file_id from asset_version where asset_id=$1 and storage=\'file\' order by n',
      [input.assetId],
    )
  ).rows;
  const root = join(homedir(), 'ReinLab素材', row.title.replace(/[\/\\:*?"<>|]/g, '_'), row.folder);
  const safe = (value: string) => value.replace(/[\/\\:*?"<>|]/g, '_').slice(0, 120);
  const dir = join(assetRoot(), input.account, input.dossier);
  const names = await readdir(dir).catch(() => []);
  let linked = 0;
  for (const version of versions) {
    if (!version.file_id) continue;
    const found = names.find((name) => name.startsWith(`${version.file_id}.`));
    if (!found) continue;
    const ext = (found.match(/\.[a-z0-9]+$/i)?.[0] ?? '.bin').toLowerCase();
    const dest = join(root, `${safe(row.name)}.v${version.n}${version.view ? `.${version.view}` : ''}${ext}`);
    try {
      await mkdir(dirname(dest), { recursive: true });
      await unlink(dest).catch(() => undefined);
      await link(join(dir, found), dest).catch(async () => copyFile(join(dir, found), dest));
      linked += 1;
    } catch {
      // 跳过不可链接的文件
    }
  }
  return linked;
}
