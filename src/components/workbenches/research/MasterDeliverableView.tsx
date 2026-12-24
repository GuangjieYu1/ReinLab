// 研究台 Tab 1：定稿（WSJ / NYT 社论研报版式，55-redesign + 55a §2 & §6）。
// 1. 工具栏默认收起为报头右上角轻按钮（点击「工具 ▾」再展开版本/变更摘要/Diff/导出/重编/新行动）；
// 2. 自动提炼精炼报刊主标题 + 导语 Deck（绝不把 200 字原始提示词硬塞进 H1）；
// 3. 左侧固定目录与速览栏 + 核心提要卡 + 正文与「适用条件/范围」元信息分层排版 + 精确行内引文穿透与逐段红绿 Diff。
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Research } from "../../../../packages/contracts/src/index";
import {
  triggerBlobDownload,
  type ResearchCaseClient,
} from "../../../data/research-case-live";
import { diffMarkdownSections } from "./masterDiff";
import SkillComposer from "./SkillComposer";
import { CopyButton } from "../../rhine/micro";

const TRIGGER_ZH: Record<Research.Trigger, string> = {
  swarm: "群研自动融合",
  lab: "自研实验融合",
  manual: "手动重编",
  lazy: "历史案卷首编",
  restore: "版本回退",
};

const ANCHOR_SPLIT = /(\[\^[A-Za-z0-9_-]+\])/g;
const INITIAL_GAP_LIMIT = 5;

function fmtDateCN(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** 清洗冗长的原始群研提示词为报刊风格主标题，保证 H1 永远凝练好看。 */
function formatEditorialHeadline(raw: string, upstreamTitle?: string | null): string {
  let s = raw.replace(/\s+/g, " ").trim();
  s = s.replace(/^(?:委托|补查缺口|课程群研|研究课题)[：:\s]+/, "").trim();
  s = s.replace(/[（(][a-z][a-z0-9_]*\.[a-z0-9_.-]+[）)]/gi, "").trim();
  const cut = s.search(/(?:[。；;]\s*(?:需覆盖|请覆盖|要求|请重点|并输出|1[)）\.、])|[：:]\s*1[)）\.、]|需覆盖[：:]|请覆盖[：:]|[，,]\s*(?:重点从|重点核|重点查|聚焦于?|优先从?|结合|主要从|并重点|并输出|要求))/);
  if (cut >= 6) s = s.slice(0, cut).trim();
  s = s.replace(/[。；;：:，,\s]+$/, "").trim();
  if (s.length > 34) {
    const clause = s.slice(0, 34).search(/[。；;——]/);
    if (clause >= 10) s = s.slice(0, clause).trim();
    else s = s.slice(0, 32).replace(/[，,、\s]+$/, "").trim() + "…";
  }
  if (!s && upstreamTitle) return upstreamTitle;
  return s || "研究定稿";
}

/** 把段落末尾的「适用条件：…」「范围：…」拆成低调的元信息角注，让主文干净易读。 */
function splitParagraphMeta(text: string): { main: string; meta: string[] } {
  const idx = text.search(/(?:^|[\s。；;])(?:适用条件|范围)[：:]/);
  if (idx < 12) return { main: text, meta: [] };
  const main = text.slice(0, idx).replace(/[\s]+$/, "");
  const tail = text.slice(idx).trim();
  const chips: string[] = [];
  const condMatch = tail.match(/适用条件[：:]\s*([\s\S]*?)(?=\s+范围[：:]|$)/);
  const scopeMatch = tail.match(/范围[：:]\s*([\s\S]*)$/);
  if (condMatch?.[1]?.trim()) chips.push(`适用条件 · ${condMatch[1].trim()}`);
  if (scopeMatch?.[1]?.trim()) chips.push(`适用范围 · ${scopeMatch[1].trim()}`);
  if (!chips.length) return { main: text, meta: [] };
  return { main: main || text, meta: chips };
}

/** 从首节正文自动提炼 1 句导语（Deck）与最多 3 条 5 秒速读核心提要。 */
function extractEditorialSummary(sections: Research.Section[]): {
  deck: string | null;
  takeaways: string[];
} {
  const bodySections = sections.filter(
    (s, i, arr) => !(i === arr.length - 1 && s.heading === "争议与未知边界"),
  );
  const firstParas = bodySections[0]?.paragraphs ?? [];
  const cleanFirstSentence = (raw: string, maxLen: number) => {
    const { main } = splitParagraphMeta(raw);
    const cleaned = main.replace(/\[\^[A-Za-z0-9_-]+\]/g, "").replace(/\s+/g, " ").trim();
    if (!cleaned || cleaned === "暂无可核实依据") return "";
    const endIdx = cleaned.search(/[。！？]/);
    const sent = endIdx >= 12 && endIdx <= maxLen ? cleaned.slice(0, endIdx + 1) : cleaned;
    return sent.length > maxLen ? sent.slice(0, maxLen - 1).replace(/[，,、；;\s]+$/, "") + "…" : sent;
  };

  const takeaways: string[] = [];
  for (const p of firstParas) {
    const line = cleanFirstSentence(p.text, 108);
    if (line && !takeaways.includes(line)) takeaways.push(line);
    if (takeaways.length >= 3) break;
  }
  const deck = takeaways.length < 2 ? takeaways[0] ?? null : null;
  return { deck, takeaways: takeaways.length >= 2 ? takeaways : [] };
}

function shortCitLabel(cid: string): string {
  const m = cid.match(/^c(\d+)$/i);
  return m ? m[1] : cid;
}

export default function MasterDeliverableView({
  dossierId,
  detail,
  client,
  jumpTarget,
  onJumpConsumed,
  onDetailRefresh,
  onInterviewChange,
  onLaunchedRun,
  onOpenVaultKey,
}: {
  dossierId: string;
  detail: Research.Detail;
  client: ResearchCaseClient;
  jumpTarget: { version: number; domId: string } | null;
  onJumpConsumed: () => void;
  onDetailRefresh: () => Promise<void>;
  onInterviewChange: (next: Research.Interview) => void;
  onLaunchedRun: (started: Research.Started) => void;
  onOpenVaultKey: (key: string) => void;
}) {
  const [heads, setHeads] = useState<Research.Head[]>([]);
  const [selectedVersion, setSelectedVersion] = useState<number | "active">("active");
  const [reading, setReading] = useState<{
    master: Research.Master | null;
    previousMarkdown: string | null;
    previousCitations: Research.Citation[];
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);

  // 工具栏默认最小化收起，点击再展开
  const [toolsOpen, setToolsOpen] = useState(false);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [diffOn, setDiffOn] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [exporting, setExporting] = useState<string | null>(null);
  const [composerOpen, setComposerOpen] = useState(false);
  const [compilingManual, setCompilingManual] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [supBusy, setSupBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [allGapsOpen, setAllGapsOpen] = useState(false);

  // 证据穿透侧抽屉
  const [drawerCit, setDrawerCit] = useState<{
    citation: Research.Citation;
    version: number;
  } | null>(null);
  const [drawerEntries, setDrawerEntries] = useState<Research.Entry[]>([]);
  const [drawerLoading, setDrawerLoading] = useState(false);
  const [highlightedDomId, setHighlightedDomId] = useState<string | null>(null);
  const exportMenuRef = useRef<HTMLDivElement>(null);

  const isCompiling = detail.compileSeq !== detail.appliedSeq;

  const loadMasterData = useCallback(
    async (ver: number | "active") => {
      setLoading(true);
      setErr(null);
      try {
        const [listRes, readRes] = await Promise.all([
          client.listMasters(dossierId, { limit: 50 }),
          client.getMaster(dossierId, ver),
        ]);
        setHeads(listRes.items ?? []);
        setReading(readRes);
      } catch (e) {
        setErr(e instanceof Error ? e.message : "定稿读取失败，请稍后重试。");
      } finally {
        setLoading(false);
      }
    },
    [client, dossierId],
  );

  useEffect(() => {
    void loadMasterData(selectedVersion);
  }, [loadMasterData, selectedVersion, detail.appliedSeq, detail.activeMasterVersion]);

  useEffect(() => {
    if (!exportOpen) return;
    const onDown = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent) {
        if (e.key === "Escape") setExportOpen(false);
      } else if (!exportMenuRef.current?.contains(e.target as Node)) {
        setExportOpen(false);
      }
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onDown);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onDown);
    };
  }, [exportOpen]);

  useEffect(() => {
    if (!jumpTarget) return;
    setDiffOn(false);
    setComposerOpen(false);
    if (reading?.master?.version !== jumpTarget.version) {
      setSelectedVersion(jumpTarget.version);
      return;
    }
    const timer = window.setTimeout(() => {
      const el = document.getElementById(jumpTarget.domId);
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
        (el as HTMLElement).focus?.({ preventScroll: true });
        setHighlightedDomId(jumpTarget.domId);
        window.setTimeout(() => setHighlightedDomId((cur) => (cur === jumpTarget.domId ? null : cur)), 2800);
      }
      onJumpConsumed();
    }, 80);
    return () => window.clearTimeout(timer);
  }, [jumpTarget, reading?.master?.version, onJumpConsumed]);

  const openCitationDrawer = async (cit: Research.Citation, version: number) => {
    setDrawerCit({ citation: cit, version });
    setDrawerEntries([]);
    if (!cit.sourceKeys.length) return;
    setDrawerLoading(true);
    try {
      const results = await Promise.all(
        cit.sourceKeys.slice(0, 12).map((key) =>
          client
            .queryVault(dossierId, { version, key, limit: 5 })
            .then((p) => p.items ?? [])
            .catch(() => [] as Research.Entry[]),
        ),
      );
      const flat: Research.Entry[] = [];
      const seen = new Set<string>();
      for (const arr of results) {
        for (const item of arr) {
          if (!seen.has(item.key)) {
            seen.add(item.key);
            flat.push(item);
          }
        }
      }
      setDrawerEntries(flat);
    } finally {
      setDrawerLoading(false);
    }
  };

  const handleManualCompile = async () => {
    if (compilingManual) return;
    setCompilingManual(true);
    setNotice(null);
    try {
      await client.compileMaster(dossierId);
      setNotice("已提交重新整编任务，后台完成后将自动刷新定稿。");
      await onDetailRefresh();
    } catch (e: any) {
      setNotice(
        e?.code === "NO_SOURCES"
          ? "当前案卷还没有已发布的群研或实验来源，先发起一次研究行动吧。"
          : e?.message ?? "触发编译失败。",
      );
    } finally {
      setCompilingManual(false);
    }
  };

  const handleRestore = async () => {
    const m = reading?.master;
    if (!m || !detail.activeMasterVersion || m.version === detail.activeMasterVersion || restoring) return;
    setRestoring(true);
    setNotice(null);
    try {
      const restored = await client.restoreMaster(dossierId, m.version, detail.activeMasterVersion);
      setReading(restored);
      setSelectedVersion("active");
      setDiffOn(false);
      setNotice(`已将 v${m.version} 恢复为新的当前定稿 v${restored.master.version}。`);
      await onDetailRefresh();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "版本回退失败，请重试。");
    } finally {
      setRestoring(false);
    }
  };

  const handleExport = async (format: "md" | "docx" | "bundle") => {
    const m = reading?.master;
    if (!m || exporting) return;
    setExporting(format);
    setExportOpen(false);
    setNotice(null);
    try {
      const { blob, filename } = await client.exportMaster(dossierId, m.version, format);
      triggerBlobDownload(blob, filename);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "导出失败，请重试。");
    } finally {
      setExporting(null);
    }
  };

  const handleSupplement = async (gap: Research.Gap) => {
    const m = reading?.master;
    if (!m || supBusy) return;
    setSupBusy(gap.id);
    setNotice(null);
    try {
      const started = await client.supplement(dossierId, { version: m.version, gapId: gap.id });
      onLaunchedRun(started);
    } catch (e: any) {
      setNotice(
        e?.code === "CASE_BUSY"
          ? "当前案卷已有正在进行的群研，请等上一轮结束后再发起补查。"
          : e instanceof Error
            ? e.message
            : "发起补查失败，请重试。",
      );
    } finally {
      setSupBusy(null);
    }
  };

  const master = reading?.master ?? null;
  const canDiff = Boolean(master && master.version > 1 && reading?.previousMarkdown);

  const citationMap = useMemo(() => {
    const map = new Map<string, Research.Citation>();
    for (const c of master?.citations ?? []) map.set(c.id, c);
    return map;
  }, [master?.citations]);

  const prevCitationMap = useMemo(() => {
    const map = new Map<string, Research.Citation>();
    for (const c of reading?.previousCitations ?? []) map.set(c.id, c);
    return map;
  }, [reading?.previousCitations]);

  const diffBlocks = useMemo(() => {
    if (!diffOn || !canDiff || !master || !reading?.previousMarkdown) return null;
    return diffMarkdownSections(
      reading.previousMarkdown,
      master.markdown,
      reading.previousCitations,
      master.citations,
    );
  }, [diffOn, canDiff, master, reading?.previousMarkdown, reading?.previousCitations]);

  const bodySections = useMemo(() => {
    if (!master) return [];
    return master.structuredData.sections.filter(
      (sec, idx, arr) => !(idx === arr.length - 1 && sec.heading === "争议与未知边界"),
    );
  }, [master]);

  const disputeSec = useMemo(() => {
    if (!master) return null;
    const last = master.structuredData.sections[master.structuredData.sections.length - 1];
    return last?.heading === "争议与未知边界" ? last : null;
  }, [master]);

  const editorial = useMemo(() => {
    if (!master) return { headline: "", deck: null as string | null, takeaways: [] as string[] };
    const headline = formatEditorialHeadline(master.title, detail.upstream?.title);
    const { deck, takeaways } = extractEditorialSummary(master.structuredData.sections);
    return { headline, deck, takeaways };
  }, [master, detail.upstream?.title]);

  // 全新空案卷 → 直接呈现 /Skill 对话定题入口
  if (!loading && !master && !detail.hasSources && !isCompiling) {
    return (
      <div className="rc-master-empty">
        <SkillComposer
          dossierId={dossierId}
          client={client}
          interview={detail.interview}
          onInterviewChange={onInterviewChange}
          onLaunched={onLaunchedRun}
        />
      </div>
    );
  }

  const domIdFor = (ver: number, secId: string, pId: string, cid: string, occ: number) => {
    const paraKey = pId.startsWith(`${secId}-`) ? pId : `${secId}-${pId}`;
    return `v${ver}-${paraKey}-${cid}-${occ}`;
  };

  const renderParagraph = (secId: string, p: Research.Section["paragraphs"][number], ver: number): ReactNode => {
    const { main, meta } = splitParagraphMeta(p.text);
    const parts = main.split(ANCHOR_SPLIT);
    let occurrence = 0;
    const hasInlineAnchor = parts.some((t) => /^\[\^[A-Za-z0-9_-]+\]$/.test(t));

    const nodes: ReactNode[] = parts.map((part, idx) => {
      const m = part.match(/^\[\^([A-Za-z0-9_-]+)\]$/);
      if (!m) return <span key={idx}>{part}</span>;
      const cid = m[1];
      occurrence += 1;
      const domId = domIdFor(ver, secId, p.id, cid, occurrence);
      const cit = citationMap.get(cid) ?? { id: cid, sourceKeys: [], label: cid };
      return (
        <button
          key={domId}
          id={domId}
          type="button"
          className={`rc-anchor${highlightedDomId === domId ? " is-flash" : ""}`}
          title={`[${cid}] ${cit.label}`}
          onClick={() => void openCitationDrawer(cit, ver)}
        >
          {shortCitLabel(cid)}
        </button>
      );
    });

    if (!hasInlineAnchor && p.citationIds.length > 0) {
      for (const cid of p.citationIds) {
        occurrence += 1;
        const domId = domIdFor(ver, secId, p.id, cid, occurrence);
        const cit = citationMap.get(cid) ?? { id: cid, sourceKeys: [], label: cid };
        nodes.push(
          <button
            key={domId}
            id={domId}
            type="button"
            className={`rc-anchor${highlightedDomId === domId ? " is-flash" : ""}`}
            title={`[${cid}] ${cit.label}`}
            onClick={() => void openCitationDrawer(cit, ver)}
          >
            {shortCitLabel(cid)}
          </button>,
        );
      }
    }

    return (
      <div key={p.id} id={`v${ver}-${secId}-${p.id}`} className="rc-para-block">
        <p className="rc-para">{nodes}</p>
        {meta.length > 0 && (
          <div className="rc-para-meta">
            {meta.map((line, i) => (
              <span key={i}>{line}</span>
            ))}
          </div>
        )}
      </div>
    );
  };

  const renderDiffText = (text: string, isOld: boolean) => {
    const parts = text.split(ANCHOR_SPLIT);
    return parts.map((part, i) => {
      const m = part.match(/^\[\^([A-Za-z0-9_-]+)\]$/);
      if (!m) return <span key={i}>{part}</span>;
      const cid = m[1];
      const targetVer = isOld ? (master?.fromVersion ?? 1) : (master?.version ?? 1);
      const cit = (isOld ? prevCitationMap : citationMap).get(cid) ?? { id: cid, sourceKeys: [], label: cid };
      return (
        <button
          key={`${i}-${cid}`}
          type="button"
          className="rc-anchor"
          title={`${isOld ? `旧版 v${targetVer}` : `v${targetVer}`} · ${cit.label}`}
          onClick={() => void openCitationDrawer(cit, targetVer)}
        >
          {shortCitLabel(cid)}
        </button>
      );
    });
  };

  const scrollToId = (id: string) => {
    document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const visibleGaps =
    master && !allGapsOpen && master.disputesAndUnknowns.length > INITIAL_GAP_LIMIT
      ? master.disputesAndUnknowns.slice(0, INITIAL_GAP_LIMIT)
      : master?.disputesAndUnknowns ?? [];

  return (
    <div className="rc-master-shell">
      <div className="rc-master-main">
        {/* 顶部报告操作工具栏：默认收起（0fr），点击「工具 ▾」以弹性手风琴平滑展开 */}
        <div
          className="rh-acc-body rc-tools-acc"
          data-open={toolsOpen ? "true" : undefined}
          data-menu-open={exportOpen ? "true" : undefined}
          aria-hidden={!toolsOpen}
          inert={!toolsOpen}
        >
          <div className="rc-tools-acc-inner">
            <header className="rc-master-bar" aria-label="定稿操作工具栏">
              <div className="rc-master-bar-left">
                {master && heads.length > 0 && (
                  <select
                    className="rc-ver-select"
                    aria-label="选择定稿版本"
                    value={selectedVersion === "active" ? String(master.version) : String(selectedVersion)}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      setSelectedVersion(v === detail.activeMasterVersion ? "active" : v);
                      setDiffOn(false);
                    }}
                  >
                    {heads.map((h) => (
                      <option key={h.version} value={h.version}>
                        v{h.version}
                        {h.version === detail.activeMasterVersion ? "（当前）" : ""} · {TRIGGER_ZH[h.triggerKind]}
                      </option>
                    ))}
                  </select>
                )}
                {master && detail.activeMasterVersion && master.version !== detail.activeMasterVersion && (
                  <button
                    type="button"
                    className="rh-btn"
                    disabled={restoring}
                    onClick={() => void handleRestore()}
                  >
                    {restoring ? "回退中…" : `恢复 v${master.version}`}
                  </button>
                )}
              </div>

              <div className="rc-master-bar-right">
                {master && (
                  <>
                    <button
                      type="button"
                      className={`rh-btn${summaryOpen ? " is-solid" : ""}`}
                      aria-expanded={summaryOpen}
                      onClick={() => setSummaryOpen((v) => !v)}
                    >
                      变更摘要
                    </button>
                    <button
                      type="button"
                      className={`rh-btn${diffOn ? " is-solid" : ""}`}
                      aria-pressed={diffOn}
                      disabled={!canDiff}
                      title={canDiff ? `对比 v${master.fromVersion} → v${master.version} 正文增删` : "v1 首版暂无上一版本可对比"}
                      onClick={() => setDiffOn((v) => !v)}
                    >
                      正文对比（Diff）
                    </button>
                    <CopyButton
                      text={master.markdown}
                      label="复制 Markdown"
                      copiedLabel="已复制"
                      className="rc-bar-copy"
                      title="复制定稿 Markdown 纯文本"
                    />
                    <div className="rc-export-wrap" ref={exportMenuRef}>
                      <button
                        type="button"
                        className="rh-btn"
                        disabled={Boolean(exporting)}
                        aria-expanded={exportOpen}
                        onClick={() => setExportOpen((v) => !v)}
                      >
                        {exporting ? "导出中…" : "导出 ▾"}
                      </button>
                      {exportOpen && (
                        <div className="rc-export-menu rh-pop-in" role="menu">
                          <button type="button" role="menuitem" onClick={() => void handleExport("docx")}>
                            <b>Word 正式文档（.docx）</b>
                            <small>原生公文/研报排版，支持 Word 直接打开</small>
                          </button>
                          <button type="button" role="menuitem" onClick={() => void handleExport("bundle")}>
                            <b>正文 + 证据链双件包（.zip）</b>
                            <small>内含 正文.docx + 证据链附录.md（零废料零密钥）</small>
                          </button>
                          <button type="button" role="menuitem" onClick={() => void handleExport("md")}>
                            <b>Markdown 纯文本（.md）</b>
                            <small>UTF-8 正文与文末脚注定义</small>
                          </button>
                        </div>
                      )}
                    </div>
                  </>
                )}
                {detail.hasSources && (
                  <button
                    type="button"
                    className="rh-btn"
                    disabled={compilingManual || isCompiling}
                    onClick={() => void handleManualCompile()}
                  >
                    {compilingManual ? "提交中…" : "重新整编"}
                  </button>
                )}
                <button
                  type="button"
                  className={`rh-btn${composerOpen ? " is-solid" : ""}`}
                  onClick={() => setComposerOpen((v) => !v)}
                >
                  {composerOpen ? "收起新行动" : "＋ 新研究行动"}
                </button>
                <button
                  type="button"
                  className="rc-bar-close"
                  onClick={() => {
                    setExportOpen(false);
                    setToolsOpen(false);
                  }}
                  title="收起工具栏"
                >
                  收起 ▴
                </button>
              </div>
            </header>
          </div>
        </div>

        {notice && (
          <div className="rc-notice" role="status">
            <span>{notice}</span>
            <button type="button" onClick={() => setNotice(null)}>
              关闭
            </button>
          </div>
        )}

        {master && (
          <div
            className="rh-acc-body rc-summary-acc"
            data-open={summaryOpen ? "true" : undefined}
            aria-hidden={!summaryOpen}
            inert={!summaryOpen}
          >
            <div>
              <section className="rc-summary-box" aria-label="本版变更摘要">
                <header>
                  <span className="rh-micro">
                    CHANGE SUMMARY · v{master.version}
                    {master.fromVersion ? ` ← v${master.fromVersion}` : "（首版）"} · {TRIGGER_ZH[master.triggerKind]} ·{" "}
                    {fmtDateCN(master.createdAt)}
                  </span>
                  {master.structuredData.restoredFrom && (
                    <em>由 v{master.structuredData.restoredFrom} 回退生成</em>
                  )}
                </header>
                {master.changeSummary.length > 0 ? (
                  <ul>
                    {master.changeSummary.map((line, i) => (
                      <li key={i}>{line}</li>
                    ))}
                  </ul>
                ) : (
                  <p>本版为首版成稿，汇总当前已核实来源生成。</p>
                )}
              </section>
            </div>
          </div>
        )}

        {composerOpen && (
          <div className="rc-inline-composer">
            <SkillComposer
              compact
              dossierId={dossierId}
              client={client}
              interview={detail.interview}
              onInterviewChange={onInterviewChange}
              onLaunched={(s) => {
                setComposerOpen(false);
                onLaunchedRun(s);
              }}
              onClose={() => setComposerOpen(false)}
            />
          </div>
        )}

        {/* WSJ / NYT 报刊式阅读主舞台 */}
        <div className="rc-master-scroll">
          {loading && !master ? (
            <div className="rc-empty-state">
              <p>正在读取定稿……</p>
            </div>
          ) : err ? (
            <div className="rc-empty-state">
              <p className="rc-err">{err}</p>
              <button type="button" className="rh-btn" onClick={() => void loadMasterData(selectedVersion)}>
                重试
              </button>
            </div>
          ) : !master ? (
            <div className="rc-empty-state">
              <span className="rh-micro">AWAITING MASTER</span>
              <h3>{isCompiling ? "正在依据已有研究材料整编首版定稿…" : "该案卷已有研究材料，尚未生成定稿"}</h3>
              <p>
                {isCompiling
                  ? "整编完成后会自动呈现在这里，你也可以先切去「群研」或「证据库」查看原始材料。"
                  : "点击下方按钮立即把本案卷下所有已发布的群研和实验结果融合为一份可交付定稿。"}
              </p>
              {!isCompiling && (
                <button
                  type="button"
                  className="rh-btn is-solid"
                  disabled={compilingManual}
                  onClick={() => void handleManualCompile()}
                >
                  立即整编首版定稿
                </button>
              )}
            </div>
          ) : (
            <div className="rc-ed-layout">
              {/* 左侧固定社论导览与速览栏 */}
              <aside className="rc-ed-rail" aria-label="报告目录与速览">
                <div className="rc-ed-rail-card">
                  <span className="rc-ed-kicker">IN THIS REPORT</span>
                  <nav className="rc-ed-toc">
                    {bodySections.map((sec, idx) => (
                      <button
                        key={sec.id}
                        type="button"
                        onClick={() => scrollToId(`v${master.version}-${sec.id}`)}
                      >
                        <em>{String(idx + 1).padStart(2, "0")}</em>
                        <span>{sec.heading}</span>
                      </button>
                    ))}
                    <button
                      type="button"
                      onClick={() =>
                        scrollToId(
                          disputeSec
                            ? `v${master.version}-${disputeSec.id}`
                            : `v${master.version}-gaps`,
                        )
                      }
                    >
                      <em>{String(bodySections.length + 1).padStart(2, "0")}</em>
                      <span>争议与未知边界</span>
                    </button>
                  </nav>
                </div>

                <div className="rc-ed-rail-card rc-ed-stats">
                  <span className="rc-ed-kicker">AT A GLANCE</span>
                  <dl>
                    <div>
                      <dt>版本</dt>
                      <dd>v{master.version}</dd>
                    </div>
                    <div>
                      <dt>一手来源</dt>
                      <dd>{master.sourceRunIds.length}</dd>
                    </div>
                    <div>
                      <dt>文内引证</dt>
                      <dd>{master.citations.length}</dd>
                    </div>
                    <div>
                      <dt>未决边界</dt>
                      <dd>{master.disputesAndUnknowns.length}</dd>
                    </div>
                  </dl>
                </div>
              </aside>

              {/* 中央报刊正文栏 */}
              <article className="rc-ed-article" data-diff={diffOn || undefined}>
                <header className="rc-ed-masthead">
                  <div className="rc-ed-eyebrow">
                    <div className="rc-ed-eyebrow-left">
                      <span className="rc-ed-section-tag">{master.formatLabel || "研究定稿"}</span>
                      <span className="rc-ed-dot">·</span>
                      <time>{fmtDateCN(master.createdAt)}</time>
                      {isCompiling && (
                        <span className="rc-compiling-pill" role="status">
                          <i />
                          整编中…
                        </span>
                      )}
                    </div>
                    <div className="rc-ed-eyebrow-right">
                      {diffOn && (
                        <button
                          type="button"
                          className="rc-ed-mini-btn is-active"
                          onClick={() => setDiffOn(false)}
                        >
                          退出 Diff 对比
                        </button>
                      )}
                      <button
                        type="button"
                        className={`rc-ed-mini-btn${toolsOpen ? " is-active" : ""}`}
                        aria-expanded={toolsOpen}
                        onClick={() => {
                          setToolsOpen((v) => {
                            if (v) setExportOpen(false);
                            return !v;
                          });
                        }}
                      >
                        <span>v{master.version} · {toolsOpen ? "收起工具" : "工具"}</span>
                        <span className="rh-acc-chev is-down" data-open={toolsOpen ? "true" : undefined} aria-hidden="true">▾</span>
                      </button>
                    </div>
                  </div>

                  <h1 className="rc-ed-headline" title={master.title}>
                    {editorial.headline}
                  </h1>

                  {editorial.deck && <p className="rc-ed-deck">{editorial.deck}</p>}

                  <div className="rc-ed-byline">
                    <span>{TRIGGER_ZH[master.triggerKind]}</span>
                    <span>·</span>
                    <span>聚合 {master.sourceRunIds.length} 项研究来源</span>
                    <span>·</span>
                    <span>{master.citations.length} 处可穿透引证</span>
                    {master.disputesAndUnknowns.length > 0 && (
                      <>
                        <span>·</span>
                        <span>{master.disputesAndUnknowns.length} 项待核边界</span>
                      </>
                    )}
                  </div>
                </header>

                {/* 核心提要卡（非 Diff 模式且有 2 条以上要点时呈现，5 秒一目了然） */}
                {!diffOn && editorial.takeaways.length >= 2 && (
                  <section className="rc-ed-brief" aria-label="核心提要">
                    <span className="rc-ed-kicker">KEY TAKEAWAYS · 核心提要</span>
                    <ul>
                      {editorial.takeaways.map((item, idx) => (
                        <li key={idx}>{item}</li>
                      ))}
                    </ul>
                  </section>
                )}

                {diffOn && diffBlocks ? (
                  <div className="rc-diff-body" aria-label="正文版本对比视图">
                    <div className="rc-diff-legend">
                      <span>
                        正在对比 <b>v{master.fromVersion}</b> → <b>v{master.version}</b>
                      </span>
                      <del>红色划掉为上一版删去内容</del>
                      <ins>绿色底纹为本版新增内容</ins>
                    </div>
                    <div className="rc-paper-sections">
                      {diffBlocks
                        .filter(
                          (sec, idx, arr) =>
                            !(idx === arr.length - 1 && sec.heading === "争议与未知边界" && sec.status === "equal"),
                        )
                        .map((sec, sIdx) => (
                          <section key={`${sIdx}-${sec.heading}`} className="rc-section" data-diff-status={sec.status}>
                            {sec.heading && (
                              <header className="rc-sec-head">
                                <span className="rc-sec-no">{String(sIdx + 1).padStart(2, "0")}</span>
                                <h2>
                                  {sec.status === "delete" ? (
                                    <del className="rc-del">{sec.heading}</del>
                                  ) : sec.status === "insert" ? (
                                    <ins className="rc-ins">{sec.heading}</ins>
                                  ) : (
                                    sec.heading
                                  )}
                                </h2>
                              </header>
                            )}
                            {sec.paragraphs.map((p, pIdx) => (
                              <p key={pIdx} className="rc-para">
                                {p.segments.map((seg, idx) =>
                                  seg.type === "delete" ? (
                                    <del key={idx} className="rc-del">
                                      {renderDiffText(seg.text, true)}
                                    </del>
                                  ) : seg.type === "insert" ? (
                                    <ins key={idx} className="rc-ins">
                                      {renderDiffText(seg.text, false)}
                                    </ins>
                                  ) : (
                                    <span key={idx}>{renderDiffText(seg.text, false)}</span>
                                  ),
                                )}
                              </p>
                            ))}
                          </section>
                        ))}
                    </div>
                  </div>
                ) : (
                  <div className="rc-paper-sections">
                    {bodySections.map((sec, sIdx) => (
                      <section key={sec.id} id={`v${master.version}-${sec.id}`} className="rc-section">
                        <header className="rc-sec-head">
                          <span className="rc-sec-no">{String(sIdx + 1).padStart(2, "0")}</span>
                          <h2>{sec.heading}</h2>
                        </header>
                        {sec.paragraphs.map((p) => renderParagraph(sec.id, p, master.version))}
                      </section>
                    ))}
                  </div>
                )}

                {/* 固定末节：争议与未知边界（默认展示前 5 条，支持展开全部与一键补查） */}
                <section
                  className="rc-gaps"
                  id={disputeSec ? `v${master.version}-${disputeSec.id}` : `v${master.version}-gaps`}
                  aria-label="争议与未知边界"
                >
                  <header>
                    <div>
                      <span className="rc-ed-kicker">DISPUTES &amp; UNKNOWN BOUNDARIES</span>
                      <h2>争议与未知边界</h2>
                    </div>
                    <small>
                      {master.disputesAndUnknowns.length > 0
                        ? `共 ${master.disputesAndUnknowns.length} 项，可逐条定向补查（Supplement）`
                        : "当前版本无未解决的显性争议或未知缺口"}
                    </small>
                  </header>
                  {visibleGaps.length > 0 && (
                    <ol className="rc-gap-list">
                      {visibleGaps.map((g, gi) => {
                        const dp = disputeSec?.paragraphs[gi];
                        return (
                          <li key={g.id} data-kind={g.kind}>
                            <div className="rc-gap-content">
                              <span className={`rc-gap-tag is-${g.kind}`}>
                                {g.kind === "dispute" ? "存在争议" : "尚未查实"}
                              </span>
                              <p>
                                {g.text}
                                {disputeSec &&
                                  dp?.citationIds.map((cid, ci) => {
                                    const domId = domIdFor(master.version, disputeSec.id, dp.id, cid, ci + 1);
                                    const cit = citationMap.get(cid) ?? { id: cid, sourceKeys: [], label: cid };
                                    return (
                                      <button
                                        key={domId}
                                        id={domId}
                                        type="button"
                                        className={`rc-anchor${highlightedDomId === domId ? " is-flash" : ""}`}
                                        title={`[${cid}] ${cit.label}`}
                                        onClick={() => void openCitationDrawer(cit, master.version)}
                                      >
                                        {shortCitLabel(cid)}
                                      </button>
                                    );
                                  })}
                              </p>
                            </div>
                            <button
                              type="button"
                              className="rh-btn"
                              disabled={Boolean(supBusy)}
                              onClick={() => void handleSupplement(g)}
                            >
                              {supBusy === g.id ? "启动补查…" : "补查此项 →"}
                            </button>
                          </li>
                        );
                      })}
                    </ol>
                  )}
                  {master.disputesAndUnknowns.length > INITIAL_GAP_LIMIT && (
                    <button
                      type="button"
                      className="rc-gaps-more"
                      onClick={() => setAllGapsOpen((v) => !v)}
                    >
                      {allGapsOpen
                        ? "收起其余争议与未知项 ▴"
                        : `展开其余 ${master.disputesAndUnknowns.length - INITIAL_GAP_LIMIT} 项争议与未知边界 ▾`}
                    </button>
                  )}
                </section>

                {master.citations.length > 0 && (
                  <footer className="rc-paper-refs">
                    <span className="rc-ed-kicker">NOTES &amp; SOURCES · 文内引证索引（点击穿透核验）</span>
                    <ol>
                      {master.citations.map((c) => (
                        <li key={c.id}>
                          <button type="button" onClick={() => void openCitationDrawer(c, master.version)}>
                            <b>[{shortCitLabel(c.id)}]</b>
                            <span>{c.label}</span>
                            <small>{c.sourceKeys.length} 条来源</small>
                          </button>
                        </li>
                      ))}
                    </ol>
                  </footer>
                )}
              </article>
            </div>
          )}
        </div>
      </div>

      {/* 证据穿透侧抽屉 */}
      {drawerCit && (
        <aside className="rc-cite-drawer" aria-label="引文溯源抽屉">
          <header>
            <div>
              <span className="rh-micro">PROVENANCE · v{drawerCit.version}</span>
              <h3>
                [{shortCitLabel(drawerCit.citation.id)}] {drawerCit.citation.label}
              </h3>
            </div>
            <button type="button" className="rh-btn" onClick={() => setDrawerCit(null)}>
              关闭
            </button>
          </header>
          <div className="rc-cite-body">
            {drawerLoading ? (
              <p className="rc-muted">正在加载底层核验记录……</p>
            ) : drawerEntries.length === 0 ? (
              <p className="rc-muted">
                {drawerCit.citation.sourceKeys.length === 0
                  ? "该引文未挂载底层来源键。"
                  : "未在证据库中找到对应快照条目（可能是历史旧版数据）。"}
              </p>
            ) : (
              drawerEntries.map((entry) => (
                <div key={entry.key} className="rc-cite-card">
                  <div className="rc-cite-card-head">
                    <span className="rc-kind-badge">{entry.kind.toUpperCase()}</span>
                    <button
                      type="button"
                      className="rc-link-btn"
                      onClick={() => onOpenVaultKey(entry.key)}
                    >
                      在证据库中查看 ↗
                    </button>
                  </div>
                  {entry.kind === "claim" && (
                    <>
                      <p className="rc-cite-stmt">{entry.claim.text}</p>
                      <small className="rc-muted">
                        状态：{entry.group} · 依据：{entry.claim.basis}
                      </small>
                      {entry.reviews.length > 0 && (
                        <ul className="rc-review-list">
                          {entry.reviews.map((rv) => (
                            <li key={rv.id}>
                              <b>{rv.kind}</b> ({rv.verdict})：{rv.reason}
                            </li>
                          ))}
                        </ul>
                      )}
                    </>
                  )}
                  {entry.kind === "evidence" && (
                    <>
                      <strong>{entry.evidence.source.title}</strong>
                      <small className="rc-muted">{entry.evidence.source.ref}</small>
                      {entry.evidence.locator?.quote && <blockquote>{entry.evidence.locator.quote}</blockquote>}
                    </>
                  )}
                  {entry.kind === "pack" && (
                    <>
                      <strong>{entry.item.finalUrl || entry.item.sourceUrl || entry.item.itemId}</strong>
                      <small className="rc-muted">
                        {entry.item.kind} · {entry.item.mime}
                      </small>
                      {entry.item.downloadUrl && (
                        <a
                          className="rc-link-btn"
                          href={
                            entry.item.downloadUrl.startsWith("/v1/")
                              ? `/backend${entry.item.downloadUrl}`
                              : entry.item.downloadUrl
                          }
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          下载/预览原件 ↗
                        </a>
                      )}
                    </>
                  )}
                  {entry.kind === "lab" && (
                    <>
                      <strong>
                        自研实验 · Iter #{entry.iteration} · 指标 {entry.metric}
                      </strong>
                      <p>{entry.conclusion}</p>
                    </>
                  )}
                </div>
              ))
            )}
          </div>
        </aside>
      )}
    </div>
  );
}
