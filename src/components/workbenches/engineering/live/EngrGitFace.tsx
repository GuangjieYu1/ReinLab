import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, errMsg, shortRepoName } from './api';
import type { ProjectBundle } from './types';

interface GitCommitRow {
  sha: string;
  subject: string;
  date: string;
  author?: string;
}

interface GitWorktreeRow {
  path: string;
  branch: string;
  headSha: string;
  taskId?: string;
  isIntegration?: boolean;
}

interface GitRepoInfo {
  id: string;
  name: string;
  path: string;
  missing?: boolean;
  branch: string;
  remoteUrl: string;
  ahead: number;
  behind: number;
  dirtyCount: number;
  headSha: string;
  headSubject: string;
  headDate: string;
  branches: string[];
  worktrees: GitWorktreeRow[];
  recentCommits: GitCommitRow[];
}

interface GitDiffDetail {
  statusShort: string;
  diffRaw: string;
  unpushed: GitCommitRow[];
  branch: string;
}

export interface EngrGitFaceProps {
  project: ProjectBundle | null;
  onProjectChange: (p?: ProjectBundle) => void;
  toast: (msg: string, tone?: 'ok' | 'warn' | 'error') => void;
}

export default function EngrGitFace({ project, onProjectChange, toast }: EngrGitFaceProps) {
  const pid = project?.id || null;
  const [repos, setRepos] = useState<GitRepoInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [selectedId, setSelectedId] = useState('');
  const [filter, setFilter] = useState<'all' | 'ahead' | 'dirty' | 'worktree'>('all');
  const [query, setQuery] = useState('');
  const [detail, setDetail] = useState<GitDiffDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [commitMsg, setCommitMsg] = useState('');

  const loadRepos = useCallback(async () => {
    if (!pid) return;
    setLoading(true);
    try {
      const r = await api<{ repos: GitRepoInfo[] }>(`/api/projects/${encodeURIComponent(pid)}/git/repos`);
      const list = r.repos || [];
      setRepos(list);
      setSelectedId((prev) => {
        if (prev && list.some((x) => x.id === prev)) return prev;
        const hot = list.find((x) => x.ahead > 0 || x.dirtyCount > 0 || x.worktrees?.length > 0);
        return hot?.id || list[0]?.id || '';
      });
    } catch (e) {
      toast(`加载多仓状态失败：${errMsg(e)}`, 'error');
    } finally {
      setLoading(false);
    }
  }, [pid, toast]);

  useEffect(() => {
    setRepos([]);
    setSelectedId('');
    setDetail(null);
    void loadRepos();
  }, [loadRepos]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return repos
      .filter((r) => {
        if (filter === 'ahead' && r.ahead <= 0) return false;
        if (filter === 'dirty' && r.dirtyCount <= 0) return false;
        if (filter === 'worktree' && !(r.worktrees?.length > 0)) return false;
        if (q && !r.name.toLowerCase().includes(q) && !r.branch.toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => {
        const sc = (x: GitRepoInfo) => (x.ahead > 0 ? 4 : 0) + (x.dirtyCount > 0 ? 3 : 0) + (x.worktrees?.length ? 2 : 0);
        return sc(b) - sc(a) || a.name.localeCompare(b.name);
      });
  }, [repos, filter, query]);

  const selected = useMemo(
    () => repos.find((r) => r.id === selectedId) || filtered[0] || null,
    [repos, selectedId, filtered],
  );

  const loadDetail = useCallback(async (repoId: string) => {
    if (!pid || !repoId) return;
    setDetailLoading(true);
    try {
      const r = await api<GitDiffDetail>(`/api/projects/${encodeURIComponent(pid)}/git/repos/${encodeURIComponent(repoId)}/diff`);
      setDetail(r);
    } catch {
      setDetail(null);
    } finally {
      setDetailLoading(false);
    }
  }, [pid]);

  useEffect(() => {
    if (selected && !selected.missing) void loadDetail(selected.id);
    else setDetail(null);
  }, [selected?.id, selected?.headSha, selected?.dirtyCount, loadDetail]);

  const runBatch = async (endpoint: 'fetch-all' | 'pull-all' | 'push-all', label: string) => {
    if (!pid || busyKey) return;
    if (endpoint === 'push-all' && !window.confirm('确认将全部有未推送提交的仓库推送至远端？')) return;
    setBusyKey(endpoint);
    try {
      await api(`/api/projects/${encodeURIComponent(pid)}/git/${endpoint}`, { method: 'POST' });
      toast(`${label}完成`);
      await loadRepos();
    } catch (e) {
      toast(`${label}失败：${errMsg(e)}`, 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const runRepoAction = async (repoId: string, payload: Record<string, unknown>, label: string) => {
    if (!pid || busyKey) return;
    setBusyKey(`${repoId}:${String(payload.action)}`);
    try {
      const r = await api<{ ok: boolean; output?: string; repo?: GitRepoInfo; project?: ProjectBundle }>(
        `/api/projects/${encodeURIComponent(pid)}/git/repos/${encodeURIComponent(repoId)}/action`,
        { method: 'POST', body: payload },
      );
      if (r.repo) setRepos((prev) => prev.map((x) => (x.id === r.repo!.id ? r.repo! : x)));
      if (r.project) onProjectChange(r.project);
      if (payload.action === 'commit') setCommitMsg('');
      toast(`${label}成功`);
      void loadDetail(repoId);
    } catch (e) {
      toast(`${label}失败：${errMsg(e)}`, 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const runDshPush = async (repoId: string) => {
    if (!pid || busyKey) return;
    if (!window.confirm('确认由 DSH 智能合并并推送当前仓库到远端？')) return;
    setBusyKey(`dsh:${repoId}`);
    try {
      const r = await api<{ ok: boolean; summary?: string; repo?: GitRepoInfo; project?: ProjectBundle }>(
        `/api/projects/${encodeURIComponent(pid)}/git/repos/${encodeURIComponent(repoId)}/dsh-push`,
        { method: 'POST', body: {} },
      );
      if (r.repo) setRepos((prev) => prev.map((x) => (x.id === r.repo!.id ? r.repo! : x)));
      if (r.project) onProjectChange(r.project);
      toast(r.summary || (r.ok ? 'DSH 推送完成' : 'DSH 推送未完成'), r.ok ? 'ok' : 'warn');
      void loadDetail(repoId);
    } catch (e) {
      toast(`DSH 推送失败：${errMsg(e)}`, 'error');
    } finally {
      setBusyKey(null);
    }
  };

  if (!project) {
    return (
      <div className="enlive-empty">
        <div className="enlive-empty-box">
          <header>
            <span>05 // MULTI-REPO GIT</span>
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
          05 仓库 // MULTI-REPO GIT MATRIX
        </span>
        <span className="enlive-bar-meta">
          {repos.length} 仓 · {repos.filter((r) => r.ahead > 0).length} 待推送 · {repos.filter((r) => r.dirtyCount > 0).length} 有未提交
        </span>
        <div className="enlive-bar-right">
          <button type="button" className="rh-btn enlive-btn-sm" disabled={Boolean(busyKey)} onClick={() => void runBatch('fetch-all', '全仓 Fetch')}>
            {busyKey === 'fetch-all' ? 'Fetch…' : '↓ Fetch All'}
          </button>
          <button type="button" className="rh-btn enlive-btn-sm" disabled={Boolean(busyKey)} onClick={() => void runBatch('pull-all', '全仓 Pull')}>
            {busyKey === 'pull-all' ? 'Pull…' : '⬇ Pull All'}
          </button>
          <button type="button" className="rh-btn enlive-btn-sm is-accent" disabled={Boolean(busyKey)} onClick={() => void runBatch('push-all', '全仓 Push')}>
            {busyKey === 'push-all' ? 'Push…' : '▲ Push All'}
          </button>
          <button type="button" className="rh-btn enlive-btn-sm" onClick={() => void loadRepos()}>
            ↻ 刷新
          </button>
        </div>
      </div>

      <div className="enlive-git-grid">
        {/* 左侧仓库矩阵 */}
        <aside className="enlive-split-side">
          <div className="xp-search" style={{ borderBottom: '1px solid var(--rh-line)' }}>
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索仓库名或分支…" />
          </div>
          <div style={{ display: 'flex', gap: 4, padding: '6px 8px', borderBottom: '1px solid var(--rh-line-2)', flexWrap: 'wrap' }}>
            {([
              ['all', '全部'],
              ['ahead', '待推'],
              ['dirty', '未提交'],
              ['worktree', 'Worktree'],
            ] as const).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                className={`rh-btn enlive-btn-sm ${filter === k ? 'is-solid' : ''}`}
                onClick={() => setFilter(k)}
              >
                {lbl}
              </button>
            ))}
          </div>
          <div style={{ flex: 1, overflow: 'auto' }}>
            {loading && !repos.length ? (
              <div className="xp-empty">正在扫描全部仓库 Git 状态…</div>
            ) : (
              filtered.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  className="enlive-list-row"
                  aria-current={selected?.id === r.id ? 'true' : undefined}
                  onClick={() => setSelectedId(r.id)}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <strong style={{ fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
                      {shortRepoName(r.name)}
                    </strong>
                    {r.ahead > 0 && <span className="enlive-badge is-accent">↑{r.ahead}</span>}
                    {r.dirtyCount > 0 && <span className="enlive-badge is-bad">M{r.dirtyCount}</span>}
                  </div>
                  <small className="rh-mono" style={{ fontSize: 10.5, color: 'var(--rh-ink-4)' }}>
                    ⎇ {r.branch} · {r.headSha?.slice(0, 7)}
                  </small>
                </button>
              ))
            )}
          </div>
        </aside>

        {/* 右侧仓库详情 */}
        <div className="enlive-scroll">
          {selected ? (
            <div style={{ display: 'grid', gap: 14, maxWidth: 880 }}>
              <div className="rh-panel">
                <div className="rh-ph">
                  <span className="rh-ph-no">GIT</span>
                  <div className="rh-ph-title">
                    <strong>{selected.name}</strong>
                    <span className="rh-micro">
                      ⎇ {selected.branch} · HEAD {selected.headSha?.slice(0, 8)} · {selected.remoteUrl || selected.path}
                    </span>
                  </div>
                  <div className="rh-ph-actions">
                    <button
                      type="button"
                      className="rh-btn enlive-btn-sm"
                      disabled={Boolean(busyKey)}
                      onClick={() => void runRepoAction(selected.id, { action: 'pull' }, 'Pull')}
                    >
                      ⬇ Pull
                    </button>
                    <button
                      type="button"
                      className="rh-btn enlive-btn-sm is-solid"
                      disabled={Boolean(busyKey)}
                      onClick={() => void runRepoAction(selected.id, { action: 'push' }, 'Push')}
                    >
                      ▲ Push
                    </button>
                    <button
                      type="button"
                      className="rh-btn enlive-btn-sm is-accent"
                      disabled={Boolean(busyKey)}
                      onClick={() => void runDshPush(selected.id)}
                    >
                      {busyKey === `dsh:${selected.id}` ? 'DSH 推送中…' : '⚡ DSH 智能推送'}
                    </button>
                  </div>
                </div>

                {selected.dirtyCount > 0 && (
                  <div style={{ padding: 12, borderBottom: '1px solid var(--rh-line)', background: 'var(--rh-paper)', display: 'flex', gap: 8 }}>
                    <input
                      className="enlive-input"
                      value={commitMsg}
                      onChange={(e) => setCommitMsg(e.target.value)}
                      placeholder="输入提交信息，提交当前工作区改动…"
                    />
                    <button
                      type="button"
                      className="rh-btn is-solid"
                      disabled={!commitMsg.trim() || Boolean(busyKey)}
                      onClick={() => void runRepoAction(selected.id, { action: 'commit', message: commitMsg.trim() }, '提交改动')}
                    >
                      Commit ({selected.dirtyCount})
                    </button>
                  </div>
                )}

                <div style={{ padding: 14, background: 'var(--rh-white)', display: 'grid', gap: 12 }}>
                  <div>
                    <div className="rh-micro" style={{ marginBottom: 6 }}>WORKING DIFF</div>
                    {detailLoading ? (
                      <div className="xp-empty">加载 Diff 中…</div>
                    ) : detail?.diffRaw ? (
                      <pre className="enlive-diff-pre">{detail.diffRaw}</pre>
                    ) : (
                      <div className="rh-card" style={{ borderStyle: 'dashed', color: 'var(--rh-ink-3)' }}>
                        工作区干净，无未提交差异
                      </div>
                    )}
                  </div>

                  {selected.recentCommits?.length > 0 && (
                    <div>
                      <div className="rh-micro" style={{ marginBottom: 6 }}>RECENT COMMITS</div>
                      <div style={{ borderTop: '1px solid var(--rh-line)' }}>
                        {selected.recentCommits.slice(0, 8).map((c) => (
                          <div key={c.sha} style={{ display: 'flex', gap: 10, padding: '6px 0', borderBottom: '1px solid var(--rh-line-2)', fontSize: 12.5 }}>
                            <code className="rh-mono" style={{ color: 'var(--rh-accent)' }}>{c.sha.slice(0, 7)}</code>
                            <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.subject}</span>
                            <span className="rh-micro">{c.date}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="xp-empty">选择左侧仓库查看分支状态与 Diff</div>
          )}
        </div>
      </div>
    </div>
  );
}
