import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * 插件侧的步骤边界投递（B14 next-step）。
 *
 * 插件跑在 DSH 运行时里，`agent.steer(message)` 就是「Submit steering for the
 * nearest step」：控制面只排队，插件在步骤边界取一次并交给这一轮。
 * 这里用假 ctx / 假 agent 把整条路径跑一遍，不依赖真实运行时。
 */
type Steered = { id: string; role: string; source: { kind: string }; text: string };

const loadPlugin = () =>
  import("../../../plugins/reinlab-swarm-plugin/index.js" as string) as Promise<{
    apply: (ctx: any, config: any) => void;
  }>;

function fakeAgent() {
  const steered: Steered[] = [];
  const agent: any = {
    id: "session-1",
    steered,
    steer: (message: any) => {
      steered.push({
        id: message.id,
        role: message.role,
        source: message.source,
        text: message.content.map((block: any) => block.text).join(""),
      });
    },
  };
  const handlers: Record<string, ((...args: any[]) => unknown)[]> = {};
  agent.ctx = {
    tools: {
      register: () => undefined,
      get: () => undefined,
      restrict: () => undefined,
    },
    on: (name: string, handler: (...args: any[]) => unknown) => {
      handlers[name] = [...(handlers[name] ?? []), handler];
    },
    effect: () => () => undefined,
  };
  return { agent, handlers };
}

describe("研究插件：步骤边界投递", () => {
  it("在工具边界取到待送消息，用 agent.steer 交给这一轮，并照实记一条", async () => {
    const plugin = await loadPlugin();
    const { agent, handlers } = fakeAgent();
    const inboxCalls: any[] = [];
    const reports: any[] = [];
    const fetchImpl = async (url: string, init: any) => {
      const body = JSON.parse(init.body);
      if (url.endsWith("/kernel/inbox")) {
        inboxCalls.push(body);
        return {
          ok: true,
          json: async () => ({
            messages: [{ id: "m-1", text: "用户批准加人：用 research_spawn 建一名 critic（add_card: card-9）" }],
          }),
        };
      }
      if (url.endsWith("/kernel/tool")) {
        reports.push(body);
        return { ok: true, json: async () => ({ result: { ok: true } }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    let created: ((payload: any) => unknown) | undefined;
    const ctx = {
      tools: { register: () => undefined, restrict: () => undefined, get: () => undefined },
      agents: { list: () => [] as any[], get: () => agent },
      agentTeams: {
        tryMembership: () => ({ role: "lead", name: "lead" }),
        membership: () => ({ role: "lead", name: "lead" }),
        getTask: () => null,
        updateTask: async () => undefined,
        spawnTeammate: async () => ({ id: "x" }),
        createTask: async () => ({ id: "task-1", revision: 1 }),
      },
      systemPrompt: { append: () => undefined },
      on: (name: string, handler: (payload: any) => unknown) => {
        if (name === "agent/created") created = handler;
        return () => undefined;
      },
      effect: (fn: () => unknown) => fn(),
    };

    plugin.apply(ctx, {
      controlUrl: "http://control:3001",
      token: "run-token",
      workspace: "/tmp/reinlab-workspace",
      fetch: fetchImpl,
    });
    // 插件按 agent/created 装载工具与边界钩子。
    expect(created).toBeTypeOf("function");
    await created!({ agent });

    const pre = handlers["tools/pre-execute"];
    expect(pre?.length).toBeGreaterThan(0);
    // 走一次工具边界（装载时注册的那一个）：应当去取待送消息并 steer。
    await pre![0]({ tool: { name: "research_plan" } }, async () => undefined);
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(inboxCalls).toHaveLength(1);
    expect(inboxCalls[0]).toEqual({ member: "lead" });
    expect(agent.steered).toHaveLength(1);
    expect(agent.steered[0].role).toBe("user");
    expect(agent.steered[0].source).toEqual({ kind: "user-rpc" });
    expect(agent.steered[0].text).toContain("card-9");
    // 回执侧也留了一条：说明这条消息被交给了这一步。
    expect(
      reports.some((body) => String(body?.args?.text ?? "").includes("交给这一轮的下一步")),
    ).toBe(true);
  });
});

describe("研究插件：同一条消息只投一次（B15）", () => {
  it("连续经过多个工具边界，只被 steer 一次", async () => {
    const plugin = await loadPlugin();
    const { agent, handlers } = fakeAgent();
    let inboxHits = 0;
    const fetchImpl = async (url: string, _init: any) => {
      if (url.endsWith("/kernel/inbox")) {
        inboxHits += 1;
        // 控制面「取即领走」：第一次给这条，之后给空（这正是修复后的行为）。
        return {
          ok: true,
          json: async () =>
            inboxHits === 1
              ? { messages: [{ id: "m-dup", text: "用户批准加人：建一名 critic（add_card: card-1）" }] }
              : { messages: [] },
        };
      }
      return { ok: true, json: async () => ({ result: { ok: true } }) };
    };
    let created: ((payload: any) => unknown) | undefined;
    plugin.apply(
      {
        tools: { register: () => undefined, restrict: () => undefined, get: () => undefined },
        agents: { list: () => [] as any[], get: () => agent },
        agentTeams: {
          tryMembership: () => ({ role: "lead", name: "lead" }),
          membership: () => ({ role: "lead", name: "lead" }),
          getTask: () => null,
          updateTask: async () => undefined,
          spawnTeammate: async () => ({ id: "x" }),
          createTask: async () => ({ id: "task-1", revision: 1 }),
        },
        systemPrompt: { append: () => undefined },
        on: (name: string, handler: (payload: any) => unknown) => {
          if (name === "agent/created") created = handler;
          return () => undefined;
        },
        effect: (fn: () => unknown) => fn(),
      },
      { controlUrl: "http://control:3001", token: "run-token", workspace: "/tmp/ws", fetch: fetchImpl },
    );
    await created!({ agent });
    const pre = handlers["tools/pre-execute"]![0];

    // 连续五次工具边界（节流窗口内，等一会儿再走一次，确保每次都真的去取）。
    for (let i = 0; i < 5; i += 1) {
      await pre({ tool: { name: "research_plan" } }, async () => undefined);
      await new Promise((resolve) => setTimeout(resolve, 1600));
    }
    // 即使控制面重复给同一条，插件侧也按 id 去重：只 steer 一次。
    expect(agent.steered).toHaveLength(1);
    expect(agent.steered[0].text).toContain("card-1");
  }, 30_000);
});

describe("研究插件：工具面（17 返工）", () => {
  it("队员拿到 bash / read / grep 这些通用工具，只有 present 仍归负责人", async () => {
    const plugin = await loadPlugin();
    const denied: string[][] = [];
    const agent: any = { id: "session-2" };
    agent.ctx = {
      tools: {
        register: () => undefined,
        get: (name: string) => ({ name }),
        restrict: (options: { deny?: string[] }) => {
          if (options?.deny) denied.push(options.deny);
        },
      },
      on: () => () => undefined,
      effect: () => () => undefined,
    };
    let created: ((payload: any) => unknown) | undefined;
    plugin.apply(
      {
        tools: { register: () => undefined, restrict: () => undefined, get: () => undefined },
        agents: { list: () => [] as any[], get: () => agent },
        agentTeams: {
          tryMembership: () => ({ role: "researcher", name: "r1-scout" }),
          membership: () => ({ role: "researcher", name: "r1-scout" }),
          getTask: () => null,
          updateTask: async () => undefined,
          spawnTeammate: async () => ({ id: "x" }),
          createTask: async () => ({ id: "task-1", revision: 1 }),
        },
        systemPrompt: { append: () => undefined },
        on: (name: string, handler: (payload: any) => unknown) => {
          if (name === "agent/created") created = handler;
          return () => undefined;
        },
        effect: (fn: () => unknown) => fn(),
      },
      {
        controlUrl: "http://control:3001",
        token: "run-token",
        workspace: "/tmp/reinlab-ws-rework",
        fetch: async () => ({ ok: true, json: async () => ({ result: { ok: true } }) }),
      },
    );
    await created!({ agent });
    const flat = denied.flat();
    // 通用工具不再被收窄：bash / read / grep 都不能出现在 deny 里。
    expect(flat).not.toContain("bash");
    expect(flat).not.toContain("read");
    expect(flat).not.toContain("grep");
    // 交付出口仍只给负责人。
    expect(flat).toContain("present");
  });
});

describe("研究插件：成稿工具（B1）", () => {
  it("负责人能注册到 research_narrative，队员拿不到", async () => {
    const plugin = await loadPlugin();
    const leadTools: string[] = [];
    const teammateTools: string[] = [];
    let created: ((payload: any) => unknown) | undefined;
    const ctx = (bucket: string[]) => ({
      tools: {
        register: (definition: { name: string }) => {
          bucket.push(definition.name);
        },
        get: () => undefined,
        restrict: () => undefined,
      },
      on: () => () => undefined,
      effect: (fn: () => unknown) => fn(),
    });
    const leadAgent: any = { id: "session-lead", ctx: ctx(leadTools) };
    const teammateAgent: any = { id: "session-mate", ctx: ctx(teammateTools) };
    plugin.apply(
      {
        tools: { register: () => undefined, restrict: () => undefined, get: () => undefined },
        agents: { list: () => [leadAgent, teammateAgent] as any[], get: (id: string) => (id === "session-lead" ? leadAgent : teammateAgent) },
        agentTeams: {
          tryMembership: (agent: any) =>
            agent.id === "session-lead"
              ? { role: "lead", name: "lead" }
              : { role: "researcher", name: "r1-scout" },
          membership: (agent: any) =>
            agent.id === "session-lead"
              ? { role: "lead", name: "lead" }
              : { role: "researcher", name: "r1-scout" },
          getTask: () => null,
          updateTask: async () => undefined,
          spawnTeammate: async () => ({ id: "x" }),
          createTask: async () => ({ id: "task-1", revision: 1 }),
        },
        systemPrompt: { append: () => undefined },
        on: (name: string, handler: (payload: any) => unknown) => {
          if (name === "agent/created") created = handler;
          return () => undefined;
        },
        effect: (fn: () => unknown) => fn(),
      },
      {
        controlUrl: "http://control:3001",
        token: "run-token",
        workspace: "/tmp/reinlab-ws-narrative",
        fetch: async () => ({ ok: true, json: async () => ({ result: { ok: true } }) }),
      },
    );
    await created!({ agent: leadAgent });
    await created!({ agent: teammateAgent });
    expect(leadTools).toContain("research_narrative");
    expect(teammateTools).not.toContain("research_narrative");
  });
});


describe("研究插件：v2 研究语义透传与工具清单", () => {
  it("research_task / research_submit 透传 target_id、dimension_ids、scope、valid_window，工具清单不变", async () => {
    const plugin = await loadPlugin();
    const tools = new Map<string, any>();
    const calls: { url: string; body: any }[] = [];
    const createdTasks: any[] = [];
    let created: ((payload: any) => unknown) | undefined;
    const agent: any = {
      id: "agent-v2-tools",
      ctx: {
        tools: {
          register: (definition: any) => {
            tools.set(definition.name, definition);
          },
          get: (name: string) => tools.get(name),
          restrict: () => undefined,
        },
        on: () => () => undefined,
        effect: (fn: () => unknown) => fn(),
      },
    };
    const ctx = {
      tools: { register: () => undefined, restrict: () => undefined, get: () => undefined },
      agents: { list: () => [] as any[], get: () => agent },
      agentTeams: {
        tryMembership: () => ({ role: "lead", name: "lead" }),
        membership: () => ({ role: "lead", name: "lead" }),
        getTask: () => null,
        updateTask: async () => undefined,
        spawnTeammate: async () => ({ id: "x" }),
        createTask: async (_agent: any, input: any) => {
          createdTasks.push(input);
          return { id: "task-7", revision: 1, ...input };
        },
      },
      systemPrompt: { append: () => undefined },
      on: (name: string, handler: (payload: any) => unknown) => {
        if (name === "agent/created") created = handler;
        return () => undefined;
      },
      effect: (fn: () => unknown) => fn(),
    };
    const fetchImpl = async (url: string, init: any) => {
      const body = JSON.parse(init.body);
      calls.push({ url, body });
      if (url.endsWith("/kernel/tool")) {
        return { ok: true, json: async () => ({ result: { ok: true } }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    plugin.apply(ctx, {
      controlUrl: "http://control:3001",
      token: "run-token",
      workspace: "/tmp/reinlab-ws-v2-tools",
      fetch: fetchImpl,
    });
    await created!({ agent });

    // 工具清单静态不变：固定注册全套研究 + 只读感知工具，运行中绝不动态增删。
    expect([...tools.keys()].sort()).toEqual([
      "research_coverage",
      "research_deliver",
      "research_files",
      "research_narrative",
      "research_plan",
      "research_probe_asset",
      "research_query",
      "research_register_approach",
      "research_review_claim",
      "research_review_delivery",
      "research_spawn",
      "research_status",
      "research_submit",
      "research_task",
      "sense_doc_grep",
      "sense_doc_section",
      "sense_geo_places",
      "sense_geo_route",
      "sense_paper_search",
      "sense_read_link",
      "sense_social_search",
      "sense_weather",
      "web_fetch",
      "web_fetch_batch",
      "web_search",
    ]);
    const taskTool = tools.get("research_task");
    expect(taskTool.parameters.properties.target_id).toBeTruthy();
    expect(taskTool.parameters.properties.dimension_ids).toBeTruthy();
    const submitTool = tools.get("research_submit");
    // 常规提交 schema 隐藏内部 target_id / dimension_ids，但 execute 仍保留兼容透传。
    expect(submitTool.parameters.properties.target_id).toBeUndefined();
    expect(submitTool.parameters.properties.dimension_ids).toBeUndefined();
    expect(submitTool.parameters.properties.claim.properties.scope).toBeTruthy();
    expect(submitTool.parameters.properties.claim.properties.valid_window).toBeTruthy();

    const task = await taskTool.execute(
      {
        subject: "核查讲义 A 原件",
        description: "找到可读 PDF 并记录来源",
        kind: "research",
        route_id: "r1",
        target_id: "M17",
        dimension_ids: ["original", "pdf"],
      },
      {},
    );
    expect(task.id).toBe("task-7");
    expect(createdTasks).toHaveLength(1);
    const metaCall = calls.find(
      (call) =>
        call.url.endsWith("/kernel/tool") &&
        call.body.tool === "meta" &&
        call.body.args?.refId === "task-7",
    );
    expect(metaCall?.body).toMatchObject({
      server: "swarm",
      tool: "meta",
      args: {
        kind: "task",
        refId: "task-7",
        targetId: "M17",
        dimensionIds: ["original", "pdf"],
        data: {
          kind: "research",
          routeId: "r1",
          targetId: "M17",
          dimensionIds: ["original", "pdf"],
        },
      },
    });

    await submitTool.execute(
      {
        kind: "claim",
        submission_id: "sub-v2-1",
        task_id: "task-9",
        route_id: "r1",
        target_id: "M29",
        dimension_ids: ["original"],
        claim: {
          text: "讲义 B 有直接 PDF 原件",
          basis: "checked_fact",
          scope: "仅 2026 春季学期",
          valid_window: {
            from: "2026-01-01",
            to: "2026-06-30",
            as_of: "2026-03-01",
            open: false,
            reason: "学期内有效",
          },
        },
      },
      {},
    );
    const submitCall = calls.find(
      (call) =>
        call.url.endsWith("/kernel/tool") &&
        call.body.tool === "submit" &&
        call.body.args?.submissionId === "sub-v2-1",
    );
    expect(submitCall?.body).toMatchObject({
      server: "swarm",
      tool: "submit",
      args: {
        kind: "claim",
        submissionId: "sub-v2-1",
        member: "lead",
        taskId: "task-9",
        routeId: "r1",
        targetId: "M29",
        dimensionIds: ["original"],
        claim: {
          text: "讲义 B 有直接 PDF 原件",
          basis: "checked_fact",
          scope: "仅 2026 春季学期",
          validWindow: {
            from: "2026-01-01",
            to: "2026-06-30",
            asOf: "2026-03-01",
            open: false,
            reason: "学期内有效",
          },
        },
      },
    });
  });
});


describe("研究插件：v2 交付与感知接线", () => {
  it("Lead 专有工具、false 透传、任务绑定、结构化错误与草稿分 run 留版", async () => {
    const plugin = await loadPlugin();
    const collected = new Map<string, any>();
    const agent: any = {
      id: "session-lead",
      ctx: {
        tools: {
          register: (definition: any) => collected.set(definition.name, definition),
          restrict: () => undefined,
          get: (name: string) => collected.get(name),
        },
        on: () => () => undefined,
        effect: (fn: () => unknown) => fn(),
      },
    };
    let created: ((payload: any) => unknown) | undefined;
    const calls: Array<{ server: string; tool: string; args: any }> = [];
    let failDeliver = true;
    const fetchImpl = async (url: string, init: any) => {
      if (url.endsWith("/kernel/inbox")) return { ok: true, json: async () => ({ messages: [] }) };
      if (url.endsWith("/kernel/tool")) {
        const body = JSON.parse(init.body);
        calls.push(body);
        if (body.tool === "deliver" && failDeliver)
          return {
            ok: false,
            status: 422,
            json: async () => ({
              code: "BINDING_INVALID",
              message: "bindings[0].pointer：JSON Pointer 转义非法。",
              path: "bindings[0].pointer",
              errors: [{ path: "bindings[0].pointer", message: "转义非法" }],
              gaps: [{ dimensionId: "original", state: "open" }],
              canAnswer: false,
            }),
          };
        if (body.server === "swarm" && body.tool === "probe")
          return {
            ok: false,
            status: 502,
            json: async () => ({ code: "CAPABILITY_UNAVAILABLE", message: "fallback" }),
          };
        return { ok: true, json: async () => ({ result: { ok: true, echoed: body.args } }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const workspace = mkdtempSync(join(tmpdir(), "reinlab-plugin-v2-"));
    const buildCtx = () => ({
      tools: { register: () => undefined, restrict: () => undefined, get: () => undefined },
      agents: { list: () => [] as any[], get: () => agent },
      agentTeams: {
        tryMembership: () => ({ role: "lead", name: "lead" }),
        membership: () => ({ role: "lead", name: "lead" }),
        getTask: () => null,
        updateTask: async () => undefined,
        spawnTeammate: async () => ({ id: "x" }),
        createTask: async () => ({ id: "task-1", revision: 1 }),
      },
      systemPrompt: { append: () => undefined },
      on: (name: string, handler: (payload: any) => unknown) => {
        if (name === "agent/created") created = handler;
        return () => undefined;
      },
      effect: (fn: () => unknown) => fn(),
    });
    plugin.apply(buildCtx(), {
      controlUrl: "http://control:3001",
      token: "run-token",
      workspace,
      runId: "run-A",
      sessionId: "sess-run-a",
      fetch: fetchImpl,
    });
    await created!({ agent });

    // Lead 专有工具带已绑定 member/sessionId。
    await collected.get("research_coverage").execute({}, {});
    const coverageCall = calls.find((call) => call.tool === "coverage");
    expect(coverageCall?.args).toMatchObject({ member: "lead", sessionId: "sess-run-a" });
    const narrative = collected.get("research_narrative");
    expect(String(narrative.description)).toContain("[原文](");
    await narrative.execute(
      {
        markdown: "足够长的成稿内容，说明引用公开原文时必须在句内写链接并把 ID 放附录，本次仅用于测试工具透传。",
        finish: false,
        exhausted: [
          {
            target_id: null,
            dimension_id: "original",
            scope: "公开检索",
            from: "2026-01-01T00:00:00.000Z",
            to: "2026-02-01T00:00:00.000Z",
          },
        ],
      },
      {},
    );
    const narrativeCall = calls.find((call) => call.tool === "narrative");
    expect(narrativeCall?.args).toMatchObject({
      member: "lead",
      finish: false,
      exhausted: [
        {
          targetId: null,
          dimensionId: "original",
          scope: "公开检索",
          from: "2026-01-01T00:00:00.000Z",
          to: "2026-02-01T00:00:00.000Z",
        },
      ],
    });

    // 探针参数：false 保留、任务绑定、新字段透传；swarm.probe 不可用时 fallback 同 payload。
    const probeTool = collected.get("research_probe_asset");
    expect(probeTool.parameters.properties.kind.enum).toContain("readable_webpage");
    expect(probeTool.parameters.properties.rule_version).toBeUndefined();
    await probeTool.execute(
      {
        kind: "captioned_video",
        url: "https://www.youtube.com/watch?v=abc12345678",
        task_id: "task-9",
        allow_network: false,
        require_captions: false,
        min_chars: 500,
        max_bytes: 1024,
        max_aspect_ratio: 1.5,
        max_count: 2,
        tag: "视频",
      },
      {},
    );
    const probeCall = calls.find((call) => call.tool === "probe");
    expect(probeCall?.args).toMatchObject({
      member: "lead",
      taskId: "task-9",
      allowNetwork: false,
      requireCaptions: false,
      minChars: 500,
      maxBytes: 1024,
      maxAspectRatio: 1.5,
      maxCount: 2,
      tag: "视频",
    });
    const fallbackCall = calls.find(
      (call) => call.server === "sensing" && call.tool === "probe_asset",
    );
    expect(fallbackCall?.args).toMatchObject({
      member: "lead",
      taskId: "task-9",
      requireCaptions: false,
      allowNetwork: false,
    });

    // 交付工具：结构化错误路径/缺口原样返回，成功后透传 data/bindings。
    const deliverTool = collected.get("research_deliver");
    const failed = await deliverTool.execute(
      {
        data: { summary: "x" },
        bindings: [
          {
            pointer: "/summary",
            from: "claim.text",
            target_id: "M17",
            claim_id: "c-1",
            claim_version: 2,
          },
        ],
      },
      {},
    );
    expect(failed).toMatchObject({
      code: "BINDING_INVALID",
      path: "bindings[0].pointer",
      errors: [{ path: "bindings[0].pointer", message: "转义非法" }],
      gaps: [{ dimensionId: "original", state: "open" }],
      canAnswer: false,
    });
    failDeliver = false;
    const delivered = await deliverTool.execute(
      {
        data: { summary: "x" },
        bindings: [
          {
            pointer: "/summary",
            from: "claim.text",
            target_id: "M17",
            claim_id: "c-1",
            claim_version: 2,
          },
        ],
      },
      {},
    );
    expect(delivered.ok).toBe(true);
    const deliverCall = calls.filter((call) => call.tool === "deliver").at(-1);
    expect(deliverCall?.args).toMatchObject({
      member: "lead",
      data: { summary: "x" },
      bindings: [
        {
          pointer: "/summary",
          from: "claim.text",
          targetId: "M17",
          claimId: "c-1",
          claimVersion: 2,
        },
      ],
    });

    // 草稿分 run 留版：同一工作区不同 runId 不互相覆盖，同 run 内保留旧版本。
    const installTeammate = async (runId: string) => {
      const bucket = new Map<string, any>();
      const mate: any = {
        id: `session-mate-${runId}`,
        ctx: {
          tools: {
            register: (definition: any) => bucket.set(definition.name, definition),
            restrict: () => undefined,
            get: (name: string) => bucket.get(name),
          },
          on: () => () => undefined,
          effect: (fn: () => unknown) => fn(),
        },
      };
      let createdMate: ((payload: any) => unknown) | undefined;
      plugin.apply(
        {
          ...buildCtx(),
          agents: { list: () => [] as any[], get: () => mate },
          agentTeams: {
            tryMembership: () => ({ role: "researcher", name: "r1-scout" }),
            membership: () => ({ role: "researcher", name: "r1-scout" }),
            getTask: () => null,
            updateTask: async () => undefined,
            spawnTeammate: async () => ({ id: "x" }),
            createTask: async () => ({ id: "task-1", revision: 1 }),
          },
          on: (name: string, handler: (payload: any) => unknown) => {
            if (name === "agent/created") createdMate = handler;
            return () => undefined;
          },
        },
        {
          controlUrl: "http://control:3001",
          token: "run-token",
          workspace,
          runId,
          fetch: fetchImpl,
        },
      );
      await createdMate!({ agent: mate });
      return bucket.get("research_files");
    };
    const filesA = await installTeammate("run-A");
    const first = await filesA.execute({ op: "write", path: "draft.md", text: "v1 内容" }, {});
    expect(first).toMatchObject({ path: "draft.md", version: 1, relativeKey: "r1-scout/draft.md" });
    expect(first.sha256).toMatch(/^[0-9a-f]{64}$/);
    const second = await filesA.execute({ op: "write", path: "draft.md", text: "v2 内容" }, {});
    expect(second.version).toBe(2);
    expect(second.bytes).toBeGreaterThan(0);
    const rootA = join(workspace, "team", "run-A", "r1-scout");
    expect(readFileSync(join(rootA, "draft.md"), "utf8")).toBe("v2 内容");
    expect(existsSync(join(rootA, ".versions", "draft.md", "v1.txt"))).toBe(true);
    expect(readFileSync(join(rootA, ".versions", "draft.md", "v1.txt"), "utf8")).toBe("v1 内容");
    expect(existsSync(join(rootA, ".versions", "draft.md", "v2.txt"))).toBe(true);

    const filesB = await installTeammate("run-B");
    const writtenB = await filesB.execute({ op: "write", path: "draft.md", text: "另一个 run" }, {});
    expect(writtenB, JSON.stringify(writtenB)).toMatchObject({ path: "draft.md", version: 1 });
    const rootB = join(workspace, "team", "run-B", "r1-scout");
    expect(readFileSync(join(rootB, "draft.md"), "utf8")).toBe("另一个 run");
    expect(readFileSync(join(rootA, "draft.md"), "utf8")).toBe("v2 内容");
  }, 60_000);
});
