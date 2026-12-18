import { it, expect } from "vitest";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { kernelFixture } from "./kernel-fixture";
import { createApp } from "../src/api/app";
import { SwarmService } from "../src/swarm/service";
import { KernelAuth } from "../src/kernel/auth";
import { KernelService } from "../src/kernel/service";
import type { HarnessFactory } from "../src/kernel/dsh/session";
import { createSensingBus, type SensingBusDeps } from "../src/sensing/bus";
import { configureDocumentStore, storeDocument } from "../src/sensing/documents";
import { wgs84ToGcj02 } from "../src/explore/geo";

const HOME = mkdtempSync(join(tmpdir(), "swarm-blackboard-"));

const queuedPrompts: { sessionId: string; text: string }[] = [];

const io = {
  mkdir: async (path: string) => void (await mkdir(path, { recursive: true, mode: 0o700 })),
  write: async (file: string, body: string) => void (await writeFile(file, body, { mode: 0o600 })),
  remove: async (file: string) => void (await rm(file, { force: true })),
};

/** 这一档只需要一个不建队、不说话的内核：黑板逻辑全部走服务。 */
function quietKernel(): HarnessFactory {
  return () => ({
    session: (id: string) => ({
      run: async () => ({
        sessionId: id,
        events: [{ type: "turn/end", data: { reason: { kind: "completed" } } }],
        finalResponse: "",
      }),
    }),
    resumeSession: async () => ({
      run: async () => ({
        sessionId: "ds-quiet",
        events: [{ type: "turn/end", data: { reason: { kind: "completed" } } }],
        finalResponse: "",
      }),
    }),
    close: async () => {},
    // 真实 SDK 的收件箱排队接口（B13）：测试里记下来就行。
    prompt: async (sessionId: string, blocks: { type: "text"; text: string }[]) => {
      queuedPrompts.push({ sessionId, text: blocks.map((block) => block.text).join("") });
      return "msg-" + queuedPrompts.length;
    },
  });
}

async function setup() {
  const f = await kernelFixture();
  const kernel = new KernelService({
    db: f.db,
    auth: new KernelAuth(generateKeyPairSync("ed25519").privateKey),
    factory: quietKernel(),
    model: "deepseek-v4-flash",
    maxTokens: 4096,
    controlUrl: "http://control:3001",
    layout: {
      home: HOME,
      shimModule: "/app/shim.mjs",
      shimContainerModule: "/app/shim.mjs",
      dshModule: "/app/dsh.mjs",
      restrictPatch: "/opt/restrict.patch.yml",
      pluginEntry: "file:///opt/plugin/index.js",
      swarmPluginEntry: "file:///opt/swarm/index.js",
      shimMode: "host",
      io,
    },
  });
  const swarm = new SwarmService({ db: f.db, kernel, model: "deepseek-v4-flash" });
  kernel.attachSwarm(swarm);
  const created = await swarm.start(f.account, f.dossier, "多 Agent 数量增加是否一定提高研究质量？");
  await swarm.publishPlan(f.account, created.runId, {
    question: "多 Agent 数量增加是否一定提高研究质量？",
    scope: "只查 LLM 多智能体实证研究",
    qualityCriteria: ["有对照实验"],
    routes: [
      { id: "r1", title: "规模曲线", idea: "把 agent 数当自变量", differsBy: "看曲线" },
      { id: "r2", title: "机制与失效", idea: "看聚合与同质化", differsBy: "看机制" },
    ],
    limits: { rounds: 4, minutes: 30 },
  });
  await swarm.confirmPlan(f.account, created.runId, { planVersion: 1 });
  // 队员与路线的登记（MVP-1 的 research_spawn 做的是这件事）。
  await swarm.registerMeta(f.account, created.runId, {
    kind: "member",
    refId: "r1-scout",
    data: { role: "researcher", label: "研究员 01", routeId: "r1", sessionId: "sess-r1" },
  });
  await swarm.registerMeta(f.account, created.runId, {
    kind: "member",
    refId: "r2-mech",
    data: { role: "researcher", label: "研究员 02", routeId: "r2", sessionId: "sess-r2" },
  });
  await swarm.registerMeta(f.account, created.runId, {
    kind: "member",
    refId: "critic",
    data: { role: "critic", label: "反驳 01", routeId: null },
  });
  await swarm.registerMeta(f.account, created.runId, {
    kind: "member",
    refId: "verifier",
    data: { role: "verifier", label: "核实 01", routeId: null },
  });
  return { f, kernel, swarm, runId: created.runId };
}

const evidenceOf = (ref: string, section: string, quote: string) => ({
  source: { kind: "paper", title: "More Agents Is All You Need", ref, version: "v2" },
  locator: { section, quote },
  access: "full_text",
  how: "arXiv HTML 全文",
});

it("黑板：提交结论与证据、追到任务与来源、汇总只出候选、同来源同定位去重、提交幂等", async () => {
  const { f, swarm, runId } = await setup();
  try {
    const submitted = await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "sub-1",
      member: "r1-scout",
      taskId: "task-1",
      claim: {
        text: "在同预算下，agent 数从 1 增到 4 时准确率上升，超过 4 之后收益趋平。",
        basis: "checked_fact",
        conditions: ["同一任务族", "同预算"],
      },
      evidence: [evidenceOf("arXiv:2401.00001", "Table 2", "accuracy rises from 61.2 to 71.4")],
    });
    expect(submitted.claimIds).toHaveLength(1);
    expect(submitted.evidenceIds).toHaveLength(1);

    // 换一次提交、同样的来源与定位：证据不重复记，引用照样成立。
    const second = await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "sub-2",
      member: "r1-scout",
      taskId: "task-1",
      claim: {
        text: "同一张表里，agent 数超过 8 之后方差变大，均值不再上升。",
        basis: "checked_fact",
        conditions: ["同一任务族"],
      },
      evidence: [evidenceOf("arXiv:2401.00001", "Table 2", "accuracy rises from 61.2 to 71.4")],
    });
    expect(second.evidenceIds).toEqual(submitted.evidenceIds);

    const snapshot = await swarm.snapshot(f.account, runId);
    expect(snapshot.claims).toHaveLength(2);
    expect(snapshot.evidence).toHaveLength(1);
    // 阶段结果：核实没接通 → verified 为空、候选进 unverified、没有正式答案。
    expect(snapshot.report).not.toBeNull();
    expect(snapshot.report!.verified).toEqual([]);
    expect(snapshot.report!.answer).toBeNull();
    expect(snapshot.report!.unverified).toHaveLength(2);
    expect(snapshot.report!.sources).toEqual([submitted.evidenceIds[0]]);

    // 结论详情：一路追到证据、任务、队员。
    const detail = await swarm.claimDetail(f.account, runId, submitted.claimIds[0]);
    expect(detail.claim.evidenceIds).toEqual(submitted.evidenceIds);
    expect(detail.evidence[0].source.ref).toBe("arXiv:2401.00001");
    expect(detail.evidence[0].locator).toMatchObject({ section: "Table 2" });
    expect(detail.member).toMatchObject({ id: "r1-scout", label: "研究员 01", role: "researcher" });

    // 证据详情：哪几条结论引用了它。
    const evidenceDetail = await swarm.evidenceDetail(f.account, runId, submitted.evidenceIds[0]);
    expect(evidenceDetail.referencedBy).toHaveLength(2);

    // 提交幂等：同一个 submission_id 重试，原样返回，不记第二遍。
    const retried = await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "sub-1",
      member: "r1-scout",
      claim: { text: "重试的一条不该出现", basis: "inference" },
      evidence: [evidenceOf("arXiv:2401.00002", "§3", "quote")],
    });
    expect(retried.repeated).toBe(true);
    expect(retried.claimIds).toEqual(submitted.claimIds);
    const after = await swarm.snapshot(f.account, runId);
    expect(after.claims).toHaveLength(2);
  } finally {
    await f.close();
  }
}, 120_000);

it("黑板：结论没有证据又不写负结果就拒；负结果可以单独成立", async () => {
  const { f, swarm, runId } = await setup();
  try {
    await expect(
      swarm.submitResearch(f.account, runId, {
        kind: "claim",
        submissionId: "sub-empty",
        member: "r1-scout",
        claim: { text: "加人一定更好，我觉得是这样。", basis: "inference" },
      }),
    ).rejects.toThrow(/证据|负结果/);

    const negative = await swarm.submitResearch(f.account, runId, {
      kind: "negative",
      submissionId: "sub-neg",
      member: "r2-mech",
      claim: {
        text: "没有找到「加人导致质量下降」的直接反例。",
        negative: { searched: "arXiv cs.MA", scope: "2024–2026", notFound: "没有直接反例" },
      },
    });
    expect(negative.claimIds).toHaveLength(1);
    const snapshot = await swarm.snapshot(f.account, runId);
    expect(snapshot.report!.negative).toEqual([negative.claimIds[0]]);

    // 负结果没有证据：详情就该是空的，不能把整块黑板的证据带回来（B6）。
    await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "sub-with-ev",
      member: "r1-scout",
      claim: { text: "另一条带证据的结论，用来确认黑板里确实有证据。", basis: "checked_fact" },
      evidence: [evidenceOf("arXiv:2401.00031", "Table 9", "quote")],
    });
    const negativeDetail = await swarm.claimDetail(f.account, runId, negative.claimIds[0]);
    expect(negativeDetail.claim.evidenceIds).toEqual([]);
    expect(negativeDetail.evidence).toEqual([]);
  } finally {
    await f.close();
  }
}, 120_000);

it("黑板：独立阶段研究员只看自己路线，反驳和负责人看全部", async () => {
  const { f, swarm, runId } = await setup();
  try {
    await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "r1-claim",
      member: "r1-scout",
      routeId: "r1",
      claim: { text: "r1 的候选结论：曲线在 4 附近趋平。", basis: "checked_fact" },
      evidence: [evidenceOf("arXiv:2401.00011", "Table 1", "plateau at 4")],
    });
    await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "r2-claim",
      member: "r2-mech",
      routeId: "r2",
      claim: { text: "r2 的候选结论：同质化会让收益反转。", basis: "inference" },
      evidence: [evidenceOf("arXiv:2401.00012", "§4", "homogeneity hurts")],
    });

    const own = await swarm.queryResearch(f.account, runId, { member: "r1-scout" });
    expect(own.phase).toBe("independent");
    expect(own.claims.map((claim) => claim.routeId)).toEqual(["r1"]);

    // 反驳 / 负责人不受这条裁剪限制。
    const critic = await swarm.queryResearch(f.account, runId, { member: "critic" });
    expect(critic.claims).toHaveLength(2);
    const lead = await swarm.queryResearch(f.account, runId, { member: "lead" });
    expect(lead.claims).toHaveLength(2);

    // 进入第 3 轮（交叉阶段）之后，研究员也能读到别的路线（要全量就说 include: "full"）。
    await f.admin.query("update swarm_run set round=3 where run_id=$1", [runId]);
    const crossed = await swarm.queryResearch(f.account, runId, {
      member: "r1-scout",
      include: "full",
    });
    expect(crossed.phase).toBe("cross");
    expect(crossed.claims).toHaveLength(2);
  } finally {
    await f.close();
  }
}, 120_000);

it("黑板：登记路线同义不新开、标阻塞要原因、重开要新机制；问题求助决定落成留言", async () => {
  const { f, swarm, runId } = await setup();
  try {
    const first = await swarm.registerApproach(f.account, runId, {
      title: "失效机理的对照拆解",
      idea: "按失败模式分类逐条找反例，不碰数量轴",
      approachFamily: "failure-taxonomy",
    });
    expect(first.created).toBe(true);
    const same = await swarm.registerApproach(f.account, runId, {
      title: "失效机理的对照拆解",
      idea: "按失败模式分类逐条找反例，不碰数量轴",
      approachFamily: "failure-taxonomy",
    });
    expect(same.created).toBe(false);
    expect(same.route.id).toBe(first.route.id);

    // 同义改写不新开：标题展开、换了方法族，也算同一条（E7）。
    const expanded = await swarm.registerApproach(f.account, runId, {
      title: "失效机理的对照拆解：按失败模式分类、逐条找反例",
      idea: "按失败模式分类逐条找反例，不碰数量轴（换了个方法族写法）",
      approachFamily: "failure-taxonomy-v2",
    });
    expect(expanded.created).toBe(false);
    expect(expanded.route.id).toBe(first.route.id);
    // 自己造一个不存在的 id，但内容明显是同一条：并到已有的那条上。
    const alias = await swarm.registerApproach(f.account, runId, {
      routeId: "r-9",
      title: "失效机理的对照拆解",
      idea: "按失败模式分类逐条找反例，不碰数量轴",
    });
    expect(alias.created).toBe(false);
    expect(alias.route.id).toBe(first.route.id);

    await expect(
      swarm.registerApproach(f.account, runId, {
        routeId: first.route.id,
        title: "失效机理的对照拆解",
        state: "blocked",
      }),
    ).rejects.toThrow(/阻塞/);

    const blocked = await swarm.registerApproach(f.account, runId, {
      routeId: first.route.id,
      title: "失效机理的对照拆解",
      state: "blocked",
      blockedReason: "arXiv 连续 429，拿不到全文",
      gap: "缺 Table 2 的逐条数字",
    });
    expect(blocked.route.state).toBe("blocked");

    await expect(
      swarm.registerApproach(f.account, runId, {
        routeId: first.route.id,
        title: "规模扫描",
        state: "reopened",
      }),
    ).rejects.toThrow(/新机制/);
    const reopened = await swarm.registerApproach(f.account, runId, {
      routeId: first.route.id,
      title: "失效机理的对照拆解",
      state: "reopened",
      reopenReason: "改用官方 HTML 全文，不再依赖 PDF 下载",
    });
    expect(reopened.route.state).toBe("reopened");

    // 留言：问题 / 求助 / 决定各一条，问题可以指给某个人。
    const question = await swarm.submitResearch(f.account, runId, {
      kind: "question",
      submissionId: "q-1",
      member: "r1-scout",
      text: "同预算下要不要把采样次数也算进调用量？",
      post: { text: "同预算下要不要把采样次数也算进调用量？", to: "lead" },
    });
    const help = await swarm.submitResearch(f.account, runId, {
      kind: "help",
      submissionId: "h-1",
      member: "r2-mech",
      text: "arXiv 429 了，谁能给个能读全文的入口？",
      post: { text: "arXiv 429 了，谁能给个能读全文的入口？" },
    });
    const decision = await swarm.submitResearch(f.account, runId, {
      kind: "decision",
      submissionId: "d-1",
      member: "lead",
      text: "决定：比较口径统一为「同总 token 预算」。",
      post: { text: "决定：比较口径统一为「同总 token 预算」。" },
    });
    expect([question.postIds.length, help.postIds.length, decision.postIds.length]).toEqual([1, 1, 1]);

    const snapshot = await swarm.snapshot(f.account, runId);
    expect(snapshot.posts.map((post) => post.col)).toEqual(["question", "help", "decision"]);
    expect(snapshot.posts[0].to).toBe("lead");
    // 路线状态进了快照（含缺口与阻塞原因）。
    const route = snapshot.routes.find((entry) => entry.id === first.route.id);
    expect(route?.state).toBe("reopened");
    expect(route?.gap).toContain("Table 2");

    // 收尾：路线要跟着停，而且库里也落下来（只推事件的话快照还是「进行中」）。
    await swarm.createIntervention(f.account, runId, { kind: "finish" });
    const settled = await swarm.snapshot(f.account, runId);
    expect(settled.run.state).toBe("partial");
    expect(settled.routes.every((entry) => entry.state === "stopped")).toBe(true);
  } finally {
    await f.close();
  }
}, 120_000);

it("E8：负责人上一句「还在待确认」，用户确认后立刻纠正成系统说明", async () => {
  const f = await kernelFixture();
  try {
    const kernel = new KernelService({
      db: f.db,
      auth: new KernelAuth(generateKeyPairSync("ed25519").privateKey),
      factory: quietKernel(),
      model: "deepseek-v4-flash",
      maxTokens: 4096,
      controlUrl: "http://control:3001",
      layout: {
        home: HOME,
        shimModule: "/app/shim.mjs",
        shimContainerModule: "/app/shim.mjs",
        dshModule: "/app/dsh.mjs",
        restrictPatch: "/opt/restrict.patch.yml",
        pluginEntry: "file:///opt/plugin/index.js",
        swarmPluginEntry: "file:///opt/swarm/index.js",
        shimMode: "host",
        io,
      },
    });
    const swarm = new SwarmService({ db: f.db, kernel, model: "deepseek-v4-flash" });
    kernel.attachSwarm(swarm);
    const created = await swarm.start(f.account, f.dossier, "多 Agent 数量与质量");
    await swarm.publishPlan(f.account, created.runId, {
      question: "多 Agent 数量与质量",
      scope: "只查 LLM 多智能体",
      qualityCriteria: ["有对照"],
      routes: [{ id: "r1", title: "规模曲线", idea: "看曲线", differsBy: "看曲线" }],
      limits: { rounds: 4, minutes: 30 },
    });
    // 负责人这一轮结束时计划还没确认：它说「还没确认」在当时没错。
    await swarm.onTurnOutput(
      f.account,
      created.runId,
      "计划卡在研究台那边还是「待确认」状态，我这边不能替你把自己交的计划批准掉——所以我现在还不能建队。",
    );
    await swarm.confirmPlan(f.account, created.runId, { planVersion: 1 });
    const bus = (
      await f.admin.query(
        `select data from swarm_event where run_id=$1 and type='bus' order by seq`,
        [created.runId],
      )
    ).rows.map((row) => row.data as { type: string; text: string });
    // 确认之后补一条系统说明，别让用户以为卡住了。
    expect(
      bus.some((entry) => entry.type === "system" && /已经过期/.test(entry.text)),
    ).toBe(true);
  } finally {
    await f.close();
  }
}, 120_000);

it("黑板接口：结论详情、证据详情、阶段结果都能按契约形状取到", async () => {
  const { f, swarm, runId } = await setup();
  try {
    const submitted = await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "http-1",
      member: "r1-scout",
      taskId: "task-1",
      claim: { text: "同预算下 agent 数超过 4 之后收益趋平。", basis: "checked_fact" },
      evidence: [evidenceOf("arXiv:2401.00021", "Table 2", "plateau after 4")],
    });
    const app = await createApp({
      pool: f.pool,
      auth: { issuer: "https://swarm-board.fixture/auth/v1", secret: randomUUID() },
      kernel: undefined,
      swarm,
    });
    const cookie = await f.sessionCookie();
    const get = (path: string) =>
      app.request(path, { headers: { Cookie: cookie } });

    const claim = await get(`/v1/swarm/runs/${runId}/claims/${submitted.claimIds[0]}`);
    expect(claim.status).toBe(200);
    const claimBody = (await claim.json()) as any;
    expect(claimBody.claim).toMatchObject({ id: submitted.claimIds[0], version: 1, status: "candidate" });
    expect(claimBody.claim.evidenceIds).toEqual(submitted.evidenceIds);
    expect(claimBody.evidence[0].source.ref).toBe("arXiv:2401.00021");
    expect(claimBody.member.id).toBe("r1-scout");
    expect(claimBody.reviews).toEqual([]);

    const evidence = await get(`/v1/swarm/runs/${runId}/evidence/${submitted.evidenceIds[0]}`);
    expect(evidence.status).toBe(200);
    expect(((await evidence.json()) as any).referencedBy[0].claimId).toBe(submitted.claimIds[0]);

    const report = await get(`/v1/swarm/runs/${runId}/report`);
    expect(report.status).toBe(200);
    const reportBody = (await report.json()) as any;
    expect(reportBody.state).toBe("stage");
    expect(reportBody.verified).toEqual([]);
    expect(reportBody.answer).toBeNull();
    expect(reportBody.unverified).toEqual([submitted.claimIds[0]]);
    expect(reportBody.sources).toEqual([submitted.evidenceIds[0]]);

    // 阶段结果变了要推一条 report 事件（页面不刷新也能更新汇总面）。
    const reports = (
      await f.admin.query(
        "select data from swarm_event where run_id=$1 and type='report' order by seq",
        [runId],
      )
    ).rows;
    expect(reports.length).toBeGreaterThan(0);
    expect((reports.at(-1)!.data as any).unverified).toContain(submitted.claimIds[0]);

    // 不存在的结论 / 证据给 404，不拿空对象冒充。
    expect((await get(`/v1/swarm/runs/${runId}/claims/${randomUUID()}`)).status).toBe(404);
    expect((await get(`/v1/swarm/runs/${runId}/evidence/${randomUUID()}`)).status).toBe(404);
  } finally {
    await f.close();
  }
}, 120_000);

it("审查与门禁：独立反驳、独立核实、两份人、改版作废、两轮上限、报告分区", async () => {
  const { f, swarm, runId } = await setup();
  try {
    // 交一条结论（r1 研究员），由反驳员和核实员分别审。
    const submitted = await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "rev-claim",
      member: "r1-scout",
      claim: {
        text: "同预算下 agent 数超过 4 之后质量不再上升。",
        basis: "checked_fact",
        conditions: ["同一任务族"],
      },
      evidence: [evidenceOf("arXiv:2401.00041", "Table 3", "plateau after 4")],
    });
    const claimId = submitted.claimIds[0];

    // 不能审自己。
    await expect(
      swarm.reviewResearch(f.account, runId, {
        member: "r1-scout",
        claimId,
        kind: "refute",
        verdict: "upheld",
        reason: "自己反驳自己",
      }),
    ).rejects.toThrow(/不能审自己/);

    // 核实必须带自己的证据、且不能只复述。
    await expect(
      swarm.reviewResearch(f.account, runId, {
        member: "critic",
        claimId,
        kind: "verify",
        verdict: "verified",
        reason: "我看了原文",
      }),
    ).rejects.toThrow(/证据/);

    // 反驳成立 → 有争议。
    const refute = await swarm.reviewResearch(f.account, runId, {
      member: "critic",
      claimId,
      kind: "refute",
      verdict: "upheld",
      reason: "表 3 只报了 4 之后的分差，没有控制预算，不能推出「不再上升」。",
    });
    expect(refute.claim.status).toBe("disputed");
    expect(refute.claim.refuteRounds).toBe(1);

    // 反驳者不能再给同一条结论签核实（反驳与核实分人）。
    await expect(
      swarm.reviewResearch(f.account, runId, {
        member: "critic",
        claimId,
        kind: "verify",
        verdict: "verified",
        reason: "我回去复核了一遍，觉得可以签核实。",
        evidence: [evidenceOf("arXiv:2401.00041", "Table 3", "plateau after 4")],
      }),
    ).rejects.toThrow(/分开人做/);

    // 这一版还有没解决的反驳：不能直接签核实，必须先改版本。
    await expect(
      swarm.reviewResearch(f.account, runId, {
        member: "verifier",
        claimId,
        kind: "verify",
        verdict: "verified",
        reason: "回到 §5.2 的 Table 3，固定预算那一列确实在 4 之后持平。",
        evidence: [evidenceOf("arXiv:2401.00041", "§5.2 Table 3", "flat after N=4 under fixed budget")],
      }),
    ).rejects.toThrow(/没解决的反驳/);

    // 改版（补上限定条件）之后才能核实。
    await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "rev-claim-1b",
      member: "r1-scout",
      claim: {
        claimId,
        text: "同预算下 agent 数超过 4 之后质量不再上升（限定：同模型、同提示词、同一任务族）。",
        basis: "checked_fact",
        conditions: ["同一任务族", "同模型同提示词"],
      },
      evidence: [evidenceOf("arXiv:2401.00041", "Table 3", "plateau after 4")],
    });
    const verify = await swarm.reviewResearch(f.account, runId, {
      member: "verifier",
      claimId,
      kind: "verify",
      verdict: "verified",
      reason: "回到 §5.2 的 Table 3，固定预算那一列确实在 4 之后持平。",
      evidence: [evidenceOf("arXiv:2401.00041", "§5.2 Table 3", "flat after N=4 under fixed budget")],
    });
    expect(verify.claim.status).toBe("verified");
    // 反驳 1 条 + 核实 1 条（中间那次被拒的核实不留记录）。
    expect(verify.claim.reviews).toHaveLength(2);

    // 门禁：这条已核实，进正式报告的 verified；answer 取它。
    // 快照里这条也带得出审查记录（页面不打开详情就能看「有几条审查」）。
    let snapshot = await swarm.snapshot(f.account, runId);
    const inSnapshot = snapshot.claims.find((claim) => claim.id === claimId)!;
    expect(inSnapshot.reviews.length).toBeGreaterThanOrEqual(2);
    expect(snapshot.reviews.length).toBeGreaterThanOrEqual(2);
    expect(snapshot.report!.verified).toEqual([claimId]);
    expect(snapshot.report!.answer).toContain("同预算下 agent 数超过 4");

    // 再改一次版：旧的核实作废，不再算已核实。
    const revised = await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "rev-claim-2",
      member: "r1-scout",
      claim: {
        claimId,
        text: "同预算下 agent 数超过 4 之后质量不再上升（限定：同模型、同提示词、同一任务族、同一预算口径）。",
        basis: "checked_fact",
        conditions: ["同一任务族", "同模型同提示词", "同预算口径"],
      },
      evidence: [evidenceOf("arXiv:2401.00041", "Table 3", "plateau after 4")],
    });
    expect(revised.claimIds).toEqual([claimId]);
    snapshot = await swarm.snapshot(f.account, runId);
    expect(snapshot.report!.verified).toEqual([]);
    expect(snapshot.report!.answer).toBeNull();
    expect(snapshot.report!.unverified).toContain(claimId);

    // 两轮反驳上限：第二轮到顶，第三轮拒。
    const second = await swarm.reviewResearch(f.account, runId, {
      member: "critic",
      claimId,
      kind: "refute",
      verdict: "upheld",
      reason: "补充：这张表用的是 AlpacaEval，换任务未必成立。",
    });
    expect(second.claim.refuteRounds).toBe(2);
    await expect(
      swarm.reviewResearch(f.account, runId, {
        member: "critic",
        claimId,
        kind: "refute",
        verdict: "upheld",
        reason: "还想再驳一次",
      }),
    ).rejects.toThrow(/反驳过/);

    // 自动到限结束、但还有分歧 → awaiting_review（报告状态也跟着走），不硬写成完成。
    await f.admin.query("update swarm_run set round=limit_rounds where run_id=$1", [runId]);
    await swarm.onTurnEnd(f.account, runId, "completed");
    snapshot = await swarm.snapshot(f.account, runId);
    expect(snapshot.run.state).toBe("awaiting_review");
    expect(snapshot.report!.state).toBe("awaiting_review");
    expect(snapshot.report!.disputed).toContain(claimId);
  } finally {
    await f.close();
  }
}, 120_000);

it("多轮推进：轮次与阶段由服务端推进，临近额度给 near_limit 与追加建议", async () => {
  const { f, kernel, swarm, runId } = await setup();
  const quiet = async () => {
    for (let i = 0; i < 100 && kernel.liveTurns(runId) > 0; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 20));
  };
  try {
    // 没有任务、没有结论时不会「答完」：先跑起来看轮次怎么推。
    // 交一条候选结论（不核实），这就是「还有未核实的结论」。
    await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "round-claim",
      member: "r1-scout",
      claim: { text: "同预算下 agent 数超过 4 之后质量趋于平坦。", basis: "checked_fact" },
      evidence: [evidenceOf("arXiv:2401.00051", "Table 5", "flat after 4")],
    });

    // 第 2 轮：仍是独立阶段（负责人交完一批也不能收尾，还有候选要核）。
    await quiet();
    await swarm.onTurnEnd(f.account, runId, "completed");
    let run = await swarm.run(f.account, runId);
    expect(run.round).toBe(2);
    expect(run.phase).toBe("independent");

    // 第 3 轮：进交叉阶段。
    await quiet();
    await swarm.onTurnEnd(f.account, runId, "completed");
    run = await swarm.run(f.account, runId);
    expect(run.round).toBe(3);
    expect(run.phase).toBe("cross");

    // 一回合跑得久也要在 80% 时长切 near_limit：这里把活动时长顶到 85% 再看快照。
    await f.admin.query("update swarm_run set active_ms=$2 where run_id=$1", [
      runId,
      Math.round(30 * 60_000 * 0.85),
    ]);
    let near = await swarm.snapshot(f.account, runId);
    expect(near.run.state).toBe("near_limit");
    expect(near.report!.nextSuggestion).toMatchObject({ rounds: 2 });
    // 到限收尾之后建议也要留着（用户看着它决定要不要追加）。
    await f.admin.query("update swarm_run set state='partial' where run_id=$1", [runId]);
    const endedNear = await swarm.snapshot(f.account, runId);
    expect(endedNear.report!.nextSuggestion).toMatchObject({ rounds: 2 });
    await f.admin.query("update swarm_run set active_ms=0, state='running' where run_id=$1", [runId]);

    // 推进到最后一轮 → 同样进 near_limit（仍在跑），并在 report 里给出追加建议。
    await quiet();
    await swarm.onTurnEnd(f.account, runId, "completed");
    run = await swarm.run(f.account, runId);
    expect(run.round).toBe(4);
    expect(run.state).toBe("near_limit");
    const snapshot = await swarm.snapshot(f.account, runId);
    expect(snapshot.report!.nextSuggestion).toMatchObject({ rounds: 2 });
    expect(snapshot.report!.nextSuggestion!.why).toContain("剩余缺口");
    expect(snapshot.report!.state).toBe("stage");
  } finally {
    await f.close();
  }
}, 120_000);

it("B10：负责人交完一批但还有未核实的结论时，服务端推进下一轮并把缺口交回去", async () => {
  const { f, kernel, swarm, runId } = await setup();
  const quiet = async () => {
    for (let i = 0; i < 100 && kernel.liveTurns(runId) > 0; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 20));
  };
  try {
    // 一条候选结论（没核实）：这就是下一轮要补的缺口。
    const submitted = await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "b10-claim",
      member: "r1-scout",
      claim: { text: "同预算下 agent 数超过 4 之后质量趋于平坦。", basis: "checked_fact" },
      evidence: [evidenceOf("arXiv:2401.00061", "Table 6", "flat after 4")],
    });
    const prompts: string[] = [];
    const realSubmit = kernel.submit.bind(kernel);
    kernel.submit = (async (account: string, run: string, options: any = {}) => {
      if (typeof options.prompt === "string") prompts.push(options.prompt);
      return realSubmit(account, run, options);
    }) as typeof kernel.submit;

    await quiet();
    await swarm.onTurnEnd(f.account, runId, "completed");
    const run = await swarm.run(f.account, runId);
    // 收尾条件都不满足（问题还没通过核实）：推进到第 2 轮，不结束。
    expect(run.state).toBe("running");
    expect(run.round).toBe(2);
    // 提示里把未核实的结论当缺口交回负责人，而不是教它分轮。
    const last = prompts.at(-1) ?? "";
    expect(last).toContain(submitted.claimIds[0]);
    expect(last).toContain("还没有通过独立核实");
    expect(last).not.toMatch(/第 [0-9]+ 轮/);

    // 核实通过之后就不再推进：按「问题已回答且通过核实」收尾。
    await swarm.reviewResearch(f.account, runId, {
      member: "critic",
      claimId: submitted.claimIds[0],
      kind: "refute",
      verdict: "rejected",
      reason: "我试着反驳，没找到反例，这一版站得住。",
    });
    await swarm.reviewResearch(f.account, runId, {
      member: "verifier",
      claimId: submitted.claimIds[0],
      kind: "verify",
      verdict: "verified",
      reason: "回到 Table 6 逐字核对，固定预算那一列确实在 4 之后持平。",
      evidence: [evidenceOf("arXiv:2401.00061", "Table 6", "flat after 4")],
    });
    await quiet();
    await swarm.onTurnEnd(f.account, runId, "completed");
    const done = await swarm.run(f.account, runId);
    expect(done.state).not.toBe("running");
    expect(done.stateReason ?? "").toContain("通过核实（1 条）");
    expect(done.stateReason ?? "").not.toContain("没有经过核实");
  } finally {
    await f.close();
  }
}, 120_000);

it("B9：网络抖动转成暂停，不清零活动时长，也不判失败", async () => {
  const { f, kernel, swarm, runId } = await setup();
  try {
    await f.admin.query("update swarm_run set round=2, active_ms=90000 where run_id=$1", [runId]);
    // 直接走挂钩：失败原因是网络类 → 暂停，而不是 failed。
    await swarm.onTurnEnd(f.account, runId, "failed", "MODEL_UPSTREAM_UNAVAILABLE: fetch failed");
    const run = await swarm.run(f.account, runId);
    expect(run.state).toBe("paused");
    expect(run.stateReason ?? "").toContain("模型服务暂时连不上");
    // 活动时长保留（不清零，而且把这一段也算上）。
    expect(run.used.activeMs).toBeGreaterThanOrEqual(90_000);
    expect(run.endReason).toBeUndefined();

    // 真正的逻辑失败仍然判 failed（别把一切都当成网络抖动）。
    await f.admin.query("update swarm_run set state='running' where run_id=$1", [runId]);
    await swarm.onTurnEnd(f.account, runId, "failed", "KERNEL_MAX_TOKENS");
    const failed = await swarm.run(f.account, runId);
    expect(failed.state).toBe("failed");
  } finally {
    await f.close();
  }
}, 120_000);

it("用户点结束时，说明按实际情况写：有已核实就不说「没有经过核实」", async () => {
  const { f, swarm, runId } = await setup();
  try {
    const submitted = await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "finish-claim",
      member: "r1-scout",
      claim: { text: "同预算下 agent 数超过 4 之后质量趋于平坦。", basis: "checked_fact" },
      evidence: [evidenceOf("arXiv:2401.00071", "Table 7", "flat after 4")],
    });
    await swarm.reviewResearch(f.account, runId, {
      member: "critic",
      claimId: submitted.claimIds[0],
      kind: "refute",
      verdict: "rejected",
      reason: "试着反驳没找到反例。",
    });
    await swarm.reviewResearch(f.account, runId, {
      member: "verifier",
      claimId: submitted.claimIds[0],
      kind: "verify",
      verdict: "verified",
      reason: "回 Table 7 逐字核对，固定预算那一列确实在 4 之后持平。",
      evidence: [evidenceOf("arXiv:2401.00071", "Table 7", "flat after 4")],
    });
    await swarm.createIntervention(f.account, runId, { kind: "finish" });
    const run = await swarm.run(f.account, runId);
    expect(run.state).toBe("partial");
    expect(run.stateReason ?? "").toContain("已核实 1 条");
    expect(run.stateReason ?? "").not.toContain("没有经过核实");
  } finally {
    await f.close();
  }
}, 120_000);

it("第二批：mention 投递、redirect 出新版本计划、add_member/extend/divergence 四种卡", async () => {
  const { f, kernel, swarm, runId } = await setup();
  // 空闲投递路径：等上一轮安静内核回合真正收尾，避免与下一句 redirect 撞成「排队中」。
  const quiet = async () => {
    for (let i = 0; i < 100 && kernel.liveTurns(runId) > 0; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 20));
  };
  try {
    await quiet();
    // mention：投递到指定队员，回执是 delivered。
    const mention = await swarm.createIntervention(f.account, runId, {
      kind: "mention",
      text: "请把 Table 3 的预算口径说清楚。",
      target: { memberId: "r1-scout" },
    });
    expect(mention.intervention.kind).toBe("mention");
    expect(mention.intervention.state).toBe("delivered");
    expect(mention.intervention.result ?? "").toContain("r1-scout");

    // redirect：改方向之后负责人交新版本计划，直接接着做（不再等确认）。
    await quiet();
    const redirect = await swarm.createIntervention(f.account, runId, {
      kind: "redirect",
      text: "只看相同总 token 预算下的比较。",
    });
    expect(redirect.intervention.state).toBe("delivered");
    // 收窄口径（加「同预算」）不算扩大范围：新版本直接用，不出范围卡。
    // 改方向之后交的新版本：自动继续（收窄口径不算扩大范围），并带 diffFrom。
    const narrowed = await swarm.publishPlan(f.account, runId, {
      question: "同预算下多 Agent 数量增加是否一定提高研究质量？",
      scope: "只看同总 token 预算的比较",
      qualityCriteria: ["有对照实验", "同预算"],
      routes: [{ id: "r1", title: "规模曲线", idea: "同预算下的曲线", differsBy: "同预算" }],
      limits: { rounds: 4, minutes: 30 },
    });
    expect(narrowed.version).toBe(2);
    expect((await swarm.run(f.account, runId)).state).toBe("running");
    const planV2 = await swarm.snapshot(f.account, runId);
    expect(planV2.plan?.diffFrom?.version).toBe(1);
    expect((planV2.plan?.diffFrom?.changes ?? []).length).toBeGreaterThan(0);
    expect(
      (await f.admin.query(
        "select count(*)::int n from approval where run_id=$1 and kind='swarm_scope'",
        [runId],
      )).rows[0].n,
    ).toBe(0);

    // 扩大范围（问题本身变了）：要用户批一次（swarm_scope 卡），状态回到等确认。
    await swarm.createIntervention(f.account, runId, {
      kind: "redirect",
      text: "把范围扩到评测基准与成本结构。",
    });
    const expanded = await swarm.publishPlan(f.account, runId, {
      question:
        "多 Agent 数量增加是否一定提高研究质量？再加一层：2026 年之后的评测基准与成本结构会怎么改变结论？",
      scope: "原问题 + 评测基准与成本结构",
      qualityCriteria: ["有对照实验", "同预算"],
      routes: [{ id: "r1", title: "规模曲线", idea: "同预算下的曲线", differsBy: "同预算" }],
      limits: { rounds: 4, minutes: 30 },
    });
    expect(expanded.version).toBe(3);
    const afterRedirect = await swarm.run(f.account, runId);
    expect(afterRedirect.state).toBe("awaiting_confirm");
    const cards = await f.admin.query(
      "select id, kind, state, effects from approval where run_id=$1 order by created_at",
      [runId],
    );
    const scope = cards.rows.find((row) => row.kind === "swarm_scope");
    expect(scope).toBeTruthy();
    expect((scope!.effects[0] as any).from).toBe(2);
    expect((scope!.effects[0] as any).to).toBe(3);

    // 批准扩大范围：按新计划继续。
    const decided = await swarm.decideCard(f.account, String(scope!.id), { decision: "approve" });
    expect(decided?.state).toBe("approved");

    // 加人：出 swarm_add_member 卡（含 membersAfter / max）。
    const addMember = await swarm.createIntervention(f.account, runId, {
      kind: "add_member",
      role: "researcher",
      target: { routeId: "r1" },
    });
    expect(addMember.intervention.state).toBe("pending_approval");
    const addCard = await f.admin.query(
      "select id, effects from approval where run_id=$1 and kind='swarm_add_member'",
      [runId],
    );
    expect(addCard.rows).toHaveLength(1);
    expect((addCard.rows[0].effects[0] as any).max).toBe(16);
    const approved = await swarm.decideCard(f.account, String(addCard.rows[0].id), {
      decision: "approve",
    });
    expect(approved?.state).toBe("approved");

    // 追加额度：出 swarm_extend 卡（findings / gaps / suggest / used），批准后额度变长。
    const extend = await swarm.createIntervention(f.account, runId, { kind: "extend" });
    expect(extend.intervention.state).toBe("pending_approval");
    const extendCard = await f.admin.query(
      "select id, effects from approval where run_id=$1 and kind='swarm_extend'",
      [runId],
    );
    const payload = extendCard.rows[0].effects[0] as any;
    expect(payload.suggest).toMatchObject({ rounds: 2 });
    expect(payload.used.rounds).toBeGreaterThanOrEqual(0);
    const before = await swarm.run(f.account, runId);
    await swarm.decideCard(f.account, String(extendCard.rows[0].id), {
      decision: "approve",
      answers: { rounds: 3, minutes: 45 },
    });
    const after = await swarm.run(f.account, runId);
    expect(after.limits.rounds).toBe(before.limits.rounds + 3);
    expect(after.limits.minutes).toBe(before.limits.minutes + 45);

    // 连点两次追加额度只留一张待处理卡（卡上的数字会变，按种类去重）。
    await swarm.createIntervention(f.account, runId, { kind: "extend" });
    const countBefore = (
      await f.admin.query(
        "select count(*)::int n from approval where run_id=$1 and kind='swarm_extend'",
        [runId],
      )
    ).rows[0].n;
    await swarm.createIntervention(f.account, runId, { kind: "extend" });
    const countAfter = (
      await f.admin.query(
        "select count(*)::int n from approval where run_id=$1 and kind='swarm_extend'",
        [runId],
      )
    ).rows[0].n;
    expect(countAfter).toBe(countBefore);
  } finally {
    await f.close();
  }
}, 120_000);

it("小项：answer 优先具体发现，剩余缺口不混路线合并说明", async () => {
  const { f, swarm, runId } = await setup();
  try {
    // 一条核实员的汇总 + 一条研究员的具体发现，两条都核实通过。
    const summary = await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "sum-1",
      member: "verifier",
      claim: { text: "独立核实汇总：本批核了 6 条，其中 3 条属实。", basis: "observation" },
      evidence: [evidenceOf("arXiv:2401.00081", "§1", "summary quote")],
    });
    const finding = await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "find-1",
      member: "r1-scout",
      claim: {
        text: "在固定总预算下，agent 数从 4 加到 8 时准确率不再上升（+0.3pp，落在噪声内）。",
        basis: "checked_fact",
      },
      evidence: [evidenceOf("arXiv:2401.00082", "Table 4", "flat from 4 to 8")],
    });
    // 反驳与核实分人：汇总（verifier 写的）由 r1 反驳、critic 核实；
    // 具体发现（r1 写的）由 critic 反驳、verifier 核实。
    for (const [refuter, claimId] of [
      ["r1-scout", summary.claimIds[0]],
      ["critic", finding.claimIds[0]],
    ] as const) {
      await swarm.reviewResearch(f.account, runId, {
        member: refuter,
        claimId,
        kind: "refute",
        verdict: "rejected",
        reason: "试着反驳没找到反例。",
      });
    }
    for (const [verifier, claimId] of [
      ["critic", summary.claimIds[0]],
      ["verifier", finding.claimIds[0]],
    ] as const) {
      await swarm.reviewResearch(f.account, runId, {
        member: verifier,
        claimId,
        kind: "verify",
        verdict: "verified",
        reason: "回原文核过，数字对得上。",
        evidence: [evidenceOf("arXiv:2401.00082", "Table 4", "flat from 4 to 8")],
      });
    }
    const snapshot = await swarm.snapshot(f.account, runId);
    // 具体发现优先：answer 用的是研究员那条，不是核实员的汇总。
    expect(snapshot.report!.answer).toContain("在固定总预算下");
    expect(snapshot.report!.verified).toHaveLength(2);

    // 合并掉的路线不进剩余缺口。
    await swarm.registerApproach(f.account, runId, {
      title: "规模曲线与成本归一化",
      idea: "把 agent 数量换算到同预算",
      gap: "与 r1 同一条路线，重复登记；已并入 r1，不再单独计一条路线",
    });
    await f.admin.query(
      "update swarm_approach set state='merged' where run_id=$1 and gap like '%重复登记%'",
      [runId],
    );
    const after = await swarm.snapshot(f.account, runId);
    expect(after.report!.gaps.some((gap) => /重复登记|已并入/.test(gap))).toBe(false);
  } finally {
    await f.close();
  }
}, 120_000);

it("B12：负责人忙时插话排队、送到才写已投递、负责人挂了转暂停", async () => {
  const { f, kernel, swarm, runId } = await setup();
  try {
    // 负责人正忙：@队员 与 改方向 都不能另起回合，只能排进收件箱（SDK prompt 队列）。
    (kernel as any).isLive = () => true;
    const queued: { sessionId: string; text: string }[] = [];
    (kernel as any).queuePrompt = async (
      _account: string,
      _runId: string,
      sessionId: string,
      text: string,
    ) => {
      queued.push({ sessionId, text });
      return { ok: true, id: "msg-" + queued.length };
    };
    const mention = await swarm.createIntervention(f.account, runId, {
      kind: "mention",
      text: "先看同预算这一格。",
      target: { memberId: "r1-scout" },
    });
    expect(mention.intervention.state).toBe("received");
    expect(mention.intervention.result ?? "").toContain("已排队");

    const redirect = await swarm.createIntervention(f.account, runId, {
      kind: "redirect",
      text: "只看相同总 token 预算下的比较。",
    });
    expect(redirect.intervention.state).toBe("received");

    // 队员与负责人各取自己的：@队员 那条只排在队员名下。
    const forMember = await swarm.pendingFor(f.account, runId, "r1-scout");
    expect(forMember).toHaveLength(1);
    expect(forMember[0].text).toContain("先看同预算这一格");
    const forLead = await swarm.pendingFor(f.account, runId, "lead");
    expect(forLead).toHaveLength(1);
    expect(forLead[0].text).toContain("只看相同总 token 预算");

    // B16：这一轮在跑时控制面只排队，由插件在步骤边界 steer（不再自己排一份到下一回合）。
    expect(queued).toHaveLength(0);

    // 真送到之后才写「已投递」。
    await swarm.markDelivered(f.account, runId, forMember.map((entry) => entry.id));
    const afterDelivery = await swarm.snapshot(f.account, runId);
    const delivered = afterDelivery.interventions.find((entry) => entry.id === mention.intervention.id)!;
    expect(delivered.state).toBe("delivered");
    expect(delivered.result ?? "").toContain("已送到");

    // 批卡后的指令也一样：负责人忙就排队，回执说清「下一步送到」。
    const addMember = await swarm.createIntervention(f.account, runId, { kind: "add_member" });
    const card = (
      await f.admin.query(
        "select id from approval where run_id=$1 and kind='swarm_add_member' and state='pending'",
        [runId],
      )
    ).rows[0];
    const decided = await swarm.decideCard(f.account, String(card.id), { decision: "approve" });
    expect(decided?.note ?? "").toContain("下一步送到");
    expect((await swarm.pendingFor(f.account, runId, "lead")).length).toBeGreaterThan(0);

    // 真的按这张卡（角色 researcher）建出新人才算「已执行」。
    await swarm.registerMeta(f.account, runId, {
      kind: "member",
      refId: "extra-01",
      data: { role: "researcher", label: "补招 01", routeId: "r9", cardId: String(card.id) },
    });
    const afterJoin = await swarm.snapshot(f.account, runId);
    const addEntry = afterJoin.interventions.find((entry) => entry.id === addMember.intervention.id)!;
    expect(addEntry.state).toBe("applied");
    expect(addEntry.result ?? "").toContain("已按这张卡");

    // 负责人的那一轮挂了：群研转暂停并写清原因（不能还显示「运行中」）。
    await f.admin.query("update swarm_run set state='running' where run_id=$1", [runId]);
    await swarm.onLeadTurnFailed(f.account, runId, "failed", "KERNEL_FAILED");
    const paused = await swarm.run(f.account, runId);
    expect(paused.state).toBe("paused");
    // 说明写人话，不贴原始报错。
    expect(paused.stateReason ?? "").toContain("负责人的运行时意外退出了");
    expect(paused.stateReason ?? "").not.toContain("exit code");
  } finally {
    await f.close();
  }
}, 120_000);

it("B14：加人指令真的送到负责人，且只有这张卡建出来的那个角色才算已执行", async () => {
  const { f, kernel, swarm, runId } = await setup();
  try {
    // 负责人忙：加人指令只能排队，不能另起回合。
    (kernel as any).isLive = () => true;
    const queued: { sessionId: string; text: string }[] = [];
    (kernel as any).queuePrompt = async (
      _a: string,
      _r: string,
      sessionId: string,
      text: string,
    ) => {
      queued.push({ sessionId, text });
      return { ok: true, id: "msg-" + queued.length };
    };
    await swarm.createIntervention(f.account, runId, { kind: "add_member", role: "critic" });
    const card = (
      await f.admin.query(
        "select id from approval where run_id=$1 and kind='swarm_add_member' and state='pending'",
        [runId],
      )
    ).rows[0];
    const decided = await swarm.decideCard(f.account, String(card.id), { decision: "approve" });
    expect(decided?.note ?? "").toContain("已排进负责人的收件箱");
    // B16：这一轮在跑时控制面只排队（由插件在步骤边界 steer），不再另排一份到下一回合。
    expect(queued).toHaveLength(0);
    const pendingInstruction = await f.admin.query(
      "select text, state from swarm_inbox where run_id=$1 and kind='instruction'",
      [runId],
    );
    expect(pendingInstruction.rows[0]?.state).toBe("queued");
    expect(String(pendingInstruction.rows[0]?.text ?? "")).toContain("research_spawn");

    // 计划编制里本来就有 1 名 critic（setup 已登记），人数没超过编制：还不算。
    let snapshot = await swarm.snapshot(f.account, runId);
    let entry = snapshot.interventions.find((item) => item.kind === "add_member")!;
    expect(entry.state).toBe("received");

    // 真正按这张卡建的第二名 critic（research_spawn 带卡号）才算「已执行」。
    await swarm.registerMeta(f.account, runId, {
      kind: "member",
      refId: "extra-critic",
      data: { role: "critic", label: "补招 02", routeId: null, cardId: String(card.id) },
    });
    snapshot = await swarm.snapshot(f.account, runId);
    entry = snapshot.interventions.find((item) => item.kind === "add_member")!;
    expect(entry.state).toBe("applied");
    expect(entry.result ?? "").toContain("extra-critic");
    expect(entry.result ?? "").toContain(String(card.id).slice(0, 8));
  } finally {
    await f.close();
  }
}, 120_000);

it("B15：待送消息取即领走，同一张加人卡建出一人就关掉", async () => {
  const { f, kernel, swarm, runId } = await setup();
  try {
    (kernel as any).isLive = () => true;
    (kernel as any).queuePrompt = async () => ({ ok: true, id: "msg-1", mode: "steer" });
    await swarm.createIntervention(f.account, runId, {
      kind: "mention",
      text: "B15：只看同预算。",
      target: { memberId: "r1-scout" },
    });
    // 第一次取走，第二次就取不到了（不再重复投递）。
    const first = await swarm.pendingFor(f.account, runId, "r1-scout", true);
    expect(first).toHaveLength(1);
    const second = await swarm.pendingFor(f.account, runId, "r1-scout", true);
    expect(second).toHaveLength(0);
    const dbState = await f.admin.query(
      "select state from swarm_inbox where run_id=$1 and target='r1-scout'",
      [runId],
    );
    expect(dbState.rows[0]?.state).toBe("handed");

    // 会话里真的出现这条消息之后，才从 handed 变 delivered（payload 就是消息本身）。
    await f.admin.query(
      `insert into event(account_id,dossier_id,run_id,kind,action,payload,dedupe_key)
       values($1,$2,$3,'dsh','user/message',$4,$5)`,
      [
        f.account,
        f.dossier,
        runId,
        JSON.stringify({
          id: crypto.randomUUID(),
          role: "user",
          source: { kind: "user-rpc" },
          content: [{ type: "text", text: "B15：只看同预算。" }],
        }),
        `b15-${runId}-${crypto.randomUUID()}`,
      ],
    );
    await swarm.snapshot(f.account, runId);
    const delivered = await f.admin.query(
      "select state from swarm_inbox where run_id=$1 and target='r1-scout'",
      [runId],
    );
    expect(delivered.rows[0]?.state).toBe("delivered");

    // 一张加人卡只对应一次建人：建出一名之后卡被关掉。
    await swarm.createIntervention(f.account, runId, { kind: "add_member", role: "critic" });
    const card = (
      await f.admin.query(
        "select id from approval where run_id=$1 and kind='swarm_add_member' and state='pending'",
        [runId],
      )
    ).rows[0];
    await swarm.decideCard(f.account, String(card.id), { decision: "approve" });
    await swarm.registerMeta(f.account, runId, {
      kind: "member",
      refId: "critic-2",
      data: { role: "critic", label: "第二反驳", routeId: null, cardId: String(card.id) },
    });
    await swarm.snapshot(f.account, runId);
    const applied = await f.admin.query(
      "select state, consumed_at from approval where id=$1",
      [card.id],
    );
    expect(applied.rows[0]?.state).toBe("approved");
    expect(applied.rows[0]?.consumed_at).not.toBeNull();
  } finally {
    await f.close();
  }
}, 120_000);

it("第三批：精读关联同一结论同一证据只建一次，再点接着精读", async () => {
  const { randomUUID } = await import("node:crypto");
  const { f, swarm, runId } = await setup();
  try {
    const submitted = await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "read-claim",
      member: "r1-scout",
      claim: { text: "同预算下 agent 数超过 4 之后质量趋于平坦。", basis: "checked_fact" },
      evidence: [evidenceOf("arXiv:2401.00091", "Table 9", "flat after 4")],
    });
    const started: string[] = [];
    const dossiers: string[] = [];
    const startRead = async (dossierId: string) => {
      started.push(dossierId);
      return { runId: randomUUID() };
    };
    const createRead = async () => {
      const id = randomUUID();
      dossiers.push(id);
      return { id };
    };
    const first = await swarm.linkRead(
      f.account,
      runId,
      submitted.claimIds[0],
      submitted.evidenceIds[0],
      startRead,
      createRead,
    );
    expect(first.resumed).toBe(false);
    expect(dossiers).toHaveLength(1);
    expect(first.href).toContain(first.readDossierId);

    const again = await swarm.linkRead(
      f.account,
      runId,
      submitted.claimIds[0],
      submitted.evidenceIds[0],
      startRead,
      createRead,
    );
    expect(again.resumed).toBe(true);
    expect(again.readDossierId).toBe(first.readDossierId);
    expect(dossiers).toHaveLength(1); // 不会建第二份精读档案
  } finally {
    await f.close();
  }
}, 120_000);

it("17 返工：否定式结论读不全不能判已核实；事实结论照旧", async () => {
  const { f, swarm, runId } = await setup();
  try {
    const negative = await swarm.submitResearch(f.account, runId, {
      kind: "negative",
      submissionId: "neg-17",
      member: "r1-scout",
      claim: {
        text: "在 arXiv 的这篇论文里没有给成本数字。",
        negative: { searched: "arXiv:2401.00001 全文", scope: "v3", notFound: "没有成本数字" },
      },
    });
    // 读不全（只读了摘要）却想判已核实：拦下。
    await expect(
      swarm.reviewResearch(f.account, runId, {
        member: "verifier",
        claimId: negative.claimIds[0],
        kind: "verify",
        verdict: "verified",
        reason: "回原文核过，确实没写成本。",
        readCompleteness: "partial",
        evidence: [evidenceOf("arXiv:2401.00001", "摘要", "no cost mentioned")],
      }),
    ).rejects.toThrow(/读不全/);

    // 理由里自己写了「截断」：也不能判已核实。
    await expect(
      swarm.reviewResearch(f.account, runId, {
        member: "verifier",
        claimId: negative.claimIds[0],
        kind: "verify",
        verdict: "verified",
        reason: "ar5iv 中间章节被截断，无法穷举，但应该没有。",
        readCompleteness: "full",
        evidence: [evidenceOf("arXiv:2401.00001", "§5", "cost")],
      }),
    ).rejects.toThrow(/读不全|核不了|打不开/);

    // B2：非否定式的结论也不能靠「读不全」的核实拿「已核实」。
    const fact = await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "fact-b2",
      member: "r1-scout",
      claim: { text: "四家里只有 World Anvil 有平台状态字段。", basis: "checked_fact" },
      evidence: [evidenceOf("arXiv:2401.00001", "§2", "platform status field")],
    });
    await expect(
      swarm.reviewResearch(f.account, runId, {
        member: "verifier",
        claimId: fact.claimIds[0],
        kind: "verify",
        verdict: "verified",
        reason: "这条我核不了，如实写「打不开」。",
        readCompleteness: "partial",
        evidence: [evidenceOf("arXiv:2401.00001", "§2", "platform status")],
      }),
    ).rejects.toThrow(/读不全|核不了|打不开/);

    // 正确做法：读不全就判 not_verifiable（进「证据不足」）。
    const shrunk = await swarm.reviewResearch(f.account, runId, {
      member: "verifier",
      claimId: negative.claimIds[0],
      kind: "verify",
      verdict: "not_verifiable",
      reason: "全文没读完，只能确认摘要里没有。",
      readCompleteness: "partial",
      evidence: [evidenceOf("arXiv:2401.00001", "摘要", "no cost in abstract")],
    });
    expect(shrunk.claim.status).toBe("insufficient");

    // 读全了（full）且理由里没有「截断」：否定式结论可以判已核实。
    const second = await swarm.submitResearch(f.account, runId, {
      kind: "negative",
      submissionId: "neg-17b",
      member: "r2-mech",
      claim: {
        text: "这篇论文的附录里没有给出逐项成本。",
        negative: { searched: "PDF 附录 A–C", scope: "v3", notFound: "没有逐项成本" },
      },
    });
    const ok = await swarm.reviewResearch(f.account, runId, {
      member: "verifier",
      claimId: second.claimIds[0],
      kind: "verify",
      verdict: "verified",
      reason: "用 bash 把 PDF 全文转文本后搜 cost/budget/token，附录逐页看过，确实没有。",
      readCompleteness: "full",
      evidence: [evidenceOf("arXiv:2401.00001", "附录 A", "no per-item cost")],
    });
    expect(ok.claim.status).toBe("verified");
  } finally {
    await f.close();
  }
}, 120_000);

it("17 返工：黑板默认只回摘要与增量，按 id 取全文，成稿进 report.narrative", async () => {
  const { f, swarm, runId } = await setup();
  try {
    const first = await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "q-17-1",
      member: "r1-scout",
      claim: { text: "第一条：同预算下 4 个 agent 之后收益趋平。", basis: "checked_fact" },
      evidence: [evidenceOf("arXiv:2401.00101", "Table 3", "flat after 4")],
    });
    const initial = await swarm.queryResearch(f.account, runId, { member: "r1-scout" });
    expect(initial.mode).toBe("summary");
    expect(initial.claims).toHaveLength(1);
    // 摘要里没有全文，只有一句话 + 个数。
    const summary = initial.claims[0] as { summary: string; evidenceCount: number; text?: string };
    expect(summary.summary).toContain("同预算下");
    expect(summary.text).toBeUndefined();
    expect(summary.evidenceCount).toBe(1);

    // 第二条之后：同一个成员再读，只回增量。
    await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "q-17-2",
      member: "r1-scout",
      routeId: "r1",
      claim: { text: "第二条：异质组在 N=4–12 有 +8~14pp。", basis: "checked_fact" },
      evidence: [evidenceOf("arXiv:2401.00102", "Table 8", "+8pp at N=8")],
    });
    const delta = await swarm.queryResearch(f.account, runId, { member: "r1-scout" });
    expect(delta.claims).toHaveLength(1);
    expect((delta.claims[0] as { summary: string }).summary).toContain("第二条");
    expect(delta.since).toBeGreaterThanOrEqual(1);

    // 按 id 取全文 + 证据。
    const single = await swarm.queryResearch(f.account, runId, {
      member: "r1-scout",
      claimId: first.claimIds[0],
    });
    expect(single.mode).toBe("full");
    expect((single.claims[0] as { text: string }).text).toContain("第一条");
    expect(single.evidence).toHaveLength(1);

    // 成稿：负责人写，进 report.narrative；引用不存在的 id 会被指出来。
    const narrative = await swarm.writeNarrative(f.account, runId, {
      member: "lead",
      markdown:
        `# 结论\n\n第一条（${first.claimIds[0]}）可信。\n\n## 缺口\n\n- 还没有对照实验。\n- 另外 ${"0".repeat(8)}-0000-4000-8000-000000000000 这个引用不存在。`,
    });
    expect(narrative.citedClaims).toBeGreaterThanOrEqual(1);
    expect(narrative.unknownCitations).toHaveLength(1);
    const snapshot = await swarm.snapshot(f.account, runId);
    expect(snapshot.report?.narrative ?? "").toContain("# 结论");

    // 只有负责人能写成稿。
    await expect(
      swarm.writeNarrative(f.account, runId, { member: "r1-scout", markdown: "x".repeat(60) }),
    ).rejects.toThrow(/负责人/);
  } finally {
    await f.close();
  }
}, 120_000);

it("18 广度：证据来路自动判定（搜出来的 / 引用里的 / 已知网址）", async () => {
  const { f, swarm, runId } = await setup();
  try {
    await f.admin.query(
      `insert into swarm_source_hit(account_id,run_id,url,kind) values
         ($1,$2,'https://worldanvil.com/features','search'),
         ($1,$2,'https://example.org/aeon','citation')`,
      [f.account, runId],
    );
    const searched = await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "disc-1",
      member: "r1-scout",
      claim: { text: "World Anvil 提供事件-时间轴联动。", basis: "checked_fact" },
      evidence: [evidenceOf("https://worldanvil.com/features", "Timeline", "event timeline")],
    });
    const cited = await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "disc-2",
      member: "r1-scout",
      claim: { text: "Aeon 做时间约束。", basis: "checked_fact" },
      evidence: [evidenceOf("https://example.org/aeon", "docs", "constraints")],
    });
    const known = await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "disc-3",
      member: "r1-scout",
      claim: { text: "其他产品没有这个字段。", basis: "checked_fact" },
      evidence: [evidenceOf("https://folklore.io/docs", "docs", "no status field")],
    });
    const byId = new Map(
      (await swarm.snapshot(f.account, runId)).evidence.map((entry) => [entry.id, entry]),
    );
    const discoveryOf = (claimId: string) => {
      const claim = (searched.claimIds.includes(claimId) ? searched : cited.claimIds.includes(claimId) ? cited : known);
      void claim;
    };
    void discoveryOf;
    const snapshot = await swarm.snapshot(f.account, runId);
    const pick = (ref: string) =>
      snapshot.evidence.find((entry) => String(entry.source.ref).includes(ref))?.discovery;
    expect(pick("worldanvil.com")).toBe("search");
    expect(pick("example.org/aeon")).toBe("citation");
    expect(pick("folklore.io")).toBe("known-url");
    expect(snapshot.report?.discoveryCounts).toMatchObject({ search: 1, citation: 1, knownUrl: 1 });
    void byId;
    const coverage = await swarm.coverage(f.account, runId);
    expect(coverage.axes.length).toBeGreaterThan(0);
  } finally {
    await f.close();
  }
}, 120_000);

it("18 广度：覆盖视图把「提到但没查」的名字列出来，并进缺口", async () => {
  const { extractNames, buildCoverage } = await import("../src/swarm/coverage");
  const names = extractNames(
    "World Anvil 可以做时间轴；Aeon Timeline 能逐条标红；《51码字》是国内的写作工具；Wikidata 区分未知与确定没有。",
  );
  expect(names).toContain("World Anvil");
  expect(names).toContain("Aeon Timeline");
  expect(names.some((name) => name.includes("51码字") || name.includes("51码字".slice(0, 3)))).toBe(true);
  // 单个首字母大写的普通词不再当名字（E2 的噪声来源）；带数字/多词/驼峰才留。
  expect(names.some((name) => name === "Wikidata")).toBe(false);

  const coverage = buildCoverage({
    routes: [{ id: "r1", title: "产品盘点" }],
    claims: [
      {
        id: "c1",
        text: "World Anvil 有时间轴；Aeon Timeline 更严格；OnlyWorlds 没查到。",
        routeId: "r1",
        evidenceIds: ["e1"],
      },
    ],
    evidence: [
      {
        id: "e1",
        claimIds: ["c1"],
        source: { title: "World Anvil features", ref: "https://worldanvil.com" },
        locator: { quote: "event timeline" },
      },
    ],
  });
  const axis = coverage.axes[0];
  expect(axis.checked).toContain("World Anvil");
  expect(axis.mentioned).toContain("Aeon Timeline");
  expect(axis.mentioned).toContain("OnlyWorlds");
  const { coverageGaps } = await import("../src/swarm/coverage");
  expect(coverageGaps(coverage).join("\n")).toContain("OnlyWorlds");
});

it("D5：反驳者更正/撤回后，新版本的核实不再被旧反驳挡住", async () => {
  const { f, swarm, runId } = await setup();
  try {
    const first = await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "d5-1",
      member: "r1-scout",
      claim: { text: "发布页正文里没有写出任何商用或署名条款。", basis: "checked_fact" },
      evidence: [evidenceOf("https://itch.io/game", "正文", "no license terms")],
    });
    const claimId = first.claimIds[0];
    // 两轮反驳都成立（上限用满）
    for (const round of [1, 2]) {
      await swarm.reviewResearch(f.account, runId, {
        member: "critic",
        claimId,
        kind: "refute",
        verdict: "upheld",
        reason: `第 ${round} 轮：查的是错页面。`,
        evidence: [evidenceOf("https://itch.io/game", "正文", "page moved")],
      });
    }
    // 核实被拦：这一版还有未解决的反驳
    await expect(
      swarm.reviewResearch(f.account, runId, {
        member: "verifier",
        claimId,
        kind: "verify",
        verdict: "verified",
        reason: "回原文核对过。",
        readCompleteness: "full",
        evidence: [evidenceOf("https://itch.io/game", "正文", "terms")],
      }),
    ).rejects.toThrow(/没解决的反驳/);

    // 反驳者更正自己那条（撤回）：两轮上限之外也能收回
    const corrected = await swarm.reviewResearch(f.account, runId, {
      member: "critic",
      claimId,
      kind: "refute",
      verdict: "rejected",
      reason: "更正：我上一条反驳是针对旧版本的，撤回。",
      evidence: [],
    });
    expect(corrected.claim.status).not.toBe("disputed");

    // 现在核实能过
    const verified = await swarm.reviewResearch(f.account, runId, {
      member: "verifier",
      claimId,
      kind: "verify",
      verdict: "verified",
      reason: "回原文（raw LICENSE）核对过，正文确实没有商用条款。",
      readCompleteness: "full",
      evidence: [evidenceOf("https://itch.io/game", "正文", "no terms")],
    });
    expect(verified.claim.status).toBe("verified");
  } finally {
    await f.close();
  }
}, 120_000);

it("D3：到限（或已收尾）之后不再允许新增任务", async () => {
  const { f, swarm, runId } = await setup();
  try {
    await f.admin.query("update swarm_run set state='awaiting_review' where run_id=$1", [runId]);
    await expect(
      swarm.registerMeta(f.account, runId, {
        kind: "task",
        refId: "task-new",
        data: { title: "到限后又开的新任务", routeId: "r1" },
      }),
    ).rejects.toThrow(/到限/);
    // 轮数用满但状态还在跑：同样拦。
    await f.admin.query(
      "update swarm_run set state='running', round=4, limit_rounds=4 where run_id=$1",
      [runId],
    );
    await expect(
      swarm.registerMeta(f.account, runId, {
        kind: "task",
        refId: "task-new-2",
        data: { title: "轮数用满后新开", routeId: "r1" },
      }),
    ).rejects.toThrow(/到限/);
    // 成员登记不受影响
    await expect(
      swarm.registerMeta(f.account, runId, {
        kind: "member",
        refId: "critic",
        data: { label: "反驳员" },
      }),
    ).resolves.toBeTruthy();
  } finally {
    await f.close();
  }
}, 120_000);

it("D2：覆盖情况直接出现在快照和报告里，不用调工具；涨得多才提醒一次", async () => {
  const { f, swarm, runId } = await setup();
  try {
    await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "d2-1",
      member: "r1-scout",
      claim: {
        text:
          "World Anvil 有时间轴；Aeon Timeline 更严格；OnlyWorlds 没查到；《51码字》是国内写作工具；Wikidot 也有。",
        basis: "checked_fact",
      },
      evidence: [evidenceOf("https://worldanvil.com/features", "Timeline", "event timeline")],
    });
    const snapshot = await swarm.snapshot(f.account, runId);
    // 快照里就有，不需要负责人调 research_coverage。
    expect(snapshot.coverage).toBeTruthy();
    expect(snapshot.coverage?.mentionedTotal ?? 0).toBeGreaterThan(0);
    const anyAxis = snapshot.coverage?.axes.find((entry) => entry.checked.length + entry.mentioned.length > 0);
    expect(anyAxis?.checked.some((name) => name.includes("World Anvil"))).toBe(true);
    expect(anyAxis?.mentioned.length ?? 0).toBeGreaterThan(0);
    // 报告里也带一份。
    expect(snapshot.report?.coverage?.mentionedTotal).toBe(
      snapshot.coverage?.mentionedTotal,
    );
  } finally {
    await f.close();
  }
}, 120_000);

it("E1：分歧卡驳回（按有争议写入）在同一事务里收尾，运行不再停在 awaiting_review", async () => {
  const { f, swarm, runId } = await setup();
  try {
    await f.admin.query(
      "update swarm_run set state='awaiting_review', state_reason='先看你决定按有争议写入，还是再查一轮' where run_id=$1",
      [runId],
    );
    {
      const inserted = await f.admin.query(
        `insert into approval(id,account_id,run_id,dossier_id,kind,title,effects,risk,state,effect_key)
         values(gen_random_uuid(),$1,$2,(select dossier_id from swarm_run where run_id=$2),'swarm_divergence','报告前还有分歧',$3,'read','pending',$4)
         returning id`,
        [f.account, runId, JSON.stringify([{ kind: "swarm_divergence", claims: [] }]), `swarm_divergence:${runId}`],
      );
      const decided = await swarm.decideCard(f.account, String(inserted.rows[0].id), { decision: "reject" });
      expect(decided?.state).toBe("rejected");
    }
    const row = await f.admin.query(
      "select state, end_reason, ended_at from swarm_run where run_id=$1",
      [runId],
    );
    expect(row.rows[0]).toMatchObject({ state: "partial", end_reason: "user_wrote_disputes" });
    expect(row.rows[0].ended_at).not.toBeNull();
    const approval = await f.admin.query(
      "select state from approval where account_id=$1 and kind='swarm_divergence'",
      [f.account],
    );
    expect(["approved", "rejected"]).toContain(String(approval.rows[0]?.state));
  } finally {
    await f.close();
  }
}, 120_000);

// ── 第二批：共用感知 / 机械质检 / 双路径签核定向用例 ─────────────────

async function setupV2Sensing(options: {
  preflight?: SensingBusDeps["preflight"];
  geo?: SensingBusDeps["geo"];
} = {}) {
  const f = await kernelFixture();
  const home = mkdtempSync(join(tmpdir(), "swarm-sensing-"));
  configureDocumentStore({ database: f.db, kernelHome: home });
  const runId = f.run;
  const dossierId = f.dossier;
  const contract = {
    version: 2,
    question: "核查论文介绍页与代码来源",
    mode: "audit",
    targets: [{ targetId: "M17", label: "微积分讲义" }],
    coverageDimensions: [{ id: "original", label: "原件", minVerified: 1 }],
    assetRequirements: [],
    budget: { rounds: 4, minutes: 30, maxConcurrent: 2, maxCny: 5 },
    deliverySchema: { type: "object" },
  };
  await f.admin.query(
    `insert into swarm_run(account_id,run_id,dossier_id,question,state,round,plan_version,
       limit_rounds,limit_minutes,active_ms,driver_version,contract,lead_session,started_at)
     values($1,$2,$3,$4,'running',1,1,4,30,0,2,$5,'sess-lead',now())`,
    [f.account, runId, dossierId, contract.question, JSON.stringify(contract)],
  );
  const web = {
    providerHost: "api.deepseek.com",
    execute: async () => ({
      ok: false,
      status: 503,
      code: "WEB_PROVIDER_ERROR",
      message: "test stub",
      body: {},
      targetOrigin: null,
      queries: [],
    }),
    search: async () => ({
      ok: false,
      status: 503,
      code: "WEB_PROVIDER_ERROR",
      message: "test stub",
      body: {},
      targetOrigin: null,
      queries: [],
    }),
    fetch: async () => ({
      ok: false,
      status: 503,
      code: "WEB_PROVIDER_ERROR",
      message: "test stub",
      body: {},
      targetOrigin: null,
      queries: [],
    }),
  } as unknown as SensingBusDeps["web"];
  const bus = createSensingBus(
    {
      database: f.db,
      web,
      ...(options.preflight ? { preflight: options.preflight } : {}),
      ...(options.geo ? { geo: options.geo } : {}),
    },
    {
      account: f.account,
      dossier: dossierId,
      run: runId,
      member: "lead",
      role: "lead",
      sessionId: "sess-lead",
    },
  );
  const stubKernel = {
    submit: async (_account: string, run: string) => ({ runId: run, sessionId: "ds-quiet", resume: false }),
    isLive: () => false,
    queuePrompt: async () => ({ ok: false as const, reason: "unused" }),
    cancel: async () => "cancelled" as const,
  };
  const swarm = new SwarmService({
    db: f.db,
    kernel: stubKernel as never,
    model: "deepseek-v4-flash",
    sensingBus: bus,
  });
  for (const [refId, role, routeId, sessionId] of [
    ["r1-scout", "researcher", "r1", "sess-r1"],
    ["critic", "critic", null, "sess-critic"],
    ["verifier", "verifier", null, "sess-verifier"],
  ] as const) {
    await swarm.registerMeta(f.account, runId, {
      kind: "member",
      refId,
      data: { role, label: refId, ...(routeId ? { routeId } : {}), sessionId },
    });
  }
  return { f, swarm, bus, runId, dossierId, home };
}

it("第二批 Preflight：URL 精确匹配拦 unseen_url，介绍页 hub_only 退回已抽深链候选", async () => {
  const { f, swarm, runId, home } = await setupV2Sensing();
  try {
    await storeDocument({
      account: f.account,
      runId,
      url: "https://example.com/paper",
      finalUrl: "https://example.com/paper",
      title: "论文正文页",
      pageType: "article",
      markdown: "# 摘要\n\n这是论文正文页的摘要与结果。\n\n## 结论\n\n同预算下收益趋平。\n",
      httpStatus: 200,
    });
    await storeDocument({
      account: f.account,
      runId,
      url: "https://example.com/intro",
      finalUrl: "https://example.com/intro",
      title: "论文介绍页目录",
      pageType: "hub_index",
      markdown: "# 目录\n\n这是论文介绍页，只列原文入口。\n",
      httpStatus: 200,
      candidates: [
        {
          id: "deep-1",
          kind: "link",
          url: "https://example.com/deep/paper.pdf",
          title: "原文 PDF",
        },
      ],
    });

    const exact = await swarm.probeAsset(f.account, runId, {
      kind: "url",
      url: "https://example.com/paper",
    });
    expect(exact.passed).toBe(true);

    // 同站不同路径不授权。
    const unseen = await swarm.probeAsset(f.account, runId, {
      kind: "url",
      url: "https://example.com/other",
    });
    expect(unseen).toMatchObject({ passed: false, reason: "unseen_url" });

    const unseenSubmit = await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "unseen-url-submit",
      member: "r1-scout",
      claim: { text: "同预算下 agent 数超过 4 之后收益趋于平坦。", basis: "checked_fact" },
      evidence: [
        {
          source: { kind: "web", title: "未授权路径", ref: "https://example.com/other" },
          locator: { section: "摘要", quote: "收益趋平" },
          access: "full_text",
          how: "抓取页面",
        },
      ],
    });
    // 未落 CAS 的 URL 绝不冒充 full_text，按 unavailable 线索保留并记录 warning，不整次报错丢弃。
    expect(unseenSubmit.claimIds.length).toBe(1);
    expect(unseenSubmit.warnings?.some((w) => w.includes("unfetched_url") || w.includes("backfill_failed"))).toBe(true);
    const unseenEvRow = (
      await f.admin.query("select access from swarm_evidence where account_id=$1 and id=$2", [
        f.account,
        unseenSubmit.evidenceIds[0],
      ])
    ).rows[0];
    expect(unseenEvRow?.access).toBe("unavailable");

    // 介绍页/目录页不再否决真实网页正文：通过并返回 warnings: ["hub_only"] 与已抽出的深链候选。
    const hub = await swarm.probeAsset(f.account, runId, {
      kind: "url",
      url: "https://example.com/intro",
    });
    expect(hub).toMatchObject({
      passed: true,
      observed: { warnings: expect.arrayContaining(["hub_only"]) },
    });
    expect(hub.candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "deep-1", url: "https://example.com/deep/paper.pdf" }),
      ]),
    );

    const hubSubmit = await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "hub-url-submit",
      member: "r1-scout",
      claim: { text: "同预算下 agent 数超过 4 之后收益趋于平坦。", basis: "checked_fact" },
      evidence: [
        {
          source: { kind: "web", title: "论文介绍页", ref: "https://example.com/intro" },
          locator: { section: "目录", quote: "原文见链接" },
          access: "full_text",
          how: "抓取页面",
        },
      ],
    });
    expect(hubSubmit.claimIds.length).toBe(1);
    expect(hubSubmit.evidenceIds.length).toBe(1);

    // 精确可见的正文页证据仍可正常提交。
    const okSubmit = await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "exact-url-submit",
      member: "r1-scout",
      claim: { text: "同预算下 agent 数超过 4 之后收益趋于平坦。", basis: "checked_fact" },
      evidence: [
        {
          source: { kind: "web", title: "论文正文页", ref: "https://example.com/paper" },
          locator: { section: "摘要", quote: "收益趋平" },
          access: "full_text",
          how: "抓取页面",
        },
      ],
    });
    expect(okSubmit.claimIds).toHaveLength(1);
  } finally {
    await rm(home, { recursive: true, force: true });
    await f.close();
  }
}, 120_000);

it("第二批 Preflight：六类探针真失败原因落库（内存字节 + 注入 transport，不连外网）", async () => {
  const geoHit = {
    name: "白川桥",
    address: "某路 1 号",
    at: [116.3912, 39.9073] as [number, number],
    source: { name: "高德", url: "https://lbs.amap.com/", fetchedAt: "2026-12-16T00:00:00Z" },
    provider: "amap" as const,
    poiId: "B0FF001",
    rawAt: wgs84ToGcj02([116.3912, 39.9073]),
    rawCrs: "GCJ-02" as const,
    coordinateSystem: "WGS84" as const,
    wgs84: [116.3912, 39.9073] as [number, number],
    coordinateNote: "amap 原始坐标为 GCJ-02，已在宿主机换算为 WGS84；返回的 at / geometry 均为 WGS84。",
    queriedAt: "2026-12-16T00:00:00Z",
  };
  const { f, swarm, bus, runId, home } = await setupV2Sensing({
    geo: { searchPlaces: async () => [geoHit] },
    preflight: {
      fetch: async (url) => {
        if (url.startsWith("https://api.github.com/repos/example/missing")) {
          return {
            status: 404,
            headers: { "content-type": "application/json" },
            bytes: Buffer.from(JSON.stringify({ message: "Not Found" })),
            finalUrl: url,
            chain: [{ url, status: 404 }],
          };
        }
        throw new Error(`unexpected network in test: ${url}`);
      },
      runCommand: async (file) => {
        if (file === "yt-dlp") {
          return {
            stdout: JSON.stringify({
              id: "BV1xx411c7mD",
              title: "没有字幕的视频",
              subtitles: {},
              automatic_captions: {},
            }),
            stderr: "",
          };
        }
        throw new Error(`unexpected command in test: ${file}`);
      },
      storeAsset: async (_account, _runId, bytes, opts) => ({
        hash: createHash("sha256").update(bytes).digest("hex"),
        storageKey: "test/" + createHash("sha256").update(bytes).digest("hex").slice(0, 16) + "." + (opts?.ext ?? "bin"),
        mimeType: opts?.mimeType ?? "application/octet-stream",
        bytes: bytes.length,
      }),
    },
  });
  try {
    const failures: Array<{ kind: string; input: Record<string, unknown>; reason: string }> = [
      {
        kind: "url",
        input: { kind: "url", url: "https://example.com/never-seen" },
        reason: "unseen_url",
      },
      {
        kind: "direct_pdf",
        input: {
          kind: "direct_pdf",
          fieldPath: "materials[0]",
          bytes: Buffer.from("<!doctype html><html><body>not a pdf</body></html>", "utf8"),
          allowNetwork: false,
        },
        reason: "html_instead_of_pdf",
      },
      {
        kind: "git_repo",
        input: { kind: "git_repo", url: "https://github.com/example/missing" },
        reason: "not_repository",
      },
      {
        kind: "captioned_video",
        input: {
          kind: "captioned_video",
          url: "https://www.bilibili.com/video/BV1xx411c7mD",
        },
        reason: "captions_missing",
      },
      {
        kind: "high_res_image",
        input: {
          kind: "high_res_image",
          fieldPath: "materials[1]",
          bytes: await sharp({
            create: { width: 32, height: 32, channels: 3, background: { r: 10, g: 20, b: 30 } },
          })
            .png()
            .toBuffer(),
          minWidth: 1600,
          minHeight: 1600,
        },
        reason: "resolution_too_low",
      },
      {
        kind: "geo_point",
        input: {
          kind: "geo_point",
          coordinates: [116.3912, 39.9073],
          targetName: "白川桥",
        },
        reason: "missing_geo_receipt",
      },
    ];
    for (const failure of failures) {
      const result = await swarm.probeAsset(f.account, runId, failure.input);
      expect(result, failure.kind).toMatchObject({
        passed: false,
        reason: failure.reason,
      });
    }

    // 真实 provider 回执可校对坐标；手填偏到上海 → coordinate_mismatch。
    const places = await bus.geoPlaces({
      q: "白川桥",
      near: [116.3912, 39.9073],
      timezone: "Asia/Shanghai",
    });
    expect(places.results[0]).toMatchObject({
      provider: "amap",
      poiId: "B0FF001",
      coordinateSystem: "WGS84",
      rawCrs: "GCJ-02",
    });
    expect(places.candidates[0]).toMatchObject({
      poiId: "B0FF001",
      provider: "amap",
      coordinateSystem: "WGS84",
    });
    const mismatch = await swarm.probeAsset(f.account, runId, {
      kind: "geo_point",
      placeReceiptId: places.receiptId,
      coordinates: [121.4737, 31.2304],
      targetName: "白川桥",
    });
    expect(mismatch).toMatchObject({ passed: false, reason: "coordinate_mismatch" });
    const matched = await swarm.probeAsset(f.account, runId, {
      kind: "geo_point",
      placeReceiptId: places.receiptId,
      coordinates: [116.3912, 39.9073],
      targetName: "白川桥",
    });
    expect(matched.passed).toBe(true);

    const probes = await f.admin.query(
      "select passed, reason from swarm_probe where run_id=$1",
      [runId],
    );
    const reasons = probes.rows.map((row) => String(row.reason));
    for (const expected of [
      "unseen_url",
      "html_instead_of_pdf",
      "not_repository",
      "captions_missing",
      "resolution_too_low",
      "missing_geo_receipt",
      "coordinate_mismatch",
    ])
      expect(reasons).toContain(expected);
    expect(probes.rows.filter((row) => row.passed === false).length).toBeGreaterThanOrEqual(7);
  } finally {
    await rm(home, { recursive: true, force: true });
    await f.close();
  }
}, 120_000);

it("第二批签核：v2 双路径门禁、本人读取回执与改版失效旧签核", async () => {
  const { f, swarm, runId, home } = await setupV2Sensing();
  try {
    const claimText = "同预算下 agent 数超过 4 之后质量趋于平坦。";
    const evidence1 = evidenceOf("arXiv:2401.00071", "Table 7", "flat after 4");
    const window1 = { from: "2026-01-01T00:00:00Z", to: "2026-12-31T23:59:59Z", reason: "2026 年口径" };
    const submitted = await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "v2-sign-1",
      member: "r1-scout",
      claim: {
        text: claimText,
        basis: "checked_fact",
        scope: "同预算比较",
        validWindow: window1,
      },
      evidence: [evidence1],
    });
    const claimId = submitted.claimIds[0];
    const evidenceId = submitted.evidenceIds[0];

    const verifyInput = (receipt?: string) => ({
      member: "verifier",
      claimId,
      kind: "verify" as const,
      verdict: "verified" as const,
      reason: "回原文 Table 7 逐字核对，同预算下确实在 4 之后持平。",
      evidence: [evidenceOf("arXiv:2401.00071", "Table 7", "flat after 4")],
      readCompleteness: "full" as const,
      ...(receipt ? { readReceipt: receipt } : {}),
    });

    // 1) 没有 Critic 审阅且无本人读取回执：审阅意见先保存，结论绝不升级为 verified。
    const earlyNoReceipt = await swarm.reviewResearch(f.account, runId, verifyInput("verifier-read-1"));
    expect(earlyNoReceipt.claim.status).not.toBe("verified");

    // 2) Critic 有理由审阅通过：此时 Verifier 仍缺本人真实读取回执，结论仍不为 verified。
    const cleared = await swarm.reviewResearch(f.account, runId, {
      member: "critic",
      claimId,
      kind: "refute",
      verdict: "rejected",
      outcome: "cleared",
      reason: "查了反例与转引链，没有找到能推翻 Table 7 的证据，审阅通过。",
      evidenceIds: [evidenceId],
    });
    expect(cleared.review).toMatchObject({ claimVersion: 1, outcome: "cleared" });
    expect(cleared.claim.status).not.toBe("verified");

    // 3) 缺本人读取回执：保存意见但不升级 verified。
    const missingReceipt = await swarm.reviewResearch(f.account, runId, verifyInput());
    expect(missingReceipt.claim.status).not.toBe("verified");

    // 4) 回执属于别人 / 只有机械探针：都不算本人实际打开原件，绝不升级 verified。
    await f.admin.query(
      `insert into swarm_receipt(account_id,run_id,id,member,op,normalized_key,details)
       values($1,$2,$3,$4,$5,$6,$7::jsonb)`,
      [f.account, runId, "critic-read-1", "critic", "web_fetch", "critic-read", JSON.stringify({ ok: true })],
    );
    const foreignReceipt = await swarm.reviewResearch(f.account, runId, verifyInput("critic-read-1"));
    expect(foreignReceipt.claim.status).not.toBe("verified");
    await f.admin.query(
      `insert into swarm_receipt(account_id,run_id,id,member,op,normalized_key,details)
       values($1,$2,$3,$4,$5,$6,$7::jsonb)`,
      [f.account, runId, "verifier-probe-1", "verifier", "probe_asset", "verifier-probe", JSON.stringify({ ok: true })],
    );
    const probeOnlyReceipt = await swarm.reviewResearch(f.account, runId, verifyInput("verifier-probe-1"));
    expect(probeOnlyReceipt.claim.status).not.toBe("verified");

    // 5) Critic 审过 + Verifier 持本人读取回执（即使不手抄 UUID 也可自动匹配）→ verified。
    await f.admin.query(
      `insert into swarm_receipt(account_id,run_id,id,member,op,normalized_key,details)
       values($1,$2,$3,$4,$5,$6,$7::jsonb)`,
      [f.account, runId, "verifier-read-1", "verifier", "web_fetch", "verifier-read-1", JSON.stringify({ ok: true })],
    );
    const verified = await swarm.reviewResearch(f.account, runId, verifyInput());
    expect(verified.claim.status).toBe("verified");
    expect(verified.review).toMatchObject({
      claimVersion: 1,
      verdict: "verified",
      outcome: "verified",
      readReceipt: "verifier-read-1",
    });
    let snapshot = await swarm.snapshot(f.account, runId);
    expect(snapshot.report?.verified).toContain(claimId);

    // 6) 改 scope → 新版本，旧签核失效。
    await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "v2-sign-2",
      member: "r1-scout",
      claim: {
        claimId,
        text: claimText,
        basis: "checked_fact",
        scope: "只看 2024 年以后同预算比较",
        validWindow: window1,
      },
      evidence: [evidence1],
    });
    snapshot = await swarm.snapshot(f.account, runId);
    let latest = snapshot.claims.find((claim) => claim.id === claimId)!;
    expect(latest.version).toBe(2);
    expect(latest.scope).toContain("2024");
    expect(latest.status).toBe("candidate");
    expect(snapshot.report?.verified ?? []).not.toContain(claimId);
    // 旧版 Critic 审阅不覆盖 v2：Verifier 先到先落盘为 awaiting_refute，不会直接变 verified。
    const earlyV2 = await swarm.reviewResearch(f.account, runId, verifyInput("verifier-read-1"));
    expect(earlyV2.claim.status).toBe("awaiting_refute");

    // Critic 后到审阅通过 v2 时，自动触发统一门禁重算升级为 verified，无需 Verifier 重交。
    const autoVerified2 = await swarm.reviewResearch(f.account, runId, {
      member: "critic",
      claimId,
      kind: "refute",
      verdict: "rejected",
      outcome: "cleared",
      reason: "收窄到 2024 年后复核，仍未发现反例，审阅通过。",
      evidenceIds: [evidenceId],
    });
    expect(autoVerified2.claim.status).toBe("verified");

    // 7) 改 validWindow → v3；再改证据 → v4；都回到候选并失效旧签核。
    await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "v2-sign-3",
      member: "r1-scout",
      claim: {
        claimId,
        text: claimText,
        basis: "checked_fact",
        scope: "只看 2024 年以后同预算比较",
        validWindow: { asOf: "2026-06-01T00:00:00Z", reason: "时效更新" },
      },
      evidence: [evidence1],
    });
    snapshot = await swarm.snapshot(f.account, runId);
    latest = snapshot.claims.find((claim) => claim.id === claimId)!;
    expect(latest.version).toBe(3);
    expect(latest.validWindow).toMatchObject({ asOf: "2026-06-01T00:00:00Z" });
    expect(latest.status).toBe("candidate");
    expect(snapshot.report?.verified ?? []).not.toContain(claimId);

    const evidence2 = evidenceOf("arXiv:2401.00072", "Table 8", "flat after 4 on new split");
    const v4 = await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "v2-sign-4",
      member: "r1-scout",
      claim: {
        claimId,
        text: claimText,
        basis: "checked_fact",
        scope: "只看 2024 年以后同预算比较",
        validWindow: { asOf: "2026-06-01T00:00:00Z", reason: "时效更新" },
      },
      evidence: [evidence2],
    });
    snapshot = await swarm.snapshot(f.account, runId);
    latest = snapshot.claims.find((claim) => claim.id === claimId)!;
    expect(latest.version).toBe(4);
    expect(latest.status).toBe("candidate");
    expect(latest.evidenceIds).toEqual([v4.evidenceIds[0]]);
    expect(snapshot.report?.verified ?? []).not.toContain(claimId);
  } finally {
    await rm(home, { recursive: true, force: true });
    await f.close();
  }
}, 120_000);

it("第二批签核：Critic 提出反例时按 conflicting 保留冲突双方引用", async () => {
  const { f, swarm, runId, home } = await setupV2Sensing();
  try {
    const authorEvidence = evidenceOf("arXiv:2401.00071", "Table 7", "flat after 4");
    const submitted = await swarm.submitResearch(f.account, runId, {
      kind: "claim",
      submissionId: "conflict-claim-1",
      member: "r1-scout",
      claim: {
        text: "同预算下 agent 数超过 4 之后质量趋于平坦。",
        basis: "checked_fact",
        scope: "同预算比较",
        validWindow: { from: "2026-01-01T00:00:00Z" },
      },
      evidence: [authorEvidence],
    });
    const claimId = submitted.claimIds[0];
    const authorEvidenceId = submitted.evidenceIds[0];
    const counter = await swarm.submitResearch(f.account, runId, {
      kind: "evidence",
      submissionId: "conflict-counter-evidence",
      member: "critic",
      evidence: [evidenceOf("arXiv:2401.00073", "Table 9", "variance rises sharply after 4")],
    });
    const counterEvidenceId = counter.evidenceIds[0];

    const refuted = await swarm.reviewResearch(f.account, runId, {
      member: "critic",
      claimId,
      kind: "refute",
      verdict: "upheld",
      reason: "另一张表显示超过 4 后方差显著上升，与「趋于平坦」冲突。",
      evidenceIds: [counterEvidenceId],
      conflictRefs: [authorEvidenceId, counterEvidenceId],
    });
    expect(refuted.claim.status).toBe("disputed");
    expect(refuted.review.outcome).toBe("conflicting");
    expect(refuted.review.conflictRefs).toEqual([authorEvidenceId, counterEvidenceId]);

    const snapshot = await swarm.snapshot(f.account, runId);
    expect(snapshot.report?.disputed).toContain(claimId);
    const storedEvidence = snapshot.evidence.filter((item) =>
      [authorEvidenceId, counterEvidenceId].includes(item.id),
    );
    expect(storedEvidence).toHaveLength(2);
    for (const item of storedEvidence) {
      expect(item.source.title).toBeTruthy();
      expect(item.locator?.section).toBeTruthy();
      expect(item.locator?.quote).toBeTruthy();
    }

    // 短前缀（8 位 hex）查结论和证据不再报 Postgres uuid 语法 500；非法格式返回 400。
    const byShortClaim = await swarm.queryResearch(f.account, runId, {
      member: "lead",
      claimId: claimId.slice(0, 8),
      mode: "full",
    });
    expect(byShortClaim.claims[0]?.id).toBe(claimId);
    await expect(
      swarm.queryResearch(f.account, runId, {
        member: "lead",
        claimId: "not-a-uuid!",
        mode: "full",
      }),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_INPUT" });
  } finally {
    await rm(home, { recursive: true, force: true });
    await f.close();
  }
}, 120_000);



it("第三批 Preflight：readable_webpage 受控实读、挑战/登录/正文阈值与标题偏移", async () => {
  const pages: Record<string, { status: number; headers: Record<string, string>; bytes: Buffer }> = {
    "https://example.com/ok": {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
      bytes: Buffer.from(
        "<html><head><title>测试网页</title></head><body><h1>中文标题 😀</h1><p>这是一段足够长的正文内容，用来验证网页正文清洗与标题字符偏移都按 UTF-16 计算。</p><h2>中文标题 😀</h2><p>重复标题按行区分，正文仍然超过最小字数要求。</p></body></html>",
        "utf8",
      ),
    },
    "https://example.com/short": {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
      bytes: Buffer.from("<html><body><h1>短</h1><p>太短</p></body></html>", "utf8"),
    },
    "https://example.com/captcha": {
      status: 403,
      headers: { "content-type": "text/html; charset=utf-8" },
      bytes: Buffer.from("<html><body>请完成验证码验证后继续访问</body></html>", "utf8"),
    },
    "https://example.com/login": {
      status: 401,
      headers: { "content-type": "text/html; charset=utf-8" },
      bytes: Buffer.from("<html><body>请登录后查看全文</body></html>", "utf8"),
    },
  };
  const { f, swarm, runId, home } = await setupV2Sensing({
    preflight: {
      fetch: async (url) => {
        const page = pages[url];
        if (!page) throw new Error(`unexpected fetch ${url}`);
        return {
          status: page.status,
          headers: page.headers,
          bytes: page.bytes,
          finalUrl: url,
          chain: [{ url, status: page.status }],
        };
      },
      storeAsset: async (_account, _runId, bytes, opts) => ({
        hash: createHash("sha256").update(bytes).digest("hex"),
        storageKey: "test/" + createHash("sha256").update(bytes).digest("hex").slice(0, 16) + "." + (opts?.ext ?? "bin"),
        mimeType: opts?.mimeType ?? "application/octet-stream",
        bytes: bytes.length,
      }),
    },
  });
  try {
    const contractRow = await f.admin.query(
      "select contract from swarm_run where account_id=$1 and run_id=$2",
      [f.account, runId],
    );
    const contract = {
      ...contractRow.rows[0].contract,
      assetRequirements: [
        { id: "web", kind: "readable_webpage", dimensionId: "original", minCount: 1, minChars: 20 },
      ],
    };
    await f.admin.query(
      "update swarm_run set contract=$3::jsonb where account_id=$1 and run_id=$2",
      [f.account, runId, JSON.stringify(contract)],
    );
    const ok = await swarm.probeAsset(f.account, runId, {
      kind: "readable_webpage",
      requirementId: "web",
      url: "https://example.com/ok",
    });
    expect(ok).toMatchObject({ passed: true });
    const measurements = (ok as any).measurements;
    expect(measurements.kind).toBe("readable_webpage");
    expect(measurements.title).toBe("测试网页");
    expect(measurements.charCount).toBeGreaterThanOrEqual(20);
    const headings = measurements.headings as Array<any>;
    expect(headings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ title: "中文标题 😀", level: 1 }),
        expect.objectContaining({ title: "中文标题 😀", level: 2 }),
      ]),
    );
    // 重复标题按行区分，字符偏移按最终 Markdown 的 UTF-16 单元递增。
    expect(headings.length).toBeGreaterThanOrEqual(2);
    expect(headings[0].charOffset).toBeGreaterThanOrEqual(0);
    expect(headings[1].charOffset).toBeGreaterThan(headings[0].charOffset);
    expect(headings[0].line).not.toBe(headings[1].line);
    // 落库的探针记录保留完整 ProbeFiles；工具返回体脱敏掉内部存储键。
    const stored = await f.admin.query(
      "select measurements from swarm_probe where account_id=$1 and run_id=$2 order by observed_at desc limit 1",
      [f.account, runId],
    );
    const storedFiles = stored.rows[0]?.measurements?.files;
    expect(storedFiles?.primary?.storageKey).toBeTruthy();
    expect(storedFiles?.sidecars?.["content.md"]?.storageKey).toBeTruthy();
    expect(storedFiles?.sidecars?.headings?.storageKey).toBeTruthy();
    expect(measurements.files?.primary?.hash).toBe(storedFiles.primary.hash);
    expect(measurements.files?.primary?.storageKey).toBeUndefined();

    const short = await swarm.probeAsset(f.account, runId, {
      kind: "readable_webpage",
      requirementId: "web",
      url: "https://example.com/short",
    });
    // 正文短不再否决真实网页，作为质量提示 warnings: ["content_too_short"] 放行落盘。
    expect(short).toMatchObject({
      passed: true,
      observed: { warnings: expect.arrayContaining(["content_too_short"]) },
    });
    const captcha = await swarm.probeAsset(f.account, runId, {
      kind: "readable_webpage",
      requirementId: "web",
      url: "https://example.com/captcha",
    });
    expect(captcha, JSON.stringify(captcha)).toMatchObject({ passed: false, reason: "captcha_blocked" });
    const login = await swarm.probeAsset(f.account, runId, {
      kind: "readable_webpage",
      requirementId: "web",
      url: "https://example.com/login",
    });
    expect(login).toMatchObject({ passed: false, reason: "login_required" });
  } finally {
    await rm(home, { recursive: true, force: true });
    await f.close();
  }
}, 120_000);
