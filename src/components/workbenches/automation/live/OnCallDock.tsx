import { useState } from 'react';
import {
  type AutoAdvice,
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
  onSend: (message: string) => Promise<void>;
  onApplyOps: (turnId: string, ops: AutoFlowPatchOp[]) => Promise<void>;
  onRunReplay: () => Promise<void>;
  onPublish: () => Promise<void>;
  onLabelIncident?: (label: 'fp' | 'golden_tp', reason: string) => Promise<void>;
  onQuickIngest?: () => Promise<void>;
  ingestBusy?: boolean;
  isAviation?: boolean;
};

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
    readonly, dossierTitle, incident, turns, chatBusy, replayBusy, publishBusy, replayDiff, canPublish = true,
    onSend, onApplyOps, onRunReplay, onPublish, onLabelIncident, onQuickIngest, ingestBusy, isAviation,
  } = props;

  const [input, setInput] = useState('');
  const [labelBusy, setLabelBusy] = useState(false);
  const [labeledAs, setLabeledAs] = useState<string | null>(null);

  const bundle = incident?.bundle ?? null;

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
        '帮我解释这条数据流每个阶段在做什么',
        '在汇总前检查有没有丢失明细，建议怎么加旁路存证',
        '新建一条数据监控流：接收时序指标、对照基线算偏离、2/3 窗口越界发站内预警',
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
        <div>
          <strong>{incident ? '值班复盘 · 证据优先诊断' : '对话建流 & 调参搭档'}</strong>
          <small>{dossierTitle} · Magpie v4.1-flash</small>
        </div>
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
      <div className="an-dock-log">
        {turns.length === 0 && (
          <div className="an-dock-welcome">
            <p>
              {readonly
                ? '当前为只读全平台活体脉络（SYS-000）。点击左侧任意节点或管道可查看真实跨台事件包并直跳源档案。'
                : incident
                  ? '我已挂载本次红灯运行的精确数值链与历史基线。你可以直接问我这是真风险还是误报，或让我给出规则调整方案并用历史运行回放验证。'
                  : '告诉我你要监控什么数据、按什么规则判断异常，我直接把语义补丁编译到左侧切面里。'}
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

        {turns.map((t) => (
          <div key={t.id} className="an-turn" data-role={t.role}>
            <div className="an-turn-h">
              <span>{t.role === 'user' ? '你' : t.role === 'system' ? '系统' : 'DSH'}</span>
              <time>{t.at}</time>
            </div>
            <p className="an-turn-text">{t.text}</p>

            {t.advice && (
              <div className="an-advice">
                {t.advice.claims.length > 0 && (
                  <ul className="an-claims">
                    {t.advice.claims.map((c, idx) => (
                      <li key={idx}>
                        <span>{c.text}</span>
                        {c.evidenceIds.length > 0 && (
                          <em>{c.evidenceIds.map(e => `[${e}]`).join(' ')}</em>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
                {t.advice.missing.length > 0 && (
                  <p className="an-adv-miss">待核实 / 缺口：{t.advice.missing.join('；')}</p>
                )}
                {t.advice.ops.length > 0 && (
                  <div className="an-adv-ops">
                    <small>提议的语义补丁（{t.advice.ops.length} 项）</small>
                    <ul>
                      {t.advice.ops.map((op, i) => <li key={i}><code>{describeOp(op)}</code></li>)}
                    </ul>
                    {!readonly && (
                      <div className="an-adv-btns">
                        <button
                          type="button"
                          className="rh-btn is-accent"
                          disabled={t.applied}
                          onClick={() => void onApplyOps(t.id, t.advice!.ops)}
                        >
                          {t.applied ? '已应用到草稿 ✓' : '应用提案到草稿'}
                        </button>
                        <button
                          type="button"
                          className="rh-btn"
                          disabled={replayBusy}
                          onClick={() => void onRunReplay()}
                        >
                          {replayBusy ? '回放中…' : '执行历史回放验证'}
                        </button>
                      </div>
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
        ))}
        {chatBusy && <p className="an-dock-busy">DSH 正在结合真实证据分析并构造语义补丁…</p>}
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
            placeholder={incident ? '问为什么报警，或说“把延误阈值调到 35 跑回放”' : '描述数据流规则或调参想法…'}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void submit();
              }
            }}
          />
          <button type="submit" disabled={chatBusy || !input.trim()}>发送</button>
        </form>
      )}
    </aside>
  );
}
