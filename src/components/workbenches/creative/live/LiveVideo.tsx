// MVP-3 视频面（契约 §13.6）：左正文、中白模视口、下镜头条、右详情 / 导演 / 提议。
// 取向照 1D：导演交的白模和镜头先是虚影，接受才落账；导演在看什么，正文、视口、镜头条上描一圈。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BoardFocus, CreativeDirectorCommandEvent, RefEvent, Proposal, ProposalPreview, SceneCut, Shot, ShotTake, TakeRefs, TakeRefSource, V3, Whitebox, WhiteboxPrim, Work, WorldSnapshot } from '../../../../../packages/contracts/src/creative';
import BenchFrame from '../../BenchFrame';
import type { BenchProps } from '../../WorkbenchStudio';
import { CreativeError, type CreativeAdapter } from './adapter';
import { ProposalBar } from './Board';
import { exportGlb } from './gltf';
import { innLobbyTemplate } from './furniture';
import { CreativeAssistant, type DockBridge } from './NovelPanels';
import type { EmbedProps } from './embed';
import { fileUrl } from './PersonLook';
import { recordShot, Viewport3, type Doll, type Mark, type Scene3, type ViewportHandle } from './Viewport3';
import { catalogOf, kimodoMotionOf, modelUrlOf, type ResolvedMotion } from './stage-assets';
import type { Catalog, CameraKey, Motion, VaultAsset, VaultSummary, VaultType } from '../../../../../packages/contracts/src/vault';
import type { Face } from './LiveVault';
import './video-live.css';

const isGhost = (id: string) => id.startsWith('pv:');
const r2 = (x: number) => Math.round(x * 100) / 100;
/**
 * 45：家具的一次临时变换（拖动或滑杆进行中）。
 * c / rotY 直接进 scene3（只走 sample）；s 只在提交时用，拖动中靠 k 驱动 Viewport3 的 live 等比缩放，
 * 免得每个输入事件都改装配键、重建几何、重载 GLB。
 */
type PrimEdit = { id: string; c?: V3; rotY?: number; s?: V3; k?: number };
/** 视场角的人话：换算到 35mm 等效焦距的粗略分档。 */
const lensHint = (fov: number) => fov <= 32 ? '偏长焦' : fov >= 58 ? '偏广角' : '标准';
const POSE: { id: 'stand' | 'sit' | 'walk'; label: string }[] = [{ id: 'stand', label: '站' }, { id: 'sit', label: '坐' }, { id: 'walk', label: '走' }];
/** 参考图来源的人话。 */
const SOURCE: Record<TakeRefSource, string> = { portrait: '01 立绘', vault: '04 公共库', place_ref: '01 地点实景', none: '不传', unavailable: '没取到图' };

/** 一条已解析的公共库绑定：ok 的才进舞台，坏的保留 UUID 并在控件旁提示。 */
type Bound =
  | { ok: true; name: string; motion?: ResolvedMotion; keys?: CameraKey[]; url?: string }
  | { ok: false; why: string };

/**
 * 公共库绑定：活跃列表按 type 取一次，详情按 UUID 按需取并缓存。
 * 可用性在读详情时判断：404 / status === 'deleted' / content.type 不符 → 标记不可用，不改世界文档。
 */
function useVaultBindings(adapter: CreativeAdapter, ids: { motion: string[]; camera: string[]; model3d: string[] }) {
  const [lists, setLists] = useState<Record<VaultType, VaultSummary[]>>({} as Record<VaultType, VaultSummary[]>);
  const [bound, setBound] = useState<Record<string, Bound>>({});
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const seen = useRef(new Set<string>()), [nonce, setNonce] = useState(0);
  useEffect(() => {
    let off = false;
    // 45：character / scene 只要活跃列表（出片参考图的下拉候选），不按 UUID 解详情
    for (const type of ['motion', 'camera', 'model3d', 'character', 'scene'] as const)
      void adapter.vault.vaultAssets({ type, status: 'active' }).then(r => { if (!off) setLists(x => ({ ...x, [type]: r.assets })); }, () => { /* 列表取不到就只剩解绑 */ });
    void catalogOf(() => adapter.vault.mesh2motionCatalog()).then(c => { if (!off) setCatalog(c); }, () => { /* 目录断开：舞台走同色分节人偶 */ });
    return () => { off = true; };
  }, [adapter]);
  const key = `${ids.motion.join(',')}|${ids.camera.join(',')}|${ids.model3d.join(',')}`;
  useEffect(() => {
    let off = false;
    const want: { id: string; type: VaultType }[] = [
      ...ids.motion.map(id => ({ id, type: 'motion' as const })),
      ...ids.camera.map(id => ({ id, type: 'camera' as const })),
      ...ids.model3d.map(id => ({ id, type: 'model3d' as const })),
    ];
    for (const { id, type } of want) {
      if (seen.current.has(id)) continue; // 同一个错误每次加载只提示一次
      seen.current.add(id);
      void adapter.vault.vaultAsset(id).then(a => {
        if (off) return;
        setBound(x => ({ ...x, [id]: resolveAsset(a, type) }));
      }, () => { if (!off) setBound(x => ({ ...x, [id]: { ok: false, why: '资产不可用' } })); });
    }
    return () => { off = true; };
  }, [adapter, key, nonce]); // eslint-disable-line react-hooks/exhaustive-deps
  /** 重开镜头 / 从 04 返回：清掉记忆重新核对（恢复的资产可再次生效）。 */
  const refresh = useCallback(() => { seen.current.clear(); setBound({}); setNonce(n => n + 1); }, []);
  return { lists, bound, catalog, refresh };
}
function resolveAsset(a: VaultAsset, type: VaultType): Bound {
  if (a.status === 'deleted') return { ok: false, why: '资产已回收' };
  if (a.content.type !== type) return { ok: false, why: '资产类型不符' };
  if (a.content.type === 'camera') return a.content.keys?.length ? { ok: true, name: a.name, keys: a.content.keys } : { ok: false, why: '运镜没有关键帧' };
  if (a.content.type === 'model3d') { const url = modelUrlOf(a); return url ? { ok: true, name: a.name, url } : { ok: false, why: '入口文件缺失' }; }
  if (a.content.type === 'motion') {
    const m = a.content.motion;
    if (m.engine === 'mesh2motion') return m.steps.length ? { ok: true, name: a.name, motion: { kind: 'sequence', seq: m } } : { ok: false, why: '动作没有分段' };
    if (m.engine === 'kalidokit') return m.poses.length ? { ok: true, name: a.name, motion: { kind: 'poses', poses: m.poses } } : { ok: false, why: '动作没有姿态帧' };
    // 47：Kimodo 的 GLB 在本资产 manifest 里；URL 带修订目录，重算后指纹与缓存键自然换新
    if (m.engine === 'kimodo') { const k = kimodoMotionOf(a); return k ? { ok: true, name: a.name, motion: k } : { ok: false, why: '动作文件缺失' }; }
    return { ok: false, why: '这一批还不支持 posecode 动作' };
  }
  return { ok: false, why: '资产类型不符' };
}
/**
 * 45：连续微调滑杆。每个输入事件（0 ms 防抖）走 onLive 写最新本地值，主视口与 PiP 下一帧就跟上；
 * 一次操作从按下到松手只在结束时走一次 onDone 提交。键盘调节在 keyup / blur 结束，
 * dirty 标记保证松手后的 blur 不会重复写。
 */
function Tune({ label, value, min, max, step, unit, hint, disabled, tourId, onLive, onDone, onStart }: {
  label: string; value: number; min: number; max: number; step: number; unit?: string; hint?: string; disabled?: boolean; tourId?: string;
  onLive: (v: number) => void; onDone: () => void; onStart?: () => void;
}) {
  const dirty = useRef(false);
  const begin = () => { if (!dirty.current) onStart?.(); };
  const done = () => { if (!dirty.current) return; dirty.current = false; onDone(); };
  return <label className="lv-tune">
    <span>{label}<b>{Math.round(value * 100) / 100}{unit}</b>{hint && <em>{hint}</em>}</span>
    <input type="range" data-tour-tune={tourId} min={min} max={max} step={step} value={Math.min(max, Math.max(min, value))} disabled={disabled}
      onPointerDown={begin} onKeyDown={begin}
      onChange={e => { begin(); dirty.current = true; onLive(+e.target.value); }}
      onPointerUp={done} onPointerCancel={done} onKeyUp={done} onBlur={done} />
  </label>;
}

/**
 * 45：本次出片参考图（只读 GET）。
 * 进入已保存镜头与提交成功后刷新；拖动中不发 GET。按档案 / 镜头 / 请求序号丢弃过期响应，快速切镜不串图。
 */
function useTakeRefs(adapter: CreativeAdapter, shotId: string | null) {
  const [state, setState] = useState<{ refs: TakeRefs | null; loading: boolean; err: string }>({ refs: null, loading: false, err: '' });
  const [nonce, setNonce] = useState(0);
  const seq = useRef(0), lastKey = useRef('');
  useEffect(() => {
    if (!shotId || isGhost(shotId)) { seq.current++; lastKey.current = ''; setState({ refs: null, loading: false, err: '' }); return; }
    const mine = ++seq.current, key = `${adapter.dossierId}|${shotId}`, same = lastKey.current === key;
    lastKey.current = key;
    // 同镜刷新保留已有明牌（不闪空跳滚动条）；切镜或换档案立刻清空，避免串图
    setState(s => ({ refs: same ? s.refs : null, loading: true, err: '' }));
    void adapter.takeRefs(shotId).then(
      r => { if (seq.current === mine && key === `${adapter.dossierId}|${shotId}`) setState({ refs: r, loading: false, err: '' }); },
      e => { if (seq.current === mine) setState(s => ({ refs: same ? s.refs : null, loading: false, err: (e as Error).message })); },
    );
  }, [adapter, shotId, nonce]);
  return { ...state, reload: useCallback(() => setNonce(n => n + 1), []) };
}

const bindName = (b?: Bound) => b?.ok ? b.name : null;
const bindWarn = (b: Bound | undefined, what: string) => b && !b.ok ? `资产不可用（${b.why}），已使用${what}` : null;
/**
 * 50：候选失败的原始字符串（常见是「出片平台拒绝（400）：{"error":...」或被截断的 JSON）解析成一句人话。
 * 绝不把生硬 JSON 花括号直接暴露在界面上。
 */
export function humanError(raw: string | null | undefined, limit = 160): string {
  const s = (raw ?? '').trim();
  if (!s) return '';
  const pick = (o: unknown): string => {
    if (!o || typeof o !== 'object') return '';
    const x = o as Record<string, unknown>;
    const inner = x.error && typeof x.error === 'object' ? (x.error as Record<string, unknown>) : null;
    for (const v of [inner?.message, x.message, x.detail, x.failure, x.reason, x.error]) if (typeof v === 'string' && v.trim()) return v.trim();
    return '';
  };
  const translate = (msg: string, prefix: string): string => {
    const m = msg.toLowerCase();
    let zh = '';
    if (m.includes('video duration') || (m.includes('duration') && m.includes('invalid'))) zh = '视频时长超出出片平台支持的范围，请调整镜头时长或参考视频后重试。';
    else if (m.includes('rate limit') || m.includes('too many requests') || m.includes('quota')) zh = '出片平台限流或额度不足，稍等片刻再试。';
    else if (m.includes('sensitive') || m.includes('content') && (m.includes('policy') || m.includes('safety') || m.includes('audit'))) zh = '画面描述或参考图触发了出片平台的内容审核，请微调描述后再试。';
    else if (m.includes('invalidparameter') || m.includes('not valid')) zh = '提交的镜头参数不符合出片平台要求，请检查时长与参考图后重试。';
    const out = zh ? (prefix ? `${prefix}：${zh}` : zh) : (prefix ? `${prefix}：${msg}` : msg);
    return out.length > limit ? `${out.slice(0, limit)}…` : out;
  };
  const brace = s.indexOf('{');
  if (brace >= 0) {
    const prefix = s.slice(0, brace).replace(/[：:\s]+$/, '');
    const jsonPart = s.slice(brace);
    try {
      const msg = pick(JSON.parse(jsonPart));
      if (msg) return translate(msg, prefix);
    } catch {
      // 后端落库时可能已把长 JSON 截断（带 …）：从残片里提取 message / code
      const mMsg = jsonPart.match(/"message"\s*:\s*"((?:[^"\\]|\\.)*)/);
      if (mMsg?.[1]) return translate(mMsg[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\').replace(/…+$/, '').trim(), prefix);
      const mCode = jsonPart.match(/"code"\s*:\s*"([^"]+)"/);
      if (mCode?.[1]) return translate(mCode[1], prefix);
    }
    return prefix ? `${prefix}，请检查镜头时长与参考图后重试。` : '出片平台返回了错误，请检查镜头参数后重试。';
  }
  return s.length > limit ? `${s.slice(0, limit)}…` : s;
}

/** 50：动作候选的简短区分后缀（引擎 + 时长 / 段数），消除同名动作分不清。 */
function motionTag(m: Motion): string {
  if (m.engine === 'kimodo') return `Kimodo · ${(m.segments.reduce((s, x) => s + x.durationSec, 0)).toFixed(1)}s`;
  if (m.engine === 'mesh2motion') return `Mesh2Motion · ${m.steps.length} 段`;
  if (m.engine === 'kalidokit') return `Kalidokit · ${(m.poses.length / 24).toFixed(1)}s`;
  return 'Posecode';
}
/** 动作下拉候选的详情缓存：摘要列表不带 content，按 id 取一次详情做后缀，取不到就不加。 */
function useMotionTags(adapter: CreativeAdapter, assets: VaultSummary[]) {
  const [tags, setTags] = useState<Record<string, string>>({});
  const key = assets.map(a => a.id).join(',');
  useEffect(() => {
    let off = false;
    const missing = assets.filter(a => a.type === 'motion');
    for (const a of missing) {
      void adapter.vault.vaultAsset(a.id).then(x => {
        if (off || x.content.type !== 'motion') return;
        const tag = motionTag(x.content.motion);
        setTags(t => t[a.id] === tag ? t : { ...t, [a.id]: tag });
      }, () => { /* 详情取不到：下拉只显示名字 */ });
    }
    return () => { off = true; };
  }, [adapter, key]); // eslint-disable-line react-hooks/exhaustive-deps
  return tags;
}

export default function LiveVideo({ adapter, snapshot, onFace, dock, embedded, canvasTarget, onFocusChange, refresh: refreshTick, directorCmd, onDirectorCmdDone, ...props }: BenchProps & EmbedProps & { adapter: CreativeAdapter; snapshot: WorldSnapshot; onFace: (f: Face) => void;
  /** 44：LiveWorld 统一准备的 @ 候选与 04 交接。 */ dock?: DockBridge;
  /** 50：解语花发起的批量 3D 预演录制指令。 */ directorCmd?: CreativeDirectorCommandEvent | null; onDirectorCmdDone?: (commandId: string) => void }) {
  const [snap, setSnap] = useState(snapshot); const snapRef = useRef(snap); snapRef.current = snap;
  const [works, setWorks] = useState<Work[]>([]), [workId, setWorkId] = useState(''), [work, setWork] = useState<Work | null>(null), [sceneId, setSceneId] = useState('');
  const [takes, setTakes] = useState<ShotTake[]>([]), [cut, setCut] = useState<SceneCut | null>(null);
  const [shots, setShots] = useState<Shot[]>([]), [wb, setWb] = useState<Whitebox | null>(null), [placeId, setPlaceId] = useState('');
  const [sel, setSel] = useState<string | null>(null), [draft, setDraft] = useState<Shot | null>(null), [selDoll, setSelDoll] = useState<string | null>(null), [selPrim, setSelPrim] = useState<string | null>(null);
  const selRef = useRef(sel); selRef.current = sel;
  const rootEl = useRef<HTMLDivElement | null>(null);
  const [bindDirty, setBindDirty] = useState<string | null>(null); // 改过绑定、这一镜已有 preview：提示重录
  const [mode, setMode] = useState<'editor' | 'camera'>('editor'), [t, setT] = useState(0), [playing, setPlaying] = useState(false);
  // PRD 53：嵌入解语花时剧本/精调参数默认收起（互斥抽屉），把宽度还给主舞台；支持三态主画面与 ⋯ 溢出菜单
  const [drawer, setDrawer] = useState<'script' | 'inspector' | null>(null);
  const [stageMode, setStageMode] = useState<'3d' | 'preview' | 'take'>('3d');
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement | null>(null);
  const stageVidRef = useRef<HTMLVideoElement | null>(null);
  const [tab, setTab] = useState<'shot' | 'director' | 'props' | 'refs'>(() => dock?.handoff && !embedded ? 'director' : 'shot'), [busy, setBusy] = useState(false), [err, setErr] = useState(''), [notice, setNotice] = useState(''), [rec, setRec] = useState<{ id: string; t: number; batch?: string; label?: string } | null>(null);
  const doneCmds = useRef(new Set<string>()), retriedCmds = useRef(new Set<string>());
  const [props2, setProps2] = useState<Proposal[]>([]), [ghostId, setGhostId] = useState<string | null>(null), [preview, setPreview] = useState<ProposalPreview | null>(null), [pvErr, setPvErr] = useState('');
  // 44：交接来了先展开导演，展开后才把交接交给输入框
  useEffect(() => { if (dock?.handoff && !embedded) setTab('director'); }, [dock?.handoff?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const vp = useRef<ViewportHandle>(null);
  const primDraft = useRef<PrimEdit | null>(null), [primMove, setPrimMove] = useState<PrimEdit | null>(null);
  /** 按下缩放滑杆时冻结的原始尺寸 s₀：倍率从 1× 起算，松手提交 s₀ × 倍率，避免把倍率再乘一次。 */
  const scaleBase = useRef<{ id: string; s: V3 } | null>(null);
  const [refLog, setRefLog] = useState<RefEvent[]>([]); // §14.10：后台拆好 / 失败，导演对话里补一行
  const [shotLog, setShotLog] = useState<BoardFocus[]>([]); // 拆解逐镜结果，按到达顺序攒着给导演对话（不能只看 ai：最后一镜和下一步常常前后脚到，被合并掉）
  const [ai, setAi] = useState<BoardFocus | null>(null), [pv2, setPv2] = useState<ProposalPreview | null>(null);

  // ── 读 ──
  useEffect(() => { void adapter.works().then(ws => {
    setWorks(ws);
    let saved: { workId?: string; sceneId?: string } = {}; try { saved = JSON.parse(localStorage.getItem(`creative-video:${snapshot.world.id}`) ?? '{}'); } catch { /* 没存过 */ }
    const pickedWork = ws.find(w => w.id === saved.workId) ?? ws[0];
    setWorkId(pickedWork?.id ?? '');
    const savedValid = saved.sceneId && pickedWork?.chapters?.some(c => c.scenes.some(x => x.id === saved.sceneId)) ? saved.sceneId : '';
    const firstScene = pickedWork?.chapters?.[0]?.scenes?.[0]?.id ?? '';
    if (savedValid || firstScene) setSceneId(savedValid || firstScene);
  }, e => setErr(e.message)); }, [adapter, snapshot.world.id]);
  useEffect(() => { if (!workId) return; void adapter.work(workId).then(w => { setWork(w); setSceneId(s => w.chapters.some(c => c.scenes.some(x => x.id === s)) ? s : w.chapters[0]?.scenes[0]?.id ?? ''); }, e => setErr(e.message)); }, [adapter, workId]);
  useEffect(() => { if (workId && sceneId) localStorage.setItem(`creative-video:${snapshot.world.id}`, JSON.stringify({ workId, sceneId })); }, [workId, sceneId, snapshot.world.id]);
  const loadShots = useCallback(async () => { if (!workId || !sceneId) return; const r = await adapter.shots(workId, sceneId); setShots(r.shots); setTakes(r.takes ?? []); setCut(r.cut ?? null); setPlaceId(p => p || r.shots[0]?.placeId || ''); }, [adapter, workId, sceneId]);
  useEffect(() => { setShots([]); setSel(null); void loadShots().catch(e => setErr(e.message)); }, [loadShots]);
  const rooms = snap.entities.filter(e => e.place?.room || e.place?.blenderScene), bare = snap.entities.filter(e => e.kind === 'place' && !e.place?.room && !e.place?.blenderScene); // 有白模房间或已有 Blender 3D 场景都算有空间几何
  useEffect(() => { if (!placeId && rooms[0]) setPlaceId(rooms[0].id); }, [placeId, rooms]);
  const loadWb = useCallback(async () => { if (placeId) setWb(await adapter.whitebox(placeId)); }, [adapter, placeId]);
  useEffect(() => { void loadWb().catch(e => setErr(e.message)); }, [loadWb]);
  const loadProps = useCallback(async () => { const r = await adapter.proposals({ status: 'pending', limit: '60' }); setProps2(r.proposals.filter(p => p.kind === 'whitebox' || p.kind === 'shots')); }, [adapter]);
  useEffect(() => { void loadProps().catch(() => {}); }, [loadProps]);
  // 48：解语花 focus_canvas 或 01「去 03 拍戏」到某一场 / 房间 / 镜头。镜头要等这场的镜头表到了再选中
  const wantShot = useRef<string | null>(null);
  const wantPlace = useRef<string | null>(null);
  useEffect(() => {
    if (!canvasTarget || canvasTarget.face !== 'video') return;
    const c = canvasTarget;
    if (c.workId && c.workId !== workId) { setWorkId(c.workId); if (!c.sceneId) setSceneId(''); }
    if (c.sceneId) setSceneId(c.sceneId);
    if (c.placeId) {
      setPlaceId(c.placeId);
      if (!c.shotId) {
        const hit = shots.find(x => x.placeId === c.placeId);
        if (hit) setSel(hit.id);
        else { setSel(null); wantPlace.current = c.placeId; }
      }
    }
    wantShot.current = c.shotId ?? null;
    if (c.shotId) setTab('shot');
    void loadShots().catch(() => {}); void loadWb().catch(() => {}); void loadProps().catch(() => {});
  }, [canvasTarget?.nonce]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const id = wantShot.current;
    if (id && shots.some(x => x.id === id)) { wantShot.current = null; setSel(id); return; }
    const pid = wantPlace.current;
    if (pid && shots.length) {
      wantPlace.current = null;
      const hit = shots.find(x => x.placeId === pid);
      if (hit) setSel(hit.id);
    }
  }, [shots]);
  // PRD 53：抽屉变化后通知 Viewport3 重算画布尺寸；Esc 关闭抽屉或更多菜单；点外部关闭 ⋯
  useEffect(() => {
    const id = requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
    return () => cancelAnimationFrame(id);
  }, [drawer]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (moreOpen) setMoreOpen(false);
      else if (embedded && drawer) setDrawer(null);
    };
    const onClick = (e: MouseEvent) => {
      if (moreOpen && moreRef.current && !moreRef.current.contains(e.target as Node)) setMoreOpen(false);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onClick);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('pointerdown', onClick); };
  }, [moreOpen, embedded, drawer]);
  // 48：外壳要求重取（撤销 / 一轮对话结束）
  useEffect(() => { if (refreshTick) { void adapter.load().then(setSnap).catch(() => {}); void loadShots().catch(() => {}); void loadWb().catch(() => {}); void loadProps().catch(() => {}); } }, [refreshTick]); // eslint-disable-line react-hooks/exhaustive-deps
  // 事件流：只订一次，游标跟着走（换场、换房间不重订，免得从头重放旧事件）
  const cur = useRef({ placeId, sceneId, workId, loadShots, loadWb, loadProps }); cur.current = { placeId, sceneId, workId, loadShots, loadWb, loadProps };
  const cursor = useRef(snapshot.cursor);
  useEffect(() => {
    let timer: number | undefined; const soon = () => { window.clearTimeout(timer); timer = window.setTimeout(() => { const c = cur.current; void adapter.load().then(s => setSnap(s)); void c.loadShots(); void c.loadWb(); void c.loadProps(); }, 300); };
    const stop = adapter.subscribe(cursor.current, ev => {
      cursor.current = Math.max(cursor.current, ev.seq); const c = cur.current;
      if (ev.type === 'creative.whitebox') { if (ev.data.placeId === c.placeId) setWb(ev.data); }
      else if (ev.type === 'creative.take') { const t = ev.data; setTakes(xs => xs.some(x => x.id === t.id) ? xs.map(x => x.id === t.id ? t : x) : [...xs, t]); if (t.state === 'saved' || t.state === 'failed') void c.loadShots(); }
      else if (ev.type === 'creative.cut') { if (ev.data.sceneId === c.sceneId) setCut(ev.data); }
      else if (ev.type === 'creative.shot') { if (ev.data.sceneId === c.sceneId && (!ev.data.workId || ev.data.workId === c.workId)) { setShots(xs => { const m = new Map(xs.map(x => [x.id, x])); ev.data.shots.forEach(x => m.set(x.id, x)); return [...m.values()].sort((a, b) => a.n - b.n); }); void c.loadShots(); } }
      else if (ev.type === 'creative.focus') {
        const f = ev.data;
        if (/^视觉拆解 镜/.test(f.step) && f.detail) setShotLog(xs => [...xs.slice(-200), f]);
        if (f.done) { setAi(x => x?.runId === f.runId ? { ...x, step: '看完了', progress: null, detail: null } : x); window.setTimeout(() => setAi(x => x?.runId === f.runId ? null : x), 4000); }
        else setAi(x => { const prev = x?.runId === f.runId ? x.refs : [], k = (r: unknown) => JSON.stringify(r), seen = new Set(prev.map(k)); return { ...f, refs: [...prev, ...f.refs.filter(r => !seen.has(k(r)))] }; });
        if (f.proposalId) { setGhostId(f.proposalId); soon(); }
      }
      else if (ev.type === 'creative.ref') { const r = ev.data; if (r.state === 'ready' || r.state === 'failed') setRefLog(xs => [...xs.slice(-50), r]); }
      else if (ev.type === 'creative.proposal' || ev.type === 'creative.op') soon();
    }, soon);
    return () => { window.clearTimeout(timer); stop(); };
  }, [adapter]);
  // 提议预览（虚影）
  useEffect(() => {
    if (!ghostId) { setPreview(null); setPvErr(''); return; } let off = false; setPvErr('');
    const kind = props2.find(p => p.id === ghostId)?.kind; // 白模归地点，不按作品算
    adapter.preview(ghostId, kind === 'whitebox' ? null : workId || null).then(p => { if (!off) setPreview(p); }, e => { if (off) return; setPreview(null); if ((e as CreativeError).code === 'PROPOSAL_SETTLED') setGhostId(null); else setPvErr((e as Error).message); });
    return () => { off = true; };
  }, [adapter, ghostId, workId, snap.world.revision]);

  // 同一轮导演交的另一条（白模 ↔ 镜头表）：一起画成虚影，镜头才有场景
  const mate = useMemo(() => { const g = props2.find(p => p.id === ghostId); return g?.runId ? props2.find(p => p.runId === g.runId && p.id !== g.id && p.kind !== g.kind) ?? null : null; }, [props2, ghostId]);
  useEffect(() => { if (!mate) { setPv2(null); return; } let off = false; adapter.preview(mate.id, mate.kind === 'whitebox' ? null : workId || null).then(p => { if (!off) setPv2(p); }, () => { if (!off) setPv2(null); }); return () => { off = true; }; }, [adapter, mate?.id, workId, snap.world.revision]); // eslint-disable-line react-hooks/exhaustive-deps
  // ── 派生 ──
  const scene = work?.chapters.flatMap(c => c.scenes).find(s => s.id === sceneId);
  const paras = useMemo(() => (scene?.text ?? '').split(/\n\s*\n/).map(x => x.trim()).filter(Boolean), [scene?.text]);
  const room = snap.entities.find(e => e.id === placeId)?.place?.room ?? null;
  const ghostProp = props2.find(p => p.id === ghostId) ?? null;
  const pv = preview?.proposalId === ghostId ? preview : null;
  const hiIds = new Set((pv?.vsPrevious ?? []).map(c => c.itemId));
  const aiIds = new Set((ai?.refs ?? []).flatMap(r => 'id' in r ? [r.id] : []));
  const aiScene = (ai?.refs ?? []).some(r => r.kind === 'scene' && r.sceneId === sceneId && r.para == null);
  const aiParas = new Set((ai?.refs ?? []).flatMap(r => r.kind === 'scene' && r.sceneId === sceneId && r.para != null ? [r.para] : []));
  const pvs = [pv, pv2?.proposalId === mate?.id ? pv2 : null].filter(Boolean) as ProposalPreview[];
  const ghostShots = pvs.flatMap(x => x.added.shots ?? []).filter(s => s.sceneId === sceneId);
  const ghostPrims = pvs.flatMap(x => x.added.prims ?? []);
  const allShots = [...shots, ...ghostShots].sort((a, b) => a.n - b.n || (isGhost(a.id) ? 1 : -1));
  const shot = (draft && draft.id === sel ? draft : allShots.find(s => s.id === sel)) ?? null;
  useEffect(() => { setDraft(null); setT(0); setPlaying(false); }, [sel]);
  // 48：作者点中的镜头 / 房间 / 场同步给右栏解语花（虚影镜头不算）
  const focusCb = useRef(onFocusChange); focusCb.current = onFocusChange;
  const focusShot = sel && !isGhost(sel) ? shots.find(x => x.id === sel) ?? null : null;
  const placeName = snap.entities.find(e => e.id === placeId)?.name ?? null;
  useEffect(() => { focusCb.current?.({ workId: workId || null, sceneId: sceneId || null, placeId: placeId || null, shotId: focusShot?.id ?? null, label: focusShot ? `镜 ${focusShot.n}` : scene?.title ?? placeName }); }, [workId, sceneId, placeId, focusShot?.id, focusShot?.n, scene?.title, placeName]);
  // 白模提议归哪个地点、选中的镜头在哪个房间：视口跟过去
  useEffect(() => { const op = ghostProp?.ops.find(o => 'placeId' in o && o.op.startsWith('whitebox')) as { placeId?: string } | undefined; if (op?.placeId) setPlaceId(op.placeId); }, [ghostProp?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (shot?.placeId && shot.placeId !== placeId) setPlaceId(shot.placeId); }, [shot?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const person = (id: string) => snap.entities.find(e => e.id === id);
  const cloth = useClothColors(snap.entities.filter(e => e.kind === 'person').map(e => ({ id: e.id, portrait: e.person?.portrait?.url ?? null })));
  // ── 公共库绑定：当前镜头与当前地点白模引用的 UUID 才解析 ──
  const bindIds = useMemo(() => ({
    motion: [...new Set((shot?.cast ?? []).map(c => c.motionVaultId).filter(Boolean) as string[])],
    camera: [...new Set([shot?.camera.vaultCameraId].filter(Boolean) as string[])],
    model3d: [...new Set((wb?.prims ?? []).map(p => p.vaultModelId).filter(Boolean) as string[])],
  }), [shot?.id, shot?.cast, shot?.camera.vaultCameraId, wb?.version, wb?.prims]); // eslint-disable-line react-hooks/exhaustive-deps
  const { lists, bound, catalog, refresh: refreshBinds } = useVaultBindings(adapter, bindIds);
  // 50：人物动作下拉的区分后缀（引擎 + 时长 / 段数）；抽屉收起时不抢占首屏 HTTP/1.1 连接池
  const motionTags = useMotionTags(adapter, !embedded || drawer === 'inspector' ? (lists.motion ?? []) : []);
  // 45：本次出片参考图（只在已保存镜头上取；提议镜头与拖动中不发 GET）
  const takeRefs = useTakeRefs(adapter, shot && !isGhost(shot.id) ? shot.id : null);
  // 切镜或切地点：清掉失效的家具选中态；重开镜头时重新核对绑定状态（回收站里恢复的资产能再次生效）
  useEffect(() => { setSelPrim(null); setBindDirty(null); refreshBinds(); }, [sel, placeId, refreshBinds]);
  useEffect(() => { if (selPrim && !(wb?.prims ?? []).some(p => p.id === selPrim)) setSelPrim(null); }, [wb?.prims, selPrim]);
  const vaultModels = useMemo(() => Object.fromEntries((wb?.prims ?? []).flatMap(p => { const b = p.vaultModelId ? bound[p.vaultModelId] : null; return b?.ok && b.url ? [[p.vaultModelId!, b.url] as [string, string]] : []; })), [wb?.prims, bound]);
  const camKeys = (() => { const id = shot?.camera.vaultCameraId; const b = id ? bound[id] : null; return b?.ok ? b.keys ?? null : null; })();
  const motionOf = (id?: string | null): ResolvedMotion | null => { const b = id ? bound[id] : null; return b?.ok ? b.motion ?? null : null; };

  const dolls: Doll[] = (shot?.cast ?? []).map(c => { const p = person(c.entityId); return { id: c.entityId, name: p?.name ?? '未知', at: c.at, to: c.to, waypoints: c.waypoints ?? null, facing: c.facing, heightM: p?.person?.body?.heightM ?? 1.7, build: p?.person?.body?.build ?? null, color: cloth[c.entityId], pose: c.pose, motion: motionOf(c.motionVaultId), ghost: isGhost(shot!.id), hi: hiIds.has(shot!.id), ai: aiIds.has(c.entityId) }; });
  const mark = (p: WhiteboxPrim, m: Mark) => ({ ...p, ...m, hi: m.hi || hiIds.has(p.id), ai: aiIds.has(p.id) });
  // 拖动中的家具：c / rotY 直接覆盖（只走 sample），尺寸不覆盖 p.s（那会进装配键、重装几何重载 GLB），只给 liveK 倍率
  const livePrim = (p: WhiteboxPrim): WhiteboxPrim & Mark => {
    const m = primMove?.id === p.id ? primMove : null; if (!m) return mark(p, {});
    return mark({ ...p, ...(m.c ? { c: m.c } : {}), ...(m.rotY != null ? { rotY: m.rotY } : {}) }, { liveK: m.k });
  };
  const placeEntity = snap.entities.find(e => e.id === placeId) ?? null;
  const blenderScene = placeEntity?.place?.blenderScene ?? null;
  const blenderProxyUrl = blenderScene?.previewGlbUrl ? fileUrl(blenderScene.previewGlbUrl) : null;
  const blenderSpaceType: 'indoor' | 'outdoor' = (() => {
    const text = `${placeEntity?.name ?? ''} ${placeEntity?.summary ?? ''}`;
    if (/展厅|大厅|馆内|室内|序厅|走廊|教室|书房|卧室|客厅|餐厅|咖啡|实验室|剧场|影厅|殿堂|龙的时代|远古海洋|今日海洋|海洋文明|天文/.test(text) && !/室外|外观|广场|街道|码头|港湾|海边|公园|栈道/.test(text)) {
      return 'indoor';
    }
    if (/室外|外观|广场|街道|码头|港湾|海边|公园|栈道|四翼/.test(text)) return 'outdoor';
    const b = blenderScene?.bounds;
    if (b) {
      const span = Math.max(b.max[0] - b.min[0], b.max[2] - b.min[2]);
      if (span > 0 && span <= 70) return 'indoor';
    }
    return 'outdoor';
  })();
  const scene3: Scene3 = {
    room,
    blenderProxyUrl,
    blenderVersion: blenderScene?.version ?? 0,
    blenderBounds: blenderScene?.bounds ?? null,
    blenderSpaceType,
    stageObstacles: blenderScene?.stageMeta?.obstacles ?? null,
    stageNavGrid: blenderScene?.stageMeta?.navGrid ?? null,
    prims: blenderProxyUrl ? [] : [...(wb?.prims ?? []).map(livePrim), ...ghostPrims.map(p => mark(p, { ghost: true }))],
    dolls,
    vaultModels,
    vaultCamKeys: camKeys,
    durationSec: shot?.durationSec ?? 3,
    catalog,
  };

  // 播放预演：机位从起点运到终点
  useEffect(() => {
    if (!playing || !shot) return; let raf = 0; const t0 = performance.now() - t * shot.durationSec * 1000;
    const tick = () => { const x = Math.min(1, (performance.now() - t0) / (shot.durationSec * 1000)); setT(x); if (x < 1) raf = requestAnimationFrame(tick); else setPlaying(false); };
    raf = requestAnimationFrame(tick); return () => cancelAnimationFrame(raf);
  }, [playing]); // eslint-disable-line react-hooks/exhaustive-deps

  const fitKey = `${placeId}|${wb?.version ?? 0}|b${blenderScene?.version ?? 0}|${ghostId ?? ''}|${pv ? 1 : 0}|${pv2 ? 1 : 0}`;
  useEffect(() => { const h = window.setTimeout(() => vp.current?.fit(), 50); return () => window.clearTimeout(h); }, [fitKey]);
  // ── 写 ──
  const act = async (f: () => Promise<unknown>) => { setBusy(true); setErr(''); try { await f(); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); } };
  const ops = async (list: Parameters<CreativeAdapter['ops']>[1]) => {
    try { const r = await adapter.ops(snapRef.current.world.revision, list); setSnap(s => ({ ...s, world: { ...s.world, revision: r.revision } })); }
    catch (e) { const x = e as CreativeError; if (x.code === 'REVISION_STALE') { const s = await adapter.load(); setSnap(s); snapRef.current = s; const r = await adapter.ops(s.world.revision, list); setSnap(v => ({ ...v, world: { ...v.world, revision: r.revision } })); } else throw e; }
  };
  const editable = !!shot && !isGhost(shot.id) && !busy && !rec;
  // 50：预演进度非 0 时微调滑杆锁住（在非起点拖动会错位），提示一条可点的「回到 0s 编辑」
  const atStart = t <= 1e-4;
  const resetT = () => { setPlaying(false); setT(0); };
  const lockTune = (busyNow: boolean) => busyNow || !atStart;
  // 拖动中的镜头：放 ref 里同步更新（pointermove 不会立刻重渲染，松手时要拿到最新的）
  const draftRef = useRef<Shot | null>(null);
  useEffect(() => { draftRef.current = null; }, [sel]);
  const edit = (f: (s: Shot) => Shot) => { const base = draftRef.current && draftRef.current.id === shot?.id ? draftRef.current : shot; if (!base) return; const next = f(base); draftRef.current = next; setDraft(next); };
  const moveDoll = (id: string, p: V3, which: 'at' | 'to' = 'at') => edit(s => ({ ...s, cast: s.cast.map(c => c.entityId === id ? (which === 'to' ? { ...c, to: p, pose: 'walk' as const } : { ...c, at: p }) : c) }));
  const moveWaypoint = (id: string, index: number, p: V3) => edit(s => ({ ...s, cast: s.cast.map(c => { if (c.entityId !== id) return c; const wps = [...(c.waypoints ?? [])]; const cur = wps[index]; wps[index] = cur && !Array.isArray(cur) ? { ...cur, at: p } : p; return { ...c, waypoints: wps, pose: 'walk' as const }; }) }));
  const moveCam = (which: 'eye' | 'target' | 'end', p: V3) => edit(s => { const c = s.camera; return { ...s, camera: which === 'eye' ? { ...c, eye: p } : which === 'target' ? { ...c, target: p } : { ...c, end: c.end ? { ...c.end, eye: p } : null } }; });
  // 家具：拖动与滑杆都写进同一份临时变换（ref 同步、state 驱动重绘），松手提交一次 whitebox.prim.update，只带改过的字段
  const editPrim = (id: string, patch: Omit<PrimEdit, 'id'>) => { const base = primDraft.current?.id === id ? primDraft.current : { id }; const next = { ...base, ...patch }; primDraft.current = next; setPrimMove(next); };
  const movePrim = (id: string, c: V3) => editPrim(id, { c });
  const dropPrim = () => { primDraft.current = null; scaleBase.current = null; setPrimMove(null); };
  useEffect(() => { dropPrim(); }, [sel, placeId]);
  /** 有家具临时变换就提交它并返回 true。被拒（房间边界 / 层高）：回读白模、清掉临时变换，两视图一起回弹，act 显示原错误原因。 */
  const commitPrim = () => {
    const pd = primDraft.current; if (!pd) return false;
    primDraft.current = null; scaleBase.current = null;
    const patch: Partial<WhiteboxPrim> = { ...(pd.c ? { c: pd.c } : {}), ...(pd.rotY != null ? { rotY: pd.rotY } : {}), ...(pd.s ? { s: pd.s } : {}) };
    if (!Object.keys(patch).length) { setPrimMove(null); return true; }
    const s = shot;
    void act(async () => {
      try { await ops([{ op: 'whitebox.prim.update', placeId, id: pd.id, patch }]); if (s?.preview && !isGhost(s.id)) setBindDirty(s.id); }
      finally { await loadWb().catch(() => { /* 保留原错误 */ }); setPrimMove(x => x === pd ? null : x); }
    });
    return true;
  };
  /** 一次拖动 / 一次滑杆操作结束：只提交一项 op。 */
  const commit = () => {
    yawDist.current = null;
    if (commitPrim()) return;
    const d = draftRef.current; if (!d || isGhost(d.id)) return; draftRef.current = null;
    void act(async () => {
      try { await ops([{ op: 'shot.update', id: d.id, patch: { cast: d.cast, camera: d.camera, durationSec: d.durationSec } }]); if (d.preview) setBindDirty(d.id); await loadShots(); takeRefs.reload(); }
      finally { setDraft(x => x === d ? null : x); } // 失败时回到已保存的值
    });
  };
  // 连续微调：每个输入事件同步写 draft，下一帧主视口与 PiP 一起重画
  const camY = (which: 'eye' | 'target', y: number) => edit(s => { const c = s.camera, v = which === 'eye' ? c.eye : c.target, p: V3 = [v[0], r2(y), v[2]]; return { ...s, camera: which === 'eye' ? { ...c, eye: p } : { ...c, target: p } }; });
  const yawDist = useRef<number | null>(null);
  const camYaw = (deg: number) => edit(s => {
    const c = s.camera, dx = c.target[0] - c.eye[0], dz = c.target[2] - c.eye[2];
    const dist = yawDist.current ?? Math.max(0.5, Math.hypot(dx, dz));
    yawDist.current = dist;
    const rad = (((deg % 360) + 360) % 360) * Math.PI / 180;
    const target: V3 = [r2(c.eye[0] + Math.sin(rad) * dist), c.target[1], r2(c.eye[2] - Math.cos(rad) * dist)];
    return { ...s, camera: { ...c, target } };
  });
  const camFov = (fov: number) => edit(s => ({ ...s, camera: { ...s.camera, fov: Math.round(fov) } }));
  const shotDuration = (sec: number) => edit(s => ({ ...s, durationSec: Math.min(10, Math.max(4, Math.round(sec))) }));
  const castFacing = (id: string, f: number) => edit(s => ({ ...s, cast: s.cast.map(c => c.entityId === id ? { ...c, facing: Math.round(f) % 360 } : c) }));
  const recordOneShot = async (s: Shot, batch?: string) => {
    const targetPlace = snapRef.current.entities.find(e => e.id === s.placeId);
    if (targetPlace?.place?.blenderScene && adapter.blenderStartSceneRender && adapter.blenderGetJob && s.workId && s.sceneId) {
      setRec({ id: s.id, t: 0.02, ...(batch ? { batch } : {}), label: `Blender 启动镜 ${s.n}…` });
      const started = await adapter.blenderStartSceneRender(s.sceneId, { workId: s.workId, shotIds: [s.id], force: true });
      const deadline = Date.now() + 240_000;
      while (Date.now() < deadline) {
        const job = await adapter.blenderGetJob(started.jobId);
        const item = job.items.find(x => x.shotId === s.id);
        if (!item) break;
        if (item.status === 'rendered' || item.status === 'skipped') {
          setRec({ id: s.id, t: 1, ...(batch ? { batch } : {}), label: `镜 ${s.n} 预演已完成` });
          setNotice(`镜 ${s.n} 已用 Blender EEVEE 重新渲染预演（960×540 · 16fps），右侧「预演片段」已更新。`);
          window.setTimeout(() => setNotice(cur => cur.includes(`镜 ${s.n}`) ? '' : cur), 8000);
          return;
        }
        if (item.status === 'failed') {
          throw new Error(item.reason || `镜 ${s.n} Blender 渲染失败`);
        }
        const total = Math.max(1, item.totalFrames ?? Math.round(s.durationSec * 16));
        const done = Math.min(total, item.doneFrames ?? 0);
        const frac = item.stage === 'encoding' ? 0.95 : Math.min(0.92, Math.max(0.04, (done / total) * 0.92));
        const label = item.stage === 'encoding'
          ? `FFmpeg 压制镜 ${s.n} MP4…`
          : `Blender 渲染镜 ${s.n} · ${done}/${total} 帧`;
        setRec({ id: s.id, t: frac, ...(batch ? { batch } : {}), label });
        await new Promise(r => window.setTimeout(r, 650));
      }
      throw new Error(`镜 ${s.n} Blender 渲染等待超时`);
    }
    if (targetPlace?.place?.blenderScene && adapter.blenderRenderShot) {
      setRec({ id: s.id, t: 0.25, ...(batch ? { batch } : {}), label: `Blender 渲染镜 ${s.n}…` });
      await adapter.blenderRenderShot(s.id, { force: true });
      setRec({ id: s.id, t: 1, ...(batch ? { batch } : {}) });
      return;
    }
    const frozen = await cleanSceneFor(s); // 冻结目标 shot 的地点白模、衣色和绑定详情
    const r = await recordShot(frozen, s.camera, s.durationSec, x => setRec({ id: s.id, t: x, ...(batch ? { batch } : {}) }));
    await adapter.uploadPreview(s.id, r.video, r.poster);
  };
  const switchStageMode = (next: '3d' | 'preview' | 'take') => {
    if (next !== '3d') {
      setPlaying(false);
      rootEl.current?.querySelectorAll('video').forEach(v => { if (v !== stageVidRef.current) v.pause(); });
    } else if (stageVidRef.current) {
      stageVidRef.current.pause();
    }
    setStageMode(next);
  };
  const record = (s: Shot) => act(async () => {
    switchStageMode('3d');
    setSel(s.id); setRec({ id: s.id, t: 0 });
    try {
      await recordOneShot(s);
      await loadShots(); setBindDirty(null);
      if (selRef.current === s.id) switchStageMode('preview');
    }
    finally { setRec(null); }
  });
  /** 50：顺序录制本场多镜 3D 预演（顶栏按钮与解语花 record_scene_previews 共用；有 Blender 原件的镜头走本机 EEVEE 全精度渲染）。 */
  const recordBatch = (targets: Shot[]) => act(async () => {
    const list = targets.filter(s => !isGhost(s.id)).sort((a, b) => a.n - b.n);
    if (!list.length) return;
    try {
      for (let i = 0; i < list.length; i++) {
        const s = list[i]!;
        const batch = `${i + 1}/${list.length}`;
        setSel(s.id); setRec({ id: s.id, t: 0, batch });
        await recordOneShot(s, batch);
      }
      await loadShots(); setBindDirty(null);
    } finally { setRec(null); }
  });
  const recordBatchRef = useRef(recordBatch); recordBatchRef.current = recordBatch;
  useEffect(() => {
    if (!directorCmd || directorCmd.action !== 'record_previews') return;
    if (doneCmds.current.has(directorCmd.commandId)) return;
    if (directorCmd.workId && directorCmd.workId !== workId) { setWorkId(directorCmd.workId); return; }
    if (directorCmd.sceneId && directorCmd.sceneId !== sceneId) { setSceneId(directorCmd.sceneId); return; }
    const wanted = new Set(directorCmd.shotIds);
    const list = shots.filter(s => wanted.has(s.id));
    if (list.length < wanted.size) {
      if (!retriedCmds.current.has(directorCmd.commandId)) {
        retriedCmds.current.add(directorCmd.commandId);
        void loadShots().catch(() => {});
      }
      return;
    }
    doneCmds.current.add(directorCmd.commandId);
    void recordBatchRef.current(list).finally(() => onDirectorCmdDone?.(directorCmd.commandId));
  }, [directorCmd, workId, sceneId, shots, loadShots, onDirectorCmdDone]);
  /** 逐镜录制按各自 placeId 取景，不借用当前选中镜头的房间；未缓存的模型 / 运镜 / 动作按需补取。 */
  const cleanSceneFor = async (s: Shot): Promise<Scene3> => {
    const place = snapRef.current.entities.find(e => e.id === s.placeId);
    const w = s.placeId === placeId && wb ? wb : await adapter.whitebox(s.placeId);
    const models: Record<string, string> = {};
    for (const p of w.prims) {
      if (!p.vaultModelId || models[p.vaultModelId]) continue;
      const existing = bound[p.vaultModelId];
      if (existing) { if (existing.ok && existing.url) models[p.vaultModelId] = existing.url; continue; }
      const asset = await adapter.vault.vaultAsset(p.vaultModelId).catch(() => null);
      if (asset) { const res = resolveAsset(asset, 'model3d'); if (res.ok && res.url) models[p.vaultModelId] = res.url; }
    }
    const camId = s.camera.vaultCameraId;
    let camKeys: CameraKey[] | null = null;
    if (camId) {
      const existing = bound[camId];
      if (existing) { camKeys = existing.ok ? existing.keys ?? null : null; }
      else {
        const asset = await adapter.vault.vaultAsset(camId).catch(() => null);
        if (asset) { const res = resolveAsset(asset, 'camera'); if (res.ok && res.keys) camKeys = res.keys; }
      }
    }
    // 47：切镜后绑定详情可能尚在路上；录制前把未解析的动作绑定补取到位，免得跳过等待把占位人偶录进成片
    const resolvedMotions = new Map<string, ResolvedMotion | null>();
    for (const c of s.cast) {
      if (!c.motionVaultId || resolvedMotions.has(c.motionVaultId)) continue;
      const existing = bound[c.motionVaultId];
      if (existing) {
        if (!existing.ok) throw new Error(`${person(c.entityId)?.name ?? c.entityId} 的动作不可用：${existing.why}`);
        resolvedMotions.set(c.motionVaultId, existing.motion ?? null);
        continue;
      }
      const asset = await adapter.vault.vaultAsset(c.motionVaultId).catch((e: unknown) => {
        throw new Error(`${person(c.entityId)?.name ?? c.entityId} 的动作还没取到：${(e as Error).message}`);
      });
      const res = resolveAsset(asset, 'motion');
      if (!res.ok) throw new Error(`${person(c.entityId)?.name ?? c.entityId} 的动作不可用：${res.why}`);
      resolvedMotions.set(c.motionVaultId, res.motion ?? null);
    }
    return {
      room: place?.place?.room ?? null, prims: w.prims, vaultModels: models,
      stageObstacles: place?.place?.blenderScene?.stageMeta?.obstacles ?? null,
      stageNavGrid: place?.place?.blenderScene?.stageMeta?.navGrid ?? null,
      vaultCamKeys: camKeys, durationSec: s.durationSec, catalog,
      dolls: s.cast.map(c => { const p = person(c.entityId); return { id: c.entityId, name: p?.name ?? '', at: c.at, to: c.to, waypoints: c.waypoints ?? null, facing: c.facing, heightM: p?.person?.body?.heightM ?? 1.7, build: p?.person?.body?.build ?? null, color: cloth[c.entityId], pose: c.pose, motion: c.motionVaultId ? (resolvedMotions.get(c.motionVaultId) ?? null) : null }; }),
    };
  };
  const decide = (p: Proposal, d: 'accepted' | 'rejected') => act(async () => { await ops([{ op: 'proposal.decide', id: p.id, decision: d }]); setGhostId(null); await Promise.all([loadShots(), loadWb(), loadProps()]); });
  // 场景模板（试做）：按当前房间轮廓摆一套；已有白模就先问要不要清掉
  const applyTemplate = (name: string) => act(async () => {
    if (!room || !placeId) throw new Error('这个地点还没有房间轮廓，先定房间尺寸再套模板。');
    const old = wb?.prims ?? [];
    if (old.length && !window.confirm(`这个房间已有 ${old.length} 个白模部件，先清掉再套「${name}」？`)) return;
    const prims = name === '客栈门厅' ? innLobbyTemplate(room.outline, room.height) : [];
    const list = [...old.map(p => ({ op: 'whitebox.prim.remove' as const, placeId, id: p.id })), ...prims.map(prim => ({ op: 'whitebox.prim.add' as const, placeId, prim: prim as never }))];
    for (let i = 0; i < list.length; i += 40) await ops(list.slice(i, i + 40)); // 后端一次最多 40 条
    await loadWb(); vp.current?.fit();
  });
  const glb = () => act(async () => { const place = snap.entities.find(e => e.id === placeId); await exportGlb(`${place?.name ?? '白模'}-白模-v${wb?.version ?? 0}`, placeId, room, wb?.prims ?? [], dolls.filter(d => !d.ghost)); });

  const selectedTake = shot && shot.selectedTakeId ? takes.find(x => x.id === shot.selectedTakeId && x.shotId === shot.id && x.state === 'saved' && x.url) ?? null : null;
  // 换镜时先停播旧片；若新镜缺少对应视频自动回 3D 舞台
  useEffect(() => {
    if (stageVidRef.current) { stageVidRef.current.pause(); }
    setStageMode(cur => {
      if (cur === 'preview' && !shot?.preview?.url) return '3d';
      if (cur === 'take' && !selectedTake?.url) return '3d';
      return cur;
    });
  }, [shot?.id, shot?.preview?.url, selectedTake?.url]);
  const stepLabel = ai ? `导演 · ${ai.step}${ai.progress?.total ? ` · ${ai.progress.done}/${ai.progress.total}` : ''}` : null;
  const recorded = shots.filter(s => s.preview).length;
  const unrecorded = shots.filter(s => !s.preview);
  const showScript = !embedded || drawer === 'script';
  const showInspector = !embedded || drawer === 'inspector';
  const body = <div ref={rootEl} className="cr rh cw lv" data-embedded={embedded || undefined} data-drawer={embedded ? (drawer ?? 'none') : 'both'}>
      <aside className="lv-text" hidden={!showScript} aria-hidden={!showScript || undefined}>
        <div className="cw-row lv-pick">
          <select aria-label="作品" value={workId} onChange={e => { setWorkId(e.target.value); setSceneId(''); }}>{works.map(w => <option key={w.id} value={w.id}>{w.title}</option>)}</select>
          <select aria-label="场" value={sceneId} onChange={e => setSceneId(e.target.value)}>{work?.chapters.flatMap(c => c.scenes.map(s => <option key={s.id} value={s.id}>{c.title} · {s.title}</option>))}</select>
          {embedded && <button className="cw-link lv-drawer-close" onClick={() => setDrawer(null)}>收起</button>}
        </div>
        <div className="lv-paras" data-ai={aiScene || undefined}>{paras.length ? paras.map((p, i) => { const n = i + 1, hit = allShots.filter(s => s.para === n);
          return <p key={i} data-on={shot?.para === n || undefined} data-ai={aiParas.has(n) || undefined} onClick={() => hit[0] && setSel(hit[0].id)}><small>{n}{hit.length ? ` · 镜 ${hit.map(s => s.n).join('、')}` : ''}</small>{p}</p>; }) : <p className="cw-muted">这一场还没有正文。</p>}</div>
      </aside>
      <section className="lv-stage">
        <header className="lv-bar">
          <select className="lv-place-sel" aria-label="房间" title={placeName ?? ''} value={placeId} onChange={e => setPlaceId(e.target.value)}>{rooms.map(r => { const bh = r.place?.blenderScene?.bounds ? Math.max(0, r.place.blenderScene.bounds.max[1] - r.place.blenderScene.bounds.min[1]) : 0; const hLabel = r.place?.room ? ` · ${Math.round(r.place.room.height * 10) / 10}m` : bh > 0.5 ? ` · ${Math.round(bh * 10) / 10}m` : ' · 3D'; return <option key={r.id} value={r.id}>{r.name}{hLabel}</option>; })}{bare.length > 0 && <optgroup label="没有房间几何">{bare.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}</optgroup>}{!rooms.length && !bare.length && <option value="">还没有地点</option>}</select>
          <div className="lv-seg">{(['editor', 'camera'] as const).map(m => <button key={m} aria-pressed={mode === m && stageMode === '3d'} disabled={m === 'camera' && !shot} onClick={() => { setStageMode('3d'); setMode(m); }}>{m === 'editor' ? '编辑视角' : '机位视角'}</button>)}</div>
          {shot && <button className="rh-btn" disabled={!!rec} onClick={() => { setStageMode('3d'); if (t >= 1) setT(0); setMode('camera'); setPlaying(p => !p); }}>{playing ? '暂停' : '▶ 预演'}</button>}
          {shot && (playing || t > 0) && <input className="lv-scrub" type="range" min={0} max={1} step={.01} value={t} onChange={e => { setStageMode('3d'); setPlaying(false); setT(+e.target.value); }} aria-label="预演进度" />}
          <span className="lv-grow" />
          {shot && !isGhost(shot.id) && <button className="rh-btn" disabled={busy || !!rec} onClick={() => void record(shot)}>{rec?.id === shot.id ? `${rec.label ?? '录制中'}${rec.batch ? ` (${rec.batch})` : ''} ${Math.round(rec.t * 100)}%` : shot.preview ? '重录预演' : '录预演'}</button>}
          {blenderScene && <span className="lv-blender-tag" title={`低模预览 · 原文件全精度（${blenderScene.sourcePolyCount.toLocaleString()} 面 / 代理 ${Math.round(blenderScene.previewBytes / 1024)} KB）`}>Blender v{blenderScene.version}</span>}
          {embedded && <>
            <button className="rh-btn lv-pill" aria-pressed={drawer === 'script'} onClick={() => setDrawer(d => d === 'script' ? null : 'script')}>剧本</button>
            <button className="rh-btn lv-pill" data-tour-action="crtv-inspector" aria-pressed={drawer === 'inspector'} onClick={() => setDrawer(d => d === 'inspector' ? null : 'inspector')}>精调参数{props2.length > 0 ? ` (${props2.length})` : ''}</button>
          </>}
          <div className="lv-more" ref={moreRef}>
            <button className="rh-btn" aria-label="更多操作" aria-expanded={moreOpen} onClick={() => setMoreOpen(v => !v)}>⋯</button>
            {moreOpen && (
              <div className="lv-more-menu" role="menu">
                <button role="menuitem" onClick={() => { setMoreOpen(false); setStageMode('3d'); vp.current?.fit(); }}>看全部</button>
                {unrecorded.length > 1 && <button role="menuitem" disabled={busy || !!rec} onClick={() => { setMoreOpen(false); void recordBatch(unrecorded); }}>录未录预演 ({unrecorded.length})</button>}
                {blenderScene?.blendDownloadUrl && <a role="menuitem" href={fileUrl(blenderScene.blendDownloadUrl)} download="scene.blend" onClick={() => setMoreOpen(false)}>下载 .blend 原件</a>}
                <button role="menuitem" disabled={busy || !wb} onClick={() => { setMoreOpen(false); void glb(); }}>导出 glTF</button>
                {!blenderScene && room && <button role="menuitem" disabled={busy} onClick={() => { setMoreOpen(false); void applyTemplate('客栈门厅'); }}>套用场景模板：客栈门厅</button>}
              </div>
            )}
          </div>
        </header>
        <div className="lv-view">
          <Viewport3 ref={vp} scene={scene3} cam={shot?.camera ?? null} mode={mode} t={t} selDoll={selDoll} editable={editable && stageMode === '3d'} onSelDoll={setSelDoll} onMoveDoll={moveDoll} onMoveWaypoint={moveWaypoint} onMoveCam={moveCam} onMovePrim={busy || rec || stageMode !== '3d' ? undefined : movePrim} selPrim={selPrim} onSelPrim={setSelPrim} onCommit={commit} onCameraView={() => { setStageMode('3d'); setMode('camera'); }} />
          {/* PRD 53 §3：舞台内上沿三态切换（3D 舞台 | 预演视频 | 已选成片），不增第二排工具栏 */}
          {shot && !isGhost(shot.id) && (
            <div className="lv-stage-modes" role="group" aria-label="主画面模式">
              <button aria-pressed={stageMode === '3d'} onClick={() => switchStageMode('3d')}>3D 舞台</button>
              <button aria-pressed={stageMode === 'preview'} disabled={!shot.preview?.url} title={shot.preview?.url ? '在大画幅播放本镜预演视频' : '请先点「录预演」'} onClick={() => switchStageMode('preview')}>预演视频</button>
              <button aria-pressed={stageMode === 'take'} disabled={!selectedTake?.url} title={selectedTake?.url ? '在大画幅播放本镜已选成片' : '请到「精调参数」选用一条已出成片'} onClick={() => switchStageMode('take')}>已选成片</button>
            </div>
          )}
          {stageMode !== '3d' && (
            <div className="lv-vid-overlay">
              {stageMode === 'preview' && shot?.preview?.url ? (
                <video ref={stageVidRef} key={`pv:${shot.id}:${shot.preview.url}`} src={fileUrl(shot.preview.url)} poster={fileUrl(shot.preview.posterUrl)} controls playsInline />
              ) : stageMode === 'take' && selectedTake?.url ? (
                <video ref={stageVidRef} key={`tk:${selectedTake.id}:${selectedTake.url}`} src={fileUrl(selectedTake.url)} poster={fileUrl(selectedTake.posterUrl)} controls playsInline />
              ) : (
                <div className="lv-empty">当前镜头还没有可播放的画面。<button className="cw-link" onClick={() => setStageMode('3d')}>回到 3D 舞台</button></div>
              )}
            </div>
          )}
          {rec && <div className="cw-ai-step lv-ai-step" role="status"><span><i />{rec.label ?? `正在录制预演`}{rec.batch ? ` (${rec.batch})` : ''}</span><meter min={0} max={1} value={rec.t} /><small>{Math.round(rec.t * 100)}%</small></div>}
          {!rec && notice && <div className="cw-ai-step lv-ai-step" role="status"><span><i />{notice}</span></div>}
          {!rec && !notice && err && <div className="cw-ai-step lv-ai-step" role="alert"><span style={{ color: '#e24c3b' }}>{err}</span></div>}
          {!rec && !notice && !err && stepLabel && <div className="cw-ai-step lv-ai-step" role="status"><span><i />{stepLabel}</span>{ai?.progress?.total ? <meter min={0} max={ai.progress.total} value={ai.progress.done} /> : null}{ai?.detail && <small>{ai.detail}</small>}</div>}
          {stageMode === '3d' && !blenderScene && !wb?.prims.length && !ghostPrims.length && <div className="lv-empty">{room ? '这个房间还没有白模。' : '这个地点还没有房间几何。'}{embedded ? '跟右边解语花说' : '去右边「导演」说'}「把这一场拆成镜头」{room ? '' : '，导演会一并提议房间尺寸'}。</div>}
        </div>
        {ghostProp && (pv || pvErr) && <ProposalBar proposal={ghostProp} preview={pv} previewError={pvErr} proposals={props2} busy={busy}
          onDecide={d => void decide(ghostProp, d)} onClose={() => setGhostId(null)}
          onRevise={text => ghostProp.runId ? adapter.sayAssistant(ghostProp.runId, text, { proposalId: ghostProp.id }).then(() => undefined) : Promise.reject(Error('这条提议不是在导演对话里交的。'))} />}
        {ghostProp && mate && <p className="lv-mate">同一轮导演还交了《{mate.title}》，一起画在上面；两条分开接受。<button className="cw-link" onClick={() => setGhostId(mate.id)}>切到那条</button></p>}
        <ol className="lv-shots" aria-label="镜头">
          {allShots.map(s => <li key={s.id} data-id={s.id} data-tour-shot={s.n} data-sel={s.id === sel || undefined} data-ghost={isGhost(s.id) || undefined} data-hi={hiIds.has(s.id) || undefined} data-ai={aiIds.has(s.id) || undefined}>
            <button onClick={() => { setSel(s.id); setTab('shot'); }}>
              {(() => { const pick = takes.find(t => t.id === s.selectedTakeId), poster = pick?.posterUrl ?? s.preview?.posterUrl; return poster ? <img src={fileUrl(poster)} alt="" /> : <span className="lv-noposter">{isGhost(s.id) ? '提议' : '未录预演'}</span>; })()}
              {(() => { const mine = takes.filter(t => t.shotId === s.id), busy = mine.find(t => t.state === 'queued' || t.state === 'generating'); const ok = mine.filter(t => t.state === 'saved').length; return mine.length ? <em className="lv-takebadge" data-busy={busy || undefined} data-fail={!busy && !ok || undefined}>{busy ? (busy.state === 'queued' ? '排队' : '出片中') : s.selectedTakeId ? '已选片' : ok ? `${ok} 条片` : '没出成'}</em> : null; })()}
              <b>镜 {String(s.n).padStart(2, '0')}</b><small>{s.durationSec} 秒{s.para ? ` · 第 ${s.para} 段` : ''}</small>
              <span className="lv-act">{s.action}</span>
              {!!s.stale?.length && <em className="lv-stale" title={s.stale.join('；')}>依据旧了</em>}
            </button>
            {embedded && !isGhost(s.id) && <button className="lv-shot-tune" title="打开本镜精调参数" onClick={e => { e.stopPropagation(); setSel(s.id); setTab('shot'); setDrawer('inspector'); }}>微调</button>}
          </li>)}
          {!allShots.length && <li className="lv-none">这一场还没有镜头。</li>}
        </ol>
        {shots.length > 0 && <div className="lv-cut">
          <span>{shots.filter(x => x.selectedTakeId).length}/{shots.length} 镜已选片</span>
          <button className="rh-btn" disabled={busy || cut?.file?.state === 'building'} onClick={() => void act(async () => { setCut(await adapter.cutScene(sceneId)); })}>{cut?.file?.state === 'building' ? '拼片中…' : '拼成片'}</button>
          {cut?.file?.state === 'saved' && cut.file.url && <><video className="lv-cutvid" src={fileUrl(cut.file.url)} controls playsInline /><a className="cw-link" href={`${fileUrl(cut.file.url)}?download=1`} download>下载成片{cut.file.durationSec ? `（${cut.file.durationSec.toFixed(1)} 秒）` : ''}</a></>}
          {cut?.file?.state === 'failed' && <span className="cw-warn">{cut.file.failure}</span>}
        </div>}
      </section>
      <aside className="cw-side lv-side" hidden={!showInspector} aria-hidden={!showInspector || undefined}><nav className="cw-tabs">{(['shot', 'director', 'props', 'refs'] as const).map((p, i) => embedded && p === 'director' ? null : <button key={p} aria-selected={tab === p} onClick={() => setTab(p)}>{['镜头', '导演', `提议${props2.length ? ` ${props2.length}` : ''}`, '素材'][i]}</button>)}{embedded && <button className="cw-side-close" aria-label="收起精调参数" onClick={() => setDrawer(null)}>×</button>}</nav><div className="cw-side-body">
        {err && <p className="cw-warn" role="alert">{err}</p>}
        {tab === 'shot' && (shot ? <div className="cw-pane lv-detail">
          <span className="rh-micro">镜 {shot.n} · {shot.durationSec} 秒{isGhost(shot.id) ? ' · 提议（未接受）' : ''}</span>
          <h3>{shot.action}</h3>
          {!!shot.stale?.length && <p className="cw-warn">依据旧了：{shot.stale.join('；')}</p>}
          {shot.dialogue && <p>对白：{shot.dialogue}</p>}{shot.light && <p className="cw-muted">光线：{shot.light}</p>}
          {isGhost(shot.id) && <dl><div><dt>机位</dt><dd>{fmt(shot.camera.eye)} → 看 {fmt(shot.camera.target)} · {shot.camera.fov}°{shot.camera.end ? ` · 运到 ${fmt(shot.camera.end.eye)}` : ' · 固定'}{shot.camera.vaultCameraId && camKeys ? ' · 走公共库运镜（原终点作备用）' : ''}{shot.camera.followEntityId ? ` · ${shot.camera.followMode === 'look' ? '摇镜盯' : '跟拍'}${person(shot.camera.followEntityId)?.name ?? '人物'}` : ''}</dd></div>
            {shot.cast.map(c => <div key={c.entityId}><dt>{person(c.entityId)?.name ?? '未知'}</dt><dd>{({ stand: '站', sit: '坐', walk: '走' })[c.pose]} · {fmt(c.at)}{c.to ? ` → ${fmt(c.to)}` : ''} · 朝 {c.facing}° · {person(c.entityId)?.person?.body?.heightM ?? '?'} m{c.assetVersionId ? '' : ' · 没挂形象版本'}</dd></div>)}</dl>}
          {/* 45：机位与人物的连续微调 + 就地的公共库绑定。拖动只重绘（主视口 + 右下 PiP），松手提交一次 shot.update；提交/录制中只禁用不卸载，免得右栏跳动。 */}
          {!isGhost(shot.id) && (() => {
            const h = room?.height ?? 3, cam = shot.camera, lock = lockTune(!editable);
            const bind = (f: () => Promise<unknown>) => void act(async () => { await f(); await loadShots(); if (shot.preview) setBindDirty(shot.id); });
            const castOp = (cast: Shot['cast'], reload = true) => void act(async () => { await ops([{ op: 'shot.update', id: shot.id, patch: { cast } }]); await loadShots(); if (reload) takeRefs.reload(); });
            const camId = cam.vaultCameraId ?? '', camBind = camId ? bound[camId] : undefined, camWarn = bindWarn(camBind, '起止机位');
            const setCam = (v: string) => bind(() => ops([{ op: 'shot.update', id: shot.id, patch: { camera: { ...cam, vaultCameraId: v || null } } }]));
            const followId = cam.followEntityId && shot.cast.some(c => c.entityId === cam.followEntityId) ? cam.followEntityId : '';
            const followMode: 'track' | 'look' | 'chase' | 'lead' =
              cam.followMode === 'look' ? 'look' : cam.followMode === 'chase' ? 'chase' : cam.followMode === 'lead' ? 'lead' : 'track';
            const framingMode: 'center' | 'left_third' | 'right_third' | 'ots_left' | 'ots_right' =
              cam.framing === 'left_third' || cam.framing === 'right_third' || cam.framing === 'ots_left' || cam.framing === 'ots_right'
                ? cam.framing
                : 'center';
            const followCast = followId ? shot.cast.find(c => c.entityId === followId) ?? null : null;
            const followMotion = followCast ? motionOf(followCast.motionVaultId) : null;
            const setFollow = (entityId: string, mode: 'track' | 'look' | 'chase' | 'lead' = followMode) =>
              bind(() => ops([{ op: 'shot.update', id: shot.id, patch: { camera: { ...cam, followEntityId: entityId || null, followMode: entityId ? mode : null } } }]));
            const setFraming = (framing: 'center' | 'left_third' | 'right_third' | 'ots_left' | 'ots_right') =>
              bind(() => ops([{ op: 'shot.update', id: shot.id, patch: { camera: { ...cam, framing: framing === 'center' ? null : framing } } }]));
            const aimAtFollow = () => {
              if (!followCast) return;
              const hm = person(followCast.entityId)?.person?.body?.heightM ?? 1.7;
              const targetY = r2(Math.min(h, Math.max(0.8, hm * 0.8)));
              const target: V3 = [r2(followCast.at[0]), targetY, r2(followCast.at[2])];
              bind(() => ops([{ op: 'shot.update', id: shot.id, patch: { camera: { ...cam, target } } }]));
            };
            const addQuickWalk = () => {
              if (!followCast) return;
              const rad = (followCast.facing * Math.PI) / 180;
              const to: V3 = [r2(followCast.at[0] + Math.sin(rad) * 3), followCast.at[1], r2(followCast.at[2] - Math.cos(rad) * 3)];
              castOp(shot.cast.map(x => x.entityId === followCast.entityId ? { ...x, to, pose: 'walk' as const } : x), false);
            };
            const removeCast = (entityId: string) => {
              const nextCast = shot.cast.filter(x => x.entityId !== entityId);
              const nextPatch: Partial<Shot> = cam.followEntityId === entityId
                ? { cast: nextCast, camera: { ...cam, followEntityId: null, followMode: null } }
                : { cast: nextCast };
              void act(async () => { await ops([{ op: 'shot.update', id: shot.id, patch: nextPatch }]); await loadShots(); takeRefs.reload(); });
            };
            const pushIn = () => { const dir = [cam.target[0] - cam.eye[0], 0, cam.target[2] - cam.eye[2]] as V3, l = Math.hypot(dir[0], dir[2]) || 1;
              const end = cam.end ? null : { eye: [cam.eye[0] + dir[0] / l * 1.2, cam.eye[1], cam.eye[2] + dir[2] / l * 1.2] as V3, target: cam.target };
              void act(async () => { await ops([{ op: 'shot.update', id: shot.id, patch: { camera: { ...cam, end } } }]); await loadShots(); takeRefs.reload(); }); };
            const addCast = (id: string) => { if (!id) return; const c = room ? [room.outline.reduce((a, p) => a + p[0], 0) / room.outline.length, 0, room.outline.reduce((a, p) => a + p[1], 0) / room.outline.length] as V3 : [0, 0, 0] as V3;
              castOp([...shot.cast, { entityId: id, assetVersionId: null, at: c, facing: 0, pose: 'stand', to: null }]); };
            const free = snap.entities.filter(e => e.kind === 'person' && !shot.cast.some(c => c.entityId === e.id));
            return <section className="lv-tunes">
              {/* 50：预演进度非 0 时滑杆锁住，给一条可点的解锁提示 */}
              {!atStart && <div className="lv-lockhint" role="status">
                <span>预览进度非 0s，滑块已锁定</span>
                <button type="button" className="cw-link" disabled={!!rec} onClick={resetT}>回到 0s 编辑</button>
              </div>}
              <div className="lv-tunes-head"><span className="rh-micro">机位</span></div>
              <Tune label="镜头时长" value={shot.durationSec} min={4} max={10} step={1} unit=" 秒" hint={`480p 约 ¥${(shot.durationSec * 0.565).toFixed(1)}`} disabled={lock} onLive={shotDuration} onDone={commit} />
              <Tune label="机位高度" value={cam.eye[1]} min={.2} max={Math.max(.5, h - .1)} step={.05} unit=" m" disabled={lock} onLive={v => camY('eye', v)} onDone={commit} />
              <Tune label="看向高度" value={cam.target[1]} min={0} max={h} step={.05} unit=" m" disabled={lock} onLive={v => camY('target', v)} onDone={commit} />
              {(() => {
                const yawDeg = Math.round((((Math.atan2(cam.target[0] - cam.eye[0], -(cam.target[2] - cam.eye[2])) * 180) / Math.PI) + 360) % 360);
                const lookLocked = Boolean(followId && followMode === 'look');
                return <Tune label="左右朝向" tourId="cam-yaw" value={yawDeg} min={0} max={359} step={1} unit="°" hint={lookLocked ? '盯人中' : '左← →右'} disabled={lock || lookLocked} onLive={camYaw} onDone={commit} />;
              })()}
              <Tune label="视场角" tourId="cam-fov" value={cam.fov} min={20} max={75} step={1} unit="°" hint={lensHint(cam.fov)} disabled={lock} onLive={camFov} onDone={commit} />
              <label className="lv-inline"><span>运镜</span><select className="lv-inline-sel" value={camId} disabled={lock} onChange={e => setCam(e.target.value)}>
                <option value="">默认（起止机位）</option>
                {(lists.camera ?? []).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                {camId && !(lists.camera ?? []).some(a => a.id === camId) && <option value={camId}>{bindName(camBind) ?? '已绑定（不在列表里）'}</option>}
              </select>{!camId && <button className="cw-link" disabled={lock} onClick={e => { e.preventDefault(); pushIn(); }}>{cam.end ? '去推近' : '推近 1.2m'}</button>}</label>
              {camWarn && <small className="lv-bindwarn">{camWarn}</small>}
              <div className="lv-inline"><span>跟随</span><select className="lv-inline-sel" aria-label="镜头跟随人物" value={followId} disabled={lock || !shot.cast.length} onChange={e => setFollow(e.target.value, followMode)}>
                <option value="">{shot.cast.length ? '不跟随' : '不跟随（先加人物）'}</option>
                {shot.cast.map(c => <option key={c.entityId} value={c.entityId}>{person(c.entityId)?.name ?? '未知'}</option>)}
              </select>{followId && <>
                <select className="lv-inline-sel" aria-label="跟随方式" value={followMode} disabled={lock} onChange={e => setFollow(followId, e.target.value as 'track' | 'look' | 'chase' | 'lead')}>
                  <option value="track">跟拍平移</option>
                  <option value="chase">拐弯跟拍</option>
                  <option value="lead">前引拍正脸</option>
                  <option value="look">摇镜盯人</option>
                </select>
                {(followMode === 'track' || followMode === 'chase' || followMode === 'lead') && <button type="button" className="cw-link" title="把镜头看向点对准该人物" disabled={lock} onClick={aimAtFollow}>对准</button>}
              </>}</div>
              <label className="lv-inline"><span>构图</span><select className="lv-inline-sel" aria-label="构图偏移" value={framingMode} disabled={lock} onChange={e => setFraming(e.target.value as 'center' | 'left_third' | 'right_third' | 'ots_left' | 'ots_right')}>
                <option value="center">居中</option>
                <option value="left_third">左三分（右侧留展品）</option>
                <option value="right_third">右三分（左侧留展品）</option>
                <option value="ots_left">左过肩</option>
                <option value="ots_right">右过肩</option>
              </select></label>
              {followCast && !followCast.to && followMotion?.kind !== 'kimodo' && (
                <small className="cw-muted">该人物尚未设走位终点（Shift+拖人物，或 <button type="button" className="cw-link" disabled={lock} onClick={addQuickWalk}>+ 向前走 3m</button>）</small>
              )}
              <div className="lv-tunes-head"><span className="rh-micro">人物</span>
                {free.length > 0 && <select className="lv-inline-sel lv-addcast" aria-label="加人物到这一镜" value="" disabled={lock} onChange={e => addCast(e.target.value)}>
                  <option value="">+ 加人物</option>{free.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}</select>}</div>
              {shot.cast.map(c => {
                const name = person(c.entityId)?.name ?? '未知';
                const setPose = (pose: 'stand' | 'sit' | 'walk') => void act(async () => { await ops([{ op: 'shot.update', id: shot.id, patch: { cast: shot.cast.map(x => x.entityId === c.entityId ? { ...x, pose } : x) } }]); await loadShots(); if (shot.preview) setBindDirty(shot.id); });
                const mid = c.motionVaultId ?? '', mb = mid ? bound[mid] : undefined, mWarn = bindWarn(mb, '默认动作');
                const setMotion = (v: string) => bind(() => ops([{ op: 'shot.update', id: shot.id, patch: { cast: shot.cast.map(x => x.entityId === c.entityId ? { ...x, motionVaultId: v || null } : x) } }]));
                const addWaypoint = () => {
                  const rad = (c.facing * Math.PI) / 180;
                  const to: V3 = c.to ?? [r2(c.at[0] + Math.sin(rad) * 3.2), c.at[1], r2(c.at[2] - Math.cos(rad) * 3.2)];
                  const lastWp = c.waypoints?.length ? c.waypoints[c.waypoints.length - 1]! : null;
                  const prev: V3 = lastWp ? (Array.isArray(lastWp) ? lastWp : lastWp.at) : c.at;
                  const dx = to[0] - prev[0], dz = to[2] - prev[2], len = Math.hypot(dx, dz) || 1;
                  const side = 0.8;
                  const mid: V3 = [r2((prev[0] + to[0]) / 2 + (dz / len) * side), c.at[1], r2((prev[2] + to[2]) / 2 - (dx / len) * side)];
                  const nextWps = [...(c.waypoints ?? []), mid];
                  castOp(shot.cast.map(x => x.entityId === c.entityId ? { ...x, to, waypoints: nextWps, pose: 'walk' as const } : x), false);
                };
                return <div key={'tune' + c.entityId} className="lv-tunerow" data-on={selDoll === c.entityId || undefined} onClick={() => setSelDoll(c.entityId)}>
                  <div className="lv-tunerow-head"><b>{name}</b>
                    <button className="cw-link" title="在走位路径里加一个可拖拽拐点" disabled={lock} onClick={e => { e.stopPropagation(); addWaypoint(); }}>+ 拐点{c.waypoints?.length ? `(${c.waypoints.length})` : ''}</button>
                    {(c.to || c.waypoints?.length) && <button className="cw-link" disabled={lock} onClick={e => { e.stopPropagation(); castOp(shot.cast.map(x => x.entityId === c.entityId ? { ...x, to: null, waypoints: null, pose: 'stand' as const } : x), false); }}>去走位</button>}
                    <button className="cw-link" disabled={lock} onClick={e => { e.stopPropagation(); removeCast(c.entityId); }}>移出</button></div>
                  <Tune label="朝向" tourId="cast-facing" value={c.facing} min={0} max={359} step={1} unit="°" disabled={lock} onLive={v => castFacing(c.entityId, v)} onDone={commit} />
                  <div className="lv-poses">
                    <button className="cw-link" title="左转 45°" disabled={lock} onClick={() => { castFacing(c.entityId, (c.facing + 315) % 360); commit(); }}>↺</button>
                    <button className="cw-link" title="右转 45°" disabled={lock} onClick={() => { castFacing(c.entityId, (c.facing + 45) % 360); commit(); }}>↻</button>
                    {POSE.map(p => <button key={p.id} aria-pressed={c.pose === p.id} disabled={lock} onClick={() => setPose(p.id)}>{p.label}</button>)}
                  </div>
                  <label className="lv-inline"><span>动作</span><select className="lv-inline-sel" value={mid} disabled={lock} onChange={e => setMotion(e.target.value)}>
                    <option value="">自动（按走位）</option>
                    {(lists.motion ?? []).map(a => <option key={a.id} value={a.id}>{a.name}{motionTags[a.id] ? ` · ${motionTags[a.id]}` : ''}</option>)}
                    {mid && !(lists.motion ?? []).some(a => a.id === mid) && <option value={mid}>{bindName(mb) ?? '已绑定（不在列表里）'}</option>}
                  </select></label>
                  {mWarn && <small className="lv-bindwarn">{mWarn}</small>}
                </div>;
              })}
              {!shot.cast.length && <small className="cw-muted">这一镜还没有人物。</small>}
            </section>;
          })()}
          {/* 选中家具：就地给 04 3D 模型与微调（该地点共用；提议镜头也可调，录制或提交中锁住）。 */}
          {(() => {
            const p = (wb?.prims ?? []).find(q => q.id === selPrim); if (!p) return null;
            const id = p.vaultModelId ?? '', b = id ? bound[id] : undefined, warn = bindWarn(b, '白模');
            const set = (v: string) => void act(async () => { await ops([{ op: 'whitebox.prim.update', placeId, id: p.id, patch: { vaultModelId: v || null } }]); await loadWb(); if (shot.preview) setBindDirty(shot.id); });
            return <section className="lv-bind-prim">
              <b title="该地点各镜共用">家具 · {p.label ?? p.id}</b>
              <label className="lv-inline"><span>模型</span><select className="lv-inline-sel" value={id} disabled={busy || !!rec} onChange={e => set(e.target.value)}>
                <option value="">默认白模</option>
                {(lists.model3d ?? []).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                {id && !(lists.model3d ?? []).some(a => a.id === id) && <option value={id}>{bindName(b) ?? '已绑定（不在列表里）'}</option>}
              </select></label>
              {warn && <small className="lv-bindwarn">{warn}</small>}
              {/* 45：家具微调。rotY / c.y 直接进临时变换，缩放按下时冻结 s₀、拖动只给倍率，松手提交一次 whitebox.prim.update。 */}
              {(() => {
                const d = primMove?.id === p.id ? primMove : null;
                const s0 = scaleBase.current?.id === p.id ? scaleBase.current.s : p.s;
                const rotY = d?.rotY ?? p.rotY ?? 0, k = d?.k ?? 1, cy = d?.c?.[1] ?? p.c[1];
                const curH = s0[1] * k; // 当前（含临时倍率）的家具高：底面离地的上限按它算
                const lock = lockTune(busy || !!rec);
                return <div className="lv-tunes lv-tunes-prim">
                  <Tune label="水平旋转" value={rotY} min={0} max={359} step={1} unit="°" disabled={lock}
                    onLive={v => editPrim(p.id, { rotY: Math.round(v) % 360 })} onDone={commit} />
                  <Tune label="等比缩放" value={k} min={.4} max={2.2} step={.05} unit="×" disabled={lock}
                    onStart={() => { scaleBase.current = { id: p.id, s: p.s }; }}
                    onLive={v => editPrim(p.id, { k: v, s: [r2(s0[0] * v), r2(s0[1] * v), p.kind === 'box' ? r2(s0[2] * v) : 0] })}
                    onDone={commit} />
                  <Tune label="底面离地" value={cy} min={0} max={Math.max(0, (room?.height ?? 3) - curH)} step={.05} unit=" m" disabled={lock}
                    onLive={v => editPrim(p.id, { c: [p.c[0], r2(v), p.c[2]] })} onDone={commit} />
                </div>;
              })()}
            </section>;
          })()}
          {bindDirty === shot.id && <small className="lv-bindwarn">画面已改，请点上方「重录预演」更新</small>}
          {shot.preview && <div className="cw-row"><span className="rh-micro">预演片段</span><button className="cw-link" onClick={() => setStageMode('preview')}>在主舞台播放</button></div>}
          {!isGhost(shot.id) && (() => {
            const mine = takes.filter(t => t.shotId === shot.id).sort((a, b) => b.n - a.n), running = mine.some(t => t.state === 'queued' || t.state === 'generating');
            const money = (t: ShotTake) => t.cost?.known && t.cost.value != null ? `¥${t.cost.value.toFixed(2)}` : t.state === 'failed' ? '平台未收费' : '花费未知';
            const ST: Record<ShotTake['state'], string> = { queued: '排队', generating: '出片中（约 3–4 分钟）', unsaved: '待保存', saved: '', failed: '没出成' };
            return <section className="lv-takes">
              <RefsBar refs={takeRefs.refs} loading={takeRefs.loading} err={takeRefs.err} shot={shot} lists={lists} artStyle={snap.world.artStyle ?? null} lock={!editable} onReload={takeRefs.reload}
                onPickCast={(entityId, v) => void act(async () => { await ops([{ op: 'shot.update', id: shot.id, patch: { cast: shot.cast.map(x => x.entityId === entityId ? { ...x, vaultCharacterId: v } : x) } }]); await loadShots(); takeRefs.reload(); })}
                onPickScene={v => void act(async () => {
                  const patch = v && v.startsWith('ref:') ? { sceneRefId: v.slice(4), vaultSceneId: null } : { sceneRefId: null, vaultSceneId: v };
                  await ops([{ op: 'shot.update', id: shot.id, patch }]);
                  await loadShots(); takeRefs.reload();
                })}
                onArtStyle={v => { const trimmed = v.trim(); void act(async () => { await ops([{ op: 'world.set', patch: { artStyle: trimmed || null } }]); setSnap(await adapter.load()); takeRefs.reload(); }); }} />
              <span className="rh-micro">出片 · Seedance{mine.length ? ` · ${mine.length} 条` : ''}</span>
              {!shot.preview && <p className="cw-muted">先录预演再出片：预演就是给视频模型的机位和走位参考。</p>}
              <div className="cw-row"><button className="rh-btn is-solid" disabled={busy || running || !shot.preview} onClick={() => void act(async () => { const t = await adapter.drawTake(shot.id, { resolution: '480p' }); setTakes(xs => [...xs, t]); })}>出片（480p 草稿 · 约 ¥{(shot.durationSec * 0.565).toFixed(1)}）</button>
                {!!shot.stale?.length && <small className="cw-warn">依据旧了，出片会按新的来</small>}</div>
              {mine.map(t => <figure key={t.id} className="lv-take" data-sel={shot.selectedTakeId === t.id || undefined} data-state={t.state}>
                {t.state === 'saved' && t.url ? <video src={fileUrl(t.url)} poster={fileUrl(t.posterUrl)} controls playsInline /> : <div className="lv-takeph">{(t.state === 'queued' || t.state === 'generating') && <i className="pl-spin" />}<b>{ST[t.state]}</b>{t.failure && <small title={t.failure}>{humanError(t.failure)}</small>}</div>}
                <figcaption><b>候选 {t.n}</b> · {t.resolution}{t.basis.draftTakeId ? ' 定稿' : ' 草稿'} · {money(t)}
                  {t.state === 'saved' && (shot.selectedTakeId === t.id ? <em> 已选用</em> : <button className="cw-link" disabled={busy} onClick={() => void act(async () => { await adapter.selectTake(shot.id, t.id); await loadShots(); })}>用这一条</button>)}
                  {t.state === 'saved' && shot.selectedTakeId === t.id && t.resolution === '480p' && <button className="cw-link" disabled={busy || running} onClick={() => void act(async () => { const n = await adapter.drawTake(shot.id, { resolution: '720p', draftTakeId: t.id }); setTakes(xs => [...xs, n]); })}>出定稿 720p（约 ¥{(shot.durationSec * 1.2).toFixed(1)}）</button>}
                  {t.state === 'unsaved' && <button className="cw-link" disabled={busy} onClick={() => void act(() => adapter.retryTake(t.id))}>重试取回</button>}
                  {t.state === 'saved' && t.url && <a className="cw-link" href={`${fileUrl(t.url)}?download=1`} download>下载</a>}
                </figcaption></figure>)}
            </section>;
          })()}
          {!isGhost(shot.id) && <p className="cw-muted lv-hint">视口里可拖人偶、机位橙点、家具顶面，Shift 拖人偶设走位终点，松手即存；墙地顶棚随房间轮廓，不能拖。</p>}
        </div> : <p className="cw-pane cw-muted">点一个镜头看详情。</p>)}
        {!embedded && <div className="cw-dock" hidden={tab !== 'director'}><CreativeAssistant adapter={adapter} viewing={{ face: 'video', ...(shot ? { ref: { kind: 'shot' as const, id: shot.id, label: `镜 ${shot.n}` } } : placeId ? { ref: { kind: 'place' as const, id: placeId, label: snap.entities.find(e => e.id === placeId)?.name ?? '地点' } } : {}) }} focusLog={shotLog} refLog={refLog} workId={workId || undefined} sceneId={sceneId || undefined} placeId={placeId || undefined} initialMode="creative_director" modes={['creative_director']}
          onUpdate={() => { void loadShots(); void loadWb(); void loadProps(); }} onBoard={id => setGhostId(id)}
          assetAt={dock?.assetAt} handoff={tab === 'director' ? dock?.handoff : null} onHandoffConsumed={dock?.onHandoffConsumed}
          onNextStep={dock?.onNextStep} canAutoRun={!!placeId || (!!workId && !!sceneId)} /></div>}
        {tab === 'refs' && <RefsPane adapter={adapter} />}
        {tab === 'props' && <div className="cw-pane">{props2.map(p => <button key={p.id} className="lv-prop" data-on={p.id === ghostId || undefined} onClick={() => setGhostId(p.id)}><b>{p.title}</b><small>{p.kind === 'whitebox' ? '白模' : '镜头表'} · {p.ops.length} 项 · {(() => { const id = (p.ops as { placeId?: string; shot?: { placeId?: string } }[]).map(o => o.placeId ?? o.shot?.placeId).find(Boolean); return snap.entities.find(e => e.id === id)?.name ?? '地点未定'; })()}</small></button>)}{!props2.length && <p className="cw-muted">没有待确认的白模或镜头提议。</p>}</div>}
      </div></aside>
    </div>;
  if (embedded) return body;
  return <BenchFrame code="CRTV" section="004" file={props.file} reduced={props.reduced} chrome={props.chrome} face="video" onFace={f => onFace(f as Face)}
    faces={[{ id: 'world', label: '世界观', en: 'WORLD' }, { id: 'novel', label: '小说', en: 'NOVEL' }, { id: 'video', label: '视频', en: 'VIDEO', badge: shots.length }, { id: 'vault', label: '公共资产库', en: 'VAULT · 跨项目共享' }]}
    strip={<>《{snap.world.title}》 · {work?.title ?? '作品'} · {scene?.title ?? '场'}</>}
    status={<><span>真实数据</span><span>{shots.length} 镜</span><span>预演 {recorded}/{shots.length}</span><span>白模 v{wb?.version ?? 0} · {wb?.prims.length ?? 0} 部件</span></>}>
    {body}
  </BenchFrame>;
}
const fmt = (v: V3) => `(${v.map(x => Math.round(x * 10) / 10).join(', ')})`;

/** 人偶衣服颜色：取选用立绘中段（身体）不太亮的像素的平均色；没有立绘按人分一个固定色。 */
const PALETTE: [number, number, number][] = [[98, 120, 138], [146, 92, 74], [104, 124, 92], [128, 104, 140], [150, 128, 84], [86, 108, 116]];
function useClothColors(people: { id: string; portrait?: string | null }[]) {
  const [cols, setCols] = useState<Record<string, [number, number, number]>>({});
  const key = people.map(p => `${p.id}:${p.portrait ?? ''}`).join('|');
  useEffect(() => {
    let off = false;
    people.forEach((p, i) => {
      const fallback = PALETTE[[...p.id].reduce((a, c) => a + c.charCodeAt(0), i) % PALETTE.length];
      if (!p.portrait) { setCols(c => ({ ...c, [p.id]: fallback })); return; }
      const img = new Image(); img.crossOrigin = 'anonymous';
      img.onload = () => {
        if (off) return; const W = 48, H = 72, c = document.createElement('canvas'); c.width = W; c.height = H; const g = c.getContext('2d')!; g.drawImage(img, 0, 0, W, H);
        const d = g.getImageData(W * .3, H * .35, W * .4, H * .4).data; let r = 0, gg = 0, b = 0, n = 0;
        for (let k = 0; k < d.length; k += 4) { const l = (d[k] + d[k + 1] + d[k + 2]) / 3; if (l > 205 || l < 25) continue; r += d[k]; gg += d[k + 1]; b += d[k + 2]; n++; }
        setCols(cur => ({ ...cur, [p.id]: n ? [r / n, gg / n, b / n] : fallback }));
      };
      img.onerror = () => { if (!off) setCols(cur => ({ ...cur, [p.id]: fallback })); };
      img.src = fileUrl(p.portrait);
    });
    return () => { off = true; };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return cols;
}

/**
 * 45：「出片参考」紧凑清单，就在「出片 · Seedance」上方。
 * 每人一行：缩略图（多张叠角标）+ 画内/画外 + 「自动 / 04 人物 / 不传」；场景一行同理；
 * 末行显示并原地编辑世界画风。每次变更只发一次 op，提交成功后刷新 GET。
 */
function RefsBar({ refs, loading, err, shot, lists, artStyle, lock, onReload, onPickCast, onPickScene, onArtStyle }: {
  refs: TakeRefs | null; loading: boolean; err: string; shot: Shot; lists: Record<VaultType, VaultSummary[]>;
  artStyle: string | null; lock: boolean; onReload: () => void;
  onPickCast: (entityId: string, v: string | null) => void; onPickScene: (v: string | null) => void; onArtStyle: (v: string) => void;
}) {
  const [editStyle, setEditStyle] = useState<string | null>(null);
  /** 下拉当前值读 Shot（不读解析结果）：'' = 自动，'none' = 不传，其余是 UUID。 */
  const pickOf = (v?: string | null) => v == null ? '' : v;
  const options = (type: 'character' | 'scene', cur: string) => <>
    <option value="">自动</option>
    {(lists[type] ?? []).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
    {cur && cur !== 'none' && !(lists[type] ?? []).some(a => a.id === cur) && <option value={cur}>已指定（不在列表里）</option>}
    <option value="none">不传</option>
  </>;
  const count = loading ? '更新中…' : refs ? (refs.refs.length ? `${refs.refs.length} 张` : '不带图') : '';
  return <section className="lv-refsbar">
    <div className="lv-refs-head"><span className="rh-micro">出片参考</span>{count && <small>{count}</small>}</div>
    {err && <p className="cw-warn">{err}<button className="cw-link" onClick={onReload}>重试</button></p>}
    {refs && <>
      {refs.cast.map(c => {
        const cur = pickOf(shot.cast.find(x => x.entityId === c.entityId)?.vaultCharacterId);
        const img = c.inFrame ? c.thumbs[0]?.thumbUrl : undefined;
        return <div className="lv-refline" key={'r' + c.entityId}>
          <span className="lv-thumb" data-empty={!img || undefined} title={`${SOURCE[c.source]}${c.thumbs.length ? ` · ${c.thumbs.length} 张` : ''}`}>
            {img && <img src={img} alt="" loading="lazy" />}{img && c.thumbs.length > 1 && <i>×{c.thumbs.length}</i>}</span>
          <span className="lv-refname"><b>{c.name}</b><em className="lv-inframe" data-off={!c.inFrame || undefined}>{c.inFrame ? '画内' : '画外'}</em>
            {c.inFrame && c.source === 'unavailable' && <small>无图</small>}</span>
          <select className="lv-inline-sel" aria-label={`${c.name}的参考图`} value={cur} disabled={lock} onChange={e => onPickCast(c.entityId, e.target.value || null)}>{options('character', cur)}</select>
        </div>;
      })}
      {(() => {
        const s = refs.scene;
        const cur = shot.sceneRefId ? `ref:${shot.sceneRefId}` : pickOf(shot.vaultSceneId);
        const cands = s.sceneCandidates ?? [];
        return <div className="lv-refline">
          <span className="lv-thumb" data-empty={!s.thumbUrl || undefined} title={SOURCE[s.source]}>{s.thumbUrl && <img src={s.thumbUrl} alt="" loading="lazy" />}</span>
          <span className="lv-refname"><b>{s.placeName || '场景'}</b><small>{s.source === 'place_ref' ? '实景' : '场景'}</small></span>
          <select className="lv-inline-sel" aria-label="场景参考图" value={cur} disabled={lock} onChange={e => onPickScene(e.target.value || null)}>
            <option value="">自动</option>
            {cands.length > 0 && <optgroup label="本场地点实景">{cands.map(c => <option key={c.refId} value={`ref:${c.refId}`}>实景 · {c.caption}</option>)}</optgroup>}
            {(lists.scene ?? []).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
            {cur && cur !== 'none' && !cur.startsWith('ref:') && !(lists.scene ?? []).some(a => a.id === cur) && <option value={cur}>已指定（不在列表里）</option>}
            {cur.startsWith('ref:') && !cands.some(c => `ref:${c.refId}` === cur) && (
              <option value={cur}>{s.source === 'unavailable' ? '实景已失效（请重选）' : '已选地点实景'}</option>
            )}
            <option value="none">不传</option>
          </select>
        </div>;
      })()}
    </>}
    <div className="lv-refline lv-refstyle">
      <b>画风</b>
      {editStyle === null
        ? <><small>{artStyle?.trim() ? artStyle : '默认 · 实拍电影质感'}</small><button className="cw-link" disabled={lock} onClick={() => setEditStyle(artStyle ?? '')}>改</button></>
        : <><input value={editStyle} autoFocus placeholder="例：胶片质感、暖色调" onChange={e => setEditStyle(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') { onArtStyle(editStyle); setEditStyle(null); } if (e.key === 'Escape') setEditStyle(null); }} />
          <button className="cw-link" onClick={() => { onArtStyle(editStyle); setEditStyle(null); }}>保存</button>
          <button className="cw-link" onClick={() => setEditStyle(null)}>取消</button>
          {artStyle && <button className="cw-link" onClick={() => { onArtStyle(''); setEditStyle(null); }}>恢复默认</button>}</>}
    </div>
  </section>;
}

/** §14.8 素材浏览器：登录过哪些视频网站（只列域名），能清掉；也能手动打开去登录。素材文件在 ~/ReinLab素材/。 */
function RefsPane({ adapter }: { adapter: CreativeAdapter }) {
  const [sites, setSites] = useState<{ domain: string; lastUsed?: string | null; lastUsedAt?: string | null }[] | null>(null), [url, setUrl] = useState('https://www.bilibili.com'), [err, setErr] = useState('');
  const load = useCallback(() => adapter.browserSites().then(r => { setSites(r.sites); setErr(''); }, e => setErr((e as Error).message)), [adapter]);
  useEffect(() => { void load(); }, [load]);
  return <div className="cw-pane lv-refs">
    <span className="rh-micro">素材浏览器 · 要登录的视频网站在这里登</span>
    <p className="cw-muted">下载要登录时，在导演对话里点「打开素材浏览器」；也可以在这里先登好。窗口是独立的，和你平时的 Chrome 分开；登录状态只给下载器用。</p>
    <div className="cw-row"><input value={url} onChange={e => setUrl(e.target.value)} placeholder="网站地址" /><button className="rh-btn" onClick={() => void adapter.browserOpen(url).then(() => setErr(''), e => setErr((e as Error).message))}>打开素材浏览器</button></div>
    {err && <p className="cw-warn">{err}</p>}
    <span className="rh-micro">登录过的站点</span>
    {sites === null ? <p className="cw-muted">读取中…</p> : sites.length ? sites.map(s => <div key={s.domain} className="cw-row"><b>{s.domain}</b><small className="cw-muted">{s.lastUsed ?? s.lastUsedAt ?? ''}</small><button className="cw-link" onClick={() => void adapter.browserClear(s.domain).then(load)}>清掉</button></div>) : <p className="cw-muted">还没有。</p>}
    <div className="cw-row"><button className="cw-link" onClick={() => void load()}>刷新</button>{!!sites?.length && <button className="cw-link" onClick={() => { if (window.confirm('清掉全部站点的登录状态？')) void adapter.browserClear().then(load); }}>全部清掉</button>}</div>
    <p className="cw-muted">下载的素材在 ~/ReinLab素材/（视频 + 同名 .json 来源说明），只用于拆解和参考，不放进作品。</p>
  </div>;
}
