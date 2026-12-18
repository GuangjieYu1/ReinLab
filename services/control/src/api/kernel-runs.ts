import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { JsonValue } from "@reinlab/contracts";
import type { Hono } from "hono";
import type pg from "pg";
import { ApiFailure } from "./errors";
import { mutate, type ApiEnv } from "./context";
import type { Database } from "../db/database";
import type { KernelService } from "../kernel/service";
import { runUsage } from "../run/usage";
import { modelSettings, setRoleModel } from "../settings/service";
import { creativeToolManifest, runTurn } from "../creative/assistant-session";
import { assetIndexText, getAssetDetail } from "../creative/asset-library-store";
import { canvasPatchOf, createCreativeRun, formatCanvasContextLine, runCreativeSession, type CanvasContextInput } from "../creative/assistant-run";
import type { CreativeDocument } from "../creative/world";

const Viewing = z
  .object({
    face: z.enum(["world", "novel", "video", "plan", "spot", "field", "review"]),
    ref: z
      .object({
        kind: z.enum(["place", "person", "event", "rule", "scene", "shot", "asset", "stop", "day", "book"]),
        id: z.string().min(1).max(120),
        label: z.string().min(1).max(120),
        version: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
    mapView: z.array(z.number()).length(4).optional(),
    /** 探索台时间线（例如 16:30）。 */
    timeLabel: z.string().min(1).max(40).optional(),
  })
  .strict();

const viewingPlaceId = (viewing?: z.infer<typeof Viewing>) =>
  viewing?.ref?.kind === "place" ? viewing.ref.id : undefined;

/** 探索台 4 个面；创作台的面不在这里，保持原有说法。 */
const EXPLORE_FACE: Record<string, string> = { plan: "计划面", spot: "机位面", field: "现场面", review: "回顾面" };
const REF_KIND: Record<string, string> = {
  place: "地点", person: "人物", event: "事件", rule: "规则", scene: "场景",
  shot: "镜头", asset: "素材", stop: "停留点", day: "日期", book: "计划书",
};
/** 页面直操作注入与原始用户消息之间的分隔标记：后端拼进去，前端按它还原用户气泡。 */
export const EXPLORE_QUERY_MARKER = "\n\n[[ReinLab:用户消息]]\n";

export function viewingLine(viewing?: z.infer<typeof Viewing>): string {
  if (!viewing) return "";
  if (EXPLORE_FACE[viewing.face]) {
    const parts = [`用户正在看：${EXPLORE_FACE[viewing.face]}`];
    if (viewing.ref) {
      const kind = REF_KIND[viewing.ref.kind] ?? "对象";
      const version = viewing.ref.version ? ` · v${viewing.ref.version}` : "";
      parts.push(viewing.ref.kind === "book" && viewing.ref.label === "计划书" ? "计划书" : `${kind}「${viewing.ref.label}」${version}`);
    }
    let line = parts.join(" · ");
    if (viewing.timeLabel) line += `${viewing.ref ? "" : " "}· 时间线 ${viewing.timeLabel}`;
    if (viewing.mapView)
      line += `；地图视野 ${viewing.mapView[0].toFixed(4)},${viewing.mapView[1].toFixed(4)},z${viewing.mapView[2].toFixed(1)}`;
    return line;
  }
  const face = viewing.face === "novel" ? "小说面" : viewing.face === "video" ? "视频面" : "世界观面";
  if (!viewing.ref)
    return `作者正在看：${face}${viewing.mapView ? `；视野范围 ${viewing.mapView.map((n) => Math.round(n)).join(",")}` : ""}`;
  const kind = REF_KIND[viewing.ref.kind] ?? "素材";
  const version = viewing.ref.version ? ` · v${viewing.ref.version}` : "";
  return `作者正在看：${viewing.ref.label}（${kind}${version}）${viewing.mapView ? `；视野范围 ${viewing.mapView.map((n) => Math.round(n)).join(",")}` : ""}`;
}

/** 页面直操作摘要：连续同类合并，最多 10 行；没有就返回空串（不占上下文）。 */
export function summarizeUserOps(summaries: string[]): string {
  const merged: { text: string; n: number }[] = [];
  for (const raw of summaries) {
    const text = raw.trim();
    if (!text) continue;
    const last = merged.at(-1);
    if (last?.text === text) last.n += 1;
    else merged.push({ text, n: 1 });
  }
  const lines = merged.slice(-10).map(({ text, n }) => `- ${text}${n > 1 ? ` ×${n}` : ""}`);
  return lines.length ? `你本轮之前在页面上直接做的操作（按时间顺序）：\n${lines.join("\n")}` : "";
}

/** 探索会话的完整 query：页面操作 + 正在看 + 原始消息；有注入时用标记隔开，前端只展示原始消息。 */
export function composeExplorePrompt(input: { recentUserOps?: string; viewing?: string; query: string }): string {
  const injected = [input.recentUserOps, input.viewing].filter(Boolean).join("\n\n");
  return injected ? `${injected}${EXPLORE_QUERY_MARKER}${input.query}` : input.query;
}

/** 探索台常用命令（GET /v1/kernel/commands?bench=exploration）。 */
export function explorationCommands() {
  const cmd = (id: string, label: string, hint: string, keys: string[]) => ({
    id, kind: "tool" as const, label, hint, keys,
    params: { type: "object" as const, properties: {} },
    costCny: null,
  });
  return [
    cmd("explore:weather", "查天气", "刷新当前计划的天气与拍摄建议", ["天气", "预报", "weather"]),
    cmd("explore:book-brief", "精简计划书", "生成当天可带走的精简计划书 PDF", ["计划书", "精简", "pdf", "book"]),
    cmd("explore:book-full", "详细计划书", "生成含全部停留点细节的详细计划书 PDF", ["详细计划书", "详细", "pdf", "book"]),
    cmd("explore:light", "重算受光", "为当前停留点重算山影、楼影与见光时段", ["光线", "受光", "山影", "楼影", "light"]),
    cmd("explore:confirm", "确认整份计划", "把候选停留点全部确认，计划进入待执行", ["确认", "待执行", "confirm"]),
    cmd("explore:swarm", "群研找机位", "把当前目的地和器材交给研究台群研，深度调研可落图拍摄地点", ["群研", "调研", "机位", "找地点", "swarm"]),
    cmd("explore:pick", "助手挑片", "让助手从这次照片里挑几张并说明理由", ["挑片", "选片", "照片", "pick"]),
    cmd("explore:compare", "计划对照", "生成计划 vs 实际的拍摄对照", ["对照", "复盘", "compare"]),
    cmd("explore:travelogue", "写游记", "根据现场记录和照片写一篇游记", ["游记", "总结", "travelogue"]),
    cmd("explore:experience", "总结经验", "从照片和现场记录总结可复用的地点 / 模特经验", ["经验", "资料", "experience"]),
  ];
}

/** 读最近一次探索运行之后用户在页面上的直接操作（explore_op.actor='page'）。 */
async function recentExploreUserOps(client: pg.PoolClient, account: string, dossier: string): Promise<string> {
  try {
    const last = (
      await client.query<{ at: string | null }>(
        "select max(created_at)::text at from run where account_id=$1 and dossier_id=$2 and mode='explore'",
        [account, dossier],
      )
    ).rows[0]?.at;
    const rows = (
      await client.query<{ summary: string }>(
        `select summary from explore_op
          where account_id=$1 and dossier_id=$2 and actor='page' and undone_by is null
            and ($3::timestamptz is null or created_at > $3::timestamptz)
          order by seq desc limit 30`,
        [account, dossier, last ?? null],
      )
    ).rows;
    return summarizeUserOps(rows.map((row) => row.summary).reverse());
  } catch {
    // 读取操作记录失败不影响这一轮，正文里至少还有“正在看”。
    return "";
  }
}

async function draftPlaces(client: pg.PoolClient, account: string, dossier: string) {
  const { rows } = await client.query<{ entities: CreativeDocument["entities"] | null }>(
    "select document->'entities' as entities from creative_world where account_id=$1 and dossier_id=$2",
    [account, dossier],
  );
  return new Set(rows[0]?.entities?.filter((item) => item.kind === "place").map((item) => item.id));
}

const invalidPlace = () => new ApiFailure("PLACE_INVALID", 400, "地点无效或不存在，请选择当前档案中的地点。");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CanvasBody = z
  .object({
    face: z.enum(["world", "novel", "video", "vault"]).optional(),
    workId: z.string().min(1).max(80).nullable().optional(),
    sceneId: z.string().min(1).max(80).nullable().optional(),
    placeId: z.string().min(1).max(80).nullable().optional(),
    shotId: z.string().min(1).max(80).nullable().optional(),
    entityId: z.string().min(1).max(80).nullable().optional(),
    assetId: z.string().min(1).max(80).nullable().optional(),
    autonomyMode: z.enum(["ask", "auto"]).optional(),
  })
  .strict();

const MessageBody = z
  .object({
    query: z.string().min(1).max(4000),
    /** 48：解语花续聊时同步当前左画布。 */
    canvas: CanvasBody.optional(),
    viewing: Viewing.optional(),
    attach: z.array(z.object({ assetId: z.string().min(1).max(80), versionId: z.string().min(1).max(80) }).strict()).max(8).optional(),
    /** 1D：作者在看板虚影上点「改一下」时带上是哪条提议。 */
    about: z.object({ proposalId: z.string().uuid() }).strict().optional(),
  })
  .strict();

const Create = z
  .object({
    dossierId: z.string().uuid(),
    query: z.string().min(1).max(4000),
    chosenPaperId: z.string().max(200).optional(),
    newSession: z.boolean().optional(),
    // assist = 非研究台的最小侧边会话；explore = 探索台的旅拍规划会话；
    // swarm = 研究台群研的负责人会话（澄清阶段）。
    // creative_advisor / creative_writer：创作台的设定顾问与写作助手（1B 契约 §5.2）。
    mode: z
      .enum([
        "assist",
        "explore",
        "swarm",
        "creative_advisor",
        "creative_writer",
        "creative_director",
        "creative_companion",
      ])
      .optional(),
    /** 48：解语花当前左画布（face / workId / sceneId / placeId / shotId / entityId / assetId / autonomyMode）。 */
    canvas: CanvasBody.optional(),
    /** 写作助手要指定作品与场景。 */
    workId: z.string().uuid().optional(),
    /** 分镜导演用：这一场所在的房间。 */
    placeId: z.string().min(1).max(64).optional(),
    sceneId: z.string().min(1).max(64).optional(),
    /** 这一轮随消息带上的参考图（探索台）。 */
    refIds: z.array(z.string().min(1).max(200)).max(20).optional(),
    /** 这一轮用哪个型号；不在白名单返回 400 MODEL_NOT_ALLOWED。 */
    model: z.string().min(1).max(120).optional(),
    /** 41：作者此刻正在看什么。 */
    viewing: Viewing.optional(),
    /** 41：@ 点名的素材（最多 8 个）。 */
    attach: z.array(z.object({ assetId: z.string().min(1).max(80), versionId: z.string().min(1).max(80) }).strict()).max(8).optional(),
  })
  .strict();

export type KernelRunApiDependencies = {
  db: Database;
  /** 内核服务；只挂创作台助手时可以不传（其余模式会明确说内核没就绪）。 */
  kernel?: KernelService;
  /** 创作台的顾问 / 写作助手：跑在控制面，但沿用 run 与事件流。 */
  creative?: {
    advisor?: import("../creative/advisor").AdvisorDeps;
    writer?: import("../creative/writer").WriterDeps;
    /** 29 号：多轮会话的模型通道（带工具）。 */
    chat?: import("../creative/assistant-session").ChatDeps;
    /** download_video（契约 §14.7）。 */
    download?: import("../creative/download").DownloadDeps;
    /** DeepSeek Search / Fetch（§15.4）。 */
    web?: { baseUrl: string; apiKey: string } | null;
    /** 能看图的模型。 */
    vision?: { apiKey: string; model?: string } | null;
  };
  /** 群研的发起走这一档：建 swarm_run 而不是普通精读运行。 */
  swarm?: import("../swarm/service").SwarmService;
  /** 内核默认型号与可选型号清单（模型选择器用）。 */
  model?: string;
  models?: string[];
  /** 设置页 · 模型：有它时 models/prefs 以设置页为准。 */
  settings?: import("../settings/service").SettingsDeps;
};

/**
 * Kernel run surface: create a read run, read its state and usage, cancel it.
 * The run's events are the dossier's existing event ledger, so the read view
 * and inbox keep reading the same records.
 */
export function registerKernelRuns(
  app: Hono<ApiEnv>,
  dependencies: KernelRunApiDependencies,
) {
  const modelIds = () => (dependencies.models?.length ? dependencies.models : [dependencies.model ?? "deepseek-v4-flash"]);
  const settingsRefs = async (account: string) => {
    if (!dependencies.settings) return null;
    return dependencies.db.withAccount(account, (client) => modelSettings(client, account, dependencies.settings!));
  };
  const defaultModel = dependencies.model ?? modelIds()[0]!;
  const modelInfo = (id: string) => ({
    id,
    label: id,
    reasoning: /reason|think/i.test(id),
    tier: /pro|reason|think/i.test(id) ? "expensive" : /flash|chat|lite/i.test(id) ? "cheap" : "normal",
  });
  const CREATIVE_ROLES = new Set(["advisor", "writer", "director", "companion", "blender"]);

  const canvasContextLine = (
    client: pg.PoolClient,
    account: string,
    dossierId: string,
    canvas?: z.infer<typeof CanvasBody>,
  ): Promise<string> => formatCanvasContextLine(client, account, dossierId, canvas as CanvasContextInput | undefined);
  const assetContext = async (
    client: pg.PoolClient,
    account: string,
    dossierId: string,
    viewing?: z.infer<typeof Viewing>,
    attach?: { assetId: string; versionId: string }[],
  ): Promise<string[]> => {
    const parts: string[] = [];
    try {
      const focus = viewing?.ref?.kind === "asset" ? viewing.ref.id : null;
      parts.push(await assetIndexText(client, { dossier: dossierId, focusId: focus }));
    } catch {
      // 素材索引失败不影响这一轮
    }
    if (attach?.length) {
      const lines: string[] = ["作者点名素材："];
      const picked = attach.slice(0, 8);
      // 本轮附件里能对上档案素材的公共库引用：旧引用（正文没有 ID 首行）也靠这张表识别。
      const vaultByAsset = new Map<string, { vaultId: string; type: string }>();
      const ids = [...new Set(picked.map((item) => item.assetId).filter((id) => UUID.test(id)))];
      if (ids.length) {
        const rows = (
          await client.query<{ local_asset_id: string; vault_id: string; type: string }>(
            `select r.local_asset_id, v.id as vault_id, v.type
               from vault_ref r
               join vault_asset v on v.account_id = r.account_id and v.id = r.vault_id
              where r.account_id = $1 and r.dossier_id = $2 and r.local_asset_id = any($3::uuid[])`,
            [account, dossierId, ids],
          )
        ).rows;
        for (const row of rows) vaultByAsset.set(row.local_asset_id, { vaultId: row.vault_id, type: row.type });
      }
      for (const item of picked) {
        try {
          const detail = await getAssetDetail(client, { account, dossier: dossierId, assetId: item.assetId });
          const version =
            detail.versionList.find((entry) => entry.id === item.versionId) ??
            detail.versionList.find((entry) => entry.id === detail.current?.versionId) ??
            detail.versionList.at(-1);
          if (!version) continue;
          const body = version.body ? `：${version.body.replace(/\s+/g, ' ').slice(0, 2400)}` : version.summary ? `：${version.summary}` : "";
          const vault = vaultByAsset.get(item.assetId);
          const marker = vault ? `[公共库 ${vault.type} · vaultId=${vault.vaultId}] ` : "";
          lines.push(`- ${marker}${detail.name} v${version.n}（${detail.path}）${body}`);
        } catch {
          lines.push(`- ${item.assetId}（读不到）`);
        }
      }
      if (lines.length > 1) parts.push(lines.join("\n"));
    }
    return parts;
  };

  /** 每轮动态的看板现状，随消息送进模型；页面把它拆成单独的 system/message。 */
  const boardContext = async (client: pg.PoolClient, account: string, dossierId: string) => {
    const worldRow = (
      await client.query<{ document: { proposals?: { id: string; title: string; status?: string }[]; check?: { conflicts?: { severity?: string }[]; uncovered?: unknown[] } } }>(
        "select document from creative_world where account_id=$1 and dossier_id=$2",
        [account, dossierId],
      )
    ).rows[0];
    const doc = worldRow?.document ?? {};
    const pending = (doc.proposals ?? []).filter((item) => item.status === "pending");
    const hard = (doc.check?.conflicts ?? []).filter((item) => item.severity === "hard").length;
    const suspect = (doc.check?.conflicts ?? []).filter((item) => item.severity === "suspect").length;
    return pending.length
      ? `看板现状：待确认 ${pending.length} 条（${pending.slice(-8).map((item) => `${item.id.slice(0, 8)}「${item.title}」`).join("；")}）；最近检查：确定 ${hard} 条、疑似 ${suspect} 条、未覆盖 ${doc.check?.uncovered?.length ?? 0} 条。`
      : `看板现状：待确认里没有提议；最近检查：确定 ${hard} 条、疑似 ${suspect} 条、未覆盖 ${doc.check?.uncovered?.length ?? 0} 条。`;
  };

  app.get("/v1/kernel/models", async (c) => {
    const settings = await settingsRefs(c.get("accountId")).catch(() => null);
    if (!settings)
      return c.json({
        default: defaultModel,
        groups: [{ provider: "deepseek-official", label: "DeepSeek", models: modelIds().map(modelInfo) }],
      });
    return c.json({
      default: settings.default,
      groups: settings.providers.map((provider) => ({
        provider: provider.id,
        label: provider.label,
        models: provider.models.map((model) => ({
          id: `${provider.id}/${model.id}`,
          label: model.name,
          reasoning: model.reasoning,
          tier: model.price && (model.price.input > 4 || model.price.output > 16) ? "expensive" : /pro|reason/i.test(model.id) ? "expensive" : /flash|chat|lite/i.test(model.id) ? "cheap" : "normal",
        })),
      })),
    });
  });

  app.get("/v1/kernel/commands", (c) => {
    // 探索台有自己的命令清单；不带 bench / bench=creative 时保持原有创作台行为。
    if (c.req.query("bench") === "exploration") return c.json({ commands: explorationCommands() });
    const role = c.req.query("role") === "writer" ? "writer" : c.req.query("role") === "director" ? "director" : "advisor";
    const tools = creativeToolManifest(role).map((tool) => {
      const properties: Record<string, { type: string; title?: string; enum?: string[]; description?: string }> = {};
      for (const [key, value] of Object.entries(tool.parameters))
        properties[key] = { type: String(value.type ?? 'string'), ...(typeof value.description === 'string' ? { description: value.description } : {}) };
      return {
        id: `tool:${tool.name}`,
        kind: "tool" as const,
        label: tool.label,
        hint: tool.description.slice(0, 80),
        keys: [tool.label, tool.name],
        params: { type: "object" as const, properties, required: Object.entries(tool.parameters).filter(([, value]) => value.required).map(([key]) => key) },
        costCny: null,
      };
    });
    const workflows = [
      {
        id: "workflow:concept-art",
        label: "地点原画",
        hint: "按描述给当前地图/地点出一张原画",
        keys: ["原画", "场景", "地点", "概念美术", "地图"],
        params: { type: "object" as const, properties: { description: { type: "string", title: "描述" }, style: { type: "string", title: "风格" } }, required: ["description"] },
        costCny: 0.3,
      },
      {
        id: "workflow:paint-basemap",
        label: "重画手绘风",
        hint: "把当前架空底图重绘成手绘风",
        keys: ["手绘", "底图", "地图", "重画"],
        params: { type: "object" as const, properties: { note: { type: "string", title: "备注" } } },
        costCny: 0.3,
      },
      {
        id: "workflow:portrait",
        label: "出立绘",
        hint: "给人物出一版立绘和三视图（一次四张）",
        keys: ["立绘", "人物", "形象", "原画"],
        params: { type: "object" as const, properties: { entityId: { type: "string", title: "人物" } }, required: ["entityId"] },
        costCny: 1.2,
      },
    ].map((item) => ({ ...item, kind: "workflow" as const }));
    return c.json({ commands: [...tools, ...workflows] });
  });

  app.get("/v1/kernel/model-prefs", (c) =>
    dependencies.db.withAccount(c.get("accountId"), async (client) => {
      const bench = c.req.query("bench") ?? "creative";
      if (dependencies.settings) {
        const settings = await modelSettings(client, c.get("accountId"), dependencies.settings);
        const prefs: Record<string, string> = {};
        for (const role of settings.roles) if (role.bench === bench && role.model) prefs[role.role] = role.model;
        return c.json({ prefs });
      }
      const rows = (
        await client.query<{ role: string; model: string }>(
          "select role, model from account_model_pref where account_id=$1 and bench=$2",
          [c.get("accountId"), bench],
        )
      ).rows;
      const prefs: Record<string, string> = {};
      for (const row of rows) prefs[row.role] = row.model;
      return c.json({ prefs });
    }),
  );

  app.put("/v1/kernel/model-prefs", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { role?: unknown; model?: unknown };
    const role = typeof body.role === "string" ? body.role : "";
    const model = typeof body.model === "string" ? body.model : "";
    const bench = c.req.query("bench") ?? "creative";
    if (!CREATIVE_ROLES.has(role))
      throw new ApiFailure("ROLE_INVALID", 400, "role 只能是 advisor / writer / director / companion / blender。");
    if (dependencies.settings) {
      await dependencies.db.withAccount(c.get("accountId"), (client) =>
        setRoleModel(client, c.get("accountId"), dependencies.settings!, { bench, role, model }),
      );
      return c.json({ ok: true });
    }
    if (!modelIds().includes(model)) throw new ApiFailure("MODEL_NOT_ALLOWED", 400, "这个型号不在可用清单里。");
    await dependencies.db.withAccount(c.get("accountId"), (client) =>
      client.query(
        `insert into account_model_pref(account_id,bench,role,model,updated_at) values($1,$2,$3,$4,now())
         on conflict (account_id,bench,role) do update set model=excluded.model, updated_at=now()`,
        [c.get("accountId"), bench, role, model],
      ),
    );
    return c.json({ ok: true });
  });

  app.post("/v1/kernel/runs", async (c) => {
    const account = c.get("accountId");
    let created: string | undefined;
    let creativeMode: "creative_advisor" | "creative_writer" | "creative_director" | "creative_companion" | undefined;
    let lastInput:
      | {
          newSession?: boolean;
          mode?:
            | "assist"
            | "explore"
            | "swarm"
            | "creative_advisor"
            | "creative_writer"
            | "creative_director"
            | "creative_companion";
          model?: string;
        }
      | undefined;
    const response = await mutate(c, dependencies.db, Create, async (client, input) => {
      const dossier = (
        await client.query(
          "select id,bench from dossier where id=$1 and account_id=$2",
          [input.dossierId, account],
        )
      ).rows[0];
      if (!dossier) throw new ApiFailure("DOSSIER_NOT_FOUND", 404, "档案不存在。");
      const requestedModel = input.model;
      if (requestedModel) {
        let allowed = modelIds().includes(requestedModel);
        if (!allowed && dependencies.settings && requestedModel.includes("/")) {
          const settings = await modelSettings(client, account, dependencies.settings);
          allowed = settings.providers.some((provider) =>
            provider.models.some((model) => `${provider.id}/${model.id}` === requestedModel),
          );
        }
        if (!allowed) throw new ApiFailure("MODEL_NOT_ALLOWED", 400, "这个型号不在可用清单里。");
      }
      // 创作台的会话：建 run 行，真正回答在事务外跑（页面按 runId 订阅同一条事件流）。
      if (
        input.mode === "creative_advisor" ||
        input.mode === "creative_writer" ||
        input.mode === "creative_director" ||
        input.mode === "creative_companion"
      ) {
        const role =
          input.mode === "creative_companion"
            ? "companion"
            : input.mode === "creative_writer"
              ? "writer"
              : input.mode === "creative_director"
                ? "director"
                : "advisor";
        const placeId = input.placeId ?? (role === "director" ? viewingPlaceId(input.viewing) : undefined);
        if (role === "director" && placeId && !(await draftPlaces(client, account, input.dossierId)).has(placeId)) {
          throw invalidPlace();
        }
        // DSH 内核路径（默认）；REINLAB_CREATIVE_RUNTIME=legacy 回到控制面旧循环。
        if (process.env.REINLAB_CREATIVE_RUNTIME === "legacy" || !dependencies.kernel) {
          if (!dependencies.creative)
            throw new ApiFailure("CREATIVE_ASSISTANT_UNAVAILABLE", 503, "创作台助手尚未就绪。");
          const runId = await createCreativeRun(client, account, {
            dossierId: input.dossierId,
            mode: input.mode,
            query: input.query,
            ...(input.workId ? { workId: input.workId } : {}),
            ...(input.sceneId ? { sceneId: input.sceneId } : {}),
            ...(placeId ? { placeId } : {}),
            role,
            ...(input.canvas ? { canvas: input.canvas as CanvasContextInput } : {}),
          });
          created = runId;
          creativeMode = input.mode;
          const body = { id: runId, sessionId: null, resume: null } as unknown as JsonValue;
          return { status: 201 as const, body };
        }
        lastInput = input;
        const runId = randomUUID();
        const board = await boardContext(client, account, input.dossierId);
        const canvasLine = await canvasContextLine(client, account, input.dossierId, input.canvas);
        const viewing = viewingLine(input.viewing);
        const assetParts = await assetContext(client, account, input.dossierId, input.viewing, input.attach);
        await client.query(
          `insert into run(id,account_id,dossier_id,role_id,mode,request_id,state,budget_cny,input)
           values($1,$2,$3,'creative','creative',$4,'queued',1,$5)`,
          [
            runId,
            account,
            input.dossierId,
            randomUUID(),
            JSON.stringify({
              query: [board, ...assetParts, canvasLine || viewing, input.query].filter(Boolean).join("\n\n"),
              role,
              ...(input.workId ? { workId: input.workId } : {}),
              ...(input.sceneId ? { sceneId: input.sceneId } : {}),
              ...(placeId ? { placeId } : {}),
              ...(input.model ? { model: input.model } : {}),
              ...canvasPatchOf(input.canvas as CanvasContextInput | undefined),
            }),
          ],
        );
        created = runId;
        return { status: 201 as const, body: { id: runId } as unknown as JsonValue };
      }
      // 群研：同一个档案上只留一个没结束的运行，重连/重复点开的还是它。
      if (input.mode === "swarm") {
        if (dossier.bench !== "research")
          throw new ApiFailure("BENCH_UNSUPPORTED", 400, "只有研究档案能开群研。");
        if (!dependencies.swarm)
          throw new ApiFailure("SWARM_UNAVAILABLE", 503, "群研服务尚未就绪。");
        lastInput = input;
        const record = await dependencies.swarm.createRun(
          client,
          account,
          input.dossierId,
          input.query,
        );
        created = record.runId;
        return { status: 201, body: { id: record.runId } };
      }
      // 研究台跑精读；探索台跑旅拍规划；其它台的最小侧边会话（assist）只做档案操作。
      const mode = input.mode === "explore" ? "explore" : input.mode === "assist" ? "assist" : "read";
      if (mode === "read" && dossier.bench !== "research")
        throw new ApiFailure("BENCH_UNSUPPORTED", 400, "只有研究档案可以精读。");
      if (mode === "explore" && dossier.bench !== "exploration")
        throw new ApiFailure("BENCH_UNSUPPORTED", 400, "只有探索档案能开旅拍规划会话。");
      if (!dependencies.kernel)
        throw new ApiFailure("KERNEL_UNAVAILABLE", 503, "内核尚未就绪，这一档先用不了。");
      lastInput = input;
      const runId = randomUUID();
      // 探索台：这一轮前的页面直操作 + “正在看”送进模型；原始消息留在 displayQuery。
      const recentUserOps = mode === "explore" ? await recentExploreUserOps(client, account, input.dossierId) : "";
      const viewing = mode === "explore" ? viewingLine(input.viewing) : "";
      const query = mode === "explore" ? composeExplorePrompt({ recentUserOps, viewing, query: input.query }) : input.query;
      await client.query(
        `insert into run(id,account_id,dossier_id,role_id,mode,request_id,state,budget_cny,input)
         values($1,$2,$3,$4,$5,$6,'queued',1,$7)`,
        [
          runId,
          account,
          input.dossierId,
          input.mode === "assist" ? "bench-assist" : input.mode === "explore" ? "bench-explore" : "research-read",
          mode,
          randomUUID(),
          JSON.stringify({
            query,
            ...(mode === "explore" && query !== input.query ? { displayQuery: input.query } : {}),
            ...(input.chosenPaperId ? { chosenPaperId: input.chosenPaperId } : {}),
            ...(input.refIds ? { refIds: input.refIds } : {}),
            ...(input.model ? { model: input.model } : {}),
          }),
        ],
      );
      created = runId;
      return { status: 201, body: { id: runId } };
    });
    // The kernel starts after the run row commits; it opens its own transaction.
    if (!created) return response;
    if (creativeMode) {
      // 创作台会话跑在控制面里：一条消息一条事件，页面照常订阅 /v1/kernel/runs/:id/stream。
      // 长会话（下载/拆解）登记成活着，巡检不会把它当成中断
      const releaseLive = dependencies.kernel?.beginExternal(created);
      void runCreativeSession(
        {
          db: dependencies.db,
          ...(dependencies.creative?.advisor ? { advisor: dependencies.creative.advisor } : {}),
          ...(dependencies.creative?.writer ? { writer: dependencies.creative.writer } : {}),
          ...(dependencies.creative?.chat ? { chat: dependencies.creative.chat } : {}),
          ...(dependencies.creative?.download ? { download: dependencies.creative.download } : {}),
          ...(dependencies.creative?.web ? { web: dependencies.creative.web } : {}),
          ...(dependencies.creative?.vision ? { vision: dependencies.creative.vision } : {}),
        },
        account,
        created,
      ).catch((error) => {
        console.error(
          JSON.stringify({ code: "CREATIVE_SESSION_FAILED", message: String((error as Error)?.message ?? error).slice(0, 200) }),
        );
      })
        .finally(() => releaseLive?.());
      return response;
    }
    if (creativeMode || lastInput?.mode?.startsWith("creative_")) {
      const started = await dependencies.kernel!.submit(account, created, {
        mode: "creative" as never,
        newSession: lastInput?.newSession === true,
        ...(lastInput?.model ? { model: lastInput.model } : {}),
      });
      return c.json({ id: created, sessionId: started.sessionId, resume: started.resume }, 201);
    }
    if (lastInput?.mode === "swarm") {
      // 返回形状和精读那一档一致（`id` 是运行 id），前端不用分叉。
      const started = await dependencies.swarm!.begin(
        account,
        created,
        (lastInput as { query: string }).query,
      );
      return c.json(
        { id: created, sessionId: started.sessionId, resume: started.resume },
        201,
      );
    }
    const started = await dependencies.kernel!.submit(account, created, {
      ...(lastInput?.mode === "assist"
        ? { mode: "assist" as const }
        : lastInput?.mode === "explore"
          ? { mode: "explore" as const }
          : {}),
      newSession: lastInput?.newSession === true,
      ...(lastInput?.model ? { model: lastInput.model } : {}),
    });
    return c.json({ id: created, sessionId: started.sessionId, resume: started.resume }, 201);
  });

  app.get("/v1/kernel/dossiers/:id/runs", (c) =>
    dependencies.db.withAccountSnapshot(c.get("accountId"), async (client) => {
      const id = c.req.param("id");
      if (!z.string().uuid().safeParse(id).success)
        throw new ApiFailure("DOSSIER_NOT_FOUND", 404, "档案不存在。");
      const rows = (
        await client.query(
          `select id,mode,state,created_at,ended_at from run
           where dossier_id=$1 and account_id=$2 and role_id<>'research-clarify'
           order by created_at desc limit 20`,
          [id, c.get("accountId")],
        )
      ).rows;
      return c.json({
        runs: rows.map((row) => ({
          id: row.id,
          mode: row.mode,
          state: row.state,
          createdAt: row.created_at,
          endedAt: row.ended_at,
        })),
      });
    }),
  );

  /**
   * 运行事件的 SSE：页面订阅它代替 1 秒轮询。
   *
   * 为什么要它：DSH 内核是整步落盘（没有 token 增量），一轮常有 10–20 秒的静默；
   * 页面靠轮询既慢又看不出"还在跑"。这里把落盘的每一步事件即刻推过去，
   * 连 `step/start`、`assistant/attempt` 这类活性事件一起给，页面据此显示"正在想/正在调工具"。
   *
   * 帧格式：`data: {"seq":n,"action":"…","payload":{…}}`；
   * 另有 `{"state":"running"|"completed"|…}` 状态帧与 `{"done":true}` 收尾帧。
   */
  app.get("/v1/kernel/runs/:id/stream", (c) => {
    const account = c.get("accountId");
    const runId = c.req.param("id");
    if (!z.string().uuid().safeParse(runId).success)
      throw new ApiFailure("RUN_NOT_FOUND", 404, "运行不存在。");
    let cursor = Number(c.req.query("after") ?? 0);
    if (!Number.isFinite(cursor) || cursor < 0) cursor = 0;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        let closed = false;
        const push = (event: Record<string, unknown>) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          } catch {
            closed = true;
          }
        };
        const finish = () => {
          if (closed) return;
          closed = true;
          clearInterval(tick);
          clearInterval(beat);
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        };
        let state = "";
        let lastStateSent = "";
        const startedAt = Date.now();
        const MAX_MS = 30 * 60_000;
        let polling = false;
        const pollOnce = () => {
          if (closed || polling) return;
          polling = true;
          void (async () => {
            try {
              const live = dependencies.kernel?.isLive(runId) ?? false;
              const { events, current } = await dependencies.db.withAccountSnapshot(account, async (client) => {
                const rows = (
                  await client.query(
                    `select seq,action,payload from event
                      where account_id=$1 and run_id=$2 and seq>$3 order by seq limit 200`,
                    [account, runId, cursor],
                  )
                ).rows;
                const run = (
                  await client.query("select state from run where account_id=$1 and id=$2", [account, runId])
                ).rows[0];
                // 运行行不见了（被清理）：没有更多事件，直接收尾。
                return { events: rows, current: run ? String(run.state) : "missing" };
              });
              for (const row of events) {
                cursor = Number(row.seq);
                push({ seq: cursor, action: row.action, payload: row.payload });
              }
              // 本进程里 dsh 还在跑时，不让共享库里的外部误标 interrupted 提前掐断 SSE 流。
              const effectiveState = live && current === "interrupted" ? "running" : current;
              if (effectiveState && effectiveState !== lastStateSent) {
                lastStateSent = effectiveState;
                state = effectiveState;
                push({ state: effectiveState });
              }
              const done = !live && ["completed", "failed", "cancelled", "interrupted", "missing"].includes(state);
              if (done && !events.length) {
                push({ done: true, state });
                finish();
                return;
              }
              // 兜底：极长的一轮（或页面早走没断干净）不要一直占着连接。
              if (Date.now() - startedAt > MAX_MS) {
                push({ done: true, state: state || "timeout" });
                finish();
              }
            } catch {
              /* 下一拍再试 */
            } finally {
              polling = false;
            }
          })();
        };
        const tick = setInterval(pollOnce, 300);
        pollOnce();
        const beat = setInterval(() => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(": ping\n\n"));
          } catch {
            closed = true;
          }
        }, 15000);
        c.req.raw.signal.addEventListener("abort", finish);
      },
    });
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
        connection: "keep-alive",
      },
    });
  });

  app.post("/v1/kernel/approvals/:id/answer", async (c) => {
    const account = c.get("accountId");
    const id = c.req.param("id");
    if (!z.string().uuid().safeParse(id).success)
      throw new ApiFailure("APPROVAL_NOT_FOUND", 404, "审批不存在。");
    const body = (await c.req.json().catch(() => ({}))) as {
      candidateId?: unknown;
      candidateIds?: unknown;
      text?: unknown;
    };
    const one = typeof body.candidateId === "string" && body.candidateId !== "" ? body.candidateId : null;
    // 多选和单选同一套：多选传 candidateIds，单选传 candidateId；两个都给时都算上。
    const many = Array.isArray(body.candidateIds)
      ? body.candidateIds
          .filter((value): value is string => typeof value === "string" && value !== "")
          .map((value) => value.slice(0, 200))
          .slice(0, 20)
      : [];
    const candidateIds = [...new Set([...(one ? [one] : []), ...many])];
    const candidateId = candidateIds[0] ?? null;
    const text =
      typeof body.text === "string" && body.text.trim() !== ""
        ? body.text.trim().slice(0, 4000)
        : null;
    return dependencies.db.withAccount(account, async (client) => {
      const row = (
        await client.query(
          `select a.id,a.kind,a.state,a.effects,a.run_id,r.state run_state
             from approval a join run r on r.account_id=a.account_id and r.id=a.run_id
            where a.id=$1 and a.account_id=$2`,
          [id, account],
        )
      ).rows[0];
      if (!row) throw new ApiFailure("APPROVAL_NOT_FOUND", 404, "审批不存在。");
      if (row.state !== "pending")
        return c.json({ id, state: row.state, repeated: true });
      await client.query(
        "update approval set effects=$2 where id=$1",
        [id, JSON.stringify({ ...(row.effects ?? {}), answer: { candidateId, candidateIds, text } })],
      );
      await client.query(
        "update approval set state='approved', decided_at=now(), decided_scope='once' where id=$1",
        [id],
      );
      // 一回合里问了好几个问题：都答完才续上，一次把这一批回答交回去（和 DSH 里的体验一样）。
      // 只算这一回合提的卡（最近一回合开始之后建的），已经交回去过的不再算。
      const sinceTurn = `coalesce((select max(t.started_at) from dsh_turn t where t.run_id=$2), '-infinity'::timestamptz)`;
      const waiting = Number(
        (
          await client.query(
            `select count(*)::int n from approval
              where account_id=$1 and run_id=$2 and kind='question' and state='pending'
                and created_at >= ${sinceTurn}`,
            [account, row.run_id],
          )
        ).rows[0]?.n ?? 0,
      );
      if (waiting > 0)
        return c.json({ id, state: "approved", answer: { candidateId, candidateIds, text }, waitingFor: waiting });
      // 用户答完就按同一会话续上，把回答作为这一轮的输入送回原任务。
      if (row.run_state === "waiting") {
        const batch = (
          await client.query(
            `select id,title,effects->'answer' as answer from approval
              where account_id=$1 and run_id=$2 and kind='question' and state='approved'
                and consumed_at is null and created_at >= ${sinceTurn}
              order by created_at`,
            [account, row.run_id],
          )
        ).rows as Array<{ id: string; title: string; answer: { candidateIds?: string[]; text?: string | null } | null }>;
        const said = (answer: { candidateIds?: string[]; text?: string | null } | null) =>
          `${answer?.candidateIds?.length ? `用户选择了 ${answer.candidateIds.join("、")}。` : ""}${answer?.text ? "补充：" + answer.text : ""}`;
        const prompt =
          batch.length > 1
            ? `用户依次回答了这 ${batch.length} 个提问：\n${batch
                .map((card, index) => `${index + 1}.「${String(card.title).slice(0, 120)}」（审批 ${card.id}）${said(card.answer)}`)
                .join("\n")}\n继续原来的任务。`
            : `用户已回答这次提问（审批 ${id}）。${said({ candidateIds, text })} 继续原来的任务。`;
        await client.query("update approval set consumed_at=now() where id = any($1::uuid[])", [
          batch.length ? batch.map((card) => card.id) : [id],
        ]);
        void dependencies.kernel?.resumeAfterAnswer(account, row.run_id, prompt).catch(() => {});
      }
      return c.json({ id, state: "approved", answer: { candidateId, candidateIds, text } });
    });
  });

  app.get("/v1/kernel/runs/:id", (c) =>
    dependencies.db.withAccountSnapshot(c.get("accountId"), async (client) => {
      const id = c.req.param("id");
      if (!z.string().uuid().safeParse(id).success)
        throw new ApiFailure("RUN_NOT_FOUND", 404, "运行不存在。");
      const run = (
        await client.query(
          "select id,state,input,created_at,ended_at from run where id=$1 and account_id=$2",
          [id, c.get("accountId")],
        )
      ).rows[0];
      if (!run) throw new ApiFailure("RUN_NOT_FOUND", 404, "运行不存在。");
      const turn = (
        await client.query(
          "select session_id,state,error_code,started_at,ended_at from dsh_turn where run_id=$1 order by started_at desc limit 1",
          [id],
        )
      ).rows[0];
      const usage = await runUsage(client, id);
      return c.json({
        id: run.id,
        state: run.state,
        query: (run.input as { query?: string })?.query ?? null,
        displayQuery: (run.input as { displayQuery?: string })?.displayQuery ?? null,
        // 精读运行选好的材料：页面据此认「已经选好这篇」，不再问「想读哪篇」。
        chosenPaperId: (run.input as { chosenPaperId?: string })?.chosenPaperId ?? null,
        createdAt: run.created_at,
        endedAt: run.ended_at,
        session: turn
          ? {
              sessionId: turn.session_id,
              state: turn.state,
              errorCode: turn.error_code,
              startedAt: turn.started_at,
              endedAt: turn.ended_at,
            }
          : null,
        usage: {
          known: usage.known,
          requests: usage.requests,
          unknownRequests: usage.unknownRequests,
          knownCny: usage.knownCny,
        },
      });
    }),
  );

  /** 29 号：续一句——同一会话追加一轮（多轮上下文），回复走同一条事件流。 */
  app.post("/v1/kernel/runs/:id/messages", async (c) => {
    const account = c.get("accountId");
    const id = c.req.param("id");
    if (!z.string().uuid().safeParse(id).success) throw new ApiFailure("RUN_NOT_FOUND", 404, "运行不存在。");
    const parsed = MessageBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) throw new ApiFailure("INVALID_INPUT", 400, "请求字段不符合要求，请检查输入。");
    const kernel = process.env.REINLAB_CREATIVE_RUNTIME === "legacy" ? undefined : dependencies.kernel;
    const dossierId = await dependencies.db.withAccount(account, async (client) => {
      const run = (
        await client.query<{ mode: string; dossier_id: string; input: Record<string, unknown> }>(
          "select mode, dossier_id, input from run where account_id=$1 and id=$2 for update",
          [account, id],
        )
      ).rows[0];
      if (!run || run.mode !== "creative")
        throw new ApiFailure("RUN_NOT_FOUND", 404, "这不是创作台会话。");
      const placeId = viewingPlaceId(parsed.data.viewing);
      if (placeId && (run.input.role === "director" || run.input.creativeMode === "creative_director")) {
        const places = await draftPlaces(client, account, run.dossier_id);
        const bound = run.input.placeId;
        if (typeof bound !== "string" || !places.has(bound)) {
          if (!places.has(placeId)) throw invalidPlace();
          await client.query("update run set input = jsonb_set(input, '{placeId}', to_jsonb($3::text)) where account_id=$1 and id=$2", [
            account, id, placeId,
          ]);
        }
      }
      if (parsed.data.about)
        await client.query("update run set input = jsonb_set(input, '{about}', to_jsonb($3::text)) where account_id=$1 and id=$2", [
          account,
          id,
          parsed.data.about.proposalId,
        ]);
      if (parsed.data.canvas)
        await client.query("update run set input = input || $3::jsonb where account_id=$1 and id=$2", [
          account,
          id,
          JSON.stringify(canvasPatchOf(parsed.data.canvas as CanvasContextInput)),
        ]);
      if (kernel)
        await client.query("update run set state='running', ended_at=null where account_id=$1 and id=$2", [account, id]);
      return run.dossier_id;
    });
    // 默认走内核续聊：同一个 run 重新起一轮，沿用这条会话（和新建 run 的工具/事件形状一致）。
    if (kernel) {
      const [prompt, canvasLine, assetParts] = await dependencies.db.withAccount(account, async (client) => [
        await boardContext(client, account, dossierId),
        await canvasContextLine(client, account, dossierId, parsed.data.canvas),
        await assetContext(client, account, dossierId, parsed.data.viewing, parsed.data.attach),
      ] as const);
      const viewing = viewingLine(parsed.data.viewing);
      await kernel.submit(account, id, {
        prompt: [prompt, ...assetParts, canvasLine || viewing, parsed.data.query].filter(Boolean).join("\n\n"),
        mode: "creative" as never,
      });
      return c.json({ id, state: "running" }, 202);
    }
    void runTurn(
      {
        db: dependencies.db,
        ...(dependencies.creative?.chat ? { chat: dependencies.creative.chat } : {}),
        ...(dependencies.creative?.download ? { download: dependencies.creative.download } : {}),
        ...(dependencies.creative?.web ? { web: dependencies.creative.web } : {}),
        ...(dependencies.creative?.vision ? { vision: dependencies.creative.vision } : {}),
      },
      account,
      id,
      parsed.data.query,
    ).catch((error) => {
      console.error(
        JSON.stringify({ code: "CREATIVE_TURN_FAILED", message: String((error as Error)?.message ?? error).slice(0, 200) }),
      );
    });
    return c.json({ id, state: "running" }, 202);
  });

  app.post("/v1/kernel/runs/:id/cancel", async (c) => {
    const account = c.get("accountId");
    const id = c.req.param("id");
    if (!z.string().uuid().safeParse(id).success)
      throw new ApiFailure("RUN_NOT_FOUND", 404, "运行不存在。");
    if (!dependencies.kernel) {
      // 创作台会话没有内核子进程：直接把运行标成 cancelled。
      await dependencies.db.withAccount(account, async (client) => {
        await client.query(
          "update run set state='cancelled', ended_at=now() where account_id=$1 and id=$2 and state in ('queued','running')",
          [account, id],
        );
      });
      return c.json({ id, state: "cancelled" });
    }
    const state = await dependencies.kernel.cancel(account, id);
    return c.json({ id, state });
  });

  app.get("/v1/kernel/runs/:id/events", (c) =>
    dependencies.db.withAccountSnapshot(c.get("accountId"), async (client) => {
      const id = c.req.param("id");
      if (!z.string().uuid().safeParse(id).success)
        throw new ApiFailure("RUN_NOT_FOUND", 404, "运行不存在。");
      const after = Number(c.req.query("after") ?? 0);
      if (!Number.isSafeInteger(after) || after < 0)
        throw new ApiFailure("INVALID_CURSOR", 400, "游标无效。");
      // D6：这一条一次能回 0.8MB，前端 2.5 秒拉一次会把连接耗光。
      // 现在支持按 action 过滤 + 限制条数（默认 200，最多 1000），并且只回最必要的字段。
      const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 200) || 200, 1), 1000);
      const actions = String(c.req.query("actions") ?? "")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean)
        .slice(0, 20);
      const rows = (
        await client.query(
          `select seq,kind,action,payload,at from event
           where run_id=$1 and account_id=$2 and seq>$3
             and ($4::text[] is null or action = any($4::text[]))
           order by seq limit $5`,
          [id, c.get("accountId"), after, actions.length ? actions : null, limit + 1],
        )
      ).rows;
      return c.json({
        cursor: rows.length ? Number(rows[Math.min(rows.length, limit) - 1].seq) : after,
        hasMore: rows.length > limit,
        events: rows.slice(0, limit).map((row) => ({
          seq: Number(row.seq),
          kind: row.kind,
          action: row.action,
          payload: row.payload,
          at: row.at,
        })),
      });
    }),
  );
}
