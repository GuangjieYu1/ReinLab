import { useEffect, useMemo, useRef, useState } from 'react';
import { api, errMsg, shortRepoName } from './api';
import type { FaceId, KanbanCard, ProjectBundle, TaskLiveProgress } from './types';

interface TaskDiffObject {
  raw?: string;
  stat?: string;
  files?: string[];
  violations?: string[];
  dirty?: boolean;
}

interface TaskDiffResp {
  diff?: string | TaskDiffObject;
  changedFiles?: string[];
  branch?: string;
  worktreePath?: string;
  commits?: Array<{ sha: string; subject: string }>;
}

const extractDiffText = (d: TaskDiffResp | null): { raw: string; stat: string; files: string[] } => {
  if (!d) return { raw: '', stat: '', files: [] };
  if (typeof d.diff === 'string') return { raw: d.diff, stat: '', files: d.changedFiles || [] };
  if (d.diff && typeof d.diff === 'object') {
    return {
      raw: String(d.diff.raw || ''),
      stat: String(d.diff.stat || ''),
      files: Array.isArray(d.diff.files) ? d.diff.files : (d.changedFiles || []),
    };
  }
  return { raw: '', stat: '', files: d.changedFiles || [] };
};

const laneOf = (c: KanbanCard): 'running' | 'blocked' | 'ready' => {
  if (c.column === 'done' || c.autonomyState === 'ready') return 'ready';
  if (c.autonomyState === 'blocked' || c.autonomyState === 'paused' || c.signal === 'red') return 'blocked';
  return 'running';
};

export interface EngrBuildFaceProps {
  project: ProjectBundle | null;
  activeTaskId: string | null;
  onSelectTaskId: (id: string | null) => void;
  onSelectChangeId: (id: string | null) => void;
  onProjectChange: (p?: ProjectBundle) => void;
  onRefreshProject: () => Promise<void>;
  onSwitchFace: (face: FaceId) => void;
  toast: (msg: string, tone?: 'ok' | 'warn' | 'error') => void;
}

export default function EngrBuildFace({
  project,
  activeTaskId,
  onSelectTaskId,
  onSelectChangeId,
  onProjectChange,
  onRefreshProject,
  onSwitchFace,
  toast,
}: EngrBuildFaceProps) {
  const pid = project?.id || null;
  const allCards = useMemo(() => project?.kanban?.cards || [], [project?.kanban?.cards]);
  const activeCards = useMemo(() => allCards.filter((c) => !c.archived), [allCards]);
  const archivedCards = useMemo(() => allCards.filter((c) => c.archived), [allCards]);

  const [archiveView, setArchiveView] = useState(false);
  const [liveMap, setLiveMap] = useState<Record<string, TaskLiveProgress>>({});
  const [busyCardId, setBusyCardId] = useState<string | null>(null);
  const [pushingChgId, setPushingChgId] = useState('');
  const [diffData, setDiffData] = useState<TaskDiffResp | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<'trace' | 'diff' | 'logs'>('trace');

  const onRefreshRef = useRef(onRefreshProject);
  onRefreshRef.current = onRefreshProject;

  const anyRunning = useMemo(
    () => activeCards.some((c) => c.autonomyState === 'running') || Boolean(busyCardId),
    [activeCards, busyCardId],
  );

  // Live progress polling while cards run
  useEffect(() => {
    if (!pid) return;
    let alive = true;
    const poll = async () => {
      try {
        const res = await api<{ liveProgress?: Record<string, TaskLiveProgress> }>(
          `/api/projects/${encodeURIComponent(pid)}/tasks/live-progress`,
        );
        if (alive && res.liveProgress) setLiveMap(res.liveProgress);
        if (alive && anyRunning) await onRefreshRef.current();
      } catch {
        /* ignore */
      }
    };
    void poll();
    if (!anyRunning) return () => { alive = false; };
    const t = window.setInterval(() => { void poll(); }, 2200);
    return () => { alive = false; window.clearInterval(t); };
  }, [pid, anyRunning]);

  const shownCards = archiveView ? archivedCards : activeCards;
  const selected = useMemo(
    () => shownCards.find((c) => c.id === activeTaskId) || shownCards[0] || null,
    [shownCards, activeTaskId],
  );

  useEffect(() => {
    if (!pid || !selected) {
      setDiffData(null);
      return;
    }
    let alive = true;
    setDiffLoading(true);
    api<TaskDiffResp>(`/api/projects/${encodeURIComponent(pid)}/tasks/${encodeURIComponent(selected.id)}/diff`)
      .then((res) => { if (alive) setDiffData(res); })
      .catch(() => { if (alive) setDiffData(null); })
      .finally(() => { if (alive) setDiffLoading(false); });
    return () => { alive = false; };
  }, [pid, selected?.id, selected?.column, selected?.lastHeartbeatAt]);

  const repoName = (id: string) => shortRepoName(project?.repos?.find((r) => r.id === id)?.name) || id;

  const advanceCard = async (card: KanbanCard) => {
    if (!pid || busyCardId) return;
    setBusyCardId(card.id);
    try {
      const base = `/api/projects/${encodeURIComponent(pid)}/tasks/${encodeURIComponent(card.id)}`;
      if (card.column === 'in_progress') {
        await api(base, { method: 'PATCH', body: { column: 'in_dev' } });
      }
      const res = await api<{ project?: ProjectBundle }>(`${base}/auto-step`, { method: 'POST' });
      if (res.project) onProjectChange(res.project);
      else await onRefreshProject();
      toast(`${card.id} 已推进完成`);
    } catch (e) {
      toast(`推进失败：${errMsg(e)}`, 'error');
    } finally {
      setBusyCardId(null);
    }
  };

  const triggerBlueprint = async (card: KanbanCard, mode: 'start' | 'resume') => {
    if (!pid || !card.changeId) return advanceCard(card);
    setBusyCardId(card.id);
    try {
      const ep =
        mode === 'resume'
          ? `/api/projects/${encodeURIComponent(pid)}/lead/${encodeURIComponent(card.changeId)}/resume`
          : `/api/projects/${encodeURIComponent(pid)}/lead/${encodeURIComponent(card.changeId)}/blueprint/start`;
      await api(ep, { method: 'POST', body: { cardId: card.id } });
      toast(mode === 'resume' ? `已恢复 ${card.id} 自治闭环` : `已启动 ${card.id} Blueprint 自治闭环`);
      await onRefreshProject();
    } catch (e) {
      toast(`自治操作失败：${errMsg(e)}`, 'error');
    } finally {
      setBusyCardId(null);
    }
  };

  const pushToTestEnv = async (chgId: string) => {
    if (!pid || !chgId || pushingChgId) return;
    if (!window.confirm(`确认将 ${chgId} 涉及的全部仓库合并到主干并推送至远端测试服（推送后自动归档）？`)) return;
    setPushingChgId(chgId);
    try {
      const r = await api<{ ok?: boolean; summary?: string; project?: ProjectBundle }>(
        `/api/projects/${encodeURIComponent(pid)}/changes/${encodeURIComponent(chgId)}/smart-push`,
        { method: 'POST', body: { confirmChangeId: chgId } },
      );
      if (r.project) onProjectChange(r.project);
      else await onRefreshProject();
      toast(r.summary || '已合并推送至测试服，需求卡与开发卡已自动归档', r.ok ? 'ok' : 'error');
    } catch (e) {
      toast(`推送失败：${errMsg(e)}`, 'error');
    } finally {
      setPushingChgId('');
    }
  };

  const toggleArchive = async (card: KanbanCard, archived: boolean) => {
    if (!pid) return;
    try {
      const r = await api<{ project?: ProjectBundle }>(`/api/projects/${encodeURIComponent(pid)}/archive/toggle`, {
        method: 'POST',
        body: { kind: 'task', id: card.id, archived },
      });
      if (r.project) onProjectChange(r.project);
      else await onRefreshProject();
      toast(archived ? `已归档 ${card.id}` : `${card.id} 已移回进行中`);
    } catch (e) {
      toast(errMsg(e), 'error');
    }
  };

  const lanes = useMemo(() => {
    const running: KanbanCard[] = [];
    const blocked: KanbanCard[] = [];
    const ready: KanbanCard[] = [];
    for (const c of shownCards) {
      const l = laneOf(c);
      if (l === 'ready') ready.push(c);
      else if (l === 'blocked') blocked.push(c);
      else running.push(c);
    }
    return [
      { id: 'running', no: '01', title: '执行中 · CODING & GATES', items: running },
      { id: 'blocked', no: '02', title: '需人工介入 · BLOCKED', items: blocked },
      { id: 'ready', no: '03', title: '待验收 · READY FOR UAT', items: ready },
    ];
  }, [shownCards]);

  if (!project) {
    return (
      <div className="enlive-empty">
        <div className="enlive-empty-box">
          <header>
            <span>03 // BUILD BLUEPRINT</span>
            <span>NO PROJECT</span>
          </header>
          <div>
            <h3>尚未载入工程</h3>
            <p>请先在「01 地图」打开工程。</p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <div className="enlive-bar">
        <span className="enlive-bar-title">
          <i />
          03 落地 // BLUEPRINT 自治看板
        </span>
        <span className="enlive-bar-meta">
          {activeCards.length} 进行中 · {archivedCards.length} 已归档
        </span>
        <div className="enlive-bar-right">
          <button
            type="button"
            className={`rh-btn enlive-btn-sm ${archiveView ? 'is-solid' : ''}`}
            onClick={() => setArchiveView((v) => !v)}
          >
            {archiveView ? `返回进行中 (${activeCards.length})` : `历史归档 (${archivedCards.length})`}
          </button>
          <button type="button" className="rh-btn enlive-btn-sm" onClick={() => void onRefreshProject()}>
            ↻ 刷新
          </button>
        </div>
      </div>

      {/* 三列自治看板 */}
      <div className="enlive-board" style={{ flex: selected ? '1 1 55%' : '1 1 auto' }}>
        {lanes.map((lane) => (
          <section key={lane.id} className="enlive-lane">
            <header className="enlive-lane-head">
              <span className="rh-micro">{lane.no}</span>
              <strong>{lane.title}</strong>
              <em>{String(lane.items.length).padStart(2, '0')}</em>
            </header>
            <div className="enlive-lane-body">
              {lane.items.length === 0 ? (
                <div className="xp-empty">暂无任务卡</div>
              ) : (
                lane.items.map((c) => {
                  const live = liveMap[c.id];
                  const pct = live?.pct ?? c.lastStageSummary?.pct ?? (c.column === 'done' ? 100 : 12);
                  const repos = c.targetRepoNames?.length ? c.targetRepoNames.map(shortRepoName) : [repoName(c.repoId)];
                  const isRunning = c.autonomyState === 'running' || busyCardId === c.id;
                  return (
                    <article
                      key={c.id}
                      className={`enlive-card ${isRunning ? 'rh-working' : ''}`}
                      data-active={selected?.id === c.id ? 'true' : undefined}
                      onClick={() => {
                        onSelectTaskId(c.id);
                        if (c.changeId) onSelectChangeId(c.changeId);
                      }}
                    >
                      <div className="enlive-card-top">
                        <span className="enlive-badge is-ink">{c.id}</span>
                        {c.changeId && <span className="enlive-badge is-accent">{c.changeId}</span>}
                        {repos.slice(0, 2).map((rn) => (
                          <span key={rn} className="enlive-badge">{rn}</span>
                        ))}
                        {repos.length > 2 && <span className="rh-micro">+{repos.length - 2}</span>}
                      </div>
                      <div className="enlive-card-title">{c.title}</div>
                      <div className="enlive-progress">
                        <div style={{ width: `${Math.max(4, Math.min(100, pct))}%` }} />
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, fontSize: 11.5, color: 'var(--rh-ink-3)' }}>
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {live?.summary || c.lastStageSummary?.summary || c.phase || c.column}
                        </span>
                        <span className="rh-mono">{pct}%</span>
                      </div>
                      <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }} onClick={(e) => e.stopPropagation()}>
                        {!archiveView && lane.id !== 'ready' && (
                          <button
                            type="button"
                            className="rh-btn enlive-btn-sm is-solid"
                            disabled={isRunning}
                            onClick={() => void triggerBlueprint(c, lane.id === 'blocked' ? 'resume' : 'start')}
                          >
                            {isRunning ? '运行中…' : lane.id === 'blocked' ? '▶ 恢复闭环' : '▶ 启动自治'}
                          </button>
                        )}
                        {!archiveView && lane.id === 'ready' && c.changeId && (
                          <button
                            type="button"
                            className="rh-btn enlive-btn-sm is-accent"
                            disabled={pushingChgId === c.changeId}
                            onClick={() => void pushToTestEnv(c.changeId!)}
                          >
                            {pushingChgId === c.changeId ? '推送中…' : '▲ 推测试服'}
                          </button>
                        )}
                        {!archiveView && lane.id === 'ready' && (
                          <button type="button" className="rh-btn enlive-btn-sm" onClick={() => onSwitchFace('04')}>
                            04 验收 →
                          </button>
                        )}
                        <button
                          type="button"
                          className="rh-btn enlive-btn-sm is-ghost"
                          onClick={() => void toggleArchive(c, !c.archived)}
                        >
                          {c.archived ? '移回' : '归档'}
                        </button>
                      </div>
                    </article>
                  );
                })
              )}
            </div>
          </section>
        ))}
      </div>

      {/* 底部选中卡片检视台（进度轨迹 / Git Diff / 执行日志） */}
      {selected && (
        <section style={{ flex: '0 0 38%', minHeight: 200, borderTop: '1.5px solid var(--rh-ink)', display: 'flex', flexDirection: 'column', background: 'var(--rh-white)' }}>
          <div className="enlive-bar" style={{ minHeight: 36, background: 'var(--rh-paper)' }}>
            <span className="enlive-badge is-ink">{selected.id}</span>
            <strong style={{ fontSize: 13 }}>{selected.title}</strong>
            <div className="enlive-bar-right">
              {(['trace', 'diff', 'logs'] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  className={`rh-btn enlive-btn-sm ${inspectorTab === t ? 'is-solid' : ''}`}
                  onClick={() => setInspectorTab(t)}
                >
                  {t === 'trace' ? '阶段轨迹' : t === 'diff' ? 'Git Diff' : '执行日志'}
                </button>
              ))}
            </div>
          </div>

          <div className="enlive-scroll" style={{ padding: '12px 16px' }}>
            {inspectorTab === 'trace' && (
              <div style={{ display: 'grid', gap: 8 }}>
                {selected.triageDecision && (
                  <div className="rh-approval">
                    <strong>ReAct 分诊 [{selected.triageDecision.category}]：</strong>
                    {selected.triageDecision.reason} → {selected.triageDecision.action}
                  </div>
                )}
                {(() => {
                  const steps = liveMap[selected.id]?.steps || selected.lastStageSummary?.milestones || [];
                  if (steps.length > 0) {
                    return steps.map((m, i) => (
                      <div key={i} style={{ display: 'flex', gap: 10, fontSize: 12.5, borderBottom: '1px solid var(--rh-line-2)', paddingBottom: 5 }}>
                        <code className="rh-mono" style={{ color: 'var(--rh-ink-4)', flex: 'none' }}>{m.at}</code>
                        <span className="enlive-badge">{m.pct}%</span>
                        <span>{m.text}</span>
                      </div>
                    ));
                  }
                  const fallbackLogs = (selected.logs || []).slice(-12);
                  if (fallbackLogs.length > 0) {
                    return fallbackLogs.map((l, i) => (
                      <div key={i} style={{ display: 'flex', gap: 10, fontSize: 12.5, borderBottom: '1px solid var(--rh-line-2)', paddingBottom: 5 }}>
                        <code className="rh-mono" style={{ color: 'var(--rh-ink-4)', flex: 'none' }}>{l.at}</code>
                        <span className="enlive-badge">{l.step}</span>
                        <span>{l.text}</span>
                      </div>
                    ));
                  }
                  if (selected.lastStageSummary?.summary) {
                    return (
                      <div className="rh-card" style={{ fontSize: 12.5 }}>
                        <span className="enlive-badge is-accent" style={{ marginRight: 8 }}>
                          {selected.lastStageSummary.pct}%
                        </span>
                        {selected.lastStageSummary.summary}
                      </div>
                    );
                  }
                  return <div className="xp-empty">暂无阶段轨迹记录</div>;
                })()}
              </div>
            )}

            {inspectorTab === 'diff' && (() => {
              const parsed = extractDiffText(diffData);
              return (
                <div style={{ display: 'grid', gap: 8 }}>
                  {diffLoading ? (
                    <div className="xp-empty">正在读取 Worktree Git Diff…</div>
                  ) : parsed.raw || parsed.stat ? (
                    <>
                      {parsed.files.length > 0 && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                          {parsed.files.map((f) => (
                            <code key={f} className="enlive-badge">{f}</code>
                          ))}
                        </div>
                      )}
                      {parsed.stat && (
                        <pre className="enlive-diff-pre" style={{ maxHeight: 120, background: 'var(--rh-paper)', color: 'var(--rh-ink)', border: '1px solid var(--rh-line)' }}>
                          {parsed.stat}
                        </pre>
                      )}
                      {parsed.raw && <pre className="enlive-diff-pre">{parsed.raw}</pre>}
                    </>
                  ) : (
                    <div className="xp-empty">当前任务卡 Worktree 暂无未合入 Diff（若已推送测试服，请在「05 仓库」查看主干提交记录）</div>
                  )}
                </div>
              );
            })()}

            {inspectorTab === 'logs' && (
              <div style={{ display: 'grid', gap: 6 }}>
                {(selected.logs || []).slice(-30).map((l, i) => (
                  <div key={i} style={{ fontSize: 12, fontFamily: 'var(--rh-f-mono)', borderBottom: '1px solid var(--rh-line-2)', paddingBottom: 4 }}>
                    <span style={{ color: 'var(--rh-ink-4)', marginRight: 8 }}>{l.at}</span>
                    <span className="enlive-badge" style={{ marginRight: 8 }}>{l.step}</span>
                    <span>{l.text}</span>
                  </div>
                ))}
                {!(selected.logs || []).length && <div className="xp-empty">暂无执行日志</div>}
              </div>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
