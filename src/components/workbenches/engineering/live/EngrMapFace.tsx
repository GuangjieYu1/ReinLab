import { useEffect, useMemo, useState } from 'react';
import { RichBlocks } from '../../richText';
import { api, errMsg, shortRepoName } from './api';
import EngrArchifyCanvas from './EngrArchifyCanvas';
import EngrVideoPanel from './EngrVideoPanel';
import EngrCodeGraphPanel from './EngrCodeGraphPanel';
import type { GraphNode, MapTab, ProjectBundle, RepoItem } from './types';

const PANORAMA = '__panorama__';

// 1 份档案 = 1 个工程：01 地图专注本工程的 5 大架构视角（建档页由空档案承载）
const MAP_TABS: Array<{ id: MapTab; no: string; label: string }> = [
  { id: 'archify', no: '01', label: 'ARCHIFY 架构图' },
  { id: 'gitdiagram', no: '02', label: '架构讲解视频' },
  { id: 'wiki', no: '03', label: 'LLM WIKI' },
  { id: 'codegraph', no: '04', label: 'CODEGRAPH' },
  { id: 'rules', no: '05', label: '系统铁律' },
];

const LAYERS = [
  { id: 'ui', tag: 'UI', label: '前端' },
  { id: 'api', tag: 'API', label: '网关' },
  { id: 'core', tag: 'CORE', label: '中台' },
  { id: 'data', tag: 'DATA', label: '底座' },
];

const layerOf = (r: RepoItem) => LAYERS.find((l) => l.id === String(r.layer || '').toLowerCase());

export interface EngrMapFaceProps {
  project: ProjectBundle;
  mapTab: MapTab;
  selectedRepoId: string;
  onSelectRepoId: (id: string) => void;
  onTabChange: (t: MapTab) => void;
  onProjectChange: (p?: ProjectBundle) => void;
  onRefreshProject: () => Promise<void>;
  toast: (msg: string, tone?: 'ok' | 'warn' | 'error') => void;
}

export default function EngrMapFace({
  project,
  mapTab,
  selectedRepoId,
  onSelectRepoId,
  onTabChange,
  onProjectChange,
  onRefreshProject,
  toast,
}: EngrMapFaceProps) {
  const tab: MapTab = mapTab === 'projects' ? 'archify' : mapTab;
  const repoId = selectedRepoId || (project.repos.length === 1 ? project.repos[0].id : PANORAMA);

  const rules: GraphNode[] = useMemo(
    () => (project.graph?.nodes || []).filter((n) => n.kind === 'rule'),
    [project.graph?.nodes],
  );
  const showScope = tab === 'archify' || tab === 'gitdiagram' || tab === 'codegraph';
  const pickedRepo = project.repos.find((r) => r.id === repoId);
  const repoLabel = pickedRepo ? shortRepoName(pickedRepo.name) : `${project.name} · 全景 ${project.repos.length} 仓`;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <div className="enlive-subtabs" role="tablist" aria-label="地图视图">
        {MAP_TABS.map((t) => {
          const count = t.id === 'rules' ? rules.length : undefined;
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              className="enlive-subtab"
              aria-selected={tab === t.id}
              onClick={() => onTabChange(t.id)}
            >
              <b>{t.no}</b>
              <span>{t.label}</span>
              {count !== undefined && <em>{String(count).padStart(2, '0')}</em>}
            </button>
          );
        })}

        {showScope && (
          <div className="enlive-bar-right" style={{ padding: '0 10px' }}>
            <span className="rh-micro">SCOPE</span>
            <select
              className="en-live-tool-select"
              style={{ minWidth: 112 }}
              value={repoId}
              onChange={(e) => onSelectRepoId(e.target.value)}
            >
              {project.repos.length > 1 && <option value={PANORAMA}>全景 {project.repos.length} 仓</option>}
              {LAYERS.map((l) => {
                const rs = project.repos.filter((r) => layerOf(r)?.id === l.id);
                if (!rs.length) return null;
                return (
                  <optgroup key={l.id} label={`${l.tag} ${l.label}`}>
                    {rs.map((r) => (
                      <option key={r.id} value={r.id}>
                        [{l.tag}] {shortRepoName(r.name)}
                      </option>
                    ))}
                  </optgroup>
                );
              })}
              {project.repos
                .filter((r) => !layerOf(r))
                .map((r) => (
                  <option key={r.id} value={r.id}>
                    {shortRepoName(r.name)}
                  </option>
                ))}
            </select>
          </div>
        )}
      </div>

      {tab === 'archify' && (
        <EngrArchifyCanvas
          project={project}
          repoId={repoId}
          onSelectRepoId={onSelectRepoId}
          onRefreshProject={onRefreshProject}
          toast={toast}
        />
      )}

      {tab === 'gitdiagram' && (
        <EngrVideoPanel
          projectId={project.id}
          repoId={repoId}
          repoLabel={repoLabel}
          toast={toast}
        />
      )}

      {tab === 'wiki' && (
        <WikiSection project={project} onRefreshProject={onRefreshProject} toast={toast} />
      )}

      {tab === 'codegraph' && (
        <EngrCodeGraphPanel projectId={project.id} repoId={repoId} toast={toast} />
      )}

      {tab === 'rules' && (
        <RulesSection project={project} rules={rules} onProjectChange={onProjectChange} toast={toast} />
      )}
    </div>
  );
}

function WikiSection({
  project,
  onRefreshProject,
  toast,
}: {
  project: ProjectBundle;
  onRefreshProject: () => Promise<void>;
  toast: (msg: string, tone?: 'ok' | 'warn' | 'error') => void;
}) {
  const pages = project.wiki?.pages || [];
  const [selectedId, setSelectedId] = useState<string>(pages[0]?.id || '');
  const [updating, setUpdating] = useState(false);

  useEffect(() => {
    if (!pages.some((p) => p.id === selectedId)) setSelectedId(pages[0]?.id || '');
  }, [pages, selectedId]);

  const current = pages.find((p) => p.id === selectedId) || pages[0] || null;

  const refreshWiki = async () => {
    setUpdating(true);
    try {
      await api(`/api/projects/${encodeURIComponent(project.id)}/wiki/update`, { method: 'POST' });
      await onRefreshProject();
      toast('LLM Wiki 已更新');
    } catch (e) {
      toast(`更新 Wiki 失败：${errMsg(e)}`, 'error');
    } finally {
      setUpdating(false);
    }
  };

  return (
    <div className="enlive-split">
      <aside className="enlive-split-side">
        <div className="enlive-bar" style={{ minHeight: 36 }}>
          <span className="rh-micro">WIKI PAGES · {pages.length}</span>
          <div className="enlive-bar-right">
            <button type="button" className="rh-btn enlive-btn-sm" disabled={updating} onClick={() => void refreshWiki()}>
              {updating ? '生成中…' : '↻ 更新'}
            </button>
          </div>
        </div>
        {pages.length === 0 ? (
          <div className="xp-empty">尚未生成 Wiki 文档，点右上「↻ 更新」。</div>
        ) : (
          pages.map((p) => (
            <button
              key={p.id}
              type="button"
              className="enlive-list-row"
              aria-current={current?.id === p.id || undefined}
              onClick={() => setSelectedId(p.id)}
            >
              <strong style={{ fontSize: 12.5 }}>{p.title}</strong>
              <small className="rh-mono" style={{ fontSize: 10.5, color: 'var(--rh-ink-4)' }}>
                {p.category || p.folder || p.filename}
              </small>
            </button>
          ))
        )}
      </aside>
      <div className="enlive-scroll" style={{ background: 'var(--rh-white)' }}>
        {current ? (
          <article style={{ maxWidth: 820 }}>
            <div className="rh-micro" style={{ marginBottom: 6 }}>
              OPENWIKI // {current.filename}
            </div>
            <h2 style={{ margin: '0 0 12px', fontFamily: 'var(--rh-f-display)', fontSize: 22 }}>{current.title}</h2>
            <div className="ad-rich">
              <RichBlocks text={current.content || ''} />
            </div>
          </article>
        ) : (
          <div className="enlive-empty">
            <div className="enlive-empty-box">
              <header>
                <span>LLM WIKI</span>
                <span>RHINE LAB</span>
              </header>
              <div>
                <h3>尚无知识文档</h3>
                <p>点击左侧「↻ 更新」由 OpenWiki 自动扫描仓库生成中英架构手册。</p>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function RulesSection({
  project,
  rules,
  onProjectChange,
  toast,
}: {
  project: ProjectBundle;
  rules: GraphNode[];
  onProjectChange: (p?: ProjectBundle) => void;
  toast: (msg: string, tone?: 'ok' | 'warn' | 'error') => void;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);

  const remove = async (r: GraphNode) => {
    setBusyId(r.id);
    try {
      const res = await api<{ project?: ProjectBundle }>(
        `/api/projects/${encodeURIComponent(project.id)}/graph/rules/${encodeURIComponent(r.id)}`,
        { method: 'DELETE' },
      );
      onProjectChange(res.project);
      toast('铁律已移除');
    } catch (e) {
      toast(`移除失败：${errMsg(e)}`, 'error');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="enlive-scroll">
      <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', borderBottom: '1.5px solid var(--rh-ink)', paddingBottom: 12, marginBottom: 16 }}>
        <div>
          <div className="rh-micro" style={{ marginBottom: 4 }}>05 // SYSTEM IRON LAWS</div>
          <h2 className="rh-display" style={{ margin: 0, fontSize: 22 }}>系统铁律</h2>
          <p style={{ margin: '6px 0 0', fontSize: 12.5, color: 'var(--rh-ink-3)' }}>
            由 02 拍板与 03 合入自动沉淀，后续需求自动校验避免破坏既有契约。
          </p>
        </div>
        <span className="enlive-badge is-ink">{String(rules.length).padStart(2, '0')} ENTRIES</span>
      </div>

      {rules.length === 0 ? (
        <div className="rh-card" style={{ borderStyle: 'dashed', textAlign: 'center', color: 'var(--rh-ink-3)' }}>
          暂无已提炼铁律 — 完成首次 02 拍板或 03 合入后自动沉淀。
        </div>
      ) : (
        <div style={{ borderTop: '1px solid var(--rh-line)' }}>
          {rules.map((r) => (
            <div key={r.id} className="enlive-rule-row">
              <span style={{ color: 'var(--rh-accent)' }}>■</span>
              <code className="rh-mono" style={{ fontSize: 11, color: 'var(--rh-ink-3)', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {r.id}
              </code>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 600, fontSize: 13 }}>{r.label}</div>
                {r.summary && <div style={{ fontSize: 12, color: 'var(--rh-ink-3)', marginTop: 2 }}>{r.summary}</div>}
              </div>
              {r.sourceId ? <span className="enlive-badge">{r.sourceId}</span> : <span />}
              <button
                type="button"
                className="rh-btn enlive-btn-sm is-ghost"
                disabled={busyId === r.id}
                onClick={() => void remove(r)}
              >
                {busyId === r.id ? '移除中' : '移除'}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
