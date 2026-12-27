import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Automation } from "@reinlab/contracts";
import { createApp } from "../src/api/app";
import { applyMigrations } from "../src/db/migrate";
import { Database } from "../src/db/database";
import { createAutomationWorker, type AutomationWorker } from "../src/automation/worker/worker";
import { CasStore } from "../src/automation/trace/cas";
import {
  fetchPublicFeed,
  resetPublicFeedState,
  type PublicFetchLike,
} from "../src/automation/connectors/public-feeds";
import { nextCronSlot, parseCronUtc, validateCronUtc } from "../src/automation/worker/cron";

const admin = new pg.Pool({
  connectionString:
    process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:55432/reinlab_test",
});
const pool = new pg.Pool({
  connectionString:
    process.env.TEST_DATABASE_URL_APP ??
    "postgres://reinlab_app@127.0.0.1:55432/reinlab_test",
  max: 12,
});
const secret = randomBytes(48);
const issuer = "http://127.0.0.1/reinlab/auth/v1";
const A = randomUUID();
const B = randomUUID();
const C = randomUUID();

let app: Awaited<ReturnType<typeof createApp>>;
let worker: AutomationWorker;
let workerB: AutomationWorker;
let kernelHome = "";
let ta = "";
let tb = "";
let tc = "";
const logs: Record<string, unknown>[] = [];
const fetchCalls: string[] = [];
let currentFetch: PublicFetchLike = async () => {
  throw new Error("UNEXPECTED_FETCH");
};
const fetchDispatcher: PublicFetchLike = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  fetchCalls.push(url);
  return currentFetch(input, init);
};

async function issueSession(account: string): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await admin.query("select reinlab_session_open($1,$2)", [
    account,
    createHash("sha256").update(token).digest("hex"),
  ]);
  return "rl_session=" + token;
}

function headers(cookie = ta, key?: string): Record<string, string> {
  return {
    Cookie: cookie,
    Origin: "http://localhost",
    "X-ReinLab-CSRF": "1",
    "Content-Type": "application/json",
    ...(key ? { "Idempotency-Key": key } : {}),
  };
}

async function parseJson(res: Response): Promise<any> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function expectStatus(res: Response, status: number): Promise<any> {
  const body = await parseJson(res);
  if (res.status !== status)
    throw new Error(
      `expected HTTP ${status}, got ${res.status}: ${typeof body === "string" ? body : JSON.stringify(body)}`,
    );
  return body;
}

async function call(
  method: string,
  pathname: string,
  cookie: string,
  body?: unknown,
  key?: string,
): Promise<any> {
  const res = await app.request(pathname, {
    method,
    headers: headers(cookie, key),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return parseJson(res);
}

async function callStatus(
  method: string,
  pathname: string,
  cookie: string,
  body: unknown,
  status: number,
  key?: string,
): Promise<any> {
  const res = await app.request(pathname, {
    method,
    headers: headers(cookie, key),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return expectStatus(res, status);
}

async function waitJob(
  jobId: string,
  cookie: string,
  expectedStatus = 200,
  ticker: AutomationWorker = worker,
): Promise<any> {
  await ticker.tick();
  const res = await app.request(`/v1/automation/jobs/${jobId}`, {
    headers: { Cookie: cookie },
  });
  const job = await expectStatus(res, expectedStatus);
  if (job.state === "failed")
    throw new Error(
      `job failed: ${JSON.stringify(job.issues)}; logs=${JSON.stringify(logs.slice(-5))}`,
    );
  expect(job.state).toBe("succeeded");
  return job;
}

async function createDossier(cookie: string, bench: string, title: string): Promise<any> {
  return callStatus(
    "POST",
    "/v1/dossiers",
    cookie,
    { bench, title, via: "page" },
    201,
    randomUUID(),
  );
}

function openSkyStates(nowSec: number): unknown[] {
  return [
    ["abc001", "SWR101  ", "Switzerland", nowSec, nowSec, 8.4, 47.1, 3200, false, 250, 90, -12, 1000, 3300, "1001", false, 0],
    ["abc002", "SWR102  ", "Switzerland", nowSec - 15, nowSec - 15, 7.5, 46.5, 2800, false, 210, 45, -3, 1000, 2900, "1002", false, 0],
    ["abc003", "SWR103  ", "Switzerland", nowSec - 20, nowSec - 20, 9.1, 47.6, 0, true, 0, 0, 0, 1000, 400, "1003", false, 0],
    ["stale1", "OLD1    ", "Switzerland", nowSec - 1000, nowSec - 5, 8.0, 47.0, 3000, false, 200, 90, -2, 1000, 3100, "1004", false, 0],
    ["novalid", "NOVALID ", "Switzerland", nowSec, nowSec, null, null, null, false, null, null, null, 1000, null, null, false, 0],
  ];
}

function openSkyResponse(nowSec = Math.floor(Date.now() / 1000)): Response {
  return new Response(
    JSON.stringify({ time: nowSec, states: openSkyStates(nowSec) }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function hnItem(id: number, nowSec: number, sameUrlAs?: number): Response {
  const url =
    sameUrlAs !== undefined
      ? `https://example.com/post/${sameUrlAs}?utm_source=hn`
      : `https://example.com/post/${id}?utm_source=hn&utm_medium=social`;
  return new Response(
    JSON.stringify({
      id,
      type: "story",
      by: `user${id}`,
      time: nowSec - (id - 100),
      title: `AI story ${id}`,
      url,
      score: id - 90,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function arxivResponse(): Response {
  const entry = (id: string, title: string, cat: string, day: string) => `
    <entry>
      <id>http://arxiv.org/abs/${id}</id>
      <title>${title}</title>
      <summary>Summary for ${title}</summary>
      <published>2026-12-${day}T09:00:00Z</published>
      <link href="http://arxiv.org/abs/${id}" rel="alternate" type="text/html"/>
      <category term="${cat}" scheme="http://arxiv.org/schemas/atom"/>
    </entry>`;
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
  <feed xmlns="http://www.w3.org/2005/Atom">
    <title>arXiv Query</title>
    ${entry("2412.00001v1", "Agentic Reasoning at Scale", "cs.AI", "21")}
    ${entry("2412.00002v1", "Scaling Laws for Retrieval", "cs.LG", "20")}
    ${entry("2412.00003v1", "Efficient Multimodal Models", "cs.AI", "19")}
    ${entry("2412.00003v2", "Efficient Multimodal Models", "cs.AI", "19")}
  </feed>`;
  return new Response(xml, {
    status: 200,
    headers: { "content-type": "application/atom+xml; charset=utf-8" },
  });
}

beforeAll(async () => {
  await applyMigrations(admin, path.resolve("infra/supabase/migrations"));
  await admin.query(
    "insert into account(id,display_name) values($1,'AUTO2-A'),($2,'AUTO2-B'),($3,'AUTO2-C')",
    [A, B, C],
  );
  ta = await issueSession(A);
  tb = await issueSession(B);
  tc = await issueSession(C);
  kernelHome = await mkdtemp(join(tmpdir(), "reinlab-automation-b2-"));
  worker = createAutomationWorker({
    db: new Database(pool),
    kernelHome,
    publicFetch: fetchDispatcher,
    logger: (entry) => logs.push(entry),
    pollMs: 60_000,
  });
  workerB = createAutomationWorker({
    db: new Database(pool),
    kernelHome,
    publicFetch: fetchDispatcher,
    logger: (entry) => logs.push(entry),
    pollMs: 60_000,
  });
  app = await createApp({
    pool,
    auth: { issuer, secret },
    kernelHome,
    automation: { kernelHome, wake: () => undefined },
  });
}, 60_000);

afterAll(async () => {
  worker?.stop();
  workerB?.stop();
  await pool.end().catch(() => undefined);
  await admin.end().catch(() => undefined);
  if (kernelHome) await rm(kernelHome, { recursive: true, force: true }).catch(() => undefined);
});

describe("AUTO Batch 2 真实集成", () => {
  it("SYS-000 双账号唯一隔离、真实跨台投影、数据包与只读硬保护", async () => {
    const sysA = await callStatus(
      "POST",
      "/v1/automation/system/ensure",
      ta,
      {},
      200,
      randomUUID(),
    );
    expect(sysA.dossierId).toMatch(/[0-9a-f-]{36}/);
    const sysARepeat = await callStatus(
      "POST",
      "/v1/automation/system/ensure",
      ta,
      {},
      200,
      randomUUID(),
    );
    expect(sysARepeat.dossierId).toBe(sysA.dossierId);
    const sysB = await callStatus(
      "POST",
      "/v1/automation/system/ensure",
      tb,
      {},
      200,
      randomUUID(),
    );
    expect(sysB.dossierId).not.toBe(sysA.dossierId);

    const sysRowsA = (
      await admin.query(
        `select f.kind,f.slug,f.readonly,d.title,d.bench
           from auto_flow f join dossier d on d.account_id=f.account_id and d.id=f.dossier_id
          where f.account_id=$1 and (f.kind='system' or f.slug='sys-000')`,
        [A],
      )
    ).rows;
    expect(sysRowsA).toHaveLength(1);
    expect(sysRowsA[0]).toMatchObject({
      kind: "system",
      slug: "sys-000",
      readonly: true,
      title: "SYS-000 · ReinLab 全平台脉络",
      bench: "automation",
    });
    expect(
      (
        await admin.query(
          `select count(*)::int n from auto_flow where account_id=$1 and kind='system'`,
          [B],
        )
      ).rows[0].n,
    ).toBe(1);

    const sysDetail = await call(
      "GET",
      `/v1/automation/flows/${sysA.dossierId}`,
      ta,
    );
    expect(sysDetail.readonly).toBe(true);
    expect(sysDetail.kind).toBe("system");
    expect(sysDetail.slug).toBe("sys-000");

    // 空窗零活动：只有六个工作台节点，不报错。
    const emptyB = await call(
      "GET",
      "/v1/automation/system/topology?windowSec=900",
      tb,
    );
    expect(emptyB.reset).toBe(false);
    expect(emptyB.graph.nodes.map((n: any) => n.id)).toEqual(
      expect.arrayContaining([
        "bench:research",
        "bench:curriculum",
        "bench:exploration",
        "bench:creative",
        "bench:engineering",
        "bench:automation",
      ]),
    );
    expect(emptyB.graph.edges).toEqual([]);
    expect(emptyB.overlay.mode).toMatchObject({
      mode: "live_sys_topology",
      readonly: true,
    });
    expect(emptyB.overlay.dossierId).toBe(sysB.dossierId);
    expect(emptyB.overlay.schemaVersion).toBe(1);
    expect(typeof emptyB.overlay.mode.cursor).toBe("string");

    // 真实跨台数据：research 档案 + creative 档案 + 自动化档案 + run/swarm/event/delegation/research_case/auto_run。
    const research = await createDossier(ta, "research", "跨台委派源研究档案");
    const creative = await createDossier(ta, "creative", "跨台委派目标创作档案");
    const autoFlowCreated = await callStatus(
      "POST",
      "/v1/automation/flows",
      ta,
      { title: "自动化监测样本" },
      201,
      randomUUID(),
    );
    const autoDossierId = autoFlowCreated.dossierId;
    const runId = randomUUID();
    await admin.query(
      `insert into run(id,account_id,dossier_id,role_id,mode,request_id,state,budget_cny)
       values($1,$2,$3,'research-read','read',$4,'running',1)`,
      [runId, A, research.id, `req-${runId}`],
    );
    await admin.query(
      `insert into swarm_run(account_id,run_id,dossier_id,question,state,round,started_at,created_at,updated_at)
       values($1,$2,$3,'跨台同步问题','running',1,now(),now(),now())`,
      [A, runId, research.id],
    );
    const ev = await admin.query(
      `insert into event(account_id,dossier_id,run_id,kind,action,risk,payload,dedupe_key)
       values($1,$2,$3,'run_event','tool_call','read','{}'::jsonb,$4)
       returning seq`,
      [A, research.id, runId, `evt-${randomUUID()}`],
    );
    const delegationId = randomUUID();
    await admin.query(
      `insert into delegation(id,account_id,from_dossier,from_run,from_bench,to_bench,to_dossier,to_run,request,budget_cny,state,created_at)
       values($1,$2,$3,$4,'research','creative',$5,null,$6::jsonb,0,'running',now())`,
      [
        delegationId,
        A,
        research.id,
        runId,
        creative.id,
        JSON.stringify({ secret: "DO_NOT_LEAK" }),
      ],
    );
    await admin.query(
      `update research_case
          set case_kind='delegation_aggregate', upstream_bench='creative',
              upstream_dossier_id=$3, upstream_title=$4, updated_at=now()
        where account_id=$1 and dossier_id=$2`,
      [A, research.id, creative.id, creative.title],
    );
    const autoRev = (
      await admin.query(
        `select rev,hash from auto_revision where account_id=$1 and dossier_id=$2 order by rev desc limit 1`,
        [A, autoDossierId],
      )
    ).rows[0];
    const autoRunId = randomUUID();
    await admin.query(
      `insert into auto_run(account_id,run_id,dossier_id,run_seq,job_id,mode,version,rev,ir_hash,seed,as_of,state,issues)
       values($1,$2,$3,1,null,'bootstrap',null,1,$4,'seed',$5::timestamptz,'succeeded','[]'::jsonb)`,
      [A, autoRunId, autoDossierId, autoRev.hash, new Date().toISOString()],
    );

    const eventsBefore = (
      await admin.query(`select count(*)::int n from event where account_id=$1`, [A])
    ).rows[0].n;

    const topo = await call("GET", "/v1/automation/system/topology?windowSec=900", ta);
    expect(topo.reset).toBe(false);
    const nodeIds = topo.graph.nodes.map((n: any) => n.id);
    expect(nodeIds).toEqual(
      expect.arrayContaining([
        `dossier:${research.id}`,
        `dossier:${creative.id}`,
        `dossier:${autoDossierId}`,
        `run:${runId}`,
        `swarm_run:${runId}`,
        `auto_run:${autoRunId}`,
      ]),
    );
    const edgeIds = topo.graph.edges.map((e: any) => e.id);
    expect(edgeIds).toEqual(
      expect.arrayContaining([
        `delegation:${delegationId}`,
        `dossier_run:${runId}`,
        `run_swarm:${runId}`,
        `dossier_auto_run:${autoRunId}`,
        `research_case:${research.id}:upstream`,
        `event:${research.id}:tool_call`,
      ]),
    );
    const edgeKinds = new Set(topo.graph.edges.map((e: any) => e.kind));
    for (const kind of ["delegation", "run", "swarm_run", "auto_run", "research_case", "event"])
      expect(edgeKinds.has(kind)).toBe(true);
    expect(topo.overlay.mode.mode).toBe("live_sys_topology");
    expect(topo.overlay.mode.readonly).toBe(true);
    expect(topo.overlay.mode.cursor).toBeTruthy();
    expect(topo.overlay.nodes.find((n: any) => n.id === "bench:research")).toBeTruthy();

    // 真实数据包：委派边、研究档（event/run/delegation）、run（event）与 auto_flow。
    const delegPkts = await call(
      "GET",
      `/v1/automation/system/packets?elementId=${encodeURIComponent(`delegation:${delegationId}`)}`,
      ta,
    );
    expect(delegPkts.items.length).toBeGreaterThanOrEqual(1);
    const delPkt = delegPkts.items.find((p: any) => p.sourceTable === "delegation");
    expect(delPkt).toBeTruthy();
    expect(Automation.Packet.safeParse(delPkt).success).toBe(true);
    expect(delPkt.href).toBe(
      `/?preview=workbench&studio=research&dossier=${research.id}`,
    );
    expect(JSON.stringify(delPkt)).not.toContain("DO_NOT_LEAK");

    const dossierPkts = await call(
      "GET",
      `/v1/automation/system/packets?elementId=${encodeURIComponent(`dossier:${research.id}`)}&limit=100`,
      ta,
    );
    expect(dossierPkts.items.some((p: any) => p.sourceTable === "event" && p.action === "tool_call")).toBe(true);
    expect(dossierPkts.items.some((p: any) => p.sourceTable === "run")).toBe(true);
    expect(dossierPkts.items.some((p: any) => p.sourceTable === "swarm_run")).toBe(true);
    expect(dossierPkts.items.some((p: any) => p.sourceTable === "delegation")).toBe(true);

    const runPkts = await call(
      "GET",
      `/v1/automation/system/packets?elementId=${encodeURIComponent(`run:${runId}`)}`,
      ta,
    );
    expect(runPkts.items.some((p: any) => p.sourceTable === "event" && p.runId === runId)).toBe(true);

    const autoPkts = await call(
      "GET",
      `/v1/automation/system/packets?elementId=${encodeURIComponent(`dossier:${autoDossierId}`)}&limit=50`,
      ta,
    );
    expect(autoPkts.items.some((p: any) => p.sourceTable === "auto_flow")).toBe(true);

    // SYS 投影与数据包读取本身不产生新 event 流量。
    expect(
      (
        await admin.query(`select count(*)::int n from event where account_id=$1`, [A])
      ).rows[0].n,
    ).toBe(eventsBefore);

    const page1 = await call(
      "GET",
      `/v1/automation/system/packets?elementId=${encodeURIComponent(`dossier:${research.id}`)}&limit=2`,
      ta,
    );
    expect(page1.items).toHaveLength(2);
    expect(page1.nextCursor).toBeTruthy();
    const page2 = await call(
      "GET",
      `/v1/automation/system/packets?elementId=${encodeURIComponent(`dossier:${research.id}`)}&limit=2&cursor=${encodeURIComponent(page1.nextCursor)}`,
      ta,
    );
    expect(page2.items.length).toBeGreaterThan(0);
    expect(
      page2.items.every((p: any) => !page1.items.some((q: any) => q.id === p.id)),
    ).toBe(true);

    // 增量 cursor：无变化空增量，新事件产生 upsert，坏游标全刷 reset=true。
    const firstCursor = topo.overlay.mode.cursor;
    const inc1 = await call(
      "GET",
      `/v1/automation/system/topology?windowSec=900&since=${encodeURIComponent(firstCursor)}`,
      ta,
    );
    expect(inc1.reset).toBe(false);
    expect(Array.isArray(inc1.upserts)).toBe(true);
    expect(Array.isArray(inc1.removedIds)).toBe(true);
    await admin.query(
      `insert into event(account_id,dossier_id,run_id,kind,action,payload,dedupe_key)
       values($1,$2,$3,'run_event','tool_call','{}'::jsonb,$4)`,
      [A, research.id, runId, `evt2-${randomUUID()}`],
    );
    const inc2 = await call(
      "GET",
      `/v1/automation/system/topology?windowSec=900&since=${encodeURIComponent(inc1.overlay.mode.cursor)}`,
      ta,
    );
    expect(inc2.reset).toBe(false);
    expect(inc2.upserts.length).toBeGreaterThan(0);
    const bad = await call(
      "GET",
      "/v1/automation/system/topology?windowSec=900&since=not-a-cursor",
      ta,
    );
    expect(bad.reset).toBe(true);

    // 源档案删除后 href 禁跳。
    await admin.query(
      `update dossier set deletion='deleted', deleted_at=now() where account_id=$1 and id=$2`,
      [A, research.id],
    );
    const afterDelete = await call(
      "GET",
      `/v1/automation/system/packets?elementId=${encodeURIComponent(`delegation:${delegationId}`)}`,
      ta,
    );
    const deletedPkt = afterDelete.items.find((p: any) => p.sourceTable === "delegation");
    expect(deletedPkt).toBeTruthy();
    expect(deletedPkt.href).toBeUndefined();

    // 增量读取与追加 event 后，只多出显式插入的一条 event（SYS 自身无流量）。
    const eventsAfterReads = (
      await admin.query(`select count(*)::int n from event where account_id=$1`, [A])
    ).rows[0].n;
    expect(eventsAfterReads).toBe(eventsBefore + 1);

    // B 看不到 A 的跨台数据。
    const topoB = await call("GET", "/v1/automation/system/topology?windowSec=900", tb);
    expect(JSON.stringify(topoB.graph)).not.toContain(research.id);
    expect(JSON.stringify(topoB.graph)).not.toContain(creative.id);

    // 只读硬保护：auto_flow 全部写入口与档案改名/归档/删除均 403 READONLY_SYSTEM_FLOW。
    const readonlyChecks: Array<[string, string, unknown]> = [
      ["POST", `/v1/automation/flows/${sysA.dossierId}/patches`, { baseVersion: null, expectedRev: 1, ops: [{ op: "rename", id: "missing", title: "x" }] }],
      ["POST", `/v1/automation/flows/${sysA.dossierId}/runs`, { mode: "dry_run", rev: 1 }],
      ["POST", `/v1/automation/flows/${sysA.dossierId}/programs`, { source: "def transform(rows):\n    return rows\n" }],
      ["POST", `/v1/automation/flows/${sysA.dossierId}/labels`, { runId: randomUUID(), ruleId: "x", entityKey: "e", label: "fp", reason: "test" }],
      ["POST", `/v1/automation/flows/${sysA.dossierId}/publish`, { rev: 1, baseVersion: null, diffId: randomUUID(), draftHash: "0".repeat(64) }],
      ["POST", `/v1/automation/flows/${sysA.dossierId}/replays`, { rev: 1, baseVersion: null }],
      ["POST", `/v1/automation/flows/${sysA.dossierId}/chat`, { message: "hi", rev: 1 }],
    ];
    for (const [method, pathname, body] of readonlyChecks) {
      const bodyObj = await callStatus(method, pathname, ta, body, 403, randomUUID());
      expect(bodyObj.code).toBe("READONLY_SYSTEM_FLOW");
    }
    const ingestKey = randomUUID();
    const ingestRes = await app.request(`/v1/automation/flows/${sysA.dossierId}/ingest`, {
      method: "POST",
      headers: headers(ta, ingestKey),
      body: JSON.stringify({
        batchId: ingestKey,
        records: [
          {
            sourceKey: "src-1",
            revision: 1,
            eventTime: new Date().toISOString(),
            entityKey: "2026-12-22|PVG-SZX|MU1",
            metric: "depart_delay_min",
            value: 35,
            unit: "min",
            route: "PVG-SZX",
            flightDate: "2026-12-22",
            flightNo: "MU1",
            leadMinutes: 90,
            rawEvidence: "test",
          },
        ],
      }),
    });
    expect(ingestRes.status).toBe(403);
    expect((await parseJson(ingestRes)).code).toBe("READONLY_SYSTEM_FLOW");

    const dsPatch = await callStatus(
      "PATCH",
      `/v1/dossiers/${sysA.dossierId}`,
      ta,
      { title: "改名尝试", baseVersion: 1 },
      403,
    );
    expect(dsPatch.code).toBe("READONLY_SYSTEM_FLOW");
    for (const suffix of ["archive", "unarchive", "delete"]) {
      const res = await app.request(`/v1/dossiers/${sysA.dossierId}/${suffix}`, {
        method: "POST",
        headers: headers(ta),
        body: JSON.stringify({}),
      });
      const body = await expectStatus(res, 403);
      expect(body.code).toBe("READONLY_SYSTEM_FLOW");
    }
    const still = await call("GET", `/v1/dossiers/${sysA.dossierId}`, ta);
    expect(still.title).toBe("SYS-000 · ReinLab 全平台脉络");
    const opened = await app.request(`/v1/dossiers/${sysA.dossierId}/open`, {
      method: "POST",
      headers: headers(ta),
      body: JSON.stringify({}),
    });
    expect(opened.status).toBe(200);
  }, 60_000);

  it("公开源连接器：429/超时/超限/部分失败显式标记、不伪造数据", async () => {
    resetPublicFeedState();
    const nowMs = Date.parse("2026-12-22T10:00:00Z");
    // 429 + Retry-After => stale，且冷却期内不再请求。
    let calls = 0;
    const limited: PublicFetchLike = async () => {
      calls += 1;
      return new Response("rate limited", {
        status: 429,
        headers: { "retry-after": "45" },
      });
    };
    const stale = await fetchPublicFeed("opensky", {
      fetch: limited,
      now: () => nowMs,
      respectCooldown: true,
    });
    expect(stale.status).toBe("stale");
    expect(stale.retryAfterSec).toBe(45);
    expect(stale.records).toEqual([]);
    expect(stale.coverage.error ?? stale.requests[0]?.error).toBeTruthy();
    const staleAgain = await fetchPublicFeed("opensky", {
      fetch: limited,
      now: () => nowMs + 1000,
      respectCooldown: true,
    });
    expect(staleAgain.status).toBe("stale");
    expect(calls).toBe(1);
    expect(staleAgain.requests[0]?.error).toBe("RATE_LIMITED_COOLDOWN");
    resetPublicFeedState();

    // 8 秒单请求超时路径（测试用短超时）：failed，绝不当成零航班。
    const hanging: PublicFetchLike = () => new Promise<Response>(() => undefined);
    const timedOut = await fetchPublicFeed("opensky", {
      fetch: hanging,
      now: () => nowMs,
      timeoutMs: 30,
    });
    expect(timedOut.status).toBe("failed");
    expect(timedOut.records).toEqual([]);
    expect(timedOut.requests[0]?.error).toBe("TIMEOUT");

    // 响应超过上限：failed + RESPONSE_TOO_LARGE。
    const huge: PublicFetchLike = async () =>
      new Response(`{"time":1,"states":[],"pad":"${"x".repeat(1000)}"}`, { status: 200 });
    const oversized = await fetchPublicFeed("opensky", {
      fetch: huge,
      now: () => nowMs,
      maxBytes: 64,
    });
    expect(oversized.status).toBe("failed");
    expect(oversized.requests[0]?.error).toBe("RESPONSE_TOO_LARGE");

    // 重定向被拒绝。
    const redirect: PublicFetchLike = async () =>
      new Response("", { status: 302, headers: { location: "https://evil.example/" } });
    const redir = await fetchPublicFeed("hn", { fetch: redirect, now: () => nowMs });
    expect(redir.status).toBe("failed");
    expect(redir.requests[0]?.error).toBe("REDIRECT_BLOCKED");

    // HN 前 15 条并发 2，部分 item 失败 => partial，保留成功项与失败原因。
    resetPublicFeedState();
    const ids = Array.from({ length: 15 }, (_, i) => 100 + i);
    let active = 0;
    let maxActive = 0;
    const hnPartial: PublicFetchLike = async (input) => {
      const url = String(input);
      if (url.endsWith("/v0/newstories.json"))
        return new Response(JSON.stringify(ids), { status: 200 });
      const itemId = Number(/\/item\/(\d+)\.json$/.exec(url)?.[1] ?? 0);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 5));
      active -= 1;
      if (itemId === 114) return new Response("boom", { status: 500 });
      return hnItem(itemId, Math.floor(nowMs / 1000));
    };
    const hnResult = await fetchPublicFeed("hn", {
      fetch: hnPartial,
      now: () => nowMs,
    });
    expect(hnResult.status).toBe("partial");
    expect(hnResult.records).toHaveLength(14);
    expect(hnResult.requests).toHaveLength(16);
    expect(hnResult.failures.some((f) => f.includes("114"))).toBe(true);
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(maxActive).toBe(2);

    // arXiv XML 标准化与规范 URL 去重素材。
    resetPublicFeedState();
    const arxiv = await fetchPublicFeed("arxiv", {
      fetch: async () => arxivResponse(),
      now: () => nowMs,
      arxivMinIntervalMs: 0,
    });
    expect(arxiv.status).toBe("ok");
    expect(arxiv.records).toHaveLength(4);
    expect(
      arxiv.records.map((r) => r.payload.topic),
    ).toEqual(["cs.AI", "cs.LG", "cs.AI", "cs.AI"]);
    expect(arxiv.records[0]!.payload.canonicalUrl).toBe(
      "https://arxiv.org/abs/2412.00001",
    );
  });

  it("OpenSky 模板真实安装（含断源透明）与离线样本回放", async () => {
    resetPublicFeedState();
    fetchCalls.length = 0;
    currentFetch = async (input) => {
      const url = String(input);
      if (!url.startsWith("https://opensky-network.org/api/states/all?"))
        throw new Error(`unexpected url ${url}`);
      expect(url).toContain("lamin=45.8");
      expect(url).toContain("lomin=5.9");
      expect(url).toContain("lamax=47.8");
      expect(url).toContain("lomax=10.5");
      return openSkyResponse();
    };
    const ensure = await callStatus(
      "POST",
      "/v1/automation/templates/opensky/ensure",
      ta,
      {},
      202,
      randomUUID(),
    );
    expect(ensure.state).toBe("queued");
    const ensureRepeat = await callStatus(
      "POST",
      "/v1/automation/templates/opensky/ensure",
      ta,
      {},
      202,
      randomUUID(),
    );
    expect(ensureRepeat.jobId).toBe(ensure.jobId);
    expect(ensureRepeat.dossierId).toBe(ensure.dossierId);
    const job = await waitJob(ensure.jobId, ta);
    expect(job.result.version).toBe(1);
    expect(job.result.source_status).toBe("ok");
    expect(job.result.sourceStatus).toBe("ok");
    expect(job.result.source_statuses.opensky.status).toBe("ok");
    expect(job.result.runId).toMatch(/[0-9a-f-]{36}/);
    expect(fetchCalls.length, JSON.stringify(fetchCalls)).toBe(1);

    const ensureDone = await callStatus(
      "POST",
      "/v1/automation/templates/opensky/ensure",
      ta,
      {},
      200,
      randomUUID(),
    );
    expect(ensureDone).toEqual({ dossierId: ensure.dossierId, version: 1 });

    const flow = await call("GET", `/v1/automation/flows/${ensure.dossierId}`, ta);
    expect(flow.activeVersion).toBe(1);
    expect(flow.kind).toBe("template");
    expect(flow.slug).toBe("opensky");
    expect(flow.readonly).toBe(false);
    expect(flow.ir.nodes.length).toBe(6);
    expect(flow.ir.nodes.some((n: any) => n.kind === "source_http" && n.config.connector === "opensky")).toBe(true);
    expect(flow.ir.triggers.some((t: any) => t.kind === "cron" && t.enabled)).toBe(true);
    const schedule = (
      await admin.query(
        `select enabled,utc,next_at from auto_schedule where account_id=$1 and dossier_id=$2`,
        [A, ensure.dossierId],
      )
    ).rows[0];
    expect(schedule.enabled).toBe(true);
    expect(schedule.utc).toBe("*/15 * * * *");
    expect(schedule.next_at).toBeTruthy();

    const runId: string = job.result.runId;
    const runRow = (
      await admin.query(
        `select input_manifest_cas,result_cas,as_of from auto_run
          where account_id=$1 and run_id=$2`,
        [A, runId],
      )
    ).rows[0];
    expect(runRow.input_manifest_cas).toMatch(/^[0-9a-f]{64}$/);
    const cas = new CasStore(kernelHome, A);
    const manifest = await cas.getJson<any>(runRow.input_manifest_cas);
    const source = manifest.sources.find((s: any) => s.sourceId === "public:opensky");
    expect(source.status).toBe("ok");
    expect(source.rawRefs.length).toBeGreaterThan(0);
    expect(manifest.frozenInputs.datasets["public:opensky"].length).toBe(5);
    const pub = manifest.publicSources[0];
    expect(pub.connector).toBe("opensky");
    expect(pub.requests[0].rawBody).toContain('"states"');
    expect(pub.requests[0].rawRef).toBe(source.rawRefs[0]);
    expect(pub.coverage.validPositions).toBe(4);
    expect(pub.coverage.freshPositions).toBe(3);
    expect(pub.coverage.trajectoryCoverage).toBe("unknown");

    const runDetail = await call(
      "GET",
      `/v1/automation/flows/${ensure.dossierId}/runs/${runId}`,
      ta,
    );
    expect(runDetail.state).toBe("succeeded");
    expect(runDetail.issues).toEqual([]);
    const sourceNode = runDetail.overlay.nodes.find((n: any) => n.id === "openskySource");
    expect(sourceNode.health).toBe("ok");
    expect(sourceNode.sketch.outRows).toBe(5);
    const cleanNode = runDetail.overlay.nodes.find((n: any) => n.id === "cleanStates");
    expect(cleanNode.sketch.outRows).toBe(3);
    expect(cleanNode.sketch.rejected).toBe(2);
    const summaryNode = runDetail.overlay.nodes.find((n: any) => n.id === "airspaceSummary");
    expect(
      summaryNode.sentinels.some(
        (s: any) => s.key.code === "AGGREGATION_DROPS_GRANULARITY" && s.recommendedAt === "pre_aggregate",
      ),
    ).toBe(true);
    const originalSummaryHash = (await cas.getJson<any>(runRow.result_cas)).summaryHash;

    // 离线样本回放：绝不联网，结果摘要一致。
    fetchCalls.length = 0;
    currentFetch = async () => {
      throw new Error("OFFLINE_REPLAY_MUST_NOT_FETCH");
    };
    const dryStart = await callStatus(
      "POST",
      `/v1/automation/flows/${ensure.dossierId}/runs`,
      ta,
      { mode: "dry_run", rev: flow.rev, sampleRunId: runId, limit: 200 },
      202,
      randomUUID(),
    );
    const dryJob = await waitJob(dryStart.jobId, ta);
    expect(fetchCalls).toHaveLength(0);
    expect(dryJob.result.runId).toBeTruthy();
    expect(dryJob.result.runId).not.toBe(runId);
    const dryRunRow = (
      await admin.query(
        `select result_cas from auto_run where account_id=$1 and run_id=$2`,
        [A, dryJob.result.runId],
      )
    ).rows[0];
    const drySummaryHash = (await cas.getJson<any>(dryRunRow.result_cas)).summaryHash;
    expect(drySummaryHash).toBe(originalSummaryHash);

    // 断源/429：模板仍完成安装，source_status=stale，暂停告警并保留重试信息。
    resetPublicFeedState();
    fetchCalls.length = 0;
    currentFetch = async () =>
      new Response("rate limited", {
        status: 429,
        headers: { "retry-after": "60" },
      });
    const failEnsure = await callStatus(
      "POST",
      "/v1/automation/templates/opensky/ensure",
      tb,
      {},
      202,
      randomUUID(),
    );
    const failJob = await waitJob(failEnsure.jobId, tb);
    expect(failJob.result.version).toBe(1);
    expect(failJob.result.source_status).toBe("stale");
    expect(failJob.result.source_statuses.opensky.status).toBe("stale");
    expect(failJob.result.source_statuses.opensky.retryAfterSec).toBe(60);
    expect(fetchCalls).toHaveLength(1);
    const failFlow = await call(
      "GET",
      `/v1/automation/flows/${failEnsure.dossierId}`,
      tb,
    );
    expect(failFlow.activeVersion).toBe(1);
    const failRunId: string = failJob.result.runId;
    const failRun = await call(
      "GET",
      `/v1/automation/flows/${failEnsure.dossierId}/runs/${failRunId}`,
      tb,
    );
    expect(failRun.state).toBe("succeeded");
    expect(failRun.issues.some((i: any) => i.code === "PUBLIC_SOURCE_STALE")).toBe(true);
    const failSourceNode = failRun.overlay.nodes.find((n: any) => n.id === "openskySource");
    expect(failSourceNode.health).toBe("warning");
    expect(failSourceNode.sketch.outRows).toBe(0);
    const failNotifications = (
      await admin.query(
        `select count(*)::int n from auto_notification ni
           join auto_run r on r.account_id=ni.account_id and r.run_id=ni.run_id
          where ni.account_id=$1 and r.dossier_id=$2`,
        [B, failEnsure.dossierId],
      )
    ).rows[0].n;
    expect(failNotifications).toBe(0);
    resetPublicFeedState();
  }, 60_000);

  it("ai-pulse 模板：HN 15 条并发 2 + arXiv 抓取、聚合黄灯与 Side-Tap 离线读回原帖", async () => {
    resetPublicFeedState();
    fetchCalls.length = 0;
    const nowSec = Math.floor(Date.now() / 1000);
    const ids = Array.from({ length: 15 }, (_, i) => 100 + i);
    let activeItems = 0;
    let maxActiveItems = 0;
    currentFetch = async (input) => {
      const url = String(input);
      if (url === "https://hacker-news.firebaseio.com/v0/newstories.json")
        return new Response(JSON.stringify(ids), { status: 200 });
      if (url.startsWith("https://hacker-news.firebaseio.com/v0/item/")) {
        const itemId = Number(/\/item\/(\d+)\.json$/.exec(url)?.[1] ?? 0);
        activeItems += 1;
        maxActiveItems = Math.max(maxActiveItems, activeItems);
        await new Promise((r) => setTimeout(r, 8));
        activeItems -= 1;
        return hnItem(itemId, nowSec, itemId === 114 ? 113 : undefined);
      }
      if (
        url ===
        "https://export.arxiv.org/api/query?search_query=cat:cs.AI+OR+cat:cs.LG&sortBy=submittedDate&sortOrder=descending&max_results=12"
      )
        return arxivResponse();
      throw new Error(`unexpected url ${url}`);
    };
    const ensure = await callStatus(
      "POST",
      "/v1/automation/templates/ai-pulse/ensure",
      tc,
      {},
      202,
      randomUUID(),
    );
    const job = await waitJob(ensure.jobId, tc);
    expect(job.result.version).toBe(1);
    expect(job.result.source_status).toBe("ok");
    expect(job.result.source_statuses.hn.status).toBe("ok");
    expect(job.result.source_statuses.arxiv.status).toBe("ok");
    expect(job.result.runId).toMatch(/[0-9a-f-]{36}/);
    expect(fetchCalls).toHaveLength(1 + 15 + 1);
    expect(maxActiveItems).toBeLessThanOrEqual(2);
    expect(maxActiveItems).toBe(2);
    expect(
      fetchCalls.filter((u) => u.startsWith("https://hacker-news.firebaseio.com/v0/item/")),
    ).toHaveLength(15);

    const flow = await call("GET", `/v1/automation/flows/${ensure.dossierId}`, tc);
    expect(flow.activeVersion).toBe(1);
    expect(flow.slug).toBe("ai-pulse");
    expect(flow.ir.nodes.filter((n: any) => n.kind === "source_http").length).toBe(2);
    expect(flow.ir.nodes.some((n: any) => n.kind === "group_agg" && n.id === "topicAgg")).toBe(true);
    expect(flow.ir.triggers.some((t: any) => t.kind === "cron" && t.enabled)).toBe(true);

    const initialRunId: string = job.result.runId;
    const initialRun = await call(
      "GET",
      `/v1/automation/flows/${ensure.dossierId}/runs/${initialRunId}`,
      tc,
    );
    const aggNode = initialRun.overlay.nodes.find((n: any) => n.id === "topicAgg");
    expect(aggNode.health).toBe("warning");
    const granularity = aggNode.sentinels.find(
      (s: any) => s.key.code === "AGGREGATION_DROPS_GRANULARITY",
    );
    expect(granularity).toBeTruthy();
    expect(granularity.recommendedAt).toBe("pre_aggregate");
    expect(granularity.count).toBeGreaterThan(0);

    // 一键挂 Side-Tap (pre_aggregate) 后离线样本回放，读回聚合前真实原帖。
    const tapPatch = await callStatus(
      "POST",
      `/v1/automation/flows/${ensure.dossierId}/patches`,
      tc,
      {
        baseVersion: 1,
        expectedRev: flow.rev,
        ops: [
          {
            op: "attachTap",
            tap: {
              id: "tapRawPosts",
              nodeId: "topicAgg",
              at: "pre_aggregate",
              columns: [],
              ttlDays: 7,
            },
          },
        ],
      },
      200,
      randomUUID(),
    );
    expect(tapPatch.rev).toBe(flow.rev + 1);
    fetchCalls.length = 0;
    currentFetch = async () => {
      throw new Error("OFFLINE_TAP_RUN_MUST_NOT_FETCH");
    };
    const dryStart = await callStatus(
      "POST",
      `/v1/automation/flows/${ensure.dossierId}/runs`,
      tc,
      { mode: "dry_run", rev: tapPatch.rev, sampleRunId: initialRunId, limit: 200 },
      202,
      randomUUID(),
    );
    const dryJob = await waitJob(dryStart.jobId, tc);
    expect(fetchCalls).toHaveLength(0);
    const tapRunId = dryJob.result.runId;
    const tap = await call(
      "GET",
      `/v1/automation/flows/${ensure.dossierId}/runs/${tapRunId}/nodes/topicAgg/taps/tapRawPosts`,
      tc,
    );
    expect(tap.state).toBe("ready");
    expect(tap.droppedRows).toBe(0);
    expect(tap.page.items.length).toBeGreaterThan(0);
    expect(tap.page.items.length).toBeLessThanOrEqual(17);
    for (const row of tap.page.items)
      expect(Automation.Row.safeParse(row).success).toBe(true);
    const hnRows = tap.page.items.filter((row: any) => row.values.source === "hn");
    const arxivRows = tap.page.items.filter((row: any) => row.values.source === "arxiv");
    expect(hnRows.length).toBeGreaterThan(0);
    expect(arxivRows.length).toBeGreaterThan(0);
    const sampleHn = hnRows.find((row: any) => row.values.title === "AI story 101");
    expect(sampleHn).toBeTruthy();
    expect(sampleHn.values.canonicalUrl).toBe("https://example.com/post/101");
    expect(String(sampleHn.values.raw_evidence)).toContain("AI story 101");
    expect(String(sampleHn.values.raw_evidence)).toContain("https://example.com/post/101");
    const sampleArxiv = arxivRows[0];
    expect(String(sampleArxiv.values.canonicalUrl)).toMatch(/^https:\/\/arxiv\.org\/abs\/2412\./);
    expect(String(sampleArxiv.values.raw_evidence)).toContain(String(sampleArxiv.values.title));

    const ensureDone = await callStatus(
      "POST",
      "/v1/automation/templates/ai-pulse/ensure",
      tc,
      {},
      200,
      randomUUID(),
    );
    expect(ensureDone).toEqual({ dossierId: ensure.dossierId, version: 1 });
  }, 60_000);

  it("Cron：标准 5 段解析、发布同步 schedule、双 worker 同槽去重、重启补最近槽与停用", async () => {
    // 纯函数解析与下一槽位。
    expect(validateCronUtc("*/5 * * * *").ok).toBe(true);
    expect(validateCronUtc("60 * * * *").ok).toBe(false);
    expect(validateCronUtc("* * * * * *").ok).toBe(false);
    expect(validateCronUtc("*/0 * * * *").ok).toBe(false);
    expect(parseCronUtc("15 3 * * 1-5").ok).toBe(true);
    expect(
      nextCronSlot("*/5 * * * *", new Date("2026-12-22T10:02:30.000Z"))?.toISOString(),
    ).toBe("2026-12-22T10:05:00.000Z");
    expect(
      nextCronSlot("0 9 * * 1-5", new Date("2026-12-26T10:00:00.000Z"))?.toISOString(),
    ).toBe("2026-12-28T09:00:00.000Z");

    const created = await callStatus(
      "POST",
      "/v1/automation/flows",
      tc,
      { title: "常驻定时探测" },
      201,
      randomUUID(),
    );
    const dossierId: string = created.dossierId;
    const patch = await callStatus(
      "POST",
      `/v1/automation/flows/${dossierId}/patches`,
      tc,
      {
        baseVersion: null,
        expectedRev: 1,
        ops: [
          {
            op: "addNode",
            node: {
              id: "probeSource",
              kind: "source_table",
              title: "定时源表",
              config: {
                dataset: "cron_probe",
                lookbackSec: 3600,
                fields: [
                  { id: "entityKey", type: "text", nullable: false, role: "entity_id" },
                  { id: "eventTime", type: "timestamp", nullable: false, role: "event_time" },
                  { id: "metric", type: "text", nullable: false },
                  { id: "value", type: "float", nullable: false, role: "metric" },
                ],
              },
            },
          },
          {
            op: "addNode",
            node: {
              id: "probeRule",
              kind: "rule_eval",
              title: "定时规则",
              config: {
                ruleId: "cronProbe",
                entity: ["entityKey"],
                time: "eventTime",
                score: { col: "value" },
                direction: "high",
                threshold: 10,
                recover: 5,
                nearMargin: 1,
                policy: {
                  m: 1,
                  n: 1,
                  recoverCount: 1,
                  cooldownSec: 1800,
                  flapWindowSec: 3600,
                  maxTransitions: 4,
                },
              },
            },
          },
          {
            op: "addNode",
            node: {
              id: "probeSink",
              kind: "alert_sink",
              title: "定时告警",
              config: { channel: "inbox" },
            },
          },
          {
            op: "connect",
            edge: { id: "e-probe-source-rule", from: "probeSource", to: "probeRule", port: "out" },
          },
          {
            op: "connect",
            edge: { id: "e-probe-rule-sink", from: "probeRule", to: "probeSink", port: "out" },
          },
          { op: "setTrigger", trigger: { kind: "manual" } },
          { op: "setTrigger", trigger: { kind: "cron", utc: "* * * * *", enabled: true } },
        ],
      },
      200,
      randomUUID(),
    );
    expect(patch.issues.filter((i: any) => i.code === "CRON_INVALID")).toEqual([]);

    const replayStart = await callStatus(
      "POST",
      `/v1/automation/flows/${dossierId}/replays`,
      tc,
      { rev: patch.rev, baseVersion: null },
      202,
      randomUUID(),
    );
    const replayJob = await waitJob(replayStart.jobId, tc);
    expect(replayJob.result.status).toBe("PASS");
    const published = await callStatus(
      "POST",
      `/v1/automation/flows/${dossierId}/publish`,
      tc,
      {
        rev: patch.rev,
        baseVersion: null,
        diffId: replayStart.diffId,
        draftHash: patch.hash,
      },
      201,
      randomUUID(),
    );
    expect(published.flowVersion).toBe(1);
    const schedule1 = (
      await admin.query(
        `select enabled,utc,next_at from auto_schedule where account_id=$1 and dossier_id=$2`,
        [C, dossierId],
      )
    ).rows[0];
    expect(schedule1.enabled).toBe(true);
    expect(schedule1.utc).toBe("* * * * *");
    expect(schedule1.next_at).toBeTruthy();

    // 双 worker 同槽：只入队一个 cron 任务并只产生一次有效运行。
    await admin.query(
      `update auto_schedule
          set enabled=true, utc='* * * * *', next_at=now() - interval '2 minutes', last_slot=null
        where account_id=$1 and dossier_id=$2`,
      [C, dossierId],
    );
    await Promise.all([worker.tick(), workerB.tick()]);
    await worker.tick();
    const cronJobs1 = (
      await admin.query(
        `select job_id,state,slot,result from auto_job
          where account_id=$1 and dossier_id=$2 and kind='cron'
          order by created_at asc`,
        [C, dossierId],
      )
    ).rows;
    expect(cronJobs1).toHaveLength(1);
    expect(cronJobs1[0].state).toBe("succeeded");
    const jobResult1 =
      typeof cronJobs1[0].result === "string"
        ? JSON.parse(cronJobs1[0].result)
        : cronJobs1[0].result;
    expect(jobResult1.slot).toBe(cronJobs1[0].slot);
    expect(jobResult1.skipped).toBeGreaterThanOrEqual(1);
    const liveRuns1 = (
      await admin.query(
        `select run_id,state,mode from auto_run where account_id=$1 and dossier_id=$2 and mode='live'`,
        [C, dossierId],
      )
    ).rows;
    expect(liveRuns1).toHaveLength(1);
    expect(liveRuns1[0].state).toBe("succeeded");
    const scheduleAfter1 = (
      await admin.query(
        `select last_slot,next_at from auto_schedule where account_id=$1 and dossier_id=$2`,
        [C, dossierId],
      )
    ).rows[0];
    expect(scheduleAfter1.last_slot).toBe(cronJobs1[0].slot);
    expect(new Date(scheduleAfter1.next_at).getTime()).toBeGreaterThan(Date.now());
    expect(
      (
        await admin.query(
          `select count(*)::int n from auto_notification ni
             join auto_run r on r.account_id=ni.account_id and r.run_id=ni.run_id
            where ni.account_id=$1 and r.dossier_id=$2`,
          [C, dossierId],
        )
      ).rows[0].n,
    ).toBe(0);

    // 重启后错过 15 分钟：只补最近一个槽，记录 skipped，不洪泛。
    // 把首槽视作更早时刻已执行，确保“最近槽”与既有槽位不同（同分钟重扫不应重复）。
    const earlierSlot = new Date(
      Math.floor(Date.now() / 60_000) * 60_000 - 2 * 60_000,
    ).toISOString();
    await admin.query(
      `update auto_job set slot=$3 where account_id=$1 and job_id=$2`,
      [C, cronJobs1[0].job_id, earlierSlot],
    );
    await admin.query(
      `update auto_schedule
          set next_at=now() - interval '15 minutes', last_slot=$3
        where account_id=$1 and dossier_id=$2`,
      [C, dossierId, earlierSlot],
    );
    await worker.tick();
    const cronJobs2 = (
      await admin.query(
        `select job_id,state,slot,payload,result from auto_job
          where account_id=$1 and dossier_id=$2 and kind='cron'
          order by created_at asc, slot asc`,
        [C, dossierId],
      )
    ).rows;
    expect(cronJobs2).toHaveLength(2);
    const latestJob = cronJobs2.find((row) => row.job_id !== cronJobs1[0].job_id)!;
    expect(latestJob.slot).not.toBe(earlierSlot);
    expect(latestJob.state).toBe("succeeded");
    const latestPayload =
      typeof latestJob.payload === "string" ? JSON.parse(latestJob.payload) : latestJob.payload;
    const latestResult =
      typeof latestJob.result === "string" ? JSON.parse(latestJob.result) : latestJob.result;
    expect(latestPayload.skipped).toBeGreaterThanOrEqual(10);
    expect(latestResult.skipped).toBeGreaterThanOrEqual(10);
    expect(latestResult.slot).toBe(latestJob.slot);
    expect(latestResult.gapSeconds).toBeGreaterThan(600);
    const liveRuns2 = (
      await admin.query(
        `select count(*)::int n from auto_run where account_id=$1 and dossier_id=$2 and mode='live'`,
        [C, dossierId],
      )
    ).rows[0].n;
    expect(liveRuns2).toBe(2);
    const scheduleAfter2 = (
      await admin.query(
        `select last_slot,next_at from auto_schedule where account_id=$1 and dossier_id=$2`,
        [C, dossierId],
      )
    ).rows[0];
    expect(scheduleAfter2.last_slot).toBe(latestJob.slot);
    expect(new Date(scheduleAfter2.next_at).getTime()).toBeGreaterThan(Date.now());

    // 发布停用 cron 触发器：清 next_at，停用后不再入队。
    const disablePatch = await callStatus(
      "POST",
      `/v1/automation/flows/${dossierId}/patches`,
      tc,
      {
        baseVersion: 1,
        expectedRev: patch.rev,
        ops: [
          { op: "setTrigger", trigger: { kind: "cron", utc: "* * * * *", enabled: false } },
        ],
      },
      200,
      randomUUID(),
    );
    const replay2Start = await callStatus(
      "POST",
      `/v1/automation/flows/${dossierId}/replays`,
      tc,
      { rev: disablePatch.rev, baseVersion: 1 },
      202,
      randomUUID(),
    );
    const replay2 = await waitJob(replay2Start.jobId, tc);
    expect(replay2.result.status).toBe("PASS");
    const published2 = await callStatus(
      "POST",
      `/v1/automation/flows/${dossierId}/publish`,
      tc,
      {
        rev: disablePatch.rev,
        baseVersion: 1,
        diffId: replay2Start.diffId,
        draftHash: disablePatch.hash,
      },
      201,
      randomUUID(),
    );
    expect(published2.flowVersion).toBe(2);
    const schedule2 = (
      await admin.query(
        `select enabled,next_at from auto_schedule where account_id=$1 and dossier_id=$2`,
        [C, dossierId],
      )
    ).rows[0];
    expect(schedule2.enabled).toBe(false);
    expect(schedule2.next_at).toBeNull();
    const jobsBeforeDisabled = (
      await admin.query(
        `select count(*)::int n from auto_job where account_id=$1 and dossier_id=$2`,
        [C, dossierId],
      )
    ).rows[0].n;
    // 即使外部把 next_at 改回过去，停用状态也不认领。
    await admin.query(
      `update auto_schedule set next_at=now() - interval '1 minute' where account_id=$1 and dossier_id=$2`,
      [C, dossierId],
    );
    await worker.tick();
    const jobsAfterDisabled = (
      await admin.query(
        `select count(*)::int n from auto_job where account_id=$1 and dossier_id=$2`,
        [C, dossierId],
      )
    ).rows[0].n;
    expect(jobsAfterDisabled).toBe(jobsBeforeDisabled);
  }, 60_000);
});
