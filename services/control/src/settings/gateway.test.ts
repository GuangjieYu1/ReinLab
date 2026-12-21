import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pg from "pg";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "../db/database";
import { applyMigrations } from "../db/migrate";
import {
  clearMagpieDiscoveryCache,
  createProvider,
  fetchProviderModels,
  listProviders,
  modelSettings,
  patchProvider,
  setDefaultModel,
  setRoleModel,
  testProvider,
  type SettingsDeps,
} from "./service";
import {
  callGatewayChat,
  clearRuntimeMemory,
  getGatewayStatus,
  getUsageSummary,
  parseRateLimitHeaders,
  probeProviderQuota,
  resolveRouteWithFallback,
  shanghaiDayStart,
  shanghaiMonthStart,
} from "./gateway";

const admin = new pg.Pool({
  connectionString:
    process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:55432/reinlab_test",
  max: 3,
});
const pool = new pg.Pool({
  connectionString:
    process.env.TEST_DATABASE_URL_APP ?? "postgres://reinlab_app@127.0.0.1:55432/reinlab_test",
  max: 3,
});
const database = new Database(pool);
const secretsKey = randomBytes(32).toString("base64");

async function newAccount(): Promise<string> {
  const id = randomUUID();
  await admin.query("insert into account(id,display_name) values($1,'settings-test')", [id]);
  return id;
}

async function tempHome(): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), "reinlab-settings-")));
}

const baseModel = (id = "m1", price: any = null) => ({
  id,
  name: id,
  contextWindow: null,
  vision: false,
  reasoning: false,
  price,
});

beforeAll(async () => {
  await applyMigrations(admin, path.resolve("infra/supabase/migrations"));
}, 30000);

beforeEach(() => {
  clearRuntimeMemory();
  clearMagpieDiscoveryCache();
  delete process.env.REINLAB_DISABLE_MAGPIE;
});

afterAll(async () => {
  await pool.end();
  await admin.end();
});

describe("设置网关供应商与合成源", () => {
  it("external_magpie 无 key 也能拉列表与测通（省略 Authorization）", async () => {
    const account = await newAccount();
    const home = await tempHome();
    await mkdir(join(home, ".config/magpie"), { recursive: true, mode: 0o700 });
    await writeFile(
      join(home, ".config/magpie/gateway.json"),
      JSON.stringify({ addr: "127.0.0.1:3425" }),
      { mode: 0o600 },
    );
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const headers = Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [
          k.toLowerCase(),
          v,
        ]),
      );
      seen.push({ url: String(url), headers });
      if (String(url).endsWith("/models")) {
        return Response.json({ data: [{ id: "deepseek-v4.1-flash" }] });
      }
      return Response.json({
        choices: [{ message: { content: "pong" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 5, completion_tokens: 1 },
      });
    }) as unknown as typeof fetch;
    const deps: SettingsDeps = { secretsKey: null, local: null, home, fetch: mockFetch };
    const client = await pool.connect();
    try {
      const models = await fetchProviderModels(client, account, deps, "magpie");
      expect(models.map((m) => m.id)).toContain("deepseek-v4.1-flash");
      const tested = await testProvider(client, account, deps, "magpie", "deepseek-v4.1-flash");
      expect(tested).toMatchObject({ ok: true, model: "deepseek-v4.1-flash" });
      expect(tested.ms).toBeGreaterThanOrEqual(0);
      expect(seen.length).toBeGreaterThanOrEqual(2);
      for (const request of seen) {
        expect(request.url.startsWith("http://127.0.0.1:3425/v1/")).toBe(true);
        expect(request.headers.authorization).toBeUndefined();
        expect(request.headers["x-api-key"]).toBeUndefined();
      }
      const providers = await listProviders(client, account, deps);
      const magpie = providers.find((p) => p.id === "magpie");
      expect(magpie).toMatchObject({
        source: "external_magpie",
        keyState: "set",
        keyHint: null,
      });
    } finally {
      client.release();
    }
  });

  it("合成源只允许策略/额度/型号价格覆写，price=null 清除价格", async () => {
    const account = await newAccount();
    const home = await tempHome();
    const local: SettingsDeps["local"] = {
      id: "local-test",
      label: "本机源",
      api: "openai-chat",
      baseURL: "http://127.0.0.1:9999/v1",
      apiKey: "sk-local-secret-123456",
      models: [baseModel("local-model")],
    };
    const deps: SettingsDeps = { secretsKey, local, home };
    const patched = await database.withAccount(account, (client) =>
      patchProvider(client, account, deps, "local-test", {
        priority: 7,
        enabled: true,
        quotaConfig: { probeKind: "none", monthlyBudgetCny: 50 },
      }),
    );
    expect(patched).toMatchObject({ priority: 7, enabled: true });
    expect(patched.quotaConfig.monthlyBudgetCny).toBe(50);

    const withPrice = await database.withAccount(account, (client) =>
      patchProvider(client, account, deps, "local-test", {
        models: [{ ...baseModel("local-model", { input: 2, output: 8, cacheRead: null }) }],
      }),
    );
    expect(withPrice.models[0]!.price).toEqual({ input: 2, output: 8, cacheRead: null });

    const cleared = await database.withAccount(account, (client) =>
      patchProvider(client, account, deps, "local-test", {
        models: [{ ...baseModel("local-model", null) }],
      }),
    );
    expect(cleared.models[0]!.price).toBeNull();

    await expect(
      database.withAccount(account, (client) =>
        patchProvider(client, account, deps, "local-test", { label: "改名" }),
      ),
    ).rejects.toMatchObject({ code: "INVALID_INPUT", status: 400 });
  });
});

describe("内置网关路由、429 冷却与响应头解析", () => {
  it("解析剩余额度、reset 时长/日期与 429 冷却", () => {
    const now = Date.parse("2026-12-21T10:00:00.000Z");
    const parsed = parseRateLimitHeaders(
      new Headers({
        "x-ratelimit-remaining-requests": "42",
        "x-ratelimit-remaining-tokens": "1000",
        "x-ratelimit-reset-requests": "1.5s",
        "x-ratelimit-reset-tokens": "2026-12-21T10:05:00Z",
      }),
      200,
      now,
    );
    expect(parsed.hasHeaders).toBe(true);
    expect(parsed.remainingRequests).toBe(42);
    expect(parsed.remainingTokens).toBe(1000);
    expect(parsed.resetRequestsAt).toBe(new Date(now + 1500).toISOString());
    expect(parsed.resetTokensAt).toBe("2026-12-21T10:05:00.000Z");
    expect(parsed.cooldownUntil).toBeNull();
    expect(parsed.snapshot).toMatchObject({
      remainingRequests: 42,
      remainingTokens: 1000,
    });

    const limited = parseRateLimitHeaders(
      new Headers({ "retry-after": "30", "x-ratelimit-remaining-requests": "-1" }),
      429,
      now,
    );
    expect(limited.remainingRequests).toBeNull();
    expect(limited.cooldownUntil).toBe(new Date(now + 30_000).toISOString());

    const dateLimited = parseRateLimitHeaders(
      new Headers({ "retry-after": "Mon, 21 Dec 2026 10:02:00 GMT" }),
      429,
      now,
    );
    expect(dateLimited.cooldownUntil).toBe("2026-12-21T10:02:00.000Z");

    const defaultLimited = parseRateLimitHeaders(new Headers(), 429, now);
    expect(defaultLimited.hasHeaders).toBe(false);
    expect(defaultLimited.cooldownUntil).toBe(new Date(now + 60_000).toISOString());
  });

  it("禁用 Magpie 后默认/角色路由回退到启用账户供应商；429 换备用并冷却", async () => {
    const account = await newAccount();
    const home = await tempHome();
    await mkdir(join(home, ".config/magpie"), { recursive: true, mode: 0o700 });
    await writeFile(join(home, ".config/magpie/gateway.json"), JSON.stringify({ addr: "127.0.0.1:3425" }));
    process.env.REINLAB_DISABLE_MAGPIE = "1";

    let nowMs = Date.parse("2026-12-21T10:00:00.000Z");
    const calls: { url: string; auth?: string }[] = [];
    let primaryMode: "429" | "ok" = "429";
    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url: String(url), auth: headers.authorization });
      if (String(url).startsWith("https://primary.example.test")) {
        if (primaryMode === "429")
          return new Response(JSON.stringify({ error: "rate limited" }), {
            status: 429,
            headers: {
              "content-type": "application/json",
              "retry-after": "30",
              "x-ratelimit-remaining-requests": "0",
            },
          });
      }
      if (String(url).startsWith("https://primary.example.test")) {
        return Response.json({
          choices: [{ message: { content: "primary-ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        });
      }
      if (String(url).startsWith("https://backup.example.test")) {
        return Response.json({
          choices: [{ message: { content: "backup-ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        });
      }
      throw new Error(`unexpected fetch ${String(url)}`);
    }) as unknown as typeof fetch;
    const deps: SettingsDeps = { secretsKey, local: null, home, fetch: mockFetch };
    const create = async (label: string, baseURL: string, key: string) => {
      const provider = await database.withAccount(account, (client) =>
        createProvider(client, account, deps, {
          label,
          api: "openai-chat",
          baseURL,
          apiKey: key,
          models: [baseModel("good-model")],
        }),
      );
      return provider;
    };
    const primary = await create("Primary", "https://primary.example.test/v1", "sk-primary-12345678");
    const backup = await create("Backup", "https://backup.example.test/v1", "sk-backup-12345678");
    await database.withAccount(account, (client) =>
      patchProvider(client, account, deps, primary.id, { fallbackProviderId: backup.id }),
    );
    await database.withAccount(account, (client) =>
      setDefaultModel(client, account, deps, `${primary.id}/good-model`),
    );
    await database.withAccount(account, (client) =>
      setRoleModel(client, account, deps, {
        bench: "research",
        role: "assist",
        model: `${primary.id}/good-model`,
      }),
    );
    // 失效的旧 Magpie 默认/角色引用：禁用后发现不到 Magpie，应走候选池。
    await admin.query(
      "insert into settings_default_model(account_id,model) values($1,'magpie/deepseek-v4.1-flash') on conflict(account_id) do update set model=excluded.model",
      [account],
    );
    await admin.query(
      "insert into settings_role_model(account_id,bench,role,model) values($1,'research','assist','magpie/deepseek-v4.1-flash') on conflict(account_id,bench,role) do update set model=excluded.model",
      [account],
    );
    const ctx = {
      db: database,
      settings: deps,
      account,
      bench: "research",
      role: "assist",
      purpose: "research_json" as const,
      now: () => nowMs,
      fetch: mockFetch,
    };
    const fallbackRoutes = await resolveRouteWithFallback(ctx, { bench: "research", role: "assist" });
    expect(fallbackRoutes.length).toBe(2);
    expect(fallbackRoutes.map((r) => r.providerId)).toContain(primary.id);
    expect(fallbackRoutes.map((r) => r.providerId)).toContain(backup.id);
    expect(fallbackRoutes.every((r) => r.providerId !== "magpie")).toBe(true);

    // 重新绑定有效默认/角色模型后再验证主备顺序与 429 切换。
    await database.withAccount(account, (client) =>
      setDefaultModel(client, account, deps, `${primary.id}/good-model`),
    );
    await database.withAccount(account, (client) =>
      setRoleModel(client, account, deps, {
        bench: "research",
        role: "assist",
        model: `${primary.id}/good-model`,
      }),
    );
    const routes = await resolveRouteWithFallback(ctx, { bench: "research", role: "assist" });
    expect(routes[0]!.providerId).toBe(primary.id);
    expect(routes.map((r) => r.providerId)).toContain(backup.id);

    const result = await callGatewayChat(ctx, {
      messages: [{ role: "user", content: "hello" }],
      maxOutputTokens: 16,
      ref: `${primary.id}/good-model`,
    });
    expect(result.providerId).toBe(backup.id);
    expect(result.text).toBe("backup-ok");
    expect(result.costCny).toBeNull(); // 没有价格不编造 0
    expect(calls.filter((c) => c.url.startsWith("https://primary.example.test")).length).toBe(1);
    expect(calls.filter((c) => c.url.startsWith("https://backup.example.test")).length).toBe(1);

    // 同账户同冷却期内再次解析应跳过主供应商；清内存后应从数据库快照恢复冷却。
    clearRuntimeMemory();
    const cooled = await resolveRouteWithFallback(ctx, { bench: "research", role: "assist" });
    expect(cooled[0]!.providerId).toBe(backup.id);
    const status = await getGatewayStatus({ db: database, settings: deps, now: () => nowMs }, account);
    const runtime = status.providers.find((p) => p.id === primary.id)!;
    expect(runtime.cooldownUntil).toBe(new Date(nowMs + 30_000).toISOString());
    expect(runtime.remainingRequests).toBe(0);
    expect(runtime.lastError).toBe("HTTP_429");

    // 冷却结束后恢复主供应商路由。
    nowMs += 30_001;
    primaryMode = "ok";
    const recovered = await resolveRouteWithFallback(ctx, { bench: "research", role: "assist" });
    expect(recovered[0]!.providerId).toBe(primary.id);
    const ok = await callGatewayChat(ctx, {
      messages: [{ role: "user", content: "hello again" }],
      maxOutputTokens: 16,
      ref: `${primary.id}/good-model`,
    });
    expect(ok.providerId).toBe(primary.id);

    const settings = await database.withAccountSnapshot(account, (client) =>
      modelSettings(client, account, deps),
    );
    expect(settings.default).toBe(`${primary.id}/good-model`);
  });
});

describe("额度探针与用量汇总", () => {
  it("probeProviderQuota 按固定源站探测 DeepSeek 余额，origin 不匹配则拒绝", async () => {
    const account = await newAccount();
    const home = await tempHome();
    const calls: string[] = [];
    const mockFetch = (async (url: string | URL | Request) => {
      calls.push(String(url));
      return Response.json({
        is_available: true,
        balance_infos: [{ currency: "CNY", total_balance: "123.45", granted_balance: "0" }],
      });
    }) as unknown as typeof fetch;
    const deps: SettingsDeps = { secretsKey, local: null, home, fetch: mockFetch };
    const provider = await database.withAccount(account, (client) =>
      createProvider(client, account, deps, {
        label: "DeepSeek",
        api: "openai-chat",
        baseURL: "https://api.deepseek.com/v1",
        apiKey: "sk-deepseek-unit-test-key",
        models: [baseModel("deepseek-v4.1-flash")],
        quotaConfig: { probeKind: "deepseek" },
      }),
    );
    const result = await probeProviderQuota(
      { db: database, settings: deps, now: () => Date.parse("2026-12-21T10:00:00Z") },
      account,
      provider.id,
    );
    expect(result.status).toBe("ok");
    expect(result.balances).toEqual([{ unit: "CNY", remaining: 123.45, resetAt: null }]);
    expect(calls).toEqual(["https://api.deepseek.com/user/balance"]);
    expect(JSON.stringify(result)).not.toContain("sk-deepseek-unit-test-key");

    const wrong = await database.withAccount(account, (client) =>
      createProvider(client, account, deps, {
        label: "Wrong origin",
        api: "openai-chat",
        baseURL: "https://example.invalid/v1",
        apiKey: "sk-wrong-origin-key-1234",
        models: [baseModel("m1")],
        quotaConfig: { probeKind: "deepseek" },
      }),
    );
    const before = calls.length;
    const failed = await probeProviderQuota({ db: database, settings: deps }, account, wrong.id);
    expect(failed.status).toBe("failed");
    expect(failed.balances).toEqual([]);
    expect(calls.length).toBe(before);

    const noProbe = await database.withAccount(account, (client) =>
      createProvider(client, account, deps, {
        label: "No probe",
        api: "openai-chat",
        baseURL: "https://api.deepseek.com/v1",
        apiKey: "sk-another-key-123456",
        models: [baseModel("m1")],
      }),
    );
    expect((await probeProviderQuota({ db: database, settings: deps }, account, noProbe.id)).status).toBe(
      "unsupported",
    );
  });

  it("用量汇总：未知费用保留 null、零调用返回零、上海自然日与月界", async () => {
    const account = await newAccount();
    const home = await tempHome();
    const asOf = Date.parse("2026-12-21T17:30:00.000Z"); // 上海 2026-12-22 01:30
    const deps = {
      db: database,
      settings: { secretsKey: null, local: null, home } as SettingsDeps,
      now: () => asOf,
    };
    const empty = await getUsageSummary(deps, account, { range: "7d", groupBy: "provider" });
    expect(empty.totalCalls).toBe(0);
    expect(empty.unknownCalls).toBe(0);
    expect(empty.totalInputTokens).toBe(0);
    expect(empty.totalOutputTokens).toBe(0);
    expect(empty.totalCacheReadTokens).toBe(0);
    expect(empty.totalCostCny).toBe(0);
    expect(empty.rows).toEqual([]);

    const insert = async (input: {
      provider: string;
      model?: string;
      known: boolean;
      input?: number | null;
      output?: number | null;
      cache?: number | null;
      cost?: number | null;
      recordedAt: string;
      purpose?: string | null;
    }) => {
      await admin.query(
        `insert into usage_record(
           account_id,dossier_id,run_id,provider,model,known,input_tokens,output_tokens,
           cache_read_tokens,cache_write_tokens,reasoning_tokens,cost_cny,purpose,recorded_at
         ) values($1,null,null,$2,$3,$4,$5,$6,$7,null,null,$8,$9,$10)`,
        [
          account,
          input.provider,
          input.model ?? "m1",
          input.known,
          input.known ? (input.input ?? null) : null,
          input.known ? (input.output ?? null) : null,
          input.known ? (input.cache ?? null) : null,
          input.known ? (input.cost ?? null) : null,
          input.purpose ?? "research_json",
          input.recordedAt,
        ],
      );
    };
    await insert({
      provider: "p1",
      known: true,
      input: 100,
      output: 50,
      cache: 20,
      cost: 0.01,
      recordedAt: new Date(asOf - 3600_000).toISOString(),
    });
    await insert({
      provider: "p1",
      known: false,
      recordedAt: new Date(asOf - 1800_000).toISOString(),
    });
    await insert({
      provider: "p2",
      model: "m2",
      known: true,
      input: 10,
      output: 5,
      cache: null,
      cost: null,
      recordedAt: new Date(asOf - 7200_000).toISOString(),
    });

    const summary = await getUsageSummary(deps, account, { range: "7d", groupBy: "provider" });
    expect(summary.totalCalls).toBe(3);
    expect(summary.unknownCalls).toBe(2);
    expect(summary.totalInputTokens).toBe(110);
    expect(summary.totalOutputTokens).toBe(55);
    expect(summary.totalCacheReadTokens).toBe(20);
    expect(summary.totalCostCny).toBe(0.01);
    const p1 = summary.rows.find((row) => row.key === "p1")!;
    expect(p1).toMatchObject({
      totalCalls: 2,
      unknownCalls: 1,
      totalInputTokens: 100,
      totalOutputTokens: 50,
      totalCacheReadTokens: 20,
      totalCostCny: 0.01,
    });
    const p2 = summary.rows.find((row) => row.key === "p2")!;
    expect(p2).toMatchObject({ totalCalls: 1, unknownCalls: 1, totalCostCny: null });
    expect(p2.totalInputTokens).toBe(10);

    // 仅未知行：token 与费用全是 null（不是 0）。
    const unknownOnlyAccount = await newAccount();
    await admin.query(
      `insert into usage_record(account_id,dossier_id,run_id,provider,model,known,purpose,recorded_at)
       values($1,null,null,'p1','m1',false,'research_json',$2)`,
      [unknownOnlyAccount, new Date(asOf - 1000).toISOString()],
    );
    const unknownOnly = await getUsageSummary(deps, unknownOnlyAccount, {
      range: "all",
      groupBy: "provider",
    });
    expect(unknownOnly.totalCalls).toBe(1);
    expect(unknownOnly.unknownCalls).toBe(1);
    expect(unknownOnly.totalInputTokens).toBeNull();
    expect(unknownOnly.totalOutputTokens).toBeNull();
    expect(unknownOnly.totalCacheReadTokens).toBeNull();
    expect(unknownOnly.totalCostCny).toBeNull();

    // 上海自然日 / 月界函数与网关状态窗口。
    expect(shanghaiDayStart(asOf).toISOString()).toBe("2026-12-21T16:00:00.000Z");
    expect(shanghaiMonthStart(asOf).toISOString()).toBe("2026-11-30T16:00:00.000Z");
    const janFirstShanghai = Date.parse("2025-12-31T16:30:00.000Z"); // 上海 2026-01-01 00:30
    expect(shanghaiMonthStart(janFirstShanghai).toISOString()).toBe("2025-12-31T16:00:00.000Z");

    const windowAccount = await newAccount();
    const localSdk: SettingsDeps = {
      secretsKey: null,
      home,
      local: {
        id: "loc",
        label: "本机",
        api: "openai-chat",
        baseURL: "http://127.0.0.1:9999/v1",
        apiKey: null,
        models: [baseModel("m1")],
      },
    };
    const dayStart = shanghaiDayStart(asOf).getTime();
    const monthStart = shanghaiMonthStart(asOf).getTime();
    for (const recordedAt of [
      new Date(asOf - 1000).toISOString(),
      new Date(dayStart - 1000).toISOString(),
      new Date(monthStart - 1000).toISOString(),
    ]) {
      await admin.query(
        `insert into usage_record(account_id,dossier_id,run_id,provider,model,known,input_tokens,output_tokens,cost_cny,purpose,recorded_at)
         values($1,null,null,'loc','m1',true,10,5,0.001,'research_json',$2)`,
        [windowAccount, recordedAt],
      );
    }
    const gatewayStatus = await getGatewayStatus(
      { db: database, settings: localSdk, now: () => asOf },
      windowAccount,
    );
    const runtime = gatewayStatus.providers.find((p) => p.id === "loc")!;
    expect(runtime.windows.rolling5h.totalCalls).toBe(2);
    expect(runtime.windows.day.totalCalls).toBe(1);
    expect(runtime.windows.month.totalCalls).toBe(2);
    expect(runtime.windows.month.totalCostCny).toBe(0.002);
  });
});
