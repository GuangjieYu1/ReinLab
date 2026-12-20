import { describe, expect, it, vi } from "vitest";
import { diffMarkdownSections, diffMarkdownText, stripFootnoteSection } from "./components/workbenches/research/masterDiff";
import { createLiveSwarmAdapter } from "./data/swarm-live";

describe("masterDiff client helper", () => {
  it("produces word-level insert/delete segments and keeps anchors atomic", () => {
    const prev = "未成年人每周游戏时长限制为三小时。[^c1]\n旧版未覆盖租号灰产。";
    const curr = "未成年人每周游戏时长限制为三小时，节假日每晚一小时。[^c2]\n新版补充了租号黑产治理建议。";
    const segs = diffMarkdownText(
      prev,
      curr,
      [{ id: "c1", sourceKeys: ["k1"], label: "通知" }],
      [{ id: "c2", sourceKeys: ["k1"], label: "通知" }],
    );
    const hasDel = segs.some((s) => s.type === "delete" && s.text.includes("旧版"));
    const hasIns = segs.some((s) => s.type === "insert" && s.text.includes("节假日"));
    // 锚点 c1 -> c2 因底层 sourceKeys 同为 k1，视为 equal 且保留新版编号 [^c2]
    const anchorEq = segs.some((s) => s.type === "equal" && s.text.includes("[^c2]"));
    expect(hasDel).toBe(true);
    expect(hasIns).toBe(true);
    expect(anchorEq).toBe(true);
  });

  it("strips footnote definitions cleanly", () => {
    const md = "# 标题\n\n正文一句。[^c1]\n\n[^c1]: 来源说明\n[^c2]: 来源二";
    expect(stripFootnoteSection(md)).toBe("# 标题\n\n正文一句。[^c1]");
  });

  it("diffs section-by-section and paragraph-by-paragraph without raw markdown headings", () => {
    const prev = "# 报告标题\n\n## 结论\n\n第一段保持不变。[^c1]\n\n旧的第二段。\n\n## 依据\n\n依据不变。\n\n[^c1]: 来源";
    const curr = "# 报告标题\n\n## 结论\n\n第一段保持不变。[^c1]\n\n新的第二段。\n\n第三段新增实验对照。[^c2]\n\n## 依据\n\n依据不变。\n\n[^c1]: 来源\n[^c2]: 实验";
    const blocks = diffMarkdownSections(
      prev,
      curr,
      [{ id: "c1", sourceKeys: ["k1"], label: "来源" }],
      [
        { id: "c1", sourceKeys: ["k1"], label: "来源" },
        { id: "c2", sourceKeys: ["k2"], label: "实验" },
      ],
    );
    expect(blocks.map((b) => b.heading)).toEqual(["结论", "依据"]);
    expect(blocks[0].status).toBe("modified");
    expect(blocks[0].paragraphs[0].status).toBe("equal");
    expect(blocks[0].paragraphs[1].status).toBe("modified");
    expect(blocks[0].paragraphs[1].segments.some((s) => s.type === "delete")).toBe(true);
    expect(blocks[0].paragraphs[1].segments.some((s) => s.type === "insert")).toBe(true);
    expect(blocks[0].paragraphs[2].status).toBe("insert");
    expect(blocks[1].status).toBe("equal");
  });
});

describe("createLiveSwarmAdapter selectedRunId guard", () => {
  it("rejects selectedRunId that does not belong to physical dossier instead of falling back to runs[0]", async () => {
    const req = vi.fn(async (_method: string, path: string) => {
      if (path.includes("/dossiers/dos-1/runs")) {
        return { runs: [{ id: "run-a" }, { id: "run-b" }] };
      }
      throw new Error(`unexpected path: ${path}`);
    });
    const adapter = createLiveSwarmAdapter("dos-1", { request: req as any }, "run-foreign");
    await expect(adapter.load()).rejects.toThrow(/不属于当前档案/);
  });
});

