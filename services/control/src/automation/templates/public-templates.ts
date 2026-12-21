/**
 * 56 · AUTO Batch 2 公开活体数据源内建模板（OpenSky 空域雷达 / AI 前沿情报）。
 */
import { Automation } from "@reinlab/contracts";
import { hashCanonical } from "../common";

export type PublicTemplateSlug = "opensky" | "ai-pulse";

export type PublicTemplateDefinition = {
  slug: PublicTemplateSlug;
  packId: string;
  title: string;
  intent: string;
  description: string;
  templateDigest: string;
  ir: Automation.FlowIR;
};

const OPENSKY_FIELDS: Automation.Field[] = [
  { id: "icao24", type: "text", nullable: false, role: "entity_id" },
  { id: "eventTime", type: "timestamp", nullable: false, role: "event_time" },
  { id: "availableAt", type: "timestamp", nullable: false },
  { id: "sourceKey", type: "text", nullable: false },
  { id: "revision", type: "int", nullable: false },
  { id: "metric", type: "text", nullable: false },
  { id: "value", type: "float", nullable: false, role: "metric", unit: "m/s" },
  { id: "unit", type: "text", nullable: false },
  { id: "callsign", type: "text", nullable: true },
  { id: "originCountry", type: "text", nullable: true },
  { id: "positionTime", type: "timestamp", nullable: true },
  { id: "longitude", type: "float", nullable: true, unit: "deg" },
  { id: "latitude", type: "float", nullable: true, unit: "deg" },
  { id: "onGround", type: "bool", nullable: true },
  { id: "velocity", type: "float", nullable: true, unit: "m/s" },
  { id: "trueTrack", type: "float", nullable: true, unit: "deg" },
  { id: "verticalRate", type: "float", nullable: true, unit: "m/s" },
  { id: "geoAltitude", type: "float", nullable: true, unit: "m" },
  { id: "baroAltitude", type: "float", nullable: true, unit: "m" },
  { id: "positionValid", type: "bool", nullable: false },
  { id: "fresh", type: "bool", nullable: false },
  { id: "raw_evidence", type: "text", nullable: false, role: "raw_evidence" },
];

const FEED_FIELDS: Automation.Field[] = [
  { id: "source", type: "text", nullable: false },
  { id: "sourceKey", type: "text", nullable: false },
  { id: "eventTime", type: "timestamp", nullable: false, role: "event_time" },
  { id: "availableAt", type: "timestamp", nullable: false },
  { id: "revision", type: "int", nullable: false },
  { id: "entityKey", type: "text", nullable: false, role: "entity_id" },
  { id: "topic", type: "text", nullable: false },
  { id: "canonicalUrl", type: "text", nullable: false },
  { id: "metric", type: "text", nullable: false },
  { id: "value", type: "float", nullable: false, role: "metric" },
  { id: "unit", type: "text", nullable: false },
  { id: "title", type: "text", nullable: true },
  { id: "raw_evidence", type: "text", nullable: false, role: "raw_evidence" },
];

const FAST_POLICY: Automation.Policy = {
  m: 1,
  n: 1,
  recoverCount: 1,
  cooldownSec: 1800,
  flapWindowSec: 3600,
  maxTransitions: 4,
};

function openSkyIr(): Automation.FlowIR {
  return Automation.FlowIR.parse({
    schemaVersion: 1,
    nodes: [
      {
        id: "openskySource",
        kind: "source_http",
        title: "OpenSky 欧洲繁忙空域实时雷达",
        config: {
          connector: "opensky",
          region: "central-europe",
          fields: OPENSKY_FIELDS,
        },
        inspect: "velocity",
      },
      {
        id: "cleanStates",
        kind: "filter",
        title: "定位校验、时效与同机同刻去重",
        config: {
          where: {
            fn: "and",
            args: [{ col: "positionValid" }, { col: "fresh" }],
          },
          near: { score: { col: "velocity" }, cut: 250, margin: 30 },
          dedup: {
            keys: ["icao24", "positionTime"],
            orderBy: "sourceKey",
            keep: "first",
          },
        },
      },
      {
        id: "deriveStates",
        kind: "derive",
        title: "急降与速度/高度特征",
        config: {
          assign: [
            {
              as: { id: "airspace", type: "text", nullable: false },
              expr: { lit: "central-europe" },
            },
            {
              as: {
                id: "speedKmh",
                type: "float",
                nullable: true,
                unit: "km/h",
                role: "metric",
              },
              expr: {
                fn: "mul",
                args: [{ col: "velocity" }, { lit: 3.6 }],
              },
            },
            {
              as: {
                id: "altitudeKm",
                type: "float",
                nullable: true,
                unit: "km",
                role: "metric",
              },
              expr: {
                fn: "div",
                args: [{ col: "geoAltitude" }, { lit: 1000 }],
              },
            },
            {
              as: {
                id: "rapidDescent",
                type: "bool",
                nullable: true,
                role: "anomaly_score",
              },
              expr: {
                fn: "lte",
                args: [{ col: "verticalRate" }, { lit: -10 }],
              },
            },
            {
              as: {
                id: "descentRateMps",
                type: "float",
                nullable: true,
                unit: "m/s",
                role: "metric",
              },
              expr: {
                fn: "if",
                args: [
                  {
                    fn: "lte",
                    args: [{ col: "verticalRate" }, { lit: 0 }],
                  },
                  {
                    fn: "sub",
                    args: [{ lit: 0 }, { col: "verticalRate" }],
                  },
                  { lit: 0 },
                ],
              },
            },
          ],
        },
        inspect: "descentRateMps",
      },
      {
        id: "airspaceSummary",
        kind: "group_agg",
        title: "空域实时架次与下降率汇总",
        config: {
          keys: ["airspace"],
          measures: [
            { as: "aircraftCount", fn: "distinct_count", col: "icao24" },
            { as: "avgVelocity", fn: "mean", col: "velocity" },
            { as: "maxDescentRate", fn: "max", col: "descentRateMps" },
          ],
        },
        inspect: "maxDescentRate",
      },
      {
        id: "descentRisk",
        kind: "rule_eval",
        title: "急降空域提示规则",
        config: {
          ruleId: "openskyDescent",
          entity: ["airspace"],
          time: "eventTime",
          score: { col: "maxDescentRate" },
          direction: "high",
          threshold: 10,
          recover: 4,
          nearMargin: 3,
          policy: FAST_POLICY,
        },
        inspect: "score",
      },
      {
        id: "sinkRadar",
        kind: "alert_sink",
        title: "雷达观察提示投递",
        config: { channel: "inbox" },
      },
    ],
    edges: [
      { id: "e-opensky-clean", from: "openskySource", to: "cleanStates", port: "out" },
      { id: "e-clean-derive", from: "cleanStates", to: "deriveStates", port: "out" },
      { id: "e-derive-summary", from: "deriveStates", to: "airspaceSummary", port: "out" },
      { id: "e-summary-risk", from: "airspaceSummary", to: "descentRisk", port: "out" },
      { id: "e-risk-sink", from: "descentRisk", to: "sinkRadar", port: "out" },
    ],
    triggers: [
      { kind: "manual" },
      { kind: "cron", utc: "*/15 * * * *", enabled: true },
    ],
    taps: [],
    suppressedSentinels: [],
  });
}

function aiPulseIr(): Automation.FlowIR {
  return Automation.FlowIR.parse({
    schemaVersion: 1,
    nodes: [
      {
        id: "hnSource",
        kind: "source_http",
        title: "Hacker News 新帖流",
        config: { connector: "hn", topic: "hn", fields: FEED_FIELDS },
        inspect: "value",
      },
      {
        id: "arxivSource",
        kind: "source_http",
        title: "arXiv cs.AI / cs.LG 最新提交",
        config: { connector: "arxiv", topic: "csAI", fields: FEED_FIELDS },
        inspect: "value",
      },
      {
        id: "hnClean",
        kind: "filter",
        title: "HN 规范 URL 去重",
        config: {
          where: { fn: "gte", args: [{ col: "value" }, { lit: 0 }] },
          dedup: {
            keys: ["canonicalUrl"],
            orderBy: "eventTime",
            keep: "last",
          },
        },
      },
      {
        id: "arxivClean",
        kind: "filter",
        title: "arXiv 论文 ID 规范 URL 去重",
        config: {
          where: { fn: "gte", args: [{ col: "value" }, { lit: 0 }] },
          dedup: {
            keys: ["canonicalUrl"],
            orderBy: "eventTime",
            keep: "last",
          },
        },
      },
      {
        id: "topicAgg",
        kind: "group_agg",
        title: "按主题汇总情报计数",
        config: {
          keys: ["topic"],
          measures: [
            { as: "postCount", fn: "count" },
            { as: "uniqueUrls", fn: "distinct_count", col: "canonicalUrl" },
            { as: "meanValue", fn: "mean", col: "value" },
          ],
        },
        inspect: "postCount",
      },
      {
        id: "aiPulseRisk",
        kind: "rule_eval",
        title: "主题热度规则",
        config: {
          ruleId: "aiPulse",
          entity: ["topic"],
          time: "eventTime",
          score: { col: "postCount" },
          direction: "high",
          threshold: 5,
          recover: 1,
          nearMargin: 2,
          policy: FAST_POLICY,
        },
        inspect: "score",
      },
      {
        id: "sinkPulse",
        kind: "alert_sink",
        title: "情报提示投递",
        config: { channel: "inbox" },
      },
    ],
    edges: [
      { id: "e-hn-clean", from: "hnSource", to: "hnClean", port: "out" },
      { id: "e-arxiv-clean", from: "arxivSource", to: "arxivClean", port: "out" },
      { id: "e-hn-agg", from: "hnClean", to: "topicAgg", port: "out" },
      { id: "e-arxiv-agg", from: "arxivClean", to: "topicAgg", port: "out" },
      { id: "e-agg-risk", from: "topicAgg", to: "aiPulseRisk", port: "out" },
      { id: "e-risk-sink", from: "aiPulseRisk", to: "sinkPulse", port: "out" },
    ],
    triggers: [
      { kind: "manual" },
      { kind: "cron", utc: "*/15 * * * *", enabled: true },
    ],
    taps: [],
    suppressedSentinels: [],
  });
}

function buildOpenSky(): PublicTemplateDefinition {
  const ir = openSkyIr();
  return {
    slug: "opensky",
    packId: "public_opensky_radar_v1",
    title: "空域实时雷达态势流",
    intent: "OpenSky 中欧繁忙空域实时态势（观察提示，不用于飞行决策）",
    description:
      "固定中欧区域 OpenSky 实时雷达状态，过滤无效定位/过期点并去重，派生急降与速度/高度特征，按空域聚合后触发提示。",
    templateDigest: hashCanonical(ir),
    ir,
  };
}

function buildAiPulse(): PublicTemplateDefinition {
  const ir = aiPulseIr();
  return {
    slug: "ai-pulse",
    packId: "public_ai_pulse_v1",
    title: "AI 前沿情报与舆情波动流",
    intent: "HN 新帖与 arXiv cs.AI/cs.LG 最新提交的主题热度观察",
    description:
      "并行读取 HN 新帖前 15 条（并发 2）与 arXiv 最新 12 篇提交，规范 URL 去重后按 topic 聚合计数；聚合前原帖可通过 Side-Tap 留存。",
    templateDigest: hashCanonical(ir),
    ir,
  };
}

export const OPENSKY_TEMPLATE = buildOpenSky();
export const AI_PULSE_TEMPLATE = buildAiPulse();

export const PUBLIC_TEMPLATES: Record<PublicTemplateSlug, PublicTemplateDefinition> = {
  opensky: OPENSKY_TEMPLATE,
  "ai-pulse": AI_PULSE_TEMPLATE,
};

export function publicTemplateBySlug(slug: string): PublicTemplateDefinition | null {
  return (PUBLIC_TEMPLATES as Record<string, PublicTemplateDefinition>)[slug] ?? null;
}

export function isPublicTemplateSlug(slug: string): slug is PublicTemplateSlug {
  return slug === "opensky" || slug === "ai-pulse";
}
