/** 设置页 · 模型与内置模型网关（design/prd/56a-settings-infra-gateway-arch.md §5）。 */
import type { Hono } from "hono";
import type { JsonValue } from "@reinlab/contracts";
import { z } from "zod";
import {
  DefaultModelPut,
  ProviderCreate,
  ProviderPatch,
  RoleModelPut,
  UsageQuery,
} from "@reinlab/contracts";
import { mutate, mutateExternal } from "./context";
import { ApiFailure } from "./errors";
import type { Database } from "../db/database";
import {
  createProvider,
  addProviderModels,
  deleteProvider,
  fetchProviderModels,
  modelSettings,
  patchProvider,
  setDefaultModel,
  setRoleModel,
  testProvider,
  type SettingsDeps,
} from "../settings/service";
import {
  getGatewayStatus,
  getUsageSummary,
  probeProviderQuota,
  type GatewayRuntimeOptions,
} from "../settings/gateway";

export function registerSettingsApi(
  app: Hono<any>,
  dependencies: { db: Database; settings: SettingsDeps; gateway?: GatewayRuntimeOptions },
) {
  const { db, settings } = dependencies;
  const gatewayDeps = {
    db,
    settings,
    ...(dependencies.gateway ?? {}),
  };

  app.get("/v1/settings/models", (c) =>
    db.withAccount(c.get("accountId"), async (client) => {
      const body = await modelSettings(client, c.get("accountId"), settings);
      return c.json(body as unknown as Record<string, unknown>);
    }),
  );

  app.get("/v1/settings/gateway/status", async (c) => {
    const status = await getGatewayStatus(gatewayDeps, c.get("accountId"));
    return c.json(status as unknown as Record<string, unknown>);
  });

  app.get("/v1/settings/usage/summary", async (c) => {
    const parsed = UsageQuery.safeParse({
      range: c.req.query("range") || undefined,
      groupBy: c.req.query("groupBy") || undefined,
    });
    if (!parsed.success) throw new ApiFailure("INVALID_INPUT", 400, "用量查询参数无效。");
    const summary = await getUsageSummary(gatewayDeps, c.get("accountId"), parsed.data);
    return c.json(summary as unknown as Record<string, unknown>);
  });

  app.post("/v1/settings/providers/:id/quota", (c) =>
    mutateExternal(c, db, z.object({}).strict(), async () => ({
      status: 200 as const,
      body: (await probeProviderQuota(
        gatewayDeps,
        c.get("accountId"),
        c.req.param("id"),
      )) as unknown as JsonValue,
    })),
  );

  app.post("/v1/settings/providers", (c) =>
    mutate(c, db, ProviderCreate, async (client, input) => ({
      status: 201 as const,
      body: (await createProvider(client, c.get("accountId"), settings, input)) as unknown as JsonValue,
    })),
  );

  app.patch("/v1/settings/providers/:id", (c) =>
    mutate(c, db, ProviderPatch, async (client, input) => ({
      status: 200 as const,
      body: (await patchProvider(client, c.get("accountId"), settings, c.req.param("id"), input as never)) as unknown as JsonValue,
    })),
  );

  app.delete("/v1/settings/providers/:id", (c) =>
    db.withAccount(c.get("accountId"), async (client) => {
      await deleteProvider(client, c.get("accountId"), settings, c.req.param("id"));
      return c.body(null, 204);
    }),
  );

  app.get("/v1/settings/providers/:id/models", (c) =>
    db.withAccount(c.get("accountId"), async (client) => {
      const models = await fetchProviderModels(client, c.get("accountId"), settings, c.req.param("id"));
      return c.json({ models } as unknown as Record<string, unknown>);
    }),
  );

  app.post("/v1/settings/providers/:id/models", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { models?: { id?: unknown; name?: unknown }[] };
    const models = (body.models ?? [])
      .filter((item): item is { id: string; name?: string } => typeof item?.id === "string" && item.id.length > 0)
      .map((item) => ({ id: item.id, ...(typeof item.name === "string" ? { name: item.name } : {}) }));
    if (!models.length) throw new ApiFailure("INVALID_INPUT", 400, "没有要添加的型号。");
    const added = await db.withAccount(c.get("accountId"), (client) =>
      addProviderModels(client, c.get("accountId"), c.req.param("id"), models),
    );
    return c.json({ added });
  });

  app.post("/v1/settings/providers/:id/test", (c) =>
    mutate(c, db, z.object({ model: z.string().min(1).max(160) }).strict(), async (client, input) => {
      const providerId = c.req.param("id");
      const prefix = `${providerId}/`;
      const modelRef = input.model.startsWith(prefix) ? input.model.slice(prefix.length) : input.model;
      return { status: 200 as const, body: (await testProvider(client, c.get("accountId"), settings, providerId, modelRef)) as unknown as JsonValue };
    }),
  );

  app.put("/v1/settings/default-model", (c) =>
    mutate(c, db, DefaultModelPut, async (client, input) => {
      await setDefaultModel(client, c.get("accountId"), settings, input.model);
      return { status: 200 as const, body: { ok: true } };
    }),
  );

  app.put("/v1/settings/role-model", (c) =>
    mutate(c, db, RoleModelPut, async (client, input) => {
      await setRoleModel(client, c.get("accountId"), settings, input);
      return { status: 200 as const, body: { ok: true } };
    }),
  );
}
