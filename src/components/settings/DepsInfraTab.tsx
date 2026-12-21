import { useState } from 'react';
import type {
  DepAction,
  DepConfig,
  DepId,
  DepStatus,
  Dependency,
  InfraBaseline,
  InfraLogs,
} from '../../../packages/contracts/src/infra';
import type { SettingsAdapter } from '../../data/settings-live';

const LAYER_META: Record<Dependency['layer'], { code: string; title: string; desc: string }> = {
  core: { code: '01', title: '核心运行底座', desc: '容器引擎、本地数据库、账户沙箱镜像与工具链' },
  gateway: { code: '02', title: '模型网关与外部协议', desc: '内置轻量网关、可选外置 Magpie 与 Research MCP' },
  oss_engines: { code: '03', title: '开源子项目与引擎', desc: 'OpenMAIC、kimodo.cpp、Mesh2Motion、CV 环境与 Blender' },
  sensing: { code: '04', title: '传感与媒体工具链', desc: '专用无弹窗 Chrome CDP、opencli 与音视频/PDF 工具' },
};

const DEP_NAME: Record<DepId, string> = {
  colima_docker: 'Colima / Docker',
  supabase: 'Supabase Local',
  account_image: '账户沙箱镜像 (reinlab-account)',
  node: 'Node 22 工具链',
  gateway: '内置轻量模型网关 (Lite Magpie)',
  magpie_external: '外置 Magpie 桌面网关',
  mcp_research: 'ReinLab Research MCP Server',
  openmaic: 'OpenMAIC 微课引擎 (+PG16)',
  kimodo: 'kimodo.cpp 动作合成',
  mesh2motion: 'Mesh2Motion 骨骼资产库',
  cv_venv: 'CV Python 环境 (cv-venv)',
  blender: 'Blender 3D 建景渲染',
  chrome_cdp: '专用 Chrome CDP + opencli',
  ffmpeg: 'FFmpeg / FFprobe',
  yt_dlp: 'yt-dlp',
  gallery_dl: 'gallery-dl',
  pdftotext: 'pdftotext (Poppler)',
};

const STATUS_LABEL: Record<DepStatus, string> = {
  ready: '就绪',
  degraded: '降级',
  stopped: '已停止',
  missing: '缺失',
  not_applicable: '不适用',
  error: '异常',
};

const ACTION_LABEL: Record<DepAction, string> = {
  recheck: '重检',
  start: '启动',
  stop: '停止',
  restart: '重启',
  rebuild: '重建镜像',
  logs: '日志',
};

export function fmtBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return '—';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function DepsInfraTab({
  api,
  deps,
  onReload,
  onNotify,
}: {
  api: SettingsAdapter;
  deps: Dependency[];
  onReload: (force?: boolean) => Promise<void>;
  onNotify: (msg: string, isError?: boolean) => void;
}) {
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [logs, setLogs] = useState<InfraLogs | null>(null);
  const [editing, setEditing] = useState<Dependency | null>(null);
  const [baseline, setBaseline] = useState<InfraBaseline | null>(null);

  const counts = deps.reduce(
    (acc, d) => {
      acc[d.status] = (acc[d.status] ?? 0) + 1;
      return acc;
    },
    {} as Record<DepStatus, number>,
  );

  const runAction = async (dep: Dependency, action: DepAction) => {
    if (action === 'logs') {
      setBusyKey(`${dep.id}:logs`);
      try {
        setLogs(await api.depLogs(dep.id, 120));
      } catch (e) {
        onNotify((e as Error).message, true);
      } finally {
        setBusyKey(null);
      }
      return;
    }
    setBusyKey(`${dep.id}:${action}`);
    try {
      const res = await api.runDepAction(dep.id, action);
      if (res.logs) setLogs(res.logs);
      await onReload(true);
      onNotify(`${DEP_NAME[dep.id]} · ${ACTION_LABEL[action]}：${res.state === 'running' ? '已在后台启动，可点日志查看进度' : '已完成'}`);
    } catch (e) {
      onNotify((e as Error).message, true);
    } finally {
      setBusyKey(null);
    }
  };

  const openBaseline = async () => {
    setBusyKey('baseline');
    try {
      setBaseline(await api.baseline());
    } catch (e) {
      onNotify((e as Error).message, true);
    } finally {
      setBusyKey(null);
    }
  };

  const layers: Dependency['layer'][] = ['core', 'gateway', 'oss_engines', 'sensing'];

  return (
    <div className="st-stack">
      <div className="st-toolbar">
        <div className="st-summary-pills">
          <span className="st-dot-pill" data-status="ready">就绪 {counts.ready ?? 0}</span>
          <span className="st-dot-pill" data-status="degraded">降级 {counts.degraded ?? 0}</span>
          <span className="st-dot-pill" data-status="stopped">停止 {counts.stopped ?? 0}</span>
          <span className="st-dot-pill" data-status="missing">缺失 {(counts.missing ?? 0) + (counts.error ?? 0)}</span>
        </div>
        <div className="st-toolbar-actions">
          <button
            className="rh-btn"
            disabled={busyKey === 'baseline'}
            onClick={() => void openBaseline()}
          >
            {busyKey === 'baseline' ? '生成中…' : '导出稳定基线 JSON'}
          </button>
          <button
            className="rh-btn is-solid"
            disabled={busyKey === 'recheck-all'}
            onClick={() => {
              setBusyKey('recheck-all');
              void onReload(true)
                .then(() => onNotify('全部 17 项依赖体检完成'))
                .catch(e => onNotify((e as Error).message, true))
                .finally(() => setBusyKey(null));
            }}
          >
            {busyKey === 'recheck-all' ? '体检中…' : '全部重新体检'}
          </button>
        </div>
      </div>

      {layers.map(layer => {
        const meta = LAYER_META[layer];
        const rows = deps.filter(d => d.layer === layer);
        if (!rows.length) return null;
        return (
          <section key={layer} className="st-sec">
            <h3>
              <b>{meta.code}</b>
              {meta.title}
              <small>{meta.desc}</small>
            </h3>
            <div className="st-dep-list">
              {rows.map(dep => (
                <article key={dep.id} className="st-dep-card" data-status={dep.status}>
                  <header className="st-dep-head">
                    <span className="st-status-dot" data-status={dep.status} />
                    <strong>{DEP_NAME[dep.id] ?? dep.id}</strong>
                    <code>{dep.id}</code>
                    <span className="st-status-tag" data-status={dep.status}>{STATUS_LABEL[dep.status]}</span>
                    {dep.bytes !== null && <span className="st-pill">{fmtBytes(dep.bytes)}</span>}
                    <span className="st-flex-spacer" />
                    <div className="st-dep-actions">
                      {dep.actions.map(action => (
                        <button
                          key={action}
                          className="rh-btn"
                          disabled={busyKey === `${dep.id}:${action}`}
                          onClick={() => void runAction(dep, action)}
                        >
                          {busyKey === `${dep.id}:${action}` ? '执行中…' : ACTION_LABEL[action]}
                        </button>
                      ))}
                      <button className="rh-btn" onClick={() => setEditing(dep)}>配置</button>
                    </div>
                  </header>

                  <div className="st-dep-meta">
                    <div>
                      <span>版本 / 基线</span>
                      <code title={dep.pinnedRef ?? undefined}>
                        {dep.detectedVersion ?? '—'}
                        {dep.pinnedRef
                          ? `（基线 ${/^[0-9a-f]{20,}$/i.test(dep.pinnedRef) ? dep.pinnedRef.slice(0, 12) : dep.pinnedRef}）`
                          : ''}
                      </code>
                    </div>
                    <div>
                      <span>解析路径</span>
                      <code className="st-path">{dep.resolvedPath ?? '未解析'}</code>
                    </div>
                    <div>
                      <span>影响工作台</span>
                      <span>{dep.workbenches.join(' · ') || '全站'}</span>
                    </div>
                  </div>

                  {(dep.detail || dep.repairHint) && (
                    <div className="st-dep-notes">
                      {dep.detail && <p>{dep.detail}</p>}
                      {dep.repairHint && <p className="st-repair">修复 / 升级指引：<code>{dep.repairHint}</code></p>}
                    </div>
                  )}
                </article>
              ))}
            </div>
          </section>
        );
      })}

      {logs && (
        <div className="st-form" role="dialog" aria-label="组件日志">
          <h3>日志 · {DEP_NAME[logs.id] ?? logs.id}</h3>
          <pre className="st-log-box">{logs.lines.length ? logs.lines.join('\n') : '（暂无日志输出）'}</pre>
          <footer>
            <button
              className="rh-btn"
              onClick={() =>
                void api.depLogs(logs.id, 120).then(setLogs, e => onNotify((e as Error).message, true))
              }
            >
              刷新日志
            </button>
            <span />
            <button className="rh-btn is-solid" onClick={() => setLogs(null)}>关闭</button>
          </footer>
        </div>
      )}

      {baseline && (
        <div className="st-form" role="dialog" aria-label="稳定基线快照">
          <h3>稳定基线快照（Schema v{baseline.schemaVersion}）</h3>
          <p className="rh-micro">供外置版本维护 Agent 对比升级兼容性，生成时间：{baseline.generatedAt}</p>
          <pre className="st-log-box">{JSON.stringify(baseline, null, 2)}</pre>
          <footer>
            <button
              className="rh-btn"
              onClick={() => {
                void navigator.clipboard.writeText(JSON.stringify(baseline, null, 2));
                onNotify('已复制稳定基线 JSON 到剪贴板');
              }}
            >
              复制 JSON
            </button>
            <button
              className="rh-btn"
              onClick={() => {
                const blob = new Blob([JSON.stringify(baseline, null, 2)], { type: 'application/json' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = `reinlab-infra-baseline-${baseline.generatedAt.slice(0, 10)}.json`;
                a.click();
                URL.revokeObjectURL(url);
              }}
            >
              下载文件
            </button>
            <span />
            <button className="rh-btn is-solid" onClick={() => setBaseline(null)}>关闭</button>
          </footer>
        </div>
      )}

      {editing && (
        <DepConfigForm
          dep={editing}
          onCancel={() => setEditing(null)}
          onSave={async cfg => {
            try {
              await api.saveDepConfig(editing.id, cfg);
              setEditing(null);
              await onReload(true);
              onNotify(`已保存 ${DEP_NAME[editing.id]} 路径配置`);
            } catch (e) {
              onNotify((e as Error).message, true);
            }
          }}
        />
      )}
    </div>
  );
}

const PORT_SUPPORTED: ReadonlySet<DepId> = new Set(['supabase', 'openmaic', 'chrome_cdp', 'magpie_external']);
const PATH_UNSUPPORTED: ReadonlySet<DepId> = new Set(['account_image', 'gateway', 'magpie_external']);

function DepConfigForm({
  dep,
  onCancel,
  onSave,
}: {
  dep: Dependency;
  onCancel: () => void;
  onSave: (cfg: DepConfig) => Promise<void>;
}) {
  const canPath = !PATH_UNSUPPORTED.has(dep.id);
  const canPort = PORT_SUPPORTED.has(dep.id);
  const [pathVal, setPathVal] = useState(dep.config.path ?? '');
  const [portVal, setPortVal] = useState(dep.config.port ? String(dep.config.port) : '');
  const [enabled, setEnabled] = useState<boolean>(dep.config.enabled ?? true);
  const [busy, setBusy] = useState(false);

  const submit = async (reset = false) => {
    setBusy(true);
    try {
      if (reset) {
        await onSave({});
      } else {
        const cfg: DepConfig = {};
        if (canPath && pathVal.trim()) cfg.path = pathVal.trim();
        if (canPort && portVal.trim()) cfg.port = Number(portVal.trim());
        cfg.enabled = enabled;
        await onSave(cfg);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="st-form" role="dialog" aria-label={`配置 ${DEP_NAME[dep.id]}`}>
      <h3>路径与端口覆写 · {DEP_NAME[dep.id]}</h3>
      <p className="rh-micro">
        写入 <code>~/.config/reinlab/deps.json</code>。优先级：配置覆写 &gt; 环境变量 &gt; <code>~/.local/share/reinlab/vendor/</code> &gt; 历史路径。当前解析：<code>{dep.resolvedPath ?? '—'}</code>
      </p>
      <div className="st-grid">
        {canPath && (
          <label className="st-wide">
            自定义绝对路径（留空则走默认解析）
            <input value={pathVal} onChange={e => setPathVal(e.target.value)} placeholder="例如 /Users/.../.local/share/reinlab/vendor/OpenMAIC" />
          </label>
        )}
        {canPort && (
          <label>
            自定义端口
            <input inputMode="numeric" value={portVal} onChange={e => setPortVal(e.target.value)} placeholder="留空使用默认端口" />
          </label>
        )}
        <label>
          组件开关
          <select value={enabled ? '1' : '0'} onChange={e => setEnabled(e.target.value === '1')}>
            <option value="1">启用</option>
            <option value="0">停用</option>
          </select>
        </label>
      </div>
      <footer>
        <button className="rh-btn" disabled={busy} onClick={() => void submit(true)}>恢复默认</button>
        <span />
        <button className="rh-btn" onClick={onCancel}>取消</button>
        <button className="rh-btn is-solid" disabled={busy} onClick={() => void submit(false)}>
          {busy ? '保存中…' : '保存并重检'}
        </button>
      </footer>
    </div>
  );
}
