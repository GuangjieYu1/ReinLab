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
import { sha256Hex } from "../src/automation/common";
import {
  BUNDLE_MAX_UTF8_BYTES,
  type MagpieJsonPort,
} from "../src/automation/assistant/oncall";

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

let app: Awaited<ReturnType<typeof createApp>>;
let worker: AutomationWorker;
let kernelHome = "";
let ta = "";
let tb = "";
let wakeCalls = 0;
const logs: Record<string, unknown>[] = [];
const magpieCalls: unknown[] = [];

const fakeMagpie: MagpieJsonPort = async (input) => {
  magpieCalls.push(input);
  const parsed = JSON.parse(input.user) as Record<string, any>;
  const question = String(parsed.question ?? parsed.message ?? "");
  if (question.includes("[DEGRADED]")) throw new Error("magpie offline");
  if (parsed.bundle) {
    const evidenceId = parsed.bundle.evidence?.[0]?.id ?? "manifest";
    return {
      json: {
        claims: [
          {
            text: "证据包显示该窗口接近阈值，建议核对后调整规则。",
            evidenceIds: [evidenceId],
          },
        ],
        missing: [],
        ops: [
          {
            op: "setParams",
            id: "delayRisk",
            kind: "rule_eval",
            changes: { threshold: 36 },
          },
        ],
        tool: {
          name: "run_replay_diff",
          targetRunId: parsed.bundle.runId,
        },
      },
      usage: { inputTokens: 123, outputTokens: 45 },
    };
  }
  return {
    json: {
      claims: [{ text: "已理解当前流程结构。", evidenceIds: [] }],
      missing: [],
      ops: [],
    },
  };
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

async function waitJob(
  jobId: string,
  cookie: string,
  expectedStatus = 200,
): Promise<any> {
  await worker.tick();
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

async function startRunAndWait(
  dossierId: string,
  cookie: string,
  body: Record<string, unknown>,
): Promise<any> {
  const started = await call(
    "POST",
    `/v1/automation/flows/${dossierId}/runs`,
    cookie,
    body,
    randomUUID(),
  );
  expect(started.jobId).toBeTruthy();
  expect(started.state).toBe("queued");
  return waitJob(started.jobId, cookie);
}

async function startReplayAndWait(
  dossierId: string,
  cookie: string,
  body: Record<string, unknown>,
): Promise<{ job: any; diffId: string }> {
  const started = await call(
    "POST",
    `/v1/automation/flows/${dossierId}/replays`,
    cookie,
    body,
    randomUUID(),
  );
  expect(started.jobId).toBeTruthy();
  expect(started.diffId).toBeTruthy();
  const job = await waitJob(started.jobId, cookie);
  return { job, diffId: started.diffId };
}

let templateDossier = "";
let templateJobId = "";
let fpRisk: any = null;
let fpRunId = "";
let fpIncidentId = "";
let fpEntityKey = "";
let fpNodeId = "";
let hash40 = "";
let hash35 = "";
let diffBlockedId = "";
let diffPassId = "";
let currentRev = 0;
let liveIncidentId = "";
let liveRunId = "";

beforeAll(async () => {
  await applyMigrations(admin, path.resolve("infra/supabase/migrations"));
  await admin.query(
    "insert into account(id,display_name) values($1,'AUTO-A'),($2,'AUTO-B')",
    [A, B],
  );
  ta = await issueSession(A);
  tb = await issueSession(B);
  kernelHome = await mkdtemp(join(tmpdir(), "reinlab-automation-test-"));
  worker = createAutomationWorker({
    db: new Database(pool),
    kernelHome,
    magpieChatJson: fakeMagpie,
    logger: (entry) => {
      logs.push(entry);
    },
    pollMs: 60_000,
  });
  app = await createApp({
    pool,
    auth: { issuer, secret },
    kernelHome,
    automation: {
      kernelHome,
      magpieChatJson: fakeMagpie,
      wake: () => {
        wakeCalls += 1;
      },
    },
  });
}, 60_000);

afterAll(async () => {
  worker?.stop();
  await pool.end().catch(() => undefined);
  await admin.end().catch(() => undefined);
  if (kernelHome) await rm(kernelHome, { recursive: true, force: true }).catch(() => undefined);
});

describe("AUTO Batch 1 自动化引擎真实集成", () => {
  it("双账号 RLS 隔离与模板唯一安装任务", async () => {
    const created = await call(
      "POST",
      "/v1/automation/flows",
      ta,
      { title: "自动化隔离档案" },
      randomUUID(),
    );
    expect(created.rev).toBe(1);
    expect(created.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(created.dossierId).toBeTruthy();
    const detail = await call(
      "GET",
      `/v1/automation/flows/${created.dossierId}`,
      ta,
    );
    expect(detail.title).toBe("自动化隔离档案");
    expect(detail.ir.nodes).toEqual([]);
    expect(detail.capabilities.dryRun).toBe(true);

    // B 看不到、也不能改 A 的流程与任务。
    const bFlow = await app.request(
      `/v1/automation/flows/${created.dossierId}`,
      { headers: { Cookie: tb } },
    );
    expect(bFlow.status).toBe(404);
    const bPatch = await app.request(
      `/v1/automation/flows/${created.dossierId}/patches`,
      {
        method: "POST",
        headers: headers(tb, randomUUID()),
        body: JSON.stringify({
          baseVersion: null,
          expectedRev: 1,
          ops: [{ op: "rename", id: "missing", title: "x" }],
        }),
      },
    );
    expect(bPatch.status).toBe(404);

    const ensure1 = await app.request(
      "/v1/automation/templates/aviation-risk/ensure",
      {
        method: "POST",
        headers: headers(ta, randomUUID()),
        body: "{}",
      },
    );
    const ensureBody = await expectStatus(ensure1, 202);
    expect(ensureBody.state).toBe("queued");
    templateDossier = ensureBody.dossierId;
    templateJobId = ensureBody.jobId;

    const ensure2 = await app.request(
      "/v1/automation/templates/aviation-risk/ensure",
      {
        method: "POST",
        headers: headers(ta, randomUUID()),
        body: "{}",
      },
    );
    const ensure2Body = await expectStatus(ensure2, 202);
    expect(ensure2Body.jobId).toBe(templateJobId);
    expect(ensure2Body.dossierId).toBe(templateDossier);
    expect(wakeCalls).toBeGreaterThan(0);

    const bJob = await app.request(`/v1/automation/jobs/${templateJobId}`, {
      headers: { Cookie: tb },
    });
    expect(bJob.status).toBe(404);

    const job = await waitJob(templateJobId, ta);
    expect(job.result.version).toBe(1);
    expect(job.result.dossierId).toBe(templateDossier);
    expect(job.result.diffId).toMatch(/[0-9a-f-]{36}/);
    expect(job.diffId).toBe(job.result.diffId);
    expect(job.result.gate.status).toBe("PASS");
    expect(job.result.gate.goldenTpTotal).toBe(2);
    expect(job.result.gate.goldenTpMissed).toBe(0);

    const ensure3 = await app.request(
      "/v1/automation/templates/aviation-risk/ensure",
      {
        method: "POST",
        headers: headers(ta, randomUUID()),
        body: "{}",
      },
    );
    const ensure3Body = await expectStatus(ensure3, 200);
    expect(ensure3Body).toEqual({ dossierId: templateDossier, version: 1 });
  }, 60_000);

  it("航空模板 bootstrap 逐批真实运行：2 Golden TP + 1 未读 FP + 20 正常、sketch<2048B、L2 步骤", async () => {
    const flow = await call(
      "GET",
      `/v1/automation/flows/${templateDossier}`,
      ta,
    );
    expect(flow.activeVersion).toBe(1);
    expect(flow.ir.nodes.length).toBe(11);
    expect(flow.ir.edges.length).toBe(10);
    currentRev = flow.rev;

    const versions = await call(
      "GET",
      `/v1/automation/flows/${templateDossier}/versions`,
      ta,
    );
    expect(versions.items.map((item: any) => item.version)).toEqual([1]);
    expect(versions.items[0].hash).toBe(flow.hash);

    const runs = await call(
      "GET",
      `/v1/automation/flows/${templateDossier}/runs?limit=100`,
      ta,
    );
    expect(runs.items.length).toBe(23);
    expect(
      runs.items.every(
        (run: any) => run.mode === "bootstrap" && run.state === "succeeded",
      ),
    ).toBe(true);

    const labels = (
      await admin.query(
        `select label,count(*)::int n from auto_label
          where account_id=$1 and dossier_id=$2 group by label`,
        [A, templateDossier],
      )
    ).rows as { label: string; n: number }[];
    expect(Object.fromEntries(labels.map((row) => [row.label, row.n]))).toEqual({
      golden_tp: 2,
      fp: 1,
    });
    const labeledOutcomes = (
      await admin.query(
        `select l.run_id,l.rule_id,l.entity_key,o.hit
           from auto_label l
           join auto_outcome o
             on o.account_id=l.account_id and o.run_id=l.run_id
            and o.rule_id=l.rule_id and o.entity_key=l.entity_key
          where l.account_id=$1 and l.dossier_id=$2`,
        [A, templateDossier],
      )
    ).rows;
    expect(labeledOutcomes.length).toBe(3);
    expect(labeledOutcomes.every((row) => row.hit === true)).toBe(true);

    const normalRuns = (
      await admin.query(
        `select count(*)::int n from auto_run r
          where r.account_id=$1 and r.dossier_id=$2 and r.mode='bootstrap'
            and r.state='succeeded'
            and not exists(
              select 1 from auto_outcome o
               where o.account_id=r.account_id and o.run_id=r.run_id and o.hit
            )`,
        [A, templateDossier],
      )
    ).rows[0].n;
    expect(normalRuns).toBe(20);

    const statsCount = (
      await admin.query(
        `select count(*)::int n from auto_node_stats where account_id=$1`,
        [A],
      )
    ).rows[0].n;
    expect(statsCount).toBeGreaterThan(0);
    const badSketch = (
      await admin.query(
        `select count(*)::int n from auto_node_stats
          where account_id=$1
            and (pg_column_size(sketch)>=2048 or octet_length(sketch::text)>=2048)`,
        [A],
      )
    ).rows[0].n;
    expect(badSketch).toBe(0);

    const feed = await call("GET", "/v1/reports", ta);
    expect(Array.isArray(feed.items)).toBe(true);
    expect(feed.risks.length).toBe(1);
    expect(feed.unreadRiskCount).toBe(1);
    expect(feed.nextRiskCursor).toBeNull();
    const risk = feed.risks[0];
    expect(Automation.RiskReport.safeParse(risk).success).toBe(true);
    expect(risk.kind).toBe("automation_risk");
    expect(risk.dossierId).toBe(templateDossier);
    expect(risk.flowVersion).toBe(1);
    expect(risk.ruleId).toBe("delayRisk");
    expect(risk.score).toBe(32);
    expect(risk.threshold).toBe(30);
    expect(risk.unit).toBe("min");
    expect(risk.readAt).toBeNull();
    fpRisk = risk;
    fpIncidentId = risk.incidentId;
    fpRunId = risk.runId;
    fpEntityKey = risk.entityKey;
    fpNodeId = risk.nodeId;

    const runDetail = await call(
      "GET",
      `/v1/automation/flows/${templateDossier}/runs/${fpRunId}`,
      ta,
    );
    expect(runDetail.runId).toBe(fpRunId);
    expect(runDetail.manifestStatus).toBe("frozen");
    expect(runDetail.overlay.schemaVersion).toBe(1);
    expect(runDetail.overlay.mode.mode).toBe("historical_run");
    expect(runDetail.overlay.mode.flowVersion).toBe(1);
    expect(runDetail.overlay.nodes.length).toBe(11);
    expect(runDetail.overlay.edges.length).toBe(10);
    expect(runDetail.coverage.nodes).toBe(11);
    expect(runDetail.coverage.traces).toBeGreaterThan(0);
    for (const node of runDetail.overlay.nodes) {
      expect(node.sketch).not.toBeNull();
      expect(Buffer.byteLength(JSON.stringify(node.sketch), "utf8")).toBeLessThan(
        2048,
      );
    }

    const traces = await call(
      "GET",
      `/v1/automation/flows/${templateDossier}/runs/${fpRunId}/nodes/delayRisk/traces?entityKey=${encodeURIComponent(fpEntityKey)}`,
      ta,
    );
    expect(traces.items.length).toBeGreaterThan(0);
    const selected = traces.items[0];
    expect(selected.trace.entityKey).toBe(fpEntityKey);
    expect(selected.steps.length).toBeGreaterThan(0);
    for (const step of selected.steps)
      expect(Automation.CellTransformStep.safeParse(step).success).toBe(true);
    const baselineStep = selected.steps.find(
      (step: any) => step.op === "lookup_baseline" && step.result === 36,
    );
    expect(baselineStep).toBeTruthy();
    expect(baselineStep.baseline.ref).toMatch(/^[0-9a-f]{64}$/);
    const subStep = selected.steps.find(
      (step: any) =>
        step.op === "sub" &&
        typeof step.result === "number" &&
        [31, 32, 33].includes(step.result),
    );
    expect(subStep).toBeTruthy();
    expect(Array.isArray(subStep.parents)).toBe(true);

    // 跨账号读运行被拒。
    expect(
      (
        await app.request(
          `/v1/automation/flows/${templateDossier}/runs/${fpRunId}`,
          { headers: { Cookie: tb } },
        )
      ).status,
    ).toBe(404);
  }, 60_000);

  it("阈值 30→40 被 BLOCKED_TP_REGRESSION 409 阻断且无法发布", async () => {
    const patch = await call(
      "POST",
      `/v1/automation/flows/${templateDossier}/patches`,
      ta,
      {
        baseVersion: 1,
        expectedRev: 1,
        ops: [
          {
            op: "setParams",
            id: "delayRisk",
            kind: "rule_eval",
            changes: { threshold: 40 },
          },
        ],
      },
      randomUUID(),
    );
    expect(patch.rev).toBe(2);
    expect(patch.changedIds).toContain("delayRisk");
    hash40 = patch.hash;

    const { job, diffId } = await startReplayAndWait(
      templateDossier,
      ta,
      {
        rev: 2,
        baseVersion: 1,
        target: {
          runId: fpRunId,
          ruleId: "delayRisk",
          entityKey: fpEntityKey,
        },
      },
    );
    diffBlockedId = diffId;
    expect(job.diffId).toBe(diffId);
    expect(job.result.status).toBe("BLOCKED_TP_REGRESSION");

    const replay = await call(
      "GET",
      `/v1/automation/flows/${templateDossier}/replays/${diffId}?runId=${fpRunId}`,
      ta,
    );
    expect(replay.summary.draftHash).toBe(hash40);
    expect(replay.summary.releaseGate.status).toBe("BLOCKED_TP_REGRESSION");
    expect(replay.summary.releaseGate.goldenTpTotal).toBe(2);
    expect(replay.summary.releaseGate.goldenTpMissed).toBe(1);
    expect(replay.summary.releaseGate.basisHash).toMatch(/^[0-9a-f]{64}$/);
    expect(replay.summary.target.before).toBe("FP");
    expect(replay.summary.target.after).toBe("TN");
    expect(replay.overlay.schemaVersion).toBe(1);
    expect(replay.overlay.mode.mode).toBe("replay_diff");
    expect(replay.overlay.mode.diffId).toBe(diffId);
    expect(replay.overlay.mode.afterHash).toBe(hash40);
    expect(replay.overlay.mode.beforeNodes.length).toBe(11);
    expect(replay.overlay.mode.beforeEdges.length).toBe(10);
    expect(replay.overlay.nodes.length).toBe(11);
    expect(replay.overlay.mode.summary.releaseGate.status).toBe(
      "BLOCKED_TP_REGRESSION",
    );

    const entities = await call(
      "GET",
      `/v1/automation/flows/${templateDossier}/replays/${diffId}/entities?before=FP&after=TN`,
      ta,
    );
    expect(
      entities.items.some(
        (row: any) =>
          row.runId === fpRunId &&
          row.ruleId === "delayRisk" &&
          row.entityKey === fpEntityKey,
      ),
    ).toBe(true);

    const publishRes = await app.request(
      `/v1/automation/flows/${templateDossier}/publish`,
      {
        method: "POST",
        headers: headers(ta, randomUUID()),
        body: JSON.stringify({
          rev: 2,
          baseVersion: 1,
          diffId,
          draftHash: hash40,
        }),
      },
    );
    const publishBody = await expectStatus(publishRes, 409);
    expect(publishBody.code).toBe("BLOCKED_TP_REGRESSION");
    expect(publishBody.gate.status).toBe("BLOCKED_TP_REGRESSION");
    const versions = await call(
      "GET",
      `/v1/automation/flows/${templateDossier}/versions`,
      ta,
    );
    expect(versions.items.length).toBe(1);
  }, 60_000);

  it("阈值 30→35 通过 PASS 并发布 v2", async () => {
    const patch = await call(
      "POST",
      `/v1/automation/flows/${templateDossier}/patches`,
      ta,
      {
        baseVersion: 1,
        expectedRev: 2,
        ops: [
          {
            op: "setParams",
            id: "delayRisk",
            kind: "rule_eval",
            changes: { threshold: 35 },
          },
        ],
      },
      randomUUID(),
    );
    expect(patch.rev).toBe(3);
    hash35 = patch.hash;
    currentRev = 3;

    const { job, diffId } = await startReplayAndWait(
      templateDossier,
      ta,
      {
        rev: 3,
        baseVersion: 1,
        target: {
          runId: fpRunId,
          ruleId: "delayRisk",
          entityKey: fpEntityKey,
        },
      },
    );
    diffPassId = diffId;
    expect(job.result.status).toBe("PASS");
    const replay = await call(
      "GET",
      `/v1/automation/flows/${templateDossier}/replays/${diffId}?runId=${fpRunId}`,
      ta,
    );
    expect(replay.summary.runCount).toBe(23);
    expect(replay.summary.releaseGate.status).toBe("PASS");
    expect(replay.summary.releaseGate.goldenTpTotal).toBe(2);
    expect(replay.summary.releaseGate.goldenTpMissed).toBe(0);
    expect(replay.summary.target.before).toBe("FP");
    expect(replay.summary.target.after).toBe("TN");
    expect(replay.summary.matrix).toEqual(
      expect.arrayContaining([
        { before: "FP", after: "TN", count: 1 },
        { before: "TP", after: "TP", count: 2 },
      ]),
    );
    expect(replay.overlay.mode.mode).toBe("replay_diff");
    expect(replay.overlay.mode.afterHash).toBe(hash35);

    const published = await call(
      "POST",
      `/v1/automation/flows/${templateDossier}/publish`,
      ta,
      {
        rev: 3,
        baseVersion: 1,
        diffId,
        draftHash: hash35,
      },
      randomUUID(),
    );
    expect(published.flowVersion).toBe(2);
    expect(published.hash).toBe(hash35);
    expect(new Date(published.publishedAt).toString()).not.toBe("Invalid Date");
    const flow = await call(
      "GET",
      `/v1/automation/flows/${templateDossier}`,
      ta,
    );
    expect(flow.activeVersion).toBe(2);
    expect(flow.rev).toBe(3);
    expect(flow.hash).toBe(hash35);
    const versions = await call(
      "GET",
      `/v1/automation/flows/${templateDossier}/versions`,
      ta,
    );
    expect(versions.items.map((item: any) => item.version)).toEqual([2, 1]);
    expect(versions.items[0].hash).toBe(hash35);

    // 跨账号不能发布 A 的流程。
    const bPublish = await app.request(
      `/v1/automation/flows/${templateDossier}/publish`,
      {
        method: "POST",
        headers: headers(tb, randomUUID()),
        body: JSON.stringify({
          rev: 3,
          baseVersion: 1,
          diffId,
          draftHash: hash35,
        }),
      },
    );
    expect(bPublish.status).toBe(404);
  }, 60_000);

  it("/ingest 连续 2 条越界触发新未读站内信且重复幂等；/v1/reports 与 /read 隔离", async () => {
    const entityKey = "2026-12-21|PVG-SZX|CA9001";
    const baseRecord = {
      entityKey,
      metric: "depart_delay_min" as const,
      unit: "min" as const,
      route: "PVG-SZX",
      flightDate: "2026-12-21",
      flightNo: "CA9001",
      leadMinutes: 90,
      rawEvidence: "运营运行导出（测试）：2026-12-21 PVG-SZX CA9001",
    };
    const batch1 = `ingest-${randomUUID()}`;
    const res1 = await app.request(
      `/v1/automation/flows/${templateDossier}/ingest`,
      {
        method: "POST",
        headers: headers(ta, batch1),
        body: JSON.stringify({
          batchId: batch1,
          records: [
            {
              ...baseRecord,
              sourceKey: "ops:2026-12-21:CA9001:delay:t1",
              revision: 1,
              eventTime: "2026-12-21T10:00:00.000Z",
              value: 76,
            },
          ],
        }),
      },
    );
    const receipt1 = await expectStatus(res1, 202);
    expect(receipt1.accepted).toBe(1);
    expect(receipt1.duplicates).toBe(0);
    expect(receipt1.jobId).toBeTruthy();
    const job1 = await waitJob(receipt1.jobId, ta);
    expect(job1.state).toBe("succeeded");
    expect(job1.result.notifications).toBe(0);
    const feedAfterFirst = await call("GET", "/v1/reports", ta);
    expect(feedAfterFirst.risks.length).toBe(1);
    expect(feedAfterFirst.unreadRiskCount).toBe(1);

    const batch2 = `ingest-${randomUUID()}`;
    const secondBody = {
      batchId: batch2,
      records: [
        {
          ...baseRecord,
          sourceKey: "ops:2026-12-21:CA9001:delay:t2",
          revision: 1,
          eventTime: "2026-12-21T10:05:00.000Z",
          value: 77,
        },
      ],
    };
    const res2 = await app.request(
      `/v1/automation/flows/${templateDossier}/ingest`,
      {
        method: "POST",
        headers: headers(ta, batch2),
        body: JSON.stringify(secondBody),
      },
    );
    const receipt2 = await expectStatus(res2, 202);
    const job2 = await waitJob(receipt2.jobId, ta);
    expect(job2.state).toBe("succeeded");
    expect(job2.result.notifications).toBe(1);

    const feed = await call("GET", "/v1/reports", ta);
    expect(feed.risks.length).toBe(2);
    expect(feed.unreadRiskCount).toBe(2);
    expect(feed.nextRiskCursor).toBeNull();
    for (const risk of feed.risks)
      expect(Automation.RiskReport.safeParse(risk).success).toBe(true);
    const newest = feed.risks[0];
    expect(newest.entityKey).toBe(entityKey);
    expect(newest.ruleId).toBe("delayRisk");
    expect(newest.flowVersion).toBe(2);
    expect(newest.threshold).toBe(35);
    expect(newest.score).toBe(41);
    expect(newest.unit).toBe("min");
    expect(newest.readAt).toBeNull();
    expect(newest.href).toContain(encodeURIComponent("2026-12-21|PVG-SZX|CA9001"));
    liveIncidentId = newest.incidentId;
    liveRunId = newest.runId;
    expect(liveIncidentId).not.toBe(fpIncidentId);
    expect(liveRunId).not.toBe(fpRunId);

    // 同键同请求体重发：返回原回执，不产生新任务/新运行/新通知。
    const res2Repeat = await app.request(
      `/v1/automation/flows/${templateDossier}/ingest`,
      {
        method: "POST",
        headers: headers(ta, batch2),
        body: JSON.stringify(secondBody),
      },
    );
    const receipt2Repeat = await expectStatus(res2Repeat, 202);
    expect(receipt2Repeat.jobId).toBe(receipt2.jobId);
    expect(receipt2Repeat.runId).toBe(receipt2.runId);
    // 新 batchId 重发同一份观测：服务端按 sourceKey+revision 去重，200 且返回已有 runIds。
    const batch3 = `ingest-${randomUUID()}`;
    const res3 = await app.request(
      `/v1/automation/flows/${templateDossier}/ingest`,
      {
        method: "POST",
        headers: headers(ta, batch3),
        body: JSON.stringify({ ...secondBody, batchId: batch3 }),
      },
    );
    const receipt3 = await expectStatus(res3, 200);
    expect(receipt3.accepted).toBe(0);
    expect(receipt3.duplicates).toBe(1);
    expect(receipt3.state).toBe("succeeded");
    expect(receipt3.runIds).toEqual([receipt2.runId]);
    await worker.tick();
    const feedStable = await call("GET", "/v1/reports", ta);
    expect(feedStable.risks.length).toBe(2);
    expect(feedStable.unreadRiskCount).toBe(2);

    // 标读只改本账号 read_at，幂等；不改 items，不影响其它通知。
    const readRes = await app.request(`/v1/reports/${fpRisk.id}/read`, {
      method: "POST",
      headers: headers(ta, randomUUID()),
      body: "{}",
    });
    const readBody = await expectStatus(readRes, 200);
    expect(readBody.id).toBe(fpRisk.id);
    expect(readBody.unreadRiskCount).toBe(1);
    expect(new Date(readBody.readAt).toString()).not.toBe("Invalid Date");
    const readAgainRes = await app.request(`/v1/reports/${fpRisk.id}/read`, {
      method: "POST",
      headers: headers(ta, randomUUID()),
      body: "{}",
    });
    const readAgain = await expectStatus(readAgainRes, 200);
    expect(readAgain.readAt).toBe(readBody.readAt);
    expect(readAgain.unreadRiskCount).toBe(1);
    const feedRead = await call("GET", "/v1/reports", ta);
    expect(Array.isArray(feedRead.items)).toBe(true);
    expect(feedRead.items).toEqual(feedStable.items);
    expect(feedRead.risks.length).toBe(2);
    const fpAfter = feedRead.risks.find((risk: any) => risk.id === fpRisk.id);
    const liveAfter = feedRead.risks.find((risk: any) => risk.id === newest.id);
    expect(fpAfter.readAt).toBe(readBody.readAt);
    expect(liveAfter.readAt).toBeNull();
    expect(feedRead.unreadRiskCount).toBe(1);

    // B 账号不可读/标读 A 的通知。
    const bRead = await app.request(`/v1/reports/${fpRisk.id}/read`, {
      method: "POST",
      headers: headers(tb, randomUUID()),
      body: "{}",
    });
    expect(bRead.status).toBe(404);
    const bFeed = await call("GET", "/v1/reports", tb);
    expect(bFeed.items).toEqual([]);
    expect(bFeed.risks).toEqual([]);
    expect(bFeed.unreadRiskCount).toBe(0);
    expect(
      (
        await app.request(
          `/v1/automation/flows/${templateDossier}/runs/${fpRunId}`,
          { headers: { Cookie: tb } },
        )
      ).status,
    ).toBe(404);
  }, 60_000);

  it("5 类哨兵 + Side-Tap 旁路读回", async () => {
    const created = await call(
      "POST",
      "/v1/automation/flows",
      ta,
      { title: "哨兵与旁路验证" },
      randomUUID(),
    );
    const dossierId = created.dossierId;
    const rows = [
      {
        sourceKey: "s1",
        revision: 1,
        eventTime: "2026-12-21T00:00:00.000Z",
        entityKey: "E1",
        metric: "keep",
        value: 10,
        anomaly: 0.1,
      },
      {
        sourceKey: "s1",
        revision: 2,
        eventTime: "2026-12-21T00:00:00.000Z",
        entityKey: "E1",
        metric: "keep",
        value: 20,
        anomaly: 0.2,
      },
      {
        sourceKey: "s2",
        revision: 1,
        eventTime: "2026-12-21T00:05:00.000Z",
        entityKey: "E1",
        metric: "keep",
        value: 25,
        anomaly: 0.2,
      },
      {
        sourceKey: "s3",
        revision: 1,
        eventTime: "2026-12-21T00:06:00.000Z",
        entityKey: "E2",
        metric: "other",
        value: 10.5,
        anomaly: 1.5,
      },
    ];
    const availableAt = new Date(Date.now() - 3_600_000).toISOString();
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]!;
      await admin.query(
        `insert into auto_timeseries_record(account_id,dossier_id,dataset,source_key,
           revision,event_time,available_at,entity_key,metric,value,unit,payload,content_hash)
         values($1,$2,'ops_metrics',$3,$4,$5::timestamptz,$6::timestamptz,$7,$8,$9,'u',$10::jsonb,$11)`,
        [
          A,
          dossierId,
          row.sourceKey,
          row.revision,
          row.eventTime,
          availableAt,
          row.entityKey,
          row.metric,
          row.value,
          JSON.stringify({
            anomaly_score: row.anomaly,
            rawEvidence: `fixture-row-${index}`,
          }),
          sha256Hex(`${dossierId}:${index}:${row.sourceKey}:${row.revision}`),
        ],
      );
    }
    const ops: Automation.FlowPatchOp[] = [
      {
        op: "addNode",
        node: {
          id: "sourceMetrics",
          kind: "source_table",
          title: "指标源",
          inspect: "value",
          config: {
            dataset: "ops_metrics",
            lookbackSec: 86_400,
            fields: [
              { id: "entityKey", type: "text", nullable: false, role: "entity_id" },
              { id: "eventTime", type: "timestamp", nullable: false, role: "event_time" },
              { id: "sourceKey", type: "text", nullable: false },
              { id: "revision", type: "int", nullable: false },
              { id: "metric", type: "text", nullable: false },
              { id: "value", type: "float", nullable: false, role: "metric" },
              {
                id: "anomaly_score",
                type: "float",
                nullable: true,
                role: "anomaly_score",
              },
              {
                id: "rawEvidence",
                type: "text",
                nullable: false,
                role: "raw_evidence",
              },
              { id: "availableAt", type: "timestamp", nullable: false },
            ],
          },
        },
      },
      {
        op: "addNode",
        node: {
          id: "filterMetrics",
          kind: "filter",
          title: "校验与去重",
          config: {
            where: {
              fn: "eq",
              args: [{ col: "metric" }, { lit: "keep" }],
            },
            near: { score: { col: "value" }, cut: 10, margin: 2 },
            dedup: {
              keys: ["entityKey", "eventTime", "sourceKey"],
              orderBy: "revision",
              keep: "last",
            },
          },
        },
      },
      {
        op: "addNode",
        node: {
          id: "deriveMetrics",
          kind: "derive",
          title: "归一化与覆盖",
          inspect: "score_value",
          config: {
            assign: [
              {
                as: { id: "metric", type: "text", nullable: false },
                expr: { lit: "normalized" },
              },
              {
                as: {
                  id: "score_value",
                  type: "float",
                  nullable: true,
                  unit: "u",
                  role: "metric",
                },
                expr: { col: "value" },
              },
            ],
          },
        },
      },
      {
        op: "addNode",
        node: {
          id: "groupMetrics",
          kind: "group_agg",
          title: "按实体汇总",
          config: {
            keys: ["entityKey"],
            measures: [
              { as: "row_count", fn: "count" },
              { as: "score", fn: "last", col: "value" },
            ],
          },
        },
      },
      {
        op: "addNode",
        node: {
          id: "sentinelRisk",
          kind: "rule_eval",
          title: "哨兵测试规则",
          inspect: "score",
          config: {
            ruleId: "sentinelRisk",
            entity: ["entityKey"],
            time: "eventTime",
            score: { col: "score" },
            direction: "high",
            threshold: 20,
            recover: 5,
            nearMargin: 2,
            policy: {
              m: 1,
              n: 1,
              recoverCount: 1,
              cooldownSec: 0,
              flapWindowSec: 3600,
              maxTransitions: 4,
            },
          },
        },
      },
      {
        op: "addNode",
        node: {
          id: "sinkMetrics",
          kind: "alert_sink",
          title: "告警投递",
          config: { channel: "inbox" },
        },
      },
      {
        op: "connect",
        edge: { id: "e-src-filter", from: "sourceMetrics", to: "filterMetrics", port: "out" },
      },
      {
        op: "connect",
        edge: { id: "e-filter-derive", from: "filterMetrics", to: "deriveMetrics", port: "out" },
      },
      {
        op: "connect",
        edge: { id: "e-derive-group", from: "deriveMetrics", to: "groupMetrics", port: "out" },
      },
      {
        op: "connect",
        edge: { id: "e-group-rule", from: "groupMetrics", to: "sentinelRisk", port: "out" },
      },
      {
        op: "connect",
        edge: { id: "e-rule-sink", from: "sentinelRisk", to: "sinkMetrics", port: "out" },
      },
      { op: "setTrigger", trigger: { kind: "manual" } },
      { op: "setTrigger", trigger: { kind: "ingest" } },
      {
        op: "attachTap",
        tap: {
          id: "tapRejected",
          nodeId: "filterMetrics",
          at: "rejected_rows",
          columns: ["entityKey", "value", "metric", "anomaly_score"],
          ttlDays: 7,
        },
      },
      {
        op: "attachTap",
        tap: {
          id: "tapOverwrite",
          nodeId: "deriveMetrics",
          at: "pre_overwrite",
          columns: [],
          ttlDays: 7,
        },
      },
      {
        op: "attachTap",
        tap: {
          id: "tapAggregate",
          nodeId: "groupMetrics",
          at: "pre_aggregate",
          columns: ["entityKey", "value"],
          ttlDays: 7,
        },
      },
    ];
    const patched = await call(
      "POST",
      `/v1/automation/flows/${dossierId}/patches`,
      ta,
      { baseVersion: null, expectedRev: 1, ops },
      randomUUID(),
    );
    expect(patched.rev).toBe(2);
    expect(patched.issues).toEqual([]);

    const job = await startRunAndWait(dossierId, ta, {
      mode: "dry_run",
      rev: 2,
      limit: 200,
    });
    const runId = job.runId ?? job.result.runId;
    expect(runId).toBeTruthy();
    const run = await call(
      "GET",
      `/v1/automation/flows/${dossierId}/runs/${runId}`,
      ta,
    );
    expect(run.overlay.schemaVersion).toBe(1);
    expect(run.overlay.nodes.length).toBe(6);
    const codes = new Set<string>();
    for (const node of run.overlay.nodes) {
      for (const sentinel of node.sentinels) {
        expect(Automation.SentinelView.safeParse(sentinel).success).toBe(true);
        codes.add(sentinel.key.code);
      }
    }
    expect([...codes].sort()).toEqual(
      [
        "AGGREGATION_DROPS_GRANULARITY",
        "COLUMN_OVERWRITTEN",
        "DEDUP_DROPS_CONFLICTING_ROWS",
        "FILTER_DROPS_NEAR_MISS",
        "FILTER_DROPS_OUTLIER",
      ].sort(),
    );

    const badSketch = (
      await admin.query(
        `select count(*)::int n from auto_node_stats ns
           join auto_run r on r.account_id=ns.account_id and r.run_id=ns.run_id
          where ns.account_id=$1 and r.dossier_id=$2
            and (pg_column_size(sketch)>=2048 or octet_length(sketch::text)>=2048)`,
        [A, dossierId],
      )
    ).rows[0].n;
    expect(badSketch).toBe(0);

    // Side-Tap 异步就绪后，通过授权 API 分页读回冻结行。
    const rejectedTap = await call(
      "GET",
      `/v1/automation/flows/${dossierId}/runs/${runId}/nodes/filterMetrics/taps/tapRejected`,
      ta,
    );
    expect(rejectedTap.state).toBe("ready");
    expect(rejectedTap.droppedRows).toBe(0);
    expect(rejectedTap.page.items.length).toBe(2);
    for (const row of rejectedTap.page.items)
      expect(Automation.Row.safeParse(row).success).toBe(true);

    const overwriteTap = await call(
      "GET",
      `/v1/automation/flows/${dossierId}/runs/${runId}/nodes/deriveMetrics/taps/tapOverwrite`,
      ta,
    );
    expect(overwriteTap.state).toBe("ready");
    expect(overwriteTap.page.items.length).toBe(2);

    const aggregateTap = await call(
      "GET",
      `/v1/automation/flows/${dossierId}/runs/${runId}/nodes/groupMetrics/taps/tapAggregate`,
      ta,
    );
    expect(aggregateTap.state).toBe("ready");
    expect(aggregateTap.page.items.length).toBe(2);
    expect(
      aggregateTap.page.items.every(
        (row: any) =>
          typeof row.values.entityKey === "string" &&
          typeof row.values.value === "number",
      ),
    ).toBe(true);
  }, 60_000);

  it("值班证据包控长 ≤2400B、合法 patch 提案与 Magpie 不可用降级", async () => {
    const incidentRes = await app.request(
      `/v1/automation/flows/${templateDossier}/incidents/${fpIncidentId}?run=${fpRunId}&ver=1&focusNode=${fpNodeId}&entity=${encodeURIComponent(fpEntityKey)}`,
      { headers: { Cookie: ta } },
    );
    const incident = await expectStatus(incidentRes, 200);
    expect(Automation.RiskReport.safeParse(incident.report).success).toBe(true);
    expect(incident.report.id).toBe(fpRisk.id);
    expect(incident.report.incidentId).toBe(fpIncidentId);
    expect(incident.bundle).toBeTruthy();
    expect(Automation.OnCallDiagnosticBundle.safeParse(incident.bundle).success).toBe(
      true,
    );
    const bundleBytes = Buffer.byteLength(
      JSON.stringify(incident.bundle),
      "utf8",
    );
    expect(bundleBytes).toBeLessThanOrEqual(BUNDLE_MAX_UTF8_BYTES);
    expect(bundleBytes).toBeLessThanOrEqual(2400);
    expect(incident.bundle.evidence.length).toBeGreaterThan(0);
    expect(incident.bundle.votes.length).toBeGreaterThan(0);
    expect(
      incident.bundle.steps.some(
        (step: any) => step.op === "lookup_baseline" && step.result === 36,
      ),
    ).toBe(true);
    expect(incident.ir.nodes.length).toBe(11);
    expect(incident.overlay.schemaVersion).toBe(1);
    expect(incident.overlay.mode.mode).toBe("historical_run");
    expect(incident.overlay.mode.runId).toBe(fpRunId);
    expect(incident.overlay.mode.flowVersion).toBe(1);
    expect(incident.overlay.nodes.length).toBe(11);
    expect(incident.overlay.nodes.every((node: any) => node.health !== "idle")).toBe(
      true,
    );

    // 深链版本失配被拒绝，不回退到最新版本。
    const mismatch = await app.request(
      `/v1/automation/flows/${templateDossier}/incidents/${fpIncidentId}?run=${fpRunId}&ver=2&focusNode=${fpNodeId}&entity=${encodeURIComponent(fpEntityKey)}`,
      { headers: { Cookie: ta } },
    );
    expect(mismatch.status).toBe(409);
    expect((await parseJson(mismatch)).code).toBe("LINK_MISMATCH");

    const chatKey = randomUUID();
    const chatBody = {
      message: "分析这次预警并给出阈值调整建议",
      rev: currentRev,
      incidentId: fpIncidentId,
      runId: fpRunId,
    };
    const chatStart = await app.request(
      `/v1/automation/flows/${templateDossier}/chat`,
      {
        method: "POST",
        headers: headers(ta, chatKey),
        body: JSON.stringify(chatBody),
      },
    );
    const chatReceipt = await expectStatus(chatStart, 202);
    expect(chatReceipt.jobId).toBeTruthy();
    const chatJob = await waitJob(chatReceipt.jobId, ta);
    expect(chatJob.state).toBe("succeeded");
    expect(chatJob.result.threadId).toMatch(/[0-9a-f-]{36}/);
    expect(Automation.Advice.safeParse(chatJob.result.advice).success).toBe(true);
    expect(chatJob.result.usage).toEqual({
      inputTokens: 123,
      outputTokens: 45,
      known: true,
    });
    expect(chatJob.result.advice.claims.length).toBe(1);
    expect(chatJob.result.advice.claims[0].evidenceIds.length).toBeGreaterThan(0);
    expect(chatJob.result.advice.ops).toEqual([
      {
        op: "setParams",
        id: "delayRisk",
        kind: "rule_eval",
        changes: { threshold: 36 },
      },
    ]);
    expect(chatJob.result.advice.tool).toEqual({
      name: "run_replay_diff",
      targetRunId: fpRunId,
    });
    expect(chatJob.result.preview.candidateHash).toMatch(/^[0-9a-f]{64}$/);
    expect(chatJob.result.bundle).toBeTruthy();
    expect(
      Buffer.byteLength(JSON.stringify(chatJob.result.bundle), "utf8"),
    ).toBeLessThanOrEqual(2400);
    expect(chatJob.result.degraded).toBeUndefined();

    // 同一 Idempotency-Key + 规范请求体返回原回执，不重复建消息。
    const messageCountBefore = (
      await admin.query(
        `select count(*)::int n from auto_message where account_id=$1 and thread_id=$2`,
        [A, chatJob.result.threadId],
      )
    ).rows[0].n;
    const chatRepeat = await app.request(
      `/v1/automation/flows/${templateDossier}/chat`,
      {
        method: "POST",
        headers: headers(ta, chatKey),
        body: JSON.stringify(chatBody),
      },
    );
    const chatRepeatBody = await expectStatus(chatRepeat, 202);
    expect(chatRepeatBody.jobId).toBe(chatReceipt.jobId);
    await worker.tick();
    const messageCountAfter = (
      await admin.query(
        `select count(*)::int n from auto_message where account_id=$1 and thread_id=$2`,
        [A, chatJob.result.threadId],
      )
    ).rows[0].n;
    expect(messageCountAfter).toBe(messageCountBefore);
    expect(messageCountBefore).toBe(2);

    // Magpie 不可用：结构化降级，仍返回证据包与未知用量（不记 0）。
    const degradedStart = await app.request(
      `/v1/automation/flows/${templateDossier}/chat`,
      {
        method: "POST",
        headers: headers(ta, randomUUID()),
        body: JSON.stringify({
          message: "[DEGRADED] 请解读这次预警",
          rev: currentRev,
          incidentId: fpIncidentId,
          runId: fpRunId,
        }),
      },
    );
    const degradedReceipt = await expectStatus(degradedStart, 202);
    const degradedJob = await waitJob(degradedReceipt.jobId, ta);
    expect(degradedJob.state).toBe("succeeded");
    expect(degradedJob.result.degraded).toBe(true);
    expect(String(degradedJob.result.error)).toContain("MAGPIE_UNAVAILABLE");
    expect(degradedJob.result.usage).toEqual({
      inputTokens: null,
      outputTokens: null,
      known: false,
    });
    expect(degradedJob.result.advice.ops).toEqual([]);
    expect(
      degradedJob.result.advice.missing.some((entry: string) =>
        entry.includes("MAGPIE_UNAVAILABLE"),
      ),
    ).toBe(true);
    expect(degradedJob.result.bundle).toBeTruthy();
    expect(
      Buffer.byteLength(JSON.stringify(degradedJob.result.bundle), "utf8"),
    ).toBeLessThanOrEqual(2400);
    expect(magpieCalls.length).toBeGreaterThanOrEqual(2);
  }, 60_000);
});
