/** 41 第二批：素材表读取（目录树 / 详情 / 索引）。 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import type { AssetDetail, AssetFolder, AssetSummary, AssetTree, AssetVersion } from '@reinlab/contracts';
import { emptyDocument } from './world';

const fileUrl = (fileId: string | null, kind: string) =>
  fileId && (kind === 'image' || kind === 'video' || kind === 'audio') ? `/v1/creative/assets/files/${fileId}` : null;

const extOf = (mime: string | null) =>
  mime === 'image/png' ? 'png' : mime === 'image/jpeg' ? 'jpg' : mime === 'video/mp4' ? 'mp4' : mime === 'video/webm' ? 'webm' : mime === 'text/plain; charset=utf-8' ? 'txt' : 'bin';

export async function listAssetTree(
  client: pg.PoolClient,
  input: { account: string; dossier: string; status?: 'active' | 'deleted' },
): Promise<AssetTree> {
  // 新档案还没有世界行时先建一个空世界：asset_folder 的 RLS 依赖它。
  const world = (
    await client.query('select 1 from creative_world where account_id=$1 and dossier_id=$2', [input.account, input.dossier])
  ).rows[0];
  if (!world) {
    const title = (
      await client.query<{ title: string }>('select title from dossier where account_id=$1 and id=$2', [input.account, input.dossier])
    ).rows[0]?.title ?? '世界观';
    await client.query(
      'insert into creative_world(account_id,dossier_id,revision,document) values($1,$2,1,$3::jsonb) on conflict (account_id,dossier_id) do nothing',
      [input.account, input.dossier, JSON.stringify(emptyDocument(title))],
    );
  }
  await ensureDefaultFolders(client, input.dossier);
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
              (select count(distinct coalesce(v2.legacy_version_id, v2.id::text)) from asset_version v2 where v2.asset_id=a.id)::text versions,
              (select count(*) from asset_ref r where r.asset_id=a.id)::text used_by,
              v.id version_id, (select count(distinct coalesce(v3.legacy_version_id, v3.id::text)) from asset_version v3 where v3.asset_id=a.id and v3.n<=v.n)::int version_n, v.view, v.mime, v.summary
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
          n: Number((row as { version_n?: number }).version_n ?? row.n ?? 1),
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
    await client.query<{ id: string; n: number; parent_version_id: string | null; view: string | null; mime: string | null; bytes: string | null; body: string | null; summary: string | null; cost_cny: string | null; cost_known: boolean; actor: string; created_at: string; file_id: string | null; legacy_version_id: string | null }>(
      'select id,n,parent_version_id,view,mime,bytes,body,summary,cost_cny,cost_known,actor,created_at,file_id,legacy_version_id from asset_version where asset_id=$1 order by n',
      [asset.id],
    )
  ).rows;
  const refs = (
    await client.query<{ user_type: string; user_id: string; role: string; label: string; version_id: string | null }>(
      'select user_type,user_id,role,label,version_id from asset_ref where asset_id=$1',
      [asset.id],
    )
  ).rows;
  const legacyCosts = new Map<string, { value: number | null; known: boolean }>();
  if (asset.legacy_ref?.startsWith('creative_person_asset:')) {
    const entityId = asset.legacy_ref.slice('creative_person_asset:'.length);
    const doc = (
      await client.query<{ document: { versions?: { id: string; cost?: { value: number | null; known: boolean } }[] } }>(
        'select document from creative_person_asset where account_id=$1 and dossier_id=$2 and entity_id=$3',
        [input.account, input.dossier, entityId],
      )
    ).rows[0]?.document;
    for (const version of doc?.versions ?? []) if (version.cost) legacyCosts.set(version.id, version.cost);
  }
  // 41：人物一套形象 = 一个素材版本（多视图文件）；单图素材仍是一条。
  const groups: (typeof versions)[] = [];
  const byKey = new Map<string, (typeof versions)>();
  for (const version of versions) {
    const key = version.legacy_version_id ?? `row:${version.id}`;
    const group = byKey.get(key);
    if (group) group.push(version);
    else {
      const created = [version];
      byKey.set(key, created);
      groups.push(created);
    }
  }
  const versionList: AssetVersion[] = groups.map((group, index) => {
    const representative = group.find((item) => item.view === '立绘') ?? group[0]!;
    let known = group.every((item) => item.cost_known);
    let total = known ? group.reduce((sum, item) => sum + Number(item.cost_cny ?? 0), 0) : null;
    const legacyCost = group[0]?.legacy_version_id ? legacyCosts.get(group[0].legacy_version_id) : undefined;
    // 人物这套形象的花费以人物版本为准（重试补图不会重复记，也不会按取回张数少记）。
    if (legacyCost?.known && legacyCost.value !== null) {
      known = true;
      total = legacyCost.value;
    }
    const files = group.map((item) => ({
      view: item.view,
      fileId: item.file_id ?? '',
      mime: item.mime,
      url: fileUrl(item.file_id, asset.kind),
      thumbUrl: asset.kind === 'image' ? fileUrl(item.file_id, 'image') : null,
    }));
    return {
      id: representative.id,
      n: index + 1,
      parentVersionId: null,
      view: representative.view,
      mime: representative.mime,
      bytes: representative.bytes === null ? null : Number(representative.bytes),
      url: fileUrl(representative.file_id, asset.kind),
      thumbUrl: asset.kind === 'image' ? fileUrl(representative.file_id, 'image') : null,
      files,
      body: representative.body ? representative.body.slice(0, 20_000) : null,
      truncated: Boolean(representative.body && representative.body.length > 20_000),
      summary: representative.summary,
      cost: { value: total === null ? null : Number(total.toFixed(6)), known },
      actor: (group.some((item) => item.actor === 'ai') ? 'ai' : representative.actor) as AssetVersion['actor'],
      createdAt: representative.created_at,
    };
  });
  const current = versionList.find((version) => groups[version.n - 1]?.some((row) => row.id === asset.current_version_id)) ?? versionList.at(-1) ?? null;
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
  // 42：和公共库删除/恢复保持同一把锁顺序——先锁源 vault 行，再改 41 素材。
  await client.query(
    `select v.account_id, v.id from vault_asset v
       join vault_ref r on r.account_id=v.account_id and r.vault_id=v.id
      where r.local_asset_id=$1
      order by v.account_id, v.id
      for update of v`,
    [assetId],
  );
  const refs = (
    await client.query<{ label: string; role: string }>('select label, role from asset_ref where asset_id=$1', [assetId])
  ).rows;
  if (refs.length && !force) return { refs };
  await client.query("update asset set status='deleted', updated_at=now() where id=$1", [assetId]);
  return null;
}

export async function restoreAsset(client: pg.PoolClient, assetId: string): Promise<void> {
  // 42：恢复引用素材前先锁源公共资产；源已回收就提示先恢复公共资产。
  const sources = (
    await client.query<{ name: string; status: string }>(
      `select v.name, v.status from vault_asset v
         join vault_ref r on r.account_id=v.account_id and r.vault_id=v.id
        where r.local_asset_id=$1
        order by v.account_id, v.id
        for update of v`,
      [assetId],
    )
  ).rows;
  const deleted = sources.find((source) => source.status === 'deleted');
  if (deleted)
    throw Object.assign(new Error(`公共资产「${deleted.name}」已回收，请先恢复公共资产再恢复这条引用。`), {
      code: 'ASSET_DELETED',
      status: 409,
    });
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
  input: { account: string; dossier: string; entityId: string; version: { id: string; n: number; views: Record<string, { url?: string | null; state?: string }>; cost?: { value: number | null; known: boolean } }; makeCurrent?: boolean },
): Promise<void> {
  const entity = (
    await client.query<{ name: string }>(
      "select e->>'name' name from creative_world w, jsonb_array_elements(w.document->'entities') e where w.dossier_id=$1 and e->>'id'=$2",
      [input.dossier, input.entityId],
    )
  ).rows[0];
  const assetId = await upsertAsset(client, {
    account: input.account,
    dossier: input.dossier,
    legacyRef: `creative_person_asset:${input.entityId}`,
    folder: '原画/人物',
    name: entity?.name ?? '人物',
    kind: 'image',
    source: 'ai',
    refs: [{ userType: 'entity', userId: input.entityId, role: '立绘', label: `人物 ${entity?.name ?? ''}` }],
  });
  const label: Record<string, string> = { portrait: '立绘', front: '前', side: '侧', back: '背' };
  const savedViews = Object.entries(input.version.views).filter(([, cell]) => cell?.state === 'saved' && cell.url);
  const totalCost = input.version.cost;
  // 已经写过的视图不重复加；总花费只记一次，重试补图不再重复记。
  const existing = (
    await client.query<{ view: string | null; cost_cny: string | null; cost_known: boolean }>(
      'select view,cost_cny,cost_known from asset_version where asset_id=$1 and legacy_version_id=$2',
      [assetId, input.version.id],
    )
  ).rows;
  const existingViews = new Set(existing.map((row) => row.view));
  const costRecorded = existing.some((row) => row.cost_known && Number(row.cost_cny ?? 0) > 0);
  const newViews = savedViews.filter(([view]) => !existingViews.has(label[view] ?? view));
  const costRowView = costRecorded ? null : (newViews.find(([view]) => view === 'portrait')?.[0] ?? newViews[0]?.[0] ?? null);
  for (const [view, cell] of newViews) {
    const fileId = cell.url!.split('/').pop();
    if (!fileId) continue;
    const costKnown = Boolean(totalCost?.known);
    const costCny = costKnown && totalCost?.value !== null && view === costRowView ? totalCost!.value : costKnown ? 0 : null;
    await addAssetFileVersion(client, {
      account: input.account,
      dossier: input.dossier,
      assetId,
      fileId,
      view: label[view] ?? view,
      legacyVersionId: input.version.id,
      actor: 'ai',
      makeCurrent: false,
      ...(costCny !== null ? { costCny, costKnown: true } : { costKnown: false }),
    });
  }
  // 当前版固定到这一版的立绘，和人物卡片的选中版对齐。
  const portrait = (
    await client.query<{ id: string }>(
      "select id from asset_version where asset_id=$1 and legacy_version_id=$2 and view='立绘' order by n desc limit 1",
      [assetId, input.version.id],
    )
  ).rows[0];
  if (portrait && input.makeCurrent !== false)
    await client.query('update asset set current_version_id=$2, updated_at=now() where id=$1', [assetId, portrait.id]);
  await mirrorAssetById(client, { account: input.account, dossier: input.dossier, assetId });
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
    await client.query<{ n: number; view: string | null; mime: string | null; file_id: string | null; legacy_version_id: string | null }>(
      'select n,view,mime,file_id,legacy_version_id from asset_version where asset_id=$1 and storage=\'file\' order by n',
      [input.assetId],
    )
  ).rows;
  const root = join(homedir(), 'ReinLab素材', row.title.replace(/[\/\\:*?"<>|]/g, '_'), row.folder);
  const safe = (value: string) => value.replace(/[\/\\:*?"<>|]/g, '_').slice(0, 120);
  const dir = join(assetRoot(), input.account, input.dossier);
  const names = await readdir(dir).catch(() => []);
  let linked = 0;
  const setNumbers = new Map<string, number>();
  let nextSet = 0;
  for (const version of versions) {
    if (!version.file_id) continue;
    const found = names.find((name) => name.startsWith(`${version.file_id}.`));
    if (!found) continue;
    const ext = (found.match(/\.[a-z0-9]+$/i)?.[0] ?? '.bin').toLowerCase();
    const setKey = version.legacy_version_id ?? `row:${version.n}`;
    if (!setNumbers.has(setKey)) setNumbers.set(setKey, ++nextSet);
    const setN = setNumbers.get(setKey)!;
    const dest = join(root, `${safe(row.name)}.v${setN}${version.view ? `.${version.view}` : ''}${ext}`);
    try {
      await mkdir(dirname(dest), { recursive: true });
      await unlink(dest).catch(() => undefined);
      await link(join(dir, found), dest).catch(async () => copyFile(join(dir, found), dest));
      linked += 1;
    } catch {
      // 跳过不可链接的文件
    }
  }
  // 清掉这个素材不再对应的旧镜像文件（旧口径的 v2.侧、v3.前…），避免残留和撞名。
  const keep = new Set<string>();
  {
    let setNo = 0;
    const seen = new Set<string>();
    for (const version of versions) {
      if (!version.file_id) continue;
      const setKey = version.legacy_version_id ?? `row:${version.n}`;
      if (!seen.has(setKey)) seen.add(setKey);
    }
    // 重新按同一规则算一遍文件名
    const setNumbers2 = new Map<string, number>();
    let next2 = 0;
    for (const version of versions) {
      if (!version.file_id) continue;
      const found = names.find((name) => name.startsWith(`${version.file_id}.`));
      if (!found) continue;
      const ext = (found.match(/\.[a-z0-9]+$/i)?.[0] ?? '.bin').toLowerCase();
      const setKey = version.legacy_version_id ?? `row:${version.n}`;
      if (!setNumbers2.has(setKey)) setNumbers2.set(setKey, ++next2);
      keep.add(`${safe(row.name)}.v${setNumbers2.get(setKey)}${version.view ? `.${version.view}` : ''}${ext}`);
    }
  }
  const existing = await readdir(root).catch(() => [] as string[]);
  for (const name of existing) {
    if (name.startsWith(`${safe(row.name)}.v`) && !keep.has(name)) await unlink(join(root, name)).catch(() => undefined);
  }
  return linked;
}

export const DEFAULT_FOLDERS: { path: string; accepts: string[] }[] = [
  { path: '原画', accepts: ['image'] },
  { path: '地图', accepts: ['geo', 'image'] },
  { path: '视频', accepts: ['video', 'image'] },
  { path: '文本', accepts: ['text'] },
  { path: '导入', accepts: ['image', 'geo', 'text', 'video', 'audio', 'model'] },
];

/** 新档案/老档案读素材树时都先补好固定第一层（幂等）。 */
export async function ensureDefaultFolders(client: pg.PoolClient, dossier: string): Promise<void> {
  for (const folder of DEFAULT_FOLDERS) {
    await client.query(
      `insert into asset_folder(dossier_id,bench,path,label,depth,fixed,accepts)
       values($1,'creative',$2,$2,1,true,$3::text[])
       on conflict (dossier_id,path) do update set fixed=true, accepts=excluded.accepts`,
      [dossier, folder.path, folder.accepts],
    );
  }
}

export async function ensureFolderPath(client: pg.PoolClient, dossier: string, path: string): Promise<string> {
  const segments = path.split('/');
  let parent: string | null = null;
  for (let depth = 1; depth <= segments.length; depth += 1) {
    const current = segments.slice(0, depth).join('/');
    const label = segments[depth - 1]!;
    const row = (
      await client.query<{ id: string }>(
        `insert into asset_folder(dossier_id,bench,path,label,depth,fixed,accepts)
         values($1,'creative',$2,$3,$4,false,'{}')
         on conflict (dossier_id,path) do update set label=excluded.label returning id`,
        [dossier, current, label, depth],
      )
    ).rows[0]!;
    parent = row.id;
  }
  return parent!;
}

const mimeOfFile = async (client: pg.PoolClient, account: string, dossier: string, fileId: string): Promise<string> => {
  const row = (
    await client.query<{ mime: string }>(
      'select mime from creative_image_file where account_id=$1 and dossier_id=$2 and file_id=$3',
      [account, dossier, fileId],
    )
  ).rows[0];
  if (row?.mime) return row.mime;
  // 测试/导入的文件可能没有登记行：按磁盘上的真实扩展名兜底。
  try {
    const { readdir } = await import('node:fs/promises');
    const names = await readdir(join(await import('./image/store').then((m) => m.assetRoot()), account, dossier));
    const found = names.find((name: string) => name.startsWith(`${fileId}.`));
    const ext = found?.toLowerCase().split('.').pop();
    if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
    if (ext === 'png') return 'image/png';
    if (ext === 'webp') return 'image/webp';
    if (ext === 'mp4') return 'video/mp4';
    if (ext === 'webm') return 'video/webm';
  } catch {
    // 忽略
  }
  return 'application/octet-stream';
};

/** 生成/导入的出口统一走这里：没有就建，有就加一版。 */
export async function upsertAsset(
  client: pg.PoolClient,
  input: {
    account: string;
    dossier: string;
    legacyRef: string;
    folder: string;
    name: string;
    kind: string;
    source: 'user' | 'ai' | 'found';
    refs?: { userType: string; userId: string; role: string; label: string }[];
  },
): Promise<string> {
  await ensureDefaultFolders(client, input.dossier);
  const folderId = await ensureFolderPath(client, input.dossier, input.folder);
  let asset = (
    await client.query<{ id: string }>('select id from asset where dossier_id=$1 and legacy_ref=$2', [input.dossier, input.legacyRef])
  ).rows[0];
  if (!asset) {
    let name = input.name;
    for (let attempt = 2; ; attempt += 1) {
      const clash = await client.query('select 1 from asset where dossier_id=$1 and folder_id=$2 and name=$3 and status=$4', [
        input.dossier,
        folderId,
        name,
        'active',
      ]);
      if (!clash.rowCount) break;
      name = `${input.name} (${attempt})`;
    }
    asset = (
      await client.query<{ id: string }>(
        `insert into asset(dossier_id,folder_id,name,kind,source,legacy_ref,created_by)
         values($1,$2,$3,$4,$5,$6,'system') returning id`,
        [input.dossier, folderId, name, input.kind, input.source, input.legacyRef],
      )
    ).rows[0]!;
  } else {
    await client.query('update asset set folder_id=$2, updated_at=now() where id=$1', [asset.id, folderId]);
  }
  for (const ref of input.refs ?? []) {
    const exists = await client.query(
      'select 1 from asset_ref where asset_id=$1 and user_type=$2 and user_id=$3 and role=$4',
      [asset.id, ref.userType, ref.userId, ref.role],
    );
    if (!exists.rowCount)
      await client.query(
        'insert into asset_ref(asset_id,version_id,user_type,user_id,role,label) values($1,null,$2,$3,$4,$5)',
        [asset.id, ref.userType, ref.userId, ref.role, ref.label],
      );
  }
  return asset.id;
}

export async function addAssetFileVersion(
  client: pg.PoolClient,
  input: {
    account: string;
    dossier: string;
    assetId: string;
    fileId: string;
    view?: string | null;
    legacyVersionId?: string | null;
    actor?: string;
    mime?: string | null;
    costCny?: number | null;
    costKnown?: boolean;
    /** 默认加完就是当前版；人物一套多张时由调用方在立绘可用时再定当前版。 */
    makeCurrent?: boolean;
  },
): Promise<{ versionId: string; n: number; mime: string }> {
  const mime = input.mime ?? (await mimeOfFile(client, input.account, input.dossier, input.fileId));
  const n = Number(
    (await client.query<{ n: string }>('select coalesce(max(n),0)+1 n from asset_version where asset_id=$1', [input.assetId])).rows[0]?.n ?? 1,
  );
  const row = (
    await client.query<{ id: string }>(
      `insert into asset_version(asset_id,n,parent_version_id,storage,file_id,mime,view,actor,legacy_version_id,cost_cny,cost_known)
       values($1,$2,null,'file',$3,$4,$5,$6,$7,$8,$9) returning id`,
      [input.assetId, n, input.fileId, mime, input.view ?? null, input.actor ?? 'system', input.legacyVersionId ?? null, input.costCny ?? null, Boolean(input.costKnown)],
    )
  ).rows[0]!;
  if (input.makeCurrent !== false)
    await client.query('update asset set current_version_id=$2, updated_at=now() where id=$1', [input.assetId, row.id]);
  return { versionId: row.id, n, mime };
}

/** 素材库切版 → 人物卡片的 selectedVersionId 跟着变。 */
export async function syncPersonSelectionFromAsset(client: pg.PoolClient, input: { dossier: string; assetId: string; versionId: string }): Promise<void> {
  const asset = (
    await client.query<{ legacy_ref: string | null }>('select legacy_ref from asset where id=$1 and dossier_id=$2', [input.assetId, input.dossier])
  ).rows[0];
  if (!asset?.legacy_ref?.startsWith('creative_person_asset:')) return;
  const entityId = asset.legacy_ref.slice('creative_person_asset:'.length);
  const version = (
    await client.query<{ legacy_version_id: string | null }>('select legacy_version_id from asset_version where id=$1', [input.versionId])
  ).rows[0];
  if (!version?.legacy_version_id) return;
  await client.query(
    `update creative_person_asset
        set document = jsonb_set(document, '{selectedVersionId}', to_jsonb($3::text)), updated_at=now()
      where account_id=(select account_id from creative_world where dossier_id=$1)
        and dossier_id=$1 and entity_id=$2`,
    [input.dossier, entityId, version.legacy_version_id],
  );
}

/** 人物卡片选版 → 素材库当前版跟着变。 */
export async function syncPersonSelectionToAsset(client: pg.PoolClient, input: { dossier: string; entityId: string; versionId: string }): Promise<void> {
  const asset = (
    await client.query<{ id: string }>('select id from asset where dossier_id=$1 and legacy_ref=$2', [
      input.dossier,
      `creative_person_asset:${input.entityId}`,
    ])
  ).rows[0];
  if (!asset) return;
  const version = (
    await client.query<{ id: string }>("select id from asset_version where asset_id=$1 and legacy_version_id=$2 order by (view='立绘') desc, n limit 1", [asset.id, input.versionId])
  ).rows[0];
  if (version) await client.query('update asset set current_version_id=$2, updated_at=now() where id=$1', [asset.id, version.id]);
}

/** 41：read_asset / 链接可以接受 id、名字或「文件夹/名字」路径。 */
export async function resolveAssetId(
  client: pg.PoolClient,
  input: { account: string; dossier: string; ref: string },
): Promise<{ id: string } | { error: string; matches?: string[] }> {
  const ref = input.ref.trim();
  if (!ref) return { error: '没有给素材 id 或名字。' };
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ref)) {
    const row = (
      await client.query<{ id: string }>('select id from asset where id=$1 and dossier_id=$2', [ref, input.dossier])
    ).rows[0];
    return row ? { id: row.id } : { error: `没有这个素材：${ref}` };
  }
  const rows = (
    await client.query<{ id: string; path: string }>(
      `select a.id, f.path || '/' || a.name path
         from asset a join asset_folder f on f.id=a.folder_id
        where a.dossier_id=$1 and a.status='active'
          and (a.name=$2 or lower(a.name)=lower($2) or f.path || '/' || a.name=$2 or f.path || '/' || a.name ilike $2)
        order by (a.name=$2) desc, a.updated_at desc
        limit 10`,
      [input.dossier, ref],
    )
  ).rows;
  if (!rows.length) return { error: `没有这个素材：${ref}（可以先用 list_assets 看名字和 id）` };
  if (rows.length > 1) return { error: `名字对上了多份素材，请用 id 或完整路径：${rows.map((row) => row.path).join('、')}`, matches: rows.map((row) => row.path) };
  return { id: rows[0]!.id };
}
