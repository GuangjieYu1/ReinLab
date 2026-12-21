/**
 * 研究案卷工作台 REST 路由（55a §6）。
 *
 * 全部写请求走 api/context.ts:mutate（Idempotency-Key、同源、CSRF、事务回执）；
 * 读接口用 database.withAccountSnapshot（服务内部封装）；路径参数严格校验；
 * 导出与废料下载返回二进制流/文件并带 nosniff 与 private, no-store。
 */
import { createHash } from "node:crypto";
import type { Hono } from "hono";
import type pg from "pg";
import { z } from "zod";
import type { JsonValue, Research } from "@reinlab/contracts";
import { ApiFailure } from "./errors";
import { canonical, mutate, type ApiContext, type ApiEnv, type Receipt } from "./context";
import type { Database } from "../db/database";
import type { SwarmService } from "../swarm/service";
import { openJunk } from "../swarm/archive";
import { LOWER_SHA256_RE, LOWER_UUID_RE } from "../research/common";
import {
  caseHasCompilableSources,
  getResearchCaseDetail,
  listResearchCases,
  resolveCanonicalCase,
} from "../research/cases";
import {
  createSkill,
  deleteSkill,
  getSkill,
  listSkills,
  updateSkill,
} from "../research/skills";
import {
  launchCaseFromBlueprint,
  launchGapSupplement,
  runInterviewTurn,
} from "../research/interview";
import {
  getMasterReading,
  listMasterVersions,
  markCaseDirty,
  restoreMasterVersion,
} from "../research/master-compiler";
import { exportMaster } from "../research/export";
import { queryCaseVault } from "../research/vault";
import {
  cancelAutoLabRun,
  createAutoLabRun,
  getAutoLabRun,
  insertPreparedAutoLabRun,
  listAutoLabIterations,
  listAutoLabRuns,
  prepareAutoLabRunInput,
  requestLabFuse,
  type AutoLabDeps,
} from "../research/auto-lab";
import type { LabExecRunner } from "../kernel/lab-exec";
import { magpieChatJson } from "../research/magpie";

export type ResearchCaseApiDependencies = {
  db: Database;
  swarm?: Pick<SwarmService, "createRun">;
  kernelHome?: string;
  magpieChatJson?: typeof magpieChatJson;
  labExecRunner?: LabExecRunner;
  dockerHost?: string;
  wakeDriver?: (account: string, runId?: string) => Promise<unknown> | unknown;
  wakeMasterWorker?: () => void | Promise<void>;
  wakeAutoLabWorker?: () => void | Promise<void>;
};

// ── Zod 严格输入镜像（不信任 body.accountId 等任何额外字段）─────────

const EmptyInput = z.object({}).strict();

const SkillMode = z.enum(["discovery", "audit", "supplement"]);

const SkillTemplateFields = {
  formatLabel: z.string().trim().min(1).max(80),
  sections: z
    .array(z.string().trim().min(1).max(200))
    .min(1)
    .max(16),
  style: z.string().max(2000),
  lenses: z
    .array(z.string().trim().min(1).max(200))
    .max(16),
  sample: z.string().max(20_000),
  mode: SkillMode,
};

const CreateSkillInput = z
  .object({
    slug: z.string().min(1).max(64),
    ...SkillTemplateFields,
  })
  .strict();

const UpdateSkillInput = z
  .object({
    ...SkillTemplateFields,
    revision: z.number().int().min(1),
  })
  .strict();

const DeleteSkillInput = z
  .object({ revision: z.number().int().min(1) })
  .strict();

const InterviewTurnInput = z
  .object({
    revision: z.number().int().min(0),
    message: z.string().min(1).max(4000),
    skillSlug: z.string().max(64).nullable().optional(),
    materialRefs: z.array(z.string().min(1).max(300)).max(64).optional(),
  })
  .strict();

const LaunchInput = z
  .object({
    revision: z.number().int().min(0),
    sampleId: z.string().min(1).max(200),
  })
  .strict();

const SupplementInput = z
  .object({
    version: z.number().int().min(1),
    gapId: z.string().min(1).max(200),
  })
  .strict();

const RestoreInput = z
  .object({ expectedActive: z.number().int().min(1) })
  .strict();

const EvalCommand = z.union([
  z.tuple([
    z.literal("python3"),
    z.literal("-I"),
    z.literal("-B"),
    z.literal("eval.py"),
  ]),
  z.tuple([z.literal("node"), z.literal("eval.mjs")]),
]);

const LabFileInput = z
  .object({
    path: z.string().min(1).max(240),
    content: z.string(),
  })
  .strict();

const SeedRefInput = z
  .object({
    key: z.string().min(1).max(4096),
    description: z.string().max(500).optional(),
  })
  .strict();

const LabInputSchema = z
  .object({
    goal: z.string().trim().min(1).max(4000),
    metricName: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/),
    direction: z.enum(["max", "min"]),
    evalCommand: EvalCommand,
    budgetCny: z.literal(0),
    maxIterations: z.number().int().min(1).max(50),
    maxSeconds: z.number().int().min(10).max(3600),
    timeoutSeconds: z.number().int().min(1).max(120),
    seedRefs: z.array(SeedRefInput).max(64),
    autoFuseMaster: z.boolean().default(true),
    files: z.array(LabFileInput).max(200),
  })
  .strict()
  .refine((value) => value.timeoutSeconds <= value.maxSeconds, {
    message: "timeoutSeconds 不能超过 maxSeconds。",
    path: ["timeoutSeconds"],
  });

// ── 参数/查询解析辅助 ──────────────────────────────────────────────

function decodeParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function parsePositiveVersion(raw: unknown, allowActive = false): number | "active" {
  if (allowActive && raw === "active") return "active";
  if (typeof raw !== "string" || !/^[1-9]\d*$/.test(raw))
    throw new ApiFailure("INVALID_INPUT", 400, "版本号必须是正整数。");
  const numeric = Number(raw);
  if (!Number.isSafeInteger(numeric) || numeric < 1)
    throw new ApiFailure("INVALID_INPUT", 400, "版本号必须是正整数。");
  return numeric;
}

function singleQuery(c: { req: { query: (key: string) => string | undefined } }, key: string): string | undefined {
  const value = c.req.query(key);
  return value === "" ? undefined : value;
}

function queryNumber(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value))
    throw new ApiFailure("INVALID_INPUT", 400, "查询参数必须是正整数。");
  const numeric = Number(value);
  if (!Number.isSafeInteger(numeric)) throw new ApiFailure("INVALID_INPUT", 400, "查询参数无效。");
  return numeric;
}

function assertStrictUuid(value: string, code: string, message: string): string {
  if (!LOWER_UUID_RE.test(value)) throw new ApiFailure(code, 400, message);
  return value;
}

function binaryResponse(
  body: Uint8Array | ReadableStream<Uint8Array>,
  headers: Record<string, string>,
): Response {
  return new Response(body as any, { status: 200, headers });
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/**
 * 含事务外慢准备步骤（Magpie 模型调用、Docker/CAS 文件预检）的幂等写入：
 * 1) 先用同一 http_request 哈希规则查重放，命中直接返回，不重复调用模型或写文件；
 * 2) 在无事务状态下执行 prepare；
 * 3) 在短事务内拿 advisory lock、二次查重放、提交 commit 并落幂等回执。
 */
async function mutateWithPrepare<T, P>(
  c: ApiContext,
  database: Database,
  schema: z.ZodType<T>,
  prepare: (input: T) => Promise<P>,
  commit: (client: pg.PoolClient, input: T, prepared: P) => Promise<Receipt>,
): Promise<Response> {
  const key = c.req.header("Idempotency-Key");
  if (!key || !/^[-A-Za-z0-9_.:]{1,200}$/.test(key))
    throw new ApiFailure("IDEMPOTENCY_KEY_REQUIRED", 400, "写入请求需要有效的 Idempotency-Key。");
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new ApiFailure("INVALID_INPUT", 400, "请求不是有效的JSON。");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success)
    throw new ApiFailure("INVALID_INPUT", 400, "请求字段不符合要求，请检查输入。");
  const keyHash = sha256(key);
  const requestHash = sha256(`${c.req.method}\n${c.req.path}\n${canonical(parsed.data)}`);
  const accountId = c.get("accountId");

  const replay = await database.withAccountSnapshot(accountId, async (client) => {
    const old = await client.query<{ request_hash: string; status: 200 | 201 | 202; response: JsonValue }>(
      "select request_hash,status,response from http_request where account_id=$1 and key_hash=$2",
      [accountId, keyHash],
    );
    if (!old.rowCount) return null;
    if (old.rows[0]!.request_hash !== requestHash)
      throw new ApiFailure("IDEMPOTENCY_CONFLICT", 409, "同一幂等键对应的请求内容不同。");
    return { status: old.rows[0]!.status, body: old.rows[0]!.response };
  });
  if (replay) {
    return new Response(JSON.stringify(replay.body), {
      status: replay.status,
      headers: { "Content-Type": "application/json; charset=UTF-8" },
    });
  }

  const prepared = await prepare(parsed.data);
  const receipt = await database.withAccount(accountId, async (client) => {
    await client.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      `${accountId}:${keyHash}`,
    ]);
    const old = await client.query<{ request_hash: string; status: 200 | 201 | 202; response: JsonValue }>(
      "select request_hash,status,response from http_request where account_id=$1 and key_hash=$2",
      [accountId, keyHash],
    );
    if (old.rowCount) {
      if (old.rows[0]!.request_hash !== requestHash)
        throw new ApiFailure("IDEMPOTENCY_CONFLICT", 409, "同一幂等键对应的请求内容不同。");
      return { status: old.rows[0]!.status, body: old.rows[0]!.response };
    }
    const result = await commit(client, parsed.data, prepared);
    await client.query(
      "insert into http_request(account_id,key_hash,request_hash,status,response) values($1,$2,$3,$4,$5::jsonb)",
      [accountId, keyHash, requestHash, result.status, JSON.stringify(result.body)],
    );
    return result;
  });
  return new Response(JSON.stringify(receipt.body), {
    status: receipt.status,
    headers: { "Content-Type": "application/json; charset=UTF-8" },
  });
}

export function registerResearchCaseApi(
  app: Hono<ApiEnv>,
  deps: ResearchCaseApiDependencies,
): void {
  const { db } = deps;
  const interviewDeps = {
    db,
    ...(deps.swarm ? { swarm: deps.swarm } : {}),
    ...(deps.magpieChatJson ? { magpieChatJson: deps.magpieChatJson } : {}),
    ...(deps.wakeDriver ? { wakeDriver: deps.wakeDriver } : {}),
  };
  const autoLabDeps: AutoLabDeps = {
    db,
    ...(deps.kernelHome ? { kernelHome: deps.kernelHome } : {}),
    ...(deps.magpieChatJson ? { magpieChatJson: deps.magpieChatJson } : {}),
    ...(deps.labExecRunner ? { labExecRunner: deps.labExecRunner } : {}),
    ...(deps.dockerHost ? { dockerHost: deps.dockerHost } : {}),
    ...(deps.wakeAutoLabWorker
      ? { wakeAutoLabWorker: deps.wakeAutoLabWorker }
      : {}),
    ...(deps.wakeMasterWorker ? { wakeMasterWorker: deps.wakeMasterWorker } : {}),
  };
  const wakeMaster = () => {
    void Promise.resolve(deps.wakeMasterWorker?.()).catch(() => undefined);
  };
  const wakeLab = () => {
    void Promise.resolve(deps.wakeAutoLabWorker?.()).catch(() => undefined);
  };

  // ── 案卷目录 / 详情 ──────────────────────────────────────────────

  app.get("/v1/research/cases", async (c) => {
    const account = c.get("accountId");
    const cursor = singleQuery(c, "cursor");
    const limit = singleQuery(c, "limit");
    return c.json(
      await listResearchCases(db, account, {
        ...(cursor ? { cursor } : {}),
        ...(limit !== undefined ? { limit } : {}),
      }),
    );
  });

  app.get("/v1/research/cases/:dossierId", async (c) => {
    const account = c.get("accountId");
    const dossierId = c.req.param("dossierId");
    return c.json(await getResearchCaseDetail(db, account, dossierId));
  });

  // ── Skill CRUD ───────────────────────────────────────────────────

  app.get("/v1/research/skills", async (c) => {
    const account = c.get("accountId");
    return c.json(await listSkills(db, account));
  });

  app.get("/v1/research/skills/:slug", async (c) => {
    const account = c.get("accountId");
    const slug = decodeParam(c.req.param("slug"));
    return c.json(await getSkill(db, account, slug));
  });

  app.post("/v1/research/skills", async (c) => {
    const account = c.get("accountId");
    return mutate(c, db, CreateSkillInput, async (client, input) => ({
      status: 201 as const,
      body: (await createSkill(client, account, input)) as unknown as import("@reinlab/contracts").JsonValue,
    }));
  });

  app.put("/v1/research/skills/:slug", async (c) => {
    const account = c.get("accountId");
    const slug = decodeParam(c.req.param("slug"));
    return mutate(c, db, UpdateSkillInput, async (client, input) => ({
      status: 200 as const,
      body: (await updateSkill(client, account, slug, input)) as unknown as import("@reinlab/contracts").JsonValue,
    }));
  });

  app.delete("/v1/research/skills/:slug", async (c) => {
    const account = c.get("accountId");
    const slug = decodeParam(c.req.param("slug"));
    return mutate(c, db, DeleteSkillInput, async (client, input) => ({
      status: 200 as const,
      body: (await deleteSkill(client, account, slug, input)) as unknown as import("@reinlab/contracts").JsonValue,
    }));
  });

  // ── 访谈 / 蓝图确认开跑 / 补洞 ─────────────────────────────────────

  app.post("/v1/research/cases/:dossierId/interview", async (c) => {
    const account = c.get("accountId");
    const dossierId = c.req.param("dossierId");
    // 先查重放，再在事务外跑 runInterviewTurn（内含 Magpie 与自身 CAS 短事务），避免在 DB 事务中持锁等待 30s 模型响应。
    return mutateWithPrepare(
      c,
      db,
      InterviewTurnInput,
      async (input) => runInterviewTurn(interviewDeps as never, account, dossierId, input),
      async (_client, _input, interview) => ({
        status: 200 as const,
        body: interview as unknown as JsonValue,
      }),
    );
  });

  app.post(
    "/v1/research/cases/:dossierId/launch-from-blueprint",
    async (c) => {
      const account = c.get("accountId");
      const dossierId = c.req.param("dossierId");
      if (!deps.swarm)
        throw new ApiFailure("LOCAL_MODEL_UNAVAILABLE", 503, "群研服务未接线，无法启动。");
      return mutate(c, db, LaunchInput, async (_client, input) => ({
        status: 201 as const,
        body: (await launchCaseFromBlueprint(
          interviewDeps as never,
          account,
          dossierId,
          input,
        )) as unknown as import("@reinlab/contracts").JsonValue,
      }));
    },
  );

  app.post("/v1/research/cases/:dossierId/supplement", async (c) => {
    const account = c.get("accountId");
    const dossierId = c.req.param("dossierId");
    if (!deps.swarm)
      throw new ApiFailure("LOCAL_MODEL_UNAVAILABLE", 503, "群研服务未接线，无法补查。");
    return mutate(c, db, SupplementInput, async (_client, input) => ({
      status: 201 as const,
      body: (await launchGapSupplement(
        interviewDeps as never,
        account,
        dossierId,
        input,
      )) as unknown as import("@reinlab/contracts").JsonValue,
    }));
  });

  // ── 定稿版本链 / 编译 / 回退 / 导出 ────────────────────────────────

  app.get("/v1/research/cases/:dossierId/masters", async (c) => {
    const account = c.get("accountId");
    const dossierId = c.req.param("dossierId");
    const cursor = singleQuery(c, "cursor");
    const limit = singleQuery(c, "limit");
    return c.json(
      await listMasterVersions(db, account, dossierId, {
        ...(cursor ? { cursor } : {}),
        ...(limit !== undefined ? { limit } : {}),
      }),
    );
  });

  app.get(
    "/v1/research/cases/:dossierId/masters/:version/export",
    async (c) => {
      const account = c.get("accountId");
      const dossierId = c.req.param("dossierId");
      const version = parsePositiveVersion(c.req.param("version"), true);
      const format = singleQuery(c, "format");
      if (!format)
        throw new ApiFailure("INVALID_INPUT", 400, "format 必填：md、docx 或 bundle。");
      const file = await exportMaster(db, account, dossierId, version, format);
      return binaryResponse(file.body, {
        "Content-Type": file.contentType,
        "Content-Disposition": file.contentDisposition,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
        "Content-Length": String(file.body.byteLength),
      });
    },
  );

  app.get("/v1/research/cases/:dossierId/masters/:version", async (c) => {
    const account = c.get("accountId");
    const dossierId = c.req.param("dossierId");
    const version = parsePositiveVersion(c.req.param("version"), true);
    return c.json(await getMasterReading(db, account, dossierId, version));
  });

  app.post("/v1/research/cases/:dossierId/compile", async (c) => {
    const account = c.get("accountId");
    const dossierId = c.req.param("dossierId");
    const response = await mutate(c, db, EmptyInput, async (client) => {
      const resolved = await resolveCanonicalCase(client, account, dossierId);
      if (resolved.deletion === "deleted" || resolved.deletion === "stopping")
        throw new ApiFailure("CASE_DELETED", 410, "案卷已删除。");
      const hasSources = await caseHasCompilableSources(
        client,
        account,
        resolved.memberDossierIds,
      );
      if (!hasSources)
        throw new ApiFailure("NO_SOURCES", 409, "还没有可编译的已发布来源。");
      const dirty = await markCaseDirty(
        client,
        account,
        resolved.rootDossierId,
        "manual",
      );
      return {
        status: 202 as const,
        body: { compileSeq: dirty.compileSeq } as unknown as import("@reinlab/contracts").JsonValue,
      };
    });
    wakeMaster();
    return response;
  });

  app.post(
    "/v1/research/cases/:dossierId/masters/:version/restore",
    async (c) => {
      const account = c.get("accountId");
      const dossierId = c.req.param("dossierId");
      const version = parsePositiveVersion(c.req.param("version"));
      return mutate(c, db, RestoreInput, async (_client, input) => ({
        status: 201 as const,
        body: (await restoreMasterVersion(
          db,
          account,
          dossierId,
          version,
          input,
        )) as unknown as import("@reinlab/contracts").JsonValue,
      }));
    },
  );

  // ── 资料库 / 废料字节流 ───────────────────────────────────────────

  app.get("/v1/research/cases/:dossierId/vault", async (c) => {
    const account = c.get("accountId");
    const dossierId = c.req.param("dossierId");
    const version = queryNumber(singleQuery(c, "version"));
    const limit = queryNumber(singleQuery(c, "limit"));
    const query: Research.VaultQuery = {
      ...(version !== undefined ? { version } : {}),
      ...(singleQuery(c, "kind") ? { kind: singleQuery(c, "kind") as Research.Entry["kind"] } : {}),
      ...(singleQuery(c, "runId") ? { runId: singleQuery(c, "runId") } : {}),
      ...(singleQuery(c, "key") ? { key: singleQuery(c, "key") } : {}),
      ...(singleQuery(c, "cursor") ? { cursor: singleQuery(c, "cursor") } : {}),
      ...(limit !== undefined ? { limit } : {}),
    };
    return c.json(await queryCaseVault(db, account, dossierId, query));
  });

  app.get(
    "/v1/research/cases/:dossierId/vault/junk/:runId/:junkId",
    async (c) => {
      const account = c.get("accountId").toLowerCase();
      const dossierId = c.req.param("dossierId");
      const runId = c.req.param("runId");
      const junkId = c.req.param("junkId");
      assertStrictUuid(runId, "INVALID_INPUT", "运行标识必须是小写 UUID。");
      if (!LOWER_SHA256_RE.test(junkId))
        throw new ApiFailure("INVALID_INPUT", 400, "废料编号必须是 64 位小写十六进制。");
      const resolved = await resolveCanonicalCase(db, account, dossierId);
      if (resolved.deletion === "deleted" || resolved.deletion === "stopping")
        throw new ApiFailure("CASE_DELETED", 410, "案卷已删除。");
      const runRow = await db.withAccountSnapshot(account, async (client) => {
        const row = (
          await client.query(
            `select dossier_id from swarm_run where account_id=$1 and run_id=$2`,
            [account, runId],
          )
        ).rows[0] as { dossier_id?: string } | undefined;
        return row ?? null;
      });
      if (
        !runRow?.dossier_id ||
        !resolved.memberDossierIds.includes(String(runRow.dossier_id))
      )
        throw new ApiFailure("RESOURCE_NOT_FOUND", 404, "找不到对应的运行。");
      const junk = await openJunk(
        account,
        String(runRow.dossier_id),
        runId,
        junkId,
      );
      const asciiName = `junk-${junkId.slice(0, 12)}`;
      return binaryResponse(junk.body, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(junk.bytes),
        "Content-Disposition": `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(junk.name)}`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
        "X-ReinLab-SHA256": junk.sha256,
      });
    },
  );

  // ── 自研实验 ─────────────────────────────────────────────────────

  app.get("/v1/research/cases/:dossierId/lab-runs", async (c) => {
    const account = c.get("accountId");
    const dossierId = c.req.param("dossierId");
    const cursor = singleQuery(c, "cursor");
    const limit = singleQuery(c, "limit");
    return c.json(
      await listAutoLabRuns(db, account, dossierId, {
        ...(cursor ? { cursor } : {}),
        ...(limit !== undefined ? { limit } : {}),
      }),
    );
  });

  app.post("/v1/research/cases/:dossierId/lab-runs", async (c) => {
    const account = c.get("accountId");
    const dossierId = c.req.param("dossierId");
    const response = await mutateWithPrepare(
      c,
      db,
      LabInputSchema,
      async (input) => prepareAutoLabRunInput(autoLabDeps, account, dossierId, input),
      async (client, _input, prepared) => {
        const lab = await insertPreparedAutoLabRun(client, account, dossierId, prepared);
        return {
          status: 202 as const,
          body: lab as unknown as JsonValue,
        };
      },
    );
    wakeLab();
    return response;
  });

  app.get(
    "/v1/research/cases/:dossierId/lab-runs/:labRunId",
    async (c) => {
      const account = c.get("accountId");
      const dossierId = c.req.param("dossierId");
      const labRunId = c.req.param("labRunId");
      return c.json(await getAutoLabRun(db, account, dossierId, labRunId));
    },
  );

  app.get(
    "/v1/research/cases/:dossierId/lab-runs/:labRunId/iterations",
    async (c) => {
      const account = c.get("accountId");
      const dossierId = c.req.param("dossierId");
      const labRunId = c.req.param("labRunId");
      return c.json(
        await listAutoLabIterations(
          db,
          account,
          dossierId,
          labRunId,
          singleQuery(c, "after") ?? -1,
        ),
      );
    },
  );

  app.post(
    "/v1/research/cases/:dossierId/lab-runs/:labRunId/cancel",
    async (c) => {
      const account = c.get("accountId");
      const dossierId = c.req.param("dossierId");
      const labRunId = c.req.param("labRunId");
      const response = await mutate(c, db, EmptyInput, async () => ({
        status: 202 as const,
        body: (await cancelAutoLabRun(
          autoLabDeps,
          account,
          dossierId,
          labRunId,
        )) as unknown as import("@reinlab/contracts").JsonValue,
      }));
      wakeLab();
      return response;
    },
  );

  app.post(
    "/v1/research/cases/:dossierId/lab-runs/:labRunId/fuse",
    async (c) => {
      const account = c.get("accountId");
      const dossierId = c.req.param("dossierId");
      const labRunId = c.req.param("labRunId");
      const response = await mutate(c, db, EmptyInput, async () => ({
        status: 202 as const,
        body: (await requestLabFuse(
          autoLabDeps,
          account,
          dossierId,
          labRunId,
        )) as unknown as import("@reinlab/contracts").JsonValue,
      }));
      wakeMaster();
      return response;
    },
  );
}

