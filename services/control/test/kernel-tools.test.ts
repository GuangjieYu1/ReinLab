import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { generateKeyPairSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Database } from "../src/db/database";
import { applyMigrations } from "../src/db/migrate";
import { KernelAuth } from "../src/kernel/auth";
import { KERNEL_TOOLS, registerKernelTools } from "../src/api/kernel-tools";
import { ApiFailure } from "../src/api/errors";
import { launchPlan, materializeLaunch } from "../src/kernel/dsh/launch";

const admin = new pg.Pool({
  connectionString: process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:55432/reinlab_test",
  max: 2,
});
const pool = new pg.Pool({
  connectionString: process.env.TEST_DATABASE_URL_APP ?? "postgres://reinlab_app@127.0.0.1:55432/reinlab_test",
  max: 3,
});
const db = new Database(pool);
const auth = new KernelAuth(generateKeyPairSync("ed25519").privateKey);
const now = 1_800_000_000;
const account = randomUUID();
const dossier = randomUUID();
const runId = randomUUID();
const token = auth.issue({ account, dossier, run: runId }, now);

function build(dispatch = vi.fn(async () => ({ ok: true, dispatched: true }))) {
  const app = new Hono();
  app.onError((error, c) =>
    error instanceof ApiFailure
      ? c.json({ error: error.code }, error.status)
      : c.json({ error: "UNEXPECTED" }, 500),
  );
  registerKernelTools(app, { auth, db, now: () => now + 1, dispatch });
  return { app, dispatch };
}

const call = async (
  app: Hono,
  body: Record<string, unknown>,
  bearer: string | null = token,
) => {
  const response = await app.request("/kernel/tool", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(bearer ? { "x-api-key": bearer } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};

beforeAll(async () => {
  await applyMigrations(admin, resolve("infra/supabase/migrations"));
  await admin.query("insert into account(id) values($1)", [account]);
  await admin.query(
    "insert into dossier(id,account_id,bench,title,workspace_path) values($1::uuid,$2,'research','dsh','/data/dossiers/'||$1::text)",
    [dossier, account],
  );
  await admin.query(
    `insert into run(id,account_id,dossier_id,role_id,mode,request_id,state,budget_cny,input) values($1,$2,$3,'research-read','read',$4,'running',1,'{"chosenPaperId":"arxiv:2302.04761v1"}')`,
    [runId, account, dossier, randomUUID()],
  );
});
afterAll(async () => {
  await pool.end();
  await admin.end();
});

const events = (run: string, action: string) =>
  admin.query("select payload from event where run_id=$1 and action=$2", [run, action]).then((r) => r.rows);

const downloadRun = (await import("node:crypto")).randomUUID();
describe("kernel tool gateway", () => {
  /** 一次下载走一个自己的 run：选定编号不同，审批与资产天然分开。 */
  const runFor = async (chosen: string) => {
    const id = randomUUID();
    await admin.query(
      `insert into run(id,account_id,dossier_id,role_id,mode,request_id,state,budget_cny,input) values($1,$2,$3,'research-read','read',$4,'running',1,$5)`,
      [id, account, dossier, randomUUID(), JSON.stringify(chosen ? { chosenPaperId: chosen } : {})],
    );
    return { id, token: auth.issue({ account, dossier, run: id }, now) };
  };

  it("只读选定这一篇：别的论文、以及同一篇的另一种写法", async () => {
    const dispatch = vi.fn(async () => ({ assetId: "asset-chosen", status: "full_text" }));
    const { app } = build(dispatch);
    const chosenRun = await runFor("arxiv:2403.05521");
    const other = await call(
      app,
      { server: "papers", tool: "fetch", args: { paperId: "arxiv:2404.00001" } },
      chosenRun.token,
    );
    expect(other.status).toBe(409);
    expect(other.body).toMatchObject({ code: "PAPER_NOT_CHOSEN" });
    expect(dispatch).not.toHaveBeenCalled();

    // 同一篇的带版本号写法不另开一张卡。
    const samePaper = await call(
      app,
      { server: "papers", tool: "fetch", args: { paperId: "arXiv:2403.05521v3" } },
      chosenRun.token,
    );
    expect(samePaper.status).toBe(409);
    expect(samePaper.body).toMatchObject({ state: "pending" });
  });

  it.each(["", "choice-1"])("澄清选项 %s 不代替论文 ID，先出具体下载审批，批准前不下载", async (selection) => {
    const dispatch = vi.fn(async () => ({ assetId: "asset-x", status: "full_text" }));
    const { app } = build(dispatch);
    const clarify = await runFor(selection);
    const refused = await call(
      app,
      { server: "papers", tool: "fetch", args: { paperId: "arxiv:2404.00001" } },
      clarify.token,
    );
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ state: "pending" });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("rejects a foreign token and tools outside the reading surface", async () => {
    const { app, dispatch } = build();
    expect((await call(app, { server: "papers", tool: "search", args: {} }, null)).status).toBe(401);
    expect((await call(app, { server: "papers", tool: "search", args: {} }, "nope")).status).toBe(401);
    expect((await call(app, { server: "files", tool: "write", args: {} })).status).toBe(403);
    expect((await call(app, { server: "papers", tool: "delete", args: {} })).status).toBe(403);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("forwards an in-scope read tool and reports the dispatch result", async () => {
    const { app, dispatch } = build(vi.fn(async () => ({ papers: [{ paperId: "W1" }] })));
    const result = await call(app, { server: "papers", tool: "search", args: { query: "toolformer" } });
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ result: { papers: [{ paperId: "W1" }] } });
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ account, dossier, run: runId, server: "papers", tool: "search" }),
    );
  });

  it("shows exactly one download card and only downloads after it is approved", async () => {
    const dispatch = vi.fn(async () => ({ assetId: "asset-1", status: "full_text" }));
    const { app } = build(dispatch);
    const own = await runFor("arxiv:2302.04771");
    const first = await call(app, { server: "papers", tool: "fetch", args: { paperId: "arxiv:2302.04771" } }, own.token);
    expect(first.status).toBe(409);
    expect(first.body).toMatchObject({ state: "pending" });
    const approvalId = (first.body as { approvalId: string }).approvalId;
    expect(dispatch).not.toHaveBeenCalled();

    // The same concrete action asks again but still yields that one card.
    const repeat = await call(app, { server: "papers", tool: "fetch", args: { paperId: "arxiv:2302.04771" } }, own.token);
    expect((repeat.body as { approvalId: string }).approvalId).toBe(approvalId);
    const cards = await admin.query(
      "select count(*)::int n from approval where account_id=$1 and run_id=$2 and effect_key is not null",
      [account, own.id],
    );
    expect(cards.rows[0].n).toBe(1);

    // Not approved yet: passing the id still cannot execute.
    const premature = await call(app, {
      server: "papers",
      tool: "fetch",
      args: { paperId: "arxiv:2302.04771" },
      approvalId,
    }, own.token);
    expect(premature.status).toBe(409);
    expect(dispatch).not.toHaveBeenCalled();

    const decided = await app.request(`/kernel/approvals/${approvalId}/decide`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": own.token },
      body: JSON.stringify({ decision: "approve" }),
    });
    expect((await decided.json()) as { state: string }).toEqual({ state: "approved" });

    const approved = await call(app, {
      server: "papers",
      tool: "fetch",
      args: { paperId: "arxiv:2302.04771" },
      approvalId,
    }, own.token);
    expect(approved.status).toBe(200);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("never downloads twice for one approved action", async () => {
    const dispatch = vi.fn(async () => ({ assetId: "asset-2", status: "full_text" }));
    const { app } = build(dispatch);
    const own = await runFor("arxiv:2302.04772");
    const first = await call(app, { server: "papers", tool: "fetch", args: { paperId: "arxiv:2302.04772" } }, own.token);
    const approvalId = (first.body as { approvalId: string }).approvalId;
    await app.request(`/kernel/approvals/${approvalId}/decide`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": own.token },
      body: JSON.stringify({ decision: "approve" }),
    });
    await call(app, { server: "papers", tool: "fetch", args: { paperId: "arxiv:2302.04772" }, approvalId }, own.token);
    const again = await call(app, {
      server: "papers",
      tool: "fetch",
      args: { paperId: "arxiv:2302.04772" },
      approvalId,
    }, own.token);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ result: { assetId: expect.any(String), reused: true } });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("把工具失败报成错误码加一句原因，而不是只有 KERNEL_TOOL_HTTP_500", async () => {
    const known = build(
      vi.fn(async () => {
        throw new ApiFailure("PAPERS_UPSTREAM_STATUS", 503, "检索来源返回 429，暂不可用。");
      }),
    );
    const upstream = await call(known.app, { server: "papers", tool: "search", args: { query: "x" } });
    expect(upstream.status).toBe(503);
    expect(upstream.body).toMatchObject({
      code: "PAPERS_UPSTREAM_STATUS",
      message: "检索来源返回 429，暂不可用。",
    });

    const silent = vi.spyOn(console, "error").mockImplementation(() => {});
    const unexpected = build(
      vi.fn(async () => {
        throw new Error("boom: unexpected");
      }),
    );
    const crashed = await call(unexpected.app, { server: "papers", tool: "search", args: { query: "x" } });
    expect(crashed.status).toBe(500);
    expect(crashed.body).toMatchObject({ code: "KERNEL_TOOL_FAILED" });
    expect(String((crashed.body as { message: string }).message)).toContain("boom");
    silent.mockRestore();
  });

  it("stops without dispatching when the user rejects the download", async () => {
    const dispatch = vi.fn(async () => ({ ok: true }));
    const { app } = build(dispatch);
    const own = await runFor("arxiv:2302.04773");
    const first = await call(app, { server: "papers", tool: "fetch", args: { paperId: "arxiv:2302.04773" } }, own.token);
    const approvalId = (first.body as { approvalId: string }).approvalId;
    await app.request(`/kernel/approvals/${approvalId}/decide`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": own.token },
      body: JSON.stringify({ decision: "reject" }),
    });
    const rejected = await call(app, {
      server: "papers",
      tool: "fetch",
      args: { paperId: "arxiv:2302.04773" },
      approvalId,
    }, own.token);
    expect(rejected.status).toBe(409);
    expect(dispatch).not.toHaveBeenCalled();
    const poll = await app.request(`/kernel/approvals/${approvalId}`, {
      headers: { "x-api-key": own.token },
    });
    expect((await poll.json()) as { state: string }).toEqual({ state: "rejected" });
  });

  it("课程计划：一次批准既确认计划又入档，不重复索要", async () => {
    const dispatch = vi.fn(async () => ({ ok: true }));
    const { app } = build(dispatch);
    const own = await runFor("");
    const plan = { goal: "两周内理解注意力机制", steps: [{ title: "读原文" }, { title: "手推公式" }] };

    // 未批准：交出确认卡，不写入档案。
    const first = await call(app, { server: "courses", tool: "plan", args: plan }, own.token);
    expect(first.status).toBe(409);
    expect(first.body).toMatchObject({ state: "pending" });
    const approvalId = (first.body as { approvalId: string }).approvalId;
    expect(await events(own.id, "course_plan_created")).toHaveLength(0);

    // 同一份计划重复提交仍返回同一张卡。
    const again = await call(app, { server: "courses", tool: "plan", args: plan }, own.token);
    expect((again.body as { approvalId: string }).approvalId).toBe(approvalId);

    // 批准后同一次动作入档，且只写一次。
    await app.request(`/kernel/approvals/${approvalId}/decide`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": own.token },
      body: JSON.stringify({ decision: "approve" }),
    });
    const archived = await call(app, { server: "courses", tool: "plan", args: plan }, own.token);
    expect(archived.status).toBe(200);
    expect((archived.body as { result?: { state?: string } }).result).toMatchObject({ state: "archived" });
    expect(await events(own.id, "course_plan_created")).toHaveLength(1);

    // 重试不再写入第二份。
    await call(app, { server: "courses", tool: "plan", args: plan }, own.token);
    expect(await events(own.id, "course_plan_created")).toHaveLength(1);
  });

  it("一个 run 的等待超时不会过期另一个 run 的审批", async () => {
    const dispatch = vi.fn(async () => ({ assetId: "asset-scope", status: "full_text" }));
    const { app } = build(dispatch);
    // 两段运行各有一张待批卡：上一段（比如被取消的澄清）等待超时，不能碰这一张。
    const older = await runFor("arxiv:2302.04791");
    const current = await runFor("arxiv:2302.04792");
    const olderCard = (await call(app, { server: "papers", tool: "fetch", args: { paperId: "arxiv:2302.04791" } }, older.token)).body as { approvalId: string };
    const currentCard = (await call(app, { server: "papers", tool: "fetch", args: { paperId: "arxiv:2302.04792" } }, current.token)).body as { approvalId: string };

    // 旧 run 的等待者超时，只能过期自己那张。
    await app.request(`/kernel/approvals/${currentCard.approvalId}/expire`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": older.token },
      body: "{}",
    });

    const stillPending = await admin.query(
      "select id,state from approval where id=$1",
      [currentCard.approvalId],
    );
    expect(stillPending.rows[0]).toMatchObject({ state: "pending" });
    const olderState = await admin.query("select state from approval where id=$1", [olderCard.approvalId]);
    expect(olderState.rows[0]).toMatchObject({ state: "pending" });
  });

  it("审批过期后再次请求同一动作，新建一张卡而不是回 409", async () => {
    const dispatch = vi.fn(async () => ({ assetId: "asset-reask", status: "full_text" }));
    const { app } = build(dispatch);
    const own = await runFor("arxiv:2302.04781");
    const first = await call(app, { server: "papers", tool: "fetch", args: { paperId: "arxiv:2302.04781" } }, own.token);
    const staleId = (first.body as { approvalId: string }).approvalId;
    expect(first.status).toBe(409);

    // 人一直没点：插件把这张卡标成过期。
    await app.request(`/kernel/approvals/${staleId}/expire`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": own.token },
      body: "{}",
    });

    // 同一动作再来一次：必须是新的一张待批卡，让人还能批下来。
    const again = await call(app, { server: "papers", tool: "fetch", args: { paperId: "arxiv:2302.04781" } }, own.token);
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ state: "pending" });
    const freshId = (again.body as { approvalId: string }).approvalId;
    expect(freshId).not.toBe(staleId);

    // 但任何时候只留一张有效卡：旧的过期卡不再算有效。
    const live = await admin.query(
      "select id from approval where account_id=$1 and run_id=$2 and state='pending'",
      [account, own.id],
    );
    expect(live.rows.map((r) => r.id)).toEqual([freshId]);

    // 新卡批下来就能下载。
    await app.request(`/kernel/approvals/${freshId}/decide`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": own.token },
      body: JSON.stringify({ decision: "approve" }),
    });
    const approved = await call(app, {
      server: "papers",
      tool: "fetch",
      args: { paperId: "arxiv:2302.04781" },
      approvalId: freshId,
    }, own.token);
    expect(approved.status).toBe(200);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("已过期的卡不会被当成有效卡：同一动作拿到的永远是当前那张", async () => {
    const dispatch = vi.fn(async () => ({ assetId: "asset-one-live", status: "full_text" }));
    const { app } = build(dispatch);
    const own = await runFor("arxiv:2302.04782");
    const first = await call(app, { server: "papers", tool: "fetch", args: { paperId: "arxiv:2302.04782" } }, own.token);
    const staleId = (first.body as { approvalId: string }).approvalId;
    await app.request(`/kernel/approvals/${staleId}/expire`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": own.token },
      body: "{}",
    });
    const second = await call(app, { server: "papers", tool: "fetch", args: { paperId: "arxiv:2302.04782" } }, own.token);
    const freshId = (second.body as { approvalId: string }).approvalId;
    // 再来一次仍返回新卡，不会退回那张过期卡。
    const third = await call(app, { server: "papers", tool: "fetch", args: { paperId: "arxiv:2302.04782" } }, own.token);
    expect((third.body as { approvalId: string }).approvalId).toBe(freshId);
    // 用过期卡的 id 批不动这一轮。
    const withStale = await call(app, {
      server: "papers",
      tool: "fetch",
      args: { paperId: "arxiv:2302.04782" },
      approvalId: staleId,
    }, own.token);
    expect(withStale.status).toBe(409);
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe("单轮工具上限", () => {
  /** 造 n 条 tool/call：上限按「这一轮」数，没有 dsh_turn 时全部算在这一轮。 */
  const flood = async (run: string, n: number) => {
    for (let i = 0; i < n; i += 1)
      await admin.query(
        `insert into event(account_id,dossier_id,run_id,kind,action,payload,dedupe_key)
         values($1,$2,$3,'dsh','tool/call','{}',$4)`,
        [account, dossier, run, `${run}:flood:${i}`],
      );
  };
  const runOf = async (mode: string) => {
    const id = randomUUID();
    await admin.query(
      `insert into run(id,account_id,dossier_id,role_id,mode,request_id,state,budget_cny,input)
       values($1,$2,$3,$4,$5,$6,'running',1,'{}')`,
      [id, account, dossier, mode === "swarm" ? "bench-swarm" : "research-read", mode, randomUUID()],
    );
    return { id, token: auth.issue({ account, dossier, run: id }, now) };
  };

  it("探索这类会话仍然有上限（保持原样）", async () => {
    const { app } = build(vi.fn(async () => ({ ok: true })));
    const read = await runOf("read");
    await flood(read.id, 81);
    const blocked = await call(
      app,
      { server: "papers", tool: "search", args: { query: "多智能体", source: "arxiv" } },
      read.token,
    );
    expect(blocked.status).toBe(409);
    expect(blocked.body).toMatchObject({ code: "TOOL_CALL_LIMIT" });
  });

  it("群研一回合全队一起干活：不受上限限制，交结论永远能调", async () => {
    const dispatch = vi.fn(async () => ({ ok: true }));
    const { app } = build(dispatch);
    const swarmRun = await runOf("swarm");
    await flood(swarmRun.id, 130);
    // 交结论：必须放行。
    const submitted = await call(
      app,
      { server: "swarm", tool: "submit", args: { kind: "claim", submissionId: "x", claim: {} } },
      swarmRun.token,
    );
    expect(submitted.status).toBe(200);
    // 普通工具在群研里也不该被这个数挡住（全队共用 80 次没有意义）。
    const searched = await call(
      app,
      { server: "papers", tool: "search", args: { query: "多智能体", source: "arxiv" } },
      swarmRun.token,
    );
    expect(searched.status).toBe(200);
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it("研究工具在任何运行里都放行（上限只挡不了的收尾动作）", async () => {
    const dispatch = vi.fn(async () => ({ ok: true }));
    const { app } = build(dispatch);
    const read = await runOf("read");
    await flood(read.id, 90);
    const approach = await call(
      app,
      { server: "swarm", tool: "approach", args: { title: "规模扫描" } },
      read.token,
    );
    expect(approach.status).toBe(200);
  });
});

async function swarmRunWithMembers(
  members: Array<{ id: string; role: string; routeId?: string | null; sessionId?: string | null }>,
  leadSession = "sess-lead",
) {
  const dossierId = randomUUID();
  const id = randomUUID();
  await admin.query(
    "insert into dossier(id,account_id,bench,title,workspace_path) values($1::uuid,$2::uuid,'research','群研','/data/dossiers/'||$1::text)",
    [dossierId, account],
  );
  await admin.query(
    `insert into run(id,account_id,dossier_id,role_id,mode,request_id,state,budget_cny,input)
     values($1::uuid,$2::uuid,$3::uuid,'bench-swarm','swarm',$4,'running',5,'{"query":"q"}'::jsonb)`,
    [id, account, dossierId, randomUUID()],
  );
  const contract = {
    version: 2,
    question: "群研工具测试",
    mode: "audit",
    targets: [{ targetId: "M17", label: "讲义" }],
    coverageDimensions: [{ id: "original", label: "原件", minVerified: 1 }],
    assetRequirements: [],
    budget: { rounds: 4, minutes: 30, maxConcurrent: 2, maxCny: 5 },
    deliverySchema: { type: "object" },
  };
  await admin.query(
    `insert into swarm_run(account_id,run_id,dossier_id,question,state,round,plan_version,
       limit_rounds,limit_minutes,driver_version,contract,lead_session,started_at)
     values($1,$2,$3,'q','running',1,1,4,30,2,$4,$5,now())`,
    [account, id, dossierId, JSON.stringify(contract), leadSession],
  );
  for (const member of members) {
    await admin.query(
      `insert into swarm_meta(account_id,run_id,kind,ref_id,data)
       values($1,$2,'member',$3,$4::jsonb)`,
      [
        account,
        id,
        member.id,
        JSON.stringify({
          role: member.role,
          label: member.id,
          routeId: member.routeId ?? null,
          ...(member.sessionId ? { sessionId: member.sessionId } : {}),
        }),
      ],
    );
  }
  return { id, dossierId, token: auth.issue({ account, dossier: dossierId, run: id }, now) };
}

describe("群研共用感知工具与权限边界", () => {
  it("sensing 只读工具按已核验成员上下文路由，args.member 自报不能冒充其他角色", async () => {
    const dispatch = vi.fn(async () => ({ ok: true }));
    const { app } = build(dispatch);
    const run = await swarmRunWithMembers([
      { id: "r1-scout", role: "researcher", routeId: "r1", sessionId: "sess-r1" },
      { id: "critic", role: "critic", sessionId: "sess-critic" },
    ]);

    const routed = await call(
      app,
      { server: "sensing", tool: "web_search", args: { query: "toolformer", member: "r1-scout" } },
      run.token,
    );
    expect(routed.status).toBe(200);
    expect(routed.body).toEqual({ result: { ok: true } });
    expect(dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        account,
        dossier: run.dossierId,
        run: run.id,
        server: "sensing",
        tool: "web_search",
        member: "r1-scout",
        role: "researcher",
        routeId: "r1",
        sessionId: "sess-r1",
      }),
    );
    expect((dispatch.mock.calls[0][0] as any).args.member).toBe("r1-scout");

    // 自报成 critic，但带的是 r1-scout 的登记会话：拒绝，不转发。
    dispatch.mockClear();
    const wrongSession = await call(
      app,
      {
        server: "sensing",
        tool: "geo_places",
        args: { q: "白川桥", member: "critic", sessionId: "sess-r1" },
      },
      run.token,
    );
    expect(wrongSession.status).toBe(403);
    expect(wrongSession.body).toMatchObject({ code: "KERNEL_MEMBER_SESSION_MISMATCH" });
    expect(dispatch).not.toHaveBeenCalled();

    // 未登记的成员名同样拒绝。
    const ghost = await call(
      app,
      { server: "sensing", tool: "doc_grep", args: { docId: "d1", query: "x", member: "ghost" } },
      run.token,
    );
    expect(ghost.status).toBe(403);
    expect(ghost.body).toMatchObject({ code: "KERNEL_MEMBER_NOT_REGISTERED" });

    // 负责人会话绑定也不接受 self-report 的别的 session。
    const leadMismatch = await call(
      app,
      {
        server: "sensing",
        tool: "doc_section",
        args: { docId: "d1", sessionId: "sess-other" },
      },
      run.token,
    );
    expect(leadMismatch.status).toBe(403);
    expect(leadMismatch.body).toMatchObject({ code: "KERNEL_MEMBER_SESSION_MISMATCH" });

    // 成员作用域令牌优先：args.member=critic 被改写成令牌本人 r1-scout。
    dispatch.mockClear();
    const memberToken = auth.issueMember(
      { account, dossier: run.dossierId, run: run.id },
      { member: "r1-scout", role: "researcher", routeId: "r1", sessionId: "sess-r1" },
      now,
    );
    const scoped = await call(
      app,
      {
        server: "sensing",
        tool: "doc_section",
        args: { docId: "d1", member: "critic", role: "critic" },
      },
      memberToken,
    );
    expect(scoped.status).toBe(200);
    expect(dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        member: "r1-scout",
        role: "researcher",
        routeId: "r1",
      }),
    );
    expect((dispatch.mock.calls.at(-1)![0] as any).args.member).toBe("r1-scout");
    const scopedRoute = await call(
      app,
      {
        server: "sensing",
        tool: "doc_section",
        args: { docId: "d1", member: "critic", routeId: "r9" },
      },
      memberToken,
    );
    expect(scopedRoute.status).toBe(403);
    expect(scopedRoute.body).toMatchObject({ code: "KERNEL_ROUTE_FORBIDDEN" });

    // 次级成员令牌与运行令牌不一致：401。
    const foreignMemberToken = auth.issueMember(
      { account, dossier: run.dossierId, run: randomUUID() },
      { member: "critic", role: "critic" },
      now,
    );
    const mismatch = await app.request("/kernel/tool", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": run.token,
        "x-kernel-member-token": foreignMemberToken,
      },
      body: JSON.stringify({
        server: "sensing",
        tool: "web_search",
        args: { query: "x", member: "critic" },
      }),
    });
    expect(mismatch.status).toBe(401);
    expect(await mismatch.json()).toMatchObject({ code: "KERNEL_MEMBER_TOKEN_INVALID" });
  });

  it("群研不授予 explore.ops 等探索台写权限，只读感知列表不含写工具", async () => {
    expect(KERNEL_TOOLS.sensing).toEqual(
      expect.arrayContaining([
        "web_search",
        "social_search",
        "paper_search",
        "web_fetch",
        "read_link",
        "doc_section",
        "doc_grep",
        "geo_places",
        "geo_route",
        "weather",
        "probe_asset",
      ]),
    );
    for (const forbidden of ["ops", "write", "delete", "profile_write"])
      expect(KERNEL_TOOLS.sensing).not.toContain(forbidden);

    const dispatch = vi.fn(async () => ({ ok: true }));
    const { app } = build(dispatch);
    const run = await swarmRunWithMembers([
      { id: "r1-scout", role: "researcher", routeId: "r1", sessionId: "sess-r1" },
    ]);
    const denied = await call(
      app,
      { server: "explore", tool: "ops", args: { ops: [{ op: "plan.set", patch: { title: "x" } }] } },
      run.token,
    );
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ code: "KERNEL_TOOL_DENIED" });
    expect(dispatch).not.toHaveBeenCalled();

    // 同一枚群研令牌走 sensing.* 仍然正常。
    const allowed = await call(
      app,
      { server: "sensing", tool: "web_search", args: { query: "多智能体", member: "r1-scout" } },
      run.token,
    );
    expect(allowed.status).toBe(200);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("swarm 插件注册感知/探针工具，launch 群研模式禁用内置 tool-web 与 tool-web-fetch", async () => {
    const plugin = await readFile(resolve("plugins/reinlab-swarm-plugin/index.js"), "utf8");
    for (const name of [
      "web_search",
      "web_fetch",
      "sense_social_search",
      "sense_paper_search",
      "sense_read_link",
      "sense_doc_section",
      "sense_doc_grep",
      "sense_geo_places",
      "sense_geo_route",
      "sense_weather",
      "research_probe_asset",
    ])
      expect(plugin, `swarm 插件缺少工具 ${name}`).toContain(`name: "${name}"`);
    expect(plugin).toContain('sensingTools(callForMember, "lead")');
    expect(plugin).toContain("sensingTools(callForMember, memberName)");
    expect(plugin).not.toContain('name: "explore_ops"');

    const writes = new Map<string, string>();
    const plan = launchPlan({
      account: randomUUID(),
      dossier: randomUUID(),
      run: randomUUID(),
      sessionId: "ses_swarm_tools",
      controlUrl: "http://host.docker.internal:3001",
      model: "deepseek-v4-flash",
      maxTokens: 32768,
      mode: "swarm",
      bundler: {
        shimModule: "/app/reinlab/shim.mjs",
        pluginEntry: "file:///opt/reinlab/plugin/index.js",
        swarmPluginEntry: "file:///opt/reinlab/swarm/index.js",
        restrictPatch: "/opt/reinlab/patches/read-restrict.patch.yml",
      },
    });
    await materializeLaunch(plan, "tok_live", {
      write: async (path: string, body: string) => void writes.set(path, body),
      remove: async () => {},
      mkdir: async () => {},
    });
    const patch = writes.get(plan.paths.patchFile) ?? "";
    expect(patch).toMatch(/- id: tool-web\n\s+disabled: true/);
    expect(patch).toMatch(/- id: tool-web-fetch\n\s+disabled: true/);
    expect(patch).toContain("reinlab-swarm");
  });
});



describe("第三批：Lead 专有工具与探针同门禁", () => {
  it("coverage/status/narrative/deliver 只给已核验 Lead，成员冒用与省略均拒绝", async () => {
    const dispatch = vi.fn(async () => ({ ok: true }));
    const { app } = build(dispatch);
    const run = await swarmRunWithMembers([
      { id: "critic", role: "critic", sessionId: "sess-critic" },
      { id: "r1-scout", role: "researcher", routeId: "r1", sessionId: "sess-r1" },
    ]);
    for (const tool of ["coverage", "status", "narrative", "deliver"]) {
      const omitted = await call(
        app,
        { server: "swarm", tool, args: {} },
        run.token,
      );
      expect(omitted.status).toBe(403);
      expect(omitted.body).toMatchObject({ code: "KERNEL_LEAD_ONLY" });
      const spoofed = await call(
        app,
        {
          server: "swarm",
          tool,
          args: { member: "critic", role: "lead", sessionId: "sess-critic" },
        },
        run.token,
      );
      expect(spoofed.status).toBe(403);
      expect(spoofed.body).toMatchObject({ code: "KERNEL_LEAD_ONLY" });
    }
    expect(dispatch).not.toHaveBeenCalled();
    const allowed = await call(
      app,
      {
        server: "swarm",
        tool: "coverage",
        args: { member: "lead", sessionId: "sess-lead" },
      },
      run.token,
    );
    expect(allowed.status).toBe(200);
    expect(dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        server: "swarm",
        tool: "coverage",
        member: "lead",
        role: "lead",
        sessionId: "sess-lead",
      }),
    );
  });

  it("swarm.probe 与 sensing.probe_asset 同门禁：冒用、跨路线与省略都拒绝，任务绑定透传", async () => {
    const dispatch = vi.fn(async () => ({ ok: true }));
    const { app } = build(dispatch);
    const run = await swarmRunWithMembers([
      { id: "r1-scout", role: "researcher", routeId: "r1", sessionId: "sess-r1" },
      { id: "critic", role: "critic", sessionId: "sess-critic" },
    ]);
    const entries = [
      { server: "swarm", tool: "probe" },
      { server: "sensing", tool: "probe_asset" },
    ];
    for (const entry of entries) {
      const omitted = await call(app, { ...entry, args: { kind: "url", url: "https://example.com" } }, run.token);
      expect(omitted.status, JSON.stringify({ entry, body: omitted.body })).toBe(403);
      expect(omitted.body).toMatchObject({ code: "KERNEL_MEMBER_REQUIRED" });

      // 冒用 critic 的名字但带 r1-scout 会话：拒绝。
      const spoof = await call(
        app,
        {
          ...entry,
          args: {
            kind: "url",
            url: "https://example.com",
            member: "critic",
            sessionId: "sess-r1",
          },
        },
        run.token,
      );
      expect(spoof.status).toBe(403);
      expect(spoof.body).toMatchObject({ code: "KERNEL_MEMBER_SESSION_MISMATCH" });

      // 跨路线：r1 的成员带 r2 的 route_id 被拒。
      const cross = await call(
        app,
        {
          ...entry,
          args: {
            kind: "url",
            url: "https://example.com",
            member: "r1-scout",
            route_id: "r2",
          },
        },
        run.token,
      );
      expect(cross.status).toBe(403);
      expect(cross.body).toMatchObject({ code: "KERNEL_ROUTE_FORBIDDEN" });

      // 合法调用：上下文按登记身份与任务绑定，args 自报 role 被清除。
      const ok = await call(
        app,
        {
          ...entry,
          args: {
            kind: "readable_webpage",
            url: "https://example.com/page",
            member: "r1-scout",
            task_id: "task-9",
            role: "lead",
            route_id: "r1",
          },
        },
        run.token,
      );
      expect(ok.status).toBe(200);
      expect(dispatch).toHaveBeenLastCalledWith(
        expect.objectContaining({
          server: entry.server,
          tool: entry.tool,
          member: "r1-scout",
          role: "researcher",
          routeId: "r1",
          taskId: "task-9",
          sessionId: "sess-r1",
        }),
      );
      const lastArgs = (dispatch.mock.lastCall?.[0] as any)?.args;
      expect(lastArgs.member).toBe("r1-scout");
      expect(lastArgs.role).toBeUndefined();
    }
  });
});
