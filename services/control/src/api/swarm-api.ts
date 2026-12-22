import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Hono } from "hono";
import { ApiFailure } from "./errors";
import { createDossier } from "../dossier/service";
import { mutate, type ApiEnv } from "./context";
import type { Database } from "../db/database";
import type { SwarmService } from "../swarm/service";
import {
  getDeliveryArchiveState,
  openPackItem,
  readManifest,
} from "../swarm/archive";
import {
  buildAuditClaimsContract,
  draftSwarmContract,
  type ContractDraftInput,
} from "../swarm/contract-drafter";
import { validateSwarmContract } from "../swarm/contract";
import { publicWebSearch } from "../model/public-web-search";
import { readExploreLink } from "../sensing/links";

const uuid = z.string().uuid();

const Confirm = z
  .object({
    planVersion: z.number().int().positive(),
    limits: z
      .object({
        rounds: z.number().int().positive().optional(),
        minutes: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const Post = z
  .object({
    col: z.enum(["question", "finding", "help", "decision"]),
    text: z.string().min(1).max(8000),
    to: z.string().min(1).max(120).optional(),
    replyTo: z.string().uuid().optional(),
  })
  .strict();

const Intervene = z
  .object({
    kind: z.enum([
      "mention",
      "redirect",
      "add_member",
      "stop_route",
      "pause",
      "resume",
      "finish",
      "extend",
    ]),
    text: z.string().max(8000).optional(),
    /** 加人时可以指定角色 / 模型。 */
    role: z.enum(["researcher", "critic", "verifier"]).optional(),
    target: z
      .object({
        memberId: z.string().min(1).max(120).optional(),
        routeId: z.string().min(1).max(120).optional(),
      })
      .strict()
      .optional(),
    limits: z
      .object({
        rounds: z.number().int().positive().optional(),
        minutes: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type SwarmApiDependencies = {
  db: Database;
  swarm: SwarmService;
  /** 精读关联要开一轮精读：只用到内核的 submit。 */
  kernel?: import("../kernel/service").KernelService;
  /** 持久驱动：确认计划或干预入队后立刻唤醒一拍，读接口不触碰它。 */
  driver?: import("../swarm/driver").SwarmDriver;
  /** 本机零费用 Magpie JSON 通道（用于 create_contract 定制契约；缺省走确定性契约）。 */
  draftContractLlm?: (
    args: {
      system: string;
      user: string;
      maxTokens?: number;
    },
    context?: import("../research/magpie").MagpieChatContext,
  ) => Promise<{ json: unknown }>;
};

/**
 * 研究台「群研」的读写面（13-swarm-contract.md §2、§3 里标阶段 1 的部分）。
 *
 * 服务端算好一切：状态、阻塞原因、计时、费用估算。页面只读投影，不自己推断。
 * 事件流按 seq 递增给出，前端按 seq 去重；断线重连带最后一条 seq 回来即可。
 */
export function registerSwarmApi(app: Hono<ApiEnv>, dependencies: SwarmApiDependencies) {
  const { db, swarm, kernel, driver } = dependencies;
  const wakeDriver = async () => {
    await driver?.tick?.().catch(() => undefined);
  };

  const runIdOf = (c: { req: { param: (key: string) => string } }) => {
    const runId = c.req.param("id");
    if (!uuid.safeParse(runId).success) throw new ApiFailure("RUN_NOT_FOUND", 404, "这次群研不存在。");
    return runId;
  };

  app.get("/v1/swarm/dossiers/:id/runs", async (c) => {
    const dossierId = c.req.param("id");
    if (!uuid.safeParse(dossierId).success)
      throw new ApiFailure("DOSSIER_NOT_FOUND", 404, "档案不存在。");
    return c.json(await swarm.list(c.get("accountId"), dossierId));
  });

  const StartContractRun = z
    .object({
      question: z.string().min(1).max(2000).optional(),
      contract: z.record(z.string(), z.unknown()),
    })
    .strict();

  app.post("/v1/swarm/dossiers/:id/runs", async (c) => {
    const account = c.get("accountId");
    const dossierId = c.req.param("id");
    if (!uuid.safeParse(dossierId).success)
      throw new ApiFailure("DOSSIER_NOT_FOUND", 404, "档案不存在。");
    const response = await mutate(c, db, StartContractRun, async (client, input) => {
      const dossier = (
        await client.query("select id, bench from dossier where id=$1 and account_id=$2", [
          dossierId,
          account,
        ])
      ).rows[0] as { id: string; bench: string } | undefined;
      if (!dossier) throw new ApiFailure("DOSSIER_NOT_FOUND", 404, "档案不存在。");
      if (dossier.bench !== "research")
        throw new ApiFailure("BENCH_UNSUPPORTED", 400, "只有研究档案能直接发起群研契约运行。");
      const contract = validateSwarmContract(input.contract);
      const autonomous = (contract.interactionPolicy ?? "autonomous") === "autonomous";
      const created = await swarm.createRun(
        client,
        account,
        dossierId,
        (input.question ?? contract.question).trim(),
        {
          contract,
          autoPlan: autonomous,
          enqueueStart: autonomous,
        },
      );
      return {
        status: 201 as const,
        body: {
          runId: created.runId,
          dossierId,
          state: autonomous ? "running" : "clarifying",
          mode: contract.mode,
          interactionPolicy: contract.interactionPolicy ?? "autonomous",
        },
      };
    });
    await wakeDriver();
    return response;
  });

  app.get("/v1/swarm/runs/:id", async (c) => {
    const account = c.get("accountId");
    const runId = runIdOf(c);
    // 快照只读：不折算事件、不结算回执、不推进运行/动作。
    return c.json(await swarm.snapshot(account, runId, { readOnly: true }));
  });

  app.post("/v1/swarm/runs/:id/plan/confirm", async (c) => {
    const account = c.get("accountId");
    const runId = runIdOf(c);
    const response = await mutate(c, db, Confirm, async (_client, input) => {
      const outcome = await swarm.confirmPlan(account, runId, input);
      return { status: 200 as const, body: JSON.parse(JSON.stringify(outcome)) };
    });
    await wakeDriver();
    return response;
  });

  app.get("/v1/swarm/runs/:id/timeline", async (c) => {
    const account = c.get("accountId");
    const runId = runIdOf(c);
    const after = Number(c.req.query("after") ?? 0);
    if (!Number.isSafeInteger(after) || after < 0)
      throw new ApiFailure("INVALID_CURSOR", 400, "游标无效。");
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 200), 1), 500);
    return c.json(await swarm.timeline(account, runId, after, limit, { readOnly: true }));
  });

  // 结论详情：从结论一路追到证据、任务和队员（契约 §2 阶段 2）。
  app.get("/v1/swarm/runs/:id/claims/:claimId", async (c) => {
    const account = c.get("accountId");
    const runId = runIdOf(c);
    const claimId = c.req.param("claimId");
    if (!uuid.safeParse(claimId).success)
      throw new ApiFailure("CLAIM_NOT_FOUND", 404, "这条结论不存在。");
    const versionRaw = c.req.query("version");
    const version = versionRaw ? Number(versionRaw) : undefined;
    if (versionRaw && (!Number.isSafeInteger(version) || Number(version) < 1))
      throw new ApiFailure("INVALID_INPUT", 400, "版本号无效。");
    return c.json(await swarm.claimDetail(account, runId, claimId, version));
  });

  // 精读关联（契约 §2 阶段 3）：用同一材料版本与定位建精读或接着精读。
  app.post("/v1/swarm/runs/:id/claims/:claimId/read", async (c) => {
    const account = c.get("accountId");
    const runId = runIdOf(c);
    const runIdOfForRead = runId;
    const claimId = c.req.param("claimId");
    if (!uuid.safeParse(claimId).success)
      throw new ApiFailure("CLAIM_NOT_FOUND", 404, "这条结论不存在。");
    const body = (await c.req.json().catch(() => ({}))) as { evidenceId?: unknown };
    if (typeof body.evidenceId !== "string" || !uuid.safeParse(body.evidenceId).success)
      throw new ApiFailure("EVIDENCE_NOT_FOUND", 404, "要精读的是哪条证据？");
    const outcome = await swarm.linkRead(
      account,
      runId,
      claimId,
      body.evidenceId,
      async (
        dossierId: string,
        paperRef: string,
        paperTitle?: string | null,
      ) => {
        // 精读台按 run 的 input.chosenPaperId 选定材料：先建这一轮，再提交。
        if (!kernel) throw new ApiFailure("KERNEL_UNAVAILABLE", 503, "内核没起来，开不了精读。");
        const runId = randomUUID();
        // 精读这一轮要能认出「已经选好这篇」：把论文 id 与标题都写进 run.input，
        // 页面 GET /v1/kernel/runs/:id 才有 query 与选中的论文（B17 小问题）。
        const title = paperTitle ? String(paperTitle) : paperRef;
        await db.withAccount(account, (client) =>
          client.query(
            `insert into run(id,account_id,dossier_id,role_id,mode,request_id,state,budget_cny,input)
             values($1,$2,$3,'research-read','read',$4,'queued',1,$5)`,
            [
              runId,
              account,
              dossierId,
              randomUUID(),
              JSON.stringify({
                query: title,
                chosenPaperId: paperRef,
                fromSwarmRun: runIdOfForRead,
                claimId,
              }),
            ],
          ),
        );
        await kernel.submit(account, runId, {
          prompt: "请把这份材料的原文仔细读一遍，重点核这条结论引用的那处定位。",
        });
        return { runId };
      },
      async (input) => {
        // 精读档案走和页面同一个建档案入口（bench=read）。
        const created = await db.withAccount(account, (client) =>
          createDossier(
            client,
            account,
            { bench: "research", kind: "reading", title: input.title, intent: input.intent },
            "page",
          ),
        );
        return { id: String(created.id) };
      },
    );
    return c.json(outcome);
  });

  // 证据详情：这条证据被哪几条结论引用。
  app.get("/v1/swarm/runs/:id/evidence/:evidenceId", async (c) => {
    const account = c.get("accountId");
    const runId = runIdOf(c);
    const evidenceId = c.req.param("evidenceId");
    if (!uuid.safeParse(evidenceId).success)
      throw new ApiFailure("EVIDENCE_NOT_FOUND", 404, "这条证据不存在。");
    return c.json(await swarm.evidenceDetail(account, runId, evidenceId));
  });

  const querySingle = (c: { req: { url: string } }, key: string): string | undefined => {
    const vals = new URL(c.req.url).searchParams.getAll(key);
    if (vals.length > 1) throw new ApiFailure("INVALID_INPUT", 400, `查询参数 ${key} 只能出现一次。`);
    return vals[0];
  };

  // 阶段结果：有发布版取最新 published，显式 ?version=N 精确取冻结版。
  app.get("/v1/swarm/runs/:id/report", async (c) => {
    const account = c.get("accountId");
    const runId = runIdOf(c);
    const versionRaw = querySingle(c, "version");
    let version: number | undefined;
    if (versionRaw !== undefined) {
      if (!/^[1-9]\d{0,8}$/.test(versionRaw))
        throw new ApiFailure("INVALID_INPUT", 400, "报告版本号无效。");
      version = Number(versionRaw);
      if (!Number.isSafeInteger(version) || version < 1)
        throw new ApiFailure("INVALID_INPUT", 400, "报告版本号无效。");
    }
    return c.json(
      await swarm.report(account, runId, {
        readOnly: true,
        ...(version !== undefined ? { version } : {}),
      }),
    );
  });

  app.get("/v1/swarm/runs/:id/evidence-packs/:version", async (c) => {
    const account = c.get("accountId");
    const runId = runIdOf(c);
    const versionRaw = c.req.param("version");
    if (!/^[1-9]\d{0,8}$/.test(versionRaw))
      throw new ApiFailure("INVALID_INPUT", 400, "证据包版本号无效。");
    const version = Number(versionRaw);
    if (!Number.isSafeInteger(version) || version < 1)
      throw new ApiFailure("INVALID_INPUT", 400, "证据包版本号无效。");
    const archiveState = await getDeliveryArchiveState(account, runId, version).catch(() => null);
    if (archiveState !== "published")
      throw new ApiFailure("PACK_NOT_FOUND", 404, "证据包不存在或尚未发布。");
    try {
      const manifest = await readManifest({ account, runId, version });
      return c.json(manifest);
    } catch (error) {
      if (error instanceof ApiFailure) {
        if (error.code === "ARCHIVE_MANIFEST_INVALID" || error.code === "PACK_MANIFEST_MISSING")
          throw new ApiFailure("ARCHIVE_CORRUPT", 503, error.message);
        if (["PACK_NOT_FOUND", "ARCHIVE_MISSING"].includes(error.code))
          throw new ApiFailure("PACK_NOT_FOUND", 404, "证据包不存在。");
      }
      throw error;
    }
  });

  app.get("/v1/swarm/runs/:id/evidence-packs/:version/items/:itemId", async (c) => {
    const account = c.get("accountId");
    const runId = runIdOf(c);
    const versionRaw = c.req.param("version");
    if (!/^[1-9]\d{0,8}$/.test(versionRaw))
      throw new ApiFailure("INVALID_INPUT", 400, "证据包版本号无效。");
    const version = Number(versionRaw);
    if (!Number.isSafeInteger(version) || version < 1)
      throw new ApiFailure("INVALID_INPUT", 400, "证据包版本号无效。");
    const itemId = c.req.param("itemId");
    if (!/^[0-9a-f]{64}$/.test(itemId))
      throw new ApiFailure("INVALID_INPUT", 400, "条目编号无效。");
    const sidecarRaw = querySingle(c, "sidecar");
    const allowedSidecars = new Set([
      "toc",
      "pages.jsonl",
      "meta",
      "tree",
      "snippets",
      "transcript",
      "content.md",
      "headings",
    ]);
    if (sidecarRaw !== undefined && !allowedSidecars.has(sidecarRaw))
      throw new ApiFailure("INVALID_INPUT", 400, "sidecar 参数无效。");
    const archiveState = await getDeliveryArchiveState(account, runId, version).catch(() => null);
    if (archiveState !== "published")
      throw new ApiFailure("PACK_NOT_FOUND", 404, "证据包不存在或尚未发布。");
    let opened: Awaited<ReturnType<typeof openPackItem>>;
    try {
      opened = await openPackItem(
        { account, runId, version },
        itemId,
        sidecarRaw as never | undefined,
      );
    } catch (error) {
      if (error instanceof ApiFailure) {
        if (error.code === "ARCHIVE_CORRUPT") throw error;
        if (["PACK_ITEM_NOT_FOUND", "PACK_NOT_FOUND", "ARCHIVE_MISSING"].includes(error.code))
          throw new ApiFailure("PACK_ITEM_NOT_FOUND", 404, "证据包条目不存在。");
      }
      throw error;
    }
    const safeName = sidecarRaw ? `${itemId}-${sidecarRaw.replace(/[^A-Za-z0-9._-]/g, "_")}` : itemId;
    const abort = () => {
      void opened.body.cancel().catch(() => undefined);
    };
    c.req.raw.signal.addEventListener("abort", abort, { once: true });
    return new Response(opened.body, {
      status: 200,
      headers: {
        "content-type": opened.mime,
        "content-length": String(opened.bytes),
        etag: `"${opened.sha256}"`,
        "x-content-type-options": "nosniff",
        "cache-control": "private, max-age=0, no-store",
        "content-disposition": `inline; filename="${safeName}"`,
      },
    });
  });

  app.get("/v1/swarm/runs/:id/members/:memberId/log", async (c) => {
    const account = c.get("accountId");
    const runId = runIdOf(c);
    const memberId = c.req.param("memberId");
    if (!memberId || memberId.length > 120)
      throw new ApiFailure("MEMBER_NOT_FOUND", 404, "这名队员不存在。");
    const after = Number(c.req.query("after") ?? 0);
    if (!Number.isSafeInteger(after) || after < 0)
      throw new ApiFailure("INVALID_CURSOR", 400, "游标无效。");
    return c.json(await swarm.memberLog(account, runId, memberId, after, { readOnly: true }));
  });

  app.post("/v1/swarm/runs/:id/posts", async (c) => {
    const account = c.get("accountId");
    const runId = runIdOf(c);
    return mutate(c, db, Post, async (_client, input) => {
      // 契约里「留言」只写了一种对象：存下来的那条留言。@队员 生成的 mention
      // 干预跟随事件流下发，不和留言挤在同一个响应形状里。
      const outcome = await swarm.createPost(account, runId, input);
      return { status: 201 as const, body: JSON.parse(JSON.stringify(outcome.post)) };
    });
  });

  app.post("/v1/swarm/runs/:id/interventions", async (c) => {
    const account = c.get("accountId");
    const runId = runIdOf(c);
    const response = await mutate(c, db, Intervene, async (_client, input) => {
      // 契约 §2：干预返回一个 Intervention；立即是 received，后续状态走事件。
      const outcome = await swarm.createIntervention(account, runId, input);
      return { status: 201 as const, body: JSON.parse(JSON.stringify(outcome.intervention)) };
    });
    await wakeDriver();
    return response;
  });

  /**
   * 事件流：每帧 `data: {seq,at,runId,dossierId,type,data}`，心跳 `: ping`。
   * 断线重连带最后一条 seq 回来，服务端只补之后的事件。
   */
  app.get("/v1/swarm/runs/:id/stream", async (c) => {
    const account = c.get("accountId");
    const runId = runIdOf(c);
    let cursor = Number(c.req.query("after") ?? 0);
    if (!Number.isFinite(cursor) || cursor < 0) cursor = 0;
    // 先确认这次运行属于这个账户：不然 SSE 会一直挂着一条不存在的流。
    await swarm.run(account, runId);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        let closed = false;
        const push = (text: string) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(text));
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
        const startedAt = Date.now();
        const MAX_MS = 30 * 60_000;
        const tick = setInterval(() => {
          void (async () => {
            if (closed) return;
            try {
              let events: Awaited<ReturnType<typeof swarm.events>> = [];
              // 一次一拍可能装不下（回放时常见）：一拍里一直取到取完，
              // 这样从头回放与分页时间线的条数才一致（验收里 47 对 26）。
              for (let round = 0; round < 20; round += 1) {
                const batch = await swarm.events(account, runId, cursor, 500, {
                  readOnly: true,
                });
                events = events.concat(batch);
                if (batch.length < 500) break;
                cursor = batch[batch.length - 1].seq;
              }
              for (const event of events) {
                cursor = event.seq;
                push(`data: ${JSON.stringify(event)}\n\n`);
              }
              const run = await swarm.run(account, runId);
              if (["done", "partial", "unresolved", "cancelled", "failed"].includes(run.state) && !events.length) {
                const archive = await db
                  .withAccountSnapshot(account, async (client) => {
                    const row = (
                      await client.query(
                        `select archive_state from swarm_delivery
                          where account_id=$1 and run_id=$2
                          order by version desc limit 1`,
                        [account, runId],
                      )
                    ).rows[0] as { archive_state?: string } | undefined;
                    return row?.archive_state ?? null;
                  })
                  .catch(() => null);
                if (archive === "pending") return; // 等发布完成/失败后再收流
                push(
                  `data: ${JSON.stringify({
                    done: true,
                    state: run.state,
                    ...(archive ? { archiveState: archive } : {}),
                  })}\n\n`,
                );
                finish();
                return;
              }
              if (Date.now() - startedAt > MAX_MS) {
                push(`data: ${JSON.stringify({ done: true, state: "timeout" })}\n\n`);
                finish();
              }
            } catch {
              /* 下一拍再试 */
            }
          })();
        }, 500);
        const beat = setInterval(() => push(": ping\n\n"), 15000);
        c.req.raw.signal.addEventListener("abort", finish);
      },
    });
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      },
    });
  });

  // ── 通用契约起草（create_contract）与轻量智能搜索（smart_search）──────────
  const DraftTargetSchema = z.object({
    targetId: z.string().min(1).max(80).optional(),
    label: z.string().min(1).max(240),
    context: z.record(z.string(), z.unknown()).optional(),
    requiredDimensions: z.array(z.string().min(1).max(80)).max(12).optional(),
  });
  const DraftBudgetSchema = z
    .object({
      rounds: z.number().int().min(1).max(8).optional(),
      minutes: z.number().int().min(3).max(60).optional(),
      maxConcurrent: z.number().int().min(1).max(8).optional(),
      maxCny: z.number().min(0.5).max(50).optional(),
    })
    .optional();
  const AssetKindEnum = z.enum([
    "direct_pdf",
    "git_repo",
    "captioned_video",
    "high_res_image",
    "geo_point",
    "readable_webpage",
  ]);
  const DraftContractBody = z.union([
    z
      .object({
        preset: z.literal("audit_claims"),
        topic: z.string().min(1).max(300),
        claims: z
          .array(
            z.object({
              id: z.string().min(1).max(80).optional(),
              statement: z.string().min(1).max(1200),
              sourceUrl: z.string().max(1000).optional(),
              context: z.string().max(600).optional(),
            }),
          )
          .min(1)
          .max(20),
        budget: DraftBudgetSchema,
      })
      .strict(),
    z
      .object({
        objective: z.string().min(1).max(1200),
        mode: z.enum(["discovery", "audit", "supplement"]).optional(),
        interactionPolicy: z.enum(["autonomous", "confirm_plan"]).optional(),
        targets: z.array(DraftTargetSchema).max(20).optional(),
        expectedOutput: z.string().max(2000).optional(),
        assetKinds: z.array(AssetKindEnum).max(6).optional(),
        budget: DraftBudgetSchema,
        retention: z
          .object({
            archiveEvidencePack: z.boolean().optional(),
            archiveJunk: z.boolean().optional(),
          })
          .optional(),
      })
      .strict(),
  ]);

  app.post("/v1/swarm/contracts/draft", async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = DraftContractBody.safeParse(raw);
    if (!parsed.success) {
      throw new ApiFailure("INVALID_INPUT", 400, "契约起草参数不符合要求。", {
        issues: parsed.error.issues.slice(0, 6),
      });
    }
    const body = parsed.data;
    if ("preset" in body && body.preset === "audit_claims") {
      const contract = buildAuditClaimsContract({
        topic: body.topic,
        claims: body.claims,
        ...(body.budget ? { budget: body.budget } : {}),
      });
      return c.json({
        contract,
        source: "deterministic",
        notes: [`已生成独立审查契约（${contract.targets?.length ?? 0} 条待审论断）。`],
        validation: { valid: true },
      });
    }
    const drafted = await draftSwarmContract(body as ContractDraftInput, {
      ...(dependencies.draftContractLlm
        ? {
            callLlmJson: (args) =>
              dependencies.draftContractLlm!(args, {
                account: c.get("accountId"),
                dossier: null,
                bench: "research",
                role: "assist",
                purpose: "research_json",
              }),
          }
        : {}),
    });
    return c.json({
      ...drafted,
      validation: { valid: true },
    });
  });

  const SmartSearchBody = z
    .object({
      query: z.string().min(1).max(400).optional(),
      maxResults: z.number().int().min(1).max(12).optional(),
      fetchTopN: z.number().int().min(0).max(4).optional(),
      urls: z.array(z.string().url().max(1500)).max(4).optional(),
    })
    .strict();

  app.post("/v1/sensing/smart-search", async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = SmartSearchBody.safeParse(raw);
    if (!parsed.success || (!parsed.data.query && !(parsed.data.urls?.length))) {
      throw new ApiFailure("INVALID_INPUT", 400, "请提供 query 或 urls。");
    }
    const startedAt = Date.now();
    const { query, maxResults = 8, fetchTopN = 0, urls = [] } = parsed.data;
    let provider: string | null = null;
    let results: Array<{ title: string; url: string; snippet: string }> = [];
    if (query) {
      const searchOut = await publicWebSearch(query).catch(() => ({
        provider: null as string | null,
        results: [] as Array<{ title: string; url: string; snippet: string }>,
      }));
      provider = searchOut.provider ?? null;
      results = (searchOut.results ?? []).slice(0, maxResults).map((r) => ({
        title: String(r.title ?? ""),
        url: String(r.url ?? ""),
        snippet: String(r.snippet ?? ""),
      }));
    }
    const toFetch = [
      ...urls,
      ...results.slice(0, fetchTopN).map((r) => r.url),
    ].filter((u, idx, arr) => u && arr.indexOf(u) === idx).slice(0, 4);

    const pages = await Promise.all(
      toFetch.map(async (url) => {
        try {
          const out = await readExploreLink({ url, saveImages: false });
          if (out.ok) {
            return {
              url,
              ok: true,
              platform: out.platform,
              title: out.title ?? null,
              author: out.author ?? null,
              publishedAt: out.publishedAt ?? null,
              text: (out.text ?? "").slice(0, 12000),
              imagesCount: out.images?.length ?? 0,
            };
          }
          return {
            url,
            ok: false,
            error: out.message ?? "读取失败",
            captchaBlocked: Boolean((out as { captchaBlocked?: boolean }).captchaBlocked),
          };
        } catch (err) {
          return {
            url,
            ok: false,
            error: String((err as Error)?.message ?? err).slice(0, 200),
          };
        }
      }),
    );

    return c.json({
      query: query ?? null,
      provider,
      results,
      pages,
      elapsedMs: Date.now() - startedAt,
    });
  });
}
