import { useCallback, useEffect, useState } from 'react';
import type { AssetDetail, AssetRef, AssetVersion } from '../../../../../packages/contracts/src/asset';
import { CreativeError, type CreativeAdapter } from './adapter';
import { fileUrl } from './PersonLook';

// 41 · 素材详情：版本列表、谁在用、切换当前版、删除（被引用先列出来）与恢复。
const KIND_ZH: Record<string, string> = { text: '文本', image: '图片', model: '模型', video: '视频', geo: '地理', audio: '音频' };
const ACTOR_ZH: Record<string, string> = { user: '作者', advisor: '顾问', writer: '写作助手', director: '导演', system: '系统' };
const money = (c: AssetVersion['cost']) => c.known && c.value != null ? `¥${c.value.toFixed(2)}` : '花费未知';
const when = (s: string) => { const d = new Date(s); return `${d.getMonth() + 1}-${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

export default function AssetPanel({ adapter, assetId, readOnly, onChanged }: { adapter: CreativeAdapter; assetId: string; readOnly: boolean; onChanged: () => void }) {
  const [d, setD] = useState<AssetDetail | null>(null), [err, setErr] = useState('');
  const [busy, setBusy] = useState(false), [msg, setMsg] = useState('');
  const [inUse, setInUse] = useState<{ label: string; role: string }[] | null>(null);
  const load = useCallback(() => adapter.assetDetail(assetId).then(x => { setD(x); setErr(''); }, e => setErr((e as Error).message)), [adapter, assetId]);
  useEffect(() => { setD(null); setInUse(null); setMsg(''); void load(); }, [load]);
  const act = async (f: () => Promise<string>) => {
    setBusy(true); setMsg('');
    try { setMsg(await f()); await load(); onChanged(); } catch (e) { setMsg(`没成：${(e as Error).message}`); } finally { setBusy(false); }
  };
  if (err) return <div className="cw-pane"><p className="cw-muted">素材没读出来：{err}</p><button className="rh-btn" onClick={() => void load()}>重试</button></div>;
  if (!d) return <div className="cw-pane"><p className="cw-muted">载入中…</p></div>;

  const deleted = d.status === 'deleted';
  // 人物形象自己记着「选中哪一版」，和素材库的当前版是两份数据：切版时顺手把引用它的人物也切到含这张图的那一版
  const syncPeople = async (v: AssetVersion) => {
    let missed = 0;
    for (const r of d.refs.filter(x => x.userType === 'entity' && !x.pinnedVersionId)) {
      try {
        const pa = await adapter.asset(r.userId);
        const hit = pa.versions.find(pv => Object.values(pv.views).some(img => img?.url && img.url === v.url));
        if (!hit) { missed++; continue; }
        if (pa.selectedVersionId !== hit.id) await adapter.selectAsset(r.userId, hit.id);
      } catch { missed++; }
    }
    return missed;
  };
  const use = (v: AssetVersion) => act(async () => {
    await adapter.setAssetCurrent(d.id, v.id);
    const missed = await syncPeople(v);
    return `已改用 v${v.n}，没有产生新版本。${missed ? `有 ${missed} 处人物卡片没跟着换（找不到含这张图的形象版本）。` : ''}`;
  });
  const remove = (force: boolean) => act(async () => {
    try { await adapter.deleteAsset(d.id, force); }
    catch (e) {
      const x = e as CreativeError;
      if (x.code === 'ASSET_IN_USE') { setInUse((x.detail?.details?.refs ?? x.detail?.references ?? []) as { label: string; role: string }[]); return '这份素材还有地方在用，确认后再删。'; }
      throw e;
    }
    setInUse(null); return '已移到「已删除」，可以恢复。';
  });
  const restore = () => act(async () => { await adapter.restoreAsset(d.id); return '已恢复，引用都还在。'; });
  const copy = () => { if (d.mirrorPath) void navigator.clipboard?.writeText(d.mirrorPath).then(() => setMsg('路径已复制，在 Finder 里按 ⇧⌘G 粘贴就能打开。'), () => setMsg('没能复制，手动选中路径复制。')); };
  const versions = [...d.versionList].sort((a, b) => b.n - a.n);

  return <div className="cw-pane cw-detail cw-asset" data-deleted={deleted || undefined}>
    <header className="cw-asset-head">
      <small>{KIND_ZH[d.kind] ?? d.kind} · {d.versions} 个版本{deleted ? ' · 已删除' : ''}</small>
      <h3>{d.name}</h3>
      <code title={d.path}>{d.path}</code>
    </header>
    {d.current && <section className="cw-asset-now">
      <Preview v={versions.find(v => v.id === d.current!.versionId) ?? null} kind={d.kind} big />
      <p>正在用 <b>v{d.current.n}</b>{d.current.view ? ` · ${d.current.view}` : ''}</p>
    </section>}
    {d.mirrorPath && <section className="cw-asset-mirror"><span className="rh-micro">磁盘上的副本</span><code>{d.mirrorPath}</code><button className="rh-btn" onClick={copy}>复制路径</button></section>}
    <section><span className="rh-micro">谁在用 · {d.refs.length}</span>
      {d.refs.length ? <ul className="cw-asset-refs">{d.refs.map((r: AssetRef) => <li key={`${r.userType}:${r.userId}:${r.role}`}><b>{r.label}</b><small>{r.role}{r.pinnedVersionId ? ` · 钉在 v${d.versionList.find(v => v.id === r.pinnedVersionId)?.n ?? '?'}` : ' · 跟随当前版'}</small></li>)}</ul>
        : <p className="cw-muted">没有地方引用它。</p>}
    </section>
    {msg && <p className="cw-asset-msg" role="status">{msg}</p>}
    {inUse && <div className="cw-asset-confirm" role="alert">
      <p>删除后这些地方会找不到它：</p>
      <ul>{inUse.map((r, i) => <li key={i}>{r.label}<small> · {r.role}</small></li>)}</ul>
      <div><button className="rh-btn" onClick={() => setInUse(null)}>先不删</button><button className="rh-btn is-solid" disabled={busy} onClick={() => void remove(true)}>仍然删除</button></div>
    </div>}
    {!readOnly && <div className="cw-asset-acts">
      {deleted ? <button className="rh-btn is-solid" disabled={busy} onClick={() => void restore()}>恢复</button>
        : !inUse && <button className="rh-btn" disabled={busy} onClick={() => void remove(false)}>删除</button>}
    </div>}
    <section><span className="rh-micro">版本 · 新的在前</span>
      <ol className="cw-asset-vers">{versions.map(v => {
        const cur = v.id === d.current?.versionId;
        return <li key={v.id} aria-current={cur || undefined}>
          <Preview v={v} kind={d.kind} />
          <div><b>v{v.n}{v.view ? ` · ${v.view}` : ''}</b><small>{ACTOR_ZH[v.actor] ?? v.actor} · {when(v.createdAt)} · {money(v.cost)}</small>
            {v.summary && <small>{v.summary}</small>}</div>
          {cur ? <em>正在用</em> : !readOnly && !deleted && <button className="rh-btn" disabled={busy} onClick={() => void use(v)}>用这一版</button>}
        </li>;
      })}</ol>
    </section>
  </div>;
}

function Preview({ v, kind, big }: { v: AssetVersion | null; kind: string; big?: boolean }) {
  if (!v) return null;
  const src = fileUrl(v.thumbUrl ?? v.url);
  if (kind === 'image' && src) return <img className="cw-asset-img" data-big={big || undefined} src={src} alt={`v${v.n}`} loading="lazy" />;
  if (kind === 'video' && v.url) return big ? <video className="cw-asset-img" data-big src={fileUrl(v.url)} controls preload="metadata" /> : <span className="cw-asset-ph">▶</span>;
  if (kind === 'text' && v.body) return big ? <pre className="cw-asset-text">{v.body.slice(0, 600)}{v.body.length > 600 || v.truncated ? '…' : ''}</pre> : <span className="cw-asset-ph">¶</span>;
  return <span className="cw-asset-ph">{KIND_ZH[kind]?.slice(0, 1) ?? '·'}</span>;
}
