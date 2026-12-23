import { useState } from 'react';
import { CopyButton } from '../rhine/micro';
import type {
  GatewayStatus,
  ModelEntry,
  ModelSettings,
  Provider,
  ProviderApi,
  ProviderPatch,
  ProviderRuntime,
  QuotaConfig,
  QuotaGroup,
  QuotaGroupWindow,
  UsageTotals,
} from '../../../packages/contracts/src/settings';
import type { SettingsAdapter } from '../../data/settings-live';

const API_LABEL: Record<ProviderApi, string> = {
  'anthropic-messages': 'Anthropic',
  'openai-responses': 'OpenAI Responses',
  'openai-chat': 'OpenAI Chat',
};

const SOURCE_LABEL: Record<Provider['source'], string> = {
  account: '账户自配',
  local_env: 'local.env',
  external_magpie: '外置 Magpie',
};

const PROBE_LABEL: Record<QuotaConfig['probeKind'], string> = {
  none: '无主动探针（仅账本统计）',
  deepseek: 'DeepSeek 余额接口',
  openrouter: 'OpenRouter 额度接口',
  moonshot: 'Moonshot 余额接口',
  siliconflow: 'SiliconFlow 余额接口',
  openai_usage: 'OpenAI Usage（暂留）',
  external_magpie: '本机 Magpie 额度摘要',
};

const BENCH_LABEL: Record<string, string> = {
  research: '研究台',
  curriculum: '课程台',
  exploration: '探索台',
  creative: '创作台',
  engineering: '工程台',
};

const refOf = (p: Provider, m: ModelEntry) => `${p.id}/${m.id}`;

export const fmtTok = (n: number | null | undefined) => {
  if (n === null || n === undefined) return '—';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
};

export const fmtCny = (n: number | null | undefined, unknownCalls = 0) => {
  if (n === null || n === undefined) return unknownCalls > 0 ? '未知' : '¥0.00';
  return `¥${n.toFixed(n < 0.01 && n > 0 ? 4 : 2)}`;
};

function sumTokens(w: UsageTotals): number | null {
  if (w.totalCalls === 0) return 0;
  if (w.totalInputTokens === null && w.totalOutputTokens === null) return null;
  return (w.totalInputTokens ?? 0) + (w.totalOutputTokens ?? 0);
}

function fmtResetTime(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (sameDay) return `${hh}:${mm}`;
  const diffDays = (d.getTime() - now.getTime()) / 86_400_000;
  if (diffDays > 0 && diffDays <= 6) {
    const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    return `${weekdays[d.getDay()]} ${hh}:${mm}`;
  }
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`;
}

function QuotaRing({ win }: { win: QuotaGroupWindow }) {
  const pct = win.remainingPct ?? 0;
  const r = 21;
  const circ = 2 * Math.PI * r;
  const offset = circ * (1 - Math.max(0, Math.min(100, pct)) / 100);
  const tone = pct <= 15 ? 'danger' : pct <= 35 ? 'warn' : 'ok';
  const displayPct = pct >= 99.95 ? '100%' : pct >= 10 || Number.isInteger(pct) ? `${Math.round(pct)}%` : `${pct.toFixed(1)}%`;

  return (
    <div className="st-qring" title={win.resetAt ? `重置于 ${fmtResetTime(win.resetAt)}` : undefined}>
      <div className="st-qring-svg-wrap">
        <svg viewBox="0 0 52 52" className="st-qring-svg" aria-hidden="true">
          <circle cx="26" cy="26" r={r} className="st-qring-track" />
          <circle
            cx="26"
            cy="26"
            r={r}
            className={`st-qring-arc is-${tone}`}
            strokeDasharray={circ}
            strokeDashoffset={offset}
          />
        </svg>
        <span className="st-qring-val">{displayPct}</span>
      </div>
      <span className="st-qring-lbl">{win.label}</span>
    </div>
  );
}

function QuotaGroupCard({ group }: { group: QuotaGroup }) {
  const resets = group.windows
    .map(w => {
      const t = fmtResetTime(w.resetAt);
      if (!t) return null;
      return group.windows.length === 1 ? `重置于 ${t}` : `${w.label} ${t}`;
    })
    .filter(Boolean);

  const creditWin = group.windows.find(
    w => typeof w.remainingAmount === 'number' && typeof w.limitAmount === 'number' && w.limitAmount > 0,
  );

  return (
    <div className="st-qcard">
      <div className="st-qcard-left">
        <div className="st-qcard-head">
          <span className="st-qcard-eyebrow">{group.provider.toUpperCase()}</span>
          {group.plan && <span className="st-qcard-plan">{group.plan}</span>}
        </div>
        <div className="st-qcard-name">{group.name}</div>
        {resets.length > 0 && (
          <div className="st-qcard-sub">
            {group.windows.length > 1 ? `重置于 ${resets.join(' · ')}` : resets[0]}
          </div>
        )}
        {creditWin && (
          <div className="st-qcard-credit">
            {Math.round(creditWin.remainingAmount!).toLocaleString()} / {Math.round(creditWin.limitAmount!).toLocaleString()}{' '}
            {creditWin.unit === 'credits' ? '积分' : creditWin.unit ?? ''} · 剩余{' '}
            {creditWin.remainingPct !== null ? `${creditWin.remainingPct.toFixed(1)}%` : '—'}
          </div>
        )}
      </div>
      <div className="st-qcard-rings">
        {group.windows.map((w, i) => (
          <QuotaRing key={`${w.label}-${i}`} win={w} />
        ))}
      </div>
    </div>
  );
}

function ModelSelect({
  settings,
  value,
  onChange,
  follow,
  needsVision,
  disabled,
}: {
  settings: ModelSettings;
  value: string | null;
  onChange: (v: string | null) => void;
  follow?: string;
  needsVision?: boolean;
  disabled?: boolean;
}) {
  return (
    <select className="st-select" disabled={disabled} value={value ?? ''} onChange={e => onChange(e.target.value || null)}>
      {follow !== undefined && <option value="">跟随默认（{follow}）</option>}
      {settings.providers.map(p => (
        <optgroup
          key={p.id}
          label={`${p.label}${!p.enabled ? ' · 已停用' : p.keyState === 'missing' ? ' · 缺 key' : ''}`}
        >
          {p.models.map(m => (
            <option key={m.id} value={refOf(p, m)} disabled={!p.enabled || p.keyState === 'missing'}>
              {m.name}
              {m.reasoning ? ' · 思考' : ''}
              {m.vision ? ' · 看图' : needsVision ? ' · 无看图' : ''}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

function QuotaMeter({ label, used, limit, fmt }: { label: string; used: number | null; limit: number | null | undefined; fmt: (v: number | null) => string }) {
  const ratio = used !== null && limit && limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : null;
  return (
    <div className="st-meter">
      <div className="st-meter-row">
        <span>{label}</span>
        <b>
          {fmt(used)}
          {limit ? ` / ${fmt(limit)}` : ''}
        </b>
      </div>
      {ratio !== null && (
        <div className="st-bar">
          <i style={{ width: `${ratio}%` }} data-warn={ratio >= 80 ? '1' : undefined} />
        </div>
      )}
    </div>
  );
}

function ProviderTelemetry({
  provider,
  rt,
  busy,
  onProbeQuota,
}: {
  provider: Provider;
  rt: ProviderRuntime | undefined;
  busy: boolean;
  onProbeQuota: () => void;
}) {
  const now = Date.now();
  const cooldownLeft = rt?.cooldownUntil ? Math.max(0, Math.ceil((Date.parse(rt.cooldownUntil) - now) / 1000)) : 0;
  const canProbe = provider.quotaConfig.probeKind !== 'none' && provider.quotaConfig.probeKind !== 'openai_usage';
  const groups = rt?.quota?.groups ?? [];

  return (
    <div className="st-gw-block">
      {groups.length > 0 && (
        <div className="st-qdeck">
          <div className="st-qdeck-head">
            <span>平台剩余额度</span>
            {canProbe && (
              <button className="st-ghost-btn is-dark" disabled={busy} onClick={onProbeQuota}>
                {busy ? '刷新中…' : '刷新额度'}
              </button>
            )}
          </div>
          <div className="st-qdeck-grid">
            {groups.map(g => (
              <QuotaGroupCard key={g.id} group={g} />
            ))}
          </div>
        </div>
      )}

      <div className="st-gw-strip">
        <div className="st-gw-metrics">
          <QuotaMeter
            label="5h 滚动"
            used={rt ? sumTokens(rt.windows.rolling5h) : 0}
            limit={provider.quotaConfig.rolling5hTokenLimit}
            fmt={v => (v === null ? '未知' : `${fmtTok(v)} tok`)}
          />
          <QuotaMeter
            label="今日用量"
            used={rt ? sumTokens(rt.windows.day) : 0}
            limit={provider.quotaConfig.dailyTokenLimit}
            fmt={v => (v === null ? '未知' : `${fmtTok(v)} tok`)}
          />
          <QuotaMeter
            label="本月费用"
            used={rt ? (rt.windows.month.totalCostCny ?? (rt.windows.month.totalCalls === 0 ? 0 : null)) : 0}
            limit={provider.quotaConfig.monthlyBudgetCny}
            fmt={v => fmtCny(v, rt?.windows.month.unknownCalls ?? 0)}
          />
        </div>

        <div className="st-gw-meta">
          {!groups.length && rt?.quota && rt.quota.balances.length > 0 && (
            <span className="st-chip is-ok">
              余额{' '}
              {rt.quota.balances
                .map(b => {
                  const v =
                    Math.abs(b.remaining) >= 1_000_000
                      ? `${(b.remaining / 1_000_000).toFixed(2)}M`
                      : Math.abs(b.remaining) >= 10_000
                        ? `${(b.remaining / 1_000).toFixed(1)}K`
                        : Number.isInteger(b.remaining)
                          ? String(b.remaining)
                          : b.remaining.toFixed(2);
                  return `${v} ${b.unit}`;
                })
                .join(' · ')}
            </span>
          )}
          {!groups.length && rt?.quota && rt.quota.status !== 'ok' && (
            <span className="st-chip">额度探针：{rt.quota.status}</span>
          )}
          {rt?.remainingRequests !== null && rt?.remainingRequests !== undefined && (
            <span className="st-chip">限流余量 {rt.remainingRequests} req</span>
          )}
          {rt?.remainingTokens !== null && rt?.remainingTokens !== undefined && (
            <span className="st-chip">余量 {fmtTok(rt.remainingTokens)} tok</span>
          )}
          {cooldownLeft > 0 && <span className="st-chip is-err">429 冷却 · {cooldownLeft}s</span>}
          {rt && rt.windows.month.unknownCalls > 0 && (
            <span className="st-chip is-warn">本月未知计价 {rt.windows.month.unknownCalls} 次</span>
          )}
          {canProbe && !groups.length && (
            <button className="st-ghost-btn" disabled={busy} onClick={onProbeQuota}>
              {busy ? '查询中…' : '查余额/额度'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export function ModelsGatewayTab({
  api,
  settings,
  gateway,
  fallback,
  onRefresh,
  onNotify,
}: {
  api: SettingsAdapter;
  settings: ModelSettings;
  gateway: GatewayStatus | null;
  fallback: boolean;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, isError?: boolean) => void;
}) {
  const [editing, setEditing] = useState<Provider | 'new' | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [rolesOpen, setRolesOpen] = useState(true);

  const act = async (key: string, fn: () => Promise<string | void>) => {
    setBusyId(key);
    try {
      const msg = await fn();
      await onRefresh();
      if (msg) onNotify(msg);
    } catch (e) {
      onNotify((e as Error).message, true);
    } finally {
      setBusyId(null);
    }
  };

  const nameOf = (r: string | null) => {
    if (!r) return '—';
    for (const p of settings.providers) for (const m of p.models) if (refOf(p, m) === r) return m.name;
    return r;
  };
  const visionOf = (r: string | null) =>
    settings.providers.some(p => p.models.some(m => refOf(p, m) === r && m.vision));

  const rtById = new Map((gateway?.providers ?? []).map(x => [x.id, x]));
  const benches = Array.from(new Set(settings.roles.map(r => r.bench)));
  const activeProviders = settings.providers.filter(p => p.enabled && p.keyState === 'set').length;

  return (
    <div className="st-stack">
      <div className="st-kpi-bar rh-stagger">
        <div className="st-kpi">
          <span>内置轻量网关</span>
          <b className="st-kpi-val">
            <i className="st-status-dot" data-status={activeProviders > 0 ? 'ready' : 'degraded'} />
            {activeProviders > 0 ? '独立就绪' : '待配置'}
          </b>
          <small>可用供应商 {activeProviders} / {settings.providers.length} · 支持服务器零桌面部署</small>
        </div>
        <div className="st-kpi">
          <span>当前默认模型</span>
          <b className="st-mono-clip">{nameOf(settings.default)}</b>
          <small>{settings.default}</small>
        </div>
        <div className="st-kpi">
          <span>外置 Magpie</span>
          <b className="st-kpi-val">
            <i className="st-status-dot" data-status={settings.providers.some(p => p.source === 'external_magpie') ? 'ready' : 'stopped'} />
            {settings.providers.some(p => p.source === 'external_magpie') ? '本机已挂载' : '服务器模式'}
          </b>
          <small>无桌面 Magpie 时自动走内置网关路由</small>
        </div>
      </div>

      <section className="st-sec">
        <div className="st-sec-head">
          <div>
            <h3>默认模型与供应商</h3>
            <p>key 仅加密存本机数据库或 local.env，绝不回传明文</p>
          </div>
          <div className="st-sec-tools">
            <ModelSelect
              settings={settings}
              value={settings.default}
              disabled={fallback}
              onChange={v => v && void act('default', async () => { await api.setDefault(v); return `默认模型已切换为 ${nameOf(v)}`; })}
            />
            <button className="st-primary-btn" disabled={fallback} onClick={() => setEditing('new')}>
              ＋ 添加供应商
            </button>
          </div>
        </div>

        <div className="st-prov-list rh-stagger">
          {settings.providers.map(p => {
            const rt = rtById.get(p.id);
            const isSynthetic = p.source !== 'account';
            const isOpen = expanded[p.id] ?? p.models.length <= 4;
            return (
              <article key={p.id} className="st-card" data-disabled={!p.enabled ? '1' : undefined}>
                <header className="st-card-head">
                  <label className="st-toggle" title="启用或停用该供应商">
                    <input
                      type="checkbox"
                      checked={p.enabled}
                      disabled={fallback || busyId === `toggle:${p.id}`}
                      onChange={e =>
                        void act(`toggle:${p.id}`, async () => {
                          await api.patchProvider(p.id, { enabled: e.target.checked });
                          return `${p.label} 已${e.target.checked ? '启用' : '停用'}`;
                        })
                      }
                    />
                    <strong>{p.label}</strong>
                  </label>
                  <span className="st-chip">P{p.priority}</span>
                  <span className="st-chip">{SOURCE_LABEL[p.source]}</span>
                  <span className="st-chip">{API_LABEL[p.api]}</span>
                  {p.fallbackProviderId && <span className="st-chip">回退 → {p.fallbackProviderId}</span>}
                  <span className="st-chip" data-tone={p.keyState === 'set' ? 'ok' : 'err'}>
                    {p.source === 'external_magpie' ? '本机免密' : p.keyState === 'set' ? `key ${p.keyHint ?? '已配'}` : '缺 key'}
                  </span>
                  <span className="st-flex-spacer" />
                  <div className="st-row-actions">
                    {!fallback && p.source === 'account' && p.keyState === 'set' && (
                      <button
                        className="st-ghost-btn"
                        disabled={busyId === `pull:${p.id}`}
                        onClick={() =>
                          void act(`pull:${p.id}`, async () => {
                            const list = await api.fetchProviderModels(p.id);
                            if (!list.length) return '上游未返回型号清单';
                            const { added } = await api.addProviderModels(p.id, list.slice(0, 60));
                            return `已同步 ${p.label}：新增 ${added} 个型号`;
                          })
                        }
                      >
                        {busyId === `pull:${p.id}` ? '拉取中…' : '拉取型号'}
                      </button>
                    )}
                    {!fallback && (
                      <button className="st-ghost-btn" onClick={() => setEditing(p)}>
                        {isSynthetic ? '策略/定价' : '编辑'}
                      </button>
                    )}
                    {!fallback && !isSynthetic && (
                      <button
                        className="st-ghost-btn is-danger"
                        onClick={() => {
                          if (confirm(`确认删除供应商「${p.label}」？其加密 key 将一并清除。`)) {
                            void act(`del:${p.id}`, async () => {
                              await api.removeProvider(p.id);
                              return `已删除 ${p.label}`;
                            });
                          }
                        }}
                      >
                        删除
                      </button>
                    )}
                  </div>
                </header>

                <div className="st-card-suburl">
                  <code>{p.baseURL}</code>
                  {p.baseURL && <CopyButton text={p.baseURL} label="复制" copiedLabel="已复制" size="sm" aria-label={`复制 ${p.label} 地址`} />}
                </div>

                <ProviderTelemetry
                  provider={p}
                  rt={rt}
                  busy={busyId === `quota:${p.id}`}
                  onProbeQuota={() =>
                    void act(`quota:${p.id}`, async () => {
                      const q = await api.probeQuota(p.id);
                      if (q.status === 'ok') return `${p.label} 余额刷新成功`;
                      return `${p.label} 额度探针返回：${q.status}`;
                    })
                  }
                />

                <div className="st-models-wrap rh-acc" data-open={isOpen ? 'true' : undefined}>
                  <button
                    className="st-collapse-bar"
                    type="button"
                    aria-expanded={isOpen}
                    onClick={() => setExpanded(prev => ({ ...prev, [p.id]: !isOpen }))}
                  >
                    <span>
                      模型清单 · <b>{p.models.length}</b> 个
                    </span>
                    <small className="st-collapse-lbl">{isOpen ? '收起' : '展开型号与测通'} <span className="rh-acc-chev is-down" aria-hidden="true">▾</span></small>
                  </button>

                  <div className="rh-acc-body" data-open={isOpen ? 'true' : undefined}>
                    <div>
                      <table className="st-table">
                        <thead>
                          <tr>
                            <th>型号</th>
                            <th>能力</th>
                            <th>价格 ¥/M tok（入 / 出 / 缓存）</th>
                            <th style={{ width: 84 }} />
                          </tr>
                        </thead>
                        <tbody>
                          {p.models.map(m => (
                            <tr key={m.id}>
                              <td>
                                <code>{m.id}</code>
                                {m.name !== m.id && <small>{m.name}</small>}
                              </td>
                              <td>
                                <div className="st-caps">
                                  {m.reasoning && <span className="st-cap">思考</span>}
                                  {m.vision && <span className="st-cap is-vision">看图</span>}
                                  {!m.reasoning && !m.vision && <span className="st-cap is-muted">文本</span>}
                                </div>
                              </td>
                              <td>
                                {m.price ? (
                                  <span className="st-mono">
                                    {m.price.input} / {m.price.output}
                                    {m.price.cacheRead !== null ? ` / ${m.price.cacheRead}` : ''}
                                  </span>
                                ) : (
                                  <span className="st-muted">未填（记未知）</span>
                                )}
                              </td>
                              <td style={{ textAlign: 'right' }}>
                                {!fallback && (p.keyState === 'set' || p.source === 'external_magpie') && (
                                  <button
                                    className="st-ghost-btn"
                                    disabled={busyId === `test:${p.id}:${m.id}`}
                                    onClick={() =>
                                      void act(`test:${p.id}:${m.id}`, async () => {
                                        const t = await api.testProvider(p.id, m.id);
                                        if (!t.ok) throw new Error(`${m.id} 测通失败：${t.error ?? '未知原因'}`);
                                        return `${p.label} / ${m.id} 连通 · ${t.ms} ms`;
                                      })
                                    }
                                  >
                                    {busyId === `test:${p.id}:${m.id}` ? '…' : '测通'}
                                  </button>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      </section>

      <section className="st-sec">
        <div className="st-sec-head">
          <div>
            <h3>全工作台角色分配</h3>
            <p>换型号从下一个新会话起生效，正在运行的任务不受影响</p>
          </div>
          <button className="st-ghost-btn" onClick={() => setRolesOpen(v => !v)}>
            {rolesOpen ? '收起角色表 ▴' : `展开全部 ${settings.roles.length} 个角色 ▾`}
          </button>
        </div>

        {rolesOpen && (
          <div className="st-role-grid rh-stagger">
            {benches.map(bench => (
              <div key={bench} className="st-panel">
                <div className="st-panel-title">{BENCH_LABEL[bench] ?? bench}</div>
                <div className="st-role-list">
                  {settings.roles
                    .filter(r => r.bench === bench)
                    .map(r => (
                      <div key={`${r.bench}:${r.role}`} className="st-role-item">
                        <div className="st-role-lbl">
                          <span>{r.label}</span>
                          {r.needsVision && !visionOf(r.model ?? settings.default) && (
                            <em className="st-flag">需看图模型</em>
                          )}
                        </div>
                        <ModelSelect
                          settings={settings}
                          value={r.model}
                          follow={nameOf(settings.default)}
                          needsVision={r.needsVision}
                          disabled={fallback && r.bench !== 'creative'}
                          onChange={v =>
                            void act(`role:${r.bench}:${r.role}`, async () => {
                              await api.setRole(r.bench, r.role, v);
                              return `${r.label} → ${v ? nameOf(v) : '跟随默认'}`;
                            })
                          }
                        />
                      </div>
                    ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {editing && (
        <ProviderForm
          initial={editing === 'new' ? null : editing}
          allProviders={settings.providers}
          onCancel={() => setEditing(null)}
          onSave={async body => {
            await act('save-provider', async () => {
              if (editing === 'new') {
                await api.addProvider(body as Parameters<SettingsAdapter['addProvider']>[0]);
                setEditing(null);
                return '供应商已新增';
              }
              await api.patchProvider(editing.id, body);
              setEditing(null);
              return `已更新 ${editing.label}`;
            });
          }}
        />
      )}
    </div>
  );
}

type ModelDraft = {
  id: string;
  name: string;
  contextWindow: string;
  vision: boolean;
  reasoning: boolean;
  priceInput: string;
  priceOutput: string;
  priceCache: string;
};

type Draft = {
  label: string;
  api: ProviderApi;
  baseURL: string;
  apiKey: string;
  enabled: boolean;
  priority: string;
  fallbackProviderId: string | null;
  probeKind: QuotaConfig['probeKind'];
  monthlyBudgetCny: string;
  dailyTokenLimit: string;
  rolling5hTokenLimit: string;
  models: ModelDraft[];
};

const blankModel = (): ModelDraft => ({
  id: '',
  name: '',
  contextWindow: '',
  vision: false,
  reasoning: false,
  priceInput: '',
  priceOutput: '',
  priceCache: '',
});

const toModelDraft = (m: ModelEntry): ModelDraft => ({
  id: m.id,
  name: m.name,
  contextWindow: m.contextWindow !== null ? String(m.contextWindow) : '',
  vision: m.vision,
  reasoning: m.reasoning,
  priceInput: m.price ? String(m.price.input) : '',
  priceOutput: m.price ? String(m.price.output) : '',
  priceCache: m.price && m.price.cacheRead !== null ? String(m.price.cacheRead) : '',
});

const parseOptionalNonNeg = (raw: string): { ok: true; value: number | null } | { ok: false } => {
  const t = raw.trim();
  if (!t) return { ok: true, value: null };
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? { ok: true, value: n } : { ok: false };
};

const parseOptionalInt = (raw: string, min = 0): { ok: true; value: number | null } | { ok: false } => {
  const t = raw.trim();
  if (!t) return { ok: true, value: null };
  const n = Number(t);
  return Number.isInteger(n) && n >= min ? { ok: true, value: n } : { ok: false };
};

function ProviderForm({
  initial,
  allProviders,
  onCancel,
  onSave,
}: {
  initial: Provider | null;
  allProviders: Provider[];
  onCancel: () => void;
  onSave: (body: ProviderPatch) => Promise<void>;
}) {
  const isSynthetic = Boolean(initial && initial.source !== 'account');
  const [d, setD] = useState<Draft>(() => ({
    label: initial?.label ?? '',
    api: initial?.api ?? 'openai-chat',
    baseURL: initial?.baseURL ?? '',
    apiKey: '',
    enabled: initial?.enabled ?? true,
    priority: String(initial?.priority ?? 100),
    fallbackProviderId: initial?.fallbackProviderId ?? null,
    probeKind: initial?.quotaConfig.probeKind ?? 'none',
    monthlyBudgetCny: initial?.quotaConfig.monthlyBudgetCny != null ? String(initial.quotaConfig.monthlyBudgetCny) : '',
    dailyTokenLimit: initial?.quotaConfig.dailyTokenLimit != null ? String(initial.quotaConfig.dailyTokenLimit) : '',
    rolling5hTokenLimit: initial?.quotaConfig.rolling5hTokenLimit != null ? String(initial.quotaConfig.rolling5hTokenLimit) : '',
    models: initial?.models.length ? initial.models.map(toModelDraft) : [blankModel()],
  }));
  const [formErr, setFormErr] = useState('');
  const [busy, setBusy] = useState(false);

  const setModel = (i: number, patch: Partial<ModelDraft>) =>
    setD(x => ({ ...x, models: x.models.map((m, j) => (j === i ? { ...m, ...patch } : m)) }));

  const validModels = d.models.filter(m => m.id.trim());
  const ok = isSynthetic
    ? true
    : Boolean(d.label.trim() && /^https?:\/\//.test(d.baseURL) && validModels.length && (initial || d.apiKey.length >= 8));

  const submit = async () => {
    setFormErr('');
    const pParsed = parseOptionalInt(d.priority, 0);
    if (!pParsed.ok || pParsed.value === null || pParsed.value > 9999) {
      setFormErr('网关优先级必须是 0–9999 的整数。');
      return;
    }
    const mb = parseOptionalNonNeg(d.monthlyBudgetCny);
    const dl = parseOptionalInt(d.dailyTokenLimit, 0);
    const rl = parseOptionalInt(d.rolling5hTokenLimit, 0);
    if (!mb.ok || !dl.ok || !rl.ok) {
      setFormErr('预算或 Token 上限格式无效，请填写非负数字。');
      return;
    }
    const parsedModels: ModelEntry[] = [];
    for (const m of validModels) {
      const cw = parseOptionalInt(m.contextWindow, 1);
      const pi = parseOptionalNonNeg(m.priceInput);
      const po = parseOptionalNonNeg(m.priceOutput);
      const pc = parseOptionalNonNeg(m.priceCache);
      if (!cw.ok || !pi.ok || !po.ok || !pc.ok) {
        setFormErr(`型号 ${m.id.trim()} 的上下文或价格格式无效。`);
        return;
      }
      if ((pi.value === null) !== (po.value === null)) {
        setFormErr(`型号 ${m.id.trim()} 的输入/输出单价需同时填写或同时留空。`);
        return;
      }
      parsedModels.push({
        id: m.id.trim(),
        name: m.name.trim() || m.id.trim(),
        contextWindow: cw.value,
        vision: m.vision,
        reasoning: m.reasoning,
        price: pi.value === null ? null : { input: pi.value, output: po.value ?? 0, cacheRead: pc.value },
      });
    }

    setBusy(true);
    try {
      const qc: QuotaConfig = {
        probeKind: d.probeKind,
        monthlyBudgetCny: mb.value,
        dailyTokenLimit: dl.value,
        rolling5hTokenLimit: rl.value,
      };
      if (isSynthetic) {
        await onSave({
          enabled: d.enabled,
          priority: pParsed.value,
          fallbackProviderId: d.fallbackProviderId || null,
          quotaConfig: qc,
          models: parsedModels,
        });
      } else {
        await onSave({
          label: d.label.trim(),
          api: d.api,
          baseURL: d.baseURL.trim(),
          enabled: d.enabled,
          priority: pParsed.value,
          fallbackProviderId: d.fallbackProviderId || null,
          quotaConfig: qc,
          models: parsedModels,
          ...(d.apiKey.trim() ? { apiKey: d.apiKey.trim() } : {}),
        });
      }
    } finally {
      setBusy(false);
      setD(x => ({ ...x, apiKey: '' }));
    }
  };

  const fallbackOptions = allProviders.filter(p => !initial || p.id !== initial.id);

  return (
    <div className="st-modal-scrim" onClick={e => { if (e.target === e.currentTarget) onCancel(); }}>
      <div className="st-form rh-pop-in" role="dialog" aria-label={initial ? `编辑供应商 ${initial.label}` : '添加供应商'}>
        <h3>{initial ? `${isSynthetic ? '策略与定价' : '编辑供应商'} · ${initial.label}` : '添加供应商'}</h3>
        {formErr && <p className="st-err" role="alert">{formErr}</p>}
        <div className="st-grid">
          {!isSynthetic && (
            <>
              <label>
                名称
                <input value={d.label} onChange={e => setD({ ...d, label: e.target.value })} placeholder="例如 DeepSeek 官方 / OpenRouter" />
              </label>
              <label>
                接口协议
                <select value={d.api} onChange={e => setD({ ...d, api: e.target.value as ProviderApi })}>
                  {Object.entries(API_LABEL).map(([k, v]) => (
                    <option key={k} value={k}>{v}</option>
                  ))}
                </select>
              </label>
              <label className="st-wide">
                地址 baseURL
                <input value={d.baseURL} onChange={e => setD({ ...d, baseURL: e.target.value })} placeholder="https://api.deepseek.com/v1" />
              </label>
              <label className="st-wide">
                API Key（只进不出）
                <input
                  type="password"
                  autoComplete="new-password"
                  spellCheck={false}
                  value={d.apiKey}
                  onChange={e => setD({ ...d, apiKey: e.target.value })}
                  placeholder={initial ? `留空表示不修改（当前 ${initial.keyHint ?? '已配置'}）` : '加密存入本机数据库，页面不再显示'}
                />
              </label>
            </>
          )}
          <label>
            网关优先级（0–9999，越小越优先）
            <input inputMode="numeric" value={d.priority} onChange={e => setD({ ...d, priority: e.target.value })} />
          </label>
          <label>
            限流/故障回退供应商
            <select
              value={d.fallbackProviderId ?? ''}
              onChange={e => setD({ ...d, fallbackProviderId: e.target.value || null })}
            >
              <option value="">不指定（按优先级自动扫描）</option>
              {fallbackOptions.map(p => (
                <option key={p.id} value={p.id}>{p.label} ({p.id})</option>
              ))}
            </select>
          </label>
          <label>
            主动余额/额度探针
            <select
              value={d.probeKind}
              onChange={e => setD({ ...d, probeKind: e.target.value as QuotaConfig['probeKind'] })}
            >
              {Object.entries(PROBE_LABEL).map(([k, v]) => (
                <option key={k} value={k}>{v}</option>
              ))}
            </select>
          </label>
          <label>
            月度预算提示上限（¥ CNY）
            <input
              inputMode="decimal"
              value={d.monthlyBudgetCny}
              onChange={e => setD({ ...d, monthlyBudgetCny: e.target.value })}
              placeholder="留空不设提示"
            />
          </label>
          <label>
            5h 滚动 Token 窗口上限
            <input
              inputMode="numeric"
              value={d.rolling5hTokenLimit}
              onChange={e => setD({ ...d, rolling5hTokenLimit: e.target.value })}
              placeholder="例如 5000000"
            />
          </label>
          <label>
            每日 Token 提示上限
            <input
              inputMode="numeric"
              value={d.dailyTokenLimit}
              onChange={e => setD({ ...d, dailyTokenLimit: e.target.value })}
              placeholder="例如 20000000"
            />
          </label>
        </div>

        <table className="st-table st-edit">
          <thead>
            <tr>
              <th>型号 id</th>
              <th>显示名</th>
              <th>上下文</th>
              <th>思考</th>
              <th>看图</th>
              <th>¥ 入/M</th>
              <th>¥ 出/M</th>
              <th>¥ 缓存/M</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {d.models.map((m, i) => (
              <tr key={i}>
                <td><input value={m.id} disabled={isSynthetic} onChange={e => setModel(i, { id: e.target.value })} placeholder="deepseek-v4.1-flash" /></td>
                <td><input value={m.name} disabled={isSynthetic} onChange={e => setModel(i, { name: e.target.value })} /></td>
                <td><input inputMode="numeric" disabled={isSynthetic} value={m.contextWindow} onChange={e => setModel(i, { contextWindow: e.target.value })} /></td>
                <td><input type="checkbox" disabled={isSynthetic} checked={m.reasoning} onChange={e => setModel(i, { reasoning: e.target.checked })} /></td>
                <td><input type="checkbox" disabled={isSynthetic} checked={m.vision} onChange={e => setModel(i, { vision: e.target.checked })} /></td>
                <td><input inputMode="decimal" value={m.priceInput} onChange={e => setModel(i, { priceInput: e.target.value })} /></td>
                <td><input inputMode="decimal" value={m.priceOutput} onChange={e => setModel(i, { priceOutput: e.target.value })} /></td>
                <td><input inputMode="decimal" value={m.priceCache} onChange={e => setModel(i, { priceCache: e.target.value })} /></td>
                <td>
                  {!isSynthetic && (
                    <button className="st-ghost-btn" onClick={() => setD(x => ({ ...x, models: x.models.filter((_, j) => j !== i) }))}>×</button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        <footer>
          {!isSynthetic && (
            <button className="st-ghost-btn" onClick={() => setD(x => ({ ...x, models: [...x.models, blankModel()] }))}>
              ＋ 加一行型号
            </button>
          )}
          <span />
          <button className="st-ghost-btn" onClick={onCancel}>取消</button>
          <button className="st-primary-btn" disabled={!ok || busy} onClick={() => void submit()}>
            {busy ? '保存中…' : '保存'}
          </button>
        </footer>
      </div>
    </div>
  );
}
