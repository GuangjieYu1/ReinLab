import { afterAll, describe, expect, it } from "vitest";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import type { Entity } from "@reinlab/contracts";
import { kernelFixture } from "../../test/kernel-fixture";
import { createApp } from "../api/app";
import { PREFLIGHT_RULE_VERSION } from "../sensing/preflight";
import { configureArchiveStore } from "../swarm/archive";
import { validateSwarmContract } from "../swarm/contract";
import { settleAndFreeze } from "../swarm/delivery";
import { SwarmDriver } from "../swarm/driver";
import { SwarmService } from "../swarm/service";
import {
  buildLoreResearchContract,
  buildPlaceScoutContract,
} from "./swarm-bridge";

const samplePlace = (overrides: Partial<Entity> = {}): Entity => ({
  id: overrides.id ?? randomUUID(),
  kind: "place",
  name: overrides.name ?? "龙的时代展厅",
  aliases: [],
  summary: overrides.summary ?? "西翼二层展厅，含中生代海生爬行动物化石骨架与二层挑空玻璃走廊",
  origin: { kind: "author", at: "2026-12-18T00:00:00Z" },
  status: "accepted",
  workRefs: [],
  place: {
    level: "room",
    parentId: null,
    geo: null,
    geoCertainty: "unlocated",
    connects: [],
    room: null,
    refs: [],
    ...(overrides.place ?? {}),
  },
});

const tempDirs: string[] = [];

afterAll(async () => {
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Creative Swarm v2 · contracts & Phase B writeback", () => {
  it("构造的 creative.place_scout (discovery/supplement) 与 creative.lore_research (discovery/audit) 全部通过底座 validateSwarmContract", () => {
    const parent = samplePlace({ id: "p-museum", name: "天津国家海洋博物馆", place: { level: "building", parentId: null, geo: null, geoCertainty: "unlocated", connects: [] } });
    const dragon = samplePlace({
      id: "p-dragon",
      name: "龙的时代展厅",
      place: {
        level: "room",
        parentId: "p-museum",
        geo: null,
        geoCertainty: "unlocated",
        connects: [],
        room: { outline: [[-10, -7], [10, -7], [10, 7], [-10, 7]], height: 6.5, origin: null, heading: 0 },
      },
    });
    const discovery = samplePlace({ id: "p-discovery", name: "发现之旅展厅", place: { level: "room", parentId: "p-museum", geo: null, geoCertainty: "unlocated", connects: [] } });

    const c1 = buildPlaceScoutContract({
      worldTitle: "天津国家海洋博物馆宣传片",
      allPlaces: [parent, dragon, discovery],
      selectedPlaces: [dragon],
      mode: "discovery",
      includeVideo: true,
    });
    expect(validateSwarmContract(c1)).toEqual(c1);
    expect(c1.targets?.[0]?.targetId).toBe("p-dragon");
    expect(c1.targets?.[0]?.context).toMatchObject({
      parentPlaceName: "天津国家海洋博物馆",
      spaceType: "indoor",
      existingRoom: { spanM: 20, depthM: 14, heightM: 6.5 },
      siblingPlaceNames: ["天津国家海洋博物馆", "发现之旅展厅"],
    });
    const imgReq = c1.assetRequirements.find((r) => r.kind === "high_res_image");
    const vidReq = c1.assetRequirements.find((r) => r.kind === "captioned_video");
    const geoReq = c1.assetRequirements.find((r) => r.kind === "geo_point");
    expect(imgReq).toMatchObject({ minWidth: 1080, maxCount: 16, maxAspectRatio: 2.4 });
    expect(vidReq).toMatchObject({ requireCaptions: false });
    expect(vidReq?.language).toBeUndefined();
    expect(geoReq).toBeTruthy();

    const c2 = buildPlaceScoutContract({
      worldTitle: "天津国家海洋博物馆宣传片",
      allPlaces: [parent, dragon, discovery],
      selectedPlaces: [dragon],
      mode: "supplement",
      missingAngles: ["mezzanine_overlook", "wide_panorama"],
    });
    expect(validateSwarmContract(c2)).toEqual(c2);
    expect(c2.mode).toBe("supplement");
    expect(c2.targets?.[0]?.context).toMatchObject({
      missingAngles: ["mezzanine_overlook", "wide_panorama"],
    });

    const loreDiscovery = buildLoreResearchContract({
      worldTitle: "天津国家海洋博物馆宣传片",
      mode: "discovery",
      era: "当代",
      region: "天津滨海",
      targets: [{ targetId: "person-linxi", label: "林汐" }],
    });
    expect(validateSwarmContract(loreDiscovery)).toEqual(loreDiscovery);
    expect(loreDiscovery.assetRequirements.some((r) => r.kind === "high_res_image" && r.minWidth === 800)).toBe(true);

    const loreAudit = buildLoreResearchContract({
      worldTitle: "天津国家海洋博物馆宣传片",
      mode: "audit",
      targets: [
        {
          targetId: "p-discovery",
          label: "发现之旅展厅",
          draftClaims: ["发现之旅展厅中央陈列着霸王龙骨架"],
        },
      ],
    });
    expect(validateSwarmContract(loreAudit)).toEqual(loreAudit);
    expect(loreAudit.mode).toBe("audit");
  });

  it("实机端到端：creative.place_scout 派发 → Evidence Pack 本机图片流回写 refs/room/geo（零二次外网 + sha256 去重）+ lore_research 消费", async () => {
    const f = await kernelFixture();
    const archiveHome = await mkdtemp(join(tmpdir(), "creative-swarm-archive-"));
    const assetsHome = await mkdtemp(join(tmpdir(), "creative-swarm-assets-"));
    tempDirs.push(archiveHome, assetsHome);
    const prevAssets = process.env.REINLAB_CREATIVE_ASSETS;
    process.env.REINLAB_CREATIVE_ASSETS = assetsHome;

    try {
      configureArchiveStore({ database: f.db, kernelHome: archiveHome });
      const stubKernel = {
        submit: async () => ({ runId: randomUUID() }),
        resume: async () => undefined,
        isLive: () => false,
      };
      const swarm = new SwarmService({ db: f.db, kernel: stubKernel as never });
      const driver = new SwarmDriver({
        db: f.db,
        listAccounts: () => [f.account],
        onExecuteAction: (action) => swarm.executeDriverAction(action),
        isLive: () => false,
        onActionFailed: (action, error, kind) => swarm.onDriverActionFailed(action, error, kind),
      });

      const app = await createApp({
        pool: f.pool,
        auth: { issuer: "https://creative-swarm.fixture/auth/v1", secret: randomBytes(48) },
        kernel: stubKernel as never,
        swarm,
        swarmDriver: driver,
      });
      const cookie = await f.sessionCookie();
      const jsonHeaders = {
        Cookie: cookie,
        Origin: "http://localhost",
        "X-ReinLab-CSRF": "1",
        "Content-Type": "application/json",
      };

      // 1) 创建创作档案 + 地点（龙的时代展厅 + 隔壁发现之旅展厅 + 人物林汐），预置已有 blenderScene 验证不被破坏
      const dossierId = randomUUID();
      await f.admin.query(
        "insert into dossier(id,account_id,bench,title,workspace_path) values($1::uuid,$2::uuid,'creative',$3,$4)",
        [dossierId, f.account, "天津国家海洋博物馆宣传片", `/data/dossiers/${dossierId}`],
      );

      const loadRes = await app.request(`/v1/creative/worlds/${dossierId}`, { headers: { Cookie: cookie } });
      expect(loadRes.status).toBe(200);
      const rev0 = ((await loadRes.json()) as { world: { revision: number } }).world.revision;

      const opsRes = await app.request(`/v1/creative/worlds/${dossierId}/ops`, {
        method: "POST",
        headers: { ...jsonHeaders, "Idempotency-Key": `seed-${randomUUID()}` },
        body: JSON.stringify({
          baseRevision: rev0,
          ops: [
            { op: "entity.add", entity: { kind: "place", name: "龙的时代展厅", aliases: [], summary: "西翼二层展厅" } },
            { op: "entity.add", entity: { kind: "place", name: "发现之旅展厅", aliases: [], summary: "东翼展厅" } },
            { op: "entity.add", entity: { kind: "person", name: "林汐", aliases: [], summary: "博物馆导览摄影师" } },
          ],
        }),
      });
      expect(opsRes.status).toBe(200);
      const snapAfterSeed = await (
        await app.request(`/v1/creative/worlds/${dossierId}`, { headers: { Cookie: cookie } })
      ).json() as { entities: Entity[] };
      const dragonPlace = snapAfterSeed.entities.find((e) => e.name === "龙的时代展厅")!;
      const linxi = snapAfterSeed.entities.find((e) => e.name === "林汐")!;
      expect(dragonPlace).toBeTruthy();
      expect(linxi).toBeTruthy();

      // 给龙的时代展厅挂一个已存在的 blenderScene 元数据，验证回写绝不破坏它
      await f.db.withAccount(f.account, async (client) => {
        const row = (await client.query("select document from creative_world where account_id=$1 and dossier_id=$2", [f.account, dossierId])).rows[0];
        const doc = row.document as { entities: Entity[] };
        const p = doc.entities.find((e) => e.id === dragonPlace.id)!;
        p.place!.blenderScene = {
          version: 5,
          blendFileId: "0".repeat(40),
          previewGlbFileId: "1".repeat(40),
          checkFileId: "2".repeat(40),
          sourcePolyCount: 100000,
          previewPolyCount: 40000,
          previewBytes: 1024000,
          bounds: { min: [-12, 0, -8], max: [12, 7.5, 8] },
          engine: "BLENDER_EEVEE",
          createdAt: "2026-12-17T00:00:00Z",
        };
        await client.query("update creative_world set document=$1 where account_id=$2 and dossier_id=$3", [JSON.stringify(doc), f.account, dossierId]);
      });

      // 2) 通过创作台 Phase B 接口派发 creative.place_scout（底层走 fromBench: "creative" 的 Swarm v2 委托）
      const dispatchRes = await app.request(`/v1/creative/worlds/${dossierId}/swarm/place-scout`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          mode: "discovery",
          placeIds: [dragonPlace.id],
          query: "天津国家海洋博物馆",
          includeVideo: true,
          maxCny: 3,
        }),
      });
      expect(dispatchRes.status).toBe(201);
      const dispatched = (await dispatchRes.json()) as {
        delegationId: string;
        researchDossierId: string;
        runId: string;
        scenario: string;
        mode: string;
      };
      expect(dispatched.scenario).toBe("creative.place_scout");
      expect(dispatched.mode).toBe("discovery");

      // 验证委托列表能只读查到该 creative Swarm v2 委托
      const listRes = await app.request(`/v1/creative/worlds/${dossierId}/swarm/delegations`, {
        headers: { Cookie: cookie },
      });
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as { items: Array<{ delegationId: string; scenario: string }> };
      expect(listBody.items.some((x) => x.delegationId === dispatched.delegationId && x.scenario === "creative.place_scout")).toBe(true);

      // 3) 写入真实 1280×720 JPEG + geo_point + captioned_video 探针产物，走真实 settleAndFreeze + archive 发布 Evidence Pack
      const img1Buf = await sharp({
        create: { width: 1280, height: 720, channels: 3, background: { r: 22, g: 58, b: 108 } },
      }).jpeg({ quality: 88 }).toBuffer();
      const img2Buf = await sharp({
        create: { width: 1280, height: 720, channels: 3, background: { r: 42, g: 82, b: 122 } },
      }).jpeg({ quality: 88 }).toBuffer();
      const img1Sha = createHash("sha256").update(img1Buf).digest("hex");
      const img2Sha = createHash("sha256").update(img2Buf).digest("hex");
      const geoPayload = Buffer.from(JSON.stringify({ wgs84: [117.8104, 39.1319], precision: "poi", provider: "amap" }));
      const vidMeta = Buffer.from(JSON.stringify({ title: "海博馆龙的时代一镜到底", durationSec: 42 }));
      const geoSha = createHash("sha256").update(geoPayload).digest("hex");
      const vidSha = createHash("sha256").update(vidMeta).digest("hex");

      const runId = dispatched.runId;
      const writeBlob = async (name: string, buf: Buffer) => {
        const key = `probes/${name}`;
        const dir = join(archiveHome, "swarm-data", f.account.toLowerCase(), "active", runId, "probes");
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, name), buf);
        return key;
      };
      const img1Key = await writeBlob("img1.jpg", img1Buf);
      const img2Key = await writeBlob("img2.jpg", img2Buf);
      const geoKey = await writeBlob("geo.json", geoPayload);
      const vidKey = await writeBlob("vid.json", vidMeta);

      const probeImg1 = randomUUID();
      const probeImg2 = randomUUID();
      const probeGeo = randomUUID();
      const probeVid = randomUUID();

      await f.db.withAccount(f.account, async (client) => {
        const insertProbe = async (
          id: string,
          reqId: string,
          url: string,
          measurements: Record<string, unknown>,
        ) => {
          const receiptId = `rcpt-${id.slice(0, 12)}`;
          await client.query(
            `insert into swarm_receipt(account_id,run_id,id,member,op,normalized_key,details,observed_at)
             values($1::uuid,$2::uuid,$3,'lead','probe',$4,$5::jsonb,now())`,
            [f.account, runId, receiptId, url, JSON.stringify({ finalUrl: url })],
          );
          await client.query(
            `insert into swarm_probe(id,account_id,run_id,receipt_id,target_key,requirement_id,rule_version,passed,reason,measurements,observed_at)
             values($1::uuid,$2::uuid,$3::uuid,$4,$5,$6,$7,true,'ok',$8::jsonb,now())`,
            [id, f.account, runId, receiptId, "__global__", reqId, PREFLIGHT_RULE_VERSION, JSON.stringify({ sourceUrl: url, finalUrl: url, ...measurements })],
          );
        };
        await insertProbe(probeImg1, "clean_photos", "https://sns-webpic-qc.xhscdn.com/hotlink-protected-1.jpg", {
          kind: "high_res_image",
          width: 1280,
          height: 720,
          mimeType: "image/jpeg",
          files: { primary: { storageKey: img1Key, mimeType: "image/jpeg", hash: img1Sha, bytes: img1Buf.length } },
        });
        await insertProbe(probeImg2, "clean_photos", "https://sns-webpic-qc.xhscdn.com/hotlink-protected-2.jpg", {
          kind: "high_res_image",
          width: 1280,
          height: 720,
          mimeType: "image/jpeg",
          files: { primary: { storageKey: img2Key, mimeType: "image/jpeg", hash: img2Sha, bytes: img2Buf.length } },
        });
        await insertProbe(probeGeo, "venue_geo", "https://restapi.amap.com/v3/place/text?id=B0FFK6A", {
          kind: "geo_point",
          wgs84: [117.8104, 39.1319],
          poiId: "B0FFK6A",
          poiName: "国家海洋博物馆",
          precision: "poi",
          provider: "amap",
          files: { primary: { storageKey: geoKey, mimeType: "application/json", hash: geoSha, bytes: geoPayload.length } },
        });
        await insertProbe(probeVid, "walkthrough_video", "https://www.bilibili.com/video/BV1testMuseum", {
          kind: "captioned_video",
          requireCaptions: false,
          files: {
            primary: { storageKey: vidKey, mimeType: "application/json", hash: vidSha, bytes: vidMeta.length },
            sidecars: { meta: { storageKey: vidKey, mimeType: "application/json", hash: vidSha, bytes: vidMeta.length } },
          },
        });
      });

      const submitted = await swarm.submitResearch(f.account, runId, {
        kind: "claim",
        submissionId: `creative-scout-sub-${randomUUID()}`,
        member: "lead",
        targetId: dragonPlace.id,
        dimensionIds: ["multi_angle_visuals", "architectural_scale", "location_geo"],
        claim: { text: "龙的时代展厅为 24m × 16m × 7.5m 带二层挑空玻璃连廊展厅", basis: "checked_fact" },
        evidence: [
          {
            source: { kind: "web", title: "龙的时代全景实拍", ref: "probe:dragon-img1" },
            locator: { section: "image", quote: "1280x720 clean_photo" },
            access: "full_text",
            how: "机械探针归档",
            probeId: probeImg1,
          },
          {
            source: { kind: "web", title: "二层挑空俯拍实景", ref: "probe:dragon-img2" },
            locator: { section: "image", quote: "1280x720 mezzanine" },
            access: "full_text",
            how: "机械探针归档",
            probeId: probeImg2,
          },
          {
            source: { kind: "web", title: "高德 POI 定位", ref: "probe:dragon-geo" },
            locator: { section: "B0FFK6A", quote: "国家海洋博物馆 117.8104,39.1319" },
            access: "full_text",
            how: "高德 POI 探针",
            probeId: probeGeo,
          },
          {
            source: { kind: "web", title: "B站逛展视频", ref: "probe:dragon-vid" },
            locator: { section: "video", quote: "durationSec=42" },
            access: "full_text",
            how: "视频元数据探针",
            probeId: probeVid,
          },
        ],
      });
      const [evImg1, evImg2, , evVid] = submitted.evidenceIds;
      const claimId = submitted.claimIds[0]!;

      const deliverRes = await swarm.deliverContractResult(f.account, runId, {
        data: {
          summary: "龙的时代展厅为 24m × 16m × 7.5m 带二层挑空玻璃连廊展厅",
          places: [
            {
              placeId: dragonPlace.id,
              spaceType: "indoor",
              geo: { lng: 117.8104, lat: 39.1319, headingDeg: 18, poiName: "国家海洋博物馆", precision: "poi" },
              scale: {
                spanXM: 24,
                spanZM: 16,
                ceilingHM: 7.5,
                hasMezzanine: true,
                asymmetryNotes: "北侧二层挑空玻璃连廊，中央斜置 26° 主展岛",
                confidence: "measured",
              },
              landmarks: [{ name: "中生代海生爬行动物悬吊骨架群", positionHint: "中庭斜置展岛上方" }],
              excludedLookalikes: ["发现之旅展厅非洲草原标本"],
              lightingAndMaterials: { lighting: "暗场冷蓝主光+展台暖白射灯", palette: ["#0b1a2e", "#d6e2f0"], surfaceNotes: "深灰石材地面与弧形铝板吊顶" },
              media: [
                {
                  evidenceId: evImg1!,
                  role: "panorama",
                  angle: "一层入口广角全景",
                  lighting: "暗场蓝调+暖白射灯",
                  caption: "龙的时代一层广角全景锚点",
                  architectureNotes: "东西跨度约 24m，右侧可见二层玻璃挑空连廊",
                  belongsConfidence: 0.96,
                },
                {
                  evidenceId: evImg2!,
                  role: "mezzanine",
                  angle: "二层玻璃挑空俯拍",
                  caption: "二层挑空连廊视角",
                  belongsConfidence: 0.92,
                },
                {
                  evidenceId: evVid!,
                  role: "walkthrough_video",
                  caption: "一镜到底逛展视频",
                  belongsConfidence: 0.95,
                },
              ],
            },
          ],
        },
        bindings: [
          { pointer: "/summary", from: "claim.text", targetId: dragonPlace.id, claimId, claimVersion: 1 },
          { pointer: "/places/0", from: "record", targetId: dragonPlace.id, claimId, claimVersion: 1 },
        ],
      });
      expect(deliverRes.accepted).toBe(true);
      expect(deliverRes.schemaErrors).toEqual([]);

      const frozen = await f.db.withAccount(f.account, (client) =>
        settleAndFreeze(client, { account: f.account, runId }, "answered"),
      );
      expect(frozen).toBeTruthy();
      expect(await driver.scanAccount(f.account)).toBeGreaterThanOrEqual(1);

      // 确认 HTTP Evidence Pack 流端点可正常流式读取本机图片原件 + sha256 etag
      const packManifestRes = await app.request(`/v1/swarm/runs/${runId}/evidence-packs/${frozen!.version}`, {
        headers: { Cookie: cookie },
      });
      expect(packManifestRes.status).toBe(200);
      const packManifest = (await packManifestRes.json()) as { items: Array<{ itemId: string; kind: string; sha256: string; downloadUrl: string }> };
      const imgPackItem = packManifest.items.find((it) => it.kind === "high_res_image")!;
      expect(imgPackItem).toBeTruthy();
      const streamRes = await app.request(imgPackItem.downloadUrl, { headers: { Cookie: cookie } });
      expect(streamRes.status).toBe(200);
      expect(streamRes.headers.get("etag")).toBe(`"${imgPackItem.sha256}"`);

      // 4) 消费 ContractResult.data + Evidence Pack 本机图片流回写创作台（注意图床 URL 是假域名，若二次走外网必然报错！）
      const applyRes = await app.request(`/v1/creative/worlds/${dossierId}/swarm/delegations/${dispatched.delegationId}/apply`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({}),
      });
      expect(applyRes.status).toBe(200);
      const applied = (await applyRes.json()) as {
        imagesImported: number;
        imagesDeduplicated: number;
        roomsUpdated: string[];
        geosUpdated: string[];
        videoUrlsPending: string[];
      };
      expect(applied.imagesImported).toBe(2);
      expect(applied.imagesDeduplicated).toBe(0);
      expect(applied.roomsUpdated).toEqual([dragonPlace.id]);
      expect(applied.geosUpdated).toEqual([dragonPlace.id]);
      expect(applied.videoUrlsPending).toEqual(["https://www.bilibili.com/video/BV1testMuseum"]);

      // 校验世界快照：Entity.place.refs / room / geo 全部精确落库，且已有 blenderScene 完好无损
      const worldAfter = (await (
        await app.request(`/v1/creative/worlds/${dossierId}`, { headers: { Cookie: cookie } })
      ).json()) as { entities: Entity[] };
      const updatedDragon = worldAfter.entities.find((e) => e.id === dragonPlace.id)!;
      expect(updatedDragon.place?.refs).toHaveLength(2);
      expect(updatedDragon.place?.refs?.map((r) => r.sha256).sort()).toEqual([img1Sha, img2Sha].sort());
      expect(updatedDragon.place?.refs?.[0]?.evidenceId).toBeTruthy();
      expect(updatedDragon.place?.geo).toEqual({ type: "Point", coordinates: [117.8104, 39.1319] });
      expect(updatedDragon.place?.geoCertainty).toBe("exact");
      expect(updatedDragon.place?.room?.height).toBe(7.5);
      expect(updatedDragon.place?.room?.outline).toEqual([[-12, -8], [12, -8], [12, 8], [-12, 8]]);
      expect(updatedDragon.place?.blenderScene?.version).toBe(5);

      // 二次调用 apply：按 sha256 严格幂等去重，不再重复入库
      const applyAgainRes = await app.request(`/v1/creative/worlds/${dossierId}/swarm/delegations/${dispatched.delegationId}/apply`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({}),
      });
      expect(applyAgainRes.status).toBe(200);
      const appliedAgain = (await applyAgainRes.json()) as { imagesImported: number; imagesDeduplicated: number };
      expect(appliedAgain.imagesImported).toBe(0);
      expect(appliedAgain.imagesDeduplicated).toBe(2);

      // 5) P1 场景 creative.lore_research（discovery）：派发 → 交付 → 回写 person.look 与参考图
      const loreRes = await app.request(`/v1/creative/worlds/${dossierId}/swarm/lore-research`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          mode: "discovery",
          era: "当代",
          region: "天津滨海",
          entityIds: [linxi.id],
          maxCny: 2,
        }),
      });
      expect(loreRes.status).toBe(201);
      const loreDispatched = (await loreRes.json()) as { delegationId: string; runId: string; scenario: string };
      expect(loreDispatched.scenario).toBe("creative.lore_research");

      const loreSubmitted = await swarm.submitResearch(f.account, loreDispatched.runId, {
        kind: "claim",
        submissionId: `lore-sub-${randomUUID()}`,
        member: "lead",
        targetId: linxi.id,
        dimensionIds: ["costume_silhouette"],
        claim: { text: "林汐着深海蓝防风长风衣、内搭浅灰针织衫与静音软底鞋，适合博物馆暗场跟拍", basis: "checked_fact" },
        evidence: [
          {
            source: { kind: "web", title: "纪录片外景摄影师穿搭参考", ref: "lore:linxi-coat-ref" },
            locator: { section: "style", quote: "深海蓝防风长风衣" },
            access: "full_text",
            how: "网页检索",
          },
        ],
      });
      const loreDeliver = await swarm.deliverContractResult(f.account, loreDispatched.runId, {
        data: {
          summary: "林汐着深海蓝防风长风衣、内搭浅灰针织衫与静音软底鞋，适合博物馆暗场跟拍",
          items: [
            {
              targetId: linxi.id,
              visualSpec: {
                summary: "深海蓝防风长风衣配浅灰高领针织衫与软底黑靴",
                costumeOrPropDetails: ["深海蓝哑光防水面料", "黑色斜挎轻量相机包"],
                forbiddenAnachronisms: ["高反光荧光色外套"],
                refEvidenceIds: [],
              },
            },
          ],
        },
        bindings: [
          {
            pointer: "/summary",
            from: "claim.text",
            targetId: linxi.id,
            claimId: loreSubmitted.claimIds[0]!,
            claimVersion: 1,
          },
          {
            pointer: "/items/0",
            from: "record",
            targetId: linxi.id,
            claimId: loreSubmitted.claimIds[0]!,
            claimVersion: 1,
          },
        ],
      });
      expect(loreDeliver.accepted).toBe(true);
      await f.db.withAccount(f.account, (client) =>
        settleAndFreeze(client, { account: f.account, runId: loreDispatched.runId }, "answered"),
      );
      await driver.scanAccount(f.account);

      const loreApplyRes = await app.request(`/v1/creative/worlds/${dossierId}/swarm/delegations/${loreDispatched.delegationId}/apply`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ applyLook: true }),
      });
      expect(loreApplyRes.status).toBe(200);
      const loreApplied = (await loreApplyRes.json()) as {
        scenario: string;
        looksUpdated: string[];
        items: Array<{ targetId: string; bindings: unknown[] }>;
      };
      expect(loreApplied.scenario).toBe("creative.lore_research");
      expect(loreApplied.looksUpdated).toEqual([linxi.id]);
      expect(loreApplied.items[0]?.bindings.length).toBeGreaterThan(0);

      const worldFinal = (await (
        await app.request(`/v1/creative/worlds/${dossierId}`, { headers: { Cookie: cookie } })
      ).json()) as { entities: Entity[] };
      expect(worldFinal.entities.find((e) => e.id === linxi.id)?.person?.look).toContain("深海蓝防风长风衣");
    } finally {
      if (prevAssets === undefined) delete process.env.REINLAB_CREATIVE_ASSETS;
      else process.env.REINLAB_CREATIVE_ASSETS = prevAssets;
      await f.close();
    }
  }, 60_000);
});
