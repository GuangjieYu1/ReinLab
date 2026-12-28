/**
 * 探索台 v1.1「替你想全」隐性坑自动审计引擎 + 现场一键 Plan B 替换纯逻辑。
 *
 * 零 LLM 实时计算，确定性扫描 4 类用户常漏掉的现实世界风险：
 * 1) closed_day：游览日星期几命中闭馆/休息日（如故宫/博物馆周一闭馆）；
 * 2) ticket_release：提前 N 天放票/预约倒计时闹钟；
 * 3) queue_overrun：真实路程 + 等位排队 + 安检缓冲耗散导致的赶不上；
 * 4) weather_plan_b：大风/雨雪预报下，为室外站点自动匹配就近已验毒室内 Plan B。
 */
import type {
  ExplorePlan,
  LngLat,
  Op,
  PlanPitfall,
  Stop,
  StopPlanB,
  WeatherView,
} from "@reinlab/contracts";
import { ApiFailure } from "../api/errors";

export type PlanBTrigger = "closed" | "rain" | "crowd" | "manual";

const WEEKDAY_CN = ["", "周一", "周二", "周三", "周四", "周五", "周六", "周日"];

/** YYYY-MM-DD → ISO 星期几（1=周一 … 7=周日）。 */
export function isoWeekdayOf(day: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day.trim());
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (Number.isNaN(d.getTime())) return null;
  const jsDay = d.getUTCDay(); // 0=Sun..6=Sat
  return jsDay === 0 ? 7 : jsDay;
}

/** YYYY-MM-DD 往前推 N 天 → YYYY-MM-DD。 */
export function subtractDays(day: string, leadDays: number): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day.trim());
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) - leadDays));
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

function tzOffsetFor(timezone: string): string {
  if (timezone === "Asia/Shanghai" || timezone === "Asia/Chongqing" || timezone === "Asia/Hong_Kong") {
    return "+08:00";
  }
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      timeZoneName: "shortOffset",
    }).formatToParts(new Date());
    const raw = parts.find((p) => p.type === "timeZoneName")?.value ?? "GMT+08:00";
    const m = /^GMT([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(raw);
    if (m) return `${m[1]}${m[2].padStart(2, "0")}:${(m[3] ?? "00").padStart(2, "0")}`;
  } catch {
    // fallback
  }
  return "+08:00";
}

function stopCenter(stop: Stop): LngLat {
  if (stop.geometry.type === "Point") return stop.geometry.coordinates as LngLat;
  if (stop.areaRef) return stop.areaRef;
  const ring = stop.geometry.coordinates[0] ?? [[0, 0]];
  let lng = 0;
  let lat = 0;
  const n = Math.max(1, ring.length - 1);
  for (let i = 0; i < n; i += 1) {
    lng += ring[i][0];
    lat += ring[i][1];
  }
  return [lng / n, lat / n];
}

export function haversineM(a: LngLat, b: LngLat): number {
  const R = 6_371_008.8;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b[1] - a[1]);
  const dLng = toRad(b[0] - a[0]);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.min(1, Math.sqrt(s))));
}

function fmtHHMM(ms: number, timezone: string): string {
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      timeZone: timezone,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(11, 16);
  }
}

function fmtCountdown(diffMs: number): string {
  if (diffMs <= 0) {
    const agoH = Math.floor(-diffMs / 3_600_000);
    if (agoH < 24) return `已开抢 ${Math.max(1, agoH)} 小时`;
    return `已过放票日 ${Math.floor(agoH / 24)} 天`;
  }
  const totalMin = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days >= 1) return `距开抢 ${days} 天 ${hours} 小时`;
  if (hours >= 1) return `距开抢 ${hours} 小时 ${mins} 分`;
  return `距开抢 ${Math.max(1, mins)} 分钟`;
}

/** 收集某站可用的 Plan B 候选（优先 stop.detail.planB，其次计划内同日/同城已验毒候选点）。 */
export function collectPlanBCandidates(
  plan: ExplorePlan,
  stop: Stop,
  options?: { indoorOnly?: boolean },
): StopPlanB[] {
  const anchor = stopCenter(stop);
  const out: StopPlanB[] = [];
  const seen = new Set<string>();

  for (const pb of stop.detail?.planB ?? []) {
    if (pb.risk === "red") continue;
    if (options?.indoorOnly && !pb.indoor) continue;
    if (seen.has(pb.id)) continue;
    seen.add(pb.id);
    out.push({
      ...pb,
      distanceM: typeof pb.distanceM === "number" ? pb.distanceM : haversineM(anchor, pb.coordinates),
    });
  }

  for (const cand of plan.stops) {
    if (cand.id === stop.id || cand.state !== "candidate") continue;
    const risk = cand.detail?.detox?.risk ?? "unknown";
    if (risk === "red") continue;
    const isIndoor =
      Boolean(cand.detail?.logistics?.indoor) ||
      cand.category === "indoor" ||
      cand.category === "museum" ||
      cand.category === "cafe";
    if (options?.indoorOnly && !isIndoor) continue;
    const coords = stopCenter(cand);
    const dist = haversineM(anchor, coords);
    if (dist > 15_000) continue;
    const id = `cand:${cand.id}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: cand.name,
      category: cand.category,
      coordinates: coords,
      indoor: isIndoor,
      distanceM: dist,
      reason: cand.reason || "同城候选备选点",
      risk,
      verdict: cand.detail?.detox?.verdict || "候选备选点",
      ...(cand.detail?.detox?.avoid ? { avoid: cand.detail.detox.avoid } : {}),
      ...(cand.detail?.detox?.queueTip ? { queueTip: cand.detail.detox.queueTip } : {}),
      ...(cand.detail?.detox?.evidenceIds ? { evidenceIds: cand.detail.detox.evidenceIds } : {}),
    });
  }

  const rank = (r: StopPlanB["risk"]) => (r === "green" ? 0 : r === "yellow" ? 1 : 2);
  return out.sort((a, b) => {
    const rd = rank(a.risk) - rank(b.risk);
    if (rd !== 0) return rd;
    return (a.distanceM ?? 99_999) - (b.distanceM ?? 99_999);
  });
}

function inferredClosedWeekdays(stop: Stop): number[] {
  if (stop.detail?.logistics?.closedWeekdays?.length) {
    return stop.detail.logistics.closedWeekdays;
  }
  const text = [
    ...(stop.detail?.rules ?? []).map((r) => r.text),
    stop.detail?.detox?.verdict ?? "",
    stop.detail?.detox?.avoid ?? "",
  ].join(" ");
  const days: number[] = [];
  if (/周一[^\n。；]{0,6}(?:闭馆|闭园|休息|不开放|店休)/.test(text)) days.push(1);
  if (/周二[^\n。；]{0,6}(?:闭馆|闭园|休息|不开放|店休)/.test(text)) days.push(2);
  if (/周三[^\n。；]{0,6}(?:闭馆|闭园|休息|不开放|店休)/.test(text)) days.push(3);
  if (/周四[^\n。；]{0,6}(?:闭馆|闭园|休息|不开放|店休)/.test(text)) days.push(4);
  if (/周五[^\n。；]{0,6}(?:闭馆|闭园|休息|不开放|店休)/.test(text)) days.push(5);
  return days;
}

/** 纯函数：对整份计划执行「替你想全」隐性坑自动审计。 */
export function auditPlanPitfalls(input: {
  plan: ExplorePlan;
  weather?: WeatherView | null;
  now?: Date;
  timezone?: string;
}): PlanPitfall[] {
  const { plan } = input;
  const now = input.now ?? new Date();
  const tz = input.timezone || plan.destination?.timezone || "Asia/Shanghai";
  const offset = tzOffsetFor(tz);
  const out: PlanPitfall[] = [];

  const activeStops = plan.stops.filter((s) => s.state === "confirmed");
  const auditTargets = activeStops.length ? activeStops : plan.stops;

  for (const stop of auditTargets) {
    const weekday = isoWeekdayOf(stop.day);
    const closedDays = inferredClosedWeekdays(stop);
    const allPlanB = collectPlanBCandidates(plan, stop);
    const indoorPlanB = collectPlanBCandidates(plan, stop, { indoorOnly: true });
    const bestAny = allPlanB[0];
    const bestIndoor = indoorPlanB[0] ?? bestAny;

    // 1) 周几闭馆/店休碰撞
    if (weekday && closedDays.includes(weekday)) {
      out.push({
        id: `closed:${stop.id}:${stop.day}`,
        stopId: stop.id,
        stopName: stop.name,
        kind: "closed_day",
        severity: "high",
        title: `${WEEKDAY_CN[weekday]}闭馆/店休碰撞`,
        message: `「${stop.name}」排在 ${stop.day}（${WEEKDAY_CN[weekday]}），命中常规闭馆/休息日，请改期或一键换备选。`,
        ...(bestAny
          ? { recommendedPlanBId: bestAny.id, recommendedPlanBName: bestAny.name }
          : {}),
      });
    }

    // 2) 提前 N 天放票/预约闹钟
    const lead = stop.detail?.logistics?.releaseLeadDays;
    if (typeof lead === "number" && lead >= 1) {
      const releaseDay = subtractDays(stop.day, lead);
      const releaseTime = stop.detail?.logistics?.releaseTime || "08:00";
      if (releaseDay) {
        const dueIso = `${releaseDay}T${releaseTime}:00${offset}`;
        const dueMs = Date.parse(dueIso);
        if (Number.isFinite(dueMs)) {
          const diffMs = dueMs - now.getTime();
          const tripMs = Date.parse(`${stop.day}T23:59:00${offset}`);
          if (!Number.isFinite(tripMs) || tripMs > now.getTime()) {
            const severity: PlanPitfall["severity"] =
              diffMs <= 72 * 3_600_000 ? "high" : diffMs <= 10 * 86_400_000 ? "medium" : "info";
            const dayShort = releaseDay.slice(5).replace("-", "月") + "日";
            out.push({
              id: `ticket:${stop.id}:${releaseDay}`,
              stopId: stop.id,
              stopName: stop.name,
              kind: "ticket_release",
              severity,
              title: "放票预约闹钟",
              message:
                diffMs <= 0
                  ? `「${stop.name}」需提前 ${lead} 天（${dayShort} ${releaseTime}）抢票，已过开抢时间，请立即核查余票或候补。`
                  : `「${stop.name}」需提前 ${lead} 天预约：${dayShort} ${releaseTime} 开抢。`,
              dueAt: dueIso,
              countdownText: fmtCountdown(diffMs),
            });
          }
        }
      }
    }

    // 3) 大风 / 雨雪自动匹配就近室内已验毒备选（显式 logistics.indoor 优先，避免故宫等大型露天展馆误判为全室内）
    const isIndoor =
      typeof stop.detail?.logistics?.indoor === "boolean"
        ? stop.detail.logistics.indoor
        : stop.category === "indoor" || stop.category === "cafe";
    const stopWx = input.weather?.byStop.find((g) => g.stopId === stop.id);
    if (!isIndoor && stopWx?.hours.length) {
      const hrs = stop.window
        ? stopWx.hours.filter((h) => h.at >= stop.window!.start && h.at <= stop.window!.end)
        : stopWx.hours;
      const sample = hrs.length ? hrs : stopWx.hours;
      const maxPrecip = Math.max(0, ...sample.map((h) => h.precipProb ?? 0));
      const maxWind = Math.max(0, ...sample.map((h) => h.wind ?? 0));
      if (maxPrecip >= 45 || maxWind >= 10) {
        const reasonBits = [
          maxPrecip >= 45 ? `降水概率 ${Math.round(maxPrecip)}%` : "",
          maxWind >= 10 ? `风速 ${maxWind.toFixed(1)} m/s` : "",
        ].filter(Boolean);
        out.push({
          id: `wx:${stop.id}`,
          stopId: stop.id,
          stopName: stop.name,
          kind: "weather_plan_b",
          severity: maxPrecip >= 60 || maxWind >= 12 ? "high" : "medium",
          title: "室外天气风险",
          message: `「${stop.name}」预报${reasonBits.join("、")}${bestIndoor ? `，建议雨风大时一键切换室内备选「${bestIndoor.name}」` : "，建议提前准备室内备选"}。`,
          ...(bestIndoor
            ? { recommendedPlanBId: bestIndoor.id, recommendedPlanBName: bestIndoor.name }
            : {}),
        });
      }
    }
  }

  // 4) 真实通勤 + 等位排队 + 安检耗散逐站重算
  const byDay = new Map<string, Stop[]>();
  for (const s of auditTargets) {
    if (!s.window) continue;
    const list = byDay.get(s.day) ?? [];
    list.push(s);
    byDay.set(s.day, list);
  }
  const routeByPair = new Map(plan.routes.map((r) => [`${r.from}->${r.to}`, r]));
  for (const [, list] of byDay) {
    list.sort((a, b) => Date.parse(a.window!.start) - Date.parse(b.window!.start));
    let carryDelayMin = 0;
    for (let i = 0; i < list.length; i += 1) {
      const cur = list[i];
      const qMin = cur.detail?.logistics?.queueMin ?? 0;
      const secMin = cur.detail?.logistics?.securityMin ?? 0;
      const curStart = Date.parse(cur.window!.start);
      const curEnd = Date.parse(cur.window!.end);
      const plannedMin = Math.max(15, Math.round((curEnd - curStart) / 60_000));

      // 单站自身排队+安检超过总窗口 70% 或 > 60 分钟时直接预警
      if (qMin + secMin > 0 && qMin + secMin >= Math.min(plannedMin * 0.7, 90)) {
        const bestAlt = collectPlanBCandidates(plan, cur)[0];
        out.push({
          id: `queue-self:${cur.id}`,
          stopId: cur.id,
          stopName: cur.name,
          kind: "queue_overrun",
          severity: qMin + secMin >= plannedMin ? "high" : "medium",
          title: "排队/安检耗散过高",
          message: `「${cur.name}」仅留了 ${plannedMin} 分钟，但实测排队 ${qMin} 分 + 安检 ${secMin} 分，建议拉长时段、错峰或换备选。`,
          ...(bestAlt
            ? { recommendedPlanBId: bestAlt.id, recommendedPlanBName: bestAlt.name }
            : {}),
        });
      }

      if (i + 1 >= list.length) continue;
      const next = list[i + 1];
      const leg = routeByPair.get(`${cur.id}->${next.id}`);
      const travelMin = leg?.durationS != null ? Math.ceil(leg.durationS / 60) : 0;
      const nextQueue = next.detail?.logistics?.queueMin ?? 0;
      const nextSec = next.detail?.logistics?.securityMin ?? 0;
      const nextStart = Date.parse(next.window!.start);
      const effectiveCurEnd = curEnd + carryDelayMin * 60_000;
      const effectiveNextReady = effectiveCurEnd + (travelMin + nextQueue + nextSec) * 60_000;
      const overrunMin = Math.round((effectiveNextReady - nextStart) / 60_000);
      if (overrunMin >= 15 && (nextQueue + nextSec > 0 || carryDelayMin > 0)) {
        carryDelayMin = Math.min(180, overrunMin);
        const bestAlt = collectPlanBCandidates(plan, next)[0];
        out.push({
          id: `queue-leg:${cur.id}:${next.id}`,
          stopId: next.id,
          stopName: next.name,
          kind: "queue_overrun",
          severity: overrunMin >= 30 ? "high" : "medium",
          title: "算上排队/安检赶不上",
          message: `从「${cur.name}」出发（路程 ${travelMin} 分${nextQueue ? ` + 等位 ${nextQueue} 分` : ""}${nextSec ? ` + 安检 ${nextSec} 分` : ""}），预计 ${fmtHHMM(effectiveNextReady, tz)} 才进场，比计划晚 ${overrunMin} 分钟。`,
          ...(bestAlt
            ? { recommendedPlanBId: bestAlt.id, recommendedPlanBName: bestAlt.name }
            : {}),
        });
      } else {
        carryDelayMin = 0;
      }
    }
  }

  const sevRank = (s: PlanPitfall["severity"]) => (s === "high" ? 0 : s === "medium" ? 1 : 2);
  return out.sort((a, b) => sevRank(a.severity) - sevRank(b.severity));
}

/** 现场/计划面一键 Plan B：挑选合格的已验毒备选，并生成原子 stop.update（保留 id 与 window，触发路线重算）。 */
export function resolvePlanBSwap(input: {
  plan: ExplorePlan;
  stopId: string;
  trigger: PlanBTrigger;
  candidateId?: string;
  now?: Date;
}): {
  selected: StopPlanB;
  ops: Op[];
} {
  const stop = input.plan.stops.find((s) => s.id === input.stopId);
  if (!stop) throw new ApiFailure("STOP_NOT_FOUND", 404, "计划里找不到要替换的停留点。");

  const indoorOnly = input.trigger === "rain";
  const pool = collectPlanBCandidates(input.plan, stop, { indoorOnly });
  let selected: StopPlanB | undefined;

  if (input.candidateId) {
    selected = pool.find((c) => c.id === input.candidateId);
    if (!selected && indoorOnly) {
      // 用户显式点选某候选但触发源为雨天：检查是否非室内
      const all = collectPlanBCandidates(input.plan, stop, { indoorOnly: false });
      const raw = all.find((c) => c.id === input.candidateId);
      if (raw && !raw.indoor) {
        throw new ApiFailure("PLAN_B_NOT_INDOOR", 409, `「${raw.name}」不是室内备选，雨雪场景请选室内 Plan B。`);
      }
    }
    if (!selected) {
      throw new ApiFailure("PLAN_B_NOT_FOUND", 404, "找不到指定的已验毒 Plan B 备选。");
    }
  } else {
    selected = pool[0];
  }

  if (!selected) {
    throw new ApiFailure(
      "PLAN_B_UNAVAILABLE",
      409,
      indoorOnly
        ? `「${stop.name}」目前没有就近已验毒室内 Plan B，请先运行一次「评论区验毒体检」或手动添加室内候选点。`
        : `「${stop.name}」目前没有可用的已验毒 Plan B，请先运行一次「评论区验毒体检」。`,
    );
  }

  const remainingPlanB = (stop.detail?.planB ?? []).filter((p) => p.id !== selected!.id);
  const ops: Op[] = [
    {
      op: "stop.update",
      id: stop.id,
      patch: {
        name: selected.name,
        ...(selected.category ? { category: selected.category } : selected.indoor ? { category: "indoor" } : {}),
        geometry: { type: "Point", coordinates: selected.coordinates },
        reason: `${selected.reason}（由「${stop.name}」一键切换 Plan B）`,
        refs: [],
        detail: {
          fallback: `原计划点：${stop.name}`,
          detox: {
            risk: selected.risk,
            shillRisk: "unknown",
            verdict: selected.verdict,
            ...(selected.avoid ? { avoid: selected.avoid } : {}),
            ...(selected.queueTip ? { queueTip: selected.queueTip } : {}),
            ...(selected.evidenceIds ? { evidenceIds: selected.evidenceIds } : {}),
            auditedAt: (input.now ?? new Date()).toISOString(),
          },
          logistics: {
            indoor: selected.indoor,
          },
          ...(remainingPlanB.length ? { planB: remainingPlanB } : {}),
          replacedFrom: {
            name: stop.name,
            ...(stop.category ? { category: stop.category } : {}),
            coordinates: stopCenter(stop),
            trigger: input.trigger,
            replacedAt: (input.now ?? new Date()).toISOString(),
          },
        },
      },
    },
  ];

  // 如果选中的是计划里现有的 candidate 停留点，移除旧候选避免地图上重复出现两个同名点。
  if (selected.id.startsWith("cand:")) {
    const candStopId = selected.id.slice("cand:".length);
    if (input.plan.stops.some((s) => s.id === candStopId && s.state === "candidate")) {
      ops.push({ op: "stop.remove", id: candStopId });
    }
  }

  return { selected, ops };
}
