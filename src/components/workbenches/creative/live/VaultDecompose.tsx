// 42 左栏 · 五轨视频拆解：视频留在浏览器，只跑所选轨需要的提取器，再把采样交给 control 排队。
import { useEffect, useRef, useState } from 'react';
import type { Decompose, Job, Motion, Track } from '../../../../../packages/contracts/src/vault';
import { CreativeError, type VaultAdapter } from './adapter';
import { SAMPLE_VIDEO, sampleCamera, samplePerformance, samplePoses } from './vault-samplers';

const TRACKS: { id: Track; label: string }[] = [
  { id: 'character', label: '人物建模 Prompt' },
  { id: 'scene', label: '场景建模 Prompt' },
  { id: 'motion', label: '骨骼动作 3D' },
  { id: 'camera', label: '光流运镜' },
  { id: 'performance', label: '表演 · 表情 · 交互分帧 Prompt' },
];
export const TRACK_ZH: Record<Track, string> = { character: '人物', scene: '场景', motion: '动作', camera: '运镜', performance: '表演' };
// 本批只交付这两种；Posecode DSL 推迟（PRD 42 已确认决策）。
const ENGINES: { id: Exclude<Motion['engine'], 'posecode'>; label: string }[] = [
  { id: 'mesh2motion', label: 'Mesh2Motion CC0（主推）' },
  { id: 'kalidokit', label: 'MediaPipe Heavy + Kalidokit（实测）' },
];
const LAST_JOB = 'vault-decompose:last';
const TERMINAL = new Set<Job['status']>(['succeeded', 'failed']);
const STATUS_ZH: Record<Job['status'], string> = { queued: '排队中', running: '拆解中', succeeded: '已完成', failed: '失败' };
export const yuan = (c: Job['cost'] | null | undefined) => !c ? '—' : c.known ? `¥${c.value.toFixed(2)}` : '未知';

type Budget = { estimatedCny?: number; maxCostCny?: number; availableCny?: number };

export default function VaultDecompose({ vault, onOpen, onDone }: { vault: VaultAdapter; onOpen: (assetId: string) => void; onDone: () => void }) {
  const [src, setSrc] = useState<{ url: string; name: string; local: boolean } | null>(null);
  const [title, setTitle] = useState('');
  const [tracks, setTracks] = useState<Set<Track>>(() => new Set(TRACKS.map(t => t.id)));
  const [engine, setEngine] = useState<'mesh2motion' | 'kalidokit'>('mesh2motion');
  const [maxCost, setMaxCost] = useState('0.5');
  const [progress, setProgress] = useState<{ ratio: number; note: string } | null>(null);
  const [err, setErr] = useState(''), [budget, setBudget] = useState<Budget | null>(null);
  const [job, setJob] = useState<Job | null>(null), [jobId, setJobId] = useState<string | null>(() => localStorage.getItem(LAST_JOB));
  const abort = useRef<AbortController | null>(null);
  const opened = useRef<string | null>(null);
  const cbs = useRef({ onOpen, onDone }); cbs.current = { onOpen, onDone };

  // 本地视频用 object URL，换文件或离开时释放
  useEffect(() => () => { if (src?.local) URL.revokeObjectURL(src.url); }, [src]);
  useEffect(() => () => abort.current?.abort(), []);

  // 轮询任务：终态停；刷新页面后按 localStorage 里的任务 ID 找回，成功就打开第一份结果。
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
            cbs.current.onDone();
            const first = TRACKS.map(t => j.assetIds[t.id]).find(Boolean);
            if (first) cbs.current.onOpen(first);
          }
          return;
        }
      } catch (e) {
        if (off) return;
        if ((e as CreativeError).code === 'JOB_NOT_FOUND') { localStorage.removeItem(LAST_JOB); setJobId(null); setJob(null); return; }
        setErr(`任务状态没取到：${(e as Error).message}，3 秒后再试。`);
      }
      timer = window.setTimeout(tick, 3000);
    };
    void tick();
    return () => { off = true; clearTimeout(timer); };
  }, [vault, jobId]);

  const pickFile = (f: File | undefined) => {
    if (!f) return;
    setSrc({ url: URL.createObjectURL(f), name: f.name, local: true });
    setTitle(t => t || f.name.replace(/\.[^.]+$/, '').slice(0, 80));
  };
  const toggle = (t: Track) => setTracks(s => { const n = new Set(s); if (n.has(t)) n.delete(t); else n.add(t); return n; });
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
      const shares = [1, wantCamera ? 1 : 0, wantPoses ? 1.5 : 0], sum = shares.reduce((a, b) => a + b, 0);
      let at = 0;
      const perf = await samplePerformance(src.url, { withFace: tracks.has('performance'), signal: ctl.signal, onProgress: step(at, shares[0] / sum) });
      at += shares[0] / sum;
      const camera = wantCamera ? await sampleCamera(src.url, { signal: ctl.signal, onProgress: step(at, shares[1] / sum) }) : undefined;
      at += shares[1] / sum;
      const poses = wantPoses ? await samplePoses(src.url, { signal: ctl.signal, onProgress: step(at, shares[2] / sum) }) : undefined;
      if (wantCamera && !camera?.length) throw new Error('光流没采到运镜关键帧：点「重新采样」，或取消「光流运镜」轨。');
      if (wantPoses && !poses?.length) throw new Error('没采到骨骼动作：点「重新采样」，或改用 Mesh2Motion、取消动作轨。');
      setProgress({ ratio: 1, note: '提交拆解任务…' });
      const body: Decompose = {
        title: title.trim().slice(0, 80), tracks: picked, durationSec: Math.min(3600, perf.durationSec), maxCostCny: limit,
        ...(tracks.has('motion') ? { motionEngine: engine } : {}),
        frames: perf.frames, ...(camera ? { camera } : {}), ...(poses ? { poses } : {}),
      };
      const { id } = await vault.vaultDecompose(body);
      localStorage.setItem(LAST_JOB, id);
      opened.current = null; setJob(null); setJobId(id);
    } catch (e) {
      const x = e as CreativeError;
      if (x.name === 'AbortError') setErr('采样已取消。');
      else if (x.code === 'BUDGET_EXCEEDED') setBudget((x.detail?.details ?? {}) as Budget);
      else if (x.code === 'PAYLOAD_TOO_LARGE') setErr('采样数据超过 16 MiB，换一段更短的视频或少选几轨。');
      else setErr(x.message);
    } finally { setProgress(null); abort.current = null; }
  };

  return <div className="vt-col vt-left">
    <header className="vt-head"><b>拆解</b><small>DECOMPOSE · 视频不离开浏览器</small></header>
    <div className="vt-scroll">
      <section className="vt-sec">
        <span className="rh-micro">01 · 视频</span>
        <div className="cw-row">
          <label className="rh-btn vt-file">上传本地视频<input type="file" accept="video/*" onChange={e => pickFile(e.target.files?.[0])} /></label>
          <button className="rh-btn" onClick={() => { setSrc({ url: SAMPLE_VIDEO, name: '示例 · 港口', local: false }); setTitle(t => t || '示例 · 港口'); }}>加载示例视频</button>
        </div>
        {src && <video className="vt-video" src={src.url} controls muted playsInline preload="metadata" />}
        {src && <small className="vt-note">{src.name}</small>}
        <label className="vt-field">标题<input value={title} maxLength={80} onChange={e => setTitle(e.target.value)} placeholder="这次拆解叫什么" /></label>
      </section>
      <section className="vt-sec">
        <span className="rh-micro">02 · 轨道</span>
        {TRACKS.map(t => <label key={t.id} className="vt-check"><input type="checkbox" checked={tracks.has(t.id)} onChange={() => toggle(t.id)} />{t.label}</label>)}
        {tracks.has('motion') && <label className="vt-field">动作引擎<select value={engine} onChange={e => setEngine(e.target.value as typeof engine)}>{ENGINES.map(x => <option key={x.id} value={x.id}>{x.label}</option>)}</select></label>}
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
        {!job ? <small className="vt-note">读取中…</small> : <>
          <div className="vt-jobline"><b data-state={job.status}>{STATUS_ZH[job.status]}</b><span>花费 {yuan(job.cost)}</span></div>
          {job.error && <div className="vt-alert">{job.error.message}</div>}
          {job.status === 'succeeded' && <div className="vt-results">{job.tracks.map(t => job.assetIds[t] ? <button key={t} className="rh-btn" onClick={() => onOpen(job.assetIds[t]!)}>{TRACK_ZH[t]} →</button> : <span key={t} className="vt-note">{TRACK_ZH[t]} 未产出</span>)}</div>}
          {TERMINAL.has(job.status) && <button className="rh-btn" onClick={() => { localStorage.removeItem(LAST_JOB); setJobId(null); setJob(null); }}>收起</button>}
        </>}
      </section>}
    </div>
  </div>;
}
