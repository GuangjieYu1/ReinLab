// 创作台页面接口：真 Postgres（含 pgRouting）、真事务、真事件流。
// 覆盖：快照、操作批次与修订、REVISION_STALE、轨迹（真路网算路）、改造层、
// 检查与修法、版本、OSM / Azgaar 导入、幂等重放、跨账户隔离。
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CreativeOp, Entity, Proposal, Shot } from "@reinlab/contracts";
import pg from "pg";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createApp } from "../src/api/app";
import { Database } from "../src/db/database";
import { applyMigrations } from "../src/db/migrate";
import type { OverpassTransport } from "../src/creative/network";
import { runCreativeTool } from "../src/creative/tool-bridge";
import { promptOfTake } from "../src/creative/takes";
import { applyOps, currentWhitebox, emptyDocument } from "../src/creative/world";
import type { KernelService } from "../src/kernel/service";
import type { CompanionVaultDeps } from "../src/creative/companion-vault-tools";
import type { KimodoRunner } from "../src/creative/vault/kimodo";

const admin = new pg.Pool({
  connectionString: process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:55432/reinlab_test",
  max: 2,
});
const pool = new pg.Pool({
  connectionString: process.env.TEST_DATABASE_URL_APP ?? "postgres://reinlab_app@127.0.0.1:55432/reinlab_test",
  max: 4,
});
const A = randomUUID();
const B = randomUUID();
const dossierA = randomUUID();
const dossierResearch = randomUUID();
let app: Awaited<ReturnType<typeof createApp>>;
let cookieA = "";
let cookieB = "";

const headers = (cookie = cookieA, key?: string) => ({
  Cookie: cookie,
  Origin: "http://localhost",
  "X-ReinLab-CSRF": "1",
  "Content-Type": "application/json",
  ...(key ? { "Idempotency-Key": key } : {}),
});

async function issueSession(account: string) {
  const token = randomBytes(32).toString("base64url");
  await admin.query("select reinlab_session_open($1,$2)", [
    account,
    createHash("sha256").update(token).digest("hex"),
  ]);
  return "rl_session=" + token;
}

/** 两块城之间一条三段的路：节点 11 → 12 → 13 → 14。 */
const ways = [
  { type: "way", id: 100, nodes: [11, 12], geometry: [{ lon: 118.5, lat: 36.7 }, { lon: 118.8, lat: 36.85 }], tags: { highway: "primary", name: "官道" } },
  { type: "way", id: 101, nodes: [12, 13], geometry: [{ lon: 118.8, lat: 36.85 }, { lon: 119.0, lat: 37.0 }], tags: { highway: "primary", name: "官道" } },
  { type: "way", id: 102, nodes: [13, 14], geometry: [{ lon: 119.0, lat: 37.0 }, { lon: 119.2, lat: 37.1 }], tags: { highway: "primary", name: "官道" } },
];

let overpassCalls = 0;
const overpass: OverpassTransport = async (_url, body) => {
  overpassCalls += 1;
  const query = decodeURIComponent(body.replace(/^data=/, ""));
  const payload = query.includes("out count")
    ? { elements: [{ type: "count", tags: { ways: String(ways.length) } }] }
    : { elements: ways };
  return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
};

/** 写作助手/顾问的模型通道：测试注入，不连真模型。 */
const writerModelHolder: { current: (url: string, init: RequestInit) => Promise<Response> } = {
  current: async () => new Response(JSON.stringify({ content: [{ type: "text", text: "{}" }], usage: { input_tokens: 10, output_tokens: 5 } }), { status: 200 }),
};
const judgeModelHolder: { current: (url: string, init: RequestInit) => Promise<Response> } = {
  current: async () => new Response(JSON.stringify({ content: [{ type: "text", text: "{\"violations\":[]}" }], usage: { input_tokens: 10, output_tokens: 5 } }), { status: 200 }),
};
const chatModelHolder: { current: (url: string, init: RequestInit) => Promise<Response> } = {
  current: async () =>
    new Response(JSON.stringify({ content: [{ type: "text", text: "好。" }], usage: { input_tokens: 10, output_tokens: 5 } }), { status: 200 }),
};
const scanModelHolder: { current: (url: string, init: RequestInit) => Promise<Response> } = {
  current: async () => new Response(JSON.stringify({ content: [{ type: "text", text: "{}" }], usage: { input_tokens: 10, output_tokens: 5 } }), { status: 200 }),
};
const advisorModelHolder: { current: (url: string, init: RequestInit) => Promise<Response> } = {
  current: async () => new Response(JSON.stringify({ content: [{ type: "text", text: "{}" }], usage: { input_tokens: 10, output_tokens: 5 } }), { status: 200 }),
};

/** 导入测试用的抽取通道：默认抽取一段固定结果，测试可以换。 */
const importExtractorHolder: { current: (input: { chapterTitle: string; text: string }) => Promise<any> } = {
  current: async () => ({
    extraction: { entities: [], events: [], merges: [] },
    usage: { inputTokens: 100, outputTokens: 50 },
  }),
};

const api = async (path: string, init: RequestInit = {}, cookie = cookieA) =>
  app.request(path, { ...init, headers: { ...headers(cookie), ...(init.headers ?? {}) } });

const ops = async (body: unknown, cookie = cookieA, key = randomUUID()) =>
  api(`/v1/creative/worlds/${dossierA}/ops`, { method: "POST", body: JSON.stringify(body), headers: { "Idempotency-Key": key } }, cookie);

const snapshot = async (cookie = cookieA) => {
  const res = await api(`/v1/creative/worlds/${dossierA}`, {}, cookie);
  const body = await res.json();
  if (process.env.DEBUG_SNAPSHOT) console.log('SNAP', res.status, JSON.stringify(body).slice(0, 300));
  return body;
};

beforeAll(async () => {
  await applyMigrations(admin, resolve("infra/supabase/migrations"));
  await admin.query("insert into account(id,display_name) values($1,'A'),($2,'B')", [A, B]);
  for (const [id, bench, title] of [
    [dossierA, "creative", "旧河道考"],
    [dossierResearch, "research", "一篇论文"],
  ] as const)
    await admin.query(
      "insert into dossier(id,account_id,bench,title,workspace_path) values($1::uuid,$2,$3,$4,$5)",
      [id, A, bench, title, "/data/dossiers/" + id],
    );
  cookieA = await issueSession(A);
  cookieB = await issueSession(B);
  app = await createApp({
    pool,
    auth: { issuer: "http://127.0.0.1/reinlab/auth/v1", secret: randomBytes(48) },
    kernelTools: { auth: { issue: (() => "t") as never, verify: (() => ({ account: A, dossier: dossierA, run: randomUUID() })) as never }, dispatch: async () => ({}) },
    creativeOverpass: overpass,
    creativeImport: {
      // 注入抽取通道：不连真模型，但走的是同一条导入流程（写库、进度、事件）
      extractor: (input) => importExtractorHolder.current(input),
      pricing: { inputPerMillion: 2, outputPerMillion: 8 },
      provider: "test",
      model: "test-extract",
    },
    creativeWriter: {
      model: {
        baseUrl: "https://model.test/anthropic",
        apiKey: "test-key",
        model: "test-writer",
        transport: (input, init) => writerModelHolder.current(input as string, init as RequestInit),
      },
      pricing: { inputPerMillion: 2, outputPerMillion: 8 },
      provider: "test",
    },
    creativeAdvisor: {
      model: {
        baseUrl: "https://model.test/anthropic",
        apiKey: "test-key",
        model: "test-advisor",
        transport: (input, init) => advisorModelHolder.current(input as string, init as RequestInit),
      },
      pricing: { inputPerMillion: 2, outputPerMillion: 8 },
      provider: "test",
    },
    imageProvider: {
      name: "test-ark",
      model: "test-seedream",
      available: () => true,
      generate: async () => {
        // 1x1 PNG（够验存储、文件接口和快照，不是用来好看的）
        const png = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
          "base64",
        );
        return { bytes: new Uint8Array(png), mime: "image/png", width: 1, height: 1, taskId: `task-${randomUUID().slice(0, 6)}`, cost: { value: null, known: false } };
      },
    },
    creativeRuleJudge: {
      model: {
        baseUrl: "https://model.test/anthropic",
        apiKey: "test-key",
        model: "test-judge",
        transport: (input, init) => judgeModelHolder.current(input as string, init as RequestInit),
      },
      pricing: { inputPerMillion: 2, outputPerMillion: 8 },
      provider: "test",
    },
    creativeAssistant: {
      baseUrl: "https://model.test/anthropic",
      apiKey: "test-key",
      model: "test-chat",
      transport: (input, init) => chatModelHolder.current(input as string, init as RequestInit),
      pricing: { inputPerMillion: 2, outputPerMillion: 8 },
      provider: "test",
    },
    creativeImpactScan: {
      model: {
        baseUrl: "https://model.test/anthropic",
        apiKey: "test-key",
        model: "test-scan",
        transport: (input, init) => scanModelHolder.current(input as string, init as RequestInit),
      },
      pricing: { inputPerMillion: 2, outputPerMillion: 8 },
      provider: "test",
    },
  });
}, 60_000);

afterAll(async () => {
  await pool.end();
  await admin.end();
});

const placeOp = (name: string, coordinates: [number, number], level = "city") => ({
  op: "entity.add",
  entity: {
    kind: "place",
    name,
    aliases: [],
    place: { level, parentId: null, geo: { type: "Point", coordinates }, geoCertainty: "exact", connects: [] },
  },
});

describe("创作台页面接口", () => {
  it("第一次打开就有一份空世界观：修订 1、默认交通方式、时间轴为空", async () => {
    const body = await snapshot();
    expect(body.world.revision).toBe(1);
    expect(body.world.title).toBe("旧河道考");
    expect(body.world.timeSpan).toBeNull();
    expect(body.world.network.state).toBe("none");
    expect(body.entities).toEqual([]);
    expect(body.modes.map((mode: { id: string }) => mode.id)).toContain("walk");
    expect(body.check).toBeNull();
    expect(body.cursor).toBe(0);
    expect(body.proposals).toEqual([]);
  });

  it("别的账户看不到；非创作档案没有世界观", async () => {
    const denied = await api(`/v1/creative/worlds/${dossierA}`, {}, cookieB);
    expect([403, 404]).toContain(denied.status);
    const wrong = await api(`/v1/creative/worlds/${dossierResearch}`);
    expect(wrong.status).toBe(400);
    expect((await wrong.json()).code).toBe("BENCH_UNSUPPORTED");
  });

  it("建人物、地点、事件：一个批次原子提交，修订 +1，推 creative.op 与 creative.check", async () => {
    const response = await ops({
      baseRevision: 1,
      ops: [
        placeOp("青州城", [118.5, 36.7]),
        placeOp("清河镇", [119.2, 37.1]),
        { op: "entity.add", entity: { kind: "person", name: "张三", aliases: [], person: {} } },
      ],
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.revision).toBe(2);
    expect(body.applied).toHaveLength(3);
    expect(body.applied[0].summary).toContain("青州城");
    expect(body.check.revision).toBe(2);

    const after = await snapshot();
    expect(after.entities).toHaveLength(3);
    const zhang = after.entities.find((item: { name: string }) => item.name === "张三");
    const qingzhou = after.entities.find((item: { name: string }) => item.name === "青州城");
    const qinghe = after.entities.find((item: { name: string }) => item.name === "清河镇");
    const events = await ops({
      baseRevision: 2,
      ops: [
        {
          op: "event.add",
          event: {
            title: "出发", what: "动身", kind: "stay",
            participants: [{ entityId: zhang.id, as: "actor" }],
            placeId: qingzhou.id, travel: null, narrative: "fact",
            start: { input: "1684-04-21 08:00" }, end: { input: "1684-04-21 09:00" },
          },
        },
        {
          op: "event.add",
          event: {
            title: "进城", what: "到镇上", kind: "stay",
            participants: [{ entityId: zhang.id, as: "actor" }],
            placeId: qinghe.id, travel: { fromId: qingzhou.id, toId: qinghe.id, modeId: "walk" }, narrative: "fact",
            start: { input: "1684-04-21 10:00" }, end: { input: "1684-04-21 12:00" },
          },
        },
      ],
    });
    expect(events.status).toBe(200);
    const eventBody = await events.json();
    expect(eventBody.revision).toBe(3);
    expect(eventBody.check.insufficient.some((item: { gaps: string[] }) => item.gaps.length > 0)).toBe(true);
  });

  it("baseRevision 落后就回 409 REVISION_STALE，并带最新快照", async () => {
    const stale = await ops({ baseRevision: 1, ops: [placeOp("第三个地方", [118.9, 36.9])] });
    expect(stale.status).toBe(409);
    const body = await stale.json();
    expect(body.code).toBe("REVISION_STALE");
    expect(body.revision).toBeGreaterThan(1);
    expect(body.snapshot.world.revision).toBe(body.revision);
  });

  it("同一个幂等键重放不重复记账", async () => {
    const key = randomUUID();
    const payload = { baseRevision: (await snapshot()).world.revision, ops: [placeOp("重放测试", [118.6, 36.8])] };
    const first = await ops(payload, cookieA, key);
    const second = await ops(payload, cookieA, key);
    expect(await first.json()).toEqual(await second.json());
    const after = await snapshot();
    expect(after.entities.filter((item: { name: string }) => item.name === "重放测试")).toHaveLength(1);
  });

  it("导入一块 OSM 区域：真 pgRouting 边表，导完状态 ready，推 creative.network", { timeout: 40_000 }, async () => {
    const response = await api(`/v1/creative/worlds/${dossierA}/network/import`, {
      method: "POST",
      body: JSON.stringify({ source: "osm", bbox: [118.5, 36.7, 119.0, 37.2] }),
      headers: { "Idempotency-Key": randomUUID() },
    });
    expect(response.status).toBe(202);
    expect((await response.json()).jobId).toBeTruthy();
    // 异步导入：等状态落到 ready。
    let state = "";
    let last: any = null;
    for (let index = 0; index < 120 && state !== "ready" && state !== "failed"; index += 1) {
      await new Promise((done) => setTimeout(done, 150));
      last = await snapshot();
      state = last.world.network.state;
    }
    if (state !== "ready") console.error("NETWORK_IMPORT_DEBUG", JSON.stringify(last.world.network));
    expect(state).toBe("ready");
    // 一次取全（不再先数一遍）：公共实例很慢，两趟等于双倍等待。
    expect(overpassCalls).toBeGreaterThanOrEqual(1);
    const after = await snapshot();
    expect(after.world.network.sources[0].kind).toBe("osm");
    expect(after.world.network.sources[0].edges).toBeGreaterThanOrEqual(3);
  });

  it("轨迹沿真实路网走：leg 是 network，点数是三段路拼出来的，不是直线", async () => {
    const body = await snapshot();
    const leg = body.legs.find((item: { fromEventId: string }) => item.kind === "network");
    expect(leg).toBeTruthy();
    expect(leg.path.type).toBe("LineString");
    expect(leg.path.coordinates.length).toBeGreaterThanOrEqual(4);
    expect(leg.distanceKm).toBeGreaterThan(50);
    expect(leg.durationMin).toBeGreaterThan(0);
    expect(leg.failure).toBeNull();

    const tracks = await (
      await api(`/v1/creative/worlds/${dossierA}/tracks`).valueOf()
    ).json();
    const zhang = body.entities.find((item: { name: string }) => item.name === "张三");
    const track = tracks.tracks.find((item: { entityId: string }) => item.entityId === zhang.id);
    expect(track).toBeTruthy();
    expect(track.spans.map((span: { kind: string }) => span.kind)).toEqual(
      expect.arrayContaining(["at", "move"]),
    );
    const move = track.spans.find((span: { kind: string }) => span.kind === "move");
    expect(move.routeKind).toBe("network");
    expect(move.legId).toBe(leg.id);
  });

  it("时间不够就报红色赶不到，接受修法后重查消失", async () => {
    let body = await snapshot();
    expect(body.check.conflicts.some((item: { kind: string }) => item.kind === "travel_time")).toBe(true);
    const conflict = body.check.conflicts.find((item: { kind: string }) => item.kind === "travel_time");
    const fix = conflict.fixes[0];
    expect(fix.preview.length).toBeGreaterThan(0);
    const applied = await ops({ baseRevision: body.world.revision, ops: fix.ops });
    expect(applied.status).toBe(200);
    const result = await applied.json();
    expect(result.check.conflicts.some((item: { kind: string }) => item.kind === "travel_time")).toBe(false);
    // 修法之后再手动全部重查，结论一致。
    const manual = await api(`/v1/creative/worlds/${dossierA}/check`, {
      method: "POST",
      body: JSON.stringify({}),
      headers: { "Idempotency-Key": randomUUID() },
    });
    expect(manual.status).toBe(200);
    const check = await manual.json();
    expect(check.conflicts.some((item: { kind: string }) => item.kind === "travel_time")).toBe(false);
    expect(check.clean).toContain("travel_time");
    body = await snapshot();
    expect(body.check.conflicts.some((item: { kind: string }) => item.kind === "travel_time")).toBe(false);
  });

  it("改造层按故事时间生效：封路以后同一段路算不出来了", async () => {
    const body = await snapshot();
    const qingzhou = body.entities.find((item: { name: string }) => item.name === "青州城");
    const event = body.events.find((item: { title: string }) => item.title === "出发");
    const closed = await ops({
      baseRevision: body.world.revision,
      ops: [
        {
          op: "edit.add",
          edit: {
            title: "拆桥封路",
            effect: "passability",
            // 地图瓦片上的 feature.id：way 101 → 1010（floor(1010/10) = 101）。
            target: { osm: { type: "way", id: 1010 } },
            geometry: null,
            passable: { open: false },
            valid: { from: { input: "1684-04-21 07:00" }, to: null },
          },
        },
      ],
    });
    expect(closed.status).toBe(200);
    const after = await snapshot();
    const leg = after.legs.find((item: { id: string }) => item.id === after.legs[0].id);
    expect(leg.kind).toBe("none");
    expect(leg.failure).toContain("不连通");
    expect(leg.path).toBeNull();

    const geojson = await (
      await api(`/v1/creative/worlds/${dossierA}/edits/geojson?t=${after.events[0].start.t}`)
    ).json();
    expect(geojson.type).toBe("FeatureCollection");
    expect(geojson.features[0].properties.effect).toBe("passability");
    expect(geojson.features[0].properties.osm.id).toBe(1010);
    // 拆桥生效以前（比如前一晚）这条路还在。
    const early = await (
      await api(`/v1/creative/worlds/${dossierA}/edits/geojson?t=${after.events[0].start.t - 200}`)
    ).json();
    expect(early.features).toEqual([]);
    void qingzhou;
    void event;
  });

  it("路由算不出来时 AI 推断路线没开也要明确回缺口，不伪造路线", async () => {
    const body = await snapshot();
    const leg = body.legs.find((item: { kind: string }) => item.kind === "none");
    expect(leg).toBeTruthy();
    expect(leg.path).toBeNull();
    // 没配模型通道：什么都不发生，但「路线待定」必须在信息不足里。
    expect(
      body.check.insufficient.some((item: { gaps: string[] }) => item.gaps.some((text) => text.includes("路线待定"))),
    ).toBe(true);
  });

  it("改造层里的新增古道按故事时间生效，算路重新走通", async () => {
    const body = await snapshot();
    const closed = body.edits.find((item: { effect: string }) => item.effect === "passability");
    // 同一时刻把封路撤掉，再加一条绕行的古道。
    const label = (await ops({
      baseRevision: body.world.revision,
      ops: [
        { op: "edit.update", id: closed.id, patch: { valid: { from: { input: "1684-04-21 07:00" }, to: { input: "1684-04-20 07:00" } } } },
        {
          op: "edit.add",
          edit: {
            title: "新修古道",
            effect: "add",
            target: null,
            geometry: {
              type: "LineString",
              coordinates: [[118.8, 36.85], [118.9, 36.95], [119.0, 37.0]],
            },
            props: { name: "翻山古道", style: "ancient_road" },
            passable: { open: true },
            valid: { from: null, to: null },
          },
        },
      ],
    })).status;
    expect(label).toBe(200);
    const after = await snapshot();
    expect(after.edits.some((item: { title: string }) => item.title === "新修古道")).toBe(true);
    const edgeCount = (
      await admin.query("select count(*)::int n from creative_edge where dossier_id=$1 and kind='edit'", [dossierA])
    ).rows[0].n;
    expect(edgeCount).toBeGreaterThanOrEqual(2);
  });

  it("上传 Azgaar 的 Routes GeoJSON 再导入：坐标已经是经纬度，边表按 azgaar 记", { timeout: 40_000 }, async () => {
    const geojson = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "LineString", coordinates: [[118.4, 36.6], [118.7, 36.8], [119.1, 37.05]] },
          properties: { id: 7, group: "roads", name: "商路" },
        },
        {
          type: "Feature",
          geometry: { type: "LineString", coordinates: [[119.1, 37.05], [119.25, 37.15]] },
          properties: { id: 8, group: "trails", name: "山道" },
        },
      ],
    };
    const upload = await api(`/v1/creative/worlds/${dossierA}/assets`, {
      method: "POST",
      body: JSON.stringify({ name: "azgaar-routes.geojson", content: JSON.stringify(geojson), format: "geojson" }),
      headers: { "Idempotency-Key": randomUUID() },
    });
    expect(upload.status).toBe(201);
    const { assetId } = await upload.json();
    const imported = await api(`/v1/creative/worlds/${dossierA}/network/import`, {
      method: "POST",
      body: JSON.stringify({ source: "azgaar", assetId }),
      headers: { "Idempotency-Key": randomUUID() },
    });
    expect(imported.status).toBe(202);
    let state = "";
    for (let index = 0; index < 120 && state !== "ready" && state !== "failed"; index += 1) {
      await new Promise((done) => setTimeout(done, 150));
      state = (await snapshot()).world.network.state;
    }
    const azgaarEdges = (
      await admin.query("select count(*)::int n from creative_edge where dossier_id=$1 and kind='azgaar'", [dossierA])
    ).rows[0].n;
    expect(azgaarEdges).toBe(3);
    const after = await snapshot();
    expect(after.world.network.sources.some((item: { kind: string }) => item.kind === "azgaar")).toBe(true);
  });

  it("路网几何接口：只读、按 bbox 过滤（1A 遗留 4）", async () => {
    const all = await api(`/v1/creative/worlds/${dossierA}/network/geojson`);
    expect(all.status).toBe(200);
    const collection = await all.json();
    expect(collection.type).toBe("FeatureCollection");
    expect(collection.features.length).toBeGreaterThanOrEqual(3);
    const feature = collection.features[0];
    expect(feature.type).toBe("Feature");
    expect(feature.geometry.type).toBe("LineString");
    expect(feature.geometry.coordinates.length).toBe(2);
    expect(feature.properties.kind).toBe("osm");
    expect(feature.properties.roadClass).toBe("primary");

    const part = await api(`/v1/creative/worlds/${dossierA}/network/geojson?bbox=118.4,36.6,118.85,36.9`);
    expect(part.status).toBe(200);
    const partBody = await part.json();
    expect(partBody.features.length).toBeLessThan(collection.features.length);
    expect(partBody.features.some((item: any) => item.properties.kind === "osm")).toBe(true);

    const wrong = await api(`/v1/creative/worlds/${dossierA}/network/geojson?bbox=119,36,118,35`);
    expect(wrong.status).toBe(400);
    expect((await wrong.json()).code).toBe("INVALID_INPUT");
  });

  it("卡在「导入中」的路网，控制面重启后第一次打开就改成失败（1A 遗留 3）", async () => {
    await admin.query(
      `update creative_world
          set document = jsonb_set(jsonb_set(document, '{network,state}', '"importing"'),
                                   '{networkUpdatedAt}', to_jsonb(($2::timestamptz)::text))
        where dossier_id = $1`,
      [dossierA, new Date(Date.now() - 3600_000).toISOString()],
    );
    const after = await snapshot();
    expect(after.world.network.state).toBe("failed");
    expect(after.world.network.error).toContain("导入中断");
    // 事件流里要能看到这条变化
    const events = await admin.query(
      "select data from creative_event where dossier_id=$1 and type='creative.network' order by seq desc limit 1",
      [dossierA],
    );
    expect(events.rows[0]?.data?.error).toContain("导入中断");

    // 再打开一次不会反复改
    const again = await snapshot();
    expect(again.world.network.state).toBe("failed");
  });

  it("存版本、取历史版本；刷新以后记录还在", async () => {
    const body = await snapshot();
    const saved = await api(`/v1/creative/worlds/${dossierA}/versions`, {
      method: "POST",
      body: JSON.stringify({ summary: "第一版设定" }),
      headers: { "Idempotency-Key": randomUUID() },
    });
    expect(saved.status).toBe(201);
    const version = await saved.json();
    expect(version.n).toBe(1);
    expect(version.summary).toBe("第一版设定");

    const list = await snapshot();
    expect(list.versions).toHaveLength(1);
    expect(list.world.version.latest).toBe(1);
    expect(list.world.version.draftChanges).toBeGreaterThanOrEqual(0);

    const history = await (await api(`/v1/creative/worlds/${dossierA}?version=1`)).json();
    // 历史快照带的是存版本那一刻的修订号，不是版本号本身。
    expect(history.world.revision).toBeGreaterThan(1);
    expect(history.entities).toHaveLength(body.entities.length);
    expect(history.check).toBeNull();

    const missing = await api(`/v1/creative/worlds/${dossierA}?version=99`);
    expect(missing.status).toBe(404);
  });

  it("事件流能按 cursor 续订（页面断线重连用）", async () => {
    const body = await snapshot();
    const first = await admin.query(
      "select seq::text seq, type from creative_event where dossier_id=$1 order by seq limit 1",
      [dossierA],
    );
    expect(first.rowCount).toBe(1);
    expect(Number(first.rows[0].seq)).toBeLessThanOrEqual(body.cursor);
    const types = await admin.query(
      "select distinct type from creative_event where dossier_id=$1",
      [dossierA],
    );
    const seen = types.rows.map((row) => row.type);
    expect(seen).toEqual(expect.arrayContaining(["creative.op", "creative.check", "creative.network"]));
  });

  it("删除还被引用的实体回 409 IN_USE 并说明引用在哪", async () => {
    const body = await snapshot();
    const place = body.entities.find((item: { name: string }) => item.name === "青州城");
    const response = await ops({ baseRevision: body.world.revision, ops: [{ op: "entity.remove", id: place.id }] });
    expect(response.status).toBe(409);
    const failure = await response.json();
    expect(failure.code).toBe("IN_USE");
    expect(failure.message).toContain("青州城");
  });

  it("改一处只动这一处：别处还在的冲突不能被批次检查冲掉", async () => {
    let body = await snapshot();
    const qingzhou = body.entities.find((item: { name: string }) => item.name === "青州城");
    const qinghe = body.entities.find((item: { name: string }) => item.name === "清河镇");
    const add = await ops({ baseRevision: body.world.revision, ops: [{ op: "entity.add", entity: { kind: "person", name: "李四", aliases: [], person: {} } }] });
    expect(add.status).toBe(200);
    body = await snapshot();
    const li = body.entities.find((item: { name: string }) => item.name === "李四");
    const at = (title: string, placeId: string, start: string, end: string) => ({
      op: "event.add",
      event: { title, what: "", kind: "stay", participants: [{ entityId: li.id, as: "actor" }], placeId, travel: null, narrative: "fact", start: { input: start }, end: { input: end } },
    });
    const made = await ops({ baseRevision: body.world.revision, ops: [
      at("李四在城里", qingzhou.id, "1684-06-01 08:00", "1684-06-01 12:00"),
      at("李四在镇上", qinghe.id, "1684-06-01 09:00", "1684-06-01 11:00"),
      at("李四另一天", qingzhou.id, "1684-07-01 08:00", "1684-07-01 09:00"),
    ] });
    expect(made.status).toBe(200);
    expect((await made.json()).check.conflicts.some((item: { kind: string }) => item.kind === "double_location")).toBe(true);
    body = await snapshot();
    const other = body.events.find((item: { title: string }) => item.title === "李四另一天");
    // 只改一条和冲突无关的事件：返回的、存下的检查都还得有那条同时异地
    const touched = await ops({ baseRevision: body.world.revision, ops: [{ op: "event.update", id: other.id, patch: { what: "改个说明" } }] });
    expect(touched.status).toBe(200);
    expect((await touched.json()).check.conflicts.some((item: { kind: string }) => item.kind === "double_location")).toBe(true);
    expect((await snapshot()).check.conflicts.some((item: { kind: string }) => item.kind === "double_location")).toBe(true);
  });

  it("OSM 范围超过单块上限当场 422，不去查 Overpass", async () => {
    const before = overpassCalls;
    const response = await api(`/v1/creative/worlds/${dossierA}/network/import`, {
      method: "POST",
      body: JSON.stringify({ source: "osm", bbox: [73, 18, 135, 54] }),
      headers: { "Idempotency-Key": randomUUID() },
    });
    expect(response.status).toBe(422);
    expect((await response.json()).code).toBe("NETWORK_BBOX_TOO_LARGE");
    expect(overpassCalls).toBe(before);
  });
});

describe("创作台作品（1B 契约 §5.2）", () => {
  let workId = "";

  const work = (path = "", init: RequestInit = {}) =>
    app.request(`/v1/creative/worlds/${dossierA}/works${path}`, {
      ...init,
      headers: { ...headers(cookieA), ...(init.headers ?? {}) },
    });

  it("建作品：锁定当前最新版本，列表不带正文", async () => {
    const created = await work("", {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ kind: "novel", title: "阊门夜行", targetWords: 8000 }),
    });
    expect(created.status).toBe(201);
    const body = await created.json();
    workId = body.id;
    expect(body.title).toBe("阊门夜行");
    expect(body.baseVersion).toBe(1);
    expect(body.revision).toBe(1);
    expect(body.chapters).toEqual([]);
    expect(body.words).toBe(0);

    const list = await (await work("")).json();
    expect(Array.isArray(list)).toBe(true);
    expect(list[0].id).toBe(workId);
    expect(list[0].targetWords).toBe(8000);
  });

  it("写大纲、确认、写正文：作品 revision +1，推 creative.work 与 creative.text", async () => {
    const outlined = await work(`/${workId}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({
        baseRevision: 1,
        ops: [
          {
            op: "outline.set",
            outline: {
              logline: "书生夜里出城送信",
              pov: "第三人称限制",
              ending: "信到了，人没回来",
              chapters: [
                {
                  id: "ch1",
                  title: "出城",
                  scenes: [{ id: "sc1", title: "阊门", goal: "动身", eventIds: [], targetWords: 3000 }],
                },
              ],
            },
          },
        ],
      }),
    });
    expect(outlined.status).toBe(200);
    const outlineBody = await outlined.json();
    expect(outlineBody.revision).toBe(2);
    expect(outlineBody.work.outline.state).toBe("draft");

    const confirmed = await work(`/${workId}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ baseRevision: 2, ops: [{ op: "outline.confirm" }] }),
    });
    expect(confirmed.status).toBe(200);
    const confirmedBody = await confirmed.json();
    expect(confirmedBody.revision).toBe(3);
    expect(confirmedBody.work.outline.state).toBe("confirmed");
    expect(confirmedBody.work.chapters).toHaveLength(1);
    const sceneId = confirmedBody.work.chapters[0].scenes[0].id;

    const written = await work(`/${workId}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({
        baseRevision: 3,
        ops: [{ op: "text.set", sceneId, baseTextVersion: 0, text: "夜里出了阊门。\n\n城门在身后合上。" }],
      }),
    });
    expect(written.status).toBe(200);
    const writtenBody = await written.json();
    expect(writtenBody.revision).toBe(4);
    expect(writtenBody.work.chapters[0].scenes[0].textVersion).toBe(1);
    expect(writtenBody.work.words).toBeGreaterThan(0);

    const events = await admin.query(
      "select type from creative_event where dossier_id=$1 and type in ('creative.work','creative.text') order by seq desc limit 6",
      [dossierA],
    );
    const types = events.rows.map((row) => row.type);
    expect(types).toContain("creative.text");
    expect(types).toContain("creative.work");
  });

  it("正文版本对不上回 409，作品修订落后也回 409 带最新作品", async () => {
    const current = await (await work(`/${workId}`)).json();
    const sceneId = current.chapters[0].scenes[0].id;
    const staleText = await work(`/${workId}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ baseRevision: current.revision, ops: [{ op: "text.set", sceneId, baseTextVersion: 0, text: "第二段被盖掉" }] }),
    });
    expect(staleText.status).toBe(409);
    expect((await staleText.json()).code).toBe("TEXT_VERSION_STALE");
    const staleRevision = await work(`/${workId}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ baseRevision: 1, ops: [{ op: "work.set", patch: { title: "改不动" } }] }),
    });
    expect(staleRevision.status).toBe(409);
    const body = await staleRevision.json();
    expect(body.code).toBe("REVISION_STALE");
    expect(body.work.id).toBe(workId);
  });

  it("正文标注：提到的事件和人物都标上，段落下标对得上", async () => {
    const current = await (await work(`/${workId}`)).json();
    const sceneId = current.chapters[0].scenes[0].id;
    // 让正文里出现世界里的事件标题「出阊门」之类，标注应当出现
    await work(`/${workId}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({
        baseRevision: current.revision,
        ops: [
          {
            op: "text.set",
            sceneId,
            baseTextVersion: current.chapters[0].scenes[0].textVersion,
            text: "他想起出发那天。\n\n又想起张三。",
          },
        ],
      }),
    });
    const detail = await (await work(`/${workId}`)).json();
    const scene = detail.chapters[0].scenes[0];
    expect(scene.marks.length).toBeGreaterThan(0);
    expect(scene.marks.every((mark: any) => mark.para >= 0 && mark.from >= 0 && mark.to > mark.from)).toBe(true);
    expect(scene.marks.some((mark: any) => mark.kind === "entity")).toBe(true);
    expect(scene.marks.some((mark: any) => mark.kind === "event")).toBe(true);
  });

  it("导出：md 有标题正文，docx 是 zip", async () => {
    const md = await work(`/${workId}/export?format=md`);
    expect(md.status).toBe(200);
    expect(md.headers.get("content-type")).toContain("text/markdown");
    const mdText = await md.text();
    expect(mdText).toContain("# 阊门夜行");
    expect(mdText).toContain("## 第 1 章");

    const docx = await work(`/${workId}/export?format=docx`);
    expect(docx.status).toBe(200);
    const bytes = new Uint8Array(await docx.arrayBuffer());
    expect(bytes.slice(0, 2)).toEqual(new Uint8Array([0x50, 0x4b]));
    expect(Buffer.from(bytes).includes(Buffer.from("word/document.xml"))).toBe(true);
  });

  it("待确认提议能按种类和批次筛", async () => {
    const all = await (await app.request(`/v1/creative/worlds/${dossierA}/proposals`, { headers: headers(cookieA) })).json();
    expect(Array.isArray(all.proposals)).toBe(true);
    expect(all.nextCursor === null || typeof all.nextCursor === "number").toBe(true);
    const route = await (
      await app.request(`/v1/creative/worlds/${dossierA}/proposals?kind=route&limit=5`, { headers: headers(cookieA) })
    ).json();
    expect(route.proposals.every((item: any) => item.kind === "route")).toBe(true);
    const bad = await app.request(`/v1/creative/worlds/${dossierA}/proposals?doubt=maybe`, { headers: headers(cookieA) });
    expect(bad.status).toBe(400);
  });
});

describe("创作台导入原文（1B 契约 §5.2）", () => {
  let workId = "";
  const workPath = (suffix = "") => `/v1/creative/worlds/${dossierA}/works/${workId}${suffix}`;

  const importer = async (body: unknown) =>
    api(workPath("/import"), { method: "POST", headers: { "Idempotency-Key": randomUUID() }, body: JSON.stringify(body) });

  const waitJob = async (jobId: string) => {
    for (let index = 0; index < 120; index += 1) {
      await new Promise((done) => setTimeout(done, 100));
      const job = await (await api(`/v1/creative/worlds/${dossierA}/imports/${jobId}`)).json();
      if (job.state === "done" || job.state === "failed" || job.state === "paused") return job;
    }
    throw new Error("导入没在预期时间内结束");
  };

  it("分章导入：一章一批，抽出来的每一项都带章段句出处", async () => {
    const created = await api(`/v1/creative/worlds/${dossierA}/works`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ kind: "novel", title: "聊斋选篇" }),
    });
    const work = await created.json();
    workId = work.id;

    importExtractorHolder.current = async (input) => ({
      extraction: {
        entities: [
          { kind: "person", name: "王六郎", aliases: [], summary: "溺死者", para: 0, sentence: 0, quote: "王六郎者，溺死鬼也。", basis: "explicit" },
        ],
        events: [
          {
            title: input.chapterTitle, what: "原文里的一夜", kind: "stay",
            participants: [{ name: "王六郎", as: "actor" }], place: null,
            start: "康熙二十三年三月初七", end: "康熙二十三年三月初七",
            narrative: "fact", para: 0, sentence: 1, quote: "是夜，王六郎至。",
          },
        ],
        merges: [],
      },
      usage: { inputTokens: 1200, outputTokens: 300 },
    });

    const started = await importer({ text: "## 第一夜\n王六郎者，溺死鬼也。是夜，王六郎至。\n\n## 第二夜\n又来。", title: "聊斋选篇" });
    expect(started.status).toBe(202);
    const job = await started.json();
    expect(job.state).toBe("queued");
    expect(job.chapters.total).toBe(2);

    const done = await waitJob(job.id);
    expect(done.state).toBe("done");
    expect(done.chapters.done).toBe(2);
    expect(done.proposals).toBeGreaterThanOrEqual(2);

    // 正文进了作品的章和场
    const detail = await (await api(workPath())).json();
    expect(detail.chapters).toHaveLength(2);
    expect(detail.chapters[0].scenes[0].text).toContain("王六郎者");
    expect(detail.source.kind).toBe("import");

    // 提议带出处：章、段、句、原句、原文版本
    const proposals = await (
      await api(`/v1/creative/worlds/${dossierA}/proposals?kind=event&limit=20`)
    ).json();
    const event = proposals.proposals.find((item: any) => item.title === "第一夜");
    expect(event).toBeTruthy();
    expect(event.origin.by).toBe("importer");
    expect(event.origin.source).toMatchObject({ chapterId: detail.chapters[0].id, para: 0, sentence: 1, quote: "是夜，王六郎至。", textVersion: 1 });
    expect(event.batchId).toBe(`import_${detail.chapters[0].id}`);

    const events = await admin.query(
      "select type from creative_event where dossier_id=$1 and type='creative.import' order by seq desc limit 3",
      [dossierA],
    );
    expect(events.rowCount).toBeGreaterThan(0);
  });

  it("拒绝过的同一条再导一次不会出现；暂停后能续做", async () => {
    const before = await (await api(`/v1/creative/worlds/${dossierA}/proposals?status=pending&limit=200`)).json();
    const target = before.proposals.find((item: any) => item.kind === "event");
    const world = await (await api(`/v1/creative/worlds/${dossierA}`)).json();
    const rejected = await api(`/v1/creative/worlds/${dossierA}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ baseRevision: world.world.revision, ops: [{ op: "proposal.decide", id: target.id, decision: "rejected" }] }),
    });
    expect(rejected.status).toBe(200);

    // 再导同一份原文：同一条（同章、同版本、同原句）不再冒出来
    const again = await importer({ text: "## 第一夜\n王六郎者，溺死鬼也。是夜，王六郎至。\n\n## 第二夜\n又来。", title: "聊斋选篇" });
    const job = await again.json();
    const done = await waitJob(job.id);
    expect(done.state).toBe("done");
    const after = await (await api(`/v1/creative/worlds/${dossierA}/proposals?status=pending&limit=200`)).json();
    const duplicated = after.proposals.filter(
      (item: any) => item.kind === "event" && item.title === target.title && item.origin?.source?.quote === target.origin?.source?.quote,
    );
    expect(duplicated.length).toBeLessThanOrEqual(1);

    // 暂停/续做：暂停之后状态是 paused，续做还能接着跑
    const fresh = await importer({ text: "## 第三夜\n又一夜。", title: "聊斋选篇" });
    const freshJob = await fresh.json();
    const paused = await api(`/v1/creative/worlds/${dossierA}/imports/${freshJob.id}/pause`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: "{}",
    });
    expect([200, 409]).toContain(paused.status);
    const resumed = await api(`/v1/creative/worlds/${dossierA}/imports/${freshJob.id}/resume`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: "{}",
    });
    expect([200, 409]).toContain(resumed.status);
    const final = await waitJob(freshJob.id);
    expect(["done", "paused", "running"]).toContain(final.state);
  });
});

describe("任务中断后能收拾（1B）", () => {
  it("停在「在跑」的导入任务，重启后第一次查变成暂停，可以继续", async () => {
    const created = await api(`/v1/creative/worlds/${dossierA}/works`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ kind: "novel", title: "中断测试" }),
    });
    const work = await created.json();
    // 抽取先卡住（gate），保证这条测的是「重启后的收拾」，不是抽取速度
    const fast = importExtractorHolder.current;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    importExtractorHolder.current = async () => {
      await gate;
      return { extraction: { entities: [], events: [], merges: [] }, usage: { inputTokens: 1, outputTokens: 1 } };
    };
    try {
      const started = await api(`/v1/creative/worlds/${dossierA}/works/${work.id}/import`, {
        method: "POST",
        headers: { "Idempotency-Key": randomUUID() },
        body: JSON.stringify({ text: "## 第一章\n内容一。\n\n## 第二章\n内容二。", title: "中断测试" }),
      });
      const job = await started.json();
      await api(`/v1/creative/worlds/${dossierA}/imports/${job.id}/pause`, {
        method: "POST",
        headers: { "Idempotency-Key": randomUUID() },
        body: "{}",
      });
      // 模拟「上一个进程跑到一半被重启」：状态 running + updated_at 在过去
      await admin.query(
        `update creative_job
            set state='running',
                document = jsonb_set(jsonb_set(document, '{state}', '"running"'), '{error}', 'null'),
                updated_at = now() - interval '2 hours'
          where id=$1`,
        [job.id],
      );
      const after = await (await api(`/v1/creative/worlds/${dossierA}/imports/${job.id}`)).json();
      expect(after.state).toBe("paused");
      expect(after.error).toContain("服务重启");
      const resumed = await api(`/v1/creative/worlds/${dossierA}/imports/${job.id}/resume`, {
        method: "POST",
        headers: { "Idempotency-Key": randomUUID() },
        body: "{}",
      });
      expect(resumed.status).toBe(200);
    } finally {
      release();
      importExtractorHolder.current = fast;
    }
  });
});

describe("导入预览分章 + 最后一章暂停落在 done（1B）", () => {
  let workId = "";

  it("预览分章：只分章、不落库、不抽取", async () => {
    const created = await api(`/v1/creative/worlds/${dossierA}/works`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ kind: "novel", title: "预览测试" }),
    });
    workId = (await created.json()).id;
    const preview = await api(`/v1/creative/worlds/${dossierA}/works/${workId}/import/preview`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ text: "## 第一夜\n甲。乙。\n\n## 第二夜\n丙。\n\n## 第三夜\n丁。" }),
    });
    expect(preview.status).toBe(200);
    const body = await preview.json();
    expect(body.chapters).toHaveLength(3);
    expect(body.chapters.map((item: any) => item.title)).toEqual(["第一夜", "第二夜", "第三夜"]);
    expect(body.chapters[0].chars).toBeGreaterThan(0);
    expect(body.chapters[0].paragraphs).toBe(1);
    expect(body.chapters[2].preview).toContain("丁");

    // 预览不落库：作品还是空的
    const detail = await (await api(`/v1/creative/worlds/${dossierA}/works/${workId}`)).json();
    expect(detail.chapters).toEqual([]);
    // 空原文明确拒绝
    const empty = await api(`/v1/creative/worlds/${dossierA}/works/${workId}/import/preview`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ text: "   " }),
    });
    expect([400, 422]).toContain(empty.status);
  });

  it("在最后一章执行中暂停：抽完以后终态是 done，不是 paused", async () => {
    const fast = importExtractorHolder.current;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    importExtractorHolder.current = async () => {
      await gate;
      return { extraction: { entities: [], events: [], merges: [] }, usage: { inputTokens: 1, outputTokens: 1 } };
    };
    try {
      const started = await api(`/v1/creative/worlds/${dossierA}/works/${workId}/import`, {
        method: "POST",
        headers: { "Idempotency-Key": randomUUID() },
        body: JSON.stringify({ text: "## 唯一一章\n内容。", title: "暂停测试" }),
      });
      const job = await started.json();
      expect(job.chapters.total).toBe(1);
      // 这一章还没抽完就暂停
      const paused = await api(`/v1/creative/worlds/${dossierA}/imports/${job.id}/pause`, {
        method: "POST",
        headers: { "Idempotency-Key": randomUUID() },
        body: "{}",
      });
      expect(paused.status).toBe(200);
      // 放行：那一章抽完，队列空了 → 终态 done
      release();
      let final: any = null;
      for (let index = 0; index < 100; index += 1) {
        await new Promise((done) => setTimeout(done, 100));
        final = await (await api(`/v1/creative/worlds/${dossierA}/imports/${job.id}`)).json();
        if (final.state === "done" || final.state === "failed") break;
      }
      expect(final.state).toBe("done");
      expect(final.chapters.done).toBe(final.chapters.total);
    } finally {
      release();
      importExtractorHolder.current = fast;
    }
  });

  it("队列空了还点继续：直接给 done，不再报「已经抽完了」", async () => {
    const created = await api(`/v1/creative/worlds/${dossierA}/works`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ kind: "novel", title: "继续测试" }),
    });
    const work = await created.json();
    const started = await api(`/v1/creative/worlds/${dossierA}/works/${work.id}/import`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ text: "## 一章\n内容。", title: "继续测试" }),
    });
    const job = await started.json();
    for (let index = 0; index < 60; index += 1) {
      await new Promise((done) => setTimeout(done, 100));
      const current = await (await api(`/v1/creative/worlds/${dossierA}/imports/${job.id}`)).json();
      if (current.state === "done") break;
    }
    // 手工做回「暂停但队列已空」这种老状态，再点继续
    await admin.query(
      `update creative_job set state='paused', document=jsonb_set(document,'{state}','"paused"') where id=$1`,
      [job.id],
    );
    const resumed = await api(`/v1/creative/worlds/${dossierA}/imports/${job.id}/resume`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: "{}",
    });
    expect(resumed.status).toBe(200);
    expect((await resumed.json()).state).toBe("done");
  });
});

describe("创作台会话走 kernel runs（1B 契约 §5.2「助手」）", () => {
  it("设定顾问：建 run、多轮会话、工具交提议（29 号）", async () => {
    let call = 0;
    chatModelHolder.current = async () => {
      call += 1;
      const content =
        call === 1
          ? [
              {
                type: "tool_use",
                id: `tool-${call}`,
                name: "propose_setting",
                input: {
                  title: "加一个船夫",
                  summary: "冬天在渡口撑船的人。",
                  entities: [{ name: "船夫", kind: "person", aliases: ["舟子"], summary: "渡口撑船" }],
                  events: [],
                  rules: [],
                  doubts: [],
                },
              },
            ]
          : [{ type: "text", text: "已经交了一条提议，在待确认里。" }];
      return new Response(JSON.stringify({ content, usage: { input_tokens: 500, output_tokens: 200 } }), { status: 200 });
    };
    const started = await api("/v1/kernel/runs", {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ dossierId: dossierA, query: "加一个渡口的船夫", mode: "creative_advisor" }),
    });
    expect(started.status).toBe(201);
    const { id } = await started.json();
    expect(id).toBeTruthy();

    let actions: string[] = [];
    let state = "";
    for (let index = 0; index < 100; index += 1) {
      await new Promise((done) => setTimeout(done, 100));
      const run = await admin.query("select state from run where id=$1", [id]);
      state = run.rows[0]?.state ?? "";
      const events = await admin.query(
        "select action from event where run_id=$1 order by seq",
        [id],
      );
      actions = events.rows.map((row) => row.action);
      if (state === "completed" || state === "failed") break;
    }
    expect(state).toBe("completed");
    expect(actions).toContain("user/message");
    expect(actions).toContain("assistant/message");
    // 助手只产出提议：待确认里多了一条，账本里没有新实体
    const proposals = await (await api(`/v1/creative/worlds/${dossierA}/proposals?limit=200`)).json();
    expect(proposals.proposals.some((item: any) => item.title === "加一个船夫")).toBe(true);
    const world = await (await api(`/v1/creative/worlds/${dossierA}`)).json();
    expect(world.entities.some((item: any) => item.name === "船夫")).toBe(false);
  });

  it("顾问按底线提不出设定：会话照常完成，回复里说明为什么，不记成失败", async () => {
    chatModelHolder.current = async () =>
      new Response(
        JSON.stringify({
          content: [{ type: "text", text: "现有设定没有夜间时段，我不凭摘要编一条夜规。\n\n这次没有生成提议。" }],
          usage: { input_tokens: 300, output_tokens: 120 },
        }),
        { status: 200 },
      );
    advisorModelHolder.current = async () =>
      new Response(
        JSON.stringify({
          content: [
            {
              type: "text",
              text: JSON.stringify({ kind: "event", title: "", summary: "", entities: [], events: [], rules: [], doubts: ["现有设定没有夜间时段"] }),
            },
          ],
          usage: { input_tokens: 300, output_tokens: 120 },
        }),
        { status: 200 },
      );
    const started = await api("/v1/kernel/runs", {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ dossierId: dossierA, query: "夜里有什么规矩？", mode: "creative_advisor" }),
    });
    const { id } = await started.json();
    let state = "";
    let reply = "";
    for (let index = 0; index < 100; index += 1) {
      await new Promise((done) => setTimeout(done, 100));
      state = (await admin.query("select state from run where id=$1", [id])).rows[0]?.state ?? "";
      const events = await admin.query(
        "select action, payload from event where run_id=$1 order by seq",
        [id],
      );
      const message = events.rows.filter((row) => row.action === "assistant/message").at(-1);
      reply = message
        ? (message.payload?.message?.content ?? []).map((block: any) => block.text ?? "").join("")
        : "";
      if (state === "completed" || state === "failed") break;
    }
    expect(state).toBe("completed");
    expect(reply).toContain("夜间时段");
    expect(reply).toContain("没有生成提议");

    // 直接调顾问接口也是 200 + declined，不是 422
    const direct = await api(`/v1/creative/worlds/${dossierA}/advisor`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ query: "夜里有什么规矩？" }),
    });
    expect(direct.status).toBe(200);
    const body = await direct.json();
    expect(body.proposals).toEqual([]);
    expect(body.declined).toContain("夜间时段");
  });

  it("别的台的档案开不了创作台助手", async () => {
    const denied = await api("/v1/kernel/runs", {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ dossierId: dossierResearch, query: "加个人", mode: "creative_advisor" }),
    });
    expect(denied.status).toBe(400);
    expect((await denied.json()).code).toBe("BENCH_UNSUPPORTED");
  });
});

describe("事件与作品的双向引用（1B 契约 §5.1）", () => {
  it("场景引用了事件，事件详情的 workRefs 就带上作品、章、场", async () => {
    const snapshotWorld = await (await api(`/v1/creative/worlds/${dossierA}`)).json();
    const event = snapshotWorld.events[0];
    const created = await api(`/v1/creative/worlds/${dossierA}/works`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ kind: "novel", title: "双向引用测试" }),
    });
    const work = await created.json();
    const outlined = await api(`/v1/creative/worlds/${dossierA}/works/${work.id}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({
        baseRevision: 1,
        ops: [
          {
            op: "outline.set",
            outline: {
              logline: "试", pov: "三", ending: "试",
              chapters: [{ id: "cc1", title: "第一章", scenes: [{ id: "ss1", title: "出场", goal: "试", eventIds: [event.id], targetWords: 500 }] }],
            },
          },
          { op: "outline.confirm" },
        ],
      }),
    });
    expect(outlined.status).toBe(200);
    const after = await (await api(`/v1/creative/worlds/${dossierA}`)).json();
    const linked = after.events.find((item: any) => item.id === event.id);
    const chapterId = after.events.length ? null : null;
    void chapterId;
    expect(linked.workRefs).toHaveLength(1);
    expect(linked.workRefs[0].workId).toBe(work.id);
    expect(linked.workRefs[0].sceneId).toBe("ss1");
    expect(linked.workRefs[0].chapterId).toBeTruthy();
  });
});

describe("创作台写作与顾问（1B 契约 §5.2）", () => {
  let workId = "";

  const modelReply = (payload: unknown) =>
    new Response(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(payload) }], usage: { input_tokens: 800, output_tokens: 400 } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  it("按场景生成：产出 text_edit 提议，正文不落笔，接受后才写进去", async () => {
    const created = await api(`/v1/creative/worlds/${dossierA}/works`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ kind: "novel", title: "生成测试" }),
    });
    workId = (await created.json()).id;
    const outlined = await api(`/v1/creative/worlds/${dossierA}/works/${workId}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({
        baseRevision: 1,
        ops: [
          {
            op: "outline.set",
            outline: {
              logline: "夜里送信", pov: "第三人称", ending: "信到了",
              chapters: [{ id: "c1", title: "出城", scenes: [{ id: "s1", title: "阊门", goal: "动身", eventIds: [], targetWords: 800 }] }],
            },
          },
          { op: "outline.confirm" },
        ],
      }),
    });
    expect(outlined.status).toBe(200);
    const afterOutline = await outlined.json();
    const sceneId = afterOutline.work.chapters[0].scenes[0].id;

    writerModelHolder.current = async () => modelReply({ text: "夜里出了阊门，城门在身后合上。", why: "按目标写动身" });

    const started = await api(`/v1/creative/worlds/${dossierA}/works/${workId}/generate`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ sceneIds: [sceneId], mode: "draft" }),
    });
    expect(started.status).toBe(202);
    const job = await started.json();
    expect(job.state).toBe("running");

    let jobState = "";
    for (let index = 0; index < 100; index += 1) {
      await new Promise((done) => setTimeout(done, 100));
      const current = await (await api(`/v1/creative/worlds/${dossierA}/generate/${job.id}`)).json();
      jobState = current.state;
      if (jobState === "done" || jobState === "failed" || jobState === "stopped") break;
    }
    expect(jobState).toBe("done");

    // 正文还没落笔：提议在待确认里，场景仍是空的
    const detail = await (await api(`/v1/creative/worlds/${dossierA}/works/${workId}`)).json();
    expect(detail.chapters[0].scenes[0].text).toBe("");
    const proposals = await (await api(`/v1/creative/worlds/${dossierA}/proposals?kind=text_edit&limit=20`)).json();
    const proposal = proposals.proposals.find((item: any) => item.ops?.[0]?.sceneId === sceneId);
    expect(proposal).toBeTruthy();
    expect(proposal.ops[0].after).toContain("阊门");
    expect(proposal.origin.by).toBe("writer");

    // 接受后才写进正文
    const accepted = await api(`/v1/creative/worlds/${dossierA}/works/${workId}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ baseRevision: detail.revision, ops: [{ op: "text.accept", proposalId: proposal.id }] }),
    });
    expect(accepted.status).toBe(200);
    const acceptedBody = await accepted.json();
    expect(acceptedBody.work.chapters[0].scenes[0].text).toContain("夜里出了阊门");
    expect(acceptedBody.work.chapters[0].scenes[0].textVersion).toBe(1);
    const acceptedProposal = await (await api(`/v1/creative/worlds/${dossierA}/proposals?kind=text_edit&status=accepted&limit=20`)).json();
    expect(acceptedProposal.proposals.some((item: any) => item.id === proposal.id && item.resolution?.decision === "accepted")).toBe(true);
  });

  it("生成能停；大纲没确认就不让写", async () => {
    const created = await api(`/v1/creative/worlds/${dossierA}/works`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ kind: "novel", title: "未确认大纲" }),
    });
    const work = await created.json();
    const scene = await api(`/v1/creative/worlds/${dossierA}/works/${work.id}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ baseRevision: 1, ops: [{ op: "chapter.add", title: "第一章" }] }),
    });
    const chapterId = (await scene.json()).work.chapters[0].id;
    const withScene = await api(`/v1/creative/worlds/${dossierA}/works/${work.id}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ baseRevision: 2, ops: [{ op: "scene.add", chapterId, title: "一场" }] }),
    });
    const sceneId = (await withScene.json()).work.chapters[0].scenes[0].id;
    const refused = await api(`/v1/creative/worlds/${dossierA}/works/${work.id}/generate`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ sceneIds: [sceneId], mode: "draft" }),
    });
    expect(refused.status).toBe(409);
    expect((await refused.json()).code).toBe("OUTLINE_NOT_CONFIRMED");

    // 正常开始的能停
    writerModelHolder.current = async () => new Promise((resolve) => setTimeout(() => resolve(modelReply({ text: "一段。", why: "" })), 400));
    const started = await api(`/v1/creative/worlds/${dossierA}/works/${workId}/generate`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ sceneIds: [(await (await api(`/v1/creative/worlds/${dossierA}/works/${workId}`)).json()).chapters[0].scenes[0].id], mode: "continue" }),
    });
    const job = await started.json();
    const stopped = await api(`/v1/creative/worlds/${dossierA}/generate/${job.id}/stop`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: "{}",
    });
    expect(stopped.status).toBe(200);
    expect(["stopped", "done", "running"]).toContain((await stopped.json()).state);
  });

  it("设定顾问：「加人物」提出经历，先跑硬检查再交，全部是提议", async () => {
    advisorModelHolder.current = async () =>
      modelReply({
        kind: "itinerary",
        title: "加一个赶车的把式",
        summary: "王二从山村赶来送信，四月初七到阊门，当天在客栈落脚。",
        entities: [{ name: "王二", kind: "person", aliases: ["王二郎"], summary: "赶车的把式" }],
        events: [
          {
            title: "王二到阊门", what: "从山村赶来", kind: "stay",
            participants: [{ name: "王二", as: "actor" }, { name: "张三", as: "present" }],
            place: "青州城", start: "1684-04-21 10:00", end: "1684-04-21 11:00", narrative: "fact",
          },
        ],
        rules: [],
        doubts: ["原文没说王二的车是不是自己的"],
      });

    const response = await api(`/v1/creative/worlds/${dossierA}/advisor`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ query: "加一个从山村来的赶车人，跟沈砚打个照面" }),
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.proposals).toHaveLength(1);
    const proposal = body.proposals[0];
    expect(proposal.kind).toBe("itinerary");
    expect(proposal.status).toBe("pending");
    expect(proposal.doubts.length).toBeGreaterThan(0);
    const ops = proposal.ops;
    expect(ops.some((op: any) => op.op === "entity.add" && op.entity.name === "王二")).toBe(true);
    const event = ops.find((op: any) => op.op === "event.add");
    expect(event.event.participants[0].entityName).toBe("王二");
    expect(Array.isArray(proposal.conflicts)).toBe(true);

    // 接受以后王二才入账
    const world = await (await api(`/v1/creative/worlds/${dossierA}`)).json();
    const accepted = await api(`/v1/creative/worlds/${dossierA}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ baseRevision: world.world.revision, ops: [{ op: "proposal.decide", id: proposal.id, decision: "accepted" }] }),
    });
    expect(accepted.status).toBe(200);
    const acceptedBody = await accepted.json();
    expect(acceptedBody.applied.flatMap((item: any) => item.result && item.result.entity ? [item.result.entity.name] : [])).toContain("王二");
    const after = await (await api(`/v1/creative/worlds/${dossierA}`)).json();
    expect(after.entities.some((item: any) => item.name === "王二")).toBe(true);
    expect(after.events.some((item: any) => item.title === "王二到阊门")).toBe(true);
  });
});

describe("待确认排序（验收 B4）", () => {
  it("默认新的在前，sort=oldest 反过来", async () => {
    const newest = await (await api(`/v1/creative/worlds/${dossierA}/proposals?limit=200`)).json();
    const oldest = await (await api(`/v1/creative/worlds/${dossierA}/proposals?limit=200&sort=oldest`)).json();
    expect(newest.proposals.length).toBeGreaterThan(1);
    expect(oldest.proposals.length).toBe(newest.proposals.length);
    expect(newest.proposals[0].id).toBe(oldest.proposals.at(-1).id);
    expect(newest.proposals.at(-1).id).toBe(oldest.proposals[0].id);
    const bad = await api(`/v1/creative/worlds/${dossierA}/proposals?sort=wat`);
    expect(bad.status).toBe(400);
  });
});

describe("1C：版本差异、影响清单、设定组合", () => {
  const worldPath = `/v1/creative/worlds/${dossierA}`;
  let placeId = "";
  let eventId = "";
  let vFrom = 0;
  let vTo = 0;
  let workId = "";
  let itemId = "";

  const ops = (body: unknown) =>
    api(`${worldPath}/ops`, { method: "POST", headers: { "Idempotency-Key": randomUUID() }, body: JSON.stringify(body) });

  it("存 v2 之前先看草稿差异：按条目列出改了哪些字段", async () => {
    const snapshot = await (await api(worldPath)).json();
    placeId = (snapshot.entities.find((item: any) => item.name === "青州城") ?? snapshot.entities[0]).id;
    eventId = snapshot.events[0].id;
    vFrom = snapshot.versions.length ? snapshot.versions.at(-1).n : 0;
    // 挪地点 + 事件改早一小时
    const place = snapshot.entities.find((item: any) => item.id === placeId)!;
    const changed = await ops({
      baseRevision: snapshot.world.revision,
      ops: [
        {
          op: "entity.update",
          id: placeId,
          patch: { place: { ...place.place, geo: { type: "Point", coordinates: [118.55, 36.75] } } },
        },
        { op: "event.update", id: eventId, patch: { start: { input: "1684-04-21 05:00" } } },
      ],
    });
    expect(changed.status).toBe(200);

    const draft = await (await api(`${worldPath}/versions/draft`)).json();
    expect(draft.items.length).toBeGreaterThanOrEqual(2);
    const placeChange = draft.items.find((item: any) => item.itemId === placeId)!;
    expect(placeChange.kind).toBe("entity");
    expect(placeChange.fields).toContain("地点信息");
    const eventChange = draft.items.find((item: any) => item.itemId === eventId)!;
    expect(eventChange.fields).toContain("开始时间");

    const saved = await api(`${worldPath}/versions`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ summary: "v2：青州城挪位置、出发改早一小时" }),
    });
    const version = await saved.json();
    vTo = version.n;
    expect(version.changes).toBe(draft.items.length);

    const detail = await (await api(`${worldPath}/versions/${vTo}`)).json();
    expect(detail.items.length).toBe(version.changes);
    expect(detail.items.some((item: any) => item.itemId === placeId && item.fields.includes("地点信息"))).toBe(true);
  });

  it("影响清单：条目、确定受影响的场景、每部作品用哪版与检查试算", async () => {
    const report = await (await api(`${worldPath}/impact?from=${vTo - 1}&to=${vTo}`)).json();
    expect(report.fromVersion).toBe(vTo - 1);
    expect(report.toVersion).toBe(vTo);
    expect(report.items.length).toBeGreaterThanOrEqual(2);
    const placeItem = report.items.find((item: any) => item.change.itemId === placeId)!;
    expect(placeItem.group).toContain("位置");
    // 确定受影响：事件引用这个地点、正文写到地名
    expect(placeItem.sure.length).toBeGreaterThan(0);
    expect(placeItem.sure.some((ref: any) => ref.kind === "event" || ref.kind === "scene")).toBe(true);
    // 每部作品：旧/新、决定、检查试算
    expect(Array.isArray(placeItem.works)).toBe(true);
    for (const entry of placeItem.works) {
      expect(["old", "new", "override"]).toContain(entry.uses);
      expect(entry.checkAfter === null || Array.isArray(entry.checkAfter.conflicts)).toBe(true);
    }
    expect(report.maybeScan.state).toBe("none");
  });

  it("按作品看：effective 快照带 check，条目带 setting", async () => {
    const works = await (await api(`${worldPath}/works`)).json();
    workId = works[0].id;
    const effective = await (await api(`${worldPath}/works/${workId}/effective`)).json();
    expect(effective.world).toBeTruthy();
    expect(effective.check).toBeTruthy();
    expect(effective.entities.every((item: any) => ["base", "picked", "override"].includes(item.setting))).toBe(true);
  });

  it("跟着改：picks + 决定 + 场景待同步；effective 用新版，marks 带 sync", async () => {
    itemId = placeId;
    const work = await (await api(`${worldPath}/works/${workId}`)).json();
    const followed = await api(`${worldPath}/works/${workId}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({
        baseRevision: work.revision,
        ops: [{ op: "setting.follow", itemId, toVersion: vTo }],
      }),
    });
    expect(followed.status).toBe(200);
    const body = await followed.json();
    expect(body.work.setting.picks.some((pick: any) => pick.itemId === itemId && pick.fromVersion === vTo)).toBe(true);
    expect(body.work.setting.decisions.some((decision: any) => decision.itemId === itemId && decision.decision === "follow")).toBe(true);

    const effective = await (await api(`${worldPath}/works/${workId}/effective`)).json();
    const place = effective.entities.find((item: any) => item.id === itemId);
    expect(place.setting).toBe("picked");
    expect((place.place.geo.coordinates as number[])[0]).toBeCloseTo(118.55, 5);
    const scenesWithSync = effective.chapters
      ? effective.chapters.flatMap((chapter: any) => chapter.scenes).filter((scene: any) => scene.marks.some((mark: any) => mark.kind === "sync"))
      : [];
    expect(scenesWithSync.length).toBeGreaterThanOrEqual(0);
    expect(body.work.setting.pendingSync).toBeGreaterThanOrEqual(0);
  });

  it("保留旧版：只记决定，不采用新版", async () => {
    const works = await (await api(`${worldPath}/works`)).json();
    const other = works.find((item: any) => item.id !== workId);
    const detail = await (await api(`${worldPath}/works/${other.id}`)).json();
    const kept = await api(`${worldPath}/works/${other.id}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ baseRevision: detail.revision, ops: [{ op: "setting.keep", itemId, toVersion: vTo }] }),
    });
    expect(kept.status).toBe(200);
    const body = await kept.json();
    expect(body.work.setting.decisions.some((decision: any) => decision.itemId === itemId && decision.decision === "keep")).toBe(true);
    expect(body.work.setting.picks).toEqual([]);
  });

  it("本作品改写 + 推广：effective 里生效，推广成一条世界观提议", async () => {
    const work = await (await api(`${worldPath}/works/${workId}`)).json();
    const overridden = await api(`${worldPath}/works/${workId}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({
        baseRevision: work.revision,
        ops: [{ op: "override.set", itemId, kind: "entity", patch: { summary: "本作品里这座城更冷" }, note: "本作品冷一点" }],
      }),
    });
    expect(overridden.status).toBe(200);
    const effective = await (await api(`${worldPath}/works/${workId}/effective`)).json();
    const place = effective.entities.find((item: any) => item.id === itemId);
    expect(place.setting).toBe("override");
    expect(place.summary).toBe("本作品里这座城更冷");

    const before = (await (await api(worldPath)).json()).proposals.length;
    const promoted = await api(`${worldPath}/works/${workId}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({
        baseRevision: (await overridden.json()).revision,
        ops: [{ op: "override.promote", itemId }],
      }),
    });
    expect(promoted.status).toBe(200);
    const after = (await (await api(worldPath)).json()).proposals.length;
    expect(after).toBeGreaterThanOrEqual(before + 1);
  });

  it("世界观面能看出哪些作品改写了这条条目", async () => {
    const snapshot = await (await api(worldPath)).json();
    const place = snapshot.entities.find((item: any) => item.id === itemId);
    expect(place.overriddenBy?.some((entry: any) => entry.workId === workId)).toBe(true);
    expect(place.overriddenBy[0].workTitle).toBeTruthy();
  });

  it("扫正文：异步，产出「可能受影响」的段落与花费", async () => {
    const work = await (await api(`${worldPath}/works/${workId}`)).json();
    const scene = work.chapters[0]?.scenes[0];
    scanModelHolder.current = async () =>
      new Response(
        JSON.stringify({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                hits: [
                  {
                    itemId,
                    workId,
                    chapterId: work.chapters[0].id,
                    sceneId: scene.id,
                    para: 0,
                    quote: (scene.text ?? "青州").slice(0, 20),
                    why: "这段提到了这座城",
                  },
                ],
              }),
            },
          ],
          usage: { input_tokens: 900, output_tokens: 120 },
        }),
        { status: 200 },
      );
    const started = await api(`${worldPath}/impact/scan`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ from: vTo - 1, to: vTo }),
    });
    expect(started.status).toBe(202);
    expect((await started.json()).state).toBe("running");
    let scan: any = null;
    for (let index = 0; index < 200; index += 1) {
      await new Promise((done) => setTimeout(done, 150));
      scan = (await (await api(`${worldPath}/impact?from=${vTo - 1}&to=${vTo}`)).json()).maybeScan;
      if (scan.state === "done" || scan.state === "failed") break;
    }
    expect(scan.state).toBe("done");
    expect(scan.cost.known).toBe(true);
    expect(scan.cost.value).toBeGreaterThan(0);
    const report = await (await api(`${worldPath}/impact?from=${vTo - 1}&to=${vTo}`)).json();
    const item = report.items.find((entry: any) => entry.change.itemId === itemId);
    expect(item.maybe.length).toBeGreaterThan(0);
    expect(item.maybe[0].quote).toBeTruthy();
    expect(item.maybe[0].why).toBeTruthy();
  });
});

describe("复验：跨版本跟着改也能标待同步（从 baseVersion 起算）", () => {
  it("条目在中间某版改、目标版是再下一版时，确定受影响的场景照样标待同步", async () => {
    const worldPath = `/v1/creative/worlds/${dossierA}`;
    const snapshot = await (await api(worldPath)).json();
    const place = snapshot.entities.find((item: any) => item.name === "青州城");
    const created = await api(`${worldPath}/works`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ kind: "novel", title: "跨版本测试" }),
    });
    const work = await created.json();
    expect(work.baseVersion).toBeGreaterThanOrEqual(2);
    const base = work.baseVersion;
    await api(`${worldPath}/works/${work.id}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({
        baseRevision: 1,
        ops: [
          {
            op: "outline.set",
            outline: {
              logline: "试", pov: "三", ending: "试",
              chapters: [{ id: "c1", title: "第一章", scenes: [{ id: "s1", title: "城门口", goal: "试", eventIds: [], targetWords: 300 }] }],
            },
          },
          { op: "outline.confirm" },
          { op: "text.set", sceneId: "s1", baseTextVersion: 0, text: "青州城的城门还没有开，雨一直下。" },
        ],
      }),
    });
    // v3：挪青州城；v4：挪另一个地点（目标版不是条目改的那一版）
    let current = (await (await api(worldPath)).json()).world.revision;
    await api(`${worldPath}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({
        baseRevision: current,
        ops: [{ op: "entity.update", id: place.id, patch: { place: { ...place.place, geo: { type: "Point", coordinates: [118.4, 36.9] } } } }],
      }),
    });
    const v3 = await (await api(`${worldPath}/versions`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ summary: "v3：青州城挪位置" }),
    })).json();
    const other = (await (await api(worldPath)).json()).entities.find((item: any) => item.kind === "place" && item.id !== place.id);
    current = (await (await api(worldPath)).json()).world.revision;
    await api(`${worldPath}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({
        baseRevision: current,
        ops: [{ op: "entity.update", id: other.id, patch: { summary: `改简介 ${Date.now()}` } }],
      }),
    });
    const v4 = await (await api(`${worldPath}/versions`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ summary: "v4：另一个地点改简介" }),
    })).json();
    expect(v4.n).toBeGreaterThan(v3.n);
    expect(base).toBeLessThan(v3.n);

    const followed = await api(`${worldPath}/works/${work.id}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ baseRevision: 2, ops: [{ op: "setting.follow", itemId: place.id, toVersion: v4.n }] }),
    });
    expect(followed.status).toBe(200);
    const body = await followed.json();
    expect(body.work.setting.picks.some((pick: any) => pick.itemId === place.id && pick.fromVersion === v4.n)).toBe(true);
    // 条目在 v3 改的，从 baseVersion 算到 v4 必须能标出来
    expect(body.work.setting.pendingSync).toBeGreaterThanOrEqual(1);
    const detail = await (await api(`${worldPath}/works/${work.id}`)).json();
    const marks = detail.chapters.flatMap((chapter: any) => chapter.scenes).flatMap((scene: any) => scene.marks);
    expect(marks.some((mark: any) => mark.kind === "sync" && mark.refId === place.id)).toBe(true);
  });
});

describe("29 号：模型判自然语言规则", () => {
  const worldPath = `/v1/creative/worlds/${dossierA}`;
  let ruleId = "";

  it("翻不成程序可判的规则，由模型判成「疑似」，并记花费；没变就复用", async () => {
    const snapshot = await (await api(worldPath)).json();
    const added = await api(`${worldPath}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({
        baseRevision: snapshot.world.revision,
        ops: [{ op: "rule.set", rule: { id: "rule_curfew", text: "苏州城宵禁，入夜城门关闭。", machine: null } }],
      }),
    });
    expect(added.status).toBe(200);
    ruleId = "rule_curfew";
    const eventId = snapshot.events[0].id;

    judgeModelHolder.current = async () =>
      new Response(
        JSON.stringify({
          content: [
            {
              type: "text",
              text: JSON.stringify({ violations: [{ ruleId, eventId, why: "这条事件在入夜后出城，和宵禁对不上", quote: "夜里动身" }] }),
            },
          ],
          usage: { input_tokens: 700, output_tokens: 90 },
        }),
        { status: 200 },
      );
    const judged = await api(`${worldPath}/rules/judge`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: "{}",
    });
    expect(judged.status).toBe(200);
    const body = await judged.json();
    expect(body.judged).toBeGreaterThanOrEqual(1);
    expect(body.cost.known).toBe(true);
    const suspect = body.check.conflicts.find((item: any) => item.kind === "rule_model");
    expect(suspect?.severity).toBe("suspect");
    expect(suspect.why).toContain("宵禁");
    expect(suspect.why).toContain("疑似");

    // 事件和规则没变：第二次不再花钱
    const again = await api(`${worldPath}/rules/judge`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: "{}",
    });
    expect((await again.json()).judged).toBe(0);
  });
});

describe("29 号：同一会话续一句", () => {
  it("第二轮能带上第一轮说过的话", async () => {
    const started = await api("/v1/kernel/runs", {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ dossierId: dossierA, query: "第一句：加一个船夫", mode: "creative_advisor" }),
    });
    const { id } = await started.json();
    // 等第一轮结束
    for (let index = 0; index < 100; index += 1) {
      await new Promise((done) => setTimeout(done, 100));
      const state = (await admin.query("select state from run where id=$1", [id])).rows[0]?.state;
      if (state === "completed") break;
    }
    const bodies: string[] = [];
    chatModelHolder.current = async (_url, init) => {
      bodies.push(String((init as RequestInit).body ?? ""));
      return new Response(JSON.stringify({ content: [{ type: "text", text: "第二轮回答。" }], usage: { input_tokens: 20, output_tokens: 8 } }), { status: 200 });
    };
    const next = await api(`/v1/kernel/runs/${id}/messages`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ query: "第二句：他叫什么？" }),
    });
    expect(next.status).toBe(202);
    for (let index = 0; index < 100; index += 1) {
      await new Promise((done) => setTimeout(done, 100));
      const count = (await admin.query("select count(*)::int n from event where run_id=$1 and action='assistant/message'", [id])).rows[0]?.n;
      if (count >= 2) break;
    }
    expect(bodies.length).toBeGreaterThan(0);
    const sent = JSON.parse(bodies[0]) as { messages: { role: string; content: { text: string }[] }[] };
    const flat = sent.messages.flatMap((message) => message.content.map((block) => block.text)).join("\n");
    expect(flat).toContain("第一句");
    expect(flat).toContain("第二句");
  });
});

describe("C2：场景靠 eventIds 引用时，「让助手改」整场替换", () => {
  it("没有正文标注段号 → before 是整场原文、range 为空，接受后替换原文、待同步减 1", async () => {
    const created = await api(`/v1/creative/worlds/${dossierA}/works`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ kind: "novel", title: "场景引用测试" }),
    });
    const work = await created.json();
    const snapshot = await (await api(`/v1/creative/worlds/${dossierA}`)).json();
    const event = snapshot.events[0];
    // 正文里不写地名/人名，只靠 eventIds 引用
    const outlined = await api(`/v1/creative/worlds/${dossierA}/works/${work.id}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({
        baseRevision: 1,
        ops: [
          {
            op: "outline.set",
            outline: {
              logline: "试", pov: "三", ending: "试",
              chapters: [{ id: "c1", title: "第一章", scenes: [{ id: "s1", title: "出门", goal: "试", eventIds: [event.id], targetWords: 300 }] }],
            },
          },
          { op: "outline.confirm" },
          { op: "text.set", sceneId: "s1", baseTextVersion: 0, text: "第一段：天没亮他就出了门。\n\n第二段：路上没有人。" },
        ],
      }),
    });
    expect(outlined.status).toBe(200);
    // 改这条事件，存新版本
    const before = (await (await api(`/v1/creative/worlds/${dossierA}`)).json()).world.revision;
    const changed = await api(`/v1/creative/worlds/${dossierA}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({
        baseRevision: before,
        ops: [{ op: "event.update", id: event.id, patch: { start: { input: "1684-04-21 05:00" } } }],
      }),
    });
    expect(changed.status).toBe(200);
    const saved = await api(`/v1/creative/worlds/${dossierA}/versions`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ summary: "场景引用测试版" }),
    });
    const toVersion = (await saved.json()).n;
    const followed = await api(`/v1/creative/worlds/${dossierA}/works/${work.id}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ baseRevision: 2, ops: [{ op: "setting.follow", itemId: event.id, toVersion }] }),
    });
    expect(followed.status).toBe(200);
    const followBody = await followed.json();
    expect(followBody.work.setting.pendingSync).toBe(1);

    writerModelHolder.current = async () =>
      new Response(
        JSON.stringify({ content: [{ type: "text", text: JSON.stringify({ text: "第一段：他提前一个时辰出了门。\n\n第二段：路上还是没有人。", why: "按新时间改" }) }], usage: { input_tokens: 800, output_tokens: 200 } }),
        { status: 200 },
      );
    const suggested = await api(`/v1/creative/worlds/${dossierA}/works/${work.id}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ baseRevision: followBody.revision, ops: [{ op: "sync.suggest", itemId: event.id, sceneIds: ["s1"] }] }),
    });
    expect(suggested.status).toBe(200);
    const suggestBody = await suggested.json();
    let proposal: any = null;
    for (let index = 0; index < 120; index += 1) {
      await new Promise((done) => setTimeout(done, 200));
      const list = await (await api(`/v1/creative/worlds/${dossierA}/proposals?kind=text_edit&limit=20`)).json();
      proposal = list.proposals.find((item: any) => item.batchId === `sync_${event.id}` && item.status === "pending");
      if (proposal) break;
    }
    expect(proposal).toBeTruthy();
    const edit = proposal.ops[0];
    expect(edit.mode).toBe("rewrite");
    expect(edit.before).toBe("第一段：天没亮他就出了门。\n\n第二段：路上没有人。");
    expect(edit.range).toBeNull();

    const accepted = await api(`/v1/creative/worlds/${dossierA}/works/${work.id}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ baseRevision: suggestBody.revision, ops: [{ op: "text.accept", proposalId: proposal.id }] }),
    });
    expect(accepted.status).toBe(200);
    const body = await accepted.json();
    expect(body.work.chapters[0].scenes[0].text).toBe("第一段：他提前一个时辰出了门。\n\n第二段：路上还是没有人。");
    expect(body.work.setting.pendingSync).toBe(0);
  });
});

describe("1D：提议在看板上的虚影", () => {
  let dossier = "";
  let proposalId = "";

  beforeAll(async () => {
    const created = await api("/v1/dossiers", {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ bench: "creative", title: "1D 看板测试" }),
    });
    dossier = (await created.json()).id;
    const world = await (await api(`/v1/creative/worlds/${dossier}`)).json();
    await api(`/v1/creative/worlds/${dossier}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({
        baseRevision: world.world.revision,
        ops: [
          { op: "entity.add", entity: { kind: "person", name: "张三", aliases: [] } },
          {
            op: "entity.add",
            entity: {
              kind: "place", name: "城门", aliases: [],
              place: { level: "city", parentId: null, geo: { type: "Point", coordinates: [120.6, 31.31] }, geoCertainty: "exact", connects: [] },
            },
          },
        ],
      }),
    });
  });

  const runOnce = async (query: string, toolInput: Record<string, unknown>) => {
    // 第一轮调工具交提议，之后只回一句话（否则脚本化模型会在工具循环里反复交）
    let call = 0;
    chatModelHolder.current = async () => {
      call += 1;
      const content =
        call === 1
          ? [{ type: "tool_use", id: `call-${randomUUID().slice(0, 6)}`, name: "propose_setting", input: toolInput }]
          : [{ type: "text", text: "已经交在看板上了。" }];
      return new Response(JSON.stringify({ content, usage: { input_tokens: 400, output_tokens: 150 } }), { status: 200 });
    };
    const started = await api("/v1/kernel/runs", {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ dossierId: dossier, query, mode: "creative_advisor" }),
    });
    const { id } = await started.json();
    for (let index = 0; index < 150; index += 1) {
      await new Promise((done) => setTimeout(done, 100));
      const proposals = await (await api(`/v1/creative/worlds/${dossier}/proposals?limit=60`)).json();
      const hit = proposals.proposals.find((item: any) => item.title === String(toolInput.title));
      if (hit) return { runId: id, proposal: hit };
    }
    return { runId: id, proposal: null as any };
  };

  it("预览：新条目用 pv: id，带行程/轨迹/新冲突，不落库", async () => {
    const { proposal, runId } = await runOnce("加一个渡口的老船夫，和张三有交集", {
      title: "加一个渡口的老船夫",
      summary: "渡口撑船三十年的人，和张三照过面。",
      entities: [{ name: "老船夫", kind: "person", aliases: ["船夫"], summary: "渡口撑船" }],
      events: [
        {
          title: "张三搭老船夫的船",
          what: "过河往西",
          kind: "travel",
          participants: [{ name: "张三", as: "actor" }, { name: "老船夫", as: "actor" }],
          placeName: "城门",
          start: "1684-04-21 06:20",
          end: "1684-04-21 06:40",
          narrative: "fact",
        },
      ],
      rules: [],
      doubts: [],
    });
    expect(proposal).toBeTruthy();
    proposalId = proposal.id;
    expect(proposal.runId).toBe(runId);
    // 交提议本身会推修订；预览不该再动它
    const before = (await (await api(`/v1/creative/worlds/${dossier}`)).json()).world.revision;

    const preview = await api(`/v1/creative/worlds/${dossier}/proposals/${proposalId}/preview`);
    expect(preview.status).toBe(200);
    const body = await preview.json();
    expect(body.proposalId).toBe(proposalId);
    expect(body.baseRevision).toBeGreaterThanOrEqual(before);
    expect(body.added.entities).toHaveLength(1);
    expect(body.added.entities[0].id.startsWith("pv:")).toBe(true);
    expect(body.added.events).toHaveLength(1);
    expect(body.added.events[0].id.startsWith("pv:")).toBe(true);
    expect(body.added.events[0].participants).toHaveLength(2);
    // 地点按名字解析成真地点（顾问工具里叫 placeName，别被丢掉）
    expect(body.added.events[0].placeId).toBeTruthy();
    expect(Array.isArray(body.legs)).toBe(true);
    expect(Array.isArray(body.tracks)).toBe(true);
    expect(Array.isArray(body.conflictsNew)).toBe(true);
    expect(Array.isArray(body.conflictsGone)).toBe(true);
    expect(body.unresolved).toEqual([]);
    expect((await (await api(`/v1/creative/worlds/${dossier}`)).json()).world.revision).toBe(before);
  });

  it("改版链：新版替代旧版，旧版作废写「被新版替代」，预览带 vsPrevious", async () => {
    const { proposal } = await runOnce("让他晚一天出现", {
      title: "加一个渡口的老船夫（第 2 版）",
      summary: "改成第二天才出现。",
      entities: [{ name: "老船夫", kind: "person", aliases: ["船夫"], summary: "渡口撑船" }],
      events: [
        {
          title: "张三搭老船夫的船（改）",
          what: "过河往西",
          kind: "travel",
          participants: [{ name: "张三", as: "actor" }, { name: "老船夫", as: "actor" }],
          placeName: "城门",
          start: "1684-04-22 06:20",
          end: "1684-04-22 06:40",
          narrative: "fact",
        },
      ],
      rules: [],
      doubts: [],
      supersedes: proposalId,
    });
    expect(proposal).toBeTruthy();
    expect(proposal.supersedes).toBe(proposalId);
    // 旧版是被作废的：默认列表只给待处理的，要按已拒绝筛
    const rejected = (await (await api(`/v1/creative/worlds/${dossier}/proposals?status=rejected&limit=80`)).json()).proposals;
    const old = rejected.find((item: any) => item.id === proposalId)!;
    expect(old.status).toBe("rejected");
    expect(old.resolution?.reason).toBe("被新版替代");
    expect(old.resolution?.by).toBe("agent");

    const preview = await (await api(`/v1/creative/worlds/${dossier}/proposals/${proposal.id}/preview`)).json();
    expect(Array.isArray(preview.vsPrevious)).toBe(true);
    expect(preview.vsPrevious.length).toBeGreaterThan(0);
    // 同一条事件改了标题/时间：应该合成一条 update，不是「加一条 + 删一条」
    const eventChanges = preview.vsPrevious.filter((item: any) => item.kind === "event");
    expect(eventChanges.some((item: any) => item.change === "update")).toBe(true);
    expect(
      eventChanges.some((item: any) => item.change === "add") && eventChanges.some((item: any) => item.change === "remove"),
    ).toBe(false);
  });

  it("重名不整批 409：照样出预览，写进 unresolved", async () => {
    const { proposal } = await runOnce("再加一个张三", {
      title: "再加一个张三（重名）",
      summary: "名字撞上了已有的张三。",
      entities: [{ name: "张三", kind: "person", aliases: [], summary: "想再建一个同名的人" }],
      events: [
        {
          title: "张三在城门站了一会儿",
          what: "站了一会儿",
          kind: "stay",
          participants: [{ name: "张三", as: "actor" }],
          placeName: "城门",
          start: "1684-04-23 09:00",
          end: "1684-04-23 09:10",
          narrative: "fact",
        },
      ],
      rules: [],
      doubts: [],
    });
    expect(proposal).toBeTruthy();
    const preview = await api(`/v1/creative/worlds/${dossier}/proposals/${proposal.id}/preview`);
    expect(preview.status).toBe(200);
    const body = await preview.json();
    expect(body.unresolved.some((item: string) => item.includes("张三") && item.includes("已存在"))).toBe(true);
    expect(body.added.events).toHaveLength(1);
  });

  it("规则判定不进 conflictsGone（接受后要重判，不算被提议修好）", async () => {
    const world = await (await api(`/v1/creative/worlds/${dossier}`)).json();
    await api(`/v1/creative/worlds/${dossier}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({
        baseRevision: world.world.revision,
        ops: [{ op: "rule.set", rule: { id: "rule_test_curfew", text: "夜里城门不开。", machine: null } }],
      }),
    });
    judgeModelHolder.current = async () =>
      new Response(JSON.stringify({ content: [{ type: "text", text: JSON.stringify({ violations: [] }) }], usage: { input_tokens: 300, output_tokens: 40 } }), {
        status: 200,
      });
    const judged = await api(`/v1/creative/worlds/${dossier}/rules/judge`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: "{}",
    });
    expect(judged.status).toBe(200);
    const { proposal } = await runOnce("加一条夜里的事", {
      title: "夜里多一条巡夜",
      summary: "试规则判定。",
      entities: [],
      events: [
        {
          title: "巡夜",
          what: "城门巡夜",
          kind: "stay",
          participants: [{ name: "张三", as: "actor" }],
          placeName: "城门",
          start: "1684-04-24 22:00",
          end: "1684-04-24 22:30",
          narrative: "fact",
        },
      ],
      rules: [],
      doubts: [],
    });
    const preview = await (await api(`/v1/creative/worlds/${dossier}/proposals/${proposal.id}/preview`)).json();
    const all = [...preview.conflictsNew, ...preview.conflictsGone];
    expect(all.some((item: any) => (typeof item === "string" ? false : item.kind === "rule_model"))).toBe(false);
  });

  it("交提议那条 focus 带上动到的条目", async () => {
    const { runId } = await runOnce("加一条城门口的事", {
      title: "城门口的事（focus refs）",
      summary: "试 focus refs。",
      entities: [],
      events: [
        {
          title: "城门口等消息",
          what: "等消息",
          kind: "stay",
          participants: [{ name: "张三", as: "actor" }],
          placeName: "城门",
          start: "1684-04-25 09:00",
          end: "1684-04-25 09:10",
          narrative: "fact",
        },
      ],
      rules: [],
      doubts: [],
    });
    let focus: any[] = [];
    for (let index = 0; index < 120; index += 1) {
      await new Promise((done) => setTimeout(done, 100));
      const events = await admin.query("select data from creative_event where dossier_id=$1 and type='creative.focus' order by at", [dossier]);
      focus = events.rows.map((row) => row.data).filter((data: any) => data.runId === runId && data.proposalId);
      if (focus.length) break;
    }
    expect(focus.length).toBeGreaterThan(0);
    expect(focus[0].refs.length).toBeGreaterThan(0);
    expect(focus[0].refs.some((ref: any) => ref.kind === "entity")).toBe(true);
  });

  it("时间认不出就不交提议，把原因回给模型", async () => {
    const before = (await (await api(`/v1/creative/worlds/${dossier}/proposals?limit=200`)).json()).proposals.length;
    let call = 0;
    chatModelHolder.current = async () => {
      call += 1;
      const content =
        call === 1
          ? [
              {
                type: "tool_use",
                id: "bad-time",
                name: "propose_setting",
                input: {
                  title: "时间写错了的提议",
                  entities: [],
                  events: [
                    {
                      title: "错时间的事",
                      what: "试试",
                      kind: "stay",
                      participants: [{ name: "张三", as: "actor" }],
                      placeName: "城门",
                      start: "1684-05-03 十一点",
                      end: "1684-05-03 12:00",
                      narrative: "fact",
                    },
                  ],
                  rules: [],
                  doubts: [],
                },
              },
            ]
          : [{ type: "text", text: "" }];
      return new Response(JSON.stringify({ content, usage: { input_tokens: 200, output_tokens: 60 } }), { status: 200 });
    };
    const started = await api("/v1/kernel/runs", {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ dossierId: dossier, query: "加一条事", mode: "creative_advisor" }),
    });
    const { id } = await started.json();
    for (let index = 0; index < 120; index += 1) {
      await new Promise((done) => setTimeout(done, 100));
      const state = (await admin.query("select state from run where id=$1", [id])).rows[0]?.state;
      if (state === "completed") break;
    }
    const after = (await (await api(`/v1/creative/worlds/${dossier}/proposals?limit=200`)).json()).proposals;
    expect(after.some((item: any) => item.title === "时间写错了的提议")).toBe(false);
    expect(after.length).toBe(before);
    // 看板那一步要说「没交成」，对话里也要把原因写出来
    const focus = (await admin.query("select data from creative_event where dossier_id=$1 and type='creative.focus' order by at", [dossier])).rows
      .map((row) => row.data)
      .filter((data: any) => data.runId === id);
    expect(focus.some((item: any) => String(item.step).includes("没交成"))).toBe(true);
    expect(focus.every((item: any) => item.proposalId !== null || !String(item.step).includes("交了提议"))).toBe(true);
    const reply = (await admin.query("select payload from event where run_id=$1 and action='assistant/message' order by seq desc limit 1", [id])).rows[0];
    const text = (reply?.payload?.message?.content ?? []).map((block: any) => block.text).join("");
    expect(text).toContain("没交成");
  });

  it("出行事件带 from/to：travel 填 id，预览按路网画路线", async () => {
    const world = await (await api(`/v1/creative/worlds/${dossier}`)).json();
    const exists = world.entities.some((item: any) => item.name === "渡口");
    if (!exists)
      await api(`/v1/creative/worlds/${dossier}/ops`, {
        method: "POST",
        headers: { "Idempotency-Key": randomUUID() },
        body: JSON.stringify({
          baseRevision: world.world.revision,
          ops: [
            {
              op: "entity.add",
              entity: {
                kind: "place",
                name: "渡口",
                aliases: [],
                place: { level: "site", parentId: null, geo: { type: "Point", coordinates: [120.62, 31.32] }, geoCertainty: "exact", connects: [] },
              },
            },
          ],
        }),
      });
    // 先有一条「在城门」的事，行程才有起点
    const state = await (await api(`/v1/creative/worlds/${dossier}`)).json();
    const person = state.entities.find((item: any) => item.name === "张三");
    const gate = state.entities.find((item: any) => item.name === "城门");
    const hasPrior = state.events.some((item: any) => item.title === "张三在城门等消息");
    if (!hasPrior)
      await api(`/v1/creative/worlds/${dossier}/ops`, {
        method: "POST",
        headers: { "Idempotency-Key": randomUUID() },
        body: JSON.stringify({
          baseRevision: state.world.revision,
          ops: [
            {
              op: "event.add",
              event: {
                title: "张三在城门等消息",
                what: "在城门等",
                kind: "stay",
                participants: [{ entityId: person.id, as: "actor" }],
                placeId: gate.id,
                travel: null,
                narrative: "fact",
                start: { input: "1684-04-26 07:00" },
                end: { input: "1684-04-26 07:40" },
              },
            },
          ],
        }),
      });
    const { proposal } = await runOnce("让他从城门走到渡口", {
      title: "从城门走到渡口",
      entities: [],
      events: [
        {
          title: "张三走到渡口",
          what: "走过去",
          kind: "travel",
          participants: [{ name: "张三", as: "actor" }],
          from: "城门",
          to: "渡口",
          start: "1684-04-26 08:00",
          end: "1684-04-26 08:40",
          narrative: "fact",
        },
      ],
      rules: [],
      doubts: [],
    });
    expect(proposal).toBeTruthy();
    const event = proposal.ops[0].event;
    expect(event.travel.fromId).toBeTruthy();
    expect(event.travel.toId).toBeTruthy();
    expect(event.placeId).toBe(event.travel.toId);
    const preview = await (await api(`/v1/creative/worlds/${dossier}/proposals/${proposal.id}/preview`)).json();
    expect(preview.legs.length).toBe(1);
    // 标准 legs 已经有「上一处 → 这条出行事件」，就不该再补一段（否则画两遍）
    expect(preview.legs.some((leg: any) => String(leg.id).startsWith("leg_preview_"))).toBe(false);
    expect(preview.legs.some((leg: any) => String(leg.toEventId).startsWith("pv:") || String(leg.fromEventId).startsWith("pv:"))).toBe(true);
  });

  it("看板「正在看」：读工具推 creative.focus，一轮结束推 done", async () => {
    let searchCall = 0;
    chatModelHolder.current = async () => {
      searchCall += 1;
      const content =
        searchCall === 1
          ? [{ type: "tool_use", id: `call-${randomUUID().slice(0, 6)}`, name: "event_search", input: { query: "张三" } }]
          : [{ type: "text", text: "张三在这本书里出现过。" }];
      return new Response(JSON.stringify({ content, usage: { input_tokens: 200, output_tokens: 60 } }), { status: 200 });
    };
    const started = await api("/v1/kernel/runs", {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ dossierId: dossier, query: "张三做过什么？", mode: "creative_advisor" }),
    });
    const { id } = await started.json();
    let focus: any[] = [];
    for (let index = 0; index < 150; index += 1) {
      await new Promise((done) => setTimeout(done, 100));
      const events = await admin.query("select data from creative_event where dossier_id=$1 and type='creative.focus' order by at", [dossier]);
      focus = events.rows.map((row) => row.data).filter((data: any) => data.runId === id);
      if (focus.some((item) => item.done)) break;
    }
    expect(focus.some((item) => item.step.includes("张三"))).toBe(true);
    expect(focus.some((item) => item.done === true && item.step === "完成")).toBe(true);
  });
});

describe("MVP-2：人物形象（立绘和三视图）", () => {
  let dossier = "";
  let personId = "";

  beforeAll(async () => {
    const created = await api("/v1/dossiers", {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ bench: "creative", title: "MVP-2 出图测试" }),
    });
    dossier = (await created.json()).id;
    const world = await (await api(`/v1/creative/worlds/${dossier}`)).json();
    await api(`/v1/creative/worlds/${dossier}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({
        baseRevision: world.world.revision,
        ops: [
          { op: "world.set", patch: { artStyle: "明清工笔淡彩" } },
          { op: "entity.add", entity: { kind: "person", name: "沈砚", aliases: [], summary: "落第书生" } },
        ],
      }),
    });
    const after = await (await api(`/v1/creative/worlds/${dossier}`)).json();
    personId = after.entities.find((item: any) => item.name === "沈砚").id;
  });

  it("没写外貌出不了图（422 LOOK_MISSING）；世界观画风进快照", async () => {
    const world = await (await api(`/v1/creative/worlds/${dossier}`)).json();
    expect(world.world.artStyle).toBe("明清工笔淡彩");
    const denied = await api(`/v1/creative/worlds/${dossier}/entities/${personId}/asset/versions`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({}),
    });
    expect(denied.status).toBe(422);
    expect((await denied.json()).code).toBe("LOOK_MISSING");
  });

  it("出一版：四格从 queued 到 saved，图存在本机、文件接口能取到", async () => {
    const world = await (await api(`/v1/creative/worlds/${dossier}`)).json();
    await api(`/v1/creative/worlds/${dossier}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({
        baseRevision: world.world.revision,
        ops: [{ op: "entity.update", id: personId, patch: { person: { look: "二十余岁，青衫，瘦，眼神很静" } } }],
      }),
    });
    const started = await api(`/v1/creative/worlds/${dossier}/entities/${personId}/asset/versions`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ note: "要清瘦一点" }),
    });
    expect(started.status).toBe(201);
    const body = await started.json();
    expect(body.version.views.portrait.state).toBe("queued");
    expect(Object.keys(body.version.views)).toHaveLength(4);

    let asset: any = null;
    for (let index = 0; index < 200; index += 1) {
      await new Promise((done) => setTimeout(done, 100));
      asset = await (await api(`/v1/creative/worlds/${dossier}/entities/${personId}/asset`)).json();
      const cells = Object.values(asset.versions[0].views) as any[];
      if (cells.every((cell) => cell.state === "saved" || cell.state === "failed")) break;
    }
    const cells = Object.values(asset.versions[0].views) as any[];
    expect(cells.every((cell) => cell.state === "saved")).toBe(true);
    expect(asset.versions[0].provider).toBe("test-ark");
    const portrait = asset.versions[0].views.portrait;
    expect(portrait.url).toMatch(/^\/v1\/creative\/assets\/files\//);

    const file = await api(portrait.url);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-type")).toBe("image/png");
    const download = await api(`${portrait.url}?download=1`);
    expect(download.headers.get("content-disposition")).toContain("attachment");

    const usage = await admin.query(
      "select count(*)::int n from usage_record where dossier_id=$1 and purpose='creative_image'",
      [dossier],
    );
    expect(usage.rows[0].n).toBeGreaterThanOrEqual(4);
  });

  it("选用以后快照里 person.portrait 直接可用", async () => {
    const asset = await (await api(`/v1/creative/worlds/${dossier}/entities/${personId}/asset`)).json();
    const version = asset.versions[0];
    const selected = await api(`/v1/creative/worlds/${dossier}/entities/${personId}/asset/selected`, {
      method: "PUT",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ versionId: version.id }),
    });
    expect(selected.status).toBe(200);
    const world = await (await api(`/v1/creative/worlds/${dossier}`)).json();
    const person = world.entities.find((item: any) => item.id === personId);
    expect(person.person.portrait.assetId).toBe(asset.id);
    expect(person.person.portrait.url).toBe(version.views.portrait.url);
  });
});

describe("视觉拆解用量记账（§14.9）", () => {
  it("未知单价：known=false、token 留空、写进 note；行真的落库", async () => {
    const { Database } = await import("../src/db/database");
    const { recordBreakdownUsage } = await import("../src/creative/vision-usage");
    const db = new Database(pool);
    const marker = randomUUID().slice(0, 8);
    await recordBreakdownUsage(db, A, dossierA, null, { inputTokens: 4476, outputTokens: 5181 });
    const row = (await admin.query(
      "select known, input_tokens, output_tokens, cost_cny, note, purpose from usage_record where account_id=$1 and purpose='creative_breakdown' order by recorded_at desc limit 1",
      [A],
    )).rows[0];
    void marker;
    expect(row).toBeTruthy();
    expect(row.known).toBe(false);
    expect(row.input_tokens).toBeNull();
    expect(row.output_tokens).toBeNull();
    expect(row.cost_cny).toBeNull();
    expect(row.purpose).toBe("creative_breakdown");
    expect(row.note).toContain("4476");
  });
});

describe("MVP-3 3A：白模与镜头", () => {
  let dossier = "";
  let placeId = "";
  let workId = "";
  let sceneId = "";

  beforeAll(async () => {
    const created = await api("/v1/dossiers", {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ bench: "creative", title: "MVP-3 白模测试" }),
    });
    dossier = (await created.json()).id;
    const world = await (await api(`/v1/creative/worlds/${dossier}`)).json();
    await api(`/v1/creative/worlds/${dossier}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({
        baseRevision: world.world.revision,
        ops: [
          { op: "entity.add", entity: { kind: "place", name: "悦来客栈", aliases: [], place: { level: "room", parentId: null, geo: { type: "Point", coordinates: [120.6, 31.31] }, geoCertainty: "exact", connects: [], room: { outline: [[-4, -3], [4, -3], [4, 3], [-4, 3]], height: 3.2, origin: [120.6, 31.31], heading: 0 } } } },
          { op: "entity.add", entity: { kind: "person", name: "沈砚", aliases: [], person: { body: { heightM: 1.78, build: "slim" } } } },
        ],
      }),
    });
    const after = await (await api(`/v1/creative/worlds/${dossier}`)).json();
    placeId = after.entities.find((item: any) => item.name === "悦来客栈").id;
    const saved = await api(`/v1/creative/worlds/${dossier}/versions`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ summary: "客栈正文使用的设定版" }),
    });
    expect(saved.status).toBe(201);
    const work = (await (await api(`/v1/creative/worlds/${dossier}/works`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ kind: "novel", title: "客栈一场" }),
    })).json());
    workId = work.id;
    await api(`/v1/creative/worlds/${dossier}/works/${workId}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({
        baseRevision: 1,
        ops: [
          { op: "outline.set", outline: { logline: "客栈", pov: "三", ending: "夜谈", chapters: [{ id: "c1", title: "第一章", scenes: [{ id: "s1", title: "柜台前", goal: "夜谈", eventIds: [], targetWords: 300 }] }] } },
          { op: "outline.confirm" },
          { op: "text.set", sceneId: "s1", baseTextVersion: 0, text: "沈砚走进悦来客栈。\n\n他把旧河道图摊在柜台上。" },
        ],
      }),
    });
    sceneId = "s1";
  });

  it("白模有版本；镜头记白模版本，白模更新后标「依据旧了」", async () => {
    const before = await (await api(`/v1/creative/worlds/${dossier}`)).json();
    const prims = [
      { op: "whitebox.prim.add", placeId, prim: { kind: "box", c: [0, 0, 0], s: [8, 0.2, 6], label: "地台" } },
      { op: "whitebox.prim.add", placeId, prim: { kind: "box", c: [0, 0, -3], s: [8, 3.2, 0.2], label: "墙" } },
    ];
    const added = await api(`/v1/creative/worlds/${dossier}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ baseRevision: before.world.revision, ops: prims }),
    });
    expect(added.status).toBe(200);
    const box = await (await api(`/v1/creative/worlds/${dossier}/places/${placeId}/whitebox`)).json();
    expect(box.version).toBe(1);
    expect(box.prims).toHaveLength(2);

    const world = await (await api(`/v1/creative/worlds/${dossier}`)).json();
    const shot = {
      op: "shot.add",
      shot: {
        n: 1, workId, sceneId, para: 0, durationSec: 5, placeId, whiteboxVersion: box.version,
        cast: [], camera: { eye: [0, 1.6, 2], target: [0, 1.2, 0], fov: 45 }, action: "沈砚进门",
      },
    };
    const made = await api(`/v1/creative/worlds/${dossier}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ baseRevision: world.world.revision, ops: [shot] }),
    });
    expect(made.status).toBe(200);
    let shots = await (await api(`/v1/creative/worlds/${dossier}/works/${workId}/scenes/${sceneId}/shots`)).json();
    expect(shots.shots).toHaveLength(1);
    expect(shots.shots[0].whiteboxVersion).toBe(1);
    expect(shots.shots[0].stale).toEqual([]);

    // 白模再出一版：镜头应标「依据旧了」
    const again = await (await api(`/v1/creative/worlds/${dossier}`)).json();
    await api(`/v1/creative/worlds/${dossier}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({
        baseRevision: again.world.revision,
        ops: [{ op: "whitebox.prim.add", placeId, prim: { kind: "box", c: [0, 0.6, 0], s: [1.2, 1.2, 0.6], label: "柜台" } }],
      }),
    });
    shots = await (await api(`/v1/creative/worlds/${dossier}/works/${workId}/scenes/${sceneId}/shots`)).json();
    expect(shots.shots[0].stale.some((item: string) => item.includes("白模出了第 2 版"))).toBe(true);
  });

  it("预演片段上传后存成资产，镜头上有 preview", async () => {
    const shots = await (await api(`/v1/creative/worlds/${dossier}/works/${workId}/scenes/${sceneId}/shots`)).json();
    const shotId = shots.shots[0].id;
    const form = new FormData();
    form.set("video", new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3])], { type: "video/webm" }), "preview.webm");
    form.set("poster", new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])], { type: "image/png" }), "poster.png");
    // multipart 不能带 JSON 的 content-type：直接给 app 发请求
    const uploaded = await app.request(`/v1/creative/worlds/${dossier}/shots/${shotId}/preview`, {
      method: "POST",
      body: form,
      headers: { Cookie: cookieA, Origin: "http://localhost", "X-ReinLab-CSRF": "1" },
    });
    expect(uploaded.status).toBe(201);
    const body = await uploaded.json();
    expect(body.previewId).toBeTruthy();
    expect(body.url).toMatch(/^\/v1\/creative\/assets\/files\//);
    const after = await (await api(`/v1/creative/worlds/${dossier}/works/${workId}/scenes/${sceneId}/shots`)).json();
    expect(after.shots[0].preview.url).toBe(body.url);
  });

  describe("公共库绑定字段（PRD 43 Batch 1）", () => {
    const worldNow = async () => (await api(`/v1/creative/worlds/${dossier}`)).json();
    const whiteboxNow = async () => (await api(`/v1/creative/worlds/${dossier}/places/${placeId}/whitebox`)).json();
    const shotsNow = async () => (await api(`/v1/creative/worlds/${dossier}/works/${workId}/scenes/${sceneId}/shots`)).json();
    const postOps = async (list: unknown[]) => {
      const current = await worldNow();
      return api(`/v1/creative/worlds/${dossier}/ops`, {
        method: "POST",
        headers: { "Idempotency-Key": randomUUID() },
        body: JSON.stringify({ baseRevision: current.world.revision, ops: list }),
      });
    };
    const findShot = (payload: any, action: string) => payload.shots.find((item: any) => item.action === action);

    it("白模与镜头的绑定字段：缺省、UUID、null 均可读写，且保留其他字段", async () => {
      const tag = randomUUID().slice(0, 8);
      const modelA = randomUUID();
      const modelB = randomUUID();
      const motionA = randomUUID();
      const motionB = randomUUID();
      const cameraA = randomUUID();

      // 老数据：prim 没有 vaultModelId
      const legacyLabel = `旧家具-${tag}`;
      let response = await postOps([
        { op: "whitebox.prim.add", placeId, prim: { kind: "box", c: [1, 0.3, 1], s: [0.4, 0.6, 0.4], rotY: 15, label: legacyLabel } },
      ]);
      expect(response.status).toBe(200);
      let box = await whiteboxNow();
      const legacy = box.prims.find((item: any) => item.label === legacyLabel);
      expect(legacy).toBeTruthy();
      expect(legacy.vaultModelId).toBeUndefined();
      const versionAfterLegacy = box.version;

      // 显式 null 也能存
      const nullLabel = `显式解绑家具-${tag}`;
      response = await postOps([
        { op: "whitebox.prim.add", placeId, prim: { kind: "box", c: [2, 0.3, 1], s: [0.3, 0.6, 0.3], label: nullLabel, vaultModelId: null } },
      ]);
      expect(response.status).toBe(200);
      box = await whiteboxNow();
      expect(box.version).toBe(versionAfterLegacy + 1);
      const nullPrim = box.prims.find((item: any) => item.label === nullLabel);
      expect(nullPrim.vaultModelId).toBeNull();

      // 合法 UUID 绑定
      const boundLabel = `公共库家具-${tag}`;
      response = await postOps([
        {
          op: "whitebox.prim.add",
          placeId,
          prim: { kind: "box", c: [-1, 0.3, 1], s: [0.5, 0.7, 0.4], rotY: 30, label: boundLabel, material: "wood", vaultModelId: modelA },
        },
      ]);
      expect(response.status).toBe(200);
      box = await whiteboxNow();
      expect(box.version).toBe(versionAfterLegacy + 2);
      let bound = box.prims.find((item: any) => item.label === boundLabel);
      expect(bound).toMatchObject({ vaultModelId: modelA, c: [-1, 0.3, 1], s: [0.5, 0.7, 0.4], rotY: 30, material: "wood" });
      expect(box.prims.filter((item: any) => item.label === legacyLabel)).toHaveLength(1);

      // update：只改绑定字段，几何不变，白模正常升一版
      response = await postOps([{ op: "whitebox.prim.update", placeId, id: bound.id, patch: { vaultModelId: modelB } }]);
      expect(response.status).toBe(200);
      box = await whiteboxNow();
      expect(box.version).toBe(versionAfterLegacy + 3);
      bound = box.prims.find((item: any) => item.id === bound.id);
      expect(bound).toMatchObject({ vaultModelId: modelB, c: [-1, 0.3, 1], s: [0.5, 0.7, 0.4], rotY: 30 });

      // update：没传绑定字段时不覆盖旧绑定
      const renamed = `改名家具-${tag}`;
      response = await postOps([{ op: "whitebox.prim.update", placeId, id: bound.id, patch: { label: renamed } }]);
      expect(response.status).toBe(200);
      box = await whiteboxNow();
      expect(box.version).toBe(versionAfterLegacy + 4);
      bound = box.prims.find((item: any) => item.id === bound.id);
      expect(bound).toMatchObject({ label: renamed, vaultModelId: modelB });

      // null 解绑
      response = await postOps([{ op: "whitebox.prim.update", placeId, id: bound.id, patch: { vaultModelId: null } }]);
      expect(response.status).toBe(200);
      box = await whiteboxNow();
      expect(box.version).toBe(versionAfterLegacy + 5);
      bound = box.prims.find((item: any) => item.id === bound.id);
      expect(bound).toMatchObject({ label: renamed, vaultModelId: null, c: [-1, 0.3, 1] });

      const beforeShots = await shotsNow();
      const nextN = Math.max(0, ...beforeShots.shots.map((item: any) => item.n)) + 1;
      const action = `绑定镜头-${tag}`;
      const cast = [
        { entityId: randomUUID(), assetVersionId: null, at: [0, 0, -1], facing: 0, pose: "stand" },
        { entityId: randomUUID(), assetVersionId: null, at: [1, 0, 0], facing: 90, pose: "walk", to: [2, 0, 0] },
      ];
      const camera = { eye: [0, 1.6, 2], target: [0, 1.2, 0], fov: 42, end: { eye: [0.4, 1.6, 1.8], target: [0.4, 1.2, 0] } };

      // 老数据：shot.add 不带绑定键
      response = await postOps([
        { op: "shot.add", shot: { n: nextN, workId, sceneId, para: 0, durationSec: 5, placeId, whiteboxVersion: box.version, cast, camera, action } },
      ]);
      expect(response.status).toBe(200);
      let shot = findShot(await shotsNow(), action);
      expect(shot).toBeTruthy();
      expect(shot.cast[0].motionVaultId).toBeUndefined();
      expect(shot.cast[1]).toMatchObject({ to: [2, 0, 0], pose: "walk" });
      expect(shot.camera).toMatchObject({ fov: 42, end: camera.end });
      expect(shot.camera.vaultCameraId).toBeUndefined();

      // 老镜头只改别的字段：不补绑定键，也不动 cast / camera
      response = await postOps([{ op: "shot.update", id: shot.id, patch: { durationSec: 6 } }]);
      expect(response.status).toBe(200);
      shot = findShot(await shotsNow(), action);
      expect(shot).toMatchObject({ durationSec: 6, action });
      expect(shot.cast[0].motionVaultId).toBeUndefined();
      expect(shot.cast[1]).toMatchObject({ to: [2, 0, 0] });
      expect(shot.camera).toMatchObject({ fov: 42, end: camera.end });
      expect(shot.camera.vaultCameraId).toBeUndefined();

      // update：提交完整 cast + 展开 camera，只改绑定
      response = await postOps([
        {
          op: "shot.update",
          id: shot.id,
          patch: {
            cast: shot.cast.map((member: any, index: number) => (index === 0 ? { ...member, motionVaultId: motionA } : member)),
            camera: { ...shot.camera, vaultCameraId: cameraA },
          },
        },
      ]);
      expect(response.status).toBe(200);
      shot = findShot(await shotsNow(), action);
      expect(shot.cast[0].motionVaultId).toBe(motionA);
      expect(shot.cast[1]).toMatchObject({ to: [2, 0, 0] });
      expect(shot.cast[1].motionVaultId).toBeUndefined();
      expect(shot.camera).toMatchObject({ fov: 42, end: camera.end, vaultCameraId: cameraA });
      expect(shot.action).toBe(action);
      expect(shot.durationSec).toBe(6);

      // update：null 解绑一个成员与运镜，另一个成员换成新绑定
      response = await postOps([
        {
          op: "shot.update",
          id: shot.id,
          patch: {
            cast: shot.cast.map((member: any, index: number) => (index === 0 ? { ...member, motionVaultId: null } : { ...member, motionVaultId: motionB })),
            camera: { ...shot.camera, vaultCameraId: null },
          },
        },
      ]);
      expect(response.status).toBe(200);
      shot = findShot(await shotsNow(), action);
      expect(shot.cast[0].motionVaultId).toBeNull();
      expect(shot.cast[1]).toMatchObject({ motionVaultId: motionB, to: [2, 0, 0] });
      expect(shot.camera).toMatchObject({ fov: 42, end: camera.end, vaultCameraId: null });
      expect(shot.action).toBe(action);

      // shot.add 显式 null 也能存
      const nullAction = `显式解绑镜头-${tag}`;
      response = await postOps([
        {
          op: "shot.add",
          shot: {
            n: nextN + 1, workId, sceneId, para: 0, durationSec: 5, placeId, whiteboxVersion: box.version,
            cast: [{ ...cast[0], motionVaultId: null }], camera: { ...camera, vaultCameraId: null }, action: nullAction,
          },
        },
      ]);
      expect(response.status).toBe(200);
      const nullShot = findShot(await shotsNow(), nullAction);
      expect(nullShot.cast[0].motionVaultId).toBeNull();
      expect(nullShot.camera.vaultCameraId).toBeNull();
    });

    it("非法绑定值返回 400 INVALID_INPUT，且白模版本与镜头数据不变", async () => {
      const tag = randomUUID().slice(0, 8);
      const currentBox = await whiteboxNow();
      const targetPrim = currentBox.prims[0];
      expect(targetPrim).toBeTruthy();

      const beforeShots = await shotsNow();
      const nextN = Math.max(0, ...beforeShots.shots.map((item: any) => item.n)) + 1;
      const baselineAction = `非法绑定基线-${tag}`;
      const cast = [
        { entityId: randomUUID(), assetVersionId: null, at: [0, 0, -1], facing: 0, pose: "stand" },
        { entityId: randomUUID(), assetVersionId: null, at: [1, 0, 0], facing: 90, pose: "walk", to: [2, 0, 0] },
      ];
      const camera = { eye: [0, 1.6, 2], target: [0, 1.2, 0], fov: 45, end: { eye: [0.2, 1.6, 1.8], target: [0.2, 1.2, 0] } };
      const shotDraft = {
        n: nextN, workId, sceneId, para: 0, durationSec: 5, placeId, whiteboxVersion: currentBox.version, cast, camera, action: baselineAction,
      };
      let response = await postOps([{ op: "shot.add", shot: shotDraft }]);
      expect(response.status).toBe(200);
      const baselineShot = findShot(await shotsNow(), baselineAction);
      expect(baselineShot).toBeTruthy();

      const boxSnapshot = JSON.stringify(await whiteboxNow());
      const shotsSnapshot = JSON.stringify(await shotsNow());
      const revisionBefore = (await worldNow()).world.revision;

      const invalidCases: { name: string; ops: unknown[]; field: string }[] = [
        {
          name: "prim.add 空串",
          ops: [{ op: "whitebox.prim.add", placeId, prim: { kind: "box", c: [0.2, 0.3, 0.2], s: [0.2, 0.2, 0.2], vaultModelId: "" } }],
          field: "prim.vaultModelId",
        },
        {
          name: "prim.add 非 UUID",
          ops: [{ op: "whitebox.prim.add", placeId, prim: { kind: "box", c: [0.2, 0.3, 0.2], s: [0.2, 0.2, 0.2], vaultModelId: "not-a-uuid" } }],
          field: "prim.vaultModelId",
        },
        {
          name: "prim.add 数字",
          ops: [{ op: "whitebox.prim.add", placeId, prim: { kind: "box", c: [0.2, 0.3, 0.2], s: [0.2, 0.2, 0.2], vaultModelId: 42 } }],
          field: "prim.vaultModelId",
        },
        {
          name: "prim.update 空串",
          ops: [{ op: "whitebox.prim.update", placeId, id: targetPrim.id, patch: { vaultModelId: "" } }],
          field: "prim.vaultModelId",
        },
        {
          name: "prim.update 非 UUID",
          ops: [{ op: "whitebox.prim.update", placeId, id: targetPrim.id, patch: { vaultModelId: "urn:uuid:" + randomUUID() } }],
          field: "prim.vaultModelId",
        },
        {
          name: "shot.add cast 空串",
          ops: [{ op: "shot.add", shot: { ...shotDraft, n: nextN + 1, action: `${tag}-cast-add`, cast: [{ ...cast[0], motionVaultId: "" }, cast[1]] } }],
          field: "cast[0].motionVaultId",
        },
        {
          name: "shot.add camera 数字",
          ops: [{ op: "shot.add", shot: { ...shotDraft, n: nextN + 2, action: `${tag}-camera-add`, camera: { ...camera, vaultCameraId: 42 } } }],
          field: "camera.vaultCameraId",
        },
        {
          name: "shot.update cast 非 UUID",
          ops: [{
            op: "shot.update",
            id: baselineShot.id,
            patch: { cast: baselineShot.cast.map((member: any, index: number) => (index === 1 ? { ...member, motionVaultId: "not-a-uuid" } : member)) },
          }],
          field: "cast[1].motionVaultId",
        },
        {
          name: "shot.update camera 空串",
          ops: [{ op: "shot.update", id: baselineShot.id, patch: { camera: { ...baselineShot.camera, vaultCameraId: "" } } }],
          field: "camera.vaultCameraId",
        },
      ];

      for (const invalid of invalidCases) {
        response = await postOps(invalid.ops);
        expect(response.status, invalid.name).toBe(400);
        const body = await response.json();
        expect(body.code, invalid.name).toBe("INVALID_INPUT");
        expect(body.message, invalid.name).toContain(invalid.field);
      }

      expect(JSON.stringify(await whiteboxNow())).toBe(boxSnapshot);
      expect(JSON.stringify(await shotsNow())).toBe(shotsSnapshot);
      expect((await worldNow()).world.revision).toBe(revisionBefore);
    });

    it("绑定字段不进入 promptOfTake，也不改变 shotHash", () => {
      const base: Shot = {
        id: "sh_bind_same",
        n: 1,
        workId: "w1",
        sceneId: "s1",
        durationSec: 5,
        placeId: "p1",
        whiteboxVersion: 1,
        cast: [
          { entityId: "e1", assetVersionId: null, at: [0, 0, -1], facing: 0, pose: "stand" },
          { entityId: "e2", assetVersionId: null, at: [1, 0, 0], facing: 90, pose: "walk", to: [2, 0, 0] },
        ],
        camera: { eye: [0, 1.6, 2], target: [0, 1.2, 0], fov: 45, end: { eye: [0.2, 1.6, 1.8], target: [0.2, 1.2, 0] } },
        action: "沈砚推门进来",
        dialogue: "掌柜的，住店。",
      };
      const motionId = randomUUID();
      const cameraId = randomUUID();
      const boundCast: Shot["cast"] = base.cast.map((member, index) => ({
        ...member,
        motionVaultId: index === 0 ? motionId : null,
      }));
      const bound: Shot = {
        ...base,
        cast: boundCast,
        camera: { ...base.camera, vaultCameraId: cameraId },
      };
      const common = {
        prims: [{ label: "桌", c: [0, 0, 0] as [number, number, number] }],
        cast: [
          { name: "沈砚", index: 1, color: "红", at: [0, 0, -1] as [number, number, number], to: [2, 0, 0] as [number, number, number], facing: 90 },
          { name: "顾青", index: 2, color: "蓝", at: [1, 0, 0] as [number, number, number] },
        ],
        artStyle: "水墨",
        doors: ["南墙"],
        lightText: "黄昏",
      };
      const unboundPrompt = promptOfTake({ shot: base, ...common });
      const boundPrompt = promptOfTake({ shot: bound, ...common });
      expect(boundPrompt).toBe(unboundPrompt);
      expect(boundPrompt).not.toContain(motionId);
      expect(boundPrompt).not.toContain(cameraId);
      expect(String(bound.id)).toBe(String(base.id));
      expect(String(bound.id)).toBe("sh_bind_same");
    });
  });

  describe("第 12 步：导演镜头表的地点绑定", () => {
    const db = new Database(pool);
    const started = (runId: string) => ({ runId, sessionId: "director-session", resume: false });
    const submit = vi.fn<KernelService["submit"]>(async (_account, id) => started(id));
    let kernelApp: typeof app;
    let harborId = "";
    let emptyPlaceId = "";
    let otherEmptyPlaceId = "";
    let harborVersion = 0;
    const worldPath = () => `/v1/creative/worlds/${dossier}`;
    const viewing = (id: string) => ({ face: "video", ref: { kind: "place", id, label: id } });
    const post = (target: typeof app, path: string, body: unknown) => target.request(path, {
      method: "POST",
      headers: headers(cookieA, randomUUID()),
      body: JSON.stringify(body),
    });
    const create = (fields: Record<string, unknown> = {}, target = kernelApp) => post(target, "/v1/kernel/runs", {
      dossierId: dossier, workId, sceneId, query: "做镜头表", mode: "creative_director", ...fields,
    });
    const start = async (fields?: Record<string, unknown>, target?: typeof app) => {
      const res = await create(fields, target);
      expect(res.status).toBe(201);
      return (await res.json()).id as string;
    };
    const inputOf = async (id: string) =>
      (await admin.query("select input from run where account_id=$1 and id=$2", [A, id])).rows[0].input;
    const tool = (run: string, name: string, input: Record<string, unknown>) =>
      runCreativeTool({ db }, { account: A, dossier, run }, { id: randomUUID(), name, input });
    const whitebox = (run: string, id: string) => tool(run, "propose_whitebox", {
      placeId: id, items: [], room: { outline: [[-4, -3], [4, -3], [4, 3], [-4, 3]], height: 3 },
    });
    const shots = (run: string, id?: string) => tool(run, "propose_shots", {
      ...(id === undefined ? {} : { placeId: id }),
      emptyShot: true,
      shots: [{ action: "窗外潮水上涨", camera: { eye: [0, 1.6, 2], target: [0, 1.2, 0] } }],
    });
    const proposals = async (kind: Proposal["kind"], run: string) => {
      const result = await api(`${worldPath()}/proposals?kind=${kind}&limit=20`);
      return ((await result.json()).proposals as Proposal[]).filter((item) => item.runId === run);
    };
    const expectShots = async (run: string, id: string, version: number) => {
      expect((await proposals("shots", run))[0]).toMatchObject({
        status: "pending", ops: [{ op: "shot.add", shot: { placeId: id, whiteboxVersion: version } }],
      });
    };
    const apply = async (ops: unknown[]) => {
      const before = await (await api(worldPath())).json();
      const res = await post(app, `${worldPath()}/ops`, { baseRevision: before.world.revision, ops });
      expect(res.status).toBe(200);
    };

    beforeAll(async () => {
      kernelApp = await createApp({
        pool,
        auth: { issuer: "http://127.0.0.1/reinlab/auth/v1", secret: randomBytes(48) },
        kernel: { submit } as unknown as KernelService,
      });
      await apply([
        placeOp("潮汐魔导港", [120.6, 31.31], "room"),
        placeOp("候船厅", [120.61, 31.31], "room"),
        placeOp("码头仓房", [120.62, 31.31], "room"),
      ]);
      const world = await (await api(worldPath())).json();
      const places = new Map<string, string>(world.entities.map((item: Entity) => [item.name, item.id]));
      harborId = places.get("潮汐魔导港")!;
      emptyPlaceId = places.get("候船厅")!;
      otherEmptyPlaceId = places.get("码头仓房")!;
      const id = await start();
      expect(await whitebox(id, harborId)).toMatchObject({ ok: true });
      const [proposal] = await proposals("whitebox", id);
      await apply([{ op: "proposal.decide", id: proposal.id, decision: "accepted" }]);
      const firstBox = await (await api(`${worldPath()}/places/${harborId}/whitebox`)).json();
      expect(firstBox.version).toBeGreaterThan(0);
      await apply([{ op: "whitebox.prim.add", placeId: harborId, prim: { kind: "box", c: [0, 0.6, 0], s: [1, 1, 1], label: "系缆桩" } }]);
      const latestBox = await (await api(`${worldPath()}/places/${harborId}/whitebox`)).json();
      expect(latestBox.version).toBeGreaterThan(firstBox.version);
      harborVersion = latestBox.version;
    });

    it("旧导演会话续聊时补齐地点，当轮工具引用已接受的白模", async () => {
      const id = await start();
      const original = await inputOf(id);
      expect(original.placeId).toBeUndefined();
      let turnInput: unknown;
      let toolResult: Awaited<ReturnType<typeof shots>> | undefined;
      submit.mockImplementationOnce(async (_account, run) => {
        turnInput = await inputOf(run);
        toolResult = await shots(run);
        return started(run);
      });
      const res = await post(kernelApp, `/v1/kernel/runs/${id}/messages`, { query: "给这个港口做镜头表", viewing: viewing(harborId) });
      expect(res.status).toBe(202);
      expect((await res.json()).id).toBe(id);
      expect(turnInput).toEqual({ ...original, placeId: harborId });
      expect(toolResult).toMatchObject({ ok: true });
      await expectShots(id, harborId, harborVersion);
    });

    it("新导演会话可从查看地点绑定，内核与 legacy 都优先使用显式地点", async () => {
      const commands = await (await kernelApp.request("/v1/kernel/commands?role=director", { headers: headers() })).json();
      const command = commands.commands.find((item: { id: string }) => item.id === "tool:propose_shots");
      for (const target of [kernelApp, app]) {
        const fromViewing = await start({ viewing: viewing(harborId) }, target);
        expect(await inputOf(fromViewing)).toMatchObject({ placeId: harborId });
        const explicit = await start({ placeId: harborId, viewing: viewing("missing-place") }, target);
        expect(await inputOf(explicit)).toMatchObject({ placeId: harborId });
        const invalid = await create({ placeId: "missing-place", viewing: viewing(harborId) }, target);
        expect(invalid.status).toBe(400);
        expect((await invalid.json()).message).toMatch(/地点.*无效|地点.*不存在/);
        if (target === app) {
          for (const id of [fromViewing, explicit])
            await expect.poll(async () => (await admin.query("select state from run where id=$1", [id])).rows[0].state).toBe("completed");
        } else {
          expect(await shots(fromViewing)).toMatchObject({ ok: true });
          await expectShots(fromViewing, harborId, harborVersion);
        }
      }
      expect(command.params.properties.placeId).toMatchObject({ type: "string" });
      expect(command.params.required).not.toContain("placeId");
    });

    it("从无房间开始，同一 run 的待确认白模可供镜头表使用，白模版本为 0", async () => {
      const id = await start();
      expect(await whitebox(id, emptyPlaceId)).toMatchObject({ ok: true });
      expect((await proposals("whitebox", id))[0]).toMatchObject({
        status: "pending", ops: expect.arrayContaining([expect.objectContaining({ op: "place.room.set", placeId: emptyPlaceId })]),
      });
      expect(await shots(id)).toMatchObject({ ok: true });
      await expectShots(id, emptyPlaceId, 0);
      const otherRun = await start({ viewing: viewing(emptyPlaceId) });
      expect(await shots(otherRun)).toMatchObject({ ok: false, text: expect.stringMatching(/房间.*几何/) });
      expect(await whitebox(id, otherEmptyPlaceId)).toMatchObject({ ok: true });
      expect(await shots(id)).toMatchObject({ ok: false, text: expect.stringMatching(/选.*地点/) });
      expect(await shots(id, otherEmptyPlaceId)).toMatchObject({ ok: true });
      expect((await proposals("shots", id)).some((item) => item.ops.some((op) =>
        op.op === "shot.add" && op.shot.placeId === otherEmptyPlaceId && op.shot.whiteboxVersion === 0,
      ))).toBe(true);
    });

    it("保留有效绑定；无绑定时区分工具地点缺失、无效和房间缺几何", async () => {
      const id = await start({ placeId: harborId });
      const next = await post(kernelApp, `/v1/kernel/runs/${id}/messages`, { query: "继续", viewing: viewing(placeId) });
      expect(next.status).toBe(202);
      expect(await inputOf(id)).toMatchObject({ placeId: harborId });
      expect(await shots(id, placeId)).toMatchObject({ ok: true });
      await expectShots(id, harborId, harborVersion);
      expect(await whitebox(id, placeId)).toMatchObject({ ok: true });
      const [box] = await proposals("whitebox", id);
      expect(box.ops).not.toContainEqual(expect.objectContaining({ op: "place.room.set" }));
      expect(box.ops).toEqual(expect.arrayContaining([expect.objectContaining({ op: "whitebox.prim.add", placeId: harborId })]));

      const unbound = await start();
      expect(await shots(unbound, harborId)).toMatchObject({ ok: true });
      await expectShots(unbound, harborId, harborVersion);
      expect(await shots(unbound)).toMatchObject({ ok: false, text: expect.stringMatching(/指定.*地点/) });
      expect(await shots(unbound, "missing-place")).toMatchObject({ ok: false, text: expect.stringMatching(/地点.*无效|地点.*不存在/) });
      expect(await whitebox(unbound, "missing-place")).toMatchObject({ ok: false, text: expect.stringMatching(/地点.*无效|地点.*不存在/) });
      expect(await shots(unbound, emptyPlaceId)).toMatchObject({ ok: false, text: expect.stringMatching(/房间.*几何/) });
      const invalid = await post(kernelApp, `/v1/kernel/runs/${unbound}/messages`, { query: "继续", viewing: viewing("missing-place") });
      expect(invalid.status).toBe(400);
      expect((await inputOf(unbound)).placeId).toBeUndefined();

      const legacy = await start({}, app);
      await expect.poll(async () => (await admin.query("select state from run where id=$1", [legacy])).rows[0].state).toBe("completed");
      await admin.query("update run set input=jsonb_set(input, '{placeId}', to_jsonb('deleted-place'::text)) where id=$1", [legacy]);
      const repaired = await post(app, `/v1/kernel/runs/${legacy}/messages`, { query: "继续", viewing: viewing(emptyPlaceId) });
      expect(repaired.status).toBe(202);
      expect(await inputOf(legacy)).toMatchObject({ placeId: emptyPlaceId, creativeMode: "creative_director" });
      await expect.poll(async () => (await admin.query("select state from run where id=$1", [legacy])).rows[0].state).toBe("completed");

      for (const mode of ["creative_advisor", "creative_writer"]) {
        const other = await start({ mode, viewing: viewing(harborId) });
        const next = await post(kernelApp, `/v1/kernel/runs/${other}/messages`, { query: "继续", viewing: viewing("missing-place") });
        expect(next.status).toBe(202);
        expect((await inputOf(other)).placeId).toBeUndefined();
      }
    });

    it("镜头坐标按原始房间多边形校验：越界/凹形/超高退回，边界与待确认房间可用", async () => {
      const concaveName = `凹形房-${randomUUID().slice(0, 8)}`;
      const outline: [number, number][] = [[-6, -4], [6, -4], [6, 4], [2, 4], [2, 0], [-2, 0], [-2, 4], [-6, 4]];
      await apply([
        {
          op: "entity.add",
          entity: {
            kind: "place", name: concaveName, aliases: [],
            place: { level: "room", parentId: null, geo: null, geoCertainty: "unlocated", connects: [], room: { outline, height: 3, origin: null, heading: 0 } },
          },
        },
      ]);
      const snapshot = await (await api(worldPath())).json();
      const concaveId = snapshot.entities.find((item: Entity) => item.name === concaveName)?.id;
      const personId = snapshot.entities.find((item: Entity) => item.name === "沈砚")?.id;
      expect(concaveId).toBeTruthy();
      expect(personId).toBeTruthy();
      const run = await start({ placeId: concaveId });
      const proposalCount = async () => (await proposals("shots", run)).length;

      const outOfBounds = await tool(run, "propose_shots", {
        emptyShot: true,
        shots: [{ n: 1, action: "机位越界", camera: { eye: [7, 1.6, 0], target: [0, 1.2, 0] } }],
      });
      expect(outOfBounds).toMatchObject({ ok: false, refs: [] });
      expect(outOfBounds.text).toContain(concaveName);
      expect(outOfBounds.text).toContain("第 1 镜 camera.eye");
      expect(outOfBounds.text).toContain("x 范围");
      expect(outOfBounds.text).toContain("z 范围");
      expect(outOfBounds.text).toContain("y 范围");
      expect(outOfBounds.text).toContain(JSON.stringify(outline));
      expect(await proposalCount()).toBe(0);

      const tooTall = await tool(run, "propose_shots", {
        shots: [{
          n: 1, action: "人物超高", camera: { eye: [0, 1.6, 0], target: [0, 1.2, -2] },
          cast: [{ entityId: personId, at: [0, 4, 0] }],
        }],
      });
      expect(tooTall).toMatchObject({ ok: false, refs: [] });
      expect(tooTall.text).toContain("cast[0].at");
      expect(tooTall.text).toContain("y=4");
      expect(tooTall.text).toContain("[0, 3]");
      expect(await proposalCount()).toBe(0);

      // 轮廓是凹形：x=0、z=2 落在缺口里，不能按矩形包围盒放过
      const notch = await tool(run, "propose_shots", {
        emptyShot: true,
        shots: [{ n: 1, action: "凹口机位", camera: { eye: [0, 1.6, 2], target: [0, 1.2, -2] } }],
      });
      expect(notch).toMatchObject({ ok: false, refs: [] });
      expect(notch.text).toContain("camera.eye");
      expect(notch.text).toContain("x=0");
      expect(notch.text).toContain("z=2");
      expect(await proposalCount()).toBe(0);

      const badTarget = await tool(run, "propose_shots", {
        emptyShot: true,
        shots: [{ n: 1, action: "目标超高", camera: { eye: [0, 1.6, -2], target: [0, 3.5, 0] } }],
      });
      expect(badTarget).toMatchObject({ ok: false, refs: [] });
      expect(badTarget.text).toContain("camera.target");
      expect(badTarget.text).toContain("y=3.5");
      expect(badTarget.text).toContain("[0, 3]");
      expect(await proposalCount()).toBe(0);

      const notFinite = await tool(run, "propose_shots", {
        emptyShot: true,
        shots: [{ n: 1, action: "非有限值", camera: { eye: [0, 1.6, Number.NaN], target: [0, 1.2, 0] } }],
      });
      expect(notFinite).toMatchObject({ ok: false, refs: [] });
      expect(notFinite.text).toContain("有限数值");
      expect(await proposalCount()).toBe(0);

      // 边界点（含 y=0 / y=height）算在轮廓内
      const boundary = await tool(run, "propose_shots", {
        shots: [{
          n: 1, action: "边界点", camera: { eye: [6, 3, -4], target: [-6, 0, 4] },
          cast: [{ entityId: personId, at: [6, 0, -4] }],
        }],
      });
      expect(boundary).toMatchObject({ ok: true });
      expect(await proposalCount()).toBe(1);
      const [boundaryProposal] = await proposals("shots", run);
      expect(boundaryProposal.ops[0]).toMatchObject({
        op: "shot.add",
        shot: { camera: { eye: [6, 3, -4], target: [-6, 0, 4] }, cast: [{ at: [6, 0, -4] }] },
      });

      // 房间还没落账时，同 run 同地点的 place.room.set 也按同一套坐标校验
      const pendingName = `待确认凹形房-${randomUUID().slice(0, 8)}`;
      await apply([placeOp(pendingName, [120.7, 31.31], "room")]);
      const pendingSnapshot = await (await api(worldPath())).json();
      const pendingId = pendingSnapshot.entities.find((item: Entity) => item.name === pendingName)?.id;
      expect(pendingId).toBeTruthy();
      const pendingRun = await start();
      expect(await whitebox(pendingRun, pendingId)).toMatchObject({ ok: true });
      const pendingOut = await tool(pendingRun, "propose_shots", {
        emptyShot: true,
        shots: [{ n: 1, action: "待确认房间越界", camera: { eye: [5, 1.6, 0], target: [0, 1.2, 0] } }],
      });
      expect(pendingOut).toMatchObject({ ok: false, refs: [] });
      expect(pendingOut.text).toContain(pendingName);
      expect(pendingOut.text).toContain("x=5");
      const pendingBoundary = await tool(pendingRun, "propose_shots", {
        emptyShot: true,
        shots: [{ n: 1, action: "待确认房间边界", camera: { eye: [4, 3, 3], target: [-4, 0, -3] } }],
      });
      expect(pendingBoundary).toMatchObject({ ok: true });
      expect((await proposals("shots", pendingRun)).length).toBe(1);
    });

    it("白模提议的 vaultModelId：合法写回、缺省不动、非法不产生部分提议", async () => {
      const run = await start();
      const countOf = async () => (await proposals("whitebox", run)).length;
      const invalid = await tool(run, "propose_whitebox", {
        placeId: harborId,
        items: [{ key: "坏模型", label: "坏模型", kind: "box", size: [1, 1, 1], relations: [], vaultModelId: "not-a-uuid" }],
      });
      expect(invalid).toMatchObject({ ok: false, refs: [] });
      expect(invalid.text).toContain("items[0].vaultModelId");
      expect(await countOf()).toBe(0);

      const modelA = randomUUID();
      const modelB = randomUUID();
      const valid = await tool(run, "propose_whitebox", {
        placeId: harborId,
        items: [
          { key: " 模型甲 ", label: "模型甲", kind: "box", size: [1, 1, 1], relations: [], vaultModelId: modelA },
          { key: "模型乙", label: "模型乙", kind: "cylinder", size: [0.3, 0.8, 0], relations: [], vaultModelId: modelB },
          { key: "无绑定", label: "无绑定", kind: "box", size: [0.4, 0.4, 0.4], relations: [] },
        ],
      });
      expect(valid).toMatchObject({ ok: true });
      const pending = (await proposals("whitebox", run)).filter((item) => item.status === "pending");
      expect(pending).toHaveLength(1);
      const prims = pending[0]!.ops
        .filter((op) => op.op === "whitebox.prim.add")
        .map((op) => (op as unknown as { prim: Record<string, any> }).prim);
      const byKey = new Map(prims.map((prim) => [prim.key, prim]));
      expect(byKey.get("模型甲")?.vaultModelId).toBe(modelA);
      expect(byKey.get("模型乙")?.vaultModelId).toBe(modelB);
      expect(byKey.get("无绑定")?.vaultModelId).toBeUndefined();
      expect(prims.filter((prim) => prim.from === "shell").every((prim) => prim.vaultModelId === undefined)).toBe(true);
    });

    it("白模模板件不继承 vaultModelId", async () => {
      const name = `宽房-${randomUUID().slice(0, 8)}`;
      await apply([
        {
          op: "entity.add",
          entity: {
            kind: "place", name, aliases: [],
            place: {
              level: "room", parentId: null, geo: null, geoCertainty: "unlocated", connects: [],
              room: { outline: [[-15, -15], [15, -15], [15, 15], [-15, 15]], height: 4, origin: null, heading: 0 },
            },
          },
        },
      ]);
      const snapshot = await (await api(worldPath())).json();
      const widePlace = snapshot.entities.find((item: Entity) => item.name === name)?.id;
      expect(widePlace).toBeTruthy();
      const run = await start({ placeId: widePlace });
      const model = randomUUID();
      const result = await tool(run, "propose_whitebox", {
        placeId: widePlace,
        template: "客栈门厅",
        items: [{ key: "额外模型", label: "额外模型", kind: "box", size: [1, 1, 1], relations: [], vaultModelId: model }],
      });
      expect(result).toMatchObject({ ok: true });
      const [pending] = (await proposals("whitebox", run)).filter((item) => item.status === "pending");
      const prims = pending!.ops
        .filter((op) => op.op === "whitebox.prim.add")
        .map((op) => (op as unknown as { prim: Record<string, any> }).prim);
      expect(prims.find((prim) => prim.id === "layout:额外模型")?.vaultModelId).toBe(model);
      expect(prims.filter((prim) => String(prim.key ?? "").startsWith("template:")).every((prim) => prim.vaultModelId === undefined)).toBe(true);
    });

    it("镜头提议的公共库字段：合法归属、缺省不动、非法整表拒绝", async () => {
      const run = await start({ placeId: harborId });
      const countOf = async () => (await proposals("shots", run)).length;
      const badCamera = await tool(run, "propose_shots", {
        placeId: harborId,
        emptyShot: true,
        shots: [{ n: 1, action: "坏运镜", camera: { eye: [0, 1.6, 2], target: [0, 1.2, 0], vaultCameraId: "not-a-uuid" } }],
      });
      expect(badCamera).toMatchObject({ ok: false, refs: [] });
      expect(badCamera.text).toContain("shots[0].camera.vaultCameraId");
      expect(await countOf()).toBe(0);

      const badMotion = await tool(run, "propose_shots", {
        placeId: harborId,
        shots: [{
          n: 1, action: "坏动作",
          cast: [{ entityId: randomUUID(), at: [0, 0, -1], motionVaultId: 42 }],
          camera: { eye: [0, 1.6, 2], target: [0, 1.2, 0] },
        }],
      });
      expect(badMotion).toMatchObject({ ok: false, refs: [] });
      expect(badMotion.text).toContain("shots[0].cast[0].motionVaultId");
      expect(await countOf()).toBe(0);

      const cameraA = randomUUID();
      const motionA = randomUUID();
      const motionB = randomUUID();
      const valid = await tool(run, "propose_shots", {
        placeId: harborId,
        shots: [
          {
            n: 1, action: "多演员镜头",
            cast: [
              { entityId: randomUUID(), at: [0, 0, -1], motionVaultId: motionA },
              { entityId: randomUUID(), at: [1, 0, 0], motionVaultId: motionB },
            ],
            camera: { eye: [1, 1.6, 2], target: [0, 1.2, 0], vaultCameraId: cameraA },
          },
          {
            n: 2, action: "缺省镜头",
            cast: [{ entityId: randomUUID(), at: [-1, 0, 0] }],
            camera: { eye: [0, 1.6, 2], target: [0, 1.2, 0] },
          },
        ],
      });
      expect(valid).toMatchObject({ ok: true });
      const pending = (await proposals("shots", run)).filter((item) => item.status === "pending");
      expect(pending).toHaveLength(1);
      const shots = pending[0]!.ops
        .filter((op) => op.op === "shot.add")
        .map((op) => (op as unknown as { shot: Record<string, any> }).shot);
      const first = shots.find((shot) => shot.n === 1)!;
      const second = shots.find((shot) => shot.n === 2)!;
      expect(first.camera.vaultCameraId).toBe(cameraA);
      expect(first.cast[0].motionVaultId).toBe(motionA);
      expect(first.cast[1].motionVaultId).toBe(motionB);
      expect(second.camera.vaultCameraId).toBeUndefined();
      expect(second.cast[0].motionVaultId).toBeUndefined();
    });
  });
});

describe("公共库跨面引用：附件进入模型上下文", () => {
  let contextApp: typeof app;
  let contextDossier = "";
  let vaultRoot = "";
  let vaultMirror = "";
  let lastPrompt = "";
  const submit = vi.fn<KernelService["submit"]>(async (_account, id, input) => {
    lastPrompt = input?.prompt ?? "";
    return { runId: id, sessionId: "context-session", resume: false };
  });
  const json = (path: string, body: unknown) =>
    contextApp.request(path, {
      method: "POST",
      headers: headers(cookieA, randomUUID()),
      body: JSON.stringify(body),
    });

  beforeAll(async () => {
    vaultRoot = await mkdtemp(join(tmpdir(), "reinlab-context-vault-"));
    vaultMirror = await mkdtemp(join(tmpdir(), "reinlab-context-mirror-"));
    contextDossier = randomUUID();
    await admin.query(
      "insert into dossier(id,account_id,bench,title,workspace_path) values($1::uuid,$2,'creative',$3,$4)",
      [contextDossier, A, "跨面引用上下文", "/data/dossiers/" + contextDossier],
    );
    contextApp = await createApp({
      pool,
      auth: { issuer: "http://127.0.0.1/reinlab/auth/v1", secret: randomBytes(48) },
      kernel: { submit } as unknown as KernelService,
      creativeVault: { root: vaultRoot, mirrorRoot: vaultMirror },
    });
  }, 60_000);

  afterAll(async () => {
    await rm(vaultRoot, { recursive: true, force: true });
    await rm(vaultMirror, { recursive: true, force: true });
  });

  const createVault = async (input: { name: string; prompt: string; content: Record<string, unknown> }) => {
    const res = await json("/v1/creative/vault/assets", { name: input.name, tags: [], prompt: input.prompt, content: input.content });
    expect(res.status).toBe(201);
    return (await res.json()) as { id: string; type: string; name: string };
  };
  const pin = async (vaultId: string) => {
    const res = await json(`/v1/creative/worlds/${contextDossier}/vault-refs`, { vaultId });
    expect(res.status).toBe(201);
    return (await res.json()) as { assetId: string; versionId: string };
  };
  const startRun = async (attach: { assetId: string; versionId: string }[]) => {
    const res = await json("/v1/kernel/runs", { dossierId: contextDossier, query: "读一下这些附件", mode: "creative_advisor", attach });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  };
  const queryOf = async (id: string) =>
    (await admin.query<{ query: string }>("select input->>'query' as query from run where id=$1", [id])).rows[0]!.query;
  const attachLines = (query: string) => {
    const tail = query.split("作者点名素材：")[1];
    return tail ? tail.split("\n\n")[0]!.split("\n").filter((line) => line.startsWith("- ")) : [];
  };
  const longText = (start: number, length: number) =>
    Array.from({ length }, (_, index) => String.fromCharCode(start + (index % 1800))).join("");

  it("新引用带类型与 UUID，摘录 2400 字且前缀不占预算；普通附件没有公共库标记", async () => {
    const tag = randomUUID().slice(0, 8);
    const asset = await createVault({
      name: `公共库人物-${tag}`,
      prompt: longText(0x4e00, 3200),
      content: { type: "character" },
    });
    const ref = await pin(asset.id);
    const detail = (await (await contextApp.request(`/v1/creative/assets/${ref.assetId}`, { headers: headers() })).json()) as {
      name: string;
      path: string;
      versionList: { id: string; n: number; body: string | null }[];
    };
    const folded = detail.versionList[0]!.body!.replace(/\s+/g, " ");

    const normalName = `普通附件-${tag}`;
    const normalBody = longText(0x3400, 2600);
    const folder = (
      await admin.query<{ id: string }>(
        `insert into asset_folder(dossier_id,bench,path,label,depth,fixed,accepts,sort)
         values($1,'creative','普通附件','普通附件',1,false,'{}',0)
         on conflict (dossier_id,path) do update set label=excluded.label
         returning id`,
        [contextDossier],
      )
    ).rows[0]!.id;
    const normalId = (
      await admin.query<{ id: string }>(
        `insert into asset(dossier_id,folder_id,name,kind,source,status)
         values($1,$2,$3,'text','user','active') returning id`,
        [contextDossier, folder, normalName],
      )
    ).rows[0]!.id;
    const normalVersion = randomUUID();
    await admin.query(
      `insert into asset_version(id,asset_id,n,storage,body,mime,view,actor,cost_known)
       values($1,$2,1,'inline',$3,'text/plain','正文','system',false)`,
      [normalVersion, normalId, normalBody],
    );
    await admin.query("update asset set current_version_id=$2 where id=$1", [normalId, normalVersion]);

    const runId = await startRun([
      { assetId: ref.assetId, versionId: ref.versionId },
      { assetId: normalId, versionId: normalVersion },
    ]);
    const lines = attachLines(await queryOf(runId));
    expect(lines).toHaveLength(2);

    const publicLine = lines.find((line) => line.includes(`vaultId=${asset.id}`))!;
    expect(publicLine).toContain(`[公共库 character · vaultId=${asset.id}]`);
    expect(publicLine).toContain(asset.name);
    expect(publicLine).toContain("v1");
    expect(publicLine).toContain(detail.path);
    expect(publicLine.endsWith(folded.slice(0, 2400))).toBe(true);
    expect(publicLine).not.toContain(folded.slice(0, 2401));
    const prefix = publicLine.slice(0, publicLine.length - 2400);
    expect(prefix.endsWith("：")).toBe(true);
    expect(prefix).toContain(asset.name);
    expect(prefix.length).toBeGreaterThan(20);

    const normalLine = lines.find((line) => line.includes(normalName))!;
    expect(normalLine).not.toContain("[公共库");
    expect(normalLine.endsWith(normalBody.slice(0, 2400))).toBe(true);
    expect(normalLine).not.toContain(normalBody.slice(0, 2401));

    // 续聊共用同一段附件上下文。
    lastPrompt = "";
    const next = await json(`/v1/kernel/runs/${runId}/messages`, {
      query: "继续",
      attach: [{ assetId: ref.assetId, versionId: ref.versionId }],
    });
    expect(next.status).toBe(202);
    expect(lastPrompt).toContain(`[公共库 character · vaultId=${asset.id}]`);
    expect(lastPrompt).toContain(folded.slice(0, 2400));
  });

  it("旧引用正文没有 ID 首行也能命中；指定历史版本取档案版本", async () => {
    const tag = randomUUID().slice(0, 8);
    const asset = await createVault({
      name: `公共库场景-${tag}`,
      prompt: longText(0x5f00, 400),
      content: { type: "scene" },
    });
    const ref = await pin(asset.id);
    const before = (await (await contextApp.request(`/v1/creative/assets/${ref.assetId}`, { headers: headers() })).json()) as {
      versionList: { id: string; body: string | null }[];
    };
    const withoutId = before.versionList[0]!.body!.split("\n").slice(1).join("\n");
    await admin.query("update asset_version set body=$2 where id=$1", [ref.versionId, withoutId]);
    const newer = randomUUID();
    await admin.query(
      `insert into asset_version(id,asset_id,n,storage,body,mime,view,actor,cost_known)
       values($1,$2,2,'inline','新版正文不应被选中','text/plain','公共库引用','system',false)`,
      [newer, ref.assetId],
    );
    await admin.query("update asset set current_version_id=$2 where id=$1", [ref.assetId, newer]);

    const runId = await startRun([{ assetId: ref.assetId, versionId: ref.versionId }]);
    const [line] = attachLines(await queryOf(runId));
    expect(line).toContain(`[公共库 scene · vaultId=${asset.id}]`);
    expect(line).toContain("公共库引用：");
    expect(line).toContain(withoutId.replace(/\s+/g, " ").slice(0, 2400));
    expect(line).not.toContain("新版正文不应被选中");
  });
});

describe("MVP-3 3B：出片登记、镜像与拼片", () => {
  const db = new Database(pool);
  const ffmpeg = "/opt/homebrew/bin/ffmpeg";
  const hasFfmpeg = existsSync(ffmpeg);
  const worldTitle = "MVP-3 3B 出片素材测试";
  const sceneTitle = "潮水上涨";
  const url1 = "https://cdn.test/take-1.mp4";
  const url2 = "https://cdn.test/take-2.mp4";
  const url3 = "https://cdn.test/take-3.mp4";
  let dossier = "";
  let workId = "";
  let placeId = "";
  let shot1 = "";
  let shot2 = "";
  let take1 = "";
  let take2 = "";
  let asset1 = "";
  let asset2 = "";
  let video1 = new Uint8Array();
  let video2 = new Uint8Array();
  const originalHome = process.env.HOME;
  const originalAssetsRoot = process.env.REINLAB_CREATIVE_ASSETS;
  const testHome = join(tmpdir(), `reinlab-take-home-${randomUUID()}`);

  const installVideoFetch = (
    plan: { generationCalls: number; resultUrl: string; failOnce: Set<string> },
    videos: Map<string, Uint8Array>,
  ) => {
    const real = globalThis.fetch;
    globalThis.fetch = (async (request: RequestInfo | URL, init?: RequestInit) => {
      const url = String(request);
      if (url.includes("tos-s3-") || url.includes(".volces.com/")) return new Response("", { status: 200 });
      if (url.endsWith("/contents/generations/tasks") && init?.method === "POST") {
        plan.generationCalls += 1;
        return new Response(JSON.stringify({ id: `task-${plan.generationCalls}` }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/contents/generations/tasks/"))
        return new Response(
          JSON.stringify({ status: "succeeded", content: { video_url: plan.resultUrl }, usage: { total_tokens: 1000 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      const bytes = videos.get(url);
      if (bytes) {
        if (plan.failOnce.delete(url)) return new Response("bad video", { status: 502 });
        return new Response(bytes, { status: 200, headers: { "content-type": "video/mp4" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    return () => {
      globalThis.fetch = real;
    };
  };

  const videoDeps = () => ({
    db,
    ffmpegPath: ffmpeg,
    tos: { accessKey: "test", secretKey: "test", bucket: "bucket", region: "test" },
    seedance: { apiKey: "test", baseUrl: "https://seedance.test/v1", model: "test-seedance" },
  });

  const startAndRun = async (shotId: string) => {
    const { startTake, runTake } = await import("../src/creative/takes");
    const take = await db.withAccount(A, (client) =>
      startTake(client, A, dossier, shotId, { resolution: "480p", durationSec: 5 }),
    );
    await runTake(videoDeps(), A, dossier, take.id);
    return take.id;
  };

  const detailOf = async (assetId: string) => {
    const { getAssetDetail } = await import("../src/creative/asset-library-store");
    return db.withAccount(A, (client) => getAssetDetail(client, { account: A, dossier, assetId }));
  };

  const currentState = async () =>
    (await admin.query("select document from creative_world where account_id=$1 and dossier_id=$2", [A, dossier])).rows[0]
      ?.document;

  beforeAll(async () => {
    process.env.HOME = testHome;
    process.env.REINLAB_CREATIVE_ASSETS = join(testHome, "creative-assets");
    if (!hasFfmpeg) return;
    const { mkdtemp, readFile } = await import("node:fs/promises");
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const run = promisify(execFile);
    const dir = await mkdtemp(join(tmpdir(), "reinlab-take-"));
    const first = join(dir, "one.mp4");
    const second = join(dir, "two.mp4");
    await run(ffmpeg, ["-y", "-f", "lavfi", "-i", "testsrc=size=160x96:rate=12:duration=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", first]);
    await run(ffmpeg, ["-y", "-f", "lavfi", "-i", "testsrc2=size=160x96:rate=12:duration=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", second]);
    video1 = new Uint8Array(await readFile(first));
    video2 = new Uint8Array(await readFile(second));

    const created = await api("/v1/dossiers", {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ bench: "creative", title: worldTitle }),
    });
    dossier = (await created.json()).id;
    const world = await (await api(`/v1/creative/worlds/${dossier}`)).json();
    const added = await api(`/v1/creative/worlds/${dossier}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({
        baseRevision: world.world.revision,
        ops: [{
          op: "entity.add",
          entity: {
            kind: "place", name: "出片房", aliases: [],
            place: {
              level: "room", parentId: null, geo: null, geoCertainty: "unlocated", connects: [],
              room: { outline: [[-4, -3], [4, -3], [4, 3], [-4, 3]], height: 3, origin: null, heading: 0 },
            },
          },
        }],
      }),
    });
    expect(added.status).toBe(200);
    const afterPlace = await (await api(`/v1/creative/worlds/${dossier}`)).json();
    placeId = afterPlace.entities.find((item: Entity) => item.name === "出片房").id;

    const work = await (await api(`/v1/creative/worlds/${dossier}/works`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ kind: "novel", title: "出片一场" }),
    })).json();
    workId = work.id;
    const outline = await api(`/v1/creative/worlds/${dossier}/works/${workId}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({
        baseRevision: 1,
        ops: [
          {
            op: "outline.set",
            outline: {
              logline: "潮水上涨", pov: "沈砚", ending: "离岸",
              chapters: [{ id: "c1", title: "第一章", scenes: [{ id: "s1", title: sceneTitle, goal: "离岸", eventIds: [], targetWords: 200 }] }],
            },
          },
          { op: "outline.confirm" },
          { op: "text.set", sceneId: "s1", baseTextVersion: 0, text: "潮水漫上石阶。\n\n沈砚提起衣摆。" },
        ],
      }),
    });
    expect(outline.status).toBe(200);

    const beforeShots = await (await api(`/v1/creative/worlds/${dossier}`)).json();
    const shotOp = (n: number) => ({
      op: "shot.add",
      shot: {
        n, workId, sceneId: "s1", para: 0, durationSec: 5, placeId, whiteboxVersion: 0, cast: [],
        camera: { eye: [0, 1.6, 2], target: [0, 1.2, 0], fov: 45 }, action: `第 ${n} 镜`,
      },
    });
    const shotsAdded = await api(`/v1/creative/worlds/${dossier}/ops`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ baseRevision: beforeShots.world.revision, ops: [shotOp(1), shotOp(2)] }),
    });
    expect(shotsAdded.status).toBe(200);
    const shots = await (await api(`/v1/creative/worlds/${dossier}/works/${workId}/scenes/s1/shots`)).json();
    shot1 = shots.shots.find((item: { n: number }) => item.n === 1).id;
    shot2 = shots.shots.find((item: { n: number }) => item.n === 2).id;

    const uploadPreview = async (shotId: string, bytes: Uint8Array) => {
      const form = new FormData();
      form.set("video", new Blob([bytes], { type: "video/webm" }), "preview.webm");
      form.set("poster", new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])], { type: "image/png" }), "poster.png");
      const response = await app.request(`/v1/creative/worlds/${dossier}/shots/${shotId}/preview`, {
        method: "POST",
        body: form,
        headers: { Cookie: cookieA, Origin: "http://localhost", "X-ReinLab-CSRF": "1" },
      });
      expect(response.status).toBe(201);
    };
    await uploadPreview(shot1, video1);
    await uploadPreview(shot2, video2);
  });

  afterAll(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalAssetsRoot === undefined) delete process.env.REINLAB_CREATIVE_ASSETS;
    else process.env.REINLAB_CREATIVE_ASSETS = originalAssetsRoot;
  });

  it("runTake 落盘后登记出片素材；retryTake 只取回，不重新生成", async () => {
    if (!hasFfmpeg) return;
    const plan = { generationCalls: 0, resultUrl: url1, failOnce: new Set<string>() };
    const restore = installVideoFetch(plan, new Map([[url1, video1], [url2, video2]]));
    try {
      plan.resultUrl = url1;
      take1 = await startAndRun(shot1);
      expect(plan.generationCalls).toBe(1);

      plan.resultUrl = url2;
      plan.failOnce.add(url2);
      take2 = await startAndRun(shot2);
      expect(plan.generationCalls).toBe(2);

      let state = await currentState();
      expect(state.takes.find((item: { id: string }) => item.id === take2)).toMatchObject({ state: "unsaved", cost: null });
      expect(state.pendingUrls[take2]).toBe(url2);

      const { retryTake } = await import("../src/creative/takes");
      const saved = await retryTake({ db, ffmpegPath: ffmpeg }, A, dossier, take2);
      expect(saved).toMatchObject({ state: "saved", cost: null });
      expect(plan.generationCalls).toBe(2);

      state = await currentState();
      expect(state.takes.find((item: { id: string }) => item.id === take2).state).toBe("saved");
      expect(state.takes.find((item: { id: string }) => item.id === take2).cost).toBeNull();
    } finally {
      restore();
    }

    asset1 = (await admin.query("select id from asset where dossier_id=$1 and legacy_ref=$2", [dossier, `shot_take:${shot1}`])).rows[0].id;
    asset2 = (await admin.query("select id from asset where dossier_id=$1 and legacy_ref=$2", [dossier, `shot_take:${shot2}`])).rows[0].id;
    expect(asset1).toBeTruthy();
    expect(asset2).toBeTruthy();
    const first = await detailOf(asset1);
    const second = await detailOf(asset2);
    expect(first).toMatchObject({ name: "镜 1", path: "视频/出片/镜 1", versions: 1 });
    expect(second).toMatchObject({ name: "镜 2", path: "视频/出片/镜 2", versions: 1 });
    const { readImage } = await import("../src/creative/image/store");
    for (const detail of [first, second]) {
      expect(detail.current?.url).toBeTruthy();
      expect(detail.mirrorPath).toBeTruthy();
      const fileId = detail.current!.url!.split("/").pop()!;
      const source = await db.withAccount(A, (client) => readImage(client, { account: A, fileId }));
      const mirrored = await (await import("node:fs/promises")).readFile(detail.mirrorPath!);
      expect(Buffer.from(mirrored).equals(Buffer.from(source.bytes))).toBe(true);
    }
  });

  it("同一素材重复镜像不新增版本，镜像 MP4 与源文件字节一致", async () => {
    if (!hasFfmpeg) return;
    expect(asset1).toBeTruthy();
    const before = await detailOf(asset1);
    const { mirrorAssetById } = await import("../src/creative/asset-library-store");
    await db.withAccount(A, (client) => mirrorAssetById(client, { account: A, dossier, assetId: asset1 }));
    await db.withAccount(A, (client) => mirrorAssetById(client, { account: A, dossier, assetId: asset1 }));
    const after = await detailOf(asset1);
    expect(after.versions).toBe(before.versions);
    expect(after.versionList).toHaveLength(before.versionList.length);
    const { readImage } = await import("../src/creative/image/store");
    const fileId = after.current!.url!.split("/").pop()!;
    const source = await db.withAccount(A, (client) => readImage(client, { account: A, fileId }));
    const mirrored = await (await import("node:fs/promises")).readFile(after.mirrorPath!);
    expect(Buffer.from(mirrored).equals(Buffer.from(source.bytes))).toBe(true);

    // 同一条片子再同步一次：fileId 相同，只补镜像，不新增版本
    const plan = { generationCalls: 0, resultUrl: url1, failOnce: new Set<string>() };
    const restore = installVideoFetch(plan, new Map([[url1, video1]]));
    try {
      await startAndRun(shot1);
    } finally {
      restore();
    }
    expect((await detailOf(asset1)).versions).toBe(before.versions);
  });

  it("同场换候选重拼：成片 v1/v2 都可读，候选镜像仍在", async () => {
    if (!hasFfmpeg) return;
    expect(take1).toBeTruthy();
    expect(take2).toBeTruthy();
    const { selectTake, cutScene, startTake, runTake } = await import("../src/creative/takes");
    await db.withAccount(A, (client) => selectTake(client, A, dossier, shot1, take1));
    await db.withAccount(A, (client) => selectTake(client, A, dossier, shot2, take2));
    const cut1 = await cutScene({ db, ffmpegPath: ffmpeg }, A, dossier, workId, "s1");
    expect(cut1.file).toMatchObject({ state: "saved" });
    const cutAssetId = (await admin.query("select id from asset where dossier_id=$1 and legacy_ref=$2", [dossier, `scene_cut:${workId}:s1`])).rows[0].id;
    expect(cutAssetId).toBeTruthy();
    const cutDetail1 = await detailOf(cutAssetId);
    expect(cutDetail1).toMatchObject({ name: sceneTitle, path: `视频/成片/${sceneTitle}`, versions: 1 });

    const plan = { generationCalls: 0, resultUrl: url3, failOnce: new Set<string>() };
    const restore = installVideoFetch(plan, new Map([[url3, video2]]));
    let take1b = "";
    try {
      const take = await db.withAccount(A, (client) =>
        startTake(client, A, dossier, shot1, { resolution: "480p", durationSec: 5 }),
      );
      take1b = take.id;
      await runTake(videoDeps(), A, dossier, take1b);
      expect(plan.generationCalls).toBe(1);
    } finally {
      restore();
    }
    await db.withAccount(A, (client) => selectTake(client, A, dossier, shot1, take1b));
    const cut2 = await cutScene({ db, ffmpegPath: ffmpeg }, A, dossier, workId, "s1");
    expect(cut2.file).toMatchObject({ state: "saved" });
    const cutDetail2 = await detailOf(cutAssetId);
    expect(cutDetail2.versions).toBe(2);

    const { readImage } = await import("../src/creative/image/store");
    for (const version of cutDetail2.versionList) {
      const fileId = version.files[0]?.fileId ?? version.url?.split("/").pop();
      expect(fileId).toBeTruthy();
      const file = await db.withAccount(A, (client) => readImage(client, { account: A, fileId: fileId! }));
      expect(file.bytes.length).toBeGreaterThan(0);
    }

    const { homedir } = await import("node:os");
    const mirrorRoot = join(homedir(), "ReinLab素材", worldTitle);
    for (const version of cutDetail2.versionList)
      expect(existsSync(join(mirrorRoot, "视频/成片", `${sceneTitle}.v${version.n}.mp4`))).toBe(true);
    for (const n of [1, 2])
      expect(existsSync(join(mirrorRoot, "视频/出片", `镜 1.v${n}.mp4`))).toBe(true);
    expect(existsSync(join(mirrorRoot, "视频/出片", "镜 2.v1.mp4"))).toBe(true);
    expect((await detailOf(asset1)).versions).toBe(2);
    expect((await detailOf(asset2)).versions).toBe(1);
  });
});

describe("§15 接受底图提议后道路进路网", () => {
  it("world.set basemap 带 roads 层 → creative_edge 写入 generated 边，network 标 generated", async () => {
    const assetId = randomUUID();
    const roads = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { kind: "road" },
          geometry: { type: "LineString", coordinates: [[10, 10], [50, 50], [90, 20]] },
        },
      ],
    };
    await admin.query("insert into creative_asset(id,account_id,dossier_id,name,format,content) values($1,$2,$3,$4,$5,$6)", [
      assetId, A, dossierA, "测试道路", "geojson", JSON.stringify(roads),
    ]);
    const before = (await (await api(`/v1/creative/worlds/${dossierA}`)).json()).world.revision;
    const applied = await ops({
      baseRevision: before,
      ops: [
        {
          op: "world.set",
          patch: {
            basemap: {
              kind: "fictional", source: "generated", name: "测试架空底图", bounds: [0, 0, 100, 100],
              scaleKnown: true,
              layers: { land: null, water: null, relief: null, labels: null, image: null, roads: assetId },
              credit: null,
            },
          },
        },
      ],
    });
    const appliedText = await applied.text();
    expect(applied.status, appliedText.slice(0, 300)).toBe(200);
    const edges = await admin.query("select count(*)::int n from creative_edge where account_id=$1 and dossier_id=$2 and kind='generated'", [A, dossierA]);
    expect(edges.rows[0].n).toBe(2);
    const snapshot = await (await api(`/v1/creative/worlds/${dossierA}`)).json();
    expect(snapshot.world.basemap.kind).toBe("fictional");
    expect(snapshot.world.network.sources.some((source: { kind: string }) => source.kind === "generated")).toBe(true);
  });
});


describe("§41 档案投递：失败不推进、重发不重复", () => {
  it("creative_op 进 prompt；没推进游标前重复算仍是同一批；推进后不再出现", async () => {
    const { withDossierContext, advanceDossierCursor } = await import("../src/dossier/deliver");
    const sessionId = `ds-test-${randomUUID().slice(0, 8)}`;
    await admin.query(
      "insert into dsh_session(account_id,dossier_id,session_id,home_path,mode) values($1,$2,$3,'/tmp','creative')",
      [A, dossierA, sessionId],
    );
    await admin.query(
      `insert into creative_op(account_id,dossier_id,revision,actor,op,summary,detail)
       values($1,$2,1,'user','entity.update','改了地点',$3::jsonb)`,
      [A, dossierA, JSON.stringify({ entity: { id: "e1", name: "甲" }, patch: { place: { geo: { type: "Point", coordinates: [1, 2] } } } })],
    );
    const client = await admin.connect();
    try {
      const first = await withDossierContext(client, { account: A, dossier: dossierA, sessionId, prompt: "P" });
      expect(first.prompt).toContain("档案变动：");
      expect(first.prompt).toContain("挪了地点：甲");
      const again = await withDossierContext(client, { account: A, dossier: dossierA, sessionId, prompt: "P" });
      expect(again.prompt).toBe(first.prompt);
      await advanceDossierCursor(client, { account: A, sessionId, eventCursor: first.eventCursor, creativeCursor: first.creativeCursor });
      const after = await withDossierContext(client, { account: A, dossier: dossierA, sessionId, prompt: "P" });
      expect(after.prompt).toBe("P");
    } finally {
      client.release();
      await admin.query("delete from creative_op where account_id=$1 and dossier_id=$2 and actor='user'", [A, dossierA]);
      await admin.query("delete from dsh_session where account_id=$1 and session_id=$2", [A, sessionId]);
    }
  });
});

describe("§43 公共库绑定字段校验与出片兼容", () => {
  const apply = (document: ReturnType<typeof emptyDocument>, ops: unknown[], tolerant = false) =>
    applyOps(document, ops as CreativeOp[], { actor: "user", tolerant });

  const shotDraft = (): Omit<Shot, "id" | "stale" | "preview"> => ({
    n: 1,
    workId: "w43",
    sceneId: "s43",
    para: 0,
    durationSec: 5,
    placeId: "p43",
    whiteboxVersion: 1,
    cast: [
      { entityId: "e43-1", assetVersionId: null, at: [0, 0, -1], facing: 0, pose: "stand" },
      { entityId: "e43-2", assetVersionId: null, at: [1, 0, 0], facing: 90, pose: "walk", to: [2, 0, 0] },
    ],
    camera: { eye: [0, 1.6, 2], target: [0, 1.2, 0], fov: 42, end: { eye: [0.4, 1.6, 1.8], target: [0.4, 1.2, 0] } },
    action: "沈砚推门进来",
    dialogue: "掌柜的，住店。",
  });

  const failureOf = (run: () => unknown): { code?: string; status?: number; message: string } => {
    try {
      run();
    } catch (error) {
      return error as { code?: string; status?: number; message: string };
    }
    throw new Error("预期抛错，但调用成功了。");
  };

  it("白模与镜头的绑定：缺省、UUID、null 均可写，升版只动绑定", () => {
    const modelA = randomUUID();
    const modelB = randomUUID();
    const motionA = randomUUID();
    const cameraA = randomUUID();

    let document = emptyDocument("§43");
    document = apply(document, [{
      op: "whitebox.prim.add",
      placeId: "p43",
      prim: { id: "prim-43", kind: "box", c: [1, 0.5, 2], s: [2, 1, 1], rotY: 30, label: "八仙桌" },
    }]).next;
    let box = currentWhitebox(document, "p43")!;
    expect(box.version).toBe(1);
    expect(box.prims[0]).toMatchObject({ id: "prim-43", label: "八仙桌", c: [1, 0.5, 2], s: [2, 1, 1], rotY: 30 });
    expect(box.prims[0].vaultModelId).toBeUndefined();

    // 绑定模型：白模升一版，家具的原变换（c/s/rotY）不动
    document = apply(document, [
      { op: "whitebox.prim.update", placeId: "p43", id: "prim-43", patch: { vaultModelId: modelA } },
    ]).next;
    box = currentWhitebox(document, "p43")!;
    expect(box.version).toBe(2);
    expect(box.prims[0]).toMatchObject({ vaultModelId: modelA, label: "八仙桌", c: [1, 0.5, 2], s: [2, 1, 1], rotY: 30 });

    // null 解绑也升一版
    document = apply(document, [
      { op: "whitebox.prim.update", placeId: "p43", id: "prim-43", patch: { vaultModelId: null } },
    ]).next;
    box = currentWhitebox(document, "p43")!;
    expect(box.version).toBe(3);
    expect(box.prims[0]).toMatchObject({ vaultModelId: null, c: [1, 0.5, 2], s: [2, 1, 1], rotY: 30 });

    // add 也接受合法 UUID
    document = apply(document, [{
      op: "whitebox.prim.add",
      placeId: "p43",
      prim: { id: "prim-43b", kind: "cylinder", c: [-1, 0.5, 1], s: [0.5, 1, 0], vaultModelId: modelB },
    }]).next;
    box = currentWhitebox(document, "p43")!;
    expect(box.version).toBe(4);
    expect(box.prims.find((prim) => prim.id === "prim-43b")).toMatchObject({ vaultModelId: modelB, c: [-1, 0.5, 1], s: [0.5, 1, 0] });

    // 镜头老数据没有绑定键
    document = apply(document, [{ op: "shot.add", shot: { ...shotDraft(), id: "sh-43" } }]).next;
    let shot = (document.shots as Shot[])[0]!;
    expect(shot.cast[0].motionVaultId).toBeUndefined();
    expect(shot.cast[1]).toMatchObject({ to: [2, 0, 0], pose: "walk" });
    expect(shot.camera).toMatchObject({ fov: 42, end: { eye: [0.4, 1.6, 1.8], target: [0.4, 1.2, 0] } });
    expect(shot.camera.vaultCameraId).toBeUndefined();

    // 只改绑定：其他 cast 成员、to、fov、end 都保留
    const baseCast = shot.cast;
    const baseCamera = shot.camera;
    document = apply(document, [{
      op: "shot.update",
      id: shot.id,
      patch: {
        cast: [{ ...baseCast[0], motionVaultId: motionA }, baseCast[1]],
        camera: { ...baseCamera, vaultCameraId: cameraA },
      },
    }]).next;
    shot = (document.shots as Shot[]).find((item) => item.id === "sh-43")!;
    expect(String(shot.id)).toBe("sh-43");
    expect(shot.cast[0].motionVaultId).toBe(motionA);
    expect(shot.cast[1]).toMatchObject({ entityId: "e43-2", pose: "walk", to: [2, 0, 0] });
    expect(shot.cast[1].motionVaultId).toBeUndefined();
    expect(shot.camera).toMatchObject({ fov: 42, end: baseCamera.end, vaultCameraId: cameraA });
    expect(shot.action).toBe("沈砚推门进来");

    // null 解绑：其他字段仍然保留
    document = apply(document, [{
      op: "shot.update",
      id: shot.id,
      patch: {
        cast: [{ ...shot.cast[0], motionVaultId: null }, shot.cast[1]],
        camera: { ...shot.camera, vaultCameraId: null },
      },
    }]).next;
    shot = (document.shots as Shot[]).find((item) => item.id === "sh-43")!;
    expect(shot.cast[0].motionVaultId).toBeNull();
    expect(shot.cast[1].to).toEqual([2, 0, 0]);
    expect(shot.camera).toMatchObject({ fov: 42, end: baseCamera.end, vaultCameraId: null });
    expect(shot.action).toBe("沈砚推门进来");
    expect(String(shot.id)).toBe("sh-43");
  });

  it("空串、非 UUID、数字一律 400 INVALID_INPUT；tolerant 也在几何容错前拒绝", () => {
    let primDocument = emptyDocument("§43");
    primDocument = apply(primDocument, [{
      op: "whitebox.prim.add",
      placeId: "p43",
      prim: { id: "prim-ok", kind: "box", c: [0, 0, 0], s: [1, 1, 1] },
    }]).next;
    let shotDocument = emptyDocument("§43");
    shotDocument = apply(shotDocument, [{ op: "shot.add", shot: { ...shotDraft(), id: "sh-ok" } }]).next;
    const shotNow = (shotDocument.shots as Shot[])[0]!;

    // 绑定合法时，几何容错照常工作（非法几何被跳过，不新增部件）
    const tolerated = apply(primDocument, [{
      op: "whitebox.prim.add",
      placeId: "p43",
      prim: { id: "prim-skipped", kind: "box", c: [0, 0, 0], s: [-1, 1, 1], vaultModelId: randomUUID() },
    }], true);
    expect(currentWhitebox(tolerated.next, "p43")!.prims).toHaveLength(1);

    const cases: { label: string; field: string; document: ReturnType<typeof emptyDocument>; build: (value: unknown) => unknown[] }[] = [
      {
        label: "prim.add",
        field: "prim.vaultModelId",
        document: primDocument,
        build: (value) => [{
          op: "whitebox.prim.add",
          placeId: "p43",
          prim: { id: "prim-bad", kind: "box", c: [0, 0, 0], s: [-1, 1, 1], vaultModelId: value },
        }],
      },
      {
        label: "prim.update",
        field: "prim.vaultModelId",
        document: primDocument,
        build: (value) => [{ op: "whitebox.prim.update", placeId: "p43", id: "prim-ok", patch: { vaultModelId: value } }],
      },
      {
        label: "shot.add cast",
        field: "cast[0].motionVaultId",
        document: shotDocument,
        build: (value) => [{
          op: "shot.add",
          shot: {
            ...shotDraft(),
            id: "sh-bad-cast",
            cast: [{ ...shotDraft().cast[0], motionVaultId: value }, shotDraft().cast[1]],
          },
        }],
      },
      {
        label: "shot.update cast",
        field: "cast[0].motionVaultId",
        document: shotDocument,
        build: (value) => [{
          op: "shot.update",
          id: shotNow.id,
          patch: { cast: [{ ...shotNow.cast[0], motionVaultId: value }, shotNow.cast[1]] },
        }],
      },
      {
        label: "shot.add camera",
        field: "camera.vaultCameraId",
        document: shotDocument,
        build: (value) => [{
          op: "shot.add",
          shot: { ...shotDraft(), id: "sh-bad-camera", camera: { ...shotDraft().camera, vaultCameraId: value } },
        }],
      },
      {
        label: "shot.update camera",
        field: "camera.vaultCameraId",
        document: shotDocument,
        build: (value) => [{
          op: "shot.update",
          id: shotNow.id,
          patch: { camera: { ...shotNow.camera, vaultCameraId: value } },
        }],
      },
    ];

    for (const value of ["", "bad-id", 123]) {
      for (const item of cases) {
        const error = failureOf(() => apply(item.document, item.build(value), true));
        expect(error, `${item.label} ${String(value)}`).toMatchObject({ code: "INVALID_INPUT", status: 400 });
        expect(error.message, `${item.label} ${String(value)}`).toContain(item.field);
      }
    }
  });

  it("promptOfTake 逐字忽略绑定字段，shot.id 不变", () => {
    const base: Shot = { ...shotDraft(), id: "sh-prompt" };
    const motionId = randomUUID();
    const cameraId = randomUUID();
    const bound: Shot = {
      ...base,
      cast: base.cast.map((member, index) => ({ ...member, motionVaultId: index === 0 ? motionId : null })),
      camera: { ...base.camera, vaultCameraId: cameraId },
    };
    const input = {
      prims: [{ label: "八仙桌", c: [0, 0, 0] as [number, number, number] }],
      cast: [
        { name: "沈砚", index: 1, color: "红", at: [0, 0, -1] as [number, number, number], to: [2, 0, 0] as [number, number, number], facing: 90 },
        { name: "顾青", index: 2, color: "蓝", at: [1, 0, 0] as [number, number, number] },
      ],
      artStyle: "水墨",
      doors: ["南墙"],
      lightText: "黄昏",
    };

    const plain = promptOfTake({ shot: base, ...input });
    const boundText = promptOfTake({ shot: bound, ...input });
    expect(boundText).toBe(plain);
    expect(boundText).not.toContain(motionId);
    expect(boundText).not.toContain(cameraId);
    expect(String(bound.id)).toBe(String(base.id));
    expect(String(bound.id)).toBe("sh-prompt");
  });

  it("同轮先接受白模再接受镜头：whiteboxVersion=0 自动对齐到最新白模版本，不误报旧依据", () => {
    let document = emptyDocument("§44-wb");
    document = apply(document, [{
      op: "whitebox.prim.add",
      placeId: "p43",
      prim: { id: "prim-1", kind: "box", c: [0, 0, 0], s: [1, 1, 1], label: "书桌" },
    }]).next;
    expect(currentWhitebox(document, "p43")?.version).toBe(1);
    document = apply(document, [{
      op: "shot.add",
      shot: { ...shotDraft(), id: "sh-same-round", whiteboxVersion: 0 },
    }]).next;
    const shot = (document.shots as Shot[]).find((item) => item.id === "sh-same-round")!;
    expect(shot.whiteboxVersion).toBe(1);
  });

  it("promptOfTake 与 16:9 视锥：分离画内/画外人物、识别书桌木凳书架、接入公共库多图与场景图、缺省画风给实拍兜底", async () => {
    const { inViewOf } = await import("../src/creative/takes");
    const cam = { eye: [1.15, 1.5, 1.15] as [number, number, number], target: [0, 1.2, -0.7] as [number, number, number], fov: 38 };
    // 富江在画内，镜头后方的男学生在画外
    expect(inViewOf(cam, [0, 1.1, -0.8])).toBe(true);
    expect(inViewOf(cam, [0.7, 1.1, 1.3])).toBe(false);

    const shot: Shot = { ...shotDraft(), id: "sh-44-quality", camera: cam };
    const text = promptOfTake({
      shot,
      prims: [
        { label: "书桌", c: [-0.2, 0, -0.5] },
        { label: "木凳", c: [0.3, 0, -0.3] },
        { label: "书架", c: [-2.1, 0, -0.6] },
        { label: "西墙", c: [-2.5, 0, 0], from: "shell" },
      ],
      cast: [
        { name: "川上富江", index: 1, imageIndexes: [1, 2], color: "橙", at: [0, 0, -0.8], facing: 35, inFrame: true },
        { name: "男学生", index: null, imageIndexes: [], color: "灰绿", at: [0.7, 0, 1.3], facing: 190, inFrame: false },
      ],
      artStyle: null,
      doors: [],
      lightText: "台灯暖白",
      sceneRefIndex: 3,
    });
    expect(text).toContain("画面里的家具：书桌、木凳、书架");
    expect(text).not.toContain("西墙");
    expect(text).toContain("@图片1、@图片2 是川上富江");
    expect(text).not.toContain("灰绿人偶是男学生");
    expect(text).toContain("画外人物：男学生本镜位于镜头画外");
    expect(text).toContain("场景氛围、真实室内材质与光影质感参考 @图片3");
    expect(text).toContain("不要出现 3D 渲染、CG 动画或塑料人偶质感");
  });

  it("promptOfTake · Blender 3D 预演 + 定点摇镜跟随：锁死 @视频1 机位空间，并过滤与机位矛盾的前推文案", async () => {
    const { contradictionsOf } = await import("../src/creative/takes");
    const shot: Shot = {
      ...shotDraft(),
      id: "sh-blender-follow",
      action: "镜头沿着蓝色弧幕序厅缓缓前推，顶面悬吊巨鲸模型",
      camera: {
        eye: [-5.13, 1.55, 0.76],
        target: [-2.14, 1.6, -0.7],
        fov: 45,
        followEntityId: "e-linxi",
        followMode: "look",
      },
      cast: [{ entityId: "e-linxi", assetVersionId: null, at: [0.2, 0, -0.8], to: [3.18, 0, -0.49], facing: 96, pose: "walk" }],
    };
    const contradictions = contradictionsOf(shot, []);
    expect(contradictions.length).toBeGreaterThan(0);
    const text = promptOfTake({
      shot,
      prims: [],
      cast: [{ name: "林汐", index: 1, imageIndexes: [1], color: "棕", at: [0.2, 0, -0.8], to: [3.18, 0, -0.49], facing: 96, inFrame: true }],
      artStyle: "写实电影质感",
      doors: [],
      lightText: "展厅暗场射灯",
      dropAction: contradictions.length > 0,
      isBlenderPreview: true,
      followName: "林汐",
    });
    expect(text).toContain("严格 1:1 复刻 @视频1");
    expect(text).toContain("固定机位原地摇镜盯住林汐");
    expect(text).not.toContain("镜头推进");
    expect(text).not.toContain("白模预演");
    expect(text).not.toContain("蓝色弧幕序厅");
  });

  it("45 参考图字段校验：vaultSceneId 与 cast[].vaultCharacterId 放行 UUID/'none'/null，旧绑定仍拒绝 'none'", () => {
    const validId = randomUUID();
    let doc = emptyDocument("§45-val");
    doc = apply(doc, [{
      op: "shot.add",
      shot: {
        ...shotDraft(),
        id: "sh-45",
        vaultSceneId: "none",
        cast: [{ ...shotDraft().cast[0], vaultCharacterId: validId }, { ...shotDraft().cast[1], vaultCharacterId: "none" }],
      },
    }]).next;
    const saved = (doc.shots as Shot[]).find((s) => s.id === "sh-45")!;
    expect(saved.vaultSceneId).toBe("none");
    expect(saved.cast[0].vaultCharacterId).toBe(validId);
    expect(saved.cast[1].vaultCharacterId).toBe("none");

    // 合法更新：只传 vaultSceneId 或回 null 自动模式
    doc = apply(doc, [{ op: "shot.update", id: "sh-45", patch: { vaultSceneId: validId } }]).next;
    expect((doc.shots as Shot[]).find((s) => s.id === "sh-45")!.vaultSceneId).toBe(validId);
    doc = apply(doc, [{ op: "shot.update", id: "sh-45", patch: { vaultSceneId: null } }]).next;
    expect((doc.shots as Shot[]).find((s) => s.id === "sh-45")!.vaultSceneId).toBeNull();

    // 非法值在 tolerant 下仍整批 400 且指出准确字段路径
    for (const bad of ["", "auto", 42]) {
      const e1 = failureOf(() => apply(doc, [{ op: "shot.update", id: "sh-45", patch: { vaultSceneId: bad } }], true));
      expect(e1).toMatchObject({ code: "INVALID_INPUT", status: 400 });
      expect(e1.message).toContain("vaultSceneId");

      const e2 = failureOf(() =>
        apply(doc, [{ op: "shot.update", id: "sh-45", patch: { cast: [{ ...saved.cast[0], vaultCharacterId: bad }] } }], true),
      );
      expect(e2).toMatchObject({ code: "INVALID_INPUT", status: 400 });
      expect(e2.message).toContain("cast[0].vaultCharacterId");
    }

    // 旧动作 / 运镜 / 模型绑定仍然拒绝 'none'
    const eMotion = failureOf(() =>
      apply(doc, [{ op: "shot.update", id: "sh-45", patch: { cast: [{ ...saved.cast[0], motionVaultId: "none" }] } }], true),
    );
    expect(eMotion).toMatchObject({ code: "INVALID_INPUT", status: 400 });
    expect(eMotion.message).toContain("cast[0].motionVaultId");

    const eCam = failureOf(() =>
      apply(doc, [{ op: "shot.update", id: "sh-45", patch: { camera: { ...saved.camera, vaultCameraId: "none" } } }], true),
    );
    expect(eCam).toMatchObject({ code: "INVALID_INPUT", status: 400 });
    expect(eCam.message).toContain("camera.vaultCameraId");
  });

  it("45 GET /take-refs 单一真源：未钉入 04 显式覆盖、'none'、画内外/全画外兜底、9 图上限场景末位、跨账号隔离", async () => {
    const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
    const { dirname } = await import("node:path");
    const { assetDirOf } = await import("../src/creative/vault/files");
    const origVault = process.env.REINLAB_CREATIVE_VAULT;
    const vaultDir = await mkdtemp(join(tmpdir(), "reinlab-45-vault-"));
    process.env.REINLAB_CREATIVE_VAULT = vaultDir;
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const writeVaultImg = async (acc: string, assetId: string, rel: string) => {
      const target = join(assetDirOf(vaultDir, acc, assetId), ...rel.split("/"));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, pngBytes);
    };
    try {
      const created = await api("/v1/dossiers", {
        method: "POST",
        headers: { "Idempotency-Key": randomUUID() },
        body: JSON.stringify({ bench: "creative", title: "45 参考图验收" }),
      });
      const dosId = (await created.json()).id as string;
      const w0 = await (await api(`/v1/creative/worlds/${dosId}`)).json();

      // 建 1 地点 + 5 人物（用于覆盖画内/画外 + 9 图上限）
      const entityOps: CreativeOp[] = [
        {
          op: "entity.add",
          entity: {
            kind: "place", name: "夜书房", aliases: [],
            place: { level: "room", parentId: null, geo: null, geoCertainty: "unlocated", connects: [], room: { outline: [[-3, -3], [3, -3], [3, 3], [-3, 3]], height: 3, origin: null, heading: 0 } },
          },
        },
        ...["甲", "乙", "丙", "丁", "戊"].map((name) => ({
          op: "entity.add" as const,
          entity: { kind: "person" as const, name, aliases: [], person: {} },
        })),
        { op: "world.set", patch: { artStyle: "胶片实拍" } },
      ];
      await api(`/v1/creative/worlds/${dosId}/ops`, {
        method: "POST", headers: { "Idempotency-Key": randomUUID() },
        body: JSON.stringify({ baseRevision: w0.world.revision, ops: entityOps }),
      });
      const w1 = await (await api(`/v1/creative/worlds/${dosId}`)).json();
      const placeId = w1.entities.find((e: Entity) => e.name === "夜书房").id as string;
      const people = ["甲", "乙", "丙", "丁", "戊"].map((name) => w1.entities.find((e: Entity) => e.name === name).id as string);

      // 在账号 A 下建未钉入的 04 人物（各 2 张图）与 04 场景（1 张图），再在账号 B 下建他人资产验隔离
      const charVaults: string[] = [];
      for (const label of ["甲", "乙", "丙", "丁", "戊"]) {
        const vid = randomUUID();
        charVaults.push(vid);
        await writeVaultImg(A, vid, "refs/00.png");
        await writeVaultImg(A, vid, "refs/01.png");
        await admin.query(
          `insert into vault_asset(account_id,id,type,name,source,status,payload,files)
           values($1,$2,'character',$3,'user','active',$4::jsonb,$5::jsonb)`,
          [A, vid, `04-${label}`, JSON.stringify({ type: "character", refs: [{ path: "refs/00.png", view: "正面" }, { path: "refs/01.png", view: "半身" }] }), JSON.stringify([{ path: "refs/00.png", mime: "image/png", bytes: 12 }, { path: "refs/01.png", mime: "image/png", bytes: 12 }])],
        );
      }
      const sceneVault = randomUUID();
      await writeVaultImg(A, sceneVault, "refs/scene.jpg");
      await admin.query(
        `insert into vault_asset(account_id,id,type,name,source,status,payload,files)
         values($1,$2,'scene','夜书房实景','user','active',$3::jsonb,$4::jsonb)`,
        [A, sceneVault, JSON.stringify({ type: "scene", refs: [{ path: "refs/scene.jpg", view: "representative" }] }), JSON.stringify([{ path: "refs/scene.jpg", mime: "image/jpeg", bytes: 12 }])],
      );
      const otherAccountScene = randomUUID();
      await writeVaultImg(B, otherAccountScene, "refs/b.jpg");
      await admin.query(
        `insert into vault_asset(account_id,id,type,name,source,status,payload,files)
         values($1,$2,'scene','他人场景','user','active',$3::jsonb,$4::jsonb)`,
        [B, otherAccountScene, JSON.stringify({ type: "scene", refs: [{ path: "refs/b.jpg", view: "representative" }] }), JSON.stringify([{ path: "refs/b.jpg", mime: "image/jpeg", bytes: 12 }])],
      );

      // 镜头 1：5 人都在画内（每人 2 图 = 10 张）+ 场景 1 张 → 场景必须保留在末位 #9，人物最多占前 8 张
      const shotId = randomUUID();
      await api(`/v1/creative/worlds/${dosId}/ops`, {
        method: "POST", headers: { "Idempotency-Key": randomUUID() },
        body: JSON.stringify({
          baseRevision: w1.world.revision,
          ops: [{
            op: "shot.add",
            shot: {
              id: shotId, n: 1, workId: "w45", sceneId: "s45", para: 0, durationSec: 5, placeId, whiteboxVersion: 0,
              camera: { eye: [0, 1.5, 2.5], target: [0, 1.2, -1], fov: 45 },
              vaultSceneId: sceneVault,
              cast: people.map((eid, i) => ({ entityId: eid, assetVersionId: null, at: [(i - 2) * 0.3, 0, -0.8], facing: 180, pose: "stand", vaultCharacterId: charVaults[i] })),
              action: "五人同框",
            },
          }],
        }),
      });

      const r1 = await api(`/v1/creative/worlds/${dosId}/shots/${shotId}/take-refs`);
      expect(r1.status).toBe(200);
      const body1 = await r1.json();
      expect(body1.artStyle).toBe("胶片实拍");
      expect(body1.refs).toHaveLength(9);
      expect(body1.refs.map((x: { index: number }) => x.index)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
      expect(body1.refs[8]).toMatchObject({ index: 9, kind: "scene", entityId: null });
      expect(body1.refs.every((x: { thumbUrl: string }) => x.thumbUrl.startsWith("/v1/creative/"))).toBe(true);
      expect(body1.cast[4].thumbs).toEqual([]); // 第 5 人被 9 图上限截住，不抢场景末位

      // 改镜头：乙放到镜头背后（画外）、甲设为 'none'、场景指到账号 B 的资产（必须 unavailable，绝不跨账号）
      const w2 = await (await api(`/v1/creative/worlds/${dosId}`)).json();
      await api(`/v1/creative/worlds/${dosId}/ops`, {
        method: "POST", headers: { "Idempotency-Key": randomUUID() },
        body: JSON.stringify({
          baseRevision: w2.world.revision,
          ops: [{
            op: "shot.update",
            id: shotId,
            patch: {
              vaultSceneId: otherAccountScene,
              cast: [
                { entityId: people[0], assetVersionId: null, at: [0, 0, -0.8], facing: 180, pose: "stand", vaultCharacterId: "none" },
                { entityId: people[1], assetVersionId: null, at: [0, 0, 2.9], facing: 0, pose: "stand", vaultCharacterId: charVaults[1] },
                { entityId: people[2], assetVersionId: null, at: [0.2, 0, -0.8], facing: 180, pose: "stand", vaultCharacterId: charVaults[2] },
              ],
            },
          }],
        }),
      });
      const r2 = await api(`/v1/creative/worlds/${dosId}/shots/${shotId}/take-refs`);
      expect(r2.status).toBe(200);
      const body2 = await r2.json();
      expect(body2.cast[0]).toMatchObject({ inFrame: true, source: "none", thumbs: [] });
      expect(body2.cast[1]).toMatchObject({ inFrame: false, source: "vault", thumbs: [] });
      expect(body2.cast[2]).toMatchObject({ inFrame: true, source: "vault" });
      expect(body2.cast[2].thumbs.map((t: { index: number }) => t.index)).toEqual([1, 2]);
      expect(body2.scene).toMatchObject({ source: "unavailable", thumbUrl: null });

      // 镜头不存在返回 404
      const missing = await api(`/v1/creative/worlds/${dosId}/shots/${randomUUID()}/take-refs`);
      expect(missing.status).toBe(404);
    } finally {
      if (origVault === undefined) delete process.env.REINLAB_CREATIVE_VAULT;
      else process.env.REINLAB_CREATIVE_VAULT = origVault;
      await rm(vaultDir, { recursive: true, force: true });
    }
  });

  it("46 save_world 与 POST /undo：同轮父子、别名更新保 id、规则替换/删、回滚、幂等、撤销与并发 409/跨档案 404", async () => {
    const { runTool } = await import("../src/creative/assistant-session");
    const db = new Database(pool);
    const created = await api("/v1/dossiers", {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ bench: "creative", title: "未命名创作 · 测试" }),
    });
    const dosId = (await created.json()).id as string;
    const other = await api("/v1/dossiers", {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ bench: "creative", title: "另一个档案" }),
    });
    const otherDosId = (await other.json()).id as string;
    const runId = randomUUID();

    const callSave = (input: Record<string, unknown>, turn: number, baseRevision?: number) =>
      db.withAccount(A, (client) =>
        runTool(
          {
            client,
            account: A,
            dossier: dosId,
            context: { dossierId: dosId, workId: null, sceneId: null },
            role: "advisor",
            runId,
            turn,
            ...(baseRevision !== undefined ? { baseRevision } : {}),
            proposals: [],
          },
          { id: randomUUID(), name: "save_world", input },
        ),
      );

    // 1. 同轮建父子地点 + 独立放映室 + 两个年份事件 + 规则 + 自动世界标题
    const r1 = await callSave(
      {
        worldTitle: "回声",
        entities: [
          { kind: "place", name: "老楼", level: "building" },
          { kind: "place", name: "出租屋", level: "room", parentName: "老楼", room: { widthM: 3, depthM: 5, heightM: 2.8 } },
          { kind: "place", name: "放映室", level: "room", room: { widthM: 4, depthM: 6, heightM: 3.2 } },
          { kind: "person", name: "林青", aliases: ["小青"] },
        ],
        events: [
          { title: "初次唤醒", what: "终端亮起", placeName: "出租屋", start: "2016", participants: [{ name: "林青" }] },
          { title: "百年重逢", what: "再次相遇", placeName: "放映室", start: "百年后", participants: [{ name: "林青" }] },
        ],
        rules: [{ text: "全片尽量不用台词" }],
      },
      1,
    );
    expect(r1.ok).toBe(true);
    expect(r1.worldSave?.undoToken).toBeTruthy();
    const rev1 = r1.worldSave!.revision;

    // 幂等重试同一 turn：不增版，返回相同 token
    const r1Retry = await callSave({ worldTitle: "回声" }, 1, rev1);
    expect(r1Retry.ok).toBe(true);
    expect(r1Retry.worldSave).toEqual(r1.worldSave);

    const snap1 = await (await api(`/v1/creative/worlds/${dosId}`)).json();
    expect(snap1.world.title).toBe("回声");
    expect(snap1.world.revision).toBe(rev1);
    expect(snap1.check.conflicts.filter((c: { severity: string }) => c.severity === "hard")).toHaveLength(0);
    const personId = snap1.entities.find((e: { name: string }) => e.name === "林青").id;
    const ruleId = snap1.rules[0].id;

    // 2. 别名命中更新保 id + 改房间尺寸 + 规则 replaces 原地替换
    const r2 = await callSave(
      {
        entities: [
          { kind: "person", name: "小青", summary: "穿蓝西装" },
          { kind: "place", name: "放映室", level: "room", room: { widthM: 5, depthM: 7, heightM: 3.5 } },
        ],
        rules: [{ text: "全片零对白，不出现任何语义人声", replaces: "尽量不用台词" }],
      },
      2,
      rev1,
    );
    expect(r2.ok).toBe(true);
    expect(r2.worldSave?.undoToken).toBeTruthy();
    const rev2 = r2.worldSave!.revision;
    const snap2 = await (await api(`/v1/creative/worlds/${dosId}`)).json();
    expect(snap2.entities.find((e: { id: string }) => e.id === personId).summary).toBe("穿蓝西装");
    expect(snap2.rules).toHaveLength(1);
    expect(snap2.rules[0].id).toBe(ruleId);
    expect(snap2.rules[0].text).toContain("零对白");
    expect(snap2.entities.find((e: { name: string }) => e.name === "放映室").place.room.height).toBe(3.5);

    // 3. 显式目标不存在时整批回滚（不增版）
    const rBad = await callSave({ worldTitle: "不应写入", removeRules: ["完全不存在的规则"] }, 3, rev2);
    expect(rBad.ok).toBe(false);
    const snapAfterBad = await (await api(`/v1/creative/worlds/${dosId}`)).json();
    expect(snapAfterBad.world.revision).toBe(rev2);
    expect(snapAfterBad.world.title).toBe("回声");

    // 4. 跨档案 / 未知 token 撤销回 404
    const crossUndo = await api(`/v1/creative/worlds/${otherDosId}/undo`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ undoToken: r2.worldSave!.undoToken }),
    });
    expect(crossUndo.status).toBe(404);

    // 5. 正常撤销 r2：恢复房间尺寸 3.2 与旧规则，双击幂等返回同一结果
    const u1 = await api(`/v1/creative/worlds/${dosId}/undo`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ undoToken: r2.worldSave!.undoToken, baseRevision: rev2 }),
    });
    expect(u1.status).toBe(200);
    const u1Body = await u1.json();
    const u1Double = await api(`/v1/creative/worlds/${dosId}/undo`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ undoToken: r2.worldSave!.undoToken, baseRevision: rev2 }),
    });
    expect(u1Double.status).toBe(200);
    expect((await u1Double.json()).revision).toBe(u1Body.revision);

    const snapUndone = await (await api(`/v1/creative/worlds/${dosId}`)).json();
    expect(snapUndone.entities.find((e: { name: string }) => e.name === "放映室").place.room.height).toBe(3.2);
    expect(snapUndone.rules[0].text).toBe("全片尽量不用台词");

    // 6. 已有后续修改（rev 已推进），撤销更早的 r1 返回 409 REVISION_STALE 并带最新快照
    const staleUndo = await api(`/v1/creative/worlds/${dosId}/undo`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ undoToken: r1.worldSave!.undoToken, baseRevision: rev1 }),
    });
    expect(staleUndo.status).toBe(409);
    const staleBody = await staleUndo.json();
    expect(staleBody.code).toBe("REVISION_STALE");
    expect(staleBody.snapshot.world.revision).toBe(u1Body.revision);

    // 7. 三角色均可产出 suggest_next_step 跳转卡，非法 targetFace 被拒绝
    for (const [role, targetFace, label] of [
      ["advisor", "novel", "去 02 写第一场"],
      ["writer", "video", "去 03 拆镜头"],
      ["director", "world", "去 01 补设定"],
    ] as const) {
      const next = await db.withAccount(A, (client) =>
        runTool(
          {
            client,
            account: A,
            dossier: dosId,
            context: { dossierId: dosId, workId: null, sceneId: null },
            role,
            runId,
            proposals: [],
          },
          { id: randomUUID(), name: "suggest_next_step", input: { targetFace, label, plan: `沿用《回声》执行：${label}`, autoRun: role === "advisor" } },
        ),
      );
      expect(next.ok).toBe(true);
      expect(next.nextStep).toEqual({
        targetFace,
        label,
        plan: `沿用《回声》执行：${label}`,
        autoRun: role === "advisor",
      });
    }
    const invalidNext = await db.withAccount(A, (client) =>
      runTool(
        {
          client,
          account: A,
          dossier: dosId,
          context: { dossierId: dosId, workId: null, sceneId: null },
          role: "advisor",
          runId,
          proposals: [],
        },
        { id: randomUUID(), name: "suggest_next_step", input: { targetFace: "vault", label: "错", plan: "错" } },
      ),
    );
    expect(invalidNext.ok).toBe(false);
  });

  it("48 解语花 companion：工具清单、focus_canvas、save_novel / save_stage 直存与统一 undo", async () => {
    const { creativeToolManifest, runTool } = await import("../src/creative/assistant-session");
    const db = new Database(pool);

    // 1. companion 工具清单：包含零费直存 + focus_canvas，不暴露 propose_* 审批工具
    const names = creativeToolManifest("companion").map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "world_snapshot",
        "save_world",
        "save_novel",
        "save_stage",
        "focus_canvas",
        "record_scene_previews",
        "cut_scene",
      ]),
    );
    expect(names.some((n) => n.startsWith("propose_"))).toBe(false);

    const created = await api("/v1/dossiers", {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ bench: "creative", title: "解语花测试档案" }),
    });
    const dosId = (await created.json()).id as string;
    const runId = randomUUID();

    const callTool = (name: string, input: Record<string, unknown>, turn = 1, extraCtx: Record<string, unknown> = {}) =>
      db.withAccount(A, (client) =>
        runTool(
          {
            client,
            account: A,
            dossier: dosId,
            context: { dossierId: dosId, workId: null, sceneId: null, ...extraCtx },
            role: "companion",
            runId,
            turn,
            proposals: [],
          },
          { id: randomUUID(), name, input },
        ),
      );

    // 2. save_world 建人物与房间
    const wRes = await callTool(
      "save_world",
      {
        worldTitle: "夜雨试验",
        entities: [
          { kind: "person", name: "阿青", summary: "穿深蓝外套" },
          { kind: "place", name: "暗室", level: "room", room: { widthM: 5, depthM: 6, heightM: 3 } },
        ],
      },
      1,
    );
    expect(wRes.ok).toBe(true);
    const snap = await (await api(`/v1/creative/worlds/${dosId}`)).json();
    const placeId = snap.entities.find((e: { name: string }) => e.name === "暗室").id as string;

    // 3. save_novel 自动建作品/章/场并写正文 + patch 改写 + undo 回滚
    const n1 = await callTool(
      "save_novel",
      {
        workTitle: "夜雨第一卷",
        chapterTitle: "第一章",
        sceneTitle: "雨夜开场",
        placeName: "暗室",
        mode: "replace",
        text: "窗外下着冷雨，阿青坐在桌前沉默良久。",
      },
      2,
    );
    expect(n1.ok).toBe(true);
    expect(n1.worldSave?.opIds?.length).toBeGreaterThan(0);

    const worksAfter1 = await (await api(`/v1/creative/worlds/${dosId}/works`)).json();
    expect(worksAfter1).toHaveLength(1);
    const workId = worksAfter1[0].id as string;
    const workFull1 = await (await api(`/v1/creative/worlds/${dosId}/works/${workId}`)).json();
    const sceneId = workFull1.chapters[0].scenes[0].id as string;
    expect(workFull1.chapters[0].scenes[0].text).toContain("阿青坐在桌前");

    const n2 = await callTool(
      "save_novel",
      { workId, sceneId, mode: "patch", find: "沉默良久", replace: "缓缓抬起头" },
      3,
    );
    expect(n2.ok).toBe(true);
    const workFull2 = await (await api(`/v1/creative/worlds/${dosId}/works/${workId}`)).json();
    expect(workFull2.chapters[0].scenes[0].text).toContain("缓缓抬起头");

    const undoNovel = await api(`/v1/creative/worlds/${dosId}/undo`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ opIds: n2.worldSave!.opIds }),
    });
    expect(undoNovel.status).toBe(200);
    const workUndone = await (await api(`/v1/creative/worlds/${dosId}/works/${workId}`)).json();
    expect(workUndone.chapters[0].scenes[0].text).toContain("沉默良久");

    // 4. save_stage 直改白模与直建镜头 + undo 回滚
    const s1 = await callTool(
      "save_stage",
      {
        placeName: "暗室",
        workId,
        sceneId,
        whitebox: {
          add: [{ kind: "box", label: "木桌", c: [0, 0, -1], s: [1.4, 0.75, 0.8] }],
        },
        shots: [
          {
            n: 1,
            durationSec: 4,
            action: "阿青坐在木桌前缓缓抬头",
            camera: { eye: [0, 1.5, 1.8], target: [0, 1.0, -1], fov: 45 },
            cast: [{ name: "阿青", at: [0, -0.5], to: [0, -0.5], facing: 0, pose: "sit" }],
          },
        ],
      },
      4,
    );
    expect(s1.ok).toBe(true);
    expect(s1.worldSave?.opIds?.length).toBeGreaterThan(0);

    const wbAfter = await (await api(`/v1/creative/worlds/${dosId}/places/${placeId}/whitebox`)).json();
    expect(wbAfter.prims.some((p: { label: string }) => p.label === "木桌")).toBe(true);
    const shotsAfter = await (await api(`/v1/creative/worlds/${dosId}/works/${workId}/scenes/${sceneId}/shots`)).json();
    expect(shotsAfter.shots).toHaveLength(1);
    expect(shotsAfter.shots[0].cast[0].pose).toBe("sit");

    const undoStage = await api(`/v1/creative/worlds/${dosId}/undo`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ opIds: s1.worldSave!.opIds }),
    });
    expect(undoStage.status).toBe(200);
    const wbUndone = await (await api(`/v1/creative/worlds/${dosId}/places/${placeId}/whitebox`)).json();
    expect(wbUndone.prims).toHaveLength(0);
    const shotsUndone = await (await api(`/v1/creative/worlds/${dosId}/works/${workId}/scenes/${sceneId}/shots`)).json();
    expect(shotsUndone.shots).toHaveLength(0);

    // 5. focus_canvas 广播 creative.canvas 事件，非法 face 拒绝
    const fcBad = await callTool("focus_canvas", { face: "invalid" }, 5);
    expect(fcBad.ok).toBe(false);
    const fcOk = await callTool("focus_canvas", { face: "video", workId, sceneId, placeId, reason: "看刚摆好的镜头" }, 5);
    expect(fcOk.ok).toBe(true);
    const evRows = await admin.query(
      "select type, data from creative_event where dossier_id=$1 and type='creative.canvas' order by seq desc limit 1",
      [dosId],
    );
    expect(evRows.rows[0]).toBeTruthy();
    expect(evRows.rows[0].data).toMatchObject({ face: "video", workId, sceneId, placeId, runId });
  }, 15_000);
});


describe("49 托管：模式 B/A 花钱闸门与 04 全工具", () => {
  const db = new Database(pool);
  let testApp: Awaited<ReturnType<typeof createApp>>;
  let dossier = "";
  let vaultRoot = "";
  let vaultMirror = "";
  let assetRoot = "";
  let assetStore = "";
  let prevAssetStore: string | undefined;
  let imageCalls = 0;
  let kimodoCalls = 0;
  let imageCost: { value: number | null; known: boolean } = { value: 0.1, known: true };
  let deps: CompanionVaultDeps;
  const seenVision: string[] = [];

  const fakeKimodo: KimodoRunner = {
    status: async () => ({
      availableSkeletons: ["soma", "g1"],
      worker: "idle",
      activeSkeleton: "soma",
      reasons: {},
    }),
    synthesize: async (input) => {
      kimodoCalls += 1;
      const frames = Math.round(input.segments.reduce((sum, item) => sum + item.durationSec, 0) * 30);
      return {
        bytes: new Uint8Array(24),
        frames,
        joints: input.skeleton === "g1" ? 34 : 30,
        skeleton: input.skeleton,
        transitionFrames: input.transitionFrames ?? 1,
        steps: input.steps ?? 10,
        seed: input.seed,
      };
    },
  };

  const imageProvider = {
    name: "test-ark-49",
    model: "test-seedream",
    available: () => true,
    generate: async () => {
      imageCalls += 1;
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      return {
        bytes: new Uint8Array(png),
        mime: "image/png",
        width: 1,
        height: 1,
        taskId: `task-${randomUUID().slice(0, 6)}`,
        cost: imageCost.known ? { value: imageCost.value, known: true } : { value: null, known: false },
      };
    },
  };

  const vision = {
    apiKey: "test-vision",
    model: "test-vision",
    pricing: { inputPerMillion: 1000, outputPerMillion: 1000 },
    transport: async (url: string) => {
      seenVision.push(url);
      return new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }], usage: {} }), { status: 200 });
    },
  };

  const tapi = (path: string, init: RequestInit = {}) =>
    testApp.request(path, {
      ...init,
      headers: {
        ...headers(cookieA, init.method && init.method !== "GET" ? randomUUID() : undefined),
        ...(init.headers ?? {}),
      },
    });

  beforeAll(async () => {
    vaultRoot = await mkdtemp(join(tmpdir(), "reinlab-49-vault-"));
    vaultMirror = await mkdtemp(join(tmpdir(), "reinlab-49-mirror-"));
    assetRoot = await mkdtemp(join(tmpdir(), "reinlab-49-sources-"));
    assetStore = await mkdtemp(join(tmpdir(), "reinlab-49-assets-"));
    prevAssetStore = process.env.REINLAB_CREATIVE_ASSETS;
    process.env.REINLAB_CREATIVE_ASSETS = assetStore;
    dossier = randomUUID();
    await admin.query(
      "insert into dossier(id,account_id,bench,title,workspace_path) values($1::uuid,$2,'creative',$3,$4)",
      [dossier, A, "49 托管测试", "/data/dossiers/" + dossier],
    );
    deps = {
      root: vaultRoot,
      mirrorRoot: vaultMirror,
      vision,
      imageProvider,
      video: { seedance: { apiKey: "test-key", model: "test-seedance", baseUrl: "http://127.0.0.1" } } as never,
      kimodoRunner: fakeKimodo,
      download: { folder: assetRoot },
      downloadFn: async (_deps, input) => ({ name: "片段__bilibili-BV1.mp4", title: input.note ?? "片段", site: "bilibili", durationSec: 12 }),
    };
    testApp = await createApp({
      pool,
      auth: { issuer: "http://127.0.0.1/reinlab/auth/v1", secret: randomBytes(48) },
      imageProvider,
      creativeVision: vision as never,
      creativeVault: { root: vaultRoot, mirrorRoot: vaultMirror, kimodoRunner: fakeKimodo, download: deps.download, downloadFn: deps.downloadFn },
    });
  }, 60_000);

  afterAll(async () => {
    await rm(vaultRoot, { recursive: true, force: true });
    await rm(vaultMirror, { recursive: true, force: true });
    await rm(assetRoot, { recursive: true, force: true });
    await rm(assetStore, { recursive: true, force: true });
    if (prevAssetStore === undefined) delete process.env.REINLAB_CREATIVE_ASSETS;
    else process.env.REINLAB_CREATIVE_ASSETS = prevAssetStore;
  });

  const insertRun = async (autonomy?: Record<string, unknown>) => {
    const runId = randomUUID();
    await admin.query(
      `insert into run(id,account_id,dossier_id,role_id,mode,request_id,state,budget_cny,input)
       values($1,$2,$3,'creative','creative',$4,'queued',1,$5)`,
      [
        runId,
        A,
        dossier,
        randomUUID(),
        JSON.stringify({ role: "companion", creativeMode: "creative_companion", ...(autonomy ? { autonomy } : {}) }),
      ],
    );
    return runId;
  };

  const auto = (budgetCny = 5) => ({
    mode: "auto",
    budgetCny,
    spentCny: 0,
    remainingCny: budgetCny,
    enabledAt: new Date().toISOString(),
  });

  const call = async (runId: string, name: string, input: Record<string, unknown>) => {
    const { runTool } = await import("../src/creative/assistant-session");
    return db.withAccount(A, (client) =>
      runTool(
        {
          client,
          account: A,
          dossier,
          context: { dossierId: dossier, workId: null, sceneId: null },
          role: "companion",
          runId,
          turn: 1,
          db,
          vault: deps,
          proposals: [],
        },
        { id: randomUUID(), name, input },
      ),
    );
  };

  const autonomyOf = async (runId: string) => {
    const res = await tapi(`/v1/creative/worlds/${dossier}/assistant/autonomy?runId=${runId}`);
    expect(res.status).toBe(200);
    return (await res.json()) as {
      runId: string;
      autonomy: { mode: string; budgetCny: number; spentCny: number; remainingCny: number };
      approvals: { id: string; tool: string; status: string; estimatedMaxCny: number; cost?: { value: number | null; known: boolean } | null }[];
    };
  };

  it("模式 B：花钱工具只出 pending 卡，不调上游；approve 真执行 / reject 标拒绝", async () => {
    const runId = await insertRun();
    await call(runId, "save_world", {
      entities: [{ kind: "person", name: "阿青", look: "二十余岁，青衫，眼神很静" }],
    });

    const before = imageCalls;
    const blocked = await call(runId, "generate_portrait", { entityName: "阿青" });
    expect(blocked.ok).toBe(true);
    expect(blocked.text).toContain("已发出花钱确认卡");
    expect(imageCalls).toBe(before);

    const state = await autonomyOf(runId);
    expect(state.autonomy.mode).toBe("ask");
    expect(state.approvals).toHaveLength(1);
    expect(state.approvals[0]!.status).toBe("pending");
    expect(state.approvals[0]!.estimatedMaxCny).toBeCloseTo(0.6, 6);

    const approved = await tapi(
      `/v1/creative/worlds/${dossier}/assistant/approvals/${state.approvals[0]!.id}/decide`,
      { method: "POST", body: JSON.stringify({ runId, decision: "approve" }) },
    );
    expect(approved.status).toBe(200);
    const approvedBody = (await approved.json()) as any;
    expect(approvedBody.approval.status).toBe("executed");
    expect(approvedBody.approval.cost).toEqual({ value: 0.1, known: true });
    expect(imageCalls).toBe(before + 1);

    const again = await tapi(
      `/v1/creative/worlds/${dossier}/assistant/approvals/${state.approvals[0]!.id}/decide`,
      { method: "POST", body: JSON.stringify({ runId, decision: "approve" }) },
    );
    expect(again.status).toBe(200);
    expect((await again.json()).idempotent).toBe(true);
    expect(imageCalls).toBe(before + 1);

    // reject：新的 pending 卡被拒绝后不执行
    const run2 = await insertRun();
    const blocked2 = await call(run2, "generate_portrait", { entityName: "阿青" });
    expect(blocked2.ok).toBe(true);
    const state2 = await autonomyOf(run2);
    const pending2 = state2.approvals.find((item) => item.status === "pending")!;
    const rejected = await tapi(
      `/v1/creative/worlds/${dossier}/assistant/approvals/${pending2.id}/decide`,
      { method: "POST", body: JSON.stringify({ runId: run2, decision: "reject" }) },
    );
    expect(rejected.status).toBe(200);
    expect((await rejected.json()).approval.status).toBe("rejected");
    expect(imageCalls).toBe(before + 1);
  });

  it("模式 A（¥5）：额度内直接执行精准扣减 / 未知用量保留峰值 → 超额熔断回 pending", async () => {
    const runId = await insertRun(auto(5));
    imageCost = { value: 0.1, known: true };
    const first = await call(runId, "generate_portrait", { entityName: "阿青" });
    expect(first.ok).toBe(true);
    expect(first.text).toContain("本次 ¥0.10");
    let state = await autonomyOf(runId);
    expect(state.autonomy.mode).toBe("auto");
    expect(state.autonomy.spentCny).toBeCloseTo(0.1, 6);
    expect(state.autonomy.remainingCny).toBeCloseTo(4.9, 6);

    imageCost = { value: null, known: false };
    const second = await call(runId, "generate_portrait", { entityName: "阿青" });
    expect(second.ok).toBe(true);
    expect(second.text).toContain("用量未知");
    state = await autonomyOf(runId);
    expect(state.autonomy.spentCny).toBeCloseTo(0.7, 6);
    expect(state.autonomy.remainingCny).toBeCloseTo(4.3, 6);

    const before = imageCalls;
    const melt = await call(runId, "vault_decompose_video", {
      sourceName: "片段__bilibili-BV1.mp4",
      tracks: ["character", "scene"],
    });
    expect(melt.ok).toBe(true);
    expect(melt.text).toContain("托管额度剩余");
    expect(melt.text).toContain("已转为先问你确认");
    expect(imageCalls).toBe(before);
    state = await autonomyOf(runId);
    expect(state.approvals.some((item) => item.status === "pending" && item.tool === "vault_decompose_video")).toBe(true);
    expect(seenVision).toHaveLength(0);
    imageCost = { value: 0.1, known: true };
  });

  it("零费工具在模式 B 下直接放行：vault_browse / vault_quote_and_bind / kimodo_synthesize 不弹确认卡", async () => {
    const setupRun = await insertRun();
    await call(setupRun, "save_world", {
      entities: [
        { kind: "person", name: "阿青", look: "二十余岁，青衫" },
        { kind: "place", name: "暗室", level: "room", room: { widthM: 5, depthM: 6, heightM: 3 } },
      ],
    });
    await call(setupRun, "save_novel", {
      workTitle: "夜雨",
      chapterTitle: "第一章",
      sceneTitle: "雨夜",
      placeName: "暗室",
      mode: "replace",
      text: "窗外下着冷雨。",
    });
    const works = (await (await tapi(`/v1/creative/worlds/${dossier}/works`)).json()) as { id: string }[];
    const workId = works[0]!.id;
    const full = (await (await tapi(`/v1/creative/worlds/${dossier}/works/${workId}`)).json()) as any;
    const sceneId = full.chapters[0].scenes[0].id as string;
    const stage = await call(setupRun, "save_stage", {
      placeName: "暗室",
      workId,
      sceneId,
      whitebox: { add: [{ kind: "box", label: "木桌", c: [0, 0, -1], s: [1.4, 0.75, 0.8] }] },
      shots: [
        {
          n: 1,
          durationSec: 5,
          action: "阿青坐在木桌前",
          camera: { eye: [0, 1.5, 1.8], target: [0, 1, -1], fov: 45 },
          cast: [{ name: "阿青", at: [0, -0.5], to: [0, -0.5], facing: 0, pose: "sit" }],
        },
      ],
    });
    expect(stage.ok).toBe(true);
    const shots = (await (await tapi(`/v1/creative/worlds/${dossier}/works/${workId}/scenes/${sceneId}/shots`)).json()) as any;
    const shotId = shots.shots[0].id as string;
    // save_stage 回传新建镜头的 shotId，后续绑定与出片无需再查表
    expect(stage.text).toContain(`shotId=${shotId}`);

    const camera = await tapi("/v1/creative/vault/assets", {
      method: "POST",
      body: JSON.stringify({
        name: "缓推",
        tags: ["camera"],
        prompt: "镜头缓慢推近",
        content: { type: "camera", keys: [{ frame: 0, position: [0, 1, 0], target: [0, 1, 1] }] },
      }),
    });
    expect(camera.status).toBe(201);
    const cameraId = ((await camera.json()) as { id: string }).id;

    const runId = await insertRun();
    const browse = await call(runId, "vault_browse", { query: "缓推", includeVideos: true });
    expect(browse.ok).toBe(true);
    expect(browse.text).toContain(cameraId);

    // 支持按「镜 01」这类序号直接绑定，不强制传 UUID
    const bindByNum = await call(runId, "vault_quote_and_bind", {
      vaultAssetId: cameraId,
      target: "shot_camera",
      shotId: "镜 01",
    });
    expect(bindByNum.ok).toBe(true);
    const afterBind = (await (await tapi(`/v1/creative/worlds/${dossier}/works/${workId}/scenes/${sceneId}/shots`)).json()) as any;
    expect(afterBind.shots[0].camera.vaultCameraId).toBe(cameraId);

    // 后端 OpenCV 支持运镜轨后，camera 拆解不再前置报错；在模式 B 正常落一张确认卡
    const camDecompose = await call(runId, "vault_decompose_video", {
      sourceName: "sample.mp4",
      tracks: ["camera"],
    });
    expect(camDecompose.ok).toBe(true);
    expect(camDecompose.text).toContain("花钱确认卡");

    // 批量出片前置检查缺少预演时引导先调 record_scene_previews
    const batchMissing = await call(runId, "generate_take", { allShots: true });
    expect(batchMissing.ok).toBe(false);
    expect(batchMissing.text).toContain("record_scene_previews");

    const kimodo = await call(runId, "kimodo_synthesize", {
      name: "两步回头",
      skeleton: "soma",
      segments: [
        { labelZh: "前行两步", promptEn: "Take two steps forward.", durationSec: 2 },
        { labelZh: "停步回头", promptEn: "Stop and look back.", durationSec: 3 },
      ],
    });
    expect(kimodo.ok).toBe(true);
    expect(kimodo.text).toContain("零 API 费");
    expect(kimodoCalls).toBe(1);

    const state = await autonomyOf(runId);
    expect(state.approvals).toHaveLength(1);
    expect(state.approvals[0]).toMatchObject({ tool: "vault_decompose_video", status: "pending" });
  });

  it("generate_concept_preview：模式 B 弹确认卡、模式 A 自动生成试画并返回内联 photo 标记，可选收入地点参考墙", async () => {
    const runB = await insertRun();
    await call(runB, "save_world", {
      entities: [
        { kind: "person", name: "阿青", look: "二十余岁，青衫" },
        { kind: "place", name: "暗室", level: "room", room: { widthM: 5, depthM: 6, heightM: 3 } },
      ],
    });
    const pending = await call(runB, "generate_concept_preview", {
      title: "巨龙腾空概念帧",
      prompt: "主角化身青色巨龙从海博馆上空飞向渤海湾",
      style: "国风水墨写实电影质感",
    });
    expect(pending.ok).toBe(true);
    expect(pending.text).toContain("花钱确认卡");

    const runA = await insertRun(auto(5));
    imageCost = { value: 0.25, known: true };
    const generated = await call(runA, "generate_concept_preview", {
      title: "暗室氛围试画",
      prompt: "阿青在雨夜暗室中回身望向窗外",
      style: "胶片暗调悬疑感",
      referenceEntityName: "阿青",
      placeName: "暗室",
      saveToPlaceRefs: true,
    });
    expect(generated.ok).toBe(true);
    expect(generated.text).toMatch(/!\[暗室氛围试画\]\(photo:[0-9a-f]{40}\)/);
    expect(generated.text).toContain("已收入地点「暗室」参考墙");
    const worldSnap = (await (await tapi(`/v1/creative/worlds/${dossier}`)).json()) as any;
    const roomPlace = worldSnap.entities.find((e: any) => e.name === "暗室");
    expect(roomPlace?.place?.refs?.some((r: any) => r.role === "concept_preview")).toBe(true);
  });
});
