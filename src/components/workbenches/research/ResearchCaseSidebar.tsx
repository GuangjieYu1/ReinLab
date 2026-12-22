// 研究台专用档案菜单（55a §6）：
// 仅用于 live research；把研究档案分为「我的课题（standalone）」和默认折叠的「跨台委托（delegation_aggregate）」。
// 保留原 DossierMenu 的改名 / 目标 / 标为完成 / 归档 / 删除动作，新建固定 kind: 'topic'。
import { useCallback, useEffect, useRef, useState } from "react";
import type { Research } from "../../../../packages/contracts/src/index";
import type { BenchId, Confirmation, Dossier } from "../../dossier/adapter";
import { DossierError } from "../../dossier/adapter";
import { dossiers, when } from "../../dossier/store";
import { CODES } from "../benches";
import { liveResearchCaseClient } from "../../../data/research-case-live";
import "../../dossier/dossier.css";
import "./research-case.css";

const WORK: Record<Dossier["work"]["state"], string> = {
  idle: "",
  running: "运行中",
  waiting: "等你处理",
  failed: "上次失败",
};
const LIFE: Record<Dossier["lifecycle"], string> = {
  active: "进行中",
  completed: "已完成",
  archived: "已归档",
};

export function upstreamBenchHref(upstream: { bench: BenchId; dossierId: string }): string {
  const q = new URLSearchParams(window.location.search);
  const out = new URLSearchParams({
    preview: "workbench",
    studio: upstream.bench,
    dossier: upstream.dossierId,
  });
  if (q.get("design")) out.set("design", q.get("design")!);
  return `${window.location.pathname}?${out}`;
}

export default function ResearchCaseSidebar({
  current,
  onSwitch,
  onConfirm,
}: {
  current: Dossier | null;
  onSwitch: (id: string) => void;
  onConfirm: (c: Confirmation) => void;
}) {
  const [rows, setRows] = useState<Research.Row[] | null>(null);
  const [archivedRows, setArchivedRows] = useState<Dossier[] | null>(null);
  const [view, setView] = useState<"active" | "archived">("active");
  const [q, setQ] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<"title" | "intent" | null>(null);
  const [draft, setDraft] = useState("");
  const [creating, setCreating] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [delegOpen, setDelegOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      if (view === "active") {
        const res = await liveResearchCaseClient.listCases({ limit: 100 });
        setRows(res.items ?? []);
        const hitDeleg = (res.items ?? []).some(
          (r) => r.caseKind === "delegation_aggregate" && r.dossier.id === current?.id,
        );
        if (hitDeleg) setDelegOpen(true);
      } else {
        const list = await dossiers().list("research", { view: "archived" });
        setArchivedRows(list as unknown as Dossier[]);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "课题列表没有读到，请稍后重试。");
    }
  }, [view, current?.id]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (editing || creating) input.current?.focus();
  }, [editing, creating]);

  const run = async (f: () => Promise<unknown>) => {
    setMsg(null);
    try {
      await f();
      await load();
    } catch (e) {
      setMsg(e instanceof DossierError || e instanceof Error ? e.message : "没有成功，请重试");
    }
  };

  const save = () =>
    current &&
    run(async () => {
      await dossiers().update(current.id, {
        baseVersion: current.version,
        ...(editing === "title" ? { title: draft } : { intent: draft }),
      });
      setEditing(null);
    });

  const create = () =>
    run(async () => {
      const d = await dossiers().create({
        bench: "research",
        kind: "topic",
        ...(newTitle.trim() ? { title: newTitle.trim() } : {}),
      });
      setCreating(false);
      setNewTitle("");
      onSwitch(d.id);
    });

  const needle = q.trim().toLowerCase();
  const filtered = (rows ?? []).filter((r) => {
    if (r.dossier.lifecycle === "archived") return false;
    if (!needle) return true;
    return (
      r.dossier.title.toLowerCase().includes(needle) ||
      (r.upstream?.title ?? "").toLowerCase().includes(needle) ||
      (r.upstream?.bench ? CODES[r.upstream.bench].toLowerCase().includes(needle) : false)
    );
  });

  const standalone = filtered.filter((r) => r.caseKind === "standalone");
  const delegated = filtered.filter((r) => r.caseKind === "delegation_aggregate");
  const showDeleg = delegOpen || Boolean(needle && delegated.length > 0);

  return (
    <div className="dm rc-dm" role="dialog" aria-label="研究课题档案">
      {current && (
        <section className="dm-cur">
          <span className="rh-micro">
            当前课题 · {LIFE[current.lifecycle]}
            {WORK[current.work.state] && ` · ${WORK[current.work.state]}`}
          </span>
          {editing === "title" ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void save();
              }}
            >
              <input ref={input} value={draft} onChange={(e) => setDraft(e.target.value)} aria-label="课题标题" />
              <button className="rh-btn is-solid">保存</button>
              <button type="button" className="rh-btn" onClick={() => setEditing(null)}>
                取消
              </button>
            </form>
          ) : (
            <h3>
              {current.title}
              <button
                className="rh-btn dm-edit"
                onClick={() => {
                  setDraft(current.title);
                  setEditing("title");
                }}
              >
                改名
              </button>
            </h3>
          )}
          {editing === "intent" ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void save();
              }}
            >
              <input
                ref={input}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                aria-label="目标 / 简介"
                placeholder="这份课题要解决什么问题"
              />
              <button className="rh-btn is-solid">保存</button>
              <button type="button" className="rh-btn" onClick={() => setEditing(null)}>
                取消
              </button>
            </form>
          ) : (
            <p className="dm-intent">
              {current.intent ?? <em>还没写目标</em>}
              <button
                className="rh-btn dm-edit"
                onClick={() => {
                  setDraft(current.intent ?? "");
                  setEditing("intent");
                }}
              >
                {current.intent ? "修改目标" : "写目标"}
              </button>
            </p>
          )}
          <div className="dm-acts">
            {current.lifecycle !== "archived" && (
              <button
                className="rh-btn"
                onClick={() =>
                  void run(() =>
                    dossiers().update(current.id, {
                      baseVersion: current.version,
                      lifecycle: current.lifecycle === "completed" ? "active" : "completed",
                    }),
                  )
                }
              >
                {current.lifecycle === "completed" ? "恢复进行中" : "标为完成"}
              </button>
            )}
            {current.lifecycle === "archived" ? (
              <button className="rh-btn" onClick={() => void run(() => dossiers().unarchive(current.id))}>
                取消归档
              </button>
            ) : (
              <button
                className="rh-btn"
                onClick={() =>
                  void run(async () => {
                    const r = await dossiers().archive(current.id);
                    if ("confirmation" in r) onConfirm(r.confirmation);
                  })
                }
              >
                归档
              </button>
            )}
            <button
              className="rh-btn dm-danger"
              onClick={() =>
                void run(async () => onConfirm((await dossiers().remove(current.id)).confirmation))
              }
            >
              删除
            </button>
          </div>
        </section>
      )}

      <section className="dm-list">
        <div className="dm-tools">
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="搜索课题或跨台项目"
            aria-label="搜索研究课题"
          />
          <div className="dm-seg" role="tablist">
            <button aria-selected={view === "active"} onClick={() => setView("active")}>
              进行中
            </button>
            <button aria-selected={view === "archived"} onClick={() => setView("archived")}>
              已归档
            </button>
          </div>
        </div>
        {error && <p className="dm-msg">{error}</p>}

        <div className="dm-scroll">
        {view === "archived" ? (
          archivedRows === null ? (
            <p className="dm-empty">正在读取…</p>
          ) : (() => {
            const matchedArch = archivedRows.filter((d) => !needle || d.title.toLowerCase().includes(needle));
            return matchedArch.length === 0 ? (
              <p className="dm-empty">没有归档的课题</p>
            ) : (
              <ol>
                {matchedArch.map((d) => (
                  <li key={d.id}>
                    <button aria-current={d.id === current?.id || undefined} onClick={() => onSwitch(d.id)}>
                      <b>{d.title}</b>
                      <small>{when(d.lastActivityAt)}</small>
                    </button>
                  </li>
                ))}
              </ol>
            );
          })()
        ) : rows === null ? (
          <p className="dm-empty">正在读取…</p>
        ) : (
          <div className="rc-dm-groups">
            <div className="rc-dm-group">
              <div className="rc-dm-head">
                <span className="rh-micro">我的课题</span>
                <em>{standalone.length}</em>
              </div>
              {standalone.length === 0 ? (
                <p className="dm-empty">{needle ? "没有匹配的独立课题" : "还没有独立研究课题"}</p>
              ) : (
                <ol>
                  {standalone.map((r) => (
                    <li key={r.dossier.id}>
                      <button
                        aria-current={r.dossier.id === current?.id || undefined}
                        onClick={() => onSwitch(r.dossier.id)}
                      >
                        <b>{r.dossier.title}</b>
                        <small>
                          {[
                            when(r.updatedAt),
                            r.activeMasterVersion ? `定稿 v${r.activeMasterVersion}` : "未出稿",
                            WORK[r.dossier.work.state],
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </small>
                      </button>
                    </li>
                  ))}
                </ol>
              )}
            </div>

            <div className="rc-dm-group rc-dm-deleg">
              <button
                type="button"
                className="rc-dm-toggle"
                aria-expanded={showDeleg}
                onClick={() => setDelegOpen((v) => !v)}
              >
                <span className="rh-micro">{showDeleg ? "▾" : "▸"} 跨台委托</span>
                <em>{delegated.length}</em>
              </button>
              {showDeleg &&
                (delegated.length === 0 ? (
                  <p className="dm-empty">暂无跨台关联案卷</p>
                ) : (
                  <ol>
                    {delegated.map((r) => (
                      <li key={r.dossier.id}>
                        <button
                          aria-current={r.dossier.id === current?.id || undefined}
                          onClick={() => onSwitch(r.dossier.id)}
                        >
                          <div className="rc-dm-row-title">
                            {r.upstream && <i className="rc-bench-tag">{CODES[r.upstream.bench]}</i>}
                            <b>{r.upstream?.title || r.dossier.title}</b>
                          </div>
                          <small>
                            {[
                              when(r.updatedAt),
                              r.activeMasterVersion ? `定稿 v${r.activeMasterVersion}` : "未出稿",
                              WORK[r.dossier.work.state],
                              r.upstream && !r.upstream.available ? "上游已删" : "",
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </small>
                        </button>
                      </li>
                    ))}
                  </ol>
                ))}
            </div>
          </div>
        )}
        </div>

        <div className="dm-foot">
        {creating ? (
          <form
            className="dm-new"
            onSubmit={(e) => {
              e.preventDefault();
              void create();
            }}
          >
            <input
              ref={input}
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              placeholder="课题标题（可以先不填）"
              aria-label="新课题标题"
            />
            <button className="rh-btn is-solid">新建</button>
            <button type="button" className="rh-btn" onClick={() => setCreating(false)}>
              取消
            </button>
          </form>
        ) : (
          <button className="dm-add" onClick={() => setCreating(true)}>
            ＋ 新建研究课题
          </button>
        )}
        </div>
      </section>
      {msg && (
        <p className="dm-msg" role="alert">
          {msg}
        </p>
      )}
    </div>
  );
}
