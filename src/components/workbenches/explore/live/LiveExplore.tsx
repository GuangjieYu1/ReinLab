import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import BenchFrame from '../../BenchFrame';
import AgentDock, { type DockEvent } from '../../AgentDock';
import Explorer, { type ExplorerSection, type ExplorerViewDef } from '../../engineering/Explorer';
import { PhotoRef, RichBlocks } from '../../richText';
import LiveField from './field/LiveField';
import ReviewFace, { type ReviewFocus } from './review/ReviewFace';
import ChatPhotos from './review/ChatPhotos';
import type { BenchProps } from '../../WorkbenchStudio';
import type { Basemap, LngLat, PendingChange, PlanPitfall, PlanUsage, Profile, Stop, StopCategory, StopDetox, StopLogistics, StopPlanB, Viewport, WeatherSuggestion, WeatherView } from '../../../../../packages/contracts/src/explore';
import type { KernelCommand } from '../../../../../packages/contracts/src/asset';
import { ExploreError, type ChatItem, type ExploreAdapter, type ExploreViewing, type MapConfig, type Place, type ProbeOverlay } from './adapter';
import { api, currentAccountId } from '../../../../data/research-live';
import type {
  ApplyDelegationResult,
  DelegationLane,
  ExploreSupplementDimension,
  ExploreSwarmBrief,
  ExploreSwarmMode,
} from '../../../../data/delegation-live';
import { planHasLocation, useExplore } from './state';
import { buildViewing, viewingKind, viewingLabel } from './viewing';
import LiveMap from './LiveMap';
import LiveDayLine from './LiveDayLine';
import { StopAside, StopCard, StopDetail, KIND_TEXT, RefTile, type SceneApi } from './StopPanel';
import { DetoxCard, inferStopCategory, STOP_CATEGORY_MAP, StopCategoryIcon } from './stopMeta';
import BookView from './BookView';
import ProfilesPanel from './ProfilesPanel';
import PlacesPanel from './PlacesPanel';
import { renderSnapshot, neededKeys } from './snapshots';
import { center, stopLabels } from './overlays';
import { dateToLocal, dayLight, hm, horizonAt } from './sunlive';
import '../../engineering/dev.css';
import '../explore.css';
import './live.css';

// 探索台真实模式（design/prd/06-explore.md、07-explore-contract.md）。
// 计划面：真实地图 + 时间线 + 计划书；机位面：停留点详情与白模；现场：离线可用；回顾：照片、对时、对照、游记（第二版）。
// 地图、对话候选卡、时间线读同一份计划；页面点击即授权，Agent 改已确认内容走审批卡。

type Face = 'plan' | 'spot' | 'field' | 'review';
const VIEWS: ExplorerViewDef[] = [
  { id: 'plan', label: '计划与停留点', icon: <svg viewBox="0 0 24 24"><path d="M12 21s-6-6.5-6-11a6 6 0 0 1 12 0c0 4.5-6 11-6 11z" /><circle cx="12" cy="10" r="2" /></svg> },
  { id: 'profiles', label: '资料', icon: <svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="3.5" /><path d="M5 20c1-4 4-6 7-6s6 2 7 6" /></svg> },
];
const browserTz = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const FIELD: Record<string, string> = { name: '名称', kind: '类型', category: '分类', geometry: '位置', day: '日期', window: '时段', reason: '理由', facing: '朝向', focal: '焦段', detail: '细节/验毒', refs: '参考', subjectPoint: '模特站位', cameraHeightM: '相机离地高度', subjectHeightM: '模特受光高度', areaRef: '片区参考点' };

/** 交给群研（Swarm v2 声明式自主契约，支持 discovery / audit / supplement）。只有真实模式才传。 */
export type DelegateFn = (
  question: string,
  background: string,
  opts?: {
    expected?: string;
    constraints?: string;
    exploreMode?: ExploreSwarmMode;
    stopIds?: string[];
    missingDimensions?: ExploreSupplementDimension[];
    weatherFallback?: boolean;
  },
) => Promise<{ delegationId?: string; researchDossierId: string; href: string }>;
export type DelegationSwarmStats = {
  state: string;
  phase?: string;
  round: number;
  membersCount: number;
  claimsCount: number;
  evidenceCount: number;
  reportState?: string;
};
export type DelegationSummary = {
  id: string;
  state: 'awaiting_confirm' | 'running' | 'done';
  swarmState?: string | null;
  swarm?: DelegationSwarmStats | null;
  driverVersion?: number;
  contractMode?: ExploreSwarmMode | null;
  hasContractResult?: boolean;
  archiveState?: 'pending' | 'published' | 'failed';
  lanes?: DelegationLane[];
  targetsExamined?: number;
  targetsMet?: number;
  targetsTotal?: number;
  researchDossierId: string | null;
  runId: string | null;
  resultVersion: number;
  adopted: boolean;
  request: { question?: string; background?: string | null; expected?: string | null; constraints?: string | null };
  claims?: { id: string; text: string; status: string }[];
  evidence?: { id: string; title: string; locator: string }[];
  brief?: ExploreSwarmBrief | null;
  hasTranscript?: boolean;
  createdAt: string;
};
export type DelegationApi = {
  list: () => Promise<DelegationSummary[]>;
  adopt: (id: string, resultVersion?: number) => Promise<{ state: string; adopted: boolean }>;
  finish?: (id: string) => Promise<{ ok: boolean }>;
  resume?: (id: string) => Promise<{ ok: boolean }>;
  brief?: (id: string, force?: boolean) => Promise<{ brief: ExploreSwarmBrief }>;
  applyToPlan?: (id: string, opts?: { replaceExisting?: boolean; forceBrief?: boolean }) => Promise<ApplyDelegationResult>;
  href: (researchDossierId: string) => string;
};

const SWARM_ACTIVE_STATES = new Set(['starting', 'clarifying', 'awaiting_confirm', 'running', 'waiting_user', 'near_limit', 'finishing', 'awaiting_review']);
const SWARM_TERMINAL_STATES = new Set(['done', 'partial', 'unresolved', 'failed', 'cancelled']);
const isDelegationActive = (item: DelegationSummary) => {
  const st = item.swarm?.state ?? item.swarmState ?? '';
  if (st) return SWARM_ACTIVE_STATES.has(st);
  return item.state === 'running';
};

const SWARM_SPOT_EXPECTED = '输出 4–5 个互补高出片机位：含精确地名与 WGS84 坐标、国内官方气象台（中央气象台/中国天气网）交叉核验、最佳光线与避风时段、适配手头焦段的参数与构图防穿帮要点、开放门票/三脚架/商拍限制（区分官方与经验，未查到直说），以及由 Evidence Pack 本地归档的同机位高清实拍参考图。';
const SWARM_MODE_LABEL: Record<ExploreSwarmMode, string> = {
  discovery: '找机位',
  audit: '逐点体检',
  supplement: '缺项补齐',
};
const SUPPLEMENT_DIM_OPTIONS: { id: ExploreSupplementDimension; label: string }[] = [
  { id: 'real_spot_photos', label: '补实拍图' },
  { id: 'spot_geo_coords', label: '纠偏坐标' },
  { id: 'light_and_facing', label: '补受光朝向' },
  { id: 'bad_weather_fallback', label: '补雨雪备选' },
  { id: 'rules_and_access', label: '查开放规则' },
];
const VERDICT_LABEL: Record<'ok' | 'adjust' | 'replace' | 'risk', string> = {
  ok: '通过',
  adjust: '需微调',
  replace: '建议替换',
  risk: '存在风险',
};

function formatV2LaneLine(item: DelegationSummary): string | null {
  if ((item.driverVersion ?? 0) < 2) return null;
  const lanes = item.lanes ?? [];
  const modeTag = item.contractMode ? SWARM_MODE_LABEL[item.contractMode] : 'v2';
  const metCount = lanes.filter(l => l.state === 'met').length;
  const workingCount = lanes.filter(l => l.state === 'working' || l.state === 'checking').length;
  const blockedCount = lanes.filter(l => l.state === 'blocked' || l.state === 'exhausted').length;
  const parts: string[] = [`v2·${modeTag}`];
  if (lanes.length > 0) {
    parts.push(`分路 ${metCount}/${lanes.length} 完成`);
    if (workingCount > 0) parts.push(`检索中 ${workingCount}`);
    if (blockedCount > 0) parts.push(`受阻 ${blockedCount}`);
  } else if (item.targetsTotal && item.targetsTotal > 0) {
    parts.push(`目标 ${item.targetsMet ?? 0}/${item.targetsTotal} 达标`);
  } else {
    parts.push(item.archiveState === 'published' ? '证据包已归档' : '自主分路规划中');
  }
  const round = item.swarm?.round ?? 0;
  if (round > 0) parts.push(`第 ${round} 轮`);
  if (item.archiveState === 'published') parts.push('本地证据包就绪');
  else if (item.swarm?.evidenceCount) parts.push(`证据 ${item.swarm.evidenceCount}`);
  return parts.join(' · ');
}

export default function LiveExplore({ file, reduced, chrome, dossier, adapter, onDelegate, delegationApi }: BenchProps & { adapter: ExploreAdapter; onDelegate?: DelegateFn; delegationApi?: DelegationApi }) {
  const [deleg, setDeleg] = useState<{
    mode: ExploreSwarmMode;
    q: string;
    bg: string;
    expected: string;
    stopIds: string[];
    missingDimensions: ExploreSupplementDimension[];
    weatherFallback?: boolean;
    busy?: boolean;
    done?: string;
    err?: string;
  } | null>(null);
  const [briefModal, setBriefModal] = useState<{
    item: DelegationSummary;
    brief: ExploreSwarmBrief | null;
    loading?: boolean;
    applying?: 'replace' | 'append' | null;
    err?: string;
  } | null>(null);
  const [delegations, setDelegations] = useState<DelegationSummary[]>([]);
  const [delegLoading, setDelegLoading] = useState(false);
  const [adoptingId, setAdoptingId] = useState<string | null>(null);
  const [finishingId, setFinishingId] = useState<string | null>(null);
  const dismissKey = dossier?.id ? `reinlab:explore:dismissed-delegs:${dossier.id}` : null;
  const [dismissedDelegs, setDismissedDelegs] = useState<Set<string>>(() => {
    if (!dismissKey) return new Set();
    try { return new Set(JSON.parse(localStorage.getItem(dismissKey) || '[]')); } catch { return new Set(); }
  });
  const dismissDelegIds = (ids: string[]) => {
    setDismissedDelegs(prev => {
      const next = new Set(prev);
      for (const id of ids) next.add(id);
      if (dismissKey) { try { localStorage.setItem(dismissKey, JSON.stringify([...next])); } catch {} }
      return next;
    });
  };
  const delegInFlight = useRef(false);
  const delegMounted = useRef(true);
  useEffect(() => { delegMounted.current = true; return () => { delegMounted.current = false; }; }, []);
  const refreshDelegations = (silent = false) => {
    if (!delegationApi || delegInFlight.current) return Promise.resolve();
    delegInFlight.current = true;
    if (!silent) setDelegLoading(true);
    return delegationApi.list()
      .then(list => { if (delegMounted.current) setDelegations(list); }, () => {})
      .finally(() => {
        delegInFlight.current = false;
        if (!silent && delegMounted.current) setDelegLoading(false);
      });
  };
  useEffect(() => {
    if (!delegationApi) return;
    void refreshDelegations();
    const onFocus = () => { if (!document.hidden) void refreshDelegations(true); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [delegationApi]); // eslint-disable-line react-hooks/exhaustive-deps
  // 活跃群研实时同步：v2 运行直连 SSE 事件流（收到分路/交付变化立即刷新），辅以 8 秒轻轮询兜底。
  const hasActiveDelegation = delegations.some(isDelegationActive);
  const activeV2RunIds = useMemo(
    () =>
      delegations
        .filter(d => (d.driverVersion ?? 0) >= 2 && d.runId && isDelegationActive(d))
        .map(d => d.runId!)
        .slice(0, 2)
        .join(','),
    [delegations],
  );
  useEffect(() => {
    if (!delegationApi || !activeV2RunIds || typeof EventSource === 'undefined') return;
    const sources: EventSource[] = [];
    let debounce = 0;
    const trigger = () => {
      if (debounce) return;
      debounce = window.setTimeout(() => {
        debounce = 0;
        if (!document.hidden) void refreshDelegations(true);
      }, 900);
    };
    for (const runId of activeV2RunIds.split(',').filter(Boolean)) {
      const es = new EventSource(`/backend/v1/swarm/runs/${encodeURIComponent(runId)}/stream`);
      es.onmessage = () => trigger();
      sources.push(es);
    }
    return () => {
      if (debounce) window.clearTimeout(debounce);
      for (const es of sources) es.close();
    };
  }, [delegationApi, activeV2RunIds]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!delegationApi || !hasActiveDelegation) return;
    let dead = false;
    let timer = 0;
    const loop = () => {
      timer = window.setTimeout(() => {
        if (dead) return;
        const done = () => { if (!dead) loop(); };
        if (document.hidden) { done(); return; }
        void refreshDelegations(true).finally(done);
      }, 8000);
    };
    loop();
    return () => { dead = true; window.clearTimeout(timer); };
  }, [delegationApi, hasActiveDelegation]); // eslint-disable-line react-hooks/exhaustive-deps
  const x = useExplore(adapter);
  const [face, setFace] = useState<Face>('plan');
  const [reviewFocus, setReviewFocus] = useState<ReviewFocus>(null);
  const sceneSubs = useRef(new Set<(stopId: string) => void>());
  // 游记 / 对话里的照片引用 ![说明](photo:<id>) → 这份档案的预览图
  const photoSrc = useMemo(() => (id: string) => adapter.review.media(`/v1/explore/plans/${encodeURIComponent(dossier?.id ?? '')}/photos/${encodeURIComponent(id)}/preview`), [adapter, dossier?.id]);
  const openReview = (part: NonNullable<ReviewFocus>['part'], photoIds?: string[]) => { setFace('review'); setReviewFocus(f => ({ part, photoIds, n: (f?.n ?? 0) + 1 })); };
  const [view, setView] = useState<'map' | 'doc'>('map');
  const [variant, setVariant] = useState<'brief' | 'full'>('brief');
  const [sel, setSel] = useState<string | null>(null);
  const [dayIdx, setDayIdx] = useState(0);
  const [t, setT] = useState(12 * 60);
  const [basemap, setBasemap] = useState<Basemap>('vector');
  const [following, setFollowing] = useState(true);
  const [cfg, setCfg] = useState<MapConfig | null>(null);
  const [cfgErr, setCfgErr] = useState<string | null>(null);
  const [weather, setWeather] = useState<WeatherView | null>(null);
  const [sugs, setSugs] = useState<WeatherSuggestion[]>([]);
  const [pitfalls, setPitfalls] = useState<PlanPitfall[]>([]);
  const pitfallFoldKey = dossier?.id ? `reinlab:explore:pitfalls-folded:${dossier.id}` : null;
  const [pitfallsFolded, setPitfallsFolded] = useState<boolean>(() => {
    if (!pitfallFoldKey) return false;
    try { return localStorage.getItem(pitfallFoldKey) === '1'; } catch { return false; }
  });
  const togglePitfallsFolded = () => {
    setPitfallsFolded(prev => {
      const next = !prev;
      if (pitfallFoldKey) { try { localStorage.setItem(pitfallFoldKey, next ? '1' : '0'); } catch {} }
      return next;
    });
  };
  const loadPitfalls = () => {
    if (!adapter.pitfalls) return;
    void adapter.pitfalls().then(r => setPitfalls(r.items ?? []), () => {});
  };
  useEffect(() => {
    if (!x.snap?.plan) return;
    loadPitfalls();
  }, [x.snap?.plan?.revision, weather?.fetchedAt]); // eslint-disable-line react-hooks/exhaustive-deps
  const swapPlanB = async (stopId: string, trigger: 'closed' | 'rain' | 'crowd' | 'manual', candidateId?: string) => {
    if (!adapter.swapPlanB) { setErr('当前模式暂不支持一键替换 Plan B。'); return; }
    setErr(null);
    const res = await adapter.swapPlanB({
      stopId,
      trigger,
      ...(candidateId ? { candidateId } : {}),
      ...(x.snap?.plan ? { baseRevision: x.snap.plan.revision } : {}),
    });
    setPitfalls(res.pitfalls ?? []);
    await x.reload();
    x.setNotice(`已一键替换为已验毒 Plan B「${res.selected.name}」，并自动重算路线与耗时`);
  };
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [usage, setUsage] = useState<PlanUsage | null>(null);
  const [showUsage, setShowUsage] = useState(false);
  const [chat, setChat] = useState<ChatItem[]>([]);
  const [busy, setBusy] = useState(false);
  // 忙时的一行状态：正在调哪个工具 / 想了多久（每秒更新）
  const [busySince, setBusySince] = useState<number | null>(null);
  const [, tick] = useState(0);
  useEffect(() => { setBusySince(b => busy ? (b ?? Date.now()) : null); }, [busy]);
  useEffect(() => { if (!busySince) return; const t = window.setInterval(() => tick(n => n + 1), 1000); return () => window.clearInterval(t); }, [busySince]);
  const [attach, setAttach] = useState<{ id: string; src: string }[]>([]);
  const [pop, setPop] = useState<{ at: LngLat; x: number; y: number; place?: { name: string; address?: string; source?: string } } | null>(null);
  const [probe, setProbe] = useState<ProbeOverlay | null>(null);
  const [rehearsing, setRehearsing] = useState(false);
  const prevDockBeforeRehearse = useRef<boolean | null>(null);
  useEffect(() => { if (face !== 'plan' || view !== 'map') setRehearsing(false); setShowUsage(false); }, [face, view]);
  useEffect(() => {
    if (rehearsing) {
      if (prevDockBeforeRehearse.current === null) prevDockBeforeRehearse.current = dockOpen;
      if (dockOpen) setDockOpen(false);
    } else if (prevDockBeforeRehearse.current !== null) {
      setDockOpen(prevDockBeforeRehearse.current);
      prevDockBeforeRehearse.current = null;
    }
  }, [rehearsing]); // eslint-disable-line react-hooks/exhaustive-deps
  const [popNote, setPopNote] = useState<{ open: boolean; text: string }>({ open: false, text: '' });
  const [dockOpen, setDockOpen] = useState(true);
  const [ctxMuted, setCtxMuted] = useState(false);
  const [mapViewport, setMapViewport] = useState<Viewport | null>(null);
  const [commands, setCommands] = useState<KernelCommand[]>([]);
  // 冷启动起手条：目的地 / 日期 / 参考图 / 一键交给旅拍搭档
  const [onboardOff, setOnboardOff] = useState(false);
  const [onboardQ, setOnboardQ] = useState('');
  const [onboardFound, setOnboardFound] = useState<Place[] | null>(null);
  const [onboardDay, setOnboardDay] = useState('');
  const onboardFile = useRef<HTMLInputElement>(null);
  const [pdf, setPdf] = useState<{ variant: 'brief' | 'full'; state: 'working' | 'done' | 'failed'; text: string } | null>(null);
  const [tzAsk, setTzAsk] = useState<string | null>(null);
  const [xpOpen, setXpOpen] = useState(true), [xpView, setXpView] = useState('plan');
  const [err, setErr] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [found, setFound] = useState<Place[] | null>(null);
  const [focus, setFocus] = useState<{ at: LngLat; n: number; place?: { name: string; address?: string; source?: string } } | null>(null);
  const lastView = useRef<Viewport | null>(null);
  // 对话里的审批卡：还在待批的才显示按钮；处理过的按本页记下的结果显示（重开页面时统一算已处理）
  const [openApprovals, setOpenApprovals] = useState<Set<string> | null>(null);
  const [decided, setDecided] = useState<Record<string, 'approved' | 'rejected'>>({});
  // 助手在问你（clarify 提问）：显示在对话里，你的下一句就是回答
  const [question, setQuestion] = useState<{ id: string; text: string } | null>(null);
  const plan = x.snap?.plan;
  const tz = plan?.destination?.timezone ?? browserTz();
  const day = plan?.days[dayIdx] ?? plan?.days[0] ?? new Date().toISOString().slice(0, 10);
  const stop = plan?.stops.find(s => s.id === sel);

  // 「我正在看」：随这一句发给内核；输入框上方也显示同一行，可单独关掉。
  const viewing = useMemo<ExploreViewing>(() => buildViewing({
    face, view, stop, day, minutes: t, viewport: mapViewport, dossierId: dossier?.id,
  }), [face, view, stop?.id, stop?.name, day, t, mapViewport, dossier?.id]);
  const viewingRef = useRef(viewing); viewingRef.current = viewing;
  const ctxMutedRef = useRef(ctxMuted); ctxMutedRef.current = ctxMuted;

  // 初始化：地图配置、资料、建议；天气只在有计划内容时才取（空计划会 409）
  useEffect(() => { adapter.mapConfig().then(setCfg, e => setCfgErr(e instanceof Error ? e.message : '地图配置读取失败')); }, [adapter]);
  const loadWeather = () => adapter.weather().then(setWeather, () => setWeather(w => w ?? { state: 'failed', byStop: [], destination: null, fetchedAt: null, source: { name: '—' }, nextCheckAt: null }));
  useEffect(() => { adapter.profiles().then(setProfiles, () => {}); adapter.suggestions().then(setSugs, () => {}); }, [adapter]);
  const planReady = planHasLocation(plan);
  useEffect(() => {
    if (!planReady) { setWeather(null); return; }
    void loadWeather();
  }, [adapter, planReady]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (!adapter.commands) return; adapter.commands().then(setCommands, () => setCommands([])); }, [adapter]);
  const seeded = useRef(false);
  // 上次存的底图是卫星、但这一版没有卫星：退回矢量
  useEffect(() => { if (x.snap && cfg && !seeded.current) { seeded.current = true; setBasemap(x.snap.basemap === 'satellite' && !cfg.satellite ? 'vector' : x.snap.basemap); } }, [x.snap, cfg]);
  // 选中停留点时把播放头移到它的时段中间
  useEffect(() => { if (stop?.window) setT(Math.round((dateToLocal(stop.window.start, day, tz) + dateToLocal(stop.window.end, day, tz)) / 2)); }, [sel]); // eslint-disable-line react-hooks/exhaustive-deps
  // 已确认停留点变了，天气也要按新位置重取
  // 目的地、日期、停留点（含候选）变了都重取：一开始没目的地时取到的是失败
  const stopKey = `${plan?.state}|${plan?.destination?.name ?? ''}|${plan?.days.join() ?? ''}|${plan?.stops.map(s => s.id + s.state + s.day).join() ?? ''}`;
  // 防抖：助手连着写停留点时只在停下来后取一次（频繁取会和服务端写快照撞锁）
  useEffect(() => { if (!planReady) { setWeather(null); return; } const t = window.setTimeout(() => void loadWeather(), 1500); return () => window.clearTimeout(t); }, [stopKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // 天气 / 计划书 / 快照请求事件
  const handled = useRef(0);
  useEffect(() => {
    for (const ev of x.events.slice(handled.current)) {
      if (ev.type === 'explore.weather') { void loadWeather(); adapter.suggestions().then(setSugs, () => {}); }
      if (ev.type === 'explore.book') setPdf(p => ({ variant: p?.variant ?? 'brief', state: ev.state, text: ev.state === 'done' ? '已生成，在档案菜单「成果」里打开' : `没生成：${ev.message ?? '原因未知'}` }));
      if (ev.type === 'explore.light') void x.reload();   // light2 是服务端异步算的：算完再取计划
      if (ev.type === 'explore.refs') void x.reload();    // 参考图新增或绑到停留点后立刻刷新计划与图库
      if (ev.type === 'explore.scene') sceneSubs.current.forEach(f => f(ev.stopId));
      if (ev.type === 'explore.snapshots_needed' && cfg && x.snap && ev.revision === x.snap.plan.revision) void uploadSnapshots(ev.keys, ev.revision);
      if (ev.type === 'explore.probe') {
        setProbe(prev => {
          const base: ProbeOverlay = prev && prev.runId === ev.runId
            ? prev
            : { runId: ev.runId, places: [], route: null };
          if (ev.phase === 'status') {
            return {
              ...base,
              statusHead: ev.label ?? base.statusHead,
              lastLabel: ev.detail ?? ev.label ?? base.lastLabel,
            };
          }
          if (ev.phase === 'place' && ev.place) {
            const pt = ev.place;
            const dup = base.places.some(old => Math.hypot(old.at[0] - pt.at[0], old.at[1] - pt.at[1]) < 0.0004);
            const places = dup ? base.places : [...base.places, { ...pt, addedAt: Date.now() }];
            return { ...base, places, lastLabel: `定位机位：${pt.name}` };
          }
          if (ev.phase === 'route' && ev.points && ev.legs) {
            return {
              ...base,
              route: {
                mode: ev.mode ?? 'auto',
                points: ev.points,
                legs: ev.legs,
                totalDistanceM: ev.totalDistanceM ?? 0,
                totalDurationMin: ev.totalDurationMin ?? 0,
                startedAt: Date.now(),
              },
              lastLabel: `高德实测 ${ev.points.length} 点 · ${((ev.totalDistanceM ?? 0) / 1000).toFixed(1)} km / ${ev.totalDurationMin ?? 0} 分钟`,
            };
          }
          return base;
        });
      }
    }
    handled.current = x.events.length;
  }, [x.events]); // eslint-disable-line react-hooks/exhaustive-deps

  // 哪些审批还在待批：对话变化、计划修订变化时刷新
  const chatLen = chat.length;
  useEffect(() => {
    if (adapter.kind !== 'live') return;
    void api('/v1/approvals?state=pending').then((r: { items?: { id: string; kind?: string; title?: string; source?: { dossierId?: string } }[] }) => {
      const items = r.items ?? [];
      setOpenApprovals(new Set(items.map(i => i.id)));
      const q = items.find(i => i.kind === 'question' && i.source?.dossierId === dossier?.id);
      setQuestion(q ? { id: q.id, text: String(q.title ?? '') } : null);
    }, () => {});
    // 重开页面时本页记录是空的：被驳回的照实标「没有执行」
    void api('/v1/approvals?state=rejected').then((r: { items?: { id: string }[] }) => setDecided(d => ({ ...Object.fromEntries((r.items ?? []).map(i => [i.id, 'rejected' as const])), ...d })), () => {});
  }, [chatLen, busy, x.snap?.plan.revision, adapter.kind]); // eslint-disable-line react-hooks/exhaustive-deps
  // 对话
  const session = useMemo(() => adapter.chat((items, b) => { setChat([...items]); setBusy(b); }), [adapter]);
  useEffect(() => { void session.load().catch(() => {}); return () => session.stop(); }, [session]);
  const send = (text: string) => {
    setErr(null);
    // 有待回答的提问：这句话就是回答，回答后这一轮接着跑
    if (question) {
      const q = question; setQuestion(null); setBusy(true);
      void api(`/v1/kernel/approvals/${q.id}/answer`, { text }).then(() => session.load(), e => { setBusy(false); setErr(e instanceof Error ? e.message : '回答没有发出去'); setQuestion(q); });
      return;
    }
    const refIds = attach.map(a => a.id); setAttach([]);
    void session.send(text, refIds, ctxMutedRef.current ? undefined : viewingRef.current).catch(e => { setBusy(false); setErr(e instanceof Error ? e.message : '没有发出去'); });
  };
  /** 从回顾 / 命令里发起：收起时先展开 Dock，让用户看到助手执行。 */
  const ask = (text: string) => { setDockOpen(true); send(text); };
  const runCommand = (cmd: KernelCommand) => {
    setErr(null);
    const noDest = !plan?.destination;
    if (cmd.id === 'explore:weather') {
      if (noDest) { setErr('先定目的地，才能查天气。'); return; }
      void loadWeather(); adapter.suggestions().then(setSugs, () => {});
    } else if (cmd.id === 'explore:book-brief' || cmd.id === 'explore:book-full') {
      if (!plan?.stops.length) { setErr('先在地图上加一个停留点，再生成计划书。'); return; }
      const v = cmd.id === 'explore:book-brief' ? 'brief' : 'full';
      setView('doc'); setVariant(v); void makePdf(v);
    } else if (cmd.id === 'explore:light') {
      if (!stop) { setErr('先在计划或时间线上选一个停留点，再重算受光。'); return; }
      void adapter.recomputeLight(stop.id).then(() => x.reload(), e => setErr(e instanceof Error ? e.message : '重算失败'));
    } else if (cmd.id === 'explore:confirm') {
      if (plan?.state !== 'draft') { setErr('这份计划已经确认过了。'); return; }
      void confirmAll();
    } else if (cmd.id === 'explore:swarm') {
      if (!onDelegate) { setErr('当前演示模式暂不支持交给群研。'); return; }
      openSwarmModal();
    } else if (cmd.id === 'explore:pick') { setFace('review'); ask('请帮我挑一下这次上传的照片，按机位推荐几张并说明理由。'); }
    else if (cmd.id === 'explore:compare') { setFace('review'); ask('请生成本次拍摄的「计划 vs 实际」对照，看哪些点拍了、时间与光线和原计划有什么偏差。'); }
    else if (cmd.id === 'explore:travelogue') { setFace('review'); ask('请根据现场记录和照片帮我写一篇这次旅拍的游记。'); }
    else if (cmd.id === 'explore:experience') { setFace('review'); ask('请从这次照片和现场记录里总结可复用的地点经验或模特配合经验，整理好供我确认存进资料。'); }
  };

  // 参考图：粘贴 / 拖进对话区就上传，随下一句发出
  const addFiles = async (files: FileList | File[]) => {
    for (const f of Array.from(files).filter(f => f.type.startsWith('image/'))) {
      try { const r = await adapter.uploadRef(f, 'style'); setAttach(a => [...a, { id: r.id, src: r.image?.src ?? URL.createObjectURL(f) }]); void x.reload(); }
      catch (e) { setErr(e instanceof Error ? e.message : '图片没传上去'); }
    }
  };

  // 收起 / 展开 Dock 或切回 01 计划保活面：等布局就位后让 MapLibre 重算尺寸。
  useEffect(() => {
    const soon = window.setTimeout(() => window.dispatchEvent(new Event('resize')), 60);
    const settled = window.setTimeout(() => window.dispatchEvent(new Event('resize')), 380);
    return () => { window.clearTimeout(soon); window.clearTimeout(settled); };
  }, [dockOpen, face]);
  // 起手条：有计划停留点后自动收起；日期默认计划里的第一天 / 今天。
  useEffect(() => { if (plan && plan.stops.length > 0) setOnboardOff(true); }, [plan?.stops.length]);
  useEffect(() => { setOnboardDay(plan?.days[0] ?? new Date().toISOString().slice(0, 10)); }, [plan?.days[0]]);
  useEffect(() => { if (!onboardQ.trim()) { setOnboardFound(null); return; } const t = window.setTimeout(() => {
    void adapter.places(onboardQ.trim(), plan?.destination?.center ?? lastView.current?.center ?? undefined).then(setOnboardFound, () => setOnboardFound([]));
  }, 350); return () => window.clearTimeout(t); }, [onboardQ]); // eslint-disable-line react-hooks/exhaustive-deps

  // 地点搜索：带上地图中心（服务端要按附近找；国内走高德）
  const search = async () => {
    if (!q.trim()) return;
    const near = lastView.current?.center ?? plan?.destination?.center;
    setPop(null);
    try { setFound(await adapter.places(q.trim(), near)); }
    catch (e) { setFound(null); setErr(e instanceof Error ? e.message : '没搜到'); }
  };
  // —— 页面动作（点击即授权）——
  const sceneApiFor = (st: Stop): SceneApi => ({
    scene: (id, refresh) => adapter.scene(id, refresh),
    ...(adapter.setBuildingHeight
      ? { setBuildingHeight: (id, buildingId, input) => adapter.setBuildingHeight!(id, buildingId, input) }
      : {}),
    recompute: id => adapter.recomputeLight(id),
    onScene: f => { sceneSubs.current.add(f); return () => { sceneSubs.current.delete(f); }; },
    patch: p => void x.run([{ op: 'stop.update', id: st.id, patch: p }], sn => sn.plan.stops.some(s2 => s2.id === st.id)),
  });
  const keep = (id: string) => void x.run([{ op: 'stop.confirm', ids: [id] }], s => s.plan.stops.some(st => st.id === id && st.state === 'candidate'));
  const drop = (id: string) => void x.run([{ op: 'stop.remove', id }], s => s.plan.stops.some(st => st.id === id));
  const removeRef = (id: string) => {
    void adapter.removeRef(id).then(() => { x.setNotice('已删除参考图'); void x.reload(); }, e => setErr(e instanceof Error ? e.message : '没能删除参考图'));
  };
  // 地图弹窗直操作：设为目的地 / 加候选停留点 / 内联笔记
  const popDestination = () => {
    if (!pop) return;
    const name = pop.place?.name ?? '自选地点';
    void x.run([{ op: 'plan.set', patch: { destination: { name, center: pop.at, timezone: tz } } }]);
    setPop(null); x.setNotice(`已把「${name}」设为目的地`);
  };
  const popStop = () => {
    if (!pop) return;
    const name = pop.place?.name ?? '地图选点';
    void x.run([{ op: 'stop.add', stop: { name, kind: 'spot', geometry: { type: 'Point', coordinates: pop.at }, day, window: null, reason: pop.place?.address || '从地图加入', refs: [] } }]);
    setPop(null); x.setNotice(`已把「${name}」加入候选停留点`);
  };
  const popNoteSave = () => {
    if (!pop || !popNote.text.trim()) return;
    const text = popNote.text.trim();
    void x.run([{ op: 'canvas.add', object: { kind: 'note', geometry: { type: 'Point', coordinates: pop.at }, text } }]);
    setPopNote({ open: false, text: '' });
    x.setNotice(`已贴上地图笔记「${text.slice(0, 20)}」`);
  };
  const confirmAll = async () => {
    const cur = await adapter.timezone().catch(() => null);
    if (!cur) { setTzAsk(browserTz()); return; }
    void x.run([{ op: 'plan.confirm' }], s => s.plan.state === 'draft');
  };
  const decide = async (approvalId: string, approve: boolean) => {
    try { await adapter.decide(approvalId, approve); setDecided(d => ({ ...d, [approvalId]: approve ? 'approved' : 'rejected' })); window.dispatchEvent(new Event('reinlab:inbox-refresh')); await x.reload(); adapter.suggestions().then(setSugs, () => {}); }
    catch (e) { setErr(e instanceof Error ? e.message : '没有成功'); }
  };

  // 计划书 PDF：先补齐本修订缺的快照，再生成
  async function uploadSnapshots(keys: string[], revision: number) {
    if (!cfg || !x.snap) return;
    const LIMIT = 3.9 * 1024 * 1024;   // 服务端上限 4 MB，留点余量
    for (const k of keys) {
      let png = await renderSnapshot(cfg, x.snap.plan, k);
      if (png.size > LIMIT) png = await renderSnapshot(cfg, x.snap.plan, k, 1.4);
      if (png.size > LIMIT) png = await renderSnapshot(cfg, x.snap.plan, k, 1);
      await adapter.uploadSnapshot(k, revision, png, cfg.vector.attribution);
    }
  }
  const makePdf = async (v: 'brief' | 'full') => {
    if (!plan || !cfg) return;
    setPdf({ variant: v, state: 'working', text: '正在准备地图…' });
    try {
      try { await adapter.book(v, plan.revision); }
      catch (e) {
        if (!(e instanceof ExploreError && e.code === 'NEEDS_MAP_SNAPSHOTS')) throw e;
        const keys = ((e.detail as { keys?: string[] })?.keys) ?? neededKeys(plan, v);
        await uploadSnapshots(keys, plan.revision);
        await adapter.book(v, plan.revision);
      }
      setPdf({ variant: v, state: 'working', text: '正在生成 PDF…' });
    } catch (e) { setPdf({ variant: v, state: 'failed', text: e instanceof Error ? e.message : '没生成' }); }
  };

  const lastUser = [...chat].reverse().find((c): c is Extract<ChatItem, { kind: 'user' }> => c.kind === 'user')?.text;
  // —— 对话 + 操作记录：按出现先后排在一起 ——
  const order = useRef(new Map<string, number>()), seq = useRef(0);
  const seen = (id: string) => { if (!order.current.has(id)) order.current.set(id, seq.current++); return order.current.get(id)!; };
  const approvalOf = (c: PendingChange): DockEvent => ({ id: `ap:${c.approvalId}`, kind: 'approval', action: '修改计划', title: c.summary, risk: 'write',
    state: decided[c.approvalId] ?? (openApprovals && !openApprovals.has(c.approvalId) ? 'approved' : 'pending'),
    effects: c.changes.map(ch => {
      const name = (ch as { stopName?: string }).stopName ?? plan?.stops.find(s => s.id === ch.stopId)?.name ?? (ch.after as Partial<Stop> | null)?.name ?? ch.stopId;
      if (ch.after === null) return `删除「${name}」`;
      if (ch.before === null) return `新增「${name}」`;
      // 只列真正变了的：状态从候选到已确认写成「确认」
      const keys = Object.keys(ch.after).filter(k => JSON.stringify((ch.before as Record<string, unknown>)[k]) !== JSON.stringify((ch.after as Record<string, unknown>)[k]));
      const parts = keys.map(k => k === 'state' ? ((ch.after as Partial<Stop>).state === 'confirmed' ? '确认' : '改为候选') : FIELD[k] ?? k);
      return parts.length ? `${parts.includes('确认') && parts.length === 1 ? '确认' : '改'}「${name}」${parts.length === 1 && parts[0] === '确认' ? '' : '：' + parts.join('、')}` : `「${name}」没有变化`;
    }),
    onApprove: () => void decide(c.approvalId, true), onReject: () => void decide(c.approvalId, false) });
  const events: DockEvent[] = useMemo(() => {
    if (!plan) return [];
    const out: [number, DockEvent][] = [];
    // 看片时每次看图都带照片 ID：一轮回答里只留最后一条照片条（通常是标记结果），不刷屏
    // 一轮里有多次"标记"（explore_photo_mark）时，合成一条照片条显示全部被标的照片
    const toolName = new Map(chat.filter((c): c is Extract<ChatItem, { kind: 'tool' }> => c.kind === 'tool' && !!c.name).map(c => [c.id, c.name]));
    const keepPhotos = new Set<string>(), merged = new Map<string, string[]>();
    let lastPh: string | null = null, marks: { id: string; ids: string[] }[] = [];
    const close = () => {
      if (marks.length > 1) { const last = marks[marks.length - 1].id; keepPhotos.add(last); merged.set(last, [...new Set(marks.flatMap(m => m.ids))]); }
      else if (lastPh) keepPhotos.add(lastPh);
      lastPh = null; marks = [];
    };
    for (const c of chat) {
      if (c.kind === 'user') close();
      else if (c.kind === 'photos') { lastPh = c.id; if (toolName.get(c.id.replace(/:ph$/, '')) === 'explore_photo_mark') marks.push({ id: c.id, ids: c.photoIds }); }
    }
    close();
    for (const c of chat) {
      const n = seen(`c:${c.id}`);
      if (c.kind === 'user') out.push([n, { id: c.id, kind: 'user', text: c.text, at: '' }]);
      else if (c.kind === 'agent') out.push([n, { id: c.id, kind: 'agent', text: <RichBlocks text={c.text} />, at: '' }]);
      else if (c.kind === 'note') out.push([n, { id: c.id, kind: 'note', text: c.text, at: '' }]);
      else if (c.kind === 'malformed') out.push([n, { id: c.id, kind: 'card', body: <div className="exl-malformed"><span>这一轮助手的工具参数没写对，什么都没改。</span>{lastUser && <button className="rh-btn" disabled={busy} onClick={() => send(lastUser)}>重试</button>}</div> }]);
      else if (c.kind === 'tool') { if (c.name) out.push([n, { id: c.id, kind: 'tool', action: c.name, label: c.label, state: c.state }]); }
      else if (c.kind === 'pending') out.push([n, approvalOf(c.change)]);
      else if (c.kind === 'photos') { if (keepPhotos.has(c.id)) out.push([n, { id: c.id, kind: 'card', body: <ChatPhotos api={adapter.review} ids={merged.get(c.id) ?? c.photoIds} onOpen={() => openReview('photos', merged.get(c.id) ?? c.photoIds)} /> }]); }
      else if (c.kind === 'review') out.push([n, { id: c.id, kind: 'card', body: <button className="rh-btn" onClick={() => openReview(c.part)}>{c.part === 'comparison' ? '打开「计划 vs 实际」' : '打开游记'} →</button> }]);
      else if (c.kind === 'experience') { const e = c.proposal;
        out.push([n, { id: `ap:${e.approvalId}`, kind: 'approval', action: e.target === 'place' ? '记成地点经验' : '记进模特资料', title: e.title, risk: 'write',
          state: decided[e.approvalId] ?? (openApprovals && !openApprovals.has(e.approvalId) ? 'approved' : 'pending'),
          effects: [e.text, `依据：${[e.evidence.photoIds?.length && `${e.evidence.photoIds.length} 张照片`, e.evidence.eventIds?.length && `${e.evidence.eventIds.length} 条现场记录`].filter(Boolean).join('、') || '这次回顾'}`, '确认后写进资料，下次规划时助手会读到；之后可以在资料里改或删'],
          onApprove: () => void decide(e.approvalId, true), onReject: () => void decide(e.approvalId, false) }]); }
      else if (c.kind === 'refs') out.push([n, { id: c.id, kind: 'card', body: <div className="exl-refs is-chat">{x.snap!.refs.filter(r => c.refIds.includes(r.id)).map(r => <RefTile key={r.id} r={r} />)}</div> }]);
      else if (c.kind === 'stops') out.push([n, { id: c.id, kind: 'card', body: <div className="exl-stops">{c.stopIds.map(id => plan.stops.find(s => s.id === id)).filter((s): s is Stop => !!s)
        .map(s => <StopCard key={s.id} plan={plan} stop={s} tz={tz} compact onKeep={() => keep(s.id)} onDrop={() => drop(s.id)} onOpen={() => { setSel(s.id); setFace('spot'); }} />)}
        {c.stopIds.every(id => !plan.stops.some(s => s.id === id)) && <small className="exl-unk">这些候选已经不在计划里了</small>}</div> }]);
    }
    for (const l of x.log) out.push([seen(`l:${l.id}`), { id: `l:${l.id}`, kind: 'note', text: `${l.actor === 'agent' ? '助手' : '你'} · ${l.text}`, at: '' }]);
    for (const p of x.pending) out.push([seen(`p:${p.approvalId}`), approvalOf(p)]);
    if (question) out.push([seen(`q:${question.id}`), { id: `q:${question.id}`, kind: 'agent', text: <><RichBlocks text={question.text} /><p className="exl-ask">↳ 直接在下面回复，这句就是回答</p></>, at: '' }]);
    const sorted = out.sort((a, b) => a[0] - b[0]).map(e => e[1]);
    if (question) sorted.push({ id: 'busy-status', kind: 'note', text: '等你回答上面的问题', at: '' });
    else if (busy && busySince) {
      const running = [...chat].reverse().find((c): c is Extract<ChatItem, { kind: 'tool' }> => c.kind === 'tool' && c.state === 'running' && !!c.name);
      const secs = Math.max(0, Math.round((Date.now() - busySince) / 1000));
      sorted.push({ id: 'busy-status', kind: 'note', text: running ? `正在调 ${running.label || running.name}… ${secs}s` : `正在想… ${secs}s`, at: '' });
    }
    return sorted;
  }, [chat, x.log, x.pending, plan, busy, busySince, decided, openApprovals, question, Math.floor(Date.now() / 1000)]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!x.snap || !plan) return <BenchFrame code="EXPL" section="006" file={file} reduced={reduced} chrome={chrome} face="plan" onFace={() => {}} faces={[{ id: 'plan', label: '计划', en: 'PLAN' }]} strip={<>读取中</>} status={<span>读取中</span>} shutterLines={() => ['> open plan', '> ready']}>
    <div className="de"><p>{x.error ?? '正在读取计划…'}</p>{x.error && <button className="rh-btn" onClick={() => void x.reload()}>重试</button>}</div>
  </BenchFrame>;

  const labels = stopLabels(plan);
  const confirmed = plan.stops.filter(s => s.state === 'confirmed').sort((a, b) => (a.window?.start ?? '~').localeCompare(b.window?.start ?? '~'));
  const candidates = plan.stops.filter(s => s.state === 'candidate');
  const at = stop ? center(stop) : plan.destination?.center;
  const dl = at ? dayLight(day, tz, at[0], at[1]) : null;
  const wxHours = weather ? (weather.byStop.length ? weather.byStop.flatMap(g => g.hours) : weather.destination?.hours ?? []) : [];
  const rainy = wxHours.filter(h => (h.precipProb ?? 0) >= 40 && h.at.slice(0, 10) === day);
  const hasPeople = plan.people.length > 0 || plan.kinds.includes('portrait');
  const pendingSug = sugs.filter(s => s.state === 'pending');
  const stateText = { draft: '草拟', ready: '待执行', finished: '已结束', cancelled: '已取消' }[plan.state];

  const buildSwarmContext = () => {
    const dest = plan?.destination?.name ?? '目的地待定';
    const daysText = plan?.days.length ? plan.days.join('、') : (onboardDay || '日期待定');
    const peopleText = plan?.people.length ? plan.people.map(p => p.data.name).join('、') : '未指定';
    const gearText = plan?.gear.length ? plan.gear.map(g => g.data.name).join('、') : '未指定';
    const stopsText = plan?.stops.length ? plan.stops.map(s => s.name).join('、') : '暂无';
    const feelText = plan?.feel ? [...plan.feel.observations, ...plan.feel.guesses].slice(0, 4).map(x => x.text).join('；') : '';
    return [
      `探索计划：《${dossier?.title ?? '探索计划'}》`,
      `目的地：${dest} · 拍摄日期：${daysText}`,
      `模特：${peopleText} · 器材：${gearText}`,
      `已有停留点：${stopsText}`,
      ...(feelText ? [`想要的感觉：${feelText}`] : []),
    ].join('\n');
  };

  const defaultQuestionForMode = (mode: ExploreSwarmMode, weatherFallback = false) => {
    const dest = plan?.destination?.name ?? '目的地';
    if (mode === 'audit') {
      return `请对「${dest}」当前计划里的停留点逐点做【评论区验毒体检 + 隐性坑审计】：翻小红书/大众点评/高德/B站评论，识别刷评水军与反话、抓近30/90天口碑拐点、列真实槽点Top3（附原帖）、给人话裁决与避雷省排队技巧，并核实周几闭馆/提前几天放票/排队安检耗时和就近已验毒室内 Plan B。`;
    }
    if (mode === 'supplement') {
      return `请针对「${dest}」当前计划中缺实拍图或待补齐的停留点，定点补齐同机位高清实拍图（本地 Evidence Pack 归档）、精确 WGS84 坐标与雨雪备选。`;
    }
    if (weatherFallback) {
      return `请为「${dest}」找 4 个适合大风或雨雪天的室内/半室内高出片备选机位，给出精确 WGS84 坐标、开放限制与同机位实拍参考图。`;
    }
    return plan?.destination
      ? `请深度调研「${dest}」适合近期人像与风景拍摄的 5 个高出片机位，给出精确 WGS84 坐标、最佳光线时段、国内官方气象核验、拍摄限制与同机位实拍参考图。`
      : '';
  };

  const defaultStopIdsForMode = (mode: ExploreSwarmMode): string[] => {
    const stops = plan?.stops ?? [];
    if (mode === 'audit') return stops.map(s => s.id);
    if (mode === 'supplement') {
      const missing = stops.filter(s => (s.refs?.length ?? 0) === 0 || !s.detail?.fallback || !s.detail?.rules?.length);
      return (missing.length ? missing : stops).slice(0, 6).map(s => s.id);
    }
    return [];
  };

  const openSwarmModal = (presetQ?: string, mode: ExploreSwarmMode = 'discovery') => {
    const safeMode: ExploreSwarmMode = (mode === 'audit' || mode === 'supplement') && !(plan?.stops.length) ? 'discovery' : mode;
    setDeleg({
      mode: safeMode,
      q: presetQ ?? defaultQuestionForMode(safeMode),
      bg: buildSwarmContext(),
      expected: SWARM_SPOT_EXPECTED,
      stopIds: defaultStopIdsForMode(safeMode),
      missingDimensions: ['real_spot_photos', 'spot_geo_coords'],
      weatherFallback: false,
    });
  };

  const openBriefModal = async (item: DelegationSummary, force = false) => {
    if (!delegationApi?.brief) return;
    if (item.brief && !force) {
      setBriefModal({ item, brief: item.brief, loading: false });
      return;
    }
    setBriefModal({ item, brief: item.brief ?? null, loading: true });
    try {
      const res = await delegationApi.brief(item.id, force);
      setBriefModal(cur => (cur && cur.item.id === item.id ? { ...cur, brief: res.brief, loading: false, err: undefined } : cur));
      void refreshDelegations(true);
    } catch (e) {
      setBriefModal(cur => (cur && cur.item.id === item.id ? { ...cur, loading: false, err: e instanceof Error ? e.message : '导演简报生成失败' } : cur));
    }
  };

  const applyDelegationToMap = async (item: DelegationSummary, replaceExisting = false) => {
    if (!delegationApi) return;
    setAdoptingId(item.id);
    setBriefModal(cur => (cur && cur.item.id === item.id ? { ...cur, applying: replaceExisting ? 'replace' : 'append', err: undefined } : cur));
    setErr(null);
    try {
      if (delegationApi.applyToPlan) {
        const res = await delegationApi.applyToPlan(item.id, { replaceExisting });
        await x.reload();
        setBriefModal(null);
        const updated = res.updatedSpots ?? 0;
        const fromPack = (item.driverVersion ?? 0) >= 2 ? '（本地证据包直写）' : '';
        const actionSummary =
          updated > 0
            ? `已更新 ${updated} 个机位补丁${res.addedSpots > 0 ? ` · 新增 ${res.addedSpots} 个候选备选` : ''}`
            : `已${replaceExisting ? '替换并落图' : '追加落图'} ${res.addedSpots} 个机位`;
        x.setNotice(
          `${actionSummary} · 写入 ${res.photosSaved} 张实拍参考图${fromPack}` +
          (res.sourceOnlyRefs > 0 ? `（另有 ${res.sourceOnlyRefs} 条仅来源链接）` : ''),
        );
        void refreshDelegations(true);
        return;
      }
      if (!item.adopted && item.resultVersion > 0) await delegationApi.adopt(item.id, item.resultVersion).catch(() => {});
      const claims = (item.claims ?? []).slice(0, 6).map((c, i) => `${i + 1}. ${c.text}`).join('\n');
      const sources = (item.evidence ?? []).slice(0, 4).map(e => `- ${e.title}${e.locator ? `（${e.locator}）` : ''}`).join('\n');
      const q = item.request?.question ?? '拍摄地点调研';
      ask(
        `我刚采纳了研究台群研关于「${q}」的调研结果，请结合当前计划和已选器材，用地点搜索核对坐标并把最值得拍的 3–5 个具体机位加入候选停留点（标明推荐时段与理由）：\n${claims || '（请参考该群研档案结论）'}${sources ? `\n参考来源：\n${sources}` : ''}`,
      );
      refreshDelegations();
    } catch (e) {
      const msg = e instanceof Error ? e.message : '没能把群研结果带回地图';
      setErr(msg);
      setBriefModal(cur => (cur && cur.item.id === item.id ? { ...cur, applying: null, err: msg } : cur));
    } finally {
      setAdoptingId(null);
    }
  };

  const finishSwarm = async (item: DelegationSummary) => {
    if (!delegationApi?.finish) return;
    setFinishingId(item.id);
    setErr(null);
    try {
      await delegationApi.finish(item.id);
      x.setNotice('已通知群研提前收尾并产出报告');
      refreshDelegations(true);
    } catch (e) {
      setErr(e instanceof Error ? e.message : '提前收尾请求未发出');
    } finally {
      setFinishingId(null);
    }
  };

  const swarmStateLabel = (item: DelegationSummary) => {
    const st = item.swarm?.state ?? item.swarmState ?? '';
    const claims = item.claims?.length ?? item.swarm?.claimsCount ?? 0;
    const isV2 = (item.driverVersion ?? 0) >= 2;
    if (item.adopted) return '已采纳';
    if (isV2 && item.hasContractResult && item.archiveState === 'published') return '交付就绪';
    if (st === 'failed' || st === 'cancelled') return '已中止';
    if (SWARM_TERMINAL_STATES.has(st)) {
      if (isV2) return item.hasContractResult ? '交付完成' : '已结束（无交付）';
      return claims > 0 ? '群研完成' : '已结束（无结论）';
    }
    if (st === 'awaiting_confirm') return isV2 ? '自主放行中…' : '自动放行中…';
    if (st === 'clarifying') return '立项规划中…';
    if (st === 'finishing' || st === 'awaiting_review') return '归档交付中…';
    if (st === 'running' || st === 'near_limit') {
      const r = item.swarm?.round ?? 0;
      return r > 0 ? `群研中 · 第 ${r} 轮` : '群研检索中…';
    }
    if (st === 'waiting_user' || st === 'paused') return (item.brief || item.hasTranscript) ? '已有成稿' : '待处理';
    if (claims > 0) return `已有 ${claims} 条结论`;
    return item.state === 'running' ? '启动中…' : '待确认';
  };

  const visibleDelegations = delegations.filter(d => !dismissedDelegs.has(d.id));
  const isStaleEmptyDeleg = (item: DelegationSummary) => {
    const hasClaims = (item.claims?.length ?? 0) > 0;
    const canBrief = Boolean(item.hasContractResult) || hasClaims || Boolean(item.brief) || Boolean(item.hasTranscript);
    return !isDelegationActive(item) && !canBrief && !item.adopted;
  };
  const staleDelegIds = visibleDelegations.filter(isStaleEmptyDeleg).map(d => d.id);
  const displayTitle = (() => {
    const raw = dossier?.title?.trim() ?? '';
    if (raw && !raw.startsWith('未命名')) return raw;
    const dest = plan.destination?.name?.trim();
    const firstDay = plan.days[0];
    if (dest) {
      const m = firstDay && /^\d{4}-(\d{2})-(\d{2})$/.exec(firstDay);
      return m ? `${dest} · ${Number(m[1])}月${Number(m[2])}日` : `${dest}探索`;
    }
    return raw || '探索计划';
  })();

  const sections: ExplorerSection[] = xpView === 'profiles' ? [
    { id: 'm', title: '模特', count: profiles.filter(p => p.type === 'model').length, body: <ProfilesPanel type="model" items={profiles.filter(p => p.type === 'model')} plan={plan} {...profileHandlers('people')} /> },
    { id: 'g', title: '器材', count: profiles.filter(p => p.type === 'gear').length, grow: true, body: <ProfilesPanel type="gear" items={profiles.filter(p => p.type === 'gear')} plan={plan} {...profileHandlers('gear')} /> },
    { id: 'pl', title: '地点经验', count: profiles.filter(p => p.type === 'place').length, body: <PlacesPanel items={profiles.filter((p): p is Extract<Profile, { type: 'place' }> => p.type === 'place')}
      onSave={async p => { await adapter.saveProfile(p); setProfiles(await adapter.profiles()); }} onDelete={async id => { await adapter.deleteProfile(id); setProfiles(await adapter.profiles()); }} /> },
  ] : [
    { id: 'stops', title: '停留点', count: plan.stops.length, grow: true, body: <div className="ex-list">
      {confirmed.map((s, idx) => {
        const cat = inferStopCategory(s);
        const risk = s.detail?.detox?.risk;
        return <button key={s.id} data-tour-action={`expl-stop-${idx}`} aria-current={s.id === sel || undefined} onClick={() => setSel(s.id)}>
          <em style={{ background: STOP_CATEGORY_MAP[cat].accent }}>{labels[s.id]}</em>
          <span>
            <b><StopCategoryIcon category={cat} size={12} /> {s.name}</b>
            <small>
              {STOP_CATEGORY_MAP[cat].label} · {s.window ? `${hm(dateToLocal(s.window.start, s.day, tz))}` : '时段未定'}
              {risk && risk !== 'unknown' ? ` · ${risk === 'green' ? '稳' : risk === 'yellow' ? '避坑' : '慎去'}` : ''}
            </small>
          </span>
        </button>;
      })}
      {candidates.length > 0 && <small className="exl-xp-sub">候选 · {candidates.length}</small>}
      {candidates.map(s => {
        const cat = inferStopCategory(s);
        return <button key={s.id} data-cand aria-current={s.id === sel || undefined} onClick={() => setSel(s.id)}>
          <em>{labels[s.id]}</em>
          <span>
            <b><StopCategoryIcon category={cat} size={12} /> {s.name}</b>
            <small>{STOP_CATEGORY_MAP[cat].label} · 候选</small>
          </span>
        </button>;
      })}
      {plan.stops.length === 0 && <p className="dm-empty">还没有停留点。在右边和助手说说想去哪逛、吃什么、什么时候去。</p>}
    </div> },
    ...(onDelegate && delegationApi ? [{ id: 'swarm', title: '群研调研', count: visibleDelegations.length, folded: !hasActiveDelegation, body: <div className="exl-swarm-box">
      <div className="exl-swarm-bar">
        <button type="button" className="rh-btn" onClick={() => openSwarmModal()}>＋ 发起群研</button>
        {staleDelegIds.length > 0 && <button type="button" className="dm-link" onClick={() => dismissDelegIds(staleDelegIds)}>清废记录 ({staleDelegIds.length})</button>}
        <button type="button" className="dm-link" disabled={delegLoading} onClick={() => refreshDelegations()}>{delegLoading ? '刷新中…' : hasActiveDelegation ? '实时同步中' : '刷新'}</button>
      </div>
      {visibleDelegations.length === 0
        ? <p className="dm-empty">支持 Swarm v2 自主契约：找机位、逐点体检或定点补图/纠偏，完成后直接从本地 Evidence Pack 落图，零二次抓网。</p>
        : <ul className="exl-swarm-list">{visibleDelegations.map(item => {
          const isV2 = (item.driverVersion ?? 0) >= 2;
          const hasClaims = (item.claims?.length ?? 0) > 0;
          const canBrief = isV2
            ? Boolean(item.hasContractResult || item.brief)
            : (hasClaims || Boolean(item.brief) || Boolean(item.hasTranscript));
          const active = isDelegationActive(item);
          const stale = isStaleEmptyDeleg(item);
          const sw = item.swarm;
          const laneLine = formatV2LaneLine(item);
          const isTargetPatchMode = item.contractMode === 'audit' || item.contractMode === 'supplement';
          return <li key={item.id} className="exl-swarm-item" data-state={item.adopted ? 'adopted' : canBrief ? 'ready' : active ? 'running' : 'idle'}>
            <header>
              <b>{item.request?.question ?? '群研调研'}</b>
              <em>{swarmStateLabel(item)}</em>
              {stale && <button type="button" className="exl-swarm-del" title="隐藏这条无效记录" aria-label="隐藏记录" onClick={() => dismissDelegIds([item.id])}>×</button>}
            </header>
            {laneLine
              ? <small className="exl-swarm-lanes" title={laneLine}>{laneLine}</small>
              : sw && <small className="exl-swarm-stats">
                  {active && sw.round > 0 ? `第 ${sw.round} 轮 · ` : ''}
                  队员 {sw.membersCount} · 结论 {sw.claimsCount} · 证据 {sw.evidenceCount}
                  {item.hasTranscript && !hasClaims ? ' · 含主控成稿' : ''}
                </small>}
            {hasClaims && !isV2 && <ul className="exl-swarm-claims">{item.claims!.slice(0, 3).map(c => <li key={c.id}>{c.text}</li>)}</ul>}
            <div className="exl-swarm-acts">
              {item.researchDossierId && <a className="dm-link" href={delegationApi.href(item.researchDossierId)} target="_blank" rel="noreferrer">去群研看 ↗</a>}
              {active && delegationApi.finish && (sw?.state === 'running' || sw?.state === 'near_limit') && <button type="button" className="rh-btn" disabled={finishingId === item.id} onClick={() => void finishSwarm(item)}>
                {finishingId === item.id ? '收尾中…' : '提前收尾'}
              </button>}
              {delegationApi.resume && sw?.state === 'paused' && <button type="button" className="rh-btn" disabled={finishingId === item.id} onClick={() => {
                setFinishingId(item.id); setErr(null);
                void delegationApi.resume!(item.id).then(() => { x.setNotice('已继续群研'); refreshDelegations(true); }, e => setErr(e instanceof Error ? e.message : '没能继续群研')).finally(() => setFinishingId(null));
              }}>继续群研</button>}
              {canBrief && delegationApi.brief && <button type="button" className="rh-btn" disabled={adoptingId === item.id} onClick={() => void openBriefModal(item)}>
                {isV2 ? '看交付简报' : item.brief ? '看导演简报' : '生成简报'}
              </button>}
              {canBrief && <button type="button" className="rh-btn is-solid" disabled={adoptingId === item.id} onClick={() => void applyDelegationToMap(item, !isTargetPatchMode && plan.stops.length > 0)}>
                {adoptingId === item.id
                  ? (isV2 ? '写入证据包中…' : '落图抓图中…')
                  : isTargetPatchMode
                    ? (item.contractMode === 'audit' ? '应用体检补丁' : '应用补齐补丁')
                    : (plan.stops.length > 0 ? '替换并落图' : '采纳并落图')}
              </button>}
            </div>
          </li>;
        })}</ul>}
    </div> }] : []),
    { id: 'feel', title: '想要的感觉', folded: true, body: plan.feel ? <ul className="exl-feel">{plan.feel.observations.map((o, i) => <li key={i}>{o.text}</li>)}{plan.feel.guesses.map((g, i) => <li key={`g${i}`}>{g.text} <em className="exl-unk">推测</em></li>)}</ul>
      : <p className="dm-empty">把参考图拖进右边对话框，助手读完会整理在这里。</p> },
    { id: 'refs', title: '参考', count: x.snap.refs.length, folded: true, body: <div className="exl-refs is-xp">{x.snap.refs.map(r => <RefTile key={r.id} r={r} onRemove={removeRef} />)}</div> },
  ];
  function profileHandlers(slot: 'people' | 'gear') {
    const ids = (slot === 'people' ? plan!.people : plan!.gear).map(s => s.profileId);
    return {
      onSave: async (p: Parameters<ExploreAdapter['saveProfile']>[0]) => { await adapter.saveProfile(p); setProfiles(await adapter.profiles()); },
      onDelete: async (id: string) => { await adapter.deleteProfile(id); setProfiles(await adapter.profiles()); },
      onToggle: (id: string, on: boolean) => void x.run([{ op: 'plan.select', [slot]: on ? [...ids, id] : ids.filter(i => i !== id) }]),
      onRefresh: (id: string) => void x.run([{ op: 'plan.select', [slot]: ids, refresh: true }], s => (slot === 'people' ? s.plan.people : s.plan.gear).some(g => g.profileId === id)),
    };
  }

  const head = <header className="ex-head">
    <span className="ex-id">EXPL</span>
    <div className="ex-title"><strong>{displayTitle}</strong>
      <span>{plan.destination?.name ?? '目的地未定'} <i>·</i> {plan.days.length > 1 ? <select className="exl-day" value={dayIdx} onChange={e => setDayIdx(Number(e.target.value))}>{plan.days.map((d, i) => <option key={d} value={i}>{d}</option>)}</select> : (plan.days[0] ?? '日期未定')} <i>·</i> {stateText} <i>·</i> 第 {plan.revision} 版</span></div>
    <ul className="ex-facts">
      <li><small>傍晚金色时刻</small><b>{dl?.goldPm ? `${hm(dl.goldPm[0])}–${hm(dl.goldPm[1])}` : '—'}</b></li>
      <li data-alert={rainy.length > 0 || undefined} title={plan.state === 'ready' && weather?.nextCheckAt ? `下次天气检查：${new Date(weather.nextCheckAt).toLocaleString('zh-CN', { hour12: false })}` : undefined}>
        <small>降水风险</small><b>{weather?.state === 'out_of_range' ? '未进入预报' : rainy.length ? `${hm(dateToLocal(rainy[0].at, day, tz))} ${rainy[0].precipProb}%` : weather?.state === 'ok' ? '低' : '未知'}</b></li>
    </ul>
    <div className="ex-seg"><button data-tour-tab="expl-view-map" aria-pressed={view === 'map'} onClick={() => setView('map')}>地图</button><button data-tour-tab="expl-view-doc" aria-pressed={view === 'doc'} onClick={() => setView('doc')}>计划书</button></div>
    {plan.state === 'draft' && <button className="ex-go" disabled={plan.stops.length === 0} onClick={() => void confirmAll()}><i />确认整份计划</button>}
    <button className="rh-btn exl-usage-btn" onClick={() => { setShowUsage(v => !v); adapter.usage().then(setUsage, () => setUsage(null)); }}>用量</button>
  </header>;

  const onboard = face === 'plan' && view === 'map' && plan.stops.length === 0 && !onboardOff;

  const mapArea = cfg ? <div className="ex-mapwrap exl-mapwrap">
    <LiveMap cfg={cfg} plan={plan} canvas={x.snap.canvas} basemap={basemap} selected={sel} onSelect={id => { setSel(id); setPop(null); }}
      day={day} tz={tz} minutes={t} horizonAlt={(id, az) => horizonAt(plan.stops.find(s => s.id === id)?.light?.horizon, az)} initialView={x.snap.lastViewport} camera={x.camera}
      following={following} onFollow={setFollowing} onBasemap={b => { if (b === 'vector' || cfg.satellite) setBasemap(b); }}
      focus={focus} probe={probe} probeBusy={busy} onClearProbe={() => setProbe(null)}
      rehearsing={rehearsing} refs={x.snap.refs} weather={weather} onRehearseMinutes={setT} onExitRehearse={() => setRehearsing(false)}
      onOpenStop={id => { setRehearsing(false); setSel(id); setFace('spot'); }}
      onKeepStop={keep} onDropStop={drop}
      onFindRef={st => { setRehearsing(false); ask(`请帮我找「${st.name}」的 1-2 张真实实拍机位参考图并绑定到这个停留点。`); }}
      onLegMode={(toStopId, mode) => {
        const name = plan.stops.find(s => s.id === toStopId)?.name ?? '该站';
        const label = mode === 'driving' ? '打车' : mode === 'transit' ? '公交' : '步行';
        x.setNotice(`正在按「${label}」重算前往「${name}」的路线与耗时…`);
        void x.run([{ op: 'stop.update', id: toStopId, patch: { travelMode: mode } }], s => s.plan.stops.some(st => st.id === toStopId));
      }}
      onView={(v: Viewport) => { lastView.current = v; setMapViewport(v); adapter.saveView(v, basemap); }} onMapClick={(at, s, place) => { setPop({ at, x: s.x, y: s.y, ...(place ? { place } : {}) }); setPopNote({ open: false, text: '' }); }} />
    <div className="exl-maptools">
      {cfg.satellite && cfg.basemaps?.satellite !== false && <div className="ex-seg"><button aria-pressed={basemap === 'vector'} onClick={() => setBasemap('vector')}>矢量</button><button aria-pressed={basemap === 'satellite'} title="历史影像，不是实时" onClick={() => setBasemap('satellite')}>卫星</button></div>}
      <form className="exl-search" onSubmit={e => { e.preventDefault(); void search(); }}>
        <input value={q} onChange={e => { setQ(e.target.value); if (!e.target.value) setFound(null); }} placeholder="搜地点（回车搜索）" aria-label="搜地点" />
        {q && <button type="button" className="exl-search-clear" aria-label="清空搜索" title="清空" onClick={() => { setQ(''); setFound(null); }}>×</button>}
        <button type="submit" className="exl-search-go" disabled={!q.trim()}>搜索</button>
        {found && <ul>{found.length === 0 ? <li className="dm-empty">没找到</li> : found.map((f, i) => <li key={i}><button type="button" onClick={() => { setRehearsing(false); setPop(null); setFocus(v => ({ at: f.at, n: (v?.n ?? 0) + 1, place: { name: f.name, address: f.address, source: f.source.name } })); setFound(null); }}><b>{f.name}</b><small>{f.address ?? ''} · {f.source.name}</small></button></li>)}</ul>}
      </form>
      {plan.stops.length > 0 && <button type="button" data-tour-action="expl-rehearse" className={rehearsing ? 'rh-btn is-solid exl-rehearse-trigger is-on' : 'rh-btn exl-rehearse-trigger'} title={rehearsing ? '停止地图预演（Esc）' : '在地图上顺次聚焦、缩放与环绕运镜遍历全部停留点'} onClick={() => { if (!rehearsing) { setSel(null); setPop(null); setFollowing(false); setFound(null); } setRehearsing(v => !v); }}>{rehearsing ? '■ 停止预演' : '▶ 预演'}</button>}
      {!following && !rehearsing && <button className="rh-btn is-solid" onClick={() => setFollowing(true)}>跟随助手</button>}
      {x.snap.canvas.length > 0 && !rehearsing && <button className="rh-btn" title="撤回最近一笔画布改动（包括助手画的）" onClick={() => void x.run([{ op: 'canvas.undo' }])}>撤回草图</button>}
    </div>
    {basemap === 'satellite' && <span className="exl-satnote">卫星图为历史影像</span>}
    {pop && !rehearsing && <div className="exl-pop" data-up={pop.y > 240 || undefined} style={{ left: pop.x, top: pop.y }} onPointerDown={e => e.stopPropagation()}>
      {pop.place ? <div className="exl-pop-place"><b>{pop.place.name}</b>{pop.place.address && <small>{pop.place.address}</small>}</div>
        : <small className="exl-pop-coord">{pop.at[1].toFixed(5)}, {pop.at[0].toFixed(5)}</small>}
      {pop.place && <small className="exl-pop-coord">{pop.at[1].toFixed(5)}, {pop.at[0].toFixed(5)}{pop.place.source ? ` · ${pop.place.source}` : ''}</small>}
      <div className="exl-pop-acts">
        <button className="rh-btn is-solid" onClick={popDestination}>设为目的地</button>
        <button className="rh-btn" onClick={popStop}>加入候选停留点</button>
        <button className="rh-btn" onClick={() => { send(pop.place ? `「${pop.place.name}」（${pop.at[1].toFixed(5)}, ${pop.at[0].toFixed(5)}）几点拍最好？` : `这里（${pop.at[1].toFixed(5)}, ${pop.at[0].toFixed(5)}）几点拍最好？`); setPop(null); }}>问助手：这里几点拍最好</button>
      </div>
      {popNote.open
        ? <form className="exl-pop-note" onSubmit={e => { e.preventDefault(); popNoteSave(); }}>
          <input autoFocus value={popNote.text} onChange={e => setPopNote({ open: true, text: e.target.value })} placeholder="笔记内容" aria-label="笔记内容" />
          <div><button className="rh-btn is-solid" disabled={!popNote.text.trim()}>保存</button><button type="button" className="rh-btn" onClick={() => setPopNote({ open: false, text: '' })}>取消</button></div>
        </form>
        : <button className="rh-btn" onClick={() => setPopNote({ open: true, text: '' })}>在这里加笔记</button>}
      <button className="dm-link" onClick={() => setPop(null)}>关闭</button>
    </div>}
    {stop && !rehearsing && <StopAside
      plan={plan} stop={stop} day={day} tz={tz} minutes={t} weather={weather} refs={x.snap.refs} pitfalls={pitfalls}
      onKeep={() => keep(stop.id)} onDrop={() => { drop(stop.id); setSel(null); }}
      onOpen={() => setFace('spot')} onClose={() => setSel(null)}
      onCategory={(cat: StopCategory) => void x.run([{ op: 'stop.update', id: stop.id, patch: { category: cat } }], s => s.plan.stops.some(st => st.id === stop.id))}
      onSwapPlanB={adapter.swapPlanB ? (cid, trig) => void swapPlanB(stop.id, trig ?? 'manual', cid).catch(e => setErr(e instanceof Error ? e.message : '没能切换 Plan B')) : undefined}
    />}
    {onboard && <OnboardBar
      q={onboardQ} found={onboardFound}
      onQ={setOnboardQ} onPick={f => { setOnboardQ(''); setOnboardFound(null); void x.run([{ op: 'plan.set', patch: { destination: { name: f.name, center: f.at, timezone: tz } } }]); setFocus(v => ({ at: f.at, n: (v?.n ?? 0) + 1, place: { name: f.name, address: f.address, source: f.source.name } })); }}
      dayValue={onboardDay} onDay={d => { setOnboardDay(d); if (d) void x.run([{ op: 'plan.set', patch: { days: [d] } }]); }}
      onPickFiles={() => onboardFile.current?.click()}
      fileRef={onboardFile} onFiles={files => void addFiles(files)}
      onAsk={() => {
        const dest = plan.destination?.name;
        const when = plan.days[0] ?? onboardDay;
        ask(`我想去${dest ?? '这个地方'}拍${when ? `，日期 ${when}` : ''}，请帮我排一版候选停留点和拍摄时段。`);
      }}
      onSwarm={onDelegate ? () => openSwarmModal() : undefined}
      canAsk={!!plan.destination}
      onClose={() => setOnboardOff(true)} />}
  </div> : <div className="ex-mapwrap exl-mapwrap"><div className="de"><p>{cfgErr ?? '地图读取中…'}</p></div></div>;

  const highPitfallsCount = pitfalls.filter(p => p.severity === 'high').length;
  const banners: ReactNode = <div className="exl-banners">
    {pitfalls.length > 0 && <div className="exl-pitfall-bar" data-folded={pitfallsFolded || undefined} role="status" aria-label="隐性坑自动审计提醒">
      <div className="exl-pitfall-head">
        <button type="button" className="exl-pitfall-summary" onClick={togglePitfallsFolded} aria-expanded={!pitfallsFolded}>
          <i className="exl-pitfall-dot" data-high={highPitfallsCount > 0 || undefined} aria-hidden="true" />
          <b>隐性坑提醒（{pitfalls.length}）</b>
          {pitfallsFolded && <span className="exl-pitfall-preview">{pitfalls.slice(0, 3).map(pf => pf.title).join(' · ')}{pitfalls.length > 3 ? ` 等 ${pitfalls.length} 项` : ''}</span>}
        </button>
        <button type="button" className="rh-btn exl-pitfall-toggle" onClick={togglePitfallsFolded} aria-expanded={!pitfallsFolded}>
          {pitfallsFolded ? '展开 ▾' : '收起 ▴'}
        </button>
      </div>
      {!pitfallsFolded && <div className="exl-pitfall-list">
        {pitfalls.slice(0, 4).map(pf => (
          <div key={pf.id} className="exl-pitfall-row" data-sev={pf.severity}>
            <span>
              <b>{pf.title}</b> · {pf.message}
              {pf.countdownText ? `（${pf.countdownText}）` : ''}
            </span>
            <span style={{ display: 'inline-flex', gap: 5, flex: 'none' }}>
              <button type="button" className="rh-btn" onClick={() => setSel(pf.stopId)}>查看</button>
              {adapter.swapPlanB && pf.recommendedPlanBId && (
                <button
                  type="button"
                  className="rh-btn is-solid"
                  onClick={() => void swapPlanB(pf.stopId, pf.kind === 'closed_day' ? 'closed' : pf.kind === 'weather_plan_b' ? 'rain' : 'crowd', pf.recommendedPlanBId).catch(e => setErr(e instanceof Error ? e.message : '没能切换 Plan B'))}
                >一键换 {pf.recommendedPlanBName || 'Plan B'}</button>
              )}
            </span>
          </div>
        ))}
      </div>}
    </div>}
    {pendingSug.map(s => <div key={s.id} className="exl-sug">
      <b>天气变了：{s.summary}</b>
      <ul>{s.changes.map(c => { const n = c.stopName ?? plan.stops.find(x => x.id === c.stopId)?.name ?? c.stopId; return <li key={c.stopId}><b>{n}</b>：{c.why}<small>{Object.keys(c.after).map(k => `${k} ${JSON.stringify((c.before as Record<string, unknown>)[k] ?? '—')} → ${JSON.stringify((c.after as Record<string, unknown>)[k])}`).join('；')}</small></li>; })}</ul>
      <div><button className="rh-btn is-solid" onClick={() => void decide(s.id, true)}>应用</button><button className="rh-btn" onClick={() => void decide(s.id, false)}>不用</button></div>
    </div>)}
    {x.notice && <p className="dm-msg exl-notice" role="status">{x.notice}<button className="dm-link" onClick={() => x.setNotice(null)}>知道了</button></p>}
  </div>;

  const planCenter = <div className="ex-center ex-plan exl-plan" data-view={view} data-usage={showUsage || undefined} style={face === 'plan' ? undefined : { display: 'none' }}>
        {head}
        {banners}
        {showUsage && <div className="exl-usage" role="dialog" aria-label="本计划用量"><b>本计划用量</b>
          {!usage ? <p>读取中…</p> : usage.byPurpose.length === 0 && usage.byModel.length === 0
            ? <p className="exl-usage-empty">本计划还没有产生模型调用或搜索用量。</p>
            : <>
              {usage.byPurpose.length > 0 && <table><thead><tr><th>用途</th><th>调用</th><th>输入</th><th>输出</th></tr></thead><tbody>{usage.byPurpose.map(u => <tr key={u.purpose}><td>{{ planning: '计划编排', vision: '看图', weather_judge: '天气判断', weather_adjust: '天气调整' }[u.purpose]}</td><td>{u.calls}</td><td>{u.input ?? '未知'}</td><td>{u.output ?? '未知'}</td></tr>)}</tbody></table>}
              {usage.byModel.length > 0 && <table><thead><tr><th>模型</th><th>输入</th><th>输出</th></tr></thead><tbody>{usage.byModel.map(u => <tr key={u.model}><td>{u.model}</td><td>{u.input ?? '未知'}</td><td>{u.output ?? '未知'}</td></tr>)}</tbody></table>}
            </>}
          {usage && usage.tools.length > 0 && <p>{usage.tools.map(u => `${u.name} ${u.calls} 次${u.costCny != null ? ` · ¥${Number(u.costCny).toFixed(4).replace(/\.?0+$/, '')}` : ''}`).join('；')}</p>}
          {usage && usage.unknownCalls > 0 && <p className="exl-unk">另有 {usage.unknownCalls} 次调用用量未知</p>}
          <button className="rh-btn" onClick={() => setShowUsage(false)}>关闭</button></div>}
        {view === 'map' ? mapArea : <BookView plan={plan} title={displayTitle} refs={x.snap.refs} weather={weather} variant={variant} onVariant={setVariant} onPdf={v => void makePdf(v)} pdfState={pdf} decisionCardUrl={adapter.decisionCardUrl} />}
        <LiveDayLine plan={plan} day={day} tz={tz} selected={sel} onSelect={setSel} t={t} onT={setT} weather={weather}
          onUpdateWindow={(id, start, end) => void x.run([{ op: 'stop.update', id, patch: { window: { start, end } } }], s => s.plan.stops.some(st => st.id === id))} />
      </div>;

  return <BenchFrame code="EXPL" section="006" file={file} reduced={reduced} chrome={chrome} face={face} keepMounted onFace={id => { if (id === 'plan' || id === 'spot' || id === 'field' || id === 'review') setFace(id); }}
    faces={[{ id: 'plan', label: '计划', en: 'PLAN' }, { id: 'spot', label: '机位', en: 'SPOT', badge: confirmed.length || undefined }, { id: 'field', label: '现场', en: 'FIELD' }, { id: 'review', label: '回顾', en: 'REVIEW' }]}
    strip={<>{plan.destination?.name ?? '目的地未定'} <i>·</i> {day} <i>·</i> {dl?.sunrise != null ? `日出 ${hm(dl.sunrise)}` : ''} <i>·</i> {dl?.sunset != null ? `日落 ${hm(dl.sunset)}` : ''} <i>·</i> {confirmed.length} 个已确认 · {candidates.length} 个候选</>}
    shutterLines={f => [`> open plan · ${plan.destination?.name ?? 'new'}`, `> ${f.en.toLowerCase()} · rev ${plan.revision}`, '> ready']}
    status={<><span><i className="en-sq" />{displayTitle}</span><span>{stateText}</span><span>已确认 {confirmed.length}</span><span>候选 {candidates.length}</span><span>太阳为真实计算 · 天气 {weather?.source.name ?? '—'}</span></>}>
    <PhotoRef.Provider value={photoSrc}>
    <div className="ex" data-face={face} data-dock-closed={!dockOpen || undefined} data-xp-view={xpView}>
      <Explorer code="EXPL" open={xpOpen} view={xpView} onView={setXpView} onToggle={() => setXpOpen(v => !v)} views={VIEWS} key={xpView} title="plan/" sections={sections} />
      {(face === 'plan' || face === 'spot') && planCenter}
      {face === 'review' ? <ReviewFace adapter={adapter} plan={plan} day={day} tz={tz} dossierId={dossier?.id ?? ''} focus={reviewFocus} onAsk={ask} busy={busy} />
      : face === 'field' ? <div className="ex-center exl-fieldwrap"><LiveField plan={plan} title={displayTitle} weather={weather} adapter={adapter} accountId={currentAccountId() ?? ''} dossierId={dossier?.id ?? ''} mapCfg={cfg} offlinePack={null} serverRevision={plan.revision} onSituation={send} onSwapPlanB={adapter.swapPlanB ? (sid, trig, cid) => swapPlanB(sid, trig, cid) : undefined} /></div>
      : face === 'plan' ? null
      : stop ? <StopDetail plan={plan} stop={stop} day={day} tz={tz} minutes={t} refs={x.snap.refs} hasPeople={hasPeople} onMinutes={setT} sceneApi={sceneApiFor(stop)} onRemoveRef={removeRef} mapCfg={cfg}
          onSwapPlanB={adapter.swapPlanB ? (cid) => void swapPlanB(stop.id, 'manual', cid).catch(e => setErr(e instanceof Error ? e.message : '没能切换 Plan B')) : undefined}
          onFrame={f => void x.run([{ op: 'stop.update', id: stop.id, patch: { detail: { ...(stop.detail ?? {}), frame: f } } }], s => s.plan.stops.some(st => st.id === stop.id))} />
      : <div className="ex-center exl-spotpick">
        <header><b>机位</b><span>选一个停留点，看构图、光线和白模</span></header>
        {plan.stops.length > 0
          ? <div className="exl-spotcards">{plan.stops.map((s, idx) => <button key={s.id} data-tour-action={`expl-spot-card-${idx}`} onClick={() => setSel(s.id)}>
            <em>{labels[s.id]}</em>
            <span><b>{s.name}</b><small>{KIND_TEXT[s.kind]} · {s.state === 'candidate' ? '候选' : '已确认'} · {s.window ? hm(dateToLocal(s.window.start, s.day, tz)) : '时段未定'}</small></span>
            <i aria-hidden="true">→</i>
          </button>)}</div>
          : <div className="de"><p>这份计划还没有停留点。</p><button className="rh-btn is-solid" onClick={() => { setFace('plan'); setView('map'); }}>回到 01 计划地图搜地点</button></div>}
      </div>}
      {dockOpen ? <div className="exl-dock" onPaste={e => { if (e.clipboardData.files.length) { e.preventDefault(); void addFiles(e.clipboardData.files); } }}
        onDragOver={e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }} onDrop={e => { if (e.dataTransfer.files.length) { e.preventDefault(); void addFiles(e.dataTransfer.files); } }}>
        <AgentDock name="旅拍搭档" target={plan.destination?.name ?? (dossier?.title ?? '新计划')}
          plan={{ stages: ['说需求', '排停留点', '确认', '计划书'], current: plan.state !== 'draft' ? 3 : confirmed.length ? 2 : plan.stops.length ? 1 : 0 }}
          actions={<button className="rh-btn exl-dock-fold" title="收起助手，把空间还给地图" onClick={() => setDockOpen(false)}>收起 »</button>}
          context={{ label: viewingLabel(viewing), kind: viewingKind(viewing), muted: ctxMuted, onToggle: () => setCtxMuted(v => !v) }}
          commandOptions={commands} onCommand={runCommand}
          suggestions={[
            { id: 'guide', label: '贴攻略/链接排路线', fill: '这是我找的攻略链接/机位清单和参考图，请帮我核对真实路程与耗时，判断能不能全拍完，给出顺路顺序或取舍建议，并把参考图绑到对应机位：\n' },
            { id: 'feel', label: '我贴几张参考图', fill: '这是我想要的感觉：' },
            ...(stop ? [{ id: 'when', label: `「${stop.name}」几点拍最好`, onClick: () => send(`「${stop.name}」几点拍最好？`) }] : []),
            { id: 'weather', label: '天气会影响哪些点', onClick: () => send('现在的预报会影响哪些停留点？') },
            ...(onDelegate ? [{ id: 'swarm', label: '交给群研深度找机位', onClick: () => openSwarmModal() }] : []),
          ]}
          events={events} busy={busy && !question} onSend={send}
          placeholder="说说想去哪、哪天、拍什么；图片可以直接粘贴或拖进来"
          footnote="页面上点的直接生效 · 助手改已确认的内容会先问你" />
        {attach.length > 0 && <div className="exl-attach">{attach.map(a => <span key={a.id}><img src={a.src} alt="" /><button aria-label="移除" onClick={() => setAttach(l => l.filter(y => y.id !== a.id))}>×</button></span>)}<small>{attach.length} 张参考图，随下一句发给助手</small></div>}
        {err && <p className="dm-msg exl-err" role="alert">{err}</p>}
      </div>
      : <aside className="exl-dock-rail" aria-label="旅拍搭档已收起">
        <button className="exl-rail-open" title="展开旅拍搭档" aria-label="展开旅拍搭档" onClick={() => setDockOpen(true)}>«</button>
        {busy && <i className="exl-rail-busy" aria-label="助手正在工作" />}
        <span className="exl-rail-name">旅拍搭档</span>
        <small>收起</small>
      </aside>}
      {deleg && <div className="exl-modal" role="dialog" aria-label="交给群研"><div>
        <b>交给研究台 · Swarm v2 声明式群研</b>
        {deleg.done ? <><p>已派发 Swarm v2 自主契约（<b>{SWARM_MODE_LABEL[deleg.mode]}</b>）：带入了最新探索计划（目的地、日期、模特、器材与已有停留点），<b>免澄清单事务直跑</b>；左侧「群研调研」实时展示分路进度，交付后直接读取本机 Evidence Pack 落图/打补丁。</p>
          <div><a className="rh-btn is-solid" href={deleg.done} target="_blank" rel="noreferrer">去研究档案看 ↗</a><button className="rh-btn" onClick={() => setDeleg(null)}>关闭</button></div></>
        : <>
          <div className="exl-swarm-mode-tabs" role="group" aria-label="群研模式">
            {(['discovery', 'audit', 'supplement'] as ExploreSwarmMode[]).map(m => {
              const needStops = (m === 'audit' || m === 'supplement') && plan.stops.length === 0;
              return <button
                key={m}
                type="button"
                aria-pressed={deleg.mode === m}
                disabled={needStops}
                title={needStops ? '当前计划暂无停留点，请先添加机位' : undefined}
                onClick={() => setDeleg({
                  ...deleg,
                  mode: m,
                  weatherFallback: false,
                  q: defaultQuestionForMode(m),
                  stopIds: defaultStopIdsForMode(m),
                })}
              >{SWARM_MODE_LABEL[m]}</button>;
            })}
          </div>
          {deleg.mode === 'discovery' && <div className="exl-swarm-presets">
            <button type="button" className="rh-btn" onClick={() => setDeleg({ ...deleg, weatherFallback: false, q: `请深度调研「${plan.destination?.name ?? '目的地'}」值得去的 4 个真实探店/景点（餐馆/博物馆/地标），翻小红书/大众点评/高德/B站评论做防踩坑验毒：识别水军反话、近30/90天口碑拐点、槽点Top3、闭馆放票规则及室内Plan B。` })}>探店+旅行排雷</button>
            <button type="button" className="rh-btn" onClick={() => setDeleg({ ...deleg, weatherFallback: false, q: defaultQuestionForMode('discovery', false) })}>找高出片机位</button>
            <button type="button" className="rh-btn" onClick={() => setDeleg({ ...deleg, weatherFallback: true, q: defaultQuestionForMode('discovery', true) })}>雨雪/大风备选</button>
          </div>}
          {(deleg.mode === 'audit' || deleg.mode === 'supplement') && <div style={{ display: 'grid', gap: 4 }}>
            <small className="exl-swarm-stats">选择目标停留点（已选 {deleg.stopIds.length}/{plan.stops.length}，按 stopId 精准交付 stopPatch）：</small>
            <div className="exl-swarm-picks">
              {plan.stops.map(s => {
                const on = deleg.stopIds.includes(s.id);
                const missingHint = (s.refs?.length ?? 0) === 0 ? '缺图' : !s.detail?.fallback ? '缺备选' : '';
                return <button
                  key={s.id}
                  type="button"
                  className="exl-swarm-chip"
                  data-on={on}
                  onClick={() => setDeleg({
                    ...deleg,
                    stopIds: on ? deleg.stopIds.filter(id => id !== s.id) : [...deleg.stopIds, s.id],
                  })}
                >{s.name}{missingHint && <small>{missingHint}</small>}</button>;
              })}
            </div>
          </div>}
          {deleg.mode === 'supplement' && <div style={{ display: 'grid', gap: 4 }}>
            <small className="exl-swarm-stats">指定补齐维度：</small>
            <div className="exl-swarm-picks">
              {SUPPLEMENT_DIM_OPTIONS.map(opt => {
                const on = deleg.missingDimensions.includes(opt.id);
                return <button
                  key={opt.id}
                  type="button"
                  className="exl-swarm-chip"
                  data-on={on}
                  onClick={() => {
                    const next = on
                      ? deleg.missingDimensions.filter(d => d !== opt.id)
                      : [...deleg.missingDimensions, opt.id];
                    if (next.length > 0) setDeleg({ ...deleg, missingDimensions: next });
                  }}
                >{opt.label}</button>;
              })}
            </div>
          </div>}
          <label>要群研查清楚的问题<textarea rows={3} value={deleg.q} onChange={e => setDeleg({ ...deleg, q: e.target.value })} placeholder="例如：请深度调研大连冬季适合人像与海景的 5 个高出片机位，给出精确地名、最佳光线时段和限制" autoFocus /></label>
          <label>自动带入的计划背景（可改）<textarea rows={3} value={deleg.bg} onChange={e => setDeleg({ ...deleg, bg: e.target.value })} /></label>
          {deleg.mode === 'discovery' && <label>期望产出补充（可改）<textarea rows={2} value={deleg.expected} onChange={e => setDeleg({ ...deleg, expected: e.target.value })} /></label>}
          {deleg.err && <p className="dm-msg exl-err" role="alert">{deleg.err}</p>}
          <div><button
            className="rh-btn is-solid"
            disabled={deleg.busy || !deleg.q.trim() || ((deleg.mode === 'audit' || deleg.mode === 'supplement') && deleg.stopIds.length === 0)}
            onClick={() => {
              const d = deleg;
              setDeleg({ ...d, busy: true, err: undefined });
              onDelegate!(d.q.trim(), d.bg.trim(), {
                exploreMode: d.mode,
                expected: d.expected.trim() || undefined,
                ...(d.stopIds.length ? { stopIds: d.stopIds } : {}),
                ...(d.mode === 'supplement' && d.missingDimensions.length ? { missingDimensions: d.missingDimensions } : {}),
                ...(d.mode === 'discovery' && d.weatherFallback ? { weatherFallback: true } : {}),
              }).then(
                r => { setDeleg({ ...d, busy: false, done: r.href }); refreshDelegations(); },
                e => setDeleg({ ...d, busy: false, err: e instanceof Error ? e.message : '没交过去，请重试' }),
              );
            }}
          >{deleg.busy ? '正在派发 v2 契约……' : `启动群研 · ${SWARM_MODE_LABEL[deleg.mode]}`}</button>
            <button className="rh-btn" onClick={() => setDeleg(null)}>取消</button></div></>}
      </div></div>}
      {briefModal && <div className="exl-modal exl-brief-modal" role="dialog" aria-label="群研导演简报" onClick={() => setBriefModal(null)}>
        <div onClick={e => e.stopPropagation()}>
          <header className="exl-brief-head">
            <div>
              <b>{briefModal.brief?.contractVersion === 2 ? `Swarm v2 交付简报 · ${SWARM_MODE_LABEL[briefModal.brief.mode ?? 'discovery']}` : '群研导演简报'}</b>
              <small>
                {briefModal.brief
                  ? briefModal.brief.targetResults?.length
                    ? `v2 契约 v${briefModal.brief.packVersion ?? 1} · ${briefModal.brief.targetResults.length} 个目标点体检/补齐 · ${briefModal.brief.bindingsCount ?? 0} 条字段溯源 · 零二次抓网`
                    : `已综合全量 ${briefModal.brief.claimsTotal} 条结论 · ${briefModal.brief.evidenceTotal} 条证据 · ${briefModal.brief.spots.length} 个推荐机位${briefModal.brief.contractVersion === 2 ? ` · 本地证据包 v${briefModal.brief.packVersion ?? 1}` : ''}`
                  : (briefModal.item.request?.question ?? '正在加载群研简报…')}
              </small>
            </div>
            <button type="button" className="rh-btn" onClick={() => setBriefModal(null)}>关闭</button>
          </header>
          <div className="exl-brief-body">
            {briefModal.loading && <p className="exl-brief-loading">正在读取群研交付结果与证据包元数据…</p>}
            {briefModal.err && <p className="dm-msg exl-err" role="alert">{briefModal.err}</p>}
            {briefModal.brief && <>
              {briefModal.brief.takeaways.length > 0 && <section className="exl-brief-sec is-hot">
                <h4>先看这几条决定成败的结论</h4>
                <ol>{briefModal.brief.takeaways.map((t, i) => <li key={i}>{t}</li>)}</ol>
              </section>}
              {briefModal.brief.targetResults && briefModal.brief.targetResults.length > 0 && <section className="exl-brief-sec">
                <h4>逐点体检 / 补齐结果（{briefModal.brief.targetResults.length}）</h4>
                <div className="exl-brief-spots">
                  {briefModal.brief.targetResults.map((tr, idx) => {
                    const trExt = tr as typeof tr & { detox?: StopDetox; logistics?: StopLogistics; planB?: StopPlanB[] };
                    return (
                    <article key={tr.targetId || idx} className="exl-brief-spot">
                      <header>
                        <em>0{idx + 1}</em>
                        <div>
                          <strong>{tr.stopName || tr.targetId} <span className="exl-brief-verdict" data-v={tr.verdict}>{VERDICT_LABEL[tr.verdict]}</span></strong>
                          <small>
                            {[
                              tr.patchFields.length ? `可写补丁：${tr.patchFields.map(f => FIELD[f] ?? f).join('、')}` : '无字段变更',
                              tr.photoCount > 0 ? `本地实拍图 ${tr.photoCount} 张` : '',
                              tr.replacementName ? `备选替换：${tr.replacementName}` : '',
                            ].filter(Boolean).join(' · ')}
                          </small>
                        </div>
                      </header>
                      {(trExt.detox || trExt.logistics || trExt.planB?.length) && (
                        <DetoxCard detox={trExt.detox} logistics={trExt.logistics} planB={trExt.planB} />
                      )}
                      {tr.findings.length > 0 && <ul className="exl-brief-rules">
                        {tr.findings.map((f, fi) => <li key={fi}>{f}</li>)}
                      </ul>}
                    </article>
                  );})}
                </div>
              </section>}
              {briefModal.brief.weatherAndRoute && !briefModal.brief.targetResults?.length && <section className="exl-brief-sec">
                <h4>国内气象核验与一日顺光避风动线</h4>
                <p>{briefModal.brief.weatherAndRoute}</p>
              </section>}
              {briefModal.brief.shootingTips.length > 0 && <section className="exl-brief-sec">
                <h4>器材 · 穿搭 · 防穿帮实拍要点</h4>
                <ul>{briefModal.brief.shootingTips.map((t, i) => <li key={i}>{t}</li>)}</ul>
              </section>}
              {briefModal.brief.spots.length > 0 && <section className="exl-brief-sec">
                <h4>{briefModal.brief.targetResults?.length ? `候选替代机位（${briefModal.brief.spots.length}）` : `可一键落图的机位（${briefModal.brief.spots.length}）`}</h4>
                <div className="exl-brief-spots">
                  {briefModal.brief.spots.map((s, idx) => {
                    const sExt = s as typeof s & { detox?: StopDetox; logistics?: StopLogistics; planB?: StopPlanB[] };
                    return (
                    <article key={idx} className="exl-brief-spot">
                      <header>
                        <em>0{idx + 1}</em>
                        <div>
                          <strong>{s.name}</strong>
                          <small>
                            {[
                              s.area,
                              s.window ? `${s.window.startHHMM}–${s.window.endHHMM}` : '时段待定',
                              s.focal.length ? s.focal.map(f => `${f}mm`).join('/') : '',
                              s.facing !== null ? `朝向 ${Math.round(s.facing)}°` : '',
                            ].filter(Boolean).join(' · ')}
                          </small>
                        </div>
                      </header>
                      {(sExt.detox || sExt.logistics || sExt.planB?.length) && (
                        <DetoxCard detox={sExt.detox} logistics={sExt.logistics} planB={sExt.planB} />
                      )}
                      <p>{s.reason}</p>
                      {s.composition && <p className="exl-brief-sub"><b>构图：</b>{s.composition}</p>}
                      {s.outfitNotes && <p className="exl-brief-sub"><b>穿搭：</b>{s.outfitNotes}</p>}
                      {s.rules.length > 0 && <ul className="exl-brief-rules">
                        {s.rules.slice(0, 3).map((r, ri) => (
                          <li key={ri}>
                            {r.text}
                            {r.sourceName && (r.sourceUrl
                              ? <> · <a href={r.sourceUrl} target="_blank" rel="noreferrer">{r.sourceName} ↗</a></>
                              : <> · {r.sourceName}</>)}
                          </li>
                        ))}
                      </ul>}
                      {s.fallback && <small className="exl-brief-fb">备选：{s.fallback}</small>}
                    </article>
                  );})}
                </div>
              </section>}
              {briefModal.brief.unknowns.length > 0 && <section className="exl-brief-sec is-unk">
                <h4>明说「未查到官方明文」的项目</h4>
                <ul>{briefModal.brief.unknowns.map((u, i) => <li key={i}>{u}</li>)}</ul>
              </section>}
            </>}
          </div>
          <footer className="exl-brief-foot">
            {(briefModal.item.driverVersion ?? 0) < 2
              ? <button type="button" className="dm-link" disabled={briefModal.loading || !!briefModal.applying} onClick={() => void openBriefModal(briefModal.item, true)}>重新综合简报</button>
              : <small className="exl-swarm-stats">直接消费 Swarm v2 ContractResult + 本机 Evidence Pack</small>}
            <div>
              {briefModal.brief?.targetResults?.length ? (
                <button type="button" className="rh-btn is-solid" disabled={briefModal.loading || !!briefModal.applying} onClick={() => void applyDelegationToMap(briefModal.item, false)}>
                  {briefModal.applying ? '正在写入补丁与证据包原图…' : '应用补丁并写入本地实拍图'}
                </button>
              ) : (
                <>
                  <button type="button" className="rh-btn" disabled={briefModal.loading || !!briefModal.applying || !briefModal.brief?.spots.length} onClick={() => void applyDelegationToMap(briefModal.item, false)}>
                    {briefModal.applying === 'append' ? '正在追加落图…' : '追加到地图'}
                  </button>
                  <button type="button" className="rh-btn is-solid" disabled={briefModal.loading || !!briefModal.applying || !briefModal.brief?.spots.length} onClick={() => void applyDelegationToMap(briefModal.item, true)}>
                    {briefModal.applying === 'replace' ? '正在替换落图…' : '替换现有停留点并落图'}
                  </button>
                </>
              )}
            </div>
          </footer>
        </div>
      </div>}
      {tzAsk !== null && <div className="exl-modal" role="dialog" aria-label="确认整份计划"><div>
        <b>确认整份计划</b>
        <p>确认后所有候选都变成已确认，计划进入待执行，后台每天按你所在时区的 08:00 / 16:00 / 23:00 检查天气。</p>
        <label>你所在的时区<input value={tzAsk} onChange={e => setTzAsk(e.target.value)} /></label>
        <div><button className="rh-btn is-solid" onClick={() => { const z = tzAsk; setTzAsk(null); void adapter.setTimezone(z).then(() => x.run([{ op: 'plan.confirm' }], s => s.plan.state === 'draft'), e => setErr(e instanceof Error ? e.message : '时区没保存')); }}>确认</button><button className="rh-btn" onClick={() => setTzAsk(null)}>取消</button></div>
      </div></div>}
    </div>
    </PhotoRef.Provider>
  </BenchFrame>;
}

/** 新建空白探索的轻量起手条：去哪 / 哪天 / 贴参考图 / 一键交给旅拍搭档。 */
function OnboardBar({ q, found, onQ, onPick, dayValue, onDay, onPickFiles, fileRef, onFiles, onAsk, onSwarm, canAsk, onClose }: {
  q: string; found: Place[] | null; onQ: (v: string) => void; onPick: (p: Place) => void;
  dayValue: string; onDay: (v: string) => void;
  onPickFiles: () => void; fileRef: RefObject<HTMLInputElement | null>; onFiles: (files: FileList) => void;
  onAsk: () => void; onSwarm?: () => void; canAsk: boolean; onClose: () => void;
}) {
  return <section className="exl-onboard" aria-label="开始一份探索">
    <header><b>开始一份探索</b><span>三步，剩下的交给旅拍搭档或研究台群研</span><button className="exl-onboard-x" aria-label="暂时关掉起手条" onClick={onClose}>×</button></header>
    <div className="exl-onboard-grid">
      <div className="exl-ob-dest">
        <label><span><b>01</b>去哪</span><input value={q} onChange={e => onQ(e.target.value)} placeholder="搜地点，例如：大连、沈阳" aria-label="目的地" /></label>
        {found && <ul>{found.length === 0 ? <li className="dm-empty">没找到</li> : found.slice(0, 5).map((f, i) => <li key={i}><button type="button" onClick={() => onPick(f)}><b>{f.name}</b><small>{f.address ?? ''}</small></button></li>)}</ul>}
      </div>
      <label><span><b>02</b>哪天</span><input type="date" value={dayValue} onChange={e => onDay(e.target.value)} aria-label="拍摄日期" /></label>
      <div className="exl-ob-file"><span><b>03</b>参考图</span><button type="button" className="rh-btn" onClick={onPickFiles}>贴参考图</button><input ref={fileRef} type="file" accept="image/*" multiple hidden onChange={e => { if (e.target.files?.length) onFiles(e.target.files); e.target.value = ''; }} /></div>
    </div>
    <div className="exl-onboard-foot">
      <small>{canAsk ? '选好目的地后，可直接排点，或先让群研深挖高出片机位。' : '先在 01 选一个目的地。'}</small>
      {onSwarm && <button className="rh-btn" disabled={!canAsk} onClick={onSwarm}>先让群研深度找机位</button>}
      <button className="rh-btn is-solid" disabled={!canAsk} onClick={onAsk}>让旅拍搭档排一版候选点 →</button>
    </div>
  </section>;
}

