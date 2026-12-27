import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent } from 'react';
import { RichBlocks } from '../../richText';
import { api, engrApiUrl, errMsg, shortRepoName } from './api';
import type { ChangeDecision, ChangeOrder, FaceId, GrillOption, ProjectBundle } from './types';

interface ScanProgress {
  active: boolean;
  phase: string;
  pct: number;
  elapsedSec: number;
  steps: Array<{ at: string; kind: string; text: string }>;
}

interface Answer {
  key: string;
  text: string;
  custom?: boolean;
}

interface SpecSplit {
  repoName: string;
  repos?: string[];
  title: string;
  summary?: string;
  allowPaths: string[];
  order: number;
}

interface GrillRes {
  project?: ProjectBundle;
  needMoreRound?: boolean;
  reason?: string;
  planReady?: boolean;
  tasks?: { id: string }[];
}

const normOptions = (q: ChangeDecision): GrillOption[] =>
  (q.options || []).map((o, idx) =>
    typeof o === 'string'
      ? { key: String.fromCharCode(65 + idx), text: o }
      : { key: o.key || String.fromCharCode(65 + idx), text: o.text, recommended: o.recommended },
  );

const recommendedOf = (q: ChangeDecision): GrillOption | undefined => {
  const opts = normOptions(q);
  return opts.find((o) => o.recommended) || opts.find((o) => o.key === q.recommended) || opts[0];
};

const isClosedChange = (c: ChangeOrder) =>
  Boolean(c.archived) || c.status === 'pushed' || c.status === 'done';

export interface EngrPlanFaceProps {
  project: ProjectBundle | null;
  activeChangeId: string | null;
  composingSignal: number;
  onSelectChangeId: (id: string | null) => void;
  onSelectTaskId: (id: string | null) => void;
  onProjectChange: (p?: ProjectBundle) => void;
  onRefreshProject: () => Promise<void>;
  onSwitchFace: (face: FaceId) => void;
  toast: (msg: string, tone?: 'ok' | 'warn' | 'error') => void;
}

// 02 拍板：单栏全宽工作区（需求列表与历史归档统一由外层左侧 EngrExplorer 承载，消除重复双侧栏）
export default function EngrPlanFace({
  project,
  activeChangeId,
  composingSignal,
  onSelectChangeId,
  onSelectTaskId,
  onProjectChange,
  onRefreshProject,
  onSwitchFace,
  toast,
}: EngrPlanFaceProps) {
  const pid = project?.id || null;
  const changes = useMemo(() => project?.changes || [], [project?.changes]);
  const activeChanges = useMemo(() => changes.filter((c) => !isClosedChange(c)), [changes]);

  const [composing, setComposing] = useState(false);

  // New Change composer state (supports up to 8 screenshots via upload, ⌘V paste, or drag-and-drop)
  const [text, setText] = useState('');
  const [images, setImages] = useState<Array<{ id: string; base64: string; name: string }>>([]);
  const [dragging, setDragging] = useState(false);
  const [submittingNew, setSubmittingNew] = useState(false);
  const [scan, setScan] = useState<ScanProgress | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // Active grill state
  const [drafts, setDrafts] = useState<Record<string, Answer>>({});
  const [grillBusy, setGrillBusy] = useState(false);
  const [judgeNotice, setJudgeNotice] = useState('');

  // Confirm plan state
  const [splitMode, setSplitMode] = useState(false);
  const [confirmBusy, setConfirmBusy] = useState(false);

  useEffect(() => {
    if (composingSignal > 0) setComposing(true);
  }, [composingSignal]);

  // Clicking a change in outer EngrExplorer exits composing mode automatically
  useEffect(() => {
    if (activeChangeId) setComposing(false);
  }, [activeChangeId]);

  const change = useMemo(() => {
    if (composing) return null;
    if (activeChangeId) {
      const hit = changes.find((c) => c.id === activeChangeId);
      if (hit) return hit;
    }
    return activeChanges[0] || null;
  }, [composing, activeChangeId, changes, activeChanges]);

  useEffect(() => {
    if (!submittingNew || !pid) return;
    let alive = true;
    const poll = async () => {
      try {
        const s = await api<ScanProgress>(`/api/projects/${encodeURIComponent(pid)}/changes/scan-progress`);
        if (alive) setScan(s);
      } catch {
        /* ignore */
      }
    };
    void poll();
    const t = window.setInterval(() => { void poll(); }, 850);
    return () => { alive = false; window.clearInterval(t); };
  }, [submittingNew, pid]);

  useEffect(() => {
    if (!change) {
      setDrafts({});
      setJudgeNotice('');
      return;
    }
    const init: Record<string, Answer> = {};
    for (const q of change.decisions || []) {
      if (q.chosenKey && q.chosen) {
        init[q.id] = { key: q.chosenKey, text: q.chosen, custom: q.chosenKey === 'CUSTOM' };
      }
    }
    setDrafts(init);
    setJudgeNotice('');
    setSplitMode(false);
  }, [change?.id, change?.round]);

  const MAX_IMAGES = 8;

  const takeFiles = (fileList: File[]) => {
    const imgs = fileList.filter((f) => f.type.startsWith('image/'));
    if (!imgs.length) {
      toast('当前仅支持粘贴、拖拽或上传截图图片', 'warn');
      return;
    }
    const remaining = Math.max(0, MAX_IMAGES - images.length);
    if (remaining <= 0) {
      toast(`单条需求最多附加 ${MAX_IMAGES} 张截图`, 'warn');
      return;
    }
    const batch = imgs.slice(0, remaining);
    if (imgs.length > remaining) {
      toast(`已超过上限，本次附加前 ${remaining} 张（最多 ${MAX_IMAGES} 张）`, 'warn');
    }
    for (const f of batch) {
      const r = new FileReader();
      r.onload = () => {
        const id = `img_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        setImages((prev) =>
          prev.length >= MAX_IMAGES
            ? prev
            : [...prev, { id, base64: String(r.result), name: f.name || `screenshot-${Date.now()}.png` }],
        );
      };
      r.onerror = () => toast(`读取图片失败：${f.name}`, 'error');
      r.readAsDataURL(f);
    }
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = Array.from(e.clipboardData.items)
      .filter((it) => it.kind === 'file' && it.type.startsWith('image/'))
      .map((it) => it.getAsFile())
      .filter((f): f is File => Boolean(f));
    if (pasted.length > 0) {
      e.preventDefault();
      takeFiles(pasted);
    }
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    if (submittingNew) return;
    const dropped = Array.from(e.dataTransfer.files || []);
    if (dropped.length) takeFiles(dropped);
  };

  const submitNewChange = async () => {
    if (!pid || submittingNew || (!text.trim() && images.length === 0)) return;
    setSubmittingNew(true);
    setScan({
      active: true,
      phase: images.length ? `01 启动高推理 DSH 读图（${images.length} 张）与代码侦察` : '01 启动高推理 DSH 代码侦察',
      pct: 8,
      elapsedSec: 0,
      steps: [{ at: new Date().toISOString().slice(11, 19), kind: 'phase', text: '正在定位真实仓库入口、截图元素与前后端接口…' }],
    });
    try {
      const res = await api<{ project?: ProjectBundle; change?: ChangeOrder; id?: string }>(
        `/api/projects/${encodeURIComponent(pid)}/changes`,
        {
          method: 'POST',
          body: {
            rawText: text.trim(),
            images: images.map((img) => ({ base64: img.base64, name: img.name })),
            imageBase64: images[0]?.base64,
            imageName: images[0]?.name,
            channel: images.length > 1 ? `多图直投 (${images.length})` : images.length === 1 ? '截图直投' : '一句话直投',
          },
        },
      );
      setText('');
      setImages([]);
      setScan(null);
      setComposing(false);
      if (res.project) onProjectChange(res.project);
      else await onRefreshProject();
      const newId = res.change?.id || res.id || null;
      if (newId) onSelectChangeId(newId);
      toast('需求已建单，DSH 已产出代码侦察与拍板题');
    } catch (e) {
      toast(`投入需求失败：${errMsg(e)}`, 'error');
    } finally {
      setSubmittingNew(false);
    }
  };

  const questions = change?.decisions || [];
  const answeredCount = questions.filter((q) => Boolean(drafts[q.id]?.text?.trim())).length;
  const allAnswered = questions.length > 0 && answeredCount === questions.length;

  const adoptRecommended = () => {
    const next: Record<string, Answer> = { ...drafts };
    for (const q of questions) {
      const rec = recommendedOf(q);
      if (rec) next[q.id] = { key: rec.key, text: rec.text };
    }
    setDrafts(next);
  };

  const submitGrill = async () => {
    if (!pid || !change || !allAnswered || grillBusy) return;
    setGrillBusy(true);
    setJudgeNotice('');
    try {
      const res = await api<GrillRes>(
        `/api/projects/${encodeURIComponent(pid)}/changes/${encodeURIComponent(change.id)}/grill-next`,
        { method: 'POST', body: { answers: drafts } },
      );
      if (res.project) onProjectChange(res.project);
      else await onRefreshProject();
      if (res.needMoreRound) {
        setJudgeNotice(res.reason || 'DSH 认为还有关键口径需确认，已进入下一轮');
        setDrafts({});
      } else if (res.planReady) {
        toast('拍板收敛完毕，已生成执行计划，请确认派发');
      } else {
        toast(`已派发 ${res.tasks?.length || 1} 张任务卡 → 03 落地`);
        onSwitchFace('03');
      }
    } catch (e) {
      toast(`拍板裁定失败：${errMsg(e)}`, 'error');
    } finally {
      setGrillBusy(false);
    }
  };

  const splitsData = useMemo(() => {
    if (!change) return { unified: [] as SpecSplit[], perRepo: [] as SpecSplit[] };
    const impactRepos = change.impact?.repos?.length
      ? change.impact.repos
      : (project?.repos?.[0] ? [project.repos[0].name] : []);
    const primaryRepo = impactRepos[0] || 'workspace';
    const unified: SpecSplit[] = [
      {
        repoName: primaryRepo,
        repos: impactRepos,
        title: change.title,
        summary: change.plan?.summary || change.aiSummary || change.rawText,
        allowPaths: change.impact?.files || [],
        order: 1,
      },
    ];
    const perRepo: SpecSplit[] = (change.plan?.worktreeSplits?.length
      ? change.plan.worktreeSplits
      : impactRepos.map((r, i) => ({
          repoName: r,
          repos: [r],
          title: `${change.title} (${shortRepoName(r)})`,
          summary: change.plan?.summary || '',
          allowPaths: [],
          order: i + 1,
        }))
    ).map((s, i) => ({ ...s, allowPaths: s.allowPaths || [], order: s.order ?? i + 1 }));
    return { unified, perRepo };
  }, [change, project?.repos]);

  const confirmPlan = async () => {
    if (!pid || !change || confirmBusy) return;
    setConfirmBusy(true);
    try {
      const splits = splitMode ? splitsData.perRepo : splitsData.unified;
      const res = await api<GrillRes>(
        `/api/projects/${encodeURIComponent(pid)}/changes/${encodeURIComponent(change.id)}/confirm-plan`,
        {
          method: 'POST',
          body: { splits, sequential: splitMode && splits.length > 1, splitCards: splitMode },
        },
      );
      if (res.project) onProjectChange(res.project);
      else await onRefreshProject();
      toast('计划已派发到 03 落地，DSH 主控已接管同一会话继续开发');
      onSwitchFace('03');
    } catch (e) {
      toast(`派发失败：${errMsg(e)}`, 'error');
    } finally {
      setConfirmBusy(false);
    }
  };

  const toggleArchive = async (c: ChangeOrder, archived: boolean) => {
    if (!pid) return;
    try {
      const r = await api<{ project?: ProjectBundle }>(`/api/projects/${encodeURIComponent(pid)}/archive/toggle`, {
        method: 'POST',
        body: { kind: 'change', id: c.id, archived },
      });
      if (r.project) onProjectChange(r.project);
      else await onRefreshProject();
      toast(archived ? `已归档 ${c.id}` : `${c.id} 已移回进行中`);
    } catch (e) {
      toast(errMsg(e), 'error');
    }
  };

  if (!project) {
    return (
      <div className="enlive-empty">
        <div className="enlive-empty-box">
          <header>
            <span>02 // GRILL &amp; PLAN</span>
            <span>NO PROJECT</span>
          </header>
          <div>
            <h3>尚未载入工程</h3>
            <p>请先为当前档案完成工程建档。</p>
          </div>
        </div>
      </div>
    );
  }

  const isPlanReady = change?.status === 'plan_ready';
  const isDispatched = Boolean(change?.linkedTaskIds?.length);
  const thumbs = (change?.attachments || []).filter((a) => a.kind === 'image' && a.url);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      {/* 单一顶栏：替代原重复内嵌侧栏，需求切换/归档已在最左 Explorer 统一管理 */}
      <div className="enlive-bar">
        <span className="enlive-bar-title">
          <i />
          02 拍板 // {composing || !change ? '新建需求单' : `${change.id} · ${change.status.toUpperCase()}`}
        </span>
        <span className="enlive-bar-meta">
          {activeChanges.length} 进行中 · {changes.length - activeChanges.length} 已归档
        </span>
        <div className="enlive-bar-right">
          {changes.length > 0 && (
            <select
              className="en-live-tool-select"
              style={{ maxWidth: 200 }}
              value={composing ? '__new__' : (change?.id || '__new__')}
              onChange={(e) => {
                if (e.target.value === '__new__') {
                  setComposing(true);
                } else {
                  setComposing(false);
                  onSelectChangeId(e.target.value);
                }
              }}
            >
              <option value="__new__">+ 新建需求单</option>
              {changes.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.id}{isClosedChange(c) ? ' [档]' : ''} · {c.title.slice(0, 14)}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            className="rh-btn enlive-btn-sm is-accent"
            onClick={() => setComposing(true)}
          >
            + 新需求
          </button>
        </div>
      </div>

      {/* 全宽工作区 */}
      <div className="enlive-scroll">
        {composing || !change ? (
          <div style={{ maxWidth: 780, margin: '0 auto', display: 'grid', gap: 14 }}>
            <div className="rh-panel">
              <div className="rh-ph">
                <span className="rh-ph-no">02</span>
                <div className="rh-ph-title">
                  <strong>新建需求单 · GRILL &amp; PLAN</strong>
                  <span className="rh-micro">一句话描述 + ⌘V 粘贴截图 · DSH 高推理实机读图与代码侦察</span>
                </div>
                {activeChanges.length > 0 && composing && (
                  <button type="button" className="rh-btn enlive-btn-sm" onClick={() => setComposing(false)}>
                    返回当前单
                  </button>
                )}
              </div>

              <div
                style={{
                  padding: 16,
                  display: 'grid',
                  gap: 12,
                  background: dragging ? 'var(--rh-accent-wash)' : 'var(--rh-white)',
                  outline: dragging ? '1.5px dashed var(--rh-accent)' : undefined,
                  outlineOffset: -4,
                }}
                onDragOver={(e) => { e.preventDefault(); if (!submittingNew) setDragging(true); }}
                onDragLeave={() => setDragging(false)}
                onDrop={onDrop}
              >
                <textarea
                  rows={5}
                  disabled={submittingNew}
                  className="enlive-textarea"
                  value={text}
                  onPaste={onPaste}
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void submitNewChange();
                  }}
                  placeholder="例如：管理端商品发布页强刷后右侧被裁切出界，或者连续 ⌘V 粘贴 / 拖入多张页面截图（最多 8 张）…"
                />

                {images.length > 0 && (
                  <div style={{ display: 'grid', gap: 8 }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <span className="rh-micro">
                        已附加 {images.length} / {MAX_IMAGES} 张截图 · DSH 将依次调用 read_image 逐张识别
                      </span>
                      {!submittingNew && images.length > 1 && (
                        <button type="button" className="rh-btn enlive-btn-sm is-ghost" onClick={() => setImages([])}>
                          清空全部
                        </button>
                      )}
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))', gap: 8 }}>
                      {images.map((img, idx) => (
                        <div
                          key={img.id}
                          style={{
                            border: '1px solid var(--rh-ink)',
                            background: 'var(--rh-paper)',
                            padding: 6,
                            display: 'grid',
                            gap: 5,
                          }}
                        >
                          <img
                            src={img.base64}
                            alt={img.name}
                            style={{ width: '100%', height: 92, objectFit: 'cover', border: '1px solid var(--rh-line)', background: '#fff' }}
                          />
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <span className="enlive-badge is-ink">{String(idx + 1).padStart(2, '0')}</span>
                            <span className="rh-mono" style={{ fontSize: 10.5, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {img.name}
                            </span>
                            {!submittingNew && (
                              <button
                                type="button"
                                className="rh-icon"
                                style={{ width: 20, height: 20 }}
                                title="移除此图"
                                onClick={() => setImages((prev) => prev.filter((x) => x.id !== img.id))}
                              >
                                ×
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <input
                    ref={fileRef}
                    type="file"
                    accept="image/*"
                    multiple
                    style={{ display: 'none' }}
                    onChange={(e) => {
                      const files = Array.from(e.target.files || []);
                      if (files.length) takeFiles(files);
                      e.target.value = '';
                    }}
                  />
                  <button
                    type="button"
                    className="rh-btn"
                    disabled={submittingNew || images.length >= MAX_IMAGES}
                    onClick={() => fileRef.current?.click()}
                  >
                    + 上传多张截图 ({images.length}/{MAX_IMAGES})
                  </button>
                  <span className="rh-micro">支持多选上传 / 连续 ⌘V 粘贴 / 拖入 · ⌘↵ 提交</span>
                  <button
                    type="button"
                    className="rh-btn is-accent"
                    style={{ marginLeft: 'auto' }}
                    disabled={submittingNew || (!text.trim() && images.length === 0)}
                    onClick={() => void submitNewChange()}
                  >
                    {submittingNew ? 'DSH 侦察中…' : '投入拍板 →'}
                  </button>
                </div>

                {submittingNew && scan && (
                  <div className="enlive-scout-terminal">
                    <div className="enlive-scout-head">
                      <span className="rh-dot is-wait" />
                      <span style={{ color: 'var(--rh-accent)' }}>{scan.phase || 'DSH SCOUT'}</span>
                      <span style={{ marginLeft: 'auto', color: '#9a9792' }}>
                        {scan.pct}% · {scan.elapsedSec}s
                      </span>
                    </div>
                    <div className="enlive-scout-bar">
                      <div style={{ width: `${Math.max(5, Math.min(100, scan.pct || 8))}%` }} />
                    </div>
                    <div className="enlive-scout-log">
                      {(scan.steps || []).slice(-10).map((s, idx) => (
                        <div key={idx}>
                          <span style={{ color: '#7a7772', marginRight: 8 }}>{s.at}</span>
                          <span>{s.text}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div style={{ maxWidth: 860, margin: '0 auto', display: 'grid', gap: 14 }}>
            <div className="rh-panel">
              <div className="rh-ph">
                <span className="rh-ph-no">{change.id}</span>
                <div className="rh-ph-title">
                  <strong>{change.title}</strong>
                  <span className="rh-micro">
                    {change.channel || '直投'} · ROUND {change.round || 1} · {change.status.toUpperCase()}
                  </span>
                </div>
                <div className="rh-ph-actions">
                  {isDispatched && (
                    <button type="button" className="rh-btn enlive-btn-sm is-solid" onClick={() => onSwitchFace('03')}>
                      查看 03 落地 →
                    </button>
                  )}
                  <button
                    type="button"
                    className="rh-btn enlive-btn-sm"
                    onClick={() => void toggleArchive(change, !change.archived)}
                  >
                    {change.archived ? '移回进行中' : '归档'}
                  </button>
                </div>
              </div>

              <div style={{ padding: 14, background: 'var(--rh-white)', display: 'grid', gap: 12 }}>
                {thumbs.length > 0 && (
                  <div style={{ display: 'grid', gridTemplateColumns: thumbs.length === 1 ? '1fr' : 'repeat(auto-fill, minmax(220px, 1fr))', gap: 10 }}>
                    {thumbs.map((t, i) => (
                      <figure key={`${t.url}-${i}`} style={{ margin: 0, display: 'grid', gap: 4 }}>
                        <img
                          src={engrApiUrl(t.url!)}
                          alt={t.name}
                          style={{ maxHeight: 220, width: '100%', objectFit: 'contain', border: '1px solid var(--rh-ink)', background: 'var(--rh-paper)' }}
                        />
                        <figcaption className="rh-micro">{String(i + 1).padStart(2, '0')} · {t.name}</figcaption>
                      </figure>
                    ))}
                  </div>
                )}

                {change.brief ? (
                  <div style={{ display: 'grid', gap: 8, gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))' }}>
                    <div className="rh-card ad-rich" style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                      <div className="rh-micro" style={{ marginBottom: 4 }}>需求理解</div>
                      <RichBlocks text={change.brief.requirement} />
                    </div>
                    <div className="rh-card ad-rich" style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                      <div className="rh-micro" style={{ marginBottom: 4 }}>业务目标</div>
                      <RichBlocks text={change.brief.goal} />
                    </div>
                    <div className="rh-card ad-rich" style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                      <div className="rh-micro" style={{ marginBottom: 4 }}>技术方案</div>
                      <RichBlocks text={change.brief.approach} />
                    </div>
                  </div>
                ) : (
                  <div className="ad-rich" style={{ fontSize: 13.5 }}>
                    <RichBlocks text={change.aiSummary || change.rawText} />
                  </div>
                )}

                {change.impact?.repos?.length ? (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                    <span className="rh-micro">涉事仓库</span>
                    {change.impact.repos.map((r) => (
                      <span key={r} className="enlive-badge is-ink">{shortRepoName(r)}</span>
                    ))}
                  </div>
                ) : null}
              </div>
            </div>

            {judgeNotice && (
              <div className="rh-approval">
                <strong>AI 追问说明：</strong> {judgeNotice}
              </div>
            )}

            {isPlanReady && !isDispatched && (
              <div className="rh-panel">
                <div className="rh-ph" style={{ background: 'var(--rh-ink)', color: 'var(--rh-paper)' }}>
                  <span className="rh-ph-no" style={{ background: 'var(--rh-accent)', color: 'var(--rh-ink)' }}>PLAN</span>
                  <div className="rh-ph-title">
                    <strong>已收敛可执行计划 · READY FOR 03 BUILD</strong>
                    <span className="rh-micro" style={{ color: '#b8b4ad' }}>默认单主票卡同会话跨仓连续落码，避免拆卡断层</span>
                  </div>
                </div>
                <div style={{ padding: 16, background: 'var(--rh-white)', display: 'grid', gap: 12 }}>
                  <div className="ad-rich">
                    <RichBlocks text={change.plan?.briefMarkdown || change.plan?.summary || ''} />
                  </div>

                  {change.plan?.checklist?.length ? (
                    <div className="rh-card">
                      <div className="rh-micro" style={{ marginBottom: 6 }}>验收核对项</div>
                      <ul style={{ margin: 0, paddingLeft: 18 }}>
                        {change.plan.checklist.map((item, i) => (
                          <li key={i} style={{ marginBottom: 4 }}>{item}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}

                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, paddingTop: 6, borderTop: '1px solid var(--rh-line)' }}>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, cursor: 'pointer' }}>
                      <input type="checkbox" checked={splitMode} onChange={(e) => setSplitMode(e.target.checked)} />
                      按仓库拆为多张独立子卡（默认单张统一主票卡）
                    </label>
                    <button
                      type="button"
                      className="rh-btn is-accent"
                      disabled={confirmBusy}
                      onClick={() => void confirmPlan()}
                    >
                      {confirmBusy ? '派发中…' : '确认计划并派发到 03 落地 →'}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {!isPlanReady && !isDispatched && questions.length > 0 && (
              <div style={{ display: 'grid', gap: 12 }}>
                <div className="enlive-bar" style={{ border: '1px solid var(--rh-ink)', background: 'var(--rh-white)' }}>
                  <span className="enlive-bar-title">
                    <i />
                    GRILL QUESTIONS · {answeredCount}/{questions.length}
                  </span>
                  <div className="enlive-bar-right">
                    <button type="button" className="rh-btn enlive-btn-sm" onClick={adoptRecommended}>
                      一键采用全部推荐项
                    </button>
                    <button
                      type="button"
                      className="rh-btn enlive-btn-sm is-accent"
                      disabled={!allAnswered || grillBusy}
                      onClick={() => void submitGrill()}
                    >
                      {grillBusy ? 'DSH 裁定中…' : '提交本轮拍板 →'}
                    </button>
                  </div>
                </div>

                {questions.map((q, idx) => {
                  const opts = normOptions(q);
                  const ans = drafts[q.id];
                  return (
                    <div key={q.id} className="enlive-grill-q">
                      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                        <span className="enlive-badge is-ink">Q{idx + 1}</span>
                        <strong style={{ fontSize: 14 }}>{q.question}</strong>
                      </div>
                      <div className="enlive-grill-opts">
                        {opts.map((opt) => {
                          const selected = ans?.key === opt.key && !ans?.custom;
                          return (
                            <button
                              key={opt.key}
                              type="button"
                              className="enlive-grill-opt"
                              data-selected={selected ? 'true' : undefined}
                              onClick={() =>
                                setDrafts((d) => ({ ...d, [q.id]: { key: opt.key, text: opt.text } }))
                              }
                            >
                              <span className="enlive-opt-key">{opt.key}</span>
                              <span style={{ flex: 1 }}>
                                {opt.text}
                                {(opt.recommended || q.recommended === opt.key) && (
                                  <span className="enlive-badge is-accent" style={{ marginLeft: 8 }}>
                                    推荐
                                  </span>
                                )}
                              </span>
                            </button>
                          );
                        })}
                        <input
                          className="enlive-input"
                          placeholder="或直接填写自定义口径…"
                          value={ans?.custom ? ans.text : ''}
                          onChange={(e) => {
                            const v = e.target.value;
                            setDrafts((d) =>
                              v.trim()
                                ? { ...d, [q.id]: { key: 'CUSTOM', text: v, custom: true } }
                                : d,
                            );
                          }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {isDispatched && (
              <div className="rh-card" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span className="rh-micro">已派发任务卡</span>
                {(change.linkedTaskIds || []).map((tid) => (
                  <button
                    key={tid}
                    type="button"
                    className="rh-btn enlive-btn-sm is-solid"
                    onClick={() => {
                      onSelectTaskId(tid);
                      onSwitchFace('03');
                    }}
                  >
                    {tid} →
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
