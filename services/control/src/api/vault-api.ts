/**
 * 42 · 公共资产库 / Mesh2Motion / 五轨拆解的路由。
 * 所有读写都走 withAccount；写请求复用 context.ts:mutate 的账号、幂等收据和同源校验。
 */

import { createReadStream } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import sharp from 'sharp';
import type { Hono } from 'hono';
import type pg from 'pg';
import type { Cost, JsonValue, KimodoMotion, Segment, Skeleton, VaultAsset, VaultContent, VaultSource, VaultType } from '@reinlab/contracts';
import { ApiFailure } from './errors';
import { mutate, type ApiEnv } from './context';
import type { Database } from '../db/database';
import type { VisionConfig } from '../creative/breakdown-vlm';
import { currentPeriod } from '../budget';
import { downloadVideo, folderOf, LoginRequiredError } from '../creative/download';
import type { DownloadDeps, DownloadResult } from '../creative/download';
import {
  assertKimodoContent,
  createVaultAsset,
  createVaultRef,
  deleteVaultAsset,
  getVaultAsset,
  listVaultAssets,
  lockVaultRow,
  restoreVaultAsset,
  updateVaultAsset,
  vaultRowsForMirror,
  VaultCreateSchema,
  VaultPatchSchema,
} from '../creative/vault/assets';
import {
  assetDirOf,
  decodeWildcardPath,
  mirrorAsset,
  openAssetFile,
  removeAssetFiles,
  safeRelativePath,
  vaultFileUrl,
  vaultRootOf,
  mirrorRootOf,
  writeAssetFiles,
  writeVersionedAssetFiles,
} from '../creative/vault/files';
import { importPolyHaven, searchLocal, searchWeb, type PolyHavenDeps } from '../creative/vault/search';
import { compileMesh2Motion, meshCatalog, meshFile, type Mesh2MotionDeps } from '../creative/vault/mesh2motion';
import { DecomposeBody, createDecomposition, readDecomposition, startDecomposition, type CvRunner, type DecomposeDeps } from '../creative/vault/decompose';
import {
  KIMODO_SKELETONS,
  kimodoMotionOf,
  kimodoUnavailableMessage,
  randomSeed,
  sharedKimodoRunner,
  validateKimodoPlan,
  type KimodoRunner,
} from '../creative/vault/kimodo';
import { openDownloadedSource, safeSourceName } from '../creative/vault/source-file';
import { imagePriceOf } from '../creative/image/ark';
import type { ImageProvider } from '../creative/image/provider';

const EmptyBody = z.object({}).strict();
const TurnaroundBody = z.object({ maxCostCny: z.number().finite().nonnegative() }).strict();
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

const FetchSourceBody = z
  .object({
    url: z
      .string()
      .trim()
      .min(1)
      .max(2048)
      .refine((v) => {
        try {
          const u = new URL(v);
          return u.protocol === 'http:' || u.protocol === 'https:';
        } catch {
          return false;
        }
      }, '视频链接只支持 http/https。'),
    from: z.string().trim().max(32).optional(),
    to: z.string().trim().max(32).optional(),
    note: z.string().trim().max(200).optional(),
  })
  .strict();

const KimodoSegmentBody = z
  .object({
    promptEn: z.string().max(4000),
    labelZh: z.string().max(80),
    durationSec: z.number().finite(),
  })
  .strict();
const KimodoSegmentsBody = z.array(KimodoSegmentBody);
const KimodoSynthesizeBody = z
  .object({
    name: z.string().trim().min(1).max(80),
    segments: KimodoSegmentsBody,
    skeleton: z.enum(['soma', 'g1']).optional(),
    seed: z.number().optional(),
    transitionFrames: z.number().optional(),
  })
  .strict();
const KimodoResynthesizeBody = z
  .object({
    segments: KimodoSegmentsBody.optional(),
    skeleton: z.enum(['soma', 'g1']).optional(),
    seed: z.number().optional(),
    transitionFrames: z.number().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: '没有要改的字段。' });

const VAULT_TYPES: VaultType[] = ['model3d', 'motion', 'performance', 'camera', 'character', 'scene'];

const LOGIN_URL_BY_SITE: Record<string, string> = {
  bilibili: 'https://www.bilibili.com',
  youtube: 'https://www.youtube.com',
  douyin: 'https://www.douyin.com',
  xiaohongshu: 'https://www.xiaohongshu.com',
  kuaishou: 'https://www.kuaishou.com',
};

const sourceVideoUrl = (name: string) => `/v1/creative/vault/sources/${encodeURIComponent(name)}/video`;

type SourceMetaFile = {
  url?: string;
  site?: string;
  videoId?: string | null;
  title?: string;
  durationSec?: number | null;
  from?: string | number | null;
  to?: string | number | null;
  fetchedAt?: string | null;
};

const toStrOrNull = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : String(v));

async function readSourceMeta(folder: string, mp4Name: string): Promise<VaultSource> {
  const base = mp4Name.replace(/\.mp4$/i, '');
  let meta: SourceMetaFile = {};
  try {
    meta = JSON.parse(await readFile(join(folder, `${base}.json`), 'utf8')) as SourceMetaFile;
  } catch {
    // 没写 json 就用文件名兜底
  }
  return {
    name: mp4Name,
    title: typeof meta.title === 'string' && meta.title.trim() ? meta.title.trim() : base,
    site: typeof meta.site === 'string' && meta.site.trim() ? meta.site.trim() : 'local',
    videoId: toStrOrNull(meta.videoId),
    url: typeof meta.url === 'string' ? meta.url : '',
    videoUrl: sourceVideoUrl(mp4Name),
    durationSec: typeof meta.durationSec === 'number' && Number.isFinite(meta.durationSec) ? meta.durationSec : null,
    from: toStrOrNull(meta.from),
    to: toStrOrNull(meta.to),
    fetchedAt: toStrOrNull(meta.fetchedAt),
  };
}

function parseByteRange(header: string, size: number): { start: number; end: number } | null {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!m || (!m[1] && !m[2]) || size <= 0) return null;
  let start: number;
  let end: number;
  if (!m[1]) {
    const suffix = Number(m[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) return null;
  }
  return { start, end };
}

const kimodoPromptOf = (segments: Segment[]): string =>
  segments.map((segment) => `${segment.labelZh}：${segment.promptEn}`).join('\n').slice(0, 20_000);

const nextMotionRevision = (files: { path: string }[]): string => {
  let max = 0;
  for (const file of files) {
    const hit = /^v(\d+)\/animation\.glb$/.exec(file.path);
    if (hit) max = Math.max(max, Number(hit[1]));
  }
  return `v${max + 1}`;
};

const kimodoFailure = (error: unknown): ApiFailure => {
  if (error instanceof ApiFailure) return error;
  return new ApiFailure('KIMODO_FAILED', 502, `Kimodo 合成失败：${String((error as Error)?.message ?? error).slice(0, 200)}`);
};

export type VaultApiOptions = {
  root?: string;
  mirrorRoot?: string;
  vision?: VisionConfig | null;
  polyhaven?: PolyHavenDeps;
  mesh2motion?: Omit<Mesh2MotionDeps, 'cacheRoot'> & { cacheRoot?: string };
  download?: DownloadDeps;
  downloadFn?: typeof downloadVideo;
  /** 三视图出图通道；没配或没 key 时路由明确返回 503。 */
  imageProvider?: ImageProvider | null;
  /** 本批 V2 本地 CV：测试可注入 mock；生产缺省按 VAULT_CV_PYTHON 解析。 */
  cvRunner?: CvRunner;
  cvPython?: string;
  /** 47：API 与拆解共用的本机 Kimodo runner；Vitest 注入假 runner，不启动 5GB 模型。 */
  kimodoRunner?: KimodoRunner;
  /** 服务退出钩子；缺省关闭 runner。测试可注入观察清理。 */
  kimodoShutdown?: () => Promise<void>;
  /** 仅真实服务入口启动时跑一次重启恢复，避免单元测试 createApp 干扰连接池计数。 */
  recoverOnStart?: boolean;
};

export function registerVaultApi(app: Hono<ApiEnv>, database: Database, options: VaultApiOptions = {}) {
  const root = vaultRootOf(options.root);
  const mirrorRoot = mirrorRootOf(options.mirrorRoot);
  const meshDeps: Mesh2MotionDeps = {
    ...options.mesh2motion,
    ...(options.mesh2motion?.cacheRoot
      ? {}
      : { vaultCacheRoot: join(mirrorRoot, 'mesh2motion') }),
  };
  const downloadDeps: DownloadDeps = options.download ?? {};
  const downloadFolder = folderOf(downloadDeps);
  const kimodoRunner = options.kimodoRunner ?? sharedKimodoRunner();
  const decomposeDeps: DecomposeDeps = {
    root,
    mirrorRoot,
    vision: options.vision ?? null,
    mesh2motion: meshDeps,
    downloadDir: downloadFolder,
    ...(options.cvRunner ? { cvRunner: options.cvRunner } : {}),
    ...(options.cvPython ? { cvPython: options.cvPython } : {}),
    kimodoRunner,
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

  // ── 47：本机 Kimodo 状态、直接文生动作与重算 ──
  app.get('/v1/creative/vault/kimodo/status', async (c) => c.json(await kimodoRunner.status()));

  app.post('/v1/creative/vault/motion/synthesize', async (c) =>
    mutate(c, database, KimodoSynthesizeBody, async (client, input) => {
      const account = c.get('accountId');
      const skeleton: Skeleton = input.skeleton ?? 'soma';
      const plan = validateKimodoPlan(input.segments, input.transitionFrames);
      const status = await kimodoRunner.status();
      if (!status.availableSkeletons.includes(skeleton))
        throw new ApiFailure('KIMODO_UNAVAILABLE', 503, kimodoUnavailableMessage(skeleton, status.reasons[skeleton]));
      if (input.seed !== undefined && (!Number.isSafeInteger(input.seed) || input.seed < 0))
        throw new ApiFailure('INVALID_INPUT', 422, 'seed 必须是非负安全整数。');
      const seed = input.seed ?? randomSeed();
      const assetId = randomUUID();
      const tempDir = join(root, account, '_kimodo', randomUUID());
      let clip;
      try {
        clip = await kimodoRunner.synthesize({
          skeleton,
          segments: plan.segments,
          transitionFrames: plan.transitionFrames,
          steps: 10,
          seed,
          outputDir: tempDir,
        });
      } catch (error) {
        throw kimodoFailure(error);
      } finally {
        await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
      if (clip.frames !== plan.frames || clip.joints !== KIMODO_SKELETONS[skeleton].parents.length)
        throw new ApiFailure(
          'KIMODO_FAILED',
          502,
          `Kimodo 合成失败：输出 ${clip.frames} 帧 / ${clip.joints} 关节与计划 ${plan.frames} 帧 / ${KIMODO_SKELETONS[skeleton].parents.length} 关节不符。`,
        );
      const relative = 'v1/animation.glb';
      const motion: KimodoMotion = kimodoMotionOf(plan, skeleton, seed, relative);
      const manifest = await writeAssetFiles(root, account, assetId, [
        { path: relative, bytes: clip.bytes, mime: 'model/gltf-binary' },
      ]);
      try {
        const asset = await createVaultAsset(client, {
          account,
          id: assetId,
          files: manifest.map((file) => ({ path: file.path, mime: file.mime, bytes: file.bytes })),
          data: {
            name: input.name,
            tags: ['motion', 'kimodo'].slice(0, 16),
            prompt: kimodoPromptOf(plan.segments),
            content: { type: 'motion', motion },
          },
        });
        await mirrorById(client, account, asset.id);
        return { status: 201, body: asset as unknown as JsonValue };
      } catch (error) {
        await removeAssetFiles(root, account, assetId);
        throw error;
      }
    }),
  );

  app.post('/v1/creative/vault/assets/:id/resynthesize', async (c) =>
    mutate(c, database, KimodoResynthesizeBody, async (client, input) => {
      const account = c.get('accountId');
      const id = c.req.param('id');
      if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ApiFailure('ASSET_NOT_FOUND', 404, '找不到这份公共资产。');
      // 同一资产重算串行；抢不到锁说明另一个请求正在跑，明确 409 而不是排队后覆盖。
      const lock = await client.query<{ locked: boolean }>(
        'select pg_try_advisory_xact_lock(hashtextextended($1,0)) locked',
        [`vault-resynthesize:${account}:${id}`],
      );
      if (!lock.rows[0]?.locked)
        throw new ApiFailure('RESYNTHESIZE_CONFLICT', 409, '这个动作正在重新合成，请等上一次完成后再试。');
      const row = await lockVaultRow(client, account, id);
      if (row.status !== 'active') throw new ApiFailure('ASSET_DELETED', 409, '这份公共资产已回收，请先恢复再重算。');
      const old = row.payload;
      if (row.type !== 'motion' || old.type !== 'motion' || old.motion.engine !== 'kimodo')
        throw new ApiFailure('INVALID_INPUT', 422, '只有本机 Kimodo 动作资产能重新合成。');
      const oldMotion = old.motion;
      const requestedTransition =
        input.transitionFrames !== undefined
          ? input.transitionFrames
          : input.segments !== undefined
            ? undefined
            : oldMotion.transitionFrames;
      const plan = validateKimodoPlan(input.segments ?? oldMotion.segments, requestedTransition);
      const skeleton: Skeleton = input.skeleton ?? oldMotion.skeleton;
      if (input.seed !== undefined && (!Number.isSafeInteger(input.seed) || input.seed < 0))
        throw new ApiFailure('INVALID_INPUT', 422, 'seed 必须是非负安全整数。');
      const seed = input.seed ?? oldMotion.seed;
      const status = await kimodoRunner.status();
      if (!status.availableSkeletons.includes(skeleton))
        throw new ApiFailure('KIMODO_UNAVAILABLE', 503, kimodoUnavailableMessage(skeleton, status.reasons[skeleton]));
      const revision = nextMotionRevision(row.files ?? []);
      const relative = `${revision}/animation.glb`;
      const tempDir = join(root, account, '_kimodo', randomUUID());
      let clip;
      try {
        clip = await kimodoRunner.synthesize({
          skeleton,
          segments: plan.segments,
          transitionFrames: plan.transitionFrames,
          steps: 10,
          seed,
          outputDir: tempDir,
        });
      } catch (error) {
        throw kimodoFailure(error);
      } finally {
        await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
      if (clip.frames !== plan.frames || clip.joints !== KIMODO_SKELETONS[skeleton].parents.length)
        throw new ApiFailure(
          'KIMODO_FAILED',
          502,
          `Kimodo 合成失败：输出 ${clip.frames} 帧 / ${clip.joints} 关节与计划 ${plan.frames} 帧 / ${KIMODO_SKELETONS[skeleton].parents.length} 关节不符。`,
        );
      const manifest = await writeVersionedAssetFiles(root, account, id, [
        { path: relative, bytes: clip.bytes, mime: 'model/gltf-binary' },
      ]);
      const motion: KimodoMotion = kimodoMotionOf(plan, skeleton, seed, relative);
      const content: VaultContent = {
        type: 'motion',
        motion,
        ...(old.subject !== undefined ? { subject: old.subject } : {}),
        ...(old.framingNote !== undefined ? { framingNote: old.framingNote } : {}),
      };
      assertKimodoContent(content, manifest);
      try {
        await client.query(
          'update vault_asset set payload=$3::jsonb, files=$4::jsonb, prompt=$5, updated_at=now() where account_id=$1 and id=$2',
          [
            account,
            id,
            JSON.stringify(content),
            JSON.stringify(manifest.map((file) => ({ path: file.path, mime: file.mime, bytes: file.bytes }))),
            kimodoPromptOf(plan.segments),
          ],
        );
      } catch (error) {
        await rm(join(assetDirOf(root, account, id), revision), { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
      const asset = await getVaultAsset(client, { account, id });
      await mirrorById(client, account, id);
      return { status: 200, body: asset as unknown as JsonValue };
    }),
  );

  app.post('/v1/creative/vault/assets/:id/turnaround', async (c) =>
    mutate(c, database, TurnaroundBody, async (client, input) => {
      const account = c.get('accountId');
      const row = await lockVaultRow(client, account, c.req.param('id'));
      if (row.type !== 'character' || row.payload.type !== 'character')
        throw new ApiFailure('INVALID_INPUT', 400, '只有人物资产能生成三视图。');
      if (row.status !== 'active') throw new ApiFailure('ASSET_DELETED', 409, '这份公共资产已回收，请先恢复再生成三视图。');

      const files = row.files ?? [];
      const byPath = new Map(files.map((file) => [file.path, file]));
      const refs = row.payload.refs ?? [];
      const candidates = [
        ...refs.map((ref) => ref.path),
        ...refs.map((ref) => ref.rawPath).filter((path): path is string => Boolean(path)),
        ...(row.thumb_path ? [row.thumb_path] : []),
      ];
      let reference: { path: string; mime: string; bytes: Buffer } | null = null;
      for (const candidate of candidates) {
        const path = safeRelativePath(candidate);
        if (!path) continue;
        const file = byPath.get(path);
        if (!file) continue;
        try {
          const bytes = await readFile(join(assetDirOf(root, account, row.id), ...path.split('/')));
          reference = { path, mime: file.mime || 'image/png', bytes };
          break;
        } catch {
          // 清单里有但磁盘上缺失：继续找下一张可读参考图。
        }
      }
      if (!reference) throw new ApiFailure('INVALID_INPUT', 400, '这份人物资产还没有可用的参考图，先补一张立绘或裁剪图。');

      const provider = options.imageProvider;
      if (!provider?.available()) throw new ApiFailure('IMAGE_UNAVAILABLE', 503, '出图的平台还没配好（缺 ARK_API_KEY），生成不了三视图。');

      // 按一张 2048×1152 输出 + 一张参考图算峰值价；只在账号预算锁内校验，不越过额度。
      const quote = imagePriceOf({ width: 2048, height: 1152, references: 1 });
      await client.query("select pg_advisory_xact_lock(hashtextextended($1,0))", ['ledger:' + account]);
      const cap = (await client.query<{ cap: string }>('select monthly_budget_cny::text cap from account where id=$1', [account])).rows[0];
      if (!cap) throw new ApiFailure('ACCOUNT_NOT_READY', 404, '账户尚未完成初始化。');
      const period = currentPeriod();
      const occupied = (
        await client.query<{ amount: string }>(
          'select coalesce(sum(greatest(amount_cny,spent_cny)),0)::text amount from budget_allocation where parent_id is null and period=$1',
          [period],
        )
      ).rows[0].amount;
      const reserved = (
        await client.query<{ amount: string }>(
          'select coalesce(sum(reserved_cny),0)::text amount from vault_decomposition where account_id=$1 and reserved_cny>0',
          [account],
        )
      ).rows[0].amount;
      const available = Math.max(0, Number(cap.cap) - Number(occupied) - Number(reserved));
      if (input.maxCostCny < quote.value || quote.value > available)
        throw new ApiFailure('BUDGET_EXCEEDED', 409, '三视图的最高费用超过你设定的上限或账户剩余额度。', {
          details: {
            estimatedCny: quote.value,
            maxCostCny: input.maxCostCny,
            availableCny: Number(available.toFixed(6)),
          },
        });

      const prompt = [
        '角色三视图设定图：同一个角色的正面、左侧、背面三个视角。',
        '全身、正交 A-Pose、同一个人、同一套服饰、同一尺度，纯白背景，无文字、无边框、无阴影。',
        `角色：${row.name}`,
        row.prompt ? `设定：${row.prompt.slice(0, 1200)}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      let output: Awaited<ReturnType<ImageProvider['generate']>>;
      try {
        output = await provider.generate({ prompt, size: '2048x1152', reference: { bytes: reference.bytes, mime: reference.mime } });
      } catch (error) {
        throw new ApiFailure('IMAGE_FAILED', 502, `出图失败：${String((error as Error)?.message ?? error).slice(0, 160)}`);
      }
      let png: Buffer;
      try {
        png = await sharp(Buffer.from(output.bytes)).png().toBuffer();
        const metadata = await sharp(png).metadata();
        if (metadata.format !== 'png' || !metadata.width || !metadata.height) throw new Error('not png');
      } catch {
        throw new ApiFailure('IMAGE_FAILED', 502, '出图结果不是有效的图片。');
      }

      const relative = 'refs/turnaround.png';
      const dir = assetDirOf(root, account, row.id);
      await mkdir(join(dir, 'refs'), { recursive: true });
      const temp = join(dir, 'refs', `.turnaround.${process.pid}.${Date.now()}.tmp`);
      await writeFile(temp, png, { mode: 0o600 });
      await rename(temp, join(dir, ...relative.split('/')));

      const nextFiles = files.filter((file) => file.path !== relative).concat({ path: relative, mime: 'image/png', bytes: png.byteLength });
      const payload = { ...row.payload, turnaroundPath: relative };
      await client.query('update vault_asset set files=$3::jsonb, payload=$4::jsonb, updated_at=now() where account_id=$1 and id=$2', [
        account,
        row.id,
        JSON.stringify(nextFiles),
        JSON.stringify(payload),
      ]);
      const asset = await getVaultAsset(client, { account, id: row.id });
      await mirrorById(client, account, row.id);
      const cost: Cost =
        output.cost?.known && typeof output.cost.value === 'number'
          ? { value: output.cost.value, known: true }
          : quote;
      return { status: 200, body: { asset, cost } as unknown as JsonValue };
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

  // ── 42 × §14.8：素材浏览器下载的参考视频（~/ReinLab素材/）接入公共库 ──
  const runDownload: typeof downloadVideo = options.downloadFn ?? downloadVideo;

  app.get('/v1/creative/vault/sources', async (c) => {
    let entries: string[] = [];
    try {
      entries = await readdir(downloadFolder);
    } catch {
      return c.json({ sources: [] as VaultSource[] });
    }
    const items: { mtimeMs: number; source: VaultSource }[] = [];
    for (const entry of entries) {
      if (!safeSourceName(entry)) continue;
      try {
        const full = join(downloadFolder, entry);
        const ls = await lstat(full);
        if (ls.isSymbolicLink() || !ls.isFile()) continue;
        const st = await stat(full);
        items.push({ mtimeMs: st.mtimeMs, source: await readSourceMeta(downloadFolder, entry) });
      } catch {
        // 单个文件异常跳过
      }
    }
    items.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return c.json({ sources: items.map((item) => item.source) });
  });

  app.post('/v1/creative/vault/sources/fetch', async (c) =>
    mutate(c, database, FetchSourceBody, async (_client, input) => {
      let downloaded: DownloadResult;
      try {
        downloaded = await runDownload(downloadDeps, {
          url: input.url,
          ...(input.from !== undefined ? { from: input.from } : {}),
          ...(input.to !== undefined ? { to: input.to } : {}),
          ...(input.note !== undefined ? { note: input.note } : {}),
          skipBreakdown: true,
        });
      } catch (error) {
        if (error instanceof LoginRequiredError) {
          const site = error.site || 'web';
          const loginUrl = LOGIN_URL_BY_SITE[site] ?? input.url;
          throw new ApiFailure('LOGIN_REQUIRED', 401, '需要先在素材浏览器里登录该网站后再拉取。', { details: { site, loginUrl } });
        }
        throw new ApiFailure('UPSTREAM_FAILED', 502, (error as Error)?.message ?? '视频拉取失败。');
      }
      const safe = safeSourceName(downloaded.name);
      if (!safe) throw new ApiFailure('UPSTREAM_FAILED', 502, '下载器返回了异常文件名。');
      const source = await readSourceMeta(downloadFolder, safe);
      return {
        status: 200,
        body: {
          ...source,
          title: downloaded.title || source.title,
          site: downloaded.site || source.site,
          videoId: downloaded.videoId ?? source.videoId,
          url: source.url || input.url,
          durationSec: downloaded.durationSec ?? source.durationSec,
          from: source.from ?? input.from ?? null,
          to: source.to ?? input.to ?? null,
        } as unknown as JsonValue,
      };
    }),
  );

  app.get('/v1/creative/vault/sources/:name/video', async (c) => {
    const raw = c.req.param('name');
    let name: string;
    try {
      name = decodeURIComponent(raw);
    } catch {
      throw new ApiFailure('SOURCE_NOT_FOUND', 404, '找不到这个视频文件。');
    }
    const safe = safeSourceName(name);
    if (!safe) throw new ApiFailure('SOURCE_NOT_FOUND', 404, '找不到这个视频文件。');
    const file = await openDownloadedSource(downloadFolder, safe);
    const baseHeaders = {
      'content-type': 'video/mp4',
      'accept-ranges': 'bytes',
      'cache-control': 'private, max-age=3600',
    };
    const rangeHeader = c.req.header('range');
    if (rangeHeader) {
      const range = parseByteRange(rangeHeader, file.size);
      if (!range) return c.body(null, 416, { ...baseHeaders, 'content-range': `bytes */${file.size}` });
      const stream = createReadStream(file.path, { start: range.start, end: range.end });
      return c.body(Readable.toWeb(stream) as ReadableStream, 206, {
        ...baseHeaders,
        'content-range': `bytes ${range.start}-${range.end}/${file.size}`,
        'content-length': String(range.end - range.start + 1),
      });
    }
    return c.body(Readable.toWeb(createReadStream(file.path)) as ReadableStream, 200, {
      ...baseHeaders,
      'content-length': String(file.size),
    });
  });

  return {
    kimodoRunner,
    closeKimodo: options.kimodoShutdown ?? (() => kimodoRunner.close?.() ?? Promise.resolve()),
  };
}

/** 供类型检查确认路由返回的形状没漂。 */
export type VaultApiAsset = VaultAsset;
