import { describe, expect, it, vi } from "vitest";
import type { ContractResult, EvidencePackManifest, ExplorePlan } from "@reinlab/contracts";
import { validateDeliverySchema, validateSwarmContract } from "../src/swarm/contract";
import {
  applyContractResultToExplorePlan,
  buildExploreSwarmContract,
  extractBriefFromContractResult,
  formatExplorePlanSummary,
} from "../src/explore/swarm-contract";
import type { ExploreStorage } from "../src/explore/refs";

const SAMPLE_PLAN: ExplorePlan = {
  dossierId: "11111111-1111-4111-8111-111111111111",
  revision: 4,
  state: "draft",
  destination: {
    name: "大连星海广场",
    center: [121.5917, 38.8825],
    timezone: "Asia/Shanghai",
  },
  days: ["2026-12-16"],
  kinds: ["portrait"],
  feel: {
    observations: [{ text: "清冷冬日海景与电影感长焦压缩" }],
    guesses: [{ text: "蓝调时刻暖色建筑与深蓝天空对比" }],
  },
  people: [
    {
      profileId: "p-1",
      type: "model",
      updatedAt: "2026-12-10T00:00:00Z",
      data: { name: "小鹿", heightCm: 165, style: ["文艺", "日系"] } as any,
    },
  ],
  gear: [
    {
      profileId: "g-1",
      type: "gear",
      updatedAt: "2026-12-10T00:00:00Z",
      data: { name: "Sony A7C2 + 35mm F1.4 + 85mm F1.8", focalMm: [35, 85], maxAperture: 1.4 } as any,
    },
  ],
  stops: [
    {
      id: "stop-1",
      kind: "spot",
      name: "港东五街打卡点",
      state: "confirmed",
      geometry: { type: "Point", coordinates: [121.6825, 38.9135] },
      day: "2026-12-16",
      window: { start: "2026-12-16T10:30:00+08:00", end: "2026-12-16T11:15:00+08:00" },
      reason: "巨轮与坡道海景",
      facing: 12,
      focal: [85],
      refs: [],
      source: "user",
      detail: { guidance: ["回头整理围巾"] },
    },
    {
      id: "stop-2",
      kind: "spot",
      name: "棒棰岛海滨浴场",
      state: "confirmed",
      geometry: { type: "Point", coordinates: [121.706, 38.879] },
      day: "2026-12-16",
      window: { start: "2026-12-16T09:00:00+08:00", end: "2026-12-16T10:20:00+08:00" },
      reason: "鹅卵石海滩与离岸小岛",
      refs: ["existing-ref-1"],
      source: "user",
      detail: { fallback: "松林道避风", rules: [{ text: "淡季门票 10 元" }] },
    },
  ],
  routes: [],
  conflicts: [],
  updatedAt: "2026-12-14T00:00:00Z",
};

const FAKE_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);
const ITEM_ID_1 = "a".repeat(64);
const ITEM_ID_2 = "b".repeat(64);

const SAMPLE_MANIFEST: EvidencePackManifest = {
  runId: "22222222-2222-4222-8222-222222222222",
  dossierId: "33333333-3333-4333-8333-333333333333",
  version: 1,
  freezeSeq: 42,
  createdAt: "2026-12-17T10:00:00Z",
  items: [
    {
      itemId: ITEM_ID_1,
      evidenceId: "ev-img-1",
      docId: "doc-1",
      probeId: "probe-1",
      targetId: "stop-1",
      requirementId: "req_spot_photo",
      kind: "high_res_image",
      tag: "same_spot",
      sha256: ITEM_ID_1,
      mime: "image/png",
      bytes: FAKE_PNG.length,
      sourceUrl: "https://example.com/spot1.png",
      finalUrl: "https://example.com/spot1.png",
      landingUrl: "https://www.mafengwo.cn/i/12345.html",
      fetchedAt: "2026-12-17T09:59:00Z",
      measurements: { width: 1200, height: 800 },
      downloadUrl: `/v1/swarm/runs/22222222-2222-4222-8222-222222222222/evidence-packs/1/items/${ITEM_ID_1}`,
    },
    {
      itemId: ITEM_ID_2,
      evidenceId: "ev-img-2",
      docId: "doc-2",
      probeId: "probe-2",
      targetId: "spot-new-1",
      requirementId: "req_spot_photo",
      kind: "high_res_image",
      tag: "same_spot",
      sha256: ITEM_ID_2,
      mime: "image/png",
      bytes: FAKE_PNG.length,
      sourceUrl: "https://example.com/spot2.png",
      finalUrl: "https://example.com/spot2.png",
      fetchedAt: "2026-12-17T09:59:00Z",
      measurements: { width: 1400, height: 933 },
      downloadUrl: `/v1/swarm/runs/22222222-2222-4222-8222-222222222222/evidence-packs/1/items/${ITEM_ID_2}`,
    },
  ],
};

function makeFakeDbAndStorage(initialPlan: ExplorePlan) {
  let storedDoc = {
    destination: initialPlan.destination,
    days: initialPlan.days,
    kinds: initialPlan.kinds,
    feel: initialPlan.feel,
    people: initialPlan.people,
    gear: initialPlan.gear,
    stops: structuredClone(initialPlan.stops),
    routes: [],
    conflicts: [],
    canvas: [],
    lastViewport: null,
    basemap: "vector" as const,
  };
  let revision = initialPlan.revision;
  const savedBlobs: Array<{ refId: string; ext: string; bytes: Buffer }> = [];
  const insertedRefs: Array<Record<string, unknown>> = [];

  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      const q = sql.toLowerCase();
      if (q.includes("from dossier")) {
        return { rows: [{ id: initialPlan.dossierId, bench: "exploration" }] };
      }
      if (q.includes("from explore_plan")) {
        return {
          rows: [
            {
              revision,
              state: "draft",
              document: storedDoc,
              updated_at: new Date().toISOString(),
              next_check_at: null,
            },
          ],
        };
      }
      if (q.includes("from explore_ref") && q.includes("select")) {
        return { rows: [] };
      }
      if (q.includes("from explore_book") || q.includes("from explore_op")) {
        return { rows: [] };
      }
      if (q.includes("insert into explore_ref")) {
        const row = {
          id: params[0],
          dossier_id: params[2],
          origin: "web",
          kind: params[3],
          image_path: params[4],
          page_url: params[6],
          page_title: params[7],
          author: params[8],
          platform: params[9],
          taken_at: params[10],
          stop_id: params[11],
        };
        insertedRefs.push(row);
        return { rows: [row] };
      }
      if (q.includes("update explore_plan")) {
        revision = Number(params[2]);
        storedDoc = JSON.parse(String(params[4]));
        return { rows: [] };
      }
      if (q.includes("insert into explore_op")) {
        return { rows: [{ seq: "1" }] };
      }
      return { rows: [] };
    },
  };

  const db = {
    withAccount: async <T>(_account: string, fn: (c: any) => Promise<T>) => fn(client),
    withAccountSnapshot: async <T>(_account: string, fn: (c: any) => Promise<T>) => fn(client),
  } as any;

  const storage: ExploreStorage = {
    saveRef: async (input) => {
      savedBlobs.push({ refId: input.refId, ext: input.ext, bytes: input.bytes });
      return `refs/${input.refId}.${input.ext}`;
    },
    readRef: async () => null,
    removeRef: async () => undefined,
    saveSnapshot: async () => "",
    readSnapshot: async () => null,
    saveBook: async () => "",
    readBook: async () => null,
    savePackAsset: async () => undefined,
    readPackAsset: async () => null,
    saveFontAsset: async () => undefined,
    readFontAsset: async () => null,
  };

  return { db, storage, getDoc: () => storedDoc, savedBlobs, insertedRefs };
}

describe("探索台 Swarm v2 声明式契约与 Evidence Pack 交付", () => {
  it("3 种场景契约（discovery / weatherFallback / audit / supplement）均通过 validateSwarmContract 且带最新 ExplorePlan 上下文", () => {
    const summary = formatExplorePlanSummary(SAMPLE_PLAN);
    expect(summary).toContain("小鹿");
    expect(summary).toContain("Sony A7C2");

    const discovery = buildExploreSwarmContract({ plan: SAMPLE_PLAN, mode: "discovery" });
    expect(discovery.version).toBe(2);
    expect(discovery.mode).toBe("discovery");
    expect(discovery.interactionPolicy).toBe("autonomous");
    expect(validateSwarmContract(discovery).mode).toBe("discovery");
    expect((discovery.context as any).people[0].name).toBe("小鹿");
    expect((discovery.context as any).gear[0].name).toContain("A7C2");

    const fallback = buildExploreSwarmContract({
      plan: SAMPLE_PLAN,
      mode: "discovery",
      weatherFallback: true,
    });
    expect((fallback.context as any).weatherFallback).toBe(true);
    expect(validateSwarmContract(fallback).mode).toBe("discovery");

    const audit = buildExploreSwarmContract({ plan: SAMPLE_PLAN, mode: "audit" });
    expect(audit.mode).toBe("audit");
    expect(audit.targets?.map((t) => t.targetId)).toEqual(["stop-1", "stop-2"]);
    expect(validateSwarmContract(audit).targets?.length).toBe(2);

    const supplement = buildExploreSwarmContract({
      plan: SAMPLE_PLAN,
      mode: "supplement",
      missingDimensions: ["real_spot_photos", "bad_weather_fallback"],
    });
    expect(supplement.mode).toBe("supplement");
    // 自动选中缺图/缺备选的 stop-1
    expect(supplement.targets?.map((t) => t.targetId)).toEqual(["stop-1"]);
    expect(supplement.assetRequirements.map((r) => r.kind)).toEqual(["high_res_image"]);
    expect(validateSwarmContract(supplement).mode).toBe("supplement");
  });

  it("discovery 交付：通过 Ajv schema 校验、零 LLM 投影简报、直接从本地 Evidence Pack 写图（零二次外网请求）", async () => {
    const discovery = buildExploreSwarmContract({ plan: SAMPLE_PLAN, mode: "discovery" });
    const validate = validateDeliverySchema(discovery.deliverySchema);

    const data = {
      takeaways: ["东港喷泉停演但灯光秀 19:30 照常", "棒棰岛只有上午背风且见光"],
      weatherAndRoute: "上午棒棰岛背风，下午转东港建筑群。",
      shootingTips: ["A7C2 开 APS-C 裁切等效 127.5mm 拍港东五街"],
      unknowns: ["东港三脚架明文未查到"],
      spots: [
        {
          tempId: "spot-new-1",
          kind: "spot",
          name: "大连国际会议中心西南挑檐",
          area: "中山区东港商务区",
          geometry: { type: "Point", coordinates: [121.6678, 38.9286] },
          coordMeta: { precision: "poi", poiId: "B0FFF375DU", provider: "amap" },
          day: "2026-12-16",
          window: { startHHMM: "13:30", endHHMM: "15:00" },
          travelMode: "driving",
          facing: 222,
          focal: [35, 85],
          reason: "银色金属幕墙充当冬季柔光反光板",
          detail: {
            composition: "低机位仰拍流线金属立面",
            guidance: ["站在挑檐光影分界处侧身回眸"],
            settings: { focalMm: 35, aperture: 2.0, shutterS: 0.002, iso: 200 },
            outfit: { palette: ["藏蓝", "酒红"], notes: "长大衣配酒红围巾" },
            rules: [{ text: "室外广场免费开放", sourceName: "东港通告", sourceUrl: "https://example.com/rules" }],
            fallback: "转入东方水城音乐博物馆",
          },
          refAssets: [{ itemId: ITEM_ID_2, kind: "same-spot", caption: "金属幕墙实景" }],
        },
      ],
    };
    expect(validate(data), JSON.stringify(validate.errors)).toBe(true);

    const result: ContractResult = {
      runId: SAMPLE_MANIFEST.runId,
      version: 1,
      reportRef: "report:1",
      evidencePackRef: "pack:1",
      data,
      gaps: [],
      schemaErrors: [],
      bindings: [
        {
          pointer: "/spots/0/geometry/coordinates",
          targetId: null,
          status: "verified",
          evidenceIds: ["ev-geo-1"],
          probeIds: ["probe-geo-1"],
        },
      ],
    };

    const brief = extractBriefFromContractResult({
      contractResult: result,
      runId: SAMPLE_MANIFEST.runId,
      mode: "discovery",
      manifest: SAMPLE_MANIFEST,
    });
    expect(brief.contractVersion).toBe(2);
    expect(brief.spots).toHaveLength(1);
    expect(brief.spots[0].coordinates).toEqual([121.6678, 38.9286]);

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("FORBIDDEN_NETWORK_CALL"));
    try {
      const env = makeFakeDbAndStorage(SAMPLE_PLAN);
      const applied = await applyContractResultToExplorePlan({
        db: env.db,
        storage: env.storage,
        account: "acct-1",
        dossierId: SAMPLE_PLAN.dossierId,
        runId: SAMPLE_MANIFEST.runId,
        contractResult: result,
        mode: "discovery",
        replaceExisting: false,
        loadManifest: async () => SAMPLE_MANIFEST,
        openItem: async () => ({
          body: new ReadableStream({
            start(c) {
              c.enqueue(new Uint8Array(FAKE_PNG));
              c.close();
            },
          }),
          mime: "image/png",
          bytes: FAKE_PNG.length,
          sha256: ITEM_ID_2,
        }),
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(applied.addedSpots).toBe(1);
      expect(applied.photosSaved).toBe(1);
      expect(env.savedBlobs).toHaveLength(1);
      expect(env.savedBlobs[0].bytes.equals(FAKE_PNG)).toBe(true);
      const added = env.getDoc().stops.find((s) => s.name === "大连国际会议中心西南挑檐");
      expect(added?.geometry).toEqual({ type: "Point", coordinates: [121.6678, 38.9286] });
      expect(added?.travelMode).toBe("driving");
      expect(added?.refs).toHaveLength(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("audit / supplement 交付：按 targetId 直接走 stop.update 合并 stopPatch + 绑定本地证据包原图，并过滤非法键", async () => {
    const audit = buildExploreSwarmContract({ plan: SAMPLE_PLAN, mode: "audit" });
    const validate = validateDeliverySchema(audit.deliverySchema);

    const data = {
      summary: "港东五街坐标与备选已补齐，无需替换。",
      unknowns: ["当日客轮精准班次未官宣"],
      targetResults: [
        {
          targetId: "stop-1",
          verdict: "adjust",
          findings: ["坡道中段人行道更安全，冬季西北风大建议备选东方水城"],
          stopPatch: {
            geometry: { type: "Point", coordinates: [121.6829, 38.9139] },
            detail: {
              fallback: "步行 240m 进入东方水城避风",
              rules: [{ text: "市政坡道严禁占道拍摄", sourceName: "大连交警" }],
            },
          },
          refAssets: [{ itemId: ITEM_ID_1, kind: "same-spot", pageTitle: "港东五街坡道实拍" }],
          replacementSpot: null,
        },
      ],
    };
    expect(validate(data), JSON.stringify(validate.errors)).toBe(true);

    const result: ContractResult = {
      runId: SAMPLE_MANIFEST.runId,
      version: 1,
      reportRef: "report:1",
      evidencePackRef: "pack:1",
      data,
      gaps: [],
      schemaErrors: [],
      bindings: [],
    };

    const brief = extractBriefFromContractResult({
      contractResult: result,
      runId: SAMPLE_MANIFEST.runId,
      mode: "audit",
      manifest: SAMPLE_MANIFEST,
      stopNamesById: new Map([["stop-1", "港东五街打卡点"]]),
    });
    expect(brief.targetResults).toHaveLength(1);
    expect(brief.targetResults![0].stopName).toBe("港东五街打卡点");
    expect(brief.targetResults![0].patchFields).toEqual(["geometry", "detail"]);

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("FORBIDDEN_NETWORK_CALL"));
    try {
      const env = makeFakeDbAndStorage(SAMPLE_PLAN);
      const applied = await applyContractResultToExplorePlan({
        db: env.db,
        storage: env.storage,
        account: "acct-1",
        dossierId: SAMPLE_PLAN.dossierId,
        runId: SAMPLE_MANIFEST.runId,
        contractResult: result,
        mode: "audit",
        loadManifest: async () => SAMPLE_MANIFEST,
        openItem: async () => ({
          body: new ReadableStream({
            start(c) {
              c.enqueue(new Uint8Array(FAKE_PNG));
              c.close();
            },
          }),
          mime: "image/png",
          bytes: FAKE_PNG.length,
          sha256: ITEM_ID_1,
        }),
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(applied.updatedSpots).toBe(1);
      expect(applied.photosSaved).toBe(1);
      const updated = env.getDoc().stops.find((s) => s.id === "stop-1");
      expect(updated?.geometry).toEqual({ type: "Point", coordinates: [121.6829, 38.9139] });
      // 原有 guidance 保留，新 fallback 与 rules 合并进来
      expect(updated?.detail?.guidance).toEqual(["回头整理围巾"]);
      expect(updated?.detail?.fallback).toBe("步行 240m 进入东方水城避风");
      expect(updated?.detail?.rules?.[0]?.text).toBe("市政坡道严禁占道拍摄");
      expect(updated?.refs).toHaveLength(1);
      expect(env.insertedRefs[0].stop_id).toBe("stop-1");
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
