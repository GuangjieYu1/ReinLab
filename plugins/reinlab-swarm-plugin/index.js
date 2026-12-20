// ReinLab「群研」的研究工具与隔离（design/prd/12-swarm.md §5、13-swarm-contract.md §2）。
//
// 这个插件跑在 DSH 内核里，和官方团队插件（@deepseek-ai/dsh-experimental-tool-agent-team）
// 同一层。它做两件事：
//   1) 负责人交计划、查状态：转给控制面，计划要等用户确认才开跑；
//   2) 给所有成员装上研究工具（research_*），并保证「写黑板只有一个入口」。
//
// 2026-11-05 用户定：**队员的工具完全开放**，和 DSH 单人默认的一样（bash、read、grep、write、
// 下载与登记论文都给）。上一版把 bash/read 收掉的后果是：读资料的人打不开 web_fetch 的全文
// spill 文件，只能和反驳读同一份截断文本，核实因此放过了一条错结论。
//
// 工具定义是手写的 JSON Schema 规格（不依赖 @deepseek-ai/dsh-tools），
// 这样宿主模式和容器里都能直接从插件文件跑起来。
import { mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

export const name = "reinlab-swarm";
// 这一档只在群研运行里挂：四个服务在 sdk profile 里都有。
export const inject = ["tools", "agents", "agentTeams", "systemPrompt"];

/**
 * 仍然只让负责人用的工具：这些是「结论的出口」和「进程管理」，
 * 队员用了会绕过黑板或打断别人的工作。其余一律开放。
 */
const LEAD_ONLY_TOOLS = ["present"];

const MAX_FILE_BYTES = 256 * 1024;

function required(config, key) {
  const value = config && config[key];
  if (typeof value !== "string" || value.trim() === "")
    throw new Error(`reinlab-swarm-plugin: missing config ${key}`);
  return value;
}

async function readToken(config) {
  if (typeof config.token === "string" && config.token.trim() !== "")
    return config.token.trim();
  const text = await readFile(required(config, "tokenFile"), "utf8");
  const token = text.trim();
  if (!token) throw new Error("reinlab-swarm-plugin: empty run token");
  return token;
}

/** 控制面客户端：和精读插件同一个入口，令牌只在运行目录的只读文件里。 */
export function createClient(config, fetchImpl = fetch) {
  const controlUrl = required(config, "controlUrl").replace(/\/+$/, "");
  /**
   * 通用控制面调用（不经过工具入口）：取待送的用户消息时用。
   * 令牌和工具调用一样，只在运行目录的只读文件里。
   */
  async function post(path, body) {
    const token = await readToken(config);
    const response = await fetchImpl(`${controlUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": token },
      body: JSON.stringify(body ?? {}),
    });
    if (!response.ok) return { error: { code: `CONTROL_${response.status}` } };
    return { result: await response.json().catch(() => ({})) };
  }
  const call = async function call(server, tool, args) {
    const token = await readToken(config);
    const bound = {
      ...(typeof config.member === "string" && config.member ? { member: config.member } : {}),
      ...(typeof config.sessionId === "string" && config.sessionId
        ? { sessionId: config.sessionId }
        : {}),
      ...(args && typeof args === "object" ? args : {}),
    };
    const response = await fetchImpl(`${controlUrl}/kernel/tool`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": token },
      body: JSON.stringify({ server, tool, args: bound }),
      signal: AbortSignal.timeout(Number(config.toolTimeoutMs ?? 60_000)),
    }).catch((error) => ({
      ok: false,
      status: 0,
      json: async () => ({
        code:
          error?.name === "TimeoutError" ? "KERNEL_TOOL_TIMEOUT" : "KERNEL_TOOL_UNREACHABLE",
        message: "这次工具调用没有拿到控制面的响应。",
      }),
    }));
    const body = await response.json().catch(() => ({}));
    if (!response.ok)
      return {
        error: {
          code: String(body.code ?? `KERNEL_TOOL_HTTP_${response.status}`),
          message: String(body.message ?? `工具返回 ${response.status}`),
          ...(body.path !== undefined ? { path: body.path } : {}),
          ...(body.errors !== undefined ? { errors: body.errors } : {}),
          ...(body.reasonCode !== undefined ? { reasonCode: body.reasonCode } : {}),
          ...(body.observed !== undefined ? { observed: body.observed } : {}),
          ...(body.candidates !== undefined ? { candidates: body.candidates } : {}),
          ...(body.fieldErrors !== undefined ? { fieldErrors: body.fieldErrors } : {}),
          ...(body.gaps !== undefined ? { gaps: body.gaps } : {}),
          ...(body.gapMatrix !== undefined ? { gapMatrix: body.gapMatrix } : {}),
          ...(body.canAnswer !== undefined ? { canAnswer: body.canAnswer } : {}),
        },
      };
    return { result: body.result };
  };
  // 取待送消息走同一个客户端（同一个令牌、同一个控制面地址）。
  call.post = post;
  return call;
}

// ── 手写工具规格（参数对象 → JSON Schema）──────────────
function fieldSchema(spec) {
  const schema = {};
  if (spec.type) schema.type = spec.type;
  if (spec.description) schema.description = spec.description;
  if (Array.isArray(spec.enum)) schema.enum = spec.enum;
  if (spec.items) schema.items = fieldSchema(spec.items);
  if (spec.type === "array" && !schema.items) schema.items = {};
  if (spec.type === "object" && spec.properties) {
    const nested = { type: "object", properties: {}, additionalProperties: false };
    const requiredNested = [];
    for (const [key, child] of Object.entries(spec.properties)) {
      nested.properties[key] = fieldSchema(child);
      if (child.required) requiredNested.push(key);
    }
    if (requiredNested.length) nested.required = requiredNested;
    schema.properties = nested.properties;
    if (nested.required) schema.required = nested.required;
    schema.additionalProperties = false;
  }
  return schema;
}

function defineTool(options) {
  const properties = {};
  const requiredKeys = [];
  for (const [key, spec] of Object.entries(options.parameters ?? {})) {
    properties[key] = fieldSchema(spec);
    if (spec && spec.required) requiredKeys.push(key);
  }
  const parameters = {
    type: "object",
    properties,
    additionalProperties: false,
    ...(requiredKeys.length ? { required: requiredKeys } : {}),
  };
  return {
    name: options.name,
    description: options.description,
    parameters,
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }],
    },
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    execute: options.execute,
  };
}

// ── 子目录边界 ────────────────────────────────────
/**
 * 把 `rel` 限死在自己的目录里：相对路径按目录解析，`..`、绝对路径、以及
 * 指向外面的符号链接一律拒绝。写完/读之前都按真实路径再核一次。
 */
export async function resolveInside(root, rel) {
  const base = await realpath(root).catch(() => resolve(root));
  if (typeof rel !== "string" || rel.trim() === "") throw new Error("PATH_REQUIRED");
  if (rel.startsWith("/") || rel.includes("\0")) throw new Error("PATH_OUTSIDE_SCOPE");
  const target = resolve(base, rel);
  if (target !== base && !target.startsWith(base + sep)) throw new Error("PATH_OUTSIDE_SCOPE");
  if (target === base) return { base, target };
  // 已经存在的路径按真实路径核；新文件/新子目录就往上找到最近一个已存在的祖先，
  // 核完边界再由调用方建目录——队员第一次写 team/<名字>/notes.md 时目录还没建过，
  // 这里不能因此报 PATH_NOT_FOUND（真实验收里三名研究员都被卡在这一步）。
  const existing = await realpath(target).catch(() => null);
  if (existing) {
    if (existing !== base && !existing.startsWith(base + sep)) throw new Error("PATH_OUTSIDE_SCOPE");
    return { base, target: existing };
  }
  let probe = dirname(target);
  for (;;) {
    const real = await realpath(probe).catch(() => null);
    if (real) {
      if (real !== base && !real.startsWith(base + sep)) throw new Error("PATH_OUTSIDE_SCOPE");
      break;
    }
    if (probe === base || probe === dirname(probe)) break;
    probe = dirname(probe);
  }
  return { base, target };
}

/** 队员名 → 角色（控制面也有一份同样的判断，这里只为决定读的边界）。 */
function memberRoleOf(name, role) {
  if (role === "critic" || role === "verifier") return role;
  if (/critic|refut|review|反驳/i.test(name)) return "critic";
  if (/verif|check|核实/i.test(name)) return "verifier";
  return "researcher";
}

const clamp = (value, max = 400) =>
  typeof value === "string" ? (value.length > max ? value.slice(0, max) + "…" : value) : value;

/**
 * 插件入口。两类作用域分别装：
 *   - 负责人：交计划、查状态；
 *   - 队员：受限目录读写 + 把通用工具收窄。
 */
export function apply(ctx, config) {
  const call = createClient(config, (config && config.fetch) || fetch);
  let windDownMode = false;
  const activeScopes = new Set();
  const restrictScopeForWindDown = (scope) => {
    try {
      const deny = ["bash", "shell", "exec"].filter((name) => {
        try {
          return scope.tools.get(name) !== undefined;
        } catch {
          return false;
        }
      });
      if (deny.length) scope.tools.restrict({ deny });
    } catch {
      // 忽略单个作用域收窄失败；pre-execute 兜底也会拦下 bash。
    }
  };
  const enterWindDown = () => {
    if (windDownMode) return;
    windDownMode = true;
    for (const scope of activeScopes) restrictScopeForWindDown(scope);
  };
  // 每个 agent 的运行时绑定：工具调用默认带上已核验的 member 与协议会话 id。
  const bindCallFor = (agent, memberName) => {
    const bound = async (server, tool, args) => {
      const runtime = {};
      if (memberName) runtime.member = memberName;
      if (typeof config.sessionId === "string" && config.sessionId)
        runtime.sessionId = config.sessionId;
      else if (typeof agent?.id === "string" && agent.id) runtime.sessionId = agent.id;
      const outcome = await call(server, tool, { ...runtime, ...(args ?? {}) });
      const errCode = outcome?.error?.code;
      if (errCode === "SOFT_WATERMARK_BLOCKED" || errCode === "LIMIT_REACHED") {
        enterWindDown();
      }
      return outcome;
    };
    bound.post = call.post;
    return bound;
  };
  const workspace = required(config, "workspace");
  const pluginRunId =
    typeof config.runId === "string" && /^[A-Za-z0-9._:-]{1,120}$/.test(config.runId.trim())
      ? config.runId.trim()
      : "";
  const teamRoot = pluginRunId ? join(workspace, "team", pluginRunId) : join(workspace, "team");
  const installed = new Map();

  const report = async (member, item) => {
    await call("swarm", "log", { ...item, member }).catch(() => undefined);
  };

  const installLead = (agent, scoped) => {
    const memberName = "lead";
    const callForMember = bindCallFor(agent, memberName);
    const reportForMember = async (member, item) => {
      await callForMember("swarm", "log", { ...item, member }).catch(() => undefined);
    };
    const register = (definition) => scoped.tools.register(definition);
    register(
      defineTool({
        name: "research_plan",
        description:
          "把这次群研的计划交给用户确认：研究问题、边界、质量判据、几条不同路线、编制、轮数/时长。交上来之后会停下来等用户确认，不要当成已经开跑。",
        parameters: {
          question: { type: "string", required: true, description: "一句话说清要研究的问题。" },
          scope: { type: "string", description: "边界：包含什么、不包含什么。" },
          target_id: { type: "string", description: "这份计划针对的目标 id（可选）。" },
          quality_criteria: {
            type: "array",
            items: { type: "string" },
            description: "怎么判断答得好，3 条以内。",
          },
          routes: {
            type: "array",
            required: true,
            description: "不同路线：同义改写不算新路线。3 条左右。",
            items: {
              type: "object",
              properties: {
                id: { type: "string", required: true, description: "短 id，如 r1。" },
                title: { type: "string", required: true },
                idea: { type: "string", required: true, description: "这条路线打算怎么做。" },
                differs_by: { type: "string", required: true, description: "和别的路线差在哪。" },
              },
            },
          },
          roster: {
            type: "array",
            description: "编制；不写就用默认的负责人 1、研究员 3、反驳 1、核实 1。",
            items: {
              type: "object",
              properties: {
                role: {
                  type: "string",
                  required: true,
                  enum: ["lead", "researcher", "critic", "verifier"],
                },
                count: { type: "integer", required: true },
                model: { type: "string" },
                route_ids: { type: "array", items: { type: "string" } },
              },
            },
          },
          rounds: { type: "integer", description: "轮数，最少 4。" },
          minutes: { type: "integer", description: "时长（分钟），最少 30。" },
        },
        timeoutMs: 30_000,
        async execute(args) {
          const outcome = await callForMember("swarm", "plan", {
            member: "lead",
            question: args.question,
            scope: args.scope ?? "",
            ...(args.target_id ? { targetId: args.target_id } : {}),
            qualityCriteria: args.quality_criteria ?? [],
            routes: (args.routes ?? []).map((route) => ({
              id: route.id,
              title: route.title,
              idea: route.idea,
              differsBy: route.differs_by ?? "",
            })),
            roster: (args.roster ?? []).map((entry) => ({
              role: entry.role,
              count: entry.count,
              model: entry.model ?? "",
              ...(entry.route_ids ? { routeIds: entry.route_ids } : {}),
            })),
            limits: {
              ...(args.rounds ? { rounds: args.rounds } : {}),
              ...(args.minutes ? { minutes: args.minutes } : {}),
            },
          });
          if (outcome.error) return outcome.error;
          return {
            submitted: true,
            version: outcome.result?.version ?? null,
            message: "计划已经交给用户确认；确认之后才会开跑。",
          };
        },
      }),
    );
    register(
      defineTool({
        name: "research_spawn",
        description:
          "建一名队员并登记他的研究身份：角色（researcher / critic / verifier）、跟哪条路线、显示名。研究员一律全新上下文（fresh）。建人只走这个工具，不要再直接调 spawn_teammate，否则路线和角色对不上。",
        parameters: {
          name: { type: "string", required: true, description: "唯一的小写名字，如 r1-scaling。" },
          role: {
            type: "string",
            required: true,
            enum: ["researcher", "critic", "verifier"],
          },
          route_id: { type: "string", description: "跟的路线 id（研究员必填；反驳/核实可留空）。" },
          target_id: { type: "string", description: "这名队员负责的目标 id（可选）。" },
          label: { type: "string", description: "页面上显示的名字，如「研究员 01」。可留空。" },
          description: { type: "string", required: true, description: "这名队员负责什么，一句话。" },
          prompt: { type: "string", required: true, description: "交给他的完整任务（合同）。" },
          add_card: {
            type: "string",
            description:
              "如果这次建人是按某张加人卡建的，把那张卡的 id 原样带上（用户批准加人时会给）。页面据它核对「这张卡建出了谁」。",
          },
        },
        timeoutMs: 120_000,
        async execute(args, exec) {
          const context = "fresh";
          const member = await ctx.agentTeams.spawnTeammate(agent, {
            name: args.name,
            description: args.description,
            prompt: [{ type: "text", text: args.prompt }],
            context,
            provider: "spawn",
            signal: exec.signal,
          });
          await callForMember("swarm", "meta", {
            member: "lead",
            kind: "member",
            refId: args.name,
            ...(args.target_id ? { targetId: args.target_id } : {}),
            data: {
              role: args.role,
              label: args.label ?? null,
              routeId: args.route_id ?? null,
              ...(args.target_id ? { targetId: args.target_id } : {}),
              ...(args.add_card ? { cardId: String(args.add_card) } : {}),
            },
          }).catch(() => undefined);
          return { member: { target: args.name, role: args.role, context } };
        },
      }),
    );
    register(
      defineTool({
        name: "research_task",
        description:
          "在任务板上建一个研究任务，并登记它挂在哪条路线、父任务是谁、是什么类型。有依赖就写 blocked_by。建任务走这个工具，不要再直接调 team_task_create，否则页面上的路线卡会是空的。",
        parameters: {
          subject: { type: "string", required: true, description: "任务标题。" },
          description: { type: "string", required: true, description: "任务详情与完成标准。" },
          kind: {
            type: "string",
            required: true,
            enum: ["root", "route", "research", "review", "verify", "synthesis", "other"],
          },
          route_id: { type: "string", description: "路线 id；根任务和汇总任务可以不填。" },
          target_id: { type: "string", description: "这条任务针对的目标 id（可选）。" },
          dimension_ids: {
            type: "array",
            items: { type: "string" },
            description: "这条任务覆盖的维度 id（可选）。",
          },
          parent_id: { type: "string", description: "父任务 id，如 task-1。" },
          blocked_by: { type: "array", items: { type: "string" }, description: "必须先完成的任务 id。" },
          write_scopes: { type: "array", items: { type: "string" }, description: "预计改动的目录。" },
        },
        timeoutMs: 60_000,
        async execute(args) {
          const task = await ctx.agentTeams.createTask(agent, {
            subject: args.subject,
            description: args.description,
            ...(args.blocked_by === undefined ? {} : { blockedBy: args.blocked_by }),
            ...(args.write_scopes === undefined ? {} : { writeScopes: args.write_scopes }),
          });
          await callForMember("swarm", "meta", {
            member: "lead",
            kind: "task",
            refId: task.id,
            ...(args.target_id ? { targetId: args.target_id } : {}),
            ...(Array.isArray(args.dimension_ids) ? { dimensionIds: args.dimension_ids } : {}),
            data: {
              kind: args.kind,
              routeId: args.route_id ?? null,
              parentId: args.parent_id ?? null,
              ...(args.target_id ? { targetId: args.target_id } : {}),
              ...(Array.isArray(args.dimension_ids) ? { dimensionIds: args.dimension_ids } : {}),
            },
          }).catch(() => undefined);
          return task;
        },
      }),
    );
    register(
      defineTool({
        name: "research_status",
        description: "看这次群研现在的状态、额度用量、名册和任务板，用来决定下一步做什么。",
        parameters: {},
        timeoutMs: 30_000,
        async execute() {
          const outcome = await callForMember("swarm", "status", { member: "lead" });
          if (outcome.error) return outcome.error;
          return outcome.result;
        },
      }),
    );
    // 覆盖视图（18 广度返工）：只给数据，查不查由负责人自己定。
    register(
      defineTool({
        name: "research_coverage",
        description:
          "看广度：按计划里的几条路线，列出「已经有证据的名字」和「结论里提到、但还没有任何证据指向的名字」。只是数据，不替你做决定。",
        parameters: {},
        timeoutMs: 30_000,
        async execute() {
          const outcome = await callForMember("swarm", "coverage", { member: "lead" });
          return outcome.error ?? outcome.result;
        },
      }),
    );
    // 成稿（17 返工）：结束前写一份贯穿全局的报告，进 report.narrative。
    register(
      defineTool({
        name: "research_narrative",
        description:
          "交成稿：一份给「没参与这次研究的人」读的报告（markdown），显示在汇总面的最上方。正文先给结论和现状，过程和核实记录放最后一节。引用公开原始材料时在相关句内写 [原文](真实公开原始 URL)，出处行和附录再列 claim/evidence ID；不要写本机路径或未观察链接；「已核实 / 候选 / 有争议」这类状态不要当正文形容词用。运行结束前交一次。",

        parameters: {
          markdown: {
            type: "string",
            required: true,
            description:
              "报告正文（markdown）。结构：① 结论（3–6 条，每条一句结论 + 一句依据）② 分主题现状（谁做的、做到什么数字）③ 能力边界与争议 ④ 能直接用的东西 ⑤ 附录：方法与核实记录（结论 id 全放这里）。",
          },
          finish: {
            type: "boolean",
            description: "true 表示请求立即进入 answered 收尾（须先通过契约矩阵复算）。",
          },
          exhausted: {
            type: "array",
            description: "声明已穷尽的 open 格（最近连续 ≥2 个完整零增益轮才受理）。",
            items: {
              type: "object",
              properties: {
                target_id: { type: "string", description: "目标 id；discovery 用 null。" },
                targetId: { type: "string" },
                dimension_id: { type: "string", required: true },
                dimensionId: { type: "string" },
                scope: { type: "string", required: true, description: "检索范围说明。" },
                from: { type: "string", required: true, description: "检索窗口起点 ISO。" },
                to: { type: "string", required: true, description: "检索窗口终点 ISO。" },
              },
            },
          },
        },
        timeoutMs: 60_000,
        async execute(args) {
          const outcome = await callForMember("swarm", "narrative", {
            member: "lead",
            markdown: args.markdown,
            ...(args.finish !== undefined ? { finish: args.finish } : {}),
            ...(Array.isArray(args.exhausted)
              ? {
                  exhausted: args.exhausted.map((entry) => ({
                    targetId:
                      entry?.targetId ?? entry?.target_id ?? null,
                    dimensionId: entry?.dimensionId ?? entry?.dimension_id,
                    scope: entry?.scope,
                    from: entry?.from,
                    to: entry?.to,
                  })),
                }
              : {}),
          });
          return outcome.error ?? outcome.result;
        },
      }),
    );
    register(
      defineTool({
        name: "research_deliver",
        description:
          "提交结构化契约交付草稿 {data, bindings?}：data 按契约 deliverySchema 一次性完整组装（禁止交 1 条测试桩探路）；bindings 可省略或只写重点，宿主会自动按 URL / targetId / probeId 补齐未覆盖字段的指针绑定，但仍严格校验所有 URL/坐标/凭证均来自真实抓取与探针。服务端预校验失败返回 BINDING_INVALID 路径并保留上次合法草稿。",
        parameters: {
          data: { description: "按 deliverySchema 组装的完整 JSON 交付对象。" },
          bindings: {
            type: "array",
            description: "可选。交付字段到凭证的绑定列表（省略或留空时由宿主自动按 URL/targetId/probeId 补齐）；pointer 相对 data（RFC6901），* 会展开为实际数组下标。",
            items: {
              type: "object",
              properties: {
                pointer: { type: "string", required: true },
                from: {
                  type: "string",
                  required: true,
                  enum: [
                    "claim.text",
                    "evidence.quote",
                    "record",
                    "sourceUrl",
                    "finalUrl",
                    "landingUrl",
                    "wgs84",
                    "assetId",
                    "evidenceId",
                    "probeId",
                    "poiId",
                    "measurement",
                  ],
                },
                field: { type: "string" },
                target_id: { type: "string" },
                targetId: { type: "string" },
                claim_id: { type: "string" },
                claimId: { type: "string" },
                claim_version: { type: "integer" },
                claimVersion: { type: "integer" },
                evidence_ids: { type: "array", items: { type: "string" } },
                evidenceIds: { type: "array", items: { type: "string" } },
                probe_ids: { type: "array", items: { type: "string" } },
                probeIds: { type: "array", items: { type: "string" } },
              },
            },
          },
        },
        timeoutMs: 60_000,
        async execute(args) {
          const bindings = (Array.isArray(args.bindings) ? args.bindings : []).map((entry) => {
            const targetId =
              entry?.targetId !== undefined
                ? entry.targetId
                : entry?.target_id !== undefined
                  ? entry.target_id
                  : null;
            const claimId =
              entry?.claimId !== undefined ? entry.claimId : entry?.claim_id;
            const claimVersion =
              entry?.claimVersion !== undefined ? entry.claimVersion : entry?.claim_version;
            const evidenceIds =
              entry?.evidenceIds !== undefined ? entry.evidenceIds : entry?.evidence_ids;
            const probeIds =
              entry?.probeIds !== undefined ? entry.probeIds : entry?.probe_ids;
            return {
              pointer: entry?.pointer,
              targetId,
              ...(claimId !== undefined ? { claimId } : {}),
              ...(claimVersion !== undefined ? { claimVersion } : {}),
              ...(evidenceIds !== undefined ? { evidenceIds } : {}),
              ...(probeIds !== undefined ? { probeIds } : {}),
              from: entry?.from,
              ...(entry?.field !== undefined ? { field: entry.field } : {}),
            };
          });
          const outcome = await callForMember("swarm", "deliver", {
            member: "lead",
            data: args.data,
            bindings,
          });
          return outcome.error ?? outcome.result;
        },
      }),
    );
    register;
    // 负责人也能读团队目录（只读在别人子目录里写的东西），方便汇总。
    register(filesTool(teamRoot, "lead", true, reportForMember));
    for (const definition of researchTools(ctx, callForMember, "lead", agent)) register(definition);
    for (const definition of sensingTools(callForMember, "lead")) register(definition);
  };

  const installTeammate = (agent, scoped, memberName) => {
    const callForMember = bindCallFor(agent, memberName);
    const reportForMember = async (member, item) => {
      await callForMember("swarm", "log", { ...item, member }).catch(() => undefined);
    };
    // 队员目录在装工具时一起建好：第一次 research_files 读自己目录才不会 ENOENT。
    void mkdir(join(teamRoot, memberName), { recursive: true }).catch(() => {});
    // 工具完全开放（用户 2026-11-05 定）：除了「唯一出口」那条由控制面保证，
    // 这里不再收窄任何通用工具——bash 用来装依赖、读全文 spill、跑开源项目试用。
    try {
      const restricted = LEAD_ONLY_TOOLS.filter((toolName) => {
        try {
          return scoped.tools.get(toolName) !== undefined;
        } catch {
          return false;
        }
      });
      if (restricted.length) scoped.tools.restrict({ deny: restricted });
    } catch (error) {
      void reportForMember(memberName, {
        kind: "summary",
        text: `工具收窄失败：${String(error?.message ?? error).slice(0, 200)}`,
      });
    }
    const role = ctx.agentTeams.membership(agent).role;
    const canReadOthers = memberRoleOf(memberName, role) !== "researcher";
    // 反驳 / 核实按审查任务要读被审的产出（PRD §5）：读的边界是 team/，写的边界仍是自己的目录。
    scoped.tools.register(
      filesTool(join(teamRoot, memberName), memberName, false, reportForMember, {
        readRoot: canReadOthers ? teamRoot : undefined,
        role: memberRoleOf(memberName, role),
      }),
    );
    for (const definition of researchTools(ctx, callForMember, memberName, agent))
      scoped.tools.register(definition);
    for (const definition of sensingTools(callForMember, memberName))
      scoped.tools.register(definition);
    // 干活时要在名册上显示「运行中」：工具一开始就跑一条状态上来。
    scoped.on("tools/pre-execute", async (exec, next) => {
      if (exec && (exec.agent === undefined || exec.agent === agent))
        void reportForMember(memberName, { kind: "tool", text: `开始 ${exec.name}`, tool: { name: exec.name, state: "running" } });
      return next();
    });
    // 可见工作记录：工具跑完就上报一条（参数和结果都截断，不含推理原文）。
    scoped.on("tools/result", (exec, result) => {
      if (!exec || (exec.agent !== undefined && exec.agent !== agent)) return;
      const failed = result?.isError === true || result?.error !== undefined;
      void reportForMember(memberName, {
        kind: "tool",
        text: `调用 ${exec.name}`,
        tool: {
          name: exec.name,
          state: failed ? "failed" : "done",
          args: clamp(JSON.stringify(exec.arguments ?? {}), 400),
          result: clamp(JSON.stringify(result?.value ?? result ?? {}), 400),
        },
      });
      // 队员发的消息由这里带名字上报：内核事件里分不出是谁发的（没有会话标记），
      // 只有插件知道自己是哪个队员。
      const args = exec.arguments && typeof exec.arguments === "object" ? exec.arguments : {};
      if (exec.name === "send_message" && !failed) {
        void reportForMember(memberName, {
          kind: "message_out",
          text: clamp(String(args.message ?? ""), 600),
          to: typeof args.target === "string" ? args.target : null,
        });
      }
    });
  };

  /**
   * 步骤边界取一次待送的用户消息，对这名 agent 调 steer（下一次边界就到）。
   *
   * DSH 的 `agent.steer(message)` 就是「Submit steering for the nearest step」：
   * 空闲时它会自己开一轮，运行中则插到最近的步骤边界。控制面只负责排队和回执，
   * 真正把消息送进会话的是这里，所以不再依赖 JSON-RPC 的 prompt 接口。
   */
  const steerPending = async (agent, memberName) => {
    if (!agent || typeof agent.steer !== "function") return;
    const now = Date.now();
    const last = steerAt.get(agent) ?? 0;
    if (now - last < 1500) return; // 一次工具调用只取一次，别把控制面打爆
    steerAt.set(agent, now);
    const picked = await call
      .post("/kernel/inbox", { member: memberName })
      .catch(() => null);
    const messages = picked?.result?.messages;
    if (!Array.isArray(messages) || messages.length === 0) return;
    for (const message of messages) {
      const text = String(message?.text ?? "");
      if (/收尾阶段|80%\s*软水位|不再新开检索|不再新增任务|near_limit/i.test(text)) {
        enterWindDown();
      }
      const id = String(message?.id ?? "");
      if (!text || !id) continue;
      if (steeredIds.has(id)) continue; // 同一条只投一次
      steeredIds.add(id);
      try {
        agent.steer({
          id,
          role: "user",
          content: [{ type: "text", text }],
          source: { kind: "user-rpc" },
        });
        void report(memberName, {
          kind: "summary",
          text: `收到用户插话并交给这一轮的下一步：${text.slice(0, 80)}`,
        });
      } catch (error) {
        void report(memberName, {
          kind: "summary",
          text: `用户插话没能交给下一步：${String(error?.message ?? error).slice(0, 160)}`,
        });
      }
    }
  };
  const steerAt = new WeakMap();
  /** 已经 steer 过的消息 id：同一个 id 只投一次（控制面领走是主要保证，这里兜底）。 */
  const steeredIds = new Set();

  const install = (agent) => {
    if (installed.has(agent)) return;
    let membership;
    try {
      membership = ctx.agentTeams.tryMembership(agent);
    } catch (error) {
      if (process.env.REINLAB_SWARM_DEBUG === "1") throw error;
      membership = undefined;
    }
    if (membership === undefined) {
      debug(`${agent?.id} 不是团队成员，跳过`);
      return;
    }
    const scoped = agent.ctx;
    const role = membership.role;
    const memberName = membership.name;
    try {
      if (role === "lead") installLead(agent, scoped);
      else installTeammate(agent, scoped, memberName);
    } catch (error) {
      if (process.env.REINLAB_SWARM_DEBUG === "1") {
        process.stderr.write(`[reinlab-swarm] 装载 ${memberName} 失败：${error?.stack ?? error}\n`);
        throw error;
      }
      void report(memberName, {
        kind: "summary",
        text: `研究工具装载失败：${String(error?.message ?? error).slice(0, 200)}`,
      });
      return;
    }
    // 负责人和队员都在自己的工具边界看一眼：控制面有没有用户的话要交给这一步；
    // 进入软水位/收尾阶段后，直接收起通用 bash，停止新增外部探索空转。
    activeScopes.add(scoped);
    if (windDownMode) restrictScopeForWindDown(scoped);
    scoped.on("tools/pre-execute", async (exec, next) => {
      void steerPending(agent, memberName);
      if (windDownMode && exec && /^(?:bash|shell|exec)$/i.test(String(exec.name ?? ""))) {
        return {
          isError: true,
          error: {
            code: "SOFT_WATERMARK_BASH_BLOCKED",
            message:
              "已进入收尾软水位：禁止继续用 bash 探索外部页面。请直接用已有材料调用 research_submit / research_review_claim / research_deliver / research_narrative 完成收尾。",
          },
        };
      }
      return next();
    });
    installed.set(agent, true);
    debug(`${memberName} 工具已装载（${role}）`);
  };

  const debug = (line) => {
    if (process.env.REINLAB_SWARM_DEBUG === "1") process.stderr.write(`[reinlab-swarm] ${line}\n`);
  };
  debug("apply: 已装载");
  for (const agent of ctx.agents.list()) install(agent);
  ctx.on("agent/created", ({ agent }) => {
    debug(`agent/created ${agent?.id} 已注册=${ctx.agents.get(agent?.id) === agent}`);
    install(agent);
  });
  ctx.on("agent/disposed", ({ agent }) => installed.delete(agent));
  ctx.effect(() => () => installed.clear(), "reinlab-swarm.tools()");
}


/**
 * 群研共享只读感知工具（PRD §3）：负责人和所有队员（Researcher / Critic / Verifier）
 * 拿到同一套静态 Schema，工具入口只经 /kernel/tool 的 sensing / swarm 命名空间。
 * 成员上下文由控制面核验，不靠 args 自报；这里只携带成员名供已鉴权的路线解析。
 */
function sensingTools(call, memberName) {
  const num = (value) =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;
  const str = (value) => (typeof value === "string" && value.trim() !== "" ? value.trim() : undefined);
  const arr = (value) => (Array.isArray(value) ? value : undefined);
  const tools = [
    defineTool({
      name: "web_search",
      description:
        "宿主留档的网页检索（web_search）：返回去重候选、来源回执 receiptId 与探索守卫摘要（实际 hits/limit/duplicate/剩余额度）。结果需再 web_fetch 才拿到 DocHandle 正文目录卡。",
      parameters: {
        query: { type: "string", required: true, description: "检索词。" },
        platform: { type: "string", description: "平台/来源限定（可选）。" },
        source: { type: "string", description: "来源限定（可选）。" },
        date: { type: "string", description: "日期限定（可选）。" },
        time_range: { type: "string", description: "时间范围（可选）。" },
        location: { type: "string", description: "位置限定（可选）。" },
        site: { type: "string", description: "域名限定（可选）。" },
        limit: { type: "integer", description: "最多返回条数。" },
      },
      timeoutMs: 60_000,
      async execute(args) {
        const outcome = await call("sensing", "web_search", {
          member: memberName,
          ...(str(args.task_id) ? { taskId: str(args.task_id) } : {}),
          query: args.query,
          ...(args.platform ? { platform: args.platform } : {}),
          ...(args.source ? { source: args.source } : {}),
          ...(args.date ? { date: args.date } : {}),
          ...(args.time_range ? { timeRange: args.time_range } : {}),
          ...(args.location ? { location: args.location } : {}),
          ...(args.site ? { site: args.site } : {}),
          ...(num(args.limit) !== undefined ? { limit: num(args.limit) } : {}),
        });
        return outcome.error ?? outcome.result;
      },
    }),
    defineTool({
      name: "sense_social_search",
      description:
        "在已登录的本机浏览器通道检索社媒帖子（小红书/B站/知乎/携程/Instagram/X/Reddit）；不可用时如实返回原因，不编造结果。",
      parameters: {
        platform: { type: "string", required: true, description: "平台名。" },
        query: { type: "string", required: true, description: "关键词。" },
        limit: { type: "integer", description: "最多返回条数。" },
      },
      timeoutMs: 60_000,
      async execute(args) {
        const outcome = await call("sensing", "social_search", {
          member: memberName,
          ...(str(args.task_id) ? { taskId: str(args.task_id) } : {}),
          platform: args.platform,
          query: args.query,
          ...(num(args.limit) !== undefined ? { limit: num(args.limit) } : {}),
        });
        return outcome.error ?? outcome.result;
      },
    }),
    defineTool({
      name: "sense_paper_search",
      description:
        "论文检索（arxiv / openalex / crossref）；返回候选与各来源成功/失败原因，复用 papers 只读检索通道。",
      parameters: {
        query: { type: "string", required: true, description: "检索词。" },
        source: { type: "string", description: "arxiv | openalex | crossref | auto。" },
        limit: { type: "integer", description: "最多返回条数。" },
      },
      timeoutMs: 60_000,
      async execute(args) {
        const outcome = await call("sensing", "paper_search", {
          member: memberName,
          ...(str(args.task_id) ? { taskId: str(args.task_id) } : {}),
          query: args.query,
          ...(args.source ? { source: args.source } : {}),
          ...(num(args.limit) !== undefined ? { limit: num(args.limit) } : {}),
        });
        return outcome.error ?? outcome.result;
      },
    }),
    defineTool({
      name: "web_fetch",
      description:
        "抓取公开网页并自动落宿主 CAS，直接返回正文摘录（excerpt）、docId、title、finalUrl、toc、candidates 与 receiptId。找到文章后请优先使用本工具阅读并留档，长文可再用 sense_doc_section 翻页。",
      parameters: {
        url: { type: "string", required: true, description: "要抓取的公开 HTTP(S) URL。" },
        read_profile: { type: "string", description: "读取配置（默认 default）。" },
      },
      timeoutMs: 90_000,
      async execute(args) {
        const outcome = await call("sensing", "web_fetch", {
          member: memberName,
          ...(str(args.task_id) ? { taskId: str(args.task_id) } : {}),
          url: args.url,
          ...(args.read_profile ? { readProfile: args.read_profile } : {}),
        });
        return outcome.error ?? outcome.result;
      },
    }),
    defineTool({
      name: "web_fetch_batch",
      description:
        "并发抓取 2–8 个公开网页（含 1-hop 深链、大纲页、教材页、PDF/真题页）并批量落入宿主 CAS，返回每条的 docId、title、finalUrl、excerpt、candidates、receiptId 或单条错误，不因个别失败中断整批。",
      parameters: {
        urls: {
          type: "array",
          required: true,
          items: { type: "string" },
          description: "要并发抓取的公开 HTTP(S) URL 列表（最多 8 条）。",
        },
        read_profile: { type: "string", description: "读取配置（默认 default）。" },
      },
      timeoutMs: 120_000,
      async execute(args) {
        const outcome = await call("sensing", "web_fetch_batch", {
          member: memberName,
          ...(str(args.task_id) ? { taskId: str(args.task_id) } : {}),
          urls: Array.isArray(args.urls) ? args.urls : [],
          ...(args.read_profile ? { readProfile: args.read_profile } : {}),
        });
        return outcome.error ?? outcome.result;
      },
    }),
    defineTool({
      name: "sense_read_link",
      description:
        "穿透动态页/社媒链接（小红书/B站/Instagram/知乎等）读取正文、图与链接，自动落 CAS 并直接返回正文摘录（excerpt）、docId 与 receiptId。",
      parameters: {
        url: { type: "string", required: true, description: "公开链接 URL。" },
        save_images: { type: "boolean", description: "是否落图字节（默认 true）。" },
        max_images: { type: "integer", description: "最多保存图片数。" },
        read_profile: { type: "string", description: "读取配置（可选）。" },
      },
      timeoutMs: 120_000,
      async execute(args) {
        const outcome = await call("sensing", "read_link", {
          member: memberName,
          ...(str(args.task_id) ? { taskId: str(args.task_id) } : {}),
          url: args.url,
          ...(args.save_images !== undefined ? { saveImages: args.save_images } : {}),
          ...(num(args.max_images) !== undefined ? { maxImages: num(args.max_images) } : {}),
          ...(args.read_profile ? { readProfile: args.read_profile } : {}),
        });
        return outcome.error ?? outcome.result;
      },
    }),
    defineTool({
      name: "sense_doc_section",
      description:
        "按节/偏移精读本 run CAS 文档（零公网）：传入 docId 与 section_id 或 offset/limit/cursor，返回带节号、行号与续页游标的片段。",
      parameters: {
        doc_id: { type: "string", description: "DocHandle 的 docId（或传 handle）。" },
        handle: { type: "string", description: "DocHandle id（兼容写法）。" },
        probe_id: { type: "string", description: "按探针 id 读取该探针落 CAS 的原件/派生件（审阅者复核用）。" },
        sidecar: {
          type: "string",
          enum: [
            "toc",
            "pages.jsonl",
            "meta",
            "tree",
            "snippets",
            "transcript",
            "content.md",
            "headings",
          ],
          description: "探针派生件名（可选）。",
        },
        section_id: { type: "string", description: "TOC 节 id。" },
        offset: { type: "integer", description: "字符/行偏移（按宿主返回游标使用）。" },
        limit: { type: "integer", description: "最大读取长度。" },
        cursor: { type: "string", description: "上一页返回的续页游标。" },
      },
      timeoutMs: 30_000,
      async execute(args) {
        const outcome = await call("sensing", "doc_section", {
          member: memberName,
          ...(str(args.task_id) ? { taskId: str(args.task_id) } : {}),
          ...(str(args.doc_id) ? { docId: str(args.doc_id) } : {}),
          ...(str(args.handle) ? { handle: str(args.handle) } : {}),
          ...(str(args.probe_id) ? { probeId: str(args.probe_id) } : {}),
          ...(str(args.sidecar) ? { sidecar: str(args.sidecar) } : {}),
          ...(str(args.section_id) ? { sectionId: str(args.section_id) } : {}),
          ...(num(args.offset) !== undefined ? { offset: num(args.offset) } : {}),
          ...(num(args.limit) !== undefined ? { limit: num(args.limit) } : {}),
          ...(str(args.cursor) ? { cursor: str(args.cursor) } : {}),
        });
        return outcome.error ?? outcome.result;
      },
    }),
    defineTool({
      name: "sense_doc_grep",
      description:
        "在已落 CAS 的文档内搜索（零公网）：返回带节号、行号和上下文的命中片段，不重新抓取公网。",
      parameters: {
        doc_id: { type: "string", description: "DocHandle 的 docId（或传 handle）。" },
        handle: { type: "string", description: "DocHandle id（兼容写法）。" },
        query: { type: "string", required: true, description: "要搜索的文字或正则。" },
        regex: { type: "boolean", description: "是否按正则匹配。" },
        limit: { type: "integer", description: "最多命中数。" },
        context: { type: "integer", description: "上下文行数。" },
        case_sensitive: { type: "boolean", description: "是否区分大小写。" },
      },
      timeoutMs: 30_000,
      async execute(args) {
        const outcome = await call("sensing", "doc_grep", {
          member: memberName,
          ...(str(args.task_id) ? { taskId: str(args.task_id) } : {}),
          ...(str(args.doc_id) ? { docId: str(args.doc_id) } : {}),
          ...(str(args.handle) ? { handle: str(args.handle) } : {}),
          query: args.query,
          ...(args.regex !== undefined ? { regex: args.regex } : {}),
          ...(num(args.limit) !== undefined ? { limit: num(args.limit) } : {}),
          ...(num(args.context) !== undefined ? { context: num(args.context) } : {}),
          ...(args.case_sensitive !== undefined ? { caseSensitive: args.case_sensitive } : {}),
        });
        return outcome.error ?? outcome.result;
      },
    }),
    defineTool({
      name: "sense_geo_places",
      description:
        "地点检索：返回带 provider、POI id、原始坐标系与 WGS84 换算值的真实候选，每条回执有 receiptId（geo_point 证据必须引用它，不能手填坐标）。",
      parameters: {
        q: { type: "string", required: true, description: "地名/地址/地点关键词。" },
        near: { type: "array", items: { type: "number" }, description: "[lng, lat] 附近范围（可选，WGS84）。" },
        provider: { type: "string", description: "amap | openrouteservice（可选）。" },
        timezone: { type: "string", description: "时区（可选）。" },
        limit: { type: "integer", description: "最多候选数。" },
        target_key: { type: "string", description: "所属目标键（可选）。" },
        target_id: { type: "string", description: "所属 targetId（可选）。" },
      },
      timeoutMs: 60_000,
      async execute(args) {
        const outcome = await call("sensing", "geo_places", {
          member: memberName,
          ...(str(args.task_id) ? { taskId: str(args.task_id) } : {}),
          q: args.q,
          ...(arr(args.near) ? { near: args.near } : {}),
          ...(str(args.provider) ? { provider: str(args.provider) } : {}),
          ...(str(args.timezone) ? { timezone: str(args.timezone) } : {}),
          ...(num(args.limit) !== undefined ? { limit: num(args.limit) } : {}),
          ...(str(args.target_key) ? { targetKey: str(args.target_key) } : {}),
          ...(str(args.target_id) ? { targetId: str(args.target_id) } : {}),
        });
        return outcome.error ?? outcome.result;
      },
    }),
    defineTool({
      name: "sense_geo_route",
      description:
        "真实算路（步行/驾车/公交/多点串联）：返回距离、耗时、几何与 receiptId；拿不到就返回 unavailable 与原因，不拿直线距离猜。",
      parameters: {
        kind: { type: "string", description: "single（默认）| multi。" },
        mode: { type: "string", description: "walking | driving | transit | auto。" },
        from: { type: "array", items: { type: "number" }, description: "起点 [lng, lat]。" },
        to: { type: "array", items: { type: "number" }, description: "终点 [lng, lat]。" },
        waypoints: {
          type: "array",
          items: { type: "array", items: { type: "number" } },
          description: "途经点 [[lng, lat], ...]。",
        },
        points: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              at: { type: "array", items: { type: "number" } },
            },
          },
          description: "多点串联：{name, at:[lng,lat]} 列表。",
        },
        city: { type: "string", description: "公交算路城市。" },
        provider: { type: "string", description: "算路 provider（可选）。" },
        timezone: { type: "string", description: "时区（可选）。" },
        target_key: { type: "string", description: "所属目标键（可选）。" },
      },
      timeoutMs: 60_000,
      async execute(args) {
        const outcome = await call("sensing", "geo_route", {
          member: memberName,
          ...(str(args.task_id) ? { taskId: str(args.task_id) } : {}),
          ...(str(args.kind) ? { kind: args.kind } : {}),
          ...(str(args.mode) ? { mode: args.mode } : {}),
          ...(arr(args.from) ? { from: args.from } : {}),
          ...(arr(args.to) ? { to: args.to } : {}),
          ...(arr(args.waypoints) ? { waypoints: args.waypoints } : {}),
          ...(arr(args.points) ? { points: args.points } : {}),
          ...(str(args.city) ? { city: str(args.city) } : {}),
          ...(str(args.provider) ? { provider: str(args.provider) } : {}),
          ...(str(args.timezone) ? { timezone: str(args.timezone) } : {}),
          ...(str(args.target_key) ? { targetKey: str(args.target_key) } : {}),
        });
        return outcome.error ?? outcome.result;
      },
    }),
    defineTool({
      name: "sense_weather",
      description:
        "真实天气预报（Open-Meteo）：返回 provider、WGS84 坐标、查询/观测时间；超出预报范围如实标记 outOfRange，不猜气候值。",
      parameters: {
        at: { type: "array", required: true, items: { type: "number" }, description: "[lng, lat]（WGS84）。" },
        timezone: { type: "string", required: true, description: "IANA 时区。" },
        day: { type: "string", required: true, description: "日期 YYYY-MM-DD。" },
        window: {
          type: "object",
          properties: {
            start: { type: "string" },
            end: { type: "string" },
          },
          description: "时段窗口（可选）。",
        },
        target_key: { type: "string", description: "所属目标键（可选）。" },
      },
      timeoutMs: 60_000,
      async execute(args) {
        const outcome = await call("sensing", "weather", {
          member: memberName,
          ...(str(args.task_id) ? { taskId: str(args.task_id) } : {}),
          at: args.at,
          timezone: args.timezone,
          day: args.day,
          ...(args.window && typeof args.window === "object" ? { window: args.window } : {}),
          ...(str(args.target_key) ? { targetKey: str(args.target_key) } : {}),
        });
        return outcome.error ?? outcome.result;
      },
    }),
    defineTool({
      name: "research_probe_asset",
      description:
        "资产/来源机械探针（PRD §4 Preflight）：检查 URL、direct_pdf、git_repo、captioned_video、high_res_image、geo_point；返回 probeId、规则版本、测量值、通过与否和原因。失败观测也留档，提交证据时引用 probeId。",
      parameters: {
        kind: {
          type: "string",
          required: true,
          enum: [
            "url",
            "direct_pdf",
            "git_repo",
            "captioned_video",
            "high_res_image",
            "geo_point",
            "readable_webpage",
          ],
          description: "探针类型。",
        },
        target_key: { type: "string", description: "targetId/全局键（可选）。" },
        requirement_id: { type: "string", description: "契约资产要求 id（可选）。" },
        task_id: { type: "string", description: "当前任务 id（可选；缺失按唯一活跃任务归属）。" },
        field_path: { type: "string", description: "字段路径前缀（可选）。" },
        url: { type: "string", description: "要验证的 URL。" },
        doc_id: { type: "string", description: "已落 CAS 的 docId（可选）。" },
        source_url: { type: "string", description: "来源 URL（可选）。" },
        allow_network: { type: "boolean", description: "是否允许公网读取（软水位后仅本地字节/元数据）。" },
        min_width: { type: "integer", description: "high_res_image 最小宽度门槛（可选）。" },
        min_height: { type: "integer", description: "high_res_image 最小高度门槛（可选）。" },
        max_bytes: { type: "integer", description: "high_res_image 最大字节数（可选）。" },
        max_aspect_ratio: { type: "number", description: "high_res_image 最大长宽比（可选）。" },
        max_count: { type: "integer", description: "每格交付数量上限（可选）。" },
        min_chars: { type: "integer", description: "readable_webpage 最小正文字符数（可选，默认 400）。" },
        require_captions: { type: "boolean", description: "captioned_video 是否必须有时间码字幕（默认 true）。" },
        tag: { type: "string", description: "资产分类标签（仅分类）。" },
        language: { type: "string", description: "captioned_video 字幕语言（可选）。" },
        place_receipt_id: { type: "string", description: "geo_point 的 sense_geo_places receiptId。" },
        poi_id: { type: "string", description: "geo_point 的 POI id（可选）。" },
        poi_index: { type: "integer", description: "geo_point 候选下标（可选）。" },
        target_name: { type: "string", description: "geo_point 目标名称（可选）。" },
        query: { type: "string", description: "geo_point 查询词（可选）。" },
        target_id: { type: "string", description: "所属 targetId（可选）。" },
        coordinates: { type: "array", items: { type: "number" }, description: "声称的坐标（用于核对）。" },
        source_receipt_id: { type: "string", description: "来源回执 id（可选）。" },
        parent_receipt_id: { type: "string", description: "父回执 id（可选）。" },
      },
      timeoutMs: 120_000,
      async execute(args) {
        const payload = {
          member: memberName,
          ...(str(args.task_id) ? { taskId: str(args.task_id) } : {}),
          kind: args.kind,
          ...(str(args.target_key) ? { targetKey: str(args.target_key) } : {}),
          ...(str(args.requirement_id) ? { requirementId: str(args.requirement_id) } : {}),
          ...(str(args.field_path) ? { fieldPath: str(args.field_path) } : {}),
          ...(str(args.url) ? { url: str(args.url) } : {}),
          ...(str(args.doc_id) ? { docId: str(args.doc_id) } : {}),
          ...(str(args.source_url) ? { sourceUrl: str(args.source_url) } : {}),
          ...(args.allow_network !== undefined ? { allowNetwork: args.allow_network } : {}),
          ...(num(args.min_width) !== undefined ? { minWidth: num(args.min_width) } : {}),
          ...(num(args.min_height) !== undefined ? { minHeight: num(args.min_height) } : {}),
          ...(num(args.max_bytes) !== undefined ? { maxBytes: num(args.max_bytes) } : {}),
          ...(num(args.max_aspect_ratio) !== undefined
            ? { maxAspectRatio: num(args.max_aspect_ratio) }
            : {}),
          ...(num(args.max_count) !== undefined ? { maxCount: num(args.max_count) } : {}),
          ...(num(args.min_chars) !== undefined ? { minChars: num(args.min_chars) } : {}),
          ...(args.require_captions !== undefined
            ? { requireCaptions: args.require_captions }
            : {}),
          ...(str(args.tag) ? { tag: str(args.tag) } : {}),
          ...(str(args.language) ? { language: str(args.language) } : {}),
          ...(str(args.place_receipt_id) ? { placeReceiptId: str(args.place_receipt_id) } : {}),
          ...(str(args.poi_id) ? { poiId: str(args.poi_id) } : {}),
          ...(num(args.poi_index) !== undefined ? { poiIndex: num(args.poi_index) } : {}),
          ...(str(args.target_name) ? { targetName: str(args.target_name) } : {}),
          ...(str(args.query) ? { query: str(args.query) } : {}),
          ...(str(args.target_id) ? { targetId: str(args.target_id) } : {}),
          ...(arr(args.coordinates) ? { coordinates: args.coordinates } : {}),
          ...(str(args.source_receipt_id) ? { sourceReceiptId: str(args.source_receipt_id) } : {}),
          ...(str(args.parent_receipt_id) ? { parentReceiptId: str(args.parent_receipt_id) } : {}),
        };
        const outcome = await call("swarm", "probe", payload);
        if (outcome.error) {
          if (
            outcome.error.code === "CAPABILITY_UNAVAILABLE" ||
            outcome.error.code === "KERNEL_TOOL_UNSUPPORTED"
          )
            {
              const fallback = await call("sensing", "probe_asset", payload);
              return fallback.error ?? fallback.result;
            }
          return outcome.error;
        }
        return outcome.result;
      },
    }),
  ];
  for (const tool of tools) {
    if (tool && tool.parameters && tool.parameters.properties && !tool.parameters.properties.task_id) {
      tool.parameters.properties.task_id = {
        type: "string",
        description: "当前任务 id（可选；缺失时按该成员唯一活跃任务归属）。",
      };
    }
  }
  return tools;
}


/** research_submit / research_query / research_register_approach：负责人和队员共用一套。 */
function researchTools(ctx, call, memberName, agent) {
  return [
    defineTool({
      name: "research_submit",
      description:
        "把研究主张与出处交到黑板。只需提供 claim.text 与 evidence（传 doc_id 或 url 即可，宿主自动补全标题、来源与任务归属；未缓存的公开网址宿主会自动补抓）。",
      parameters: {
        kind: {
          type: "string",
          required: true,
          enum: ["claim", "negative", "evidence", "question", "answer", "help", "decision"],
        },
        submission_id: {
          type: "string",
          description: "幂等键（可选，默认由插件生成）。",
        },
        task_id: { type: "string", description: "这条产出属于哪个任务（task-2 之类）。" },
        route_id: { type: "string", description: "属于哪条路线；不填就用你自己的路线。" },
        claim: {
          type: "object",
          description: "kind=claim/negative 时用。",
          properties: {
            text: { type: "string", required: true, description: "具体主张，写清适用条件和范围。" },
            basis: {
              type: "string",
              enum: ["checked_fact", "source_claim", "inference", "observation"],
              description: "依据类型（默认 checked_fact）。",
            },
            conditions: { type: "array", items: { type: "string" }, description: "适用条件（可选）。" },
            scope: { type: "string", description: "结论适用范围/边界（可选）。" },
            valid_window: {
              type: "object",
              description: "结论的时效窗口（可选）。",
              properties: {
                from: { type: "string" },
                to: { type: "string" },
                as_of: { type: "string" },
                open: { type: "boolean" },
                reason: { type: "string" },
              },
            },
            claim_id: { type: "string", description: "改自己之前交的结论时填原 claim id。" },
            negative: {
              type: "object",
              description: "负结果：找过什么、范围、没找到什么。",
              properties: {
                searched: { type: "string", required: true },
                scope: { type: "string" },
                not_found: { type: "string", required: true },
              },
            },
          },
        },
        evidence: {
          type: "array",
          description: "证据列表：只需传 doc_id（web_fetch 返回）或 url，其余字段均可由宿主自动补全。",
          items: {
            type: "object",
            properties: {
              doc_id: { type: "string", description: "宿主返回的文档编号（web_fetch / sense_read_link 返回的 docId）。" },
              url: { type: "string", description: "原始公开网址（未先 web_fetch 时宿主会自动补抓）。" },
              probe_id: { type: "string", description: "PDF / 代码仓 / 坐标等特定资产探针返回的 probeId（普通网页无需填写）。" },
              locator: {
                type: "object",
                description: "定位（可选）：章节或原文摘句。",
                properties: {
                  section: { type: "string", description: "章节/表号/标题（可选）。" },
                  quote: { type: "string", description: "原文摘句（可选）。" },
                  page: { type: "integer" },
                  lines: { type: "string" },
                },
              },
              source: {
                type: "object",
                description: "可选；传了 doc_id 或 url 时宿主会自动补全。",
                properties: {
                  kind: {
                    type: "string",
                    enum: ["paper", "web", "code", "data", "proof", "geo_point", "other"],
                  },
                  title: { type: "string" },
                  ref: { type: "string" },
                  asset_id: { type: "string" },
                  version: { type: "string" },
                },
              },
              access: { type: "string", enum: ["full_text", "abstract_only", "unavailable"] },
              how: { type: "string", description: "可选，宿主默认补 web_fetch。" },
              source_level: { type: "string", description: "来源等级：primary / secondary / unknown（可选）。" },
              source_criterion: { type: "string", description: "来源判据（可选）。" },
              source_tier: { type: "string", enum: ["official", "ota_platform", "user_experience", "academic", "unknown"] },
              observed_at: { type: "string", description: "观察时间（可选，宿主自动补齐）。" },
              place_receipt_id: { type: "string", description: "地理坐标证据用：sense_geo_places 返回的 receiptId。" },
              poi_id: { type: "string" },
              coordinates: { type: "array", items: { type: "number" } },
              geo_point: {
                type: "object",
                properties: {
                  receipt_id: { type: "string" },
                  poi_id: { type: "string" },
                  name: { type: "string" },
                  coordinates: { type: "array", items: { type: "number" } },
                },
              },
            },
          },
        },
        text: { type: "string", description: "kind=question/answer/help/decision 时的正文。" },
        to: { type: "string", description: "提问 / 求助指定接收者；不填就是公开。" },
        answer_to: { type: "string", description: "kind=answer 时，回答的是哪条留言（post id）。" },
      },
      timeoutMs: 90_000,
      async execute(args) {
        const submissionId =
          typeof args.submission_id === "string" && args.submission_id !== ""
            ? args.submission_id
            : globalThis.crypto.randomUUID();
        const payload = {
          kind: args.kind,
          submissionId,
          member: memberName,
          ...(args.task_id ? { taskId: args.task_id } : {}),
          ...(args.route_id ? { routeId: args.route_id } : {}),
          ...(args.target_id ? { targetId: args.target_id } : {}),
          ...(Array.isArray(args.dimension_ids) ? { dimensionIds: args.dimension_ids } : {}),
          ...(args.claim
            ? {
                claim: {
                  text: args.claim.text,
                  basis: args.claim.basis,
                  conditions: args.claim.conditions,
                  ...(args.claim.scope !== undefined ? { scope: args.claim.scope } : {}),
                  ...(args.claim.valid_window && typeof args.claim.valid_window === "object"
                    ? {
                        validWindow: {
                          ...(args.claim.valid_window.from !== undefined ? { from: args.claim.valid_window.from } : {}),
                          ...(args.claim.valid_window.to !== undefined ? { to: args.claim.valid_window.to } : {}),
                          ...(args.claim.valid_window.as_of !== undefined
                            ? { asOf: args.claim.valid_window.as_of }
                            : {}),
                          ...(args.claim.valid_window.open !== undefined ? { open: args.claim.valid_window.open } : {}),
                          ...(args.claim.valid_window.reason !== undefined
                            ? { reason: args.claim.valid_window.reason }
                            : {}),
                        },
                      }
                    : args.claim.valid_window === null
                      ? { validWindow: null }
                      : {}),
                  claimId: args.claim.claim_id,
                  ...(args.claim.negative
                    ? {
                        negative: {
                          searched: args.claim.negative.searched,
                          scope: args.claim.negative.scope ?? "",
                          notFound: args.claim.negative.not_found ?? "",
                        },
                      }
                    : {}),
                },
              }
            : {}),
          ...(Array.isArray(args.evidence)
            ? {
                evidence: args.evidence.map((entry) => ({
                  ...(entry.url ? { url: entry.url } : {}),
                  ...(entry.source && typeof entry.source === "object"
                    ? {
                        source: {
                          kind: entry.source?.kind,
                          title: entry.source?.title,
                          ref: entry.source?.ref,
                          assetId: entry.source?.asset_id,
                          version: entry.source?.version,
                        },
                      }
                    : {}),
                  locator: entry.locator
                    ? {
                        section: entry.locator.section,
                        quote: entry.locator.quote,
                        page: entry.locator.page,
                        lines: entry.locator.lines,
                      }
                    : null,
                  ...(entry.access ? { access: entry.access } : {}),
                  ...(entry.how ? { how: entry.how } : {}),
                  ...(entry.doc_id ? { docId: entry.doc_id } : {}),
                  ...(entry.probe_id ? { probeId: entry.probe_id } : {}),
                  ...(entry.source_level ? { sourceLevel: entry.source_level } : {}),
                  ...(entry.source_criterion ? { sourceCriterion: entry.source_criterion } : {}),
                  ...(entry.source_tier ? { sourceTier: entry.source_tier } : {}),
                  ...(entry.observed_at ? { observedAt: entry.observed_at } : {}),
                  ...(entry.place_receipt_id ? { placeReceiptId: entry.place_receipt_id } : {}),
                  ...(entry.poi_id ? { poiId: entry.poi_id } : {}),
                  ...(Array.isArray(entry.coordinates) ? { coordinates: entry.coordinates } : {}),
                  ...(entry.geo_point && typeof entry.geo_point === "object"
                    ? {
                        geoPoint: {
                          ...(entry.geo_point.receipt_id ? { receiptId: entry.geo_point.receipt_id } : {}),
                          ...(entry.geo_point.poi_id ? { poiId: entry.geo_point.poi_id } : {}),
                          ...(entry.geo_point.name ? { name: entry.geo_point.name } : {}),
                          ...(Array.isArray(entry.geo_point.coordinates)
                            ? { coordinates: entry.geo_point.coordinates }
                            : {}),
                        },
                      }
                    : {}),
                })),
              }
            : {}),
          ...(typeof args.text === "string" ? { text: args.text } : {}),
          ...(args.answer_to ? { answerTo: args.answer_to } : {}),
          post:
            typeof args.text === "string"
              ? { text: args.text, ...(args.to ? { to: args.to } : {}) }
              : undefined,
        };
        const outcome = await call("swarm", "submit", payload);
        if (outcome.error) return outcome.error;
        // 按宿主实际接收结果决定任务完成：只有真正落库了有效证据（或负结果）才自动把任务标完成。
        const acceptedEvidence = Number(
          outcome.result?.acceptedEvidenceCount ??
            (Array.isArray(outcome.result?.evidenceIds) ? outcome.result.evidenceIds.length : 0),
        );
        const shouldCompleteTask =
          args.kind === "negative" || acceptedEvidence > 0;
        if (
          args.task_id &&
          (args.kind === "claim" || args.kind === "negative" || args.kind === "evidence") &&
          shouldCompleteTask
        ) {
          try {
            let task = null;
            try {
              task = ctx.agentTeams.getTask(agent, args.task_id);
            } catch {
              task = null;
            }
            if (task && task.status !== "completed")
              await ctx.agentTeams.updateTask(agent, {
                taskId: args.task_id,
                expectedRevision: task.revision,
                action: "complete",
              });
          } catch (error) {
            return {
              ...outcome.result,
              taskComplete: false,
              note: `提交已落库，但任务没有标完成：${String(error?.message ?? error).slice(0, 120)}。可以稍后再标。`,
            };
          }
        }
        return { ...outcome.result, repeated: outcome.result?.repeated === true };
      },
    }),
    defineTool({
      name: "research_query",
      description:
        "读黑板。默认只回摘要（id / 状态 / 一句话）和「自你上次读取以来」的增量；要看某条全文和它的证据，用 claim_id 取那一条；传 include='draft' 可读取负责人提交的最新结构化整案草稿、成稿与历史整案审查记录（供反驳者/核实者做系统级审查）。独立阶段（前 2 轮）研究员只能看到自己那条路线。",
      parameters: {
        claim_id: { type: "string", description: "只取这一条：返回全文 + 它引用的证据。" },
        route_id: { type: "string", description: "只看某条路线。" },
        task_id: { type: "string", description: "只看某个任务的产出。" },
        since_version: { type: "integer", description: "从哪个版本之后开始读；不填就用你上次读到的位置。" },
        include: { type: "string", enum: ["summary", "full", "draft"], description: "summary（默认）、full 或 draft（读取整案草稿与审查历史）。" },
        limit: { type: "integer", description: "最多返回几条，默认 30。" },
      },
      timeoutMs: 30_000,
      async execute(args) {
        const outcome = await call("swarm", "query", {
          member: memberName,
          ...(args.claim_id ? { claimId: args.claim_id } : {}),
          ...(args.include ? { include: args.include } : {}),
          ...(args.route_id ? { routeId: args.route_id } : {}),
          ...(args.task_id ? { taskId: args.task_id } : {}),
          ...(args.since_version ? { sinceVersion: args.since_version } : {}),
          ...(args.limit ? { limit: args.limit } : {}),
        });
        return outcome.error ?? outcome.result;
      },
    }),
    defineTool({
      name: "research_review_claim",
      description:
        "审一条候选结论：独立反驳（refute）、要求补证据（need_evidence）、独立核实（verify）、降级/证伪（downgrade）。不能审自己交的结论；核实必须自己回原始出处核，把核到的证据一起交上来，不能只复述反驳意见。每条结论最多两轮反驳。",
      parameters: {
        claim_id: { type: "string", required: true, description: "要审的结论 id。" },
        claim_version: { type: "integer", description: "审哪一版；不填就审当前最新版。" },
        kind: {
          type: "string",
          required: true,
          enum: ["refute", "need_evidence", "verify", "downgrade"],
        },
        verdict: {
          type: "string",
          required: true,
          enum: ["upheld", "rejected", "verified", "not_verifiable", "pending"],
          description:
            "判定：反驳成立 upheld / 不成立 rejected；核实通过 verified / 核不了 not_verifiable；待定 pending。",
        },
        reason: {
          type: "string",
          required: true,
          description: "看到了什么、为什么这样判（核实要写清回到哪一处原文核的）。",
        },
        evidence: {
          type: "array",
          description: "可选：你额外核到的证据（传 doc_id 或 url 即可，宿主会自动关联你读过的原件回执并补全字段）。",
          items: {
            type: "object",
            properties: {
              doc_id: { type: "string", description: "本 run 宿主 CAS 文档 handle id（可选）。" },
              url: { type: "string", description: "原始公开网址（可选）。" },
              probe_id: { type: "string", description: "本 run 探针回执 id（可选）。" },
              source: {
                type: "object",
                properties: {
                  kind: {
                    type: "string",
                    enum: ["paper", "web", "code", "data", "proof", "geo_point", "other"],
                  },
                  title: { type: "string" },
                  ref: { type: "string" },
                  version: { type: "string" },
                },
              },
              locator: {
                type: "object",
                properties: {
                  section: { type: "string" },
                  quote: { type: "string" },
                  page: { type: "integer" },
                  lines: { type: "string" },
                },
              },
              access: { type: "string", enum: ["full_text", "abstract_only", "unavailable"] },
              how: { type: "string" },
              source_level: { type: "string", description: "来源等级：primary / secondary / unknown。" },
              source_criterion: { type: "string", description: "来源等级判据。" },
              source_tier: { type: "string", enum: ["official", "ota_platform", "user_experience", "academic", "unknown"] },
              observed_at: { type: "string", description: "观察时间（ISO）。" },
            },
          },
        },
        read_completeness: {
          type: "string",
          enum: ["full", "partial"],
          description:
            "核实者读原文的完整性：full = 读全了（原文/PDF/全文搜索都走通）；partial = 有截断、只读到摘要或没穷举。否定式结论（「X 里没有 Y」）只有 full 才能判已核实。",
        },
        task_id: { type: "string", description: "这次审查对应的任务 id。" },
        read_receipt: {
          type: "string",
          description: "审查者本人本 run 的读取回执 id（独立核实/读原文的 receiptId）。",
        },
        receipt_ids: {
          type: "array",
          items: { type: "string" },
          description: "本次审查引用的多个本人读取回执 id。",
        },
        outcome: {
          type: "string",
          description: "审阅结论：verified / conflicting / insufficient_evidence 等（由角色与门禁核对）。",
        },
        conflict_refs: {
          type: "array",
          items: { type: "string" },
          description: "冲突双方引用（claim/review/evidence id）。",
        },
      },
      timeoutMs: 90_000,
      async execute(args) {
        const outcome = await call("swarm", "review", {
          member: memberName,
          claimId: args.claim_id,
          ...(args.claim_version ? { claimVersion: args.claim_version } : {}),
          kind: args.kind,
          verdict: args.verdict,
          reason: args.reason,
          ...(args.task_id ? { taskId: args.task_id } : {}),
          ...(args.read_completeness ? { readCompleteness: args.read_completeness } : {}),
          ...(args.read_receipt ? { readReceipt: args.read_receipt } : {}),
          ...(Array.isArray(args.receipt_ids) ? { receiptIds: args.receipt_ids } : {}),
          ...(args.outcome ? { outcome: args.outcome } : {}),
          ...(Array.isArray(args.conflict_refs) ? { conflictRefs: args.conflict_refs } : {}),
          ...(Array.isArray(args.evidence)
            ? {
                evidence: args.evidence.map((entry) => ({
                  ...(entry.url ? { url: entry.url } : {}),
                  ...(entry.source && typeof entry.source === "object"
                    ? {
                        source: {
                          kind: entry.source?.kind,
                          title: entry.source?.title,
                          ref: entry.source?.ref,
                          version: entry.source?.version,
                        },
                      }
                    : {}),
                  locator: entry.locator
                    ? {
                        section: entry.locator.section,
                        quote: entry.locator.quote,
                        page: entry.locator.page,
                        lines: entry.locator.lines,
                      }
                    : null,
                  ...(entry.access ? { access: entry.access } : {}),
                  ...(entry.how ? { how: entry.how } : {}),
                  ...(entry.doc_id ? { docId: entry.doc_id } : {}),
                  ...(entry.probe_id ? { probeId: entry.probe_id } : {}),
                  ...(entry.source_level ? { sourceLevel: entry.source_level } : {}),
                  ...(entry.source_criterion ? { sourceCriterion: entry.source_criterion } : {}),
                  ...(entry.source_tier ? { sourceTier: entry.source_tier } : {}),
                  ...(entry.observed_at ? { observedAt: entry.observed_at } : {}),
                })),
              }
            : {}),
        });
        if (outcome.error) return outcome.error;
        // 审查落库之后再标任务完成（和交结论一样的顺序）。
        if (args.task_id) {
          try {
            let task = null;
            try {
              task = ctx.agentTeams.getTask(agent, args.task_id);
            } catch {
              task = null;
            }
            if (task && task.status !== "completed")
              await ctx.agentTeams.updateTask(agent, {
                taskId: args.task_id,
                expectedRevision: task.revision,
                action: "complete",
              });
          } catch (error) {
            return {
              ...outcome.result,
              taskComplete: false,
              note: `审查已落库，但任务没有标完成：${String(error?.message ?? error).slice(0, 120)}。`,
            };
          }
        }
        return outcome.result;
      },
    }),
    defineTool({
      name: "research_review_delivery",
      description:
        "系统级整案审查（仅反驳者 critic 或核实者 verifier 可调用，负责人不能自审）：先用 research_query(include='draft') 通读整份结构化草稿与成稿，再提交正式裁决 verdict='revise'（附具体问题清单 issues，驱动负责人补齐缺口并修订）或 verdict='approved'（确认整案深度、自洽性与核实质量达标）。",
      parameters: {
        verdict: {
          type: "string",
          required: true,
          enum: ["revise", "approved"],
          description: "整案裁决：revise（退回修订）或 approved（审查通过）。",
        },
        summary: {
          type: "string",
          required: true,
          description: "对整份草稿深度、结构自洽性、信源核验质量的系统级评价摘要。",
        },
        draft_version: {
          type: "integer",
          description: "本次审查针对的草稿版本号（默认当前最新版）。",
        },
        issues: {
          type: "array",
          description: "发现的系统级问题清单（verdict='revise' 时必填具体条目）。",
          items: {
            type: "object",
            properties: {
              severity: {
                type: "string",
                enum: ["blocker", "major", "minor"],
                description: "严重级别：blocker / major / minor。",
              },
              area: {
                type: "string",
                description: "问题所属范围，如 广度缺口 / 时长自洽 / 付费材料渗漏 / 链接核验 / 代码栈 / 真题解析。",
              },
              detail: {
                type: "string",
                required: true,
                description: "具体问题事实与定位。",
              },
              suggestion: {
                type: "string",
                description: "可执行的补查或修订建议。",
              },
            },
          },
        },
        task_id: { type: "string", description: "可选：对应任务 id，审查落库后自动标完成。" },
      },
      timeoutMs: 60_000,
      async execute(args) {
        const outcome = await call("swarm", "review_delivery", {
          member: memberName,
          verdict: args.verdict,
          summary: args.summary,
          ...(args.draft_version !== undefined ? { draftVersion: args.draft_version } : {}),
          ...(Array.isArray(args.issues) ? { issues: args.issues } : {}),
        });
        if (outcome.error) return outcome.error;
        if (args.task_id) {
          try {
            let task = null;
            try {
              task = ctx.agentTeams.getTask(agent, args.task_id);
            } catch {
              task = null;
            }
            if (task && task.status !== "completed")
              await ctx.agentTeams.updateTask(agent, {
                taskId: args.task_id,
                expectedRevision: task.revision,
                action: "complete",
              });
          } catch {
            // 审查已落库即可
          }
        }
        return outcome.result;
      },
    }),
    defineTool({
      name: "research_register_approach",
      description:
        "登记路线和方法族：同义的路线不会新开一条；卡住了就标阻塞并写缺口；要重开一条阻塞路线必须写明新机制。",
      parameters: {
        title: { type: "string", required: true, description: "路线名。" },
        idea: { type: "string", description: "这条路线怎么做。" },
        approach_family: { type: "string", description: "方法族，同义判断看它。" },
        route_id: { type: "string", description: "更新已有路线时填它的 id。" },
        tags: { type: "array", items: { type: "string" } },
        state: { type: "string", enum: ["active", "blocked", "stopped", "reopened", "merged"] },
        gap: { type: "string", description: "当前缺口。" },
        blocked_reason: { type: "string", description: "卡在哪（标阻塞时要写）。" },
        reopen_reason: { type: "string", description: "重开的新机制（重开时要写）。" },
      },
      timeoutMs: 30_000,
      async execute(args) {
        const outcome = await call("swarm", "approach", {
          ...(args.route_id ? { routeId: args.route_id } : {}),
          title: args.title,
          idea: args.idea ?? "",
          approachFamily: args.approach_family ?? args.title,
          tags: args.tags ?? [],
          ...(args.state ? { state: args.state } : {}),
          ...(args.gap ? { gap: args.gap } : {}),
          ...(args.blocked_reason ? { blockedReason: args.blocked_reason } : {}),
          ...(args.reopen_reason ? { reopenReason: args.reopen_reason } : {}),
        });
        return outcome.error ?? outcome.result;
      },
    }),
  ];
}

/** 目录读写工具：研究员只在自己目录；反驳/核实读整个 team/ 但只写自己目录。 */
export function filesTool(root, memberName, readOnly, report, options = {}) {
  const readRoot = options.readRoot ?? root;
  const role = options.role ?? "researcher";
  return defineTool({
    name: "research_files",
    description:
      role === "critic" || role === "verifier"
        ? "读：整个 team/ 目录（各研究员的交付都能读，这是审查需要的）；写：只写自己的目录。"
        : readOnly
          ? "在团队的 team/ 目录里列目录或读文件（别人写的东西只能读）。"
          : "在属于你自己的研究子目录里列、读、写文件。只能碰这个目录里的路径。",
    parameters: {
      op: { type: "string", required: true, enum: ["list", "read", "write"] },
      path: { type: "string", description: "相对自己目录的路径；列目录可以不写。" },
      text: { type: "string", description: "write 时写入的内容。" },
    },
    timeoutMs: 30_000,
    async execute(args) {
      try {
        // 队员常把路径写成「自己的名字/文件」（像 team 相对路径）：剥掉这一层，
        // 它的根本来就是 team/<名字>/。
        let rel = typeof args.path === "string" ? args.path.replace(/^(\.\/)+/, "") : args.path;
        if (typeof rel === "string" && rel.startsWith(memberName + "/"))
          rel = rel.slice(memberName.length + 1);
        const path2 = rel;
        switch (args.op) {
          case "list": {
            const target = path2 ? await resolveInside(readRoot, path2) : { target: readRoot };
            const entries = await readdir(target.target, { withFileTypes: true }).catch((error) => {
              // 目录还没建过就当空的：第一次看自己目录不该报错。
              if (error?.code === "ENOENT") return [];
              throw error;
            });
            return {
              path: path2 ?? ".",
              entries: entries.slice(0, 200).map((entry) => ({
                name: entry.name,
                kind: entry.isDirectory() ? "dir" : "file",
              })),
            };
          }
          case "read": {
            const resolved = await resolveInside(readRoot, path2 ?? "");
            const info = await stat(resolved.target);
            if (!info.isFile()) return { error: { code: "NOT_A_FILE", message: "这不是文件。" } };
            if (info.size > MAX_FILE_BYTES)
              return { error: { code: "TOO_LARGE", message: "文件太大，读不了。" } };
            const text = await readFile(resolved.target, "utf8");
            return { path: path2, text: text.slice(0, MAX_FILE_BYTES) };
          }
          case "write": {
            if (readOnly)
              return { error: { code: "READ_ONLY", message: "负责人这档只读团队目录。" } };
            if (typeof args.text !== "string")
              return { error: { code: "TEXT_REQUIRED", message: "要写什么？" } };
            const resolved = await resolveInside(root, path2 ?? "");
            await mkdir(dirname(resolved.target), { recursive: true });
            const { createHash } = await import("node:crypto");
            const versionRoot = join(
              resolved.base,
              ".versions",
              String(path2 ?? "file").replace(/[^A-Za-z0-9._/-]/g, "_"),
            );
            const previous = await readFile(resolved.target, "utf8").catch(() => null);
            let version = 1;
            if (previous !== null) {
              const existing = await readdir(versionRoot).catch(() => []);
              const numbers = existing
                .map((name) => /^v(\d+)\.txt$/.exec(name)?.[1])
                .filter(Boolean)
                .map(Number);
              if (!numbers.length) {
                await mkdir(versionRoot, { recursive: true });
                await writeFile(join(versionRoot, "v1.txt"), previous, { mode: 0o600 });
                numbers.push(1);
              }
              version = Math.max(...numbers, 0) + 1;
              await mkdir(versionRoot, { recursive: true });
              await writeFile(join(versionRoot, `v${version}.txt`), args.text.slice(0, MAX_FILE_BYTES), {
                mode: 0o600,
              });
            } else {
              version = 1;
              await mkdir(versionRoot, { recursive: true });
              await writeFile(join(versionRoot, "v1.txt"), args.text.slice(0, MAX_FILE_BYTES), {
                mode: 0o600,
              });
            }
            const contentBytes = Buffer.from(args.text.slice(0, MAX_FILE_BYTES), "utf8");
            const digest = createHash("sha256").update(contentBytes).digest("hex");
            await writeFile(resolved.target, contentBytes, {
              mode: 0o600,
            });
            const relativeKey = `${memberName}/${String(path2 ?? "")}`;
            await report(memberName, {
              kind: "output",
              text: `写了自己的记录：${path2}（v${version}，相对键 ${relativeKey}，sha256=${digest}，${contentBytes.length} 字节）`,
            });
            return {
              path: path2,
              bytes: contentBytes.length,
              sha256: digest,
              relativeKey,
              version,
            };
          }
          default:
            return { error: { code: "OP_UNSUPPORTED", message: "只支持 list / read / write。" } };
        }
      } catch (error) {
        const code = String(error?.message ?? error);
        const missing = /^ENOENT/.test(code);
        return {
          error: {
            code: code.startsWith("PATH_") ? code : missing ? "NOT_FOUND" : "FILES_FAILED",
            message: missing
              ? "这个路径还不存在：先写再读。你自己的目录是 team/<你的名字>/，用相对路径就行。"
              : code === "PATH_OUTSIDE_SCOPE"
                ? "这个路径在你自己的目录外面，不能读写。"
                : `没有成功：${code.slice(0, 200)}`,
          },
        };
      }
    },
  });
}
