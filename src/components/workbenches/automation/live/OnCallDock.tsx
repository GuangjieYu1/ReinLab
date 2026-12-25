import { useEffect, useRef, useState } from 'react';
import {
  type AutoAdvice,
  type AutoBlueprintPatch,
  type AutoFlowPatchOp,
  type AutoIncidentDetail,
  type AutoReplayDiff,
} from '../../../../data/automation-live';

export type ChatTurn = {
  id: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  advice?: AutoAdvice;
  applied?: boolean;
  autoApplied?: boolean;
  applyError?: string;
  at: string;
};

export type OnCallDockProps = {
  readonly: boolean;
  dossierTitle: string;
  incident: AutoIncidentDetail | null;
  turns: ChatTurn[];
  chatBusy: boolean;
  replayBusy: boolean;
  publishBusy: boolean;
  replayDiff: AutoReplayDiff | null;
  canPublish?: boolean;
  autoAssemble?: boolean;
  applyingTurnId?: string | null;
  onToggleAutoAssemble?: (next: boolean) => void;
  onSend: (message: string) => Promise<void>;
  onApplyOps: (turnId: string, ops: AutoFlowPatchOp[]) => Promise<void>;
  onApplyProposal?: (turnId: string, advice: AutoAdvice) => Promise<void>;
  onRunReplay: () => Promise<void>;
  onPublish: () => Promise<void>;
  onLabelIncident?: (label: 'fp' | 'golden_tp', reason: string) => Promise<void>;
  onQuickIngest?: () => Promise<void>;
  ingestBusy?: boolean;
  isAviation?: boolean;
};

const ARCHETYPE_LABELS: Record<string, string> = {
  atc: '航电荧光绿',
  editorial: '暖象牙编辑室',
  rhine: '莱茵精密白',
  wandering: '流浪地球暗黑',
};

const CENTERPIECE_LABELS: Record<string, string> = {
  POLAR_RADAR: '极坐标雷达',
  FORCE_CONSTELLATION: '传播星网',
  MULTI_AXIS_TELEMETRY_SCOPE: '多维示波器',
};

const DENSITY_LABELS: Record<string, string> = {
  war_room: '高密战情室',
  balanced: '均衡操控',
  editorial_calm: '编辑室舒朗',
};

function describeBlueprintPatch(bp: AutoBlueprintPatch): string {
  const parts: string[] = [];
  if (bp.archetype) parts.push(`皮肤 → ${ARCHETYPE_LABELS[bp.archetype] ?? bp.archetype}`);
  if (bp.centerpieceKind) parts.push(`中枢 → ${CENTERPIECE_LABELS[bp.centerpieceKind] ?? bp.centerpieceKind}`);
  if (bp.density) parts.push(`密度 → ${DENSITY_LABELS[bp.density] ?? bp.density}`);
  if (bp.title) parts.push(`标题 → ${bp.title}`);
  if (bp.dockKinds && bp.dockKinds.length > 0) parts.push(`底部舱 → ${bp.dockKinds.length} 槽`);
  return parts.join(' · ') || '视觉蓝图微调';
}

function describeOp(op: AutoFlowPatchOp): string {
  switch (op.op) {
    case 'setParams':
      return `改参 ${op.id} (${op.kind}): ${JSON.stringify(op.changes)}`;
    case 'addNode':
      return `新增节点 ${op.node.id} · ${op.node.title} (${op.node.kind})`;
    case 'removeNode':
      return `移除节点 ${op.id}`;
    case 'rename':
      return `重命名 ${op.id} → ${op.title}`;
    case 'connect':
      return `连接 ${op.edge.from} → ${op.edge.to} (${op.edge.port})`;
    case 'disconnect':
      return `断边 ${op.id}`;
    case 'attachTap':
      return `挂载旁路 ${op.tap.id} @ ${op.tap.nodeId}:${op.tap.at}`;
    case 'detachTap':
      return `拆除旁路 ${op.id}`;
    case 'suppress':
      return `忽略哨兵 ${op.key.nodeId}:${op.key.code}`;
    case 'unsuppress':
      return `恢复哨兵 ${op.key.nodeId}:${op.key.code}`;
    case 'setTrigger':
      return `配置触发器 ${op.trigger.kind}`;
    case 'removeTrigger':
      return `移除触发器 ${op.kind}`;
  }
}

export default function OnCallDock(props: OnCallDockProps) {
  const {
    readonly,
    dossierTitle,
    incident,
    turns,
    chatBusy,
    replayBusy,
    publishBusy,
    replayDiff,
    canPublish = true,
    autoAssemble = true,
    applyingTurnId = null,
    onToggleAutoAssemble,
    onSend,
    onApplyOps,
    onApplyProposal,
    onRunReplay,
    onPublish,
    onLabelIncident,
    onQuickIngest,
    ingestBusy,
    isAviation,
  } = props;

  const [input, setInput] = useState('');
  const [labelBusy, setLabelBusy] = useState(false);
  const [labeledAs, setLabeledAs] = useState<string | null>(null);
  const [expandedOps, setExpandedOps] = useState<Record<string, boolean>>({});
  const logRef = useRef<HTMLDivElement | null>(null);

  const bundle = incident?.bundle ?? null;

  useEffect(() => {
    const el = logRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [turns.length, chatBusy, applyingTurnId]);

  const submit = async () => {
    const text = input.trim();
    if (!text || chatBusy || readonly) return;
    setInput('');
    await onSend(text);
  };

  const quickPrompts = incident
    ? [
        '分析这次预警是真风险还是误报，给出依据',
        '把延误预警阈值从 30 调到 35，看看历史回放是否安全',
        '把阈值调到 40 试试看会不会漏掉历史真实风险',
      ]
    : [
        '搭建一个10+节点的全网实时舆情操控台：抓取百度热搜+B站热门+HN，挂7天冷存旁路，并行分析热度突刺与极化预警，用暖象牙编辑室+传播星网',
        '帮我新建一个深圳冷链仓库温湿度实时风控台：8个冷库、过滤异常、超4度告警，用航电荧光绿+多维示波器',
        '把当前界面换成流浪地球暗黑风格，并解释各阶段规则',
      ];

  const handleLabel = async (label: 'fp' | 'golden_tp') => {
    if (!onLabelIncident || labelBusy) return;
    setLabelBusy(true);
    try {
      await onLabelIncident(
        label,
        label === 'fp' ? '值班复盘确认为短期毛刺误报 (FP)' : '值班复盘确认为真实业务风险 (Golden TP)',
      );
      setLabeledAs(label);
    } finally {
      setLabelBusy(false);
    }
  };

  return (
    <aside className="an-dock" aria-label="DSH 编排与值班复盘助手">
      <header className="an-dock-head">
        <span className="an-dock-tag">{incident ? 'ON-CALL' : 'DSH'}</span>
        <div className="an-dock-head-info">
          <strong>{incident ? '值班复盘 · 证据优先诊断' : '自然语言编排 · 操控台工场'}</strong>
          <small>{dossierTitle} · DeepSeek V4.1 Flash</small>
        </div>
        {!readonly && !incident && onToggleAutoAssemble && (
          <button
            type="button"
            role="switch"
            aria-checked={autoAssemble}
            className="an-auto-toggle"
            data-on={autoAssemble ? 'true' : undefined}
            onClick={() => onToggleAutoAssemble(!autoAssemble)}
            title="开启后，AI 返回可执行管道或蓝图方案时自动装配并热更新操控台"
          >
            <i aria-hidden="true" />
            <span>自动装配草稿</span>
          </button>
        )}
      </header>

      {/* 值班现场结构化证据摘要（从站内信深链点入时自动装配） */}
      {incident && (
        <section className="an-ev-card">
          <div className="an-ev-top">
            <span className="an-ev-sev" data-sev={incident.report.severity}>
              {incident.report.severity === 'critical' ? '红灯预警' : '波动预警'}
            </span>
            <code>v{incident.report.flowVersion}</code>
            <b>{incident.report.entityKey}</b>
          </div>
          <div className="an-ev-metrics">
            <span>实测 <b>{Number(incident.report.score.toFixed(2))} {incident.report.unit}</b></span>
            <span>阈值 <b>{incident.report.threshold} {incident.report.unit}</b></span>
            <span>规则 <code>{incident.report.ruleId}</code></span>
          </div>
          {bundle && bundle.votes.length > 0 && (
            <div className="an-ev-votes">
              <small>M-of-N 窗口</small>
              <div>
                {bundle.votes.map((v, i) => (
                  <span key={i} className="an-vote-pip" data-hit={v.hit ? '1' : '0'} title={`${v.at} · score=${v.score}`}>
                    {v.score !== null ? Number(v.score.toFixed(1)) : '?'}
                  </span>
                ))}
              </div>
            </div>
          )}
          {bundle?.missing && bundle.missing.length > 0 && (
            <p className="an-ev-miss">证据缺口：{bundle.missing.join('；')}</p>
          )}
          {!readonly && onLabelIncident && (
            <div className="an-ev-label-row">
              <button
                type="button"
                className="an-mini-btn"
                disabled={labelBusy}
                data-on={labeledAs === 'fp' || undefined}
                onClick={() => void handleLabel('fp')}
              >
                {labeledAs === 'fp' ? '已标误报 (FP)' : '标为误报 (FP)'}
              </button>
              <button
                type="button"
                className="an-mini-btn"
                disabled={labelBusy}
                data-on={labeledAs === 'golden_tp' || undefined}
                onClick={() => void handleLabel('golden_tp')}
              >
                {labeledAs === 'golden_tp' ? '已标真风险 (Golden TP)' : '标为真风险 (Golden TP)'}
              </button>
            </div>
          )}
        </section>
      )}

      {/* 航空实机触发测试条 */}
      {isAviation && !readonly && onQuickIngest && (
        <div className="an-ingest-strip">
          <span>外部脚本触发演示</span>
          <button type="button" disabled={ingestBusy} onClick={() => void onQuickIngest()}>
            {ingestBusy ? '推送中…' : '推送 2 条越界航班观测 → 触发预警'}
          </button>
        </div>
      )}

      {/* 对话流 */}
      <div ref={logRef} className="an-dock-log">
        {turns.length === 0 && (
          <div className="an-dock-welcome">
            <p>
              {readonly
                ? '当前为只读全平台活体脉络（SYS-000）。点击左侧任意节点或管道可查看真实跨台事件包并直跳源档案。'
                : incident
                  ? '我已挂载本次红灯运行的精确数值链与历史基线。你可以直接问我这是真风险还是误报，或让我给出规则调整方案并用历史运行回放验证。'
                  : '告诉我你想监控的数据源（百度热搜 / B站 / HN / arXiv / OpenSky 或自定义私有表）、规则与视觉风格，我将实时编排可执行 DAG 并热装配操控台。'}
            </p>
            {!readonly && (
              <div className="an-quick-list">
                {quickPrompts.map((p) => (
                  <button key={p} type="button" onClick={() => void onSend(p)} disabled={chatBusy}>
                    {p}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {turns.map((t) => {
          const advice = t.advice;
          const primaryText = advice?.reply || t.text;
          const hasProposal = Boolean(
            advice &&
              ((advice.ops && advice.ops.length > 0) ||
                advice.blueprintPatch ||
                (advice.seedDataset && advice.seedDataset.rows.length > 0)),
          );
          const isApplying = applyingTurnId === t.id;
          const opsExpanded = Boolean(expandedOps[t.id]);
          const shownOps = advice?.ops ? (opsExpanded ? advice.ops : advice.ops.slice(0, 6)) : [];
          const hiddenCount = advice?.ops ? Math.max(0, advice.ops.length - shownOps.length) : 0;

          return (
            <div key={t.id} className="an-turn" data-role={t.role}>
              <div className="an-turn-h">
                <span>{t.role === 'user' ? '你' : t.role === 'system' ? '系统' : 'DeepSeek V4.1'}</span>
                <time>{t.at}</time>
              </div>
              <p className="an-turn-text">{primaryText}</p>

              {advice && (
                <div className="an-advice">
                  {/* Clarifying questions as 1-click quick-reply pills */}
                  {advice.questions && advice.questions.length > 0 && !readonly && (
                    <div className="an-questions">
                      <small>快速回复</small>
                      <div className="an-question-list">
                        {advice.questions.slice(0, 4).map((q, idx) => (
                          <button
                            key={idx}
                            type="button"
                            className="an-question-pill"
                            disabled={chatBusy}
                            onClick={() => void onSend(q)}
                          >
                            {q}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Claims (only show separately if distinct from primary reply text) */}
                  {advice.claims.length > 0 && (incident || !advice.reply) && (
                    <ul className="an-claims">
                      {advice.claims.map((c, idx) => (
                        <li key={idx}>
                          <span>{c.text}</span>
                          {c.evidenceIds.length > 0 && (
                            <em>{c.evidenceIds.map(e => `[${e}]`).join(' ')}</em>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}

                  {advice.missing.length > 0 && (
                    <p className="an-adv-miss">待核实 / 缺口：{advice.missing.join('；')}</p>
                  )}

                  {/* Visual blueprint patch summary */}
                  {advice.blueprintPatch && (
                    <div className="an-bp-summary">
                      <b>视觉蓝图</b>
                      <span>{describeBlueprintPatch(advice.blueprintPatch)}</span>
                    </div>
                  )}

                  {/* Seed dataset summary */}
                  {advice.seedDataset && advice.seedDataset.rows.length > 0 && (
                    <div className="an-seed-badge">
                      <b>预置观测数据</b>
                      <span>
                        {advice.seedDataset.dataset} · {advice.seedDataset.rows.length} 条 {advice.seedDataset.metric} ({advice.seedDataset.unit})
                      </span>
                    </div>
                  )}

                  {/* FlowIR patch ops */}
                  {advice.ops.length > 0 && (
                    <div className="an-adv-ops">
                      <small>语义管道补丁（{advice.ops.length} 项）</small>
                      <ul>
                        {shownOps.map((op, i) => (
                          <li key={i}>
                            <code>{describeOp(op)}</code>
                          </li>
                        ))}
                      </ul>
                      {hiddenCount > 0 && (
                        <button
                          type="button"
                          className="an-ops-more"
                          onClick={() => setExpandedOps(prev => ({ ...prev, [t.id]: true }))}
                        >
                          展开其余 {hiddenCount} 项补丁 ▾
                        </button>
                      )}
                    </div>
                  )}

                  {t.applyError && <p className="an-adv-miss">装配异常：{t.applyError}</p>}

                  {hasProposal && !readonly && (
                    <div className="an-adv-btns">
                      <button
                        type="button"
                        className="rh-btn is-accent"
                        disabled={isApplying || (Boolean(t.applied) && !t.applyError)}
                        onClick={() => {
                          if (onApplyProposal) void onApplyProposal(t.id, advice);
                          else void onApplyOps(t.id, advice.ops);
                        }}
                      >
                        {isApplying
                          ? '正在装配到操控台…'
                          : t.applied
                            ? t.autoApplied
                              ? '已自动装配到操控台 ✓'
                              : '已应用到操控台 ✓'
                            : '应用提案到操控台'}
                      </button>
                      {t.applied && onApplyProposal && !isApplying && (
                        <button
                          type="button"
                          className="rh-btn"
                          onClick={() => void onApplyProposal(t.id, advice)}
                        >
                          重新应用
                        </button>
                      )}
                      {incident && (
                        <button
                          type="button"
                          className="rh-btn"
                          disabled={replayBusy}
                          onClick={() => void onRunReplay()}
                        >
                          {replayBusy ? '回放中…' : '执行历史回放验证'}
                        </button>
                      )}
                    </div>
                  )}

                  {replayDiff && replayDiff.releaseGate.status === 'PASS' && canPublish && !readonly && (
                    <div className="an-adv-gate-pass">
                      <span>回放门禁 PASS（Golden TP {replayDiff.releaseGate.goldenTpTotal}/{replayDiff.releaseGate.goldenTpTotal} 全保留）</span>
                      <button type="button" className="rh-btn is-solid" disabled={publishBusy} onClick={() => void onPublish()}>
                        {publishBusy ? '发布中…' : '确认发布新版本'}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {chatBusy && (
          <p className="an-dock-busy">DeepSeek V4.1 Flash 正在编排管道并校验编译…</p>
        )}
      </div>

      {/* 输入框 */}
      {!readonly && (
        <form
          className="an-dock-form"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <textarea
            rows={2}
            value={input}
            disabled={chatBusy}
            placeholder={
              incident
                ? '问为什么报警，或说“把延误阈值调到 35 跑回放”'
                : '描述你想搭建或修改的监控管道、预警规则与视觉风格…'
            }
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void submit();
              }
            }}
          />
          <button type="submit" disabled={chatBusy || !input.trim()}>
            发送
          </button>
        </form>
      )}
    </aside>
  );
}
