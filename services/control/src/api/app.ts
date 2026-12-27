import { registerSession, type SessionPort } from "./session";
import {
  BrowserSessions,
  assertSameOriginWrite,
  requireAccount,
} from "./browser-session";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { secureHeaders } from "hono/secure-headers";
import type pg from "pg";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  DossierCreate,
  Dossier,
  AccountProfile,
  DossierDetail,
} from "@reinlab/contracts";
import { Database } from "../db/database";
import { createVerifier, type JwtConfig } from "./auth";
import { mutate, type ApiEnv } from "./context";
import { ApiFailure, denied } from "./errors";
import { registerKernelRuns } from "./kernel-runs";
import { registerSwarmApi } from "./swarm-api";
import { registerApprovalInbox, registerReports, decideInboxCard } from "./inbox-approvals";
import { registerDelegationApi } from "./delegation-api";
import { registerDossierApi } from "./dossier-api";
import { publishOps, registerExploreApi } from "./explore-api";
import { registerCreativeApi } from "./creative-api";
import { registerVaultApi } from "./vault-api";
import { createUploads, type Uploads } from "../explore/uploads";
import { localPhotoStore, type PhotoStore } from "../explore/photo-store";
import { publishAccountEvent } from "../dossier/service";
import type { OpsOutcome } from "../explore/service";
import type { MapConfig } from "../explore/map-config";
import { registerKernelTools, type KernelToolCall } from "./kernel-tools";
import { registerSettingsApi } from "./settings-api";
import { registerInfraApi } from "./infra-api";
import { registerResearchCaseApi } from "./research-case-api";
import { registerCurriculumApi } from "./curriculum-api";
import { registerAutomationApi } from "./automation-api";
import { pricingFromEnvironment, type PricingService } from "../budget/pricing";
import { monthlyBudgetSnapshot, currentPeriod } from "../budget";
import { mirrorRootOf, vaultRootOf } from "../creative/vault/files";
import { sharedKimodoRunner } from "../creative/vault/kimodo";
import type { CompanionVaultDeps } from "../creative/companion-vault-tools";
import { SwarmDriver } from "../swarm/driver";
import {
  evaluateSoftWatermark,
  releaseSpend,
  reserveSpend,
  settleSpend,
} from "../swarm/driver";
import { SOFT_WATERMARK_ALLOWED_OPS } from "../model/web-tools-proxy";
import { configureDocumentStore } from "../sensing/documents";
import { configureArchiveStore } from "../swarm/archive";

export async function createApp(options: {
  pool: pg.Pool;
  session?: SessionPort;
  auth: JwtConfig;
  pricing?: PricingService;
  kernel?: import("../kernel/service").KernelService;
  /** 内核默认型号与可选型号清单（模型选择器）。 */
  kernelModel?: string;
  kernelModels?: string[];
  /** 设置页 · 模型（供应商/key/价格/默认与各助手型号）。 */
  settings?: import("../settings/service").SettingsDeps;
  /** 网关运行时依赖（时钟/取数注入；缺省用系统时钟与真实 fetch）。 */
  gateway?: import("../settings/gateway").GatewayRuntimeOptions;
  /** 主机依赖注册表 / 外部集成 / 存储清理注入（design/prd/56a §5）。 */
  infra?: Omit<Partial<import("./infra-api").InfraApiOptions>, "db">;
  /** 群研的研究服务；没有就整个群研读写面不挂。 */
  swarm?: import("../swarm/service").SwarmService;
  /** 群研持久驱动；确认/干预/接单后唤醒一拍，读接口不触碰。 */
  swarmDriver?: SwarmDriver;
  /** 本机零费用 Magpie JSON 通道（用于 create_contract 定制契约）。 */
  draftContractLlm?: (
    args: {
      system: string;
      user: string;
      maxTokens?: number;
    },
    context?: import("../research/magpie").MagpieChatContext,
  ) => Promise<{ json: unknown }>;
  kernelTools?: {
    auth: import("../kernel/auth").KernelAuth;
    dispatch: (call: KernelToolCall) => Promise<unknown>;
    bookEngine?: (account: string, dossier: string, plan: import("../explore/book-job").BookPlan) => void;
  };
  /** 宿主机内核根（<kernelHome>/swarm-data 为感知 CAS 权威根，绝不挂进账户容器）。 */
  kernelHome?: string;
  /** 感知总线依赖或共享实例；未传时测试/旧装配可安全缺省。 */
  sensing?: import("../kernel/dispatch").SensingRuntimeSource;
  clarifyAuthorizationFile?: string;
  /** 地图公开配置（只含地图公开 key 与图层地址）。 */
  mapConfig?: () => MapConfig;
  /** 天气取数通道；缺省用真实 fetch。 */
  weatherTransport?: import("../explore/weather").WeatherTransport;
  /** 天气判断的模型通道；没有就只记录数据变化、不下结论。 */
  weatherJudge?: import("../explore/weather-judge").WeatherJudge;
  /** 参考图等文件的存放端口；没有就只记录资料、不存副本。 */
  exploreStorage?: import("../explore/refs").ExploreStorage;
  /** 中文 PDF 用的字体文件。 */
  pdfFontFile?: string;
  /** 离线包代取瓦片/字形的取数通道；缺省真实 fetch，测试可注入。 */
  offlineFetch?: import("../explore/offline").OfflineFetch;
  /** 照片存放根目录（通常是 kernelHome）；没给也没有 photoStore 时上传明确不可用。 */
  photoRoot?: string;
  /** 照片存放端口；测试注入临时目录更方便。 */
  photoStore?: PhotoStore;
  /** 档案所在磁盘剩余字节；缺省按未知处理（空间检查照实说不够）。 */
  photoFreeBytes?: () => Promise<number>;
  /** 读图结论的模型通道（回顾看片）；没有就只能给统计提示。 */
  photoReader?: import("../explore/photo-reader").PhotoReader;
  /** 看图的峰值费率（每百万 token 人民币）；没配就只记用量、不估价。 */
  reviewPricing?: { inputPerMillion: number; outputPerMillion: number };
  /** 建筑场景缓存与 Overpass / 高程取数通道（B4）。 */
  sceneStore?: import("../explore/scene").SceneStore;
  overpass?: import("../explore/scene").OverpassTransport;
  elevation?: import("../explore/terrain").ElevationTransport;
  /** 网图抓取通道；缺省用真实 fetch，测试可注入。 */
  refTransport?: import("../explore/refs").WeatherLikeTransport;
  /** 创作台 AI 推断路线的模型通道；没配就只记「没开」。 */
  creativeRouteInference?: import("../creative/route-agent").RouteInferenceDeps;
  /** 创作台导入原文的按章抽取通道；没配就导入直接失败。 */
  creativeImport?: import("../creative/import-job").ImportDeps;
  /** 创作台的写作助手与设定顾问；没配就照实说开不了。 */
  creativeWriter?: import("../creative/writer").WriterDeps;
  creativeAdvisor?: import("../creative/advisor").AdvisorDeps;
  /** 1C：扫正文的模型通道。 */
  creativeImpactScan?: import("../creative/scan").ScanDeps;
  /** MVP-3 3B：出片平台（Seedance + TOS + ffmpeg）。 */
  video?: import("../creative/video/pipeline").VideoDeps;
  /** MVP-2：出图的平台（可换）。 */
  imageProvider?: import("../creative/image/provider").ImageProvider;
  /** 29 号：助手会话的模型通道（带工具、多轮）。 */
  creativeAssistant?: import("../creative/assistant-session").ChatDeps;
  /** 素材浏览器（契约 §14.8）。 */
  browser?: import("../creative/browser").BrowserDeps;
  /** download_video（契约 §14.7）：yt-dlp + 公共素材文件夹。 */
  creativeDownload?: import("../creative/download").DownloadDeps;
  /** DeepSeek Search / Fetch（§15.4，和路线 agent 同一把 key）。 */
  creativeWeb?: { baseUrl: string; apiKey: string } | null;
  /** 能看图的模型（look / 42 五轨拆解）。 */
  creativeVision?: import("../creative/breakdown-vlm").VisionConfig | null;
  /** 42 公共资产库：文件仓/镜像/上游与 Mesh2Motion 固定清单（测试注入）。 */
  creativeVault?: import("./vault-api").VaultApiOptions;
  /** 29 号：自然语言规则判定。 */
  creativeRuleJudge?: import("../creative/rule-judge").JudgeDeps;
  /** 创作台路网导入的取数通道；缺省真实 Overpass。 */
  creativeOverpass?: import("../creative/network").OverpassTransport;
  realModelsEnabled?: boolean;
  /** 课程台（CURR）服务；没注入就不挂载 /v1/curriculum/*。 */
  curriculum?: import("./curriculum-api").CurriculumApiOptions;
  /** 探索台群研导演简报综合模型（复用课程台 ModelService）。 */
  delegationModels?: import("../curriculum/models").ModelService;
  /** 56：自动化引擎（AUTO）API 依赖；worker 由 main.ts 启停，这里只注入读 CAS 与唤醒。 */
  automation?: {
    kernelHome?: string;
    magpieChatJson?: import("../automation/assistant/oncall").MagpieJsonPort;
    labExecRunner?: import("../kernel/lab-exec").LabExecRunner;
    dockerHost?: string;
    wake?: () => void | Promise<void>;
  };
  /** 研究案卷工作台（55a）：定稿/资料库/自研实验室接线。 */
  research?: {
    kernelHome?: string;
    magpieChatJson?: typeof import("../research/magpie").magpieChatJson;
    labExecRunner?: import("../kernel/lab-exec").LabExecRunner;
    dockerHost?: string;
    wakeMasterWorker?: () => void | Promise<void>;
    wakeAutoLabWorker?: () => void | Promise<void>;
  };
  testOnlyRuntimeModelTransport?: (body: Buffer) => Promise<Response>;
  testOnlyClarifyModelTransport?: (body: Buffer) => Promise<Response>;
}) {
  if (
    ((options.testOnlyClarifyModelTransport ||
      options.testOnlyRuntimeModelTransport) &&
      process.env.NODE_ENV !== "test") ||
    (options.realModelsEnabled &&
      (process.env.CI || process.env.NODE_ENV === "test"))
  )
    throw new ApiFailure(
      "TEST_DEPENDENCY_FORBIDDEN",
      503,
      "模型fixture不可用于生产。",
    );
  const database = new Database(options.pool);
  await database.assertSafeRole();
  if (options.kernelHome) {
    configureDocumentStore({ database, kernelHome: options.kernelHome });
    configureArchiveStore({ database, kernelHome: options.kernelHome });
  }
  // 浏览器不再用 Bearer 认身份（越权入口整个去掉）。这里仍校验 JWT 配置：
  // 半套配置直接拒绝启动，不让它以「反正不用」的名义留在运行态。
  createVerifier(options.auth);
  const sessions = new BrowserSessions(options.pool);
  /** 这个 app 实例处理过的账户：未显式注入驱动时作为本地驱动的扫描范围。 */
  const touchedAccounts = new Set<string>();
  const app = new Hono<ApiEnv>();
  app.use("*", secureHeaders());
  const tooLarge = (c: any) =>
    c.json({ code: "PAYLOAD_TOO_LARGE", message: "请求内容过大。" }, 413);
  const smallBody = bodyLimit({ maxSize: 1024 * 1024, onError: tooLarge });
  // 课程台材料上传单独放宽到 45 MiB（含 base64 PDF）；只精确放行这一条 POST。
  const curriculumUploadBody = bodyLimit({
    maxSize: 45 * 1024 * 1024,
    onError: tooLarge,
  });
  const isCurriculumUploadPath = (method: string, pathname: string) =>
    method === "POST" &&
    /^\/v1\/curriculum\/dossiers\/[^/]+\/materials\/upload$/.test(pathname);
  // 42：五轨拆解要一次收下含 base64 的整个 JSON（最多 6×256 KiB 原图 + 遥测），只精确放行这一条。
  const largeBody = bodyLimit({ maxSize: 16 * 1024 * 1024, onError: tooLarge });
  const isVaultDecompositionPath = (method: string, pathname: string) =>
    method === "POST" && pathname === "/v1/creative/vault/decompositions";
  // 照片续传是分块流式接收：tus 自己按 8 MB 分片处理，这里不能再按整包截断。
  const isUploadsPath = (pathname: string) => /^\/v1\/explore\/uploads(\/|$)/.test(pathname);
  // 分镜预演与 PRD 52 实景上传是 multipart（视频/原图），bodyLimit 会吃掉 multipart 流，这里整段跳过、由路由自己限量。
  const isShotPreviewPath = (pathname: string) => /^\/v1\/creative\/worlds\/[^/]+\/shots\/[^/]+\/preview$/.test(pathname);
  const isScoutUploadPath = (pathname: string) => /^\/v1\/creative\/worlds\/[^/]+\/scout\/upload$/.test(pathname);
  const isBlenderImportPath = (pathname: string) => /^\/v1\/creative\/worlds\/[^/]+\/places\/[^/]+\/blender\/import$/.test(pathname);
  // 创作台上传 Azgaar 导出的 GeoJSON：整份文件一次收，上限 8 MB（其余接口仍 1 MB）。
  const isCreativeAssetPath = (pathname: string) => /^\/v1\/creative\/worlds\/[^/]+\/assets$/.test(pathname);
  // 参考图、计划书地图快照（自身上限 4 MB）要能收几 MB 的图；其余接口仍然只收 1MB。
  const imageBody = bodyLimit({ maxSize: 8 * 1024 * 1024, onError: tooLarge });
  app.use("/v1/*", (c, next) => {
    const pathname = new URL(c.req.url).pathname;
    if (isUploadsPath(pathname)) return next();
    if (isVaultDecompositionPath(c.req.method, pathname)) return largeBody(c, next);
    if (c.req.method === "POST" && (isShotPreviewPath(pathname) || isScoutUploadPath(pathname) || isBlenderImportPath(pathname))) return next();
    if (c.req.method === "POST" && /^\/v1\/explore\/plans\/[^/]+\/(refs|snapshots)$/.test(pathname))
      return imageBody(c, next);
    if (c.req.method === "POST" && isCreativeAssetPath(pathname)) return imageBody(c, next);
    if (isCurriculumUploadPath(c.req.method, pathname))
      return curriculumUploadBody(c, next);
    return smallBody(c, next);
  });
  app.use("/v1/*", async (c, next) => {
    // 全部业务接口（含 SSE）只认 HttpOnly 会话 Cookie；写操作另校验同源 + 防伪造头。
    const pathname0 = new URL(c.req.url).pathname;
    const accountId = await requireAccount(c, sessions);
    c.set("accountId", accountId);
    touchedAccounts.add(accountId);
    // 上传走 tus：Origin 由浏览器决定，改由 tus 钩子校验会话 + X-ReinLab-CSRF。
    if (c.req.method !== "GET" && c.req.method !== "HEAD" && !isUploadsPath(pathname0))
      assertSameOriginWrite(c);
    const exists = await database.withAccount(c.get("accountId"), (client) =>
      client.query("select id from account where id=$1", [c.get("accountId")]),
    );
    if (!exists.rowCount)
      throw new ApiFailure("ACCOUNT_NOT_READY", 404, "账户尚未完成初始化。");
    // 只放开这几种 DELETE：都是逻辑删除，不删原件。
    const pathname = new URL(c.req.url).pathname;
    if (
      c.req.method === "DELETE" &&
      !/^\/v1\/dossiers\/[^/]+\/artifacts\/[^/]+$/.test(pathname) &&
      !/^\/v1\/profiles\/[^/]+$/.test(pathname) &&
      !/^\/v1\/explore\/plans\/[^/]+\/refs\/[^/]+$/.test(pathname) &&
      !/^\/v1\/explore\/plans\/[^/]+\/photos\/[^/]+$/.test(pathname) &&
      !/^\/v1\/creative\/asset-library\//.test(pathname) &&
      !/^\/v1\/creative\/assets\/[^/]+$/.test(pathname) &&
      !/^\/v1\/creative\/vault\/assets\/[^/]+$/.test(pathname) &&
      !/^\/v1\/settings\/providers\/[^/]+$/.test(pathname) &&
      !/^\/v1\/creative\/browser\/sites(\/|$)/.test(pathname) &&
      !/^\/v1\/creative\/worlds\/[^/]+\/scout\/refs\/[^/]+$/.test(pathname) &&
      !/^\/v1\/research\/skills\/[^/]+$/.test(pathname)
    )
      throw new ApiFailure("SCOPE_DENIED", 403, "危险删除操作不开放。");
    await next();
  });
  app.use("/internal/*", () => {
    throw new ApiFailure("SCOPE_DENIED", 403, "账户容器调用尚未通过验证。");
  });
  registerSession(app, { identity: options.session, sessions });
  app.get("/health", (c) => c.json({ status: "ok" }));
  app.get("/v1/me", async (c) =>
    database.withAccount(c.get("accountId"), async (client) => {
      const account = await client.query(
        "select id,display_name,monthly_budget_cny from account where id=$1",
        [c.get("accountId")],
      );
      if (!account.rowCount)
        throw new ApiFailure("ACCOUNT_NOT_READY", 404, "账户尚未完成初始化。");
      return c.json(
        AccountProfile.parse(
          JSON.parse(
            JSON.stringify({
              id: account.rows[0].id,
              displayName: account.rows[0].display_name,
              monthlyBudgetCny: Number(account.rows[0].monthly_budget_cny),
              budget: await monthlyBudgetSnapshot(client),
              // 本机只有新内核：不再有 OpenScience 机器状态。
              machine: null,
            }),
          ),
        ),
      );
    }),
  );
  registerApprovalInbox(app, database, options.kernel ? (id) => options.kernel!.isLive(id) : undefined);
  registerReports(app, database);
  {
    const automationKernelHome = options.automation?.kernelHome ?? options.kernelHome;
    const automationMagpie =
      options.automation?.magpieChatJson ?? options.research?.magpieChatJson;
    const automationLabRunner =
      options.automation?.labExecRunner ?? options.research?.labExecRunner;
    const automationDockerHost =
      options.automation?.dockerHost ?? options.research?.dockerHost;
    registerAutomationApi(app, {
      db: database,
      ...(automationKernelHome ? { kernelHome: automationKernelHome } : {}),
      ...(automationMagpie ? { magpieChatJson: automationMagpie } : {}),
      ...(automationLabRunner ? { labExecRunner: automationLabRunner } : {}),
      ...(automationDockerHost ? { dockerHost: automationDockerHost } : {}),
      ...(options.automation?.wake ? { wake: options.automation.wake } : {}),
      ...(options.swarm ? { swarm: options.swarm } : {}),
      ...(options.swarmDriver ? { swarmDriver: options.swarmDriver } : {}),
    });
  }
  registerDossierApi(app, database, {
    onLazyMasterDirty: () => {
      void Promise.resolve(options.research?.wakeMasterWorker?.()).catch(() => undefined);
    },
  });
  if (options.curriculum)
    registerCurriculumApi(app, database, options.curriculum);
  // 照片目录：默认由宿主给根目录，测试可以直接注入一个临时目录。
  const photoStore = options.photoStore ?? (options.photoRoot ? localPhotoStore(options.photoRoot) : undefined);
  let uploads: Uploads | null = null;
  if (photoStore)
    uploads = createUploads({
      db: database,
      sessions,
      store: photoStore,
      deps: {
        store: photoStore,
        ...(options.photoFreeBytes ? { freeBytes: options.photoFreeBytes } : {}),
      },
      publish: (account, event) => publishAccountEvent(account, "exploration", event as never),
    });
  if (uploads)
    for (const path of ["/v1/explore/uploads", "/v1/explore/uploads/*"] as const)
      app.all(path, (c) => uploads!.handle(c.req.raw));

  registerExploreApi(app, database, {
    mapConfig: options.mapConfig,
    ...(options.sceneStore ? { sceneStore: options.sceneStore } : {}),
    ...(options.overpass ? { overpass: options.overpass } : {}),
    ...(options.elevation ? { elevation: options.elevation } : {}),
    ...(photoStore ? { photoStore } : {}),
    ...(options.photoFreeBytes ? { photoFreeBytes: options.photoFreeBytes } : {}),
    weatherTransport: options.weatherTransport,
    weatherJudge: options.weatherJudge,
    exploreStorage: options.exploreStorage,
    pdfFontFile: options.pdfFontFile,
    offlineFetch: options.offlineFetch,
  });
  const swarmDriver = options.swarm
    ? (options.swarmDriver ??
      new SwarmDriver({
        db: database,
        listAccounts: () => [...touchedAccounts],
        onExecuteAction: (action) => options.swarm!.executeDriverAction(action),
        ...(options.kernel ? { isLive: (runId: string) => options.kernel!.isLive(runId) } : {}),
        onActionFailed: (action, error, kind) =>
          options.swarm!.onDriverActionFailed(action, error, kind),
      }))
    : undefined;
  registerResearchCaseApi(app, {
    db: database,
    ...(options.swarm ? { swarm: options.swarm } : {}),
    ...(options.research?.kernelHome ?? options.kernelHome
      ? { kernelHome: options.research?.kernelHome ?? options.kernelHome }
      : {}),
    ...(options.research?.magpieChatJson
      ? { magpieChatJson: options.research.magpieChatJson }
      : {}),
    ...(options.research?.labExecRunner
      ? { labExecRunner: options.research.labExecRunner }
      : {}),
    ...(options.research?.dockerHost
      ? { dockerHost: options.research.dockerHost }
      : {}),
    ...(swarmDriver
      ? {
          wakeDriver: async () => {
            await swarmDriver.tick().catch(() => undefined);
          },
        }
      : {}),
    ...(options.research?.wakeMasterWorker
      ? { wakeMasterWorker: options.research.wakeMasterWorker }
      : {}),
    ...(options.research?.wakeAutoLabWorker
      ? { wakeAutoLabWorker: options.research.wakeAutoLabWorker }
      : {}),
  });
  // 49：04 素材 / 出图 / 出片共用同一套依赖；没配某项时工具自己说人话不可用。
  const kimodoRunner = options.creativeVault?.kimodoRunner ?? sharedKimodoRunner();
  const vaultMirrorRoot = mirrorRootOf(options.creativeVault?.mirrorRoot);
  const companionVault: CompanionVaultDeps = {
    root: vaultRootOf(options.creativeVault?.root),
    mirrorRoot: vaultMirrorRoot,
    mesh2motion: options.creativeVault?.mesh2motion ?? { vaultCacheRoot: join(vaultMirrorRoot, "mesh2motion") },
    ...(options.creativeVault?.vision ? { vision: options.creativeVault.vision } : {}),
    ...(options.creativeVision ? { vision: options.creativeVision } : {}),
    ...(options.creativeVault?.polyhaven ? { polyhaven: options.creativeVault.polyhaven } : {}),
    ...(options.creativeDownload ? { download: options.creativeDownload } : {}),
    ...(options.creativeVault?.download ? { download: options.creativeVault.download } : {}),
    ...(options.creativeVault?.downloadFn ? { downloadFn: options.creativeVault.downloadFn } : {}),
    ...(options.imageProvider ? { imageProvider: options.imageProvider } : {}),
    ...(options.video ? { video: options.video } : {}),
    ...(options.settings ? { settings: options.settings } : {}),
    ...(kimodoRunner ? { kimodoRunner } : {}),
    ...(options.swarm ? { swarm: options.swarm } : {}),
    ...(swarmDriver ? { swarmDriver } : {}),
  };
  registerVaultApi(app, database, {
    ...(options.imageProvider ? { imageProvider: options.imageProvider } : {}),
    ...(options.creativeVision ? { vision: options.creativeVision } : {}),
    ...(options.creativeDownload ? { download: options.creativeDownload } : {}),
    ...(options.creativeVault ?? {}),
    kimodoRunner,
  });
  registerCreativeApi(app, database, {
    ...(options.creativeRouteInference ? { routeInference: options.creativeRouteInference } : {}),
    ...(options.creativeImport ? { importExtraction: options.creativeImport } : {}),
    ...(options.creativeWriter ? { writer: options.creativeWriter } : {}),
    ...(options.creativeAdvisor ? { advisor: options.creativeAdvisor } : {}),
    ...(options.creativeImpactScan ? { impactScan: options.creativeImpactScan } : {}),
    ...(options.creativeRuleJudge ? { ruleJudge: options.creativeRuleJudge } : {}),
    ...(options.imageProvider ? { imageProvider: options.imageProvider } : {}),
    ...(options.video ? { video: options.video } : {}),
    ...(options.browser ? { browser: options.browser } : {}),
    ...(options.creativeOverpass ? { overpass: options.creativeOverpass } : {}),
    ...(options.creativeAssistant ? { assistant: options.creativeAssistant } : {}),
    ...(options.kernel ? { kernel: options.kernel } : {}),
    ...(options.settings ? { settings: options.settings } : {}),
    ...(options.swarm ? { swarm: options.swarm } : {}),
    ...(swarmDriver ? { swarmDriver } : {}),
    vault: companionVault,
  });
  app.post("/v1/approvals/:id/decide", async (c) => {
    // 群研的四张卡由群研服务自己处理：它要改运行状态，并在事务外把负责人续起来。
    if (options.swarm) {
      const body = (await c.req.json().catch(() => ({}))) as {
        decision?: unknown;
        answers?: unknown;
      };
      const handled = await options.swarm.decideCard(
        c.get("accountId"),
        c.req.param("id"),
        body,
      );
      if (handled) return c.json({ state: handled.state, runId: handled.runId, note: handled.note });
    }
    let applied: OpsOutcome | null = null;
    const card = await decideInboxCard(
      c,
      database,
      (account, runId, prompt) => {
        // 回答之后接着跑同一段任务；失败不影响这次决定本身。
        void options.kernel?.resumeAfterAnswer(account, runId, prompt).catch(() => {});
      },
      // 计划修改卡批准后，事务提交完再推给页面。
      (outcome) => {
        applied = outcome;
      },
    );
    if (applied) publishOps(c.get("accountId"), applied);
    if (card) return card;
    throw denied();
  });
  if (options.settings)
    registerSettingsApi(app, {
      db: database,
      settings: options.settings,
      ...(options.gateway ? { gateway: options.gateway } : {}),
    });
  // 主机级基础设施：依赖注册表/基线、外部集成、存储清理（权限由 REINLAB_INFRA_ADMIN_ACCOUNT_ID 控制）。
  registerInfraApi(app, {
    db: database,
    ...(options.settings ? { settings: options.settings } : {}),
    ...(options.gateway ? { gateway: options.gateway } : {}),
    ...(options.kernelHome ? { kernelHome: options.kernelHome } : {}),
    ...(options.infra ?? {}),
  });

  // 创作台会话（顾问/写作助手）也走这条路由，所以没有内核服务时照样要挂上。
  if (options.kernel || options.creativeWriter || options.creativeAdvisor)
    registerKernelRuns(app, {
      db: database,
      ...(options.kernel ? { kernel: options.kernel } : {}),
      ...(options.kernelModel ? { model: options.kernelModel } : {}),
      ...(options.kernelModels?.length ? { models: options.kernelModels } : {}),
      ...(options.settings ? { settings: options.settings } : {}),
      ...(options.swarm ? { swarm: options.swarm } : {}),
      ...(options.creativeWriter || options.creativeAdvisor
        ? {
            creative: {
              ...(options.creativeAdvisor ? { advisor: options.creativeAdvisor } : {}),
    ...(options.creativeImpactScan ? { impactScan: options.creativeImpactScan } : {}),
    ...(options.creativeRuleJudge ? { ruleJudge: options.creativeRuleJudge } : {}),
    ...(options.imageProvider ? { imageProvider: options.imageProvider } : {}),
    ...(options.video ? { video: options.video } : {}),
    ...(options.browser ? { browser: options.browser } : {}),
              ...(options.creativeWriter ? { writer: options.creativeWriter } : {}),
              ...(options.creativeAssistant ? { chat: options.creativeAssistant } : {}),
              ...(options.creativeDownload ? { download: options.creativeDownload } : {}),
              ...(options.creativeWeb ? { web: options.creativeWeb } : {}),
              ...(options.creativeVision ? { vision: options.creativeVision } : {}),
              vault: companionVault,
            },
          }
        : {}),
    });
  let exploreSwarm: import("./delegation-api").ExploreSwarmBridge | undefined;
  if (options.swarm && swarmDriver) {
    registerSwarmApi(app, {
      db: database,
      swarm: options.swarm,
      ...(options.kernel ? { kernel: options.kernel } : {}),
      ...(options.kernelModel ? { model: options.kernelModel } : {}),
      ...(options.kernelModels?.length ? { models: options.kernelModels } : {}),
      ...(options.settings ? { settings: options.settings } : {}),
      ...(options.draftContractLlm ? { draftContractLlm: options.draftContractLlm } : {}),
      driver: swarmDriver,
    });
    // 跨台委托（契约 §6）：探索台复用课程台式自动放行 / 补催 / 导演简报综合 / 一键落图。
    exploreSwarm = registerDelegationApi(app, database, options.swarm, options.kernel, {
      ...(options.delegationModels ? { models: options.delegationModels } : {}),
      ...(options.exploreStorage ? { exploreStorage: options.exploreStorage } : {}),
      ...(options.draftContractLlm ? { draftContractLlm: options.draftContractLlm } : {}),
      driver: swarmDriver,
      publishExplore: (account, outcome) => publishOps(account, outcome),
    });
  }
  if (options.kernelTools)
    registerKernelTools(app, {
      auth: options.kernelTools.auth,
      db: database,
      now: () => Math.floor(Date.now() / 1000),
      dispatch: options.kernelTools.dispatch,
      // 49：即使没配下载/联网/视觉，也把 04 素材与出图/出片依赖接上；缺项由工具自己说不可用。
      creativeTools: {
        db: database,
        ...(options.creativeDownload ? { download: options.creativeDownload } : {}),
        ...(options.creativeWeb ? { web: options.creativeWeb } : {}),
        ...(options.creativeVision ? { vision: options.creativeVision } : {}),
        vault: companionVault,
      },
      // 研究插件在步骤边界来取待送消息：控制面只读，送达由会话里出现消息确认。
      ...(options.swarm
        ? {
            inboxFor: async (input: { account: string; run: string; member: string }) =>
              // 取即领走：同一条消息只会交给一个步骤一次（B15）。
              options.swarm!.pendingFor(input.account, input.run, input.member, true),
          }
        : {}),
      // 用户插话不走工具返回（模型会当注入拒掉）：改走 DSH 原生收件箱，见 swarm/service.deliverToInbox。
      ...(options.kernelTools.bookEngine ? { bookEngine: options.kernelTools.bookEngine } : {}),
      ...(options.sensing ? { sensing: options.sensing } : {}),
      // 网图入档和页面上传用同一个存放目录。
      ...(options.exploreStorage ? { exploreStorage: options.exploreStorage } : {}),
      ...(options.refTransport ? { refTransport: options.refTransport } : {}),
      ...(options.photoReader ? { photoReader: options.photoReader } : {}),
      ...(photoStore ? { photoStore } : {}),
      ...(options.reviewPricing ? { reviewPricing: options.reviewPricing } : {}),
      ...(exploreSwarm ? { exploreSwarm } : {}),
      // 白模 / 楼影工具：同一份场景缓存与取数通道。
      lightOptions: {
        db: database,
        ...(options.sceneStore ? { sceneStore: options.sceneStore } : {}),
        ...(options.overpass ? { overpass: options.overpass } : {}),
        ...(options.elevation ? { elevation: options.elevation } : {}),
        publish: (account: string, event: Record<string, unknown>) =>
          publishAccountEvent(account, "exploration", event as never),
      },
    });
  app.notFound((c) =>
    c.json({ code: "NOT_FOUND", message: "接口不存在。" }, 404),
  );
  app.onError((error, c) => {
    if (error instanceof ApiFailure)
      return c.json({ code: error.code, message: error.message, ...(error.extra ?? {}) }, error.status);
    console.error(
      JSON.stringify({
        code: "API_UNEXPECTED",
        path: c.req.path,
        message: String((error as Error)?.message ?? error).slice(0, 300),
      }),
    );
    return c.json(
      { code: "INTERNAL_ERROR", message: "服务暂时无法处理请求，请稍后重试。" },
      500,
    );
  });
  return app;
}


/**
 * 模型 / 搜索代理共用的费用预留适配器：
 * 只对 v2 群研运行生效（其他模式保持旧行为），预留/结算/释放都走 swarm_spend_hold。
 * 用量未知时写 unknown 且 actual_cny=null，绝不把未知记成 0。
 */
export function createSwarmSpendGuard(
  database: Database,
  options: {
    inputPerMillion?: number;
    outputPerMillion?: number;
    cacheReadPerMillion?: number;
  } = {},
) {
  const nonNegativeRate = (value: unknown): number | undefined => {
    if (value === undefined || value === null || value === "") return undefined;
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric >= 0 ? numeric : undefined;
  };
  /** 未配价模型的峰值费率兜底：先看注入配置，再看环境变量（REINLAB_ / 普通两套名字）。 */
  const fallbackRates = (): { input: number; output: number; cacheRead: number } | null => {
    const input =
      nonNegativeRate(options.inputPerMillion) ??
      nonNegativeRate(process.env.REINLAB_MODEL_INPUT_CNY_PER_MILLION) ??
      nonNegativeRate(process.env.MODEL_INPUT_CNY_PER_MILLION);
    const output =
      nonNegativeRate(options.outputPerMillion) ??
      nonNegativeRate(process.env.REINLAB_MODEL_OUTPUT_CNY_PER_MILLION) ??
      nonNegativeRate(process.env.MODEL_OUTPUT_CNY_PER_MILLION);
    const cacheRead =
      nonNegativeRate(options.cacheReadPerMillion) ??
      nonNegativeRate(process.env.REINLAB_MODEL_CACHE_READ_CNY_PER_MILLION) ??
      nonNegativeRate(process.env.MODEL_CACHE_READ_CNY_PER_MILLION) ??
      0.02;
    if (input === undefined || output === undefined) return null;
    return { input, output, cacheRead };
  };
  const runInfo = async (
    client: pg.PoolClient,
    account: string,
    run: string,
  ): Promise<{ maxCny: number; finishReserveCny: number } | null> => {
    const row = (
      await client.query(
        "select state, driver_version, contract from swarm_run where account_id=$1 and run_id=$2",
        [account, run],
      )
    ).rows[0] as { state?: unknown; driver_version?: unknown; contract?: unknown } | undefined;
    if (!row || Number(row.driver_version ?? 0) < 2) return null;
    const contract = (row.contract ?? null) as {
      budget?: { maxCny?: unknown; finishReserveCny?: unknown };
    } | null;
    const maxCny = Number(contract?.budget?.maxCny ?? 0);
    if (!Number.isFinite(maxCny) || maxCny <= 0) return { maxCny: 0, finishReserveCny: 0 };
    const state = String(row.state ?? "");
    const windDownState = state === "near_limit" || state === "finishing" || state === "awaiting_review";
    const explicitReserve = Number(contract?.budget?.finishReserveCny ?? NaN);
    const defaultReserve = maxCny >= 3 ? Math.min(Number((maxCny * 0.12).toFixed(2)), 3.0) : 0;
    const finishReserveCny = windDownState
      ? 0
      : Number.isFinite(explicitReserve) && explicitReserve >= 0
        ? Math.min(explicitReserve, maxCny * 0.3)
        : defaultReserve;
    return { maxCny, finishReserveCny };
  };
  const skippedNotFound = (error: unknown) =>
    error instanceof ApiFailure && error.code === "SPEND_HOLD_NOT_FOUND";
  return {
    reserve: async (input: {
      account: string;
      dossier: string;
      run: string;
      requestKey: string;
      reservedCny?: number | null;
      inputTokensUpper?: number;
      outputTokensUpper?: number;
    }) =>
      database.withAccount(input.account, async (client) => {
        // 先按 run 类型裁决：非 v2 运行直接放行，未配价模型也不会被全局 guard 误杀。
        const info = await runInfo(client, input.account, input.run);
        if (!info) return { ok: true, skipped: true } as const;
        if (!(info.maxCny > 0)) return { ok: true, skipped: true } as const;
        let reservedCny: number | null = null;
        if (input.reservedCny !== undefined && input.reservedCny !== null) {
          const numeric = Number(input.reservedCny);
          if (Number.isFinite(numeric) && numeric >= 0) reservedCny = numeric;
        }
        if (reservedCny === null) {
          const rates = fallbackRates();
          const inputUpper = Number(input.inputTokensUpper);
          const outputUpper = Number(input.outputTokensUpper);
          if (
            !rates ||
            !Number.isFinite(inputUpper) ||
            inputUpper < 0 ||
            !Number.isFinite(outputUpper) ||
            outputUpper < 0
          )
            throw new ApiFailure(
              "BUDGET_EXCEEDED",
              402,
              "模型价格未知或不可用，无法估算本次调用的费用上界。",
            );
          const computed = (inputUpper * rates.input + outputUpper * rates.output) / 1_000_000;
          if (!Number.isFinite(computed) || computed < 0)
            throw new ApiFailure(
              "BUDGET_EXCEEDED",
              402,
              "模型价格未知或不可用，无法估算本次调用的费用上界。",
            );
          reservedCny = Number(computed.toFixed(6));
        }
        const hold = await reserveSpend(client, {
          account: input.account,
          runId: input.run,
          requestKey: input.requestKey,
          reservedCny,
          maxCny: info.maxCny,
          ...(info.finishReserveCny > 0 ? { finishReserveCny: info.finishReserveCny } : {}),
        });
        return { allowed: true, hold } as const;
      }),
    settle: async (input: {
      account: string;
      dossier: string;
      run: string;
      requestKey: string;
      known: boolean;
      actualCny: number | null;
      usage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number };
      reservation?: unknown;
    }) =>
      database.withAccount(input.account, async (client) => {
        const info = await runInfo(client, input.account, input.run);
        if (!info) return { skipped: true } as const;
        let resolvedActual: number | null =
          input.known &&
          input.actualCny !== null &&
          input.actualCny !== undefined &&
          Number.isFinite(Number(input.actualCny))
            ? Number(input.actualCny)
            : null;
        // 网关未配置单模型 price 但响应报回了真实 token 用量时，用同一份峰值费率兜底结算，
        // 避免所有真实调用都卡成 unknown 永久占着保守预留额。
        if (
          resolvedActual === null &&
          input.usage &&
          typeof input.usage.inputTokens === "number" &&
          typeof input.usage.outputTokens === "number"
        ) {
          const rates = fallbackRates();
          if (rates) {
            const computed =
              (input.usage.inputTokens * rates.input +
                input.usage.outputTokens * rates.output +
                (input.usage.cacheReadTokens ?? 0) * rates.cacheRead) /
              1_000_000;
            if (Number.isFinite(computed) && computed >= 0) {
              resolvedActual = Number(computed.toFixed(6));
            }
          }
        }
        const known = resolvedActual !== null;
        try {
          const hold = await settleSpend(client, {
            account: input.account,
            runId: input.run,
            requestKey: input.requestKey,
            known,
            ...(known ? { actualCny: resolvedActual! } : {}),
          });
          return { hold } as const;
        } catch (error) {
          if (skippedNotFound(error)) return { skipped: true } as const;
          throw error;
        }
      }),
    release: async (input: {
      account: string;
      dossier: string;
      run: string;
      requestKey: string;
      reservation?: unknown;
    }) =>
      database.withAccount(input.account, async (client) => {
        const info = await runInfo(client, input.account, input.run);
        if (!info) return { skipped: true } as const;
        try {
          const hold = await releaseSpend(client, {
            account: input.account,
            runId: input.run,
            requestKey: input.requestKey,
          });
          return { hold } as const;
        } catch (error) {
          if (skippedNotFound(error)) return { skipped: true } as const;
          throw error;
        }
      }),
  };
}

/**
 * web-tools-proxy 静态软水位策略：v2 运行到 near_limit / finishing 或 80% 软水位时
 * 拒绝新开 search 和未命中的 fetch；已在 source_hit 记录的 URL 仍可复读。
 */
export function createSwarmWebToolsPolicy(database: Database) {
  return async (input: {
    account: string;
    run: string;
    operation: "search" | "fetch" | "submit_fetch";
    url?: string;
  }): Promise<{
    allowed: boolean;
    code?: string;
    message?: string;
    remaining?: Record<string, unknown>;
    allowedOps?: string[];
  }> => {
    return database.withAccountSnapshot(input.account, async (client) => {
      const row = (
        await client.query(
          `select state, round, limit_rounds, limit_minutes, active_ms, active_since,
                  contract, driver_version
             from swarm_run where account_id=$1 and run_id=$2`,
          [input.account, input.run],
        )
      ).rows[0] as
        | {
            state: string;
            round: number;
            limit_rounds: number;
            limit_minutes: number;
            active_ms: string | number;
            active_since: Date | null;
            contract: { budget?: { maxCny?: unknown } } | null;
            driver_version: number;
          }
        | undefined;
      if (!row || Number(row.driver_version ?? 0) < 2) return { allowed: true };
      const state = String(row.state);
      const timed = state === "running" || state === "near_limit" || state === "finishing";
      const activeMs =
        Number(row.active_ms ?? 0) +
        (row.active_since && timed
          ? Math.max(0, Date.now() - new Date(row.active_since).getTime())
          : 0);
      const spentRow = (
        await client.query(
          `select greatest(
             coalesce((select sum(cost_cny) from usage_record where run_id=$1), 0),
             coalesce((select sum(
               case
                 when state='settled' then coalesce(actual_cny, reserved_cny)
                 when state='unknown' then reserved_cny
                 else 0
               end) from swarm_spend_hold where account_id=$2 and run_id=$1), 0)
           )::text as spent_cny`,
          [input.run, input.account],
        )
      ).rows[0] as { spent_cny?: string | number } | undefined;
      const maxCny = Number(row.contract?.budget?.maxCny ?? 0);
      const soft = evaluateSoftWatermark({
        // row.round 是进行中的 1-based 轮次：只在完整轮边界计入已用轮次，
        // 保证短约第一轮保有独立研究机会，不被 80% 轮次软水位在开跑瞬间拦死。
        usedRounds: Math.max(0, Number(row.round ?? 1) - 1),
        limitRounds: Number(row.limit_rounds),
        activeMs,
        limitMinutes: Number(row.limit_minutes),
        spentCny: Number(spentRow?.spent_cny ?? 0),
        maxCny: Number.isFinite(maxCny) && maxCny > 0 ? maxCny : 0,
      });
      const reached = state === "near_limit" || state === "finishing" || soft.reached;
      if (!reached) return { allowed: true };
      const spentCny = Number(spentRow?.spent_cny ?? 0);
      const terminal = ["done", "partial", "unresolved", "cancelled", "failed"].includes(state);
      if (input.operation === "submit_fetch" && !terminal && !(maxCny > 0 && spentCny >= maxCny)) {
        return { allowed: true };
      }
      if (input.operation === "fetch" && input.url) {
        const rawUrl = input.url.slice(0, 500);
        const hit = (
          await client.query(
            `select 1 from swarm_source_hit
              where account_id=$1 and run_id=$2 and url=$3 limit 1`,
            [input.account, input.run, rawUrl],
          )
        ).rowCount;
        if (hit) return { allowed: true };
        const docHit = (
          await client.query(
            `select 1 from swarm_document
              where account_id=$1 and run_id=$2 and (url_key=$3 or final_url=$3) limit 1`,
            [input.account, input.run, rawUrl],
          )
        ).rowCount;
        if (docHit) return { allowed: true };
      }
      return {
        allowed: false,
        code: "SOFT_WATERMARK_BLOCKED",
        message:
          state === "finishing"
            ? "这次群研正在收尾：不再新开检索或抓取，请用已有材料完成结论与缺口说明。"
            : "已到 80% 软水位：不再新开检索或抓取未命中快照的页面，请用已有材料完成收尾。",
        remaining: soft.remaining as unknown as Record<string, unknown>,
        allowedOps: [...SOFT_WATERMARK_ALLOWED_OPS],
      };
    });
  };
}
