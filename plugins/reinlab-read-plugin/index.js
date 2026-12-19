// ReinLab deep-reading tools for the headless DeepSeek Harness kernel.
//
// The plugin owns the reading behaviour only: it forwards each tool call to the
// control plane over HTTP with the run token, and waits there when the action
// needs the user's one-shot approval. It deliberately exposes no generic file
// writer, shell or subagent: those base tools are disabled by the profile patch.
import { defineTool } from "@deepseek-ai/dsh-tools";

export const name = "reinlab-read";
export const inject = ["tools"];

const poll = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function required(config, key) {
  const value = config && config[key];
  if (typeof value !== "string" || value.trim() === "")
    throw new Error(`reinlab-read-plugin: missing config ${key}`);
  return value;
}

/** Read the run token from the run-scoped file written by the control plane. */
async function readToken(config) {
  if (typeof config.token === "string" && config.token.trim() !== "")
    return config.token.trim();
  const { readFile } = await import("node:fs/promises");
  const text = await readFile(required(config, "tokenFile"), "utf8");
  const token = text.trim();
  if (!token) throw new Error("reinlab-read-plugin: empty run token");
  return token;
}

export function createClient(config, fetchImpl = fetch) {
  const controlUrl = required(config, "controlUrl").replace(/\/+$/, "");
  return async function call(server, tool, args, extra = {}) {
    const token = await readToken(config);
    // 工具调用必须有有限时限：控制面万一卡住，不能把这一轮无限挂在这里。
    const response = await fetchImpl(`${controlUrl}/kernel/tool`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": token },
      body: JSON.stringify({ server, tool, args, ...extra }),
      signal: AbortSignal.timeout(Number(config.toolTimeoutMs ?? 120_000)),
    }).catch((error) => ({
      ok: false,
      status: 0,
      json: async () => ({
        code: error?.name === "TimeoutError" ? "KERNEL_TOOL_TIMEOUT" : "KERNEL_TOOL_UNREACHABLE",
        message: "这次工具调用没有拿到控制面的响应，请重试或换一种做法。",
      }),
    }));
    const body = await response.json().catch(() => ({}));
    if (response.status === 409 && body.state === "pending")
      // pending 一并带回去：对话里要按它渲染计划修改卡，而不是按消息文字猜。
      return { pending: true, approvalId: body.approvalId, pendingChange: body.pending ?? null };
    if (!response.ok)
      // 错误码和原因原样交给模型：换源、改参数还是问用户，由它自己决定。
      return {
        pending: false,
        error: {
          code: String(body.code ?? body.error ?? `KERNEL_TOOL_HTTP_${response.status}`),
          // 服务端说明的原因原样带回（比如要用户先确认），模型才知道下一步该问谁
          message: String(body.message ?? body.reason ?? body.error ?? `工具返回 ${response.status}`),
          ...(body.state ? { state: body.state } : {}),
          status: response.status,
        },
      };
    return { pending: false, result: body.result };
  };
}

/** 需要用户决定时，把请求交给控制面，然后如实告诉模型「在等用户」。 */
const waiting = (what, approvalId) => ({
  status: "waiting_for_user",
  approvalId,
  message:
    `已把「${what}」的请求交给用户（审批 ${approvalId}），等用户处理后会从这一段继续。` +
    "这不代表已批准，也不代表失败：不要反复重试同一个请求。",
});

const text = (value) => [{ type: "text", text: JSON.stringify(value) }];

const output = { schema: { type: "object", additionalProperties: true }, render: (_a, v) => text(v) };
/** 工具失败就是返回值里的一段数据，不结束这一轮。 */
const unwrap = (outcome) => (outcome.error ? { error: outcome.error } : outcome.result);

export function apply(ctx, config) {
  const call = createClient(config, (config && config.fetch) || fetch);
  const register = (definition) => ctx.tools.register(definition);
  // 两个阶段给同一套能力：用什么、先用哪个、要不要再问用户，都由模型自己决定。

  register(
    defineTool({
      name: "papers_search",
      description:
        "按关键词检索真实论文。可用来源：arxiv（有全文）、openalex（元数据+开放全文）、crossref（书目元数据+DOI）。不指定来源时三家一起查；每家成功与否和失败原因都会在 sources 里返回。",
      parameters: {
        query: { type: "string", required: true, description: "检索词。" },
        source: { type: "string", description: "arxiv | openalex | crossref | auto（默认全部）。" },
        limit: { type: "integer", description: "最多返回几条，1-20。" },
      },
      output,
      async execute(args) {
        return unwrap(await call("papers", "search", args));
      },
    }),
  );

  // 澄清续接也能提出具体下载审批；工具可见不代表已获准下载。
  if (config.mode === "read" || config.mode === "clarify" || config.mode === "swarm")
    register(
      defineTool({
        name: "papers_fetch",
        description:
          "把一篇论文下载进当前档案并登记资产。paperId 支持 arxiv:、W（OpenAlex）、doi:。下载要用户批准一次；同一篇重复调用返回已有资产。",
        parameters: {
          paperId: { type: "string", required: true, description: "arxiv:2302.04761v1 / W123456 / doi:10.1000/xyz。" },
        },
        output,
        // Waiting for the user's decision is not a slow tool: keep the turn open.
        timeoutMs: 660_000,
      async execute(args) {
        // 已批准（续接那一轮）再调到这里时，控制面会直接执行并返回结果；
        // 还没批准就返回「在等用户」，这一轮到此结束，不占着执行段轮询。
        const first = await call("papers", "fetch", args);
        if (first.error) return first.error;
        if (!first.pending) return first.result;
        return waiting("下载论文全文", first.approvalId);
      },
      }),
    );


  if (config.mode === "read" || config.mode === "clarify" || config.mode === "swarm")
    register(
      defineTool({
        name: "papers_register",
        description:
          "把当前档案工作区里已经有的 PDF 登记为本档案论文，入档需要用户批准一次。怎么拿到文件的不管；账户和档案由会话决定，不用填。",
        parameters: {
          path: { type: "string", description: "工作区里的 PDF 路径，绝对路径或相对工作区根；与 filePath 至少填一个。" },
          filePath: { type: "string", description: "path 的兼容别名。" },
          title: { type: "string", required: true, description: "论文标题；不确定就照实问用户，不要编。" },
          authors: { type: "string", description: "已知作者，可留空。" },
          doi: { type: "string", description: "已知 DOI 或 arXiv 号，没有就留空。" },
          source: { type: "string", description: "已知来源 URL，没有就留空。" },
        },
        output,
        timeoutMs: 660_000,
        async execute(args) {
          const first = await call("papers", "register", args);
          if (first.error) return first.error;
          if (!first.pending) return first.result;
          return waiting("这篇论文正式入档", first.approvalId);
        },
    }),
  );

  register(
    defineTool({
      name: "papers_pages",
      description: "读取已下载论文的具体页码，返回该页原文。assetId 必须是档案里的论文资产 id（papers_fetch / papers_register 返回的那个）；工作区里的本地 PDF 要先 papers_register 登记成资产才能读页。",
      parameters: {
        assetId: { type: "string", required: true, description: "档案里的论文资产 id。" },
        pages: { type: "array", required: true, items: { type: "integer" }, description: "页码，从 1 开始，最多 20 页。" },
      },
      output,
      async execute(args) {
        return unwrap(await call("papers", "pages", args));
      },
    }),
  );

  register(
    defineTool({
      name: "card_layer",
      description: "保存一层讲解卡。卡片里的说法都要有实际读到的页码依据。paperId（以及 body[].refs[].paperId）要用档案里的论文资产 id——先 papers_fetch 下载或 papers_register 登记（工作区里的 PDF 也能登记）拿到它；还没入档的论文写不了卡。",
      parameters: {
        card: {
          type: "object",
          additionalProperties: true,
          required: true,
          description:
            "{\"paperId\":\"资产id\",\"no\":\"1\",\"title\":\"一句话\",\"en\":\"One-liner\",\"body\":[{\"text\":\"…\",\"refs\":[{\"paperId\":\"资产id\",\"page\":2,\"quote\":\"原文片段\"}]}]}",
        },
      },
      output,
      async execute(args) {
        return unwrap(await call("cards", "card.layer", { card: args.card ?? args }));
      },
    }),
  );

  register(
    defineTool({
      name: "card_finding",
      description: "保存一条发现卡，带上依据页码。evidence[].paperId 同样要用档案里的论文资产 id（papers_fetch / papers_register 返回的）。",
      parameters: {
        text: { type: "string", required: true, description: "发现内容。" },
        evidence: { type: "array", required: true, items: { type: "object", additionalProperties: true }, description: "paperId/page/quote 依据。" },
        confidence: { type: "string", description: "low | mid | high。" },
        status: { type: "string", description: "hypothesis | supported | refuted。" },
      },
      output,
      async execute(args) {
        return unwrap(await call("cards", "card.finding", { card: args.card ?? args }));
      },
    }),
  );

  // 探索台（EXPL）：计划与画布。和页面调同一组服务函数，账户和档案由会话决定。
  if (config.mode === "explore") {
    register(
      defineTool({
        name: "explore_get",
        description:
          "读当前这份旅拍计划：计划正文、停留点、步行路线、画布草图、最后视野。改计划之前先看一眼当前状态。",
        parameters: {},
        output,
        async execute() {
          return unwrap(await call("explore", "get", {}));
        },
      }),
    );

    register(
      defineTool({
        name: "explore_ops",
        description:
          "改当前这份旅拍计划。一次调用是一批，要么全生效要么都不生效。一次最多 20 个动作，正常一次 3–6 个即可（参数太长时你更容易写出非法 JSON，写废了这次调用就作废）。会改动已确认行程的动作需要用户同意：服务端会自动核对用户这句话——明确要求了就直接生效，没说清就出一张计划修改卡并返回 pending，这时别说已经改好。" +
          "注意：一次只做用户这句话真的要求的那几步。用户说「留下这三个点」不等于「确认整份计划」，别顺手把别的候选也转正或删除。" +
          "每个 op 的确切形状（只能用这些名字，别的名字会被拒）：\n" +
          'stop.add {op:"stop.add", stop:{kind:"spot"|"area"|"waypoint", name, geometry:{type:"Point",coordinates:[经度,纬度]} 或 {type:"Polygon",coordinates:[[[经度,纬度],…]]}, day:"YYYY-MM-DD", window:{start:"2026-11-15T07:00:00+09:00",end:"…"} 或 null, reason?, facing?:number（拍摄朝向，度，真北 0° 顺时针；文字说明写进 detail.composition）, focal?:[85], refs?:[], state?:"candidate"|"confirmed", detail?:{composition?:string, guidance?:(string|{id:string,text:string,pose:"walk"|"look-back"|"lean"|"touch"|"pockets"|"scarf"|"step"|"stand"|"sit"|"squat"|null})[], settings?:{bodyId?:资料id,lensId?:资料id,focalMm:number|null,aperture:number|null,shutterS:number|null,iso:number|null}, frame?:{orientation:"landscape"|"portrait",subject:{x,y,w,h}|null,horizon:number|null}（0–1，原点左上）, outfit?:{palette?:string[],notes?:string}, rules?:{text:string,source?:{name:string,url?:string}}[], fallback?:string}, subjectPoint?:[经度,纬度]|null, cameraHeightM?, subjectHeightM?, areaRef?:[经度,纬度]}}\n' +
          'stop.update {op:"stop.update", id, patch:{name?,geometry?,day?,window?,reason?,facing?,focal?,refs?,detail?,subjectPoint?,cameraHeightM?,subjectHeightM?,areaRef?}}（detail 整体替换，形状同上；light2 是服务端算的，不能写）\n' +
          'stop.remove {op:"stop.remove", id}\n' +
          'stop.confirm {op:"stop.confirm", ids:["停留点 id"]}\n' +
          'plan.set {op:"plan.set", patch:{destination?:{name, center:[经度,纬度], timezone:"Asia/Tokyo"}, days?:["2026-11-15"], kinds?:["portrait"|"landscape"|"travel"|"street"]}}（拍法用英文枚举，不是「人像」）\n' +
          'plan.confirm {op:"plan.confirm"}  plan.finish {op:"plan.finish"}  plan.cancel {op:"plan.cancel"}\n' +
          'plan.select {op:"plan.select", people?:[], gear?:[], refresh?:true}\n' +
          'feel.set {op:"feel.set", feel:{refIds:[], observations:[{aspect:"light"|"tone"|"composition"|"pose"|"other", text}], guesses:[{aspect:"time"|"focal", text}]}}\n' +
          'canvas.add {op:"canvas.add", object:{kind:"marker"|"arrow"|"line"|"freehand"|"area"|"note", geometry:{…GeoJSON}, text?, links?:{stopId?,refId?,place?}}}\n' +
          'canvas.update {op:"canvas.update", id, patch:{geometry?,text?,links?}}  canvas.remove {op:"canvas.remove", id}  canvas.undo {op:"canvas.undo"}\n' +
          'view.save {op:"view.save", viewport:{center:[经度,纬度],zoom,bearing,pitch}, basemap:"vector"|"satellite"}\n' +
          "坐标一律 WGS84 [经度, 纬度]；时间是带偏移的 ISO；日期是当地 YYYY-MM-DD；新建停留点/草图的 id 由服务端分配，不要自己编。",
        parameters: {
          ops: {
            type: "array",
            required: true,
            items: { type: "object", additionalProperties: true },
            description:
              '动作数组，例如 [{"op":"stop.add","stop":{"kind":"spot","name":"白川旁的石桥","geometry":{"type":"Point","coordinates":[135.78,35.01]},"day":"2026-11-15","window":{"start":"2026-11-15T07:10:00+09:00","end":"2026-11-15T07:50:00+09:00"},"reason":"清晨逆光"}}]。',
          },
          baseRevision: { type: "number", description: "可选：你读到的修订号，带上可以避免覆盖别人的修改。" },
        },
        output,
        async execute(args) {
          const first = await call("explore", "ops", args);
          if (first.error) return first.error;
          if (!first.pending) return first.result;
          return { ...waiting("这批计划修改", first.approvalId), pending: first.pendingChange };
        },
      }),
    );

    register(
      defineTool({
        name: "explore_pending",
        description:
          "读这份档案里正等着用户点头的事（天气建议、计划修改卡等）：每条带标题、用途、是哪个修订、改了什么。用户问「有什么要处理的」就用它；要不要应用由用户决定，你只负责说清楚，别替他点。",
        parameters: {},
        output,
        async execute() {
          return unwrap(await call("explore", "pending", {}));
        },
      }),
    );

    register(
      defineTool({
        name: "explore_scene",
        description:
          "取停留点周围 1 km 的真实建筑场景（OpenStreetMap + GlobalBuildingAtlas LoD1 卫星反演楼高）：楼块轮廓、高度来源（tag=height 标签、gba=卫星反演、levels=层数×3 m、manual=手动补高、unknown 只画轮廓不参与遮挡）、覆盖状态 ok/partial/empty/failed。传 refresh: true 可强制重拉并补全卫星楼高、同时通知页面刷新白模。空查询不代表现场没有楼；楼高缺失时不能当成没遮挡。",
        parameters: {
          stopId: { type: "string", description: "哪个停留点；不传就用第一个已确认的点。" },
          refresh: { type: "boolean", description: "是否强制跳过缓存重新拉取并补全卫星楼高（默认 false）。" },
        },
        output,
        async execute(args) {
          return unwrap(await call("explore", "scene", args));
        },
      }),
    );

    register(
      defineTool({
        name: "explore_light",
        description:
          "算某个停留点的山体遮挡：取周围真实高程（Copernicus GLO-90，约 90 米）估地平线曲线和「山后见光」时段，并写回这份计划（页面与计划书直接读）。取不到高程就返回未知和原因——别默认没遮挡，也别把天文日出当成能拍到光。不传 stopId 就依次算前几个停留点。",
        parameters: { stopId: { type: "string", description: "只算这个停留点。" } },
        output,
        async execute(args) {
          return unwrap(await call("explore", "light", args));
        },
      }),
    );

    register(
      defineTool({
        name: "explore_places",
        description:
          "查真实地点（页面搜索框同一条路）：国内走高德，返回名称、地址、坐标和来源。查不到或没配服务会照实说明，不要自己编地名或坐标。" +
          "前提是知道在哪一带：先定目的地（plan.set 带 destination.timezone）或传 near；两样都没有会被拒（要求先定地点）。海外地点第一版不做。",
        parameters: {
          q: { type: "string", required: true, description: "地点名或关键词。" },
          near: { type: "array", items: { type: "number" }, description: "可选：附近 [经度, 纬度]，用来排序和挑服务商。" },
          provider: { type: "string", description: "可选：amap | ors（不说就按目的地时区挑）。" },
        },
        output,
        async execute(args) {
          return unwrap(await call("explore", "places", args));
        },
      }),
    );

    register(
      defineTool({
        name: "explore_route",
        description:
          "用高德真实路网估算两点或多点串联的真实距离、耗时和打车参考费。支持三种方式：" +
          "1) 多点串联（最多 18 个点，高德原生 waypoints 一次算全程 + 逐段明细）：传 stopIds 或 points:[{name, at:[经度,纬度]}]；" +
          "2) 带途经点的起终点：传 from/to + waypoints:[[经度,纬度],...]；" +
          "3) 两点之间：传 fromStopId/toStopId 或 from/to。" +
          "mode 支持 auto（默认：≤2km 步行，>2km 打车/驾车）、walking、driving、transit（公交/地铁，建议带 city）。拿不到会返回 unavailable 和原因，别拿直线距离硬猜耗时。",
        parameters: {
          mode: { type: "string", description: "auto（默认）| walking | driving | transit。" },
          stopIds: {
            type: "array",
            items: { type: "string" },
            description: "多点串联：按顺路次序排列的停留点 id 列表（2–18 个）。",
          },
          points: {
            type: "array",
            items: { type: "object", additionalProperties: true },
            description: "多点串联（还未入计划的候选点）：[{name, at:[经度,纬度]}]，最多 18 个。",
          },
          waypoints: {
            type: "array",
            items: { type: "array", items: { type: "number" } },
            description: "可选途经点坐标 [[经度,纬度], ...]（最多 16 个），与 from/to 搭配。",
          },
          city: { type: "string", description: "可选城市名（transit 公交/地铁模式用，如「大连」）。" },
          fromStopId: { type: "string", description: "两点模式：起点停留点 id。" },
          toStopId: { type: "string", description: "两点模式：终点停留点 id。" },
          from: { type: "array", items: { type: "number" }, description: "两点模式：起点 [经度, 纬度]。" },
          to: { type: "array", items: { type: "number" }, description: "两点模式：终点 [经度, 纬度]。" },
        },
        output,
        async execute(args) {
          return unwrap(await call("explore", "route", args));
        },
      }),
    );

    register(
      defineTool({
        name: "explore_read_link",
        description:
          "读取用户贴来的小红书 / B站 / Instagram / Flickr / 500px / 知乎 / 马蜂窝 / 携程等攻略原文与配图，并自动把抓到的实拍参考图存进本档案（返回 savedRefs 的 id，可直接绑到 stop.refs）。自动按 4 档路由：OpenCLI（Chrome 扩展桥）→ B站公开接口 / gallery-dl 图集快路径 → 本机真实 Chrome CDP（复用用户已登录态）→ 公开静态页/素材浏览器兜底。若遇到登录墙、安全限制（如小红书 300012）或人机验证会如实返回 ok:false 与原因，绝不绕过。",
        parameters: {
          url: { type: "string", required: true, description: "用户提供的攻略、帖子或视频链接（http/https）。" },
          saveImages: { type: "boolean", description: "是否自动把帖子里的实拍图存成档案参考图（默认 true）。" },
          maxImages: { type: "number", description: "最多保存几张实拍图（默认 6，上限 18）。" },
          stopId: { type: "string", description: "可选：若已知对应停留点 id，直接绑上去。" },
        },
        output,
        async execute(args) {
          return unwrap(await call("explore", "read_link", args));
        },
      }),
    );

    register(
      defineTool({
        name: "explore_social_search",
        description:
          "在小红书 / B站 / 知乎 / 携程 / Instagram / X / Reddit 上直接按关键词搜真实机位攻略帖（走本机 OpenCLI + 用户已登录的 Chrome Browser Bridge）。拿到帖子标题、作者、点赞和链接后，看中哪条再调 explore_read_link 读原文并把实拍图落盘。如果 Browser Bridge 尚未连接，会如实提示，切勿编造搜索结果。",
        parameters: {
          platform: {
            type: "string",
            required: true,
            description: "平台名：xiaohongshu | bilibili | zhihu | ctrip | instagram | twitter | reddit。",
          },
          query: { type: "string", required: true, description: "搜索关键词，例如「大连 冬季 人像 机位」。" },
          limit: { type: "number", description: "返回条数（默认 8，上限 15）。" },
        },
        output,
        async execute(args) {
          return unwrap(await call("explore", "social_search", args));
        },
      }),
    );

    register(
      defineTool({
        name: "explore_profiles",
        description:
          "读这个账户里的模特和器材（只读你确认过的内容）。给用户推荐时只用这里已有的机身和镜头，不要假设他有什么。",
        parameters: { type: { type: "string", description: "model | gear；不传就都给。" } },
        output,
        async execute(args) {
          return unwrap(await call("explore", "profiles", args));
        },
      }),
    );

    register(
      defineTool({
        name: "explore_profile_write",
        description:
          "新增/修改/删除账户里的模特或器材。只能写用户自己说过的内容：服务端会核对他那句话是不是同时点到「这条资料」和「记下/保存/改成/删掉」这类动作。知道那句原话的消息 id 就带上 authorization，不带就按这一轮用户消息核。没得到明确要求时会退回 needs_user_confirmation——那就先在对话里问一句，别自己编。",
        parameters: {
          action: { type: "string", description: "add | update | delete。" },
          type: { type: "string", description: "model | gear。" },
          id: { type: "string", description: "改或删的时候用；也可以用 name 对上。" },
          name: { type: "string", description: "称呼或器材名，要跟用户说的一致。" },
          height: { type: "number", description: "模特身高（cm），用户说过才填。" },
          style: { type: "string" },
          experience: { type: "string" },
          wardrobe: { type: "string" },
          notes: { type: "string" },
          authorization: { type: "string", description: "可选：用户那句原话的消息 id（只有真正的 id 才算，贴原话无效）。" },
          kind: { type: "string", description: "器材：body | lens。" },
          focal: { type: "array", items: { type: "number" }, description: "镜头焦段范围，比如 [85, 85]。" },
          aperture: { type: "number", description: "最大光圈，比如 1.8。" },
        },
        output,
        async execute(args) {
          const out = await call("explore", "profile_write", args);
          if (out.error) return out.error;
          return out.result;
        },
      }),
    );

    register(
      defineTool({
        name: "explore_link_status",
        description:
          "自检本机多平台社媒/外链读取通道的健康状态：OpenCLI（Chrome Browser Bridge 扩展是否连通）、真实 Chrome CDP（9222/远程调试是否开启）、gallery-dl、yt-dlp 以及本地素材浏览器已登录域名。遇到读链接失败或用户询问通道状态时用它一眼定位断点。",
        parameters: {},
        output,
        async execute() {
          return unwrap(await call("explore", "link_status", {}));
        },
      }),
    );

    register(
      defineTool({
        name: "explore_swarm_delegate",
        description:
          "以 Swarm v2 声明式自主契约（免澄清直跑 + Evidence Pack 本地留档 + WGS84 坐标）启动或查询探索台群研。遵循「契约存在就用、不存在就立」：预设模式支持 discovery（深度找机位/美食口碑探索，含 weatherFallback）、audit（按 stopId 逐点体检）、supplement（指定 stopIds 定点补齐）；若需求超出预设模板（如专门的跨平台反刷单审计、交通/住宿/攻略专题等），传 mode:'custom' + expected + assetKinds 现场调用 create_contract 生成专属契约直跑。查分路进度、结构化交付与 contractData 时传 action:'status'。",
        parameters: {
          action: { type: "string", description: "start（启动群研 v2，默认）| status（查询分路进度与交付结果）。" },
          mode: { type: "string", description: "discovery（预设探索，默认）| audit（逐点体检）| supplement（缺项补齐）| custom（现场 create_contract 定制契约）。" },
          customMode: { type: "string", description: "mode='custom' 可选：底层运行形态 discovery（默认）| audit | supplement。" },
          assetKinds: {
            type: "array",
            items: { type: "string" },
            description: "mode='custom' 可选：需要的硬资产探针类型，如 ['geo_point','readable_webpage','high_res_image','direct_pdf','captioned_video']。",
          },
          maxCny: { type: "number", description: "mode='custom' 可选：预算上限（元，默认 18）。" },
          minutes: { type: "number", description: "mode='custom' 可选：时长上限（分钟，默认 35）。" },
          question: { type: "string", description: "调研问题（discovery/custom 时必填；audit / supplement 可省）。" },
          stopIds: { type: "array", items: { type: "string" }, description: "audit / supplement 可选：指定要体检或补齐的停留点 id 列表（省略则自动选全部或有缺项的点）。" },
          missingDimensions: {
            type: "array",
            items: { type: "string" },
            description: "supplement 可选：指定缺项维度，枚举 real_spot_photos | spot_geo_coords | light_and_facing | bad_weather_fallback | rules_and_access。",
          },
          weatherFallback: { type: "boolean", description: "discovery 可选：true 表示专门找雨雪/大风室内或背风备选机位。" },
          background: { type: "string", description: "可选补充背景（服务端会自动带入当前 ExplorePlan 的目的地、日期、模特、器材与已有停留点）。" },
          expected: { type: "string", description: "可选期望产出补充说明。" },
          constraints: { type: "string", description: "可选约束条件。" },
          delegationId: { type: "string", description: "action='status' 时可选：只查某一条委托。" },
        },
        output,
        async execute(args) {
          return unwrap(await call("explore", "swarm_delegate", args));
        },
      }),
    );

    register(
      defineTool({
        name: "explore_ref_view",
        description:
          "用视觉模型实际看一眼档案里的参考图（每次最多 6 张），核对画面内容到底是什么地标/景物、有没有抓进无关杂图（漫画、聊天截图、广告等），避免盲绑错图。传 refIds 数组（或 stopId 查看某机位已绑的图）。",
        parameters: {
          refIds: { type: "array", items: { type: "string" }, description: "要查看的参考图 id 列表（最多 6 张）。" },
          refId: { type: "string", description: "单张参考图 id（可选）。" },
          stopId: { type: "string", description: "可选：看某个停留点已绑定的参考图。" },
          ask: { type: "string", description: "可选：想让视觉模型重点核对什么。" },
        },
        output,
        async execute(args) {
          return unwrap(await call("explore", "ref_view", args));
        },
      }),
    );

    register(
      defineTool({
        name: "explore_ref_remove",
        description:
          "从这份档案中删除抓错、重复或无关的参考图（会同时通知页面立刻刷新）。清理杂图或替换旧图时使用。",
        parameters: {
          refIds: { type: "array", items: { type: "string" }, description: "要删除的参考图 id 列表（最多 30 张）。" },
          refId: { type: "string", description: "单张参考图 id（可选）。" },
        },
        output,
        async execute(args) {
          return unwrap(await call("explore", "ref_remove", args));
        },
      }),
    );

    register(
      defineTool({
        name: "explore_ref_add",
        description:
          "把网上找到的参考图收进这份档案，或把已有参考图绑定到停留点（支持单张 refId，也支持 bindings 数组一次批量绑定最多 30 张）。服务端抄一份副本并实时刷新页面。kind：same-spot = 该机位实拍，style = 风格参考，别把风格参考说成实拍。",
        parameters: {
          url: { type: "string", description: "图片地址或带图的网页地址（http/https）；改/绑已有参考图时可不传，改传 refId 或 bindings。" },
          refId: { type: "string", description: "可选：单张已有参考图 id（用来把它改标为 same-spot 并绑到 stopId）。" },
          bindings: {
            type: "array",
            items: { type: "object", additionalProperties: true },
            description: '可选：批量绑定数组，例如 [{"refId":"...","stopId":"...","kind":"same-spot"}]（一次最多 30 张）。',
          },
          kind: { type: "string", description: "same-spot | style。" },
          stopId: { type: "string", description: "关联到哪个停留点（可选）。" },
          author: { type: "string", description: "作者，知道才填。" },
          platform: { type: "string", description: "平台，比如 小红书 / Instagram / Flickr。" },
          takenAt: { type: "string", description: "拍摄或发布的时间，知道才填。" },
        },
        output,
        async execute(args) {
          return unwrap(await call("explore", "ref_add", args));
        },
      }),
    );

    register(
      defineTool({
        name: "explore_book",
        description:
          "生成两版计划书之一：brief 是一页精简版，full 是总览加每个停留点一页。用户说「出一份计划书 / 打印一份」就用它，生成后自动入档，不用再问要不要挂载。只用同一计划修订的地图快照：素材不齐会返回 needs_map_snapshot 并请用户打开计划页面点一次生成，这时不要假称已经生成。",
        parameters: { variant: { type: "string", description: "brief | full。" } },
        output,
        async execute(args) {
          return unwrap(await call("explore", "book", args));
        },
      }),
    );

    register(
      defineTool({
        name: "explore_refs",
        description:
          "读这份档案里的参考图（用户上传的、以及从网上入档的）。image 为 null 表示没拿到图，只有来源，这时照实说「只有链接」，不要拿别的图顶替。",
        parameters: {},
        output,
        async execute() {
          return unwrap(await call("explore", "refs", {}));
        },
      }),
    );

    register(
      defineTool({
        name: "explore_usage",
        description: "看这份计划已经用掉的模型调用与 token（按用途、按模型、Search/Fetch 次数）。未知的用量是未知，不是 0。",
        parameters: {},
        output,
        async execute() {
          return unwrap(await call("explore", "usage", {}));
        },
      }),
    );

    register(
      defineTool({
        name: "explore_weather",
        description:
          "读这份计划里停留点的逐时天气（Open-Meteo，真实预报）：云量 %、降水概率 %、降水量 mm/h、风速与阵风 m/s、温度 °C，按那个点自己的位置和当地时间给，跨午夜取完整时段。返回里带取数时间、来源，以及 state（ok / out_of_range / failed）；out_of_range 说明那一天还没进预报范围，约从 fromDate 起能查，这时不要编数据。",
        parameters: {
          stopId: { type: "string", description: "只看某个停留点；不传就看全部已确认停留点（还没有停留点时按目的地给）。" },
          refresh: { type: "boolean", description: "true 时不复用 20 分钟内的旧快照，重新取一次。" },
        },
        output,
        async execute(args) {
          return unwrap(await call("explore", "weather", args));
        },
      }),
    );

    register(
      defineTool({
        name: "explore_sun",
        description:
          "算真实太阳时刻与方向：日出日落、正午、金色时刻（太阳高度 −4°～6°）、蓝调（−6°～−4°），停留点拍摄时段两端的太阳方位（真北 0° 顺时针）与高度角；有地形数据时连同每个点的山后见光时段一起给；同时给双位置受光 light2（机位点与模特点分开，state 是 night / terrain / building / maybe_lit / unknown，楼挡时带 buildingIds，未知原因写在 missing）。方位和时刻按停留点位置与拍摄地点时区。只下这几档结论：没有「确定有光」。",
        parameters: {
          stopId: { type: "string", description: "只算某个停留点；不传就算全部停留点（没有停留点时按目的地算）。" },
        },
        output,
        async execute(args) {
          return unwrap(await call("explore", "sun", args));
        },
      }),
    );

    register(
      defineTool({
        name: "explore_view",
        description:
          "把页面地图移到某个位置和缩放（用户手动拖过地图就会停止跟随，不会抢回来）。center 是 WGS84 [经度, 纬度]。",
        parameters: {
          viewport: {
            type: "object",
            required: true,
            additionalProperties: true,
            description: '{"center":[135.78,35.01],"zoom":14,"bearing":0,"pitch":0}',
          },
          basemap: { type: "string", description: "vector | satellite。" },
        },
        output,
        async execute(args) {
          return unwrap(await call("explore", "view", args));
        },
      }),
    );

    register(
      defineTool({
        name: "explore_undo",
        description: "撤回你自己最近一笔画布改动（只动画布，不动正式停留点和路线）。",
        parameters: {},
        output,
        async execute() {
          return unwrap(await call("explore", "undo", {}));
        },
      }),
    );

    // ── 回顾：照片与对时（10-explore-v2-contract.md §2.3–2.5）──
    register(
      defineTool({
        name: "explore_photos",
        description:
          "列这次回来的照片：按落位与线索给每一项的 id、文件名、校正后时间、落位依据（gps / event / plan_time / manual / unplanned / pending）、AI 标记与统计提示。返回里带 total / returned / hasMore / remaining：hasMore 为 true 说明后面还有照片没列出来，要接着看就把 cursor 原样传回来翻页。这只给统计，不代表你看过照片；没列出来的那些别说成「全部看完了」。",
        parameters: {
          stopId: { type: "string", description: "只看落位到某个停留点的照片。" },
          group: { type: "string", description: "unplanned（计划外）| pending（待确认）。" },
          cursor: { type: "string", description: "翻页用，上一页返回的 cursor。" },
          limit: { type: "number", description: "一次最多多少张，默认 60。" },
        },
        output,
        async execute(args) {
          return unwrap(await call("explore", "photos", args));
        },
      }),
    );

    register(
      defineTool({
        name: "explore_field_events",
        description:
          "读这次现场记录：到了 / 拍到了 / 笔记 / 情况变了，带设备时间、停留点与更正后的内容。打卡可能晚于快门，也可能只是路过，写时间时别把它当拍摄时刻。",
        parameters: {},
        output,
        async execute() {
          return unwrap(await call("explore", "field_events", {}));
        },
      }),
    );

    register(
      defineTool({
        name: "explore_contact_sheet",
        description:
          "把一组照片拼成一张联系表看一眼（按顺序从左到右、上到下一次对应每张照片的 id）。适合先快速过一遍再挑。返回每张照片的初步结论（对焦 sharp/soft/unknown、曝光 ok/dark/bright、一句话说明、是否 uncertain）。联系表是缩略图，看不清细节；要确认闭眼或纹理就再用 explore_photo_view。",
        parameters: {
          stopId: { type: "string", description: "只看某个停留点的照片。" },
          photoIds: { type: "array", items: { type: "string" }, description: "指定照片 id（最多 20 张）。" },
        },
        output,
        async execute(args) {
          return unwrap(await call("explore", "photo_contact_sheet", args));
        },
      }),
    );

    register(
      defineTool({
        name: "explore_photo_view",
        description:
          "仔细看一两张照片（最多 4 张）：默认看 1600px 预览；给 region（0–1 的比例）就看那块原图局部。返回对焦、曝光、一句话说明与是否 uncertain。看过之后才能在标记里说「细看过」。",
        parameters: {
          photoIds: { type: "array", items: { type: "string" }, required: true, description: "照片 id，1–4 张。" },
          region: {
            type: "object",
            additionalProperties: true,
            description: '要看局部时给 {"x":0.3,"y":0.2,"w":0.4,"h":0.4}（0–1 比例）。',
          },
          ask: { type: "string", description: "你这次想确认什么（例如「有没有闭眼」）。" },
        },
        output,
        async execute(args) {
          return unwrap(await call("explore", "photo_view", args));
        },
      }),
    );

    register(
      defineTool({
        name: "explore_photo_mark",
        description:
          "给照片打 AI 标记：recommend（推荐）或 alternate（备选），null 表示取消标记；reason 写清楚为什么（一句话）。这是你的建议，不等于用户精选——用户自己还能改。inspected 要照实：只看了联系表就写 preview，看过局部才写 detail。",
        parameters: {
          photoIds: { type: "array", items: { type: "string" }, required: true, description: "照片 id。" },
          mark: { type: "string", required: true, description: "recommend | alternate | null。" },
          reason: { type: "string", description: "为什么选它，一句话。" },
          inspected: { type: "string", description: "preview | detail。" },
        },
        output,
        async execute(args) {
          return unwrap(await call("explore", "photo_mark", args));
        },
      }),
    );

    register(
      defineTool({
        name: "explore_compare",
        description:
          "生成「计划 vs 实际」：每个停留点有没有拍摄证据、实际开始时间、迟到多少分钟、当天的见光、笔记与照片 id。none_found 只是没找到拍摄证据，不等于没去；lateMin 为 null 表示对时不准，别自己算一个。",
        parameters: {
          revision: { type: "number", description: "对照哪一版计划；不传就用当前版。" },
        },
        output,
        async execute(args) {
          return unwrap(await call("explore", "compare", args));
        },
      }),
    );

    register(
      defineTool({
        name: "explore_travelogue",
        description:
          "保存一版游记（Markdown）：正文里用真实碎片（打卡、照片、笔记、天气快照），没有素材的地方不要补。要插图就用约定写法 ![一句说明](photo:<照片id>)——页面会渲染成图片，导出时自动换成真实图片地址；别把裸 id 直接写进正文。会存成新的一版，用户能在页面上接着改。",
        parameters: {
          markdown: { type: "string", required: true, description: "游记正文（Markdown）。" },
          baseRevision: { type: "number", description: "在用户看到的那一版上改时传它的修订号；不传就基于最新一版。" },
        },
        output,
        async execute(args) {
          return unwrap(await call("explore", "travelogue", args));
        },
      }),
    );

    register(
      defineTool({
        name: "explore_experience",
        description:
          "提出一条经验，让用户确认后存进资料：target=place 存成账户级地点经验（name/at/radiusM/observedOn/text，可选 standpoint/season/timeOfDay），target=model 追加到某位模特的资料（要给 profileId）。只写这一次观察到的（带日期、站位、依据），不要升级成全年规律，也不要把推测写成事实。返回 pending，等用户点确认才算存下。",
        parameters: {
          target: { type: "string", required: true, description: "place | model。" },
          title: { type: "string", required: true, description: "这条经验的一句话标题。" },
          text: { type: "string", required: true, description: "正文：观察到的具体事实。" },
          profileId: { type: "string", description: "target=model 时必填：模特资料 id。" },
          name: { type: "string", description: "target=place 时的地点名。" },
          at: { type: "array", items: { type: "number" }, description: "target=place 时的坐标 [经度, 纬度]。" },
          radiusM: { type: "number", description: "地点经验的适用范围半径（米）。" },
          standpoint: { type: "string", description: "站位描述。" },
          observedOn: { type: "string", description: "观察日期 YYYY-MM-DD。" },
          season: { type: "string", description: "季节。" },
          timeOfDay: { type: "string", description: "时段。" },
          evidence: {
            type: "object",
            additionalProperties: true,
            description: '依据：{"photoIds":["…"],"eventIds":["…"]}',
          },
        },
        output,
        async execute(args) {
          return unwrap(await call("explore", "experience", args));
        },
      }),
    );
  }

  // 第 7 节：档案工具。七个台的最小侧边会话都靠这组工具；和页面调同一组服务函数。
  const dossierTool = (name, description, parameters) =>
    register(
      defineTool({
        name,
        description,
        parameters,
        output,
        async execute(args) {
          const out = await call("dossiers", name.replace(/^dossier_/, "").replace(/_/g, "_"), args);
          return out.error ?? out.result;
        },
      }),
    );

  dossierTool("dossier_list", "列出/搜索这个账户的档案。", {
    bench: { type: "string", description: "只看某个台：research/curriculum/…；不传就是全部。" },
    q: { type: "string", description: "按标题或目标搜索。" },
    view: { type: "string", description: "active | archived。" },
  });
  dossierTool("dossier_get", "读取一份档案的概况、最近运行和成果。", {
    dossierId: { type: "string", description: "档案 id；不传就是当前这份。" },
  });
  dossierTool("dossier_create", "新建一份档案。", {
    bench: { type: "string", required: true, description: "工作台 id。" },
    kind: { type: "string", description: "reading | topic | workspace | learning。" },
    title: { type: "string", description: "用户明确给了标题才传。" },
    intent: { type: "string", description: "用户想做什么。" },
  });
  dossierTool("dossier_update", "改档案标题、目标或标记完成。", {
    dossierId: { type: "string" },
    baseVersion: { type: "number", description: "必填：读到的最新版本号。" },
    title: { type: "string" },
    intent: { type: "string" },
    lifecycle: { type: "string", description: "active | completed。" },
  });
  dossierTool("dossier_archive", "归档一份档案；有活跃工作时会返回确认卡。", { dossierId: { type: "string" } });
  dossierTool("dossier_unarchive", "取消归档。", { dossierId: { type: "string" } });
  dossierTool("dossier_delete", "请求删除一份档案，只返回确认卡，不直接删。", { dossierId: { type: "string" } });
  dossierTool("dossier_attach_course", "把一门已有课程加进学习档案。", {
    dossierId: { type: "string" },
    courseId: { type: "string", required: true },
    title: { type: "string" },
  });
  dossierTool("dossier_detach", "把一项成果从档案里解除关联（不删原件）。", {
    dossierId: { type: "string" },
    artifactId: { type: "string", required: true },
  });

  // 课程台最小能力：把一份简短学习计划交给用户确认并同时入档。
  // 计划确认就是入档批准，不额外再要一次。
  register(
    defineTool({
      name: "course_plan",
      description:
        "提交一份简短学习计划（目标 + 少量阶段）给用户确认；用户同意后这份计划即写入课程档案，并回报已入档。计划确认与入档是同一次批准。",
      parameters: {
        goal: { type: "string", required: true, description: "这次要达成的学习目标，一两句话。" },
        steps: {
          type: "array",
          items: { type: "object", additionalProperties: true },
          description: "计划阶段，每项含 title 与可选 detail；保持简短。",
        },
        note: { type: "string", description: "可选的补充说明。" },
      },
      output,
      async execute(args) {
        const first = await call("courses", "plan", args);
        if (first.error) return first.error;
        if (!first.pending) return first.result;
        return waiting("这份学习计划并入档", first.approvalId);
      },
    }),
  );

  register(
    defineTool({
      name: "clarify_question",
      description:
        "在这一段对话里向用户提问。要让用户点选（论文或几个角度/方案都行）就把选项放进 candidates（或 options / choices，字符串数组也收）：用户会看到可点的选项；要不要多选自己声明 multi:true，默认单选；用户随时可以直接打字补充，不用假装只能选。选项写在问题正文里（①②③）在界面上是没有可点项的。不要替用户选。",
      parameters: {
        question: { type: "string", required: true, description: "要问的问题。" },
        kind: { type: "string", description: "text | paper_pick。" },
        candidates: { type: "array", items: { type: "object", additionalProperties: true }, description: "真实候选论文（{id,title,authors,venue}）。" },
        options: { type: "array", items: { type: "string" }, description: "文字选项：几个角度、几个方案、几篇候选。" },
        multi: { type: "boolean", description: "允许用户多选；不写就是单选。" },
      },
      output,
      timeoutMs: 660_000,
      async execute(args) {
        const choices = Array.isArray(args.candidates) && args.candidates.length > 0
          ? args.candidates
          : Array.isArray(args.options) && args.options.length > 0
            ? args.options
            : null;
        const askArgs = choices ? { ...args, candidates: choices, kind: "paper_pick" } : args;
        // 用户已经回答过（续接那一轮）会直接拿到答案；还没回答就交出去等待。
        const first = await call("cards", "clarify.question", askArgs);
        if (first.error) return first.error;
        if (!first.pending) return first.result;
        return waiting("需要你确认的信息", first.approvalId);
      },
    }),
  );
}
