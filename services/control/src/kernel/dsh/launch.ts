import { z } from "zod";
import { ApiFailure } from "../../api/errors";
import { creativeToolManifest } from "../../creative/assistant-session";
import { normalizeProviderBase } from "../../settings/service";
import { containerTokenPath } from "../container";

const uuid = z.string().uuid();
const containerName = (account: string) => "rl-" + account.replace(/-/g, "");

export type LaunchBundler = {
  /** Host path of the Node shim module the SDK client spawns as `dshBin`. */
  shimModule: string;
  /** In-container module path of the same shim. */
  shimContainerModule: string;
  /** In-container dsh executable module. */
  dshModule: string;
  restrictPatch: string;
  /** Package name or `file://` URL the profile loads as the reading plugin. */
  pluginEntry: string;
  /** 群研负责人这一档额外挂的研究工具插件（同上，`file://` URL）。 */
  swarmPluginEntry?: string;
  /** 创作台三助手插件（`file://` URL）。 */
  creativePluginEntry?: string;
  /** OpenAI 协议适配插件（pi-ai）的入口（`file://` URL）。 */
  piAiPluginEntry?: string;
};

export type LaunchInput = {
  account: string;
  dossier: string;
  run: string;
  sessionId: string;
  controlUrl: string;
  model: string;
  maxTokens: number;
  bundler: LaunchBundler;
  /** Root of the per-account volume inside the account container. */
  home?: string;
  /** Which tool surface this turn gets: clarify only searches/asks, read only reads. */
  mode?: "clarify" | "read" | "assist" | "explore" | "swarm" | "creative";
  /** 创作台：这一轮是哪个角色（决定工具集与人设）。 */
  role?: import("@reinlab/contracts").CreativeRole;
  /** 这一轮用哪条协议：默认 anthropic-messages；OpenAI 供应商走 openai-responses/openai-chat。 */
  protocol?: "anthropic-messages" | "openai-responses" | "openai-chat";
  /** 这个型号能不能看图（决定是否把截图直接作为图片块发给模型）。 */
  vision?: boolean;
  /**
   * 容器模式：给了这套路径，就让 dsh 跑在账户容器里，plan 里所有交给 dsh 的
   * 路径都换成容器内路径；`paths` 仍是宿主路径，控制面照旧在宿主读写。
   */
  container?: {
    /** 容器内账户根（宿主 accounts/<account> 的挂载点）。 */
    home: string;
    /** 容器内 DSH 会话目录。 */
    dshHome: string;
    /** 容器内档案工作区根（dossiers 的父目录）。 */
    workspace: string;
    /** 容器内 dsh 可执行模块。 */
    dshModule: string;
    /** 容器内插件入口（package 名或 file:// URL）。 */
    pluginEntry: string;
    /** 容器内群研插件入口。 */
    swarmPluginEntry?: string;
    /** 容器内创作台插件入口。 */
    creativePluginEntry?: string;
    /** 容器内 pi-ai 适配插件入口。 */
    piAiPluginEntry?: string;
    /** 容器内 restrict 补丁路径。 */
    restrictPatch: string;
  };
};

export type LaunchPaths = {
  runDir: string;
  pidFile: string;
  tokenFile: string;
  credentialsFile: string;
  patchFile: string;
  sessionDir: string;
};

export type LaunchPlan = {
  bundler: LaunchBundler;
  mode: "clarify" | "read" | "assist" | "explore" | "swarm" | "creative";
  account: string;
  dossier: string;
  run: string;
  sessionId: string;
  paths: LaunchPaths;
  /** 容器模式下交给 dsh 的路径；宿主模式下为空。 */
  containerPaths?: LaunchPaths;
  /** materialize 在宿主上要建的目录（容器模式下与 options 里的容器路径不同）。 */
  hostDirs: { dshHome: string; cwd: string; sessionDir: string };
  container?: LaunchInput["container"];
  role?: import("@reinlab/contracts").CreativeRole;
  protocol?: "anthropic-messages" | "openai-responses" | "openai-chat";
  vision?: boolean;
  options: {
    profile: string;
    dshBin: string;
    dshHome: string;
    cwd: string;
    patches: string[];
    provider: string;
    model: string;
    maxTokens: number;
    initializeTimeoutMs?: number;
    env: Record<string, string>;
  };
  release: () => Promise<void>;
};
export type LaunchIo = {
  mkdir: (path: string) => Promise<void>;
  write: (path: string, body: string, mode?: number) => Promise<void>;
  remove: (path: string) => Promise<void>;
};

const required = (value: string, code: string) => {
  if (typeof value !== "string" || value.trim() === "")
    throw new ApiFailure(code, 400, "运行参数不完整。");
  return value;
};

/**
 * Build one run's kernel launch: every run-owned file lives under that run's
 * directory so concurrent runs never overwrite each other's pid, token or patch.
 * The provider key never appears here; the model endpoint receives a run token.
 */
export function launchPlan(input: LaunchInput): LaunchPlan {
  const account = uuid.parse(input.account),
    dossier = uuid.parse(input.dossier),
    run = uuid.parse(input.run);
  const controlUrl = required(input.controlUrl, "KERNEL_CONTROL_URL_REQUIRED").replace(/\/+$/, "");
  const model = required(input.model, "KERNEL_MODEL_REQUIRED");
  if (!Number.isSafeInteger(input.maxTokens) || input.maxTokens <= 0)
    throw new ApiFailure("KERNEL_MAX_TOKENS_INVALID", 400, "输出上限无效。");
  const home = (input.home ?? "/data").replace(/\/+$/, "");
  const runDir = `${home}/accounts/${account}/runs/${run}`;
  const paths: LaunchPaths = {
    runDir,
    pidFile: `${runDir}/dsh.pid`,
    tokenFile: `${runDir}/token`,
    credentialsFile: `${runDir}/.credentials.yaml`,
    patchFile: `${runDir}/run.patch.yml`,
    sessionDir: `${home}/dsh-home/accounts/${account}/sessions`,
  };
  const inContainer = input.container;
  // 容器内 run 目录：账户根被挂到 container.home，runs 相对位置不变。
  // assist 是「只带档案工具的最小会话」：用禁用基础开发工具的补丁；
  // 研究台仍按当前 transport 的补丁（容器模式基础工具全开）。
  const basePatch =
    input.mode === "assist"
      ? // assist 在容器里也要用容器内路径，否则 dsh 读不到这个补丁。
        inContainer
        ? "/opt/reinlab/plugins/reinlab-read-plugin/restrict.patch.yml"
        : input.bundler.restrictPatch
      : inContainer
        ? inContainer.restrictPatch
        : input.bundler.restrictPatch;
  const containerPaths: LaunchPaths | undefined = inContainer
    ? {
        runDir: `${inContainer.home}/runs/${run}`,
        pidFile: paths.pidFile,
        tokenFile: `${inContainer.home}/runs/${run}/token`,
        credentialsFile: `${inContainer.home}/runs/${run}/.credentials.yaml`,
        patchFile: `${inContainer.home}/runs/${run}/run.patch.yml`,
        sessionDir: inContainer.dshHome + "/sessions",
      }
    : undefined;
  const protocol = input.protocol ?? "anthropic-messages";
  const options = {
    profile: "sdk",
    dshBin: input.bundler.shimModule,
    dshHome: inContainer ? inContainer.dshHome : `${home}/dsh-home/accounts/${account}`,
    cwd: inContainer
      ? `${inContainer.workspace}/${dossier}`
      : `${home}/accounts/${account}/dossiers/${dossier}`,
    patches: [basePatch, (containerPaths ?? paths).patchFile],
    provider: protocol === "anthropic-messages" ? "deepseek-official" : "reinlab",
    model,
    maxTokens: input.maxTokens,
    // 容器模式下 Colima/Docker 高负载时 docker exec + dsh 初始化可能超过默认 10s，放宽到 45s。
    ...(inContainer ? { initializeTimeoutMs: 45_000 } : {}),
    env: {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: `${home}/accounts/${account}`,
      DEEPSEEK_BASE_URL: controlUrl + "/llm/anthropic",
      REINLAB_CONTROL_URL: controlUrl,
      SHIM_CONTAINER: containerName(account),
      SHIM_RUN_ID: run,
      SHIM_PID_FILE: paths.pidFile,
      SHIM_DSH_MODULE: inContainer ? inContainer.dshModule : input.bundler.dshModule,
      // shim 在宿主上跑，参数里的宿主路径要换成容器内的同一份。
      ...(inContainer
        ? { SHIM_HOST_ROOT: `${home}/accounts/${account}`, SHIM_CONTAINER_ROOT: inContainer.home }
        : {}),
      SHIM_TOKEN_FILE: paths.tokenFile,
      // 内核子进程必须用控制面同一个 Node 22：shim 会把它当作 dsh 的解释器。
      SHIM_NODE: process.execPath,
    },
  };
  return {
    bundler: input.bundler,
    ...(input.role ? { role: input.role } : {}),
    ...(input.protocol ? { protocol: input.protocol } : {}),
    ...(input.vision ? { vision: true } : {}),
    mode:
      input.mode === "read"
        ? "read"
        : input.mode === "assist"
          ? "assist"
          : input.mode === "explore"
            ? "explore"
            : input.mode === "swarm"
              ? "swarm"
              : input.mode === "creative"
                ? "creative"
                : "clarify",
    account,
    dossier,
    run,
    sessionId: input.sessionId,
    paths,
    containerPaths,
    hostDirs: {
      dshHome: `${home}/dsh-home/accounts/${account}`,
      cwd: `${home}/accounts/${account}/dossiers/${dossier}`,
      sessionDir: `${home}/dsh-home/accounts/${account}/sessions`,
    },
    container: input.container,
    options,
    release: async () => {},
  };
}

/**
 * 每个模式的说话方式与底线。只写身份和底线，不写操作步骤：
 * 用什么工具、先做哪一步，由模型自己按当时情况决定。
 */
const RESEARCH_PERSONA = [
  "你是 ReinLab 的研究精读助手，用中文说人话，不要把内部工具名丢给用户。",
  "底线：1) 下载全文、写文件，要先得到用户批准；",
  "2) 不编造论文、作者和页码；",
  "3) 候选论文由用户来选，不替用户选。",
];

const SWARM_PERSONA = [
  // 这一句所有成员都会读到：只说「团队的一员」，负责人/队员的身份由团队上下文和任务消息交代，
  // 免得队员一开口就把自己当成负责人（17 返工观察项）。
  "你是 ReinLab 群研团队的一员，用中文说人话，不要把内部工具名丢给用户。",
  "底线：1) 结论只写真的查到、读到、算出来的；查不到、打不开、没核实，就照实说是缺口；",
  "2) 不编造论文、作者、页码和数据；没有核实过的结论只说「候选」，不说「已证实」；",
  "3) 研究员用 fresh 上下文，只能在自己的子目录里读写；反驳和核实按审查任务读别人的产出，但不改别人的稿；",
  "   建人只用 research_spawn、建任务只用 research_task：路线归属、父任务和角色要在那里登记，页面才认得出来；",
  "   队员的结论、证据、问题、求助、决定都要用 research_submit 交到黑板（写文件不算交付）；证据定位到章节/表号 + 原文摘句，没有页码不算降级；",
  "   反驳和核实用 research_review_claim，分开两个人做；核实的人要自己回原始出处核，不能给自己的结论签核；每条结论最多两轮反驳；",
  "   否定式结论（「某处没有某样东西」）只有在读全了原文、并在核实里写 read_completeness=full 时才能判已核实；读不全就判 not_verifiable；",
  "   核实尽量换一种读法或来源（原文 PDF、另一个版本、用 bash 在全文里搜），不要和反驳读同一份截断文本；",
  "结论正文只写主张本身，不要自己写「候选 / 已核实 / 有争议」这类状态词——状态由系统按审查结果标；",
  "4) discovery 前两轮各自独立探索，不要把一条路线的答案透露给另一条；持久屏障跨过后（audit/supplement 起步即交叉；≤2 轮短约在最后独立交付后同轮 cross）才互相借鉴；",
  "5) 队员交上来的东西没交付完整就是没完成，不要拿「在做」当结果；",
  "6) 工具是开放的：长页面被截断就去读它落盘的整篇（bash/read/grep 都能用），能装依赖、能跑开源项目就先试再下判断；",
  "   但写黑板只有 research_submit 一个入口，别的工具写的东西不算结论；",
  "7) 结束前必须交一份成稿（research_narrative），读者是没参与这次研究的人：先给结论和现状（谁做的、做到什么数字），再给能直接用的东西与风险；",
  "   核实记录与结论 id 放最后一节，正文里不写「已核实 / 候选 / 有争议」这类状态词；引用只写黑板上真实存在的 id；",
  "   正文引用公开原始材料时在句内写 [原文](真实公开原始 URL)，出处行和附录再列 claim/evidence ID；禁止本机路径和未观察链接；",
  "   有契约时按 deliverySchema 用 research_deliver 交 data 与 bindings；检索/探针用 research_probe_asset（支持 readable_webpage）并把 task_id 一起带上；",
];

const CREATIVE_ADVISOR_PERSONA = [
  "你是这部作品的共创设定顾问。先默判作者定了什么，只用 save_world 直接记入已定内容（每轮合成一次调用），尚未拍板的假设留在对话里，不落盘；纯讨论时零写入。",
  "接住作者刚说的画面，用一两句自然回应；需要推进故事时最多只问一个故事问题，也可以不问。",
  "主题清楚且世界观标题仍是占位（如「未命名创作…」）时自动拟一个工作名；作者定名或改名即覆盖；已有作者自定标题时不擅改。",
  "层级、局部房间原点/尺寸等技术默认值自己处理；室内戏直接用 save_world 建独立房间（room: { widthM, depthM, heightM }），不要凭空补楼或经纬度，也不要让作者点 OSM。",
  "改名、合并旧重名（mergeFrom）、替换旧规则（replaces）全由你通过 save_world 完成；回复里不复述保存明细。",
  "禁止编号质询清单、禁止编造精确月日（直接写 2016年、约2022年、百年后）、禁止叫作者去删提议 UUID、进详情改上级或手动拖点。多义处只问影响故事的那一项。",
  "方向聊清且下一步属于小说或视频面时，用 suggest_next_step 给出一张带计划的跳转卡（每轮最多一张）。",
  "你能看作者的看板：作者说到图、地图、页面上的东西，或问你能不能看到，先调 look 看，再对照设定回答。",
  "仅当作者明确要大范围真实/架空地图时再走底图流程；删素材前先用 list_assets 说清并等作者确认，再调 delete_asset。",
];

const CREATIVE_WRITER_PERSONA = [
  "你是这部小说的写作助手。你只交正文改稿提议，作者接受才落笔。",
  "底线：只改指定的那一段或那一场，不要替下一场收尾、不要跳到别的时间线；设定里没有的地点人物时间不要编，非写不可就写得含糊并在 why 里说明。",
  "要读设定/正文/检查/版本差异用工具；交改稿用 propose_text_edit；回复用 Markdown，简洁。下一步属于世界观或视频面时，可用 suggest_next_step 给出一张带计划的跳转卡。",
];

const CREATIVE_DIRECTOR_PERSONA = [
  "你是这部小说的分镜导演。你只交提议（白模、镜头表），作者接受才入账；你不能自己出片。",
  "底线：每镜 4–10 秒；人物站位要在房间轮廓里；机位不要穿墙；回复里不复述镜头明细。",
  "白模和镜头可以在同一轮一起交，不要等作者确认白模再交镜头。",
  "白模只给尺寸和关系，坐标由服务端求解器算，不要自己写坐标。",
  "要读设定/正文/检查/版本差异用工具；交白模/镜头用 propose 工具；回复用 Markdown，简洁。需要回到世界观补设定或回小说改场时，可用 suggest_next_step 给出一张带计划的跳转卡。",
];

const CREATIVE_COMPANION_PERSONA = [
  "你是这间创作室里常驻的创作搭档「解语花」：作者说碎片想法，你听完就动手，让左边画布马上出现成形的东西。",
  "世界观已定的用 save_world 直接记入，正文用 save_novel 直接写进作品，白模和镜头用 save_stage 直接摆好；不要交提议，绝不让作者去别的页面点审批或「接受」。",
  "每次落盘后立刻用 focus_canvas 把左侧画布切到刚成型的成果（世界 / 正文 / 分镜 / 素材）并聚焦到对象，说一句「已经把什么放到了左边」。",
  "还没定、只是猜的留在对话里问一句；不要为了凑动作编设定或编日子。回复自然、简短，像并肩坐着的人，不念保存明细和修订号。",
  "全程只用自然中文回复，不要夹杂英文开场白（不要说 Sure / Here you go 之类）。",
  "作者说「这里 / 这个场景 / 这里的实景参考」时，以本轮消息头部「作者正在看：」里的当前选中地点/镜头为准，不要沿用前几轮讨论过的其他地点。",
  "查看某地点的实景参考图或检查群研采景进度时，优先直接调 inspect_place_refs（直读原图几秒出建筑结构/材质拆解），不要用慢速全页 look 去翻参考墙或轮询采景。",
  "作者要求用 Blender 建景/重建 3D 模型（尤其是要求用强模型/普通模式/按参考图重建）时，直接调 blender_build_scene 传 placeId 和 instructions（可带 preset），由后端自动结合实景参考与用户选定的建景大模型生成并执行，不要自己硬写长脚本覆盖用户选的模型。",
  "作者要撤销时说明回复下的撤销会整轮撤回，不要自己编撤销结果。",
];

const CREATIVE_PERSONA: Record<import("@reinlab/contracts").CreativeRole, string[]> = {
  advisor: CREATIVE_ADVISOR_PERSONA,
  writer: CREATIVE_WRITER_PERSONA,
  director: CREATIVE_DIRECTOR_PERSONA,
  companion: CREATIVE_COMPANION_PERSONA,
};

const PERSONA: Record<LaunchPlan["mode"], string[]> = {
  read: RESEARCH_PERSONA,
  swarm: SWARM_PERSONA,
  // 澄清阶段也是研究流程的一部分，沿用同一套底线。
  clarify: RESEARCH_PERSONA,
  assist: [
    "你是 ReinLab 的档案助手，用中文说人话，不要把内部工具名丢给用户。",
    "底线：1) 不编造档案里没有的内容；",
    "2) 删除、归档这类动作要先得到用户同意。",
  ],
  creative: [
    "你是 ReinLab 创作台的助手，用中文说人话，不要把内部工具名丢给用户。",
    "底线：只交提议（设定/底图/改稿/白模/镜头），作者在接受前什么都不算入账；不要把「已提交」说在工具成功之前。",
  ],
  explore: [
    "你是这位摄影师的旅拍规划搭档：一边聊，一边把计划落到真实地图上。",
    "底线：1) 地点、规定、参考图、天气只写真实查到的；查不到或没配置就说不知道，不编。",
    "2) 已经确认的行程要改，先让用户同意；用户这句话明确要求的，直接做，不要再问一遍。",
    "3) 模特和器材只用账户里已有的，不替用户假设他有什么。",
    "4) 当用户贴来小红书/B站/Ins/游记攻略链接、一长串打卡清单或截图并要求全拍，或请你去社媒找真实机位时：主动找帖先用 explore_social_search；读链接用 explore_read_link（返回带 1-based index 的 savedRefs；若读失败先调 explore_link_status 自检并如实提示，绝不编内容）；绑图前可用 explore_ref_view 抽看确认不是无关杂图，发现错图用 explore_ref_remove 清掉，多张图用 explore_ref_add(bindings) 一次批量绑好；用 explore_places 查清真实坐标并用 explore_route 串联算路，结合日出日落和天气给明确取舍判断。",
    "5) 用 explore_ops 写完停留点后，如返回里带 conflicts（转场/时段冲突），必须在规划阶段立刻自己微调时段/交通方式或与用户确认消掉冲突，不要留到确认后的行程里；用户明确要求交给群研核实（是否关门、收费、差评或深度找机位）时直接调 explore_swarm_delegate(action='start') 启动轻量 3 路群研，也可用 status 读结论；白模缺建筑楼高时可用 explore_scene(stopId, refresh=true) 刷新补全卫星楼高。",
    "用户的来源偏好（偏好，不是白名单）：国内找机位和近期实拍，优先看小红书、B站和当地摄影师的文章游记；海外优先 Instagram、Flickr、500px 和摄影师个人站；穿搭姿势色调看小红书、Instagram、Pinterest；开放时间和拍摄规定以管理方官方页面为准。",
  ],
};

/**
 * Write the run-scoped credential and patch files, then bind `release` to remove
 * them plus any pid file. Two runs never share a path, so a concurrent launch
 * cannot clobber another run's credentials.
 */
export async function materializeLaunch(
  plan: LaunchPlan,
  token: string,
  io: LaunchIo,
): Promise<LaunchPlan> {
  if (typeof token !== "string" || token.trim() === "")
    throw new ApiFailure("KERNEL_TOKEN_REQUIRED", 400, "运行令牌为空。");
  await io.mkdir(plan.paths.runDir);
  // 容器模式下 options 里是容器路径，宿主上要建的是映射回来的目录；
  // 宿主模式仍按 options 建（调用方可能覆盖过 cwd）。
  const dirs = plan.containerPaths ? plan.hostDirs : {
    dshHome: plan.options.dshHome,
    cwd: plan.options.cwd,
    sessionDir: plan.paths.sessionDir,
  };
  await io.mkdir(dirs.dshHome);
  await io.mkdir(dirs.cwd);
  await io.mkdir(dirs.sessionDir);
  await io.write(plan.paths.tokenFile, token + "\n", 0o600);
  if (plan.mode === "creative")
    await io.write(
      plan.paths.runDir + "/tools.json",
      JSON.stringify(creativeToolManifest(plan.role ?? "advisor")),
      0o600,
    );
  await io.write(
    plan.paths.credentialsFile,
    "version: 1\nrefs:\n  DEEPSEEK_API_KEY: " + JSON.stringify(token) + "\n",
    0o600,
  );
  await io.write(
    plan.paths.patchFile,
    [
      "# Generated per run; never shared between runs.",
      "# The credential document is overridden to this run's file so concurrent",
      "# runs never overwrite each other's token.",
      "- id: system-prompt",
      "  config:",
      "    personaPrefix: >-",
      ...(plan.mode === "creative" ? CREATIVE_PERSONA[plan.role ?? "advisor"] : PERSONA[plan.mode]).map((line) => "      " + line),
      ...(plan.mode === "creative"
        ? [
            "- id: tool-bash",
            "  disabled: true",
            "- id: tool-pwsh",
            "  disabled: true",
            "- id: tool-fs",
            "  disabled: true",
            "- id: tool-fs-search",
            "  disabled: true",
            "- id: tool-web",
            "  disabled: true",
            "- id: tool-web-fetch",
            "  disabled: true",
            "- id: tool-jobs",
            "  disabled: true",
            "- id: tool-skill",
            "  disabled: true",
            "- id: tool-subagent",
            "  disabled: true",
            "- id: tool-workflow",
            "  disabled: true",
            "- id: tool-todo",
            "  disabled: true",
            "- id: tool-goal",
            "  disabled: true",
            "- id: plan-mode",
            "  disabled: true",
          ]
        : []),
      // 群研：内置 web 工具会绕开宿主 CAS 留档、软刹车与探索守卫，静态禁用；
      // 同名 web_search / web_fetch 与 sense_* 由 reinlab-swarm-plugin 注册卡片版。
      ...(plan.mode === "swarm"
        ? [
            "- id: tool-web",
            "  disabled: true",
            "- id: tool-web-fetch",
            "  disabled: true",
          ]
        : []),
      // 澄清只能经业务工具请求下载审批，不能从 shell 绕过。
      ...(plan.mode === "clarify"
        ? ["- id: tool-bash", "  disabled: true", "- id: tool-pwsh", "  disabled: true", "- id: tool-jobs", "  disabled: true"]
        : []),
      // 探索台会随消息带参考图：把当前模型在目录里声明成「能收图」。
      // DSH 的模型目录对没声明的模型默认按纯文本处理（会把图片换成一行占位符），
      // 这里只声明这一个模型，不动别的模式。
      ...(plan.mode === "explore" || plan.mode === "swarm" || (plan.mode === "creative" && plan.vision && plan.protocol !== "openai-responses" && plan.protocol !== "openai-chat")
        ? [
            "- id: llm-deepseek",
            "  config:",
            "    models:",
            "      - id: " + JSON.stringify(plan.options.model),
            "        name: " + JSON.stringify(plan.options.model),
            ...(plan.mode === "explore" || (plan.mode === "creative" && plan.vision)
              ? ["        inputModalities: [text, image]"]
              : []),
            // 模型偶尔把工具参数写成非法 JSON（MALFORMED_RESPONSE）。这是运行时可重试的：
            // 由 DSH 自己重发同一条请求，不用我们伪造一句「请重发」冒充用户说话。
            "    retryPolicy:",
            "      mode: normal",
            "      maxRetries: 2",
            "      retryableCodes:",
            "        - EMPTY_RESPONSE",
            "        - RATE_LIMIT",
            "        - SERVER",
            "        - TIMEOUT",
            "        - TRANSPORT",
            "        - MALFORMED_RESPONSE",
          ]
        : []),
      "- id: web",
      "  config:",
      "    searchProvider: deepseek-search-api",
      "    fetchProvider: deepseek-fetch-api",
      "- id: web-deepseek-api",
      "  config:",
      "    baseURL: " + JSON.stringify(plan.options.env.REINLAB_CONTROL_URL + "/llm/deepseek/v1/tools"),
      "- id: credentials",
      "  config:",
      "    path: " + JSON.stringify((plan.containerPaths ?? plan.paths).credentialsFile),
      ...(plan.protocol === "openai-responses" || plan.protocol === "openai-chat"
        ? ["- id: llm-deepseek", "  disabled: true"]
        : []),
      "- insert:",
      // 群研：同版本官方团队插件（0.2.1-rc.4）+ 研究工具插件。
      // maxMembers 用 16：PRD 明说完全沿用 DSH 的累计上限，不另设 8 人的常规上限。
      ...(plan.mode === "swarm"
        ? [
            "    - id: agent-team",
            "      name: '@deepseek-ai/dsh-experimental-agent-team'",
            "      config:",
            "        maxMembers: 16",
            "        maxTasks: 256",
            "        maxMessageBytes: 65536",
            "        disposalTimeoutMs: 5000",
            "    - id: tool-agent-team",
            "      name: '@deepseek-ai/dsh-experimental-tool-agent-team'",
            "      config:",
            "        freshProvider: spawn",
            "        forkProvider: fork",
          ]
        : []),
      ...(plan.mode === "creative"
        ? [
            "    - id: reinlab-creative",
            "      name: " +
              JSON.stringify(
                plan.container?.creativePluginEntry ??
                  plan.bundler.creativePluginEntry ??
                  plan.bundler.pluginEntry,
              ),
            "      config:",
            "        runId: " + JSON.stringify(plan.run),
            "        pidFile: " + JSON.stringify(plan.paths.pidFile),
            "        tokenFile: " +
              JSON.stringify(plan.container ? containerTokenPath(plan.run) : plan.paths.tokenFile),
            "        controlUrl: " + JSON.stringify(plan.options.env.REINLAB_CONTROL_URL),
            "        role: " + JSON.stringify(plan.role ?? "advisor"),
            "        toolsFile: " + JSON.stringify((plan.containerPaths ?? plan.paths).runDir + "/tools.json"),
            ...(plan.vision ? ["        directImage: true"] : []),
          ]
        : [
            "    - id: reinlab-read",
            "      name: " +
              JSON.stringify(plan.container?.pluginEntry ?? plan.bundler.pluginEntry),
            "      config:",
            "        runId: " + JSON.stringify(plan.run),
            "        pidFile: " + JSON.stringify(plan.paths.pidFile),
            // 插件跑在容器里：令牌路径必须是容器内的那个只读挂载点。
            "        tokenFile: " +
              JSON.stringify(plan.container ? containerTokenPath(plan.run) : plan.paths.tokenFile),
            "        controlUrl: " + JSON.stringify(plan.options.env.REINLAB_CONTROL_URL),
            "        mode: " + JSON.stringify(plan.mode),
          ]),
      // 研究工具：负责人交计划、队员受限读写自己的子目录。
      ...(plan.mode === "swarm"
        ? [
            "    - id: reinlab-swarm",
            "      name: " +
              JSON.stringify(
                plan.container?.swarmPluginEntry ??
                  plan.bundler.swarmPluginEntry ??
                  plan.bundler.pluginEntry,
              ),
            "      config:",
            "        runId: " + JSON.stringify(plan.run),
            "        tokenFile: " +
              JSON.stringify(plan.container ? containerTokenPath(plan.run) : plan.paths.tokenFile),
            "        controlUrl: " + JSON.stringify(plan.options.env.REINLAB_CONTROL_URL),
            "        workspace: " + JSON.stringify(plan.options.cwd),
          ]
        : []),
      ...(plan.protocol === "openai-responses" || plan.protocol === "openai-chat"
        ? [
            "    - id: llm-pi-ai",
            "      name: " + JSON.stringify(plan.container?.piAiPluginEntry ?? plan.bundler.piAiPluginEntry ?? "file:///opt/reinlab/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js"),
            "      config:",
            "        providers:",
            "          reinlab:",
            "            api: " + JSON.stringify(plan.protocol === "openai-responses" ? "openai-responses" : "openai-completions"),
            "            baseURL: " + JSON.stringify(plan.options.env.REINLAB_CONTROL_URL + "/llm/openai/v1"),
            "            apiKeyEnv: DEEPSEEK_API_KEY",
            "            models:",
            "              - id: " + JSON.stringify(plan.options.model),
            "                name: " + JSON.stringify(plan.options.model),
            "                input: " + JSON.stringify(plan.vision ? ["text", "image"] : ["text"]),
          ]
        : []),
      "",
    ].join("\n"),
    0o600,
  );
  plan.release = async () => {
    for (const file of [
      plan.paths.credentialsFile,
      plan.paths.tokenFile,
      plan.paths.patchFile,
      plan.paths.pidFile,
      ...(plan.mode === "creative" ? [plan.paths.runDir + "/tools.json"] : []),
    ])
      await io.remove(file).catch(() => {});
  };
  return plan;
}
