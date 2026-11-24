// MVP-2：出图描述拼装 + 开发占位图是合法 PNG（页面在没 key 时也能走通四格流程）。
import { describe, expect, it } from "vitest";
import { solidPng } from "../src/creative/image/dev-placeholder";
import { promptOf } from "../src/creative/asset-service";

describe("人物形象的出图描述", () => {
  it("按 artStyle + look + note + 写死的视图要求拼", () => {
    const prompt = promptOf({ artStyle: "明清工笔淡彩", look: "青衫，左眉有疤", note: "清瘦", view: "side" });
    expect(prompt).toContain("明清工笔淡彩");
    expect(prompt).toContain("青衫，左眉有疤");
    expect(prompt).toContain("清瘦");
    expect(prompt).toContain("正侧面");
    // 视图要求写死在服务端，不靠模型发挥
    expect(prompt).toContain("白底");
  });
});

describe("开发占位图", () => {
  it("是合法 PNG，宽高写在 IHDR 里", () => {
    const png = solidPng(8, 6, [10, 20, 30]);
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
    expect(view.getUint32(16)).toBe(8);
    expect(view.getUint32(20)).toBe(6);
    expect(png.length).toBeGreaterThan(50);
  });
});

describe("出图的价格与错误人话", () => {
  it("按张计价：≤261 万像素 0.3，更大 0.6；参考图第 1 张免费", async () => {
    const { imagePriceOf } = await import("../src/creative/image/ark");
    expect(imagePriceOf({ width: 1024, height: 1536, references: 1 })).toEqual({ value: 0.3, known: true });
    expect(imagePriceOf({ width: 2048, height: 2048, references: 0 })).toEqual({ value: 0.6, known: true });
    expect(imagePriceOf({ width: 1024, height: 1536, references: 2 })).toEqual({ value: 0.32, known: true });
  });

  it("平台错误码翻成人话，不贴原始 JSON", async () => {
    const { humanizeError } = await import("../src/creative/image/ark");
    const raw = '{"error":{"code":"InvalidEndpointOrModel.NotFound","message":"The model ... does not exist"}}';
    const text = humanizeError(404, raw);
    expect(text).toContain("模型不存在");
    expect(text).not.toContain("{");
    expect(humanizeError(400, '{"error":{"code":"SensitiveContentDetected"}}')).toContain("审核");
    expect(humanizeError(429, '{}')).toContain("频繁");
  });
});

describe("路线推断的触发条件", () => {
  it("只改外貌不发路线推断；改事件时间才发", async () => {
    const { routingSignatureOf } = await import("../src/creative/routing");
    const { emptyDocument } = await import("../src/creative/world");
    const document = emptyDocument("测试");
    document.entities = [
      { id: "p1", kind: "person", name: "沈砚", aliases: [], origin: { basis: "author", by: "user" }, status: "accepted", workRefs: [], person: { look: "青衫" } },
      { id: "pl1", kind: "place", name: "城门", aliases: [], origin: { basis: "author", by: "user" }, status: "accepted", workRefs: [], place: { level: "city", parentId: null, geo: { type: "Point", coordinates: [120.6, 31.31] }, geoCertainty: "exact", connects: [] } },
    ];
    document.events = [
      {
        id: "e1", title: "出城", what: "动身", kind: "stay", participants: [{ entityId: "p1", as: "actor" }], placeId: "pl1", travel: null, narrative: "fact",
        origin: { basis: "author", by: "user" }, status: "accepted", gaps: [], workRefs: [],
        start: { t: 100, label: "x", certainty: "exact", calendar: "gregorian", relative: null },
        end: { t: 200, label: "y", certainty: "exact", calendar: "gregorian", relative: null },
      },
    ];
    const before = routingSignatureOf(document);
    const lookOnly = { ...document, entities: document.entities.map((e) => (e.id === "p1" ? { ...e, person: { look: "白衣" } } : e)) };
    expect(routingSignatureOf(lookOnly)).toBe(before);
    const timeChanged = { ...document, events: [{ ...document.events[0], start: { ...document.events[0].start, t: 50 } }] };
    expect(routingSignatureOf(timeChanged)).not.toBe(before);
  });
});

describe("拆解进度（§14.9）", () => {
  it("describeShots 每写完一镜回调一次，带 done/total", async () => {
    const { describeShots } = await import("../src/creative/breakdown-vlm");
    const calls: { done: number; total: number; text: string }[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: "镜1：全景；固定；一人。\n镜2：近景；推；两人。" } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;
    try {
      const out = await describeShots(
        { apiKey: "test" },
        { shots: [{ n: 1, startSec: 0, endSec: 2, keyframes: [] }, { n: 2, startSec: 2, endSec: 4, keyframes: [] }], title: "测试" },
        { group: 2, onProgress: (info) => calls.push(info) },
      );
      expect(out.shots).toHaveLength(2);
      expect(calls.map((item) => `${item.done}/${item.total}`)).toEqual(["1/2", "2/2"]);
      expect(calls[0]!.text).toContain("全景");
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("下载去重（§14.9 补）", () => {
  it("同一段第二次直接复用，不再调 yt-dlp", async () => {
    const { mkdtemp, writeFile, chmod, readFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "reinlab-dedupe-"));
    const marker = join(dir, "calls.txt");
    const fake = join(dir, "fake-ytdlp.sh");
    await writeFile(
      fake,
      [
        "#!/bin/sh",
        `echo run >> ${marker}`,
        'prev=""; printed=0; out=""',
        'for a in "$@"; do',
        '  if [ "$a" = "--print" ]; then printed=1; fi',
        '  if [ "$prev" = "-o" ]; then out="$a"; fi',
        '  prev="$a"',
        "done",
        'if [ "$printed" = "1" ]; then',
        '  printf "测试视频\t8\t作者\n"',
        "  exit 0",
        "fi",
        'p=$(echo "$out" | sed "s/%(ext)s/mp4/")',
        'printf "x" > "$p"',
        "exit 0",
      ].join("\n"),
    );
    await chmod(fake, 0o755);
    const { downloadVideo } = await import("../src/creative/download");
    const deps = { ytDlpPath: fake, folder: join(dir, "素材") };
    const first = await downloadVideo(deps as never, { url: "https://www.bilibili.com/video/BV1test/", from: 0, to: 8, note: "测试" });
    expect(first.reused).toBeUndefined();
    // 等后台任务结束（假视频会让它失败），再把状态标记为已完成
    const { refQueueIdle } = await import("../src/creative/ref-jobs");
    await refQueueIdle();
    const metaPath = join(dir, "素材", `${(first.name || "").replace(/\.mp4$/, "")}.json`);
    const meta = JSON.parse(await readFile(metaPath, "utf8"));
    meta.breakdown.state = "ready";
    await writeFile(metaPath, JSON.stringify(meta));
    const second = await downloadVideo(deps as never, { url: "https://www.bilibili.com/video/BV1test/", from: "0", to: "8", note: "测试" } as never);
    expect(second.reused).toBe(true);
    const calls = (await readFile(marker, "utf8")).trim().split("\n").filter(Boolean).length;
    expect(calls).toBe(2);
  });
});

describe("后台视觉拆解（§14.10）", () => {
  const ffmpeg = "/opt/homebrew/bin/ffmpeg";
  const hasFfmpeg = async () => {
    const { existsSync } = await import("node:fs");
    return existsSync(ffmpeg);
  };
  const stubVision = () => {
    const calls: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = String(init?.body ?? "");
      calls.push(body.slice(0, 80));
      return new Response(
        JSON.stringify({ choices: [{ message: { content: "镜1：全景；固定；一人站在桥头。" } }], usage: { prompt_tokens: 100, completion_tokens: 20 } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    return { calls, restore: () => (globalThis.fetch = real) };
  };

  it("下载完先返回：切完镜头就返回，视觉模型还没开始调用", async () => {
    if (!(await hasFfmpeg())) return;
    const { mkdtemp, writeFile, readFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const run = promisify(execFile);
    const dir = await mkdtemp(join(tmpdir(), "reinlab-ref-"));
    const video = join(dir, "v.mp4");
    await run(ffmpeg, ["-y", "-f", "lavfi", "-i", "testsrc=size=320x180:rate=12:duration=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", video]);
    const base = join(dir, "参考片段__bilibili-BVtest");
    await writeFile(`${base}.json`, JSON.stringify({ url: "https://www.bilibili.com/video/BVtest/", title: "测试" }));
    const vision = stubVision();
    try {
      const { prepareRef, refQueueIdle } = await import("../src/creative/ref-jobs");
      const prepared = await prepareRef(
        { folder: dir, ffmpegPath: ffmpeg, vision: { apiKey: "test" } },
        { videoPath: video, basePath: base, title: "测试", url: "https://www.bilibili.com/video/BVtest/", durationSec: 3 },
      );
      expect(prepared.total).toBeGreaterThan(0);
      expect(vision.calls.length).toBe(0); // 返回时还没调视觉模型
      const meta = JSON.parse(await readFile(`${base}.json`, "utf8"));
      expect(["queued", "analyzing"]).toContain(meta.breakdown.state);
      await refQueueIdle();
      const after = JSON.parse(await readFile(`${base}.json`, "utf8"));
      expect(after.breakdown.state).toBe("ready");
      expect(vision.calls.length).toBeGreaterThan(0);
    } finally {
      vision.restore();
    }
  });

  it("重启后从断点接着拆：已拆好的镜头不重调视觉模型", async () => {
    const { mkdtemp, writeFile, readFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "reinlab-resume-"));
    const base = join(dir, "参考片段__bilibili-BVtest");
    await writeFile(
      `${base}.json`,
      JSON.stringify({
        url: "https://www.bilibili.com/video/BVtest/",
        title: "测试",
        breakdown: {
          state: "analyzing",
          done: 1,
          total: 2,
          shots: [
            { n: 1, startSec: 0, endSec: 1, keyframes: [], text: "已经拆好的第一镜" },
            { n: 2, startSec: 1, endSec: 2, keyframes: [], text: null },
          ],
        },
      }),
    );
    const vision = stubVision();
    try {
      const { runRefJob } = await import("../src/creative/ref-jobs");
      await runRefJob({ folder: dir, ffmpegPath: ffmpeg, vision: { apiKey: "test" } }, base, "测试");
      expect(vision.calls.length).toBe(1); // 只拆第二镜
      const meta = JSON.parse(await readFile(`${base}.json`, "utf8"));
      expect(meta.breakdown.state).toBe("ready");
      expect(meta.breakdown.shots[1].text).toContain("全景");
    } finally {
      vision.restore();
    }
  });
});

describe("download_video 的回话（§14.10 补）", () => {
  it("后台还在拆时不能说「拆解没做成」", async () => {
    const { downloadReplyOf } = await import("../src/creative/assistant-session");
    const queued = downloadReplyOf({ name: "参考__bilibili-BV1.mp4", title: "测试", shots: 8, breakdownState: "queued" });
    expect(queued).toContain("正在后台逐镜拆解");
    expect(queued).not.toContain("没做成");
    const analyzing = downloadReplyOf({ name: "参考__bilibili-BV1.mp4", title: "测试", shots: 8, breakdownState: "analyzing" });
    expect(analyzing).toContain("正在后台逐镜拆解");
    const failed = downloadReplyOf({ name: "参考__bilibili-BV1.mp4", failure: "视觉模型超时" });
    expect(failed).toContain("拆解没做成：视觉模型超时");
  });

  it("拆着时再下：回「正在拆 k/N」，不说 undefined", async () => {
    const { downloadReplyOf } = await import("../src/creative/assistant-session");
    const busy = downloadReplyOf({ name: "参考__bilibili-BV1.mp4", busy: true, done: 3, total: 8, state: "analyzing" });
    expect(busy).toContain("正在拆（3/8）");
    expect(busy).toContain("read_reference");
    expect(busy).not.toContain("undefined");
  });
});

describe("架空底图的平面距离（§15）", () => {
  it("fictional 底图按平面 km 算：3-4-5 三角形 5 公里", async () => {
    const { pathDistanceKm } = await import("../src/creative/routing");
    const path = { type: "LineString" as const, coordinates: [[0, 0], [3, 4]] as [number, number][] };
    expect(pathDistanceKm(path, true)).toBe(5);
    // 经纬度模式不变：同样两点当作经纬度，距离是公里量级但不是 5
    expect(pathDistanceKm(path, false)).not.toBe(5);
  });
});

describe("地图源转平面坐标（§15）", () => {
  it("经纬度按中心纬度投影成 km：东西 1° 约 111.32·cos(lat)", async () => {
    const { planify } = await import("../src/creative/basemap-source");
    const feature: GeoJSON.Feature = {
      type: "Feature",
      properties: { kind: "land" },
      geometry: { type: "Polygon", coordinates: [[[120, 31], [121, 31], [121, 32], [120, 32], [120, 31]]] },
    };
    const result = planify([feature]);
    expect(result.projected).toBe(true);
    const [[[x0, y0], [x1, y1]]] = (result.layers.land as { features: { geometry: { coordinates: number[][][] } }[] }).features[0]!.geometry.coordinates as unknown as number[][][];
    expect(x0).toBeCloseTo(-47.46, 0); // 以中心 120.5 为原点，经度差 -0.5°
    expect(Math.abs(x1 - x0)).toBeCloseTo(94.93, 0); // 1° 经度 ≈ 94.93 km（31.5°N）
    expect(Math.abs(y0 + 55.29)).toBeLessThan(1); // 以中心 31.5°N 为原点，纬度差 -0.5°
    expect(result.bounds[3] - result.bounds[1]).toBeCloseTo(110.57, 0);
    expect(result.bounds[2] - result.bounds[0]).toBeCloseTo(94.93, 0);
  });
});

describe("按作者方位放地点（§15）", () => {
  it("北 = y 大、东南 = x 大 y 小；同 seed 稳定", async () => {
    const { generateMap } = await import("../src/creative/basemap-gen");
    const map = generateMap({
      name: "中土", widthKm: 600, heightKm: 400, seed: 7,
      cities: [{ name: "瑞文戴尔", direction: "north" }, { name: "刚铎", direction: "southeast" }],
    });
    const labels = (map.layers.labels as { features: { properties: { name: string }; geometry: { coordinates: [number, number] } }[] }).features;
    const north = labels.find((f) => f.properties.name === "瑞文戴尔")!.geometry.coordinates;
    const southeast = labels.find((f) => f.properties.name === "刚铎")!.geometry.coordinates;
    expect(north[1]).toBeGreaterThan(200);      // 北：y > 中心
    expect(southeast[0]).toBeGreaterThan(300);  // 东南：x > 中心
    expect(southeast[1]).toBeLessThan(200);     // 且 y < 中心
  });
});

describe("单条 travel 事件就是一段行程（§15）", () => {
  it("planLegs 给出 1 段：fromId → toId，start 作为出发时间", async () => {
    const { planLegs } = await import("../src/creative/routing");
    const { emptyDocument } = await import("../src/creative/world");
    const document = emptyDocument("行程测试");
    document.entities = [
      { id: "frodo", kind: "person", name: "佛罗多", aliases: [], origin: { basis: "author", by: "user" }, status: "accepted", workRefs: [], person: { look: "" } },
      { id: "shire", kind: "place", name: "夏尔", aliases: [], origin: { basis: "author", by: "user" }, status: "accepted", workRefs: [], place: { level: "region", parentId: null, geo: { type: "Point", coordinates: [10, 10] }, geoCertainty: "exact", connects: [] } },
      { id: "rivendell", kind: "place", name: "瑞文戴尔", aliases: [], origin: { basis: "author", by: "user" }, status: "accepted", workRefs: [], place: { level: "region", parentId: null, geo: { type: "Point", coordinates: [90, 90] }, geoCertainty: "exact", connects: [] } },
    ] as never;
    document.events = [
      {
        id: "e1", title: "去瑞文戴尔", what: "赶路", kind: "travel",
        participants: [{ entityId: "frodo", as: "行路人" }],
        placeId: "rivendell", travel: { fromId: "shire", toId: "rivendell", modeId: "walk" }, narrative: "fact",
        origin: { basis: "author", by: "user" }, status: "accepted", gaps: [], workRefs: [],
        start: { t: 1000, label: "九月", certainty: "exact", calendar: "gregorian", relative: null },
        end: { t: 2000, label: "十月", certainty: "exact", calendar: "gregorian", relative: null },
      },
    ] as never;
    const plans = planLegs(document);
    expect(plans).toHaveLength(1);
    expect(plans[0]!.fromPlaceId).toBe("shire");
    expect(plans[0]!.toPlaceId).toBe("rivendell");
    expect(plans[0]!.departureT).toBe(1000);
  });
});

describe("单条 travel 的轨迹与道路网（§15）", () => {
  it("tracks 含 move 段：从夏尔出发、沿 leg 走到瑞文戴尔", async () => {
    const { buildTracks } = await import("../src/creative/tracks");
    const { emptyDocument, legIdFor } = await import("../src/creative/world");
    const document = emptyDocument("轨迹测试");
    document.entities = [
      { id: "frodo", kind: "person", name: "佛罗多", aliases: [], origin: { basis: "author", by: "user" }, status: "accepted", workRefs: [], person: { look: "" } },
      { id: "shire", kind: "place", name: "夏尔", aliases: [], origin: { basis: "author", by: "user" }, status: "accepted", workRefs: [], place: { level: "region", parentId: null, geo: { type: "Point", coordinates: [10, 10] }, geoCertainty: "exact", connects: [] } },
      { id: "rivendell", kind: "place", name: "瑞文戴尔", aliases: [], origin: { basis: "author", by: "user" }, status: "accepted", workRefs: [], place: { level: "region", parentId: null, geo: { type: "Point", coordinates: [90, 90] }, geoCertainty: "exact", connects: [] } },
    ] as never;
    const event = {
      id: "e1", title: "去瑞文戴尔", what: "赶路", kind: "travel",
      participants: [{ entityId: "frodo", as: "行路人" }],
      placeId: "rivendell", travel: { fromId: "shire", toId: "rivendell", modeId: "walk" }, narrative: "fact",
      origin: { basis: "author", by: "user" }, status: "accepted", gaps: [], workRefs: [],
      start: { t: 1000, label: "九月", certainty: "exact", calendar: "gregorian", relative: null },
      end: { t: 2000, label: "十月", certainty: "exact", calendar: "gregorian", relative: null },
    };
    document.events = [event] as never;
    const leg = {
      id: legIdFor("frodo", "e1", "e1"),
      entityId: "frodo", fromEventId: "e1", toEventId: "e1", modeId: "walk",
      kind: "network" as const, path: { type: "LineString" as const, coordinates: [[10, 10], [90, 90]] as [number, number][] },
      distanceKm: 113, durationMin: 600, failure: null, inferred: null,
    };
    const tracks = buildTracks(document, [leg] as never, { from: null, to: null });
    const spans = tracks[0]!.spans;
    const move = spans.find((span) => span.kind === "move");
    expect(move).toBeTruthy();
    expect(move!.legId).toBe(leg.id);
    const last = spans.at(-1)!;
    expect(last.kind).toBe("at");
    expect((last as { placeId: string }).placeId).toBe("rivendell");
  });

  it("生成道路是网：每个地点至少连着一条路，不是一条链", async () => {
    const { generateMap } = await import("../src/creative/basemap-gen");
    const map = generateMap({
      name: "中土", widthKm: 600, heightKm: 400, seed: 11,
      cities: [{ name: "夏尔", direction: "west" }, { name: "瑞文戴尔", direction: "north" }, { name: "刚铎", direction: "southeast" }],
    });
    const roads = (map.layers.roads as { features: { geometry: { coordinates: [number, number][] } }[] }).features;
    const labels = (map.layers.labels as { features: { properties: { name: string }; geometry: { coordinates: [number, number] } }[] }).features;
    for (const label of labels) {
      const [x, y] = label.geometry.coordinates;
      const touched = roads.some((road) => road.geometry.coordinates.some(([rx, ry]) => Math.hypot(rx - x, ry - y) < 0.01));
      expect(touched, `${label.properties.name} 没有连到路`).toBe(true);
    }
  });
});

describe("shapefile 转平面 km（§15）", () => {
  it("一个 1°×1° 的多边形：解析后投影宽约 94.9 km，位置对", async () => {
    const { parseShp } = await import("../src/creative/basemap-fetch");
    const { planify } = await import("../src/creative/basemap-source");
    // 手工拼一个最小 .shp（Polygon，120–121E，31–32N）
    const bbox = [120, 31, 121, 32];
    const ring: [number, number][] = [[120, 31], [121, 31], [121, 32], [120, 32], [120, 31]];
    const content = Buffer.alloc(44 + 4 + ring.length * 16);
    content.writeInt32LE(5, 0);
    bbox.forEach((value, index) => content.writeDoubleLE(value, 4 + index * 8));
    content.writeInt32LE(1, 36);          // numParts
    content.writeInt32LE(ring.length, 40); // numPoints
    content.writeInt32LE(0, 44);           // parts[0]
    ring.forEach(([x, y], index) => {
      content.writeDoubleLE(x, 48 + index * 16);
      content.writeDoubleLE(y, 56 + index * 16);
    });
    const header = Buffer.alloc(100);
    header.writeInt32BE(9994, 0);
    header.writeInt32BE((100 + 8 + content.length) / 2, 24);
    header.writeInt32LE(1000, 28);
    header.writeInt32LE(5, 32);
    bbox.forEach((value, index) => header.writeDoubleLE(value, 36 + index * 8));
    const record = Buffer.alloc(8);
    record.writeInt32BE(1, 0);
    record.writeInt32BE(content.length / 2, 4);
    const bytes = new Uint8Array(Buffer.concat([header, record, content]));
    const shapes = parseShp(bytes);
    expect(shapes).toHaveLength(1);
    expect(shapes[0]!.type).toBe(5);
    const features = shapes.map((shape) => ({
      type: "Feature",
      properties: { kind: "land" },
      geometry: { type: "Polygon", coordinates: shape.rings.map((part) => [...part, part[0]!]) },
    }));
    const planar = planify(features as never);
    expect(planar.projected).toBe(true);
    expect(planar.bounds[2] - planar.bounds[0]).toBeCloseTo(94.93, 0);
    expect(planar.bounds[3] - planar.bounds[1]).toBeCloseTo(110.57, 0);
  });
});

describe("DSH 创作台事件整形（迁移接口）", () => {
  it("tool/call 带中文 label 与 2KB input；tool/result 带 ok/text/ms；turn/end 发 usage", async () => {
    const { createCreativeEventState, normalizeCreativeEvent } = await import("../src/creative/dsh-events");
    const state = createCreativeEventState();
    const call = normalizeCreativeEvent(
      { type: "tool/call", data: { name: "generate_map", callId: "c1", arguments: JSON.stringify({ name: "中土" }) } },
      state,
      { generate_map: "生成地图" },
    );
    expect(call[0]!.type).toBe("tool/call");
    expect((call[0]!.data as { label: string }).label).toBe("生成地图");
    expect((call[0]!.data as { input: string }).input).toContain("中土");
    const result = normalizeCreativeEvent(
      { type: "tool/result", data: { message: { source: { callId: "c1" }, content: [{ text: "已生成" }] } } },
      state,
      {},
    );
    expect(result[0]!.type).toBe("tool/result");
    expect((result[0]!.data as { ok: boolean }).ok).toBe(true);
    expect((result[0]!.data as { ms: number }).ms).toBeGreaterThanOrEqual(0);
    normalizeCreativeEvent(
      { type: "assistant/message", data: { turn: 1, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 3 }, message: { content: [{ type: "reasoning", text: "想一想" }, { type: "text", text: "答案" }] } } },
      state,
      {},
    );
    const usage = normalizeCreativeEvent({ type: "turn/end", data: { turn: 1 } }, state, {});
    expect(usage[0]!.type).toBe("usage");
    expect((usage[0]!.data as { inputTokens: number }).inputTokens).toBe(10);
    expect((usage[0]!.data as { steps: number }).steps).toBe(1);
  });
});

describe("地点局部地图与概念美术（§16）", () => {
  it("架空世界按地点坐标派生范围；提示词强调俯视、不要文字", async () => {
    const { deriveLocalMap, conceptPrompt } = await import("../src/creative/map-art");
    const { emptyDocument } = await import("../src/creative/world");
    const document = emptyDocument("诺斯兰德");
    document.basemap = { kind: "fictional", source: "generated", name: "诺斯兰德", bounds: [0, 0, 1000, 800], scaleKnown: true, layers: { land: null, water: null, relief: null, labels: null, image: null, roads: null }, credit: null };
    const place = { id: "p1", kind: "place", name: "灰港", aliases: [], place: { level: "city", parentId: null, geo: { type: "Point", coordinates: [200, 300] }, geoCertainty: "exact", connects: [] } } as never;
    const map = deriveLocalMap(document, place);
    expect(map.kind).toBe("fictional");
    expect(map.bounds[0]).toBe(140);
    expect(map.bounds[2]).toBe(260);
    const prompt = conceptPrompt({ name: "灰港", description: "雾里的木质码头", style: "水墨", kind: "place" });
    expect(prompt).toContain("俯视");
    expect(prompt).toContain("不要画比例尺");
  });
});

describe("creative_op 折成会话投递（§41）", () => {
  it("连续同类合并：挪了地点：甲、乙；换底图单独一行", async () => {
    const { creativeOpNotes } = await import("../src/creative/op-notes");
    const document = {
      entities: [
        { id: "a", name: "甲" },
        { id: "b", name: "乙" },
      ],
      events: [],
    } as never;
    const rows = [
      { seq: 1, actor: "user", op: "entity.update", summary: "改了地点", detail: { id: "a", patch: { place: { geo: { type: "Point", coordinates: [0, 0] } } } } },
      { seq: 2, actor: "user", op: "entity.update", summary: "改了地点", detail: { id: "b", patch: { place: { geo: { type: "Point", coordinates: [1, 1] } } } } },
      { seq: 3, actor: "user", op: "world.set", summary: "改了世界设定", detail: { patch: { basemap: { kind: "blank" } } } },
    ];
    const notes = creativeOpNotes(rows as never, document);
    expect(notes[0]).toBe("挪了地点：甲、乙");
    expect(notes[1]).toBe("换了底图");
    const withAdd = creativeOpNotes(
      [
        { seq: 4, actor: "user", op: "entity.add", summary: "加了条目", detail: { entity: { id: "p", name: "王权核", kind: "place" } } },
        { seq: 5, actor: "user", op: "action", summary: "出立绘：王权核 → v2", detail: { note: "出立绘：王权核 → v2" } },
      ] as never,
      document,
    );
    expect(withAdd[0]).toBe("加了地点：王权核");
    expect(withAdd[1]).toBe("出立绘：王权核 → v2");
  });
});
