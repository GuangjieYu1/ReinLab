/**
 * 56 · AUTO 自动化引擎工作台 HTTP API（Batch 1）。
 *
 * 全部读写复用 automation/service 与 worker 的持久化结果：写请求走 mutate
 * （Idempotency-Key、同源、CSRF、回执），读接口走 withAccountSnapshot。
 */
import { randomUUID } from "node:crypto";
import type { Hono } from "hono";
import { z } from "zod";
import { Automation, AutomationCockpit } from "@reinlab/contracts";
import type { Database } from "../db/database";
import type { LabExecRunner } from "../kernel/lab-exec";
import type { MagpieJsonPort } from "../automation/assistant/oncall";
import type { SwarmService } from "../swarm/service";
import type { SwarmDriver } from "../swarm/driver";
import {
  dispatchDelegation,
  getDelegation,
  listDelegations,
} from "../swarm/delegation";
import { createDossier } from "../dossier/service";
import { ApiFailure, denied } from "./errors";
import { mutate, type ApiEnv } from "./context";
import {
  buildExecutionOverlay,
  applyFlowPatchTx,
  assertFlowWritable,
  compileFlowCockpitTx,
  createAutomationFlowTx,
  createLabelTx,
  createReplayRequestTx,
  createRunRequestTx,
  ensureAviationTemplateTx,
  ensurePublicTemplateTx,
  getFlowCockpitFrame,
  getFlowDetail,
  getJob,
  getReplaySummary,
  getRevisionRow,
  getRunDetail,
  ingestObservationsTx,
  listFlowRuns,
  listFlowVersions,
  listNodeTraces,
  listReplayEntities,
  loadFlowContext,
  openFlowCockpitStream,
  patchFlowCockpitBlueprintTx,
  publishFlowTx,
  queryBaseline,
  readTap,
  runFlowModelEval,
  seedFlowCockpitDatasetTx,
} from "../automation/service";
import {
  adoptSwarmRepo,
  buildAutoSwarmContract,
  extractReposFromSwarmPayload,
  scoutGithubRepos,
} from "../automation/cockpit/swarm-bridge";
import { CasStore, registerCasFile } from "../automation/trace/cas";
import { loadIncidentContext } from "../automation/assistant/bundle";
import {
  ensureSystemTopologyTx,
  getSystemPackets,
  getSystemTopology,
} from "../automation/system/topology";
import { isPublicTemplateSlug } from "../automation/templates/public-templates";
import { programHashOf, validateProgramSource } from "../automation/engine/python";
import {
  canonicalJson,
  isUuid,
  isoOf,
  sha256Hex,
} from "../automation/common";

export type AutomationApiDependencies = {
  db: Database;
  kernelHome?: string;
  magpieChatJson?: MagpieJsonPort;
  labExecRunner?: LabExecRunner;
  dockerHost?: string;
  wake?: () => void | Promise<void>;
  swarm?: SwarmService;
  swarmDriver?: SwarmDriver;
};

const CreateFlowSchema = z.union([
  z.object({ title: z.string().trim().min(1).max(200) }).strict(),
  z.object({ existingDossierId: Automation.U }).strict(),
]);
const EmptySchema = z.object({}).strict();
const RunStartSchema = z.union([
  z
    .object({
      mode: z.literal("dry_run"),
      rev: z.number().int().min(1),
      sampleRunId: Automation.U.optional(),
      limit: z.number().int().min(1).max(1000).optional(),
    })
    .strict(),
  z
    .object({
      mode: z.literal("live"),
      version: z.number().int().min(1),
    })
    .strict(),
]);
const ReplayStartSchema = z
  .object({
    rev: z.number().int().min(1),
    baseVersion: z.number().int().min(1).nullable(),
    target: z
      .object({
        runId: Automation.U,
        ruleId: Automation.Id,
        entityKey: z.string().min(1).max(160),
      })
      .strict()
      .optional(),
  })
  .strict();
const PublishSchema = z
  .object({
    rev: z.number().int().min(1),
    baseVersion: z.number().int().min(1).nullable(),
    diffId: Automation.U,
    draftHash: Automation.Hash,
  })
  .strict();
const LabelSchema = z
  .object({
    runId: Automation.U,
    ruleId: Automation.Id,
    entityKey: z.string().min(1).max(160),
    label: z.enum(["golden_tp", "fp", "positive", "negative"]),
    reason: z.string().min(1).max(1000),
    evidenceRef: Automation.Hash.optional(),
    expectedRevision: z.number().int().min(0).optional(),
  })
  .strict();
const ProgramSchema = z.object({ source: z.string() }).strict();
const ChatSchema = z
  .object({
    threadId: Automation.U.optional(),
    message: z.string().trim().min(1).max(8000),
    rev: z.number().int().min(1),
    incidentId: Automation.U.optional(),
    runId: Automation.U.optional(),
    selectionContext: Automation.SelectionContext.optional(),
  })
  .strict();

const EvalRunSchema = z
  .object({
    caseLimit: z.number().int().min(1).max(6).optional(),
    promptHint: z.string().trim().max(600).optional(),
    cooldownMs: z.number().int().min(0).max(2000).optional(),
  })
  .strict();

const SwarmScoutSchema = z
  .object({
    query: z.string().trim().min(1).max(240),
    mode: z.enum(["fast_github", "full_swarm"]).default("fast_github"),
    objective: z.string().trim().max(600).optional(),
    constraints: z.string().trim().max(400).optional(),
  })
  .strict();

const SwarmAdoptSchema = z
  .object({
    repoFullName: z.string().trim().min(1).max(160),
    repoUrl: z.string().trim().min(1).max(300),
    architectureSummary: z.string().trim().max(800).default(""),
    coreFiles: z.array(z.string().max(120)).max(24).default([]),
    adoptMode: z.enum(["inspire_ir", "extract_script", "wrap_repo"]),
    userGoal: z.string().trim().min(1).max(1200),
    rev: z.number().int().min(1).optional(),
  })
  .strict();

function notifyWake(deps: AutomationApiDependencies): void {
  if (!deps.wake) return;
  try {
    const pending = deps.wake();
    if (
      pending &&
      typeof (pending as Promise<unknown>).catch === "function"
    )
      void (pending as Promise<unknown>).catch(() => undefined);
  } catch {
    /* wake 只加速，失败由轮询恢复 */
  }
}

function casOf(deps: AutomationApiDependencies, accountId: string): CasStore | null {
  if (!deps.kernelHome) return null;
  return new CasStore(deps.kernelHome, accountId);
}

type OverlayBuildResult = {
  overlay: Automation.CanvasExecutionOverlay;
  ir: Automation.FlowIR;
  meta: {
    asOf: string;
    seq: number;
    irHash: string;
    flowVersion: number;
    rev: number;
    mode: string;
  };
};

async function loadRunOverlay(
  db: Database,
  cas: CasStore | null,
  accountId: string,
  dossierId: string,
  runId: string,
  options: { flowVersion?: number } = {},
): Promise<OverlayBuildResult> {
  if (!isUuid(runId)) throw denied();
  const data = await db.withAccountSnapshot(accountId, async (client) => {
    const row = (
      await client.query(
        `select r.run_id,r.dossier_id,r.run_seq,r.mode,r.version,r.rev,r.ir_hash,
                r.as_of,r.issues,rev.ir
           from auto_run r
           left join auto_revision rev
             on rev.account_id=r.account_id and rev.dossier_id=r.dossier_id
            and rev.rev=r.rev
          where r.account_id=$1 and r.dossier_id=$2 and r.run_id=$3`,
        [accountId, dossierId, runId],
      )
    ).rows[0];
    if (!row) throw denied();
    const stats = (
      await client.query(
        `select node_id,health,sketch,sentinels,edge_counts,coverage,trace_index_cas
           from auto_node_stats
          where account_id=$1 and run_id=$2 order by node_id`,
        [accountId, runId],
      )
    ).rows;
    const taps = (
      await client.query(
        `select node_id,tap_id,state,dropped_rows,manifest_cas,expires_at
           from auto_tap
          where account_id=$1 and run_id=$2 order by node_id,tap_id`,
        [accountId, runId],
      )
    ).rows;
    return { row, stats, taps };
  });
  const { row, stats, taps } = data;
  const ir = (row.ir ?? Automation.EMPTY_IR) as Automation.FlowIR;
  const flowVersion = Math.max(
    1,
    options.flowVersion ??
      (row.version === null || row.version === undefined ? 1 : Number(row.version)),
  );
  const traceCounts: Record<string, number> = {};
  if (cas) {
    for (const stat of stats) {
      const hash = stat.trace_index_cas ? String(stat.trace_index_cas) : null;
      if (!hash) continue;
      try {
        const index = await cas.getJson<{ entries?: unknown[] }>(hash);
        traceCounts[String(stat.node_id)] = Array.isArray(index.entries)
          ? index.entries.length
          : 0;
      } catch {
        traceCounts[String(stat.node_id)] = 0;
      }
    }
  }
  const asOf = isoOf(row.as_of);
  const seq = Number(row.run_seq ?? 0);
  const mode: Automation.CanvasExecutionOverlay["mode"] =
    String(row.mode) === "dry_run"
      ? { mode: "dry_run", runId, rev: Number(row.rev) }
      : { mode: "historical_run", runId, flowVersion };
  const issues = Array.isArray(row.issues) ? (row.issues as Automation.Issue[]) : [];
  const overlay = buildExecutionOverlay({
    dossierId,
    ir,
    irHash: String(row.ir_hash),
    asOf,
    seq,
    statsRows: stats.map((entry) => ({ ...entry, nodeId: entry.node_id })),
    tapRows: taps.map((entry) => ({
      ...entry,
      nodeId: entry.node_id,
      tapId: entry.tap_id,
    })),
    mode,
    issues,
    traceCounts,
  });
  return {
    overlay,
    ir,
    meta: {
      asOf,
      seq,
      irHash: String(row.ir_hash),
      flowVersion,
      rev: Number(row.rev),
      mode: String(row.mode),
    },
  };
}

export function registerAutomationApi(
  app: Hono<ApiEnv>,
  deps: AutomationApiDependencies,
): void {
  const db = deps.db;

  // ── 流程与模板 ───────────────────────────────────────────────
  app.post("/v1/automation/flows", (c) =>
    mutate(c, db, CreateFlowSchema, async (client, input) => {
      const result = await createAutomationFlowTx(
        client,
        c.get("accountId"),
        input,
      );
      return { status: result.status, body: result.body };
    }),
  );

  app.post("/v1/automation/templates/:slug/ensure", async (c) => {
    const slug = c.req.param("slug");
    if (slug !== "aviation-risk" && !isPublicTemplateSlug(slug))
      throw new ApiFailure("TEMPLATE_NOT_FOUND", 404, "找不到该内建模板。");
    const response = await mutate(c, db, EmptySchema, async (client) => {
      const result = isPublicTemplateSlug(slug)
        ? await ensurePublicTemplateTx(client, c.get("accountId"), slug)
        : await ensureAviationTemplateTx(client, c.get("accountId"));
      return { status: result.status, body: result.body as any };
    });
    if (response.status === 202) notifyWake(deps);
    return response;
  });

  // ── SYS-000 常驻只读全平台脉络 ───────────────────────────────
  app.post("/v1/automation/system/ensure", (c) =>
    mutate(c, db, EmptySchema, async (client) => {
      const result = await ensureSystemTopologyTx(client, c.get("accountId"));
      return { status: 200, body: result };
    }),
  );

  app.get("/v1/automation/system/topology", async (c) => {
    const result = await getSystemTopology(db, c.get("accountId"), {
      since: c.req.query("since"),
      windowSec: c.req.query("windowSec"),
    });
    return c.json(result);
  });

  app.get("/v1/automation/system/packets", async (c) => {
    const result = await getSystemPackets(db, c.get("accountId"), {
      elementId: c.req.query("elementId"),
      cursor: c.req.query("cursor"),
      limit: c.req.query("limit"),
    });
    return c.json(result);
  });

  app.get("/v1/automation/jobs/:jobId", async (c) => {
    const job = await getJob(db, c.get("accountId"), c.req.param("jobId"));
    return c.json(job);
  });

  app.get("/v1/automation/flows/:dossierId", async (c) => {
    const detail = await getFlowDetail(
      db,
      c.get("accountId"),
      c.req.param("dossierId"),
      { ver: c.req.query("ver"), rev: c.req.query("rev") },
    );
    return c.json(detail);
  });

  app.get("/v1/automation/flows/:dossierId/versions", async (c) => {
    const page = await listFlowVersions(
      db,
      c.get("accountId"),
      c.req.param("dossierId"),
      { cursor: c.req.query("cursor"), limit: c.req.query("limit") },
    );
    return c.json(page);
  });

  app.get("/v1/automation/flows/:dossierId/runs", async (c) => {
    const page = await listFlowRuns(
      db,
      c.get("accountId"),
      c.req.param("dossierId"),
      { cursor: c.req.query("cursor"), limit: c.req.query("limit") },
    );
    return c.json(page);
  });

  app.post("/v1/automation/flows/:dossierId/patches", (c) =>
    mutate(c, db, Automation.Patch, async (client, input) => {
      const result = await applyFlowPatchTx(
        client,
        c.get("accountId"),
        c.req.param("dossierId"),
        input,
      );
      return { status: 200, body: result };
    }),
  );

  app.post("/v1/automation/flows/:dossierId/programs", async (c) => {
    const accountId = c.get("accountId");
    const dossierId = c.req.param("dossierId");
    const raw = await c.req.json().catch(() => {
      throw new ApiFailure("INVALID_INPUT", 400, "请求不是有效的JSON。");
    });
    const parsed = ProgramSchema.safeParse(raw);
    if (!parsed.success)
      throw new ApiFailure("INVALID_INPUT", 400, "请求字段不符合要求，请检查输入。");
    validateProgramSource(parsed.data.source);
    const programHash = programHashOf(parsed.data.source);
    const cas = casOf(deps, accountId);
    if (!cas)
      throw new ApiFailure("CAS_UNAVAILABLE", 503, "缺少 CAS 存储根。");
    const written = await cas.putRawText(parsed.data.source);
    if (written.hash !== programHash)
      throw new ApiFailure("CAS_CORRUPTED", 503, "程序源码摘要校验失败。");
    return mutate(c, db, ProgramSchema, async (client, input) => {
      const flow = await loadFlowContext(client, accountId, dossierId, {
        createFlow: false,
      });
      assertFlowWritable(flow);
      await registerCasFile(client, accountId, written, {
        ownerType: "program",
        ownerId: dossierId,
        slot: `program:${programHash}`,
        pinned: true,
      });
      void input;
      return { status: 201, body: { programHash } };
    });
  });

  app.post("/v1/automation/flows/:dossierId/runs", async (c) => {
    const response = await mutate(c, db, RunStartSchema, async (client, input) => {
      const result = await createRunRequestTx(
        client,
        c.get("accountId"),
        c.req.param("dossierId"),
        input,
      );
      return { status: result.status, body: result.body };
    });
    if (response.status === 202) notifyWake(deps);
    return response;
  });

  app.get("/v1/automation/flows/:dossierId/runs/:runId", async (c) => {
    const accountId = c.get("accountId");
    const cas = casOf(deps, accountId);
    const detail = await getRunDetail(
      db,
      cas,
      accountId,
      c.req.param("dossierId"),
      c.req.param("runId"),
    );
    return c.json(detail);
  });

  app.get(
    "/v1/automation/flows/:dossierId/runs/:runId/nodes/:nodeId/traces",
    async (c) => {
      const accountId = c.get("accountId");
      const cas = casOf(deps, accountId);
      const page = await listNodeTraces(
        db,
        cas,
        accountId,
        c.req.param("dossierId"),
        c.req.param("runId"),
        c.req.param("nodeId"),
        {
          entityKey: c.req.query("entityKey"),
          uid: c.req.query("uid"),
          cursor: c.req.query("cursor"),
          limit: c.req.query("limit"),
        },
      );
      return c.json(page);
    },
  );

  app.get(
    "/v1/automation/flows/:dossierId/runs/:runId/nodes/:nodeId/taps/:tapId",
    async (c) => {
      const accountId = c.get("accountId");
      const cas = casOf(deps, accountId);
      const result = await readTap(
        db,
        cas,
        accountId,
        c.req.param("dossierId"),
        c.req.param("runId"),
        c.req.param("nodeId"),
        c.req.param("tapId"),
        { cursor: c.req.query("cursor"), limit: c.req.query("limit") },
      );
      return c.json(result);
    },
  );

  app.post("/v1/automation/flows/:dossierId/ingest", async (c) => {
    const accountId = c.get("accountId");
    const dossierId = c.req.param("dossierId");
    const idempotencyKey = c.req.header("Idempotency-Key") ?? "";
    const response = await mutate(
      c,
      db,
      Automation.IngestRequest,
      async (client, input) => {
        const result = await ingestObservationsTx(
          client,
          accountId,
          dossierId,
          input,
          idempotencyKey,
        );
        return { status: result.status, body: result.body as any };
      },
    );
    if (response.status === 202) notifyWake(deps);
    return response;
  });

  app.get("/v1/automation/flows/:dossierId/baselines", async (c) => {
    const result = await queryBaseline(
      db,
      c.get("accountId"),
      c.req.param("dossierId"),
      {
        metric: c.req.query("metric"),
        route: c.req.query("route"),
        at: c.req.query("at"),
        leadMinutes: c.req.query("leadMinutes"),
        leadBucket: c.req.query("leadBucket"),
        flightDate: c.req.query("flightDate"),
      },
    );
    return c.json(result as any);
  });

  // ── 标注 / 回放 / 发布 ───────────────────────────────────────
  app.post("/v1/automation/flows/:dossierId/labels", (c) =>
    mutate(c, db, LabelSchema, async (client, input) => {
      const evidenceRef =
        input.evidenceRef ??
        sha256Hex(
          canonicalJson({
            runId: input.runId,
            ruleId: input.ruleId,
            entityKey: input.entityKey,
            label: input.label,
            reason: input.reason,
          }),
        );
      const result = await createLabelTx(
        client,
        c.get("accountId"),
        c.req.param("dossierId"),
        {
          runId: input.runId,
          ruleId: input.ruleId,
          entityKey: input.entityKey,
          label: input.label,
          reason: input.reason,
          evidenceRef,
          ...(input.expectedRevision !== undefined
            ? { expectedRevision: input.expectedRevision }
            : {}),
        },
      );
      return { status: result.status, body: result.body };
    }),
  );

  app.post("/v1/automation/flows/:dossierId/replays", async (c) => {
    const response = await mutate(
      c,
      db,
      ReplayStartSchema,
      async (client, input) => {
        const result = await createReplayRequestTx(
          client,
          c.get("accountId"),
          c.req.param("dossierId"),
          input,
        );
        return { status: result.status, body: result.body };
      },
    );
    if (response.status === 202) notifyWake(deps);
    return response;
  });

  app.get("/v1/automation/flows/:dossierId/replays/:diffId", async (c) => {
    const accountId = c.get("accountId");
    const dossierId = c.req.param("dossierId");
    const diffId = c.req.param("diffId");
    const summaryRes = await getReplaySummary(
      db,
      accountId,
      dossierId,
      diffId,
    );
    const summary = summaryRes.summary;
    const meta = await db.withAccountSnapshot(accountId, async (client) => {
      const replay = (
        await client.query(
          `select r.rev,r.draft_hash,r.base_version,rev.ir,
                  r.gate->'targetKey'->>'runId' target_run_id
             from auto_replay r
             join auto_revision rev
               on rev.account_id=r.account_id and rev.dossier_id=r.dossier_id
              and rev.rev=r.rev
            where r.account_id=$1 and r.dossier_id=$2 and r.diff_id=$3`,
          [accountId, dossierId, diffId],
        )
      ).rows[0];
      if (!replay) throw denied();
      const transitionRuns = (
        await client.query(
          `select distinct run_id from auto_transition
            where account_id=$1 and diff_id=$2 order by run_id`,
          [accountId, diffId],
        )
      ).rows.map((row) => String(row.run_id));
      return {
        rev: Number(replay.rev),
        draftHash: String(replay.draft_hash),
        candidateIr: replay.ir as Automation.FlowIR,
        targetRunId:
          typeof replay.target_run_id === "string" ? replay.target_run_id : null,
        transitionRuns,
      };
    });
    let runId = c.req.query("runId");
    const allowed = new Set(meta.transitionRuns);
    if (meta.targetRunId) allowed.add(meta.targetRunId);
    if (!runId || !isUuid(runId) || !allowed.has(runId)) {
      runId =
        meta.targetRunId && allowed.has(meta.targetRunId)
          ? meta.targetRunId
          : meta.transitionRuns[0];
    }
    if (!runId) return c.json({ summary });
    const cas = casOf(deps, accountId);
    const before = await loadRunOverlay(db, cas, accountId, dossierId, runId);
    const after = buildExecutionOverlay({
      dossierId,
      ir: meta.candidateIr,
      irHash: meta.draftHash,
      asOf: before.meta.asOf,
      seq: before.meta.seq,
      statsRows: [],
      tapRows: [],
      mode: { mode: "dry_run", runId, rev: meta.rev },
      issues: [],
    });
    const overlay: Record<string, unknown> = {
      schemaVersion: 1,
      dossierId,
      irHash: meta.draftHash,
      asOf: before.meta.asOf,
      seq: before.meta.seq,
      nodes: after.nodes,
      edges: after.edges,
      issues: [],
      mode: {
        mode: "replay_diff",
        runId,
        diffId,
        beforeHash: before.meta.irHash,
        afterHash: meta.draftHash,
        beforeNodes: before.overlay.nodes,
        beforeEdges: before.overlay.edges,
        summary,
      },
    };
    return c.json({ summary, overlay });
  });

  app.get(
    "/v1/automation/flows/:dossierId/replays/:diffId/entities",
    async (c) => {
      const page = await listReplayEntities(
        db,
        c.get("accountId"),
        c.req.param("dossierId"),
        c.req.param("diffId"),
        {
          before: c.req.query("before"),
          after: c.req.query("after"),
          cursor: c.req.query("cursor"),
          limit: c.req.query("limit"),
        },
      );
      return c.json(page);
    },
  );

  app.post("/v1/automation/flows/:dossierId/publish", (c) =>
    mutate(c, db, PublishSchema, async (client, input) => {
      const result = await publishFlowTx(
        client,
        c.get("accountId"),
        c.req.param("dossierId"),
        input,
      );
      return { status: result.status, body: result.body };
    }),
  );

  // ── 事件证据与值班对话 ───────────────────────────────────────
  app.get(
    "/v1/automation/flows/:dossierId/incidents/:incidentId",
    async (c) => {
      const accountId = c.get("accountId");
      const dossierId = c.req.param("dossierId");
      const cas = casOf(deps, accountId);
      if (!cas)
        throw new ApiFailure("CAS_UNAVAILABLE", 503, "缺少 CAS 存储根。");
      const context = await loadIncidentContext({
        db,
        cas,
        account: accountId,
        dossierId,
        incidentId: c.req.param("incidentId"),
        query: {
          run: c.req.query("run"),
          ver: c.req.query("ver"),
          focusNode: c.req.query("focusNode"),
          entity: c.req.query("entity"),
        },
      });
      const built = await loadRunOverlay(
        db,
        cas,
        accountId,
        dossierId,
        context.runId,
        { flowVersion: context.flowVersion },
      );
      return c.json({
        report: context.report,
        bundle: context.bundle,
        overlay: built.overlay,
        ir: context.ir,
        issues: context.issues,
      });
    },
  );

  app.post("/v1/automation/flows/:dossierId/chat", async (c) => {
    const accountId = c.get("accountId");
    const dossierId = c.req.param("dossierId");
    const response = await mutate(c, db, ChatSchema, async (client, input) => {
      const flow = await loadFlowContext(client, accountId, dossierId, {
        lock: true,
        createFlow: false,
      });
      assertFlowWritable(flow);
      const revision = await getRevisionRow(client, accountId, dossierId, input.rev);
      if (!revision)
        throw new ApiFailure("REVISION_NOT_FOUND", 404, "找不到对话绑定的修订。");
      if (input.incidentId) {
        const incident = await client.query(
          `select 1 from auto_incident
            where account_id=$1 and dossier_id=$2 and incident_id=$3`,
          [accountId, dossierId, input.incidentId],
        );
        if (!incident.rowCount) throw denied();
      }
      if (input.runId) {
        const run = await client.query(
          `select 1 from auto_run
            where account_id=$1 and dossier_id=$2 and run_id=$3`,
          [accountId, dossierId, input.runId],
        );
        if (!run.rowCount) throw denied();
      }
      if (input.threadId) {
        const existing = await client.query(
          `select distinct dossier_id from auto_message
            where account_id=$1 and thread_id=$2`,
          [accountId, input.threadId],
        );
        if (
          existing.rowCount &&
          existing.rows.some((row) => String(row.dossier_id) !== dossierId)
        )
          throw denied();
      }
      const jobId = randomUUID();
      const threadId = input.threadId ?? randomUUID();
      const payload = {
        threadId,
        message: input.message,
        rev: input.rev,
        ...(input.incidentId ? { incidentId: input.incidentId } : {}),
        ...(input.runId ? { runId: input.runId } : {}),
        ...(input.selectionContext ? { selectionContext: input.selectionContext } : {}),
      };
      await client.query(
        `insert into auto_job(account_id,job_id,dossier_id,kind,payload,state)
         values($1,$2,$3,'chat',$4::jsonb,'queued')`,
        [accountId, jobId, dossierId, JSON.stringify(payload)],
      );
      return {
        status: 202,
        body: { jobId, dossierId, state: "queued" },
      };
    });
    if (response.status === 202) notifyWake(deps);
    return response;
  });

  // ── Operations Cockpit Factory (Phase 1) ─────────────────────
  app.post("/v1/automation/flows/:dossierId/cockpit/compile", (c) =>
    mutate(
      c,
      db,
      AutomationCockpit.CompileCockpitRequest,
      async (client, input) => {
        const result = await compileFlowCockpitTx(
          client,
          c.get("accountId"),
          c.req.param("dossierId"),
          input,
          { kernelHome: deps.kernelHome },
        );
        return { status: 200, body: result as any };
      },
    ),
  );

  app.get("/v1/automation/flows/:dossierId/cockpit/frame", async (c) => {
    const result = await getFlowCockpitFrame(
      db,
      c.get("accountId"),
      c.req.param("dossierId"),
      {
        runId: c.req.query("runId"),
        entityKey: c.req.query("entityKey"),
        ver: c.req.query("ver"),
        rev: c.req.query("rev"),
      },
      { kernelHome: deps.kernelHome },
    );
    return c.json(result as any);
  });

  app.get("/v1/automation/flows/:dossierId/cockpit/stream", async (c) => {
    const rawInterval = Number(c.req.query("intervalMs") ?? 3000);
    const intervalMs = Number.isFinite(rawInterval)
      ? Math.min(15_000, Math.max(1000, Math.round(rawInterval)))
      : 3000;

    const live = await openFlowCockpitStream(
      db,
      c.get("accountId"),
      c.req.param("dossierId"),
      {
        entityKey: c.req.query("entityKey"),
        ver: c.req.query("ver"),
        rev: c.req.query("rev"),
      },
      { kernelHome: deps.kernelHome },
    );

    const encoder = new TextEncoder();
    const signal = c.req.raw.signal;
    let timer: ReturnType<typeof setInterval> | null = null;
    let inFlight = false;
    let stopped = false;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const cleanup = () => {
          if (stopped) return;
          stopped = true;
          if (timer) {
            clearInterval(timer);
            timer = null;
          }
          live.close();
          try {
            controller.close();
          } catch {
            /* stream already closed */
          }
        };

        const sendEvent = (event: string, data: unknown) => {
          if (stopped) return;
          try {
            controller.enqueue(
              encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
            );
          } catch {
            cleanup();
          }
        };

        signal?.addEventListener("abort", cleanup, { once: true });

        // Send immediate init + tick 1 frame
        sendEvent("init", {
          blueprint: live.initialTick.blueprint,
          profile: live.initialTick.profile,
          ir: live.session.ir,
        });
        sendEvent("frame", live.initialTick.frame);

        timer = setInterval(() => {
          if (stopped || inFlight) return;
          inFlight = true;
          void live
            .nextTick()
            .then((tick) => {
              if (!stopped) sendEvent("frame", tick.frame);
            })
            .catch(() => {
              if (!stopped) {
                try {
                  controller.enqueue(encoder.encode(`: heartbeat\n\n`));
                } catch {
                  cleanup();
                }
              }
            })
            .finally(() => {
              inFlight = false;
            });
        }, intervalMs);
        (timer as { unref?: () => void }).unref?.();
      },
      cancel() {
        if (!stopped) {
          stopped = true;
          if (timer) {
            clearInterval(timer);
            timer = null;
          }
          live.close();
        }
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  });

  app.patch("/v1/automation/flows/:dossierId/cockpit/blueprint", (c) =>
    mutate(
      c,
      db,
      AutomationCockpit.PatchBlueprintRequest,
      async (client, input) => {
        const result = await patchFlowCockpitBlueprintTx(
          client,
          c.get("accountId"),
          c.req.param("dossierId"),
          input,
          { kernelHome: deps.kernelHome },
        );
        return { status: 200, body: result as any };
      },
    ),
  );

  app.post("/v1/automation/flows/:dossierId/cockpit/seed", (c) =>
    mutate(
      c,
      db,
      AutomationCockpit.SeedCockpitDatasetRequest,
      async (client, input) => {
        const result = await seedFlowCockpitDatasetTx(
          client,
          c.get("accountId"),
          c.req.param("dossierId"),
          input,
        );
        return { status: 200, body: result as any };
      },
    ),
  );

  // ── Real Sequential Multi-Model Eval Arena ───────────────────
  app.post("/v1/automation/flows/:dossierId/eval/run", async (c) => {
    const accountId = c.get("accountId");
    const dossierId = c.req.param("dossierId");
    const rawBody = await c.req.json().catch(() => ({}));
    const parsed = EvalRunSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new ApiFailure("INVALID_INPUT", 400, "评测启动参数不合法。");
    }
    const result = await runFlowModelEval(db, accountId, dossierId, parsed.data, {
      magpieChatJson: deps.magpieChatJson,
    });
    return c.json(result as any, 200);
  });

  // ── AUTO <-> Swarm (群研) Cross-Bench Bridge & GitHub Scout ──
  app.post("/v1/automation/flows/:dossierId/swarm/scout", async (c) => {
    const accountId = c.get("accountId");
    const dossierId = c.req.param("dossierId");
    const rawBody = await c.req.json().catch(() => undefined);
    const parsed = SwarmScoutSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new ApiFailure("INVALID_INPUT", 400, "开源侦察参数不合法，请提供非空 query。");
    }
    const input = parsed.data;
    // Verify dossier access
    await db.withAccountSnapshot(accountId, async (client) => {
      await loadFlowContext(client, accountId, dossierId, { createFlow: false });
    });

    if (input.mode === "full_swarm") {
      if (!deps.swarm) {
        throw new ApiFailure("SWARM_UNAVAILABLE", 503, "当前服务未挂载群研底座，请改用 fast_github 极速侦察。");
      }
      const contract = buildAutoSwarmContract({
        topic: input.query,
        objective: input.objective,
        constraints: input.constraints,
      });
      const idempotencyKey =
        c.req.header("idempotency-key") ??
        c.req.header("Idempotency-Key") ??
        `auto-scout-${dossierId.slice(0, 8)}-${Date.now()}`;
      const dispatched = await dispatchDelegation(
        db,
        accountId,
        {
          fromBench: "automation",
          fromDossierId: dossierId,
          question: contract.question,
          contract,
          idempotencyKey,
        },
        {
          createDossier: async (client, acct, dossierInput) => {
            const dossier = await createDossier(client, acct, dossierInput, "page");
            return { id: String(dossier.id) };
          },
          createRun: async (client, acct, runInput) => {
            const created = await deps.swarm!.createRun(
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
      await deps.swarmDriver?.tick?.().catch(() => undefined);
      const view = await getDelegation(db, accountId, dispatched.delegationId);
      return c.json(
        {
          mode: "full_swarm",
          delegationId: dispatched.delegationId,
          runId: dispatched.runId,
          researchDossierId: dispatched.researchDossierId,
          status: view.runState ?? view.state ?? "running",
          question: contract.question,
        },
        201,
      );
    }

    const result = await scoutGithubRepos({
      query: input.query,
      magpieChatJson: deps.magpieChatJson,
    });
    return c.json(result as any, 200);
  });

  app.get("/v1/automation/flows/:dossierId/swarm/status", async (c) => {
    const accountId = c.get("accountId");
    const dossierId = c.req.param("dossierId");
    await db.withAccountSnapshot(accountId, async (client) => {
      await loadFlowContext(client, accountId, dossierId, { createFlow: false });
    });
    const list = await listDelegations(db, accountId, dossierId);
    const items = await Promise.all(
      list.slice(0, 12).map(async (item) => {
        let runState: string | null = item.runState ?? null;
        let repos: ReturnType<typeof extractReposFromSwarmPayload> = [];
        let reportExcerpt: string | null = null;
        if (deps.swarm && item.runId) {
          const snap = await deps.swarm.snapshot(accountId, item.runId).catch(() => null);
          if (snap) {
            runState = snap.run.state;
            reportExcerpt = snap.report?.narrative ? snap.report.narrative.slice(0, 400) : null;
            repos = extractReposFromSwarmPayload(
              (snap as unknown as { contractResult?: unknown; report?: unknown }).contractResult ??
                snap.report,
            );
          }
        }
        const reqObj = item.request ?? {};
        const question = typeof reqObj.question === "string" ? reqObj.question : "";
        return {
          delegationId: item.id,
          state: item.state,
          runState,
          question,
          runId: item.runId ?? null,
          researchDossierId: item.researchDossierId ?? null,
          createdAt: item.createdAt,
          repos,
          reportExcerpt,
        };
      }),
    );
    return c.json({ dossierId, items });
  });

  app.post("/v1/automation/flows/:dossierId/swarm/adopt", async (c) => {
    const accountId = c.get("accountId");
    const dossierId = c.req.param("dossierId");
    const rawBody = await c.req.json().catch(() => undefined);
    const parsed = SwarmAdoptSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new ApiFailure("INVALID_INPUT", 400, "开源仓库采纳参数不合法。");
    }
    const input = parsed.data;
    const { currentIr } = await db.withAccountSnapshot(accountId, async (client) => {
      const flow = await loadFlowContext(client, accountId, dossierId, { createFlow: false });
      assertFlowWritable(flow);
      const targetRev = input.rev ?? flow.headRev;
      const revRow = await getRevisionRow(client, accountId, dossierId, targetRev);
      if (!revRow) {
        throw new ApiFailure("REVISION_NOT_FOUND", 404, "找不到待采纳的目标流程修订。");
      }
      return { currentIr: revRow.ir };
    });

    const cas = casOf(deps, accountId);
    const result = await adoptSwarmRepo({
      repoFullName: input.repoFullName,
      repoUrl: input.repoUrl,
      architectureSummary: input.architectureSummary,
      coreFiles: input.coreFiles,
      adoptMode: input.adoptMode,
      userGoal: input.userGoal,
      currentIr,
      magpieChatJson: deps.magpieChatJson,
      cas,
      registerCas: async (put) => {
        await db.withAccount(accountId, async (client) => {
          await registerCasFile(client, accountId, put, {
            ownerType: "program",
            ownerId: dossierId,
            slot: put.hash,
            expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
          });
        });
      },
      accountId,
      dossierId,
    });
    return c.json(result as any, 200);
  });
}
