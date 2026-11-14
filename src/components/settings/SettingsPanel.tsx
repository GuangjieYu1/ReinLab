import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Settings } from 'lucide-react';
import type { ModelEntry, ModelSettings, Provider, ProviderApi } from '../../../packages/contracts/src/settings';
import { createSettingsAdapter, type SettingsAdapter } from '../../data/settings-live';
import '../../styles/rhine.css';
import './settings.css';

// 设置 · 模型（39-settings-models-brief）：供应商、key、型号清单、默认模型、每个助手的型号。
// key 只进不出：输入框永远是空的，存过只显示末四位。

const API_LABEL: Record<ProviderApi, string> = { 'anthropic-messages': 'Anthropic Messages', 'openai-responses': 'OpenAI Responses', 'openai-chat': 'OpenAI Chat' };
const ref = (p: Provider, m: ModelEntry) => `${p.id}/${m.id}`;

export function SettingsButton({ className }: { className?: string }) {
  const [open, setOpen] = useState(false);
  useEffect(() => { document.body.classList.toggle('ibx-lock', open); return () => document.body.classList.remove('ibx-lock'); }, [open]);
  return <>
    <button className={`ibx-open ${className ?? ''}`} onClick={() => setOpen(true)} aria-label="设置"><Settings size={14} /> 设置</button>
    {open && createPortal(<SettingsPanel onClose={() => setOpen(false)} />, document.body)}
  </>;
}

function ModelSelect({ settings, value, onChange, follow, needsVision, disabled }: { settings: ModelSettings; value: string | null; onChange: (v: string | null) => void; follow?: string; needsVision?: boolean; disabled?: boolean }) {
  return <select className="st-select" disabled={disabled} value={value ?? ''} onChange={e => onChange(e.target.value || null)}>
    {follow !== undefined && <option value="">跟随默认（{follow}）</option>}
    {settings.providers.map(p => <optgroup key={p.id} label={`${p.label}${p.keyState === 'missing' ? ' · 缺 key' : ''}`}>
      {p.models.map(m => <option key={m.id} value={ref(p, m)} disabled={p.keyState === 'missing'}>{m.name}{m.reasoning ? ' · 思考' : ''}{m.vision ? ' · 看图' : needsVision ? ' · 不能看图' : ''}</option>)}
    </optgroup>)}
  </select>;
}

export default function SettingsPanel({ onClose, adapter = createSettingsAdapter() }: { onClose: () => void; adapter?: SettingsAdapter }) {
  const [api] = useState(adapter);
  const [data, setData] = useState<{ settings: ModelSettings; fallback: boolean } | null>(null);
  const [error, setError] = useState(''), [note, setNote] = useState('');
  const [editing, setEditing] = useState<Provider | 'new' | null>(null);
  const load = () => api.load().then(setData, e => setError((e as Error).message));
  useEffect(() => { void load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { const k = (e: KeyboardEvent) => { if (e.key === 'Escape') editing ? setEditing(null) : onClose(); }; window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k); }, [editing, onClose]);
  const act = async (f: () => Promise<unknown>, ok?: string) => { setError(''); setNote(''); try { await f(); if (ok) setNote(ok); await load(); } catch (e) { setError((e as Error).message); } };
  const s = data?.settings;
  const nameOf = (r: string | null) => { if (!s || !r) return '—'; for (const p of s.providers) for (const m of p.models) if (ref(p, m) === r) return m.name; return r; };
  const vision = (r: string | null) => s?.providers.some(p => p.models.some(m => ref(p, m) === r && m.vision)) ?? false;

  return <div className="ibx-scrim st-scrim" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
    <section className="ibx st" role="dialog" aria-modal="true" aria-label="设置">
      <header className="ibx-head"><span className="ibx-mark">SET</span><div className="ibx-title"><strong>设置 · 模型</strong><span>供应商 · key · 型号 · 每个助手各选各的</span></div>
        <button className="st-close" onClick={onClose} aria-label="关闭设置">关闭<kbd>Esc</kbd></button></header>
      <div className="st-body">
        {data?.fallback && <p className="st-warn" role="status">后端的设置接口还没上线：现在只能看，以及改创作台三个助手的型号。加供应商、填 key、改默认模型要等后端交付。</p>}
        {error && <p className="st-err" role="alert">{error}</p>}
        {note && <p className="st-note" role="status">{note}</p>}
        {!s ? <p className="rh-micro">读取中…</p> : <>
          <section className="st-sec"><h3><b>01</b>默认模型<small>没单独选型号的助手都用它</small></h3>
            <ModelSelect settings={s} value={s.default} disabled={data.fallback} onChange={v => v && void act(() => api.setDefault(v), `默认模型改成 ${nameOf(v)}`)} />
          </section>
          <section className="st-sec"><h3><b>02</b>助手型号<small>换型号从下一个新会话起生效</small></h3>
            <table className="st-roles"><tbody>{s.roles.map(r => <tr key={`${r.bench}:${r.role}`}>
              <th>{r.label}</th>
              <td><ModelSelect settings={s} value={r.model} follow={nameOf(s.default)} needsVision={r.needsVision} disabled={data.fallback && r.bench !== 'creative'}
                onChange={v => void act(() => api.setRole(r.bench, r.role, v), `${r.label} → ${v ? nameOf(v) : '跟随默认'}`)} /></td>
              <td>{r.needsVision && !vision(r.model ?? s.default) && <em className="st-flag">这个助手要看图，所选型号不能看图</em>}</td>
            </tr>)}</tbody></table>
          </section>
          <section className="st-sec"><h3><b>03</b>供应商<small>key 加密存在本机；页面只显示末四位</small>
            <button className="rh-btn" disabled={data.fallback} onClick={() => setEditing('new')}>＋ 加供应商</button></h3>
            {s.providers.map(p => <article key={p.id} className="st-prov">
              <header><b>{p.label}</b><code>{p.id}</code><span className="rh-micro">{API_LABEL[p.api]} · {p.baseURL}</span>
                <span className="st-key" data-state={p.keyState}>{p.keyState === 'set' ? `key ${p.keyHint ?? '已配置'}` : '缺 key'}</span>
                {p.source === 'local_env' ? <span className="rh-micro" title="来自 ~/.config/reinlab/local.env，要改请编辑那个文件">local.env · 只读</span>
                  : <><button className="rh-btn" onClick={() => setEditing(p)}>改</button>
                     <button className="rh-btn" onClick={() => { if (confirm(`删掉供应商「${p.label}」？它的 key 会一起删掉。`)) void act(() => api.removeProvider(p.id), `已删除 ${p.label}`); }}>删</button></>}
              </header>
              <table className="st-models"><thead><tr><th>型号</th><th>上下文</th><th>能力</th><th>价格 ¥/百万 tok（入 / 出）</th><th /></tr></thead>
                <tbody>{p.models.map(m => <tr key={m.id}><td><code>{m.id}</code>{m.name !== m.id && <small>{m.name}</small>}</td>
                  <td>{m.contextWindow ? `${Math.round(m.contextWindow / 1000)}K` : '—'}</td>
                  <td>{[m.reasoning && '思考', m.vision && '看图'].filter(Boolean).join(' · ') || '文本'}</td>
                  <td>{m.price ? `${m.price.input} / ${m.price.output}` : <span className="st-flag">未填，花费显示未知</span>}</td>
                  <td>{!data.fallback && p.keyState === 'set' && <button className="rh-btn" onClick={() => void act(async () => { const t = await api.testProvider(p.id, m.id); if (!t.ok) throw new Error(`${m.id} 没连通：${t.error ?? '原因未知'}`); setNote(`${m.id} 连通 · ${t.ms} ms`); })}>测试</button>}</td>
                </tr>)}</tbody></table>
            </article>)}
          </section>
        </>}
      </div>
      {editing && <ProviderForm initial={editing === 'new' ? null : editing} onCancel={() => setEditing(null)}
        onSave={body => act(async () => { if (editing === 'new') await api.addProvider(body as Parameters<SettingsAdapter['addProvider']>[0]); else await api.patchProvider(editing.id, body); setEditing(null); }, '供应商已保存')} />}
    </section>
  </div>;
}

type Draft = { label: string; api: ProviderApi; baseURL: string; apiKey: string; models: ModelEntry[] };
const blankModel = (): ModelEntry => ({ id: '', name: '', contextWindow: null, vision: false, reasoning: false, price: null });

function ProviderForm({ initial, onCancel, onSave }: { initial: Provider | null; onCancel: () => void; onSave: (body: Partial<Draft>) => Promise<void> }) {
  const [d, setD] = useState<Draft>(() => ({ label: initial?.label ?? '', api: initial?.api ?? 'openai-chat', baseURL: initial?.baseURL ?? '', apiKey: '', models: initial?.models.length ? initial.models.map(m => ({ ...m })) : [blankModel()] }));
  const [busy, setBusy] = useState(false);
  const set = (i: number, patch: Partial<ModelEntry>) => setD(x => ({ ...x, models: x.models.map((m, j) => j === i ? { ...m, ...patch } : m) }));
  const num = (v: string) => (v.trim() === '' ? null : Number(v));
  const models = d.models.filter(m => m.id.trim()).map(m => ({ ...m, id: m.id.trim(), name: m.name.trim() || m.id.trim() }));
  const ok = d.label.trim() && /^https?:\/\//.test(d.baseURL) && models.length && (initial || d.apiKey.length >= 8);
  const submit = async () => {
    setBusy(true);
    // 改的时候 key 留空 = 不动；绝不把旧 key 读回来
    const body: Partial<Draft> = { label: d.label.trim(), api: d.api, baseURL: d.baseURL.trim(), models, ...(d.apiKey ? { apiKey: d.apiKey.trim() } : {}) };
    await onSave(body).finally(() => { setBusy(false); setD(x => ({ ...x, apiKey: '' })); });
  };
  return <div className="st-form" role="dialog" aria-label={initial ? `改供应商 ${initial.label}` : '加供应商'}>
    <h3>{initial ? `改供应商 · ${initial.label}` : '加供应商'}</h3>
    <div className="st-grid">
      <label>名称<input value={d.label} onChange={e => setD({ ...d, label: e.target.value })} placeholder="比如 OpenCode Go" /></label>
      <label>接口协议<select value={d.api} onChange={e => setD({ ...d, api: e.target.value as ProviderApi })}>{Object.entries(API_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
      <label className="st-wide">地址 baseURL<input value={d.baseURL} onChange={e => setD({ ...d, baseURL: e.target.value })} placeholder="https://…/v1" /></label>
      <label className="st-wide">API key<input type="password" autoComplete="new-password" spellCheck={false} value={d.apiKey} onChange={e => setD({ ...d, apiKey: e.target.value })}
        placeholder={initial ? `留空 = 不改（现在是 ${initial.keyHint ?? '已配置'}）` : '只发给本机后端加密保存，页面不会再显示'} /></label>
    </div>
    <table className="st-models st-edit"><thead><tr><th>型号 id</th><th>显示名</th><th>上下文</th><th>思考</th><th>看图</th><th>¥ 入</th><th>¥ 出</th><th /></tr></thead>
      <tbody>{d.models.map((m, i) => <tr key={i}>
        <td><input value={m.id} onChange={e => set(i, { id: e.target.value })} placeholder="deepseek-v4.1-flash" /></td>
        <td><input value={m.name} onChange={e => set(i, { name: e.target.value })} /></td>
        <td><input inputMode="numeric" value={m.contextWindow ?? ''} onChange={e => set(i, { contextWindow: num(e.target.value) })} placeholder="1000000" /></td>
        <td><input type="checkbox" checked={m.reasoning} onChange={e => set(i, { reasoning: e.target.checked })} aria-label="能思考" /></td>
        <td><input type="checkbox" checked={m.vision} onChange={e => set(i, { vision: e.target.checked })} aria-label="能看图" /></td>
        <td><input inputMode="decimal" value={m.price?.input ?? ''} onChange={e => { const v = num(e.target.value); set(i, { price: v === null ? null : { input: v, output: m.price?.output ?? 0, cacheRead: m.price?.cacheRead ?? null } }); }} /></td>
        <td><input inputMode="decimal" value={m.price?.output ?? ''} disabled={!m.price} onChange={e => set(i, { price: m.price ? { ...m.price, output: num(e.target.value) ?? 0 } : null })} /></td>
        <td><button className="rh-btn" onClick={() => setD(x => ({ ...x, models: x.models.filter((_, j) => j !== i) }))} aria-label="删掉这一行">×</button></td>
      </tr>)}</tbody></table>
    <footer><button className="rh-btn" onClick={() => setD(x => ({ ...x, models: [...x.models, blankModel()] }))}>＋ 加一行型号</button><span />
      <button className="rh-btn" onClick={onCancel}>取消</button><button className="rh-btn is-solid" disabled={!ok || busy} onClick={() => void submit()}>{busy ? '保存中…' : '保存'}</button></footer>
  </div>;
}
