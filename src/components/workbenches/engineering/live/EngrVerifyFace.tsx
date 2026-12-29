import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, errMsg } from './api';
import {
  clearIframeOverlay,
  replayTraceOnIframe,
  runAgenticVerifyInIframe,
  type TakeoverProgress,
} from './iframe-runner';
import type {
  ChangeOrder,
  FaceId,
  LiveTrafficItem,
  ProjectBundle,
  VerifyCaseStatus,
  VerifyDiagnosis,
  VerifySurface,
  VerifyTestCase,
} from './types';

interface TestEnvSurfaceDraft {
  id: string;
  label: string;
  remoteUrl: string;
  device: 'desktop' | 'mobile';
  enabled?: boolean;
  repoName?: string;
}

interface TestEnvState {
  initialized: boolean;
  testEnvBaseUrl?: string;
  testScope?: string;
  surfaces?: TestEnvSurfaceDraft[];
  testPlan?: Array<{ id?: string; title: string; surfaceId: string; targetRoute?: string; expected?: string }>;
  conversation?: Array<{ role: 'user' | 'assistant'; text: string; at?: string }>;
}

const STATUS_META: Record<VerifyCaseStatus, { label: string; cls: string }> = {
  passed: { label: '通过', cls: 'is-ok' },
  warning: { label: '告警', cls: 'is-accent' },
  blocker: { label: '阻断', cls: 'is-bad' },
  pending: { label: '待测', cls: '' },
};

const CATEGORY_ACTION_META: Record<string, { label: string; route: 'fix_dev' | 'regrill_plan' | 'stay_verify'; cls: string }> = {
  business_bug: { label: '回流 03 修复', route: 'fix_dev', cls: 'is-accent' },
  code_bug: { label: '回流 03 修复', route: 'fix_dev', cls: 'is-accent' },
  auth_expired: { label: '恢复登录并重跑', route: 'stay_verify', cls: '' },
  env_jitter: { label: '重试本卡', route: 'stay_verify', cls: '' },
  empty_data: { label: '查看样本要求', route: 'stay_verify', cls: '' },
  selector_drift: { label: '重新定位并试跑', route: 'stay_verify', cls: '' },
  spec_ambiguity: { label: '回退 02 拍板', route: 'regrill_plan', cls: 'is-solid' },
};

const statusOf = (s?: string): VerifyCaseStatus =>
  s === 'passed' || s === 'warning' || s === 'blocker' ? s : 'pending';

const toItems = (r: unknown): LiveTrafficItem[] => {
  if (Array.isArray(r)) return r as LiveTrafficItem[];
  const obj = r as { items?: LiveTrafficItem[]; traffic?: LiveTrafficItem[] } | null;
  return obj?.items || obj?.traffic || [];
};

export interface EngrVerifyFaceProps {
  project: ProjectBundle | null;
  activeSurfaceId: string | null;
  activeCaseId: string | null;
  onSelectSurfaceId: (id: string | null) => void;
  onSelectCaseId: (id: string | null) => void;
  onProjectChange: (p?: ProjectBundle) => void;
  onRefreshProject: () => Promise<void>;
  onSwitchFace: (face: FaceId) => void;
  toast: (msg: string, tone?: 'ok' | 'warn' | 'error') => void;
}

export default function EngrVerifyFace({
  project,
  activeSurfaceId,
  activeCaseId,
  onSelectSurfaceId,
  onSelectCaseId,
  onProjectChange,
  onRefreshProject,
  onSwitchFace,
  toast,
}: EngrVerifyFaceProps) {
  const pid = project?.id || null;
  const surfaces = useMemo(() => project?.verifySurfaces || [], [project?.verifySurfaces]);
  const allCases = useMemo(() => project?.verifyCases || [], [project?.verifyCases]);
  const activeCases = useMemo(() => allCases.filter((c) => !c.archived), [allCases]);
  const archivedCases = useMemo(() => allCases.filter((c) => c.archived), [allCases]);
  const changes = useMemo(() => project?.changes || [], [project?.changes]);

  const activeSurface = useMemo<VerifySurface | null>(
    () => surfaces.find((s) => s.id === activeSurfaceId) || surfaces[0] || null,
    [surfaces, activeSurfaceId],
  );

  const [device, setDevice] = useState<'desktop' | 'mobile'>('desktop');
  const [reloadKey, setReloadKey] = useState(0);
  const [rightTab, setRightTab] = useState<'cases' | 'traffic'>('cases');
  const [archiveView, setArchiveView] = useState(false);
  const [traffic, setTraffic] = useState<LiveTrafficItem[]>([]);
  const [runningCaseId, setRunningCaseId] = useState<string | null>(null);
  const [takeover, setTakeover] = useState<TakeoverProgress | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Test Env pure-remote initialization dialog state
  const [envState, setEnvState] = useState<TestEnvState | null>(null);
  const [initOpen, setInitOpen] = useState(false);
  const [initMsg, setInitMsg] = useState('');
  const [initBusy, setInitBusy] = useState(false);
  const [draftSurfaces, setDraftSurfaces] = useState<TestEnvSurfaceDraft[]>([]);
  const [draftScope, setDraftScope] = useState('');
  const [draftBaseUrl, setDraftBaseUrl] = useState('');

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const aliveRef = useRef(true);
  const surfaceRef = useRef<VerifySurface | null>(activeSurface);
  surfaceRef.current = activeSurface;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      abortRef.current?.abort();
      clearIframeOverlay(iframeRef.current);
    };
  }, []);

  useEffect(() => {
    if (activeSurface) {
      setDevice(activeSurface.device === 'mobile' ? 'mobile' : 'desktop');
    }
  }, [activeSurface?.id]);

  const loadEnvState = useCallback(async () => {
    if (!pid) return;
    try {
      const r = await api<{ ok: boolean; state: TestEnvState }>(`/api/projects/${encodeURIComponent(pid)}/test-env/state`);
      if (!aliveRef.current || !r?.state) return;
      setEnvState(r.state);
      setDraftSurfaces(r.state.surfaces || []);
      setDraftScope(r.state.testScope || '');
      setDraftBaseUrl(r.state.testEnvBaseUrl || '');
      if (!r.state.initialized) setInitOpen(true);
    } catch {
      /* ignore */
    }
  }, [pid]);

  useEffect(() => {
    void loadEnvState();
  }, [loadEnvState]);

  useEffect(() => {
    if (!pid) return;
    const poll = async () => {
      try {
        const r = await api<unknown>(`/api/live-traffic?projectId=${encodeURIComponent(pid)}`);
        if (aliveRef.current) setTraffic(toItems(r));
      } catch {
        /* ignore */
      }
    };
    void poll();
    const t = window.setInterval(() => { void poll(); }, 3500);
    return () => window.clearInterval(t);
  }, [pid]);

  const ensureSurfaceReady = useCallback(async (surfaceId?: string) => {
    if (!surfaceId) return;
    const hit = surfaces.find((s) => s.id === surfaceId);
    if (!hit) return;
    if (surfaceRef.current?.id !== hit.id) {
      onSelectSurfaceId(hit.id);
      await new Promise((r) => window.setTimeout(r, 950));
    }
  }, [surfaces, onSelectSurfaceId]);

  const navigateSurfaceToRoute = useCallback(async (route?: string) => {
    const win = iframeRef.current?.contentWindow;
    if (!win || !route) return;
    try {
      if (route.startsWith('#')) {
        win.location.hash = route;
      } else if (route.startsWith('/')) {
        const base = (surfaceRef.current?.url || '').replace(/#.*$/, '').replace(/\/+$/, '');
        win.location.href = `${base}/#${route}`;
      }
      await new Promise((r) => window.setTimeout(r, 700));
    } catch {
      /* ignore cross-origin */
    }
  }, []);

  const runCase = async (tc: VerifyTestCase) => {
    if (!pid || runningCaseId) return;
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setRunningCaseId(tc.id);
    onSelectCaseId(tc.id);
    try {
      await ensureSurfaceReady(tc.surfaceId);
      const res = await runAgenticVerifyInIframe({
        projectId: pid,
        testCase: tc,
        iframe: iframeRef.current,
        getIframe: () => iframeRef.current,
        surfaces,
        onProgress: (p: TakeoverProgress) => { if (aliveRef.current) setTakeover(p); },
        onSwitchSurface: async (nextSid: string, nextRoute?: string) => {
          await ensureSurfaceReady(nextSid);
          if (nextRoute) await navigateSurfaceToRoute(nextRoute);
        },
        onNavigateSurface: async (route: string) => {
          await navigateSurfaceToRoute(route);
        },
        onSetViewport: async (w: number | null) => {
          if (!aliveRef.current) return;
          setDevice(w !== null && w <= 430 ? 'mobile' : 'desktop');
        },
        signal: ctrl.signal,
      });
      if (res.project) onProjectChange(res.project);
      else await onRefreshProject();
      toast(`${tc.id} 执行完成：${STATUS_META[res.status]?.label || res.status}`, res.status === 'blocker' ? 'warn' : 'ok');
    } catch (e: unknown) {
      if ((e as { name?: string })?.name !== 'AbortError') {
        toast(`执行异常：${errMsg(e)}`, 'error');
      }
    } finally {
      abortRef.current = null;
      window.setTimeout(() => clearIframeOverlay(iframeRef.current), 800);
      if (aliveRef.current) {
        setRunningCaseId(null);
        setTakeover(null);
      }
    }
  };

  const replayCase = async (tc: VerifyTestCase) => {
    if (!tc.trace?.length) return toast('该卡片尚无执行轨迹，请先点「拟人实测」', 'warn');
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      await ensureSurfaceReady(tc.surfaceId);
      await replayTraceOnIframe({
        iframe: iframeRef.current,
        testCase: tc,
        onProgress: (p) => { if (aliveRef.current) setTakeover(p); },
        onNavigateSurface: async (route) => { await navigateSurfaceToRoute(route); },
        signal: ctrl.signal,
      });
    } catch (e: unknown) {
      if ((e as { name?: string })?.name !== 'AbortError') toast(`回放失败：${errMsg(e)}`, 'error');
    } finally {
      abortRef.current = null;
      window.setTimeout(() => {
        clearIframeOverlay(iframeRef.current);
        if (aliveRef.current) setTakeover(null);
      }, 800);
    }
  };

  const diagnoseCase = async (tc: VerifyTestCase) => {
    if (!pid) return;
    setBusyKey(`diag:${tc.id}`);
    try {
      const r = await api<{ diagnosis?: VerifyDiagnosis; project?: ProjectBundle }>(
        `/api/projects/${encodeURIComponent(pid)}/verify/cases/${encodeURIComponent(tc.id)}/diagnose`,
        { method: 'POST', body: {} },
      );
      if (r.project) onProjectChange(r.project);
      else await onRefreshProject();
      toast(r.diagnosis ? `诊断完成：${r.diagnosis.categoryLabel}` : '诊断完成');
    } catch (e) {
      toast(`诊断失败：${errMsg(e)}`, 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const executeTriage = async (tc: VerifyTestCase, route: 'fix_dev' | 'regrill_plan' | 'stay_verify') => {
    if (!pid) return;
    if (route === 'stay_verify') {
      const cat = String(tc.diagnosis?.category || '');
      if (cat === 'auth_expired') {
        setReloadKey((k) => k + 1);
        toast('请在左侧受控窗口恢复登录态后点击「拟人实测」重跑', 'warn');
        return;
      }
      if (cat === 'empty_data') {
        toast('当前环境无可用样本数据（total=0），请先准备测试样本后复测', 'warn');
        return;
      }
      void runCase(tc);
      return;
    }
    setBusyKey(`triage:${tc.id}`);
    try {
      const r = await api<{ route?: string; project?: ProjectBundle }>(
        `/api/projects/${encodeURIComponent(pid)}/verify/cases/${encodeURIComponent(tc.id)}/triage-execute`,
        { method: 'POST', body: { route } },
      );
      if (r.project) onProjectChange(r.project);
      else await onRefreshProject();
      if (route === 'fix_dev') {
        toast(`${tc.id} 根因证据已回流至 03 改码任务卡`, 'ok');
        onSwitchFace('03');
      } else if (route === 'regrill_plan') {
        toast(`${tc.id} 已回退 02 拍板澄清验收口径`, 'ok');
        onSwitchFace('02');
      }
    } catch (e) {
      toast(`分诊回流受阻：${errMsg(e)}`, 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const toggleArchive = async (kind: 'case' | 'group', id: string, archived: boolean) => {
    if (!pid) return;
    try {
      const r = await api<{ project?: ProjectBundle }>(`/api/projects/${encodeURIComponent(pid)}/archive/toggle`, {
        method: 'POST',
        body: { kind, id, archived },
      });
      if (r.project) onProjectChange(r.project);
      else await onRefreshProject();
      toast(archived ? `已归档 ${id}` : `${id} 已移回进行中`);
    } catch (e) {
      toast(errMsg(e), 'error');
    }
  };

  const archiveAllCases = async () => {
    if (!pid || !window.confirm('确认将 04 验收中所有未归档测试卡全部归档？')) return;
    try {
      const r = await api<{ total?: number; project?: ProjectBundle }>(
        `/api/projects/${encodeURIComponent(pid)}/archive/all`,
        { method: 'POST', body: { scope: 'cases' } },
      );
      if (r.project) onProjectChange(r.project);
      else await onRefreshProject();
      toast(`已归档 ${r.total || 0} 张测试卡`);
    } catch (e) {
      toast(errMsg(e), 'error');
    }
  };

  const analyzeTestEnv = async () => {
    if (!pid || initBusy) return;
    setInitBusy(true);
    try {
      const r = await api<{ ok: boolean; state: TestEnvState }>(
        `/api/projects/${encodeURIComponent(pid)}/test-env/analyze`,
        { method: 'POST', body: { message: initMsg.trim() } },
      );
      setEnvState(r.state);
      setDraftSurfaces(r.state.surfaces || []);
      setDraftScope(r.state.testScope || '');
      setDraftBaseUrl(r.state.testEnvBaseUrl || '');
      setInitMsg('');
      toast('DSH 已完成测试环境分析');
    } catch (e) {
      toast(`分析失败：${errMsg(e)}`, 'error');
    } finally {
      setInitBusy(false);
    }
  };

  const confirmTestEnv = async () => {
    if (!pid || initBusy) return;
    const valid = draftSurfaces.filter((s) => s.enabled !== false && /^https?:\/\//i.test(s.remoteUrl.trim()));
    if (!valid.length) return toast('请至少保留一个以 http:// 或 https:// 开头的远端测试服地址', 'warn');
    setInitBusy(true);
    try {
      const r = await api<{ ok: boolean; state: TestEnvState; project?: ProjectBundle }>(
        `/api/projects/${encodeURIComponent(pid)}/test-env/confirm`,
        {
          method: 'POST',
          body: {
            testEnvBaseUrl: draftBaseUrl.trim(),
            testScope: draftScope.trim(),
            surfaces: draftSurfaces,
            testPlan: envState?.testPlan || [],
            createPlanCases: true,
          },
        },
      );
      setEnvState(r.state);
      if (r.project) onProjectChange(r.project);
      else await onRefreshProject();
      setInitOpen(false);
      toast('远端测试环境配置已生效');
    } catch (e) {
      toast(`确认失败：${errMsg(e)}`, 'error');
    } finally {
      setInitBusy(false);
    }
  };

  const groups = useMemo(() => {
    const list = archiveView ? archivedCases : activeCases;
    const out: Array<{ id: string; title: string; change: ChangeOrder | null; cases: VerifyTestCase[] }> = [];
    const envCases = list.filter((c) => c.changeId === '__test_env__' || c.source === 'test_env_plan');
    if (envCases.length) {
      out.push({ id: '__test_env__', title: '测试环境多窗口计划', change: null, cases: envCases });
    }
    const used = new Set(envCases.map((c) => c.id));
    for (const chg of changes) {
      const hit = list.filter((c) => !used.has(c.id) && c.changeId === chg.id);
      if (hit.length) {
        hit.forEach((c) => used.add(c.id));
        out.push({ id: chg.id, title: `${chg.id} · ${chg.title}`, change: chg, cases: hit });
      }
    }
    const rest = list.filter((c) => !used.has(c.id));
    if (rest.length) {
      out.push({ id: '__general__', title: '独立自由回归测试库', change: null, cases: rest });
    }
    return out;
  }, [archiveView, archivedCases, activeCases, changes]);

  if (!project) {
    return (
      <div className="enlive-empty">
        <div className="enlive-empty-box">
          <header>
            <span>04 // VERIFY REMOTE TEST ENV</span>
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

  const openRemoteUrl = activeSurface
    ? (activeSurface as unknown as { remoteUrl?: string }).remoteUrl || activeSurface.externalUrl || activeSurface.url
    : '';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      {/* 顶栏 */}
      <div className="enlive-bar">
        <span className="enlive-bar-title">
          <i />
          04 验收 // 纯远端测试服受控预览
        </span>
        <span className="enlive-bar-meta">
          {surfaces.length} 个端面 · {activeCases.length} 张活跃卡 · {archivedCases.length} 已归档
        </span>
        <div className="enlive-bar-right">
          <button type="button" className="rh-btn enlive-btn-sm is-accent" onClick={() => setInitOpen(true)}>
            ⚙ 配置测试环境 / 范围
          </button>
          {activeCases.length > 0 && !archiveView && (
            <button type="button" className="rh-btn enlive-btn-sm" onClick={() => void archiveAllCases()}>
              全部归档
            </button>
          )}
          <button
            type="button"
            className={`rh-btn enlive-btn-sm ${archiveView ? 'is-solid' : ''}`}
            onClick={() => setArchiveView((v) => !v)}
          >
            {archiveView ? `进行中 (${activeCases.length})` : `历史归档 (${archivedCases.length})`}
          </button>
        </div>
      </div>

      {/* 主体：左受控测试服窗口 + 右测试卡与实时流量 */}
      <div className="enlive-verify-grid">
        {/* 左侧受控远端测试服视窗 */}
        <section className="enlive-verify-stage">
          <div className="enlive-verify-chrome">
            <select
              className="en-live-tool-select"
              style={{ maxWidth: 230, background: '#1e1c1d', color: '#f0eeea', borderColor: '#3a3837' }}
              value={activeSurface?.id || ''}
              onChange={(e) => onSelectSurfaceId(e.target.value || null)}
            >
              {!surfaces.length && <option value="">— 尚未配置测试服地址 —</option>}
              {surfaces.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label} ({s.device === 'mobile' ? 'H5' : 'WEB'})
                </option>
              ))}
            </select>

            <button
              type="button"
              className="rh-btn enlive-btn-sm"
              style={{ borderColor: '#4c4946', color: '#f0eeea' }}
              onClick={() => setDevice((d) => (d === 'desktop' ? 'mobile' : 'desktop'))}
            >
              {device === 'desktop' ? '桌面全宽' : '移动 390px'}
            </button>
            <button
              type="button"
              className="rh-btn enlive-btn-sm"
              style={{ borderColor: '#4c4946', color: '#f0eeea' }}
              onClick={() => setReloadKey((k) => k + 1)}
            >
              ↻ 刷新
            </button>
            {openRemoteUrl && (
              <a
                href={openRemoteUrl}
                target="_blank"
                rel="noreferrer"
                className="rh-btn enlive-btn-sm"
                style={{ borderColor: '#4c4946', color: '#ff7a1a', textDecoration: 'none', marginLeft: 'auto' }}
              >
                ↗ 远端原址
              </a>
            )}
          </div>

          {takeover && (
            <div className="enlive-dock-banner" style={{ borderRadius: 0, borderBottom: '1px solid var(--rh-ink)' }}>
              <span>
                <b>AI 拟人接管中</b> · {takeover.caseId} ({takeover.stepIdx}/{takeover.totalSteps}) · {takeover.label}
              </span>
              <button
                type="button"
                className="rh-btn enlive-btn-sm is-solid"
                onClick={() => abortRef.current?.abort()}
              >
                ■ 中止
              </button>
            </div>
          )}

          <div className="enlive-verify-viewport">
            {activeSurface ? (
              <iframe
                key={`${activeSurface.id}:${reloadKey}`}
                ref={iframeRef}
                title={activeSurface.label}
                src={activeSurface.url}
                className={`enlive-verify-iframe ${device === 'mobile' ? 'is-mobile' : ''}`}
              />
            ) : (
              <div className="enlive-empty-box">
                <header>
                  <span>PURE REMOTE TEST ENV</span>
                  <span>04 VERIFY</span>
                </header>
                <div>
                  <h3>尚未绑定远端测试服</h3>
                  <p>04 验收已切换为纯远端测试环境模式（无本地部署、无本地构建）。点击上方「配置测试环境 / 范围」让 DSH 分析仓库 YAML 并确认测试服 URL。</p>
                  <button type="button" className="rh-btn is-accent" onClick={() => setInitOpen(true)}>
                    打开测试环境初始化对话 →
                  </button>
                </div>
              </div>
            )}
          </div>
        </section>

        {/* 右侧测试卡 / 实时 HTTP 流量 */}
        <aside className="enlive-verify-side">
          <div className="enlive-subtabs">
            <button
              type="button"
              className="enlive-subtab"
              aria-selected={rightTab === 'cases'}
              onClick={() => setRightTab('cases')}
            >
              <b>01</b>
              <span>验收测试卡</span>
              <em>{String(archiveView ? archivedCases.length : activeCases.length).padStart(2, '0')}</em>
            </button>
            <button
              type="button"
              className="enlive-subtab"
              aria-selected={rightTab === 'traffic'}
              onClick={() => setRightTab('traffic')}
            >
              <b>02</b>
              <span>实时接口流量</span>
              <em>{String(traffic.length).padStart(2, '0')}</em>
            </button>
          </div>

          <div className="enlive-scroll" style={{ padding: 12 }}>
            {rightTab === 'cases' ? (
              groups.length === 0 ? (
                <div className="rh-card" style={{ borderStyle: 'dashed', textAlign: 'center', color: 'var(--rh-ink-3)' }}>
                  {archiveView ? '暂无已归档测试卡' : '当前无活跃测试卡 · 可在「配置测试环境 / 范围」中自然语言描述测试计划，或切到 02 拍板新建需求。'}
                </div>
              ) : (
                <div style={{ display: 'grid', gap: 14 }}>
                  {groups.map((g) => (
                    <div key={g.id} style={{ display: 'grid', gap: 8 }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: '1px solid var(--rh-ink)', paddingBottom: 5 }}>
                        <strong style={{ fontSize: 12.5 }}>{g.title}</strong>
                        {!archiveView && (
                          <button
                            type="button"
                            className="rh-btn enlive-btn-sm is-ghost"
                            onClick={() => void toggleArchive('group', g.id, true)}
                          >
                            归档整组
                          </button>
                        )}
                      </div>

                      {g.cases.map((tc) => {
                        const st = STATUS_META[statusOf(tc.status)];
                        const expanded = activeCaseId === tc.id;
                        return (
                          <article
                            key={tc.id}
                            className={`enlive-card ${runningCaseId === tc.id ? 'rh-working' : ''}`}
                            data-active={expanded ? 'true' : undefined}
                            onClick={() => onSelectCaseId(expanded ? null : tc.id)}
                          >
                            <div className="enlive-card-top">
                              <span className="enlive-badge is-ink">{tc.id}</span>
                              <span className={`enlive-badge ${st.cls}`}>{st.label}</span>
                              <span className="enlive-badge">{tc.surfaceLabel || tc.surfaceId}</span>
                            </div>
                            <div className="enlive-card-title">{tc.title}</div>
                            {tc.resultNote && (
                              <div style={{ fontSize: 12, color: 'var(--rh-ink-3)' }}>{tc.resultNote}</div>
                            )}
                            {expanded && (
                              <div style={{ display: 'grid', gap: 6, paddingTop: 6, borderTop: '1px solid var(--rh-line-2)', fontSize: 12 }}>
                                <div><b>预期：</b>{tc.expected}</div>
                                {tc.diagnosis && (
                                  <div className="rh-approval" style={{ display: 'grid', gap: 6 }}>
                                    <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', alignItems: 'center' }}>
                                      <span className={`enlive-badge ${tc.diagnosis.category === 'business_bug' || tc.diagnosis.category === 'code_bug' ? 'is-bad' : 'is-accent'}`}>
                                        {tc.diagnosis.categoryLabel}
                                      </span>
                                      {typeof tc.diagnosis.confidence === 'number' && (
                                        <span className="enlive-badge">置信度 {Math.round(tc.diagnosis.confidence * 100)}%</span>
                                      )}
                                      {tc.diagnosis.reproducible && (
                                        <span className="enlive-badge is-ink">已复现</span>
                                      )}
                                      {tc.diagnosis.packetId && (
                                        <span className="enlive-badge rh-mono">{tc.diagnosis.packetId}</span>
                                      )}
                                    </div>
                                    <div>{tc.diagnosis.summary}</div>
                                    {((tc.diagnosis.codeFindings?.length || 0) > 0 || (tc.diagnosis.envFindings?.length || 0) > 0 || (tc.diagnosis.suspectedFiles?.length || 0) > 0) && (
                                      <details style={{ fontSize: 11.5, color: 'var(--rh-ink-2)' }}>
                                        <summary style={{ cursor: 'pointer', fontWeight: 600 }}>根因证据摘要</summary>
                                        <div style={{ display: 'grid', gap: 4, paddingTop: 4 }}>
                                          {(tc.diagnosis.codeFindings || []).slice(0, 3).map((f, idx) => (
                                            <div key={`cf-${idx}`}>• 代码/断言：{f}</div>
                                          ))}
                                          {(tc.diagnosis.envFindings || []).slice(0, 3).map((f, idx) => (
                                            <div key={`ef-${idx}`}>• 环境探查：{f}</div>
                                          ))}
                                          {(tc.diagnosis.suspectedFiles || []).length > 0 && (
                                            <div className="rh-mono">• 疑似文件：{(tc.diagnosis.suspectedFiles || []).join(', ')}</div>
                                          )}
                                        </div>
                                      </details>
                                    )}
                                  </div>
                                )}
                              </div>
                            )}
                            <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }} onClick={(e) => e.stopPropagation()}>
                              {!archiveView && (
                                <button
                                  type="button"
                                  className="rh-btn enlive-btn-sm is-accent"
                                  disabled={Boolean(runningCaseId)}
                                  onClick={() => void runCase(tc)}
                                >
                                  {runningCaseId === tc.id ? '执行中…' : '▶ 拟人实测'}
                                </button>
                              )}
                              {!archiveView && tc.status !== 'passed' && tc.diagnosis?.category && CATEGORY_ACTION_META[String(tc.diagnosis.category)] && (
                                <button
                                  type="button"
                                  className={`rh-btn enlive-btn-sm ${CATEGORY_ACTION_META[String(tc.diagnosis.category)].cls}`}
                                  disabled={busyKey === `triage:${tc.id}` || Boolean(runningCaseId)}
                                  onClick={() => void executeTriage(tc, CATEGORY_ACTION_META[String(tc.diagnosis!.category)].route)}
                                >
                                  {busyKey === `triage:${tc.id}` ? '处理中…' : CATEGORY_ACTION_META[String(tc.diagnosis.category)].label}
                                </button>
                              )}
                              {tc.trace?.length ? (
                                <button type="button" className="rh-btn enlive-btn-sm" onClick={() => void replayCase(tc)}>
                                  ↻ 回放
                                </button>
                              ) : null}
                              {tc.status === 'blocker' && (
                                <button
                                  type="button"
                                  className="rh-btn enlive-btn-sm"
                                  disabled={busyKey === `diag:${tc.id}`}
                                  onClick={() => void diagnoseCase(tc)}
                                >
                                  {busyKey === `diag:${tc.id}` ? '诊断中…' : '深度诊断'}
                                </button>
                              )}
                              {tc.changeId && !tc.changeId.startsWith('__') && (
                                <button type="button" className="rh-btn enlive-btn-sm" onClick={() => onSwitchFace('03')}>
                                  回 03
                                </button>
                              )}
                              <button
                                type="button"
                                className="rh-btn enlive-btn-sm is-ghost"
                                onClick={() => void toggleArchive('case', tc.id, !tc.archived)}
                              >
                                {tc.archived ? '移回' : '归档'}
                              </button>
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  ))}
                </div>
              )
            ) : (
              <div style={{ display: 'grid', gap: 6 }}>
                {traffic.length === 0 ? (
                  <div className="xp-empty">暂无接口请求记录 — 在左侧远端测试服操作页面后自动捕获。</div>
                ) : (
                  traffic.slice(-40).reverse().map((t) => (
                    <div key={t.id} className="rh-card" style={{ padding: '7px 10px', fontSize: 11.5 }}>
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center', fontFamily: 'var(--rh-f-mono)' }}>
                        <span className={`enlive-badge ${t.status >= 400 ? 'is-bad' : 'is-ok'}`}>{t.status}</span>
                        <b>{t.method}</b>
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
                          {t.path}
                        </span>
                        <span className="rh-micro">{t.ms}ms</span>
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </aside>
      </div>

      {/* 测试环境初始化与范围确认弹窗 */}
      {initOpen && (
        <div className="enlive-modal-backdrop" onClick={() => setInitOpen(false)}>
          <div className="enlive-modal" onClick={(e) => e.stopPropagation()}>
            <div className="enlive-modal-head">
              <strong>04 TEST ENV // 纯远端测试环境配置与范围确认</strong>
              <button
                type="button"
                className="rh-btn enlive-btn-sm"
                style={{ borderColor: '#5a5754', color: 'var(--rh-paper)' }}
                onClick={() => setInitOpen(false)}
              >
                关闭
              </button>
            </div>
            <div className="enlive-modal-body">
              <div style={{ display: 'grid', gap: 6 }}>
                <span className="rh-micro">自然语言告诉 DSH 你要测试什么范围 / 哪些远端测试服页面</span>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    className="enlive-input"
                    value={initMsg}
                    onChange={(e) => setInitMsg(e.target.value)}
                    placeholder="例如：帮我测试管理端商品发布页与会员端下单链路，域名是 https://test.boriq.cn"
                    onKeyDown={(e) => { if (e.key === 'Enter') void analyzeTestEnv(); }}
                  />
                  <button type="button" className="rh-btn is-solid" disabled={initBusy} onClick={() => void analyzeTestEnv()}>
                    {initBusy ? 'DSH 分析中…' : 'DSH 分析'}
                  </button>
                </div>
              </div>

              {(envState?.conversation || []).length > 0 && (
                <div className="rh-card" style={{ maxHeight: 150, overflow: 'auto', display: 'grid', gap: 6 }}>
                  {(envState?.conversation || []).slice(-4).map((m, i) => (
                    <div key={i} style={{ fontSize: 12 }}>
                      <span className="enlive-badge" style={{ marginRight: 6 }}>{m.role === 'user' ? '你' : 'DSH'}</span>
                      <span>{m.text}</span>
                    </div>
                  ))}
                </div>
              )}

              <div style={{ display: 'grid', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <span className="rh-micro">已识别远端测试服前端 ({draftSurfaces.length})</span>
                  <button
                    type="button"
                    className="rh-btn enlive-btn-sm"
                    onClick={() =>
                      setDraftSurfaces((prev) => [
                        ...prev,
                        { id: `surf_${Date.now().toString(36)}`, label: '新端面', remoteUrl: 'https://', device: 'desktop', enabled: true },
                      ])
                    }
                  >
                    + 添加端面
                  </button>
                </div>
                {draftSurfaces.map((s, idx) => (
                  <div key={s.id || idx} style={{ display: 'grid', gridTemplateColumns: '24px 130px 1fr 90px', gap: 6, alignItems: 'center' }}>
                    <input
                      type="checkbox"
                      checked={s.enabled !== false}
                      onChange={(e) =>
                        setDraftSurfaces((prev) => prev.map((x, i) => (i === idx ? { ...x, enabled: e.target.checked } : x)))
                      }
                    />
                    <input
                      className="enlive-input"
                      value={s.label}
                      onChange={(e) =>
                        setDraftSurfaces((prev) => prev.map((x, i) => (i === idx ? { ...x, label: e.target.value } : x)))
                      }
                    />
                    <input
                      className="enlive-input rh-mono"
                      value={s.remoteUrl}
                      onChange={(e) =>
                        setDraftSurfaces((prev) => prev.map((x, i) => (i === idx ? { ...x, remoteUrl: e.target.value } : x)))
                      }
                    />
                    <select
                      className="enlive-select"
                      value={s.device}
                      onChange={(e) =>
                        setDraftSurfaces((prev) =>
                          prev.map((x, i) => (i === idx ? { ...x, device: e.target.value === 'mobile' ? 'mobile' : 'desktop' } : x)),
                        )
                      }
                    >
                      <option value="desktop">桌面</option>
                      <option value="mobile">移动</option>
                    </select>
                  </div>
                ))}
              </div>
            </div>
            <div className="enlive-modal-foot">
              <button type="button" className="rh-btn" onClick={() => setInitOpen(false)}>取消</button>
              <button type="button" className="rh-btn is-accent" disabled={initBusy} onClick={() => void confirmTestEnv()}>
                {initBusy ? '保存中…' : '确认并启用测试环境 →'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
