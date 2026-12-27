import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import BenchFrame, { type FrameFace } from '../../BenchFrame';
import type { BenchProps } from '../../WorkbenchStudio';
import { dossiers } from '../../../dossier/store';
import { api, errMsg } from './api';
import {
  getDossierProjectId,
  hasSeededEngineeringDossiers,
  markSeededEngineeringDossiers,
  readDossierProjectMap,
  saveDossierProjectId,
} from './engrOrigin';
import EngrExplorer from './EngrExplorer';
import EngrLeadDock from './EngrLeadDock';
import EngrOnboardingView from './EngrOnboardingView';
import EngrMapFace from './EngrMapFace';
import EngrPlanFace from './EngrPlanFace';
import EngrBuildFace from './EngrBuildFace';
import EngrVerifyFace from './EngrVerifyFace';
import EngrGitFace from './EngrGitFace';
import type { FaceId, HealthInfo, MapTab, ProjectBundle, ProjectSummary } from './types';
import './live-engineering.css';

// ReinLab 原生工程台 ENGR（莱茵生命设计语言 · 1 份档案 = 1 个本机工程）
// - 空档案打开直接呈现「工程建档」页；已绑定档案打开直接呈现 01 地图 ~ 05 仓库
// - 左栏：原生 Explorer（48px 墨色活动栏 + 本工程仓库/需求/测试面/归档）
// - 右栏：原生 AgentDock（默认常驻展开，直连单会话高推理 DSH 主控）

const PREFERRED_PROJECT = 'eng2_d2fecb68';
const PANORAMA = '__panorama__';

const FACES: Array<FrameFace & { id: FaceId }> = [
  { id: '01', label: '地图', en: 'MAP' },
  { id: '02', label: '拍板', en: 'PLAN' },
  { id: '03', label: '落地', en: 'BUILD' },
  { id: '04', label: '验收', en: 'VERIFY' },
  { id: '05', label: '仓库', en: 'REPO' },
];

function parseFace(f?: string): FaceId {
  if (f === '01' || f === '02' || f === '03' || f === '04' || f === '05') return f;
  return '01';
}

export default function LiveEngineering({ file, reduced, chrome, dossier, resume, onPosition }: BenchProps) {
  const dossierId = dossier?.id ?? null;
  const initialFace = parseFace(resume?.face);
  const [face, setFace] = useState<FaceId>(() => initialFace);
  const [mapTab, setMapTab] = useState<MapTab>('archify');
  const [selectedRepoId, setSelectedRepoId] = useState<string>(PANORAMA);
  // 首屏进入 01 地图（或 04 验收）时左右两栏默认收起，第一眼完整呈现全宽项目架构全景 / 测试服视窗；切到 02/03/05 自动展开
  const [xpOpen, setXpOpen] = useState<boolean>(() => initialFace !== '01' && initialFace !== '04');
  const [dockOpen, setDockOpen] = useState<boolean>(() => initialFace !== '01' && initialFace !== '04');

  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [project, setProject] = useState<ProjectBundle | null>(null);
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [booting, setBooting] = useState(true);
  const [offline, setOffline] = useState(false);

  const [activeChangeId, setActiveChangeId] = useState<string | null>(null);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [activeSurfaceId, setActiveSurfaceId] = useState<string | null>(null);
  const [activeCaseId, setActiveCaseId] = useState<string | null>(null);
  const [composingSignal, setComposingSignal] = useState(0);
  const [toastMsg, setToastMsg] = useState<{ id: number; msg: string; tone: 'ok' | 'warn' | 'error' } | null>(null);

  const pidRef = useRef<string | null>(null);
  const onPositionRef = useRef(onPosition);
  onPositionRef.current = onPosition;

  const toast = useCallback((msg: string, tone: 'ok' | 'warn' | 'error' = 'ok') => {
    setToastMsg({ id: Date.now(), msg, tone });
  }, []);

  useEffect(() => {
    if (!toastMsg) return;
    const t = window.setTimeout(() => setToastMsg(null), 3600);
    return () => window.clearTimeout(t);
  }, [toastMsg]);

  const switchFace = useCallback((next: FaceId) => {
    setFace(next);
    if (next === '01' || next === '04') {
      setXpOpen(false);
      setDockOpen(false);
    } else {
      setXpOpen(true);
      setDockOpen(true);
    }
    onPositionRef.current?.({ face: next });
  }, []);

  const loadHealth = useCallback(async () => {
    try {
      const h = await api<HealthInfo>('/api/health');
      setHealth(h);
      setOffline(false);
    } catch {
      setHealth(null);
      setOffline(true);
    }
  }, []);

  const reloadProjects = useCallback(async () => {
    try {
      const r = await api<{ projects?: ProjectSummary[] } | ProjectSummary[]>('/api/projects');
      const list = Array.isArray(r) ? r : r.projects || [];
      setProjects(list);
      setOffline(false);
      return list;
    } catch (e) {
      setOffline(true);
      toast(`工程引擎连接失败：${errMsg(e)}`, 'error');
      return [] as ProjectSummary[];
    }
  }, [toast]);

  const syncDossierMeta = useCallback(async (p: ProjectBundle) => {
    if (!dossierId) return;
    saveDossierProjectId(dossierId, p.id);
    try {
      const cur = await dossiers().get(dossierId);
      const wantIntent = `${p.repos.length} 仓工程工作区 · ${p.id}`;
      if (cur.title !== p.name || !cur.intent) {
        await dossiers().update(dossierId, {
          baseVersion: cur.version,
          title: p.name,
          intent: cur.intent || wantIntent,
        });
      }
    } catch {
      /* best-effort dossier title sync */
    }
  }, [dossierId]);

  const openProject = useCallback(async (id: string, syncTitle = false) => {
    try {
      const r = await api<{ project?: ProjectBundle } & Partial<ProjectBundle>>(`/api/projects/${encodeURIComponent(id)}`);
      const p = (r.project || r) as ProjectBundle;
      if (pidRef.current !== p.id) {
        setActiveChangeId(null);
        setActiveTaskId(null);
        setActiveSurfaceId(null);
        setActiveCaseId(null);
        setSelectedRepoId(p.repos.length === 1 ? p.repos[0].id : PANORAMA);
      }
      pidRef.current = p.id;
      if (dossierId) saveDossierProjectId(dossierId, p.id);
      setProject(p);
      if (syncTitle) void syncDossierMeta(p);
    } catch (e) {
      toast(`打开工程失败：${errMsg(e)}`, 'error');
    }
  }, [dossierId, syncDossierMeta, toast]);

  const refreshProject = useCallback(async () => {
    if (pidRef.current) await openProject(pidRef.current);
  }, [openProject]);

  const handleProjectChange = useCallback((p?: ProjectBundle) => {
    if (p && p.id === pidRef.current) setProject(p);
    else void refreshProject();
  }, [refreshProject]);

  const selectModel = useCallback(async (modelId: string) => {
    try {
      await api('/api/model', { method: 'PUT', body: { modelId } });
      await loadHealth();
      toast(`已切换模型 · ${modelId}`);
    } catch (e) {
      toast(`切换模型失败：${errMsg(e)}`, 'error');
    }
  }, [loadHealth, toast]);

  const restoreArchive = useCallback(async (kind: 'change' | 'task' | 'case', id: string) => {
    const pid = pidRef.current;
    if (!pid) return;
    try {
      const r = await api<{ project?: ProjectBundle }>(`/api/projects/${encodeURIComponent(pid)}/archive/toggle`, {
        method: 'POST',
        body: { kind, id, archived: false },
      });
      if (r.project) setProject(r.project);
      else await refreshProject();
      toast(`${id} 已移回进行中`);
    } catch (e) {
      toast(errMsg(e), 'error');
    }
  }, [refreshProject, toast]);

  // 1 份档案 ↔ 1 个工程：启动时按档案绑定解析，并在首次迁移时把本机已有的多个工程自动各建独立 ReinLab 档案
  useEffect(() => {
    let alive = true;
    void loadHealth();
    (async () => {
      const list = await reloadProjects();
      if (!alive) return;

      // 1) Try explicit saved binding for this dossierId
      let boundId = getDossierProjectId(dossierId);

      // 2) Fallback: exact title match against an existing ENGR project
      if (!boundId && dossier?.title) {
        const byTitle = list.find((p) => p.name === dossier.title);
        if (byTitle) {
          boundId = byTitle.id;
          if (dossierId) saveDossierProjectId(dossierId, boundId);
        }
      }

      // 3) One-time migration: map existing ENGR projects onto individual ReinLab engineering dossiers
      //    so each existing repo/workspace is its own independent file, while future empty dossiers stay unbound!
      if (!hasSeededEngineeringDossiers() && list.length > 0 && dossierId) {
        try {
          const allDossiers = await dossiers().list('engineering');
          const map = readDossierProjectMap();
          const claimedProjectIds = new Set<string>(Object.values(map));
          for (const d of allDossiers) {
            const matched = list.find((p) => p.name === d.title);
            if (matched) {
              saveDossierProjectId(d.id, matched.id);
              claimedProjectIds.add(matched.id);
            }
          }

          // Bind current initial dossier to preferred/first unclaimed project
          if (!boundId) {
            const firstPick =
              list.find((p) => p.id === PREFERRED_PROJECT && !claimedProjectIds.has(p.id)) ||
              list.find((p) => !claimedProjectIds.has(p.id));
            if (firstPick) {
              boundId = firstPick.id;
              saveDossierProjectId(dossierId, boundId);
              claimedProjectIds.add(boundId);
            }
          }

          // Create dedicated ReinLab dossiers for any remaining existing projects (e.g. business-insight-agent, ENGR 实测沙箱)
          for (const p of list) {
            if (claimedProjectIds.has(p.id)) continue;
            try {
              const created = await dossiers().create({
                bench: 'engineering',
                title: p.name,
                intent: `${p.repoCount} 仓工程工作区 · ${p.id}`,
              });
              saveDossierProjectId(created.id, p.id);
              claimedProjectIds.add(p.id);
            } catch {
              /* ignore if dossier creation unavailable */
            }
          }
          markSeededEngineeringDossiers();
        } catch {
          /* ignore */
        }
      }

      if (boundId && list.some((p) => p.id === boundId)) {
        await openProject(boundId, true);
      } else {
        // Brand-new empty dossier → stay unbound and show dedicated Onboarding page!
        pidRef.current = null;
        setProject(null);
      }

      if (alive) setBooting(false);
    })();
    const t = window.setInterval(() => { void loadHealth(); }, 15_000);
    return () => { alive = false; window.clearInterval(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dossierId]);

  // Projects not currently bound to any other dossier (offered as secondary quick-bind option on empty dossier onboarding)
  const unboundProjects = useMemo(() => {
    const map = readDossierProjectMap();
    const used = new Set(Object.values(map));
    return projects.filter((p) => !used.has(p.id));
  }, [projects, project]);

  const counts = useMemo(() => {
    const changesCount = (project?.changes || []).filter((c) => !c.archived && c.status !== 'pushed' && c.status !== 'done').length;
    const tasksCount = (project?.kanban?.cards || []).filter((c) => !c.archived).length;
    const casesCount = (project?.verifyCases || []).filter((c) => !c.archived).length;
    const repoCount = project?.repos?.length ?? 0;
    return { '01': repoCount, '02': changesCount, '03': tasksCount, '04': casesCount, '05': repoCount } as Record<FaceId, number>;
  }, [project]);

  const frameFaces = useMemo(
    () => FACES.map((f) => ({ ...f, badge: counts[f.id] || 0, locked: !project && f.id !== '01' })),
    [counts, project],
  );

  const budget = health?.budget;
  const budgetCap = `¥${budget?.budgetCny ?? 10}`;
  const spent = budget && budget.usageKnown !== false && budget.spentCny !== null ? `¥${budget.spentCny.toFixed(2)}` : '用量未知';
  const models = health?.models || [];

  return (
    <BenchFrame
      code="ENGR"
      section="003"
      file={file}
      reduced={reduced}
      chrome={chrome}
      faces={frameFaces}
      face={face}
      onFace={(id) => {
        const next = parseFace(id);
        if (!project && next !== '01') {
          toast('请先为当前空档案完成工程建档', 'warn');
          return;
        }
        switchFace(next);
      }}
      keepMounted
      shutterLines={(f) => [
        `> mount face ${f.id} · ${f.en.toLowerCase()}`,
        `> dossier · ${project?.name || dossier?.title || 'empty-dossier'} (${project?.repos?.length || 0} repos)`,
        `> dsh lead session · ${activeChangeId || 'standby'} · remote test-env`,
        '> ready',
      ]}
      tools={
        <>
          {models.length > 0 && (
            <select
              className="en-live-tool-select"
              style={{ maxWidth: 164 }}
              value={health?.activeModel || ''}
              title="切换推理模型"
              onChange={(e) => {
                if (e.target.value) void selectModel(e.target.value);
              }}
            >
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.model}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            className="en-live-tool-btn"
            data-active={dockOpen ? 'true' : undefined}
            title="展开/收起右侧 DSH 主控对话栏"
            onClick={() => setDockOpen((v) => !v)}
          >
            DSH 主控
          </button>
        </>
      }
      status={
        <>
          <span>
            <i className="en-sq" />
            {health?.dsh?.available ? 'DSH READY' : offline ? 'ENGINE OFFLINE' : 'ENGR LIVE'}
          </span>
          <span>{project ? `${project.name} (${project.repos.length} 仓)` : '空档案 · 待工程建档'}</span>
          {health?.activeModel && <span>{health.activeModel}</span>}
          <span data-alert={budget?.exhausted || undefined}>
            预算 {spent} / {budgetCap}
          </span>
          <span>纯远端测试服 · 无本地构建</span>
        </>
      }
    >
      <div className="enlive-layout" data-dock={dockOpen ? 'open' : 'closed'}>
        {/* 左侧原生莱茵活动栏 + 本工程资源管理器 */}
        <EngrExplorer
          open={xpOpen}
          onToggle={() => setXpOpen((v) => !v)}
          project={project}
          face={face}
          selectedRepoId={selectedRepoId}
          activeChangeId={activeChangeId}
          activeTaskId={activeTaskId}
          activeSurfaceId={activeSurfaceId}
          activeCaseId={activeCaseId}
          onSelectRepo={(rid) => {
            setSelectedRepoId(rid);
            if (face !== '01' && face !== '05') switchFace('01');
          }}
          onSelectChange={(id) => setActiveChangeId(id)}
          onSelectTask={(id) => setActiveTaskId(id)}
          onSelectSurface={(id) => setActiveSurfaceId(id)}
          onSelectCase={(id) => setActiveCaseId(id)}
          onSwitchFace={switchFace}
          onOpenNewChange={() => {
            if (!project) return toast('请先为当前空档案完成工程建档', 'warn');
            setComposingSignal((n) => n + 1);
            switchFace('02');
          }}
          onRestoreArchive={(kind, id) => void restoreArchive(kind, id)}
        />

        {/* 中栏：空档案 → 工程建档页；已绑定档案 → 01~05 原生莱茵页面 */}
        <main className="enlive-center" data-wb-panel="engr-center">
          {booting ? (
            <div className="enlive-empty">
              <div className="enlive-empty-box">
                <header>
                  <span>SPECIMEN 00</span>
                  <span>RHINE LAB</span>
                </header>
                <div>
                  <h3>CONNECTING ENGR ENGINE…</h3>
                  <p>正在连接本地 ENGR 引擎（:4220 / :4230）载入本档案关联的工程拓扑…</p>
                </div>
              </div>
            </div>
          ) : offline && !project ? (
            <div className="enlive-empty">
              <div className="enlive-empty-box">
                <header>
                  <span>ENGINE OFFLINE</span>
                  <span>:4220 / :4230</span>
                </header>
                <div>
                  <h3>工程台后端尚未就绪</h3>
                  <p>请确认 <code>demos/engr-v2/server.mjs</code> 与 <code>demos/engr-opus/serve.mjs</code> 已启动。</p>
                  <button
                    type="button"
                    className="rh-btn is-accent"
                    onClick={() => {
                      setOffline(false);
                      void loadHealth();
                      void reloadProjects();
                    }}
                  >
                    ↻ 重新连接工程台
                  </button>
                </div>
              </div>
            </div>
          ) : !project ? (
            <EngrOnboardingView
              dossierTitle={dossier?.title}
              unboundProjects={unboundProjects}
              onBindProject={async (p) => {
                await reloadProjects();
                pidRef.current = p.id;
                setProject(p);
                setSelectedRepoId(p.repos.length === 1 ? p.repos[0].id : PANORAMA);
                await syncDossierMeta(p);
                switchFace('01');
              }}
              onBindExistingId={async (pid) => {
                await openProject(pid, true);
                switchFace('01');
              }}
              toast={toast}
            />
          ) : (
            <div key={face} style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }} className="rh-enter">
              {face === '01' && (
                <EngrMapFace
                  project={project}
                  mapTab={mapTab}
                  selectedRepoId={selectedRepoId}
                  onSelectRepoId={setSelectedRepoId}
                  onTabChange={setMapTab}
                  onProjectChange={handleProjectChange}
                  onRefreshProject={refreshProject}
                  toast={toast}
                />
              )}
              {face === '02' && (
                <EngrPlanFace
                  project={project}
                  activeChangeId={activeChangeId}
                  composingSignal={composingSignal}
                  onSelectChangeId={setActiveChangeId}
                  onSelectTaskId={setActiveTaskId}
                  onProjectChange={handleProjectChange}
                  onRefreshProject={refreshProject}
                  onSwitchFace={switchFace}
                  toast={toast}
                />
              )}
              {face === '03' && (
                <EngrBuildFace
                  project={project}
                  activeTaskId={activeTaskId}
                  onSelectTaskId={setActiveTaskId}
                  onSelectChangeId={setActiveChangeId}
                  onProjectChange={handleProjectChange}
                  onRefreshProject={refreshProject}
                  onSwitchFace={switchFace}
                  toast={toast}
                />
              )}
              {face === '04' && (
                <EngrVerifyFace
                  project={project}
                  activeSurfaceId={activeSurfaceId}
                  activeCaseId={activeCaseId}
                  onSelectSurfaceId={setActiveSurfaceId}
                  onSelectCaseId={setActiveCaseId}
                  onProjectChange={handleProjectChange}
                  onRefreshProject={refreshProject}
                  onSwitchFace={switchFace}
                  toast={toast}
                />
              )}
              {face === '05' && (
                <EngrGitFace
                  project={project}
                  onProjectChange={handleProjectChange}
                  toast={toast}
                />
              )}
            </div>
          )}
        </main>

        {/* 右栏默认常驻原生 AgentDock（DSH 主控长对话） */}
        {dockOpen && (
          <EngrLeadDock
            project={project}
            face={face}
            activeChangeId={activeChangeId}
            activeTaskId={activeTaskId}
            activeCaseId={activeCaseId}
            onSelectChangeId={setActiveChangeId}
            onProjectChange={handleProjectChange}
            onRefreshProject={refreshProject}
            onSwitchFace={switchFace}
            toast={toast}
          />
        )}
      </div>

      {toastMsg && (
        <div className="enlive-toast" data-tone={toastMsg.tone} onClick={() => setToastMsg(null)}>
          <span className="enlive-toast-tag">
            {toastMsg.tone === 'error' ? 'ERR' : toastMsg.tone === 'warn' ? 'WARN' : 'LOG'} · RHINE LAB // ENGR
          </span>
          {toastMsg.msg}
        </div>
      )}
    </BenchFrame>
  );
}
