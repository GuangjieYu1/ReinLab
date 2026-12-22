import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Settings } from 'lucide-react';
import type { GatewayStatus, ModelSettings, UsageQuery, UsageSummary } from '../../../packages/contracts/src/settings';
import type { Dependency, Integration, StorageView } from '../../../packages/contracts/src/infra';
import { createSettingsAdapter, type SettingsAdapter } from '../../data/settings-live';
import { ModelsGatewayTab } from './ModelsGatewayTab';
import { DepsInfraTab } from './DepsInfraTab';
import { IntegrationsTab } from './IntegrationsTab';
import { StorageTab, UsageTab } from './UsageStorageTabs';
import '../../styles/rhine.css';
import './settings.css';

// 设置总控台（PRD 56 / 56a）：
// 01 模型与网关（Lite Magpie）· 02 开源依赖与服务 · 03 集成与密钥 · 04 花费与用量 · 05 存储与环境

type TabId = 'models' | 'deps' | 'integrations' | 'usage' | 'storage';

const TABS: { id: TabId; code: string; label: string; sub: string }[] = [
  { id: 'models', code: '01', label: '模型与网关', sub: '默认 · 角色 · 供应商与额度' },
  { id: 'deps', code: '02', label: '依赖与服务', sub: '17 项开源项目 · 启停 · 基线' },
  { id: 'integrations', code: '03', label: '集成与密钥', sub: '外围 Key · Chrome 9223 · MCP' },
  { id: 'usage', code: '04', label: '花费与用量', sub: '统一账本 · 未知单独标出' },
  { id: 'storage', code: '05', label: '存储与环境', sub: '目录占用 · 安全缓存清理' },
];

export function SettingsButton({ className }: { className?: string }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    document.body.classList.toggle('ibx-lock', open);
    return () => document.body.classList.remove('ibx-lock');
  }, [open]);
  return (
    <>
      <button className={`ibx-open ${className ?? ''}`} onClick={() => setOpen(true)} aria-label="设置">
        <Settings size={14} /> 设置
      </button>
      {open && createPortal(<SettingsPanel onClose={() => setOpen(false)} />, document.body)}
    </>
  );
}

export default function SettingsPanel({
  onClose,
  adapter = createSettingsAdapter(),
  standalone = false,
}: {
  onClose: () => void;
  adapter?: SettingsAdapter;
  standalone?: boolean;
}) {
  const [api] = useState(adapter);
  const [tab, setTab] = useState<TabId>('models');
  const [modelData, setModelData] = useState<{ settings: ModelSettings; fallback: boolean } | null>(null);
  const [gateway, setGateway] = useState<GatewayStatus | null>(null);
  const [deps, setDeps] = useState<Dependency[] | null>(null);
  const [integrations, setIntegrations] = useState<Integration[] | null>(null);
  const [usageQuery, setUsageQuery] = useState<UsageQuery>({ range: '7d', groupBy: 'provider' });
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [storage, setStorage] = useState<StorageView | null>(null);
  const [infraDenied, setInfraDenied] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const bodyRef = useRef<HTMLElement | null>(null);

  const notify = useCallback((msg: string, isError = false) => {
    if (isError) {
      setError(msg);
      setNote('');
    } else {
      setNote(msg);
      setError('');
    }
  }, []);

  const loadModels = useCallback(async () => {
    const res = await api.load();
    setModelData(res);
    if (!res.fallback) {
      const gw = await api.gatewayStatus().catch(() => null);
      setGateway(gw);
    }
  }, [api]);

  const loadDeps = useCallback(
    async (force = false) => {
      try {
        const res = await api.dependencies(force);
        setDeps(res.dependencies);
        setInfraDenied(null);
      } catch (e) {
        const err = e as { status?: number; message?: string };
        if (err.status === 403) setInfraDenied(err.message || '当前账号无主机管理权限（需管理员账号）。');
        else throw e;
      }
    },
    [api],
  );

  const loadIntegrations = useCallback(async () => {
    try {
      const res = await api.integrations();
      setIntegrations(res.items);
      setInfraDenied(null);
    } catch (e) {
      const err = e as { status?: number; message?: string };
      if (err.status === 403) setInfraDenied(err.message || '当前账号无主机管理权限。');
      else throw e;
    }
  }, [api]);

  const loadUsage = useCallback(
    async (q: UsageQuery) => {
      setUsageLoading(true);
      try {
        setUsage(await api.usageSummary(q));
      } finally {
        setUsageLoading(false);
      }
    },
    [api],
  );

  const loadStorage = useCallback(async () => {
    try {
      setStorage(await api.storage());
      setInfraDenied(null);
    } catch (e) {
      const err = e as { status?: number; message?: string };
      if (err.status === 403) setInfraDenied(err.message || '当前账号无主机管理权限。');
      else throw e;
    }
  }, [api]);

  useEffect(() => {
    void loadModels().catch(e => notify((e as Error).message, true));
    // 预热依赖角标（不阻断首屏）
    void loadDeps(false).catch(() => undefined);
  }, [loadModels, loadDeps, notify]);

  useEffect(() => {
    setError('');
    setNote('');
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [tab]);

  useEffect(() => {
    if (tab === 'deps' && deps === null) void loadDeps(false).catch(e => notify((e as Error).message, true));
    if (tab === 'integrations' && integrations === null) void loadIntegrations().catch(e => notify((e as Error).message, true));
    if (tab === 'usage') void loadUsage(usageQuery).catch(e => notify((e as Error).message, true));
    if (tab === 'storage' && storage === null) void loadStorage().catch(e => notify((e as Error).message, true));
  }, [tab, deps, integrations, storage, usageQuery, loadDeps, loadIntegrations, loadUsage, loadStorage, notify]);

  useEffect(() => {
    if (standalone) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, standalone]);

  const issueCount = (deps ?? []).filter(d => d.status === 'error' || d.status === 'degraded' || d.status === 'missing').length;
  const currentTab = TABS.find(t => t.id === tab)!;

  const panel = (
    <section className={`ibx st ${standalone ? 'st-standalone' : ''}`} role="dialog" aria-modal={!standalone} aria-label="系统设置总控">
      <header className="ibx-head">
        <span className="ibx-mark">SET</span>
        <div className="ibx-title">
          <strong>设置总控 · {currentTab.label}</strong>
          <span>{currentTab.sub}</span>
        </div>
        <button className="st-close" onClick={onClose} aria-label="关闭设置">
          {standalone ? '返回工作台' : <>关闭<kbd>Esc</kbd></>}
        </button>
      </header>

      <div className="st-shell">
        <nav className="st-nav" aria-label="设置分区">
          {TABS.map(item => (
            <button
              key={item.id}
              className={`st-nav-item ${tab === item.id ? 'is-active' : ''}`}
              onClick={() => setTab(item.id)}
            >
              <b>{item.code}</b>
              <div>
                <span>{item.label}</span>
                <small>{item.sub}</small>
              </div>
              {item.id === 'deps' && issueCount > 0 && <em className="st-nav-badge">{issueCount}</em>}
            </button>
          ))}
        </nav>

        <main className="st-body" ref={bodyRef}>
          {modelData?.fallback && (
            <p className="st-warn" role="status">
              后端新版设置接口尚未就绪：当前处于兼容只读模式。
            </p>
          )}
          {error && <p className="st-err" role="alert">{error}</p>}
          {note && <p className="st-note" role="status">{note}</p>}

          {tab === 'models' &&
            (!modelData ? (
              <p className="rh-micro">读取模型与网关配置中…</p>
            ) : (
              <ModelsGatewayTab
                api={api}
                settings={modelData.settings}
                gateway={gateway}
                fallback={modelData.fallback}
                onRefresh={loadModels}
                onNotify={notify}
              />
            ))}

          {tab === 'deps' &&
            (infraDenied ? (
              <p className="st-warn">{infraDenied}</p>
            ) : !deps ? (
              <p className="rh-micro">体检 17 项本地与开源依赖中…</p>
            ) : (
              <DepsInfraTab api={api} deps={deps} onReload={loadDeps} onNotify={notify} />
            ))}

          {tab === 'integrations' &&
            (infraDenied ? (
              <p className="st-warn">{infraDenied}</p>
            ) : !integrations ? (
              <p className="rh-micro">读取外围集成与密钥状态中…</p>
            ) : (
              <IntegrationsTab
                api={api}
                items={integrations}
                onReload={loadIntegrations}
                onUpdateItem={updated =>
                  setIntegrations(prev => (prev ? prev.map(item => (item.id === updated.id ? updated : item)) : [updated]))
                }
                onNotify={notify}
              />
            ))}

          {tab === 'usage' && (
            <UsageTab
              usage={usage}
              query={usageQuery}
              loading={usageLoading}
              onChangeQuery={q => setUsageQuery(q)}
            />
          )}

          {tab === 'storage' &&
            (infraDenied ? (
              <p className="st-warn">{infraDenied}</p>
            ) : (
              <StorageTab api={api} storage={storage} onReload={loadStorage} onNotify={notify} />
            ))}
        </main>
      </div>
    </section>
  );

  if (standalone) return <div className="st-page">{panel}</div>;
  return (
    <div className="ibx-scrim st-scrim" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      {panel}
    </div>
  );
}
