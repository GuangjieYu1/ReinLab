/**
 * 公共资产库的数据库层：CRUD、软删/恢复、41 档案引用与占用检查。
 * 所有读写都在 withAccount 事务里，RLS 再兜一层账号隔离。
 */

import type pg from 'pg';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Motion, VaultAsset, VaultContent, VaultCreate, VaultPatch, VaultRef, VaultSummary, VaultType } from '@reinlab/contracts';
import { ApiFailure } from '../../api/errors';
import { emptyDocument } from '../world';
import { upsertAsset } from '../asset-library-store';
import { safeRelativePath, vaultFileUrl } from './files';
import { validateKimodoPlan } from './kimodo';

const v3 = z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]);
const frame = z.number().int().min(0).max(10_000_000);
const pose = z
  .object({
    frame,
    euler: z.record(v3),
  })
  .strict();
const cameraKey = z
  .object({
    frame,
    position: v3,
    target: v3,
  })
  .strict();

const meshStep = z
  .object({
    slug: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,80}$/),
    durationSec: z.number().finite().positive().max(60),
    blendSec: z.number().finite().nonnegative().max(60),
    speed: z.number().finite().positive().max(4),
    label: z.string().trim().min(1).max(80),
  })
  .strict();

const meshMotion = z.object({ engine: z.literal('mesh2motion'), rig: z.enum(['human', 'dragon']), steps: z.array(meshStep).min(1).max(32) }).strict();
const kalidokitMotion = z.object({ engine: z.literal('kalidokit'), poses: z.array(pose).min(1).max(240) }).strict();
const posecodeMotion = z.object({ engine: z.literal('posecode'), dsl: z.string().min(1).max(20_000), poses: z.array(pose).max(240) }).strict();

const relativePath = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => safeRelativePath(value) !== null, '文件路径必须是资产内的非空相对路径。');
const kimodoSegment = z
  .object({
    promptEn: z.string().max(4000),
    labelZh: z.string().max(80),
    durationSec: z.number().finite(),
  })
  .strict();
const kimodoMotion = z
  .object({
    engine: z.literal('kimodo'),
    skeleton: z.enum(['soma', 'g1']),
    fps: z.literal(30),
    entryPath: relativePath,
    segments: z.array(kimodoSegment).min(1).max(6),
    transitionFrames: z.number().int().min(1).max(60),
    steps: z.number().int().min(1).max(100),
    seed: z.number().int().nonnegative().safe(),
    frames: z.number().int().min(1).max(360),
  })
  .strict()
  .superRefine((value, ctx) => {
    const total = value.segments.reduce((sum, segment) => sum + segment.durationSec, 0);
    if (total > 12 + 1e-9)
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Kimodo 动作总时长不能超过 12 秒。' });
  });
const refImage = z
  .object({
    path: relativePath,
    rawPath: relativePath.nullable().optional(),
    view: z.string().trim().min(1).max(80),
    yawDeg: z.number().finite().nullable().optional(),
    framing: z.string().trim().max(400).nullable().optional(),
  })
  .strict();
const characterOrScene = (type: 'character' | 'scene') =>
  z
    .object({
      type: z.literal(type),
      refs: z.array(refImage).max(32).optional(),
      turnaroundPath: relativePath.nullable().optional(),
    })
    .strict();

export const VaultContentSchema = z.discriminatedUnion('type', [
  characterOrScene('character'),
  characterOrScene('scene'),
  z.object({ type: z.literal('model3d'), entryPath: relativePath }).strict(),
  z
    .object({
      type: z.literal('motion'),
      motion: z.union([meshMotion, kimodoMotion, kalidokitMotion, posecodeMotion]),
      subject: z.string().trim().max(80).nullable().optional(),
      framingNote: z.string().trim().max(1000).nullable().optional(),
    })
    .strict(),
  z.object({ type: z.literal('camera'), keys: z.array(cameraKey).min(1).max(240) }).strict(),
  z
    .object({
      type: z.literal('performance'),
      beats: z
        .array(
          z
            .object({
              startFrame: frame,
              endFrame: frame,
              imagePath: relativePath,
              bodyAction: z.string().max(4000),
              facialMuscleCue: z.string().max(4000),
              gaze: z.string().max(2000),
              envInteraction: z.string().max(3000),
              motivation: z.string().max(2000),
              beatPrompt: z.string().max(6000),
            })
            .strict(),
        )
        .min(1)
        .max(64),
      frameSchedule: z.string().max(20000),
    })
    .strict(),
]);

export const VaultCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    tags: z.array(z.string().trim().min(1).max(40)).max(16),
    prompt: z.string().max(20_000),
    content: VaultContentSchema,
  })
  .strict();

export const VaultPatchSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    tags: z.array(z.string().trim().min(1).max(40)).max(16).optional(),
    prompt: z.string().max(20_000).optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: '没有要改的字段。' });

export type VaultRow = {
  account_id: string;
  id: string;
  type: VaultType;
  name: string;
  tags: string[];
  prompt: string;
  payload: VaultContent;
  source: 'user' | 'decomposition' | 'polyhaven';
  source_key: string | null;
  status: 'active' | 'deleted';
  files: { path: string; mime: string; bytes: number }[];
  thumb_path: string | null;
  updated_at: string;
};

const selectRow = `account_id,id,type,name,tags,prompt,payload,source,source_key,status,files,thumb_path,updated_at`;

export const summaryOf = (row: VaultRow): VaultSummary => ({
  id: row.id,
  type: row.type,
  name: row.name,
  tags: row.tags ?? [],
  thumbUrl: row.thumb_path ? vaultFileUrl(row.id, row.thumb_path) : null,
  source: row.source,
  status: row.status,
  updatedAt: new Date(row.updated_at).toISOString(),
});

export const filesOf = (row: VaultRow) => (row.files ?? []).map((file) => ({ ...file, url: vaultFileUrl(row.id, file.path) }));

export async function refsOf(client: pg.PoolClient, account: string, vaultId: string): Promise<VaultRef[]> {
  const rows = (
    await client.query<{ dossier_id: string; dossier_title: string; asset_id: string; asset_name: string; version_id: string | null; asset_status: string }>(
      `select r.dossier_id, d.title dossier_title, r.local_asset_id asset_id, a.name asset_name,
              coalesce(r.local_version_id, a.current_version_id) version_id, a.status asset_status
         from vault_ref r
         join dossier d on d.account_id=r.account_id and d.id=r.dossier_id
         join asset a on a.id=r.local_asset_id and a.dossier_id=r.dossier_id
        where r.account_id=$1 and r.vault_id=$2
        order by (a.status='active') desc, r.created_at`,
      [account, vaultId],
    )
  ).rows;
  return rows.map((row) => ({
    dossierId: row.dossier_id,
    label: `${row.dossier_title} · ${row.asset_name}`,
    assetId: row.asset_id,
    versionId: row.version_id ?? '',
  }));
}

export async function listVaultAssets(
  client: pg.PoolClient,
  input: { account: string; type?: VaultType; status?: 'active' | 'deleted' },
): Promise<VaultSummary[]> {
  const params: unknown[] = [input.account, input.status ?? 'active'];
  let sql = `select ${selectRow} from vault_asset where account_id=$1 and status=$2`;
  if (input.type) {
    params.push(input.type);
    sql += ` and type=$3`;
  }
  sql += ' order by updated_at desc limit 500';
  const rows = (await client.query<VaultRow>(sql, params)).rows;
  return rows.map(summaryOf);
}

export async function getVaultAsset(
  client: pg.PoolClient,
  input: { account: string; id: string },
): Promise<VaultAsset> {
  const row = (await client.query<VaultRow>(`select ${selectRow} from vault_asset where account_id=$1 and id=$2`, [input.account, input.id])).rows[0];
  if (!row) throw new ApiFailure('ASSET_NOT_FOUND', 404, '找不到这份公共资产。');
  return {
    ...summaryOf(row),
    prompt: row.prompt,
    content: row.payload,
    files: filesOf(row),
    refs: await refsOf(client, input.account, row.id),
  };
}

export async function lockVaultRow(client: pg.PoolClient, account: string, id: string): Promise<VaultRow> {
  const row = (await client.query<VaultRow>(`select ${selectRow} from vault_asset where account_id=$1 and id=$2 for update`, [account, id])).rows[0];
  if (!row) throw new ApiFailure('ASSET_NOT_FOUND', 404, '找不到这份公共资产。');
  return row;
}

const rejectDeferred = (content: VaultContent): void => {
  if (content.type === 'motion' && content.motion.engine === 'posecode')
    throw new ApiFailure('COMPILE_INVALID', 422, 'Posecode DSL 暂未启用，本批请用 Mesh2Motion 或 Kalidokit。');
  if (content.type === 'model3d') throw new ApiFailure('INVALID_INPUT', 400, '模型请走 Poly Haven 导入或视频拆解。');
  if (content.type === 'performance') throw new ApiFailure('INVALID_INPUT', 400, '表演分帧请走视频拆解。');
};

/**
 * Kimodo 的 GLB、路径、帧数只能由服务端合成产生：
 * entryPath 必须命中本次 manifest，分段/过渡必须能重算出同一帧数。
 */
export function assertKimodoContent(content: VaultContent, files: { path: string }[] = []): void {
  if (content.type !== 'motion' || content.motion.engine !== 'kimodo') return;
  const motion = content.motion;
  if (!files.some((file) => file.path === motion.entryPath))
    throw new ApiFailure('INVALID_INPUT', 422, 'Kimodo 动作必须带本资产 manifest 内的 GLB 文件，不能从通用创建入口直接新建。');
  let plan;
  try {
    plan = validateKimodoPlan(motion.segments, motion.transitionFrames);
  } catch (error) {
    if (error instanceof ApiFailure) throw new ApiFailure('INVALID_INPUT', 422, error.message);
    throw error;
  }
  if (plan.frames !== motion.frames)
    throw new ApiFailure('INVALID_INPUT', 422, `Kimodo 帧数不符：按分段应为 ${plan.frames} 帧。`);
  if (plan.transitionFrames !== motion.transitionFrames)
    throw new ApiFailure('INVALID_INPUT', 422, `Kimodo 过渡帧不符：应为 ${plan.transitionFrames}。`);
}

export async function createVaultAsset(
  client: pg.PoolClient,
  input: {
    account: string;
    data: VaultCreate;
    id?: string;
    source?: VaultRow['source'];
    sourceKey?: string | null;
    files?: { path: string; mime: string; bytes: number }[];
    thumbPath?: string | null;
  },
): Promise<VaultAsset> {
  const source = input.source ?? 'user';
  assertKimodoContent(input.data.content, input.files ?? []);
  if (source === 'user') rejectDeferred(input.data.content);
  const id = input.id ?? randomUUID();
  const params = [
    input.account,
    id,
    input.data.content.type,
    input.data.name,
    input.data.tags,
    input.data.prompt,
    JSON.stringify(input.data.content),
    source,
    input.sourceKey ?? null,
    JSON.stringify(input.files ?? []),
    input.thumbPath ?? null,
  ];
  const conflict = input.sourceKey ? 'on conflict (account_id, source_key) where source_key is not null do nothing' : '';
  const inserted = (
    await client.query<VaultRow>(
      `insert into vault_asset(account_id,id,type,name,tags,prompt,payload,source,source_key,files,thumb_path)
       values($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10::jsonb,$11)
       ${conflict}
       returning ${selectRow}`,
      params,
    )
  ).rows[0];
  if (!inserted) {
    const existing = (
      await client.query<VaultRow>('select ' + selectRow + ' from vault_asset where account_id=$1 and source_key=$2', [
        input.account,
        input.sourceKey,
      ])
    ).rows[0];
    if (!existing) throw new ApiFailure('ASSET_NOT_FOUND', 404, '找不到这份公共资产。');
    if (existing.status === 'deleted')
      throw new ApiFailure('ASSET_DELETED', 409, '这份公共资产已回收，请先恢复再导入。');
    return getVaultAsset(client, { account: input.account, id: existing.id });
  }
  return getVaultAsset(client, { account: input.account, id: inserted.id });
}

export async function updateVaultAsset(
  client: pg.PoolClient,
  input: { account: string; id: string; patch: VaultPatch },
): Promise<VaultAsset> {
  const sets: string[] = [];
  const params: unknown[] = [input.account, input.id];
  if (input.patch.name !== undefined) {
    params.push(input.patch.name);
    sets.push(`name=$${params.length}`);
  }
  if (input.patch.tags !== undefined) {
    params.push(input.patch.tags);
    sets.push(`tags=$${params.length}`);
  }
  if (input.patch.prompt !== undefined) {
    params.push(input.patch.prompt);
    sets.push(`prompt=$${params.length}`);
  }
  await lockVaultRow(client, input.account, input.id);
  await client.query(`update vault_asset set ${sets.join(',')}, updated_at=now() where account_id=$1 and id=$2`, params);
  return getVaultAsset(client, input);
}

export async function deleteVaultAsset(
  client: pg.PoolClient,
  input: { account: string; id: string },
): Promise<{ refs: VaultRef[] } | null> {
  const row = await lockVaultRow(client, input.account, input.id);
  if (row.status === 'deleted') return null;
  const refs = (
    await client.query<{ dossier_id: string; dossier_title: string; asset_id: string; asset_name: string; version_id: string | null }>(
      `select r.dossier_id, d.title dossier_title, r.local_asset_id asset_id, a.name asset_name,
              coalesce(r.local_version_id, a.current_version_id) version_id
         from vault_ref r
         join dossier d on d.account_id=r.account_id and d.id=r.dossier_id
         join asset a on a.id=r.local_asset_id and a.dossier_id=r.dossier_id
        where r.account_id=$1 and r.vault_id=$2 and a.status='active'
        order by r.created_at`,
      [input.account, input.id],
    )
  ).rows;
  if (refs.length)
    return {
      refs: refs.map((ref) => ({
        dossierId: ref.dossier_id,
        label: `${ref.dossier_title} · ${ref.asset_name}`,
        assetId: ref.asset_id,
        versionId: ref.version_id ?? '',
      })),
    };
  await client.query("update vault_asset set status='deleted', updated_at=now() where account_id=$1 and id=$2", [input.account, input.id]);
  return null;
}

export async function restoreVaultAsset(client: pg.PoolClient, input: { account: string; id: string }): Promise<VaultAsset> {
  await lockVaultRow(client, input.account, input.id);
  await client.query("update vault_asset set status='active', updated_at=now() where account_id=$1 and id=$2", [input.account, input.id]);
  return getVaultAsset(client, input);
}

const ensureWorld = async (client: pg.PoolClient, account: string, dossier: string): Promise<void> => {
  const world = await client.query('select 1 from creative_world where account_id=$1 and dossier_id=$2', [account, dossier]);
  if (world.rowCount) return;
  const dossierRow = (
    await client.query<{ title: string }>('select title from dossier where account_id=$1 and id=$2', [account, dossier])
  ).rows[0];
  if (!dossierRow) throw new ApiFailure('DOSSIER_NOT_FOUND', 404, '找不到这个档案。');
  await client.query(
    'insert into creative_world(account_id,dossier_id,revision,document) values($1,$2,1,$3::jsonb) on conflict (account_id,dossier_id) do nothing',
    [account, dossier, JSON.stringify(emptyDocument(dossierRow.title))],
  );
};

const refBody = (asset: VaultRow): string => {
  const files = (asset.files ?? []).map((file) => `- ${file.path} → ${vaultFileUrl(asset.id, file.path)}`);
  return [
    `公共库 ID：${asset.id}`,
    `公共库引用：${asset.name}`,
    `类型：${asset.type}`,
    `来源：${asset.source}`,
    '',
    'Prompt：',
    asset.prompt || '（无）',
    '',
    '内容：',
    JSON.stringify(asset.payload, null, 2),
    '',
    '同源文件：',
    ...(files.length ? files : ['（无）']),
  ].join('\n');
};

/**
 * 引用到 41：先锁公共资产行，校验 active，再复用/创建档案素材与首版 inline 正文。
 * 重复点击返回同一个本地素材/版本；本地素材被回收则恢复原行。
 */
export async function createVaultRef(
  client: pg.PoolClient,
  input: { account: string; dossier: string; vaultId: string },
): Promise<{ status: 200 | 201; ref: VaultRef }> {
  const dossier = (
    await client.query<{ id: string }>('select id from dossier where id=$1 and account_id=$2', [input.dossier, input.account])
  ).rows[0];
  if (!dossier) throw new ApiFailure('DOSSIER_NOT_FOUND', 404, '找不到这个档案。');
  const vault = await lockVaultRow(client, input.account, input.vaultId);
  if (vault.status !== 'active')
    throw new ApiFailure('ASSET_DELETED', 409, '这份公共资产已回收，请先恢复公共资产再引用。');

  const existing = (
    await client.query<{ local_asset_id: string; local_version_id: string | null; asset_status: string; current_version_id: string | null }>(
      `select r.local_asset_id, r.local_version_id, a.status asset_status, a.current_version_id
         from vault_ref r
         join asset a on a.id=r.local_asset_id and a.dossier_id=r.dossier_id
        where r.account_id=$1 and r.dossier_id=$2 and r.vault_id=$3
        for update of r, a`,
      [input.account, input.dossier, input.vaultId],
    )
  ).rows[0];
  if (existing) {
    if (existing.asset_status !== 'active')
      await client.query("update asset set status='active', updated_at=now() where id=$1 and dossier_id=$2", [
        existing.local_asset_id,
        input.dossier,
      ]);
    const versionId = existing.local_version_id ?? existing.current_version_id ?? '';
    return {
      status: 200,
      ref: {
        dossierId: input.dossier,
        label: `${vault.name} · 公共库引用`,
        assetId: existing.local_asset_id,
        versionId,
      },
    };
  }

  await ensureWorld(client, input.account, input.dossier);
  const localAssetId = await upsertAsset(client, {
    account: input.account,
    dossier: input.dossier,
    legacyRef: `vault_ref:${vault.id}`,
    folder: '公共库',
    name: vault.name,
    kind: 'text',
    source: 'found',
  });
  const local = (
    await client.query<{ current_version_id: string | null; status: string }>('select current_version_id, status from asset where id=$1 and dossier_id=$2 for update', [
      localAssetId,
      input.dossier,
    ])
  ).rows[0]!;
  if (local.status !== 'active')
    await client.query("update asset set status='active', updated_at=now() where id=$1 and dossier_id=$2", [localAssetId, input.dossier]);
  const body = refBody(vault).slice(0, 60_000);
  const n = Number(
    (await client.query<{ n: string }>('select coalesce(max(n),0)+1 n from asset_version where asset_id=$1', [localAssetId])).rows[0]?.n ?? 1,
  );
  const version = (
    await client.query<{ id: string }>(
      `insert into asset_version(asset_id,n,storage,body,mime,view,actor,cost_known)
       values($1,$2,'inline',$3,'text/plain; charset=utf-8','公共库引用','system',false)
       returning id`,
      [localAssetId, n, body],
    )
  ).rows[0]!;
  await client.query('update asset set current_version_id=$2, updated_at=now() where id=$1 and dossier_id=$3', [
    localAssetId,
    version.id,
    input.dossier,
  ]);
  await client.query(
    `insert into vault_ref(account_id,dossier_id,vault_id,local_asset_id,local_version_id)
     values($1,$2,$3,$4,$5)`,
    [input.account, input.dossier, input.vaultId, localAssetId, version.id],
  );
  return {
    status: 201,
    ref: { dossierId: input.dossier, label: `${vault.name} · 公共库引用`, assetId: localAssetId, versionId: version.id },
  };
}

export async function vaultRowsForMirror(client: pg.PoolClient, account: string, id: string): Promise<VaultRow | null> {
  return (await client.query<VaultRow>(`select ${selectRow} from vault_asset where account_id=$1 and id=$2`, [account, id])).rows[0] ?? null;
}

export const contentOfMotion = (motion: Motion): VaultContent => ({ type: 'motion', motion });
