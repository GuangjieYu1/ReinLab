import { useEffect, useState } from 'react';
import type { ConceptArt, Entity, LocalMap, WorldSnapshot } from '../../../../../packages/contracts/src/creative';
import type { CreativeAdapter } from './adapter';

// §16：地点局部地图 + 地图概念美术（世界图和地点图共用一套「按描述出图 → 预览 → 用作底图」）。

/** 资产 id → 可显示的地址（和架空底图同一套规则）。 */
export const artUrl = (dossierId: string, image: string) =>
  /^[0-9a-f]{32,64}$/.test(image) ? `/backend/v1/creative/assets/files/${image}` : `/backend/v1/creative/worlds/${dossierId}/assets/${image}`;

/** 世界图的范围和正在用的整图（架空图 = bounds + layers.image；真实图 = bbox + image 叠图）。 */
export function worldFrame(snap: WorldSnapshot): { bounds: [number, number, number, number]; image: string | null } | null {
  const b = snap.world.basemap;
  if (b.kind === 'fictional') return { bounds: b.bounds, image: b.layers.image };
  if (b.kind === 'real') return { bounds: b.bbox, image: b.image ?? null };
  return null;
}

/** 生成 + 回选。arts 按时间排，选中的那张标「在用」。 */
export function ConceptArtPanel({ adapter, dossierId, target, arts, current, readOnly, onChanged, hint }: {
  adapter: CreativeAdapter; dossierId: string; target: string; arts: ConceptArt[]; current: string | null; readOnly: boolean;
  onChanged: () => Promise<unknown> | void; hint?: string;
}) {
  const [desc, setDesc] = useState(''), [style, setStyle] = useState('');
  const [busy, setBusy] = useState<'gen' | string | null>(null), [msg, setMsg] = useState('');
  const [fresh, setFresh] = useState<ConceptArt | null>(null);
  const list = [...arts].reverse();
  const gen = async () => {
    setBusy('gen'); setMsg('正在出图，约 30–60 秒…');
    try {
      const r = await adapter.conceptArt(target, desc.trim(), style.trim() || undefined);
      setFresh(r.art); setMsg(`出好了${r.cost?.known && r.cost.value != null ? `（¥${r.cost.value.toFixed(2)}）` : '（花费未知）'}，看一眼，合适就「用作底图」。`);
      await onChanged();
    } catch (e) { setMsg(`没出成：${(e as Error).message}`); }
    finally { setBusy(null); }
  };
  const use = async (a: ConceptArt) => {
    setBusy(a.id); setMsg('');
    try { await adapter.selectArt(target, a.id); setFresh(null); setMsg('已用作底图。'); await onChanged(); }
    catch (e) { setMsg(`没换成：${(e as Error).message}`); }
    finally { setBusy(null); }
  };
  return <div className="cw-art">
    {!readOnly && <div className="cw-art-form">
      <textarea rows={2} value={desc} onChange={e => setDesc(e.target.value)} placeholder={hint ?? '描述这张地图，比如「雾里的木质码头和灰色礁石，俯视」'} disabled={busy === 'gen'} />
      <div className="cw-row"><input value={style} onChange={e => setStyle(e.target.value)} placeholder="风格（可空，比如 羊皮纸手绘）" disabled={busy === 'gen'} />
        <button className="rh-btn is-solid" disabled={!desc.trim() || !!busy} onClick={() => void gen()}>{busy === 'gen' ? '出图中…' : '按描述生成概念美术'}</button></div>
      <small className="cw-muted">出一张约 ¥0.3，30–60 秒；生成的图都留在下面，随时可以换回来。</small>
    </div>}
    {msg && <p className="cw-muted" role="status">{msg}</p>}
    {list.length > 0 && <div className="cw-art-list">{list.map(a => <figure key={a.id} data-new={fresh?.id === a.id || undefined} data-on={current === a.image || undefined}>
      <a href={artUrl(dossierId, a.image)} target="_blank" rel="noreferrer"><img src={artUrl(dossierId, a.image)} alt={a.description} loading="lazy" /></a>
      <figcaption><span>{a.description}{a.style ? ` · ${a.style}` : ''}</span>
        {current === a.image ? <em>在用</em> : !readOnly && <button className="rh-btn" disabled={!!busy} onClick={() => void use(a)}>{busy === a.id ? '换图中…' : '用作底图'}</button>}</figcaption>
    </figure>)}</div>}
  </div>;
}

/** 地点卡片的「地图」页签：局部范围 + 地图概念美术。 */
export function PlaceMapPanel({ adapter, snap, place, readOnly, onChanged }: { adapter: CreativeAdapter; snap: WorldSnapshot; place: Entity; readOnly: boolean; onChanged: () => Promise<unknown> | void }) {
  const [map, setMap] = useState<LocalMap | null>(null), [err, setErr] = useState('');
  const load = () => adapter.placeMap(place.id).then(r => { setMap(r.map); setErr(''); }, e => setErr((e as Error).message));
  // 换地点才清空；同一地点改了版本只就地刷新，不卸下出图面板（否则刚出的图的标记会丢）
  useEffect(() => { setMap(null); void load(); }, [place.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void load(); }, [snap.world.revision]); // eslint-disable-line react-hooks/exhaustive-deps
  if (err) return <p className="cw-warn">局部地图没读到：{err}</p>;
  if (!map) return <p className="cw-muted">读取局部地图…</p>;
  const frame = worldFrame(snap);
  // 派生范围跟着地点现在的坐标走（后端存的可能是挪坐标之前算的）：父图每边 ±6%，夹在图内
  const at = place.place?.geo?.type === 'Point' ? place.place.geo.coordinates as number[] : null;
  const bounds: [number, number, number, number] = map.source === 'derived' && frame && at ? (() => {
    const [W0, H0, W1, H1] = frame.bounds, dx = (W1 - W0) * 0.06, dy = (H1 - H0) * 0.06;
    const cx = Math.min(W1 - dx, Math.max(W0 + dx, at[0])), cy = Math.min(H1 - dy, Math.max(H0 + dy, at[1]));
    return [cx - dx, cy - dy, cx + dx, cy + dy];
  })() : map.bounds;
  const [x0, y0, x1, y1] = bounds;
  const kids = snap.entities.filter(e => e.kind === 'place' && (e.id === place.id || e.place?.parentId === place.id) && e.place?.geo?.type === 'Point')
    .map(e => ({ e, c: (e.place!.geo as { coordinates: number[] }).coordinates }))
    .filter(({ c }) => c[0] >= x0 && c[0] <= x1 && c[1] >= y0 && c[1] <= y1);
  const pct = (c: number[]) => ({ left: `${((c[0] - x0) / (x1 - x0 || 1)) * 100}%`, top: `${(1 - (c[1] - y0) / (y1 - y0 || 1)) * 100}%` });
  // 没有自己的整图时：把世界整图按范围放大，只露出这一块（不裁文件，CSS 缩放）
  const own = map.layers.image;
  const parent = !own && frame?.image ? (() => { const [W0, H0, W1, H1] = frame.bounds, w = W1 - W0 || 1, h = H1 - H0 || 1;
    return { width: `${(w / (x1 - x0 || 1)) * 100}%`, height: `${(h / (y1 - y0 || 1)) * 100}%`, left: `${-((x0 - W0) / (x1 - x0 || 1)) * 100}%`, top: `${-((H1 - y1) / (y1 - y0 || 1)) * 100}%` }; })() : null;
  const km = map.kind === 'fictional' ? `${Math.round(x1 - x0)}×${Math.round(y1 - y0)} km` : '经纬度范围';
  return <div className="cw-pmap">
    <span className="rh-micro">局部地图 · {map.source === 'derived' ? '按上级地图派生的范围' : map.source === 'found' ? '找到的地图' : '生成的地图'} · {km}{map.scaleKnown ? '' : ' · 比例估算'}</span>
    <div className="cw-pmap-view" style={{ aspectRatio: `${Math.max(0.4, Math.min(2.5, (x1 - x0) / (y1 - y0 || 1)))}` }}>
      {own ? <img className="cw-pmap-own" src={artUrl(snap.world.dossierId, own)} alt={`${place.name} 的地图`} />
        : parent ? <img className="cw-pmap-parent" src={artUrl(snap.world.dossierId, frame!.image!)} alt="" style={parent} />
        : <p className="cw-muted">世界地图还没有整图，这里先只画点位。</p>}
      {kids.map(({ e, c }) => <span key={e.id} className="cw-pmap-pin" data-self={e.id === place.id || undefined} style={pct(c)}><i />{e.name}</span>)}
    </div>
    {map.credit && <small className="cw-muted">来源：{map.credit.title}{map.credit.license ? ` · ${map.credit.license}` : ''}</small>}
    <ConceptArtPanel adapter={adapter} dossierId={snap.world.dossierId} target={place.id} arts={map.arts} current={own} readOnly={readOnly}
      hint={`描述「${place.name}」这一带的样子，比如街巷、城墙、地形`} onChanged={async () => { await load(); await onChanged(); }} />
  </div>;
}

/** 地点卡「概况」里的美术区：已有实景参考图时直接展示实景参考画廊（概念美术退居次选）；无实景图时再提示生成概念美术。 */
export function PlaceArt({ adapter, snap, place, readOnly, onChanged }: { adapter: CreativeAdapter; snap: WorldSnapshot; place: Entity; readOnly: boolean; onChanged: () => Promise<unknown> | void }) {
  const [map, setMap] = useState<LocalMap | null>(null), [err, setErr] = useState('');
  const [showConceptGen, setShowConceptGen] = useState(false);
  const refs = place.place?.refs ?? [];
  const hasRealRefs = refs.length > 0;
  const load = () => adapter.placeMap(place.id).then(r => { setMap(r.map); setErr(''); }, e => setErr((e as Error).message));
  useEffect(() => { setMap(null); setShowConceptGen(false); void load(); }, [place.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void load(); }, [snap.world.revision]); // eslint-disable-line react-hooks/exhaustive-deps
  return <section className="cw-look">
    {hasRealRefs ? (
      <>
        <div className="cw-row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <span className="rh-micro">实景参考美术 · {refs.length}</span>
          {!readOnly && (
            <button type="button" className="cw-link" onClick={() => setShowConceptGen(v => !v)}>
              {showConceptGen ? '收起概念美术' : '+ 额外生成概念美术'}
            </button>
          )}
        </div>
        <div className="cw-art-list">
          {refs.map(r => {
            const isVideo = r.kind === 'video';
            const fullSrc = r.url
              ? (r.url.startsWith('/v1/') ? `/backend${r.url}` : r.url)
              : artUrl(snap.world.dossierId, r.fileId);
            const posterSrc = r.posterUrl
              ? (r.posterUrl.startsWith('/v1/') ? `/backend${r.posterUrl}` : r.posterUrl)
              : r.posterFileId
                ? artUrl(snap.world.dossierId, r.posterFileId)
                : (!isVideo ? fullSrc : '');
            const tag = isVideo
              ? `完整视频${r.durationSec ? ` · ${Math.round(r.durationSec)}s` : ''}`
              : r.kind === 'video_frame'
                ? '视频抽帧'
                : '实景参考';
            return (
              <figure key={r.id}>
                {isVideo ? (
                  <a href={fullSrc} target="_blank" rel="noreferrer" title={r.caption || r.title || '打开完整视频'}>
                    {posterSrc
                      ? <img src={posterSrc} alt={r.title || r.caption || place.name} loading="lazy" />
                      : <video src={fullSrc} preload="metadata" muted playsInline style={{ width: '100%', height: '100%', objectFit: 'cover' }} />}
                  </a>
                ) : (
                  <a href={fullSrc} target="_blank" rel="noreferrer" title={r.caption || r.title || '查看原图'}>
                    <img src={posterSrc} alt={r.title || r.caption || place.name} loading="lazy" />
                  </a>
                )}
                <figcaption>
                  <span>{r.title || r.caption || (isVideo ? '实拍视频' : '实景参考')}</span>
                  <em>{tag}</em>
                </figcaption>
              </figure>
            );
          })}
        </div>
        {map && map.arts.length > 0 && (
          <>
            <span className="rh-micro" style={{ marginTop: 8, display: 'inline-block' }}>概念美术 · {map.arts.length}</span>
            <ConceptArtPanel adapter={adapter} dossierId={snap.world.dossierId} target={place.id} arts={map.arts} current={map.layers.image} readOnly={readOnly || !showConceptGen}
              hint={`描述「${place.name}」的样子，比如街巷、城墙、地形、天气`} onChanged={async () => { await load(); await onChanged(); }} />
          </>
        )}
        {showConceptGen && (!map || map.arts.length === 0) && map && (
          <ConceptArtPanel adapter={adapter} dossierId={snap.world.dossierId} target={place.id} arts={map.arts} current={map.layers.image} readOnly={readOnly}
            hint={`描述「${place.name}」的样子，比如街巷、城墙、地形、天气`} onChanged={async () => { await load(); await onChanged(); }} />
        )}
      </>
    ) : (
      <>
        <span className="rh-micro">原画{map ? ` · ${map.arts.length}` : ''}</span>
        {err ? <p className="cw-warn">原画没读到：{err}</p>
          : !map ? <p className="cw-muted">读取中…</p>
          : <>{!map.arts.length && <p className="cw-muted">还没有原画。写一句这里的样子，出一张看看；也可以在顾问输入框打「/原画」。</p>}
            <ConceptArtPanel adapter={adapter} dossierId={snap.world.dossierId} target={place.id} arts={map.arts} current={map.layers.image} readOnly={readOnly}
              hint={`描述「${place.name}」的样子，比如街巷、城墙、地形、天气`} onChanged={async () => { await load(); await onChanged(); }} /></>}
      </>
    )}
  </section>;
}
