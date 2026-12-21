// 对话式 /Skill 召唤 + 成稿样品确认开跑（55a §3 & §6）。
// 输入框输入 `/` 唤起内置 5 个 + 自建 Skill 列表，支持自由跨界追问、生成带调研路线和成稿样品的 Blueprint，
// 确认后一键以 autonomous 模式开跑 Swarm v2，同时提供轻量自建 Skill 管理抽屉（CRUD）。
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { Research } from "../../../../packages/contracts/src/index";
import type { ResearchCaseClient } from "../../../data/research-case-live";

const MODE_LABEL: Record<Research.Mode, string> = {
  discovery: "深度探索",
  audit: "逐条核查",
  supplement: "定向补洞",
};

type SkillDraft = {
  slug: string;
  formatLabel: string;
  mode: Research.Mode;
  sectionsText: string;
  style: string;
  lensesText: string;
  sample: string;
  editingSlug: string | null;
  revision: number;
};

const EMPTY_DRAFT: SkillDraft = {
  slug: "",
  formatLabel: "",
  mode: "discovery",
  sectionsText: "背景与核心问题\n实证发现\n建议与风险",
  style: "简洁客观，结论先行，标注依据边界",
  lensesText: "一手依据、时间时效、反例边界",
  sample: "结论〔主张〕，依据〔一手来源〕，适用范围〔条件〕。",
  editingSlug: null,
  revision: 0,
};

export default function SkillComposer({
  dossierId,
  client,
  interview,
  onInterviewChange,
  onLaunched,
  onClose,
  compact,
}: {
  dossierId: string;
  client: ResearchCaseClient;
  interview: Research.Interview;
  onInterviewChange: (next: Research.Interview) => void;
  onLaunched: (started: Research.Started) => void;
  onClose?: () => void;
  compact?: boolean;
}) {
  const [skills, setSkills] = useState<Research.Skill[]>([]);
  const [selectedSlug, setSelectedSlug] = useState<string | null>(interview.skillSlug ?? null);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [slashIdx, setSlashIdx] = useState(0);
  const [manageOpen, setManageOpen] = useState(false);
  const [draft, setDraft] = useState<SkillDraft>(EMPTY_DRAFT);
  const [skillBusy, setSkillBusy] = useState(false);
  const [skillMsg, setSkillMsg] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setSelectedSlug(interview.skillSlug ?? null);
  }, [interview.skillSlug]);

  const loadSkills = async () => {
    try {
      const res = await client.listSkills();
      setSkills(res.items ?? []);
    } catch {
      /* non-fatal */
    }
  };

  useEffect(() => {
    void loadSkills();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [interview.messages.length, interview.blueprintSample?.sampleId]);

  // 检测输入框开头 `/xxx` 召唤弹窗
  const slashMatch = useMemo(() => {
    const m = text.match(/^\/([^\s]*)$/);
    return m ? m[1].toLowerCase() : null;
  }, [text]);

  const slashHits = useMemo(() => {
    if (slashMatch === null) return [];
    return skills.filter(
      (s) =>
        !slashMatch ||
        s.slug.toLowerCase().includes(slashMatch) ||
        s.formatLabel.toLowerCase().includes(slashMatch),
    );
  }, [skills, slashMatch]);

  useEffect(() => {
    setSlashIdx(0);
  }, [slashMatch]);

  const activeSkill = useMemo(
    () => (selectedSlug ? skills.find((s) => s.slug === selectedSlug) ?? null : null),
    [skills, selectedSlug],
  );

  const pickSkill = (skill: Research.Skill) => {
    setSelectedSlug(skill.slug);
    setText((prev) => (prev.startsWith("/") ? "" : prev));
    inputRef.current?.focus();
  };

  const sendTurn = async () => {
    const trimmed = text.trim();
    if (!trimmed || sending) return;
    // 若用户直接输入 `/提案 关于xxx`，自动拆出 skillSlug 和正文
    let msgToSend = trimmed;
    let slugArg: string | null | undefined = selectedSlug;
    const inlineSlash = trimmed.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
    if (inlineSlash) {
      const hit = skills.find(
        (s) => s.slug.toLowerCase() === inlineSlash[1].toLowerCase() || s.formatLabel === inlineSlash[1],
      );
      if (hit) {
        slugArg = hit.slug;
        setSelectedSlug(hit.slug);
        msgToSend = (inlineSlash[2] ?? "").trim() || `使用 /${hit.slug} 模板开始讨论这份课题。`;
      }
    }

    setSending(true);
    setErr(null);
    const idemp = crypto.randomUUID();
    try {
      const next = await client.interview(
        dossierId,
        {
          revision: interview.revision,
          message: msgToSend,
          skillSlug: slugArg,
        },
        idemp,
      );
      onInterviewChange(next);
      setText("");
    } catch (e: any) {
      if (e?.code === "STALE_REVISION") {
        try {
          const fresh = await client.getCase(dossierId);
          onInterviewChange(fresh.interview);
          setErr("对话状态已更新，请再点一次发送。");
        } catch {
          setErr(e?.message ?? "发送失败，请重试。");
        }
      } else {
        setErr(e instanceof Error ? e.message : "发送失败，请稍后重试。");
      }
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (slashHits.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSlashIdx((i) => (i + 1) % slashHits.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSlashIdx((i) => (i - 1 + slashHits.length) % slashHits.length);
        return;
      }
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        pickSkill(slashHits[slashIdx] ?? slashHits[0]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setText("");
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void sendTurn();
    }
  };

  const launch = async () => {
    const bp = interview.blueprintSample;
    if (!bp || launching) return;
    setLaunching(true);
    setErr(null);
    const idemp = crypto.randomUUID();
    try {
      const started = await client.launchFromBlueprint(
        dossierId,
        { revision: interview.revision, sampleId: bp.sampleId },
        idemp,
      );
      onLaunched(started);
    } catch (e: any) {
      if (e?.code === "CASE_BUSY") {
        setErr("当前课题已有进行中的群研，请等上一轮结束后再发起新行动。");
      } else if (e?.code === "STALE_REVISION") {
        const fresh = await client.getCase(dossierId).catch(() => null);
        if (fresh) onInterviewChange(fresh.interview);
        setErr("样品版本已刷新，请确认最新样品后再开跑。");
      } else {
        setErr(e instanceof Error ? e.message : "启动群研失败，请重试。");
      }
    } finally {
      setLaunching(false);
    }
  };

  const saveCustomSkill = async () => {
    const sections = draft.sectionsText
      .split(/\n+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const lenses = draft.lensesText
      .split(/[、,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!draft.slug.trim() || sections.length === 0 || lenses.length === 0) {
      setSkillMsg("请填写名称、至少 1 个章节和 1 个审查视角。");
      return;
    }
    setSkillBusy(true);
    setSkillMsg(null);
    try {
      const payload = {
        formatLabel: draft.formatLabel.trim() || draft.slug.trim(),
        mode: draft.mode,
        sections,
        style: draft.style.trim() || "清晰严谨，结论先行",
        lenses,
        sample: draft.sample.trim() || "结论〔主张〕，依据〔一手来源〕。",
      };
      if (draft.editingSlug) {
        await client.updateSkill(draft.editingSlug, { ...payload, revision: draft.revision });
      } else {
        await client.createSkill({ slug: draft.slug.trim(), ...payload });
      }
      await loadSkills();
      setDraft(EMPTY_DRAFT);
      setSkillMsg("已保存自建 Skill。");
    } catch (e) {
      setSkillMsg(e instanceof Error ? e.message : "保存失败，请检查名称或内容。");
    } finally {
      setSkillBusy(false);
    }
  };

  const removeCustomSkill = async (s: Research.Skill) => {
    setSkillBusy(true);
    setSkillMsg(null);
    try {
      await client.deleteSkill(s.slug, s.revision);
      if (selectedSlug === s.slug) setSelectedSlug(null);
      await loadSkills();
    } catch (e) {
      setSkillMsg(e instanceof Error ? e.message : "删除失败");
    } finally {
      setSkillBusy(false);
    }
  };

  const bp = interview.blueprintSample;

  return (
    <section className={`rc-composer${compact ? " is-compact" : ""}`} aria-label="研究定题与 /Skill 蓝图工作台">
      <header className="rc-comp-head">
        <div>
          <span className="rh-micro">CASE INTAKE · /SKILL &amp; BLUEPRINT</span>
          <h2>
            {compact ? "发起新一轮研究行动" : "先和研究助手定清成品与路线"}
          </h2>
          <p>输入 <code>/</code> 召唤体裁 Skill（如 <code>/提案</code> <code>/调研报告</code> <code>/事实核查</code>），也可以直接用自然语言说明需求。Skill 只约束成品形态，AI 仍可自主跨界补查。</p>
        </div>
        <div className="rc-comp-head-acts">
          <button type="button" className="rh-btn" onClick={() => setManageOpen((v) => !v)}>
            {manageOpen ? "返回对话" : "管理自建 /Skill"}
          </button>
          {onClose && (
            <button type="button" className="rh-btn" onClick={onClose}>
              收起
            </button>
          )}
        </div>
      </header>

      {manageOpen ? (
        <div className="rc-skill-mgr">
          <div className="rc-skill-list">
            <span className="rh-micro">可用 /Skill · {skills.length}</span>
            <ul>
              {skills.map((s) => (
                <li key={s.slug}>
                  <div>
                    <strong>/{s.slug}</strong>
                    <small>{MODE_LABEL[s.mode]} · {s.builtin ? "内置" : `自建 v${s.revision}`}</small>
                    <p>{s.sections.join(" / ")}</p>
                  </div>
                  {!s.builtin && (
                    <div className="rc-skill-row-acts">
                      <button
                        type="button"
                        className="rh-btn"
                        disabled={skillBusy}
                        onClick={() =>
                          setDraft({
                            slug: s.slug,
                            formatLabel: s.formatLabel,
                            mode: s.mode,
                            sectionsText: s.sections.join("\n"),
                            style: s.style,
                            lensesText: s.lenses.join("、"),
                            sample: s.sample,
                            editingSlug: s.slug,
                            revision: s.revision,
                          })
                        }
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        className="rh-btn dm-danger"
                        disabled={skillBusy}
                        onClick={() => void removeCustomSkill(s)}
                      >
                        删除
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </div>
          <form
            className="rc-skill-form"
            onSubmit={(e) => {
              e.preventDefault();
              void saveCustomSkill();
            }}
          >
            <span className="rh-micro">{draft.editingSlug ? `编辑 /${draft.editingSlug}` : "新建自建 /Skill"}</span>
            <label>
              <span>名称（slug，1–32 字，不含 /）</span>
              <input
                value={draft.slug}
                disabled={Boolean(draft.editingSlug)}
                onChange={(e) => setDraft((d) => ({ ...d, slug: e.target.value }))}
                placeholder="例如：行业尽调"
              />
            </label>
            <label>
              <span>成品体裁标签</span>
              <input
                value={draft.formatLabel}
                onChange={(e) => setDraft((d) => ({ ...d, formatLabel: e.target.value }))}
                placeholder="例如：行业尽调报告"
              />
            </label>
            <label>
              <span>默认研究模式</span>
              <select
                value={draft.mode}
                onChange={(e) => setDraft((d) => ({ ...d, mode: e.target.value as Research.Mode }))}
              >
                <option value="discovery">discovery · 深度探索</option>
                <option value="audit">audit · 逐条核查</option>
                <option value="supplement">supplement · 定向补洞</option>
              </select>
            </label>
            <label>
              <span>章节结构（每行一节）</span>
              <textarea
                rows={4}
                value={draft.sectionsText}
                onChange={(e) => setDraft((d) => ({ ...d, sectionsText: e.target.value }))}
              />
            </label>
            <label>
              <span>行文风格</span>
              <input
                value={draft.style}
                onChange={(e) => setDraft((d) => ({ ...d, style: e.target.value }))}
              />
            </label>
            <label>
              <span>默认审查视角（顿号或逗号分隔）</span>
              <input
                value={draft.lensesText}
                onChange={(e) => setDraft((d) => ({ ...d, lensesText: e.target.value }))}
              />
            </label>
            <label>
              <span>成稿样例句式</span>
              <textarea
                rows={2}
                value={draft.sample}
                onChange={(e) => setDraft((d) => ({ ...d, sample: e.target.value }))}
              />
            </label>
            {skillMsg && <p className="rc-inline-msg">{skillMsg}</p>}
            <div className="rc-skill-form-acts">
              <button type="submit" className="rh-btn is-solid" disabled={skillBusy}>
                {draft.editingSlug ? "保存修改" : "创建 /Skill"}
              </button>
              {draft.editingSlug && (
                <button type="button" className="rh-btn" onClick={() => setDraft(EMPTY_DRAFT)}>
                  取消编辑
                </button>
              )}
            </div>
          </form>
        </div>
      ) : (
        <div className="rc-comp-grid">
          <div className="rc-comp-chat">
            <div className="rc-skill-chips" role="list" aria-label="快捷 /Skill">
              {skills.slice(0, 8).map((s) => (
                <button
                  key={s.slug}
                  type="button"
                  className={`rc-chip${selectedSlug === s.slug ? " is-on" : ""}`}
                  onClick={() => setSelectedSlug((cur) => (cur === s.slug ? null : s.slug))}
                  title={`${s.sections.join(" → ")} · ${s.style}`}
                >
                  /{s.slug}
                </button>
              ))}
            </div>

            <div className="rc-chat-feed">
              {interview.messages.length === 0 ? (
                <div className="rc-chat-welcome">
                  <span className="rh-micro">READY</span>
                  <p>
                    告诉我你想产出一份什么样的成品（例如：<code>/提案 关于未成年人网络游戏防沉迷机制优化</code>，或直接描述要查证的观点与问题）。
                  </p>
                  <p>我会先确认核心范围，然后给出<strong>调研路线 + 成稿样品</strong>，你点头后自动开跑群研。</p>
                </div>
              ) : (
                interview.messages.map((m, idx) => (
                  <div key={idx} className={`rc-msg is-${m.role}`}>
                    <i>{m.role === "user" ? "你" : "AI"}</i>
                    <div className="rc-msg-body">{m.text}</div>
                  </div>
                ))
              )}
              {sending && (
                <div className="rc-msg is-assistant is-pending">
                  <i>AI</i>
                  <div className="rc-msg-body">正在整理路线与成稿样品……</div>
                </div>
              )}
              <div ref={endRef} />
            </div>

            {err && (
              <p className="rc-err" role="alert">
                {err}
              </p>
            )}

            <div className="rc-input-wrap">
              {slashHits.length > 0 && (
                <ul className="rc-slash-pop" role="listbox" aria-label="选择 /Skill">
                  {slashHits.map((s, i) => (
                    <li key={s.slug}>
                      <button
                        type="button"
                        role="option"
                        aria-selected={i === slashIdx}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          pickSkill(s);
                        }}
                      >
                        <strong>/{s.slug}</strong>
                        <em>{MODE_LABEL[s.mode]}</em>
                        <span>{s.sections.join(" · ")}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {activeSkill && (
                <div className="rc-active-skill">
                  <span>
                    已挂载 <strong>/{activeSkill.slug}</strong>（{activeSkill.formatLabel} · {MODE_LABEL[activeSkill.mode]}）
                  </span>
                  <button type="button" onClick={() => setSelectedSlug(null)}>
                    解除
                  </button>
                </div>
              )}
              <div className="rc-input-row">
                <textarea
                  ref={inputRef}
                  rows={2}
                  value={text}
                  disabled={sending || launching}
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={handleKeyDown}
                  placeholder="输入 / 召唤 Skill，或直接写下你的研究需求、对象与期望交付物（Enter 发送，Shift+Enter 换行）"
                />
                <button
                  type="button"
                  className="rh-btn is-solid"
                  disabled={!text.trim() || sending || launching}
                  onClick={() => void sendTurn()}
                >
                  {sending ? "思考中…" : "发送"}
                </button>
              </div>
            </div>
          </div>

          <aside className="rc-blueprint-pane" aria-label="成稿样品预览">
            <header>
              <span className="rh-micro">BLUEPRINT SAMPLE · 成稿样品</span>
              {bp ? <em>{bp.formatLabel} · {MODE_LABEL[bp.contract.mode]}</em> : <em>待生成</em>}
            </header>
            {!bp ? (
              <div className="rc-bp-empty">
                <p>在左侧说明主题与目标后，这里会生成：</p>
                <ul>
                  <li>成品体裁、章节骨架与行文风格</li>
                  <li>成稿段落/表格样品（先看样子再动工）</li>
                  <li>实际派出的独立调研路线与跨界视角</li>
                </ul>
              </div>
            ) : (
              <div className="rc-bp-body">
                <h3>{bp.title}</h3>
                <div className="rc-bp-meta">
                  <span>风格：{bp.style}</span>
                  <span>预算上限：最多 {bp.contract.budget.rounds} 轮 / {bp.contract.budget.minutes} 分钟</span>
                </div>
                <div className="rc-bp-block">
                  <span className="rh-micro">章节结构（{bp.sections.length} 节）</span>
                  <ol className="rc-bp-secs">
                    {bp.sections.map((sec, i) => (
                      <li key={i}>{sec}</li>
                    ))}
                  </ol>
                </div>
                <div className="rc-bp-block">
                  <span className="rh-micro">调研路线（{bp.routes.length} 条）</span>
                  <ul className="rc-bp-routes">
                    {bp.routes.map((r) => (
                      <li key={r.id}>
                        <b>{r.title}</b>
                        {r.idea && <small>{r.idea}</small>}
                      </li>
                    ))}
                  </ul>
                </div>
                <div className="rc-bp-block">
                  <span className="rh-micro">样品预览（占位符绝不入证据池）</span>
                  <pre className="rc-bp-sample">{bp.sampleMarkdown}</pre>
                </div>
                <footer className="rc-bp-foot">
                  <button
                    type="button"
                    className="rh-btn is-solid rc-launch-btn"
                    disabled={launching || sending}
                    onClick={() => void launch()}
                  >
                    {launching ? "正在启动群研…" : "按此样品开跑群研 →"}
                  </button>
                  <small>免二次澄清确认 · 群研完成后自动融合进「定稿」</small>
                </footer>
              </div>
            )}
          </aside>
        </div>
      )}
    </section>
  );
}
