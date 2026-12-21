import { useState } from 'react';
import type { UsageQuery, UsageSummary } from '../../../packages/contracts/src/settings';
import type { CleanInput, StorageView } from '../../../packages/contracts/src/infra';
import type { SettingsAdapter } from '../../data/settings-live';
import { fmtCny, fmtTok } from './ModelsGatewayTab';
import { fmtBytes } from './DepsInfraTab';

const RANGE_LABELS: Record<UsageQuery['range'], string> = {
  '24h': '近 24 小时',
  '7d': '近 7 天',
  '30d': '近 30 天',
  all: '全部时间',
};

const GROUP_LABELS: Record<UsageQuery['groupBy'], string> = {
  provider: '按供应商',
  model: '按模型',
  bench: '按工作台',
  purpose: '按用途',
  dossier: '按档案',
};

const DIR_LABELS: Record<string, { label: string; note?: string }> = {
  vendor_root: { label: '开源依赖根目录 (vendor/)', note: 'OpenMAIC / kimodo.cpp / Mesh2Motion 等统一收纳位' },
  vendor_openmaic: { label: 'OpenMAIC 开源仓' },
  vendor_kimodo: { label: 'kimodo.cpp 源码与权重' },
  vendor_mesh2motion: { label: 'Mesh2Motion 动作缓存' },
  cv_venv: { label: 'CV Python 虚拟环境 (cv-venv)' },
  creative_vault: { label: '创作台资产库 (creative-vault)' },
  evidence: { label: '研究证据库 (evidence)' },
  junk: { label: '研究复盘废料留档 (junk)', note: '永久保留供复盘打磨，自动清理绝不触碰' },
  chrome_profile: { label: '专用 Chrome 隔离配置 (chrome-profile)' },
  papers: { label: '文献 PDF 缓存 (papers)' },
  state_root: { label: '运行状态目录 (state)' },
};

export function UsageTab({
  usage,
  query,
  loading,
  onChangeQuery,
}: {
  usage: UsageSummary | null;
  query: UsageQuery;
  loading: boolean;
  onChangeQuery: (q: UsageQuery) => void;
}) {
  return (
    <div className="st-stack">
      <div className="st-toolbar">
        <div className="st-seg">
          {(['24h', '7d', '30d', 'all'] as const).map(r => (
            <button
              key={r}
              className={`rh-btn ${query.range === r ? 'is-solid' : ''}`}
              onClick={() => onChangeQuery({ ...query, range: r })}
            >
              {RANGE_LABELS[r]}
            </button>
          ))}
        </div>
        <div className="st-seg">
          {(['provider', 'model', 'bench', 'purpose', 'dossier'] as const).map(g => (
            <button
              key={g}
              className={`rh-btn ${query.groupBy === g ? 'is-solid' : ''}`}
              onClick={() => onChangeQuery({ ...query, groupBy: g })}
            >
              {GROUP_LABELS[g]}
            </button>
          ))}
        </div>
      </div>

      {loading && !usage ? (
        <p className="rh-micro">汇总账本中…</p>
      ) : !usage ? (
        <p className="rh-micro">暂无用量数据。</p>
      ) : (
        <>
          <div className="st-kpi-bar">
            <div className="st-kpi">
              <span>已知花费</span>
              <b>{fmtCny(usage.totalCostCny, usage.unknownCalls)}</b>
              <small>未知计价不折算为 0</small>
            </div>
            <div className="st-kpi">
              <span>调用总次</span>
              <b>{usage.totalCalls}</b>
              <small>{usage.unknownCalls > 0 ? `其中 ${usage.unknownCalls} 次用量/单价未知` : '全部调用已计量'}</small>
            </div>
            <div className="st-kpi">
              <span>输入 / 输出 Token</span>
              <b>
                {fmtTok(usage.totalInputTokens)} / {fmtTok(usage.totalOutputTokens)}
              </b>
              <small>缓存读取：{fmtTok(usage.totalCacheReadTokens)}</small>
            </div>
          </div>

          <section className="st-sec">
            <h3>
              <b>01</b>
              {GROUP_LABELS[query.groupBy]}明细
              <small>截至 {usage.asOf.replace('T', ' ').slice(0, 19)} UTC · 来自统一账本 usage_record</small>
            </h3>
            {usage.rows.length === 0 ? (
              <p className="rh-micro">该时间范围内暂无记录。</p>
            ) : (
              <table className="st-models">
                <thead>
                  <tr>
                    <th>{GROUP_LABELS[query.groupBy].replace('按', '')}</th>
                    <th>调用</th>
                    <th>未知</th>
                    <th>输入 Token</th>
                    <th>输出 Token</th>
                    <th>缓存读</th>
                    <th>已知花费</th>
                  </tr>
                </thead>
                <tbody>
                  {usage.rows.map((row, idx) => (
                    <tr key={`${row.key ?? 'null'}-${idx}`}>
                      <td>
                        <strong>{row.label || row.key || '（未归类）'}</strong>
                        {row.label && row.key && row.label !== row.key && <small>{row.key}</small>}
                      </td>
                      <td>{row.totalCalls}</td>
                      <td>{row.unknownCalls > 0 ? <span className="st-flag">{row.unknownCalls}</span> : '0'}</td>
                      <td>{fmtTok(row.totalInputTokens)}</td>
                      <td>{fmtTok(row.totalOutputTokens)}</td>
                      <td>{fmtTok(row.totalCacheReadTokens)}</td>
                      <td>
                        <strong>{fmtCny(row.totalCostCny, row.unknownCalls)}</strong>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        </>
      )}
    </div>
  );
}

export function StorageTab({
  api,
  storage,
  onReload,
  onNotify,
}: {
  api: SettingsAdapter;
  storage: StorageView | null;
  onReload: () => Promise<void>;
  onNotify: (msg: string, isError?: boolean) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);

  const clean = async (kind: CleanInput['kind'], label: string) => {
    if (!confirm(`确认安全清理「${label}」？仅清理当前账号已结束任务的临时文件，绝不会触碰 junk 留档、资产库或用户目录。`)) return;
    setBusy(kind);
    try {
      const res = await api.cleanStorage(kind);
      await onReload();
      onNotify(`已清理 ${res.files} 个临时文件（释放 ${fmtBytes(res.bytes)}，安全跳过 ${res.skipped} 项）`);
    } catch (e) {
      onNotify((e as Error).message, true);
    } finally {
      setBusy(null);
    }
  };

  if (!storage) return <p className="rh-micro">扫描目录中…</p>;
  const maxBytes = Math.max(1, ...storage.directories.map(d => d.bytes ?? 0));

  return (
    <div className="st-stack">
      <div className="st-kpi-bar">
        <div className="st-kpi">
          <span>部署模式</span>
          <b>{storage.mode === 'local_mac' ? '本机 macOS 开发态' : '无头服务器模式'}</b>
          <small>工作目录：{storage.cwd}</small>
        </div>
        <div className="st-kpi">
          <span>本地数据库端口</span>
          <b>:{storage.dbPort}</b>
          <small>当前账号：{storage.accountId.slice(0, 8)}…</small>
        </div>
      </div>

      <section className="st-sec">
        <h3>
          <b>01</b>核心目录磁盘占用<small>开源依赖目录与工作台数据目录分布</small>
          <button className="rh-btn" onClick={() => void onReload()}>重新扫描</button>
        </h3>
        <div className="st-dep-list">
          {storage.directories.map(dir => {
            const meta = DIR_LABELS[dir.id] ?? { label: dir.id };
            const pct = dir.bytes ? Math.max(2, Math.round((dir.bytes / maxBytes) * 100)) : 0;
            return (
              <div key={dir.id} className="st-storage-row">
                <div className="st-storage-head">
                  <strong>{meta.label}</strong>
                  <span className="st-flex-spacer" />
                  <code>{fmtBytes(dir.bytes)}</code>
                </div>
                <div className="st-bar">
                  <i style={{ width: `${pct}%` }} />
                </div>
                <div className="st-storage-foot">
                  <code className="st-path">{dir.path}</code>
                  {meta.note && <span className="rh-micro">{meta.note}</span>}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <section className="st-sec">
        <h3>
          <b>02</b>安全临时缓存清理<small>严格限定已完成任务的临时/预览目录；绝不触碰 junk 留档、研究证据与素材库</small>
        </h3>
        <div className="st-clean-row">
          <button
            className="rh-btn"
            disabled={busy !== null}
            onClick={() => void clean('completed_temp', '已完成任务临时文件')}
          >
            {busy === 'completed_temp' ? '清理中…' : '清理已完成任务临时文件'}
          </button>
          <button
            className="rh-btn"
            disabled={busy !== null}
            onClick={() => void clean('completed_preview', '已完成任务预览缓存')}
          >
            {busy === 'completed_preview' ? '清理中…' : '清理预览缓存'}
          </button>
        </div>
      </section>
    </div>
  );
}
