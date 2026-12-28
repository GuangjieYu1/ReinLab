/**
 * 探索台计划与画布的纯引擎（design/prd/07-explore-contract.md 第 1、3、4 节）。
 *
 * 这里不碰数据库、不发事件：给定一份计划快照和一批 ops，算出新的计划、
 * 每条生效动作的权威结果（AppliedOp.result）与可撤回的反向操作。
 * 一个批次要么全部生效、要么整个抛错一条都不生效；revision 一批只加一次。
 */
import { randomUUID } from "node:crypto";
import type {
  AppliedOp,
  Source,
  Basemap,
  CanvasObject,
  Conflict,
  ExplorePlan,
  FeelCard,
  GeoJSON,
  Op,
  PlanState,
  ProfileSnapshot,
  RouteLeg,
  LngLat,
  ShootKind,
  Stop,
  StopCategory,
  StopDetox,
  StopLogistics,
  StopPlanB,
  StopReplacedFrom,
  Viewport,
  Frame,
  GuidanceLine,
  Pose,
  ShotSettings,
} from "@reinlab/contracts";
import { ApiFailure } from "../api/errors";

export type PlanDocument = {
  destination: ExplorePlan["destination"];
  days: string[];
  kinds: ShootKind[];
  feel: FeelCard | null;
  people: ProfileSnapshot[];
  gear: ProfileSnapshot[];
  stops: Stop[];
  routes: RouteLeg[];
  conflicts: Conflict[];
  /** 画布对象与计划同源，一起进修订。 */
  canvas: CanvasObject[];
  lastViewport: Viewport | null;
  basemap: Basemap;
};

export type StoredPlan = {
  revision: number;
  state: PlanState;
  document: PlanDocument;
  updatedAt: string;
  /** 下次自动看天气的时刻（存在计划行上，页面据此显示「下次 08:00 自动看天气」）。 */
  nextCheckAt?: string | null;
};

/** 可撤回的画布动作（来自操作记录，按 seq 倒序交给引擎）。 */
export type UndoCandidate = { seq: string; actor: "page" | "agent"; inverse: Op; summary: string };

export type BatchInput = {
  plan: StoredPlan;
  ops: Op[];
  actor: "page" | "agent";
  undoCandidates?: UndoCandidate[];
  /** plan.select 要写的资料快照（由服务层按 id 解析好）。 */
  profileSnapshots?: Map<string, ProfileSnapshot>;
  now?: () => Date;
  newId?: () => string;
};

export type Batch = {
  plan: StoredPlan;
  applied: AppliedOp[];
  /** 这一批里有没有真正改变计划的业务动作（view.save 不算）。 */
  business: boolean;
  /** 被这次撤回覆盖的操作记录 seq。 */
  undone: string[];
  /** 与 applied 一一对应的反向操作；null = 不可撤回。 */
  inverses: (Op | null)[];
};

/** 撤回时按原样放回的对象（保留 id、作者与创建时间）。 */
type CanvasRestore = { op: "canvas.add"; object: CanvasObject };
type CanvasWrite =
  | Extract<Op, { op: "canvas.add" | "canvas.update" | "canvas.remove" }>
  | CanvasRestore;

export function emptyDocument(): PlanDocument {
  return {
    destination: null,
    days: [],
    kinds: [],
    feel: null,
    people: [],
    gear: [],
    stops: [],
    routes: [],
    conflicts: [],
    canvas: [],
    lastViewport: null,
    basemap: "vector",
  };
}

/** 库里读回来的正文：缺字段按空补齐，不因为一处脏数据整份读不出来。 */
export function documentOf(raw: unknown): PlanDocument {
  const base = emptyDocument();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const value = raw as Record<string, unknown>;
  const list = <T>(key: string): T[] => (Array.isArray(value[key]) ? (value[key] as T[]) : []);
  return {
    destination: (value.destination as PlanDocument["destination"]) ?? null,
    days: list<string>("days"),
    kinds: list<ShootKind>("kinds"),
    feel: (value.feel as FeelCard | null) ?? null,
    people: list<ProfileSnapshot>("people"),
    gear: list<ProfileSnapshot>("gear"),
    stops: list<Stop>("stops").map((stop) => ({
      ...stop,
      refs: Array.isArray(stop.refs) ? stop.refs : [],
      // 旧档案可能把朝向写成文字：读的时候忽略，别让它流到页面 / PDF 上。
      ...(typeof stop.facing === "number" && Number.isFinite(stop.facing) ? {} : { facing: undefined }),
    })),
    routes: list<RouteLeg>("routes"),
    conflicts: list<Conflict>("conflicts"),
    canvas: list<CanvasObject>("canvas"),
    lastViewport: (value.lastViewport as Viewport | null) ?? null,
    basemap: value.basemap === "satellite" ? "satellite" : "vector",
  };
}

/** 对外读模型：计划正文 + 修订 + 状态。 */
export function planOf(dossierId: string, plan: StoredPlan): ExplorePlan {
  return {
    dossierId,
    revision: plan.revision,
    state: plan.state,
    destination: plan.document.destination,
    days: plan.document.days,
    kinds: plan.document.kinds,
    feel: plan.document.feel,
    people: plan.document.people,
    gear: plan.document.gear,
    stops: plan.document.stops,
    routes: plan.document.routes,
    conflicts: plan.document.conflicts,
    updatedAt: plan.updatedAt,
  };
}

const STOP_CATEGORIES = new Set<StopCategory>([
  "photo",
  "food",
  "museum",
  "cafe",
  "sight",
  "market",
  "indoor",
]);

export function normalizeStopCategory(value: unknown): StopCategory | undefined {
  return typeof value === "string" && STOP_CATEGORIES.has(value as StopCategory)
    ? (value as StopCategory)
    : undefined;
}

function normalizeDetox(value: unknown): StopDetox | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const o = value as Record<string, unknown>;
  const text = (v: unknown, max = 400): string | undefined =>
    typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined;
  const strArr = (v: unknown, maxItems = 6, maxLen = 240): string[] =>
    Array.isArray(v)
      ? v.map((x) => text(x, maxLen)).filter((x): x is string => Boolean(x)).slice(0, maxItems)
      : [];
  const riskRaw = text(o.risk, 20);
  const risk: StopDetox["risk"] =
    riskRaw === "green" || riskRaw === "yellow" || riskRaw === "red" || riskRaw === "unknown"
      ? riskRaw
      : "unknown";
  const shillRaw = text(o.shillRisk, 20);
  const shillRisk: StopDetox["shillRisk"] =
    shillRaw === "low" || shillRaw === "medium" || shillRaw === "high" || shillRaw === "unknown"
      ? shillRaw
      : "unknown";
  const verdict = text(o.verdict, 400) ?? "";
  const shillSignals = strArr(o.shillSignals, 6, 200);
  const sarcasmSignals = strArr(o.sarcasmSignals, 6, 220);
  const evidenceIds = strArr(o.evidenceIds, 20, 128);
  let trend: StopDetox["trend"];
  if (o.trend && typeof o.trend === "object" && !Array.isArray(o.trend)) {
    const t = o.trend as Record<string, unknown>;
    const stRaw = text(t.status, 30);
    const status =
      stRaw === "stable" ||
      stRaw === "declining" ||
      stRaw === "improving" ||
      stRaw === "closed_or_moved" ||
      stRaw === "unknown"
        ? stRaw
        : "unknown";
    const summary = text(t.summary, 320);
    const trigger = text(t.trigger, 120);
    const winRaw = typeof t.windowDays === "number" ? t.windowDays : null;
    const windowDays = winRaw === 30 || winRaw === 90 ? winRaw : null;
    if (summary || status !== "unknown") {
      trend = {
        status,
        ...(windowDays !== null ? { windowDays } : {}),
        summary: summary ?? "",
        ...(trigger ? { trigger } : {}),
      };
    }
  }
  const complaints = Array.isArray(o.complaints)
    ? o.complaints
        .map((c) => {
          if (!c || typeof c !== "object" || Array.isArray(c)) return null;
          const r = c as Record<string, unknown>;
          const line = text(r.text, 260);
          if (!line) return null;
          const quote = text(r.quote, 260);
          const sourceName = text(r.sourceName, 80);
          const urlRaw = text(r.sourceUrl, 800);
          const sourceUrl = urlRaw && /^https?:\/\//i.test(urlRaw) ? urlRaw : undefined;
          const evidenceId = text(r.evidenceId, 128);
          const itemId = text(r.itemId, 128);
          return {
            text: line,
            ...(quote ? { quote } : {}),
            ...(sourceName ? { sourceName } : {}),
            ...(sourceUrl ? { sourceUrl } : {}),
            ...(evidenceId ? { evidenceId } : {}),
            ...(itemId ? { itemId } : {}),
          };
        })
        .filter((x): x is NonNullable<typeof x> => Boolean(x))
        .slice(0, 3)
    : [];
  const avoid = text(o.avoid, 260);
  const queueTip = text(o.queueTip, 260);
  const auditedAt = text(o.auditedAt, 64);
  if (
    !verdict &&
    !complaints.length &&
    !shillSignals.length &&
    !sarcasmSignals.length &&
    !trend &&
    !avoid &&
    !queueTip
  ) {
    return undefined;
  }
  return {
    risk,
    shillRisk,
    ...(shillSignals.length ? { shillSignals } : {}),
    ...(sarcasmSignals.length ? { sarcasmSignals } : {}),
    ...(trend ? { trend } : {}),
    ...(complaints.length ? { complaints } : {}),
    verdict: verdict || "已做评论区初步验毒，详见槽点与提醒。",
    ...(avoid ? { avoid } : {}),
    ...(queueTip ? { queueTip } : {}),
    ...(auditedAt ? { auditedAt } : {}),
    ...(evidenceIds.length ? { evidenceIds } : {}),
  };
}

function normalizeLogistics(value: unknown): StopLogistics | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const o = value as Record<string, unknown>;
  const out: StopLogistics = {};
  if (Array.isArray(o.closedWeekdays)) {
    const days = [
      ...new Set(
        o.closedWeekdays
          .map((d) => Number(d))
          .filter((d) => Number.isInteger(d) && d >= 1 && d <= 7),
      ),
    ].sort((a, b) => a - b);
    if (days.length) out.closedWeekdays = days;
  }
  if (typeof o.releaseLeadDays === "number" && Number.isInteger(o.releaseLeadDays) && o.releaseLeadDays >= 0 && o.releaseLeadDays <= 180) {
    out.releaseLeadDays = o.releaseLeadDays;
  }
  if (typeof o.releaseTime === "string" && /^([01]\d|2[0-3]):([0-5]\d)$/.test(o.releaseTime.trim())) {
    out.releaseTime = o.releaseTime.trim();
  }
  if (typeof o.queueMin === "number" && Number.isFinite(o.queueMin) && o.queueMin >= 0 && o.queueMin <= 600) {
    out.queueMin = Math.round(o.queueMin);
  }
  if (typeof o.securityMin === "number" && Number.isFinite(o.securityMin) && o.securityMin >= 0 && o.securityMin <= 240) {
    out.securityMin = Math.round(o.securityMin);
  }
  if (typeof o.indoor === "boolean") out.indoor = o.indoor;
  if (typeof o.openHours === "string" && o.openHours.trim()) out.openHours = o.openHours.trim().slice(0, 160);
  if (Array.isArray(o.evidenceIds)) {
    const ev = o.evidenceIds.map((x) => (typeof x === "string" ? x.trim().slice(0, 128) : "")).filter(Boolean).slice(0, 12);
    if (ev.length) out.evidenceIds = ev;
  }
  return Object.keys(out).length ? out : undefined;
}

function normalizePlanB(value: unknown): StopPlanB[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: StopPlanB[] = [];
  for (let i = 0; i < Math.min(value.length, 6); i += 1) {
    const raw = value[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const o = raw as Record<string, unknown>;
    const name = typeof o.name === "string" ? o.name.trim().slice(0, 120) : "";
    if (!name) continue;
    let coords: LngLat | null = null;
    if (Array.isArray(o.coordinates) && o.coordinates.length === 2) {
      const lng = Number(o.coordinates[0]);
      const lat = Number(o.coordinates[1]);
      if (Number.isFinite(lng) && Number.isFinite(lat) && Math.abs(lng) <= 180 && Math.abs(lat) <= 90 && !(lng === 0 && lat === 0)) {
        coords = [lng, lat];
      }
    } else if (typeof o.lng === "number" && typeof o.lat === "number" && Number.isFinite(o.lng) && Number.isFinite(o.lat)) {
      if (Math.abs(o.lng) <= 180 && Math.abs(o.lat) <= 90 && !(o.lng === 0 && o.lat === 0)) {
        coords = [o.lng, o.lat];
      }
    }
    if (!coords) continue;
    const riskRaw = typeof o.risk === "string" ? o.risk.trim() : "";
    const risk: StopPlanB["risk"] =
      riskRaw === "green" || riskRaw === "yellow" || riskRaw === "red" || riskRaw === "unknown"
        ? riskRaw
        : "unknown";
    const id = typeof o.id === "string" && o.id.trim() ? o.id.trim().slice(0, 64) : `planb-${i + 1}`;
    const cat = normalizeStopCategory(o.category);
    const distRaw = typeof o.distanceM === "number" && Number.isFinite(o.distanceM) && o.distanceM >= 0 ? Math.round(o.distanceM) : null;
    const ev = Array.isArray(o.evidenceIds)
      ? o.evidenceIds.map((x) => (typeof x === "string" ? x.trim().slice(0, 128) : "")).filter(Boolean).slice(0, 8)
      : [];
    out.push({
      id,
      name,
      ...(cat ? { category: cat } : {}),
      coordinates: coords,
      indoor: Boolean(o.indoor),
      ...(distRaw !== null ? { distanceM: distRaw } : {}),
      reason: typeof o.reason === "string" && o.reason.trim() ? o.reason.trim().slice(0, 260) : "就近已验毒备选",
      risk,
      verdict: typeof o.verdict === "string" && o.verdict.trim() ? o.verdict.trim().slice(0, 260) : "可替代原站点",
      ...(typeof o.avoid === "string" && o.avoid.trim() ? { avoid: o.avoid.trim().slice(0, 200) } : {}),
      ...(typeof o.queueTip === "string" && o.queueTip.trim() ? { queueTip: o.queueTip.trim().slice(0, 200) } : {}),
      ...(ev.length ? { evidenceIds: ev } : {}),
    });
  }
  return out.length ? out : undefined;
}

function normalizeReplacedFrom(value: unknown): StopReplacedFrom | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const o = value as Record<string, unknown>;
  const name = typeof o.name === "string" ? o.name.trim().slice(0, 120) : "";
  if (!name || !Array.isArray(o.coordinates) || o.coordinates.length !== 2) return undefined;
  const lng = Number(o.coordinates[0]);
  const lat = Number(o.coordinates[1]);
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return undefined;
  const trigRaw = typeof o.trigger === "string" ? o.trigger : "manual";
  const trigger: StopReplacedFrom["trigger"] =
    trigRaw === "closed" || trigRaw === "rain" || trigRaw === "crowd" || trigRaw === "manual"
      ? trigRaw
      : "manual";
  const cat = normalizeStopCategory(o.category);
  return {
    name,
    ...(cat ? { category: cat } : {}),
    coordinates: [lng, lat],
    trigger,
    replacedAt: typeof o.replacedAt === "string" && o.replacedAt.trim() ? o.replacedAt.trim().slice(0, 64) : new Date().toISOString(),
  };
}

/**
 * 停留点 detail 归一化：契约里 rules 是 {text, source?}[]、guidance/palette 是字符串数组，
 * 模型常写成单个字符串或纯字符串数组。这里统一收成契约形状，别让它在排版时才炸。
 */
export function normalizeStopDetail(input: unknown): Stop["detail"] | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const source = input as Record<string, unknown>;
  const text = (value: unknown): string | undefined =>
    typeof value === "string" && value.trim() ? value.trim() : undefined;
  const list = (value: unknown): string[] => {
    if (typeof value === "string") return value.trim() ? [value.trim()] : [];
    if (!Array.isArray(value)) return [];
    return value.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean);
  };
  const rules = (value: unknown): { text: string; source?: Source }[] => {
    const items = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
    return items.flatMap((item) => {
      if (typeof item === "string") return item.trim() ? [{ text: item.trim() }] : [];
      if (item && typeof item === "object") {
        const rule = item as { text?: unknown; source?: unknown };
        const line = text(rule.text);
        if (!line) return [];
        const from = rule.source as Source | undefined;
        return [from && typeof from === "object" && typeof from.name === "string" ? { text: line, source: from } : { text: line }];
      }
      return [];
    });
  };
  const outfitInput = source.outfit && typeof source.outfit === "object" ? (source.outfit as Record<string, unknown>) : null;
  const detail: NonNullable<Stop["detail"]> = {};
  const composition = text(source.composition);
  if (composition) detail.composition = composition;
  const guidance = normalizeGuidance(source.guidance);
  if (guidance?.length) detail.guidance = guidance;
  const settings = normalizeSettings(source.settings);
  if (settings) detail.settings = settings;
  const frame = normalizeFrame(source.frame);
  if (frame) detail.frame = frame;
  if (outfitInput) {
    const palette = list(outfitInput.palette);
    const notes = text(outfitInput.notes);
    if (palette.length || notes) detail.outfit = { ...(palette.length ? { palette } : {}), ...(notes ? { notes } : {}) };
  }
  const normalizedRules = rules(source.rules);
  if (normalizedRules.length) detail.rules = normalizedRules;
  const fallback = text(source.fallback);
  if (fallback) detail.fallback = fallback;
  const detox = normalizeDetox(source.detox);
  if (detox) detail.detox = detox;
  const logistics = normalizeLogistics(source.logistics);
  if (logistics) detail.logistics = logistics;
  const planB = normalizePlanB(source.planB);
  if (planB) detail.planB = planB;
  const replacedFrom = normalizeReplacedFrom(source.replacedFrom);
  if (replacedFrom) detail.replacedFrom = replacedFrom;
  return Object.keys(detail).length ? detail : undefined;
}

/**
 * 引导词：旧档案是字符串数组，第二版每行可以带稳定 id 和姿势。
 * 姿势只认那 10 种；写成别的直接拒绝；不给姿势就是 null（只显示文字）。
 */
export function normalizeGuidance(value: unknown): (string | GuidanceLine)[] | undefined {
  const items = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  const out: (string | GuidanceLine)[] = [];
  for (const item of items) {
    if (typeof item === "string") {
      const line = item.trim();
      if (line) out.push(line.slice(0, 400));
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const text = typeof row.text === "string" ? row.text.trim() : "";
    if (!text) continue;
    const poseRaw = row.pose === undefined || row.pose === null ? null : String(row.pose);
    if (poseRaw !== null && !POSES.has(poseRaw))
      throw invalid(`pose 只能是这十种：${[...POSES].join("、")}；也可以留空表示只有文字。`);
    out.push({
      id: typeof row.id === "string" && row.id.trim() ? row.id.trim().slice(0, 64) : randomUUID(),
      text: text.slice(0, 400),
      pose: poseRaw as Pose | null,
    });
  }
  return out.length ? out.slice(0, 20) : undefined;
}

const numberIn = (value: unknown, min: number, max: number, label: string): number | null => {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) throw invalid(`${label} 要是数字，未知就给 null。`);
  if (value < min || value > max) throw invalid(`${label} 超出合理范围（${min}–${max}）。`);
  return value;
};

/** 参数行：建议起点，未知为 null；引用机身 / 镜头时带一份当时的名称快照。 */
export function normalizeSettings(value: unknown): ShotSettings | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const snapshotRaw = raw.snapshot && typeof raw.snapshot === "object" ? (raw.snapshot as Record<string, unknown>) : null;
  const settings: ShotSettings = {
    ...(typeof raw.bodyId === "string" && raw.bodyId ? { bodyId: raw.bodyId.slice(0, 64) } : {}),
    ...(typeof raw.lensId === "string" && raw.lensId ? { lensId: raw.lensId.slice(0, 64) } : {}),
    ...(snapshotRaw && (typeof snapshotRaw.body === "string" || typeof snapshotRaw.lens === "string")
      ? {
          snapshot: {
            ...(typeof snapshotRaw.body === "string" ? { body: snapshotRaw.body.slice(0, 80) } : {}),
            ...(typeof snapshotRaw.lens === "string" ? { lens: snapshotRaw.lens.slice(0, 80) } : {}),
          },
        }
      : {}),
    focalMm: numberIn(raw.focalMm, 1, 2000, "焦段"),
    aperture: numberIn(raw.aperture, 0.5, 64, "光圈"),
    shutterS: numberIn(raw.shutterS, 1 / 16_000, 3600, "快门"),
    iso: numberIn(raw.iso, 25, 409_600, "ISO"),
  };
  const empty =
    !settings.bodyId &&
    !settings.lensId &&
    settings.focalMm === null &&
    settings.aperture === null &&
    settings.shutterS === null &&
    settings.iso === null;
  return empty ? undefined : settings;
}

/** 构图意图：画幅、主体框、地平线（都按画框 0–1）；它是意图，不改地理站位。 */
export function normalizeFrame(value: unknown): Frame | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const orientation: Frame["orientation"] = raw.orientation === "portrait" ? "portrait" : "landscape";
  const inside = (v: unknown, label: string): number => {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1)
      throw invalid(`构图里的${label}要是 0–1 之间的数。`);
    return v;
  };
  let subject: Frame["subject"] = null;
  if (raw.subject && typeof raw.subject === "object") {
    const box = raw.subject as Record<string, unknown>;
    subject = {
      x: inside(box.x, "主体中心 x"),
      y: inside(box.y, "主体中心 y"),
      w: inside(box.w, "主体宽"),
      h: inside(box.h, "主体高"),
    };
    if (subject.w <= 0 || subject.h <= 0) throw invalid("主体框的宽高要大于 0。");
  }
  const horizon = raw.horizon === null || raw.horizon === undefined ? null : inside(raw.horizon, "地平线高度");
  return { orientation, subject, horizon };
}

/**
 * 参数要对得上所选器材：焦段落在这支镜头的范围里，光圈不能比最大光圈还大。
 * 器材能力不知道（资料里没写）就不做范围判断——不编。
 */
export function assertSettingsAgainstGear(settings: ShotSettings, document: PlanDocument) {
  const gear = document.gear ?? [];
  for (const [id, role] of [
    [settings.bodyId, "机身"],
    [settings.lensId, "镜头"],
  ] as const) {
    if (!id) continue;
    const snapshot = gear.find((row) => row.profileId === id);
    if (!snapshot) throw invalid(`参数里引用的${role}不在这次选中的器材里，先在计划里选上它。`);
    const data = snapshot.data;
    if (data.type !== "gear") continue;
    if (role === "镜头" && settings.focalMm !== null && Array.isArray(data.focal)) {
      const [low, high] = data.focal;
      if (settings.focalMm < low || settings.focalMm > high)
        throw invalid(`这支镜头是 ${low}–${high} mm，焦段要落在这个范围里。`);
    }
    if (role === "镜头" && settings.aperture !== null && typeof data.aperture === "number" && settings.aperture < data.aperture - 1e-9)
      throw invalid(`这支镜头最大光圈是 f/${data.aperture}，不能更大。`);
    if (role === "机身" && data.kind !== "body") throw invalid("参数里引用的机身资料不是机身。");
  }
}

/**
 * 参数里的机身 / 镜头：名字在写入时就存一份快照（之后资料改名或删掉，旧计划仍显示当时的名字）。
 * 页面按 id 取名字；计划书 PDF 不查库，只认这份快照，所以这里必须补上。
 */
export function withGearSnapshotNames(settings: ShotSettings, document: PlanDocument): ShotSettings {
  const nameOf = (id?: string): string | undefined =>
    id ? (document.gear.find((row) => row.profileId === id)?.data as { name?: string } | undefined)?.name : undefined;
  const existing = settings.snapshot ?? {};
  const body = existing.body ?? nameOf(settings.bodyId);
  const lens = existing.lens ?? nameOf(settings.lensId);
  const same =
    (body ?? undefined) === existing.body && (lens ?? undefined) === existing.lens;
  if (same) return settings;
  return {
    ...settings,
    ...(body || lens ? { snapshot: { ...(body ? { body } : {}), ...(lens ? { lens } : {}) } } : {}),
  };
}

/** 服务端维护、不能由 patch 改写的停留点字段。 */
const SERVER_OWNED_STOP_KEYS = new Set(["id", "state", "source", "light", "light2", "revision"]);

/** stop.update 真正允许改的字段（契约 §1 的 Stop）。写别的键会被明确拒掉。 */
const PATCHABLE_STOP_KEYS = new Set([
  "kind",
  "category",
  "name",
  "geometry",
  "entry",
  "exit",
  "day",
  "window",
  "reason",
  "facing",
  "focal",
  "detail",
  "refs",
  "travelMode",
  // 第二版：独立模特站位、相机 / 主体采样高度、街区参考点（light2 由服务端算，不能改）。
  "subjectPoint",
  "cameraHeightM",
  "subjectHeightM",
  "areaRef",
]);

/** 十种姿势（09 §8）。未知的姿势明确拒绝，不猜。 */
export const POSES: ReadonlySet<string> = new Set([
  "walk",
  "look-back",
  "lean",
  "touch",
  "pockets",
  "scarf",
  "step",
  "stand",
  "sit",
  "squat",
]);

/** 改了就要用户同意的停留点字段（名称 / 类型 / 地点 / 日期 / 时段）。 */
export const CONFIRMATION_SENSITIVE_STOP_KEYS = new Set([
  "name",
  "kind",
  "geometry",
  "day",
  "window",
  "entry",
  "exit",
]);

const kindLabel = (kind: Stop["kind"]): string =>
  kind === "area" ? "街区" : kind === "waypoint" ? "顺路点" : "机位";

const dayLike = (value: unknown): value is string =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);

const isoWithOffset = (value: unknown): value is string =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(value);

const invalid = (message: string) => new ApiFailure("INVALID_INPUT", 400, message);

/** 合法动作名：报错时一并给出来，模型不用猜也不用翻源码。 */
export const OP_NAMES = [
  "stop.add",
  "stop.update",
  "stop.remove",
  "stop.confirm",
  "plan.set",
  "plan.confirm",
  "plan.finish",
  "plan.cancel",
  "plan.select",
  "feel.set",
  "canvas.add",
  "canvas.update",
  "canvas.remove",
  "canvas.undo",
  "view.save",
] as const;

/** 结束或取消：只有还在草稿 / 待执行的计划能走这一步。 */
function assertCanEnd(current: PlanState, next: PlanState) {
  if (current === "finished" || current === "cancelled")
    throw new ApiFailure("PLAN_STATE", 409, "计划已经结束，改不回来了。");
  if (current === next) throw new ApiFailure("PLAN_STATE", 409, "计划已经是这个状态了。");
}

function assertGeometry(kind: Stop["kind"], geometry: GeoJSON.Geometry) {
  const wanted = kind === "area" ? "Polygon" : "Point";
  if (geometry?.type !== wanted)
    throw invalid(
      kind === "area" ? "街区要用区域（Polygon）表示。" : "机位和顺路点要用点位（Point）表示。",
    );
  if (wanted === "Point") {
    const coordinates = (geometry as GeoJSON.Point).coordinates ?? [];
    const [lng, lat] = coordinates;
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) throw invalid("坐标不合法。");
  } else {
    const ring = (geometry as GeoJSON.Polygon).coordinates?.[0] ?? [];
    if (ring.length < 4) throw invalid("区域至少要 4 个点（首尾闭合）。");
  }
}

/** 跨午夜是允许的：结束可以落在次日，只要求结束晚于开始。 */
function assertWindow(window: Stop["window"]) {
  if (!window) return;
  if (!isoWithOffset(window.start) || !isoWithOffset(window.end))
    throw invalid("拍摄时段要带时区偏移的完整时间。");
  if (new Date(window.end).getTime() <= new Date(window.start).getTime())
    throw invalid("拍摄时段的结束要晚于开始。");
}

const changedKeys = (patch: object) =>
  Object.keys(patch).filter((key) => (patch as Record<string, unknown>)[key] !== undefined);

/** 反向操作要的旧值：只记 patch 里出现过的键。 */
function previousValues<T extends object>(row: T, patch: Partial<T>): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(patch)) out[key] = (row as Record<string, unknown>)[key];
  return out as Partial<T>;
}

const stopFieldLabel = (key: string): string =>
  ({
    name: "名称",
    kind: "类型",
    category: "业态分类",
    geometry: "位置",
    day: "日期",
    window: "时段",
    entry: "入口",
    exit: "出口",
    reason: "理由",
    facing: "朝向",
    focal: "焦段",
    detail: "细节",
    refs: "参考图",
    subjectPoint: "模特站位",
    cameraHeightM: "相机离地高度",
    subjectHeightM: "模特受光高度",
    areaRef: "片区参考点",
  })[key] ?? key;

const canvasVerb = (kind: CanvasObject["kind"]): string =>
  kind === "area"
    ? "圈出"
    : kind === "marker"
      ? "标记"
      : kind === "note"
        ? "贴笔记"
        : kind === "arrow"
          ? "画箭头"
          : kind === "line"
            ? "画草图线"
            : "画自由线";

function canvasSummary(object: CanvasObject, prefix = ""): string {
  const text =
    object.kind === "note" || object.kind === "marker" ? (object.text ?? "").trim().slice(0, 24) : "";
  return `${prefix}${canvasVerb(object.kind)}${text ? `「${text}」` : ""}`;
}

const pointOrNull = (value: unknown, label: string): LngLat | null => {
  if (value === null || value === undefined) return null;
  if (
    !Array.isArray(value) ||
    value.length !== 2 ||
    !value.every((item) => typeof item === "number" && Number.isFinite(item))
  )
    throw invalid(`${label}要给 [经度, 纬度]，或者 null。`);
  const [lng, lat] = value as [number, number];
  if (Math.abs(lng) > 180 || Math.abs(lat) > 90) throw invalid(`${label}的经纬度超出范围。`);
  return [lng, lat];
};

/** facing：0–360 的度数（真北 0 顺时针）。文字说明请写进 detail.composition。 */
const facingDegrees = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw invalid("facing 要是 0–360 的度数（真北 0° 顺时针）；文字说明请写进 detail.composition。");
  if (value < 0 || value > 360) throw invalid("facing 要在 0–360 之间（真北 0° 顺时针）。");
  return value === 360 ? 0 : Math.round(value * 10) / 10;
};

const heightM = (value: unknown, label: string): number | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0.2 || value > 50)
    throw invalid(`${label}要是 0.2–50 米之间的数。`);
  return value;
};

/** 停留点落库前整理成服务端认可的形状：客户端的 id/state/source/light 一律不认。 */
function normalizeStop(
  draft: Omit<Stop, "id" | "state" | "source"> & { state?: "candidate" | "confirmed" },
  actor: "page" | "agent",
  newId: () => string,
): Stop {
  if (!draft || typeof draft.name !== "string" || !draft.name.trim()) throw invalid("停留点要有名字。");
  const kind: Stop["kind"] = draft.kind === "area" || draft.kind === "waypoint" ? draft.kind : "spot";
  if (!dayLike(draft.day)) throw invalid("停留点要有当地日期（YYYY-MM-DD）。");
  assertGeometry(kind, draft.geometry);
  assertWindow(draft.window ?? null);
  const category = normalizeStopCategory(draft.category);
  return {
    id: newId(),
    kind,
    ...(category ? { category } : {}),
    name: draft.name.trim().slice(0, 120),
    state: draft.state === "confirmed" ? "confirmed" : "candidate",
    geometry: draft.geometry,
    day: draft.day,
    window: draft.window ?? null,
    refs: Array.isArray(draft.refs) ? draft.refs.filter((ref) => typeof ref === "string") : [],
    source: actor === "agent" ? "agent" : "user",
    ...(draft.entry ? { entry: draft.entry } : {}),
    ...(draft.exit ? { exit: draft.exit } : {}),
    ...(typeof draft.reason === "string" ? { reason: draft.reason.slice(0, 600) } : {}),
    ...(draft.facing !== undefined ? { facing: facingDegrees(draft.facing) } : {}),
    ...(Array.isArray(draft.focal) ? { focal: draft.focal.filter((n) => Number.isFinite(n)) } : {}),
    ...(draft.travelMode === "walking" || draft.travelMode === "driving" || draft.travelMode === "transit"
      ? { travelMode: draft.travelMode }
      : {}),
    ...(draft.detail ? { detail: normalizeStopDetail(draft.detail) } : {}),
    // 第二版：独立模特站位、相机 / 主体采样高度、街区参考点。
    ...(draft.subjectPoint !== undefined ? { subjectPoint: pointOrNull(draft.subjectPoint, "模特点") } : {}),
    ...(heightM(draft.cameraHeightM, "相机高度") !== undefined
      ? { cameraHeightM: heightM(draft.cameraHeightM, "相机高度") }
      : {}),
    ...(heightM(draft.subjectHeightM, "主体受光高度") !== undefined
      ? { subjectHeightM: heightM(draft.subjectHeightM, "主体受光高度") }
      : {}),
    ...(draft.areaRef !== undefined && draft.areaRef !== null
      ? { areaRef: pointOrNull(draft.areaRef, "街区参考点") as LngLat }
      : {}),
  };
}

/**
 * 一次批量 ops。
 *
 * 原子性：先在拷贝上逐条算，任何一条不成立就抛错，原计划不动。
 * 修订：batch 内有业务动作时 revision 恰好 +1；只有 view.save 时不变、也不记动作。
 */
export function applyBatch(input: BatchInput): Batch {
  const now = () => input.now?.() ?? new Date();
  const newId = () => input.newId?.() ?? randomUUID();
  const document: PlanDocument = structuredClone(input.plan.document);
  let state: PlanState = input.plan.state;
  const applied: AppliedOp[] = [];
  const inverses: (Op | null)[] = [];
  const undone: string[] = [];
  let business = false;
  const queue = [...(input.undoCandidates ?? [])];
  const actor: AppliedOp["actor"] = input.actor === "agent" ? "agent" : "user";

  const findStop = (id: string): Stop => {
    const found = document.stops.find((stop) => stop.id === id);
    if (!found) throw new ApiFailure("STOP_NOT_FOUND", 404, "计划里没有这个停留点，可能刚被删掉。");
    return found;
  };

  /** 画布动作（含撤回时用的反向动作）走同一段逻辑，返回权威结果与可撤回的反向操作。 */
  const writeCanvas = (op: CanvasWrite): { summary: string; result: AppliedOp["result"]; inverse: Op } => {
    if (op.op === "canvas.add") {
      // 撤回「删除」时把原对象整份放回：保留它原来的 id，后续动作还能对上。
      const draft = op.object as Partial<CanvasObject>;
      const restore = typeof draft.id === "string" && draft.id !== "";
      const object: CanvasObject = {
        id: restore ? String(draft.id) : newId(),
        kind: draft.kind as CanvasObject["kind"],
        geometry: draft.geometry as CanvasObject["geometry"],
        ...(draft.text !== undefined ? { text: draft.text } : {}),
        ...(draft.links ? { links: draft.links } : {}),
        author: restore ? (draft.author ?? actor) : actor,
        createdAt: restore ? (draft.createdAt ?? now().toISOString()) : now().toISOString(),
      };
      document.canvas.push(object);
      return {
        summary: canvasSummary(object, restore ? "放回：" : "添加："),
        result: { object },
        inverse: { op: "canvas.remove", id: object.id },
      };
    }
    if (op.op === "canvas.update") {
      const index = document.canvas.findIndex((object) => object.id === op.id);
      if (index < 0) throw new ApiFailure("CANVAS_NOT_FOUND", 404, "画布上没有这个草图，可能刚被撤掉。");
      const object = document.canvas[index];
      const patch = { ...(op.patch as Record<string, unknown>) };
      delete patch.id;
      delete patch.author;
      delete patch.createdAt;
      const keys = Object.keys(patch);
      if (!keys.length) throw invalid("没有要改的草图内容。");
      // 反向值里缺的键写 null（草图上原本没有这个字段），落 jsonb 时不会被丢掉；
      // 应用时 null 表示清空这个字段，所以「给草图加一句话」也能撤回。
      const before: Record<string, unknown> = {};
      for (const key of keys)
        before[key] = key in (object as Record<string, unknown>) ? (object as any)[key] : null;
      for (const key of keys) {
        if (patch[key] === null) delete (object as Record<string, unknown>)[key];
        else (object as Record<string, unknown>)[key] = patch[key];
      }
      return {
        summary: "修改草图",
        result: { object },
        inverse: { op: "canvas.update", id: object.id, patch: before as Partial<CanvasObject> },
      };
    }
    const index = document.canvas.findIndex((object) => object.id === op.id);
    if (index < 0) throw new ApiFailure("CANVAS_NOT_FOUND", 404, "画布上没有这个草图，可能刚被撤掉。");
    const [removed] = document.canvas.splice(index, 1);
    return {
      summary: canvasSummary(removed, "删除："),
      result: { removedObjectId: removed.id },
      inverse: { op: "canvas.add", object: { ...removed } } as CanvasRestore,
    };
  };

  for (const op of input.ops) {
    if (!op || typeof op !== "object" || typeof (op as { op?: unknown }).op !== "string")
      throw invalid("动作格式不对。");

    switch (op.op) {
      case "stop.add": {
        // 助手新加的点一律先落候选：确认是用户的事，没说就是没说。
        const draft =
          input.actor === "agent" ? { ...op.stop, state: "candidate" as const } : op.stop;
        const stop = normalizeStop(draft, input.actor, newId);
        if (stop.detail?.settings) {
          assertSettingsAgainstGear(stop.detail.settings, document);
          stop.detail.settings = withGearSnapshotNames(stop.detail.settings, document);
        }
        document.stops.push(stop);
        business = true;
        applied.push({
          ...op,
          opId: newId(),
          actor,
          summary: `${stop.state === "confirmed" ? "添加并确认" : "添加候选"}${kindLabel(stop.kind)}「${stop.name}」`,
          result: { stop },
        });
        inverses.push(null);
        break;
      }
      case "stop.update": {
        const stop = findStop(op.id);
        const patch: Partial<Stop> = {};
        const rejected: string[] = [];
        for (const [key, value] of Object.entries(op.patch ?? {})) {
          if (value === undefined) continue;
          if (SERVER_OWNED_STOP_KEYS.has(key)) continue;
          if (!PATCHABLE_STOP_KEYS.has(key)) {
            rejected.push(key);
            continue;
          }
          (patch as Record<string, unknown>)[key] = value;
        }
        if (rejected.length)
          throw invalid(
            `stop.update 改不了这些字段：${rejected.join("、")}。能改的是：${[...PATCHABLE_STOP_KEYS].join("、")}（雨天备选放在 detail.fallback）。`,
          );
        const keys = changedKeys(patch);
        if (!keys.length) throw invalid("没有要改的停留点内容。");
        if (patch.detail !== undefined)
          patch.detail = normalizeStopDetail(patch.detail) ?? undefined;
        if (patch.geometry) assertGeometry(patch.kind ?? stop.kind, patch.geometry);
        if ("window" in patch) assertWindow(patch.window ?? null);
        if (patch.day !== undefined && !dayLike(patch.day)) throw invalid("日期要写成 YYYY-MM-DD。");
        if (patch.name !== undefined && (typeof patch.name !== "string" || !patch.name.trim()))
          throw invalid("名字不能为空。");
        if ("category" in patch) {
          const cat = normalizeStopCategory(patch.category);
          if (!cat) delete patch.category;
          else patch.category = cat;
        }
        if ("subjectPoint" in patch)
          patch.subjectPoint = pointOrNull(patch.subjectPoint, "模特点");
        if ("areaRef" in patch) {
          const point = pointOrNull(patch.areaRef, "街区参考点");
          if (point === null) delete patch.areaRef;
          else patch.areaRef = point;
        }
        if ("cameraHeightM" in patch) {
          const value = heightM(patch.cameraHeightM, "相机高度");
          if (value === undefined) delete patch.cameraHeightM;
          else patch.cameraHeightM = value;
        }
        if ("subjectHeightM" in patch) {
          const value = heightM(patch.subjectHeightM, "主体受光高度");
          if (value === undefined) delete patch.subjectHeightM;
          else patch.subjectHeightM = value;
        }
        if ("facing" in patch) {
          // null = 清掉朝向（不是「未知的 0」，所以直接不写这个字段）
          if (patch.facing === null) delete patch.facing;
          else patch.facing = facingDegrees(patch.facing);
        }
        if (patch.detail?.settings) {
          assertSettingsAgainstGear(patch.detail.settings, document);
          patch.detail.settings = withGearSnapshotNames(patch.detail.settings, document);
        }
        const before = previousValues(stop, patch);
        Object.assign(stop, patch);
        business = true;
        applied.push({
          ...op,
          opId: newId(),
          actor,
          summary: `修改${kindLabel(stop.kind)}「${stop.name}」的${keys.map(stopFieldLabel).join("、")}`,
          result: { stop },
        });
        inverses.push({ op: "stop.update", id: stop.id, patch: before });
        break;
      }
      case "stop.remove": {
        const stop = findStop(op.id);
        const index = document.stops.findIndex((row) => row.id === stop.id);
        document.stops.splice(index, 1);
        document.routes = document.routes.filter((leg) => leg.from !== stop.id && leg.to !== stop.id);
        document.conflicts = document.conflicts.filter((row) => row.stopId !== stop.id);
        business = true;
        applied.push({
          ...op,
          opId: newId(),
          actor,
          summary: `删除${stop.state === "confirmed" ? "" : "候选"}${kindLabel(stop.kind)}「${stop.name}」`,
          result: { removedStopId: stop.id },
        });
        inverses.push(null);
        break;
      }
      case "stop.confirm": {
        const ids = Array.isArray(op.ids) ? op.ids.filter((id) => typeof id === "string") : [];
        if (!ids.length) throw invalid("要确认哪些停留点？");
        const updated = ids.map((id) => {
          const stop = findStop(id);
          stop.state = "confirmed";
          return stop;
        });
        business = true;
        applied.push({
          ...op,
          opId: newId(),
          actor,
          summary:
            updated.length === 1
              ? `确认${kindLabel(updated[0].kind)}「${updated[0].name}」`
              : `确认 ${updated.length} 个停留点`,
          result: { stops: updated },
        });
        inverses.push(null);
        break;
      }
      case "plan.set": {
        const patch = op.patch ?? {};
        const next: Partial<Pick<ExplorePlan, "destination" | "days" | "kinds">> = {};
        if (patch.destination !== undefined) {
          const destination = patch.destination;
          if (destination !== null) {
            if (typeof destination === "string")
              throw invalid(
                "plan.set 的 destination 要写成 {name, center:[经度,纬度], timezone}，不能只给地名。",
              );
            if (!destination?.name?.trim()) throw invalid("地点要有名字。");
            if (!Array.isArray(destination.center) || destination.center.length !== 2)
              throw invalid("地点要有中心坐标。");
            if (typeof destination.timezone !== "string" || !destination.timezone.includes("/"))
              throw invalid("地点要有 IANA 时区。");
          }
          next.destination = destination;
        }
        if (patch.days !== undefined) {
          if (!Array.isArray(patch.days) || patch.days.some((day) => !dayLike(day)))
            throw invalid("行程日期要写成 YYYY-MM-DD。");
          next.days = [...patch.days].sort();
        }
        if (patch.kinds !== undefined) {
          const allowed = new Set(["portrait", "landscape", "travel", "street"]);
          if (!Array.isArray(patch.kinds) || patch.kinds.some((kind) => !allowed.has(kind)))
            throw invalid("拍法只能是 portrait / landscape / travel / street。");
          next.kinds = [...patch.kinds];
        }
        const keys = Object.keys(next);
        if (!keys.length) throw invalid("没有要改的计划内容。");
        const before: Partial<ExplorePlan> = {};
        for (const key of keys)
          (before as Record<string, unknown>)[key] = (document as Record<string, unknown>)[key];
        Object.assign(document, next);
        business = true;
        applied.push({
          ...op,
          opId: newId(),
          actor,
          summary: `更新计划的${keys
            .map((key) => ({ destination: "地点", days: "日期", kinds: "拍法" })[key] ?? key)
            .join("、")}`,
          result: { plan: next },
        });
        inverses.push({ op: "plan.set", patch: before } as Op);
        break;
      }
      case "plan.confirm": {
        if (state !== "draft")
          throw new ApiFailure("PLAN_STATE", 409, "这份计划已经确认过，改完内容仍然在待执行。");
        if (!document.stops.length)
          throw new ApiFailure("PLAN_EMPTY", 409, "计划里还没有停留点，先把要去的点放上去。");
        // 先数候选（下一行就全转正了，晚数永远是 0）。
        const candidatesBefore = document.stops.filter((stop) => stop.state === "candidate").length;
        for (const stop of document.stops) stop.state = "confirmed";
        state = "ready";
        business = true;
        applied.push({
          ...op,
          opId: newId(),
          actor,
          summary: (() => {
            const candidates = candidatesBefore;
            return `确认整份计划，进入待执行（共 ${document.stops.length} 个停留点${
              candidates ? `，其中 ${candidates} 个候选一并转正` : ""
            }）`;
          })(),
          result: { plan: { state: "ready" }, stops: document.stops },
        });
        inverses.push(null);
        break;
      }
      case "plan.finish":
      case "plan.cancel": {
        const next: PlanState = op.op === "plan.finish" ? "finished" : "cancelled";
        assertCanEnd(state, next);
        state = next;
        business = true;
        applied.push({
          ...op,
          opId: newId(),
          actor,
          summary: next === "finished" ? "结束计划" : "取消计划",
          result: { plan: { state: next } },
        });
        inverses.push(null);
        break;
      }
      case "plan.select": {
        const resolve = (ids: string[]): ProfileSnapshot[] =>
          ids.map((id) => {
            const snapshot = input.profileSnapshots?.get(id);
            if (!snapshot)
              throw new ApiFailure("PROFILE_NOT_FOUND", 404, "计划里有资料选不上，先确认这条资料还在。");
            return snapshot;
          });
        const next: Partial<Pick<ExplorePlan, "people" | "gear">> = {};
        if (Array.isArray(op.people)) next.people = resolve(op.people);
        if (Array.isArray(op.gear)) next.gear = resolve(op.gear);
        if (!Object.keys(next).length) throw invalid("没有要选的资料。");
        Object.assign(document, next);
        business = true;
        const names = [...(next.people ?? []), ...(next.gear ?? [])].map(
          (snapshot) => (snapshot.data as { name?: string }).name ?? "资料",
        );
        applied.push({
          ...op,
          opId: newId(),
          actor,
          summary:
            names.length === 1 ? `选择「${names[0]}」` : `选择 ${names.length} 项资料`,
          result: { plan: next },
        });
        inverses.push(null);
        break;
      }
      case "feel.set": {
        const feel = op.feel;
        if (typeof feel === "string")
          throw invalid(
            "feel.set 的 feel 要写成 {refIds:[], observations:[{aspect, text}], guesses:[{aspect, text}]}，不能只给一句话。",
          );
        if (!feel || !Array.isArray(feel.observations)) throw invalid("想要的感觉要有观察内容。");
        document.feel = feel;
        business = true;
        applied.push({
          ...op,
          opId: newId(),
          actor,
          summary: "记录想要的感觉",
          result: { plan: { feel } },
        });
        inverses.push(null);
        break;
      }
      case "canvas.add":
      case "canvas.update":
      case "canvas.remove": {
        const written = writeCanvas(op);
        business = true;
        applied.push({ ...op, opId: newId(), actor, summary: written.summary, result: written.result });
        inverses.push(written.inverse);
        break;
      }
      case "canvas.undo": {
        // 用户能撤回最近的画布改动（含助手的）；助手只能撤回自己的。
        const index = queue.findIndex((candidate) => input.actor !== "agent" || candidate.actor === "agent");
        if (index < 0)
          throw new ApiFailure(
            "NOTHING_TO_UNDO",
            409,
            input.actor === "agent" ? "助手没有可撤回的画布改动。" : "没有可撤回的画布改动。",
          );
        const [candidate] = queue.splice(index, 1);
        const written = writeCanvas(candidate.inverse as CanvasWrite);
        business = true;
        undone.push(candidate.seq);
        applied.push({
          ...op,
          opId: newId(),
          actor,
          summary: `撤回：${candidate.summary}`,
          result: written.result,
        });
        // 撤回本身不再可撤回，免得来回翻。
        inverses.push(null);
        break;
      }
      case "view.save": {
        if (!op.viewport || !Array.isArray(op.viewport.center))
          throw invalid("视野要有中心坐标。");
        document.lastViewport = op.viewport;
        document.basemap = op.basemap === "satellite" ? "satellite" : "vector";
        // 只记最后视野：不进 revision、不记动作、不推事件。
        break;
      }
      default:
        throw invalid(
          `没有这个动作（${String((op as { op?: unknown }).op ?? "")}）。可用动作：${OP_NAMES.join("、")}。`,
        );
    }
  }

  return {
    plan: {
      revision: business ? input.plan.revision + 1 : input.plan.revision,
      state,
      document,
      updatedAt: business ? now().toISOString() : input.plan.updatedAt,
    },
    applied,
    business,
    undone,
    inverses,
  };
}

/**
 * Agent 主动做这些动作要先得到用户同意（PRD 7、契约第 3 节）：
 * 候选转正式、改已确认停留点的名称/地点/日期/时段、删已确认停留点、改计划状态。
 * 页面点击本身就是授权，不走这里。
 */
export function needsAcceptance(plan: StoredPlan, op: Op): boolean {
  const byId = (id: string) => plan.document.stops.find((stop) => stop.id === id);
  switch (op.op) {
    case "stop.confirm":
      return op.ids.some((id) => byId(id)?.state === "candidate");
    case "stop.add":
      return op.stop?.state === "confirmed";
    case "stop.update": {
      const stop = byId(op.id);
      if (!stop || stop.state !== "confirmed") return false;
      return Object.keys(op.patch ?? {}).some(
        (key) => CONFIRMATION_SENSITIVE_STOP_KEYS.has(key) && (op.patch as Record<string, unknown>)[key] !== undefined,
      );
    }
    case "stop.remove":
      return byId(op.id)?.state === "confirmed";
    case "plan.set":
      // 已经在待执行的计划，换地点或改日期要用户点头。
      return plan.state === "ready" && (op.patch?.destination !== undefined || op.patch?.days !== undefined);
    case "plan.confirm":
    case "plan.finish":
    case "plan.cancel":
      return true;
    default:
      return false;
  }
}

/** 计划修改卡上给人看的前后对照。 */
export function describeChanges(
  plan: StoredPlan,
  ops: Op[],
): { stopId: string; before: Partial<Stop> | null; after: Partial<Stop> | null }[] {
  const changes: { stopId: string; before: Partial<Stop> | null; after: Partial<Stop> | null }[] = [];
  for (const op of ops) {
    if (op.op === "stop.confirm") {
      for (const id of op.ids) {
        const stop = plan.document.stops.find((row) => row.id === id);
        if (stop && stop.state === "candidate")
          changes.push({
            stopId: id,
            before: { state: "candidate", name: stop.name, kind: stop.kind },
            after: { state: "confirmed", name: stop.name, kind: stop.kind },
          });
      }
    } else if (op.op === "stop.add" && op.stop?.state === "confirmed") {
      changes.push({
        stopId: "",
        before: null,
        after: { state: "confirmed", name: op.stop.name, kind: op.stop.kind },
      });
    } else if (op.op === "stop.update") {
      const stop = plan.document.stops.find((row) => row.id === op.id);
      const patch: Partial<Stop> = {};
      for (const [key, value] of Object.entries(op.patch ?? {}))
        if (!SERVER_OWNED_STOP_KEYS.has(key) && value !== undefined)
          (patch as Record<string, unknown>)[key] = value;
      changes.push({ stopId: op.id, before: stop ? previousValues(stop, patch) : null, after: patch });
    } else if (op.op === "stop.remove") {
      const stop = plan.document.stops.find((row) => row.id === op.id);
      changes.push({
        stopId: op.id,
        before: stop ? { name: stop.name, kind: stop.kind, state: stop.state, day: stop.day, window: stop.window } : null,
        after: null,
      });
    }
  }
  return changes;
}

/** 计划修改卡的一句话标题。 */
export function describeBatch(plan: StoredPlan, ops: Op[]): string {
  const parts: string[] = [];
  const byId = (id: string) => plan.document.stops.find((stop) => stop.id === id);
  // 整份确认会把所有候选一起转正：卡上要照实写，别只说「确认 N 个停留点」。
  const wholePlan = ops.some((op) => op.op === "plan.confirm");
  const candidates = plan.document.stops.filter((stop) => stop.state === "candidate").length;
  for (const op of ops) {
    if (op.op === "plan.confirm")
      parts.push(
        candidates
          ? `确认整份计划，进入待执行（${candidates} 个候选一并转为已确认）`
          : "确认整份计划，进入待执行",
      );
    else if (op.op === "plan.finish") parts.push("结束这份计划");
    else if (op.op === "plan.cancel") parts.push("取消这份计划");
    else if (op.op === "plan.set") parts.push("改计划的" + (op.patch?.days ? "日期" : op.patch?.destination ? "地点" : "内容"));
    else if (op.op === "stop.confirm")
      // 已经写了「整份确认会把候选一起转正」，这套逐点确认就不再重复念一遍。
      parts.push(
        wholePlan
          ? ""
          : op.ids.length === 1 && byId(op.ids[0])
            ? `把「${byId(op.ids[0])!.name}」定下来`
            : `确认 ${op.ids.length} 个停留点`,
      );
    else if (op.op === "stop.add" && op.stop?.state === "confirmed") parts.push(`加上并确认「${op.stop.name}」`);
    else if (op.op === "stop.update" && byId(op.id)) parts.push(`改「${byId(op.id)!.name}」`);
    else if (op.op === "stop.remove" && byId(op.id)) parts.push(`删掉「${byId(op.id)!.name}」`);
  }
  return parts.filter(Boolean).join("；").slice(0, 300) || "按刚才说的改一下计划";
}
