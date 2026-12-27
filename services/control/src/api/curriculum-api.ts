/**
 * 课程台浏览器接口（PRD 48 §2）。
 *
 * 这里只做入参、会话、归属校验和响应映射；课程状态与外部服务都在
 * `curriculum/`。每次 `/dossiers/:id` 读写先验证 UUID，再在
 * `database.withAccount` 内用 getDossier 核对账户、工作台和删除状态：
 * 跨账户 / 错台 404，已删除 410。写请求的 `Idempotency-Key` 交给课程服务
 * 的进程内去重。
 */
import { Hono } from "hono";
import type { Database } from "../db/database";
import { ApiFailure } from "./errors";
import type { ApiEnv } from "./context";
import { getDossier } from "../dossier/service";
import { toPublicView, type CurriculumStore } from "../curriculum/store";
import type { ModelService } from "../curriculum/models";
import type { PreviewService, TtsService, KatexAsset } from "../curriculum/media";
import type {
  ClassroomQuality,
  CurriculumGapKind,
  CurriculumNode,
  CurriculumProject,
  CurriculumPublicView,
  LessonGeneration,
  NodeLesson,
} from "../curriculum/types";
import type { AnchorService } from "../curriculum/anchors";
import type { AnatomyService } from "../curriculum/anatomy";
import type { GameService } from "../curriculum/game";
import type { BackgroundProfiler } from "../curriculum/profiler";
import { lensSpecOf } from "../curriculum/profiler";
import type { CurriculumLearningService } from "../curriculum/learning";
import {
  answerTeachBack,
  isClosedBookActive,
  startTeachBack,
} from "../curriculum/mastery";
import { completeRemediationPatch } from "../curriculum/remediation";

/** API 只依赖这些能力；测试可以注入更小的实现。 */
export interface CurriculumMediaPort {
  loadKatexAsset: (relativePath: string) => Promise<KatexAsset>;
  preview: Pick<PreviewService, "previewVideo" | "previewGithub">;
  tts: Pick<TtsService, "synthesize">;
}

export interface CurriculumSwarmPort {
  startScout: (
    accountId: string,
    dossierId: string,
    input?: { force?: boolean },
  ) => Promise<CurriculumPublicView>;
  finishScout: (
    accountId: string,
    dossierId: string,
  ) => Promise<CurriculumPublicView>;
  auditMaterials?: (
    accountId: string,
    dossierId: string,
    input?: { materialIds?: string[]; force?: boolean },
  ) => Promise<CurriculumPublicView>;
  supplementGap?: (
    accountId: string,
    dossierId: string,
    input: {
      targetId: string;
      gapKind: CurriculumGapKind;
      label?: string;
      reason?: string;
      force?: boolean;
    },
  ) => Promise<CurriculumPublicView>;
}

export interface CurriculumOpenmaicPort {
  health: () => Promise<boolean>;
  start: (
    accountId: string,
    dossierId: string,
    nodeId: string,
    lessonIdx: number,
  ) => Promise<LessonGeneration>;
  /** main.ts 不注入 models 时由 registerCurriculumApi 补挂。 */
  attachModels?: (models: ModelService) => void;
  regenerateInteractiveScene?: (
    accountId: string,
    dossierId: string,
    nodeId: string,
    lessonIdx: number,
    reason?: string,
  ) => Promise<{
    lesson: NodeLesson;
    quality: ClassroomQuality;
    project: CurriculumPublicView;
  }>;
}

export interface CurriculumApiOptions {
  store: CurriculumStore;
  models: ModelService;
  media: CurriculumMediaPort;
  openmaic: CurriculumOpenmaicPort;
  swarm: CurriculumSwarmPort;
  learning: CurriculumLearningService;
  /** 真实材料锚点抽取服务（PDF 章节 / GitHub 源码 / YouTube 字幕）。 */
  anchors?: AnchorService;
  /** Hermes 式后台静默侧写器。 */
  profiler?: BackgroundProfiler;
  /** Anatomy 等距互动原理剖面机生成器。 */
  anatomy?: AnatomyService;
  /** Game-Anything 单元实战微游戏生成器。 */
  game?: GameService;
  /** 真实服务注入；缺省用 `!!swarm`。 */
  swarmReady?: () => boolean | Promise<boolean>;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const LESSON_INDEX = /^\d{1,2}$/;

function uuid(value: string, label = "档案标识"): string {
  if (!UUID_RE.test(String(value ?? "")))
    throw new ApiFailure("CURRICULUM_ID_INVALID", 400, `${label}格式不正确。`);
  return value;
}

async function rawJson(c: any): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new ApiFailure("INVALID_INPUT", 400, "请求不是有效的 JSON。");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new ApiFailure("INVALID_INPUT", 400, "请求体必须是对象。");
  return body as Record<string, unknown>;
}

function lessonIndexOf(value: string): number {
  if (!LESSON_INDEX.test(value))
    throw new ApiFailure("LESSON_NOT_FOUND", 404, "课节序号不正确。");
  const index = Number(value);
  if (index < 1 || index > 99)
    throw new ApiFailure("LESSON_NOT_FOUND", 404, "课节序号不正确。");
  return index;
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function findNode(project: CurriculumProject, nodeId: string): CurriculumNode {
  const node = project.nodes.find((item) => item.id === nodeId);
  if (!node) throw new ApiFailure("NODE_NOT_FOUND", 404, "单元节点不存在。");
  return node;
}

function findLesson(node: CurriculumNode, index: number): NodeLesson {
  const no = String(index).padStart(2, "0");
  const lesson = node.lessons.find((item) => item.no === no);
  if (!lesson)
    throw new ApiFailure(
      "LESSON_NOT_FOUND",
      404,
      `第 ${no} 节不存在，请先规划 12 节微课。`,
    );
  return lesson;
}


export function registerCurriculumApi(
  app: Hono<ApiEnv>,
  database: Database,
  options: CurriculumApiOptions,
) {
  const { store, models, learning, openmaic } = options;
  options.openmaic.attachModels?.(options.models);

  /** 账户内可见、未删除且 bench=curriculum 的档案才算存在。 */
  const owned = async (
    accountId: string,
    dossierId: string,
  ): Promise<{ title: string }> => {
    const id = uuid(dossierId);
    return database.withAccount(accountId, async (client) => {
      const dossier = await getDossier(client, accountId, id);
      if (dossier.bench !== "curriculum" || dossier.deletion !== "none")
        throw new ApiFailure("DOSSIER_NOT_FOUND", 404, "找不到这份课程档案。");
      return { title: dossier.title };
    });
  };

  const ownedProject = async (
    accountId: string,
    dossierId: string,
  ): Promise<CurriculumProject> => {
    const { title } = await owned(accountId, dossierId);
    return store.read(accountId, dossierId, title);
  };

  const viewOf = async (
    accountId: string,
    dossierId: string,
  ): Promise<CurriculumPublicView> => {
    const project = await ownedProject(accountId, dossierId);
    const out = toPublicView(project);
    if (!out.learnerProfile.disciplineLens) {
      const lens = lensSpecOf(project);
      out.learnerProfile = {
        ...out.learnerProfile,
        disciplineLens: {
          id: lens.id,
          label: lens.label,
          shortBadge: lens.shortBadge,
          focus: lens.focus,
        },
      };
    }
    return out;
  };

  const idempotency = (c: any): string | undefined =>
    c.req.header("Idempotency-Key");

  /** 闭卷考核进行中拒绝伴学、教具与课件查阅，避免泄露讲稿/原材答案。 */
  const assertNotClosedBook = async (
    accountId: string,
    dossierId: string,
  ): Promise<void> => {
    const project = await store.read(accountId, dossierId);
    if (isClosedBookActive(project))
      throw new ApiFailure(
        "CLOSED_BOOK_ACTIVE",
        403,
        "闭卷考核进行中，已暂时屏蔽伴学、教具与课件查阅。",
      );
  };

  // ── 健康与模型 ────────────────────────────────────────────────────────
  app.get("/v1/curriculum/health", async (c) => {
    const accountId = c.get("accountId");
    const health = await models.getHealth(accountId);
    const [openmaicReady, swarmReady] = await Promise.all([
      openmaic.health().catch(() => false),
      options.swarmReady
        ? Promise.resolve(options.swarmReady()).catch(() => false)
        : !!options.swarm,
    ]);
    return c.json({
      models: health.models,
      modelId: health.modelId,
      model: health.model,
      provider: health.provider,
      providerLabel: health.providerLabel,
      pricing: health.pricing,
      deepseekReady: health.deepseekReady,
      deepseekConfigured: health.deepseekConfigured,
      magpieReady: health.magpieReady,
      swarmReady,
      openmaicReady,
      spentCny: health.spentCny,
      budgetCny: health.budgetCny,
      reservedCny: health.reservedCny,
      remainingCny: health.remainingCny,
      usageKnown: health.usageKnown,
      unknownCalls: health.unknownCalls,
      estUnknownCny: health.estUnknownCny,
      calls: health.calls,
      promptTokens: health.promptTokens,
      completionTokens: health.completionTokens,
      exhausted: health.exhausted,
    });
  });

  app.put("/v1/curriculum/model", async (c) => {
    const body = await rawJson(c);
    const id = typeof body.id === "string" ? body.id : "";
    if (!id) throw new ApiFailure("INVALID_INPUT", 400, "需要指定模型 id。");
    return c.json(await models.selectModel(c.get("accountId"), id));
  });

  // ── 01 立项 ───────────────────────────────────────────────────────────
  app.get("/v1/curriculum/dossiers/:id", async (c) => {
    const accountId = c.get("accountId");
    const dossierId = uuid(c.req.param("id"));
    return c.json({ project: await viewOf(accountId, dossierId) });
  });

  app.post("/v1/curriculum/dossiers/:id/clarify", async (c) => {
    const accountId = c.get("accountId");
    const dossierId = uuid(c.req.param("id"));
    await owned(accountId, dossierId);
    const body = await rawJson(c);
    return c.json(
      await learning.clarify(
        accountId,
        dossierId,
        body.message,
        idempotency(c),
        body.entryMode,
        body.cognitive,
      ),
    );
  });

  app.put("/v1/curriculum/dossiers/:id/contract", async (c) => {
    const accountId = c.get("accountId");
    const dossierId = uuid(c.req.param("id"));
    await owned(accountId, dossierId);
    const body = await rawJson(c);
    return c.json(
      await learning.saveContract(accountId, dossierId, body, idempotency(c)),
    );
  });

  // ── 02 取证 ───────────────────────────────────────────────────────────
  app.post("/v1/curriculum/dossiers/:id/scout", async (c) => {
    const accountId = c.get("accountId");
    const dossierId = uuid(c.req.param("id"));
    await owned(accountId, dossierId);
    const body = await c.req.json().catch(() => ({}));
    const force =
      typeof body === "object" && body !== null && !Array.isArray(body)
        ? !!(body as Record<string, unknown>).force
        : false;
    return c.json({
      ok: true,
      project: await options.swarm.startScout(accountId, dossierId, { force }),
    });
  });

  app.post("/v1/curriculum/dossiers/:id/scout/finish", async (c) => {
    const accountId = c.get("accountId");
    const dossierId = uuid(c.req.param("id"));
    await owned(accountId, dossierId);
    return c.json({
      ok: true,
      project: await options.swarm.finishScout(accountId, dossierId),
    });
  });

  app.post("/v1/curriculum/dossiers/:id/scout/audit", async (c) => {
    const accountId = c.get("accountId");
    const dossierId = uuid(c.req.param("id"));
    await owned(accountId, dossierId);
    if (!options.swarm.auditMaterials)
      throw new ApiFailure("CURRICULUM_SWARM_NOT_CONFIGURED", 503, "当前服务未开启材料复检。");
    const body = await c.req.json().catch(() => ({}));
    const rec =
      typeof body === "object" && body !== null && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    const materialIds = Array.isArray(rec.materialIds)
      ? rec.materialIds.map((x) => String(x ?? "").trim()).filter(Boolean).slice(0, 16)
      : undefined;
    return c.json({
      ok: true,
      project: await options.swarm.auditMaterials(accountId, dossierId, {
        ...(materialIds?.length ? { materialIds } : {}),
        force: rec.force === true,
      }),
    });
  });

  const GAP_KINDS = new Set<CurriculumGapKind>([
    "missing_prereq",
    "missing_pdf",
    "missing_code",
    "missing_exam",
    "missing_video",
  ]);
  app.post("/v1/curriculum/dossiers/:id/scout/supplement", async (c) => {
    const accountId = c.get("accountId");
    const dossierId = uuid(c.req.param("id"));
    await owned(accountId, dossierId);
    if (!options.swarm.supplementGap)
      throw new ApiFailure("CURRICULUM_SWARM_NOT_CONFIGURED", 503, "当前服务未开启缺口补件。");
    const body = await rawJson(c);
    const targetId = typeof body.targetId === "string" ? body.targetId.trim() : "";
    const gapKindRaw = typeof body.gapKind === "string" ? body.gapKind.trim() : "";
    if (!targetId)
      throw new ApiFailure("INVALID_INPUT", 400, "缺少补件目标 targetId。");
    if (!GAP_KINDS.has(gapKindRaw as CurriculumGapKind))
      throw new ApiFailure(
        "INVALID_INPUT",
        400,
        "gapKind 必须是 missing_prereq / missing_pdf / missing_code / missing_exam / missing_video 之一。",
      );
    return c.json({
      ok: true,
      project: await options.swarm.supplementGap(accountId, dossierId, {
        targetId,
        gapKind: gapKindRaw as CurriculumGapKind,
        ...(typeof body.label === "string" ? { label: body.label } : {}),
        ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
        force: body.force === true,
      }),
    });
  });

  app.patch(
    "/v1/curriculum/dossiers/:id/materials/:matId",
    async (c) => {
      const accountId = c.get("accountId");
      const dossierId = uuid(c.req.param("id"));
      await owned(accountId, dossierId);
      const body = await rawJson(c);
      return c.json(
        await learning.patchMaterial(
          accountId,
          dossierId,
          c.req.param("matId"),
          body.status,
          idempotency(c),
        ),
      );
    },
  );

  app.post(
    "/v1/curriculum/dossiers/:id/materials/upload",
    async (c) => {
      const accountId = c.get("accountId");
      const dossierId = uuid(c.req.param("id"));
      await owned(accountId, dossierId);
      const body = await rawJson(c);
      return c.json(
        await learning.uploadMaterial(
          accountId,
          dossierId,
          body,
          idempotency(c),
        ),
      );
    },
  );

  app.post(
    "/v1/curriculum/dossiers/:id/materials/ingest",
    async (c) => {
      const accountId = c.get("accountId");
      const dossierId = uuid(c.req.param("id"));
      await owned(accountId, dossierId);
      const body = await rawJson(c);
      return c.json(
        await learning.ingestSource(
          accountId,
          dossierId,
          body,
          idempotency(c),
        ),
      );
    },
  );

  app.post(
    "/v1/curriculum/dossiers/:id/materials/analyze",
    async (c) => {
      const accountId = c.get("accountId");
      const dossierId = uuid(c.req.param("id"));
      await owned(accountId, dossierId);
      const body = await c.req.json().catch(() => ({}));
      const rec =
        typeof body === "object" && body !== null && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : {};
      return c.json(
        await learning.analyzeMaterials(
          accountId,
          dossierId,
          { goal: rec.goal },
          idempotency(c),
        ),
      );
    },
  );

  // ── 03 制图与微课 ─────────────────────────────────────────────────────
  app.post("/v1/curriculum/dossiers/:id/map", async (c) => {
    const accountId = c.get("accountId");
    const dossierId = uuid(c.req.param("id"));
    await owned(accountId, dossierId);
    const body = await c.req.json().catch(() => ({}));
    const confirmReset =
      typeof body === "object" &&
      body !== null &&
      !Array.isArray(body) &&
      !!(body as Record<string, unknown>).confirmReset;
    return c.json(
      await learning.buildMap(
        accountId,
        dossierId,
        { confirmReset },
        idempotency(c),
      ),
    );
  });

  app.post(
    "/v1/curriculum/dossiers/:id/nodes/:nodeId/plan-lessons",
    async (c) => {
      const accountId = c.get("accountId");
      const dossierId = uuid(c.req.param("id"));
      await owned(accountId, dossierId);
      return c.json(
        await learning.planLessons(
          accountId,
          dossierId,
          c.req.param("nodeId"),
          idempotency(c),
        ),
      );
    },
  );

  app.post(
    "/v1/curriculum/dossiers/:id/nodes/:nodeId/lessons/:idx/generate",
    async (c) => {
      const accountId = c.get("accountId");
      const dossierId = uuid(c.req.param("id"));
      const nodeId = c.req.param("nodeId");
      const index = lessonIndexOf(c.req.param("idx"));
      await owned(accountId, dossierId);
      const gen = await openmaic.start(accountId, dossierId, nodeId, index);
      const project = await store.read(accountId, dossierId);
      return c.json({ gen, project: toPublicView(project) });
    },
  );

  app.post(
    "/v1/curriculum/dossiers/:id/nodes/:nodeId/lessons/:idx/interactive/rebuild",
    async (c) => {
      const accountId = c.get("accountId");
      const dossierId = uuid(c.req.param("id"));
      const nodeId = c.req.param("nodeId");
      const index = lessonIndexOf(c.req.param("idx"));
      await owned(accountId, dossierId);
      const body = await c.req.json().catch(() => ({}));
      const record =
        typeof body === "object" && body !== null && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : {};
      const reason =
        typeof record.reason === "string"
          ? record.reason.trim().slice(0, 300)
          : undefined;
      if (!openmaic.regenerateInteractiveScene)
        throw new ApiFailure(
          "OPENMAIC_UNAVAILABLE",
          503,
          "当前 OpenMAIC 适配器不支持重建交互教具。",
        );
      const key = idempotency(c);
      const rebuild = () =>
        openmaic.regenerateInteractiveScene!(
          accountId,
          dossierId,
          nodeId,
          index,
          reason,
        );
      const result = key
        ? await store.runIdempotent(
            accountId,
            dossierId,
            `interactive-rebuild:${nodeId}:${index}`,
            key,
            rebuild,
          )
        : await rebuild();
      return c.json(result);
    },
  );

  app.get(
    "/v1/curriculum/dossiers/:id/nodes/:nodeId/lessons/:idx",
    async (c) => {
      const accountId = c.get("accountId");
      const dossierId = uuid(c.req.param("id"));
      const index = lessonIndexOf(c.req.param("idx"));
      const project = await ownedProject(accountId, dossierId);
      await assertNotClosedBook(accountId, dossierId);
      const node = findNode(project, c.req.param("nodeId"));
      return c.json({ lesson: findLesson(node, index) });
    },
  );

  app.put(
    "/v1/curriculum/dossiers/:id/nodes/:nodeId/lessons/:idx/progress",
    async (c) => {
      const accountId = c.get("accountId");
      const dossierId = uuid(c.req.param("id"));
      const index = lessonIndexOf(c.req.param("idx"));
      await owned(accountId, dossierId);
      const body = await rawJson(c);
      const result = await learning.saveLessonProgress(
        accountId,
        dossierId,
        c.req.param("nodeId"),
        index,
        { page: body.page, seen: body.seen },
        idempotency(c),
      );
      return c.json({ progress: result.progress });
    },
  );

  // ── 真实材料锚点抽取 ───────────────────────────────────────────────────
  if (options.anchors) {
    const anchorsService = options.anchors;

    app.post(
      "/v1/curriculum/dossiers/:id/nodes/:nodeId/anchors",
      async (c) => {
        const accountId = c.get("accountId");
        const dossierId = uuid(c.req.param("id"));
        await owned(accountId, dossierId);
        const body = await c.req.json().catch(() => ({}));
        const force =
          typeof body === "object" && body !== null && !Array.isArray(body)
            ? (body as Record<string, unknown>).force === true
            : false;
        const anchors = await anchorsService.extractNodeAnchors(
          accountId,
          dossierId,
          c.req.param("nodeId"),
          { force },
        );
        const project = await store.read(accountId, dossierId);
        return c.json({ anchors, project: toPublicView(project) });
      },
    );
  }

  // ── 04 伴学、侧写与监考 ───────────────────────────────────────────────
  app.post(
    "/v1/curriculum/dossiers/:id/nodes/:nodeId/tutor/threads",
    async (c) => {
      const accountId = c.get("accountId");
      const dossierId = uuid(c.req.param("id"));
      await owned(accountId, dossierId);
      const body = await c.req.json().catch(() => ({}));
      const rec =
        typeof body === "object" && body !== null && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : {};
      return c.json(
        await learning.createTutorThread(
          accountId,
          dossierId,
          c.req.param("nodeId"),
          { title: rec.title, lessonNo: rec.lessonNo },
        ),
      );
    },
  );

  app.put(
    "/v1/curriculum/dossiers/:id/nodes/:nodeId/tutor/threads/:threadId/activate",
    async (c) => {
      const accountId = c.get("accountId");
      const dossierId = uuid(c.req.param("id"));
      await owned(accountId, dossierId);
      return c.json(
        await learning.selectTutorThread(
          accountId,
          dossierId,
          c.req.param("nodeId"),
          c.req.param("threadId"),
        ),
      );
    },
  );

  app.post(
    "/v1/curriculum/dossiers/:id/nodes/:nodeId/tutor",
    async (c) => {
      const accountId = c.get("accountId");
      const dossierId = uuid(c.req.param("id"));
      await owned(accountId, dossierId);
      await assertNotClosedBook(accountId, dossierId);
      const body = await rawJson(c);
      return c.json(
        await learning.tutor(accountId, dossierId, c.req.param("nodeId"), {
          ...body,
          ...(body.opId ? {} : { opId: idempotency(c) }),
        }),
      );
    },
  );

  app.post(
    "/v1/curriculum/dossiers/:id/nodes/:nodeId/tutor/stream",
    async (c) => {
      const accountId = c.get("accountId");
      const dossierId = uuid(c.req.param("id"));
      await owned(accountId, dossierId);
      await assertNotClosedBook(accountId, dossierId);
      const body = await rawJson(c);
      const nodeId = c.req.param("nodeId");
      const opId = body.opId ? body.opId : idempotency(c);
      const encoder = new TextEncoder();

      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          let closed = false;
          const send = (event: string, data: unknown) => {
            if (closed) return;
            try {
              controller.enqueue(
                encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
              );
            } catch {
              closed = true;
            }
          };
          const heartbeat = setInterval(() => {
            if (closed) return;
            try {
              controller.enqueue(encoder.encode(": keepalive\n\n"));
            } catch {
              closed = true;
            }
          }, 8_000);
          try {
            const result = await learning.tutor(
              accountId,
              dossierId,
              nodeId,
              { ...body, ...(opId ? { opId } : {}) },
              {
                onStream: (ev) => {
                  send(ev.type, ev);
                },
              },
            );
            send("done", result);
          } catch (error) {
            const message =
              error instanceof ApiFailure
                ? error.message
                : error instanceof Error
                  ? error.message
                  : "伴学请求失败，请稍后重试。";
            send("error", { message });
          } finally {
            clearInterval(heartbeat);
            if (!closed) {
              closed = true;
              try {
                controller.close();
              } catch {
                /* ignore */
              }
            }
          }
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        },
      });
    },
  );

  app.put("/v1/curriculum/dossiers/:id/profile", async (c) => {
    const accountId = c.get("accountId");
    const dossierId = uuid(c.req.param("id"));
    await owned(accountId, dossierId);
    return c.json(
      await learning.updateProfile(
        accountId,
        dossierId,
        await rawJson(c),
        idempotency(c),
      ),
    );
  });

  if (options.profiler) {
    const profiler = options.profiler;
    app.post("/v1/curriculum/dossiers/:id/profile/distill", async (c) => {
      const accountId = c.get("accountId");
      const dossierId = uuid(c.req.param("id"));
      await owned(accountId, dossierId);
      const body = await c.req.json().catch(() => ({}));
      const force =
        typeof body === "object" && body !== null && !Array.isArray(body)
          ? (body as Record<string, unknown>).force !== false
          : true;
      return c.json(await profiler.distillNow(accountId, dossierId, { force }));
    });
  }

  if (options.anatomy) {
    const anatomy = options.anatomy;
    app.post("/v1/curriculum/dossiers/:id/nodes/:nodeId/anatomy", async (c) => {
      const accountId = c.get("accountId");
      const dossierId = uuid(c.req.param("id"));
      await owned(accountId, dossierId);
      await assertNotClosedBook(accountId, dossierId);
      const body = await rawJson(c);
      return c.json(
        await anatomy.generate(accountId, dossierId, c.req.param("nodeId"), {
          concept: typeof body.concept === "string" ? body.concept : "",
          contextText: typeof body.contextText === "string" ? body.contextText : undefined,
          turnAt: typeof body.turnAt === "string" ? body.turnAt : undefined,
          force: body.force === true,
        }),
      );
    });

    app.post("/v1/curriculum/dossiers/:id/nodes/:nodeId/anatomy/stream", async (c) => {
      const accountId = c.get("accountId");
      const dossierId = uuid(c.req.param("id"));
      await owned(accountId, dossierId);
      await assertNotClosedBook(accountId, dossierId);
      const body = await rawJson(c);
      const nodeId = c.req.param("nodeId");
      const encoder = new TextEncoder();

      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          let closed = false;
          const send = (event: string, data: unknown) => {
            if (closed) return;
            try {
              controller.enqueue(
                encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
              );
            } catch {
              closed = true;
            }
          };
          const heartbeat = setInterval(() => {
            if (closed) return;
            try {
              controller.enqueue(encoder.encode(": keepalive\n\n"));
            } catch {
              closed = true;
            }
          }, 8_000);
          try {
            const result = await anatomy.generate(
              accountId,
              dossierId,
              nodeId,
              {
                concept: typeof body.concept === "string" ? body.concept : "",
                contextText: typeof body.contextText === "string" ? body.contextText : undefined,
                turnAt: typeof body.turnAt === "string" ? body.turnAt : undefined,
                force: body.force === true,
              },
              {
                onProgress: (ev) => send("progress", ev),
              },
            );
            send("done", result);
          } catch (error) {
            const message =
              error instanceof ApiFailure
                ? error.message
                : error instanceof Error
                  ? error.message
                  : "原理剖面机生成失败，请重试。";
            send("error", { message });
          } finally {
            clearInterval(heartbeat);
            if (!closed) {
              closed = true;
              try {
                controller.close();
              } catch {
                /* ignore */
              }
            }
          }
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        },
      });
    });
  }

  if (options.game) {
    const game = options.game;
    app.post("/v1/curriculum/dossiers/:id/nodes/:nodeId/game", async (c) => {
      const accountId = c.get("accountId");
      const dossierId = uuid(c.req.param("id"));
      await owned(accountId, dossierId);
      await assertNotClosedBook(accountId, dossierId);
      const body = await rawJson(c);
      return c.json(
        await game.generate(accountId, dossierId, c.req.param("nodeId"), {
          focusConcept: typeof body.focusConcept === "string" ? body.focusConcept : undefined,
          force: body.force === true,
        }),
      );
    });

    app.post("/v1/curriculum/dossiers/:id/nodes/:nodeId/game/stream", async (c) => {
      const accountId = c.get("accountId");
      const dossierId = uuid(c.req.param("id"));
      await owned(accountId, dossierId);
      await assertNotClosedBook(accountId, dossierId);
      const body = await rawJson(c);
      const nodeId = c.req.param("nodeId");
      const encoder = new TextEncoder();

      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          let closed = false;
          const send = (event: string, data: unknown) => {
            if (closed) return;
            try {
              controller.enqueue(
                encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
              );
            } catch {
              closed = true;
            }
          };
          const heartbeat = setInterval(() => {
            if (closed) return;
            try {
              controller.enqueue(encoder.encode(": keepalive\n\n"));
            } catch {
              closed = true;
            }
          }, 8_000);
          try {
            const result = await game.generate(
              accountId,
              dossierId,
              nodeId,
              {
                focusConcept: typeof body.focusConcept === "string" ? body.focusConcept : undefined,
                force: body.force === true,
              },
              {
                onProgress: (ev) => send("progress", ev),
                signal: c.req.raw.signal,
              },
            );
            send("done", result);
          } catch (error) {
            const message =
              error instanceof ApiFailure
                ? error.message
                : error instanceof Error
                  ? error.message
                  : "实战关卡生成失败，请稍后重试。";
            send("error", { message });
          } finally {
            clearInterval(heartbeat);
            if (!closed) {
              closed = true;
              try {
                controller.close();
              } catch {
                /* ignore */
              }
            }
          }
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        },
      });
    });
  }

  app.post("/v1/curriculum/dossiers/:id/signals", async (c) => {
    const accountId = c.get("accountId");
    const dossierId = uuid(c.req.param("id"));
    await owned(accountId, dossierId);
    const body = await rawJson(c);
    return c.json(await learning.recordSignals(accountId, dossierId, body.events));
  });

  app.post("/v1/curriculum/dossiers/:id/nodes/:nodeId/nudge", async (c) => {
    const accountId = c.get("accountId");
    const dossierId = uuid(c.req.param("id"));
    await owned(accountId, dossierId);
    const body = await rawJson(c);
    return c.json(
      await learning.nudge(accountId, dossierId, c.req.param("nodeId"), {
        lessonNo: body.lessonNo,
        page: body.page,
        dwellSec: body.dwellSec,
        pageTitle: body.pageTitle,
      }),
    );
  });

  app.post("/v1/curriculum/dossiers/:id/checkpoints", async (c) => {
    const accountId = c.get("accountId");
    const dossierId = uuid(c.req.param("id"));
    await owned(accountId, dossierId);
    return c.json(
      await learning.saveCheckpoint(
        accountId,
        dossierId,
        await rawJson(c),
        idempotency(c),
      ),
    );
  });

  app.get("/v1/curriculum/dossiers/:id/transcript", async (c) => {
    const accountId = c.get("accountId");
    const dossierId = uuid(c.req.param("id"));
    await owned(accountId, dossierId);
    return c.json(await learning.getTranscript(accountId, dossierId));
  });

  app.post(
    "/v1/curriculum/dossiers/:id/nodes/:nodeId/teachback/start",
    async (c) => {
      const accountId = c.get("accountId");
      const dossierId = uuid(c.req.param("id"));
      await owned(accountId, dossierId);
      const body = recordOf(await c.req.json().catch(() => ({})));
      const patchId =
        typeof body.patchId === "string" && body.patchId.trim()
          ? body.patchId.trim().slice(0, 80)
          : undefined;
      return c.json(
        await startTeachBack({
          store,
          models,
          accountId,
          dossierId,
          nodeId: c.req.param("nodeId"),
          ...(patchId ? { patchId } : {}),
        }),
      );
    },
  );

  app.post(
    "/v1/curriculum/dossiers/:id/nodes/:nodeId/teachback/answer",
    async (c) => {
      const accountId = c.get("accountId");
      const dossierId = uuid(c.req.param("id"));
      await owned(accountId, dossierId);
      const body = await rawJson(c);
      const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
      const answer = typeof body.answer === "string" ? body.answer : "";
      return c.json(
        await answerTeachBack({
          store,
          models,
          accountId,
          dossierId,
          nodeId: c.req.param("nodeId"),
          sessionId,
          answer,
        }),
      );
    },
  );

  app.post(
    "/v1/curriculum/dossiers/:id/nodes/:nodeId/patches/:patchId/complete",
    async (c) => {
      const accountId = c.get("accountId");
      const dossierId = uuid(c.req.param("id"));
      await owned(accountId, dossierId);
      const body = await rawJson(c);
      const answer = typeof body.answer === "string" ? body.answer : "";
      return c.json(
        await completeRemediationPatch({
          store,
          models,
          accountId,
          dossierId,
          nodeId: c.req.param("nodeId"),
          patchId: c.req.param("patchId"),
          answer,
        }),
      );
    },
  );

  app.post(
    "/v1/curriculum/dossiers/:id/nodes/:nodeId/exam/generate",
    async (c) => {
      const accountId = c.get("accountId");
      const dossierId = uuid(c.req.param("id"));
      await owned(accountId, dossierId);
      const body = recordOf(await c.req.json().catch(() => ({})));
      const mode =
        body.mode === "targeted" || body.mode === "full"
          ? body.mode
          : undefined;
      const patchId =
        typeof body.patchId === "string" && body.patchId.trim()
          ? body.patchId.trim().slice(0, 80)
          : undefined;
      const dualGate = body.dualGate === true;
      return c.json(
        await learning.generateExam(
          accountId,
          dossierId,
          c.req.param("nodeId"),
          idempotency(c),
          {
            ...(mode ? { mode } : {}),
            ...(patchId ? { patchId } : {}),
            ...(dualGate ? { dualGate } : {}),
          },
        ),
      );
    },
  );

  app.post(
    "/v1/curriculum/dossiers/:id/nodes/:nodeId/exam/abandon",
    async (c) => {
      const accountId = c.get("accountId");
      const dossierId = uuid(c.req.param("id"));
      await owned(accountId, dossierId);
      return c.json(
        await learning.abandonExam(
          accountId,
          dossierId,
          c.req.param("nodeId"),
        ),
      );
    },
  );

  app.post(
    "/v1/curriculum/dossiers/:id/nodes/:nodeId/exam/submit",
    async (c) => {
      const accountId = c.get("accountId");
      const dossierId = uuid(c.req.param("id"));
      await owned(accountId, dossierId);
      const body = await rawJson(c);
      return c.json(
        await learning.submitExam(
          accountId,
          dossierId,
          c.req.param("nodeId"),
          body.answers as Record<string, unknown>,
          idempotency(c),
        ),
      );
    },
  );

  // ── 预览、TTS 与 KaTeX ────────────────────────────────────────────────
  app.get("/v1/curriculum/preview/video", async (c) =>
    c.json({ preview: await options.media.preview.previewVideo(c.req.query("url") ?? "") }),
  );

  app.get("/v1/curriculum/preview/github", async (c) =>
    c.json({
      preview: await options.media.preview.previewGithub(c.req.query("url") ?? ""),
    }),
  );

  app.post("/v1/curriculum/tts", async (c) => {
    const body = await rawJson(c);
    const result = await options.media.tts.synthesize(
      typeof body.text === "string" ? body.text : "",
      typeof body.voice === "string" ? body.voice : undefined,
      { accountId: c.get("accountId") },
    );
    return c.body(result.bytes as unknown as Uint8Array, 200, {
      "Content-Type": result.contentType,
      "Content-Length": String(result.bytes.length),
      "Cache-Control": "private, max-age=3600",
      "X-TTS-Engine": result.engine,
    });
  });

  app.on(["GET", "HEAD"], "/v1/curriculum/katex/*", async (c) => {
    const prefix = "/v1/curriculum/katex/";
    const pathname = new URL(c.req.url).pathname;
    let relative = pathname.slice(prefix.length);
    try {
      relative = decodeURIComponent(relative);
    } catch {
      throw new ApiFailure("KATEX_NOT_FOUND", 404, "找不到该 KaTeX 资源。");
    }
    const asset = await options.media.loadKatexAsset(relative);
    const headers = {
      "Content-Type": asset.contentType,
      "Cache-Control": asset.cacheControl,
      "X-Content-Type-Options": "nosniff",
    };
    return c.req.method === "HEAD"
      ? c.body(null, 200, headers)
      : c.body(asset.bytes as unknown as Uint8Array, 200, headers);
  });

  return app;
}
