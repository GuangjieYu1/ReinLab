import { runtimeConfiguration } from "./configuration";
import { pricingFromEnvironment } from "./budget/pricing";
import { homedir } from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import pg from "pg";
import nodeProcess from "node:process";
import { createApp, createSwarmSpendGuard, createSwarmWebToolsPolicy } from "./api/app";
import { Database } from "./db/database";
import { readLocalLoginAliases } from "./local-login";
import { mkdir, rm, statfs, writeFile } from "node:fs/promises";
import { ensureKernelAuth } from "./kernel/auth";
import { KernelService } from "./kernel/service";
import { SwarmService } from "./swarm/service";
import { SwarmDriver } from "./swarm/driver";
import { createMasterCompileWorker, notifySourcePublished } from "./research/master-compiler";
import { createAutoLabWorker } from "./research/auto-lab";
import { createAutomationWorker } from "./automation/worker/worker";
import type { MagpieJsonPort } from "./automation/assistant/oncall";
import { createHarnessFactory, resolveDshModule } from "./kernel/dsh/harness";
import { localAccountPort } from "./kernel/local-account";
import { createContextualSensingBus, createKernelDispatch } from "./kernel/dispatch";
import { createWebToolsCore, registerWebToolsProxy } from "./model/web-tools-proxy";
import { publicWebFetch, publicWebSearch } from "./model/public-web-search";
import { configureDocumentStore } from "./sensing/documents";
import { configureArchiveStore } from "./swarm/archive";
import type { SensingBusDeps } from "./sensing/bus";
import { registerMessagesProxy } from "./model/messages-proxy";
import { registerOpenAiProxy } from "./model/openai-proxy";
import { recordUsage } from "./run/usage";
import { resolveRunModel } from "./settings/service";
import {
  callGatewayChat,
  listGatewayCatalog,
  recordRateLimitHeaders,
  resolveRouteWithFallback,
  type GatewayBudgetGuard,
  type GatewayRoute,
} from "./settings/gateway";
import {
  createMagpieChatJson,
  magpieChatJson,
  MagpieUnavailableError,
} from "./research/magpie";
import { readRuntimeConfiguration } from "./configuration";
import { mapConfigFrom } from "./explore/map-config";
import { localExploreStorage } from "./explore/storage";
import { localPhotoStore } from "./explore/photo-store";
import { createPhotoReader } from "./explore/photo-reader";
import { configureGeoProviders } from "./explore/providers";
import { generateBook } from "./explore/book-job";
import { createWeatherJudge } from "./explore/weather-judge";
import { createFeelReader } from "./explore/feel";
import { applyOps, readPlan } from "./explore/service";
import { configureOverpassEndpoint, localSceneStore } from "./explore/scene";
import { configureCreativeOverpass } from "./creative/network";
import { createChapterExtractor } from "./creative/extract";
import { configureLightJobs } from "./explore/light-job";
import { publishOps } from "./api/explore-api";
import { createWeatherScheduler } from "./explore/schedule";
import { runWeatherCheck } from "./explore/weather-check";
import { costOf, recordSpend } from "./budget/spend";
import { getDossier, publishAccountEvent } from "./dossier/service";
import { createArkProvider } from './creative/image/ark';
import { createPlaceholderProvider } from './creative/image/dev-placeholder';
import { createKimodoRunner } from './creative/vault/kimodo';
import { createCurriculumStore } from "./curriculum/store";
import { createModelService } from "./curriculum/models";
import { createCurriculumMedia } from "./curriculum/media";
import { createOpenmaicService } from "./curriculum/openmaic";
import { createCurriculumSwarm } from "./curriculum/swarm";
import { createCurriculumLearning } from "./curriculum/learning";
import { createAnchorService } from "./curriculum/anchors";
import { createBackgroundProfiler } from "./curriculum/profiler";
import { createAnatomyService } from "./curriculum/anatomy";
import { createGameService } from "./curriculum/game";

// dsh will not boot inside Electron. The local stack entry sets
// REINLAB_LOCAL_STACK=1 so this fails fast with a readable reason, while tests
// that import this module are unaffected.
if (
  process.env.REINLAB_LOCAL_STACK === "1" &&
  (process.versions as { electron?: string }).electron
)
  throw new Error("CONTROL_ELECTRON_RUNTIME_FORBIDDEN");
const config = runtimeConfiguration();
const realModels = config.REINLAB_REAL_MODELS_ENABLED === "1";
if (
  realModels &&
  (process.env.CI ||
    process.env.NODE_ENV === "test" ||
    process.env.DEEPSEEK_API_KEY)
)
  throw Error("LOCAL_REAL_MODELS_FORBIDDEN");
if (
  !process.env.REINLAB_RUNTIME_CONFIG_FILE ||
  !config.DATABASE_URL_APP ||
  !config.SUPABASE_URL
)
  throw new Error("CONFIG_MISSING: 需要应用数据库连接与Supabase地址");
const pool = new pg.Pool({
  connectionString: config.DATABASE_URL_APP,
  max: 30,
});
const database = new Database(pool);
const kernelHome =
  config.REINLAB_KERNEL_HOME ?? path.join(homedir(), ".local/state/reinlab/kernel");
// 感知 CAS 权威数据根：<kernelHome>/swarm-data/<account>/active/<run>，在账户容器挂载之外。
configureDocumentStore({ database, kernelHome });
configureArchiveStore({ database, kernelHome });
// 参考图、地图快照、计划书 PDF 都存在档案自己的目录下。
const exploreStorage = localExploreStorage(kernelHome);
// 建筑场景：WhiteModel 与楼影射线共用的一份几何，按区域缓存一周。
const sceneStore = localSceneStore(kernelHome);
// 拍照受光的后台重算：ops 改过位置/高度/日期之后排队，算完推 explore.light。
configureLightJobs({
  db: database,
  sceneStore,
  publish: (account, event) => publishAccountEvent(account, "exploration", event as never),
});

// 照片原图与派生图在同一份档案目录下的 photos/ 里，原图只读不改。
const photoStore = localPhotoStore(kernelHome);
const photoFreeBytes = async () => {
  const info = await statfs(kernelHome);
  return info.bavail * info.bsize;
};
const kernelAuth = await ensureKernelAuth(
  config.REINLAB_KERNEL_SIGNING_KEY_FILE ??
    path.join(homedir(), ".config/reinlab/mcp/kernel.pem"),
);
const kernelAccount = localAccountPort(kernelHome);
// 共享感知总线依赖在凭据读取后装配；dispatch/群研通过取值函数拿到同一份实例。
let sensingBusDeps: SensingBusDeps | undefined;
const kernelDispatch = createKernelDispatch({
  db: database,
  cacheRoot: path.join(homedir(), ".local/state/reinlab/papers"),
  deposit: kernelAccount.deposit,
  cardDeposit: kernelAccount.cardDeposit,
  // 工作区登记论文要用它定位当前档案的工作区目录。
  kernelHome,
  swarm: () => swarmService,
  sensing: () => sensingBusDeps,
});
const settingsDepsRef: { current: import("./settings/service").SettingsDeps | null } = { current: null };
const kernel = new KernelService({
  db: database,
  // 带图开跑前：服务端读一次图，把观察写成计划上的感觉卡（不依赖模型记不记得调工具）。
  beforeRun: async ({ account, dossier, runId, refIds, images }) => {
    if (!feelReader || !images.length) return null;
    const outcome = await database.withAccount(account, async (client) => {
      const current = await readPlan(client, account, dossier);
      // 只在还没有感觉卡时补一次：有了就不再覆盖（用户和助手都可以自己改它）。
      if (current.plan.feel) return null;
      const { feel: next, usage } = await feelReader({
        images,
        destination: current.plan.destination?.name ?? null,
      });
      if (!next.observations.length) return null;
      // 这次读图也是真花钱的调用：按「读图」记一笔，别让它从用量里消失。
      const feelCost = costOf(reviewPricing, usage.inputTokens, usage.outputTokens);
      await recordUsage(client, {
        account,
        dossier,
        run: runId,
        purpose: "vision",
        provider: providerLabel,
        model: usage.model,
        known: usage.inputTokens !== null && usage.outputTokens !== null,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        costCny: feelCost,
      });
      await recordSpend(client, { account, dossier, costCny: feelCost }).catch(() => undefined);
      return applyOps(client, account, dossier, {
        ops: [{ op: "feel.set", feel: { ...next, refIds: refIds.slice(0, 4) } } as never],
        actor: "agent",
        run: runId,
      });
    });
    if (outcome) publishOps(account, outcome);
    const feel = outcome ? outcome.applied.map((entry) => (entry.result as { plan?: { feel?: unknown } })?.plan?.feel).find(Boolean) : null;
    const line = (feel ?? null) as { observations?: { aspect: string; text: string }[]; guesses?: { aspect: string; text: string }[] } | null;
    if (!line?.observations?.length) return null;
    const aspectText = (aspect: string) =>
      ({ light: "光", tone: "色", composition: "构图", pose: "姿态", other: "其他", time: "时间", focal: "焦段" } as Record<string, string>)[aspect] ?? aspect;
    const observations = line.observations.map((item) => `${aspectText(item.aspect)}—${item.text}`).join("；");
    const guesses = line.guesses?.length
      ? `（推测：${line.guesses.map((item) => `${aspectText(item.aspect)}—${item.text}`).join("；")}）`
      : "";
    return `（服务端已按这几张参考图记下「想要的感觉」，图片编号见下方的图 1、图 2…：${observations}${guesses}。这是服务和你看同一张图得出的结论，别推翻重来，可以补充或纠正。）`;
  },
  // 一轮最多带 4 张图：够说清感觉，也不至于把上下文撑爆。
  loadRefImages: async ({ account, dossier, refIds }) => {
    const wanted = refIds.slice(0, 4);
    const rows = (
      await database.withAccountSnapshot(account, (client) =>
        client.query(
          "select id,image_path,mime,kind,author,platform from explore_ref where account_id=$1 and dossier_id=$2 and id = any($3::uuid[]) and removed_at is null",
          [account, dossier, wanted],
        ),
      )
    ).rows;
    // 按 refIds 给的顺序取，别用数据库返回顺序（否则模型看到的第 1、2 张会反过来）。
    const byId = new Map(rows.map((row) => [String(row.id), row]));
    const ordered = wanted.map((id) => byId.get(String(id))).filter(Boolean) as typeof rows;
    const images: { data: string; mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif"; label?: string }[] = [];
    for (const row of ordered) {
      if (!row.image_path) continue;
      const file = await exploreStorage.readRef({ dossier, path: String(row.image_path) });
      if (!file) continue;
      const mime = String(row.mime ?? file.mime);
      if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mime)) continue;
      const labelBits = [
        row.kind === "same-spot" ? "该机位实拍" : "风格参考",
        row.author ? String(row.author) : "",
        row.platform ? String(row.platform) : "",
      ].filter(Boolean);
      images.push({
        data: file.bytes.toString("base64"),
        mimeType: mime as "image/png",
        ...(labelBits.length ? { label: labelBits.join(" · ") } : {}),
      });
    }
    return images;
  },
  auth: kernelAuth,
  factory: createHarnessFactory(),
  model: config.REINLAB_KERNEL_MODEL ?? "deepseek-v4.1-flash",
  resolveLaunchModel: async (account: string, run: string) => {
    if (!settingsDepsRef.current) return null;
    const resolved = await database
      .withAccount(account, (client) => resolveRunModel(client, account, run, settingsDepsRef.current!))
      .catch(() => null);
    if (!resolved) return null;
    return { api: resolved.api, modelId: resolved.modelId, vision: resolved.vision };
  },
  ...(config.REINLAB_SWARM_MODEL ? { swarmModel: config.REINLAB_SWARM_MODEL } : {}),
  controlUrl: process.env.REINLAB_WORKTREE_CONTROL_URL || config.REINLAB_CONTROL_URL || "",
  maxTokens: Number(config.REINLAB_KERNEL_MAX_TOKENS ?? 32768),
  layout: {
    home: kernelHome,
    shimModule: path.resolve("services/control/src/kernel/dsh/shim.mjs"),
    shimContainerModule: "/opt/reinlab/shim.mjs",
    dshModule: resolveDshModule(),
    restrictPatch: path.resolve("plugins/reinlab-read-plugin/restrict.patch.yml"),
    pluginEntry:
      "file://" + path.resolve("plugins/reinlab-read-plugin/index.js"),
    creativePluginEntry:
      "file://" + path.resolve("plugins/reinlab-creative-plugin/index.js"),
    piAiPluginEntry: "file://" + path.resolve("node_modules/@deepseek-ai+dsh-llm-pi-ai"),

    // 群研这一档额外挂的研究工具插件（队员的工具边界也在这里）。
    swarmPluginEntry:
      "file://" + path.resolve("plugins/reinlab-swarm-plugin/index.js"),
    shimMode: config.REINLAB_KERNEL_TRANSPORT === "container" ? "docker" : "host",
    // 容器模式：dsh 跑在每账户容器里，挂载与凭据边界由 container.ts 的规格约束。
    ...(config.REINLAB_KERNEL_TRANSPORT === "container"
      ? {
          container: {
            image: config.REINLAB_ACCOUNT_IMAGE ?? "reinlab-account:local",
            home: "/opt/reinlab-account",
            dshHome: "/opt/reinlab-account/dsh-home",
            // 与宿主 <home>/accounts/<account>/dossiers 对应（账户卷挂到 /opt/reinlab-account）。
            workspace: "/opt/reinlab-account/dossiers",
            dshModule: "/opt/reinlab/node_modules/@deepseek-ai/dsh/lib/bin.js",
            pluginEntry: "file:///opt/reinlab/plugins/reinlab-read-plugin/index.js",
            creativePluginEntry: "file:///opt/reinlab/plugins/reinlab-creative-plugin/index.js",
            piAiPluginEntry: "file:///opt/reinlab/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js",
            swarmPluginEntry: "file:///opt/reinlab/plugins/reinlab-swarm-plugin/index.js",
            // 容器模式基础工具全开：只禁自派生 agent 的工具。
            restrictPatch: "/opt/reinlab/plugins/reinlab-read-plugin/container.patch.yml",
          },
        }
      : {}),
    io: {
      mkdir: async (dir: string) => void (await mkdir(dir, { recursive: true, mode: 0o700 })),
      write: async (file: string, body: string, mode = 0o600) =>
        void (await writeFile(file, body, { mode })),
      remove: async (file: string) => void (await rm(file, { force: true })),
    },
  },
});
// 服务凭据只从受保护的本地文件读进进程内存（不进环境变量、argv、日志、浏览器）。
// 天气判断、地点搜索、步行路线都从这里取，不落到 runtime.env。
const localSecrets: Readonly<Record<string, string>> = (() => {
  try {
    return readRuntimeConfiguration(path.join(homedir(), ".config/reinlab/local.env"));
  } catch {
    return Object.freeze({});
  }
})();
// 天气判断用的模型通道：和内核同一条 Anthropic 兼容入口，宿主自己带 key 调。
// 17 返工：可以换成别的 Anthropic 兼容网关（用户的 DSH 走 opencodego），
// key 仍然只在 ~/.config/reinlab/local.env 里、只在进程内存里读。
// 模型/检索/抓取共用同一份费用预留与软水位守卫；未配价模型用配置里的峰值费率兜底。
const swarmSpendGuard = createSwarmSpendGuard(database, {
  inputPerMillion: Number(
    config.REINLAB_MODEL_INPUT_CNY_PER_MILLION ??
      config.MODEL_INPUT_CNY_PER_MILLION ??
      localSecrets.REINLAB_MODEL_INPUT_CNY_PER_MILLION ??
      localSecrets.MODEL_INPUT_CNY_PER_MILLION ??
      Number.NaN,
  ),
  outputPerMillion: Number(
    config.REINLAB_MODEL_OUTPUT_CNY_PER_MILLION ??
      config.MODEL_OUTPUT_CNY_PER_MILLION ??
      localSecrets.REINLAB_MODEL_OUTPUT_CNY_PER_MILLION ??
      localSecrets.MODEL_OUTPUT_CNY_PER_MILLION ??
      Number.NaN,
  ),
  cacheReadPerMillion: Number(
    config.REINLAB_MODEL_CACHE_READ_CNY_PER_MILLION ??
      config.MODEL_CACHE_READ_CNY_PER_MILLION ??
      localSecrets.REINLAB_MODEL_CACHE_READ_CNY_PER_MILLION ??
      localSecrets.MODEL_CACHE_READ_CNY_PER_MILLION ??
      0.02,
  ),
});
// 研究台模型 JSON 出口：由下方装配的 researchChatJson 经内置网关路由（运行时解析，
// 兼容 worker 在 settingsDeps 构造前创建）。不再直连写死的 127.0.0.1:3425。
let researchChatJson: typeof magpieChatJson = magpieChatJson;
const researchModelFn: typeof magpieChatJson = (input, context) =>
  researchChatJson(input, context);
const swarmExtractCandidatesViaMagpie = async (input: {
  account?: string;
  dossier?: string | null;
  text: string;
  evidence: import("@reinlab/contracts").Evidence[];
  signal: AbortSignal;
}) => {
  const catalog = input.evidence.slice(0, 80).map((entry) => ({
    id: entry.id,
    source: entry.source,
    locator: entry.locator,
    access: entry.access,
    how: entry.how,
    docId: entry.docId ?? null,
    probeId: entry.probeId ?? null,
    sourceLevel: entry.sourceLevel ?? null,
    sourceCriterion: entry.sourceCriterion ?? null,
  }));
  const args = {
    system:
      "你是研究收尾抽取器。只根据给定文本与证据目录抽取可复核候选，不调用工具、不编造来源。只输出严格 JSON：{\"candidates\":[{taskId,targetId,dimensionIds,text,scope,conditions,validWindow,evidenceIds,locator}]}。evidenceIds 只能从目录 ID 中选择；没有合格候选就输出 {\"candidates\":[]}。",
    user: JSON.stringify({ text: input.text.slice(0, 70000), evidence: catalog }),
    signal: input.signal,
  };
  if (input.account)
    return researchChatJson(args, {
      account: input.account,
      dossier: input.dossier ?? null,
      bench: "research",
      role: "assist",
      purpose: "research_json",
    });
  return magpieChatJson(args);
};
const swarmExtractDeliveryViaMagpie = async (input: {
  account: string;
  runId: string;
  contract: import("@reinlab/contracts").SwarmContract;
  claims: unknown[];
  evidence: unknown[];
  probes: unknown[];
  items?: import("@reinlab/contracts").EvidencePackItem[];
  documents?: unknown[];
  narrative: string | null;
}) => {
  const claims = input.claims.slice(0, 150).map((raw) => {
    const row = (raw ?? {}) as Record<string, any>;
    return {
      id: row.id,
      version: row.version,
      text: typeof row.text === "string" ? row.text.slice(0, 280) : row.text,
      status: row.status,
      targetId: row.target_id ?? row.targetId ?? null,
      dimensionIds: row.dimension_ids ?? row.dimensionIds ?? [],
    };
  });
  const evidence = input.evidence.slice(0, 150).map((raw) => {
    const row = (raw ?? {}) as Record<string, any>;
    const src = (row.source ?? {}) as Record<string, any>;
    const loc = (row.locator ?? {}) as Record<string, any>;
    return {
      id: row.id,
      source: {
        kind: src.kind,
        title: typeof src.title === "string" ? src.title.slice(0, 120) : undefined,
        ref: src.ref,
      },
      quote: typeof loc.quote === "string" ? loc.quote.slice(0, 160) : undefined,
      docId: row.doc_id ?? row.docId ?? null,
      probeId: row.probe_id ?? row.probeId ?? null,
    };
  });
  // 只把已通过质检的探针送给抽取器，并精简为关键摘要字段，避免大对象撑爆模型上下文。
  const probes = input.probes
    .filter((raw) => Boolean((raw as Record<string, unknown> | null)?.passed === true))
    .slice(0, 140)
    .map((raw) => {
      const row = (raw ?? {}) as Record<string, any>;
      const measurements = (row.measurements ?? {}) as Record<string, any>;
      const canonicalRepo =
        typeof measurements.canonicalRepo === "string" &&
        /^[^/\s]+\/[^/\s]+$/.test(measurements.canonicalRepo.trim())
          ? measurements.canonicalRepo.trim()
          : null;
      const url =
        measurements.finalUrl ??
        measurements.url ??
        measurements.sourceUrl ??
        (canonicalRepo ? `https://github.com/${canonicalRepo}` : null);
      return {
        id: row.id,
        passed: true,
        targetKey: row.target_key ?? row.targetKey ?? null,
        requirementId: row.requirement_id ?? row.requirementId ?? null,
        measurements: {
          ...(url ? { url } : {}),
          ...(measurements.sourceUrl ? { sourceUrl: measurements.sourceUrl } : {}),
          ...(measurements.finalUrl ? { finalUrl: measurements.finalUrl } : {}),
          ...(measurements.landingUrl ? { landingUrl: measurements.landingUrl } : {}),
          ...(typeof measurements.title === "string" ? { title: measurements.title.slice(0, 120) } : {}),
          ...(canonicalRepo ? { canonicalRepo, repoUrl: `https://github.com/${canonicalRepo}` } : {}),
          ...(measurements.license ? { license: measurements.license } : {}),
          ...(measurements.pageCount ?? measurements.pages ? { pages: measurements.pageCount ?? measurements.pages } : {}),
          ...(measurements.wgs84 ? { wgs84: measurements.wgs84 } : {}),
          ...(measurements.poiId ? { poiId: measurements.poiId } : {}),
          ...(measurements.width && measurements.height ? { width: measurements.width, height: measurements.height } : {}),
          ...(measurements.hasCaptions !== undefined ? { hasCaptions: measurements.hasCaptions } : {}),
        },
      };
    });
  const items = (input.items ?? []).slice(0, 140).map((item) => ({
    itemId: item.itemId,
    kind: item.kind,
    targetId: item.targetId ?? null,
    requirementId: item.requirementId ?? null,
    evidenceId: item.evidenceId ?? null,
    probeId: item.probeId ?? null,
    docId: item.docId ?? null,
    sourceUrl: item.sourceUrl ?? null,
    finalUrl: item.finalUrl ?? null,
    landingUrl: item.landingUrl ?? null,
    mime: item.mime,
  }));
  const documents = (input.documents ?? []).slice(0, 140).map((raw) => {
    const row = (raw ?? {}) as Record<string, any>;
    return {
      docId: row.doc_id ?? row.docId ?? null,
      url: row.final_url ?? row.url_key ?? null,
      title: typeof row.title === "string" ? row.title.slice(0, 140) : null,
      pageType: row.page_type ?? row.pageType ?? null,
    };
  });
  const allowedUrlSet = new Set<string>();
  const addAllowedUrl = (value: unknown) => {
    if (typeof value === "string" && /^https?:\/\//i.test(value.trim())) {
      allowedUrlSet.add(value.trim());
    }
  };
  for (const p of probes) {
    const m = p.measurements as Record<string, unknown>;
    for (const k of ["sourceUrl", "url", "finalUrl", "landingUrl", "pageUrl", "htmlUrl", "repoUrl"])
      addAllowedUrl(m[k]);
  }
  for (const it of items) {
    addAllowedUrl(it.sourceUrl);
    addAllowedUrl(it.finalUrl);
    addAllowedUrl(it.landingUrl);
  }
  for (const doc of documents) {
    addAllowedUrl(doc.url);
  }
  for (const ev of evidence) {
    if (ev.docId || ev.probeId) {
      const src = ev.source as Record<string, unknown> | undefined;
      addAllowedUrl(src?.ref);
    }
  }
  const allowedUrls = [...allowedUrlSet].slice(0, 260);
  const payload = {
    contract: {
      question: input.contract.question,
      mode: input.contract.mode,
      targets: input.contract.targets,
      coverageDimensions: input.contract.coverageDimensions,
      assetRequirements: input.contract.assetRequirements,
      deliverySchema: input.contract.deliverySchema,
    },
    claims,
    evidence,
    probes,
    items,
    documents,
    allowedUrls,
    narrative: input.narrative ? input.narrative.slice(0, 20000) : null,
  };
  const extractSystem =
    "你是研究收尾交付抽取器。只根据给定契约、主张（claims）、证据（evidence）、已通过探针（probes）、Evidence Pack items、已抓取文档（documents）与正文，抽取严格符合 deliverySchema 的结构化 data。只输出严格 JSON：{\"data\":{...}}（不要输出 bindings，宿主会按真实证据自动补齐全部绑定）。规则：1) data 必须严格满足 contract.deliverySchema 的所有 required 字段、类型与枚举；凡在 claims / probes（已通过探针）/ documents（已抓取网页、PDF、视频、代码仓）中出现的有效材料，应尽量完整收录到目标数组（如 materials / targetResults / spots / places），不要只挑 1 条；2) 控制体积防止输出截断：每条条目的说明/摘要控制在 60 字以内，不要抄写长篇原文摘录或超长 digest/toc 字段，只保留必填及高价值精简字段，确保整个 JSON 完整闭合；3) data 中出现的任何 URL 必须一字不差取自 allowedUrls（绝不从 narrative 中摘录不在 allowedUrls 中的 URL，也绝不编造）；所有 wgs84/coordinates 坐标对 [lng,lat] 必须一字不差取自已通过 geo_point 探针的 measurements.wgs84（未做过新 geo_point 探针时不要输出 geometry/coordinates，直接省略该可选字段）；所有 assetId/evidenceId/probeId 必须一字不差从输入中复制；4) 若完全无可用事实输出 {\"data\":null}。";
  const userPayload = JSON.stringify(payload);
  const callJson = (args: { system: string; user: string; maxTokens?: number }) =>
    researchChatJson(args, {
      account: input.account,
      run: input.runId,
      dossier: null,
      bench: "research",
      role: "assist",
      purpose: "research_json",
    });
  let extracted = await callJson({
    system: extractSystem,
    user: userPayload,
    maxTokens: 28672,
  });
  let parsed = extracted.json as { data?: unknown; bindings?: unknown } | null;
  if (
    (!parsed || typeof parsed !== "object" || parsed.data === null || parsed.data === undefined) &&
    extracted.finishReason === "length"
  ) {
    extracted = await callJson({
      system:
        extractSystem +
        "【极限紧凑模式】上次输出触发长度截断：请将每条数组项压缩至最精简必填字段（每条描述 ≤40 字、省略所有可选长文本），总数组不超过 50 条，确保 JSON 严格闭合！",
      user: userPayload,
      maxTokens: 28672,
    });
    parsed = extracted.json as { data?: unknown; bindings?: unknown } | null;
  }
  if (!parsed || typeof parsed !== "object" || parsed.data === null || parsed.data === undefined)
    return null;
  return {
    data: parsed.data as import("@reinlab/contracts").SwarmJson,
    bindings: Array.isArray(parsed.bindings) ? parsed.bindings : [],
  };
};
// 群研服务先建出来：内核挂钩、工具分发和 HTTP 面都指向同一份实例。
const swarmSensingBus = createContextualSensingBus(() => sensingBusDeps);
let masterCompileWorker: ReturnType<typeof createMasterCompileWorker> | undefined;
let autoLabWorker: ReturnType<typeof createAutoLabWorker> | undefined;
let automationWorker: ReturnType<typeof createAutomationWorker> | undefined;
const automationMagpiePort: MagpieJsonPort = (args) =>
  magpieChatJson({
    system: args.system ?? "",
    user: args.user,
    ...(args.history?.length ? { history: args.history } : {}),
    ...(args.signal ? { signal: args.signal } : {}),
    ...(args.maxTokens ? { maxTokens: args.maxTokens } : {}),
    ...(args.timeoutMs ? { timeoutMs: args.timeoutMs } : {}),
    ...(args.temperature !== undefined ? { temperature: args.temperature } : {}),
  });
const labDockerHost = config.DOCKER_HOST ?? process.env.DOCKER_HOST;
const swarmService = new SwarmService({
  db: database,
  kernel,
  spendGuard: swarmSpendGuard,
  extractCandidates: (input) => swarmExtractCandidatesViaMagpie(input),
  extractDelivery: (input) => swarmExtractDeliveryViaMagpie(input),
  // 共享感知总线门面：按 dispatch 传入的已鉴权成员上下文执行探针/质检。
  sensingBus: swarmSensingBus,
  // 群研可以用单独的型号（17 返工：用户要 deepseek-v4.1-flash）；没配就跟着内核模型走。
  model:
    config.REINLAB_SWARM_MODEL ??
    config.REINLAB_KERNEL_MODEL ??
    "deepseek-v4-flash",
  // 进程启动时刻：比它更早结束的那一轮就是上一个进程留下的（§7.4 恢复）。
  processStartedAt: Date.now(),
  // Swarm 归档发布成功后自动消费持久通知并标脏研究定稿。
  onDeliveryPublished: async (account, runId) => {
    try {
      await notifySourcePublished(database, account, "swarm", runId);
    } finally {
      await masterCompileWorker?.tick();
    }
  },
});
kernel.attachSwarm(swarmService);
// 研究案卷工作台后台 worker：定稿编译（5s）与自研实验室（3s）；独立租约与优雅停止。
masterCompileWorker = createMasterCompileWorker({
  db: database,
  kernelHome,
  magpieChatJson: researchModelFn,
});
autoLabWorker = createAutoLabWorker({
  db: database,
  kernelHome,
  magpieChatJson: researchModelFn,
  ...(labDockerHost ? { dockerHost: labDockerHost } : {}),
  wakeMasterWorker: () => {
    void masterCompileWorker?.tick();
  },
});
automationWorker = createAutomationWorker({
  db: database,
  kernelHome,
  magpieChatJson: automationMagpiePort,
  ...(labDockerHost ? { dockerHost: labDockerHost } : {}),
});
const providerKey = localSecrets.REINLAB_MODEL_API_KEY ?? localSecrets.DEEPSEEK_API_KEY;
const providerBaseUrl =
  localSecrets.REINLAB_MODEL_BASE_URL ?? "https://api.deepseek.com/anthropic";
// opencodego 这类网关要求带一个会话 id 才能路由；没配就不带（官方 DeepSeek 不需要）。
const providerSession = localSecrets.REINLAB_MODEL_SESSION ?? "";
// 记账里的 provider 跟着网关走：官方是 deepseek-official，换网关就写网关名。
const providerLabel = providerBaseUrl.includes("opencode.ai") ? "opencodego" : "deepseek-official";
if (realModels && providerKey && /[\r\n]/.test(providerKey))
  throw Error("LOCAL_MODEL_KEY_UNAVAILABLE");
// 峰值费率（每百万 token）：配了就能在花之前估一次，没配就照实说估不了。
const reviewPricing = (() => {
  const input = Number(config.MODEL_INPUT_CNY_PER_MILLION ?? Number.NaN);
  const output = Number(config.MODEL_OUTPUT_CNY_PER_MILLION ?? Number.NaN);
  return Number.isFinite(input) && Number.isFinite(output) ? { inputPerMillion: input, outputPerMillion: output } : undefined;
})();

const weatherJudge = providerKey
  ? createWeatherJudge({
      baseUrl: "https://api.deepseek.com/anthropic",
      apiKey: providerKey,
      model: config.REINLAB_WEATHER_JUDGE_MODEL ?? config.REINLAB_KERNEL_MODEL ?? "deepseek-v4.1-flash",
      provider: "deepseek-official",
      ...(reviewPricing ? { pricing: reviewPricing } : {}),
    })
  : undefined;

// 回顾看片：真调用，按真实 token 记用量；token 拿不到就记未知。
// 只有显式用 --real-models 起栈时才接上看图通道：没授权就不该悄悄花钱。
const photoReader = realModels && providerKey
  ? createPhotoReader({
      baseUrl: providerBaseUrl,
      apiKey: providerKey,
      model: config.REINLAB_KERNEL_MODEL ?? "deepseek-v4.1-flash",
      ...(providerSession ? { session: providerSession } : {}),
    })
  : undefined;

// 读图 → 想要的感觉：带图开跑前由服务端读一次，写成计划上的感觉卡。
const feelReader = providerKey
  ? createFeelReader({
      baseUrl: providerBaseUrl,
      apiKey: providerKey,
      model: config.REINLAB_KERNEL_MODEL ?? "deepseek-v4.1-flash",
      ...(providerSession ? { session: providerSession } : {}),
    })
  : undefined;

// 公共 Overpass 忙的时候可以在 local.env 里配 OVERPASS_URL 换一个实例（默认官方站点）。
configureOverpassEndpoint(localSecrets.OVERPASS_URL ?? null);
// 创作台的路网导入与推断路线查地形也用同一个 Overpass 实例。
configureCreativeOverpass({ endpoint: localSecrets.OVERPASS_URL ?? null });

// 地点搜索与步行路线：国内高德、海外 ORS。密钥只在进程里，不发给浏览器。
configureGeoProviders({
  amapKey: localSecrets.AMAP_KEY ?? null,
  orsKey: localSecrets.ORS_KEY ?? null,
  ...(config.ORS_BASE_URL ? { orsBaseUrl: config.ORS_BASE_URL } : {}),
});

// 计划书字体：显式配置优先；没配就用静态 Noto Sans SC（不要可变字体，子集化会掉字形）。
const pdfFontFile = config.REINLAB_PDF_FONT_FILE;
if (pdfFontFile && /-?VF\.ttf$/i.test(pdfFontFile))
  console.error(
    JSON.stringify({
      code: "PDF_FONT_VARIABLE",
      message: "REINLAB_PDF_FONT_FILE 指向可变字体，子集化会掉字形；改用静态 TTF（如 NotoSansSC-Regular.ttf）。",
    }),
  );
/** 助手要求生成计划书时用它点火：和页面按钮走同一套排版与存放。 */
const bookEngine = (account: string, dossier: string, plan: import("./explore/book-job").BookPlan) => {
  void generateBook(
    {
      db: database,
      storage: exploreStorage,
      fontFile: pdfFontFile,
      publish: (target, event) => publishAccountEvent(target, "exploration", event),
    },
    { account, dossier, plan },
  );
};

// 创作台的 AI 推断路线：真模型、真搜索、真读网页，花费只记不拦。
// 走 DeepSeek 官方入口（和用户自己的会话网关分开）：后台任务不跟交互会话抢同一个承载单元，
// key 仍然只在进程内存里读。想换回网关就在 local.env 里写 REINLAB_CREATIVE_ROUTE_BASE_URL。
const creativeRouteBase =
  localSecrets.REINLAB_CREATIVE_ROUTE_BASE_URL?.trim() || "https://api.deepseek.com/anthropic";
const creativeRouteKey = localSecrets.DEEPSEEK_API_KEY ?? providerKey;
const creativeRoute = creativeRouteKey
  ? {
      baseUrl: creativeRouteBase,
      apiKey: creativeRouteKey,
      model: config.REINLAB_CREATIVE_ROUTE_MODEL ?? "deepseek-chat",
      provider: creativeRouteBase.includes("api.deepseek.com") ? "deepseek-official" : providerLabel,
      ...(reviewPricing ? { pricing: reviewPricing } : {}),
      // 查资料走官方 DeepSeek 的 Search / Fetch（同一把 key）。
      web: {
        baseUrl: "https://api.deepseek.com",
        apiKey: creativeRouteKey,
        ...(config.DEEPSEEK_WEB_FEE_CNY ? { feeCny: Number(config.DEEPSEEK_WEB_FEE_CNY) } : {}),
      },
    }
  : undefined;

// 导入原文的按章抽取：和推断路线同一把 key、同一个官方入口（后台任务，不跟用户会话抢）。
const importExtractor =
  creativeRouteKey && creativeRoute
    ? createChapterExtractor({
        baseUrl: creativeRouteBase,
        apiKey: creativeRouteKey,
        model: config.REINLAB_CREATIVE_EXTRACT_MODEL ?? creativeRoute.model,
        maxTokens: 8192,
        provider: creativeRoute.provider,
        ...(reviewPricing ? { pricing: reviewPricing } : {}),
      })
    : undefined;
const importExtraction = importExtractor
  ? {
      extractor: importExtractor,
      ...(reviewPricing ? { pricing: reviewPricing } : {}),
      provider: creativeRoute?.provider ?? 'deepseek-official',
      model: config.REINLAB_CREATIVE_EXTRACT_MODEL ?? creativeRoute?.model ?? 'deepseek-chat',
    }
  : undefined;

// 写作助手与设定顾问：同一个官方入口、同一把手（后台任务，不跟用户会话抢承载单元）。
const writerModel = creativeRouteKey && creativeRoute
  ? {
      baseUrl: creativeRouteBase,
      apiKey: creativeRouteKey,
      model: config.REINLAB_CREATIVE_WRITER_MODEL ?? creativeRoute.model,
      ...(reviewPricing ? { pricing: reviewPricing } : {}),
    }
  : undefined;
const creativeWriter = writerModel
  ? { model: writerModel, ...(reviewPricing ? { pricing: reviewPricing } : {}), provider: creativeRoute?.provider }
  : undefined;
const creativeAdvisor = writerModel
  ? { model: writerModel, ...(reviewPricing ? { pricing: reviewPricing } : {}), provider: creativeRoute?.provider }
  : undefined;
// MVP-2：火山方舟 Seedream 出图。key 只在进程内存里读；没配就返回明确错误，不伪造。
const imageProvider = localSecrets.REINLAB_IMAGE_DEV === 'placeholder'
  ? createPlaceholderProvider()
  : createArkProvider(
  localSecrets.ARK_API_KEY
    ? {
        apiKey: localSecrets.ARK_API_KEY,
        ...(localSecrets.ARK_BASE_URL ? { baseUrl: localSecrets.ARK_BASE_URL } : {}),
        ...(localSecrets.ARK_IMAGE_MODEL ? { model: localSecrets.ARK_IMAGE_MODEL } : {}),
        ...(localSecrets.ARK_IMAGE_SIZE ? { size: localSecrets.ARK_IMAGE_SIZE } : {}),
      }
    : null,
);

// MVP-3 3B：Seedance + TOS + ffmpeg。key 只在进程内存里读；没配就让出片返回明确错误。
const videoDeps = {
  ffmpegPath: process.env.REINLAB_FFMPEG ?? '/opt/homebrew/bin/ffmpeg',
  tos: localSecrets.TOS_ACCESS_KEY
    ? {
        accessKey: localSecrets.TOS_ACCESS_KEY,
        secretKey: localSecrets.TOS_SECRET_KEY ?? '',
        bucket: localSecrets.TOS_BUCKET ?? '',
        region: localSecrets.TOS_REGION ?? 'cn-beijing',
      }
    : null,
  seedance: localSecrets.ARK_API_KEY
    ? {
        apiKey: localSecrets.ARK_API_KEY,
        ...(localSecrets.ARK_SEEDANCE_MODEL ? { model: localSecrets.ARK_SEEDANCE_MODEL } : {}),
      }
    : null,
};

// 29 号：助手会话（多轮 + 工具），同一条模型通道。
const creativeAssistant = writerModel
  ? { ...writerModel, ...(reviewPricing ? { pricing: reviewPricing } : {}), provider: creativeRoute?.provider }
  : undefined;
// 1C 扫正文：读全文找「可能受影响」的段落，同一条模型通道。
const creativeRuleJudge = writerModel
  ? { model: writerModel, ...(reviewPricing ? { pricing: reviewPricing } : {}), provider: creativeRoute?.provider }
  : undefined;
const creativeImpactScan = writerModel
  ? { model: writerModel, ...(reviewPricing ? { pricing: reviewPricing } : {}), provider: creativeRoute?.provider }
  : undefined;

const settingsLocalId =
  localSecrets.REINLAB_SETTINGS_LOCAL_PROVIDER_ID ??
  (providerBaseUrl.includes("api.deepseek.com") ? "deepseek-official" : "opencodego");
const settingsModelIds = (config.REINLAB_KERNEL_MODELS ?? "deepseek-v4.1-flash")
  .split(",")
  .map((item) => item.trim())
  .filter(Boolean);
const explicitMagpieBaseUrl =
  localSecrets.REINLAB_MAGPIE_BASE_URL ??
  process.env.REINLAB_MAGPIE_BASE_URL ??
  null;
const settingsDeps = {
  secretsKey: localSecrets.REINLAB_SECRETS_KEY ?? null,
  local: providerKey
    ? {
        id: settingsLocalId,
        label: providerLabel,
        api: "anthropic-messages" as const,
        baseURL: providerBaseUrl,
        apiKey: providerKey,
        ...(providerSession ? { session: providerSession } : {}),
        models: settingsModelIds.map((id) => ({
          id,
          name: id,
          contextWindow: null,
          vision: /deepseek-v4|gpt-6|gpt-5|gpt-4o|claude|gemini|kimi|mimo|vision|vl|seed/i.test(id) && !/asr/i.test(id),
          reasoning: /deepseek-v4|gpt-6|gpt-5|astra|sol|reason|think|pro|opus|sonnet|r1/i.test(id),
          price: null,
        })),
      }
    : null,
  ...(explicitMagpieBaseUrl ? { magpieBaseURL: explicitMagpieBaseUrl } : {}),
};

settingsDepsRef.current = settingsDeps;
const gatewayCoreDeps = {
  db: database,
  settings: settingsDeps,
  home: homedir(),
};
const researchBudgetGuard: GatewayBudgetGuard = {
  reserve: async (input) => {
    if (!input.run || !input.dossier) return { allowed: true, skipped: true };
    return swarmSpendGuard.reserve({
      ...input,
      dossier: input.dossier,
      run: input.run,
    });
  },
  settle: async (input) => {
    if (!input.run || !input.dossier) return { skipped: true };
    return swarmSpendGuard.settle({
      ...input,
      dossier: input.dossier,
      run: input.run,
    });
  },
  release: async (input) => {
    if (!input.run || !input.dossier) return { skipped: true };
    return swarmSpendGuard.release({
      ...input,
      dossier: input.dossier,
      run: input.run,
    });
  },
};
const researchChatJsonImpl = createMagpieChatJson(async (input, context) => {
  if (!context?.account)
    throw new MagpieUnavailableError("缺少账户上下文，无法经内置网关调用模型。");
  const result = await callGatewayChat(
    {
      ...gatewayCoreDeps,
      account: context.account,
      bench: context.bench ?? "research",
      role: context.role ?? "assist",
      dossier: context.dossier ?? null,
      run: context.run ?? null,
      purpose: context.purpose ?? "research_json",
      budgetGuard: researchBudgetGuard,
      ...(input.signal ? { signal: input.signal } : {}),
    },
    {
      messages: [
        ...(input.system ? [{ role: "system" as const, content: input.system }] : []),
        ...(input.history ?? [])
          .filter(
            (m): m is { role: "user" | "assistant"; content: string } =>
              (m.role === "user" || m.role === "assistant") &&
              typeof m.content === "string" &&
              m.content.trim().length > 0,
          )
          .slice(-12)
          .map((m) => ({ role: m.role, content: m.content.slice(0, 6000) })),
        { role: "user" as const, content: input.user },
      ],
      maxOutputTokens: input.maxTokens ?? 8192,
      temperature: input.temperature ?? 0,
      responseFormat: input.responseFormat,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    },
  );
  return {
    text: result.text,
    finishReason: result.finishReason,
    usage: result.usage
      ? { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens }
      : null,
  };
});
researchChatJson = researchChatJsonImpl;

// 47：本机 Kimodo 常驻 worker；API 与拆解共用，退出时由 shutdown 回收。
const kimodoRunner = createKimodoRunner();

// 48：课程台。正文/转录在 kernelHome 下，模型、预算、预览、TTS、OpenMAIC 和
// 群研都复用同一批进程内服务；createApp 只负责路由映射。
const curriculumStore = createCurriculumStore(kernelHome);
const curriculumGatewayCandidate = (route: GatewayRoute) => ({
  ref: route.ref,
  providerId: route.providerId,
  modelId: route.modelId,
  providerLabel: route.providerLabel,
  modelName: route.modelName,
  api: route.api,
  baseURL: route.baseURL,
  apiKey: route.apiKey,
  session: route.session,
  price: route.price,
  vision: route.vision,
  source: route.source,
});
const curriculumModels = createModelService({
  kernelHome,
  secrets: localSecrets,
  ...(reviewPricing
    ? {
        pricing: {
          inputPerM: reviewPricing.inputPerMillion,
          outputPerM: reviewPricing.outputPerMillion,
        },
      }
    : {}),
  gateway: {
    catalog: async (accountId) => {
      const catalog = await listGatewayCatalog(gatewayCoreDeps, accountId);
      return {
        defaultRef: catalog.defaultRef,
        entries: catalog.entries.map(curriculumGatewayCandidate),
      };
    },
    resolve: async (accountId, selection) => {
      const routes = await resolveRouteWithFallback(
        {
          ...gatewayCoreDeps,
          account: accountId,
          bench: selection.bench ?? "curriculum",
          role: selection.role ?? "lecturer",
          purpose: "curriculum_chat",
        },
        {
          ...(selection.ref ? { ref: selection.ref } : {}),
          bench: selection.bench ?? "curriculum",
          role: selection.role ?? "lecturer",
          needVision: selection.needVision ?? false,
        },
      );
      let ordered = routes;
      if (selection.preferFastInteractive) {
        const fast = routes.filter((route) =>
          /haiku|mimo.*flash|gpt-6\.2-sol|flash|mini/i.test(route.modelId),
        );
        ordered = [...fast, ...routes.filter((route) => !fast.includes(route))];
      } else if (selection.preferStrong && routes[0] && /flash/i.test(routes[0].modelId)) {
        const strong = routes.filter((route) =>
          /gpt-6\.2-sol|kimi-k3\.1-pro|mimo-v2\.6-pro|astra|pro|reason/i.test(route.modelId),
        );
        ordered = [...strong, ...routes.filter((route) => !strong.includes(route))];
      }
      return ordered.map(curriculumGatewayCandidate);
    },
    record: async (input) => {
      await database.withAccount(input.account, (client) =>
        recordUsage(client, {
          account: input.account,
          dossier: input.dossier,
          run: input.run,
          purpose: "curriculum_chat",
          provider: input.provider,
          model: input.model,
          known: input.known,
          inputTokens: input.inputTokens,
          outputTokens: input.outputTokens,
          cacheReadTokens: input.cacheReadTokens,
          cacheWriteTokens: input.cacheWriteTokens,
          costCny: input.costCny,
        }),
      );
    },
    onResponseHeaders: async ({ account, providerId, status, headers }) => {
      await recordRateLimitHeaders({ db: database, account }, providerId, status, headers).catch(
        () => undefined,
      );
    },
  },
});
const curriculumMediaFactory = createCurriculumMedia();
const curriculumPreview = curriculumMediaFactory.createPreviewService();
const curriculumTts = curriculumMediaFactory.createTtsService({
  kernelHome,
  budget: curriculumModels,
});
const curriculumAnchors = createAnchorService({ store: curriculumStore });
const curriculumOpenmaic = createOpenmaicService({
  store: curriculumStore,
  anchors: curriculumAnchors,
});
const curriculumSwarm = createCurriculumSwarm({
  db: database,
  swarm: swarmService,
  store: curriculumStore,
  driver: () => swarmDriver,
});
const curriculumProfiler = createBackgroundProfiler({
  store: curriculumStore,
  models: curriculumModels,
});
const curriculumAnatomy = createAnatomyService({
  store: curriculumStore,
  models: curriculumModels,
});
const curriculumGame = createGameService({
  store: curriculumStore,
  models: curriculumModels,
});
const curriculumLearning = createCurriculumLearning({
  store: curriculumStore,
  models: curriculumModels,
  profiler: curriculumProfiler,
  onSubjectResolved: async (accountId, dossierId, subject) => {
    await database.withAccount(accountId, async (client) => {
      const updated = await client.query(
        `update dossier
            set title = $3, name_source = 'auto', version = version + 1, updated_at = now()
          where account_id = $1 and id = $2 and bench = 'curriculum' and deletion = 'none' and name_source = 'placeholder'
          returning version`,
        [accountId, dossierId, subject.slice(0, 200)],
      );
      if (updated.rowCount) {
        publishAccountEvent(accountId, "curriculum", {
          type: "dossier.changed",
          id: dossierId,
          version: updated.rows[0].version,
          change: "subject",
        });
      }
    });
  },
});
/** 启动恢复：只接回本账户、bench=curriculum、未删除的档案。 */
const curriculumOwned = async (accountId: string, dossierId: string) => {
  try {
    return await database.withAccount(accountId, async (client) => {
      const dossier = await getDossier(client, accountId, dossierId);
      return dossier.bench === "curriculum" && dossier.deletion === "none";
    });
  } catch {
    return false;
  }
};

const swarmDriver = new SwarmDriver({
  db: database,
  // 跨账户枚举到期动作/未终态 v2 运行的归属账户（definer 函数只回账户 id）。
  listAccounts: async () => {
    const rows = await database.withSystem(async (client) =>
      (await client.query("select account_id from reinlab_swarm_active_accounts()")).rows,
    );
    return rows.map((row) => String(row.account_id));
  },
  onExecuteAction: (action) => swarmService.executeDriverAction(action),
  isLive: (runId) => kernel.isLive(runId),
  onActionFailed: (action, error, kind) =>
    swarmService.onDriverActionFailed(action, error, kind),
  onNearLimit: (input) => swarmService.onNearLimit(input),
});
const swarmWebToolsPolicy = createSwarmWebToolsPolicy(database);

// DeepSeek Search / Fetch：旧代理与 SensingBus 共用同一份通道、费率、费用预留与软刹车。
const deepseekWebToolsDeps = {
  auth: kernelAuth,
  now: () => Math.floor(Date.now() / 1000),
  providerBaseUrl: "https://api.deepseek.com",
  providerKey: localSecrets.DEEPSEEK_API_KEY ?? providerKey ?? "",
  feeCny: config.DEEPSEEK_WEB_FEE_CNY ?? "0.005000",
  forward: (request: Request) => fetch(request, { redirect: "error" }),
  // 默认零费用公网搜索/抓取；只有显式开启才尝试付费 DeepSeek Web API，
  // 且付费通道 402/401/403/5xx/网络错误时自动回落到零费用源。
  preferFreeFallback:
    (config.REINLAB_USE_DEEPSEEK_WEB_API ?? process.env.REINLAB_USE_DEEPSEEK_WEB_API) !== "1",
  fallbackSearch: (query: string, options: { signal?: AbortSignal }) =>
    publicWebSearch(query, options),
  fallbackFetch: (url: string, options: { signal?: AbortSignal }) =>
    publicWebFetch(url, options),
  checkPolicy: swarmWebToolsPolicy,
  spendGuard: swarmSpendGuard,
  noteSources: async (input: { account: string; run: string; urls: string[]; kind: "search" | "citation" }) => {
    const rows = input.urls
      .map((url) => String(url).slice(0, 500))
      .filter((url) => url.startsWith("http"))
      .slice(0, 80);
    if (!rows.length) return;
    await database.withAccount(input.account, async (client) => {
      for (const url of rows)
        await client.query(
          `insert into swarm_source_hit(account_id,run_id,url,kind) values($1,$2,$3,$4)
           on conflict (account_id,run_id,url,kind) do update
             set hits = swarm_source_hit.hits + 1, last_seen = now()`,
          [input.account, input.run, url, input.kind],
        );
    });
  },
  record: async (usage: import("./model/messages-proxy").RecordedUsage) => {
    await database.withAccount(usage.account, (client) => recordUsage(client, usage));
  },
};
const sharedWebToolsCore = createWebToolsCore(deepseekWebToolsDeps);
sensingBusDeps = {
  database,
  web: sharedWebToolsCore,
  softWatermark: async ({ account, run, operation, url }) => {
    const decision = await swarmWebToolsPolicy({
      account,
      run,
      operation: operation ?? "search",
      ...(url ? { url } : {}),
    });
    if (decision.allowed) return { reached: false };
    return {
      reached: true,
      ...(decision.code ? { code: decision.code } : {}),
      ...(decision.message ? { message: decision.message } : {}),
      ...(decision.remaining ? { remaining: decision.remaining } : {}),
    };
  },
};

const infraDbPort = (() => {
  for (const raw of [config.DATABASE_URL_APP, process.env.DATABASE_URL_APP]) {
    if (!raw) continue;
    try {
      const port = Number(new URL(raw).port);
      if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
    } catch {
      /* ignore */
    }
  }
  return 54322;
})();
const infraStateRoot =
  process.env.REINLAB_LOCAL_STATE_DIR?.trim() ||
  (process.env.REINLAB_RUNTIME_CONFIG_FILE
    ? path.dirname(process.env.REINLAB_RUNTIME_CONFIG_FILE)
    : path.join(homedir(), ".local/state/reinlab"));

const app = await createApp({
  pool,
  ...(importExtraction ? { creativeImport: importExtraction } : {}),
  ...(creativeWriter ? { creativeWriter } : {}),
  ...(creativeAdvisor ? { creativeAdvisor } : {}),
  ...(creativeImpactScan ? { creativeImpactScan } : {}),
  ...(creativeAssistant ? { creativeAssistant } : {}),
  creativeVision: localSecrets.ARK_API_KEY
    ? {
        apiKey: localSecrets.ARK_API_KEY,
        ...(localSecrets.ARK_VISION_MODEL ? { model: localSecrets.ARK_VISION_MODEL } : {}),
        // 42：拆解预算按峰值费率保守估算；local.env 可覆盖，缺省用方舟视觉的保守上限。
        pricing: {
          inputPerMillion: Number.isFinite(Number(localSecrets.ARK_VISION_INPUT_CNY_PER_MILLION))
            ? Number(localSecrets.ARK_VISION_INPUT_CNY_PER_MILLION)
            : 3,
          outputPerMillion: Number.isFinite(Number(localSecrets.ARK_VISION_OUTPUT_CNY_PER_MILLION))
            ? Number(localSecrets.ARK_VISION_OUTPUT_CNY_PER_MILLION)
            : 9,
        },
      }
    : null,
  creativeVault: { recoverOnStart: true, imageProvider, kimodoRunner },
  creativeWeb: creativeRouteKey ? { baseUrl: 'https://api.deepseek.com', apiKey: creativeRouteKey } : null,
  creativeDownload: {
    ytDlpPath: process.env.REINLAB_YTDLP ?? '/opt/homebrew/bin/yt-dlp',
    browserProfile: process.env.REINLAB_BROWSER_PROFILE ?? `${process.env.HOME}/.config/reinlab/browser-profile`,
    ...(localSecrets.ARK_API_KEY ? { vision: { apiKey: localSecrets.ARK_API_KEY, ...(localSecrets.ARK_VISION_MODEL ? { model: localSecrets.ARK_VISION_MODEL } : {}) } } : {}),
  },
  browser: { profileDir: process.env.REINLAB_BROWSER_PROFILE ?? `${process.env.HOME}/.config/reinlab/browser-profile` },
  kernelModel: config.REINLAB_KERNEL_MODEL ?? "deepseek-v4.1-flash",
  settings: settingsDeps,
  kernelModels: (config.REINLAB_KERNEL_MODELS ?? "deepseek-v4.1-flash")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean),
  imageProvider,
  video: videoDeps,
  ...(creativeRuleJudge ? { creativeRuleJudge } : {}),
  ...(creativeRoute ? { creativeRouteInference: creativeRoute } : {}),
  session: config.SUPABASE_ANON_KEY
    ? { url: config.SUPABASE_URL, anonKey: config.SUPABASE_ANON_KEY,
        usernameAliases: config.PROVISIONER_DRIVER === 'docker'
          ? readLocalLoginAliases(path.dirname(nodeProcess.env.REINLAB_RUNTIME_CONFIG_FILE!))
          : undefined }
    : undefined,
  pricing: pricingFromEnvironment(config),
  // 只下发地图公开 key 与图层地址；其余服务凭据不出进程。
  mapConfig: () => mapConfigFrom(config),
  kernel,
  swarm: swarmService,
  swarmDriver,
  draftContractLlm: (args, context) => researchChatJson(args, context),
  delegationModels: curriculumModels,
  curriculum: {
    store: curriculumStore,
    models: curriculumModels,
    media: {
      loadKatexAsset: curriculumMediaFactory.loadKatexAsset,
      preview: curriculumPreview,
      tts: curriculumTts,
    },
    openmaic: curriculumOpenmaic,
    swarm: curriculumSwarm,
    learning: curriculumLearning,
    anchors: curriculumAnchors,
    profiler: curriculumProfiler,
    anatomy: curriculumAnatomy,
    game: curriculumGame,
  },
  kernelHome,
  gateway: { home: homedir() },
  infra: {
    home: homedir(),
    stateRoot: infraStateRoot,
    dbPort: infraDbPort,
    cwd: process.cwd(),
  },
  research: {
    kernelHome,
    magpieChatJson: researchModelFn,
    ...(labDockerHost ? { dockerHost: labDockerHost } : {}),
    wakeMasterWorker: () => {
      void masterCompileWorker?.tick();
    },
    wakeAutoLabWorker: () => {
      void autoLabWorker?.tick();
    },
  },
  automation: {
    kernelHome,
    ...(labDockerHost ? { dockerHost: labDockerHost } : {}),
    magpieChatJson: automationMagpiePort,
    wake: () => {
      void automationWorker?.tick();
    },
  },
  sensing: () => sensingBusDeps,
  // 网图入档用的是同一个存放目录（createApp 里的 exploreStorage）。
  kernelTools: { auth: kernelAuth, dispatch: kernelDispatch, bookEngine },
  weatherJudge,
  // 参考图、以后的计划书 PDF 都存在档案自己的目录下。
  exploreStorage,
  sceneStore,
  photoStore,
  photoFreeBytes,
  ...(photoReader ? { photoReader } : {}),
  ...(reviewPricing ? { reviewPricing } : {}),
  // 中文 PDF 用的开源黑体；可用 REINLAB_PDF_FONT_FILE 指到别处。
  pdfFontFile,
  realModelsEnabled: realModels,
  auth: {
    issuer: config.SUPABASE_URL.replace(/\/$/, "") + "/auth/v1",
    secret: config.SUPABASE_JWT_SECRET
      ? new TextEncoder().encode(config.SUPABASE_JWT_SECRET)
      : undefined,
  },
});
if (realModels) {
  // The kernel's model egress: run token in, host-held key out. One usage row
  // per provider request; nothing else writes this request's usage.
  registerMessagesProxy(app, {
    auth: kernelAuth,
    forward: (request: Request) => fetch(request, { redirect: "error" }),
    record: async (usage) => {
      await database.withAccount(usage.account, async (client) => {
        await recordUsage(client, { ...usage, reasoningTokens: null });
        // 花了多少就记到这份档案本月的账上：可用额度会真的变少，不用人去盯用量表。
        // 费用只取网关/代理按实际供应商价格算出的值，不跨供应商套用 main.ts 默认单价。
        await recordSpend(client, {
          account: usage.account,
          dossier: usage.dossier,
          costCny: usage.costCny,
        }).catch(() => undefined);
      });
    },
    now: () => Math.floor(Date.now() / 1000),
    providerBaseUrl,
    providerKey: providerKey ?? "",
    // 设置页：按 run 选的型号挑供应商、带价格（key 解密只在进程内）。
    resolve: async ({ account, run }) => {
      const resolved = await database
        .withAccountSnapshot(account, (client) =>
          resolveRunModel(client, account, run, settingsDeps, {
            protocol: "anthropic-messages",
          }),
        )
        .catch(() => null);
      if (!resolved) return null;
      return {
        api: resolved.api,
        baseURL: resolved.baseURL,
        apiKey: resolved.apiKey,
        modelId: resolved.modelId,
        providerId: resolved.providerId,
        price: resolved.price,
        session: resolved.session,
      };
    },
    // 历史兜底 provider 标签；实际 providerId 取 resolve 结果。
    provider: providerLabel,
    ...(providerSession ? { providerSession } : {}),
    spendGuard: swarmSpendGuard,
    gateway: { db: database, now: () => Date.now() },
  });
  registerOpenAiProxy(app, {
    auth: kernelAuth,
    now: () => Math.floor(Date.now() / 1000),
    resolve: async ({ account, run, protocol }) => {
      const resolved = await database
        .withAccountSnapshot(account, (client) =>
          resolveRunModel(client, account, run, settingsDeps, {
            ...(protocol ? { protocol } : {}),
          }),
        )
        .catch(() => null);
      if (!resolved) return null;
      return {
        api: resolved.api,
        baseURL: resolved.baseURL,
        apiKey: resolved.apiKey,
        modelId: resolved.modelId,
        providerId: resolved.providerId,
        price: resolved.price,
        session: resolved.session,
      };
    },
    record: async (usage) => {
      await database.withAccount(usage.account, async (client) => {
        await recordUsage(client, {
          ...usage,
          reasoningTokens: null,
        });
        await recordSpend(client, { account: usage.account, dossier: usage.dossier, costCny: usage.costCny }).catch(() => undefined);
      });
    },
    spendGuard: swarmSpendGuard,
    gateway: { db: database, now: () => Date.now() },
  });
}
// Search / Fetch API：内核的 web_search / web_fetch 走这里；默认零费用公网通道，
// 无需官方 DEEPSEEK_API_KEY 也能工作，宿主密钥不外发。
registerWebToolsProxy(app, deepseekWebToolsDeps);
// 后台拆解兜底：每 30 秒扫一次素材夹（启动时序不确定时也能接上）
{
  const { startRefSweeper } = await import("./creative/ref-jobs");
  const { appendEvents } = await import("./creative/events");
  const { recordBreakdownUsage } = await import("./creative/vision-usage");
  startRefSweeper({
    folder: `${homedir()}/ReinLab素材`,
    ...(videoDeps.ffmpegPath ? { ffmpegPath: videoDeps.ffmpegPath } : {}),
    ...(localSecrets.ARK_API_KEY ? { vision: { apiKey: localSecrets.ARK_API_KEY } } : {}),
    onFocus: (info, origin) => {
      if (!origin) return;
      void database
        .withAccount(origin.account, (c) =>
          appendEvents(c, { account: origin.account, dossier: origin.dossier }, [
            { type: "creative.focus", data: { runId: origin.runId ?? "", mode: "creative_director", step: info.step, refs: [], progress: { done: info.done, total: info.total }, detail: info.detail } },
          ]),
        )
        .catch(() => undefined);
    },
    onRef: (event, origin) => {
      if (!origin) return;
      void database
        .withAccount(origin.account, (c) => appendEvents(c, { account: origin.account, dossier: origin.dossier }, [{ type: "creative.ref", data: event }]))
        .catch(() => undefined);
    },
    onUsage: (usage, origin) => (origin ? recordBreakdownUsage(database, origin.account, origin.dossier, origin.runId, usage) : undefined),
  });
}

// 启动即扫描本机到期动作与未终态 v2 运行，随后按租约/重试时间持续驱动。
void swarmDriver.start().catch((error) =>
  console.error(
    JSON.stringify({
      code: "SWARM_DRIVER_START_FAILED",
      message: String((error as Error)?.message ?? error).slice(0, 160),
    }),
  ),
);
void masterCompileWorker?.start().catch((error) =>
  console.error(
    JSON.stringify({
      code: "MASTER_COMPILE_START_FAILED",
      message: String((error as Error)?.message ?? error).slice(0, 160),
    }),
  ),
);
void autoLabWorker?.start().catch((error) =>
  console.error(
    JSON.stringify({
      code: "AUTO_LAB_START_FAILED",
      message: String((error as Error)?.message ?? error).slice(0, 160),
    }),
  ),
);
void automationWorker?.start().catch((error) =>
  console.error(
    JSON.stringify({
      code: "AUTOMATION_START_FAILED",
      message: String((error as Error)?.message ?? error).slice(0, 160),
    }),
  ),
);
const server = serve(
  {
    fetch: app.fetch,
    port: Number(process.env.REINLAB_WORKTREE_PORT ?? config.PORT ?? 3001),
    hostname: "0.0.0.0",
  },
  (info) => {
    console.log(JSON.stringify({ code: "CONTROL_READY", port: info.port }));
    const marker = process.argv.indexOf("--instance"),
      instance = marker < 0 ? undefined : process.argv[marker + 1];
    // 课程台：重启后只为归属正确的 queued/running 课节接回唯一 poller；
    // 同时接回 running/normalizing 的群研观察，不新建 run、不重投 OpenMAIC。
    void curriculumOpenmaic
      .recoverPollers(curriculumOwned)
      .then((count) => {
        if (count)
          console.log(
            JSON.stringify({ code: "CURRICULUM_POLLERS_RESUMED", count }),
          );
      })
      .catch((error) =>
        console.error(
          JSON.stringify({
            code: "CURRICULUM_POLLERS_RESUME_FAILED",
            message: String((error as Error)?.message ?? error).slice(0, 160),
          }),
        ),
      );
    void curriculumSwarm
      .recoverScouts(curriculumOwned)
      .then((count) => {
        if (count)
          console.log(
            JSON.stringify({ code: "CURRICULUM_SCOUTS_RESUMED", count }),
          );
      })
      .catch((error) =>
        console.error(
          JSON.stringify({
            code: "CURRICULUM_SCOUTS_RESUME_FAILED",
            message: String((error as Error)?.message ?? error).slice(0, 160),
          }),
        ),
      );
    // 后台拆解：重启后从断点接着拆（契约 §14.10）
    void (async () => {
      const { resumeRefJobs } = await import("./creative/ref-jobs");
      const { appendEvents } = await import("./creative/events");
      const { recordBreakdownUsage } = await import("./creative/vision-usage");
      const resumed = await resumeRefJobs({
        folder: `${homedir()}/ReinLab素材`,
        ...(videoDeps.ffmpegPath ? { ffmpegPath: videoDeps.ffmpegPath } : {}),
        ...(localSecrets.ARK_API_KEY ? { vision: { apiKey: localSecrets.ARK_API_KEY } } : {}),
        onFocus: (info, origin) => {
          if (!origin) return;
          void database
            .withAccount(origin.account, (client) =>
              appendEvents(client, { account: origin.account, dossier: origin.dossier }, [
                {
                  type: "creative.focus",
                  data: {
                    runId: origin.runId ?? "",
                    mode: "creative_director",
                    step: info.step,
                    refs: [],
                    progress: { done: info.done, total: info.total },
                    detail: info.detail,
                  },
                },
              ]),
            )
            .catch(() => undefined);
        },
        onRef: (event, origin) => {
          if (!origin) return;
          void database
            .withAccount(origin.account, (client) =>
              appendEvents(client, { account: origin.account, dossier: origin.dossier }, [{ type: "creative.ref", data: event }]),
            )
            .catch(() => undefined);
        },
        onUsage: (usage, origin) => {
          if (!origin) return;
          return recordBreakdownUsage(database, origin.account, origin.dossier, origin.runId, usage);
        },
      });
      if (resumed) console.log(JSON.stringify({ code: "REF_JOBS_RESUMED", count: resumed }));
    })().catch((error) => console.error(JSON.stringify({ code: "REF_JOBS_RESUME_FAILED", message: String((error as Error)?.message ?? error).slice(0, 160) })));
    if (
      nodeProcess.connected &&
      nodeProcess.send &&
      instance &&
      /^[a-f0-9-]{36}$/.test(instance)
    )
      nodeProcess.send(
        {
          type: "reinlab.control.ready",
          pid: process.pid,
          instance,
          port: info.port,
        },
        () => {},
      );
  },
);
// 待执行计划的天气监测：账户时区 08/16/23，服务停过就补一次。
// 只在真实模式开——它要真实取预报、真实调判断模型（用量记到那份计划上）。
const weatherScheduler =
  realModels && weatherJudge
    ? createWeatherScheduler({
        db: database,
        log: (event) => console.log(JSON.stringify(event)),
        runCheck: async (account, dossier, when) => {
          const outcome = await database.withAccount(account, (client) =>
            runWeatherCheck(client, account, dossier, { judge: weatherJudge, now: when }),
          );
          publishAccountEvent(account, "exploration", outcome.event);
        },
      })
    : undefined;

let stopping = false;
const shutdown = () => {
  if (stopping) return;
  stopping = true;
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  if (
    "closeIdleConnections" in server &&
    typeof server.closeIdleConnections === "function"
  )
    server.closeIdleConnections();
  const force = setTimeout(() => {
    if (
      "closeAllConnections" in server &&
      typeof server.closeAllConnections === "function"
    )
      server.closeAllConnections();
  }, 1000);
  force.unref();
  void (async () => {
    try {
      await closed;
    } finally {
      clearTimeout(force);
      swarmDriver.stop();
      masterCompileWorker?.stop();
      autoLabWorker?.stop();
      automationWorker?.stop();
      weatherScheduler?.stop();
      curriculumOpenmaic.stop();
      curriculumSwarm.stop();
      await kimodoRunner.close?.();
      await pool.end();
    }
  })().catch(() => {
    console.error(JSON.stringify({ code: "CONTROL_SHUTDOWN_FAILED" }));
    process.exitCode = 1;
  });
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
