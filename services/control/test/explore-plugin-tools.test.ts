import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import * as linkReader from "../src/explore/link-reader";
import * as sensingLinks from "../src/sensing/links";

/**
 * 插件是模型看到的工具清单：漏一个，助手就用不了那条能力；多删一段代码更是静默少能力。
 * 这里做一次静态体检——工具名齐全、每个都有说明、后端也有同名能力。
 */
const PLUGIN = resolve("plugins/reinlab-read-plugin/index.js");

/** 助手应该拿到的探索台工具（和 kernel-tools 的 KERNEL_TOOLS.explore 对齐）。 */
const EXPECTED_EXPLORE_TOOLS = [
  "explore_get",
  "explore_ops",
  "explore_view",
  "explore_undo",
  "explore_weather",
  "explore_sun",
  "explore_light",
  "explore_pending",
  "explore_profiles",
  "explore_profile_write",
  "explore_refs",
  "explore_ref_add",
  "explore_ref_view",
  "explore_ref_remove",
  "explore_read_link",
  "explore_social_search",
  "explore_link_status",
  "explore_swarm_delegate",
  "explore_usage",
  "explore_book",
  "explore_places",
  "explore_route",
];

describe("探索台插件工具清单", () => {
  it("工具名齐全，且 node 能解析这个文件", async () => {
    const source = await readFile(PLUGIN, "utf8");
    for (const tool of EXPECTED_EXPLORE_TOOLS)
      expect(source, `缺少工具 ${tool}`).toContain(`name: "${tool}"`);
    // 每个探索台工具都带说明（模型靠说明决定用哪个）。
    const blocks = source.split('defineTool({').slice(1);
    for (const block of blocks) {
      const name = /name: "([a-z_]+)"/.exec(block)?.[1] ?? "";
      if (!name.startsWith("explore_")) continue;
      expect(block, `${name} 缺 description`).toContain("description:");
    }
  });

  it("后端也真的开放了这些工具", async () => {
    const kernel = await readFile(resolve("services/control/src/api/kernel-tools.ts"), "utf8");
    const listed = /explore: \[([\s\S]*?)\]/.exec(kernel)?.[1] ?? "";
    for (const tool of EXPECTED_EXPLORE_TOOLS)
      expect(listed, `kernel-tools 没开放 ${tool.replace("explore_", "")}`).toContain(
        `"${tool.replace("explore_", "")}"`,
      );
  });

  it("探索台工具只在 explore 模式注册，不会串到精读", async () => {
    const source = await readFile(PLUGIN, "utf8");
    expect(source).toContain('if (config.mode === "explore")');
    // 精读模式不该拿到改计划的工具。
    const readOnlySide = source.slice(0, source.indexOf('if (config.mode === "explore")'));
    expect(readOnlySide).not.toContain('name: "explore_ops"');
  });
});

describe("探索台与群研共用感知实现", () => {
  it("探索台链接工具直接复用 sensing/links，原导出签名与行为保持兼容", () => {
    expect(linkReader.readExploreLink).toBe(sensingLinks.readExploreLink);
    expect(linkReader.searchSocialPosts).toBe(sensingLinks.searchSocialPosts);
    expect(linkReader.detectPlatform).toBe(sensingLinks.detectPlatform);
    expect(linkReader.assertPublicHttpUrl).toBe(sensingLinks.assertPublicHttpUrl);
    expect(linkReader.assertPublicUrl).toBe(sensingLinks.assertPublicUrl);
    expect(linkReader.detectPlatform("https://www.xiaohongshu.com/explore/1")).toBe("小红书");
    expect(linkReader.assertPublicHttpUrl("https://example.com/path").href).toBe(
      "https://example.com/path",
    );
    expect(() => linkReader.assertPublicHttpUrl("http://127.0.0.1/private")).toThrow(/内网|本机/);
  });

  it("探索台深读/地点工具仍在插件与后端开放，群研插件走同一套 sensing 只读能力", async () => {
    const readPlugin = await readFile(PLUGIN, "utf8");
    const swarmPlugin = await readFile(
      resolve("plugins/reinlab-swarm-plugin/index.js"),
      "utf8",
    );
    for (const name of ["explore_read_link", "explore_social_search", "explore_places", "explore_route"])
      expect(readPlugin).toContain(`name: "${name}"`);
    for (const name of [
      "web_fetch",
      "sense_read_link",
      "sense_geo_places",
      "sense_geo_route",
      "research_probe_asset",
    ])
      expect(swarmPlugin).toContain(`name: "${name}"`);
    const kernel = await readFile(resolve("services/control/src/api/kernel-tools.ts"), "utf8");
    const listed = /sensing: \[([\s\S]*?)\]/.exec(kernel)?.[1] ?? "";
    for (const tool of [
      "web_search",
      "web_fetch",
      "read_link",
      "doc_section",
      "doc_grep",
      "geo_places",
      "geo_route",
      "weather",
      "probe_asset",
    ])
      expect(listed).toContain(`"${tool}"`);
  });
});

