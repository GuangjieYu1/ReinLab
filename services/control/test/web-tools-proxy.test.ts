import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { KernelAuth } from "../src/kernel/auth";
import { registerWebToolsProxy } from "../src/model/web-tools-proxy";
import { registerMessagesProxy } from "../src/model/messages-proxy";
import { kernelFixture } from "./kernel-fixture";
import { createSwarmSpendGuard, createSwarmWebToolsPolicy } from "../src/api/app";

const auth = new KernelAuth(generateKeyPairSync("ed25519").privateKey);
const now = 1_800_000_000;
const ids = {
  account: "10000000-0000-4000-8000-000000000001",
  dossier: "20000000-0000-4000-8000-000000000002",
  run: "30000000-0000-4000-8000-000000000003",
};
const token = auth.issue(ids, now);

function app(upstream: (request: Request) => Promise<Response>) {
  const forward = vi.fn(upstream);
  const record = vi.fn(async () => {});
  const hono = new Hono();
  registerWebToolsProxy(hono, {
    auth,
    now: () => now + 1,
    providerBaseUrl: "https://api.deepseek.com",
    providerKey: "host-key",
    feeCny: "0.005000",
    forward,
    record,
  });
  return { hono, forward, record };
}

const post = (hono: Hono, path: string, body: unknown, bearer: string | null = token) =>
  hono.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(bearer ? { authorization: "Bearer " + bearer } : {}) },
    body: JSON.stringify(body),
  });

describe("DeepSeek Search / Fetch 代理", () => {
  it("用宿主密钥转发，只把结果交回内核，不暴露密钥", async () => {
    const { hono, forward } = app(async () =>
      new Response(JSON.stringify({ results: [{ title: "T", url: "https://example.com", snippet: "s" }] }), {
        status: 200,
      }),
    );
    const response = await post(hono, "/llm/deepseek/v1/tools/search", { query: "toolformer", count: 3 });
    expect(response.status).toBe(200);
    expect((await response.json()) as unknown).toMatchObject({ results: [{ url: "https://example.com" }] });
    const request = forward.mock.calls[0][0] as Request;
    expect(request.url).toBe("https://api.deepseek.com/v1/tools/search");
    expect(request.headers.get("authorization")).toBe("Bearer host-key");
    expect(await request.text()).toContain("toolformer");
  });

  it("成功的搜索按次数费入账，空结果不计费", async () => {
    const paid = app(async () => new Response(JSON.stringify({ results: [{ title: "T", url: "u", snippet: "s" }] }), { status: 200 }));
    await post(paid.hono, "/llm/deepseek/v1/tools/search", { query: "q" });
    expect(paid.record).toHaveBeenCalledWith({
      account: ids.account,
      dossier: ids.dossier,
      run: ids.run,
      provider: "deepseek",
      model: "tools-search",
      known: true,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      costCny: "0.005000",
    });
    const empty = app(async () => new Response(JSON.stringify({ results: [] }), { status: 200 }));
    await post(empty.hono, "/llm/deepseek/v1/tools/search", { query: "q" });
    expect(empty.record).not.toHaveBeenCalled();
  });

  it("上游失败时把状态和原因交回，不冒充成功", async () => {
    const { hono, record } = app(async () =>
      new Response(JSON.stringify({ error: { message: "quota exceeded" } }), { status: 429 }),
    );
    const response = await post(hono, "/llm/deepseek/v1/tools/fetch", { url: "https://example.com" });
    expect(response.status).toBe(429);
    expect((await response.json()) as unknown).toMatchObject({
      error: { code: "WEB_PROVIDER_STATUS", message: expect.stringContaining("quota exceeded") },
    });
    expect(record).not.toHaveBeenCalled();
  });

  it("没有运行令牌就不转发", async () => {
    const { hono, forward } = app(async () => new Response("{}", { status: 200 }));
    expect((await post(hono, "/llm/deepseek/v1/tools/search", { query: "q" }, null)).status).toBe(401);
    expect(forward).not.toHaveBeenCalled();
  });
});


async function insertPolicyRun(
  f: Awaited<ReturnType<typeof kernelFixture>>,
  options: { state: string; round?: number; limitRounds?: number; limitMinutes?: number; maxCny?: number },
) {
  const dossierId = randomUUID();
  const runId = randomUUID();
  await f.admin.query(
    "insert into dossier(id,account_id,bench,title,workspace_path,bench_version) values($1::uuid,$2::uuid,'research','策略档案','/data/dossiers/'||$1::text,'2.0.0')",
    [dossierId, f.account],
  );
  await f.admin.query(
    `insert into run(id,account_id,dossier_id,role_id,mode,request_id,state,budget_cny,input)
     values($1::uuid,$2::uuid,$3::uuid,'bench-swarm','swarm',$4,'waiting',$5,'{}'::jsonb)`,
    [runId, f.account, dossierId, randomUUID(), options.maxCny ?? 5],
  );
  const contract = {
    version: 2,
    question: "策略测试",
    mode: "audit",
    targets: [{ targetId: "M17", label: "讲义" }],
    coverageDimensions: [{ id: "original", label: "原件", minVerified: 1 }],
    assetRequirements: [],
    budget: {
      rounds: options.limitRounds ?? 4,
      minutes: options.limitMinutes ?? 30,
      maxConcurrent: 2,
      maxCny: options.maxCny ?? 5,
    },
    deliverySchema: { type: "object" },
  };
  await f.admin.query(
    `insert into swarm_run(account_id,run_id,dossier_id,question,state,round,plan_version,
       limit_rounds,limit_minutes,active_ms,driver_version,contract,started_at)
     values($1,$2,$3,$4,$5,$6,1,$7,$8,$9,2,$10,now())`,
    [
      f.account,
      runId,
      dossierId,
      contract.question,
      options.state,
      options.round ?? 8,
      options.limitRounds ?? 10,
      options.limitMinutes ?? 30,
      0,
      JSON.stringify(contract),
    ],
  );
  return { runId, dossierId };
}

describe("web-tools-proxy：v2 软水位与费用预留", () => {
  it("短约第 1 轮（round=1, limitRounds=1）不被轮次软水位拦死，实际时间软水位仍拦截", async () => {
    const f = await kernelFixture();
    try {
      const { runId } = await insertPolicyRun(f, {
        state: "running",
        round: 1,
        limitRounds: 1,
        limitMinutes: 30,
        maxCny: 5,
      });
      const policy = createSwarmWebToolsPolicy(f.db);
      const allowed = await policy({
        account: f.account,
        run: runId,
        operation: "search",
      });
      expect(allowed.allowed).toBe(true);

      const timed = await insertPolicyRun(f, {
        state: "running",
        round: 1,
        limitRounds: 4,
        limitMinutes: 30,
        maxCny: 5,
      });
      await f.admin.query(
        "update swarm_run set active_ms=$3, active_since=null where account_id=$1 and run_id=$2",
        [f.account, timed.runId, 25 * 60_000],
      );
      const blocked = await policy({
        account: f.account,
        run: timed.runId,
        operation: "search",
      });
      expect(blocked.allowed).toBe(false);
      expect(blocked.code).toBe("SOFT_WATERMARK_BLOCKED");
    } finally {
      await f.close();
    }
  }, 60_000);

  it("批量搜索按子请求数预留、按成功子请求数结算，全部失败则 release", async () => {
    const reserves: any[] = [];
    const settles: any[] = [];
    const releases: any[] = [];
    const spendGuard = {
      reserve: async (input: any) => {
        reserves.push(input);
        return { allowed: true };
      },
      settle: async (input: any) => {
        settles.push(input);
        return {};
      },
      release: async (input: any) => {
        releases.push(input);
        return {};
      },
    };
    let mode: "all" | "partial" | "none" = "all";
    const record = vi.fn(async () => {});
    const hono = new Hono();
    const sentQueries: string[] = [];
    registerWebToolsProxy(hono, {
      auth,
      now: () => now + 1,
      providerBaseUrl: "https://api.deepseek.com",
      providerKey: "host-key",
      feeCny: "0.005000",
      forward: async (request: Request) => {
        const body = JSON.parse(await request.text()) as { query?: string };
        const query = String(body.query ?? "");
        sentQueries.push(query);
        const results =
          mode === "all" || (mode === "partial" && query === "q1")
            ? [{ title: query, url: `https://example.com/${query}` }]
            : [];
        return new Response(JSON.stringify({ results }), { status: 200 });
      },
      record,
      spendGuard,
    });
    const search = () =>
      post(hono, "/llm/deepseek/v1/tools/search", { queries: ["q1", "q2", "q3"] });

    expect((await search()).status).toBe(200);
    expect(sentQueries).toHaveLength(3);
    expect(reserves[0].reservedCny).toBeCloseTo(0.015, 6);
    expect(settles[0].actualCny).toBeCloseTo(0.015, 6);
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({ costCny: "0.015000" }));

    reserves.length = 0;
    settles.length = 0;
    releases.length = 0;
    record.mockClear();
    mode = "partial";
    expect((await search()).status).toBe(200);
    expect(reserves[0].reservedCny).toBeCloseTo(0.015, 6);
    expect(settles[0].actualCny).toBeCloseTo(0.005, 6);
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({ costCny: "0.005000" }));

    reserves.length = 0;
    settles.length = 0;
    releases.length = 0;
    mode = "none";
    expect((await search()).status).toBe(200);
    expect(reserves[0].reservedCny).toBeCloseTo(0.015, 6);
    expect(settles).toHaveLength(0);
    expect(releases).toHaveLength(1);
  }, 60_000);

  it("spendGuard 只约束 v2：非 v2 未配价模型不被 402 误杀，v2 用环境变量费率兜底、无费率才拒绝", async () => {
    const f = await kernelFixture();
    const keys = [
      "MODEL_INPUT_CNY_PER_MILLION",
      "MODEL_OUTPUT_CNY_PER_MILLION",
      "REINLAB_MODEL_INPUT_CNY_PER_MILLION",
      "REINLAB_MODEL_OUTPUT_CNY_PER_MILLION",
    ] as const;
    const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    try {
      const providerBody = {
        content: [{ type: "text", text: "好的" }],
        usage: { input_tokens: 10, output_tokens: 5 },
      };
      const buildProxy = (
        guard: ReturnType<typeof createSwarmSpendGuard>,
        forwarded: ReturnType<typeof vi.fn>,
      ) => {
        const hono = new Hono();
        registerMessagesProxy(hono, {
          auth,
          now: () => now + 1,
          providerBaseUrl: "https://provider.example/anthropic",
          providerKey: "host-key",
          resolve: async () => ({
            api: "anthropic-messages",
            baseURL: "https://provider.example/anthropic",
            apiKey: "provider-key",
            modelId: "unpriced-model",
            price: null,
          }),
          forward: forwarded as never,
          record: async () => {},
          spendGuard: guard,
        });
        return hono;
      };
      const requestProxy = (hono: Hono, bearer: string) =>
        hono.request("/llm/anthropic/v1/messages", {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": bearer },
          body: JSON.stringify({
            model: "unpriced-model",
            max_tokens: 100,
            messages: [{ role: "user", content: "hi" }],
          }),
        });
      for (const key of keys) delete process.env[key];

      const guard = createSwarmSpendGuard(f.db);
      const nonV2Forward = vi.fn(async () =>
        new Response(JSON.stringify(providerBody), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      const nonV2Token = auth.issue(
        { account: f.account, dossier: f.dossier, run: f.run },
        now,
      );
      const nonV2 = await requestProxy(buildProxy(guard, nonV2Forward), nonV2Token);
      expect(nonV2.status).toBe(200);
      expect(nonV2Forward).toHaveBeenCalledTimes(1);

      const { runId } = await insertPolicyRun(f, {
        state: "running",
        round: 1,
        limitRounds: 4,
        limitMinutes: 30,
        maxCny: 5,
      });
      process.env.MODEL_INPUT_CNY_PER_MILLION = "1";
      process.env.MODEL_OUTPUT_CNY_PER_MILLION = "2";
      const v2Forward = vi.fn(async () =>
        new Response(JSON.stringify(providerBody), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      const v2Token = auth.issue(
        { account: f.account, dossier: f.dossier, run: runId },
        now,
      );
      const v2 = await requestProxy(
        buildProxy(createSwarmSpendGuard(f.db), v2Forward),
        v2Token,
      );
      expect(v2.status).toBe(200);
      const hold = await f.admin.query(
        "select reserved_cny, state from swarm_spend_hold where account_id=$1 and run_id=$2",
        [f.account, runId],
      );
      expect(Number(hold.rows[0]?.reserved_cny ?? 0)).toBeGreaterThan(0);
      expect(hold.rows[0]?.state).toBe("unknown");

      for (const key of keys) delete process.env[key];
      const deniedForward = vi.fn(async () =>
        new Response(JSON.stringify(providerBody), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      const denied = await requestProxy(
        buildProxy(createSwarmSpendGuard(f.db), deniedForward),
        v2Token,
      );
      expect(denied.status).toBe(402);
      expect(((await denied.json()) as any).code).toBe("BUDGET_EXCEEDED");
      expect(deniedForward).not.toHaveBeenCalled();
    } finally {
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key] as string;
      }
      await f.close();
    }
  }, 60_000);

  it("80% 软水位（near_limit/finishing）拦截新开 search 与未命中 fetch，返回剩余额度与允许操作", async () => {
    const f = await kernelFixture();
    try {
      const { runId } = await insertPolicyRun(f, {
        state: "near_limit",
        round: 8,
        limitRounds: 10,
        limitMinutes: 10,
        maxCny: 5,
      });
      const policy = createSwarmWebToolsPolicy(f.db);
      const blockedSearch = await policy({
        account: f.account,
        run: runId,
        operation: "search",
      });
      expect(blockedSearch.allowed).toBe(false);
      expect(blockedSearch.code).toBe("SOFT_WATERMARK_BLOCKED");
      expect(blockedSearch.remaining).toMatchObject({ rounds: 3 });
      expect(blockedSearch.allowedOps).toContain("research_query");
      expect(blockedSearch.allowedOps).toContain("research_submit");

      expect(
        (
          await policy({
            account: f.account,
            run: runId,
            operation: "fetch",
            url: "https://example.com/unseen",
          })
        ).allowed,
      ).toBe(false);
      await f.admin.query(
        "insert into swarm_source_hit(account_id,run_id,url,kind) values($1,$2,$3,'search')",
        [f.account, runId, "https://example.com/seen"],
      );
      expect(
        (
          await policy({
            account: f.account,
            run: runId,
            operation: "fetch",
            url: "https://example.com/seen",
          })
        ).allowed,
      ).toBe(true);

      const token = auth.issue({ account: f.account, dossier: f.dossier, run: runId }, now);
      const forward = vi.fn(async () => new Response(JSON.stringify({ results: [] }), { status: 200 }));
      const hono = new Hono();
      registerWebToolsProxy(hono, {
        auth,
        now: () => now + 1,
        providerBaseUrl: "https://api.deepseek.com",
        providerKey: "host-key",
        feeCny: "0.005000",
        forward,
        record: async () => {},
        checkPolicy: policy,
      });
      const response = await post(
        hono,
        "/llm/deepseek/v1/tools/search",
        { query: "q" },
        token,
      );
      expect(response.status).toBe(409);
      const body = (await response.json()) as any;
      expect(body.code).toBe("SOFT_WATERMARK_BLOCKED");
      expect(body.remaining).toMatchObject({ rounds: 3 });
      expect(body.allowedOps).toContain("research_query");
      expect(forward).not.toHaveBeenCalled();

      await f.admin.query(
        "update swarm_run set state='finishing' where account_id=$1 and run_id=$2",
        [f.account, runId],
      );
      expect(
        (
          await policy({
            account: f.account,
            run: runId,
            operation: "search",
          })
        ).allowed,
      ).toBe(false);
    } finally {
      await f.close();
    }
  }, 60_000);

  it("费用预留超预算返回 402 BUDGET_EXCEEDED 不转发；未知用量记 unknown 且 actual_cny=null", async () => {
    const f = await kernelFixture();
    try {
      const { runId } = await insertPolicyRun(f, {
        state: "running",
        round: 1,
        limitRounds: 4,
        limitMinutes: 30,
        maxCny: 0.001,
      });
      const guard = createSwarmSpendGuard(f.db);
      const token = auth.issue({ account: f.account, dossier: f.dossier, run: runId }, now);
      const forward = vi.fn(async () =>
        new Response(JSON.stringify({ results: [{ title: "T", url: "https://example.com" }] }), {
          status: 200,
        }),
      );
      const hono = new Hono();
      registerWebToolsProxy(hono, {
        auth,
        now: () => now + 1,
        providerBaseUrl: "https://api.deepseek.com",
        providerKey: "host-key",
        feeCny: "0.005000",
        forward,
        record: async () => {},
        spendGuard: guard,
      });
      const denied = await post(hono, "/llm/deepseek/v1/tools/search", { query: "q" }, token);
      expect(denied.status).toBe(402);
      const deniedBody = (await denied.json()) as any;
      expect(deniedBody.code).toBe("BUDGET_EXCEEDED");
      expect(forward).not.toHaveBeenCalled();

      const second = await insertPolicyRun(f, {
        state: "running",
        round: 1,
        limitRounds: 4,
        limitMinutes: 30,
        maxCny: 5,
      });
      const requestKey = "unknown-usage-1";
      const reserved = await guard.reserve({
        account: f.account,
        dossier: second.dossierId,
        run: second.runId,
        requestKey,
        reservedCny: 0.005,
      });
      expect(reserved).toMatchObject({ allowed: true });
      await guard.settle({
        account: f.account,
        dossier: second.dossierId,
        run: second.runId,
        requestKey,
        known: false,
        actualCny: null,
      });
      const hold = await f.admin.query(
        "select state, actual_cny from swarm_spend_hold where account_id=$1 and run_id=$2 and request_key=$3",
        [f.account, second.runId, requestKey],
      );
      expect(hold.rows[0]?.state).toBe("unknown");
      expect(hold.rows[0]?.actual_cny).toBeNull();
    } finally {
      await f.close();
    }
  }, 60_000);
});
