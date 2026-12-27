/**
 * 探索台 v1.1「轻装带走」极简离线决策卡（单文件自包含 HTML，零外网资源依赖）。
 *
 * 手机浏览器离线秒开、打印友好（@media print）：
 * - 汇总顶部隐性坑红灯（闭馆 / 放票倒计时 / 排队耗散 / 天气预警）
 * - 逐站卡片：业态标签、时段、验毒红绿灯 + 人话裁决、刷评/反话与近 30/90 天拐点、
 *   集中槽点 Top 3（带原帖链接）、避雷/省排队秘籍、已验毒 Plan B、高德一键导航（WGS84→GCJ-02）
 * - 所有用户输入与网页文本严格 HTML 转义，防止 XSS。
 */
import type { ExplorePlan, LngLat, PlanPitfall, Stop, StopCategory, WeatherView } from "@reinlab/contracts";
import { auditPlanPitfalls } from "./pitfalls";

const CATEGORY_LABEL: Record<StopCategory, string> = {
  photo: "旅拍点",
  food: "餐馆美食",
  museum: "博物馆/展馆",
  cafe: "咖啡/茶室",
  sight: "景点/地标",
  market: "街区/市集",
  indoor: "室内备选",
};

const RISK_LABEL = {
  green: "口碑稳 · 推荐去",
  yellow: "有雷点 · 需避坑",
  red: "高危慎去 · 建议换",
  unknown: "样本不足 · 未知",
} as const;

const WEEKDAY_CN = ["", "周一", "周二", "周三", "周四", "周五", "周六", "周日"];

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeHref(url?: string): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

/** 中国大陆 WGS84 → GCJ-02 转换（用于高德一键导航直达，不漂移）。 */
function outOfChina(lng: number, lat: number): boolean {
  return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;
}

function wgs84ToGcj02(lng: number, lat: number): LngLat {
  if (outOfChina(lng, lat)) return [lng, lat];
  const a = 6378245.0;
  const ee = 0.00669342162296594323;
  const x = lng - 105.0;
  const y = lat - 35.0;
  let dLat =
    -100.0 +
    2.0 * x +
    3.0 * y +
    0.2 * y * y +
    0.1 * x * y +
    0.2 * Math.sqrt(Math.abs(x)) +
    ((20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0) / 3.0 +
    ((20.0 * Math.sin(y * Math.PI) + 40.0 * Math.sin((y / 3.0) * Math.PI)) * 2.0) / 3.0 +
    ((160.0 * Math.sin((y / 12.0) * Math.PI) + 320 * Math.sin((y * Math.PI) / 30.0)) * 2.0) / 3.0;
  let dLng =
    300.0 +
    x +
    2.0 * y +
    0.1 * x * x +
    0.1 * x * y +
    0.1 * Math.sqrt(Math.abs(x)) +
    ((20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0) / 3.0 +
    ((20.0 * Math.sin(x * Math.PI) + 40.0 * Math.sin((x / 3.0) * Math.PI)) * 2.0) / 3.0 +
    ((150.0 * Math.sin((x / 12.0) * Math.PI) + 300.0 * Math.sin((x / 30.0) * Math.PI)) * 2.0) / 3.0;
  const radLat = (lat / 180.0) * Math.PI;
  let magic = Math.sin(radLat);
  magic = 1 - ee * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180.0) / (((a * (1 - ee)) / (magic * sqrtMagic)) * Math.PI);
  dLng = (dLng * 180.0) / ((a / sqrtMagic) * Math.cos(radLat) * Math.PI);
  return [lng + dLng, lat + dLat];
}

function amapNavUrl(coords: LngLat, name: string): string | null {
  if (outOfChina(coords[0], coords[1])) return null;
  const [gLng, gLat] = wgs84ToGcj02(coords[0], coords[1]);
  return `https://uri.amap.com/marker?position=${gLng.toFixed(6)},${gLat.toFixed(6)}&name=${encodeURIComponent(name)}&callnative=1`;
}

function stopCoords(stop: Stop): LngLat {
  if (stop.geometry.type === "Point") return stop.geometry.coordinates as LngLat;
  if (stop.areaRef) return stop.areaRef;
  return (stop.geometry.coordinates[0]?.[0] as LngLat) ?? [0, 0];
}

function fmtWindow(stop: Stop): string {
  if (!stop.window) return "时段未定";
  const a = /T(\d{2}:\d{2})/.exec(stop.window.start)?.[1] ?? stop.window.start;
  const b = /T(\d{2}:\d{2})/.exec(stop.window.end)?.[1] ?? stop.window.end;
  return `${a}–${b}`;
}

export function renderOfflineDecisionCardHtml(input: {
  title: string;
  plan: ExplorePlan;
  weather?: WeatherView | null;
  pitfalls?: PlanPitfall[];
  generatedAt?: Date;
}): string {
  const { plan } = input;
  const now = input.generatedAt ?? new Date();
  const tz = plan.destination?.timezone ?? "Asia/Shanghai";
  const pitfalls = input.pitfalls ?? auditPlanPitfalls({ plan, weather: input.weather ?? null, now, timezone: tz });
  const confirmed = plan.stops
    .filter((s) => s.state === "confirmed")
    .sort((a, b) => (a.window?.start ?? "~").localeCompare(b.window?.start ?? "~"));
  const stops = confirmed.length ? confirmed : plan.stops;

  const pitfallsHtml = pitfalls.length
    ? `<section class="alerts"><h2>隐性坑红灯（${pitfalls.length}）</h2><ul>${pitfalls
        .map(
          (pf) =>
            `<li class="sev-${pf.severity}"><b>${escapeHtml(pf.title)}</b>：${escapeHtml(pf.message)}${
              pf.countdownText ? ` <span class="tag">${escapeHtml(pf.countdownText)}</span>` : ""
            }</li>`,
        )
        .join("")}</ul></section>`
    : "";

  const stopsHtml = stops
    .map((stop, idx) => {
      const cat = stop.category ? CATEGORY_LABEL[stop.category] : "探索点";
      const detox = stop.detail?.detox;
      const logi = stop.detail?.logistics;
      const planB = stop.detail?.planB ?? [];
      const risk = detox?.risk ?? "unknown";
      const nav = amapNavUrl(stopCoords(stop), stop.name);
      const logiChips: string[] = [];
      if (logi?.closedWeekdays?.length) {
        logiChips.push(`${logi.closedWeekdays.map((d) => WEEKDAY_CN[d] ?? `周${d}`).join("/")}闭馆`);
      }
      if (typeof logi?.releaseLeadDays === "number") {
        logiChips.push(`提前${logi.releaseLeadDays}天${logi.releaseTime ? ` ${logi.releaseTime}` : ""}放票`);
      }
      if (logi?.queueMin) logiChips.push(`等位约${logi.queueMin}分`);
      if (logi?.securityMin) logiChips.push(`安检约${logi.securityMin}分`);
      if (logi?.indoor) logiChips.push("室内可避雨");
      if (logi?.openHours) logiChips.push(logi.openHours);

      const complaintsHtml = detox?.complaints?.length
        ? `<ol class="complaints">${detox.complaints
            .slice(0, 3)
            .map((c) => {
              const href = safeHref(c.sourceUrl);
              return `<li>${escapeHtml(c.text)}${c.quote ? ` <q>「${escapeHtml(c.quote)}」</q>` : ""}${
                href
                  ? ` <a href="${escapeHtml(href)}" target="_blank" rel="noreferrer">${escapeHtml(c.sourceName || "原帖")} ↗</a>`
                  : c.sourceName
                    ? ` <em>(${escapeHtml(c.sourceName)})</em>`
                    : ""
              }</li>`;
            })
            .join("")}</ol>`
        : "";

      const planBHtml = planB.length
        ? `<div class="planb"><b>已验毒 Plan B：</b>${planB
            .slice(0, 3)
            .map((pb) => {
              const pbNav = amapNavUrl(pb.coordinates, pb.name);
              const dist =
                typeof pb.distanceM === "number"
                  ? pb.distanceM >= 1000
                    ? `${(pb.distanceM / 1000).toFixed(1)}km`
                    : `${pb.distanceM}m`
                  : "";
              return `<div class="pb-row"><span><em>${pb.indoor ? "室内" : "备选"}</em> <b>${escapeHtml(pb.name)}</b>${dist ? ` · ${dist}` : ""} — ${escapeHtml(pb.verdict)}</span>${
                pbNav ? `<a href="${escapeHtml(pbNav)}" target="_blank" rel="noreferrer">导航 ↗</a>` : ""
              }</div>`;
            })
            .join("")}</div>`
        : "";

      return `<article class="card risk-${risk}">
  <header>
    <span class="num">${String(idx + 1).padStart(2, "0")}</span>
    <div class="meta">
      <h3>${escapeHtml(stop.name)}</h3>
      <small>${escapeHtml(cat)} · ${escapeHtml(stop.day)} · ${escapeHtml(fmtWindow(stop))}</small>
    </div>
    <span class="pill risk-${risk}">${escapeHtml(RISK_LABEL[risk])}</span>
  </header>
  ${detox ? `<p class="verdict">${escapeHtml(detox.verdict)}</p>` : stop.reason ? `<p class="verdict">${escapeHtml(stop.reason)}</p>` : ""}
  ${detox?.trend?.summary ? `<p class="sub"><b>${detox.trend.windowDays ? `近${detox.trend.windowDays}天口碑：` : "近期口碑："}</b>${detox.trend.trigger ? `【${escapeHtml(detox.trend.trigger)}】` : ""}${escapeHtml(detox.trend.summary)}</p>` : ""}
  ${detox?.sarcasmSignals?.length ? `<p class="sub warn"><b>反话/刷评提醒：</b>${escapeHtml(detox.sarcasmSignals.join(" / "))}</p>` : ""}
  ${complaintsHtml}
  ${detox?.avoid || detox?.queueTip ? `<div class="tips">${detox.avoid ? `<div><b>避雷：</b>${escapeHtml(detox.avoid)}</div>` : ""}${detox.queueTip ? `<div><b>省排队：</b>${escapeHtml(detox.queueTip)}</div>` : ""}</div>` : ""}
  ${logiChips.length ? `<div class="chips">${logiChips.map((x) => `<span>${escapeHtml(x)}</span>`).join("")}</div>` : ""}
  ${stop.detail?.rules?.length ? `<p class="sub"><b>规则：</b>${escapeHtml(stop.detail.rules.slice(0, 3).map((r) => r.text).join("；"))}</p>` : ""}
  ${planBHtml}
  <footer>
    <span>${stop.detail?.replacedFrom ? `已从「${escapeHtml(stop.detail.replacedFrom.name)}」切换 Plan B` : "ReinLab EXPL 离线决策卡"}</span>
    ${nav ? `<a class="navbtn" href="${escapeHtml(nav)}" target="_blank" rel="noreferrer">高德一键导航 ↗</a>` : ""}
  </footer>
</article>`;
    })
    .join("\n");

  const stamp = now.toISOString().slice(0, 16).replace("T", " ");
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(input.title)} · 离线决策卡</title>
<style>
  :root{--ink:#141213;--muted:#66625f;--bg:#f6f5f2;--card:#fbfbf9;--orange:#ff7a1a;--green:#1e8449;--red:#c0392b}
  *{box-sizing:border-box}
  body{margin:0;padding:14px;background:var(--bg);color:var(--ink);font:14px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}
  main{max-width:740px;margin:0 auto;display:grid;gap:12px}
  .top{padding:12px 14px;background:var(--card);border:1.5px solid var(--ink);border-top:4px solid var(--orange)}
  .top small{font:700 11px/1.2 ui-monospace,Menlo,monospace;letter-spacing:.08em;color:var(--muted)}
  .top h1{margin:4px 0 4px;font-size:20px;line-height:1.25}
  .top p{margin:0;color:var(--muted);font-size:12.5px}
  .alerts{padding:10px 12px;background:#fff5ed;border:1.5px solid var(--orange)}
  .alerts h2{margin:0 0 6px;font-size:13px;letter-spacing:.04em}
  .alerts ul{margin:0;padding-left:18px;display:grid;gap:4px;font-size:12.5px}
  .alerts .sev-high{color:var(--red)}
  .tag{display:inline-block;padding:1px 6px;background:var(--ink);color:#fff;font:600 11px/1.3 ui-monospace,monospace}
  .card{background:var(--card);border:1px solid #14121330;border-left:4px solid var(--muted);padding:12px;display:grid;gap:7px;page-break-inside:avoid}
  .card.risk-green{border-left-color:var(--green)}
  .card.risk-yellow{border-left-color:var(--orange)}
  .card.risk-red{border-left-color:var(--red)}
  .card header{display:flex;align-items:flex-start;gap:10px}
  .num{flex:none;width:28px;height:28px;display:grid;place-items:center;background:var(--ink);color:#fff;font:700 12px/1 ui-monospace,monospace}
  .meta{flex:1;min-width:0}
  .meta h3{margin:0;font-size:15.5px;line-height:1.3}
  .meta small{color:var(--muted);font-size:12px}
  .pill{flex:none;padding:2px 7px;font:700 11px/1.4 ui-monospace,monospace;background:#e8e6e1}
  .pill.risk-green{background:var(--green);color:#fff}
  .pill.risk-yellow{background:var(--orange);color:var(--ink)}
  .pill.risk-red{background:var(--red);color:#fff}
  .verdict{margin:0;font-weight:600;font-size:13.5px}
  .sub{margin:0;font-size:12.5px;color:#353230}
  .sub.warn{color:#9c3d00}
  .complaints{margin:0;padding-left:18px;display:grid;gap:3px;font-size:12.5px}
  .complaints q{color:var(--muted);font-style:normal}
  .complaints a{color:#b84d00;font-size:12px}
  .tips{display:grid;gap:3px;padding:6px 8px;background:#f0eeea;font-size:12.5px}
  .chips{display:flex;flex-wrap:wrap;gap:5px}
  .chips span{padding:2px 6px;background:#14121312;font:600 11px/1.3 ui-monospace,monospace}
  .planb{padding-top:6px;border-top:1px dashed #14121328;display:grid;gap:4px;font-size:12.5px}
  .pb-row{display:flex;align-items:center;justify-content:space-between;gap:8px}
  .pb-row em{font-style:normal;padding:1px 5px;background:var(--ink);color:#fff;font-size:10.5px}
  .card footer{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:6px;border-top:1px solid #14121316;font-size:11.5px;color:var(--muted)}
  .navbtn{padding:4px 10px;background:var(--ink);color:#fff;text-decoration:none;font:600 12px/1.2 sans-serif}
  @media print{body{background:#fff;padding:0}.navbtn{display:none}.card{border-color:#000}}
</style>
</head>
<body>
<main>
  <header class="top">
    <small>REINLAB EXPL · 离线防踩坑决策卡 · REV ${plan.revision} · ${escapeHtml(stamp)}</small>
    <h1>${escapeHtml(input.title)}</h1>
    <p>${escapeHtml(plan.destination?.name ?? "目的地未定")} · ${escapeHtml(plan.days.join("、") || "日期待定")}（${escapeHtml(tz)}）· 共 ${stops.length} 站</p>
  </header>
  ${pitfallsHtml}
  ${stopsHtml || '<section class="card"><p>当前计划暂无停留点。</p></section>'}
</main>
</body>
</html>`;
}
