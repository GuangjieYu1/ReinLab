import { z } from "zod";
import type { Hono } from "hono";
import type { Database } from "../db/database";
import { mutate, type ApiEnv } from "./context";
import { ApiFailure } from "./errors";
import {
  buildDelegationResult,
  confirmDelegation,
  createDelegation,
  decideDelegation,
  dispatchDelegation,
  getDelegation,
  listDelegations,
} from "../swarm/delegation";
import { validateSwarmContract } from "../swarm/contract";
import { draftSwarmContract } from "../swarm/contract-drafter";
import { Bench, type SwarmAssetKind } from "@reinlab/contracts";
import type { SwarmDriver } from "../swarm/driver";
import { createDossier, noteToDossier } from "../dossier/service";
import { MIN_MINUTES, MIN_ROUNDS, type SwarmService } from "../swarm/service";
import type { KernelService } from "../kernel/service";
import type { ModelService } from "../curriculum/models";
import type { ExploreStorage } from "../explore/refs";
import { readPlan, type OpsOutcome } from "../explore/service";
import {
  applyBriefToExplorePlan,
  normalizeExploreSwarmBrief,
  type ExploreSwarmBrief,
} from "../explore/swarm-brief";
import {
  applyContractResultToExplorePlan,
  buildExploreSwarmContract,
  extractBriefFromContractResult,
  formatExplorePlanSummary,
  type ExploreSupplementDimension,
  type ExploreSwarmBriefV2,
  type ExploreSwarmMode,
} from "../explore/swarm-contract";
import { readManifest } from "../swarm/archive";

const EXPLORE_NUDGE_PROMPT =
  "需求已在探索台全部确认完毕，请不要再追问，现在立刻调用计划工具提交结构化研究计划，我们马上确认放行开始多路检索。";
const EXPLORE_WAKE_TEXT =
  "@lead 计划已确认放行，请立刻派出最多 3 路研究员并行检索（官方规则与国内气象 / 实拍机位与可抓取实景图 / 坐标与光影几何），目标 6–10 分钟收尾。";
const EXPLORE_FINISH_TEXT =
  "已收集足够的拍摄机位、国内气象核验与来源链接，请立刻收尾并产出最终报告，未查到的项目直接写入未查到清单。";
const CLARIFY_NUDGE_LIMIT = 2;
const CLARIFY_NUDGE_AFTER_MS = 25_000;
const CLARIFY_NUDGE_GAP_MS = 50_000;
const EXPLORE_AUTO_FINISH_FAST_MS = 6 * 60_000;
const EXPLORE_AUTO_FINISH_FALLBACK_MS = 10 * 60_000;
const POLLER_INTERVAL_MS = 8_000;
const POLLER_MAX_MS = 20 * 60_000;
const SWARM_TERMINAL_STATES = new Set(["done", "partial", "unresolved", "failed", "cancelled", "paused"]);

/** 参照课程台 curriculum/swarm.ts：探索台委托的自动放行 / 有限补催 / 唤醒 / 自动收尾 / 导演简报状态（按 runId 进程内追踪）。 */
type AutoDriveState = {
  confirmedPlanVersion: number;
  clarifyNudges: number;
  lastNudgeAtMs: number;
  wakeCount: number;
  finishRequested: boolean;
  briefRequested: boolean;
};

export type DelegationApiExtras = {
  models?: ModelService;
  exploreStorage?: ExploreStorage;
  publishExplore?: (account: string, outcome: OpsOutcome) => void;
  driver?: SwarmDriver;
  draftContractLlm?: (
    input: { system: string; user: string; maxTokens?: number },
    context?: import("../research/magpie").MagpieChatContext,
  ) => Promise<{ json: unknown }>;
};

export type ExploreSwarmBridge = {
  start: (input: {
    account: string;
    dossierId: string;
    question?: string;
    mode?: ExploreSwarmMode | "custom";
    customMode?: "discovery" | "audit" | "supplement";
    assetKinds?: SwarmAssetKind[];
    maxCny?: number;
    minutes?: number;
    stopIds?: string[];
    missingDimensions?: ExploreSupplementDimension[];
    weatherFallback?: boolean;
    background?: string;
    expected?: string;
    constraints?: string;
    idempotencyKey?: string;
  }) => Promise<{
    delegationId: string;
    researchDossierId: string;
    runId: string;
    state: string;
    driverVersion?: number;
    mode?: ExploreSwarmMode | "custom";
    contractSource?: "preset" | "magpie" | "deterministic";
  }>;
  status: (input: { account: string; dossierId: string; delegationId?: string }) => Promise<{
    items: Array<{
      id: string;
      state: string;
      question: string;
      runId: string | null;
      researchDossierId: string | null;
      createdAt: string;
      driverVersion?: number;
      mode?: ExploreSwarmMode | null;
      lanes?: import("@reinlab/contracts").Lane[];
      targetsExamined?: number;
      targetsMet?: number;
      targetsTotal?: number;
      archiveState?: "pending" | "published" | "failed";
      claimsCount?: number;
      evidenceCount?: number;
      runState?: string | null;
      brief?: ExploreSwarmBriefV2 | null;
      contractData?: unknown;
      schemaErrors?: string[];
      reportExcerpt?: string | null;
    }>;
  }>;
};

/** 跨台委托（契约 §6）。首个源台：探索台（exploration）。 */
export function registerDelegationApi(
  app: Hono<ApiEnv>,
  db: Database,
  swarm: SwarmService,
  kernel?: KernelService,
  extras?: DelegationApiExtras,
): ExploreSwarmBridge {
  const driveState = new Map<string, AutoDriveState>();
  const confirming = new Set<string>();
  const briefLocks = new Map<string, Promise<ExploreSwarmBrief>>();
  const pollers = new Map<string, { timer: NodeJS.Timeout; startedAt: number; busy: boolean }>();
  const getDrive = (runId: string): AutoDriveState => {
    let st = driveState.get(runId);
    if (!st) {
      st = {
        confirmedPlanVersion: 0,
        clarifyNudges: 0,
        lastNudgeAtMs: 0,
        wakeCount: 0,
        finishRequested: false,
        briefRequested: false,
      };
      driveState.set(runId, st);
    }
    return st;
  };
  const buildPlanSummary = async (account: string, dossierId: string): Promise<string> => {
    try {
      const bundle = await db.withAccount(account, (client) => readPlan(client, account, dossierId));
      return formatExplorePlanSummary(bundle.plan);
    } catch {
      return "";
    }
  };
  const contractModeOf = (req: Record<string, unknown> | null | undefined): ExploreSwarmMode | null => {
    const mode = (req?.contract as { mode?: unknown } | undefined)?.mode;
    return mode === "discovery" || mode === "audit" || mode === "supplement" ? mode : null;
  };
  const stopNamesMap = async (account: string, dossierId: string): Promise<Map<string, string>> => {
    try {
      const bundle = await db.withAccount(account, (client) => readPlan(client, account, dossierId));
      return new Map(bundle.plan.stops.map((s) => [s.id, s.name]));
    } catch {
      return new Map();
    }
  };
  const latestSwarmTranscript = async (account: string, runId: string): Promise<string> => {
    try {
      return await db.withAccountSnapshot(account, async (client) => {
        const row = (
          await client.query(
            `select string_agg(elem->>'text', E'\n') as txt
               from event e,
                    jsonb_array_elements(coalesce(e.payload->'message'->'content', '[]'::jsonb)) as elem
              where e.account_id=$1 and e.run_id=$2 and e.action='assistant/message'
                and elem->>'type' = 'text'
              group by e.seq
              order by sum(length(elem->>'text')) desc
              limit 1`,
            [account, runId],
          )
        ).rows[0];
        const txt = typeof row?.txt === "string" ? row.txt.trim() : "";
        return txt.length >= 600 ? txt : "";
      });
    } catch {
      return "";
    }
  };
  const ensureExploreBrief = async (
    account: string,
    delegationId: string,
    force = false,
  ): Promise<ExploreSwarmBrief> => {
    const lockKey = `${account}:${delegationId}`;
    const inFlight = briefLocks.get(lockKey);
    if (inFlight && !force) return inFlight;

    const job = (async () => {
      const item = await getDelegation(db, account, delegationId);
      if (!item.runId) throw new ApiFailure("DELEGATION_NOT_RUNNING", 400, "这份委托还没启动群研。");
      const snap = await swarm.snapshot(account, item.runId, {
        readOnly: (item.driverVersion ?? 0) >= 2,
      });
      const cached = (item.result as { brief?: ExploreSwarmBrief } | null)?.brief;
      if (
        !force &&
        cached &&
        Array.isArray(cached.spots) &&
        cached.spots.length > 0 &&
        (SWARM_TERMINAL_STATES.has(snap.run.state) ||
          (cached.claimsTotal === snap.claims.length && cached.evidenceTotal === snap.evidence.length))
      ) {
        return cached;
      }
      const transcriptText =
        snap.claims.length < 5 ? await latestSwarmTranscript(account, item.runId) : "";
      if (snap.claims.length === 0 && !snap.report && !transcriptText) {
        throw new ApiFailure("BRIEF_NOT_READY", 409, "群研还在收集首轮结论，稍等出现核实条目或成稿后再生成导演简报。");
      }
      if (!extras?.models) {
        throw new ApiFailure("MODELS_UNAVAILABLE", 503, "未配置综合简报模型通道。");
      }
      const planSummary = await buildPlanSummary(account, item.fromDossierId);
      const question = String((item.request as { question?: unknown })?.question ?? "");
      const brief = await normalizeExploreSwarmBrief({
        models: extras.models,
        accountId: account,
        snapshot: snap,
        question,
        planSummary,
        ...(transcriptText ? { transcriptText } : {}),
      });
      // v2 的 result_ref 只由发布事务写入；简报生成不得覆盖引用。
      if ((item.driverVersion ?? 0) >= 2) return brief;
      await db.withAccount(account, async (client) => {
        const row = (
          await client.query("select result_ref from delegation where account_id=$1 and id=$2 for update", [
            account,
            delegationId,
          ])
        ).rows[0];
        let existing: Record<string, unknown> = {};
        if (row?.result_ref) {
          if (typeof row.result_ref === "object") existing = row.result_ref as Record<string, unknown>;
          else {
            try {
              existing = JSON.parse(String(row.result_ref)) as Record<string, unknown>;
            } catch {
              existing = {};
            }
          }
        }
        const merged = { ...existing, brief };
        await client.query("update delegation set result_ref=$3 where account_id=$1 and id=$2", [
          account,
          delegationId,
          JSON.stringify(merged),
        ]);
      });
      return brief;
    })();

    briefLocks.set(lockKey, job);
    try {
      return await job;
    } finally {
      if (briefLocks.get(lockKey) === job) briefLocks.delete(lockKey);
    }
  };
  const latestKernelEvent = async (account: string, runId: string): Promise<{ action: string; ageMs: number }> => {
    return db.withAccountSnapshot(account, async (client) => {
      const row = (
        await client.query(
          `select action, extract(epoch from (now() - at)) * 1000 as age_ms
             from event where account_id=$1 and run_id=$2 order by seq desc limit 1`,
          [account, runId],
        )
      ).rows[0];
      return {
        action: typeof row?.action === "string" ? row.action : "",
        ageMs: Number.isFinite(Number(row?.age_ms)) ? Number(row.age_ms) : 0,
      };
    });
  };
  /** 参照课程台 pollScout：探索台委托在轮询快照时自动确认计划、有限补催、唤醒首轮检索。 */
  const driveExploreRun = async (
    account: string,
    runId: string,
    snapshot: Awaited<ReturnType<SwarmService["snapshot"]>>,
    createdAt: string,
  ) => {
    // v2 运行由 SwarmDriver 唯一驱动：旧探索自动放行/补催/唤醒/收尾绝不插手。
    if ((snapshot.run.driverVersion ?? 0) >= 2) return;
    const st = getDrive(runId);
    const planVersion = snapshot.plan?.version ?? snapshot.run.planVersion;
    const latest = await latestKernelEvent(account, runId).catch(() => ({ action: "", ageMs: 0 }));
    const latestAction = latest.action;
    // turn/end 后留 6 秒给容器落盘释放 session 锁，避免 1.7s 立刻 resumeSession 触发 KERNEL_SESSION_RESTORE_FAILED。
    const turnSettled = latestAction === "turn/end" && latest.ageMs >= 6_000;
    // clarifying 阶段 swarm_run.started_at 为空，必须回退到委托创建时间（与课程台一致）。
    const startedMs = Date.parse(snapshot.run.startedAt ?? createdAt);

    if (
      snapshot.run.state === "awaiting_confirm" &&
      planVersion > 0 &&
      planVersion > st.confirmedPlanVersion &&
      snapshot.plan?.version === planVersion &&
      turnSettled &&
      (!kernel || !kernel.isLive(runId))
    ) {
      const lockKey = `${account}:${runId}:${planVersion}`;
      if (!confirming.has(lockKey)) {
        confirming.add(lockKey);
        try {
          if (st.confirmedPlanVersion < planVersion) {
            await swarm.confirmPlan(account, runId, {
              planVersion,
              limits: { rounds: MIN_ROUNDS, minutes: MIN_MINUTES },
            });
            st.confirmedPlanVersion = planVersion;
          }
        } catch {
          // 已被确认或版本更新时不阻断轮询
        } finally {
          confirming.delete(lockKey);
        }
      }
    }

    if (
      snapshot.run.state === "clarifying" &&
      planVersion === 0 &&
      st.clarifyNudges < CLARIFY_NUDGE_LIMIT &&
      turnSettled &&
      kernel &&
      !kernel.isLive(runId)
    ) {
      const now = Date.now();
      const sinceNudge = st.lastNudgeAtMs ? now - st.lastNudgeAtMs : Number.POSITIVE_INFINITY;
      if (
        Number.isFinite(startedMs) &&
        now - startedMs > CLARIFY_NUDGE_AFTER_MS &&
        sinceNudge > CLARIFY_NUDGE_GAP_MS
      ) {
        try {
          // 若旧澄清会话久等被标成 interrupted，先恢复为 waiting 再补催提交计划，并关闭冗余提问卡。
          await db.withAccount(account, async (client) => {
            await client.query(
              `update run set state='waiting' where account_id=$1 and id=$2 and state='interrupted'`,
              [account, runId],
            );
            await client.query(
              `update approval set state='approved', decided_at=coalesce(decided_at, now()), decided_scope='once'
                where account_id=$1 and run_id=$2 and kind='question' and state='pending'`,
              [account, runId],
            );
          });
          await kernel.submit(account, runId, { mode: "swarm", prompt: EXPLORE_NUDGE_PROMPT });
          st.clarifyNudges += 1;
          st.lastNudgeAtMs = now;
        } catch {
          // 忽略偶发补催冲突
        }
      }
    }

    if (
      snapshot.run.state === "running" &&
      st.confirmedPlanVersion > 0 &&
      st.wakeCount < 1 &&
      snapshot.members.length <= 1 &&
      snapshot.tasks.length === 0 &&
      latestAction === "turn/end" &&
      (!kernel || !kernel.isLive(runId))
    ) {
      if (Number.isFinite(startedMs) && Date.now() - startedMs > 30_000) {
        try {
          await swarm.createPost(account, runId, { col: "question", text: EXPLORE_WAKE_TEXT });
          st.wakeCount += 1;
        } catch {
          // 留言失败不影响快照投影
        }
      }
    }

    // 轻量探索群研自动收尾：跑满 6 分钟且已有 ≥10 结论+≥10 证据，或跑满 10 分钟且已有 ≥5 结论，或临近上限时自动触发 finish。
    if (
      (snapshot.run.state === "running" || snapshot.run.state === "near_limit") &&
      !st.finishRequested
    ) {
      const elapsedMs = Number.isFinite(startedMs) ? Date.now() - startedMs : 0;
      const shouldAutoFinish =
        snapshot.run.state === "near_limit" ||
        (elapsedMs >= EXPLORE_AUTO_FINISH_FAST_MS &&
          snapshot.claims.length >= 10 &&
          snapshot.evidence.length >= 10) ||
        (elapsedMs >= EXPLORE_AUTO_FINISH_FALLBACK_MS && snapshot.claims.length >= 5);
      if (shouldAutoFinish) {
        try {
          await swarm.createIntervention(account, runId, { kind: "finish", text: EXPLORE_FINISH_TEXT });
          st.finishRequested = true;
        } catch {
          // 收尾干预失败时下一拍再试
        }
      }
    }
  };

  /** 参照课程台 ensurePoller：探索台委托启动后在后台持续推进自动放行与结果卡刷新，不依赖页面常驻。 */
  const clearPoller = (key: string) => {
    const cur = pollers.get(key);
    if (cur) {
      clearInterval(cur.timer);
      pollers.delete(key);
    }
  };
  const ensurePoller = (account: string, delegationId: string) => {
    const key = `${account}:${delegationId}`;
    if (pollers.has(key)) return;
    const startedAt = Date.now();
    const entry = { timer: null as unknown as NodeJS.Timeout, startedAt, busy: false };
    entry.timer = setInterval(() => {
      if (entry.busy) return;
      entry.busy = true;
      void (async () => {
        try {
          if (Date.now() - startedAt > POLLER_MAX_MS) {
            clearPoller(key);
            return;
          }
          const item = await getDelegation(db, account, delegationId).catch(() => null);
          if (!item?.runId || item.fromBench !== "exploration") {
            clearPoller(key);
            return;
          }
          if ((item.driverVersion ?? 0) >= 2) {
            clearPoller(key);
            return;
          }
          const snap = await swarm.snapshot(account, item.runId).catch(() => null);
          if (!snap) return;
          if ((snap.run.driverVersion ?? 0) >= 2) {
            clearPoller(key);
            return;
          }
          await driveExploreRun(account, item.runId, snap, item.createdAt);
          await refreshResultCard(db, swarm, account, item.id).catch(() => undefined);
          const after = await swarm.snapshot(account, item.runId).catch(() => snap);
          if (SWARM_TERMINAL_STATES.has(after.run.state)) {
            const st = getDrive(item.runId);
            if (!st.briefRequested && (after.claims.length > 0 || after.report?.narrative)) {
              st.briefRequested = true;
              await ensureExploreBrief(account, item.id, false).catch(() => undefined);
            }
            clearPoller(key);
          }
        } finally {
          entry.busy = false;
        }
      })();
    }, POLLER_INTERVAL_MS);
    entry.timer.unref?.();
    pollers.set(key, entry);
  };
  const Create = z
    .object({
      fromBench: z.string().trim().min(1).max(40),
      fromDossierId: z.string().uuid(),
      toBench: z.literal("research").default("research"),
      mode: z.literal("swarm").default("swarm"),
      question: z.string().min(2).max(2000).optional(),
      background: z.string().max(8000).optional(),
      materials: z
        .array(z.object({ ref: z.string().min(1), version: z.string().optional() }).strict())
        .max(50)
        .optional(),
      expected: z.string().max(2000).optional(),
      constraints: z.string().max(2000).optional(),
      contract: z.unknown().optional(),
      exploreMode: z.enum(["discovery", "audit", "supplement"]).optional(),
      stopIds: z.array(z.string().min(1).max(128)).max(20).optional(),
      missingDimensions: z
        .array(
          z.enum([
            "real_spot_photos",
            "spot_geo_coords",
            "light_and_facing",
            "bad_weather_fallback",
            "rules_and_access",
          ]),
        )
        .max(8)
        .optional(),
      weatherFallback: z.boolean().optional(),
    })
    .strict();

  app.post("/v1/delegations", async (c) => {
    const key = c.req.header("idempotency-key") ?? c.req.header("Idempotency-Key") ?? "";
    const account = c.get("accountId");
    // 预读一份用于识别 v2 契约：自主契约在单事务 dispatchDelegation 里直接接单并唤醒驱动。
    const rawBody = await c.req.raw
      .clone()
      .json()
      .catch(() => undefined);
    if (
      rawBody &&
      typeof rawBody === "object" &&
      "fromBench" in rawBody &&
      !Bench.safeParse((rawBody as { fromBench?: unknown }).fromBench).success
    )
      throw new ApiFailure("CONTRACT_INVALID", 422, "fromBench 不是合法的工作台名。", {
        path: "fromBench",
        errors: [{ path: "fromBench", message: "fromBench 不在七台枚举内。" }],
      });
    const shape = Create.safeParse(rawBody);
    let maybeContract =
      shape.success && shape.data.contract !== undefined
        ? validateSwarmContract(shape.data.contract)
        : undefined;
    // 探索台指定 exploreMode（discovery / audit / supplement）时，服务端按最新 ExplorePlan 组装 v2 契约并走自主单事务直跑。
    if (!maybeContract && shape.success && shape.data.fromBench === "exploration" && shape.data.exploreMode) {
      const bundle = await db.withAccount(account, (client) =>
        readPlan(client, account, shape.data.fromDossierId),
      );
      maybeContract = buildExploreSwarmContract({
        plan: bundle.plan,
        mode: shape.data.exploreMode,
        question: shape.data.question,
        background: shape.data.background,
        expected: shape.data.expected,
        constraints: shape.data.constraints,
        stopIds: shape.data.stopIds,
        missingDimensions: shape.data.missingDimensions,
        weatherFallback: shape.data.weatherFallback,
      });
    }
    if (maybeContract && (maybeContract.interactionPolicy ?? "autonomous") !== "confirm_plan") {
      if (!key || !/^[-A-Za-z0-9_.:]{1,200}$/.test(key))
        throw new ApiFailure("IDEMPOTENCY_KEY_REQUIRED", 400, "写入请求需要有效的 Idempotency-Key。");
      if (!shape.success) throw new ApiFailure("INVALID_INPUT", 400, "请求字段不符合要求，请检查输入。");
      const input = shape.data;
      const dispatched = await dispatchDelegation(
        db,
        account,
        {
          fromBench: input.fromBench,
          fromDossierId: input.fromDossierId,
          question: input.question ?? maybeContract.question,
          background: input.background,
          materials: input.materials,
          expected: input.expected,
          constraints: input.constraints,
          contract: maybeContract,
          idempotencyKey: key,
        },
        {
          createDossier: async (client, acct, dossierInput) => {
            const dossier = await createDossier(client, acct, dossierInput, "page");
            return { id: String(dossier.id) };
          },
          createRun: async (client, acct, runInput) => {
            const created = await swarm.createRun(
              client,
              acct,
              runInput.dossierId,
              runInput.question,
              {
                contract: runInput.contract ?? maybeContract,
                autoPlan: true,
                enqueueStart: false,
                requireFresh: runInput.requireFresh,
                blueprintRoutes: runInput.blueprintRoutes,
              },
            );
            return { runId: created.runId };
          },
        },
      );
      await extras?.driver?.tick?.().catch(() => undefined);
      const view = await getDelegation(db, account, dispatched.delegationId);
      return c.json(
        {
          ...view,
          id: view.id,
          delegationId: view.id,
          researchDossierId: dispatched.researchDossierId,
          runId: dispatched.runId,
          runState: view.runState ?? "running",
          driverVersion: view.driverVersion ?? 2,
        },
        201,
      );
    }
    if (shape.success && shape.data.contract === undefined && !shape.data.question)
      throw new ApiFailure("INVALID_INPUT", 400, "请求需要 question 或 contract。");
    return mutate(c, db, Create, async (_client, input) => {
      if (input.contract === undefined && !input.question)
        throw new ApiFailure("INVALID_INPUT", 400, "请求需要 question 或 contract。");
      const created = await createDelegation(
        db,
        account,
        {
          fromBench: input.fromBench,
          fromDossierId: input.fromDossierId,
          ...(input.question !== undefined ? { question: input.question } : {}),
          background: input.background,
          materials: input.materials ?? [],
          expected: input.expected,
          constraints: input.constraints,
          ...(input.contract !== undefined ? { contract: input.contract } : {}),
        },
        key || (input.question ?? "contract").slice(0, 60),
      );
      return { status: 201 as const, body: JSON.parse(JSON.stringify(created)) };
    });
  });

  app.post("/v1/delegations/:id/confirm", async (c) => {
    const account = c.get("accountId");
    const id = z.string().uuid().safeParse(c.req.param("id"));
    if (!id.success) throw new ApiFailure("INVALID_INPUT", 400, "委托 id 不对。");
    const before = await getDelegation(db, account, id.data).catch(() => null);
    const rawContract = (before?.request as { contract?: unknown } | null)?.contract;
    if (rawContract !== undefined && rawContract !== null) {
      const contract = validateSwarmContract(rawContract);
      const autonomous = (contract.interactionPolicy ?? "autonomous") !== "confirm_plan";
      const dispatched = await dispatchDelegation(db, account, id.data, {
        createDossier: async (client, acct, input) => {
          const dossier = await createDossier(client, acct, input, "page");
          return { id: String(dossier.id) };
        },
        createRun: async (client, acct, runInput) => {
          const created = await swarm.createRun(
            client,
            acct,
            runInput.dossierId,
            runInput.question,
            {
              contract: runInput.contract ?? contract,
              autoPlan: autonomous,
              enqueueStart: false,
              requireFresh: runInput.requireFresh,
              blueprintRoutes: runInput.blueprintRoutes,
            },
          );
          return { runId: created.runId };
        },
      });
      await extras?.driver?.tick?.().catch(() => undefined);
      const view = await getDelegation(db, account, id.data).catch(() => null);
      return c.json({
        delegationId: dispatched.delegationId,
        researchDossierId: dispatched.researchDossierId,
        runId: dispatched.runId,
        ...(view ? { state: view.state, runState: view.runState ?? null } : {}),
      });
    }
    const outcome = await confirmDelegation(
      db,
      account,
      id.data,
      async (researchDossierId, prompt, info, firstStart) => {
        if (info?.runId) {
          const started = await swarm.begin(account, info.runId, prompt, !firstStart);
          return { runId: started.runId };
        }
        const started = await swarm.start(account, researchDossierId, prompt);
        return { runId: started.runId };
      },
      async (client, acct, input) => {
        const dossier = await createDossier(client, acct, input, "page");
        return { id: String(dossier.id) };
      },
    );
    const view = await getDelegation(db, account, id.data).catch(() => null);
    if (view?.fromBench === "exploration" && (view.driverVersion ?? 0) < 2)
      ensurePoller(account, id.data);
    return c.json(outcome);
  });

  app.get("/v1/delegations", async (c) => {
    const account = c.get("accountId");
    const from = z.string().uuid().safeParse(c.req.query("fromDossierId"));
    if (!from.success) throw new ApiFailure("INVALID_INPUT", 400, "缺少有效的 fromDossierId。");
    const rows = await listDelegations(db, account, from.data);
    const hasV2Published = rows.some((r) => (r.driverVersion ?? 0) >= 2 && Boolean(r.contractResult));
    const stopNames = hasV2Published ? await stopNamesMap(account, from.data) : new Map<string, string>();
    // 读列表接口保持轻快：单次只读快照投影，v2 直接透出 lanes / gapMatrix / contractResult 投影。
    const items = [];
    for (const item of rows) {
      if (!item.runId) {
        items.push(item);
        continue;
      }
      const isV2 = (item.driverVersion ?? 0) >= 2;
      const contractMode = contractModeOf(item.request);
      // 读接口只做只读快照，不启动任何驱动/poller，也不折算/推进运行。
      const snap = await swarm.snapshot(account, item.runId, { readOnly: true }).catch(() => null);
      const snapClaims = snap?.claims?.slice(0, 10).map((cl) => ({ id: cl.id, text: cl.text.slice(0, 220), status: cl.status })) ?? [];
      const snapEvidence = snap?.evidence?.slice(0, 10).map((ev) => ({
        id: ev.id,
        title: ev.source?.title ?? "",
        locator: ev.locator?.section ?? ev.locator?.quote?.slice(0, 80) ?? "",
      })) ?? [];
      const existingBrief: ExploreSwarmBriefV2 | null =
        isV2 && item.contractResult
          ? extractBriefFromContractResult({
              contractResult: item.contractResult,
              runId: item.runId,
              mode: contractMode ?? undefined,
              stopNamesById: stopNames,
              claimsTotal: snap?.claims.length,
              evidenceTotal: snap?.evidence.length,
            })
          : ((item.result as { brief?: ExploreSwarmBrief } | null)?.brief ?? null);
      const hasTranscript =
        !isV2 && snapClaims.length === 0 && !existingBrief && item.runId
          ? Boolean(await latestSwarmTranscript(account, item.runId))
          : false;
      items.push({
        ...item,
        contractMode,
        hasContractResult: Boolean(item.contractResult?.data),
        runState: snap?.run.state ?? item.runState ?? null,
        swarmState: snap?.run.state ?? item.runState ?? null,
        swarm: snap
          ? {
              state: snap.run.state,
              phase: snap.run.phase,
              round: snap.run.round,
              membersCount: snap.members.length,
              claimsCount: snap.claims.length,
              evidenceCount: snap.evidence.length,
              reportState: snap.report?.state ?? "",
            }
          : null,
        claims: Array.isArray((item.result as { claims?: unknown } | null)?.claims) &&
          (item.result as { claims: unknown[] }).claims.length > 0
          ? (item.result as { claims: { id: string; text: string; status: string }[] }).claims
          : snapClaims,
        evidence: Array.isArray((item.result as { evidence?: unknown } | null)?.evidence) &&
          (item.result as { evidence: unknown[] }).evidence.length > 0
          ? (item.result as { evidence: { id: string; title: string; locator: string }[] }).evidence
          : snapEvidence,
        brief: existingBrief,
        hasTranscript,
      });
    }
    return c.json({ items });
  });

  /** 综合全部群研结论 + 证据为探索台导演简报（v2 直接零 LLM 投影 ContractResult.data；旧 v1 沿用 normalizeExploreSwarmBrief）。 */
  app.post("/v1/delegations/:id/brief", async (c) => {
    const account = c.get("accountId");
    const id = z.string().uuid().safeParse(c.req.param("id"));
    if (!id.success) throw new ApiFailure("INVALID_INPUT", 400, "委托 id 不对。");
    const body = (await c.req.json().catch(() => ({}))) as { force?: unknown };
    const item = await getDelegation(db, account, id.data);
    if ((item.driverVersion ?? 0) >= 2) {
      if (!item.runId || !item.contractResult?.data) {
        throw new ApiFailure(
          "BRIEF_NOT_READY",
          409,
          "群研 v2 契约交付尚未发布，请等待分路完成并归档 Evidence Pack 后再查看简报。",
        );
      }
      const manifest = await readManifest({
        account,
        runId: item.runId,
        version: item.contractResult.version,
      }).catch(() => null);
      const stopNames = await stopNamesMap(account, item.fromDossierId);
      const snap = await swarm.snapshot(account, item.runId, { readOnly: true }).catch(() => null);
      const brief = extractBriefFromContractResult({
        contractResult: item.contractResult,
        runId: item.runId,
        mode: contractModeOf(item.request) ?? undefined,
        manifest,
        stopNamesById: stopNames,
        claimsTotal: snap?.claims.length,
        evidenceTotal: snap?.evidence.length,
      });
      return c.json({ brief });
    }
    const brief = await ensureExploreBrief(account, id.data, Boolean(body?.force));
    return c.json({ brief });
  });

  /** 一键把群研结果落图/应用补丁（v2 直接消费 ContractResult + 本机 Evidence Pack，零二次抓网；旧 v1 沿用 applyBriefToExplorePlan）。 */
  app.post("/v1/delegations/:id/apply-to-plan", async (c) => {
    const account = c.get("accountId");
    const id = z.string().uuid().safeParse(c.req.param("id"));
    if (!id.success) throw new ApiFailure("INVALID_INPUT", 400, "委托 id 不对。");
    const body = (await c.req.json().catch(() => ({}))) as {
      replaceExisting?: unknown;
      forceBrief?: unknown;
    };
    const item = await getDelegation(db, account, id.data);
    if (item.fromBench !== "exploration") {
      throw new ApiFailure("DELEGATION_BENCH_MISMATCH", 400, "只有探索台委托支持一键落图。");
    }
    if ((item.driverVersion ?? 0) >= 2) {
      if (!item.runId || !item.contractResult?.data) {
        throw new ApiFailure(
          "BRIEF_NOT_READY",
          409,
          "群研 v2 契约交付尚未发布，暂不能落图或应用补丁。",
        );
      }
      const mode = contractModeOf(item.request) ?? undefined;
      const manifest = await readManifest({
        account,
        runId: item.runId,
        version: item.contractResult.version,
      }).catch(() => null);
      const stopNames = await stopNamesMap(account, item.fromDossierId);
      const applied = await applyContractResultToExplorePlan({
        db,
        storage: extras?.exploreStorage,
        account,
        dossierId: item.fromDossierId,
        runId: item.runId,
        contractResult: item.contractResult,
        mode,
        replaceExisting: Boolean(body?.replaceExisting),
      });
      await decideDelegation(
        db,
        account,
        id.data,
        { decision: "adopt", ...(item.resultVersion ? { resultVersion: item.resultVersion } : {}) },
        async (client, acct, dossier, text) => {
          await noteToDossier(client, acct, dossier, text);
        },
      ).catch(() => undefined);
      extras?.publishExplore?.(account, applied.outcome);
      const brief = extractBriefFromContractResult({
        contractResult: item.contractResult,
        runId: item.runId,
        mode,
        manifest,
        stopNamesById: stopNames,
      });
      return c.json({
        brief,
        addedSpots: applied.addedSpots,
        updatedSpots: applied.updatedSpots,
        photosSaved: applied.photosSaved,
        sourceOnlyRefs: applied.sourceOnlyRefs,
        revision: applied.outcome.revision,
      });
    }
    const brief = await ensureExploreBrief(account, id.data, Boolean(body?.forceBrief));
    if (!brief.spots.length) {
      throw new ApiFailure("BRIEF_EMPTY", 409, "导演简报里还没有可落图的机位。");
    }
    await decideDelegation(
      db,
      account,
      id.data,
      { decision: "adopt" },
      async (client, acct, dossier, text) => {
        await noteToDossier(client, acct, dossier, text);
      },
    ).catch(() => undefined);

    const applied = await applyBriefToExplorePlan({
      db,
      storage: extras?.exploreStorage,
      account,
      dossierId: item.fromDossierId,
      brief,
      replaceExisting: Boolean(body?.replaceExisting),
    });
    extras?.publishExplore?.(account, applied.outcome);
    return c.json({
      brief,
      addedSpots: applied.addedSpots,
      updatedSpots: 0,
      photosSaved: applied.photosSaved,
      sourceOnlyRefs: applied.sourceOnlyRefs,
      revision: applied.outcome.revision,
    });
  });

  /** 提前收尾群研（参照课程台 finishScout）。 */
  app.post("/v1/delegations/:id/finish", async (c) => {
    const account = c.get("accountId");
    const id = z.string().uuid().safeParse(c.req.param("id"));
    if (!id.success) throw new ApiFailure("INVALID_INPUT", 400, "委托 id 不对。");
    const view = await getDelegation(db, account, id.data);
    if (!view.runId) throw new ApiFailure("DELEGATION_NOT_RUNNING", 400, "这份委托还没启动群研。");
    await swarm.createIntervention(account, view.runId, { kind: "finish", text: EXPLORE_FINISH_TEXT });
    return c.json({ ok: true, id: view.id, runId: view.runId });
  });

  /** 恢复暂停中的群研。 */
  app.post("/v1/delegations/:id/resume", async (c) => {
    const account = c.get("accountId");
    const id = z.string().uuid().safeParse(c.req.param("id"));
    if (!id.success) throw new ApiFailure("INVALID_INPUT", 400, "委托 id 不对。");
    const view = await getDelegation(db, account, id.data);
    if (!view.runId) throw new ApiFailure("DELEGATION_NOT_RUNNING", 400, "这份委托还没启动群研。");
    await swarm.createIntervention(account, view.runId, { kind: "resume" });
    if (view.fromBench === "exploration" && (view.driverVersion ?? 0) < 2)
      ensurePoller(account, view.id);
    return c.json({ ok: true, id: view.id, runId: view.runId });
  });

  app.get("/v1/delegations/:id", async (c) => {
    const account = c.get("accountId");
    const id = z.string().uuid().safeParse(c.req.param("id"));
    if (!id.success) throw new ApiFailure("INVALID_INPUT", 400, "委托 id 不对。");
    // 查看严格只读：不刷新结果卡、不升版本、不驱动运行。
    return c.json(await getDelegation(db, account, id.data));
  });

  const Decide = z
    .object({
      resultVersion: z.number().int().nonnegative().optional(),
      decision: z.enum(["adopt", "dismiss"]),
    })
    .strict();
  app.post("/v1/delegations/:id/decide", async (c) => {
    const account = c.get("accountId");
    const id = z.string().uuid().safeParse(c.req.param("id"));
    if (!id.success) throw new ApiFailure("INVALID_INPUT", 400, "委托 id 不对。");
    return mutate(c, db, Decide, async (_client, input) => {
      const outcome = await decideDelegation(
        db,
        account,
        id.data,
        { decision: input.decision, ...(input.resultVersion ? { resultVersion: input.resultVersion } : {}) },
        async (client, acct, dossier, text) => {
          await noteToDossier(client, acct, dossier, text);
        },
      );
      return { status: 200 as const, body: outcome };
    });
  });

  // 给探索台旅拍搭档（kernel-tools）直接复用：切到 SwarmContract v2 自主单事务直跑（支持 discovery / audit / supplement）。
  return {
    start: async (input) => {
      const bundle = await db.withAccount(input.account, (client) =>
        readPlan(client, input.account, input.dossierId),
      );
      const requestedMode = input.mode ?? "discovery";
      let contract;
      let contractSource: "preset" | "magpie" | "deterministic" = "preset";
      if (requestedMode === "custom") {
        const objective = [
          input.question?.trim() || "",
          input.background?.trim() ? `补充背景：${input.background.trim()}` : "",
          input.constraints?.trim() ? `约束：${input.constraints.trim()}` : "",
        ]
          .filter(Boolean)
          .join("\n");
        if (!objective) {
          throw new ApiFailure("INVALID_INPUT", 400, "custom 模式必须提供调研目标（question）。");
        }
        const drafted = await draftSwarmContract(
          {
            objective,
            mode: input.customMode ?? "discovery",
            interactionPolicy: "autonomous",
            ...(input.expected?.trim() ? { expectedOutput: input.expected.trim() } : {}),
            ...(input.assetKinds?.length ? { assetKinds: input.assetKinds } : {}),
            budget: {
              rounds: 5,
              minutes: Math.max(10, Math.min(60, Math.round(input.minutes ?? 35))),
              maxConcurrent: 4,
              maxCny: Math.max(2, Math.min(40, Number(input.maxCny ?? 18))),
            },
          },
          {
            callLlmJson: extras?.draftContractLlm
              ? (args) =>
                  extras.draftContractLlm!(args, {
                    account: input.account,
                    dossier: input.dossierId ?? null,
                    bench: "research",
                    role: "assist",
                    purpose: "research_json",
                  })
              : undefined,
          },
        );
        contract = drafted.contract;
        contractSource = drafted.source;
      } else {
        contract = buildExploreSwarmContract({
          plan: bundle.plan,
          mode: requestedMode,
          question: input.question,
          background: input.background,
          expected: input.expected,
          constraints: input.constraints,
          stopIds: input.stopIds,
          missingDimensions: input.missingDimensions,
          weatherFallback: input.weatherFallback,
        });
      }
      const planSummary = formatExplorePlanSummary(bundle.plan);
      const mergedBg = [planSummary, input.background?.trim()].filter(Boolean).join("\n\n");
      const rawKey = (input.idempotencyKey || `agent:${input.dossierId}:${Date.now()}`)
        .replace(/[^-A-Za-z0-9_.:]/g, "_")
        .slice(0, 180);
      const dispatched = await dispatchDelegation(
        db,
        input.account,
        {
          fromBench: "exploration",
          fromDossierId: input.dossierId,
          question: contract.question,
          ...(mergedBg ? { background: mergedBg } : {}),
          materials: [],
          ...(input.expected ? { expected: input.expected } : {}),
          ...(input.constraints ? { constraints: input.constraints } : {}),
          contract,
          idempotencyKey: rawKey || `agent:${input.dossierId}:${Date.now()}`,
        },
        {
          createDossier: async (client, acct, dossierInput) => {
            const dossier = await createDossier(client, acct, dossierInput, "agent");
            return { id: String(dossier.id) };
          },
          createRun: async (client, acct, runInput) => {
            const created = await swarm.createRun(
              client,
              acct,
              runInput.dossierId,
              runInput.question,
              {
                contract: runInput.contract ?? contract,
                autoPlan: true,
                enqueueStart: false,
                requireFresh: runInput.requireFresh,
                blueprintRoutes: runInput.blueprintRoutes,
              },
            );
            return { runId: created.runId };
          },
        },
      );
      await extras?.driver?.tick?.().catch(() => undefined);
      return {
        delegationId: dispatched.delegationId,
        researchDossierId: dispatched.researchDossierId,
        runId: dispatched.runId,
        state: "running",
        driverVersion: 2,
        mode: requestedMode,
        contractSource,
      };
    },
    status: async (input) => {
      const all = await listDelegations(db, input.account, input.dossierId);
      const picked = input.delegationId ? all.filter((x) => x.id === input.delegationId) : all.slice(0, 5);
      const stopNames = await stopNamesMap(input.account, input.dossierId);
      const items = await Promise.all(
        picked.map(async (item) => {
          let claimsCount: number | undefined;
          let evidenceCount: number | undefined;
          let runState: string | null = item.runState ?? null;
          let reportExcerpt: string | null = null;
          const isV2 = (item.driverVersion ?? 0) >= 2;
          const mode = contractModeOf(item.request);
          if (item.runId) {
            const snap = await swarm.snapshot(input.account, item.runId, { readOnly: true }).catch(() => null);
            if (snap) {
              claimsCount = snap.claims.length;
              evidenceCount = snap.evidence.length;
              runState = snap.run.state;
              const rep = snap.report;
              const repText = rep?.narrative ?? rep?.answer;
              if (repText) reportExcerpt = repText.slice(0, 1200);
            }
          }
          const brief: ExploreSwarmBriefV2 | null =
            isV2 && item.contractResult && item.runId
              ? extractBriefFromContractResult({
                  contractResult: item.contractResult,
                  runId: item.runId,
                  mode: mode ?? undefined,
                  stopNamesById: stopNames,
                  claimsTotal: claimsCount,
                  evidenceTotal: evidenceCount,
                })
              : ((item.result as { brief?: ExploreSwarmBrief } | null)?.brief ?? null);
          return {
            id: item.id,
            state: item.state,
            question: String((item.request as { question?: unknown })?.question ?? ""),
            runId: item.runId,
            researchDossierId: item.researchDossierId,
            createdAt: item.createdAt,
            ...(item.driverVersion !== undefined ? { driverVersion: item.driverVersion } : {}),
            ...(mode ? { mode } : {}),
            ...(item.lanes ? { lanes: item.lanes } : {}),
            ...(item.targetsExamined !== undefined ? { targetsExamined: item.targetsExamined } : {}),
            ...(item.targetsMet !== undefined ? { targetsMet: item.targetsMet } : {}),
            ...(item.targetsTotal !== undefined ? { targetsTotal: item.targetsTotal } : {}),
            ...(item.archiveState ? { archiveState: item.archiveState } : {}),
            ...(claimsCount !== undefined ? { claimsCount } : {}),
            ...(evidenceCount !== undefined ? { evidenceCount } : {}),
            ...(runState ? { runState } : {}),
            ...(brief ? { brief } : {}),
            ...(isV2 && item.contractResult
              ? {
                  contractData: item.contractResult.data ?? null,
                  schemaErrors: item.contractResult.schemaErrors ?? [],
                }
              : {}),
            ...(reportExcerpt ? { reportExcerpt } : {}),
          };
        }),
      );
      return { items };
    },
  };
}

/** 把群研的结果写成源档案里的结果卡（同一 id 重复回调只更新版本）。 */
export async function refreshResultCard(
  db: Database,
  swarm: SwarmService,
  account: string,
  delegationId: string,
  /** 只在决定之后（卡要关）时用；查看不碰。 */
  options: { force?: boolean } = {},
) {
  return db.withAccount(account, async (client) => {
    const v2Row = (
      await client.query(
        `select r.driver_version, d.result_version
           from delegation d
           left join swarm_run r on r.account_id=d.account_id and r.run_id=d.to_run
          where d.account_id=$1 and d.id=$2`,
        [account, delegationId],
      )
    ).rows[0] as { driver_version?: unknown; result_version?: unknown } | undefined;
    if (Number(v2Row?.driver_version ?? 0) >= 2) {
      // v2 结果引用只由发布事务写入，旧刷新分支不得升版/覆盖 result_ref。
      const currentRef = (
        await client.query(
          "select result_ref from delegation where account_id=$1 and id=$2",
          [account, delegationId],
        )
      ).rows[0]?.result_ref;
      const parsed =
        typeof currentRef === "string"
          ? (() => {
              try {
                return JSON.parse(currentRef);
              } catch {
                return null;
              }
            })()
          : currentRef;
      return (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
    }
    const row = (
      await client.query("select * from delegation where account_id=$1 and id=$2", [
        account,
        delegationId,
      ])
    ).rows[0];
    if (!row?.to_run) return null;
    const snapshot = await swarm.snapshot(account, String(row.to_run)).catch(() => null);
    if (!snapshot?.report) return null;
    const result = await buildDelegationResult(client, account, row, {
      state: snapshot.report.state,
      claims: snapshot.claims.map((claim) => ({
        id: claim.id,
        text: claim.text.slice(0, 200),
        status: claim.status,
      })),
      evidence: snapshot.evidence.map((entry) => ({
        id: entry.id,
        title: entry.source?.title ?? "",
        locator: entry.locator?.section ?? entry.locator?.quote?.slice(0, 60) ?? "",
      })),
      limits: snapshot.report.limits,
      gaps: snapshot.report.gaps,
    });
    // 结果没变就不出新版本：查看只读，不能因为被点开一次就升版（B17①）；同时保留已生成的导演简报 brief。
    const prevParsed = row.result_ref
      ? (typeof row.result_ref === "object"
          ? (row.result_ref as Record<string, unknown>)
          : (() => {
              try {
                return JSON.parse(String(row.result_ref)) as Record<string, unknown>;
              } catch {
                return null;
              }
            })())
      : null;
    const preservedBrief = prevParsed?.brief;
    const stripMeta = (obj: Record<string, unknown>) => {
      const { version: _v, brief: _b, ...rest } = obj;
      return JSON.stringify(rest);
    };
    const fingerprint = stripMeta(result as Record<string, unknown>);
    const previous = prevParsed ? stripMeta(prevParsed) : "";
    if (!options.force && previous && previous === fingerprint) return prevParsed;
    const nextVersion = previous === fingerprint ? Number(row.result_version ?? 0) : Number(row.result_version ?? 0) + 1;
    const card = {
      ...(result as Record<string, unknown>),
      version: nextVersion,
      ...(preservedBrief ? { brief: preservedBrief } : {}),
    };
    await client.query(
      "update delegation set result_version=$3, result_ref=$4 where account_id=$1 and id=$2",
      [account, delegationId, nextVersion, JSON.stringify(card)],
    );
    // 同一份委托只有一张结果卡：内容更新、版本递增（契约 §6）。
    await client.query(
      `insert into approval(id,account_id,run_id,dossier_id,kind,title,effects,risk,state,effect_key)
       values(gen_random_uuid(),$1,$2,$3,'delegation_result',$4,$5,'read','pending',$6)
       on conflict (account_id,run_id,effect_key) where effect_key is not null and state='pending'
       do update set title=excluded.title, effects=excluded.effects`,
      [
        account,
        String(row.to_run),
        String(row.from_dossier),
        `群研结果：第 ${nextVersion} 版`,
        JSON.stringify([card]),
        `delegation_result:${delegationId}`,
      ],
    );
    return card;
  });
}
