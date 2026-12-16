/**
 * 探索台群研「导演级终稿综合器」（参照课程台 curriculum/swarm.ts 的 normalizeScout）。
 *
 * 把群研全量 claims（不再只截前 6 条）+ 全部 evidence URL + 报告，综合为：
 * 1) 给人读的决策简报（3 条反直觉结论、官方气象+避风动线、针对已选模特与器材的实拍/穿搭/防穿帮要点、未查到清单）；
 * 2) 给探索台落图的结构化机位（精确坐标、时段、焦段、参数行、引导词、规则出处、备选、以及白名单实拍图链接）。
 *
 * 落图时自动把白名单网页图 + Wikimedia Commons 公开实景地标图存成 `same-spot` 本地副本，
 * 挂到每个停留点的 `refs` 上，解决「只有文字坐标、最后一公里找不到机位」的痛点。
 */
import type { LngLat, Op, ShotSettings, SwarmSnapshot } from "@reinlab/contracts";
import type { Database } from "../db/database";
import type { ModelService } from "../curriculum/models";
import { searchAmapSpotPhotos, searchPlaces } from "./providers";
import {
  addWebRef,
  fetchWebRef,
  searchFlickrSpotPhotos,
  searchWikimediaSpotPhotos,
  type ExploreStorage,
} from "./refs";
import { applyOps, readPlan, type OpsOutcome } from "./service";

export type BriefPhotoCandidate = {
  url: string;
  title?: string;
  platform?: string;
};

export type BriefSpot = {
  name: string;
  area?: string;
  searchQuery?: string;
  /** WGS84 [lng, lat] */
  coordinates: LngLat | null;
  window: { startHHMM: string; endHHMM: string } | null;
  facing: number | null;
  focal: number[];
  settings: {
    focalMm: number | null;
    aperture: number | null;
    shutterS: number | null;
    iso: number | null;
  } | null;
  reason: string;
  composition?: string;
  guidance: string[];
  outfitNotes?: string;
  rules: { text: string; sourceName?: string; sourceUrl?: string }[];
  fallback?: string;
  photoUrls: BriefPhotoCandidate[];
};

export type ExploreSwarmBrief = {
  generatedAt: string;
  runId: string;
  claimsTotal: number;
  evidenceTotal: number;
  takeaways: string[];
  weatherAndRoute: string;
  shootingTips: string[];
  spots: BriefSpot[];
  unknowns: string[];
};

const BRIEF_SYSTEM = `你是 ReinLab 探索台的「旅拍总导演 & 终稿综合编辑」。你会收到真实多研究员群研的全部结论（claims）、原始证据来源（evidence，含真实 URL）、研究报告（report），以及用户当前探索计划的真实目的地、拍摄日期、模特信息与手里已有的机身/镜头。

任务：把这些零散调研综合成一份「既能直接指导实拍、又能精准落图」的结构化导演简报 JSON。

硬规则：
1. takeaways（3–4 条）：开篇先讲「决定成败的反直觉结论」（例如入口迁改、公交停运、喷泉停演与灯光秀时间、冬季太阳偏南导致哪条海岸只有上午有光、国内官方气象小雪/大风预警与背风选择）。
2. weatherAndRoute：结合国内官方气象预报（中央气象台/中国天气网）和风向体感，给出清晰的一日顺光避风动线与体温管理节奏。
3. shootingTips（3–6 条）：必须紧扣用户已有模特（身高/风格）与手里镜头（如 35mm / 85mm，不要推荐用户没有的焦段，若焦段不够可建议机身 APS-C 裁切或前移站位），写清穿搭配色、物距参考、防穿帮细节（如冬季干河床裁切、逆风速拍、电池贴身与进室内密封袋防结露）。
4. spots（4–5 个最互补、差异化最强的机位）：
   - name 写具体准确地名；searchQuery 写适合高德搜索的完整地名（含城市）；
   - coordinates 若证据里明确给出了精确 WGS84 [lng, lat] 就原样填，不编造，不确定就填 null；
   - window 必须结合成稿里的当日时间轴或顺光避风动线，按北京时间 24 小时制为每个机位填上明确时段 {"startHHMM":"09:00","endHHMM":"10:30"}（不要留 null）；
   - facing 写相机朝向角度（0–359，正北=0 顺时针），不确定填 null；
   - focal 只从用户已有焦段里选（数字数组如 [85, 35]）；
   - settings 给出实用起点 {"focalMm":85,"aperture":2.8,"shutterS":0.002,"iso":200}（shutterS 用秒，如 1/500s = 0.002）；
   - reason 一两句点透为什么出片 + 具体站位；
   - composition 写构图要点与防穿帮提示；
   - guidance 给 2–3 句可直接念给模特的动作/情绪引导词；
   - rules 列出门票/入口/开放/禁飞/三脚架/商拍限制，每条标明来源口径（官方 / 平台 / 网友经验），sourceUrl 必须逐字来自证据 URL 白名单；
   - fallback 写大风/雨雪时的室内或背风替代方案；
   - photoUrls 列出 0–3 个来自「证据 URL 白名单」中含该机位实拍图或实景大图的链接（严禁编造或改写 URL！）。
5. unknowns（2–6 条）：诚实列出这次群研「未查到官方明文」的项目（如商拍/三脚架规定、当日实时闭园公告等）。

只输出紧凑合法的 JSON 对象（不要冗长复述，每条文字控制在 40–100 字，快速直出）：
{"takeaways":[],"weatherAndRoute":"","shootingTips":[],"spots":[{"name":"","area":"","searchQuery":"","coordinates":[121.7,38.88],"window":{"startHHMM":"09:00","endHHMM":"10:30"},"facing":120,"focal":[85,35],"settings":{"focalMm":85,"aperture":2.8,"shutterS":0.002,"iso":200},"reason":"","composition":"","guidance":[],"outfitNotes":"","rules":[{"text":"","sourceName":"","sourceUrl":""}],"fallback":"","photoUrls":[{"url":"","title":"","platform":""}]}],"unknowns":[]}`;

const str = (v: unknown, max = 400): string =>
  typeof v === "string" ? v.trim().slice(0, max) : "";

const strList = (v: unknown, maxItems = 8, maxLen = 280): string[] =>
  Array.isArray(v)
    ? v
        .map((x) => str(x, maxLen))
        .filter(Boolean)
        .slice(0, maxItems)
    : [];

const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

function allowedEvidenceUrls(snapshot: SwarmSnapshot): Set<string> {
  const urls = new Set<string>();
  for (const ev of snapshot.evidence) {
    const ref = str(ev?.source?.ref, 800);
    if (/^https?:\/\//i.test(ref)) urls.add(ref);
  }
  for (const src of snapshot.report?.sources ?? []) {
    const u = str(src, 800);
    if (/^https?:\/\//i.test(u)) urls.add(u);
  }
  return urls;
}

function validLngLat(v: unknown): LngLat | null {
  if (!Array.isArray(v) || v.length !== 2) return null;
  const lng = num(v[0]);
  const lat = num(v[1]);
  if (lng === null || lat === null) return null;
  if (Math.abs(lng) > 180 || Math.abs(lat) > 90) return null;
  if (lng === 0 && lat === 0) return null;
  return [lng, lat];
}

function sanitizeBrief(
  raw: Record<string, unknown>,
  snapshot: SwarmSnapshot,
  whitelist: Set<string>,
): ExploreSwarmBrief {
  const rawSpots = Array.isArray(raw.spots) ? raw.spots : [];
  const spots: BriefSpot[] = [];
  for (const entry of rawSpots.slice(0, 6)) {
    if (!entry || typeof entry !== "object") continue;
    const s = entry as Record<string, unknown>;
    const name = str(s.name, 80);
    if (!name) continue;
    const w = s.window && typeof s.window === "object" ? (s.window as Record<string, unknown>) : null;
    const startHHMM = w ? str(w.startHHMM, 10) : "";
    const endHHMM = w ? str(w.endHHMM, 10) : "";
    const st = s.settings && typeof s.settings === "object" ? (s.settings as Record<string, unknown>) : null;
    const focal = Array.isArray(s.focal)
      ? s.focal.map(num).filter((n): n is number => n !== null && n >= 8 && n <= 1200).slice(0, 4)
      : [];
    const rules = Array.isArray(s.rules)
      ? s.rules
          .map((r) => {
            if (!r || typeof r !== "object") return null;
            const o = r as Record<string, unknown>;
            const text = str(o.text, 260);
            if (!text) return null;
            const sourceUrl = str(o.sourceUrl, 600);
            return {
              text,
              ...(str(o.sourceName, 80) ? { sourceName: str(o.sourceName, 80) } : {}),
              ...(sourceUrl && whitelist.has(sourceUrl) ? { sourceUrl } : {}),
            };
          })
          .filter((x): x is NonNullable<typeof x> => !!x)
          .slice(0, 6)
      : [];
    const photoUrls = Array.isArray(s.photoUrls)
      ? s.photoUrls
          .map((p) => {
            if (!p || typeof p !== "object") return null;
            const o = p as Record<string, unknown>;
            const url = str(o.url, 800);
            if (!url || !whitelist.has(url)) return null;
            return {
              url,
              ...(str(o.title, 120) ? { title: str(o.title, 120) } : {}),
              ...(str(o.platform, 40) ? { platform: str(o.platform, 40) } : {}),
            };
          })
          .filter((x): x is NonNullable<typeof x> => !!x)
          .slice(0, 3)
      : [];
    const facingRaw = num(s.facing);
    spots.push({
      name,
      ...(str(s.area, 80) ? { area: str(s.area, 80) } : {}),
      ...(str(s.searchQuery, 100) ? { searchQuery: str(s.searchQuery, 100) } : {}),
      coordinates: validLngLat(s.coordinates),
      window: HHMM.test(startHHMM) && HHMM.test(endHHMM) ? { startHHMM, endHHMM } : null,
      facing: facingRaw !== null && facingRaw >= 0 && facingRaw < 360 ? Math.round(facingRaw) : null,
      focal,
      settings: st
        ? {
            focalMm: num(st.focalMm),
            aperture: num(st.aperture),
            shutterS: num(st.shutterS),
            iso: num(st.iso),
          }
        : null,
      reason: str(s.reason, 360) || "群研推荐机位",
      ...(str(s.composition, 360) ? { composition: str(s.composition, 360) } : {}),
      guidance: strList(s.guidance, 4, 180),
      ...(str(s.outfitNotes, 260) ? { outfitNotes: str(s.outfitNotes, 260) } : {}),
      rules,
      ...(str(s.fallback, 240) ? { fallback: str(s.fallback, 240) } : {}),
      photoUrls,
    });
  }
  return {
    generatedAt: new Date().toISOString(),
    runId: snapshot.run.id,
    claimsTotal: snapshot.claims.length,
    evidenceTotal: snapshot.evidence.length,
    takeaways: strList(raw.takeaways, 5, 300),
    weatherAndRoute: str(raw.weatherAndRoute, 900),
    shootingTips: strList(raw.shootingTips, 8, 280),
    spots,
    unknowns: strList(raw.unknowns, 8, 220),
  };
}

/** 把群研全量 claims + evidence + report（以及可选的主控综合成稿）综合为探索台导演级简报。 */
export async function normalizeExploreSwarmBrief(input: {
  models: ModelService;
  accountId: string;
  snapshot: SwarmSnapshot;
  question: string;
  planSummary: string;
  transcriptText?: string;
}): Promise<ExploreSwarmBrief> {
  const { snapshot } = input;
  const whitelist = allowedEvidenceUrls(snapshot);
  const transcript = typeof input.transcriptText === "string" ? input.transcriptText.trim() : "";
  if (transcript) {
    for (const m of transcript.matchAll(/https?:\/\/[^\s"'<>)\]}，。；]+/gi)) {
      const cleaned = m[0].replace(/[.,;:!?]+$/, "");
      if (cleaned.length <= 800) whitelist.add(cleaned);
    }
  }
  const claimsBlock = snapshot.claims
    .slice(0, 80)
    .map((c, i) => `${i + 1}. [${c.status}] ${c.text.slice(0, 420)}`)
    .join("\n");
  const evidenceBlock = snapshot.evidence
    .slice(0, 60)
    .map((e, i) => {
      const title = str(e.source?.title, 120) || "来源";
      const ref = str(e.source?.ref, 400);
      const loc = str(e.locator?.section ?? e.locator?.quote, 120);
      return `${i + 1}. ${title}${ref ? ` | URL: ${ref}` : ""}${loc ? ` | 摘录: ${loc}` : ""}`;
    })
    .join("\n");
  const reportBlock = snapshot.report
    ? [
        `报告状态：${snapshot.report.state}`,
        snapshot.report.verified?.length ? `已核实：\n- ${snapshot.report.verified.slice(0, 12).join("\n- ")}` : "",
        snapshot.report.limits?.length ? `限制：\n- ${snapshot.report.limits.slice(0, 8).join("\n- ")}` : "",
        snapshot.report.gaps?.length ? `未查到/缺口：\n- ${snapshot.report.gaps.slice(0, 8).join("\n- ")}` : "",
      ]
        .filter(Boolean)
        .join("\n")
    : "（群研尚在收尾中，以下基于已产出的全部结论与证据综合）";

  // 去掉末尾审计任务 ID 等冗余段落，减少推理模型无谓耗时
  const trimmedTranscript = transcript
    .replace(/\n##\s*十、[\s\S]*$/m, "")
    .slice(0, 11_000);

  const userPrompt = [
    `【委托问题】\n${input.question}`,
    `【当前探索计划与器材背景】\n${input.planSummary}`,
    `【群研报告摘要】\n${reportBlock}`,
    ...(trimmedTranscript ? [`【群研主控多路综合成稿（完整事实与出处）】\n${trimmedTranscript}`] : []),
    `【全量群研结论（共 ${snapshot.claims.length} 条）】\n${claimsBlock || "（暂无）"}`,
    `【证据来源 URL 白名单（共 ${whitelist.size} 条，photoUrls 与 sourceUrl 只能逐字取自这里或上文成稿里真实出现的 URL）】\n${
      evidenceBlock || [...whitelist].slice(0, 30).map((u, i) => `${i + 1}. URL: ${u}`).join("\n") || "（暂无）"
    }`,
  ].join("\n\n");

  const result = await input.models.callLLM<Record<string, unknown>>(input.accountId, {
    system: BRIEF_SYSTEM,
    json: true,
    temperature: 0.2,
    maxTokens: 6_000,
    purpose: "explore-swarm-brief",
    signal: AbortSignal.timeout(300_000),
    messages: [{ role: "user", content: userPrompt }],
  });

  const parsed =
    result.content && typeof result.content === "object"
      ? (result.content as Record<string, unknown>)
      : {};
  return sanitizeBrief(parsed, snapshot, whitelist);
}

/** 根据 IANA 时区把 YYYY-MM-DD + HH:MM 转为带时区偏移的 ISO 字符串（默认东八区 +08:00）。 */
function toIsoWithOffset(day: string, hhmm: string, tz: string): string {
  // 对中国常见时区直接用精确 +08:00，其余按 Intl 反推偏移
  if (tz === "Asia/Shanghai" || tz === "Asia/Chongqing" || tz === "Asia/Hong_Kong") {
    return `${day}T${hhmm}:00+08:00`;
  }
  try {
    const probe = new Date(`${day}T${hhmm}:00Z`);
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      timeZoneName: "shortOffset",
    }).formatToParts(probe);
    const raw = parts.find((p) => p.type === "timeZoneName")?.value ?? "GMT+08:00";
    const m = /^GMT([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(raw);
    if (m) {
      const off = `${m[1]}${m[2].padStart(2, "0")}:${(m[3] ?? "00").padStart(2, "0")}`;
      return `${day}T${hhmm}:00${off}`;
    }
  } catch {
    // fallback below
  }
  return `${day}T${hhmm}:00+08:00`;
}

/** 构造机位实拍图搜索词：去掉括号补充说明，优先用 searchQuery / 真实城市名提高 Wikimedia 命中率。 */
function cleanPhotoQuery(city: string, spotName: string, searchQuery?: string): string[] {
  const clean = (s: string) =>
    s
      .replace(/[（(][^）)]*[）)]/g, " ")
      .replace(/[·•\-—/]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  const base = clean(spotName);
  const short = base.split(" ").slice(0, 2).join(" ");
  const sq = searchQuery ? clean(searchQuery) : "";
  const out = [
    sq,
    city && !base.includes(city) ? `${city} ${base}` : base,
    city && short && !short.includes(city) ? `${city} ${short}` : short,
    base,
  ];
  return [...new Set(out.filter((x) => x.length >= 2))];
}

function inferCityHint(planTitle: string, destName: string, brief: ExploreSwarmBrief): string {
  const corpus = [
    destName,
    planTitle,
    brief.spots.map((s) => `${s.area ?? ""} ${s.searchQuery ?? ""} ${s.name}`).join(" "),
    brief.weatherAndRoute,
  ].join(" ");
  const m = corpus.match(/([\u4e00-\u9fa5]{2,4})市/);
  if (m) return m[1];
  for (const spot of brief.spots) {
    const seg = (spot.area ?? spot.searchQuery ?? "").trim().split(/[\s·,，]/)[0] ?? "";
    if (seg.length >= 2 && seg.length <= 4 && !/区$|街$|路$|广场$|公园$/.test(seg)) return seg;
  }
  return destName.replace(/广场|公园|景区|风景区|商务区/g, "").trim();
}

/**
 * 把导演简报里的结构化机位落进探索计划：
 * 1) 可选先替换掉现有停留点；
 * 2) 缺坐标的用高德搜点补齐真实 WGS84；
 * 3) 每个机位自动抓 1–2 张 `same-spot` 实拍图副本（优先群研白名单 URL，再兜底 Wikimedia Commons 公开实景图），
 *    挂进 `explore_ref` 并绑定到对应 `stop.refs`；
 * 4) 一次 `applyOps` 落库，填满 `02 机位` 所需参数/引导词/规则/穿搭/备选。
 */
export async function applyBriefToExplorePlan(input: {
  db: Database;
  storage?: ExploreStorage;
  account: string;
  dossierId: string;
  brief: ExploreSwarmBrief;
  replaceExisting?: boolean;
}): Promise<{
  outcome: OpsOutcome;
  addedSpots: number;
  photosSaved: number;
  sourceOnlyRefs: number;
}> {
  const bundle = await input.db.withAccount(input.account, (client) =>
    readPlan(client, input.account, input.dossierId),
  );
  const plan = bundle.plan;
  const tz = plan.destination?.timezone ?? "Asia/Shanghai";
  const day = plan.days[0] ?? new Date().toISOString().slice(0, 10);
  const cityHint = inferCityHint(plan.title ?? "", plan.destination?.name ?? "", input.brief);
  const near = plan.destination?.center ?? null;

  // 先在事务外并行做地理核对与实拍图抓取，避免占着 DB 事务等外部 HTTP。
  const prepared = await Promise.all(
    input.brief.spots.map(async (spot) => {
      let coords = spot.coordinates;
      if (!coords) {
        const hits = await searchPlaces({
          q: spot.searchQuery || `${cityHint} ${spot.name}`,
          near,
          timezone: tz,
          limit: 3,
        }).catch(() => []);
        if (hits[0]) coords = hits[0].at;
      }
      if (!coords) coords = near ?? [121.6678, 38.9286];

      const fetchedRefs: {
        pageUrl: string;
        pageTitle?: string;
        author?: string;
        platform?: string;
        image: { bytes: Buffer; mime: string } | null;
      }[] = [];
      const seenImg = new Set<string>();
      const imgCount = () => fetchedRefs.filter((r) => r.image).length;

      // 1) 优先抓群研白名单里的公开攻略页 / 实拍图（马蜂窝、携程、图虫、知乎、文旅官网等）
      for (const cand of spot.photoUrls.slice(0, 2)) {
        const mat = await fetchWebRef(cand.url, { timeoutMs: 8_000 }).catch(() => null);
        if (mat?.image) {
          seenImg.add(cand.url);
          fetchedRefs.push({
            pageUrl: mat.page?.url ?? cand.url,
            pageTitle: mat.page?.title ?? cand.title ?? spot.name,
            platform: cand.platform,
            image: mat.image,
          });
        } else if (mat?.page?.url) {
          fetchedRefs.push({
            pageUrl: mat.page.url,
            pageTitle: mat.page.title ?? cand.title ?? spot.name,
            platform: cand.platform,
            image: null,
          });
        }
        if (imgCount() >= 2) break;
      }

      // 2) 国内机位优先补齐「高德地图 POI 实景图」（复用已有 AMAP_KEY，解决最后一公里实景命中）
      if (imgCount() < 2) {
        for (const q of cleanPhotoQuery(cityHint, spot.name, spot.searchQuery)) {
          const amapPhotos = await searchAmapSpotPhotos({ q, near: coords, limit: 2 }).catch(() => []);
          for (const item of amapPhotos) {
            if (seenImg.has(item.imageUrl)) continue;
            const mat = await fetchWebRef(item.imageUrl, { timeoutMs: 8_000 }).catch(() => null);
            if (mat?.image) {
              seenImg.add(item.imageUrl);
              fetchedRefs.push({
                pageUrl: item.pageUrl,
                pageTitle: item.title || spot.name,
                platform: item.platform,
                image: mat.image,
              });
            }
            if (imgCount() >= 2) break;
          }
          if (imgCount() >= 2) break;
        }
      }

      // 3) 补充 Flickr 公开摄影师实拍视角（比百科照更有构图感）
      if (imgCount() < 2) {
        const flickrHits = await searchFlickrSpotPhotos(
          cleanPhotoQuery(cityHint, spot.name, spot.searchQuery)[0] ?? spot.name,
          2,
        ).catch(() => []);
        for (const item of flickrHits) {
          if (seenImg.has(item.imageUrl)) continue;
          const mat = await fetchWebRef(item.imageUrl, { timeoutMs: 8_000 }).catch(() => null);
          if (mat?.image) {
            seenImg.add(item.imageUrl);
            fetchedRefs.push({
              pageUrl: item.pageUrl,
              pageTitle: item.title || spot.name,
              author: item.author,
              platform: item.platform,
              image: mat.image,
            });
          }
          if (imgCount() >= 2) break;
        }
      }

      // 4) 最后兜底 Wikimedia Commons 公开 CC 协议实景地标图
      if (imgCount() < 1) {
        for (const q of cleanPhotoQuery(cityHint, spot.name, spot.searchQuery)) {
          const wiki = await searchWikimediaSpotPhotos(q, 2);
          if (!wiki.length) continue;
          for (const item of wiki) {
            if (seenImg.has(item.imageUrl)) continue;
            const mat = await fetchWebRef(item.imageUrl, { timeoutMs: 8_000 }).catch(() => null);
            if (mat?.image) {
              seenImg.add(item.imageUrl);
              fetchedRefs.push({
                pageUrl: item.pageUrl,
                pageTitle: item.title || spot.name,
                author: item.author,
                platform: item.platform,
                image: mat.image,
              });
            }
            if (imgCount() >= 2) break;
          }
          if (imgCount() >= 1) break;
        }
      }

      return { spot, coords, fetchedRefs };
    }),
  );

  let photosSaved = 0;
  let sourceOnlyRefs = 0;
  const ops: Op[] = [];

  if (input.replaceExisting) {
    for (const old of plan.stops) {
      ops.push({ op: "stop.remove", id: old.id });
    }
  }

  const outcome = await input.db.withAccount(input.account, async (client) => {
    for (const item of prepared) {
      const refIds: string[] = [];
      for (const fr of item.fetchedRefs) {
        // 有图优先存；没图只留最多 1 条来源卡
        if (!fr.image && refIds.length >= 2) continue;
        const saved = await addWebRef(client, input.storage, {
          account: input.account,
          dossier: input.dossierId,
          kind: "same-spot",
          pageUrl: fr.pageUrl,
          pageTitle: fr.pageTitle ?? item.spot.name,
          author: fr.author ?? null,
          platform: fr.platform ?? null,
          image: fr.image,
        });
        refIds.push(saved.id);
        if (saved.image) photosSaved += 1;
        else sourceOnlyRefs += 1;
      }

      const shotSettings: ShotSettings | undefined = item.spot.settings
        ? {
            focalMm: item.spot.settings.focalMm,
            aperture: item.spot.settings.aperture,
            shutterS: item.spot.settings.shutterS,
            iso: item.spot.settings.iso,
          }
        : undefined;

      const detail: NonNullable<Extract<Op, { op: "stop.add" }>["stop"]["detail"]> = {
        ...(item.spot.composition ? { composition: item.spot.composition } : {}),
        ...(item.spot.guidance.length ? { guidance: item.spot.guidance } : {}),
        ...(shotSettings ? { settings: shotSettings } : {}),
        ...(item.spot.outfitNotes ? { outfit: { notes: item.spot.outfitNotes } } : {}),
        ...(item.spot.rules.length
          ? {
              rules: item.spot.rules.map((r) => ({
                text: r.text,
                ...(r.sourceName || r.sourceUrl
                  ? { source: { name: r.sourceName || "群研核实", ...(r.sourceUrl ? { url: r.sourceUrl } : {}) } }
                  : {}),
              })),
            }
          : {}),
        ...(item.spot.fallback ? { fallback: item.spot.fallback } : {}),
      };

      ops.push({
        op: "stop.add",
        stop: {
          name: item.spot.name,
          kind: "spot",
          state: "candidate",
          geometry: { type: "Point", coordinates: item.coords },
          day,
          window: item.spot.window
            ? {
                start: toIsoWithOffset(day, item.spot.window.startHHMM, tz),
                end: toIsoWithOffset(day, item.spot.window.endHHMM, tz),
              }
            : null,
          reason: item.spot.reason,
          ...(item.spot.facing !== null ? { facing: item.spot.facing } : {}),
          ...(item.spot.focal.length ? { focal: item.spot.focal } : {}),
          ...(Object.keys(detail).length ? { detail } : {}),
          refs: refIds,
        },
      });
    }

    return applyOps(client, input.account, input.dossierId, {
      ops,
      actor: "page",
    });
  });

  return {
    outcome,
    addedSpots: prepared.length,
    photosSaved,
    sourceOnlyRefs,
  };
}
