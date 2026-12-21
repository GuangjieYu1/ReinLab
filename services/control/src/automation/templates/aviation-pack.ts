/**
 * 内建航空运行与收益风控场景包 `built_in_aviation_scenario_v1`。
 *
 * 用途：本机 Batch 1 端到端验证与演示。它不是任何航司的真实经营数据，
 * 而是按真实运行/收益口径构造的脱敏现实风格场景：含 28 日历史基线样本、
 * 20 组正常运行观测、2 组事后确认 Golden TP 异常窗口与 1 组近期误报 FP 窗口。
 * 所有后续标签/核实理由只存在于本文件的批次元数据中，绝不写入观测特征。
 */
import { createHash } from "node:crypto";
import { Automation } from "@reinlab/contracts";
import { canonicalJson, hashCanonical } from "../common";

export const AVIATION_PACK_ID = "built_in_aviation_scenario_v1";

type ScenarioObservation = Automation.Observation;

export type ScenarioBaselineSample = {
  dataset: string;
  sourceKey: string;
  revision: number;
  eventTime: string;
  availableAt: string;
  entityKey: string;
  metric: string;
  value: number;
  unit: string;
  payload: Record<string, unknown>;
  contentHash: string;
};

export type ScenarioBatch = {
  batchId: string;
  availableAt: string;
  kind: "normal" | "golden_tp" | "fp";
  deliverNotification: boolean;
  observations: ScenarioObservation[];
  label?: {
    ruleId: string;
    entityKey: string;
    label: "golden_tp" | "fp";
    reason: string;
    evidence: string;
  };
  note: string;
};

const ROUTES = [
  { route: "PVG-SZX", delayBase: 36, raskBase: 0.42, flightPrefix: "MU" },
  { route: "PEK-CAN", delayBase: 32, raskBase: 0.46, flightPrefix: "CZ" },
  { route: "SHA-CTU", delayBase: 28, raskBase: 0.38, flightPrefix: "3U" },
] as const;

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const BUCKETS = ["short", "standard"] as const;

export function weekdayOfDate(flightDate: string): string {
  const d = new Date(`${flightDate}T00:00:00.000Z`);
  return WEEKDAYS[d.getUTCDay()]!;
}

export function leadBucketOf(leadMinutes: number): "short" | "standard" {
  return leadMinutes < 60 ? "short" : "standard";
}

function iso(date: string, time = "00:00:00.000Z"): string {
  return `${date}T${time}`;
}

function datePlusDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function recordHash(rec: Omit<ScenarioBaselineSample, "contentHash">): string {
  return hashCanonical({
    dataset: rec.dataset,
    sourceKey: rec.sourceKey,
    revision: rec.revision,
    eventTime: rec.eventTime,
    availableAt: rec.availableAt,
    entityKey: rec.entityKey,
    metric: rec.metric,
    value: rec.value,
    unit: rec.unit,
    payload: rec.payload,
  });
}

function obsContentHash(obs: ScenarioObservation, dataset: string): string {
  return hashCanonical({ dataset, ...obs });
}

function baselineRecord(input: {
  dataset: string;
  route: string;
  weekday: string;
  bucket: string;
  effectiveDate: string;
  version: number;
  value: number;
  unit: string;
  metric: string;
  label: string;
}): ScenarioBaselineSample {
  const sourceKey = `${input.dataset}:${input.route}:${input.weekday}:${input.bucket}:${input.effectiveDate}`;
  const eventTime = iso(input.effectiveDate);
  const availableAt = iso(input.effectiveDate, "00:05:00.000Z");
  const rec: Omit<ScenarioBaselineSample, "contentHash"> = {
    dataset: input.dataset,
    sourceKey,
    revision: input.version,
    eventTime,
    availableAt,
    entityKey: canonicalJson([input.route, input.weekday, input.bucket]),
    metric: input.metric,
    value: input.value,
    unit: input.unit,
    payload: {
      route: input.route,
      weekday: input.weekday,
      leadBucket: input.bucket,
      effectiveAt: eventTime,
      eventTime,
      version: input.version,
      sampleCount: 28,
      basis: "28-day-trailing-median",
      datasetLabel: input.label,
    },
  };
  return { ...rec, contentHash: recordHash(rec) };
}

function historyRecords(): ScenarioBaselineSample[] {
  const out: ScenarioBaselineSample[] = [];
  const historyEnd = "2026-11-16";
  const startDate = datePlusDays(historyEnd, -27);
  for (const route of ROUTES) {
    for (const weekday of WEEKDAYS) {
      for (const bucket of BUCKETS) {
        for (let i = 0; i < 28; i += 1) {
          const day = datePlusDays(startDate, i);
          const eventTime = iso(day, "00:00:00.000Z");
          const availableAt = iso(day, "01:00:00.000Z");
          // 对称扰动，中位数严格等于声明基线。
          const offsetIndex = i < 14 ? -(14 - i) : i - 13;
          const delayValue = round6(route.delayBase + offsetIndex);
          const delayRec: Omit<ScenarioBaselineSample, "contentHash"> = {
            dataset: "aviation_delay_history",
            sourceKey: `delay-hist:${route.route}:${weekday}:${bucket}:${day}`,
            revision: 1,
            eventTime,
            availableAt,
            entityKey: canonicalJson([route.route, weekday, bucket]),
            metric: "depart_delay_min",
            value: delayValue,
            unit: "min",
            payload: {
              route: route.route,
              weekday,
              leadBucket: bucket,
              sampleIndex: i,
              datasetLabel: AVIATION_PACK_ID,
            },
          };
          out.push({ ...delayRec, contentHash: recordHash(delayRec) });
          const raskValue = round6(route.raskBase + offsetIndex * 0.002);
          const raskRec: Omit<ScenarioBaselineSample, "contentHash"> = {
            dataset: "aviation_revenue_history",
            sourceKey: `rask-hist:${route.route}:${weekday}:${bucket}:${day}`,
            revision: 1,
            eventTime,
            availableAt,
            entityKey: canonicalJson([route.route, weekday, bucket]),
            metric: "net_rask_cny",
            value: raskValue,
            unit: "CNY/ASK",
            payload: {
              route: route.route,
              weekday,
              leadBucket: bucket,
              sampleIndex: i,
              datasetLabel: AVIATION_PACK_ID,
            },
          };
          out.push({ ...raskRec, contentHash: recordHash(raskRec) });
        }
      }
    }
  }
  return out;
}

function baselineVersions(): ScenarioBaselineSample[] {
  const versions = [
    "2026-11-17",
    "2026-11-24",
    "2026-12-01",
    "2026-12-08",
    "2026-12-14",
    "2026-12-20",
    "2026-12-21",
  ];
  const out: ScenarioBaselineSample[] = [];
  versions.forEach((date, index) => {
    for (const route of ROUTES) {
      for (const weekday of WEEKDAYS) {
        for (const bucket of BUCKETS) {
          out.push(
            baselineRecord({
              dataset: "aviation_baseline_delay",
              route: route.route,
              weekday,
              bucket,
              effectiveDate: date,
              version: index + 1,
              value: route.delayBase,
              unit: "min",
              metric: "baseline_delay_min",
              label: AVIATION_PACK_ID,
            }),
          );
          out.push(
            baselineRecord({
              dataset: "aviation_baseline_revenue",
              route: route.route,
              weekday,
              bucket,
              effectiveDate: date,
              version: index + 1,
              value: route.raskBase,
              unit: "CNY/ASK",
              metric: "baseline_net_rask",
              label: AVIATION_PACK_ID,
            }),
          );
        }
      }
    }
  });
  return out;
}

function flightObservation(input: {
  sourceKey: string;
  eventTime: string;
  metric: "depart_delay_min" | "net_rask_cny";
  value: number;
  route: string;
  flightDate: string;
  flightNo: string;
  leadMinutes: number;
  cabinMix?: string;
  rawEvidence: string;
}): ScenarioObservation {
  const entityKey = `${input.flightDate}|${input.route}|${input.flightNo}`;
  return {
    sourceKey: input.sourceKey,
    revision: 1,
    eventTime: input.eventTime,
    entityKey,
    metric: input.metric,
    value: round6(input.value),
    unit: input.metric === "depart_delay_min" ? "min" : "CNY/ASK",
    route: input.route,
    flightDate: input.flightDate,
    flightNo: input.flightNo,
    leadMinutes: input.leadMinutes,
    ...(input.cabinMix ? { cabinMix: input.cabinMix } : {}),
    rawEvidence: input.rawEvidence,
  };
}

function buildBatches(): ScenarioBatch[] {
  const batches: ScenarioBatch[] = [];
  const normalOffsets = [-12, -8, -4, 0, 3, 6, 9, 11, 13, 15, 17, 19, 20, 21, 22, 10, 7, 5, 2, -2];
  for (let i = 0; i < 20; i += 1) {
    const flightDate = datePlusDays("2026-11-18", i);
    const route = ROUTES[i % ROUTES.length]!;
    const weekday = weekdayOfDate(flightDate);
    const flightNo = `${route.flightPrefix}${5101 + i * 7}`;
    const leadMinutes = i % 4 === 0 ? 45 : 90;
    const bucket = leadBucketOf(leadMinutes);
    const base = route.delayBase;
    const delayValue = Math.max(0, base + normalOffsets[i]!);
    const observations: ScenarioObservation[] = [
      flightObservation({
        sourceKey: `ops:${flightDate}:${flightNo}:delay`,
        eventTime: iso(flightDate, "10:00:00.000Z"),
        metric: "depart_delay_min",
        value: delayValue,
        route: route.route,
        flightDate,
        flightNo,
        leadMinutes,
        rawEvidence: `运营运行导出（场景数据）：${flightDate} ${route.route} ${flightNo} 实测起飞延误 ${delayValue} min（lead=${leadMinutes}, bucket=${bucket}, weekday=${weekday}）`,
      }),
    ];
    if (i % 5 === 0) {
      const raskValue = round6(route.raskBase * 1.04);
      observations.push(
        flightObservation({
          sourceKey: `ops:${flightDate}:${flightNo}:rask`,
          eventTime: iso(flightDate, "10:05:00.000Z"),
          metric: "net_rask_cny",
          value: raskValue,
          route: route.route,
          flightDate,
          flightNo,
          leadMinutes,
          cabinMix: "Y70/W20/J10",
          rawEvidence: `收益结算导出（场景数据）：${flightDate} ${route.route} ${flightNo} 净客运收入/ASK=${raskValue} CNY/ASK（基线 ${route.raskBase}）`,
        }),
      );
    }
    batches.push({
      batchId: `normal-${String(i + 1).padStart(2, "0")}`,
      availableAt: iso(flightDate, "11:00:00.000Z"),
      kind: "normal",
      deliverNotification: false,
      observations,
      note: `正常运行观测 #${i + 1}：score 低于阈值，不触发预警。`,
    });
  }
  // Golden TP #1：PVG-SZX baseline 36 → scores [45,47,48] + 两次恢复。
  {
    const flightDate = "2026-12-09";
    const route = ROUTES[0]!;
    const flightNo = "MU5101";
    const entityKey = `${flightDate}|${route.route}|${flightNo}`;
    const raw = (t: string, delay: number) => ({
      sourceKey: `ops:${flightDate}:${flightNo}:delay:${t}`,
      eventTime: iso(flightDate, t),
      metric: "depart_delay_min" as const,
      value: delay,
      revision: 1,
      entityKey,
      unit: "min" as const,
      route: route.route,
      flightDate,
      flightNo,
      leadMinutes: 90,
      rawEvidence: `运营运行导出（场景数据）：${flightDate} ${route.route} ${flightNo} ${t} 实测延误 ${delay} min`,
    });
    const observations = [
      raw("01:00:00.000Z", 81),
      raw("01:05:00.000Z", 83),
      raw("01:10:00.000Z", 84),
      raw("01:15:00.000Z", 40),
      raw("01:20:00.000Z", 38),
    ];
    batches.push({
      batchId: "golden-tp-01",
      availableAt: iso(flightDate, "02:00:00.000Z"),
      kind: "golden_tp",
      deliverNotification: false,
      observations,
      label: {
        ruleId: "delayRisk",
        entityKey,
        label: "golden_tp",
        reason: "事后核实：航司运行记录与机场放行记录确认该航班因流量控制延误 80+ 分钟，属真实风险。",
        evidence: `核实单 GT-2026-12-09-${entityKey}: 实测延误 84 min，28 日基线 36 min，score 48，航班已确认延误。`,
      },
      note: "Golden TP #1：事后确认风险窗口，历史静默归档。",
    });
  }
  // Golden TP #2：PEK-CAN baseline 32 → scores [37,38,39] + 两次恢复。
  {
    const flightDate = "2026-12-12";
    const route = ROUTES[1]!;
    const flightNo = "CZ3101";
    const entityKey = `${flightDate}|${route.route}|${flightNo}`;
    const raw = (t: string, delay: number) => ({
      sourceKey: `ops:${flightDate}:${flightNo}:delay:${t}`,
      eventTime: iso(flightDate, t),
      metric: "depart_delay_min" as const,
      value: delay,
      revision: 1,
      entityKey,
      unit: "min" as const,
      route: route.route,
      flightDate,
      flightNo,
      leadMinutes: 90,
      rawEvidence: `运营运行导出（场景数据）：${flightDate} ${route.route} ${flightNo} ${t} 实测延误 ${delay} min`,
    });
    const observations = [
      raw("02:00:00.000Z", 69),
      raw("02:05:00.000Z", 70),
      raw("02:10:00.000Z", 71),
      raw("02:15:00.000Z", 35),
      raw("02:20:00.000Z", 34),
    ];
    batches.push({
      batchId: "golden-tp-02",
      availableAt: iso(flightDate, "03:00:00.000Z"),
      kind: "golden_tp",
      deliverNotification: false,
      observations,
      label: {
        ruleId: "delayRisk",
        entityKey,
        label: "golden_tp",
        reason: "事后核实：航班动态与候机楼广播确认该航班因雷雨受阻延误，属真实风险。",
        evidence: `核实单 GT-2026-12-12-${entityKey}: 实测延误 71 min，28 日基线 32 min，score 39，航班已确认延误。`,
      },
      note: "Golden TP #2：事后确认风险窗口，历史静默归档。",
    });
  }
  // 近期 FP：PVG-SZX baseline 36 → scores [31,32,33]，未恢复，产生一条未读站内信。
  {
    const flightDate = "2026-12-20";
    const route = ROUTES[0]!;
    const flightNo = "MU5305";
    const entityKey = `${flightDate}|${route.route}|${flightNo}`;
    const raw = (t: string, delay: number) => ({
      sourceKey: `ops:${flightDate}:${flightNo}:delay:${t}`,
      eventTime: iso(flightDate, t),
      metric: "depart_delay_min" as const,
      value: delay,
      revision: 1,
      entityKey,
      unit: "min" as const,
      route: route.route,
      flightDate,
      flightNo,
      leadMinutes: 90,
      rawEvidence: `运营运行导出（场景数据）：${flightDate} ${route.route} ${flightNo} ${t} 实测延误 ${delay} min`,
    });
    const observations = [
      raw("03:00:00.000Z", 67),
      raw("03:05:00.000Z", 68),
      raw("03:10:00.000Z", 69),
    ];
    batches.push({
      batchId: "recent-fp-01",
      availableAt: iso(flightDate, "04:00:00.000Z"),
      kind: "fp",
      deliverNotification: true,
      observations,
      label: {
        ruleId: "delayRisk",
        entityKey,
        label: "fp",
        reason: "事后复盘确认：该窗口受基线可见性与临时流量控制影响，属于误报（FP）。",
        evidence: `核实单 FP-2026-12-20-${entityKey}: 实测延误 69 min，28 日基线 36 min，score 33；后续核验未造成实际运行风险，确认为误报。`,
      },
      note: "近期 FP：唯一未读站内信风险，供改参阈值 30→35 验证 FP→TN。",
    });
  }
  return batches;
}

function templateIr(): Automation.FlowIR {
  const sourceFields: Automation.Field[] = [
    { id: "entityKey", type: "text", nullable: false, role: "entity_id" },
    { id: "eventTime", type: "timestamp", nullable: false, role: "event_time" },
    { id: "sourceKey", type: "text", nullable: false },
    { id: "revision", type: "int", nullable: false },
    { id: "metric", type: "text", nullable: false },
    { id: "value", type: "float", nullable: false, role: "metric" },
    { id: "unit", type: "text", nullable: false },
    { id: "route", type: "text", nullable: false },
    { id: "flightDate", type: "text", nullable: false },
    { id: "flightNo", type: "text", nullable: false },
    { id: "leadMinutes", type: "int", nullable: false },
    { id: "weekday", type: "text", nullable: false },
    { id: "leadBucket", type: "text", nullable: false },
    { id: "cabinMix", type: "text", nullable: true },
    { id: "rawEvidence", type: "text", nullable: false, role: "raw_evidence" },
    { id: "availableAt", type: "timestamp", nullable: false },
  ];
  const policy: Automation.Policy = {
    m: 2,
    n: 3,
    recoverCount: 2,
    cooldownSec: 1800,
    flapWindowSec: 3600,
    maxTransitions: 4,
  };
  return Automation.FlowIR.parse({
    schemaVersion: 1,
    nodes: [
      {
        id: "sourceFlight",
        kind: "source_table",
        title: "航班运行观测",
        config: {
          dataset: "aviation_flight_ops",
          fields: sourceFields,
          lookbackSec: 31_536_000,
        },
        inspect: "value",
      },
      {
        id: "filterDelay",
        kind: "filter",
        title: "延误分支校验与去重",
        config: {
          where: {
            fn: "eq",
            args: [{ col: "metric" }, { lit: "depart_delay_min" }],
          },
          near: { score: { col: "value" }, cut: 30, margin: 5 },
          dedup: {
            keys: ["entityKey", "eventTime", "sourceKey"],
            orderBy: "revision",
            keep: "last",
          },
        },
      },
      {
        id: "baselineDelay",
        kind: "lookup_baseline",
        title: "28 日延误基线",
        config: {
          dataset: "aviation_baseline_delay",
          keys: ["route", "weekday", "leadBucket"],
          time: "eventTime",
          value: "value",
          as: "baseline_delay_min",
          maxAgeSec: 604_800,
        },
      },
      {
        id: "deriveDelay",
        kind: "derive",
        title: "延误评分",
        config: {
          assign: [
            {
              as: {
                id: "depart_delay_min",
                type: "float",
                nullable: true,
                unit: "min",
                role: "metric",
              },
              expr: { col: "value" },
            },
            {
              as: {
                id: "delay_score",
                type: "float",
                nullable: true,
                unit: "min",
                role: "metric",
              },
              expr: {
                fn: "sub",
                args: [{ col: "value" }, { col: "baseline_delay_min" }],
              },
            },
          ],
        },
        inspect: "delay_score",
      },
      {
        id: "delayRisk",
        kind: "rule_eval",
        title: "延误风险规则",
        config: {
          ruleId: "delayRisk",
          entity: ["entityKey"],
          time: "eventTime",
          score: { col: "delay_score" },
          direction: "high",
          threshold: 30,
          recover: 15,
          nearMargin: 5,
          policy,
        },
        inspect: "score",
      },
      {
        id: "sinkDelay",
        kind: "alert_sink",
        title: "延误告警投递",
        config: { channel: "inbox" },
      },
      {
        id: "filterRevenue",
        kind: "filter",
        title: "收益分支校验与去重",
        config: {
          where: {
            fn: "eq",
            args: [{ col: "metric" }, { lit: "net_rask_cny" }],
          },
          near: { score: { col: "value" }, cut: 0.42, margin: 0.03 },
          dedup: {
            keys: ["entityKey", "eventTime", "sourceKey"],
            orderBy: "revision",
            keep: "last",
          },
        },
      },
      {
        id: "baselineRevenue",
        kind: "lookup_baseline",
        title: "收益基线",
        config: {
          dataset: "aviation_baseline_revenue",
          keys: ["route", "weekday", "leadBucket"],
          time: "eventTime",
          value: "value",
          as: "baseline_net_rask",
          maxAgeSec: 604_800,
        },
      },
      {
        id: "deriveRevenue",
        kind: "derive",
        title: "收益偏离评分",
        config: {
          assign: [
            {
              as: {
                id: "net_rask_cny",
                type: "float",
                nullable: true,
                unit: "CNY/ASK",
                role: "metric",
              },
              expr: { col: "value" },
            },
            {
              as: {
                id: "revenue_score",
                type: "float",
                nullable: true,
                unit: "%",
                role: "metric",
              },
              expr: {
                fn: "mul",
                args: [
                  { lit: 100 },
                  {
                    fn: "sub",
                    args: [
                      { lit: 1 },
                      {
                        fn: "if",
                        args: [
                          {
                            fn: "gt",
                            args: [{ col: "baseline_net_rask" }, { lit: 0 }],
                          },
                          {
                            fn: "div",
                            args: [
                              { col: "value" },
                              { col: "baseline_net_rask" },
                            ],
                          },
                          { lit: null },
                        ],
                      },
                    ],
                  },
                ],
              },
            },
          ],
        },
        inspect: "revenue_score",
      },
      {
        id: "revenueRisk",
        kind: "rule_eval",
        title: "收益风险规则",
        config: {
          ruleId: "revenueRisk",
          entity: ["entityKey"],
          time: "eventTime",
          score: { col: "revenue_score" },
          direction: "high",
          threshold: 20,
          recover: 10,
          nearMargin: 3,
          policy,
        },
        inspect: "score",
      },
      {
        id: "sinkRevenue",
        kind: "alert_sink",
        title: "收益告警投递",
        config: { channel: "inbox" },
      },
    ],
    edges: [
      { id: "e-source-filterDelay", from: "sourceFlight", to: "filterDelay", port: "out" },
      { id: "e-filterDelay-baseline", from: "filterDelay", to: "baselineDelay", port: "out" },
      { id: "e-baseline-deriveDelay", from: "baselineDelay", to: "deriveDelay", port: "out" },
      { id: "e-derive-delayRisk", from: "deriveDelay", to: "delayRisk", port: "out" },
      { id: "e-delayRisk-sink", from: "delayRisk", to: "sinkDelay", port: "out" },
      { id: "e-source-filterRevenue", from: "sourceFlight", to: "filterRevenue", port: "out" },
      { id: "e-filterRevenue-baseline", from: "filterRevenue", to: "baselineRevenue", port: "out" },
      { id: "e-baseline-deriveRevenue", from: "baselineRevenue", to: "deriveRevenue", port: "out" },
      { id: "e-derive-revenueRisk", from: "deriveRevenue", to: "revenueRisk", port: "out" },
      { id: "e-revenueRisk-sink", from: "revenueRisk", to: "sinkRevenue", port: "out" },
    ],
    triggers: [{ kind: "manual" }, { kind: "ingest" }],
    taps: [],
    suppressedSentinels: [],
  });
}

function buildPack() {
  const ir = templateIr();
  const history = historyRecords();
  const baselines = baselineVersions();
  const batches = buildBatches();
  const observations = batches.flatMap((b) =>
    b.observations.map((obs) => ({
      ...obs,
      weekday: weekdayOfDate(obs.flightDate),
      leadBucket: leadBucketOf(obs.leadMinutes),
      contentHash: obsContentHash(obs, "aviation_flight_ops"),
      availableAt: b.availableAt,
    })),
  );
  const templateDigest = hashCanonical(ir);
  const packDigest = createHash("sha256")
    .update(
      canonicalJson({
        id: AVIATION_PACK_ID,
        history: history.length,
        baselines: baselines.length,
        batches: batches.map((b) => ({
          batchId: b.batchId,
          availableAt: b.availableAt,
          observations: b.observations.map((o) => [o.sourceKey, o.revision, o.value]),
        })),
      }),
    )
    .digest("hex");
  return {
    id: AVIATION_PACK_ID,
    label: "内建航空运行与收益风控基准场景 v1（脱敏现实风格，非真实航司经营数据）",
    provenance: {
      source: "built_in_aviation_scenario_v1",
      description:
        "本地演示与验收用航空运行/收益基准场景包；28 日历史基线样本 + 20 组正常运行观测 + 2 组事后确认 Golden TP 窗口 + 1 组近期误报 FP 窗口。",
      notRealAirlineData: true,
      generatedFor: "ReinLab AUTO Batch 1 local verification",
    },
    templateSlug: "aviation-risk",
    title: "航空运行与收益风控监测",
    templateDigest,
    packDigest,
    ir,
    history,
    baselines,
    batches,
    observations,
    goldenTpCount: 2,
    fpCount: 1,
    normalBatchCount: 20,
  } as const;
}

export const built_in_aviation_scenario_v1 = buildPack();
export type AviationScenarioPack = typeof built_in_aviation_scenario_v1;

export const AVIATION_TEMPLATE_IR = built_in_aviation_scenario_v1.ir;

export function packTimeseriesRows(pack: AviationScenarioPack) {
  const rows: Array<{
    dataset: string;
    sourceKey: string;
    revision: number;
    eventTime: string;
    availableAt: string;
    entityKey: string;
    metric: string;
    value: number;
    unit: string;
    payload: Record<string, unknown>;
    contentHash: string;
  }> = [];
  for (const rec of pack.history) {
    rows.push({
      dataset: rec.dataset,
      sourceKey: rec.sourceKey,
      revision: rec.revision,
      eventTime: rec.eventTime,
      availableAt: rec.availableAt,
      entityKey: rec.entityKey,
      metric: rec.metric,
      value: rec.value,
      unit: rec.unit,
      payload: rec.payload,
      contentHash: rec.contentHash,
    });
  }
  for (const rec of pack.baselines) {
    rows.push({
      dataset: rec.dataset,
      sourceKey: rec.sourceKey,
      revision: rec.revision,
      eventTime: rec.eventTime,
      availableAt: rec.availableAt,
      entityKey: rec.entityKey,
      metric: rec.metric,
      value: rec.value,
      unit: rec.unit,
      payload: rec.payload,
      contentHash: rec.contentHash,
    });
  }
  for (const obs of pack.observations) {
    rows.push({
      dataset: "aviation_flight_ops",
      sourceKey: obs.sourceKey,
      revision: obs.revision,
      eventTime: obs.eventTime,
      availableAt: obs.availableAt,
      entityKey: obs.entityKey,
      metric: obs.metric,
      value: obs.value,
      unit: obs.unit,
      payload: {
        route: obs.route,
        flightDate: obs.flightDate,
        flightNo: obs.flightNo,
        leadMinutes: obs.leadMinutes,
        weekday: obs.weekday,
        leadBucket: obs.leadBucket,
        ...(obs.cabinMix ? { cabinMix: obs.cabinMix } : {}),
        rawEvidence: obs.rawEvidence,
      },
      contentHash: obs.contentHash,
    });
  }
  return rows;
}
