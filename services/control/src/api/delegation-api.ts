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
  getDelegation,
  listDelegations,
} from "../swarm/delegation";
import { createDossier, noteToDossier } from "../dossier/service";
import { MIN_MINUTES, MIN_ROUNDS, type SwarmService } from "../swarm/service";
import type { KernelService } from "../kernel/service";

const EXPLORE_NUDGE_PROMPT =
  "需求已在探索台全部确认完毕，请不要再追问，现在立刻调用计划工具提交结构化研究计划，我们马上确认放行开始多路检索。";
const EXPLORE_WAKE_TEXT =
  "@lead 计划已确认放行，请立刻派出研究员队员开始第 1 轮并行检索并收集具体拍摄机位与真实来源。";
const EXPLORE_FINISH_TEXT =
  "已收集足够的拍摄机位与核实信息，请立刻收尾并产出最终报告。";
const CLARIFY_NUDGE_LIMIT = 2;
const CLARIFY_NUDGE_AFTER_MS = 25_000;
const CLARIFY_NUDGE_GAP_MS = 50_000;
const POLLER_INTERVAL_MS = 5_000;
const POLLER_MAX_MS = 20 * 60_000;
const SWARM_TERMINAL_STATES = new Set(["done", "partial", "unresolved", "failed", "cancelled"]);

/** 参照课程台 curriculum/swarm.ts：探索台委托的自动放行 / 有限补催 / 唤醒状态（按 runId 进程内追踪）。 */
type AutoDriveState = {
  confirmedPlanVersion: number;
  clarifyNudges: number;
  lastNudgeAtMs: number;
  wakeCount: number;
};

/** 跨台委托（契约 §6）。首个源台：探索台（exploration）。 */
export function registerDelegationApi(
  app: Hono<ApiEnv>,
  db: Database,
  swarm: SwarmService,
  kernel?: KernelService,
) {
  const driveState = new Map<string, AutoDriveState>();
  const confirming = new Set<string>();
  const pollers = new Map<string, { timer: NodeJS.Timeout; startedAt: number }>();
  const getDrive = (runId: string): AutoDriveState => {
    let st = driveState.get(runId);
    if (!st) {
      st = { confirmedPlanVersion: 0, clarifyNudges: 0, lastNudgeAtMs: 0, wakeCount: 0 };
      driveState.set(runId, st);
    }
    return st;
  };
  const latestKernelAction = async (account: string, runId: string): Promise<string> => {
    return db.withAccountSnapshot(account, async (client) => {
      const row = (
        await client.query(
          `select action from event where account_id=$1 and run_id=$2 order by seq desc limit 1`,
          [account, runId],
        )
      ).rows[0];
      return typeof row?.action === "string" ? row.action : "";
    });
  };
  /** 参照课程台 pollScout：探索台委托在轮询快照时自动确认计划、有限补催、唤醒首轮检索。 */
  const driveExploreRun = async (
    account: string,
    runId: string,
    snapshot: Awaited<ReturnType<SwarmService["snapshot"]>>,
    createdAt: string,
  ) => {
    const st = getDrive(runId);
    const planVersion = snapshot.plan?.version ?? snapshot.run.planVersion;
    const latestAction = await latestKernelAction(account, runId).catch(() => "");
    // clarifying 阶段 swarm_run.started_at 为空，必须回退到委托创建时间（与课程台一致）。
    const startedMs = Date.parse(snapshot.run.startedAt ?? createdAt);

    if (
      snapshot.run.state === "awaiting_confirm" &&
      planVersion > 0 &&
      planVersion > st.confirmedPlanVersion &&
      snapshot.plan?.version === planVersion &&
      latestAction === "turn/end" &&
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
      latestAction === "turn/end" &&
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
    const timer = setInterval(() => {
      void (async () => {
        if (Date.now() - startedAt > POLLER_MAX_MS) {
          clearPoller(key);
          return;
        }
        const item = await getDelegation(db, account, delegationId).catch(() => null);
        if (!item?.runId || item.fromBench !== "exploration") {
          clearPoller(key);
          return;
        }
        const snap = await swarm.snapshot(account, item.runId).catch(() => null);
        if (!snap) return;
        await driveExploreRun(account, item.runId, snap, item.createdAt);
        await refreshResultCard(db, swarm, account, item.id).catch(() => undefined);
        const after = await swarm.snapshot(account, item.runId).catch(() => snap);
        if (SWARM_TERMINAL_STATES.has(after.run.state)) clearPoller(key);
      })();
    }, POLLER_INTERVAL_MS);
    timer.unref?.();
    pollers.set(key, { timer, startedAt });
  };
  const Create = z
    .object({
      fromBench: z.enum(["exploration", "creative", "research"]),
      fromDossierId: z.string().uuid(),
      toBench: z.literal("research").default("research"),
      mode: z.literal("swarm").default("swarm"),
      question: z.string().min(2).max(2000),
      background: z.string().max(8000).optional(),
      materials: z
        .array(z.object({ ref: z.string().min(1), version: z.string().optional() }).strict())
        .max(50)
        .optional(),
      expected: z.string().max(2000).optional(),
      constraints: z.string().max(2000).optional(),
    })
    .strict();

  app.post("/v1/delegations", async (c) => {
    const key = c.req.header("idempotency-key") ?? c.req.header("Idempotency-Key") ?? "";
    const account = c.get("accountId");
    return mutate(c, db, Create, async (_client, input) => {
      const created = await createDelegation(
        db,
        account,
        {
          fromBench: input.fromBench,
          fromDossierId: input.fromDossierId,
          question: input.question,
          background: input.background,
          materials: input.materials ?? [],
          expected: input.expected,
          constraints: input.constraints,
        },
        key || input.question.slice(0, 60),
      );
      return { status: 201 as const, body: JSON.parse(JSON.stringify(created)) };
    });
  });

  app.post("/v1/delegations/:id/confirm", async (c) => {
    const account = c.get("accountId");
    const id = z.string().uuid().safeParse(c.req.param("id"));
    if (!id.success) throw new ApiFailure("INVALID_INPUT", 400, "委托 id 不对。");
    const outcome = await confirmDelegation(
      db,
      account,
      id.data,
      async (researchDossierId, question) => {
        const started = await swarm.start(account, researchDossierId, question);
        return { runId: started.runId };
      },
      async (client, acct, input) => {
        const dossier = await createDossier(client, acct, input, "page");
        return { id: String(dossier.id) };
      },
    );
    const view = await getDelegation(db, account, id.data).catch(() => null);
    if (view?.fromBench === "exploration") ensurePoller(account, id.data);
    return c.json(outcome);
  });

  app.get("/v1/delegations", async (c) => {
    const account = c.get("accountId");
    const from = z.string().uuid().safeParse(c.req.query("fromDossierId"));
    if (!from.success) throw new ApiFailure("INVALID_INPUT", 400, "缺少有效的 fromDossierId。");
    const rows = await listDelegations(db, account, from.data);
    const items = await Promise.all(
      rows.map(async (item) => {
        if (!item.runId) return item;
        let snap = await swarm.snapshot(account, item.runId).catch(() => null);
        if (snap && item.fromBench === "exploration") {
          await driveExploreRun(account, item.runId, snap, item.createdAt);
          if (!SWARM_TERMINAL_STATES.has(snap.run.state)) ensurePoller(account, item.id);
          snap = await swarm.snapshot(account, item.runId).catch(() => snap);
        }
        await refreshResultCard(db, swarm, account, item.id).catch(() => undefined);
        const fresh = await getDelegation(db, account, item.id).catch(() => item);
        const snapClaims = snap?.claims?.slice(0, 10).map((cl) => ({ id: cl.id, text: cl.text.slice(0, 220), status: cl.status })) ?? [];
        const snapEvidence = snap?.evidence?.slice(0, 10).map((ev) => ({
          id: ev.id,
          title: ev.source?.title ?? "",
          locator: ev.locator?.section ?? ev.locator?.quote?.slice(0, 80) ?? "",
        })) ?? [];
        return {
          ...fresh,
          swarmState: snap?.run.state ?? null,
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
          claims: Array.isArray((fresh.result as { claims?: unknown } | null)?.claims) &&
            (fresh.result as { claims: unknown[] }).claims.length > 0
            ? (fresh.result as { claims: { id: string; text: string; status: string }[] }).claims
            : snapClaims,
          evidence: Array.isArray((fresh.result as { evidence?: unknown } | null)?.evidence) &&
            (fresh.result as { evidence: unknown[] }).evidence.length > 0
            ? (fresh.result as { evidence: { id: string; title: string; locator: string }[] }).evidence
            : snapEvidence,
        };
      }),
    );
    return c.json({ items });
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
    if (view.fromBench === "exploration") ensurePoller(account, view.id);
    return c.json({ ok: true, id: view.id, runId: view.runId });
  });

  app.get("/v1/delegations/:id", async (c) => {
    const account = c.get("accountId");
    const id = z.string().uuid().safeParse(c.req.param("id"));
    if (!id.success) throw new ApiFailure("INVALID_INPUT", 400, "委托 id 不对。");
    const view = await getDelegation(db, account, id.data);
    // 有结果就核一次结果卡：内容没变不动版本，变了才更新同一张卡（B17①②）。
    if (view.runId) await refreshResultCard(db, swarm, account, id.data).catch(() => undefined);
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
    // 结果没变就不出新版本：查看只读，不能因为被点开一次就升版（B17①）。
    const fingerprint = JSON.stringify({ ...(result as Record<string, unknown>), version: 0 });
    const previous = row.result_ref
      ? JSON.stringify({ ...(JSON.parse(String(row.result_ref)) as Record<string, unknown>), version: 0 })
      : "";
    if (!options.force && previous && previous === fingerprint)
      return JSON.parse(String(row.result_ref));
    const nextVersion = previous === fingerprint ? Number(row.result_version ?? 0) : Number(row.result_version ?? 0) + 1;
    const card = { ...(result as Record<string, unknown>), version: nextVersion };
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
