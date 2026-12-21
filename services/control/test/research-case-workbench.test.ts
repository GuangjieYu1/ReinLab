/**
 * 研究案卷工作台后端端到端回归（55a §1–§6）：
 * 1) 跨台委托聚合：同上游并发 409 CASE_BUSY、首单终结后同根新 run、别名一跳与 upstream 实时 join。
 * 2) /Skill CRUD + 访谈生成带 sampleId 蓝图 + launch-from-blueprint 开跑。
 * 3) 定稿自动/手动编译、补洞 v2 + changeSummary、master-diff 红删绿增、restore v3、md/docx/zip 导出。
 * 4) 证据库聚合 + 精确 reverseCitations + junk 列表/路径穿越拦截 + 真文件流 SHA256。
 * 5) 自研实验室：真 Docker（可用时）或本地子进程跑 MAE 基线 3 → 改进 0 → completed → 自动融合进定稿。
 */
import { it, expect } from "vitest";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { mkdtempSync, existsSync } from "node:fs";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { inflateRawSync } from "node:zlib";
import type { Research, SwarmContract } from "@reinlab/contracts";
import { kernelFixture } from "./kernel-fixture";
import { createApp } from "../src/api/app";
import { SwarmService } from "../src/swarm/service";
import {
  createMasterCompileWorker,
  notifySourcePublished,
} from "../src/research/master-compiler";
import { createAutoLabWorker } from "../src/research/auto-lab";
import { diffMaster } from "../src/research/master-diff";
import {
  probeLabSandbox,
  type LabExecRunner,
} from "../src/kernel/lab-exec";
import { canonicalJson, sha256Hex, sourceKeyOf } from "../src/research/common";
import { readLabSnapshot } from "../src/research/auto-lab";

type Fixture = Awaited<ReturnType<typeof kernelFixture>>;

function fakeKernel() {
  const submits: Array<{ account: string; runId: string; options: any }> = [];
  return {
    submits,
    submit: async (account: string, runId: string, options: any = {}) => {
      submits.push({ account, runId, options });
      return { runId, sessionId: "ds-fake-lead", resume: false };
    },
    isLive: () => false,
    queuePrompt: async () => ({ ok: true as const, id: "m1", mode: "steer" as const }),
    cancel: async () => ({ ok: true as const }),
  };
}

type AppTools = {
  app: Awaited<ReturnType<typeof createApp>>;
  cookie: string;
  request: (
    path: string,
    options?: {
      method?: string;
      body?: unknown;
      key?: string;
      headers?: Record<string, string>;
    },
  ) => Promise<Response>;
  kernel: ReturnType<typeof fakeKernel>;
  swarm: SwarmService;
};

async function makeApp(
  f: Fixture,
  kernelHome: string,
  researchOptions: Record<string, unknown> = {},
): Promise<AppTools> {
  const kernel = fakeKernel();
  const swarm = new SwarmService({
    db: f.db,
    kernel: kernel as never,
    model: "deepseek-v4-flash",
  });
  const app = await createApp({
    pool: f.pool,
    auth: {
      issuer: "https://research.fixture/auth/v1",
      secret: randomBytes(48),
    },
    kernel: kernel as never,
    swarm,
    kernelHome,
    research: { kernelHome, ...researchOptions } as never,
  });
  const cookie = await f.sessionCookie();
  const request: AppTools["request"] = async (path, options = {}) => {
    const method = options.method ?? (options.body === undefined ? "GET" : "POST");
    const mutation = method !== "GET" && method !== "HEAD";
    const key =
      options.key ??
      (mutation && options.body !== undefined ? randomUUID() : undefined);
    return app.request(path, {
      method,
      headers: {
        Cookie: cookie,
        ...(options.body !== undefined
          ? { "content-type": "application/json" }
          : {}),
        ...(mutation
          ? { Origin: "http://localhost", "X-ReinLab-CSRF": "1" }
          : {}),
        ...(key ? { "Idempotency-Key": key } : {}),
        ...(options.headers ?? {}),
      },
      ...(options.body !== undefined
        ? {
            body:
              typeof options.body === "string"
                ? options.body
                : JSON.stringify(options.body),
          }
        : {}),
    });
  };
  return { app, cookie, request, kernel, swarm };
}

async function jsonOf<T = any>(res: Response): Promise<T> {
  const text = await res.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`non-json response ${res.status}: ${text.slice(0, 400)}`);
  }
}

async function createResearchDossier(
  tools: AppTools,
  title: string,
): Promise<string> {
  const res = await tools.request("/v1/dossiers", {
    method: "POST",
    body: {
      bench: "research",
      kind: "topic",
      title,
      intent: `研究目标：${title}`,
      via: "page",
    },
  });
  expect(res.status).toBe(201);
  const body = await jsonOf(res);
  return String(body.id);
}

function makeV2Contract(overrides: Record<string, unknown> = {}): SwarmContract {
  return {
    version: 2,
    question: "核查样本中各项结论的证据链与适用范围",
    mode: "discovery",
    coverageDimensions: [
      { id: "d1", label: "一手依据", minVerified: 1 },
    ],
    assetRequirements: [],
    budget: { rounds: 4, minutes: 30, maxConcurrent: 3, maxCny: 0.01 },
    deliverySchema: {
      type: "object",
      properties: { summary: { type: "string" } },
      required: ["summary"],
      additionalProperties: false,
    },
    ...overrides,
  } as SwarmContract;
}

type SeedClaim = {
  id?: string;
  text: string;
  status?: "verified" | "disputed" | "candidate";
  evidence?: {
    sourceTitle?: string;
    ref?: string;
    quote?: string;
  };
  pack?: boolean;
};

async function seedPublishedRun(
  f: Fixture,
  kernelHome: string,
  options: {
    dossierId: string;
    runId?: string;
    question?: string;
    narrative?: string;
    contract?: SwarmContract;
    existingRun?: boolean;
    claims?: SeedClaim[];
    bindings?: Array<Record<string, unknown>>;
    junk?: { name: string; content: string } | null;
    masterNotified?: boolean;
    version?: number;
  },
) {
  const account = f.account;
  const runId = options.runId ?? randomUUID();
  const version = options.version ?? 1;
  const question = options.question ?? "研究问题";
  const narrative = options.narrative ?? "基于已核实来源的结论正文。";
  const claimSpecs = options.claims ?? [
    { text: "已核实结论：样本指标在范围内保持稳定。" },
  ];
  let contract = options.contract;
  if (options.existingRun) {
    const row = (
      await f.admin.query(
        "select contract from swarm_run where account_id=$1 and run_id=$2",
        [account, runId],
      )
    ).rows[0] as { contract?: SwarmContract } | undefined;
    contract = contract ?? (row?.contract as SwarmContract | undefined);
    await f.admin.query(
      `update swarm_run
          set state='done', end_reason='answered', ended_at=now(), narrative=$3
        where account_id=$1 and run_id=$2`,
      [account, runId, narrative],
    );
  } else {
    contract = contract ?? makeV2Contract({ question });
    await f.admin.query(
      `insert into run(id,account_id,dossier_id,role_id,mode,request_id,state,budget_cny,input)
       values($1::uuid,$2::uuid,$3::uuid,'bench-swarm','swarm',$4,'completed',0.01,'{}'::jsonb)`,
      [runId, account, options.dossierId, randomUUID()],
    );
    await f.admin.query(
      `insert into swarm_run(
         account_id,run_id,dossier_id,question,state,phase,round,plan_version,
         limit_rounds,limit_minutes,driver_version,contract,contract_revision,
         started_at,ended_at,narrative
       ) values($1,$2,$3,$4,'done','independent',1,1,4,30,2,$5::jsonb,1,
                now() - interval '2 minutes', now(), $6)`,
      [
        account,
        runId,
        options.dossierId,
        question,
        JSON.stringify(contract),
        narrative,
      ],
    );
  }
  const claims: Array<{ id: string; version: number; text: string; status: string }> = [];
  const evidenceIds: string[] = [];
  const packItems: Array<Record<string, unknown>> = [];
  const reviewIds: string[] = [];
  const verifiedIds: string[] = [];
  const disputedIds: string[] = [];
  for (const spec of claimSpecs) {
    const claimId = spec.id ?? randomUUID();
    const status = spec.status ?? "verified";
    if (status === "verified") verifiedIds.push(claimId);
    if (status === "disputed") disputedIds.push(claimId);
    await f.admin.query(
      `insert into swarm_claim(
         account_id,run_id,id,submission_id,version,text,conditions,basis,status,
         author,task_id,route_id,round,visibility,verified_version,verified_by,verified_at
       ) values($1,$2,$3,'sub-seed',1,$4,'[]'::jsonb,'checked_fact',$5,
                'lead','task-1','r1',1,'all',$6,$7,$8)`,
      [
        account,
        runId,
        claimId,
        spec.text,
        status,
        status === "verified" ? 1 : null,
        status === "verified" ? "verifier" : null,
        status === "verified" ? new Date() : null,
      ],
    );
    claims.push({ id: claimId, version: 1, text: spec.text, status });
    const evidenceSpec = spec.evidence ?? {
      sourceTitle: "原始资料",
      ref: "https://example.com/source",
      quote: spec.text.slice(0, 60),
    };
    const evidenceId = randomUUID();
    evidenceIds.push(evidenceId);
    await f.admin.query(
      `insert into swarm_evidence(
         account_id,run_id,id,submission_id,source,locator,access,how,dedupe_key
       ) values($1,$2,$3,'sub-seed',$4::jsonb,$5::jsonb,'full_text','检索',$6)`,
      [
        account,
        runId,
        evidenceId,
        JSON.stringify({
          kind: "web",
          title: evidenceSpec.sourceTitle ?? "原始资料",
          ref: evidenceSpec.ref ?? "https://example.com/source",
          version: "v1",
        }),
        JSON.stringify({
          section: "第 1 节",
          quote: evidenceSpec.quote ?? spec.text.slice(0, 60),
        }),
        `dedupe-${evidenceId}`,
      ],
    );
    await f.admin.query(
      `insert into swarm_claim_evidence(
         account_id,run_id,claim_id,claim_version,evidence_id
       ) values($1,$2,$3,1,$4)`,
      [account, runId, claimId, evidenceId],
    );
    if (status === "verified") {
      const reviewId = randomUUID();
      reviewIds.push(reviewId);
      await f.admin.query(
        `insert into swarm_review(
           account_id,run_id,id,claim_id,claim_version,kind,by_member,reason,
           evidence_ids,verdict,round,task_id
         ) values($1,$2,$3,$4,1,'verify','verifier',$5,$6::jsonb,'verified',1,'task-1')`,
        [
          account,
          runId,
          reviewId,
          claimId,
          "原文摘句与结论一致。",
          JSON.stringify([evidenceId]),
        ],
      );
    }
    if (spec.pack) {
      const packSha = sha256Hex(`pack-${evidenceId}`);
      const itemId = `item-${evidenceId.slice(0, 12)}`;
      packItems.push({
        itemId,
        kind: "readable_webpage",
        tag: "source",
        evidenceId,
        docId: null,
        probeId: null,
        targetId: null,
        requirementId: null,
        sourceUrl: evidenceSpec.ref ?? "https://example.com/source",
        finalUrl: evidenceSpec.ref ?? "https://example.com/source",
        landingUrl: null,
        sha256: packSha,
        mime: "text/plain",
        bytes: 32,
        fetchedAt: new Date().toISOString(),
        measurements: {},
        downloadUrl: `/v1/swarm/runs/${runId}/evidence-packs/${version}/items/${itemId}`,
      });
    }
  }
  const junkEntries: Array<Record<string, unknown>> = [];
  let junkInfo: { junkId?: string; sha256: string; content: string; originalKey: string } | null = null;
  if (options.junk) {
    const junkBytes = Buffer.from(options.junk.content, "utf8");
    const sha = createHash("sha256").update(junkBytes).digest("hex");
    const junkBase = `junk/RSCH-${options.dossierId}/${runId}`;
    const originalKey = `raw/${options.junk.name}`;
    const archiveKey = `${junkBase}/blobs/${sha}`;
    const archiveRoot = join(kernelHome, "swarm-data", account);
    const manifestPath = join(
      archiveRoot,
      "junk",
      `RSCH-${options.dossierId}`,
      runId,
      "manifest.json",
    );
    const blobPath = join(archiveRoot, "junk", `RSCH-${options.dossierId}`, runId, "blobs", sha);
    await mkdir(dirname(manifestPath), { recursive: true, mode: 0o700 });
    await mkdir(dirname(blobPath), { recursive: true, mode: 0o700 });
    await writeFile(blobPath, junkBytes, { mode: 0o600 });
    await writeFile(
      manifestPath,
      JSON.stringify({
        entries: [
          {
            runId,
            archiveKey,
            originalKey,
            sha256: sha,
            bytes: junkBytes.length,
          },
        ],
      }),
      { mode: 0o600 },
    );
    junkEntries.push({
      runId,
      archivedAt: new Date().toISOString(),
      sourceRoot: "active",
      originalKey,
      archiveKey,
      sha256: sha,
      bytes: junkBytes.length,
      reason: "unreferenced",
    });
    junkInfo = {
      sha256: sha,
      content: options.junk.content,
      originalKey,
    };
  }
  const report = {
    version,
    narrative,
    answer: narrative,
    verified: verifiedIds,
    disputed: disputedIds,
    unverified: [],
    limits: ["该结论仅适用于当前样本。"],
    citations: [],
    gaps: [],
  };
  const contractResult = {
    runId,
    version,
    reportRef: `/v1/swarm/runs/${runId}/report?version=${version}`,
    evidencePackRef: `/v1/swarm/runs/${runId}/evidence-packs/${version}`,
    data: { summary: narrative.slice(0, 120) },
    gaps: [],
    schemaErrors: [],
    bindings: options.bindings ?? [],
  };
  const frozen = {
    gapMatrix: {
      round: 1,
      seq: 1,
      cells: [],
      targetsExamined: 0,
      targetsMet: 0,
      targetsTotal: 0,
      primarySources: 0,
      classifiedSources: 0,
      unknownSources: 0,
      newEvidence: 0,
      failedProbes: {},
    },
    lanes: [],
    manifest: {
      schemaVersion: 1,
      runId,
      dossierId: options.dossierId,
      version,
      freezeSeq: 1,
      createdAt: new Date().toISOString(),
      reportRef: `/v1/swarm/runs/${runId}/report?version=${version}`,
      items: packItems,
    },
    claims: claims.map((claim) => ({ id: claim.id, version: claim.version })),
    reviewIds,
    objects: [],
    junk: junkEntries,
  };
  const contentHash = sha256Hex(
    canonicalJson({ runId, version, narrative, claims, evidenceIds }),
  );
  await f.admin.query(
    `insert into swarm_delivery(
       account_id,run_id,version,freeze_seq,report,contract_result,content_hash,
       frozen,pack_key,junk_key,archive_state,published_at,master_notified
     ) values($1,$2,$3,1,$4::jsonb,$5::jsonb,$6,$7::jsonb,$8,$9,'published',now(),$10)`,
    [
      account,
      runId,
      version,
      JSON.stringify(report),
      JSON.stringify(contractResult),
      contentHash,
      JSON.stringify(frozen),
      `research/RSCH-${options.dossierId}/${runId}/v${version}`,
      `junk/RSCH-${options.dossierId}/${runId}`,
      options.masterNotified === false ? false : true,
    ],
  );
  return {
    runId,
    claims,
    evidenceIds,
    packItems,
    reviewIds,
    junk: junkInfo,
    contract: contract!,
    version,
  };
}

// ── 1. 跨台委托聚合 ────────────────────────────────────────────────

it("跨台委托聚合：同上游并发 409 CASE_BUSY、首单终结后同根新 run、别名与 upstream 实时 join", async () => {
  const f = await kernelFixture();
  const kernelHome = mkdtempSync(join(tmpdir(), "research-case-del-"));
  try {
    const tools = await makeApp(f, kernelHome);
    const source = randomUUID();
    await f.admin.query(
      `insert into dossier(id,account_id,bench,title,workspace_path,bench_version)
       values($1::uuid,$2::uuid,'exploration','上游探索项目','/data/dossiers/'||$1::text,'2.0.0')`,
      [source, f.account],
    );
    const contract = makeV2Contract({
      question: "上游探索台发出的研究委托问题",
      budget: { rounds: 4, minutes: 30, maxConcurrent: 3, maxCny: 0.01 },
    });
    const postDelegation = async (key: string) => {
      const res = await tools.request("/v1/delegations", {
        method: "POST",
        key,
        body: {
          fromBench: "exploration",
          fromDossierId: source,
          question: contract.question,
          contract,
        },
      });
      return { status: res.status, body: await jsonOf(res) };
    };

    const first = await postDelegation("del-agg-1");
    expect(first.status).toBe(201);
    const rootDossierId = String(first.body.researchDossierId);
    const firstRunId = String(first.body.runId);
    expect(rootDossierId).toBeTruthy();
    expect(firstRunId).toBeTruthy();

    // 同一上游并发第二单：409 CASE_BUSY + activeRunId，且不落库新委托。
    const busy = await postDelegation("del-agg-2");
    expect(busy.status).toBe(409);
    expect(busy.body.code).toBe("CASE_BUSY");
    expect(busy.body.activeRunId).toBe(firstRunId);
    const delegationCount = Number(
      (
        await f.admin.query(
          "select count(*)::int n from delegation where account_id=$1 and from_dossier=$2::uuid",
          [f.account, source],
        )
      ).rows[0].n,
    );
    expect(delegationCount).toBe(1);

    // 原键重放：返回原委托与原 run，不新开。
    const replay = await postDelegation("del-agg-1");
    expect(replay.status).toBe(201);
    expect(replay.body.id).toBe(first.body.id);
    expect(replay.body.runId).toBe(firstRunId);

    // 终结首单后同键重试第二单：落同一根案卷、新 runId。
    await f.admin.query(
      "update swarm_run set state='done', end_reason='answered', ended_at=now() where account_id=$1 and run_id=$2",
      [f.account, firstRunId],
    );
    const second = await postDelegation("del-agg-2");
    expect(second.status).toBe(201);
    expect(second.body.researchDossierId).toBe(rootDossierId);
    expect(second.body.runId).not.toBe(firstRunId);
    const aggRow = (
      await f.admin.query(
        "select case_kind, upstream_dossier_id, upstream_bench, upstream_title, canonical_id from research_case where account_id=$1 and dossier_id=$2",
        [f.account, rootDossierId],
      )
    ).rows[0] as Record<string, unknown>;
    expect(aggRow.case_kind).toBe("delegation_aggregate");
    expect(String(aggRow.upstream_dossier_id)).toBe(source);
    expect(aggRow.upstream_bench).toBe("exploration");
    expect(aggRow.canonical_id).toBeNull();
    const runCount = Number(
      (
        await f.admin.query(
          "select count(*)::int n from swarm_run where account_id=$1 and dossier_id=$2",
          [f.account, rootDossierId],
        )
      ).rows[0].n,
    );
    expect(runCount).toBe(2);

    // 创建旧链接别名档案并指向根：目录只列根；别名访问一跳解析到根。
    const aliasId = randomUUID();
    await f.admin.query(
      `insert into dossier(id,account_id,bench,title,workspace_path,bench_version)
       values($1::uuid,$2::uuid,'research','别名档案','/data/dossiers/'||$1::text,'2.0.0')`,
      [aliasId, f.account],
    );
    await f.admin.query(
      "update research_case set canonical_id=$3::uuid where account_id=$1 and dossier_id=$2::uuid",
      [f.account, aliasId, rootDossierId],
    );
    // 上游标题实时 join：改名后目录与详情都读到新标题。
    await f.admin.query(
      "update dossier set title='上游探索项目（已更新）' where account_id=$1 and id=$2::uuid",
      [f.account, source],
    );
    const listRes = await tools.request("/v1/research/cases?limit=50");
    expect(listRes.status).toBe(200);
    const list = await jsonOf(listRes);
    const rootRow = list.items.find(
      (entry: Research.Row) => entry.dossier.id === rootDossierId,
    );
    expect(rootRow).toBeTruthy();
    expect(rootRow.caseKind).toBe("delegation_aggregate");
    expect(rootRow.upstream).toMatchObject({
      bench: "exploration",
      dossierId: source,
      title: "上游探索项目（已更新）",
      available: true,
    });
    expect(
      list.items.some((entry: Research.Row) => entry.dossier.id === aliasId),
    ).toBe(false);
    const aliasDetailRes = await tools.request(`/v1/research/cases/${aliasId}`);
    expect(aliasDetailRes.status).toBe(200);
    const aliasDetail = await jsonOf(aliasDetailRes) as Research.Detail;
    expect(aliasDetail.dossier.id).toBe(rootDossierId);
    expect(aliasDetail.caseKind).toBe("delegation_aggregate");
    expect(aliasDetail.upstream?.title).toBe("上游探索项目（已更新）");
    expect(aliasDetail.runs.length).toBe(2);
  } finally {
    await rm(kernelHome, { recursive: true, force: true });
    await f.close();
  }
}, 120_000);

// ── 2. Skill CRUD + 访谈蓝图开跑 ───────────────────────────────────

it("Skill CRUD（内置只读+自建增改软删复活）与访谈样张确认开跑", async () => {
  const f = await kernelFixture();
  const kernelHome = mkdtempSync(join(tmpdir(), "research-case-skill-"));
  try {
    let modelCalls = 0;
    const tools = await makeApp(f, kernelHome, {
      magpieChatJson: async () => {
        modelCalls += 1;
        return {
          json: {
            ready: true,
            goal: "评估多 Agent 协作的收益与开销边界",
            title: "多 Agent 协作评估报告",
            sampleMarkdown: "# 多 Agent 协作评估报告\n\n样张段落。",
            questions: [],
          },
        };
      },
    });
    // 内置先列且只读。
    const listRes = await tools.request("/v1/research/skills");
    expect(listRes.status).toBe(200);
    const listed = await jsonOf(listRes);
    expect(listed.items.slice(0, 5).map((s: Research.Skill) => s.slug)).toEqual([
      "提案",
      "调研报告",
      "开题报告",
      "决策备忘录",
      "事实核查",
    ]);
    expect(listed.items[0]).toMatchObject({ builtin: true, mode: "discovery" });
    const builtinRes = await tools.request(
      `/v1/research/skills/${encodeURIComponent("提案")}`,
    );
    expect(builtinRes.status).toBe(200);
    expect((await jsonOf(builtinRes)).builtin).toBe(true);

    const template = {
      formatLabel: "专题简报",
      sections: ["摘要", "结论", "建议"],
      style: "短句，结论先行",
      lenses: ["样本偏差", "时效"],
      sample: "结论｜依据｜风险",
      mode: "discovery",
    };
    // 内置改名/改/删 403；重名 409。
    const conflict = await tools.request("/v1/research/skills", {
      method: "POST",
      body: { slug: "提案", ...template },
    });
    expect(conflict.status).toBe(409);
    expect((await jsonOf(conflict)).code).toBe("SKILL_EXISTS");
    const builtinPut = await tools.request(
      `/v1/research/skills/${encodeURIComponent("提案")}`,
      { method: "PUT", body: { ...template, revision: 1 } },
    );
    expect(builtinPut.status).toBe(403);
    expect((await jsonOf(builtinPut)).code).toBe("SKILL_READ_ONLY");
    const builtinDelete = await tools.request(
      `/v1/research/skills/${encodeURIComponent("提案")}`,
      { method: "DELETE", body: { revision: 1 } },
    );
    expect(builtinDelete.status).toBe(403);

    // 自建：规范化 slug、增改 CAS、软删、同名复活递增 revision。
    const created = await tools.request("/v1/research/skills", {
      method: "POST",
      body: { slug: "Custom_Report", ...template },
    });
    expect(created.status).toBe(201);
    const skill1 = await jsonOf(created);
    expect(skill1).toMatchObject({
      slug: "custom_report",
      builtin: false,
      revision: 1,
    });
    const dup = await tools.request("/v1/research/skills", {
      method: "POST",
      body: { slug: "custom_report", ...template },
    });
    expect(dup.status).toBe(409);
    expect((await jsonOf(dup)).code).toBe("SKILL_EXISTS");
    const updated = await tools.request("/v1/research/skills/custom_report", {
      method: "PUT",
      body: { ...template, style: "新版行文", revision: 1 },
    });
    expect(updated.status).toBe(200);
    const skill2 = await jsonOf(updated);
    expect(skill2).toMatchObject({ revision: 2, style: "新版行文" });
    const stale = await tools.request("/v1/research/skills/custom_report", {
      method: "PUT",
      body: { ...template, style: "旧版", revision: 1 },
    });
    expect(stale.status).toBe(409);
    expect((await jsonOf(stale)).latest).toBe(2);
    const deleted = await tools.request("/v1/research/skills/custom_report", {
      method: "DELETE",
      body: { revision: 2 },
    });
    expect(deleted.status).toBe(200);
    expect(await jsonOf(deleted)).toEqual({ deleted: true });
    const gone = await tools.request("/v1/research/skills/custom_report");
    expect(gone.status).toBe(404);
    const revived = await tools.request("/v1/research/skills", {
      method: "POST",
      body: { slug: "custom_report", ...template, style: "复活版本" },
    });
    expect(revived.status).toBe(201);
    const skill3 = await jsonOf(revived);
    expect(skill3).toMatchObject({
      slug: "custom_report",
      revision: 3,
      style: "复活版本",
    });
    const invalidSlug = await tools.request("/v1/research/skills", {
      method: "POST",
      body: { slug: "bad/slug", ...template },
    });
    expect(invalidSlug.status).toBe(400);

    // 访谈生成带 sampleId 的 blueprintSample。
    const dossierId = await createResearchDossier(tools, "协作开销研究案卷");
    const turnRes = await tools.request(
      `/v1/research/cases/${dossierId}/interview`,
      {
        method: "POST",
        body: {
          revision: 0,
          message: "调研多 Agent 协作的收益与开销边界",
          skillSlug: "custom_report",
        },
      },
    );
    expect(turnRes.status).toBe(200);
    const interview = await jsonOf(turnRes) as Research.Interview;
    expect(interview.revision).toBe(1);
    expect(interview.messages.length).toBe(2);
    expect(interview.skillSlug).toBe("custom_report");
    const sample = interview.blueprintSample;
    expect(sample).toBeTruthy();
    expect(sample!.sampleId).toBeTruthy();
    expect(sample!.contract.version).toBe(2);
    expect(sample!.routes.length).toBeGreaterThanOrEqual(1);
    expect(sample!.title).toContain("多 Agent");
    expect(modelCalls).toBeGreaterThanOrEqual(1);

    // 旧 revision 失效；错误 sampleId 422。
    const staleTurn = await tools.request(
      `/v1/research/cases/${dossierId}/interview`,
      { method: "POST", body: { revision: 0, message: "再聊一次目标" } },
    );
    expect(staleTurn.status).toBe(409);
    expect((await jsonOf(staleTurn)).code).toBe("STALE_REVISION");

    const badLaunch = await tools.request(
      `/v1/research/cases/${dossierId}/launch-from-blueprint`,
      { method: "POST", body: { revision: 1, sampleId: randomUUID() } },
    );
    expect(badLaunch.status).toBe(422);
    expect((await jsonOf(badLaunch)).code).toBe("INVALID_BLUEPRINT");

    const launchRes = await tools.request(
      `/v1/research/cases/${dossierId}/launch-from-blueprint`,
      {
        method: "POST",
        body: { revision: 1, sampleId: sample!.sampleId },
      },
    );
    expect(launchRes.status).toBe(201);
    const started = await jsonOf(launchRes) as Research.Started;
    expect(started.dossierId).toBe(dossierId);
    expect(started.runId).toBeTruthy();
    expect(started.mode).toBe("discovery");

    const detailRes = await tools.request(`/v1/research/cases/${dossierId}`);
    expect(detailRes.status).toBe(200);
    const detail = await jsonOf(detailRes) as Research.Detail;
    expect(detail.interview.revision).toBe(2);
    expect(detail.interview.blueprintSample).toBeNull();
    expect(detail.deliverableBlueprint?.sampleId).toBe(sample!.sampleId);
    expect(detail.runs.some((run) => run.id === started.runId)).toBe(true);
    expect(detail.runs.find((run) => run.id === started.runId)?.mode).toBe(
      "discovery",
    );
  } finally {
    await rm(kernelHome, { recursive: true, force: true });
    await f.close();
  }
}, 120_000);

// ── 3. 定稿编译 / 补洞 / diff / restore / 导出 / 证据库 / junk ────────

function unzipStored(bytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Map<string, Uint8Array>();
  let offset = 0;
  while (offset + 30 <= bytes.length && view.getUint32(offset, true) === 0x04034b50) {
    const method = view.getUint16(offset + 8, true);
    const compressed = view.getUint32(offset + 18, true);
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    const name = new TextDecoder().decode(
      bytes.subarray(offset + 30, offset + 30 + nameLen),
    );
    const dataStart = offset + 30 + nameLen + extraLen;
    const raw = bytes.subarray(dataStart, dataStart + compressed);
    const data = method === 0 ? raw : new Uint8Array(inflateRawSync(raw));
    out.set(name, data);
    offset = dataStart + compressed;
  }
  return out;
}

function textOf(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("utf8");
}

it("定稿编译、补洞 v2、master-diff、restore v3、三种导出与证据库/junk 安全流", async () => {
  const f = await kernelFixture();
  const kernelHome = mkdtempSync(join(tmpdir(), "research-case-master-"));
  try {
    const tools = await makeApp(f, kernelHome, {
      // Magpie 不可用：确定性兜底照样出 v1。
      magpieChatJson: async () => {
        throw new Error("magpie offline");
      },
    });
    const masterWorker = createMasterCompileWorker({
      db: f.db,
      pollMs: 60_000,
      magpieChatJson: async () => {
        throw new Error("magpie offline");
      },
    });
    const dossierId = await createResearchDossier(tools, "定稿链与证据库案卷");
    const run1 = await seedPublishedRun(f, kernelHome, {
      dossierId,
      question: "第一批已核实材料",
      narrative: "第一批发布正文。",
      masterNotified: true,
      junk: { name: "useless-secret.txt", content: "TOP-SECRET-JUNK-BYTES" },
      claims: [
        {
          text: "已核实结论甲：样本在 20–30 区间表现稳定。",
          status: "verified",
          evidence: {
            sourceTitle: "一手统计年鉴",
            ref: "https://example.com/stats?token=abc",
            quote: "20–30 区间样本稳定",
          },
          pack: true,
        },
        {
          text: "争议结论乙：两种估算口径相差较大。",
          status: "disputed",
          evidence: {
            sourceTitle: "口径分歧记录",
            ref: "https://example.com/dispute",
            quote: "两派口径不一致",
          },
        },
      ],
    });

    // 首次打开：懒编译标脏（保持原返回体），worker 领到期案卷编译 v1（模板兜底）。
    const openRes = await tools.request(`/v1/dossiers/${dossierId}/open`, {
      method: "POST",
      body: { via: "page" },
    });
    expect(openRes.status).toBe(200);
    const opened = await jsonOf(openRes);
    expect(opened.id).toBe(dossierId);
    for (let i = 0; i < 40; i += 1) {
      const row = (
        await f.admin.query(
          "select compile_seq, applied_seq from research_case where account_id=$1 and dossier_id=$2",
          [f.account, dossierId],
        )
      ).rows[0] as { compile_seq: string; applied_seq: string };
      if (Number(row.compile_seq) > Number(row.applied_seq)) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await masterWorker.tick();
    const masters1Res = await tools.request(
      `/v1/research/cases/${dossierId}/masters`,
    );
    expect(masters1Res.status).toBe(200);
    const masters1 = await jsonOf(masters1Res);
    expect(masters1.items.length).toBe(1);
    expect(masters1.items[0]).toMatchObject({
      version: 1,
      fromVersion: null,
      triggerKind: "lazy",
    });
    expect(masters1.items[0].changeSummary.length).toBeGreaterThanOrEqual(1);
    const reading1Res = await tools.request(
      `/v1/research/cases/${dossierId}/masters/active`,
    );
    expect(reading1Res.status).toBe(200);
    const reading1 = await jsonOf(reading1Res) as Research.Reading;
    expect(reading1.master).toBeTruthy();
    expect(reading1.master.version).toBe(1);
    expect(reading1.master.structuredData.engine).toBe("template");
    expect(reading1.master.markdown).toContain("已核实结论甲");
    expect(reading1.master.citations.length).toBeGreaterThanOrEqual(1);
    expect(reading1.master.disputesAndUnknowns.length).toBeGreaterThanOrEqual(1);
    expect(reading1.previousMarkdown).toBeNull();
    expect(reading1.previousCitations).toEqual([]);

    // 补洞：按当前版本 gapId 重建 supplement 契约并启动；发布补洞结果后编译 v2。
    const gap = reading1.master.disputesAndUnknowns.find(
      (entry) =>
        entry.kind === "dispute" && entry.text.includes("争议结论乙"),
    );
    expect(gap).toBeTruthy();
    const suppRes = await tools.request(
      `/v1/research/cases/${dossierId}/supplement`,
      { method: "POST", body: { version: 1, gapId: gap!.id } },
    );
    expect(suppRes.status).toBe(201);
    const suppStarted = await jsonOf(suppRes) as Research.Started;
    expect(suppStarted.mode).toBe("supplement");
    expect(suppStarted.dossierId).toBe(dossierId);

    // 给补洞 run 发布一条已核实的解决绑定 + 新结论。
    const supplementClaimId = randomUUID();
    await seedPublishedRun(f, kernelHome, {
      dossierId,
      runId: suppStarted.runId,
      existingRun: true,
      narrative: "补洞完成：口径差异已可解释。",
      masterNotified: false,
      bindings: [
        {
          targetId: gap!.id,
          targetKey: gap!.id,
          pointer: "summary",
          claimId: supplementClaimId,
          claimVersion: 1,
          evidenceIds: [],
          probeIds: [],
          from: "claim.text",
          status: "verified",
        },
      ],
      claims: [
        {
          id: supplementClaimId,
          text: "补洞结论丙：差异源于统计口径不同，可并列报告。",
          status: "verified",
          evidence: {
            sourceTitle: "口径说明补件",
            ref: "https://example.com/method",
            quote: "口径定义不同导致差异",
          },
        },
      ],
    });
    // 消费通知并编译 v2。
    await masterWorker.tick();
    const masters2Res = await tools.request(
      `/v1/research/cases/${dossierId}/masters`,
    );
    const masters2 = await jsonOf(masters2Res);
    expect(masters2.items.length).toBe(2);
    expect(masters2.items[0].version).toBe(2);
    expect(masters2.items[0].fromVersion).toBe(1);
    expect(masters2.items[0].changeSummary.length).toBeGreaterThanOrEqual(1);
    expect(masters2.items[0].changeSummary.length).toBeLessThanOrEqual(5);
    expect(masters2.items[0].triggerKind).toBe("swarm");
    const reading2Res = await tools.request(
      `/v1/research/cases/${dossierId}/masters/2`,
    );
    expect(reading2Res.status).toBe(200);
    const reading2 = await jsonOf(reading2Res) as Research.Reading;
    expect(reading2.master.markdown).toContain("补洞结论丙");
    expect(reading2.previousMarkdown).toContain("已核实结论甲");
    expect(reading2.previousCitations.length).toBeGreaterThanOrEqual(1);
    expect(
      reading2.master.disputesAndUnknowns.some((entry) =>
        entry.text.includes("争议结论乙"),
      ),
    ).toBe(false);

    // master-diff：红删绿增。v1→v2 有新增段落/删除争议；另直接验证纯函数红删绿增。
    const diff12 = diffMaster(reading1.master, reading2.master);
    expect(diff12.changed).toBe(true);
    expect(diff12.segments.some((segment) => segment.type === "insert")).toBe(true);
    const redGreen = diffMaster(
      { markdown: "旧结论一。保留段落。" },
      { markdown: "新结论二。保留段落。" },
    );
    expect(redGreen.segments.some((segment) => segment.type === "delete")).toBe(true);
    expect(redGreen.segments.some((segment) => segment.type === "insert")).toBe(true);

    // 手动 compile：允许重编但内容相同跳过，仍返回 202 compileSeq。
    const compileRes = await tools.request(
      `/v1/research/cases/${dossierId}/compile`,
      { method: "POST", body: {} },
    );
    expect(compileRes.status).toBe(202);
    const compiled = await jsonOf(compileRes);
    expect(typeof compiled.compileSeq).toBe("string");
    await masterWorker.tick();
    const mastersAfterNoopRes = await tools.request(
      `/v1/research/cases/${dossierId}/masters`,
    );
    expect((await jsonOf(mastersAfterNoopRes)).items.length).toBe(2);

    // restore：复制 v1 为 v3，cancel 在途编译，旧版仍可读。
    const staleRestore = await tools.request(
      `/v1/research/cases/${dossierId}/masters/1/restore`,
      { method: "POST", body: { expectedActive: 1 } },
    );
    expect(staleRestore.status).toBe(409);
    expect((await jsonOf(staleRestore)).code).toBe("STALE_REVISION");
    const restoreRes = await tools.request(
      `/v1/research/cases/${dossierId}/masters/1/restore`,
      { method: "POST", body: { expectedActive: 2 } },
    );
    expect(restoreRes.status).toBe(201);
    const restored = await jsonOf(restoreRes) as Research.Reading;
    expect(restored.master.version).toBe(3);
    expect(restored.master.fromVersion).toBe(2);
    expect(restored.master.triggerKind).toBe("restore");
    expect(restored.master.structuredData.restoredFrom).toBe(1);
    expect(restored.master.markdown).toBe(reading1.master.markdown);
    expect(restored.previousMarkdown).toBe(reading2.master.markdown);
    const v2StillRes = await tools.request(
      `/v1/research/cases/${dossierId}/masters/2`,
    );
    expect(v2StillRes.status).toBe(200);
    expect((await jsonOf(v2StillRes)).master.version).toBe(2);

    // 导出 md / docx / bundle（v3），校验二进制响应头与解压内容。
    const mdRes = await tools.request(
      `/v1/research/cases/${dossierId}/masters/3/export?format=md`,
    );
    expect(mdRes.status).toBe(200);
    expect(mdRes.headers.get("content-type")).toContain("text/markdown");
    expect(mdRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(mdRes.headers.get("cache-control")).toBe("private, no-store");
    expect(mdRes.headers.get("content-disposition")).toContain("attachment;");
    const mdText = await mdRes.text();
    expect(mdText).toContain("已核实结论甲");
    expect(mdText).toContain("[^c1]");

    const docxRes = await tools.request(
      `/v1/research/cases/${dossierId}/masters/3/export?format=docx`,
    );
    expect(docxRes.status).toBe(200);
    expect(docxRes.headers.get("content-type")).toContain(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(docxRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(docxRes.headers.get("cache-control")).toBe("private, no-store");
    const docxBytes = new Uint8Array(await docxRes.arrayBuffer());
    const docxEntries = unzipStored(docxBytes);
    for (const required of [
      "[Content_Types].xml",
      "_rels/.rels",
      "word/document.xml",
      "word/styles.xml",
      "word/_rels/document.xml.rels",
    ])
      expect(docxEntries.has(required)).toBe(true);
    const docXml = textOf(docxEntries.get("word/document.xml")!);
    expect(docXml).toContain("已核实结论甲");
    expect(docXml).not.toContain("TOP-SECRET-JUNK-BYTES");
    expect(docXml).not.toContain("/Users/");

    const bundleRes = await tools.request(
      `/v1/research/cases/${dossierId}/masters/3/export?format=bundle`,
    );
    expect(bundleRes.status).toBe(200);
    expect(bundleRes.headers.get("content-type")).toContain("application/zip");
    expect(bundleRes.headers.get("content-disposition")).toContain("attachment;");
    expect(bundleRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(bundleRes.headers.get("cache-control")).toBe("private, no-store");
    const bundleBytes = new Uint8Array(await bundleRes.arrayBuffer());
    const bundleEntries = unzipStored(bundleBytes);
    expect([...bundleEntries.keys()].sort()).toEqual(
      ["正文.docx", "证据链附录.md"].sort(),
    );
    const innerDocx = unzipStored(bundleEntries.get("正文.docx")!);
    expect(innerDocx.has("word/document.xml")).toBe(true);
    expect(textOf(innerDocx.get("word/document.xml")!)).toContain("已核实结论甲");
    const appendix = textOf(bundleEntries.get("证据链附录.md")!);
    expect(appendix).toContain("# 证据链附录");
    expect(appendix).toContain("已核实结论甲");
    expect(appendix).toContain("https://example.com/stats?token=abc");
    expect(appendix).toContain("一手统计年鉴");
    expect(appendix).not.toContain("TOP-SECRET-JUNK-BYTES");
    expect(appendix).not.toContain("raw/useless-secret.txt");
    expect(appendix).not.toContain("/Users/");

    // 证据库：聚合与精确反向引用。
    const vaultRes = await tools.request(
      `/v1/research/cases/${dossierId}/vault?limit=100`,
    );
    expect(vaultRes.status).toBe(200);
    const vault = await jsonOf(vaultRes) as Research.Page<Research.Entry>;
    const claimEntry = vault.items.find(
      (entry) =>
        entry.kind === "claim" &&
        entry.claim.id === run1.claims[0].id &&
        entry.runId === run1.runId,
    ) as Extract<Research.Entry, { kind: "claim" }> | undefined;
    expect(claimEntry).toBeTruthy();
    expect(claimEntry!.group).toBe("verified");
    expect(claimEntry!.reviews.length).toBeGreaterThanOrEqual(1);
    expect(claimEntry!.reverseCitations.length).toBeGreaterThanOrEqual(1);
    expect(claimEntry!.reverseCitations[0]!.version).toBe(3);
    expect(claimEntry!.reverseCitations[0]!.domId).toMatch(/^v3-s\d+-p\d+-c\d+-\d+$/);

    const evidenceEntry = vault.items.find(
      (entry) =>
        entry.kind === "evidence" && entry.runId === run1.runId,
    ) as Extract<Research.Entry, { kind: "evidence" }> | undefined;
    expect(evidenceEntry).toBeTruthy();
    expect(evidenceEntry!.reverseCitations.length).toBeGreaterThanOrEqual(1);
    const packEntry = vault.items.find(
      (entry) => entry.kind === "pack" && entry.runId === run1.runId,
    );
    expect(packEntry).toBeTruthy();
    expect(packEntry!.reverseCitations.length).toBeGreaterThanOrEqual(1);
    const junkEntry = vault.items.find(
      (entry) => entry.kind === "junk" && entry.runId === run1.runId,
    ) as Extract<Research.Entry, { kind: "junk" }> | undefined;
    expect(junkEntry).toBeTruthy();
    expect(junkEntry!.name).toBe("useless-secret.txt");
    expect(junkEntry!.reason).toBe("unreferenced");
    expect(junkEntry!.downloadable).toBe(true);
    expect(junkEntry!.reverseCitations).toEqual([]);

    // 精确 key 查询 + 非法 key 400 + kind/runId 过滤。
    const claimKey = sourceKeyOf(
      run1.runId,
      1,
      "claim",
      run1.claims[0].id,
      1,
    );
    const exactRes = await tools.request(
      `/v1/research/cases/${dossierId}/vault?key=${encodeURIComponent(claimKey)}`,
    );
    expect(exactRes.status).toBe(200);
    const exact = await jsonOf(exactRes) as Research.Page<Research.Entry>;
    expect(exact.items.length).toBe(1);
    expect(exact.items[0]!.key).toBe(claimKey);
    expect(exact.items[0]!.reverseCitations.length).toBeGreaterThanOrEqual(1);
    const badKey = await tools.request(
      `/v1/research/cases/${dossierId}/vault?key=not-a-key`,
    );
    expect(badKey.status).toBe(400);
    const filtered = await jsonOf(
      await tools.request(
        `/v1/research/cases/${dossierId}/vault?kind=evidence&runId=${run1.runId}`,
      ),
    );
    expect(filtered.items.every((entry: Research.Entry) => entry.kind === "evidence")).toBe(
      true,
    );
    expect(filtered.items.length).toBeGreaterThanOrEqual(1);

    // 废料真文件流：SHA256 校验、响应头、缺失/非法/穿越拦截。
    const junkId = junkEntry!.junkId;
    const streamRes = await tools.request(
      `/v1/research/cases/${dossierId}/vault/junk/${run1.runId}/${junkId}`,
    );
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get("content-type")).toBe("application/octet-stream");
    expect(streamRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(streamRes.headers.get("cache-control")).toBe("private, no-store");
    expect(streamRes.headers.get("content-disposition")).toContain("attachment;");
    const streamBytes = new Uint8Array(await streamRes.arrayBuffer());
    expect(textOf(streamBytes)).toBe("TOP-SECRET-JUNK-BYTES");
    expect(createHash("sha256").update(streamBytes).digest("hex")).toBe(
      junkEntry!.sha256,
    );
    const badHex = await tools.request(
      `/v1/research/cases/${dossierId}/vault/junk/${run1.runId}/not-hex`,
    );
    expect([400, 404]).toContain(badHex.status);
    const missingJunk = await tools.request(
      `/v1/research/cases/${dossierId}/vault/junk/${run1.runId}/${"0".repeat(64)}`,
    );
    expect(missingJunk.status).toBe(404);
    const traversal = await tools.request(
      `/v1/research/cases/${dossierId}/vault/junk/${run1.runId}/..%2f..%2fmanifest.json`,
    );
    expect([400, 404]).toContain(traversal.status);
    const traversalRun = await tools.request(
      `/v1/research/cases/${dossierId}/vault/junk/..%2e%2e/${junkId}`,
    );
    expect([400, 404]).toContain(traversalRun.status);
  } finally {
    await rm(kernelHome, { recursive: true, force: true });
    await f.close();
  }
}, 180_000);

// ── 4. 自研实验室（真 Docker 可用时真跑；否则本地子进程实跑 eval.py）──

function localLabRunner(): LabExecRunner {
  return async ({ input, signal }) => {
    if (signal?.aborted) {
      return {
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        durationMs: 0,
        errorCode: "LAB_CANCELLED",
      };
    }
    const started = Date.now();
    const dir = await mkdtempSyncAsync();
    try {
      for (const file of input.files) {
        const abs = join(dir, file.path);
        await mkdir(dirname(abs), { recursive: true });
        await writeFile(abs, file.content, "utf8");
      }
      const [bin, ...args] = input.evalCommand;
      return await new Promise((resolve) => {
        const child = spawn(bin, args, {
          cwd: dir,
          env: {
            PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
            HOME: dir,
            TMPDIR: dir,
            LANG: "C.UTF-8",
            LC_ALL: "C.UTF-8",
            PYTHONDONTWRITEBYTECODE: "1",
            PYTHONUNBUFFERED: "1",
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        let timedOut = false;
        let settled = false;
        const timeout = setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, input.timeoutSeconds * 1000);
        const onAbort = () => child.kill("SIGKILL");
        signal?.addEventListener("abort", onAbort, { once: true });
        child.stdout?.on("data", (chunk: Buffer) => {
          if (out.length < 64 * 1024) out += chunk.toString("utf8");
        });
        child.stderr?.on("data", (chunk: Buffer) => {
          if (err.length < 64 * 1024) err += chunk.toString("utf8");
        });
        const finish = (code: number | null, error?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          signal?.removeEventListener("abort", onAbort);
          resolve({
            exitCode: code,
            stdout: out.slice(0, 64 * 1024),
            stderr: err.slice(0, 64 * 1024),
            timedOut,
            durationMs: Date.now() - started,
            errorCode: signal?.aborted
              ? "LAB_CANCELLED"
              : timedOut
                ? "LAB_TIMEOUT"
                : error
                  ? "LAB_EXEC_FAILED"
                  : null,
          });
        };
        child.on("error", (error) => finish(null, error));
        child.on("close", (code) => finish(code));
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}

async function mkdtempSyncAsync(): Promise<string> {
  const dir = join(tmpdir(), `lab-local-${randomUUID()}`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

const MAE_MODEL = "def predict(x):\n    return x\n";
const MAE_EVAL =
  "import runpy\nfrom pathlib import Path\n" +
  "predict = runpy.run_path(str(Path(__file__).parent / 'src/model.py'))['predict']\n" +
  "pairs = [(1, 2), (3, 6), (5, 10)]\n" +
  "print('METRIC=' + str(sum(abs(predict(x)-y) for x,y in pairs)/len(pairs)))\n";

it("自研实验室：MAE 基线 3 → 改进 0 → completed → 自动融合进定稿新版本", async () => {
  const f = await kernelFixture();
  const kernelHome = mkdtempSync(join(tmpdir(), "research-case-lab-"));
  try {
    const colimaSocket = join(homedir(), ".colima/reinlab/docker.sock");
    const dockerHost =
      process.env.DOCKER_HOST ??
      (existsSync(colimaSocket) ? `unix://${colimaSocket}` : undefined);
    const probe = await probeLabSandbox({
      ...(dockerHost ? { dockerHost } : {}),
    });
    const useDocker = probe.available;
    const runner = useDocker ? undefined : localLabRunner();

    let labCalls = 0;
    const labModel = async () => {
      labCalls += 1;
      if (labCalls === 1) {
        return {
          json: {
            hypothesis: "将线性模型 predict(x) 改为 2 * x，目标把 MAE 降到 0。",
            files: [
              {
                path: "src/model.py",
                beforeHash: sha256Hex(MAE_MODEL),
                content: "def predict(x):\n    return 2 * x\n",
              },
            ],
          },
        };
      }
      return {
        json: {
          hypothesis: "保持原实现以验证相等指标触发回退。",
          files: [
            {
              path: "src/model.py",
              beforeHash: sha256Hex(MAE_MODEL),
              content: MAE_MODEL,
            },
          ],
        },
      };
    };
    const offlineMagpie = async () => {
      throw new Error("magpie offline");
    };
    const tools = await makeApp(f, kernelHome, {
      magpieChatJson: offlineMagpie,
    });
    const masterWorker = createMasterCompileWorker({
      db: f.db,
      pollMs: 60_000,
      magpieChatJson: offlineMagpie,
    });
    const labWorker = createAutoLabWorker({
      db: f.db,
      kernelHome,
      pollMs: 60_000,
      renewMs: 1_000,
      ...(dockerHost ? { dockerHost } : {}),
      ...(runner ? { labExecRunner: runner } : {}),
      magpieChatJson: labModel,
    });

    // 先形成一个已发布的基线来源，并给它一个可复用的种子结论。
    const dossierId = await createResearchDossier(tools, "MAE 自研实验案卷");
    const seedRun = await seedPublishedRun(f, kernelHome, {
      dossierId,
      question: "MAE 基线来源",
      masterNotified: false,
      claims: [
        {
          text: "基线材料：样本对为 (1,2),(3,6),(5,10)。",
          status: "verified",
        },
      ],
    });
    await notifySourcePublished(f.db, f.account, "swarm", seedRun.runId);
    await masterWorker.tick();
    const beforeLabMasters = await jsonOf(
      await tools.request(`/v1/research/cases/${dossierId}/masters`),
    );
    expect(beforeLabMasters.items[0].version).toBe(1);

    const seedKey = sourceKeyOf(
      seedRun.runId,
      1,
      "claim",
      seedRun.claims[0].id,
      1,
    );
    const labInput = {
      goal: "最小化线性模型在样本上的 MAE",
      metricName: "mae",
      direction: "min",
      evalCommand: ["python3", "-I", "-B", "eval.py"],
      budgetCny: 0,
      maxIterations: 1,
      maxSeconds: 90,
      timeoutSeconds: 10,
      seedRefs: [{ key: seedKey, description: "基线数据说明" }],
      autoFuseMaster: true,
      files: [
        { path: "src/model.py", content: MAE_MODEL },
        { path: "eval.py", content: MAE_EVAL },
      ],
    };
    const createRes = await tools.request(
      `/v1/research/cases/${dossierId}/lab-runs`,
      { method: "POST", body: labInput },
    );
    expect(createRes.status).toBe(202);
    const lab = (await jsonOf(createRes)) as Research.Lab;
    expect(lab.state).toBe("queued");
    expect(lab.budgetCny).toBe(0);
    expect(lab.labRunId).toBeTruthy();

    // 同账号已有活跃实验：409 LAB_BUSY。
    const busy = await tools.request(
      `/v1/research/cases/${dossierId}/lab-runs`,
      { method: "POST", body: labInput },
    );
    expect(busy.status).toBe(409);
    expect((await jsonOf(busy)).code).toBe("LAB_BUSY");

    // 校验非法输入：预算非 0 / 非白名单命令 / 缺 eval 文件。
    const badBudget = await tools.request(
      `/v1/research/cases/${dossierId}/lab-runs`,
      { method: "POST", body: { ...labInput, budgetCny: 1, maxIterations: 1 } },
    );
    expect(badBudget.status).toBe(400);
    const missingEval = await tools.request(
      `/v1/research/cases/${dossierId}/lab-runs`,
      {
        method: "POST",
        body: { ...labInput, files: [{ path: "src/model.py", content: MAE_MODEL }] },
      },
    );
    expect(missingEval.status).toBe(422);
    expect((await jsonOf(missingEval)).code).toBe("LAB_SEED_INCOMPLETE");

    // 跑 worker：第 0 轮基线 MAE=3，第 1 轮 kept MAE=0。
    await labWorker.tick();
    const finishedRes = await tools.request(
      `/v1/research/cases/${dossierId}/lab-runs/${lab.labRunId}`,
    );
    expect(finishedRes.status).toBe(200);
    const finished = (await jsonOf(finishedRes)) as Research.Lab;
    expect(finished.state).toBe("completed");
    expect(finished.bestIteration).toBe(1);
    expect(finished.bestMetric).toBe(0);
    expect(finished.errorCode).toBeNull();
    expect(finished.conclusion).toContain("mae");
    expect(finished.conclusion).toContain("基线 3");
    expect(finished.conclusion).toContain("最佳 0");

    const iterationsRes = await tools.request(
      `/v1/research/cases/${dossierId}/lab-runs/${lab.labRunId}/iterations?after=-1`,
    );
    expect(iterationsRes.status).toBe(200);
    const iterations = (await jsonOf(iterationsRes)).items as Research.Iteration[];
    expect(iterations.map((entry) => entry.iteration)).toEqual([0, 1]);
    expect(iterations[0]).toMatchObject({
      parentIteration: null,
      decision: "baseline",
      metric: 3,
    });
    expect(iterations[0].snapshotHash).toMatch(/^[0-9a-f]{64}$/);
    expect(iterations[1]).toMatchObject({
      parentIteration: 0,
      decision: "kept",
      metric: 0,
    });
    expect(iterations[1].hypothesis).toContain("2 * x");
    expect(iterations[1].codeDiff).toContain("--- a/src/model.py");
    expect(iterations[1].codeDiff).toContain("+++ b/src/model.py");
    expect(iterations[1].codeDiff).toContain("+    return 2 * x");
    expect(iterations[1].snapshotHash).not.toBe(iterations[0].snapshotHash);
    const afterZero = await jsonOf(
      await tools.request(
        `/v1/research/cases/${dossierId}/lab-runs/${lab.labRunId}/iterations?after=0`,
      ),
    );
    expect(afterZero.items.map((entry: Research.Iteration) => entry.iteration)).toEqual([1]);

    // 初始快照 CAS 含授权 seed.json（已去凭据/无 clone），不含宿主机路径。
    const snapshotFiles = await readLabSnapshot(
      kernelHome,
      f.account,
      iterations[0].snapshotHash!,
    );
    const seedFile = snapshotFiles.find((file) => file.path === "seed.json");
    expect(seedFile).toBeTruthy();
    const seedJson = JSON.parse(seedFile!.content);
    expect(seedJson.authorization.autoClone).toBe(false);
    expect(seedJson.materials[0].data.text).toContain("样本对为");
    expect(seedFile!.content).not.toContain("password");

    // 自动融合：completed 后 notifySourcePublished + master worker 产出新版本。
    await masterWorker.tick();
    const afterLabMasters = await jsonOf(
      await tools.request(`/v1/research/cases/${dossierId}/masters`),
    );
    expect(afterLabMasters.items.length).toBeGreaterThanOrEqual(2);
    expect(afterLabMasters.items[0].version).toBe(2);
    expect(afterLabMasters.items[0].triggerKind).toBe("lab");
    const fusedReading = (await jsonOf(
      await tools.request(`/v1/research/cases/${dossierId}/masters/active`),
    )) as Research.Reading;
    expect(fusedReading.master.markdown).toContain("实验对照");
    expect(fusedReading.master.markdown).toContain("mae");
    expect(fusedReading.master.markdown).toContain("最佳 0");
    expect(
      fusedReading.master.sourceRunIds.some((source) => source.kind === "lab"),
    ).toBe(true);
    expect(
      fusedReading.master.structuredData.sections.some((section) =>
        section.paragraphs.some((paragraph) =>
          paragraph.text.includes("实验对照"),
        ),
      ),
    ).toBe(true);

    // 第二组实验：autoFuseMaster=false 完成不入稿；POST fuse 后才入稿。
    const labInput2 = {
      ...labInput,
      goal: "验证失败回滚与手动 fuse",
      autoFuseMaster: false,
      maxIterations: 1,
      seedRefs: [],
    };
    const create2 = await tools.request(
      `/v1/research/cases/${dossierId}/lab-runs`,
      { method: "POST", body: labInput2 },
    );
    expect(create2.status).toBe(202);
    const lab2 = (await jsonOf(create2)) as Research.Lab;
    // 未完成前 fuse 409 LAB_NOT_COMPLETED。
    const fuseTooEarly = await tools.request(
      `/v1/research/cases/${dossierId}/lab-runs/${lab2.labRunId}/fuse`,
      { method: "POST", body: {} },
    );
    expect(fuseTooEarly.status).toBe(409);
    expect((await jsonOf(fuseTooEarly)).code).toBe("LAB_NOT_COMPLETED");
    // 这轮 mock 给出相同代码：MAE 仍是 3，与基线相等不改进 → reverted。
    await labWorker.tick();
    const finished2 = (await jsonOf(
      await tools.request(
        `/v1/research/cases/${dossierId}/lab-runs/${lab2.labRunId}`,
      ),
    )) as Research.Lab;
    expect(finished2.state).toBe("completed");
    expect(finished2.bestIteration).toBe(0);
    expect(finished2.bestMetric).toBe(3);
    expect(finished2.conclusion).toContain("未验证改进");
    const mastersBeforeFuse = await jsonOf(
      await tools.request(`/v1/research/cases/${dossierId}/masters`),
    );
    expect(mastersBeforeFuse.items[0].version).toBe(2);
    const fuseRes = await tools.request(
      `/v1/research/cases/${dossierId}/lab-runs/${lab2.labRunId}/fuse`,
      { method: "POST", body: {} },
    );
    expect(fuseRes.status).toBe(202);
    expect(await jsonOf(fuseRes)).toEqual({
      labRunId: lab2.labRunId,
      fuseRequested: true,
    });
    await masterWorker.tick();
    const mastersAfterFuse = await jsonOf(
      await tools.request(`/v1/research/cases/${dossierId}/masters`),
    );
    expect(mastersAfterFuse.items[0].version).toBe(3);
    expect(mastersAfterFuse.items[0].triggerKind).toBe("lab");

    // 排队取消：直接 cancelled。
    const create3 = await tools.request(
      `/v1/research/cases/${dossierId}/lab-runs`,
      { method: "POST", body: { ...labInput2, goal: "排队后取消" } },
    );
    expect(create3.status).toBe(202);
    const lab3 = (await jsonOf(create3)) as Research.Lab;
    const cancelRes = await tools.request(
      `/v1/research/cases/${dossierId}/lab-runs/${lab3.labRunId}/cancel`,
      { method: "POST", body: {} },
    );
    expect(cancelRes.status).toBe(202);
    expect((await jsonOf(cancelRes)).state).toBe("cancelled");
  } finally {
    await rm(kernelHome, { recursive: true, force: true });
    await f.close();
  }
}, 180_000);
