// 研究台 Tab 3：统一证据库（Case Vault，55a §4 & §6）。
// 聚合根及所有别名下的已核实结论、争议、证据摘录、原件资产、自研实验记录，以及角落默认折叠的 junk/ 过程废料。
// 支持精确反向引用（点击 reverseCitation 直接跳回 Tab 1 定稿对应版本与段落高亮）及一键选种子送入 Tab 4 自研。
import { useCallback, useEffect, useMemo, useState } from "react";
import type { Research } from "../../../../packages/contracts/src/index";
import {
  triggerBlobDownload,
  type ResearchCaseClient,
} from "../../../data/research-case-live";

type VaultTab = "verified" | "disputed" | "evidence" | "pack" | "lab";

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export default function CaseVaultView({
  dossierId,
  client,
  activeMasterVersion,
  focusKey,
  onClearFocusKey,
  onJumpToMaster,
  onSendSeedsToLab,
}: {
  dossierId: string;
  client: ResearchCaseClient;
  activeMasterVersion: number | null;
  focusKey: string | null;
  onClearFocusKey: () => void;
  onJumpToMaster: (version: number, domId: string) => void;
  onSendSeedsToLab: (seeds: Research.Seed[]) => void;
}) {
  const [tab, setTab] = useState<VaultTab>("verified");
  const [entries, setEntries] = useState<Research.Entry[]>([]);
  const [junkEntries, setJunkEntries] = useState<Research.Entry[]>([]);
  const [junkOpen, setJunkOpen] = useState(false);
  const [junkLoaded, setJunkLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [selectedSeeds, setSelectedSeeds] = useState<Record<string, Research.Seed>>({});
  const [downloading, setDownloading] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setErr(null);
    try {
      const baseVer = activeMasterVersion ?? undefined;
      const [claims, evs, packs, labs] = await Promise.all([
        client.queryVault(dossierId, { version: baseVer, kind: "claim", limit: 100 }),
        client.queryVault(dossierId, { version: baseVer, kind: "evidence", limit: 100 }),
        client.queryVault(dossierId, { version: baseVer, kind: "pack", limit: 100 }),
        client.queryVault(dossierId, { version: baseVer, kind: "lab", limit: 50 }),
      ]);
      setEntries([
        ...(claims.items ?? []),
        ...(evs.items ?? []),
        ...(packs.items ?? []),
        ...(labs.items ?? []),
      ]);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "证据库读取失败，请重试。");
    } finally {
      setLoading(false);
    }
  }, [client, dossierId, activeMasterVersion]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const loadJunk = useCallback(async () => {
    try {
      const res = await client.queryVault(dossierId, { kind: "junk", limit: 100 });
      setJunkEntries(res.items ?? []);
      setJunkLoaded(true);
    } catch {
      setJunkLoaded(true);
    }
  }, [client, dossierId]);

  useEffect(() => {
    if (junkOpen && !junkLoaded) void loadJunk();
  }, [junkOpen, junkLoaded, loadJunk]);

  // 如果是从定稿引文抽屉点「在证据库中查看」来的，自动切到对应分组
  useEffect(() => {
    if (!focusKey || entries.length === 0) return;
    const hit = entries.find((e) => e.key === focusKey);
    if (!hit) return;
    if (hit.kind === "claim") setTab(hit.group === "verified" ? "verified" : "disputed");
    else if (hit.kind === "evidence") setTab("evidence");
    else if (hit.kind === "pack") setTab("pack");
    else if (hit.kind === "lab") setTab("lab");
  }, [focusKey, entries]);

  const counts = useMemo(() => {
    let verified = 0, disputed = 0, evidence = 0, pack = 0, lab = 0;
    for (const e of entries) {
      if (e.kind === "claim") {
        if (e.group === "verified") verified++;
        else disputed++;
      } else if (e.kind === "evidence") evidence++;
      else if (e.kind === "pack") pack++;
      else if (e.kind === "lab") lab++;
    }
    return { verified, disputed, evidence, pack, lab };
  }, [entries]);

  const visible = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return entries.filter((e) => {
      if (tab === "verified" && !(e.kind === "claim" && e.group === "verified")) return false;
      if (tab === "disputed" && !(e.kind === "claim" && e.group !== "verified")) return false;
      if (tab === "evidence" && e.kind !== "evidence") return false;
      if (tab === "pack" && e.kind !== "pack") return false;
      if (tab === "lab" && e.kind !== "lab") return false;
      if (!needle) return true;
      if (e.kind === "claim") return e.claim.text.toLowerCase().includes(needle);
      if (e.kind === "evidence")
        return (
          e.evidence.source.title.toLowerCase().includes(needle) ||
          e.evidence.source.ref.toLowerCase().includes(needle) ||
          (e.evidence.locator?.quote ?? "").toLowerCase().includes(needle)
        );
      if (e.kind === "pack")
        return (
          (e.item.finalUrl ?? e.item.sourceUrl ?? e.item.itemId).toLowerCase().includes(needle) ||
          e.item.kind.toLowerCase().includes(needle)
        );
      if (e.kind === "lab") return e.conclusion.toLowerCase().includes(needle);
      return false;
    });
  }, [entries, tab, q]);

  const toggleSeed = (e: Research.Entry) => {
    const desc =
      e.kind === "claim"
        ? e.claim.text.slice(0, 120)
        : e.kind === "evidence"
          ? `${e.evidence.source.title} (${e.evidence.source.ref})`.slice(0, 120)
          : e.kind === "pack"
            ? `${e.item.finalUrl || e.item.sourceUrl || e.item.itemId} [${e.item.kind}]`.slice(0, 120)
            : e.kind === "lab"
              ? `Iter #${e.iteration} (metric=${e.metric}): ${e.conclusion}`.slice(0, 120)
              : e.key;
    setSelectedSeeds((prev) => {
      const next = { ...prev };
      if (next[e.key]) delete next[e.key];
      else next[e.key] = { key: e.key, description: desc };
      return next;
    });
  };

  const handleDownloadJunk = async (entry: Extract<Research.Entry, { kind: "junk" }>) => {
    if (!entry.downloadable || downloading) return;
    setDownloading(entry.junkId);
    try {
      const { blob, filename } = await client.downloadJunk(dossierId, entry.runId, entry.junkId, entry.name);
      triggerBlobDownload(blob, filename);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "下载过程废料失败。");
    } finally {
      setDownloading(null);
    }
  };

  const seedCount = Object.keys(selectedSeeds).length;

  return (
    <div className="rc-vault">
      <header className="rc-vault-bar">
        <div className="rc-vault-tabs" role="tablist" aria-label="证据库分类">
          {(
            [
              ["verified", "已核实结论", counts.verified],
              ["disputed", "争议与候选", counts.disputed],
              ["evidence", "原文摘录", counts.evidence],
              ["pack", "原件资产", counts.pack],
              ["lab", "实验记录", counts.lab],
            ] as [VaultTab, string, number][]
          ).map(([id, label, cnt]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
            >
              <span>{label}</span>
              <em>{cnt}</em>
            </button>
          ))}
        </div>

        <div className="rc-vault-tools">
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="过滤当前分类…"
            aria-label="过滤证据库"
          />
          {seedCount > 0 && (
            <button
              type="button"
              className="rh-btn is-solid"
              onClick={() => onSendSeedsToLab(Object.values(selectedSeeds))}
            >
              送入自研作种子（{seedCount}）→
            </button>
          )}
          <button type="button" className="rh-btn" onClick={() => void loadAll()}>
            刷新
          </button>
        </div>
      </header>

      {err && (
        <p className="rc-err" role="alert">
          {err}
        </p>
      )}

      <div className="rc-vault-scroll">
        {loading ? (
          <div className="rc-empty-state">
            <p>正在聚合案卷全部轮次的证据与资产……</p>
          </div>
        ) : visible.length === 0 ? (
          <div className="rc-empty-state">
            <span className="rh-micro">EMPTY</span>
            <p>该分类下暂无条目。</p>
          </div>
        ) : (
          <ul className="rc-vault-list">
            {visible.map((e) => {
              const isFocus = focusKey === e.key;
              const isSeed = Boolean(selectedSeeds[e.key]);
              return (
                <li key={e.key} className={`rc-vitem${isFocus ? " is-focus" : ""}`}>
                  <div className="rc-vitem-head">
                    <div className="rc-vitem-meta">
                      <span className="rc-kind-badge">{e.kind.toUpperCase()}</span>
                      {e.kind === "claim" && (
                        <span className={`rc-status-pill is-${e.group}`}>
                          {e.group === "verified" ? "已核实" : e.group === "disputed" ? "有争议" : "候选/其他"}
                        </span>
                      )}
                      <small className="rc-muted">
                        Run {e.runId.slice(0, 8)} · {e.live ? "实时未冻结" : `已归档 v${e.deliveryVersion}`}
                      </small>
                    </div>
                    <div className="rc-vitem-acts">
                      {isFocus && (
                        <button type="button" className="rc-link-btn" onClick={onClearFocusKey}>
                          取消高亮
                        </button>
                      )}
                      <button
                        type="button"
                        className={`rh-btn${isSeed ? " is-solid" : ""}`}
                        onClick={() => toggleSeed(e)}
                      >
                        {isSeed ? "✓ 已选为自研种子" : "＋ 选作自研种子"}
                      </button>
                    </div>
                  </div>

                  {e.kind === "claim" && (
                    <div className="rc-vitem-body">
                      <p className="rc-vitem-stmt">{e.claim.text}</p>
                      {e.reviews.length > 0 && (
                        <ul className="rc-review-list">
                          {e.reviews.map((rv) => (
                            <li key={rv.id}>
                              <b>{rv.kind}</b> · {rv.verdict}：{rv.reason}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}

                  {e.kind === "evidence" && (
                    <div className="rc-vitem-body">
                      <strong>{e.evidence.source.title}</strong>
                      <small className="rc-muted">
                        {e.evidence.source.kind} · {e.evidence.source.ref}
                      </small>
                      {e.evidence.locator?.quote && <blockquote>{e.evidence.locator.quote}</blockquote>}
                    </div>
                  )}

                  {e.kind === "pack" && (
                    <div className="rc-vitem-body">
                      <strong>{e.item.finalUrl || e.item.sourceUrl || e.item.itemId}</strong>
                      <small className="rc-muted">
                        {e.item.kind} · {e.item.mime} · {fmtBytes(e.item.bytes)} · SHA {e.item.sha256.slice(0, 10)}
                      </small>
                      {e.item.downloadUrl && (
                        <a
                          className="rc-link-btn"
                          href={
                            e.item.downloadUrl.startsWith("/v1/")
                              ? `/backend${e.item.downloadUrl}`
                              : e.item.downloadUrl
                          }
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          打开 / 下载原件 ↗
                        </a>
                      )}
                    </div>
                  )}

                  {e.kind === "lab" && (
                    <div className="rc-vitem-body">
                      <strong>
                        自研最优迭代 · Iter #{e.iteration} · Metric = {e.metric}
                      </strong>
                      <p>{e.conclusion}</p>
                    </div>
                  )}

                  {/* 精确反向引用：点击直跳 Tab 1 定稿对应版本与段落 */}
                  <div className="rc-revcites">
                    <span className="rh-micro">定稿引用位置</span>
                    {e.reverseCitations.length === 0 ? (
                      <small className="rc-muted">当前版本正文未直接引用此条目</small>
                    ) : (
                      <div className="rc-revcite-pills">
                        {e.reverseCitations.map((hit) => {
                          const cidMatch = hit.domId.match(/-([^-]+)-\d+$/);
                          const label =
                            hit.anchor.length <= 12
                              ? hit.anchor
                              : cidMatch?.[1] ?? "引";
                          return (
                            <button
                              key={`${hit.version}-${hit.domId}`}
                              type="button"
                              className="rc-revcite-btn"
                              onClick={() => onJumpToMaster(hit.version, hit.domId)}
                            >
                              定稿 v{hit.version} · {hit.heading} [{label}] ↗
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {/* 角落默认折叠的 junk/ 过程废料 */}
        <section className="rc-junk-corner" aria-label="过程废料归档">
          <button
            type="button"
            className="rc-junk-toggle"
            aria-expanded={junkOpen}
            onClick={() => setJunkOpen((v) => !v)}
          >
            <span>{junkOpen ? "▾" : "▸"} 过程废料（junk/ · 仅复盘用，不进导出）</span>
            <small>{junkLoaded ? `${junkEntries.length} 项` : "点击展开"}</small>
          </button>
          {junkOpen && (
            <div className="rc-junk-body">
              {!junkLoaded ? (
                <p className="rc-muted">正在读取过程废料清单……</p>
              ) : junkEntries.length === 0 ? (
                <p className="rc-muted">该案卷暂无归档的中间废料。</p>
              ) : (
                <ul>
                  {junkEntries.map((item) => {
                    if (item.kind !== "junk") return null;
                    return (
                      <li key={item.key}>
                        <div>
                          <b>{item.name}</b>
                          <small>
                            {item.reason} · {fmtBytes(item.bytes)} · SHA {item.sha256.slice(0, 10)}
                          </small>
                        </div>
                        {item.downloadable ? (
                          <button
                            type="button"
                            className="rh-btn"
                            disabled={downloading === item.junkId}
                            onClick={() => void handleDownloadJunk(item)}
                          >
                            {downloading === item.junkId ? "下载中…" : "下载复盘"}
                          </button>
                        ) : (
                          <small className="rc-muted">不可下载</small>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
