import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createAnchorService } from "../src/curriculum/anchors";
import { createAnatomyService, sanitizeAnatomyHtml } from "../src/curriculum/anatomy";
import { createGameService, verifyGameHtml } from "../src/curriculum/game";
import { createCurriculumLearning, extractTutorAction, stripStreamingActionBlock } from "../src/curriculum/learning";
import { createOpenmaicService } from "../src/curriculum/openmaic";
import { createBackgroundProfiler, inferDisciplineLens } from "../src/curriculum/profiler";
import { createCurriculumStore } from "../src/curriculum/store";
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
});
