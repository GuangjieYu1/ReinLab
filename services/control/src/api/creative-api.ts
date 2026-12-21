/**
 * 创作台接口（20-creative-contract.md §2）。
 *
 * 只做三件事：认身份（/v1/* 中间件已经做了）、按档案开一个事务、把服务层结果原样回给页面。
 * 判定、路程、时间换算、修法全在 creative/ 里算，这里不推断。
 */

import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import { z } from 'zod';
import type { JsonValue, CreativeOp, WorkOp, CreativeRole } from '@reinlab/contracts';
import { ApiFailure } from './errors';
import { mutate, type ApiEnv } from './context';
import type { Database } from '../db/database';
import {
  AdvisorBody,
  AssetSelectedBody,
  AssetVersionBody,
  AssetBody,
  GenerateBody,
  ImpactScanBody,
  ImportBody,
  ImportWorkBody,
  OpsBody,
  ProposalsQuery,
  VersionBody,
  WorkCreate,
  WorkOpsBody,
} from '../creative/schema';
import { impactOf } from '../creative/impact';
import { beginScan, runScan, type ScanDeps } from '../creative/scan';
import { judgeRules, type JudgeDeps } from '../creative/rule-judge';
import { previewOf } from '../creative/preview';
import { shotsOfScene } from '../creative/shots';
import { appendEvents } from '../creative/events';
import type { WorkDocument } from '../creative/work';
import { readAsset, retryUnsaved, runAssetVersion, selectVersion, startAssetVersion, stopAssetVersion } from '../creative/asset-service';
import { readImage, saveImage } from '../creative/image/store';
import { paintBasemap } from '../creative/basemap-paint';
import { appendConceptArt, conceptPrompt, deriveLocalMap, localMapOf } from '../creative/map-art';
import { describeFile, describeVideoFile, selectedVersions } from '../creative/asset-query';
import { deleteLibraryItem, listLibrary } from '../creative/asset-library';
import { addAssetFileVersion, assetDossier, createAssetFolder, getAssetDetail, listAssetTree, mirrorAssetById, renameAsset, restoreAsset, setCurrentVersion, softDeleteAsset, syncPersonSelectionFromAsset, upsertAsset } from '../creative/asset-library-store';
import type { ImageProvider } from '../creative/image/provider';
import { cutScene, getShotTakeRefs, runTake, selectTake, startTake } from '../creative/takes';
import { buildPlaceBlenderScene, downloadPlaceBlend, getBlenderGenerateJob, getSceneBlenderJob, importPlaceBlenderScene, probeBlender, renderShotWithBlender, rescalePlaceBlenderScene, startBlenderGenerateJob, startSceneBlenderRenderJob } from '../creative/blender';
import { deleteScoutRef, getScoutJob, reassignScoutRef, startScoutUploadJob, startScoutWebJob } from '../creative/scout';
import {
  applyLoreResearchDelegation,
  applyPlaceScoutDelegation,
  listCreativeSwarmDelegations,
  startCreativeLoreResearchSwarm,
  startCreativePlaceScoutSwarm,
  type EvidencePackReader,
} from '../creative/swarm-bridge';
import { getDelegation } from '../swarm/delegation';
import { clearSites, listSites, openBrowser } from '../creative/browser';
import type { VideoDeps } from '../creative/video/pipeline';
import { readEffectiveSnapshot } from '../creative/work-service';
import { generateJobOf, readGenerateJob, runGenerate, startGenerate, stopGenerate } from '../creative/writer';
import { advise } from '../creative/advisor';
import { canvasPatchOf, ensureAssistantRun, formatCanvasContextLine, type CanvasContextInput } from '../creative/assistant-run';
import { runTurn } from '../creative/assistant-session';
import {
  accountAvailableCny,
  claimApproval,
  clearApprovalProgress,
  defaultAutonomy,
  latestCompanionRunId,
  normalizeAutonomy,
  patchApproval,
  readAutonomyState,
  reportApprovalProgress,
  writeAutonomy,
  broadcastApproval,
  DEFAULT_AUTONOMY_BUDGET_CNY,
  MAX_AUTONOMY_BUDGET_CNY,
} from '../creative/autonomy';
import { executePaidTool, type CompanionVaultDeps } from '../creative/companion-vault-tools';
import { importJobOf, previewImport, readImportJob, runImport, setImportState, startImport } from '../creative/import-job';
import {
  applyWorkBatch,
  createWork,
  exportWork,
  listProposals,
  listWorks,
  readWork,
} from '../creative/work-service';
import {
  applyBatch,
  beginNetworkImport,
  loadWorld,
  readNetworkGeoJson,
  readDraftDiff,
  readSnapshot,
  readTracks,
  rangeOf,
  recheck,
  runNetworkImport,
  saveVersion,
  readVersion,
  undoWorld,
  type OpsOutcome,
} from '../creative/service';
import { editsGeoJson } from '../creative/edits';
import { readEvents } from '../creative/events';
import { runInference, type RouteInferenceDeps } from '../creative/route-agent';
import { validateBbox, type OverpassTransport } from '../creative/network';

/** 只读按钮（全部重查）不带正文，也走 mutate 拿幂等记账。 */
const EmptyBody = z.object({}).strict();

export type CreativeApiOptions = {
  /** 按章抽取的模型通道；没配就导入直接失败（不伪造抽取结果）。 */
  importExtraction?: import('../creative/import-job').ImportDeps;
  /** 1C：扫正文的模型通道；没配就扫不了（照实说）。 */
  impactScan?: ScanDeps;
  /** 29 号：自然语言规则判定用的模型通道。 */
  ruleJudge?: JudgeDeps;
  /** 素材浏览器（契约 §14.8）。 */
  browser?: import('../creative/browser').BrowserDeps;
  /** MVP-3 3B：出片平台（Seedance + TOS + ffmpeg）。 */
  video?: VideoDeps;
  /** MVP-2：出图的平台（没配时出图返回明确错误，不伪造）。 */
  imageProvider?: ImageProvider;
  /** 写作助手（按场景生成）；没配就生成直接失败。 */
  writer?: import('../creative/writer').WriterDeps;
  /** 设定顾问；没配就直接说开不了。 */
  advisor?: import('../creative/advisor').AdvisorDeps;
  /** AI 推断路线的模型通道；没配就只记「没开」，不伪造路线。 */
  routeInference?: RouteInferenceDeps;
  /** Overpass 取数通道（测试注入）。 */
  overpass?: OverpassTransport;
  /** 48：解语花的控制面会话模型通道（没有内核时用）。 */
  assistant?: import('../creative/assistant-session').ChatDeps;
  /** 48：生产默认走 DSH 内核；有它时 assistant/turns 交给内核续跑。 */
  kernel?: import('../kernel/service').KernelService;
  /** 49：04 素材与出图/出片依赖；没配某项时工具明确说不可用，不崩溃。 */
  vault?: CompanionVaultDeps;
  /** 设置页模型与动态 Magpie 网关依赖（供 Blender 自动建景选模型）。 */
  settings?: import('../settings/service').SettingsDeps;
  /** Swarm v2 通用群研底座依赖（创作台 Phase B 接入，不改动底座代码）。 */
  swarm?: import('../swarm/service').SwarmService;
  swarmDriver?: import('../swarm/driver').SwarmDriver;
  evidencePack?: EvidencePackReader;
};

/** 同一条腿只跑一次推断：页面连点、批量改时间都不会叠着跑。 */
const inFlight = new Set<string>();

const MapSelectBody = z.object({ target: z.string().min(1).max(64), artId: z.string().min(1).max(80) }).strict();

export function registerCreativeApi(app: Hono<ApiEnv>, database: Database, options: CreativeApiOptions = {}) {
  const scheduleInference = (account: string, dossier: string, outcome: OpsOutcome) => {
    const deps = options.routeInference;
    if (!deps) return;
    const jobs = [
      ...outcome.redraws,
      ...outcome.missingRoutes.slice(0, 3).map((leg) => ({ legId: leg.id })),
    ].filter((job, index, list) => list.findIndex((item) => item.legId === job.legId) === index);
    const fresh = jobs.filter((job) => {
      const key = `${dossier}:${job.legId}`;
      if (inFlight.has(key)) return false;
      inFlight.add(key);
      return true;
    });
    if (!fresh.length) return;
    void runInference(database, deps, account, dossier, fresh)
      .catch((error) => {
        console.error(
          JSON.stringify({
            code: 'CREATIVE_INFERENCE_FAILED',
            message: String((error as Error)?.message ?? error).slice(0, 200),
          }),
        );
      })
      .finally(() => {
        for (const job of fresh) inFlight.delete(`${dossier}:${job.legId}`);
      });
  };

  /** 快照：打开、刷新、重连都先取它；带 version 只读历史版本。 */
  app.get('/v1/creative/worlds/:dossierId', async (c) => {
    const version = c.req.query('version');
    const parsed = version === undefined ? null : Number(version);
    if (parsed !== null && (!Number.isSafeInteger(parsed) || parsed < 1))
      throw new ApiFailure('INVALID_INPUT', 400, '版本号要从 1 起。');
    return database.withAccount(c.get('accountId'), async (client) => {
      // 快照类型（含 20 种 op 与提议）太大，直接交给 c.json 会把泛型推断撑爆。
      const snapshot: unknown = await readSnapshot(client, c.get('accountId'), c.req.param('dossierId'), parsed);
      return c.json(snapshot as Record<string, unknown>);
    });
  });

  /** 改：一个原子批次，revision +1，然后自动做一次（增量）检查。 */
  app.post('/v1/creative/worlds/:dossierId/ops', async (c) => {
    const account = c.get('accountId');
    const dossier = c.req.param('dossierId');
    let outcome: OpsOutcome | null = null;
    // 20 种 op 的判别联合让 zod 推断太深（TS2589）：这里明确收窄成实际用的形状。
    type OpsInput = { baseRevision?: number; ops: CreativeOp[] };
    const response = await mutate<OpsInput>(c, database, OpsBody as unknown as z.ZodType<OpsInput>, async (client, input) => {
      const result = await applyBatch(client, account, dossier, {
        ...(input.baseRevision !== undefined ? { baseRevision: input.baseRevision } : {}),
        ops: input.ops,
        actor: 'user',
      });
      outcome = result;
      return {
        status: 200,
        body: {
          revision: result.revision,
          applied: result.applied,
          check: result.check,
        } as unknown as JsonValue,
      };
    });
    if (outcome) scheduleInference(account, dossier, outcome);
    return response;
  });

  /** 46/48：一键撤销顾问的 save_world 批次，或解语花按 opIds 回滚整轮落盘。 */
  const UndoBody = z
    .object({
      undoToken: z.string().min(1).optional(),
      opIds: z.array(z.string().min(1).max(80)).min(1).max(200).optional(),
      baseRevision: z.number().int().nonnegative().optional(),
    })
    .strict()
    .refine((value) => Boolean(value.undoToken) || Boolean(value.opIds?.length), '要给 undoToken 或 opIds。');
  app.post('/v1/creative/worlds/:dossierId/undo', (c) =>
    mutate(c, database, UndoBody, async (client, input) => {
      const result = await undoWorld(client, c.get('accountId'), c.req.param('dossierId'), {
        ...(input.undoToken ? { undoToken: input.undoToken } : {}),
        ...(input.opIds?.length ? { opIds: input.opIds } : {}),
        ...(input.baseRevision !== undefined ? { baseRevision: input.baseRevision } : {}),
      });
      return { status: 200, body: result as unknown as JsonValue };
    }),
  );

  /** 48：解语花的启动 / 续聊。一个档案复用同一条 companion 会话，每条消息同步左画布上下文。 */
  const CanvasBody = z
    .object({
      face: z.enum(['world', 'novel', 'video', 'vault']).optional(),
      workId: z.string().min(1).max(80).nullable().optional(),
      sceneId: z.string().min(1).max(80).nullable().optional(),
      placeId: z.string().min(1).max(80).nullable().optional(),
      shotId: z.string().min(1).max(80).nullable().optional(),
      entityId: z.string().min(1).max(80).nullable().optional(),
      assetId: z.string().min(1).max(80).nullable().optional(),
      autonomyMode: z.enum(['ask', 'auto']).optional(),
    })
    .strict();
  const AssistantTurnBody = z
    .object({
      query: z.string().min(1).max(4000),
      role: z.enum(['advisor', 'writer', 'director', 'companion']).optional(),
      canvas: CanvasBody.optional(),
      workId: z.string().min(1).max(80).optional(),
      sceneId: z.string().min(1).max(80).optional(),
      placeId: z.string().min(1).max(80).optional(),
      model: z.string().min(1).max(160).optional(),
      newSession: z.boolean().optional(),
    })
    .strict();
  app.post('/v1/creative/worlds/:dossierId/assistant/turns', async (c) => {
    const account = c.get('accountId');
    const dossier = c.req.param('dossierId');
    const useKernel = Boolean(options.kernel) && process.env.REINLAB_CREATIVE_RUNTIME !== 'legacy';
    if (!useKernel && !options.assistant)
      throw new ApiFailure('ASSISTANT_UNAVAILABLE', 503, '本机没配置助手模型通道，解语花开不了。');
    let runId: string | null = null;
    let role: CreativeRole = 'companion';
    let query = '';
    let kernelPrompt = '';
    let newSession = false;
    let requestedModel: string | undefined;
    const response = await mutate(c, database, AssistantTurnBody, async (client, input) => {
      role = (input.role ?? 'companion') as CreativeRole;
      query = input.query;
      newSession = input.newSession === true;
      requestedModel = input.model;
      const canvas = (input.canvas ?? null) as CanvasContextInput | null;
      const patch = canvasPatchOf(canvas);
      const effectiveCanvas: CanvasContextInput | null =
        canvas || input.workId || input.sceneId || input.placeId
          ? {
              ...(canvas ?? {}),
              ...(input.workId ? { workId: input.workId } : {}),
              ...(input.sceneId ? { sceneId: input.sceneId } : {}),
              ...(input.placeId ? { placeId: input.placeId } : {}),
            }
          : null;
      const canvasLine = await formatCanvasContextLine(client, account, dossier, effectiveCanvas);
      kernelPrompt = [canvasLine, query].filter(Boolean).join('\n\n');
      const result = await ensureAssistantRun(client, account, {
        dossierId: dossier,
        role,
        query,
        ...(canvas ? { canvas } : {}),
        ...(input.workId ? { workId: input.workId } : patch.workId ? { workId: String(patch.workId) } : {}),
        ...(input.sceneId ? { sceneId: input.sceneId } : patch.sceneId ? { sceneId: String(patch.sceneId) } : {}),
        ...(input.placeId ? { placeId: input.placeId } : patch.placeId ? { placeId: String(patch.placeId) } : {}),
        ...(input.newSession ? { newSession: true } : {}),
      });
      runId = result.runId;
      return { status: 202 as const, body: { id: result.runId, role, reused: result.reused } as unknown as JsonValue };
    });
    if (runId) {
      const id = runId;
      if (useKernel) {
        void options
          .kernel!.submit(account, id, {
            mode: 'creative',
            prompt: kernelPrompt || query,
            ...(newSession ? { newSession: true } : {}),
            ...(requestedModel ? { model: requestedModel } : {}),
          })
          .catch((error) => {
            console.error(
              JSON.stringify({ code: 'CREATIVE_COMPANION_FAILED', message: String((error as Error)?.message ?? error).slice(0, 200) }),
            );
          });
      } else {
        void runTurn({ db: database, chat: options.assistant!, ...(options.vault ? { vault: options.vault } : {}) }, account, id, query).catch((error) => {
          console.error(
            JSON.stringify({ code: 'CREATIVE_COMPANION_FAILED', message: String((error as Error)?.message ?? error).slice(0, 200) }),
          );
        });
      }
    }
    return response;
  });

  // ── 49：托管模式（模式 A ¥5）与花钱确认卡 ─────────────────────
  const assertCreativeDossier = async (client: pg.PoolClient, account: string, dossier: string) => {
    const row = (await client.query<{ bench: string }>('select bench from dossier where id=$1 and account_id=$2', [dossier, account])).rows[0];
    if (!row) throw new ApiFailure('DOSSIER_NOT_FOUND', 404, '档案不存在。');
    if (row.bench !== 'creative') throw new ApiFailure('BENCH_UNSUPPORTED', 400, '只有创作台档案能开解语花。');
  };

  const AutonomyBody = z
    .object({
      runId: z.string().uuid().optional(),
      mode: z.enum(['ask', 'auto']),
      budgetCny: z.number().finite().positive().max(MAX_AUTONOMY_BUDGET_CNY).optional(),
    })
    .strict();
  const DecideBody = z
    .object({ runId: z.string().uuid(), decision: z.enum(['approve', 'reject']) })
    .strict();

  app.get('/v1/creative/worlds/:dossierId/assistant/autonomy', (c) =>
    database.withAccount(c.get('accountId'), async (client) => {
      const account = c.get('accountId');
      const dossier = c.req.param('dossierId');
      await assertCreativeDossier(client, account, dossier);
      const explicit = c.req.query('runId');
      const runId = explicit || (await latestCompanionRunId(client, account, dossier));
      if (!runId) return c.json({ runId: null, autonomy: defaultAutonomy(), approvals: [] });
      const state = await readAutonomyState(client, { account, runId, dossier });
      return c.json(state);
    }),
  );

  app.post('/v1/creative/worlds/:dossierId/assistant/autonomy', (c) =>
    mutate(c, database, AutonomyBody, async (client, input) => {
      const account = c.get('accountId');
      const dossier = c.req.param('dossierId');
      await assertCreativeDossier(client, account, dossier);
      let runId = input.runId ?? (await latestCompanionRunId(client, account, dossier));
      if (!runId) {
        // 还没聊过也能先切档：建一条占位的 companion 会话，第一条消息会复用它。
        runId = randomUUID();
        await client.query(
          `insert into run(id,account_id,dossier_id,role_id,mode,request_id,state,budget_cny,input)
           values($1,$2,$3,'creative','creative',$4,'completed',1,$5)`,
          [runId, account, dossier, randomUUID(), JSON.stringify({ role: 'companion', creativeMode: 'creative_companion' })],
        );
      }
      const current = await readAutonomyState(client, { account, runId, dossier });
      const now = new Date().toISOString();
      const next =
        input.mode === 'auto'
          ? normalizeAutonomy({
              mode: 'auto',
              budgetCny: input.budgetCny ?? DEFAULT_AUTONOMY_BUDGET_CNY,
              spentCny: 0,
              remainingCny: input.budgetCny ?? DEFAULT_AUTONOMY_BUDGET_CNY,
              enabledAt: now,
            })
          : normalizeAutonomy({
              ...current.autonomy,
              mode: 'ask',
              ...(input.budgetCny !== undefined ? { budgetCny: input.budgetCny } : {}),
            });
      const autonomy = await writeAutonomy(client, account, runId, next);
      await broadcastApproval(client, { account, dossier, runId, autonomy, approval: null });
      return { status: 200 as const, body: { runId, autonomy, approvals: current.approvals } as unknown as JsonValue };
    }),
  );

  app.post('/v1/creative/worlds/:dossierId/assistant/approvals/:approvalId/decide', async (c) => {
    const account = c.get('accountId');
    const dossier = c.req.param('dossierId');
    const approvalId = c.req.param('approvalId');
    const raw = await c.req.json().catch(() => null);
    const parsed = DecideBody.safeParse(raw);
    if (!parsed.success)
      throw new ApiFailure('INVALID_INPUT', 400, parsed.error.issues[0]?.message ?? '请求参数无效。');
    const input = parsed.data;

    // 短事务 1：原子认领确认卡与校验余额，立刻释放 run 行锁，绝不在调花钱上游期间锁死会话。
    const step1 = await database.withAccount(account, async (client) => {
      await assertCreativeDossier(client, account, dossier);
      await readAutonomyState(client, { account, runId: input.runId, dossier });
      const claim = await claimApproval(client, { account, runId: input.runId, approvalId });
      if (!claim.claimed)
        return { done: true as const, body: { runId: input.runId, autonomy: claim.autonomy, approval: claim.approval, idempotent: true } };

      if (input.decision === 'reject') {
        const patched = await patchApproval(client, {
          account,
          dossier,
          runId: input.runId,
          approvalId: claim.approval.id,
          autonomy: claim.autonomy,
          patch: { status: 'rejected', resultSummary: '创作者跳过了这张卡', cost: null },
        });
        return { done: true as const, body: { runId: input.runId, autonomy: patched.autonomy, approval: patched.approval } };
      }

      if (!options.vault) {
        const patched = await patchApproval(client, {
          account,
          dossier,
          runId: input.runId,
          approvalId: claim.approval.id,
          autonomy: claim.autonomy,
          patch: { status: 'failed', error: '本机的 04 素材 / 出图 / 出片通道没接上。' },
        });
        return { done: true as const, body: { runId: input.runId, autonomy: patched.autonomy, approval: patched.approval } };
      }

      const available = await accountAvailableCny(client, account);
      if (available < claim.approval.estimatedMaxCny) {
        const patched = await patchApproval(client, {
          account,
          dossier,
          runId: input.runId,
          approvalId: claim.approval.id,
          autonomy: claim.autonomy,
          patch: {
            status: 'failed',
            error: `账户本月可用额度不足（剩 ¥${available.toFixed(2)}，本次预计最高 ¥${claim.approval.estimatedMaxCny.toFixed(2)}）。`,
          },
        });
        return { done: true as const, body: { runId: input.runId, autonomy: patched.autonomy, approval: patched.approval } };
      }

      await broadcastApproval(client, {
        account,
        dossier,
        runId: input.runId,
        autonomy: claim.autonomy,
        approval: claim.approval,
      });

      return { done: false as const, claim };
    });

    if (step1.done) return c.json(step1.body, 200);

    // 事务外执行花钱上游（不再占用 run 行锁），期间透出细粒度进度给审批卡
    const startedAt = step1.claim.approval.progress?.startedAt ?? new Date().toISOString();
    let lastStage = '';
    let lastPush = 0;
    let closed = false;
    let pendingPush: Promise<void> = Promise.resolve();
    const onProgress = (stage: string, ratio?: number | null) => {
      if (closed) return;
      const now = Date.now();
      if (stage === lastStage && now - lastPush < 2500) return;
      lastStage = stage;
      lastPush = now;
      pendingPush = pendingPush.then(() =>
        closed
          ? undefined
          : reportApprovalProgress(database, {
              account,
              dossier,
              runId: input.runId,
              approval: step1.claim.approval,
              autonomy: step1.claim.autonomy,
              stage,
              ratio: ratio ?? null,
              startedAt,
            }),
      );
    };
    let result: Awaited<ReturnType<typeof executePaidTool>> | null = null;
    let execError: string | null = null;
    try {
      result = await database.withAccount(account, (client) =>
        executePaidTool(
          {
            client,
            db: database,
            account,
            dossier,
            runId: input.runId,
            context: {},
            vault: options.vault!,
            onProgress,
          },
          step1.claim.approval.tool,
          step1.claim.approval.args ?? {},
        ),
      );
    } catch (error) {
      execError = (error instanceof ApiFailure ? error.message : String((error as Error)?.message ?? error)).slice(0, 300);
    } finally {
      closed = true;
      await pendingPush;
      clearApprovalProgress(step1.claim.approval.id);
    }

    // 短事务 2：落最终卡状态并广播事件。
    const finalBody = await database.withAccount(account, async (client) => {
      const latest = await readAutonomyState(client, { account, runId: input.runId, dossier });
      const patched = await patchApproval(client, {
        account,
        dossier,
        runId: input.runId,
        approvalId: step1.claim.approval.id,
        autonomy: latest.autonomy,
        patch: execError
          ? { status: 'failed', error: execError, cost: { value: null, known: false } }
          : result!.ok === false
            ? {
                status: 'failed',
                error: result!.text.slice(0, 300),
                ...(result!.cost ? { cost: result!.cost } : {}),
              }
            : {
                status: 'executed',
                resultSummary: result!.resultSummary ?? result!.text.slice(0, 300),
                cost: result!.cost ?? { value: null, known: false },
              },
      });
      return { runId: input.runId, autonomy: patched.autonomy, approval: patched.approval };
    });
    return c.json(finalBody, 200);
  });

  /** 轨迹：时间轴范围变化就取；改动以后由事件提示重取。 */
  app.get('/v1/creative/worlds/:dossierId/tracks', (c) => {
    const range = rangeOf({ from: c.req.query('from'), to: c.req.query('to') });
    const entityIds = (c.req.query('entityIds') ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    return database.withAccount(c.get('accountId'), async (client) => {
      const result: unknown = await readTracks(
        client,
        c.get('accountId'),
        c.req.param('dossierId'),
        range,
        entityIds.length ? entityIds : undefined,
      );
      return c.json(result as Record<string, unknown>);
    });
  });

  /** 改造层：这一时刻生效的改造（新增几何、隐藏范围、改名、样式）。 */
  app.get('/v1/creative/worlds/:dossierId/edits/geojson', (c) => {
    const raw = c.req.query('t');
    const at = raw === undefined || raw === '' ? null : Number(raw);
    if (at !== null && !Number.isFinite(at)) throw new ApiFailure('INVALID_INPUT', 400, 't 要是故事时间的分钟数。');
    return database.withAccount(c.get('accountId'), async (client) => {
      const body: unknown = await editsGeoJson(client, c.get('accountId'), c.req.param('dossierId'), at);
      return c.json(body as Record<string, unknown>);
    });
  });

  /**
   * 路网几何（只读，1A 遗留 4）：架空世界没有底图路，页面得自己画。
   * `?bbox=西,南,东,北` 只取一块；不传就是整个世界观。单次要素有上限。
   */
  app.get('/v1/creative/worlds/:dossierId/network/geojson', (c) => {
    const raw = c.req.query('bbox');
    let bbox: [number, number, number, number] | null = null;
    if (raw !== undefined && raw !== '') {
      const parts = raw.split(',').map((item) => Number(item.trim()));
      if (parts.length !== 4 || parts.some((value) => !Number.isFinite(value)))
        throw new ApiFailure('INVALID_INPUT', 400, 'bbox 要用「西,南,东,北」四个数字。');
      if (parts[0] >= parts[2] || parts[1] >= parts[3])
        throw new ApiFailure('INVALID_INPUT', 400, 'bbox 两个角写反了：西 < 东，南 < 北。');
      bbox = parts as [number, number, number, number];
    }
    return database.withAccount(c.get('accountId'), async (client) => {
      const body: unknown = await readNetworkGeoJson(client, c.get('accountId'), c.req.param('dossierId'), bbox);
      return c.json(body as Record<string, unknown>);
    });
  });

  /** 全部重查：手动按钮。 */
  app.post('/v1/creative/worlds/:dossierId/check', (c) =>
    mutate(c, database, EmptyBody, async (client) => {
      const result = await recheck(client, c.get('accountId'), c.req.param('dossierId'));
      return { status: 200, body: result.check as unknown as JsonValue };
    }),
  );

  /** 路网导入：异步；进度和结果走 creative.network 事件。 */
  app.post('/v1/creative/worlds/:dossierId/network/import', async (c) => {
    const account = c.get('accountId');
    const dossier = c.req.param('dossierId');
    let request: z.infer<typeof ImportBody> | null = null;
    const jobId = randomUUID();
    const response = await mutate(c, database, ImportBody, async (client, input) => {
      request = input;
      // 范围（含 0.25 平方度上限）当场校验：超了直接 422，不把大范围查询发给公共 Overpass
      if (input.source === 'osm') validateBbox(input.bbox);
      if (input.source === 'azgaar') {
        const asset = (
          await client.query('select id from creative_asset where id=$1 and account_id=$2 and dossier_id=$3', [
            input.assetId, account, dossier,
          ])
        ).rows[0];
        if (!asset) throw new ApiFailure('ASSET_NOT_FOUND', 404, '找不到这份上传文件，先传 Azgaar 导出的 GeoJSON。');
      }
      await beginNetworkImport(client, account, dossier, input);
      return { status: 202, body: { jobId } as unknown as JsonValue };
    });
    const settled = request as z.infer<typeof ImportBody> | null;
    if (settled)
      void runNetworkImport(database, account, dossier, settled, {
        ...(options.overpass ? { overpass: options.overpass } : {}),
      });
    return response;
  });

  /** §15：把架空底图画成手绘风（出图模型按草图重绘，结果进 layers.image）。出图约一分钟，不占着事务。 */
  app.post('/v1/creative/worlds/:dossierId/basemap/paint', async (c) => {
    const account = c.get('accountId');
    const dossier = c.req.param('dossierId');
    const provider = options.imageProvider;
    if (!provider?.available()) throw new ApiFailure('IMAGE_UNAVAILABLE', 503, '出图的平台还没配好，画不了。');
    const body = (await c.req.json().catch(() => ({}))) as { note?: string };
    const { basemap, layers } = await database.withAccount(account, async (client) => {
      const world = await loadWorld(client, account, dossier);
      const map = world.document.basemap;
      if (map.kind !== 'fictional') throw new ApiFailure('INVALID_INPUT', 400, '只有架空底图能画成手绘风。');
      const read = async (id: string | null | undefined) => {
        if (!id) return null;
        const row = (await client.query<{ content: string }>('select content from creative_asset where id=$1 and account_id=$2 and dossier_id=$3', [id, account, dossier])).rows[0];
        return row ? JSON.parse(row.content) : null;
      };
      const L = map.layers as typeof map.layers & { roads?: string | null };
      return { basemap: map, layers: { land: await read(L.land), water: await read(L.water), relief: await read(L.relief), roads: await read(L.roads) } };
    });
    const output = await paintBasemap(provider, basemap, layers, body.note ? String(body.note).slice(0, 300) : undefined);
    return database.withAccount(account, async (client) => {
      const file = await saveImage(client, { account, dossier, bytes: output.bytes, mime: output.mime, width: output.width, height: output.height });
      await client.query(
        `insert into usage_record(id,account_id,dossier_id,run_id,provider,model,known,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_cny,purpose,note)
         values(gen_random_uuid(),$1,$2,null,$3,$4,$5,null,null,null,null,$6,'creative_image','底图手绘风')`,
        [account, dossier, provider.name, provider.model, Boolean(output.cost?.known), output.cost?.known && output.cost.value !== null ? output.cost.value.toFixed(6) : null],
      );
      const current = (await loadWorld(client, account, dossier)).document.basemap;
      if (current.kind !== 'fictional') throw new ApiFailure('INVALID_INPUT', 400, '底图在出图期间被换掉了。');
      const result = await applyBatch(client, account, dossier, {
        ops: [{ op: 'world.set', patch: { basemap: { ...current, layers: { ...current.layers, image: file.fileId } } } }],
        actor: 'user',
        note: `重画手绘风：${current.name} → 新图`,
      });
      return c.json({ revision: result.revision, fileId: file.fileId, url: file.url, cost: output.cost });
    });
  });

  /** 地点局部地图：没设过就按世界底图和坐标派生一个范围。 */
  app.get('/v1/creative/worlds/:dossierId/places/:placeId/map', (c) =>
    database.withAccount(c.get('accountId'), async (client) => {
      const account = c.get('accountId');
      const dossier = c.req.param('dossierId');
      const world = await loadWorld(client, account, dossier);
      const place = world.document.entities.find(
        (item) => item.id === c.req.param('placeId') && item.kind === 'place',
      );
      if (!place) throw new ApiFailure('ENTITY_NOT_FOUND', 404, '没有这个地点。');
      return c.json({ map: localMapOf(world.document, place) });
    }),
  );

  /** 地图概念美术：世界图或地点局部图，按描述出一张（出图约一分钟）。 */
  app.post('/v1/creative/worlds/:dossierId/map/concept-art', async (c) => {
    const account = c.get('accountId');
    const dossier = c.req.param('dossierId');
    const provider = options.imageProvider;
    if (!provider?.available()) throw new ApiFailure('IMAGE_UNAVAILABLE', 503, '出图的平台还没配好，画不了。');
    const body = (await c.req.json().catch(() => ({}))) as { target?: string; description?: string; style?: string };
    const description = String(body.description ?? '').trim();
    if (!description) throw new ApiFailure('INVALID_INPUT', 400, '要一段描述，比如「雾里的木质码头和灰色礁石」。');
    const target = String(body.target ?? 'world');
    const loaded = await database.withAccount(account, async (client) => {
      const world = await loadWorld(client, account, dossier);
      if (target === 'world') {
        return {
          document: world.document,
          place: null,
          map: null,
          name: world.document.title,
        };
      }
      const place = world.document.entities.find((item) => item.id === target && item.kind === 'place');
      if (!place) throw new ApiFailure('ENTITY_NOT_FOUND', 404, '没有这个地点。');
      return { document: world.document, place, map: localMapOf(world.document, place), name: place.name };
    });
    const prompt = conceptPrompt({
      name: loaded.name,
      description,
      style: body.style ? String(body.style).slice(0, 200) : null,
      worldStyle: loaded.document.artStyle ?? null,
      kind: target === 'world' ? 'world' : 'place',
    });
    const output = await provider.generate({ prompt });
    return database.withAccount(account, async (client) => {
      const file = await saveImage(client, { account, dossier, bytes: output.bytes, mime: output.mime, width: output.width, height: output.height });
      await client.query(
        `insert into usage_record(id,account_id,dossier_id,run_id,provider,model,known,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_cny,purpose,note)
         values(gen_random_uuid(),$1,$2,null,$3,$4,$5,null,null,null,null,$6,'creative_image',$7)`,
        [account, dossier, provider.name, provider.model, Boolean(output.cost?.known), output.cost?.known && output.cost.value !== null ? output.cost.value.toFixed(6) : null, target === 'world' ? '世界地图概念美术' : '地点地图概念美术'],
      );
      const worldState = await loadWorld(client, account, dossier);
      const art = {
        id: randomUUID(),
        target,
        description,
        style: body.style ? String(body.style) : null,
        image: file.fileId,
        createdAt: new Date().toISOString(),
        cost: output.cost?.known && output.cost.value !== null ? { value: output.cost.value, known: true } : { value: null, known: Boolean(output.cost?.known) },
      };
      const ops: unknown[] = [];
      let map = loaded.map;
      if (target === 'world') {
        ops.push({ op: 'world.set', patch: { conceptArts: appendConceptArt(worldState.document.conceptArts ?? [], art as never) } });
      } else {
        const place = worldState.document.entities.find((item) => item.id === target && item.kind === 'place');
        if (!place) throw new ApiFailure('ENTITY_NOT_FOUND', 404, '这个地点在出图期间被删掉了。');
        map = localMapOf(worldState.document, place);
        ops.push({ op: 'place.map.set', placeId: target, map: { ...map, arts: appendConceptArt(map!.arts, art as never) } });
      }
      const result = await applyBatch(client, account, dossier, {
        ops: ops as never,
        actor: 'user',
        note: `生成概念美术：${loaded.name} → 新图`,
      });
      // 41 修复：概念美术也要进素材库（地图/概念美术，引用指向地点或世界）。
      const assetId = await upsertAsset(client, {
        account,
        dossier,
        legacyRef: `concept_art:${target}`,
        folder: '地图/概念美术',
        name: loaded.name,
        kind: 'image',
        source: 'ai',
        refs: [
          target === 'world'
            ? { userType: 'world', userId: 'world', role: '原画', label: `世界地图《${loaded.name}》` }
            : { userType: 'place', userId: target, role: '原画', label: `地点 ${loaded.name}` },
        ],
      });
      await addAssetFileVersion(client, {
        account,
        dossier,
        assetId,
        fileId: file.fileId,
        mime: output.mime,
        actor: 'ai',
        ...(output.cost?.known && output.cost.value !== null ? { costCny: output.cost.value, costKnown: true } : { costKnown: Boolean(output.cost?.known) }),
      });
      await mirrorAssetById(client, { account, dossier, assetId }).catch(() => undefined);
      return c.json({ revision: result.revision, art, url: file.url, map, cost: output.cost, assetId });
    });
  });

  /** 选用某张概念美术当这张地图的底图（虚构图铺在矢量层下；真实图叠在范围上）。 */
  app.post('/v1/creative/worlds/:dossierId/map/select', (c) =>
    mutate(c, database, MapSelectBody, async (client, input) => {
      const account = c.get('accountId');
      const dossier = c.req.param('dossierId');
      const world = await loadWorld(client, account, dossier);
      if (input.target === 'world') {
        const arts = world.document.conceptArts ?? [];
        const art = [...arts].reverse().find((item) => item.id === input.artId);
        if (!art) throw new ApiFailure('ART_NOT_FOUND', 404, '没有这张概念美术。');
        const basemap = world.document.basemap;
        const next =
          basemap.kind === 'fictional'
            ? { ...basemap, layers: { ...basemap.layers, image: art.image } }
            : basemap.kind === 'real'
              ? { ...basemap, image: art.image }
              : basemap;
        const result = await applyBatch(client, account, dossier, {
          ops: [{ op: 'world.set', patch: { basemap: next } }],
          actor: 'user',
          note: '选用底图：世界地图',
        });
        return { status: 200 as const, body: { revision: result.revision } };
      }
      const place = world.document.entities.find((item) => item.id === input.target && item.kind === 'place');
      if (!place) throw new ApiFailure('ENTITY_NOT_FOUND', 404, '没有这个地点。');
      const map = localMapOf(world.document, place);
      const art = [...map.arts].reverse().find((item) => item.id === input.artId);
      if (!art) throw new ApiFailure('ART_NOT_FOUND', 404, '没有这张概念美术。');
      const result = await applyBatch(client, account, dossier, {
        ops: [{ op: 'place.map.set', placeId: input.target, map: { ...map, layers: { ...map.layers, image: art.image } } }],
        actor: 'user',
        note: `选用底图：${place.name}`,
      });
      return { status: 200 as const, body: { revision: result.revision } };
    }),
  );

  /** §15：读一份 GeoJSON 资产（架空底图各层）。 */
  app.get('/v1/creative/worlds/:dossierId/assets/:assetId', (c) =>
    database.withAccount(c.get('accountId'), async (client) => {
      const assetId = c.req.param('assetId');
      // 位图层的 id 是内容哈希（不是 uuid），直接查 uuid 列会 500
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(assetId);
      const row = isUuid
        ? (
            await client.query<{ content: string; format: string }>(
              'select content, format from creative_asset where id=$1 and account_id=$2 and dossier_id=$3',
              [assetId, c.get('accountId'), c.req.param('dossierId')],
            )
          ).rows[0]
        : undefined;
      if (!row) {
        // 位图底图：image 层存的是 creative_image_file 的 id，转到文件接口去取图
        const exists = (
          await client.query('select 1 from creative_image_file where file_id=$1 and account_id=$2', [assetId, c.get('accountId')])
        ).rows[0];
        if (exists) return c.redirect(`/v1/creative/assets/files/${assetId}`, 302);
        throw new ApiFailure('ASSET_NOT_FOUND', 404, '找不到这份底图图层。');
      }
      if (row.format === 'geojson') return c.json(JSON.parse(row.content) as Record<string, unknown>);
      // 41：旧预览链接要能打开；文本类资产直接给正文（前端按 content-type 判断）。
      return c.body(row.content, 200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    }),
  );

  /** 上传 Azgaar 导出的 Routes GeoJSON：拿到 assetId 再导入。 */
  app.post('/v1/creative/worlds/:dossierId/assets', (c) =>
    mutate(c, database, AssetBody, async (client, input) => {
      const account = c.get('accountId');
      const dossier = c.req.param('dossierId');
      await loadWorld(client, account, dossier);
      const id = randomUUID();
      await client.query(
        `insert into creative_asset(id,account_id,dossier_id,name,format,content) values($1,$2,$3,$4,$5,$6)`,
        [id, account, dossier, input.name.slice(0, 200), input.format, input.content],
      );
      return { status: 201, body: { assetId: id } as unknown as JsonValue };
    }),
  );

  // ── 作品（1B，契约 §5.2）──────────────────────
  app.get('/v1/creative/worlds/:dossierId/works', (c) =>
    database.withAccount(c.get('accountId'), async (client) => {
      const works: unknown = await listWorks(client, c.get('accountId'), c.req.param('dossierId'));
      return c.json(works as Record<string, unknown>[]);
    }),
  );

  app.post('/v1/creative/worlds/:dossierId/works', (c) =>
    mutate(c, database, WorkCreate, async (client, input) => {
      const work = await createWork(client, c.get('accountId'), c.req.param('dossierId'), {
        kind: input.kind ?? 'novel',
        title: input.title,
        targetWords: input.targetWords ?? null,
      });
      return { status: 201, body: work as unknown as JsonValue };
    }),
  );

  app.get('/v1/creative/worlds/:dossierId/works/:workId', (c) =>
    database.withAccount(c.get('accountId'), async (client) => {
      const work: unknown = await readWork(
        client,
        c.get('accountId'),
        c.req.param('dossierId'),
        c.req.param('workId'),
      );
      return c.json(work as Record<string, unknown>);
    }),
  );

  app.post('/v1/creative/worlds/:dossierId/works/:workId/ops', async (c) => {
    const account = c.get('accountId');
    const dossier = c.req.param('dossierId');
    const workId = c.req.param('workId');
    let pendingGenerates: string[] = [];
    type WorkOpsInput = { baseRevision?: number; ops: WorkOp[] };
    const response = await mutate<WorkOpsInput>(
      c,
      database,
      WorkOpsBody as unknown as z.ZodType<WorkOpsInput>,
      async (client, input) => {
        const result = await applyWorkBatch(client, account, dossier, workId, {
          ...(input.baseRevision !== undefined ? { baseRevision: input.baseRevision } : {}),
          ops: input.ops,
        });
        pendingGenerates = result.pendingGenerates;
        return {
          status: 200,
          body: { revision: result.revision, work: result.work } as unknown as JsonValue,
        };
      },
    );
    // 1C：sync.suggest 起的生成任务在事务外跑
    for (const jobId of pendingGenerates)
      void runGenerate(database, options.writer ?? {}, account, dossier, jobId).catch(() => undefined);
    return response;
  });

  app.get('/v1/creative/worlds/:dossierId/works/:workId/export', (c) =>
    database.withAccount(c.get('accountId'), async (client) => {
      const format = c.req.query('format') === 'docx' ? 'docx' : 'md';
      const result = await exportWork(
        client,
        c.get('accountId'),
        c.req.param('dossierId'),
        c.req.param('workId'),
        format,
      );
      return new Response(result.body as unknown as ReadableStream | string, {
        headers: {
          'content-type': result.contentType,
          'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(result.filename)}`,
          'cache-control': 'no-store',
        },
      });
    }),
  );

  // ── 导入原文（1B，契约 §5.2）──────────────────
  /** 只分章、不抽取、不落库：导入向导第一步先给作者看分章结果。 */
  app.post('/v1/creative/worlds/:dossierId/works/:workId/import/preview', async (c) => {
    const account = c.get('accountId');
    const dossier = c.req.param('dossierId');
    const workId = c.req.param('workId');
    const parsed = ImportWorkBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) throw new ApiFailure('INVALID_INPUT', 400, '请求字段不符合要求，请检查输入。');
    const input = parsed.data;
    const text =
      'assetId' in input
        ? await database.withAccount(account, async (client) => {
            const asset = (
              await client.query<{ content: string }>(
                'select content from creative_asset where id=$1 and account_id=$2 and dossier_id=$3',
                [input.assetId, account, dossier],
              )
            ).rows[0];
            if (!asset) throw new ApiFailure('ASSET_NOT_FOUND', 404, '找不到这份上传的原文。');
            return asset.content;
          })
        : input.text;
    return database.withAccount(account, async (client) => {
      const preview: unknown = await previewImport(client, account, dossier, workId, { text });
      return c.json(preview as Record<string, unknown>);
    });
  });

  app.post('/v1/creative/worlds/:dossierId/works/:workId/import', async (c) => {
    const account = c.get('accountId');
    const dossier = c.req.param('dossierId');
    const workId = c.req.param('workId');
    let jobId: string | null = null;
    const response = await mutate(c, database, ImportWorkBody, async (client, input) => {
      const source =
        'assetId' in input
          ? await (async () => {
              const asset = (
                await client.query<{ content: string; name: string; format: string }>(
                  'select content, name, format from creative_asset where id=$1 and account_id=$2 and dossier_id=$3',
                  [input.assetId, account, dossier],
                )
              ).rows[0];
              if (!asset) throw new ApiFailure('ASSET_NOT_FOUND', 404, '找不到这份上传的原文。');
              return { text: asset.content, title: asset.name, assetId: input.assetId };
            })()
          : { text: input.text, ...(input.title ? { title: input.title } : {}) };
      const started = await startImport(client, account, dossier, workId, source);
      jobId = started.job.id;
      return { status: 202, body: importJobOf(started.job) as unknown as JsonValue };
    });
    if (jobId && options.importExtraction)
      void runImport(database, account, dossier, jobId, options.importExtraction).catch((error) => {
        console.error(
          JSON.stringify({ code: 'CREATIVE_IMPORT_FAILED', message: String((error as Error)?.message ?? error).slice(0, 200) }),
        );
      });
    return response;
  });

  app.get('/v1/creative/worlds/:dossierId/imports/:jobId', (c) =>
    database.withAccount(c.get('accountId'), async (client) => {
      const job = await readImportJob(client, c.get('accountId'), c.req.param('dossierId'), c.req.param('jobId'));
      const body: unknown = importJobOf(job);
      return c.json(body as Record<string, unknown>);
    }),
  );

  for (const action of ['pause', 'resume'] as const)
    app.post(`/v1/creative/worlds/:dossierId/imports/:jobId/${action}`, async (c) => {
      const account = c.get('accountId');
      const dossier = c.req.param('dossierId');
      let jobId: string | null = null;
      const response = await mutate(c, database, EmptyBody, async (client) => {
        const job = await setImportState(client, account, dossier, c.req.param('jobId'), action);
        jobId = job.id;
        return { status: 200, body: importJobOf(job) as unknown as JsonValue };
      });
      if (action === 'resume' && jobId && options.importExtraction)
        void runImport(database, account, dossier, jobId, options.importExtraction).catch(() => undefined);
      return response;
    });

  // ── 生成与顾问（1B，契约 §5.2）──────────────
  app.post('/v1/creative/worlds/:dossierId/works/:workId/generate', async (c) => {
    const account = c.get('accountId');
    const dossier = c.req.param('dossierId');
    const workId = c.req.param('workId');
    let jobId: string | null = null;
    const response = await mutate(c, database, GenerateBody, async (client, input) => {
      const job = await startGenerate(client, account, dossier, workId, {
        sceneIds: input.sceneIds,
        mode: input.mode ?? 'draft',
        ...(input.hint ? { hint: input.hint } : {}),
        ...(input.range ? { range: input.range } : {}),
      });
      jobId = job.id;
      return { status: 202, body: generateJobOf(job) as unknown as JsonValue };
    });
    if (jobId)
      void runGenerate(database, options.writer ?? {}, account, dossier, jobId).catch((error) => {
        console.error(
          JSON.stringify({ code: 'CREATIVE_GENERATE_FAILED', message: String((error as Error)?.message ?? error).slice(0, 200) }),
        );
      });
    return response;
  });

  app.get('/v1/creative/worlds/:dossierId/generate/:jobId', (c) =>
    database.withAccount(c.get('accountId'), async (client) => {
      const job = await readGenerateJob(client, c.get('accountId'), c.req.param('dossierId'), c.req.param('jobId'));
      const body: unknown = generateJobOf(job);
      return c.json(body as Record<string, unknown>);
    }),
  );

  app.post('/v1/creative/worlds/:dossierId/generate/:jobId/stop', (c) =>
    mutate(c, database, EmptyBody, async (client) => {
      const job = await stopGenerate(client, c.get('accountId'), c.req.param('dossierId'), c.req.param('jobId'));
      return { status: 200, body: generateJobOf(job) as unknown as JsonValue };
    }),
  );

  // ── 1C：版本差异、影响清单、按作品看 ─────────────
  /** 草稿相对最新版本的差异（存版本前先看）。注意要在 /versions/:n 之前匹配。 */
  app.get('/v1/creative/worlds/:dossierId/versions/draft', (c) =>
    database.withAccount(c.get('accountId'), async (client) => {
      const body: unknown = await readDraftDiff(client, c.get('accountId'), c.req.param('dossierId'));
      return c.json(body as Record<string, unknown>);
    }),
  );

  app.get('/v1/creative/worlds/:dossierId/versions/:n', (c) => {
    const n = Number(c.req.param('n'));
    if (!Number.isSafeInteger(n) || n < 1) throw new ApiFailure('INVALID_INPUT', 400, '版本号要从 1 起。');
    return database.withAccount(c.get('accountId'), async (client) => {
      const body: unknown = await readVersion(client, c.get('accountId'), c.req.param('dossierId'), n);
      return c.json(body as Record<string, unknown>);
    });
  });

  app.get('/v1/creative/worlds/:dossierId/impact', (c) => {
    const from = Number(c.req.query('from') ?? 1);
    const to = Number(c.req.query('to') ?? 0);
    if (!Number.isSafeInteger(from) || from < 1 || !Number.isSafeInteger(to) || to < 1)
      throw new ApiFailure('INVALID_INPUT', 400, 'from / to 要是正整数版本号。');
    return database.withAccount(c.get('accountId'), async (client) => {
      const body: unknown = await impactOf(client, c.get('accountId'), c.req.param('dossierId'), from, to);
      return c.json(body as Record<string, unknown>);
    });
  });

  app.post('/v1/creative/worlds/:dossierId/impact/scan', async (c) => {
    const account = c.get('accountId');
    const dossier = c.req.param('dossierId');
    let scan: { from: number; to: number } | null = null;
    const response = await mutate(c, database, ImpactScanBody, async (client, input) => {
      const document = await beginScan(client, account, dossier, input.from, input.to);
      scan = { from: input.from, to: input.to };
      return { status: 202, body: document as unknown as JsonValue };
    });
    const started = scan as { from: number; to: number } | null;
    if (started)
      void runScan({ db: database, ...(options.impactScan ?? {}) }, account, dossier, started.from, started.to).catch((error) => {
        console.error(
          JSON.stringify({ code: 'CREATIVE_SCAN_FAILED', message: String((error as Error)?.message ?? error).slice(0, 200) }),
        );
      });
    return response;
  });

  // ── PRD 51：Blender 舞台（探测 / 双轨建景 / 下载原件）──────────────────
  app.get('/v1/creative/blender/status', async (c) => {
    const force = c.req.query('refresh') === '1';
    const { status } = await probeBlender(force);
    return c.json(status as unknown as Record<string, unknown>);
  });

  const BlenderBuildBody = z
    .object({
      mode: z.enum(['create', 'edit']),
      expectedVersion: z.number().int().min(0),
      script: z.string().min(1),
      previewMaxBytes: z.number().int().min(1024).max(64 * 1024 * 1024).optional(),
    })
    .strict();

  app.post('/v1/creative/worlds/:dossierId/places/:placeId/blender/build', async (c) => {
    const parsed = BlenderBuildBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new ApiFailure('INVALID_INPUT', 400, '建景参数不符合要求（需 mode、expectedVersion、script）。');
    const result = await buildPlaceBlenderScene(
      { db: database },
      {
        account: c.get('accountId'),
        dossier: c.req.param('dossierId'),
        placeId: c.req.param('placeId'),
        mode: parsed.data.mode,
        expectedVersion: parsed.data.expectedVersion,
        script: parsed.data.script,
        ...(parsed.data.previewMaxBytes !== undefined ? { previewMaxBytes: parsed.data.previewMaxBytes } : {}),
      },
    );
    return c.json(result as unknown as Record<string, unknown>);
  });

  const BlenderGenerateBody = z
    .object({
      preset: z.enum(['normal', 'strong']).optional(),
      model: z.string().min(1).max(160).optional(),
      instructions: z.string().max(4000).optional(),
      reasoningEffort: z.enum(['low', 'medium', 'high']).optional(),
      lookdev: z.enum(['auto', 'daylight', 'golden', 'blue_hour', 'interior']).optional(),
      spaceType: z.enum(['auto', 'indoor', 'outdoor']).optional(),
    })
    .strict();

  app.post('/v1/creative/worlds/:dossierId/places/:placeId/blender/generate', async (c) => {
    const parsed = BlenderGenerateBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) throw new ApiFailure('INVALID_INPUT', 400, 'Blender 自动建景参数不符合要求。');
    const started = await startBlenderGenerateJob(
      {
        db: database,
        settings: options.settings ?? options.vault?.settings ?? null,
        vision: options.vault?.vision ?? null,
      },
      {
        account: c.get('accountId'),
        dossier: c.req.param('dossierId'),
        placeId: c.req.param('placeId'),
        ...(parsed.data.preset ? { preset: parsed.data.preset } : {}),
        ...(parsed.data.model ? { model: parsed.data.model } : {}),
        ...(parsed.data.instructions ? { instructions: parsed.data.instructions } : {}),
        ...(parsed.data.reasoningEffort ? { reasoningEffort: parsed.data.reasoningEffort } : {}),
        ...(parsed.data.lookdev ? { lookdev: parsed.data.lookdev } : {}),
        ...(parsed.data.spaceType ? { spaceType: parsed.data.spaceType } : {}),
      },
    );
    return c.json(started as unknown as Record<string, unknown>, 202);
  });

  app.post('/v1/creative/worlds/:dossierId/places/:placeId/blender/import', async (c) => {
    const form = await c.req.formData().catch(() => null);
    const file = form?.get('file');
    if (!(file instanceof File) || file.size <= 0) {
      throw new ApiFailure('INVALID_INPUT', 400, '请通过 file 字段上传 .blend 工程文件。');
    }
    if (file.size > 256 * 1024 * 1024) {
      throw new ApiFailure('BLEND_TOO_LARGE', 413, '上传的 .blend 文件超过 256 MB 上限。');
    }
    const rawVer = form?.get('expectedVersion');
    const expectedVersion = typeof rawVer === 'string' && /^\d+$/.test(rawVer.trim()) ? Number(rawVer.trim()) : undefined;
    const bytes = new Uint8Array(await file.arrayBuffer());
    const result = await importPlaceBlenderScene(
      { db: database },
      {
        account: c.get('accountId'),
        dossier: c.req.param('dossierId'),
        placeId: c.req.param('placeId'),
        blendBytes: bytes,
        filename: file.name || 'external.blend',
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      },
    );
    return c.json(result as unknown as Record<string, unknown>);
  });

  const BlenderRescaleBody = z
    .object({
      scaleFactor: z.number().min(0.25).max(4).optional(),
      targetHeightM: z.number().min(1.8).max(80).optional(),
      rescaleShots: z.boolean().optional(),
      spaceType: z.enum(['indoor', 'outdoor']).optional(),
    })
    .strict();

  app.post('/v1/creative/worlds/:dossierId/places/:placeId/blender/rescale', async (c) => {
    const parsed = BlenderRescaleBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success || (parsed.data.scaleFactor === undefined && parsed.data.targetHeightM === undefined)) {
      throw new ApiFailure('INVALID_INPUT', 400, '请提供有效的 scaleFactor 或 targetHeightM。');
    }
    const result = await rescalePlaceBlenderScene(
      { db: database },
      {
        account: c.get('accountId'),
        dossier: c.req.param('dossierId'),
        placeId: c.req.param('placeId'),
        ...(parsed.data.scaleFactor !== undefined ? { scaleFactor: parsed.data.scaleFactor } : {}),
        ...(parsed.data.targetHeightM !== undefined ? { targetHeightM: parsed.data.targetHeightM } : {}),
        ...(parsed.data.rescaleShots !== undefined ? { rescaleShots: parsed.data.rescaleShots } : {}),
        ...(parsed.data.spaceType ? { spaceType: parsed.data.spaceType } : {}),
      },
    );
    return c.json(result as unknown as Record<string, unknown>);
  });

  app.get('/v1/creative/worlds/:dossierId/blender/generate-jobs/:jobId', (c) => {
    const job = getBlenderGenerateJob(c.get('accountId'), c.req.param('dossierId'), c.req.param('jobId'));
    if (!job) throw new ApiFailure('JOB_NOT_FOUND', 404, 'Blender 自动建景任务不存在或已过期。');
    return c.json(job as unknown as Record<string, unknown>);
  });

  app.get('/v1/creative/worlds/:dossierId/places/:placeId/blender/download', async (c) => {
    const file = await downloadPlaceBlend(database, {
      account: c.get('accountId'),
      dossier: c.req.param('dossierId'),
      placeId: c.req.param('placeId'),
    });
    return new Response(new Uint8Array(file.bytes), {
      status: 200,
      headers: {
        'content-type': 'application/octet-stream',
        'content-disposition': `attachment; filename="${file.filename}"`,
        'cache-control': 'private, no-store',
      },
    });
  });

  const BlenderShotRenderBody = z
    .object({
      engine: z.enum(['eevee', 'cycles']).optional(),
      output: z.enum(['video', 'still']).optional(),
      stillFrame: z.number().int().min(1).optional(),
      force: z.boolean().optional(),
    })
    .strict();

  app.post('/v1/creative/worlds/:dossierId/shots/:shotId/blender/render', async (c) => {
    const parsed = BlenderShotRenderBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) throw new ApiFailure('INVALID_INPUT', 400, 'Blender 镜头渲染参数不符合要求。');
    const mesh2motion = options.vault?.mesh2motion ?? (options.vault?.mirrorRoot ? { vaultCacheRoot: join(options.vault.mirrorRoot, 'mesh2motion') } : undefined);
    const result = await renderShotWithBlender(
      {
        db: database,
        ...(options.vault?.root ? { vaultRoot: options.vault.root } : {}),
        ...(mesh2motion ? { mesh2motion } : {}),
        ...(options.video?.ffmpegPath ? { ffmpegPath: options.video.ffmpegPath } : {}),
      },
      {
        account: c.get('accountId'),
        dossier: c.req.param('dossierId'),
        shotId: c.req.param('shotId'),
        ...(parsed.data.engine ? { engine: parsed.data.engine } : {}),
        ...(parsed.data.output ? { output: parsed.data.output } : {}),
        ...(parsed.data.stillFrame ? { stillFrame: parsed.data.stillFrame } : {}),
        ...(parsed.data.force !== undefined ? { force: parsed.data.force } : {}),
      },
    );
    return c.json(result as unknown as Record<string, unknown>);
  });

  const BlenderSceneRenderBody = z
    .object({
      workId: z.string().min(1).max(80),
      shotIds: z.array(z.string().min(1).max(80)).optional(),
      force: z.boolean().optional(),
      engine: z.enum(['eevee', 'cycles']).optional(),
    })
    .strict();

  app.post('/v1/creative/worlds/:dossierId/scenes/:sceneId/blender/render', async (c) => {
    const parsed = BlenderSceneRenderBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new ApiFailure('INVALID_INPUT', 400, '整场 Blender 渲染参数需提供 workId。');
    const mesh2motion = options.vault?.mesh2motion ?? (options.vault?.mirrorRoot ? { vaultCacheRoot: join(options.vault.mirrorRoot, 'mesh2motion') } : undefined);
    const started = await startSceneBlenderRenderJob(
      {
        db: database,
        ...(options.vault?.root ? { vaultRoot: options.vault.root } : {}),
        ...(mesh2motion ? { mesh2motion } : {}),
        ...(options.video?.ffmpegPath ? { ffmpegPath: options.video.ffmpegPath } : {}),
      },
      {
        account: c.get('accountId'),
        dossier: c.req.param('dossierId'),
        workId: parsed.data.workId,
        sceneId: c.req.param('sceneId'),
        ...(parsed.data.shotIds ? { shotIds: parsed.data.shotIds } : {}),
        ...(parsed.data.force !== undefined ? { force: parsed.data.force } : {}),
        ...(parsed.data.engine ? { engine: parsed.data.engine } : {}),
      },
    );
    return c.json(started as unknown as Record<string, unknown>, 202);
  });

  app.get('/v1/creative/worlds/:dossierId/blender/jobs/:jobId', (c) => {
    const job = getSceneBlenderJob(c.get('accountId'), c.req.param('dossierId'), c.req.param('jobId'));
    if (!job) throw new ApiFailure('JOB_NOT_FOUND', 404, '这条 Blender 批渲染任务不存在或已清理。');
    return c.json(job as unknown as Record<string, unknown>);
  });

  // ── PRD 52：真实地点群研实景采集、本地素材上传与人工归类 ──────────────────
  const ScoutJobBody = z
    .object({
      query: z.string().max(200).optional(),
      placeIds: z.array(z.string().min(1).max(80)).max(30).optional(),
      includeVideo: z.boolean().optional(),
      videoUrls: z.array(z.string().url().max(2048)).max(10).optional(),
      maxImagesPerPlace: z.number().int().min(1).max(20).optional(),
      maxCostCny: z.number().min(0).max(50).optional(),
    })
    .strict();

  app.post('/v1/creative/worlds/:dossierId/scout/upload', async (c) => {
    const account = c.get('accountId');
    const dossier = c.req.param('dossierId');
    const form = await c.req.formData().catch(() => null);
    if (!form) throw new ApiFailure('INVALID_INPUT', 400, '请使用 multipart/form-data 上传照片或视频（字段名 files）。');
    const rawFiles = form.getAll('files');
    const uploaded: { name: string; bytes: Uint8Array }[] = [];
    for (const entry of rawFiles) {
      if (entry && typeof entry === 'object' && 'arrayBuffer' in entry) {
        const fileObj = entry as File;
        uploaded.push({ name: fileObj.name || 'upload', bytes: new Uint8Array(await fileObj.arrayBuffer()) });
      }
    }
    const targetRaw = form.get('targetPlaceId');
    const targetPlaceId = typeof targetRaw === 'string' && targetRaw.trim() ? targetRaw.trim() : null;
    const costRaw = form.get('maxCostCny');
    let parsedCost: number | undefined;
    if (typeof costRaw === 'string' && costRaw.trim() !== '') {
      const n = Number(costRaw);
      if (!Number.isFinite(n) || n < 0 || n > 50) {
        throw new ApiFailure('INVALID_INPUT', 400, 'maxCostCny 必须是 0 到 50 之间的数字。');
      }
      parsedCost = n;
    }
    const started = await startScoutUploadJob(
      {
        db: database,
        vision: options.vault?.vision ?? null,
        ...(options.video?.ffmpegPath ? { ffmpegPath: options.video.ffmpegPath } : {}),
      },
      {
        account,
        dossier,
        files: uploaded,
        targetPlaceId,
        ...(parsedCost !== undefined ? { maxCostCny: parsedCost } : {}),
      },
    );
    return c.json(started as unknown as Record<string, unknown>, 202);
  });

  app.post('/v1/creative/worlds/:dossierId/scout/jobs', async (c) => {
    const parsed = ScoutJobBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) throw new ApiFailure('INVALID_INPUT', 400, '群研采景参数不符合要求。');
    const started = await startScoutWebJob(
      {
        db: database,
        vision: options.vault?.vision ?? null,
        ...(options.video?.ffmpegPath ? { ffmpegPath: options.video.ffmpegPath } : {}),
        ...(options.vault?.download ? { download: options.vault.download } : {}),
        ...(options.vault?.downloadFn ? { downloadFn: options.vault.downloadFn } : {}),
      },
      {
        account: c.get('accountId'),
        dossier: c.req.param('dossierId'),
        ...(parsed.data.query !== undefined ? { query: parsed.data.query } : {}),
        ...(parsed.data.placeIds !== undefined ? { placeIds: parsed.data.placeIds } : {}),
        ...(parsed.data.includeVideo !== undefined ? { includeVideo: parsed.data.includeVideo } : {}),
        ...(parsed.data.videoUrls !== undefined ? { videoUrls: parsed.data.videoUrls } : {}),
        ...(parsed.data.maxImagesPerPlace !== undefined ? { maxImagesPerPlace: parsed.data.maxImagesPerPlace } : {}),
        ...(parsed.data.maxCostCny !== undefined ? { maxCostCny: parsed.data.maxCostCny } : {}),
      },
    );
    return c.json(started as unknown as Record<string, unknown>, 202);
  });

  app.get('/v1/creative/worlds/:dossierId/scout/jobs/:jobId', (c) => {
    const job = getScoutJob(c.get('accountId'), c.req.param('dossierId'), c.req.param('jobId'));
    if (!job) throw new ApiFailure('JOB_NOT_FOUND', 404, '这条采景任务不存在或进程重启后已清理，请刷新世界查看已入库参考图。');
    return c.json(job as unknown as Record<string, unknown>);
  });

  const ScoutReassignBody = z.object({ placeId: z.string().min(1).max(80).nullable() }).strict();
  app.patch('/v1/creative/worlds/:dossierId/scout/refs/:refId', async (c) => {
    const parsed = ScoutReassignBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new ApiFailure('INVALID_INPUT', 400, '改派参考图需传 placeId（地点 ID 或 null 表示待认领）。');
    const result = await reassignScoutRef(database, {
      account: c.get('accountId'),
      dossier: c.req.param('dossierId'),
      refId: c.req.param('refId'),
      placeId: parsed.data.placeId,
    });
    return c.json(result as unknown as Record<string, unknown>);
  });

  app.delete('/v1/creative/worlds/:dossierId/scout/refs/:refId', async (c) => {
    const result = await deleteScoutRef(database, {
      account: c.get('accountId'),
      dossier: c.req.param('dossierId'),
      refId: c.req.param('refId'),
    });
    return c.json(result as unknown as Record<string, unknown>);
  });

  // ── Swarm v2 Phase B：创作台采景与考据接入（54a §4）──────────
  const requireCreativeSwarm = () => {
    if (!options.swarm) {
      throw new ApiFailure('SWARM_UNAVAILABLE', 503, '本机群研 v2 服务未启用。');
    }
    return {
      db: database,
      swarm: options.swarm,
      ...(options.swarmDriver ? { driver: options.swarmDriver } : {}),
      ...(options.evidencePack ? { evidencePack: options.evidencePack } : {}),
      ...(options.vault?.download ? { download: options.vault.download } : {}),
      ...(options.vault?.downloadFn ? { downloadFn: options.vault.downloadFn } : {}),
      ...(options.video?.ffmpegPath ? { ffmpegPath: options.video.ffmpegPath } : {}),
    };
  };

  const PlaceScoutSwarmBody = z
    .object({
      mode: z.enum(['discovery', 'supplement']).optional(),
      placeIds: z.array(z.string().min(1).max(80)).max(30).optional(),
      query: z.string().max(200).optional(),
      spaceType: z.enum(['indoor', 'outdoor', 'mixed']).optional(),
      missingAngles: z.array(z.string().min(1).max(120)).max(16).optional(),
      includeVideo: z.boolean().optional(),
      maxImagesPerPlace: z.number().int().min(4).max(16).optional(),
      maxCny: z.number().min(0.5).max(50).optional(),
      rounds: z.number().int().min(2).max(8).optional(),
      minutes: z.number().int().min(5).max(45).optional(),
      idempotencyKey: z.string().min(1).max(160).optional(),
    })
    .strict();

  app.post('/v1/creative/worlds/:dossierId/swarm/place-scout', async (c) => {
    const parsed = PlaceScoutSwarmBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) throw new ApiFailure('INVALID_INPUT', 400, '实景采景群研参数不符合要求。');
    const started = await startCreativePlaceScoutSwarm(requireCreativeSwarm(), {
      account: c.get('accountId'),
      dossier: c.req.param('dossierId'),
      ...(parsed.data.mode !== undefined ? { mode: parsed.data.mode } : {}),
      ...(parsed.data.placeIds !== undefined ? { placeIds: parsed.data.placeIds } : {}),
      ...(parsed.data.query !== undefined ? { query: parsed.data.query } : {}),
      ...(parsed.data.spaceType !== undefined ? { spaceType: parsed.data.spaceType } : {}),
      ...(parsed.data.missingAngles !== undefined ? { missingAngles: parsed.data.missingAngles } : {}),
      ...(parsed.data.includeVideo !== undefined ? { includeVideo: parsed.data.includeVideo } : {}),
      ...(parsed.data.maxImagesPerPlace !== undefined ? { maxImagesPerPlace: parsed.data.maxImagesPerPlace } : {}),
      ...(parsed.data.maxCny !== undefined ? { maxCny: parsed.data.maxCny } : {}),
      ...(parsed.data.rounds !== undefined ? { rounds: parsed.data.rounds } : {}),
      ...(parsed.data.minutes !== undefined ? { minutes: parsed.data.minutes } : {}),
      ...(parsed.data.idempotencyKey !== undefined ? { idempotencyKey: parsed.data.idempotencyKey } : {}),
    });
    return c.json(started as unknown as Record<string, unknown>, 201);
  });

  const LoreTargetBody = z
    .object({
      targetId: z.string().min(1).max(120),
      label: z.string().min(1).max(200),
      era: z.string().max(120).optional(),
      region: z.string().max(120).optional(),
      genre: z.string().max(120).optional(),
      draftClaims: z.array(z.string().min(1).max(500)).max(30).optional(),
      existingLook: z.string().max(1000).optional(),
      placeName: z.string().max(200).optional(),
    })
    .strict();

  const LoreResearchSwarmBody = z
    .object({
      mode: z.enum(['discovery', 'audit']),
      question: z.string().max(1000).optional(),
      era: z.string().max(120).optional(),
      region: z.string().max(120).optional(),
      genre: z.string().max(120).optional(),
      entityIds: z.array(z.string().min(1).max(80)).max(20).optional(),
      targets: z.array(LoreTargetBody).max(20).optional(),
      draftClaims: z.array(z.string().min(1).max(500)).max(30).optional(),
      maxCny: z.number().min(0.5).max(30).optional(),
      rounds: z.number().int().min(2).max(6).optional(),
      minutes: z.number().int().min(5).max(30).optional(),
      idempotencyKey: z.string().min(1).max(160).optional(),
    })
    .strict();

  app.post('/v1/creative/worlds/:dossierId/swarm/lore-research', async (c) => {
    const parsed = LoreResearchSwarmBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new ApiFailure('INVALID_INPUT', 400, '服化道/馆藏考据群研参数不符合要求。');
    const started = await startCreativeLoreResearchSwarm(requireCreativeSwarm(), {
      account: c.get('accountId'),
      dossier: c.req.param('dossierId'),
      mode: parsed.data.mode,
      ...(parsed.data.question !== undefined ? { question: parsed.data.question } : {}),
      ...(parsed.data.era !== undefined ? { era: parsed.data.era } : {}),
      ...(parsed.data.region !== undefined ? { region: parsed.data.region } : {}),
      ...(parsed.data.genre !== undefined ? { genre: parsed.data.genre } : {}),
      ...(parsed.data.entityIds !== undefined ? { entityIds: parsed.data.entityIds } : {}),
      ...(parsed.data.targets !== undefined ? { targets: parsed.data.targets } : {}),
      ...(parsed.data.draftClaims !== undefined ? { draftClaims: parsed.data.draftClaims } : {}),
      ...(parsed.data.maxCny !== undefined ? { maxCny: parsed.data.maxCny } : {}),
      ...(parsed.data.rounds !== undefined ? { rounds: parsed.data.rounds } : {}),
      ...(parsed.data.minutes !== undefined ? { minutes: parsed.data.minutes } : {}),
      ...(parsed.data.idempotencyKey !== undefined ? { idempotencyKey: parsed.data.idempotencyKey } : {}),
    });
    return c.json(started as unknown as Record<string, unknown>, 201);
  });

  app.get('/v1/creative/worlds/:dossierId/swarm/delegations', async (c) => {
    const result = await listCreativeSwarmDelegations(
      requireCreativeSwarm(),
      c.get('accountId'),
      c.req.param('dossierId'),
    );
    return c.json(result as unknown as Record<string, unknown>);
  });

  const ApplySwarmBody = z
    .object({
      scenario: z.enum(['creative.place_scout', 'creative.lore_research']).optional(),
      overwriteRoom: z.boolean().optional(),
      overwriteGeo: z.boolean().optional(),
      relayVideos: z.boolean().optional(),
      applyLook: z.boolean().optional(),
      version: z.number().int().positive().optional(),
    })
    .strict();

  app.post('/v1/creative/worlds/:dossierId/swarm/delegations/:delegationId/apply', async (c) => {
    const parsed = ApplySwarmBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) throw new ApiFailure('INVALID_INPUT', 400, '回写群研成果参数不符合要求。');
    const deps = requireCreativeSwarm();
    const account = c.get('accountId');
    const dossier = c.req.param('dossierId');
    const delegationId = c.req.param('delegationId');
    let scenario = parsed.data.scenario;
    if (!scenario) {
      const view = await getDelegation(database, account, delegationId);
      const ctx = (view.request as { contract?: { context?: { scenario?: unknown } } } | null)?.contract?.context;
      scenario = ctx?.scenario === 'creative.lore_research' ? 'creative.lore_research' : 'creative.place_scout';
    }
    if (scenario === 'creative.lore_research') {
      const result = await applyLoreResearchDelegation(deps, {
        account,
        dossier,
        delegationId,
        ...(parsed.data.applyLook !== undefined ? { applyLook: parsed.data.applyLook } : {}),
        ...(parsed.data.version !== undefined ? { version: parsed.data.version } : {}),
      });
      return c.json(result as unknown as Record<string, unknown>);
    }
    const result = await applyPlaceScoutDelegation(deps, {
      account,
      dossier,
      delegationId,
      ...(parsed.data.overwriteRoom !== undefined ? { overwriteRoom: parsed.data.overwriteRoom } : {}),
      ...(parsed.data.overwriteGeo !== undefined ? { overwriteGeo: parsed.data.overwriteGeo } : {}),
      ...(parsed.data.relayVideos !== undefined ? { relayVideos: parsed.data.relayVideos } : {}),
      ...(parsed.data.version !== undefined ? { version: parsed.data.version } : {}),
    });
    return c.json(result as unknown as Record<string, unknown>);
  });

  // ── MVP-3：白模与镜头（契约 §13.4）──────────────────
  app.get('/v1/creative/worlds/:dossierId/places/:placeId/whitebox', (c) =>
    database.withAccount(c.get('accountId'), async (client) => {
      const state = await loadWorld(client, c.get('accountId'), c.req.param('dossierId'));
      const placeId = c.req.param('placeId');
      const boxes = (state.document.whiteboxes ?? []) as { placeId: string; version: number; prims: unknown[]; updatedAt: string }[];
      const wanted = c.req.query('version');
      const box = wanted
        ? boxes.find((item) => item.placeId === placeId && item.version === Number(wanted))
        : boxes.filter((item) => item.placeId === placeId).sort((a, b) => a.version - b.version).at(-1);
      const body = box ?? { placeId, version: 0, prims: [], updatedAt: new Date(0).toISOString() };
      return c.json(body as Record<string, unknown>);
    }),
  );

  app.get('/v1/creative/worlds/:dossierId/works/:workId/scenes/:sceneId/shots', (c) =>
    database.withAccount(c.get('accountId'), async (client) => {
      const account = c.get('accountId');
      const dossier = c.req.param('dossierId');
      const state = await loadWorld(client, account, dossier);
      const workRow = (
        await client.query<{ document: WorkDocument }>(
          'select document from creative_work where account_id=$1 and dossier_id=$2 and work_id=$3',
          [account, dossier, c.req.param('workId')],
        )
      ).rows[0];
      const selected = await selectedVersions(client, account, dossier);
      const sceneId = c.req.param('sceneId');
      const shots = shotsOfScene(state.document, workRow?.document ?? null, c.req.param('workId'), sceneId, selected);
      const cut = ((state.document.cuts ?? []) as Record<string, unknown>[]).find(
        (item) => item.workId === c.req.param('workId') && item.sceneId === sceneId,
      );
      const takeIds = new Set(shots.map((shot) => shot.id));
      const takes = ((state.document.takes ?? []) as { shotId?: string }[]).filter((take) => takeIds.has(String(take.shotId)));
      return c.json({ shots, takes, cut: cut ?? { workId: c.req.param('workId'), sceneId, shots: [] } });
    }),
  );

  /** 前端录的白模预演：视频 + 首帧，存成资产（和出图同一套存储）。 */
  app.post('/v1/creative/worlds/:dossierId/shots/:shotId/preview', async (c) => {
    const account = c.get('accountId');
    const dossier = c.req.param('dossierId');
    const shotId = c.req.param('shotId');
    const form = await c.req.parseBody();
    const video = form.video;
    const poster = form.poster;
    if (!(video instanceof File)) throw new ApiFailure('INVALID_INPUT', 400, '要带一段预演视频（字段名 video）。');
    if (video.size > 100 * 1024 * 1024) throw new ApiFailure('TOO_LARGE', 413, '预演片段太大了（上限 100 MB）。');
    const videoBytes = new Uint8Array(await video.arrayBuffer());
    const videoMime = video.type || 'video/webm';
    let posterBytes: Uint8Array | null = null;
    let posterMime = 'image/png';
    if (poster instanceof File) {
      posterBytes = new Uint8Array(await poster.arrayBuffer());
      posterMime = poster.type || 'image/png';
    }
    const result = await database.withAccount(account, async (client) => {
      const state = await loadWorld(client, account, dossier, { lock: true });
      const list = (state.document.shots ?? []) as { id: string; preview?: unknown }[];
      const shot = list.find((item) => item.id === shotId);
      if (!shot) throw new ApiFailure('SHOT_NOT_FOUND', 404, '没有这个镜头。');
      const file = await saveImage(client, { account, dossier, bytes: videoBytes, mime: videoMime, width: null, height: null });
      const posterFile = posterBytes
        ? await saveImage(client, { account, dossier, bytes: posterBytes, mime: posterMime, width: null, height: null })
        : null;
      const previewId = `pv_${file.fileId.slice(0, 12)}`;
      (shot as { preview?: unknown }).preview = {
        previewId,
        url: file.url,
        posterUrl: posterFile?.url ?? null,
        at: new Date().toISOString(),
        mime: videoMime,
      };
      const revision = state.revision + 1;
      await client.query('update creative_world set revision=$3, document=$4::jsonb, updated_at=now() where account_id=$1 and dossier_id=$2', [
        account,
        dossier,
        revision,
        JSON.stringify(state.document),
      ]);
      // 统一推整场镜头（契约 §13.5：shots: Shot[]）
      const workId = (shot as { workId?: string }).workId ?? '';
      const sceneId = (shot as { sceneId?: string }).sceneId ?? '';
      const sceneShots = ((state.document.shots ?? []) as { workId?: string; sceneId?: string }[])
        .filter((item) => item.workId === workId && item.sceneId === sceneId)
        .sort((a, b) => Number((a as { n?: number }).n ?? 0) - Number((b as { n?: number }).n ?? 0));
      await appendEvents(client, { account, dossier }, [
        { type: 'creative.shot', data: { workId, sceneId, shots: sceneShots } },
      ]);
      return { previewId, url: file.url, posterUrl: posterFile?.url ?? null };
    });
    return c.json(result, 201);
  });

  // ── 41 第二批：素材目录树 / 详情 / 版本 / 文件夹 ──
  app.get('/v1/creative/worlds/:dossierId/asset-tree', (c) =>
    database.withAccount(c.get('accountId'), async (client) => {
      const status = c.req.query('status') === 'deleted' ? 'deleted' : 'active';
      const tree = await listAssetTree(client, { account: c.get('accountId'), dossier: c.req.param('dossierId'), status });
      return c.json(tree as unknown as Record<string, unknown>);
    }),
  );

  app.get('/v1/creative/assets/:assetId', (c) =>
    database.withAccount(c.get('accountId'), async (client) => {
      const assetId = c.req.param('assetId');
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(assetId))
        throw new ApiFailure('ASSET_NOT_FOUND', 404, '没有这份素材：id 不对。可以先用素材树按名字找。');
      const dossier = await assetDossier(client, c.get('accountId'), assetId);
      const detail = await getAssetDetail(client, { account: c.get('accountId'), dossier, assetId });
      return c.json(detail as unknown as Record<string, unknown>);
    }),
  );

  app.put('/v1/creative/assets/:assetId/current', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { versionId?: unknown };
    if (typeof body.versionId !== 'string') throw new ApiFailure('INVALID_INPUT', 400, '要指定版本。');
    await database.withAccount(c.get('accountId'), async (client) => {
      const dossier = await assetDossier(client, c.get('accountId'), c.req.param('assetId'));
      await setCurrentVersion(client, { dossier, assetId: c.req.param('assetId'), versionId: body.versionId as string });
      await syncPersonSelectionFromAsset(client, { dossier, assetId: c.req.param('assetId'), versionId: body.versionId as string });
    });
    return c.json({ ok: true });
  });

  app.patch('/v1/creative/assets/:assetId', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { name?: unknown; folderId?: unknown };
    await database.withAccount(c.get('accountId'), async (client) => {
      const dossier = await assetDossier(client, c.get('accountId'), c.req.param('assetId'));
      try {
        await renameAsset(client, {
          dossier,
          assetId: c.req.param('assetId'),
          ...(typeof body.name === 'string' ? { name: body.name } : {}),
          ...(typeof body.folderId === 'string' ? { folderId: body.folderId } : {}),
        });
      } catch (error) {
        throw new ApiFailure((error as { code?: string }).code ?? 'INVALID_INPUT', ((error as { status?: number }).status ?? 400) as never, (error as Error).message);
      }
    });
    return c.json({ ok: true });
  });

  app.delete('/v1/creative/assets/:assetId', async (c) => {
    const force = c.req.query('force') === '1';
    const result = await database.withAccount(c.get('accountId'), async (client) => {
      const dossier = await assetDossier(client, c.get('accountId'), c.req.param('assetId'));
      const blocked = await softDeleteAsset(client, c.req.param('assetId'), force);
      return { dossier, blocked };
    });
    if (result.blocked) return c.json({ code: 'ASSET_IN_USE', message: '这份素材还在用，先解除引用或带 force=1。', details: { refs: result.blocked.refs } }, 409);
    return c.body(null, 204);
  });

  app.post('/v1/creative/assets/:assetId/restore', async (c) => {
    try {
      await database.withAccount(c.get('accountId'), async (client) => {
        await assetDossier(client, c.get('accountId'), c.req.param('assetId'));
        await restoreAsset(client, c.req.param('assetId'));
      });
    } catch (error) {
      throw new ApiFailure(
        (error as { code?: string }).code ?? 'INVALID_INPUT',
        ((error as { status?: number }).status ?? 400) as never,
        (error as Error).message,
      );
    }
    return c.json({ ok: true });
  });

  app.post('/v1/creative/worlds/:dossierId/folders', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { parentId?: unknown; label?: unknown };
    if (typeof body.label !== 'string') throw new ApiFailure('INVALID_INPUT', 400, '文件夹要有名字。');
    const folder = await database.withAccount(c.get('accountId'), async (client) => {
      try {
        return await createAssetFolder(client, {
          dossier: c.req.param('dossierId'),
          parentId: typeof body.parentId === 'string' ? body.parentId : null,
          label: body.label as string,
        });
      } catch (error) {
        throw new ApiFailure((error as { code?: string }).code ?? 'INVALID_INPUT', ((error as { status?: number }).status ?? 400) as never, (error as Error).message);
      }
    });
    return c.json(folder as unknown as Record<string, unknown>, 201);
  });

  // ── 素材库（用户 2026-11-14）：集中列出历史素材、删除前查引用、删除记操作 ──
  app.get('/v1/creative/asset-library', (c) =>
    database.withAccount(c.get('accountId'), async (client) => {
      const kind = c.req.query('kind');
      const items = await listLibrary(client, c.get('accountId'), {
        ...(c.req.query('dossierId') ? { dossierId: c.req.query('dossierId') } : {}),
        ...(kind === 'image' || kind === 'text' ? { kind } : {}),
      });
      return c.json({ items });
    }),
  );
  app.get('/v1/creative/asset-library/log', (c) =>
    database.withAccount(c.get('accountId'), async (client) => {
      const rows = (
        await client.query(
          'select asset_kind, asset_id, action, actor, dossier_id, detail, at from creative_asset_log where account_id=$1 order by at desc limit 200',
          [c.get('accountId')],
        )
      ).rows;
      return c.json({ log: rows });
    }),
  );
  app.delete('/v1/creative/asset-library/:kind/:id', async (c) => {
    const kind = c.req.param('kind') === 'text' ? 'text' : 'image';
    const force = c.req.query('force') === '1';
    let result;
    try {
      result = await database.withAccount(c.get('accountId'), (client) =>
        deleteLibraryItem(client, { account: c.get('accountId'), kind, id: c.req.param('id'), force, actor: 'user' }),
      );
    } catch (error) {
      console.error(JSON.stringify({ code: 'ASSET_DELETE_FAILED', message: String((error as Error)?.message ?? error).slice(0, 200) }));
      throw new ApiFailure('ASSET_DELETE_FAILED', 422, String((error as Error)?.message ?? error).slice(0, 200));
    }
    if (!result.ok) return c.json({ code: 'ASSET_IN_USE', message: result.message, references: result.references }, 409);
    return c.json({ ok: true, removed: result.removed });
  });

  // ── 素材浏览器（契约 §14.8）──────────────────
  app.post('/v1/creative/browser/open', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const url = typeof body?.url === 'string' ? body.url : '';
    if (!/^https?:\/\//.test(url)) throw new ApiFailure('INVALID_INPUT', 400, '要一个 http(s) 链接。');
    const result = await openBrowser(options.browser ?? {}, url);
    return c.json(result);
  });
  app.get('/v1/creative/browser/sites', async (c) => c.json(await listSites(options.browser ?? {})));
  app.delete('/v1/creative/browser/sites/:domain', async (c) =>
    c.json(await clearSites(options.browser ?? {}, c.req.param('domain'))),
  );
  app.delete('/v1/creative/browser/sites', async (c) => c.json(await clearSites(options.browser ?? {})));

  // ── MVP-3 3B：出片候选、选用、拼片（契约 §13.9）──────────────────
  const TakeBody = z
    .object({
      resolution: z.enum(['480p', '720p']).optional(),
      durationSec: z.number().int().min(4).max(10).optional(),
      note: z.string().max(300).optional(),
      draftTakeId: z.string().min(1).max(64).optional(),
    })
    .strict();

  app.get('/v1/creative/worlds/:dossierId/shots/:shotId/take-refs', (c) =>
    database.withAccount(c.get('accountId'), async (client) => {
      const refs = await getShotTakeRefs(client, c.get('accountId'), c.req.param('dossierId'), c.req.param('shotId'));
      return c.json(refs as unknown as Record<string, unknown>);
    }),
  );

  app.post('/v1/creative/worlds/:dossierId/shots/:shotId/takes', async (c) => {
    const account = c.get('accountId');
    const dossier = c.req.param('dossierId');
    const shotId = c.req.param('shotId');
    let takeId: string | null = null;
    const response = await mutate(c, database, TakeBody, async (client, input) => {
      const take = await startTake(client, account, dossier, shotId, {
        ...(input.resolution ? { resolution: input.resolution } : {}),
        ...(input.durationSec ? { durationSec: input.durationSec } : {}),
        ...(input.note ? { note: input.note } : {}),
        ...(input.draftTakeId ? { draftTakeId: input.draftTakeId } : {}),
      });
      takeId = take.id;
      return { status: 201, body: take as unknown as JsonValue };
    });
    const started = takeId as string | null;
    if (started)
      void runTake({ db: database, ...(options.video ? options.video : {}) }, account, dossier, started).catch((error) => {
        console.error(JSON.stringify({ code: 'CREATIVE_TAKE_FAILED', message: String((error as Error)?.message ?? error).slice(0, 200) }));
      });
    return response;
  });

  app.post('/v1/creative/worlds/:dossierId/takes/:takeId/retry', async (c) => {
    const account = c.get('accountId');
    const dossier = c.req.param('dossierId');
    const takeId = c.req.param('takeId');
    const response = await mutate(c, database, z.object({}).strict(), async () => ({ status: 200, body: { retried: true } as JsonValue }));
    void runTake({ db: database, ...(options.video ? options.video : {}) }, account, dossier, takeId).catch(() => undefined);
    return response;
  });

  app.put('/v1/creative/worlds/:dossierId/shots/:shotId/selected', (c) =>
    mutate(c, database, z.object({ takeId: z.string().min(1).max(64).nullable() }).strict(), async (client, input) => {
      const shots: unknown = await selectTake(client, c.get('accountId'), c.req.param('dossierId'), c.req.param('shotId'), input.takeId);
      return { status: 200, body: shots as JsonValue };
    }),
  );

  app.post('/v1/creative/worlds/:dossierId/scenes/:sceneId/cut', async (c) => {
    const account = c.get('accountId');
    const dossier = c.req.param('dossierId');
    const sceneId = c.req.param('sceneId');
    const state = await database.withAccount(account, (client) => loadWorld(client, account, dossier));
    const shot = ((state.document.shots ?? []) as { sceneId?: string; workId?: string }[]).find((item) => item.sceneId === sceneId);
    if (!shot?.workId) throw new ApiFailure('SHOT_NOT_FOUND', 404, '这一场还没有镜头。');
    const cut = await cutScene({ db: database, ...(options.video ? options.video : {}) }, account, dossier, shot.workId, sceneId);
    return c.json(cut as unknown as Record<string, unknown>);
  });

  // ── MVP-2：人物形象（契约 §12.3）──────────────────
  app.get('/v1/creative/worlds/:dossierId/entities/:entityId/asset', (c) =>
    database.withAccount(c.get('accountId'), async (client) => {
      const body: unknown = await readAsset(client, c.get('accountId'), c.req.param('dossierId'), c.req.param('entityId'));
      return c.json(body as Record<string, unknown>);
    }),
  );

  app.post('/v1/creative/worlds/:dossierId/entities/:entityId/asset/versions', async (c) => {
    const account = c.get('accountId');
    const dossier = c.req.param('dossierId');
    const entityId = c.req.param('entityId');
    let started: { versionId: string; views?: ('portrait' | 'front' | 'side' | 'back')[] } | null = null;
    const response = await mutate(c, database, AssetVersionBody, async (client, input) => {
      const result = await startAssetVersion(client, account, dossier, entityId, {
        ...(input.views ? { views: input.views } : {}),
        ...(input.note ? { note: input.note } : {}),
        ...(input.from ? { from: input.from } : {}),
      });
      started = { versionId: result.version.id, ...(input.views ? { views: input.views } : {}) };
      return { status: 201, body: { asset: result.asset, version: result.version } as unknown as JsonValue };
    });
    const job = started as { versionId: string; views?: ('portrait' | 'front' | 'side' | 'back')[] } | null;
    if (job)
      void runAssetVersion({ db: database, ...(options.imageProvider ? { provider: options.imageProvider } : {}) }, account, dossier, entityId, job.versionId, {
        ...(job.views ? { views: job.views } : {}),
      }).catch((error) => {
        console.error(JSON.stringify({ code: 'CREATIVE_ASSET_FAILED', message: String((error as Error)?.message ?? error).slice(0, 200) }));
      });
    return response;
  });

  app.post('/v1/creative/worlds/:dossierId/entities/:entityId/asset/versions/:versionId/retry', async (c) => {
    const account = c.get('accountId');
    const dossier = c.req.param('dossierId');
    const entityId = c.req.param('entityId');
    const versionId = c.req.param('versionId');
    const response = await mutate(c, database, z.object({}).strict(), async () => ({ status: 200, body: { retried: true } as JsonValue }));
    void retryUnsaved({ db: database, ...(options.imageProvider ? { provider: options.imageProvider } : {}) }, account, dossier, entityId, versionId).catch(
      () => undefined,
    );
    return response;
  });

  app.post('/v1/creative/worlds/:dossierId/entities/:entityId/asset/versions/:versionId/stop', (c) =>
    database.withAccount(c.get('accountId'), async (client) => {
      const body: unknown = await stopAssetVersion(
        client,
        c.get('accountId'),
        c.req.param('dossierId'),
        c.req.param('entityId'),
        c.req.param('versionId'),
      );
      return c.json(body as Record<string, unknown>);
    }),
  );

  app.put('/v1/creative/worlds/:dossierId/entities/:entityId/asset/selected', (c) =>
    mutate(c, database, AssetSelectedBody, async (client, input) => {
      const body: unknown = await selectVersion(
        client,
        c.get('accountId'),
        c.req.param('dossierId'),
        c.req.param('entityId'),
        input.versionId,
      );
      return { status: 200, body: body as JsonValue };
    }),
  );

  /** 图片文件：带登录校验；?download=1 给原图下载。 */
  app.get('/v1/creative/assets/files/:fileId', (c) =>
    database.withAccount(c.get('accountId'), async (client) => {
      const file = await readImage(client, { account: c.get('accountId'), fileId: c.req.param('fileId') });
      const download = c.req.query('download') === '1';
      let disposition: string | undefined;
      if (download) {
        const fileId = c.req.param('fileId');
        const info = await describeFile(client, c.get('accountId'), fileId);
        const ext = file.mime === 'image/jpeg' ? 'jpg' : file.mime === 'image/png' ? 'png' : file.mime === 'video/mp4' ? 'mp4' : 'webp';
        let name = `image-${fileId.slice(0, 8)}`;
        if (file.mime === 'video/mp4') {
          const videoInfo = await describeVideoFile(client, c.get('accountId'), fileId);
          if (videoInfo) name = videoInfo;
        } else if (info) {
          const entity = (
            await client.query<{ name: string }>(
              "select item->>'name' name from creative_world, jsonb_array_elements(document->'entities') item where dossier_id=$1 and item->>'id'=$2",
              [info.dossierId, info.entityId],
            )
          ).rows[0]?.name;
          const viewLabel: Record<string, string> = { portrait: '立绘', front: '正面', side: '侧面', back: '背面' };
          name = `${entity ?? '人物'}-${viewLabel[info.view] ?? info.view}-第${info.versionN}版`;
        }
        const ascii = `${fileId.slice(0, 8)}.${ext}`;
        disposition = `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(`${name}.${ext}`)}`;
      }
      return c.body(new Uint8Array(file.bytes), 200, {
        'content-type': file.mime,
        'cache-control': 'private, max-age=31536000, immutable',
        ...(disposition ? { 'content-disposition': disposition } : {}),
      });
    }),
  );

  /** 1D：提议采纳以后看板上的样子（只算不落库，按提议+修订缓存）。 */
  app.get('/v1/creative/worlds/:dossierId/proposals/:proposalId/preview', (c) =>
    database.withAccount(c.get('accountId'), async (client) => {
      const workId = c.req.query('workId') ?? null;
      const body: unknown = await previewOf(
        client,
        c.get('accountId'),
        c.req.param('dossierId'),
        c.req.param('proposalId'),
        workId,
      );
      return c.json(body as Record<string, unknown>);
    }),
  );

  /** 29 号：让模型判自然语言规则（结果标「疑似」，按事件指纹缓存，不重复花钱）。 */
  app.post('/v1/creative/worlds/:dossierId/rules/judge', async (c) => {
    const account = c.get('accountId');
    const dossier = c.req.param('dossierId');
    const result = await judgeRules(database, options.ruleJudge ?? {}, account, dossier);
    const rechecked = await database.withAccount(account, (client) => recheck(client, account, dossier));
    return c.json({
      judged: result.judged,
      skipped: result.skipped,
      cost: result.cost,
      check: rechecked.check,
    } as unknown as Record<string, unknown>);
  });

  /** 按作品看：它实际用的设定组合（check 也按组合算）。 */
  app.get('/v1/creative/worlds/:dossierId/works/:workId/effective', (c) =>
    database.withAccount(c.get('accountId'), async (client) => {
      const body = await readEffectiveSnapshot(client, c.get('accountId'), c.req.param('dossierId'), c.req.param('workId'));
      return c.json(body);
    }),
  );

  /** 设定顾问：一句话提一条设定（加人物、加规则……），先自己跑硬检查再交。 */
  app.post('/v1/creative/worlds/:dossierId/advisor', (c) =>
    mutate(c, database, AdvisorBody, async (client, input) => {
      const result = await advise(client, c.get('accountId'), c.req.param('dossierId'), options.advisor ?? {}, input.query, input.workId ? { workId: input.workId } : {});
      return {
        status: 200,
        body: {
          proposals: result.proposals,
          cost: result.cost,
          ...(result.declined ? { declined: result.declined } : {}),
        } as unknown as JsonValue,
      };
    }),
  );

  /** 待确认提议分页（1B 提议多，单独取）。 */
  app.get('/v1/creative/worlds/:dossierId/proposals', (c) => {
    const parsed = ProposalsQuery.safeParse({
      ...(c.req.query('kind') ? { kind: c.req.query('kind') } : {}),
      ...(c.req.query('batchId') ? { batchId: c.req.query('batchId') } : {}),
      ...(c.req.query('doubt') ? { doubt: c.req.query('doubt') } : {}),
      ...(c.req.query('status') ? { status: c.req.query('status') } : {}),
      ...(c.req.query('cursor') ? { cursor: c.req.query('cursor') } : {}),
      ...(c.req.query('limit') ? { limit: c.req.query('limit') } : {}),
      ...(c.req.query('sort') ? { sort: c.req.query('sort') } : {}),
    });
    if (!parsed.success) throw new ApiFailure('INVALID_INPUT', 400, '筛选条件不符合要求。');
    const query = parsed.data;
    const cursor = query.cursor === undefined ? 0 : Number(query.cursor);
    const limit = query.limit === undefined ? 50 : Number(query.limit);
    if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(limit) || limit < 1)
      throw new ApiFailure('INVALID_INPUT', 400, 'cursor 和 limit 要是正整数。');
    return database.withAccount(c.get('accountId'), async (client) => {
      const page: unknown = await listProposals(client, c.get('accountId'), c.req.param('dossierId'), {
        ...(query.kind ? { kind: query.kind } : {}),
        ...(query.batchId ? { batchId: query.batchId } : {}),
        ...(query.doubt ? { doubt: query.doubt === 'true' } : {}),
        ...(query.status ? { status: query.status } : {}),
        ...(query.sort ? { sort: query.sort } : {}),
        cursor,
        limit,
      });
      return c.json(page as Record<string, unknown>);
    });
  });

  /** 存一个版本（1A 只保留，界面在 1C）。 */
  app.post('/v1/creative/worlds/:dossierId/versions', (c) =>
    mutate(c, database, VersionBody, async (client, input) => {
      const version = await saveVersion(client, c.get('accountId'), c.req.param('dossierId'), input.summary ?? '');
      return { status: 201, body: version as unknown as JsonValue };
    }),
  );

  /**
   * 事件流（契约 §3）：seq 全局递增，按 after= 续订；心跳 15 秒一次。
   * 先取快照拿 cursor，再从这里订阅；跳号就重取快照。
   */
  app.get('/v1/creative/worlds/:dossierId/stream', (c) => {
    const account = c.get('accountId');
    const dossier = c.req.param('dossierId');
    let cursor = Number(c.req.query('after') ?? 0);
    if (!Number.isFinite(cursor) || cursor < 0) cursor = 0;
    const started = Date.now();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        let closed = false;
        const push = (payload: unknown) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
          } catch {
            closed = true;
          }
        };
        const finish = () => {
          if (closed) return;
          closed = true;
          clearInterval(tick);
          clearInterval(beat);
          try {
            controller.close();
          } catch {
            /* 已经关了 */
          }
        };
        const tick = setInterval(() => {
          void (async () => {
            if (closed) return;
            if (Date.now() - started > 30 * 60_000) return finish();
            const events = await database.withAccountSnapshot(account, (client) =>
              readEvents(client, { account, dossier, after: cursor }),
            ).catch(() => null);
            if (!events) return;
            for (const event of events) {
              cursor = Math.max(cursor, event.seq);
              push(event);
            }
          })();
        }, 400);
        const beat = setInterval(() => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(': ping\n\n'));
          } catch {
            closed = true;
          }
        }, 15_000);
        c.req.raw.signal.addEventListener('abort', finish);
      },
    });
    return new Response(stream, {
      headers: {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      },
    });
  });
}

