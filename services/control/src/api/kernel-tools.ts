import type { Hono } from "hono";
import type pg from "pg";
import sharp from "sharp";
import { createHash, randomUUID } from "node:crypto";
import { canonical } from "../api/context";
import { ApiFailure } from "../api/errors";
import { creativeToolManifest } from "../creative/assistant-session";
import { runCreativeTool } from "../creative/tool-bridge";
import { paperHandle } from "../mcp/papers";
import { announceDossierChanged, nameFromPaper, publishAccountEvent } from "../dossier/service";
import { applyOps, loadPlan, readPlan, stopCenter, weatherView, type OpsOutcome } from "../explore/service";
import { createProfile, deleteProfile, listProfiles, updateProfile } from "../explore/profiles";
import { addWebRef, fetchWebRef, listRefs, readRefImage, removeRef, updateRefBinding, type ExploreStorage, type WeatherLikeTransport } from "../explore/refs";
import { detectLinkReaderStatus, readExploreLink, searchSocialPosts } from "../explore/link-reader";
import type { ExploreSwarmBridge } from "./delegation-api";
import { reviewTool, REVIEW_TOOLS } from "../explore/review-tools";
import { cameraPointOf, computeStopLight2For, loadScene } from "../explore/light-job";
import type { PhotoStore } from "../explore/photo-store";
import type { PhotoReader } from "../explore/photo-reader";
import { drivingRoute, multiStopRoute, searchPlaces, stopPoint, transitRoute, walkingRoute } from "../explore/providers";
import { computeStopLight } from "../explore/terrain";
import { planUsage } from "../explore/usage";
import { prepareBook, type BookPlan } from "../explore/book-job";
import { userSaidClearly } from "../explore/authorize";
import { sunAtWindow, sunDay } from "../explore/sun";
import { localDayOf } from "../explore/weather";
import { OpsBody } from "../explore/schema";
import type { Basemap, Op, Viewport } from "@reinlab/contracts";
import { publishCamera, publishOps } from "./explore-api";
import {
  attachCourse,
  createDossier,
  detachArtifact,
  getDossier,
  listArtifacts,
  listDossiers,
  requestDelete,
  setArchived,
  updateDossier,
} from "../dossier/service";

/**
 * 两种入口（远程 fetch / 工作区 register）共用的「论文入档成功」处理：
 * 按第 6 节补名、写一条真实操作记录、更新档案最近活动。
 */
async function afterPaperRegistered(
  client: pg.PoolClient,
  call: KernelToolCall,
  result: Record<string, unknown>,
) {
  const renamed = await nameFromPaper(client, call.account, call.dossier).catch(() => null);
  const title =
    String(
      (result?.viewMetadata as any)?.title ?? (result?.title as string) ?? renamed ?? "",
    ).slice(0, 120) || "这篇论文";
  await client.query(
    "update dossier set last_activity_at=now(), version=version+1 where account_id=$1 and id=$2",
    [call.account, call.dossier],
  );
  // 改名/入档要立刻反映到页面头部与列表，不要求用户重新打开。
  await announceDossierChanged(client, call.account, call.dossier, "artifacts").catch(() => {});
  await client.query(
    `insert into event(account_id,dossier_id,run_id,kind,action,payload,dedupe_key)
     values($1,$2,$3,'user_op','attach',$4,$5) on conflict do nothing`,
    [
      call.account,
      call.dossier,
      call.run,
      JSON.stringify({
        id: randomUUID(),
        at: new Date().toISOString(),
        dossierId: call.dossier,
        actor: "agent",
        via: "agent",
        action: "attach",
        text: `助手把《${title}》正式入档`,
      }),
      "paper-registered:" + String(result?.assetId ?? randomUUID()),
    ],
  );
}

/** 第 7 节：把档案工具映射到服务函数。结果里带 open，Agent 坞据此渲染可点卡片。 */
async function dossierTool(
  client: any,
  input: { account: string; dossier: string; tool: string; args: Record<string, unknown> },
) {
  const a = input.args ?? {};
  const dossierId = typeof a.dossierId === "string" ? a.dossierId : input.dossier;
  switch (input.tool) {
    case "list": {
      const found = await listDossiers(client, input.account, {
        bench: typeof a.bench === "string" ? a.bench : undefined,
        q: typeof a.q === "string" ? a.q : undefined,
        view: typeof a.view === "string" ? a.view : undefined,
      });
      // 多个匹配原样返回，由模型自己决定怎么问用户。
      return {
        items: found.items.map((d: any) => ({
          id: d.id,
          title: d.title,
          bench: d.bench,
          lifecycle: d.lifecycle,
          work: d.work,
          artifacts: d.artifacts.total,
          open: { to: "dossier", dossierId: d.id },
        })),
      };
    }
    case "get": {
      const d = await getDossier(client, input.account, dossierId);
      const arts = await listArtifacts(client, input.account, dossierId);
      return { ...d, artifacts: arts.items, open: { to: "dossier", dossierId: d.id } };
    }
    case "create":
      return createDossier(
        client,
        input.account,
        { bench: a.bench, kind: a.kind, title: a.title, intent: a.intent },
        "agent",
      );
    case "update":
      return updateDossier(
        client,
        input.account,
        dossierId,
        { baseVersion: a.baseVersion, title: a.title, intent: a.intent, lifecycle: a.lifecycle },
        "agent",
      );
    case "archive":
      return setArchived(client, input.account, dossierId, true, "agent", input.dossier);
    case "unarchive":
      return setArchived(client, input.account, dossierId, false, "agent", input.dossier);
    case "delete":
      // 只返回确认卡，不直接删。
      return requestDelete(client, input.account, dossierId, "agent", input.dossier);
    case "attach_course": {
      const courseId = String(a.courseId ?? "");
      if (!courseId) throw new ApiFailure("INVALID_INPUT", 400, "需要课程 id。");
      return attachCourse(client, input.account, dossierId, courseId, String(a.title ?? "课程"));
    }
    case "detach": {
      await detachArtifact(client, input.account, dossierId, String(a.artifactId ?? ""));
      return { removed: true };
    }
    default:
      throw new ApiFailure("KERNEL_TOOL_DENIED", 403, "没有这个档案工具。");
  }
}
import type { Database } from "../db/database";
import type { KernelAuth } from "../kernel/auth";
import {
  consumeApproval,
  decideApproval,
  effectKeyOf,
  requestApproval,
  type ApprovalCard,
} from "../run/approval";

/** Reading tools the kernel may call. Nothing else is forwarded. */
export const KERNEL_TOOLS: Record<string, string[]> = {
  papers: ["search", "fetch", "pages", "register"],
  // 群研共用只读感知：宿主留档、CAS 精读与真实 provider 回执；绝不授予 explore.ops 等外部写权限。
  sensing: [
    "web_search",
    "social_search",
    "paper_search",
    "web_fetch",
    "web_fetch_batch",
    "read_link",
    "doc_section",
    "doc_grep",
    "geo_places",
    "geo_route",
    "weather",
    "probe_asset",
  ],
  cards: ["card.layer", "card.finding", "clarify.question"],
  // 课程台最小能力：提交一份学习计划并入档。计划确认与入档是同一次批准。
  courses: ["plan"],
  // 群研：负责人交计划；队员把可见工作记录报上来（记录里不含推理原文）；
  // meta 是插件在建任务、建成员时登记的研究语义（路线、父任务、角色、显示名）。
  // MVP-2：submit 交结论/证据/留言，query 增量读黑板，approach 登记路线。
  // MVP-3：review 是反驳/核实的审查入口。
  // v2：probe / deliver 是资产探针与结构化契约交付的静态路由占位（本批返回 501）。
  swarm: [
    "plan",
    "log",
    "status",
    "meta",
    "submit",
    "query",
    "approach",
    "review",
    "review_delivery",
    "narrative",
    "coverage",
    "probe",
    "deliver",
  ],
  // 探索台的计划与画布：和页面调同一组服务函数，只是 via='agent'。
  explore: [
    "get",
    "ops",
    // 回顾：列组、看片、标推荐、对照、游记、经验提案（第二版第 3 批）。
    "photos",
    "photo_contact_sheet",
    "photo_view",
    "photo_mark",
    "field_events",
    "compare",
    "travelogue",
    "experience",
    "view",
    "undo",
    "weather",
    "sun",
    "profiles",
    "profile_write",
    "refs",
    "usage",
    "book",
    "ref_add",
    "ref_view",
    "ref_remove",
    "read_link",
    "social_search",
    "link_status",
    "swarm_delegate",
    "places",
    "route",
    "light",
    "scene",
    "pending",
  ],
  // 侧边 Agent 的档案工具：和页面调同一组服务函数，只是 via='agent'。
  dossiers: [
    "list",
    "get",
    "create",
    "update",
    "archive",
    "unarchive",
    "delete",
    "attach_course",
    "detach",
  ],
};

/** One turn must not call tools forever: the budget page already promises a step cap. */
/**
 * 一轮的工具调用上限。规划一条一天的路线常常要先查地点、天气、太阳、路线，
 * 40 次会在第一轮就用满（实测因此只落下 1 个点）；80 够一整轮，又不至于无限转。
 *
 * 只对探索这类「一个模型一轮」的会话有效。群研一回合里有 6 名成员并行干活，
 * 这个计数是把全队合起来数的——研究员刚把材料读完就被挡住，连「交结论」这个
 * 收尾动作都交不上去（MVP-2 验收里 0 条结论）。群研整体不受它限制，
 * 研究工具也永远放行：WORKFLOW 第 9 条是「不给模型规定次数上限」。
 */
const MAX_TOOL_CALLS = 80;

/** 收尾类工具：任何情况下都别再拿次数上限挡它（挡了就等于让人白干一轮）。 */
const ALWAYS_ALLOWED_TOOLS = new Set([
  "swarm.submit",
  "swarm.review",
  "swarm.review_delivery",
  "swarm.approach",
  "swarm.query",
  "swarm.plan",
  "swarm.status",
  "swarm.meta",
  "swarm.log",
  "swarm.narrative",
  "swarm.coverage",
  "swarm.probe",
  "swarm.deliver",
  // 软水位后仍开放的本地 CAS/字节精读与成员的收尾动作。
  "sensing.doc_section",
  "sensing.doc_grep",
  "sensing.probe_asset",
]);

/** Actions that need the user's one-shot approval before they run. */
const APPROVAL_REQUIRED = new Set(["papers.fetch", "papers.register"]);

/** Tools that are really a question to the user, not a business write. */
const ASKS_THE_USER = new Set(["cards.clarify.question"]);

/** 正式入档类动作：一份学习计划可以用同一次批准既确认又入档。 */
const PLAN_CAPABILITY = "courses.plan";

export type KernelToolCall = {
  account: string;
  dossier: string;
  run: string;
  server: string;
  tool: string;
  args: Record<string, unknown>;
  /** 由 /kernel/tool 核验（成员令牌优先，否则查 swarm_meta/DSH 登记）后的成员上下文。 */
  member?: string;
  role?: string;
  routeId?: string | null;
  taskId?: string | null;
  sessionId?: string | null;
};

export type KernelToolDependencies = {
  auth: KernelAuth;
  db: Database;
  /** 创作台三助手的工具桥（creative.* 由控制面既有 runTool 执行）。 */
  creativeTools?: import("../creative/tool-bridge").CreativeBridgeDeps;
  now: () => number;
  /**
   * 把用户排队的插话送进这一轮：返回要并进工具结果的字段（没有就是 null）。
   * 放在这里是因为工具的返回就是模型的「下一步输入」，不另起回合。
   */
  swarmInbox?: (
    call: KernelToolCall,
    result: Record<string, unknown>,
  ) => Promise<Record<string, unknown> | null>;
  /** 研究插件来取排给某个成员的待送用户消息（步骤边界投递用）。 */
  inboxFor?: (input: { account: string; run: string; member: string }) => Promise<
    { id: string; text: string }[]
  >;
  /** 生成计划书（由控制面注入：需要文件存放与字体）。 */
  bookEngine?: (account: string, dossier: string, plan: import("../explore/book-job").BookPlan) => void;
  /** 网图入档要存副本；没有就只记来源。 */
  exploreStorage?: ExploreStorage;
  /** 照片原图与派生图（回顾看片要用）。 */
  photoStore?: PhotoStore;
  /** 读图模型通道（回顾看片）；没有就只给统计提示，不假装看过。 */
  photoReader?: PhotoReader;
  /** 看图计价的峰值费率。 */
  reviewPricing?: { inputPerMillion: number; outputPerMillion: number };
  /** 探索台跨台委托群研桥（启动与查询，同页面「+ 群研找机位」一致）。 */
  exploreSwarm?: ExploreSwarmBridge;
  /** 建筑场景 + 双位置受光（B4）的取数通道与缓存。 */
  lightOptions?: import("../explore/light-job").LightJobOptions;
  /** 抓取通道：缺省用真实 fetch。 */
  refTransport?: WeatherLikeTransport;
  /** 共享感知总线注入（由 createApp 可选透传；实际路由在 kernel/dispatch.ts）。 */
  sensing?: import("../kernel/dispatch").SensingRuntimeSource;
  /** Executes an allowed tool against the business layer. */
  dispatch: (call: KernelToolCall) => Promise<unknown>;
};

type KernelMemberBinding = {
  member: string;
  role: string;
  routeId: string | null;
  taskId: string | null;
  sessionId: string | null;
};

const MEMBER_ROLES = new Set(["lead", "researcher", "critic", "verifier", "reviewer"]);
const LEAD_ONLY_SWARM_TOOLS = new Set(["coverage", "status", "narrative", "deliver"]);

const firstNonEmpty = (...values: unknown[]): string | undefined => {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return undefined;
};

const recordOf = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/**
 * 成员身份绑定（PRD §3）：run token 只标识 (account, dossier, run)。
 * - 提供了成员作用域令牌（主令牌或 x-kernel-member-token / body.memberToken）时优先认凭证；
 * - 否则从该 run 的 swarm_meta 成员登记 / DSH 会话登记核验成员、角色与路线，
 *   绝不盲信 args.member / args.role / args.routeId 自报。
 */
async function resolveKernelMember(
  client: pg.PoolClient,
  auth: KernelAuth,
  claims: {
    account: string;
    dossier: string;
    run: string;
    member?: string;
    role?: string;
    routeId?: string | null;
    taskId?: string | null;
    sessionId?: string | null;
  },
  input: {
    server: string;
    tool: string;
    args: Record<string, unknown>;
    body: Record<string, unknown>;
    memberToken?: string;
    now: number;
  },
): Promise<KernelMemberBinding | null> {
  const { server, tool, args, body, now } = input;
  const runInfo = (
    await client.query(
      `select r.mode, s.lead_session
         from run r
         left join swarm_run s on s.account_id=r.account_id and s.run_id=r.id
        where r.id=$1 and r.account_id=$2`,
      [claims.run, claims.account],
    )
  ).rows[0] as { mode?: string; lead_session?: string | null } | undefined;
  const isSwarmRun = runInfo?.mode === "swarm" || Boolean(runInfo?.lead_session);

  const requestedMember = firstNonEmpty(
    args.member,
    args.memberId,
    args.member_id,
    body.member,
  );

  // 1) 成员作用域令牌优先。
  let scoped: (typeof claims & { member: string; role: string }) | undefined;
  if (auth.hasMemberScope(claims as never)) scoped = claims as never;
  const secondaryToken = firstNonEmpty(input.memberToken, body.memberToken, body.member_token);
  if (secondaryToken) {
    let verified;
    try {
      verified = auth.verify(secondaryToken, now);
    } catch {
      throw new ApiFailure("KERNEL_MEMBER_TOKEN_INVALID", 401, "成员绑定令牌无效。");
    }
    if (
      verified.account !== claims.account ||
      verified.dossier !== claims.dossier ||
      verified.run !== claims.run
    )
      throw new ApiFailure("KERNEL_MEMBER_TOKEN_INVALID", 401, "成员绑定令牌与运行令牌不一致。");
    if (!auth.hasMemberScope(verified))
      throw new ApiFailure("KERNEL_MEMBER_TOKEN_INVALID", 401, "提供的令牌不含成员作用域。");
    scoped = verified;
  }
  if (scoped) {
    const binding: KernelMemberBinding = {
      member: scoped.member,
      role: scoped.role,
      routeId: scoped.routeId ?? null,
      taskId:
        scoped.taskId ??
        firstNonEmpty(args.taskId, args.task_id, body.taskId, body.task_id) ??
        null,
      sessionId:
        scoped.sessionId ??
        firstNonEmpty(args.sessionId, args.session_id, body.sessionId, body.session_id) ??
        null,
    };
    if (server === "swarm" || server === "sensing") {
      args.member = binding.member;
      delete args.memberId;
      delete args.member_id;
    }
    const isSwarmQuery = server === "swarm" && tool === "query";
    if (binding.role !== "lead" && !isSwarmQuery) {
      delete args.role;
      const providedRoute = firstNonEmpty(args.routeId, args.route_id);
      if (providedRoute && binding.routeId && providedRoute !== binding.routeId)
        throw new ApiFailure("KERNEL_ROUTE_FORBIDDEN", 403, "不能越过已绑定成员所在路线。");
      if (binding.routeId) {
        args.routeId = binding.routeId;
        delete args.route_id;
      } else {
        delete args.routeId;
        delete args.route_id;
      }
    } else if (binding.role !== "lead") {
      delete args.role;
    }
    return binding;
  }

  if (server !== "swarm" && server !== "sensing") return null;
  if (requestedMember === undefined && server === "swarm") return null;

  // 2) 无成员凭证：按控制面已登记的成员/路线表核验。
  if (requestedMember === undefined || requestedMember === "lead") {
    if (requestedMember === undefined && server === "swarm" && !isSwarmRun) return null;
    const providedSession = firstNonEmpty(
      args.sessionId,
      args.session_id,
      body.sessionId,
      body.session_id,
    );
    if (
      providedSession &&
      runInfo?.lead_session &&
      providedSession !== runInfo.lead_session
    )
      throw new ApiFailure(
        "KERNEL_MEMBER_SESSION_MISMATCH",
        403,
        "会话与负责人登记不一致。",
      );
    const binding: KernelMemberBinding = {
      member: "lead",
      role: "lead",
      routeId: null,
      taskId: firstNonEmpty(args.taskId, args.task_id, body.taskId, body.task_id) ?? null,
      sessionId: runInfo?.lead_session ?? providedSession ?? null,
    };
    if (server === "swarm" || server === "sensing") args.member = "lead";
    return binding;
  }

  const meta = (
    await client.query(
      "select data from swarm_meta where account_id=$1 and run_id=$2 and kind='member' and ref_id=$3",
      [claims.account, claims.run, requestedMember],
    )
  ).rows[0]?.data as Record<string, unknown> | undefined;
  if (!meta)
    throw new ApiFailure(
      "KERNEL_MEMBER_NOT_REGISTERED",
      403,
      `成员「${requestedMember}」未在本运行登记，不能自报身份。`,
    );
  const role =
    typeof meta.role === "string" && MEMBER_ROLES.has(meta.role) ? meta.role : "researcher";
  let routeId =
    firstNonEmpty(meta.routeId, meta.route_id) ??
    null;
  const taskId =
    firstNonEmpty(args.taskId, args.task_id, body.taskId, body.task_id) ?? null;
  if (!routeId && taskId) {
    const taskMeta = (
      await client.query(
        "select data from swarm_meta where account_id=$1 and run_id=$2 and kind='task' and ref_id=$3",
        [claims.account, claims.run, taskId],
      )
    ).rows[0]?.data as Record<string, unknown> | undefined;
    routeId = firstNonEmpty(taskMeta?.routeId, taskMeta?.route_id) ?? null;
  }
  const knownSession = firstNonEmpty(meta.sessionId, meta.session_id);
  const providedSession = firstNonEmpty(
    args.sessionId,
    args.session_id,
    body.sessionId,
    body.session_id,
  );
  if (providedSession && knownSession && providedSession !== knownSession)
    throw new ApiFailure(
      "KERNEL_MEMBER_SESSION_MISMATCH",
      403,
      "会话与登记的成员身份不一致。",
    );
  const binding: KernelMemberBinding = {
    member: requestedMember,
    role,
    routeId,
    taskId,
    sessionId: knownSession ?? providedSession ?? null,
  };
  args.member = binding.member;
  delete args.memberId;
  delete args.member_id;
  delete args.role;
  const isSwarmQuery = server === "swarm" && tool === "query";
  if (role !== "lead" && !isSwarmQuery) {
    const providedRoute = firstNonEmpty(args.routeId, args.route_id);
    if (providedRoute && routeId && providedRoute !== routeId)
      throw new ApiFailure("KERNEL_ROUTE_FORBIDDEN", 403, "不能越过已登记成员所在路线。");
    if (routeId) {
      args.routeId = routeId;
      delete args.route_id;
    } else {
      delete args.routeId;
      delete args.route_id;
    }
  }
  return binding;
}

const argsHash = (call: KernelToolCall) =>
  createHash("sha256").update(canonical({ server: call.server, tool: call.tool, args: call.args })).digest("hex");

const tokenOf = (request: Request) => {
  const key = request.headers.get("x-api-key");
  if (key) return key.trim();
  return request.headers.get("authorization")?.match(/^Bearer (\S+)$/)?.[1];
};

/**
 * Kernel tool gateway used by the reading plugin.
 *
 * One approval card per concrete action: `papers.fetch` asks only when the
 * dossier has no asset for that paper yet, a repeat call after approval returns
 * the existing asset instead of downloading again, and a rejection stops the
 * run without a download.
 */
export function registerKernelTools(
  app: Hono<any>,
  dependencies: KernelToolDependencies,
) {
  const authenticate = (request: Request) => {
    try {
      return dependencies.auth.verify(tokenOf(request), dependencies.now());
    } catch {
      throw new ApiFailure("KERNEL_TOKEN_INVALID", 401, "运行令牌缺失或无效。");
    }
  };

  /**
   * 研究插件在步骤边界来取「排给自己的待送用户消息」（B14 next-step）。
   * 只读、不改状态：真正送达以会话里出现这条 user/message 为准。
   */
  app.post("/kernel/inbox", async (c) => {
    const claims = authenticate(c.req.raw);
    const body = (await c.req.json().catch(() => ({}))) as { member?: unknown };
    const member = dependencies.auth.hasMemberScope(claims)
      ? claims.member
      : typeof body.member === "string"
        ? body.member.trim()
        : "";
    if (!member) return c.json({ messages: [] });
    if (!dependencies.inboxFor) return c.json({ messages: [] });
    const messages = await dependencies.inboxFor({
      account: claims.account,
      run: claims.run,
      member,
    });
    return c.json({ messages });
  });

  app.get("/kernel/creative/tools", (c) => {
    const claims = authenticate(c.req.raw);
    const wantedRole = c.req.query("role");
    const role =
      wantedRole === "companion" ? "companion" : wantedRole === "writer" ? "writer" : wantedRole === "director" ? "director" : "advisor";
    return c.json({ role, tools: creativeToolManifest(role) });
  });

  app.post("/kernel/tool", async (c) => {
    const claims = authenticate(c.req.raw);
    const body = (await c.req.json().catch(() => ({}))) as {
      server?: unknown;
      tool?: unknown;
      args?: unknown;
      approvalId?: unknown;
      member?: unknown;
      memberToken?: unknown;
      member_token?: unknown;
      sessionId?: unknown;
      session_id?: unknown;
      taskId?: unknown;
      task_id?: unknown;
    };
    if (typeof body.server !== "string" || typeof body.tool !== "string")
      throw new ApiFailure("KERNEL_TOOL_DENIED", 403, "该工具不在精读范围。");
    if (body.server === "creative") {
      if (!dependencies.creativeTools)
        throw new ApiFailure("CREATIVE_TOOL_UNAVAILABLE", 503, "创作台工具桥未就绪。");
      const claims = authenticate(c.req.raw);
      const roleRow = await dependencies.db.withAccount(claims.account, async (client) =>
        (await client.query<{ role: string }>("select input->>'role' role from run where account_id=$1 and id=$2", [claims.account, claims.run])).rows[0],
      );
      const role =
        roleRow?.role === "companion"
          ? "companion"
          : roleRow?.role === "writer"
            ? "writer"
            : roleRow?.role === "director"
              ? "director"
              : "advisor";
      const allowed = new Set(creativeToolManifest(role).map((tool) => tool.name));
      if (!allowed.has(body.tool)) throw new ApiFailure("KERNEL_TOOL_DENIED", 403, "该工具不在这个角色的范围。");
      const args = body.args && typeof body.args === "object" && !Array.isArray(body.args) ? (body.args as Record<string, unknown>) : {};
      const result = await runCreativeTool(dependencies.creativeTools, claims, {
        id: `call_${randomUUID()}`,
        name: body.tool,
        input: args,
      });
      return c.json({ result });
    }
    if (!KERNEL_TOOLS[body.server]?.includes(body.tool))
      throw new ApiFailure("KERNEL_TOOL_DENIED", 403, "该工具不在精读范围。");
    const args =
      body.args && typeof body.args === "object" && !Array.isArray(body.args)
        ? (body.args as Record<string, unknown>)
        : {};
    if (body.server === "papers" && body.tool === "register") {
      args.path = args.path ?? args.filePath;
      delete args.filePath;
    }
    const call: KernelToolCall = {
      account: claims.account,
      dossier: claims.dossier,
      run: claims.run,
      server: body.server,
      tool: body.tool,
      args,
    };
    const capability = `${body.server}.${body.tool}`;
    const bearerToken = c.req
      .header("authorization")
      ?.match(/^Bearer\s+(\S+)$/)?.[1];
    const primaryToken = tokenOf(c.req.raw);
    const headerMemberToken =
      c.req.header("x-kernel-member-token") ??
      c.req.header("x-member-token") ??
      c.req.header("x-reinlab-member-token") ??
      (bearerToken && bearerToken !== primaryToken ? bearerToken : undefined);

    try {
      // 群研与只读感知工具自身会发起独立的 DB 事务与外部网络请求：绝不能外层包一层长事务再嵌套
      // dispatch（并发超过 pg.Pool max 时会导致 100% 连接池死锁），仅在短只读快照里核验成员身份即释放连接。
      if (body.server === "swarm" || body.server === "sensing") {
        await dependencies.db.withAccountSnapshot(claims.account, async (client) => {
          const needsRunMode = !ALWAYS_ALLOWED_TOOLS.has(capability) && !capability.startsWith("swarm.");
          const runMode = needsRunMode
            ? ((
                await client.query(
                  "select mode from run where account_id=$1 and id=$2",
                  [claims.account, claims.run],
                )
              ).rows[0]?.mode as string | undefined)
            : undefined;
          if (!ALWAYS_ALLOWED_TOOLS.has(capability) && !capability.startsWith("swarm.") && runMode !== "swarm") {
            const used = Number(
              (
                await client.query(
                  `select count(*)::int n from event e
                    where e.run_id=$1 and e.action='tool/call'
                      and e.at >= coalesce(
                        (select max(t.started_at) from dsh_turn t where t.run_id=$1),
                        '-infinity'::timestamptz)`,
                  [claims.run],
                )
              ).rows[0]?.n ?? 0,
            );
            if (used >= MAX_TOOL_CALLS)
              throw new ApiFailure(
                "TOOL_CALL_LIMIT",
                409,
                `这一轮已经调用工具 ${used} 次（上限 ${MAX_TOOL_CALLS}），先把已经拿到的内容收尾。`,
              );
          }
          const explicitProbeMember = firstNonEmpty(
            args.member,
            args.memberId,
            args.member_id,
          );
          const hasScopedProbeCredential =
            Boolean(
              headerMemberToken ||
                firstNonEmpty(body.memberToken, body.member_token),
            ) || dependencies.auth.hasMemberScope(claims as never);
          const memberBinding = await resolveKernelMember(client, dependencies.auth, claims, {
            server: String(body.server),
            tool: String(body.tool),
            args,
            body: body as Record<string, unknown>,
            ...(headerMemberToken ? { memberToken: headerMemberToken } : {}),
            now: dependencies.now(),
          });
          if (memberBinding) {
            call.member = memberBinding.member;
            call.role = memberBinding.role;
            call.routeId = memberBinding.routeId;
            call.taskId = memberBinding.taskId;
            call.sessionId = memberBinding.sessionId;
          }
          if (
            body.server === "swarm" &&
            LEAD_ONLY_SWARM_TOOLS.has(String(body.tool)) &&
            (!memberBinding || memberBinding.role !== "lead")
          )
            throw new ApiFailure(
              "KERNEL_LEAD_ONLY",
              403,
              "群研全局视图与决策工具只给已核验的 Lead，不能省略成员身份默认提权。",
            );
          if (
            (body.server === "sensing" && body.tool === "probe_asset") ||
            (body.server === "swarm" && body.tool === "probe")
          ) {
            if (!memberBinding || (!explicitProbeMember && !hasScopedProbeCredential))
              throw new ApiFailure(
                "KERNEL_MEMBER_REQUIRED",
                403,
                "探针调用必须带已核验的成员身份与路线绑定。",
              );
          }
        });
        let result = (await dependencies.dispatch(call)) as Record<string, unknown>;
        if (dependencies.swarmInbox) {
          const delivered = await dependencies.swarmInbox(call, result).catch(() => null);
          if (delivered) result = { ...result, ...delivered };
        }
        return c.json({ result });
      }
      // 事务提交之后再推事件：页面不能先看到还没生效的东西。
      let settled: ExploreSettlement | null = null;
      const response = await dependencies.db.withAccount(claims.account, async (client) => {
        // 单轮工具调用上限：按「当前这一轮」计数。审批后续接是同一个 run 的新 dsh_turn，
        // 要从它开始重新计，否则批准过的动作会被上一轮用掉的次数挡住。
        // 群研一回合里全体成员一起干，这个数没有意义（也不该给模型规定次数），整条运行放行。
        const needsRunMode =
          body.server === "explore" ||
          (!ALWAYS_ALLOWED_TOOLS.has(capability) && !capability.startsWith("swarm."));
        const runMode = needsRunMode
          ? ((
              await client.query(
                "select mode from run where account_id=$1 and id=$2",
                [claims.account, claims.run],
              )
            ).rows[0]?.mode as string | undefined)
          : undefined;
        // PRD §3：群研共享的是只读感知（sensing.*），不授予探索台的 explore_ops 等写权限。
        if (runMode === "swarm" && body.server === "explore")
          throw new ApiFailure(
            "KERNEL_TOOL_DENIED",
            403,
            "群研运行不授予探索台工具（explore.*）的写权限；只读感知走 sensing.*。",
          );
        if (!ALWAYS_ALLOWED_TOOLS.has(capability) && !capability.startsWith("swarm.")) {
          if (runMode !== "swarm") {
            const used = Number(
              (
                await client.query(
                  `select count(*)::int n from event e
                    where e.run_id=$1 and e.action='tool/call'
                      and e.at >= coalesce(
                        (select max(t.started_at) from dsh_turn t where t.run_id=$1),
                        '-infinity'::timestamptz)`,
                  [claims.run],
                )
              ).rows[0]?.n ?? 0,
            );
            if (used >= MAX_TOOL_CALLS)
              throw new ApiFailure(
                "TOOL_CALL_LIMIT",
                409,
                `这一轮已经调用工具 ${used} 次（上限 ${MAX_TOOL_CALLS}），先把已经拿到的内容收尾。`,
              );
          }
        }
        // 探针入口要求调用方显式带成员；在 resolveKernelMember 回填默认 lead 之前先留住原值。
        const explicitProbeMember = firstNonEmpty(
          args.member,
          args.memberId,
          args.member_id,
        );
        const hasScopedProbeCredential =
          Boolean(
            headerMemberToken ||
              firstNonEmpty(body.memberToken, body.member_token),
          ) || dependencies.auth.hasMemberScope(claims as never);
        // 成员身份与路线：凭证优先，否则按 swarm_meta / DSH 会话登记核验，绝不信任 args 自报。
        const memberBinding = await resolveKernelMember(client, dependencies.auth, claims, {
          server: String(body.server),
          tool: String(body.tool),
          args,
          body: body as Record<string, unknown>,
          ...(headerMemberToken ? { memberToken: headerMemberToken } : {}),
          now: dependencies.now(),
        });
        if (memberBinding) {
          call.member = memberBinding.member;
          call.role = memberBinding.role;
          call.routeId = memberBinding.routeId;
          call.taskId = memberBinding.taskId;
          call.sessionId = memberBinding.sessionId;
        }
        if (
          body.server === "swarm" &&
          LEAD_ONLY_SWARM_TOOLS.has(String(body.tool)) &&
          (!memberBinding || memberBinding.role !== "lead")
        )
          throw new ApiFailure(
            "KERNEL_LEAD_ONLY",
            403,
            "群研全局视图与决策工具只给已核验的 Lead，不能省略成员身份默认提权。",
          );
        if (
          (body.server === "sensing" && body.tool === "probe_asset") ||
          (body.server === "swarm" && body.tool === "probe")
        ) {
          if (!memberBinding || (!explicitProbeMember && !hasScopedProbeCredential))
            throw new ApiFailure(
              "KERNEL_MEMBER_REQUIRED",
              403,
              "探针调用必须带已核验的成员身份与路线绑定。",
            );
        }
        // 提问卡片上的可选选项：模型有时写 candidates，有时写 options / choices，
        // 甚至直接给一串字符串。全都收；只有一串字的时候当成「文字选项」，别静默丢掉。
        // 单/多选由 caller 按需声明（multi / multiple / select:"many"），默认单选。
        const multi =
          args.multi === true ||
          args.multiple === true ||
          (typeof args.select === "string" && (args.select === "many" || args.select === "multi"));
        const rawChoices = args.candidates ?? args.options ?? args.choices;
        const choiceList: Record<string, unknown>[] = Array.isArray(rawChoices)
          ? rawChoices
              .map((entry, index) =>
                typeof entry === "string"
                  ? { id: `choice-${index + 1}`, title: entry, authors: "备选", venue: "" }
                  : entry && typeof entry === "object"
                    ? (entry as Record<string, unknown>)
                    : null,
              )
              .filter((entry): entry is Record<string, unknown> => entry !== null)
          : [];
        if (ASKS_THE_USER.has(capability)) {
          if (typeof body.approvalId === "string") {
            const answered = (
              await client.query(
                "select state,effects from approval where id=$1 and account_id=$2",
                [body.approvalId, call.account],
              )
            ).rows[0];
            if (!answered)
              throw new ApiFailure("APPROVAL_NOT_FOUND", 404, "这段时间的提问已不存在。");
            if (answered.state === "approved")
              return c.json({
                result: { state: "answered", ...(answered.effects?.answer ?? {}) },
              });
            if (answered.state === "rejected" || answered.state === "expired")
              return c.json({ result: { state: "cancelled" } });
            return c.json({ state: "pending", approvalId: body.approvalId }, 409);
          }
          // The candidate choice belongs to the user: keep the turn open on a
          // question card and hand the answer back to the kernel.
          const card = await requestApproval(client, {
            account: call.account,
            dossier: call.dossier,
            run: call.run,
            capability,
            argsHash: argsHash(call),
            title:
              typeof args.question === "string" && args.question.trim() !== ""
                ? args.question.trim().slice(0, 300)
                : "请选择要读的论文",
            effects: [
              {
                kind: choiceList.length
                  ? typeof args.kind === "string" && args.kind !== "text"
                    ? args.kind
                    : "paper_pick"
                  : "text",
                candidates: choiceList,
                // 让用户点几个由提问方决定；没声明就是单选。
                multi: choiceList.length > 0 ? multi : false,
              },
            ],
            risk: "read",
            kind: "question",
          });
          await client.query("update dsh_session set lease_run_id=null where lease_run_id=$1", [
            call.run,
          ]);
          return c.json({ state: "pending", approvalId: card.id }, 409);
        }
        // 探索台：读计划、改计划与画布、移视野、撤回自己的涂鸦。
        if (body.server === "explore") {
          const settledNow = await exploreTool(
            client,
            {
              account: call.account,
              dossier: call.dossier,
              run: call.run,
              tool: String(body.tool),
              args,
            },
            {
              storage: dependencies.exploreStorage,
              refTransport: dependencies.refTransport,
              ...(dependencies.photoStore ? { photoStore: dependencies.photoStore } : {}),
              ...(dependencies.photoReader ? { photoReader: dependencies.photoReader } : {}),
              ...(dependencies.reviewPricing ? { reviewPricing: dependencies.reviewPricing } : {}),
              ...(dependencies.exploreSwarm ? { exploreSwarm: dependencies.exploreSwarm } : {}),
              ...(dependencies.lightOptions ? { lightOptions: dependencies.lightOptions } : {}),
            },
          );
          if (settledNow.publish) settled = settledNow.publish;
          return c.json(settledNow.body, settledNow.status as any);
        }
        // 第 7 节：档案工具。和页面同一组服务函数，删除只返回确认卡。
        if (body.server === "dossiers") {
          const result = await dossierTool(client, {
            account: call.account,
            dossier: call.dossier,
            tool: String(body.tool),
            args,
          });
          return c.json({ result });
        }
        // 工作区登记：先只读文件、算摘要，交给用户批一次；批准后按同一份内容入档。
        if (capability === "papers.register") {
          const prepared = (await dependencies.dispatch({
            ...call,
            args: { ...args, __phase: "prepare" },
          })) as Record<string, any>;
          if (prepared?.existing)
            return c.json({ result: { ...prepared.existing, reused: true } });
          const effectKey = effectKeyOf(capability, argsHash(call));
          const commit = async () => {
            const result = (await dependencies.dispatch({
              ...call,
              args: { ...args, __phase: "commit", __digest: prepared.digest },
            })) as Record<string, unknown>;
            await afterPaperRegistered(client, call, {
              ...(result ?? {}),
              ...(prepared.metadata ?? {}),
            });
            return result;
          };
          if (typeof body.approvalId === "string") {
            if (!(await consumeApproval(client, { approvalId: body.approvalId, effectKey })))
              throw new ApiFailure("APPROVAL_NOT_CONSUMABLE", 409, "这次入档没有可用的批准，请重新发起。");
            return c.json({ result: await commit() });
          }
          const approved = (
            await client.query(
              `select id from approval
                where account_id=$1 and run_id=$2 and effect_key=$3
                  and state='approved' and consumed_at is null
                order by created_at desc limit 1`,
              [call.account, call.run, effectKey],
            )
          ).rows[0];
          if (!approved) {
            const title = String(prepared?.metadata?.title ?? args.title ?? "这篇论文");
            const card = await requestApproval(client, {
              account: call.account,
              dossier: call.dossier,
              run: call.run,
              capability,
              argsHash: argsHash(call),
              title: `把《${title}》正式入档`,
              effects: [
                {
                  capability,
                  argsHash: argsHash(call),
                  // 批准绑定的是这份内容：摘要写进卡里，之后文件换了就不认。
                  sha256: prepared?.digest,
                  title,
                  // 卡上只写工作区内的相对位置，不外泄宿主绝对路径。
                  path: String(args.path ?? "工作区里的这份 PDF"),
                },
              ],
              risk: "write",
            });
            await client.query(
              "update dsh_session set lease_run_id=null where lease_run_id=$1",
              [call.run],
            );
            return c.json({ state: "pending", approvalId: card.id }, 409);
          }
          if (!(await consumeApproval(client, { approvalId: approved.id, effectKey })))
            throw new ApiFailure("APPROVAL_NOT_CONSUMABLE", 409, "这次入档没有可用的批准，请重新发起。");
          return c.json({ result: await commit() });
        }
        // 课程计划：还没批准就交出一张确认卡（卡上就是计划本身），
        // 批准后同一次动作把计划写进档案。不再另外索要入档审批。
        if (capability === PLAN_CAPABILITY) {
          const effectKey = effectKeyOf(capability, argsHash(call));
          const summary = String(args.goal ?? args.title ?? "").trim().slice(0, 200);
          if (typeof body.approvalId === "string") {
            const consumed = await consumeApproval(client, {
              approvalId: body.approvalId,
              effectKey,
            });
            if (!consumed)
              throw new ApiFailure("APPROVAL_NOT_CONSUMABLE", 409, "这次计划没有可用的批准，请重新提交。");
          } else {
            // 已经批准过这份计划：直接执行，不重复要批准。
            const approved = (
              await client.query(
                `select id from approval
                  where account_id=$1 and run_id=$2 and effect_key=$3
                    and state='approved' and consumed_at is null
                  order by id desc limit 1`,
                [call.account, call.run, effectKey],
              )
            ).rows[0];
            if (!approved) {
              const card = await requestApproval(client, {
                account: call.account,
                dossier: call.dossier,
                run: call.run,
                capability,
                argsHash: argsHash(call),
                title: summary ? "确认这份学习计划并入档：" + summary : "确认这份学习计划并入档",
                effects: [{ capability, argsHash: argsHash(call), plan: args }],
                risk: "write",
              });
              await client.query(
                "update dsh_session set lease_run_id=null where lease_run_id=$1",
                [call.run],
              );
              return c.json({ state: "pending", approvalId: card.id }, 409);
            }
            if (!(await consumeApproval(client, { approvalId: approved.id, effectKey })))
              throw new ApiFailure("APPROVAL_NOT_CONSUMABLE", 409, "这次计划没有可用的批准，请重新提交。");
          }
          const planId = randomUUID();
          await client.query(
            `insert into event(account_id,dossier_id,run_id,kind,action,payload,dedupe_key)
             values($1::uuid,$2::uuid,$3::uuid,'course','course_plan_created',$4,$5)
             on conflict do nothing`,
            [
              call.account,
              call.dossier,
              call.run,
              JSON.stringify({ planId, plan: args }),
              "course-plan:" + planId,
            ],
          );
          return c.json({ result: { planId, state: "archived" } });
        }
        if (APPROVAL_REQUIRED.has(capability)) {
          const existing = await existingPaperAsset(client, call);
          if (existing) return c.json({ result: existing });
          // 底线：只读用户选定的这一篇。没选定、或者选的不是这一篇，都不下载。
          const chosen = (
            await client.query("select input->>'chosenPaperId' chosen from run where id=$1 and account_id=$2", [
              call.run,
              call.account,
            ])
          ).rows[0]?.chosen;
          // 提问回答可能只有文字，没有 chosenPaperId；此时以下具体论文的
          // 单次下载审批就是选择入口，未批准仍不执行下载。
          if (chosen && !/^choice-\d+$/.test(chosen) && paperHandle(String(args.paperId)) !== paperHandle(chosen))
            throw new ApiFailure(
              "PAPER_NOT_CHOSEN",
              409,
              `这一轮只读用户选定的这一篇（${String(chosen)}）；不要下载别的论文。`,
            );

          const effectKey = effectKeyOf(capability, argsHash(call));
          // The user may have approved this exact action already; a retry without
          // the id must execute it once instead of bouncing a 409 forever.
          if (typeof body.approvalId !== "string") {
            const card = await requestApproval(client, {
              account: call.account,
              dossier: call.dossier,
              run: call.run,
              capability,
              argsHash: argsHash(call),
              title: `下载并入档论文 ${String(args.paperId)}`,
              // 一次批准覆盖「这篇论文进入正式档案」这一次提交；
              // 下载到工作区、草稿与讲解卡都不再单独打扰。
              effects: [{ capability, paperId: String(args.paperId), argsHash: argsHash(call) }],
              risk: "write",
            });
            if (card.state === "approved" && !card.consumed) {
              const consumed = await consumeApproval(client, {
                approvalId: card.id,
                effectKey,
              });
              if (consumed) {
                const result = await dependencies.dispatch(call);
                await client.query(
                  "update approval set decision_receipt=$2 where id=$1 and decision_receipt is null",
                  [card.id, JSON.stringify(result)],
                );
                if (capability === "papers.fetch")
                  await afterPaperRegistered(client, call, result as Record<string, unknown>);
                return c.json({ result });
              }
            }
            if (card.state === "approved" && card.consumed) {
              const receipt = (
                await client.query("select decision_receipt from approval where id=$1", [
                  card.id,
                ])
              ).rows[0]?.decision_receipt;
              if (receipt) return c.json({ result: { ...(receipt as object), reused: true } });
              const reused = await existingPaperAsset(client, call);
              if (reused) return c.json({ result: reused });
            }
            if (card.state === "pending")
              await client.query(
                "update dsh_session set lease_run_id=null where lease_run_id=$1",
                [call.run],
              );
            return c.json({ state: card.state === "pending" ? "pending" : card.state, approvalId: card.id }, 409);
          }
          // Already downloaded for this dossier: consume the approval and return
          // the existing asset instead of downloading the same paper again.
          const already = await existingPaperAsset(client, call);
          if (already) {
            await consumeApproval(client, { approvalId: body.approvalId, effectKey });
            return c.json({ result: already });
          }
          const consumed = await consumeApproval(client, {
            approvalId: body.approvalId,
            effectKey,
          });
          if (!consumed) {
            const reused = await existingPaperAsset(client, call);
            if (reused) return c.json({ result: reused });
            // The action already ran for this exact approval: return its result
            // instead of running (and downloading) a second time.
            const receipt = (
              await client.query(
                "select decision_receipt from approval where id=$1 and account_id=$2",
                [body.approvalId, claims.account],
              )
            ).rows[0]?.decision_receipt;
            if (receipt)
              return c.json({ result: { ...(receipt as Record<string, unknown>), reused: true } });
            throw new ApiFailure("APPROVAL_NOT_CONSUMABLE", 409, "这次动作没有可用的批准，请重新请求。");
          }
        }
        let result = (await dependencies.dispatch(call)) as Record<string, unknown>;
        // 用户在负责人忙时说的话排在收件箱里：随这次工具结果一起送进去（下一步边界）。
        if (dependencies.swarmInbox) {
          const delivered = await dependencies.swarmInbox(call, result).catch(() => null);
          if (delivered) result = { ...result, ...delivered };
        }
        // 选定并下载成功后按第 6 节补名：占位名换成论文名（用户改过的绝不动）。
        if (capability === "papers.fetch")
          await nameFromPaper(client, call.account, call.dossier).catch(() => null);
        // 论文视图要标题/作者/来源：从资产元数据补上，界面才能切到「读这篇」。
        const assetId =
          typeof result?.assetId === "string" &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(result.assetId)
            ? result.assetId
            : undefined;
        if (call.server === "papers" && call.tool === "fetch" && assetId) {
          const meta = (
            await client
              .query("select view_metadata from paper_asset where account_id=$1 and id=$2", [
                call.account,
                assetId,
              ])
          ).rows[0]?.view_metadata as Record<string, unknown> | undefined;
          if (meta)
            Object.assign(result, {
              title: meta.title ?? null,
              authors: meta.authors ?? [],
              venue: meta.venue ?? null,
              license: meta.license ?? result.license ?? null,
            });
        }
        if (APPROVAL_REQUIRED.has(capability) && typeof body.approvalId === "string")
          await client.query(
            "update approval set decision_receipt=$2 where id=$1 and decision_receipt is null",
            [body.approvalId, JSON.stringify(result)],
          );
        return c.json({ result });
      });
      if (settled) publishSettled(claims.account, claims.dossier, settled, dependencies.bookEngine);
      return response;
    } catch (error) {
      // 工具失败必须带错误码和一句原因，模型与日志才有据可查。
      if (error instanceof ApiFailure)
        return c.json({ code: error.code, message: error.message, error: error.code }, error.status);
      const detail = String((error as Error)?.message ?? error);
      console.error(
        JSON.stringify({ code: "KERNEL_TOOL_FAILED", tool: capability, message: detail.slice(0, 300) }),
      );
      return c.json(
        { code: "KERNEL_TOOL_FAILED", message: detail.slice(0, 300), error: detail.slice(0, 300) },
        500,
      );
    }
  });

  app.get("/kernel/approvals/:id", async (c) => {
    const claims = authenticate(c.req.raw);
    const id = c.req.param("id");
    return dependencies.db.withAccountSnapshot(claims.account, async (client) => {
      const row = (
        await client.query(
          "select id,state,decided_scope from approval where id=$1 and account_id=$2",
          [id, claims.account],
        )
      ).rows[0];
      if (!row) throw new ApiFailure("APPROVAL_NOT_FOUND", 404, "审批不存在。");
      return c.json({ state: row.state });
    });
  });

  /** 人一直不点：由插件在等待超时后调用，把这张卡标成过期并留下事件。 */
  app.post("/kernel/approvals/:id/expire", async (c) => {
    const claims = authenticate(c.req.raw);
    return dependencies.db.withAccount(claims.account, async (client) => {
      const row = (
        // 只过期本 run 自己的卡：别的运行（含上一段被取消的澄清）等待超时
        // 时，不能把这一轮刚建的卡一起标掉。
        await client.query(
          "update approval set state='expired' where id=$1 and account_id=$2 and run_id=$3 and state='pending' returning run_id",
          [c.req.param("id"), claims.account, claims.run],
        )
      ).rows[0];
      if (!row) return c.json({ state: "expired" });
      await client.query(
        "update dsh_session set lease_run_id=null where lease_run_id=$1",
        [row.run_id],
      );
      await appendApprovalEvent(client, claims.account, row.run_id, "approval.expired", {
        approvalId: c.req.param("id"),
        reason: "expired",
      });
      await leaseBack(client, row.run_id);
      return c.json({ state: "expired" });
    });
  });

  app.post("/kernel/approvals/:id/decide", async (c) => {
    const claims = authenticate(c.req.raw);
    const body = (await c.req.json().catch(() => ({}))) as { decision?: unknown };
    const decision = body.decision;
    if (decision !== "approve" && decision !== "reject")
      throw new ApiFailure("DECISION_INVALID", 400, "决定无效。");
    return dependencies.db.withAccount(claims.account, async (client) => {
      const card: ApprovalCard = await decideApproval(client, {
        approvalId: c.req.param("id"),
        decision,
      });
      const decided = (
        await client.query("select run_id from approval where id=$1 and account_id=$2", [
          c.req.param("id"),
          claims.account,
        ])
      ).rows[0];
      if (decided) await leaseBack(client, decided.run_id);
      return c.json({ state: card.state });
    });
  });
}

/** 决定/过期之后，把会话租约还回这一轮（被别人占用时保持原样）。 */
async function leaseBack(client: pg.PoolClient, run: string) {
  await client.query(
    "update dsh_session set lease_run_id=$1 where lease_run_id is null and dossier_id=(select dossier_id from run where id=$1)",
    [run],
  );
}
async function appendApprovalEvent(
  client: pg.PoolClient,
  account: string,
  run: string,
  action: string,
  payload: Record<string, unknown>,
) {
  const row = (
    await client.query("select dossier_id from run where id=$1 and account_id=$2", [run, account])
  ).rows[0];
  if (!row) return;
  await client.query(
    `insert into event(account_id,dossier_id,run_id,role_id,kind,action,payload,dedupe_key)
     values($1,$2,$3,'research-read','dsh',$4,$5,$6)`,
    [
      account,
      row.dossier_id,
      run,
      action,
      JSON.stringify(payload),
      `dsh:${run}:${action}:${String(payload.approvalId ?? Date.now())}`,
    ],
  );
}
async function existingPaperAsset(
  client: pg.PoolClient,
  call: KernelToolCall,
): Promise<Record<string, unknown> | null> {
  const paperId = typeof call.args.paperId === "string" ? call.args.paperId : "";
  if (!paperId) return null;
  const row = (
    await client.query(
      "select id assetId,status,license,path,paper_id \"paperId\" from paper_asset where account_id=$1 and dossier_id=$2 and paper_id=$3 and run_id=$4 and status='full_text' order by created_at desc limit 1",
      [call.account, call.dossier, paperId, call.run],
    )
  ).rows[0];
  return row ? { ...row, reused: true } : null;
}

/** 探索台工具：和页面同一组服务函数，只是 actor='agent'。 */
type ExploreSettlement =
  | { kind: "ops"; outcome: OpsOutcome }
  | {
      kind: "camera";
      bench: string;
      dossierId: string;
      runId: string;
      viewport: Viewport;
      basemap: Basemap;
    }
  | { kind: "book"; plan: import("../explore/book-job").BookPlan }
  | { kind: "snapshots_needed"; revision: number; keys: string[] };

/**
 * 事务提交之后再推事件 / 起后台活：页面不能先看到还没生效的东西。
 * 计划书生成要自己开事务，所以这里只「点火」，不等它。
 */
function publishSettled(
  account: string,
  dossier: string,
  settled: ExploreSettlement,
  bookEngine?: (account: string, dossier: string, plan: import("../explore/book-job").BookPlan) => void,
) {
  if (settled.kind === "ops") publishOps(account, settled.outcome);
  else if (settled.kind === "book") bookEngine?.(account, dossier, settled.plan);
  else if (settled.kind === "snapshots_needed")
    publishAccountEvent(account, "exploration", {
      type: "explore.snapshots_needed",
      dossierId: dossier,
      revision: settled.revision,
      keys: settled.keys,
    });
  else
    publishCamera(account, settled.bench, {
      dossierId: settled.dossierId,
      runId: settled.runId,
      viewport: settled.viewport,
      basemap: settled.basemap,
    });
}

async function exploreTool(
  client: pg.PoolClient,
  input: { account: string; dossier: string; run: string; tool: string; args: Record<string, unknown> },
  deps: {
    storage?: ExploreStorage;
    refTransport?: WeatherLikeTransport;
    photoStore?: PhotoStore;
    photoReader?: PhotoReader;
    reviewPricing?: { inputPerMillion: number; outputPerMillion: number };
    exploreSwarm?: ExploreSwarmBridge;
    /** 建筑场景 + 双位置受光（B4）：取数通道与缓存。 */
    lightOptions?: import("../explore/light-job").LightJobOptions;
  } = {},
): Promise<{ status: number; body: Record<string, unknown>; publish?: ExploreSettlement }> {
  const args = input.args ?? {};
  if (REVIEW_TOOLS.includes(input.tool))
    return reviewTool(client, input, {
      ...(deps.photoStore ? { store: deps.photoStore } : {}),
      ...(deps.photoReader ? { reader: deps.photoReader } : {}),
      ...(deps.reviewPricing ? { pricing: deps.reviewPricing } : {}),
      publish: (account, event) => publishAccountEvent(account, "exploration", event as never),
    });

  if (input.tool === "light") {
    const { plan } = await loadPlan(client, input.account, input.dossier);
    const timezone = plan.document.destination?.timezone;
    if (!timezone)
      throw new ApiFailure("DESTINATION_REQUIRED", 409, "先确定拍摄地点和时区，地形见光按当地日照算。");
    const wanted = plan.document.stops.filter(
      (stop) => (typeof args.stopId === "string" ? stop.id === args.stopId : true),
    );
    if (!wanted.length) throw new ApiFailure("STOP_NOT_FOUND", 404, "计划里没有这个停留点。");
    const results: Record<string, unknown>[] = [];
    for (const stop of wanted.slice(0, 4)) {
      const computed = await computeStopLight({
        at: stopCenter(stop.geometry),
        timezone,
        day: stop.day,
      });
      if (computed.light.horizon) stop.light = computed.light;
      // 双位置受光：机位与模特点分开算，和离线包 / 页面用的是同一份场景。
      let light2: import("@reinlab/contracts").StopLight2 | null = null;
      let sceneSummary: Record<string, unknown> | null = null;
      if (deps.lightOptions) {
        const baked = await computeStopLight2For(deps.lightOptions, { stop, timezone });
        stop.light2 = baked.light2;
        light2 = baked.light2;
        if (baked.scene)
          sceneSummary = {
            id: baked.scene.id,
            version: baked.scene.version,
            radiusM: baked.scene.radiusM,
            coverage: baked.scene.coverage,
          };
      }
      results.push({
        stopId: stop.id,
        name: stop.name,
        day: stop.day,
        light: computed.light,
        light2,
        scene: sceneSummary,
        ...(computed.reason ? { reason: computed.reason } : {}),
      });
    }
    if (results.some((entry) => entry.light && (entry.light as any).horizon))
      await client.query(
        "update explore_plan set document=$3::jsonb where account_id=$1 and dossier_id=$2",
        [input.account, input.dossier, JSON.stringify(plan.document)],
      );
    return { status: 200, body: { result: { timezone, items: results } } };
  }
  if (input.tool === "scene") {
    const { plan } = await loadPlan(client, input.account, input.dossier);
    const wanted = plan.document.stops.filter(
      (stop) => (typeof args.stopId === "string" ? stop.id === args.stopId : false),
    );
    const stop = wanted[0] ?? plan.document.stops.find((row) => row.state === "confirmed") ?? plan.document.stops[0];
    if (!stop) throw new ApiFailure("STOP_NOT_FOUND", 404, "计划里还没有停留点，先加一个机位再来取建筑。");
    if (!deps.lightOptions)
      throw new ApiFailure("SCENE_UNAVAILABLE", 503, "建筑数据通道没配置，这次取不到场景。");
    const refresh = Boolean(args.refresh);
    const loaded = await loadScene(deps.lightOptions, { at: cameraPointOf(stop), ...(refresh ? { refresh: true } : {}) });
    const scene = loaded.scene;
    if (refresh) {
      publishAccountEvent(input.account, "exploration", {
        type: "explore.scene",
        dossierId: input.dossier,
        stopId: stop.id,
        sceneId: scene.id,
        status: scene.coverage.status,
      });
    }
    const heights: Record<string, number> = { tag: 0, levels: 0, gba: 0, manual: 0, unknown: 0 };
    for (const building of scene.buildings) {
      heights[building.heightSource] = (heights[building.heightSource] ?? 0) + 1;
    }
    return {
      status: 200,
      body: {
        result: {
          stopId: stop.id,
          name: stop.name,
          sceneId: scene.id,
          version: scene.version,
          origin: scene.origin,
          radiusM: scene.radiusM,
          fetchedAt: scene.fetchedAt,
          source: scene.source,
          coverage: scene.coverage,
          buildings: scene.buildings.length,
          heightSources: heights,
          cached: loaded.cached,
          refreshed: refresh,
          note:
            scene.coverage.status === "empty"
              ? "这一圈没有建筑几何；空查询不代表现场没有楼。"
              : "高度来源：tag 用 height 标签、gba 为 GlobalBuildingAtlas LoD1 卫星反演、levels 是层数 ×3 m、manual 为手动补高、unknown 只画轮廓不参与遮挡判断。",
        },
      },
    };
  }
  if (input.tool === "pending") {
    // 这份档案里等着用户点头的事：让助手能主动提醒，而不是让用户自己去收件箱翻。
    const rows = (
      await client.query(
        `select id,kind,title,effects,run_id,created_at from approval
          where account_id=$1 and dossier_id=$2 and state='pending'
          order by created_at desc limit 20`,
        [input.account, input.dossier],
      )
    ).rows;
    return {
      status: 200,
      body: {
        result: {
          items: rows.map((row) => {
            const effect = Array.isArray(row.effects) ? row.effects[0] : row.effects;
            const kind = String(effect?.kind ?? "");
            return {
              approvalId: row.id,
              type:
                kind === "explore.weatherSuggestion"
                  ? "weather_suggestion"
                  : kind === "explore.planChange"
                    ? "plan_change"
                    : "approval",
              title: String(row.title ?? ""),
              ...(effect?.forRevision !== undefined ? { forRevision: effect.forRevision } : {}),
              ...(effect?.summary ? { summary: effect.summary } : {}),
              ...(Array.isArray(effect?.changes) ? { changes: effect.changes } : {}),
              note: "要不要应用由用户决定；你说清它改了哪几处就行，别替他点。",
            };
          }),
        },
      },
    };
  }
  if (input.tool === "places") {
    const current = await readPlan(client, input.account, input.dossier);
    const timezone = current.plan.destination?.timezone ?? null;
    const near = Array.isArray(args.near) ? (args.near as [number, number]) : null;
    const items = await searchPlaces({
      q: String(args.q ?? ""),
      near,
      timezone,
      ...(typeof args.provider === "string" ? { provider: args.provider } : {}),
    });
    if (items.length > 0) {
      publishAccountEvent(input.account, "exploration", {
        type: "explore.probe",
        dossierId: input.dossier,
        runId: input.run,
        phase: "place",
        query: String(args.q ?? ""),
        place: {
          name: items[0].name,
          at: items[0].at,
          ...(items[0].address ? { address: items[0].address } : {}),
        },
      });
    }
    return { status: 200, body: { result: { items } } };
  }
  if (input.tool === "route") {
    const current = await readPlan(client, input.account, input.dossier);
    const tz = current.plan.destination?.timezone ?? null;
    const rawMode = typeof args.mode === "string" ? args.mode : "auto";
    const mode: "auto" | "walking" | "driving" | "transit" =
      rawMode === "walking" || rawMode === "driving" || rawMode === "transit" ? rawMode : "auto";
    const city = typeof args.city === "string" ? args.city : current.plan.destination?.name;
    const stopOf = (id: unknown) =>
      current.plan.stops.find((stop) => stop.id === String(id ?? "")) ?? null;

    // 1) 多点串联路径（stopIds / points / waypoints）：交给高德原生多途经点估算总车程与逐段明细
    const multiPoints: { name: string; at: [number, number] }[] = [];
    if (Array.isArray(args.stopIds) && args.stopIds.length >= 2) {
      for (const sid of args.stopIds) {
        const st = stopOf(sid);
        const pt = st ? stopPoint(st) : null;
        if (st && pt) multiPoints.push({ name: st.name, at: pt });
      }
    } else if (Array.isArray(args.points) && args.points.length >= 2) {
      args.points.forEach((raw: any, i: number) => {
        const at = Array.isArray(raw?.at) ? raw.at : Array.isArray(raw) ? raw : null;
        if (at && at.length >= 2 && Number.isFinite(Number(at[0])) && Number.isFinite(Number(at[1]))) {
          multiPoints.push({
            name: typeof raw?.name === "string" && raw.name.trim() ? raw.name.trim() : `点${i + 1}`,
            at: [Number(at[0]), Number(at[1])],
          });
        }
      });
    } else if (Array.isArray(args.waypoints) && args.waypoints.length > 0) {
      const fromStop = stopOf(args.fromStopId);
      const toStop = stopOf(args.toStopId);
      const from = fromStop ? stopPoint(fromStop) : (args.from as [number, number] | undefined);
      const to = toStop ? stopPoint(toStop) : (args.to as [number, number] | undefined);
      if (from && to && Array.isArray(from) && Array.isArray(to)) {
        multiPoints.push({ name: fromStop?.name ?? "起点", at: from });
        args.waypoints.forEach((wp: any, i: number) => {
          if (Array.isArray(wp) && wp.length >= 2 && Number.isFinite(Number(wp[0])) && Number.isFinite(Number(wp[1]))) {
            multiPoints.push({ name: `途经${i + 1}`, at: [Number(wp[0]), Number(wp[1])] });
          }
        });
        multiPoints.push({ name: toStop?.name ?? "终点", at: to });
      }
    }

    if (multiPoints.length >= 2) {
      const summary = await multiStopRoute({
        points: multiPoints,
        mode,
        city,
        timezone: tz,
      });
      publishAccountEvent(input.account, "exploration", {
        type: "explore.probe",
        dossierId: input.dossier,
        runId: input.run,
        phase: "route",
        mode: summary.mode,
        points: multiPoints,
        legs: summary.legs.map((l, i) => ({
          fromName: l.fromName,
          toName: l.toName,
          mode: l.mode,
          distanceM: l.distanceM,
          durationMin: l.durationMin,
          geometry: summary.legGeometries[i] ?? null,
        })),
        totalDistanceM: summary.totalDistanceM,
        totalDurationMin: summary.totalDurationMin,
      });
      const { legGeometries: _omit, ...forModel } = summary;
      return { status: 200, body: { result: forModel } };
    }

    // 2) 两点路线（兼容旧调用；默认 mode="auto" 在跨区 > 2 km 时自动切高德打车/驾车）
    const fromStop = stopOf(args.fromStopId);
    const toStop = stopOf(args.toStopId);
    const from = fromStop ? stopPoint(fromStop) : (args.from as [number, number] | undefined);
    const to = toStop ? stopPoint(toStop) : (args.to as [number, number] | undefined);
    if (!from || !to || !Array.isArray(from) || !Array.isArray(to))
      throw new ApiFailure("INVALID_INPUT", 400, "要给至少两个停留点（stopIds / points），或两组 [经度, 纬度]。");

    const effectiveMode: "walking" | "driving" | "transit" =
      mode === "auto"
        ? Math.hypot((from[0] - to[0]) * 85000, (from[1] - to[1]) * 111000) <= 2000
          ? "walking"
          : "driving"
        : mode;
    const leg =
      effectiveMode === "walking"
        ? await walkingRoute({ from, to, timezone: tz })
        : effectiveMode === "transit"
          ? await transitRoute({ from, to, city, timezone: tz })
          : await drivingRoute({ from, to, timezone: tz });
    if (leg.state === "ok") {
      const fromName = fromStop?.name ?? "起点";
      const toName = toStop?.name ?? "终点";
      const minutes = Math.max(1, Math.round(leg.durationS / 60));
      publishAccountEvent(input.account, "exploration", {
        type: "explore.probe",
        dossierId: input.dossier,
        runId: input.run,
        phase: "route",
        mode: leg.mode ?? effectiveMode,
        points: [
          { name: fromName, at: from },
          { name: toName, at: to },
        ],
        legs: [
          {
            fromName,
            toName,
            mode: leg.mode ?? effectiveMode,
            distanceM: leg.distanceM,
            durationMin: minutes,
            geometry: leg.geometry,
          },
        ],
        totalDistanceM: leg.distanceM,
        totalDurationMin: minutes,
      });
    }
    return {
      status: 200,
      body: {
        result:
          leg.state === "ok"
            ? {
                state: "ok",
                mode: leg.mode ?? effectiveMode,
                distanceM: leg.distanceM,
                durationS: leg.durationS,
                minutes: Math.round(leg.durationS / 60),
                ...(leg.taxiCostCny != null ? { taxiCostCny: leg.taxiCostCny } : {}),
                source: leg.source,
                geometry: { type: "LineString", coordinates: leg.geometry },
              }
            : { state: "unavailable", mode: effectiveMode, reason: leg.reason },
      },
    };
  }
  if (input.tool === "read_link") {
    const target = String(args.url ?? "").trim();
    if (!target) throw new ApiFailure("LINK_URL_REQUIRED", 400, "需要一个 http / https 攻略或帖子链接。");
    const saveImages = args.saveImages !== false;
    const maxImages = Math.max(0, Math.min(18, Number(args.maxImages ?? 6) || 6));
    const stopId = typeof args.stopId === "string" && args.stopId ? args.stopId : null;
    const hostHint = /xhslink|xiaohongshu/.test(target) ? "小红书" : /bilibili|b23\.tv/.test(target) ? "B站" : /instagram/.test(target) ? "Instagram" : "攻略链接";
    publishAccountEvent(input.account, "exploration", {
      type: "explore.probe",
      dossierId: input.dossier,
      runId: input.run,
      phase: "status",
      label: `正在读取${hostHint}原帖与实拍图…`,
      detail: target.slice(0, 72),
    });
    const read = await readExploreLink({ url: target, saveImages, maxImages });
    if (!read.ok) {
      return {
        status: 200,
        body: {
          result: {
            ok: false,
            url: read.url,
            platform: read.platform,
            ...(read.needsLogin ? { needsLogin: true } : {}),
            ...(read.captchaBlocked ? { captchaBlocked: true } : {}),
            message: read.message,
          },
        },
      };
    }
    const savedRefs: Array<{ index: number; id: string; hasImage: boolean; pageTitle?: string; platform?: string }> = [];
    if (saveImages && read.downloadedImages.length > 0) {
      for (let i = 0; i < read.downloadedImages.length; i += 1) {
        const img = read.downloadedImages[i];
        const idx = i + 1;
        const numberedTitle = read.title
          ? read.downloadedImages.length > 1
            ? `${read.title} · 图 ${idx}`
            : read.title
          : null;
        const ref = await addWebRef(client, deps.storage, {
          account: input.account,
          dossier: input.dossier,
          kind: "same-spot",
          stopId,
          pageUrl: read.finalUrl,
          pageTitle: numberedTitle,
          author: read.author,
          platform: read.platform,
          image: { bytes: img.bytes, mime: img.mime },
        });
        savedRefs.push({
          index: idx,
          id: ref.id,
          hasImage: Boolean(ref.image),
          ...(ref.page?.title ? { pageTitle: ref.page.title } : {}),
          ...(ref.platform ? { platform: ref.platform } : {}),
        });
      }
    }
    if (savedRefs.length > 0) {
      publishAccountEvent(input.account, "exploration", {
        type: "explore.refs",
        dossierId: input.dossier,
      });
    }
    publishAccountEvent(input.account, "exploration", {
      type: "explore.probe",
      dossierId: input.dossier,
      runId: input.run,
      phase: "status",
      label: savedRefs.length > 0 ? `已读完「${(read.title || read.platform || "原帖").slice(0, 18)}」· 存下 ${savedRefs.length} 张实拍图` : `已读完「${(read.title || read.platform || "原帖").slice(0, 18)}」`,
      detail: savedRefs.length > 0 ? "正在解析机位坐标、核对路程与绑定参考图…" : "正在整理原文机位与实用信息…",
    });
    return {
      status: 200,
      body: {
        result: {
          ok: true,
          url: read.finalUrl,
          platform: read.platform,
          title: read.title,
          author: read.author,
          text: read.text,
          imageCount: read.imageUrls.length,
          savedRefs,
          sourceNote: read.sourceNote,
        },
      },
    };
  }
  if (input.tool === "social_search") {
    const platform = String(args.platform ?? "xiaohongshu").trim();
    const query = String(args.query ?? "").trim();
    if (!query) throw new ApiFailure("SOCIAL_QUERY_REQUIRED", 400, "需要搜索关键词。");
    const limit = Math.max(1, Math.min(15, Number(args.limit ?? 8) || 8));
    publishAccountEvent(input.account, "exploration", {
      type: "explore.probe",
      dossierId: input.dossier,
      runId: input.run,
      phase: "status",
      label: `正在检索${platform === "xiaohongshu" ? "小红书" : platform}机位帖…`,
      detail: query,
    });
    const res = await searchSocialPosts({ platform, query, limit });
    publishAccountEvent(input.account, "exploration", {
      type: "explore.probe",
      dossierId: input.dossier,
      runId: input.run,
      phase: "status",
      label: `社媒检索完成 · 找到 ${Array.isArray(res?.items) ? res.items.length : 0} 条线索`,
      detail: query,
    });
    return { status: 200, body: { result: res } };
  }
  if (input.tool === "link_status") {
    const status = await detectLinkReaderStatus();
    return { status: 200, body: { result: status } };
  }
  if (input.tool === "swarm_delegate") {
    if (!deps.exploreSwarm)
      throw new ApiFailure("SWARM_UNAVAILABLE", 503, "当前服务未启用群研通道。");
    const action = args.action === "status" ? "status" : "start";
    if (action === "status") {
      const delegationId = typeof args.delegationId === "string" && args.delegationId.trim() ? args.delegationId.trim() : undefined;
      const out = await deps.exploreSwarm.status({
        account: input.account,
        dossierId: input.dossier,
        ...(delegationId ? { delegationId } : {}),
      });
      return { status: 200, body: { result: out } };
    }
    const mode =
      args.mode === "audit" ||
      args.mode === "supplement" ||
      args.mode === "discovery" ||
      args.mode === "custom"
        ? args.mode
        : "discovery";
    const question = typeof args.question === "string" ? args.question.trim() : "";
    if ((mode === "discovery" || mode === "custom") && question.length < 2)
      throw new ApiFailure("INVALID_INPUT", 400, "启动群研（discovery/custom）必须给出具体调研问题（question）。");
    const stopIds = Array.isArray(args.stopIds)
      ? args.stopIds.filter((s): s is string => typeof s === "string" && s.trim().length > 0).slice(0, 20)
      : undefined;
    const allowedDims = new Set([
      "real_spot_photos",
      "spot_geo_coords",
      "light_and_facing",
      "bad_weather_fallback",
      "rules_and_access",
    ]);
    const missingDimensions = Array.isArray(args.missingDimensions)
      ? (args.missingDimensions.filter((d): d is string => typeof d === "string" && allowedDims.has(d)) as any[])
      : undefined;
    const allowedAssetKinds = new Set([
      "direct_pdf",
      "git_repo",
      "captioned_video",
      "high_res_image",
      "geo_point",
      "readable_webpage",
    ]);
    const assetKinds = Array.isArray(args.assetKinds)
      ? (args.assetKinds.filter((k): k is string => typeof k === "string" && allowedAssetKinds.has(k)) as any[])
      : undefined;
    const customMode =
      args.customMode === "audit" || args.customMode === "supplement" || args.customMode === "discovery"
        ? args.customMode
        : undefined;
    const maxCny = typeof args.maxCny === "number" && Number.isFinite(args.maxCny) ? args.maxCny : undefined;
    const minutes = typeof args.minutes === "number" && Number.isFinite(args.minutes) ? args.minutes : undefined;
    const started = await deps.exploreSwarm.start({
      account: input.account,
      dossierId: input.dossier,
      mode,
      ...(customMode ? { customMode } : {}),
      ...(assetKinds?.length ? { assetKinds } : {}),
      ...(maxCny !== undefined ? { maxCny } : {}),
      ...(minutes !== undefined ? { minutes } : {}),
      ...(question ? { question } : {}),
      ...(stopIds?.length ? { stopIds } : {}),
      ...(missingDimensions?.length ? { missingDimensions } : {}),
      ...(args.weatherFallback === true ? { weatherFallback: true } : {}),
      ...(typeof args.background === "string" && args.background.trim() ? { background: args.background.trim() } : {}),
      ...(typeof args.expected === "string" && args.expected.trim() ? { expected: args.expected.trim() } : {}),
      ...(typeof args.constraints === "string" && args.constraints.trim() ? { constraints: args.constraints.trim() } : {}),
      idempotencyKey: `agent:${input.run}:${mode}:${(question || "auto").slice(0, 40)}`,
    });
    const modeLabel =
      mode === "custom"
        ? "定制契约（create_contract）"
        : mode === "audit"
          ? "逐点体检（audit）"
          : mode === "supplement"
            ? "缺项补齐（supplement）"
            : "深度探索（discovery）";
    return {
      status: 200,
      body: {
        result: {
          ok: true,
          ...started,
          note: `群研 v2 自主契约（${modeLabel}）已免澄清直跑，页面左侧「群研调研」会实时展示分路进度；完成后直接基于 Evidence Pack 落图/打补丁，也可调用 explore_swarm_delegate(action='status') 查看分路与结构化交付结果。`,
        },
      },
    };
  }
  if (input.tool === "ref_view") {
    if (!deps.storage) throw new ApiFailure("STORAGE_UNAVAILABLE", 503, "参考图存储还没准备好。");
    if (!deps.photoReader)
      throw new ApiFailure("REF_VISION_UNAVAILABLE", 503, "当前未配置视觉读图模型，无法看参考图内容。");
    const allRefs = await listRefs(client, input.account, input.dossier);
    const wantedIds = Array.isArray(args.refIds)
      ? args.refIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 6)
      : typeof args.refId === "string" && args.refId.trim()
        ? [args.refId.trim()]
        : [];
    const stopFilter = typeof args.stopId === "string" && args.stopId.trim() ? args.stopId.trim() : null;
    const picked = wantedIds.length
      ? wantedIds.map((id) => allRefs.find((r) => r.id === id)).filter((r): r is NonNullable<typeof r> => Boolean(r))
      : stopFilter
        ? allRefs.filter((r) => r.stopId === stopFilter).slice(0, 6)
        : allRefs.slice(-6);
    if (!picked.length) throw new ApiFailure("REF_NOT_FOUND", 404, "没找到可查看的参考图。");
    const images: Array<{ photoId: string; data: string; mimeType: string; label: string }> = [];
    const metaById = new Map<string, (typeof picked)[number]>();
    for (const ref of picked) {
      if (!ref.image) continue;
      const loaded = await readRefImage(client, deps.storage, {
        account: input.account,
        dossier: input.dossier,
        id: ref.id,
      }).catch(() => null);
      if (!loaded) continue;
      const thumb = await sharp(loaded.bytes)
        .resize(768, 768, { fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 78 })
        .toBuffer()
        .catch(() => loaded.bytes);
      images.push({
        photoId: ref.id,
        data: thumb.toString("base64"),
        mimeType: "image/jpeg",
        label: `${ref.page?.title ?? ref.platform ?? "参考图"}${ref.stopId ? ` (已绑 stopId=${ref.stopId})` : ""}`,
      });
      metaById.set(ref.id, ref);
    }
    if (!images.length) throw new ApiFailure("REF_NOT_FOUND", 404, "这些参考图都没有本地图片副本可看。");
    const ask =
      typeof args.ask === "string" && args.ask.trim()
        ? args.ask.trim()
        : "逐张简要描述每张参考图实际拍到了什么地点/建筑/景物/人物构图；如果某张图明显是无关杂图（漫画、微信聊天截图、纯广告、UI 截图、二维码等），请务必在描述开头写明「【疑似杂图】」，便于我决定删掉还是绑定到对应机位。";
    const viewed = await deps.photoReader({
      images,
      photoIds: images.map((i) => i.photoId),
      ask,
    });
    return {
      status: 200,
      body: {
        result: {
          refIds: images.map((i) => i.photoId),
          items: images.map((img) => {
            const obs = viewed.observations.find((o) => o.photoId === img.photoId);
            const meta = metaById.get(img.photoId);
            const text = obs?.note ?? viewed.summary ?? "";
            return {
              refId: img.photoId,
              stopId: meta?.stopId ?? null,
              pageTitle: meta?.page?.title ?? null,
              platform: meta?.platform ?? null,
              observation: obs ?? null,
              looksIrrelevant: /(疑似杂图|漫画|聊天截图|微信|广告|无关)/i.test(text),
            };
          }),
          summary: viewed.summary,
        },
      },
    };
  }
  if (input.tool === "ref_remove") {
    const ids = Array.isArray(args.refIds)
      ? args.refIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 30)
      : typeof args.refId === "string" && args.refId.trim()
        ? [args.refId.trim()]
        : [];
    if (!ids.length) throw new ApiFailure("INVALID_INPUT", 400, "请给出要删除的参考图 refIds（数组）或 refId。");
    const removed: string[] = [];
    const missing: string[] = [];
    for (const id of ids) {
      try {
        await removeRef(client, deps.storage, { account: input.account, dossier: input.dossier, id });
        removed.push(id);
      } catch {
        missing.push(id);
      }
    }
    if (removed.length > 0) {
      publishAccountEvent(input.account, "exploration", {
        type: "explore.refs",
        dossierId: input.dossier,
      });
    }
    return { status: 200, body: { result: { removed, missing } } };
  }
  if (input.tool === "ref_add") {
    // 0) 批量绑定已有参考图到对应机位（18 张图一次调用完成，避免循环 18 轮）
    if (Array.isArray(args.bindings) && args.bindings.length > 0) {
      const updatedRefs: Array<{ id: string; stopId: string | null; kind: string }> = [];
      const failed: Array<{ refId: string; reason: string }> = [];
      for (const raw of args.bindings.slice(0, 30)) {
        const rid = typeof raw?.refId === "string" ? raw.refId.trim() : "";
        if (!rid) continue;
        try {
          const ref = await updateRefBinding(client, {
            account: input.account,
            dossier: input.dossier,
            id: rid,
            ...(raw.kind === "same-spot" || raw.kind === "style" ? { kind: raw.kind } : { kind: "same-spot" }),
            ...(raw.stopId !== undefined ? { stopId: typeof raw.stopId === "string" && raw.stopId ? raw.stopId : null } : {}),
          });
          updatedRefs.push({ id: ref.id, stopId: ref.stopId ?? null, kind: ref.kind });
        } catch (err) {
          failed.push({ refId: rid, reason: String((err as Error)?.message ?? err).slice(0, 80) });
        }
      }
      if (updatedRefs.length > 0) {
        publishAccountEvent(input.account, "exploration", {
          type: "explore.refs",
          dossierId: input.dossier,
        });
        publishAccountEvent(input.account, "exploration", {
          type: "explore.probe",
          dossierId: input.dossier,
          runId: input.run,
          phase: "status",
          label: `已绑定 ${updatedRefs.length} 张实拍图到对应机位`,
          detail: "地图与机位摘要已同步更新",
        });
      }
      return {
        status: 200,
        body: {
          result: {
            updatedCount: updatedRefs.length,
            updatedRefs,
            ...(failed.length ? { failed } : {}),
            stopIds: [...new Set(updatedRefs.map((r) => r.stopId).filter((s): s is string => Boolean(s)))],
          },
        },
      };
    }
    // 1) 给用户已经拖进来的参考图改标记（style → same-spot）或绑定到某个停留点，免重复下载
    const existingRefId = typeof args.refId === "string" ? args.refId.trim() : "";
    if (existingRefId) {
      const ref = await updateRefBinding(client, {
        account: input.account,
        dossier: input.dossier,
        id: existingRefId,
        ...(args.kind === "same-spot" || args.kind === "style" ? { kind: args.kind } : {}),
        ...(typeof args.stopId === "string" ? { stopId: args.stopId || null } : {}),
      });
      publishAccountEvent(input.account, "exploration", {
        type: "explore.refs",
        dossierId: input.dossier,
      });
      return {
        status: 200,
        body: {
          result: {
            ref,
            updated: true,
            ...(ref.stopId ? { stopIds: [ref.stopId] } : {}),
          },
        },
      };
    }
    // 2) 网上找到的参考图：抄一份副本进档案，同时保留原网页与作者/平台。
    const target = String(args.url ?? args.pageUrl ?? "").trim();
    if (!target) throw new ApiFailure("REF_URL_REQUIRED", 400, "需要一个图片或网页链接，或已有参考图 refId。");
    const material = await fetchWebRef(target, { transport: deps.refTransport });
    const ref = await addWebRef(client, deps.storage, {
      account: input.account,
      dossier: input.dossier,
      kind: args.kind === "same-spot" ? "same-spot" : "style",
      stopId: typeof args.stopId === "string" && args.stopId ? args.stopId : null,
      pageUrl: material.page?.url ?? (typeof args.pageUrl === "string" ? args.pageUrl : target),
      pageTitle: material.page?.title ?? (typeof args.pageTitle === "string" ? args.pageTitle : null),
      author: typeof args.author === "string" ? args.author : null,
      platform: typeof args.platform === "string" ? args.platform : null,
      takenAt: typeof args.takenAt === "string" ? args.takenAt : null,
      image: material.image,
    });
    publishAccountEvent(input.account, "exploration", {
      type: "explore.refs",
      dossierId: input.dossier,
    });
    return {
      status: 200,
      body: {
        result: {
          ref,
          ...(ref.stopId ? { stopIds: [ref.stopId] } : {}),
          ...(material.warning ? { warning: material.warning } : {}),
          ...(ref.image ? {} : { imageUnavailable: true }),
        },
      },
    };
  }
  if (input.tool === "get") {
    const bundle = await readPlan(client, input.account, input.dossier);
    // 对话里的候选卡按 id 显示，模型不必背名称。
    return {
      status: 200,
      body: { result: { ...bundle, stopIds: bundle.plan.stops.map((stop) => stop.id) } },
    };
  }
  if (input.tool === "view") {
    // 第一版只做矢量底图（用户 2026-10-31 定）：卫星请求明确拒绝，别让助手说"已切到卫星"。
    if (typeof args.basemap === "string" && args.basemap !== "vector")
      throw new ApiFailure(
        "BASEMAP_UNSUPPORTED",
        409,
        "第一版只有矢量底图，卫星和等高线没做；basemap 只能给 vector。",
      );
    const viewport = args.viewport as Viewport;
    const basemap: Basemap = args.basemap === "satellite" ? "satellite" : "vector";
    const outcome = await applyOps(client, input.account, input.dossier, {
      ops: [{ op: "view.save", viewport, basemap }],
      actor: "agent",
      run: input.run,
    });
    return {
      status: 200,
      body: { result: { saved: true, viewport, basemap } },
      publish: {
        kind: "camera",
        bench: outcome.bench,
        dossierId: input.dossier,
        runId: input.run,
        viewport,
        basemap,
      },
    };
  }
  if (input.tool === "book") {
    const variant = args.variant === "full" ? "full" : "brief";
    const current = await readPlan(client, input.account, input.dossier);
    const revision = typeof args.revision === "number" ? args.revision : current.plan.revision;
    try {
      const prepared = await prepareBook(client, {
        account: input.account,
        dossier: input.dossier,
        variant,
        revision,
      });
      return {
        status: 200,
        body: {
          result: {
            state: "generating",
            jobId: prepared.artifactId,
            variant,
            revision,
          },
        },
        publish: { kind: "book" as const, plan: prepared },
      };
    } catch (error) {
      // 素材不齐：告诉页面补哪几张图，别假称已经开始生成。
      if (error instanceof ApiFailure && error.code === "NEEDS_MAP_SNAPSHOTS") {
        const extra = (error.extra ?? {}) as { keys?: string[]; revision?: number };
        return {
          status: 200,
          body: {
            result: {
              state: "needs_map_snapshot",
              revision: extra.revision ?? revision,
              missing: extra.keys ?? [],
              message: "这一版还缺地图快照：请用户在计划页面点一次生成，页面会导出并上传这几张图。",
            },
          },
          publish: {
            kind: "snapshots_needed" as const,
            revision: extra.revision ?? revision,
            keys: extra.keys ?? [],
          },
        };
      }
      throw error;
    }
  }
  if (input.tool === "profiles") {
    return {
      status: 200,
      body: {
        result: {
          items: await listProfiles(
            client,
            input.account,
            typeof args.type === "string" ? args.type : undefined,
          ),
        },
      },
    };
  }
  if (input.tool === "profile_write") {
    // 新推测、新总结必须先得到用户确认：他的原话要同时点到目标与动作。
    const action = args.action === "update" ? "update" : args.action === "delete" ? "delete" : "add";
    const type = args.type === "gear" ? "gear" : "model";
    const existing = await listProfiles(client, input.account, type);
    const target =
      typeof args.id === "string" && args.id
        ? existing.find((profile) => profile.id === args.id)
        : typeof args.name === "string" && args.name
          ? existing.find((profile) => profile.name === args.name)
          : undefined;
    const name = String(args.name ?? target?.name ?? "");
    // 和 explore_ops 一样：能带用户原话的消息 id 就按那条核，不带就用这一轮用户消息。
    const uuidLike = (value: unknown): value is string =>
      typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
    const messageId =
      uuidLike(args.authorization)
        ? args.authorization
        : args.authorization && typeof args.authorization === "object" && uuidLike((args.authorization as { messageId?: unknown }).messageId)
          ? (args.authorization as { messageId: string }).messageId
          : undefined;
    const verdict = await userSaidClearly(client, {
      account: input.account,
      dossier: input.dossier,
      run: input.run,
      ...(messageId ? { messageId } : {}),
      targets: [name],
      // 动作词放宽到「把资料记下来/存起来」的各种说法：用户换个词不该被拒。
      verbs:
        action === "delete"
          ? ["删", "去掉", "移除", "不要", "拿掉", "取消", "别要", "清除"]
          : [
              "记住",
              "记下",
              "记一下",
              "记进",
              "记到",
              "记录",
              "保存",
              "存下",
              "存进",
              "存到",
              "存起来",
              "写上",
              "写进",
              "加上",
              "加进",
              "添加",
              "录入",
              "我有一条",
              "我有一支",
              "我有一台",
              "我用的是",
              "改成",
              "改成这个",
              "更新",
              "换成",
            ],
    });
    if (!verdict.ok)
      return {
        status: 409,
        body: { state: "needs_user_confirmation", reason: verdict.reason },
      };
    if (action === "delete") {
      if (!target)
        throw new ApiFailure("PROFILE_NOT_FOUND", 404, "账号里没有这条资料。");
      await deleteProfile(client, input.account, target.id);
      return { status: 200, body: { result: { removed: target.id } } };
    }
    if (action === "update") {
      if (!target) throw new ApiFailure("PROFILE_NOT_FOUND", 404, "账号里没有这条资料。");
      const profile = await updateProfile(client, input.account, target.id, {
        ...(args as Record<string, unknown>),
        baseRevision: target.revision,
      });
      return { status: 200, body: { result: profile } };
    }
    const profile = await createProfile(client, input.account, {
      ...(args as Record<string, unknown>),
      type,
    });
    return { status: 200, body: { result: profile } };
  }
  if (input.tool === "refs") {
    return {
      status: 200,
      body: { result: { items: await listRefs(client, input.account, input.dossier) } },
    };
  }
  if (input.tool === "usage") {
    return {
      status: 200,
      body: { result: await planUsage(client, input.account, input.dossier) },
    };
  }
  if (input.tool === "weather") {
    const view = await weatherView(client, input.account, input.dossier, {
      stopId: typeof args.stopId === "string" ? args.stopId : undefined,
      refresh: args.refresh === true,
    });
    return { status: 200, body: { result: view } };
  }
  if (input.tool === "sun") {
    const { plan } = await loadPlan(client, input.account, input.dossier);
    const destination = plan.document.destination;
    if (!destination)
      throw new ApiFailure("DESTINATION_REQUIRED", 409, "先确定拍摄地点和时区，太阳要按当地时间算。");
    const wanted =
      typeof args.stopId === "string"
        ? plan.document.stops.filter((stop) => stop.id === args.stopId)
        : plan.document.stops;
    if (typeof args.stopId === "string" && !wanted.length)
      throw new ApiFailure("STOP_NOT_FOUND", 404, "计划里没有这个停留点。");
    // 没有行程日期时按当地今天算，别用服务器的 UTC 日期。
    const today = localDayOf(new Date(), destination.timezone);
    const targets = wanted.length
      ? wanted.map((stop) => ({
          stopId: stop.id,
          name: stop.name,
          at: stopCenter(stop.geometry),
          day: stop.day,
          window: stop.window ?? null,
        }))
      : [
          {
            stopId: "destination",
            name: destination.name,
            at: destination.center,
            day: plan.document.days[0] ?? today,
            window: null,
          },
        ];
    return {
      status: 200,
      body: {
        result: {
          timezone: destination.timezone,
          items: targets.map((target) => ({
            stopId: target.stopId,
            name: target.name,
            day: target.day,
            sun: sunDay(target.at, target.day, destination.timezone),
            atWindow: sunAtWindow(target.at, target.window, destination.timezone),
          })),
          // 地形见光是另一回事：有就算给你，没有就如实说「未知」。
          terrain: wanted.length
            ? {
                available: wanted.some((stop) => Boolean(stop.light?.lit)),
                stops: wanted.map((stop) => ({
                  stopId: stop.id,
                  name: stop.name,
                  lit: stop.light?.lit ?? null,
                  basis: stop.light?.basis ?? null,
                })),
                note: "见光时段是从周围真实高程估的山影，约 90 米地表模型：建筑和树木分不出来；没有数据就是未知。",
              }
            : { available: false, note: "还没有停留点，没有地形可算。" },
        },
      },
    };
  }
  // 授权引用只认真正的消息 id。模型常把「用户原话」整段塞进来——那不是 id，
  // 当成没给，让服务端按这一轮的真实用户消息自己去核对。
  const uuidLike = (value: unknown): value is string =>
    typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
  const authorization = uuidLike(args.authorization)
    ? { messageId: args.authorization }
    : args.authorization &&
        typeof args.authorization === "object" &&
        uuidLike((args.authorization as { messageId?: unknown }).messageId)
      ? { messageId: (args.authorization as { messageId: string }).messageId }
      : undefined;
  const parsed = OpsBody.safeParse({
    ...(typeof args.baseRevision === "number" ? { baseRevision: args.baseRevision } : {}),
    ops: input.tool === "undo" ? [{ op: "canvas.undo" }] : Array.isArray(args.ops) ? args.ops : [],
    ...(authorization ? { authorization } : {}),
  });
  if (!parsed.success)
    throw new ApiFailure("INVALID_INPUT", 400, "这批动作的格式不对：检查 op 名称和必填字段。");
  const outcome = await applyOps(client, input.account, input.dossier, {
    baseRevision: parsed.data.baseRevision,
    ops: parsed.data.ops as Op[],
    actor: "agent",
    run: input.run,
    authorization: parsed.data.authorization,
  });
  if (outcome.pending)
    // 还没生效：只交出待批的修改，不说已经改好了。
    return {
      status: 409,
      body: {
        state: "pending",
        approvalId: outcome.pending.approvalId,
        pending: outcome.pending,
        revision: outcome.revision,
      },
    };
  const stopIds = [
    ...new Set(
      outcome.applied.flatMap((entry) => {
        const result = (entry.result ?? {}) as Record<string, any>;
        const ids: string[] = [];
        if (result.stop?.id) ids.push(String(result.stop.id));
        if (Array.isArray(result.stops))
          for (const stop of result.stops) if (stop?.id) ids.push(String(stop.id));
        return ids;
      }),
    ),
  ];
  const conflicts = outcome.plan.conflicts ?? [];
  return {
    status: 200,
    body: {
      result: {
        revision: outcome.revision,
        state: outcome.plan.state,
        applied: outcome.applied,
        pending: null,
        stopIds,
        conflicts,
        ...(conflicts.length > 0
          ? {
              conflictNote: `当前计划存在 ${conflicts.length} 条转场/时段冲突，建议顺手微调对应停留点窗口消掉红字提示。`,
            }
          : {}),
      },
    },
    publish: outcome.applied.length ? { kind: "ops", outcome } : undefined,
  };
}
