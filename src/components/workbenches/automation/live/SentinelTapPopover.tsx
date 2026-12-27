import { useEffect, useState } from 'react';
import {
  autoApi,
  type AutoScalar,
  type AutoSentinelView,
  type AutoTap,
} from '../../../../data/automation-live';

const LOSS_TITLE: Record<string, string> = {
  AGGREGATION_DROPS_GRANULARITY: '分组聚合会吞掉单行原始明细',
  FILTER_DROPS_NEAR_MISS: '过滤条件吞掉了临界近失样本',
  FILTER_DROPS_OUTLIER: '过滤条件吞掉了离群极值记录',
  COLUMN_OVERWRITTEN: '关键观测列被不可逆覆盖',
  DEDUP_DROPS_CONFLICTING_ROWS: '去重淘汰了存在数值冲突的同键行',
};

export type SentinelPopoverProps = {
  dossierId: string;
  runId: string | null;
  readonly: boolean;
  mode:
    | { kind: 'sentinel'; nodeId: string; sentinel: AutoSentinelView; existingTap?: AutoTap | null }
    | { kind: 'tap'; nodeId: string; tap: AutoTap };
  onClose: () => void;
  onAttachTap: (nodeId: string, sentinel: AutoSentinelView) => Promise<void>;
  onToggleSuppress: (sentinel: AutoSentinelView) => Promise<void>;
  onDetachTap?: (tapId: string) => Promise<void>;
};

export default function SentinelTapPopover(props: SentinelPopoverProps) {
  const { dossierId, runId, readonly, mode, onClose, onAttachTap, onToggleSuppress, onDetachTap } = props;
  const [busy, setBusy] = useState(false);
  const [rows, setRows] = useState<{ _row_uid: string; values: Record<string, AutoScalar> }[]>([]);
  const [tapState, setTapState] = useState<string>('');
  const [dropped, setDropped] = useState(0);
  const [loadingRows, setLoadingRows] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (mode.kind !== 'tap' || !runId) return;
    let alive = true;
    setLoadingRows(true);
    setErr('');
    void autoApi
      .getTapRows(dossierId, runId, mode.nodeId, mode.tap.id)
      .then((res) => {
        if (!alive) return;
        setTapState(res.state);
        setDropped(res.droppedRows);
        setRows(res.page?.items ?? []);
      })
      .catch((e) => { if (alive) setErr(e instanceof Error ? e.message : '读取旁路存证失败'); })
      .finally(() => { if (alive) setLoadingRows(false); });
    return () => { alive = false; };
  }, [dossierId, runId, mode]);

  const runAction = async (fn: () => Promise<void>) => {
    setBusy(true);
    setErr('');
    try {
      await fn();
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : '操作未成功');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="an-pop-backdrop" onClick={onClose}>
      <section className="an-pop" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
        <header className="an-pop-head">
          <span className="an-pop-tag" data-kind={mode.kind}>
            {mode.kind === 'sentinel' ? '信息丢失哨兵' : 'SIDE-TAP 旁路存证'}
          </span>
          <strong>
            {mode.kind === 'sentinel'
              ? LOSS_TITLE[mode.sentinel.key.code] ?? mode.sentinel.key.code
              : `${mode.tap.id} · ${mode.tap.at}`}
          </strong>
          <button type="button" onClick={onClose}>关闭 ×</button>
        </header>

        {mode.kind === 'sentinel' ? (
          <div className="an-pop-body">
            <div className="an-pop-kv">
              <span>节点 <code>{mode.nodeId}</code></span>
              <span>字段 <code>{mode.sentinel.key.field}</code></span>
              <span>丢失比 <b>{mode.sentinel.count} / {mode.sentinel.denominator}</b></span>
              <span>建议挂点 <code>{mode.sentinel.recommendedAt}</code></span>
            </div>
            <div className="an-loss-meter" aria-hidden="true">
              <i style={{ width: `${Math.min(100, Math.round((mode.sentinel.count / Math.max(1, mode.sentinel.denominator)) * 100))}%` }} />
            </div>
            <p className="an-pop-why">{mode.sentinel.why}</p>
            {mode.sentinel.sampleUids.length > 0 && (
              <div className="an-pop-samples">
                <small>示例丢失记录 UID</small>
                <div>{mode.sentinel.sampleUids.map(u => <code key={u}>{u.slice(0, 14)}</code>)}</div>
              </div>
            )}
            {err && <p className="an-pop-err">{err}</p>}
            {!readonly && (
              <div className="an-pop-actions">
                {!mode.existingTap && (
                  <button
                    type="button"
                    className="rh-btn is-accent"
                    disabled={busy}
                    onClick={() => void runAction(() => onAttachTap(mode.nodeId, mode.sentinel))}
                  >
                    在此处挂载旁路支管（Side-Tap 存证）
                  </button>
                )}
                <button
                  type="button"
                  className="rh-btn"
                  disabled={busy}
                  onClick={() => void runAction(() => onToggleSuppress(mode.sentinel))}
                >
                  {mode.sentinel.suppressed ? '恢复黄灯提示' : '已知晓，忽略此提示'}
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="an-pop-body">
            <div className="an-pop-kv">
              <span>节点 <code>{mode.nodeId}</code></span>
              <span>挂点 <code>{mode.tap.at}</code></span>
              <span>保留 <b>{mode.tap.ttlDays} 天</b></span>
              {tapState && <span>状态 <code>{tapState}</code>{dropped > 0 ? `（丢弃 ${dropped} 行）` : ''}</span>}
            </div>
            {loadingRows ? (
              <p className="an-l2-empty">正在读取 CAS 旁路归档…</p>
            ) : err ? (
              <p className="an-pop-err">{err}</p>
            ) : rows.length === 0 ? (
              <p className="an-l2-empty">本次运行暂无旁路落盘行（挂管后跑一次试跑或实跑即可查看真实留存记录）</p>
            ) : (
              <div className="an-tap-table-wrap">
                <table className="an-tap-table">
                  <thead>
                    <tr>
                      <th>_row_uid</th>
                      {Object.keys(rows[0].values).slice(0, 6).map(k => <th key={k}>{k}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.slice(0, 20).map(r => (
                      <tr key={r._row_uid}>
                        <td><code>{r._row_uid.slice(0, 10)}</code></td>
                        {Object.keys(rows[0].values).slice(0, 6).map(k => (
                          <td key={k}>{r.values[k] === null || r.values[k] === undefined ? '—' : String(r.values[k])}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {!readonly && onDetachTap && (
              <div className="an-pop-actions">
                <button
                  type="button"
                  className="rh-btn"
                  disabled={busy}
                  onClick={() => void runAction(() => onDetachTap(mode.tap.id))}
                >
                  拆除这条旁路支管
                </button>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
