// 42 中栏 · 公共库网格：六类筛选、活跃/回收站、两级搜索（本地 → 联网 Poly Haven）、手建纯文本资产。
import { useCallback, useEffect, useState } from 'react';
import type { SearchResult, VaultAsset, VaultContent, VaultSummary, VaultType } from '../../../../../packages/contracts/src/vault';
import type { CreativeError, VaultAdapter } from './adapter';

export const TYPE_ZH: Record<VaultType, string> = { model3d: '3D 模型', motion: '动作', performance: '表演', camera: '运镜', character: '人物', scene: '场景' };
const TYPES = Object.keys(TYPE_ZH) as VaultType[];
/** 47：动作卡片摘要（如「Kimodo · SOMA · 2段 · 5.0s」）；摘要列表不带 content，按 id+updatedAt 取一次详情缓存。 */
export function motionSummary(a: VaultAsset): string {
  if (a.content.type !== 'motion') return '';
  const m = a.content.motion;
  if (m.engine === 'kimodo') return `Kimodo · ${m.skeleton === 'g1' ? 'G1' : 'SOMA'} · ${m.segments.length}段 · ${(m.segments.reduce((x, s) => x + s.durationSec, 0)).toFixed(1)}s`;
  if (m.engine === 'mesh2motion') return `Mesh2Motion · ${m.rig} · ${m.steps.length}段`;
  if (m.engine === 'kalidokit') return `Kalidokit · ${m.poses.length}帧`;
  return 'Posecode';
}
const motionCache = new Map<string, Promise<string>>();
const SOURCE_ZH: Record<VaultSummary['source'], string> = { user: '手建', decomposition: '拆解', polyhaven: 'Poly Haven · CC0' };
// 手建只支持不需要文件的类型；动作/运镜给一个可编辑的起步内容。
const MANUAL: { type: 'character' | 'scene' | 'motion' | 'camera'; content: VaultContent }[] = [
  { type: 'character', content: { type: 'character' } },
  { type: 'scene', content: { type: 'scene' } },
  { type: 'motion', content: { type: 'motion', motion: { engine: 'mesh2motion', rig: 'human', steps: [] } } }, // 建立时按目录补第一段
  { type: 'camera', content: { type: 'camera', keys: [{ frame: 0, position: [0, 1.5, 4], target: [0, 1, 0] }, { frame: 71, position: [2.5, 1.8, 3], target: [0, 1, 0] }] } },
];

export default function VaultGrid({ vault, selected, version, unreadIds, onOpen, onCreated, onClearUnread, decompose, onToggleDecompose }: {
  vault: VaultAdapter; selected: string | null; version: number; unreadIds: Set<string>;
  onOpen: (id: string) => void; onCreated: (id: string) => void; onClearUnread: () => void;
  /** 50：左拆解栏状态，顶栏一个开关（嵌入小画布时默认收起）。 */
  decompose: boolean; onToggleDecompose: () => void;
}) {
  const [type, setType] = useState<VaultType | ''>(''), [status, setStatus] = useState<'active' | 'deleted'>('active');
  const [list, setList] = useState<VaultSummary[] | null>(null), [err, setErr] = useState('');
  const [query, setQuery] = useState(''), [hits, setHits] = useState<SearchResult['local'] | null>(null), [web, setWeb] = useState<SearchResult['web'] | null>(null);
  const [busy, setBusy] = useState(''), [creating, setCreating] = useState(false);
  const [form, setForm] = useState<{ type: typeof MANUAL[number]['type']; name: string; tags: string; prompt: string }>({ type: 'character', name: '', tags: '', prompt: '' });

  const [lines, setLines] = useState<Record<string, string>>({});
  useEffect(() => {
    let off = false;
    for (const a of list ?? []) {
      if (a.type !== 'motion') continue;
      const k = `${a.id}@${a.updatedAt}`;
      let p = motionCache.get(k);
      if (!p) { p = vault.vaultAsset(a.id).then(motionSummary, () => { motionCache.delete(k); return ''; }); motionCache.set(k, p); }
      void p.then(line => { if (!off && line) setLines(x => x[a.id] === line ? x : { ...x, [a.id]: line }); });
    }
    return () => { off = true; };
  }, [vault, list]);
  const motionLine = (id: string) => lines[id] ?? '';
  const reload = useCallback(() => {
    setErr('');
    // 50：重取期间保留上一份列表（切分类 / 回收站不闪「还没有公共资产」）；只有首次 list === null 才显示读取中
    vault.vaultAssets({ ...(type ? { type } : {}), status }).then(r => setList(r.assets), e => { setList([]); setErr((e as Error).message); });
  }, [vault, type, status]);
  useEffect(() => { reload(); }, [reload, version]);

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label); setErr('');
    try { await fn(); } catch (e) { setErr((e as Error).message); } finally { setBusy(''); }
  };
  const searchLocal = () => run('local', async () => {
    const q = query.trim(); if (!q) { setHits(null); setWeb(null); return; }
    const r = await vault.vaultSearch({ query: q, stage: 'local', ...(type ? { type } : {}) });
    setHits(r.local); setWeb(null);
  });
  const searchWeb = () => run('web', async () => {
    const r = await vault.vaultSearch({ query: query.trim(), stage: 'web', type: 'model3d' });
    setWeb(r.web);
  });
  const importWeb = (slug: string) => run(`import:${slug}`, async () => {
    try { const a = await vault.vaultImportWeb(slug); reload(); onCreated(a.id); }
    catch (e) {
      if ((e as CreativeError).code === 'ASSET_DELETED') throw new Error('这个模型之前导入过、现在在回收站里：切到「回收站」恢复它即可，不用重新下载。');
      throw e;
    }
  });
  const create = () => run('create', async () => {
    let content = MANUAL.find(m => m.type === form.type)!.content;
    if (form.type === 'motion') {
      // 服务端要求编排至少一段且 slug 在目录里：用 human 的第一个动作起步，建好后在右栏改。
      const clip = (await vault.mesh2motionCatalog()).rigs.find(r => r.rig === 'human')?.clips[0];
      if (!clip) throw new Error('Mesh2Motion 目录是空的，暂时建不了动作。');
      content = { type: 'motion', motion: { engine: 'mesh2motion', rig: 'human', steps: [{ slug: clip.slug, durationSec: Math.max(.5, Math.min(60, clip.durationSec || 2)), blendSec: .3, speed: 1, label: clip.slug }] } };
    }
    const tags = [...new Set(form.tags.split(/[,，\s]+/).map(t => t.trim()).filter(Boolean))].slice(0, 16);
    const a = await vault.vaultCreate({ name: form.name.trim(), tags, prompt: form.prompt, content });
    setCreating(false); setForm(f => ({ ...f, name: '', tags: '', prompt: '' }));
    reload(); onCreated(a.id);
  });

  const shown = hits ? hits.map(h => h.asset) : list;
  return <section className="cr-center vt-center" data-wb-panel>
    <header className="dv-bar cr-bar">
      <div className="dv-bar-id"><b>VAULT</b><small>公共资产库<br />跨项目共享</small></div>
      <div className="vt-search">
        <input aria-label="搜索公共库" placeholder="搜名称、标签、Prompt，如「旧木椅」" value={query} onChange={e => { setQuery(e.target.value); if (!e.target.value.trim()) { setHits(null); setWeb(null); } }} onKeyDown={e => { if (e.key === 'Enter') void searchLocal(); }} />
        <button className="rh-btn" disabled={!!busy || !query.trim()} onClick={() => void searchLocal()}>搜本库</button>
        {hits && <button className="rh-btn" disabled={!!busy} onClick={() => void searchWeb()}>{busy === 'web' ? '联网中…' : '联网搜 Poly Haven'}</button>}
      </div>
      <div className="cw-bar-acts">
        <button className="rh-btn vt-decomp-toggle" aria-pressed={decompose} onClick={onToggleDecompose} title={decompose ? '收起左侧视频拆解，把宽度还给网格' : '展开左侧视频拆解（拉视频、选轨道、拆成分轨资产）'}>
          {decompose ? '收起拆解' : '视频拆解'}
        </button>
        <button className="rh-btn is-solid" onClick={() => setCreating(v => !v)}>＋ 新建</button>
      </div>
    </header>
    <div className="vt-grid-wrap">
      <div className="vt-filters">
        <div className="cr-seg">
          <button aria-pressed={type === ''} onClick={() => setType('')}>全部</button>
          {TYPES.map(t => <button key={t} aria-pressed={type === t} onClick={() => setType(t)}>{TYPE_ZH[t]}</button>)}
        </div>
        <div className="cr-seg">
          <button aria-pressed={status === 'active'} onClick={() => { setStatus('active'); setHits(null); }}>在用</button>
          <button aria-pressed={status === 'deleted'} onClick={() => { setStatus('deleted'); setHits(null); setWeb(null); }}>回收站</button>
        </div>
        {unreadIds.size > 0 && <button className="cw-link vt-unread" onClick={onClearUnread}>新拆解 {unreadIds.size} · 全部已读</button>}
      </div>
      {creating && <div className="vt-create">
        <b>新建公共资产</b><small className="vt-note">手建只含名称、标签和 Prompt；3D 模型走联网导入，表演走视频拆解。</small>
        <label className="vt-field">类型<select value={form.type} onChange={e => setForm(f => ({ ...f, type: e.target.value as typeof f.type }))}>{MANUAL.map(m => <option key={m.type} value={m.type}>{TYPE_ZH[m.type]}</option>)}</select></label>
        <label className="vt-field">名称<input value={form.name} maxLength={80} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} /></label>
        <label className="vt-field">标签（逗号或空格分隔）<input value={form.tags} onChange={e => setForm(f => ({ ...f, tags: e.target.value }))} /></label>
        <label className="vt-field">Prompt<textarea rows={4} value={form.prompt} maxLength={20000} onChange={e => setForm(f => ({ ...f, prompt: e.target.value }))} /></label>
        <div className="cw-row"><button className="rh-btn is-solid" disabled={!form.name.trim() || busy === 'create'} onClick={() => void create()}>建立</button><button className="rh-btn" onClick={() => setCreating(false)}>取消</button></div>
      </div>}
      {err && <div className="vt-alert" role="alert">{err}</div>}
      {hits && <div className="vt-note vt-hitline">本库命中 {hits.length} 项{hits.length ? '' : '，可以联网搜 Poly Haven'}<button className="rh-btn" onClick={() => { setHits(null); setWeb(null); }}>清除搜索</button></div>}
      {web && <div className="vt-web">
        <span className="rh-micro">Poly Haven · CC0 · 联网候选 {web.length}</span>
        {!web.length && <small className="vt-note">没有匹配的模型（联网只搜 3D 模型）。</small>}
        {web.map(w => <div key={w.slug} className="vt-webrow">
          <b>{w.name}</b><small>{w.source} · {w.license}</small>
          <a className="cw-link" href={w.pageUrl} target="_blank" rel="noreferrer noopener">来源页</a>
          <button className="rh-btn" disabled={!!busy} onClick={() => void importWeb(w.slug)}>{busy === `import:${w.slug}` ? '下载中…' : '导入（1k glTF）'}</button>
        </div>)}
      </div>}
      {!shown ? <div className="cw-blank"><p>载入中…</p></div>
        : !shown.length ? <div className="cw-blank"><p>{status === 'deleted' ? '回收站是空的。' : hits ? '本库没有匹配项。' : '还没有公共资产：从左边拆一段视频，或点「新建」。'}</p></div>
        : <div className="vt-grid">{shown.map(a => <button key={a.id} className="vt-card" aria-pressed={a.id === selected} data-deleted={a.status === 'deleted' || undefined} onClick={() => onOpen(a.id)}>
          <div className="vt-thumb">{a.thumbUrl ? <img src={a.thumbUrl} alt="" loading="lazy" /> : <span>{TYPE_ZH[a.type]}</span>}
            {unreadIds.has(a.id) && <em className="vt-new">新</em>}</div>
          <b>{a.name}</b>
          <small>{TYPE_ZH[a.type]} · {SOURCE_ZH[a.source]}</small>
          {motionLine(a.id) && <small className="vt-mono">{motionLine(a.id)}</small>}
          {a.tags.length > 0 && <span className="vt-tags">{a.tags.slice(0, 4).map(t => <i key={t}>{t}</i>)}</span>}
        </button>)}</div>}
    </div>
  </section>;
}
