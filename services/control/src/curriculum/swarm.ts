/**
 * 课程台的进程内群研适配层。
 *
 * 不经过 :3001 HTTP 回环，也不读 demo 的验证账号密码：直接复用控制面注入的
 * SwarmService / KernelService / Database，在账户上下文里建研究档、派 run、
 * 读快照。确认计划前必须回查 kernel 事件流，只有负责人最新动作是 turn/end、
 * run 仍在 awaiting_confirm 且版本匹配时才放行；同一版本互斥。
 *
 * 规范化只读取原 run 的 report / claims / evidence，逐条按证据 URL 白名单过滤；
 * 截断或无有效证据时保留 runId 并给出明确错误，重试仍只处理原 run。
 */
import type pg from "pg";
import type { SwarmSnapshot } from "@reinlab/contracts";
import { ApiFailure } from "../api/errors";
import { MIN_MINUTES, MIN_ROUNDS } from "../swarm/service";
import type { Database } from "../db/database";
import { createDossier } from "../dossier/service";
import type { KernelService } from "../kernel/service";
import type { ModelService } from "./models";
import type { CurriculumStore } from "./store";
import { toPublicView } from "./store";
import {
  isHttpUrl,
  isRecord,
  nowIso,
  stringList,
  text,
  type CurriculumProject,
  type CurriculumPublicView,
  type MaterialItem,
  type MaterialStatus,
  type MaterialType,
  type ScoutPerspective,
  type ScoutReportSummary,
  type ScoutState,
  type ScoutSwarmState,
  type SearchContract,
} from "./types";
import { intakeBrief } from "./learning";

const NORMALIZE_MAX_TOKENS = 24_576;
const CLARIFY_NUDGE_LIMIT = 2;
const CLARIFY_NUDGE_AFTER_MS = 25_000;
const CLARIFY_NUDGE_GAP_MS = 50_000;

const TERMINAL_STATES = new Set([
  "done",
  "partial",
  "unresolved",
  "failed",
  "cancelled",
]);
const FAILED_STATES = new Set(["failed", "cancelled"]);
const ACTIVE_STATES = new Set([
  "clarifying",
  "awaiting_confirm",
  "running",
  "waiting_user",
  "paused",
  "near_limit",
  "finishing",
  "awaiting_review",
]);

const MATERIAL_TYPES: MaterialType[] = [
  "syllabus",
  "textbook",
  "video",
  "github",
  "corpus",
  "exam_archive",
];
const NORMALIZE_TYPES = new Set<MaterialType>([
  "syllabus",
  "textbook",
  "video",
  "github",
  "corpus",
]);

const NUDGE_PROMPT =
  "需求已在课程台全部澄清完毕，请不要再追问，现在立刻调用计划工具提交结构化研究计划，我们马上确认放行开始多路检索。";
const FINISH_TEXT =
  "已有足够的名校 Syllabus 与核心学习材料，请立刻收尾并产出最终报告。";

const NORMALIZE_SYSTEM = `你是 ReinLab 课程台的「材料池规范化」编辑。你会收到 ReinLab 真实群研的产出：研究报告（report）、结论（claims）、证据（evidence，含来源标题与 URL）。
任务：把它们规范化为课程搭建所需的名校大纲与权威材料池，并从课程设计、学科专家、学习者三个视角给出综合判断。
硬规则：
- 所有 url 必须逐字来自给出的「证据来源 URL」列表，绝不编造、改写或补全链接；找不到对应证据的条目 url 留空字符串。
- syllabi 只从确实是课程页/大纲/讲义的证据提炼；modules 依据证据与结论写 4–8 个核心模块，不确定就少写。
- 经典教材若证据中没有合法可读全文链接，type=textbook、needsUpload=true、status="need_upload"，url 可填证据中的出版社/课程页链接或留空，source 写作者/出版社。
- materials 6–16 条，type 只能是 syllabus|textbook|video|github|corpus；与目标明显无关或质量差的标 status="dropped" 并写 reason。
只输出 JSON：{"summary":"综合结论（中文，3–5 句）","perspectives":[{"name":"课程设计","note":""},{"name":"学科专家","note":""},{"name":"学习者","note":""}],"syllabi":[{"university":"","course":"","modules":[],"url":""}],"materials":[{"type":"","title":"","source":"","url":"","needsUpload":false,"status":"kept","reason":""}]}`;

export interface CurriculumSwarmOptions {
  db: Database;
  swarm: import("../swarm/service").SwarmService;
  kernel: KernelService;
  models: ModelService;
  store: CurriculumStore;
  /** 后台轮询开关；默认开启，测试可关掉。 */
  background?: boolean;
  pollDelayMs?: number;
  now?: () => Date;
}

interface ScoutBinding {
  researchDossierId: string;
  runId: string;
}

type NormalizedMaterial = Omit<MaterialItem, "id"> & { id?: string };

function contractSummary(project: CurriculumProject): string {
  const contract = project.searchContract;
  return [
    `学习主题：${project.subject}`,
    contract.goal && `目标：${contract.goal}`,
    contract.background && `学习者基础：${contract.background}`,
    contract.constraints && `约束：${contract.constraints}`,
    contract.targetUniversities.length &&
      `优先院校：${contract.targetUniversities.join("、")}`,
    contract.materialTypes.length &&
      `材料类型：${contract.materialTypes.join("、")}`,
  ]
    .filter(Boolean)
    .join("\n")
    .slice(0, 2_000);
}

function swarmQuery(project: CurriculumProject): string {
  const contract: SearchContract = project.searchContract;
  return [
    `为「${project.subject}」搭建大学级系统课程，检索并核实权威学习材料。`,
    `1) 名校公开课程大纲（Syllabus）${
      contract.targetUniversities.length
        ? `，优先：${contract.targetUniversities.join("、")}`
        : ""
    }：课程名、院校、核心模块、课程页链接；`,
    "2) 经典教材（作者/出版社，若有合法公开全文给出链接）；3) 高质量课程视频/播放列表；4) 相关 GitHub 仓库或公开语料。",
    `学习目标：${contract.goal}`,
    contract.background && `学习者基础：${contract.background}`,
    project.intake && `开课学习者画像（检索难度与范围必须对齐；摸底为「不会」的先修要补充入门材料）：\n${intakeBrief(project.intake)}`,
    contract.constraints && `约束：${contract.constraints}`,
    contract.queries.length &&
      `参考检索式：\n- ${contract.queries.join("\n- ")}`,
    "重要：需求已在课程台全部澄清确认完毕，请不要再向用户追问澄清，直接提交结构化研究计划供放行，并展开多路真实检索。每条结论都必须附真实可访问的来源链接，不得编造。",
  ]
    .filter(Boolean)
    .join("\n")
    .slice(0, 4_000);
}

function errorText(error: unknown, max = 400): string {
  if (error instanceof ApiFailure) return text(error.message, max);
  if (error instanceof Error) return text(error.message, max);
  return text(String(error ?? ""), max);
}

function swarmStats(
  snapshot: SwarmSnapshot,
  previous: ScoutSwarmState | undefined,
  researchDossierId: string,
): ScoutSwarmState {
  const at = nowIso();
  return {
    dossierId: researchDossierId,
    runId: snapshot.run.id,
    state: snapshot.run.state,
    phase: snapshot.run.phase,
    round: snapshot.run.round,
    membersCount: snapshot.members.length,
    claimsCount: snapshot.claims.length,
    evidenceCount: snapshot.evidence.length,
    reportState: snapshot.report?.state ?? "",
    confirmedPlanVersion: previous?.confirmedPlanVersion ?? 0,
    finishRequested: previous?.finishRequested ?? false,
    startedAt: previous?.startedAt ?? snapshot.run.startedAt ?? at,
    updatedAt: at,
    error: "",
    ...(previous?.clarifyNudges !== undefined
      ? { clarifyNudges: previous.clarifyNudges }
      : {}),
    ...(previous?.lastNudgeAt ? { lastNudgeAt: previous.lastNudgeAt } : {}),
    ...(previous?.wakeCount !== undefined ? { wakeCount: previous.wakeCount } : {}),
    ...(previous?.finishedAt ? { finishedAt: previous.finishedAt } : {}),
  };
}

function reportSummary(
  report: SwarmSnapshot["report"],
): ScoutReportSummary | null {
  if (!report) return null;
  return {
    state: text(report.state, 40),
    verified: (Array.isArray(report.verified) ? report.verified : [])
      .map((item) => text(item, 300))
      .filter(Boolean)
      .slice(0, 8),
    limits: (Array.isArray(report.limits) ? report.limits : [])
      .map((item) => text(item, 300))
      .filter(Boolean)
      .slice(0, 8),
    gaps: (Array.isArray(report.gaps) ? report.gaps : [])
      .map((item) => text(item, 300))
      .filter(Boolean)
      .slice(0, 8),
  };
}

function evidenceUrls(snapshot: SwarmSnapshot): Set<string> {
  const known = new Set<string>();
  for (const evidence of snapshot.evidence) {
    const ref = text(evidence?.source?.ref, 600);
    if (isHttpUrl(ref)) known.add(ref);
  }
  for (const source of snapshot.report?.sources ?? []) {
    const url = text(source, 600);
    if (isHttpUrl(url)) known.add(url);
  }
  return known;
}

/**
 * 课程台的群研服务。
 */
export class CurriculumSwarmService {
  private readonly options: CurriculumSwarmOptions;
  private readonly pollers = new Map<string, { timer: NodeJS.Timeout }>();
  private readonly normalizing = new Set<string>();
  private readonly confirming = new Set<string>();
  private readonly now: () => Date;
  private stopped = false;

  constructor(options: CurriculumSwarmOptions) {
    if (!options?.db || !options.swarm || !options.kernel || !options.models || !options.store)
      throw new ApiFailure(
        "CURRICULUM_SWARM_NOT_CONFIGURED",
        503,
        "群研依赖未注入，课程台暂时无法派研。",
      );
    this.options = options;
    this.now = options.now ?? (() => new Date());
  }

  private async readBinding(
    accountId: string,
    dossierId: string,
  ): Promise<ScoutBinding | null> {
    return this.options.db.withAccountSnapshot(accountId, async (client) => {
      const row = (
        await client.query(
          `select research_dossier_id,run_id from curriculum_scout_binding
            where account_id=$1 and curriculum_dossier_id=$2
            order by created_at desc limit 1`,
          [accountId, dossierId],
        )
      ).rows[0];
      if (!row) return null;
      return {
        researchDossierId: String(row.research_dossier_id),
        runId: String(row.run_id),
      };
    });
  }

  private async latestKernelAction(
    accountId: string,
    runId: string,
  ): Promise<string> {
    return this.options.db.withAccountSnapshot(accountId, async (client) => {
      const row = (
        await client.query(
          `select action from event
            where account_id=$1 and run_id=$2
            order by seq desc limit 1`,
          [accountId, runId],
        )
      ).rows[0];
      return text(row?.action, 80);
    });
  }

  private projectFrom(project: CurriculumProject): CurriculumPublicView {
    return toPublicView(project);
  }

  private async snapshotOf(
    accountId: string,
    runId: string,
  ): Promise<SwarmSnapshot | null> {
    try {
      return await this.options.swarm.snapshot(accountId, runId);
    } catch {
      return null;
    }
  }

  /**
   * 启动或取回当前委托。已有活跃 run 时绝不重复 begin，只把真实快照投影回课程。
   */
  async startScout(
    accountId: string,
    dossierId: string,
    input: { force?: boolean } = {},
  ): Promise<CurriculumPublicView> {
    const project = await this.options.store.read(accountId, dossierId);
    if (!project.contractConfirmed)
      throw new ApiFailure(
        "CONTRACT_NOT_CONFIRMED",
        400,
        "请先在 01 确认检索契约。",
      );
    const binding = await this.readBinding(accountId, dossierId);
    const existingRunId = binding?.runId ?? project.scout?.swarm?.runId;

    if (existingRunId) {
      const snapshot = await this.snapshotOf(accountId, existingRunId);
      const active = !!snapshot && ACTIVE_STATES.has(snapshot.run.state);
      // 已有委托时默认只投影真实快照，绝不重复 begin；只有 force 且原 run 已终态才新开。
      if (!input.force || active) {
        if (snapshot) {
          const researchId =
            project.scout?.swarm?.dossierId ??
            binding?.researchDossierId ??
            snapshot.run.dossierId;
          const updated = await this.options.store.mutate(
            accountId,
            dossierId,
            (current) => {
              if (
                current.scout?.swarm?.runId &&
                current.scout.swarm.runId !== existingRunId &&
                currentIsActive(current.scout)
              )
                return;
              const stats = swarmStats(snapshot, current.scout?.swarm, researchId);
              if (!current.scout) {
                current.scout = {
                  status: "running",
                  source: "reinlab-swarm",
                  at: this.now().toISOString(),
                  summary: "",
                  error: "",
                  swarm: stats,
                };
                return;
              }
              current.scout.swarm = stats;
              if (current.scout.status !== "normalizing" && !TERMINAL_STATES.has(snapshot.run.state))
                current.scout.status = "running";
              current.scout.error = "";
            },
          );
          if (currentIsActive(updated.scout)) this.ensurePoller(accountId, dossierId);
          return this.projectFrom(updated);
        }
        const scout = project.scout;
        if (scout && (scout.status === "running" || scout.status === "normalizing"))
          this.ensurePoller(accountId, dossierId);
        return this.projectFrom(project);
      }
    }

    const subject = text(project.subject, 120) || "课程";
    const query = swarmQuery(project);
    const title = `课程群研：${subject}`;
    const intent = contractSummary(project);
    const created = await this.options.db.withAccount(accountId, async (client) => {
      const research = await createDossier(
        client,
        accountId,
        { bench: "research", kind: "topic", title, intent },
        "agent",
      );
      const run = await this.options.swarm.createRun(
        client,
        accountId,
        research.id,
        query,
      );
      await client.query(
        `insert into curriculum_scout_binding
           (account_id,curriculum_dossier_id,research_dossier_id,run_id)
         values($1,$2,$3,$4)
         on conflict (account_id,curriculum_dossier_id,run_id)
         do update set research_dossier_id=excluded.research_dossier_id,updated_at=now()`,
        [accountId, dossierId, research.id, run.runId],
      );
      return { researchId: research.id, runId: run.runId, existing: run.existing };
    });

    const startedAt = this.now().toISOString();
    const scout: ScoutState = {
      status: "running",
      source: "reinlab-swarm",
      at: startedAt,
      summary: "",
      error: "",
      swarm: {
        dossierId: created.researchId,
        runId: created.runId,
        state: "starting",
        phase: "",
        round: 0,
        membersCount: 0,
        claimsCount: 0,
        evidenceCount: 0,
        reportState: "",
        confirmedPlanVersion: 0,
        finishRequested: false,
        startedAt,
        updatedAt: startedAt,
        error: "",
      },
    };
    const saved = await this.options.store.mutate(accountId, dossierId, (current) => {
      current.scout = scout;
      current.step = Math.max(current.step, 2) as CurriculumProject["step"];
    });

    try {
      await this.options.swarm.begin(
        accountId,
        created.runId,
        query,
        created.existing,
      );
    } catch (error) {
      const message = errorText(error);
      await this.options.store
        .mutate(accountId, dossierId, (current) => {
          if (current.scout?.swarm?.runId !== created.runId) return;
          current.scout.swarm.error = message;
          current.scout.swarm.updatedAt = nowIso();
        })
        .catch(() => undefined);
      if (this.options.background !== false)
        this.ensurePoller(accountId, dossierId);
      throw error;
    }
    if (this.options.background !== false)
      this.ensurePoller(accountId, dossierId);
    return this.projectFrom(saved);
  }

  /**
   * 投影一次真实快照，必要时确认计划 / 补催 / 收尾规范化。
   */
  async pollScout(
    accountId: string,
    dossierId: string,
  ): Promise<CurriculumPublicView> {
    const project = await this.options.store.read(accountId, dossierId);
    const binding = await this.readBinding(accountId, dossierId);
    const runId = binding?.runId ?? project.scout?.swarm?.runId;
    if (!runId)
      throw new ApiFailure("NO_SWARM", 400, "尚未派出群研。");
    const researchId =
      binding?.researchDossierId ??
      project.scout?.swarm?.dossierId ??
      "";
    if (project.scout?.status === "done" && project.scout.swarm?.runId === runId) {
      this.clearPoller(accountId, dossierId);
      return this.projectFrom(project);
    }
    const snapshot = await this.snapshotOf(accountId, runId);
    if (!snapshot) {
      const failure = await this.options.store.mutate(
        accountId,
        dossierId,
        (current) => {
          if (current.scout?.swarm?.runId !== runId) return;
          current.scout.swarm = {
            ...(current.scout.swarm as ScoutSwarmState),
            error: "读取群研快照失败，稍后自动重试。",
            updatedAt: nowIso(),
          };
        },
      );
      return this.projectFrom(failure);
    }

    if (project.scout?.status === "normalizing") {
      await this.normalizeScout(accountId, dossierId, runId, snapshot);
      this.clearPoller(accountId, dossierId);
      return this.projectFrom(await this.options.store.read(accountId, dossierId));
    }

    let confirmed = project.scout?.swarm?.confirmedPlanVersion ?? 0;
    let nudges = project.scout?.swarm?.clarifyNudges ?? 0;
    let lastNudgeAt = project.scout?.swarm?.lastNudgeAt ?? "";
    let wakeCount = project.scout?.swarm?.wakeCount ?? 0;
    let error = "";
    const planVersion = snapshot.plan?.version ?? snapshot.run.planVersion;
    const awaiting = snapshot.run.state === "awaiting_confirm";
    const latestAction = await this.latestKernelAction(accountId, runId);

    // 计划确认：必须等负责人这一回合干净结束，且版本完全一致。
    if (
      awaiting &&
      planVersion > 0 &&
      planVersion !== confirmed &&
      snapshot.plan?.version === planVersion &&
      latestAction === "turn/end"
    ) {
      const lockKey = `${accountId}:${runId}:${planVersion}`;
      if (!this.confirming.has(lockKey)) {
        this.confirming.add(lockKey);
        try {
          // 进入互斥区后再读一次：上一个确认可能刚释放锁但主投影还没回写，
          // 不能凭轮询开始时的旧投影重复 confirm 同一版。
          const latest = await this.options.store.read(accountId, dossierId);
          if ((latest.scout?.swarm?.confirmedPlanVersion ?? 0) < planVersion) {
            await this.options.swarm.confirmPlan(accountId, runId, {
              planVersion,
              limits: { rounds: MIN_ROUNDS, minutes: MIN_MINUTES },
            });
            // 先落确认版本再放锁，后到的轮询据此直接跳过。
            await this.options.store.mutate(accountId, dossierId, (current) => {
              if (current.scout?.swarm)
                current.scout.swarm.confirmedPlanVersion = planVersion;
            });
          }
          confirmed = planVersion;
        } catch (failure) {
          if (
            !(failure instanceof ApiFailure) ||
            (failure.code !== "PLAN_STALE" && failure.code !== "PLAN_NOT_PENDING")
          )
            error = `确认计划失败：${errorText(failure)}`;
        } finally {
          this.confirming.delete(lockKey);
        }
      }
    }

    // clarifying 的有限补催：同样只在 turn/end 之后，且不在内核回合进行中。
    if (
      snapshot.run.state === "clarifying" &&
      planVersion === 0 &&
      nudges < CLARIFY_NUDGE_LIMIT &&
      latestAction === "turn/end"
    ) {
      const startedMs = Date.parse(
        project.scout?.swarm?.startedAt ?? snapshot.run.startedAt ?? nowIso(),
      );
      const sinceNudge = lastNudgeAt
        ? Date.now() - Date.parse(lastNudgeAt)
        : Number.POSITIVE_INFINITY;
      if (
        Number.isFinite(startedMs) &&
        Date.now() - startedMs > CLARIFY_NUDGE_AFTER_MS &&
        sinceNudge > CLARIFY_NUDGE_GAP_MS &&
        !this.options.kernel.isLive(runId)
      ) {
        try {
          await this.options.kernel.submit(accountId, runId, {
            mode: "swarm",
            prompt: NUDGE_PROMPT,
          });
          nudges += 1;
          lastNudgeAt = nowIso();
        } catch (failure) {
          error = error || `补催失败：${errorText(failure)}`;
        }
      }
    }

    // 放行后负责人空闲、还没派队员：轻推一次（只一次，不伪造进度）。
    if (
      snapshot.run.state === "running" &&
      confirmed > 0 &&
      wakeCount < 1 &&
      snapshot.members.length <= 1 &&
      snapshot.tasks.length === 0
    ) {
      const startedMs = snapshot.run.startedAt
        ? Date.parse(snapshot.run.startedAt)
        : Date.now();
      if (Date.now() - startedMs > 30_000 && latestAction === "turn/end") {
        try {
          await this.options.swarm.createPost(accountId, runId, {
            col: "question",
            text: "@lead 计划已确认放行，请立刻派出研究员队员开始第 1 轮并行检索并收集真实链接与证据。",
          });
          wakeCount += 1;
        } catch {
          // 留言失败不影响快照投影；下一轮会再次尝试一次。
        }
      }
    }

    const stats = swarmStats(snapshot, project.scout?.swarm, researchId);
    stats.confirmedPlanVersion = confirmed;
    stats.clarifyNudges = nudges;
    stats.lastNudgeAt = lastNudgeAt;
    stats.wakeCount = wakeCount;
    if (error) stats.error = error;

    const updated = await this.options.store.mutate(accountId, dossierId, (current) => {
      if (
        current.scout?.swarm?.runId &&
        current.scout.swarm.runId !== runId &&
        currentIsActive(current.scout)
      )
        return;
      // 并发轮询可能带着确认前的旧投影回来：已确认的 planVersion 只能前进，
      // 不能被后到的快照覆盖回 0，否则同一版会被重复 confirm。
      const live = current.scout?.swarm;
      const merged: ScoutSwarmState = {
        ...stats,
        confirmedPlanVersion: Math.max(
          stats.confirmedPlanVersion,
          live?.confirmedPlanVersion ?? 0,
        ),
        clarifyNudges: Math.max(stats.clarifyNudges ?? 0, live?.clarifyNudges ?? 0),
        wakeCount: Math.max(stats.wakeCount ?? 0, live?.wakeCount ?? 0),
        ...(live?.lastNudgeAt &&
        (!stats.lastNudgeAt || live.lastNudgeAt > stats.lastNudgeAt)
          ? { lastNudgeAt: live.lastNudgeAt }
          : {}),
      };
      if (!current.scout) {
        current.scout = {
          status: "running",
          source: "reinlab-swarm",
          at: this.now().toISOString(),
          summary: "",
          error: "",
          swarm: { ...merged },
        };
        return;
      }
      if (current.scout.status !== "running" && current.scout.status !== "normalizing")
        return;
      current.scout.swarm = merged;
    });

    const terminal =
      TERMINAL_STATES.has(snapshot.run.state) ||
      (snapshot.report?.state === "final" &&
        !ACTIVE_STATES.has(snapshot.run.state));
    if (!terminal) {
      if (this.options.background !== false)
        this.ensurePoller(accountId, dossierId);
      return this.projectFrom(updated);
    }

    this.clearPoller(accountId, dossierId);
    const hasEvidence = evidenceUrls(snapshot).size > 0;
    if (hasEvidence) {
      await this.normalizeScout(accountId, dossierId, runId, snapshot);
    } else {
      await this.options.store.mutate(accountId, dossierId, (current) => {
        if (current.scout?.swarm?.runId !== runId) return;
        const failed = FAILED_STATES.has(snapshot.run.state);
        current.scout.status = "error";
        current.scout.error = `${
          failed ? "群研以失败状态结束" : "群研尚未产出带真实链接的证据"
        }（runId=${runId}；证据 ${snapshot.evidence.length} 条、结论 ${
          snapshot.claims.length
        } 条），未生成任何材料，未编造链接。`;
        current.scout.swarm = {
          ...(current.scout.swarm as ScoutSwarmState),
          state: snapshot.run.state,
          updatedAt: nowIso(),
          error: current.scout.error,
        };
      });
    }
    return this.projectFrom(await this.options.store.read(accountId, dossierId));
  }

  /**
   * 用户显式收尾：先发 finish 干预；已有真实证据就地对原 run 规范化，
   * 没有证据则继续轮询真实状态，不伪造材料池。
   */
  async finishScout(
    accountId: string,
    dossierId: string,
  ): Promise<CurriculumPublicView> {
    const project = await this.options.store.read(accountId, dossierId);
    const binding = await this.readBinding(accountId, dossierId);
    const runId = binding?.runId ?? project.scout?.swarm?.runId;
    if (!runId)
      throw new ApiFailure("NO_SWARM", 400, "尚未派出群研。");
    if (project.scout?.status === "done" && project.scout.swarm?.runId === runId)
      return this.projectFrom(project);
    const researchId =
      binding?.researchDossierId ??
      project.scout?.swarm?.dossierId ??
      "";
    let snapshot = await this.snapshotOf(accountId, runId);
    let interventionError = "";
    if (snapshot && snapshot.run.state !== "done" && !TERMINAL_STATES.has(snapshot.run.state)) {
      try {
        await this.options.swarm.createIntervention(accountId, runId, {
          kind: "finish",
          text: FINISH_TEXT,
        });
      } catch (failure) {
        interventionError = errorText(failure);
      }
      snapshot = (await this.snapshotOf(accountId, runId)) ?? snapshot;
    }
    if (!snapshot) {
      throw new ApiFailure(
        "SWARM_SNAPSHOT_FAILED",
        502,
        `读取群研快照失败（runId=${runId}），委托仍保留，可稍后重试。`,
      );
    }
    const hasEvidence = evidenceUrls(snapshot).size > 0;
    const terminal =
      TERMINAL_STATES.has(snapshot.run.state) ||
      snapshot.report?.state === "final";
    if (hasEvidence || terminal || project.scout?.status !== "running") {
      this.clearPoller(accountId, dossierId);
      await this.options.store.mutate(accountId, dossierId, (current) => {
        if (current.scout?.swarm?.runId && current.scout.swarm.runId !== runId)
          return;
        const stats = {
          ...swarmStats(snapshot, current.scout?.swarm, researchId),
          finishRequested: true,
          error: interventionError,
        };
        if (!current.scout) {
          current.scout = {
            status: "normalizing",
            source: "reinlab-swarm",
            at: this.now().toISOString(),
            summary: "",
            error: "",
            swarm: stats,
          };
          return;
        }
        current.scout.status = "normalizing";
        current.scout.error = "";
        current.scout.swarm = stats;
      });
      await this.normalizeScout(accountId, dossierId, runId, snapshot);
      return this.projectFrom(await this.options.store.read(accountId, dossierId));
    }

    const updated = await this.options.store.mutate(accountId, dossierId, (current) => {
      if (current.scout?.swarm?.runId && current.scout.swarm.runId !== runId)
        return;
      const stats = {
        ...swarmStats(snapshot, current.scout?.swarm, researchId),
        finishRequested: true,
        error: interventionError,
      };
      if (!current.scout) {
        current.scout = {
          status: "running",
          source: "reinlab-swarm",
          at: this.now().toISOString(),
          summary: "",
          error: "",
          swarm: stats,
        };
        return;
      }
      current.scout.swarm = stats;
    });
    if (this.options.background !== false)
      this.ensurePoller(accountId, dossierId);
    return this.projectFrom(updated);
  }

  /**
   * 用原 run 的 report/claims/evidence 规范化材料池。失败只改课程状态，
   * 从不新建 run；错误里始终带 runId 以便重试。
   */
  private async normalizeScout(
    accountId: string,
    dossierId: string,
    runId: string,
    snapshot: SwarmSnapshot,
  ): Promise<boolean> {
    const lockKey = `${accountId}:${dossierId}:${runId}`;
    if (this.normalizing.has(lockKey)) return false;
    this.normalizing.add(lockKey);
    try {
      const known = evidenceUrls(snapshot);
      if (!known.size) {
        await this.options.store.mutate(accountId, dossierId, (current) => {
          if (current.scout?.swarm?.runId !== runId) return;
          current.scout.status = "error";
          current.scout.error = `群研尚未产出带真实链接的证据（runId=${runId}），未生成材料，未编造链接；可稍后重试规范化。`;
        });
        return false;
      }

      const project = await this.options.store.read(accountId, dossierId);
      if (project.scout?.swarm?.runId !== runId) return false;
      if (project.scout.status === "done") return true;

      const evidenceLines = snapshot.evidence.slice(0, 120).map((item, index) => {
        const ref = text(item?.source?.ref, 600);
        const locator = isRecord(item?.locator) ? item.locator : {};
        return `${index + 1}. [${text(item?.source?.kind, 30)}] ${text(
          item?.source?.title,
          200,
        )}\n   ${isHttpUrl(ref) ? ref : "（无 URL）"}${
          locator.quote ? `\n   摘：${text(locator.quote, 300)}` : ""
        }${item?.how ? `\n   取证：${text(item.how, 160)}` : ""}`;
      });
      const claimLines = snapshot.claims
        .slice(0, 60)
        .map(
          (claim, index) =>
            `${index + 1}. [${text(claim?.status, 20)}] ${text(claim?.text, 400)}`,
        );
      const report = snapshot.report;
      const reportText = report
        ? [
            `状态：${report.state}`,
            report.answer && `回答：${text(report.answer, 4_000)}`,
            report.verified?.length &&
              `已核实：${report.verified.map((item) => text(item, 300)).join("；")}`,
            report.limits?.length &&
              `局限：${report.limits.map((item) => text(item, 300)).join("；")}`,
            report.gaps?.length &&
              `缺口：${report.gaps.map((item) => text(item, 300)).join("；")}`,
          ]
            .filter(Boolean)
            .join("\n")
        : "（群研尚未产出报告）";

      await this.options.store.mutate(accountId, dossierId, (current) => {
        if (current.scout?.swarm?.runId !== runId) return;
        current.scout.status = "normalizing";
        current.scout.error = "";
      });

      let content: Record<string, unknown>;
      try {
        const result = await this.options.models.callLLM<Record<string, unknown>>(
          accountId,
          {
            system: NORMALIZE_SYSTEM,
            json: true,
            temperature: 0.2,
            maxTokens: NORMALIZE_MAX_TOKENS,
            purpose: "scout-normalize",
            messages: [
              {
                role: "user",
                content: `学习主题：${project.subject}\n检索契约：${JSON.stringify(
                  project.searchContract,
                )}\n\n【群研报告】\n${reportText}\n\n【结论 ${
                  snapshot.claims.length
                } 条】\n${claimLines.join("\n") || "（无）"}\n\n【证据 ${
                  snapshot.evidence.length
                } 条 · 证据来源 URL 列表】\n${evidenceLines.join("\n")}`,
              },
            ],
          },
        );
        content = result.content;
      } catch (failure) {
        const message = errorText(failure, 500);
        await this.options.store.mutate(accountId, dossierId, (current) => {
          if (current.scout?.swarm?.runId !== runId) return;
          current.scout.status = "error";
          current.scout.error = `材料池规范化失败（runId=${runId}）：${message}。群研产出仍保留，可对原 run 重试规范化。`;
        });
        return false;
      }

      let dropped = 0;
      const cleanUrl = (raw: unknown): string => {
        const url = text(raw, 600);
        if (!url) return "";
        if (known.has(url)) return url;
        dropped += 1;
        return "";
      };

      const syllabi = (Array.isArray(content.syllabi) ? content.syllabi : [])
        .slice(0, 8)
        .map((entry, index) => {
          const item = isRecord(entry) ? entry : {};
          return {
            id: `S${index + 1}`,
            university: text(item.university, 80),
            course: text(item.course, 160),
            modules: stringList(item.modules, 10, 120),
            url: cleanUrl(item.url),
          };
        })
        .filter((entry) => entry.course && entry.url);

      const materials: NormalizedMaterial[] = [];
      for (const entry of (Array.isArray(content.materials) ? content.materials : []).slice(
        0,
        20,
      )) {
        const item = isRecord(entry) ? entry : {};
        const type = NORMALIZE_TYPES.has(item.type as MaterialType)
          ? (item.type as MaterialType)
          : "corpus";
        const url = cleanUrl(item.url);
        let status: MaterialStatus = ["kept", "need_upload", "dropped"].includes(
          text(item.status, 20),
        )
          ? (item.status as MaterialStatus)
          : "kept";
        const needsUpload = !!item.needsUpload || status === "need_upload";
        if (needsUpload && status === "kept") status = "need_upload";
        if (!url && !needsUpload) continue;
        const title = text(item.title, 200);
        if (!title) continue;
        materials.push({
          type,
          title,
          source: text(item.source, 160),
          url,
          needsUpload,
          status,
          reason: text(item.reason, 240),
          excerpt: "",
          uploaded: false,
        });
      }

      if (materials.length === 0) {
        await this.options.store.mutate(accountId, dossierId, (current) => {
          if (current.scout?.swarm?.runId !== runId) return;
          current.scout.status = "error";
          current.scout.error = `材料池规范化为空（runId=${runId}）：模型未产出有效材料或输出被截断。群研产出仍保留，可对原 run 重试。`;
        });
        return false;
      }

      const perspectives: ScoutPerspective[] = (
        Array.isArray(content.perspectives) ? content.perspectives : []
      )
        .slice(0, 3)
        .map((entry) => {
          const item = isRecord(entry) ? entry : {};
          return { name: text(item.name, 30), note: text(item.note, 500) };
        })
        .filter((entry) => entry.name);

      await this.options.store.mutate(accountId, dossierId, (current) => {
        if (current.scout?.swarm?.runId !== runId) return;
        if (current.scout.status === "done") return;
        const uploads = current.materials.filter((material) => material.uploaded);
        const merged: MaterialItem[] = [...uploads, ...materials].map(
          (material, index) => ({
            ...material,
            id: material.uploaded
              ? text(material.id, 40)
              : `M${String(index + 1).padStart(2, "0")}`,
          }),
        );
        const ids = new Set<string>();
        merged.forEach((material, index) => {
          if (ids.has(material.id))
            material.id = `M${String(index + 1).padStart(2, "0")}x`;
          ids.add(material.id);
        });
        current.materials = merged;
        current.syllabi = syllabi;
        current.scout = {
          ...(current.scout as ScoutState),
          status: "done",
          at: nowIso(),
          error: "",
          summary: text(content.summary, 1_200),
          perspectives,
          report: reportSummary(report),
          rawCount: snapshot.evidence.length,
          urlCount: known.size,
          droppedFabricatedUrls: dropped,
          swarm: {
            ...swarmStats(
              snapshot,
              current.scout?.swarm,
              current.scout?.swarm?.dossierId ?? snapshot.run.dossierId,
            ),
            finishedAt: nowIso(),
            error: "",
          },
        };
        current.step = Math.max(current.step, 2) as CurriculumProject["step"];
      });
      return true;
    } finally {
      this.normalizing.delete(lockKey);
    }
  }

  /** 启动时按账户/档案复核归属，为仍在运行或规范化的课程恢复观察。 */
  async recoverScouts(
    verifyOwnership: (accountId: string, dossierId: string) => Promise<boolean>,
  ): Promise<number> {
    const projects = await this.options.store.listProjects();
    let recovered = 0;
    for (const stored of projects) {
      const scout = stored.project.scout;
      if (!scout?.swarm?.runId) continue;
      if (scout.status !== "running" && scout.status !== "normalizing") continue;
      let owned = false;
      try {
        owned = await verifyOwnership(stored.accountId, stored.dossierId);
      } catch {
        owned = false;
      }
      if (!owned) continue;
      this.ensurePoller(stored.accountId, stored.dossierId);
      recovered += 1;
    }
    return recovered;
  }

  private ensurePoller(accountId: string, dossierId: string): void {
    if (this.options.background === false || this.stopped) return;
    const key = `${accountId}:${dossierId}`;
    if (this.pollers.has(key)) return;
    const tick = async (): Promise<void> => {
      if (this.stopped) return;
      try {
        const view = await this.pollScout(accountId, dossierId);
        const scout = view.scout;
        if (!scout || scout.status === "done" || scout.status === "error") {
          this.clearPoller(accountId, dossierId);
          return;
        }
      } catch {
        // 单轮失败继续；连续失败由下次真实快照/状态决定，绝不伪造收尾。
      }
      if (!this.pollers.has(key)) return;
      const next = setTimeout(() => void tick(), this.options.pollDelayMs ?? 3_000);
      next.unref?.();
      const current = this.pollers.get(key);
      if (current) current.timer = next;
    };
    const first = setTimeout(() => void tick(), 1_500);
    first.unref?.();
    this.pollers.set(key, { timer: first });
  }

  private clearPoller(accountId: string, dossierId: string): void {
    const key = `${accountId}:${dossierId}`;
    const record = this.pollers.get(key);
    if (record) clearTimeout(record.timer);
    this.pollers.delete(key);
  }

  stop(): void {
    this.stopped = true;
    for (const record of this.pollers.values()) clearTimeout(record.timer);
    this.pollers.clear();
    this.normalizing.clear();
    this.confirming.clear();
  }
}

function currentIsActive(scout: ScoutState | null | undefined): boolean {
  return scout?.status === "running" || scout?.status === "normalizing";
}

export function createCurriculumSwarm(
  options: CurriculumSwarmOptions,
): CurriculumSwarmService {
  return new CurriculumSwarmService(options);
}
