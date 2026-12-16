/**
 * 课程台控制面定向测试（PRD 48 §6）。
 *
 * 覆盖：会话/归属/CSRF/上限、群研同版确认一次与终态停轮询、OpenMAIC 同 job
 * 恢复与快照回读、考试门控、并发预算与 unknown、预览 SSRF、KaTeX 越界、
 * 以及两份真实课程的导入中断重跑。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SwarmSnapshot } from "@reinlab/contracts";
import { createApp } from "../src/api/app";
import { Database } from "../src/db/database";
import { applyMigrations } from "../src/db/migrate";
import { createCurriculumStore, type CurriculumStore } from "../src/curriculum/store";
import {
  createInitialProject,
  type CurriculumProject,
  type NodeLesson,
} from "../src/curriculum/types";
import { createModelService, type ModelTransport } from "../src/curriculum/models";
import { createCurriculumLearning } from "../src/curriculum/learning";
import { createCurriculumSwarm } from "../src/curriculum/swarm";
import { createOpenmaicService } from "../src/curriculum/openmaic";
import {
  createPreviewService,
  createTtsService,
  loadKatexAsset,
} from "../src/curriculum/media";
import type { CurriculumMediaPort } from "../src/api/curriculum-api";
import { importCurriculumV3 } from "../scripts/import-curriculum-v3";

const admin = new pg.Pool({
  connectionString:
    process.env.TEST_DATABASE_URL ??
    "postgres://postgres@127.0.0.1:55432/reinlab_test",
  max: 4,
});
const pool = new pg.Pool({
  connectionString:
    process.env.TEST_DATABASE_URL_APP ??
    "postgres://reinlab_app@127.0.0.1:55432/reinlab_test",
  max: 6,
});
const A = randomUUID();
const B = randomUUID();
const dossierA = randomUUID();
const dossierWrongBench = randomUUID();
const dossierDeleted = randomUUID();
const dossierB = randomUUID();
const dossierLesson = randomUUID();
const dossierExam = randomUUID();
const dossierScout = randomUUID();
const dossierTerminal = randomUUID();
const dossierNormalizeFail = randomUUID();

let app: Awaited<ReturnType<typeof createApp>>;
let database: Database;
let store: CurriculumStore;
let kernelHome = "";
let importHome = "";
let importStore: ReturnType<typeof createCurriculumStore>;
let cookieA = "";
let cookieB = "";
let openmaicService: ReturnType<typeof createOpenmaicService>;
let openmaicRecovered: ReturnType<typeof createOpenmaicService>;
let generatePosts = 0;
let jobPolls = 0;

const modelMode = {
  normalize: "ok" as "ok" | "fail",
  grade: "pass" as "pass" | "fail",
};
let clarifyCalls = 0;
let normalizeCalls = 0;

const modelTransport: ModelTransport = async (_url, init) => {
  const body = JSON.parse(String(init.body ?? "{}")) as {
    messages?: Array<{ content?: string }>;
  };
  const system = String(body.messages?.[0]?.content ?? "");
  let content = "伴学回答";
  if (system.includes("目标澄清")) {
    clarifyCalls += 1;
    content = JSON.stringify({
      reply: "请确认目标与检索式。",
      contract: {
        goal: "能借助转写读懂原文",
        baseline: "零基础",
        constraints: "每周 2 小时",
        universities: ["Penn"],
        materialTypes: ["corpus"],
        queries: ["sumerian grammar"],
      },
      ready: false,
    });
  } else if (system.includes("材料池规范化")) {
    normalizeCalls += 1;
    content =
      modelMode.normalize === "ok"
        ? JSON.stringify({
            summary: "真实证据整理完成。",
            perspectives: [{ name: "课程设计", note: "按语法递进" }],
            syllabi: [
              {
                university: "Penn",
                course: "Sumerian",
                modules: ["语法", "文本"],
                url: "https://example.com/syllabus",
              },
            ],
            materials: [
              {
                type: "corpus",
                title: "ETCSL",
                source: "Oxford",
                url: "https://example.com/corpus",
                needsUpload: false,
                status: "kept",
                reason: "",
              },
            ],
          })
        : "不是 JSON";
  } else if (system.includes("独立验收考官")) {
    if (system.includes("按透明 Rubric")) {
      content = JSON.stringify({
        results: ["Q1", "Q2", "Q3"].map((id) => ({
          id,
          errorType: modelMode.grade === "pass" ? "mastered" : "concept_gap",
          criteria: [
            {
              criterion: "要点",
              awarded: modelMode.grade === "pass" ? 10 : 0,
              max: 10,
              comment: "",
            },
          ],
          comment: modelMode.grade === "pass" ? "通过" : "未掌握",
          nudge: "回看定义",
          weakPoints: modelMode.grade === "pass" ? [] : ["定义"],
          prescription: "回看 U1 第 1 节",
          review: "复述定义",
        })),
      });
    } else {
      content = JSON.stringify({
        calibrationNote: "L2",
        questions: ["Q1", "Q2", "Q3"].map((id, index) => ({
          id,
          archetype: ["human_benchmark", "concept_probe", "applied_synthesis"][
            index
          ],
          sourceOrigin: "测试题",
          difficultyTag: "L2",
          prompt: `题目 ${id}`,
          objectiveRefs: [1],
          materialRefs: [],
          rubric: [{ criterion: "要点", points: 10 }],
          referenceAnswer: "参考答案",
        })),
      });
    }
  }
  return {
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        choices: [{ message: { content } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }),
  };
};

const headers = (cookie = cookieA, key?: string) => ({
  Cookie: cookie,
  Origin: "http://localhost",
  "X-ReinLab-CSRF": "1",
  "Content-Type": "application/json",
  ...(key ? { "Idempotency-Key": key } : {}),
});

const api = (pathname: string, init: RequestInit = {}, cookie = cookieA) =>
  app.request(pathname, {
    ...init,
    headers: { ...headers(cookie), ...(init.headers ?? {}) },
  });

async function issueSession(account: string) {
  const token = randomBytes(32).toString("base64url");
  await admin.query("select reinlab_session_open($1,$2)", [
    account,
    createHash("sha256").update(token).digest("hex"),
  ]);
  return "rl_session=" + token;
}

async function addDossier(
  id: string,
  account: string,
  bench: string,
  title: string,
  deletion = "none",
) {
  await admin.query(
    `insert into dossier(id,account_id,bench,title,workspace_path,bench_version,
        kind,intent,name_source,lifecycle,deletion,version,last_activity_at)
     values($1,$2,$3,$4,$5,'2.0.0','learning',null,'user','active',$6,1,now())`,
    [id, account, bench, title, "/data/dossiers/" + id, deletion],
  );
}

async function seedProject(
  account: string,
  dossierId: string,
  subject: string,
  build?: (project: CurriculumProject) => void,
) {
  const project = createInitialProject(dossierId, subject);
  project.step = 4;
  build?.(project);
  await store.write(account, dossierId, project, { expectedRevision: 0 });
}

function lesson(no: string, title: string): NodeLesson {
  return {
    no,
    title,
    points: ["要点"],
    anchor: "[M01] 第 1 章",
    requirement: "讲清楚这一节。",
    gen: { status: "idle" },
    classroom: null,
    progress: { page: 0, seen: [] },
  };
}

function seedLessonProject(project: CurriculumProject) {
  project.nodes = [
    {
      id: "U1",
      title: "基础",
      summary: "",
      prerequisites: [],
      boundMaterials: [],
      materialScopes: {},
      objectives: ["能够解释"],
      status: "learning",
      lessons: [lesson("01", "第一课")],
      lessonPlan: { at: new Date().toISOString() },
      masteredAt: null,
    },
    {
      id: "U2",
      title: "后继",
      summary: "",
      prerequisites: ["U1"],
      boundMaterials: [],
      materialScopes: {},
      objectives: ["能够应用"],
      status: "locked",
      lessons: [lesson("01", "后继课")],
      lessonPlan: { at: new Date().toISOString() },
      masteredAt: null,
    },
  ];
}

function seedExamProject(project: CurriculumProject) {
  project.nodes = [
    {
      id: "U1",
      title: "基础",
      summary: "",
      prerequisites: [],
      boundMaterials: [],
      materialScopes: {},
      objectives: ["能够解释"],
      status: "learning",
      lessons: [],
      lessonPlan: null,
      masteredAt: null,
    },
    {
      id: "U2",
      title: "后继",
      summary: "",
      prerequisites: ["U1"],
      boundMaterials: [],
      materialScopes: {},
      objectives: ["能够应用"],
      status: "locked",
      lessons: [],
      lessonPlan: null,
      masteredAt: null,
    },
  ];
  project.exams = {
    U1: {
      id: "E1",
      at: new Date().toISOString(),
      calibratedDifficulty: "L2",
      calibrationNote: "",
      questions: ["Q1", "Q2", "Q3"].map((id) => ({
        id,
        archetype: "concept_probe" as const,
        sourceOrigin: "测试",
        difficultyTag: "L2" as const,
        prompt: `题目 ${id}`,
        objectiveRefs: [1],
        materialRefs: [],
        rubric: [{ criterion: "要点", points: 10 }],
        max: 10,
        referenceAnswer: "参考答案",
      })),
      attempts: [],
    },
  };
}

function swarmSnapshot(input: {
  runId: string;
  researchId: string;
  state: string;
  evidence?: Array<string | { ref: string }>;
}): SwarmSnapshot {
  const urls = (input.evidence ?? []).map((item) =>
    typeof item === "string" ? item : item.ref,
  );
  const evidence = urls.map((ref, index) => ({
    id: `ev-${index}`,
    claimIds: [],
    source: {
      kind: "web",
      title: "来源",
      ref,
    },
    how: "检索",
    locator: {},
    createdAt: new Date().toISOString(),
  }));
  return {
    run: {
      id: input.runId,
      dossierId: input.researchId,
      question: "课程群研",
      state: input.state as SwarmSnapshot["run"]["state"],
      phase: "independent",
      round: 1,
      planVersion: 2,
      limits: { rounds: 4, minutes: 30 },
      used: {
        rounds: 1,
        activeMs: 60_000,
        cost: { value: null, known: false },
        tokens: null,
      },
      members: { used: 1, max: 16 },
      startedAt: new Date(Date.now() - 60_000).toISOString(),
      endedAt: null,
    },
    plan: {
      version: 2,
      question: "课程群研",
      scope: "课程材料",
      qualityCriteria: ["真实链接"],
      routes: [],
      roster: [],
      limits: { rounds: 4, minutes: 30 },
      needsConfirm: true,
    },
    members: [],
    tasks: [],
    routes: [],
    posts: [],
    claims: [],
    evidence,
    reviews: [],
    interventions: [],
    report: null,
    pendingApprovals: [],
    cursor: 1,
  } as unknown as SwarmSnapshot;
}

async function addRun(
  runId: string,
  account: string,
  dossierId: string,
  requestId = randomUUID(),
) {
  await admin.query(
    `insert into run(id,account_id,dossier_id,role_id,mode,request_id,state,budget_cny)
     values($1,$2,$3,'research-read','swarm',$4,'running',1)`,
    [runId, account, dossierId, requestId],
  );
}

async function addEvent(
  account: string,
  dossierId: string,
  runId: string,
  action: string,
) {
  await admin.query(
    `insert into event(account_id,dossier_id,run_id,kind,action,payload,dedupe_key)
     values($1,$2,$3,'turn',$4,'{}',$5)`,
    [account, dossierId, runId, action, `test:${randomUUID()}`],
  );
}

async function seedScout(
  dossierId: string,
  state: string,
  evidence: string[] = [],
) {
  const runId = randomUUID();
  const researchId = randomUUID();
  await addDossier(researchId, A, "research", "群研");
  await addRun(runId, A, researchId);
  await admin.query(
    `insert into curriculum_scout_binding(account_id,curriculum_dossier_id,research_dossier_id,run_id)
     values($1,$2,$3,$4)`,
    [A, dossierId, researchId, runId],
  );
  await seedProject(A, dossierId, "群研课程", (project) => {
    project.step = 2;
    project.contractConfirmed = true;
    project.scout = {
      status: "running",
      source: "reinlab-swarm",
      at: new Date().toISOString(),
      summary: "",
      error: "",
      swarm: {
        dossierId: researchId,
        runId,
        state: "running",
        phase: "independent",
        round: 1,
        membersCount: 1,
        claimsCount: 0,
        evidenceCount: 0,
        reportState: "",
        confirmedPlanVersion: 0,
        finishRequested: false,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        error: "",
      },
    };
  });
  return { runId, researchId };
}

const openmaicFetch = async (url: string, init: RequestInit) => {
  if (url.endsWith("/api/reinlab/health"))
    return { ok: true, status: 200, text: async () => '{"ok":true}' };
  if (url.endsWith("/api/generate-classroom") && init.method === "POST") {
    generatePosts += 1;
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          success: true,
          jobId: "job-1",
          status: "queued",
          pollIntervalMs: 10,
          step: "排队",
        }),
    };
  }
  if (url.includes("/api/generate-classroom/job-1")) {
    jobPolls += 1;
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          success: true,
          status: "succeeded",
          step: "完成",
          result: { classroomId: "c1" },
          scenesGenerated: 2,
          totalScenes: 2,
        }),
    };
  }
  if (url.includes("/api/classroom?id=c1"))
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          classroom: {
            id: "c1",
            stage: "stage-1",
            scenes: [{ title: "第一页" }, { title: "第二页" }],
          },
        }),
    };
  return { ok: false, status: 404, text: async () => '{"error":"not found"}' };
};

beforeAll(async () => {
  await applyMigrations(admin, path.resolve("infra/supabase/migrations"));
  await admin.query(
    "insert into account(id,display_name) values($1,'A'),($2,'B')",
    [A, B],
  );
  for (const [id, account, bench, title, deletion] of [
    [dossierA, A, "curriculum", "古苏美尔语", "none"],
    [dossierWrongBench, A, "research", "错台", "none"],
    [dossierDeleted, A, "curriculum", "已删除", "deleted"],
    [dossierB, B, "curriculum", "B 的课", "none"],
    [dossierLesson, A, "curriculum", "微课", "none"],
    [dossierExam, A, "curriculum", "考试", "none"],
    [dossierScout, A, "curriculum", "群研", "none"],
    [dossierTerminal, A, "curriculum", "终态", "none"],
    [dossierNormalizeFail, A, "curriculum", "规范化失败", "none"],
  ] as const)
    await addDossier(id, account, bench, title, deletion);

  kernelHome = await mkdtemp(path.join(tmpdir(), "reinlab-curriculum-"));
  importHome = await mkdtemp(path.join(tmpdir(), "reinlab-curriculum-import-"));
  importStore = createCurriculumStore(importHome);
  store = createCurriculumStore(kernelHome);
  database = new Database(pool);
  const models = createModelService({
    kernelHome,
    secrets: { DEEPSEEK_API_KEY: "test-deepseek-key" },
    transport: modelTransport,
    probe: false,
  });
  await models.selectModel(A, "deepseek-official/deepseek-chat");
  await models.selectModel(B, "deepseek-official/deepseek-chat");
  const learning = createCurriculumLearning({ store, models });

  openmaicService = createOpenmaicService({
    store,
    fetch: openmaicFetch,
    background: false,
  });
  const preview = createPreviewService({
    resolver: async (hostname) =>
      hostname === "public.test"
        ? [{ address: "93.184.216.34", family: 4 }]
        : [{ address: "127.0.0.1", family: 4 }],
    fetcher: async () => ({
      status: 302,
      headers: { location: "http://127.0.0.1/secret" },
      body: Buffer.alloc(0),
    }),
  });
  const media: CurriculumMediaPort = {
    loadKatexAsset,
    preview,
    tts: {
      synthesize: async () => ({
        bytes: Buffer.from("RIFF....WAVE"),
        contentType: "audio/wav",
        engine: "mimo-v2.5-tts",
        voice: "冰糖",
        cached: false,
        headers: {},
      }),
    },
  };
  const swarm = {
    async startScout(_account: string, _dossier: string) {
      return store.read(A, dossierScout).then((project) => project as never);
    },
    async finishScout(_account: string, _dossier: string) {
      return store.read(A, dossierScout).then((project) => project as never);
    },
  };

  await seedProject(A, dossierA, "古苏美尔语");
  await seedProject(A, dossierLesson, "微课", seedLessonProject);
  await seedProject(A, dossierExam, "考试", seedExamProject);
  await seedScout(dossierScout, "running");
  await seedScout(dossierTerminal, "partial", ["https://example.com/corpus"]);
  await seedScout(dossierNormalizeFail, "done", [
    "https://example.com/corpus",
  ]);

  cookieA = await issueSession(A);
  cookieB = await issueSession(B);
  app = await createApp({
    pool,
    auth: {
      issuer: "http://127.0.0.1/reinlab/auth/v1",
      secret: randomBytes(48),
    },
    curriculum: {
      store,
      models,
      media,
      openmaic: openmaicService,
      swarm,
      learning,
      swarmReady: () => true,
    },
  });
}, 60_000);

afterAll(async () => {
  openmaicService?.stop();
  openmaicRecovered?.stop();
  await pool.end();
  await admin.end();
  await rm(kernelHome, { recursive: true, force: true });
  await rm(importHome, { recursive: true, force: true });
});

describe("课程台接口", () => {
  it("健康接口回传契约字段", async () => {
    const response = await api("/v1/curriculum/health");
    expect(response.status).toBe(200);
    const body = await response.json();
    for (const key of [
      "models",
      "modelId",
      "deepseekReady",
      "deepseekConfigured",
      "swarmReady",
      "openmaicReady",
      "spentCny",
      "budgetCny",
      "usageKnown",
      "unknownCalls",
      "estUnknownCny",
      "calls",
      "promptTokens",
      "completionTokens",
    ])
      expect(body).toHaveProperty(key);
    expect(body.swarmReady).toBe(true);
    expect(body.openmaicReady).toBe(true);
    expect(body.models.find((item: { selected: boolean }) => item.selected)).toBeTruthy();
  });

  it("未登录、跨账户、错台、已删与缺 CSRF 都被拒绝", async () => {
    expect((await app.request(`/v1/curriculum/dossiers/${dossierA}`)).status).toBe(401);
    expect((await api(`/v1/curriculum/dossiers/${dossierA}`, {}, cookieB)).status).toBe(404);
    expect((await api(`/v1/curriculum/dossiers/${dossierWrongBench}`)).status).toBe(404);
    expect((await api(`/v1/curriculum/dossiers/${dossierDeleted}`)).status).toBe(410);
    expect((await api(`/v1/curriculum/dossiers/${dossierB}`, {}, cookieB)).status).toBe(200);

    const noCsrf = await app.request(
      `/v1/curriculum/dossiers/${dossierA}/clarify`,
      {
        method: "POST",
        headers: {
          Cookie: cookieA,
          Origin: "http://localhost",
          "Content-Type": "application/json",
        },
        body: '{"message":"你好"}',
      },
    );
    expect(noCsrf.status).toBe(403);
    expect((await api("/v1/curriculum/dossiers/not-a-uuid")).status).toBe(400);
  });

  it("同一 Idempotency-Key 的澄清只调用一次模型", async () => {
    const key = randomUUID();
    const before = clarifyCalls;
    const first = await api(`/v1/curriculum/dossiers/${dossierA}/clarify`, {
      method: "POST",
      headers: { "Idempotency-Key": key },
      body: JSON.stringify({ message: "我想读原文" }),
    });
    const second = await api(`/v1/curriculum/dossiers/${dossierA}/clarify`, {
      method: "POST",
      headers: { "Idempotency-Key": key },
      body: JSON.stringify({ message: "我想读原文" }),
    });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual(await first.json());
    expect(clarifyCalls - before).toBe(1);
  });

  it("合法 >1 MiB 材料上传可达；普通接口与 >45 MiB 上传返回 413", async () => {
    const key = randomUUID();
    const legal = await api(
      `/v1/curriculum/dossiers/${dossierA}/materials/upload`,
      {
        method: "POST",
        headers: { "Idempotency-Key": key },
        body: JSON.stringify({
          filename: "big.txt",
          text: "苏".repeat(1_300_000),
        }),
      },
    );
    expect(legal.status).toBe(200);
    const body = await legal.json();
    expect(body.upload.truncated).toBe(true);

    const ordinary = await api(
      `/v1/curriculum/dossiers/${dossierA}/clarify`,
      {
        method: "POST",
        headers: { "Idempotency-Key": randomUUID() },
        body: JSON.stringify({ message: "x".repeat(1_100_000) }),
      },
    );
    expect(ordinary.status).toBe(413);

    const tooBig = await api(
      `/v1/curriculum/dossiers/${dossierA}/materials/upload`,
      {
        method: "POST",
        headers: { "Idempotency-Key": randomUUID() },
        body: JSON.stringify({
          filename: "huge.txt",
          text: "x".repeat(46 * 1024 * 1024),
        }),
      },
    );
    expect(tooBig.status).toBe(413);
  }, 30_000);

  it("TTS 返回字节、实际引擎与私有缓存头；KaTeX 可读且越界拒绝", async () => {
    const tts = await api("/v1/curriculum/tts", {
      method: "POST",
      body: JSON.stringify({ text: "你好", voice: "冰糖" }),
    });
    expect(tts.status).toBe(200);
    expect(tts.headers.get("content-type")).toContain("audio/wav");
    expect(tts.headers.get("x-tts-engine")).toBe("mimo-v2.5-tts");
    expect(tts.headers.get("cache-control")).toBe("private, max-age=3600");
    expect((await tts.arrayBuffer()).byteLength).toBeGreaterThan(0);

    const css = await api("/v1/curriculum/katex/katex.min.css");
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toContain("text/css");
    expect(css.headers.get("cache-control")).toContain("max-age");
    const head = await api("/v1/curriculum/katex/katex.min.css", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");

    const traversal = await api("/v1/curriculum/katex/..%2Fpackage.json");
    expect(traversal.status).toBe(404);
    await expect(loadKatexAsset("../package.json")).rejects.toMatchObject({
      status: 404,
    });
  });

  it("TTS 真实服务校验 WAV、标注实际引擎并命中缓存", async () => {
    const ttsHome = await mkdtemp(path.join(tmpdir(), "reinlab-tts-"));
    try {
      const wav = Buffer.alloc(512);
      wav.write("RIFF", 0, "latin1");
      wav.write("WAVE", 8, "latin1");
      let calls = 0;
      const service = createTtsService({
        kernelHome: ttsHome,
        transport: async () => {
          calls += 1;
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                choices: [
                  {
                    message: {
                      audio: { data: wav.toString("base64") },
                    },
                  },
                ],
              }),
          };
        },
      });
      const first = await service.synthesize("你好", "冰糖", { accountId: A });
      expect(first.contentType).toBe("audio/wav");
      expect(first.engine).toBe("mimo-v2.5-tts");
      expect(first.cached).toBe(false);
      const second = await service.synthesize("你好", "冰糖", { accountId: A });
      expect(second.cached).toBe(true);
      expect(calls).toBe(1);
    } finally {
      await rm(ttsHome, { recursive: true, force: true });
    }
  });

  it("预览重定向到私网被拒", async () => {
    const response = await api(
      "/v1/curriculum/preview/video?url=" +
        encodeURIComponent("https://public.test/v"),
    );
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe("BAD_URL");
  });
});

describe("群研轮询", () => {
  it("同版计划只在最新动作是 turn/end 后确认一次", async () => {
    let confirms = 0;
    const dossierId = randomUUID();
    await addDossier(dossierId, A, "curriculum", "确认一次");
    const { runId, researchId } = await seedScout(
      dossierId,
      "awaiting_confirm",
    );
    const snapshot = swarmSnapshot({
      runId,
      researchId,
      state: "awaiting_confirm",
    });
    const fakeSwarm = {
      snapshot: async () => snapshot,
      confirmPlan: async () => {
        confirms += 1;
      },
      createIntervention: async () => ({}),
      createPost: async () => ({}),
      createRun: async () => {
        throw new Error("不应新建 run");
      },
    };
    const fakeKernel = {
      isLive: () => false,
      submit: async () => ({}),
    };
    const service = createCurriculumSwarm({
      db: database,
      swarm: fakeSwarm as never,
      kernel: fakeKernel as never,
      models: createModelService({
        kernelHome,
        secrets: { DEEPSEEK_API_KEY: "test-deepseek-key" },
        transport: modelTransport,
        probe: false,
      }),
      store,
      background: false,
    });

    await addEvent(A, researchId, runId, "turn/start");
    await service.pollScout(A, dossierId);
    await service.pollScout(A, dossierId);
    expect(confirms).toBe(0);

    await addEvent(A, researchId, runId, "turn/end");
    await Promise.all([
      service.pollScout(A, dossierId),
      service.pollScout(A, dossierId),
    ]);
    await service.pollScout(A, dossierId);
    expect(confirms).toBe(1);
    const project = await store.read(A, dossierId);
    expect(project.scout?.swarm?.confirmedPlanVersion).toBe(2);
    service.stop();
  });

  it.each(["partial", "unresolved"])("%s 终态停轮询并保留快照", async (state) => {
    const dossierId = randomUUID();
    await addDossier(dossierId, A, "curriculum", state);
    const { runId, researchId } = await seedScout(dossierId, state, [
      "https://example.com/corpus",
    ]);
    modelMode.normalize = "ok";
    const callsBefore = normalizeCalls;
    const service = createCurriculumSwarm({
      db: database,
      swarm: {
        snapshot: async () =>
          swarmSnapshot({
            runId,
            researchId,
            state,
            evidence: ["https://example.com/corpus"],
          }),
        confirmPlan: async () => ({}),
        createIntervention: async () => ({}),
        createPost: async () => ({}),
      } as never,
      kernel: { isLive: () => false, submit: async () => ({}) } as never,
      models: createModelService({
        kernelHome,
        secrets: { DEEPSEEK_API_KEY: "test-deepseek-key" },
        transport: modelTransport,
        probe: false,
      }),
      store,
      background: false,
    });
    await service.pollScout(A, dossierId);
    let project = await store.read(A, dossierId);
    expect(project.scout?.status).toBe("done");
    expect(project.materials.length).toBe(1);
    const afterFirst = normalizeCalls;
    await service.pollScout(A, dossierId);
    project = await store.read(A, dossierId);
    expect(project.scout?.status).toBe("done");
    expect(normalizeCalls).toBe(afterFirst);
    expect(afterFirst - callsBefore).toBe(1);
    service.stop();
  });

  it("规范化失败保留原 runId，重试不新建 run", async () => {
    const dossierId = randomUUID();
    await addDossier(dossierId, A, "curriculum", "规范化失败");
    const { runId, researchId } = await seedScout(dossierId, "done", [
      "https://example.com/corpus",
    ]);
    modelMode.normalize = "fail";
    let createRunCalls = 0;
    const service = createCurriculumSwarm({
      db: database,
      swarm: {
        snapshot: async () =>
          swarmSnapshot({
            runId,
            researchId,
            state: "done",
            evidence: ["https://example.com/corpus"],
          }),
        confirmPlan: async () => ({}),
        createIntervention: async () => ({}),
        createPost: async () => ({}),
        createRun: async () => {
          createRunCalls += 1;
        },
      } as never,
      kernel: { isLive: () => false, submit: async () => ({}) } as never,
      models: createModelService({
        kernelHome,
        secrets: { DEEPSEEK_API_KEY: "test-deepseek-key" },
        transport: modelTransport,
        probe: false,
      }),
      store,
      background: false,
    });
    await service.pollScout(A, dossierId);
    let project = await store.read(A, dossierId);
    expect(project.scout?.status).toBe("error");
    expect(project.scout?.error).toContain(runId);
    expect(project.scout?.swarm?.runId).toBe(runId);

    await service.pollScout(A, dossierId);
    project = await store.read(A, dossierId);
    expect(project.scout?.swarm?.runId).toBe(runId);
    expect(createRunCalls).toBe(0);
    modelMode.normalize = "ok";
    service.stop();
  });
});

describe("OpenMAIC 与考试", () => {
  it("同节重复生成与重启恢复观察同一 jobId，快照和翻页可回读", async () => {
    generatePosts = 0;
    jobPolls = 0;
    const first = await api(
      `/v1/curriculum/dossiers/${dossierLesson}/nodes/U1/lessons/01/generate`,
      { method: "POST" },
    );
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody.gen.jobId).toBe("job-1");
    const second = await api(
      `/v1/curriculum/dossiers/${dossierLesson}/nodes/U1/lessons/01/generate`,
      { method: "POST" },
    );
    expect(second.status).toBe(200);
    expect((await second.json()).gen.jobId).toBe("job-1");
    expect(generatePosts).toBe(1);

    openmaicRecovered = createOpenmaicService({
      store,
      fetch: openmaicFetch,
      background: true,
      initialDelayMs: 0,
      minimumPollIntervalMs: 10,
    });
    expect(
      await openmaicRecovered.recoverPollers(
        async (account, dossier) =>
          account === A && dossier === dossierLesson,
      ),
    ).toBe(1);
    for (let i = 0; i < 100; i++) {
      const project = await store.read(A, dossierLesson);
      if (
        project.nodes[0]?.lessons[0]?.gen.status === "succeeded" &&
        project.nodes[0]?.lessons[0]?.classroom
      )
        break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(jobPolls).toBeGreaterThan(0);

    const got = await api(
      `/v1/curriculum/dossiers/${dossierLesson}/nodes/U1/lessons/01`,
    );
    const gotBody = await got.json();
    expect(gotBody.lesson.gen.jobId).toBe("job-1");
    expect(gotBody.lesson.classroom.scenes).toHaveLength(2);

    const progress = await api(
      `/v1/curriculum/dossiers/${dossierLesson}/nodes/U1/lessons/01/progress`,
      {
        method: "PUT",
        body: JSON.stringify({ page: 1, seen: [0, 1] }),
      },
    );
    expect(progress.status).toBe(200);
    expect((await progress.json()).progress.page).toBe(1);
    const reread = await api(
      `/v1/curriculum/dossiers/${dossierLesson}/nodes/U1/lessons/01`,
    );
    const rereadBody = await reread.json();
    expect(rereadBody.lesson.progress.page).toBe(1);
    expect(rereadBody.lesson.progress.seen).toEqual([0, 1]);
  }, 30_000);

  it("未通过锁后继；≥80% 且先修齐备才解锁", async () => {
    modelMode.grade = "fail";
    const failed = await api(
      `/v1/curriculum/dossiers/${dossierExam}/nodes/U1/exam/submit`,
      {
        method: "POST",
        body: JSON.stringify({
          answers: { Q1: "答", Q2: "答", Q3: "答" },
        }),
      },
    );
    expect(failed.status).toBe(200);
    const failedBody = await failed.json();
    expect(failedBody.result.passed).toBe(false);
    let project = await (await api(`/v1/curriculum/dossiers/${dossierExam}`)).json();
    expect(project.project.nodes.find((n: { id: string }) => n.id === "U2").status).toBe(
      "locked",
    );

    modelMode.grade = "pass";
    const passed = await api(
      `/v1/curriculum/dossiers/${dossierExam}/nodes/U1/exam/submit`,
      {
        method: "POST",
        body: JSON.stringify({
          answers: { Q1: "答", Q2: "答", Q3: "答" },
        }),
      },
    );
    expect(passed.status).toBe(200);
    const passedBody = await passed.json();
    expect(passedBody.result.passed).toBe(true);
    expect(passedBody.result.unlocked).toBe("U2");
    project = await (await api(`/v1/curriculum/dossiers/${dossierExam}`)).json();
    expect(project.project.nodes.find((n: { id: string }) => n.id === "U1").status).toBe(
      "mastered",
    );
    expect(project.project.nodes.find((n: { id: string }) => n.id === "U2").status).toBe(
      "learning",
    );
    modelMode.grade = "pass";
  });
});

describe("预算与导入", () => {
  it("并发预算只放行一笔，unknown 保留保守占额并计数", async () => {
    const budgetHome = await mkdtemp(path.join(tmpdir(), "reinlab-budget-"));
    try {
      const service = createModelService({
        kernelHome: budgetHome,
        secrets: { DEEPSEEK_API_KEY: "test-deepseek-key" },
        transport: modelTransport,
        probe: false,
      });
      const results = await Promise.allSettled([
        service.reserveBudget(A, { cny: 6 }),
        service.reserveBudget(A, { cny: 6 }),
      ]);
      const fulfilled = results.find((item) => item.status === "fulfilled");
      const rejected = results.find((item) => item.status === "rejected");
      expect(fulfilled?.status).toBe("fulfilled");
      expect(rejected?.status).toBe("rejected");
      if (rejected?.status === "rejected")
        expect((rejected.reason as { status?: number }).status).toBe(402);
      await service.settleBudget(
        (fulfilled as PromiseFulfilledResult<any>).value,
        { usageKnown: false },
      );
      const budget = await service.getBudget(A);
      expect(budget.usageKnown).toBe(false);
      expect(budget.unknownCalls).toBe(1);
      expect(budget.estUnknownCny).toBeGreaterThan(0);
      expect(budget.spentCny).toBe(0);
    } finally {
      await rm(budgetHome, { recursive: true, force: true });
    }
  });

  it.skipIf(!existsSync(path.resolve("demos/curriculum-v3/.data/p_9a3883ebb8.json")))(
    "导入中断后重跑沿原 UUID 补齐且不重复",
    async () => {
      const first = await importCurriculumV3({
        accountId: A,
        kernelHome: importHome,
        database,
      });
      expect(first.items.map((item) => item.status)).toEqual([
        "imported",
        "imported",
      ]);
      const sumerian = first.items[0];
      const stats = first.items[1];
      expect(sumerian.sourceId).toBe("p_9a3883ebb8");
      expect(stats.sourceId).toBe("p_1b5decc85c");
      const bindings = await admin.query(
        "select source_id,dossier_id,status from curriculum_import_binding where account_id=$1 order by source_id",
        [A],
      );
      expect(bindings.rows).toHaveLength(2);
      expect(bindings.rows.every((row) => row.status === "ready")).toBe(true);
      const project = await importStore.read(A, stats.dossierId);
      expect(project.id).toBe(stats.dossierId);
      expect(project.sourceId).toBe("p_1b5decc85c");
      expect(project.materials.length).toBe(20);
      expect(project.nodes.length).toBe(5);
      expect(project.syllabi.length).toBe(7);
      expect(project.checkpoints.length).toBe(1);
      const transcriptFile = importStore.transcriptPath(A, stats.dossierId);
      const lines = (await readFile(transcriptFile, "utf8"))
        .split(/\r?\n/)
        .filter(Boolean);
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]).projectId).toBe(stats.dossierId);
      const sumerianProject = await importStore.read(A, sumerian.dossierId);
      expect(sumerianProject.materials.length).toBe(16);
      expect(sumerianProject.nodes.length).toBe(5);
      expect(sumerianProject.learnerProfile).toBeTruthy();
      expect(sumerianProject.checkpoints).toHaveLength(0);

      // 模拟：JSON/JSONL 写完但 ready 之前中断；映射仍是 pending。
      await admin.query(
        "update curriculum_import_binding set status='pending' where account_id=$1 and source_id=$2",
        [A, sumerian.sourceId],
      );
      await admin.query(
        "update curriculum_import_binding set status='pending' where account_id=$1 and source_id=$2",
        [A, stats.sourceId],
      );
      await rm(importStore.curriculumPath(A, sumerian.dossierId), {
        force: true,
      });
      await truncate(importStore.transcriptPath(A, stats.dossierId), 0);

      const second = await importCurriculumV3({
        accountId: A,
        kernelHome: importHome,
        database,
      });
      expect(second.items.map((item) => item.status)).toEqual([
        "imported",
        "imported",
      ]);
      expect(second.items.map((item) => item.dossierId)).toEqual(
        first.items.map((item) => item.dossierId),
      );
      const restored = await importStore.read(A, stats.dossierId);
      expect(restored.materials.length).toBe(20);
      expect(
        (await readFile(importStore.transcriptPath(A, stats.dossierId), "utf8"))
          .split(/\r?\n/)
          .filter(Boolean),
      ).toHaveLength(1);
      const dossiers = await admin.query(
        "select count(*)::int n from dossier where account_id=$1 and id = any($2::uuid[])",
        [A, first.items.map((item) => item.dossierId)],
      );
      expect(dossiers.rows[0].n).toBe(2);

      const third = await importCurriculumV3({
        accountId: A,
        kernelHome: importHome,
        database,
      });
      expect(third.items.map((item) => item.status)).toEqual([
        "skipped",
        "skipped",
      ]);
      expect(third.items.map((item) => item.dossierId)).toEqual(
        first.items.map((item) => item.dossierId),
      );
    },
    30_000,
  );
});
