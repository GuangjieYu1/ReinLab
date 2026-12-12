// 42 左栏 · 五轨视频拆解：视频留在浏览器，只跑所选轨需要的提取器，再把采样交给 control 排队。
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Decompose, Job, KimodoStatus, Motion, Track, VaultSource } from '../../../../../packages/contracts/src/vault';
import { CreativeError, type CreativeAdapter, type VaultAdapter } from './adapter';
import { SAMPLE_VIDEO, sampleCamera, samplePerformance, samplePoses, videoDuration } from './vault-samplers';

const TRACKS: { id: Track; label: string }[] = [
  { id: 'character', label: '人物建模 Prompt' },
  { id: 'scene', label: '场景建模 Prompt' },
  { id: 'motion', label: '骨骼动作 3D' },
  { id: 'camera', label: '光流运镜' },
  { id: 'performance', label: '表演 · 表情 · 交互分帧 Prompt' },
];
export const TRACK_ZH: Record<Track, string> = { character: '人物', scene: '场景', motion: '动作', camera: '运镜', performance: '表演' };
// 47：本机 Kimodo 可用时默认；Mesh2Motion / Kalidokit 显式保留，Posecode DSL 推迟（PRD 42 已确认决策）。
type Engine = Exclude<Motion['engine'], 'posecode'>;
const ENGINES: { id: Engine; label: string }[] = [
  { id: 'kimodo', label: 'Kimodo 3D 动作（本机 M5）' },
  { id: 'mesh2motion', label: 'Mesh2Motion CC0' },
  { id: 'kalidokit', label: 'MediaPipe Heavy + Kalidokit（实测）' },
];
export const SKELETON_ZH = { soma: 'SOMA 人形', g1: 'Unitree G1 机器人' } as const;
const LAST_JOB = 'vault-decompose:last';
const TERMINAL = new Set<Job['status']>(['succeeded', 'failed']);
const STATUS_ZH: Record<Job['status'], string> = { queued: '排队中', running: '拆解中', succeeded: '已完成', failed: '失败' };
const outputCount = (j: Job) => j.assets?.length ?? TRACKS.filter(t => j.assetIds[t.id]).length;
export const yuan = (c: Job['cost'] | null | undefined) => !c ? '—' : c.known ? `¥${c.value.toFixed(2)}` : '未知';

type Budget = { estimatedCny?: number; maxCostCny?: number; availableCny?: number };
/** 素材浏览器（同 LiveVideo RefsPane）：作者在独立窗口里登录视频网站，下载器读它的登录态。 */
type Browser = Pick<CreativeAdapter, 'browserOpen' | 'browserSites' | 'browserClear'>;
type Site = { domain: string; lastUsed?: string | null; lastUsedAt?: string | null };
const HOME = 'https://www.bilibili.com';
const clock = (sec: number | null) => sec == null ? '—' : `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}`;

export default function VaultDecompose({ vault, browser, onDone, onCollapse }: { vault: VaultAdapter; browser: Browser; onDone: (newIds: string[]) => void; /** 50：嵌入小画布时收起拆解栏。 */ onCollapse?: () => void }) {
  const [src, setSrc] = useState<{ url: string; name: string; local: boolean; source?: string } | null>(null);
  const [sites, setSites] = useState<Site[] | null>(null), [sources, setSources] = useState<VaultSource[] | null>(null);
  const [link, setLink] = useState(''), [from, setFrom] = useState('0'), [to, setTo] = useState('15');
  const [fetching, setFetching] = useState(false), [fetchErr, setFetchErr] = useState(''), [login, setLogin] = useState<{ site: string; loginUrl: string } | null>(null);
  const [title, setTitle] = useState('');
  const [tracks, setTracks] = useState<Set<Track>>(() => new Set(TRACKS.map(t => t.id)));
  const [engine, setEngine] = useState<Engine>('mesh2motion');
  const [kimodo, setKimodo] = useState<KimodoStatus | null>(null), [kimodoErr, setKimodoErr] = useState('');
  const picked = useRef(false); // 作者手动选过引擎就不再被状态探测覆盖
  const [maxCost, setMaxCost] = useState('0.5');
  const [progress, setProgress] = useState<{ ratio: number; note: string } | null>(null);
  const [err, setErr] = useState(''), [budget, setBudget] = useState<Budget | null>(null);
  const [job, setJob] = useState<Job | null>(null), [jobId, setJobId] = useState<string | null>(() => localStorage.getItem(LAST_JOB));
  const abort = useRef<AbortController | null>(null);
  const opened = useRef<string | null>(null);
  const cbs = useRef({ onDone }); cbs.current = { onDone };

  // 本地视频用 object URL，换文件或离开时释放
  useEffect(() => () => { if (src?.local) URL.revokeObjectURL(src.url); }, [src]);
  useEffect(() => () => abort.current?.abort(), []);

  // 轮询任务：终态停；刷新页面后按 localStorage 里的任务 ID 找回，成功就把本次产出全部标「新」交给中栏。
  useEffect(() => {
    if (!jobId) return;
    let off = false, timer = 0;
    const tick = async () => {
      try {
        const j = await vault.vaultDecomposition(jobId);
        if (off) return;
        setJob(j);
        if (TERMINAL.has(j.status)) {
          if (j.status === 'succeeded' && opened.current !== j.id) {
            opened.current = j.id;
            const ids = j.assets?.length ? j.assets.map(a => a.id) : TRACKS.map(t => j.assetIds[t.id]).filter((x): x is string => !!x);
            cbs.current.onDone(ids);
          }
          return;
        }
      } catch (e) {
        if (off) return;
        if ((e as CreativeError).code === 'JOB_NOT_FOUND') { localStorage.removeItem(LAST_JOB); setJobId(null); setJob(null); return; }
        setErr(`任务状态没取到：${(e as Error).message}，1.5 秒后再试。`);
      }
      timer = window.setTimeout(tick, 1500);
    };
    void tick();
    return () => { off = true; clearTimeout(timer); };
  }, [vault, jobId]);

  const loadSites = useCallback(() => browser.browserSites().then(r => setSites(r.sites), e => { setSites([]); setFetchErr(`登录站点没读到：${(e as Error).message}`); }), [browser]);
  const loadSources = useCallback(() => vault.vaultSources().then(r => { setSources(r.sources); return r.sources; }, e => { setSources([]); setFetchErr(`已下载列表没读到：${(e as Error).message}`); return [] as VaultSource[]; }), [vault]);
  useEffect(() => { void loadSites(); void loadSources(); }, [loadSites, loadSources]);
  // 47：挂载时探测本机 Kimodo（不加载模型）；有可用骨架就默认选它
  useEffect(() => {
    let off = false;
    vault.kimodoStatus().then(st => {
      if (off) return;
      setKimodo(st); setKimodoErr('');
      if (!picked.current) setEngine(st.availableSkeletons.length ? 'kimodo' : 'mesh2motion');
    }, e => { if (!off) { setKimodo(null); setKimodoErr((e as Error).message); } });
    return () => { off = true; };
  }, [vault]);
  const kimodoOk = !!kimodo?.availableSkeletons.length;
  const kimodoWhy = (Object.entries(kimodo?.reasons ?? {}) as [keyof typeof SKELETON_ZH, string][]).filter(([, v]) => !!v);

  const openBrowser = (url = HOME) => browser.browserOpen(url).then(() => setFetchErr(''), e => setFetchErr((e as Error).message));
  const pickSource = (s: VaultSource) => { setSrc({ url: s.videoUrl, name: s.title, local: false, source: s.name }); setTitle(s.title.slice(0, 80)); };
  const fetchLink = async () => {
    const url = link.trim();
    if (!url) return;
    setFetching(true); setFetchErr(''); setLogin(null);
    // 下载器只在有 from 时截取区段：只填了结束秒就从 0 开始。
    const a = from.trim(), b = to.trim();
    try {
      const s = await vault.vaultFetchSource({ url, ...(a || b ? { from: a || '0' } : {}), ...(b ? { to: b } : {}) });
      await loadSources();
      pickSource(s); setLink('');
    } catch (e) {
      const x = e as CreativeError;
      if (x.code === 'LOGIN_REQUIRED') { const d = x.detail?.details ?? {}; setLogin({ site: d.site ?? '该网站', loginUrl: d.loginUrl ?? HOME }); }
      else setFetchErr(x.message);
    } finally { setFetching(false); }
  };
  const rangeBad = [from, to].some(v => v.trim() !== '' && !(Number(v) >= 0)) || (from.trim() !== '' && to.trim() !== '' && Number(to) <= Number(from));

  const pickFile = (f: File | undefined) => {
    if (!f) return;
    setSrc({ url: URL.createObjectURL(f), name: f.name, local: true });
    setTitle(t => t || f.name.replace(/\.[^.]+$/, '').slice(0, 80));
  };
  const toggle = (t: Track) => setTracks(s => { const n = new Set(s); if (n.has(t)) n.delete(t); else n.add(t); return n; });
  const dismiss = () => { localStorage.removeItem(LAST_JOB); setJobId(null); setJob(null); };
  // 服务端实时回报阶段；没回报时排队给 5%、运行给 15% 兜底，不让条看着像卡住。
  const running = !!job && (job.status === 'queued' || job.status === 'running');
  const runPct = Math.round((job?.progress?.ratio ?? (job?.status === 'queued' ? 0.05 : 0.15)) * 100);
  const sampling = progress != null;
  const limit = Number(maxCost);
  const canSubmit = !!src && tracks.size > 0 && title.trim().length > 0 && Number.isFinite(limit) && limit >= 0 && !sampling && !(job && !TERMINAL.has(job.status));

  const submit = async () => {
    if (!src) return;
    setErr(''); setBudget(null);
    const ctl = new AbortController(); abort.current = ctl;
    const picked = TRACKS.map(t => t.id).filter(t => tracks.has(t));
    const step = (base: number, share: number) => (r: number, note: string) => setProgress({ ratio: base + r * share, note });
    try {
      const wantPoses = tracks.has('motion') && engine === 'kalidokit', wantCamera = tracks.has('camera');
      const shares = [src.source ? 0.1 : 1, wantCamera ? 1 : 0, wantPoses ? 1.5 : 0], sum = shares.reduce((a, b) => a + b, 0);
      let at = 0;
      // V2：已拉取的下载视频交给服务端本地 CV，浏览器只读时长；示例与本地文件仍抽 frames[]。
      const v2 = src.source;
      if (v2) setProgress({ ratio: 0, note: '读取视频时长…' });
      const perf = v2
        ? { frames: undefined, durationSec: await videoDuration(src.url) }
        : await samplePerformance(src.url, { withFace: tracks.has('performance'), signal: ctl.signal, onProgress: step(at, shares[0] / sum) });
      at += shares[0] / sum;
      const camera = wantCamera ? await sampleCamera(src.url, { signal: ctl.signal, onProgress: step(at, shares[1] / sum) }) : undefined;
      at += shares[1] / sum;
      const poses = wantPoses ? await samplePoses(src.url, { signal: ctl.signal, onProgress: step(at, shares[2] / sum) }) : undefined;
      if (wantCamera && !camera?.length) throw new Error('光流没采到运镜关键帧：点「重新采样」，或取消「光流运镜」轨。');
      if (wantPoses && !poses?.length) throw new Error('没采到骨骼动作：点「重新采样」，或改用 Mesh2Motion、取消动作轨。');
      setProgress({ ratio: 1, note: '提交拆解任务…' });
      const common = {
        title: title.trim().slice(0, 80), tracks: picked, durationSec: Math.min(3600, perf.durationSec), maxCostCny: limit,
        ...(tracks.has('motion') ? { motionEngine: engine } : {}),
        ...(camera ? { camera } : {}), ...(poses ? { poses } : {}),
      };
      const body: Decompose = v2 ? { ...common, sourceName: v2 } : { ...common, frames: perf.frames! };
      const { id } = await vault.vaultDecompose(body);
      localStorage.setItem(LAST_JOB, id);
      opened.current = null; setJob(null); setJobId(id);
    } catch (e) {
      const x = e as CreativeError;
      if (x.name === 'AbortError') setErr('采样已取消。');
      else if (x.code === 'BUDGET_EXCEEDED') setBudget((x.detail?.details ?? {}) as Budget);
      else if (x.code === 'CV_UNAVAILABLE') setErr('本机 CV 环境不可用（解释器、依赖或权重缺失），没有发起模型调用。装好 cv-venv 后重试，或改用示例 / 本地文件走浏览器采样。');
      else if (x.code === 'SOURCE_NOT_FOUND') setErr('~/ReinLab素材/ 里找不到这段视频，点「刷新」后重新选择。');
      else if (x.code === 'PAYLOAD_TOO_LARGE')setErr('采样数据超过 16 MiB，换一段更短的视频或少选几轨。');
      else setErr(x.message);
    } finally { setProgress(null); abort.current = null; }
  };

  return <div className="vt-col vt-left">
    <header className="vt-head"><b>拆解</b><small>DECOMPOSE · 视频不离开浏览器</small>
      {onCollapse && <button type="button" className="vt-close" aria-label="收起拆解" title="收起拆解，把宽度还给网格" onClick={onCollapse}>×</button>}</header>
    <div className="vt-scroll">
      <section className="vt-sec">
        <span className="rh-micro">01 · 视频</span>
        <div className="vt-login">
          <div className="vt-login-sites">{sites === null ? <small className="vt-note">读取登录站点…</small> : sites.length
            ? sites.map(s => <span key={s.domain} className="vt-site" title={s.lastUsed ?? s.lastUsedAt ?? ''}>{s.domain}<button className="cw-link" aria-label={`清掉 ${s.domain} 登录状态`} onClick={() => void browser.browserClear(s.domain).then(loadSites)}>×</button></span>)
            : <small className="vt-note">还没登录过视频网站</small>}</div>
          <div className="cw-row">
            <button className="rh-btn" onClick={() => void openBrowser()}>打开素材浏览器</button>
            <button className="cw-link" onClick={() => void loadSites()}>刷新</button>
            {!!sites?.length && <button className="cw-link" onClick={() => { if (window.confirm('清掉全部站点的登录状态？')) void browser.browserClear().then(loadSites); }}>全部清掉</button>}
          </div>
        </div>
        <input className="vt-link" value={link} onChange={e => setLink(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !fetching && !rangeBad) void fetchLink(); }} placeholder="粘贴 Bilibili 等视频链接" />
        <div className="vt-range">
          <label>开始 s<input type="number" min="0" step="1" value={from} onChange={e => setFrom(e.target.value)} /></label>
          <label>结束 s<input type="number" min="0" step="1" value={to} onChange={e => setTo(e.target.value)} placeholder="整段" /></label>
          <button className="rh-btn is-solid" disabled={!link.trim() || fetching || rangeBad} onClick={() => void fetchLink()}>{fetching ? '拉取中…' : '拉取视频'}</button>
        </div>
        {rangeBad && <small className="vt-note">起止秒数要是非负数，结束要大于开始。</small>}
        {fetching && <small className="vt-note">下载器在拉取，长片可能要一两分钟。</small>}
        {login && <div className="vt-alert" role="alert">
          <b>{login.site} 需要先登录</b>
          <small>在素材浏览器里登好后，回来再点「拉取视频」。</small>
          <button className="rh-btn is-solid" onClick={() => void openBrowser(login.loginUrl).then(loadSites)}>打开素材浏览器去登录</button>
        </div>}
        {fetchErr && <div className="vt-alert" role="alert">{fetchErr}</div>}
        <div className="vt-srcs">
          <div className="vt-srcs-head"><span className="rh-micro">已拉取 · ~/ReinLab素材/</span><button className="cw-link" onClick={() => void loadSources()}>刷新</button></div>
          {sources === null ? <small className="vt-note">读取中…</small> : sources.length
            ? sources.map(s => <button key={s.name} className="vt-src" aria-pressed={src?.source === s.name} onClick={() => pickSource(s)} title={s.url}>
              <b>{s.title}</b><small>{s.site} · {clock(s.durationSec)}{s.from != null || s.to != null ? ` · ${s.from ?? 0}–${s.to ?? '末'}s` : ''}</small>
            </button>)
            : <small className="vt-note">还没有。贴一条链接拉一段试试。</small>}
        </div>
        {src && <video className="vt-video" src={src.url} controls muted playsInline preload="metadata" />}
        {src && <small className="vt-note">{src.name}</small>}
        {src && <small className="vt-note">{src.source ? '服务端本地 CV 切镜分场景 + 多角色多角度净抠 + 按人物拆动作。' : '浏览器抽帧采样后提交（V1）。'}</small>}
        <label className="vt-field">标题<input value={title} maxLength={80} onChange={e => setTitle(e.target.value)} placeholder="这次拆解叫什么" /></label>
        <div className="vt-minor">
          <button className="cw-link" onClick={() => { setSrc({ url: SAMPLE_VIDEO, name: '示例 · 港口', local: false }); setTitle(t => t || '示例 · 港口'); }}>示例视频</button>
          <span>·</span>
          <label className="cw-link vt-file">本地文件<input type="file" accept="video/*" onChange={e => pickFile(e.target.files?.[0])} /></label>
        </div>
      </section>
      <section className="vt-sec">
        <span className="rh-micro">02 · 轨道</span>
        {TRACKS.map(t => <label key={t.id} className="vt-check"><input type="checkbox" checked={tracks.has(t.id)} onChange={() => toggle(t.id)} />{t.label}</label>)}
        {tracks.has('motion') && <label className="vt-field">动作引擎<select value={engine} onChange={e => { picked.current = true; setEngine(e.target.value as Engine); }}>{ENGINES.map(x => <option key={x.id} value={x.id} disabled={x.id === 'kimodo' && !kimodoOk && engine !== 'kimodo'}>{x.label}{x.id === 'kimodo' && !kimodoOk ? '（不可用）' : ''}</option>)}</select></label>}
        {tracks.has('motion') && engine === 'kimodo' && kimodoOk && <small className="vt-note">每位出镜人物各出一条可编辑的 3D 动作；本机合成不计 API 费。可用骨架：{kimodo!.availableSkeletons.map(k => SKELETON_ZH[k]).join('、')}。</small>}
        {tracks.has('motion') && (kimodoWhy.length > 0 || kimodoErr) && <div className="vt-kimodo-why">
          {kimodoErr ? <small className="vt-note">本机 Kimodo 状态没取到：{kimodoErr}</small>
            : kimodoWhy.map(([k, why]) => <small key={k} className="vt-note">{SKELETON_ZH[k]} 不可用：{why}</small>)}
        </div>}
        {tracks.has('motion') && engine === 'kalidokit' && <small className="vt-note">首次会从同源加载约 30 MB 的 Heavy 模型。</small>}
      </section>
      <section className="vt-sec">
        <span className="rh-micro">03 · 预算</span>
        <label className="vt-field">本次最多花（元）<input type="number" min="0" step="0.1" value={maxCost} onChange={e => setMaxCost(e.target.value)} /></label>
        <small className="vt-note">服务端按峰值费率估出最高费用；超过这里或账户剩余额度就不会调模型。</small>
      </section>
      <div className="cw-row">
        <button className="rh-btn is-solid" disabled={!canSubmit} onClick={() => void submit()}>{err && !sampling ? '重新采样并提交' : '采样并提交'}</button>
        {sampling && <button className="rh-btn" onClick={() => abort.current?.abort()}>取消采样</button>}
      </div>
      {progress && <div className="vt-progress" role="status"><i style={{ width: `${Math.round(progress.ratio * 100)}%` }} /><span>{progress.note}</span></div>}
      {err && <div className="vt-alert" role="alert">{err}</div>}
      {budget && <div className="vt-alert" role="alert">
        <b>超出预算，没有发起模型调用</b>
        <dl className="vt-dl"><dt>估计最高费用</dt><dd>¥{budget.estimatedCny?.toFixed(4) ?? '—'}</dd><dt>你设的上限</dt><dd>¥{budget.maxCostCny?.toFixed(2) ?? '—'}</dd><dt>账户剩余额度</dt><dd>¥{budget.availableCny?.toFixed(4) ?? '—'}</dd></dl>
        <small>调高上限或少选几轨再提交。</small>
      </div>}
      {jobId && <section className="vt-sec vt-job">
        <span className="rh-micro">最近任务 · {jobId.slice(0, 8)}</span>
        {!job ? <small className="vt-note">读取中…</small>
          // 完成后只留一行提示：产出已带「新」标直接出现在中间网格，不再堆一排跳转按钮
          : job.status === 'succeeded' ? <div className="vt-done" role="status">
            <span>已完成 · 新增 {outputCount(job)} 项资产 · 花费 {yuan(job.cost)}</span>
            <button className="cw-link" aria-label="关闭完成提示" onClick={dismiss}>×</button>
          </div>
          : <>
            <div className="vt-jobline"><b data-state={job.status}>{STATUS_ZH[job.status]}</b><span>花费 {yuan(job.cost)}</span></div>
            {running && <div className="vt-progress" role="status">
              <i style={{ width: `${runPct}%` }} /><span>{runPct}% · {job.progress?.stage || STATUS_ZH[job.status]}</span>
            </div>}
            {job.error && <div className="vt-alert">{job.error.message}</div>}
            {job.status === 'failed' && <button className="rh-btn" onClick={dismiss}>收起</button>}
          </>}
      </section>}
    </div>
  </div>;
}
