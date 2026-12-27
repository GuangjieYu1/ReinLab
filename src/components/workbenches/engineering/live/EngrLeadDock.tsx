import { useCallback, useEffect, useMemo, useState } from 'react';
import AgentDock, { type DockEvent, type Suggestion } from '../../AgentDock';
import { api, errMsg } from './api';
import type { CopilotTurn, FaceId, ProjectBundle } from './types';

// ReinLab ENGR 右侧默认常驻主控对话（原生复用 AgentDock.tsx）
// 1 需求 = 1 持久化高推理 DSH 会话；无活跃需求时自动接入 DSH 现场只读诊断。

export interface LeadChatEntry {
  id: string;
  at: string;
  role: 'user' | 'assistant' | 'tool' | 'system';
  agent?: string;
  phase?: string;
  cardId?: string;
  toolName?: string;
  text: string;
  detail?: string;
  sessionId?: string;
}

export interface LeadStatePayload {
  ok: boolean;
  changeId: string;
  changeTitle: string;
  changeStatus: string;
  sessionId: string;
  runtime: {
    running: boolean;
    phase: string;
    agent: string;
    activeAction: string;
    startedAt: number;
    reworkRounds: number;
    maxReworkRounds: number;
  };
  chat: LeadChatEntry[];
  timeline: Array<{ id: string; at: string; stage: string; agent: string; kind: string; cardId?: string; summary: string }>;
  autonomy?: {
    runId?: string;
    autonomyState?: 'idle' | 'running' | 'paused' | 'blocked' | 'ready';
    phase?: string;
    loopCount?: number;
    maxLoops?: number;
    pauseReason?: string;
    triageDecision?: { category: string; reason: string; fingerprint: string; action: string } | null;
  } | null;
  steeringQueue?: Array<{ id: string; text: string; createdAt: string; status: 'queued' | 'applied' }>;
  blockEvidence?: {
    runId?: string;
    circuitBreakerReason?: string;
    round?: number;
    category?: string;
    errorSummary?: string;
    recommendedAction?: string;
  } | null;
  features?: {
    revision?: number;
    features?: Array<{ id: string; title: string; acceptance: string; passes: boolean }>;
  } | null;
}

const PLAN_STAGES = ['01 拍板澄清', '02 落地+自检', '03 远端验收', '04 推送归档'];

const fmtTime = (iso?: string) => {
  if (!iso) return '';
  if (/^\d{2}:\d{2}/.test(iso)) return iso.slice(0, 5);
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(11, 16) || '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

export interface EngrLeadDockProps {
  project: ProjectBundle | null;
  face: FaceId;
  activeChangeId: string | null;
  activeTaskId: string | null;
  activeCaseId: string | null;
  onSelectChangeId: (id: string | null) => void;
  onProjectChange: (p?: ProjectBundle) => void;
  onRefreshProject: () => Promise<void>;
  onSwitchFace: (face: FaceId) => void;
  toast: (msg: string, tone?: 'ok' | 'warn' | 'error') => void;
}

export default function EngrLeadDock({
  project,
  face,
  activeChangeId,
  activeTaskId,
  activeCaseId,
  onSelectChangeId,
  onProjectChange,
  onRefreshProject,
  onSwitchFace,
  toast,
}: EngrLeadDockProps) {
  const pid = project?.id || null;
  const changes = useMemo(() => project?.changes || [], [project?.changes]);
  const chgId = useMemo(() => {
    if (activeChangeId && changes.some((c) => c.id === activeChangeId)) return activeChangeId;
    const live = changes.find((c) => !c.archived && c.status !== 'pushed' && c.status !== 'done');
    return live?.id || null;
  }, [activeChangeId, changes]);

  const [state, setState] = useState<LeadStatePayload | null>(null);
  const [copilotTurns, setCopilotTurns] = useState<CopilotTurn[]>([]);
  const [sending, setSending] = useState(false);
  const [opBusy, setOpBusy] = useState('');

  useEffect(() => {
    setCopilotTurns(project?.copilotHistory || []);
  }, [project?.id, project?.copilotHistory]);

  const pollState = useCallback(async () => {
    if (!pid || !chgId) {
      setState(null);
      return;
    }
    try {
      const r = await api<LeadStatePayload>(`/api/projects/${pid}/lead/${encodeURIComponent(chgId)}/state`);
      setState(r);
    } catch {
      /* best-effort live polling */
    }
  }, [pid, chgId]);

  useEffect(() => {
    if (!pid || !chgId) {
      setState(null);
      return;
    }
    void pollState();
    const ms = state?.runtime?.running || state?.autonomy?.autonomyState === 'running' || sending || Boolean(opBusy) ? 1400 : 3500;
    const t = window.setInterval(() => { void pollState(); }, ms);
    return () => window.clearInterval(t);
  }, [pid, chgId, state?.runtime?.running, state?.autonomy?.autonomyState, sending, opBusy, pollState]);

  const isBpRunning = state?.autonomy?.autonomyState === 'running';
  const isBpPausedOrBlocked = state?.autonomy?.autonomyState === 'paused' || state?.autonomy?.autonomyState === 'blocked';
  const isRunning = Boolean(state?.runtime?.running || isBpRunning || sending || opBusy);
  const queuedSteers = (state?.steeringQueue || []).filter((m) => m.status === 'queued');

  const sendMessage = useCallback(async (text: string) => {
    if (!pid || !text.trim()) return false;
    setSending(true);
    try {
      if (chgId) {
        const clientMsgId = `cm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const r = await api<{
          ok?: boolean;
          queued?: boolean;
          position?: number;
          state?: LeadStatePayload;
          project?: ProjectBundle;
        }>(`/api/projects/${pid}/lead/${encodeURIComponent(chgId)}/message`, {
          method: 'POST',
          body: { text: text.trim(), interrupt: false, clientMsgId },
        });
        if (r.queued) toast(`已加入转向队列（第 ${r.position || 1} 位），当前步骤结束后自动注入`);
        if (r.state) setState(r.state);
        if (r.project) onProjectChange(r.project);
        else await onRefreshProject();
        return true;
      }
      // 无进行中需求卡时：走只读 DSH 现场诊断（随时可问仓库/问题）
      const optimistic: CopilotTurn = { role: 'user', at: new Date().toISOString(), mode: 'inspect', text: text.trim() };
      setCopilotTurns((prev) => [...prev, optimistic]);
      const r = await api<{ reply?: string; turns?: CopilotTurn[]; project?: ProjectBundle }>(
        `/api/projects/${pid}/copilot/ask`,
        {
          method: 'POST',
          body: {
            question: text.trim(),
            mode: 'inspect',
            context: { face, changeId: activeChangeId, taskId: activeTaskId, caseId: activeCaseId },
          },
        },
      );
      if (Array.isArray(r.turns)) setCopilotTurns(r.turns);
      else if (r.reply) {
        setCopilotTurns((prev) => [...prev, { role: 'assistant', at: new Date().toISOString(), text: r.reply || '' }]);
      }
      if (r.project) onProjectChange(r.project);
      return true;
    } catch (e) {
      toast(`主控指令失败：${errMsg(e)}`, 'error');
      return false;
    } finally {
      setSending(false);
      void pollState();
    }
  }, [pid, chgId, face, activeChangeId, activeTaskId, activeCaseId, onProjectChange, onRefreshProject, pollState, toast]);

  const emergencyPause = async () => {
    if (!pid || !chgId) return;
    try {
      const r = await api<{ stopped?: boolean }>(`/api/projects/${pid}/lead/${encodeURIComponent(chgId)}/emergency-pause`, {
        method: 'POST',
        body: { runId: state?.autonomy?.runId || '' },
      });
      toast(r.stopped ? '已紧急暂停并完整保留 Worktree 现场' : '已标记暂停状态', 'warn');
      void pollState();
      await onRefreshProject();
    } catch (e) {
      toast(`暂停失败：${errMsg(e)}`, 'error');
    }
  };

  const resumeBlueprint = async () => {
    if (!pid || !chgId) return;
    try {
      await api(`/api/projects/${pid}/lead/${encodeURIComponent(chgId)}/resume`, {
        method: 'POST',
        body: { runId: state?.autonomy?.runId || '', text: '' },
      });
      toast('已保留 Worktree 现场恢复自治闭环');
      void pollState();
      await onRefreshProject();
    } catch (e) {
      toast(`恢复失败：${errMsg(e)}`, 'error');
    }
  };

  const runConverge = async () => {
    if (!pid || !chgId || opBusy) return;
    setOpBusy('converge');
    try {
      const r = await api<{ ok?: boolean; summary?: string; project?: ProjectBundle }>(
        `/api/projects/${pid}/changes/${encodeURIComponent(chgId)}/converge-boot`,
        { method: 'POST', body: {} },
      );
      if (r.project) onProjectChange(r.project);
      else await onRefreshProject();
      toast(r.summary || '已合并涉事仓改动到集成分支', r.ok === false ? 'error' : 'ok');
      if (r.ok) onSwitchFace('04');
    } catch (e) {
      toast(`合并集成分支失败：${errMsg(e)}`, 'error');
    } finally {
      setOpBusy('');
      void pollState();
    }
  };

  const runSmartPush = async () => {
    if (!pid || !chgId || opBusy) return;
    if (!window.confirm(`确认将 ${chgId} 涉及的全部仓库合并并推送至远端测试服（触发 CI 自动部署，推送后自动归档）？`)) return;
    setOpBusy('push');
    try {
      const r = await api<{ ok?: boolean; summary?: string; project?: ProjectBundle }>(
        `/api/projects/${pid}/changes/${encodeURIComponent(chgId)}/smart-push`,
        { method: 'POST', body: { confirmChangeId: chgId } },
      );
      if (r.project) onProjectChange(r.project);
      else await onRefreshProject();
      toast(r.summary || '已合并推送至测试服，需求卡与开发卡已自动归档', r.ok ? 'ok' : 'error');
    } catch (e) {
      toast(`推送测试服失败：${errMsg(e)}`, 'error');
    } finally {
      setOpBusy('');
      void pollState();
    }
  };

  const events = useMemo<DockEvent[]>(() => {
    const out: DockEvent[] = [];
    if (!pid) {
      out.push({
        id: 'boot-no-project',
        kind: 'agent',
        at: '',
        text: '尚未加载工程。在左侧「01 地图」打开或导入本机仓库后，我会自动接入全仓高推理 DSH 主控会话。',
      });
      return out;
    }

    if (!chgId) {
      out.push({
        id: 'idle-welcome',
        kind: 'agent',
        at: '',
        text: `已连接 **${project?.name || '工程'}**（${project?.repos?.length || 0} 仓 · 单会话高推理 DSH）。\n\n当前没有进行中的需求单：你可以去 **02 拍板** 投入新需求（支持粘贴截图），或直接在这里向我提问排查任意仓库代码。`,
      });
      for (let i = 0; i < copilotTurns.length; i++) {
        const t = copilotTurns[i];
        out.push({
          id: `cp-${i}`,
          kind: t.role === 'user' ? 'user' : 'agent',
          text: t.text,
          at: fmtTime(t.at),
        });
      }
      return out;
    }

    const chat = state?.chat || [];
    if (chat.length === 0) {
      out.push({
        id: `lead-init-${chgId}`,
        kind: 'agent',
        at: '',
        text: `正在维护 **${chgId}**（${state?.changeTitle || '需求主控会话'}）。我会用同一个持久化 DSH 会话贯穿拍板、多仓落码、Blueprint 自检与推送；执行期间你可随时发消息加入转向队列。`,
      });
    }

    for (const item of chat) {
      if (item.role === 'user') {
        out.push({ id: item.id, kind: 'user', text: item.text, at: fmtTime(item.at) });
      } else if (item.role === 'tool') {
        const firstLine = (item.text || '').split('\n')[0].slice(0, 80);
        out.push({
          id: item.id,
          kind: 'tool',
          action: item.toolName || item.agent || 'DSH',
          label: firstLine || item.phase || '工具调用',
          detail: item.detail || item.text,
          state: 'done',
        });
      } else if (item.role === 'system') {
        out.push({ id: item.id, kind: 'note', text: item.text, at: fmtTime(item.at) });
      } else {
        out.push({ id: item.id, kind: 'agent', text: item.text, at: fmtTime(item.at) });
      }
    }

    if (isRunning && state?.runtime?.activeAction) {
      out.push({
        id: 'live-running-action',
        kind: 'tool',
        action: state.runtime.agent || 'LEAD',
        label: state.runtime.activeAction,
        detail: `阶段：${state.runtime.phase || 'DEV'}`,
        state: 'running',
      });
    }

    if (state?.blockEvidence?.circuitBreakerReason) {
      out.push({
        id: 'block-evidence-card',
        kind: 'card',
        body: (
          <div style={{ display: 'grid', gap: 6 }}>
            <span className="rh-micro" style={{ color: 'var(--rh-danger)' }}>
              CIRCUIT BREAKER · 熔断挂起
            </span>
            <strong>{state.blockEvidence.circuitBreakerReason}</strong>
            {state.blockEvidence.errorSummary && (
              <div style={{ fontSize: 12, color: 'var(--rh-ink-3)' }}>{state.blockEvidence.errorSummary}</div>
            )}
            {state.blockEvidence.recommendedAction && (
              <div style={{ fontSize: 12 }}>建议：{state.blockEvidence.recommendedAction}</div>
            )}
          </div>
        ),
      });
    }

    return out;
  }, [pid, chgId, project, copilotTurns, state, isRunning]);

  const phase = state?.runtime?.phase || (
    state?.changeStatus === 'pushed' || state?.changeStatus === 'done'
      ? 'DONE'
      : state?.changeStatus === 'verifying'
        ? 'VERIFY'
        : state?.changeStatus === 'discussing' || state?.changeStatus === 'plan_ready'
          ? 'PLAN'
          : 'DEV'
  );
  const stageIdx = !chgId
    ? 0
    : phase === 'PLAN'
      ? 0
      : ['SPEC', 'TDD', 'DEV', 'REVIEW', 'CONVERGE'].includes(phase)
        ? 1
        : ['VERIFY', 'REACT'].includes(phase)
          ? 2
          : 3;

  const suggestions = useMemo<Suggestion[]>(() => {
    if (!chgId) {
      return [
        { id: 's-new', label: '去 02 拍板提新需求', onClick: () => onSwitchFace('02') },
        { id: 's-scan', label: '梳理多仓核心链路', fill: '帮我梳理当前工程最关键的前后端交互链路和核心入口文件' },
      ];
    }
    return [
      { id: 'q1', label: '汇报进度', onClick: () => void sendMessage('汇报当前进度和下一步要做什么') },
      { id: 'q2', label: '排查失败根因', onClick: () => void sendMessage('检查当前阻塞或测试未通过的根因并给出明确修法') },
      { id: 'q3', label: '打开 04 验收', onClick: () => onSwitchFace('04') },
    ];
  }, [chgId, onSwitchFace, sendMessage]);

  const aboveInput = chgId ? (
    <div className="enlive-dock-above">
      {queuedSteers.length > 0 && (
        <div className="enlive-dock-banner">
          <span>转向队列待注入：{queuedSteers.length} 条</span>
          <span className="rh-micro">当前步骤结束后生效</span>
        </div>
      )}
      {isBpPausedOrBlocked && (
        <div className="enlive-dock-banner is-danger">
          <span>闭环已暂停 / 阻塞 · 现场已保留</span>
          <button type="button" className="rh-btn enlive-btn-sm is-solid" onClick={() => void resumeBlueprint()}>
            ▶ 恢复
          </button>
        </div>
      )}
      <div className="enlive-dock-actions">
        <button
          type="button"
          className="rh-btn is-accent"
          disabled={Boolean(opBusy)}
          onClick={() => void runSmartPush()}
          title="合并全部涉事仓到主干、推测试服并自动归档"
        >
          {opBusy === 'push' ? '推送中…' : '▲ 推测试服'}
        </button>
        <button
          type="button"
          className="rh-btn"
          disabled={Boolean(opBusy)}
          onClick={() => void runConverge()}
          title="将改动合入集成分支"
        >
          {opBusy === 'converge' ? '合并中…' : '合并分支'}
        </button>
        {isRunning && (
          <button type="button" className="rh-btn" onClick={() => void emergencyPause()}>
            ■ 暂停
          </button>
        )}
      </div>
    </div>
  ) : null;

  return (
    <div className="enlive-dock-col">
      <AgentDock
        name="DSH 主控"
        target={chgId ? `${chgId} · ${state?.changeTitle || '单会话高推理主控'}` : `${project?.name || 'ENGR'} · 现场诊断`}
        plan={{ stages: PLAN_STAGES, current: stageIdx }}
        suggestions={suggestions}
        events={events}
        busy={isRunning}
        loop={isBpRunning ? { stages: ['编码', '传感门禁', '对抗审阅', '冒烟'], current: Math.min(3, (state?.autonomy?.loopCount || 1) - 1) } : null}
        onSend={sendMessage}
        placeholder={chgId ? '随时对 DSH 主控下达指令（运行中自动进转向队列）…' : '向 DSH 提问排查任意仓库代码…'}
        footnote={chgId ? `会话 ${state?.sessionId?.slice(0, 10) || chgId} · 随时转向` : '只读 DSH 诊断 · 02 拍板建单后进入全流程主控'}
        aboveInput={aboveInput}
        actions={
          changes.length > 0 ? (
            <select
              className="enlive-dock-select"
              value={chgId || ''}
              onChange={(e) => onSelectChangeId(e.target.value || null)}
              title="切换当前主控需求会话"
            >
              <option value="">现场诊断</option>
              {changes.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.id}{c.archived ? ' [档]' : ''} · {c.title.slice(0, 10)}
                </option>
              ))}
            </select>
          ) : undefined
        }
      />
    </div>
  );
}
