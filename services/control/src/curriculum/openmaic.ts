/**
 * OpenMAIC 微课生成适配器。
 *
 * 只连本机固定 http://127.0.0.1:3000（baseUrl 仅供测试注入）。按账户/档案/
 * 单元/课号排他启动：先把「启动意图」落盘，再 POST /api/generate-classroom；
 * 拿到 jobId / pollIntervalMs 立刻回写，后台轮询进度，成功后拉取 classroom
 * 快照并校验 id / stage / scenes 再落盘。上游是否受理不明时标成 unconfirmed，
 * 不自动重投；进程重启后 recoverPollers 只为 queued/running 且归属正确的课节
 * 恢复唯一 poller，回写必须匹配原来的 jobId（有 requestKey 时也一并核对）。
 */
import { randomUUID } from "node:crypto";
import { ApiFailure } from "../api/errors";
import type { AnchorService } from "./anchors";
import type { CurriculumStore } from "./store";
import {
  ensureLearnerProfile,
  isRecord,
  nowIso,
  text,
  type ClassroomSnapshot,
  type CurriculumNode,
  type CurriculumProject,
  type LessonGeneration,
  type MaterialAnchorPack,
  type MaterialItem,
  type NodeLesson,
} from "./types";
import { intakeBrief } from "./learning";
import { buildTeachingBrief } from "./cognitive";

export const OPENMAIC_BASE_URL = "http://127.0.0.1:3000";
const DEFAULT_POLL_INTERVAL_MS = 5_000;
const MIN_POLL_INTERVAL_MS = 3_000;
const DEFAULT_INITIAL_DELAY_MS = 1_500;
const DEFAULT_MAX_MISSES = 12;
const CLASSROOM_MAX_BYTES = 8_000_000;

export interface OpenmaicResponse {
  ok: boolean;
  status: number;
  text: () => Promise<string>;
}

export type OpenmaicFetch = (
  url: string,
  init: RequestInit,
) => Promise<OpenmaicResponse>;

export interface OpenmaicServiceOptions {
  store: CurriculumStore;
  /** 可选：真实材料锚点抽取服务；缺手动书摘时自动把 PDF 教材章节 / GitHub 源码送进 OpenMAIC。 */
  anchors?: AnchorService;
  /** 仅测试注入；生产固定 127.0.0.1:3000。 */
  baseUrl?: string;
  fetch?: OpenmaicFetch;
  /** 后台轮询开关；测试可关掉，直接调 pollLesson。 */
  background?: boolean;
  initialDelayMs?: number;
  minimumPollIntervalMs?: number;
  maxPollMisses?: number;
  now?: () => Date;
}

interface PollerRecord {
  accountId: string;
  dossierId: string;
  nodeId: string;
  lessonNo: string;
  jobId: string;
  requestKey?: string;
  intervalMs: number;
  key: string;
}

interface ClassroomPayload {
  id: string;
  /** 课堂快照的类型是 string；上游给对象时取 stage.id（退回 name）。 */
  stage: string;
  scenes: unknown[];
  url: string;
}

/** 回写时发现本地已被更新的作业取代：中止本次落盘，不覆盖新版本。 */
class PollerSuperseded extends Error {}

function lessonKey(
  accountId: string,
  dossierId: string,
  nodeId: string,
  lessonNo: string,
): string {
  return `${accountId}:${dossierId}:${nodeId}:${lessonNo}`;
}

function parseJson(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function errorMessage(error: unknown, max = 400): string {
  if (error instanceof ApiFailure) return text(error.message, max);
  if (error instanceof Error) return text(error.message, max);
  return text(String(error ?? ""), max);
}

function nodeOf(project: CurriculumProject, nodeId: string): CurriculumNode {
  const node = project.nodes.find((item) => item.id === nodeId);
  if (!node)
    throw new ApiFailure("NODE_NOT_FOUND", 404, "单元节点不存在。");
  return node;
}

function lessonOf(
  project: CurriculumProject,
  nodeId: string,
  index: number,
): { node: CurriculumNode; lesson: NodeLesson } {
  const node = nodeOf(project, nodeId);
  const lessonNo = String(index).padStart(2, "0");
  const lesson = node.lessons.find((item) => item.no === lessonNo);
  if (!lesson)
    throw new ApiFailure(
      "LESSON_NOT_FOUND",
      404,
      `第 ${lessonNo} 节不存在，请先规划 12 节微课。`,
    );
  return { node, lesson };
}

function anchorMaterialIds(anchor: string | undefined): Set<string> {
  const out = new Set<string>();
  const raw = String(anchor ?? "");
  for (const m of raw.matchAll(/\b(M\d{2}[a-z]?)\b/gi)) {
    out.add(m[1].toUpperCase());
  }
  return out;
}

function fmtSecClock(sec: number): string {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const mm = Math.floor(s / 60);
  const ss = s % 60;
  return `${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
}

/** 课程台只给 OpenMAIC 保留材料与用户导入书摘的摘录，不带任何凭据；本节锚点材料优先置顶。 */
function materialExcerpts(
  node: CurriculumNode,
  materials: MaterialItem[],
  priorityIds: ReadonlySet<string> = new Set(),
): { text: string; coveredIds: Set<string> } {
  const bound = new Set(node.boundMaterials);
  const kept = materials.filter(
    (material) =>
      material.status === "kept" &&
      typeof material.excerpt === "string" &&
      material.excerpt.trim().length > 0,
  );
  const rank = (m: MaterialItem) =>
    (priorityIds.has(m.id.toUpperCase()) ? 4 : 0) + (bound.has(m.id) ? 2 : 0);
  const selected = [...kept].sort((a, b) => rank(b) - rank(a));
  const coveredIds = new Set<string>();
  const parts: string[] = [];
  for (const material of selected) {
    coveredIds.add(material.id.toUpperCase());
    parts.push(
      `【本地书摘 [${material.id}] · ${material.title}】\n${String(material.excerpt).slice(0, 5_000)}`,
    );
  }
  return { text: parts.join("\n\n").slice(0, 8_000), coveredIds };
}

/**
 * 将抽取到的真实教材/网页正文、视频字幕切片与 GitHub 源码锚点打包为 OpenMAIC pdfContent 文本。
 * 当前节 lesson.anchor 点名的 [Mxx] 置顶，确保三模态核心原文不会被 14,000 字上限截掉。
 */
function anchorExcerpts(
  pack: MaterialAnchorPack | null | undefined,
  priorityIds: ReadonlySet<string> = new Set(),
  skipMaterialIds: ReadonlySet<string> = new Set(),
): string {
  if (!pack) return "";
  const entries: Array<{ prio: number; text: string }> = [];
  const prioOf = (materialId: string | undefined, base: number) =>
    (priorityIds.has(String(materialId ?? "").toUpperCase()) ? 10 : 0) + base;

  for (const tb of (pack.textbookAnchors ?? []).slice(0, 4)) {
    if (skipMaterialIds.has(String(tb.materialId ?? "").toUpperCase())) continue;
    const pages = tb.pageRange ? ` p.${tb.pageRange[0]}-${tb.pageRange[1]}` : "";
    const sec = tb.sectionTitle ? ` · ${tb.sectionTitle}` : "";
    const body = (tb.verbatimExcerpt || "").slice(0, 3_600).trim();
    if (!body) continue;
    entries.push({
      prio: prioOf(tb.materialId, 3),
      text: `【教材/讲义锚点 [${tb.materialId}] · ${tb.sourceTitle}${sec}${pages}】\n${body}`,
    });
  }
  for (const vid of (pack.videoAnchors ?? []).slice(0, 3)) {
    if (skipMaterialIds.has(String(vid.materialId ?? "").toUpperCase())) continue;
    const snippet = (vid.transcriptSnippet || "").slice(0, 2_000).trim();
    if (!snippet) continue;
    const takeaway = vid.keyTakeaway ? `核心要点：${vid.keyTakeaway}\n` : "";
    entries.push({
      prio: prioOf(vid.materialId, 2),
      text: `【视频字幕锚点 [${vid.materialId}] · ${vid.sourceTitle} (${fmtSecClock(vid.startSec)}–${fmtSecClock(vid.endSec)})】\n${takeaway}${snippet}`,
    });
  }
  for (const rp of (pack.repoAnchors ?? []).slice(0, 2)) {
    if (skipMaterialIds.has(String(rp.materialId ?? "").toUpperCase())) continue;
    const code = (rp.verbatimCode || "").slice(0, 2_000).trim();
    if (!code) continue;
    entries.push({
      prio: prioOf(rp.materialId, 1),
      text: `【代码锚点 [${rp.materialId}] · ${rp.repo}/${rp.filePath} L${rp.lineRange[0]}-${rp.lineRange[1]}】\n${code}`,
    });
  }
  entries.sort((a, b) => b.prio - a.prio);
  return entries
    .map((e) => e.text)
    .join("\n\n")
    .slice(0, 14_000);
}

export class OpenmaicService {
  private readonly store: CurriculumStore;
  private readonly anchors?: AnchorService;
  private readonly baseUrl: string;
  private readonly fetchImpl: OpenmaicFetch;
  private readonly background: boolean;
  private readonly initialDelayMs: number;
  private readonly minimumPollIntervalMs: number;
  private readonly maxPollMisses: number;
  private readonly now: () => Date;
  private readonly pollers = new Map<string, PollerRecord>();
  private readonly starting = new Map<string, Promise<LessonGeneration>>();
  private stopped = false;

  constructor(options: OpenmaicServiceOptions) {
    if (!options?.store)
      throw new ApiFailure(
        "CURRICULUM_STORAGE_INVALID",
        503,
        "课程存储未注入。",
      );
    this.store = options.store;
    this.anchors = options.anchors;
    const base = text(options.baseUrl, 300) || OPENMAIC_BASE_URL;
    let parsed: URL;
    try {
      parsed = new URL(base);
    } catch {
      throw new ApiFailure("OPENMAIC_CONFIG_INVALID", 503, "OpenMAIC 地址不合法。");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      throw new ApiFailure("OPENMAIC_CONFIG_INVALID", 503, "OpenMAIC 地址不合法。");
    this.baseUrl = `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
    this.fetchImpl =
      options.fetch ??
      (async (url, init) => {
        const response = await fetch(url, init);
        return {
          ok: response.ok,
          status: response.status,
          text: () => response.text(),
        };
      });
    this.background = options.background !== false;
    this.initialDelayMs = Math.max(0, options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS);
    this.minimumPollIntervalMs = Math.max(
      10,
      options.minimumPollIntervalMs ?? MIN_POLL_INTERVAL_MS,
    );
    this.maxPollMisses = Math.max(1, options.maxPollMisses ?? DEFAULT_MAX_MISSES);
    this.now = options.now ?? (() => new Date());
  }

  health = async (): Promise<boolean> => {
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/api/reinlab/health`, {
        method: "GET",
        signal: AbortSignal.timeout(2_500),
      });
      if (!response.ok) return false;
      const body = parseJson(await response.text());
      return !!body && body.ok !== false;
    } catch {
      return false;
    }
  };

  /**
   * 按节排他启动。已存在 queued/running 的作业直接返回；同一进程内同一课节
   * 的并发请求共享同一个启动 promise。
   */
  async start(
    accountId: string,
    dossierId: string,
    nodeId: string,
    lessonIdx: number,
  ): Promise<LessonGeneration> {
    const no = String(lessonIdx).padStart(2, "0");
    const key = lessonKey(accountId, dossierId, nodeId, no);
    const running = this.starting.get(key);
    if (running) return running;
    const promise = this.startOnce(accountId, dossierId, nodeId, no).finally(() => {
      if (this.starting.get(key) === promise) this.starting.delete(key);
    });
    this.starting.set(key, promise);
    return promise;
  }

  private async startOnce(
    accountId: string,
    dossierId: string,
    nodeId: string,
    lessonNo: string,
  ): Promise<LessonGeneration> {
    const project = await this.store.read(accountId, dossierId);
    const { node, lesson } = lessonOf(project, nodeId, Number(lessonNo));
    if (node.status === "locked")
      throw new ApiFailure("NODE_LOCKED", 409, "该单元尚未解锁，不能生成微课。");
    if (
      (lesson.gen.status === "queued" || lesson.gen.status === "running") &&
      lesson.gen.jobId
    ) {
      this.ensurePoller(accountId, dossierId, node, lesson);
      return lesson.gen;
    }
    // 有 jobId 的 unconfirmed 只观察；没有 jobId 的待核实允许用户在明确重新请求时
    // 再发起一次（后台恢复流程绝不会调用 start，因此不会自动重投）。
    if (lesson.gen.status === "unconfirmed" && lesson.gen.jobId) {
      this.ensurePoller(accountId, dossierId, node, lesson);
      return lesson.gen;
    }
    if (lesson.gen.status === "queued" || lesson.gen.status === "running")
      return lesson.gen;
    if (!lesson.requirement)
      throw new ApiFailure("NO_REQUIREMENT", 400, "该节没有 requirement。");

    const requestKey = randomUUID();
    const intentAt = nowIso();
    const intent: LessonGeneration = {
      status: "unconfirmed",
      step: "已记录启动意图",
      message: "正在提交给 OpenMAIC；若上游受理不明会保留待核实状态。",
      startedAt: intentAt,
      intentAt,
      requestKey,
    };
    await this.store.mutate(accountId, dossierId, (current) => {
      const target = lessonOf(current, nodeId, Number(lessonNo));
      if (target.lesson.gen.jobId && ["queued", "running"].includes(target.lesson.gen.status))
        throw new ApiFailure("LESSON_BUSY", 409, "该节课正在生成中。");
      target.lesson.gen = { ...intent };
      target.lesson.classroom = null;
    });

    const profile = ensureLearnerProfile(project);
    const learnerNote = [
      `校准难度档：${profile.calibratedDifficulty}（目标深度：${profile.targetDepth}）`,
      profile.priorSummary ? `基础：${profile.priorSummary}` : "",
      profile.recurringBlindSpots.length
        ? `近期卡点（讲解时重点拆慢并给反例）：${profile.recurringBlindSpots.slice(-5).join("、")}`
        : "",
      project.intake ? `开课画像：${intakeBrief(project.intake).replace(/\n/g, "；")}` : "",
    ]
      .filter(Boolean)
      .join("；");
    const priorityIds = anchorMaterialIds(lesson.anchor);
    const cognitiveBrief = buildTeachingBrief(profile, "classroom");
    const payload: Record<string, unknown> = {
      requirement: `${lesson.requirement}\n\n（系列：${project.subject} · ${nodeId}《${node.title}》第 ${lesson.no}/12 节《${lesson.title}》；材料锚点：${lesson.anchor}；学习者校准：${learnerNote}）\n${cognitiveBrief}\n课堂改写要求：必须按上述认知层级重写讲解，先生活实例后概念符号、先具象再抽象，严禁本科大纲式堆砌、严禁超纲证明与未铺垫的黑话。\n要求：请优先依据 pdfContent 中给出的真实教材/讲义原文、视频讲授字幕与代码片段展开讲解，尽量复用其中的真实案例、数据与符号，并在关键定义、例题或结论旁保留 [Mxx] 材料引用标号，不要脱离参考资料泛泛而谈。`,
      enableTTS: false,
      enableImageGeneration: false,
      enableVideoGeneration: false,
    };
    const localEx = materialExcerpts(node, project.materials, priorityIds);
    const pack =
      node.anchors ??
      (this.anchors
        ? await this.anchors
            .extractNodeAnchors(accountId, dossierId, nodeId)
            .catch(() => null)
        : null);
    const anchorText = anchorExcerpts(pack, priorityIds, localEx.coveredIds);
    const anchorFirst =
      priorityIds.size > 0 &&
      ![...priorityIds].some((id) => localEx.coveredIds.has(id));
    const excerpts = (anchorFirst ? [anchorText, localEx.text] : [localEx.text, anchorText])
      .filter(Boolean)
      .join("\n\n")
      .slice(0, 14_000);
    if (excerpts) payload.pdfContent = { text: excerpts, images: [] };

    let response: OpenmaicResponse;
    let raw = "";
    try {
      response = await this.fetchImpl(`${this.baseUrl}/api/generate-classroom`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(30_000),
      });
      raw = await response.text();
    } catch (error) {
      const gen = await this.persistStartFailure(
        accountId,
        dossierId,
        nodeId,
        lessonNo,
        requestKey,
        "unconfirmed",
        `OpenMAIC 未响应，是否已受理尚不明确：${errorMessage(error)}`,
      );
      return gen;
    }

    const body = parseJson(raw);
    if (!response.ok || !body || body.success === false) {
      const detail = text(
        body?.error ?? body?.message ?? body?.details ?? raw,
        300,
      );
      const definitive = response.status >= 400 && response.status < 500;
      const gen = await this.persistStartFailure(
        accountId,
        dossierId,
        nodeId,
        lessonNo,
        requestKey,
        definitive ? "failed" : "unconfirmed",
        `OpenMAIC 返回 ${response.status}${detail ? `：${detail}` : ""}`,
      );
      if (definitive)
        throw new ApiFailure(
          "OPENMAIC_ERROR",
          response.status === 409 ? 409 : 502,
          `OpenMAIC 拒绝生成：${detail || `HTTP ${response.status}`}`,
        );
      return gen;
    }

    const jobId = text(body.jobId, 200);
    if (!jobId) {
      return this.persistStartFailure(
        accountId,
        dossierId,
        nodeId,
        lessonNo,
        requestKey,
        "unconfirmed",
        "OpenMAIC 已响应但没有返回 jobId，是否受理不明，请核实后再重试。",
      );
    }
    const intervalMs = Math.max(
      this.minimumPollIntervalMs,
      Number(body.pollIntervalMs) || DEFAULT_POLL_INTERVAL_MS,
    );
    const status = body.status === "running" ? "running" : "queued";
    let saved: LessonGeneration = {
      status,
      jobId,
      step: text(body.step, 120) || "已受理",
      message: text(body.message, 300) || "OpenMAIC 已受理，后台轮询进度。",
      progress: 0,
      pollIntervalMs: intervalMs,
      startedAt: intentAt,
      intentAt,
      requestKey,
      polledAt: nowIso(),
    };
    await this.store
      .mutate(accountId, dossierId, (current) => {
        const target = lessonOf(current, nodeId, Number(lessonNo));
        if (target.lesson.gen.requestKey !== requestKey) throw new PollerSuperseded();
        target.lesson.gen = { ...saved };
      })
      .catch((error: unknown) => {
        if (error instanceof PollerSuperseded) throw error;
        throw error;
      });
    saved = { ...saved };
    if (this.background)
      this.schedulePoller({
        accountId,
        dossierId,
        nodeId,
        lessonNo,
        jobId,
        requestKey,
        intervalMs,
        key: lessonKey(accountId, dossierId, nodeId, lessonNo),
      });
    return saved;
  }

  private async persistStartFailure(
    accountId: string,
    dossierId: string,
    nodeId: string,
    lessonNo: string,
    requestKey: string,
    status: "failed" | "unconfirmed",
    message: string,
  ): Promise<LessonGeneration> {
    let gen: LessonGeneration = {
      status,
      requestKey,
      message: text(message, 300),
      error: text(message, 500),
      intentAt: nowIso(),
      polledAt: nowIso(),
    };
    try {
      await this.store.mutate(accountId, dossierId, (current) => {
        const target = lessonOf(current, nodeId, Number(lessonNo));
        if (target.lesson.gen.requestKey !== requestKey) throw new PollerSuperseded();
        target.lesson.gen = { ...gen };
      });
    } catch (error) {
      if (error instanceof PollerSuperseded)
        return lessonOf(await this.store.read(accountId, dossierId), nodeId, Number(lessonNo)).lesson.gen;
      throw error;
    }
    return gen;
  }

  private ensurePoller(
    accountId: string,
    dossierId: string,
    node: CurriculumNode,
    lesson: NodeLesson,
  ): void {
    const jobId = lesson.gen.jobId;
    if (!jobId) return;
    const no = lesson.no;
    const key = lessonKey(accountId, dossierId, node.id, no);
    const existing = this.pollers.get(key);
    if (existing?.jobId === jobId) return;
    this.schedulePoller({
      accountId,
      dossierId,
      nodeId: node.id,
      lessonNo: no,
      jobId,
      requestKey: lesson.gen.requestKey,
      intervalMs: Math.max(
        this.minimumPollIntervalMs,
        Number(lesson.gen.pollIntervalMs) || DEFAULT_POLL_INTERVAL_MS,
      ),
      key,
    });
  }

  private schedulePoller(record: PollerRecord): void {
    if (this.stopped) return;
    const existing = this.pollers.get(record.key);
    if (existing?.jobId === record.jobId) return;
    this.pollers.set(record.key, record);
    const run = async (): Promise<void> => {
      let misses = 0;
      await this.sleep(this.initialDelayMs);
      while (!this.stopped) {
        const current = this.pollers.get(record.key);
        if (!current || current.jobId !== record.jobId) return;
        try {
          const finished = await this.pollOnce(record);
          misses = 0;
          if (finished) return;
        } catch (error) {
          misses += 1;
          const fatal =
            (error instanceof ApiFailure && error.status === 404) ||
            misses >= this.maxPollMisses;
          if (fatal) {
            await this.markPollFailure(record, errorMessage(error)).catch(() => undefined);
            return;
          }
        }
        await this.sleep(
          Math.max(this.minimumPollIntervalMs, record.intervalMs),
        );
      }
    };
    void run()
      .catch(() => undefined)
      .finally(() => {
        if (this.pollers.get(record.key)?.jobId === record.jobId)
          this.pollers.delete(record.key);
      });
  }

  /** 单次轮询；返回 true 表示作业已终态，poller 应停止。 */
  async pollLesson(
    accountId: string,
    dossierId: string,
    nodeId: string,
    lessonIdx: number,
  ): Promise<LessonGeneration> {
    const no = String(lessonIdx).padStart(2, "0");
    const project = await this.store.read(accountId, dossierId);
    const lesson = lessonOf(project, nodeId, Number(no)).lesson;
    if (!lesson.gen.jobId)
      throw new ApiFailure("NO_JOB", 400, "该节课没有可轮询的 OpenMAIC 作业。");
    const record: PollerRecord = {
      accountId,
      dossierId,
      nodeId,
      lessonNo: no,
      jobId: lesson.gen.jobId,
      requestKey: lesson.gen.requestKey,
      intervalMs: Math.max(
        this.minimumPollIntervalMs,
        Number(lesson.gen.pollIntervalMs) || DEFAULT_POLL_INTERVAL_MS,
      ),
      key: lessonKey(accountId, dossierId, nodeId, no),
    };
    await this.pollOnce(record);
    return lessonOf(await this.store.read(accountId, dossierId), nodeId, Number(no)).lesson.gen;
  }

  private async pollOnce(record: PollerRecord): Promise<boolean> {
    let response: OpenmaicResponse;
    let raw = "";
    try {
      response = await this.fetchImpl(
        `${this.baseUrl}/api/generate-classroom/${encodeURIComponent(record.jobId)}`,
        { method: "GET", signal: AbortSignal.timeout(15_000) },
      );
      raw = await response.text();
    } catch (error) {
      throw new ApiFailure(
        "OPENMAIC_UNAVAILABLE",
        502,
        `OpenMAIC 轮询失败：${errorMessage(error)}`,
      );
    }
    if (response.status === 404)
      throw new ApiFailure("OPENMAIC_JOB_NOT_FOUND", 404, "OpenMAIC 作业不存在或已失效。");
    if (!response.ok)
      throw new ApiFailure(
        "OPENMAIC_ERROR",
        502,
        `OpenMAIC 轮询返回 ${response.status}。`,
      );
    const body = parseJson(raw);
    if (!body)
      throw new ApiFailure("OPENMAIC_BAD_RESPONSE", 502, "OpenMAIC 轮询返回了非 JSON 响应。");

    const status = text(body.status, 30) || "running";
    if (status === "succeeded") {
      const result = isRecord(body.result) ? body.result : {};
      const classroomId = text(result.classroomId ?? result.id, 200);
      if (!classroomId)
        throw new ApiFailure(
          "OPENMAIC_NO_CLASSROOM",
          502,
          "OpenMAIC 任务成功但未返回 classroomId。",
        );
      const classroom = await this.fetchClassroom(classroomId, result);
      await this.applySuccess(record, body, classroom);
      return true;
    }
    if (status === "failed" || status === "cancelled") {
      await this.applyProgress(record, body, "failed");
      return true;
    }
    await this.applyProgress(record, body, status === "queued" ? "queued" : "running");
    return false;
  }

  private async fetchClassroom(
    classroomId: string,
    result: Record<string, unknown>,
  ): Promise<ClassroomPayload> {
    const response = await this.fetchImpl(
      `${this.baseUrl}/api/classroom?id=${encodeURIComponent(classroomId)}`,
      { method: "GET", signal: AbortSignal.timeout(30_000) },
    );
    const raw = await response.text();
    if (raw.length > CLASSROOM_MAX_BYTES)
      throw new ApiFailure("OPENMAIC_BAD_CLASSROOM", 502, "OpenMAIC 课堂快照过大。");
    if (!response.ok)
      throw new ApiFailure(
        "OPENMAIC_BAD_CLASSROOM",
        response.status === 404 ? 404 : 502,
        `OpenMAIC 课堂快照返回 ${response.status}。`,
      );
    const body = parseJson(raw);
    const classroom = isRecord(body?.classroom) ? body.classroom : body;
    if (!classroom)
      throw new ApiFailure("OPENMAIC_BAD_CLASSROOM", 502, "OpenMAIC 课堂快照不是合法 JSON。");
    const id = text(classroom.id, 200) || classroomId;
    const stageRaw = classroom.stage;
    const stage = isRecord(stageRaw)
      ? text(stageRaw.id, 80) || text(stageRaw.name, 80)
      : text(stageRaw, 80);
    const scenes = Array.isArray(classroom.scenes) ? classroom.scenes : [];
    if (!id || !stage || scenes.length === 0)
      throw new ApiFailure(
        "OPENMAIC_BAD_CLASSROOM",
        502,
        `OpenMAIC 课堂快照缺少 ${!id ? "id" : !stage ? "stage" : "scenes"}，未保存。`,
      );
    const resultUrl = text(result.url, 600);
    const url =
      /^https?:\/\//i.test(resultUrl)
        ? resultUrl
        : `${this.baseUrl}/classroom/${encodeURIComponent(id)}`;
    return { id, stage, scenes, url };
  }

  private async applyProgress(
    record: PollerRecord,
    body: Record<string, unknown>,
    status: "queued" | "running" | "failed",
  ): Promise<void> {
    try {
      await this.store.mutate(record.accountId, record.dossierId, (project) => {
        const target = lessonOf(project, record.nodeId, Number(record.lessonNo)).lesson;
        if (target.gen.jobId !== record.jobId) throw new PollerSuperseded();
        if (record.requestKey && target.gen.requestKey && target.gen.requestKey !== record.requestKey)
          throw new PollerSuperseded();
        target.gen = {
          ...target.gen,
          status,
          step: text(body.step, 120) || target.gen.step,
          message: text(body.message, 300) || target.gen.message,
          progress: Number(body.progress) || 0,
          scenesGenerated:
            body.scenesGenerated === undefined || body.scenesGenerated === null
              ? target.gen.scenesGenerated ?? null
              : Number(body.scenesGenerated) || 0,
          totalScenes:
            body.totalScenes === undefined || body.totalScenes === null
              ? target.gen.totalScenes ?? null
              : Number(body.totalScenes) || 0,
          polledAt: this.now().toISOString(),
          error:
            status === "failed"
              ? text(body.error, 500) || "生成失败（OpenMAIC 未给出原因）"
              : undefined,
          finishedAt: status === "failed" ? this.now().toISOString() : target.gen.finishedAt,
        };
      });
    } catch (error) {
      if (error instanceof PollerSuperseded) return;
      throw error;
    }
  }

  private async applySuccess(
    record: PollerRecord,
    body: Record<string, unknown>,
    classroom: ClassroomPayload,
  ): Promise<void> {
    const at = this.now().toISOString();
    const snapshot: ClassroomSnapshot = {
      id: classroom.id,
      stage: classroom.stage,
      scenes: classroom.scenes,
      fetchedAt: at,
      url: classroom.url,
    };
    try {
      await this.store.mutate(record.accountId, record.dossierId, (project) => {
        const target = lessonOf(project, record.nodeId, Number(record.lessonNo)).lesson;
        if (target.gen.jobId !== record.jobId) throw new PollerSuperseded();
        if (record.requestKey && target.gen.requestKey && target.gen.requestKey !== record.requestKey)
          throw new PollerSuperseded();
        // 同一快照的重复回写（重启恢复）不能清零用户已经看过的页码。
        const preserveProgress =
          target.classroom?.id === snapshot.id &&
          (target.progress.page > 0 || target.progress.seen.length > 0);
        target.classroom = snapshot;
        if (!preserveProgress) target.progress = { page: 0, seen: [], at };
        target.gen = {
          ...target.gen,
          status: "succeeded",
          step: text(body.step, 120) || "已完成",
          message: text(body.message, 300) || "微课已生成。",
          progress: 100,
          scenesGenerated:
            body.scenesGenerated === undefined || body.scenesGenerated === null
              ? classroom.scenes.length
              : Number(body.scenesGenerated) || classroom.scenes.length,
          totalScenes:
            body.totalScenes === undefined || body.totalScenes === null
              ? classroom.scenes.length
              : Number(body.totalScenes) || classroom.scenes.length,
          classroomId: classroom.id,
          finishedAt: at,
          polledAt: at,
          error: undefined,
        };
      });
    } catch (error) {
      if (error instanceof PollerSuperseded) return;
      throw error;
    }
  }

  private async markPollFailure(record: PollerRecord, message: string): Promise<void> {
    try {
      await this.store.mutate(record.accountId, record.dossierId, (project) => {
        const target = lessonOf(project, record.nodeId, Number(record.lessonNo)).lesson;
        if (target.gen.jobId !== record.jobId) throw new PollerSuperseded();
        if (record.requestKey && target.gen.requestKey && target.gen.requestKey !== record.requestKey)
          throw new PollerSuperseded();
        target.gen = {
          ...target.gen,
          status: "failed",
          error: `轮询中断：${text(message, 400)}`,
          finishedAt: this.now().toISOString(),
          polledAt: this.now().toISOString(),
        };
      });
    } catch (error) {
      if (error instanceof PollerSuperseded) return;
      throw error;
    }
  }

  /**
   * 启动时扫描 <kernelHome>/curriculum/，为 queued/running 的课节恢复唯一 poller。
   * verifyOwnership 必须复核账户与档案归属（并确认档案仍可见、未删除）。
   */
  async recoverPollers(
    verifyOwnership: (accountId: string, dossierId: string) => Promise<boolean>,
  ): Promise<number> {
    const projects = await this.store.listProjects();
    let resumed = 0;
    for (const stored of projects) {
      let owned = false;
      try {
        owned = await verifyOwnership(stored.accountId, stored.dossierId);
      } catch {
        owned = false;
      }
      if (!owned) continue;
      for (const node of stored.project.nodes) {
        for (const lesson of node.lessons) {
          if (!lesson.gen.jobId) continue;
          if (lesson.gen.status !== "queued" && lesson.gen.status !== "running")
            continue;
          const key = lessonKey(
            stored.accountId,
            stored.dossierId,
            node.id,
            lesson.no,
          );
          const existing = this.pollers.get(key);
          if (existing?.jobId === lesson.gen.jobId) continue;
          const intervalMs = Math.max(
            this.minimumPollIntervalMs,
            Number(lesson.gen.pollIntervalMs) || DEFAULT_POLL_INTERVAL_MS,
          );
          this.schedulePoller({
            accountId: stored.accountId,
            dossierId: stored.dossierId,
            nodeId: node.id,
            lessonNo: lesson.no,
            jobId: lesson.gen.jobId,
            requestKey: lesson.gen.requestKey,
            intervalMs,
            key,
          });
          resumed += 1;
        }
      }
    }
    return resumed;
  }

  /** 测试/停机：停止所有后台轮询，不再取新作业。 */
  stop(): void {
    this.stopped = true;
    this.pollers.clear();
    this.starting.clear();
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, Math.max(0, ms));
      timer.unref?.();
    });
  }
}

export function createOpenmaicService(
  options: OpenmaicServiceOptions,
): OpenmaicService {
  return new OpenmaicService(options);
}
