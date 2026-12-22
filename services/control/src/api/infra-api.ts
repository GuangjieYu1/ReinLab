/** 主机基础设施 HTTP API：/v1/infra/*（design/prd/56a-settings-infra-gateway-arch.md §5）。 */
import { Hono } from "hono";
import { z } from "zod";
import type { JsonValue } from "@reinlab/contracts";
import { ActionInput, CleanInput, DepConfig } from "@reinlab/contracts";
import type { DepId, IntegrationId } from "@reinlab/contracts";
import { ApiFailure } from "./errors";
import { mutate, mutateExternal, type ApiEnv } from "./context";
import type { Database } from "../db/database";
import { REPO_ROOT, isDepId } from "../infra/deps-config";
import { InfraRegistry, type RegistryOptions } from "../infra/registry";
import {
  INTEGRATION_IDS,
  listIntegrations,
  testIntegration,
  type IntegrationsDeps,
} from "../infra/integrations";
import {
  cleanStorage,
  getStorageView,
  stateRootOf,
  type StorageDeps,
} from "../infra/storage";
import type { SettingsDeps } from "../settings/service";
import type { GatewayRuntimeOptions } from "../settings/gateway";

export type InfraApiOptions = {
  db: Database;
  settings?: SettingsDeps;
  gateway?: GatewayRuntimeOptions;
  kernelHome?: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  repoRoot?: string;
  stateRoot?: string;
  cwd?: string;
  dbPort?: number;
  now?: () => number;
  fetch?: typeof fetch;
  localEnvFile?: string;
  registry?: InfraRegistry;
  registryOptions?: Omit<Partial<RegistryOptions>, "db" | "settings" | "gateway">;
  storage?: Partial<StorageDeps>;
  integrations?: Partial<IntegrationsDeps>;
};

const parseDepId = (raw: string): DepId => {
  if (!isDepId(raw)) throw new ApiFailure("DEPENDENCY_NOT_FOUND", 404, "没有这个依赖组件。");
  return raw;
};

export function registerInfraApi(app: Hono<ApiEnv>, options: InfraApiOptions) {
  const env = options.env ?? process.env;
  const home = options.home;
  const platform = options.platform ?? process.platform;
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const { db } = options;

  const registry =
    options.registry ??
    new InfraRegistry({
      ...(home !== undefined ? { home } : {}),
      env,
      platform,
      repoRoot,
      db,
      ...(options.settings ? { settings: options.settings } : {}),
      ...(options.gateway ? { gateway: options.gateway } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.registryOptions ?? {}),
    });

  const integrationsDeps: IntegrationsDeps = {
    registry,
    ...(home !== undefined ? { home } : {}),
    env,
    platform,
    repoRoot,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.localEnvFile ? { localEnvFile: options.localEnvFile } : {}),
    ...(options.integrations ?? {}),
  };

  const baseStorage: StorageDeps = {
    ...(home !== undefined ? { home } : {}),
    env,
    platform,
    repoRoot,
    ...(options.kernelHome ? { kernelHome: options.kernelHome } : {}),
    ...(options.stateRoot ? { stateRoot: options.stateRoot } : {}),
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.dbPort ? { dbPort: options.dbPort } : {}),
    db,
    ...(options.storage ?? {}),
  };
  // 若未显式给 stateRoot，则用运行时配置推导一次并固定下来。
  const storageDeps: StorageDeps = {
    stateRoot: options.stateRoot ?? baseStorage.stateRoot ?? stateRootOf(baseStorage),
    ...baseStorage,
  };
  storageDeps.stateRoot = options.stateRoot ?? baseStorage.stateRoot ?? stateRootOf(baseStorage);

  // 主机级权限：显式白名单账户 > 本机回环开发态；服务器模式未配置一律 403。
  app.use("/v1/infra/*", async (c, next) => {
    const adminAccount = env.REINLAB_INFRA_ADMIN_ACCOUNT_ID?.trim();
    const accountId = c.get("accountId");
    if (adminAccount) {
      if (accountId !== adminAccount)
        throw new ApiFailure("INFRA_ADMIN_REQUIRED", 403, "当前账户无权访问主机基础设施接口。");
    } else if (env.REINLAB_SERVER_MODE === "1") {
      throw new ApiFailure(
        "INFRA_ADMIN_REQUIRED",
        403,
        "服务器模式必须配置 REINLAB_INFRA_ADMIN_ACCOUNT_ID 才能访问主机基础设施接口。",
      );
    }
    await next();
  });

  app.get("/v1/infra/dependencies", async (c) => {
    const recheck = c.req.query("recheck");
    if (recheck !== undefined && recheck !== "1" && recheck !== "0" && recheck !== "")
      throw new ApiFailure("INVALID_INPUT", 400, "recheck 参数只能是 1。");
    const force = recheck === "1";
    const dependencies = await registry.listDependencies(c.get("accountId"), { force });
    return c.json({ dependencies } as unknown as Record<string, unknown>);
  });

  app.put("/v1/infra/dependencies/:id/config", (c) =>
    mutateExternal(c, db, DepConfig, async (input) => {
      const id = parseDepId(c.req.param("id"));
      const dependency = await registry.updateConfig(id, input, c.get("accountId"));
      return { status: 200 as const, body: dependency as unknown as JsonValue };
    }),
  );

  app.post("/v1/infra/dependencies/:id/action", (c) =>
    mutateExternal(c, db, ActionInput, async (input) => {
      const id = parseDepId(c.req.param("id"));
      const outcome = await registry.runAction(id, input.action, c.get("accountId"));
      return {
        status: outcome.status,
        body: outcome.result as unknown as JsonValue,
      };
    }),
  );

  app.get("/v1/infra/dependencies/:id/logs", async (c) => {
    const id = parseDepId(c.req.param("id"));
    const raw = c.req.query("lines");
    let lines = 80;
    if (raw !== undefined) {
      if (!/^\d+$/.test(raw)) throw new ApiFailure("INVALID_INPUT", 400, "lines 必须是 1–200 的整数。");
      lines = Number(raw);
      if (!Number.isInteger(lines) || lines < 1 || lines > 200)
        throw new ApiFailure("INVALID_INPUT", 400, "lines 必须是 1–200 的整数。");
    }
    const logs = await registry.getLogs(id, lines);
    return c.json(logs as unknown as Record<string, unknown>);
  });

  app.get("/v1/infra/baseline", async (c) => {
    const baseline = await registry.getBaseline(c.get("accountId"));
    return c.json(baseline as unknown as Record<string, unknown>);
  });

  app.get("/v1/infra/integrations", async (c) => {
    const integrations = await listIntegrations(integrationsDeps, c.get("accountId"));
    return c.json(integrations as unknown as Record<string, unknown>);
  });

  app.post("/v1/infra/integrations/:id/test", (c) =>
    mutateExternal(c, db, z.object({}).strict(), async () => {
      const rawId = c.req.param("id");
      if (!INTEGRATION_IDS.includes(rawId as IntegrationId))
        throw new ApiFailure("INTEGRATION_NOT_FOUND", 404, "没有这个集成。");
      const integration = await testIntegration(rawId as IntegrationId, integrationsDeps, c.get("accountId"));
      return { status: 200 as const, body: integration as unknown as JsonValue };
    }),
  );

  app.get("/v1/infra/storage", async (c) => {
    const view = await getStorageView(c.get("accountId"), storageDeps);
    return c.json(view as unknown as Record<string, unknown>);
  });

  app.post("/v1/infra/storage/clean", (c) =>
    mutate(c, db, CleanInput, async (client, input) => {
      const result = await cleanStorage(c.get("accountId"), input.kind, storageDeps, client);
      return { status: 200 as const, body: result as unknown as JsonValue };
    }),
  );
}
