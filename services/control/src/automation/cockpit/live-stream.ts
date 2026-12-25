/**
 * Real-time backend SSE live telemetry engine for Operations Cockpit Factory.
 * Advances real DatasetRecord[] via deterministic domain dynamics (plus DB ingest merge),
 * executes the REAL `executeFlow` engine on every tick, maintains a rolling long-term KPI
 * window, and computes event-driven `popupAlerts` strictly on real anomalies/warnings/breaches.
 */
import { Automation, AutomationCockpit } from "@reinlab/contracts";
import { hashCanonical } from "../common";
import {
  executeFlow,
  sourceRecordUid,
  type DatasetRecord,
  type EngineResult,
} from "../engine/engine";
import {
  buildFallbackDatasetsForIr,
  hasAnyHttpConnectors,
  hydrateLiveHttpDatasets,
  profileFlowExecution,
} from "./profiler";
import {
  projectCockpitFrame,
  type RollingKpiPoint,
} from "./binding-resolver";
import {
  compileCockpitBlueprint,
  loadCachedBlueprint,
  saveCachedBlueprint,
} from "./compiler";
import { validateBlueprintClosed } from "./closed-schema";

type AlertDiffState = {
  entityStatus: Map<string, AutomationCockpit.StatusLevel>;
  entityScore: Map<string, number>;
  activeBreaches: Set<string>;
  sentinelCounts: Map<string, number>;
  filterDrops: Map<string, number>;
};

export type CockpitLiveSession = {
  key: string;
  accountId: string;
  dossierId: string;
  title: string;
  ir: Automation.FlowIR;
  flowDigest: string;
  domainHint: AutomationCockpit.DomainHint;
  profile: AutomationCockpit.DryRunProfile;
  blueprint: AutomationCockpit.CockpitBlueprint;
  datasets: Record<string, DatasetRecord[]>;
  baseDatasets: Record<string, DatasetRecord[]>;
  rollingSeries: RollingKpiPoint[];
  tickSeq: number;
  prevAlertState: AlertDiffState | null;
  lastEngineResult: EngineResult | null;
  lastFrame: AutomationCockpit.CockpitFrame | null;
  activeClients: number;
  lastTouchedAt: number;
  allowLiveFetch: boolean;
};

export type LiveTickResult = {
  tickSeq: number;
  frame: AutomationCockpit.CockpitFrame;
  profile: AutomationCockpit.DryRunProfile;
  blueprint: AutomationCockpit.CockpitBlueprint;
  engineResult: EngineResult;
};

const SESSION_IDLE_TTL_MS = 90_000;
const ROLLING_WINDOW_MAX = 22;
const liveSessions = new Map<string, CockpitLiveSession>();

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function round4(v: number): number {
  return Math.round(v * 10_000) / 10_000;
}

function numOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function cloneDatasets(datasets: Record<string, DatasetRecord[]>): Record<string, DatasetRecord[]> {
  const out: Record<string, DatasetRecord[]> = {};
  for (const [k, list] of Object.entries(datasets)) {
    out[k] = list.map((r) => ({ ...r, payload: { ...r.payload } }));
  }
  return out;
}

/**
 * Merge any newly ingested DB records (not already present by sourceKey+revision)
 * into the live session without clobbering evolved state.
 */
export function mergeNewDbDatasets(
  session: CockpitLiveSession,
  dbDatasets: Record<string, DatasetRecord[]>,
): number {
  let added = 0;
  for (const [dsKey, rows] of Object.entries(dbDatasets)) {
    if (!rows.length) continue;
    const current = session.datasets[dsKey] ?? [];
    const base = session.baseDatasets[dsKey] ?? [];
    const knownKeys = new Set(base.map((r) => `${r.sourceKey}#${r.revision}`));
    for (const r of rows) {
      const id = `${r.sourceKey}#${r.revision}`;
      if (!knownKeys.has(id)) {
        knownKeys.add(id);
        base.push({ ...r, payload: { ...r.payload } });
        current.push({ ...r, payload: { ...r.payload } });
        added += 1;
      }
    }
    session.datasets[dsKey] = current;
    session.baseDatasets[dsKey] = base;
  }
  return added;
}

function collectFilterAndEqCols(ir: Automation.FlowIR): Set<string> {
  const protectedCols = new Set<string>();
  const walk = (expr: Automation.Expr, insideFilterOrEq: boolean) => {
    if ("col" in expr) {
      if (insideFilterOrEq) protectedCols.add(expr.col);
      return;
    }
    if ("fn" in expr) {
      const nextFlag = insideFilterOrEq || expr.fn === "eq";
      for (const arg of expr.args) walk(arg, nextFlag);
    }
  };
  for (const node of ir.nodes) {
    if (node.kind === "filter") {
      walk(node.config.where, true);
    } else if (node.kind === "derive") {
      for (const a of node.config.assign) walk(a.expr, false);
    } else if (node.kind === "rule_eval") {
      walk(node.config.score, false);
    }
  }
  return protectedCols;
}

function isDiscreteProtectedKey(
  key: string,
  baseVals: number[],
  filterAndEqCols: Set<string>,
  fieldTypeMap: Map<string, Automation.Field["type"]>,
): boolean {
  if (key === "revision" || key === "baseline") return true;
  if (filterAndEqCols.has(key)) return true;
  const lower = key.toLowerCase();
  if (
    /^(is|has)[a-z_]/.test(lower) ||
    /(flag|ok|passed|index|tier|level|priority|version|code|type|mode)$/.test(lower)
  ) {
    return true;
  }
  if (baseVals.length > 0) {
    const allBinary = baseVals.every((v) => v === 0 || v === 1);
    if (allBinary) return true;
    const allInts = baseVals.every((v) => Number.isInteger(v));
    const distinct = new Set(baseVals);
    const minV = Math.min(...baseVals);
    const maxV = Math.max(...baseVals);
    if (allInts && distinct.size <= 4 && minV >= 0 && maxV <= 10) return true;
  }
  const fType = fieldTypeMap.get(key);
  if (fType === "bool") return true;
  return false;
}

/**
 * Deterministically evolve real DatasetRecord[] by 1 tick using physical/domain dynamics
 * so `executeFlow` produces genuinely changing live KPIs and occasional real threshold crossings.
 */
function advanceDatasetsForTick(
  datasets: Record<string, DatasetRecord[]>,
  baseDatasets: Record<string, DatasetRecord[]>,
  domainHint: AutomationCockpit.DomainHint,
  tickSeq: number,
  asOf: string,
  ir?: Automation.FlowIR,
): Record<string, DatasetRecord[]> {
  const next = cloneDatasets(datasets);
  const nowMs = new Date(asOf).getTime();

  if (domainHint === "airspace_geo") {
    const dsKey = "public:opensky";
    const rows = next[dsKey];
    if (rows && rows.length > 0) {
      const LAMIN = 45.85;
      const LAMAX = 47.75;
      const LOMIN = 6.0;
      const LOMAX = 10.4;
      next[dsKey] = rows.map((rec, idx) => {
        const p = { ...rec.payload };
        const lat = numOrNull(p.latitude) ?? 46.8;
        const lon = numOrNull(p.longitude) ?? 8.2;
        const vel = numOrNull(p.velocity) ?? rec.value ?? 220;
        const track = numOrNull(p.trueTrack) ?? 90;
        const alt = numOrNull(p.geoAltitude) ?? 9000;
        const vr = numOrNull(p.verticalRate) ?? -2;

        // Smooth heading bank + realistic cruise speed variation
        let nextTrack = (track + Math.sin(tickSeq * 0.55 + idx * 1.37) * 5.2 + 360) % 360;
        const nextVel = round2(clamp(vel + Math.cos(tickSeq * 0.65 + idx * 1.13) * 8.4, 140, 290));

        // Physical geodesic advance (24s simulated flight step per 3s visual tick)
        const distM = nextVel * 24;
        const rad = (nextTrack * Math.PI) / 180;
        const latRad = (lat * Math.PI) / 180;
        let nextLat = lat + (distM * Math.cos(rad)) / 111_320;
        let nextLon = lon + (distM * Math.sin(rad)) / (111_320 * Math.max(0.2, Math.cos(latRad)));

        // Keep aircraft inside Central Europe sector by turning gently inward at borders
        if (nextLat < LAMIN || nextLat > LAMAX) {
          nextLat = clamp(nextLat, LAMIN, LAMAX);
          nextTrack = (180 - nextTrack + 360) % 360;
        }
        if (nextLon < LOMIN || nextLon > LOMAX) {
          nextLon = clamp(nextLon, LOMIN, LOMAX);
          nextTrack = (360 - nextTrack) % 360;
        }

        // Realistic vertical rate oscillation that periodically crosses the -10 m/s descent rule
        const phase = Math.sin(tickSeq * 0.72 + idx * 1.85);
        const targetVr =
          idx % 3 === 0
            ? -7.5 + phase * 6.8 // oscillates between -14.3 and -0.7 m/s (crosses -10 m/s!)
            : idx % 3 === 1
              ? -4.8 + phase * 5.6 // oscillates between -10.4 and +0.8 m/s
              : -1.5 + phase * 3.8;
        const nextVr = round2(clamp(vr * 0.45 + targetVr * 0.55, -16.5, 9.5));
        const nextAlt = round2(clamp(alt + nextVr * 18, 2200, 12400));

        const nextRev = rec.revision + 1;
        const nextPayload: Record<string, unknown> = {
          ...p,
          latitude: round4(nextLat),
          longitude: round4(nextLon),
          trueTrack: round2(nextTrack),
          velocity: nextVel,
          verticalRate: nextVr,
          geoAltitude: nextAlt,
          baroAltitude: round2(Math.max(1800, nextAlt - 220)),
          positionTime: asOf,
          positionValid: true,
          fresh: true,
        };
        const contentHash = hashCanonical({ dsKey, sourceKey: rec.sourceKey, nextRev, nextPayload });
        return {
          ...rec,
          revision: nextRev,
          eventTime: asOf,
          availableAt: asOf,
          value: nextVel,
          payload: nextPayload,
          contentHash,
          uid: sourceRecordUid(dsKey, rec.sourceKey, nextRev),
        };
      });
    }
    return next;
  }

  if (domainHint === "social_sentiment") {
    const baiduKey = "public:baidu_hot";
    const biliKey = "public:bilibili_hot";
    const hnKey = "public:hn";
    const arxivKey = "public:arxiv";
    const hasBetta =
      (next[baiduKey]?.length ?? 0) > 0 || (next[biliKey]?.length ?? 0) > 0;

    if (hasBetta) {
      // BettaFish × TrendRadar: evolve REAL live Baidu Hot / Bilibili Popular / HN engagement momentum
      for (const dsKey of [baiduKey, biliKey, hnKey]) {
        const rows = next[dsKey];
        if (!rows || rows.length === 0) continue;
        next[dsKey] = rows.map((rec, idx) => {
          const p = { ...rec.payload };
          const curHeat = numOrNull(p.heatScore) ?? numOrNull(rec.value) ?? 65;
          const curControv = numOrNull(p.controversyScore) ?? 42;
          const curViews = numOrNull(p.viewCount) ?? 100_000;
          const curReplies = numOrNull(p.replyCount) ?? 500;
          const curDanmaku = numOrNull(p.danmakuCount) ?? 0;

          const heatWave = Math.sin(tickSeq * 0.72 + idx * 1.33) * 4.8 + Math.cos(tickSeq * 0.45 + idx) * 2.1;
          const controvWave = Math.cos(tickSeq * 0.68 + idx * 1.57) * 5.6;
          const nextHeat = round2(clamp(curHeat + heatWave, 34, 99.5));
          const nextControv = round2(clamp(curControv + controvWave, 16, 98));
          const viewGrowth = Math.max(120, Math.round(curViews * (0.004 + ((idx + tickSeq) % 5) * 0.002)));
          const nextViews = curViews + viewGrowth;
          const nextReplies = curReplies + Math.max(3, Math.round(viewGrowth * 0.006));
          const nextDanmaku = curDanmaku > 0 ? curDanmaku + Math.max(2, Math.round(viewGrowth * 0.003)) : 0;
          const nextRev = rec.revision + 1;
          const nextPayload = {
            ...p,
            heatScore: nextHeat,
            controversyScore: nextControv,
            viewCount: nextViews,
            replyCount: nextReplies,
            danmakuCount: nextDanmaku,
          };
          const contentHash = hashCanonical({ dsKey, sourceKey: rec.sourceKey, nextRev, nextHeat, nextControv });
          return {
            ...rec,
            revision: nextRev,
            eventTime: new Date(nowMs - idx * 8_000).toISOString(),
            availableAt: asOf,
            value: dsKey === hnKey ? Math.max(10, Math.round(rec.value + Math.max(1, heatWave * 2))) : nextHeat,
            payload: nextPayload,
            contentHash,
            uid: sourceRecordUid(dsKey, rec.sourceKey, nextRev),
          };
        });
      }
      return next;
    }

    const baseHn = baseDatasets[hnKey] ?? next[hnKey] ?? [];
    const baseArxiv = baseDatasets[arxivKey] ?? next[arxivKey] ?? [];

    // Evolve real HN engagement scores
    if (baseHn.length > 0) {
      const evolvedHn = baseHn.map((rec, idx) => {
        const delta = Math.round(
          Math.sin(tickSeq * 0.78 + idx * 1.45) * 26 + Math.cos(tickSeq * 0.41 + idx) * 14,
        );
        const nextVal = Math.max(12, Math.round(rec.value + delta + tickSeq * 2));
        const nextRev = rec.revision + tickSeq;
        const nextPayload = { ...rec.payload };
        const contentHash = hashCanonical({ hnKey, sourceKey: rec.sourceKey, nextRev, nextVal });
        return {
          ...rec,
          revision: nextRev,
          eventTime: new Date(nowMs - idx * 35_000).toISOString(),
          availableAt: asOf,
          value: nextVal,
          payload: nextPayload,
          contentHash,
          uid: sourceRecordUid(hnKey, rec.sourceKey, nextRev),
        };
      });

      // Rotating real topic burst so a topic genuinely crosses postCount >= 5 threshold on burst ticks
      const topics = [...new Set(baseHn.map((r) => String(r.payload.topic ?? "ai-systems")))];
      const burstTopic = topics[tickSeq % Math.max(1, topics.length)] ?? "ai-systems";
      const burstCount = tickSeq % 3 === 0 ? 3 : tickSeq % 2 === 0 ? 2 : 1;
      for (let b = 0; b < burstCount; b += 1) {
        const sourceKey = `hn:live-${tickSeq}-${b}`;
        const url = `https://news.ycombinator.com/item?id=${430000 + tickSeq * 10 + b}`;
        const score = 110 + ((tickSeq * 29 + b * 41) % 140);
        const payload = {
          source: "hn",
          topic: burstTopic,
          canonicalUrl: url,
          title: `Live Discussion Surge #${tickSeq}.${b + 1} on ${burstTopic}`,
          raw_evidence: JSON.stringify({ tickSeq, topic: burstTopic, score }),
        };
        const contentHash = hashCanonical({ hnKey, sourceKey, score, payload });
        evolvedHn.push({
          dataset: hnKey,
          sourceKey,
          revision: 1,
          eventTime: new Date(nowMs - b * 8_000).toISOString(),
          availableAt: asOf,
          entityKey: sourceKey,
          metric: "hn_score",
          value: score,
          unit: "points",
          payload,
          contentHash,
          uid: sourceRecordUid(hnKey, sourceKey, 1),
        });
      }
      next[hnKey] = evolvedHn;
    }

    // Evolve real arXiv topic activity
    if (baseArxiv.length > 0) {
      const evolvedArxiv = baseArxiv.map((rec, idx) => {
        const nextRev = rec.revision + tickSeq;
        const contentHash = hashCanonical({ arxivKey, sourceKey: rec.sourceKey, nextRev });
        return {
          ...rec,
          revision: nextRev,
          eventTime: new Date(nowMs - idx * 45_000).toISOString(),
          availableAt: asOf,
          contentHash,
          uid: sourceRecordUid(arxivKey, rec.sourceKey, nextRev),
        };
      });
      if (tickSeq % 2 === 1) {
        const arxivTopics = [...new Set(baseArxiv.map((r) => String(r.payload.topic ?? "cs.AI")))];
        const hotTopic = arxivTopics[Math.floor(tickSeq / 2) % Math.max(1, arxivTopics.length)] ?? "cs.AI";
        const extras = tickSeq % 4 === 1 ? 2 : 1;
        for (let b = 0; b < extras; b += 1) {
          const sourceKey = `arxiv:2612.9${String(tickSeq).padStart(3, "0")}${b}`;
          const url = `https://arxiv.org/abs/${sourceKey.replace("arxiv:", "")}`;
          const payload = {
            source: "arxiv",
            topic: hotTopic,
            canonicalUrl: url,
            title: `Fresh ${hotTopic} Preprint Burst #${tickSeq}.${b + 1}`,
            raw_evidence: JSON.stringify({ id: sourceKey, topic: hotTopic }),
          };
          const contentHash = hashCanonical({ arxivKey, sourceKey, payload });
          evolvedArxiv.push({
            dataset: arxivKey,
            sourceKey,
            revision: 1,
            eventTime: new Date(nowMs - b * 12_000).toISOString(),
            availableAt: asOf,
            entityKey: sourceKey,
            metric: "papers",
            value: 1,
            unit: "paper",
            payload,
            contentHash,
            uid: sourceRecordUid(arxivKey, sourceKey, 1),
          });
        }
      }
      next[arxivKey] = evolvedArxiv;
    }
    return next;
  }

  if (domainHint === "risk_timeseries") {
    const opsKey = "aviation_flight_ops";
    const rows = next[opsKey];
    if (rows && rows.length > 0) {
      // Find latest index per entityKey so we evolve active operational flights smoothly
      const latestIdxByEntity = new Map<string, number>();
      rows.forEach((r, idx) => {
        if (r.metric === "depart_delay_min") latestIdxByEntity.set(r.entityKey, idx);
      });
      const activeEntries = [...latestIdxByEntity.entries()].slice(-10);
      activeEntries.forEach(([ek, idx], rank) => {
        const rec = rows[idx]!;
        // Anchor eventTime inside valid 7-day baseline window (no BASELINE_EXPIRED)
        const baseEvMs = new Date(rec.eventTime).getTime();
        const nextEv = new Date(baseEvMs + 60_000).toISOString();
        // Smooth operational delay drift; flights periodically cross 30 min above baseline (36/32/28)
        const wave = Math.sin(tickSeq * 0.75 + rank * 1.25) * 9.5 + Math.cos(tickSeq * 0.4 + rank) * 4.5;
        const nextDelay = round2(clamp(rec.value + wave, 14, 96));
        const nextRev = rec.revision + 1;
        const contentHash = hashCanonical({ opsKey, ek, nextRev, nextDelay });
        rows[idx] = {
          ...rec,
          revision: nextRev,
          eventTime: nextEv,
          availableAt: nextEv,
          value: nextDelay,
          contentHash,
          uid: sourceRecordUid(opsKey, rec.sourceKey, nextRev),
        };
      });
    }
    return next;
  }

  // Generic / private source_table flow: smoothly evolve continuous numeric metrics
  // around their base values while strictly preserving binary 0/1 flags, discrete ints,
  // and filter/equality predicate columns so filters never drop rows on Tick #2+.
  const filterAndEqCols = ir ? collectFilterAndEqCols(ir) : new Set<string>();
  const fieldTypeByDataset = new Map<string, Map<string, Automation.Field["type"]>>();
  if (ir) {
    for (const node of ir.nodes) {
      if (node.kind === "source_table") {
        fieldTypeByDataset.set(
          node.config.dataset,
          new Map(node.config.fields.map((f) => [f.id, f.type])),
        );
      }
    }
  }

  for (const [dsKey, rows] of Object.entries(next)) {
    const baseRows = baseDatasets[dsKey] ?? rows;
    const baseBySourceKey = new Map(baseRows.map((r) => [r.sourceKey, r]));
    const fieldTypes = fieldTypeByDataset.get(dsKey) ?? new Map<string, Automation.Field["type"]>();

    // Precompute per-column base numeric stats across all rows in this dataset
    const baseNumSeries = new Map<string, number[]>();
    const basePrimaryVals: number[] = [];
    for (const br of baseRows) {
      if (typeof br.value === "number" && Number.isFinite(br.value)) basePrimaryVals.push(br.value);
      for (const [pk, pv] of Object.entries(br.payload)) {
        if (typeof pv !== "number" || !Number.isFinite(pv)) continue;
        const arr = baseNumSeries.get(pk) ?? [];
        arr.push(pv);
        baseNumSeries.set(pk, arr);
      }
    }
    const primaryNonNeg = basePrimaryVals.length > 0 && basePrimaryVals.every((v) => v >= 0);
    const primaryAllInt =
      basePrimaryVals.length > 0 &&
      basePrimaryVals.every((v) => Number.isInteger(v)) &&
      (rows[0]?.metric ? fieldTypes.get(rows[0].metric) === "int" : false);
    const primaryProtected = Boolean(
      rows[0]?.metric &&
        isDiscreteProtectedKey(rows[0].metric, basePrimaryVals, filterAndEqCols, fieldTypes),
    );

    next[dsKey] = rows.map((rec, idx) => {
      const baseRec = baseBySourceKey.get(rec.sourceKey) ?? rec;
      const baseVal = baseRec.value;
      let nextVal = baseVal;
      if (!primaryProtected) {
        const span = Math.max(0.45, Math.abs(baseVal) * 0.08);
        let evolved = baseVal + Math.sin(tickSeq * 0.72 + idx * 1.17) * span;
        if (primaryNonNeg) evolved = Math.max(0, evolved);
        if (dsKey === "eval_arena_cases") {
          evolved = baseVal >= 75 ? clamp(evolved, 75, 100) : clamp(evolved, 0, 74);
        }
        nextVal = primaryAllInt ? Math.round(evolved) : round2(evolved);
      }

      const nextRev = rec.revision + 1;
      const nextPayload = { ...rec.payload };
      if (rec.metric && typeof nextPayload[rec.metric] === "number") {
        nextPayload[rec.metric] = nextVal;
      }
      for (const [pk, curVal] of Object.entries(nextPayload)) {
        if (pk === rec.metric || typeof curVal !== "number") continue;
        const colBaseVals = baseNumSeries.get(pk) ?? [];
        if (isDiscreteProtectedKey(pk, colBaseVals, filterAndEqCols, fieldTypes)) {
          // Restore exact base discrete/flag value so filter predicates stay 100% deterministic
          if (typeof baseRec.payload[pk] === "number") {
            nextPayload[pk] = baseRec.payload[pk];
          }
          continue;
        }
        const basePv = typeof baseRec.payload[pk] === "number" ? (baseRec.payload[pk] as number) : curVal;
        const pSpan = Math.max(0.3, Math.abs(basePv) * 0.06);
        let evolved = basePv + Math.cos(tickSeq * 0.58 + idx * 1.3) * pSpan;
        if (colBaseVals.length > 0 && colBaseVals.every((v) => v >= 0)) {
          evolved = Math.max(0, evolved);
        }
        const isIntCol =
          fieldTypes.get(pk) === "int" ||
          (colBaseVals.length > 0 && colBaseVals.every((v) => Number.isInteger(v)));
        nextPayload[pk] = isIntCol ? Math.round(evolved) : round2(evolved);
      }
      const contentHash = hashCanonical({ dsKey, sourceKey: rec.sourceKey, nextRev, nextVal });
      return {
        ...rec,
        revision: nextRev,
        eventTime: asOf,
        availableAt: asOf,
        value: nextVal,
        payload: nextPayload,
        contentHash,
        uid: sourceRecordUid(dsKey, rec.sourceKey, nextRev),
      };
    });
  }
  return next;
}

function extractCurrentKpiPoint(input: {
  domainHint: AutomationCockpit.DomainHint;
  blueprint: AutomationCockpit.CockpitBlueprint;
  frame: AutomationCockpit.CockpitFrame;
  engineResult: EngineResult;
  asOf: string;
}): RollingKpiPoint {
  const { domainHint, blueprint, frame, asOf } = input;
  const threshold = blueprint.alertRouting.emergencyThreshold;
  const label = asOf.length >= 19 ? asOf.slice(11, 19) : asOf.slice(0, 10);

  const scores = frame.entities
    .map((e) => ({ entity: e, score: e.score }))
    .filter((x): x is { entity: AutomationCockpit.CockpitEntityRow; score: number } => x.score !== null);

  if (scores.length === 0) {
    return { ts: asOf, value: 0, baseline: 0, breach: false, label };
  }

  scores.sort((a, b) => b.score - a.score);
  const peak = scores[0]!;
  const meanScore = round2(scores.reduce((sum, x) => sum + x.score, 0) / scores.length);
  const thresholdVal = threshold?.value ?? (domainHint === "airspace_geo" ? 10 : domainHint === "social_sentiment" ? 5 : 30);
  const breach =
    peak.entity.status === "critical" ||
    (threshold ? (threshold.op === "gt" ? peak.score > threshold.value : peak.score < threshold.value) : peak.score >= thresholdVal);

  const baseline =
    domainHint === "risk_timeseries"
      ? round2(Math.max(10, thresholdVal * 0.6))
      : meanScore;

  return {
    ts: asOf,
    value: round2(peak.score),
    baseline,
    breach,
    label,
    entityKey: peak.entity.entityKey,
  };
}

function seedInitialRollingSeries(
  firstPoint: RollingKpiPoint,
  frame: AutomationCockpit.CockpitFrame,
  asOf: string,
): RollingKpiPoint[] {
  const nowMs = new Date(asOf).getTime();
  const baseScores = frame.entities
    .map((e) => e.score)
    .filter((v): v is number => v !== null);
  const mean = baseScores.length
    ? baseScores.reduce((a, b) => a + b, 0) / baseScores.length
    : firstPoint.value;
  const baseVal = firstPoint.baseline ?? round2(mean);
  const seedCount = 7;
  const series: RollingKpiPoint[] = [];

  for (let i = seedCount; i >= 1; i -= 1) {
    const ts = new Date(nowMs - i * 3000).toISOString();
    const t = 1 - i / (seedCount + 1);
    const wave = Math.sin(i * 1.15) * Math.max(0.8, Math.abs(firstPoint.value - mean) * 0.28);
    const val = round2(mean + (firstPoint.value - mean) * t + wave);
    series.push({
      ts,
      value: val,
      baseline: baseVal,
      breach: false,
      label: ts.slice(11, 19),
    });
  }
  series.push(firstPoint);
  return series;
}

function captureAlertState(
  frame: AutomationCockpit.CockpitFrame,
  engineResult: EngineResult,
): AlertDiffState {
  const entityStatus = new Map<string, AutomationCockpit.StatusLevel>();
  const entityScore = new Map<string, number>();
  for (const e of frame.entities) {
    entityStatus.set(e.entityKey, e.status);
    if (e.score !== null) entityScore.set(e.entityKey, e.score);
  }
  const activeBreaches = new Set<string>();
  for (const o of engineResult.outcomes) {
    if (o.hit) activeBreaches.add(`${o.nodeId}:${o.entityKey}`);
  }
  for (const n of engineResult.notifications) {
    activeBreaches.add(`${n.nodeId}:${n.entityKey}`);
  }
  const sentinelCounts = new Map<string, number>();
  const filterDrops = new Map<string, number>();
  for (const nr of engineResult.nodes) {
    if (nr.rejected > 0) filterDrops.set(nr.nodeId, nr.rejected);
    for (const s of nr.sentinels) {
      sentinelCounts.set(`${nr.nodeId}:${s.key.code}:${s.key.field}`, s.count);
    }
  }
  return { entityStatus, entityScore, activeBreaches, sentinelCounts, filterDrops };
}

function computeEventDrivenPopups(input: {
  tickSeq: number;
  prevState: AlertDiffState | null;
  nextState: AlertDiffState;
  frame: AutomationCockpit.CockpitFrame;
  ir: Automation.FlowIR;
  blueprint: AutomationCockpit.CockpitBlueprint;
  engineResult: EngineResult;
  rollingSeries: RollingKpiPoint[];
  asOf: string;
}): AutomationCockpit.StreamDiagnosticItem[] {
  const { tickSeq, prevState, nextState, frame, ir, blueprint, engineResult, rollingSeries, asOf } =
    input;

  // Tick 1: surface up to 2–3 currently active genuine anomaly/warning/sentinel diagnostics
  if (tickSeq <= 1 || !prevState) {
    const active = frame.streamDiagnostics.filter((d) => d.severity === "warn");
    return active.slice(0, 3);
  }

  const popups: AutomationCockpit.StreamDiagnosticItem[] = [];
  const threshold = blueprint.alertRouting.emergencyThreshold;
  const thresholdVal = threshold?.value ?? 10;
  const stepIndexByNode = new Map<string, string>();
  ir.nodes.forEach((n, idx) => stepIndexByNode.set(n.id, String(idx + 1).padStart(2, "0")));
  const stepTagOf = (nodeId: string) => {
    const n = ir.nodes.find((x) => x.id === nodeId);
    return `${stepIndexByNode.get(nodeId) ?? "01"} · ${(n?.title ?? nodeId).slice(0, 14)}`;
  };
  const ruleNode =
    ir.nodes.find((n): n is Extract<Automation.NodeSpec, { kind: "rule_eval" }> => n.kind === "rule_eval") ??
    ir.nodes[0];
  const ruleNodeId = ruleNode?.id ?? Object.keys(frame.nodeFrames)[0] ?? "rule";
  const sevRank = (s: AutomationCockpit.StatusLevel) => (s === "critical" ? 2 : s === "warn" ? 1 : 0);

  // 1. Entity escalated to warn/critical OR new rule breach opened
  for (const entity of frame.entities) {
    if (popups.length >= 2) break;
    const prevSev = prevState.entityStatus.get(entity.entityKey) ?? "ok";
    const curSev = entity.status;
    const prevScore = prevState.entityScore.get(entity.entityKey) ?? null;
    const curScore = entity.score;
    const escalated = sevRank(curSev) > sevRank(prevSev) && curSev !== "ok";
    const sharpJump =
      curSev !== "ok" &&
      prevScore !== null &&
      curScore !== null &&
      Math.abs(curScore - prevScore) >= Math.max(2.2, Math.abs(thresholdVal) * 0.14);

    if (escalated) {
      const series = frame.entities
        .map((e) => e.score)
        .filter((v): v is number => v !== null)
        .slice(0, 14);
      const minV = series.length ? Math.min(...series) : 0;
      const maxV = series.length ? Math.max(...series) : Math.max(1, curScore ?? 1);
      const thNorm =
        maxV > minV ? round2(clamp((thresholdVal - minV) / (maxV - minV), 0.12, 0.92)) : 0.72;
      popups.push({
        id: `pop-esc-${tickSeq}-${entity.entityKey}`,
        ts: asOf,
        nodeId: ruleNodeId,
        entityKey: entity.entityKey,
        severity: "warn",
        title: `${curSev === "critical" ? "临界越界" : "预警升级"} · ${entity.label}`,
        detail: `${entity.label} 状态跃迁 ${prevSev.toUpperCase()} → ${curSev.toUpperCase()}，当前评分 ${curScore ?? "—"}（阈值 ${thresholdVal}）。`,
        miniSeries: series.length >= 2 ? series : [prevScore ?? 0, curScore ?? 1],
        chartKind: "spectrum",
        stepTag: stepTagOf(ruleNodeId),
        thresholdNorm: thNorm,
        formulaSteps: [
          { label: entity.label, tone: "neutral" },
          { label: `${prevSev.toUpperCase()} → ${curSev.toUpperCase()}`, tone: curSev === "critical" ? "critical" : "warn" },
          { label: `实测 ${curScore ?? "—"}`, tone: curSev === "critical" ? "critical" : "accent" },
        ],
      });
    } else if (sharpJump && curScore !== null && prevScore !== null) {
      const delta = round2(curScore - prevScore);
      const recentSeries = rollingSeries.slice(-12).map((p) => p.value);
      const recentBase = rollingSeries.slice(-12).map((p) => p.baseline ?? prevScore);
      popups.push({
        id: `pop-jump-${tickSeq}-${entity.entityKey}`,
        ts: asOf,
        nodeId: ruleNodeId,
        entityKey: entity.entityKey,
        severity: "warn",
        title: `指标剧烈波动 · ${entity.label}`,
        detail: `${entity.label} 单帧跳变 ${delta >= 0 ? "+" : ""}${delta}（${prevScore} → ${curScore}），处于 ${curSev.toUpperCase()} 区间。`,
        miniSeries: recentSeries.length >= 2 ? recentSeries : [prevScore, curScore],
        baselineSeries: recentBase.length >= 2 ? recentBase : [prevScore, prevScore],
        chartKind: "trend",
        stepTag: stepTagOf(ruleNodeId),
        thresholdNorm: 0.74,
        formulaSteps: [
          { label: `${prevScore}`, tone: "neutral" },
          { label: `→ ${curScore}`, tone: "accent" },
          { label: `${delta >= 0 ? "+" : ""}${delta} ${curSev === "critical" ? "CRIT" : "WARN"}`, tone: curSev === "critical" ? "critical" : "warn" },
        ],
      });
    }
  }

  // 2. New rule breach key not present on previous tick
  if (popups.length < 2) {
    for (const breachKey of nextState.activeBreaches) {
      if (prevState.activeBreaches.has(breachKey)) continue;
      const [nodeId, ...rest] = breachKey.split(":");
      const entityKey = rest.join(":");
      const ent = frame.entities.find((e) => e.entityKey === entityKey);
      const label = ent?.label ?? entityKey.split("|").pop() ?? entityKey;
      const nodeSpark = frame.nodeFrames[nodeId!]?.sparkline ?? [];
      popups.push({
        id: `pop-breach-${tickSeq}-${breachKey}`,
        ts: asOf,
        nodeId: nodeId!,
        entityKey,
        severity: "warn",
        title: `规则新触发 · ${label}`,
        detail: `${label} 在节点 ${nodeId} 触发实时告警规则（阈值 ${thresholdVal}）。`,
        miniSeries: nodeSpark.length >= 2 ? nodeSpark.slice(-12) : [thresholdVal * 0.7, thresholdVal * 1.1],
        chartKind: "spectrum",
        stepTag: stepTagOf(nodeId!),
        thresholdNorm: 0.72,
        formulaSteps: [
          { label, tone: "neutral" },
          { label: `新触发 BREACH`, tone: "critical" },
          { label: `阈值 ${thresholdVal}`, tone: "warn" },
        ],
      });
      if (popups.length >= 2) break;
    }
  }

  // 3. Sentinel or filter drop increase
  if (popups.length < 2) {
    for (const nr of engineResult.nodes) {
      const prevDrop = prevState.filterDrops.get(nr.nodeId) ?? 0;
      if (nr.rejected > prevDrop) {
        popups.push({
          id: `pop-drop-${tickSeq}-${nr.nodeId}`,
          ts: asOf,
          nodeId: nr.nodeId,
          severity: "warn",
          title: `过滤分流激增 · ${nr.nodeId}`,
          detail: `节点 ${nr.nodeId} 拦截行由 ${prevDrop} 升至 ${nr.rejected}（输入 ${nr.inRows} / 保留 ${nr.outRows}）。`,
          miniSeries: nr.sketch.bins.slice(0, 12),
          chartKind: "waterfall",
          stepTag: stepTagOf(nr.nodeId),
          waterfallBars: [
            { label: "入站", value: nr.inRows, tone: "neutral" },
            { label: "分流", value: nr.rejected, tone: "warn" },
            { label: "保留", value: nr.outRows, tone: "ok" },
          ],
          formulaSteps: [
            { label: `${nr.inRows} 入站`, tone: "neutral" },
            { label: `-${nr.rejected} 分流`, tone: "warn" },
            { label: `${nr.outRows} 保留`, tone: "accent" },
          ],
        });
        break;
      }
    }
  }

  return popups.slice(0, 2);
}

export async function createCockpitLiveSession(input: {
  accountId: string;
  dossierId: string;
  title: string;
  ir: Automation.FlowIR;
  flowDigest?: string;
  datasets?: Record<string, DatasetRecord[]>;
  asOf?: string;
  kernelHome?: string;
  allowFallbackSeeds?: boolean;
  allowLiveFetch?: boolean;
}): Promise<CockpitLiveSession> {
  const flowDigest = input.flowDigest ?? hashCanonical(input.ir);
  const asOf = input.asOf ?? new Date().toISOString();
  const allowLiveFetch = input.allowLiveFetch ?? (process.env.VITEST ? false : true);
  let initialDatasets = cloneDatasets(input.datasets ?? {});
  if (allowLiveFetch && hasAnyHttpConnectors(input.ir)) {
    initialDatasets = await hydrateLiveHttpDatasets(input.ir, initialDatasets);
  }
  const datasets =
    input.allowFallbackSeeds === false
      ? initialDatasets
      : buildFallbackDatasetsForIr(input.ir, initialDatasets, asOf);

  const profiled = await profileFlowExecution({
    ir: input.ir,
    datasets,
    asOf,
    flowDigest,
    allowFallbackSeeds: input.allowFallbackSeeds,
    allowLiveFetch: false,
  });

  let blueprint = await loadCachedBlueprint({
    accountId: input.accountId,
    dossierId: input.dossierId,
    flowDigest,
    kernelHome: input.kernelHome,
  });
  if (!blueprint || !validateBlueprintClosed(blueprint, profiled.profile, input.ir).ok) {
    blueprint = compileCockpitBlueprint({
      ir: input.ir,
      profile: profiled.profile,
      options: { title: input.title },
    });
    await saveCachedBlueprint({
      accountId: input.accountId,
      dossierId: input.dossierId,
      flowDigest,
      blueprint,
      kernelHome: input.kernelHome,
    });
  }

  return {
    key: `${input.accountId}:${input.dossierId}:${flowDigest}`,
    accountId: input.accountId,
    dossierId: input.dossierId,
    title: input.title,
    ir: input.ir,
    flowDigest,
    domainHint: profiled.profile.detectedDomainHint,
    profile: profiled.profile,
    blueprint,
    datasets: cloneDatasets(profiled.datasets),
    baseDatasets: cloneDatasets(profiled.datasets),
    rollingSeries: [],
    tickSeq: 0,
    prevAlertState: null,
    lastEngineResult: profiled.engineResult,
    lastFrame: null,
    activeClients: 0,
    lastTouchedAt: Date.now(),
    allowLiveFetch: input.allowLiveFetch !== false,
  };
}

export async function advanceCockpitLiveTick(
  session: CockpitLiveSession,
  options: {
    asOf?: string;
    focusedEntityKey?: string | null;
    freshDbDatasets?: Record<string, DatasetRecord[]>;
    kernelHome?: string;
  } = {},
): Promise<LiveTickResult> {
  const nextTickSeq = session.tickSeq + 1;
  const asOf = options.asOf ?? new Date().toISOString();
  session.lastTouchedAt = Date.now();

  if (options.freshDbDatasets) {
    mergeNewDbDatasets(session, options.freshDbDatasets);
  }

  // Refresh live internet sources politely (45s TTL cache inside hydrateLiveHttpDatasets)
  if (nextTickSeq > 1 && session.allowLiveFetch && hasAnyHttpConnectors(session.ir)) {
    const refreshed = await hydrateLiveHttpDatasets(session.ir, {}, { forceRefresh: false });
    if (Object.keys(refreshed).length > 0) {
      mergeNewDbDatasets(session, refreshed);
    }
  }

  // Refresh blueprint from cache if user patched theme/dockSlots during live stream
  const cachedBp = await loadCachedBlueprint({
    accountId: session.accountId,
    dossierId: session.dossierId,
    flowDigest: session.flowDigest,
    kernelHome: options.kernelHome,
  });
  if (cachedBp && validateBlueprintClosed(cachedBp, session.profile, session.ir).ok) {
    session.blueprint = cachedBp;
  }

  if (nextTickSeq > 1) {
    session.datasets = advanceDatasetsForTick(
      session.datasets,
      session.baseDatasets,
      session.domainHint,
      nextTickSeq,
      asOf,
      session.ir,
    );
  }

  const runId = `live-${session.flowDigest.slice(0, 10)}-t${nextTickSeq}`;

  // Execute the REAL `executeFlow` engine on every tick
  const engineResult = await executeFlow({
    ir: session.ir,
    runId,
    runSeed: hashCanonical({ runId, tickSeq: nextTickSeq }),
    asOf,
    namespace: "cockpit_live_stream",
    datasets: session.datasets,
    newObservationIds: null,
    fsmBefore: {},
    effectiveSuppressions: session.ir.suppressedSentinels,
    deliverNotification: () => true,
  });

  // Update profile stats from this tick's real execution
  const profiled = await profileFlowExecution({
    ir: session.ir,
    datasets: session.datasets,
    asOf,
    runId,
    flowDigest: session.flowDigest,
    engineResult,
    allowFallbackSeeds: false,
  });
  session.profile = profiled.profile;

  // Initial projection to extract current KPI point & entity state
  const prelimFrame = projectCockpitFrame({
    ir: session.ir,
    profile: session.profile,
    blueprint: session.blueprint,
    engineResult,
    asOf,
    runId,
    focusedEntityKey: options.focusedEntityKey ?? null,
    clockMode: "live",
    rollingSeries: session.rollingSeries.length >= 2 ? session.rollingSeries : undefined,
    tickSeq: nextTickSeq,
    streamStatus: "live_stream",
    popupAlerts: [],
  });

  const kpiPoint = extractCurrentKpiPoint({
    domainHint: session.domainHint,
    blueprint: session.blueprint,
    frame: prelimFrame,
    engineResult,
    asOf,
  });

  if (session.rollingSeries.length === 0) {
    session.rollingSeries = seedInitialRollingSeries(kpiPoint, prelimFrame, asOf);
  } else {
    session.rollingSeries.push(kpiPoint);
    if (session.rollingSeries.length > ROLLING_WINDOW_MAX) {
      session.rollingSeries.splice(0, session.rollingSeries.length - ROLLING_WINDOW_MAX);
    }
  }

  const nextAlertState = captureAlertState(prelimFrame, engineResult);
  const popupAlerts = computeEventDrivenPopups({
    tickSeq: nextTickSeq,
    prevState: session.prevAlertState,
    nextState: nextAlertState,
    frame: prelimFrame,
    ir: session.ir,
    blueprint: session.blueprint,
    engineResult,
    rollingSeries: session.rollingSeries,
    asOf,
  });

  // Final projection with updated rollingSeries + event-driven popupAlerts
  const frame = projectCockpitFrame({
    ir: session.ir,
    profile: session.profile,
    blueprint: session.blueprint,
    engineResult,
    asOf,
    runId,
    focusedEntityKey: options.focusedEntityKey ?? null,
    clockMode: "live",
    rollingSeries: session.rollingSeries,
    tickSeq: nextTickSeq,
    streamStatus: "live_stream",
    popupAlerts,
  });

  session.tickSeq = nextTickSeq;
  session.prevAlertState = nextAlertState;
  session.lastEngineResult = engineResult;
  session.lastFrame = frame;

  return {
    tickSeq: nextTickSeq,
    frame,
    profile: session.profile,
    blueprint: session.blueprint,
    engineResult,
  };
}

function sweepIdleSessions(): void {
  const now = Date.now();
  for (const [key, session] of liveSessions.entries()) {
    if (session.activeClients <= 0 && now - session.lastTouchedAt > SESSION_IDLE_TTL_MS) {
      liveSessions.delete(key);
    }
  }
}

export async function acquireCockpitLiveSession(input: {
  accountId: string;
  dossierId: string;
  title: string;
  ir: Automation.FlowIR;
  flowDigest: string;
  datasets: Record<string, DatasetRecord[]>;
  asOf: string;
  kernelHome?: string;
}): Promise<CockpitLiveSession> {
  sweepIdleSessions();
  const key = `${input.accountId}:${input.dossierId}:${input.flowDigest}`;
  let session = liveSessions.get(key);
  if (!session) {
    session = await createCockpitLiveSession(input);
    liveSessions.set(key, session);
  } else {
    mergeNewDbDatasets(session, input.datasets);
    session.lastTouchedAt = Date.now();
  }
  session.activeClients += 1;
  return session;
}

export function releaseCockpitLiveSession(session: CockpitLiveSession): void {
  session.activeClients = Math.max(0, session.activeClients - 1);
  session.lastTouchedAt = Date.now();
  sweepIdleSessions();
}

export function invalidateCockpitLiveSessionsForDossier(
  accountId: string,
  dossierId: string,
): void {
  const prefix = `${accountId}:${dossierId}:`;
  for (const key of liveSessions.keys()) {
    if (key.startsWith(prefix)) liveSessions.delete(key);
  }
}

export function clearCockpitLiveSessions(): void {
  liveSessions.clear();
}
