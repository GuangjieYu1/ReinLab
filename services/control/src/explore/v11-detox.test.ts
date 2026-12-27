import { describe, expect, it, vi } from "vitest";
import type { ContractResult, EvidencePackManifest, ExplorePlan, WeatherView } from "@reinlab/contracts";
import { validateDeliverySchema, validateSwarmContract } from "../swarm/contract";
import {
  applyContractResultToExplorePlan,
  buildExploreSwarmContract,
  extractBriefFromContractResult,
} from "./swarm-contract";
import { auditPlanPitfalls, resolvePlanBSwap } from "./pitfalls";
import { renderOfflineDecisionCardHtml } from "./decision-card";

const BEIJING_PLAN: ExplorePlan = {
  dossierId: "11111111-1111-4111-8111-111111111111",
  revision: 2,
  state: "draft",
  destination: {
    name: "北京东城",
    center: [116.397, 39.9163],
    timezone: "Asia/Shanghai",
  },
  days: ["2026-12-28"], // 周一
  kinds: ["travel"],
  feel: null,
  people: [],
  gear: [],
  stops: [
    {
      id: "stop-palace",
      kind: "spot",
      category: "museum",
      state: "confirmed",
      name: "故宫博物院",
      geometry: { type: "Point", coordinates: [116.397026, 39.918058] },
      day: "2026-12-28", // 周一
      window: { start: "2026-12-28T09:00:00+08:00", end: "2026-12-28T11:30:00+08:00" },
      reason: "经典红墙古建与珍宝馆",
      refs: [],
      source: "user",
      detail: {
        logistics: {
          closedWeekdays: [1],
          releaseLeadDays: 7,
          releaseTime: "20:00",
          securityMin: 35,
          queueMin: 20,
          indoor: false,
        },
        planB: [
          {
            id: "pb-natmuseum",
            name: "王府井嘉德艺术中心",
            category: "museum",
            coordinates: [116.4085, 39.9242],
            indoor: true,
            distanceM: 1150,
            reason: "周一可确认特展或室内看展避雨",
            risk: "green",
            verdict: "室内展馆空间舒适，口碑稳定。",
          },
        ],
      },
    },
    {
      id: "stop-duck",
      kind: "spot",
      category: "food",
      state: "confirmed",
      name: "四季民福烤鸭店（故宫店）",
      geometry: { type: "Point", coordinates: [116.4036, 39.9167] },
      day: "2026-12-28",
      window: { start: "2026-12-28T11:50:00+08:00", end: "2026-12-28T13:10:00+08:00" },
      reason: "景观点烤鸭热门店",
      refs: [],
      source: "user",
      detail: {
        detox: {
          risk: "yellow",
          shillRisk: "medium",
          shillSignals: ["大量打卡送甜品式模板五星好评"],
          sarcasmSignals: ["非常推荐，建议大家饭点来帮我把号排到明年"],
          trend: {
            status: "stable",
            windowDays: 90,
            summary: "出品整体稳，但节假日等位时长继续拉长",
            trigger: "排队拉长",
          },
          complaints: [
            {
              text: "饭点等位普遍 2–3 小时，现场取号易崩心态",
              quote: "上午十点半取号，下午一点半才吃上",
              sourceName: "携程点评",
              sourceUrl: "https://you.ctrip.com/food/beijing1/12137271.html",
            },
          ],
          verdict: "烤鸭出品稳，但故宫店饭点排队太夸张，强烈建议 14:00 后错峰或转灯市口店。",
          avoid: "不要 11:30–13:00 卡饭点现场空降排队",
          queueTip: "10:15 前公众号/现场先拿号，或改去灯市口店省 1.5 小时",
        },
        logistics: {
          queueMin: 120,
          securityMin: 0,
          indoor: true,
        },
        planB: [
          {
            id: "pb-dengshikou",
            name: "四季民福烤鸭店（灯市口店）",
            category: "food",
            coordinates: [116.4162, 39.9179],
            indoor: true,
            distanceM: 1100,
            reason: "同品牌口味一致，排队少一半以上",
            risk: "green",
            verdict: "同出品少排队，适合赶行程。",
          },
        ],
      },
    },
  ],
  routes: [
    {
      from: "stop-palace",
      to: "stop-duck",
      mode: "walking",
      geometry: {
        type: "LineString",
        coordinates: [
          [116.397026, 39.918058],
          [116.4036, 39.9167],
        ],
      },
      distanceM: 820,
      durationS: 720, // 12 min
      source: { name: "高德步行" },
    },
  ],
  conflicts: [],
  updatedAt: "2026-12-27T00:00:00Z",
};

const ITEM_WEBPAGE = "c".repeat(64);
const SAMPLE_MANIFEST: EvidencePackManifest = {
  runId: "22222222-2222-4222-8222-222222222222",
  dossierId: "33333333-3333-4333-8333-333333333333",
  version: 1,
  freezeSeq: 10,
  createdAt: "2026-12-27T10:00:00Z",
  items: [
    {
      itemId: ITEM_WEBPAGE,
      evidenceId: "ev-rev-1",
      docId: "doc-rev-1",
      probeId: "probe-rev-1",
      targetId: "stop-duck",
      requirementId: "req_audit_reviews",
      kind: "readable_webpage",
      tag: "social_or_review",
      sha256: ITEM_WEBPAGE,
      mime: "text/markdown",
      bytes: 1200,
      sourceUrl: "https://you.ctrip.com/food/beijing1/12137271.html",
      finalUrl: "https://you.ctrip.com/food/beijing1/12137271.html",
      fetchedAt: "2026-12-27T09:50:00Z",
      measurements: { chars: 1200 },
      downloadUrl: `/v1/swarm/runs/22222222-2222-4222-8222-222222222222/evidence-packs/1/items/${ITEM_WEBPAGE}`,
    },
  ],
};

function makeFakeDb(initialPlan: ExplorePlan) {
  let doc = {
    destination: initialPlan.destination,
    days: initialPlan.days,
    kinds: initialPlan.kinds,
    feel: initialPlan.feel,
    people: initialPlan.people,
    gear: initialPlan.gear,
    stops: structuredClone(initialPlan.stops),
    routes: structuredClone(initialPlan.routes),
    conflicts: [],
    canvas: [],
    lastViewport: null,
    basemap: "vector" as const,
  };
  let revision = initialPlan.revision;
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      const q = sql.toLowerCase();
      if (q.includes("from dossier")) return { rows: [{ id: initialPlan.dossierId, bench: "exploration" }] };
      if (q.includes("from explore_plan")) {
        return { rows: [{ revision, state: "draft", document: doc, updated_at: new Date().toISOString(), next_check_at: null }] };
      }
      if (q.includes("update explore_plan")) {
        revision = Number(params[2]);
        doc = JSON.parse(String(params[4]));
        return { rows: [] };
      }
      if (q.includes("insert into explore_op")) return { rows: [{ seq: "1" }] };
      return { rows: [] };
    },
  };
  return {
    db: {
      withAccount: async <T>(_a: string, fn: (c: any) => Promise<T>) => fn(client),
      withAccountSnapshot: async <T>(_a: string, fn: (c: any) => Promise<T>) => fn(client),
    } as any,
    getDoc: () => doc,
  };
}

describe("EXPL v1.1：评论区验毒契约、隐性坑审计、Plan B 重排与离线决策卡", () => {
  it("Batch 1：探店/验毒 discovery、audit、旅拍 discovery 契约全过 validateSwarmContract 与 Ajv strict", () => {
    const foodDiscovery = buildExploreSwarmContract({
      plan: BEIJING_PLAN,
      mode: "discovery",
      question: "调研北京东城值得去的烤鸭餐馆与博物馆，做小红书和大众点评评论区验毒避雷",
    });
    expect(validateSwarmContract(foodDiscovery).mode).toBe("discovery");
    expect(foodDiscovery.coverageDimensions.some((d) => d.id === "review_detox")).toBe(true);

    const photoDiscovery = buildExploreSwarmContract({
      plan: BEIJING_PLAN,
      mode: "discovery",
      question: "寻找适合 85mm 人像逆光的 4 个室外建筑机位",
    });
    expect(validateSwarmContract(photoDiscovery).mode).toBe("discovery");
    expect(photoDiscovery.assetRequirements.some((r) => r.kind === "high_res_image")).toBe(true);

    const audit = buildExploreSwarmContract({ plan: BEIJING_PLAN, mode: "audit" });
    expect(validateSwarmContract(audit).mode).toBe("audit");
    expect(audit.coverageDimensions.some((d) => d.id === "review_detox")).toBe(true);
    const validateAudit = validateDeliverySchema(audit.deliverySchema);

    const sampleAuditData = {
      summary: "故宫周一闭馆需改期；四季民福故宫店饭点排队 2–3 小时。",
      unknowns: ["当日特展现场余票未知"],
      targetResults: [
        {
          targetId: "stop-duck",
          category: "food",
          verdict: "adjust",
          findings: ["饭点等位超 2 小时，建议错峰或换灯市口店"],
          detox: {
            risk: "yellow",
            shillRisk: "medium",
            shillSignals: ["打卡送甜品模板好评偏多"],
            sarcasmSignals: ["非常推荐饭点来排队体验人生"],
            trend: { status: "stable", windowDays: 90, summary: "出品稳但等位更久", trigger: "排队增长" },
            complaints: [
              { text: "午市等位 2.5 小时起步", quote: "10:30 取号 13:20 才吃上", evidenceId: "ev-rev-1" },
            ],
            verdict: "值得吃但别饭点硬等，14:00 错峰或换灯市口店。",
            avoid: "避开 11:30–13:00 现场空降",
            queueTip: "10:15 前取号或改灯市口店",
          },
          logistics: { queueMin: 120, securityMin: 0, indoor: true },
          planB: [
            {
              id: "pb-1",
              name: "四季民福（灯市口店）",
              category: "food",
              coordinates: [116.4162, 39.9179],
              indoor: true,
              distanceM: 1100,
              reason: "同口味排队减半",
              risk: "green",
              verdict: "省 1.5 小时等位",
            },
          ],
          stopPatch: null,
          refAssets: [],
          replacementSpot: null,
        },
        {
          // 无任何证据与信号的假验毒必须自动降级为 unknown
          targetId: "stop-palace",
          category: "museum",
          verdict: "ok",
          findings: ["常规核查"],
          detox: {
            risk: "green",
            shillRisk: "low",
            verdict: "口碑极佳",
          },
        },
      ],
    };
    expect(validateAudit(sampleAuditData), JSON.stringify(validateAudit.errors)).toBe(true);
  });

  it("Batch 1：applyContractResultToExplorePlan 绑定 Evidence Pack 原帖链接、落库 detox/logistics/planB，且无证据裁决降级 unknown", async () => {
    const result: ContractResult = {
      runId: SAMPLE_MANIFEST.runId,
      version: 1,
      reportRef: "report:1",
      evidencePackRef: "pack:1",
      data: {
        summary: "验毒完成",
        unknowns: [],
        targetResults: [
          {
            targetId: "stop-duck",
            category: "food",
            verdict: "adjust",
            findings: ["排队过长"],
            detox: {
              risk: "yellow",
              shillRisk: "medium",
              sarcasmSignals: ["建议饭点来排队"],
              complaints: [{ text: "等位 2.5 小时", evidenceId: "ev-rev-1" }],
              verdict: "错峰吃更稳",
            },
            logistics: { queueMin: 150, indoor: true },
          },
          {
            targetId: "stop-palace",
            category: "museum",
            verdict: "ok",
            findings: [],
            detox: {
              risk: "green",
              shillRisk: "low",
              verdict: "无证据假绿灯",
            },
          },
        ],
      },
      gaps: [],
      schemaErrors: [],
      bindings: [],
    };

    const brief = extractBriefFromContractResult({
      contractResult: result,
      runId: SAMPLE_MANIFEST.runId,
      mode: "audit",
      manifest: SAMPLE_MANIFEST,
    });
    expect(brief.targetResults?.[0].detox?.complaints?.[0].sourceUrl).toBe(
      "https://you.ctrip.com/food/beijing1/12137271.html",
    );
    expect(brief.targetResults?.[1].detox?.risk).toBe("unknown");

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("NO_NETWORK"));
    try {
      const env = makeFakeDb(BEIJING_PLAN);
      const applied = await applyContractResultToExplorePlan({
        db: env.db,
        account: "acct-1",
        dossierId: BEIJING_PLAN.dossierId,
        runId: SAMPLE_MANIFEST.runId,
        contractResult: result,
        mode: "audit",
        loadManifest: async () => SAMPLE_MANIFEST,
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(applied.updatedSpots).toBe(2);
      const duck = env.getDoc().stops.find((s) => s.id === "stop-duck");
      const palace = env.getDoc().stops.find((s) => s.id === "stop-palace");
      expect(duck?.category).toBe("food");
      expect(duck?.detail?.detox?.complaints?.[0].sourceUrl).toBe(
        "https://you.ctrip.com/food/beijing1/12137271.html",
      );
      expect(duck?.detail?.logistics?.queueMin).toBe(150);
      expect(palace?.detail?.detox?.risk).toBe("unknown");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("Batch 2：隐性坑引擎精准识别周一闭馆、提前7天20:00放票、排队耗散与下雨室内Plan B，并支持一键原子替换", () => {
    const rainyWx: WeatherView = {
      state: "ok",
      fetchedAt: "2026-12-20T08:00:00Z",
      source: { name: "Open-Meteo" },
      nextCheckAt: null,
      destination: null,
      byStop: [
        {
          stopId: "stop-palace",
          at: [116.397, 39.918],
          hours: [
            { at: "2026-12-28T10:00:00+08:00", cloud: 95, precipProb: 75, precipMm: 2.1, wind: 11.5, gust: 16, temp: -1 },
          ],
        },
      ],
    };

    const pitfalls = auditPlanPitfalls({
      plan: BEIJING_PLAN,
      weather: rainyWx,
      now: new Date("2026-12-20T12:00:00+08:00"),
      timezone: "Asia/Shanghai",
    });

    const kinds = new Set(pitfalls.map((p) => p.kind));
    expect(kinds.has("closed_day")).toBe(true);
    expect(kinds.has("ticket_release")).toBe(true);
    expect(kinds.has("queue_overrun")).toBe(true);
    expect(kinds.has("weather_plan_b")).toBe(true);
    const ticket = pitfalls.find((p) => p.kind === "ticket_release");
    expect(ticket?.dueAt).toBe("2026-12-21T20:00:00+08:00");
    expect(ticket?.countdownText).toContain("距开抢");

    // 改到周二（2026-12-29）后周一闭馆告警消失
    const tuesdayPlan: ExplorePlan = {
      ...BEIJING_PLAN,
      days: ["2026-12-29"],
      stops: BEIJING_PLAN.stops.map((s) => ({ ...s, day: "2026-12-29" })),
    };
    const tuesdayPitfalls = auditPlanPitfalls({
      plan: tuesdayPlan,
      now: new Date("2026-12-20T12:00:00+08:00"),
      timezone: "Asia/Shanghai",
    });
    expect(tuesdayPitfalls.some((p) => p.kind === "closed_day")).toBe(false);

    // 现场下雨一键换室内 Plan B
    const swapped = resolvePlanBSwap({
      plan: BEIJING_PLAN,
      stopId: "stop-palace",
      trigger: "rain",
    });
    expect(swapped.selected.name).toBe("王府井嘉德艺术中心");
    expect(swapped.selected.indoor).toBe(true);
    expect(swapped.ops[0].op).toBe("stop.update");
    const patch = (swapped.ops[0] as any).patch;
    expect(patch.detail.replacedFrom.name).toBe("故宫博物院");
    expect(patch.detail.replacedFrom.trigger).toBe("rain");
  });

  it("Batch 3：离线决策卡输出单文件 HTML、严格 XSS 转义、打印样式与高德 GCJ-02 导航", () => {
    const xssPlan: ExplorePlan = {
      ...BEIJING_PLAN,
      stops: [
        {
          ...BEIJING_PLAN.stops[1],
          name: '四季民福<script>alert("xss")</script>',
        },
      ],
    };
    const html = renderOfflineDecisionCardHtml({
      title: "北京防踩坑 <test>",
      plan: xssPlan,
      generatedAt: new Date("2026-12-27T12:00:00Z"),
    });
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("@media print");
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;script&gt;alert");
    expect(html).toContain("https://uri.amap.com/marker?position=");
    expect(html).toContain("四季民福烤鸭店（灯市口店）");
    expect(html).toContain("错峰");
  });
});
