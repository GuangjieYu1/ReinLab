import { useCallback, useEffect, useRef, useState } from 'react';
import type { BenchProps } from '../../WorkbenchStudio';
import { NAV_EVENT, navigate } from '../../../../nav';
import { INBOX_REFRESH } from '../../../inbox/InboxHost';
import {
  autoApi,
  type AutoAdvice,
  type AutoCanvasOverlay,
  type AutoCellTransformStep,
  type AutoFlowDetail,
  type AutoFlowPatchOp,
  type AutoIncidentDetail,
  type AutoReplayDiff,
  type AutoRunSummary,
  type AutoSelectionContext,
  type AutoSentinelView,
  type AutoSysGraph,
  type AutoSysPacket,
  type AutoTemplateSlug,
  type AutoTraceRef,
  type AutoTransition,
  type SwarmAdoptMode,
  type SwarmScoutRepo,
} from '../../../../data/automation-live';
import AnatomyCanvas from './AnatomyCanvas';
import type { LodLevel } from './AnatomyNode';
import SentinelTapPopover from './SentinelTapPopover';
import ReplayDiffDrawer from './ReplayDiffDrawer';
import OnCallDock, { type ChatTurn } from './OnCallDock';
import RhineConsoleDemo from './RhineConsoleDemo';
import CockpitStage from '../cockpit/CockpitStage';
import './anatomy.css';

function nowClock() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function hasOpsCompileRejection(advice?: AutoAdvice): boolean {
  if (!advice) return false;
  if (advice.ops && advice.ops.length > 0) return false;
  return Boolean(
    advice.missing?.some(
      m =>
        m.startsWith('OPS_') ||
        m.includes('REJECTED') ||
        m.includes('INVALID'),
    ),
  );
}

function readDeepLink() {
  const sp = new URLSearchParams(window.location.search);
  return {
    run: sp.get('run') || null,
    ver: sp.get('ver') ? Number(sp.get('ver')) : null,
    focusNode: sp.get('focusNode') || null,
    entity: sp.get('entity') || null,
    incident: sp.get('incident') || null,
    lod: sp.get('lod') || null,
    panel: sp.get('panel') || null,
  };
}

export default function LiveAutomation({ chrome, dossier, reduced, onSwitchDossier }: BenchProps) {
  const dossierId = dossier?.id ?? '';
  const [flow, setFlow] = useState<AutoFlowDetail | null>(null);
  const [sysGraph, setSysGraph] = useState<AutoSysGraph | null>(null);
  const [sysPackets, setSysPackets] = useState<AutoSysPacket[]>([]);
  const [runs, setRuns] = useState<AutoRunSummary[]>([]);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [overlay, setOverlay] = useState<AutoCanvasOverlay | null>(null);
  const [incident, setIncident] = useState<AutoIncidentDetail | null>(null);
  const [replayDiff, setReplayDiff] = useState<AutoReplayDiff | null>(null);
  const [transitions, setTransitions] = useState<AutoTransition[]>([]);
  const [pinnedNodeId, setPinnedNodeId] = useState<string | null>(null);
  const [focusedNodeId, setFocusedNodeId] = useState<string | null>(null);
  const [centerSeq, setCenterSeq] = useState(0);
  const [viewingVer, setViewingVer] = useState<number | null>(null);
  const [viewingIr, setViewingIr] = useState<AutoFlowDetail['ir'] | null>(null);
  const [highlightEntity, setHighlightEntity] = useState<string | null>(null);
  const [lod, setLod] = useState<LodLevel>('L1_LINEAGE');
  const [nodeTraces, setNodeTraces] = useState<
    Record<string, { loading: boolean; items: { trace: AutoTraceRef; steps: AutoCellTransformStep[] }[] }>
  >({});
  const [deckTab, setDeckTab] = useState<'runs' | 'diff'>('runs');
  const [deckOpen, setDeckOpen] = useState(true);
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [threadId, setThreadId] = useState<string | undefined>(undefined);
  const [popover, setPopover] = useState<
    | { kind: 'sentinel'; nodeId: string; sentinel: AutoSentinelView }
    | { kind: 'tap'; nodeId: string; tapId: string }
    | null
  >(null);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busyDry, setBusyDry] = useState(false);
  const [busyLiveRun, setBusyLiveRun] = useState(false);
  const [busyReplay, setBusyReplay] = useState(false);
  const [busyPublish, setBusyPublish] = useState(false);
  const [busyChat, setBusyChat] = useState(false);
  const [busyCreate, setBusyCreate] = useState(false);
  const [busyEvalRun, setBusyEvalRun] = useState(false);
  const [busyScout, setBusyScout] = useState(false);
  const [adoptingKey, setAdoptingKey] = useState<string | null>(null);
  const [applyingTurnId, setApplyingTurnId] = useState<string | null>(null);
  const [autoAssemble, setAutoAssemble] = useState<boolean>(true);
  const [cockpitRefreshSeq, setCockpitRefreshSeq] = useState<number>(0);
  const [busyTemplate, setBusyTemplate] = useState<string | null>(null);
  const [busyIngest, setBusyIngest] = useState(false);
  const [tplMenuOpen, setTplMenuOpen] = useState(false);
  const [theme, setTheme] = useState<'obsidian' | 'parchment'>(() => {
    try {
      return window.localStorage.getItem('reinlab:auto-theme') === 'parchment' ? 'parchment' : 'obsidian';
    } catch {
      return 'obsidian';
    }
  });
  const [consoleDemo, setConsoleDemo] = useState<boolean>(() => {
    try {
      return new URLSearchParams(window.location.search).get('demo') === 'console';
    } catch {
      return false;
    }
  });
  const [viewMode, setViewMode] = useState<'cockpit' | 'anatomy'>(() => {
    try {
      return new URLSearchParams(window.location.search).get('view') === 'anatomy' ? 'anatomy' : 'cockpit';
    } catch {
      return 'cockpit';
    }
  });
  const toggleTheme = (next: 'obsidian' | 'parchment') => {
    setTheme(next);
    try { window.localStorage.setItem('reinlab:auto-theme', next); } catch { /* ignore */ }
  };
  const [sysCursor, setSysCursor] = useState<string | undefined>(undefined);
  const [deepLinkTick, setDeepLinkTick] = useState(0);
  const abortRef = useRef<AbortController | null>(null);

  // Esc 取消单节点钉选 L2（§6）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (popover) setPopover(null);
        else if (pinnedNodeId) setPinnedNodeId(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [popover, pinnedNodeId]);

  useEffect(() => {
    const onNav = () => {
      setDeepLinkTick(n => n + 1);
      try {
        const sp = new URLSearchParams(window.location.search);
        setConsoleDemo(sp.get('demo') === 'console');
        setViewMode(sp.get('view') === 'anatomy' ? 'anatomy' : 'cockpit');
      } catch {
        /* ignore */
      }
    };
    window.addEventListener(NAV_EVENT, onNav);
    window.addEventListener('popstate', onNav);
    return () => {
      window.removeEventListener(NAV_EVENT, onNav);
      window.removeEventListener('popstate', onNav);
    };
  }, []);

  const pushSystemTurn = useCallback((text: string) => {
    setTurns(list => [...list, { id: `sys-${Date.now()}-${Math.random()}`, role: 'system', text, at: nowClock() }]);
  }, []);

  const loadRunOverlay = useCallback(async (id: string, runId: string) => {
    try {
      const detail = await autoApi.getRun(id, runId);
      setActiveRunId(runId);
      setOverlay(detail.overlay ?? null);
      setNodeTraces({});
    } catch (e) {
      setError(e instanceof Error ? e.message : '读取运行切面失败');
    }
  }, []);

  // 主加载：打开档案 + 解析站内信深链（版本锁定！）
  const refreshFlow = useCallback(async (targetId: string) => {
    if (!targetId) return;
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setLoading(true);
    setError('');
    setSysGraph(null);
    setSysPackets([]);
    setIncident(null);
    setViewingVer(null);
    setViewingIr(null);
    setNodeTraces({});

    const dl = readDeepLink();
    try {
      // 1. 先加载当前档案的可写草稿元信息（不要把 ?ver=1 当成 SYS-000 只读！）
      let detail: AutoFlowDetail;
      try {
        detail = await autoApi.getFlow(targetId);
      } catch {
        await autoApi.createFlow({ existingDossierId: targetId });
        detail = await autoApi.getFlow(targetId);
      }
      if (ac.signal.aborted) return;
      setFlow(detail);

      // SYS-000 只读系统脉络模式
      if (detail.kind === 'system' || detail.slug === 'sys-000' || detail.readonly) {
        try {
          const topo = await autoApi.getSystemTopology({ windowSec: 900 });
          if (ac.signal.aborted) return;
          setSysGraph(topo.graph);
          setOverlay(topo.overlay);
          if (topo.overlay?.mode === 'live_sys_topology') setSysCursor(topo.overlay.cursor);
        } catch (e) {
          setError(e instanceof Error ? e.message : '全平台脉络暂时不可用');
        }
        setLoading(false);
        return;
      }

      // 2. 拉运行时间轴
      const runPage = await autoApi.listRuns(targetId, { limit: 30 }).catch(() => ({ items: [], nextCursor: null }));
      if (ac.signal.aborted) return;
      setRuns(runPage.items);

      // 3. 若带站内信深链，严格按 incident + ver + run + focusNode + entity 加载历史不可变 IR，同时保留草稿可调参/回放/发布（§4.1）
      if (dl.incident && dl.run && dl.ver && dl.focusNode && dl.entity) {
        try {
          const inc = await autoApi.getIncident(targetId, dl.incident, {
            run: dl.run,
            ver: dl.ver,
            focusNode: dl.focusNode,
            entity: dl.entity,
          });
          if (ac.signal.aborted) return;
          setIncident(inc);
          setViewingVer(dl.ver);
          setViewingIr(inc.ir);
          setActiveRunId(dl.run);
          setOverlay(inc.overlay ?? null);
          setFocusedNodeId(dl.focusNode);
          setPinnedNodeId(dl.focusNode);
          setCenterSeq(n => n + 1);
          setHighlightEntity(dl.entity);
          setLoading(false);
          return;
        } catch (e) {
          setError(e instanceof Error ? e.message : '深链版本或现场校验未通过');
        }
      }

      // 4. 否则加载最近一次运行（优先异常或最新实跑/基准跑）
      const pick = runPage.items.find(r => (r.alertCount ?? 0) > 0) ?? runPage.items[0];
      if (pick) {
        const rd = await autoApi.getRun(targetId, pick.runId).catch(() => null);
        if (!ac.signal.aborted && rd) {
          setActiveRunId(pick.runId);
          setOverlay(rd.overlay ?? null);
        }
      } else {
        setActiveRunId(null);
        setOverlay(null);
      }
    } catch (e) {
      if (!ac.signal.aborted) setError(e instanceof Error ? e.message : '加载自动化档案失败');
    } finally {
      if (!ac.signal.aborted) setLoading(false);
    }
  }, [dossier?.title]);

  useEffect(() => {
    setTurns([]);
    setThreadId(undefined);
    setReplayDiff(null);
    setTransitions([]);
    setApplyingTurnId(null);
    setCockpitRefreshSeq(0);
    void refreshFlow(dossierId);
    return () => abortRef.current?.abort();
  }, [dossierId, deepLinkTick, refreshFlow]);

  // SYS-000 活体脉冲每 5 秒增量刷新（仅可见时轮询）
  useEffect(() => {
    if (!sysGraph) return;
    let alive = true;
    const t = window.setInterval(() => {
      if (document.hidden || !alive) return;
      void autoApi
        .getSystemTopology({ since: sysCursor, windowSec: 900 })
        .then((topo) => {
          if (!alive) return;
          setSysGraph(topo.graph);
          setOverlay(topo.overlay);
          if (topo.overlay?.mode === 'live_sys_topology') setSysCursor(topo.overlay.cursor);
        })
        .catch(() => {});
    }, 5000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [sysGraph, sysCursor]);

  // L2 示波器懒加载步级真实数值（单节点钉选或全局 L2 时）
  const fetchTracesForNode = useCallback(
    async (nodeId: string, entity?: string | null) => {
      if (!dossierId || !activeRunId || !nodeId) return;
      setNodeTraces(prev => ({ ...prev, [nodeId]: { loading: true, items: prev[nodeId]?.items ?? [] } }));
      try {
        const page = await autoApi.getNodeTraces(dossierId, activeRunId, nodeId, entity ? { entityKey: entity } : undefined);
        setNodeTraces(prev => ({ ...prev, [nodeId]: { loading: false, items: page.items ?? [] } }));
      } catch {
        setNodeTraces(prev => ({ ...prev, [nodeId]: { loading: false, items: [] } }));
      }
    },
    [dossierId, activeRunId],
  );

  useEffect(() => {
    if (!activeRunId || !flow) return;
    if (pinnedNodeId) {
      void fetchTracesForNode(pinnedNodeId, highlightEntity);
    } else if (lod === 'L2_OSCILLOSCOPE') {
      for (const n of flow.ir.nodes.slice(0, 8)) {
        if (!nodeTraces[n.id]) void fetchTracesForNode(n.id, highlightEntity);
      }
    }
  }, [pinnedNodeId, lod, activeRunId, highlightEntity, flow, fetchTracesForNode]);

  // 动作：一键安装模板
  const handleEnsureTemplate = async (slug: AutoTemplateSlug) => {
    setTplMenuOpen(false);
    setBusyTemplate(slug);
    setError('');
    try {
      const res = await autoApi.ensureTemplate(slug);
      let targetDossierId = 'dossierId' in res ? res.dossierId : undefined;
      if ('jobId' in res && res.jobId) {
        const done = await autoApi.pollJob(res.jobId);
        if (done.state === 'failed') {
          throw new Error(done.issues?.[0]?.message ?? '模板初始化失败');
        }
        targetDossierId = done.result?.dossierId ?? done.dossierId ?? targetDossierId;
      }
      window.dispatchEvent(new Event(INBOX_REFRESH));
      if (targetDossierId && targetDossierId !== dossierId && onSwitchDossier) {
        onSwitchDossier(targetDossierId);
      } else if (targetDossierId) {
        await refreshFlow(targetDossierId);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : '模板初始化未完成');
    } finally {
      setBusyTemplate(null);
    }
  };

  // 动作：进入 SYS-000 只读全平台脉络
  const handleOpenSystemTopology = async () => {
    setTplMenuOpen(false);
    setBusyTemplate('sys-000');
    setError('');
    try {
      const { dossierId: sysId } = await autoApi.ensureSystemTopology();
      if (sysId && sysId !== dossierId && onSwitchDossier) onSwitchDossier(sysId);
      else await refreshFlow(sysId);
    } catch (e) {
      setError(e instanceof Error ? e.message : '全平台脉络暂未就绪');
    } finally {
      setBusyTemplate(null);
    }
  };

  // 动作：应用语义补丁（保证布局稳定不跳动）
  const applyOps = async (ops: AutoFlowPatchOp[], label?: string) => {
    if (!flow || flow.readonly) return;
    setError('');
    const latest = await autoApi.getFlow(flow.dossierId);
    const res = await autoApi.applyPatch(flow.dossierId, {
      baseVersion: latest.baseVersion,
      expectedRev: latest.rev,
      ops,
    });
    const refreshed = await autoApi.getFlow(flow.dossierId);
    setFlow(refreshed);
    setViewingVer(null);
    setViewingIr(null);
    setReplayDiff(null);
    setTransitions([]);
    if (label) pushSystemTurn(`${label}（已生成草稿 rev ${res.rev}，节点布局保持锁定）。`);
  };

  // 动作：沙箱试跑（Dry-run）
  const handleDryRun = async () => {
    if (!flow || flow.readonly || busyDry) return;
    setBusyDry(true);
    setError('');
    try {
      const job = await autoApi.startRun(flow.dossierId, {
        mode: 'dry_run',
        rev: flow.rev,
        ...(activeRunId ? { sampleRunId: activeRunId } : {}),
        limit: 200,
      });
      const done = await autoApi.pollJob(job.jobId);
      if (done.state === 'failed') {
        throw new Error(done.issues?.[0]?.message ?? '试跑失败');
      }
      const rid = done.runId ?? done.result?.runId;
      const runPage = await autoApi.listRuns(flow.dossierId, { limit: 30 }).catch(() => ({ items: [], nextCursor: null }));
      setRuns(runPage.items);
      if (rid) await loadRunOverlay(flow.dossierId, rid);
    } catch (e) {
      setError(e instanceof Error ? e.message : '沙箱试跑失败');
    } finally {
      setBusyDry(false);
    }
  };

  // 动作：立即实跑（拉取真实 OpenSky / HN+arXiv / 运营表数据）
  const handleLiveRun = async () => {
    if (!flow || flow.readonly || !flow.activeVersion || busyLiveRun) return;
    setBusyLiveRun(true);
    setError('');
    try {
      const job = await autoApi.startRun(flow.dossierId, { mode: 'live', version: flow.activeVersion });
      const done = await autoApi.pollJob(job.jobId);
      if (done.state === 'failed') {
        throw new Error(done.issues?.[0]?.message ?? '实跑未完成');
      }
      const rid = done.runId ?? done.result?.runId;
      window.dispatchEvent(new Event(INBOX_REFRESH));
      const runPage = await autoApi.listRuns(flow.dossierId, { limit: 30 }).catch(() => ({ items: [], nextCursor: null }));
      setRuns(runPage.items);
      if (rid) await loadRunOverlay(flow.dossierId, rid);
      pushSystemTurn(`已触发一次正式实跑（v${flow.activeVersion}），切面已更新为最新真实运行快照。`);
    } catch (e) {
      setError(e instanceof Error ? e.message : '实跑失败');
    } finally {
      setBusyLiveRun(false);
    }
  };

  // 动作：历史回放对比（Shadow Replay Diff & Release Gate）
  const handleReplay = async () => {
    if (!flow || flow.readonly || busyReplay) return;
    setBusyReplay(true);
    setError('');
    try {
      const latest = await autoApi.getFlow(flow.dossierId);
      setFlow(latest);
      const job = await autoApi.startReplay(flow.dossierId, {
        rev: latest.rev,
        baseVersion: latest.activeVersion,
        ...(incident
          ? {
              target: {
                runId: incident.report.runId,
                ruleId: incident.report.ruleId,
                entityKey: incident.report.entityKey,
              },
            }
          : {}),
      });
      const done = await autoApi.pollJob(job.jobId);
      if (done.state === 'failed') throw new Error(done.issues?.[0]?.message ?? '回放任务失败');
      const diffId = done.diffId ?? done.result?.diffId;
      if (!diffId) throw new Error('回放未返回 diffId');
      const rep = await autoApi.getReplay(flow.dossierId, diffId, incident?.report.runId ?? activeRunId ?? undefined);
      setReplayDiff(rep.summary);
      if (rep.overlay) setOverlay(rep.overlay);
      const ent = await autoApi.getReplayEntities(flow.dossierId, diffId).catch(() => ({ items: [], nextCursor: null }));
      setTransitions(ent.items);
      setDeckTab('diff');
      setDeckOpen(true);
      const g = rep.summary.releaseGate;
      pushSystemTurn(
        g.status === 'PASS'
          ? `历史回放通过（PASS）：共重放 ${rep.summary.runCount} 次冻结运行，Golden TP ${g.goldenTpTotal}/${g.goldenTpTotal} 全部保留，可安全发布新版本。`
          : `历史回放门禁阻断（${g.status}）：Golden TP 漏报 ${g.goldenTpMissed}/${g.goldenTpTotal}${g.missing.length ? `；缺失：${g.missing.join('、')}` : ''}。发布已锁定，请调整规则。`,
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : '历史回放失败');
    } finally {
      setBusyReplay(false);
    }
  };

  // 动作：发布新版本（严格由服务端校验 Release Gate PASS）
  const handlePublish = async () => {
    if (!flow || !replayDiff || busyPublish) return;
    setBusyPublish(true);
    setError('');
    try {
      const res = await autoApi.publish(flow.dossierId, {
        rev: flow.rev,
        baseVersion: flow.activeVersion,
        diffId: replayDiff.diffId,
        draftHash: flow.hash,
      });
      const refreshed = await autoApi.getFlow(flow.dossierId);
      setFlow(refreshed);
      pushSystemTurn(`已发布正式版本 v${res.flowVersion}（哈希 ${res.hash.slice(0, 10)}），线上运行与脚本触发将按新版本执行。`);
    } catch (e) {
      setError(e instanceof Error ? e.message : '发布被门禁阻断');
    } finally {
      setBusyPublish(false);
    }
  };

  // 动作：1-click 创建全新 0 节点自然语言操控台档案
  const handleCreateNewFlow = async () => {
    if (busyCreate) return;
    setBusyCreate(true);
    setError('');
    try {
      const created = await autoApi.createFlow('新建自动化操控台');
      if (created.dossierId && onSwitchDossier) {
        onSwitchDossier(created.dossierId);
      } else if (created.dossierId) {
        await refreshFlow(created.dossierId);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : '新建自动化操控台失败');
    } finally {
      setBusyCreate(false);
    }
  };

  // 动作：统一双轨装配提案（FlowIR 语义补丁 + 私有种子表 + 蓝图重编译/视觉覆盖 + 操控台热刷新）
  const applyChatProposal = async (turnId: string, advice: AutoAdvice, isAuto = false) => {
    if (!flow || flow.readonly) return;
    if (hasOpsCompileRejection(advice)) {
      setTurns(list =>
        list.map(t =>
          t.id === turnId
            ? {
                ...t,
                applied: false,
                autoApplied: false,
                applyError: '管道编译未通过，请点重试',
              }
            : t,
        ),
      );
      return;
    }
    setApplyingTurnId(turnId);
    setError('');
    try {
      let currentFlow = flow;
      if (advice.ops && advice.ops.length > 0) {
        const latest = await autoApi.getFlow(flow.dossierId);
        await autoApi.applyPatch(flow.dossierId, {
          baseVersion: latest.baseVersion,
          expectedRev: latest.rev,
          ops: advice.ops,
        });
        currentFlow = await autoApi.getFlow(flow.dossierId);
        setFlow(currentFlow);
        setViewingVer(null);
        setViewingIr(null);
        setReplayDiff(null);
        setTransitions([]);
      }

      if (currentFlow.ir.nodes.length === 0) {
        setTurns(list =>
          list.map(t =>
            t.id === turnId
              ? {
                  ...t,
                  applied: false,
                  autoApplied: false,
                  applyError: '当前草稿尚无可执行管道节点，请先生成节点或点重试',
                }
              : t,
          ),
        );
        return;
      }

      if (advice.seedDataset && advice.seedDataset.rows && advice.seedDataset.rows.length > 0) {
        await autoApi.seedCockpitTable(currentFlow.dossierId, advice.seedDataset);
      }

      const bp = advice.blueprintPatch;
      await autoApi.compileCockpit(currentFlow.dossierId, {
        forceRecompile: true,
        ...(bp?.archetype ? { preferTheme: bp.archetype } : {}),
        ...(bp?.polarity ? { polarity: bp.polarity } : {}),
        ...(bp?.accentMood ? { accentMood: bp.accentMood } : {}),
        ...(bp?.density ? { density: bp.density } : {}),
        ...(bp?.motion ? { motion: bp.motion } : {}),
      });

      if (bp) {
        const themePatch =
          bp.archetype || bp.polarity || bp.accentMood || bp.density || bp.motion
            ? {
                ...(bp.archetype ? { archetype: bp.archetype } : {}),
                ...(bp.polarity ? { polarity: bp.polarity } : {}),
                ...(bp.accentMood ? { accentMood: bp.accentMood } : {}),
                ...(bp.density ? { density: bp.density } : {}),
                ...(bp.motion ? { motion: bp.motion } : {}),
              }
            : undefined;

        await autoApi.patchCockpitBlueprint(currentFlow.dossierId, {
          ...(bp.title ? { title: bp.title } : {}),
          ...(bp.subtitle ? { subtitle: bp.subtitle } : {}),
          ...(themePatch ? { theme: themePatch } : {}),
          ...(bp.centerpieceKind ? { centerpieceKind: bp.centerpieceKind } : {}),
          ...(bp.dockKinds && bp.dockKinds.length > 0 ? { dockKinds: bp.dockKinds } : {}),
        });
      }

      setTurns(list =>
        list.map(t =>
          t.id === turnId
            ? { ...t, applied: true, autoApplied: isAuto, applyError: undefined }
            : t,
        ),
      );
      setCockpitRefreshSeq(n => n + 1);
    } catch (e) {
      const msg = e instanceof Error ? e.message : '自动装配提案失败';
      setError(msg);
      setTurns(list =>
        list.map(t => (t.id === turnId ? { ...t, applyError: msg } : t)),
      );
    } finally {
      setApplyingTurnId(null);
    }
  };

  // 动作：与右侧 DSH 对话建流 / 复盘调参（支持画布选区上下文 selectionContext）
  const handleChat = async (message: string, selectionContext?: AutoSelectionContext) => {
    if (!flow || flow.readonly || busyChat) return;
    setBusyChat(true);
    setError('');
    setTurns(list => [
      ...list,
      {
        id: `u-${Date.now()}`,
        role: 'user',
        text: message,
        selectionSummary: selectionContext?.summary,
        at: nowClock(),
      },
    ]);
    try {
      const latest = await autoApi.getFlow(flow.dossierId);
      setFlow(latest);
      const job = await autoApi.chat(flow.dossierId, {
        threadId,
        message,
        rev: latest.rev,
        ...(incident ? { incidentId: incident.report.incidentId } : {}),
        ...(activeRunId ? { runId: activeRunId } : {}),
        ...(selectionContext && selectionContext.nodeIds.length > 0 ? { selectionContext } : {}),
      });
      const done = await autoApi.pollJob(job.jobId, { maxWaitMs: 140_000 });
      if (done.state === 'failed') throw new Error(done.issues?.[0]?.message ?? 'DSH 对话失败');
      const r = done.result ?? {};
      if (r.threadId) setThreadId(r.threadId);
      const advice = r.advice as AutoAdvice | undefined;
      const text =
        advice?.reply ||
        advice?.summary ||
        (advice?.claims?.length ? advice.claims.map((c: { text: string }) => c.text).join('\n') : null) ||
        '已收到编排结果，请查看下方管道与蓝图提案。';
      const turnId = `a-${Date.now()}`;
      setTurns(list => [
        ...list,
        { id: turnId, role: 'assistant', text, advice, sourceMessage: message, at: nowClock() },
      ]);

      const compileRejected = hasOpsCompileRejection(advice);
      const hasExecutableOps = Boolean(advice?.ops && advice.ops.length > 0);
      const hasPostNodeArtifacts = Boolean(
        advice?.blueprintPatch ||
          (advice?.seedDataset && advice.seedDataset.rows.length > 0),
      );
      const canAssemble =
        !compileRejected &&
        (hasExecutableOps || (latest.ir.nodes.length > 0 && hasPostNodeArtifacts));
      const shouldAutoAssemble = !incident && autoAssemble && canAssemble;
      if (shouldAutoAssemble && advice) {
        await applyChatProposal(turnId, advice, true);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'DSH 暂时不可用，仍可手动调参与回放';
      setError(msg);
      pushSystemTurn(msg);
    } finally {
      setBusyChat(false);
    }
  };

  // 动作：实跑多模型串行评测（Model A -> 切换停顿 -> Model B -> 切换停顿 -> Model C）
  const handleRunModelEval = async () => {
    if (!flow || flow.readonly || busyEvalRun) return;
    setBusyEvalRun(true);
    setError('');
    try {
      const res = await autoApi.runModelEval(flow.dossierId, { caseLimit: 4 });
      const seqLabel = res.revision ?? res.runSeq ?? 1;
      const summaryLines = res.modelSummary
        .map(m => `${m.slot}: ${Math.round(m.passRate * 100)}% (${m.passed}/${m.passed + m.failed}, 均分 ${m.avgScore.toFixed(1)}, ${Math.round(m.avgLatencyMs)}ms)`)
        .join('；');
      pushSystemTurn(
        `实跑串行评测 #${seqLabel} 完成：共 ${res.totalCases} 项评测，通过 ${res.passedCount} / 失败 ${res.failedCount}（总通过率 ${Math.round(res.passRate * 100)}%）。${summaryLines}`,
      );
      setCockpitRefreshSeq(n => n + 1);
    } catch (e) {
      const msg = e instanceof Error ? e.message : '实跑串行评测失败';
      setError(msg);
      pushSystemTurn(msg);
    } finally {
      setBusyEvalRun(false);
    }
  };

  // 动作：AUTO <-> 群研（SWARM）GitHub 开源找仓 / 派发 Swarm v2 深度调研
  const handleScoutRepos = async (query: string, mode: 'fast_github' | 'full_swarm') => {
    if (!flow || flow.readonly || busyScout) return;
    setBusyScout(true);
    setError('');
    setTurns(list => [
      ...list,
      {
        id: `u-scout-${Date.now()}`,
        role: 'user',
        text: mode === 'full_swarm' ? `派群研深度调研（Swarm v2）：${query}` : `极速检索 GitHub 开源方案：${query}`,
        at: nowClock(),
      },
    ]);
    try {
      const res = await autoApi.scoutSwarmRepos(flow.dossierId, { query, mode });
      const text =
        res.mode === 'fast_github'
          ? res.summary || `已为你从 GitHub 实时筛选 ${res.repos.length} 个高相关开源仓库，请选择三档吸收方式之一装配到左侧操控台：`
          : res.message || `已创建群研 Swarm v2 深度调研任务（${res.delegationId}）。`;
      setTurns(list => [
        ...list,
        {
          id: `a-scout-${Date.now()}`,
          role: 'assistant',
          text,
          scoutResult: res,
          scoutQuery: query,
          at: nowClock(),
        },
      ]);
    } catch (e) {
      const msg = e instanceof Error ? e.message : '检索开源方案失败';
      setError(msg);
      pushSystemTurn(msg);
    } finally {
      setBusyScout(false);
    }
  };

  // 动作：按三档之一吸收选中的 GitHub 开源仓库并自动装配为 60fps 实时操控台
  const handleAdoptRepo = async (
    repo: SwarmScoutRepo,
    adoptMode: SwarmAdoptMode,
    userGoal: string,
  ) => {
    if (!flow || flow.readonly || adoptingKey) return;
    const key = `${repo.fullName}:${adoptMode}`;
    setAdoptingKey(key);
    setError('');
    try {
      const res = await autoApi.adoptSwarmRepo(flow.dossierId, {
        repoFullName: repo.fullName,
        repoUrl: repo.url,
        architectureSummary: repo.architectureSummary,
        coreFiles: repo.coreFiles,
        adoptMode,
        userGoal,
      });
      const turnId = `a-adopt-${Date.now()}`;
      const text =
        res.advice.reply ||
        res.advice.summary ||
        `已按 ${adoptMode} 方式吸收 ${repo.fullName} 并生成可执行操控台方案。`;
      setTurns(list => [
        ...list,
        {
          id: turnId,
          role: 'assistant',
          text,
          advice: res.advice,
          ...(res.scriptPreview
            ? {
                scriptPreview: {
                  repoFullName: res.repoFullName,
                  programHash: res.programHash,
                  code: res.scriptPreview,
                },
              }
            : {}),
          at: nowClock(),
        },
      ]);
      await applyChatProposal(turnId, res.advice, true);
    } catch (e) {
      const msg = e instanceof Error ? e.message : '吸收开源仓库方案失败';
      setError(msg);
      pushSystemTurn(msg);
    } finally {
      setAdoptingKey(null);
    }
  };

  // 动作：模拟外部脚本连续推送 2 条越界航班观测触发新预警
  const handleQuickIngest = async () => {
    if (!flow || busyIngest) return;
    setBusyIngest(true);
    setError('');
    try {
      const now = Date.now();
      const flightNo = `MU98${String(now).slice(-2)}`;
      const flightDate = new Date(now).toISOString().slice(0, 10);
      const route = 'PVG-SZX';
      const entityKey = `${flightDate}|${route}|${flightNo}`;
      const baseBatch = `script-${now}`;
      // 第一次越界 → PENDING，第二次越界（5 分钟后）→ 2-of-3 触发 FIRING 并产生新站内信未读！
      const r1 = await autoApi.ingest(flow.dossierId, {
        batchId: `${baseBatch}-1`,
        records: [
          {
            sourceKey: `${baseBatch}-obs-1`,
            revision: 1,
            eventTime: new Date(now - 5 * 60_000).toISOString(),
            entityKey,
            metric: 'depart_delay_min',
            value: 78,
            unit: 'min',
            route,
            flightDate,
            flightNo,
            leadMinutes: 75,
            rawEvidence: `ops-feed://${flightDate}/${flightNo}/t1`,
          },
        ],
      });
      if (r1.jobId) await autoApi.pollJob(r1.jobId);
      const r2 = await autoApi.ingest(flow.dossierId, {
        batchId: `${baseBatch}-2`,
        records: [
          {
            sourceKey: `${baseBatch}-obs-2`,
            revision: 1,
            eventTime: new Date(now).toISOString(),
            entityKey,
            metric: 'depart_delay_min',
            value: 82,
            unit: 'min',
            route,
            flightDate,
            flightNo,
            leadMinutes: 70,
            rawEvidence: `ops-feed://${flightDate}/${flightNo}/t2`,
          },
        ],
      });
      if (r2.jobId) await autoApi.pollJob(r2.jobId);
      window.dispatchEvent(new Event(INBOX_REFRESH));
      const runPage = await autoApi.listRuns(flow.dossierId, { limit: 30 }).catch(() => ({ items: [], nextCursor: null }));
      setRuns(runPage.items);
      if (runPage.items[0]) await loadRunOverlay(flow.dossierId, runPage.items[0].runId);
      pushSystemTurn(`外部脚本已推送新实体 ${entityKey} 连续两条越界观测（78 / 82 min）：第 1 点 PENDING，第 2 点 2-of-3 触发 FIRING，站内信收件箱已新增未读风险预警！`);
    } catch (e) {
      setError(e instanceof Error ? e.message : '脚本推送触发失败');
    } finally {
      setBusyIngest(false);
    }
  };

  const isSystemFlow = Boolean(flow?.kind === 'system' || flow?.slug === 'sys-000' || flow?.readonly);
  const displayIr = viewingIr ?? flow?.ir ?? null;
  const isAviation =
    flow?.slug === 'aviation-risk' ||
    Boolean(flow?.ir.nodes.some(n => n.kind === 'rule_eval' && n.config?.ruleId === 'delayRisk'));
  const isEmptyDraft = Boolean(!loading && flow && !sysGraph && flow.ir.nodes.length === 0);
  const hasDraftDelta = Boolean(flow && (flow.activeVersion === null || flow.rev > flow.activeVersion));
  const canPublish = Boolean(
    flow &&
    !isSystemFlow &&
    hasDraftDelta &&
    replayDiff &&
    replayDiff.releaseGate.status === 'PASS',
  );
  const activeTap =
    popover?.kind === 'tap' ? flow?.ir.taps.find(t => t.id === popover.tapId) ?? null : null;

  if (consoleDemo) {
    return (
      <RhineConsoleDemo
        chrome={chrome}
        reduced={reduced}
        onExitDemo={() => setConsoleDemo(false)}
      />
    );
  }

  const onCallDockProps = {
    readonly: isSystemFlow,
    dossierTitle: flow?.title ?? dossier?.title ?? '自动化引擎',
    nodeCount: flow?.ir.nodes.length ?? 0,
    incident,
    turns,
    chatBusy: busyChat,
    replayBusy: busyReplay,
    publishBusy: busyPublish,
    replayDiff,
    canPublish,
    autoAssemble: incident ? false : autoAssemble,
    applyingTurnId,
    scoutBusy: busyScout,
    adoptingKey,
    onToggleAutoAssemble: incident ? undefined : setAutoAssemble,
    isAviation,
    ingestBusy: busyIngest,
    onQuickIngest: handleQuickIngest,
    onSend: handleChat,
    onScoutRepos: handleScoutRepos,
    onAdoptRepo: handleAdoptRepo,
    onApplyOps: async (turnId: string, ops: AutoFlowPatchOp[]) => {
      await applyOps(ops, '已应用 DSH 补丁提案');
      setTurns(list => list.map(t => (t.id === turnId ? { ...t, applied: true } : t)));
      setCockpitRefreshSeq(n => n + 1);
    },
    onApplyProposal: async (turnId: string, advice: AutoAdvice) => {
      await applyChatProposal(turnId, advice, false);
    },
    onRunReplay: handleReplay,
    onPublish: handlePublish,
    onLabelIncident:
      incident && flow
        ? async (label: 'fp' | 'golden_tp', reason: string) => {
            await autoApi.addLabel(flow.dossierId, {
              runId: incident.report.runId,
              ruleId: incident.report.ruleId,
              entityKey: incident.report.entityKey,
              label,
              reason,
              expectedRevision: 0,
            });
            pushSystemTurn(`已将实体 ${incident.report.entityKey} 标注为 ${label === 'fp' ? '误报 (FP)' : '真实风险 (Golden TP)'}，后续回放门禁将纳入此事实。`);
          }
        : undefined,
  };

  if (viewMode === 'cockpit' && !loading && flow && flow.dossierId === dossierId && !isSystemFlow && !sysGraph) {
    return (
      <CockpitStage
        chrome={chrome}
        dossierId={flow.dossierId}
        flow={flow}
        activeRunId={activeRunId}
        cockpitRefreshSeq={cockpitRefreshSeq}
        reduced={reduced}
        busyTemplate={busyTemplate}
        busyLiveRun={busyLiveRun}
        busyEvalRun={busyEvalRun}
        busyCreate={busyCreate}
        onCreateNewFlow={handleCreateNewFlow}
        onEnsureTemplate={handleEnsureTemplate}
        onLiveRun={handleLiveRun}
        onRunModelEval={handleRunModelEval}
        onOpenLegacyAnatomy={() => setViewMode('anatomy')}
        onOpenConsoleDemo={() => setConsoleDemo(true)}
        onCallDockProps={onCallDockProps}
        initialOpenAi={Boolean(incident || isEmptyDraft)}
      />
    );
  }

  return (
    <div
      className="an-shell rh"
      data-bench="AUTO"
      data-auto-theme={theme}
      data-motion={reduced ? 'reduce' : undefined}
    >
      {/* 顶栏：一体遥测指挥带 */}
      <header className="an-topbar" data-wb-bar>
        <div className="an-brand">
          {chrome.back}
          {chrome.logo}
          <div className="an-brand-code">
            <b>AUTO</b>
            <small>ANATOMY · TELEMETRY</small>
          </div>
        </div>
        <div className="an-chrome-slot">{chrome.file}</div>

        <div className="an-meta-strip">
          <span className="an-ver-pill" data-readonly={isSystemFlow || undefined}>
            <i className="an-live-dot" />
            {isSystemFlow
              ? 'SYS-000 只读透视'
              : viewingVer !== null
                ? `历史现场 v${viewingVer} · rev ${flow?.rev ?? 1}`
                : flow?.activeVersion
                  ? `v${flow.activeVersion} · rev ${flow.rev}`
                  : flow
                    ? `草稿 rev ${flow.rev}`
                    : '读取中…'}
          </span>
          <span className="an-meta-info">
            {sysGraph
              ? `${sysGraph.nodes.length} 节点 · ${sysGraph.edges.length} 管道`
              : flow
                ? `${flow.ir.nodes.length} 节点 · ${flow.ir.edges.length} 管道${(flow.ir.taps ?? []).length > 0 ? ` · ${(flow.ir.taps ?? []).length} 旁路` : ''}`
                : ''}
          </span>
        </div>

        <div className="an-top-actions">
          {!isSystemFlow && !isEmptyDraft && (
            <button
              type="button"
              className="an-btn is-accent"
              onClick={() => setViewMode('cockpit')}
              title="返回游戏引擎级实时运行驾驶舱"
            >
              驾驶舱视图
            </button>
          )}
          <button
            type="button"
            className="an-btn"
            onClick={() => setConsoleDemo(true)}
            title="打开莱茵生命二维蛇形管道操作台 Demo（带看板与节点自动弹图）"
          >
            操作台 Demo
          </button>
          {/* 主题一键切换（暗房遥测 / 精密制图） */}
          <div className="an-theme-seg" role="group" aria-label="界面材质主题">
            <button type="button" aria-pressed={theme === 'obsidian'} onClick={() => toggleTheme('obsidian')} title="黑曜石暗房遥测（MEDUSA / Kalman 风格）">暗房</button>
            <button type="button" aria-pressed={theme === 'parchment'} onClick={() => toggleTheme('parchment')} title="精密制图暖白（Cromma 风格）">制图</button>
          </div>
          {!isSystemFlow && (
            <>
              {flow?.activeVersion && (
                <button type="button" className="an-btn is-accent" disabled={!flow || busyLiveRun || isEmptyDraft} onClick={() => void handleLiveRun()}>
                  {busyLiveRun ? '拉取实跑…' : '立即实跑'}
                </button>
              )}
              <button type="button" className="an-btn" disabled={!flow || busyDry || isEmptyDraft} onClick={() => void handleDryRun()}>
                {busyDry ? '试跑中…' : '沙箱试跑'}
              </button>
              <button type="button" className="an-btn" disabled={!flow || busyReplay || isEmptyDraft} onClick={() => void handleReplay()}>
                {busyReplay ? '回放中…' : '回放对比'}
              </button>
              <button
                type="button"
                className="an-btn is-primary"
                disabled={!canPublish || busyPublish}
                title={
                  !hasDraftDelta
                    ? '草稿与已发布版本一致，先调参生成新草稿后再发布'
                    : !replayDiff
                      ? '先跑一次历史回放对比通过门禁后才可发布'
                      : replayDiff.releaseGate.status !== 'PASS'
                        ? `门禁阻断：${replayDiff.releaseGate.status}`
                        : '发布为正式版本'
                }
                onClick={() => void handlePublish()}
              >
                {busyPublish ? '发布中…' : '发布版本'}
              </button>
            </>
          )}
          <div className="an-tpl-drop">
            <button
              type="button"
              className="an-btn is-ghost"
              disabled={busyTemplate !== null}
              onClick={() => setTplMenuOpen(v => !v)}
            >
              {busyTemplate ? '初始化中…' : '样板 ▾'}
            </button>
            {tplMenuOpen && (
              <div className="an-tpl-menu" role="menu">
                <button type="button" onClick={() => void handleOpenSystemTopology()}>
                  <b>SYS-000 · 全平台活体脉络</b>
                  <small>常驻只读 · 透视跨工作台真实流转</small>
                </button>
                <button type="button" onClick={() => void handleEnsureTemplate('aviation-risk')}>
                  <b>航空运行与收益风控监测</b>
                  <small>本地时序库 + 2 Golden TP + 站内信误报复盘</small>
                </button>
                <button type="button" onClick={() => void handleEnsureTemplate('opensky')}>
                  <b>空域实时雷达态势流 (OpenSky)</b>
                  <small>合法公开 ADS-B 航班实时轨迹与急降监测</small>
                </button>
                <button type="button" onClick={() => void handleEnsureTemplate('ai-pulse')}>
                  <b>AI 前沿情报与舆情波动流</b>
                  <small>HN + arXiv 实时抓取 · 聚合防丢哨兵 & Side-Tap 示范</small>
                </button>
                <button type="button" onClick={() => void handleEnsureTemplate('bettafish-radar')}>
                  <b>微舆 × TrendRadar · 15节点全网真舆情</b>
                  <small>百度热搜 + B站热门 + HN 真数据 · 15节点 + 2旁路</small>
                </button>
                <button type="button" onClick={() => void handleEnsureTemplate('model-eval-arena')}>
                  <b>大模型串行多槽评测竞技场</b>
                  <small>12节点 + 2旁路 · 模型A/B/C 串行评测 · 绿PASS/红FAIL实时流</small>
                </button>
                <button type="button" onClick={() => void handleEnsureTemplate('cache-audit-mesh')}>
                  <b>多设备推理 × 分层缓存 × 04 巡检治理（34节点）</b>
                  <small>30主干 + 4旁路 · 6 子系统分层语义缩放 · Redis 缓存 / 老化排队 / 治理闭环</small>
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* 主工作区 */}
      <div className="an-main">
        <div className="an-stage-col">
          {error && (
            <div className="an-banner-err" role="alert">
              <span>{error}</span>
              <button type="button" onClick={() => setError('')}>关闭</button>
            </div>
          )}

          {loading ? (
            <div className="an-empty-stage"><p>正在装配活体引擎切面…</p></div>
          ) : isEmptyDraft ? (
            <div className="an-empty-stage">
              <div className="an-empty-card">
                <h2>自动化活体引擎切面</h2>
                <p>
                  这里不手拖节点、不做审批表单。你可以直接在右侧跟 DSH 对话生成你的第一条监控流，或一键初始化预置实跑样板——体验「滚轮三层语义缩放 · L2 真实数值链 · 旁路存证 · 站内信预警深链 · 历史回放零漏报门禁」。
                </p>
                <div className="an-tpl-grid">
                  <button
                    type="button"
                    className="an-tpl-btn"
                    disabled={busyTemplate !== null}
                    onClick={() => void handleOpenSystemTopology()}
                  >
                    <em>常驻只读透视</em>
                    <b>SYS-000 · ReinLab 全平台脉络</b>
                    <small>实时映射 RSCH / CURR / EXPL / CRTV / AUTO 跨台真实流转与事件包，点击可直跳源档案</small>
                  </button>
                  <button
                    type="button"
                    className="an-tpl-btn"
                    disabled={busyTemplate !== null}
                    onClick={() => void handleEnsureTemplate('aviation-risk')}
                  >
                    <em>风控复盘闭环</em>
                    <b>航空运行与收益风控监测</b>
                    <small>本地时序表 + 28 日基线 + 2 Golden TP + 站内信误报深链 + 历史回放门禁</small>
                  </button>
                  <button
                    type="button"
                    className="an-tpl-btn"
                    disabled={busyTemplate !== null}
                    onClick={() => void handleEnsureTemplate('opensky')}
                  >
                    <em>公开雷达实景</em>
                    <b>空域实时雷达态势流 (OpenSky)</b>
                    <small>直连公开 ADS-B 实时拉取天上在飞航班轨迹、空域密度与急降异常</small>
                  </button>
                  <button
                    type="button"
                    className="an-tpl-btn"
                    disabled={busyTemplate !== null}
                    onClick={() => void handleEnsureTemplate('ai-pulse')}
                  >
                    <em>防丢哨兵 & 旁路示范</em>
                    <b>AI 前沿情报与舆情波动流</b>
                    <small>实时采集 HN + arXiv 最新动态，在聚合口触发黄灯哨兵并一键挂载 Side-Tap 存原帖</small>
                  </button>
                </div>
              </div>
            </div>
          ) : flow && displayIr ? (
            <AnatomyCanvas
              dossierId={flow.dossierId}
              ir={displayIr}
              sysGraph={sysGraph}
              overlay={overlay}
              reduced={reduced}
              theme={theme}
              pinnedNodeId={pinnedNodeId}
              focusedNodeId={focusedNodeId}
              centerSeq={centerSeq}
              highlightEntity={highlightEntity}
              nodeTraces={nodeTraces}
              onPinToggle={(nid) => setPinnedNodeId(prev => (prev === nid ? null : nid))}
              onFocusNode={setFocusedNodeId}
              onOpenSentinel={(nid, s) => setPopover({ kind: 'sentinel', nodeId: nid, sentinel: s })}
              onOpenTap={(nid, tid) => setPopover({ kind: 'tap', nodeId: nid, tapId: tid })}
              onSelectEntity={(ent) => setHighlightEntity(ent)}
              onLodChange={setLod}
              onSelectSysElement={async (elementId) => {
                try {
                  const p = await autoApi.getSystemPackets(elementId);
                  setSysPackets(p.items ?? []);
                } catch { /* ignore */ }
              }}
            />
          ) : null}

          {!sysGraph && (
            <ReplayDiffDrawer
              runs={runs}
              activeRunId={activeRunId}
              replayDiff={replayDiff}
              transitions={transitions}
              tab={deckTab}
              open={deckOpen}
              publishing={busyPublish}
              onToggleOpen={() => setDeckOpen(v => !v)}
              onTabChange={setDeckTab}
              onSelectRun={(rid) => {
                setIncident(null);
                void loadRunOverlay(dossierId, rid);
              }}
              onSelectTransition={(tr) => {
                setHighlightEntity(tr.entityKey);
                const ruleNode = flow?.ir.nodes.find(n => n.kind === 'rule_eval' && n.config?.ruleId === tr.ruleId);
                if (ruleNode) {
                  setFocusedNodeId(ruleNode.id);
                  setPinnedNodeId(ruleNode.id);
                  setCenterSeq(n => n + 1);
                }
                void loadRunOverlay(dossierId, tr.runId);
              }}
              canPublish={canPublish}
              onPublish={() => void handlePublish()}
            />
          )}

          {sysGraph && sysPackets.length > 0 && (
            <section className="an-deck" data-open>
              <header className="an-deck-bar">
                <strong>真实跨台数据包（{sysPackets.length} 条）</strong>
                <button type="button" className="an-deck-toggle" onClick={() => setSysPackets([])}>收起</button>
              </header>
              <div className="an-deck-body">
                <table className="an-diff-table">
                  <thead><tr><th>时间</th><th>工作台</th><th>动作</th><th>摘要</th><th>直达</th></tr></thead>
                  <tbody>
                    {sysPackets.map(p => (
                      <tr key={p.id}>
                        <td><code>{p.at.slice(11, 19)}</code></td>
                        <td><code>{p.bench}</code></td>
                        <td><code>{p.action}</code></td>
                        <td>{p.summary}</td>
                        <td>
                          {p.href ? (
                            <button
                              type="button"
                              className="an-mini-btn"
                              onClick={() => navigate(p.href!)}
                            >
                              打开档案 ↗
                            </button>
                          ) : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </div>

        {/* 右侧 DSH 值班复盘与对话建流栏 */}
        <OnCallDock
          readonly={isSystemFlow}
          dossierTitle={flow?.title ?? dossier?.title ?? '自动化引擎'}
          incident={incident}
          turns={turns}
          chatBusy={busyChat}
          replayBusy={busyReplay}
          publishBusy={busyPublish}
          replayDiff={replayDiff}
          canPublish={canPublish}
          isAviation={isAviation}
          ingestBusy={busyIngest}
          onQuickIngest={handleQuickIngest}
          onSend={handleChat}
          onApplyOps={async (turnId, ops) => {
            await applyOps(ops, '已应用 DSH 补丁提案');
            setTurns(list => list.map(t => (t.id === turnId ? { ...t, applied: true } : t)));
          }}
          onRunReplay={handleReplay}
          onPublish={handlePublish}
          onLabelIncident={
            incident && flow
              ? async (label, reason) => {
                  await autoApi.addLabel(flow.dossierId, {
                    runId: incident.report.runId,
                    ruleId: incident.report.ruleId,
                    entityKey: incident.report.entityKey,
                    label,
                    reason,
                    expectedRevision: 0,
                  });
                  pushSystemTurn(`已将实体 ${incident.report.entityKey} 标注为 ${label === 'fp' ? '误报 (FP)' : '真实风险 (Golden TP)'}，后续回放门禁将纳入此事实。`);
                }
              : undefined
          }
        />
      </div>

      {/* 哨兵 / Side-Tap 弹窗 */}
      {popover && flow && (
        <SentinelTapPopover
          dossierId={flow.dossierId}
          runId={activeRunId}
          readonly={flow.readonly}
          mode={
            popover.kind === 'sentinel'
              ? {
                  kind: 'sentinel',
                  nodeId: popover.nodeId,
                  sentinel: popover.sentinel,
                  existingTap: flow.ir.taps.find(
                    t => t.nodeId === popover.nodeId && t.at === popover.sentinel.recommendedAt,
                  ),
                }
              : {
                  kind: 'tap',
                  nodeId: popover.nodeId,
                  tap: activeTap ?? {
                    id: popover.tapId,
                    nodeId: popover.nodeId,
                    at: 'pre_aggregate',
                    columns: [],
                    ttlDays: 7,
                  },
                }
          }
          onClose={() => setPopover(null)}
          onAttachTap={async (nid, s) => {
            const tapId = `tap_${nid}_${s.recommendedAt}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60);
            await applyOps(
              [{ op: 'attachTap', tap: { id: tapId, nodeId: nid, at: s.recommendedAt, columns: [], ttlDays: 7 } }],
              `已在节点 ${nid} 挂载旁路支管 ${tapId}`,
            );
          }}
          onToggleSuppress={async (s) => {
            await applyOps(
              [{ op: s.suppressed ? 'unsuppress' : 'suppress', key: s.key }],
              s.suppressed ? `已恢复节点 ${s.key.nodeId} 哨兵提示` : `已忽略节点 ${s.key.nodeId} 的 ${s.key.code} 提示`,
            );
          }}
          onDetachTap={async (tapId) => {
            await applyOps([{ op: 'detachTap', id: tapId }], `已拆除旁路支管 ${tapId}`);
          }}
        />
      )}

      {/* 状态条 */}
      <footer className="an-statusbar">
        <span>LOD · {lod}</span>
        <span>MODE · {overlay?.mode ?? 'IDLE'}</span>
        {highlightEntity && <span>ENTITY · {highlightEntity}</span>}
        <b>POWERED BY RHINE LAB · AUTO ANATOMY v1</b>
      </footer>
    </div>
  );
}
