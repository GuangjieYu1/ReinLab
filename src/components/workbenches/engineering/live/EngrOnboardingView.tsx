import { useState, type FormEvent } from 'react';
import { api, errMsg } from './api';
import type { ProjectBundle, ProjectSummary } from './types';

// 空工程档案建档页：当用户在 ReinLab 新建一份空的 ENGR 档案时显示。
// 1 份档案 = 1 个本机工程 / 多仓工作区；建档后自动写入档案标题并进入 01 地图。

export interface EngrOnboardingViewProps {
  dossierTitle?: string;
  unboundProjects: ProjectSummary[];
  onBindProject: (project: ProjectBundle) => Promise<void>;
  onBindExistingId: (projectId: string) => Promise<void>;
  toast: (msg: string, tone?: 'ok' | 'warn' | 'error') => void;
}

export default function EngrOnboardingView({
  dossierTitle,
  unboundProjects,
  onBindProject,
  onBindExistingId,
  toast,
}: EngrOnboardingViewProps) {
  const [name, setName] = useState(() =>
    dossierTitle && !/^(新档案|ENGR 工程台|未命名)/.test(dossierTitle) ? dossierTitle : '',
  );
  const [repoPath, setRepoPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [bindingId, setBindingId] = useState('');

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !repoPath.trim()) {
      toast('请填写工程名称与本机目录绝对路径', 'warn');
      return;
    }
    setBusy(true);
    try {
      const res = await api<{ project: ProjectBundle }>('/api/projects', {
        method: 'POST',
        body: {
          name: name.trim(),
          initMode: 'brownfield',
          repos: [{ path: repoPath.trim() }],
        },
      });
      await onBindProject(res.project);
      toast(`已建档并绑定：${res.project.name}`);
    } catch (err) {
      toast(`建档失败：${errMsg(err)}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleBindExisting = async (id: string) => {
    setBindingId(id);
    try {
      await onBindExistingId(id);
    } finally {
      setBindingId('');
    }
  };

  return (
    <div className="enlive-onboard">
      <span className="rh-ghost" style={{ right: -24, bottom: -24, fontSize: 180 }}>ENGR</span>
      <div className="enlive-onboard-inner">
        <div className="enlive-onboard-hero">
          <div className="rh-micro" style={{ color: 'var(--rh-accent)', marginBottom: 6 }}>
            ■ NEW ENGINEERING DOSSIER // 工程建档
          </div>
          <h1 className="rh-display" style={{ margin: 0, fontSize: 30 }}>
            为这份空档案关联一个真实工程
          </h1>
          <p style={{ margin: '10px 0 0', fontSize: 13.5, color: 'var(--rh-ink-3)', maxWidth: 620, lineHeight: 1.7 }}>
            在 ReinLab 中，<b>一份档案对应一个独立的本机工程（单仓或多仓目录）</b>。导入后系统会自动扫描仓库分层拓扑、生成架构图与 CodeGraph，并接管单会话高推理 DSH 研发闭环。
          </p>
        </div>

        <div className="enlive-onboard-grid">
          <form onSubmit={handleCreate} className="rh-panel enlive-onboard-card">
            <div className="rh-ph" style={{ background: 'var(--rh-ink)', color: 'var(--rh-paper)' }}>
              <span className="rh-ph-no" style={{ background: 'var(--rh-accent)', color: 'var(--rh-ink)' }}>01</span>
              <div className="rh-ph-title">
                <strong>导入本机仓库 / 多仓目录</strong>
                <span className="rh-micro" style={{ color: '#b8b4ad' }}>BROWNFIELD · AUTO-DISCOVER GIT REPOS</span>
              </div>
            </div>
            <div style={{ padding: 18, background: 'var(--rh-white)', display: 'grid', gap: 14 }}>
              <label style={{ display: 'grid', gap: 6 }}>
                <span className="rh-micro">工程名称（将同步作为本档案标题）</span>
                <input
                  className="enlive-input"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="如：智慧文旅多仓平台 / 订单中台"
                />
              </label>
              <label style={{ display: 'grid', gap: 6 }}>
                <span className="rh-micro">本机目录绝对路径</span>
                <input
                  className="enlive-input rh-mono"
                  value={repoPath}
                  onChange={(e) => setRepoPath(e.target.value)}
                  placeholder="/Users/you/code/my-workspace"
                />
              </label>
              <div style={{ fontSize: 12, color: 'var(--rh-ink-3)', lineHeight: 1.6 }}>
                支持指向单个 Git 仓库，或指向包含多个微服务的父目录（自动识别前端、网关、中台与底座仓库）。
              </div>
              <button type="submit" className="rh-btn is-accent" disabled={busy} style={{ justifyContent: 'center', height: 38 }}>
                {busy ? '正在扫描建档…' : '扫描仓库并完成建档 →'}
              </button>
            </div>
          </form>

          <section className="rh-panel enlive-onboard-card">
            <div className="rh-ph">
              <span className="rh-ph-no">02</span>
              <div className="rh-ph-title">
                <strong>或绑定本机已有工程</strong>
                <span className="rh-micro">
                  {unboundProjects.length > 0
                    ? `${unboundProjects.length} 个尚未绑定到其他档案的工程`
                    : '所有已有工程均已各自对应独立档案'}
                </span>
              </div>
            </div>
            <div style={{ padding: 16, background: 'var(--rh-white)', display: 'grid', gap: 10, alignContent: 'start' }}>
              {unboundProjects.length === 0 ? (
                <div className="rh-card" style={{ borderStyle: 'dashed', color: 'var(--rh-ink-3)', fontSize: 12.5, lineHeight: 1.7 }}>
                  本机已扫描的工程都已经在顶部档案菜单中各自拥有独立档案；请在左侧填入新的本机仓库路径来为这份空档案建档。
                </div>
              ) : (
                unboundProjects.map((p) => (
                  <div key={p.id} className="rh-card" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontWeight: 700, fontSize: 13.5 }}>{p.name}</div>
                      <div className="rh-micro" style={{ marginTop: 3 }}>
                        {p.repoCount} 仓 · {p.changeCount} 需求 · {p.taskCount} 任务
                      </div>
                    </div>
                    <button
                      type="button"
                      className="rh-btn is-solid enlive-btn-sm"
                      disabled={Boolean(bindingId)}
                      onClick={() => void handleBindExisting(p.id)}
                    >
                      {bindingId === p.id ? '绑定中…' : '绑定到此档案 →'}
                    </button>
                  </div>
                ))
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
