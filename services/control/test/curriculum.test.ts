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
import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { EvidencePackManifest, SwarmSnapshot } from "@reinlab/contracts";
import { configureArchiveStore, evidenceItemId, packKeyOf } from "../src/swarm/archive";
import { createAnchorService } from "../src/curriculum/anchors";
import { createApp } from "../src/api/app";
import { Database } from "../src/db/database";
import { applyMigrations } from "../src/db/migrate";
import { createCurriculumStore, type CurriculumStore } from "../src/curriculum/store";
import {
  createInitialProject,
  type CurriculumProject,
  type NodeLesson,
} from "../src/curriculum/types";
import { createModelService, type ModelService, type ModelTransport } from "../src/curriculum/models";
import { createCurriculumLearning } from "../src/curriculum/learning";
import {
  buildDiscoveryContract,
  buildSupplementContract,
  createCurriculumSwarm,
} from "../src/curriculum/swarm";
import {
  buildTeachingBrief,
  inferCognitiveProfile,
  mergeCognitivePatch,
} from "../src/curriculum/cognitive";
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
  if (system.includes("学习顾问")) {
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

describe("群研轮询（Swarm v2 契约消费）", () => {
  it("v2 轮询等待 archiveState 发布后直接消费 ContractResult，不重复签发也不调二次 LLM", async () => {
    const dossierId = randomUUID();
    await addDossier(dossierId, A, "curriculum", "Swarm v2 消费");
    const { runId, researchId } = await seedScout(dossierId, "running");
    const callsBefore = normalizeCalls;
    let archiveState: "pending" | "published" = "pending";
    let runState: "running" | "done" = "done";

    const service = createCurriculumSwarm({
      db: database,
      swarm: {
        snapshot: async () => ({
          ...swarmSnapshot({ runId, researchId, state: runState }),
          archiveState,
          contractResult: {
            runId,
            version: 1,
            reportRef: `/v1/swarm/runs/${runId}/report?version=1`,
            evidencePackRef: `/v1/swarm/runs/${runId}/evidence-packs/1`,
            data: {
              summary: "结构化交付完成",
              materials: [
                {
                  tempKey: "k1",
                  type: "textbook",
                  title: "Open Textbook",
                  source: "MIT",
                  url: "https://example.com/open.pdf",
                  status: "kept",
                  levelTag: "L1",
                },
              ],
            },
            gaps: [],
            schemaErrors: [],
            bindings: [],
          },
        }),
        createIntervention: async () => ({}),
      } as never,
      store,
      readManifest: async () => ({
        schemaVersion: 1,
        runId,
        dossierId: researchId,
        version: 1,
        freezeSeq: 1,
        createdAt: new Date().toISOString(),
        reportRef: `/v1/swarm/runs/${runId}/report?version=1`,
        items: [],
      }),
      background: false,
    });

    // archiveState=pending 时保持 running，不提前写 done
    await service.pollScout(A, dossierId);
    let project = await store.read(A, dossierId);
    expect(project.scout?.status).toBe("running");

    // 发布后一次性入库，且二次 pollScout 幂等
    archiveState = "published";
    await service.pollScout(A, dossierId);
    project = await store.read(A, dossierId);
    expect(project.scout?.status).toBe("done");
    expect(project.materials).toHaveLength(1);
    expect(project.materials[0]?.levelTag).toBe("L1");
    expect(normalizeCalls).toBe(callsBefore);

    await service.pollScout(A, dossierId);
    expect(normalizeCalls).toBe(callsBefore);
    service.stop();
  });

  it("终态缺少 ContractResult 时保留原 runId 并报错，不编造材料", async () => {
    const dossierId = randomUUID();
    await addDossier(dossierId, A, "curriculum", "v2 交付缺失");
    const { runId, researchId } = await seedScout(dossierId, "failed");
    const service = createCurriculumSwarm({
      db: database,
      swarm: {
        snapshot: async () => swarmSnapshot({ runId, researchId, state: "failed" }),
        createIntervention: async () => ({}),
      } as never,
      store,
      background: false,
    });
    await service.pollScout(A, dossierId);
    const project = await store.read(A, dossierId);
    expect(project.scout?.status).toBe("error");
    expect(project.scout?.error).toContain(runId);
    expect(project.scout?.swarm?.runId).toBe(runId);
    expect(project.materials).toHaveLength(0);
    service.stop();
  });

  it("实测 01→02→04 真实 Evidence Pack 落盘归档与零公网硬爬锚点读取", async () => {
    const dossierId = randomUUID();
    await addDossier(dossierId, A, "curriculum", "Swarm v2 实盘闭环");
    // 01: 写入并确认检索契约
    const confirmed = await api(`/v1/curriculum/dossiers/${dossierId}/contract`, {
      method: "PUT",
      body: JSON.stringify({
        confirm: true,
        contract: {
          subject: "概率论与测度基础",
          depth: "读懂文献",
          pathBias: "双轨并重",
          goal: "掌握测度空间、收敛定理与真实代码仿真",
          background: "具备微积分基础",
          queries: ["measure theory probability syllabus pdf"],
        },
      }),
    });
    expect(confirmed.status).toBe(200);

    // 02: 通过真实 dispatchDelegation 签发 SwarmContract v2（discovery）
    configureArchiveStore({ database, kernelHome });
    let activeSnap: SwarmSnapshot | null = null;
    const svc = createCurriculumSwarm({
      db: database,
      swarm: {
        createRun: async (client: pg.PoolClient, acct: string, rDossierId: string, q: string, opts?: { contract?: unknown }) => {
          const rid = randomUUID();
          await client.query(
            `insert into run(id,account_id,dossier_id,role_id,mode,request_id,state,budget_cny)
             values($1,$2,$3,'research-read','swarm',$4,'running',6)`,
            [rid, acct, rDossierId, randomUUID()],
          );
          await client.query(
            `insert into swarm_run(run_id,account_id,dossier_id,question,state,phase,round,plan_version,driver_version,contract)
             values($1,$2,$3,$4,'running','independent',1,1,2,$5)`,
            [rid, acct, rDossierId, q, JSON.stringify(opts?.contract ?? null)],
          );
          return { runId: rid, existing: false };
        },
        snapshot: async () => activeSnap,
        createIntervention: async () => ({}),
      } as never,
      store,
      background: false,
    });
    const started = await svc.startScout(A, dossierId);
    expect(started.scout?.status).toBe("running");
    expect(started.scout?.swarm?.driverVersion).toBe(2);
    const runId = started.scout!.swarm!.runId;
    const researchId = started.scout!.swarm!.dossierId;

    // 准备真实落盘的 Swarm v2 Evidence Pack（manifest.json + blobs/<sha256> + swarm_delivery published）
    const packKey = packKeyOf(researchId, runId, 1);
    const packDir = path.join(kernelHome, "swarm-data", A.toLowerCase(), packKey);
    const blobsDir = path.join(packDir, "blobs");
    await mkdir(blobsDir, { recursive: true });

    const writeBlob = async (content: string) => {
      const buf = Buffer.from(content, "utf8");
      const sha256 = createHash("sha256").update(buf).digest("hex");
      await writeFile(path.join(blobsDir, sha256), buf);
      return { sha256, bytes: buf.byteLength };
    };

    const pdfPrimary = await writeBlob("%PDF-1.4\n% minimal primary placeholder\n");
    const pdfToc = await writeBlob(
      JSON.stringify([{ id: "ch1", title: "Measure Spaces and Sigma-Algebras", page: 2 }]),
    );
    const pdfPages = await writeBlob(
      [
        JSON.stringify({ page: 1, text: "Title Page Copyright" }),
        JSON.stringify({
          page: 2,
          text: "Section 1.2 Measure Spaces\nLet mu := countably additive measure on sigma-algebra F.\nA probability space satisfies mu(Omega) = 1.",
        }),
      ].join("\n"),
    );

    const webContent = await writeBlob(
      "# Midterm Exam Measure Theory\nProve that every countable union of null sets has measure zero.\n",
    );
    const webHeadings = await writeBlob(
      JSON.stringify([{ id: "h1", title: "Midterm Exam Measure Theory", charOffset: 0 }]),
    );

    const vidTranscript = await writeBlob(
      JSON.stringify([
        { start: 15, end: 55, text: "Today we introduce sigma-algebras and measurable sets." },
        { start: 55, end: 105, text: "Countable additivity is the core axiom of probability spaces." },
      ]),
    );

    const repoMeta = await writeBlob(
      JSON.stringify({ canonicalRepo: "prob-lab/measure-sim", defaultBranch: "main", commitSha: "deadbeef1234" }),
    );
    const repoTree = await writeBlob(
      JSON.stringify({ entries: [{ path: "src/sigma_algebra.py", type: "blob" }] }),
    );
    const repoSnippets = await writeBlob(
      JSON.stringify([
        {
          path: "src/sigma_algebra.py",
          startLine: 12,
          endLine: 18,
          text: "def is_sigma_algebra(omega, family):\n    return frozenset() in family and omega in family\n",
        },
      ]),
    );

    const itemPdfId = evidenceItemId({
      runId,
      targetId: null,
      requirementId: "req_pdf_textbook",
      evidenceId: null,
      docId: null,
      probeId: "probe-pdf-1",
      kind: "direct_pdf",
      sha256: pdfPrimary.sha256,
    });
    const itemWebId = evidenceItemId({
      runId,
      targetId: null,
      requirementId: "req_exam_archive",
      evidenceId: null,
      docId: null,
      probeId: "probe-web-1",
      kind: "readable_webpage",
      sha256: webContent.sha256,
    });
    const itemVidId = evidenceItemId({
      runId,
      targetId: null,
      requirementId: "req_video_course",
      evidenceId: null,
      docId: null,
      probeId: "probe-vid-1",
      kind: "captioned_video",
      sha256: vidTranscript.sha256,
    });
    const itemRepoId = evidenceItemId({
      runId,
      targetId: null,
      requirementId: "req_git_repo",
      evidenceId: null,
      docId: null,
      probeId: "probe-repo-1",
      kind: "git_repo",
      sha256: repoMeta.sha256,
    });
    const now = new Date().toISOString();
    const manifest: EvidencePackManifest = {
      schemaVersion: 1,
      runId,
      dossierId: researchId,
      version: 1,
      freezeSeq: 5,
      createdAt: now,
      reportRef: `/v1/swarm/runs/${runId}/report?version=1`,
      items: [
        {
          itemId: itemPdfId,
          evidenceId: null,
          docId: null,
          probeId: "probe-pdf-1",
          targetId: null,
          requirementId: "req_pdf_textbook",
          kind: "direct_pdf" as const,
          sha256: pdfPrimary.sha256,
          mime: "application/pdf",
          bytes: pdfPrimary.bytes,
          sourceUrl: "https://prob.edu/notes-landing",
          finalUrl: "https://prob.edu/measure.pdf",
          landingUrl: "https://prob.edu/notes-landing",
          fetchedAt: now,
          measurements: { pages: 2, toc: [{ id: "ch1", title: "Measure Spaces and Sigma-Algebras", page: 2 }] },
          downloadUrl: `/v1/swarm/runs/${runId}/evidence-packs/1/items/${itemPdfId}`,
          sidecars: [
            { name: "toc" as const, sha256: pdfToc.sha256, bytes: pdfToc.bytes, mime: "application/json", downloadUrl: `/v1/swarm/runs/${runId}/evidence-packs/1/items/${itemPdfId}?sidecar=toc` },
            { name: "pages.jsonl" as const, sha256: pdfPages.sha256, bytes: pdfPages.bytes, mime: "application/x-ndjson", downloadUrl: `/v1/swarm/runs/${runId}/evidence-packs/1/items/${itemPdfId}?sidecar=pages.jsonl` },
          ],
        },
        {
          itemId: itemWebId,
          evidenceId: null,
          docId: null,
          probeId: "probe-web-1",
          targetId: null,
          requirementId: "req_exam_archive",
          kind: "readable_webpage" as const,
          sha256: webContent.sha256,
          mime: "text/markdown",
          bytes: webContent.bytes,
          sourceUrl: "https://prob.edu/exams/2025",
          finalUrl: "https://prob.edu/exams/2025",
          fetchedAt: now,
          measurements: { headings: [{ id: "h1", title: "Midterm Exam Measure Theory", charOffset: 0 }] },
          downloadUrl: `/v1/swarm/runs/${runId}/evidence-packs/1/items/${itemWebId}`,
          sidecars: [
            { name: "content.md" as const, sha256: webContent.sha256, bytes: webContent.bytes, mime: "text/markdown", downloadUrl: `/v1/swarm/runs/${runId}/evidence-packs/1/items/${itemWebId}?sidecar=content.md` },
            { name: "headings" as const, sha256: webHeadings.sha256, bytes: webHeadings.bytes, mime: "application/json", downloadUrl: `/v1/swarm/runs/${runId}/evidence-packs/1/items/${itemWebId}?sidecar=headings` },
          ],
        },
        {
          itemId: itemVidId,
          evidenceId: null,
          docId: null,
          probeId: "probe-vid-1",
          targetId: null,
          requirementId: "req_video_course",
          kind: "captioned_video" as const,
          sha256: vidTranscript.sha256,
          mime: "application/json",
          bytes: vidTranscript.bytes,
          sourceUrl: "https://www.youtube.com/watch?v=abcdefghijk",
          finalUrl: "https://www.youtube.com/watch?v=abcdefghijk",
          fetchedAt: now,
          measurements: { videoId: "abcdefghijk", cueCount: 2 },
          downloadUrl: `/v1/swarm/runs/${runId}/evidence-packs/1/items/${itemVidId}`,
          sidecars: [
            { name: "transcript" as const, sha256: vidTranscript.sha256, bytes: vidTranscript.bytes, mime: "application/json", downloadUrl: `/v1/swarm/runs/${runId}/evidence-packs/1/items/${itemVidId}?sidecar=transcript` },
          ],
        },
        {
          itemId: itemRepoId,
          evidenceId: null,
          docId: null,
          probeId: "probe-repo-1",
          targetId: null,
          requirementId: "req_git_repo",
          kind: "git_repo" as const,
          sha256: repoMeta.sha256,
          mime: "application/json",
          bytes: repoMeta.bytes,
          sourceUrl: "https://github.com/prob-lab/measure-sim",
          finalUrl: "https://github.com/prob-lab/measure-sim",
          fetchedAt: now,
          measurements: { canonicalRepo: "prob-lab/measure-sim", sourceFileCount: 1 },
          downloadUrl: `/v1/swarm/runs/${runId}/evidence-packs/1/items/${itemRepoId}`,
          sidecars: [
            { name: "meta" as const, sha256: repoMeta.sha256, bytes: repoMeta.bytes, mime: "application/json", downloadUrl: `/v1/swarm/runs/${runId}/evidence-packs/1/items/${itemRepoId}?sidecar=meta` },
            { name: "tree" as const, sha256: repoTree.sha256, bytes: repoTree.bytes, mime: "application/json", downloadUrl: `/v1/swarm/runs/${runId}/evidence-packs/1/items/${itemRepoId}?sidecar=tree` },
            { name: "snippets" as const, sha256: repoSnippets.sha256, bytes: repoSnippets.bytes, mime: "application/json", downloadUrl: `/v1/swarm/runs/${runId}/evidence-packs/1/items/${itemRepoId}?sidecar=snippets` },
          ],
        },
      ].sort((a, b) => a.itemId.localeCompare(b.itemId)),
    };
    await writeFile(path.join(packDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");

    const contractResult = {
      runId,
      version: 1,
      reportRef: `/v1/swarm/runs/${runId}/report?version=1`,
      evidencePackRef: `/v1/swarm/runs/${runId}/evidence-packs/1`,
      data: {
        summary: "已归档概率论教材 PDF、真题网页、公开课字幕与开源仿真仓库。",
        materials: [
          { tempKey: "k-pdf", type: "textbook", title: "Measure Theory Notes", source: "Prob.edu", url: "https://prob.edu/measure.pdf", landingUrl: "https://prob.edu/notes-landing", status: "kept", levelTag: "L2" },
          { tempKey: "k-exam", type: "exam_archive", title: "Midterm Exam 2025", source: "Prob.edu", url: "https://prob.edu/exams/2025", status: "kept", levelTag: "L2", hasSolutions: true },
          { tempKey: "k-vid", type: "video", title: "Sigma-Algebra Lecture", source: "YouTube", url: "https://www.youtube.com/watch?v=abcdefghijk", status: "kept", levelTag: "L1" },
          { tempKey: "k-repo", type: "github", title: "Measure Sim", source: "prob-lab/measure-sim", url: "https://github.com/prob-lab/measure-sim", status: "kept", levelTag: "L2" },
        ],
      },
      gaps: [],
      schemaErrors: [],
      bindings: [
        { pointer: "/materials/0", targetId: null, status: "verified" as const, evidenceIds: [], probeIds: ["probe-pdf-1"] },
        { pointer: "/materials/1", targetId: null, status: "verified" as const, evidenceIds: [], probeIds: ["probe-web-1"] },
        { pointer: "/materials/2", targetId: null, status: "verified" as const, evidenceIds: [], probeIds: ["probe-vid-1"] },
        { pointer: "/materials/3", targetId: null, status: "verified" as const, evidenceIds: [], probeIds: ["probe-repo-1"] },
      ],
    };

    // 写入真实 swarm_delivery 记录，供 archive.ts readManifest / openPackItem 校验
    await admin.query(
      `insert into swarm_delivery
         (account_id, run_id, version, freeze_seq, report, contract_result, content_hash, frozen, pack_key, junk_key, archive_state, published_at)
       values($1, $2, 1, 5, $3::jsonb, $4::jsonb, $5, $6::jsonb, $7, $8, 'published', now())`,
      [
        A,
        runId,
        JSON.stringify({ version: 1, state: "final", answer: "ok", verified: [], limits: [], disputed: [], unverified: [], negative: [], gaps: [], sources: [], updatedAt: now }),
        JSON.stringify(contractResult),
        "9".repeat(64),
        JSON.stringify({ manifest, claims: [], reviewIds: [], objects: [], junk: [], lanes: [], gapMatrix: { round: 1, seq: 5, cells: [], targetsExamined: 1, targetsMet: 1, targetsTotal: 1, primarySources: 4, classifiedSources: 4, unknownSources: 0, newEvidence: 4, failedProbes: {} } }),
        packKey,
        `junk/RSCH-${researchId}/${runId}`,
      ],
    );

    // 02: pollScout 使用真实默认 readManifest 消费 ContractResult 入库
    activeSnap = {
      ...swarmSnapshot({ runId, researchId, state: "done" }),
      archiveState: "published" as const,
      contractResult,
    };
    const after02 = await svc.pollScout(A, dossierId);
    expect(after02.scout?.status).toBe("done");
    expect(after02.materials).toHaveLength(4);
    expect(after02.materials.every((m) => !!m.evidencePack)).toBe(true);

    // 03→04: 挂载到 U1 并用默认真实 archive.ts openPackItem 抽取锚点（严禁公网 fetch / 子进程 exec）
    await store.mutate(A, dossierId, (p) => {
      p.nodes = [
        {
          id: "U1",
          title: "测度空间与 σ-代数",
          summary: "理解可数可加测度与概率空间公理",
          prerequisites: [],
          boundMaterials: p.materials.map((m) => m.id),
          materialScopes: {},
          objectives: ["验证 σ-代数与可数可加性"],
          status: "learning",
          lessons: [],
          lessonPlan: null,
          masteredAt: null,
        },
      ];
    });
    const realAnchors = createAnchorService({
      store,
      fetch: async () => {
        throw new Error("实盘命中本机 Evidence Pack 时禁止公网 fetch");
      },
      exec: async () => {
        throw new Error("实盘命中本机 Evidence Pack 时禁止调用外部进程");
      },
    });
    const pack = await realAnchors.extractNodeAnchors(A, dossierId, "U1", { force: true });
    expect(pack.textbookAnchors).toHaveLength(2);
    expect(pack.textbookAnchors[0]?.source).toBe("evidence_pack");
    expect(pack.textbookAnchors[0]?.pageRange).toEqual([2, 2]);
    expect(pack.textbookAnchors[0]?.verbatimExcerpt).toContain("countably additive measure");
    expect(pack.textbookAnchors[1]?.source).toBe("evidence_pack");
    expect(pack.textbookAnchors[1]?.sectionTitle).toBe("Midterm Exam Measure Theory");
    expect(pack.videoAnchors).toHaveLength(1);
    expect(pack.videoAnchors[0]?.source).toBe("evidence_pack");
    expect(pack.videoAnchors[0]?.transcriptSnippet).toContain("Countable additivity");
    expect(pack.repoAnchors).toHaveLength(1);
    expect(pack.repoAnchors[0]?.source).toBe("evidence_pack");
    expect(pack.repoAnchors[0]?.filePath).toBe("src/sigma_algebra.py");
    expect(pack.repoAnchors[0]?.lineRange[0]).toBe(12);
    svc.stop();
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

describe("认知画像与 v1.0 兼容", () => {
  it("v1.0 旧档案缺 cognitive 时归一化为 legacy 默认画像且不重写旧进度/材料/课堂/考试", async () => {
    const legacyId = randomUUID();
    await addDossier(legacyId, A, "curriculum", "旧版 v1.0 课程");
    const legacy = {
      id: legacyId,
      subject: "初等数论",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
      step: 4,
      schemaVersion: 1,
      revision: 3,
      clarify: {
        messages: [
          {
            role: "user",
            content: "想学初等数论",
            at: "2026-01-01T00:00:00.000Z",
          },
        ],
        ready: true,
      },
      searchContract: {
        depth: "读懂文献",
        pathBias: "双轨并重",
        goal: "能读懂初等数论",
        background: "学过整数与余数",
        constraints: "",
        targetUniversities: [],
        materialTypes: ["textbook"],
        queries: ["elementary number theory"],
      },
      contractConfirmed: true,
      scout: null,
      syllabi: [],
      materials: [
        {
          id: "M01",
          type: "textbook",
          title: "初等数论",
          source: "测试",
          url: "https://example.com/number-theory.pdf",
          needsUpload: false,
          status: "kept",
          reason: "主教材",
          excerpt: "正文片段：同余是余数相等的抽象。",
        },
      ],
      map: {
        title: "旧版地图",
        rationale: "保留",
        at: "2026-01-02T00:00:00.000Z",
      },
      nodes: [
        {
          id: "U1",
          title: "同余",
          summary: "理解同余",
          prerequisites: [],
          boundMaterials: ["M01"],
          materialScopes: { M01: "第一章" },
          objectives: ["能够解释同余"],
          status: "learning",
          lessons: [
            {
              no: "01",
              title: "余数与同余",
              points: ["余数"],
              anchor: "[M01] 第一章",
              requirement: "讲清余数与同余",
              gen: { status: "succeeded", jobId: "job-old" },
              classroom: {
                id: "c-old",
                stage: "stage-1",
                scenes: [{ title: "旧课堂第 1 页" }],
                fetchedAt: "2026-01-02T00:00:00.000Z",
                url: "https://example.com/classroom",
              },
              progress: {
                page: 1,
                seen: [0, 1],
                at: "2026-01-02T00:00:00.000Z",
              },
            },
          ],
          lessonPlan: { at: "2026-01-02T00:00:00.000Z" },
          masteredAt: null,
        },
      ],
      tutor: {},
      exams: {
        U1: {
          id: "E-old",
          at: "2026-01-02T00:00:00.000Z",
          calibratedDifficulty: "L2",
          calibrationNote: "旧卷",
          questions: [
            {
              id: "Q1",
              archetype: "concept_probe",
              sourceOrigin: "旧卷",
              difficultyTag: "L2",
              prompt: "什么是同余？",
              objectiveRefs: [1],
              materialRefs: ["M01"],
              rubric: [{ criterion: "要点", points: 10 }],
              max: 10,
              referenceAnswer: "余数相同",
            },
          ],
          attempts: [
            {
              at: "2026-01-02T00:00:00.000Z",
              examId: "E-old",
              answers: [{ id: "Q1", answer: "余数相同" }],
              results: [],
              total: 10,
              max: 10,
              ratio: 1,
              passed: true,
              threshold: 0.8,
            },
          ],
          unlocked: "U2",
        },
      },
      learnerProfile: {
        priorLevel: "beginner",
        priorSummary: "学过整数与余数",
        targetDepth: "读懂文献",
        calibratedDifficulty: "L2",
        preferredStyle: "platonic",
        masteredConcepts: ["余数"],
        recurringBlindSpots: [],
        manualNote: "",
        difficultyLocked: false,
        updatedAt: "2026-01-02T00:00:00.000Z",
      },
      checkpoints: [],
    };
    const file = store.curriculumPath(A, legacyId);
    await mkdir(path.dirname(file), { recursive: true });
    const serialized = JSON.stringify(legacy);
    await writeFile(file, serialized, "utf8");

    const response = await api(`/v1/curriculum/dossiers/${legacyId}`);
    expect(response.status).toBe(200);
    const body = await response.json();
    const project = body.project;
    expect(project.learnerProfile.cognitive).toMatchObject({
      source: "legacy",
      confirmed: false,
    });
    expect(project.learnerProfile.cognitive.tier).toBeTruthy();
    expect(project.learnerProfile.cognitive.mathCeiling).toBeTruthy();
    expect(project.learnerProfile.cognitive.version).toBeGreaterThanOrEqual(1);

    const node = project.nodes.find((item: { id: string }) => item.id === "U1");
    expect(node.status).toBe("learning");
    expect(node.lessons[0].gen.status).toBe("succeeded");
    expect(node.lessons[0].classroom.id).toBe("c-old");
    expect(node.lessons[0].progress).toMatchObject({ page: 1, seen: [0, 1] });
    expect(project.exams.U1.id).toBe("E-old");
    expect(project.exams.U1.unlocked).toBe("U2");
    expect(project.exams.U1.attempts[0].ratio).toBe(1);
    expect(project.materials[0].excerptPreview).toContain("正文片段");
    // 读取旧档不能触发磁盘重写。
    expect(await readFile(file, "utf8")).toBe(serialized);
  });

  it("初中生开课澄清推断 k12_junior / basic_algebra / concrete_first", async () => {
    const juniorId = randomUUID();
    await addDossier(juniorId, A, "curriculum", "初中生学同余");
    const response = await api(`/v1/curriculum/dossiers/${juniorId}/clarify`, {
      method: "POST",
      body: JSON.stringify({
        message: "我是初中生，刚学过简单方程，想弄懂同余是什么意思。",
      }),
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.project.learnerProfile.cognitive).toMatchObject({
      tier: "k12_junior",
      mathCeiling: "basic_algebra",
      explanationStyle: "concrete_first",
      confirmed: false,
    });
    const reread = await api(`/v1/curriculum/dossiers/${juniorId}`);
    const rereadBody = await reread.json();
    expect(rereadBody.project.learnerProfile.cognitive.tier).toBe("k12_junior");
    expect(rereadBody.project.learnerProfile.cognitive.mathCeiling).toBe(
      "basic_algebra",
    );
    expect(rereadBody.project.learnerProfile.cognitive.explanationStyle).toBe(
      "concrete_first",
    );

    // 文本线索识别覆盖各认知层级，默认回落大学本科。
    expect(inferCognitiveProfile({ textHint: "初一学生" }).tier).toBe("k12_junior");
    expect(inferCognitiveProfile({ textHint: "middle school" }).tier).toBe(
      "k12_junior",
    );
    expect(inferCognitiveProfile({ textHint: "高中生" }).tier).toBe("k12_senior");
    expect(inferCognitiveProfile({ textHint: "完全没学过，纯小白" }).tier).toBe(
      "general_zero",
    );
    expect(inferCognitiveProfile({ textHint: "我是程序员，想落地写项目" }).tier).toBe(
      "practitioner",
    );
    expect(inferCognitiveProfile({ textHint: "博士在读，要读论文发论文" }).tier).toBe(
      "researcher",
    );
    expect(inferCognitiveProfile({ textHint: "想系统学习一门学科" }).tier).toBe(
      "undergrad",
    );
  });

  it("PUT profile 持久化 confirmed 与 version 递增；后续 clarify 与 L1→L2 升档不改写已确认 tier", async () => {
    const id = randomUUID();
    await addDossier(id, A, "curriculum", "确认认知边界");
    await seedProject(A, id, "综合数学", (project) => {
      seedExamProject(project);
      project.exams.U1.calibratedDifficulty = "L1";
      project.learnerProfile = {
        priorLevel: "beginner",
        priorSummary: "初中基础",
        targetDepth: "读懂文献",
        calibratedDifficulty: "L1",
        preferredStyle: "platonic",
        masteredConcepts: [],
        recurringBlindSpots: [],
        manualNote: "",
        difficultyLocked: false,
        updatedAt: new Date().toISOString(),
      };
    });
    const before = await store.read(A, id);
    const beforeVersion = before.learnerProfile?.cognitive?.version ?? 1;
    expect(before.learnerProfile?.cognitive?.source).toBe("legacy");

    const updated = await api(`/v1/curriculum/dossiers/${id}/profile`, {
      method: "PUT",
      body: JSON.stringify({
        cognitive: { tier: "k12_junior", learningGoal: "看懂同余" },
      }),
    });
    expect(updated.status).toBe(200);
    const updatedBody = await updated.json();
    expect(updatedBody.learnerProfile.cognitive).toMatchObject({
      tier: "k12_junior",
      source: "explicit",
      confirmed: true,
      confidence: 1,
      mathCeiling: "basic_algebra",
      explanationStyle: "concrete_first",
      version: beforeVersion + 1,
    });
    expect(updatedBody.learnerProfile.cognitive.updatedAt).toBeTruthy();
    const onDisk = JSON.parse(
      await readFile(store.curriculumPath(A, id), "utf8"),
    );
    expect(onDisk.learnerProfile.cognitive.confirmed).toBe(true);
    expect(onDisk.learnerProfile.cognitive.version).toBe(beforeVersion + 1);

    const clarified = await api(`/v1/curriculum/dossiers/${id}/clarify`, {
      method: "POST",
      body: JSON.stringify({
        message: "其实我是高中生，想了解微积分和群论。",
      }),
    });
    expect(clarified.status).toBe(200);
    const clarifiedBody = await clarified.json();
    expect(clarifiedBody.project.learnerProfile.cognitive).toMatchObject({
      tier: "k12_junior",
      source: "explicit",
      confirmed: true,
      version: beforeVersion + 1,
      mathCeiling: "basic_algebra",
      explanationStyle: "concrete_first",
    });

    modelMode.grade = "pass";
    const submitted = await api(
      `/v1/curriculum/dossiers/${id}/nodes/U1/exam/submit`,
      {
        method: "POST",
        body: JSON.stringify({ answers: { Q1: "答", Q2: "答", Q3: "答" } }),
      },
    );
    expect(submitted.status).toBe(200);
    const submittedBody = await submitted.json();
    expect(submittedBody.result.passed).toBe(true);
    expect(submittedBody.result.ratio).toBeGreaterThanOrEqual(0.92);
    expect(submittedBody.project.learnerProfile.calibratedDifficulty).toBe("L2");
    expect(submittedBody.project.learnerProfile.cognitive.tier).toBe("k12_junior");
    expect(submittedBody.project.learnerProfile.cognitive.confirmed).toBe(true);
    expect(submittedBody.project.learnerProfile.cognitive.version).toBe(
      beforeVersion + 1,
    );

    // 显式合并的边界语义：tier 变更刷新未显式提供的默认字段。
    const base = inferCognitiveProfile({ textHint: "初中生" });
    const explicit = mergeCognitivePatch(
      base,
      { tier: "k12_senior" },
      { explicit: true },
    );
    expect(explicit).toMatchObject({
      tier: "k12_senior",
      source: "explicit",
      confirmed: true,
      confidence: 1,
      mathCeiling: "high_school",
      explanationStyle: "concrete_first",
      version: (base.version || 1) + 1,
    });
  });

  it("buildTeachingBrief 约束进入 buildMap/planLessons/openmaic.start/tutor/generateExam 与 swarm discovery/supplement", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "reinlab-cognitive-brief-"));
    try {
      const localStore = createCurriculumStore(dir);
      const localId = randomUUID();
      const project = createInitialProject(localId, "数论入门");
      project.step = 4;
      project.contractConfirmed = true;
      project.searchContract.goal = "理解同余的直观含义";
      project.searchContract.background = "初中生，刚学过简单方程";
      project.searchContract.queries = ["elementary number theory congruence"];
      project.materials = [
        {
          id: "M01",
          type: "textbook",
          title: "数论入门",
          source: "测试",
          url: "https://example.com/nt.pdf",
          needsUpload: false,
          status: "kept",
          reason: "主教材",
          excerpt: "同余：两个整数除以同一个数余数相同。",
        },
      ];
      project.nodes = [
        {
          id: "U1",
          title: "同余初步",
          summary: "从生活余数认识同余",
          prerequisites: [],
          boundMaterials: ["M01"],
          materialScopes: { M01: "第一章" },
          objectives: ["能够用时钟解释同余"],
          status: "learning",
          lessons: [],
          lessonPlan: null,
          masteredAt: null,
        },
      ];
      await localStore.write(A, localId, project, { expectedRevision: 0 });

      const calls: Array<{
        system: string;
        messages: Array<{ role: string; content: string }>;
      }> = [];
      const okResult = (content: unknown) => ({
        content,
        model: "test-model",
        provider: "test",
        usage: "unknown" as const,
      });
      const localModels = {
        callLLM: async (_accountId: string, opts: Record<string, unknown>) => {
          const system = String(opts?.system ?? "");
          const rawMessages = Array.isArray(opts?.messages)
            ? (opts.messages as Array<{ role?: unknown; content?: unknown }>)
            : [];
          const messages = rawMessages.map((message) => ({
            role: String(message?.role ?? ""),
            content: String(message?.content ?? ""),
          }));
          calls.push({ system, messages });
          if (system.includes("课程总设计师")) {
            return okResult({
              title: "数论入门地图",
              rationale: "从生活余数到同余记号",
              nodes: [1, 2, 3, 4].map((index) => ({
                id: `U${index}`,
                title: `单元 ${index}`,
                summary: `单元 ${index} 概览`,
                prerequisites: index === 1 ? [] : [`U${index - 1}`],
                boundMaterials: ["M01"],
                materialScopes: { M01: `第 ${index} 章` },
                objectives: ["能够解释核心概念"],
              })),
            });
          }
          if (system.includes("微课编导")) {
            return okResult({
              lessons: Array.from({ length: 12 }, (_, index) => ({
                no: String(index + 1).padStart(2, "0"),
                title: `第 ${index + 1} 节`,
                points: ["要点"],
                anchor: "[M01] 第一章",
                requirement: "先讲生活实例，再解释本节核心概念。",
              })),
            });
          }
          if (system.includes("伴学导师")) {
            return okResult("先看时钟上的余数，再记同余记号。");
          }
          if (system.includes("独立验收考官")) {
            return okResult({
              calibrationNote: "按初中认知层级命题，但考核目标不放水",
              questions: [0, 1, 2].map((index) => ({
                id: `Q${index + 1}`,
                archetype: [
                  "human_benchmark",
                  "concept_probe",
                  "applied_synthesis",
                ][index],
                sourceOrigin: "测试",
                difficultyTag: "L2",
                prompt: `题目 ${index + 1}`,
                objectiveRefs: [1],
                materialRefs: ["M01"],
                rubric: [{ criterion: "要点", points: 10 }],
                referenceAnswer: "参考答案",
              })),
            });
          }
          return okResult({});
        },
      } as unknown as ModelService;
      const localLearning = createCurriculumLearning({
        store: localStore,
        models: localModels,
      });

      await localLearning.updateProfile(A, localId, {
        cognitive: { tier: "k12_junior", learningGoal: "看懂同余" },
      });

      const findCall = (needle: string) => {
        const hit = [...calls]
          .reverse()
          .find(
            (call) =>
              call.system.includes(needle) ||
              call.messages.some((message) => message.content.includes(needle)),
          );
        expect(hit, `未找到包含 ${needle} 的模型调用`).toBeTruthy();
        return hit!;
      };

      await localLearning.buildMap(A, localId, { confirmReset: true });
      const mapCall = findCall("课程总设计师");
      const mapPrompt = mapCall.messages.map((m) => m.content).join("\n");
      expect(mapPrompt).toContain("认知层级：初中阶段");
      expect(mapPrompt).toContain("basic_algebra");
      expect(mapPrompt).toContain("concrete_first");
      expect(mapPrompt).toContain("起点与目标贴合认知边界");

      await localLearning.planLessons(A, localId, "U1");
      const planCall = findCall("微课编导");
      const planPrompt = planCall.messages.map((m) => m.content).join("\n");
      expect(planPrompt).toContain("认知层级：初中阶段");
      expect(planPrompt).toContain("basic_algebra");
      expect(planPrompt).toContain("concrete_first");
      expect(planPrompt).toContain("12 节课");

      let postedRequirement = "";
      const localOpenmaic = createOpenmaicService({
        store: localStore,
        background: false,
        fetch: async (_url, init) => {
          const payload = JSON.parse(String(init.body ?? "{}")) as {
            requirement?: string;
          };
          postedRequirement = String(payload.requirement ?? "");
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                success: true,
                jobId: "job-cognitive",
                status: "queued",
              }),
          };
        },
      });
      await localOpenmaic.start(A, localId, "U1", 1);
      localOpenmaic.stop();
      expect(postedRequirement).toContain("认知层级：初中阶段");
      expect(postedRequirement).toContain("basic_algebra");
      expect(postedRequirement).toContain("concrete_first");
      expect(postedRequirement).toContain("先生活实例后概念符号");
      expect(postedRequirement).toContain("严禁超纲证明");
      expect(postedRequirement).toContain("同余");

      await localLearning.tutor(A, localId, "U1", {
        message: "为什么时钟上的余数能帮助理解同余？",
        opId: "op-cognitive-brief",
      });
      const tutorCall = findCall("伴学导师");
      expect(tutorCall.system).toContain("认知层级：初中阶段");
      expect(tutorCall.system).toContain("basic_algebra");
      expect(tutorCall.system).toContain("concrete_first");
      expect(tutorCall.system).toContain("时钟");
      expect(tutorCall.system).toContain("群论");
      expect(tutorCall.system).toContain("同余");
      expect(tutorCall.system).toContain("白板绘制阶段");

      // 本条只验证认知画像约束是否进入命题/伴学等 prompt；buildMap 新建的 v2 节点
      // 默认是 dual_gate，这里按旧版 legacy 口径直接调用命题以隔离双门流程。
      await localStore.mutate(A, localId, (current) => {
        const u1 = current.nodes.find((item) => item.id === "U1");
        if (u1?.mastery) u1.mastery.policy = "legacy";
      });
      const examResult = await localLearning.generateExam(A, localId, "U1");
      expect(examResult.exam.questions).toHaveLength(3);
      const examCall = findCall("独立验收考官");
      const examPrompt = examCall.messages.map((m) => m.content).join("\n");
      expect(examPrompt).toContain("认知层级：初中阶段");
      expect(examPrompt).toContain("basic_algebra");
      expect(examPrompt).toContain("题面符合认知层级");
      expect(examPrompt).toContain("考核目标不放水");
      expect(examPrompt).toContain("同余");

      const saved = await localStore.read(A, localId);
      const brief = buildTeachingBrief(saved.learnerProfile, "classroom");
      expect(brief).toContain("初中阶段");
      expect(brief).toContain("basic_algebra");
      expect(brief).toContain("concrete_first");
      expect(brief).toContain("同余");
      expect(buildTeachingBrief(saved.learnerProfile, "scout")).toContain(
        "不能只找研究生或硬核本科教材",
      );

      const discovery = buildDiscoveryContract(saved);
      expect(discovery.question).toContain("系统入门与直观学习课程");
      expect(discovery.question).not.toContain("大学级系统课程");
      expect(discovery.question).toContain("初中阶段");
      expect(discovery.question).toContain("不能只找研究生或硬核本科教材");
      const context = discovery.context as Record<string, unknown>;
      expect(String(context.teachingBrief)).toContain("初中阶段");
      expect(String(context.background)).toContain("初中阶段");

      const supplement = buildSupplementContract(saved, {
        targetId: "U1",
        gapKind: "missing_prereq",
      });
      expect(supplement.question).toContain("初中阶段");
      expect(supplement.question).toContain("不能只找研究生或硬核本科教材");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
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
