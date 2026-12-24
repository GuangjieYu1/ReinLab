import { ConceptArtPanel, PlaceArt, PlaceMapPanel, worldFrame, artUrl } from './MapArt';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BoardFocus, CheckRun, CreativeConflict, CreativeOp, CreativeRouteLeg, Entity, Fix, LngLat, Proposal, ProposalPreview, Track, Work, WorldEvent, WorldSnapshot,
} from '../../../../../packages/contracts/src/creative';
import type { NextStepAction } from '../../../../../packages/contracts/src/creative';
import type { AssetSummary, AssetTree, KernelCommand } from '../../../../../packages/contracts/src/asset';
import BenchFrame from '../../BenchFrame';
import Explorer, { Tree, type ExplorerSection, type ExplorerView } from '../../engineering/Explorer';
import type { BenchProps } from '../../WorkbenchStudio';
import type { MapConfig } from '../../explore/live/adapter';
import { CreativeError, type CreativeAdapter, type EditFeatures } from './adapter';
import { bucketOf, positionsAt, trailsAt, type Pos } from './geo';
import LiveNovel from './LiveNovel';
import LiveVideo from './LiveVideo';
import LiveVault, { type Carry, type CarryFace, type Face } from './LiveVault';
import { TYPE_ZH } from './VaultGrid';
import { KIND_ZH as KIND_ZH_DOCK, type AssetAt, type AssetPick, type AtOption } from '../../AgentDock';
import type { VaultSummary } from '../../../../../packages/contracts/src/vault';
import { CreativeAssistant } from './NovelPanels';
import AssetPanel from './AssetPanel';
import WorldMap, { type DrawMode, type FictionalLayers, type Ghost, type MapPick } from './WorldMap';
import WorldBibleWall from './WorldBibleWall';
import { PersonLook, fileUrl, type AssetEvent } from './PersonLook';
import { ProposalBar, GhostConflicts } from './Board';
import StoryTimeline from './StoryTimeline';
import { CheckPanel, Detail, KIND_ZH, ProposalList, submitChunks, type Sel } from './Panels';
import { ImpactPanel, VersionsPanel } from './Impact';
import { EditForm, EntityForm, EventForm, ModeForm, RuleForm, type DrawReq, type FormKind } from './Forms';
import '../../engineering/dev.css';
import '../creative.css';
import './live.css';
import type { EmbedProps } from './embed';
import CreativeCompanionShell from './CreativeCompanionShell';

type Tab = 'check' | 'props' | 'detail' | 'form' | 'assistant' | 'impact' | 'asset';
const EMPTY_FC: EditFeatures = { type: 'FeatureCollection', features: [] };

/** 创作台真实模式 · 世界观面（20-creative-contract.md §4）。小说面接 1B，视频留到 MVP-3。 */
/** 48：创作台入口：统一外壳（左活画布 + 右常驻解语花）。 */
export function LiveCreative(props: BenchProps & { adapter: CreativeAdapter }) {
  return <CreativeCompanionShell {...props} />;
}

export default function LiveWorld({ adapter, file, reduced, chrome, dossier, embedded, canvasTarget, onFocusChange, onNavigate, refresh: refreshTick }: BenchProps & EmbedProps & { adapter: CreativeAdapter }) {
  const [works, setWorks] = useState<Work[]>([]);
  useEffect(() => { void adapter.works().then(setWorks).catch(() => {}); }, [adapter]);
  const [voided, setVoided] = useState<Proposal[]>([]);
  const [face, setFace] = useState<Face>('world');
  const [novelTarget, setNovelTarget] = useState<{ workId: string; chapterId?: string; sceneId?: string }>();
  const [snap, setSnap] = useState<WorldSnapshot | null>(null), [loadErr, setLoadErr] = useState<string | null>(null);
  const [viewing, setViewing] = useState<number | null>(null);        // 正在只读查看的历史版本
  const [asWork, setAsWork] = useState<string | null>(null);          // 按某部作品的实际设定看（只读）
  const [cfg, setCfg] = useState<MapConfig | null>(null);
  const [tracks, setTracks] = useState<Track[]>([]), [trackLegs, setTrackLegs] = useState<CreativeRouteLeg[]>([]);
  const [t, setT] = useState(0), [edits, setEdits] = useState<EditFeatures>(EMPTY_FC);
  const [sel, setSel] = useState<Sel | null>(null), [selConfRaw, setSelConf] = useState<CreativeConflict | null>(null);
  const [tab, setTab] = useState<Tab>(embedded ? 'check' : 'assistant'), [form, setForm] = useState<FormKind | null>(null);
  // PRD 53：01 世界默认展示「定妆墙」，地图退为分段视图「地理地图」保留全部原能力
  const [worldView, setWorldView] = useState<'wall' | 'map'>('wall');
  // 50：嵌入 1000px 左画布时第 3 栏（检查 / 待确认）默认收起，顶栏一个低调按钮按需展开；点实体时自动展开
  const [sideOpen, setSideOpen] = useState(!embedded);
  const [draw, setDraw] = useState<DrawMode | null>(null);
  // 1D：画在看板上的那条提议、它的预览；AI 正在看什么
  const [ghostId, setGhostId] = useState<string | null>(null), [preview, setPreview] = useState<ProposalPreview | null>(null), [pvErr, setPvErr] = useState('');
  const [assetEv, setAssetEv] = useState<AssetEvent | null>(null), [drawing, setDrawing] = useState<Set<string>>(new Set());
  const [aiFocus, setAiFocus] = useState<BoardFocus | null>(null), [allConf, setAllConf] = useState(false);
  // 设定提议（新的在前）：按作品看时快照里不带提议，所以单独取
  const [advProps, setAdvProps] = useState<Proposal[]>([]);
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState<string | null>(null);
  const [cost, setCost] = useState<{ value: number | null; known: boolean } | null>(null);
  const [focus, setFocus] = useState<{ coords: LngLat[]; n: number } | null>(null);
  const bbox = useRef<[number, number, number, number] | null>(null);
  const [xpOpen, setXpOpen] = useState(true), [xpView, setXpView] = useState<ExplorerView>('files');
  const [netMsg, setNetMsg] = useState<string | null>(null);
  // 41 第二批：素材树 + 命令清单
  const [assetTree, setAssetTree] = useState<AssetTree | null>(null);
  const [assetErr, setAssetErr] = useState<string | null>(null);
  const [selAsset, setSelAsset] = useState<AssetSummary | null>(null);
  const [deletedAssets, setDeletedAssets] = useState<AssetSummary[]>([]);
  const openAsset = (a: AssetSummary) => { setSelAsset(a); setTab('asset'); };
  const [commands, setCommands] = useState<KernelCommand[]>([]);
  // 失败会抛错：04「带去使用」据此停在原面提示重试
  const loadAssets = useCallback(async () => {
    adapter.assetTree('deleted').then(t => setDeletedAssets(t.assets.filter(a => a.status === 'deleted')), () => setDeletedAssets([]));
    try { const t = await adapter.assetTree(); setAssetTree(t); setAssetErr(null); return t; }
    catch (e) { setAssetErr((e as Error).message); throw e; }
  }, [adapter]);
  const reloadAssets = useCallback(() => { void loadAssets().catch(() => {}); }, [loadAssets]);
  // 44：@ 候选三面共用，素材树不再只在左栏「素材」页才取
  useEffect(() => { reloadAssets(); }, [reloadAssets, snap?.world.revision]);
  // 44：账号公共库的活跃资产（@ 候选的另一半）；取不到时保留本地项，菜单里可重试
  const [vaultList, setVaultList] = useState<VaultSummary[] | null>(null), [vaultErr, setVaultErr] = useState<string | null>(null);
  const loadVault = useCallback(() => { adapter.vault.vaultAssets({ status: 'active' }).then(r => { setVaultList(r.assets); setVaultErr(null); }, e => setVaultErr((e as Error).message)); }, [adapter]);
  useEffect(() => { if (face !== 'vault') loadVault(); }, [loadVault, face]);
  const atOptions = useMemo<AtOption[]>(() => {
    const local = (assetTree?.assets ?? []).filter(a => a.status === 'active' && a.current?.versionId);
    // 钉入的本地素材带 legacyRef = vault_ref:<vaultId>：这些公共项只显示本地那份
    const pinnedIds = new Set(local.flatMap(a => a.legacyRef?.startsWith('vault_ref:') ? [a.legacyRef.slice('vault_ref:'.length)] : []));
    return [
      ...local.map(a => ({ key: a.id, name: a.name, tag: KIND_ZH_DOCK[a.kind] ?? a.kind, pick: { assetId: a.id, versionId: a.current!.versionId, name: a.name } })),
      ...(vaultList ?? []).filter(v => v.status === 'active' && !pinnedIds.has(v.id)).map(v => ({ key: `vault:${v.id}`, name: v.name, tag: `公共库 · ${TYPE_ZH[v.type] ?? v.type}`, vaultId: v.id, vaultType: v.type })),
    ];
  }, [assetTree, vaultList]);
  const assetAt = useMemo<AssetAt>(() => ({
    options: atOptions, loadError: vaultErr, retry: loadVault,
    resolve: async o => {
      if (!o.vaultId) throw new Error('这个候选没有公共库 ID');
      const r = await adapter.vault.vaultRefToDossier(adapter.dossierId, o.vaultId);
      await loadAssets().catch(() => {});
      return { assetId: r.assetId, versionId: r.versionId, name: o.name };
    },
  }), [atOptions, vaultErr, loadVault, adapter, loadAssets]);
  // 44：04「带去使用」/ 46：顾问「下一步」的一次性交接：只给同一档案的目标面，消费即清；换档案就作废
  const [handoff, setHandoff] = useState<{ id: string; dossierId: string; face: CarryFace; pick?: AssetPick; draft: string; autoRun?: boolean } | null>(null);
  // 46：作者手动启用真实地图 / 路网（没有地理地点时默认收起这些入口）；换档案重置
  const [netOpened, setNetOpened] = useState(false);
  useEffect(() => { setHandoff(null); setNetOpened(false); }, [adapter.dossierId]);
  const handoffFor = (f: CarryFace) => handoff && handoff.dossierId === adapter.dossierId && handoff.face === f ? { id: handoff.id, pick: handoff.pick, draft: handoff.draft, autoRun: handoff.autoRun } : null;
  const consumeHandoff = useCallback((id: string) => setHandoff(h => h?.id === id ? null : h), []);
  useEffect(() => { adapter.commands('advisor').then(r => setCommands(r.commands)).catch(() => {}); }, [adapter]);
  const snapRef = useRef(snap); snapRef.current = snap;
  useEffect(() => { void adapter.proposals({ kind: 'route', status: 'rejected', limit: '20' }).then(r => setVoided(r.proposals.filter(p => p.resolution?.by === 'agent'))).catch(() => {}); }, [adapter, snap?.world.revision]);
  const readOnly = viewing != null || asWork != null;

  // ── 取数 ──
  const reload = useCallback(async () => {
    try { const s = asWork ? await adapter.effective(asWork) : await adapter.load(viewing ?? undefined); setSnap(s); setLoadErr(null); return s; }
    catch (e) { setLoadErr((e as Error).message); return null; }
  }, [adapter, viewing, asWork]);
  useEffect(() => { void reload(); }, [reload]);
  useEffect(() => { adapter.proposals({ status: 'pending', limit: '60' }).then(r => setAdvProps(r.proposals.filter(p => !['route', 'text_edit'].includes(p.kind))), () => {}); }, [adapter, snap?.world.revision, ghostId]);
  // 提议预览：换了提议、世界改了、换了按哪部作品看，都重取；已处理（409）就收起
  useEffect(() => {
    if (!ghostId) { setPreview(null); return; }
    let off = false;
    setPvErr('');
    adapter.preview(ghostId, asWork).then(pv => { if (!off) setPreview(pv); }, e => { if (!off) { setPreview(null); if ((e as CreativeError).code === 'PROPOSAL_SETTLED') setGhostId(null); else setPvErr((e as Error).message); } });
    return () => { off = true; };
  }, [adapter, ghostId, asWork, snap?.world.revision]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { adapter.mapConfig().then(setCfg, () => setCfg(null)); }, [adapter]);
  // 时间范围按事件自己算（最早开始到最晚结束）；服务端的 timeSpan 只在没有带时间的事件时兜底
  const span = useMemo<[number, number] | null>(() => {
    const ts = [...(snap?.events ?? []), ...(preview?.added.events ?? [])].flatMap(e => [e.start.t, e.end.t]).filter((x): x is number => x != null);
    const a = ts.length ? Math.min(...ts) : snap?.world.timeSpan?.from.t, b = ts.length ? Math.max(...ts) : snap?.world.timeSpan?.to.t;
    return a != null && b != null ? [a, Math.max(a + 1, b)] : null;
  }, [snap?.events, preview, snap?.world.timeSpan?.from.t, snap?.world.timeSpan?.to.t]);
  // 地图两种看法：静态 = 全部事件路线的总和；拖时间轴或播放 = 这一刻谁在哪、在发生什么
  const [live, setLive] = useState(false);
  useEffect(() => { if (span && (t < span[0] - 1e6 || t === 0)) setT(span[0]); }, [span]); // eslint-disable-line react-hooks/exhaustive-deps
  // 轨迹：世界观改了就重取整段
  useEffect(() => {
    if (!snap || !span || readOnly) { setTracks([]); setTrackLegs([]); return; }
    let off = false;
    adapter.tracks(span[0], span[1]).then(r => { if (!off) { setTracks(r.tracks); setTrackLegs(r.legs); } }, () => {});
    return () => { off = true; };
  }, [adapter, snap?.world.revision, span, readOnly]); // eslint-disable-line react-hooks/exhaustive-deps
  // 改造层：只在跨过生效时间段的边界时重取
  const bounds = useMemo(() => [...new Set((snap?.edits ?? []).flatMap(e => [e.valid.from?.t, e.valid.to?.t]).filter((x): x is number => x != null))].sort((a, b) => a - b), [snap?.edits]);
  const bucket = bucketOf(bounds, t);
  useEffect(() => {
    if (!snap || readOnly) { setEdits(EMPTY_FC); return; }
    let off = false;
    adapter.editsAt(t).then(fc => { if (!off) setEdits(fc); }, () => {});
    return () => { off = true; };
  }, [adapter, bucket, snap?.world.revision, readOnly]); // eslint-disable-line react-hooks/exhaustive-deps
  // 事件流：检查结果、花费直接用；其余改动重取快照（简单可靠）
  const cursor = snap?.cursor;
  const ready = snap != null && !readOnly;
  useEffect(() => {
    if (!ready || cursor == null) return;
    let timer: number | undefined;
    const soon = () => { window.clearTimeout(timer); timer = window.setTimeout(() => void reload(), 300); };
    const stop = adapter.subscribe(cursor, ev => {
      if (ev.type === 'creative.check') setSnap(s => s ? { ...s, check: ev.data as CheckRun } : s);
      else if (ev.type === 'creative.usage') setCost(ev.data.cost);
      else if (ev.type === 'creative.asset') {
        const d = ev.data, on = Object.values(d.version.views).some(x => x && (x.state === 'queued' || x.state === 'generating'));
        setAssetEv({ entityId: d.entityId, version: d.version, n: ev.seq });
        setDrawing(cur => { const n = new Set(cur); if (on) n.add(d.entityId); else n.delete(d.entityId); return n; });
        if (!on) soon();
      }
      else if (ev.type === 'creative.focus') {
        const f = ev.data;
        // 一轮里看过的东西一直亮着（步骤一两秒就换，只亮当前的话看不见）；结束后留几秒再收
        const merge = (cur: BoardFocus | null, step: string) => {
          const prev = cur?.runId === f.runId ? cur.refs : [], key = (r: BoardFocus["refs"][number]) => JSON.stringify(r), seen = new Set(prev.map(key));
          return { ...f, step, refs: [...prev, ...f.refs.filter(r => !seen.has(key(r)))] };
        };
        if (f.done) { setAiFocus(cur => cur?.runId === f.runId ? merge(cur, '看完了') : cur); window.setTimeout(() => setAiFocus(cur => cur?.runId === f.runId ? null : cur), 4000); }
        else setAiFocus(cur => merge(cur, f.step));
        if (f.proposalId) { setGhostId(f.proposalId); soon(); }
      }
      else if (ev.type === 'creative.version') { const n = ev.data.n; void adapter.works().then(ws => { setWorks(ws); const old = ws.filter(w => (w.setting?.baseVersion ?? w.baseVersion) < n).length; if (old) { setNotice(`已存为 v${n}。有 ${old} 部作品还基于旧版本，可以在右栏「影响」里看各自受什么影响。`); setTab('impact'); } }).catch(() => {}); }
      else if (ev.type === 'creative.network') { setSnap(s => s ? { ...s, world: { ...s.world, network: ev.data } } : s); if (ev.data.state !== 'importing') soon(); }
      else soon();
    }, soon);
    return () => { window.clearTimeout(timer); stop(); };
  }, [adapter, ready]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── 写 ──
  const send = useCallback(async (ops: CreativeOp[]) => {
    const s = snapRef.current; if (!s) return;
    try {
      const r = await adapter.ops(s.world.revision, ops);
      setSnap(x => x ? { ...x, check: r.check, world: { ...x.world, revision: r.revision } } : x);
      await reload();
    } catch (e) {
      const x = e as CreativeError;
      if (x.code === 'REVISION_STALE' && x.detail?.snapshot) { setSnap(x.detail.snapshot); throw new CreativeError('刚才世界观被改过（可能是 AI 画好了路线），页面已更新到最新，请再提交一次。', x.code); }
      throw e;
    }
  }, [adapter, reload]);
  const act = async (f: () => Promise<unknown>) => {
    setBusy(true); setNotice(null);
    try { await f(); } catch (e) { setNotice((e as Error).message); } finally { setBusy(false); }
  };
  const requestDraw: DrawReq = (kind, hint) => {
    setWorldView('map');
    return new Promise(resolve => setDraw({ kind, hint, onDone: g => { setDraw(null); resolve(g); }, onCancel: () => { setDraw(null); resolve(null); } }));
  };

  // ── 派生（只是查表，不推断） ──
  const look = useMemo(() => ({
    events: new Map((snap?.events ?? []).map(e => [e.id, e])),
    entities: new Map((snap?.entities ?? []).map(e => [e.id, e])),
    rules: new Map((snap?.rules ?? []).map(r => [r.id, r])),
  }), [snap]);
  const legs = useMemo(() => { const m = new Map((snap?.legs ?? []).map(l => [l.id, l])); for (const l of trackLegs) if (!m.has(l.id)) m.set(l.id, l); return m; }, [snap?.legs, trackLegs]);
  const persons = useMemo(() => (snap?.entities ?? []).filter(e => e.kind === 'person'), [snap]);
  const places = useMemo(() => (snap?.entities ?? []).filter(e => e.kind === 'place'), [snap]);
  const conflicts = snap?.check?.conflicts ?? [];
  const realMap = !!snap && snap.world.basemap.kind !== 'fictional' && (snap.world.basemap.kind === 'real' || snap.world.network.sources.some(s => s.kind === 'osm'));
  // §15 架空底图：世界里的，或正在看的提议里的（提议优先，半透明画）
  const ghostMap = ghostId && preview?.proposalId === ghostId && [...advProps, ...(snap?.proposals ?? [])].find(p => p.id === ghostId)?.kind === 'basemap' && preview.basemap?.kind === 'fictional' ? preview.basemap : null;
  const worldFic = snap?.world.basemap.kind === 'fictional' ? snap.world.basemap : null;
  const ficSrc = ghostMap ?? worldFic, ficKey = ficSrc ? `${ghostMap ? 'g' : 'w'}:${JSON.stringify(ficSrc.layers)}:${ficSrc.bounds.join(',')}` : '';
  // 平面 km 坐标：有架空底图，或底图被清成空白但地点坐标明显不是经纬度（防白屏）
  const planar = !!ficSrc || (!!snap && snap.world.basemap.kind !== 'real' && snap.entities.some(e => { const c = e.place?.geo?.type === 'Point' ? e.place.geo.coordinates as number[] : null; return !!c && (Math.abs(c[0]) > 180 || Math.abs(c[1]) > 90); }));
  // 46：没有真实地理地点、也没有路网动静时，不推真实地图 / OSM（房间原点、虚构平面坐标、默认视口都不算地理定位）
  const hasGeoPlace = !planar && places.some(p => !!p.place?.geo);
  const net0 = snap?.world.network;
  const hasNetActivity = !!(net0?.sources.length || net0?.state === 'importing' || net0?.state === 'failed');
  const quietMap = !!snap && !hasGeoPlace && !hasNetActivity && !netOpened;
  const showReal = realMap && !quietMap;
  const openReal = () => { setNetOpened(true); if (!realMap) setBasemap('real'); };
  const [painting, setPainting] = useState(false), [paintMsg, setPaintMsg] = useState('');
  // §16：地点卡片在「详情」和「地图」之间切换；换了地点仍停在作者上次看的页签
  const [placeTab, setPlaceTab] = useState<'info' | 'map'>('info');
  const [fic, setFic] = useState<FictionalLayers | null>(null);
  useEffect(() => {
    if (!ficSrc) { setFic(null); return; }
    let off = false; const L = ficSrc.layers, get = (id: string | null) => id ? adapter.assetGeo(id).catch(() => null) : Promise.resolve(null);
    void Promise.all([get(L.land), get(L.water), get(L.relief), get(L.labels), get(L.roads ?? null)]).then(([land, water, relief, labels, roads]) => { if (!off) setFic({ key: ficKey, bounds: ficSrc.bounds, ghost: !!ghostMap, land, water, relief, labels, roads, image: ficSrc.layers.image ? (/^[0-9a-f]{32,64}$/.test(ficSrc.layers.image) ? `/backend/v1/creative/assets/files/${ficSrc.layers.image}` : `/backend/v1/creative/worlds/${snap!.world.dossierId}/assets/${ficSrc.layers.image}`) : null }); });
    return () => { off = true; };
  }, [adapter, ficKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // 没有真实底图（空白纸面 / 架空）时，路网只能自己画：拉一次导入的路网几何
  const [netGeo, setNetGeo] = useState<unknown>(null);
  const netKey = snap ? `${snap.world.network.state}:${snap.world.network.sources.length}:${realMap}` : '';
  useEffect(() => { if (!snap || realMap || snap.world.network.state !== 'ready') { setNetGeo(null); return; } let off = false; adapter.networkGeo().then(g => { if (!off) setNetGeo(g); }, () => {}); return () => { off = true; }; }, [adapter, netKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // 选中的冲突跟着最新检查走：修好了就自动放下（「信息不足」那种临时选中按事件还在就留着）
  const selConf = selConfRaw && (selConfRaw.id.startsWith('gap:') ? selConfRaw : conflicts.find(c => c.id === selConfRaw.id) ?? null);
  const flags = useMemo(() => {
    const ev = new Map<string, 'hard' | 'suspect'>(), lg = new Map<string, 'hard' | 'suspect'>(), pp = new Map<string, 'hard' | 'suspect'>();
    const put = (m: Map<string, 'hard' | 'suspect'>, k: string, v: 'hard' | 'suspect') => { if (m.get(k) !== 'hard') m.set(k, v); };
    for (const c of conflicts) { c.eventIds.forEach(id => put(ev, id, c.severity)); c.legIds?.forEach(id => put(lg, id, c.severity)); c.entityIds.forEach(id => put(pp, id, c.severity)); }
    return { events: ev, legs: lg, people: pp };
  }, [conflicts]);
  const pos = useMemo(() => positionsAt(tracks, legs, t), [tracks, legs, t]);
  const posMap = useMemo(() => new Map<string, Pos>(pos.map(p => [p.entityId, p])), [pos]);
  const people = pos.map(p => ({ ...p, name: look.entities.get(p.entityId)?.name ?? '?' }));
  const ghostProp = ghostId ? advProps.find(p => p.id === ghostId) ?? snap?.proposals.find(p => p.id === ghostId) ?? null : null;
  // ── 1D 虚影：从预览里摆出地图和时间轴要画的东西（只是查表、按时间取点）──
  const board = useMemo(() => {
    if (!preview || !snap) return null;
    const ents = new Map<string, Entity>([...snap.entities, ...preview.added.entities].map(e => [e.id, e]));
    const pointOf = (id?: string | null): LngLat | null => { const g = id ? ents.get(id)?.place?.geo : null; return g?.type === 'Point' ? g.coordinates as LngLat : null; };
    const hi = new Set((preview.vsPrevious ?? []).map(c => c.itemId));
    const byTitle = new Map((preview.vsPrevious ?? []).map(c => [c.title, true]));
    const isHi = (id: string, title: string) => hi.has(id) || byTitle.has(title);
    const flag = new Map<string, 'hard' | 'suspect'>(); for (const c of preview.conflictsNew) for (const id of [...c.eventIds, ...c.entityIds]) if (flag.get(id) !== 'hard') flag.set(id, c.severity);
    const changedEv = preview.changed.filter(c => c.kind === 'event' && c.after).map(c => ({ ...(c.after as WorldEvent), id: `${c.itemId}#pv` }));
    const ghostEvents: WorldEvent[] = [...preview.added.events, ...changedEv];
    const newPersons = preview.added.entities.filter(e => e.kind === 'person');
    const gLegs = new Map(preview.legs.map(l => [l.id, l]));
    const g: Ghost = {
      places: [
        ...preview.added.entities.filter(e => e.kind === 'place').flatMap(e => { const at = pointOf(e.id); return at ? [{ id: e.id, name: e.name, at, hi: isHi(e.id, e.name) }] : []; }),
        ...preview.changed.filter(c => c.kind === 'entity').flatMap(c => { const a = (c.after as Entity | null)?.place?.geo; return a?.type === 'Point' ? [{ id: c.itemId, name: c.title, at: a.coordinates as LngLat, hi: true }] : []; }),
      ],
      moves: preview.changed.filter(c => c.kind === 'entity').flatMap(c => { const a = (c.after as Entity | null)?.place?.geo, b = (c.before as Entity | null)?.place?.geo; return a?.type === 'Point' && b?.type === 'Point' ? [{ from: b.coordinates as LngLat, to: a.coordinates as LngLat }] : []; }),
      events: ghostEvents.flatMap(e => { const at = pointOf(e.placeId); return at ? [{ id: e.id, title: e.title, at, flag: flag.get(e.id) ?? flag.get(e.id.replace('#pv', '')), hi: isHi(e.id, e.title) }] : []; }),
      legs: preview.legs.map(l => ({ id: l.id, coords: (l.path?.coordinates ?? []) as LngLat[] })),
      people: [],
    };
    // 人物：静态时新人物摆在他第一次出现的地方；看「这一刻」时按预览轨迹取点（老人物只在位置和现在不一样时画虚影）
    const gpos = positionsAt(preview.tracks, new Map([...legs, ...gLegs]), t);
    for (const tr of preview.tracks) {
      const isNew = tr.entityId.startsWith('pv:'), name = ents.get(tr.entityId)?.name ?? '?';
      let at: LngLat | null = null;
      if (live) { const p = gpos.find(x => x.entityId === tr.entityId); at = p?.at ?? null;
        if (!isNew) { const real = posMap.get(tr.entityId)?.at; if (at && real && Math.abs(at[0] - real[0]) + Math.abs(at[1] - real[1]) < 1e-6) at = null; } }
      else if (isNew) { const first = tr.spans.find(x => x.kind === 'at' && x.at) as { at: LngLat } | undefined; at = first?.at ?? null; }
      if (at) g.people.push({ id: tr.entityId, name, at, flag: flag.get(tr.entityId), hi: isHi(tr.entityId, name) });
    }
    // 兜底：正在发生的虚影事件，参与的人画在事件地点（轨迹没覆盖到时，比如提议让死后的人出场）
    if (live) for (const e of ghostEvents) {
      const at = pointOf(e.placeId), a0 = e.start.t, b0 = e.end.t ?? a0;
      if (!at || a0 == null || t < a0 || t > b0!) continue;
      for (const pt of e.participants) {
        const id = pt.entityId || `name:${pt.entityName}`; if (g.people.some(x => x.id === id)) continue;
        const ent = ents.get(pt.entityId); if (ent && ent.kind !== 'person') continue;
        const name = ent?.name ?? pt.entityName ?? '?';
        g.people.push({ id, name, at, flag: flag.get(e.id.replace('#pv', '')) ?? flag.get(e.id) ?? flag.get(pt.entityId), hi: isHi(e.id, e.title) });
      }
    }
    const marks = { ghost: new Set([...ghostEvents.map(e => e.id), ...newPersons.map(p => p.id)]), old: new Set(preview.changed.filter(c => c.kind === 'event').map(c => c.itemId)),
      hi: new Set(ghostEvents.filter(e => isHi(e.id, e.title)).map(e => e.id)), ai: new Set<string>() };
    return { g, ghostEvents, newPersons, marks };
  }, [preview, snap, legs, t, live, posMap]);
  // 新打开一条提议：地图飞到虚影的范围（同一条提议只飞一次）
  const flown = useRef<string | null>(null);
  useEffect(() => {
    if (!board || !preview || flown.current === preview.proposalId) return;
    flown.current = preview.proposalId;
    const g = board.g, cs = [...g.places.map(x => x.at), ...g.events.map(x => x.at), ...g.people.map(x => x.at), ...g.legs.flatMap(l => l.coords), ...g.moves.flatMap(m => [m.from, m.to])];
    if (cs.length) setFocus({ coords: cs, n: Date.now() });
  }, [board, preview]);
  // AI 正在看：refs → 地图上的点和线、时间轴上的事件
  const aiMarks = useMemo(() => {
    if ((!aiFocus && !drawing.size) || !snap) return null;
    const points: LngLat[] = [], lines: LngLat[][] = [], evIds = new Set<string>();
    // MVP-2：正在出形象的人物，头像外圈同样转橙
    for (const id of drawing) { const p = posMap.get(id); if (p?.at ?? p?.last) points.push((p.at ?? p.last)!); }
    if (!aiFocus) return { points, lines, evIds };
    const placeAt = (id?: string | null): LngLat[] => { const g = id ? look.entities.get(id)?.place?.geo : null; return g?.type === 'Point' ? [g.coordinates as LngLat] : []; };
    for (const r of aiFocus.refs) {
      if (r.kind === 'event') { evIds.add(r.id); points.push(...placeAt(look.events.get(r.id)?.placeId).slice(0, 1)); }
      else if (r.kind === 'entity') { const e = look.entities.get(r.id); if (e?.kind === 'person') { const p = posMap.get(r.id); if (p?.at ?? p?.last) points.push((p.at ?? p.last)!); } else points.push(...placeAt(r.id).slice(0, 1)); }
      else if (r.kind === 'leg') { const c = (legs.get(r.id)?.path?.coordinates ?? []) as LngLat[]; if (c.length) lines.push(c); }
    }
    return { points, lines, evIds };
  }, [aiFocus, drawing, snap, look, posMap, legs]); // eslint-disable-line react-hooks/exhaustive-deps
  const moment = useMemo(() => live ? { trails: trailsAt(tracks, legs, t) } : null, [live, tracks, legs, t]);
  // 事件章：静态时全画；看「这一刻」时，已发生的淡、正在发生的亮并挂标题、还没发生的不画
  const mapEvents = useMemo(() => (snap?.events ?? []).flatMap(e => {
    const g = e.placeId ? look.entities.get(e.placeId)?.place?.geo : null; if (g?.type !== 'Point') return [];
    const a = e.start.t, b = e.end.t ?? a;
    const state: 'all' | 'past' | 'now' | 'future' = !live ? 'all' : a == null ? 'future' : t < a ? 'future' : t <= b! ? 'now' : 'past';
    return [{ id: e.id, title: e.title, at: g.coordinates as LngLat, state, flag: flags.events.get(e.id), hearsay: e.narrative !== 'fact' }];
  }), [snap?.events, look, live, t, flags.events]);
  const portraits = useMemo(() => new Map(persons.flatMap(p => p.person?.portrait?.url ? [[p.id, fileUrl(p.person.portrait.url)] as [string, string]] : [])), [persons]);
  // 地图上方的播报：最近发生的三件事（事件 + 从这一刻起的关系），正在发生的亮着
  const feed = useMemo(() => {
    if (!live || !snap) return [];
    const name = (id: string, n?: string) => look.entities.get(id)?.name ?? n ?? '?';
    const items = [
      ...snap.events.filter(e => e.start.t != null && e.start.t <= t).map(e => {
        const who = e.participants.map(p => name(p.entityId, p.entityName));
        const head = who.length > 1 ? `${who.join('与')}：` : who.length ? `${who[0]} · ` : '';
        return { id: e.id, at: e.start.t!, when: e.start.label, kind: e.kind, text: `${head}${e.title}`, now: t <= (e.end.t ?? e.start.t!), hearsay: e.narrative !== 'fact' };
      }),
      ...snap.relations.filter(r => r.from?.t != null && r.from.t <= t).map(r => ({ id: r.id, at: r.from!.t!, when: r.from!.label, kind: 'relation', text: `${name(r.a)}与${name(r.b)}确认关系：${r.label}`, now: t - r.from!.t! < 60, hearsay: false })),
    ];
    return items.sort((x, y) => y.at - x.at).slice(0, 3);
  }, [live, snap, t, look]);
  const placeAt = (id: string | null | undefined): LngLat[] => { const g = id ? look.entities.get(id)?.place?.geo : null; return g?.type === 'Point' ? [g.coordinates as LngLat] : g?.type === 'Polygon' ? (g.coordinates[0] as LngLat[]) : []; };
  const fly = (coords: LngLat[], switchToMap = false) => {
    if (switchToMap) setWorldView('map');
    if (coords.length) setFocus({ coords, n: Date.now() });
  };
  // PRD 53：地图重新可见时按容器重排；打开设定提议虚影时自动切到地理地图让 ProposalBar 与虚影可见
  useEffect(() => {
    if (worldView === 'map') {
      const id = requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
      return () => cancelAnimationFrame(id);
    }
  }, [worldView]);
  useEffect(() => { if (ghostId) setWorldView('map'); }, [ghostId]);

  const pick = (s: Sel) => {
    setSel(s); setTab('detail'); setForm(null);
    if (embedded) setSideOpen(true); // 50：点实体时把收起的细节栏优雅展开
    if (s.kind === 'event') { const e = look.events.get(s.id); fly(placeAt(e?.placeId)); if (e?.start.t != null) setT(e.start.t); }
    else if (s.kind === 'place') fly(placeAt(s.id));
    else if (s.kind === 'leg') fly((legs.get(s.id)?.path?.coordinates ?? []) as LngLat[]);
    else if (s.kind === 'person') { const p = posMap.get(s.id); if (p?.at) fly([p.at]); }
  };
  // 48：解语花 focus_canvas 到人物 / 地点 / 事件：重取快照，等它出现在快照里再选中
  const wantSel = useRef<string | null>(null);
  useEffect(() => {
    if (!canvasTarget || canvasTarget.face !== 'world') return;
    wantSel.current = canvasTarget.entityId ?? canvasTarget.placeId ?? null;
    void reload();
  }, [canvasTarget?.nonce]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const id = wantSel.current; if (!id) return;
    const ent = look.entities.get(id);
    if (ent) { wantSel.current = null; pick({ kind: ent.kind === 'place' ? 'place' : 'person', id } as Sel); }
    else if (look.events.get(id)) { wantSel.current = null; pick({ kind: 'event', id }); }
  }, [look]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (refreshTick) { void reload(); reloadAssets(); } }, [refreshTick]); // eslint-disable-line react-hooks/exhaustive-deps
  // 48：作者点中的对象同步给右栏解语花
  const focusCb = useRef(onFocusChange); focusCb.current = onFocusChange;
  const selLabel = !sel ? null : sel.kind === 'place' || sel.kind === 'person' ? look.entities.get(sel.id)?.name ?? null : sel.kind === 'event' ? look.events.get(sel.id)?.title ?? null : null;
  useEffect(() => {
    const on = sel && (sel.kind === 'place' || sel.kind === 'person' || sel.kind === 'event');
    focusCb.current?.({ entityId: on ? sel!.id : null, placeId: sel?.kind === 'place' ? sel.id : null, label: on ? selLabel : null });
  }, [sel?.kind, sel?.id, selLabel]); // eslint-disable-line react-hooks/exhaustive-deps
  /** 48：嵌入外壳时，跳到别的面交给外壳（外壳切面并聚焦）。 */
  const toNovel = (ref?: { workId: string; chapterId?: string; sceneId?: string }) => {
    if (embedded) { onNavigate?.({ face: 'novel', workId: ref?.workId ?? null, sceneId: ref?.sceneId ?? null }); return; }
    if (ref) setNovelTarget(ref); setFace('novel');
  };
  const onMapPick = (m: MapPick) => pick({ kind: m.kind, id: m.id } as Sel);
  const pickConflict = (c: CreativeConflict | null) => {
    setSelConf(c); if (!c) return;
    if (embedded) setSideOpen(true);
    const coords = [...c.eventIds.flatMap(id => placeAt(look.events.get(id)?.placeId)), ...(c.legIds ?? []).flatMap(id => (legs.get(id)?.path?.coordinates ?? []) as LngLat[])];
    fly(coords);
    const first = c.eventIds.map(id => look.events.get(id)?.start.t).find(x => x != null); if (first != null) setT(first);
  };
  const openForm = (f: FormKind) => { setForm(f); setTab('form'); if (embedded) setSideOpen(true); };
  const editSel = (s: Sel) => openForm(s.kind === 'event' ? { kind: 'event', id: s.id } : s.kind === 'person' ? { kind: 'entity', entityKind: 'person', id: s.id } : s.kind === 'place' ? { kind: 'entity', entityKind: 'place', id: s.id }
    : s.kind === 'mode' ? { kind: 'mode', id: s.id } : s.kind === 'rule' ? { kind: 'rule', id: s.id } : { kind: 'edit', id: s.id });
  const removeSel = (s: Sel) => {
    const op: CreativeOp | null = s.kind === 'event' ? { op: 'event.remove', id: s.id } : s.kind === 'person' || s.kind === 'place' ? { op: 'entity.remove', id: s.id }
      : s.kind === 'edit' ? { op: 'edit.remove', id: s.id } : s.kind === 'mode' ? { op: 'mode.remove', id: s.id } : s.kind === 'rule' ? { op: 'rule.remove', id: s.id } : null;
    if (op) void act(async () => { await send([op]); setSel(null); setTab('check'); });
  };
  const drawRoute = (legId: string) => void requestDraw('line', '画这段路线').then(g => { if (g?.type === 'LineString') void act(() => send([{ op: 'route.draw', legId, path: g }])); });
  const redraw = (legId: string, hint = '') => void act(async () => { await send([{ op: 'route.redraw', legId, ...(hint.trim() ? { hint: hint.trim() } : {}) }]); setNotice('已让 AI 重画，画好后会出现在「待确认」（一般 25 秒到几分钟）。'); });
  const decide = (p: Proposal, d: 'accepted' | 'rejected' | 'deferred') => void act(() => send([{ op: 'proposal.decide', id: p.id, decision: d }]));
  const applyFixes = (fixes: Fix[]) => act(() => submitChunks(send, fixes.flatMap(f => f.ops)));
  const recheck = () => void act(async () => { const c = await adapter.check(); setSnap(s => s ? { ...s, check: c } : s); });
  const [judgeNote, setJudgeNote] = useState<string | null>(null);
  const judge = () => void act(async () => {
    setJudgeNote('模型正在读规则和事件…');
    try { const r = await adapter.judgeRules(); setSnap(s => s ? { ...s, check: r.check } : s);
      const n = r.check.conflicts.filter(c => c.kind === 'rule_model').length;
      setJudgeNote(r.judged ? `判了 ${r.judged} 条规则 · 疑似 ${n} 处 · ${r.cost.known && r.cost.value != null ? `¥${r.cost.value.toFixed(3)}` : '花费未知'}` : `规则和事件没变，沿用上次结果（疑似 ${n} 处，没花钱）`); }
    catch (e) { setJudgeNote(null); throw e; }
  });
  const importOsm = () => void act(async () => {
    const b = bbox.current; if (!b) return;
    await adapter.importNetwork({ source: 'osm', bbox: b }); setNetMsg('开始导入当前视野的 OSM 路网（公共 Overpass 偶尔要排队一两分钟）。');
  });
  const importAzgaar = (f: File) => void act(async () => {
    const text = await f.text(); const { assetId } = await adapter.uploadAsset(f.name, text);
    await adapter.importNetwork({ source: 'azgaar', assetId }); setNetMsg(`已上传「${f.name}」，开始导入道路。`);
  });
  const setBasemap = (kind: 'real' | 'blank') => void act(async () => {
    const b = bbox.current ?? [73, 18, 135, 54];
    await send([{ op: 'world.set', patch: { basemap: kind === 'real' ? { kind: 'real', bbox: b } : { kind: 'blank', scaleKmPerUnit: null } } }]);
  });

  // ── 左栏 ──
  const placeTree = (parent: string | null): { name: string; path: string; ext?: string; children?: any[]; meta?: any }[] =>
    places.filter(p => (p.place?.parentId ?? null) === parent).map(p => {
      const kids = placeTree(p.id);
      return { name: p.name, path: p.id, ext: '地', ...(kids.length ? { children: kids } : {}), meta: flags.people.has(p.id) ? <span className="cr-xp-meta" data-bad>▲</span> : undefined };
    });
  // 父级不在世界观里的地点也挂到根上，免得丢
  const orphan = places.filter(p => p.place?.parentId && !look.entities.has(p.place.parentId));
  const net = snap?.world.network;
  const add = (label: string, f: () => void) => !readOnly && <button className="cw-xp-add" onClick={f} title={label}>＋</button>;
  const sections: ExplorerSection[] = snap ? [
    { id: 'people', title: '人物', count: persons.length, actions: add('新建人物', () => openForm({ kind: 'entity', entityKind: 'person' })), body: <div className="dv-xp-list">{persons.map(p => <button key={p.id} aria-current={sel?.id === p.id || undefined} title={p.name} onClick={() => pick({ kind: 'person', id: p.id })}>
      <b>{p.name}{flags.people.has(p.id) && <i className="cw-dot" data-sev={flags.people.get(p.id)} />}</b><small>{(() => { const s = posMap.get(p.id); return s?.state === 'unknown' ? '位置未定' : s?.state === 'dead' ? '已故' : s?.state === 'move' ? '在路上' : s?.state === 'at' ? look.entities.get(look.events.get(s.eventId!)?.placeId ?? '')?.name ?? '在场' : '—'; })()}</small></button>)}</div> },
    { id: 'places', title: '地点', count: places.length, grow: true, actions: add('新建地点', () => openForm({ kind: 'entity', entityKind: 'place' })),
      body: <Tree nodes={[...placeTree(null), ...orphan.map(p => ({ name: p.name, path: p.id, ext: '地' }))]} active={sel?.kind === 'place' ? sel.id : undefined} onOpen={id => { if (look.entities.has(id)) pick({ kind: 'place', id }); }} /> },
    { id: 'modes', title: '交通方式', count: snap.modes.length, folded: true, actions: add('新建交通方式', () => openForm({ kind: 'mode' })), body: <div className="dv-xp-list">{snap.modes.map(m => <button key={m.id} onClick={() => pick({ kind: 'mode', id: m.id })}><b>{m.name}</b><small>{m.kmPerHour} km/h</small></button>)}</div> },
    { id: 'rules', title: '规则', count: snap.rules.length, folded: true, actions: add('新建规则', () => openForm({ kind: 'rule' })), body: <div className="dv-xp-list">{snap.rules.map(r => <button key={r.id} onClick={() => pick({ kind: 'rule', id: r.id })}><b title={r.text}><span className="cw-ell">{r.text}</span></b><small>{r.machine ? '程序能判' : '未覆盖'}</small></button>)}</div> },
    { id: 'edits', title: '改造层', count: snap.edits.length, folded: snap.edits.length > 4, actions: add('新建改造层', () => openForm({ kind: 'edit' })), body: <div className="dv-xp-list">{snap.edits.map(e => <button key={e.id} onClick={() => pick({ kind: 'edit', id: e.id })}><b>{e.title}{e.needsRemap && <i className="cw-dot" data-sev="suspect" />}</b><small>{e.valid.from?.label ?? '一直'} 起</small></button>)}</div> },
    { id: 'net', title: '底图与路网', folded: quietMap || !!snap.world.network.sources.length, body: <div className="cw-net">
      <div className="cw-seg" role="group" aria-label="底图">{([['real', '真实地图'], ['blank', '空白纸面']] as const).map(([k, l]) => <button key={k} aria-pressed={(k === 'real') === showReal} disabled={readOnly || busy || snap.world.basemap.kind === 'generated'} onClick={() => k === 'real' ? openReal() : setBasemap(k)}>{l}</button>)}</div>
      {snap.world.basemap.kind === 'generated' && <small>架空地图（Azgaar）</small>}
      {worldFic && <div className="cw-fic"><b>{worldFic.name}</b><small>{worldFic.source === 'found' ? '找到的地图' : '原创生成'} · {Math.round(worldFic.bounds[2] - worldFic.bounds[0])}×{Math.round(worldFic.bounds[3] - worldFic.bounds[1])} km{worldFic.scaleKnown ? '' : ' · 比例估算'}</small>
        {!readOnly && <button className="rh-btn" disabled={painting || busy} onClick={() => { setPainting(true); setPaintMsg('正在画，约一分钟…'); adapter.paintBasemap().then(r => { setPaintMsg(`画好了${r.cost?.known && r.cost.value != null ? `（¥${r.cost.value.toFixed(2)}）` : '（花费未知）'}`); return reload(); }, e => setPaintMsg(`没画成：${(e as Error).message}`)).finally(() => setPainting(false)); }}>{worldFic.layers.image ? '重画手绘风' : '画成手绘风'}</button>}
        {paintMsg && <small>{paintMsg}</small>}
        {worldFic.credit && <small>来源：{worldFic.credit.url ? <a href={worldFic.credit.url} target="_blank" rel="noreferrer">{worldFic.credit.title}</a> : worldFic.credit.title}{worldFic.credit.license ? ` · ${worldFic.credit.license}` : ''}{worldFic.credit.note ? ` · ${worldFic.credit.note}` : ''}</small>}</div>}
      {(snap.world.basemap.kind === 'fictional' || snap.world.basemap.kind === 'real') && <details className="cw-art-world" open={!!snap.world.conceptArts?.length || undefined}><summary>世界地图 · 概念美术{snap.world.conceptArts?.length ? ` · ${snap.world.conceptArts.length} 张` : ''}</summary>
        <ConceptArtPanel adapter={adapter} dossierId={snap.world.dossierId} target="world" arts={snap.world.conceptArts ?? []} current={worldFrame(snap)?.image ?? null} readOnly={readOnly} onChanged={() => reload()}
          hint={snap.world.basemap.kind === 'real' ? '描述想叠在真实地图上的样子（叠加，不替换）' : '描述整张世界地图的样子'} /></details>}
      {quietMap ? <p>还没有带地理坐标的地点。故事发生在真实的地方时，点「真实地图」再导入路网。</p> : <><p>{net?.state === 'importing' ? '导入中…' : net?.state === 'failed' ? `导入失败：${net.error ?? ''}` : net?.sources.length ? net.sources.map(s => `${s.kind === 'osm' ? 'OSM' : s.kind === 'azgaar' ? 'Azgaar' : s.kind === 'generated' ? '生成道路' : s.kind === 'found' ? '找到的道路' : '手绘'} · ${s.edges.toLocaleString()} 段`).join('；') : '还没有路网：没有路网就只能靠 AI 推断路线'}</p>
      {!readOnly && <><button className="rh-btn" disabled={busy || net?.state === 'importing'} onClick={importOsm}>按当前视野导入 OSM</button>
        <label className="rh-btn cw-file">上传 Azgaar 道路 GeoJSON<input type="file" accept=".geojson,.json,application/geo+json" onChange={e => { const f = e.target.files?.[0]; if (f) importAzgaar(f); e.target.value = ''; }} /></label></>}</>}
      {netMsg && <small>{netMsg}</small>}
    </div> },
    { id: 'versions', title: '版本', count: snap.versions.length, folded: true, body: <VersionsPanel adapter={adapter} snap={snap} viewing={viewing} busy={busy} readOnly={readOnly}
      onView={n => { setAsWork(null); setViewing(n); setSel(null); }} onSave={summary => act(async () => { const v = await adapter.saveVersion(summary); setNotice(`已保存为 v${v.n}（${v.changes} 条改动）。`); await reload(); })} /> },
  ] : [];

  // 41 第二批：素材视图（左栏 assets 标签）
  const assetSections: ExplorerSection[] = assetTree ? (() => {
    const KIND_ZH_ASSET: Record<string, string> = { text: '文本', image: '图片', model: '模型', video: '视频', geo: '地理', audio: '音频' };
    const folderSections: ExplorerSection[] = assetTree.folders.filter(f => f.count > 0 || f.depth === 1).map(f => ({
      id: f.id,
      title: f.path,
      count: f.count,
      folded: f.count === 0,
      body: <div className="dv-xp-list">{assetTree.assets.filter(a => a.folderId === f.id && a.status === 'active').map(a => (
        <button key={a.id} aria-current={selAsset?.id === a.id || undefined} onClick={() => openAsset(a)}>
          <b>{a.name}</b>
          <small>{KIND_ZH_ASSET[a.kind] ?? a.kind} · v{a.current?.n ?? '—'}{a.usedBy > 0 ? ` · 使用 ${a.usedBy}` : ''}</small>
        </button>
      ))}</div>,
    }));
    const trash: ExplorerSection[] = deletedAssets.length ? [{ id: 'deleted', title: '已删除', count: deletedAssets.length, folded: true,
      body: <div className="dv-xp-list">{deletedAssets.map(a => <button key={a.id} aria-current={selAsset?.id === a.id || undefined} onClick={() => openAsset(a)}>
        <b>{a.name}</b><small>{assetTree.folders.find(f => f.id === a.folderId)?.path ?? ''} · 点开可恢复</small></button>)}</div> }] : [];
    if (!folderSections.length && !trash.length) return [{ id: 'empty', title: '素材库', body: <div className="dv-xp-list"><small>这个档案的素材库还没建好，出过的立绘和原画暂时不在这里。人物卡片和地点卡片上仍然能看到它们。</small><button className="rh-btn" onClick={reloadAssets}>重新读取</button></div> }];
    return [...folderSections, ...trash];
  })() : assetErr ? [{ id: 'err', title: '载入失败', body: <div className="dv-xp-list"><small>{assetErr}</small><button className="rh-btn" onClick={reloadAssets}>重试</button></div> }]
    : [{ id: 'loading', title: '素材库', body: <div className="dv-xp-list"><small>载入中…</small></div> }];

  // 41：/ 菜单里的 workflow。候选项把当前选中的人物 / 地点排第一，表单默认就是它
  const selName = sel ? look.entities.get(sel.id)?.name : undefined;
  const personNames = [...(sel?.kind === 'person' && selName ? [selName] : []), ...persons.map(p => p.name).filter(n => n !== (sel?.kind === 'person' ? selName : undefined))];
  const artTargets = [...(sel?.kind === 'place' && selName ? [selName] : []), '整张世界地图', ...places.map(p => p.name).filter(n => n !== (sel?.kind === 'place' ? selName : undefined))];
  const cmdOptions = commands.map(c => c.id === 'workflow:portrait' ? { ...c, params: { ...c.params, properties: { entityId: { ...c.params.properties.entityId, enum: personNames } } } }
    : c.id === 'workflow:concept-art' ? { ...c, params: { ...c.params, properties: { target: { type: 'string', title: '画哪里', enum: artTargets }, ...c.params.properties }, required: ['target', ...(c.params.required ?? [])] } }
    : c).filter(c => c.id !== 'workflow:portrait' || personNames.length > 0);
  const yuan = (x: { value: number | null; known: boolean } | null | undefined) => x?.known && x.value != null ? `¥${x.value.toFixed(2)}` : '花费未知';
  const runWorkflow = async (id: string, args: Record<string, string>): Promise<string> => {
    if (readOnly) throw new Error('正在只读查看，先回到草稿');
    let line: string;
    if (id === 'workflow:paint-basemap') {
      const r = await adapter.paintBasemap(args.note); line = `重画手绘风：底图已换成新图（${yuan(r.cost)}）`;
    } else if (id === 'workflow:concept-art') {
      const place = places.find(p => p.name === args.target);
      const r = await adapter.conceptArt(place ? place.id : 'world', args.description, args.style);
      line = `地点原画：${place ? place.name : '整张世界地图'} → 新图（${yuan(r.cost)}），在地点卡片「概况」里能看到，「地图」页里可以选用为底图`;
    } else if (id === 'workflow:portrait') {
      const person = persons.find(p => p.name === args.entityId);
      if (!person) throw new Error('没找到这个人物');
      if (!person.person?.look?.trim()) throw new Error(`「${person.name}」还没写外貌。先在人物「详情」或「编辑」里写外貌，再出立绘。`);
      // 接口收下就返回，图在后台一张张画：等四张都落定再报结果和实际花费
      const r = await adapter.drawAsset(person.id, {});
      let v = r.version;
      for (let i = 0; i < 60 && Object.values(v.views ?? {}).some(x => x && ['generating', 'pending', 'queued', 'running'].includes((x as { state?: string }).state ?? '')); i++) {
        await new Promise(res => setTimeout(res, 5000));
        v = (await adapter.asset(person.id)).versions.find(x => x.id === r.version.id) ?? v;
      }
      const views = Object.values(v.views ?? {}) as { state?: string }[];
      const bad = views.filter(x => x.state === 'failed').length, wait = views.filter(x => x.state && x.state !== 'saved' && x.state !== 'failed').length;
      line = `出立绘：${person.name} → v${v.n}${bad ? `，${bad} 张没画成` : ''}${wait ? `，${wait} 张还在画` : ''}（${yuan((v as { cost?: { value: number | null; known: boolean } }).cost)}）`;
    } else throw new Error('这条命令前端还不会跑');
    await reload(); reloadAssets();
    return line;
  };

  // ── 右栏 ──
  const formFor = (f: FormKind) => {
    const done = () => { setForm(null); setTab(sel ? 'detail' : 'check'); };
    if (f.kind === 'entity') return <EntityForm key={f.id ?? 'new' + f.entityKind} entityKind={f.entityKind} init={f.id ? look.entities.get(f.id) : undefined} places={places} submit={send} onDone={done} draw={requestDraw} />;
    if (f.kind === 'event') return <EventForm key={f.id ?? 'new'} init={f.id ? look.events.get(f.id) : undefined} personId={f.personId} persons={persons} places={places} modes={snap!.modes} submit={send} onDone={done} />;
    if (f.kind === 'mode') return <ModeForm key={f.id ?? 'new'} init={snap!.modes.find(m => m.id === f.id)} submit={send} onDone={done} />;
    if (f.kind === 'rule') return <RuleForm key={f.id ?? 'new'} init={f.id ? look.rules.get(f.id) : undefined} submit={send} onDone={done} />;
    return <EditForm key={f.id ?? 'new'} init={snap!.edits.find(e => e.id === f.id)} places={places} modes={snap!.modes} submit={send} onDone={done} draw={requestDraw} />;
  };
  const hard = conflicts.filter(c => c.severity === 'hard').length, sus = conflicts.length - hard;
  const pending = snap?.proposals.length ?? 0;
  const empty = snap && !snap.entities.length && !snap.events.length;
  // 46：以服务端快照为准，顾问 save_world 改名、撤销、刷新都一致
  const title = snap?.world.title || dossier?.title || '世界观';

  // 42：公共资产库按账号、不依赖世界观快照，放在快照分支之前；快照没到只禁用「引用到当前档案」。
  const carry = (c: Carry) => {
    setHandoff({ id: crypto.randomUUID(), dossierId: adapter.dossierId, ...c });
    if (c.face === 'world') { setTab('assistant'); void reload(); }
    setFace(c.face);
  };
  if (face === 'vault') return <LiveVault adapter={adapter} canRef={!!snap} worldTitle={title} file={file} reduced={reduced} chrome={chrome} dossier={dossier} onFace={f => { setFace(f); if (f === 'world') void reload(); }} onReferenced={loadAssets} onCarry={carry} />;
  // 46：顾问回复里的「下一步」：把计划交接到目标面（与 04 carry 同一条一次性交接）
  const nextStep = (step: NextStepAction, handoffId: string) => {
    setHandoff({ id: handoffId, dossierId: adapter.dossierId, face: step.targetFace, draft: step.plan, autoRun: step.autoRun });
    if (step.targetFace === 'world') { setTab('assistant'); void reload(); }
    setFace(step.targetFace);
  };
  const dock = (f: CarryFace) => ({ assetAt, handoff: handoffFor(f), onHandoffConsumed: consumeHandoff, onNextStep: nextStep });
  if (face === 'video' && snap) return <LiveVideo adapter={adapter} snapshot={snap} file={file} reduced={reduced} chrome={chrome} dossier={dossier} dock={dock('video')} onFace={f => { setFace(f); if (f === 'world') void reload(); }} />;
  if (face === 'novel' && snap) return <LiveNovel adapter={adapter} snapshot={snap} initial={novelTarget} file={file} reduced={reduced} chrome={chrome} dossier={dossier} dock={dock('novel')} onWorld={s => { setFace('world'); if (s) pick(s); void reload(); }} onVideo={() => setFace('video')} onVault={() => setFace('vault')} />;

  const body = <div className="cr rh cw" data-embedded={embedded || undefined} data-side={sideOpen || undefined}>
      <Explorer key={`${snap ? 'ready' : 'loading'}:${xpView}:${assetTree ? 1 : 0}:${deletedAssets.length ? 1 : 0}`} code="CRTV" open={xpOpen} view={xpView} onView={setXpView} onToggle={() => setXpOpen(v => !v)} title="world/"
        sections={xpView === 'assets' ? assetSections : sections}
        views={[{ id: 'files', label: '资源管理器', icon: <svg viewBox="0 0 24 24"><path d="M5 3h9l5 5v13H5z" /><path d="M14 3v5h5" /></svg> },
          { id: 'assets', label: '素材', icon: <svg viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="8.5" cy="8.5" r="1.5" /><path d="M21 15l-5-5L5 21" /></svg> }]}
        badges={{ files: hard || undefined, assets: assetTree?.assets.filter(a => a.status === 'active').length || undefined }} />
      <section className="cr-center cw-center" data-wb-panel>
        <header className="dv-bar cr-bar">
          <div className="dv-bar-id"><b>WORLD</b><small>世界观<br />CANON</small></div>
          <div className="cr-work"><small>{worldView === 'wall' ? 'WORLD · 资产定妆墙' : 'WORLD · 地理地图'}</small><strong>《{title}》</strong><span>{snap ? `${places.length} 个地点 · ${persons.length} 位人物 · ${snap.events.length} 条事件` : '载入中…'}</span></div>
          {snap && <div className="cw-bar-acts">
            <div className="cw-view-seg" role="group" aria-label="世界观视图">
              <button data-tour-tab="crtv-world-wall" aria-pressed={worldView === 'wall'} onClick={() => setWorldView('wall')}>定妆墙</button>
              <button data-tour-tab="crtv-world-map" aria-pressed={worldView === 'map'} onClick={() => { setWorldView('map'); requestAnimationFrame(() => window.dispatchEvent(new Event('resize'))); }}>地理地图</button>
            </div>
            {works.length > 0 && <select className="cw-aswork" aria-label="按作品看" value={asWork ?? ''} onChange={e => { setViewing(null); setAsWork(e.target.value || null); setSel(null); }}><option value="">看草稿（共享世界观）</option>{works.map(w => <option key={w.id} value={w.id}>按《{w.title}》看</option>)}</select>}
            {/* 50：嵌入时右栏默认收起，这个低调开关按需展开（检查 / 待确认 / 细节） */}
            {embedded && <button className="rh-btn cw-side-toggle" data-tour-action="crtv-side-toggle" aria-pressed={sideOpen} onClick={() => setSideOpen(v => !v)}
              title={sideOpen ? '收起检查与细节，把宽度还给世界视图' : '展开检查、待确认与实体细节'}>
              检查 / 细节{hard + sus > 0 && <em data-sev={hard ? 'hard' : 'suspect'}>{hard + sus}</em>}
            </button>}
            {!readOnly && <button className="rh-btn" onClick={() => openForm({ kind: 'event', personId: sel?.kind === 'person' ? sel.id : undefined })}>＋ 事件</button>}</div>}
        </header>
        {viewing != null && <div className="cw-banner">正在只读查看 v{viewing}（历史版本不做检查）<button className="rh-btn" onClick={() => setViewing(null)}>回到草稿</button></div>}
        {asWork && (() => { const w = works.find(x => x.id === asWork), st = w?.setting; return <div className="cw-banner">按《{w?.title}》的实际设定看（只读）：基于 v{st?.baseVersion ?? w?.baseVersion}{st?.picks.length ? ` · 采用了 ${st.picks.length} 条新设定` : ''}{st?.overrides.length ? ` · 本作品改写 ${st.overrides.length} 条` : ''} · 检查按这套组合算<button className="rh-btn" onClick={() => setAsWork(null)}>回到草稿</button></div>; })()}
        {notice && <div className="cw-banner" role="status">{notice}<button className="rh-btn" onClick={() => setNotice(null)}>知道了</button></div>}
        {net?.state === 'failed' && <div className="cw-banner" role="alert">路网导入失败：{net.error || '原因未知'}。{realMap ? '把地图移到故事发生的地方，再按当前视野重新导入。' : '可以重新上传道路文件。'}</div>}
        {loadErr && !snap ? <div className="cw-blank"><p>世界观没读出来：{loadErr}</p><button className="rh-btn" onClick={() => void reload()}>重试</button></div>
          : !snap ? <div className="cw-blank"><p>载入中…</p></div>
          : <>
            <div className="cw-wall-host" hidden={worldView !== 'wall'}>
              <WorldBibleWall
                adapter={adapter}
                snap={snap}
                portraits={portraits}
                readOnly={readOnly}
                hasWork={works.length > 0}
                onPickPlace={id => pick({ kind: 'place', id })}
                onFocusPlace={id => setSel({ kind: 'place', id })}
                onPickPerson={id => pick({ kind: 'person', id })}
                onPickEvent={id => pick({ kind: 'event', id })}
                onPickRule={id => pick({ kind: 'rule', id })}
                onCreateEntity={entityKind => openForm({ kind: 'entity', entityKind })}
                onGoVideo={pid => {
                  if (!works.length) { setNotice('还没有作品，先在「02 正文」建一部作品再去 03 拍戏。'); return; }
                  if (onNavigate) onNavigate({ face: 'video', placeId: pid });
                  else setFace('video');
                }}
                onSaveStyle={v => send([{ op: 'world.set', patch: { artStyle: v || null } }])}
                onReload={() => reload()}
              />
            </div>
            <div className="cw-stage" hidden={worldView !== 'map'}>
            <WorldMap cfg={cfg} real={showReal}network={netGeo} planar={planar} fictional={fic} overlay={snap.world.basemap.kind === 'real' && snap.world.basemap.image ? { bounds: snap.world.basemap.bbox, image: artUrl(snap.world.dossierId, snap.world.basemap.image) } : null}
              places={places} edits={edits} legs={[...legs.values()]} people={people} moment={moment} events={mapEvents} portraits={portraits} ghost={board?.g ?? null} ai={aiMarks}
              sel={{ entityId: sel?.kind === 'person' ? sel.id : undefined, placeId: sel?.kind === 'place' ? sel.id : undefined, legIds: sel?.kind === 'leg' ? [sel.id] : undefined }}
              flags={{ legs: flags.legs, people: flags.people }} hiLegs={new Set(selConf?.legIds ?? [])} focus={focus} draw={draw}
              onPick={onMapPick} onView={b => { bbox.current = b; }} />
            {aiFocus && <div className="cw-ai-step" role="status"><i />{aiFocus.mode === 'creative_writer' ? '写作助手' : aiFocus.mode === 'creative_director' ? '导演' : '顾问'} · {aiFocus.step}</div>}
            {ghostProp && (preview?.proposalId === ghostProp.id || pvErr) && <ProposalBar proposal={ghostProp} preview={preview?.proposalId === ghostProp.id ? preview : null} previewError={pvErr} proposals={[...advProps, ...snap.proposals]} ruleJudged={snap.check?.conflicts.filter(c => c.kind === 'rule_model').length ?? 0} busy={busy || readOnly}
              onDecide={d => { decide(ghostProp, d); setGhostId(null); }} onClose={() => setGhostId(null)}
              onRevise={text => ghostProp.runId ? adapter.sayAssistant(ghostProp.runId, text, { proposalId: ghostProp.id }).then(() => setNotice(null)) : Promise.reject(Error('这条提议不是在顾问对话里交的，没法续着改。'))} />}
            {feed.length > 0 && <ol className="cw-feed" aria-live="polite">{feed.map(f => <li key={f.id} data-now={f.now || undefined} data-kind={f.kind}>
              <time>{f.when}</time><span>{f.text}{f.hearsay && <small>（传闻 / 非实写）</small>}</span></li>)}</ol>}
            {empty && !draw && <div className="cw-guide" data-has-net={!!netGeo || undefined}><b>{netGeo ? '路网已经导入，还没有人物和地点' : '这是一个空世界观'}</b>
              <p>{netGeo ? '图上的细线就是导入的道路。先建地点和人物，给人物加几条带时间和地点的事件，就能沿这些路走。' : quietMap ? `可以在右边直接跟${embedded ? '解语花' : '顾问'}聊故事灵感，或先建人物与地点。` : realMap ? '把地图移到故事发生的地方，导入那一块的路网；再建人物、地点，给人物加几条带时间和地点的事件，拖时间轴就能看到人物沿路移动。' : '故事发生在真实的地方，就先换成真实地图；架空世界可以上传 Azgaar 导出的道路，或者就在空白纸面上画。'}</p>
              <div className="cw-row">{!quietMap && !realMap && <button className="rh-btn is-solid" onClick={openReal}>用真实地图</button>}
                <button className={`rh-btn${quietMap || realMap ? ' is-solid' : ''}`} onClick={() => openForm({ kind: 'entity', entityKind: 'person' })}>建第一个人物</button><button className="rh-btn" onClick={() => openForm({ kind: 'entity', entityKind: 'place' })}>建一个地点</button>
                {quietMap && !readOnly && <button className="rh-btn" onClick={openReal}>用真实地图</button>}
                {showReal && <button className="rh-btn" onClick={importOsm}>按当前视野导入路网</button>}</div></div>}
            <StoryTimeline persons={board ? [...persons, ...board.newPersons] : persons} events={board ? [...snap.events, ...board.ghostEvents] : snap.events} span={span} t={t} onT={setT} flags={flags.events}
              selEvent={sel?.kind === 'event' ? sel.id : null} onPickEvent={id => { const ge = board?.ghostEvents.find(e => e.id === id); if (ge) { if (ge.start.t != null) { setT(ge.start.t); setLive(true); } return; } pick({ kind: 'event', id }); }}
              selPerson={sel?.kind === 'person' ? sel.id : null} onPickPerson={id => pick({ kind: 'person', id })} pos={posMap} reduced={reduced} live={live} onLive={setLive}
              marks={board || aiMarks ? { ...(board?.marks ?? { ghost: new Set(), old: new Set(), hi: new Set() }), ai: aiMarks?.evIds ?? new Set() } : undefined} />
          </div></>}
      </section>
      {sideOpen && <aside className="cw-side" aria-label="检查与待确认">
        <nav className="cw-tabs" role="tablist">
          <button role="tab" data-tour-tab="crtv-side-check" aria-selected={tab === 'check'} onClick={() => setTab('check')}>检查<em data-sev={hard ? 'hard' : sus ? 'suspect' : undefined}>{hard + sus || ''}</em></button>
          <button role="tab" data-tour-tab="crtv-side-props" aria-selected={tab === 'props'} onClick={() => setTab('props')}>待确认<em>{pending || ''}</em></button>
          <button role="tab" data-tour-tab="crtv-side-detail" aria-selected={tab === 'detail'} onClick={() => setTab('detail')} disabled={!sel}>详情</button>
          <button role="tab" data-tour-tab="crtv-side-impact" aria-selected={tab === 'impact'} onClick={() => setTab('impact')}>影响</button>
          {!embedded && <button role="tab" aria-selected={tab === 'assistant'} onClick={() => setTab('assistant')}>顾问</button>}
          {selAsset && <button role="tab" aria-selected={tab === 'asset'} onClick={() => setTab('asset')}>素材</button>}
          {form && <button role="tab" aria-selected={tab === 'form'} onClick={() => setTab('form')}>编辑</button>}
          {embedded && <button role="tab" className="cw-side-close" aria-label="收起细节栏" title="收起，把宽度还给世界视图" onClick={() => setSideOpen(false)}>×</button>}
        </nav>
        <div className="cw-side-body">
          {!snap ? null
            : tab === 'check' && preview && ghostProp && !allConf ? <GhostConflicts title={ghostProp.title} preview={preview} look={look} onAll={() => setAllConf(true)} />
            : tab === 'check' ? <CheckPanel check={snap.check} look={look} sel={selConf?.id ?? null} onSel={pickConflict} onApply={applyFixes} onRecheck={recheck} onJudge={readOnly ? undefined : judge} judgeNote={judgeNote} busy={busy || readOnly} />
            : tab === 'props' ? <><button className="rh-btn" onClick={() => toNovel()}>小说提议、候选与正文改稿 →</button>
              {(() => { const adv = advProps; return adv.length > 0 && <div className="cw-pane cw-advlist"><span className="rh-micro">设定提议 · {adv.length} · 点一条画在看板上</span>
                {adv.slice(0, 30).map(p => <button key={p.id} aria-current={ghostId === p.id || undefined} onClick={() => { setAllConf(false); setGhostId(p.id); }}><b>{p.title}</b><small>{p.runId ? '顾问' : '导入 / 其他'} · {p.ops.length} 项</small></button>)}</div>; })()}<ProposalList voided={voided} proposals={snap.proposals.filter(p => p.kind === 'route')} legs={legs} look={look} onDecide={decide} onRedraw={redraw} onDraw={drawRoute} onFocusLeg={id => fly((legs.get(id)?.path?.coordinates ?? []) as LngLat[], true)} busy={busy || readOnly} /></>
            : tab === 'impact' ? <ImpactPanel adapter={adapter} snap={snap} works={works} onOpenScene={ref => toNovel(ref)}
                onWorksChanged={() => void adapter.works().then(setWorks)}
                onEditItem={c => { setAsWork(null); setViewing(null); const ent = snap.entities.find(e => e.id === c.itemId); const s: Sel | null = c.kind === 'event' ? { kind: 'event', id: c.itemId } : ent ? { kind: ent.kind === 'place' ? 'place' : 'person', id: c.itemId } : c.kind === 'rule' ? { kind: 'rule', id: c.itemId } : c.kind === 'mode' ? { kind: 'mode', id: c.itemId } : c.kind === 'edit' ? { kind: 'edit', id: c.itemId } : null; if (s) { setSel(s); editSel(s); setNotice('改完存成新版本，影响清单会按新版本重算。'); } }} />
            : tab === 'assistant' && !embedded ? <div className="cw-dock"><CreativeAssistant adapter={adapter} viewing={(() => { const r = !sel ? null : sel.kind === 'place' || sel.kind === 'person' ? { kind: sel.kind, label: look.entities.get(sel.id)?.name } : sel.kind === 'event' ? { kind: 'event' as const, label: look.events.get(sel.id)?.title } : sel.kind === 'rule' ? { kind: 'rule' as const, label: look.rules.get(sel.id)?.text } : null;
              return { face: 'world' as const, ...(r?.label ? { ref: { kind: r.kind, id: sel!.id, label: r.label.slice(0, 40) } } : {}) }; })()} onUpdate={() => void reload()} initialMode="creative_advisor" onBoard={id => { setAllConf(false); setGhostId(id); }}
              {...dock('world')} onNextStep={nextStep}
              commandOptions={cmdOptions} onWorkflow={runWorkflow} /></div>
            : tab === 'form' && form ? formFor(form)
            : tab === 'asset' && selAsset ? <AssetPanel adapter={adapter} assetId={selAsset.id} readOnly={readOnly} onChanged={() => { reloadAssets(); void reload(); }} />
            : sel ? <>{sel.kind === 'place' && look.entities.get(sel.id) && <nav className="cw-ptabs" role="tablist" aria-label="地点卡片">{([['info', '概况'], ['map', '地图']] as const).map(([k, l]) => <button key={k} role="tab" aria-selected={placeTab === k} onClick={() => setPlaceTab(k)}>{l}</button>)}</nav>}
              {sel.kind === 'place' && placeTab === 'map' && look.entities.get(sel.id) ? <div className="cw-pane cw-detail"><h3>{look.entities.get(sel.id)!.name}</h3><PlaceMapPanel adapter={adapter} snap={snap} place={look.entities.get(sel.id)!} readOnly={readOnly} onChanged={() => reload()} /></div>
              : <Detail extra={sel.kind === 'place' && look.entities.get(sel.id) ? <PlaceArt adapter={adapter} snap={snap} place={look.entities.get(sel.id)!} readOnly={readOnly} onChanged={() => reload()} /> : sel.kind === 'person' && look.entities.get(sel.id) ? <PersonLook entity={look.entities.get(sel.id)!} artStyle={snap.world.artStyle} adapter={adapter} readOnly={readOnly} ev={assetEv}
              onSaveLook={async v => { const e = look.entities.get(sel.id)!; await send([{ op: 'entity.update', id: e.id, patch: { person: { ...(e.person ?? {}), look: v || null } } }]); }}
              onSaveStyle={v => send([{ op: 'world.set', patch: { artStyle: v || null } }])} /> : null} works={works} onOpenWork={ref => toNovel(ref)} sel={sel} look={look} legs={legs} edits={snap.edits} modes={snap.modes} conflicts={conflicts} onPick={pick} onEdit={readOnly ? () => {} : editSel} onRemove={readOnly ? () => {} : removeSel} onDraw={drawRoute} onRedraw={id => redraw(id)} />}
</>
            : <p className="cw-muted cw-pane">在地图、时间轴或左栏里点一个东西看详情。</p>}
        </div>
        {selConf && tab !== 'check' && <button className="cw-confbar" data-sev={selConf.severity} onClick={() => setTab('check')}>{selConf.severity === 'hard' ? '确定冲突' : '疑似'} · {KIND_ZH[selConf.kind] ?? ''} · 回到检查</button>}
      </aside>}
    </div>;
  if (embedded) return body;
  return <BenchFrame code="CRTV" section="004" file={file} reduced={reduced} chrome={chrome} face="world" onFace={f => { if (f === 'novel' || f === 'video' || f === 'vault') setFace(f); }}
    faces={[{ id: 'world', label: '世界观', en: 'WORLD', badge: hard }, { id: 'novel', label: '小说', en: 'NOVEL', locked: !snap }, { id: 'video', label: '视频', en: 'VIDEO', locked: !snap }, { id: 'vault', label: '公共资产库', en: 'VAULT · 跨项目共享' }]}
    strip={<>《{title}》 <i>·</i> 人物 {persons.length} <i>·</i> 事件 {snap?.events.length ?? 0} <i>·</i> 红 {hard} · 黄 {sus}</>}
    shutterLines={f => [`> open world · ${title}`, `> face · ${f.en.toLowerCase()}`, '> ready']}
    status={<><span><i className="en-sq" />《{title}》</span><span>修订 {snap?.world.revision ?? '—'} · v{snap?.world.version.latest ?? 0}{snap?.world.version.draftChanges ? ` ＋${snap.world.version.draftChanges} 处未成版` : ''}</span>
      <span data-alert={hard > 0 || undefined}>确定冲突 {hard}</span><span>疑似 {sus}</span><span>待确认 {pending}</span>
      <span>花费 {cost ? (cost.known && cost.value != null ? `¥${cost.value.toFixed(2)}` : '未知') : '—'}</span><span>真实数据</span></>}>
    {body}
  </BenchFrame>;
}

