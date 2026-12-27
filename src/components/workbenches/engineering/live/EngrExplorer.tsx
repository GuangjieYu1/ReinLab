import { useEffect, useMemo, useState } from 'react';
import Explorer, { Tree, type ExplorerSection, type ExplorerViewDef, type TreeNode } from '../Explorer';
import { shortRepoName } from './api';
import type { FaceId, ProjectBundle } from './types';

// ReinLab ENGR 原生左侧活动栏 + 资源管理器（1 份档案 = 1 个工程，专注当前工程的仓库、需求、测试面与归档）

const VIEWS: ExplorerViewDef[] = [
  {
    id: 'workspace',
    label: '仓库拓扑',
    icon: (
      <svg viewBox="0 0 24 24">
        <path d="M5 3h9l5 5v13H5z" />
        <path d="M14 3v5h5" />
      </svg>
    ),
  },
  {
    id: 'changes',
    label: '需求与任务',
    icon: (
      <svg viewBox="0 0 24 24">
        <rect x="3" y="4" width="7" height="16" />
        <rect x="14" y="4" width="7" height="10" />
      </svg>
    ),
  },
  {
    id: 'verify',
    label: '测试环境',
    icon: (
      <svg viewBox="0 0 24 24">
        <rect x="3" y="4" width="18" height="13" />
        <path d="M10 8.5l5 2.5-5 2.5zM8 21h8M12 17v4" />
      </svg>
    ),
  },
  {
    id: 'archive',
    label: '历史归档',
    icon: (
      <svg viewBox="0 0 24 24">
        <path d="M4 5h16v4H4z" />
        <path d="M6 9v10h12V9M10 13h4" />
      </svg>
    ),
  },
];

const LAYER_LABELS: Record<string, string> = {
  ui: 'UI 前端',
  api: 'API 网关',
  core: 'CORE 中台',
  data: 'DATA 底座',
};

export interface EngrExplorerProps {
  open: boolean;
  onToggle: () => void;
  project: ProjectBundle | null;
  face: FaceId;
  selectedRepoId?: string;
  activeChangeId: string | null;
  activeTaskId: string | null;
  activeSurfaceId: string | null;
  activeCaseId: string | null;
  onSelectRepo: (repoId: string) => void;
  onSelectChange: (id: string) => void;
  onSelectTask: (id: string) => void;
  onSelectSurface: (id: string) => void;
  onSelectCase: (id: string) => void;
  onSwitchFace: (face: FaceId) => void;
  onOpenNewChange: () => void;
  onRestoreArchive: (kind: 'change' | 'task' | 'case', id: string) => void;
}

export default function EngrExplorer({
  open,
  onToggle,
  project,
  face,
  selectedRepoId,
  activeChangeId,
  activeTaskId,
  activeSurfaceId,
  activeCaseId,
  onSelectRepo,
  onSelectChange,
  onSelectTask,
  onSelectSurface,
  onSelectCase,
  onSwitchFace,
  onOpenNewChange,
  onRestoreArchive,
}: EngrExplorerProps) {
  const viewForFace = (f: FaceId): string => {
    if (f === '02' || f === '03') return 'changes';
    if (f === '04') return 'verify';
    return 'workspace';
  };
  const [view, setView] = useState<string>(() => viewForFace(face));
  const [filter, setFilter] = useState('');

  // 顶部切换工作面（01 地图 / 02 拍板 / 03 落地 / 04 验收 / 05 仓库）时，左侧活动栏自动联动切换到对应视图
  useEffect(() => {
    setView(viewForFace(face));
  }, [face]);

  const changes = project?.changes || [];
  const activeChanges = useMemo(
    () => changes.filter((c) => !c.archived && c.status !== 'pushed' && c.status !== 'done'),
    [changes],
  );
  const archivedChanges = useMemo(
    () => changes.filter((c) => c.archived || c.status === 'pushed' || c.status === 'done'),
    [changes],
  );
  const cards = project?.kanban?.cards || [];
  const activeCards = useMemo(() => cards.filter((c) => !c.archived), [cards]);
  const archivedCards = useMemo(() => cards.filter((c) => c.archived), [cards]);
  const surfaces = project?.verifySurfaces || [];
  const cases = project?.verifyCases || [];
  const activeCases = useMemo(() => cases.filter((c) => !c.archived), [cases]);
  const archivedCases = useMemo(() => cases.filter((c) => c.archived), [cases]);

  const repoTree = useMemo<TreeNode[]>(() => {
    const repos = project?.repos || [];
    if (!repos.length) return [];
    const byLayer = new Map<string, TreeNode[]>();
    for (const r of repos) {
      const k = String(r.layer || 'other').toLowerCase();
      const arr = byLayer.get(k) || [];
      arr.push({
        name: shortRepoName(r.name),
        path: r.id,
        ext: (r.layer || 'GIT').toUpperCase().slice(0, 3),
        title: `${r.name} · ${r.branch || 'master'}`,
        meta: r.branch || '',
      });
      byLayer.set(k, arr);
    }
    const order = ['ui', 'api', 'core', 'data'];
    const keys = [...order.filter((k) => byLayer.has(k)), ...[...byLayer.keys()].filter((k) => !order.includes(k))];
    return keys.map((k) => ({
      name: LAYER_LABELS[k] || k.toUpperCase(),
      path: `layer:${k}`,
      children: byLayer.get(k) || [],
    }));
  }, [project?.repos]);

  const sections = useMemo<ExplorerSection[]>(() => {
    if (view === 'workspace') {
      return [
        {
          id: 'repos',
          title: project ? `${project.name} · 仓库` : '本档案仓库',
          count: project?.repos?.length || 0,
          grow: true,
          actions: (
            <button type="button" onClick={() => onSwitchFace('05')} title="前往 05 仓库">
              Git
            </button>
          ),
          body: (
            <>
              <div className="xp-search">
                <input
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  placeholder="过滤本工程仓库…"
                />
              </div>
              {repoTree.length > 0 ? (
                <Tree
                  nodes={repoTree}
                  active={selectedRepoId}
                  filter={filter}
                  onOpen={(repoId) => {
                    if (!repoId.startsWith('layer:')) onSelectRepo(repoId);
                  }}
                />
              ) : (
                <div className="xp-empty">当前为空档案，请在右侧完成工程建档</div>
              )}
            </>
          ),
        },
      ];
    }

    if (view === 'changes') {
      const changeSec: ExplorerSection = {
        id: 'active-changes',
        title: '02 进行中需求',
        count: activeChanges.length,
        grow: face === '02',
        actions: (
          <button type="button" onClick={onOpenNewChange} title="新建需求单">
            + 新建
          </button>
        ),
        body: activeChanges.length ? (
          <Tree
            nodes={activeChanges.map((c) => ({
              name: c.id,
              title: c.title,
              path: c.id,
              ext: 'REQ',
              ai: c.status === 'building' || c.status === 'plan_ready',
              badge: c.status === 'plan_ready' ? 'A' : 'M',
            }))}
            active={activeChangeId || undefined}
            onOpen={(id) => {
              onSelectChange(id);
              onSwitchFace('02');
            }}
          />
        ) : (
          <div className="xp-empty">暂无进行中需求 · 点右上「+ 新建」投入</div>
        ),
      };
      const cardSec: ExplorerSection = {
        id: 'active-cards',
        title: '03 落地任务卡',
        count: activeCards.length,
        grow: face !== '02',
        body: activeCards.length ? (
          <Tree
            nodes={activeCards.map((c) => ({
              name: c.id,
              title: c.title,
              path: c.id,
              ext: 'TSK',
              ai: c.autonomyState === 'running',
              badge: c.column === 'done' ? 'A' : 'M',
            }))}
            active={activeTaskId || undefined}
            onOpen={(id) => {
              onSelectTask(id);
              onSwitchFace('03');
            }}
          />
        ) : (
          <div className="xp-empty">暂无进行中任务卡</div>
        ),
      };
      return face === '03' ? [cardSec, changeSec] : [changeSec, cardSec];
    }

    if (view === 'verify') {
      return [
        {
          id: 'surfaces',
          title: '远端测试服端面',
          count: surfaces.length,
          body: surfaces.length ? (
            <Tree
              nodes={surfaces.map((s) => ({
                name: s.label,
                title: (s as unknown as { remoteUrl?: string }).remoteUrl || s.url,
                path: s.id,
                ext: s.device === 'mobile' ? 'H5' : 'WEB',
              }))}
              active={activeSurfaceId || undefined}
              onOpen={(id) => {
                onSelectSurface(id);
                onSwitchFace('04');
              }}
            />
          ) : (
            <div className="xp-empty">尚未配置测试服地址，进入 04 验收对话配置</div>
          ),
        },
        {
          id: 'cases',
          title: '验收测试卡',
          count: activeCases.length,
          grow: true,
          body: activeCases.length ? (
            <Tree
              nodes={activeCases.map((tc) => ({
                name: tc.id,
                title: tc.title,
                path: tc.id,
                ext: 'TC',
                badge: tc.status === 'passed' ? 'A' : tc.status === 'blocker' ? 'D' : 'M',
              }))}
              active={activeCaseId || undefined}
              onOpen={(id) => {
                onSelectCase(id);
                onSwitchFace('04');
              }}
            />
          ) : (
            <div className="xp-empty">暂无未归档验收卡</div>
          ),
        },
      ];
    }

    // archive
    return [
      {
        id: 'arch-changes',
        title: '已归档需求',
        count: archivedChanges.length,
        body: archivedChanges.length ? (
          <Tree
            nodes={archivedChanges.map((c) => ({
              name: c.id,
              title: c.title,
              path: c.id,
              ext: 'ARC',
              meta: '移回',
            }))}
            onOpen={(id) => onRestoreArchive('change', id)}
          />
        ) : (
          <div className="xp-empty">暂无已归档需求</div>
        ),
      },
      {
        id: 'arch-cards',
        title: '已归档任务卡',
        count: archivedCards.length,
        body: archivedCards.length ? (
          <Tree
            nodes={archivedCards.map((c) => ({
              name: c.id,
              title: c.title,
              path: c.id,
              ext: 'TSK',
              meta: '移回',
            }))}
            onOpen={(id) => onRestoreArchive('task', id)}
          />
        ) : (
          <div className="xp-empty">暂无已归档任务卡</div>
        ),
      },
      {
        id: 'arch-cases',
        title: '已归档测试卡',
        count: archivedCases.length,
        grow: true,
        body: archivedCases.length ? (
          <Tree
            nodes={archivedCases.map((tc) => ({
              name: tc.id,
              title: tc.title,
              path: tc.id,
              ext: 'TC',
              meta: '移回',
            }))}
            onOpen={(id) => onRestoreArchive('case', id)}
          />
        ) : (
          <div className="xp-empty">暂无已归档测试卡</div>
        ),
      },
    ];
  }, [
    view,
    face,
    project,
    filter,
    repoTree,
    selectedRepoId,
    activeChanges,
    activeCards,
    surfaces,
    activeCases,
    archivedChanges,
    archivedCards,
    archivedCases,
    activeChangeId,
    activeTaskId,
    activeSurfaceId,
    activeCaseId,
    onSelectRepo,
    onSelectChange,
    onSelectTask,
    onSelectSurface,
    onSelectCase,
    onSwitchFace,
    onOpenNewChange,
    onRestoreArchive,
  ]);

  const badges: Partial<Record<string, number>> = {
    changes: activeChanges.length + activeCards.length,
    verify: activeCases.length,
    archive: archivedChanges.length + archivedCards.length + archivedCases.length,
  };

  return (
    <Explorer
      open={open}
      view={view}
      onView={setView}
      onToggle={onToggle}
      title={project?.name || '新建工程档案'}
      sections={sections}
      badges={badges}
      code="ENGR"
      views={VIEWS}
    />
  );
}
