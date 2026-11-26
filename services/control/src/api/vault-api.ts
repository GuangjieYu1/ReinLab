/**
 * 42 · 公共资产库 / Mesh2Motion / 五轨拆解的路由。
 * 所有读写都走 withAccount；写请求复用 context.ts:mutate 的账号、幂等收据和同源校验。
 */

import { Readable } from 'node:stream';
import { join } from 'node:path';
import { z } from 'zod';
import type { Hono } from 'hono';
import type pg from 'pg';
import type { JsonValue, VaultAsset, VaultType } from '@reinlab/contracts';
import { ApiFailure } from './errors';
import { mutate, type ApiEnv } from './context';
import type { Database } from '../db/database';
import type { VisionConfig } from '../creative/breakdown-vlm';
import {
  createVaultAsset,
  createVaultRef,
  deleteVaultAsset,
  getVaultAsset,
  listVaultAssets,
  restoreVaultAsset,
  updateVaultAsset,
  vaultRowsForMirror,
  VaultCreateSchema,
  VaultPatchSchema,
} from '../creative/vault/assets';
import { decodeWildcardPath, mirrorAsset, openAssetFile, vaultFileUrl, vaultRootOf, mirrorRootOf } from '../creative/vault/files';
import { importPolyHaven, searchLocal, searchWeb, type PolyHavenDeps } from '../creative/vault/search';
import { compileMesh2Motion, meshCatalog, meshFile, type Mesh2MotionDeps } from '../creative/vault/mesh2motion';
import { DecomposeBody, createDecomposition, readDecomposition, startDecomposition, type DecomposeDeps } from '../creative/vault/decompose';

const EmptyBody = z.object({}).strict();
const RefBody = z.object({ vaultId: z.string().uuid() }).strict();
const ImportBody = z.object({ slug: z.string().trim().min(1).max(80) }).strict();
const SearchBody = z
  .object({
    query: z.string().trim().min(1).max(200),
    stage: z.enum(['local', 'web']),
    type: z.enum(['model3d', 'motion', 'performance', 'camera', 'character', 'scene']).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  })
  .strict();

const sequenceStep = z
  .object({
    slug: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,80}$/),
    durationSec: z.number().finite().positive().max(60),
    blendSec: z.number().finite().nonnegative().max(60),
    speed: z.number().finite().positive().max(4),
    label: z.string().trim().min(1).max(80),
  })
  .strict();
const CompileBody = z
  .object({
    assetId: z.string().uuid(),
    input: z.union([
      z.object({ engine: z.literal('mesh2motion'), rig: z.enum(['human', 'dragon']), steps: z.array(sequenceStep).min(1).max(32) }).strict(),
      z.object({ engine: z.literal('posecode'), dsl: z.string().trim().min(1).max(20_000) }).strict(),
    ]),
  })
  .strict();

const VAULT_TYPES: VaultType[] = ['model3d', 'motion', 'performance', 'camera', 'character', 'scene'];

export type VaultApiOptions = {
  root?: string;
  mirrorRoot?: string;
  vision?: VisionConfig | null;
  polyhaven?: PolyHavenDeps;
  mesh2motion?: Omit<Mesh2MotionDeps, 'cacheRoot'> & { cacheRoot?: string };
  /** 仅真实服务入口启动时跑一次重启恢复，避免单元测试 createApp 干扰连接池计数。 */
  recoverOnStart?: boolean;
};

export function registerVaultApi(app: Hono<ApiEnv>, database: Database, options: VaultApiOptions = {}) {
  const root = vaultRootOf(options.root);
  const mirrorRoot = mirrorRootOf(options.mirrorRoot);
  const meshDeps: Mesh2MotionDeps = {
    ...options.mesh2motion,
    cacheRoot: options.mesh2motion?.cacheRoot ?? join(mirrorRoot, 'mesh2motion'),
  };
  const decomposeDeps: DecomposeDeps = {
    root,
    mirrorRoot,
    vision: options.vision ?? null,
    mesh2motion: meshDeps,
  };

  const mirrorById = async (client: pg.PoolClient, account: string, id: string): Promise<void> => {
    const row = await vaultRowsForMirror(client, account, id);
    if (!row) return;
    const files = (row.files ?? []).map((file) => ({ ...file, url: vaultFileUrl(row.id, file.path) }));
    await mirrorAsset({
      mirrorRoot,
      root,
      account,
      id: row.id,
      type: row.type,
      name: row.name,
      files,
      meta: {
        id: row.id,
        type: row.type,
        name: row.name,
        tags: row.tags,
        prompt: row.prompt,
        content: row.payload,
        source: row.source,
        sourceKey: row.source_key,
        status: row.status,
        updatedAt: row.updated_at,
      },
    });
  };

  app.get('/v1/creative/vault/assets', (c) => {
    const rawType = c.req.query('type');
    if (rawType && !VAULT_TYPES.includes(rawType as VaultType))
      throw new ApiFailure('INVALID_INPUT', 400, '资产类型不合法。');
    const rawStatus = c.req.query('status');
    if (rawStatus && rawStatus !== 'active' && rawStatus !== 'deleted')
      throw new ApiFailure('INVALID_INPUT', 400, '状态只能是 active 或 deleted。');
    return database.withAccount(c.get('accountId'), async (client) => {
      const assets = await listVaultAssets(client, {
        account: c.get('accountId'),
        ...(rawType ? { type: rawType as VaultType } : {}),
        status: (rawStatus as 'active' | 'deleted' | undefined) ?? 'active',
      });
      return c.json({ assets });
    });
  });

  app.get('/v1/creative/vault/assets/:id', (c) =>
    database.withAccount(c.get('accountId'), async (client) => {
      const asset = await getVaultAsset(client, { account: c.get('accountId'), id: c.req.param('id') });
      return c.json(asset);
    }),
  );

  app.post('/v1/creative/vault/assets', async (c) =>
    mutate(c, database, VaultCreateSchema, async (client, input) => {
      const asset = await createVaultAsset(client, { account: c.get('accountId'), data: input });
      await mirrorById(client, c.get('accountId'), asset.id);
      return { status: 201, body: asset as unknown as JsonValue };
    }),
  );

  app.patch('/v1/creative/vault/assets/:id', async (c) =>
    mutate(c, database, VaultPatchSchema, async (client, input) => {
      const asset = await updateVaultAsset(client, { account: c.get('accountId'), id: c.req.param('id'), patch: input });
      await mirrorById(client, c.get('accountId'), asset.id);
      return { status: 200, body: asset as unknown as JsonValue };
    }),
  );

  app.delete('/v1/creative/vault/assets/:id', async (c) =>
    mutate(c, database, EmptyBody, async (client) => {
      const blocked = await deleteVaultAsset(client, { account: c.get('accountId'), id: c.req.param('id') });
      if (blocked)
        throw new ApiFailure('ASSET_IN_USE', 409, '这份公共资产还在被档案引用，先回收引用素材再删。', {
          details: { refs: blocked.refs },
        });
      return { status: 200, body: { ok: true } };
    }),
  );

  app.post('/v1/creative/vault/assets/:id/restore', async (c) =>
    mutate(c, database, EmptyBody, async (client) => {
      const asset = await restoreVaultAsset(client, { account: c.get('accountId'), id: c.req.param('id') });
      await mirrorById(client, c.get('accountId'), asset.id);
      return { status: 200, body: asset as unknown as JsonValue };
    }),
  );

  app.get('/v1/creative/vault/files/:id/*', (c) =>
    database.withAccount(c.get('accountId'), async (client) => {
      const id = c.req.param('id');
      if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ApiFailure('FILE_NOT_FOUND', 404, '文件不存在。');
      const prefix = `/v1/creative/vault/files/${id}/`;
      const pathname = new URL(c.req.url).pathname;
      const raw = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : '';
      const path = decodeWildcardPath(raw);
      const row = await vaultRowsForMirror(client, c.get('accountId'), id);
      if (!row) throw new ApiFailure('FILE_NOT_FOUND', 404, '文件不存在。');
      const file = await openAssetFile(root, c.get('accountId'), id, row.files ?? [], path);
      return c.body(Readable.toWeb(file.stream) as ReadableStream, 200, {
        'content-type': file.mime,
        'content-length': String(file.bytes),
        'cache-control': 'private, max-age=31536000, immutable',
      });
    }),
  );

  app.post('/v1/creative/worlds/:dossierId/vault-refs', async (c) =>
    mutate(c, database, RefBody, async (client, input) => {
      const result = await createVaultRef(client, {
        account: c.get('accountId'),
        dossier: c.req.param('dossierId'),
        vaultId: input.vaultId,
      });
      return { status: result.status, body: result.ref as unknown as JsonValue };
    }),
  );

  app.post('/v1/creative/vault/search', async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      throw new ApiFailure('INVALID_INPUT', 400, '请求不是有效的 JSON。');
    }
    const parsed = SearchBody.safeParse(raw);
    if (!parsed.success) throw new ApiFailure('INVALID_INPUT', 400, '检索字段不符合要求。');
    const input = parsed.data;
    const limit = input.limit ?? 12;
    try {
      if (input.stage === 'local') {
        const result = await database.withAccount(c.get('accountId'), (client) =>
          searchLocal(client, {
            account: c.get('accountId'),
            query: input.query,
            ...(input.type ? { type: input.type } : {}),
            limit,
          }),
        );
        return c.json({ ...result, web: [], cost: { value: 0, known: true } });
      }
      const web = await searchWeb(
        { query: input.query, ...(input.type ? { type: input.type } : {}), limit },
        options.polyhaven ?? {},
      );
      return c.json({ local: [], web, cost: { value: 0, known: true } });
    } catch (error) {
      if (error instanceof ApiFailure) throw error;
      throw new ApiFailure('UPSTREAM_FAILED', 502, String((error as Error)?.message ?? error).slice(0, 160));
    }
  });

  app.post('/v1/creative/vault/import-web', async (c) =>
    mutate(c, database, ImportBody, async (client, input) => {
      const result = await importPolyHaven(client, {
        account: c.get('accountId'),
        slug: input.slug,
        root,
        mirrorRoot,
        ...(options.polyhaven ? { deps: options.polyhaven } : {}),
      });
      return { status: result.created ? 201 : 200, body: result.asset as unknown as JsonValue };
    }),
  );

  app.get('/v1/creative/mesh2motion/catalog', async (c) => c.json(await meshCatalog(meshDeps)));

  app.get('/v1/creative/mesh2motion/files/*', async (c) => {
    const prefix = '/v1/creative/mesh2motion/files/';
    const pathname = new URL(c.req.url).pathname;
    const raw = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : '';
    const path = decodeWildcardPath(raw);
    const file = await meshFile(meshDeps, path);
    return c.body(new Uint8Array(file.bytes), 200, {
      'content-type': 'model/gltf-binary',
      'content-length': String(file.bytes.byteLength),
      'cache-control': 'private, max-age=31536000, immutable',
    });
  });

  app.post('/v1/creative/mesh2motion/compile', async (c) =>
    mutate(c, database, CompileBody, async (client, input) => {
      if (input.input.engine === 'posecode')
        throw new ApiFailure('COMPILE_INVALID', 422, 'Posecode DSL 暂未启用，本批请用 Mesh2Motion 或 Kalidokit。');
      const row = (
        await client.query<{ type: string; status: string; payload: unknown }>(
          'select type,status,payload from vault_asset where account_id=$1 and id=$2 for update',
          [c.get('accountId'), input.assetId],
        )
      ).rows[0];
      if (!row) throw new ApiFailure('ASSET_NOT_FOUND', 404, '找不到这份公共资产。');
      if (row.status !== 'active') throw new ApiFailure('ASSET_DELETED', 409, '这份公共资产已回收，请先恢复再编译。');
      if (row.type !== 'motion') throw new ApiFailure('COMPILE_INVALID', 422, '只有动作资产能编译编排。');
      const sequence = await compileMesh2Motion(meshDeps, input.input);
      await client.query(
        "update vault_asset set payload=$3::jsonb, updated_at=now() where account_id=$1 and id=$2",
        [c.get('accountId'), input.assetId, JSON.stringify({ type: 'motion', motion: sequence })],
      );
      const asset = await getVaultAsset(client, { account: c.get('accountId'), id: input.assetId });
      await mirrorById(client, c.get('accountId'), asset.id);
      return { status: 200, body: asset as unknown as JsonValue };
    }),
  );

  // 启动恢复：上一个进程遗留的 running 标失败，queued 接着跑（失败不重发计费）。
  if (options.recoverOnStart) {
    void (async () => {
      try {
        const rows = await database.withSystem(async (client) => {
          const result = await client.query<{ account_id: string; id: string }>('select account_id, id from reinlab_vault_recover()');
          return result.rows;
        });
        for (const row of rows) startDecomposition(database, decomposeDeps, row.account_id, row.id);
      } catch (error) {
        console.error(
          JSON.stringify({
            code: 'VAULT_RECOVER_FAILED',
            message: String((error as Error)?.message ?? error).slice(0, 160),
          }),
        );
      }
    })();
  }

  // 精确路径的 16 MiB bodyLimit 在 app.ts 的 smallBody 之前；这里只做业务。
  app.post('/v1/creative/vault/decompositions', async (c) => {
    const response = await mutate(c, database, DecomposeBody, async (client, input) => {
      const created = await createDecomposition(client, decomposeDeps, c.get('accountId'), input);
      return { status: 202, body: { id: created.id } };
    });
    const body = (await response.clone().json().catch(() => null)) as { id?: string } | null;
    if (body?.id) startDecomposition(database, decomposeDeps, c.get('accountId'), body.id);
    return response;
  });

  app.get('/v1/creative/vault/decompositions/:id', async (c) => {
    const job = await readDecomposition(database, decomposeDeps, c.get('accountId'), c.req.param('id'));
    return c.json(job);
  });
}

/** 供类型检查确认路由返回的形状没漂。 */
export type VaultApiAsset = VaultAsset;
