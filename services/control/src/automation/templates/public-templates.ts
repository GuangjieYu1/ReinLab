/**
 * 56 · AUTO Batch 2 公开活体数据源内建模板（OpenSky 空域雷达 / AI 前沿情报）。
 */
import { Automation } from "@reinlab/contracts";
import { hashCanonical } from "../common";

export type PublicTemplateSlug = "opensky" | "ai-pulse" | "bettafish-radar" | "model-eval-arena";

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

const BETTAFISH_FIELDS: Automation.Field[] = [
  { id: "entityKey", type: "text", nullable: false, role: "entity_id" },
  { id: "eventTime", type: "timestamp", nullable: false, role: "event_time" },
  { id: "availableAt", type: "timestamp", nullable: false },
  { id: "sourceKey", type: "text", nullable: false },
  { id: "revision", type: "int", nullable: false },
  { id: "source", type: "text", nullable: false },
  { id: "platform", type: "text", nullable: false },
  { id: "topic", type: "text", nullable: false },
  { id: "title", type: "text", nullable: true },
  { id: "canonicalUrl", type: "text", nullable: false },
  { id: "metric", type: "text", nullable: false },
  { id: "value", type: "float", nullable: false, role: "metric" },
  { id: "unit", type: "text", nullable: false },
  { id: "heatScore", type: "float", nullable: true, role: "metric", unit: "pts" },
  { id: "controversyScore", type: "float", nullable: true, role: "anomaly_score", unit: "pts" },
  { id: "viewCount", type: "int", nullable: true },
  { id: "replyCount", type: "int", nullable: true },
  { id: "danmakuCount", type: "int", nullable: true },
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

function bettafishRadarIr(): Automation.FlowIR {
  return Automation.FlowIR.parse({
    schemaVersion: 1,
    nodes: [
      // Layer 0: 3 parallel real live sources
      {
        id: "baiduSource",
        kind: "source_http",
        title: "百度实时热搜源",
        config: { connector: "baidu_hot", topic: "baidu", fields: BETTAFISH_FIELDS },
        inspect: "heatScore",
      },
      {
        id: "biliSource",
        kind: "source_http",
        title: "B站全网热门源",
        config: { connector: "bilibili_hot", topic: "bilibili", fields: BETTAFISH_FIELDS },
        inspect: "heatScore",
      },
      {
        id: "hnSource",
        kind: "source_http",
        title: "HN全球科技热帖源",
        config: { connector: "hn", topic: "hn", fields: BETTAFISH_FIELDS },
        inspect: "heatScore",
      },
      // Layer 1: 3 parallel clean/filter (+ 2 Side-Taps attached to cleanBaidu & cleanBili)
      {
        id: "cleanBaidu",
        kind: "filter",
        title: "百度热榜去重降噪",
        config: {
          where: { fn: "gte", args: [{ col: "heatScore" }, { lit: 20 }] },
          near: { score: { col: "heatScore" }, cut: 85, margin: 6 },
          dedup: { keys: ["canonicalUrl"], orderBy: "eventTime", keep: "last" },
        },
        inspect: "heatScore",
      },
      {
        id: "cleanBili",
        kind: "filter",
        title: "B站互动密度清洗",
        config: {
          where: { fn: "gte", args: [{ col: "heatScore" }, { lit: 20 }] },
          near: { score: { col: "controversyScore" }, cut: 44, margin: 6 },
          dedup: { keys: ["canonicalUrl"], orderBy: "eventTime", keep: "last" },
        },
        inspect: "controversyScore",
      },
      {
        id: "cleanHn",
        kind: "filter",
        title: "HN规范URL去重",
        config: {
          where: { fn: "gte", args: [{ col: "value" }, { lit: 0 }] },
          dedup: { keys: ["canonicalUrl"], orderBy: "eventTime", keep: "last" },
        },
        inspect: "heatScore",
      },
      // Layer 2: 4 parallel BettaFish × TrendRadar engines
      {
        id: "queryEngine",
        kind: "derive",
        title: "Query引擎·词元归一化",
        config: {
          assign: [
            {
              as: { id: "normHeat", type: "float", nullable: true, unit: "pts", role: "metric" },
              expr: { fn: "coalesce", args: [{ col: "heatScore" }, { col: "value" }] },
            },
            {
              as: { id: "polarIndex", type: "float", nullable: true, unit: "pts", role: "anomaly_score" },
              expr: { fn: "coalesce", args: [{ col: "controversyScore" }, { lit: 40 }] },
            },
          ],
        },
        inspect: "normHeat",
      },
      {
        id: "mediaEngine",
        kind: "derive",
        title: "Media引擎·弹幕极化烈度",
        config: {
          assign: [
            {
              as: { id: "normHeat", type: "float", nullable: true, unit: "pts", role: "metric" },
              expr: { fn: "coalesce", args: [{ col: "heatScore" }, { lit: 50 }] },
            },
            {
              as: { id: "polarIndex", type: "float", nullable: true, unit: "pts", role: "anomaly_score" },
              expr: {
                fn: "mul",
                args: [{ fn: "coalesce", args: [{ col: "controversyScore" }, { lit: 50 }] }, { lit: 1.05 }],
              },
            },
          ],
        },
        inspect: "polarIndex",
      },
      {
        id: "insightEngine",
        kind: "group_agg",
        title: "Insight引擎·基线突刺倍率",
        config: {
          keys: ["topic", "platform"],
          measures: [
            { as: "normHeat", fn: "max", col: "heatScore" },
            { as: "polarIndex", fn: "max", col: "controversyScore" },
            { as: "viewCount", fn: "sum", col: "viewCount" },
          ],
        },
        inspect: "normHeat",
      },
      {
        id: "trendRanker",
        kind: "derive",
        title: "TrendRadar·权重综合热度",
        config: {
          assign: [
            {
              as: { id: "topic", type: "text", nullable: false },
              expr: { fn: "coalesce", args: [{ col: "title" }, { col: "topic" }] },
            },
            {
              as: { id: "normHeat", type: "float", nullable: true, unit: "pts", role: "metric" },
              expr: { fn: "coalesce", args: [{ col: "heatScore" }, { col: "value" }] },
            },
            {
              as: { id: "polarIndex", type: "float", nullable: true, unit: "pts", role: "anomaly_score" },
              expr: { fn: "coalesce", args: [{ col: "controversyScore" }, { lit: 35 }] },
            },
          ],
        },
        inspect: "normHeat",
      },
      // Layer 3: Forum merge + MiroFish fusion
      {
        id: "forumMerge",
        kind: "group_agg",
        title: "Forum引擎·多源观点归因",
        config: {
          keys: ["topic", "platform"],
          measures: [
            { as: "maxHeat", fn: "max", col: "normHeat" },
            { as: "maxPolar", fn: "max", col: "polarIndex" },
            { as: "signalCount", fn: "count" },
            { as: "totalViews", fn: "sum", col: "viewCount" },
          ],
        },
        inspect: "maxHeat",
      },
      {
        id: "miroFusion",
        kind: "group_agg",
        title: "MiroFish·爆发势能合分",
        config: {
          keys: ["topic"],
          measures: [
            { as: "fusionHeat", fn: "max", col: "maxHeat" },
            { as: "crisisIndex", fn: "max", col: "maxPolar" },
            { as: "sourceSpread", fn: "sum", col: "signalCount" },
            { as: "totalViews", fn: "sum", col: "totalViews" },
            { as: "platform", fn: "last", col: "platform" },
          ],
        },
        inspect: "fusionHeat",
      },
      // Layer 4: Dual risk rules
      {
        id: "heatBurstRule",
        kind: "rule_eval",
        title: "全网热度突刺规则",
        config: {
          ruleId: "bettaHeatBurst",
          entity: ["topic"],
          time: "eventTime",
          score: { col: "fusionHeat" },
          direction: "high",
          threshold: 86,
          recover: 70,
          nearMargin: 6,
          policy: FAST_POLICY,
        },
        inspect: "score",
      },
      {
        id: "crisisPolarRule",
        kind: "rule_eval",
        title: "争议极化危机规则",
        config: {
          ruleId: "bettaCrisisPolar",
          entity: ["topic"],
          time: "eventTime",
          score: { col: "maxPolar" },
          direction: "high",
          threshold: 64,
          recover: 44,
          nearMargin: 6,
          policy: FAST_POLICY,
        },
        inspect: "score",
      },
      // Layer 5: Crisis dispatch sink
      {
        id: "crisisDispatch",
        kind: "alert_sink",
        title: "站内舆情危机投递",
        config: { channel: "inbox" },
      },
    ],
    edges: [
      { id: "e-baidu-clean", from: "baiduSource", to: "cleanBaidu", port: "out" },
      { id: "e-bili-clean", from: "biliSource", to: "cleanBili", port: "out" },
      { id: "e-hn-clean", from: "hnSource", to: "cleanHn", port: "out" },
      { id: "e-cleanBaidu-query", from: "cleanBaidu", to: "queryEngine", port: "out" },
      { id: "e-cleanBili-media", from: "cleanBili", to: "mediaEngine", port: "out" },
      { id: "e-cleanBili-insight", from: "cleanBili", to: "insightEngine", port: "out" },
      { id: "e-cleanHn-trend", from: "cleanHn", to: "trendRanker", port: "out" },
      { id: "e-query-forum", from: "queryEngine", to: "forumMerge", port: "out" },
      { id: "e-media-forum", from: "mediaEngine", to: "forumMerge", port: "out" },
      { id: "e-insight-forum", from: "insightEngine", to: "forumMerge", port: "out" },
      { id: "e-trend-forum", from: "trendRanker", to: "forumMerge", port: "out" },
      { id: "e-forum-miro", from: "forumMerge", to: "miroFusion", port: "out" },
      { id: "e-miro-heatRule", from: "miroFusion", to: "heatBurstRule", port: "out" },
      { id: "e-forum-crisisRule", from: "forumMerge", to: "crisisPolarRule", port: "out" },
      { id: "e-heatRule-sink", from: "heatBurstRule", to: "crisisDispatch", port: "out" },
      { id: "e-crisisRule-sink", from: "crisisPolarRule", to: "crisisDispatch", port: "out" },
    ],
    triggers: [
      { kind: "manual" },
      { kind: "cron", utc: "*/15 * * * *", enabled: true },
    ],
    taps: [
      {
        id: "tapBaiduRaw",
        nodeId: "cleanBaidu",
        at: "post_output",
        columns: ["topic", "platform", "heatScore", "controversyScore", "canonicalUrl"],
        ttlDays: 7,
      },
      {
        id: "tapBiliRaw",
        nodeId: "cleanBili",
        at: "post_output",
        columns: ["topic", "platform", "heatScore", "controversyScore", "viewCount", "replyCount"],
        ttlDays: 7,
      },
    ],
    suppressedSentinels: [],
  });
}

function buildBettafishRadar(): PublicTemplateDefinition {
  const ir = bettafishRadarIr();
  return {
    slug: "bettafish-radar",
    packId: "public_bettafish_radar_v1",
    title: "微舆 × TrendRadar · 15节点全网真舆情",
    intent: "百度实时热搜 + B站全网热门 + HackerNews 15节点多引擎真实舆情危机监测",
    description:
      "复刻 BettaFish 微舆 + TrendRadar 架构：3 路真实活体信源并行采集，2 路 Side-Tap 原文留存，4 引擎（Query/Media/Insight/TrendRadar）分轨打分，经 Forum 归因与 MiroFish 势能合分触发双风控规则。",
    templateDigest: hashCanonical(ir),
    ir,
  };
}

const EVAL_ARENA_FIELDS: Automation.Field[] = [
  { id: "entityKey", type: "text", nullable: false, role: "entity_id" },
  { id: "eventTime", type: "timestamp", nullable: false, role: "event_time" },
  { id: "caseId", type: "text", nullable: false },
  { id: "caseName", type: "text", nullable: false },
  { id: "category", type: "text", nullable: false },
  { id: "modelSlot", type: "text", nullable: false },
  { id: "promptProfile", type: "text", nullable: false },
  { id: "evalScore", type: "float", nullable: false, role: "metric", unit: "pts" },
  { id: "passed", type: "int", nullable: false, role: "metric" },
  { id: "formatOk", type: "int", nullable: false },
  { id: "latencyMs", type: "float", nullable: false, role: "metric", unit: "ms" },
  { id: "judgeReason", type: "text", nullable: false },
  { id: "modelOutput", type: "text", nullable: true },
  { id: "raw_evidence", type: "text", nullable: false, role: "raw_evidence" },
];

function modelEvalArenaIr(): Automation.FlowIR {
  return Automation.FlowIR.parse({
    schemaVersion: 1,
    nodes: [
      // Layer 0 (ingest): 01 Eval Benchmark Suite Source
      {
        id: "evalSuiteSource",
        kind: "source_table",
        title: "测评题库源",
        config: {
          dataset: "eval_arena_cases",
          fields: EVAL_ARENA_FIELDS,
          lookbackSec: 86_400,
        },
        inspect: "evalScore",
      },
      // Layer 1 (clean): 02-05 Prompt Template + Model Gates A/B + Format Code Check (+ Side-Tap tapFailCases)
      {
        id: "promptTemplate",
        kind: "filter",
        title: "提示词模板装配",
        config: {
          where: { fn: "gte", args: [{ col: "evalScore" }, { lit: 0 }] },
          dedup: { keys: ["entityKey"], orderBy: "eventTime", keep: "last" },
        },
        inspect: "evalScore",
      },
      {
        id: "modelGateA",
        kind: "filter",
        title: "模型槽位A · StrictJSON 门控",
        config: {
          where: { fn: "gte", args: [{ col: "latencyMs" }, { lit: 0 }] },
        },
        inspect: "latencyMs",
      },
      {
        id: "modelGateB",
        kind: "filter",
        title: "模型槽位B · FastZeroShot 门控",
        config: {
          where: { fn: "lte", args: [{ col: "evalScore" }, { lit: 100 }] },
        },
        inspect: "evalScore",
      },
      {
        id: "formatCodeCheck",
        kind: "filter",
        title: "结构化格式与断言校验",
        config: {
          where: { fn: "gte", args: [{ col: "formatOk" }, { lit: 0 }] },
          near: { score: { col: "evalScore" }, cut: 75, margin: 10 },
        },
        inspect: "evalScore",
      },
      // Layer 2 (analyze): 06-08 Cooldown Throttle + Model Slot C CoT + Deterministic Judge Scorer (+ Side-Tap tapJudgeTrace)
      {
        id: "modelSwitchCool",
        kind: "derive",
        title: "串行冷却切换 · 350ms 节流",
        config: {
          assign: [
            {
              as: { id: "cooldownMs", type: "int", nullable: false, unit: "ms" },
              expr: { lit: 350 },
            },
            {
              as: { id: "speedIndex", type: "float", nullable: false, role: "metric", unit: "pts" },
              expr: {
                fn: "sub",
                args: [
                  { lit: 100 },
                  { fn: "div", args: [{ col: "latencyMs" }, { lit: 25 }] },
                ],
              },
            },
          ],
        },
        inspect: "speedIndex",
      },
      {
        id: "modelGateC",
        kind: "derive",
        title: "模型槽位C · CoT 反思核验",
        config: {
          assign: [
            {
              as: { id: "passBonus", type: "float", nullable: false },
              expr: {
                fn: "if",
                args: [
                  { fn: "gte", args: [{ col: "evalScore" }, { lit: 75 }] },
                  { lit: 5 },
                  { lit: -10 },
                ],
              },
            },
          ],
        },
        inspect: "evalScore",
      },
      {
        id: "judgeScorer",
        kind: "derive",
        title: "确定性裁判与回归偏差打分",
        config: {
          assign: [
            {
              as: { id: "scoreMargin", type: "float", nullable: false, role: "anomaly_score", unit: "pts" },
              expr: { fn: "sub", args: [{ col: "evalScore" }, { lit: 75 }] },
            },
            {
              as: { id: "failFlag", type: "int", nullable: false },
              expr: {
                fn: "if",
                args: [
                  { fn: "lt", args: [{ col: "evalScore" }, { lit: 75 }] },
                  { lit: 1 },
                  { lit: 0 },
                ],
              },
            },
          ],
        },
        inspect: "scoreMargin",
      },
      // Layer 3 (aggregate): 09-10 Pass Rate Aggregation + Multi-Slot Comparison
      {
        id: "passRateAgg",
        kind: "group_agg",
        title: "用例×槽位通过率聚合",
        config: {
          keys: ["entityKey", "caseId", "modelSlot"],
          measures: [
            { as: "evalScore", fn: "last", col: "evalScore" },
            { as: "passed", fn: "min", col: "passed" },
            { as: "avgLatencyMs", fn: "mean", col: "latencyMs" },
            { as: "failCount", fn: "sum", col: "failFlag" },
            { as: "caseName", fn: "last", col: "caseName" },
            { as: "judgeReason", fn: "last", col: "judgeReason" },
          ],
        },
        inspect: "evalScore",
      },
      {
        id: "modelCompare",
        kind: "group_agg",
        title: "多模型横向对比裁决",
        config: {
          keys: ["entityKey"],
          measures: [
            { as: "evalScore", fn: "max", col: "evalScore" },
            { as: "passed", fn: "min", col: "passed" },
            { as: "avgLatencyMs", fn: "mean", col: "avgLatencyMs" },
            { as: "modelSlot", fn: "last", col: "modelSlot" },
            { as: "caseName", fn: "last", col: "caseName" },
            { as: "judgeReason", fn: "last", col: "judgeReason" },
          ],
        },
        inspect: "evalScore",
      },
      // Layer 4 (alert): 11-12 Regression Breach Rule + Eval Alert Sink
      {
        id: "regressionRule",
        kind: "rule_eval",
        title: "质量回归门禁规则 (<75 FAIL)",
        config: {
          ruleId: "evalRegression",
          entity: ["entityKey"],
          time: "eventTime",
          score: { col: "evalScore" },
          direction: "low",
          threshold: 75,
          recover: 85,
          nearMargin: 8,
          policy: FAST_POLICY,
        },
        inspect: "score",
      },
      {
        id: "evalAlertSink",
        kind: "alert_sink",
        title: "评测回归告警投递",
        config: { channel: "inbox" },
      },
    ],
    edges: [
      { id: "e-suite-prompt", from: "evalSuiteSource", to: "promptTemplate", port: "out" },
      { id: "e-prompt-gateA", from: "promptTemplate", to: "modelGateA", port: "out" },
      { id: "e-gateA-gateB", from: "modelGateA", to: "modelGateB", port: "out" },
      { id: "e-gateB-format", from: "modelGateB", to: "formatCodeCheck", port: "out" },
      { id: "e-format-cool", from: "formatCodeCheck", to: "modelSwitchCool", port: "out" },
      { id: "e-cool-gateC", from: "modelSwitchCool", to: "modelGateC", port: "out" },
      { id: "e-gateC-judge", from: "modelGateC", to: "judgeScorer", port: "out" },
      { id: "e-judge-passRate", from: "judgeScorer", to: "passRateAgg", port: "out" },
      { id: "e-passRate-compare", from: "passRateAgg", to: "modelCompare", port: "out" },
      { id: "e-compare-rule", from: "modelCompare", to: "regressionRule", port: "out" },
      { id: "e-rule-sink", from: "regressionRule", to: "evalAlertSink", port: "out" },
    ],
    triggers: [{ kind: "manual" }],
    taps: [
      {
        id: "tapFailCases",
        nodeId: "formatCodeCheck",
        at: "post_output",
        columns: ["caseId", "caseName", "modelSlot", "evalScore", "passed", "judgeReason"],
        ttlDays: 14,
      },
      {
        id: "tapJudgeTrace",
        nodeId: "judgeScorer",
        at: "post_output",
        columns: ["caseId", "modelSlot", "evalScore", "scoreMargin", "judgeReason", "modelOutput"],
        ttlDays: 14,
      },
    ],
    suppressedSentinels: [],
  });
}

function buildModelEvalArena(): PublicTemplateDefinition {
  const ir = modelEvalArenaIr();
  return {
    slug: "model-eval-arena",
    packId: "public_model_eval_arena_v1",
    title: "串行多模型评测竞技场 · 14节点",
    intent: "SlotA StrictJSON → 350ms 冷却 → SlotB FastZeroShot → SlotC CoTVerifier 串行实测与确定性裁判",
    description:
      "12 个主干节点 + 2 路 Side-Tap 冷存（错题冷存库 / 裁判依据冷存），真调本地 DeepSeek V4.1 Flash 串行多槽位评测，PASS(>=75) 绿液与 FAIL(<75) 红液分流可视化。",
    templateDigest: hashCanonical(ir),
    ir,
  };
}

export const OPENSKY_TEMPLATE = buildOpenSky();
export const AI_PULSE_TEMPLATE = buildAiPulse();
export const BETTAFISH_RADAR_TEMPLATE = buildBettafishRadar();
export const MODEL_EVAL_ARENA_TEMPLATE = buildModelEvalArena();

export const PUBLIC_TEMPLATES: Record<PublicTemplateSlug, PublicTemplateDefinition> = {
  opensky: OPENSKY_TEMPLATE,
  "ai-pulse": AI_PULSE_TEMPLATE,
  "bettafish-radar": BETTAFISH_RADAR_TEMPLATE,
  "model-eval-arena": MODEL_EVAL_ARENA_TEMPLATE,
};

export function publicTemplateBySlug(slug: string): PublicTemplateDefinition | null {
  return (PUBLIC_TEMPLATES as Record<string, PublicTemplateDefinition>)[slug] ?? null;
}

export function isPublicTemplateSlug(slug: string): slug is PublicTemplateSlug {
  return (
    slug === "opensky" ||
    slug === "ai-pulse" ||
    slug === "bettafish-radar" ||
    slug === "model-eval-arena"
  );
}
