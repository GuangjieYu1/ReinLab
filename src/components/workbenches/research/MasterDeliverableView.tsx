// 研究台 Tab 1：定稿（Master Deliverable，55-redesign + 55a §2 & §6）。
// 默认干净阅读视图（不贴刺眼的顶部横幅）；右上角轻按钮提供：版本选择/回退、变更摘要轻展开、正文红绿 Diff、.md/.docx/.zip 导出、+新行动。
// 正文行内锚点带精确 domId（v{ver}-{secId}-{pId}-{cid}-{occ}），点击侧滑证据抽屉；文末固定「争议与未知边界」支持一键「补查此项」。
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Research } from "../../../../packages/contracts/src/index";
import {
  triggerBlobDownload,
  type ResearchCaseClient,
} from "../../../data/research-case-live";
import { diffMarkdownSections } from "./masterDiff";
import SkillComposer from "./SkillComposer";

const TRIGGER_ZH: Record<Research.Trigger, string> = {
  swarm: "群研自动融合",
  lab: "自研实验融合",
  manual: "手动重编",
  lazy: "历史案卷首编",
  restore: "版本回退",
};

const ANCHOR_SPLIT = /(\[\^[A-Za-z0-9_-]+\])/g;

function fmtTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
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

  // 轻按钮状态：变更摘要（行内展开，非弹窗）与正文红绿 Diff
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [diffOn, setDiffOn] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [exporting, setExporting] = useState<string | null>(null);
  const [composerOpen, setComposerOpen] = useState(false);
  const [compilingManual, setCompilingManual] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [supBusy, setSupBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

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

  // 初始挂载或版本号 / appliedSeq 更新时加载
  useEffect(() => {
    void loadMasterData(selectedVersion);
  }, [loadMasterData, selectedVersion, detail.appliedSeq, detail.activeMasterVersion]);

  // 关闭导出菜单（外部点击 / Esc）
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

  // 处理从「证据库」反向跳转来的 (version, domId)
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

  // 点击引文锚点 → 加载侧抽屉中对应的 Vault 条目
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
      setNotice(e?.code === "NO_SOURCES" ? "当前案卷还没有已发布的群研或实验来源，先发起一次研究行动吧。" : e?.message ?? "触发编译失败。");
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

  // 无定稿且无任何来源（全新空案卷）→ 直接呈现 /Skill 对话定题入口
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
    const parts = p.text.split(ANCHOR_SPLIT);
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
          title={cit.label}
          onClick={() => void openCitationDrawer(cit, ver)}
        >
          [{cid}]
        </button>
      );
    });

    // master-compiler 生成的段落把纯文本放 text、引文放 citationIds：按与 vault.ts 完全一致的 occurrence 计数生成 domId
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
            title={cit.label}
            onClick={() => void openCitationDrawer(cit, ver)}
          >
            [{cid}]
          </button>,
        );
      }
    }

    return (
      <p key={p.id} id={`v${ver}-${secId}-${p.id}`} className="rc-para">
        {nodes}
      </p>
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
          [{cid}]
        </button>
      );
    });
  };

  return (
    <div className="rc-master-shell">
      <div className="rc-master-main">
        {/* 顶栏轻控条：保持默认干净阅读，不放吵闹横幅 */}
        <header className="rc-master-bar">
          <div className="rc-master-bar-left">
            {master ? (
              <>
                <span className="rc-fmt-pill">{master.formatLabel || "研究定稿"}</span>
                {heads.length > 0 && (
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
                {detail.activeMasterVersion && master.version !== detail.activeMasterVersion && (
                  <button
                    type="button"
                    className="rh-btn"
                    disabled={restoring}
                    onClick={() => void handleRestore()}
                  >
                    {restoring ? "回退中…" : `恢复 v${master.version} 为当前稿`}
                  </button>
                )}
              </>
            ) : (
              <span className="rh-micro">MASTER DELIVERABLE</span>
            )}
            {isCompiling && (
              <span className="rc-compiling-pill" role="status">
                <i />
                正在自动整编新版定稿…
              </span>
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
                    <div className="rc-export-menu" role="menu">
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
                title="依据当前所有已发布群研与自研结果重新整编一版定稿"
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
          </div>
        </header>

        {notice && (
          <div className="rc-notice" role="status">
            <span>{notice}</span>
            <button type="button" onClick={() => setNotice(null)}>
              关闭
            </button>
          </div>
        )}

        {/* 轻展开的变更摘要（非弹窗，只在用户点击「变更摘要」时出现） */}
        {master && summaryOpen && (
          <section className="rc-summary-box" aria-label="本版变更摘要">
            <header>
              <span className="rh-micro">
                CHANGE SUMMARY · v{master.version}
                {master.fromVersion ? ` ← v${master.fromVersion}` : "（首版）"} · {TRIGGER_ZH[master.triggerKind]} ·{" "}
                {fmtTime(master.createdAt)}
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

        {/* 正文主区 */}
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
            <article className="rc-paper" data-diff={diffOn || undefined}>
              <header className="rc-paper-head">
                <div className="rc-paper-kicker">
                  <span>{master.formatLabel}</span>
                  <span>v{master.version}</span>
                  <span>{fmtTime(master.createdAt)}</span>
                  <span>
                    来源 {master.sourceRunIds.length} 项 · 引用 {master.citations.length} 处
                  </span>
                </div>
                <h1>{master.title}</h1>
              </header>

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
                            <h2>
                              {sec.status === "delete" ? (
                                <del className="rc-del">{sec.heading}</del>
                              ) : sec.status === "insert" ? (
                                <ins className="rc-ins">{sec.heading}</ins>
                              ) : (
                                sec.heading
                              )}
                            </h2>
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
                  {master.structuredData.sections
                    .filter(
                      (sec, idx, arr) =>
                        !(idx === arr.length - 1 && sec.heading === "争议与未知边界"),
                    )
                    .map((sec) => (
                      <section key={sec.id} id={`v${master.version}-${sec.id}`} className="rc-section">
                        <h2>{sec.heading}</h2>
                        {sec.paragraphs.map((p) => renderParagraph(sec.id, p, master.version))}
                      </section>
                    ))}
                </div>
              )}

              {/* 固定末节：争议与未知边界 + 一键补查此项（复用尾部 section 的精确 domId） */}
              {(() => {
                const lastSec = master.structuredData.sections[master.structuredData.sections.length - 1];
                const disputeSec = lastSec?.heading === "争议与未知边界" ? lastSec : null;
                return (
                  <section
                    className="rc-gaps"
                    id={disputeSec ? `v${master.version}-${disputeSec.id}` : undefined}
                    aria-label="争议与未知边界"
                  >
                    <header>
                      <div>
                        <span className="rh-micro">DISPUTES &amp; UNKNOWN BOUNDARIES</span>
                        <h2>争议与未知边界</h2>
                      </div>
                      <small>
                        {master.disputesAndUnknowns.length > 0
                          ? `共 ${master.disputesAndUnknowns.length} 项未决项，可逐条发起定向补查（Supplement）`
                          : "当前版本无未解决的显性争议或未知缺口"}
                      </small>
                    </header>
                    {master.disputesAndUnknowns.length > 0 && (
                      <ol className="rc-gap-list">
                        {master.disputesAndUnknowns.map((g, gi) => {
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
                                          title={cit.label}
                                          onClick={() => void openCitationDrawer(cit, master.version)}
                                        >
                                          [{cid}]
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
                  </section>
                );
              })()}

              {master.citations.length > 0 && (
                <footer className="rc-paper-refs">
                  <span className="rh-micro">SOURCES · 文内溯源锚点（点击查看原证据）</span>
                  <ol>
                    {master.citations.map((c) => (
                      <li key={c.id}>
                        <button type="button" onClick={() => void openCitationDrawer(c, master.version)}>
                          <b>[{c.id}]</b>
                          <span>{c.label}</span>
                          <small>{c.sourceKeys.length} 条底层来源</small>
                        </button>
                      </li>
                    ))}
                  </ol>
                </footer>
              )}
            </article>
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
                [{drawerCit.citation.id}] {drawerCit.citation.label}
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
