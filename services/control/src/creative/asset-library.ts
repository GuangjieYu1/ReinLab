/**
 * 素材库（契约外，用户 2026-11-14 要）：把历史出现过的素材集中列出，
 * 可对话删除或页面删除（先弹确认卡），删除前查引用，删除后记操作。
 */

import type pg from 'pg';
import { readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { assetRoot } from './image/store';

export type LibraryItem = {
  kind: 'image' | 'text';
  id: string;
  dossierId: string;
  name: string;
  format: string;
  at: string;
  url: string;
  referenced: boolean;
  references: string[];
};

const kindOfMime = (mime: string) => (mime.startsWith('video/') ? '视频' : '图片');

/** 扫档案文档，看这个 id 有没有被引用（底图层/出片候选/人物形象/看板截图等）。 */
async function referencesOf(client: pg.PoolClient, account: string, itemId: string): Promise<string[]> {
  const out: string[] = [];
  const worlds = await client.query<{ dossier_id: string; document: unknown }>(
    'select dossier_id, document from creative_world where account_id=$1',
    [account],
  );
  for (const row of worlds.rows) {
    const text = JSON.stringify(row.document ?? {});
    if (!text.includes(itemId)) continue;
    const doc = row.document as { basemap?: { name?: string; layers?: Record<string, string | null> } };
    const layer = doc.basemap?.layers
      ? Object.entries(doc.basemap.layers).find(([, value]) => value === itemId)?.[0]
      : undefined;
    out.push(layer ? `底图《${doc.basemap?.name ?? ''}》的 ${layer} 层` : '档案内容引用');
  }
  const assets = await client.query<{ entity_id: string; document: unknown }>(
    'select entity_id, document from creative_person_asset where account_id=$1',
    [account],
  );
  for (const row of assets.rows) {
    if (JSON.stringify(row.document ?? {}).includes(itemId)) out.push('人物形象');
  }
  return [...new Set(out)];
}

export async function listLibrary(
  client: pg.PoolClient,
  account: string,
  filter: { dossierId?: string; kind?: 'image' | 'text' } = {},
): Promise<LibraryItem[]> {
  const items: LibraryItem[] = [];
  if (filter.kind !== 'text') {
    const files = await client.query<{ file_id: string; dossier_id: string; mime: string; at: Date }>(
      'select file_id, dossier_id, mime, created_at at from creative_image_file where account_id=$1 order by created_at desc',
      [account],
    );
    for (const row of files.rows) {
      if (filter.dossierId && row.dossier_id !== filter.dossierId) continue;
      items.push({
        kind: 'image', id: row.file_id, dossierId: row.dossier_id,
        name: `${kindOfMime(row.mime)} ${row.file_id.slice(0, 8)}`, format: row.mime,
        at: row.at.toISOString(), url: `/v1/creative/assets/files/${row.file_id}`,
        referenced: false, references: await referencesOf(client, account, row.file_id),
      });
    }
  }
  if (filter.kind !== 'image') {
    const texts = await client.query<{ id: string; dossier_id: string; name: string; format: string; at: Date }>(
      'select id, dossier_id, name, format, created_at at from creative_asset where account_id=$1 order by created_at desc',
      [account],
    );
    for (const row of texts.rows) {
      if (filter.dossierId && row.dossier_id !== filter.dossierId) continue;
      items.push({
        kind: 'text', id: row.id, dossierId: row.dossier_id, name: row.name, format: row.format,
        at: row.at.toISOString(), url: `/v1/creative/worlds/${row.dossier_id}/assets/${row.id}`,
        referenced: false, references: await referencesOf(client, account, row.id),
      });
    }
  }
  for (const item of items) item.referenced = item.references.length > 0;
  return items;
}

export type DeleteResult =
  | { ok: true; removed: string }
  | { ok: false; references: string[]; message: string };

export async function deleteLibraryItem(
  client: pg.PoolClient,
  input: { account: string; kind: 'image' | 'text'; id: string; force?: boolean; actor: 'user' | 'agent' },
): Promise<DeleteResult> {
  const refs = await referencesOf(client, input.account, input.id);
  if (refs.length && !input.force)
    return { ok: false, references: refs, message: `这个素材还在用：${refs.join('、')}。确认要先删引用再删素材。` };
  if (input.kind === 'image') {
    const row = (await client.query<{ dossier_id: string; mime: string }>(
      'delete from creative_image_file where account_id=$1 and file_id=$2 returning dossier_id, mime',
      [input.account, input.id],
    )).rows[0];
    if (!row) return { ok: false, references: [], message: '素材库里没有这个文件。' };
    const ext = row.mime === 'image/png' ? 'png' : row.mime === 'image/jpeg' ? 'jpg' : row.mime === 'video/mp4' ? 'mp4' : row.mime === 'video/webm' ? 'webm' : 'bin';
    await unlink(join(assetRoot(), input.account, row.dossier_id, `${input.id}.${ext}`)).catch(() => undefined);
    await client
      .query("insert into creative_asset_log(account_id,dossier_id,asset_kind,asset_id,action,actor,detail) values($1,$2,'image',$3,'delete',$4,$5::jsonb)", [
        input.account, row.dossier_id, input.id, input.actor, JSON.stringify({ references: refs }),
      ])
      .catch((error) => console.error(JSON.stringify({ code: 'ASSET_LOG_FAILED', message: String((error as Error).message).slice(0, 140) })));
    return { ok: true, removed: input.id };
  }
  const row = (await client.query<{ dossier_id: string }>(
    'delete from creative_asset where account_id=$1 and id=$2 returning dossier_id',
    [input.account, input.id],
  )).rows[0];
  if (!row) return { ok: false, references: [], message: '素材库里没有这份资产。' };
  await client
    .query("insert into creative_asset_log(account_id,dossier_id,asset_kind,asset_id,action,actor,detail) values($1,$2,'text',$3,'delete',$4,$5::jsonb)", [
      input.account, row.dossier_id, input.id, input.actor, JSON.stringify({ references: refs }),
    ])
    .catch((error) => console.error(JSON.stringify({ code: 'ASSET_LOG_FAILED', message: String((error as Error).message).slice(0, 140) })));
  return { ok: true, removed: input.id };
}
