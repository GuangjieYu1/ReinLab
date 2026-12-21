import { useState } from 'react';
import type { DepStatus, Integration, IntegrationId } from '../../../packages/contracts/src/infra';
import type { SettingsAdapter } from '../../data/settings-live';

const INT_META: Record<IntegrationId, { title: string; group: 'keys' | 'browser' | 'mcp'; desc: string; testable: boolean }> = {
  amap: { title: '高德地图 Web 服务', group: 'keys', desc: '探索台与创作台坐标核验、POI 检索与路线规划', testable: true },
  ark: { title: '火山方舟 (Volcengine Ark)', group: 'keys', desc: '创作台出图与视频生成通道', testable: true },
  tos: { title: '火山对象存储 (TOS)', group: 'keys', desc: '媒体资产云端转存', testable: false },
  hf: { title: 'HuggingFace Token', group: 'keys', desc: '云端 GPU 3D 点云重建 Space (VGGT / MASt3R)', testable: false },
  secrets: { title: '主加密密钥 (REINLAB_SECRETS_KEY)', group: 'keys', desc: '用于 AES-256-GCM 加密保存页面添加的模型供应商 API Key', testable: false },
  chrome_cdp: { title: '专用无弹窗 Chrome CDP (9223)', group: 'browser', desc: '隔离个人 Cookie，用于登录小红书/B站等社媒供群研与探索台采集', testable: true },
  opencli: { title: 'opencli 社媒采集桥', group: 'browser', desc: '配合专用 Chrome 抓取社媒正文、评论与高清实拍图', testable: true },
  mcp_research: { title: 'ReinLab Research MCP Server', group: 'mcp', desc: '把群研 v2 底座暴露给 Codex (Astra) / Claude Code / Antigravity', testable: false },
};

const STATUS_LABEL: Record<DepStatus, string> = {
  ready: '就绪',
  degraded: '降级',
  stopped: '未启动',
  missing: '未配置',
  not_applicable: '不适用',
  error: '异常',
};

export function IntegrationsTab({
  api,
  items,
  onReload,
  onUpdateItem,
  onNotify,
}: {
  api: SettingsAdapter;
  items: Integration[];
  onReload: () => Promise<void>;
  onUpdateItem: (item: Integration) => void;
  onNotify: (msg: string, isError?: boolean) => void;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [snippetKind, setSnippetKind] = useState<'codex' | 'claude' | 'antigravity'>('codex');

  const testItem = async (id: IntegrationId) => {
    setBusyId(id);
    try {
      const res = await api.testIntegration(id);
      onUpdateItem(res);
      onNotify(`${INT_META[id].title}：${STATUS_LABEL[res.status]}${res.detail ? `（${res.detail}）` : ''}`, res.status === 'error');
    } catch (e) {
      onNotify((e as Error).message, true);
    } finally {
      setBusyId(null);
    }
  };

  const launchChrome = async () => {
    setBusyId('launch-chrome');
    try {
      await api.runDepAction('chrome_cdp', 'start');
      await onReload();
      onNotify('专用无弹窗 Chrome (9223) 已启动，可在新窗口中登录小红书 / B站');
    } catch (e) {
      onNotify((e as Error).message, true);
    } finally {
      setBusyId(null);
    }
  };

  const renderCard = (item: Integration) => {
    const meta = INT_META[item.id];
    return (
      <article key={item.id} className="st-dep-card" data-status={item.status}>
        <header className="st-dep-head">
          <span className="st-status-dot" data-status={item.status} />
          <strong>{meta.title}</strong>
          <span className="st-status-tag" data-status={item.status}>{STATUS_LABEL[item.status]}</span>
          <span className="st-flex-spacer" />
          {item.id === 'chrome_cdp' && (
            <button className="rh-btn is-solid" disabled={busyId === 'launch-chrome'} onClick={() => void launchChrome()}>
              {busyId === 'launch-chrome' ? '拉起中…' : '一键拉起登录窗口'}
            </button>
          )}
          {meta.testable && (
            <button className="rh-btn" disabled={busyId === item.id} onClick={() => void testItem(item.id)}>
              {busyId === item.id ? '检测中…' : '连通检测'}
            </button>
          )}
        </header>
        <p className="rh-micro">{meta.desc}</p>
        {item.keys.length > 0 && (
          <div className="st-key-row">
            {item.keys.map(k => (
              <span key={k.name} className="st-key" data-state={k.configured ? 'set' : 'missing'}>
                {k.name}={k.configured ? (k.hint ?? '已配置') : '未配置'}
              </span>
            ))}
          </div>
        )}
        {item.detail && <p className="st-dep-detail">{item.detail}</p>}
        {item.snippets && (
          <div className="st-snippet-box">
            <div className="st-snippet-tabs">
              {(['codex', 'claude', 'antigravity'] as const).map(k => (
                <button key={k} className={`rh-btn ${snippetKind === k ? 'is-solid' : ''}`} onClick={() => setSnippetKind(k)}>
                  {k === 'codex' ? 'Codex (TOML / JSON)' : k === 'claude' ? 'Claude Code' : 'Antigravity'}
                </button>
              ))}
              <span className="st-flex-spacer" />
              <button
                className="rh-btn"
                onClick={() => {
                  void navigator.clipboard.writeText(item.snippets![snippetKind]);
                  onNotify(`已复制 ${snippetKind} 的 MCP 配置`);
                }}
              >
                复制配置
              </button>
            </div>
            <pre className="st-log-box">{item.snippets[snippetKind]}</pre>
          </div>
        )}
      </article>
    );
  };

  return (
    <div className="st-stack">
      <section className="st-sec">
        <h3>
          <b>01</b>第三方服务密钥（local.env）<small>页面仅展示配置状态与末四位，绝不读取或回传明文</small>
        </h3>
        <div className="st-dep-list">
          {items.filter(i => INT_META[i.id].group === 'keys').map(renderCard)}
        </div>
      </section>

      <section className="st-sec">
        <h3>
          <b>02</b>浏览器与社媒采集<small>独立 Profile 隔离个人 Cookie，无弹窗自动采集</small>
        </h3>
        <div className="st-dep-list">
          {items.filter(i => INT_META[i.id].group === 'browser').map(renderCard)}
        </div>
      </section>

      <section className="st-sec">
        <h3>
          <b>03</b>外部 Agent 接入（Research MCP）<small>将 ReinLab 群研 v2 与智能搜索暴露为标准 MCP 工具</small>
        </h3>
        <div className="st-dep-list">
          {items.filter(i => INT_META[i.id].group === 'mcp').map(renderCard)}
        </div>
      </section>
    </div>
  );
}
