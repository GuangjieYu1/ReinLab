import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildAuditContract,
  buildDiscoveryContract,
  buildSupplementContract,
  createCurriculumSwarm,
} from "../src/curriculum/swarm";
import { validateSwarmContract } from "../src/swarm/contract";
import type { EvidencePackManifest, SwarmContract, SwarmSnapshot } from "@reinlab/contracts";
import { createAnchorService } from "../src/curriculum/anchors";
import { createAnatomyService, sanitizeAnatomyHtml } from "../src/curriculum/anatomy";
import { createGameService, verifyGameHtml } from "../src/curriculum/game";
import { createCurriculumLearning, extractTutorAction, stripStreamingActionBlock } from "../src/curriculum/learning";
import { ensureLearnerProfile } from "../src/curriculum/types";
import { createOpenmaicService } from "../src/curriculum/openmaic";
import {
  buildLessonFingerprint,
  compileClassroomRequirement,
  validateManipulativeHtml,
} from "../src/curriculum/visual";
import { fetchSafePublicUrl } from "../src/curriculum/materials-intake";
import { buildDiscoveryContract } from "../src/curriculum/swarm";
import { createBackgroundProfiler, inferDisciplineLens } from "../src/curriculum/profiler";
import { createCurriculumStore, toPublicView } from "../src/curriculum/store";
import { answerTeachBack, startTeachBack } from "../src/curriculum/mastery";
import { completeRemediationPatch } from "../src/curriculum/remediation";
import {
  buildDrawioXml,
  extractStreamingWhiteboard,
  extractTutorWhiteboard,
  layoutWhiteboardSpec,
} from "../src/curriculum/whiteboard";
import type { ModelService } from "../src/curriculum/models";
import {
  createInitialProject,
  ensureLearnerProfile,
  type CurriculumProject,
} from "../src/curriculum/types";

const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";
const DOSSIER_ID = "22222222-2222-4222-8222-222222222222";

async function seedProject(dir: string, withExcerpt = true): Promise<{
  store: ReturnType<typeof createCurriculumStore>;
  project: CurriculumProject;
}> {
  const store = createCurriculumStore(dir);
  const project = createInitialProject(DOSSIER_ID, "证明写作与数论");
  project.materials = [
    {
      id: "M01",
      type: "textbook",
      title: "Book of Proof",
      source: "Richard Hammack",
      url: "https://example.com/book-of-proof.pdf",
      needsUpload: false,
      status: "kept",
      reason: "主教材",
      ...(withExcerpt
        ? {
            excerpt:
              "Chapter 2 Logic. A statement is a sentence that is either true or false. Quantifiers ∀ and ∃ do not commute.",
          }
        : {}),
    },
    {
      id: "M02",
      type: "github",
      title: "sagemath/sage",
      source: "GitHub",
      url: "https://github.com/sagemath/sage",
      needsUpload: false,
      status: "kept",
      reason: "参考仓库",
    },
  ];
  project.nodes = [
    {
      id: "U1",
      title: "证明写作与逻辑量词",
      summary: "掌握命题、全称与存在量词的顺序及否定。",
      prerequisites: [],
      boundMaterials: ["M01", "M02"],
      materialScopes: { M01: "Chapter 2 Logic" },
      objectives: ["辨别 ∀ε∃N 与 ∃N∀ε 的本质差异", "写出含量词命题的准确否定"],
      status: "learning",
      lessonPlan: { at: "2026-12-13T00:00:00Z" },
      masteredAt: null,
      lessons: [
        {
          no: "01",
          title: "命题、量词顺序与否定",
          points: ["命题定义", "量词交换为何不等价", "量词否定法则"],
          anchor: "[M01] Chapter 2 Logic",
          requirement: "讲透量词顺序差异与机械否定",
          gen: { status: "idle" },
          classroom: null,
          progress: { page: 0, seen: [] },
        },
      ],
    },
  ];
  await store.write(ACCOUNT_ID, DOSSIER_ID, project);
  return { store, project };
}

describe("curriculum whiteboard + anchor grounding", () => {
  it("extractTutorWhiteboard 区分无白板简单问答与自主白板蓝图并编译 draw.io XML", () => {
    const plain = extractTutorWhiteboard("σ-代数只需满足：含全集、对补集封闭、对可数并封闭。");
    expect(plain.whiteboard).toBeNull();
    expect(plain.reply).toContain("σ-代数");

    const withBoard = extractTutorWhiteboard(`
先抓住一句话：互换量词会改变变量之间的依赖关系。

\`\`\`whiteboard-json
{
  "title": "量词顺序依赖图",
  "reason": "用箭头直接看清 N 是否允许依赖 ε",
  "caption": "左侧每个 ε 可以挑自己的 N，右侧同一个 N 必须应付所有 ε",
  "nodes": [
    {"id":"a","shape":"rect","label":"∀ε > 0 → ∃N(ε)","x":60,"y":60,"w":200,"h":76,"color":"green"},
    {"id":"b","shape":"note","label":"∃N → ∀ε（过强，常崩溃）","x":340,"y":60,"w":220,"h":76,"color":"red","dashed":true}
  ],
  "edges": [
    {"from":"a","to":"b","label":"互换量词 ≠ 等价","color":"red","dashed":true}
  ]
}
\`\`\`
`);
    expect(withBoard.reply).toBe("先抓住一句话：互换量词会改变变量之间的依赖关系。");
    expect(withBoard.whiteboard).not.toBeNull();
    expect(withBoard.whiteboard?.nodes).toHaveLength(2);
    expect(withBoard.whiteboard?.edges).toHaveLength(1);
    expect(withBoard.whiteboard?.drawioXml).toContain("<mxfile");
    expect(withBoard.whiteboard?.drawioXml).toContain('math="1"');

    const xml = buildDrawioXml({
      title: "测试图",
      nodes: withBoard.whiteboard!.nodes,
      edges: withBoard.whiteboard!.edges,
    });
    expect(xml).toContain("mxGraphModel");
    expect(xml).toContain("量词顺序依赖图".length > 0 ? "测试图" : "");
  });

  it("layoutWhiteboardSpec 自动撑宽中文框并推开紧邻带标签节点，extractStreamingWhiteboard 增量解析流式节点", () => {
    const tightNodes = [
      { id: "f", shape: "rect" as const, label: "Follower：启动进入，有效心跳续期", x: 40, y: 120, w: 150, h: 60 },
      { id: "c", shape: "rect" as const, label: "Candidate：超时则 term 加一重选", x: 205, y: 120, w: 150, h: 60 },
    ];
    const tightEdges = [
      { from: "f", to: "c", label: "选举超时" },
      { from: "c", to: "f", label: "同任期心跳" },
    ];
    const laid = layoutWhiteboardSpec(tightNodes, tightEdges);
    expect(laid[0].w).toBeGreaterThan(180);
    // 推开后两框之间留出足够箭线标签间距，绝不重叠
    const gap = laid[1].x - (laid[0].x + laid[0].w);
    expect(gap).toBeGreaterThanOrEqual(80);

    // 模拟 SSE 流式尚未闭合的 whiteboard-json 片段
    const partial =
      '核心直觉看左边白板。\n```whiteboard-json\n{"title":"Raft 状态机","reason":"看清迁移条件","nodes":[{"id":"a","shape":"rect","label":"Follower","x":60,"y":60,"w":180,"h":70},{"id":"b","shape":"rect","label":"Candidate"';
    const snap = extractStreamingWhiteboard(partial, "wb-stream-1");
    expect(snap.prose).toBe("核心直觉看左边白板。");
    expect(snap.boardStarted).toBe(true);
    expect(snap.spec?.id).toBe("wb-stream-1");
    expect(snap.spec?.title).toBe("Raft 状态机");
    // 第一个完整节点已被提取，第二个未闭合对象不会崩
    expect(snap.spec?.nodes).toHaveLength(1);
    expect(snap.spec?.nodes[0]?.id).toBe("a");
  });

  it("GitHub 锚点过滤掉 conftest.py / README 等无关配置脚本", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "reinlab-anchor-filter-"));
    try {
      const { store } = await seedProject(dir);
      const anchors = createAnchorService({
        store,
        resolvePublicUrl: async (raw) => ({
          url: new URL(raw),
          addresses: [{ address: "93.184.216.34", family: 4 }],
        }),
        fetch: async (url) => {
          const s = url.toString();
          if (s === "https://api.github.com/repos/sagemath/sage") {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              finalUrl: s,
              body: Buffer.from(JSON.stringify({ default_branch: "main" })),
            };
          }
          if (s.includes("api.github.com/repos/sagemath/sage/git/trees")) {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              finalUrl: s,
              body: Buffer.from(
                JSON.stringify({
                  tree: [
                    { path: "conftest.py", type: "blob", size: 800 },
                    { path: "README.md", type: "blob", size: 1200 },
                    { path: "src/logic/quantifier_proof.py", type: "blob", size: 600 },
                  ],
                }),
              ),
            };
          }
          if (s.includes("quantifier_proof.py")) {
            return {
              status: 200,
              headers: { "content-type": "text/plain" },
              finalUrl: s,
              body: Buffer.from("def check_quantifier(eps):\n    return eps > 0\n"),
            };
          }
          return {
            status: 404,
            headers: {},
            finalUrl: s,
            body: Buffer.from("not found"),
          };
        },
      });

      const pack = await anchors.extractNodeAnchors(ACCOUNT_ID, DOSSIER_ID, "U1");
      expect(pack.repoAnchors.length).toBe(1);
      expect(pack.repoAnchors[0]?.filePath).toBe("src/logic/quantifier_proof.py");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("Swarm v2 三场景契约合法，01→02→04 消费 ContractResult 与 Evidence Pack 零公网硬爬", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "reinlab-swarm-v2-curr-"));
    try {
      const { store } = await seedProject(dir);
      await store.mutate(ACCOUNT_ID, DOSSIER_ID, (p) => {
        p.contractConfirmed = true;
        p.intake = {
          mode: "explore",
          motivation: "系统掌握证明基础与概率论",
          currentLevel: "微积分初步",
          targetLevel: "能独立读懂文献证明",
          themeScope: ["逻辑与证明", "数论与同余"],
          timeBudget: "每周 6 小时",
          probes: [{ q: "反证法", a: "不太熟", verdict: "shaky" }],
          updatedAt: new Date().toISOString(),
        };
      });

      const proj0 = await store.read(ACCOUNT_ID, DOSSIER_ID);
      const cDiscovery = validateSwarmContract(buildDiscoveryContract(proj0));
      expect(cDiscovery.version).toBe(2);
      expect(cDiscovery.mode).toBe("discovery");
      expect(cDiscovery.interactionPolicy).toBe("autonomous");
      expect(cDiscovery.targets?.map((t) => t.label)).toEqual(["逻辑与证明", "数论与同余"]);
      expect(cDiscovery.coverageDimensions.some((d) => d.id === "exam_archive")).toBe(true);

      const runId = "11111111-1111-4111-8111-111111111111";
      const auditRunId = "22222222-2222-4222-8222-222222222222";
      const suppRunId = "33333333-3333-4333-8333-333333333333";
      const researchId = "44444444-4444-4444-8444-444444444444";
      const dispatched: Array<{ mode: string; contract: SwarmContract }> = [];

      const itemPdf = "a".repeat(64);
      const itemWeb = "b".repeat(64);
      const itemVid = "c".repeat(64);
      const itemRepo = "d".repeat(64);

      const manifest: EvidencePackManifest = {
        schemaVersion: 1,
        runId,
        dossierId: researchId,
        version: 1,
        freezeSeq: 12,
        createdAt: new Date().toISOString(),
        reportRef: `/v1/swarm/runs/${runId}/report?version=1`,
        items: [
          {
            itemId: itemPdf,
            evidenceId: "ev-pdf",
            docId: null,
            probeId: "pr-pdf",
            targetId: "theme-1",
            requirementId: "req_pdf_textbook",
            kind: "direct_pdf",
            sha256: itemPdf,
            mime: "application/pdf",
            bytes: 12345,
            sourceUrl: "https://example.edu/book-landing",
            finalUrl: "https://example.edu/book.pdf",
            landingUrl: "https://example.edu/book-landing",
            fetchedAt: new Date().toISOString(),
            measurements: { pages: 12, toc: [{ id: "p1", title: "Quantifiers and Proofs", page: 2 }] },
            downloadUrl: `/v1/swarm/runs/${runId}/evidence-packs/1/items/${itemPdf}`,
          },
          {
            itemId: itemWeb,
            evidenceId: "ev-web",
            docId: null,
            probeId: "pr-web",
            targetId: "theme-1",
            requirementId: "req_exam_archive",
            kind: "readable_webpage",
            sha256: itemWeb,
            mime: "text/markdown",
            bytes: 2000,
            sourceUrl: "https://example.edu/exam-2025",
            finalUrl: "https://example.edu/exam-2025",
            fetchedAt: new Date().toISOString(),
            measurements: { headings: [{ id: "h1", title: "Midterm Exam Quantifiers", charOffset: 0 }] },
            downloadUrl: `/v1/swarm/runs/${runId}/evidence-packs/1/items/${itemWeb}`,
          },
          {
            itemId: itemVid,
            evidenceId: "ev-vid",
            docId: null,
            probeId: "pr-vid",
            targetId: "theme-1",
            requirementId: "req_video_course",
            kind: "captioned_video",
            sha256: itemVid,
            mime: "application/json",
            bytes: 800,
            sourceUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            finalUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            fetchedAt: new Date().toISOString(),
            measurements: { videoId: "dQw4w9WgXcQ", cueCount: 3 },
            downloadUrl: `/v1/swarm/runs/${runId}/evidence-packs/1/items/${itemVid}`,
          },
          {
            itemId: itemRepo,
            evidenceId: "ev-repo",
            docId: null,
            probeId: "pr-repo",
            targetId: "theme-2",
            requirementId: "req_git_repo",
            kind: "git_repo",
            sha256: itemRepo,
            mime: "application/json",
            bytes: 1200,
            sourceUrl: "https://github.com/sagemath/sage",
            finalUrl: "https://github.com/sagemath/sage",
            fetchedAt: new Date().toISOString(),
            measurements: { canonicalRepo: "sagemath/sage", sourceFileCount: 5 },
            downloadUrl: `/v1/swarm/runs/${runId}/evidence-packs/1/items/${itemRepo}`,
          },
        ],
      };

      const makeSnap = (rid: string, contract: SwarmContract, materials: unknown[], gaps: unknown[] = []): SwarmSnapshot => ({
        run: {
          id: rid,
          dossierId: researchId,
          question: contract.question,
          state: "done",
          phase: "cross",
          round: 2,
          planVersion: 1,
          driverVersion: 2,
          limits: { rounds: 4, minutes: 20 },
          used: { rounds: 2, activeMs: 1000, cost: { value: 0.2, known: true }, tokens: 1000 },
          members: { used: 3, max: 16 },
          startedAt: new Date().toISOString(),
          endedAt: new Date().toISOString(),
        },
        plan: null,
        members: [],
        tasks: [],
        routes: [],
        posts: [],
        claims: [],
        evidence: [],
        reviews: [],
        interventions: [],
        report: null,
        pendingApprovals: [],
        cursor: 10,
        contract,
        archiveState: "published",
        gapMatrix: {
          round: 2,
          seq: 10,
          cells: gaps as never,
          targetsExamined: 2,
          targetsMet: 1,
          targetsTotal: 2,
          primarySources: 4,
          classifiedSources: 4,
          unknownSources: 0,
          newEvidence: 4,
          failedProbes: {},
        },
        contractResult: {
          runId: rid,
          version: 1,
          reportRef: `/v1/swarm/runs/${rid}/report?version=1`,
          evidencePackRef: `/v1/swarm/runs/${rid}/evidence-packs/1`,
          data: {
            summary: "已核实名校大纲、直链 PDF、真题与开源代码仓。",
            perspectives: [{ name: "课程设计", note: "按 L1→L2 递进" }],
            syllabi: [{ university: "MIT", course: "18.100A", modules: ["Quantifiers", "Proofs"], url: "https://example.edu/syl" }],
            materials: materials as never,
            moduleAlignment: [{ moduleTitle: "量词与证明", levelTag: "L1", materialKeys: ["k-pdf", "k-exam"] }],
            knownPitfalls: [{ topic: "量词顺序", misconception: "误以为 ∀∃ 与 ∃∀ 等价", levelTag: "L1" }],
          },
          gaps: gaps as never,
          schemaErrors: [],
          bindings: [
            { pointer: "/materials/0", targetId: "theme-1", status: "verified", evidenceIds: ["ev-pdf"], probeIds: ["pr-pdf"] },
            { pointer: "/materials/1", targetId: "theme-1", status: "verified", evidenceIds: ["ev-web"], probeIds: ["pr-web"] },
            { pointer: "/materials/2", targetId: "theme-1", status: "verified", evidenceIds: ["ev-vid"], probeIds: ["pr-vid"] },
          ],
        },
      });

      let currentSnap: SwarmSnapshot | null = null;
      const fakeDb = {
        withAccountSnapshot: async (_a: string, fn: (c: { query: () => Promise<{ rows: unknown[] }> }) => Promise<unknown>) =>
          fn({ query: async () => ({ rows: [] }) }),
        withAccount: async (_a: string, fn: (c: { query: () => Promise<{ rows: unknown[] }> }) => Promise<unknown>) =>
          fn({ query: async () => ({ rows: [] }) }),
      };

      const swarmSvc = createCurriculumSwarm({
        db: fakeDb as never,
        swarm: {
          snapshot: async () => currentSnap,
          createIntervention: async () => ({}),
        } as never,
        store,
        background: false,
        readManifest: async () => manifest,
        dispatchContract: async (req) => {
          dispatched.push({ mode: req.contract.mode, contract: req.contract });
          const rid =
            req.contract.mode === "discovery"
              ? runId
              : req.contract.mode === "audit"
                ? auditRunId
                : suppRunId;
          return { delegationId: `del-${rid.slice(0, 4)}`, researchDossierId: researchId, runId: rid };
        },
      });

      // 1) discovery 签发 + 消费 ContractResult / bindings / GapMatrix
      await swarmSvc.startScout(ACCOUNT_ID, DOSSIER_ID);
      expect(dispatched[0]?.mode).toBe("discovery");
      currentSnap = makeSnap(
        runId,
        dispatched[0]!.contract,
        [
          {
            tempKey: "k-pdf",
            type: "textbook",
            title: "Book of Proof",
            source: "Hammack",
            url: "https://example.edu/book.pdf",
            landingUrl: "https://example.edu/book-landing",
            status: "kept",
            levelTag: "L1",
            targetIds: ["theme-1"],
          },
          {
            tempKey: "k-exam",
            type: "exam_archive",
            title: "MIT 18.100A Midterm Archive",
            source: "MIT OCW",
            url: "https://example.edu/exam-2025",
            status: "kept",
            levelTag: "L2",
            hasSolutions: true,
          },
          {
            tempKey: "k-vid",
            type: "video",
            title: "Logic Lecture 01",
            source: "YouTube",
            url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            status: "kept",
            levelTag: "L1",
          },
        ],
        [
          {
            targetId: "U1",
            dimensionId: "code_corpus",
            required: 1,
            verified: 0,
            assets: [],
            state: "open",
            reasons: ["缺少开源代码仓"],
          },
        ],
      );
      const afterDiscovery = await swarmSvc.pollScout(ACCOUNT_ID, DOSSIER_ID);
      expect(afterDiscovery.scout?.status).toBe("done");
      expect(afterDiscovery.scout?.gaps?.[0]?.suggestedGapKind).toBe("missing_code");
      expect(afterDiscovery.scout?.knownPitfalls?.[0]?.topic).toBe("量词顺序");
      expect(afterDiscovery.materials[0]?.landingUrl).toBe("https://example.edu/book-landing");
      expect(afterDiscovery.materials[0]?.assetId).toBe(itemPdf);
      expect(afterDiscovery.materials[0]?.probeStatus).toBe("passed");
      expect(afterDiscovery.materials[0]?.tocDigest).toContain("Quantifiers and Proofs");
      expect(afterDiscovery.materials[1]?.type).toBe("exam_archive");
      expect(afterDiscovery.materials[1]?.hasSolutions).toBe(true);

      // 2) audit 复检深挖
      const auditContractCheck = buildAuditContract(await store.read(ACCOUNT_ID, DOSSIER_ID), ["M01"]);
      expect(auditContractCheck.mode).toBe("audit");
      expect(auditContractCheck.targets?.[0]?.targetId).toBe("M01");

      await swarmSvc.auditMaterials(ACCOUNT_ID, DOSSIER_ID, { materialIds: ["M01"] });
      currentSnap = makeSnap(auditRunId, dispatched[1]!.contract, [
        {
          tempKey: "M01",
          type: "textbook",
          title: "Book of Proof",
          source: "Hammack",
          url: "https://example.edu/book.pdf",
          landingUrl: "https://example.edu/book-landing",
          status: "kept",
          targetIds: ["M01"],
          probeStatus: "passed",
          probeDetail: "1-hop PDF verified",
          assetId: itemPdf,
        },
      ]);
      const afterAudit = await swarmSvc.pollScout(ACCOUNT_ID, DOSSIER_ID);
      expect(afterAudit.materials.find((m) => m.id === "M01")?.probeDetail).toBe("1-hop PDF verified");

      // 3) supplement 单缺口补件，自动挂载到 U1
      const suppContractCheck = buildSupplementContract(await store.read(ACCOUNT_ID, DOSSIER_ID), {
        targetId: "U1",
        gapKind: "missing_code",
      });
      expect(suppContractCheck.mode).toBe("supplement");
      expect(suppContractCheck.targets?.[0]?.targetId).toBe("U1");

      await swarmSvc.supplementGap(ACCOUNT_ID, DOSSIER_ID, {
        targetId: "U1",
        gapKind: "missing_code",
        reason: "补开源证明验证仓",
      });
      currentSnap = makeSnap(suppRunId, dispatched[2]!.contract, [
        {
          tempKey: "k-repo",
          type: "github",
          title: "SageMath Proofs",
          source: "sagemath/sage",
          url: "https://github.com/sagemath/sage",
          status: "kept",
          targetIds: ["U1"],
          assetId: itemRepo,
        },
      ]);
      const afterSupp = await swarmSvc.pollScout(ACCOUNT_ID, DOSSIER_ID);
      const repoMat = afterSupp.materials.find((m) => m.type === "github");
      expect(repoMat).toBeTruthy();
      expect(afterSupp.nodes.find((n) => n.id === "U1")?.boundMaterials).toContain(repoMat!.id);

      // 绑定所有 4 份材料到 U1 并调用 04 anchors.ts：验证 4 种 sidecar 全部命中本机快照，零公网抓取
      await store.mutate(ACCOUNT_ID, DOSSIER_ID, (p) => {
        const u1 = p.nodes.find((n) => n.id === "U1")!;
        u1.boundMaterials = p.materials.map((m) => m.id);
        u1.anchors = null;
      });

      const sidecars: Record<string, string> = {
        [`${itemPdf}:toc`]: JSON.stringify([{ id: "p2", title: "Quantifiers and Proofs", page: 2 }]),
        [`${itemPdf}:pages.jsonl`]: [
          JSON.stringify({ page: 1, text: "Cover Page Copyright" }),
          JSON.stringify({ page: 2, text: "Chapter 2 Quantifiers\nLet eps := tolerance > 0.\nFor every eps there exists N such that proof holds." }),
        ].join("\n"),
        [`${itemWeb}:content.md`]: "# Midterm Exam Quantifiers\nShow that quantifier order matters in proof by contradiction.\n",
        [`${itemWeb}:headings`]: JSON.stringify([{ id: "h1", title: "Midterm Exam Quantifiers", charOffset: 0 }]),
        [`${itemVid}:transcript`]: JSON.stringify([
          { start: 10, end: 50, text: "Welcome to logic and quantifiers." },
          { start: 50, end: 110, text: "Let us construct a counterexample to reversing quantifiers." },
        ]),
        [`${itemRepo}:meta`]: JSON.stringify({ canonicalRepo: "sagemath/sage", defaultBranch: "main", commitSha: "abc1234" }),
        [`${itemRepo}:tree`]: JSON.stringify({ entries: [{ path: "src/quantifier.py", type: "blob" }] }),
        [`${itemRepo}:snippets`]: JSON.stringify([
          { path: "src/quantifier.py", startLine: 10, endLine: 15, text: "def verify_quantifier(eps):\n    return eps > 0\n" },
        ]),
      };

      const anchors = createAnchorService({
        store,
        evidencePack: {
          readManifest: async () => manifest,
          readSidecarText: async (_key, itemId, sidecar) => sidecars[`${itemId}:${sidecar}`] ?? null,
        },
        fetch: async () => {
          throw new Error("命中 Evidence Pack 时不应触发公网 fetch");
        },
        exec: async () => {
          throw new Error("命中 Evidence Pack 时不应调用 pdftotext/yt-dlp");
        },
      });

      const pack = await anchors.extractNodeAnchors(ACCOUNT_ID, DOSSIER_ID, "U1", { force: true });
      expect(pack.textbookAnchors.length).toBe(2);
      expect(pack.textbookAnchors[0]?.source).toBe("evidence_pack");
      expect(pack.textbookAnchors[0]?.pageRange).toEqual([2, 2]);
      expect(pack.textbookAnchors[0]?.verbatimExcerpt).toContain("For every eps");
      expect(pack.textbookAnchors[1]?.source).toBe("evidence_pack");
      expect(pack.textbookAnchors[1]?.sectionTitle).toBe("Midterm Exam Quantifiers");
      expect(pack.videoAnchors.length).toBe(1);
      expect(pack.videoAnchors[0]?.source).toBe("evidence_pack");
      expect(pack.videoAnchors[0]?.startSec).toBe(10);
      expect(pack.repoAnchors.length).toBe(1);
      expect(pack.repoAnchors[0]?.source).toBe("evidence_pack");
      expect(pack.repoAnchors[0]?.filePath).toBe("src/quantifier.py");
      expect(pack.repoAnchors[0]?.lineRange[0]).toBe(10);
      expect(pack.repoAnchors[0]?.url).toContain("abc1234/src/quantifier.py#L10-");

      swarmSvc.stop();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("伴学 tutor 支持 AI 自主决定是否拉起白板并持久化落盘", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "reinlab-tutor-wb-"));
    try {
      const { store } = await seedProject(dir);
      let callCount = 0;
      const models = {
        callLLM: async (_accountId: string, opts: { preferStrong?: boolean }) => {
          callCount += 1;
          expect(opts.preferStrong).toBe(true);
          if (callCount === 1) {
            return {
              content: "简单回答：命题是有明确真假值的陈述句。",
              model: "codex/gpt-6.2-sol",
              provider: "magpie",
              usage: "unknown" as const,
            };
          }
          return {
            content:
              '看右侧白板就能秒懂为什么量词顺序不能换。\n```whiteboard-json\n{"title":"量词依赖对照","reason":"直观区分依赖方向","nodes":[{"id":"n1","shape":"rect","label":"∀ε ∃N(ε)","x":60,"y":60,"w":180,"h":70,"color":"green"},{"id":"n2","shape":"rect","label":"∃N ∀ε","x":320,"y":60,"w":180,"h":70,"color":"red"}],"edges":[{"from":"n1","to":"n2","label":"不等价","color":"red","dashed":true}]}\n```',
            model: "codex/gpt-6.2-sol",
            provider: "magpie",
            usage: "unknown" as const,
          };
        },
      } as unknown as ModelService;

      const learning = createCurriculumLearning({ store, models });

      const r1 = await learning.tutor(ACCOUNT_ID, DOSSIER_ID, "U1", {
        message: "什么是命题？一句话答",
        opId: "op-plain-1",
      });
      expect(r1.whiteboard).toBeNull();
      expect(r1.reply).toContain("真假值");

      const r2 = await learning.tutor(ACCOUNT_ID, DOSSIER_ID, "U1", {
        message: "帮我画个图解释为什么 ∀ε∃N 和 ∃N∀ε 不等价",
        opId: "op-wb-2",
      });
      expect(r2.whiteboard).not.toBeNull();
      expect(r2.whiteboard?.title).toBe("量词依赖对照");
      expect(r2.reply).not.toContain("whiteboard-json");

      // 重读磁盘确认 whiteboard 持久化完整
      const saved = await store.read(ACCOUNT_ID, DOSSIER_ID);
      const turns = saved.tutor.U1 ?? [];
      expect(turns[turns.length - 1]?.whiteboard?.title).toBe("量词依赖对照");

      // 同 opId 幂等重放也保留 whiteboard
      const replayed = await learning.tutor(ACCOUNT_ID, DOSSIER_ID, "U1", {
        message: "帮我画个图解释为什么 ∀ε∃N 和 ∃N∀ε 不等价",
        opId: "op-wb-2",
      });
      expect(replayed.whiteboard?.title).toBe("量词依赖对照");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("OpenMAIC 启动生成微课时自动把真实教材锚点塞进 pdfContent.text", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "reinlab-openmaic-anchor-"));
    try {
      const { store } = await seedProject(dir, false);
      let postedBody: Record<string, unknown> | null = null;
      const openmaic = createOpenmaicService({
        store,
        background: false,
        anchors: {
          extractNodeAnchors: async () => ({
            nodeId: "U1",
            extractedAt: "2026-12-14T00:00:00Z",
            textbookAnchors: [
              {
                id: "tb_m01_ch2",
                materialId: "M01",
                sourceTitle: "Book of Proof",
                url: "https://example.com/book-of-proof.pdf",
                sectionTitle: "Chapter 2 Logic",
                pageRange: [35, 42],
                verbatimExcerpt: "Theorem 2.1: Negating quantifiers flips ∀ and ∃.",
                symbolTable: {},
              },
            ],
            videoAnchors: [],
            repoAnchors: [],
            warnings: [],
          }),
        },
        fetch: async (_url, init) => {
          postedBody = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ success: true, jobId: "job-1", status: "queued" }),
          };
        },
      });

      const gen = await openmaic.start(ACCOUNT_ID, DOSSIER_ID, "U1", 1);
      expect(gen.status).toBe("queued");
      const pdfContent = postedBody?.pdfContent as { text?: string } | undefined;
      expect(pdfContent?.text).toContain("Book of Proof");
      expect(pdfContent?.text).toContain("Theorem 2.1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("inferDisciplineLens 自动匹配 5 类学科魂，Hermes 后台侧写正确提炼并合并画像", async () => {
    expect(inferDisciplineLens("数理统计与概率论").id).toBe("math_formal");
    expect(inferDisciplineLens("分布式系统与 Raft 共识").id).toBe("cs_systems");
    expect(inferDisciplineLens("分子细胞生物学与基因调控").id).toBe("life_natural");
    expect(inferDisciplineLens("古苏美尔语").id).toBe("humanities_lang");
    expect(inferDisciplineLens("宏观经济学与货币政策传导").id).toBe("social_econ");

    const dir = await mkdtemp(path.join(tmpdir(), "reinlab-hermes-prof-"));
    try {
      const { store } = await seedProject(dir);
      await store.appendTranscript(ACCOUNT_ID, DOSSIER_ID, {
        ts: "2026-12-15T00:00:00Z",
        nodeId: "U1",
        userMsg: "用图画一下 ∀ε∃N 为什么不能换顺序",
        aiReply: "互换量词会改变变量依赖方向。",
      });
      await store.mutate(ACCOUNT_ID, DOSSIER_ID, (p) => {
        ensureLearnerProfile(p).recurringBlindSpots = ["量词交换"];
      });
      const models = {
        callLLM: async () => ({
          content: {
            cognitiveStyleAdd: ["偏爱图示优先", "喜欢边界反例"],
            masteredAdd: ["量词顺序依赖"],
            blindSpotAdd: ["存在量词作用域"],
            blindSpotResolved: ["量词交换"],
            recentInsight: "通过依赖箭头彻底分清 ∀ε∃N 与 ∃N∀ε",
            profilerNote: "图示驱动型学习者，适合直接上反例与结构图。",
          },
          model: "opencode-go/deepseek-v4.1-flash",
          provider: "opencode-go",
          usage: "unknown" as const,
        }),
      } as unknown as ModelService;

      const profiler = createBackgroundProfiler({ store, models });
      const res = await profiler.distillNow(ACCOUNT_ID, DOSSIER_ID, { force: true });
      expect(res.updated).toBe(true);
      expect(res.learnerProfile.disciplineLens?.id).toBe("math_formal");
      expect(res.learnerProfile.cognitiveStyle).toContain("偏爱图示优先");
      expect(res.learnerProfile.recurringBlindSpots).not.toContain("量词交换");
      expect(res.learnerProfile.recurringBlindSpots).toContain("存在量词作用域");
      expect(res.learnerProfile.recentInsights?.[0]).toContain("依赖箭头");
      expect(res.learnerProfile.profilerNote).toContain("图示驱动");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("Anatomy 原理剖面机净化外链、隔离全局作用域并持久化到单元与对应伴学轮次", async () => {
    const cleaned = sanitizeAnatomyHtml(
      '<!doctype html><html><head><script src="https://cdn.example.com/bad.js"></script></head><body><svg></svg><script>const top=1;</script></body></html>',
    );
    expect(cleaned).not.toContain("cdn.example.com");
    expect(cleaned).toContain("(() => {");
    expect(cleaned).toContain("const top=1;");

    const dir = await mkdtemp(path.join(tmpdir(), "reinlab-anatomy-"));
    try {
      const { store } = await seedProject(dir);
      const turnAt = "2026-12-15T01:00:00Z";
      await store.mutate(ACCOUNT_ID, DOSSIER_ID, (p) => {
        p.tutor.U1 = [
          { role: "assistant", content: "测试批注", at: turnAt },
        ];
      });
      const models = {
        callLLM: async (_accountId: string, opts: { onDelta?: (chunk: string) => void }) => {
          const part1 = '```json\n{"title":"量词依赖机械联杆台","metaphor":"双滑轨依赖联杆仪","controlsHint":"拖动 ε 滑块观察 N 指针如何随动"}\n```\n';
          const part2 = '```html\n<!doctype html><html><body><svg viewBox="0 0 600 400"><rect x="10" y="10" width="120" height="80"/></svg>';
          const part3 = '<script>const slider = document.querySelector("input"); console.log(slider);</script></body></html>\n```';
          opts.onDelta?.(part1);
          opts.onDelta?.(part2);
          opts.onDelta?.(part3);
          return {
            content: part1 + part2 + part3,
            model: "codex/gpt-6.2-sol",
            provider: "magpie",
            usage: "unknown" as const,
          };
        },
      } as unknown as ModelService;

      const stages: string[] = [];
      const anatomy = createAnatomyService({ store, models });
      const res = await anatomy.generate(
        ACCOUNT_ID,
        DOSSIER_ID,
        "U1",
        {
          concept: "量词顺序依赖",
          turnAt,
        },
        {
          onProgress: (ev) => stages.push(ev.stage),
        },
      );
      expect(res.artifact.title).toBe("量词依赖机械联杆台");
      expect(res.artifact.html).toContain("<svg");
      expect(stages).toContain("metaphor");
      expect(stages).toContain("geometry");
      expect(stages).toContain("interactive");
      expect(stages).toContain("sanitize");

      const saved = await store.read(ACCOUNT_ID, DOSSIER_ID);
      expect(saved.anatomies?.U1).toHaveLength(1);
      expect(saved.tutor.U1?.[0]?.anatomy?.id).toBe(res.artifact.id);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("Game-Anything 实战关卡执行 6 项 ga verify（拦截语法错）并自动 1 轮修复落盘", async () => {
    const bad = verifyGameHtml(
      '<!doctype html><html><body><svg></svg><button>run</button><script>const broken = {;</script></body></html>',
    );
    expect(bad.passed).toBe(false);
    expect(bad.checks.find((c) => c.id === "js_syntax")?.ok).toBe(false);

    const dir = await mkdtemp(path.join(tmpdir(), "reinlab-game-"));
    try {
      const { store } = await seedProject(dir);
      let callCount = 0;
      const models = {
        callLLM: async (_accountId: string, opts: { onDelta?: (chunk: string) => void }) => {
          callCount += 1;
          if (callCount === 1) {
            const brokenPart1 = '```json\n{"title":"公理装配厂","tagline":"亲手闭合集合族","mechanic":"点击子集拼装满足补集与并集封闭","objective":"完成 3 关闭包挑战"}\n```\n';
            const brokenPart2 = '```html\n<!doctype html><html><body><svg viewBox="0 0 600 400"></svg><button id="go">通关</button><button id="rst">重开</button><script>const oops = [;</script></body></html>\n```';
            opts.onDelta?.(brokenPart1);
            opts.onDelta?.(brokenPart2);
            return {
              content: brokenPart1 + brokenPart2,
              model: "codex/gpt-6.2-sol",
              provider: "magpie",
              usage: "unknown" as const,
            };
          }
          const fixed = [
            '```json',
            '{"title":"公理装配厂","tagline":"亲手闭合集合族","mechanic":"点击子集拼装满足补集与并集封闭","objective":"完成 3 关闭包挑战"}',
            '```',
            '```html',
            '<!doctype html><html><body><svg viewBox="0 0 600 400"><rect x="10" y="10" width="120" height="80"/></svg><button id="go">提交</button><button id="rst">重开</button><script>(() => { const state = { win: false, lose: false }; document.getElementById("rst").addEventListener("click", () => { state.win = false; }); document.getElementById("go").addEventListener("click", () => { state.win = true; window.parent.postMessage({ type: "reinlab:game-result", status: "win", score: 3, maxScore: 3 }, "*"); }); })();</script></body></html>',
            '```',
          ].join("\n");
          return {
            content: fixed,
            model: "codex/gpt-6.2-sol",
            provider: "magpie",
            usage: "unknown" as const,
          };
        },
      } as unknown as ModelService;

      const stages: string[] = [];
      const gameSvc = createGameService({ store, models });
      const res = await gameSvc.generate(ACCOUNT_ID, DOSSIER_ID, "U1", {}, {
        onProgress: (ev) => stages.push(ev.stage),
      });
      expect(callCount).toBe(2);
      expect(res.artifact.verify.passed).toBe(true);
      expect(res.artifact.verify.score).toBe(6);
      expect(res.artifact.verify.repaired).toBe(true);
      expect(res.artifact.html).toContain("reinlab:game-ready");
      expect(stages).toContain("design");
      expect(stages).toContain("verify");

      const saved = await store.read(ACCOUNT_ID, DOSSIER_ID);
      expect(saved.games?.U1).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

import {
  applyBehaviorEvent,
  classifyUserTurn,
  observeTurn,
  planNudge,
  planTeaching,
} from "../src/curriculum/director";

describe("teaching director", () => {
  const baseProfile = () =>
    ensureLearnerProfile(createInitialProject(DOSSIER_ID, "Raft"));

  it("连续两次没懂：提示升级、换直给讲法并倾向白板；接住后退回 H1；高掌握连续接住推荐闯关", () => {
    const profile = baseProfile();
    const ask = "你觉得多数派为什么是 3？";
    let sig = classifyUserTurn("还是不懂", ask);
    expect(sig.confusion).toBe(true);
    let obs = observeTurn(profile, "U1", sig, "2026-12-16T00:00:00Z");
    profile.behavior = obs.behavior;
    profile.hintLevelByNode = { U1: obs.hintLevel };
    sig = classifyUserTurn("没看懂啥意思", ask);
    obs = observeTurn(profile, "U1", sig, "2026-12-16T00:01:00Z");
    const stuck = planTeaching({
      sig, hintLevel: obs.hintLevel, mastery: obs.mastery, priorLevel: "beginner",
      behavior: obs.behavior, override: {}, hasHistory: true, anatomyCount: 0, gameCount: 0, concept: "多数派",
    });
    expect(obs.hintLevel).toBe(3);
    expect(stuck.persona).toBe("direct");
    expect(stuck.whiteboard).toBe("encourage");
    expect(stuck.tone).toBe("encourage");

    profile.behavior = obs.behavior;
    profile.hintLevelByNode = { U1: obs.hintLevel };
    profile.bktMastery = { U1: 0.8 };
    sig = classifyUserTurn("因为 5 个节点里过半就是 3 个，两个多数派一定相交", ask);
    expect(sig.takeUp).toBe(true);
    obs = observeTurn(profile, "U1", sig, "2026-12-16T00:02:00Z");
    expect(obs.hintLevel).toBe(1);
    profile.behavior = obs.behavior;
    sig = classifyUserTurn("任期更大的那方会让旧 Leader 退回 Follower", "那分区恢复后会怎样？");
    obs = observeTurn(profile, "U1", sig, "2026-12-16T00:03:00Z");
    const strong = planTeaching({
      sig, hintLevel: obs.hintLevel, mastery: obs.mastery, priorLevel: "beginner",
      behavior: obs.behavior, override: {}, hasHistory: true, anatomyCount: 0, gameCount: 0, concept: "多数派",
    });
    expect(strong.persona).toBe("drill");
    expect(strong.suggest?.tool).toBe("game");

    const forced = planTeaching({
      sig, hintLevel: 1, mastery: 0.5, priorLevel: "beginner",
      behavior: obs.behavior, override: { persona: "platonic", forceWhiteboard: true },
      hasHistory: true, anatomyCount: 0, gameCount: 0, concept: "",
    });
    expect(forced.persona).toBe("platonic");
    expect(forced.whiteboard).toBe("force");
    expect(forced.override).toBe(true);
  });

  it("主动询问：停留够久才开口，两次关掉后静音", () => {
    const profile = baseProfile();
    const now = new Date("2026-12-16T01:00:00Z");
    const short = planNudge({ behavior: { ...(profile.behavior as any) } as any, dwellSec: 60, now, pageTitle: "", points: [] });
    expect(short.speak).toBe(false);
    applyBehaviorEvent(profile, { kind: "nudge_shown", nodeId: "U1", at: "2026-12-16T00:50:00Z" });
    applyBehaviorEvent(profile, { kind: "nudge_dismissed", nodeId: "U1", at: "2026-12-16T00:51:00Z" });
    applyBehaviorEvent(profile, { kind: "nudge_dismissed", nodeId: "U1", at: "2026-12-16T00:52:00Z" });
    const muted = planNudge({ behavior: profile.behavior!, dwellSec: 400, now, pageTitle: "选举", points: ["任期"] });
    expect(muted.speak).toBe(false);
    const later = planNudge({ behavior: profile.behavior!, dwellSec: 400, now: new Date("2026-12-16T02:00:00Z"), pageTitle: "选举", points: ["任期"] });
    expect(later.speak).toBe(true);
    expect(later.options.at(-1)).toBe("没卡，在慢慢看");
  });

  it("伴学导师 TOOL_ACTION_JSON 流式剥离与实机动作解析（open_anatomy / goto_page）", () => {
    const partial = '我带你跳回第 3 页看定义。\n```TOOL_ACTION_JSON\n{"type":"goto_page"';
    expect(stripStreamingActionBlock(partial)).toBe("我带你跳回第 3 页看定义。");
    const full = '我带你跳回第 3 页看定义。\n```TOOL_ACTION_JSON\n{"type":"goto_page","page":3,"reason":"核对公理定义"}\n```';
    const parsed = extractTutorAction(full);
    expect(parsed.reply).toBe("我带你跳回第 3 页看定义。");
    expect(parsed.action).toEqual({ type: "goto_page", page: 3, reason: "核对公理定义" });
  });

  it("01 澄清若模型首次返回空 reply 自动静默重试 1 次且不清空已有契约字段", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "reinlab-clarify-retry-"));
    try {
      const { store } = await seedProject(dir);
      await store.mutate(ACCOUNT_ID, DOSSIER_ID, (p) => {
        p.searchContract.goal = "系统学习经济金融";
      });
      let calls = 0;
      const models = {
        callLLM: async () => {
          calls += 1;
          if (calls === 1) {
            return {
              content: { reply: "", contract: { goal: "" }, ready: false },
              model: "deepseek-v4.1-flash",
              provider: "opencode-go",
              usage: "unknown" as const,
            };
          }
          return {
            content: {
              reply: "收到，我们聚焦公司财务与量化数据分析。你平时写过 Python 吗？",
              options: ["经常写", "写过一点", "没写过"],
              contract: { goal: "", baseline: "" },
              intake: { themeScope: ["公司财务与估值", "量化与数据分析"] },
              ready: false,
            },
            model: "deepseek-v4.1-flash",
            provider: "opencode-go",
            usage: "unknown" as const,
          };
        },
      } as unknown as ModelService;
      const learning = createCurriculumLearning({ store, models });
      const res = await learning.clarify(ACCOUNT_ID, DOSSIER_ID, "④⑤偏数据和量化");
      expect(calls).toBe(2);
      expect(res.reply).toContain("Python");
      expect(res.searchContract.goal).toBe("系统学习经济金融");
      expect(res.project.clarify.messages.some((m) => m.content.includes("未给出回复文本"))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("OpenMAIC 同时合并本地书摘与视频/教材/代码锚点，并优先前置本节 [Mxx] 视频字幕", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "reinlab-openmaic-merge-"));
    try {
      const { store } = await seedProject(dir, true);
      await store.mutate(ACCOUNT_ID, DOSSIER_ID, (p) => {
        p.materials.push(
          {
            id: "M04",
            type: "textbook",
            title: "Corporate Finance",
            source: "Berk & DeMarzo",
            url: "https://example.com/corp-fin.pdf",
            needsUpload: false,
            status: "kept",
            reason: "教材",
          },
          {
            id: "M17",
            type: "video",
            title: "MIT 15.401 Lecture 1",
            source: "MIT OCW",
            url: "https://www.youtube.com/watch?v=HdHlfiOAJyE",
            needsUpload: false,
            status: "kept",
            reason: "公开课视频",
          },
        );
        const u1 = p.nodes[0]!;
        u1.boundMaterials = ["M01", "M02", "M04", "M17"];
        u1.lessons[0]!.anchor = "[M17] Ses 1: Introduction and Course Overview 视频段落";
        u1.anchors = {
          nodeId: "U1",
          extractedAt: "2026-12-20T00:00:00Z",
          textbookAnchors: [
            {
              id: "tb_m04",
              materialId: "M04",
              sourceTitle: "Corporate Finance",
              url: "https://example.com/corp-fin.pdf",
              sectionTitle: "Ch 1 Valuation",
              pageRange: [12, 15],
              verbatimExcerpt: "Law of One Price governs arbitrage-free valuation.",
              symbolTable: {},
            },
          ],
          videoAnchors: [
            {
              id: "vid_m17",
              materialId: "M17",
              sourceTitle: "MIT 15.401 Lecture 1",
              videoId: "HdHlfiOAJyE",
              url: "https://www.youtube.com/watch?v=HdHlfiOAJyE&t=120s",
              startSec: 120,
              endSec: 260,
              keyTakeaway: "金融定价归结为未来现金流、时间价值与风险贴现三件事",
              transcriptSnippet: "Finance is about valuing cash flows across time under uncertainty.",
            },
          ],
          repoAnchors: [
            {
              id: "repo_m02",
              materialId: "M02",
              repo: "sagemath/sage",
              filePath: "finance/npv.py",
              url: "https://github.com/sagemath/sage/blob/main/finance/npv.py",
              lineRange: [1, 20],
              verbatimCode: "def npv(rate, cfs): return sum(cf / ((1 + rate) ** t) for t, cf in enumerate(cfs))",
              symbolNotes: "NPV",
            },
          ],
          warnings: [],
        };
      });

      let postedBody: Record<string, unknown> | null = null;
      const openmaic = createOpenmaicService({
        store,
        background: false,
        fetch: async (_url, init) => {
          postedBody = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ success: true, jobId: "job-merge-1", status: "queued" }),
          };
        },
      });

      const gen = await openmaic.start(ACCOUNT_ID, DOSSIER_ID, "U1", 1);
      expect(gen.status).toBe("queued");
      const pdfText = String((postedBody?.pdfContent as { text?: string } | undefined)?.text ?? "");
      const reqText = String(postedBody?.requirement ?? "");
      // 同时包含本地书摘 M01、视频字幕 M17、教材锚点 M04 与代码锚点 M02
      expect(pdfText).toContain("Book of Proof");
      expect(pdfText).toContain("MIT 15.401 Lecture 1");
      expect(pdfText).toContain("02:00–04:20");
      expect(pdfText).toContain("valuing cash flows across time");
      expect(pdfText).toContain("Law of One Price");
      expect(pdfText).toContain("def npv(rate, cfs)");
      // 本节 anchor 点名的 [M17] 视频应排在非点名的 [M04] 教材与 [M02] 代码前面
      expect(pdfText.indexOf("[M17]")).toBeGreaterThan(-1);
      expect(pdfText.indexOf("[M04]")).toBeGreaterThan(-1);
      expect(pdfText.indexOf("[M17]")).toBeLessThan(pdfText.indexOf("[M04]"));
      expect(reqText).toContain("pdfContent");
      expect(reqText).toContain("[Mxx]");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("伴学多对话线程：旧记录无损迁移、新建隔离上下文、JSONL 带 threadId、切回历史完整恢复", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "reinlab-tutor-threads-"));
    try {
      const { store } = await seedProject(dir);
      await store.mutate(ACCOUNT_ID, DOSSIER_ID, (p) => {
        ensureLearnerProfile(p).recurringBlindSpots = ["现值折现率混淆"];
        p.tutor.U1 = [
          { role: "user", content: "旧问题：为什么量词不能交换？", at: "2026-12-19T10:00:00Z" },
          { role: "assistant", content: "旧回答：交换量词会改变依赖方向。", at: "2026-12-19T10:00:05Z" },
        ];
      });

      const seenPrompts: string[] = [];
      const models = {
        callLLM: async (opts: { messages?: Array<{ role: string; content: string }> }) => {
          seenPrompts.push(JSON.stringify(opts.messages ?? []));
          return {
            content: "新线程回复：现值就是把未来现金流按折现率折回今天。",
            model: "deepseek-v4.1-flash",
            provider: "opencode-go",
            usage: "unknown" as const,
          };
        },
      } as unknown as ModelService;

      const learning = createCurriculumLearning({ store, models });

      // 1. 新建对话：旧 2 条无损迁入 th-legacy-U1，新建空白线程并成为活跃线程
      const created1 = await learning.createTutorThread(ACCOUNT_ID, DOSSIER_ID, "U1", { lessonNo: "02" });
      expect(created1.thread.turns).toEqual([]);
      expect(created1.threads.length).toBe(2);
      const legacy = created1.threads.find((t) => t.id === "th-legacy-U1");
      expect(legacy?.turns.length).toBe(2);
      expect(legacy?.title).toContain("旧问题");
      expect(created1.project.tutor.U1).toEqual([]);

      // 2. 活跃线程仍为空时重复新建：直接复用，不制造空线程垃圾
      const created2 = await learning.createTutorThread(ACCOUNT_ID, DOSSIER_ID, "U1", { lessonNo: "02" });
      expect(created2.thread.id).toBe(created1.thread.id);
      expect(created2.threads.length).toBe(2);

      // 3. 在新线程提问：LLM 上下文不含旧线程内容，自动命名并带 threadId 写 JSONL，全局侧写保留
      const asked = await learning.tutor(ACCOUNT_ID, DOSSIER_ID, "U1", {
        message: "折现率到底代表什么机会成本？",
        threadId: created1.thread.id,
        lessonNo: "02",
        opId: "op-new-thread-1",
      });
      expect(asked.threadId).toBe(created1.thread.id);
      expect(seenPrompts[0]).not.toContain("旧问题：为什么量词不能交换");
      expect(asked.project.learnerProfile?.recurringBlindSpots).toContain("现值折现率混淆");
      const activeAfterAsk = (asked.project.tutorThreads?.U1 ?? []).find((t) => t.id === created1.thread.id);
      expect(activeAfterAsk?.title).toContain("折现率到底代表什么");
      expect(activeAfterAsk?.turns.length).toBe(2);

      const transcript = await store.readTranscript(ACCOUNT_ID, DOSSIER_ID, 10);
      expect(transcript.some((e) => e.threadId === created1.thread.id && e.userMsg.includes("折现率"))).toBe(true);

      // 4. 切回旧线程：project.tutor.U1 完整恢复旧 2 条，新线程内容也仍在列表中
      const switched = await learning.selectTutorThread(ACCOUNT_ID, DOSSIER_ID, "U1", "th-legacy-U1");
      expect(switched.thread.id).toBe("th-legacy-U1");
      expect(switched.project.activeTutorThread?.U1).toBe("th-legacy-U1");
      expect(switched.project.tutor.U1?.length).toBe(2);
      expect(switched.project.tutor.U1?.[0]?.content).toContain("旧问题");
      const preservedNew = switched.threads.find((t) => t.id === created1.thread.id);
      expect(preservedNew?.turns.length).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("Batch 2 通用视觉蓝图与编译对跨学科零硬编码，且指纹随认知/蓝图变更失效", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "reinlab-visual-bp-"));
    try {
      const { store } = await seedProject(dir, true);
      await store.mutate(ACCOUNT_ID, DOSSIER_ID, (p) => {
        p.subject = "初等数论入门";
        ensureLearnerProfile(p).cognitive = {
          tier: "k12_junior",
          source: "explicit",
          confidence: 1,
          confirmed: true,
          mathCeiling: "basic_algebra",
          allowedNotation: ["整数", "余数"],
          deferredTerms: ["群论", "商环"],
          analogyDomains: ["时钟", "铺瓷砖"],
          explanationStyle: "concrete_first",
          knownConceptIds: [],
          learningGoal: "动手玩懂同余与最大公约数",
          version: 1,
        };
        p.nodes[0].lessons[0].visualBlueprint = {
          id: "bp-clock",
          conceptIds: ["mod_equiv"],
          required: true,
          visualMetaphor: "可拨动指针的 12 格圆盘",
          objective: "直观理解同余与周期重合",
          controls: ["模数滑块 N", "步数输入", "重置按钮"],
          observable: "完整圈数、余数与指针终点",
          predict: "走 15 格和走 3 格会停在同一格吗？",
          observe: "对比 3、15、27 的余数读数",
          explain: "为什么余数相同但数字本身不相等？",
          invariants: ["终点位置 = ((step % N) + N) % N"],
        };
      });
      const p1 = await store.read(ACCOUNT_ID, DOSSIER_ID);
      const req1 = compileClassroomRequirement(p1, p1.nodes[0], p1.nodes[0].lessons[0]);
      expect(req1).toContain("初中");
      expect(req1).toContain("interactive");
      expect(req1).toContain("可拨动指针的 12 格圆盘");
      expect(req1).toContain("HIGHLIGHT_ELEMENT");
      const fp1 = buildLessonFingerprint(p1, p1.nodes[0], p1.nodes[0].lessons[0]);

      // 切换为完全不同的学科（电路物理）+ 升级认知画像版本
      await store.mutate(ACCOUNT_ID, DOSSIER_ID, (p) => {
        p.subject = "模拟电路与欧姆定律";
        const cog = ensureLearnerProfile(p).cognitive!;
        cog.tier = "practitioner";
        cog.version = 2;
        p.nodes[0].lessons[0].visualBlueprint = {
          id: "bp-rc",
          conceptIds: ["rc_time_constant"],
          required: true,
          visualMetaphor: "可调阻容的 RC 充电波形示波器",
          objective: "直观观察时间常数 tau = R*C 对充电曲线的影响",
          controls: ["电阻 R 滑块", "电容 C 滑块", "开关复位"],
          observable: "63.2% 充电时刻与实时电压曲线",
          predict: "电阻翻倍后充到 63% 的时间会怎么变？",
          observe: "读取曲线与 tau 标记线",
          explain: "为什么大电阻会拖慢电流补给速度？",
          invariants: ["V(t) = V0 * (1 - exp(-t/(R*C)))"],
        };
      });
      const p2 = await store.read(ACCOUNT_ID, DOSSIER_ID);
      const req2 = compileClassroomRequirement(p2, p2.nodes[0], p2.nodes[0].lessons[0]);
      expect(req2).toContain("RC 充电波形示波器");
      expect(req2).toContain("V(t) = V0 * (1 - exp(-t/(R*C)))");
      const fp2 = buildLessonFingerprint(p2, p2.nodes[0], p2.nodes[0].lessons[0]);
      expect(fp2).not.toBe(fp1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("Batch 2 静态质检拦截坏 HTML，且 OpenMAIC 缺失交互场景时自动调用通用工厂补页一次并支持重建", async () => {
    expect(validateManipulativeHtml("<div>static</div>").ok).toBe(false);
    expect(
      validateManipulativeHtml(
        '<!doctype html><html><head><script src="https://cdn.example/x.js"></script></head><body><svg></svg><button id="b">Go</button><script>document.getElementById("b").addEventListener("click",()=>{});</script></body></html>',
      ).ok,
    ).toBe(false);

    const validLabHtml = `<!doctype html><html><head><style>html,body{margin:0;width:100%;height:100%;background:#fbfaf6;color:#1a1a1a}</style></head><body><svg id="stage" viewBox="0 0 240 160" width="240" height="160"><circle id="dot" cx="120" cy="80" r="24" fill="#d95d1e"/></svg><input id="slider" type="range" min="1" max="20" value="5"/><button id="reset">Reset</button><div id="out">5</div><script>(function(){var s=document.getElementById('slider');var o=document.getElementById('out');var c=document.getElementById('dot');function upd(){o.textContent=s.value;c.setAttribute('r',String(10+Number(s.value)));window.parent.postMessage({type:'WIDGET_EVENT',action:'input',summary:'value='+s.value,state:{v:Number(s.value)}},'*');}s.addEventListener('input',upd);document.getElementById('reset').addEventListener('click',function(){s.value='5';upd();});window.addEventListener('message',function(ev){if(ev.data&&ev.data.type==='SET_WIDGET_STATE'&&ev.data.v){s.value=String(ev.data.v);upd();}});window.parent.postMessage({type:'WIDGET_READY',controls:['slider','reset']},'*');})();</script></body></html>`;
    expect(validateManipulativeHtml(validLabHtml).ok).toBe(true);

    const dir = await mkdtemp(path.join(tmpdir(), "reinlab-openmaic-factory-"));
    try {
      const { store } = await seedProject(dir, true);
      await store.mutate(ACCOUNT_ID, DOSSIER_ID, (p) => {
        p.nodes[0].lessons[0].visualBlueprint = {
          id: "bp-any",
          conceptIds: ["c1"],
          required: true,
          visualMetaphor: "交互参数滑块与实时几何响应",
          objective: "观察参数与图形半径的实时联动",
          controls: ["滑块", "重置"],
          observable: "圆半径与读数",
          predict: "滑块变大时半径怎么变？",
          observe: "拖动滑块观察圆大小",
          explain: "总结线性变化关系",
          invariants: ["r = 10 + value"],
        };
      });

      let factoryCalls = 0;
      let postedBody: Record<string, unknown> | null = null;
      const fakeModels = {
        getHealth: async () => ({ exhausted: false }),
        callLLM: async () => {
          factoryCalls += 1;
          return {
            content: validLabHtml,
            model: "deepseek-v4.1-flash",
            provider: "opencode-go",
            usage: { prompt: 200, completion: 300 },
          };
        },
      } as unknown as ModelService;

      const fakeFetch = async (url: string, init?: { method?: string; body?: string }) => {
        if (url.endsWith("/api/generate-classroom") && init?.method === "POST") {
          postedBody = JSON.parse(String(init.body ?? "{}"));
          return {
            ok: true,
            status: 202,
            text: async () =>
              JSON.stringify({ success: true, jobId: "job-b2", status: "running", step: "outlines", progress: 10 }),
          };
        }
        if (url.includes("/api/generate-classroom/job-b2")) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                success: true,
                status: "succeeded",
                progress: 100,
                result: {
                  id: "cls-b2",
                  stage: "ready",
                  classroomId: "cls-b2",
                  scenes: [
                    { id: "s-intro", type: "slide", title: "开场", content: { type: "slide", canvas: { viewportSize: 1000, viewportRatio: 0.5625, elements: [] } } },
                    { id: "s-quiz", type: "quiz", title: "小测", content: { type: "quiz", questions: [] } },
                  ],
                },
              }),
          };
        }
        if (url.includes("/api/classroom?id=cls-b2")) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                success: true,
                id: "cls-b2",
                stage: "ready",
                scenes: [
                  { id: "s-intro", type: "slide", title: "开场", content: { type: "slide", canvas: { viewportSize: 1000, viewportRatio: 0.5625, elements: [] } } },
                  { id: "s-quiz", type: "quiz", title: "小测", content: { type: "quiz", questions: [] } },
                ],
              }),
          };
        }
        return { ok: false, status: 404, text: async () => "{}" };
      };

      const openmaic = createOpenmaicService({
        store,
        fetch: fakeFetch,
        background: false,
      });
      openmaic.attachModels(fakeModels);
      await openmaic.start(ACCOUNT_ID, DOSSIER_ID, "U1", 1);
      expect(postedBody?.agentMode).toBe("generate");
      await openmaic.pollLesson(ACCOUNT_ID, DOSSIER_ID, "U1", 1);

      const afterFirst = await store.read(ACCOUNT_ID, DOSSIER_ID);
      const lesson = afterFirst.nodes[0].lessons[0];
      expect(factoryCalls).toBe(1);
      expect(lesson.quality?.interactiveSource).toBe("factory");
      const scenes = (lesson.classroom?.scenes ?? []) as Array<{ id?: string; type?: string }>;
      expect(scenes.filter((s) => s.type === "interactive")).toHaveLength(1);
      // 补页应插在 quiz 之前
      expect(scenes[1]?.type).toBe("interactive");
      expect(scenes[2]?.type).toBe("quiz");

      // 重建接口应替换而非重复插入
      const rebuilt = await openmaic.regenerateInteractiveScene(
        ACCOUNT_ID,
        DOSSIER_ID,
        "U1",
        1,
        "让交互更直观",
      );
      expect(factoryCalls).toBe(2);
      expect(rebuilt.quality?.interactiveSource).toBe("factory");
      const rebuiltScenes = (rebuilt.lesson.classroom?.scenes ?? []) as Array<{ type?: string }>;
      expect(rebuiltScenes.filter((s) => s.type === "interactive")).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("Batch 3 多源上传分片(>24k)、SSRF拦截、概念图拆解、5–8轮GAP诊断与7单元零断层建图", async () => {
    // 1. SSRF 防护拒绝内网地址
    await expect(fetchSafePublicUrl("http://127.0.0.1:3113/secret")).rejects.toThrow();
    await expect(fetchSafePublicUrl("http://192.168.1.1/admin")).rejects.toThrow();

    const dir = await mkdtemp(path.join(tmpdir(), "reinlab-batch3-gap-"));
    try {
      const { store } = await seedProject(dir, true);
      let llmCalls = 0;
      const models = {
        callLLM: async (_acc: string, req: { purpose?: string }) => {
          llmCalls += 1;
          const p = req.purpose || "";
          if (p.includes("chunk")) {
            return {
              content: {
                introducedConcepts: [{ id: "pipeline", name: "数据管道", description: "批量读取与清洗分数", locator: "train.py:1-15" }],
                assumedConcepts: [
                  { id: "vars", name: "变量与数据类型", requiredBy: ["pipeline"], evidence: "代码直接使用字典与浮点除法", confidence: 0.9 },
                  { id: "loops", name: "列表与循环遍历", requiredBy: ["pipeline"], evidence: "使用 for 循环累加成绩", confidence: 0.95 },
                  { id: "mean", name: "算术平均与异常值", requiredBy: ["pipeline"], evidence: "计算平均分", confidence: 0.8 },
                ],
                dependencies: [
                  { from: "vars", to: "loops", kind: "required", reason: "循环依赖变量" },
                  { from: "loops", to: "pipeline", kind: "required", reason: "管道依赖循环" },
                ],
                targetSkills: [{ id: "t1", description: "独立读懂并修改数据处理脚本", conceptIds: ["pipeline"] }],
              },
              model: "deepseek-v4.1-flash",
              provider: "opencode-go",
              usage: { prompt: 120, completion: 120 },
            };
          }
          if (p.includes("merge")) {
            return {
              content: {
                concepts: [
                  { id: "vars", name: "变量与数据类型", description: "数据容器", evidence: [{ materialId: "U01", locator: "train.py:L1-10" }] },
                  { id: "loops", name: "列表与循环遍历", description: "重复遍历集合", evidence: [{ materialId: "U01", locator: "train.py:L11-20" }] },
                  { id: "pipeline", name: "数据管道", description: "端到端分数统计", evidence: [{ materialId: "U01", locator: "train.py:L1-25" }] },
                ],
                dependencyEdges: [
                  { from: "vars", to: "loops", kind: "required", reason: "先懂变量再懂循环" },
                  { from: "loops", to: "pipeline", kind: "required", reason: "先懂循环再看脚本" },
                ],
                hiddenPrerequisites: [
                  { conceptId: "vars", name: "变量与数据类型", requiredBy: ["pipeline"], evidence: ["U01 直接使用赋值"], confidence: 0.92 },
                  { conceptId: "loops", name: "列表与循环遍历", requiredBy: ["pipeline"], evidence: ["U01 直接使用 for 遍历"], confidence: 0.95 },
                  { conceptId: "mean", name: "算术平均与异常值", requiredBy: ["pipeline"], evidence: ["U02 提到加权平均"], confidence: 0.85 },
                ],
                targetCompetencies: [{ id: "tc1", description: "读懂并改造数据清洗程序", conceptIds: ["pipeline"] }],
              },
              model: "deepseek-v4.1-flash",
              provider: "opencode-go",
              usage: { prompt: 150, completion: 150 },
            };
          }
          if (p.includes("clarify")) {
            return {
              content: {
                reply: "好，我明白了。再看一个小例子：如果列表里有 3 个成绩，循环会跑几次？",
                options: ["跑 3 次", "只跑 1 次", "不确定"],
                updates: [
                  { conceptId: "vars", level: "missing", reason: "不了解变量赋值语义" },
                  { conceptId: "loops", level: "shaky", reason: "对循环边界模糊" },
                ],
                readyToFinish: true,
                contract: { goal: "零基础读懂并修改数据处理程序", baseline: "无编程基础", queries: ["python variables loops beginner guide"] },
              },
              model: "deepseek-v4.1-flash",
              provider: "opencode-go",
              usage: { prompt: 100, completion: 100 },
            };
          }
          if (p === "skill-map") {
            return {
              content: {
                title: "零基础补基到项目改造地图",
                rationale: "先补 2 个前置，再进 5 个原材核心单元",
                nodes: [
                  { id: "U1", kind: "prerequisite", title: "P1 变量与类型", summary: "补基", prerequisites: [], boundMaterials: ["M10"], objectives: ["能够解释变量赋值"] },
                  { id: "U2", kind: "prerequisite", title: "P2 列表与循环", summary: "补基", prerequisites: ["U1"], boundMaterials: ["M10"], objectives: ["能够手推循环轨迹"] },
                  { id: "U3", kind: "core", title: "U3 读懂数据入口", summary: "核心", prerequisites: ["U2"], boundMaterials: ["U01"], objectives: ["能够定位输入字段"] },
                  { id: "U4", kind: "core", title: "U4 清洗逻辑拆解", summary: "核心", prerequisites: ["U3"], boundMaterials: ["U01"], objectives: ["能够解释过滤条件"] },
                  { id: "U5", kind: "core", title: "U5 指标计算核验", summary: "核心", prerequisites: ["U4"], boundMaterials: ["U02"], objectives: ["能够验算平均分"] },
                  { id: "U6", kind: "core", title: "U6 改造代码逻辑", summary: "核心", prerequisites: ["U5"], boundMaterials: ["U01"], objectives: ["能够增加去极值规则"] },
                  { id: "U7", kind: "core", title: "U7 端到端实战验收", summary: "核心", prerequisites: ["U6"], boundMaterials: ["U01", "U02"], objectives: ["能够独立解释改造结果"] },
                ],
              },
              model: "deepseek-v4.1-flash",
              provider: "opencode-go",
              usage: { prompt: 200, completion: 200 },
            };
          }
          return { content: {}, model: "deepseek-v4.1-flash", provider: "opencode-go", usage: "unknown" as const };
        },
      } as unknown as ModelService;

      const learning = createCurriculumLearning({ store, models });

      // 2. 上传代码文件 + >24,000 字长 Markdown + 粘贴笔记
      const pyUp = await learning.uploadMaterial(ACCOUNT_ID, DOSSIER_ID, {
        filename: "train.py",
        text: "scores = [60, 80, 90]\ntotal = 0\nfor s in scores:\n    total += s\nprint(total / len(scores))\n",
      });
      expect(pyUp.upload.chars).toBeGreaterThan(20);

      const tailMarker = "TAIL_BEYOND_24K_MARKER_XYZ";
      const longMd = `${"# 讲义段落\n这是一段用于测试超过两万四千字符切片的讲义正文。\n".repeat(900)}\n## 结尾补充\n${tailMarker}\n`;
      expect(longMd.length).toBeGreaterThan(24_000);
      const mdUp = await learning.uploadMaterial(ACCOUNT_ID, DOSSIER_ID, {
        filename: "guide.md",
        text: longMd,
      });
      expect(mdUp.upload.truncated).toBe(true);
      const projAfterUp = await store.read(ACCOUNT_ID, DOSSIER_ID);
      const mdMat = projAfterUp.materials.find((m) => m.fileName === "guide.md");
      expect(mdMat?.origin).toBe("user_upload");
      const chunks = await store.readSourceChunks(ACCOUNT_ID, DOSSIER_ID, mdMat!.bundleSourceId!);
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.some((c) => c.text.includes(tailMarker))).toBe(true);

      const noteRes = await learning.ingestSource(ACCOUNT_ID, DOSSIER_ID, {
        kind: "note",
        title: "零散备忘",
        text: "我完全不会写代码，但想搞懂怎么改这个统计平均分的脚本。",
      });
      expect(noteRes.source.kind).toBe("note");

      // 3. 拆解概念图与隐性前置
      const analyzed = await learning.analyzeMaterials(ACCOUNT_ID, DOSSIER_ID, {
        goal: "零基础读懂并修改数据处理脚本",
      });
      expect(analyzed.conceptGraph.hiddenPrerequisites.length).toBeGreaterThanOrEqual(2);
      expect(analyzed.gapDiagnosis.active).toBe(true);
      expect(analyzed.gapDiagnosis.rounds).toBe(0);

      // 4. 5–8 轮 GAP 诊断门控：前 4 轮绝不提前完成，第 5 轮完成
      for (let r = 1; r <= 4; r += 1) {
        const turn = await learning.clarify(ACCOUNT_ID, DOSSIER_ID, `第 ${r} 轮回答：不太确定变量和循环怎么运行`);
        expect(turn.ready).toBe(false);
        expect(turn.project.gapDiagnosis?.completed).toBe(false);
      }
      const turn5 = await learning.clarify(ACCOUNT_ID, DOSSIER_ID, "第 5 轮回答：我想从头补齐基础再看懂脚本");
      expect(turn5.ready).toBe(true);
      expect(turn5.project.gapDiagnosis?.completed).toBe(true);
      expect(turn5.project.gapDiagnosis?.items.some((i) => i.level === "missing")).toBe(true);
      expect(turn5.project.gapDiagnosis?.items.some((i) => i.level === "unverified")).toBe(true);

      // 5. GAP 群研契约聚焦选中 GAP，且跳过群研也可确认立项
      const rawProj = await store.read(ACCOUNT_ID, DOSSIER_ID);
      const discContract = buildDiscoveryContract(rawProj);
      expect(discContract.question).toContain("GAP");
      expect(discContract.targets?.length).toBeGreaterThanOrEqual(1);

      const skipConfirmed = await learning.saveContract(ACCOUNT_ID, DOSSIER_ID, {
        contract: { goal: "零基础读懂并修改脚本", queries: [] },
        confirm: true,
        useSwarmForGaps: false,
      });
      expect(skipConfirmed.project.contractConfirmed).toBe(true);

      // 6. 融合 GAP 补基材料后建图：7 单元（2 prerequisite + 5 core）不截断为 6，核心均绑用户原材
      await store.mutate(ACCOUNT_ID, DOSSIER_ID, (p) => {
        p.materials.push({
          id: "M10",
          type: "textbook",
          title: "Python 零基础入门",
          source: "Gap Swarm",
          url: "https://example.com/py-basics",
          needsUpload: false,
          status: "kept",
          origin: "gap_swarm",
          reason: "补齐变量与循环前置",
        });
      });
      const mapped = await learning.buildMap(ACCOUNT_ID, DOSSIER_ID, { confirmReset: true });
      expect(mapped.project.nodes).toHaveLength(7);
      expect(mapped.project.nodes[0].kind).toBe("prerequisite");
      expect(mapped.project.nodes[1].kind).toBe("prerequisite");
      expect(mapped.project.nodes[2].kind).toBe("core");
      expect(mapped.project.nodes[2].originalMaterialIds?.length).toBeGreaterThanOrEqual(1);
      expect(
        mapped.project.nodes.every(
          (node) =>
            node.mastery?.policy === "dual_gate" &&
            node.mastery.phase === "learning" &&
            node.mastery.teachbackPassed === false,
        ),
      ).toBe(true);
      expect(llmCalls).toBeGreaterThan(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Batch 4 双门费曼复述、闭卷隔离与定向复考", () => {
  const okResult = (content: unknown) => ({
    content,
    model: "test-model",
    provider: "test",
    usage: "unknown" as const,
  });

  async function seedMasteryProject(
    dir: string,
    opts: { teachbackPassed?: boolean } = {},
  ): Promise<{
    store: ReturnType<typeof createCurriculumStore>;
    project: CurriculumProject;
  }> {
    const store = createCurriculumStore(dir);
    const project = createInitialProject(DOSSIER_ID, "证明写作与数论");
    project.materials = [
      {
        id: "M01",
        type: "textbook",
        title: "Book of Proof",
        source: "Richard Hammack",
        url: "https://example.com/book-of-proof.pdf",
        needsUpload: false,
        status: "kept",
        reason: "主教材",
        excerpt:
          "Chapter 2 Logic. ∀ε∃N 与 ∃N∀ε 不等价；否定含量词命题要翻转量词。",
      },
    ];
    project.tutor = {
      U1: [
        {
          role: "assistant",
          content: "伴学原文：量词顺序决定依赖关系。",
          at: "2026-12-13T00:00:00Z",
        },
      ],
    };
    project.tutorThreads = {
      U1: [
        {
          id: "th1",
          title: "量词伴学",
          createdAt: "2026-12-13T00:00:00Z",
          updatedAt: "2026-12-13T00:00:00Z",
          turns: [
            {
              role: "assistant",
              content: "伴学原文：量词顺序决定依赖关系。",
              at: "2026-12-13T00:00:00Z",
            },
          ],
        },
      ],
    };
    project.nodes = [
      {
        id: "U1",
        title: "证明写作与逻辑量词",
        summary: "掌握命题、全称与存在量词的顺序及否定。",
        prerequisites: [],
        boundMaterials: ["M01"],
        materialScopes: { M01: "Chapter 2 Logic" },
        objectives: [
          "辨别 ∀ε∃N 与 ∃N∀ε 的本质差异",
          "写出含量词命题的准确否定",
        ],
        status: "learning",
        lessonPlan: { at: "2026-12-13T00:00:00Z" },
        masteredAt: null,
        conceptIds: ["quantifier_order"],
        lessons: [
          {
            no: "01",
            title: "命题、量词顺序与否定",
            points: ["命题定义", "量词交换为何不等价", "量词否定法则"],
            anchor: "[M01] Chapter 2 Logic",
            requirement: "讲透量词顺序差异与机械否定",
            gen: { status: "succeeded" },
            classroom: {
              id: "c1",
              stage: "stage-1",
              scenes: [{ title: "课堂讲稿机密" }],
              fetchedAt: "2026-12-13T00:00:00Z",
              url: "http://localhost/classroom/1",
            },
            progress: { page: 1, seen: [0] },
            conceptIds: ["quantifier_order"],
          },
        ],
        mastery: {
          policy: "dual_gate",
          phase: opts.teachbackPassed ? "exam_ready" : "learning",
          teachbackPassed: opts.teachbackPassed === true,
          practicalPassed: false,
          weakConceptIds: [],
        },
      },
      {
        id: "U2",
        title: "数论与同余",
        summary: "后续单元",
        prerequisites: ["U1"],
        boundMaterials: ["M01"],
        materialScopes: { M01: "Chapter 3" },
        objectives: ["能够解释同余"],
        status: "locked",
        lessons: [],
        lessonPlan: null,
        masteredAt: null,
        mastery: {
          policy: "dual_gate",
          phase: "learning",
          teachbackPassed: false,
          practicalPassed: false,
          weakConceptIds: [],
        },
      },
    ];
    await store.write(ACCOUNT_ID, DOSSIER_ID, project);
    return { store, project };
  }

  it("dual_gate 节点未过费曼复述直接 generateExam 返回 409 TEACHBACK_REQUIRED", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "reinlab-batch4-gate-"));
    try {
      const { store } = await seedMasteryProject(dir);
      let modelCalls = 0;
      const models = {
        callLLM: async () => {
          modelCalls += 1;
          return okResult({});
        },
      } as unknown as ModelService;
      const learning = createCurriculumLearning({ store, models });
      await expect(
        learning.generateExam(ACCOUNT_ID, DOSSIER_ID, "U1"),
      ).rejects.toMatchObject({
        code: "TEACHBACK_REQUIRED",
        status: 409,
        message: "请先通过第一关「费曼复述」再开启闭卷实战考核。",
      });
      expect(modelCalls).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("费曼复述隐藏迷思不外泄，答错自动回炉补丁，补洞后复述正确通过第一关", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "reinlab-batch4-teachback-"));
    try {
      const { store } = await seedMasteryProject(dir);
      let stage: "wrong" | "fixed" = "wrong";
      const models = {
        callLLM: async (
          _acc: string,
          req: {
            purpose?: string;
            messages?: Array<{ content?: string }>;
          },
        ) => {
          const purpose = String(req.purpose ?? "");
          if (purpose === "teachback-start") {
            return okResult({
              menteeName: "小惑",
              hiddenMisconception: "以为 ∀ε∃N 和 ∃N∀ε 可以随意交换",
              openingQuestion: "为什么量词顺序换了，意思就完全不一样了？",
              conceptIds: ["quantifier_order"],
            });
          }
          if (purpose === "teachback-turn") {
            const user = String(req.messages?.[0]?.content ?? "");
            const round = Number(user.match(/当前是第 (\d+) 轮/)?.[1] ?? 1);
            if (round === 1) {
              return okResult({
                question: "你能举个具体例子，说明谁依赖谁吗？",
                rubric: null,
              });
            }
            if (stage === "wrong") {
              return okResult({
                rubric: {
                  coreCorrectness: 22,
                  ownWordsExample: 10,
                  misconceptionFix: 5,
                  boundaryTransfer: 5,
                  criticalMisconception: true,
                  feedback: "仍把量词顺序当成可以随意交换。",
                  weakPoints: ["量词顺序依赖关系", "错误交换 ∀ε∃N"],
                },
              });
            }
            return okResult({
              rubric: {
                coreCorrectness: 36,
                ownWordsExample: 18,
                misconceptionFix: 22,
                boundaryTransfer: 14,
                criticalMisconception: false,
                feedback: "能用自己的话讲清依赖关系与反例。",
                weakPoints: [],
              },
            });
          }
          if (purpose === "remediation-patch") {
            return okResult({
              explanation: "量词顺序决定 N 是否允许依赖 ε。",
              example: "取 ε=0.1，∀ε∃N 里的 N 可以依赖 ε。",
              exercise: "用自己的话说明 ∀ε∃N 与 ∃N∀ε 的差别。",
              lessonNos: ["01"],
              materialIds: ["M01"],
            });
          }
          if (purpose === "remediation-grade") {
            return okResult({ passed: true, feedback: "补洞微练已讲清依赖关系。" });
          }
          return okResult({});
        },
      } as unknown as ModelService;

      const started = await startTeachBack({
        store,
        models,
        accountId: ACCOUNT_ID,
        dossierId: DOSSIER_ID,
        nodeId: "U1",
      });
      expect(started.session.menteeName).toBe("小惑");
      expect("hiddenMisconception" in started.session).toBe(false);
      expect("hiddenMisconception" in started.project.teachbacks.U1).toBe(false);
      expect(started.project.teachbacks.U1.rounds[0]?.content ?? "").toBeTruthy();
      expect(started.mastery.policy).toBe("dual_gate");
      expect(started.mastery.phase).toBe("teachback");
      expect(started.mastery.teachbackPassed).toBe(false);
      const rawStarted = await store.read(ACCOUNT_ID, DOSSIER_ID);
      expect(rawStarted.teachbacks?.U1.hiddenMisconception).toContain("∀ε∃N");

      const turn1 = await answerTeachBack({
        store,
        models,
        accountId: ACCOUNT_ID,
        dossierId: DOSSIER_ID,
        nodeId: "U1",
        sessionId: started.session.id,
        answer: "我觉得 ∀ε∃N 和 ∃N∀ε 应该差不多，只是写法不同。",
      });
      expect(turn1.question).toBeTruthy();
      expect(turn1.session.status).toBe("active");
      expect(turn1.verdict).toBeUndefined();

      const turn2 = await answerTeachBack({
        store,
        models,
        accountId: ACCOUNT_ID,
        dossierId: DOSSIER_ID,
        nodeId: "U1",
        sessionId: started.session.id,
        answer: "反正量词顺序可以随便换吧，我不太确定。",
      });
      expect(turn2.verdict?.total).toBe(42);
      expect(turn2.verdict?.passed).toBe(false);
      expect(turn2.verdict?.criticalMisconception).toBe(true);
      expect(turn2.session.status).toBe("failed");
      expect(turn2.patch?.source).toBe("teachback");
      expect(turn2.patch?.status).toBe("ready");
      expect(turn2.mastery.phase).toBe("remediation");
      expect(turn2.mastery.activePatchId).toBe(turn2.patch!.id);
      expect(turn2.mastery.weakConceptIds).toContain("量词顺序依赖关系");
      const patchId = turn2.patch!.id;
      expect(turn2.project.patches?.some((patch) => patch.id === patchId)).toBe(true);

      const repaired = await completeRemediationPatch({
        store,
        models,
        accountId: ACCOUNT_ID,
        dossierId: DOSSIER_ID,
        nodeId: "U1",
        patchId,
        answer:
          "∀ε>0 存在 N 依赖 ε 的取值；而 ∃N∀ε 要求同一个 N 同时应付所有 ε，二者完全不同，我要用依赖关系举例说明。",
      });
      expect(repaired.passed).toBe(true);
      expect(repaired.retestReady).toBe(true);
      expect(repaired.patch.status).toBe("retest_ready");
      expect(repaired.mastery.phase).toBe("teachback");

      stage = "fixed";
      const restarted = await startTeachBack({
        store,
        models,
        accountId: ACCOUNT_ID,
        dossierId: DOSSIER_ID,
        nodeId: "U1",
        patchId,
      });
      expect(restarted.mastery.phase).toBe("teachback");
      expect(restarted.mastery.weakConceptIds).toContain("量词顺序依赖关系");
      const good1 = await answerTeachBack({
        store,
        models,
        accountId: ACCOUNT_ID,
        dossierId: DOSSIER_ID,
        nodeId: "U1",
        sessionId: restarted.session.id,
        answer: "我先举一个具体例子：ε 不同时，选择的 N 可以跟着变。",
      });
      expect(good1.question).toBeTruthy();
      expect(good1.session.status).toBe("active");

      const good2 = await answerTeachBack({
        store,
        models,
        accountId: ACCOUNT_ID,
        dossierId: DOSSIER_ID,
        nodeId: "U1",
        sessionId: restarted.session.id,
        answer:
          "∀ε∃N 表示每一个 ε 都能挑一个可能依赖 ε 的 N；∃N∀ε 表示存在一个固定 N 对所有 ε 都成立，后者强得多，所以不能交换，取 ε=0.1 就能看出依赖差别。",
      });
      expect(good2.verdict?.total).toBe(90);
      expect(good2.verdict?.passed).toBe(true);
      expect(good2.session.status).toBe("passed");
      expect(good2.mastery.teachbackPassed).toBe(true);
      expect(good2.mastery.phase).toBe("exam_ready");
      expect(good2.patch?.status).toBe("resolved");
      const rawFinal = await store.read(ACCOUNT_ID, DOSSIER_ID);
      expect(rawFinal.nodes[0].mastery?.teachbackPassed).toBe(true);
      expect(rawFinal.nodes[0].mastery?.phase).toBe("exam_ready");
      expect(rawFinal.patches?.find((patch) => patch.id === patchId)?.status).toBe(
        "resolved",
      );
      const publicFinal = toPublicView(rawFinal);
      expect("hiddenMisconception" in publicFinal.teachbacks.U1).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("闭卷实战隔离：exam_active 返回最小投影且 abandonExam 可安全退出", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "reinlab-batch4-closed-"));
    try {
      const { store } = await seedMasteryProject(dir, { teachbackPassed: true });
      const models = {
        callLLM: async (_acc: string, req: { purpose?: string }) => {
          if (String(req.purpose ?? "").startsWith("exam-generate")) {
            return okResult({
              calibrationNote: "测试校准",
              questions: [1, 2, 3].map((index) => ({
                id: `Q${index}`,
                archetype: ["human_benchmark", "concept_probe", "applied_synthesis"][
                  index - 1
                ],
                sourceOrigin: "测试",
                difficultyTag: "L2",
                prompt: `闭卷题 ${index}`,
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
      const learning = createCurriculumLearning({ store, models });
      const generated = await learning.generateExam(ACCOUNT_ID, DOSSIER_ID, "U1");
      expect(generated.exam.questions).toHaveLength(3);
      const raw = await store.read(ACCOUNT_ID, DOSSIER_ID);
      expect(raw.nodes[0].mastery?.phase).toBe("exam_active");
      expect(raw.nodes[0].mastery?.closedBookExamId).toBe(generated.exam.id);

      const view = toPublicView(raw);
      expect(view.closedBookNodeId).toBe("U1");
      expect(view.materials[0]?.excerptPreview).toBe("");
      expect(view.tutor).toEqual({});
      expect(view.tutorThreads).toEqual({});
      expect(view.nodes[0]?.lessons[0]?.classroom).toBeNull();
      // 源档案不被投影破坏，退出闭卷后恢复公开可读。
      expect(raw.nodes[0].lessons[0]?.classroom).not.toBeNull();

      const abandoned = await learning.abandonExam(ACCOUNT_ID, DOSSIER_ID, "U1");
      expect(abandoned.mastery?.phase).toBe("exam_ready");
      expect(abandoned.mastery?.closedBookExamId).toBeUndefined();
      expect(abandoned.project.closedBookNodeId).toBeNull();
      expect(abandoned.project.materials[0]?.excerptPreview.length).toBeGreaterThan(0);
      expect(abandoned.project.tutor.U1?.length).toBeGreaterThan(0);
      expect(abandoned.project.nodes[0]?.lessons[0]?.classroom).not.toBeNull();
      const rawAfter = await store.read(ACCOUNT_ID, DOSSIER_ID);
      expect(rawAfter.nodes[0].mastery?.phase).toBe("exam_ready");
      expect(rawAfter.nodes[0].mastery?.closedBookExamId).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("实战失败自动生成回炉补丁，补洞后定向复考按原权重合算并解锁后继", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "reinlab-batch4-practical-"));
    try {
      const { store } = await seedMasteryProject(dir, { teachbackPassed: true });
      let gradeAttempts = 0;
      const models = {
        callLLM: async (
          _acc: string,
          req: {
            purpose?: string;
            messages?: Array<{ content?: string }>;
          },
        ) => {
          const purpose = String(req.purpose ?? "");
          if (purpose === "remediation-patch") {
            return okResult({
              explanation: "量词否定要翻转量词并否定结论。",
              example: "¬∀x P(x) 等价于 ∃x ¬P(x)。",
              exercise: "写出否定命题并说明边界反例。",
              lessonNos: ["01"],
              materialIds: ["M01"],
            });
          }
          if (purpose === "remediation-grade") {
            return okResult({ passed: true, feedback: "补洞微练通过。" });
          }
          if (purpose.startsWith("exam-generate")) {
            const user = String(req.messages?.[0]?.content ?? "");
            const targeted = user.includes("【定向复考】");
            const count = targeted ? 2 : 3;
            return okResult({
              calibrationNote: "测试校准",
              questions: Array.from({ length: count }, (_, index) => ({
                id: `Q${index + 1}`,
                archetype: ["human_benchmark", "concept_probe", "applied_synthesis"][
                  index % 3
                ],
                sourceOrigin: "测试",
                difficultyTag: "L2",
                prompt: `${targeted ? "定向新题" : "题目"} ${index + 1}`,
                objectiveRefs: [1],
                materialRefs: ["M01"],
                rubric: [{ criterion: "要点", points: 10 }],
                referenceAnswer: "参考答案",
              })),
            });
          }
          if (purpose.startsWith("exam-grade")) {
            gradeAttempts += 1;
            if (gradeAttempts === 1) {
              return okResult({
                results: [
                  {
                    id: "Q1",
                    errorType: "mastered",
                    criteria: [{ criterion: "要点", awarded: 10, max: 10, comment: "" }],
                    comment: "好",
                    nudge: "",
                    weakPoints: [],
                    prescription: "",
                    review: "",
                  },
                  {
                    id: "Q2",
                    errorType: "mastered",
                    criteria: [{ criterion: "要点", awarded: 10, max: 10, comment: "" }],
                    comment: "好",
                    nudge: "",
                    weakPoints: [],
                    prescription: "",
                    review: "",
                  },
                  {
                    id: "Q3",
                    errorType: "concept_gap",
                    criteria: [{ criterion: "要点", awarded: 0, max: 10, comment: "" }],
                    comment: "未掌握",
                    nudge: "看反例",
                    weakPoints: ["量词边界反例"],
                    prescription: "回看第 1 节量词否定",
                    review: "重看",
                  },
                ],
              });
            }
            return okResult({
              results: [
                {
                  id: "Q1",
                  errorType: "mastered",
                  criteria: [{ criterion: "要点", awarded: 10, max: 10, comment: "" }],
                  comment: "好",
                  nudge: "",
                  weakPoints: [],
                  prescription: "",
                  review: "",
                },
                {
                  id: "Q2",
                  errorType: "concept_gap",
                  criteria: [{ criterion: "要点", awarded: 5, max: 10, comment: "" }],
                  comment: "还差一点",
                  nudge: "",
                  weakPoints: ["定向薄弱点"],
                  prescription: "",
                  review: "",
                },
              ],
            });
          }
          return okResult({});
        },
      } as unknown as ModelService;
      const learning = createCurriculumLearning({ store, models });

      const firstExam = await learning.generateExam(ACCOUNT_ID, DOSSIER_ID, "U1");
      expect(firstExam.exam.questions).toHaveLength(3);
      const failed = await learning.submitExam(ACCOUNT_ID, DOSSIER_ID, "U1", {
        Q1: "答 1",
        Q2: "答 2",
        Q3: "答 3",
      });
      expect(failed.result.passed).toBe(false);
      expect(failed.result.total).toBe(20);
      expect(failed.result.max).toBe(30);
      expect(failed.result.mastery?.phase).toBe("remediation");
      expect(failed.patch?.source).toBe("practical");
      expect(failed.patch?.status).toBe("ready");
      expect(failed.patch?.failedConceptIds).toContain("量词边界反例");
      expect(failed.result.mastery?.activePatchId).toBe(failed.patch!.id);
      expect(
        failed.project.patches?.some((patch) => patch.id === failed.patch!.id),
      ).toBe(true);
      const rawAfterFailure = await store.read(ACCOUNT_ID, DOSSIER_ID);
      expect(rawAfterFailure.nodes[0].mastery?.closedBookExamId).toBeUndefined();
      expect(
        rawAfterFailure.nodes[0].mastery?.phase,
      ).toBe("remediation");
      expect(toPublicView(rawAfterFailure).closedBookNodeId).toBeNull();
      const patchId = failed.patch!.id;

      const repaired = await completeRemediationPatch({
        store,
        models,
        accountId: ACCOUNT_ID,
        dossierId: DOSSIER_ID,
        nodeId: "U1",
        patchId,
        answer:
          "我会先翻转量词再否定结论：¬∀x P(x) ⇔ ∃x ¬P(x)，并检查边界条件中量词顺序是否改变依赖关系。",
      });
      expect(repaired.passed).toBe(true);
      expect(repaired.retestReady).toBe(true);
      expect(repaired.patch.status).toBe("retest_ready");
      expect(repaired.mastery.phase).toBe("exam_ready");
      expect(repaired.mastery.activePatchId).toBe(patchId);

      const retest = await learning.generateExam(
        ACCOUNT_ID,
        DOSSIER_ID,
        "U1",
        undefined,
        { mode: "targeted", patchId },
      );
      expect(retest.exam.mode).toBe("targeted");
      expect(retest.exam.questions).toHaveLength(2);
      expect(retest.exam.questions.every((q) => q.prompt.includes("定向新题"))).toBe(true);
      expect(retest.exam.preservedScore).toBe(20);
      expect(retest.exam.preservedMax).toBe(20);
      const rawRetest = await store.read(ACCOUNT_ID, DOSSIER_ID);
      expect(rawRetest.exams.U1?.mode).toBe("targeted");
      expect(rawRetest.exams.U1?.preservedScore).toBe(20);
      expect(rawRetest.exams.U1?.preservedMax).toBe(20);
      expect(rawRetest.nodes[0].mastery?.phase).toBe("exam_active");

      const passed = await learning.submitExam(ACCOUNT_ID, DOSSIER_ID, "U1", {
        Q1: "定向答 1",
        Q2: "定向答 2",
      });
      expect(passed.result.passed).toBe(true);
      expect(passed.result.total).toBe(35);
      expect(passed.result.max).toBe(40);
      expect(passed.result.ratio).toBeCloseTo(0.875, 3);
      expect(passed.result.unlocked).toBe("U2");
      expect(passed.result.nodeStatus).toBe("mastered");
      expect(passed.result.mastery?.phase).toBe("mastered");
      expect(passed.result.mastery?.practicalPassed).toBe(true);
      expect(passed.patch?.status).toBe("resolved");
      expect(passed.project.closedBookNodeId).toBeNull();
      const rawFinal = await store.read(ACCOUNT_ID, DOSSIER_ID);
      expect(rawFinal.nodes[0].status).toBe("mastered");
      expect(rawFinal.nodes[0].mastery?.phase).toBe("mastered");
      expect(rawFinal.nodes[1].status).toBe("learning");
      expect(rawFinal.nodes[0].mastery?.closedBookExamId).toBeUndefined();
      expect(rawFinal.patches?.find((patch) => patch.id === patchId)?.status).toBe(
        "resolved",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
