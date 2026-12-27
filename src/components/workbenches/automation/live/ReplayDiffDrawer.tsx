import {
  type AutoReplayDiff,
  type AutoRunSummary,
  type AutoTransition,
} from '../../../../data/automation-live';

const GATE_LABEL: Record<string, { text: string; tone: 'ok' | 'bad' | 'warn' }> = {
  PASS: { text: '门禁通过 · 可发布', tone: 'ok' },
  BLOCKED_TP_REGRESSION: { text: '硬阻断 · 漏掉历史真实风险 (Golden TP)', tone: 'bad' },
  BLOCKED_INCOMPLETE: { text: '阻断 · 存在缺失输入或不确定结果', tone: 'warn' },
  STALE: { text: '回放已过期 · 请重跑回放', tone: 'warn' },
};

const MODE_BADGE: Record<string, string> = {
  live: 'LIVE',
  bootstrap: 'BASE',
  dry_run: 'DRY',
  shadow: 'DIFF',
};

export type ReplayDiffDrawerProps = {
  runs: AutoRunSummary[];
  activeRunId: string | null;
  replayDiff: AutoReplayDiff | null;
  transitions: AutoTransition[];
  tab: 'runs' | 'diff';
  open: boolean;
  publishing: boolean;
  canPublish?: boolean;
  onToggleOpen: () => void;
  onTabChange: (tab: 'runs' | 'diff') => void;
  onSelectRun: (runId: string) => void;
  onSelectTransition: (tr: AutoTransition) => void;
  onPublish: () => void;
};

export default function ReplayDiffDrawer(props: ReplayDiffDrawerProps) {
  const {
    runs, activeRunId, replayDiff, transitions, tab, open, publishing, canPublish = true,
    onToggleOpen, onTabChange, onSelectRun, onSelectTransition, onPublish,
  } = props;

  const gate = replayDiff?.releaseGate;
  const gateInfo = gate ? GATE_LABEL[gate.status] ?? { text: gate.status, tone: 'warn' as const } : null;

  return (
    <section className="an-deck" data-open={open || undefined}>
      <header className="an-deck-bar">
        <div className="an-deck-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'runs'}
            onClick={() => { onTabChange('runs'); if (!open) onToggleOpen(); }}
          >
            <span>运行步进轨</span>
            <em>{runs.length}</em>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'diff'}
            onClick={() => { onTabChange('diff'); if (!open) onToggleOpen(); }}
          >
            <span>回放对比 & 发布门禁</span>
            {gate && <i className="an-gate-dot" data-tone={gateInfo?.tone} />}
          </button>
        </div>

        {gate && gateInfo && (
          <div className="an-gate-pill" data-tone={gateInfo.tone}>
            <i className="an-gate-dot" data-tone={gateInfo.tone} />
            <b>{gateInfo.text}</b>
            <span>TP {gate.goldenTpTotal - gate.goldenTpMissed}/{gate.goldenTpTotal}</span>
            {gate.status === 'PASS' && canPublish && (
              <button type="button" className="an-pub-mini" disabled={publishing} onClick={onPublish}>
                {publishing ? '发布中…' : '发布新版本'}
              </button>
            )}
          </div>
        )}

        <button type="button" className="an-deck-toggle" onClick={onToggleOpen}>
          {open ? '收起底栏 ▾' : '展开底栏 ▴'}
        </button>
      </header>

      {open && (
        <div className="an-deck-body">
          {tab === 'runs' ? (
            runs.length === 0 ? (
              <p className="an-deck-empty">还没有运行记录。点击顶部「沙箱试跑」或推送数据启动第一次执行。</p>
            ) : (
              /* Cromma-Code 灵感：精密机械琴键步进轨 */
              <div className="an-seq-strip" role="listbox" aria-label="历史运行时间轴">
                {runs.map((r, idx) => {
                  const hasAlert = (r.alertCount ?? 0) > 0;
                  const t = r.asOf || r.startedAt;
                  const hm = t ? new Date(t).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
                  const keyNo = String(runs.length - idx).padStart(2, '0');
                  return (
                    <button
                      key={r.runId}
                      type="button"
                      className="an-seq-key"
                      aria-current={r.runId === activeRunId || undefined}
                      data-alert={hasAlert || undefined}
                      data-mode={r.mode}
                      onClick={() => onSelectRun(r.runId)}
                    >
                      <span className="an-seq-led" />
                      <div className="an-seq-top">
                        <em>{MODE_BADGE[r.mode] ?? r.mode}</em>
                        <code>{r.flowVersion !== null ? `v${r.flowVersion}` : `r${r.rev}`}</code>
                      </div>
                      <b className="an-seq-id">{r.runSeq ? `#${r.runSeq}` : keyNo}</b>
                      <small>{hm}</small>
                      {hasAlert && <span className="an-seq-alert">! {r.alertCount}</span>}
                    </button>
                  );
                })}
              </div>
            )
          ) : !replayDiff ? (
            <p className="an-deck-empty">尚未执行历史回放对比。修改草稿参数后点击「历史回放对比」，引擎将用冻结输入重算所有 Golden TP 与历史运行。</p>
          ) : (
            <div className="an-diff-wrap">
              <div className="an-diff-summary">
                <div className="an-matrix">
                  {replayDiff.matrix.map((m, idx) => {
                    const good = m.before === 'FP' && m.after === 'TN';
                    const bad = m.before === 'TP' && m.after === 'FN';
                    return (
                      <span key={idx} className="an-mat-cell" data-good={good || undefined} data-bad={bad || undefined}>
                        <code>{m.before} → {m.after}</code>
                        <b>{m.count}</b>
                      </span>
                    );
                  })}
                </div>
                {replayDiff.releaseGate.missing.length > 0 && (
                  <p className="an-diff-missing">缺失项：{replayDiff.releaseGate.missing.join('；')}</p>
                )}
              </div>

              <div className="an-diff-table-wrap">
                <table className="an-diff-table">
                  <thead>
                    <tr>
                      <th>实体键</th>
                      <th>规则</th>
                      <th>判定迁移</th>
                      <th>旧分值 → 新分值</th>
                      <th>说明</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(transitions.length > 0 ? transitions : replayDiff.target ? [replayDiff.target] : []).map((tr) => {
                      const bad = tr.before === 'TP' && tr.after === 'FN';
                      const good = tr.before === 'FP' && tr.after === 'TN';
                      return (
                        <tr
                          key={`${tr.runId}:${tr.ruleId}:${tr.entityKey}`}
                          data-bad={bad || undefined}
                          data-good={good || undefined}
                          onClick={() => onSelectTransition(tr)}
                        >
                          <td><code>{tr.entityKey}</code></td>
                          <td><code>{tr.ruleId}</code></td>
                          <td><span className="an-verdict">{tr.before} → {tr.after}</span></td>
                          <td className="an-tabular">{tr.oldScore ?? '—'} → <b>{tr.newScore ?? '—'}</b></td>
                          <td>{tr.why}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
