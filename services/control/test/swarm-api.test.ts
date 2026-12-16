import { it, expect } from "vitest";
import { randomBytes, randomUUID, generateKeyPairSync } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kernelFixture } from "./kernel-fixture";
import { createApp } from "../src/api/app";
import { refreshResultCard } from "../src/api/delegation-api";
import { decideDelegation } from "../src/swarm/delegation";
import { noteToDossier } from "../src/dossier/service";
import { KernelAuth } from "../src/kernel/auth";
import { KernelService } from "../src/kernel/service";
import { SwarmService } from "../src/swarm/service";
import { SwarmDriver } from "../src/swarm/driver";
import type { HarnessFactory } from "../src/kernel/dsh/session";

const HOME = mkdtempSync(join(tmpdir(), "swarm-runs-"));

/**
 * 一轮里就演一次真实的团队：建队、建任务、认领、交付、发消息。
 * 事件形状照 DSH 0.2.1-rc.4 的 team/member、team/task、tool/call、tool/result，
 * 让折算逻辑走和真实运行同一条路。
 */
function teamTurn(): HarnessFactory {
  const lead = "ds-lead";
  const researcher = "ds-researcher";
  // 一轮里按真实顺序发生的事：建队 → 建任务 → 领取 → 发消息 → 交付。
  const events: { type: string; data?: Record<string, unknown>; session?: string }[] = [
    {
      type: "team/member",
      data: {
        teamId: lead,
        version: 2,
        member: {
          id: researcher,
          name: "researcher-01",
          description: "负责路线 r1",
          provider: "spawn",
          context: "fresh",
          phase: "active",
        },
      },
    },
    {
      type: "tool/call",
      data: {
        name: "team_task_create",
        callId: "call-1",
        arguments: JSON.stringify({ subject: "r1 实证", description: "route=r1 kind=research" }),
      },
    },
    {
      type: "tool/result",
      data: {
        step: 1,
        turn: 1,
        message: {
          toolCallId: "call-1",
          isError: false,
          content: [
            { type: "text", text: JSON.stringify({ id: "task-1", revision: 1, status: "pending" }) },
          ],
        },
      },
    },
    {
      type: "team/task",
      data: {
        teamId: lead,
        version: 2,
        task: {
          id: "task-1",
          revision: 2,
          subject: "r1 实证",
          description: "route=r1 kind=research",
          status: "in_progress",
          ownerId: researcher,
          blockedBy: [],
          writeScopes: [],
        },
      },
    },
    {
      type: "tool/call",
      data: {
        name: "send_message",
        callId: "call-2",
        arguments: JSON.stringify({
          target: "researcher-01",
          message: "先从总预算相同的比较开始",
        }),
      },
    },
    {
      type: "tool/result",
      data: {
        step: 2,
        turn: 1,
        message: {
          toolCallId: "call-2",
          isError: false,
          content: [{ type: "text", text: JSON.stringify({ sent: true }) }],
        },
      },
    },
    {
      type: "user/message",
      session: researcher,
      data: {
        source: { form: "relay", kind: "agent-message", senderSessionId: researcher },
        content: [{ type: "text", text: "Team message from researcher-01:" }, { type: "text", text: "r1 先交一版" }],
      },
    },
    {
      type: "user/message",
      session: lead,
      data: {
        source: { form: "relay", kind: "agent-message", senderSessionId: researcher },
        content: [{ type: "text", text: "Team message from researcher-01:" }, { type: "text", text: "r1 先交一版" }],
      },
    },
    {
      type: "user/message",
      session: researcher,
      data: {
        source: { kind: "user" },
        content: [{ type: "text", text: "你是这次群研的研究员 01，跟路线 r1。共享任务 id 是 task-1。" }],
      },
    },
    {
      type: "user/message",
      session: researcher,
      data: {
        source: { kind: "user", senderSessionId: researcher },
        content: [
          {
            type: "text",
            text: "Background subagent 313c8b56-a1b2-4c3d-9e8f-000000000000 finished and reported its result.",
          },
        ],
      },
    },
    {
      type: "team/task",
      data: {
        teamId: lead,
        version: 2,
        task: {
          id: "task-1",
          revision: 3,
          subject: "r1 实证",
          description: "route=r1 kind=research",
          status: "completed",
          ownerId: researcher,
          blockedBy: [],
          writeScopes: [],
        },
      },
    },
  ];
  // 第一轮是澄清：不建队、不建任务；确认之后的那一轮才真的开跑。
  let turns = 0;
  const execute = async (sessionId: string, options: any) => {
    turns += 1;
    // 澄清那一轮不建队，建队只发生在确认后的那一轮；再往后（如果有）不再重放，
    // 否则同一批事件会重复进库，页面上就会重复。
    for (const event of turns === 2 ? events : [])
      options?.onNotification?.({
        method: "session.event",
        params: { event: { type: event.type, data: event.data }, sessionId: event.session ?? lead },
      });
    return {
      sessionId,
      events: [{ type: "turn/end", data: { reason: { kind: "completed" } } }],
      finalResponse: "done",
    };
  };
  return () => ({
    session: (id: string) => ({ run: (prompt: unknown, options: any) => execute(id, options) }),
    resumeSession: async () => ({ run: (prompt: unknown, options: any) => execute(lead, options) }),
    close: async () => {},
    // 真实 SDK 的收件箱排队接口：测试里给一个能记下来的实现（B13）。
    prompt: async (sessionId: string, blocks: { type: "text"; text: string }[]) => {
      queuedPrompts.push({ sessionId, text: blocks.map((block) => block.text).join("") });
      return "msg-" + queuedPrompts.length;
    },
  });
}

const queuedPrompts: { sessionId: string; text: string }[] = [];

const io = {
  mkdir: async (path: string) => void (await mkdir(path, { recursive: true, mode: 0o700 })),
  write: async (file: string, body: string) => void (await writeFile(file, body, { mode: 0o600 })),
  remove: async (file: string) => void (await rm(file, { force: true })),
};

/** 读一小段 SSE 帧就收手：流是长连接，不能等它自己关。 */
async function readStream(
  request: (path: string) => Promise<Response>,
  path: string,
  ms: number,
): Promise<{ type: string; data: unknown }[]> {
  const response = await request(path);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const events: { type: string; data: unknown }[] = [];
  let buffer = "";
  const deadline = Date.now() + ms;
  let finished = false;
  while (!finished && Date.now() < deadline) {
    // 服务端每 500ms 推一拍；单拍超时只说明这拍没数据，不算流结束。
    const chunk = await Promise.race([
      reader.read(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 260)),
    ]);
    if (!chunk) continue;
    if (chunk.done) finished = true;
    if (chunk.value) buffer += decoder.decode(chunk.value, { stream: true });
    for (;;) {
      const cut = buffer.indexOf("\n\n");
      if (cut < 0) break;
      const frame = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      if (!frame.startsWith("data: ")) continue;
      try {
        events.push(JSON.parse(frame.slice(6)) as { type: string; data: unknown });
      } catch {
        /* 不完整的一帧，忽略 */
      }
    }
  }
  await reader.cancel().catch(() => undefined);
  return events;
}

/** 等这一 run 的回合都收尾再关库，否则后台回合会撞上「pool 已关闭」。 */
async function quiesce(kernel: KernelService, runId: string, ms = 5000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (kernel.liveTurns(runId) === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

it("群研：发起 → 计划 → 确认 → 名册/任务/通信/留言/干预，费用未知不记 0", async () => {
  const f = await kernelFixture();
  let activeRun = "";
  let activeKernel: KernelService | undefined;
  try {
    const issuer = "https://swarm.fixture/auth/v1";
    const kernel = new KernelService({
      db: f.db,
      auth: new KernelAuth(generateKeyPairSync("ed25519").privateKey),
      factory: teamTurn(),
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
    const app = await createApp({ pool: f.pool, auth: { issuer, secret: randomBytes(48) }, kernel, swarm });
    const cookie = await f.sessionCookie();
    const request = (path: string, body?: unknown, key = crypto.randomUUID()) =>
      app.request(path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Cookie: cookie,
          Origin: new URL(path, "http://localhost").origin,
          "X-ReinLab-CSRF": "1",
          "content-type": "application/json",
          "Idempotency-Key": key,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    // 发起：进入 clarifying，不建队。
    const started = await request("/v1/kernel/runs", { dossierId: f.dossier, mode: "swarm", query: "多 Agent 数量增加是否一定提高研究质量？" });
    expect(started.status).toBe(201);
    const { id: runId } = (await started.json()) as { id: string };
    activeRun = runId;
    activeKernel = kernel;
    const firstSnapshot = await request(`/v1/swarm/runs/${runId}`);
    let snapshot: any = await firstSnapshot.json();
    if (!snapshot.run) throw new Error("snapshot=" + JSON.stringify(snapshot));
    expect(snapshot.run.state).toBe("clarifying");
    expect(snapshot.plan).toBeNull();
    // 开跑前名册里就有负责人这一行（E5）：DSH 不给负责人成员事件，按负责人会话补。
    expect(snapshot.members).toHaveLength(1);
    expect(snapshot.members[0]).toMatchObject({ id: "lead", role: "lead", label: "负责人" });
    // 还没花过钱：未知就是未知，不是 0。
    expect(snapshot.run.used.cost).toEqual({ value: null, known: false });
    expect(snapshot.run.used.tokens).toBeNull();

    // 同一档案上重复发起：还是同一个运行，不新开。
    const again = await request("/v1/kernel/runs", { dossierId: f.dossier, mode: "swarm", query: "再看一次" });
    expect(((await again.json()) as any).id).toBe(runId);
    const list = (await (await request(`/v1/swarm/dossiers/${f.dossier}/runs`)).json()) as any;
    expect(list.runs).toHaveLength(1);


    // 负责人交计划：入库、等确认。
    await swarm.publishPlan(f.account, runId, {
      question: "多 Agent 数量增加是否一定提高研究质量？",
      scope: "只看有对照实验的研究",
      qualityCriteria: ["有可复现的对照", "说明适用范围"],
      routes: [
        { id: "r1", title: "数量与质量的实证", idea: "按 N 做对照", differsBy: "只看数字" },
        { id: "r2", title: "协作机制与同质化", idea: "看机制", differsBy: "不看数字" },
        { id: "r3", title: "评价方法与反例", idea: "看评测", differsBy: "看反例" },
      ],
      limits: { rounds: 4, minutes: 30 },
    });
    snapshot = await (await request(`/v1/swarm/runs/${runId}`)).json();
    expect(snapshot.run.state).toBe("awaiting_confirm");
    expect(snapshot.plan.version).toBe(1);
    expect(snapshot.plan.roster.map((entry: any) => [entry.role, entry.count])).toEqual([
      ["lead", 1],
      ["researcher", 3],
      ["critic", 1],
      ["verifier", 1],
    ]);
    expect(snapshot.routes.map((route: any) => route.id)).toEqual(["r1", "r2", "r3"]);

    // 版本不符：409 PLAN_STALE 并带最新版本。
    const stale = await request(`/v1/swarm/runs/${runId}/plan/confirm`, { planVersion: 99 });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as any).code).toBe("PLAN_STALE");

    // 低于下限的额度直接拒绝。
    const tooLow = await request(`/v1/swarm/runs/${runId}/plan/confirm`, { planVersion: 1, limits: { rounds: 2 } });
    expect(tooLow.status).toBe(400);
    expect(((await tooLow.json()) as any).code).toBe("LIMIT_TOO_LOW");

    // 确认开跑：进入 running，第 1 轮。
    const confirmed = await request(`/v1/swarm/runs/${runId}/plan/confirm`, { planVersion: 1 });
    expect(confirmed.status).toBe(200);

    // 全体成员、任务、通信都由 DSH 事件折算出来。
    for (let i = 0; i < 60; i += 1) {
      snapshot = await (await request(`/v1/swarm/runs/${runId}`)).json();
      if (snapshot.members.length > 0 && snapshot.tasks.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // 名册：负责人 1 + 研究员 1（这一轮只建了一个）。
    expect(snapshot.members).toHaveLength(2);
    expect(snapshot.members.find((member: any) => member.role === "lead")).toMatchObject({
      id: "lead",
      label: "负责人",
      sessionId: "ds-lead",
    });
    expect(snapshot.members.find((member: any) => member.role === "researcher")).toMatchObject({
      id: "researcher-01",
      role: "researcher",
      label: "研究员 01",
      context: "fresh",
      sessionId: "ds-researcher",
    });
    expect(snapshot.tasks[0]).toMatchObject({ id: "task-1", routeId: "r1", kind: "research", owner: "researcher-01" });
    // 累计创建的队员数（不含负责人）。
    expect(snapshot.run.members.used).toBe(1);
    expect(snapshot.run.members.max).toBe(16);

    // 先把这一 run 的回合等干净：通信条目是这一批的最后几条，半截快照会误判。
    await quiesce(kernel, runId);
    // 再等它落库，别拿半截快照当全部。
    let timeline: any = { entries: [] };
    for (let i = 0; i < 60; i += 1) {
      timeline = await (await request(`/v1/swarm/runs/${runId}/timeline?after=0`)).json();
      if ((timeline.entries ?? []).some((entry: any) => entry.text === "r1 先交一版")) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const kinds = timeline.entries.map((entry: any) => entry.type);
    expect(kinds).toContain("message");
    expect(kinds).toContain("broadcast");
    const message = timeline.entries.find((entry: any) => entry.type === "message");
    expect(message).toMatchObject({ from: "lead", to: "researcher-01", delivery: "sent" });
    // 通信条目的 seq 是全局事件序号（实时流和分页时间线必须对得上）。
    expect(message.seq).toBeGreaterThan(0);

    // 队员记录：负责人的工具调用也进同一条记录（点开负责人看得到真实工作记录）。
    const leadLog = (await (await request(`/v1/swarm/runs/${runId}/members/lead/log?after=0`)).json()) as any;
    expect(leadLog.items.length).toBeGreaterThan(0);
    const leadTools = leadLog.items.filter((item: any) => item.kind === "tool");
    expect(leadTools.length).toBeGreaterThan(0);
    expect(leadTools[0].tool.name).toEqual(expect.any(String));
    expect(leadTools[0].seq).toBeGreaterThan(0);
    // 每条都带 at（E4）。
    expect(leadLog.items.every((item: any) => typeof item.at === "string")).toBe(true);

    // 队内消息：发送者会话里那份副本不再记一遍（E3），收件人是真正收到的人。
    const teammateMessages = timeline.entries.filter(
      (entry: any) => entry.type === "message" && entry.text === "r1 先交一版",
    );
    expect(teammateMessages).toHaveLength(1);
    expect(teammateMessages[0]).toMatchObject({ from: "researcher-01", to: "lead", delivery: "received" });
    // 子 agent 结束通知不是谁发给人说的话：不能记成队员的消息。
    expect(
      timeline.entries.some(
        (entry: any) =>
          entry.type === "message" && /^Background subagent /.test(entry.text ?? ""),
      ),
    ).toBe(false);
    // 建队提示词不是用户说的话，不进通信面。
    expect(
      timeline.entries.some((entry: any) => /^你是这次群研的/.test(entry.text ?? "")),
    ).toBe(false);

    // 留言：用户发言进留言板；@队员 同时生成 mention 干预。
    const posted = await request(`/v1/swarm/runs/${runId}/posts`, {
      col: "question",
      text: "@researcher-01 只看相同总 token 预算下的比较",
    });
    expect(posted.status).toBe(201);
    const post = (await posted.json()) as any;
    expect(post.by).toBe("user");
    expect(post.col).toBe("question");
    // @队员 同时生成一条 mention 干预：从快照里读回，回执和留言分开。
    const afterPost = await (await request(`/v1/swarm/runs/${runId}`)).json();
    const mention = afterPost.interventions.find((entry: any) => entry.kind === "mention");
    expect(mention).toMatchObject({ state: "received" });
    expect(mention.target.memberId).toBe("researcher-01");

    // 暂停：状态与计时都停住。
    const paused = await request(`/v1/swarm/runs/${runId}/interventions`, { kind: "pause" });
    expect(paused.status).toBe(201);
    expect(((await paused.json()) as any).kind).toBe("pause");
    snapshot = await (await request(`/v1/swarm/runs/${runId}`)).json();
    expect(snapshot.run.state).toBe("paused");
    // 干预变成 applied 也要推事件（E1），页面不刷新就能看到「已执行」。
    const states = await readStream(request, `/v1/swarm/runs/${runId}/stream?after=0`, 1500);
    expect(
      states
        .filter((event) => event.type === "intervention")
        .map((event) => (event.data as { state?: string }).state),
    ).toContain("applied");
    const frozen = snapshot.run.used.activeMs;
    await new Promise((resolve) => setTimeout(resolve, 60));
    snapshot = await (await request(`/v1/swarm/runs/${runId}`)).json();
    expect(snapshot.run.used.activeMs).toBe(frozen);

    // 继续 → 结束：结束要说「部分完成」，不伪装成功。
    const resumed = await request(`/v1/swarm/runs/${runId}/interventions`, { kind: "resume" });
    expect(resumed.status).toBe(201);
    const finished = await request(`/v1/swarm/runs/${runId}/interventions`, { kind: "finish" });
    expect(finished.status).toBe(201);
    snapshot = await (await request(`/v1/swarm/runs/${runId}`)).json();
    expect(snapshot.run.state).toBe("partial");
    expect(snapshot.run.endReason).toBe("user_finished");
    // 这条运行一条结论都没有：说明里不能凭空说「没有经过核实的结论」。
    expect(snapshot.run.stateReason).toContain("已交付的产出保留");
    expect(snapshot.run.stateReason).not.toContain("没有经过核实");

    // MVP-3 第二批：加人走收件箱卡，先落成待处理，不直接建人。
    const addMember = await request(`/v1/swarm/runs/${runId}/interventions`, {
      kind: "add_member",
      role: "researcher",
    });
    expect(addMember.status).toBe(201);
    expect(((await addMember.json()) as any).state).toBe("pending_approval");
    // 契约里没有的干预照旧不认。
    const unknown = await request(`/v1/swarm/runs/${runId}/interventions`, { kind: "delegate_all" });
    expect(unknown.status).toBe(400);


  } finally {
    if (activeKernel && activeRun) await quiesce(activeKernel, activeRun);
    await f.close();
  }
}, 120_000);

/**
 * B1 回归：确认计划时如果负责人还在上一回合里，那一回合结束不能把刚开跑的运行
 * 判成「任务都交付了」（当时 0 个任务），「用户已确认计划」也只能进一遍。
 */
it("群研：0 个任务不算答完，开跑指令只发一次", async () => {
  const f = await kernelFixture();
  let activeRun = "";
  let activeKernel: KernelService | undefined;
  try {
    const issuer = "https://swarm-b1.fixture/auth/v1";
    // 这一档的两回合都不建队：用来验证「没有任务就不许判完成」。
    const silent: HarnessFactory = () => ({
      session: (id: string) => ({
        run: async () => ({
          sessionId: id,
          events: [{ type: "turn/end", data: { reason: { kind: "completed" } } }],
          finalResponse: "",
        }),
      }),
      resumeSession: async () => ({
        run: async () => ({
          sessionId: "ds-silent",
          events: [{ type: "turn/end", data: { reason: { kind: "completed" } } }],
          finalResponse: "",
        }),
      }),
      close: async () => {},
    // 真实 SDK 的收件箱排队接口：测试里给一个能记下来的实现（B13）。
    prompt: async (sessionId: string, blocks: { type: "text"; text: string }[]) => {
      queuedPrompts.push({ sessionId, text: blocks.map((block) => block.text).join("") });
      return "msg-" + queuedPrompts.length;
    },
    });
    const kernel = new KernelService({
      db: f.db,
      auth: new KernelAuth(generateKeyPairSync("ed25519").privateKey),
      factory: silent,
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
    // 数一数开跑指令发了几遍：验收里同一句进了两遍。
    const prompts: string[] = [];
    const realSubmit = kernel.submit.bind(kernel);
    kernel.submit = (async (account: string, run: string, options: any = {}) => {
      if (typeof options.prompt === "string") prompts.push(options.prompt);
      return realSubmit(account, run, options);
    }) as typeof kernel.submit;
    const swarm = new SwarmService({ db: f.db, kernel, model: "deepseek-v4-flash" });
    kernel.attachSwarm(swarm);
    const app = await createApp({ pool: f.pool, auth: { issuer, secret: crypto.randomUUID() }, kernel, swarm });
    const cookie = await f.sessionCookie();
    const request = (path: string, body?: unknown) =>
      app.request(path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Cookie: cookie,
          Origin: new URL(path, "http://localhost").origin,
          "X-ReinLab-CSRF": "1",
          "content-type": "application/json",
          "Idempotency-Key": crypto.randomUUID(),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    const started = await request("/v1/kernel/runs", {
      dossierId: f.dossier,
      mode: "swarm",
      query: "多 Agent 数量增加是否一定提高研究质量？",
    });
    const { id: runId } = (await started.json()) as { id: string };
    activeRun = runId;
    activeKernel = kernel;
    await swarm.publishPlan(f.account, runId, {
      question: "多 Agent 数量增加是否一定提高研究质量？",
      scope: "只查 LLM 多智能体",
      qualityCriteria: ["有对照"],
      routes: [{ id: "r1", title: "实证", idea: "对照", differsBy: "看数字" }],
      limits: { rounds: 4, minutes: 30 },
    });
    const confirmed = await request(`/v1/swarm/runs/${runId}/plan/confirm`, { planVersion: 1 });
    expect(confirmed.status).toBe(200);

    // 上一回合结束：不能判成答完（0 任务 / 0 交付）。
    // 先等这一轮真的收尾（同一运行不允许两个回合并发，守卫会直接跳过）。
    await quiesce(kernel, runId);
    await swarm.onTurnEnd(f.account, runId, "completed");
    let snapshot = (await (await request(`/v1/swarm/runs/${runId}`)).json()) as any;
    expect(snapshot.run.state).not.toBe("partial");
    expect(snapshot.run.stateReason ?? "").not.toContain("任务都交付了");

    // 再结束几回合也不该答完，轮次按额度往上走、到限才收尾。
    for (let i = 0; i < 4; i += 1) {
      await quiesce(kernel, runId);
      await swarm.onTurnEnd(f.account, runId, "completed");
    }
    snapshot = (await (await request(`/v1/swarm/runs/${runId}`)).json()) as any;
    expect(snapshot.run.state).toBe("partial");
    expect(snapshot.run.endReason).toBe("limit");
    expect(snapshot.run.stateReason).toContain("没有交出可核实的结论");
    expect(snapshot.run.stateReason).not.toContain("任务都交付了");

    // 开跑指令只发一遍。
    expect(prompts.filter((prompt) => prompt.includes("用户已确认计划")).length).toBe(1);
  } finally {
    if (activeKernel && activeRun) await quiesce(activeKernel, activeRun);
    await f.close();
  }
}, 120_000);

it("第三批：跨台委托按 idempotency 幂等，确认建研究档案，决定只记一笔", async () => {
  const f = await kernelFixture();
  try {
    const app = await createApp({
      pool: f.pool,
      auth: { issuer: "https://delegation.fixture/auth/v1", secret: "x".repeat(32) },
      kernel: undefined,
      // 这份用例只验委托的接口与幂等，不需要模型：用一个不回话的内核。
      swarm: new SwarmService({
        db: f.db,
        kernel: {
          submit: async () => ({ runId: f.run, sessionId: "ds-quiet", resume: false }),
          isLive: () => false,
        } as never,
        model: "deepseek-v4-flash",
      }),
    });
    const cookie = await f.sessionCookie();
    // 源台：精读。直接建一份 read 档案（委托只要求它是本账户的源档案）。
    const source = randomUUID();
    await f.admin.query(
      "insert into dossier(id,account_id,bench,title,workspace_path,bench_version) values($1::uuid,$2::uuid,'exploration','探索到一半','/data/dossiers/'||$1::text,'2.0.0')",
      [source, f.account],
    );
    const post = (path: string, body: unknown, key: string) =>
      app.request(path, {
        method: "POST",
        headers: {
          Cookie: cookie,
          "content-type": "application/json",
          "Idempotency-Key": key,
          Origin: "http://localhost",
          "X-ReinLab-CSRF": "1",
        },
        body: JSON.stringify(body),
      });
    const first = await post(
      "/v1/delegations",
      {
        fromBench: "exploration",
        fromDossierId: source,
        question: "多 Agent 数量增加是否一定提高研究质量？",
        materials: [{ ref: "arXiv:2401.00001", version: "v3" }],
      },
      "delegation-1",
    );
    expect(first.status).toBe(201);
    const created = (await first.json()) as any;
    expect(created.state).toBe("awaiting_confirm");
    // 同一个 Idempotency-Key 再来一次：还是这一份委托。
    const again = await post(
      "/v1/delegations",
      {
        fromBench: "exploration",
        fromDossierId: source,
        question: "多 Agent 数量增加是否一定提高研究质量？",
        materials: [{ ref: "arXiv:2401.00001", version: "v3" }],
      },
      "delegation-1",
    );
    expect(((await again.json()) as any).id).toBe(created.id);

    // 决定「采用」：只记一笔、不改源档案内容。
    const decided = await post(
      `/v1/delegations/${created.id}/decide`,
      { decision: "adopt", resultVersion: 0 },
      "delegation-decide-1",
    );
    expect(decided.status).toBe(200);
    expect(((await decided.json()) as any).adopted).toBe(true);
  } finally {
    await f.close();
  }
}, 120_000);

it("B17：查看不升版、同一张卡更新、决定后关卡且幂等", async () => {
  const f = await kernelFixture();
  try {
    const swarm = new SwarmService({
      db: f.db,
      kernel: {
        submit: async () => ({ runId: f.run, sessionId: "ds-quiet", resume: false }),
        isLive: () => false,
      } as never,
      model: "deepseek-v4-flash",
    });
    // 委托 + 一份能出结果的群研运行
    const source = randomUUID();
    await f.admin.query(
      "insert into dossier(id,account_id,bench,title,workspace_path,bench_version) values($1::uuid,$2::uuid,'exploration','源','/data/dossiers/'||$1::text,'2.0.0')",
      [source, f.account],
    );
    const research = randomUUID();
    await f.admin.query(
      "insert into dossier(id,account_id,bench,title,workspace_path,bench_version) values($1::uuid,$2::uuid,'research','委托','/data/dossiers/'||$1::text,'2.0.0')",
      [research, f.account],
    );
    await f.admin.query(
      `insert into run(id,account_id,dossier_id,role_id,mode,request_id,state,budget_cny,input)
       values($1::uuid,$2::uuid,$3::uuid,'bench-swarm','swarm',$4,'waiting',1,$5::jsonb)`,
      [research, f.account, research, randomUUID(), JSON.stringify({ query: "多 Agent 数量" })],
    );
    await f.admin.query(
      `insert into swarm_run(account_id,run_id,dossier_id,question,state,plan_version,round,limit_rounds,limit_minutes)
       values($1,$2,$3,'多 Agent 数量增加是否一定提高研究质量？','partial',1,1,4,30)`,
      [f.account, research, research],
    );
    const delegated = await f.admin.query(
      `insert into delegation(id,account_id,from_dossier,from_bench,to_bench,to_dossier,to_run,request,budget_cny,state)
       values(gen_random_uuid(),$1,$2,'exploration','research',$3,$4,$5,8,'running') returning id`,
      [
        f.account,
        source,
        research,
        research,
        JSON.stringify({ question: "多 Agent 数量增加是否一定提高研究质量？" }),
      ],
    );
    const delegationId = String(delegated.rows[0].id);

    const first = await refreshResultCard(f.db, swarm, f.account, delegationId);
    const second = await refreshResultCard(f.db, swarm, f.account, delegationId);
    // 内容没变：版本不动（B17①）。
    expect((first as any).version).toBe(1);
    expect((second as any).version).toBe(1);
    const cards = await f.admin.query(
      "select id, state, title from approval where account_id=$1 and kind='delegation_result'",
      [f.account],
    );
    // 只有一张卡（B17②）。
    expect(cards.rows).toHaveLength(1);

    // 决定：卡关掉 + 同版本重复决定幂等（B17③④）。
    const decide = (decision: "adopt" | "dismiss") =>
      decideDelegation(
        f.db,
        f.account,
        delegationId,
        { decision, resultVersion: 1 },
        async (client, account, dossier, text) => {
          await noteToDossier(client, account, dossier, text);
        },
      );
    const once = await decide("adopt");
    expect(once.adopted).toBe(true);
    const closed = await f.admin.query(
      "select state from approval where account_id=$1 and kind='delegation_result'",
      [f.account],
    );
    expect(closed.rows[0]?.state).toBe("approved");
    await decide("adopt");
    const notes = await f.admin.query(
      "select count(*)::int n from event where dossier_id=$1 and action='delegation.decide'",
      [source],
    );
    expect(notes.rows[0].n).toBe(1);
  } finally {
    await f.close();
  }
}, 120_000);


// ── 第一批 v2 契约 / 持久驱动 / 预算内收尾定向用例 ─────────────────

function v2Contract(overrides: Record<string, unknown> = {}) {
  return {
    version: 2,
    question: "核查两份微积分讲义的可读原件",
    mode: "audit",
    targets: [
      { targetId: "M17", label: "微积分讲义 A" },
      { targetId: "M29", label: "微积分讲义 B" },
    ],
    coverageDimensions: [{ id: "original", label: "讲义归属及原件", minVerified: 1 }],
    assetRequirements: [
      { id: "pdf", kind: "direct_pdf", minCount: 1, dimensionId: "original" },
    ],
    budget: { rounds: 1, minutes: 1, maxConcurrent: 2, maxCny: 2 },
    deliverySchema: {
      type: "object",
      properties: { summary: { type: "string" } },
    },
    ...overrides,
  };
}

function fakeSwarmKernel(
  options: {
    live?: boolean | ((runId: string) => boolean);
    submitError?: unknown;
  } = {},
) {
  const submits: { account: string; runId: string; options: any }[] = [];
  const cancels: string[] = [];
  const queuedPrompts: { account: string; runId: string; sessionId: string; text: string }[] = [];
  const kernel = {
    submit: async (account: string, runId: string, optionsArg: any = {}) => {
      if (options.submitError !== undefined) throw options.submitError;
      submits.push({ account, runId, options: optionsArg });
      return { runId, sessionId: "ds-fake-lead", resume: false };
    },
    isLive: (runId: string) =>
      typeof options.live === "function" ? options.live(runId) : Boolean(options.live),
    queuePrompt: async (account: string, runId: string, sessionId: string, text: string) => {
      queuedPrompts.push({ account, runId, sessionId, text });
      return { ok: true as const, id: "m-" + queuedPrompts.length, mode: "steer" as const };
    },
    cancel: async (_account: string, runId: string) => {
      cancels.push(runId);
      return { ok: true };
    },
  };
  return { kernel, submits, cancels, queuedPrompts };
}

async function addDossier(f: Awaited<ReturnType<typeof kernelFixture>>, bench: string) {
  const id = randomUUID();
  await f.admin.query(
    "insert into dossier(id,account_id,bench,title,workspace_path,bench_version) values($1::uuid,$2::uuid,$3,'源档案','/data/dossiers/'||$1::text,'2.0.0')",
    [id, f.account, bench],
  );
  return id;
}

async function insertV2Run(
  f: Awaited<ReturnType<typeof kernelFixture>>,
  overrides: {
    state?: string;
    round?: number;
    limitRounds?: number;
    limitMinutes?: number;
    activeMs?: number;
    activeSince?: Date | null;
    maxCny?: number;
    contract?: Record<string, unknown>;
    leadSession?: string | null;
  } = {},
) {
  const dossierId = await addDossier(f, "research");
  const runId = randomUUID();
  const contract = overrides.contract ?? v2Contract({
    budget: {
      rounds: overrides.limitRounds ?? 4,
      minutes: overrides.limitMinutes ?? 30,
      maxConcurrent: 2,
      maxCny: overrides.maxCny ?? 5,
    },
  });
  await f.admin.query(
    `insert into run(id,account_id,dossier_id,role_id,mode,request_id,state,budget_cny,input)
     values($1::uuid,$2::uuid,$3::uuid,'bench-swarm','swarm',$4,'waiting',$5,$6::jsonb)`,
    [runId, f.account, dossierId, randomUUID(), Number((contract as any).budget?.maxCny ?? 5), JSON.stringify({ query: "q" })],
  );
  await f.admin.query(
    `insert into swarm_run(account_id,run_id,dossier_id,question,state,round,plan_version,
       limit_rounds,limit_minutes,active_ms,active_since,driver_version,contract,lead_session,started_at)
     values($1,$2,$3,$4,$5,$6,1,$7,$8,$9,$10,2,$11,$12,now())`,
    [
      f.account,
      runId,
      dossierId,
      String((contract as any).question ?? "q"),
      overrides.state ?? "running",
      overrides.round ?? 1,
      overrides.limitRounds ?? 4,
      overrides.limitMinutes ?? 30,
      overrides.activeMs ?? 0,
      overrides.activeSince === undefined ? new Date() : overrides.activeSince,
      JSON.stringify(contract),
      overrides.leadSession ?? null,
    ],
  );
  return { runId, dossierId };
}

async function insertVerifiedClaim(
  f: Awaited<ReturnType<typeof kernelFixture>>,
  runId: string,
  text = "已核实的结论",
) {
  const id = randomUUID();
  await f.admin.query(
    `insert into swarm_claim(account_id,run_id,id,submission_id,version,text,basis,status,author,
       verified_version,verified_by,verified_at,visibility,round)
     values($1,$2,$3,'sub-verified',1,$4,'checked_fact','verified','lead',1,'verifier',now(),'all',1)`,
    [f.account, runId, id, text],
  );
  return id;
}

it("v2：契约非法 422 带路径、同键不同载荷 409、autonomous 单事务直跑不双发", async () => {
  const f = await kernelFixture();
  try {
    const source = await addDossier(f, "exploration");
    const { kernel, submits } = fakeSwarmKernel();
    const swarm = new SwarmService({ db: f.db, kernel: kernel as never, model: "deepseek-v4-flash" });
    const driver = new SwarmDriver({
      db: f.db,
      listAccounts: () => [f.account],
      onExecuteAction: (action) => swarm.executeDriverAction(action),
      pollMs: 60_000,
    });
    const app = await createApp({
      pool: f.pool,
      auth: { issuer: "https://swarm-v2.fixture/auth/v1", secret: randomBytes(48) },
      kernel: kernel as never,
      swarm,
      swarmDriver: driver,
    });
    const cookie = await f.sessionCookie();
    const request = (path: string, body?: unknown, key = randomUUID()) =>
      app.request(path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Cookie: cookie,
          ...(body === undefined
            ? {}
            : {
                Origin: new URL(path, "http://localhost").origin,
                "X-ReinLab-CSRF": "1",
                "content-type": "application/json",
                "Idempotency-Key": key,
              }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    // 非法契约：422 + 字段路径（不静默补齐/抬升）。
    const invalid = await request(
      "/v1/delegations",
      {
        fromBench: "exploration",
        fromDossierId: source,
        contract: v2Contract({
          targets: [],
          coverageDimensions: [],
          budget: { rounds: 0, minutes: 1, maxConcurrent: 2, maxCny: 2 },
        }),
      },
      "v2-invalid",
    );
    expect(invalid.status).toBe(422);
    const invalidBody = (await invalid.json()) as any;
    expect(invalidBody.code).toBe("CONTRACT_INVALID");
    expect(invalidBody.errors.some((entry: any) => entry.path === "budget.rounds")).toBe(true);
    expect(invalidBody.errors.some((entry: any) => entry.path === "targets")).toBe(true);

    // 交付 schema 悬空 $ref：Ajv 实际编译拦住，不放过运行时才炸的 schema。
    const dangling = await request(
      "/v1/delegations",
      {
        fromBench: "exploration",
        fromDossierId: source,
        contract: v2Contract({
          deliverySchema: {
            type: "object",
            properties: { x: { $ref: "#/$defs/missing" } },
          },
        }),
      },
      "v2-dangling-ref",
    );
    expect(dangling.status).toBe(422);
    const danglingBody = (await dangling.json()) as any;
    expect(danglingBody.code).toBe("CONTRACT_INVALID");
    expect(
      danglingBody.errors.some(
        (entry: any) => typeof entry.path === "string" && entry.path.startsWith("deliverySchema"),
      ),
    ).toBe(true);

    // autonomous 1 轮/1 分钟双目标 audit：单事务直跑，计划已登记。
    const key = "v2-auto-1";
    const contract = v2Contract();
    const first = await request(
      "/v1/delegations",
      { fromBench: "exploration", fromDossierId: source, contract },
      key,
    );
    expect(first.status).toBe(201);
    const made = (await first.json()) as any;
    expect(made.id).toBe(made.delegationId);
    expect(made.researchDossierId).toBeTruthy();
    expect(made.runId).toBeTruthy();
    expect(made.runState).toBe("running");
    expect(made.driverVersion).toBe(2);

    const snapshot = await swarm.snapshot(f.account, made.runId);
    expect(snapshot.run.state).toBe("running");
    expect(snapshot.run.driverVersion).toBe(2);
    expect(snapshot.run.limits).toEqual({ rounds: 1, minutes: 1 });
    expect(snapshot.plan?.version).toBe(1);
    expect(snapshot.plan?.needsConfirm).toBe(false);
    expect(snapshot.contract?.version).toBe(2);
    // 没有澄清/确认卡，直接入队 start 并只发一次。
    const cards = await f.admin.query(
      "select count(*)::int n from approval where account_id=$1 and run_id=$2 and state='pending'",
      [f.account, made.runId],
    );
    expect(cards.rows[0].n).toBe(0);
    const actions = await f.admin.query(
      "select key,kind,state from swarm_action where account_id=$1 and run_id=$2",
      [f.account, made.runId],
    );
    expect(actions.rows.filter((row) => row.kind === "start")).toHaveLength(1);
    expect(submits).toHaveLength(1);
    expect(String(submits[0].options.prompt)).toContain("用户已确认计划");

    // 重复接单同键同载荷：同一运行，不新增动作/不双发。
    const again = await request(
      "/v1/delegations",
      { fromBench: "exploration", fromDossierId: source, contract },
      key,
    );
    expect(again.status).toBe(201);
    expect(((await again.json()) as any).runId).toBe(made.runId);
    expect(submits).toHaveLength(1);
    const runs = await f.admin.query(
      "select count(*)::int n from swarm_run where account_id=$1 and dossier_id=$2",
      [f.account, made.researchDossierId],
    );
    expect(runs.rows[0].n).toBe(1);

    // 同键不同载荷：409。
    const conflict = await request(
      "/v1/delegations",
      {
        fromBench: "exploration",
        fromDossierId: source,
        contract: v2Contract({ question: "换一个问题" }),
      },
      key,
    );
    expect(conflict.status).toBe(409);
    expect(((await conflict.json()) as any).code).toBe("IDEMPOTENCY_CONFLICT");

    // GET 列表/详情只读：返回真实 runState/driverVersion，不升版、不写事件。
    const list = (await (await request(`/v1/delegations?fromDossierId=${source}`)).json()) as any;
    const listed = list.items.find((item: any) => item.id === made.id);
    expect(listed.runState).toBe("running");
    expect(listed.driverVersion).toBe(2);
    const eventsBefore = (
      await f.admin.query("select count(*)::int n from swarm_event where account_id=$1 and run_id=$2", [
        f.account,
        made.runId,
      ])
    ).rows[0].n;
    const detail1 = (await (await request(`/v1/delegations/${made.id}`)).json()) as any;
    const detail2 = (await (await request(`/v1/delegations/${made.id}`)).json()) as any;
    expect(detail1.runState).toBe("running");
    expect(detail1.driverVersion).toBe(2);
    expect(detail2.resultVersion).toBe(detail1.resultVersion);
    const eventsAfter = (
      await f.admin.query("select count(*)::int n from swarm_event where account_id=$1 and run_id=$2", [
        f.account,
        made.runId,
      ])
    ).rows[0].n;
    expect(eventsAfter).toBe(eventsBefore);
  } finally {
    await f.close();
  }
}, 120_000);

it("v2 confirm_plan 保持澄清→确认链路，legacy 创建→confirm 向后兼容", async () => {
  const f = await kernelFixture();
  try {
    const source = await addDossier(f, "exploration");
    const legacySource = await addDossier(f, "research");
    const { kernel, submits, cancels } = fakeSwarmKernel();
    const swarm = new SwarmService({ db: f.db, kernel: kernel as never, model: "deepseek-v4-flash" });
    const driver = new SwarmDriver({
      db: f.db,
      listAccounts: () => [f.account],
      onExecuteAction: (action) => swarm.executeDriverAction(action),
      pollMs: 60_000,
    });
    const app = await createApp({
      pool: f.pool,
      auth: { issuer: "https://swarm-v2-confirm.fixture/auth/v1", secret: randomBytes(48) },
      kernel: kernel as never,
      swarm,
      swarmDriver: driver,
    });
    const cookie = await f.sessionCookie();
    const request = (path: string, body?: unknown, key = randomUUID()) =>
      app.request(path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Cookie: cookie,
          ...(body === undefined
            ? {}
            : {
                Origin: new URL(path, "http://localhost").origin,
                "X-ReinLab-CSRF": "1",
                "content-type": "application/json",
                "Idempotency-Key": key,
              }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    const contract = v2Contract({
      interactionPolicy: "confirm_plan",
      budget: { rounds: 1, minutes: 1, maxConcurrent: 2, maxCny: 2 },
    });
    const created = await request(
      "/v1/delegations",
      { fromBench: "exploration", fromDossierId: source, contract },
      "v2-confirm-plan-create",
    );
    expect(created.status).toBe(201);
    const made = (await created.json()) as any;
    expect(made.state).toBe("awaiting_confirm");
    expect(made.runId).toBeNull();

    const confirmed = await request(`/v1/delegations/${made.id}/confirm`, {}, "v2-confirm-plan-1");
    expect(confirmed.status).toBe(200);
    const { runId } = (await confirmed.json()) as any;
    let snapshot = await swarm.snapshot(f.account, runId);
    expect(snapshot.run.state).toBe("clarifying");
    expect(snapshot.run.driverVersion).toBe(2);
    expect(snapshot.plan).toBeNull();
    expect(submits).toHaveLength(1);

    await swarm.publishPlan(f.account, runId, {
      question: contract.question,
      scope: "只看原件",
      qualityCriteria: ["能找到直接 PDF"],
      routes: [
        { id: "r1", title: "目标 A", idea: "查 A", differsBy: "A" },
        { id: "r2", title: "目标 B", idea: "查 B", differsBy: "B" },
      ],
      limits: { rounds: 1, minutes: 1 },
    });
    snapshot = await swarm.snapshot(f.account, runId);
    expect(snapshot.run.state).toBe("awaiting_confirm");
    expect(snapshot.plan?.version).toBe(1);

    const planConfirmed = await request(`/v1/swarm/runs/${runId}/plan/confirm`, {
      planVersion: 1,
    });
    expect(planConfirmed.status).toBe(200);
    snapshot = await swarm.snapshot(f.account, runId);
    expect(snapshot.run.state).toBe("running");
    expect(snapshot.run.limits).toEqual({ rounds: 1, minutes: 1 });
    expect(submits).toHaveLength(2);
    expect(String(submits[1].options.prompt)).toContain("用户已确认计划");
    expect(cancels).toHaveLength(0);

    // 旧创建→确认流程仍可用：完整提示（背景/材料/约束）+ 澄清提示不能丢，且不入队驱动动作。
    const legacy = await request(
      "/v1/delegations",
      {
        fromBench: "research",
        fromDossierId: legacySource,
        question: "旧委托还能澄清吗？",
        background: "已有材料 A-17",
        expected: "给出可核实结论",
        constraints: "只看公开来源",
        materials: [{ ref: "arXiv:2401.00001", version: "v3" }],
      },
      "legacy-delegation-create",
    );
    expect(legacy.status).toBe(201);
    const legacyCreated = (await legacy.json()) as any;
    expect(legacyCreated.state).toBe("awaiting_confirm");
    const legacyConfirmed = await request(
      `/v1/delegations/${legacyCreated.id}/confirm`,
      {},
      "legacy-delegation-confirm",
    );
    expect(legacyConfirmed.status).toBe(200);
    const legacyOutcome = (await legacyConfirmed.json()) as any;
    expect(legacyOutcome.researchDossierId).toBeTruthy();
    expect(legacyOutcome.runId).toBeTruthy();
    const legacySnap = await swarm.snapshot(f.account, legacyOutcome.runId);
    expect(legacySnap.run.state).toBe("clarifying");
    expect(legacySnap.run.driverVersion).toBe(0);
    const legacyStartActions = await f.admin.query(
      "select key from swarm_action where account_id=$1 and run_id=$2 and kind='start'",
      [f.account, legacyOutcome.runId],
    );
    expect(legacyStartActions.rows).toHaveLength(0);
    expect(submits).toHaveLength(3);
    const legacyPrompt = String(submits[2].options.prompt ?? "");
    expect(legacyPrompt).toContain("旧委托还能澄清吗？");
    expect(legacyPrompt).toContain("已有材料 A-17");
    expect(legacyPrompt).toContain("给出可核实结论");
    expect(legacyPrompt).toContain("只看公开来源");
    expect(legacyPrompt).toContain("现在还在澄清阶段");
  } finally {
    await f.close();
  }
}, 120_000);

it("v2 finish 干预原子转 finishing 给收尾窗口，不立即硬杀内核", async () => {
  const f = await kernelFixture();
  try {
    const { kernel, cancels } = fakeSwarmKernel();
    const swarm = new SwarmService({ db: f.db, kernel: kernel as never, model: "deepseek-v4-flash" });
    const { runId } = await insertV2Run(f, { maxCny: 5, limitMinutes: 30 });
    const outcome = await swarm.createIntervention(f.account, runId, {
      kind: "finish",
      text: "用户提前收尾",
    });
    expect(outcome.run.state).toBe("finishing");
    expect(outcome.run.finishReason).toBe("用户提前收尾");
    expect(outcome.run.finishDeadline).toBeTruthy();
    expect(cancels).toHaveLength(0);
    const actions = await f.admin.query(
      "select key,kind,state,payload from swarm_action where account_id=$1 and run_id=$2 order by key",
      [f.account, runId],
    );
    expect(actions.rows.map((row) => row.kind)).toEqual(["finish", "finish"]);
    expect(actions.rows.some((row) => row.payload?.timeout === true)).toBe(true);
    expect(outcome.intervention.state).toBe("applied");
  } finally {
    await f.close();
  }
}, 120_000);

it("v2 onTurnEnd 在 answered 且无分歧时落 done/answered", async () => {
  const f = await kernelFixture();
  try {
    const { kernel } = fakeSwarmKernel();
    const swarm = new SwarmService({ db: f.db, kernel: kernel as never, model: "deepseek-v4-flash" });
    // 情况一：达到轮次上限后进入 finishing，收尾回合结束落 done/answered。
    const first = await insertV2Run(f, { limitRounds: 1, limitMinutes: 30, activeMs: 1000 });
    await insertVerifiedClaim(f, first.runId, "第一份讲义有直接 PDF");
    await swarm.onTurnEnd(f.account, first.runId, "completed");
    let snap = await swarm.snapshot(f.account, first.runId);
    expect(snap.run.state).toBe("finishing");
    await swarm.onTurnEnd(f.account, first.runId, "completed");
    snap = await swarm.snapshot(f.account, first.runId);
    expect(snap.run.state).toBe("done");
    expect(snap.run.endReason).toBe("answered");

    // 情况二：时间已尽时直接本地结算，同样是 done/answered。
    const second = await insertV2Run(f, {
      limitRounds: 4,
      limitMinutes: 1,
      activeMs: 60_000,
      activeSince: null,
    });
    await insertVerifiedClaim(f, second.runId, "第二条已核实结论");
    await swarm.onTurnEnd(f.account, second.runId, "completed");
    const secondSnap = await swarm.snapshot(f.account, second.runId);
    expect(secondSnap.run.state).toBe("done");
    expect(secondSnap.run.endReason).toBe("answered");
  } finally {
    await f.close();
  }
}, 120_000);

it("v2 致命 402/QUOTA 不重试也不发起付费收尾", async () => {
  const f = await kernelFixture();
  try {
    const { kernel, submits } = fakeSwarmKernel();
    const swarm = new SwarmService({ db: f.db, kernel: kernel as never, model: "deepseek-v4-flash" });
    const { runId } = await insertV2Run(f, { limitRounds: 4 });
    await f.admin.query(
      `insert into swarm_action(account_id,run_id,key,kind,payload,state)
       values($1,$2,'advance:v1:r2','advance','{}','pending')`,
      [f.account, runId],
    );
    await swarm.onTurnEnd(f.account, runId, "failed", "402 QUOTA insufficient_quota");
    const snap = await swarm.snapshot(f.account, runId);
    expect(snap.run.state).toBe("failed");
    expect(snap.run.endReason).toBe("error");
    expect(snap.run.stateReason).toContain("QUOTA");
    const actions = await f.admin.query(
      "select kind,state,payload from swarm_action where account_id=$1 and run_id=$2",
      [f.account, runId],
    );
    expect(actions.rows.filter((row) => row.kind === "finish")).toHaveLength(0);
    expect(actions.rows.some((row) => row.kind === "advance" && row.payload?.retry === true)).toBe(false);
    expect(actions.rows.some((row) => row.state === "pending")).toBe(false);
    expect(submits).toHaveLength(0);
  } finally {
    await f.close();
  }
}, 120_000);

it("v2 瞬错有限退避重试，单队员失败不拖死整队", async () => {
  const f = await kernelFixture();
  try {
    const { kernel, submits } = fakeSwarmKernel();
    const swarm = new SwarmService({ db: f.db, kernel: kernel as never, model: "deepseek-v4-flash" });
    const { runId } = await insertV2Run(f, { limitRounds: 4, round: 1 });
    await swarm.onTurnEnd(f.account, runId, "failed", "KERNEL_SESSION_RESTORE_FAILED");
    let snap = await swarm.snapshot(f.account, runId);
    expect(snap.run.state).toBe("running");
    expect(snap.run.stateReason ?? "").toContain("退避重试");
    const retryRows = async () =>
      (
        await f.admin.query(
          `select key,state,payload from swarm_action
            where account_id=$1 and run_id=$2 and kind='advance' and payload->>'retry'='true'
            order by key`,
          [f.account, runId],
        )
      ).rows;
    expect(await retryRows()).toHaveLength(1);
    await swarm.onTurnEnd(f.account, runId, "failed", "503");
    expect(await retryRows()).toHaveLength(1); // 有在途重试不重复入队
    await f.admin.query(
      "update swarm_action set state='done' where account_id=$1 and run_id=$2 and key like 'retry:%'",
      [f.account, runId],
    );
    await swarm.onTurnEnd(f.account, runId, "failed", "503");
    expect(await retryRows()).toHaveLength(2);
    await f.admin.query(
      "update swarm_action set state='done' where account_id=$1 and run_id=$2 and key like 'retry:%'",
      [f.account, runId],
    );
    await swarm.onTurnEnd(f.account, runId, "failed", "503");
    snap = await swarm.snapshot(f.account, runId);
    expect(snap.run.state).toBe("failed");
    expect(snap.run.stateReason).toContain("连续重试仍失败");
    expect(await retryRows()).toHaveLength(2);
    expect(submits).toHaveLength(0);

    // 单个队员失败只标它自己，运行和其余队员继续。
    const team = await insertV2Run(f, { leadSession: "ds-lead" });
    await f.admin.query(
      `insert into event(account_id,dossier_id,run_id,kind,action,payload,session_id)
       values($1,$2,$3,'dsh','team/member',$4::jsonb,'ds-lead')`,
      [
        f.account,
        team.dossierId,
        team.runId,
        JSON.stringify({
          teamId: "ds-lead",
          version: 2,
          member: { id: "ds-r1", name: "r1", phase: "failed", error: "worker crashed" },
        }),
      ],
    );
    await swarm.project(f.account, team.runId);
    const teamSnap = await swarm.snapshot(f.account, team.runId);
    expect(teamSnap.run.state).toBe("running");
    expect(teamSnap.members.find((member) => member.id === "r1")?.state).toBe("failed");
    const teamFinish = await f.admin.query(
      "select count(*)::int n from swarm_action where account_id=$1 and run_id=$2 and kind='finish'",
      [f.account, team.runId],
    );
    expect(teamFinish.rows[0].n).toBe(0);
  } finally {
    await f.close();
  }
}, 120_000);

it("v2 驱动动作派发前重开 failed/interrupted run 行，不在根上撞 RUN_NOT_STARTABLE", async () => {
  const f = await kernelFixture();
  try {
    const { kernel, submits } = fakeSwarmKernel();
    const swarm = new SwarmService({ db: f.db, kernel: kernel as never, model: "deepseek-v4-flash" });
    const driver = new SwarmDriver({
      db: f.db,
      listAccounts: () => [f.account],
      onExecuteAction: (action) => swarm.executeDriverAction(action),
      isLive: () => true,
    });
    for (const state of ["failed", "interrupted"] as const) {
      const { runId } = await insertV2Run(f, { state: "running", round: 1, limitRounds: 4 });
      await f.admin.query("update run set state=$3 where account_id=$1 and id=$2", [
        f.account,
        runId,
        state,
      ]);
      await f.admin.query(
        `insert into swarm_action(account_id,run_id,key,kind,payload,state)
         values($1,$2,'advance:v1:r2','advance',$3,'pending')`,
        [f.account, runId, JSON.stringify({ planVersion: 1, round: 1 })],
      );
      expect(await driver.scanAccount(f.account)).toBe(1);
      const runRow = await f.admin.query(
        "select state from run where account_id=$1 and id=$2",
        [f.account, runId],
      );
      expect(runRow.rows[0]?.state).toBe("waiting");
    }
    expect(submits).toHaveLength(2);
  } finally {
    await f.close();
  }
}, 120_000);

it("v2 重启恢复：活跃 run 无待领动作时自动补派 advance/finish/timeout", async () => {
  const f = await kernelFixture();
  try {
    const { kernel, submits, cancels } = fakeSwarmKernel();
    const swarm = new SwarmService({ db: f.db, kernel: kernel as never, model: "deepseek-v4-flash" });
    const driver = new SwarmDriver({
      db: f.db,
      listAccounts: () => [f.account],
      onExecuteAction: (action) => swarm.executeDriverAction(action),
      isLive: () => false,
    });
    const running = await insertV2Run(f, { state: "running", round: 1, limitRounds: 4 });
    // 常规 scanAccount 不会误触发崩溃恢复（避免撞上 onTurnEnd 1200ms 延迟窗口）。
    expect(await driver.scanAccount(f.account)).toBe(0);
    // 仅在启动对账 recoverOnStartup 时补派缺失动作。
    expect(await driver.recoverOnStartup()).toBe(1);
    expect(await driver.scanAccount(f.account)).toBe(1);
    expect(submits.some((entry) => entry.runId === running.runId)).toBe(true);

    const finishing = await insertV2Run(f, { state: "finishing", round: 1, limitRounds: 4 });
    await f.admin.query(
      `update swarm_run
          set finish_reason='user_finished', finish_deadline=now() + interval '1 minute'
        where account_id=$1 and run_id=$2`,
      [f.account, finishing.runId],
    );
    expect(await driver.recoverOnStartup()).toBeGreaterThanOrEqual(1);
    await driver.scanAccount(f.account);
    expect(
      submits.some(
        (entry) =>
          entry.runId === finishing.runId &&
          String(entry.options.prompt ?? "").includes("现在进入收尾阶段"),
      ),
    ).toBe(true);
    const timeoutRows = await f.admin.query(
      `select state from swarm_action
        where account_id=$1 and run_id=$2 and kind='finish' and payload->>'timeout'='true'`,
      [f.account, finishing.runId],
    );
    expect(timeoutRows.rows).toHaveLength(1);
    expect(timeoutRows.rows[0]?.state).toBe("pending");

    const overdue = await insertV2Run(f, { state: "finishing", round: 1, limitRounds: 4 });
    await f.admin.query(
      `update swarm_run
          set finish_reason='user_finished', finish_deadline=now() - interval '1 minute'
        where account_id=$1 and run_id=$2`,
      [f.account, overdue.runId],
    );
    expect(await driver.recoverOnStartup()).toBeGreaterThanOrEqual(1);
    await driver.scanAccount(f.account);
    expect(cancels).toContain(overdue.runId);
    const overdueSnap = await swarm.snapshot(f.account, overdue.runId);
    expect(overdueSnap.run.state).toBe("partial");
    expect(overdueSnap.run.endReason).toBe("user_finished");
  } finally {
    await f.close();
  }
}, 120_000);

it("v2 finish 在 Lead 运行时走收件箱收尾并保留 timeout，SESSION_BUSY 延后不标 failed", async () => {
  const f = await kernelFixture();
  try {
    const live = fakeSwarmKernel({ live: true });
    const swarmLive = new SwarmService({
      db: f.db,
      kernel: live.kernel as never,
      model: "deepseek-v4-flash",
    });
    const { runId } = await insertV2Run(f, {
      state: "running",
      round: 1,
      leadSession: "ds-lead",
    });
    await swarmLive.createIntervention(f.account, runId, { kind: "finish", text: "提前收尾" });
    const driverLive = new SwarmDriver({
      db: f.db,
      listAccounts: () => [f.account],
      onExecuteAction: (action) => swarmLive.executeDriverAction(action),
      isLive: () => true,
    });
    expect(await driverLive.scanAccount(f.account)).toBe(1);
    expect(live.submits).toHaveLength(0);
    const inbox = await f.admin.query(
      "select kind, text, state from swarm_inbox where account_id=$1 and run_id=$2 and target='lead'",
      [f.account, runId],
    );
    expect(inbox.rows).toHaveLength(1);
    expect(String(inbox.rows[0]?.text ?? "")).toContain("现在进入收尾阶段");
    expect(inbox.rows[0]?.state).toBe("queued");
    const finishAction = await f.admin.query(
      `select state from swarm_action
        where account_id=$1 and run_id=$2 and kind='finish' and coalesce(payload->>'timeout','false')<>'true'`,
      [f.account, runId],
    );
    expect(finishAction.rows[0]?.state).toBe("done");
    const timeoutAction = await f.admin.query(
      `select state from swarm_action
        where account_id=$1 and run_id=$2 and kind='finish' and payload->>'timeout'='true'`,
      [f.account, runId],
    );
    expect(timeoutAction.rows[0]?.state).toBe("pending");
    expect((await swarmLive.snapshot(f.account, runId)).run.state).toBe("finishing");

    // 竞态撞 SESSION_BUSY：动作回到 pending 等下一拍，不直接标 failed/落终态。
    const busy = fakeSwarmKernel({
      live: false,
      submitError: Object.assign(
        new Error("这段会话还在被上一次运行占用，请稍后再试。"),
        { code: "SESSION_BUSY" },
      ),
    });
    const swarmBusy = new SwarmService({
      db: f.db,
      kernel: busy.kernel as never,
      model: "deepseek-v4-flash",
    });
    const busyRun = await insertV2Run(f, { state: "running", round: 1, limitRounds: 4 });
    await f.admin.query(
      `insert into swarm_action(account_id,run_id,key,kind,payload,state)
       values($1,$2,'advance:v1:r1','advance','{}'::jsonb,'pending')`,
      [f.account, busyRun.runId],
    );
    const busyDriver = new SwarmDriver({
      db: f.db,
      listAccounts: () => [f.account],
      onExecuteAction: (action) => swarmBusy.executeDriverAction(action),
      isLive: () => false,
    });
    await busyDriver.scanAccount(f.account);
    const busyAction = await f.admin.query(
      "select state,last_error from swarm_action where account_id=$1 and run_id=$2 and key='advance:v1:r1'",
      [f.account, busyRun.runId],
    );
    expect(busyAction.rows[0]?.state).toBe("pending");
    expect(String(busyAction.rows[0]?.last_error ?? "")).toContain("占用");
    expect((await swarmBusy.snapshot(f.account, busyRun.runId)).run.state).toBe("running");
  } finally {
    await f.close();
  }
}, 120_000);

it("v2 核心动作致命失败/重试耗尽通过 onActionFailed 落终态，不留僵尸 running", async () => {
  const f = await kernelFixture();
  try {
    const fatalKernel = fakeSwarmKernel({
      live: false,
      submitError: Object.assign(new Error("402 QUOTA insufficient_quota"), { status: 402 }),
    });
    const swarmFatal = new SwarmService({
      db: f.db,
      kernel: fatalKernel.kernel as never,
      model: "deepseek-v4-flash",
    });
    const fatal = await insertV2Run(f, { state: "running", round: 1, limitRounds: 4 });
    await f.admin.query(
      `insert into swarm_action(account_id,run_id,key,kind,payload,state)
       values($1,$2,'advance:v1:r1','advance','{}'::jsonb,'pending')`,
      [f.account, fatal.runId],
    );
    const fatalDriver = new SwarmDriver({
      db: f.db,
      listAccounts: () => [f.account],
      onExecuteAction: (action) => swarmFatal.executeDriverAction(action),
      isLive: () => true,
      onActionFailed: (action, error, kind) =>
        swarmFatal.onDriverActionFailed(action, error, kind),
    });
    await fatalDriver.scanAccount(f.account);
    const fatalSnap = await swarmFatal.snapshot(f.account, fatal.runId);
    expect(fatalSnap.run.state).toBe("failed");
    expect(fatalSnap.run.endReason).toBe("error");
    expect(fatalSnap.run.stateReason ?? "").toContain("QUOTA");
    const fatalAction = await f.admin.query(
      "select state from swarm_action where account_id=$1 and run_id=$2",
      [f.account, fatal.runId],
    );
    expect(fatalAction.rows[0]?.state).toBe("failed");

    const transientKernel = fakeSwarmKernel({
      live: false,
      submitError: new Error("503 upstream unavailable"),
    });
    const swarmTransient = new SwarmService({
      db: f.db,
      kernel: transientKernel.kernel as never,
      model: "deepseek-v4-flash",
    });
    const exhausted = await insertV2Run(f, { state: "running", round: 1, limitRounds: 4 });
    await f.admin.query(
      `insert into swarm_action(account_id,run_id,key,kind,payload,state,attempt)
       values($1,$2,'advance:v1:r1','advance','{}'::jsonb,'pending',2)`,
      [f.account, exhausted.runId],
    );
    const exhaustedDriver = new SwarmDriver({
      db: f.db,
      listAccounts: () => [f.account],
      onExecuteAction: (action) => swarmTransient.executeDriverAction(action),
      isLive: () => true,
      onActionFailed: (action, error, kind) =>
        swarmTransient.onDriverActionFailed(action, error, kind),
    });
    await exhaustedDriver.scanAccount(f.account);
    const exhaustedSnap = await swarmTransient.snapshot(f.account, exhausted.runId);
    expect(exhaustedSnap.run.state).toBe("failed");
    expect(exhaustedSnap.run.stateReason ?? "").toContain("重试");
    const lingering = await f.admin.query(
      `select count(*)::int n from swarm_action
        where account_id=$1 and run_id=$2 and state in ('pending','leased')`,
      [f.account, exhausted.runId],
    );
    expect(lingering.rows[0]?.n).toBe(0);
  } finally {
    await f.close();
  }
}, 120_000);

it("投影并发只折算一次，同一队员消息不重复", async () => {
  const f = await kernelFixture();
  try {
    const { kernel } = fakeSwarmKernel();
    const swarm = new SwarmService({ db: f.db, kernel: kernel as never, model: "deepseek-v4-flash" });
    const { runId } = await insertV2Run(f, { leadSession: "ds-lead", state: "clarifying", round: 0 });
    await f.admin.query(
      `insert into event(account_id,dossier_id,run_id,kind,action,payload,session_id)
       select $1, r.dossier_id, r.run_id, 'dsh', 'team/member', $2::jsonb, 'ds-lead'
         from swarm_run r where r.account_id=$1 and r.run_id=$3`,
      [
        f.account,
        JSON.stringify({
          teamId: "ds-lead",
          version: 2,
          member: { id: "ds-researcher", name: "researcher-01", phase: "active" },
        }),
        runId,
      ],
    );
    await f.admin.query(
      `insert into event(account_id,dossier_id,run_id,kind,action,payload,session_id)
       select $1, r.dossier_id, r.run_id, 'dsh', 'user/message', $2::jsonb, 'ds-lead'
         from swarm_run r where r.account_id=$1 and r.run_id=$3`,
      [
        f.account,
        JSON.stringify({
          source: { form: "relay", kind: "agent-message", senderSessionId: "ds-researcher" },
          content: [
            { type: "text", text: "Team message from researcher-01:" },
            { type: "text", text: "r1 先交一版" },
          ],
        }),
        runId,
      ],
    );
    await Promise.all([swarm.project(f.account, runId), swarm.project(f.account, runId)]);
    const snap = await swarm.snapshot(f.account, runId);
    const messages = snap.posts; // 确保快照本身不再重复投影
    void messages;
    const rows = await f.admin.query(
      `select count(*)::int n from swarm_event
        where account_id=$1 and run_id=$2 and type='bus'
          and data->>'type'='message' and data->>'text'='r1 先交一版'`,
      [f.account, runId],
    );
    expect(rows.rows[0].n).toBe(1);
  } finally {
    await f.close();
  }
}, 120_000);
