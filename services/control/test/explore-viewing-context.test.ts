import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { registerKernelRuns, viewingLine, composeExplorePrompt, summarizeUserOps, explorationCommands, EXPLORE_QUERY_MARKER } from "../src/api/kernel-runs";
import { composeDelegationPrompt } from "../src/swarm/delegation";
import { extractHtmlImageCandidates } from "../src/explore/refs";
import { enrichBuildingsWithGba, gbaTileName } from "../src/explore/gba";
import { detectPlatform, readExploreLink } from "../src/explore/link-reader";
import { configureGeoProviders, drivingRoute, multiStopRoute } from "../src/explore/providers";
import type { ApiEnv } from "../src/api/context";

const ACCOUNT = "00000000-0000-4000-8000-000000000001";
const DOSSIER = "00000000-0000-4000-8000-000000000002";

function fakeRuns() {
  const inserted: Record<string, unknown>[] = [];
  const client = {
    query: async (sql: string, params: unknown[]) => {
      if (sql.includes("from dossier")) return { rows: [{ id: DOSSIER, bench: "exploration" }] };
      if (sql.includes("max(created_at)")) return { rows: [{ at: null }] };
      if (sql.includes("from explore_op")) return { rows: [{ summary: '加入候选停留点「景山」' }, { summary: '修改停留点「故宫博物院」：时段' }, { summary: '修改停留点「故宫博物院」：时段' }] };
      if (sql.startsWith("insert into run")) { inserted.push(JSON.parse(String(params[6])) as Record<string, unknown>); return { rows: [] }; }
      return { rows: [], rowCount: 0 };
    },
  };
  return { db: { withAccount: async (_account: string, work: (c: typeof client) => Promise<unknown>) => work(client) }, inserted };
}

describe("探索台命令与正在看上下文", () => {
  it("GET /v1/kernel/commands?bench=exploration 返回 10 条探索命令（含群研找机位）", async () => {
    const app = new Hono<ApiEnv>();
    app.use("*", async (c, next) => { c.set("accountId", ACCOUNT); await next(); });
    registerKernelRuns(app, { db: {} as never });
    const res = await app.request("/v1/kernel/commands?bench=exploration");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { commands: { id: string; label: string; keys: string[] }[] };
    expect(body.commands).toHaveLength(10);
    expect(body.commands.map((cmd) => cmd.id)).toContain("explore:weather");
    expect(body.commands.map((cmd) => cmd.id)).toContain("explore:swarm");
    expect(body.commands.find((cmd) => cmd.id === "explore:travelogue")?.keys).toContain("游记");
    // 不带 bench 时仍是创作台清单（原有行为）。
    const creative = (await (await app.request("/v1/kernel/commands")).json()) as { commands: { id: string }[] };
    expect(creative.commands.some((cmd) => cmd.id === "tool:generate_map")).toBe(true);
    expect(explorationCommands().every((cmd) => cmd.costCny === null)).toBe(true);
  });

  it("viewingLine 支持探索 4 个面、stop/day/book 引用与 timeLabel", () => {
    expect(viewingLine({ face: "plan", ref: { kind: "stop", id: "s1", label: "故宫博物院" }, timeLabel: "16:30", mapView: [116.397, 39.9181, 15.5, 0] }))
      .toBe("用户正在看：计划面 · 停留点「故宫博物院」· 时间线 16:30；地图视野 116.3970,39.9181,z15.5");
    expect(viewingLine({ face: "review", ref: { kind: "book", id: "b1", label: "计划书" } })).toBe("用户正在看：回顾面 · 计划书");
    expect(viewingLine({ face: "field", ref: { kind: "day", id: "2026-12-15", label: "2026-12-15" } })).toBe("用户正在看：现场面 · 日期「2026-12-15」");
    // 创作台继续用原来的说法。
    expect(viewingLine({ face: "novel", ref: { kind: "person", id: "p1", label: "林" } })).toBe("作者正在看：林（人物）");
  });

  it("页面直操作连续同类合并，最多 10 行；原始消息用标记隔开", () => {
    expect(summarizeUserOps(["改「A」", "改「A」", "加「B」"])).toBe("你本轮之前在页面上直接做的操作（按时间顺序）：\n- 改「A」 ×2\n- 加「B」");
    expect(summarizeUserOps([])).toBe("");
    const prompt = composeExplorePrompt({ recentUserOps: "页面操作", viewing: "用户正在看：计划面", query: "几点拍最好？" });
    expect(prompt).toBe(`页面操作\n\n用户正在看：计划面${EXPLORE_QUERY_MARKER}几点拍最好？`);
    expect(composeExplorePrompt({ query: "原句" })).toBe("原句");
  });

  it("POST /v1/kernel/runs 接受探索 viewing 并拼进 run.input.query（displayQuery 保留原句）", async () => {
    const f = fakeRuns();
    const submitted: unknown[] = [];
    const app = new Hono<ApiEnv>();
    app.use("*", async (c, next) => { c.set("accountId", ACCOUNT); await next(); });
    registerKernelRuns(app, {
      db: f.db as never,
      kernel: { submit: async (...args: unknown[]) => { submitted.push(args); return { sessionId: "s", resume: null }; } } as never,
    });
    const res = await app.request("/v1/kernel/runs", {
      method: "POST",
      headers: { "Idempotency-Key": "explore-viewing-1", "content-type": "application/json" },
      body: JSON.stringify({
        dossierId: DOSSIER,
        query: "这里几点拍最好？",
        mode: "explore",
        viewing: { face: "spot", ref: { kind: "stop", id: "s1", label: "故宫博物院" }, timeLabel: "16:30" },
      }),
    });
    expect(res.status).toBe(201);
    expect(submitted).toHaveLength(1);
    const input = f.inserted.at(-1)!;
    expect(input.displayQuery).toBe("这里几点拍最好？");
    expect(String(input.query)).toContain("你本轮之前在页面上直接做的操作");
    expect(String(input.query)).toContain("修改停留点「故宫博物院」：时段 ×2");
    expect(String(input.query)).toContain("用户正在看：机位面 · 停留点「故宫博物院」· 时间线 16:30");
    expect(String(input.query).endsWith(`${EXPLORE_QUERY_MARKER}这里几点拍最好？`)).toBe(true);
  });

  it("composeDelegationPrompt 把背景、期望产出、约束与探索台直通指令完整带给群研", () => {
    const text = composeDelegationPrompt(
      {
        question: "请调研大连冬季高出片机位",
        background: "目的地：大连 · 模特：小鹿 · 器材：Sony A7C2 + 85mm",
        expected: "输出 5 个具体地点与最佳光线",
        constraints: "避开闭馆景区",
      },
      "exploration",
    );
    expect(text).toContain("请调研大连冬季高出片机位");
    expect(text).toContain("【来源背景】\n目的地：大连");
    expect(text).toContain("【期望产出】\n输出 5 个具体地点");
    expect(text).toContain("【约束】\n避开闭馆景区");
    expect(text).toContain("轻量 3 路群研");
    expect(text).toContain("中央气象台");
    expect(text).toContain("Wikimedia Commons");
  });

  it("extractHtmlImageCandidates 支持属性顺序反转的 og:image 与正文 img 兜底并跳过小图标", () => {
    const html = `
      <html><head>
        <meta content="/hero/donggang.jpg" property="og:image" />
        <meta name="twitter:image" content="https://cdn.example.com/spot2.webp" />
      </head><body>
        <img src="/assets/logo.svg" width="40" />
        <img data-src="https://img.example.com/bangchuidao.jpg" width="1200" />
      </body></html>`;
    const urls = extractHtmlImageCandidates(html, "https://travel.example.com/dalian/1");
    expect(urls).toEqual([
      "https://travel.example.com/hero/donggang.jpg",
      "https://cdn.example.com/spot2.webp",
      "https://img.example.com/bangchuidao.jpg",
    ]);
  });

  it("gbaTileName 与 enrichBuildingsWithGba 按 5° 瓦片补全未知楼高且不覆盖已有 OSM 高度", () => {
    expect(gbaTileName([121.688, 38.92])).toBe("e120_n40_e125_n35.parquet");
    const origin: [number, number] = [121.688, 38.92];
    const res = enrichBuildingsWithGba(
      [
        {
          id: "way/1",
          osm: "way/1",
          footprint: [[0, 0], [20, 0], [20, 20], [0, 20], [0, 0]],
          baseM: 0,
          heightM: null,
          minHeightM: 0,
          heightSource: "unknown",
          basis: "未知",
        },
        {
          id: "way/2",
          osm: "way/2",
          footprint: [[40, 0], [60, 0], [60, 20], [40, 20], [40, 0]],
          baseM: 0,
          heightM: 32,
          minHeightM: 0,
          heightSource: "tag",
          basis: "height=32",
        },
      ],
      origin,
      [
        { minLng: 121.6879, minLat: 38.9199, maxLng: 121.6883, maxLat: 38.9202, heightM: 24.4, variance: 4 },
        { minLng: 121.6884, minLat: 38.9199, maxLng: 121.6888, maxLat: 38.9202, heightM: 99, variance: 1 },
        {
          id: "extra-1",
          minLng: 121.691,
          minLat: 38.921,
          maxLng: 121.6915,
          maxLat: 38.9214,
          heightM: 48.5,
          variance: 9,
          ring: [
            [121.691, 38.921],
            [121.6915, 38.921],
            [121.6915, 38.9214],
            [121.691, 38.9214],
            [121.691, 38.921],
          ],
        },
      ],
    );
    expect(res.filled).toBe(1);
    expect(res.added).toBe(1);
    expect(res.remainingUnknown).toBe(0);
    expect(res.buildings).toHaveLength(3);
    expect(res.buildings[0]).toMatchObject({ heightM: 24.4, heightSource: "gba" });
    expect(res.buildings[0].basis).toContain("GlobalBuildingAtlas LoD1");
    expect(res.buildings[1]).toMatchObject({ heightM: 32, heightSource: "tag" });
    expect(res.buildings[2]).toMatchObject({ id: "gba/extra-1", heightM: 48.5, heightSource: "gba" });
  });

  it("multiStopRoute 调高德原生 waypoints 驾车并按距离自动切步行/打车，detectPlatform 识别平台且拦截内网链接", async () => {
    const seenUrls: string[] = [];
    configureGeoProviders({
      amapKey: "test-key",
      orsKey: null,
      transport: async (url) => {
        seenUrls.push(url);
        if (url.includes("/v3/direction/driving")) {
          const hasWaypoints = url.includes("waypoints=");
          return new Response(
            JSON.stringify({
              status: "1",
              route: {
                taxi_cost: hasWaypoints ? "48" : "22",
                paths: [{ distance: hasWaypoints ? "16500" : "8200", duration: hasWaypoints ? "1800" : "900", steps: [] }],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            status: "1",
            route: {
              paths: [
                {
                  distance: "850",
                  duration: "660",
                  steps: [{ polyline: "121.698,38.888;121.701,38.892" }],
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    try {
      const single = await drivingRoute({
        from: [121.588, 38.882],
        to: [121.688, 38.921],
        waypoints: [[121.668, 38.890]],
      });
      expect(single.state).toBe("ok");
      if (single.state === "ok") {
        expect(single.taxiCostCny).toBe(48);
        expect(single.distanceM).toBe(16500);
      }
      expect(seenUrls.some((u) => u.includes("/v3/direction/driving") && u.includes("waypoints="))).toBe(true);

      const multi = await multiStopRoute({
        points: [
          { name: "星海广场", at: [121.588, 38.882] },
          { name: "棒棰岛", at: [121.698, 38.888] },
          { name: "棒棰岛北滩", at: [121.701, 38.892] },
        ],
        mode: "auto",
      });
      expect(multi.amapWaypointsSummary).toEqual({ distanceM: 16500, durationMin: 30, taxiCostCny: 48 });
      expect(multi.legs).toHaveLength(2);
      expect(multi.legs[0].mode).toBe("driving");
      expect(multi.legs[1].mode).toBe("walking");
    } finally {
      configureGeoProviders({ amapKey: null, orsKey: null });
    }

    expect(detectPlatform("https://www.xiaohongshu.com/explore/abc")).toBe("小红书");
    expect(detectPlatform("https://b23.tv/xyz")).toBe("B站");
    expect(detectPlatform("https://www.mafengwo.cn/i/123.html")).toBe("马蜂窝");
    await expect(readExploreLink({ url: "http://127.0.0.1:3005/secret" })).rejects.toThrow(/本机或内网/);
  });

  it("SSE /v1/kernel/runs/:id/stream 在 kernel.isLive 为真时不因外部误标 interrupted 提前断流", async () => {
    const RUN = "00000000-0000-4000-8000-000000000099";
    let tick = 0;
    const client = {
      query: async (sql: string) => {
        if (sql.includes("from event")) {
          if (tick === 1) return { rows: [{ seq: 1, action: "tool/call", payload: { name: "explore_route" } }] };
          if (tick === 2) return { rows: [{ seq: 2, action: "turn/end", payload: { turn: 1 } }] };
          return { rows: [] };
        }
        if (sql.includes("select state from run")) {
          // 前两拍模拟外部共享库误标 interrupted，但本进程 kernel.isLive 仍为 true；第 3 拍真实完成。
          return { rows: [{ state: tick < 3 ? "interrupted" : "completed" }] };
        }
        return { rows: [] };
      },
    };
    const db = {
      withAccount: async (_a: string, fn: (c: typeof client) => Promise<unknown>) => fn(client),
      withAccountSnapshot: async (_a: string, fn: (c: typeof client) => Promise<unknown>) => {
        tick += 1;
        return fn(client);
      },
    };
    const app = new Hono<ApiEnv>();
    app.use("*", async (c, next) => { c.set("accountId", ACCOUNT); await next(); });
    registerKernelRuns(app, {
      db: db as never,
      kernel: { isLive: () => tick < 2 } as never,
    });
    const res = await app.request(`/v1/kernel/runs/${RUN}/stream?after=0`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    const text = await res.text();
    const frames = text
      .split("\n\n")
      .map((b) => b.replace(/^data:\s*/, "").trim())
      .filter((b) => b.startsWith("{"))
      .map((b) => JSON.parse(b));
    expect(frames.some((f) => f.state === "running")).toBe(true);
    expect(frames.some((f) => f.seq === 2 && f.action === "turn/end")).toBe(true);
    expect(frames.at(-1)).toEqual({ done: true, state: "completed" });
  });
});
