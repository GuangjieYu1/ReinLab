import { randomUUID } from "node:crypto";
import type pg from "pg";
import type {
  MemberRole,
  SwarmRoute,
  BusEntry,
  Claim,
  Evidence,
  Intervention,
  InterventionKind,
  MemberLogItem,
  Review,
  SwarmMember,
  SwarmPlan,
  SwarmRoutePlan,
  SwarmReport,
  SwarmRun,
  SwarmRunState,
  SwarmSnapshot,
  SwarmTask,
  BoardPost,
  Cny,
  SwarmContract,
  ContractResult,
  GapMatrix,
  Lane,
} from "@reinlab/contracts";
import { ApiFailure } from "../api/errors";
import type { Database } from "../db/database";
import type { KernelService } from "../kernel/service";
import type { ProbeAssetInput, SensingBus } from "../sensing/bus";
import { PREFLIGHT_RULE_VERSION, runPreflight, type PreflightRequest, type PreflightResult } from "../sensing/preflight";
import { normalizeUrl, readDocumentAsset } from "../sensing/documents";
import { planFromContract, resolveClaimBinding } from "./contract";
import { bindArchiveDatabase, publishArchive } from "./archive";
import {
  cancelPendingActions,
  classifyError,
  enqueueAction,
  evaluateSoftWatermark,
  MAX_ACTION_RETRIES,
  RETRY_BACKOFF_MS,
  type SwarmAction,
} from "./driver";
import {
  buildCoverage,
  closeRound,
  computeProjection,
  coverageGaps,
  emitProgress,
  projectLanes,
  type Cut,
  type Projection,
} from "./coverage";
import {
  backfillOnce,
  configureDeliveryRuntime,
  deliverContractResult as deliverDraft,
  localObservationBackfill,
  maybeExtractDeliveryBeforeFreeze,
  settleAndFreeze,
  type Candidate,
  type DeliveryReviewIssue,
  type DeliveryReviewRecord,
  type Exhaust,
  type FinishCause,
} from "./delivery";
import { labelOf, loadFold, projectEvents } from "./project";
import {
  cardLabel,
  createSwarmCard,
  readSwarmCard,
  requireLiveCard,
  type SwarmCardKind,
} from "./cards";
import {
  buildReport,
  contextPacket,
  claimEvidenceIds,
  claimRow,
  evidenceRow,
  findSubmission,
  latestClaims,
  loadApproaches,
  loadClaim,
  loadEvidence,
  MAX_EVIDENCE_PER_SUBMISSION,
  putApproach,
  putClaim,
  putEvidence,
  readApproach,
  readClaim,
  readEvidence,
  recordSubmission,
  loadReviews,
  readReview,
  reviewClaim,
  type SubmissionResult,
} from "./blackboard";

/** 队员累计名额：完全沿用 DSH 的 maxMembers=16（负责人之外最多 16 个队员）。 */
const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

export const MAX_MEMBERS = 16;
/** 额度下限（12-swarm.md §3）：最少 4 轮 / 30 分钟，只做下限，不强制耗满。 */
export const MIN_ROUNDS = 4;
export const MIN_MINUTES = 30;

/** MVP-3 第二批接通的全部干预（契约 §2：1 的三种 + 3 的四种）。 */
export const INTERVENTIONS_READY: InterventionKind[] = [
  "stop_route",
  "pause",
  "resume",
  "finish",
  "mention",
  "redirect",
  "add_member",
  "extend",
];

/** 计时中（活动时长在走）的状态。 */
const TIMED = new Set<SwarmRunState>(["running", "near_limit", "finishing"]);
/** 已经结束的状态。 */
const TERMINAL = new Set<SwarmRunState>([
  "done",
  "partial",
  "unresolved",
  "cancelled",
  "failed",
]);

type SwarmKernel = {
  submit(
    account: string,
    runId: string,
    options?: {
      newSession?: boolean;
      prompt?: string;
      mode?: "assist" | "explore" | "swarm" | "creative";
      model?: string;
      dispatchKey?: string;
    },
  ): Promise<{ runId: string; sessionId: string; resume: boolean }>;
  isLive(runId: string): boolean;
  queuePrompt: KernelService["queuePrompt"];
  cancel: KernelService["cancel"];
};

export type SwarmDeps = {
  db: Database;
  kernel: SwarmKernel;
  /** 内核用的模型名：名册要显示真实模型，而不是页面猜的。 */
  model: string;
  /** 控制面进程的启动时刻：用来认出「这次运行是上一个进程留下的」。 */
  processStartedAt?: number;
  /** v2 感知总线（按已鉴权成员上下文注入）：探针与提交质检用。 */
  sensingBus?: SensingBus;
  /** 收尾兜底的单次无工具模型抽取（main.ts 注入真实模型通道）。 */
  extractCandidates?: (input: {
    account?: string;
    dossier?: string | null;
    text: string;
    evidence: Evidence[];
    signal: AbortSignal;
  }) => Promise<{ json: unknown; usage?: { inputTokens: number; outputTokens: number } }>;
  /** 冻结前宿主单轮结构化收敛抽取（本机 Magpie，零费用；可选）。 */
  extractDelivery?: (input: {
    account: string;
    runId: string;
    contract: SwarmContract;
    claims: unknown[];
    evidence: unknown[];
    probes: unknown[];
    items?: import("@reinlab/contracts").EvidencePackItem[];
    documents?: unknown[];
    narrative: string | null;
  }) => Promise<{ data: import("@reinlab/contracts").SwarmJson; bindings?: unknown[] } | null>;
  /** 发布成功后安全回调（例如研究定稿 markDirty）；异常只记录日志，绝不回滚 publish。 */
  onDeliveryPublished?: (account: string, runId: string) => Promise<unknown> | unknown;
  /** 费用预留/结算守卫（与模型代理同一个 guard）。 */
  spendGuard?: {
    reserve: (input: {
      account: string;
      dossier: string;
      run: string;
      requestKey: string;
      reservedCny?: number | null;
      inputTokensUpper?: number;
      outputTokensUpper?: number;
    }) => Promise<any>;
    settle: (input: {
      account: string;
      dossier: string;
      run: string;
      requestKey: string;
      known: boolean;
      actualCny: number | null;
      usage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number };
      reservation?: unknown;
    }) => Promise<any>;
    release: (input: {
      account: string;
      dossier: string;
      run: string;
      requestKey: string;
      reservation?: unknown;
    }) => Promise<any>;
  };
};

type PlanBounds = {
  minRounds?: number;
  minMinutes?: number;
  defaultRounds?: number;
  defaultMinutes?: number;
  maxRounds?: number;
  maxMinutes?: number;
};

/** 计划里路线最少要有的样子；负责人给的不合乎契约就拒绝，不替它编。 */
function readPlan(value: unknown, bounds: PlanBounds = {}): SwarmPlan {
  const plan = (value ?? {}) as Partial<SwarmPlan>;
  const routes = Array.isArray(plan.routes) ? plan.routes : [];
  const roster = Array.isArray(plan.roster) ? plan.roster : [];
  if (!plan.question || typeof plan.question !== "string") throw new ApiFailure("SWARM_PLAN_INVALID", 400, "计划缺少研究问题。");
  if (!routes.length) throw new ApiFailure("SWARM_PLAN_INVALID", 400, "计划里至少要有一条路线。");
  const minRounds = bounds.minRounds ?? MIN_ROUNDS;
  const minMinutes = bounds.minMinutes ?? MIN_MINUTES;
  const rawRounds = Number(plan.limits?.rounds ?? bounds.defaultRounds ?? minRounds);
  const rawMinutes = Number(plan.limits?.minutes ?? bounds.defaultMinutes ?? minMinutes);
  const rounds = Number.isSafeInteger(rawRounds) && rawRounds >= minRounds ? rawRounds : minRounds;
  const minutes = Number.isSafeInteger(rawMinutes) && rawMinutes >= minMinutes ? rawMinutes : minMinutes;
  if (bounds.maxRounds !== undefined && rounds > bounds.maxRounds)
    throw new ApiFailure(
      "SWARM_PLAN_INVALID",
      400,
      `计划的轮数不能超过契约上限 ${bounds.maxRounds} 轮。`,
    );
  if (bounds.maxMinutes !== undefined && minutes > bounds.maxMinutes)
    throw new ApiFailure(
      "SWARM_PLAN_INVALID",
      400,
      `计划的时长不能超过契约上限 ${bounds.maxMinutes} 分钟。`,
    );
  return {
    version: 0,
    question: plan.question,
    scope: typeof plan.scope === "string" ? plan.scope : "",
    qualityCriteria: Array.isArray(plan.qualityCriteria) ? plan.qualityCriteria.map(String) : [],
    routes: routes.map((route, index) => ({
      id: String(route?.id ?? `r${index + 1}`),
      title: String(route?.title ?? `路线 ${index + 1}`),
      idea: String(route?.idea ?? ""),
      differsBy: String(route?.differsBy ?? ""),
    })),
    roster: roster.length
      ? roster.map((entry) => ({
          role: (entry?.role ?? "researcher") as SwarmMember["role"],
          count: Number(entry?.count ?? 1),
          model: String(entry?.model ?? ""),
          ...(Array.isArray(entry?.routeIds) ? { routeIds: entry.routeIds.map(String) } : {}),
        }))
      : defaultRoster(),
    limits: { rounds, minutes },
    needsConfirm: true,
  };
}

export function defaultRoster(): SwarmPlan["roster"] {
  return [
    { role: "lead", count: 1, model: "" },
    { role: "researcher", count: 3, model: "" },
    { role: "critic", count: 1, model: "" },
    { role: "verifier", count: 1, model: "" },
  ];
}

type RunRow = {
  run_id: string;
  dossier_id: string;
  question: string;
  state: SwarmRunState;
  phase: "independent" | "cross";
  round: number;
  plan_version: number;
  limit_rounds: number;
  limit_minutes: number;
  active_ms: string | number;
  active_since: Date | null;
  members_used: number;
  kickoff_at: Date | null;
  lead_session: string | null;
  projected_seq: string | number;
  state_reason: string | null;
  end_reason: SwarmRun["endReason"] | null;
  delegation: SwarmRun["delegation"] | null;
  started_at: Date | null;
  ended_at: Date | null;
  /** 用户改过方向、等负责人交新版本计划：交了就直接接着做，不再等确认。 */
  redirect_pending?: boolean;
  /** 负责人写的成稿（report.narrative）。 */
  narrative?: string | null;
  /** 上次「覆盖提醒」时的「提到但没查」数量（D2 去重水位）。 */
  coverage_mentioned?: number | null;
  /** v2 契约与持久驱动元数据（旧 run 默认 0 / null）。 */
  contract?: SwarmContract | null;
  contract_revision?: number;
  driver_version?: number;
  barrier_crossed_at?: Date | string | null;
  finish_reason?: string | null;
  finish_deadline?: Date | string | null;
};

/** 一条运行的研究投影：所有接口都从这里算，页面不自己推断。 */
export class SwarmService {
  /** 已经核对过「是不是上一个进程留下的」的运行，一次进程只核一次。 */
  private readonly recovered = new Set<string>();

  constructor(private readonly dependencies: SwarmDeps) {
    bindArchiveDatabase(this.dependencies.db);
    configureDeliveryRuntime({
      database: {
        withAccount: (account, work) => this.dependencies.db.withAccount(account, work),
      },
      extractCandidates: this.dependencies.extractCandidates,
      extractDelivery: this.dependencies.extractDelivery,
      spendGuard: this.dependencies.spendGuard,
      settleTerminal: async (client, account, runId, reason) => {
        await this.settleTerminal(client, account, runId, reason, { emitReport: false });
      },
      emitRun: async (client, account, runId) => {
        await this.emitRun(client, account, runId);
      },
      createDivergenceCard: async (client, account, row) => {
        await this.createDivergenceCard(client, account, row as RunRow);
      },
      validateBackfillEvidence: async (client, context, evidenceId, index) => {
        await this.validateBackfillEvidence(client, context, evidenceId, index);
      },
    });
  }

  /** 收尾兜底候选的证据复核：与提交同一套 probe/文档/定位检查，不跳过。 */
  private async validateBackfillEvidence(
    client: pg.PoolClient,
    context: { account: string; runId: string; member: string; targetKey?: string },
    evidenceId: string,
    index: number,
  ): Promise<void> {
    const row = (
      await client.query(
        "select * from swarm_evidence where account_id=$1 and run_id=$2 and id::text=$3",
        [context.account, context.runId, evidenceId],
      )
    ).rows[0] as Record<string, any> | undefined;
    if (!row)
      throw new ApiFailure("EVIDENCE_INVALID", 400, `evidence[${index}] 证据不在本次运行。`, {
        path: `evidence[${index}]`,
      });
    const probeId = row.probe_id ? String(row.probe_id) : null;
    if (probeId) {
      const probe = (
        await client.query(
          "select * from swarm_probe where account_id=$1 and run_id=$2 and id::text=$3",
          [context.account, context.runId, probeId],
        )
      ).rows[0] as Record<string, any> | undefined;
      if (!probe)
        throw new ApiFailure("probe_not_in_run", 422, `证据引用的探针 ${probeId} 不属于本运行。`, {
          path: `evidence[${index}].probeId`,
        });
      if (probe.passed !== true)
        throw new ApiFailure("probe_not_passed", 422, "失败探针不能作为资产证据。", {
          path: `evidence[${index}].probeId`,
        });
      if (context.targetKey && String(probe.target_key ?? "") !== context.targetKey)
        throw new ApiFailure("probe_target_mismatch", 422, "探针目标与候选不一致。", {
          path: `evidence[${index}].probeId`,
        });
    }
  }

  // ── 运行 ──────────────────────────────────────────

  /**
   * 发起前的写入段：同档案已有没结束的群研就返回它，否则建 run 行 + swarm_run。
   * 放进调用方的事务里，和 Idempotency-Key 的回执一起提交。
   */
  async createRun(
    client: pg.PoolClient,
    account: string,
    dossierId: string,
    question: string,
    options?: {
      contract?: SwarmContract;
      driverVersion?: number;
      autoPlan?: boolean;
      /** 自动开跑时是否在这里入队 start:v1；委托接单会自己入队统一的 start 动作。 */
      enqueueStart?: boolean;
      /** 新委托/蓝图/补洞要求全新 run：已有活跃 run 或撞唯一索引时 409 CASE_BUSY。 */
      requireFresh?: boolean;
      /** 蓝图预览时已校验并落库的实际路线；未传保持旧默认路线逻辑。 */
      blueprintRoutes?: SwarmRoutePlan[];
    },
  ): Promise<{ runId: string; existing: boolean }> {
    const requireFresh = options?.requireFresh === true;
    const caseMembers = async (): Promise<string[]> => {
      if (!requireFresh) return [dossierId];
      const own = (
        await client.query(
          "select dossier_id, canonical_id from research_case where account_id=$1 and dossier_id=$2",
          [account, dossierId],
        )
      ).rows[0] as { dossier_id?: string; canonical_id?: string | null } | undefined;
      if (!own?.dossier_id) return [dossierId];
      const rootId = String(own.canonical_id ?? own.dossier_id);
      const rows = (
        await client.query(
          `select dossier_id from research_case
            where account_id=$1 and (dossier_id=$2 or canonical_id=$2)`,
          [account, rootId],
        )
      ).rows as Array<{ dossier_id?: string }>;
      const members = new Set<string>([rootId, dossierId]);
      for (const entry of rows) if (entry.dossier_id) members.add(String(entry.dossier_id));
      return [...members];
    };
    const findActiveRun = async (members: string[]): Promise<string | null> => {
      const found = (
        await client.query(
          `select run_id from swarm_run
            where account_id=$1 and dossier_id = any($2::uuid[])
              and state not in ('done','partial','unresolved','cancelled','failed')
            order by created_at desc, run_id desc limit 1`,
          [account, members],
        )
      ).rows[0] as { run_id?: string } | undefined;
      return found?.run_id ? String(found.run_id) : null;
    };
    const members = await caseMembers();
    if (requireFresh) {
      const activeRunId = await findActiveRun(members);
      if (activeRunId)
        throw new ApiFailure("CASE_BUSY", 409, "上一轮研究还没结束，请等它结束后重试。", {
          activeRunId,
        });
    }
    const row = (
      await client.query(
        `select sr.run_id, r.state kernel_state
           from swarm_run sr
           join run r on r.account_id=sr.account_id and r.id=sr.run_id
          where sr.account_id=$1 and sr.dossier_id=$2
            and sr.state not in ('done','partial','unresolved','cancelled','failed')
          order by sr.created_at desc limit 1`,
        [account, dossierId],
      )
    ).rows[0] as { run_id: string; kernel_state: string } | undefined;
    if (row) {
      // 内核运行已经终态失败/取消时，不复用那条死运行（否则永远卡在 409 RUN_NOT_STARTABLE）。
      if (row.kernel_state === "failed" || row.kernel_state === "cancelled") {
        await client.query(
          `update swarm_run
              set state='failed',
                  end_reason=coalesce(end_reason, 'error'),
                  state_reason=coalesce(state_reason, '上一次内核启动失败，已自动收尾；现在已为你重新发起。'),
                  active_since=null,
                  ended_at=coalesce(ended_at, now()),
                  updated_at=now()
            where account_id=$1 and run_id=$2`,
          [account, row.run_id],
        );
      } else {
        if (requireFresh)
          throw new ApiFailure("CASE_BUSY", 409, "上一轮研究还没结束，请等它结束后重试。", {
            activeRunId: String(row.run_id),
          });
        return { runId: String(row.run_id), existing: true };
      }
    }
    if (requireFresh) await client.query("savepoint research_create_run_fresh");
    try {
    const runId = randomUUID();
    const contract = options?.contract;
    const driverVersion = options?.driverVersion ?? (contract ? 2 : 0);
    const autonomous = contract
      ? (contract.interactionPolicy ?? "autonomous") !== "confirm_plan"
      : false;
    // 契约自动接单只用于 autonomous；confirm_plan 保留澄清/确认流程（autoPlan 可显式预生成计划）。
    const autoPlan = contract ? autonomous || options?.autoPlan === true : false;
    const budgetCny = contract ? contract.budget.maxCny : 1;
    await client.query(
      `insert into run(id,account_id,dossier_id,role_id,mode,request_id,state,budget_cny,input)
       values($1,$2,$3,'bench-swarm','swarm',$4,'queued',$5,$6)`,
      [
        runId,
        account,
        dossierId,
        randomUUID(),
        budgetCny,
        JSON.stringify({ query: question }),
      ],
    );
    if (contract) {
      const rounds = contract.budget.rounds;
      const minutes = contract.budget.minutes;
      const startRunning = autonomous;
      const crossImmediately =
        startRunning && (contract.mode === "audit" || contract.mode === "supplement");
      const state = startRunning ? "running" : autoPlan ? "awaiting_confirm" : "clarifying";
      const planVersion = autoPlan ? 1 : 0;
      const now = new Date();
      await client.query(
        `insert into swarm_run(account_id,run_id,dossier_id,question,state,phase,round,plan_version,
           limit_rounds,limit_minutes,state_reason,contract,contract_revision,driver_version,
           barrier_crossed_at,started_at,active_since)
         values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,1,$13,$14,$15,$16)`,
        [
          account,
          runId,
          dossierId,
          question,
          state,
          crossImmediately ? "cross" : "independent",
          startRunning ? 1 : 0,
          planVersion,
          rounds,
          minutes,
          autoPlan && !autonomous ? "等你确认计划" : null,
          JSON.stringify(contract),
          driverVersion,
          crossImmediately ? now : null,
          startRunning ? now : null,
          startRunning ? now : null,
        ],
      );
      if (autoPlan) {
        const generated = planFromContract(contract, options?.blueprintRoutes);
        const document: SwarmPlan = {
          ...generated,
          version: 1,
          roster: generated.roster.map((entry) => ({
            ...entry,
            model: entry.model || this.dependencies.model,
          })),
          needsConfirm: !autonomous,
        };
        await client.query(
          `insert into swarm_plan(account_id,run_id,version,document,needs_confirm,confirmed_at)
           values($1,$2,1,$3,$4,case when $4 then null else now() end)`,
          [account, runId, JSON.stringify(document), !autonomous],
        );
        for (const route of document.routes)
          await this.insertApproach(client, account, runId, route);
        if (autonomous && options?.enqueueStart !== false)
          await enqueueAction(client, {
            account,
            runId,
            key: "start:v1",
            kind: "start",
            payload: { planVersion: 1 },
          });
      }
    } else {
      await client.query(
        `insert into swarm_run(account_id,run_id,dossier_id,question,state)
         values($1,$2,$3,$4,'clarifying')`,
        [account, runId, dossierId, question],
      );
    }
    await client.query(
      `insert into swarm_event(account_id,run_id,dossier_id,type,data,source)
       values($1,$2,$3,'run',$4,'control')`,
      [account, runId, dossierId, JSON.stringify(await this.runOf(client, account, runId))],
    );
    if (requireFresh) await client.query("release savepoint research_create_run_fresh");
    return { runId, existing: false };
    } catch (error) {
      if (
        requireFresh &&
        typeof (error as { code?: unknown } | null)?.code === "string" &&
        (error as { code: string }).code === "23505"
      ) {
        await client.query("rollback to savepoint research_create_run_fresh");
        const activeRunId = await findActiveRun(members);
        throw new ApiFailure("CASE_BUSY", 409, "上一轮研究还没结束，请等它结束后重试。", {
          ...(activeRunId ? { activeRunId } : {}),
        });
      }
      throw error;
    }
  }

  /** 建一条路线登记；v2 契约路线把 targetId 记在 tags 里，快照按计划路线也带出 targetId。 */
  private async insertApproach(
    client: pg.PoolClient,
    account: string,
    runId: string,
    route: SwarmPlan["routes"][number],
  ): Promise<void> {
    await client.query(
      `insert into swarm_approach(account_id,run_id,route_id,title,idea,approach_family,tags,state)
       values($1,$2,$3,$4,$5,$6,$7,'active')
       on conflict (account_id,run_id,route_id) do nothing`,
      [
        account,
        runId,
        route.id,
        route.title,
        route.idea,
        route.idea.slice(0, 40),
        JSON.stringify(route.targetId ? [route.targetId] : []),
      ],
    );
  }

  /** 起负责人会话进入澄清；同一档案已有未结束的群研时返回它，不新开。 */
  async start(
    account: string,
    dossierId: string,
    question: string,
  ): Promise<{ runId: string; sessionId: string; resume: boolean }> {
    const created = await this.dependencies.db.withAccount(account, (client) =>
      this.createRun(client, account, dossierId, question),
    );
    return this.begin(account, created.runId, question, created.existing);
  }

  /** 真正把这一轮跑起来（建 run 行之后调用，或接着已有的运行）。 */
  async begin(
    account: string,
    runId: string,
    question: string,
    resume = false,
  ): Promise<{ runId: string; sessionId: string; resume: boolean }> {
    if (resume) {
      // 同一档案重复发起点开的还是同一个运行。澄清阶段用户又说了一句，
      // 就按同一段会话接着澄清；已经开跑的运行不再因为一次点开就多烧一轮。
      const state = await this.dependencies.db.withAccount(account, async (client) =>
        String(
          (
            await client.query(
              "select state from swarm_run where account_id=$1 and run_id=$2",
              [account, runId],
            )
          ).rows[0]?.state ?? "",
        ),
      );
      const sessionId = await this.dependencies.db.withAccount(account, async (client) =>
        String(
          (
            await client.query(
              `select s.session_id from dsh_session s
                 join swarm_run r on r.account_id=s.account_id and r.dossier_id=s.dossier_id
                where s.account_id=$1 and r.run_id=$2 and s.mode='swarm'
                order by s.created_at desc limit 1`,
              [account, runId],
            )
          ).rows[0]?.session_id ?? "",
        ),
      );
      if (state !== "clarifying") return { runId, sessionId, resume: true };
      const started = await this.dependencies.kernel.submit(account, runId, {
        mode: "swarm",
        prompt: question,
      });
      return { runId, sessionId: started.sessionId, resume: true };
    }
    const started = await this.dependencies.kernel.submit(account, runId, {
      mode: "swarm",
      prompt: clarificationPrompt(question),
    });
    return { runId, sessionId: started.sessionId, resume: started.resume };
  }

  private async row(client: pg.PoolClient, account: string, runId: string): Promise<RunRow> {
    const row = (
      await client.query(
        `select run_id,dossier_id,question,state,phase,round,plan_version,limit_rounds,limit_minutes,
                active_ms,active_since,members_used,kickoff_at,lead_session,projected_seq,
                state_reason,end_reason,delegation,started_at,ended_at,redirect_pending,narrative,coverage_mentioned,
                contract,contract_revision,driver_version,barrier_crossed_at,finish_reason,finish_deadline
           from swarm_run where account_id=$1 and run_id=$2`,
        [account, runId],
      )
    ).rows[0];
    if (!row) throw new ApiFailure("RUN_NOT_FOUND", 404, "这次群研不存在。");
    return row as RunRow;
  }

  /** 计时：进入计时状态开始走，离开时结账；页面只显示服务端算好的累计。 */
  private accumulate(row: RunRow, now = new Date()): number {
    const base = Number(row.active_ms ?? 0);
    if (!row.active_since || !TIMED.has(row.state)) return base;
    return base + Math.max(0, now.getTime() - new Date(row.active_since).getTime());
  }

  private async usage(client: pg.PoolClient, runId: string): Promise<{
    cost: Cny;
    tokens: number | null;
  }> {
    const row = (
      await client.query(
        `select count(*)::int requests,
                count(*) filter (where not known)::int unknown_requests,
                sum(cost_cny)::text known_cny,
                sum(input_tokens)::bigint in_tokens,
                sum(output_tokens)::bigint out_tokens,
                count(*) filter (where input_tokens is null or output_tokens is null)::int unknown_tokens
           from usage_record where run_id=$1`,
        [runId],
      )
    ).rows[0];
    const requests = Number(row.requests);
    const unknown = Number(row.unknown_requests);
    const tokensUnknown = Number(row.unknown_tokens);
    // 用量未知就是未知：不把缺的当成 0 一起加起来（12-swarm.md §3）。
    const tokens =
      requests > 0 && tokensUnknown === 0
        ? Number(row.in_tokens ?? 0) + Number(row.out_tokens ?? 0)
        : null;
    const value = requests > 0 && unknown === 0 && row.known_cny !== null ? Number(row.known_cny) : null;
    return { cost: { value, known: value !== null }, tokens };
  }

  private async runOf(client: pg.PoolClient, account: string, runId: string): Promise<SwarmRun> {
    const row = await this.row(client, account, runId);
    const usage = await this.usage(client, runId);
    return {
      id: row.run_id,
      dossierId: row.dossier_id,
      question: row.question,
      state: row.state,
      phase: row.phase,
      round: row.round,
      planVersion: row.plan_version,
      limits: { rounds: row.limit_rounds, minutes: row.limit_minutes },
      used: {
        rounds: row.round,
        activeMs: this.accumulate(row),
        cost: usage.cost,
        tokens: usage.tokens,
      },
      members: { used: row.members_used, max: MAX_MEMBERS as 16 },
      ...(row.state_reason ? { stateReason: row.state_reason } : {}),
      ...(row.end_reason ? { endReason: row.end_reason } : {}),
      delegation: row.delegation ?? null,
      startedAt: row.started_at ? row.started_at.toISOString() : null,
      endedAt: row.ended_at ? row.ended_at.toISOString() : null,
      driverVersion: Number(row.driver_version ?? 0),
      contractRevision: Number(row.contract_revision ?? 0),
      barrierCrossedAt: row.barrier_crossed_at
        ? new Date(row.barrier_crossed_at).toISOString()
        : null,
      finishReason: row.finish_reason ?? null,
      finishDeadline: row.finish_deadline
        ? new Date(row.finish_deadline).toISOString()
        : null,
    };
  }

  async run(account: string, runId: string): Promise<SwarmRun> {
    return this.dependencies.db.withAccountSnapshot(account, (client) =>
      this.runOf(client, account, runId),
    );
  }

  /** 本档案的群研运行，新的在前（契约 §2 列表）。 */
  async list(account: string, dossierId: string): Promise<{ runs: SwarmRun[] }> {
    const runs = await this.dependencies.db.withAccountSnapshot(account, async (client) => {
      const rows = (
        await client.query(
          `select s.run_id,s.question,s.state,s.phase,s.round,s.plan_version,s.limit_rounds,s.limit_minutes,
                  s.active_ms,s.active_since,s.members_used,s.state_reason,s.end_reason,s.started_at,s.ended_at,
                  s.driver_version,s.contract_revision,s.barrier_crossed_at,s.finish_reason,s.finish_deadline,
                  coalesce(u.unknown_requests,0)::int unknown_requests,
                  coalesce(u.requests,0)::int requests,
                  u.known_cny::text known_cny,
                  u.in_tokens,u.out_tokens,u.unknown_tokens
             from swarm_run s
             left join lateral (
               select count(*)::int requests,
                      count(*) filter (where not known)::int unknown_requests,
                      sum(cost_cny) known_cny,
                      sum(input_tokens)::bigint in_tokens,
                      sum(output_tokens)::bigint out_tokens,
                      count(*) filter (where input_tokens is null or output_tokens is null)::int unknown_tokens
                 from usage_record where run_id = s.run_id
             ) u on true
            where s.account_id=$1 and s.dossier_id=$2
            order by s.created_at desc limit 20`,
          [account, dossierId],
        )
      ).rows;
      return rows.map((row) => {
        const requests = Number(row.requests);
        const known = requests > 0 && Number(row.unknown_requests) === 0 && row.known_cny !== null;
        const tokens =
          requests > 0 && Number(row.unknown_tokens) === 0
            ? Number(row.in_tokens ?? 0) + Number(row.out_tokens ?? 0)
            : null;
        return {
          id: String(row.run_id),
          dossierId,
          question: String(row.question),
          state: row.state as SwarmRunState,
          phase:
            row.phase === "cross" || Number(row.round) >= 3
              ? ("cross" as const)
              : ("independent" as const),
          round: Number(row.round),
          planVersion: Number(row.plan_version),
          limits: { rounds: Number(row.limit_rounds), minutes: Number(row.limit_minutes) },
          used: {
            rounds: Number(row.round),
            activeMs: this.accumulate({
              ...(row as unknown as RunRow),
              state: row.state as SwarmRunState,
            }),
            cost: { value: known ? Number(row.known_cny) : null, known },
            tokens,
          },
          members: { used: Number(row.members_used), max: MAX_MEMBERS as 16 },
          ...(row.state_reason ? { stateReason: String(row.state_reason) } : {}),
          ...(row.end_reason ? { endReason: row.end_reason as SwarmRun["endReason"] } : {}),
          startedAt: row.started_at ? new Date(row.started_at).toISOString() : null,
          endedAt: row.ended_at ? new Date(row.ended_at).toISOString() : null,
          driverVersion: Number(row.driver_version ?? 0),
          contractRevision: Number(row.contract_revision ?? 0),
          barrierCrossedAt: row.barrier_crossed_at
            ? new Date(row.barrier_crossed_at).toISOString()
            : null,
          finishReason: row.finish_reason ?? null,
          finishDeadline: row.finish_deadline
            ? new Date(row.finish_deadline).toISOString()
            : null,
        } satisfies SwarmRun;
      });
    });
    return { runs };
  }

  // ── 计划 ──────────────────────────────────────────

  /** 负责人通过 research_plan 工具交上来的计划：入库并等用户确认。 */
  /** 改方向之后负责人交了新版本计划、问题本身变了：要用户批一次范围（契约 §5 swarm_scope）。 */
  private async maybeScopeCard(
    client: pg.PoolClient,
    account: string,
    runId: string,
  ): Promise<void> {
    const row = (
      await client.query(
        `select plan_version, dossier_id, state from swarm_run where account_id=$1 and run_id=$2`,
        [account, runId],
      )
    ).rows[0];
    if (!row || Number(row.plan_version) < 2) return;
    // 比的是两份计划文档里的问题：run.question 是发起时那句，改方向后要看新版本。
    const previous = (
      await client.query(
        `select document->>'question' question from swarm_plan
          where account_id=$1 and run_id=$2 and version=$3`,
        [account, runId, Number(row.plan_version) - 1],
      )
    ).rows[0];
    const current = (
      await client.query(
        `select document->>'question' question from swarm_plan
          where account_id=$1 and run_id=$2 and version=$3`,
        [account, runId, Number(row.plan_version)],
      )
    ).rows[0];
    const before = String(previous?.question ?? "");
    const after = String(current?.question ?? "");
    if (!before || !after || before === after) return;
    // 只有「问题本身变了」才要批：只是措辞调整（互相包含）不算扩大范围。
    const normalize = (text: string) => text.replace(/\s+/g, "").replace(/[，。、；：]/g, "");
    const a = normalize(before);
    const b = normalize(after);
    if (a && b && (a.includes(b) || b.includes(a))) return;
    const card = await createSwarmCard(client, {
      account,
      runId,
      dossierId: String(row.dossier_id),
      kind: "swarm_scope",
      title: "问题范围变了，需要你确认",
      payload: {
        from: Number(row.plan_version) - 1,
        to: Number(row.plan_version),
        changes: [`原问题：${before.slice(0, 100)}`, `新问题：${after.slice(0, 100)}`],
      },
    });
    if (card.created)
      await client.query(
        `update swarm_run set state='awaiting_confirm', state_reason=$3, updated_at=now()
         where account_id=$1 and run_id=$2 and state in ('running','near_limit')`,
        [account, runId, "问题范围变了，等你确认新版本计划"],
      );
  }

  async publishPlan(
    account: string,
    runId: string,
    input: unknown,
  ): Promise<{ version: number }> {
    return this.dependencies.db.withAccount(account, async (client) => {
      const row = await this.row(client, account, runId);
      if (TERMINAL.has(row.state)) throw new ApiFailure("RUN_ENDED", 409, "这次群研已经结束。");
      const driverManaged = Number(row.driver_version ?? 0) >= 2 && !!row.contract;
      const plan = readPlan(
        input,
        driverManaged
          ? {
              minRounds: 1,
              minMinutes: 1,
              defaultRounds: row.contract!.budget.rounds,
              defaultMinutes: row.contract!.budget.minutes,
              maxRounds: row.contract!.budget.rounds,
              maxMinutes: row.contract!.budget.minutes,
            }
          : {},
      );
      const version = row.plan_version + 1;
      // 改方向之后给前端比差异用：上一版和新版各改了什么（契约 §1 diffFrom）。
      const previous = (
        await client.query(
          "select document from swarm_plan where account_id=$1 and run_id=$2 order by version desc limit 1",
          [account, runId],
        )
      ).rows[0]?.document as SwarmPlan | undefined;
      const changes: string[] = [];
      if (previous) {
        if (previous.question && previous.question !== plan.question)
          changes.push(`研究问题：${previous.question.slice(0, 60)} → ${plan.question.slice(0, 60)}`);
        if (previous.scope && previous.scope !== plan.scope)
          changes.push(`范围：${previous.scope.slice(0, 60)} → ${plan.scope.slice(0, 60)}`);
        const before = new Map((previous.routes ?? []).map((route) => [route.id, route.title]));
        for (const route of plan.routes) {
          const old = before.get(route.id);
          if (!old) changes.push(`新增路线 ${route.id}：${route.title}`);
          else if (old !== route.title) changes.push(`路线 ${route.id}：${old} → ${route.title}`);
          before.delete(route.id);
        }
        for (const [id, title] of before) changes.push(`去掉路线 ${id}：${title}`);
        if (previous.limits?.rounds !== plan.limits.rounds || previous.limits?.minutes !== plan.limits.minutes)
          changes.push(
            `额度：${previous.limits?.rounds} 轮 / ${previous.limits?.minutes} 分钟 → ${plan.limits.rounds} 轮 / ${plan.limits.minutes} 分钟`,
          );
      }
      const document: SwarmPlan = {
        ...plan,
        version,
        needsConfirm: !row.redirect_pending,
        ...(previous ? { diffFrom: { version: previous.version, changes: changes.slice(0, 8) } } : {}),
        roster: plan.roster.map((entry) => ({ ...entry, model: entry.model || this.dependencies.model })),
      };
      await client.query(
        `insert into swarm_plan(account_id,run_id,version,document) values($1,$2,$3,$4)`,
        [account, runId, version, JSON.stringify(document)],
      );
      // 改方向之后交上来的新版本：直接接着做；只有问题范围变了才要用户批一次（swarm_scope）。
      const afterRedirect = Boolean(row.redirect_pending);
      await client.query(
        `update swarm_run set plan_version=$3, limit_rounds=$4, limit_minutes=$5,
           state=$6, state_reason=$7, redirect_pending=false, question=$8, updated_at=now()
         where account_id=$1 and run_id=$2`,
        [
          account,
          runId,
          version,
          document.limits.rounds,
          document.limits.minutes,
          afterRedirect ? "running" : "awaiting_confirm",
          afterRedirect ? null : "等你确认计划",
          document.question,
        ],
      );
      if (afterRedirect) await this.maybeScopeCard(client, account, runId);
      await this.emitRun(client, account, runId);
      await this.emitSimple(client, account, runId, "plan", document);
      return { version };
    });
  }

  /** 确认计划：用户可改轮数/时长（不低于下限）；版本不符 409 并带最新计划。 */
  async confirmPlan(
    account: string,
    runId: string,
    input: { planVersion: number; limits?: { rounds?: number; minutes?: number } },
  ): Promise<{ run: SwarmRun }> {
    let driverStartEnqueued = false;
    const outcome = await this.dependencies.db.withAccount(account, async (client) => {
      const row = await this.row(client, account, runId);
      if (row.plan_version !== input.planVersion) {
        const latest = await this.planOf(client, account, runId);
        throw new ApiFailure("PLAN_STALE", 409, "计划已经有新版本，请按最新版本确认。", {
          planVersion: row.plan_version,
          plan: latest,
        });
      }
      if (row.state !== "awaiting_confirm")
        throw new ApiFailure("PLAN_NOT_PENDING", 409, "这次群研现在不在等确认计划。");
      const driverManaged = Number(row.driver_version ?? 0) >= 2 && !!row.contract;
      const rounds = Number(input.limits?.rounds ?? row.limit_rounds);
      const minutes = Number(input.limits?.minutes ?? row.limit_minutes);
      const minRounds = driverManaged ? 1 : MIN_ROUNDS;
      const minMinutes = driverManaged ? 1 : MIN_MINUTES;
      if (!Number.isSafeInteger(rounds) || rounds < minRounds)
        throw new ApiFailure("LIMIT_TOO_LOW", 400, `轮数不能低于 ${minRounds} 轮。`);
      if (!Number.isSafeInteger(minutes) || minutes < minMinutes)
        throw new ApiFailure("LIMIT_TOO_LOW", 400, `时长不能低于 ${minMinutes} 分钟。`);
      if (driverManaged) {
        const contract = row.contract!;
        if (rounds > contract.budget.rounds)
          throw new ApiFailure(
            "LIMIT_ABOVE_CONTRACT",
            400,
            `轮数不能超过契约上限 ${contract.budget.rounds} 轮。`,
          );
        if (minutes > contract.budget.minutes)
          throw new ApiFailure(
            "LIMIT_ABOVE_CONTRACT",
            400,
            `时长不能超过契约上限 ${contract.budget.minutes} 分钟。`,
          );
      }
      await client.query(
        `update swarm_plan set confirmed_at=now() where account_id=$1 and run_id=$2 and version=$3`,
        [account, runId, row.plan_version],
      );
      const crossNow =
        driverManaged &&
        !row.barrier_crossed_at &&
        (row.contract!.mode === "audit" || row.contract!.mode === "supplement");
      await client.query(
        `update swarm_run set state='running', round=1, limit_rounds=$3, limit_minutes=$4,
           phase=case when $5 then 'cross' else phase end,
           barrier_crossed_at=case when $5 then now() else barrier_crossed_at end,
           started_at=coalesce(started_at, now()), active_since=now(), state_reason=null, updated_at=now()
         where account_id=$1 and run_id=$2`,
        [account, runId, rounds, minutes, crossNow],
      );
      // 用户点确认时负责人可能刚说完「还在待确认」：那句在当时不算错，但用户读到就过期了。
      // 确认落库之后立刻补一条系统说明，别让人以为卡住了（E8）。
      const staleDelivers = (
        await client.query(
          `select seq, data from swarm_event
            where account_id=$1 and run_id=$2 and type='bus'
              and data->>'type'='deliver' and data->>'from'='lead'
              and source='control'
              and (data->>'text') ~ '(待确认|还没确认|未被确认|不能建队)'
              and seq > coalesce((select max(seq) from swarm_event
                                   where account_id=$1 and run_id=$2 and type='bus'
                                     and data->>'type'='system'), 0)
            order by seq desc limit 1`,
          [account, runId],
        )
      ).rows[0];
      if (staleDelivers)
        await this.emitSimple(client, account, runId, "bus", {
          seq: 0,
          at: new Date().toISOString(),
          type: "system",
          from: "system",
          to: "user",
          text: "（上一条「计划还卡在待确认」已经过期：计划已确认，团队已开跑。）",
          refs: {},
        } satisfies BusEntry);
      await this.emitRun(client, account, runId);
      const plan = await this.planOf(client, account, runId);
      // 路线是确认后才真正建出来的：立刻推 route 事件，页面不用等刷新（E6）。
      for (const route of plan?.routes ?? []) {
        const existing = (
          await client.query(
            "select 1 from swarm_approach where account_id=$1 and run_id=$2 and route_id=$3",
            [account, runId, route.id],
          )
        ).rowCount;
        if (!existing)
          await this.insertApproach(client, account, runId, route);
        await this.emitSimple(client, account, runId, "route", {
          id: route.id,
          title: route.title,
          idea: route.idea,
          approachFamily: route.idea.slice(0, 40),
          tags: route.targetId ? [route.targetId] : [],
          state: "active",
          ...(route.targetId ? { targetId: route.targetId } : {}),
          taskIds: [],
          memberIds: [],
        } satisfies SwarmRoute);
      }
      if (driverManaged) {
        await enqueueAction(client, {
          account,
          runId,
          key: `start:v${row.plan_version}`,
          kind: "start",
          payload: { planVersion: row.plan_version },
        });
        driverStartEnqueued = true;
      }
      return { plan };
    });
    // 确认之后真正开跑：同一段会话接着干，不新建会话。
    // 澄清那一轮可能还没让出会话：重试几次；仍不行就留给人话说明，
    // 由那一轮结束时自动接上（onTurnEnd 第 1 轮会用开跑指令）。
    //
    // 开跑指令只发一次：真实验收里确认与「继续」并发，同一句「用户已确认计划」
    // 进了两遍（时间线 seq 5806、5807），一个运行同时跑两回合，后一条把前一条的
    // handle 顶掉，于是「结束」停不住团队。
    if (driverStartEnqueued) return { run: await this.run(account, runId) };
    const kickoff = kickoffPrompt(outcome.plan);
    let started = false;
    for (let attempt = 0; attempt < 8 && !started; attempt += 1) {
      started = await this.dependencies.kernel
        .submit(account, runId, { mode: "swarm", prompt: kickoff })
        .then(() => true)
        .catch(() => false);
      if (!started) await new Promise((resolve) => setTimeout(resolve, 700));
    }
    if (started)
      await this.dependencies.db.withAccount(account, (client) =>
        client.query(
          "update swarm_run set kickoff_at=coalesce(kickoff_at, now()), updated_at=now() where account_id=$1 and run_id=$2",
          [account, runId],
        ),
      );
    if (!started)
      await this.dependencies.db.withAccount(account, async (client) => {
        const row = await this.row(client, account, runId);
        if (row.state !== "running") return;
        await client.query(
          "update swarm_run set state_reason=$3, updated_at=now() where account_id=$1 and run_id=$2",
          [account, runId, "负责人的上一轮还没让出会话，这一轮结束后会自动接上"],
        );
        await this.emitRun(client, account, runId);
      });
    return { run: await this.run(account, runId) };
  }

  /**
   * 进程重启后的恢复（13-swarm-contract.md §7.4）：这一轮在本次进程启动之前就结束了、
   * 而研究状态还是「在跑」，说明它是上一个进程留下的。照实标成暂停并写明原因——
   * 成员、任务、额度都不重置，继续时按 DSH 任务板接着做。
   */
  private async recoverIfInterrupted(
    client: pg.PoolClient,
    account: string,
    row: RunRow,
  ): Promise<RunRow> {
    // v2 由 SwarmDriver 接管恢复，快照读取绝不能把在途运行误标成 paused。
    if (Number(row.driver_version ?? 0) >= 2) return row;
    if (this.recovered.has(row.run_id)) return row;
    this.recovered.add(row.run_id);
    const startedAt = this.dependencies.processStartedAt;
    if (!startedAt || !TIMED.has(row.state)) return row;
    if (this.dependencies.kernel.isLive(row.run_id)) return row;
    const last = (
      await client.query(
        "select max(ended_at) ended_at from dsh_turn where account_id=$1 and run_id=$2",
        [account, row.run_id],
      )
    ).rows[0]?.ended_at;
    const endedAt = last ? new Date(last).getTime() : 0;
    if (endedAt >= startedAt) return row;
    await this.settleTiming(client, account, row);
    const next = (
      await client.query(
        `update swarm_run set state='paused', active_since=null,
           state_reason='已从中断恢复：上一次进程在运行中结束了，可以继续', updated_at=now()
         where account_id=$1 and run_id=$2
         returning run_id,dossier_id,question,state,phase,round,plan_version,limit_rounds,limit_minutes,
           active_ms,active_since,members_used,projected_seq,state_reason,end_reason,delegation,
           started_at,ended_at,contract,contract_revision,driver_version,barrier_crossed_at,
           finish_reason,finish_deadline`,
        [account, row.run_id],
      )
    ).rows[0] as RunRow;
    await this.emitRun(client, account, row.run_id);
    return next;
  }

  private async planOf(
    client: pg.PoolClient,
    account: string,
    runId: string,
  ): Promise<SwarmPlan | null> {
    const row = (
      await client.query(
        `select document from swarm_plan where account_id=$1 and run_id=$2 order by version desc limit 1`,
        [account, runId],
      )
    ).rows[0];
    return row ? (row.document as SwarmPlan) : null;
  }

  /** 这次群研还在跑吗（没到终态）。内核据此决定轮次之间怎么标 run 行。 */
  async isActive(account: string, runId: string): Promise<boolean> {
    const state = await this.dependencies.db.withAccountSnapshot(account, async (client) =>
      String(
        (
          await client.query(
            "select state from swarm_run where account_id=$1 and run_id=$2",
            [account, runId],
          )
        ).rows[0]?.state ?? "",
      ),
    );
    return state !== "" && !TERMINAL.has(state as SwarmRunState);
  }

  /**
   * 这一轮负责人对用户说的话：一条「负责人 → 用户」的通信 + 负责人记录里的正文。
   * 不开出口的话，开跑之后负责人的话在页面上就没了（验收里的 E4）。
   */
  async onTurnOutput(account: string, runId: string, text: string): Promise<void> {
    await this.dependencies.db.withAccount(account, async (client) => {
      const row = await this.row(client, account, runId).catch(() => null);
      const trimmed = text.slice(0, 4000);
      // 计划已经确认、团队已经开跑，负责人却还在说「计划还卡在待确认」：
      // 那是它上一回合的旧印象，照实纠正成一条系统说明，别当成它现在说的话。
      const stale = /待确认|还没确认|未被确认|未确认/.test(trimmed) && row && row.state !== "awaiting_confirm";
      if (stale) {
        await this.emitSimple(client, account, runId, "bus", {
          seq: 0,
          at: new Date().toISOString(),
          type: "system",
          from: "system",
          to: "user",
          text: "负责人刚才那句「计划还没确认」是上一回合的旧印象：计划已经确认，团队已经开跑。",
          refs: {},
        } satisfies BusEntry);
        return;
      }
      await this.emitSimple(client, account, runId, "bus", {
        seq: 0,
        at: new Date().toISOString(),
        type: "deliver",
        from: "lead",
        to: "user",
        text: trimmed,
        refs: {},
      } satisfies BusEntry);
      await this.emitSimple(client, account, runId, "member_log", {
        member: "lead",
        kind: "output",
        text: trimmed,
        at: new Date().toISOString(),
      });
    });
  }

  /** 内核挂钩：会话里又落了一条事件就折算一次。 */
  async onRunEvent(account: string, runId: string): Promise<void> {
    await this.project(account, runId);
  }

  // ── 折算 ──────────────────────────────────────────

  /**
   * 把 DSH 会话里新增的事件折算成研究事件。可以反复调用：只处理 projected_seq 之后的。
   */
  async project(account: string, runId: string): Promise<number> {
    const { db } = this.dependencies;
    return db.withAccount(account, async (client) => {
      // 同一运行可能同时被内核回调与页面快照触发折算：先锁运行行，
      // 后到的请求会看到已推进的 projected_seq，避免同一批 DSH 事件重复投影。
      await client.query(
        "select run_id from swarm_run where account_id=$1 and run_id=$2 for update",
        [account, runId],
      );
      let row = await this.row(client, account, runId);
      row = await this.recoverIfInterrupted(client, account, row);
      // 快到额度：一回合可能跑很久（负责人一次派完所有任务），不能等他这一轮结束
      // 才标 near_limit——到了 80% 时长就切过去，页面才有机会给追加建议。
      if (row.state === "running") {
        const active = this.accumulate(row);
        if (active >= row.limit_minutes * 60_000 * 0.8) {
          const updated = (
            await client.query(
              `update swarm_run set state='near_limit',
                 state_reason=$3, updated_at=now()
               where account_id=$1 and run_id=$2 and state='running'
               returning run_id,dossier_id,question,state,phase,round,plan_version,limit_rounds,limit_minutes,
                 active_ms,active_since,members_used,kickoff_at,lead_session,projected_seq,
                 state_reason,end_reason,delegation,started_at,ended_at,
                 redirect_pending,narrative,coverage_mentioned,contract,contract_revision,driver_version,
                 barrier_crossed_at,finish_reason,finish_deadline`,
              [
                account,
                runId,
                `快到额度了（已用 ${Math.round(active / 60_000)} 分钟 / ${row.limit_minutes} 分钟）`,
              ],
            )
          ).rows[0] as RunRow | undefined;
          if (updated) {
            row = updated;
            await this.emitReport(client, account, runId, row.plan_version, row.state_reason);
            await this.emitRun(client, account, runId);
            await this.nudgeDeliveryIfNeeded(
              client,
              account,
              runId,
              Number(row.plan_version ?? 1),
              Number(row.round ?? 1),
            ).catch(() => false);
          }
        }
      }
      const cursor = Number(row.projected_seq ?? 0);
      const events = (
        await client.query(
          `select seq,action,payload,session_id from event
            where account_id=$1 and run_id=$2 and kind='dsh' and seq > $3
            order by seq limit 500`,
          [account, runId, cursor],
        )
      ).rows.map((row) => ({
        seq: row.seq,
        action: row.action,
        payload: row.payload,
        // pg 给的是 session_id：折算层要的是 sessionId，别在这里断了归属。
        sessionId: row.session_id ?? null,
      }));
      if (!events.length) return 0;
      const state = await loadFold(client, account, runId);
      const plan = await this.planOf(client, account, runId);
      const leadSession =
        row.lead_session ??
        (
          await client.query(
            `select session_id from dsh_session
              where account_id=$1 and dossier_id=$2 and mode='swarm'
              order by created_at desc limit 1`,
            [account, row.dossier_id],
          )
        ).rows[0]?.session_id ??
        null;
      state.leadSession = leadSession ? String(leadSession) : null;
      const context = {
        account,
        runId,
        dossierId: row.dossier_id,
        planVersion: row.plan_version,
        round: row.round,
        model: this.dependencies.model,
        leadSession: state.leadSession,
        routeIds: (plan?.routes ?? []).map((route) => route.id),
      };
      await projectEvents(client, context, events, state);
      const last = Number(events[events.length - 1].seq);
      await client.query(
        `update swarm_run set projected_seq=$3, members_used=greatest(members_used,$4), updated_at=now()
         where account_id=$1 and run_id=$2`,
        [account, runId, last, state.members.size > 0 ? state.members.size - 1 : 0],
      );
      // 名册变了就把运行行也刷新一次，页面顶栏的累计队员立刻对得上。
      if (state.members.size > 0) await this.emitRun(client, account, runId);
      return last;
    });
  }

  // ── 快照 / 时间线 / 事件 ───────────────────────────

  /** 锁内重算 v2 投影并在语义变化时写 progress 事件（相同不发）。 */
  private async refreshProgress(
    client: pg.PoolClient,
    account: string,
    runId: string,
    row: RunRow,
  ): Promise<number | null> {
    if (Number(row.driver_version ?? 0) < 2 || !row.contract) return null;
    if (TERMINAL.has(row.state)) return null;
    const seq = Number(
      (
        await client.query(
          "select coalesce(max(seq),0)::bigint seq from swarm_event where account_id=$1 and run_id=$2",
          [account, runId],
        )
      ).rows[0]?.seq ?? 0,
    );
    const cut: Cut = {
      account,
      runId,
      planVersion: Number(row.plan_version ?? 1),
      round: Number(row.round ?? 0),
      seq,
    };
    const view = await computeProjection(client, cut);
    return emitProgress(
      client,
      {
        account,
        runId,
        dossierId: row.dossier_id,
        planVersion: Number(row.plan_version ?? 1),
        round: Number(row.round ?? 0),
        model: this.dependencies.model,
        leadSession: (row as any).lead_session ?? null,
        routeIds: [],
      },
      row.phase,
      view,
    );
  }

  async snapshot(
    account: string,
    runId: string,
    options: { readOnly?: boolean } = {},
  ): Promise<SwarmSnapshot> {
    if (!options.readOnly) {
      await this.project(account, runId);
      // 加人卡批准之后：真的多出队员才算「已执行」（B12：回执按实际写）。
      await this.settleAddMembers(account, runId).catch(() => undefined);
      // 送达确认：对方会话里真的出现了这条消息，才把「已排队」改成「已送到」。
      await this.settleDeliveries(account, runId).catch(() => undefined);
    }
    return this.dependencies.db.withAccountSnapshot(account, async (client) => {
      const row = await this.row(client, account, runId);
      const run = await this.runOf(client, account, runId);
      const plan = await this.planOf(client, account, runId);
      const fold = await loadFold(client, account, runId);
      const posts = await this.posts(client, account, runId);
      const interventions = await this.interventions(client, account, runId);
      const approvals = (
        await client.query(
          `select id from approval where account_id=$1 and run_id=$2 and state='pending' order by created_at`,
          [account, runId],
        )
      ).rows.map((approval) => String(approval.id));
      const cursor = Number(
        (
          await client.query(
            "select coalesce(max(seq),0)::bigint seq from swarm_event where account_id=$1 and run_id=$2",
            [account, runId],
          )
        ).rows[0]?.seq ?? 0,
      );
      // 名册上的「在干什么」按真实活动算，不按上一次采样：
      // 队员在跑工具就显示运行中，安静下来才算空闲（验收里一直是 idle 的就在这）。
      const activity = (
        await client.query(
          `select data->>'member' member, max(at) last_at
             from swarm_event where account_id=$1 and run_id=$2 and type='member_log'
            group by 1`,
          [account, runId],
        )
      ).rows;
      const lastActive = new Map<string, number>(
        activity.map((entry) => [String(entry.member), new Date(entry.last_at).getTime()]),
      );
      const live = this.dependencies.kernel.isLive(runId);
      const active = TIMED.has(run.state);
      const now = Date.now();
      const members = [...fold.members.values()];
      // 开跑前也要有负责人这一行（E5）：DSH 不给负责人成员事件，按负责人会话补上。
      const leadSession =
        row.lead_session ??
        (
          await client.query(
            `select session_id from dsh_session
              where account_id=$1 and dossier_id=$2 and mode='swarm'
              order by created_at desc limit 1`,
            [account, row.dossier_id],
          )
        ).rows[0]?.session_id ??
        null;
      if (!members.some((member) => member.id === "lead") && leadSession)
        members.unshift({
          id: "lead",
          role: "lead",
          label: labelOf("lead"),
          tags: [],
          model: this.dependencies.model,
          context: "fresh",
          state: live ? "running" : "idle",
          sessionId: String(leadSession),
        });
      for (const member of members) {
        if (member.state === "failed" || member.state === "creating") continue;
        if (member.id === "lead") {
          member.state = live ? "running" : "idle";
          continue;
        }
        const last = lastActive.get(member.id);
        const busy = active && last !== undefined && now - last < 120_000;
        member.state = busy ? "running" : member.state === "running" ? "idle" : member.state;
      }

      // 黑板：结论 + 证据 + 阶段结果（核实没接通，所以没有 verified）。
      const claims: Claim[] = await latestClaims(client, account, runId, { limit: 200 });
      const evidence: Evidence[] = await loadEvidence(client, account, runId);
      const publishedDelivery = (
        await client.query(
          `select version, report, contract_result from swarm_delivery
            where account_id=$1 and run_id=$2 and archive_state='published'
            order by version desc limit 1`,
          [account, runId],
        )
      ).rows[0] as { version?: number; report?: unknown; contract_result?: unknown } | undefined;
      const latestArchiveState = (
        await client.query(
          `select archive_state from swarm_delivery
            where account_id=$1 and run_id=$2 order by version desc limit 1`,
          [account, runId],
        )
      ).rows[0]?.archive_state as "pending" | "published" | "failed" | undefined;
      const parseMaybe = (value: unknown): any => {
        if (typeof value === "string") {
          try {
            return JSON.parse(value);
          } catch {
            return null;
          }
        }
        return value ?? null;
      };
      const report: SwarmReport | null = publishedDelivery?.report
        ? (parseMaybe(publishedDelivery.report) as SwarmReport)
        : await buildReport(client, {
            account,
            runId,
            version: row.plan_version,
            stateReason: row.state_reason,
            runState: run.state,
            limits: run.limits,
            used: { rounds: run.used.rounds, activeMs: run.used.activeMs },
            narrative: row.narrative ?? null,
          });
      let gapMatrix: GapMatrix | null = null;
      let lanes: Lane[] = [];
      let contractResult: ContractResult | null = null;
      const contractRow = parseMaybe(row.contract) as any;
      if (Number(row.driver_version ?? 0) >= 2 && contractRow?.version === 2) {
        const projection = await computeProjection(client, {
          account,
          runId,
          planVersion: Number(row.plan_version ?? 1),
          round: Number(row.round ?? 0),
          seq: cursor,
        });
        gapMatrix = projection.gapMatrix;
        lanes = projection.lanes;
        if (publishedDelivery?.contract_result)
          contractResult = parseMaybe(publishedDelivery.contract_result) as ContractResult;
      }
      const reviews: Review[] = await loadReviews(client, account, runId);
      // 路线状态按最后一条 route 事件走（运行结束时会发 stopped），没有事件才用默认。
      const routeEvents = (
        await client.query(
          `select distinct on (data->>'id') data from swarm_event
            where account_id=$1 and run_id=$2 and type='route'
            order by data->>'id', seq desc`,
          [account, runId],
        )
      ).rows.map((row) => row.data as SwarmRoute);
      const knownRoutes = new Map(routeEvents.map((route) => [route.id, route]));
      const registered = await loadApproaches(client, account, runId);
      const registeredById = new Map(registered.map((route) => [route.id, route]));
      const tasksOf = (routeId: string) =>
        [...fold.tasks.values()].filter((task) => task.routeId === routeId).map((task) => task.id);
      const membersOf = (routeId: string) =>
        [...fold.members.values()]
          .filter((member) => member.tags.includes(routeId))
          .map((member) => member.id);
      const planRoutes = (plan?.routes ?? []).map((route) => {
        const settled = knownRoutes.get(route.id);
        const approach = registeredById.get(route.id);
        return {
          id: route.id,
          title: approach?.title ?? route.title,
          idea: approach?.idea || route.idea,
          approachFamily: approach?.approachFamily || route.idea.slice(0, 40),
          tags: approach?.tags ?? settled?.tags ?? [],
          state: approach?.state ?? settled?.state ?? ("active" as const),
          ...(approach?.gap ?? settled?.gap ? { gap: approach?.gap ?? settled?.gap } : {}),
          ...(approach?.blockedReason ?? settled?.blockedReason
            ? { blockedReason: approach?.blockedReason ?? settled?.blockedReason }
            : {}),
          ...(approach?.reopenReason ?? settled?.reopenReason
            ? { reopenReason: approach?.reopenReason ?? settled?.reopenReason }
            : {}),
          ...(route.targetId ? { targetId: route.targetId } : {}),
          taskIds: tasksOf(route.id),
          memberIds: membersOf(route.id),
        };
      });
      // 插件新登记、计划里没有的路线也要出现（同义不新开，新开就是真新路线）。
      const extraRoutes = registered
        .filter((route) => !planRoutes.some((entry) => entry.id === route.id))
        .map((route) => ({
          ...route,
          taskIds: tasksOf(route.id),
          memberIds: membersOf(route.id),
        }));
      const routes = [...planRoutes, ...extraRoutes];
      return {
        run,
        plan,
        members: members.sort((a, b) => (a.role === "lead" ? -1 : b.role === "lead" ? 1 : a.id < b.id ? -1 : 1)),
        tasks: [...fold.tasks.values()].sort((a, b) => (a.id < b.id ? -1 : 1)),
        routes,
        posts,
        claims,
        evidence,
        reviews,
        interventions,
        report,
        // 覆盖情况：快照里现算，页面不看工具也看得到（D2）。
        coverage: report?.coverage ?? null,
        pendingApprovals: approvals,
        cursor,
        contract: row.contract ?? null,
        ...(gapMatrix ? { gapMatrix } : {}),
        ...(lanes.length ? { lanes } : {}),
        ...(contractResult ? { contractResult } : {}),
        ...(latestArchiveState ? { archiveState: latestArchiveState } : {}),
      } satisfies SwarmSnapshot;
    });
  }

  async timeline(
    account: string,
    runId: string,
    after: number,
    limit: number,
    options: { readOnly?: boolean } = {},
  ): Promise<{ entries: BusEntry[]; next: number | null }> {
    if (!options.readOnly) await this.project(account, runId);
    const rows = await this.dependencies.db.withAccountSnapshot(account, (client) =>
      client.query(
        `select seq,data from swarm_event
          where account_id=$1 and run_id=$2 and type='bus' and seq > $3
          order by seq limit $4`,
        [account, runId, after, limit],
      ),
    );
    const entries = rows.rows.map((row) => ({ ...(row.data as BusEntry), seq: Number(row.seq) }));
    return {
      entries,
      next: rows.rows.length === limit ? Number(rows.rows[rows.rows.length - 1].seq) : null,
    };
  }

  /** SSE 帧来源：把 seq 之后的全部研究事件按契约的帧形状给出去（含队员记录）。 */
  async events(
    account: string,
    runId: string,
    after: number,
    limit = 200,
    options: { readOnly?: boolean } = {},
  ): Promise<{ seq: number; at: string; runId: string; dossierId: string; type: string; data: unknown }[]> {
    if (!options.readOnly) await this.project(account, runId);
    const rows = await this.dependencies.db.withAccountSnapshot(account, async (client) => {
      const run = await this.row(client, account, runId);
      const events = await client.query(
        `select seq,at,type,data from swarm_event
          where account_id=$1 and run_id=$2 and seq > $3
          order by seq limit $4`,
        [account, runId, after, limit],
      );
      return { dossierId: run.dossier_id, rows: events.rows };
    });
    return rows.rows.map((row) => ({
      seq: Number(row.seq),
      at: new Date(row.at).toISOString(),
      runId,
      dossierId: rows.dossierId,
      type: String(row.type),
      data: row.data,
    }));
  }

  async memberLog(
    account: string,
    runId: string,
    memberId: string,
    after: number,
    options: { readOnly?: boolean } = {},
  ): Promise<{ items: MemberLogItem[]; next: number | null }> {
    if (!options.readOnly) await this.project(account, runId);
    const rows = await this.dependencies.db.withAccountSnapshot(account, (client) =>
      client.query(
        `select seq,data from swarm_event
          where account_id=$1 and run_id=$2 and type='member_log' and data->>'member'=$3 and seq > $4
          order by seq limit 200`,
        [account, runId, memberId, after],
      ),
    );
    const items = rows.rows.map((row) => ({ ...(row.data as MemberLogItem), seq: Number(row.seq) }));
    return { items, next: null };
  }

  // ── 留言 ──────────────────────────────────────────

  async posts(client: pg.PoolClient, account: string, runId: string): Promise<BoardPost[]> {
    const rows = (
      await client.query(
        `select id,col,author,body,at,seq,recipient,reply_to,answered,refs,scope from swarm_post
          where account_id=$1 and run_id=$2 order by seq`,
        [account, runId],
      )
    ).rows;
    return rows.map((row) => ({
      id: String(row.id),
      col: row.col,
      by: row.author,
      text: row.body,
      at: new Date(row.at).toISOString(),
      seq: Number(row.seq),
      to: row.recipient ?? null,
      ...(row.reply_to ? { replyTo: String(row.reply_to) } : {}),
      ...(row.answered !== null ? { answered: Boolean(row.answered) } : {}),
      refs: row.refs ?? {},
      ...(row.scope ? { scope: row.scope } : {}),
    })) as BoardPost[];
  }

  /** 用户在留言板发言；带 @队员 时同时生成一条 mention 干预（契约 §2 留言）。 */
  async createPost(
    account: string,
    runId: string,
    input: { col: BoardPost["col"]; text: string; to?: string; replyTo?: string },
  ): Promise<{ post: BoardPost; intervention: Intervention | null }> {
    return this.dependencies.db.withAccount(account, async (client) => {
      const row = await this.row(client, account, runId);
      if (TERMINAL.has(row.state) && input.col !== "question")
        throw new ApiFailure("RUN_ENDED", 409, "这次群研已经结束，只能补充提问。");
      const postId = randomUUID();
      await client.query(
        `insert into swarm_post(id,account_id,run_id,dossier_id,col,author,body,recipient,reply_to)
         values($1,$2,$3,$4,$5,'user',$6,$7,$8)`,
        [
          postId,
          account,
          runId,
          row.dossier_id,
          input.col,
          input.text,
          input.to ?? null,
          input.replyTo ?? null,
        ],
      );
      if (input.replyTo)
        await client.query(
          "update swarm_post set answered=true where account_id=$1 and id=$2",
          [account, input.replyTo],
        );
      const post = (await this.posts(client, account, runId)).find((entry) => entry.id === postId)!;
      // @队员：同时投递一条 mention 干预给指定队员，默认给负责人（回执分开显示）。
      const mentioned = /@([A-Za-z0-9_\-\u4e00-\u9fa5]+)/.exec(input.text)?.[1] ?? input.to ?? null;
      let intervention: Intervention | null = null;
      if (mentioned) {
        const id = randomUUID();
        await client.query(
          `insert into swarm_intervention(id,account_id,run_id,dossier_id,kind,text,target,state,result)
           values($1,$2,$3,$4,'mention',$5,$6,'received','已收下；负责人在下一段会看到这条。')`,
          [
            id,
            account,
            runId,
            row.dossier_id,
            input.text,
            JSON.stringify({ memberId: mentioned }),
          ],
        );
        intervention = (await this.interventions(client, account, runId)).find((entry) => entry.id === id)!;
      }
      await this.emitSimple(client, account, runId, "post", post);
      if (intervention) await this.emitSimple(client, account, runId, "intervention", intervention);
      return { post, intervention };
    });
  }

  // ── 干预 ──────────────────────────────────────────

  async interventions(client: pg.PoolClient, account: string, runId: string): Promise<Intervention[]> {
    const rows = (
      await client.query(
        `select id,kind,text,target,state,approval_id,result,at from swarm_intervention
          where account_id=$1 and run_id=$2 order by at`,
        [account, runId],
      )
    ).rows;
    return rows.map((row) => ({
      id: String(row.id),
      kind: row.kind as InterventionKind,
      ...(row.text ? { text: String(row.text) } : {}),
      ...(row.target ? { target: row.target } : {}),
      state: row.state,
      ...(row.approval_id ? { approvalId: String(row.approval_id) } : {}),
      ...(row.result ? { result: String(row.result) } : {}),
      at: new Date(row.at).toISOString(),
    }));
  }

  // ── v2 结算辅助 ───────────────────────────────────

  /** 契约交互策略：只有显式 confirm_plan 才挂起等用户；旧无契约 run 也按非 autonomous 处理。 */
  private isAutonomous(row: RunRow): boolean {
    const contract = row.contract;
    return !!contract && (contract.interactionPolicy ?? "autonomous") !== "confirm_plan";
  }

  /** 已花费用：取 usage_record 与费用预留两者较大值，避免同一笔双重计数。 */
  private async spentCny(
    client: pg.PoolClient,
    account: string,
    runId: string,
    options: { includeReserved?: boolean } = {},
  ): Promise<number> {
    const includeReserved = options.includeReserved !== false;
    const usage = (
      await client.query(
        "select coalesce(sum(cost_cny),0)::text known_cny from usage_record where run_id=$1",
        [runId],
      )
    ).rows[0] as { known_cny?: string | number } | undefined;
    const holds = (
      await client.query(
        includeReserved
          ? `select coalesce(sum(
                    case
                      when state='settled' then coalesce(actual_cny, reserved_cny)
                      when state in ('reserved','unknown') then reserved_cny
                      else 0
                    end
                  ), 0)::text committed_cny
             from swarm_spend_hold where account_id=$1 and run_id=$2`
          : `select coalesce(sum(
                    case
                      when state='settled' then coalesce(actual_cny, reserved_cny)
                      when state='unknown' then reserved_cny
                      else 0
                    end
                  ), 0)::text committed_cny
             from swarm_spend_hold where account_id=$1 and run_id=$2`,
        [account, runId],
      )
    ).rows[0] as { committed_cny?: string | number } | undefined;
    return Math.max(Number(usage?.known_cny ?? 0), Number(holds?.committed_cny ?? 0));
  }

  private async claimSettlementCounts(
    client: pg.PoolClient,
    account: string,
    runId: string,
  ): Promise<{
    claims: Claim[];
    pending: Claim[];
    verifiedCount: number;
    disputed: number;
  }> {
    const claims = await latestClaims(client, account, runId, { limit: 200 });
    const pending = claims.filter(
      (claim) =>
        claim.status === "candidate" ||
        claim.status === "awaiting_refute" ||
        claim.status === "awaiting_verify" ||
        claim.status === "disputed" ||
        claim.status === "insufficient",
    );
    const verifiedCount = Number(
      (
        await client.query(
          `select count(*)::int n from swarm_claim c
            where c.account_id=$1 and c.run_id=$2
              and c.verified_version = c.version and c.status='verified'
              and c.version = (select max(c2.version) from swarm_claim c2
                                where c2.account_id=c.account_id and c2.run_id=c.run_id and c2.id=c.id)`,
          [account, runId],
        )
      ).rows[0]?.n ?? 0,
    );
    const disputed = Number(
      (
        await client.query(
          `select count(*)::int n from swarm_claim
            where account_id=$1 and run_id=$2 and version=(
              select max(version) from swarm_claim c2
               where c2.account_id=$1 and c2.run_id=$2 and c2.id=swarm_claim.id
            ) and status in ('disputed','falsified')`,
          [account, runId],
        )
      ).rows[0]?.n ?? 0,
    );
    return { claims, pending, verifiedCount, disputed };
  }

  private async createDivergenceCard(
    client: pg.PoolClient,
    account: string,
    row: RunRow,
  ): Promise<void> {
    const claims = (await latestClaims(client, account, row.run_id, { limit: 50 }))
      .filter((claim) => claim.status === "disputed" || claim.status === "falsified")
      .slice(0, 8);
    if (!claims.length) return;
    await createSwarmCard(client, {
      account,
      runId: row.run_id,
      dossierId: row.dossier_id,
      kind: "swarm_divergence",
      title: "报告前还有分歧",
      payload: {
        claims: claims.map((claim) => ({
          id: claim.id,
          text: claim.text.slice(0, 200),
          sides: [
            `主张：${claim.text.slice(0, 160)}`,
            `反驳：${(claim.statusReason ?? "这一版还有未解决的反驳").slice(0, 160)}`,
          ],
        })),
      },
    });
  }

  /** 统一结算入口：写状态/原因/结束时间，终态时收尾名册任务路线，必要时建分歧卡。 */
  private async finalizeRunState(
    client: pg.PoolClient,
    account: string,
    row: RunRow,
    decision: {
      state: SwarmRunState;
      endReason?: SwarmRun["endReason"] | null;
      reason: string;
      createDivergenceCard?: boolean;
      finishReason?: string | null;
    },
  ): Promise<RunRow> {
    const terminal = TERMINAL.has(decision.state);
    await client.query(
      `update swarm_run set state=$3, state_reason=$4, end_reason=$5,
         active_since=null,
         finish_reason=coalesce($7, finish_reason),
         ended_at=case when $6 then coalesce(ended_at, now()) else ended_at end,
         updated_at=now()
       where account_id=$1 and run_id=$2`,
      [
        account,
        row.run_id,
        decision.state,
        decision.reason,
        decision.endReason ?? null,
        terminal,
        decision.finishReason ?? null,
      ],
    );
    if (terminal) await this.settleTerminal(client, account, row.run_id, decision.reason);
    if (decision.createDivergenceCard)
      await this.createDivergenceCard(client, account, row);
    return this.row(client, account, row.run_id);
  }

  /** 按本轮实际产出决定收尾状态：answered 且无分歧 → done/answered；autonomous 有分歧 → partial。 */
  private buildSettlement(
    row: RunRow,
    counts: { claims: Claim[]; pending: Claim[]; verifiedCount: number; disputed: number },
    flags: {
      answered: boolean;
      allBlocked: boolean;
      outOfTime?: boolean;
      outOfRounds?: boolean;
      hardLimit?: boolean;
    },
  ): {
    state: SwarmRunState;
    endReason: SwarmRun["endReason"];
    reason: string;
    createDivergenceCard: boolean;
  } {
    const autonomous = this.isAutonomous(row);
    const disputed = counts.disputed > 0;
    const head =
      counts.verifiedCount > 0
        ? `已核实 ${counts.verifiedCount} 条，还有 ${counts.pending.length} 条候选/待核实`
        : counts.pending.length > 0
          ? `没有通过核实的结论，${counts.pending.length} 条仍是候选或待核实`
          : "这一轮没有交出可核实的结论";
    const reason = disputed
      ? autonomous
        ? `${head}；有 ${counts.disputed} 条实证分歧，按部分完成交付（冲突双方保留在报告中）`
        : `${head}；报告前还有分歧，先看你决定按「有争议」写入还是再查一轮`
      : flags.answered
        ? `问题已回答并通过核实（${counts.verifiedCount} 条）`
        : flags.allBlocked
          ? `${head}；剩余路线全部阻塞，没有实质新机制`
          : flags.outOfTime
            ? `到达 ${row.limit_minutes} 分钟：${head}`
            : flags.outOfRounds
              ? `${head}；到达 ${row.limit_rounds} 轮`
              : flags.hardLimit
                ? `${head}；到达预算上限`
                : head;
    if (flags.answered && !disputed)
      return { state: "done", endReason: "answered", reason, createDivergenceCard: false };
    if (disputed) {
      const endReason: SwarmRun["endReason"] = flags.answered
        ? "answered"
        : flags.allBlocked
          ? "all_blocked"
          : "limit";
      if (autonomous)
        return { state: "partial", endReason, reason, createDivergenceCard: false };
      return {
        state: "awaiting_review",
        endReason,
        reason,
        createDivergenceCard: true,
      };
    }
    const endReason: SwarmRun["endReason"] = flags.allBlocked
      ? "all_blocked"
      : "limit";
    const unresolved =
      Number(row.driver_version ?? 0) >= 2 &&
      flags.allBlocked &&
      counts.verifiedCount === 0 &&
      counts.claims.length === 0;
    return {
      state: unresolved ? "unresolved" : "partial",
      endReason: Number(row.driver_version ?? 0) >= 2 ? endReason : flags.allBlocked ? "limit" : "limit",
      reason,
      createDivergenceCard: false,
    };
  }

  private userFinishDecision(
    row: RunRow,
    counts: { pending: Claim[]; verifiedCount: number; disputed: number },
  ): {
    state: SwarmRunState;
    endReason: SwarmRun["endReason"] | null;
    reason: string;
    createDivergenceCard: boolean;
  } {
    const pendingCount = counts.pending.length;
    const needReview = counts.disputed > 0 && !this.isAutonomous(row);
    const base =
      counts.verifiedCount > 0
        ? `你结束了这次群研：已核实 ${counts.verifiedCount} 条，另有 ${pendingCount} 条候选/有争议`
        : pendingCount > 0
          ? `你结束了这次群研：${pendingCount} 条结论没有通过核实，仍是候选`
          : "你结束了这次群研";
    if (needReview) {
      return {
        state: "awaiting_review",
        endReason: null,
        reason: `${base}；报告前还有分歧，先看你决定按「有争议」写入还是再查一轮。`,
        createDivergenceCard: true,
      };
    }
    return {
      state: "partial",
      endReason: "user_finished",
      reason: `${base}；已交付的产出保留。`,
      createDivergenceCard: false,
    };
  }

  /** 交付草稿是否已有非空 data（空对象/空数组/缺省都算没有）。 */
  private deliveryDraftHasData(raw: unknown): boolean {
    let root: unknown = raw;
    if (typeof raw === "string") {
      try {
        root = JSON.parse(raw);
      } catch {
        root = {};
      }
    }
    const draft = obj(obj(root).draft);
    const data = draft.data;
    if (data === null || data === undefined) return false;
    if (Array.isArray(data)) return data.length > 0;
    if (typeof data === "object") return Object.keys(data as Record<string, unknown>).length > 0;
    if (typeof data === "string") return data.trim().length > 0;
    return true;
  }

  /**
   * 80% 软水位首次切入 near_limit 且交付草稿尚无有效 data 时，幂等向负责人收件箱
   * 发一条优先交结构化结果的指令（key nudge:deliver:v${planVersion}:r${round}）。
   */
  async nudgeDeliveryIfNeeded(
    client: pg.PoolClient,
    account: string,
    runId: string,
    planVersion: number,
    round: number,
  ): Promise<boolean> {
    const row = (
      await client.query(
        `select driver_version, contract, delivery_draft
           from swarm_run where account_id=$1 and run_id=$2 for update`,
        [account, runId],
      )
    ).rows[0] as Record<string, any> | undefined;
    if (!row) return false;
    if (Number(row.driver_version ?? 0) < 2) return false;
    let contract: any = row.contract;
    if (typeof contract === "string") {
      try {
        contract = JSON.parse(contract);
      } catch {
        contract = null;
      }
    }
    if (!contract || Number(contract.version) !== 2) return false;
    if (this.deliveryDraftHasData(row.delivery_draft)) return false;
    let root = obj(row.delivery_draft);
    if (typeof row.delivery_draft === "string") {
      try {
        root = obj(JSON.parse(row.delivery_draft));
      } catch {
        root = {};
      }
    }
    const key = `nudge:deliver:v${planVersion}`;
    void round;
    const seen = Array.isArray(root.nudgeKeys) ? root.nudgeKeys.map(String) : [];
    if (seen.includes(key)) return false;
    const text = [
      "【软水位催交】已到达额度软水位（80%）。请立即停止新开检索与派发新任务。",
      "请优先调用 research_deliver 提交符合 deliverySchema 的结构化结果与 bindings，再调用 research_narrative 提交最终正文。",
      "bindings 只能引用黑板当前版与真实探针产物，禁止手填来源、坐标或未观察链接。",
    ].join("\n");
    await client.query(
      `insert into swarm_inbox(id,account_id,run_id,target,kind,text)
       values($1,$2,$3,'lead','instruction',$4)`,
      [randomUUID(), account, runId, text],
    );
    await client.query(
      `update swarm_run
          set delivery_draft = jsonb_set(
                case when jsonb_typeof(delivery_draft) = 'object' then delivery_draft else '{}'::jsonb end,
                '{nudgeKeys}', $3::jsonb, true),
              updated_at=now()
        where account_id=$1 and run_id=$2`,
      [account, runId, JSON.stringify([...seen, key])],
    );
    return true;
  }

  async onNearLimit(input: {
    account: string;
    runId: string;
    planVersion: number;
    round: number;
  }): Promise<void> {
    await this.dependencies.db.withAccount(input.account, (client) =>
      this.nudgeDeliveryIfNeeded(
        client,
        input.account,
        input.runId,
        input.planVersion,
        input.round,
      ),
    );
  }

  /** finishing 状态下本地结算（回合结束或收尾超时）：不再推进下一轮。 */
  private async settleFinishing(
    client: pg.PoolClient,
    account: string,
    row: RunRow,
    options: { forceFreeze?: boolean; timeout?: boolean } = {},
  ): Promise<RunRow> {
    if (TERMINAL.has(row.state)) return row;
    if (
      Number(row.driver_version ?? 0) >= 2 &&
      row.contract &&
      Number((row.contract as any).version) === 2
    ) {
      await this.settleFinishingV2(client, account, row, options);
      return this.row(client, account, row.run_id);
    }
    await this.settleTiming(client, account, row);
    const counts = await this.claimSettlementCounts(client, account, row.run_id);
    const finishReason = row.finish_reason ?? "user_finished";
    const auto =
      finishReason === "answered" ||
      finishReason === "all_blocked" ||
      finishReason === "limit";
    const active = Number(
      (
        await client.query(
          "select active_ms from swarm_run where account_id=$1 and run_id=$2",
          [account, row.run_id],
        )
      ).rows[0]?.active_ms ?? 0,
    );
    const outOfTime = active >= Number(row.limit_minutes) * 60_000;
    const outOfRounds = Number(row.round) >= Number(row.limit_rounds);
    const decision = auto
      ? this.buildSettlement(row, counts, {
          answered: finishReason === "answered",
          allBlocked: finishReason === "all_blocked",
          outOfTime: finishReason === "limit" && outOfTime,
          outOfRounds: finishReason === "limit" && outOfRounds,
          hardLimit: finishReason === "limit" && !outOfTime && !outOfRounds,
        })
      : this.userFinishDecision(row, counts);
    const updated = await this.finalizeRunState(client, account, row, decision);
    await this.emitReport(client, account, row.run_id, row.plan_version, decision.reason);
    await this.emitRun(client, account, row.run_id);
    return updated;
  }

  async createIntervention(
    account: string,
    runId: string,
    input: {
      kind: InterventionKind;
      text?: string;
      role?: MemberRole;
      target?: { memberId?: string; routeId?: string };
      limits?: { rounds?: number; minutes?: number };
    },
  ): Promise<{ intervention: Intervention; run: SwarmRun }> {
    if (!INTERVENTIONS_READY.includes(input.kind))
      throw new ApiFailure("INTERVENTION_UNSUPPORTED", 409, "这种干预还没接通（靠后阶段）。");
    if ((input.kind === "mention" || input.kind === "redirect") && !input.text?.trim())
      throw new ApiFailure("INTERVENTION_TEXT_REQUIRED", 400, "这句话要先写出来。");
    let finishOutcome: { cancelKernel?: boolean; finishing?: boolean } = {};
    const intervention = await this.dependencies.db.withAccount(account, async (client) => {
      const current = await this.row(client, account, runId);
      const id = randomUUID();
      await client.query(
        `insert into swarm_intervention(id,account_id,run_id,dossier_id,kind,text,target,state)
         values($1,$2,$3,$4,$5,$6,$7,'received')`,
        [
          id,
          account,
          runId,
          current.dossier_id,
          input.kind,
          input.text ?? null,
          input.target ? JSON.stringify(input.target) : null,
        ],
      );
      const outcome = await this.transition(client, account, current, input);
      if (outcome) finishOutcome = outcome;
      const intervention = (await this.interventions(client, account, runId)).find(
        (entry) => entry.id === id,
      )!;
      await this.emitSimple(client, account, runId, "intervention", intervention);
      await this.emitInterventionBus(client, account, runId, intervention);
      await this.emitRun(client, account, runId);
      return intervention;
    });
    // 说话（mention）与改方向（redirect）要真的到人 / 真的改：都在事务外提交一轮。
    if (input.kind === "mention" || input.kind === "redirect") {
      let settled = intervention;
      settled = await this.dependencies.db.withAccount(account, async (client) => {
        const current = await this.row(client, account, runId);
        const target = input.target?.memberId ?? null;
        if (input.kind === "redirect")
          await client.query(
            "update swarm_run set redirect_pending=true, updated_at=now() where account_id=$1 and run_id=$2",
            [account, runId],
          );
        await client.query(
          `update swarm_intervention set state='delivered', result=$3, updated_at=now()
             where account_id=$1 and id=$2`,
          [
            account,
            intervention.id,
            input.kind === "mention"
              ? `已投递给 ${target ?? "负责人"}，等它回应。`
              : "已改方向：受影响的任务停下、旧证据保留，负责人会出新的计划版本再继续。",
          ],
        );
        const applied = (await this.interventions(client, account, runId)).find(
          (entry) => entry.id === intervention.id,
        )!;
        await this.emitSimple(client, account, runId, "intervention", applied);
        await this.emitInterventionBus(client, account, runId, applied);
        if (current.state === "paused") {
          await client.query(
            `update swarm_run set state='running', state_reason=null,
               active_since=coalesce(active_since, now()), updated_at=now()
             where account_id=$1 and run_id=$2`,
            [account, runId],
          );
        }
        await this.emitRun(client, account, runId);
        return applied;
      });
      // 投递走 DSH 原生的收件箱：按收件人的会话排队，运行时在它的步骤边界插进去。
      // 不经工具返回（模型会把工具结果里的指令当成可疑注入拒掉），也不另起回合。
      const target = input.kind === "mention" && input.target?.memberId ? input.target.memberId : "lead";
      const bare = input.text!.trim();
      const text =
        input.kind === "mention"
          ? bare
          : `用户改方向：${bare}（受影响的任务停下、旧证据保留；先出新的计划版本再继续）`;
      const outcome = await this.deliverToInbox(account, runId, {
        target,
        kind: input.kind === "mention" ? "mention" : "redirect",
        text,
        // 送给会话的正文：@ 的话要带上「用户对 X 说」这层，收件箱里留原话便于确认送达。
        deliveryText:
          input.kind === "mention" ? `用户在 @${target}：${bare}` : text,
        interventionId: intervention.id,
      });
      if (!outcome.ok)
        await this.failMessage(account, runId, intervention.id, `没能送进去：${outcome.reason}`);
      return {
        intervention: await this.intervention(account, runId, intervention.id),
        run: await this.run(account, runId),
      };
    }
    if (input.kind === "add_member" || input.kind === "extend") {
      await this.dependencies.db.withAccount(account, async (client) => {
        const current = await this.row(client, account, runId);
        const members = await loadFold(client, account, runId);
        const used = members.members.size;
        const card =
          input.kind === "add_member"
            ? await createSwarmCard(client, {
                account,
                runId,
                dossierId: current.dossier_id,
                kind: "swarm_add_member" as SwarmCardKind,
                title: "中途加人",
                payload: {
                  role: input.role ?? "researcher",
                  routeId: input.target?.routeId ?? null,
                  model: this.dependencies.model,
                  count: 1,
                  membersAfter: used + 1,
                  max: MAX_MEMBERS,
                },
              })
            : await createSwarmCard(client, {
                account,
                runId,
                dossierId: current.dossier_id,
                kind: "swarm_extend" as SwarmCardKind,
                title: "临近额度，要不要追加",
                payload: {
                  findings: await this.verifiedFindings(client, account, runId),
                  gaps: await this.openGaps(client, account, runId),
                  suggest: { rounds: 2, minutes: 15 },
                  used: {
                    rounds: current.round,
                    minutes: Math.round(Number(current.active_ms ?? 0) / 60_000),
                  },
                },
              });
        await client.query(
          `update swarm_intervention set state='pending_approval', approval_id=$3,
             result=$4, updated_at=now()
           where account_id=$1 and id=$2`,
          [
            account,
            intervention.id,
            card.id,
            `等你在收件箱处理${
              cardLabel(input.kind === "add_member" ? "swarm_add_member" : "swarm_extend")
            }。`,
          ],
        );
        const pending = (await this.interventions(client, account, runId)).find(
          (entry) => entry.id === intervention.id,
        )!;
        await this.emitSimple(client, account, runId, "intervention", pending);
        await this.emitInterventionBus(client, account, runId, pending);
        await this.emitRun(client, account, runId);
      });
      return {
        intervention: await this.dependencies.db.withAccount(account, async (client) =>
          (await this.interventions(client, account, runId)).find(
            (entry) => entry.id === intervention.id,
          )!,
        ),
        run: await this.run(account, runId),
      };
    }

    // 暂停 / 结束要真的把这一轮停下来；继续要把同一段会话接着跑起来。
    // v2 finish 只进 finishing 并入队收尾动作，入口绝不 kernel.cancel() 硬杀。
    if (input.kind === "pause" || input.kind === "finish") {
      if (input.kind === "pause" || finishOutcome.cancelKernel)
        await this.dependencies.kernel
          .cancel(account, runId)
          .catch(() => "cancel_unconfirmed" as const);
      await this.dependencies.db.withAccount(account, async (client) => {
        const current = await this.row(client, account, runId);
        const result =
          input.kind === "pause"
            ? "已停止派发并中断当前这一轮；产出保留。"
            : current.state === "finishing"
              ? "已停止新增工作，正在让负责人收尾并保存已有结论和未完成项。"
              : "已停止新增工作，保存已有结论和未完成项。";
        await client.query(
          `update swarm_intervention set state='applied', result=$3, updated_at=now()
             where account_id=$1 and id=$2`,
          [account, intervention.id, result],
        );
        if (current.active_since && current.state !== "finishing")
          await this.settleTiming(client, account, current);
        const applied = (await this.interventions(client, account, runId)).find(
          (entry) => entry.id === intervention.id,
        )!;
        await this.emitSimple(client, account, runId, "intervention", applied);
        await this.emitInterventionBus(client, account, runId, applied);
        if (input.kind === "finish" && current.state === "finishing")
          await this.emitReport(client, account, runId, current.plan_version, current.state_reason);
        await this.emitRun(client, account, runId);
      });
    } else if (input.kind === "resume") {
      await this.dependencies.db.withAccount(account, async (client) => {
        await client.query(
          `update swarm_intervention set state='applied', result=$3, updated_at=now()
             where account_id=$1 and id=$2`,
          [account, intervention.id, "已继续，先核对现状再往下走。"],
        );
        const applied = (await this.interventions(client, account, runId)).find(
          (entry) => entry.id === intervention.id,
        )!;
        await this.emitSimple(client, account, runId, "intervention", applied);
        await this.emitInterventionBus(client, account, runId, applied);
      });
      // 暂停时这一轮是被中断的：先把 run 行重新打开，否则会被当成已结束。
      await this.dependencies.db.withAccount(account, async (client) => {
        await client.query(
          `update run set state='waiting', ended_at=null
            where account_id=$1 and id=$2 and state in ('cancelled','interrupted','completed','failed')`,
          [account, runId],
        );
      });
      await this.dependencies.kernel
        .submit(account, runId, {
          mode: "swarm",
          prompt: "继续。先核对任务板和名册的现状，只做还没完成的部分，不要重复已经交付过的结果。",
        })
        .catch(async () => {
          await this.dependencies.db.withAccount(account, async (client) => {
            await client.query(
              "update swarm_intervention set state='failed', result=$3 where account_id=$1 and id=$2",
              [account, intervention.id, "继续失败：会话还占着或运行已收尾。"],
            );
          });
        });
    } else {
      await this.dependencies.db.withAccount(account, async (client) => {
        await client.query(
          `update swarm_intervention set state='applied', result=$3, updated_at=now()
             where account_id=$1 and id=$2`,
          [
            account,
            intervention.id,
            input.target?.routeId
              ? `已记录停止路线 ${input.target.routeId}；具体中断由负责人处理，产出保留。`
              : "已记录停止决定。",
          ],
        );
        const applied = (await this.interventions(client, account, runId)).find(
          (entry) => entry.id === intervention.id,
        )!;
        await this.emitSimple(client, account, runId, "intervention", applied);
        await this.emitInterventionBus(client, account, runId, applied);
        await this.emitRun(client, account, runId);
      });
    }
    return {
      intervention: await this.intervention(account, runId, intervention.id),
      run: await this.run(account, runId),
    };
  }

  /** 干预之后的新状态：计时与结束原因一起落库。 */
  private async transition(
    client: pg.PoolClient,
    account: string,
    row: RunRow,
    input: { kind: InterventionKind; text?: string; target?: { routeId?: string } },
  ): Promise<{ cancelKernel?: boolean; finishing?: boolean } | void> {
    const now = new Date();
    if (input.kind === "pause") {
      if (row.state === "paused") return;
      await this.settleTiming(client, account, { ...row, state: row.state });
      await client.query(
        `update swarm_run set state='paused', state_reason='你暂停了这次群研', active_since=null, updated_at=now()
         where account_id=$1 and run_id=$2`,
        [account, row.run_id],
      );
      return;
    }
    if (input.kind === "resume") {
      await client.query(
        `update swarm_run set state='running', state_reason=null, active_since=coalesce(active_since, now()), updated_at=now()
         where account_id=$1 and run_id=$2`,
        [account, row.run_id],
      );
      return;
    }
    if (input.kind === "finish") {
      if (TERMINAL.has(row.state)) return { cancelKernel: false, finishing: false };
      if (row.state === "finishing") return { cancelKernel: false, finishing: true };
      const reasonText = input.text?.trim() ? input.text.trim().slice(0, 500) : "user_finished";
      if (Number(row.driver_version ?? 0) >= 2) {
        const active = this.accumulate(row, now);
        const remainingMs = Math.max(0, Number(row.limit_minutes) * 60_000 - active);
        const spent = await this.spentCny(client, account, row.run_id);
        const maxCny = Number(row.contract?.budget.maxCny ?? 0);
        const budgetGone = maxCny > 0 && spent >= maxCny - 1e-9;
        if (remainingMs <= 0 || budgetGone) {
          await this.settleTiming(client, account, row, now);
          if (row.contract && Number((row.contract as any).version) === 2) {
            await this.cancelNonPublishActions(client, account, row.run_id);
            await client.query(
              "update swarm_run set state_reason=$3, finish_reason=coalesce(finish_reason,$3), updated_at=now() where account_id=$1 and run_id=$2",
              [account, row.run_id, reasonText],
            );
            await settleAndFreeze(client, { account, runId: row.run_id }, "user_finished");
            return { cancelKernel: false, finishing: false };
          }
          const counts = await this.claimSettlementCounts(client, account, row.run_id);
          const decision = this.userFinishDecision(row, counts);
          await this.finalizeRunState(client, account, row, {
            ...decision,
            finishReason: reasonText,
          });
          return { cancelKernel: false, finishing: false };
        }
        const deadline = new Date(now.getTime() + 240_000);
        await client.query(
          `update swarm_run set state='finishing', finish_reason=$3, finish_deadline=$4,
             state_reason=$5, active_since=coalesce(active_since, now()), updated_at=now()
           where account_id=$1 and run_id=$2
             and state not in ('done','partial','unresolved','cancelled','failed')`,
          [
            account,
            row.run_id,
            reasonText,
            deadline,
            "已停止新增工作，正在让负责人收尾并保存已有结论和未完成项",
          ],
        );
        await enqueueAction(client, {
          account,
          runId: row.run_id,
          key: `finish:v${row.plan_version}:r${row.round}`,
          kind: "finish",
          payload: {
            planVersion: row.plan_version,
            round: row.round,
            finishReason: reasonText,
          },
        });
        await enqueueAction(client, {
          account,
          runId: row.run_id,
          key: `finish-timeout:v${row.plan_version}:r${row.round}`,
          kind: "finish",
          payload: { timeout: true },
          nextAt: deadline,
        });
        return { cancelKernel: false, finishing: true };
      }
      // 旧 run：保持原行为（保存已有结论、按实际说明写入 partial）。
      await this.settleTiming(client, account, row, now);
      const counts = await this.claimSettlementCounts(client, account, row.run_id);
      const decision = this.userFinishDecision(row, counts);
      await this.finalizeRunState(client, account, row, {
        ...decision,
        finishReason: reasonText,
      });
      return { cancelKernel: Number(row.driver_version ?? 0) === 0, finishing: false };
    }
    // stop_route：只记录决定，任务归属由负责人显式处理（DSH 中断不释放归属）。
    const routeId = input.target?.routeId ?? null;
    const plan = await this.planOf(client, account, row.run_id).catch(() => null);
    const approaches = await loadApproaches(client, account, row.run_id).catch(() => []);
    const routeName =
      plan?.routes.find((route) => route.id === routeId)?.title ??
      approaches.find((route) => route.id === routeId)?.title ??
      routeId;
    await client.query(
      `update swarm_run set state_reason=$3, updated_at=now() where account_id=$1 and run_id=$2`,
      [account, row.run_id, `已停止路线 ${routeName ?? "（未指定）"}：需要新机制才能重开`],
    );
  }

  /** 显式取消运行：停止队列并终态结算；只有这里的显式取消（及收尾逾期/旧 run）才硬取消内核回合。 */
  async cancelRun(
    account: string,
    runId: string,
    reason = "用户取消了这次群研",
  ): Promise<{ run: SwarmRun }> {
    await this.dependencies.kernel.cancel(account, runId).catch(() => undefined);
    await this.dependencies.db.withAccount(account, async (client) => {
      const row = await this.row(client, account, runId);
      if (TERMINAL.has(row.state)) return;
      await this.settleTiming(client, account, row);
      const text = reason.slice(0, 500);
      if (
        Number(row.driver_version ?? 0) >= 2 &&
        row.contract &&
        Number((row.contract as any).version) === 2
      ) {
        await this.cancelNonPublishActions(client, account, runId);
        await client.query(
          `update swarm_run set state_reason=$3, finish_reason=coalesce(finish_reason,$3), updated_at=now()
            where account_id=$1 and run_id=$2`,
          [account, runId, text],
        );
        await settleAndFreeze(client, { account, runId }, "cancelled");
        await this.emitSimple(client, account, runId, "bus", {
          seq: 0,
          at: new Date().toISOString(),
          type: "system",
          from: "system",
          to: "user",
          text: `（${text}）`,
          refs: {},
        } satisfies BusEntry);
        return;
      }
      await cancelPendingActions(client, account, runId);
      await this.finalizeRunState(client, account, row, {
        state: "cancelled",
        endReason: "cancelled",
        reason: text,
        finishReason: text,
      });
      await this.emitSimple(client, account, runId, "bus", {
        seq: 0,
        at: new Date().toISOString(),
        type: "system",
        from: "system",
        to: "user",
        text: `（${text}）`,
        refs: {},
      } satisfies BusEntry);
      await this.emitReport(client, account, runId, row.plan_version, text);
      await this.emitRun(client, account, runId);
    });
    return { run: await this.run(account, runId) };
  }

  /**
   * 在即将派发外部动作前，把被上一轮失败/进程重启标成 failed/interrupted 的 run 行
   * 原子重开为 waiting；仅当 swarm_run 仍非终态时才重开，避免已收尾运行被误拉回。
   */
  private async reopenRunForDispatch(account: string, runId: string): Promise<void> {
    await this.dependencies.db.withAccount(account, async (client) => {
      await client.query(
        `update run set state='waiting', ended_at=null
          where account_id=$1 and id=$2 and state in ('failed','interrupted')
            and exists (
              select 1 from swarm_run s
               where s.account_id=$1 and s.run_id=$2
                 and s.state not in ('done','partial','unresolved','cancelled','failed')
            )`,
        [account, runId],
      );
    });
  }

  /** 确保收尾截止时间有一枚 finish timeout 兜底动作（幂等；已有则不重复入队）。 */
  private async ensureFinishTimeout(
    client: pg.PoolClient,
    account: string,
    row: RunRow,
  ): Promise<void> {
    const deadline = row.finish_deadline
      ? new Date(row.finish_deadline)
      : new Date(Date.now() + 60_000);
    await enqueueAction(client, {
      account,
      runId: row.run_id,
      key: `finish-timeout:v${row.plan_version}:r${row.round}`,
      kind: "finish",
      payload: { timeout: true },
      nextAt: deadline,
    });
  }

  /** 把 finish 动作延后重排（收件箱投递撞上竞态/暂无会话时用，避免把收尾直接判死）。 */
  private async deferFinishAction(
    account: string,
    row: RunRow,
    payload: Record<string, unknown>,
    delayMs = 1500,
  ): Promise<void> {
    await this.dependencies.db.withAccount(account, async (client) => {
      await enqueueAction(client, {
        account,
        runId: row.run_id,
        key: `finish-defer:v${row.plan_version}:r${row.round}:${Date.now()}`,
        kind: "finish",
        payload,
        nextAt: new Date(Date.now() + delayMs),
      });
      await this.ensureFinishTimeout(client, account, row);
    });
  }

  /** 处理 turn-end 动作：以真实 dsh_turn 状态驱动 v2 onTurnEnd（代次/租期/重复校验）。 */
  private async executeTurnEndAction(action: SwarmAction): Promise<unknown> {
    const { account, runId } = action;
    const payload = obj(action.payload);
    const prepared = await this.dependencies.db.withAccount(account, async (client) => {
      const actionRow = (
        await client.query(
          `select key, kind, state, generation, payload from swarm_action
            where account_id=$1 and run_id=$2 and key=$3`,
          [account, runId, action.key],
        )
      ).rows[0] as Record<string, any> | undefined;
      if (
        !actionRow ||
        actionRow.state !== "leased" ||
        Number(actionRow.generation) !== Number(action.generation)
      )
        return { skipped: true as const };
      const currentPayload = obj(actionRow.payload);
      if (currentPayload.consumed === true) return { skipped: true as const };
      const turnId = typeof currentPayload.turnId === "string" ? currentPayload.turnId : "";
      if (!/^[0-9a-f-]{36}$/i.test(turnId)) return { skipped: true as const };
      const turn = (
        await client.query(
          `select state, error_code from dsh_turn
            where account_id=$1 and run_id=$2 and id=$3 limit 1`,
          [account, runId, turnId],
        )
      ).rows[0] as { state?: string; error_code?: string | null } | undefined;
      if (!turn) return { skipped: true as const };
      if (turn.state === "running")
        throw new ApiFailure("TURN_PENDING", 409, "内核回合仍在运行，稍后复查。", {
          reason: "turn_running",
        });
      const turnState = String(turn.state ?? "");
      if (!["completed", "failed", "cancelled", "cancel_unconfirmed"].includes(turnState))
        return { skipped: true as const };
      return {
        skipped: false as const,
        state: turnState as "completed" | "failed" | "cancelled" | "cancel_unconfirmed",
        detail: turn.error_code ?? undefined,
      };
    });
    if (prepared.skipped) return { skipped: true };
    const outcome = await this.onTurnEnd(account, runId, prepared.state, prepared.detail, action);
    return { continued: outcome.continued };
  }

  /**
   * SwarmDriver 回调执行持久动作：start / advance / retry_member / finish / publish。
   * 所有外部内核提交都带稳定 dispatchKey = action.key，事务外执行；不在这里直接推进状态机。
   */
  async executeDriverAction(action: SwarmAction): Promise<unknown> {
    const { account, runId, key: dispatchKey } = action;
    const payload = obj(action.payload);
    if (action.kind === "publish") {
      await publishArchive(action);
      if (this.dependencies.onDeliveryPublished) {
        try {
          await this.dependencies.onDeliveryPublished(account, runId);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.error(
            JSON.stringify({
              code: "RESEARCH_DELIVERY_PUBLISHED_HOOK_FAILED",
              runId,
              message: message.slice(0, 300),
            }),
          );
        }
      }
      return { published: true };
    }
    if (action.kind === "advance" && (payload.op === "turn_end" || dispatchKey.startsWith("turn-end:"))) {
      return this.executeTurnEndAction(action);
    }
    if (action.kind === "finish" && payload.op === "backfill") {
      return backfillOnce(action);
    }
    if (action.kind === "finish" && payload.op === "freeze") {
      await this.dependencies.db.withAccount(account, async (client) => {
        const current = await this.row(client, account, runId).catch(() => null);
        if (!current || TERMINAL.has(current.state)) return;
        await this.settleFinishing(client, account, current, { forceFreeze: true });
      });
      return { frozen: true };
    }
    if (action.kind === "finish") {
      const row = await this.dependencies.db.withAccount(account, (client) =>
        this.row(client, account, runId),
      );
      if (TERMINAL.has(row.state)) return { skipped: true };
      const deadlineMs = row.finish_deadline
        ? new Date(row.finish_deadline).getTime()
        : 0;
      const timedOut =
        payload.timeout === true || (deadlineMs > 0 && Date.now() >= deadlineMs);
      if (timedOut) {
        // 收尾逾期：先终止残余执行，再本地结算。
        if (Number(row.driver_version ?? 0) >= 2) {
          await this.dependencies.kernel.cancel(account, runId).catch(() => undefined);
          await this.dependencies.db.withAccount(account, async (client) => {
            const current = await this.row(client, account, runId).catch(() => null);
            if (!current || TERMINAL.has(current.state)) return;
            await cancelPendingActions(client, account, runId, ["start", "advance", "retry_member", "finish"], [action.key]);
            await this.settleFinishing(client, account, current, { timeout: true });
          });
          return { timeout: true };
        }
        await this.dependencies.kernel.cancel(account, runId).catch(() => undefined);
        await this.dependencies.db.withAccount(account, async (client) => {
          const current = await this.row(client, account, runId).catch(() => null);
          if (!current || TERMINAL.has(current.state)) return;
          await cancelPendingActions(client, account, runId);
          await this.settleFinishing(client, account, current);
        });
        return { timeout: true };
      }
      // 优雅收尾：要求负责人立即落黑板并交 narrative，不再新增任务/检索。
      let prompt = finishPrompt(row);
      if (Number(row.driver_version ?? 0) >= 2 && row.contract) {
        prompt = `${prompt}\n\n【研究契约】${JSON.stringify(row.contract).slice(0, 8000)}`;
      }
      if (this.dependencies.kernel.isLive(runId)) {
        // 负责人正在跑回合：不能 submit（会撞 SESSION_BUSY 409 而永远收不到指令）。
        // 走收件箱排队，运行时会在最近步骤边界让负责人看到并开始收尾。
        const delivered = await this.deliverToInbox(account, runId, {
          target: "lead",
          kind: "instruction",
          text: prompt,
          deliveryText: prompt,
        });
        if (!delivered.ok) {
          await this.deferFinishAction(account, row, payload, 1500);
          return { finishing: true, queued: false, deferred: true };
        }
        await this.dependencies.db.withAccount(account, (client) =>
          this.ensureFinishTimeout(client, account, row),
        );
        return { finishing: true, queued: true };
      }
      await this.reopenRunForDispatch(account, runId);
      const buildFinishRecoveryDigest = async () =>
        this.dependencies.db.withAccount(account, async (client) => {
          const claims = (
            await client.query(
              `select id, version, status, left(text, 220) as text from swarm_claim
                where account_id=$1 and run_id=$2 order by created_at desc limit 40`,
              [account, runId],
            )
          ).rows as Array<{ id: string; version: number; status: string; text: string }>;
          const probes = (
            await client.query(
              `select id, measurements->>'kind' as kind,
                      coalesce(measurements->>'finalUrl', measurements->>'url', measurements->>'canonicalRepo', measurements->>'name') as target
                 from swarm_probe where account_id=$1 and run_id=$2 and passed=true
                order by observed_at asc limit 40`,
              [account, runId],
            )
          ).rows as Array<{ id: string; kind: string | null; target: string | null }>;
          const lines = [
            "【收尾断线自愈上下文】原负责人会话无法恢复，已为你重建干净收尾会话。请直接基于下方已落库的主张与通过探针，立刻调用 research_deliver 与 research_narrative 完成交付：",
          ];
          if (claims.length) {
            lines.push(
              "已提交主张（可用 research_query(include='full') 查完整证据）：\n" +
                claims.map((c, i) => `${i + 1}. [${c.status}] (${c.id}@v${c.version}) ${c.text}`).join("\n"),
            );
          }
          if (probes.length) {
            lines.push(
              "已通过探针资产：\n" +
                probes.map((p, i) => `${i + 1}. [${p.kind ?? "asset"}] (${p.id}) ${p.target ?? ""}`).join("\n"),
            );
          }
          return lines.join("\n\n");
        });
      if (payload.freshSession === true && Number(row.driver_version ?? 0) >= 2) {
        const digest = await buildFinishRecoveryDigest();
        await this.dependencies.kernel.submit(account, runId, {
          mode: "swarm",
          prompt: `${prompt}\n\n${digest}`,
          dispatchKey,
          newSession: true,
        });
      } else {
        try {
          await this.dependencies.kernel.submit(account, runId, {
            mode: "swarm",
            prompt,
            dispatchKey,
          });
        } catch (error) {
          const errMsg = String((error as Error)?.message ?? error);
          if (
            Number(row.driver_version ?? 0) >= 2 &&
            /KERNEL_SESSION_RESTORE_FAILED/i.test(errMsg)
          ) {
            const digest = await buildFinishRecoveryDigest();
            await this.reopenRunForDispatch(account, runId);
            await this.dependencies.kernel.submit(account, runId, {
              mode: "swarm",
              prompt: `${prompt}\n\n${digest}`,
              dispatchKey: `${dispatchKey}:fresh`,
              newSession: true,
            });
          } else {
            // 竞态下会话租约可能刚让出/还没让出：确保收尾 deadline 兜底后交给驱动延后重排。
            await this.dependencies.db.withAccount(account, async (client) => {
              const current = await this.row(client, account, runId).catch(() => null);
              if (current && !TERMINAL.has(current.state))
                await this.ensureFinishTimeout(client, account, current);
            });
            throw error;
          }
        }
      }
      await this.dependencies.db.withAccount(account, async (client) => {
        const current = await this.row(client, account, runId).catch(() => null);
        if (current && !TERMINAL.has(current.state))
          await this.ensureFinishTimeout(client, account, current);
      });
      return { finishing: true, queued: false };
    }
    if (action.kind === "start") {
      const prepared = await this.dependencies.db.withAccount(account, async (client) => {
        const row = await this.row(client, account, runId);
        if (
          TERMINAL.has(row.state) ||
          row.state === "paused" ||
          row.state === "finishing"
        )
          return { skip: true as const };
        if (
          row.state === "clarifying" &&
          !(Number(row.driver_version ?? 0) >= 1 && row.contract)
        )
          return { skip: true as const };
        if (row.state === "awaiting_confirm" || row.state === "awaiting_review")
          return { skip: true as const };
        let prompt =
          typeof payload.prompt === "string" && payload.prompt.trim()
            ? payload.prompt.trim()
            : "";
        if (!prompt) {
          const plan = await this.planOf(client, account, runId);
          prompt = kickoffPrompt(plan);
        }
        if (Number(row.driver_version ?? 0) >= 2 && row.contract) {
          prompt = `${prompt}\n\n【研究契约】${JSON.stringify(row.contract).slice(0, 8000)}`;
        }
        return { skip: false as const, prompt, row };
      });
      if (prepared.skip) return { skipped: true };
      await this.reopenRunForDispatch(account, runId);
      await this.dependencies.kernel.submit(account, runId, {
        mode: "swarm",
        prompt: prepared.prompt,
        dispatchKey,
      });
      await this.dependencies.db.withAccount(account, async (client) => {
        const current = await this.row(client, account, runId).catch(() => null);
        if (!current || TERMINAL.has(current.state)) return;
        // 只登记开跑时刻：autonomous 在 createRun 里已经是 running；
        // confirm_plan 的委托确认还要保持 clarifying，等负责人交计划并再次确认。
        await client.query(
          `update swarm_run
              set kickoff_at=coalesce(kickoff_at, now()),
                  updated_at=now()
            where account_id=$1 and run_id=$2`,
          [account, runId],
        );
        await this.emitRun(client, account, runId);
      });
      return { started: true };
    }
    if (action.kind === "advance") {
      const prepared = await this.dependencies.db.withAccount(account, async (client) => {
        const row = await this.row(client, account, runId);
        if (
          TERMINAL.has(row.state) ||
          row.state === "paused" ||
          row.state === "finishing" ||
          row.state === "awaiting_confirm" ||
          row.state === "awaiting_review"
        )
          return { skip: true as const };
        const round = Number(payload.round ?? row.round);
        const rawGaps = Array.isArray(payload.gaps) ? payload.gaps : [];
        const gaps = rawGaps
          .map((entry) => obj(entry))
          .filter((entry) => typeof entry.id === "string")
          .map((entry) => ({
            id: String(entry.id),
            status: String(entry.status ?? "candidate"),
            text: String(entry.text ?? ""),
          }));
        const gapLines = gaps.length
          ? [
              "这些缺口还没有闭环，是这一批要补的（补齐后才算交付）：",
              ...gaps.map(
                (gap, index) =>
                  `${index + 1}. [${gap.status}] ${gap.text}（${gap.id}）`,
              ),
              "已经核实的不必重做；也不要重复已经交付过的结果。",
            ].join("\n")
          : "";
        const crossed = Boolean(row.barrier_crossed_at) || row.phase === "cross";
        const crossRound = payload.crossRound === true || dispatchKey.startsWith("advance:cross:");
        const packet =
          payload.retry !== true && (crossed || round >= 3)
            ? await contextPacket(client, { account, runId })
            : "";
        const barrierNote =
          payload.retry === true
            ? ""
            : crossRound
              ? "短约进入同轮交叉挑战与核实：本团队现在可以互相借鉴已核实结论与负结果。"
              : crossed
                ? "屏障已跨过：本团队可以互相借鉴已核实结论与负结果，并安排交叉挑战与独立核实。"
                : "屏障尚未跨过：继续独立探索，不要把本路线的发现透露给其他路线。";
        const base =
          payload.retry === true
            ? "上一轮因瞬时错误中断了。先看任务板还有哪些没交付，把没人做的分给队员，收齐之后再综合；不要重复已经交付过的结果。"
            : crossRound
              ? "短约进入同轮交叉挑战与核实：请组织 Critic/Verifier 对既有主张做交叉挑战和独立核实，补齐矩阵缺口，不新开轮次，也不要重复已经交付过的结果。"
              : crossed
                ? "继续推进这一批任务。先看任务板还有哪些没交付，把没人做的分给队员，收齐之后再综合；可以互相借鉴已核实结论与负结果。"
                : "继续推进这一批任务。先看任务板还有哪些没交付，把没人做的分给队员，收齐之后再综合。";
        const isV2 = Number(row.driver_version ?? 0) >= 2 && Boolean(row.contract);
        const retry = payload.retry === true;
        const recover = dispatchKey.startsWith("recover:");
        // v2 自愈：若上一次失败为 KERNEL_SESSION_RESTORE_FAILED，或本 run 尚无任何已完成回合
        // （首轮流中途断开导致旧会话未落盘），重开干净 Lead 会话并注入契约 + 已抓取文档/探针快照，
        // 避免 retry 反复撞同一条坏会话 ID 在 8 秒内把整场群研判死。
        let needsFreshSession = false;
        let recoveryDigest = "";
        if (isV2 && (retry || recover)) {
          const restoreErr = /KERNEL_SESSION_RESTORE_FAILED/i.test(String(payload.reason ?? ""));
          const completedTurn = (
            await client.query(
              `select 1 from dsh_turn where account_id=$1 and run_id=$2 and state='done' limit 1`,
              [account, runId],
            )
          ).rowCount;
          if (restoreErr || !completedTurn) {
            needsFreshSession = true;
            const fetchedDocs = (
              await client.query(
                `select url_key, title, page_type from swarm_document
                  where account_id=$1 and run_id=$2 order by doc_id asc limit 25`,
                [account, runId],
              )
            ).rows as Array<{ url_key: string; title: string | null; page_type: string }>;
            const passedProbes = (
              await client.query(
                `select requirement_id, measurements->>'kind' as kind,
                        coalesce(measurements->>'finalUrl', measurements->>'url', measurements->>'canonicalRepo') as target
                   from swarm_probe
                  where account_id=$1 and run_id=$2 and passed=true
                  order by observed_at asc limit 25`,
                [account, runId],
              )
            ).rows as Array<{ requirement_id: string; kind: string | null; target: string | null }>;
            const lines: string[] = [
              "【断线自愈上下文】上一条负责人会话因上游模型网络中断未能恢复，现已为你重建干净会话。请严格围绕下方研究契约继续推进，充分利用已有成果，切勿编造新课题：",
            ];
            if (passedProbes.length) {
              lines.push(
                "已通过机械探针的资产：\n" +
                  passedProbes
                    .map((p, i) => `${i + 1}. [${p.kind ?? p.requirement_id}] ${p.target ?? ""}`)
                    .join("\n"),
              );
            }
            if (fetchedDocs.length) {
              lines.push(
                "宿主已抓取落盘的页面（可直接复读/入库，不必重复抓）：\n" +
                  fetchedDocs
                    .map((d, i) => `${i + 1}. ${d.title ?? d.url_key} (${d.url_key})`)
                    .join("\n"),
              );
            }
            recoveryDigest = lines.join("\n");
          }
        }
        const contractBrief = isV2
          ? `\n\n【研究契约】${JSON.stringify(row.contract).slice(0, 8000)}`
          : "";
        const citationNote =
          Number(row.driver_version ?? 0) >= 2
            ? "写结论与成稿时：正文引用公开原始材料在句内写 [原文](真实公开原始 URL)，出处行和附录再列 claim/evidence ID；禁止本机路径和未观察链接。"
            : "";
        const deliveryReviewAction =
          typeof payload.deliveryReviewAction === "string" ? payload.deliveryReviewAction : "";
        let deliveryReviewNote = "";
        if (deliveryReviewAction === "submit_draft_and_critic_review") {
          deliveryReviewNote = [
            "【整案 Critic 审查门禁】基础覆盖维度均已达标，但深研任务不能直接早停。",
            "现在已跨过交叉屏障，请按以下顺序完成首轮整案审查闭环：",
            "1) 汇总目前已核实及已读取的高质量材料与结论，调用 research_deliver 提交第 1 版完整结构化草稿；",
            "2) 立即派发独立反驳者（critic）与核实者（verifier）调用 research_query(include=\"draft\") 通读整份结构化草稿，从系统层面审查：",
            "   - 广度与深度是否充分（是否遗漏关键开源教材直链 PDF、核心代码栈、带字幕课程、真题与官方解析或高频反例/迷思）；",
            "   - 内部逻辑是否自洽（如总学时/难度梯度/先修依赖是否冲突、是否把付费或未核实条目混入主干、是否夸大覆盖范围）；",
            "3) 要求反驳者调用 research_review_delivery(verdict=\"revise\" | \"approved\", summary, issues) 给出正式整案裁决。若被退回（revise），请立刻补齐缺口并提交修订版草稿。",
          ].join("\n");
        } else if (deliveryReviewAction === "await_critic_review") {
          const dv = Number(payload.draftVersion ?? 1);
          deliveryReviewNote = [
            `【整案 Critic 审查门禁】你已提交第 v${dv} 版结构化草稿，但独立反驳者（critic）尚未对 v${dv} 给出整案审查裁决。`,
            `请不要直接结束，立即派发独立反驳者（critic）调用 research_query(include="draft") 通读第 v${dv} 版草稿与成稿，并调用 research_review_delivery(verdict="revise" | "approved", summary, issues) 给出系统级审查意见。`,
            "如果反驳者判定 revise，请针对每条问题补充查证/实测并提交新版本 research_deliver 草稿。",
          ].join("\n");
        } else if (
          deliveryReviewAction === "revise_from_critic" ||
          deliveryReviewAction === "revise_final"
        ) {
          const dv = Number(payload.draftVersion ?? 1);
          const rc = Number(payload.reviseCount ?? 1);
          const cSummary = typeof payload.criticSummary === "string" ? payload.criticSummary : "";
          const cIssues = Array.isArray(payload.criticIssues)
            ? payload.criticIssues
                .map((item) => obj(item))
                .filter((item) => typeof item.detail === "string" && item.detail.trim())
            : [];
          const issueLines = cIssues.map((item, idx) => {
            const sev = String(item.severity ?? "major");
            const area = String(item.area ?? "整案");
            const sug = typeof item.suggestion === "string" && item.suggestion.trim()
              ? `（建议：${item.suggestion.trim()}）`
              : "";
            return `${idx + 1}. [${sev}] ${area}：${String(item.detail).trim()}${sug}`;
          });
          deliveryReviewNote = [
            `【整案 Critic 退回修订（第 ${rc} 轮，针对草稿 v${dv}）】`,
            cSummary ? `审查摘要：${cSummary}` : "",
            issueLines.length ? `待修问题清单：\n${issueLines.join("\n")}` : "",
            deliveryReviewAction === "revise_final"
              ? "这是终审前最后一次修订机会：请逐项补齐缺失材料/直链/实测验证，修正结构性漏洞，调用 research_deliver 提交终版结构化草稿并更新成稿。"
              : "请针对以上每条问题派研究员补充一线查证、1-hop 深挖或实测核验（新发现务必先 research_submit 入黑板），更新 research_deliver 提交新版草稿，并再次请独立反驳者调用 research_review_delivery 复审。",
          ]
            .filter(Boolean)
            .join("\n");
        }
        const prompt = [
          base,
          deliveryReviewNote,
          recoveryDigest,
          barrierNote,
          gapLines,
          citationNote,
          packet + contractBrief,
        ]
          .filter(Boolean)
          .join("\n\n");
        await client.query(
          `update swarm_run set active_since=coalesce(active_since, now()),
             state_reason=case when $3 then null else state_reason end,
             updated_at=now()
           where account_id=$1 and run_id=$2 and state in ('running','near_limit')`,
          [account, runId, retry],
        );
        return { skip: false as const, prompt, newSession: needsFreshSession };
      });
      if (prepared.skip) return { skipped: true };
      await this.reopenRunForDispatch(account, runId);
      await this.dependencies.kernel.submit(account, runId, {
        mode: "swarm",
        prompt: prepared.prompt,
        dispatchKey,
        ...(prepared.newSession ? { newSession: true } : {}),
      });
      return { advanced: true };
    }
    if (action.kind === "retry_member") {
      const memberId =
        typeof payload.memberId === "string"
          ? payload.memberId
          : typeof payload.member === "string"
            ? payload.member
            : "";
      const prompt =
        typeof payload.prompt === "string" && payload.prompt.trim()
          ? payload.prompt.trim()
          : `队员${memberId ? " " + memberId : ""} 的执行中断了。先核对任务板与名册：把它名下未完成的任务改派给可用队员或重新安排（不要复建整队），已交付的保留；收齐后继续综合。`;
      await this.reopenRunForDispatch(account, runId);
      await this.dependencies.kernel.submit(account, runId, {
        mode: "swarm",
        prompt,
        dispatchKey,
      });
      return { retried_member: memberId || null };
    }
    throw new ApiFailure("INVALID_INPUT", 400, `不支持的驱动动作类型：${String(action.kind)}。`);
  }

  /**
   * SwarmDriver 动作致命失败或重试耗尽后的收口：核心动作不留僵尸 running，
   * 原子结算到终态并写清原因；close/stale 动作按代次忽略。
   */
  async onDriverActionFailed(
    action: SwarmAction,
    error: unknown,
    kind: "fatal" | "exhausted",
  ): Promise<void> {
    if (action.kind === "publish") {
      await this.dependencies.db.withAccount(action.account, async (client) => {
        const version = Number(obj(action.payload).version ?? 0);
        await client.query(
          `update swarm_delivery
              set archive_state='failed'
            where account_id=$1 and run_id=$2 and version=$3
              and archive_state <> 'published'`,
          [action.account, action.runId, version > 0 ? version : -1],
        ).catch(() => undefined);
        await client
          .query(
            `update swarm_action set last_error=left(coalesce(last_error,''), 400), updated_at=now()
              where account_id=$1 and run_id=$2 and key=$3`,
            [action.account, action.runId, action.key],
          )
          .catch(() => undefined);
      });
      return;
    }
    if (action.kind !== "start" && action.kind !== "advance" && action.kind !== "finish")
      return;
    const detail =
      error instanceof Error
        ? error.message
        : typeof error === "string"
          ? error
          : typeof error === "object" && error && "message" in error
            ? String((error as { message?: unknown }).message ?? "")
            : String(error ?? "");
    const quota = /QUOTA|Insufficient Balance|insufficient_quota|402/i.test(detail);
    await this.dependencies.db.withAccount(action.account, async (client) => {
      const row = await this.row(client, action.account, action.runId).catch(() => null);
      if (!row || TERMINAL.has(row.state)) return;
      await this.settleTiming(client, action.account, row);
      const reason =
        kind === "fatal"
          ? quota
            ? "模型账户额度不足（QUOTA）；驱动动作无法继续，已得材料保留。"
            : "驱动动作遇到不可重试的致命错误；已得材料保留。"
          : "驱动动作连续重试仍失败；已得材料保留。";
      const withDetail = detail.trim() ? `${reason}（${detail.trim().slice(0, 200)}）` : reason;
      if (
        Number(row.driver_version ?? 0) >= 2 &&
        row.contract &&
        Number((row.contract as any).version) === 2
      ) {
        await this.cancelNonPublishActions(client, action.account, action.runId, action.key);
        await client.query(
          "update swarm_run set state_reason=$3, updated_at=now() where account_id=$1 and run_id=$2",
          [action.account, action.runId, withDetail],
        );
        await settleAndFreeze(
          client,
          { account: action.account, runId: action.runId },
          "error",
          action,
        );
        await this.emitSimple(client, action.account, action.runId, "bus", {
          seq: 0,
          at: new Date().toISOString(),
          type: "system",
          from: "system",
          to: "user",
          text: `（${withDetail}）`,
          refs: {},
        } satisfies BusEntry);
        return;
      }
      await cancelPendingActions(client, action.account, action.runId);
      await this.finalizeRunState(client, action.account, row, {
        state: "failed",
        endReason: "error",
        reason: withDetail,
      });
      await this.emitSimple(client, action.account, action.runId, "bus", {
        seq: 0,
        at: new Date().toISOString(),
        type: "system",
        from: "system",
        to: "user",
        text: `（${withDetail}）`,
        refs: {},
      } satisfies BusEntry);
      await this.emitReport(client, action.account, action.runId, row.plan_version, withDetail);
      await this.emitRun(client, action.account, action.runId);
    });
  }

  /**
   * 资产探针（research_probe_asset）：走注入的 SensingBus，按已鉴权成员上下文
   * 执行 6 类 Preflight 并幂等落库 swarm_probe；失败观测同样留档。
   */
  async probeAsset(
    account: string,
    runId: string,
    input?: unknown,
  ): Promise<{
    probeId: string;
    ruleVersion: string;
    passed: boolean;
    reason: string | null;
    measurements: Record<string, unknown>;
    candidates: unknown[];
    [key: string]: unknown;
  }> {
    const bus = this.dependencies.sensingBus;
    if (!bus)
      throw new ApiFailure(
        "CAPABILITY_UNAVAILABLE",
        501,
        "资产探针能力尚未在本进程接入（缺少 sensingBus）。",
        { capability: "probeAsset" },
      );
    const raw = obj(input);
    // 身份与 run/account 只来自 SensingBus 的已鉴权 context；不信任 args 自报。
    const busContext = (bus as { context?: { account?: string; run?: string } }).context;
    if (busContext?.account && busContext.account !== account)
      throw new ApiFailure("AUTH_CONTEXT_INVALID", 401, "感知总线账户上下文与请求不一致。");
    if (busContext?.run && busContext.run !== runId)
      throw new ApiFailure("AUTH_CONTEXT_INVALID", 401, "感知总线运行上下文与请求不一致。");
    const result = await bus.probeAsset(raw as ProbeAssetInput);
    await this.dependencies.db
      .withAccount(account, async (client) => {
        const row = await this.row(client, account, runId).catch(() => null);
        if (row) await this.refreshProgress(client, account, runId, row);
      })
      .catch(() => undefined);
    return {
      ...(result as unknown as Record<string, unknown>),
      probeId: result.probeId,
      ruleVersion: result.ruleVersion,
      passed: result.passed,
      reason: result.reason,
      measurements: result.measurements,
      candidates: result.candidates,
    };
  }

  async deliverContractResult(
    account: string,
    runId: string,
    input?: unknown,
  ): Promise<{ accepted: true; schemaErrors: string[] }> {
    const outcome = await deliverDraft(account, runId, input);
    await this.dependencies.db
      .withAccount(account, async (client) => {
        const row = await this.row(client, account, runId).catch(() => null);
        if (row) await this.refreshProgress(client, account, runId, row);
      })
      .catch(() => undefined);
    return outcome;
  }

  /**
   * 运行结束时把四处一起收尾（E2）：名册上的人不再显示在跑，根任务和路线不再
   * 显示「开放 / 进行中」。这些是服务端算出来的状态，页面只照着显示。
   */
  async settleTerminal(
    client: pg.PoolClient,
    account: string,
    runId: string,
    reason: string,
    options: { emitReport?: boolean } = {},
  ): Promise<void> {
    const fold = await loadFold(client, account, runId);
    for (const member of fold.members.values()) {
      const next = { ...member, state: "idle" as const, doing: null };
      if (next.state === member.state && member.state === "idle" && !member.doing) continue;
      await this.emitSimple(client, account, runId, "member", next);
    }
    for (const task of fold.tasks.values()) {
      if (task.state === "delivered" || task.state === "stopped") continue;
      // 根任务和还在做的任务都停在「已停止」：这次群研结束了，没人再往下做。
      const next = {
        ...task,
        state: "stopped" as const,
        blockedBy: task.blockedBy ?? null,
      };
      await this.emitSimple(client, account, runId, "task", {
        ...next,
        board: next.board,
        updatedAt: new Date().toISOString(),
      });
    }
    const plan = await this.planOf(client, account, runId);
    // 路线状态的唯一真源是 swarm_approach（插件登记的那份）：收尾要落库，
    // 只推事件的话快照仍会按库里的 active 显示成「进行中」。
    await client.query(
      `update swarm_approach
         set state='stopped',
             blocked_reason=coalesce(blocked_reason, $3),
             version=version+1,
             updated_at=now()
       where account_id=$1 and run_id=$2 and state in ('active','reopened')`,
      [account, runId, "这次群研结束时，这条路线的任务还没全部交付"],
    );
    if (options.emitReport !== false)
      await this.emitReport(client, account, runId, (await this.row(client, account, runId)).plan_version, reason);
    const settledRoutes = await loadApproaches(client, account, runId);
    for (const route of plan?.routes ?? []) {
      const settled = settledRoutes.find((entry) => entry.id === route.id);
      await this.emitSimple(client, account, runId, "route", {
        id: route.id,
        title: route.title,
        idea: route.idea,
        approachFamily: settled?.approachFamily ?? route.idea.slice(0, 40),
        tags: settled?.tags ?? [],
        state: (settled?.state ?? "stopped") as SwarmRoute["state"],
        blockedReason: settled?.blockedReason ?? reason,
        taskIds: [...fold.tasks.values()]
          .filter((task) => task.routeId === route.id)
          .map((task) => task.id),
        memberIds: [...fold.members.values()]
          .filter((member) => member.tags.includes(route.id))
          .map((member) => member.id),
      });
    }
  }

  private async settleTiming(
    client: pg.PoolClient,
    account: string,
    row: RunRow,
    now = new Date(),
  ) {
    const total = this.accumulate(row, now);
    await client.query(
      "update swarm_run set active_ms=$3, active_since=null where account_id=$1 and run_id=$2",
      [account, row.run_id, total],
    );
  }

  // ── 回执 ──────────────────────────────────────────

  /** 瞬时失败重试动作：同一轮有在途重试就不重复入队；最多 MAX_ACTION_RETRIES 次退避。 */
  private async scheduleTransientRetry(
    client: pg.PoolClient,
    account: string,
    row: RunRow,
    detail?: string,
  ): Promise<
    | { status: "pending" }
    | { status: "scheduled"; attempt: number; reason: string }
    | { status: "exhausted" }
  > {
    const round = Number(row.round);
    const planVersion = Number(row.plan_version);
    const prefix = `retry:v${planVersion}:r${round}:`;
    const pending = (
      await client.query(
        `select key from swarm_action
          where account_id=$1 and run_id=$2 and state in ('pending','leased')
            and key like $3
          limit 1`,
        [account, row.run_id, `${prefix}%`],
      )
    ).rows[0];
    if (pending) return { status: "pending" };
    const used = Number(
      (
        await client.query(
          `select count(*)::int n from swarm_action
            where account_id=$1 and run_id=$2 and key like $3`,
          [account, row.run_id, `${prefix}%`],
        )
      ).rows[0]?.n ?? 0,
    );
    if (used >= MAX_ACTION_RETRIES) return { status: "exhausted" };
    const attempt = used + 1;
    const baseDelay =
      RETRY_BACKOFF_MS[Math.min(attempt - 1, RETRY_BACKOFF_MS.length - 1)] ?? 60_000;
    const delay = baseDelay + Math.floor(Math.random() * 500);
    await enqueueAction(client, {
      account,
      runId: row.run_id,
      key: `${prefix}a${attempt}`,
      kind: "advance",
      payload: {
        planVersion,
        round,
        phase: row.phase,
        gaps: [],
        retry: true,
        reason: (detail ?? "").slice(0, 300),
      },
      nextAt: new Date(Date.now() + delay),
    });
    return {
      status: "scheduled",
      attempt,
      reason: `模型服务暂时连不上，已安排退避重试（第 ${attempt} 次）`,
    };
  }

  /** 事务内把 DSH 事件按每页 500 折完本次截点（调用方已持 run 锁）。 */
  private async projectPendingLocked(
    client: pg.PoolClient,
    account: string,
    runId: string,
    row: RunRow,
  ): Promise<number> {
    let last = 0;
    let current = row;
    for (let page = 0; page < 40; page += 1) {
      const cursor = Number(current.projected_seq ?? 0);
      const events = (
        await client.query(
          `select seq,action,payload,session_id from event
            where account_id=$1 and run_id=$2 and kind='dsh' and seq > $3
            order by seq limit 500`,
          [account, runId, cursor],
        )
      ).rows.map((event) => ({
        seq: event.seq,
        action: event.action,
        payload: event.payload,
        sessionId: event.session_id ?? null,
      }));
      if (!events.length) break;
      const state = await loadFold(client, account, runId);
      const plan = await this.planOf(client, account, runId);
      const leadSession =
        current.lead_session ??
        (
          await client.query(
            `select session_id from dsh_session
              where account_id=$1 and dossier_id=$2 and mode='swarm'
              order by created_at desc limit 1`,
            [account, current.dossier_id],
          )
        ).rows[0]?.session_id ??
        null;
      state.leadSession = leadSession ? String(leadSession) : null;
      await projectEvents(
        client,
        {
          account,
          runId,
          dossierId: current.dossier_id,
          planVersion: current.plan_version,
          round: current.round,
          model: this.dependencies.model,
          leadSession: state.leadSession,
          routeIds: (plan?.routes ?? []).map((route) => route.id),
        },
        events,
        state,
      );
      last = Number(events[events.length - 1].seq);
      await client.query(
        `update swarm_run set projected_seq=$3, members_used=greatest(members_used,$4), updated_at=now()
         where account_id=$1 and run_id=$2`,
        [account, runId, last, state.members.size > 0 ? state.members.size - 1 : 0],
      );
      current = await this.row(client, account, runId);
    }
    return last;
  }

  /** 取消待执行动作但保留 publish 与当前动作（v2 收尾/取消）。 */
  private async cancelNonPublishActions(
    client: pg.PoolClient,
    account: string,
    runId: string,
    currentKey?: string | null,
  ): Promise<number> {
    return cancelPendingActions(
      client,
      account,
      runId,
      ["start", "advance", "retry_member", "finish"],
      currentKey ? [currentKey] : [],
    );
  }

  private async markTurnActionConsumed(
    client: pg.PoolClient,
    action: SwarmAction | undefined,
  ): Promise<void> {
    if (!action) return;
    await client.query(
      `update swarm_action
          set payload = payload || '{"consumed":true}'::jsonb, updated_at=now()
        where account_id=$1 and run_id=$2 and key=$3
          and state='leased' and generation=$4`,
      [action.account, action.runId, action.key, action.generation],
    );
  }

  private async settleFinishingV2(
    client: pg.PoolClient,
    account: string,
    row: RunRow,
    options: {
      forceFreeze?: boolean;
      timeout?: boolean;
      consumeAction?: () => Promise<void>;
    } = {},
  ): Promise<void> {
    if (TERMINAL.has(row.state)) return;
    await this.settleTiming(client, account, row);
    let current = await this.row(client, account, row.run_id);
    const active = Number(
      (
        await client.query(
          "select active_ms from swarm_run where account_id=$1 and run_id=$2",
          [account, row.run_id],
        )
      ).rows[0]?.active_ms ?? 0,
    );
    const spent = await this.spentCny(client, account, row.run_id);
    const maxCny = Number(current.contract?.budget.maxCny ?? 0);
    const outOfTime = active >= Number(current.limit_minutes) * 60_000;
    const hardBudget = maxCny > 0 && spent >= maxCny - 1e-9;
    const deadlineMs = current.finish_deadline
      ? new Date(current.finish_deadline).getTime()
      : 0;
    const timedOut =
      options.timeout === true || options.forceFreeze === true || (deadlineMs > 0 && Date.now() >= deadlineMs);
    const hardStop = timedOut || outOfTime || hardBudget;
    // 未排空的已接收调用 / 在途任务：未到硬限/超时不冻结，同键退回 pending 延后复查。
    if (!hardStop) {
      const runningReceipts = Number(
        (
          await client.query(
            `select count(*)::int as n from swarm_receipt
              where account_id=$1 and run_id=$2 and details->>'status'='running'`,
            [account, row.run_id],
          )
        ).rows[0]?.n ?? 0,
      );
      if (runningReceipts > 0)
        throw new ApiFailure("TURN_PENDING", 409, "已接收调用尚未排空，稍后复查。", {
          reason: "inflight_calls",
        });
      const fold = await loadFold(client, account, row.run_id);
      const activeTasks = [...fold.tasks.values()].filter(
        (task) =>
          !["delivered", "blocked", "stopped", "failed", "superseded"].includes(task.state) &&
          !["root", "synthesis"].includes(task.kind),
      );
      if (activeTasks.length)
        throw new ApiFailure("TURN_PENDING", 409, "任务仍在执行，稍后复查。", {
          reason: "tasks_busy",
        });
    } else {
      await client.query(
        `update swarm_receipt
            set details = details || jsonb_build_object(
              'status', 'interrupted', 'ok', false,
              'error', jsonb_build_object('code', 'INTERRUPTED', 'message', '收尾超时或到达硬限，未决调用标记为中断。')
            )
          where account_id=$1 and run_id=$2 and details->>'status'='running'`,
        [account, row.run_id],
      );
    }
    const hasUsable = await this.hasUsableClaims(client, account, row.run_id);
    const finishReasonRaw = String(current.finish_reason ?? "user_finished");
    const mappedCause: FinishCause =
      finishReasonRaw === "answered" ||
      finishReasonRaw === "limit" ||
      finishReasonRaw === "all_blocked"
        ? finishReasonRaw
        : "user_finished";
    let cause: FinishCause = mappedCause;
    if (!hasUsable) {
      const backfill = (
        await client.query(
          `select key, state, payload from swarm_action
            where account_id=$1 and run_id=$2 and key='backfill:v2' limit 1`,
          [account, row.run_id],
        )
      ).rows[0] as { state?: string; payload?: unknown } | undefined;
      if (!backfill && !hardStop) {
        await enqueueAction(client, {
          account,
          runId: row.run_id,
          key: "backfill:v2",
          kind: "finish",
          payload: { op: "backfill" },
        });
        await this.ensureFinishTimeout(client, account, current);
        if (options.consumeAction) await options.consumeAction();
        await this.emitRun(client, account, row.run_id);
        return;
      }
      if (backfill && ["pending", "leased"].includes(String(backfill.state)) && !hardStop) {
        // 等待 backfill 动作完成，不重复发起。
        if (options.consumeAction) await options.consumeAction();
        return;
      }
      if (hardStop || backfill?.state === "failed" || backfill?.state === "cancelled") {
        await localObservationBackfill(client, account, row.run_id);
      }
      if (cause === "answered") cause = "limit";
    }
    // 冻结前最后一次机会：空 draft 交给宿主单轮抽取补齐合法结构化 data。
    await maybeExtractDeliveryBeforeFreeze(client, account, row.run_id).catch(() => false);
    const outcome = await settleAndFreeze(client, { account, runId: row.run_id }, cause);
    if (options.consumeAction) await options.consumeAction();
    if (!outcome) {
      // awaiting_review：卡片已建，状态已更新。
    }
  }

  /** 是否有带凭证的可用主张或有效负结果（防空黑板判定）。 */
  private async hasUsableClaims(
    client: pg.PoolClient,
    account: string,
    runId: string,
  ): Promise<boolean> {
    const rows = (
      await client.query(
        `select c.id, c.status, c.negative,
                (select count(*)::int from swarm_claim_evidence l
                  join swarm_evidence e
                    on e.account_id=l.account_id and e.run_id=l.run_id and e.id=l.evidence_id
                  where l.account_id=c.account_id and l.run_id=c.run_id
                    and l.claim_id=c.id and l.claim_version=c.version) evidence_count
           from swarm_claim c
          where c.account_id=$1 and c.run_id=$2
            and c.version=(select max(c2.version) from swarm_claim c2
                            where c2.account_id=c.account_id and c2.run_id=c.run_id and c2.id=c.id)
            and c.status <> 'falsified'`,
        [account, runId],
      )
    ).rows as Array<{ evidence_count?: number; negative?: unknown }>;
    for (const row of rows) {
      const negative = typeof row.negative === "string" ? (() => {
        try { return JSON.parse(row.negative!); } catch { return null; }
      })() : row.negative;
      const neg = obj(negative);
      if (typeof neg.searched === "string" && neg.searched.trim() && typeof neg.notFound === "string" && neg.notFound.trim())
        return true;
      if (Number(row.evidence_count ?? 0) > 0) return true;
    }
    return false;
  }

  /** 判断本 run 是否已命中契约费用上限（避免把自家 402 预算上限误判成外部账户欠费）。 */
  private async isContractBudgetExhausted(
    client: pg.PoolClient,
    account: string,
    runId: string,
    contract: SwarmContract,
  ): Promise<boolean> {
    const maxCny = Number(contract.budget?.maxCny ?? 0);
    if (!Number.isFinite(maxCny) || maxCny <= 0) return false;
    const row = (
      await client.query(
        `select coalesce(sum(case when state='settled' then coalesce(actual_cny, reserved_cny)
                                  when state in ('reserved','unknown') then reserved_cny
                                  else 0 end), 0)::float8 committed
           from swarm_spend_hold
          where account_id=$1 and run_id=$2`,
        [account, runId],
      )
    ).rows[0] as { committed?: number | string } | undefined;
    const committed = Number(row?.committed ?? 0);
    // 预留加收尾子额度通常在 85%+ 时触发自家 402
    return Number.isFinite(committed) && committed >= maxCny * 0.85;
  }

  /** v2 onTurnEnd：完整轮关闭、屏障、早期停止、收尾/推进。 */
  private async handleTurnEndV2(
    client: pg.PoolClient,
    account: string,
    runId: string,
    incomingRow: RunRow,
    state: "completed" | "failed" | "cancelled" | "cancel_unconfirmed",
    detail: string | undefined,
    action?: SwarmAction,
  ): Promise<void> {
    let row = incomingRow;
    let actionPayload: Record<string, unknown> = {};
    if (action) {
      const actionRow = (
        await client.query(
          `select key, kind, state, generation, payload from swarm_action
            where account_id=$1 and run_id=$2 and key=$3 for update`,
          [account, runId, action.key],
        )
      ).rows[0] as Record<string, any> | undefined;
      if (
        !actionRow ||
        actionRow.state !== "leased" ||
        Number(actionRow.generation) !== Number(action.generation)
      )
        return;
      actionPayload = obj(actionRow.payload);
      if (actionPayload.consumed === true) return;
      if (actionPayload.op !== "turn_end" && !action.key.startsWith("turn-end:"))
        return;
      const expectedStage =
        row.state === "finishing"
          ? "finish"
          : row.state === "clarifying" || row.state === "awaiting_confirm" || Number(row.plan_version ?? 0) === 0
            ? "plan"
            : row.phase === "cross"
              ? "cross"
              : "research";
      if (
        (actionPayload.planVersion !== undefined &&
          Number(actionPayload.planVersion) !== Number(row.plan_version)) ||
        (actionPayload.round !== undefined && Number(actionPayload.round) !== Number(row.round)) ||
        (actionPayload.stage !== undefined && actionPayload.stage !== expectedStage)
      ) {
        await this.markTurnActionConsumed(client, action);
        return;
      }
    }
    const consume = async () => {
      await this.markTurnActionConsumed(client, action);
    };
    if (TERMINAL.has(row.state)) {
      await consume();
      return;
    }
    const contract = (row.contract ?? null) as SwarmContract | null;
    if (!contract || contract.version !== 2) {
      await consume();
      return;
    }
    if (
      (contract.mode === "audit" || contract.mode === "supplement") &&
      !row.barrier_crossed_at
    ) {
      await client.query(
        `update swarm_run
            set barrier_crossed_at=coalesce(barrier_crossed_at, now()),
                phase='cross', updated_at=now()
          where account_id=$1 and run_id=$2`,
        [account, runId],
      );
      row = await this.row(client, account, runId);
    }
    // 折完本次 DSH 截点并更新行。
    await this.projectPendingLocked(client, account, runId, row);
    row = await this.row(client, account, runId);
    if (row.state === "finishing") {
      if (state === "failed" && classifyError(detail ?? "") === "fatal") {
        await this.settleTiming(client, account, row);
        await this.cancelNonPublishActions(client, account, runId, action?.key);
        const quota = /QUOTA|Insufficient Balance|insufficient_quota|402/i.test(detail ?? "");
        const contractBudgetHit =
          quota && (await this.isContractBudgetExhausted(client, account, runId, contract));
        const reason = contractBudgetHit
          ? "已达契约费用上限，保留已得材料并按预算上限收尾。"
          : quota
            ? "模型账户额度不足（QUOTA）；已得材料保留。"
            : "运行遇到不可重试的致命错误；已得材料保留。";
        await client.query(
          "update swarm_run set state_reason=$3, updated_at=now() where account_id=$1 and run_id=$2",
          [account, runId, reason],
        );
        if (!(await this.hasUsableClaims(client, account, runId))) {
          await localObservationBackfill(client, account, runId).catch(() => undefined);
        }
        await maybeExtractDeliveryBeforeFreeze(client, account, runId).catch(() => false);
        await settleAndFreeze(
          client,
          { account, runId },
          contractBudgetHit ? "limit" : "error",
          action,
        );
        await consume();
        return;
      }
      // 异步内核收尾回合报 KERNEL_SESSION_RESTORE_FAILED 时，限 1 次用干净会话重新派发收尾，避免跳过 research_deliver 直接冻结。
      if (state === "failed" && /KERNEL_SESSION_RESTORE_FAILED/i.test(detail ?? "")) {
        const freshKey = `finish:fresh:v${row.plan_version}:r${row.round}`;
        const alreadyFresh = (
          await client.query(
            "select 1 from swarm_action where account_id=$1 and run_id=$2 and key=$3 limit 1",
            [account, runId, freshKey],
          )
        ).rowCount;
        if (!alreadyFresh) {
          const deadline = new Date(Date.now() + 180_000);
          await client.query(
            `update swarm_run
                set finish_deadline=$3,
                    state_reason='收尾原会话恢复失败，已自动切换干净会话继续完成交付',
                    updated_at=now()
              where account_id=$1 and run_id=$2`,
            [account, runId, deadline],
          );
          await enqueueAction(client, {
            account,
            runId,
            key: freshKey,
            kind: "finish",
            payload: {
              planVersion: row.plan_version,
              round: row.round,
              finishReason: row.finish_reason ?? "limit",
              freshSession: true,
            },
          });
          await enqueueAction(client, {
            account,
            runId,
            key: `finish-timeout:fresh:v${row.plan_version}:r${row.round}`,
            kind: "finish",
            payload: { timeout: true },
            nextAt: deadline,
          });
          await this.emitRun(client, account, runId);
          await consume();
          return;
        }
      }
      await this.settleFinishingV2(client, account, row, { consumeAction: consume });
      return;
    }
    if (state === "failed") {
      if (classifyError(detail ?? "") === "fatal") {
        await this.settleTiming(client, account, row);
        await this.cancelNonPublishActions(client, account, runId, action?.key);
        const quota = /QUOTA|Insufficient Balance|insufficient_quota|402/i.test(detail ?? "");
        const maxCny = Number(contract.budget?.maxCny ?? 0);
        const spent = await this.spentCny(client, account, runId, { includeReserved: false });
        // 仅当探索期命中本机 finishReserveCny 预算预留线（非上游账户 QUOTA 耗尽）时，切 finishing 释放预留额做收尾交付。
        const reserveBudgetHit =
          /BUDGET_EXCEEDED|预算不足|finishReserve/i.test(detail ?? "") &&
          maxCny > 0 &&
          spent > 0 &&
          spent < maxCny - 0.05;
        if (reserveBudgetHit) {
          const deadline = new Date(Date.now() + 240_000);
          await client.query(
            `update swarm_run
                set state='finishing', finish_reason='limit', finish_deadline=$3,
                    state_reason='探索预算已触及收尾预留线：停止探索，使用预留预算完成核实与交付',
                    active_since=coalesce(active_since, now()), updated_at=now()
              where account_id=$1 and run_id=$2`,
            [account, runId, deadline],
          );
          await enqueueAction(client, {
            account,
            runId,
            key: `finish:v${row.plan_version}:r${row.round}`,
            kind: "finish",
            payload: { planVersion: row.plan_version, round: row.round, finishReason: "limit" },
          });
          await enqueueAction(client, {
            account,
            runId,
            key: `finish-timeout:v${row.plan_version}:r${row.round}`,
            kind: "finish",
            payload: { timeout: true },
            nextAt: deadline,
          });
          await this.emitRun(client, account, runId);
          await consume();
          return;
        }
        const contractBudgetHit =
          quota && (await this.isContractBudgetExhausted(client, account, runId, contract));
        const reason = contractBudgetHit
          ? "已达契约费用上限，保留已得材料并按预算上限收尾。"
          : quota
            ? "模型账户额度不足（QUOTA）；已得材料保留。"
            : "运行遇到不可重试的致命错误；已得材料保留。";
        await client.query(
          "update swarm_run set state_reason=$3, updated_at=now() where account_id=$1 and run_id=$2",
          [account, runId, reason],
        );
        if (!(await this.hasUsableClaims(client, account, runId))) {
          await localObservationBackfill(client, account, runId).catch(() => undefined);
        }
        await maybeExtractDeliveryBeforeFreeze(client, account, runId).catch(() => false);
        await settleAndFreeze(
          client,
          { account, runId },
          contractBudgetHit ? "limit" : "error",
          action,
        );
        await consume();
        return;
      }
      await this.settleTiming(client, account, row);
      const retry = await this.scheduleTransientRetry(client, account, row, detail);
      if (retry.status === "pending") {
        await consume();
        return;
      }
      if (retry.status === "exhausted") {
        const reason = "模型服务连续重试仍失败；已得材料保留。";
        await client.query(
          "update swarm_run set state_reason=$3, updated_at=now() where account_id=$1 and run_id=$2",
          [account, runId, reason],
        );
        await this.cancelNonPublishActions(client, account, runId, action?.key);
        if (!(await this.hasUsableClaims(client, account, runId))) {
          await localObservationBackfill(client, account, runId).catch(() => undefined);
        }
        await maybeExtractDeliveryBeforeFreeze(client, account, runId).catch(() => false);
        await settleAndFreeze(client, { account, runId }, "error", action);
        await consume();
        return;
      }
      await client.query(
        `update swarm_run set state_reason=$3, active_since=null, updated_at=now()
          where account_id=$1 and run_id=$2`,
        [account, runId, retry.reason],
      );
      await this.emitReport(client, account, runId, row.plan_version, retry.reason);
      await this.emitRun(client, account, runId);
      await consume();
      return;
    }
    if (state === "cancelled" || state === "cancel_unconfirmed") {
      if (state === "cancelled") {
        await this.cancelNonPublishActions(client, account, runId, action?.key);
        await settleAndFreeze(client, { account, runId }, "cancelled", action);
      }
      await consume();
      return;
    }
    if (row.state !== "running" && row.state !== "near_limit") {
      await consume();
      return;
    }
    await this.settleTiming(client, account, row);
    const active = Number(
      (
        await client.query(
          "select active_ms from swarm_run where account_id=$1 and run_id=$2",
          [account, runId],
        )
      ).rows[0]?.active_ms ?? 0,
    );
    const spent = await this.spentCny(client, account, runId);
    const maxCny = Number(contract.budget.maxCny ?? 0);
    const hardBudget = maxCny > 0 && spent >= maxCny - 1e-9;
    const outOfTime = active >= Number(row.limit_minutes) * 60_000;
    const fold = await loadFold(client, account, runId);
    const busyTasks = [...fold.tasks.values()].filter(
      (task) =>
        !["delivered", "blocked", "stopped", "failed", "superseded"].includes(task.state) &&
        !["root", "synthesis"].includes(task.kind),
    );
    if (busyTasks.length && !outOfTime && !hardBudget)
      throw new ApiFailure("TURN_PENDING", 409, "任务仍在执行，稍后复查。", {
        reason: "tasks_busy",
      });
    if (Number(row.round) <= 0) {
      await consume();
      return;
    }
    const eventSeq = Number(
      (
        await client.query(
          "select coalesce(max(seq),0)::bigint seq from swarm_event where account_id=$1 and run_id=$2",
          [account, runId],
        )
      ).rows[0]?.seq ?? 0,
    );
    const cut: Cut = {
      account,
      runId,
      planVersion: Number(row.plan_version ?? 1),
      round: Number(row.round ?? 1),
      seq: eventSeq,
    };
    const turnId =
      typeof actionPayload.turnId === "string" && actionPayload.turnId
        ? actionPayload.turnId
        : (action?.payload?.turnId as string | undefined) ?? randomUUID();
    let closed = await closeRound(client, cut, turnId);
    let shortCross = false;
    if (!closed) {
      const isShortCross =
        contract.mode === "discovery" &&
        Number(row.limit_rounds) <= 2 &&
        Number(row.round) >= Number(row.limit_rounds) &&
        Boolean(row.barrier_crossed_at) &&
        row.phase === "cross";
      if (!isShortCross) {
        // 迟交/重复 turn：只改实时投影，不重写关闭行，也不再推进阶段。
        await consume();
        return;
      }
      const live = await computeProjection(client, cut);
      closed = { gapMatrix: live.gapMatrix, lanes: live.lanes, canAnswer: live.canAnswer };
      shortCross = true;
    }
    const plan = await this.planOf(client, account, runId);
    const progressCtx = {
      account,
      runId,
      dossierId: row.dossier_id,
      planVersion: Number(row.plan_version ?? 1),
      round: Number(row.round ?? 1),
      model: this.dependencies.model,
      leadSession: row.lead_session ?? null,
      routeIds: (plan?.routes ?? []).map((route) => route.id),
    };
    let phase = row.phase;
    let barrierSet = Boolean(row.barrier_crossed_at);
    if (!shortCross && contract.mode === "discovery" && !barrierSet) {
      const shortContract = Number(row.limit_rounds) <= 2;
      if (shortContract && Number(row.round) >= Number(row.limit_rounds)) {
        await client.query(
          `update swarm_run
              set barrier_crossed_at=coalesce(barrier_crossed_at, now()),
                  phase='cross', updated_at=now()
            where account_id=$1 and run_id=$2`,
          [account, runId],
        );
        phase = "cross";
        barrierSet = true;
        const gaps = closed.gapMatrix.cells
          .filter((cell) => cell.state !== "met")
          .slice(0, 12)
          .map((cell) => ({
            id: `${cell.targetId ?? "__global__"}:${cell.dimensionId}`,
            status: cell.state,
            text: `${cell.dimensionId}：${cell.reasons.slice(0, 3).join("；")}`,
          }));
        await enqueueAction(client, {
          account,
          runId,
          key: `advance:cross:v${row.plan_version}:r${row.round}`,
          kind: "advance",
          payload: {
            planVersion: row.plan_version,
            round: row.round,
            phase: "cross",
            stage: "cross",
            crossRound: true,
            gaps,
          },
        });
        await emitProgress(client, progressCtx, phase, closed);
        await this.emitReport(
          client,
          account,
          runId,
          row.plan_version,
          "短约进入同轮交叉挑战与核实",
        );
        await this.emitRun(client, account, runId);
        await consume();
        return;
      }
      if (Number(row.round) >= 2) {
        await client.query(
          `update swarm_run
              set barrier_crossed_at=coalesce(barrier_crossed_at, now()),
                  phase='cross', updated_at=now()
            where account_id=$1 and run_id=$2`,
          [account, runId],
        );
        phase = "cross";
        barrierSet = true;
      }
    }
    await emitProgress(client, progressCtx, phase, closed);
    const matrix = closed.gapMatrix;
    const canAnswer = closed.canAnswer;
    const verifiedTotal = matrix.cells.reduce((sum, cell) => sum + cell.verified, 0);
    const allExhausted =
      matrix.cells.length > 0 &&
      matrix.cells.every((cell) => cell.state === "exhausted_not_found");
    const routes = await loadApproaches(client, account, runId);
    const routesBlocked =
      routes.length > 0 &&
      routes.every((route) => ["blocked", "stopped", "merged"].includes(route.state));
    const allBlocked =
      (matrix.cells.length > 0 && matrix.cells.every((cell) => cell.state !== "open")) ||
      routesBlocked;
    const outOfRounds = Number(row.round) >= Number(row.limit_rounds);
    const softSpent = await this.spentCny(client, account, runId, { includeReserved: false });
    const soft = evaluateSoftWatermark({
      usedRounds: Number(row.round),
      limitRounds: Number(row.limit_rounds),
      activeMs: active,
      limitMinutes: Number(row.limit_minutes),
      spentCny: softSpent,
      maxCny: maxCny > 0 ? maxCny : 0,
    });
    const deepDiscovery =
      contract.mode === "discovery" && Number(row.limit_rounds) >= 3;
    let deliveryReviewHold: {
      action:
        | "submit_draft_and_critic_review"
        | "await_critic_review"
        | "revise_from_critic"
        | "revise_final";
      draftVersion: number;
      reviseCount: number;
      criticSummary?: string;
      criticIssues?: DeliveryReviewIssue[];
    } | null = null;
    if (
      deepDiscovery &&
      canAnswer &&
      !outOfTime &&
      !outOfRounds &&
      !hardBudget &&
      !soft.reached &&
      !shortCross
    ) {
      const draftRow = (
        await client.query(
          "select delivery_draft from swarm_run where account_id=$1 and run_id=$2",
          [account, runId],
        )
      ).rows[0] as { delivery_draft?: unknown } | undefined;
      const draftRoot = obj(
        typeof draftRow?.delivery_draft === "string"
          ? (() => {
              try {
                return JSON.parse(draftRow.delivery_draft);
              } catch {
                return {};
              }
            })()
          : draftRow?.delivery_draft,
      );
      const hasDraft = Boolean(draftRoot.draft && typeof draftRoot.draft === "object");
      const draftVersion = hasDraft
        ? Math.max(1, Number(draftRoot.draftVersion ?? 1) || 1)
        : 0;
      const rawReviews = Array.isArray(draftRoot.reviews) ? draftRoot.reviews : [];
      const criticReviews = rawReviews
        .map((item) => obj(item))
        .filter(
          (item) =>
            (item.role === "critic" || item.role === "verifier") &&
            (item.verdict === "approved" || item.verdict === "revise"),
        );
      const latestByReviewer = new Map<string, string>();
      for (const r of criticReviews) {
        if (Number(r.draftVersion ?? 0) >= draftVersion && typeof r.member === "string") {
          latestByReviewer.set(r.member, String(r.verdict));
        }
      }
      const latestVerdicts = [...latestByReviewer.values()];
      const approvedLatest =
        draftVersion > 0 &&
        latestVerdicts.includes("approved") &&
        !latestVerdicts.includes("revise");
      const reviseReviews = criticReviews.filter((r) => r.verdict === "revise");
      const reviseCount = reviseReviews.length;
      const latestRevise = reviseReviews.at(-1) ?? null;
      const reviewedLatest = draftVersion > 0 && latestByReviewer.size > 0;

      if (!approvedLatest) {
        if (!hasDraft) {
          deliveryReviewHold = {
            action: "submit_draft_and_critic_review",
            draftVersion: 0,
            reviseCount,
          };
        } else if (!reviewedLatest && reviseCount < 2) {
          deliveryReviewHold = {
            action: "await_critic_review",
            draftVersion,
            reviseCount,
          };
        } else if (
          latestRevise &&
          Number(latestRevise.draftVersion ?? 0) >= draftVersion &&
          reviseCount <= 2
        ) {
          deliveryReviewHold = {
            action: reviseCount >= 2 ? "revise_final" : "revise_from_critic",
            draftVersion,
            reviseCount,
            criticSummary:
              typeof latestRevise.summary === "string" ? latestRevise.summary : "",
            criticIssues: Array.isArray(latestRevise.issues)
              ? (latestRevise.issues as DeliveryReviewIssue[])
              : [],
          };
        }
      }
    }

    if (deliveryReviewHold) {
      const nextRound = Number(row.round) + 1;
      const holdReason =
        deliveryReviewHold.action === "submit_draft_and_critic_review"
          ? "覆盖达标，进入整案草稿提交与独立 Critic 系统审查"
          : deliveryReviewHold.action === "await_critic_review"
            ? `等待独立 Critic 审查第 v${deliveryReviewHold.draftVersion} 版整案草稿`
            : `独立 Critic 退回第 v${deliveryReviewHold.draftVersion} 版整案草稿，进入第 ${deliveryReviewHold.reviseCount} 轮修订`;
      await client.query(
        `update swarm_run
            set round=$3,
                phase='cross',
                barrier_crossed_at=coalesce(barrier_crossed_at, now()),
                state='running',
                state_reason=$4,
                active_since=now(),
                updated_at=now()
          where account_id=$1 and run_id=$2`,
        [account, runId, nextRound, holdReason],
      );
      await enqueueAction(client, {
        account,
        runId,
        key: `advance:review:v${row.plan_version}:r${nextRound}`,
        kind: "advance",
        payload: {
          planVersion: row.plan_version,
          round: nextRound,
          phase: "cross",
          deliveryReviewAction: deliveryReviewHold.action,
          draftVersion: deliveryReviewHold.draftVersion,
          reviseCount: deliveryReviewHold.reviseCount,
          ...(deliveryReviewHold.criticSummary
            ? { criticSummary: deliveryReviewHold.criticSummary }
            : {}),
          ...(deliveryReviewHold.criticIssues?.length
            ? { criticIssues: deliveryReviewHold.criticIssues }
            : {}),
          gaps: [],
        },
      });
      await this.emitReport(client, account, runId, row.plan_version, holdReason);
      await this.emitRun(client, account, runId);
      await consume();
      return;
    }

    const reached =
      canAnswer || allBlocked || outOfTime || outOfRounds || hardBudget || shortCross;
    if (reached) {
      const finishReason = canAnswer
        ? "answered"
        : allExhausted || allBlocked
          ? "all_blocked"
          : "limit";
      const remainingMs = Math.max(0, Number(row.limit_minutes) * 60_000 - active);
      if (remainingMs <= 0 || hardBudget) {
        await this.cancelNonPublishActions(client, account, runId, action?.key);
        const hasUsable = await this.hasUsableClaims(client, account, runId);
        if (!hasUsable) {
          await localObservationBackfill(client, account, runId).catch(() => undefined);
        }
        await maybeExtractDeliveryBeforeFreeze(client, account, runId).catch(() => false);
        await settleAndFreeze(
          client,
          { account, runId },
          finishReason as FinishCause,
          action,
        );
        await consume();
        return;
      }
      const deadline = new Date(Date.now() + 240_000);
      await client.query(
        `update swarm_run
            set state='finishing', phase=$6, finish_reason=$3, finish_deadline=$4,
                state_reason=$5, active_since=coalesce(active_since, now()), updated_at=now()
          where account_id=$1 and run_id=$2`,
        [
          account,
          runId,
          finishReason,
          deadline,
          "达标或到限：停止新增任务，正在让负责人收尾并提交成稿",
          phase,
        ],
      );
      await enqueueAction(client, {
        account,
        runId,
        key: `finish:v${row.plan_version}:r${row.round}`,
        kind: "finish",
        payload: {
          planVersion: row.plan_version,
          round: row.round,
          finishReason,
        },
      });
      await enqueueAction(client, {
        account,
        runId,
        key: `finish-timeout:v${row.plan_version}:r${row.round}`,
        kind: "finish",
        payload: { timeout: true },
        nextAt: deadline,
      });
      await this.emitRun(client, account, runId);
      await consume();
      return;
    }
    const nextRound = Number(row.round) + 1;
    const nextPhase: "independent" | "cross" =
      barrierSet || nextRound >= 3 ? "cross" : "independent";
    const near = soft.reached;
    // 已经在 near_limit 跑过一次收尾轮次，不再继续派发普通研究轮次，直接转 finishing 冻结已有成果。
    if (near && row.state === "near_limit") {
      const deadline = new Date(Date.now() + 240_000);
      await client.query(
        `update swarm_run
            set state='finishing', phase=$4, finish_reason='limit', finish_deadline=$3,
                state_reason='已过软水位收尾轮次：停止新增探索，直接收尾并冻结已有成果',
                active_since=coalesce(active_since, now()), updated_at=now()
          where account_id=$1 and run_id=$2`,
        [account, runId, deadline, nextPhase],
      );
      await enqueueAction(client, {
        account,
        runId,
        key: `finish:v${row.plan_version}:r${row.round}`,
        kind: "finish",
        payload: {
          planVersion: row.plan_version,
          round: row.round,
          finishReason: "limit",
        },
      });
      await enqueueAction(client, {
        account,
        runId,
        key: `finish-timeout:v${row.plan_version}:r${row.round}`,
        kind: "finish",
        payload: { timeout: true },
        nextAt: deadline,
      });
      await this.emitRun(client, account, runId);
      await consume();
      return;
    }
    const nearReason = soft.reached
      ? soft.reason === "rounds"
        ? `快到额度了（轮次 ${row.round} / ${row.limit_rounds}）`
        : soft.reason === "time"
          ? `快到额度了（已用 ${Math.round(active / 60_000)} 分钟 / ${row.limit_minutes} 分钟）`
          : soft.reason === "cost"
            ? "快到额度了（费用接近预算上限）"
            : "快到额度了"
      : null;
    const gaps = matrix.cells
      .filter((cell) => cell.state !== "met")
      .slice(0, 12)
      .map((cell) => ({
        id: `${cell.targetId ?? "__global__"}:${cell.dimensionId}`,
        status: cell.state,
        text: `${cell.dimensionId}：${cell.reasons.slice(0, 3).join("；")}`,
      }));
    await client.query(
      `update swarm_run set round=$3, phase=$4, state=$5, state_reason=$6,
         active_since=now(), updated_at=now()
       where account_id=$1 and run_id=$2`,
      [
        account,
        runId,
        nextRound,
        nextPhase,
        near ? "near_limit" : "running",
        nearReason,
      ],
    );
    if (near && row.state !== "near_limit")
      await this.nudgeDeliveryIfNeeded(
        client,
        account,
        runId,
        Number(row.plan_version ?? 1),
        nextRound,
      ).catch(() => false);
    await enqueueAction(client, {
      account,
      runId,
      key: `advance:v${row.plan_version}:r${nextRound}`,
      kind: "advance",
      payload: {
        planVersion: row.plan_version,
        round: nextRound,
        phase: nextPhase,
        gaps,
      },
    });
    await this.emitRun(client, account, runId);
    await consume();
    void verifiedTotal;
  }

  /**
   * 一轮结束：结算计时、按额度决定是继续下一轮还是收尾。
   * 返回是否已经安排了下一轮。
   */
  async onTurnEnd(
    account: string,
    runId: string,
    state: "completed" | "failed" | "cancelled" | "cancel_unconfirmed",
    detail?: string,
    action?: SwarmAction,
  ): Promise<{ continued: boolean }> {
    // 同一运行上还有别的回合在跑时，绝不能自己再起一回合：
    // 只有带 turn-end 动作的 v2 会退回 pending 延后复查；旧调用保持原行为。
    if (this.dependencies.kernel.isLive(runId)) {
      if (action)
        throw new ApiFailure("TURN_PENDING", 409, "内核回合仍在运行，稍后复查。", {
          reason: "kernel_live",
        });
      return { continued: false };
    }
    type TurnDecision = {
      driver?: boolean;
      kickoff?: boolean;
      round?: number;
      phase?: "independent" | "cross";
      gaps?: { id: string; status: string; text: string }[];
    };
    const turnOutcome: { decision: TurnDecision | null } = { decision: null };
    await this.dependencies.db.withAccount(account, async (client) => {
      const row = await this.row(client, account, runId).catch(() => null);
      if (!row) return;
      if (TERMINAL.has(row.state)) return;
      const driverManaged = Number(row.driver_version ?? 0) >= 2;
      if (driverManaged && row.contract && Number((row.contract as any).version) === 2) {
        await this.handleTurnEndV2(client, account, runId, row, state, detail, action);
        return;
      }

      // 已进入 finishing：回合结束直接本地结算（不再推进下一轮）。
      if (row.state === "finishing") {
        if (driverManaged && state === "failed" && classifyError(detail ?? "") === "fatal") {
          await this.settleTiming(client, account, row);
          await cancelPendingActions(client, account, runId);
          const quota = /QUOTA|Insufficient Balance|insufficient_quota|402/i.test(detail ?? "");
          const reason = quota
            ? "模型账户额度不足（QUOTA），收尾阶段直接停止：已得材料保留。"
            : "运行遇到不可重试的致命错误，已停止：已得材料保留。";
          await this.finalizeRunState(client, account, row, {
            state: "failed",
            endReason: "error",
            reason,
            finishReason: row.finish_reason ?? null,
          });
          await this.emitSimple(client, account, runId, "bus", {
            seq: 0,
            at: new Date().toISOString(),
            type: "system",
            from: "system",
            to: "user",
            text: `（${reason}）`,
            refs: {},
          } satisfies BusEntry);
          await this.emitReport(client, account, runId, row.plan_version, reason);
          await this.emitRun(client, account, runId);
          return;
        }
        await this.settleFinishing(client, account, row);
        return;
      }

      // 任何阶段这一轮真要失败，就照实标出来：不能让崩溃悄悄挂着。
      if (state === "failed") {
        if (driverManaged) {
          // 402 / QUOTA / 权限等致命错：绝不重试，也绝不发起付费收尾，直接结算停止。
          if (classifyError(detail ?? "") === "fatal") {
            await this.settleTiming(client, account, row);
            await cancelPendingActions(client, account, runId);
            const quota = /QUOTA|Insufficient Balance|insufficient_quota|402/i.test(detail ?? "");
            const maxCny = Number(row.contract?.budget.maxCny ?? 0);
            const spent = quota && maxCny > 0 ? await this.spentCny(client, account, row.run_id) : 0;
            const contractBudgetHit =
              quota &&
              (maxCny > 0 && (spent >= maxCny * 0.8 || /BUDGET_EXCEEDED/i.test(detail ?? "")));
            if (contractBudgetHit) {
              const reason = `本次群研已达到预算上限（约 ¥${spent.toFixed(2)} / ¥${maxCny}），已停止新增调用并保留已有结论和证据。`;
              await this.finalizeRunState(client, account, row, {
                state: "partial",
                endReason: "limit",
                reason,
              });
              await this.emitSimple(client, account, runId, "bus", {
                seq: 0,
                at: new Date().toISOString(),
                type: "system",
                from: "system",
                to: "user",
                text: `（${reason}）`,
                refs: {},
              } satisfies BusEntry);
              await this.emitReport(client, account, runId, row.plan_version, reason);
              await this.emitRun(client, account, runId);
              return;
            }
            const reason = quota
              ? "模型账户额度不足（QUOTA）；已交的结论和证据都还在，这一轮直接停止。"
              : "运行遇到不可重试的致命错误；已得材料保留。";
            await this.finalizeRunState(client, account, row, {
              state: "failed",
              endReason: "error",
              reason,
            });
            await this.emitSimple(client, account, runId, "bus", {
              seq: 0,
              at: new Date().toISOString(),
              type: "system",
              from: "system",
              to: "user",
              text: `（${reason}）`,
              refs: {},
            } satisfies BusEntry);
            await this.emitReport(client, account, runId, row.plan_version, reason);
            await this.emitRun(client, account, runId);
            return;
          }
          if (row.state !== "running" && row.state !== "near_limit") return;
          await this.settleTiming(client, account, row);
          const retry = await this.scheduleTransientRetry(client, account, row, detail);
          if (retry.status === "pending") return;
          if (retry.status === "exhausted") {
            const reason = "模型服务连续重试仍失败；已得材料保留。";
            await this.finalizeRunState(client, account, row, {
              state: "failed",
              endReason: "error",
              reason,
            });
            await this.emitSimple(client, account, runId, "bus", {
              seq: 0,
              at: new Date().toISOString(),
              type: "system",
              from: "system",
              to: "user",
              text: `（${reason}）`,
              refs: {},
            } satisfies BusEntry);
            await this.emitReport(client, account, runId, row.plan_version, reason);
            await this.emitRun(client, account, runId);
            return;
          }
          await client.query(
            `update swarm_run set state_reason=$3, active_since=null, updated_at=now()
              where account_id=$1 and run_id=$2`,
            [account, runId, retry.reason],
          );
          await this.emitReport(client, account, runId, row.plan_version, retry.reason);
          await this.emitRun(client, account, runId);
          return;
        }
        // 会话读不回来不能当成「研究失败」：队伍和产出还在，标成暂停由用户决定。
        const restoreFailed = /KERNEL_SESSION_RESTORE_FAILED/.test(detail ?? "");
        const nextState = restoreFailed ? "paused" : "failed";
        const quota = /QUOTA|Insufficient Balance|insufficient_quota|402/i.test(detail ?? "");
        // 网络抖动（模型转发 fetch failed / 上游 5xx / 超时）不是研究失败：
        // 转成暂停、写清原因、保留名册与已有产出，用户点继续就能接着跑。
        const transient =
          /MODEL_UPSTREAM_UNAVAILABLE|fetch failed|ECONNRESET|ETIMEDOUT|socket hang up|network|503|502|504/i.test(
            detail ?? "",
          );
        // 结算这一段的活动时长：失败也要如实记上，不能清零。
        await this.settleTiming(client, account, row);
        const stateNow = restoreFailed || transient ? "paused" : "failed";
        const reason = restoreFailed
          ? "这一段会话读不回来，为避免重复建队没有继续；产出和名册都还在，可以稍后再试"
          : quota
            ? "模型账户额度不足（QUOTA），这一轮没法继续；已交的结论和证据都还在"
            : transient
              ? "模型服务暂时连不上（网络抖动或上游 5xx，已重试过），这一轮停在这里；恢复后点继续就能接着跑"
              : "这一轮执行失败";
        await client.query(
          `update swarm_run set state=$3, end_reason=$4, state_reason=$5, active_since=null,
             ended_at=case when $3='failed' then now() else ended_at end, updated_at=now()
           where account_id=$1 and run_id=$2`,
          [account, runId, stateNow, stateNow === "failed" ? "error" : null, reason],
        );
        if (stateNow === "failed")
          await this.settleTerminal(client, account, runId, reason);
        await this.emitRun(client, account, runId);
        return;
      }

      // 澄清和等确认这两段不算研究轮次：澄清没出计划就停在那里等用户；
      // 暂停 / 已结束 / 收尾中的运行不再自动续跑。
      if (row.state !== "running" && row.state !== "near_limit") return;
      if (state === "cancelled" || state === "cancel_unconfirmed") return;
      await this.settleTiming(client, account, row);
      const active = Number(
        (
          await client.query(
            "select active_ms from swarm_run where account_id=$1 and run_id=$2",
            [account, runId],
          )
        ).rows[0]?.active_ms ?? 0,
      );
      const outOfTime = active >= Number(row.limit_minutes) * 60_000;
      const outOfRounds = Number(row.round) >= Number(row.limit_rounds);
      const counts = await this.claimSettlementCounts(client, account, runId);
      const { claims, pending, verifiedCount } = counts;
      const answered = pending.length === 0 && (verifiedCount > 0 || claims.length > 0);
      const routes = await loadApproaches(client, account, runId);
      const allBlocked =
        routes.length > 0 &&
        routes.every((route) => ["blocked", "stopped", "merged"].includes(route.state));

      if (driverManaged) {
        // 推进前先更新屏障：discovery 第 2 轮独立交付后（短约最后一轮独立交付后）跨屏障；
        // audit/supplement 首轮即跨屏障。
        const contractMode = row.contract?.mode ?? null;
        const shouldCross =
          contractMode === "audit" || contractMode === "supplement"
            ? Number(row.round) >= 1
            : contractMode === "discovery"
              ? Number(row.round) >= 2 ||
                (Number(row.limit_rounds) <= 2 && Number(row.round) >= Number(row.limit_rounds))
              : false;
        let barrier = row.barrier_crossed_at ?? null;
        let phase: "independent" | "cross" = row.phase;
        if (shouldCross && !barrier) {
          barrier = new Date();
          phase = "cross";
          await client.query(
            `update swarm_run
                set barrier_crossed_at=coalesce(barrier_crossed_at, now()),
                    phase='cross', updated_at=now()
              where account_id=$1 and run_id=$2`,
            [account, runId],
          );
        }
        const spent = await this.spentCny(client, account, runId);
        const softSpent = await this.spentCny(client, account, runId, { includeReserved: false });
        const maxCny = Number(row.contract?.budget.maxCny ?? 0);
        const soft = evaluateSoftWatermark({
          usedRounds: Number(row.round),
          limitRounds: Number(row.limit_rounds),
          activeMs: active,
          limitMinutes: Number(row.limit_minutes),
          spentCny: softSpent,
          maxCny: maxCny > 0 ? maxCny : 0,
        });
        const hardBudget = maxCny > 0 && spent >= maxCny - 1e-9;
        const reached =
          answered || allBlocked || outOfTime || outOfRounds || hardBudget;
        if (reached) {
          const remainingMs = Math.max(0, Number(row.limit_minutes) * 60_000 - active);
          if (remainingMs <= 0 || hardBudget) {
            const settlement = this.buildSettlement(row, counts, {
              answered,
              allBlocked,
              outOfTime,
              outOfRounds,
              hardLimit: hardBudget,
            });
            await this.finalizeRunState(client, account, row, {
              ...settlement,
              finishReason: answered ? "answered" : allBlocked ? "all_blocked" : "limit",
            });
            await this.emitReport(client, account, runId, row.plan_version, settlement.reason);
            await this.emitRun(client, account, runId);
            return;
          }
          const deadline = new Date(Date.now() + 240_000);
          const finishReason = answered ? "answered" : allBlocked ? "all_blocked" : "limit";
          await client.query(
            `update swarm_run set state='finishing', phase=$6, finish_reason=$3,
               finish_deadline=$4, state_reason=$5,
               active_since=coalesce(active_since, now()), updated_at=now()
             where account_id=$1 and run_id=$2`,
            [
              account,
              runId,
              finishReason,
              deadline,
              "达标或到限：停止新增任务，正在让负责人收尾并提交成稿",
              phase,
            ],
          );
          await enqueueAction(client, {
            account,
            runId,
            key: `finish:v${row.plan_version}:r${row.round}`,
            kind: "finish",
            payload: {
              planVersion: row.plan_version,
              round: row.round,
              finishReason,
            },
          });
          await enqueueAction(client, {
            account,
            runId,
            key: `finish-timeout:v${row.plan_version}:r${row.round}`,
            kind: "finish",
            payload: { timeout: true },
            nextAt: deadline,
          });
          await this.emitReport(
            client,
            account,
            runId,
            row.plan_version,
            "达标或到限：进入收尾",
          );
          await this.emitRun(client, account, runId);
          return;
        }
        // 第 1 轮还没开跑（如确认计划后负责人上一轮还没让出会话）：补开跑动作，不推进到第 2 轮。
        if (Number(row.round) <= 1 && !row.kickoff_at) {
          await client.query(
            `update swarm_run set kickoff_at=coalesce(kickoff_at, now()), state='running',
               state_reason=null, active_since=coalesce(active_since, now()), updated_at=now()
             where account_id=$1 and run_id=$2`,
            [account, runId],
          );
          await enqueueAction(client, {
            account,
            runId,
            key: `start:v${row.plan_version}`,
            kind: "start",
            payload: { planVersion: row.plan_version },
          });
          await this.emitRun(client, account, runId);
          turnOutcome.decision = { driver: true };
          return;
        }
        const nextRound = Number(row.round) + 1;
        const nextPhase: "independent" | "cross" =
          barrier || nextRound >= 3 ? "cross" : "independent";
        const near = soft.reached;
        const nearReason = soft.reached
          ? soft.reason === "rounds"
            ? `快到额度了（轮次 ${row.round} / ${row.limit_rounds}）`
            : soft.reason === "time"
              ? `快到额度了（已用 ${Math.round(active / 60_000)} 分钟 / ${row.limit_minutes} 分钟）`
              : soft.reason === "cost"
                ? "快到额度了（费用接近预算上限）"
                : "快到额度了"
          : null;
        const gaps = pending.slice(0, 12).map((claim) => ({
          id: claim.id,
          status: claim.status,
          text: claim.text.slice(0, 120),
        }));
        await client.query(
          `update swarm_run set round=$3, phase=$4, state=$5, state_reason=$6,
             active_since=now(), updated_at=now()
           where account_id=$1 and run_id=$2`,
          [
            account,
            runId,
            nextRound,
            nextPhase,
            near ? "near_limit" : "running",
            nearReason,
          ],
        );
        await enqueueAction(client, {
          account,
          runId,
          key: `advance:v${row.plan_version}:r${nextRound}`,
          kind: "advance",
          payload: {
            planVersion: row.plan_version,
            round: nextRound,
            phase: nextPhase,
            gaps,
          },
        });
        await this.emitReport(client, account, runId, row.plan_version, nearReason);
        await this.emitRun(client, account, runId);
        turnOutcome.decision = { driver: true };
        return;
      }

      // 旧 run（driver_version < 2）：原有推进语义完全保留。
      if (answered || allBlocked || outOfTime || outOfRounds) {
        const settlement = this.buildSettlement(row, counts, {
          answered,
          allBlocked,
          outOfTime,
          outOfRounds,
        });
        await this.finalizeRunState(client, account, row, settlement);
        await this.emitReport(client, account, runId, row.plan_version, settlement.reason);
        await this.emitRun(client, account, runId);
        return;
      }
      // 第 1 轮还没开跑（承诺过只有一次）：先补开跑指令，不要当第二轮推进。
      if (Number(row.round) <= 1 && !row.kickoff_at) {
        await client.query(
          "update swarm_run set kickoff_at=now(), state='running', state_reason=null, active_since=coalesce(active_since, now()), updated_at=now() where account_id=$1 and run_id=$2",
          [account, runId],
        );
        await this.emitRun(client, account, runId);
        turnOutcome.decision = { round: 1, kickoff: true };
        return;
      }
      // 轮次和阶段由服务端推进：前 2 轮独立，第 3 轮起交叉。
      const nextRound = Number(row.round) + 1;
      const phase: "independent" | "cross" = nextRound >= 3 ? "cross" : "independent";
      const near =
        active >= Number(row.limit_minutes) * 60_000 * 0.8 ||
        nextRound >= Number(row.limit_rounds);
      await client.query(
        `update swarm_run set round=$3, phase=$4, state=$5, state_reason=$6,
           active_since=now(), updated_at=now()
         where account_id=$1 and run_id=$2`,
        [
          account,
          runId,
          nextRound,
          phase,
          near ? "near_limit" : "running",
          near
            ? `快到额度了（已用 ${Math.round(active / 60_000)} 分钟 / ${row.limit_minutes} 分钟）`
            : null,
        ],
      );
      if (near && row.state !== "near_limit")
        await this.nudgeDeliveryIfNeeded(
          client,
          account,
          runId,
          Number(row.plan_version ?? 1),
          nextRound,
        ).catch(() => false);
      await this.emitReport(client, account, runId, row.plan_version, row.state_reason);
      await this.emitRun(client, account, runId);
      turnOutcome.decision = {
        round: nextRound,
        kickoff: false,
        phase,
        gaps: pending.slice(0, 12).map((claim) => ({
          id: claim.id,
          status: claim.status,
          text: claim.text.slice(0, 120),
        })),
      };
    });
    const decision = turnOutcome.decision as TurnDecision | null;
    if (!decision) return { continued: false };
    if (decision.driver) return { continued: true };
    // 第 1 轮是开跑（要带上计划与编制）；第 3 轮起附精简的 Context Packet。
    const packet = decision.kickoff
      ? ""
      : await this.dependencies.db.withAccount(account, (client) =>
          decision.round! >= 3 ? contextPacket(client, { account, runId }) : Promise.resolve(""),
        );
    const gapLines =
      decision.gaps && decision.gaps.length
        ? [
            "这些结论还没有通过独立核实，是这一批要补的缺口（补齐后才算交付）：",
            ...decision.gaps.map(
              (gap, index) =>
                `${index + 1}. [${gap.status}] ${gap.text}（${gap.id}）`,
            ),
            "已经核实的不必重做；也不要重复已经交付过的结果。",
          ].join("\n")
        : "";
    const prompt = decision.kickoff
      ? kickoffPrompt(
          await this.dependencies.db.withAccount(account, (client) =>
            this.planOf(client, account, runId),
          ),
        )
      : [
          "继续推进这一批任务。先看任务板还有哪些没交付，把没人做的分给队员，收齐之后再综合。",
          gapLines,
          packet,
        ]
          .filter(Boolean)
          .join("\n\n");
    await this.dependencies.kernel
      .submit(account, runId, { mode: "swarm", prompt })
      .catch(() => undefined);
    return { continued: true };
  }

  /**
   * 收件箱里群研卡的决定（契约 §5）。不是群研卡就返回 null，交回原来的审批流程。
   * 批准 = 真的做下去（加人 / 追加额度 / 接受扩大范围 / 再查一轮），驳回 = 收尾或维持原样。
   */
  async decideCard(
    account: string,
    approvalId: string,
    body: { decision?: unknown; answers?: unknown },
  ): Promise<{ state: string; runId: string; note: string } | null> {
    const decision = body.decision === "reject" ? "reject" : "approve";
    const answers =
      body.answers && typeof body.answers === "object"
        ? (body.answers as Record<string, unknown>)
        : {};
    const card = await this.dependencies.db.withAccount(account, (client) =>
      readSwarmCard(client, account, approvalId),
    );
    if (!card) return null;
    if (card.state !== "pending")
      throw new ApiFailure("APPROVAL_CONFLICT", 409, `这张${cardLabel(card.kind)}已经处理过了，请刷新。`);

    if (card.kind === "swarm_divergence") {
      // 批准 = 再查一轮；驳回 = 按「有争议」写入报告。
      // E1：卡片的处理和运行收尾必须在同一个事务里——之前分两次写，
      // 收尾那次因为 end_reason 不在约束里失败，卡片却已经变成 rejected，运行卡在 awaiting_review。
      const finish = async (client: pg.PoolClient) => {
        await client.query(
          "update approval set state=$3, decided_at=now(), decided_scope='once' where account_id=$1 and id=$2",
          [account, approvalId, decision === "approve" ? "approved" : "rejected"],
        );
        await this.closeInterventionForCard(client, account, approvalId);
        const row = await this.row(client, account, card.runId);
        const v2 =
          Number(row.driver_version ?? 0) >= 2 &&
          row.contract &&
          Number((row.contract as any).version) === 2;
        if (decision === "approve") {
          const nextRound = Number(row.round) + 1;
          const nextPhase =
            row.barrier_crossed_at || nextRound >= 3 ? "cross" : row.phase;
          await client.query(
            `update swarm_run set state='running', state_reason=null, end_reason=null, ended_at=null,
               round=$3, phase=$4, active_since=now(), updated_at=now()
             where account_id=$1 and run_id=$2`,
            [account, row.run_id, nextRound, nextPhase],
          );
          if (v2) {
            const matrix = (
              await computeProjection(client, {
                account,
                runId: row.run_id,
                planVersion: Number(row.plan_version ?? 1),
                round: nextRound,
                seq: Number(
                  (
                    await client.query(
                      "select coalesce(max(seq),0)::bigint seq from swarm_event where account_id=$1 and run_id=$2",
                      [account, row.run_id],
                    )
                  ).rows[0]?.seq ?? 0,
                ),
              })
            ).gapMatrix;
            await enqueueAction(client, {
              account,
              runId: row.run_id,
              key: `advance:v${row.plan_version}:r${nextRound}`,
              kind: "advance",
              payload: {
                planVersion: row.plan_version,
                round: nextRound,
                phase: nextPhase,
                gaps: matrix.cells
                  .filter((cell) => cell.state !== "met")
                  .slice(0, 12)
                  .map((cell) => ({
                    id: `${cell.targetId ?? "__global__"}:${cell.dimensionId}`,
                    status: cell.state,
                    text: `${cell.dimensionId}：${cell.reasons.slice(0, 3).join("；")}`,
                  })),
              },
            });
          }
          await this.emitRun(client, account, row.run_id);
          return row;
        }
        if (v2) {
          await client.query(
            "update swarm_run set phase='cross', state_reason=$3, updated_at=now() where account_id=$1 and run_id=$2",
            [
              account,
              card.runId,
              "按「有争议」写入：有分歧的结论照实列在报告的争议一节。",
            ],
          );
          await settleAndFreeze(client, { account, runId: card.runId }, "user_wrote_disputes");
        } else {
          await client.query(
            `update swarm_run set state='partial', phase='cross',
               state_reason=$3, end_reason='user_wrote_disputes', ended_at=now(), updated_at=now()
             where account_id=$1 and run_id=$2`,
            [
              account,
              card.runId,
              "按「有争议」写入：有分歧的结论照实列在报告的争议一节。",
            ],
          );
          await this.emitReport(client, account, card.runId, row.plan_version, "按「有争议」写入");
          await this.emitRun(client, account, card.runId);
        }
        await this.emitSimple(client, account, card.runId, "bus", {
          seq: 0,
          at: new Date().toISOString(),
          type: "system",
          from: "system",
          to: "user",
          text: "（按「有争议」写入报告，这次研究到此结束。）",
          refs: {},
        } satisfies BusEntry);
        return row;
      };
      await this.dependencies.db.withAccount(account, finish);
      if (decision === "approve") {
        const afterRow = await this.dependencies.db.withAccount(account, (client) =>
          this.row(client, account, card.runId),
        );
        const v2After =
          Number(afterRow.driver_version ?? 0) >= 2 &&
          afterRow.contract &&
          Number((afterRow.contract as any).version) === 2;
        if (!v2After) {
          await this.dependencies.kernel
            .submit(account, card.runId, {
              mode: "swarm",
              prompt: `用户希望把分歧再查一轮。先看还有哪些结论停留在「有争议」，针对它们继续找证据或改主张，再重新核实一遍。`,
            })
            .catch(() => undefined);
        }
        return { state: "approved", runId: card.runId, note: "已再查一轮。" };
      }
      await this.settleDeliveries(account, card.runId).catch(() => undefined);
      return { state: "rejected", runId: card.runId, note: "按「有争议」写入报告，已收尾。" };
    }

    await this.dependencies.db.withAccount(account, async (client) => {
      await client.query(
        "update approval set state=$3, decided_at=now(), decided_scope='once' where account_id=$1 and id=$2",
        [account, approvalId, decision === "approve" ? "approved" : "rejected"],
      );
      await this.closeInterventionForCard(client, account, approvalId);
      const row = await this.row(client, account, card.runId);
      if (decision === "reject") {
        await this.emitSimple(client, account, card.runId, "bus", {
          seq: 0,
          at: new Date().toISOString(),
          type: "system",
          from: "system",
          to: "user",
          text: `（${cardLabel(card.kind)}已驳回，维持原样。）`,
          refs: {},
        } satisfies BusEntry);
      } else if (card.kind === "swarm_extend") {
        // 追加额度：按卡上的建议或用户在 answers 里改的数值延长，然后继续。
        const suggest = (card.payload.suggest ?? {}) as { rounds?: number; minutes?: number };
        const rounds = Math.max(1, Number(answers.rounds ?? suggest.rounds ?? 2));
        const minutes = Math.max(5, Number(answers.minutes ?? suggest.minutes ?? 15));
        await client.query(
          `update swarm_run set limit_rounds=limit_rounds+$3, limit_minutes=limit_minutes+$4,
             state='running', state_reason=null, end_reason=null, ended_at=null,
             active_since=coalesce(active_since, now()), updated_at=now()
           where account_id=$1 and run_id=$2`,
          [account, card.runId, rounds, minutes],
        );
        await this.emitSimple(client, account, card.runId, "bus", {
          seq: 0,
          at: new Date().toISOString(),
          type: "system",
          from: "system",
          to: "user",
          text: `（已追加 ${rounds} 轮 / ${minutes} 分钟，继续往下做。）`,
          refs: {},
        } satisfies BusEntry);
        await this.emitRun(client, account, card.runId);
      } else if (card.kind === "swarm_add_member") {
        // 记下批准这一刻的名册：之后只认「不在这份名单里、角色对得上」的新人。
        const before = await this.memberRoster(client, account, card.runId);
        await client.query(
          `update approval set effects=$3 where account_id=$1 and id=$2`,
          [
            account,
            approvalId,
            JSON.stringify([
              {
                ...card.payload,
                approvedMemberIds: [...before.keys()],
              },
            ]),
          ],
        );
        await client.query(
          `update swarm_intervention set state='received', updated_at=now()
            where account_id=$1 and approval_id=$2`,
          [account, approvalId],
        );
        await this.emitSimple(client, account, card.runId, "bus", {
          seq: 0,
          at: new Date().toISOString(),
          type: "system",
          from: "system",
          to: "user",
          text: "（加人已批准，等负责人在下一个步骤建人；建出来才算执行。）",
          refs: {},
        } satisfies BusEntry);
      } else if (card.kind === "swarm_scope") {
        // 扩大范围获批：计划已经由负责人交上来了，这里只负责让它继续。
        await client.query(
          `update swarm_run set state='running', state_reason=null, end_reason=null, ended_at=null,
             active_since=coalesce(active_since, now()), updated_at=now()
           where account_id=$1 and run_id=$2`,
          [account, row.run_id],
        );
        await this.emitRun(client, account, row.run_id);
      }
    });

    if (decision === "approve") {
      const prompt =
        card.kind === "swarm_extend"
          ? "用户批准追加额度，继续往下做：先把还没核实的结论补齐，再更新汇总。"
          : card.kind === "swarm_add_member"
            ? `用户批准加人（${
                (card.payload.role as string) ?? "researcher"
              }${card.payload.routeId ? "，路线 " + String(card.payload.routeId) : ""}）。用 research_spawn 建一名新队员，派给还没做完的部分。`
            : "扩大范围已获批准，按新版本计划继续。";
      // 和 @队员 / 改方向同一条路：经负责人的原生收件箱，在它的下一步送到。
      const outcome = await this.deliverToInbox(account, card.runId, {
        target: "lead",
        kind: "instruction",
        text: prompt,
      });
      if (!outcome.ok)
        return {
          state: "approved",
          runId: card.runId,
          note: `已批准${cardLabel(card.kind)}，但没能把指令送进去（${outcome.reason}）；负责人恢复后点继续会重新取这条指令。`,
        };
      return {
        state: "approved",
        runId: card.runId,
        note: `已批准${cardLabel(card.kind)}，指令已排进负责人的收件箱（下一步送到）。`,
      };
    }
    return { state: "rejected", runId: card.runId, note: `已驳回${cardLabel(card.kind)}。` };
  }

  /** 卡一决定，就把发起它的那条干预收到终态。 */
  private async closeInterventionForCard(
    client: pg.PoolClient,
    account: string,
    approvalId: string,
  ): Promise<void> {
    const row = (
      await client.query(
        `update swarm_intervention set state='applied', updated_at=now()
          where account_id=$1 and approval_id=$2 and state='pending_approval'
          returning id,run_id`,
        [account, approvalId],
      )
    ).rows[0];
    if (!row) return;
    const updated = (await this.interventions(client, account, String(row.run_id))).find(
      (entry) => entry.id === String(row.id),
    );
    if (updated) await this.emitSimple(client, account, String(row.run_id), "intervention", updated);
  }

  // ── 收件箱（B12）：插话排进负责人的下一步，不另起回合 ──

  /**
   * 把用户的话排进某人的收件箱。负责人有回合在跑时不另起回合（那会把正在跑的那一轮
   * 顶掉），而是在它下一次调用工具时随工具结果送进去。
   */
  async enqueueMessage(
    account: string,
    runId: string,
    input: {
      target?: "lead" | string;
      kind: "mention" | "redirect" | "instruction" | "system";
      text: string;
      interventionId?: string | null;
    },
  ): Promise<{ id: string }> {
    return this.dependencies.db.withAccount(account, async (client) => {
      const id = randomUUID();
      await client.query(
        `insert into swarm_inbox(id,account_id,run_id,target,kind,text,intervention_id)
         values($1,$2,$3,$4,$5,$6,$7)`,
        [
          id,
          account,
          runId,
          input.target ?? "lead",
          input.kind,
          input.text.slice(0, 8000),
          input.interventionId ?? null,
        ],
      );
      return { id };
    });
  }

  /**
   * 把一条消息按收件人投进 DSH 原生的收件箱（B13）。
   * - 找收件人的会话：队员用名册里的会话 id，负责人用 lead_session；
   * - 负责人这一轮在跑：`kernel.queuePrompt` 把消息排进那个会话的收件箱，
   *   运行时会在它的步骤边界插进去（负责人那边作为一条用户消息）；
   * - 空闲：没有可以排队的运行时，就起一轮把话送进去（这也是一次真实投递）。
   * 回执先写「已排进收件箱」，等真的在会话里看到这条消息再改成「已送到」。
   */
  private async deliverToInbox(
    account: string,
    runId: string,
    input: {
      target: string;
      kind: "mention" | "redirect" | "instruction" | "system";
      text: string;
      /** 真正送进对方会话的正文（默认同 text）。 */
      deliveryText?: string;
      interventionId?: string | null;
    },
  ): Promise<{ ok: boolean; reason?: string; queuedId?: string }> {
    const outgoing = input.deliveryText ?? input.text;
    const target = input.target === "lead" ? "lead" : input.target;
    const session = await this.dependencies.db.withAccount(account, async (client) => {
      const row = await this.row(client, account, runId);
      const fold = await loadFold(client, account, runId);
      if (target === "lead") {
        const lead =
          row.lead_session ??
          [...fold.members.values()].find((member) => member.role === "lead")?.sessionId ??
          null;
        return { sessionId: lead ? String(lead) : null, exists: true };
      }
      const member = fold.members.get(target);
      if (member?.sessionId) return { sessionId: String(member.sessionId), exists: true };
      // 登记过、但还没拿到会话（插件先登记、DSH 后来才建会话）：如实说还没有会话。
      const meta = (
        await client.query(
          `select data from swarm_meta
            where account_id=$1 and run_id=$2 and kind='member' and ref_id=$3`,
          [account, runId, target],
        )
      ).rows[0]?.data as { sessionId?: string } | undefined;
      return {
        sessionId: meta?.sessionId ? String(meta.sessionId) : null,
        exists: !!member || !!meta,
      };
    });
    if (!session.exists)
      return { ok: false, reason: `名册里没有「${target}」这个人` };
    const inboxId = await this.enqueueMessage(account, runId, {
      target,
      kind: input.kind,
      text: input.text,
      interventionId: input.interventionId ?? null,
    });
    // 改方向之后负责人交的新版本计划直接接着做（除非问题范围变了才出 swarm_scope 卡）。
    if (input.kind === "redirect")
      await this.dependencies.db.withAccount(account, async (client) => {
        await client.query(
          "update swarm_run set redirect_pending=true, updated_at=now() where account_id=$1 and run_id=$2",
          [account, runId],
        );
      });

    if (this.dependencies.kernel.isLive(runId) && session.sessionId) {
      // 这一轮在跑：研究插件会在下一个步骤边界把它 steer 进去（B15）。
      // 所以这里**只排队**，不再用 JSON-RPC 另排一份到下一回合——那会让同一条消息
      // 既被下一步送到、又在下一轮再送一次（B16）。
      let queued: { ok: true; id: string; mode: "steer" | "queue"; note?: string } | { ok: false; reason: string } = { ok: true, id: "", mode: "steer" };
      // 队员是团队里的子会话：直接排队会被运行时拒（session already exists）。
      // 这时交给负责人转达——它用 send_message 把话送进队员的原生收件箱。
      let relayed = false;
      if (!queued.ok && target !== "lead") {
        const lead = await this.dependencies.db.withAccount(account, async (client) => {
          const row = await this.row(client, account, runId);
          const fold = await loadFold(client, account, runId);
          return (
            row.lead_session ??
            [...fold.members.values()].find((member) => member.role === "lead")?.sessionId ??
            null
          );
        });
        if (lead) {
          queued = await this.dependencies.kernel.queuePrompt(
            account,
            runId,
            String(lead),
            `用户有话要转给 ${target}：${outgoing}。请用 send_message 原样转达给它，然后按它的回应往下做。`,
          );
          relayed = queued.ok;
        }
      }
      if (queued.ok) {
        await this.dependencies.db.withAccount(account, async (client) => {
          await client.query(
            "update swarm_inbox set state='queued', reason=$3 where account_id=$1 and id=$2",
            [
              account,
              inboxId.id,
              `queued:${queued.mode}:${queued.id}${queued.note ? `:${queued.note}` : ""}`,
            ],
          );
        });
        if (input.interventionId)
          await this.dependencies.db.withAccount(account, async (client) => {
            await client.query(
              `update swarm_intervention set state='received', result=$3, updated_at=now()
                where account_id=$1 and id=$2`,
              [
                account,
                input.interventionId,
                relayed
                  ? `已排队：交给负责人转达给 ${target}，等它取到才算送到。`
                  : queued.mode === "steer"
                    ? `已排队：研究插件会在${target === "lead" ? "负责人" : target}的下一个步骤边界交给它。`
                    : `已排队：排进${target === "lead" ? "负责人" : target}的收件箱（下一轮送到），等它取到才算送到。`,
              ],
            );
            const queuedEntry = (await this.interventions(client, account, runId)).find(
              (entry) => entry.id === input.interventionId,
            );
            if (queuedEntry) {
              await this.emitSimple(client, account, runId, "intervention", queuedEntry);
              await this.emitInterventionBus(client, account, runId, queuedEntry);
            }
          });
        return { ok: true, queuedId: queued.id };
      }
      // 排队本身失败：如实写原因，不假装送到了。
      await this.dependencies.db.withAccount(account, async (client) => {
        await client.query(
          "update swarm_inbox set state='failed', reason=$3 where account_id=$1 and id=$2",
          [account, inboxId.id, queued.reason],
        );
      });
      return { ok: false, reason: queued.reason };
    }

    // 负责人这一轮还在跑，但收件人还没有可排队的会话：如实说，不要另起一轮。
    if (this.dependencies.kernel.isLive(runId))
      return {
        ok: false,
        reason: `${target === "lead" ? "负责人" : target}还没有可投递的会话，稍后再试`,
      };

    // 空闲：起一轮把它送进去。
    try {
      await this.dependencies.kernel.submit(account, runId, { mode: "swarm", prompt: outgoing });
      await this.markDelivered(account, runId, [inboxId.id]);
      return { ok: true };
    } catch (error) {
      const reason = String((error as Error)?.message ?? error).slice(0, 200);
      await this.dependencies.db.withAccount(account, async (client) => {
        await client.query(
          "update swarm_inbox set state='failed', reason=$3 where account_id=$1 and id=$2",
          [account, inboxId.id, reason],
        );
      });
      return { ok: false, reason };
    }
  }

  /** 单条干预的回执（按 id 取）。 */
  private async intervention(
    account: string,
    runId: string,
    id: string,
  ): Promise<Intervention> {
    return this.dependencies.db.withAccount(account, async (client) => {
      const found = (await this.interventions(client, account, runId)).find(
        (entry) => entry.id === id,
      );
      if (!found) throw new ApiFailure("INTERVENTION_NOT_FOUND", 404, "这条干预不在了。");
      return found;
    });
  }

  /** 当前名册：成员 id → 角色 / 名字 / 路线（两条来源合并）。 */
  private async memberRoster(
    client: pg.PoolClient,
    account: string,
    runId: string,
  ): Promise<
    Map<string, { role: string; label?: string; routeId: string | null; cardId?: string }>
  > {
    const roster = new Map<
      string,
      { role: string; label?: string; routeId: string | null; cardId?: string }
    >();
    const meta = (
      await client.query(
        `select ref_id, data from swarm_meta
          where account_id=$1 and run_id=$2 and kind='member'`,
        [account, runId],
      )
    ).rows;
    for (const row of meta) {
      const data = row.data as {
        role?: string;
        label?: string;
        routeId?: string | null;
        cardId?: string;
      };
      roster.set(String(row.ref_id), {
        role: data.role ?? "researcher",
        ...(data.label ? { label: data.label } : {}),
        routeId: data.routeId ?? null,
        ...(data.cardId ? { cardId: String(data.cardId) } : {}),
      });
    }
    const fold = await loadFold(client, account, runId);
    for (const [id, member] of fold.members) {
      const existing = roster.get(id);
      roster.set(id, {
        role: member.role,
        label: member.label ?? existing?.label,
        routeId: existing?.routeId ?? null,
        ...(existing?.cardId ? { cardId: existing.cardId } : {}),
      });
    }
    return roster;
  }

  /**
   * 送达确认（B13/B15）：对方的会话里真的出现了这条 user/message，才把收件箱条目与干预
   * 从「handed / queued」改成「delivered」。每次取快照都核一次，重启后也能补上。
   *
   * 注意事件的形状：`user/message` 的 payload 就是消息本身（`{id, role, source, content}`），
   * 正文在 `payload.content`，不是 `payload.message.content`——上一版读错了地方，
   * 所以消息明明进了会话、回执还停在「已排队」。
   */
  private async settleDeliveries(account: string, runId: string): Promise<void> {
    await this.dependencies.db.withAccount(account, async (client) => {
      const rows = (
        await client.query(
          `select id, text, intervention_id from swarm_inbox
            where account_id=$1 and run_id=$2
              and state in ('pending','queued','handed')
            order by created_at`,
          [account, runId],
        )
      ).rows;
      if (!rows.length) return;
      // 只取这一 run 的会话里的用户消息正文（数量可控：一次运行几十到几百条）。
      // 同时取事件时间：送达时间要记「消息真的出现在会话里」的那一刻，不是事后补核的时间。
      const texts = (
        await client.query(
          `select payload, at from event
            where account_id=$1 and run_id=$2 and action='user/message'
            order by seq`,
          [account, runId],
        )
      ).rows
        .map((row) => {
          const payload = row.payload as { content?: unknown } | undefined;
          const content = payload?.content;
          if (!Array.isArray(content)) return { text: "", at: null as Date | null };
          const text = content
            .map((block) =>
              typeof (block as { text?: unknown })?.text === "string"
                ? (block as { text: string }).text
                : "",
            )
            .join("");
          return { text, at: row.at ? new Date(row.at as string) : null };
        })
        .filter((entry) => entry.text !== "");
      if (!texts.length) return;
      const delivered: { id: string; at: Date | null }[] = [];
      for (const entry of rows) {
        const text = String(entry.text).trim();
        if (!text) continue;
        const hit = texts.find((seen) => seen.text.includes(text));
        if (!hit) continue;
        delivered.push({ id: String(entry.id), at: hit.at });
        if (entry.intervention_id) {
          const at = hit.at ? new Date(hit.at) : new Date();
          const clock = at.toLocaleTimeString("zh-CN", { hour12: false, timeZone: "Asia/Shanghai" });
          await client.query(
            `update swarm_intervention set state='delivered', result=$3, updated_at=now()
              where account_id=$1 and id=$2 and state in ('received')`,
            [account, String(entry.intervention_id), `已送到（${clock}），对方在这一轮里看到了。`],
          );
        }
      }
      if (!delivered.length) return;
      // 送达时间按每条消息自己的出现时刻写，不用 now()。
      for (const message of delivered)
        await client.query(
          `update swarm_inbox set state='delivered', delivered_at=coalesce($3, now())
            where account_id=$1 and id=$2`,
          [account, message.id, message.at],
        );
    });
  }

  /** 批过的加人卡：这张卡建出来的人真的出现在名册里，才把干预写成「已执行」。 */
  private async settleAddMembers(account: string, runId: string): Promise<void> {
    await this.dependencies.db.withAccount(account, async (client) => {
      const rows = (
        await client.query(
          `select i.id, i.approval_id, i.approval_id card_id, a.effects from swarm_intervention i
             join approval a on a.account_id=i.account_id and a.id=i.approval_id
            where i.account_id=$1 and i.run_id=$2 and i.kind='add_member'
              and i.state='received'`,
          [account, runId],
        )
      ).rows;
      if (!rows.length) return;
      const roster = await this.memberRoster(client, account, runId);
      const plan = await this.planOf(client, account, runId);
      const planCount = (role: string) =>
        (plan?.roster ?? []).find((entry) => entry.role === role)?.count ?? 0;
      for (const entry of rows) {
        const effects = (Array.isArray(entry.effects) ? entry.effects[0] : entry.effects) as {
          role?: string;
          routeId?: string | null;
          approvedMemberIds?: string[];
        };
        const before = new Set(effects?.approvedMemberIds ?? []);
        const wantRole = effects.role ?? "researcher";
        // 按卡认人：优先找「research_spawn 带了这张卡号」的成员；
        // 没带卡号的，至少要这个角色的人数超过原计划编制——计划里本来就会建的人不算。
        const cardId = entry.card_id ? String(entry.card_id) : String(entry.id);
        const byCard = [...roster.entries()].find(
          ([id, member]) => !before.has(id) && member.cardId === cardId,
        );
        const sameRole = [...roster.entries()].filter(([, member]) => member.role === wantRole);
        const overPlan = sameRole.length > planCount(wantRole);
        const created = byCard ?? (overPlan ? sameRole[sameRole.length - 1] : undefined);
        if (!created) continue;
        const [memberId, member] = created;
        const roleWord =
          wantRole === "researcher" ? "研究员" : wantRole === "critic" ? "反驳员" : wantRole === "verifier" ? "核实员" : wantRole;
        await client.query(
          `update swarm_intervention set state='applied', result=$3, updated_at=now()
            where account_id=$1 and id=$2`,
          [
            account,
            entry.id,
            byCard
              ? `已按这张卡（${cardId.slice(0, 8)}）建出${roleWord} ${memberId}（${member.label ?? memberId}）。`
              : `已建出${roleWord} ${memberId}（${member.label ?? memberId}）：这个角色的人数已经超过原计划编制（${sameRole.length} > ${planCount(wantRole)}）。`,
          ],
        );
        // 一张加人卡只对应一次建人：卡就关掉（consumed），再要加人得另出卡等用户批准。
        await client.query(
          `update approval set state='approved', decided_at=coalesce(decided_at, now()), consumed_at=now()
            where account_id=$1 and id=$2 and consumed_at is null`,
          [account, cardId],
        );
        const updated = (await this.interventions(client, account, runId)).find(
          (item) => item.id === String(entry.id),
        );
        if (updated) {
          await this.emitSimple(client, account, runId, "intervention", updated);
          await this.emitInterventionBus(client, account, runId, updated);
        }
      }
    });
  }

  /** 读某人待送的收件箱条目（插件调用时按名字送进去）。 */
  /**
   * 取走排给某人的待送消息（B15）。
   *
   * 这里**领走**：同一条消息只交给这一步一次——取到就把状态改成 `handed`，
   * 之后再有工具边界来取也拿不到它。真正送达仍以会话里出现这条 user/message 为准
   * （`delivered`）。不传 `claim` 时只读，给测试与只读查看用。
   */
  async pendingFor(
    account: string,
    runId: string,
    target: string,
    claim = false,
  ): Promise<{ id: string; text: string; kind: string; interventionId: string | null }[]> {
    return this.dependencies.db.withAccount(account, async (client) => {
      const rows = (
        await client.query(
          claim
            ? `update swarm_inbox set state='handed', handed_at=now()
                 where account_id=$1 and run_id=$2 and target=$3 and state in ('pending','queued')
                   and id in (
                     select id from swarm_inbox
                      where account_id=$1 and run_id=$2 and target=$3
                        and state in ('pending','queued')
                      order by created_at limit 8
                   )
               returning id,text,kind,intervention_id`
            : `select id,text,kind,intervention_id from swarm_inbox
                where account_id=$1 and run_id=$2 and target=$3 and state in ('pending','queued')
                order by created_at limit 8`,
          [account, runId, target],
        )
      ).rows;
      return rows.map((row) => ({
        id: String(row.id),
        text: String(row.text),
        kind: String(row.kind),
        interventionId: row.intervention_id ? String(row.intervention_id) : null,
      }));
    });
  }

  /** 送进去了：条目记 delivered，发起的干预回执改成「已投递」。 */
  async markDelivered(
    account: string,
    runId: string,
    ids: string[],
  ): Promise<void> {
    if (!ids.length) return;
    await this.dependencies.db.withAccount(account, async (client) => {
      const rows = (
        await client.query(
          `update swarm_inbox set state='delivered', delivered_at=now()
            where account_id=$1 and run_id=$2 and id = any($3::uuid[])
            returning intervention_id`,
          [account, runId, ids],
        )
      ).rows;
      const interventionIds = rows
        .map((row) => (row.intervention_id ? String(row.intervention_id) : null))
        .filter((value): value is string => !!value);
      for (const interventionId of interventionIds) {
        await client.query(
          `update swarm_intervention set state='delivered', result=$3, updated_at=now()
            where account_id=$1 and id=$2 and state in ('received','pending_approval')`,
          [account, interventionId, "已送到，负责人在这一轮里会看到。"],
        );
        const updated = (await this.interventions(client, account, runId)).find(
          (entry) => entry.id === interventionId,
        );
        if (updated) {
          await this.emitSimple(client, account, runId, "intervention", updated);
          await this.emitInterventionBus(client, account, runId, updated);
        }
      }
      await this.emitRun(client, account, runId);
    });
  }

  /** 送不进去：如实写成 failed 并写明原因（不再一律写「已投递」）。 */
  async failMessage(account: string, runId: string, interventionId: string, reason: string): Promise<void> {
    await this.dependencies.db.withAccount(account, async (client) => {
      await client.query(
        `update swarm_intervention set state='failed', result=$3, updated_at=now()
          where account_id=$1 and id=$2`,
        [account, interventionId, reason.slice(0, 500)],
      );
      const updated = (await this.interventions(client, account, runId)).find(
        (entry) => entry.id === interventionId,
      );
      if (updated) await this.emitSimple(client, account, runId, "intervention", updated);
      await this.emitRun(client, account, runId);
    });
  }

  /**
   * 负责人的那一轮挂了（B11）：群研不能还显示「运行中」。
   * 队员可能还在各自会话里跑，但没人汇总了，所以转成「已暂停」并写清原因。
   * v2 驱动接管后：瞬错不标永久 paused，按退避重排动作；402/致命错直接结算停止。
   */
  async onLeadTurnFailed(
    account: string,
    runId: string,
    state: string,
    detail?: string,
  ): Promise<void> {
    const quota = /QUOTA|Insufficient Balance|insufficient_quota|402/i.test(detail ?? "");
    await this.dependencies.db.withAccount(account, async (client) => {
      const row = await this.row(client, account, runId).catch(() => null);
      if (!row) return;
      if (Number(row.driver_version ?? 0) >= 2) {
        if (TERMINAL.has(row.state) || row.state === "paused") return;
        const fatal = classifyError(detail ?? "") === "fatal" || quota;
        if (fatal) {
          await this.settleTiming(client, account, row);
          await cancelPendingActions(client, account, runId);
          const maxCny = Number(row.contract?.budget.maxCny ?? 0);
          const spent = quota && maxCny > 0 ? await this.spentCny(client, account, row.run_id) : 0;
          const contractBudgetHit =
            quota && maxCny > 0 && (spent >= maxCny * 0.8 || /BUDGET_EXCEEDED/i.test(detail ?? ""));
          const reason = contractBudgetHit
            ? `本次群研已达到预算上限（约 ¥${spent.toFixed(2)} / ¥${maxCny}），已停止新增调用并保留已有结论和证据。`
            : quota
              ? "模型账户额度不足（QUOTA）；已交的结论和证据都还在，这一轮直接停止。"
              : "运行遇到不可重试的致命错误；已得材料保留。";
          if (row.contract && Number((row.contract as any).version) === 2) {
            await this.cancelNonPublishActions(client, account, runId);
            await client.query(
              "update swarm_run set state_reason=$3, updated_at=now() where account_id=$1 and run_id=$2",
              [account, runId, reason],
            );
            await settleAndFreeze(client, { account, runId }, "error");
          } else {
            await this.finalizeRunState(client, account, row, {
              state: contractBudgetHit ? "partial" : "failed",
              endReason: contractBudgetHit ? "limit" : "error",
              reason,
            });
            await this.emitReport(client, account, runId, row.plan_version, reason);
            await this.emitRun(client, account, runId);
          }
          await this.emitSimple(client, account, runId, "bus", {
            seq: 0,
            at: new Date().toISOString(),
            type: "system",
            from: "system",
            to: "user",
            text: `（${reason}）`,
            refs: {},
          } satisfies BusEntry);
          return;
        }
        // 正在收尾：不推进动作，由收尾回合结束或超时动作本地结算。
        if (row.state === "finishing") return;
        if (row.state !== "running" && row.state !== "near_limit") return;
        const retry = await this.scheduleTransientRetry(client, account, row, detail);
        if (retry.status === "pending") return;
        if (retry.status === "exhausted") {
          await this.settleTiming(client, account, row);
          await cancelPendingActions(client, account, runId);
          const reason = "模型服务连续重试仍失败；已得材料保留。";
          if (row.contract && Number((row.contract as any).version) === 2) {
            await this.cancelNonPublishActions(client, account, runId);
            await client.query(
              "update swarm_run set state_reason=$3, updated_at=now() where account_id=$1 and run_id=$2",
              [account, runId, reason],
            );
            await settleAndFreeze(client, { account, runId }, "error");
          } else {
            await this.finalizeRunState(client, account, row, {
              state: "failed",
              endReason: "error",
              reason,
            });
            await this.emitReport(client, account, runId, row.plan_version, reason);
            await this.emitRun(client, account, runId);
          }
          await this.emitSimple(client, account, runId, "bus", {
            seq: 0,
            at: new Date().toISOString(),
            type: "system",
            from: "system",
            to: "user",
            text: `（${reason}）`,
            refs: {},
          } satisfies BusEntry);
          return;
        }
        // 瞬错：不标 paused，保持 running/near_limit，等退避后的重试动作。
        await client.query(
          `update swarm_run set state_reason=$3, updated_at=now()
            where account_id=$1 and run_id=$2`,
          [account, runId, retry.reason],
        );
        await this.emitSimple(client, account, runId, "bus", {
          seq: 0,
          at: new Date().toISOString(),
          type: "system",
          from: "system",
          to: "user",
          text: `（${retry.reason}）`,
          refs: {},
        } satisfies BusEntry);
        await this.emitReport(client, account, runId, row.plan_version, retry.reason);
        await this.emitRun(client, account, runId);
        return;
      }
      // 旧 run：原有行为完全保留（暂停并写清原因）。
      const network = /MODEL_UPSTREAM_UNAVAILABLE|fetch failed|ECONNRESET|ETIMEDOUT|5\d\d/i.test(
        detail ?? "",
      );
      const code = (detail ?? "").match(/KERNEL_[A-Z_]+|MODEL_UPSTREAM_UNAVAILABLE/)?.[0] ?? "";
      const reason = quota
        ? "负责人那一轮因为账户额度不足停下了：已交的结论和证据都在，充值后点继续。"
        : network
          ? "负责人那一轮撞上网络抖动停下了：已交的结论和证据都在，恢复后点继续就能接着跑。"
          : code === "KERNEL_MAX_TOKENS"
            ? "负责人那一轮的回答太长被截断了：已交的结论和证据都在，点继续就能接着做。"
            : "负责人的运行时意外退出了：已交的结论和证据都在，点继续就能接着做。";
      if (TERMINAL.has(row.state) || row.state === "paused") return;
      await this.settleTiming(client, account, row);
      await client.query(
        `update swarm_run set state='paused', state_reason=$3, active_since=null, updated_at=now()
         where account_id=$1 and run_id=$2 and state not in ('paused','partial','done','unresolved','cancelled','failed')`,
        [account, runId, reason],
      );
      await this.emitSimple(client, account, runId, "bus", {
        seq: 0,
        at: new Date().toISOString(),
        type: "system",
        from: "system",
        to: "user",
        text: `（${reason}）`,
        refs: {},
      } satisfies BusEntry);
      await this.emitReport(client, account, runId, row.plan_version, reason);
      await this.emitRun(client, account, runId);
    });
  }

  /** 已核实结论的原文（追加卡上「新发现」用）。 */
  private async verifiedFindings(
    client: pg.PoolClient,
    account: string,
    runId: string,
    limit = 5,
  ): Promise<string[]> {
    const rows = (
      await client.query(
        `select c.text from swarm_claim c
          where c.account_id=$1 and c.run_id=$2 and c.verified_version=c.version and c.status='verified'
            and c.version = (select max(c2.version) from swarm_claim c2
                              where c2.account_id=c.account_id and c2.run_id=c.run_id and c2.id=c.id)
          order by c.created_at limit $3`,
        [account, runId, limit],
      )
    ).rows;
    return rows.map((row) => String(row.text).slice(0, 120));
  }

  /** 还没解决的缺口：未核实的结论 + 路线自己记的缺口（合并说明不算缺口）。 */
  private async openGaps(
    client: pg.PoolClient,
    account: string,
    runId: string,
    limit = 6,
  ): Promise<string[]> {
    const claims = await latestClaims(client, account, runId, { limit: 200 });
    const pending = claims
      .filter((claim) =>
        ["candidate", "awaiting_refute", "awaiting_verify", "disputed", "insufficient"].includes(
          claim.status,
        ),
      )
      .map((claim) => `${claim.status}：${claim.text.slice(0, 80)}`);
    const routes = await loadApproaches(client, account, runId);
    const routeGaps = routes
      .filter((route) => route.state !== "merged")
      .map((route) => route.gap ?? route.blockedReason)
      .filter((text): text is string => typeof text === "string" && text.trim() !== "")
      .map((text) => text.slice(0, 80));
    return [...new Set([...pending, ...routeGaps])].slice(0, limit);
  }

  // ── 小工具 ────────────────────────────────────────

  private async emitSimple(
    client: pg.PoolClient,
    account: string,
    runId: string,
    type: string,
    data: unknown,
  ): Promise<number | null> {
    const row = await this.row(client, account, runId);
    const result = await client.query(
      `insert into swarm_event(account_id,run_id,dossier_id,type,data,source)
       values($1,$2,$3,$4,$5,'control') returning seq`,
      [account, runId, row.dossier_id, type, JSON.stringify(data)],
    );
    const seq = Number(result.rows[0].seq);
    // 通信条目 / 队员记录的 seq 就是全局事件序号：写进去之后再补一次。
    if ((type === "bus" || type === "member_log") && data && typeof data === "object") {
      const withSeq = {
        ...(type === "member_log" ? { at: new Date().toISOString() } : {}),
        ...(data as Record<string, unknown>),
        seq,
      };
      await client.query(
        "update swarm_event set data=$3 where account_id=$1 and run_id=$2 and seq=$4",
        [account, runId, JSON.stringify(withSeq), seq],
      );
    }
    return seq;
  }

  /** 干预落一条通信：通信面和对话框看到的是同一条回执。 */
  private async emitInterventionBus(
    client: pg.PoolClient,
    account: string,
    runId: string,
    intervention: Intervention,
  ) {
    const labels: Partial<Record<Intervention["kind"], string>> = {
      pause: "暂停了这次群研",
      resume: "继续这次群研",
      finish: "结束了这次群研",
      stop_route: `停止路线${intervention.target?.routeId ? " " + intervention.target.routeId : ""}`,
      mention: `@${intervention.target?.memberId ?? "队员"}`,
      redirect: "改了研究方向",
      add_member: "要求加人",
      extend: "追加额度",
    };
    const text = labels[intervention.kind] ?? intervention.kind;
    await this.emitSimple(client, account, runId, "bus", {
      seq: 0,
      at: new Date().toISOString(),
      type: "system",
      from: "user",
      to: intervention.target?.memberId ?? "lead",
      text: `${text}（${intervention.state}）${intervention.result ? "：" + intervention.result : ""}`,
      refs: { interventionId: intervention.id },
    } satisfies BusEntry);
  }

  private async emitRun(client: pg.PoolClient, account: string, runId: string) {
    await this.emitSimple(client, account, runId, "run", await this.runOf(client, account, runId));
    const usage = (
      await client.query("select 1 from usage_record where run_id=$1 limit 1", [runId])
    ).rowCount;
    if (usage) {
      const run = await this.runOf(client, account, runId);
      await this.emitSimple(client, account, runId, "usage", run.used);
    }
  }

  /**
   * 插件登记研究语义（B3）：任务挂哪条路线、父任务是谁、成员是什么角色和显示名。
   * 登记完立刻把当前那条成员/任务重发一遍，页面不用等下一次任务变化。
   */
  /**
   * 覆盖提醒（D2）：新加进来的「提到但没查」名字累计涨了 ≥5 个，就给负责人发一条 bus。
   * 只在写事务里调用（快照是只读的）。同一批名字不重复提醒：水位记在 swarm_run.coverage_mentioned。
   */
  private async nudgeCoverage(client: pg.PoolClient, account: string, runId: string): Promise<void> {
    const row = await this.row(client, account, runId);
    const plan = await this.planOf(client, account, runId);
    const claims = await latestClaims(client, account, runId, { limit: 300 });
    const evidence = await loadEvidence(client, account, runId);
    const evidenceById = new Map(evidence.map((entry) => [entry.id, entry]));
    const coverage = buildCoverage({
      routes: (plan?.routes ?? []).map((route) => ({ id: route.id, title: route.title })),
      claims: claims.map((claim) => ({
        id: claim.id,
        text: claim.text,
        routeId: claim.routeId,
        evidenceIds: claim.evidenceIds,
      })),
      evidence: claims
        .flatMap((claim) =>
          claim.evidenceIds.map((id) => {
            const found = evidenceById.get(id);
            return found
              ? {
                  id: found.id,
                  claimIds: [claim.id],
                  source: { title: found.source.title, ref: found.source.ref },
                  locator: found.locator,
                }
              : null;
          }),
        )
        .filter(Boolean) as never,
    });
    const previous = Number(row.coverage_mentioned ?? 0);
    if (coverage.mentionedTotal < previous + 5) return;
    const names = coverage.axes
      .flatMap((axis) => axis.mentioned.map((name) => `${name}（${axis.title || axis.routeId}）`))
      .slice(0, 10);
    await this.emitSimple(client, account, runId, "bus", {
      seq: 0,
      at: new Date().toISOString(),
      type: "system",
      from: "system",
      to: "lead",
      text: `覆盖：有 ${coverage.mentionedTotal} 个名字在结论里被提到、但还没有证据指向 —— ${names.join("、")}。查不查你定。`,
      refs: {},
    } satisfies BusEntry);
    await client.query(
      "update swarm_run set coverage_mentioned=$3, updated_at=now() where account_id=$1 and run_id=$2",
      [account, runId, coverage.mentionedTotal],
    );
  }

  async registerMeta(
    account: string,
    runId: string,
    input: {
      kind: "task" | "member";
      refId: string;
      data: Record<string, unknown>;
      targetId?: unknown;
      dimensionIds?: unknown;
      scope?: unknown;
      validWindow?: unknown;
    },
  ): Promise<{ ok: true }> {
    if (input.kind !== "task" && input.kind !== "member")
      throw new ApiFailure("INVALID_INPUT", 400, "只能登记任务或成员。");
    const metaData: Record<string, unknown> = { ...input.data };
    for (const field of ["targetId", "dimensionIds", "scope", "validWindow"] as const)
      if (input[field] !== undefined) metaData[field] = input[field];
    return this.dependencies.db.withAccount(account, async (client) => {
      const metaRow = await this.row(client, account, runId);
      const v2Contract =
        Number(metaRow.driver_version ?? 0) >= 2 &&
        metaRow.contract &&
        Number((metaRow.contract as any).version) === 2
          ? (metaRow.contract as SwarmContract)
          : null;
      // D3：到限（或已经在收尾/结束）之后不再新增任务。PRD §3 要求到限就停止开新活。
      if (input.kind === "task") {
        if (v2Contract) {
          const closedRounds = Number(
            (
              await client.query(
                `select count(*)::int as n from swarm_round_gap
                  where account_id=$1 and run_id=$2 and plan_version=$3`,
                [account, runId, metaRow.plan_version],
              )
            ).rows[0]?.n ?? 0,
          );
          const kind = String(metaData.kind ?? "research");
          const reviewKind = kind === "review" || kind === "verify";
          const finishingOrEnded = ["finishing", "awaiting_review", "done", "partial", "unresolved", "cancelled", "failed"].includes(
            String(metaRow.state),
          );
          const exhausted = closedRounds >= Number(metaRow.limit_rounds ?? Number.POSITIVE_INFINITY);
          const nearLimitBlocked = String(metaRow.state) === "near_limit" && !reviewKind;
          if (finishingOrEnded || exhausted || nearLimitBlocked)
            throw new ApiFailure(
              "LIMIT_REACHED",
              409,
              `到限了（${String(metaRow.state)}${exhausted ? "，轮数已用满" : ""}）：不再新增任务。`,
            );
          // 宿主清理越界的任务 target/dimension 元数据，不再拒绝任务登记。
          const targetIdRaw = metaData.targetId;
          const validTargets = new Set((v2Contract.targets ?? []).map((target) => target.targetId));
          const validDims = new Set(v2Contract.coverageDimensions.map((entry) => entry.id));
          if (typeof targetIdRaw === "string" && targetIdRaw) {
            const trimmed = targetIdRaw.trim();
            if (trimmed === "__global__" || (v2Contract.mode !== "discovery" && !validTargets.has(trimmed))) {
              delete metaData.targetId;
            } else {
              metaData.targetId = trimmed;
            }
          }
          if (Array.isArray(metaData.dimensionIds)) {
            const resolvedTargetId =
              typeof metaData.targetId === "string" && metaData.targetId ? metaData.targetId : null;
            const targetSpec =
              resolvedTargetId && v2Contract.mode !== "discovery"
                ? (v2Contract.targets ?? []).find((entry) => entry.targetId === resolvedTargetId)
                : undefined;
            const allowed =
              targetSpec?.requiredDimensions?.length
                ? new Set(targetSpec.requiredDimensions.filter((dim) => validDims.has(dim)))
                : validDims;
            const cleanedDims = [
              ...new Set(
                metaData.dimensionIds
                  .filter((dim): dim is string => typeof dim === "string")
                  .map((dim) => dim.trim())
                  .filter((dim) => allowed.has(dim)),
              ),
            ];
            if (cleanedDims.length) metaData.dimensionIds = cleanedDims;
            else delete metaData.dimensionIds;
          }
        } else {
          const blocked = ["near_limit", "awaiting_review", "done", "partial", "unresolved", "cancelled", "failed"];
          const exhausted = Number(metaRow.round) >= Number(metaRow.limit_rounds ?? Number.POSITIVE_INFINITY);
          if (blocked.includes(String(metaRow.state)) || exhausted)
            throw new ApiFailure(
              "LIMIT_REACHED",
              409,
              `到限了（${String(metaRow.state)}${exhausted ? "，轮数已用满" : ""}）：不再新增任务。要接着做，先让用户批准追加额度，或直接收尾出报告。`,
            );
        }
      }
      await client.query(
        `insert into swarm_meta(account_id,run_id,kind,ref_id,data) values($1,$2,$3,$4,$5)
         on conflict (account_id,run_id,kind,ref_id) do update set data=swarm_meta.data || excluded.data`,
        [account, runId, input.kind, input.refId, JSON.stringify(metaData)],
      );
      const fold = await loadFold(client, account, runId);
      if (input.kind === "member") {
        const member = fold.members.get(input.refId);
        const role = typeof input.data.role === "string" ? (input.data.role as SwarmMember["role"]) : member?.role;
        const routeId = typeof input.data.routeId === "string" ? input.data.routeId : null;
        const label =
          typeof input.data.label === "string" && input.data.label.trim() !== ""
            ? input.data.label
            : member?.label ?? (role ? labelOf(input.refId, role) : labelOf(input.refId));
        if (member && role) {
          await this.emitSimple(client, account, runId, "member", {
            ...member,
            role,
            label,
            tags: routeId ? [routeId] : member.tags,
          } satisfies SwarmMember);
        }
      } else {
        const task = fold.tasks.get(input.refId);
        const kinds = new Set([
          "root",
          "route",
          "research",
          "review",
          "verify",
          "synthesis",
          "other",
        ]);
        const kind =
          typeof input.data.kind === "string" && kinds.has(input.data.kind)
            ? (input.data.kind as SwarmTask["kind"])
            : task?.kind;
        if (task) {
          await this.emitSimple(client, account, runId, "task", {
            ...task,
            kind: kind ?? task.kind,
            routeId:
              typeof input.data.routeId === "string" ? input.data.routeId : task.routeId,
            parentId:
              typeof input.data.parentId === "string" ? input.data.parentId : task.parentId,
            updatedAt: new Date().toISOString(),
          } satisfies SwarmTask);
        }
      }
      if (v2Contract) await this.refreshProgress(client, account, runId, await this.row(client, account, runId));
      return { ok: true } as const;
    });
  }

  // ── 黑板：提交 / 查询 / 路线登记 ────────────────────

  /** 成员的研究身份：名字 → 角色与路线（插件建人时登记过）。 */
  private async memberOf(
    client: pg.PoolClient,
    account: string,
    runId: string,
    name: string,
  ): Promise<{ id: string; role: MemberRole; routeId: string | null }> {
    if (name === "lead") return { id: "lead", role: "lead", routeId: null };
    const meta = (
      await client.query(
        "select data from swarm_meta where account_id=$1 and run_id=$2 and kind='member' and ref_id=$3",
        [account, runId, name],
      )
    ).rows[0]?.data as { role?: string; routeId?: string | null } | undefined;
    const fold = await loadFold(client, account, runId);
    const member = fold.members.get(name);
    if (!meta && !member)
      throw new ApiFailure("MEMBER_NOT_FOUND", 404, `名单里没有「${name}」这名队员。`);
    const role = (meta?.role as MemberRole | undefined) ?? member?.role ?? "researcher";
    return {
      id: name,
      role,
      routeId: meta?.routeId ?? member?.tags?.[0] ?? null,
    };
  }

  /** 提交预检失败：把 preflight 的字段路径/reasonCode/observed/candidates 原样带出。 */
  private preflightEvidenceFailure(result: PreflightResult, fallbackPath: string): ApiFailure {
    const first = result.fieldErrors?.[0];
    const reasonCode = result.reasonCode ?? "preflight_failed";
    const path = first?.path ?? result.fieldPath ?? fallbackPath;
    const observed = first?.observed ?? result.observed ?? {};
    const candidates = first?.candidates ?? result.candidates ?? [];
    const hint =
      reasonCode === "hub_only"
        ? "介绍页/索引页不能冒充直链资产：请改交该页已抽取的深链候选 ID 或 URL。"
        : reasonCode === "unseen_url"
          ? "证据 URL / 文档未在本 run 精确可见（unseen_url）。"
          : reasonCode === "missing_geo_receipt"
            ? "geo_point 必须引用本 run sense_geo_places 的真实 receiptId，不接受手填坐标。"
            : reasonCode === "coordinate_mismatch" || reasonCode === "ambiguous_place"
              ? "geo_point 坐标/候选与 sense_geo_places 回执不一致。"
              : "证据机械预检未通过。";
    return new ApiFailure(reasonCode, 422, `${hint}（${path}）`, {
      path,
      reasonCode,
      observed,
      candidates,
      fieldErrors: result.fieldErrors ?? [],
    });
  }

  /**
   * v2 提交前的机械质检（PRD §4 A）：复用 preflight.ts 校验器检查 URL 精确可见性、
   * 介绍页 hub_only、docId/probeId 同账户同 run 与 geo_point 的真实 provider 回执。
   */
  /**
   * 事务外补抓：先短快照检查未缓存的公网 URL，再通过共享 SensingBus.webFetch 受控抓取并落 CAS，
   * 避免在数据库写事务内等待网络。任何单条抓取失败只记 warning，不阻断整次提交。
   */
  private async backfillUncachedEvidenceUrls(
    account: string,
    runId: string,
    rawItems: Record<string, unknown>[],
  ): Promise<{
    fetchedByUrl: Map<string, { docId: string; title: string; finalUrl: string; observedAt: string }>;
    failedByUrl: Map<string, string>;
  }> {
    const fetchedByUrl = new Map<
      string,
      { docId: string; title: string; finalUrl: string; observedAt: string }
    >();
    const failedByUrl = new Map<string, string>();
    const bus = this.dependencies.sensingBus;
    if (!bus || !rawItems.length) return { fetchedByUrl, failedByUrl };

    const urlsToCheck: string[] = [];
    const seen = new Set<string>();
    const textOf = (value: unknown): string =>
      typeof value === "string" && value.trim() ? value.trim() : "";

    for (const raw of rawItems) {
      const source = obj(raw.source);
      const explicitUrl = textOf(raw.url) || textOf(source.url);
      const ref = textOf(source.ref);
      const rawUrl = explicitUrl || (/^https?:\/\//i.test(ref) ? ref : "");
      if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) continue;
      let normUrl = "";
      try {
        normUrl = normalizeUrl(rawUrl);
      } catch {
        continue;
      }
      if (!seen.has(normUrl)) {
        seen.add(normUrl);
        urlsToCheck.push(normUrl);
      }
      if (urlsToCheck.length >= 10) break;
    }
    if (!urlsToCheck.length) return { fetchedByUrl, failedByUrl };

    // 短只读快照查运行状态与已缓存文档，绝不长期占用连接。
    const missingUrls = await this.dependencies.db.withAccountSnapshot(account, async (client) => {
      const runRow = (
        await client.query(
          "select state, driver_version from swarm_run where account_id=$1 and run_id=$2",
          [account, runId],
        )
      ).rows[0] as { state?: unknown; driver_version?: unknown } | undefined;
      if (
        !runRow ||
        TERMINAL.has(String(runRow.state) as SwarmRunState) ||
        Number(runRow.driver_version ?? 0) < 2
      )
        return [] as string[];
      const existingRows = (
        await client.query(
          `select url_key, final_url from swarm_document
            where account_id=$1 and run_id=$2
              and (url_key = any($3::text[]) or final_url = any($3::text[]))`,
          [account, runId, urlsToCheck],
        )
      ).rows as Array<{ url_key?: unknown; final_url?: unknown }>;
      const cachedSet = new Set<string>();
      for (const row of existingRows) {
        if (row.url_key) cachedSet.add(String(row.url_key));
        if (row.final_url) cachedSet.add(String(row.final_url));
      }
      return urlsToCheck.filter((url) => !cachedSet.has(url));
    });

    for (const url of missingUrls) {
      try {
        const doc = await bus.webFetch({ url, submitBackfill: true });
        fetchedByUrl.set(url, {
          docId: doc.docId ?? doc.id,
          title: doc.title || doc.finalUrl || url,
          finalUrl: doc.finalUrl || url,
          observedAt: doc.fetchedAt || new Date().toISOString(),
        });
      } catch (error) {
        const code = error instanceof ApiFailure ? error.code : "BACKFILL_FAILED";
        failedByUrl.set(url, `${code}: ${String((error as Error)?.message ?? error).slice(0, 140)}`);
      }
    }
    return { fetchedByUrl, failedByUrl };
  }

  /**
   * 逐条核验并补全单条证据（v2 减法原则）：
   * - 宿主从 CAS/swarm_document/swarm_probe 自动补齐 title / ref / how / docId / locator / observedAt；
   * - 单条探针失败或定位偏差降级为普通网页证据或记 warning，绝不回滚整次提交；
   * - 死守底线①②：未成功落 CAS 的 URL 绝不标 full_text，未经 provider 核验的 geo_point 拒收该条。
   */
  private async prepareSubmitEvidenceItem(
    client: pg.PoolClient,
    context: {
      account: string;
      runId: string;
      submissionId: string;
      memberId: string;
      targetKey?: string;
      dimensionIds?: string[];
      contract?: SwarmContract | null;
      backfill?: {
        fetchedByUrl: Map<string, { docId: string; title: string; finalUrl: string; observedAt: string }>;
        failedByUrl: Map<string, string>;
      };
    },
    rawEvidence: Record<string, unknown>,
    index: number,
  ): Promise<{ accept: boolean; warnings: string[] }> {
    const warnings: string[] = [];
    const basePath = `evidence[${index}]`;
    const textOf = (value: unknown): string =>
      typeof value === "string" && value.trim() ? value.trim() : "";

    const source: Record<string, unknown> = { ...obj(rawEvidence.source) };
    let docId = textOf(rawEvidence.docId) || textOf(rawEvidence.doc_id);
    let probeId = textOf(rawEvidence.probeId) || textOf(rawEvidence.probe_id);
    const explicitUrl = textOf(rawEvidence.url) || textOf(source.url);
    const ref = textOf(source.ref);
    let url = explicitUrl || (/^https?:\/\//i.test(ref) ? ref : "");

    const geoNested = obj(rawEvidence.geoPoint ?? rawEvidence.geo_point ?? rawEvidence.geo);
    const geoDirect = Boolean(
      textOf(rawEvidence.placeReceiptId) ||
        textOf(rawEvidence.place_receipt_id) ||
        textOf(rawEvidence.geoReceiptId) ||
        textOf(rawEvidence.geo_receipt_id) ||
        textOf(source.kind) === "geo_point" ||
        rawEvidence.coordinates !== undefined ||
        rawEvidence.claimedAt !== undefined ||
        rawEvidence.claimed_at !== undefined ||
        rawEvidence.wgs84 !== undefined ||
        rawEvidence.rawAt !== undefined ||
        rawEvidence.poiId !== undefined ||
        rawEvidence.poi_id !== undefined,
    );
    const geo = Object.keys(geoNested).length ? geoNested : geoDirect ? rawEvidence : null;

    const preflightDeps = {
      database: {
        withAccount: async <T>(
          _accountId: string,
          work: (inner: pg.PoolClient) => Promise<T>,
        ): Promise<T> => work(client),
      },
    } as unknown as Parameters<typeof runPreflight>[1];

    // 1) 探针核验（不抛 422 回滚；坏探针解绑后尽量回落为真实网页证据）。
    let probeMeasurements: Record<string, any> | null = null;
    if (probeId) {
      const probe = (
        await client.query(
          "select * from swarm_probe where account_id=$1 and run_id=$2 and id::text=$3 limit 1",
          [context.account, context.runId, probeId],
        )
      ).rows[0] as Record<string, any> | undefined;
      if (!probe) {
        warnings.push(`${basePath}:probe_not_in_run`);
        delete rawEvidence.probeId;
        delete rawEvidence.probe_id;
        probeId = "";
      } else {
        let measurements: Record<string, any> = {};
        try {
          measurements =
            typeof probe.measurements === "string"
              ? JSON.parse(probe.measurements)
              : obj(probe.measurements);
        } catch {
          measurements = {};
        }
        const probeUrl = textOf(measurements.finalUrl) || textOf(measurements.url);
        const probeDocId = textOf(measurements.docId);
        if (!url && probeUrl) url = probeUrl;
        if (!docId && probeDocId) docId = probeDocId;

        const kind = String(measurements.kind ?? "");
        const files = obj(measurements.files);
        const primary = obj(files.primary);
        const hasPrimaryFiles =
          !["direct_pdf", "high_res_image", "geo_point", "captioned_video", "git_repo", "readable_webpage"].includes(
            kind,
          ) ||
          (typeof primary.storageKey === "string" &&
            Boolean(primary.storageKey) &&
            typeof primary.hash === "string" &&
            /^[0-9a-f]{64}$/i.test(primary.hash) &&
            typeof primary.bytes === "number");

        if (probe.passed !== true || !hasPrimaryFiles) {
          warnings.push(`${basePath}:${probe.passed !== true ? "probe_not_passed_detached" : "probe_files_incomplete_detached"}`);
          delete rawEvidence.probeId;
          delete rawEvidence.probe_id;
          probeId = "";
        } else {
          probeMeasurements = measurements;
          rawEvidence.probeId = probeId;
          if (!textOf(source.title) && textOf(measurements.title)) source.title = textOf(measurements.title);
          if (!textOf(source.ref) && probeUrl) source.ref = probeUrl;
          if (!textOf(source.kind)) {
            source.kind =
              kind === "git_repo"
                ? "code"
                : kind === "geo_point"
                  ? "geo_point"
                  : kind === "direct_pdf"
                    ? "paper"
                    : "web";
          }
          if (!textOf(rawEvidence.how)) rawEvidence.how = `probe:${kind || "asset"}`;
          // 定位补全与柔化校验：缺 locator 自动补齐；摘句在原文中找不到则剥离伪摘句并记 warning，保留原件。
          const locator = { ...obj(rawEvidence.locator) };
          const hasLocator = ["page", "section", "lines", "quote"].some(
            (key) => locator[key] !== undefined && locator[key] !== null && String(locator[key]).trim() !== "",
          );
          if (!hasLocator) {
            if (kind === "direct_pdf") locator.page = 1;
            else if (kind === "geo_point") locator.section = textOf(measurements.name) || "POI";
            else locator.section = textOf(measurements.title) || "正文";
            rawEvidence.locator = locator;
          }
          const norm = (value: unknown) =>
            String(value ?? "")
              .normalize("NFKC")
              .toLowerCase()
              .replace(/\s+/g, " ")
              .trim();
          const readAssetText = async (storageKey: unknown): Promise<string | null> => {
            if (typeof storageKey !== "string" || !storageKey) return null;
            try {
              const bytes = await readDocumentAsset(context.account, context.runId, storageKey);
              return bytes ? bytes.toString("utf8") : null;
            } catch {
              return null;
            }
          };
          const sidecars = obj(files.sidecars);
          if (kind === "direct_pdf" && typeof locator.quote === "string" && locator.quote.trim()) {
            const pagesText = await readAssetText(obj(sidecars["pages.jsonl"]).storageKey);
            if (pagesText && !norm(pagesText).includes(norm(locator.quote))) {
              warnings.push(`${basePath}:quote_not_found_stripped`);
              delete locator.quote;
              if (!locator.page) locator.page = 1;
              rawEvidence.locator = locator;
            }
          } else if (kind === "readable_webpage" && typeof locator.quote === "string" && locator.quote.trim()) {
            const contentText = await readAssetText(primary.storageKey);
            const titleNorm = norm(measurements.title ?? "");
            if (contentText && !norm(contentText).includes(norm(locator.quote)) && !titleNorm.includes(norm(locator.quote))) {
              warnings.push(`${basePath}:quote_not_found_stripped`);
              delete locator.quote;
              if (!locator.section) locator.section = textOf(measurements.title) || "正文";
              rawEvidence.locator = locator;
            }
          }
        }
      }
    }

    // 2) 地理坐标资产底线（不允许模型裸估坐标冒充已核验 geo_point）。
    if (geo) {
      const receiptId = randomUUID();
      await client.query(
        `insert into swarm_receipt(account_id,run_id,id,member,op,normalized_key,observed_at,details)
         values($1,$2,$3,$4,'preflight_submit',$5,now(),'{}'::jsonb)`,
        [
          context.account,
          context.runId,
          receiptId,
          context.memberId,
          `${context.submissionId}:${basePath}:geo`.slice(0, 4000),
        ],
      );
      const geoValue = geo as Record<string, unknown>;
      const placeReceiptId =
        textOf(geoValue.placeReceiptId) ||
        textOf(geoValue.place_receipt_id) ||
        textOf(geoValue.geoReceiptId) ||
        textOf(geoValue.geo_receipt_id) ||
        textOf(geoValue.receiptId) ||
        textOf(geoValue.receipt_id) ||
        undefined;
      const poiIndexRaw = geoValue.poiIndex ?? geoValue.poi_index;
      const request: PreflightRequest = {
        account: context.account,
        runId: context.runId,
        receiptId,
        kind: "geo_point",
        ...(context.targetKey ? { targetKey: context.targetKey } : {}),
        fieldPath: basePath,
        ...(placeReceiptId ? { placeReceiptId } : {}),
        poiId: textOf(geoValue.poiId) || textOf(geoValue.poi_id) || null,
        ...(typeof poiIndexRaw === "number" ? { poiIndex: poiIndexRaw } : {}),
        targetName:
          textOf(geoValue.targetName) ||
          textOf(geoValue.target_name) ||
          textOf(geoValue.name) ||
          undefined,
        query: textOf(geoValue.query) || undefined,
        targetId:
          textOf(geoValue.targetId) ||
          textOf(geoValue.target_id) ||
          textOf(rawEvidence.targetId) ||
          undefined,
        claimedAt:
          geoValue.claimedAt ??
          geoValue.claimed_at ??
          geoValue.coordinates ??
          geoValue.at ??
          geoValue.wgs84 ??
          geoValue.rawAt,
        coordinates: geoValue.coordinates,
        at: geoValue.at,
        wgs84: geoValue.wgs84,
        rawAt: geoValue.rawAt,
        bounds: geoValue.bounds,
      };
      const geoResult = await runPreflight(request, preflightDeps);
      if (!geoResult.passed) {
        warnings.push(`${basePath}:geo_point_${geoResult.reasonCode ?? "failed"}`);
        return { accept: false, warnings };
      }
      if (!textOf(source.kind)) source.kind = "geo_point";
      if (!textOf(source.ref)) source.ref = textOf(geoResult.measurements?.poiId) || textOf(geoValue.name) || "geo_point";
      if (!textOf(source.title)) source.title = textOf(geoResult.measurements?.name) || textOf(geoValue.name) || "地理核验点";
      if (!textOf(rawEvidence.how)) rawEvidence.how = "geo_provider";
    }

    // 3) CAS 文档关联与宿主自动补齐元数据（消灭 unseen_url 失败）。
    let normUrl = "";
    if (url && /^https?:\/\//i.test(url)) {
      try {
        normUrl = normalizeUrl(url);
      } catch {
        normUrl = "";
      }
    }
    type MatchedDocRow = {
      doc_id: string;
      url_key: string;
      final_url: string;
      title: string;
      observed_at: Date | string | null;
      toc: unknown;
      page_type: string | null;
      http_status: number | null;
    };
    let matchedDoc: MatchedDocRow | null = null;
    if (docId) {
      matchedDoc =
        ((
          await client.query(
            `select doc_id, url_key, final_url, title, observed_at, toc, page_type, http_status
               from swarm_document
              where account_id=$1 and run_id=$2 and doc_id=$3
              limit 1`,
            [context.account, context.runId, docId],
          )
        ).rows[0] as MatchedDocRow | undefined) ?? null;
    }
    if (!matchedDoc && normUrl) {
      matchedDoc =
        ((
          await client.query(
            `select doc_id, url_key, final_url, title, observed_at, toc, page_type, http_status
               from swarm_document
              where account_id=$1 and run_id=$2 and (url_key=$3 or final_url=$3)
              order by observed_at desc
              limit 1`,
            [context.account, context.runId, normUrl],
          )
        ).rows[0] as MatchedDocRow | undefined) ?? null;
    }

    if (matchedDoc) {
      rawEvidence.docId = String(matchedDoc.doc_id);
      const resolvedUrl = String(matchedDoc.final_url || matchedDoc.url_key || url);
      if (!textOf(source.kind)) source.kind = "web";
      if (!textOf(source.ref)) source.ref = resolvedUrl;
      if (!textOf(source.title)) source.title = textOf(matchedDoc.title) || resolvedUrl;
      if (!textOf(rawEvidence.how)) rawEvidence.how = "web_fetch";
      if (!textOf(rawEvidence.observedAt) && matchedDoc.observed_at) {
        rawEvidence.observedAt = new Date(matchedDoc.observed_at).toISOString();
      }
      const blockedPage =
        matchedDoc.page_type === "paywall" ||
        (matchedDoc.http_status !== null && (matchedDoc.http_status < 200 || matchedDoc.http_status >= 400));
      if (blockedPage) {
        rawEvidence.access = "unavailable";
        warnings.push(`${basePath}:source_blocked_${matchedDoc.page_type ?? matchedDoc.http_status}`);
      } else {
        rawEvidence.access = "full_text";
        if (!rawEvidence.locator || !Object.keys(obj(rawEvidence.locator)).length) {
          const tocArr = Array.isArray(matchedDoc.toc) ? matchedDoc.toc : [];
          const firstHeading = textOf((tocArr[0] as Record<string, unknown> | undefined)?.title);
          rawEvidence.locator = { section: firstHeading || textOf(matchedDoc.title) || "正文" };
        }
      }
    } else if (url) {
      // 未落 CAS 的 URL：绝不冒充 full_text，按真实可达性降级为 abstract_only / unavailable 线索保留。
      const failReason = normUrl ? context.backfill?.failedByUrl.get(normUrl) : undefined;
      const inSearchHit = normUrl
        ? (
            await client.query(
              `select 1 from swarm_source_hit
                where account_id=$1 and run_id=$2 and (url=$3 or url=$4) limit 1`,
              [context.account, context.runId, normUrl.slice(0, 500), url.slice(0, 500)],
            )
          ).rowCount
        : 0;
      if (!probeMeasurements) {
        rawEvidence.access = inSearchHit ? "abstract_only" : "unavailable";
        warnings.push(
          `${basePath}:${failReason ? `backfill_failed(${failReason})` : inSearchHit ? "search_hit_only" : "unfetched_url"}`,
        );
      }
      if (!textOf(source.kind)) source.kind = "web";
      if (!textOf(source.ref)) source.ref = normUrl || url;
      if (!textOf(source.title)) source.title = normUrl || url;
      if (!textOf(rawEvidence.how)) rawEvidence.how = inSearchHit ? "search_hit" : "unfetched_clue";
    } else if (docId && !probeMeasurements) {
      warnings.push(`${basePath}:doc_not_in_run`);
      return { accept: false, warnings };
    }

    // 4) 兜底补全最基本的 source/how 字段，避免因格式小缺漏触发 readEvidence 400。
    if (!textOf(source.kind)) source.kind = "web";
    if (!textOf(source.ref) && textOf(source.assetId)) source.ref = textOf(source.assetId);
    if (!textOf(source.title) && textOf(source.ref)) source.title = textOf(source.ref);
    if (!textOf(rawEvidence.how)) rawEvidence.how = "sensing_bus";
    if (!textOf(source.ref) || !textOf(source.title)) {
      warnings.push(`${basePath}:missing_source_identity`);
      return { accept: false, warnings };
    }
    rawEvidence.source = source;
    return { accept: true, warnings };
  }

  /**
   * 提交（research_submit）：先落库再完成任务。按 submission_id 幂等，重试不会记两遍。
   * 结论必须引用至少一条证据，或者写成负结果（找过什么、没找到什么）。
   */
  async submitResearch(
    account: string,
    runId: string,
    input: {
      kind?: unknown;
      submissionId?: unknown;
      member?: unknown;
      taskId?: unknown;
      routeId?: unknown;
      claim?: unknown;
      negative?: unknown;
      text?: unknown;
      evidence?: unknown;
      post?: unknown;
      answerTo?: unknown;
      targetId?: unknown;
      dimensionIds?: unknown;
      scope?: unknown;
      validWindow?: unknown;
      docId?: unknown;
      probeId?: unknown;
      sourceLevel?: unknown;
      sourceCriterion?: unknown;
      observedAt?: unknown;
      geoPoint?: unknown;
      geo_point?: unknown;
      placeReceiptId?: unknown;
      place_receipt_id?: unknown;
    },
  ): Promise<SubmissionResult> {
    const kind = typeof input.kind === "string" ? input.kind : "";
    if (!["claim", "negative", "evidence", "question", "answer", "help", "decision"].includes(kind))
      throw new ApiFailure(
        "SUBMIT_KIND_INVALID",
        400,
        "提交类型只能是 claim / negative / evidence / question / answer / help / decision。",
      );
    const submissionId =
      typeof input.submissionId === "string" && input.submissionId.trim() !== ""
        ? input.submissionId.trim().slice(0, 200)
        : randomUUID();
    const memberName =
      typeof input.member === "string" && input.member.trim() !== "" ? input.member.trim() : "lead";

    const rawEvidenceInput = Array.isArray(input.evidence)
      ? input.evidence
      : input.evidence
        ? [input.evidence]
        : [];
    if (rawEvidenceInput.length > MAX_EVIDENCE_PER_SUBMISSION)
      throw new ApiFailure(
        "EVIDENCE_TOO_MANY",
        400,
        `一次最多交 ${MAX_EVIDENCE_PER_SUBMISSION} 条证据。`,
      );
    const topInput = obj(input);
    const normalizedRawEvidence = rawEvidenceInput.map((raw) => {
      const item = { ...obj(raw) };
      for (const field of [
        "docId",
        "probeId",
        "sourceLevel",
        "sourceCriterion",
        "observedAt",
        "geoPoint",
        "geo_point",
        "placeReceiptId",
        "place_receipt_id",
        "geoReceiptId",
        "poiId",
        "coordinates",
        "claimedAt",
        "wgs84",
        "rawAt",
        "bounds",
      ] as const) {
        if (item[field] === undefined && topInput[field] !== undefined)
          item[field] = topInput[field];
      }
      return item;
    });
    // 事务外对未缓存的公网 URL 做受控补抓，避免持锁等待网络。
    const backfill = await this.backfillUncachedEvidenceUrls(account, runId, normalizedRawEvidence);

    return this.dependencies.db.withAccount(account, async (client) => {
      const row = await this.row(client, account, runId);
      // 幂等：同一份产出重试时原样返回第一次的结果。
      const repeated = await findSubmission(client, account, runId, submissionId);
      if (repeated) return repeated;
      if (TERMINAL.has(row.state))
        throw new ApiFailure("RUN_ENDED", 409, "这次群研已经结束，不再接收提交。");
      const member = await this.memberOf(client, account, runId, memberName);
      const taskId = typeof input.taskId === "string" ? input.taskId : null;
      const fold = await loadFold(client, account, runId);
      const task = taskId ? fold.tasks.get(taskId) : undefined;
      const taskMeta = taskId ? fold.taskMeta.get(taskId) : undefined;
      const routeId =
        (typeof input.routeId === "string" ? input.routeId : null) ??
        member.routeId ??
        task?.routeId ??
        null;
      const v2Contract: SwarmContract | null =
        Number(row.driver_version ?? 0) >= 2 &&
        row.contract &&
        Number((row.contract as any).version) === 2
          ? (row.contract as SwarmContract)
          : null;
      let resolvedBinding: { targetId: string | null; dimensionIds: string[] } | null = null;
      if (v2Contract && (kind === "claim" || kind === "negative")) {
        const rawClaim = input.claim ? obj(input.claim) : {};
        const taskTarget =
          (typeof taskMeta?.targetId === "string" && taskMeta.targetId) ||
          (typeof task?.targetId === "string" && task.targetId) ||
          null;
        const taskDimsRaw =
          Array.isArray(taskMeta?.dimensionIds) && taskMeta!.dimensionIds!.length
            ? taskMeta!.dimensionIds!.map(String)
            : Array.isArray(task?.dimensionIds) && task!.dimensionIds!.length
              ? task!.dimensionIds!.map(String)
              : [];
        const bound = resolveClaimBinding(
          v2Contract,
          { targetId: taskTarget, dimensionIds: taskDimsRaw },
          {
            targetId: rawClaim.targetId !== undefined ? rawClaim.targetId : input.targetId,
            dimensionIds:
              rawClaim.dimensionIds !== undefined ? rawClaim.dimensionIds : input.dimensionIds,
          },
        );
        resolvedBinding = { targetId: bound.targetId, dimensionIds: bound.dimensionIds };
        // 若提交未给维度且任务也未填维度，尝试从关联的探针 requirementId 或当前路线映射到契约维度，避免多维契约下永远 0 覆盖。
        if (!resolvedBinding.dimensionIds.length) {
          const probeIds = normalizedRawEvidence
            .map((e) => (typeof e.probeId === "string" ? e.probeId : typeof e.probe_id === "string" ? e.probe_id : ""))
            .filter(Boolean);
          const inferredDims = new Set<string>();
          if (probeIds.length) {
            const pRows = (
              await client.query(
                `select requirement_id from swarm_probe where account_id=$1 and run_id=$2 and id::text = any($3::text[])`,
                [account, runId, probeIds],
              )
            ).rows as Array<{ requirement_id?: string }>;
            for (const pr of pRows) {
              const req = (v2Contract.assetRequirements ?? []).find((r) => r.id === pr.requirement_id);
              if (req?.dimensionId) inferredDims.add(req.dimensionId);
            }
          }
          if (!inferredDims.size && routeId) {
            const dimByRoute = v2Contract.coverageDimensions.find((d) => d.id === routeId);
            if (dimByRoute) inferredDims.add(dimByRoute.id);
          }
          if (inferredDims.size) {
            resolvedBinding = { targetId: resolvedBinding.targetId, dimensionIds: [...inferredDims] };
          }
        }
      }

      const warnings: string[] = [];
      let rejectedEvidenceCount = 0;
      const result: SubmissionResult = {
        submissionId,
        claimIds: [],
        evidenceIds: [],
        postIds: [],
      };

      // 1) 证据逐条接收（单条失败只记 warning，绝不回滚其余有效证据）。
      const submitTargetKey =
        v2Contract && (kind === "claim" || kind === "negative")
          ? v2Contract.mode === "discovery"
            ? "__global__"
            : resolvedBinding?.targetId ?? undefined
          : typeof input.targetId === "string" && input.targetId.trim()
            ? input.targetId.trim()
            : undefined;
      for (const [evidenceIndex, rawEvidence] of normalizedRawEvidence.entries()) {
        if (Number(row.driver_version ?? 0) >= 2) {
          const prepared = await this.prepareSubmitEvidenceItem(
            client,
            {
              account,
              runId,
              submissionId,
              memberId: member.id,
              ...(submitTargetKey ? { targetKey: submitTargetKey } : {}),
              ...(resolvedBinding ? { dimensionIds: resolvedBinding.dimensionIds } : {}),
              ...(v2Contract ? { contract: v2Contract } : {}),
              backfill,
            },
            rawEvidence,
            evidenceIndex,
          );
          if (prepared.warnings.length) warnings.push(...prepared.warnings);
          if (!prepared.accept) {
            rejectedEvidenceCount += 1;
            continue;
          }
        }
        try {
          const parsed = readEvidence(rawEvidence);
          const stored = await putEvidence(client, {
            account,
            runId,
            submissionId,
            evidence: parsed,
          });
          result.evidenceIds.push(stored.id);
          if (stored.created)
            await this.emitSimple(client, account, runId, "evidence", stored.evidence);
        } catch (error) {
          if (Number(row.driver_version ?? 0) >= 2) {
            rejectedEvidenceCount += 1;
            warnings.push(
              `evidence[${evidenceIndex}]:${error instanceof ApiFailure ? error.code : "EVIDENCE_INVALID"}`,
            );
            continue;
          }
          throw error;
        }
      }
      if (warnings.length) result.warnings = warnings;
      result.acceptedEvidenceCount = result.evidenceIds.length;
      result.rejectedEvidenceCount = rejectedEvidenceCount;

      // 2) 结论（或负结果）：v2 允许无可用证据时先存为 insufficient 候选主张，不再抛错丢弃。
      if (kind === "claim" || kind === "negative") {
        const rawClaim: Record<string, unknown> = input.claim ? obj(input.claim) : {};
        const claimWithMeta: Record<string, unknown> = { ...rawClaim };
        for (const field of ["targetId", "dimensionIds", "scope", "validWindow"] as const)
          if (claimWithMeta[field] === undefined && input[field] !== undefined)
            claimWithMeta[field] = input[field];
        if (resolvedBinding) {
          claimWithMeta.targetId = resolvedBinding.targetId;
          claimWithMeta.dimensionIds = resolvedBinding.dimensionIds;
        }
        const claimInput =
          kind === "negative"
            ? readClaim({
                ...claimWithMeta,
                text:
                  claimWithMeta.text ??
                  input.text ??
                  "负结果：这一路没有找到能支撑结论的证据",
                negative: claimWithMeta.negative ?? input.negative,
              })
            : readClaim(claimWithMeta);
        if (claimInput.negative && !result.evidenceIds.length) claimInput.negative = claimInput.negative;
        const stored = await putClaim(client, {
          account,
          runId,
          submissionId,
          member: member.id,
          taskId,
          routeId,
          round: row.round,
          claim: claimInput,
          evidenceIds: result.evidenceIds,
          barrierCrossedAt: row.barrier_crossed_at ?? null,
          contractMode: row.contract?.mode ?? null,
          allowCandidateWithoutEvidence: Number(row.driver_version ?? 0) >= 2,
        });
        result.claimIds.push(stored.claim.id);
        await this.emitSimple(client, account, runId, "claim", stored.claim);
        await this.emitSimple(client, account, runId, "bus", {
          seq: 0,
          at: new Date().toISOString(),
          type: "deliver",
          from: member.id,
          to: "board",
          text: `交了结论：${claimInput.text.slice(0, 120)}`,
          refs: { claimId: stored.claim.id, ...(taskId ? { taskId } : {}) },
        } satisfies BusEntry);
      }

      // 3) 留言板四栏：问题 / 求助 / 决定 / 回答落到一条 BoardPost。
      if (kind === "question" || kind === "help" || kind === "decision" || kind === "answer") {
        const postInput = obj(input.post);
        const body = String(postInput.text ?? input.text ?? "").trim();
        if (!body) throw new ApiFailure("POST_TEXT_REQUIRED", 400, "留言要有正文。");
        const col =
          kind === "answer" ? "question" : (kind as "question" | "help" | "decision");
        const postId = randomUUID();
        const answerTo = typeof input.answerTo === "string" ? input.answerTo : null;
        await client.query(
          `insert into swarm_post(id,account_id,run_id,dossier_id,col,author,body,recipient,reply_to,refs)
           values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            postId,
            account,
            runId,
            row.dossier_id,
            col,
            member.id,
            body.slice(0, 8000),
            typeof postInput.to === "string" ? postInput.to : null,
            answerTo,
            JSON.stringify({
              ...(taskId ? { taskId } : {}),
              ...(routeId ? { routeId } : {}),
            }),
          ],
        );
        if (answerTo)
          await client.query(
            "update swarm_post set answered=true where account_id=$1 and id=$2",
            [account, answerTo],
          );
        result.postIds.push(postId);
        const post = (await this.posts(client, account, runId)).find((entry) => entry.id === postId);
        if (post) await this.emitSimple(client, account, runId, "post", post);
        await this.emitSimple(client, account, runId, "bus", {
          seq: 0,
          at: new Date().toISOString(),
          type: kind === "question" ? "ask" : kind === "help" ? "help" : kind === "decision" ? "broadcast" : "deliver",
          from: member.id,
          to: kind === "decision" ? "board" : (post?.to ?? "board"),
          text: body.slice(0, 200),
          refs: { postId, ...(taskId ? { taskId } : {}) },
        } satisfies BusEntry);
      }

      await recordSubmission(client, {
        account,
        runId,
        submissionId,
        member: member.id,
        kind,
        result,
      });
      if (v2Contract) {
        await this.refreshProgress(client, account, runId, await this.row(client, account, runId));
      }
      await this.emitReport(client, account, runId, row.plan_version, row.state_reason);
      await this.emitRun(client, account, runId);
      // 覆盖涨了就提醒负责人（D2）；提醒本身失败不影响这次提交。
      await this.nudgeCoverage(client, account, runId).catch(() => undefined);
      return result;
    });
  }

  /**
   * 审查（research_review_claim）：反驳 / 补证据 / 独立核实 / 降级。
   * 审查者自己的证据先落库，再落 review，最后按规则改结论状态；推 review 与 claim 两条事件。
   */
  async reviewResearch(
    account: string,
    runId: string,
    input: {
      member?: unknown;
      claimId?: unknown;
      claimVersion?: unknown;
      kind?: unknown;
      verdict?: unknown;
      reason?: unknown;
      evidence?: unknown;
      evidenceIds?: unknown;
      taskId?: unknown;
      submissionId?: unknown;
      readCompleteness?: unknown;
      readReceipt?: unknown;
      receiptIds?: unknown;
      outcome?: unknown;
      conflictRefs?: unknown;
    },
  ): Promise<{ review: Review; claim: Claim }> {
    const memberName =
      typeof input.member === "string" && input.member.trim() !== "" ? input.member.trim() : "lead";
    const submissionId =
      typeof input.submissionId === "string" && input.submissionId.trim() !== ""
        ? input.submissionId.trim().slice(0, 200)
        : randomUUID();
    const rawReviewEvidence = (
      Array.isArray(input.evidence)
        ? input.evidence
        : input.evidence
          ? [input.evidence]
          : []
    ).map((raw) => ({ ...obj(raw) }));
    // 核实底线：kind="verify" 绝不代 verifier 自动补抓未读 URL，防止伪造本人读页回执。
    const reviewBackfill =
      input.kind === "verify"
        ? { fetchedByUrl: new Map(), failedByUrl: new Map() }
        : await this.backfillUncachedEvidenceUrls(account, runId, rawReviewEvidence);
    return this.dependencies.db.withAccount(account, async (client) => {
      const row = await this.row(client, account, runId);
      const repeated = await findSubmission(client, account, runId, submissionId);
      if (repeated && repeated.reviewId) {
        const claim = await loadClaim(client, account, runId, repeated.claimIds[0] ?? "");
        return {
          review: (await loadReviews(client, account, runId, { claimId: claim.id })).slice(-1)[0],
          claim,
        };
      }
      if (TERMINAL.has(row.state))
        throw new ApiFailure("RUN_ENDED", 409, "这次群研已经结束，不再接收审查。");
      const member = await this.memberOf(client, account, runId, memberName);
      // 审查者自己的证据复用同一套宿主来源解析与 CAS 补全。
      const evidenceIds: string[] = Array.isArray(input.evidenceIds)
        ? input.evidenceIds.map(String)
        : [];
      const driverVersion = Number(row.driver_version ?? 0);
      for (const [idx, rawEvidence] of rawReviewEvidence.entries()) {
        if (driverVersion >= 2) {
          const prepared = await this.prepareSubmitEvidenceItem(
            client,
            {
              account,
              runId,
              submissionId,
              memberId: member.id,
              backfill: reviewBackfill,
            },
            rawEvidence,
            idx,
          );
          if (!prepared.accept) continue;
        }
        try {
          const parsed = readEvidence(rawEvidence);
          const stored = await putEvidence(client, { account, runId, submissionId, evidence: parsed });
          evidenceIds.push(stored.id);
          if (stored.created) await this.emitSimple(client, account, runId, "evidence", stored.evidence);
        } catch (error) {
          if (driverVersion >= 2) continue;
          throw error;
        }
      }
      const reviewInput = readReview({
        claimId: input.claimId,
        claimVersion: input.claimVersion,
        kind: input.kind,
        verdict: input.verdict,
        reason: input.reason,
        evidenceIds,
        taskId: input.taskId,
        readCompleteness: input.readCompleteness,
        readReceipt: input.readReceipt,
        receiptIds: input.receiptIds,
        outcome: input.outcome,
        conflictRefs: input.conflictRefs,
      });
      const outcome = await reviewClaim(client, {
        account,
        runId,
        member: member.id,
        round: row.round,
        submissionId,
        review: reviewInput,
        strictDualReview: driverVersion >= 2,
        driverVersion,
        verifyReceipts: driverVersion >= 2,
      });
      await recordSubmission(client, {
        account,
        runId,
        submissionId,
        member: member.id,
        kind: `review:${reviewInput.kind}`,
        result: {
          submissionId,
          claimIds: [outcome.claim.id],
          evidenceIds,
          postIds: [],
          reviewId: outcome.review.id,
        } satisfies SubmissionResult,
      });
      await this.emitSimple(client, account, runId, "review", outcome.review);
      await this.emitSimple(client, account, runId, "claim", outcome.claim);
      await this.emitSimple(client, account, runId, "bus", {
        seq: 0,
        at: new Date().toISOString(),
        type: reviewInput.kind === "verify" ? "verify" : reviewInput.kind === "refute" ? "refute" : "deliver",
        from: member.id,
        to: "board",
        text:
          reviewInput.kind === "verify"
            ? `核实了「${outcome.claim.text.slice(0, 60)}」：${reviewInput.verdict}`
            : reviewInput.kind === "refute"
              ? `反驳「${outcome.claim.text.slice(0, 60)}」：${reviewInput.reason.slice(0, 60)}`
              : `${reviewInput.kind}：${outcome.claim.text.slice(0, 60)}`,
        refs: { claimId: outcome.claim.id, reviewId: outcome.review.id },
      } satisfies BusEntry);
      if (driverVersion >= 2 && row.contract && Number((row.contract as any).version) === 2)
        await this.refreshProgress(client, account, runId, await this.row(client, account, runId));
      await this.emitReport(client, account, runId, row.plan_version, row.state_reason);
      await this.emitRun(client, account, runId);
      return { review: outcome.review, claim: outcome.claim };
    });
  }

  /**
   * 查询（research_query）：按角色 / 路线 / 任务 / 版本增量读。
   * 独立阶段（前 2 轮）研究员只能看到自己那条路线的结论——服务端裁，不靠前端隐藏。
   */
  async queryResearch(
    account: string,
    runId: string,
    input: {
      member?: unknown;
      routeId?: unknown;
      taskId?: unknown;
      sinceVersion?: unknown;
      sinceSeq?: unknown;
      limit?: unknown;
      include?: unknown;
      claimId?: unknown;
    },
  ): Promise<{
    phase: "independent" | "cross";
    scope: string;
    mode: "summary" | "full" | "draft";
    since: number;
    claims: unknown[];
    evidence: Evidence[];
    posts: BoardPost[];
    routes: SwarmRoute[];
    truncated: boolean;
    draftVersion?: number;
    draft?: unknown;
    narrative?: string | null;
    deliveryReviews?: DeliveryReviewRecord[];
  }> {
    // 读黑板要推进「读到哪儿」的游标，所以用可写事务（不是只读快照）。
    return this.dependencies.db.withAccount(account, async (client) => {
      const row = await this.row(client, account, runId);
      const memberName =
        typeof input.member === "string" && input.member.trim() !== ""
          ? input.member.trim()
          : "lead";
      const member = await this.memberOf(client, account, runId, memberName);
      const contractMode = row.contract?.mode ?? null;
      const barrierCrossed =
        Boolean(row.barrier_crossed_at) ||
        contractMode === "audit" ||
        contractMode === "supplement";
      const phase: "independent" | "cross" =
        barrierCrossed || (!contractMode && Number(row.round) >= 3)
          ? "cross"
          : "independent";

      if (input.include === "draft") {
        if (phase === "independent" && member.role === "researcher") {
          throw new ApiFailure(
            "DRAFT_OUT_OF_SCOPE",
            403,
            "独立阶段研究员不能读取全局整案草稿。",
          );
        }
        const draftRow = (
          await client.query(
            "select delivery_draft, narrative from swarm_run where account_id=$1 and run_id=$2",
            [account, runId],
          )
        ).rows[0] as { delivery_draft?: unknown; narrative?: string | null } | undefined;
        const draftRoot = obj(
          typeof draftRow?.delivery_draft === "string"
            ? (() => {
                try {
                  return JSON.parse(draftRow.delivery_draft);
                } catch {
                  return {};
                }
              })()
            : draftRow?.delivery_draft,
        );
        const draftVersion = draftRoot.draft
          ? Math.max(1, Number(draftRoot.draftVersion ?? 1) || 1)
          : 0;
        const deliveryReviews = Array.isArray(draftRoot.reviews)
          ? (draftRoot.reviews as DeliveryReviewRecord[])
          : [];
        return {
          phase,
          scope: "delivery-draft",
          mode: "draft",
          since: draftVersion,
          draftVersion,
          draft: draftRoot.draft ?? null,
          narrative: draftRow?.narrative ?? null,
          deliveryReviews,
          claims: [],
          evidence: [],
          posts: [],
          routes: await loadApproaches(client, account, runId),
          truncated: false,
        };
      }

      const mode = input.include === "full" ? "full" : "summary";

      // 按 id 取全文：AI 要细看某条时走这条，不用把整块黑板读回来。
      if (typeof input.claimId === "string" && input.claimId.trim() !== "") {
        const single = await loadClaim(client, account, runId, input.claimId.trim());
        const ids = await claimEvidenceIds(client, account, runId, single.id, single.version);
        return {
          phase,
          scope: "single-claim",
          mode: "full",
          since: single.version,
          claims: [{ ...single, evidenceIds: ids }],
          evidence: await loadEvidence(client, account, runId, ids),
          posts: [],
          routes: [],
          truncated: false,
        };
      }

      // 增量：默认从「这个成员上次读到的版本」之后开始（黑板减负，17 返工）。
      const cursorRow = (
        await client.query(
          "select claim_version, seen_at from swarm_cursor where account_id=$1 and run_id=$2 and member=$3",
          [account, runId, member.id],
        )
      ).rows[0];
      const explicitSince = Number.isFinite(Number(input.sinceVersion))
        ? Number(input.sinceVersion)
        : null;
      // include: "full" 是全量导出：忽略游标；默认才走「自上次读取以来」的增量。
      // 增量按时间点算：结论的 version 是每条各自的，不能当全局游标。
      const sinceAt =
        mode === "full" ? null : ((cursorRow?.seen_at as Date | undefined) ?? null);
      const since = explicitSince ?? Number(cursorRow?.claim_version ?? 0);
      const limit = Math.min(Math.max(Number(input.limit ?? 30) || 30, 1), 100);
      // 独立阶段：研究员只看自己路线；反驳 / 核实 / 负责人看全部（他们本来就要审）。
      const scopedRoutes =
        phase === "independent" && member.role === "researcher"
          ? [member.routeId ?? "__none__"]
          : null;
      const claims = await latestClaims(client, account, runId, {
        routeId: typeof input.routeId === "string" ? input.routeId : null,
        taskId: typeof input.taskId === "string" ? input.taskId : null,
        routes: scopedRoutes,
        sinceVersion: explicitSince && explicitSince > 0 ? explicitSince : undefined,
        sinceAt,
        limit: limit + 1,
      });
      const truncated = claims.length > limit;
      const page = claims.slice(0, limit);
      // 读完就把游标推进到已发出去的最新版本：下次只回增量。
      const newest = page.reduce((max, claim) => Math.max(max, claim.version), since);
      await client.query(
        `insert into swarm_cursor(account_id,run_id,member,claim_version,seen_at,updated_at)
         values($1,$2,$3,$4,now(),now())
         on conflict (account_id,run_id,member) do update
           set claim_version=greatest(swarm_cursor.claim_version, excluded.claim_version),
               seen_at=now(), updated_at=now()`,
        [account, runId, member.id, newest],
      );
      const evidenceIds = [...new Set(page.flatMap((claim) => claim.evidenceIds))];
      // 摘要模式不带全文证据：要看证据用 claimId 取那一条。
      const evidence = mode === "full" ? await loadEvidence(client, account, runId, evidenceIds) : [];
      const posts = (await this.posts(client, account, runId)).filter((post) =>
        scopedRoutes
          ? !post.refs.routeId || scopedRoutes.includes(post.refs.routeId)
          : true,
      );
      const routes = await loadApproaches(client, account, runId);
      return {
        phase,
        scope:
          scopedRoutes === null
            ? "all-routes"
            : `route:${member.routeId ?? "none"}（独立阶段只给自己这条路线）`,
        mode,
        since,
        claims:
          mode === "full"
            ? page
            : page.map((claim) => ({
                id: claim.id,
                version: claim.version,
                status: claim.status,
                routeId: claim.routeId,
                author: claim.author,
                taskId: claim.taskId,
                evidenceCount: claim.evidenceIds.length,
                // 一句话：够用来判断「要不要点开看」，不够用来引用。
                summary: claim.text.slice(0, 140),
              })),
        evidence,
        posts,
        routes,
        truncated,
      };
    });
  }

  /**
   * 整案审查（research_review_delivery）：仅允许独立的反驳者（critic）或核实者（verifier）
   * 对负责人提交的整份结构化草稿/成稿做系统级审查，给出 revise（带问题清单）或 approved 裁决。
   */
  async reviewDelivery(
    account: string,
    runId: string,
    input: {
      member?: unknown;
      verdict?: unknown;
      summary?: unknown;
      issues?: unknown;
      draftVersion?: unknown;
    },
  ): Promise<{
    accepted: true;
    review: DeliveryReviewRecord;
    reviseCount: number;
    approvedLatest: boolean;
  }> {
    return this.dependencies.db.withAccount(account, async (client) => {
      const row = (
        await client.query(
          `select run_id, dossier_id, state, plan_version, round, contract, delivery_draft, narrative
             from swarm_run where account_id=$1 and run_id=$2 for update`,
          [account, runId],
        )
      ).rows[0] as Record<string, any> | undefined;
      if (!row) throw new ApiFailure("RUN_NOT_FOUND", 404, "这次群研不存在。");
      if (TERMINAL.has(row.state as SwarmRunState))
        throw new ApiFailure("RUN_ENDED", 409, "这次群研已经结束，不能再交整案审查。");
      const memberName =
        typeof input.member === "string" && input.member.trim() !== ""
          ? input.member.trim()
          : "";
      if (!memberName)
        throw new ApiFailure("MEMBER_REQUIRED", 400, "整案审查必须标明成员身份。");
      const member = await this.memberOf(client, account, runId, memberName);
      if (
        member.id === "lead" ||
        (member.role !== "critic" && member.role !== "verifier")
      ) {
        throw new ApiFailure(
          "REVIEWER_ROLE_REQUIRED",
          403,
          "整案审查只能由独立的反驳者（critic）或核实者（verifier）提交，负责人不能自审。",
        );
      }
      const verdict =
        input.verdict === "approved" || input.verdict === "revise"
          ? input.verdict
          : null;
      if (!verdict)
        throw new ApiFailure(
          "VERDICT_INVALID",
          400,
          "verdict 必须是 approved 或 revise。",
        );
      const summary =
        typeof input.summary === "string" ? input.summary.trim().slice(0, 2000) : "";
      if (!summary)
        throw new ApiFailure("SUMMARY_REQUIRED", 400, "整案审查必须写明摘要理由（summary）。");
      const rawIssues = Array.isArray(input.issues) ? input.issues : [];
      const issues: DeliveryReviewIssue[] = rawIssues
        .slice(0, 30)
        .map((item) => obj(item))
        .filter((item) => typeof item.detail === "string" && item.detail.trim() !== "")
        .map((item) => ({
          severity:
            item.severity === "blocker" || item.severity === "minor"
              ? item.severity
              : "major",
          area:
            typeof item.area === "string" && item.area.trim()
              ? item.area.trim().slice(0, 120)
              : "整案",
          detail: String(item.detail).trim().slice(0, 800),
          ...(typeof item.suggestion === "string" && item.suggestion.trim()
            ? { suggestion: item.suggestion.trim().slice(0, 500) }
            : {}),
        }));
      if (verdict === "revise" && issues.length === 0) {
        issues.push({
          severity: "major",
          area: "整案",
          detail: summary.slice(0, 400),
        });
      }
      const root = obj(
        typeof row.delivery_draft === "string"
          ? (() => {
              try {
                return JSON.parse(row.delivery_draft);
              } catch {
                return {};
              }
            })()
          : row.delivery_draft,
      );
      const hasDraft = Boolean(root.draft && typeof root.draft === "object");
      const currentDraftVersion = hasDraft
        ? Math.max(1, Number(root.draftVersion ?? 1) || 1)
        : 0;
      if (currentDraftVersion === 0 && !(typeof row.narrative === "string" && row.narrative.trim())) {
        throw new ApiFailure(
          "DELIVERY_DRAFT_MISSING",
          409,
          "负责人尚未提交结构化草稿或成稿，暂无可审查的整案。",
        );
      }
      const targetVersion =
        currentDraftVersion === 0
          ? 0
          : Number.isFinite(Number(input.draftVersion)) && Number(input.draftVersion) > 0
            ? Math.min(Number(input.draftVersion), currentDraftVersion)
            : currentDraftVersion;
      const review: DeliveryReviewRecord = {
        id: randomUUID(),
        draftVersion: targetVersion,
        member: member.id,
        role: member.role,
        verdict,
        summary,
        issues,
        createdAt: new Date().toISOString(),
      };
      const existingReviews = Array.isArray(root.reviews)
        ? (root.reviews as DeliveryReviewRecord[])
        : [];
      const nextReviews = [...existingReviews, review].slice(-20);
      const nextRoot = {
        ...root,
        ...(currentDraftVersion > 0 ? { draftVersion: currentDraftVersion } : {}),
        reviews: nextReviews,
      };
      await client.query(
        "update swarm_run set delivery_draft=$3::jsonb, updated_at=now() where account_id=$1 and run_id=$2",
        [account, runId, JSON.stringify(nextRoot)],
      );
      const postText =
        verdict === "approved"
          ? `[整案审查通过 v${targetVersion}] ${summary}`
          : `[整案退回修订 v${targetVersion}] ${summary}（共 ${issues.length} 项问题：${issues
              .slice(0, 3)
              .map((i) => `${i.area}:${i.detail.slice(0, 60)}`)
              .join("；")}）`;
      await client.query(
        `insert into swarm_post(id,account_id,run_id,dossier_id,col,author,body,recipient,reply_to,refs)
         values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          randomUUID(),
          account,
          runId,
          row.dossier_id,
          verdict === "approved" ? "decision" : "help",
          member.id,
          postText.slice(0, 2000),
          "lead",
          null,
          JSON.stringify({ draftVersion: targetVersion, verdict }),
        ],
      );
      await this.emitRun(client, account, runId);
      const reviseCount = nextReviews.filter((r) => r.verdict === "revise").length;
      const latestByReviewer = new Map<string, string>();
      for (const r of nextReviews) {
        if (currentDraftVersion > 0 && Number(r.draftVersion ?? 0) >= currentDraftVersion) {
          latestByReviewer.set(r.member, r.verdict);
        }
      }
      const latestVerdicts = [...latestByReviewer.values()];
      const approvedLatest =
        currentDraftVersion > 0 &&
        latestVerdicts.includes("approved") &&
        !latestVerdicts.includes("revise");
      const awaitingRefuteRows = (
        await client.query<{ id: string }>(
          `select distinct id from swarm_claim
            where account_id=$1 and run_id=$2 and status='awaiting_refute'
            order by id limit 40`,
          [account, runId],
        )
      ).rows;
      const awaitingRefuteClaimIds = awaitingRefuteRows.map((r) => r.id);
      return {
        accepted: true as const,
        review,
        reviseCount,
        approvedLatest,
        awaitingRefuteCount: awaitingRefuteClaimIds.length,
        ...(awaitingRefuteClaimIds.length > 0
          ? {
              awaitingRefuteClaimIds,
              nextAction: `当前仍有 ${awaitingRefuteClaimIds.length} 条结论已通过独立核实并处于 awaiting_refute 状态。请反驳者（critic）对审阅无异议的结论调用 research_review_claim(kind="refute", verdict="rejected") 放行，对有缺陷的结论调用 kind="refute", verdict="upheld" 提出反驳，才能让通过双轨审查的结论正式晋升为 verified。`,
            }
          : {}),
      };
    });
  }

  /** 登记路线（research_register_approach）：同义不新开；标阻塞要写原因；重开要写新机制。 */
  async registerApproach(
    account: string,
    runId: string,
    input: unknown,
  ): Promise<{ route: SwarmRoute; created: boolean }> {
    const approach = readApproach(input);
    return this.dependencies.db.withAccount(account, async (client) => {
      const row = await this.row(client, account, runId);
      const stored = await putApproach(client, { account, runId, approach });
      const fold = await loadFold(client, account, runId);
      const route: SwarmRoute = {
        ...stored.route,
        taskIds: [...fold.tasks.values()]
          .filter((task) => task.routeId === stored.route.id)
          .map((task) => task.id),
        memberIds: [...fold.members.values()]
          .filter((member) => member.tags.includes(stored.route.id))
          .map((member) => member.id),
      };
      await this.emitSimple(client, account, runId, "route", route);
      await this.emitSimple(client, account, runId, "bus", {
        seq: 0,
        at: new Date().toISOString(),
        type: "broadcast",
        from: "lead",
        to: "board",
        text:
          stored.route.state === "blocked"
            ? `路线 ${stored.route.id} 标阻塞：${stored.route.blockedReason ?? stored.route.gap ?? "缺口未写"}`
            : stored.route.reopenReason
              ? `路线 ${stored.route.id} 重新开放：${stored.route.reopenReason}`
              : `${stored.created ? "新路线" : "更新路线"} ${stored.route.id}：${stored.route.title}`,
        refs: {},
      } satisfies BusEntry);
      await this.emitReport(client, account, runId, row.plan_version, row.state_reason);
      await this.emitRun(client, account, runId);
      return { route, created: stored.created };
    });
  }

  /** 结论详情：结论 + 它引用的证据 + 来自哪个任务、哪个队员。 */
  /**
   * 精读关联（契约 §2、PRD §8）：用同一份材料版本与定位，建一份精读档案或接着已有的精读。
   * - 同一 (跑, 结论, 版本, 证据) 只建一次；再点就是「接着精读」，在同一个精读档案里再开一轮。
   * - 精读结果由精读台自己的档案承载，并通过 `swarm_read_link` 挂回这条结论；
   *   群研已经结束的运行不改已发布的报告，只记成后续关联（mode='followup'）。
   */
  /**
   * 覆盖视图（18 广度返工 B4②）：按计划里的几条路线，给「已查证的名字」和「提到但没查的名字」。
   * 只给数据，查不查由负责人自己定。
   */
  async coverage(account: string, runId: string) {
    return this.dependencies.db.withAccountSnapshot(account, async (client) => {
      const row = await this.row(client, account, runId);
      const plan = await this.planOf(client, account, runId);
      const claims = await latestClaims(client, account, runId, { limit: 300 });
      const evidence = await loadEvidence(client, account, runId);
      const evidenceById = new Map(evidence.map((entry) => [entry.id, entry]));
      const base = buildCoverage({
        routes: (plan?.routes ?? []).map((route) => ({ id: route.id, title: route.title })),
        claims: claims.map((claim) => ({
          id: claim.id,
          text: claim.text,
          routeId: claim.routeId,
          evidenceIds: claim.evidenceIds,
        })),
        evidence: claims
          .flatMap((claim) =>
            claim.evidenceIds.map((id) => {
              const found = evidenceById.get(id);
              return found
                ? {
                    id: found.id,
                    claimIds: [claim.id],
                    source: { title: found.source.title, ref: found.source.ref },
                    locator: found.locator,
                  }
                : null;
            }),
          )
          .filter(Boolean) as never,
      });
      if (
        Number(row.driver_version ?? 0) < 2 ||
        !row.contract ||
        Number((row.contract as any).version) !== 2
      )
        return base;
      const seq = Number(
        (
          await client.query(
            "select coalesce(max(seq),0)::bigint seq from swarm_event where account_id=$1 and run_id=$2",
            [account, runId],
          )
        ).rows[0]?.seq ?? 0,
      );
      const projection = await computeProjection(client, {
        account,
        runId,
        planVersion: Number(row.plan_version ?? 1),
        round: Number(row.round ?? 0),
        seq,
      });
      const activeMs = this.accumulate(row);
      const spent = await this.spentCny(client, account, runId);
      const maxCny = Number((row.contract as SwarmContract).budget.maxCny ?? 0);
      const cnyValue = maxCny > 0 ? Math.max(0, Number((maxCny - spent).toFixed(6))) : null;
      return {
        ...base,
        contract: row.contract as SwarmContract,
        gapMatrix: projection.gapMatrix,
        lanes: projection.lanes,
        canAnswer: projection.canAnswer,
        remaining: {
          rounds: Math.max(0, Number(row.limit_rounds ?? 0) - Number(row.round ?? 0)),
          ms: Math.max(0, Number(row.limit_minutes ?? 0) * 60_000 - activeMs),
          cny: { value: cnyValue, known: cnyValue !== null },
        },
      };
    });
  }

  /**
   * 成稿（17 返工）：负责人在运行结束前写一份贯穿全局的报告（markdown），
   * 放进 report.narrative。引用只能指黑板上的结论/证据 id；没核实的要在文中标出来。
   */
  async writeNarrative(
    account: string,
    runId: string,
    input: { markdown?: unknown; member?: unknown; finish?: unknown; exhausted?: unknown },
  ): Promise<{
    narrative: string;
    citedClaims: number;
    unknownCitations: string[];
    exhausted?: Exhaust[];
    finishing?: boolean;
  }> {
    const markdown = typeof input.markdown === "string" ? input.markdown.trim() : "";
    if (markdown.length < 40)
      throw new ApiFailure("NARRATIVE_TOO_SHORT", 400, "成稿太短：至少写清框架、判断、建议与风险。");
    if (markdown.length > 60000)
      throw new ApiFailure("NARRATIVE_TOO_LONG", 400, "成稿超出 6 万字。");
    return this.dependencies.db.withAccount(account, async (client) => {
      await client.query(
        "select run_id from swarm_run where account_id=$1 and run_id=$2 for update",
        [account, runId],
      );
      let row = await this.row(client, account, runId);
      const memberName =
        typeof input.member === "string" && input.member.trim() !== ""
          ? input.member.trim()
          : "lead";
      if (memberName !== "lead")
        throw new ApiFailure("NARRATIVE_LEAD_ONLY", 403, "成稿由负责人写。");
      const frozen = (
        await client.query(
          "select version from swarm_delivery where account_id=$1 and run_id=$2 limit 1",
          [account, runId],
        )
      ).rows[0];
      if (frozen) throw new ApiFailure("RUN_ENDED", 409, "这次群研交付已经冻结，不再改写。");
      const contract =
        Number(row.driver_version ?? 0) >= 2 &&
        row.contract &&
        Number((row.contract as any).version) === 2
          ? (row.contract as SwarmContract)
          : null;
      const rawRow = (
        await client.query(
          "select delivery_draft, created_at, started_at from swarm_run where account_id=$1 and run_id=$2",
          [account, runId],
        )
      ).rows[0] as { delivery_draft?: unknown; created_at?: unknown; started_at?: unknown } | undefined;
      const parseLoose = (value: unknown): any => {
        if (typeof value === "string") {
          try {
            return JSON.parse(value);
          } catch {
            return null;
          }
        }
        return value ?? null;
      };
      const draftRoot = obj(parseLoose(rawRow?.delivery_draft));
      const declarations: Exhaust[] = [];
      if (input.exhausted !== undefined) {
        if (!contract)
          throw new ApiFailure("GAP_NOT_EXHAUSTED", 409, "只有 v2 契约运行可以声明穷尽。", {
            reason: "contract_required",
          });
        if (!Array.isArray(input.exhausted))
          throw new ApiFailure("GAP_NOT_EXHAUSTED", 409, "exhausted 必须是数组。", {
            path: "exhausted",
            reason: "invalid_shape",
          });
        const cutNow: Cut = {
          account,
          runId,
          planVersion: Number(row.plan_version ?? 1),
          round: Number(row.round ?? 1),
          seq: Number(
            (
              await client.query(
                "select coalesce(max(seq),0)::bigint seq from swarm_event where account_id=$1 and run_id=$2",
                [account, runId],
              )
            ).rows[0]?.seq ?? 0,
          ),
        };
        const projectionNow = await computeProjection(client, cutNow);
        const closedRows = (
          await client.query(
            `select round, stats from swarm_round_gap
              where account_id=$1 and run_id=$2 and plan_version=$3
              order by round desc`,
            [account, runId, row.plan_version],
          )
        ).rows.map((entry) => ({ round: Number(entry.round), stats: parseLoose(entry.stats) }));
        for (let index = 0; index < input.exhausted.length; index += 1) {
          const rawDecl = obj(input.exhausted[index]);
          const targetId =
            rawDecl.targetId === null || rawDecl.targetId === undefined
              ? null
              : typeof rawDecl.targetId === "string"
                ? rawDecl.targetId
                : null;
          const dimensionId = typeof rawDecl.dimensionId === "string" ? rawDecl.dimensionId.trim() : "";
          const scope = typeof rawDecl.scope === "string" ? rawDecl.scope.trim() : "";
          const from = typeof rawDecl.from === "string" ? rawDecl.from : "";
          const to = typeof rawDecl.to === "string" ? rawDecl.to : "";
          const invalid = (reason: string, extra: Record<string, unknown> = {}) =>
            new ApiFailure("GAP_NOT_EXHAUSTED", 409, `穷尽声明未通过复核：${reason}`, {
              path: `exhausted[${index}]`,
              reason,
              ...extra,
            });
          if (contract.mode === "discovery" && targetId !== null)
            throw invalid("discovery 只能声明全局格（targetId=null）");
          if (contract.mode !== "discovery" && !(contract.targets ?? []).some((t) => t.targetId === targetId))
            throw invalid("targetId 不在契约内");
          if (!contract.coverageDimensions.some((dim) => dim.id === dimensionId))
            throw invalid("dimensionId 不在契约覆盖维度内");
          if (!scope) throw invalid("scope 不能为空");
          const fromMs = Date.parse(from);
          const toMs = Date.parse(to);
          if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs > toMs)
            throw invalid("from/to 不是有效时间范围");
          const startedMs =
            rawRow?.started_at instanceof Date
              ? rawRow.started_at.getTime()
              : rawRow?.started_at
                ? Date.parse(String(rawRow.started_at))
                : NaN;
          const periodStart = Number.isFinite(startedMs) ? startedMs - 1000 : 0;
          if (fromMs < periodStart || toMs > Date.now() + 5000)
            throw invalid("声明时间范围超出本 run 观测期");
          const cell = projectionNow.gapMatrix.cells.find(
            (entry) => entry.targetId === targetId && entry.dimensionId === dimensionId,
          );
          if (!cell) throw invalid("找不到对应矩阵格");
          if (cell.state !== "open")
            throw invalid("只有 open 格可以声明穷尽", {
              cell,
              gaps: projectionNow.gapMatrix.cells.filter((entry) => entry.state !== "met"),
            });
          if ((cell.zeroGainRounds ?? 0) < 2)
            throw invalid("最近没有连续 2 个完整零增益轮", {
              zeroGainRounds: cell.zeroGainRounds ?? 0,
              cell,
            });
          const latestClosed = closedRows[0] ?? null;
          const closedCell =
            latestClosed?.stats?.cells?.find(
              (entry: any) =>
                (entry.targetId ?? null) === targetId && entry.dimensionId === dimensionId,
            ) ?? null;
          if (
            !closedCell ||
            closedCell.complete !== true ||
            Number(closedCell.zeroGainRounds ?? 0) < 2
          )
            throw invalid("最近关闭的轮次没有连续 2 个完整零增益轮", {
              closedRound: latestClosed?.round ?? null,
              cell,
            });
          const receiptIds = Array.isArray(closedCell.receiptIds)
            ? closedCell.receiptIds.map(String)
            : [];
          if (!receiptIds.length)
            throw invalid("零增益轮缺少可核对检索回执", { cell });
          const range = (
            await client.query(
              `select min(observed_at) as min_at, max(observed_at) as max_at
                 from swarm_receipt where account_id=$1 and run_id=$2 and id = any($3::text[])`,
              [account, runId, receiptIds],
            )
          ).rows[0] as { min_at?: unknown; max_at?: unknown } | undefined;
          const parseRangeMs = (value: unknown): number =>
            value instanceof Date
              ? value.getTime()
              : value !== undefined && value !== null
                ? Date.parse(String(value))
                : NaN;
          const minMs = parseRangeMs(range?.min_at);
          const maxMs = parseRangeMs(range?.max_at);
          if (!Number.isFinite(minMs) || !Number.isFinite(maxMs) || fromMs > minMs || toMs < maxMs)
            throw invalid("时间范围没有覆盖该格所引检索回执", {
              receiptRange: {
                from: Number.isFinite(minMs) ? new Date(minMs).toISOString() : null,
                to: Number.isFinite(maxMs) ? new Date(maxMs).toISOString() : null,
              },
            });
          const pendingRows = (
            await client.query(
              `select 1 from swarm_claim c
                where c.account_id=$1 and c.run_id=$2
                  and c.version=(select max(c2.version) from swarm_claim c2
                                  where c2.account_id=c.account_id and c2.run_id=c.run_id and c2.id=c.id)
                  and c.status in ('awaiting_refute','awaiting_verify','disputed')
                  and ($3::text is null or c.target_id = $3)
                  and exists (
                    select 1 from jsonb_array_elements_text(coalesce(c.dimension_ids,'[]'::jsonb)) dim
                     where dim = $4
                  )
                limit 1`,
              [account, runId, targetId, dimensionId],
            )
          ).rows[0];
          if (pendingRows) throw invalid("该格仍有待审材料", { cell });
          declarations.push({
            targetId,
            dimensionId,
            scope,
            from: new Date(fromMs).toISOString(),
            to: new Date(toMs).toISOString(),
          });
        }
        if (declarations.length) {
          const existing = Array.isArray(draftRoot.exhausted) ? draftRoot.exhausted : [];
          const mergedExhausted = [...existing];
          for (const decl of declarations) {
            const idx = mergedExhausted.findIndex(
              (entry: any) =>
                (entry?.targetId ?? null) === decl.targetId &&
                String(entry?.dimensionId ?? "") === decl.dimensionId,
            );
            if (idx >= 0) mergedExhausted[idx] = decl;
            else mergedExhausted.push(decl);
          }
          await client.query(
            "update swarm_run set delivery_draft=$3::jsonb, updated_at=now() where account_id=$1 and run_id=$2",
            [
              account,
              runId,
              JSON.stringify({ ...draftRoot, exhausted: mergedExhausted }),
            ],
          );
          row = await this.row(client, account, runId);
        }
      }
      const ids = [
        ...markdown.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi),
      ].map((match) => match[0]);
      const claims = await latestClaims(client, account, runId, { limit: 500 });
      const known = new Set(claims.map((claim) => claim.id));
      for (const entry of await loadEvidence(client, account, runId)) known.add(entry.id);
      const unknownCitations = [...new Set(ids.filter((id) => !known.has(id)))];
      const citedClaims = new Set(ids.filter((id) => known.has(id))).size;
      await client.query(
        "update swarm_run set narrative=$3, narrative_at=now(), updated_at=now() where account_id=$1 and run_id=$2",
        [account, runId, markdown],
      );
      let finishing = false;
      if (contract) {
        if (input.finish === true) {
          const cutNow: Cut = {
            account,
            runId,
            planVersion: Number(row.plan_version ?? 1),
            round: Number(row.round ?? 1),
            seq: Number(
              (
                await client.query(
                  "select coalesce(max(seq),0)::bigint seq from swarm_event where account_id=$1 and run_id=$2",
                  [account, runId],
                )
              ).rows[0]?.seq ?? 0,
            ),
          };
          const projection = await computeProjection(client, cutNow);
          if (!projection.canAnswer)
            throw new ApiFailure(
              "EARLY_STOP_BLOCKED",
              409,
              "还不能申请 answered：当前契约矩阵未全部达标。",
              {
                canAnswer: false,
                gaps: projection.gapMatrix.cells.filter((cell) => cell.state !== "met"),
                gapMatrix: projection.gapMatrix,
              },
            );
          if (row.state === "running" || row.state === "near_limit") {
            const activeMs = this.accumulate(row);
            const remainingMs = Math.max(
              0,
              Number(row.limit_minutes) * 60_000 - activeMs,
            );
            const spent = await this.spentCny(client, account, runId);
            const maxCny = Number(contract.budget.maxCny ?? 0);
            const hardBudget = maxCny > 0 && spent >= maxCny - 1e-9;
            if (remainingMs <= 0 || hardBudget) {
              await settleAndFreeze(client, { account, runId }, "answered");
              await this.emitSimple(client, account, runId, "bus", {
                seq: 0,
                at: new Date().toISOString(),
                type: "system",
                from: "system",
                to: "user",
                text: `（负责人交了成稿：${markdown.length} 字，引用 ${citedClaims} 处${declarations.length ? `，声明 ${declarations.length} 个穷尽格` : ""}）`,
                refs: {},
              } satisfies BusEntry);
              await this.emitRun(client, account, runId);
              return {
                narrative: markdown,
                citedClaims,
                unknownCitations,
                ...(declarations.length ? { exhausted: declarations } : {}),
                finishing: true,
              };
            } else {
              const deadline = new Date(Date.now() + 240_000);
              await client.query(
                `update swarm_run
                    set state='finishing', finish_reason='answered', finish_deadline=$3,
                        state_reason=$4, active_since=coalesce(active_since, now()), updated_at=now()
                  where account_id=$1 and run_id=$2`,
                [account, runId, deadline, "负责人申请提前收尾：等待收尾窗口"],
              );
              await enqueueAction(client, {
                account,
                runId,
                key: `finish:v${row.plan_version}:r${row.round}`,
                kind: "finish",
                payload: {
                  planVersion: row.plan_version,
                  round: row.round,
                  finishReason: "answered",
                },
              });
              await enqueueAction(client, {
                account,
                runId,
                key: `finish-timeout:v${row.plan_version}:r${row.round}`,
                kind: "finish",
                payload: { timeout: true },
                nextAt: deadline,
              });
              finishing = true;
              row = await this.row(client, account, runId);
            }
          }
        }
        await this.refreshProgress(
          client,
          account,
          runId,
          row,
        );
      }
      await this.emitSimple(client, account, runId, "bus", {
        seq: 0,
        at: new Date().toISOString(),
        type: "system",
        from: "system",
        to: "user",
        text: `（负责人交了成稿：${markdown.length} 字，引用 ${citedClaims} 处${declarations.length ? `，声明 ${declarations.length} 个穷尽格` : ""}）`,
        refs: {},
      } satisfies BusEntry);
      await this.emitReport(client, account, runId, row.plan_version, row.state_reason);
      await this.emitRun(client, account, runId);
      return {
        narrative: markdown,
        citedClaims,
        unknownCitations,
        ...(declarations.length ? { exhausted: declarations } : {}),
        ...(finishing ? { finishing: true } : {}),
      };
    });
  }

  async linkRead(
    account: string,
    runId: string,
    claimId: string,
    evidenceId: string,
    startRead: (
      dossierId: string,
      paperRef: string,
      paperTitle?: string | null,
    ) => Promise<{ runId: string }>,
    createReadDossier: (input: { title: string; intent: string }) => Promise<{ id: string }>,
  ): Promise<{ readDossierId: string; href: string; resumed: boolean; readRunId: string | null }> {
    const prepared = await this.dependencies.db.withAccountSnapshot(account, async (client) => {
      const row = await this.row(client, account, runId);
      const claim = await loadClaim(client, account, runId, claimId);
      const ids = await claimEvidenceIds(client, account, runId, claim.id, claim.version);
      if (!ids.includes(evidenceId))
        throw new ApiFailure("EVIDENCE_NOT_ON_CLAIM", 400, "这条证据不属于这条结论的这一版。");
      const evidence = (await loadEvidence(client, account, runId, [evidenceId]))[0];
      if (!evidence) throw new ApiFailure("EVIDENCE_NOT_FOUND", 404, "找不到这条证据。");
      const existing = (
        await client.query(
          `select read_dossier_id, read_run_id from swarm_read_link
            where account_id=$1 and run_id=$2 and claim_id=$3 and claim_version=$4 and evidence_id=$5`,
          [account, runId, claim.id, claim.version, evidenceId],
        )
      ).rows[0];
      const terminal = ["done", "partial", "unresolved", "cancelled", "failed"].includes(
        String(row.state),
      );
      return {
        existing: existing
          ? { dossierId: String(existing.read_dossier_id), runId: existing.read_run_id ? String(existing.read_run_id) : null }
          : null,
        claim,
        evidence,
        terminal,
        mode: terminal ? "followup" : "fresh",
      };
    });

    if (prepared.existing) {
      // 接着精读：同一个档案里再开一轮，用同一份材料。
      const started = await startRead(
        prepared.existing.dossierId,
        String(prepared.evidence.source?.ref ?? ""),
        prepared.evidence.source?.title ? String(prepared.evidence.source.title) : null,
      );
      await this.dependencies.db.withAccount(account, (client) =>
        client.query(
          `update swarm_read_link set read_run_id=$6
            where account_id=$1 and run_id=$2 and claim_id=$3 and claim_version=$4 and evidence_id=$5`,
          [account, runId, prepared.claim.id, prepared.claim.version, evidenceId, started.runId],
        ),
      );
      return {
        readDossierId: prepared.existing.dossierId,
        href: `/dossiers/${prepared.existing.dossierId}`,
        resumed: true,
        readRunId: started.runId,
      };
    }

    const dossier = await createReadDossier({
      title: `精读：${String(prepared.evidence.source?.title ?? "这份材料").slice(0, 30)}`,
      intent: prepared.claim.text.slice(0, 200),
    });
    const started = await startRead(
      String(dossier.id),
      String(prepared.evidence.source?.ref ?? ""),
      prepared.evidence.source?.title ? String(prepared.evidence.source.title) : null,
    );
    await this.dependencies.db.withAccount(account, (client) => {
      return client
        .query(
          `insert into swarm_read_link(
             account_id, run_id, claim_id, claim_version, evidence_id, read_dossier_id, read_run_id, mode
           ) values($1,$2,$3,$4,$5,$6,$7,$8)
           on conflict (account_id,run_id,claim_id,claim_version,evidence_id) do update
             set read_run_id=excluded.read_run_id`,
          [
            account,
            runId,
            prepared.claim.id,
            prepared.claim.version,
            evidenceId,
            String(dossier.id),
            started.runId,
            prepared.mode,
          ],
        )
        .then(() =>
          this.emitSimple(client as never as pg.PoolClient, account, runId, "bus", {
            seq: 0,
            at: new Date().toISOString(),
            type: "system",
            from: "system",
            to: "user",
            text: `（开了精读：${String(prepared.evidence.source?.ref ?? "")}，结果回到这条结论）`,
            refs: { claimId: prepared.claim.id },
          }),
        );
    });
    return {
      readDossierId: String(dossier.id),
      href: `/dossiers/${dossier.id}`,
      resumed: false,
      readRunId: started.runId,
    };
  }

  async claimDetail(account: string, runId: string, claimId: string, version?: number) {
    return this.dependencies.db.withAccountSnapshot(account, async (client) => {
      await this.row(client, account, runId);
      const claim = await loadClaim(client, account, runId, claimId, version);
      const evidenceIds = await claimEvidenceIds(client, account, runId, claim.id, claim.version);
      const evidence = await loadEvidence(client, account, runId, evidenceIds);
      const reviews = await loadReviews(client, account, runId, { claimId: claim.id });
      // 精读关联：这条结论哪几处材料已经开了精读（契约 §2 阶段 3）。
      const reads = (
        await client.query(
          `select read_dossier_id, read_run_id, evidence_id, mode from swarm_read_link
            where account_id=$1 and run_id=$2 and claim_id=$3 order by created_at`,
          [account, runId, claim.id],
        )
      ).rows.map((row) => ({
        evidenceId: String(row.evidence_id),
        readDossierId: String(row.read_dossier_id),
        readRunId: row.read_run_id ? String(row.read_run_id) : null,
        href: `/dossiers/${String(row.read_dossier_id)}`,
        mode: String(row.mode),
      }));
      const fold = await loadFold(client, account, runId);
      const task = claim.taskId ? fold.tasks.get(claim.taskId) : undefined;
      const member = fold.members.get(claim.author);
      const meta =
        claim.author === "lead"
          ? null
          : ((
              await client.query(
                "select data from swarm_meta where account_id=$1 and run_id=$2 and kind='member' and ref_id=$3",
                [account, runId, claim.author],
              )
            ).rows[0]?.data as { role?: string; label?: string | null } | undefined);
      const role = (meta?.role as MemberRole | undefined) ?? member?.role ?? "researcher";
      return {
        claim: { ...claim, evidenceIds, reviews: reviews.map((review) => review.id) },
        evidence,
        reviews,
        reads,
        task: task
          ? { id: task.id, title: task.title, state: task.state, routeId: task.routeId }
          : null,
        member:
          claim.author === "lead"
            ? { id: "lead", label: "负责人", role: "lead" as const }
            : {
                id: claim.author,
                label: meta?.label ?? member?.label ?? labelOf(claim.author, role),
                role,
              },
      };
    });
  }

  /** 证据详情：证据 + 哪几条结论引用了它。 */
  async evidenceDetail(account: string, runId: string, evidenceId: string) {
    return this.dependencies.db.withAccountSnapshot(account, async (client) => {
      await this.row(client, account, runId);
      const rows = await loadEvidence(client, account, runId, [evidenceId]);
      const evidence = rows[0];
      if (!evidence) throw new ApiFailure("EVIDENCE_NOT_FOUND", 404, "这条证据不存在。");
      const links = (
        await client.query(
          `select c.id, c.version, c.text from swarm_claim_evidence l
             join swarm_claim c
               on c.account_id=l.account_id and c.run_id=l.run_id
              and c.id=l.claim_id and c.version=l.claim_version
            where l.account_id=$1 and l.run_id=$2 and l.evidence_id=$3
            order by c.created_at desc limit 50`,
          [account, runId, evidenceId],
        )
      ).rows;
      return {
        evidence,
        referencedBy: links.map((row) => ({
          claimId: String(row.id),
          claimVersion: Number(row.version),
          text: String(row.text),
        })),
      };
    });
  }

  /**
   * 阶段结果事件（契约 §3 的 report）：候选集合、负结果、缺口或来源变了才推，
   * 页面不用等刷新。和上一条一样就不推，避免每条提交都刷一帧。
   */
  private async emitReport(
    client: pg.PoolClient,
    account: string,
    runId: string,
    version: number,
    stateReason: string | null,
  ): Promise<boolean> {
    const report = await buildReport(client, { account, runId, version, stateReason });
    const signature = JSON.stringify({
      state: report.state,
      verified: report.verified,
      unverified: report.unverified,
      negative: report.negative,
      gaps: report.gaps,
      sources: report.sources,
    });
    const previous = (
      await client.query(
        `select data from swarm_event
          where account_id=$1 and run_id=$2 and type='report'
          order by seq desc limit 1`,
        [account, runId],
      )
    ).rows[0]?.data as SwarmReport | undefined;
    if (
      previous &&
      JSON.stringify({
        state: previous.state,
        verified: previous.verified,
        unverified: previous.unverified,
        negative: previous.negative,
        gaps: previous.gaps,
        sources: previous.sources,
      }) === signature
    )
      return false;
    await this.emitSimple(client, account, runId, "report", report);
    return true;
  }

  /** 阶段结果（汇总面）：核实没接通，所以 verified 为空、候选全放 unverified。 */
  async report(
    account: string,
    runId: string,
    options: { readOnly?: boolean; version?: number } = {},
  ): Promise<SwarmReport> {
    if (options.version !== undefined) {
      const version = Number(options.version);
      if (!Number.isSafeInteger(version) || version < 1)
        throw new ApiFailure("INVALID_INPUT", 400, "报告版本号无效。");
      return this.dependencies.db.withAccountSnapshot(account, async (client) => {
        await this.row(client, account, runId);
        const delivery = (
          await client.query(
            `select report from swarm_delivery
              where account_id=$1 and run_id=$2 and version=$3`,
            [account, runId, version],
          )
        ).rows[0] as { report?: unknown } | undefined;
        if (!delivery) throw new ApiFailure("REPORT_NOT_FOUND", 404, "找不到这个版本的报告。");
        const parsed =
          typeof delivery.report === "string"
            ? JSON.parse(delivery.report)
            : delivery.report;
        return parsed as SwarmReport;
      });
    }
    const published = await this.dependencies.db.withAccountSnapshot(account, async (client) => {
      await this.row(client, account, runId);
      const delivery = (
        await client.query(
          `select report from swarm_delivery
            where account_id=$1 and run_id=$2 and archive_state='published'
            order by version desc limit 1`,
          [account, runId],
        )
      ).rows[0] as { report?: unknown } | undefined;
      if (!delivery) return null;
      return (typeof delivery.report === "string"
        ? JSON.parse(delivery.report)
        : delivery.report) as SwarmReport;
    });
    if (published) return published;
    if (!options.readOnly) await this.project(account, runId);
    return this.dependencies.db.withAccountSnapshot(account, async (client) => {
      const row = await this.row(client, account, runId);
      const run = await this.runOf(client, account, runId);
      return buildReport(client, {
        account,
        runId,
        version: row.plan_version,
        stateReason: row.state_reason,
        runState: run.state,
        limits: run.limits,
        used: { rounds: run.used.rounds, activeMs: run.used.activeMs },
        narrative: row.narrative ?? null,
      });
    });
  }

  /** 内核把队员记录上报过来时落到同一条事件流（members/:id/log 读它）。 */
  async reportMemberLog(
    account: string,
    runId: string,
    item: { member: string; to?: string | null } & MemberLogItem,
  ): Promise<{ seq: number | null }> {
    return this.dependencies.db.withAccount(account, async (client) => {
      const row = await this.row(client, account, runId);
      // 队员发出的消息只记进它自己的工作记录：通信面按「收件人会话里那一份」记一条，
      // 不然同一条消息会既出现「已发出」又出现「已收到」（验收里的 E3 余下项）。
      if (item.kind === "message_out") {
        const seq = await this.emitSimple(client, account, runId, "member_log", {
          ...item,
          to: undefined,
        });
        return { seq };
      }
      const seq = await this.emitSimple(client, account, runId, "member_log", item);
      // 名册上「正在做什么」也按最新一条工具记录更新，页面不用自己猜。
      if (item.tool && item.member !== "lead") {
        const prior = (
          await client.query(
            `select data from swarm_event where account_id=$1 and run_id=$2 and type='member'
               and data->>'id'=$3 order by seq desc limit 1`,
            [account, runId, item.member],
          )
        ).rows[0]?.data as SwarmMember | undefined;
        if (prior) {
          const next: SwarmMember = {
            ...prior,
            state: item.tool.state === "running" ? "running" : "idle",
            doing: { taskId: "", summary: item.text.slice(0, 120) },
          };
          await this.emitSimple(client, account, runId, "member", next);
        }
      }
      return { seq: seq ?? null };
    });
  }
}

/** 澄清阶段的输入：只写身份和底线，不写操作步骤（模型自己决定怎么问）。 */
function clarificationPrompt(question: string): string {
  return [
    `用户要在研究台上开一次「群研」，研究问题是：${question}`,
    "",
    "现在还在澄清阶段：先把问题边界、质量判据、几条不同路线、人员与模型、轮数和时长谈清楚，不要建队，也不要开始检索。",
    "澄清可以一次问清，也可以随对话推进；拿不准的、需要用户定的，用 clarify_question 问，不要替用户选。",
    "澄清够了就调用 research_plan 交一份计划（问题、边界、质量判据、路线、编制、轮数/时长）。计划交上来之后会等用户确认，确认了才开跑。",
  ].join("\n");
}

/** 确认之后的开跑输入：编制、命名、任务约定都写清楚，服务端才能如实折算。 */
function kickoffPrompt(plan: SwarmPlan | null): string {
  const rounds = plan?.limits.rounds ?? MIN_ROUNDS;
  const routes = plan?.routes.map((route) => `- ${route.id}：${route.title}（${route.idea}）`).join("\n") ?? "";
  return [
    "用户已确认计划，现在开跑。",
    plan ? `研究问题：${plan.question}` : "",
    plan ? `边界：${plan.scope}` : "",
    routes ? `路线：\n${routes}` : "",
    "",
    "按计划建队并推进：负责人（你）+ 研究员 3 名 + 反驳 1 名 + 核实 1 名。开跑第一步就把研究员、反驳者（critic）与核实者（verifier）全部建齐并并行派出，绝不要等全部研究做完才建反驳/核实。",
    "【并行核查与早交付节奏】要求每位研究员每确认 2–3 条发现就立刻调用 research_submit 入黑板（禁止攒到最后一口气交）；反驳者与核实者全程并行轮询 research_query，看到新候选主张就立刻独立查证并调用 research_review_claim。你在消耗约 40%–50% 时间预算（如 12–15 分钟）收齐第一批结论与探针后，就必须先调用 research_deliver 提交 v1 结构化草稿，并立即派反驳者调用 research_query(include=\"draft\") + research_review_delivery 做整案系统级审查，留出充足时间按意见补查修订 v2 并交完整成稿，绝不要把全部时间耗在首轮检索里。",
    "建人用 research_spawn（不要直接 spawn_teammate）：写清 role、跟的 route_id、label；研究员一律 fresh。",
    "建任务用 research_task（不要直接 team_task_create）：写清 kind、route_id、parent_id，有契约覆盖维度时带上对应的 dimension_ids（宿主会据它自动归属队员提交的结论），有依赖写 blocked_by。",
    "这样页面上的路线卡、任务树和名册才对得上；靠描述里写 route= 是不算数的。",
    "一个研究员只跟一条路线，三条路线不要用同一种做法；反驳和核实读别人的产出用 research_files 的读。",
    "找到有价值的来源后，优先用 web_fetch（单页）或 web_fetch_batch（一次并发抓 2–8 个 URL 自动落宿主 CAS）阅读并留档，动态网页用 sense_read_link。绝不停留在书目/课程介绍页或聚合目录页就收工——必须顺着页内链接再深挖 1 跳拿到真实的直链 .pdf、GitHub owner/repo、带字幕公开课视频或含官方解析的真题原件。",
    "需要批量验证视频字幕轨、PDF 页数与文本层、网页深链抽取或数据核对时，鼓励直接用容器里的 bash + python3（已预装 yt-dlp、pdftotext、pypdf、requests、beautifulsoup4）做确定性批量实测，但所有进入交付的材料 URL 仍须通过 web_fetch / web_fetch_batch / research_probe_asset 落入宿主 CAS。",
    "确认内容后立即调用 research_submit 提交一句主张和 doc_id 或原始网址，宿主自动补全来源登记和任务归属；需要核验 PDF、GitHub 代码仓、视频字幕、高德坐标等具体资产时再使用 research_probe_asset；无法核实的内容照实保留为候选，不要反复重试同一失败操作。",
    "候选结论由反驳者（critic）和核实者（verifier）独立审阅（research_review_claim），双方可并行审阅、互不阻塞；核实者只需自己用 web_fetch 或 sense_doc_section 读过原文，宿主会自动关联读取回执。注意：v2 严格双轨门禁下，核实者验过的主张会先停在 awaiting_refute，反驳者（critic）除了对有问题的结论提交 kind='refute', verdict='upheld'，对审阅后无异议的结论也必须逐条提交 kind='refute', verdict='rejected' 放行，它们才会正式晋升为 verified！",
    "只把东西写进自己的 notes.md 不算交付——黑板和任务板都要动，页面才看得见；问题和求助也用 research_submit 发。",
    "写结论与成稿时：正文引用公开原始材料用 [原文](真实公开原始 URL)，出处行与附录再列 claim/evidence UUID；禁止本机路径和未观察链接。",
    "有契约时先按 deliverySchema 用 research_deliver 直接一次性提交完整的结构化草稿 data（不要交 1 条测试桩探路！bindings 可留空或只填重点，宿主会自动按 URL / targetId / probeId 补齐全部指针绑定，仍严格校验每个 URL 与坐标来自真实抓取/探针），然后必须安排独立反驳者（critic）用 research_query(include=\"draft\") 通读整份草稿并调用 research_review_delivery 给出系统级审查意见（审深度、广度、内部自洽、时长/先修逻辑与付费/未核实渗漏）；被退回（revise）时先补齐缺口再交修订版，审查通过后再收尾交成稿。",
    "discovery 前两轮各自独立探索，持久屏障跨过后才互相借鉴；audit/supplement 起步交叉；短约在最后独立交付后同轮 cross。",
    `这次额度是 ${rounds} 轮、${plan?.limits.minutes ?? MIN_MINUTES} 分钟。用 wait_agent 收齐产出，不要停下来等用户。`,
    "队员要用 research_files 在 team/<队员名>/ 里写自己的记录（目录会自己建出来）；不要读写别人的目录。",
    "根任务不要放进别的任务的 blocked_by：它不会被完成，团队会被自己卡死。",
    "收齐之后把哪些做了、哪些没做、还缺什么讲清楚；没有核实过的结论只说「候选」。",
  ]
    .filter(Boolean)
    .join("\n");
}

/** 收尾动作给负责人的提示：立即保存已有结论并交成稿，不再开新任务。 */
function finishPrompt(row: RunRow): string {
  const deadline = row.finish_deadline
    ? new Date(row.finish_deadline).toISOString()
    : "";
  return [
    "现在进入收尾阶段：不要再新增任务、检索或用 bash 探索新网址。",
    `收尾原因：${row.finish_reason ?? "到达额度或用户要求结束"}。${deadline ? `收尾截止：${deadline}。` : ""}`,
    "请立刻把已核实和已读取的候选结论与出处写进黑板（research_submit / research_review_claim）。",
    "随后立刻调用 research_deliver 一次性提交包含全部已核实与候选材料的完整结构化结果 data（bindings 可留空由宿主按 URL/targetId/probeId 自动补齐），再调用 research_narrative 提交完整成稿（narrative）。",
    "正文引用公开原始材料写 [原文](真实公开原始 URL)，出处行与附录列 claim/evidence ID；禁止本机路径和未观察链接。",
    "还没核实的结论照实标成候选或缺口，不要伪装成已核实；写完就结束这一轮。",
  ].join("\n");
}
