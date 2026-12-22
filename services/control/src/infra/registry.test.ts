import { chmod, mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InfraBaseline } from "@reinlab/contracts";
import { DEP_IDS, depsConfigPath, readConfig, replaceConfig, resolveDependency } from "./deps-config";
import { buildMcpSnippets, listIntegrations } from "./integrations";
import { InfraRegistry, sanitizeLogLine } from "./registry";

const createdDirs: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "reinlab-infra-test-")));
  createdDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (createdDirs.length) {
    const dir = createdDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("deps-config 4 层路径优先级与原子写", () => {
  it("遵守 deps.json > env > vendor > legacy 优先级，显式失效路径不静默回落", async () => {
    const home = await makeTempHome();
    const repoRoot = join(home, "repo");
    const vendorDir = join(home, ".local/share/reinlab/vendor/kimodo.cpp");
    const envDir = join(home, "env-kimodo");
    const overrideDir = join(home, "override-kimodo");
    await mkdir(join(repoRoot, "experiments/kimodo.cpp"), { recursive: true });
    await mkdir(vendorDir, { recursive: true });
    await mkdir(envDir, { recursive: true });
    await mkdir(overrideDir, { recursive: true });

    // 1. vendor 优先于 legacy
    const rVendor = await resolveDependency("kimodo", { home, repoRoot, env: {} });
    expect(rVendor.source).toBe("vendor");
    expect(rVendor.path).toBe(vendorDir);

    // 2. env 优先于 vendor
    const rEnv = await resolveDependency("kimodo", { home, repoRoot, env: { REINLAB_KIMODO_DIR: envDir } });
    expect(rEnv.source).toBe("env");
    expect(rEnv.path).toBe(envDir);

    // 3. deps.json 显式配置优先于 env，权限 0600
    await replaceConfig("kimodo", { path: overrideDir }, { home, repoRoot, env: {} });
    const cfgStat = await stat(depsConfigPath({ home }));
    expect(cfgStat.mode & 0o777).toBe(0o600);
    const rConfig = await resolveDependency("kimodo", { home, repoRoot, env: { REINLAB_KIMODO_DIR: envDir } });
    expect(rConfig.source).toBe("config");
    expect(rConfig.path).toBe(overrideDir);

    // 4. 显式失效路径如实报告 missing，不静默回落
    const deadPath = join(home, "does-not-exist");
    await replaceConfig("kimodo", { path: deadPath }, { home, repoRoot, env: {} });
    const rMissing = await resolveDependency("kimodo", { home, repoRoot, env: { REINLAB_KIMODO_DIR: envDir } });
    expect(rMissing.source).toBe("config");
    expect(rMissing.exists).toBe(false);
    expect(rMissing.path).toBe(deadPath);

    // 5. 空对象清除覆盖
    await replaceConfig("kimodo", {}, { home, repoRoot, env: {} });
    const cfg = await readConfig({ home });
    expect(cfg.dependencies.kimodo).toBeUndefined();
  });
});

describe("InfraRegistry 17 项基线与 Linux 降级", () => {
  it("导出 17 项唯一基线并通过 InfraBaseline Schema v1 校验，Linux 无桌面优雅降级", async () => {
    const home = await makeTempHome();
    const repoRoot = join(home, "repo");
    await mkdir(repoRoot, { recursive: true });
    await writeFile(join(repoRoot, "package.json"), JSON.stringify({ engines: { node: "22.x" } }));

    const registry = new InfraRegistry({
      home,
      repoRoot,
      platform: "linux",
      env: { REINLAB_DISABLE_MAGPIE: "1", PATH: "" },
      fetch: async () => new Response("", { status: 503 }),
      runCommand: async () => ({ code: 127, stdout: "", stderr: "not found" }),
      probes: {
        blender: () => ({ status: "missing", detectedVersion: null, resolvedPath: null }),
      },
      openmaicHealth: async () => false,
      kimodoStatus: async () => ({
        availableSkeletons: [],
        worker: "stopped",
        activeSkeleton: null,
        reasons: { soma: "missing", g1: "missing" },
      }),
      linkReaderStatus: async () => ({
        cdp: { available: false, url: null },
        opencli: { installed: false, bin: null, version: null, bridgeConnected: false },
        galleryDl: { installed: false, bin: null },
        ytDlp: { installed: false, bin: null },
      } as never),
      magpieDiscover: async () => null,
      gatewayStatus: async () => ({ asOf: new Date().toISOString(), providers: [] }),
    });

    const baseline = await registry.getBaseline(undefined, { force: true });
    const parsed = InfraBaseline.parse(baseline);
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.dependencies.map((d) => d.id)).toEqual([...DEP_IDS].sort());
    const magpie = parsed.dependencies.find((d) => d.id === "magpie_external");
    expect(magpie?.status).toBe("not_applicable");
  });

  it("日志脱敏过滤凭据与 URL 查询参数", () => {
    const line = "Authorization: Bearer sk-secret1234567890 https://restapi.amap.com/v3/geocode?key=abcd1234&address=x";
    const clean = sanitizeLogLine(line);
    expect(clean).not.toContain("sk-secret1234567890");
    expect(clean).not.toContain("abcd1234");
  });
});

describe("integrations 脱敏与 MCP 配置生成", () => {
  it("只返回白名单 key 状态与脱敏 hint，不泄露明文；MCP 生成三套片段", async () => {
    const home = await makeTempHome();
    const cfgDir = join(home, ".config/reinlab");
    await mkdir(cfgDir, { recursive: true, mode: 0o700 });
    const envPath = join(cfgDir, "local.env");
    await writeFile(
      envPath,
      [
        "AMAP_KEY=amap-test-secret-9876",
        "REINLAB_SECRETS_KEY=super-master-secret-key-0001",
        "UNRELATED_TOKEN=should-never-appear",
      ].join("\n") + "\n",
      { mode: 0o600 },
    );
    await chmod(envPath, 0o600);

    const registry = new InfraRegistry({
      home,
      repoRoot: home,
      env: {},
      platform: "linux",
      fetch: async () => new Response("", { status: 503 }),
      runCommand: async () => ({ code: 127, stdout: "", stderr: "not found" }),
      linkReaderStatus: async () => ({
        cdp: { available: false, url: null },
        opencli: { installed: false, bin: null, version: null, bridgeConnected: false },
        galleryDl: { installed: false, bin: null },
        ytDlp: { installed: false, bin: null },
      } as never),
    });

    const list = await listIntegrations({
      home,
      repoRoot: home,
      env: {},
      platform: "linux",
      registry,
    });

    const raw = JSON.stringify(list);
    expect(raw).not.toContain("amap-test-secret-9876");
    expect(raw).not.toContain("super-master-secret-key-0001");
    expect(raw).not.toContain("should-never-appear");

    const amap = list.items.find((i) => i.id === "amap");
    expect(amap?.keys[0]).toEqual({ name: "AMAP_KEY", configured: true, hint: "…9876" });
    const secrets = list.items.find((i) => i.id === "secrets");
    expect(secrets?.keys[0]).toEqual({ name: "REINLAB_SECRETS_KEY", configured: true, hint: null });

    const snippets = buildMcpSnippets({ nodeBin: "/opt/node/bin/node", serverPath: "/srv/reinlab/tooling/mcp-research/server.mjs" });
    expect(snippets.codex).toContain("/opt/node/bin/node");
    expect(snippets.claude).toContain("mcpServers");
    expect(snippets.antigravity).toContain("reinlab-research");
  });
});
