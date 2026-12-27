/**
 * 探索台 Swarm v2 声明式契约构造与交付消费（54a §2）。
 *
 * 职责边界：
 * - 只位于 explore/ 侧，不触碰 services/control/src/swarm/ 底座；
 * - 构造 3 种合法的 SwarmContract（version: 2, interactionPolicy: "autonomous"）：
 *   1) explore.spot_discovery（mode: "discovery"，含 weather_fallback 变体）
 *   2) explore.plan_audit（mode: "audit"，按 targetId = stop.id 逐点体检）
 *   3) explore.spot_supplement（mode: "supplement"，按缺项 stopId 补图/纠偏/备选）
 * - 直接把 ContractResult.data 投影为 ExploreSwarmBrief（零二次 LLM 综合）；
 * - 落图/打补丁时直接通过 Evidence Pack（readManifest + openPackItem）读取本机原图字节写入 addWebRef，
 *   彻底告别二次外网下载 403；geo_point 已由底座统一转为 WGS84 [lng, lat]，直接使用。
 */
import type {
  ContractResult,
  EvidencePackItem,
  EvidencePackManifest,
  ExplorePlan,
  JsonSchema,
  LngLat,
  Op,
  ShotSettings,
  Stop,
  StopCategory,
  StopDetox,
  StopLogistics,
  StopPlanB,
  SwarmContract,
  SwarmJson,
  TravelMode,
} from "@reinlab/contracts";
import { ApiFailure } from "../api/errors";
import type { Database } from "../db/database";
import { openPackItem, readManifest, type PackKey } from "../swarm/archive";
import { validateSwarmContract } from "../swarm/contract";
import { addWebRef, REF_IMAGE_TYPES, type ExploreStorage } from "./refs";
import { applyOps, readPlan, type OpsOutcome } from "./service";
import type { BriefPhotoCandidate, BriefSpot, ExploreSwarmBrief } from "./swarm-brief";

export type ExploreSwarmMode = "discovery" | "audit" | "supplement";
export type ExploreSwarmScenario =
  | "explore.spot_discovery"
  | "explore.plan_audit"
  | "explore.spot_supplement";
export type ExploreSupplementDimension =
  | "real_spot_photos"
  | "spot_geo_coords"
  | "light_and_facing"
  | "bad_weather_fallback"
  | "rules_and_access";

export type ExploreWeatherAlertInput = {
  summary?: string;
  maxWindMs?: number;
  maxPrecipProb?: number;
};

export type ExploreContractOptions = {
  plan: ExplorePlan;
  mode?: ExploreSwarmMode;
  question?: string;
  background?: string;
  expected?: string;
  constraints?: string;
  weatherFallback?: boolean;
  stopIds?: string[];
  missingDimensions?: ExploreSupplementDimension[];
  weatherAlert?: ExploreWeatherAlertInput | null;
};

export type BriefTargetResult = {
  targetId: string;
  stopName?: string;
  category?: StopCategory;
  verdict: "ok" | "adjust" | "replace" | "risk";
  findings: string[];
  patchFields: string[];
  photoCount: number;
  replacementName?: string;
  detox?: StopDetox;
  logistics?: StopLogistics;
  planB?: StopPlanB[];
};

export type BriefSpotV2 = BriefSpot & {
  category?: StopCategory;
  detox?: StopDetox;
  logistics?: StopLogistics;
  planB?: StopPlanB[];
};

export type ExploreSwarmBriefV2 = Omit<ExploreSwarmBrief, "spots"> & {
  spots: BriefSpotV2[];
  contractVersion?: 2;
  mode?: ExploreSwarmMode;
  packVersion?: number;
  bindingsCount?: number;
  gapCount?: number;
  targetResults?: BriefTargetResult[];
};

const PATCHABLE_STOP_KEY_SET = new Set<string>([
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
  "subjectPoint",
  "cameraHeightM",
  "subjectHeightM",
  "areaRef",
]);

const STOP_CATEGORY_SET = new Set<StopCategory>([
  "photo",
  "food",
  "museum",
  "cafe",
  "sight",
  "market",
  "indoor",
]);

function normalizeCategory(v: unknown): StopCategory | undefined {
  return typeof v === "string" && STOP_CATEGORY_SET.has(v as StopCategory)
    ? (v as StopCategory)
    : undefined;
}

function haversineMeters(a: LngLat, b: LngLat): number {
  const R = 6_371_008.8;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b[1] - a[1]);
  const dLng = toRad(b[0] - a[0]);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.min(1, Math.sqrt(s))));
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_OFFSET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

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
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

function validLngLat(v: unknown): LngLat | null {
  if (!Array.isArray(v) || v.length !== 2) return null;
  const lng = num(v[0]);
  const lat = num(v[1]);
  if (lng === null || lat === null) return null;
  if (Math.abs(lng) > 180 || Math.abs(lat) > 90) return null;
  if (lng === 0 && lat === 0) return null;
  return [lng, lat];
}

function stopPointOf(stop: Stop): LngLat | null {
  if (stop.geometry.type === "Point") return validLngLat(stop.geometry.coordinates);
  if (stop.areaRef) return validLngLat(stop.areaRef);
  const ring = stop.geometry.coordinates?.[0];
  if (!ring?.length) return null;
  let lng = 0;
  let lat = 0;
  for (const pt of ring) {
    lng += pt[0];
    lat += pt[1];
  }
  return [lng / ring.length, lat / ring.length];
}

function toIsoWithOffset(day: string, hhmm: string, tz: string): string {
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

function extractHHMM(raw: unknown): string {
  const s = str(raw, 40);
  if (HHMM.test(s)) return s;
  const m = /T([01]\d|2[0-3]):([0-5]\d)/.exec(s);
  return m ? `${m[1]}:${m[2]}` : "";
}

function normalizeWindowForStop(
  raw: unknown,
  day: string,
  tz: string,
): { start: string; end: string } | null {
  if (!raw || typeof raw !== "object") return null;
  const w = raw as Record<string, unknown>;
  const startRaw = str(w.start, 40);
  const endRaw = str(w.end, 40);
  if (ISO_OFFSET_RE.test(startRaw) && ISO_OFFSET_RE.test(endRaw)) {
    if (Date.parse(endRaw) > Date.parse(startRaw)) return { start: startRaw, end: endRaw };
  }
  const sHHMM = extractHHMM(w.startHHMM ?? w.start);
  const eHHMM = extractHHMM(w.endHHMM ?? w.end);
  if (HHMM.test(sHHMM) && HHMM.test(eHHMM)) {
    const start = toIsoWithOffset(day, sHHMM, tz);
    const end = toIsoWithOffset(day, eHHMM, tz);
    if (Date.parse(end) > Date.parse(start)) return { start, end };
  }
  return null;
}

function normalizeTravelMode(raw: unknown): TravelMode | undefined {
  return raw === "walking" || raw === "driving" || raw === "transit" ? raw : undefined;
}

/** 修复旧代码引用死字段的问题：按最新 ExplorePlan（people / gear ProfileSnapshot[]）生成可读摘要。 */
export function formatExplorePlanSummary(plan: ExplorePlan): string {
  const lines: string[] = [];
  if (plan.destination?.name) {
    lines.push(
      `目的地：${plan.destination.name}（${plan.destination.center[0].toFixed(4)}, ${plan.destination.center[1].toFixed(4)} · ${plan.destination.timezone}）`,
    );
  }
  if (plan.days?.length) lines.push(`拍摄日期：${plan.days.join("、")}`);
  if (plan.kinds?.length) lines.push(`拍法：${plan.kinds.join("、")}`);
  if (plan.people?.length) {
    const peopleText = plan.people
      .map((snap) => {
        const d = snap.data as Record<string, unknown>;
        return [
          str(d.name, 60),
          d.heightCm ? `${d.heightCm}cm` : "",
          Array.isArray(d.style) ? d.style.join("/") : str(d.style, 80),
          str(d.notes, 80),
        ]
          .filter(Boolean)
          .join(" / ");
      })
      .filter(Boolean)
      .join("；");
    if (peopleText) lines.push(`模特：${peopleText}`);
  }
  if (plan.gear?.length) {
    const gearText = plan.gear
      .map((snap) => {
        const d = snap.data as Record<string, unknown>;
        const focal =
          Array.isArray(d.focalMm) && d.focalMm.length
            ? `${d.focalMm.join("-")}mm`
            : typeof d.focalMm === "number"
              ? `${d.focalMm}mm`
              : "";
        return [str(d.name, 60), focal, d.maxAperture ? `f/${d.maxAperture}` : ""].filter(Boolean).join(" ");
      })
      .filter(Boolean)
      .join(" + ");
    if (gearText) lines.push(`器材：${gearText}`);
  }
  if (plan.feel) {
    const feelLines = [...plan.feel.observations, ...plan.feel.guesses]
      .slice(0, 4)
      .map((x) => x.text)
      .filter(Boolean);
    if (feelLines.length) lines.push(`想要的感觉：${feelLines.join("；")}`);
  }
  if (plan.stops?.length) {
    lines.push(`当前已有停留点（${plan.stops.length}）：${plan.stops.map((s) => s.name).join("、")}`);
  }
  return lines.join("\n");
}

/** 构造严格对齐最新 ExplorePlan 的声明式 context（54a §2）。 */
export function buildExploreSwarmContext(
  plan: ExplorePlan,
  extra?: {
    scenario?: ExploreSwarmScenario;
    weatherFallback?: boolean;
    weatherAlert?: ExploreWeatherAlertInput | null;
    background?: string;
    expected?: string;
    constraints?: string;
  },
): SwarmJson {
  const people = (plan.people ?? []).map((snap) => {
    const d = (snap.data ?? {}) as Record<string, unknown>;
    return {
      profileId: snap.profileId,
      name: str(d.name, 80),
      ...(typeof d.heightCm === "number" ? { heightCm: d.heightCm } : {}),
      ...(typeof d.style === "string" || Array.isArray(d.style) ? { style: d.style as SwarmJson } : {}),
      ...(str(d.notes, 200) ? { notes: str(d.notes, 200) } : {}),
    };
  });
  const gear = (plan.gear ?? []).map((snap) => {
    const d = (snap.data ?? {}) as Record<string, unknown>;
    return {
      profileId: snap.profileId,
      name: str(d.name, 80),
      ...(str(d.kind, 40) ? { kind: str(d.kind, 40) } : {}),
      ...(d.focalMm !== undefined ? { focalMm: d.focalMm as SwarmJson } : {}),
      ...(typeof d.maxAperture === "number" ? { maxAperture: d.maxAperture } : {}),
      ...(str(d.sensor, 40) ? { sensor: str(d.sensor, 40) } : {}),
    };
  });
  const existingStops = (plan.stops ?? []).map((s) => ({
    id: s.id,
    name: s.name,
    kind: s.kind,
    state: s.state,
    day: s.day,
    window: s.window,
    coordinates: stopPointOf(s),
    facing: typeof s.facing === "number" ? s.facing : null,
    focal: s.focal ?? [],
    travelMode: s.travelMode ?? null,
    refCount: s.refs?.length ?? 0,
    hasFallback: Boolean(s.detail?.fallback),
    hasRules: Boolean(s.detail?.rules?.length),
  }));
  const feel = plan.feel
    ? {
        observations: plan.feel.observations.slice(0, 6).map((x) => x.text),
        guesses: plan.feel.guesses.slice(0, 4).map((x) => x.text),
      }
    : null;

  return {
    bench: "exploration",
    ...(extra?.scenario ? { scenario: extra.scenario } : {}),
    ...(extra?.weatherFallback ? { weatherFallback: true } : {}),
    dossierId: plan.dossierId,
    destination: plan.destination
      ? {
          name: plan.destination.name,
          center: plan.destination.center,
          timezone: plan.destination.timezone,
        }
      : null,
    days: plan.days ?? [],
    kinds: plan.kinds ?? [],
    feel,
    people,
    gear,
    existingStops,
    weatherAlert: extra?.weatherAlert ?? null,
    ...(extra?.background?.trim() ? { userBackground: extra.background.trim().slice(0, 2500) } : {}),
    ...(extra?.expected?.trim() ? { userExpected: extra.expected.trim().slice(0, 1200) } : {}),
    ...(extra?.constraints?.trim() ? { userConstraints: extra.constraints.trim().slice(0, 1200) } : {}),
  };
}

// ---------- Ajv strict-mode 兼容的 deliverySchema（54a §2） ----------

const REF_ASSET_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["itemId"],
  properties: {
    itemId: { type: "string", minLength: 1, maxLength: 128 },
    evidenceId: { type: ["string", "null"], maxLength: 128 },
    kind: { type: "string", enum: ["same-spot", "style"] },
    caption: { type: ["string", "null"], maxLength: 240 },
    url: { type: ["string", "null"], maxLength: 800 },
    pageTitle: { type: ["string", "null"], maxLength: 200 },
    author: { type: ["string", "null"], maxLength: 100 },
    platform: { type: ["string", "null"], maxLength: 60 },
  },
};

const DETOX_SCHEMA: JsonSchema = {
  type: ["object", "null"],
  additionalProperties: false,
  required: ["risk", "shillRisk", "verdict"],
  properties: {
    risk: { type: "string", enum: ["green", "yellow", "red", "unknown"] },
    shillRisk: { type: "string", enum: ["low", "medium", "high", "unknown"] },
    shillSignals: { type: "array", maxItems: 6, items: { type: "string", maxLength: 200 } },
    sarcasmSignals: { type: "array", maxItems: 6, items: { type: "string", maxLength: 220 } },
    trend: {
      type: ["object", "null"],
      additionalProperties: false,
      required: ["status", "summary"],
      properties: {
        status: { type: "string", enum: ["stable", "declining", "improving", "closed_or_moved", "unknown"] },
        windowDays: { type: ["integer", "null"], enum: [30, 90, null] },
        summary: { type: "string", maxLength: 320 },
        trigger: { type: ["string", "null"], maxLength: 120 },
      },
    },
    complaints: {
      type: "array",
      maxItems: 3,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["text"],
        properties: {
          text: { type: "string", minLength: 1, maxLength: 260 },
          quote: { type: ["string", "null"], maxLength: 260 },
          sourceName: { type: ["string", "null"], maxLength: 80 },
          sourceUrl: { type: ["string", "null"], maxLength: 800 },
          evidenceId: { type: ["string", "null"], maxLength: 128 },
          itemId: { type: ["string", "null"], maxLength: 128 },
        },
      },
    },
    verdict: { type: "string", minLength: 1, maxLength: 400 },
    avoid: { type: ["string", "null"], maxLength: 260 },
    queueTip: { type: ["string", "null"], maxLength: 260 },
    evidenceIds: { type: "array", maxItems: 12, items: { type: "string", maxLength: 128 } },
  },
};

const LOGISTICS_SCHEMA: JsonSchema = {
  type: ["object", "null"],
  additionalProperties: false,
  properties: {
    closedWeekdays: { type: "array", maxItems: 7, items: { type: "integer", minimum: 1, maximum: 7 } },
    releaseLeadDays: { type: ["integer", "null"], minimum: 0, maximum: 180 },
    releaseTime: { type: ["string", "null"], pattern: "^([01]\\d|2[0-3]):([0-5]\\d)$" },
    queueMin: { type: ["integer", "null"], minimum: 0, maximum: 600 },
    securityMin: { type: ["integer", "null"], minimum: 0, maximum: 240 },
    indoor: { type: ["boolean", "null"] },
    openHours: { type: ["string", "null"], maxLength: 160 },
    evidenceIds: { type: "array", maxItems: 12, items: { type: "string", maxLength: 128 } },
  },
};

const PLAN_B_ITEM_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["name", "coordinates", "indoor", "reason", "risk", "verdict"],
  properties: {
    id: { type: ["string", "null"], maxLength: 64 },
    name: { type: "string", minLength: 1, maxLength: 120 },
    category: { type: ["string", "null"], enum: ["photo", "food", "museum", "cafe", "sight", "market", "indoor", null] },
    coordinates: { type: "array", minItems: 2, maxItems: 2, items: { type: "number" } },
    indoor: { type: "boolean" },
    distanceM: { type: ["integer", "null"], minimum: 0, maximum: 50000 },
    reason: { type: "string", minLength: 1, maxLength: 260 },
    risk: { type: "string", enum: ["green", "yellow", "red", "unknown"] },
    verdict: { type: "string", minLength: 1, maxLength: 260 },
    avoid: { type: ["string", "null"], maxLength: 200 },
    queueTip: { type: ["string", "null"], maxLength: 200 },
    evidenceIds: { type: "array", maxItems: 8, items: { type: "string", maxLength: 128 } },
  },
};

const STOP_DETAIL_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    composition: { type: ["string", "null"], maxLength: 400 },
    guidance: { type: "array", maxItems: 6, items: { type: "string", maxLength: 200 } },
    settings: {
      type: ["object", "null"],
      additionalProperties: false,
      properties: {
        focalMm: { type: ["number", "null"], minimum: 8, maximum: 1200 },
        aperture: { type: ["number", "null"], minimum: 0.7, maximum: 64 },
        shutterS: { type: ["number", "null"], minimum: 0.0001, maximum: 300 },
        iso: { type: ["number", "null"], minimum: 25, maximum: 204800 },
      },
    },
    outfit: {
      type: ["object", "null"],
      additionalProperties: false,
      properties: {
        palette: { type: "array", maxItems: 6, items: { type: "string", maxLength: 60 } },
        notes: { type: ["string", "null"], maxLength: 300 },
      },
    },
    rules: {
      type: "array",
      maxItems: 8,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["text"],
        properties: {
          text: { type: "string", minLength: 1, maxLength: 300 },
          sourceName: { type: ["string", "null"], maxLength: 100 },
          sourceUrl: { type: ["string", "null"], maxLength: 800 },
        },
      },
    },
    fallback: { type: ["string", "null"], maxLength: 300 },
    detox: DETOX_SCHEMA,
    logistics: LOGISTICS_SCHEMA,
    planB: { type: "array", maxItems: 4, items: PLAN_B_ITEM_SCHEMA },
  },
};

const SPOT_ITEM_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["tempId", "kind", "name", "geometry", "reason"],
  properties: {
    tempId: { type: "string", minLength: 1, maxLength: 64 },
    kind: { type: "string", enum: ["spot", "area", "waypoint"] },
    category: { type: ["string", "null"], enum: ["photo", "food", "museum", "cafe", "sight", "market", "indoor", null] },
    name: { type: "string", minLength: 1, maxLength: 120 },
    area: { type: ["string", "null"], maxLength: 100 },
    geometry: {
      type: "object",
      additionalProperties: false,
      required: ["type", "coordinates"],
      properties: {
        type: { const: "Point" },
        coordinates: {
          type: "array",
          minItems: 2,
          maxItems: 2,
          items: { type: "number" },
        },
      },
    },
    coordMeta: {
      type: ["object", "null"],
      additionalProperties: false,
      properties: {
        precision: { type: ["string", "null"], enum: ["spot", "poi", "area", null] },
        poiId: { type: ["string", "null"], maxLength: 120 },
        provider: { type: ["string", "null"], maxLength: 60 },
      },
    },
    day: { type: ["string", "null"], pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
    window: {
      type: ["object", "null"],
      additionalProperties: false,
      properties: {
        start: { type: ["string", "null"], maxLength: 40 },
        end: { type: ["string", "null"], maxLength: 40 },
        startHHMM: { type: ["string", "null"], pattern: "^([01]\\d|2[0-3]):([0-5]\\d)$" },
        endHHMM: { type: ["string", "null"], pattern: "^([01]\\d|2[0-3]):([0-5]\\d)$" },
      },
    },
    travelMode: { type: ["string", "null"], enum: ["walking", "driving", "transit", null] },
    facing: { type: ["number", "null"], minimum: 0, maximum: 360 },
    focal: { type: "array", maxItems: 6, items: { type: "number", minimum: 8, maximum: 1200 } },
    reason: { type: "string", minLength: 1, maxLength: 600 },
    detail: STOP_DETAIL_SCHEMA,
    refAssets: { type: "array", maxItems: 6, items: REF_ASSET_SCHEMA },
  },
};

export const EXPLORE_DISCOVERY_DELIVERY_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["takeaways", "weatherAndRoute", "shootingTips", "unknowns", "spots"],
  properties: {
    takeaways: { type: "array", maxItems: 6, items: { type: "string", maxLength: 320 } },
    weatherAndRoute: { type: "string", maxLength: 1200 },
    shootingTips: { type: "array", maxItems: 8, items: { type: "string", maxLength: 300 } },
    unknowns: { type: "array", maxItems: 10, items: { type: "string", maxLength: 260 } },
    spots: { type: "array", minItems: 1, maxItems: 8, items: SPOT_ITEM_SCHEMA },
  },
};

const STOP_PATCH_SCHEMA: JsonSchema = {
  type: ["object", "null"],
  additionalProperties: false,
  properties: {
    name: { type: "string", minLength: 1, maxLength: 120 },
    category: { type: ["string", "null"], enum: ["photo", "food", "museum", "cafe", "sight", "market", "indoor", null] },
    geometry: {
      type: "object",
      additionalProperties: false,
      required: ["type", "coordinates"],
      properties: {
        type: { const: "Point" },
        coordinates: { type: "array", minItems: 2, maxItems: 2, items: { type: "number" } },
      },
    },
    day: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
    window: {
      type: ["object", "null"],
      additionalProperties: false,
      properties: {
        start: { type: ["string", "null"], maxLength: 40 },
        end: { type: ["string", "null"], maxLength: 40 },
        startHHMM: { type: ["string", "null"], pattern: "^([01]\\d|2[0-3]):([0-5]\\d)$" },
        endHHMM: { type: ["string", "null"], pattern: "^([01]\\d|2[0-3]):([0-5]\\d)$" },
      },
    },
    reason: { type: "string", maxLength: 600 },
    facing: { type: ["number", "null"], minimum: 0, maximum: 360 },
    focal: { type: "array", maxItems: 6, items: { type: "number", minimum: 8, maximum: 1200 } },
    travelMode: { type: "string", enum: ["walking", "driving", "transit"] },
    detail: STOP_DETAIL_SCHEMA,
  },
};

export const EXPLORE_AUDIT_SUPPLEMENT_DELIVERY_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "unknowns", "targetResults"],
  properties: {
    summary: { type: "string", maxLength: 1200 },
    unknowns: { type: "array", maxItems: 10, items: { type: "string", maxLength: 260 } },
    targetResults: {
      type: "array",
      minItems: 1,
      maxItems: 16,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["targetId", "verdict", "findings"],
        properties: {
          targetId: { type: "string", minLength: 1, maxLength: 128 },
          category: { type: ["string", "null"], enum: ["photo", "food", "museum", "cafe", "sight", "market", "indoor", null] },
          verdict: { type: "string", enum: ["ok", "adjust", "replace", "risk"] },
          findings: { type: "array", maxItems: 8, items: { type: "string", maxLength: 320 } },
          detox: DETOX_SCHEMA,
          logistics: LOGISTICS_SCHEMA,
          planB: { type: "array", maxItems: 4, items: PLAN_B_ITEM_SCHEMA },
          stopPatch: STOP_PATCH_SCHEMA,
          refAssets: { type: "array", maxItems: 6, items: REF_ASSET_SCHEMA },
          replacementSpot: {
            anyOf: [SPOT_ITEM_SCHEMA, { type: "null" }],
          },
        },
      },
    },
  },
};

const SUPPLEMENT_DIM_META: Record<ExploreSupplementDimension, { label: string; minVerified: number }> = {
  real_spot_photos: { label: "同机位高清实拍参考图（宽 ≥ 800px，本地 Evidence Pack 留存）", minVerified: 1 },
  spot_geo_coords: { label: "机位精确 WGS84 坐标与入口定位", minVerified: 1 },
  light_and_facing: { label: "相机朝向、最佳受光时段与迎风体感复核", minVerified: 1 },
  bad_weather_fallback: { label: "雨雪/大风室内或背风备选方案", minVerified: 1 },
  rules_and_access: { label: "开放时间、门票预约、停演/三脚架/商拍限制核验", minVerified: 1 },
};

function selectTargetStops(
  plan: ExplorePlan,
  mode: "audit" | "supplement",
  stopIds?: string[],
): Stop[] {
  const all = plan.stops ?? [];
  if (!all.length) {
    throw new ApiFailure(
      mode === "audit" ? "AUDIT_REQUIRES_STOPS" : "SUPPLEMENT_REQUIRES_STOPS",
      400,
      mode === "audit"
        ? "当前计划还没有停留点，请先添加机位或切换到「找机位（discovery）」模式。"
        : "当前计划还没有可补齐的停留点，请先添加机位或切换到「找机位（discovery）」模式。",
    );
  }
  if (stopIds?.length) {
    const wanted = new Set(stopIds);
    const picked = all.filter((s) => wanted.has(s.id));
    if (picked.length) return picked.slice(0, 12);
  }
  if (mode === "supplement") {
    const incomplete = all.filter(
      (s) => (s.refs?.length ?? 0) === 0 || !s.detail?.fallback || !s.detail?.rules?.length,
    );
    if (incomplete.length) return incomplete.slice(0, 8);
  }
  return all.slice(0, 12);
}

/** 构造并通过 validateSwarmContract 校验的探索台 SwarmContract v2（54a §2）。 */
export function buildExploreSwarmContract(opts: ExploreContractOptions): SwarmContract {
  const mode: ExploreSwarmMode = opts.mode ?? "discovery";
  const dest = opts.plan.destination?.name?.trim() || "目的地";
  const scenario: ExploreSwarmScenario =
    mode === "audit"
      ? "explore.plan_audit"
      : mode === "supplement"
        ? "explore.spot_supplement"
        : "explore.spot_discovery";

  const context = buildExploreSwarmContext(opts.plan, {
    scenario,
    weatherFallback: Boolean(opts.weatherFallback),
    weatherAlert: opts.weatherAlert ?? null,
    background: opts.background,
    expected: opts.expected,
    constraints: opts.constraints,
  });

  if (mode === "discovery") {
    const defaultQuestion = opts.weatherFallback
      ? `请为「${dest}」深度调研 4 个适合大风或雨雪天的室内/半室内高出片或已验毒备选地点，给出精确 WGS84 坐标、开放规则、评论区口碑核查与同机位实拍参考图。`
      : `请深度调研「${dest}」适合本次行程的 4–5 个高可信地点/机位，给出精确 WGS84 坐标、评论区验毒结论、开放与放票/闭馆/排队规则，以及就近室内 Plan B。`;
    const finalQuestion = opts.question?.trim() || defaultQuestion;
    const isFoodOrVenueResearch =
      !opts.weatherFallback &&
      /美食|餐厅|餐馆|烤鸭|火锅|小吃|海鲜|烧烤|饭店|探店|咖啡|茶室|甜品|博物馆|美术馆|景点|故宫|口碑|避雷|验毒|排雷|差评|刷好评|刷评|水军|停业|关门|吃什么|夜宵|逛吃|旅游|旅行/.test(
        finalQuestion,
      );
    const detoxContext: SwarmJson = {
      ...(context as Record<string, SwarmJson>),
      detoxProtocol: {
        platforms: ["小红书", "大众点评", "高德地图", "B站", "携程/去哪儿", "景区官方公告"],
        checks: [
          "识别模板刷评/打卡送菜/水军嫌疑与评论区一眼阴阳怪气/反话吐槽",
          "按时间线检索近 30/90 天口碑拐点（换厨、涨价、分量缩水、围挡施工、闭店或搬迁）",
          "提炼最多 3 条集中真实槽点，每条尽量绑定原帖/原文 quote 与 sourceUrl/evidenceId",
          "输出一两句话人话裁决（值不值得去、避开哪道雷、怎么省排队）与隐性坑参数（closedWeekdays 1..7、releaseLeadDays、releaseTime HH:mm、queueMin、securityMin、indoor）",
          "为室外或排队高危站点准备 1–2 个就近已验毒室内 planB（带 WGS84 坐标）",
          "样本不足或未查到官方明文时必须诚实填 unknown / null，严禁编造 URL 或假装已核实",
        ],
      },
    };
    const raw: SwarmContract = {
      version: 2,
      question: finalQuestion,
      context: detoxContext,
      mode: "discovery",
      interactionPolicy: "autonomous",
      coverageDimensions: isFoodOrVenueResearch
        ? [
            { id: "spot_candidates", label: "高可信推荐地点/餐馆/展馆清单、业态分类与顺路排程", minVerified: 2 },
            { id: "spot_geo_coords", label: "精确地理坐标（WGS84）与当前营业状态核实", minVerified: 2 },
            {
              id: "review_detox",
              label: "评论区交叉验毒（水军/刷评与反话识别、近30/90天口碑拐点、真实槽点Top3与人话裁决）",
              minVerified: 2,
            },
            {
              id: "rules_and_logistics",
              label: "隐性坑核查（周几闭馆、提前N天放票时刻、排队与安检耗时、就近已验毒室内Plan B）",
              minVerified: 2,
            },
          ]
        : [
            { id: "spot_candidates", label: "互补高出片机位与精确站位", minVerified: 3 },
            { id: "spot_geo_coords", label: "机位精确地理坐标（WGS84）", minVerified: 3 },
            { id: "real_spot_photos", label: "同机位高清实拍参考图", minVerified: 3 },
            { id: "rules_and_weather", label: "国内官方气象核验与开放/门票/拍摄限制", minVerified: 2 },
            { id: "light_and_strategy", label: "太阳方位受光、避风动线与适配器材实拍要点", minVerified: 2 },
          ],
      assetRequirements: isFoodOrVenueResearch
        ? [
            {
              id: "req_spot_geo",
              kind: "geo_point",
              minCount: 2,
              maxCount: 10,
              dimensionId: "spot_geo_coords",
              tag: "spot_anchor",
            },
            {
              id: "req_review_sources",
              kind: "readable_webpage",
              minCount: 2,
              maxCount: 12,
              dimensionId: "review_detox",
              minChars: 200,
              tag: "social_or_review",
            },
            {
              id: "req_official_rules",
              kind: "readable_webpage",
              minCount: 1,
              maxCount: 6,
              dimensionId: "rules_and_logistics",
              minChars: 200,
              tag: "official_notice",
            },
          ]
        : [
            {
              id: "req_spot_geo",
              kind: "geo_point",
              minCount: 3,
              maxCount: 6,
              dimensionId: "spot_geo_coords",
              tag: "spot_anchor",
            },
            {
              id: "req_spot_photo",
              kind: "high_res_image",
              minCount: 3,
              maxCount: 12,
              dimensionId: "real_spot_photos",
              minWidth: 800,
              maxBytes: 8_388_608,
              maxAspectRatio: 2.4,
              tag: "same_spot",
            },
            {
              id: "req_official_rules",
              kind: "readable_webpage",
              minCount: 1,
              maxCount: 5,
              dimensionId: "rules_and_weather",
              minChars: 400,
              tag: "official_notice",
            },
          ],
      budget: {
        rounds: 5,
        minutes: 35,
        maxConcurrent: 4,
        maxCny: 18,
      },
      deliverySchema: EXPLORE_DISCOVERY_DELIVERY_SCHEMA,
    };
    return validateSwarmContract(raw);
  }

  const pickedStops = selectTargetStops(opts.plan, mode, opts.stopIds);

  if (mode === "audit") {
    const defaultQuestion = `请对「${dest}」当前计划中的 ${pickedStops.length} 个停留点逐点做【评论区验毒体检 + 隐性坑审计】：深入小红书、大众点评、高德、B站及官方公告交叉质询——(1) 识别水军/刷评嫌疑与一眼阴阳怪气/反话；(2) 抓近 30/90 天口碑拐点（换厨/涨价/施工/闭店）；(3) 提炼集中真实槽点 Top 3 并绑定原帖证据；(4) 给出人话裁决、避雷点与省排队秘籍；(5) 核实周几闭馆、提前几天几点放票、常见排队与安检耗时，并为每个点附 1–2 个就近已验毒室内 Plan B（带 WGS84 坐标）。查不到一律标 unknown，不编造。`;
    const auditContext: SwarmJson = {
      ...(context as Record<string, SwarmJson>),
      detoxProtocol: {
        platforms: ["小红书", "大众点评", "高德地图", "B站", "携程/去哪儿", "官方预约/公告页"],
        requiredFields: [
          "targetResults[*].detox.{risk,shillRisk,shillSignals,sarcasmSignals,trend,complaints,verdict,avoid,queueTip}",
          "targetResults[*].logistics.{closedWeekdays,releaseLeadDays,releaseTime,queueMin,securityMin,indoor,openHours}",
          "targetResults[*].planB[*].{name,category,coordinates,indoor,distanceM,reason,risk,verdict}",
          "targetResults[*].category (photo|food|museum|cafe|sight|market|indoor)",
        ],
        honestyRule: "任何查不到原帖证据的维度必须标 unknown / null，严禁脑补评论或伪造 URL。",
      },
    };
    const raw: SwarmContract = {
      version: 2,
      question: opts.question?.trim() || defaultQuestion,
      context: auditContext,
      mode: "audit",
      interactionPolicy: "autonomous",
      targets: pickedStops.map((s) => ({
        targetId: s.id,
        label: s.name,
        context: {
          stopId: s.id,
          name: s.name,
          kind: s.kind,
          ...(s.category ? { category: s.category } : {}),
          state: s.state,
          day: s.day,
          window: s.window,
          coordinates: stopPointOf(s),
          facing: typeof s.facing === "number" ? s.facing : null,
          focal: s.focal ?? [],
          travelMode: s.travelMode ?? null,
          refCount: s.refs?.length ?? 0,
          hasFallback: Boolean(s.detail?.fallback),
          hasRules: Boolean(s.detail?.rules?.length),
          hasDetox: Boolean(s.detail?.detox),
        },
      })),
      coverageDimensions: [
        {
          id: "review_detox",
          label: "评论区交叉验毒（水军/刷评嫌疑、反话识别、近30/90天口碑拐点、真实槽点Top3与人话裁决）",
          minVerified: 1,
        },
        {
          id: "rules_and_logistics",
          label: "精确WGS84坐标、开放时间、周几闭馆、提前N天放票/预约、排队安检耗时与限制核验",
          minVerified: 1,
        },
        { id: "bad_weather_plan_b", label: "闭园/大雨/排队爆表时的就近已验毒室内 Plan B（含WGS84坐标）", minVerified: 1 },
      ],
      assetRequirements: [
        {
          id: "req_audit_geo",
          kind: "geo_point",
          minCount: 1,
          maxCount: Math.max(2, pickedStops.length * 2),
          dimensionId: "rules_and_logistics",
          tag: "spot_verify",
        },
        {
          id: "req_audit_reviews",
          kind: "readable_webpage",
          minCount: 1,
          maxCount: Math.max(4, pickedStops.length * 3),
          dimensionId: "review_detox",
          minChars: 200,
          tag: "social_or_review",
        },
        {
          id: "req_audit_rules",
          kind: "readable_webpage",
          minCount: 1,
          maxCount: Math.max(2, pickedStops.length * 2),
          dimensionId: "rules_and_logistics",
          minChars: 200,
          tag: "official_notice",
        },
      ],
      budget: {
        rounds: 2,
        minutes: 15,
        maxConcurrent: Math.min(4, Math.max(2, pickedStops.length)),
        maxCny: 10,
      },
      deliverySchema: EXPLORE_AUDIT_SUPPLEMENT_DELIVERY_SCHEMA,
    };
    return validateSwarmContract(raw);
  }

  // mode === "supplement"
  const requestedDims = (opts.missingDimensions ?? []).filter(
    (d): d is ExploreSupplementDimension => d in SUPPLEMENT_DIM_META,
  );
  const dims: ExploreSupplementDimension[] = requestedDims.length
    ? [...new Set(requestedDims)]
    : ["real_spot_photos", "spot_geo_coords"];

  const coverageDimensions = dims.map((id) => ({
    id,
    label: SUPPLEMENT_DIM_META[id].label,
    minVerified: SUPPLEMENT_DIM_META[id].minVerified,
  }));

  const assetRequirements: SwarmContract["assetRequirements"] = [];
  if (dims.includes("real_spot_photos")) {
    assetRequirements.push({
      id: "req_supp_photo",
      kind: "high_res_image",
      minCount: 1,
      maxCount: Math.max(2, pickedStops.length * 2),
      dimensionId: "real_spot_photos",
      minWidth: 800,
      maxBytes: 8_388_608,
      maxAspectRatio: 2.4,
      tag: "same_spot",
    });
  }
  if (dims.includes("spot_geo_coords")) {
    assetRequirements.push({
      id: "req_supp_geo",
      kind: "geo_point",
      minCount: 1,
      maxCount: Math.max(2, pickedStops.length),
      dimensionId: "spot_geo_coords",
      tag: "spot_anchor",
    });
  }
  if (dims.includes("rules_and_access")) {
    assetRequirements.push({
      id: "req_supp_rules",
      kind: "readable_webpage",
      minCount: 1,
      maxCount: Math.max(2, pickedStops.length),
      dimensionId: "rules_and_access",
      minChars: 400,
      tag: "official_notice",
    });
  }

  const dimNames = dims.map((d) => SUPPLEMENT_DIM_META[d].label.split("（")[0]).join("、");
  const defaultQuestion = `请针对「${dest}」的 ${pickedStops.length} 个指定停留点（${pickedStops.map((s) => s.name).join("、")}）定点补齐缺项：${dimNames}，输出可直接合并的 stopPatch 与 Evidence Pack 实拍原图。`;

  const raw: SwarmContract = {
    version: 2,
    question: opts.question?.trim() || defaultQuestion,
    context,
    mode: "supplement",
    interactionPolicy: "autonomous",
    targets: pickedStops.map((s) => ({
      targetId: s.id,
      label: s.name,
      context: {
        stopId: s.id,
        name: s.name,
        coordinates: stopPointOf(s),
        day: s.day,
        window: s.window,
        refCount: s.refs?.length ?? 0,
        hasFallback: Boolean(s.detail?.fallback),
        hasRules: Boolean(s.detail?.rules?.length),
      },
      requiredDimensions: dims,
    })),
    coverageDimensions,
    assetRequirements,
    budget: {
      rounds: 2,
      minutes: 12,
      maxConcurrent: Math.min(3, Math.max(1, pickedStops.length)),
      maxCny: 6,
    },
    deliverySchema: EXPLORE_AUDIT_SUPPLEMENT_DELIVERY_SCHEMA,
  };
  return validateSwarmContract(raw);
}

// ---------- 零二次 LLM：ContractResult.data → ExploreSwarmBriefV2 + 证据绑定验毒归一化 ----------

function normalizeDetoxFromContract(
  raw: unknown,
  manifestByItemId: Map<string, EvidencePackItem>,
  manifestByEvidenceId: Map<string, EvidencePackItem>,
): StopDetox | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const riskRaw = str(o.risk, 20);
  let risk: StopDetox["risk"] =
    riskRaw === "green" || riskRaw === "yellow" || riskRaw === "red" || riskRaw === "unknown"
      ? riskRaw
      : "unknown";
  const shillRaw = str(o.shillRisk, 20);
  const shillRisk: StopDetox["shillRisk"] =
    shillRaw === "low" || shillRaw === "medium" || shillRaw === "high" || shillRaw === "unknown"
      ? shillRaw
      : "unknown";
  const shillSignals = strList(o.shillSignals, 6, 200);
  const sarcasmSignals = strList(o.sarcasmSignals, 6, 220);
  const evidenceIds = strList(o.evidenceIds, 16, 128);

  let trend: StopDetox["trend"];
  if (o.trend && typeof o.trend === "object" && !Array.isArray(o.trend)) {
    const t = o.trend as Record<string, unknown>;
    const stRaw = str(t.status, 30);
    const status: NonNullable<StopDetox["trend"]>["status"] =
      stRaw === "stable" ||
      stRaw === "declining" ||
      stRaw === "improving" ||
      stRaw === "closed_or_moved" ||
      stRaw === "unknown"
        ? stRaw
        : "unknown";
    const summary = str(t.summary, 320);
    const trigger = str(t.trigger, 120);
    const wNum = num(t.windowDays);
    const windowDays = wNum === 30 || wNum === 90 ? wNum : null;
    if (summary || status !== "unknown") {
      trend = {
        status,
        ...(windowDays !== null ? { windowDays } : {}),
        summary,
        ...(trigger ? { trigger } : {}),
      };
    }
  }

  let hasGroundedEvidence = evidenceIds.some(
    (id) => manifestByEvidenceId.has(id) || manifestByItemId.has(id),
  );
  const complaints = Array.isArray(o.complaints)
    ? o.complaints
        .map((entry) => {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
          const c = entry as Record<string, unknown>;
          const text = str(c.text, 260);
          if (!text) return null;
          const quote = str(c.quote, 260);
          const itemId = str(c.itemId, 128);
          const evidenceId = str(c.evidenceId, 128);
          const packItem =
            (itemId ? manifestByItemId.get(itemId) : undefined) ??
            (evidenceId ? manifestByEvidenceId.get(evidenceId) : undefined);
          const packUrl = packItem?.landingUrl || packItem?.finalUrl || packItem?.sourceUrl || "";
          const rawUrl = str(c.sourceUrl, 800);
          const sourceUrl =
            (packUrl && /^https?:\/\//i.test(packUrl) ? packUrl : "") ||
            (rawUrl && /^https?:\/\//i.test(rawUrl) ? rawUrl : "");
          const sourceName =
            str(c.sourceName, 80) ||
            (sourceUrl ? inferPlatformFromUrl(sourceUrl) ?? "" : "");
          if (packItem || sourceUrl || quote || evidenceId || itemId) hasGroundedEvidence = true;
          return {
            text,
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

  const verdict = str(o.verdict, 400);
  const avoid = str(o.avoid, 260);
  const queueTip = str(o.queueTip, 260);
  if (!verdict && !complaints.length && !shillSignals.length && !sarcasmSignals.length && !trend) {
    return undefined;
  }
  // 诚实底线：无任何原帖证据/引文/信号时，拒绝给绿/黄/红「已验毒」假裁决，降级为 unknown。
  const hasAnySignal =
    hasGroundedEvidence ||
    shillSignals.length > 0 ||
    sarcasmSignals.length > 0 ||
    Boolean(trend && trend.status !== "unknown");
  if (risk !== "unknown" && !hasAnySignal) {
    risk = "unknown";
  }

  return {
    risk,
    shillRisk,
    ...(shillSignals.length ? { shillSignals } : {}),
    ...(sarcasmSignals.length ? { sarcasmSignals } : {}),
    ...(trend ? { trend } : {}),
    ...(complaints.length ? { complaints } : {}),
    verdict: verdict || "样本有限，建议出发前再核对近 30 天差评。",
    ...(avoid ? { avoid } : {}),
    ...(queueTip ? { queueTip } : {}),
    auditedAt: new Date().toISOString(),
    ...(evidenceIds.length ? { evidenceIds } : {}),
  };
}

function normalizeLogisticsFromContract(raw: unknown): StopLogistics | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const out: StopLogistics = {};
  if (Array.isArray(o.closedWeekdays)) {
    const days = [
      ...new Set(
        o.closedWeekdays
          .map((d) => num(d))
          .filter((d): d is number => d !== null && Number.isInteger(d) && d >= 1 && d <= 7),
      ),
    ].sort((a, b) => a - b);
    if (days.length) out.closedWeekdays = days;
  }
  const lead = num(o.releaseLeadDays);
  if (lead !== null && Number.isInteger(lead) && lead >= 0 && lead <= 180) out.releaseLeadDays = lead;
  const relTime = str(o.releaseTime, 10);
  if (HHMM.test(relTime)) out.releaseTime = relTime;
  const qMin = num(o.queueMin);
  if (qMin !== null && qMin >= 0 && qMin <= 600) out.queueMin = Math.round(qMin);
  const sMin = num(o.securityMin);
  if (sMin !== null && sMin >= 0 && sMin <= 240) out.securityMin = Math.round(sMin);
  if (typeof o.indoor === "boolean") out.indoor = o.indoor;
  const openHours = str(o.openHours, 160);
  if (openHours) out.openHours = openHours;
  const ev = strList(o.evidenceIds, 12, 128);
  if (ev.length) out.evidenceIds = ev;
  return Object.keys(out).length ? out : undefined;
}

function normalizePlanBFromContract(
  raw: unknown,
  anchor: LngLat | null,
): StopPlanB[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: StopPlanB[] = [];
  for (let i = 0; i < Math.min(raw.length, 4); i += 1) {
    const entry = raw[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const o = entry as Record<string, unknown>;
    const name = str(o.name, 120);
    if (!name) continue;
    const coords =
      validLngLat(o.coordinates) ??
      (o.lng !== undefined && o.lat !== undefined ? validLngLat([o.lng, o.lat]) : null);
    if (!coords) continue;
    const riskRaw = str(o.risk, 20);
    const risk: StopPlanB["risk"] =
      riskRaw === "green" || riskRaw === "yellow" || riskRaw === "red" || riskRaw === "unknown"
        ? riskRaw
        : "unknown";
    const distRaw = num(o.distanceM);
    const distanceM =
      distRaw !== null && distRaw >= 0
        ? Math.round(distRaw)
        : anchor
          ? haversineMeters(anchor, coords)
          : null;
    const cat = normalizeCategory(o.category);
    const ev = strList(o.evidenceIds, 8, 128);
    out.push({
      id: str(o.id, 64) || `planb-${i + 1}`,
      name,
      ...(cat ? { category: cat } : {}),
      coordinates: coords,
      indoor: Boolean(o.indoor),
      ...(distanceM !== null ? { distanceM } : {}),
      reason: str(o.reason, 260) || "就近已验毒室内备选",
      risk,
      verdict: str(o.verdict, 260) || "可作为替代方案",
      ...(str(o.avoid, 200) ? { avoid: str(o.avoid, 200) } : {}),
      ...(str(o.queueTip, 200) ? { queueTip: str(o.queueTip, 200) } : {}),
      ...(ev.length ? { evidenceIds: ev } : {}),
    });
  }
  return out.length ? out : undefined;
}

function spotFromContractEntry(
  raw: Record<string, unknown>,
  manifestByItemId: Map<string, EvidencePackItem>,
  manifestByEvidenceId: Map<string, EvidencePackItem>,
): BriefSpotV2 | null {
  const name = str(raw.name, 120);
  if (!name) return null;
  const geom = raw.geometry && typeof raw.geometry === "object" ? (raw.geometry as Record<string, unknown>) : null;
  const coords = validLngLat(geom?.coordinates ?? raw.coordinates);
  const w = raw.window && typeof raw.window === "object" ? (raw.window as Record<string, unknown>) : null;
  const sHHMM = w ? extractHHMM(w.startHHMM ?? w.start) : "";
  const eHHMM = w ? extractHHMM(w.endHHMM ?? w.end) : "";
  const detail = raw.detail && typeof raw.detail === "object" ? (raw.detail as Record<string, unknown>) : {};
  const st = detail.settings && typeof detail.settings === "object" ? (detail.settings as Record<string, unknown>) : null;
  const outfit = detail.outfit && typeof detail.outfit === "object" ? (detail.outfit as Record<string, unknown>) : null;
  const focal = Array.isArray(raw.focal)
    ? raw.focal.map(num).filter((n): n is number => n !== null && n >= 8 && n <= 1200).slice(0, 6)
    : [];
  const rules = Array.isArray(detail.rules)
    ? detail.rules
        .map((r) => {
          if (!r || typeof r !== "object") return null;
          const o = r as Record<string, unknown>;
          const text = str(o.text, 300);
          if (!text) return null;
          const sourceName = str(o.sourceName, 100);
          const sourceUrl = str(o.sourceUrl, 800);
          return {
            text,
            ...(sourceName ? { sourceName } : {}),
            ...(sourceUrl && /^https?:\/\//i.test(sourceUrl) ? { sourceUrl } : {}),
          };
        })
        .filter((x): x is NonNullable<typeof x> => Boolean(x))
        .slice(0, 8)
    : [];
  const photoUrls: BriefPhotoCandidate[] = [];
  if (Array.isArray(raw.refAssets)) {
    for (const a of raw.refAssets) {
      if (!a || typeof a !== "object") continue;
      const o = a as Record<string, unknown>;
      const itemId = str(o.itemId, 128);
      const packItem = itemId ? manifestByItemId.get(itemId) : undefined;
      const url = packItem?.downloadUrl || str(o.url, 800) || packItem?.sourceUrl || "";
      if (!url) continue;
      photoUrls.push({
        url,
        ...(str(o.pageTitle ?? o.caption, 140) ? { title: str(o.pageTitle ?? o.caption, 140) } : {}),
        ...(str(o.platform, 40) ? { platform: str(o.platform, 40) } : {}),
      });
    }
  }
  const facingRaw = num(raw.facing);
  const category = normalizeCategory(raw.category);
  const detox = normalizeDetoxFromContract(detail.detox ?? raw.detox, manifestByItemId, manifestByEvidenceId);
  const logistics = normalizeLogisticsFromContract(detail.logistics ?? raw.logistics);
  const planB = normalizePlanBFromContract(detail.planB ?? raw.planB, coords);
  return {
    name,
    ...(category ? { category } : {}),
    ...(str(raw.area, 80) ? { area: str(raw.area, 80) } : {}),
    coordinates: coords,
    window: HHMM.test(sHHMM) && HHMM.test(eHHMM) ? { startHHMM: sHHMM, endHHMM: eHHMM } : null,
    facing: facingRaw !== null && facingRaw >= 0 && facingRaw <= 360 ? (facingRaw === 360 ? 0 : Math.round(facingRaw)) : null,
    focal,
    settings: st
      ? {
          focalMm: num(st.focalMm),
          aperture: num(st.aperture),
          shutterS: num(st.shutterS),
          iso: num(st.iso),
        }
      : null,
    reason: str(raw.reason, 600) || detox?.verdict || "群研 v2 契约推荐地点",
    ...(str(detail.composition, 400) ? { composition: str(detail.composition, 400) } : {}),
    guidance: strList(detail.guidance, 6, 200),
    ...(outfit && str(outfit.notes, 300) ? { outfitNotes: str(outfit.notes, 300) } : {}),
    rules,
    ...(str(detail.fallback, 300) ? { fallback: str(detail.fallback, 300) } : {}),
    ...(detox ? { detox } : {}),
    ...(logistics ? { logistics } : {}),
    ...(planB ? { planB } : {}),
    photoUrls,
  };
}

/** 把 Swarm v2 的 ContractResult.data 直接投影成 ExploreSwarmBriefV2（零二次 LLM）。 */
export function extractBriefFromContractResult(input: {
  contractResult: ContractResult;
  runId: string;
  mode?: ExploreSwarmMode;
  manifest?: EvidencePackManifest | null;
  stopNamesById?: Map<string, string>;
  claimsTotal?: number;
  evidenceTotal?: number;
}): ExploreSwarmBriefV2 {
  const { contractResult } = input;
  const data =
    contractResult.data && typeof contractResult.data === "object" && !Array.isArray(contractResult.data)
      ? (contractResult.data as Record<string, unknown>)
      : {};
  const manifestByItemId = new Map<string, EvidencePackItem>();
  const manifestByEvidenceId = new Map<string, EvidencePackItem>();
  for (const item of input.manifest?.items ?? []) {
    manifestByItemId.set(item.itemId, item);
    if (item.evidenceId && !manifestByEvidenceId.has(item.evidenceId)) {
      manifestByEvidenceId.set(item.evidenceId, item);
    }
  }

  const isTargetMode =
    input.mode === "audit" ||
    input.mode === "supplement" ||
    (Array.isArray(data.targetResults) && !Array.isArray(data.spots));
  const resolvedMode: ExploreSwarmMode = input.mode ?? (isTargetMode ? "audit" : "discovery");

  if (!isTargetMode) {
    const rawSpots = Array.isArray(data.spots) ? data.spots : [];
    const spots: BriefSpotV2[] = [];
    for (const entry of rawSpots) {
      if (!entry || typeof entry !== "object") continue;
      const sp = spotFromContractEntry(
        entry as Record<string, unknown>,
        manifestByItemId,
        manifestByEvidenceId,
      );
      if (sp) spots.push(sp);
    }
    return {
      generatedAt: new Date().toISOString(),
      runId: input.runId,
      contractVersion: 2,
      mode: resolvedMode,
      packVersion: contractResult.version,
      bindingsCount: contractResult.bindings?.length ?? 0,
      gapCount: contractResult.gaps?.length ?? 0,
      claimsTotal: input.claimsTotal ?? contractResult.bindings?.length ?? 0,
      evidenceTotal: input.evidenceTotal ?? input.manifest?.items?.length ?? 0,
      takeaways: strList(data.takeaways, 6, 320),
      weatherAndRoute: str(data.weatherAndRoute, 1200),
      shootingTips: strList(data.shootingTips, 8, 300),
      spots,
      unknowns: strList(data.unknowns, 10, 260),
    };
  }

  const rawTargets = Array.isArray(data.targetResults) ? data.targetResults : [];
  const targetResults: BriefTargetResult[] = [];
  const replacementSpots: BriefSpotV2[] = [];
  for (const entry of rawTargets) {
    if (!entry || typeof entry !== "object") continue;
    const o = entry as Record<string, unknown>;
    const targetId = str(o.targetId, 128);
    if (!targetId) continue;
    const vRaw = str(o.verdict, 20);
    const verdict: BriefTargetResult["verdict"] =
      vRaw === "ok" || vRaw === "adjust" || vRaw === "replace" || vRaw === "risk" ? vRaw : "adjust";
    const patch = o.stopPatch && typeof o.stopPatch === "object" ? (o.stopPatch as Record<string, unknown>) : null;
    const patchDetail = patch?.detail && typeof patch.detail === "object" ? (patch.detail as Record<string, unknown>) : null;
    const detox = normalizeDetoxFromContract(
      o.detox ?? patchDetail?.detox,
      manifestByItemId,
      manifestByEvidenceId,
    );
    const logistics = normalizeLogisticsFromContract(o.logistics ?? patchDetail?.logistics);
    const planB = normalizePlanBFromContract(o.planB ?? patchDetail?.planB, null);
    const category = normalizeCategory(o.category ?? patch?.category);
    const patchFieldsSet = new Set<string>(
      patch ? Object.keys(patch).filter((k) => PATCHABLE_STOP_KEY_SET.has(k)) : [],
    );
    if (detox || logistics || planB) patchFieldsSet.add("detail");
    if (category) patchFieldsSet.add("category");
    const refAssets = Array.isArray(o.refAssets) ? o.refAssets : [];
    const repl =
      o.replacementSpot && typeof o.replacementSpot === "object"
        ? spotFromContractEntry(
            o.replacementSpot as Record<string, unknown>,
            manifestByItemId,
            manifestByEvidenceId,
          )
        : null;
    if (repl) replacementSpots.push(repl);
    targetResults.push({
      targetId,
      ...(input.stopNamesById?.get(targetId) ? { stopName: input.stopNamesById.get(targetId) } : {}),
      ...(category ? { category } : {}),
      verdict,
      findings: strList(o.findings, 8, 320),
      patchFields: [...patchFieldsSet],
      photoCount: refAssets.length,
      ...(repl ? { replacementName: repl.name } : {}),
      ...(detox ? { detox } : {}),
      ...(logistics ? { logistics } : {}),
      ...(planB ? { planB } : {}),
    });
  }

  const summary = str(data.summary, 1200);
  const takeaways: string[] = [];
  if (summary) takeaways.push(summary);
  for (const tr of targetResults) {
    if (tr.verdict === "risk" || tr.verdict === "replace") {
      const label = tr.stopName || tr.targetId;
      const head = tr.findings[0] || (tr.verdict === "replace" ? "建议替换" : "存在风险");
      takeaways.push(`【${label}】${head}`);
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    runId: input.runId,
    contractVersion: 2,
    mode: resolvedMode,
    packVersion: contractResult.version,
    bindingsCount: contractResult.bindings?.length ?? 0,
    gapCount: contractResult.gaps?.length ?? 0,
    claimsTotal: input.claimsTotal ?? contractResult.bindings?.length ?? 0,
    evidenceTotal: input.evidenceTotal ?? input.manifest?.items?.length ?? 0,
    takeaways: takeaways.slice(0, 6),
    weatherAndRoute: summary,
    shootingTips: [],
    spots: replacementSpots,
    unknowns: strList(data.unknowns, 10, 260),
    targetResults,
  };
}

// ---------- 零二次外网抓图：直接消费 ContractResult + Evidence Pack ----------

async function streamToBuffer(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c)));
}

function normalizeMimeForRef(mime: string | undefined): string | null {
  if (!mime) return null;
  const clean = mime.toLowerCase().split(";")[0]?.trim() ?? "";
  if (clean === "image/jpg") return "image/jpeg";
  return clean in REF_IMAGE_TYPES ? clean : null;
}

function inferPlatformFromUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host.includes("xiaohongshu") || host.includes("xhscdn")) return "小红书";
    if (host.includes("amap") || host.includes("autonavi")) return "高德地图";
    if (host.includes("flickr") || host.includes("staticflickr")) return "Flickr";
    if (host.includes("wikimedia") || host.includes("wikipedia")) return "Wikimedia";
    if (host.includes("mafengwo")) return "马蜂窝";
    if (host.includes("ctrip")) return "携程";
    if (host.includes("tuchong")) return "图虫";
    if (host.includes("zhihu")) return "知乎";
    return host.replace(/^www\./, "");
  } catch {
    return null;
  }
}

function extractGeoFromManifest(
  manifest: EvidencePackManifest | null,
  targetId: string | null,
): LngLat | null {
  if (!manifest) return null;
  for (const item of manifest.items) {
    if (item.kind !== "geo_point") continue;
    if (targetId && item.targetId !== targetId) continue;
    const wgs = (item.measurements as Record<string, unknown> | undefined)?.wgs84;
    const pt = validLngLat(wgs);
    if (pt) return pt;
  }
  return null;
}

function normalizeDetailFromContract(
  rawDetail: unknown,
  existing?: Stop["detail"],
  extras?: {
    manifestByItemId?: Map<string, EvidencePackItem>;
    manifestByEvidenceId?: Map<string, EvidencePackItem>;
    anchor?: LngLat | null;
    topDetox?: unknown;
    topLogistics?: unknown;
    topPlanB?: unknown;
  },
): NonNullable<Stop["detail"]> | undefined {
  const d =
    rawDetail && typeof rawDetail === "object" && !Array.isArray(rawDetail)
      ? (rawDetail as Record<string, unknown>)
      : {};
  const merged: NonNullable<Stop["detail"]> = { ...(existing ?? {}) };
  const comp = str(d.composition, 400);
  if (comp) merged.composition = comp;
  const guidance = strList(d.guidance, 6, 200);
  if (guidance.length) merged.guidance = guidance;
  if (d.settings && typeof d.settings === "object") {
    const s = d.settings as Record<string, unknown>;
    const settings: ShotSettings = {
      focalMm: num(s.focalMm),
      aperture: num(s.aperture),
      shutterS: num(s.shutterS),
      iso: num(s.iso),
    };
    if (settings.focalMm || settings.aperture || settings.shutterS || settings.iso) {
      merged.settings = settings;
    }
  }
  if (d.outfit && typeof d.outfit === "object") {
    const o = d.outfit as Record<string, unknown>;
    const palette = strList(o.palette, 6, 60);
    const notes = str(o.notes, 300);
    if (palette.length || notes) {
      merged.outfit = {
        ...(merged.outfit ?? {}),
        ...(palette.length ? { palette } : {}),
        ...(notes ? { notes } : {}),
      };
    }
  }
  if (Array.isArray(d.rules) && d.rules.length) {
    const rules = d.rules
      .map((r) => {
        if (!r || typeof r !== "object") return null;
        const o = r as Record<string, unknown>;
        const text = str(o.text, 300);
        if (!text) return null;
        const sName = str(o.sourceName, 100);
        const sUrl = str(o.sourceUrl, 800);
        return {
          text,
          ...(sName || sUrl
            ? {
                source: {
                  name: sName || "群研 v2 核实",
                  ...(sUrl && /^https?:\/\//i.test(sUrl) ? { url: sUrl } : {}),
                },
              }
            : {}),
        };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x))
      .slice(0, 8);
    if (rules.length) merged.rules = rules;
  }
  const fb = str(d.fallback, 300);
  if (fb) merged.fallback = fb;
  const detox = normalizeDetoxFromContract(
    extras?.topDetox ?? d.detox,
    extras?.manifestByItemId ?? new Map(),
    extras?.manifestByEvidenceId ?? new Map(),
  );
  if (detox) merged.detox = detox;
  const logistics = normalizeLogisticsFromContract(extras?.topLogistics ?? d.logistics);
  if (logistics) merged.logistics = { ...(merged.logistics ?? {}), ...logistics };
  const planB = normalizePlanBFromContract(extras?.topPlanB ?? d.planB, extras?.anchor ?? null);
  if (planB?.length) merged.planB = planB;
  return Object.keys(merged).length ? merged : undefined;
}

export type PackManifestLoader = (key: PackKey) => Promise<EvidencePackManifest>;
export type PackItemOpener = (
  key: PackKey,
  itemId: string,
) => Promise<{ body: ReadableStream<Uint8Array>; mime: string; bytes: number; sha256: string }>;

/**
 * 消费 Swarm v2 ContractResult + 本机 Evidence Pack 写入探索计划：
 * - discovery → stop.add（支持 replaceExisting）；
 * - audit / supplement → stop.update（严格按 PATCHABLE_STOP_KEYS 过滤 + 合并 detail 与 refs），
 *   若有 replacementSpot 则作为候选点追加（不静默删用户已确认机位）；
 * - 图片字节全部直接从本机 Evidence Pack（readManifest + openPackItem）写入 addWebRef，零外网二次下载。
 */
export async function applyContractResultToExplorePlan(input: {
  db: Database;
  storage?: ExploreStorage;
  account: string;
  dossierId: string;
  runId: string;
  contractResult: ContractResult;
  mode?: ExploreSwarmMode;
  replaceExisting?: boolean;
  loadManifest?: PackManifestLoader;
  openItem?: PackItemOpener;
}): Promise<{
  outcome: OpsOutcome;
  addedSpots: number;
  updatedSpots: number;
  photosSaved: number;
  sourceOnlyRefs: number;
}> {
  const data =
    input.contractResult.data &&
    typeof input.contractResult.data === "object" &&
    !Array.isArray(input.contractResult.data)
      ? (input.contractResult.data as Record<string, unknown>)
      : null;
  if (!data) {
    throw new ApiFailure("CONTRACT_RESULT_EMPTY", 409, "群研 v2 交付结果里没有结构化数据可落图。");
  }

  const bundle = await input.db.withAccount(input.account, (client) =>
    readPlan(client, input.account, input.dossierId),
  );
  const plan = bundle.plan;
  const tz = plan.destination?.timezone ?? "Asia/Shanghai";
  const defaultDay = plan.days[0] ?? new Date().toISOString().slice(0, 10);
  const packKey: PackKey = {
    account: input.account,
    runId: input.runId,
    version: input.contractResult.version,
  };

  const manifestLoader = input.loadManifest ?? readManifest;
  const itemOpener = input.openItem ?? openPackItem;
  const manifest = await manifestLoader(packKey).catch(() => null);
  const itemById = new Map<string, EvidencePackItem>();
  const itemByEvidenceId = new Map<string, EvidencePackItem>();
  for (const item of manifest?.items ?? []) {
    itemById.set(item.itemId, item);
    if (item.evidenceId && !itemByEvidenceId.has(item.evidenceId)) {
      itemByEvidenceId.set(item.evidenceId, item);
    }
  }

  type ReadyRef = {
    pageUrl: string;
    pageTitle: string;
    author: string | null;
    platform: string | null;
    takenAt: string | null;
    kind: "same-spot" | "style";
    image: { bytes: Buffer; mime: string } | null;
  };

  /** 从本机 Evidence Pack 读取原图字节（零外网 HTTP）。 */
  const readPackRefsFor = async (
    rawRefAssets: unknown,
    targetId: string | null,
    fallbackTitle: string,
  ): Promise<ReadyRef[]> => {
    const out: ReadyRef[] = [];
    const seenItemIds = new Set<string>();
    const assets = Array.isArray(rawRefAssets) ? rawRefAssets : [];

    const loadPackImage = async (
      packItem: EvidencePackItem,
      meta?: Record<string, unknown>,
    ): Promise<ReadyRef | null> => {
      if (seenItemIds.has(packItem.itemId)) return null;
      seenItemIds.add(packItem.itemId);
      let image: { bytes: Buffer; mime: string } | null = null;
      if (packItem.kind === "high_res_image") {
        try {
          const opened = await itemOpener(packKey, packItem.itemId);
          const mime = normalizeMimeForRef(opened.mime) ?? normalizeMimeForRef(packItem.mime);
          if (mime) {
            const bytes = await streamToBuffer(opened.body);
            if (bytes.length > 0) image = { bytes, mime };
          } else {
            await opened.body.cancel().catch(() => undefined);
          }
        } catch {
          image = null;
        }
      }
      const pageUrl =
        packItem.landingUrl ||
        packItem.finalUrl ||
        packItem.sourceUrl ||
        str(meta?.url, 800) ||
        packItem.downloadUrl;
      return {
        pageUrl,
        pageTitle: str(meta?.pageTitle ?? meta?.caption, 180) || fallbackTitle,
        author: str(meta?.author, 100) || null,
        platform: str(meta?.platform, 60) || inferPlatformFromUrl(pageUrl),
        takenAt: packItem.publishedAt ?? packItem.fetchedAt ?? null,
        kind: meta?.kind === "style" ? "style" : "same-spot",
        image,
      };
    };

    for (const raw of assets.slice(0, 6)) {
      if (!raw || typeof raw !== "object") continue;
      const meta = raw as Record<string, unknown>;
      const itemId = str(meta.itemId, 128);
      const evidenceId = str(meta.evidenceId, 128);
      const packItem =
        (itemId ? itemById.get(itemId) : undefined) ??
        (evidenceId ? itemByEvidenceId.get(evidenceId) : undefined);
      if (packItem) {
        const ready = await loadPackImage(packItem, meta);
        if (ready) out.push(ready);
      } else if (str(meta.url, 800)) {
        // 找不到本地包条目时只留来源卡，绝不发起二次外网下载。
        out.push({
          pageUrl: str(meta.url, 800),
          pageTitle: str(meta.pageTitle ?? meta.caption, 180) || fallbackTitle,
          author: str(meta.author, 100) || null,
          platform: str(meta.platform, 60) || inferPlatformFromUrl(str(meta.url, 800)),
          takenAt: null,
          kind: meta.kind === "style" ? "style" : "same-spot",
          image: null,
        });
      }
    }

    // 若 deliverySchema 没写 refAssets，但 Evidence Pack 里已有该 targetId 对应的 high_res_image，自动带上最多 2 张本机原图。
    if (!out.some((r) => r.image) && targetId && manifest) {
      for (const item of manifest.items) {
        if (item.kind !== "high_res_image" || item.targetId !== targetId) continue;
        const ready = await loadPackImage(item);
        if (ready) out.push(ready);
        if (out.filter((r) => r.image).length >= 2) break;
      }
    }
    return out;
  };

  const isTargetMode =
    input.mode === "audit" ||
    input.mode === "supplement" ||
    (Array.isArray(data.targetResults) && !Array.isArray(data.spots));

  let addedSpots = 0;
  let updatedSpots = 0;
  let photosSaved = 0;
  let sourceOnlyRefs = 0;

  if (!isTargetMode) {
    const rawSpots = Array.isArray(data.spots) ? data.spots : [];
    if (!rawSpots.length) {
      throw new ApiFailure("BRIEF_EMPTY", 409, "群研 v2 交付结果里还没有可落图的机位。");
    }

    // 事务外读取所有本机 Evidence Pack 字节
    const preparedSpots = await Promise.all(
      rawSpots.slice(0, 8).map(async (rawEntry) => {
        const s = rawEntry as Record<string, unknown>;
        const name = str(s.name, 120);
        if (!name) return null;
        const tempId = str(s.tempId, 64) || null;
        const geom = s.geometry && typeof s.geometry === "object" ? (s.geometry as Record<string, unknown>) : null;
        const coords =
          validLngLat(geom?.coordinates ?? s.coordinates) ??
          extractGeoFromManifest(manifest, tempId) ??
          plan.destination?.center ??
          null;
        if (!coords) return null;
        const refs = await readPackRefsFor(s.refAssets, tempId, name);
        return { raw: s, name, coords, refs };
      }),
    );

    const validSpots = preparedSpots.filter((x): x is NonNullable<typeof x> => Boolean(x));
    if (!validSpots.length) {
      throw new ApiFailure("BRIEF_EMPTY", 409, "群研 v2 交付结果里缺少带有效坐标的机位。");
    }

    const ops: Op[] = [];
    if (input.replaceExisting) {
      for (const old of plan.stops) {
        ops.push({ op: "stop.remove", id: old.id });
      }
    }

    const outcome = await input.db.withAccount(input.account, async (client) => {
      for (const item of validSpots) {
        const refIds: string[] = [];
        for (const fr of item.refs) {
          if (!fr.image && refIds.length >= 2) continue;
          const saved = await addWebRef(client, input.storage, {
            account: input.account,
            dossier: input.dossierId,
            kind: fr.kind,
            pageUrl: fr.pageUrl,
            pageTitle: fr.pageTitle,
            author: fr.author,
            platform: fr.platform,
            takenAt: fr.takenAt,
            image: fr.image,
          });
          refIds.push(saved.id);
          if (saved.image) photosSaved += 1;
          else sourceOnlyRefs += 1;
        }
        const raw = item.raw;
        const stopDay = DAY_RE.test(str(raw.day, 20)) ? str(raw.day, 20) : defaultDay;
        const kind: Stop["kind"] =
          raw.kind === "area" || raw.kind === "waypoint" ? raw.kind : "spot";
        const facingRaw = num(raw.facing);
        const focal = Array.isArray(raw.focal)
          ? raw.focal.map(num).filter((n): n is number => n !== null && n >= 8 && n <= 1200).slice(0, 6)
          : [];
        const travelMode = normalizeTravelMode(raw.travelMode);
        const category = normalizeCategory(raw.category);
        const detail = normalizeDetailFromContract(raw.detail, undefined, {
          manifestByItemId: itemById,
          manifestByEvidenceId: itemByEvidenceId,
          anchor: item.coords,
          topDetox: raw.detox,
          topLogistics: raw.logistics,
          topPlanB: raw.planB,
        });
        const win = normalizeWindowForStop(raw.window, stopDay, tz);

        ops.push({
          op: "stop.add",
          stop: {
            name: item.name,
            kind: kind === "area" ? "spot" : kind,
            ...(category ? { category } : {}),
            state: "candidate",
            geometry: { type: "Point", coordinates: item.coords },
            day: stopDay,
            window: win,
            reason: str(raw.reason, 600) || detail?.detox?.verdict || "群研 v2 推荐地点",
            ...(facingRaw !== null && facingRaw >= 0 && facingRaw <= 360 ? { facing: facingRaw } : {}),
            ...(focal.length ? { focal } : {}),
            ...(travelMode ? { travelMode } : {}),
            ...(detail ? { detail } : {}),
            refs: refIds,
          },
        });
        addedSpots += 1;
      }
      return applyOps(client, input.account, input.dossierId, { ops, actor: "page" });
    });

    return { outcome, addedSpots, updatedSpots: 0, photosSaved, sourceOnlyRefs };
  }

  // ---------- audit / supplement 模式：按 targetId 逐点打 stopPatch + 绑定本机 Evidence Pack 图 ----------
  const rawTargets = Array.isArray(data.targetResults) ? data.targetResults : [];
  if (!rawTargets.length) {
    throw new ApiFailure("BRIEF_EMPTY", 409, "群研 v2 交付结果里没有逐点体检或补齐条目。");
  }
  const stopById = new Map(plan.stops.map((s) => [s.id, s]));

  const preparedTargets = await Promise.all(
    rawTargets.map(async (rawEntry) => {
      if (!rawEntry || typeof rawEntry !== "object") return null;
      const o = rawEntry as Record<string, unknown>;
      const targetId = str(o.targetId, 128);
      const stop = stopById.get(targetId);
      const refs = stop ? await readPackRefsFor(o.refAssets, targetId, stop.name) : [];
      const replRaw =
        o.replacementSpot && typeof o.replacementSpot === "object"
          ? (o.replacementSpot as Record<string, unknown>)
          : null;
      const replName = replRaw ? str(replRaw.name, 120) : "";
      const replGeom =
        replRaw?.geometry && typeof replRaw.geometry === "object"
          ? (replRaw.geometry as Record<string, unknown>)
          : null;
      const replCoords = replRaw
        ? validLngLat(replGeom?.coordinates ?? replRaw.coordinates)
        : null;
      const replRefs =
        replRaw && replName && replCoords
          ? await readPackRefsFor(replRaw.refAssets, str(replRaw.tempId, 64) || null, replName)
          : [];
      return {
        targetId,
        stop: stop ?? null,
        topCategory: normalizeCategory(o.category),
        topDetox: o.detox,
        topLogistics: o.logistics,
        topPlanB: o.planB,
        rawPatch: o.stopPatch && typeof o.stopPatch === "object" ? (o.stopPatch as Record<string, unknown>) : null,
        findings: strList(o.findings, 6, 260),
        refs,
        replacement: replRaw && replName && replCoords ? { raw: replRaw, name: replName, coords: replCoords, refs: replRefs } : null,
      };
    }),
  );

  const ops: Op[] = [];
  const outcome = await input.db.withAccount(input.account, async (client) => {
    for (const item of preparedTargets) {
      if (!item) continue;
      if (item.stop) {
        const stop = item.stop;
        const newRefIds: string[] = [];
        for (const fr of item.refs) {
          if (!fr.image && newRefIds.length >= 2) continue;
          const saved = await addWebRef(client, input.storage, {
            account: input.account,
            dossier: input.dossierId,
            kind: fr.kind,
            stopId: stop.id,
            pageUrl: fr.pageUrl,
            pageTitle: fr.pageTitle,
            author: fr.author,
            platform: fr.platform,
            takenAt: fr.takenAt,
            image: fr.image,
          });
          newRefIds.push(saved.id);
          if (saved.image) photosSaved += 1;
          else sourceOnlyRefs += 1;
        }

        const patch: Record<string, unknown> = {};
        if (item.topCategory) patch.category = item.topCategory;
        if (item.rawPatch) {
          for (const [key, val] of Object.entries(item.rawPatch)) {
            if (val === undefined || !PATCHABLE_STOP_KEY_SET.has(key)) continue;
            if (key === "name") {
              const nm = str(val, 120);
              if (nm) patch.name = nm;
            } else if (key === "category") {
              const cat = normalizeCategory(val);
              if (cat) patch.category = cat;
            } else if (key === "geometry" && val && typeof val === "object") {
              const g = val as Record<string, unknown>;
              const pt = validLngLat(g.coordinates);
              if (pt && stop.kind !== "area") patch.geometry = { type: "Point", coordinates: pt };
            } else if (key === "day") {
              const dy = str(val, 20);
              if (DAY_RE.test(dy)) patch.day = dy;
            } else if (key === "window") {
              if (val === null) patch.window = null;
              else {
                const win = normalizeWindowForStop(
                  val,
                  typeof patch.day === "string" ? patch.day : stop.day,
                  tz,
                );
                if (win) patch.window = win;
              }
            } else if (key === "reason") {
              const rs = str(val, 600);
              if (rs) patch.reason = rs;
            } else if (key === "facing") {
              if (val === null) patch.facing = null;
              else {
                const f = num(val);
                if (f !== null && f >= 0 && f <= 360) patch.facing = f;
              }
            } else if (key === "focal" && Array.isArray(val)) {
              const fc = val.map(num).filter((n): n is number => n !== null && n >= 8 && n <= 1200).slice(0, 6);
              if (fc.length) patch.focal = fc;
            } else if (key === "travelMode") {
              const tm = normalizeTravelMode(val);
              if (tm) patch.travelMode = tm;
            }
          }
        }
        const mergedDetail = normalizeDetailFromContract(item.rawPatch?.detail, stop.detail, {
          manifestByItemId: itemById,
          manifestByEvidenceId: itemByEvidenceId,
          anchor: stopPointOf(stop),
          topDetox: item.topDetox,
          topLogistics: item.topLogistics,
          topPlanB: item.topPlanB,
        });
        if (
          mergedDetail &&
          (item.rawPatch?.detail || item.topDetox || item.topLogistics || item.topPlanB)
        ) {
          patch.detail = mergedDetail;
        }
        if (newRefIds.length) {
          patch.refs = [...new Set([...(stop.refs ?? []), ...newRefIds])];
        }
        if (Object.keys(patch).length > 0) {
          ops.push({ op: "stop.update", id: stop.id, patch: patch as any });
          updatedSpots += 1;
        }
      }

      if (item.replacement) {
        const repl = item.replacement;
        const replRefIds: string[] = [];
        for (const fr of repl.refs) {
          if (!fr.image && replRefIds.length >= 2) continue;
          const saved = await addWebRef(client, input.storage, {
            account: input.account,
            dossier: input.dossierId,
            kind: fr.kind,
            pageUrl: fr.pageUrl,
            pageTitle: fr.pageTitle,
            author: fr.author,
            platform: fr.platform,
            takenAt: fr.takenAt,
            image: fr.image,
          });
          replRefIds.push(saved.id);
          if (saved.image) photosSaved += 1;
          else sourceOnlyRefs += 1;
        }
        const stopDay = DAY_RE.test(str(repl.raw.day, 20))
          ? str(repl.raw.day, 20)
          : item.stop?.day ?? defaultDay;
        const facingRaw = num(repl.raw.facing);
        const focal = Array.isArray(repl.raw.focal)
          ? repl.raw.focal.map(num).filter((n): n is number => n !== null && n >= 8 && n <= 1200).slice(0, 6)
          : [];
        const travelMode = normalizeTravelMode(repl.raw.travelMode);
        const replCategory = normalizeCategory(repl.raw.category);
        const detail = normalizeDetailFromContract(repl.raw.detail, undefined, {
          manifestByItemId: itemById,
          manifestByEvidenceId: itemByEvidenceId,
          anchor: repl.coords,
          topDetox: repl.raw.detox,
          topLogistics: repl.raw.logistics,
          topPlanB: repl.raw.planB,
        });
        const win = normalizeWindowForStop(repl.raw.window, stopDay, tz);
        ops.push({
          op: "stop.add",
          stop: {
            name: repl.name,
            kind: "spot",
            ...(replCategory ? { category: replCategory } : {}),
            state: "candidate",
            geometry: { type: "Point", coordinates: repl.coords },
            day: stopDay,
            window: win,
            reason:
              str(repl.raw.reason, 600) ||
              (item.stop ? `替代「${item.stop.name}」的备选点` : "群研 v2 备选点"),
            ...(facingRaw !== null && facingRaw >= 0 && facingRaw <= 360 ? { facing: facingRaw } : {}),
            ...(focal.length ? { focal } : {}),
            ...(travelMode ? { travelMode } : {}),
            ...(detail ? { detail } : {}),
            refs: replRefIds,
          },
        });
        addedSpots += 1;
      }
    }

    if (!ops.length) {
      throw new ApiFailure("PATCH_EMPTY", 409, "群研体检结果没有需要改写的字段或新增图片（现有停留点均已满足要求）。");
    }

    return applyOps(client, input.account, input.dossierId, { ops, actor: "page" });
  });

  return { outcome, addedSpots, updatedSpots, photosSaved, sourceOnlyRefs };
}
